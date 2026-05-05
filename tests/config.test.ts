import { describe, it, expect } from 'vitest'
// IMPORTANT: import from config-schema (pure), NOT from config.ts (which has
// load-time side effects that can call process.exit on invalid env).
import { parseConfig } from '../src/config-schema.js'

// parseConfig is a pure function over an env object. Tests run in-process.
describe('parseConfig validation', () => {
  it('rejects negative LOOP_MAX_QUEUE_DEPTH', () => {
    expect(() => parseConfig({ LOOP_MAX_QUEUE_DEPTH: '-1' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects non-numeric LOOP_MAX_ITERATIONS', () => {
    expect(() => parseConfig({ LOOP_MAX_ITERATIONS: 'oops' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects PORT > 65535', () => {
    expect(() => parseConfig({ PORT: '99999' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects zero LOOP_ITERATION_TIMEOUT_MS', () => {
    expect(() => parseConfig({ LOOP_ITERATION_TIMEOUT_MS: '0' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('accepts an empty env (defaults applied)', () => {
    const c = parseConfig({} as NodeJS.ProcessEnv)
    expect(c.port).toBe(4170)
    expect(c.maxQueueDepth).toBe(5)
    expect(c.defaultMaxIterations).toBe(10)
  })

  it('accepts valid overrides', () => {
    const c = parseConfig({
      PORT: '5000',
      LOOP_MAX_QUEUE_DEPTH: '3',
      LOOP_MAX_ITERATIONS: '20',
    } as NodeJS.ProcessEnv)
    expect(c.port).toBe(5000)
    expect(c.maxQueueDepth).toBe(3)
    expect(c.defaultMaxIterations).toBe(20)
  })
})
