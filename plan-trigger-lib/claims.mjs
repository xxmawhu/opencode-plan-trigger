// Cross-process dispatch claims.
//
// The in-process `dispatched` set in watcher.mjs cannot stop a second OpenCode
// host (another process, sometimes another machine) from injecting the same
// plan: both instances scan the same planDir before either has written the
// success record, and the durable state records a path only after
// sendPrompt() resolves. That leaves a check-then-send window open across
// processes (issue a8eff400).
//
// A claim file closes the window. `open(..., "wx")` is O_EXCL, so exactly one
// process can create <state>/claims/<planDir sha1>/<sha1(planDir+path)>.json.
// The claim is taken before sendPrompt and flipped to `done` once the prompt is
// delivered; a failed or abandoned dispatch releases it so the next attempt can
// proceed.
//
// Takeover of a stale claim is serialised by a sibling `.lock` file. A bare
// rename cannot be used: two reclaimers could rename in sequence and the second
// would steal the first one's brand-new claim, which is exactly the duplicate
// injection this module exists to prevent.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

// A pending claim must outlive the injector's retry budget (maxAgeMs, 30 min),
// or a plan waiting for an idle session would be stolen mid-retry. Heartbeats
// keep a live claim fresh; this TTL only bounds recovery after a crash.
export const DEFAULT_CLAIM_TTL_MS = 60 * 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
// A takeover must never hang: a lock older than this is considered abandoned.
const LOCK_TTL_MS = 10_000;

export function planKey(planDir) {
  return createHash("sha1").update(planDir).digest("hex").slice(0, 16);
}

export function claimKey(planDir, path) {
  return createHash("sha1").update(`${planDir}\u0000${path}`).digest("hex");
}

function isProcessAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists but belongs to another account.
    return Boolean(error && error.code === "EPERM");
  }
}

