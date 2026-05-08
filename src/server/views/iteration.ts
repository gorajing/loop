import type { Iteration } from '../../db/schema.js'
import { escapeHtml, timeAgo } from './task-list.js'

type StatusKey = 'pending' | 'running' | 'done' | 'needs_attention' | 'failed' | 'cancelled' | 'issues_found'

const STATUS_LABEL: Record<StatusKey, string> = {
  pending: 'Queued',
  running: 'Running',
  done: 'Converged',
  needs_attention: 'Needs review',
  failed: 'Failed',
  cancelled: 'Cancelled',
  issues_found: 'Flagged',
}

/**
 * StatusPill — coloured rounded label with leading status-icon. The icon for
 * `issues_found` reuses the diamond from `needs_attention` (matches design).
 */
export function statusPill(status: string, count?: number): string {
  const key = (STATUS_LABEL[status as StatusKey] ? status : 'pending') as StatusKey
  // For issues_found, swap the icon to the diamond used by needs_attention
  // (the pill itself stays attention-coloured because issues_found has no
  // dedicated palette in the design tokens).
  const iconStatus = key === 'issues_found' ? 'needs_attention' : key
  const label = STATUS_LABEL[key]
  const countSuffix = count != null ? ` <span style="opacity:0.7">· ${count}</span>` : ''
  return `<span class="status-pill" data-status="${key}"><span class="status-icon" data-status="${iconStatus}" aria-label="${key}"></span>${label}${countSuffix}</span>`
}

type Role = 'claude' | 'codex'

/**
 * Render one role pane (Claude OR Codex).
 *
 * `defaultExpanded` controls the *initial* visual state of the long-output
 * collapse: when true, the body is fully expanded; when false, the body is
 * masked and shows an Expand button. The collapse toggle is inline JS that
 * flips the `is-collapsed` class — kept tiny to avoid HTMX round-trips.
 */
function rolePane(role: Role, output: string | null | undefined, status: StatusKey, defaultExpanded: boolean, phaseStarted: boolean): string {
  // Three pane states, derived from output presence + iteration status +
  // whether this role's phase has actually started:
  //
  //   QUEUED    — phaseStarted is false. The orchestrator hasn't built this
  //               role's prompt yet, so it can't be running. Most common case:
  //               codex pane during the claude phase (codexInput is null).
  //               Render an empty pane with a "queued" verb — NOT a shimmer,
  //               NOT a "reviewing" verb that would imply codex is doing work.
  //
  //   RUNNING   — phaseStarted is true, output is null/undefined, AND the
  //               iteration is non-terminal. Shimmer + gerund verb.
  //
  //   COMPLETE  — output is a string (incl. ''), OR the iteration reached a
  //               terminal status with no output. Render the body (possibly
  //               empty) with a past-tense verb.
  //
  // Earlier versions conflated these and produced misleading UI: a `!output`
  // check showed empty stdout as still running; a `output === null` check
  // showed terminal-failed iterations as still running; ignoring phaseStarted
  // showed codex as "reviewing" before claude had finished.
  const NON_TERMINAL: ReadonlyArray<StatusKey> = ['pending', 'running']
  const noOutputYet = output === null || output === undefined
  const isQueued = !phaseStarted && noOutputYet && NON_TERMINAL.includes(status)
  const isRunning = !isQueued && noOutputYet && NON_TERMINAL.includes(status) && phaseStarted
  const longBody = (output?.length ?? 0) > 280
  // is-collapsed is added when long content is *not* expanded; the Expand
  // toggle below removes/adds the class.
  const showCollapse = longBody && !defaultExpanded
  const verb = role === 'claude'
    ? (isQueued ? 'queued' : isRunning ? 'implementing' : 'wrote')
    : (isQueued ? 'queued' : isRunning ? 'reviewing' : 'reviewed')
  const meta = role === 'claude'
    ? (isQueued ? 'waiting' : isRunning ? 'streaming' : `${(output ?? '').split('\n').length}L`)
    : (isQueued ? 'queued'
        // isRunning beats `status` here. During the normal codex phase,
        // codexInput is set, codexOutput is null, codexStatus is null, so
        // `status` evaluates to `pending` — but the pane is genuinely in
        // flight (shimmer + 'reviewing' verb above). The earlier check on
        // `status === 'running'` only matched a status that the orchestrator
        // never actually sets per-iteration, so the meta would fall through
        // to 'queued' contradicting the running shimmer.
        : isRunning ? 'reading'
        : status === 'issues_found' ? 'flagged'
        : status === 'done' ? 'approved'
        : status === 'failed' ? 'errored'
        : 'queued')
  const badge = role === 'claude' ? 'C' : 'X'
  const name = role === 'claude' ? 'Claude' : 'Codex'

  // Body: shimmer for in-flight panes; otherwise the pre-formatted output (or
  // an empty pane for terminal-with-no-output cases — a deliberate visual
  // signal that this role didn't produce anything before the iteration ended).
  const bodyContent = isRunning
    ? `<div class="shimmer"></div>`
    : escapeHtml(output ?? '')

  // Foot: shown only for genuinely long bodies. Toggle is in pure inline JS
  // (no HTMX) — the role-body is the previous element sibling.
  const lineCount = (output ?? '').split('\n').length
  const foot = longBody
    ? `<div class="role-foot">
        <button type="button" onclick="(function(b){var p=b.parentElement.previousElementSibling;var on=p.classList.toggle('is-collapsed');b.textContent=on?'Expand full output':'Collapse';})(this)">${defaultExpanded ? 'Collapse' : 'Expand full output'}</button>
        <span>${lineCount} lines</span>
      </div>`
    : ''

  return `<div class="role" data-role="${role}">
    <div class="role-head">
      <span class="role-badge">${badge}</span>
      <span class="role-title"><span class="name">${name}</span><span class="verb">· ${verb}</span></span>
      <span class="role-meta">${escapeHtml(meta)}</span>
    </div>
    <div class="role-body${showCollapse ? ' is-collapsed' : ''}">${bodyContent}</div>
    ${foot}
  </div>`
}

