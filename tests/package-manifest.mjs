// Package shape test: verifies the npm package manifest, root export and the
// files npm will actually publish. Runs offline with standard Node/npm only.
// Exit code 0 = all cases pass; 1 = at least one case failed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

let failed = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log(`PASS: ${label}`);
    return;
  }
  failed += 1;
  console.log(`FAIL: ${label}${detail === undefined ? "" : ` -> ${detail}`}`);
}

async function main() {
  check("包名为 opencode-plan-trigger", pkg.name === "opencode-plan-trigger", pkg.name);
  check("声明为 ESM", pkg.type === "module", pkg.type);
  check("许可证为 MIT 且存在 LICENSE", pkg.license === "MIT" && existsSync(join(ROOT, "LICENSE")), pkg.license);
  check(
    "repository.url 指向 GitHub 仓库",
    pkg.repository?.url === "git+https://github.com/xxmawhu/opencode-plan-trigger.git",
    pkg.repository?.url,
  );
  check("exports. 指向入口文件", pkg.exports?.["."] === "./plugin/plan-trigger.js", pkg.exports?.["."]);
  check("入口文件存在", existsSync(join(ROOT, "plugin", "plan-trigger.js")));
  check("无第三方运行时依赖", !pkg.dependencies || Object.keys(pkg.dependencies).length === 0);

  // Self-reference resolves through package.json exports, exactly like the host
  // importing the installed npm package by name.
  let mod;
  try {
    mod = await import("opencode-plan-trigger");
  } catch (error) {
    check("按包名默认导入入口", false, String(error));
  }
  if (mod) {
    const entry = mod.default;
    check("默认导出为对象", entry !== null && typeof entry === "object");
    check("默认导出 id=plan-trigger", entry?.id === "plan-trigger", entry?.id);
    check("v1 server 为函数", typeof entry?.server === "function");
    check("v2 setup 为函数", typeof entry?.setup === "function");
  }

  // Direct entry import keeps the plugin entry constructible from the source tree.
  const direct = await import(pathToFileURL(join(ROOT, "plugin", "plan-trigger.js")).href);
  check("直接导入入口与包导出相同", direct.default === mod?.default);

  const pack = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  check("npm pack --dry-run 成功", pack.status === 0, pack.stderr?.trim());
  let packed = [];
  if (pack.status === 0) {
    try {
      const parsed = JSON.parse(pack.stdout);
      packed = parsed[0]?.files?.map((file) => file.path) ?? [];
    } catch (error) {
      check("npm pack --dry-run 输出可解析", false, String(error));
    }
  }
  const files = new Set(packed);
  const libFiles = readdirSync(join(ROOT, "plan-trigger-lib"))
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => `plan-trigger-lib/${name}`);

  check("发布包含 package.json", files.has("package.json"), [...files].join(","));
  check("发布包含 README.md", files.has("README.md"));
  check("发布包含 LICENSE", files.has("LICENSE"));
  check("发布包含插件入口", files.has("plugin/plan-trigger.js"));
  for (const lib of libFiles) {
    check(`发布包含 ${lib}`, files.has(lib));
  }
  const leaked = packed.filter((file) => file.startsWith("tests/") || file.startsWith("scripts/") || file.startsWith("memory/"));
  check("发布不包含测试/脚本/运行时目录", leaked.length === 0, leaked.join(","));

  if (failed > 0) {
    console.log(`\n${failed} 项失败`);
    process.exit(1);
  }
  console.log("\n全部通过");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
