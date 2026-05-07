import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverRecentProjects } from '../../src/projects/discover.js'

// Helpers ---------------------------------------------------------------

/**
 * Build a synthetic ~/.claude/projects-shaped fixture under `base`.
 *
 * Each entry is a project directory containing one or more JSONL session files.
 * The first line of each JSONL is opaque "header" content (matches real data
 * where queue-ops or session-init events precede the first event with cwd).
 * Lines after that contain JSON with a `cwd` field. The discovery code must
 * scan the file's leading bytes to find the first line that has a usable cwd.
 */
interface SessionSpec {
  /** Filename (e.g. "abc.jsonl"). */
  name: string
  /** Full file content as a string. The first newline-terminated line that
   *  parses to JSON with a string `cwd` will be picked up. Pass `null` to
   *  produce an empty file, `'malformed'` for a non-JSON first line, or any
   *  string for raw content. */
  content: string
  /** Override the file's mtime (ms since epoch). Required when ordering matters. */
  mtimeMs?: number
}
interface ProjectSpec {
  /** Directory name under the base. Real data uses lossy dash-encoded paths;
   *  for tests we just need any unique string. */
  dirName: string
  sessions: SessionSpec[]
}

function buildFixture(base: string, projects: ProjectSpec[]): void {
  for (const p of projects) {
    const projDir = join(base, p.dirName)
    mkdirSync(projDir, { recursive: true })
    for (const s of p.sessions) {
      const file = join(projDir, s.name)
      writeFileSync(file, s.content)
      if (s.mtimeMs !== undefined) {
        const sec = s.mtimeMs / 1000
        utimesSync(file, sec, sec)
      }
    }
  }
}

/** Build a JSONL session that, on its second line, declares cwd. Real
 *  Claude Code session files put a queue-op or hook-init line first and the
 *  session events with cwd start a line or two later. */
function jsonlWithCwd(cwd: string): string {
  const header = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2024-01-01T00:00:00.000Z' })
  const event = JSON.stringify({ type: 'user', cwd, sessionId: 'sess', timestamp: '2024-01-01T00:00:01.000Z' })
  return `${header}\n${event}\n`
}

// Tests -----------------------------------------------------------------

