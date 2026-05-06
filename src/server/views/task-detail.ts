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
    <!--
      The error block is included INSIDE the meta partial (not as a sibling) so it
      appears immediately when a running task transitions to failed via an SSE event.
      A previous version rendered errorMessage as a static sibling and the user only
      saw the failure reason after a manual reload — meta refreshed status to 'failed'
      but the error text stayed blank. Now the meta partial owns both.
    -->
    <div id="task-meta-${task.id}"
         hx-get="/tasks/${task.id}/meta"
         hx-trigger="sse:task_started, sse:iteration_started, sse:iteration_finished, sse:task_finished, sse:error"
         hx-swap="innerHTML">
      ${taskMetaPartial(task, iterations)}
    </div>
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
        // Pending advances are coalesced via queueMicrotask so sibling dispatches
        // of the SAME SSE message see the same lastSeenId. htmx-ext-sse dispatches
        // each SSE message synchronously to every registered hx-trigger consumer
        // (e.g. our meta div AND iterations div both listen for sse:iteration_*).
        // If we advanced lastSeenId in the first dispatch, the SECOND dispatch's
        // suppression check would see id <= lastSeenId and stop the propagation —
        // leaving one of the targets stale for replayed events that fire during
        // a reconnect gap. Deferring the advance until the microtask runs (after
        // every sibling dispatch in this tick has fired) avoids the cross-target
        // suppression race.
        const pendingMaxId = { v: -1 };
        const advanceIfHigher = (id) => {
          if (id > pendingMaxId.v) pendingMaxId.v = id;
          if (pendingMaxId.v > lastSeenId && pendingMaxId.scheduled !== true) {
            pendingMaxId.scheduled = true;
            queueMicrotask(() => {
              if (pendingMaxId.v > lastSeenId) lastSeenId = pendingMaxId.v;
              pendingMaxId.v = -1;
              pendingMaxId.scheduled = false;
            });
          }
        };
        // Include every event kind we drive HTMX refreshes from. Missing one means
        // a replayed copy of that event re-fires a redundant /tasks/:id/* refetch
        // every time the stream reconnects.
        //
        // 'sse:error' is doubly tricky: the htmx-ext-sse extension also dispatches
        // an 'error' event for EventSource connection-level errors (disconnect /
        // reconnect / network blip). Those events have NO JSON payload, so
        // data.id is undefined. We MUST NOT advance lastSeenId based on that —
        // a previous version fell back to MAX_SAFE_INTEGER and poisoned the
        // dedup so every subsequent replay was incorrectly suppressed.
        ['sse:task_started','sse:iteration_started','sse:iteration_finished','sse:task_finished','sse:error'].forEach(evtName => {
          root.addEventListener(evtName, (e) => {
            try {
              const data = JSON.parse(e.detail && e.detail.data ? e.detail.data : '{}');
              const id = typeof data.id === 'number' && Number.isFinite(data.id) ? data.id : null;
              if (id === null) {
                // EventSource connection error (no SSE wire-shape payload). Don't
                // trigger an HTMX refresh and don't touch lastSeenId.
                e.stopImmediatePropagation();
                return;
              }
              if (data.replayed === true && id <= lastSeenId) {
                e.stopImmediatePropagation();
                return;
              }
              advanceIfHigher(id);
            } catch {
              // Defensive: any parse failure → suppress to avoid driving HTMX
              // off bogus state.
              e.stopImmediatePropagation();
            }
          }, true);
        });
      })();
    </script>
  </div>`
}

export function taskMetaPartial(task: Task, iterations: Iteration[]): string {
  // errorMessage is rendered inside this partial so it surfaces live the moment a task
  // transitions to failed via SSE. The detail view's hx-trigger refreshes this fragment
  // on iteration_finished / task_finished / error, so any of those will paint the error
  // immediately without requiring the user to re-select the task.
  const errorBlock = task.errorMessage
    ? `<div class="bg-red-900/40 border border-red-800 rounded p-2 text-sm mb-2 mt-1" id="task-error-${task.id}">${escapeHtml(task.errorMessage)}</div>`
    : ''
  return `<div class="text-xs text-zinc-500 mb-1">Status: <span class="font-bold">${task.status}</span> · ${iterations.length}/${task.maxIterations} iterations · cwd: ${escapeHtml(task.workingDir)}</div>${errorBlock}`
}
