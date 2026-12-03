// Regression test: one plan path is injected at most once per run, regardless
// of content edits, restarts or stale age. Uses fake timers and a fake host.
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStateStore, fileSignature } from "../plan-trigger-lib/state.mjs";
import { createPlanTrigger } from "../plan-trigger-lib/trigger.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-single-injection.${process.pid}`);
const HOUR = 3_600_000;
const EDIT_GAP_MS = 90_000; // longer than the old 60s cooldown, like the reported 63-87s edits

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail ? ` -> ${detail}` : ""}`);
}

const timers = [];
const setTimeoutFn = (fn, ms) => {
  const timer = { fn, ms, unref() {} };
  timers.push(timer);
  return timer;
};
const clearTimeoutFn = (timer) => {
  const index = timers.indexOf(timer);
  if (index >= 0) timers.splice(index, 1);
};
const intervals = [];
const setIntervalFn = (fn, ms) => {
  const timer = { fn, ms, unref() {} };
  intervals.push(timer);
  return timer;
};
const clearIntervalFn = (timer) => {
  const index = intervals.indexOf(timer);
  if (index >= 0) intervals.splice(index, 1);
};

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
async function runTimers() {
  const batch = timers.splice(0);
  for (const timer of batch) timer.fn();
  await settle();
}

let clock = Date.now();
const realDateNow = Date.now;
Date.now = () => clock;

function makeLogger(logs) {
  return {
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
}

function scenario(name) {
  const planDir = join(ROOT, name, "plan");
  const stateDir = join(ROOT, name, "state");
  mkdirSync(planDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { planDir, stateDir, logs: [], injected: [] };
}

function writePlan({ planDir }, name, content, ageMs) {
  const path = join(planDir, name);
  writeFileSync(path, content);
  if (ageMs !== undefined) {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  }
  return path;
}

function buildTrigger({ planDir, stateDir, logs, injected }, overrides = {}) {
  return createPlanTrigger({
    planDir,
    stateDir,
    logger: makeLogger(logs),
    listSessions: async () => [{ id: "ses-test", time: { updated: Date.now() } }],
    sendPrompt: async (sessionID, text) => {
      injected.push({ sessionID, text });
    },
    quietMs: 1,
    pollMs: 10 * HOUR,
    baselineGraceMs: 10 * 60_000,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    ...overrides,
  });
}

// Fire the registered poll callback once, emulating a poll tick and the quiet
// window timer that follows it.
async function pollTick() {
  const interval = intervals[intervals.length - 1];
  if (interval) interval.fn();
  await settle();
  await runTimers();
  await settle();
}

async function startAndDrain(trigger) {
  await trigger.start();
  await settle();
  await runTimers();
  await settle();
}

async function main() {
  mkdirSync(ROOT, { recursive: true });

  // Case 1: a new plan injects once; three later edits (each > 60s apart) must
  // not inject again.
  {
    const ctx = scenario("edit-once");
    const path = writePlan(ctx, "demo.md", "# plan\n\n- [ ] item A\n", 0);
    const trigger = buildTrigger(ctx);
    await startAndDrain(trigger);
    check("新 plan 注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    check(
      "提示词使用标准模板",
      ctx.injected[0]?.text === "请严格遵守./plan/demo.md的内容，完成所有的任务",
      ctx.injected[0]?.text,
    );

    for (let i = 1; i <= 3; i += 1) {
      clock += EDIT_GAP_MS;
      writePlan(ctx, "demo.md", `# plan\n\n- [x] item A\n- [ ] item B${i}\n`, 0);
      await pollTick();
      check(`第 ${i} 次编辑后不重复注入`, ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    }
    check("同路径注入记录恰好 1 条", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await trigger.stop();
    check("文件存在且已记录持久状态", fileSignature(path) !== undefined);
  }

  // Case 2: content edited while the plugin was stopped must not re-inject after
  // a restart; durable state is a startup baseline, not a content fingerprint.
  {
    const ctx = scenario("restart-edited");
    const path = writePlan(ctx, "restart.md", "# plan\n\n- [ ] first\n", 0);
    const first = buildTrigger(ctx);
    await startAndDrain(first);
    check("重启用例首次注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await first.stop();

    clock += EDIT_GAP_MS;
    writePlan(ctx, "restart.md", "# plan\n\n- [ ] first\n- [ ] second\n", 0);
    const store = createStateStore(ctx);
    check("重启前状态文件可加载", store.load() === true);
    check("重启前路径已记录", store.has(path) === true);
    check("路径级状态不因签名变化失效", store.has(path, "different-signature") === true);

    const second = buildTrigger(ctx);
    await startAndDrain(second);
    await pollTick();
    check("重启后同路径不重复注入", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await second.stop();
  }

  // Case 3: startup baseline still skips plans that existed before startup.
  {
    const ctx = scenario("baseline");
    writePlan(ctx, "old.md", "# plan\n\n- [ ] old\n", 8 * HOUR);
    const trigger = buildTrigger(ctx);
    await startAndDrain(trigger);
    check("启动基线跳过旧 plan", ctx.injected.length === 0, `injected=${ctx.injected.length}`);
    await trigger.stop();
  }

  // Case 4: a recent plan created just before startup still injects once.
  {
    const ctx = scenario("recent");
    writePlan(ctx, "recent.md", "# plan\n\n- [ ] recent\n", 0);
    const trigger = buildTrigger(ctx);
    await startAndDrain(trigger);
    check("启动前 10 分钟内新 plan 注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await trigger.stop();
  }

  // Case 5: a processed but stale plan with unchecked items must stay silent;
  // the old 12h stale re-injection is gone.
  {
    const ctx = scenario("stale-silent");
    const path = writePlan(ctx, "stale.md", "# plan\n\n- [x] done\n- [ ] pending\n", 8 * HOUR);
    createStateStore(ctx).mark(path);
    const trigger = buildTrigger(ctx);
    await startAndDrain(trigger);
    await pollTick();
    const staleWarns = ctx.logs.filter((entry) => entry.msg === "stale plan with unchecked items");
    check("stale plan 不再重注入", ctx.injected.length === 0, `injected=${ctx.injected.length}`);
    check("stale plan 不再输出告警", staleWarns.length === 0, JSON.stringify(staleWarns));
    await trigger.stop();
  }

  // Case 6: deleting and recreating the same path in one run must not re-inject;
// editors that save through unlink+rename can transiently remove the file.
  {
    const ctx = scenario("recreate");
    const path = writePlan(ctx, "recreated.md", "# plan\n\n- [ ] first life\n", 0);
    const trigger = buildTrigger(ctx);
    await startAndDrain(trigger);
    check("重建用例首次注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);

    unlinkSync(path);
    await pollTick();
    clock += EDIT_GAP_MS;
    writePlan(ctx, "recreated.md", "# plan\n\n- [ ] second life\n", 0);
    await pollTick();
    check("删除重建同路径不再注入", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await pollTick();
    check("删除重建后注入记录仍为 1", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await trigger.stop();

    const second = buildTrigger(ctx);
    await startAndDrain(second);
    await pollTick();
    check("删除重建后重启仍不注入", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await second.stop();
  }

  // Case 7: legacy state (with staleAt) loads, keeps processed records and is
  // path-level from now on.
  {
    const ctx = scenario("legacy-state");
    const path = writePlan(ctx, "legacy.md", "# plan\n\n- [ ] pending\n", 0);
    const digest = createHash("sha1").update(ctx.planDir).digest("hex").slice(0, 16);
    writeFileSync(
      join(ctx.stateDir, `state-${digest}.json`),
      JSON.stringify({
        version: 1,
        planDir: ctx.planDir,
        initializedAt: new Date().toISOString(),
        processed: { [path]: "dev:ino:1:2" },
        staleAt: { [path]: Date.now() },
      }),
    );
    const store = createStateStore(ctx);
    check("旧 state 可直接加载", store.load() === true);
    check("旧 state 的 processed 记录不丢", store.has(path) === true);
    check("旧 state 路径级去重不依赖签名", store.has(path, "any-new-signature") === true);
  }

  // Case 8: the state store is path-level even when the file content changes.
  {
    const ctx = scenario("state-path-level");
    const path = writePlan(ctx, "state.md", "# plan\n\n- [ ] one\n", 0);
    const store = createStateStore(ctx);
    store.mark(path);
    check("mark 后路径已记录", store.has(path) === true);
    writePlan(ctx, "state.md", "# plan\n\n- [ ] one\n- [ ] two\n", 0);
    check("内容变化后路径仍已记录", store.has(path, fileSignature(path)) === true);
    rmSync(ctx.planDir, { recursive: true, force: true });
  }

  rmSync(ROOT, { recursive: true, force: true });
  Date.now = realDateNow;

  if (failed > 0) {
    console.log(`\n${failed} 项失败`);
    process.exit(1);
  }
  console.log("\n全部通过");
}

main()
  .catch((error) => {
    console.error(error);
    Date.now = realDateNow;
    rmSync(ROOT, { recursive: true, force: true });
    process.exit(1);
  })
  .finally(() => {
    Date.now = realDateNow;
  });