import { EventEmitter } from 'node:events'
import type { BusEvent } from '../types.js'

export interface Bus {
  publish(event: BusEvent): void
  subscribe(taskId: string, handler: (e: BusEvent) => void): () => void
}

export function createBus(): Bus {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)
  return {
    publish(event) { emitter.emit(event.taskId, event) },
    subscribe(taskId, handler) {
      emitter.on(taskId, handler)
      return () => emitter.off(taskId, handler)
    },
  }
}
