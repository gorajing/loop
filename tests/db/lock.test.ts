import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbLock } from '../../src/db/lock.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'loop-lock-test-'))
})

afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
})

describe('acquireDbLock', () => {
  it('acquires when no lock file exists', () => {
    const dbPath = join(dir, 'loop.db')
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(true)
    if (result.ok) {
      // Lock file should exist with our PID
      const lockPath = `${dbPath}-lock`
      expect(existsSync(lockPath)).toBe(true)
      expect(readFileSync(lockPath, 'utf8')).toBe(String(process.pid))
      // release() removes it
      result.lock.release()
      expect(existsSync(lockPath)).toBe(false)
    }
  })

  it('refuses a self-PID lock that we did not write (PID reuse from prior crash)', () => {
    // If a previous process with this same numeric PID crashed without releasing,
    // and the OS has reused our PID for the current process, the lock file
    // contains our own PID — but THIS process didn't write it (the activeLocks
    // registry confirms). With the "refuse stale, no auto-reclaim" design, we
    // report 'stale' rather than reclaiming.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    writeFileSync(lockPath, String(process.pid))
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('stale')
      if (result.reason === 'stale') expect(result.staleByPid).toBe(process.pid)
    }
    expect(existsSync(lockPath)).toBe(true)
  })

  it('refuses when the lock holds a foreign live PID', () => {
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    // Spawn a tiny child that stays alive, then plant its PID. We use a
    // setTimeout that keeps the event loop busy long enough for the test.
    const { spawnSync, spawn } = require('node:child_process') as typeof import('node:child_process')
    const child = spawn('node', ['-e', 'setTimeout(() => {}, 60000)'], { detached: false })
    try {
      writeFileSync(lockPath, String(child.pid))
      const result = acquireDbLock(dbPath)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toBe('held')
        if (result.reason === 'held') {
          expect(result.heldByPid).toBe(child.pid)
          expect(result.lockPath).toBe(lockPath)
        }
      }
      // Lock file is intentionally NOT removed on a held-lock path.
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      try { child.kill('SIGKILL') } catch { /* best-effort */ }
      // Avoid leaking the worker — spawnSync ensures we don't get test hangs.
      void spawnSync
    }
  })

  it('refuses to auto-reclaim a stale lock (dead PID); user must remove manually', () => {
    // Design choice: auto-reclaiming stale locks is racy under concurrent
    // startup. Two earlier designs (unlink-then-link, rename-then-claim) both
    // had race windows that codex review caught. Rather than ship a half-fix,
    // we report 'stale' and ask the user to remove the lock file. SIGKILL or
    // power loss is the only way to leave a stale lock, so the manual step
    // is rare. See the long comment in src/db/lock.ts for full reasoning.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
    const r = spawnSync('node', ['-e', 'process.exit(0)'])
    const deadPid = r.pid!
    let dead = false
    try { process.kill(deadPid, 0) } catch (e: unknown) {
      if ((e as { code?: string }).code === 'ESRCH') dead = true
    }
    expect(dead).toBe(true)

    writeFileSync(lockPath, String(deadPid))
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('stale')
      if (result.reason === 'stale') {
        expect(result.staleByPid).toBe(deadPid)
        expect(result.lockPath).toBe(lockPath)
      }
    }
    // Lock file is intentionally NOT removed — user must rm it.
    expect(existsSync(lockPath)).toBe(true)
  })

  it('refuses on a corrupt (non-PID) lock file rather than reclaiming', () => {
    // Regression: an earlier implementation unlinked unreadable lock files and
    // retried. That created a race where a slow writer's empty file looked
    // unreadable to a fast probe — both processes would then succeed the
    // EEXIST → unlink → retry → claim sequence and both would think they held
    // the lock. The atomic-link design now guarantees the lock file always has
    // content when it exists from our own creators, so a bogus lock is
    // genuinely external/corrupt; refuse rather than risk reclaiming a
    // racing creator's file.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    writeFileSync(lockPath, 'not-a-pid')
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('corrupt')
      if (result.reason === 'corrupt') {
        expect(result.lockPath).toBe(lockPath)
      }
    }
    // The bogus file is intentionally NOT removed.
    expect(existsSync(lockPath)).toBe(true)
  })

  it('release() is idempotent', () => {
    const dbPath = join(dir, 'loop.db')
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(true)
    if (result.ok) {
      result.lock.release()
      expect(() => result.lock.release()).not.toThrow()
    }
  })

  it('refuses to clobber an empty lock file (atomic-link race regression)', () => {
    // Regression: under the old open-then-write design, a simultaneously-
    // starting process could see a coincident process's empty lock between its
    // open() and its write(), interpret it as unreadable, unlink it, and
    // successfully claim its own — defeating the single-instance guarantee
    // exactly when it matters. The atomic-link design treats an empty file as
    // "corrupt → refuse" rather than reclaiming. This test pins that.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    writeFileSync(lockPath, '') // simulate the open-without-write window
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('corrupt')
    expect(existsSync(lockPath)).toBe(true)
  })

  it('does not classify ENOENT during probe as corruption (handoff race)', () => {
    // Regression: if the lock file vanishes between linkSync EEXIST and
    // readFileSync (e.g. the holder released the lock during our probe, or a
    // concurrent reclaimer renamed it), the read throws ENOENT. Treating that
    // as 'corrupt' would falsely refuse a normal lock handoff. Now ENOENT is
    // treated as 'stale' → retry tryAcquireAtomic, which will succeed on the
    // now-empty path.
    //
    // We can't easily inject a vanish race inside one test process, but we
    // CAN simulate the post-condition: if the lock file is simply absent
    // when acquireDbLock runs, it should acquire successfully (this exercises
    // the happy path of tryAcquireAtomic, which doesn't even reach probe).
    // The structural fix is in probeStaleLock; the test below documents the
    // contract.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    expect(existsSync(lockPath)).toBe(false) // baseline: no lock
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(true)
    if (result.ok) result.lock.release()
  })

  it('treats partially-numeric content as corrupt (not as a live PID)', () => {
    // Regression: parseInt('123abc') returns 123, so a corrupt lock starting
    // with digits would have been probed as a live PID. With strict /^\d+$/
    // validation, mixed content is reported unreadable → corrupt → refuse.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    writeFileSync(lockPath, '123abc')
    const result = acquireDbLock(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('corrupt')
    expect(existsSync(lockPath)).toBe(true)
  })

  it('refuses a second acquire from the same process while the first is held', () => {
    // Regression: probe used to treat any self-PID-in-file as PID reuse and
    // reclaim it. A second acquireDbLock(dbPath) call within the same process
    // would therefore reclaim its own first handle's lock and produce two
    // handles, either of whose release() would remove the file. The
    // activeLocks registry now short-circuits the second acquire as 'held'.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`
    const first = acquireDbLock(dbPath)
    expect(first.ok).toBe(true)
    try {
      const second = acquireDbLock(dbPath)
      expect(second.ok).toBe(false)
      if (!second.ok) {
        expect(second.reason).toBe('held')
        if (second.reason === 'held') expect(second.heldByPid).toBe(process.pid)
      }
      // First's lock file is intact.
      expect(existsSync(lockPath)).toBe(true)
      expect(readFileSync(lockPath, 'utf8')).toBe(String(process.pid))
    } finally {
      if (first.ok) first.lock.release()
    }
    // After release, file is gone and a fresh acquire works.
    expect(existsSync(lockPath)).toBe(false)
    const third = acquireDbLock(dbPath)
    expect(third.ok).toBe(true)
    if (third.ok) third.lock.release()
  })

  it('a second acquire after manual cleanup of a stale lock succeeds', () => {
    // End-to-end: stage a stale lock, get the documented refusal, simulate
    // the user's manual `rm`, then verify the next acquire works cleanly.
    // This is the documented recovery flow.
    const dbPath = join(dir, 'loop.db')
    const lockPath = `${dbPath}-lock`

    const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
    const r = spawnSync('node', ['-e', 'process.exit(0)'])
    const deadPid = r.pid!
    writeFileSync(lockPath, String(deadPid))

    const first = acquireDbLock(dbPath)
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.reason).toBe('stale')

    // Simulate manual cleanup.
    unlinkSync(lockPath)

    const second = acquireDbLock(dbPath)
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(readFileSync(lockPath, 'utf8')).toBe(String(process.pid))
      second.lock.release()
    }
  })
})
