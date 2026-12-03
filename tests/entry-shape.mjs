// Regression test: the plugin entry must be able to construct the trigger.
//
// Issue 0daf3f85 P0: plugin/plan-trigger.ts calls
//   createPlanTrigger({ planDir, logger, listSessions, sendPrompt })
// and never passes stateDir. 153e0f6 made stateDir a hard requirement inside the
// claim store, so the real entry threw `createClaimStore requires stateDir` at
// load time and the whole plugin disappeared. Every unit test passed because each
// one passed stateDir explicitly; the gap was a test shaped like the entry.
//
// This file uses the exact entry shape (no stateDir, logger from createLogger())
// and proves the trigger still works: a plan written while running is injected
// once, and the claim/state records land in the single default root.
//
// Exit code 0 = pass; 1 = fail.
// PLAN_TRIGGER_LIB can point at another library copy to contrast old behaviour.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-entry-shape.${process.pid}`);
const LIB = resolve(process.env.PLAN_TRIGGER_LIB || join(HERE, "..", "plan-trigger-lib"));
const WAIT_MS = 4_000;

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
// Polling helper: the deadline is the termination argument — each sleep of
// 25 ms strictly decreases the remaining budget, which is bounded below by 0,
// so the loop can only exit by the predicate becoming true or the budget
// running out (never by an arbitrary attempt count).
async function waitFor(predicate) {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

async function main() {
  mkdirSync(ROOT, { recursive: true });
  // Point the default state root at the test dir before any library call:
  // os.homedir() reads HOME, so omitting stateDir still stays isolated.
  const realHome = process.env.HOME;
  process.env.HOME = ROOT;

  const { createPlanTrigger } = await import(pathToFileURL(join(LIB, "trigger.mjs")).href);
  const { createLogger } = await import(pathToFileURL(join(LIB, "logger.mjs")).href);
  // paths.mjs only exists in the fixed library; the contrast run against the
  // 153e0f6 tree must fail on the entry shape, not on a missing import.
  const { defaultStateDir } = await import(pathToFileURL(join(LIB, "paths.mjs")).href).catch(() => ({
    defaultStateDir: () => join(process.env.HOME, ".local", "state", "opencode-plan-trigger"),
  }));

  // The single default root: HOME was redirected to ROOT above.
  const stateRoot = defaultStateDir();
  const planDir = join(ROOT, "project", "plan");
  mkdirSync(planDir, { recursive: true });
  const injected = [];
  const logger = createLogger();

  // Capture the entry-shaped result in a closed scope so the failure path below
  // cannot continue with a partially constructed value.
  let trigger;
  try {
    // Exact entry shape from plugin/plan-trigger.ts:26-31 (no stateDir).
    trigger = createPlanTrigger({
      planDir,
      logger,
      listSessions: async () => [{ id: "ses_test" }],
      sendPrompt: async (sessionID, text) => {
        injected.push({ sessionID, text });
      },
      quietMs: 20,
      pollMs: 200,
    });
    check("入口形状（不传 stateDir）可构造 trigger", true);
  } catch (error) {
    check("入口形状（不传 stateDir）可构造 trigger", false, String(error));
  }

  if (!trigger) {
    process.env.HOME = realHome;
    rmSync(ROOT, { recursive: true, force: true });
    console.log(`\n${failed} 项失败`);
    process.exit(1);
  }

  check("默认状态根指向 HOME 下的统一目录", defaultStateDir() === join(ROOT, ".local", "state", "opencode-plan-trigger"), defaultStateDir());

  await trigger.start();
  const plan = join(planDir, "created-at-runtime.md");
  writeFileSync(plan, "# plan\n\n- [ ] only once\n");

  const delivered = await waitFor(() => injected.length > 0);
  check("运行时写入的 plan 被注入", delivered && injected.length === 1, `injected=${injected.length}`);
  check(
    "注入内容带项目内相对路径",
    injected[0]?.text === "请严格遵守./plan/created-at-runtime.md的内容，完成所有的任务",
    injected[0]?.text,
  );

  const claimDir = join(stateRoot, "claims");
  const recordFile = existsSync(claimDir)
    ? (() => {
        const dirs = readdirSync(claimDir);
        const name = dirs.length === 1 ? dirs[0] : undefined;
        if (!name) return undefined;
        return join(claimDir, name, readdirSync(join(claimDir, name))[0]);
      })()
    : undefined;
  check("claim 记录落默认状态根", recordFile !== undefined, `claimDir=${claimDir}`);
  if (recordFile) {
    const record = JSON.parse(readFileSync(recordFile, "utf8"));
    check("送达后 claim 为 done", record.status === "done", record.status);
  }
  check(
    "state 文件与 claim 同根（单一默认根）",
    readdirSync(stateRoot).some((name) => name.startsWith("state-") && name.endsWith(".json")),
    JSON.stringify(readdirSync(stateRoot)),
  );

  await trigger.stop();
  process.env.HOME = realHome;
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
