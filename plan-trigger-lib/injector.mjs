// Serial prompt injection queue with bounded retries. A path is injected once
// per run; the watcher, durable state and cross-process claim store all enforce
// the path-level dedupe.
//
// The claim is taken here, before the first sendPrompt attempt, because the
// watcher's in-process set cannot see another OpenCode process. Taking it in
// `enqueue()` (rather than after success) is what closes the cross-process
// check-then-send window reported in issue a8eff400.
import { existsSync } from "node:fs";

const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
const NO_SESSION_RETRY_MS = 5000;
const BUSY_RETRY_MS = [2000, 5000, 10000, 30000, 60000];

export function createInjector({
  resolveSession,
  sendPrompt,
  onSuccess,
  claims,
  logger,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  now = () => Date.now(),
  fileExists = existsSync,
} = {}) {
  const queue = [];
  const known = new Set();
  let flushing = false;
  let retryTimer;
  let stopped = false;

  function scheduleRetry(delay) {
    if (stopped || retryTimer) return;
    retryTimer = setTimeoutFn(() => {
      retryTimer = undefined;
      void flush();
    }, delay);
    if (retryTimer && typeof retryTimer.unref === "function") retryTimer.unref();
  }

  function release(path) {
    try {
      claims?.release(path);
    } catch (error) {
      // [log-review] 预期内：状态目录临时不可写或 claim 已被对方接管；降级原因：仅影响去重记忆，注入继续；
      // 触发条件：释放 claim 抛错；影响范围：该路径 claim 残留到 TTL 后由接管路径清理。
      logger?.warn("plan claim release delayed; claim stays until takeover", { path, error: String(error) });
    }
  }

  function drop(item, reason) {
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    known.delete(item.path);
    // A dropped plan must not keep its claim: the claim means "someone is
    // delivering this", and a missing file is never going to be delivered.
    release(item.path);
    logger?.error("dropping plan injection", {
      path: item.path,
      attempts: item.attempts,
      reason,
    });
  }

  async function flush() {
    if (stopped || flushing) return;
    flushing = true;
    try {
      // Termination: every iteration either returns (retry scheduled), drops the
      // head (queue shrinks by 1), or delivers the head and shifts it off
      // (queue shrinks by 1). Variant = queue.length is a natural number that
      // strictly decreases on any non-returning iteration, so the loop ends.
      while (queue.length > 0) {
        const item = queue[0];
        if (now() - item.createdAt > maxAgeMs) {
          // A plan that never reached a session must not be dropped: dropping it
          // also clears `known`, so the watcher re-enqueues the same file and it
          // is dropped again every maxAgeMs forever (issue f3ac58b8).
          if (!fileExists(item.path)) {
            drop(item, "missing");
            continue;
          }
          // [log-review] 预期内：会话长时间忙导致 plan 未送达；降级原因：任务仍需完成，丢弃会让提醒永久丢失；
          // 影响范围：仅重置老化计时并每个 maxAgeMs 提示一次，队列项保留并继续尝试注入。
          item.createdAt = now();
          logger?.warn("plan still waiting for an idle session", {
            path: item.path,
            attempts: item.attempts,
            waitedMs: maxAgeMs,
          });
        }
        claims?.heartbeat(item.path);
        let sessionID;
        try {
          sessionID = await resolveSession();
        } catch (error) {
          item.attempts += 1;
          // [log-review] 预期内：会话尚未就绪；降级原因：可重试且不丢任务；影响范围：仅本次注入延迟
          logger?.warn("session lookup delayed; retrying in 5s", {
            path: item.path,
            attempts: item.attempts,
            error: String(error),
          });
          scheduleRetry(NO_SESSION_RETRY_MS);
          return;
        }
        if (!sessionID) {
          item.attempts += 1;
          if (item.attempts === 1 || item.attempts % 12 === 0) {
            logger?.info("no active session yet; plan stays queued", {
              path: item.path,
              attempts: item.attempts,
            });
          }
          scheduleRetry(NO_SESSION_RETRY_MS);
          return;
        }
        try {
          await sendPrompt(sessionID, item.text);
        } catch (error) {
          item.attempts += 1;
          const delay = BUSY_RETRY_MS[Math.min(item.attempts - 1, BUSY_RETRY_MS.length - 1)];
          // [log-review] 预期内：会话忙或瞬时拒绝；降级原因：退避重试可恢复；影响范围：仅本次注入延迟
          logger?.warn("prompt injection delayed; retrying with backoff", {
            path: item.path,
            sessionID,
            attempts: item.attempts,
            delayMs: delay,
            error: String(error),
          });
          scheduleRetry(delay);
          return;
        }
        queue.shift();
        known.delete(item.path);
        logger?.info("injected plan prompt", {
          path: item.path,
          sessionID,
          attempts: item.attempts + 1,
        });
        try {
          const result = onSuccess?.(item);
          if (result && typeof result.then === "function") await result;
        } catch (error) {
          // [log-review] 预期内：状态目录不可写；降级原因：仅影响去重记忆，注入已完成；影响范围：重启后可能重复注入
          logger?.warn("plan state write delayed; continuing", { path: item.path, error: String(error) });
        }
      }
    } finally {
      flushing = false;
    }
  }

  // Claim before enqueueing. `claims` is optional so the watcher/injector can
  // still be unit-tested without a state directory.
  function enqueue(path, text) {
    if (stopped || known.has(path)) return false;
    try {
      if (claims && !claims.claim(path)) {
        // [log-review] 预期内：另一个 host/进程已在派发同一路径；降级原因：对方会完成注入，本地重复派发才是缺陷；
        // 影响范围：仅跳过一次本地注入，路径级去重按设计生效。
        logger?.info("plan already claimed by another process; skipping", { path });
        return false;
      }
    } catch (error) {
      // A claim store failure must not block injection: worst case is the
      // pre-fix behaviour (duplicate across processes), not a lost plan.
      // [log-review] 预期内：状态目录不可写或权限受限；降级原因：claim 只用于跨进程去重，注入本身不受影响；
      // 触发条件：claim 创建抛错；影响范围：仅该次派发失去跨进程互斥，重启后仍按 state 去重。
      logger?.warn("plan claim unavailable; continuing without claim", { path, error: String(error) });
    }
    known.add(path);
    queue.push({ path, text, attempts: 0, createdAt: now() });
    logger?.info("queued plan injection", { path, queue: queue.length });
    void flush();
    return true;
  }

  return {
    enqueue,
    flush,
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeoutFn(retryTimer);
        retryTimer = undefined;
      }
      // Undelivered items release their claims so a restarted or concurrent
      // process can pick the plan up instead of waiting for the TTL.
      for (const item of [...queue]) {
        known.delete(item.path);
        release(item.path);
      }
      queue.length = 0;
    },
  };
}
