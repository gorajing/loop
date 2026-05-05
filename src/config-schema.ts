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
}

/**
 * Pure function. Throws ZodError on invalid input. Importing this module has no
 * side effects — safe to use from tests.
 */
export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = ConfigSchema.parse(env)
  return {
    port: parsed.PORT,
    dbPath: parsed.LOOP_DB_PATH,
    loopsDir: parsed.LOOP_ARTIFACTS_DIR,
    claudeBin: parsed.LOOP_CLAUDE_BIN,
    codexBin: parsed.LOOP_CODEX_BIN,
    defaultMaxIterations: parsed.LOOP_MAX_ITERATIONS,
    iterationTimeoutMs: parsed.LOOP_ITERATION_TIMEOUT_MS,
    maxQueueDepth: parsed.LOOP_MAX_QUEUE_DEPTH,
  }
}
