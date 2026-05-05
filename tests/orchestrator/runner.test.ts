import { describe, it, expect } from 'vitest'
import { runCli } from '../../src/orchestrator/runner.js'
import { fileURLToPath } from 'node:url'

// __dirname is not defined in ESM (this project is "type": "module").
// Derive the fixture path from import.meta.url instead.
// Fixture is .mjs (not .ts) so plain `node` can run it without a TypeScript loader.
const MOCK = fileURLToPath(new URL('../fixtures/mock-cli.mjs', import.meta.url))

describe('runCli', () => {
  it('captures stdout from a successful run', async () => {
    const r = await runCli({ bin: 'node', args: [MOCK, 'echo'], stdin: 'hello', cwd: process.cwd() })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('echo: hello')
    expect(r.stderr).toBe('')
  })

  it('captures stderr and non-zero exit on failure', async () => {
    const r = await runCli({ bin: 'node', args: [MOCK, 'fail'], cwd: process.cwd() })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain('boom')
  })

  it('streams chunks to onChunk callback', async () => {
    const chunks: string[] = []
    await runCli({
      bin: 'node',
      args: [MOCK, 'chunks'],
      cwd: process.cwd(),
      onChunk: (s) => chunks.push(s),
    })
    expect(chunks.join('')).toMatch(/chunk-0[\s\S]*chunk-1[\s\S]*chunk-2/)
  })

  it('respects timeoutMs and rejects', async () => {
    await expect(
      runCli({ bin: 'node', args: [MOCK, 'slow'], cwd: process.cwd(), timeoutMs: 50 })
    ).rejects.toThrow(/timed out/i)
  })

  it('does NOT crash if onChunk throws', async () => {
    // Regression: a throw inside the stream data handler can escape to Node's
    // unhandledException and kill the process. runCli must isolate user callbacks.
    let chunkCount = 0
    const r = await runCli({
      bin: 'node', args: [MOCK, 'chunks'], cwd: process.cwd(),
      onChunk: () => { chunkCount++; throw new Error('boom') },
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('chunk-')
    expect(chunkCount).toBeGreaterThan(0) // callback was called despite throwing
  })

  it('reports a missing binary as a failure (not silent success)', async () => {
    // Regression: with execa's reject:false, ENOENT on spawn resolves to an
    // ExecaError-shaped object with `failed: true` and exitCode `undefined`.
    // The runner must surface this as exitCode != 0 so callers' checks fire —
    // otherwise a missing claude/codex binary looks like an empty successful run.
    const r = await runCli({ bin: '/no/such/binary/__loop_test__', args: [], cwd: process.cwd() })
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr.length).toBeGreaterThan(0)
  })

  it('reports a signal-killed subprocess as a failure', async () => {
    // Regression: execa resolves SIGKILL/SIGTERM with `failed: true, exitCode: undefined,
    // signal: <name>`. Without a `failed` check the runner returned exitCode 0.
    const r = await runCli({
      bin: 'node',
      args: ['-e', 'process.kill(process.pid, "SIGTERM")'],
      cwd: process.cwd(),
    })
    expect(r.exitCode).not.toBe(0)
  })
})
