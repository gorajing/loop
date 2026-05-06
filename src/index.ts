import { serve } from '@hono/node-server'
import { mkdirSync } from 'node:fs'
import { db } from './db/client.js'
import { makeQueries } from './db/queries.js'
import { createBus } from './events/bus.js'
import { createApp } from './server/app.js'
import { createQueue } from './worker/queue.js'
import { runLoop } from './orchestrator/loop.js'
import { config } from './config.js'

const queries = makeQueries(db)
const bus = createBus()
const queue = createQueue({ capacity: config.maxQueueDepth })

mkdirSync(config.loopsDir, { recursive: true })

// submitTask is sync (queue reservation is sync; the loop itself is async-fire-and-forget).
// Throws QueueFullError if at capacity — caller (the route, or startup recovery) handles it.
const submitTask = (id: string): void => {
  queue.submit(() => runLoop(id, { queries, bus, loopsDir: config.loopsDir }))
}

const app = createApp({
  queries, bus, loopsDir: config.loopsDir, submitTask,
})

// Bind to 127.0.0.1 explicitly. Default 0.0.0.0 would expose this unauthenticated
// service on the LAN, which is unsafe given it can spawn arbitrary subprocesses.
//
// CRITICAL: startup recovery runs INSIDE the listen callback, NOT before serve().
// The listen-port bind is our single-instance ownership token: if another dashboard
// is already running against the same DB, our serve() will fail with EADDRINUSE
// and the callback never fires — recovery is skipped, the running instance's task
// state is left untouched. If we ran recovery before binding, a doomed second
// process would still mark the live instance's 'running' task as failed and append
// terminal events, corrupting the active task before bailing on EADDRINUSE.
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, (info) => {
  // We now own the port — safe to mutate DB state on behalf of the previous instance.
  runStartupRecovery()
  console.log(`Loop dashboard listening at http://127.0.0.1:${info.port}`)
})

// --- Startup recovery ---
// Tasks in 'running' state had their subprocess killed by the previous process death.
// We can't safely resume mid-loop, so mark them failed.
// Tasks in 'pending' state were filed but never picked up by the queue; resubmit them.
// If there are more pending than the queue capacity, recover up to the cap and mark
// the rest cancelled with a clear reason — they're still in the DB for the user to
// re-submit manually, but we won't silently burn the queue with a stale backlog.
//
// Recovery transitions also persist task_finished + iteration_finished events in
// the DB so the SSE replay-on-reconnect path surfaces them. Without this, a
// dashboard left open across a restart would replay the OLD events (which end
// mid-loop, no terminal event) and the detail pane would stay stuck on 'running'
// with the in-flight iteration showing 'pending' until manual reload.
// Direct queries.appendEvent here (rather than via the bus) is correct because
// no SSE clients are subscribed yet at the moment recovery runs.
function recordRecoveryEvent(taskId: string, status: 'failed' | 'cancelled', reason: string) {
  queries.appendEvent({
    taskId,
    kind: 'task_finished',
    ts: Date.now(),
    payload: JSON.stringify({ status, reason }),
  })
}

function runStartupRecovery() {
  for (const task of queries.listTasks()) {
    if (task.status === 'running') {
      // Two crash windows produce stale iteration UI without recovery events:
      //
      //   1. process died with codexStatus == null (truly mid-flight):
      //      - DB row needs codexStatus='failed', finishedAt set
      //      - No iteration_finished event persisted
      //
      //   2. process died AFTER updateIteration (codexStatus set) but BEFORE the
      //      publish of iteration_finished — task status still 'running' because
      //      runLoop never reached its terminal block:
      //      - DB row is internally consistent
      //      - But no iteration_finished event in history
      //
      // Distinguishing these two cases at recovery time requires a "has event"
      // query. Cheaper: emit iteration_finished for EVERY iteration in the
      // recovered task. If the event was already there (case 2 didn't happen),
      // the duplicate is harmless — the SSE replay-suppression script dedupes
      // by monotonic event id, so an already-shown iteration just re-fetches
      // /tasks/:id/iterations once with the same data. Idempotent.
      for (const iter of queries.listIterations(task.id)) {
        const ts = Date.now()
        const wasUnfinished = iter.codexStatus == null
        if (wasUnfinished) {
          queries.updateIteration(iter.id, { codexStatus: 'failed', finishedAt: ts })
        }
        queries.appendEvent({
          taskId: task.id,
          iterationId: iter.id,
          kind: 'iteration_finished',
          ts,
          payload: JSON.stringify({
            status: wasUnfinished ? 'failed' : (iter.codexStatus ?? 'failed'),
            reason: wasUnfinished ? 'process_restart' : 'recovery_replay',
          }),
        })
      }
      queries.markTaskFinished(task.id, 'failed', 'Process restarted while task was running.')
      recordRecoveryEvent(task.id, 'failed', 'process_restart')
    }
  }
  const pending = queries.listPendingTaskIds()
  for (const id of pending) {
    try {
      submitTask(id)
      console.log(`Recovered pending task ${id} after restart`)
    } catch (e) {
      if (e && typeof e === 'object' && 'code' in e && (e as { code: unknown }).code === 'queue_full') {
        queries.markTaskFinished(id, 'cancelled', 'Recovery skipped: queue cap reached during startup. Resubmit manually.')
        recordRecoveryEvent(id, 'cancelled', 'queue_full_at_recovery')
        console.warn(`Skipped recovery of task ${id}: queue cap reached.`)
      } else {
        throw e
      }
    }
  }

  // Backfill missing terminal events. Narrow but real crash window: previous process
  // called markTaskFinished('done' | 'needs_attention' | 'failed' | 'cancelled') and
  // died BEFORE publishing the matching task_finished event. The DB status is
  // terminal so the running-recovery loop above skips it, but a dashboard left open
  // across the restart would reconnect and replay only the OLD events (no terminal
  // event in history), so the meta partial never refreshes off 'running' until the
  // user manually reloads. Append a task_finished event for any terminal task whose
  // last event is not already task_finished.
  const TERMINAL_STATUSES = new Set(['done', 'needs_attention', 'failed', 'cancelled'])
  for (const task of queries.listTasks()) {
    if (!TERMINAL_STATUSES.has(task.status)) continue
    const events = queries.listEvents(task.id)
    const last = events.at(-1)
    if (last?.kind === 'task_finished') continue
    queries.appendEvent({
      taskId: task.id,
      kind: 'task_finished',
      ts: Date.now(),
      payload: JSON.stringify({ status: task.status, reason: 'recovery_backfill' }),
    })
  }
}
