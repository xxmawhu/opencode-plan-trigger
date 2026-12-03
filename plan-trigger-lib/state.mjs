// Durable per-plan-directory state: which plan paths already triggered an
// injection. Dedupe is path-level: a plan path is injected once per run, and a
// recorded path is skipped at startup even when its content changed.
//
// The JSON file is the same-host memory. Cross-process/cross-host dedupe lives
// in the claim store (claims.mjs), because two processes can scan the same
// planDir before either has written this file. `has()` therefore consults both,
// and `mark()` also flips the claim to `done` so a later process still dedupes
// even if this state file is removed.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClaimStore } from "./claims.mjs";

const VERSION = 1;

export function fileSignature(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return undefined;
    return `${stat.dev}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

export function createStateStore({ planDir, stateDir, claims: injectedClaims } = {}) {
  const root = stateDir || join(homedir(), ".local", "state", "opencode-plan-trigger");
  const digest = createHash("sha1").update(planDir).digest("hex").slice(0, 16);
  const file = join(root, `state-${digest}.json`);
  const claims = injectedClaims || createClaimStore({ planDir, stateDir: root });
  let initialized = false;
  let processed = new Map();

  function load() {
    try {
      if (!existsSync(file)) return false;
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (!raw || raw.version !== VERSION || raw.planDir !== planDir) return false;
      const entries = raw.processed && typeof raw.processed === "object" ? raw.processed : {};
      processed = new Map(Object.entries(entries).filter(([key, value]) => typeof key === "string" && typeof value === "string"));
      initialized = true;
      return true;
    } catch {
      processed = new Map();
      initialized = false;
      return false;
    }
  }

  function save() {
    const payload = {
      version: VERSION,
      planDir,
      initializedAt: new Date().toISOString(),
      processed: Object.fromEntries(processed),
    };
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      if (!existsSync(root)) mkdirSync(root, { recursive: true });
      writeFileSync(tmp, JSON.stringify(payload, null, 2));
      renameSync(tmp, file);
      return true;
    } catch {
      // Keep the previous good state file; only clean up the partial temp file.
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Best effort only.
      }
      return false;
    }
  }

  function baseline(paths) {
    processed = new Map();
    for (const path of paths) {
      const signature = fileSignature(path);
      if (signature !== undefined) processed.set(path, signature);
    }
    initialized = true;
    save();
  }

  // Writes must never drop records already on disk, so load once before the
  // first mutation when the caller did not load explicitly.
  function ensureLoaded() {
    if (!initialized) load();
  }

  // Path-level check: the stored signature is diagnostic only. Content edits
  // must not make a plan eligible for a second injection in the same run.
  function has(path) {
    return processed.has(path) || claims.has(path);
  }

  function mark(path) {
    ensureLoaded();
    const value = fileSignature(path);
    processed.set(path, value === undefined ? "unknown" : value);
    claims.complete(path);
    save();
  }

  function forget(path) {
    const removed = processed.delete(path);
    if (!removed) return false;
    save();
    return true;
  }

  return {
    claims,
    get initialized() {
      return initialized;
    },
    load,
    save,
    baseline,
    has,
    mark,
    forget,
  };
}
