import type { Task, Iteration } from '../../db/schema.js'
import { escapeHtml } from './task-list.js'
import { iterationPartial } from './iteration.js'

export function taskDetailPartial(task: Task, iterations: Iteration[], snapshotEventId: number): string {
  // snapshotEventId is the highest event id present in the database at render time.
  // It seeds the client-side `lastSeenId` so the suppression script knows the page
  // already reflects state up through that id. Replayed events with id <= snapshot
  // (already-rendered history) get suppressed; replayed events with id > snapshot
  // (events that fired during a disconnect gap) trigger refresh.
  return `<div hx-ext="sse" sse-connect="/api/tasks/${task.id}/events"
              data-task-id="${task.id}" data-snapshot-event-id="${snapshotEventId}">
    <h3 class="text-xl mb-1">${escapeHtml(task.title)}</h3>
    <div id="task-meta-${task.id}"
         hx-get="/tasks/${task.id}/meta"
         hx-trigger="sse:task_finished, sse:iteration_finished"
         hx-swap="innerHTML">
      ${taskMetaPartial(task, iterations)}
    </div>
    ${task.errorMessage ? `<div class="bg-red-900/40 border border-red-800 rounded p-2 text-sm mb-3" id="task-error-${task.id}">${escapeHtml(task.errorMessage)}</div>` : ''}
    <details class="mb-3" open>
      <summary class="cursor-pointer text-sm text-zinc-400">Original prompt</summary>
      <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap mt-2">${escapeHtml(task.prompt)}</pre>
    </details>
    <!--
      Iterations list refreshes on lifecycle events only (per-phase, not per-chunk).
      We deliberately do NOT subscribe to claude_chunk/codex_chunk here even though they
      stream — the iteration's persisted output text is only updated AFTER each subprocess
      completes, so refreshing on chunks just refetches the same stale row repeatedly.
      True per-token streaming would require parsing claude --print --output-format=stream-json
      and persisting incrementally — a v2 feature, see Self-Review > Known Limitations.
      Replayed events are filtered out client-side so reconnecting clients don't re-trigger
      a refresh for every historical event (which would create a refresh loop).
    -->
    <div id="iterations-${task.id}"
         hx-get="/tasks/${task.id}/iterations"
         hx-trigger="sse:iteration_started, sse:iteration_finished"
         hx-swap="innerHTML">
      ${iterations.map(iterationPartial).join('')}
    </div>
    <script>
      // Suppress only ALREADY-SEEN replayed events. Naive "suppress all replayed"
      // breaks reconnect: events that fire during a disconnect come back as replayed
      // and a blanket suppress would leave the UI stale.
      //
      // lastSeenId is seeded from data-snapshot-event-id so initial replays of the
      // page's already-rendered history don't trigger redundant refreshes. Replays
      // with id > snapshot (gap during disconnect) and live events both go through.
      (function() {
        const root = document.currentScript.parentElement;
        let lastSeenId = Number(root.dataset.snapshotEventId || 0);
        ['sse:iteration_started','sse:iteration_finished','sse:task_finished'].forEach(evtName => {
          root.addEventListener(evtName, (e) => {
            try {
              const data = JSON.parse(e.detail.data || '{}');
              const id = typeof data.id === 'number' ? data.id : Number.MAX_SAFE_INTEGER;
              if (data.replayed === true && id <= lastSeenId) {
                e.stopImmediatePropagation();
                return;
              }
              if (id > lastSeenId) lastSeenId = id;
            } catch {}
          }, true);
        });
      })();
    </script>
  </div>`
}

export function taskMetaPartial(task: Task, iterations: Iteration[]): string {
  return `<div class="text-xs text-zinc-500 mb-1">Status: <span class="font-bold">${task.status}</span> · ${iterations.length}/${task.maxIterations} iterations · cwd: ${escapeHtml(task.workingDir)}</div>`
}
