import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Queries } from '../../db/queries.js'
import type { Bus } from '../../events/bus.js'
import type { BusEvent } from '../../types.js'

// Canonical SSE wire shape for both replay and live: { id, payload, ts, replayed }
// `id` is the DB autoincrement event id, monotonically increasing. The client uses
// it to dedupe (drop any live event whose id <= max id seen in replay).
// `replayed: true` lets the client suppress side-effects (e.g. don't re-fire trigger
// handlers on history) — see Task 5.2 for why this matters.
function parsePayload(raw: string | null): unknown {
  if (raw === null) return undefined
  try { return JSON.parse(raw) } catch { return raw }
}

export function eventsRoutes(deps: { queries: Queries; bus: Bus }) {
  const app = new Hono()

  app.get('/:id/events', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.json({ error: 'not found' }, 404)

    return streamSSE(c, async (stream) => {
      // Subscribe FIRST, then drain history. Without this, events published between
      // `listEvents()` and `subscribe()` would be dropped.
      //
      // Dedup uses the monotonic DB autoincrement id (NOT timestamp — same-ms events
      // are common during a chunk burst). Any live event whose id <= maxReplayedId
      // was already covered by the history drain.
      //
      // The buffered queue is drained AFTER inReplay flips to false. Subsequent
      // live events go straight to the wire.
      //
      // CRITICAL: the bus subscriber is registered before any awaits. A try/finally
      // guarantees unsub() runs even if write fails or the client disconnects mid-replay.
      // Without this, a thrown error during replay would leak the subscriber and every
      // future event for this taskId would invoke a dead stream handler.
      let maxReplayedId = 0
      let inReplay = true
      const buffered: BusEvent[] = []

      const unsub = deps.bus.subscribe(id, (e) => {
        if (inReplay) {
          buffered.push(e)
        } else if (e.id > maxReplayedId) {
          stream.writeSSE({
            event: e.kind,
            data: JSON.stringify({ id: e.id, payload: e.payload, ts: e.ts, replayed: false }),
          }).catch(() => {})
        }
      })

      // Abort handling for the entire SSE lifetime: track a SHARED isAborted flag
      // that flips for either disconnect source. We race TWO signals:
      //
      //   (a) c.req.raw.signal — fires when the request itself is aborted
      //       (e.g. AbortController.abort() on the client, browser navigates away).
      //
      //   (b) stream.onAbort — fires when the response body is cancelled at the
      //       stream layer (e.g. ReadableStream.cancel() in tests; some Hono
      //       runtimes route disconnects through this path rather than the
      //       request signal).
      //
      // Earlier code raced both into a Promise<void> but the replay loops checked
      // `signal.aborted` directly, which only flipped for path (a). A body.cancel()
      // (path b) left `signal.aborted` false, so replay would run to completion on
      // a dead stream before the handler unblocked. The shared flag fixes that.
      const signal = c.req.raw.signal
      let isAborted = signal.aborted
      const aborted = new Promise<void>((resolve) => {
        const onAbort = () => {
          if (!isAborted) {
            isAborted = true
            resolve()
          }
        }
        if (isAborted) return resolve()
        signal.addEventListener('abort', onAbort, { once: true })
        stream.onAbort(onAbort)
      })

      try {
        const past = deps.queries.listEvents(id)
        for (const e of past) {
          if (isAborted) break // skip remaining writes if client gave up via either path
          maxReplayedId = Math.max(maxReplayedId, e.id)
          await stream.writeSSE({
            event: e.kind,
            data: JSON.stringify({ id: e.id, payload: parsePayload(e.payload), ts: e.ts, replayed: true }),
          })
        }

        inReplay = false
        for (const e of buffered) {
          if (isAborted) break
          if (e.id > maxReplayedId) {
            await stream.writeSSE({
              event: e.kind,
              data: JSON.stringify({ id: e.id, payload: e.payload, ts: e.ts, replayed: false }),
            })
          }
        }

        // Hold the stream open until the client disconnects. The promise was created
        // BEFORE replay so a mid-replay abort still resolves it.
        await aborted
      } finally {
        unsub()
      }
    })
  })

  return app
}
