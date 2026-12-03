// Regression test: after the missing-directory give-up point, a recreated
// directory must not resurrect a watcher (issue a8eff400 point 3: a stale
// session directory kept `include/plan` polling from 02:35 to 07:58).
//
// Unlike tests/missing-dir.mjs (fake timers, injected watchFn), this case uses
// real fs.watch and real timers, so it proves the behaviour instead of the
// call count: write a plan into a recreated directory and wait; the new code
// must stay silent until an explicit scan, the old code injects on the fs event.
//
// Exit code 0 = pass; 1 = fail.
// PLAN_TRIGGER_LIB can point at another library copy to contrast old behaviour.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-zombie-watcher.${process.pid}`);
const LIB = resolve(process.env.PLAN_TRIGGER_LIB || join(HERE, "..", "plan-trigger-lib"));
const GIVE_UP_MS = 400;
const POLL_MS = 100;
const EVENT_WAIT_MS = 1200;

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail === undefined ? "" : ` -> ${detail}`}`);
}

const sleep = (ms) => new Promise((resolve_) => setTimeout(resolve_, ms));

async function main() {
  const { createPlanWatcher } = await import(pathToFileURL(join(LIB, "watcher.mjs")).href);
  const { createStateStore } = await import(pathToFileURL(join(LIB, "state.mjs")).href);

  const planDir = join(ROOT, "late", "plan");
  const stateDir = join(ROOT, "state");
  mkdirSync(stateDir, { recursive: true });
  const injected = [];
  const logs = [];
  const watcher = createPlanWatcher({
    planDir,
    state: createStateStore({ planDir, stateDir }),
    logger: {
      info: (msg, data) => logs.push({ level: "info", msg, data }),
      warn: (msg, data) => logs.push({ level: "warn", msg, data }),
      error: (msg, data) => logs.push({ level: "error", msg, data }),
    },
    onReady: (path) => injected.push(path),
    quietMs: 20,
    pollMs: POLL_MS,
    missingDirGiveUpMs: GIVE_UP_MS,
  });

  await watcher.start();
  await sleep(GIVE_UP_MS + POLL_MS * 3);
  const stopped = logs.filter((entry) => entry.msg === "plan directory absent; stopped polling");
  check("目录长期缺失后停止轮询", stopped.length === 1, JSON.stringify(logs.map((e) => e.msg)));
  check("停止前没有注入", injected.length === 0, `injected=${injected.length}`);

  // Recreate the directory and write a plan: only an fs.watch callback could
  // deliver this without an explicit scan.
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, "wake.md"), "# plan\n\n- [ ] wake\n");
  await sleep(EVENT_WAIT_MS);
  check(
    "give-up 后目录恢复不自动注入（watcher 未被重建）",
    injected.length === 0,
    `injected=${injected.length}（旧版会因 fs.watch 重建而注入）`,
  );

  // The host may recreate the trigger; an explicit scan must still work.
  await watcher.scanNow();
  await sleep(200);
  check("显式扫描可注入（功能未丢失）", injected.length === 1, `injected=${injected.length}`);

  // Decisive contrast: after the give-up point, an explicit scan must not
  // re-attach fs.watch. If it did (pre-fix behaviour), the next write would be
  // delivered by a watch event instead of staying silent until another scan.
  writeFileSync(join(planDir, "after-scan.md"), "# plan\n\n- [ ] after scan\n");
  await sleep(EVENT_WAIT_MS);
  check(
    "give-up 后显式扫描不重建 watcher（后续写入不自动注入）",
    injected.length === 1,
    `injected=${injected.length}（旧版在 scanNow 里会重建 watcher，此处会变成 2）`,
  );

  await watcher.stop();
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
