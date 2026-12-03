// Regression test: the plugin must key watchers by a stable project root, not
// by the raw session directory. A session moving into a subdirectory (for
// example <root>/include) must reuse <root>/plan instead of watching
// <root>/include/plan forever.
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePlanDir, resolveProjectRoot } from "../plan-trigger-lib/project.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, `.tmp-project-root.${process.pid}`);

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail ? ` -> ${detail}` : ""}`);
}

function touchDir(path) {
  mkdirSync(path, { recursive: true });
}

function main() {
  mkdirSync(ROOT, { recursive: true });

  // Case 1: git repository root with plan/; session directory is a subdirectory.
  {
    const repo = join(ROOT, "repo");
    touchDir(join(repo, ".git"));
    touchDir(join(repo, "plan"));
    const include = join(repo, "include");
    touchDir(include);
    const expected = realpathSync(repo);
    check("子目录会话解析到 git 项目根", resolveProjectRoot(include) === expected, resolveProjectRoot(include));
    check("子目录会话使用项目根 plan 目录", resolvePlanDir(include) === join(expected, "plan"), resolvePlanDir(include));
  }

  // Case 2: no .git, but a plan/ directory marks the project root.
  {
    const plain = join(ROOT, "plain");
    touchDir(join(plain, "plan"));
    const sub = join(plain, "src", "nested");
    touchDir(sub);
    const expected = realpathSync(plain);
    check("无 git 时以 plan/ 定位项目根", resolveProjectRoot(sub) === expected, resolveProjectRoot(sub));
  }

  // Case 3: nested project with its own plan/ inside an outer repository.
  {
    const outer = join(ROOT, "outer");
    touchDir(join(outer, ".git"));
    const nested = join(outer, "nested");
    touchDir(join(nested, "plan"));
    const sub = join(nested, "src");
    touchDir(sub);
    const expected = realpathSync(nested);
    check("嵌套项目取最近的 plan/ 标记", resolveProjectRoot(sub) === expected, resolveProjectRoot(sub));
  }

  // Case 4: a not-yet-created subdirectory still resolves to the stable root
  // instead of producing a new watcher path.
  {
    const expectedRoot = resolveProjectRoot(HERE);
    const missing = join(ROOT, "missing", "deeper");
    check("不存在的子目录解析到既有项目根", resolveProjectRoot(missing) === expectedRoot, resolveProjectRoot(missing));
    check("不存在的子目录 plan 路径跟随项目根", resolvePlanDir(missing) === join(expectedRoot, "plan"), resolvePlanDir(missing));
  }

  // Case 5: symlinked session directory resolves to the real project root.
  {
    const repo = join(ROOT, "repo");
    const link = join(ROOT, "repo-link");
    symlinkSync(repo, link);
    const expected = realpathSync(repo);
    check("软链接会话目录解析真实项目根", resolveProjectRoot(link) === expected, resolveProjectRoot(link));
  }

  // Case 6: empty/invalid input is rejected.
  {
    check("空目录返回 undefined", resolveProjectRoot("") === undefined);
    check("非字符串返回 undefined", resolveProjectRoot(undefined) === undefined);
    check("空目录 plan 返回 undefined", resolvePlanDir("") === undefined);
  }

  rmSync(ROOT, { recursive: true, force: true });

  if (failed > 0) {
    console.log(`\n${failed} 项失败`);
    process.exit(1);
  }
  console.log("\n全部通过");
}

try {
  main();
} catch (error) {
  console.error(error);
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(1);
}