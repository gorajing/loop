import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { runLoop, type LoopDeps } from '../../src/orchestrator/loop.js'

function makeHarness(scripts: {
  claude: (prompt: string, iter: number) => string
  codex: (prompt: string, iter: number) => string
}) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const loopsDir = mkdtempSync(join(tmpdir(), 'loop-'))
  let claudeIter = 0
  let codexIter = 0
  const deps: LoopDeps = {
    queries, bus, loopsDir,
    runClaude: async ({ prompt, onChunk }) => {
      const out = scripts.claude(prompt, claudeIter++)
      onChunk?.(out)
      return { exitCode: 0, stdout: out, stderr: '', durationMs: 1, timedOut: false }
    },
    runCodex: async ({ prompt, onChunk }) => {
      const out = scripts.codex(prompt, codexIter++)
      onChunk?.(out)
      return { exitCode: 0, stdout: out, stderr: '', durationMs: 1, timedOut: false }
    },
  }
  return { deps, queries, bus, loopsDir }
}

describe('runLoop', () => {
  it('terminates on STATUS: DONE in iteration 0', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'wrote code',
      codex: () => 'STATUS: DONE\nlooks good',
    })
    const task = queries.createTask({ title: 't', prompt: 'do x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('done')
    expect(result.iterations).toBe(1)
    expect(result.reason).toBe('codex_done')
    const iters = queries.listIterations(task.id)
    expect(iters).toHaveLength(1)
    expect(iters[0]?.codexStatus).toBe('done')
  })

  it('iterates until STATUS: DONE', async () => {
    const { deps, queries } = makeHarness({
      claude: (_, iter) => `iter-${iter}`,
      codex: (_, iter) => iter < 2 ? 'STATUS: ISSUES_FOUND\nfix this' : 'STATUS: DONE\nfine',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('done')
    expect(result.iterations).toBe(3)
  })

  it('marks needs_attention (NOT done) when maxIterations exhausted with issues remaining', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'work',
      codex: () => 'STATUS: ISSUES_FOUND\nendless',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp', maxIterations: 2 })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('needs_attention')
    expect(result.iterations).toBe(2)
    expect(result.reason).toBe('max_iterations')
    const t = queries.getTask(task.id)
    expect(t?.status).toBe('needs_attention')
  })

  it('marks task failed when claude exits non-zero', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'unused',
      codex: () => 'STATUS: DONE',
    })
    deps.runClaude = async () => ({ exitCode: 1, stdout: '', stderr: 'auth error', durationMs: 1, timedOut: false })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(queries.getTask(task.id)?.errorMessage).toContain('auth error')
  })

  it('marks task failed when runner THROWS (not just non-zero exit)', async () => {
    // Regression: prior version left tasks stuck in 'running' if the subprocess wrapper threw.
    const { deps, queries } = makeHarness({
      claude: () => 'unused',
      codex: () => 'STATUS: DONE',
    })
    deps.runClaude = async () => { throw new Error('spawn ENOENT') }
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(queries.getTask(task.id)?.status).toBe('failed')
    expect(queries.getTask(task.id)?.errorMessage).toContain('ENOENT')
  })

  it('publishes lifecycle events ending in task_finished', async () => {
    const { deps, queries, bus } = makeHarness({
      claude: () => 'a',
      codex: () => 'STATUS: DONE',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const kinds: string[] = []
    bus.subscribe(task.id, (e) => kinds.push(e.kind))
    await runLoop(task.id, deps)
    expect(kinds).toContain('task_started')
    expect(kinds).toContain('iteration_started')
    expect(kinds).toContain('claude_chunk')
    expect(kinds).toContain('codex_chunk')
    expect(kinds).toContain('iteration_finished')
    expect(kinds.at(-1)).toBe('task_finished')
  })

  it('persists EVERY published event to the DB (so SSE replay is complete)', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'a',
      codex: () => 'STATUS: DONE',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    await runLoop(task.id, deps)
    const persisted = queries.listEvents(task.id).map(e => e.kind)
    expect(persisted).toContain('task_started')
    expect(persisted).toContain('iteration_started')
    expect(persisted).toContain('claude_chunk')
    expect(persisted).toContain('codex_chunk')
    expect(persisted).toContain('iteration_finished')
    expect(persisted).toContain('task_finished')
  })

  it('writes iteration artifacts to disk even when iteration fails', async () => {
    // Regression: prior version skipped writeIterationArtifacts on the failure return path,
    // making failed runs un-debuggable.
    const { existsSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { deps, queries, loopsDir } = makeHarness({
      claude: () => 'i did some work',
      codex: () => 'unused',
    })
    deps.runCodex = async () => ({ exitCode: 1, stdout: '', stderr: 'codex auth failed', durationMs: 1, timedOut: false })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(existsSync(join(loopsDir, task.id, '00-claude-input.md'))).toBe(true)
    expect(existsSync(join(loopsDir, task.id, '00-claude-output.md'))).toBe(true)
    expect(readFileSync(join(loopsDir, task.id, '00-claude-output.md'), 'utf8')).toBe('i did some work')
    expect(existsSync(join(loopsDir, task.id, '00-codex-output.md'))).toBe(true)
    expect(readFileSync(join(loopsDir, task.id, '00-codex-output.md'), 'utf8')).toBe('(not produced)')
  })

  it('passes original task and prior iterations to codex prompt builder', async () => {
    let lastCodexPrompt = ''
    const { deps, queries } = makeHarness({
      claude: (_, iter) => `attempt-${iter}`,
      codex: (_, iter) => iter < 1 ? 'STATUS: ISSUES_FOUND\nmore work' : 'STATUS: DONE\nok',
    })
    deps.runCodex = async ({ prompt, onChunk }) => {
      lastCodexPrompt = prompt
      const status = lastCodexPrompt.includes('attempt-1') ? 'STATUS: DONE\nok' : 'STATUS: ISSUES_FOUND\nmore work'
      onChunk?.(status)
      return { exitCode: 0, stdout: status, stderr: '', durationMs: 1, timedOut: false }
    }
    const task = queries.createTask({ title: 't', prompt: 'IMPLEMENT_X', workingDir: '/tmp' })
    await runLoop(task.id, deps)
    // Final codex prompt should reference task and the prior iteration's outputs.
    expect(lastCodexPrompt).toContain('IMPLEMENT_X')
    expect(lastCodexPrompt).toContain('attempt-0') // prior claude output
    expect(lastCodexPrompt).toContain('more work') // prior codex review
  })

  it('does NOT corrupt a done task to failed if a bus subscriber throws on the final task_finished event', async () => {
    // Regression: previously, a throwing bus subscriber on the final task_finished
    // publish escaped the inner block, hit the outer catch, and the catch called
    // markTaskFinished(taskId, 'failed', publishErr.message) — overwriting the
    // just-saved 'done' status. The fix wraps each terminal task_finished publish
    // in a swallow-only safePublish so a notification error can't cascade.
    const { deps, queries, bus } = makeHarness({
      claude: () => 'work',
      codex: () => 'STATUS: DONE\nfine',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    bus.subscribe(task.id, (e) => {
      if (e.kind === 'task_finished') throw new Error('subscriber boom')
    })
    const result = await runLoop(task.id, deps)
    // Loop reports success; status persists as 'done' despite the subscriber throwing.
    expect(result.status).toBe('done')
    expect(queries.getTask(task.id)?.status).toBe('done')
    expect(queries.getTask(task.id)?.errorMessage).toBeNull()
  })

  it('does NOT corrupt a needs_attention task to failed if a bus subscriber throws on task_finished', async () => {
    const { deps, queries, bus } = makeHarness({
      claude: () => 'work',
      codex: () => 'STATUS: ISSUES_FOUND\nendless',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp', maxIterations: 1 })
    bus.subscribe(task.id, (e) => {
      if (e.kind === 'task_finished') throw new Error('subscriber boom')
    })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('needs_attention')
    expect(queries.getTask(task.id)?.status).toBe('needs_attention')
  })

  it('fails the iteration if chunk-event persistence throws (does NOT silently complete with missing events)', async () => {
    // Regression: runCli's onChunk handler suppresses throws so a stream-data
    // exception can't kill the process. That same suppression used to swallow a
    // publish() failure (e.g., SQLite full/locked) — the loop would still mark the
    // task done despite missing chunk events in the persisted history. The fix
    // captures chunk-publish errors and surfaces them as an iteration failure so
    // the replay-completeness guarantee actually holds.
    //
    // Also pins the artifact-preservation ordering: even when chunk-persist throws,
    // the on-disk artifact MUST still contain the CLI's actual output so the user
    // can debug. (The CLI succeeded; only the chunk-persistence in our wrapper
    // failed.) Earlier versions threw before copying stdout into the iteration
    // accumulator, leaving "(not produced)" in the artifact for a CLI that ran fine.
    const { existsSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { deps, queries, loopsDir } = makeHarness({
      claude: () => 'i did some work',
      codex: () => 'STATUS: DONE',
    })
    const original = queries.appendEvent.bind(queries)
    let chunkAttempts = 0
    queries.appendEvent = (input) => {
      if (input.kind === 'claude_chunk' || input.kind === 'codex_chunk') {
        chunkAttempts++
        throw new Error('disk full simulation')
      }
      return original(input)
    }
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toMatch(/disk full simulation/)
    expect(chunkAttempts).toBeGreaterThan(0)
    expect(queries.getTask(task.id)?.status).toBe('failed')

    // Artifact preservation: the claude output file should still hold the actual
    // stdout, not the "(not produced)" sentinel — the CLI succeeded, only the
    // chunk-persistence wrapper failed.
    expect(existsSync(join(loopsDir, task.id, '00-claude-output.md'))).toBe(true)
    expect(readFileSync(join(loopsDir, task.id, '00-claude-output.md'), 'utf8')).toBe('i did some work')
  })

  it('does NOT corrupt task state when a subscriber throws on a non-terminal event', async () => {
    // Regression: even before the loop reaches its terminal publish, EventEmitter.emit
    // synchronously rethrows a subscriber's exception on, e.g., iteration_finished or
    // claude_chunk. That used to escape into the outer catch and rewrite a successful
    // run to 'failed'. The fix isolates bus-emit failures inside makePublish, so the
    // loop's persisted task outcome is decoupled from notification delivery.
    const { deps, queries, bus } = makeHarness({
      claude: () => 'work',
      codex: () => 'STATUS: DONE\nfine',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    bus.subscribe(task.id, (e) => {
      // Throw on the FIRST non-terminal event we see — this is the pre-fix break point.
      if (e.kind === 'iteration_started') throw new Error('subscriber boom')
    })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('done')
    expect(queries.getTask(task.id)?.status).toBe('done')
  })
})
