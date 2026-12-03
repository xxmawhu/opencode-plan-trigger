// Regression test: a plan directory that never appears must not keep a zombie
// poller or create an empty state file. Polling stops after missingDirGiveUpMs.
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStateStore } from "../plan-trigger-lib/state.mjs";
import { createPlanWatcher } from "../plan-trigger-lib/watcher.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-missing-dir.${process.pid}`);
const GIVE_UP_MS = 3_000;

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

let clock = Date.now();
const realDateNow = Date.now;
Date.now = () => clock;

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function pollTick() {
  const interval = intervals[intervals.length - 1];
  if (interval) interval.fn();
  await settle();
  const batch = timers.splice(0);
  for (const timer of batch) timer.fn();
  await settle();
}

function stateFilePath(ctx) {
  const digest = createHash("sha1").update(ctx.planDir).digest("hex").slice(0, 16);
  return join(ctx.stateDir, `state-${digest}.json`);
}

async function main() {
  const planDir = join(ROOT, "missing", "plan");
  const stateDir = join(ROOT, "state");
  mkdirSync(stateDir, { recursive: true });
  const logs = [];
  const injected = [];
  const logger = {
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
  const state = createStateStore({ planDir, stateDir });
  // Count real fs.watch attach attempts without opening a watcher on a missing
  // directory: every call fails the same way the real one does.
  let watchCalls = 0;
  const watchFn = () => {
    watchCalls += 1;
    throw Object.assign(new Error(`ENOENT: no such file or directory, watch '${planDir}'`), { code: "ENOENT" });
  };
  const watcher = createPlanWatcher({
    planDir,
    state,
    logger,
    watchFn,
    onReady: (path) => {
      injected.push(path);
      state.mark(path);
    },
    quietMs: 1,
    pollMs: 1_000,
    baselineGraceMs: 10 * 60_000,
    missingDirGiveUpMs: GIVE_UP_MS,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
  });

  await watcher.start();
  check("目录缺失时启动一个轮询", intervals.length === 1, `intervals=${intervals.length}`);
  check("目录缺失时不创建空状态文件", existsSync(stateFilePath({ planDir, stateDir })) === false);
  const missingLogs = () => logs.filter((entry) => entry.msg === "plan directory is not watchable yet; polling fallback continues");
  check("目录缺失输出一次 info", missingLogs().length === 1, JSON.stringify(missingLogs()));

  clock += 1_000;
  await pollTick();
  clock += 1_000;
  await pollTick();
  check("未到上限仍保留轮询", intervals.length === 1, `intervals=${intervals.length}`);

  clock += 1_000;
  await pollTick();
  const stopLogs = () => logs.filter((entry) => entry.msg === "plan directory absent; stopped polling");
  check("超过上限停止轮询", intervals.length === 0, `intervals=${intervals.length}`);
  check("停止轮询输出一条 info", stopLogs().length === 1, JSON.stringify(stopLogs()));
  check("停止后仍无空状态文件", existsSync(stateFilePath({ planDir, stateDir })) === false);
  check("停止前没有注入", injected.length === 0, `injected=${injected.length}`);

  // Issue a8eff400 point 3: a stuck session directory used to keep fs.watch
  // attempts alive after the give-up point. Once polling stops, repeated scans
  // must not re-attach a watcher (that is the zombie loop).
  const watchCallsAfterGiveUp = watchCalls;
  await watcher.scanNow();
  await pollTick();
  await watcher.scanNow();
  check(
    "give-up 后重复扫描不重建 watcher",
    watchCalls === watchCallsAfterGiveUp,
    `watchCalls=${watchCalls} (give-up 时 ${watchCallsAfterGiveUp})`,
  );
  check("give-up 后 polling 状态为已停止", watcher.polling === false);

  // A directory created afterwards is still picked up by an explicit scan (the
  // host can recreate the trigger on the next session); it must not be treated
  // as a pre-existing baseline plan.
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, "late.md"), "# plan\n\n- [ ] late\n");
  await watcher.scanNow();
  await settle();
  for (const timer of timers.splice(0)) timer.fn();
  await settle();
  check("目录恢复后显式扫描可注入", injected.length === 1, `injected=${injected.length}`);
  check(
    "目录恢复后仍不重建 watcher（需重启会话）",
    watchCalls === watchCallsAfterGiveUp,
    `watchCalls=${watchCalls} (give-up 时 ${watchCallsAfterGiveUp})`,
  );
  await watcher.stop();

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