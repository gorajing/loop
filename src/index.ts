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

// --- Startup recovery ---
// Tasks in 'running' state had their subprocess killed by the previous process death.
// We can't safely resume mid-loop, so mark them failed.
// Tasks in 'pending' state were filed but never picked up by the queue; resubmit them.
// If there are more pending than the queue capacity, recover up to the cap and mark
// the rest cancelled with a clear reason — they're still in the DB for the user to
// re-submit manually, but we won't silently burn the queue with a stale backlog.
//
// Recovery transitions also persist a task_finished event in the DB so the SSE
// replay-on-reconnect path surfaces them. Without this, a dashboard left open
// across a restart would replay the OLD events (which end mid-loop, no terminal
// event) and the detail pane would stay stuck on 'running' until manual reload.
// Direct queries.appendEvent here (rather than via the bus) is correct because
// the server hasn't started yet — there are no live subscribers to notify.
function recordRecoveryEvent(taskId: string, status: 'failed' | 'cancelled', reason: string) {
  queries.appendEvent({
    taskId,
    kind: 'task_finished',
    ts: Date.now(),
    payload: JSON.stringify({ status, reason }),
  })
}
for (const task of queries.listTasks()) {
  if (task.status === 'running') {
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

const app = createApp({
  queries, bus, loopsDir: config.loopsDir, submitTask,
})

// Bind to 127.0.0.1 explicitly. Default 0.0.0.0 would expose this unauthenticated
// service on the LAN, which is unsafe given it can spawn arbitrary subprocesses.
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, (info) => {
  console.log(`Loop dashboard listening at http://127.0.0.1:${info.port}`)
})
