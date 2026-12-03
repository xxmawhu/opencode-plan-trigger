// Regression test: the same plan path must be injected once even when two
// plugin instances (two hosts in one process, or two OpenCode processes sharing
// one stateDir) watch the same planDir concurrently.
//
// 880af19 deduplicated in-process only (watcher `dispatched`) and recorded a
// path only after sendPrompt() resolved, so the check-then-send window was open
// across processes. The fix takes an O_EXCL claim file before sendPrompt; the
// claim becomes the durable "done" record and is released on drop/stop.
//
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClaimStore } from "../plan-trigger-lib/claims.mjs";
import { createPlanTrigger } from "../plan-trigger-lib/trigger.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-multi-host-dedup.${process.pid}`);
const LIB = join(HERE, "..", "plan-trigger-lib");
const CLOCK = Date.UTC(2026, 11, 3, 4, 0, 0);

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail === undefined ? "" : ` -> ${detail}`}`);
}

function makeTimers() {
  const timeouts = [];
  const intervals = [];
  return {
    timeouts,
    intervals,
    setTimeoutFn: (fn, ms) => {
      const t = { fn, ms, unref() {} };
      timeouts.push(t);
      return t;
    },
    clearTimeoutFn: (t) => {
      const i = timeouts.indexOf(t);
      if (i >= 0) timeouts.splice(i, 1);
    },
    setIntervalFn: (fn, ms) => {
      const t = { fn, ms, unref() {} };
      intervals.push(t);
      return t;
    },
    clearIntervalFn: (t) => {
      const i = intervals.indexOf(t);
      if (i >= 0) intervals.splice(i, 1);
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function drain(timers) {
  for (let round = 0; round < 3; round += 1) {
    for (const t of [...timers.intervals]) t.fn();
    await settle();
    const batch = [...timers.timeouts];
    timers.timeouts.length = 0;
    for (const t of batch) t.fn();
    await settle();
  }
}

function quietLogger(logs) {
  return {
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
}

function scenario(name, extra = {}) {
  const root = join(ROOT, name);
  const planDir = join(root, "plan");
  const stateDir = join(root, "state");
  mkdirSync(planDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, planDir, stateDir, ...extra };
}

function writePlan(ctx, name = "demo.md", content = "- [ ] task\n") {
  const path = join(ctx.planDir, name);
  writeFileSync(path, content);
  return path;
}

function buildTrigger(ctx, label, overrides = {}) {
  const timers = ctx.timers || makeTimers();
  ctx.timers = timers;
  const logs = [];
  const injected = [];
  const trigger = createPlanTrigger({
    planDir: ctx.planDir,
    stateDir: ctx.stateDir,
    logger: quietLogger(logs),
    listSessions: async () => [{ id: "ses_test", time: { updated: CLOCK } }],
    sendPrompt: async (sessionID, text) => {
      injected.push({ label, sessionID, text });
    },
    quietMs: 1,
    pollMs: 3_600_000,
    now: () => CLOCK,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    ...overrides,
  });
  return { trigger, logs, injected, timers };
}

function claimFileFor(stateDir, planDir, path) {
  return createClaimStore({ planDir, stateDir }).dir;
}

async function caseTwoHostsOneProcess() {
  const ctx = scenario("two-hosts");
  writePlan(ctx);
  const a = buildTrigger(ctx, "A");
  const b = buildTrigger(ctx, "B");
  await a.trigger.start();
  await b.trigger.start();
  await drain(a.timers);
  check("两 host 同进程并发：同路径只注入一次", a.injected.length + b.injected.length === 1, `A=${a.injected.length} B=${b.injected.length}`);
  await a.trigger.stop();
  await b.trigger.stop();
}

async function caseDeadOwnerReclaimed() {
  const ctx = scenario("dead-owner");
  const path = writePlan(ctx);
  const dir = claimFileFor(ctx.stateDir, ctx.planDir, path);
  mkdirSync(dir, { recursive: true });
  const { claimKey } = await import("../plan-trigger-lib/claims.mjs");
  const key = claimKey(ctx.planDir, path);
  // Pending claim left by a crashed process on this host: pid cannot be alive.
  writeFileSync(join(dir, `${key}.json`), `${JSON.stringify({ pid: 999_999, host: hostname(), planDir: ctx.planDir, path, status: "pending", claimedAt: CLOCK, heartbeatAt: CLOCK })}\n`);
  const family = buildTrigger(ctx, "solo");
  await family.trigger.start();
  await drain(family.timers);
  check("死进程遗留 pending claim 被接管并注入一次", family.injected.length === 1, `injected=${family.injected.length}`);
  await family.trigger.stop();
}

async function caseRemoteLiveClaimBlocks() {
  const ctx = scenario("remote-live");
  const path = writePlan(ctx);
  const { claimKey } = await import("../plan-trigger-lib/claims.mjs");
  const dir = claimFileFor(ctx.stateDir, ctx.planDir, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${claimKey(ctx.planDir, path)}.json`),
    `${JSON.stringify({ pid: process.pid, host: "another-host", planDir: ctx.planDir, path, status: "pending", claimedAt: CLOCK, heartbeatAt: CLOCK })}\n`,
  );
  const solo = buildTrigger(ctx, "solo");
  await solo.trigger.start();
  await drain(solo.timers);
  check("其他 host 持有 pending claim 时不注入", solo.injected.length === 0, `injected=${solo.injected.length}`);
  await solo.trigger.stop();
}

