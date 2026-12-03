// Stable project-root resolution for watcher host keys.
//
// OpenCode reports the session directory, which can move into any subdirectory
// of a project. Keying watchers by that raw directory spawns a second watcher
// for <subdir>/plan (usually missing) while the real <root>/plan watcher keeps
// running. Resolve the nearest directory carrying a project marker instead, so
// every subdirectory session reuses the same root and the same plan/ watcher.
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hasProjectMarker(directory) {
  // .git is a directory in a normal checkout and a file in a worktree.
  if (existsSync(join(directory, ".git"))) return true;
  return isDirectory(join(directory, "plan"));
}

// Nearest ancestor (including the directory itself) carrying .git or plan/.
// Falls back to the directory's normalized real path when nothing matches.
export function resolveProjectRoot(directory) {
  if (typeof directory !== "string" || directory.length === 0) return undefined;
  let current;
  try {
    current = realpathSync(directory);
  } catch {
    current = resolve(directory);
  }
  const fallback = current;
  const filesystemRoot = parse(current).root;
  // Invariant: `current` is an absolute ancestor of the original directory.
  // Variant: distance(current, filesystemRoot) strictly decreases every
  // iteration, so the loop reaches the filesystem root in finite steps.
  while (true) {
    if (hasProjectMarker(current)) return current;
    if (current === filesystemRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fallback;
}

export function resolvePlanDir(directory) {
  const root = resolveProjectRoot(directory);
  return root === undefined ? undefined : join(root, "plan");
}