describe('discoverRecentProjects', () => {
  let base: string
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'loop-discover-'))
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it('returns [] for an empty base directory', () => {
    expect(discoverRecentProjects({ baseDir: base })).toEqual([])
  })

  it('returns [] for a base directory that does not exist', () => {
    // Don't create the directory; pass a path under base that wasn't made.
    const missing = join(base, 'does-not-exist')
    expect(discoverRecentProjects({ baseDir: missing })).toEqual([])
  })

  it('returns one project whose cwd points at an existing directory', () => {
    const cwd = process.cwd() // the loop project root — guaranteed to exist
    buildFixture(base, [
      { dirName: 'proj-a', sessions: [{ name: 's1.jsonl', content: jsonlWithCwd(cwd), mtimeMs: 1_700_000_000_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ cwd, lastSeenAt: 1_700_000_000_000 })
  })

  it('sorts multiple projects by mtime descending', () => {
    const cwd = process.cwd()
    // Three real existing dirs we can use as cwds: process.cwd() and two of its parents.
    // We need distinct *existing* paths, so use ancestors that we know exist.
    const cwdA = cwd
    const cwdB = join(cwd, '..') // parent dir, known to exist
    const cwdC = join(cwd, '..', '..') // grandparent, known to exist
    buildFixture(base, [
      { dirName: 'proj-old', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwdA), mtimeMs: 1_000 }] },
      { dirName: 'proj-mid', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwdB), mtimeMs: 5_000 }] },
      { dirName: 'proj-new', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwdC), mtimeMs: 9_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out.map(p => p.lastSeenAt)).toEqual([9_000, 5_000, 1_000])
  })

  it('filters out projects whose cwd no longer exists on disk', () => {
    const realCwd = process.cwd()
    const fakeCwd = join(base, 'this-path-was-deleted')
    buildFixture(base, [
      { dirName: 'proj-real', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(realCwd), mtimeMs: 2_000 }] },
      { dirName: 'proj-gone', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(fakeCwd), mtimeMs: 3_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toHaveLength(1)
    expect(out[0]?.cwd).toBe(realCwd)
  })

  it('filters out projects whose cwd points at a file (not a directory)', () => {
    // Create a regular file we can target as cwd; statSync will succeed but isDirectory() is false.
    const filePath = join(base, 'a-file.txt')
    writeFileSync(filePath, 'not a dir')
    buildFixture(base, [
      { dirName: 'proj-file', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(filePath), mtimeMs: 1_000 }] },
    ])
    expect(discoverRecentProjects({ baseDir: base })).toEqual([])
  })

  it('skips a project whose JSONL is empty / unreadable / malformed without throwing', () => {
    const realCwd = process.cwd()
    buildFixture(base, [
      { dirName: 'proj-empty', sessions: [{ name: 's.jsonl', content: '', mtimeMs: 1_000 }] },
      { dirName: 'proj-malformed', sessions: [{ name: 's.jsonl', content: 'not json at all\n', mtimeMs: 2_000 }] },
      { dirName: 'proj-no-cwd', sessions: [{ name: 's.jsonl', content: '{"type":"foo"}\n{"type":"bar"}\n', mtimeMs: 3_000 }] },
      { dirName: 'proj-wrong-type', sessions: [{ name: 's.jsonl', content: '{"cwd":42}\n', mtimeMs: 4_000 }] },
      { dirName: 'proj-good', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(realCwd), mtimeMs: 5_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    // Only the well-formed project survives.
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ cwd: realCwd, lastSeenAt: 5_000 })
  })

  it('skips projects with no JSONL files at all', () => {
    // A project dir with only a sub-directory or a non-jsonl file should be skipped silently.
    const projDir = join(base, 'proj-no-sessions')
    mkdirSync(projDir, { recursive: true })
    mkdirSync(join(projDir, 'session-subdir'))
    writeFileSync(join(projDir, 'README.md'), '# notes')
    expect(discoverRecentProjects({ baseDir: base })).toEqual([])
  })

  it('uses the cwd from the most-recently-modified session when sessions disagree', () => {
    const recentCwd = process.cwd()
    const olderCwd = join(recentCwd, '..') // also exists, but we should NOT pick this one
    buildFixture(base, [
      {
        dirName: 'proj-moved',
        sessions: [
          { name: 'older.jsonl', content: jsonlWithCwd(olderCwd), mtimeMs: 1_000 },
          { name: 'newer.jsonl', content: jsonlWithCwd(recentCwd), mtimeMs: 9_000 },
        ],
      },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ cwd: recentCwd, lastSeenAt: 9_000 })
  })

  it('caps the result at the limit option (default 30, configurable)', () => {
    // Use 35 distinct existing cwds: create 35 real directories under `base`
    // itself (each readable, so isDirectory() will succeed) and point one
    // project per cwd at it. Each project has a distinct mtime so dedupe
    // doesn't collapse them.
    const distinctProjects: ProjectSpec[] = []
    for (let i = 0; i < 35; i++) {
      const realDir = join(base, `real-cwd-${i}`)
      mkdirSync(realDir, { recursive: true })
      distinctProjects.push({
        dirName: `proj-${i.toString().padStart(2, '0')}`,
        sessions: [{ name: 's.jsonl', content: jsonlWithCwd(realDir), mtimeMs: 1_000_000 + i }],
      })
    }
    buildFixture(base, distinctProjects)

    const capped = discoverRecentProjects({ baseDir: base })
    expect(capped).toHaveLength(30) // default cap

    const customLimit = discoverRecentProjects({ baseDir: base, limit: 5 })
    expect(customLimit).toHaveLength(5)
    // It should be the 5 most recent (highest mtimeMs), strictly descending.
    // We don't compare to exact ms values because utimesSync round-trips the
    // mtime through seconds+nanoseconds, which can introduce sub-millisecond
    // float drift (e.g. 1_000_034 → 1_000_033.999...). Order is the contract;
    // the exact stored value is the OS's business.
    const stamps = customLimit.map(p => p.lastSeenAt)
    for (let i = 0; i < stamps.length - 1; i++) {
      const cur = stamps[i]; const nxt = stamps[i + 1]
      expect(cur).toBeDefined(); expect(nxt).toBeDefined()
      expect(cur!).toBeGreaterThan(nxt!)
    }
    // And the most-recent stamp should be near the top of the seeded range.
    expect(stamps[0]).toBeGreaterThanOrEqual(1_000_033)
  })

  it('finds cwd even when a leading line exceeds the chunk size (long prompt regression)', () => {
    // Regression: a fixed 8 KiB read used to drop projects whose newest session
    // started with a long queue-operation prompt or hook payload — the chunk
    // would end mid-line and the reader gave up. The chunked-with-tail design
    // handles bounded long lines (up to MAX_SCAN_BYTES, currently 256 KiB).
    const cwd = process.cwd()
    // Build a session whose first line is 32 KiB long (well over CHUNK_BYTES
    // = 8 KiB), then the cwd line.
    const longHeader = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      filler: 'x'.repeat(32 * 1024),
    })
    const event = JSON.stringify({ type: 'user', cwd, sessionId: 'sess' })
    const content = `${longHeader}\n${event}\n`
    buildFixture(base, [
      { dirName: 'proj-with-long-header', sessions: [{ name: 's.jsonl', content, mtimeMs: 1_000_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toHaveLength(1)
    expect(out[0]?.cwd).toBe(cwd)
  })

  it('does not slurp pathologically large unterminated lines (bounded scan)', () => {
    // Defensive: a session file consisting of one giant unterminated line
    // larger than MAX_SCAN_BYTES (256 KiB) should be dropped, not slurp the
    // whole file. We can't easily peek MAX_SCAN_BYTES, but we CAN write a
    // 512 KiB single line with no newline and verify no result + no crash.
    const giant = JSON.stringify({ type: 'noise', filler: 'x'.repeat(512 * 1024) })
    buildFixture(base, [
      { dirName: 'proj-pathological', sessions: [{ name: 's.jsonl', content: giant /* no trailing newline */, mtimeMs: 1_000_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toEqual([]) // no cwd parseable; project skipped, no throw
  })

  it('deduplicates by cwd, keeping the most recent mtime', () => {
    const cwd = process.cwd()
    buildFixture(base, [
      { dirName: 'proj-1', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwd), mtimeMs: 5_000 }] },
      { dirName: 'proj-2', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwd), mtimeMs: 8_000 }] },
      { dirName: 'proj-3', sessions: [{ name: 's.jsonl', content: jsonlWithCwd(cwd), mtimeMs: 2_000 }] },
    ])
    const out = discoverRecentProjects({ baseDir: base })
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ cwd, lastSeenAt: 8_000 })
  })
})
