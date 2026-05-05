import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import type { EventKind } from '../types.js'

export interface PublishDeps {
  queries: Queries
  bus: Bus
}

export function makePublish(deps: PublishDeps) {
  return function publishEvent(input: { taskId: string; iterationId?: string; kind: EventKind; payload?: unknown }) {
    // Single ts captured once and used for both the DB row and the bus event,
    // so a replayed event is byte-identical to what subscribers saw live.
    const ts = Date.now()
    const payloadStr = input.payload === undefined ? undefined : JSON.stringify(input.payload)
    // Conditional spread because tsconfig has exactOptionalPropertyTypes: true —
    // passing `undefined` to an optional field would be a type error.
    // appendEvent returns the inserted DB id; we attach it to the bus event so
    // SSE subscribers can dedup live vs replayed events by monotonic id.
    const id = deps.queries.appendEvent({
      taskId: input.taskId,
      kind: input.kind,
      ts,
      ...(input.iterationId !== undefined && { iterationId: input.iterationId }),
      ...(payloadStr !== undefined && { payload: payloadStr }),
    })
    // Bus emit is best-effort. The event is durably persisted in SQLite above —
    // that's the canonical record. EventEmitter.emit synchronously runs every
    // subscriber and rethrows the first thrown exception; if a live SSE handler
    // (or any other subscriber) throws, that exception would otherwise escape
    // into the caller (runLoop), corrupting task state via the outer catch
    // (turning a successful run into 'failed' simply because of a notification
    // error). Reconnecting clients backfill from the events table, so dropping
    // a single live emission is acceptable. DB write failures (above) DO
    // propagate — those mean state isn't durable and the loop should fail.
    try {
      deps.bus.publish({
        id,
        taskId: input.taskId,
        kind: input.kind,
        ts,
        ...(input.iterationId !== undefined && { iterationId: input.iterationId }),
        ...(input.payload !== undefined && { payload: input.payload }),
      })
    } catch (e) {
      console.error('bus.publish subscriber threw (suppressed; event already persisted):', e)
    }
  }
}

export type PublishEvent = ReturnType<typeof makePublish>
