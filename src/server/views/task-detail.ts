import type { Task, Iteration } from '../../db/schema.js'
import { escapeHtml, timeAgo } from './task-list.js'
import { iterationsListPartial, statusPill } from './iteration.js'

/**
 * Status-specific empty-state copy for the iterations timeline. Used by both
 * the initial detail render AND the /tasks/:id/iterations SSE refresh — when
 * a task fails before iteration_started is published, the timeline must be
 * able to swap from "Queued..." to the failure copy without a full reload.
 */
export function renderIterationsEmpty(task: Task): string {
  const copy =
    task.status === 'pending' ? 'Queued. Loop will start as soon as the worker picks it up.'
    : task.status === 'failed' ? 'Loop never started — see the error above.'
    : task.status === 'cancelled' ? 'Cancelled before any iteration ran.'
    : task.status === 'needs_attention' ? 'Loop ended without recording any iteration.'
    : ''
  return `<div class="iter-empty">${copy}</div>`
}

/**
 * Render the meta-refreshable region of a task detail: header (title + meta +
 * actions) + progress strip + optional error banner. This whole block is
 * swapped on every lifecycle event (task_started, iteration_started, etc.) so
 * status pills and progress cells stay live without a full reload.
 *
 * The errorMessage block lives INSIDE this partial (not as a sibling) so it
 * appears immediately when a running task transitions to failed via SSE — a
 * previous bug had errorMessage rendered statically and the user only saw
 * the failure reason after a manual reload.
 */
export function taskMetaPartial(task: Task, iterations: Iteration[]): string {
  const ranIters = iterations.length
  const total = task.maxIterations
  // Index of the iteration that's most likely "in flight" right now: while a
  // task is running, that's the LAST iteration row (highest index). Its
  // codexStatus is null until codex completes, so without this lookup the
  // active cell would render as 'pending' (gray) — not as 'running' (blue
  // animated pulse) as the design intends.
  const activeIdx = task.status === 'running' && ranIters > 0 ? ranIters - 1 : -1
  const cells: string[] = []
  for (let i = 0; i < total; i++) {
    const it = iterations[i]
    let cellStatus: string
    if (!it) {
      cellStatus = 'empty'
    } else if (it.codexStatus != null) {
      cellStatus = it.codexStatus
    } else if (i === activeIdx) {
      // The orchestrator only writes codexStatus after codex exits; until
      // then the in-flight iteration is null. Surface that as the running
      // pulse, NOT as gray pending.
      cellStatus = 'running'
    } else {
      cellStatus = 'pending'
    }
    cells.push(`<span class="progress-strip-cell" data-status="${cellStatus}" title="Iteration ${i}: ${cellStatus}"></span>`)
  }
  const inFlight = task.status === 'running' && ranIters > 0
    ? ` <span style="color: var(--color-status-running-fg)">· iteration ${ranIters - 1} in flight</span>`
    : ''

  // Rendering messages: errorMessage is set on three terminal statuses, not
  // just `failed`. Treating every message with the failed-styled banner +
  // "Loop aborted" title makes review-needed and cancelled outcomes look
  // like crashes. Branch on status to pick the right tone:
  //   - failed             → failed icon, "Loop aborted" (the actual error)
  //   - needs_attention    → attention diamond, "Cap reached" (review needed)
  //   - cancelled          → cancelled ring, "Cancelled" (user/queue action)
  //   - other              → no banner (errorMessage is unexpected on done/etc.)
  const messageBanner = (() => {
    if (!task.errorMessage) return ''
    const variant = (() => {
      if (task.status === 'failed') {
        return { iconStatus: 'failed', title: 'Loop aborted', tone: 'failed' }
      }
      if (task.status === 'needs_attention') {
        return { iconStatus: 'needs_attention', title: 'Needs review', tone: 'attention' }
      }
      if (task.status === 'cancelled') {
        return { iconStatus: 'cancelled', title: 'Cancelled', tone: 'cancelled' }
      }
      // Defensive: render with neutral styling for any other status carrying a message.
      return { iconStatus: 'pending', title: 'Note', tone: 'pending' }
    })()
    return `<div class="error-banner" data-tone="${variant.tone}">
        <span class="status-icon" data-status="${variant.iconStatus}" aria-label="${variant.iconStatus}"></span>
        <div>
          <div class="error-banner-title">${variant.title}</div>
          <pre>${escapeHtml(task.errorMessage)}</pre>
        </div>
      </div>`
  })()

  return `<div class="detail-header">
      <div>
        <h1>${escapeHtml(task.title)}</h1>
        <div class="detail-header-meta">
          ${statusPill(task.status)}
          <span>cwd <code>${escapeHtml(task.workingDir)}</code></span>
          <!-- For pending/cancelled-before-start tasks, startedAt is null and
               we'd be misleadingly labeling "started" with the createdAt
               value. Show "filed" until startedAt actually exists. -->
          ${task.startedAt
            ? `<span>started ${timeAgo(task.startedAt)}</span>`
            : `<span>filed ${timeAgo(task.createdAt)}</span>`}
          <span>id <code>${escapeHtml(task.id)}</code></span>
        </div>
      </div>
      <div class="detail-header-actions">
        <button type="button" class="btn btn-ghost" disabled title="Not yet wired">Open .loops/</button>
      </div>
    </div>
    <div class="progress-strip">
      <div class="progress-strip-meta">
        <span><strong>${ranIters}</strong> / ${total} iterations${inFlight}</span>
        <span>cap ${total}</span>
      </div>
      <div class="progress-strip-cells">${cells.join('')}</div>
    </div>
    ${messageBanner}`
}

