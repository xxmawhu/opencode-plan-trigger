// Watches <project>/plan with fs.watch plus a periodic polling fallback.
// A file is ready when it is a regular non-empty file and its signature has not
// changed for the quiet window.
//
// Dedupe is path-level per run: once a path is handed to the injector it is
// never dispatched again in this process, no matter how often the file is
// edited. The durable state only supplies the startup baseline.
import { readdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";

const IGNORED_NAMES = new Set([".gitkeep", ".DS_Store"]);
const IGNORED_SUFFIXES = [".tmp", ".temp", ".part", ".crdownload", ".swp", ".swo", "~"];

function isPlanCandidate(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name.startsWith(".")) return false;
  if (IGNORED_NAMES.has(name)) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (IGNORED_SUFFIXES.some((suffix) => name.endsWith(suffix))) return false;
  return true;
}

function signatureOf(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return undefined;
    return {
      signature: `${stat.dev}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

function unref(timer) {
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

export function createPlanWatcher({
  planDir,
  state,
  logger,
  onReady,
  quietMs = 800,
  pollMs = 30_000,
  baselineGraceMs = 10 * 60_000,
  missingDirGiveUpMs = 30 * 60_000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  watchFn = watch,
} = {}) {
  let watcher;
  let pollTimer;
  let startedAt = Date.now();
  let baselineDone = false;
  let missingSince;
  let missingLoggedAt = 0;
  let pollStopped = false;
  let watchAttempts = 0;
  const candidates = new Map();
  // Paths already handed to the injector in this process.
  const dispatched = new Set();

  // Returns undefined when the directory itself is unreadable, which lets the
  // caller skip pruning (a transient mount loss must not erase state).
  function listFiles() {
    let entries;
    try {
      entries = readdirSync(planDir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const files = [];
    for (const entry of entries) {
      if (!isPlanCandidate(entry.name)) continue;
      const path = join(planDir, entry.name);
      const info = signatureOf(path);
      if (info) files.push({ path, ...info });
    }
    return files;
  }

  function cancel(path) {
    const candidate = candidates.get(path);
    if (!candidate) return;
    clearTimeoutFn(candidate.timer);
    candidates.delete(path);
  }

  // A missing file only drops an unrecorded candidate. Paths already dispatched
  // or recorded stay deduped: an editor that saves via unlink+rename must not
  // turn one plan into a second injection.
  function forgetUnrecorded(path) {
    cancel(path);
    if (dispatched.has(path) || state.has(path)) return;
    state.forget(path);
  }

  function dispatch(path) {
    candidates.delete(path);
    if (dispatched.has(path) || state.has(path)) return;
    try {
      const result = onReady(path);
      if (result && typeof result.catch === "function") {
        result.catch((error) => logger?.error("plan ready handler failed", { path, error: String(error) }));
      }
      if (result !== false) dispatched.add(path);
    } catch (error) {
      logger?.error("plan ready handler threw", { path, error: String(error) });
    }
  }

  function schedule(path, info) {
    if (dispatched.has(path) || state.has(path)) return;
    // Drop a stale candidate before the quiet window; otherwise a deferred
    // change can be blocked forever by an already-fired timer entry.
    cancel(path);
    const candidate = { signature: info.signature, size: info.size, timer: undefined };
    candidates.set(path, candidate);
    candidate.timer = unref(
      setTimeoutFn(() => {
        const current = candidates.get(path);
        if (current !== candidate) return;
        if (dispatched.has(path) || state.has(path)) {
          cancel(path);
          return;
        }
        const latest = signatureOf(path);
        if (!latest) {
          forgetUnrecorded(path);
          return;
        }
        if (latest.signature !== candidate.signature) {
          schedule(path, latest);
          return;
        }
        if (latest.size === 0) {
          // Empty files are ignored until a later write event or poll sees content.
          cancel(path);
          return;
        }
        dispatch(path);
      }, quietMs),
    );
  }

  function consider(name) {
    if (!isPlanCandidate(name)) return;
    const path = join(planDir, name);
    const info = signatureOf(path);
    if (!info) {
      forgetUnrecorded(path);
      return;
    }
    if (dispatched.has(path) || state.has(path)) return;
    schedule(path, info);
  }

  // The durable state is a startup baseline only: plan paths recorded before
  // this run were already delivered or deliberately skipped, and their content
  // may change without earning a second injection.
  function baselineIfNeeded(files) {
    if (baselineDone) return;
    baselineDone = true;
    if (state.initialized) return;
    const cutoff = startedAt - baselineGraceMs;
    const baselinePaths = [];
    for (const file of files) {
      if (file.mtimeMs > cutoff) continue;
      baselinePaths.push(file.path);
      logger?.info("baseline skip existing plan", {
        path: file.path,
        mtime: new Date(file.mtimeMs).toISOString(),
      });
    }
    state.baseline(baselinePaths);
  }

  function scanNow() {
    ensureWatch();
    const files = listFiles();
    if (!files) return;
    baselineIfNeeded(files);
    for (const file of files) {
      if (file.size === 0) continue;
      if (dispatched.has(file.path) || state.has(file.path)) continue;
      if (candidates.has(file.path)) continue;
      schedule(file.path, file);
    }
  }

  function stopPolling() {
    if (pollStopped) return;
    pollStopped = true;
    if (pollTimer) {
      clearIntervalFn(pollTimer);
      pollTimer = undefined;
    }
    // [log-review] 预期内：项目长期没有 plan 目录；降级原因：不是故障，继续轮询只会制造噪音；
    // 触发条件：目录缺失持续超过 missingDirGiveUpMs；影响范围：该目录恢复后需重启会话才会重新监控。
    logger?.info("plan directory absent; stopped polling", { planDir, missingDirGiveUpMs });
  }

  function ensureWatch() {
    if (watcher) return;
    // After the give-up point polling has stopped for good: re-attaching a
    // watcher would resurrect a zombie loop for a directory the project never
    // created (issue a8eff400 point 3). scanNow() still scans an existing
    // directory, so an explicit host-triggered scan keeps working.
    if (pollStopped) return;
    watchAttempts += 1;
    try {
      watcher = watchFn(planDir, { persistent: false }, (_eventType, filename) => {
        if (typeof filename === "string" && filename.length > 0) {
          consider(filename);
        } else {
          scanNow();
        }
      });
      watcher.on("error", (error) => {
        // [log-review] 预期内：目录被替换或句柄失效；降级原因：轮询兜底仍可发现文件；影响范围：最长延迟一个轮询周期
        logger?.warn("plan watcher stopped; polling fallback continues", { error: String(error) });
        try {
          watcher?.close();
        } catch {
          // Ignore close failures.
        }
        watcher = undefined;
      });
      missingSince = undefined;
    } catch (error) {
      watcher = undefined;
      const now = Date.now();
      if (missingSince === undefined) missingSince = now;
      if (now - missingSince >= missingDirGiveUpMs) {
        stopPolling();
        return;
      }
      if (now - missingLoggedAt > 300_000) {
        missingLoggedAt = now;
        // [log-review] 预期内：项目尚未创建 plan 目录属正常状态，属设计内降级，用 info；最多重试 missingDirGiveUpMs；影响范围：创建后最长延迟一个轮询周期
        logger?.info("plan directory is not watchable yet; polling fallback continues", {
          planDir,
          error: String(error),
        });
      }
    }
  }

  return {
    get planDir() {
      return planDir;
    },

    // Diagnostics: number of fs.watch attach attempts, so a regression test can
    // prove the watcher is not resurrected after the polling give-up point.
    get watchAttempts() {
      return watchAttempts;
    },

    get polling() {
      return !pollStopped;
    },

    async start() {
      startedAt = Date.now();
      state.load();
      scanNow();
      if (!pollStopped) pollTimer = unref(setIntervalFn(scanNow, pollMs));
    },

    scanNow,
    consider,

    async stop() {
      if (pollTimer) {
        clearIntervalFn(pollTimer);
        pollTimer = undefined;
      }
      for (const path of [...candidates.keys()]) cancel(path);
      try {
        watcher?.close();
      } catch {
        // Ignore close failures.
      }
      watcher = undefined;
    },
  };
}