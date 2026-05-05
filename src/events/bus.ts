import { EventEmitter } from 'node:events'
import type { BusEvent } from '../types.js'

export interface Bus {
  publish(event: BusEvent): void
  subscribe(taskId: string, handler: (e: BusEvent) => void): () => void
  // Number of registered subscribers for a taskId. Intended for tests asserting
  // SSE handlers unsubscribe correctly on client disconnect; production code
  // should not need this.
  listenerCount(taskId: string): number
}

export function createBus(): Bus {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)
  return {
    publish(event) { emitter.emit(event.taskId, event) },
    subscribe(taskId, handler) {
      // Wrap each subscriber so a throw doesn't leak to EventEmitter.emit. Without
      // this, the very first subscriber that throws aborts emission to every
      // subsequent subscriber for the same event — in a multi-client SSE session,
      // one broken/disconnected client would starve healthy ones until it
      // reconnected. The publish layer (publish.ts) ALSO swallows emit-time
      // errors as a second line of defense, but isolation belongs here so that
      // healthy subscribers are guaranteed to receive each event regardless of
      // peers' behavior.
      const wrapped = (e: BusEvent) => {
        try { handler(e) } catch (err) {
          console.error('bus subscriber threw (isolated; siblings unaffected):', err)
        }
      }
      emitter.on(taskId, wrapped)
      return () => emitter.off(taskId, wrapped)
    },
    listenerCount(taskId) { return emitter.listenerCount(taskId) },
  }
}
