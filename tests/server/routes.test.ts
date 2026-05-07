import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { createApp } from '../../src/server/app.js'

function setup(opts: { submitTaskOverride?: (id: string) => void } = {}) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const submitted: string[] = []
  const submitTask = opts.submitTaskOverride ?? ((id: string) => { submitted.push(id) })
  const app = createApp({ queries, bus, submitTask, loopsDir: '/tmp/loops-test', browseRoots: [] })
  return { app, queries, submitted, bus } // bus exposed so SSE tests can publish live events
}

// Request helpers at MODULE scope — used by all describe blocks below.
// (Previously declared inside one describe, which made them unavailable to siblings.)
const sameOriginPost = (path: string, contentType: string, body: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      'sec-fetch-site': 'same-origin',
      'origin': 'http://127.0.0.1:4170',
      'host': '127.0.0.1:4170',
    },
    body,
  })

const sameOriginGet = (path: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    headers: { 'host': '127.0.0.1:4170' },
  })

describe('POST /api/tasks', () => {
  it('creates a task and submits to worker (json body)', async () => {
    const { app, queries, submitted } = setup()
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'x', prompt: 'do x', workingDir: '/tmp', maxIterations: 5 })))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('x')
    expect(task?.maxIterations).toBe(5)
    expect(submitted).toEqual([body.id])
  })

  it('creates a task from form-encoded body (HTMX form path)', async () => {
    // Regression: prior version assumed JSON only; HTMX forms POST as application/x-www-form-urlencoded.
    const { app, queries } = setup()
    const form = new URLSearchParams({ title: 'y', prompt: 'do y', workingDir: '/tmp', maxIterations: '7' })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/x-www-form-urlencoded', form.toString()))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('y')
    expect(task?.maxIterations).toBe(7) // coerced from string "7"
  })

  it('accepts form-encoded body with empty maxIterations field', async () => {
    // Regression: empty form fields submit as "" and broke z.coerce.number().
    const { app, queries } = setup()
    const form = new URLSearchParams({ title: 'z', prompt: 'do z', workingDir: '/tmp', maxIterations: '' })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/x-www-form-urlencoded', form.toString()))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('z')
    // Falls back to config default (10 unless env override).
    expect(task?.maxIterations).toBeGreaterThan(0)
  })

  it('rejects payload with missing fields (after passing CSRF guard)', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'x' })))
    expect(res.status).toBe(400)
  })

  it('rejects cross-origin POST with 403 (CSRF guard)', async () => {
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'http://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ title: 'x', prompt: 'p', workingDir: '/tmp' }),
    }))
    expect(res.status).toBe(403)
  })

  it('rejects POST with no Origin/Sec-Fetch-Site headers (programmatic but not allowlisted)', async () => {
    // Defense against curl/other clients hitting the API without the same-origin signal.
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', prompt: 'p', workingDir: '/tmp' }),
    }))
    expect(res.status).toBe(403)
  })

  it('rejects request with attacker Host header (DNS rebinding defense)', async () => {
    // DNS rebinding: attacker.com first resolves to attacker IP, victim browser
    // loads JS, then attacker.com re-resolves to 127.0.0.1. Browser sends a
    // request that LOOKS same-origin (URL matches) but Host header still says
    // attacker.com. We block on Host mismatch.
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      headers: { 'host': 'attacker.example' },
    }))
    expect(res.status).toBe(403)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/host/i)
  })

  it('rejects POST with 429 when submitTask throws queue_full', async () => {
    // Atomic capacity reservation: submitTask throws QueueFullError synchronously
    // when the underlying queue is at cap. The route catches and returns 429,
    // and rolls back the just-created task to 'cancelled' so it doesn't ghost.
    class FakeQueueFull extends Error { code = 'queue_full' as const }
    const { app, queries } = setup({
      submitTaskOverride: (_id: string) => { throw new FakeQueueFull('full') },
    })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'q', prompt: 'p', workingDir: '/tmp' })))
    expect(res.status).toBe(429)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('queue_full')
    // Task should have been rolled back to cancelled so it isn't recovered next startup.
    const tasks = queries.listTasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.status).toBe('cancelled')
  })

  it('rejects unsupported content-types with 415 (not 500)', async () => {
    // Regression: a non-JSON / non-form content-type used to fall through to the form
    // parser, which throws — Hono's default error handler then returned a generic 500.
    // Now: explicit 415 unsupported_media_type so the client gets a clear signal.
    const { app } = setup()
    const res = await app.fetch(sameOriginPost('/api/tasks', 'text/plain', 'arbitrary text'))
    expect(res.status).toBe(415)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('unsupported_media_type')
  })

  it('returns 400 (not 500) for a malformed multipart body', async () => {
    // Regression: Fetch's formData() throws for a body that isn't valid form data.
    // Catch it and return 400 instead of letting the throw escape to Hono's default
    // 500 handler.
    const { app } = setup()
    const res = await app.fetch(sameOriginPost(
      '/api/tasks',
      'multipart/form-data; boundary=---bogus',
      'this is not really multipart data',
    ))
    // Either 400 (malformed) or 415 (some parsers reject the boundary as unsupported)
    // is acceptable — what we care about is "not 500".
    expect([400, 415]).toContain(res.status)
  })
})