export function createClaimStore({
  planDir,
  stateDir,
  logger,
  claimTtlMs = DEFAULT_CLAIM_TTL_MS,
  owner = {},
  now = () => Date.now(),
} = {}) {
  if (typeof planDir !== "string" || planDir.length === 0) throw new TypeError("createClaimStore requires planDir");
  if (typeof stateDir !== "string" || stateDir.length === 0) throw new TypeError("createClaimStore requires stateDir");

  const dir = join(stateDir, "claims", planKey(planDir));
  const me = { pid: owner.pid ?? process.pid, host: owner.hostname ?? hostname() };
  const touchedAt = new Map();

  function fileFor(path) {
    return join(dir, `${claimKey(planDir, path)}.json`);
  }

  function lockFor(path) {
    return `${fileFor(path)}.lock`;
  }

  function readRecord(path) {
    try {
      const raw = JSON.parse(readFileSync(fileFor(path), "utf8"));
      return raw && typeof raw === "object" ? raw : undefined;
    } catch {
      return undefined;
    }
  }

  function isOurs(record) {
    return Boolean(record) && record.pid === me.pid && record.host === me.host;
  }

  function isDone(record) {
    return Boolean(record) && record.status === "done";
  }

  // A pending claim is live while its owner can still be working on it.
  function isLivePending(record) {
    if (!record || isDone(record)) return false;
    const heartbeat = typeof record.heartbeatAt === "number" ? record.heartbeatAt : 0;
    if (heartbeat > 0 && now() - heartbeat >= claimTtlMs) return false;
    // A pid check is only meaningful on this host: another machine may reuse
    // the pid for an unrelated process, so cross-host liveness is heartbeat-only.
    if (record.host !== me.host) return true;
    return isProcessAlive(record.pid);
  }

  function ensureDir() {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  function writeRecord(file, record) {
    const tmp = `${file}.${me.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record)}\n`);
    renameSync(tmp, file);
  }

  function createExclusive(path, previous) {
    ensureDir();
    const at = now();
    const record = {
      pid: me.pid,
      host: me.host,
      planDir,
      path,
      status: "pending",
      claimedAt: previous && typeof previous.claimedAt === "number" ? previous.claimedAt : at,
      heartbeatAt: at,
    };
    const fd = openSync(fileFor(path), "wx");
    try {
      writeFileSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    touchedAt.set(path, at);
  }

  function lockIsStale(lockFile) {
    let holder;
    try {
      holder = JSON.parse(readFileSync(lockFile, "utf8"));
    } catch {
      return true;
    }
    const at = typeof holder?.at === "number" ? holder.at : 0;
    if (at > 0 && now() - at >= LOCK_TTL_MS) return true;
    return holder?.host === me.host ? !isProcessAlive(holder?.pid) : false;
  }

  function writeLock(lockFile, path) {
    const fd = openSync(lockFile, "wx");
    try {
      writeFileSync(fd, `${JSON.stringify({ pid: me.pid, host: me.host, at: now() })}\n`);
    } finally {
      closeSync(fd);
    }
  }

  // Straight-line takeover, no retry loop: an EEXIST means either another
  // process won or a stale lock blocks us. Only in the stale case is the lock
  // removed and re-created once; a second EEXIST means a live competitor won, so
  // this call gives up. Every path returns, so termination is structural.
  function takeLock(path) {
    ensureDir();
    const lockFile = lockFor(path);
    try {
      writeLock(lockFile, path);
      return lockFile;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
    }
    if (!lockIsStale(lockFile)) return undefined;
    try {
      rmSync(lockFile, { force: true });
    } catch {
      return undefined;
    }
    try {
      writeLock(lockFile, path);
      return lockFile;
    } catch (error) {
      if (error && error.code === "EEXIST") return undefined;
      throw error;
    }
  }

  function dropLock(lockFile) {
    try {
      rmSync(lockFile, { force: true });
    } catch {
      // Best effort: a leftover lock expires after LOCK_TTL_MS.
    }
  }

  // Serialised takeover: the lock makes the re-read and the recreate atomic with
  // respect to other reclaimers, so nobody steals a freshly created claim.
  function reclaim(path) {
    const lockFile = takeLock(path);
    if (!lockFile) return false;
    try {
      const current = readRecord(path);
      if (isDone(current) || isLivePending(current)) return false;
      if (current) {
        try {
          rmSync(fileFor(path), { force: true });
        } catch {
          return false;
        }
      }
      try {
        createExclusive(path, current);
        return true;
      } catch (error) {
        if (error && error.code === "EEXIST") return false;
        throw error;
      }
    } finally {
      dropLock(lockFile);
    }
  }

  // True when the path must not be dispatched again: a delivered (`done`)
  // record or a pending claim still owned by a live process.
  function has(path) {
    const record = readRecord(path);
    return isDone(record) || isLivePending(record);
  }

  function claim(path) {
    const record = readRecord(path);
    if (isDone(record) || isLivePending(record)) return false;
    // Any non-live record (dead owner, expired heartbeat, unreadable) is a
    // takeover candidate; reclaim() re-checks under the lock before acting.
    if (record) return reclaim(path);
    try {
      createExclusive(path);
      return true;
    } catch (error) {
      if (error && error.code === "EEXIST") {
        // Lost the create race: the winner owns it unless it is already stale.
        return reclaim(path);
      }
      throw error;
    }
  }

  // Refresh the pending heartbeat so a plan waiting in the retry queue is not
  // mistaken for an abandoned claim.
  function heartbeat(path) {
    const record = readRecord(path);
    if (!isOurs(record) || isDone(record)) return false;
    const at = now();
    if (at - (touchedAt.get(path) || 0) < HEARTBEAT_INTERVAL_MS) return true;
    touchedAt.set(path, at);
    try {
      writeRecord(fileFor(path), { ...record, heartbeatAt: at });
      return true;
    } catch {
      return false;
    }
  }

  // Flip the claim to the durable "delivered" state instead of deleting it:
  // the record must outlive the run so a later process still dedupes.
  function complete(path) {
    const record = readRecord(path);
    if (!isOurs(record)) return false;
    const at = now();
    try {
      writeRecord(fileFor(path), { ...record, status: "done", deliveredAt: at, heartbeatAt: at });
      touchedAt.delete(path);
      return true;
    } catch {
      return false;
    }
  }

  function release(path) {
    const record = readRecord(path);
    if (record && !isOurs(record)) return false;
    touchedAt.delete(path);
    try {
      rmSync(fileFor(path), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  // Startup prune keeps only provably stale pending claims: `done` records stay
  // for good (they are the cross-process dedupe memory), and live remote claims
  // are untouched.
  function prune() {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let record;
      try {
        record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      } catch {
        continue;
      }
      if (isDone(record) || isLivePending(record)) continue;
      try {
        rmSync(join(dir, name), { force: true });
        removed += 1;
      } catch {
        // Leave it for the takeover path.
      }
    }
    return removed;
  }

  return {
    dir,
    has,
    claim,
    heartbeat,
    complete,
    release,
    prune,
    get owner() {
      return { ...me };
    },
  };
}
