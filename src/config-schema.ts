import { resolve } from 'node:path'
import { z } from 'zod'

// Validate env config. Without this, `Number("oops")` silently becomes NaN
// (disabling caps), `Number("-1")` flips off the queue cap, etc. Operational
// safety relies on these caps actually being finite positive integers.
const intInRange = (min: number, max: number) =>
  z.coerce.number().int().min(min).max(max)

const ConfigSchema = z.object({
  PORT: intInRange(1, 65535).default(4170),
  LOOP_DB_PATH: z.string().min(1).default(resolve(process.cwd(), 'loop.db')),
  LOOP_ARTIFACTS_DIR: z.string().min(1).default(resolve(process.cwd(), '.loops')),
  LOOP_CLAUDE_BIN: z.string().min(1).default('claude'),
  LOOP_CODEX_BIN: z.string().min(1).default('codex'),
  LOOP_MAX_ITERATIONS: intInRange(1, 100).default(10),
  LOOP_ITERATION_TIMEOUT_MS: intInRange(10_000, 6 * 60 * 60 * 1000).default(30 * 60 * 1000), // 10s..6h
  LOOP_MAX_QUEUE_DEPTH: intInRange(1, 1000).default(5),
  // Comma-separated list of absolute paths the /api/browse route is allowed to
  // list under. When unset (or empty after splitting), index.ts substitutes
  // computeDefaultBrowseRoots() — kept out of this pure schema so tests can
  // construct an AppConfig without touching the filesystem.
  LOOP_BROWSE_ROOTS: z.string().optional(),
})

export type AppConfig = {
  port: number
  dbPath: string
  loopsDir: string
  claudeBin: string
  codexBin: string
  defaultMaxIterations: number
  iterationTimeoutMs: number
  maxQueueDepth: number
  /**
   * Absolute paths from the LOOP_BROWSE_ROOTS env var (split on `,` and
   * trimmed). NOT canonicalized here — the schema is pure. The startup code
   * realpath's these and substitutes defaults if the array is empty. Empty
   * array means "env var unset or empty"; that's the signal for callers to
   * compute defaults.
   */
  browseRoots: string[]
}

/**
 * Pure function. Throws ZodError on invalid input. Importing this module has no
 * side effects — safe to use from tests.
 */
export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = ConfigSchema.parse(env)
  // Split LOOP_BROWSE_ROOTS on `,`, trim each, drop empties. Validate that
  // every entry is absolute — non-absolute roots can never match a realpath'd
  // request path so they'd be silently dead config; surfacing them as an
  // error at startup is friendlier than a confusing 403 from /api/browse.
  const browseRoots: string[] = []
  if (parsed.LOOP_BROWSE_ROOTS !== undefined) {
    for (const raw of parsed.LOOP_BROWSE_ROOTS.split(',')) {
      const trimmed = raw.trim()
      if (trimmed.length === 0) continue
      if (!trimmed.startsWith('/')) {
        throw new Error(`LOOP_BROWSE_ROOTS entry must be absolute: ${trimmed}`)
      }
      browseRoots.push(trimmed)
    }
  }
  return {
    port: parsed.PORT,
    dbPath: parsed.LOOP_DB_PATH,
    loopsDir: parsed.LOOP_ARTIFACTS_DIR,
    claudeBin: parsed.LOOP_CLAUDE_BIN,
    codexBin: parsed.LOOP_CODEX_BIN,
    defaultMaxIterations: parsed.LOOP_MAX_ITERATIONS,
    iterationTimeoutMs: parsed.LOOP_ITERATION_TIMEOUT_MS,
    maxQueueDepth: parsed.LOOP_MAX_QUEUE_DEPTH,
    browseRoots,
  }
}
