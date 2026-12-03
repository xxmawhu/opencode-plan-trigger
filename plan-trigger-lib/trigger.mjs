// Composes the watcher, session tracker and injector into a single lifecycle object.
// Host plugins only provide listSessions() and sendPrompt(); everything else is local.
import { basename } from "node:path";
import { createClaimStore } from "./claims.mjs";
import { createInjector } from "./injector.mjs";
import { createLogger } from "./logger.mjs";
import { defaultStateDir } from "./paths.mjs";
import { createSessionTracker } from "./session-tracker.mjs";
import { createStateStore } from "./state.mjs";
import { createPlanWatcher } from "./watcher.mjs";
import { buildInfo } from "./version.mjs";

export const PROMPT_TEMPLATE = "请严格遵守{plan-path}的内容，完成所有的任务";

// 注入词只携带项目内相对路径（./plan/<file>），不暴露部署机的绝对目录。
export function toDisplayPlanPath(planPath, planDir = "plan") {
  return `./${basename(planDir)}/${basename(planPath)}`;
}

export function buildPlanPrompt(planPath, planDir = "plan") {
  return PROMPT_TEMPLATE.replace("{plan-path}", toDisplayPlanPath(planPath, planDir));
}

export function createPlanTrigger({
  planDir,
  stateDir,
  logger,
  listSessions,
  sendPrompt,
  quietMs,
  pollMs,
  baselineGraceMs,
  missingDirGiveUpMs,
  maxAgeMs,
  claimTtlMs,
  now,
  setTimeoutFn,
  clearTimeoutFn,
  setIntervalFn,
  clearIntervalFn,
  watchFn,
} = {}) {
  if (typeof planDir !== "string" || planDir.length === 0) {
    throw new TypeError("createPlanTrigger requires planDir");
  }
  if (typeof listSessions !== "function") {
    throw new TypeError("createPlanTrigger requires listSessions()");
  }
  if (typeof sendPrompt !== "function") {
    throw new TypeError("createPlanTrigger requires sendPrompt()");
  }

  // One state root for every store (paths.mjs): the log file, the per-plan
  // state file and the cross-process claims live side by side, so the entry
  // shape (which never passes stateDir) and the explicit callers agree.
  const root = stateDir || defaultStateDir();
  const log = logger || createLogger({ stateDir: root });
  // The claim store shares the state root so the cross-process record survives
  // alongside state-<digest>.json; the state store also consults it in has().
  const claims = createClaimStore({ planDir, stateDir: root, logger: log, claimTtlMs, now });
  const state = createStateStore({ planDir, stateDir: root, claims });
  const sessions = createSessionTracker({ listSessions, logger: log });

  const injector = createInjector({
    resolveSession: () => sessions.resolve(),
    sendPrompt,
    claims,
    onSuccess: (item) => {
      state.mark(item.path);
    },
    logger: log,
    maxAgeMs,
    now,
    setTimeoutFn,
    clearTimeoutFn,
  });

  const watcher = createPlanWatcher({
    planDir,
    state,
    logger: log,
    quietMs,
    pollMs,
    baselineGraceMs,
    missingDirGiveUpMs,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    watchFn,
    onReady: (path) => injector.enqueue(path, buildPlanPrompt(path, planDir)),
  });

  let started = false;

  return {
    planDir,
    noteEvent: (event) => sessions.noteEvent(event),
    async start() {
      if (started) return;
      started = true;
      claims.prune();
      // Running-vs-installed identity: the digest of the code this process
      // loaded plus the digest currently on disk. A mismatch is the only signal
      // that an upgrade happened but the host was never restarted.
      const info = buildInfo();
      log.info("plan-trigger loaded", {
        planDir,
        libDir: info.libDir,
        digest: info.digest,
        diskDigest: info.diskDigest,
      });
      if (info.stale) {
        // [log-review] 预期内：安装件已升级但宿主进程未重启，属运维可干预状态；
        // 降级为 warn 而非 error：注入仍按旧代码工作，功能未中断；影响范围：旧逻辑持续生效直到重启会话。
        log.warn("plan-trigger running copy differs from disk; restart session to apply", {
          planDir,
          digest: info.digest,
          diskDigest: info.diskDigest,
        });
      }
      await watcher.start();
    },
    async stop() {
      if (!started) return;
      started = false;
      injector.stop();
      await watcher.stop();
    },
    get started() {
      return started;
    },
  };
}
