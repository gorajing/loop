export type CodexStatus = 'done' | 'issues_found'

// Match the marker only when it is the entire content of the first non-empty line
// (allowing trailing whitespace). This avoids false positives from multi-line review
// bodies that discuss "STATUS: DONE" inline while the actual decision is elsewhere.
const FIRST_LINE_RE = /^\s*STATUS:\s*(DONE|ISSUES_FOUND)\s*$/i

export function detectCodexStatus(output: string): CodexStatus {
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) continue
    const m = line.match(FIRST_LINE_RE)
    if (!m) return 'issues_found' // first non-empty line wasn't a clean marker
    return m[1]!.toUpperCase() === 'DONE' ? 'done' : 'issues_found'
  }
  return 'issues_found'
}
