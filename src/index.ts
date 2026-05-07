import { serve } from '@hono/node-server'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { db } from './db/client.js'
import { makeQueries } from './db/queries.js'
import { acquireDbLock } from './db/lock.js'
import { createBus } from './events/bus.js'
import { createApp } from './server/app.js'
import { createQueue } from './worker/queue.js'
import { runLoop } from './orchestrator/loop.js'
import { config } from './config.js'
import { computeDefaultBrowseRoots } from './projects/browse-roots.js'

const queries = makeQueries(db)
const bus = createBus()
const queue = createQueue({ capacity: config.maxQueueDepth })

mkdirSync(config.loopsDir, { recursive: true })

// submitTask is sync (queue reservation is sync; the loop itself is async-fire-and-forget).
// Throws QueueFullError if at capacity — caller (the route, or startup recovery) handles it.
const submitTask = (id: string): void => {
  queue.submit(() => runLoop(id, { queries, bus, loopsDir: config.loopsDir }))
}

// Resolve browse roots:
//   - If LOOP_BROWSE_ROOTS was set, canonicalize each entry via realpath and
//     drop any that don't resolve to an existing directory (a typo'd path
//     would otherwise be silently dead config).
//   - If unset, compute the defaults (~/Code, ~/Documents, /tmp, plus parent
//     dirs of recent projects) which are already realpath'd internally.
//   - Sort by length descending so the per-request prefix-match picks the most
//     specific containing root first when roots overlap.
const browseRoots: string[] = config.browseRoots.length > 0
  ? canonicalizeBrowseRoots(config.browseRoots)
  : computeDefaultBrowseRoots()

const app = createApp({
  queries, bus, loopsDir: config.loopsDir, submitTask, browseRoots,
})

// Bind to 127.0.0.1 explicitly. Default 0.0.0.0 would expose this unauthenticated
// service on the LAN, which is unsafe given it can spawn arbitrary subprocesses.
//
// Single-instance ownership is enforced by TWO complementary tokens:
//
//   1. The listen port. EADDRINUSE prevents two instances on the same port from
//      both running the listen callback. Without this, a doomed second process
//      would still corrupt the live instance's task state before bailing.
//
//   2. A per-DB lock file at <LOOP_DB_PATH>-lock. PORT is configurable via env,
//      so two instances against the same DB on different ports BOTH bind their
//      ports successfully — the port alone is not a reliable DB ownership token.
//      The lock file makes the DB the source of truth: only one process at a
//      time may run startup recovery (or operate at all) against a given DB.
//
// We acquire the DB lock INSIDE the listen callback (after the port bind succeeds)
// so a port-bind failure short-circuits before we touch the lock at all, and a
// lock-acquisition failure short-circuits before we touch any task state.
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, (info) => {
  const lockResult = acquireDbLock(config.dbPath)
  if (!lockResult.ok) {
    if (lockResult.reason === 'held' || lockResult.reason === 'permission_denied') {
      console.error(
        `Refusing to start: DB at ${config.dbPath} is locked by PID ${lockResult.heldByPid} ` +
        `(${lockResult.reason}). Stop that process before starting another instance.`
      )
    } else if (lockResult.reason === 'stale') {
      console.error(
        `Refusing to start: lock file ${lockResult.lockPath} records PID ${lockResult.staleByPid}, ` +
        `which is not running (the previous instance crashed without releasing the lock). ` +
        `Remove the lock file manually to recover: rm ${shellQuote(lockResult.lockPath)}`
      )
    } else if (lockResult.reason === 'corrupt') {
      console.error(
        `Refusing to start: lock file ${lockResult.lockPath} has unreadable content. ` +
        `Investigate before removing; if no other dashboard is running, remove the file.`
      )
    } else {
      console.error(`Refusing to start: failed to acquire DB lock:`, lockResult.cause)
    }
    process.exit(1)
  }
  runStartupRecovery()
  console.log(`Loop dashboard listening at http://127.0.0.1:${info.port}`)
})

/**
 * Shell-quote a string for safe inclusion in a copy-pasteable command line.
 * Wraps in single quotes and escapes any embedded single quotes via the
 * standard '"'"'-style sequence. Used in error messages that suggest a
 * recovery command — without quoting, paths with spaces or shell
 * metacharacters would produce broken instructions.
 */
function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`
}

/**
 * Apply realpath + isDirectory filter to user-provided browse roots from
 * LOOP_BROWSE_ROOTS, dedupe, and sort by length descending. Roots that don't
 * resolve to an existing directory are dropped with a console warning rather
 * than crashing startup — operators frequently set this env var on multiple
 * machines with subtle path differences and a noisy startup log is friendlier
 * than a refuse-to-start.
 */
function canonicalizeBrowseRoots(roots: string[]): string[] {
  const canonical = new Set<string>()
  for (const root of roots) {
    let real: string
    try {
      real = realpathSync.native(root)
    } catch {
      console.warn(`LOOP_BROWSE_ROOTS: dropping ${root} (not found)`)
      continue
    }
    try {
      const stat = statSync(real)
      if (!stat.isDirectory()) {
        console.warn(`LOOP_BROWSE_ROOTS: dropping ${root} (not a directory)`)
        continue
      }
    } catch {
      console.warn(`LOOP_BROWSE_ROOTS: dropping ${root} (stat failed)`)
      continue
    }
    canonical.add(real)
  }
  return Array.from(canonical).sort((a, b) => b.length - a.length)
}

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