describe('GET /api/tasks', () => {
  it('lists tasks newest-first deterministically (no sort)', async () => {
    // Regression: prior version stored createdAt in seconds and tests sorted to hide
    // same-second nondeterminism. Now createdAt is ms, ordered by SQL desc.
    const { app, queries } = setup()
    queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    // Tiny gap to ensure distinct ms values even on fast hardware.
    await new Promise(r => setTimeout(r, 2))
    queries.createTask({ title: 'b', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/api/tasks'))
    expect(res.status).toBe(200)
    const body = await res.json() as { tasks: Array<{ title: string }> }
    // Newest first, no .sort()
    expect(body.tasks.map(t => t.title)).toEqual(['b', 'a'])
  })
})

describe('GET /api/tasks/:id', () => {
  it('returns task with iterations', async () => {
    const { app, queries } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.createIteration({ taskId: task.id, index: 0, claudeInput: 'go' })
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}`))
    expect(res.status).toBe(200)
    const body = await res.json() as { task: { id: string }; iterations: unknown[] }
    expect(body.task.id).toBe(task.id)
    expect(body.iterations).toHaveLength(1)
  })

  it('returns 404 for unknown task', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/api/tasks/nope'))
    expect(res.status).toBe(404)
  })
})

describe('GET /api/tasks/:id/events (SSE)', () => {
  it('returns 404 for unknown task', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/api/tasks/missing/events'))
    expect(res.status).toBe(404)
  })

  it('returns text/event-stream content-type', async () => {
    const { app, queries } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    // Cancel the stream so the request handler exits.
    res.body?.cancel()
  })

  it('replays persisted events first, then delivers live events', async () => {
    // Regression: prior version only checked headers. Real bugs (replay payload
    // shape mismatch, no live delivery) would have passed.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })

    // Seed two persisted events BEFORE opening the stream.
    queries.appendEvent({ taskId: task.id, kind: 'task_started', payload: undefined, ts: 1000 })
    queries.appendEvent({ taskId: task.id, kind: 'iteration_started', payload: JSON.stringify({ index: 0 }), ts: 1001 })

    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    async function readUntilEvents(targetCount: number): Promise<Array<{ event: string; data: any }>> {
      const events: Array<{ event: string; data: any }> = []
      while (events.length < targetCount) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        // SSE messages are separated by blank lines.
        const blocks = buffer.split('\n\n')
        buffer = blocks.pop() ?? ''
        for (const block of blocks) {
          const eventLine = block.split('\n').find(l => l.startsWith('event: '))
          const dataLine = block.split('\n').find(l => l.startsWith('data: '))
          if (eventLine && dataLine) {
            events.push({
              event: eventLine.slice('event: '.length),
              data: JSON.parse(dataLine.slice('data: '.length)),
            })
          }
        }
      }
      return events
    }

    // Should see the two replayed events first, with replayed: true.
    const replayed = await readUntilEvents(2)
    expect(replayed[0]?.event).toBe('task_started')
    expect(replayed[0]?.data.replayed).toBe(true)
    expect(replayed[1]?.event).toBe('iteration_started')
    expect(replayed[1]?.data.payload).toEqual({ index: 0 }) // parsed object, NOT string
    expect(replayed[1]?.data.ts).toBe(1001)

    // Now publish a live event with an id higher than anything replayed and assert it arrives.
    bus.publish({ id: 999, taskId: task.id, kind: 'iteration_finished', payload: { status: 'done' }, ts: 9999 })
    const live = await readUntilEvents(1)
    expect(live[0]?.event).toBe('iteration_finished')
    expect(live[0]?.data.payload).toEqual({ status: 'done' })
    expect(live[0]?.data.ts).toBe(9999)
    expect(live[0]?.data.replayed).toBe(false)

    // Tidy up.
    await reader.cancel()
  }, 5000)

  it('does NOT drop events published between subscribe and history-drain (race window)', async () => {
    // Regression: previous version subscribed AFTER replay, so any event published
    // in that window was lost. Now subscribe-first + buffer + flush.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.appendEvent({ taskId: task.id, kind: 'task_started', payload: undefined, ts: 1000 })

    // Open SSE; immediately publish a live event before reading anything.
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    bus.publish({ id: 9000, taskId: task.id, kind: 'iteration_started', payload: { index: 0 }, ts: 2000 })

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const events: Array<{ event: string; data: any }> = []
    const start = Date.now()
    while (events.length < 2 && Date.now() - start < 3000) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() ?? ''
      for (const block of blocks) {
        const eventLine = block.split('\n').find(l => l.startsWith('event: '))
        const dataLine = block.split('\n').find(l => l.startsWith('data: '))
        if (eventLine && dataLine) {
          events.push({ event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) })
        }
      }
    }
    // Both the persisted task_started AND the live iteration_started should arrive.
    expect(events.map(e => e.event)).toEqual(['task_started', 'iteration_started'])
    await reader.cancel()
  }, 5000)

  it('unsubscribes from the bus when the request signal aborts DURING replay', async () => {
    // Regression: the previous abort listener was registered AFTER the replay loop,
    // so a disconnect mid-replay (large history) would attach addEventListener after
    // the abort already fired. The listener never ran, the resolve promise hung
    // forever, finally{unsub()} never executed, and the bus subscriber leaked —
    // future events for this taskId would still invoke a write on the dead stream.
    //
    // We trigger ac.abort() on the request signal and assert the listener count
    // returns to its pre-stream value.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    for (let i = 0; i < 50; i++) {
      queries.appendEvent({ taskId: task.id, kind: 'claude_chunk', payload: JSON.stringify({ text: `c${i}` }), ts: 1000 + i })
    }
    const before = bus.listenerCount(task.id)

    const ac = new AbortController()
    const req = new Request(`http://127.0.0.1:4170/api/tasks/${task.id}/events`, {
      headers: { 'host': '127.0.0.1:4170' },
      signal: ac.signal,
    })
    const fetchPromise = app.fetch(req)
    ac.abort()
    fetchPromise.catch(() => undefined).then((res) => res?.body?.cancel().catch(() => undefined))

    const start = Date.now()
    while (Date.now() - start < 1000 && bus.listenerCount(task.id) !== before) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(bus.listenerCount(task.id)).toBe(before)
  }, 5000)

  it('unsubscribes from the bus when ONLY the response body is cancelled (no request abort)', async () => {
    // Regression: some Hono runtimes (and some test paths) propagate disconnect
    // via stream.onAbort rather than c.req.raw.signal. The earlier code only
    // listened to the request signal; calling res.body.cancel() left the bus
    // subscriber leaked. The fix races BOTH signal.abort and stream.onAbort so
    // either path cleans up.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    for (let i = 0; i < 10; i++) {
      queries.appendEvent({ taskId: task.id, kind: 'claude_chunk', payload: JSON.stringify({ text: `c${i}` }), ts: 1000 + i })
    }
    const before = bus.listenerCount(task.id)

    // No AbortController — only cancel the response body.
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    await res.body!.cancel()

    const start = Date.now()
    while (Date.now() - start < 1000 && bus.listenerCount(task.id) !== before) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(bus.listenerCount(task.id)).toBe(before)
  }, 5000)
})

