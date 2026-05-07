import {
  unlinkSync, readFileSync, existsSync, linkSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, basename, join } from 'node:path'

/**
 * Acquire a single-instance lock on the database path. Used by the entry point
 * to guarantee that only one dashboard process at a time is allowed to mutate
 * the DB during startup recovery and beyond.
 *
 * Why this exists in addition to binding the listen port:
 * - PORT is configurable via env. Two instances against the same LOOP_DB_PATH
 *   running on different ports BOTH bind successfully — the listen port alone
 *   is not a reliable ownership token for the database. The DB needs its own.
 *
 * Mechanism (atomic-link, NOT open-then-write):
 * - Sidecar lock file at `<dbPath>-lock` (the dash matches the existing .gitignore
 *   pattern for loop.db-* sidecars, so we don't need to widen ignores).
 * - To claim: write our PID to a unique temp file in the same directory, then
 *   linkSync(temp, lockPath). POSIX link(2) is atomic and fails with EEXIST if
 *   the target already exists. Exactly one of any number of racing processes
 *   wins the link; losers see EEXIST and probe the held lock.
 *
 * Why NOT openSync(lockPath, 'wx') + writeSync(pid)?
 * - That sequence has an empty-file window between the create and the write.
 *   Process A could open the lock and be preempted before writing its PID,
 *   while process B sees EEXIST, reads the empty file, and might mistakenly
 *   treat it as stale. Atomic linkSync removes this window entirely.
 *
 * Probe outcomes (after EEXIST):
 *   ESRCH on process.kill(pid, 0)    → 'stale' (dead). Refuse — see below.
 *   EPERM                            → 'permission_denied' (foreign user). Refuse.
 *   no error, foreign PID            → 'held' (live). Refuse.
 *   no error, our own PID, in        → 'held' (we own it). Refuse a 2nd acquire.
 *     activeLocks
 *   no error, our own PID, NOT in    → 'stale' (PID reuse from prior crash).
 *     activeLocks                       Refuse — see below.
 *   bogus / unreadable content       → 'corrupt'. Refuse.
 *
 * The acquire path NEVER mutates the file system on the failure side. The only
 * mutation paths in this module are tryAcquireAtomic (link) and release()
 * (unlink). This is what makes the design provably race-free in normal
 * operation. See the "Why we refuse to auto-reclaim stale locks" block below.
 *
 * Cleanup:
 * - On clean shutdown (exit / SIGINT / SIGTERM), unlink the file.
 * - On unclean death (SIGKILL / power loss), the file remains; the next startup
 *   reports 'stale' and the user removes the lock file manually.
 */

export interface DbLock {
  release(): void
}

export type LockResult =
  | { ok: true; lock: DbLock }
  | { ok: false; reason: 'held'; heldByPid: number; lockPath: string }
  | { ok: false; reason: 'permission_denied'; heldByPid: number; lockPath: string }
  | { ok: false; reason: 'stale'; staleByPid: number; lockPath: string }
  | { ok: false; reason: 'corrupt'; lockPath: string }
  | { ok: false; reason: 'unknown'; cause: unknown }

/**
 * Process-local registry of lock paths we currently hold. The probe path uses
 * this to distinguish two cases of "lock file contains our own PID":
 *
 *   (a) We legitimately wrote it via tryAcquireAtomic and haven't released yet.
 *       This is "held by us, in this process" — we must NOT treat it as stale,
 *       or a second acquireDbLock(dbPath) call would reclaim and clobber the
 *       first handle's lock, breaking the single-owner contract.
 *
 *   (b) PID reuse from a previous process: our PID is in the file but THIS
 *       process didn't write it. tryAcquireAtomic would have succeeded if the
 *       file weren't there, and the file contents weren't put there by us.
 *       Safe to reclaim.
 *
 * The registry is populated by makeDbLock and cleared by release().
 */
const activeLocks = new Set<string>()

function lockPathFor(dbPath: string): string {
  return `${dbPath}-lock`
}

