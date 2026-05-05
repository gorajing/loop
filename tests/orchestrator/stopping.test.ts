import { describe, it, expect } from 'vitest'
import { detectCodexStatus } from '../../src/orchestrator/stopping.js'

describe('detectCodexStatus', () => {
  it('returns done when STATUS: DONE is the first non-empty line', () => {
    expect(detectCodexStatus('STATUS: DONE\nLooks good.')).toBe('done')
  })

  it('returns issues_found when STATUS: ISSUES_FOUND is the first non-empty line', () => {
    expect(detectCodexStatus('STATUS: ISSUES_FOUND\nBug at line 5')).toBe('issues_found')
  })

  it('is case insensitive on the marker', () => {
    expect(detectCodexStatus('status: done\nfine')).toBe('done')
  })

  it('falls back to issues_found if no marker (conservative)', () => {
    expect(detectCodexStatus('I think there might be a problem.')).toBe('issues_found')
  })

  it('falls back to issues_found on empty output', () => {
    expect(detectCodexStatus('')).toBe('issues_found')
  })

  it('skips leading blank lines and whitespace', () => {
    expect(detectCodexStatus('  \n\n  STATUS: DONE\nfine')).toBe('done')
  })

  it('does NOT match if first non-empty line is preamble even with marker mentioned later', () => {
    // This is the bug codex caught on pass 1 — multi-line responses discussing the marker.
    expect(detectCodexStatus('Reviewing the work.\nSTATUS: DONE\nmore words')).toBe('issues_found')
  })

  it('does NOT match marker mid-text on the first non-empty line', () => {
    expect(detectCodexStatus('I evaluated whether STATUS: DONE applies but it does not.')).toBe('issues_found')
  })

  it('matches even with trailing punctuation/whitespace on the marker line', () => {
    expect(detectCodexStatus('STATUS: DONE  \nfine')).toBe('done')
  })
})
