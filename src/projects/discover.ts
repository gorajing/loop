import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export interface RecentProject {
  /** Absolute filesystem path the project lives at, sourced from a session's `cwd`. */
  cwd: string
  /** Latest session JSONL mtime across all sessions that resolved to this cwd, in ms since epoch. */
  lastSeenAt: number
}

export interface DiscoverOpts {
  /** Override the projects base dir. Defaults to `~/.claude/projects`. */
  baseDir?: string
  /** Cap the number of results. Defaults to 30. */
  limit?: number
}

const DEFAULT_BASE = join(homedir(), '.claude', 'projects')
const DEFAULT_LIMIT = 30

/**
 * How much of each session JSONL to inspect when looking for a `cwd` field.
 *
 * Real Claude Code session files don't put `cwd` on line 1 — they typically
 * lead with one or two opaque lines (queue ops, hook init) and the first
 * event with `cwd` lands on line 2 or 3. We read in CHUNK_BYTES chunks until
 * we either find a usable cwd line OR hit MAX_SCAN_BYTES, so a long leading
 * line (e.g. a queued user prompt with attachments) doesn't make us drop the
 * project entirely.
 *
 * MAX_SCAN_BYTES is the hard ceiling per session file — we never slurp.
 * 256 KiB comfortably covers realistic large prompts while still being
 * O(constant) per project.
 */
const CHUNK_BYTES = 8192
const MAX_SCAN_BYTES = 256 * 1024

/**
 * Discover Claude Code projects the user has recently worked in.
 *
 * Reads `~/.claude/projects/<encoded-dir>/<sessionId>.jsonl` files, extracting
 * the canonical `cwd` from session contents (the directory name itself uses
 * a lossy `-` encoding and cannot be reversed safely). Projects whose cwd no
 * longer exists on disk are dropped. Results are deduped by cwd and sorted
 * by latest session mtime (most recent first).
 *
 * Resilient by design: any single project that errors during read/parse/stat
 * is silently skipped; the function never throws.
 */
export function discoverRecentProjects(opts: DiscoverOpts = {}): RecentProject[] {
  const baseDir = opts.baseDir ?? DEFAULT_BASE
  const limit = opts.limit ?? DEFAULT_LIMIT

  let entries: ReadonlyArray<import('node:fs').Dirent>
  try {
    entries = readdirSync(baseDir, { withFileTypes: true })
  } catch {
    // Base dir doesn't exist (fresh install, no Claude Code history) or isn't readable.
    return []
  }

  // Map<cwd, latest mtime ms> — dedupe across project dirs and sessions.
  const byCwd = new Map<string, number>()

  for (const entry of entries) {
    if (!entry.isDirectory()) continue

    const projDir = join(baseDir, entry.name)
    const result = scanProject(projDir)
    if (result === null) continue

    const prev = byCwd.get(result.cwd)
    if (prev === undefined || result.lastSeenAt > prev) {
      byCwd.set(result.cwd, result.lastSeenAt)
    }
  }

  const sorted: RecentProject[] = Array.from(byCwd, ([cwd, lastSeenAt]) => ({ cwd, lastSeenAt }))
  sorted.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
  return sorted.slice(0, limit)
}

/**
 * Inspect one project directory. Returns the canonical cwd + latest mtime,
 * or null if the project is unusable (no jsonl files, no readable cwd, cwd
 * missing on disk, or any I/O error along the way).
 *
 * Strategy:
 *   1. List session JSONL files in the dir.
 *   2. Sort by mtime descending and walk in that order.
 *   3. For each session, peek at the file header for the first parsable
 *      JSON line that carries a string `cwd`. The mtime of THAT session is
 *      the project's lastSeenAt for the matched cwd — handles the
 *      "user moved the project" case naturally because the most recent
 *      session wins.
 *   4. Verify the cwd is a real directory.
 *
 * If the latest-mtime session can't yield a cwd we don't fall through to
 * older sessions: if the active session is corrupt, we'd rather hide the
 * project than display a stale path. (Older sessions tend to point at
 * paths the user already moved away from.)
 */
