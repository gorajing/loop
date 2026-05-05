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

      // Abort handling for the entire SSE lifetime: register a synchronous resolve
      // promise BEFORE replay starts. If the client disconnects during replay, the
      // signal fires and the promise resolves, which we race against the replay/hold.
      // Without this, the previous code only added the abort listener AFTER replay,
      // so a disconnect mid-replay (large history) would attach addEventListener
      // *after* the abort already fired — listener never runs → promise hangs forever
      // → finally never runs → bus subscriber leaks and writes future events into a
      // dead stream.
      const signal = c.req.raw.signal
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        signal.addEventListener('abort', () => resolve(), { once: true })
      })

      try {
        const past = deps.queries.listEvents(id)
        for (const e of past) {
          if (signal.aborted) break // skip remaining writes if client gave up
          maxReplayedId = Math.max(maxReplayedId, e.id)
          await stream.writeSSE({
            event: e.kind,
            data: JSON.stringify({ id: e.id, payload: parsePayload(e.payload), ts: e.ts, replayed: true }),
          })
        }

        inReplay = false
        for (const e of buffered) {
          if (signal.aborted) break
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
