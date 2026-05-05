import { describe, it, expect } from 'vitest'
import { createQueue } from '../../src/worker/queue.js'

describe('queue', () => {
  it('runs tasks serially in submission order', async () => {
    const order: string[] = []
    const queue = createQueue()
    const p1 = queue.submit(async () => { await new Promise(r => setTimeout(r, 20)); order.push('a') })
    const p2 = queue.submit(async () => { order.push('b') })
    await Promise.all([p1, p2])
    expect(order).toEqual(['a', 'b'])
  })

  it('continues after a task throws', async () => {
    const queue = createQueue()
    const p1 = queue.submit(async () => { throw new Error('boom') })
    const p2 = queue.submit(async () => 42)
    await expect(p1).rejects.toThrow('boom')
    await expect(p2).resolves.toBe(42)
  })

  it('throws QueueFullError synchronously when at capacity', async () => {
    // Atomic reservation — concurrent submits in the same tick can't all pass the cap.
    const queue = createQueue({ capacity: 2 })
    queue.submit(async () => new Promise(r => setTimeout(r, 100)))
    queue.submit(async () => new Promise(r => setTimeout(r, 100)))
    expect(() => queue.submit(async () => 0)).toThrow(/queue at capacity/i)
  })

  it('accepts new submits after one drains', async () => {
    const queue = createQueue({ capacity: 1 })
    const p1 = queue.submit(async () => 'first')
    expect(() => queue.submit(async () => 'second')).toThrow()
    await p1
    // After p1 drains, a new slot opens.
    const p2 = queue.submit(async () => 'second')
    await expect(p2).resolves.toBe('second')
  })

  it('does NOT leak a slot when fn throws SYNCHRONOUSLY', async () => {
    // Regression: a sync throw inside fn skipped the .finally() decrement, leaving
    // pending permanently incremented. One bad submit would poison the queue.
    const queue = createQueue({ capacity: 1 })
    const bad = queue.submit(() => { throw new Error('sync boom') })
    await expect(bad).rejects.toThrow('sync boom')
    expect(queue.size()).toBe(0)
    // Slot should be free again — proves the leak is gone.
    const good = queue.submit(async () => 'ok')
    await expect(good).resolves.toBe('ok')
  })
})
