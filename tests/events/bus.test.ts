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
})
