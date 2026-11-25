// Durable per-plan-directory state: which plan file signatures already triggered an injection.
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

export function createStateStore({ planDir, stateDir } = {}) {
  const root = stateDir || join(homedir(), ".local", "state", "opencode-plan-trigger");
  const digest = createHash("sha1").update(planDir).digest("hex").slice(0, 16);
  const file = join(root, `state-${digest}.json`);
  let initialized = false;
  let processed = new Map();
  // Last stale re-injection time per path. Kept in the same v1 file as an
  // optional map so older state files (no `staleAt`) still load unchanged.
  let staleAt = new Map();

  function load() {
    try {
      if (!existsSync(file)) return false;
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (!raw || raw.version !== VERSION || raw.planDir !== planDir) return false;
      const entries = raw.processed && typeof raw.processed === "object" ? raw.processed : {};
      processed = new Map(Object.entries(entries).filter(([key, value]) => typeof key === "string" && typeof value === "string"));
      const stale = raw.staleAt && typeof raw.staleAt === "object" ? raw.staleAt : {};
      staleAt = new Map(
        Object.entries(stale).filter(
          ([key, value]) => typeof key === "string" && typeof value === "number" && Number.isFinite(value),
        ),
      );
      initialized = true;
      return true;
    } catch {
      processed = new Map();
      staleAt = new Map();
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
      staleAt: Object.fromEntries(staleAt),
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
    staleAt = new Map();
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

  function has(path, signature) {
    const stored = processed.get(path);
    if (stored === undefined) return false;
    if (signature === undefined) return true;
    return stored === signature;
  }

  function mark(path, signature) {
    ensureLoaded();
    const value = signature === undefined ? fileSignature(path) : signature;
    processed.set(path, value === undefined ? "unknown" : value);
    // A new content signature means real progress; let the stale window restart.
    staleAt.delete(path);
    save();
  }

  function forget(path) {
    const removed = processed.delete(path);
    const removedStale = staleAt.delete(path);
    if (!removed && !removedStale) return false;
    save();
    return true;
  }

  function lastStaleAt(path) {
    return staleAt.get(path);
  }

  function markStale(path, at = Date.now()) {
    ensureLoaded();
    staleAt.set(path, at);
    save();
  }

  function prune(existing) {
    let changed = false;
    for (const path of [...processed.keys()]) {
      if (!existing.has(path)) {
        processed.delete(path);
        changed = true;
      }
    }
    for (const path of [...staleAt.keys()]) {
      if (!existing.has(path)) {
        staleAt.delete(path);
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  return {
    get initialized() {
      return initialized;
    },
    load,
    save,
    baseline,
    has,
    mark,
    forget,
    lastStaleAt,
    markStale,
    prune,
  };
}