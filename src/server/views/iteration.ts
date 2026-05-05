import type { Iteration } from '../../db/schema.js'
import { escapeHtml } from './task-list.js'

const STATUS_COLOR: Record<NonNullable<Iteration['codexStatus']>, string> = {
  pending: 'bg-zinc-700',
  running: 'bg-blue-600',
  done: 'bg-emerald-600',
  issues_found: 'bg-amber-600',
  failed: 'bg-red-600',
}

export function iterationPartial(iter: Iteration): string {
  const status = iter.codexStatus ?? 'pending'
  return `<details class="border border-zinc-800 rounded mb-2" id="iter-${iter.id}">
    <summary class="px-3 py-2 cursor-pointer flex items-center justify-between">
      <span>Iteration ${iter.index}</span>
      <span class="text-xs px-2 py-1 rounded ${STATUS_COLOR[status]}">${status}</span>
    </summary>
    <div class="p-3 space-y-3 border-t border-zinc-800">
      <div>
        <div class="text-xs uppercase text-zinc-400 mb-1">Claude</div>
        <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap">${escapeHtml(iter.claudeOutput ?? '(running...)')}</pre>
      </div>
      <div>
        <div class="text-xs uppercase text-zinc-400 mb-1">Codex review</div>
        <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap">${escapeHtml(iter.codexOutput ?? '(waiting...)')}</pre>
      </div>
    </div>
  </details>`
}
