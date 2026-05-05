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
  const app = createApp({ queries, bus, submitTask, loopsDir: '/tmp/loops-test' })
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