/**
 * Render the full task detail panel that fills #detail. Establishes the SSE
 * connection boundary and the two HTMX swap regions (`#task-meta-<id>` and
 * `#iterations-<id>`).
 *
 * snapshotEventId seeds the client-side `lastSeenId` so the suppression script
 * knows the page already reflects state up through that id. Replayed events
 * with id <= snapshot get suppressed; replayed events with id > snapshot
 * (events that fired during a disconnect gap) trigger refresh. See the inline
 * <script> block at the end for the full rationale.
 */
export function taskDetailPartial(task: Task, iterations: Iteration[], snapshotEventId: number): string {
  // Empty state inside the timeline when no iterations have run yet (queued
  // task, failed-before-start, cancelled before any iteration). Mirrors the
  // design's `.iter-empty` block. Delegates to the exported helper so the
  // /tasks/:id/iterations SSE endpoint renders the same status-specific copy.
  const iterEmpty = iterations.length === 0 ? renderIterationsEmpty(task) : ''

  return `<div hx-ext="sse" sse-connect="/api/tasks/${task.id}/events"
              data-task-id="${task.id}" data-snapshot-event-id="${snapshotEventId}">
    <div class="detail">
      <!--
        Meta region. Refreshes on every lifecycle event so status pills,
        progress cells, and the error banner stay live. errorMessage lives
        INSIDE this partial — see taskMetaPartial for why.
      -->
      <div id="task-meta-${task.id}"
           hx-get="/tasks/${task.id}/meta"
           hx-trigger="sse:task_started, sse:iteration_started, sse:iteration_finished, sse:task_finished, sse:error"
           hx-swap="innerHTML">
        ${taskMetaPartial(task, iterations)}
      </div>

      <details class="prompt-block">
        <summary>
          <svg class="chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M4 2 L8 6 L4 10" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          Original prompt
          <span style="margin-left: auto; color: var(--color-text-faint); font-family: var(--font-mono)">${task.prompt.length} chars</span>
        </summary>
        <div class="prompt-block-body">${escapeHtml(task.prompt)}</div>
      </details>

      <!--
        Iterations list refreshes on lifecycle events only (per-phase, not
        per-chunk). We deliberately do NOT subscribe to claude_chunk/codex_chunk
        even though they stream — the iteration's persisted output text is
        only updated AFTER each subprocess completes, so refreshing on chunks
        would just refetch the same stale row repeatedly. True per-token
        streaming would require parsing claude --print --output-format=stream-json
        and persisting incrementally — a v2 feature.
      -->
      <div class="iterations">
        <div class="iterations-head">
          <h2>Loop</h2>
          <span style="color: var(--color-text-faint); font-size: 11px; font-family: var(--font-mono)">Claude implements → Codex reviews</span>
        </div>
        <div id="iterations-${task.id}"
             hx-get="/tasks/${task.id}/iterations"
             hx-trigger="sse:iteration_started, sse:iteration_finished, sse:task_finished, sse:error"
             hx-swap="innerHTML">
          ${/* Also refresh on terminal events: a pending task that fails
                BEFORE the first iteration_started leaves this region with
                the "Queued..." copy until the user reselects/reloads. The
                iterations endpoint renders a status-specific empty state
                for that case (e.g. "Loop never started — see the error above"). */ ''}
          ${iterations.length === 0 ? iterEmpty : iterationsListPartial(iterations)}
        </div>
      </div>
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
