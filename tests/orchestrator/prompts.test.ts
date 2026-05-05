import { describe, it, expect } from 'vitest'
import { buildClaudePrompt, buildClaudeArgs } from '../../src/orchestrator/claude.js'
import { buildCodexPrompt, buildCodexArgs } from '../../src/orchestrator/codex.js'

describe('claude prompt', () => {
  it('first iteration uses just the task', () => {
    const p = buildClaudePrompt({ task: 'implement X', priorIterations: [] })
    expect(p).toContain('implement X')
    expect(p).not.toContain('previous review')
  })

  it('subsequent iteration includes prior codex review', () => {
    const p = buildClaudePrompt({
      task: 'implement X',
      priorIterations: [{ claudeOutput: 'wrote x.ts', codexOutput: 'STATUS: ISSUES_FOUND\nbug in line 3' }],
    })
    expect(p).toContain('previous review')
    expect(p).toContain('bug in line 3')
  })

  it('claude args use --print (non-interactive)', () => {
    const args = buildClaudeArgs()
    expect(args).toContain('--print')
  })
})

describe('codex prompt', () => {
  it('asks for STATUS marker on first non-empty line', () => {
    const p = buildCodexPrompt({ task: 'do x', claudeOutput: 'wrote x.ts', priorIterations: [] })
    expect(p).toMatch(/first non-empty line[\s\S]*STATUS: DONE[\s\S]*STATUS: ISSUES_FOUND/i)
    expect(p).toContain('wrote x.ts')
    expect(p).toContain('do x')
  })

  it('includes prior review history when present', () => {
    const p = buildCodexPrompt({
      task: 'do x',
      claudeOutput: 'revised x.ts',
      priorIterations: [{ claudeOutput: 'first attempt', codexOutput: 'STATUS: ISSUES_FOUND\nmissing edge case' }],
    })
    expect(p).toContain('missing edge case')
    expect(p).toContain('first attempt')
  })

  it('codex args invoke exec with deterministic + read-only flags, NOT -p', () => {
    const args = buildCodexArgs()
    // Subcommand present (exec is the non-interactive entry point).
    expect(args).toContain('exec')
    // Read-only sandbox keeps reviewer from mutating the worktree.
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']))
    // Determinism: ignore user/project config so review behavior doesn't drift between machines.
    expect(args).toContain('--ephemeral')
    expect(args).toContain('--ignore-user-config')
    expect(args).toContain('--ignore-rules')
    // Allow running outside git repos (e.g. tmp dir for tests).
    expect(args).toContain('--skip-git-repo-check')
    // Plain output for parsing.
    expect(args).toEqual(expect.arrayContaining(['--color', 'never']))
    // The wrong flag — `-p` would be --profile in codex, not print.
    expect(args).not.toContain('-p')
  })
})
