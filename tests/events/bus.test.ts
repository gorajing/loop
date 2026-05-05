import { describe, it, expect } from 'vitest'
import { createBus } from '../../src/events/bus.js'

describe('bus', () => {
  it('delivers events to subscribers filtered by taskId', () => {
    const bus = createBus()
    const received: any[] = []
    const unsub = bus.subscribe('task-1', (e) => received.push(e))

    bus.publish({ id: 1, taskId: 'task-1', kind: 'task_started', ts: 1 })
    bus.publish({ id: 2, taskId: 'task-2', kind: 'task_started', ts: 2 })
    bus.publish({ id: 3, taskId: 'task-1', kind: 'task_finished', ts: 3 })

    expect(received).toHaveLength(2)
    expect(received.map(e => e.kind)).toEqual(['task_started', 'task_finished'])
    expect(received.map(e => e.id)).toEqual([1, 3])
    unsub()
  })

  it('unsubscribe stops delivery', () => {
    const bus = createBus()
    const received: any[] = []
    const unsub = bus.subscribe('task-1', (e) => received.push(e))
    unsub()
    bus.publish({ id: 1, taskId: 'task-1', kind: 'task_started', ts: 1 })
    expect(received).toHaveLength(0)
  })

  it('multiple subscribers all receive', () => {
    const bus = createBus()
    const a: any[] = []; const b: any[] = []
    bus.subscribe('t', (e) => a.push(e))
    bus.subscribe('t', (e) => b.push(e))
    bus.publish({ id: 1, taskId: 't', kind: 'task_started', ts: 1 })
    expect(a).toHaveLength(1); expect(b).toHaveLength(1)
  })

  it('isolates throwing subscribers — a broken handler does NOT starve healthy ones', () => {
    // Regression: EventEmitter.emit aborts the listener chain at the first throw,
    // so the second subscriber would never see the event in a multi-client SSE
    // session. The bus must wrap each handler so siblings receive every event.
    const bus = createBus()
    const healthy: any[] = []
    bus.subscribe('t', () => { throw new Error('first listener boom') })
    bus.subscribe('t', (e) => healthy.push(e))
    bus.publish({ id: 1, taskId: 't', kind: 'task_started', ts: 1 })
    expect(healthy).toHaveLength(1)
    expect(healthy[0].id).toBe(1)
  })

  it('publish does not throw even when every subscriber throws', () => {
    const bus = createBus()
    bus.subscribe('t', () => { throw new Error('a') })
    bus.subscribe('t', () => { throw new Error('b') })
    expect(() => bus.publish({ id: 1, taskId: 't', kind: 'task_started', ts: 1 })).not.toThrow()
  })
})
