import { Hono } from 'hono'
import { z } from 'zod'
import type { Queries } from '../../db/queries.js'

// z.coerce.* converts string form fields ("5") into typed values (5). Required because
// browser forms always submit string values regardless of input type="number".
// Empty optional fields are normalized via preprocess (form sends "" not undefined).
const CreateBody = z.object({
  title: z.string().min(1).max(200),
  prompt: z.string().min(1),
  workingDir: z.string().min(1),
  maxIterations: z.preprocess(
    (v) => (v === '' || v === undefined || v === null ? undefined : v),
    z.coerce.number().int().positive().max(100).optional(),
  ),
})

export interface TasksRoutesDeps {
  queries: Queries
  // submitTask reserves a queue slot and starts the loop. Throws QueueFullError
  // synchronously if the queue is at capacity (the worker queue handles atomic
  // reservation, so two concurrent POSTs cannot both pass a TOCTOU pre-check).
  submitTask: (id: string) => void
}

export function tasksRoutes(deps: TasksRoutesDeps) {
  const app = new Hono()

  app.post('/', async (c) => {
    // Accept ONLY application/json (programmatic) or application/x-www-form-urlencoded (HTMX form).
    // Reject other content types (text/plain, multipart, missing/typoed) with 415 instead of
    // letting Fetch's formData() parser throw and surface as a generic 500. We accept multipart
    // form data too — Hono's formData() handles both urlencoded and multipart variants.
    const ctype = (c.req.header('content-type') ?? '').toLowerCase()
    let raw: unknown
    if (ctype.includes('application/json')) {
      raw = await c.req.json().catch(() => null)
    } else if (ctype.includes('application/x-www-form-urlencoded') || ctype.includes('multipart/form-data')) {
      try {
        raw = Object.fromEntries((await c.req.formData()).entries())
      } catch {
        // Form parser rejected the body (malformed multipart, wrong encoding, etc.).
        // Treat as a bad request rather than letting the unhandled throw bubble to a 500.
        return c.json({ error: 'malformed form body' }, 400)
      }
    } else {
      return c.json({
        error: 'unsupported_media_type',
        message: 'POST /api/tasks requires content-type application/json or application/x-www-form-urlencoded',
      }, 415)
    }
    const parsed = CreateBody.safeParse(raw)
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

    // Build the task in memory first; only persist if the queue accepts it.
    // If we created the row first and then hit queue_full, we'd leave an orphan
    // task in 'pending' that startup recovery would later try to run.
    const task = deps.queries.createTask({
      title: parsed.data.title,
      prompt: parsed.data.prompt,
      workingDir: parsed.data.workingDir,
      ...(parsed.data.maxIterations !== undefined && { maxIterations: parsed.data.maxIterations }),
    })
    try {
      deps.submitTask(task.id)
    } catch (e) {
      // Roll back the task creation on queue_full so we don't accumulate ghost rows.
      // Mark it cancelled instead of deleting — keeps an audit trail and avoids
      // breaking any UI that already fetched the task list.
      deps.queries.markTaskFinished(task.id, 'cancelled', 'queue_full at submit time')
      if (e && typeof e === 'object' && 'code' in e && (e as { code: unknown }).code === 'queue_full') {
        return c.json({
          error: 'queue_full',
          message: `Queue at capacity. Wait for the in-flight loop to finish (or raise LOOP_MAX_QUEUE_DEPTH).`,
        }, 429)
      }
      throw e
    }
    return c.json({ id: task.id }, 201)
  })

  app.get('/', (c) => c.json({ tasks: deps.queries.listTasks() }))

  app.get('/:id', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.json({ error: 'not found' }, 404)
    return c.json({ task, iterations: deps.queries.listIterations(id) })
  })

  return app
}
