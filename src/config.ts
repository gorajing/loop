import { z } from 'zod'
import { parseConfig, type AppConfig } from './config-schema.js'
export type { AppConfig }

/**
 * Loads config from process.env. Validates and exits on failure. This runs
 * at module load — by the time any other module imports `config`, it's ready.
 * Tests do NOT import this module; they import { parseConfig } from './config-schema.js'
 * and construct their own AppConfig values.
 */
function load(): AppConfig {
  try {
    return parseConfig(process.env)
  } catch (e) {
    if (e instanceof z.ZodError) {
      console.error('Invalid LOOP_* env config:')
      for (const issue of e.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
    } else {
      console.error('Failed to load config:', e)
    }
    process.exit(1)
  }
}

export const config: AppConfig = load()
