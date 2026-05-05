export class QueueFullError extends Error {
  readonly code = 'queue_full' as const
  constructor(public readonly limit: number) {
    super(`queue at capacity (${limit})`)
    this.name = 'QueueFullError'
  }
}

export interface Queue {
  // Throws QueueFullError synchronously if the queue is at capacity. Callers should
  // catch and translate to a 429 response. Capacity is checked + reserved atomically
  // inside this single function call, eliminating the TOCTOU race that exists when
  // callers pre-check via size() then submit later.
  submit<T>(fn: () => Promise<T>): Promise<T>
  size(): number
  capacity(): number
}

export interface CreateQueueOpts {
  capacity?: number // 0 or undefined = unbounded
}

export function createQueue(opts: CreateQueueOpts = {}): Queue {
  const cap = opts.capacity ?? 0
  let chain: Promise<unknown> = Promise.resolve()
  let pending = 0
  return {
    submit<T>(fn: () => Promise<T>): Promise<T> {
      if (cap > 0 && pending >= cap) throw new QueueFullError(cap)
      pending++ // atomic reservation: subsequent submits in this tick see updated count
      // CRITICAL: wrap fn in Promise.resolve().then(fn) so a SYNCHRONOUS throw inside
      // fn becomes a rejected promise that still hits .finally(). Without this, a sync
      // throw skips the decrement and permanently leaks a queue slot — one bad submit
      // poisons the queue forever.
      const next = chain.then(() => Promise.resolve().then(fn).finally(() => { pending-- }))
      chain = next.catch(() => undefined)
      return next as Promise<T>
    },
    size() { return pending },
    capacity() { return cap },
  }
}
