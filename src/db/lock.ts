import {
  unlinkSync, readFileSync, existsSync, linkSync, writeFileSync, renameSync,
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
 * Stale-lock detection (after EEXIST):
 *   ESRCH on process.kill(pid, 0)    → dead, reclaimable.
 *   EPERM                            → alive but owned by a different user.
 *   no error, foreign PID            → live holder, refuse.
 *   no error, our own PID            → PID reuse from a previous crashed
 *                                      instance; treat as stale.
 *   bogus / unreadable content       → refuse (do NOT unlink — could be
 *                                      external corruption).
 *
 * Cleanup:
 * - On clean shutdown (exit / SIGINT / SIGTERM), unlink the file.
 * - On unclean death (SIGKILL / power loss), the file remains; the next startup
 *   detects the dead PID via process.kill(pid, 0) and reclaims it.
 */

export interface DbLock {
  release(): void
}

export type LockResult =
  | { ok: true; lock: DbLock }
  | { ok: false; reason: 'held'; heldByPid: number; lockPath: string }
  | { ok: false; reason: 'permission_denied'; heldByPid: number; lockPath: string }
  | { ok: false; reason: 'corrupt'; lockPath: string }
  | { ok: false; reason: 'unknown'; cause: unknown }

const MAX_ATTEMPTS = 5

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

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      if (tryAcquireAtomic(path)) {
        return { ok: true, lock: makeDbLock(path) }
      }
    } catch (e) {
      return { ok: false, reason: 'unknown', cause: e }
    }

    // Held by someone — probe to decide whether it's live or reclaimable.
    // probeStaleLock is pure-read; it does NOT mutate the file system. All
    // mutations on the stale-reclaim path happen in reclaimStale below.
    const probe = probeStaleLock(path)
    if (probe.kind === 'held') {
      return { ok: false, reason: 'held', heldByPid: probe.pid, lockPath: path }
    }
    if (probe.kind === 'permission_denied') {
      return { ok: false, reason: 'permission_denied', heldByPid: probe.pid, lockPath: path }
    }
    if (probe.kind === 'unreadable') {
      // 'unreadable': file exists with bogus content. With the atomic-link path
      // above, this should never come from our codebase. Refuse rather than
      // reclaim — unlinking here would re-introduce exactly the race that the
      // atomic-link design is meant to prevent.
      return { ok: false, reason: 'corrupt', lockPath: path }
    }
    // 'stale': dead PID (or our own PID via reuse). Try to atomically evict
    // via rename. If we lose the rename race against another reclaiming
    // process, that's fine — the loop retries the atomic claim and the
    // winner's lock will appear as 'held' on the next probe.
    reclaimStale(path)
    // Retry the atomic claim regardless of who won the rename. If we won, the
    // path is empty and tryAcquireAtomic will succeed. If we lost, another
    // process likely has the lock now and we'll see 'held' on the next probe.
  }
  return { ok: false, reason: 'unknown', cause: new Error('Failed to acquire DB lock after retries') }
}

/**
 * Atomically evict a stale lock file. Uses rename(2): exactly one of any number
 * of racing processes can successfully rename a given source path. The loser
 * gets ENOENT (the file was already moved by the winner) — that's a benign
 * outcome, the loser just retries the main acquire loop and either claims the
 * now-empty path or sees the winner's fresh lock.
 *
 * This replaces an earlier design that called unlinkSync(path) inside the
 * probe. That had a race: two processes both reading the dead PID would each
 * unlink and each then linkSync, and both succeeded (the second unlink found
 * the first's freshly-claimed lock and removed it). Rename does not have this
 * pathology because a successful rename consumes the source — a second rename
 * targeting the same source name fails with ENOENT.
 */
function reclaimStale(lockPath: string): void {
  const evictedPath = `${lockPath}.evicted-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    renameSync(lockPath, evictedPath)
  } catch (e: unknown) {
    const code = (e as { code?: string }).code
    if (code === 'ENOENT') return // another process already evicted; no-op
    // Other rename failures (EACCES, etc.) — ignore; the next loop iteration
    // will see the file as held and refuse, which is the safe fallback.
    return
  }
  // We successfully evicted; remove the renamed file.
  try { unlinkSync(evictedPath) } catch { /* best-effort */ }
}

type ProbeResult =
  | { kind: 'stale' }
  | { kind: 'held'; pid: number }
  | { kind: 'permission_denied'; pid: number }
  | { kind: 'unreadable' }

/**
 * Pure-read probe of a held lock. Does NOT mutate the filesystem — all stale
 * reclamation goes through reclaimStale, which uses atomic rename. Splitting
 * read from write is what makes the design race-safe under concurrent startup.
 */
function probeStaleLock(path: string): ProbeResult {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8').trim()
  } catch (e: unknown) {
    // ENOENT here is a benign handoff race: between linkSync returning EEXIST
    // and us reading, the holder released the lock (or another reclaimer
    // renamed it). The file is gone — treat as stale so the caller retries
    // tryAcquireAtomic, which will likely succeed against the now-empty path.
    // Any other read error (EACCES, EIO, etc.) is genuinely unreadable.
    const code = (e as { code?: string }).code
    if (code === 'ENOENT') return { kind: 'stale' }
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
    // stale, must not be reclaimed) from the rare PID-reuse case (a previous
    // process with the same numeric PID died before cleanup; we are a fresh
    // process that didn't write this file). The acquireDbLock guard above
    // already short-circuits before reaching probe in the "held by us"
    // case, but we re-check here for defensive cleanliness.
    if (activeLocks.has(path)) {
      return { kind: 'held', pid }
    }
    return { kind: 'stale' }
  }
  try {
    process.kill(pid, 0)
    return { kind: 'held', pid }
  } catch (e: unknown) {
    const code = (e as { code?: string }).code
    if (code === 'ESRCH') return { kind: 'stale' }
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
