// Regression test: a running process must log which code it loaded, and must
// warn when the installed library on disk differs from what is in memory.
//
// Issue a8eff400 point 3: an installed copy was upgraded at 03:10 while the
// process started at 02:35 kept injecting with the old code until 03:44, and
// nothing in the log said so. `plan-trigger loaded` now carries `digest` +
// `diskDigest`, and a mismatch adds a warn line.
//
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { digestOf } from "../plan-trigger-lib/version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-version-selfcheck.${process.pid}`);
const LIB = join(HERE, "..", "plan-trigger-lib");

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail === undefined ? "" : ` -> ${detail}`}`);
}

function copyLib(dst) {
  mkdirSync(dst, { recursive: true });
  for (const name of readdirSync(LIB)) {
    if (!name.endsWith(".mjs")) continue;
    copyFileSync(join(LIB, name), join(dst, name));
  }
}

function makeLogger(logs) {
  return {
    info: (msg, data) => logs.push({ level: "info", msg, data }),
    warn: (msg, data) => logs.push({ level: "warn", msg, data }),
    error: (msg, data) => logs.push({ level: "error", msg, data }),
  };
}

async function main() {
  mkdirSync(ROOT, { recursive: true });

  const snapshot = join(ROOT, "lib-snapshot");
  copyLib(snapshot);

  check("同一目录内容摘要稳定", digestOf(snapshot) === digestOf(join(LIB)), `${digestOf(snapshot)} vs ${digestOf(LIB)}`);

  // 1) Loaded == disk: no warning, and the loaded line carries both digests.
  {
    const libDir = join(ROOT, "same-version-lib");
    copyLib(libDir);
    const { createPlanTrigger } = await import(`file://${join(libDir, "trigger.mjs")}?same`);
    mkdirSync(join(ROOT, "same-plan"), { recursive: true });
    const logs = [];
    const trigger = createPlanTrigger({
      planDir: join(ROOT, "same-plan"),
      stateDir: join(ROOT, "same-state"),
      logger: makeLogger(logs),
      listSessions: async () => [],
      sendPrompt: async () => {},
      pollMs: 3_600_000,
    });
    await trigger.start();
    await trigger.stop();
    const loaded = logs.filter((entry) => entry.msg === "plan-trigger loaded");
    const stale = logs.filter((entry) => entry.msg.startsWith("plan-trigger running copy differs from disk"));
    check("启动记录 loaded 日志一条", loaded.length === 1, JSON.stringify(loaded));
    check("loaded 日志含 digest 与 diskDigest", typeof loaded[0]?.data?.digest === "string" && typeof loaded[0]?.data?.diskDigest === "string", JSON.stringify(loaded[0]?.data));
    check("同版本 digest 相等", loaded[0]?.data?.digest === loaded[0]?.data?.diskDigest, `${loaded[0]?.data?.digest} vs ${loaded[0]?.data?.diskDigest}`);
    check("同版本不输出重启告警", stale.length === 0, JSON.stringify(stale));
  }

  // 2) Module loaded, then disk replaced: warning appears with both digests.
  {
    const libDir = join(ROOT, "upgraded-lib");
    copyLib(libDir);
    const modUrl = `file://${join(libDir, "trigger.mjs")}?upgrade`;
    const { createPlanTrigger } = await import(modUrl);
    // Simulate a package update replacing the library after the process started.
    writeFileSync(join(libDir, "claims.mjs"), "\n// upgraded\n", { flag: "a" });
    mkdirSync(join(ROOT, "up-plan"), { recursive: true });
    const logs = [];
    const trigger = createPlanTrigger({
      planDir: join(ROOT, "up-plan"),
      stateDir: join(ROOT, "up-state"),
      logger: makeLogger(logs),
      listSessions: async () => [],
      sendPrompt: async () => {},
      pollMs: 3_600_000,
    });
    await trigger.start();
    await trigger.stop();
    const stale = logs.filter((entry) => entry.msg.startsWith("plan-trigger running copy differs from disk"));
    check("磁盘升级后输出重启告警一条", stale.length === 1, JSON.stringify(stale));
    check(
      "告警含两个不同摘要",
      typeof stale[0]?.data?.digest === "string" &&
        typeof stale[0]?.data?.diskDigest === "string" &&
        stale[0].data.digest !== stale[0].data.diskDigest,
      JSON.stringify(stale[0]?.data),
    );
    check("告警为 warn 级别", stale[0]?.level === "warn", stale[0]?.level);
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