describe('UI routes — DNS rebinding defense', () => {
  // Regression: UI routes used to be mounted outside the /api/* csrfGuard, so
  // DNS rebinding could let an attacker render task data (prompts, working dirs,
  // iteration outputs, errorMessage) under their own hostname. The fix applies the
  // Host-header check to ALL routes via app.use('*', csrfGuard), not just /api/*.
  it('rejects GET / with attacker Host header', async () => {
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/', {
      headers: { 'host': 'attacker.example' },
    }))
    expect(res.status).toBe(403)
  })

  it('rejects GET /tasks/list with attacker Host header', async () => {
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/tasks/list', {
      headers: { 'host': 'attacker.example' },
    }))
    expect(res.status).toBe(403)
  })

  it('rejects GET /tasks/:id with attacker Host header', async () => {
    const { app, queries } = setup()
    const task = queries.createTask({ title: 'leak-target', prompt: 'secret', workingDir: '/tmp' })
    const res = await app.fetch(new Request(`http://127.0.0.1:4170/tasks/${task.id}`, {
      headers: { 'host': 'attacker.example' },
    }))
    expect(res.status).toBe(403)
    // Defense in depth: even if the body somehow leaks, it should not contain the prompt.
    const body = await res.text()
    expect(body).not.toContain('secret')
  })

  it('still serves UI to legitimate Host', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
  })
})