// Strict PID-only validator. Number.parseInt('123abc', 10) returns 123 and
// would let a corrupt lock file (e.g. mixed content) pass as a valid PID. With
// the new "refuse rather than reclaim corrupt locks" stance, anything that
// isn't purely digits should not be probed as a PID at all.
const PID_RE = /^\d+$/

/**
 * Atomically claim the lock path with our PID inside. Returns true on success,
 * false on EEXIST (someone else holds it). Throws on other I/O errors.
 *
 * Pre-write to a unique temp file in the same directory so the link target
 * always has content when it appears in the namespace. linkSync(temp, path) is
 * the atomic step: link(2) fails with EEXIST if path exists, and never produces
 * a half-written target.
 */
function tryAcquireAtomic(lockPath: string): boolean {
  const dir = dirname(lockPath)
  const base = basename(lockPath)
  const temp = join(dir, `${base}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`)

  // Use 'wx' so we don't clobber a (vanishingly unlikely) coincident temp name.
  writeFileSync(temp, String(process.pid), { flag: 'wx' })

  try {
    linkSync(temp, lockPath)
    return true
  } catch (e: unknown) {
    if ((e as { code?: string }).code === 'EEXIST') return false
    throw e
  } finally {
    // Always remove the temp; whether link succeeded or not, we don't need it
    // anymore (the linked inode is independent on POSIX).
    try { unlinkSync(temp) } catch { /* best-effort */ }
  }
}

export function acquireDbLock(dbPath: string): LockResult {
  const path = lockPathFor(dbPath)

  // If THIS process already holds the lock for this path, refuse a second
  // acquire. Without this guard, a second call would see its own PID in the
  // file, treat it as stale (PID reuse), reclaim it, and produce a second
  // handle whose release would remove the first handle's lock. The
  // single-owner invariant is per-path-per-process; calling code that needs
  // re-acquisition must release first.
  if (activeLocks.has(path)) {
    return { ok: false, reason: 'held', heldByPid: process.pid, lockPath: path }
  }

  // We do NOT auto-reclaim stale locks (see the long comment below). Retries
  // are bounded to handle ONLY the benign "vanished" race: the holder may
  // release the lock between our linkSync EEXIST and our subsequent probe,
  // making the lock file disappear mid-classification. A single retry is
  // sufficient — if the second probe still says vanished, something is
  // genuinely abnormal and refusing is safer than looping.
  for (let attempt = 0; attempt < 2; attempt++) {
    let won = false
    try {
      won = tryAcquireAtomic(path)
    } catch (e) {
      return { ok: false, reason: 'unknown', cause: e }
    }
    if (won) {
      return { ok: true, lock: makeDbLock(path) }
    }

    const probe = probeStaleLock(path)
    if (probe.kind === 'vanished') continue // file disappeared mid-probe; retry the claim
    if (probe.kind === 'held') {
      return { ok: false, reason: 'held', heldByPid: probe.pid, lockPath: path }
    }
    if (probe.kind === 'permission_denied') {
      return { ok: false, reason: 'permission_denied', heldByPid: probe.pid, lockPath: path }
    }
    if (probe.kind === 'unreadable') {
      return { ok: false, reason: 'corrupt', lockPath: path }
    }
    // 'stale': dead PID, or our own PID via reuse without an active registry
    // entry. We deliberately do NOT auto-reclaim.
    return { ok: false, reason: 'stale', staleByPid: probe.pid, lockPath: path }
  }
  // Two consecutive "vanished" probes — give up rather than spinning.
  return { ok: false, reason: 'unknown', cause: new Error('Lock file kept vanishing during probe; aborting') }
}