/**
 * Render an iteration card. `isFirst` controls default-expanded state on long
 * output panes — the most-recent iteration (top of the timeline in the design,
 * which is the LAST array element in our index-ordered iterations[]) ships
 * expanded.
 *
 * `layout` is hard-coded to 'stacked' in the home view; the side-by-side
 * variant exists in the design tokens (`.iter-pair[data-layout="split"]`)
 * but isn't wired through the UI yet.
 */
export function iterationCard(iter: Iteration, isFirst: boolean, layout: 'stacked' | 'split' = 'stacked'): string {
  const status = (iter.codexStatus ?? 'pending') as StatusKey
  // Meta line under the iteration label: prefer "finished N ago" if we have
  // it, otherwise fall back to "started N ago".
  const metaText = iter.finishedAt
    ? timeAgo(iter.finishedAt)
    : iter.startedAt
      ? `started ${timeAgo(iter.startedAt)}`
      : ''

  return `<div class="iter" data-status="${status}">
    <div class="iter-rail">
      <div class="num">${iter.index}</div>
      <div class="line"></div>
    </div>
    <div class="iter-body">
      <div class="iter-body-head">
        <span class="label">Iteration ${iter.index}</span>
        ${statusPill(status)}
        <span class="meta">${escapeHtml(metaText)}</span>
      </div>
      <div class="iter-pair" data-layout="${layout}">
        ${/* Claude phase is started as soon as the iteration row exists —
              we always build the prompt first. claudeInput is non-null on
              every iteration row by construction. */ ''}
        ${rolePane('claude', iter.claudeOutput, status, isFirst, iter.claudeInput != null)}
        ${/* Codex phase is started only after Claude returns and we've built
              the codex prompt. Until then codexInput is null, and the codex
              pane should render as queued (not as a "reviewing" shimmer). */ ''}
        ${rolePane('codex', iter.codexOutput, status, isFirst, iter.codexInput != null)}
      </div>
    </div>
  </div>`
}

/**
 * Convenience wrapper used by the SSE-refresh endpoint that returns ALL
 * iterations as a single string. Marks the LAST iteration (most-recently
 * started) as the first-render expansion target.
 */
export function iterationsListPartial(iters: Iteration[]): string {
  return iters.map((it, idx) => iterationCard(it, idx === iters.length - 1)).join('')
}

// Backwards-compat for callers that still import { iterationPartial }. Treats
// the iteration as a non-first card (collapsed) — used by /tasks/:id/iterations
// SSE refresh which renders the whole list at once via iterationsListPartial.
export function iterationPartial(iter: Iteration): string {
  return iterationCard(iter, false)
}
