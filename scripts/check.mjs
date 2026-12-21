// Self-contained check runner used by `npm run check` and CI.
//
// 1. Syntax-check every JavaScript module shipped or used by tests.
// 2. Run every tests/*.mjs regression script in order.
//
// Host load-path verification (tests/verify-plugin-contract.sh) needs a real
// OpenCode host and therefore stays a separate pre-commit gate.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIRS = ["plugin", "plan-trigger-lib", "scripts", "tests"];

function listModules(dir) {
  const files = [];
  for (const name of readdirSync(join(ROOT, dir)).sort()) {
    const full = join(ROOT, dir, name);
    if (statSync(full).isDirectory()) {
      files.push(...listModules(join(dir, name)));
    } else if (name.endsWith(".mjs") || name.endsWith(".js")) {
      files.push(full);
    }
  }
  return files;
}

function run(label, command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`FAIL: ${label} (exit ${result.status ?? "signal"})`);
    return false;
  }
  return true;
}

let failed = 0;

for (const file of SOURCE_DIRS.flatMap(listModules)) {
  if (!run(`syntax ${relative(ROOT, file)}`, process.execPath, ["--check", file])) {
    failed += 1;
  }
}

const tests = readdirSync(join(ROOT, "tests"))
  .filter((name) => name.endsWith(".mjs"))
  .sort();

for (const name of tests) {
  if (!run(`test ${name}`, process.execPath, [join(ROOT, "tests", name)])) {
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log(`\nall checks passed (${tests.length} test scripts)`);
