import { describe, it, expect } from 'vitest'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { runLoop } from '../../src/orchestrator/loop.js'

// This test invokes the REAL claude and codex CLIs against the user's existing
// subscription auth. It will fail if the user is not logged in or if their
// subscription is rate-limited. A failure here is a real signal (something in
// the wiring is broken OR provider state is degraded), not a flaky test to ignore.
//
// Gated by RUN_REAL_CLI_E2E=1 so unattended `pnpm test` doesn't burn subscription tokens.
// Run explicitly via `pnpm test:e2e`.
//
// Test exercises the FULL loop shape, not just text I/O:
//   - Claude with --permission-mode acceptEdits actually edits a file
//   - Codex with --sandbox read-only reviews and emits the STATUS marker
//   - Artifacts land on disk for both phases
const skip = process.env.RUN_REAL_CLI_E2E !== '1'
describe.skipIf(skip)('e2e smoke (real claude + codex)', () => {
  it('runs a file-edit task to convergence with status "done"', async () => {
    const { writeFileSync, readFileSync } = await import('node:fs')
    const sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = ON')
    const db = drizzle(sqlite, { schema })
    migrate(db, { migrationsFolder: './src/db/migrations' })
    const queries = makeQueries(db)
    const bus = createBus()
    const loopsDir = mkdtempSync(join(tmpdir(), 'loop-e2e-'))
    const workdir = mkdtempSync(join(tmpdir(), 'loop-e2e-workdir-'))
    const targetFile = join(workdir, 'greeting.txt')
    writeFileSync(targetFile, 'TODO: write a friendly greeting here\n')

    const task = queries.createTask({
      title: 'edit greeting',
      prompt: `In the file ${targetFile}, replace the TODO line with the literal text "Hello, world!" (no quotes). Make exactly that change and nothing else. When done, summarize what you changed.`,
      workingDir: workdir,
      maxIterations: 3,
    })

    const result = await runLoop(task.id, { queries, bus, loopsDir })

    if (result.status !== 'done') {
      const finalTask = queries.getTask(task.id)
      throw new Error(
        `e2e smoke did not converge: status=${result.status} reason=${result.reason} ` +
        `iterations=${result.iterations} error=${finalTask?.errorMessage ?? 'none'}. ` +
        `Inspect ${loopsDir}/${task.id}/ for full prompts and outputs.`
      )
    }

    // Convergence
    expect(result.status).toBe('done')
    expect(result.reason).toBe('codex_done')
    expect(result.iterations).toBeGreaterThanOrEqual(1)

    // Iteration state
    const iters = queries.listIterations(task.id)
    expect(iters.at(-1)?.codexStatus).toBe('done')

    // Artifacts persisted (both phases of at least the final iteration)
    const lastIdx = String(iters.length - 1).padStart(2, '0')
    expect(existsSync(join(loopsDir, task.id, `${lastIdx}-claude-output.md`))).toBe(true)
    expect(existsSync(join(loopsDir, task.id, `${lastIdx}-codex-output.md`))).toBe(true)

    // The actual file was edited (the core product behavior — Claude with
    // acceptEdits permission mode can mutate files inside workingDir).
    const finalContent = readFileSync(targetFile, 'utf8')
    expect(finalContent).toContain('Hello, world!')
    expect(finalContent).not.toContain('TODO')

    // Codex did NOT mutate the workingDir (read-only sandbox enforcement).
    // We can't easily prove this directly, but if codex had broken read-only,
    // it could have, e.g., written its own file. Check no extras appeared.
    const { readdirSync } = await import('node:fs')
    const dirContents = readdirSync(workdir).sort()
    expect(dirContents).toEqual(['greeting.txt']) // only the file we created exists
  }, 15 * 60 * 1000) // 15min timeout — real CLI calls + file edits + iteration
})