async function caseDoneClaimBlocks() {
  const ctx = scenario("done-claim");
  const path = writePlan(ctx);
  const { claimKey } = await import("../plan-trigger-lib/claims.mjs");
  const dir = claimFileFor(ctx.stateDir, ctx.planDir, path);
  mkdirSync(dir, { recursive: true });
  // A dispatched path from a previous run: state may be gone, the claim remains.
  writeFileSync(
    join(dir, `${claimKey(ctx.planDir, path)}.json`),
    `${JSON.stringify({ pid: process.pid, host: "another-host", planDir: ctx.planDir, path, status: "done", claimedAt: CLOCK, heartbeatAt: CLOCK })}\n`,
  );
  const solo = buildTrigger(ctx, "solo");
  await solo.trigger.start();
  await drain(solo.timers);
  check("done claim 阻止再次注入", solo.injected.length === 0, `injected=${solo.injected.length}`);
  await solo.trigger.stop();
}

async function caseStopReleasesPendingClaim() {
  const ctx = scenario("release-on-stop");
  const path = writePlan(ctx);
  let calls = 0;
  const holder = buildTrigger(ctx, "holder", {
    sendPrompt: async () => {
      calls += 1;
      throw new Error("session busy");
    },
  });
  await holder.trigger.start();
  await drain(holder.timers);
  check("发送失败时保留 claim 并重试", calls >= 1 && existsSync(claimFileFor(ctx.stateDir, ctx.planDir, path)), `calls=${calls}`);
  await holder.trigger.stop();
  const claims = createClaimStore({ planDir: ctx.planDir, stateDir: ctx.stateDir });
  check("stop 释放未送达的 claim", claims.has(path) === false);
}

async function caseCrossProcess() {
  const ctx = scenario("cross-process");
  const path = writePlan(ctx);
  const child = join(ctx.root, "child.mjs");
  writeFileSync(
    child,
    [
      `import { createPlanTrigger } from ${JSON.stringify(pathToFileURL(join(LIB, "trigger.mjs")).href)};`,
      `import { existsSync } from "node:fs";`,
      `const planDir = ${JSON.stringify(ctx.planDir)};`,
      `const stateDir = ${JSON.stringify(ctx.stateDir)};`,
      `const go = ${JSON.stringify(join(ctx.root, "go"))};`,
      `const injected = [];`,
      `const trigger = createPlanTrigger({`,
      `  planDir, stateDir,`,
      `  logger: { info() {}, warn() {}, error() {} },`,
      `  listSessions: async () => [{ id: "ses_child", time: { updated: Date.now() } }],`,
      `  sendPrompt: async (id, text) => { injected.push(text); },`,
      `  quietMs: 20, pollMs: 250,`,
      `});`,
      `// Bounded wait: the parent writes the barrier immediately; 10s is a safety`,
      `// net so a missing barrier cannot hang the test forever.`,
      `for (let waited = 0; !existsSync(go) && waited < 10000; waited += 10) {`,
      `  await new Promise((r) => setTimeout(r, 10));`,
      `}`,
      `if (!existsSync(go)) { process.stdout.write(JSON.stringify({ injected: 0, error: "barrier timeout" })); process.exit(2); }`,
      `await trigger.start();`,
      `await new Promise((r) => setTimeout(r, 1500));`,
      `await trigger.stop();`,
      `process.stdout.write(JSON.stringify({ injected: injected.length }));`,
      `process.exit(0);`,
      "",
    ].join("\n"),
  );
  const children = Array.from({ length: 4 }, () =>
    spawn(process.execPath, [child], { stdio: ["ignore", "pipe", "pipe"] }),
  );
  // Release the barrier right after spawn: every child is already waiting on it,
  // so the four claim attempts really interleave instead of serialising.
  writeFileSync(join(ctx.root, "go"), "go");
  const results = await Promise.all(
    children.map(
      (process_) =>
        new Promise((resolve) => {
          let out = "";
          let err = "";
          process_.stdout.on("data", (chunk) => {
            out += chunk.toString();
          });
          process_.stderr.on("data", (chunk) => {
            err += chunk.toString();
          });
          process_.on("exit", (code) => resolve({ code, out, err }));
        }),
    ),
  );
  const parsed = results.map((r) => {
    try {
      return JSON.parse(r.out);
    } catch {
      return { injected: 0, parseError: r.out, stderr: r.err };
    }
  });
  const total = parsed.reduce((sum, item) => sum + (item.injected || 0), 0);
  check(
    "4 个并发进程共用 stateDir：同路径总注入 1 次",
    total === 1,
    `total=${total} results=${JSON.stringify(parsed)} exit=${results.map((r) => r.code).join(",")}`,
  );
  // All children must have seen the plan before the barrier to keep the race
  // real; a child that exits early would trivially produce total=1.
  check("并发子进程全部完成", results.every((r) => r.code === 0), `codes=${results.map((r) => r.code).join(",")}`);
}