/**
 * Why we refuse to auto-reclaim stale locks
 * ------------------------------------------
 *
 * Auto-reclaim seems convenient: if the previous process died via SIGKILL or
 * power loss, the lock file remains with a now-dead PID. The natural urge is
 * to detect that and reclaim. We tried two designs and codex review broke
 * both:
 *
 *   1. unlink-then-link: two racing processes both unlink and both link →
 *      both think they own the lock.
 *
 *   2. rename-then-claim: similar — two racers can both rename (one moves the
 *      stale file, then the second moves the FIRST's freshly-claimed lock)
 *      → both think they own the lock.
 *
 * The fundamental issue is that POSIX without `flock(2)` (or a compare-and-
 * swap on file content) does not give us a primitive to atomically evict-
 * and-replace a file conditional on its current content. Every "verify
 * then act" pattern has a TOCTOU window.
 *
 * Rather than ship a complicated half-fix, we refuse to start when a stale
 * lock is detected and ask the user to remove it manually. Tradeoffs:
 *
 *   PROS:
 *   - Provably race-free in normal operation (the only mutation paths are the
 *     atomic-link claim and the holder's own release).
 *   - Loud failure mode is preferable to silent double-ownership.
 *   - One extra `rm loop.db-lock` is a small cost in the rare crash path.
 *
 *   CONS:
 *   - SIGKILL or power loss leaves a stale lock that requires manual cleanup.
 *
 * For v1 (a local dev tool) the cost is acceptable. If we ever ship a
 * multi-tenant or production variant, the right answer is `flock(2)` via a
 * native binding or a different lock primitive entirely (e.g., a SQLite
 * advisory lock held inside an exclusive transaction).
 */

type ProbeResult =
  | { kind: 'vanished' }                  // file vanished between linkSync EEXIST and our read
  | { kind: 'stale'; pid: number }        // PID is dead, OR our PID without an activeLocks entry
  | { kind: 'held'; pid: number }
  | { kind: 'permission_denied'; pid: number }
  | { kind: 'unreadable' }

/**
 * Pure-read probe of a held lock. Does NOT mutate the filesystem. All stale
 * locks are reported, never reclaimed — the user removes them manually. See
 * the "Why we refuse to auto-reclaim stale locks" block above.
 */
function probeStaleLock(path: string): ProbeResult {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8').trim()
  } catch (e: unknown) {
    // ENOENT here is a benign handoff race: between linkSync returning EEXIST
    // and us reading, the holder released the lock. The file is gone — the
    // caller should retry the atomic claim, which will likely succeed.
    // Any other read error (EACCES, EIO, etc.) is genuinely unreadable.
    const code = (e as { code?: string }).code
    if (code === 'ENOENT') return { kind: 'vanished' }
    return { kind: 'unreadable' }
  }
  // Strict digit check: parseInt would accept '123abc' → 123 and pass through
  // to the live-PID probe. We want corrupt content to be reported as
  // unreadable so the caller refuses (don't clobber unknown content).
  if (!PID_RE.test(raw)) {
    return { kind: 'unreadable' }
  }
  const pid = Number.parseInt(raw, 10)
  if (!Number.isFinite(pid) || pid <= 0) {
    return { kind: 'unreadable' }
  }
  if (pid === process.pid) {
    // Our own PID. activeLocks distinguishes our currently-held lock (NOT
    // stale, must not be reported as stale) from the rare PID-reuse case (a
    // previous process with the same numeric PID died before cleanup; we are
    // a fresh process that didn't write this file). The acquireDbLock guard
    // already short-circuits before reaching probe in the "held by us" case,
    // but we re-check here for defensive cleanliness.
    if (activeLocks.has(path)) {
      return { kind: 'held', pid }
    }
    return { kind: 'stale', pid }
  }
  try {
    process.kill(pid, 0)
    return { kind: 'held', pid }
  } catch (e: unknown) {
    const code = (e as { code?: string }).code
    if (code === 'ESRCH') return { kind: 'stale', pid }
    if (code === 'EPERM') return { kind: 'permission_denied', pid }
    return { kind: 'unreadable' }
  }
}

function makeDbLock(path: string): DbLock {
  activeLocks.add(path)
  let released = false
  const release = () => {
    if (released) return
    released = true
    activeLocks.delete(path)
    try { if (existsSync(path)) unlinkSync(path) } catch { /* best-effort */ }
  }
  process.on('exit', release)
  process.on('SIGINT', () => { release(); process.exit(130) })
  process.on('SIGTERM', () => { release(); process.exit(143) })
  return { release }
}
