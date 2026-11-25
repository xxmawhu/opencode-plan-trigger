// Regression test: a plan that was already dispatched but never changes while
// unchecked items remain must be surfaced again (stale warn + re-injection).
// Runs with fake timers and a fake host; no OpenCode required.
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStateStore, fileSignature } from "../plan-trigger-lib/state.mjs";
import { createPlanTrigger } from "../plan-trigger-lib/trigger.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-stale-reinject.${process.pid}`);
const HOUR = 3_600_000;
const STALE_AFTER_MS = 6 * HOUR;
const STALE_INTERVAL_MS = 12 * HOUR;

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

function markProcessed({ planDir, stateDir }, path) {
  const store = createStateStore({ planDir, stateDir });
  store.mark(path, fileSignature(path));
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
    staleAfterMs: STALE_AFTER_MS,
    staleReinjectIntervalMs: STALE_INTERVAL_MS,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    ...overrides,
  });
}

const staleWarns = (logs) => logs.filter((entry) => entry.msg === "stale plan with unchecked items");

// Fire the registered poll callback once, emulating a poll tick.
async function pollTick() {
  const interval = intervals[intervals.length - 1];
  if (interval) interval.fn();
  await settle();
  await runTimers();
}

async function main() {
  mkdirSync(ROOT, { recursive: true });

  // Case 1: restart over a processed plan, unchanged for 8h, one item unchecked.
  {
    const ctx = scenario("restart-stale");
    const path = writePlan(ctx, "stale.md", "# plan\n\n- [x] done\n- [ ] pending A\n", 8 * HOUR);
    markProcessed(ctx, path);

    const trigger = buildTrigger(ctx);
    await trigger.start();
    await settle();
    await runTimers();

    check("重启后 stale plan 输出告警", staleWarns(ctx.logs).length === 1, JSON.stringify(ctx.logs));
    check("重启后 stale plan 重新注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    const text = ctx.injected[0]?.text ?? "";
    check("stale 提示词携带未勾选数量", text.includes("仍有 1 项未勾选"), text);
    check("stale 提示词仍指向 plan 相对路径", text.includes("./plan/stale.md"), text);

    await pollTick();
    check("同一 stale 周期内不重复注入", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    await trigger.stop();
  }

  // Case 2: fully checked plan -> no stale handling at all.
  {
    const ctx = scenario("all-checked");
    const path = writePlan(ctx, "done.md", "# plan\n\n- [x] a\n- [x] b\n", 8 * HOUR);
    markProcessed(ctx, path);

    const trigger = buildTrigger(ctx);
    await trigger.start();
    await settle();
    await runTimers();

    check("全部勾选不产生 stale 告警", staleWarns(ctx.logs).length === 0, JSON.stringify(ctx.logs));
    check("全部勾选不注入", ctx.injected.length === 0, `injected=${ctx.injected.length}`);
    await trigger.stop();
  }

  // Case 3: unchecked but content still fresh -> no stale handling.
  {
    const ctx = scenario("fresh");
    const path = writePlan(ctx, "fresh.md", "# plan\n\n- [ ] pending\n", 0);
    markProcessed(ctx, path);

    const trigger = buildTrigger(ctx);
    await trigger.start();
    await settle();
    await runTimers();

    check("mtime 未超阈值不产生 stale 告警", staleWarns(ctx.logs).length === 0, JSON.stringify(ctx.logs));
    check("mtime 未超阈值不注入", ctx.injected.length === 0, `injected=${ctx.injected.length}`);
    await trigger.stop();
  }

  // Case 4: legacy state file (no staleAt field) loads without losing records.
  {
    const ctx = scenario("legacy-state");
    const path = writePlan(ctx, "legacy.md", "# plan\n\n- [ ] pending\n", 8 * HOUR);
    const digest = createHash("sha1").update(ctx.planDir).digest("hex").slice(0, 16);
    writeFileSync(
      join(ctx.stateDir, `state-${digest}.json`),
      JSON.stringify({
        version: 1,
        planDir: ctx.planDir,
        initializedAt: new Date().toISOString(),
        processed: { [path]: fileSignature(path) },
      }),
    );

    const store = createStateStore({ planDir: ctx.planDir, stateDir: ctx.stateDir });
    check("旧 state 可直接加载", store.load() === true);
    check("旧 state 的 processed 记录不丢", store.has(path) === true);
    check("旧 state 缺少 staleAt 时返回 undefined", store.lastStaleAt(path) === undefined);
  }

  // Case 5: a brand-new plan still injects the canonical prompt once.
  {
    const ctx = scenario("fresh-dispatch");
    writePlan(ctx, "new.md", "# plan\n\n- [ ] only item\n", 0);

    const trigger = buildTrigger(ctx);
    await trigger.start();
    await settle();
    await runTimers();

    check("新 plan 正常注入一次", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
    check(
      "新 plan 使用标准提示词",
      ctx.injected[0]?.text === "请严格遵守./plan/new.md的内容，完成所有的任务",
      ctx.injected[0]?.text,
    );
    check("新 plan 不产生 stale 告警", staleWarns(ctx.logs).length === 0);
    await trigger.stop();
  }

  // Case 6: persisted staleAt suppresses re-injection across restart, and an
  // expired staleAt re-arms it.
  {
    const ctx = scenario("stale-cooldown");
    const path = writePlan(ctx, "cooldown.md", "# plan\n\n- [ ] pending\n", 8 * HOUR);
    markProcessed(ctx, path);
    const store = createStateStore(ctx);
    check("state 提供 markStale", typeof store.markStale === "function");

    if (typeof store.markStale === "function") {
      store.markStale(path, Date.now());

      const trigger = buildTrigger(ctx);
      await trigger.start();
      await settle();
      await runTimers();
      check("重启后 stale 间隔内不重复重注入", ctx.injected.length === 0, `injected=${ctx.injected.length}`);
      await trigger.stop();

      createStateStore(ctx).markStale(path, Date.now() - STALE_INTERVAL_MS - 60_000);
      const again = buildTrigger(ctx);
      await again.start();
      await settle();
      await runTimers();
      check("stale 间隔过期后再次重注入", ctx.injected.length === 1, `injected=${ctx.injected.length}`);
      await again.stop();
    }
  }

  rmSync(ROOT, { recursive: true, force: true });

  if (failed > 0) {
    console.log(`\n${failed} 项失败`);
    process.exit(1);
  }
  console.log("\n全部通过");
}

main().catch((error) => {
  console.error(error);
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(1);
});