async function caseStaleTakeoverRace() {
  // N processes reclaim the same stale claim at once: the `.lock` serialises the
  // re-read + recreate, so exactly one may win. Without it a bare rename let a
  // second reclaimer steal the winner's fresh claim and both would inject.
  const ctx = scenario("stale-race");
  const path = writePlan(ctx);
  const dir = claimFileFor(ctx.stateDir, ctx.planDir, path);
  mkdirSync(dir, { recursive: true });
  const { claimKey } = await import("../plan-trigger-lib/claims.mjs");
  writeFileSync(
    join(dir, `${claimKey(ctx.planDir, path)}.json`),
    `${JSON.stringify({ pid: 999_999, host: hostname(), planDir: ctx.planDir, path, status: "pending", claimedAt: CLOCK, heartbeatAt: CLOCK })}\n`,
  );
  const child = join(ctx.root, "claim-child.mjs");
  writeFileSync(
    child,
    [
      `import { createClaimStore } from ${JSON.stringify(pathToFileURL(join(LIB, "claims.mjs")).href)};`,
      `import { existsSync } from "node:fs";`,
      `const go = ${JSON.stringify(join(ctx.root, "claim-go"))};`,
      `const store = createClaimStore({ planDir: ${JSON.stringify(ctx.planDir)}, stateDir: ${JSON.stringify(ctx.stateDir)}, now: () => ${CLOCK} });`,
      `// Bounded wait: barrier is written by the parent right after spawn.`,
      `for (let waited = 0; !existsSync(go) && waited < 10000; waited += 2) {`,
      `  await new Promise((r) => setTimeout(r, 2));`,
      `}`,
      `if (!existsSync(go)) { process.stdout.write(JSON.stringify({ claimed: false, error: "barrier timeout" })); process.exit(2); }`,
      `const claimed = store.claim(${JSON.stringify(path)});`,
      // The winner must stay alive while contenders re-read the claim: a dead
      // owner is legitimately recoverable (crash recovery), so exiting at once
      // would test recovery, not the takeover mutual exclusion.
      `if (claimed) await new Promise((r) => setTimeout(r, 600));`,
      `process.stdout.write(JSON.stringify({ claimed }));`,
      "",
    ].join("\n"),
  );
  const children = Array.from({ length: 6 }, () =>
    spawn(process.execPath, [child], { stdio: ["ignore", "pipe", "pipe"] }),
  );
  writeFileSync(join(ctx.root, "claim-go"), "go");
  const results = await Promise.all(
    children.map(
      (process_) =>
        new Promise((resolve) => {
          let out = "";
          process_.stdout.on("data", (chunk) => {
            out += chunk.toString();
          });
          process_.on("exit", (code) => resolve({ code, out }));
        }),
    ),
  );
  const winners = results
    .map((r) => {
      try {
        return JSON.parse(r.out).claimed;
      } catch {
        return false;
      }
    })
    .filter(Boolean).length;
  check("6 个进程并发抢占 stale claim：恰好 1 个赢家", winners === 1, `winners=${winners} results=${JSON.stringify(results.map((r) => r.out))}`);
}

async function main() {
  mkdirSync(ROOT, { recursive: true });
  const realNow = Date.now;
  Date.now = () => CLOCK;
  try {
    await caseTwoHostsOneProcess();
    await caseDeadOwnerReclaimed();
    await caseRemoteLiveClaimBlocks();
    await caseDoneClaimBlocks();
    await caseStopReleasesPendingClaim();
  } finally {
    Date.now = realNow;
  }
  await caseCrossProcess();
  await caseStaleTakeoverRace();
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