function scanProject(projDir: string): RecentProject | null {
  let sessionFiles: { path: string; mtimeMs: number }[]
  try {
    const dirents = readdirSync(projDir, { withFileTypes: true })
    sessionFiles = []
    for (const d of dirents) {
      if (!d.isFile()) continue
      if (!d.name.endsWith('.jsonl')) continue
      const filePath = join(projDir, d.name)
      try {
        const st = statSync(filePath)
        sessionFiles.push({ path: filePath, mtimeMs: st.mtimeMs })
      } catch {
        // skip unreadable file
      }
    }
  } catch {
    return null
  }

  if (sessionFiles.length === 0) return null

  // Latest first: this is the session whose cwd we trust if it's parseable.
  sessionFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const latest = sessionFiles[0]
  // sessionFiles is non-empty (checked above) so [0] is defined. The
  // noUncheckedIndexedAccess flag still makes the type T | undefined,
  // so guard explicitly.
  if (latest === undefined) return null

  const cwd = readCwdFromSession(latest.path)
  if (cwd === null) return null
  if (!isExistingDirectory(cwd)) return null

  return { cwd, lastSeenAt: latest.mtimeMs }
}

/**
 * Read the leading bytes of a JSONL session file and return the `cwd` from
 * the first line that parses to a JSON object with a string `cwd` field.
 * Returns null on any I/O or parse failure.
 *
 * Reads in CHUNK_BYTES chunks up to MAX_SCAN_BYTES — never slurps the whole
 * file. Keeps an in-memory tail buffer of the partial line at the end of the
 * current chunk so a line that straddles a chunk boundary (or one large line
 * before the cwd line) doesn't drop us into the "no newline → give up" path.
 *
 * Earlier version used a single fixed 8 KiB read; that dropped projects
 * whose newest session led with a long queue-operation prompt or hook
 * payload. The chunked-with-tail approach handles bounded long lines while
 * preserving the O(constant) cost per file.
 */
function readCwdFromSession(filePath: string): string | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(CHUNK_BYTES)
    let position = 0
    let pending = '' // partial line from the end of the previous chunk

    while (position < MAX_SCAN_BYTES) {
      const bytesRead = readSync(fd, buf, 0, CHUNK_BYTES, position)
      if (bytesRead === 0) break
      position += bytesRead

      const chunk = buf.subarray(0, bytesRead).toString('utf8')
      const combined = pending + chunk
      const lastNl = combined.lastIndexOf('\n')

      // Anything after the last newline is partial — carry it into the next chunk.
      // If there is NO newline in this chunk, the entire combined buffer is one
      // long line in progress; carry it forward.
      const completeText = lastNl === -1 ? '' : combined.slice(0, lastNl)
      pending = lastNl === -1 ? combined : combined.slice(lastNl + 1)

      if (completeText.length > 0) {
        const found = scanLinesForCwd(completeText)
        if (found !== null) return found
      }

      // Safety: if pending is itself growing past MAX_SCAN_BYTES, the file is
      // pathologically structured (one giant unterminated line). Bail.
      if (pending.length >= MAX_SCAN_BYTES) return null
    }

    // After the read loop: anything still in `pending` is a final line with
    // no terminating newline. Try to parse it too.
    if (pending.length > 0) {
      const found = scanLinesForCwd(pending)
      if (found !== null) return found
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Walk the given text linewise and return the first cwd from a JSON object
 * with a string `cwd`. Returns null if no line in this slice qualifies.
 */
function scanLinesForCwd(text: string): string | null {
  let cursor = 0
  while (cursor < text.length) {
    const nl = text.indexOf('\n', cursor)
    const end = nl === -1 ? text.length : nl
    const line = text.slice(cursor, end).trim()
    cursor = end + 1
    if (line.length === 0) {
      if (nl === -1) break
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      if (nl === -1) break
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) {
      if (nl === -1) break
      continue
    }
    const maybeCwd = (parsed as Record<string, unknown>)['cwd']
    if (typeof maybeCwd === 'string' && maybeCwd.length > 0) {
      return maybeCwd
    }
    if (nl === -1) break
  }
  return null
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
