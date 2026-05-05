import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeIterationArtifacts, readIterationArtifacts } from '../../src/orchestrator/artifacts.js'

describe('artifacts', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loops-test-'))
  })

  it('writes claude and codex files for an iteration', () => {
    writeIterationArtifacts({
      loopsDir: dir,
      taskId: 'task-1',
      index: 0,
      claudeInput: 'go',
      claudeOutput: 'done',
      codexInput: 'review',
      codexOutput: 'STATUS: DONE',
    })
    const taskDir = join(dir, 'task-1')
    expect(existsSync(join(taskDir, '00-claude-input.md'))).toBe(true)
    expect(readFileSync(join(taskDir, '00-claude-output.md'), 'utf8')).toBe('done')
    expect(readFileSync(join(taskDir, '00-codex-output.md'), 'utf8')).toBe('STATUS: DONE')
  })

  it('readIterationArtifacts returns null for missing iteration', () => {
    const r = readIterationArtifacts({ loopsDir: dir, taskId: 'nope', index: 0 })
    expect(r).toBeNull()
  })

  it('zero-pads iteration index up to two digits', () => {
    writeIterationArtifacts({
      loopsDir: dir, taskId: 't', index: 7,
      claudeInput: 'a', claudeOutput: 'b', codexInput: 'c', codexOutput: 'd',
    })
    expect(existsSync(join(dir, 't', '07-claude-input.md'))).toBe(true)
  })
})
