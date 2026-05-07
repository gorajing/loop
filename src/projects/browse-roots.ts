import { existsSync, statSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { discoverRecentProjects } from './discover.js'

export interface ComputeBrowseRootsOpts {
  /** Override the home directory for tests. Default: os.homedir(). */
  home?: string
  /**
   * Pre-discovered recent project cwds. If absent, the function calls
   * discoverRecentProjects() itself. Tests that don't want to touch the user's
   * real ~/.claude/projects pass `recentCwds: []` explicitly.
   */
  recentCwds?: string[]
}

/** Hardcoded default browse-root names joined under the home directory. */
const HOME_DEFAULT_NAMES = ['Code', 'Documents'] as const
/** Hardcoded absolute paths included unconditionally if they exist. */
const ABSOLUTE_DEFAULTS = ['/tmp'] as const

/**
 * Compute the default LOOP_BROWSE_ROOTS used when the env var is unset.
 *
 * Strategy:
 *   1. Seed with `~/Code`, `~/Documents`, `/tmp`.
 *   2. Add the parent directory of every recent project cwd (so users see the
 *      folders that hold the projects they've been working on, even if those
 *      live outside the seeded paths — e.g. `~/Documents/Job/something` adds
 *      `~/Documents/Job`).
 *   3. Filter to existing directories (skip files, missing paths, broken
 *      symlinks).
 *   4. Canonicalize via realpath — handles macOS's `/tmp` → `/private/tmp`
 *      symlink so the runtime prefix-match works on the realpath form that
 *      `realpathSync.native` will return for any descendant path.
 *   5. Dedupe (canonical paths only).
 *   6. Sort by length DESC: when multiple roots overlap (e.g. `~/Code` and
 *      `~/Code/sub`), prefix-match in the route picks the most specific root
 *      first. The breadcrumb's "above the root" calculation depends on this —
 *      a user under `~/Code/sub/x` should get `~/Code/sub` as the boundary,
 *      not `~/Code`.
 */
export function computeDefaultBrowseRoots(opts: ComputeBrowseRootsOpts = {}): string[] {
  const home = opts.home ?? homedir()
  const recentCwds = opts.recentCwds ?? discoverRecentProjects().map((p) => p.cwd)

  const candidates = new Set<string>()
  for (const name of HOME_DEFAULT_NAMES) candidates.add(join(home, name))
  for (const abs of ABSOLUTE_DEFAULTS) candidates.add(abs)
  for (const cwd of recentCwds) candidates.add(dirname(cwd))

  const canonical = new Set<string>()
  for (const c of candidates) {
    if (!existsSync(c)) continue
    let real: string
    try {
      real = realpathSync.native(c)
    } catch {
      continue
    }
    try {
      const stat = statSync(real)
      if (stat.isDirectory()) canonical.add(real)
    } catch {
      // Race: path went away between existsSync and statSync. Skip.
    }
  }

  return Array.from(canonical).sort((a, b) => b.length - a.length)
}
