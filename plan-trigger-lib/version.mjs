// Runtime build fingerprint.
//
// A running OpenCode process keeps the plugin modules it loaded at start. After
// a package update replaces the library on disk, the process keeps injecting
// with the old code and the log says nothing about it (issue a8eff400 point 3).
// Logging `loaded` vs `disk` digests at startup makes "upgraded but not
// reloaded" observable with a single `rg` over the log.
//
// The digest covers the library directory content itself (sorted file names +
// content), so it is independent of git or any external version file.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LIB_DIR = dirname(fileURLToPath(import.meta.url));

// `loadedDigest` is computed once, while this module is being evaluated: that is
// exactly the code the host has in memory. Any later install changes `diskDigest`
// and the mismatch is reported.
export const loadedDigest = digestOf(LIB_DIR);

export function digestOf(libDir = LIB_DIR) {
  let names;
  try {
    names = readdirSync(libDir).filter((name) => name.endsWith(".mjs")).sort();
  } catch {
    return "unavailable";
  }
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name);
    hash.update("\u0000");
    try {
      hash.update(readFileSync(join(libDir, name)));
    } catch {
      hash.update("<unreadable>");
    }
    hash.update("\u0000");
  }
  return hash.digest("hex").slice(0, 16);
}

// Recomputed on each call so a restart-or-reload decision can be made at any
// point in the process lifetime, not only at module load.
export function buildInfo(libDir = LIB_DIR) {
  const diskDigest = digestOf(libDir);
  return { libDir, digest: loadedDigest, diskDigest, stale: diskDigest !== loadedDigest };
}
