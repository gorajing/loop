import type { Task } from '../../db/schema.js'

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Human-readable "time ago" string for an ms-since-epoch timestamp.
 * Returns '' when ms is null/undefined/0 so callers can branch on the falsy
 * value without a separate guard.
 */
export function timeAgo(ms: number | null | undefined): string {
  if (!ms) return ''
  const diff = Math.max(0, Date.now() - ms)
  const s = Math.floor(diff / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/**
 * Render a single task row. Selection state is opportunistically read from the
 * caller-provided `selectedId` — empty by default since the home page renders
 * the list before any selection is made (selection is a client-side concern).
 */
function taskRow(task: Task, ranIters: number, selectedId: string | null): string {
  const total = task.maxIterations
  const pct = total > 0 ? Math.min(100, (ranIters / total) * 100) : 0
  const selected = selectedId === task.id ? 'true' : 'false'
  // Selection is toggled client-side via inline JS; the list itself is server-
  // rendered without knowledge of which task is open, so all rows start as
  // data-selected="false" except a possible initial server-side selection.
  return `<div class="task-row" data-task-id="${escapeHtml(task.id)}" data-selected="${selected}" data-status="${task.status}"
      hx-get="/tasks/${task.id}" hx-target="#detail" hx-swap="innerHTML"
      onclick="window.selectTaskRow && window.selectTaskRow(this)">
    <div class="task-row-icon">
      <span class="status-icon" data-status="${task.status}" aria-label="${task.status}"></span>
    </div>
    <div class="task-row-body">
      <div class="task-row-title">${escapeHtml(task.title)}</div>
      <div class="task-row-meta">
        <span>${timeAgo(task.startedAt ?? task.createdAt)}</span>
        <span style="opacity: 0.5">·</span>
        <span class="task-row-progress">
          <span class="task-row-progress-track"><span class="task-row-progress-fill" style="width:${pct}%"></span></span>
          ${ranIters}/${total}
        </span>
      </div>
    </div>
  </div>`
}

/**
 * Render the inner content of #tasks. Outer #tasks element keeps its hx-get
 * polling intact; this fn only emits the list rows (or an empty-state div).
 *
 * `iterCounts` maps taskId → iteration count so we don't have to round-trip
 * to the DB for each row.
 *
 * `selectedId` is only honored when the partial is rendered server-side with a
 * known selection (currently always null — the home page render). After the
 * page loads, click handlers in ui.ts toggle data-selected client-side.
 */
export function taskListPartial(
  tasks: Task[],
  iterCounts: Record<string, number> = {},
  selectedId: string | null = null,
): string {
  if (tasks.length === 0) {
    return `<div class="tasklist-empty">No tasks yet.</div>`
  }
  return tasks.map(t => taskRow(t, iterCounts[t.id] ?? 0, selectedId)).join('')
}
