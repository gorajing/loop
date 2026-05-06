import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Queries } from '../../db/queries.js'
import { layout } from '../views/layout.js'
import { taskListPartial } from '../views/task-list.js'
import { iterationPartial } from '../views/iteration.js'
import { taskDetailPartial, taskMetaPartial } from '../views/task-detail.js'

// Locate public/app.css relative to the project root. Both `tsx watch src/index.ts`
// (dev) and `node dist/index.js` (prod) run with cwd at the repo root, so this
// resolves correctly in both. Read once at module load — the CSS file is committed
// after `pnpm css:build` runs, and the dev/build scripts always rebuild it first.
const APP_CSS_PATH = resolve(process.cwd(), 'public/app.css')

export function uiRoutes(deps: { queries: Queries }) {
  const app = new Hono()

  // Vendored Tailwind CSS — see views/layout.ts for the rationale on dropping the
  // CDN script. Read lazily inside the handler (not at module load) so tests that
  // don't run css:build don't fail. ENOENT becomes a 500 with a clear message.
  app.get('/app.css', (c) => {
    try {
      const css = readFileSync(APP_CSS_PATH, 'utf8')
      return c.body(css, 200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=300' })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return c.body(`/* app.css missing — run pnpm css:build (${msg}) */`, 500, { 'content-type': 'text/css' })
    }
  })

  app.get('/', (c) => {
    const tasks = deps.queries.listTasks()
    const body = `
      <h1 class="text-2xl mb-4">Loop Dashboard</h1>
      <!--
        Form submits as application/x-www-form-urlencoded (no hx-ext required).
        hx-swap="none" prevents HTMX from swapping the JSON response into the form.
        On success the after-request hook resets the form and triggers a list refresh.
      -->
      <form hx-post="/api/tasks" hx-swap="none"
            hx-on::after-request="if (event.detail.successful) { this.reset(); htmx.trigger('#tasks', 'refresh') }"
            class="border border-zinc-800 rounded p-4 mb-6 space-y-3">
        <input name="title" placeholder="Task title" required maxlength="200"
               class="w-full bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
        <textarea name="prompt" placeholder="Task prompt for Claude" required rows="6"
                  class="w-full bg-zinc-900 border border-zinc-700 rounded px-3 py-2"></textarea>
        <div class="flex gap-2">
          <input name="workingDir" placeholder="Working directory (absolute path)" required
                 class="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
          <input name="maxIterations" type="number" placeholder="Max iter (default 10)" min="1" max="100"
                 class="w-40 bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
        </div>
        <button type="submit" class="bg-emerald-600 hover:bg-emerald-500 px-4 py-2 rounded">Start loop</button>
      </form>
      <div class="grid grid-cols-2 gap-6">
        <section>
          <h2 class="text-lg mb-2">Tasks</h2>
          <div id="tasks" hx-get="/tasks/list" hx-trigger="load, every 5s, refresh" hx-swap="innerHTML">${taskListPartial(tasks)}</div>
        </section>
        <section>
          <h2 class="text-lg mb-2">Detail</h2>
          <div id="detail" class="text-zinc-400">Select a task to see iteration progress.</div>
        </section>
      </div>`
    return c.html(layout({ title: 'Loop Dashboard', body }))
  })

  app.get('/tasks/list', (c) => c.html(taskListPartial(deps.queries.listTasks())))

  app.get('/tasks/:id', (c) => {
    const id = c.req.param('id')
    // Snapshot the event id BEFORE reading task/iteration state. The replay-
    // suppression script seeded with this id treats events with id <= snapshot as
    // "already shown". If we took the snapshot AFTER reading state, an event
    // appended between reads and snapshot (e.g., task_finished posted while we
    // were rendering) would be persisted with id <= snapshot, then be incorrectly
    // suppressed during replay — leaving the detail pane stuck on stale state
    // (e.g., still 'running' after the loop completed) until the user reloaded.
    //
    // Taking it first guarantees: snapshot ≤ everything we read. Any event with
    // id > snapshot was published AFTER our state read, so its replay correctly
    // triggers a refresh. The opposite race (event arrives between snapshot and
    // reads → state already reflects it AND the replay also fires) costs at most
    // one redundant refresh, which is harmless.
    const snapshotEventId = deps.queries.maxEventIdForTask(id)
    const task = deps.queries.getTask(id)
    if (!task) return c.html('<p class="text-red-400">Task not found.</p>', 404)
    const iterations = deps.queries.listIterations(id)
    return c.html(taskDetailPartial(task, iterations, snapshotEventId))
  })

  app.get('/tasks/:id/iterations', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.html('', 404)
    const iterations = deps.queries.listIterations(id)
    return c.html(iterations.map(iterationPartial).join(''))
  })

  app.get('/tasks/:id/meta', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.html('', 404)
    const iterations = deps.queries.listIterations(id)
    return c.html(taskMetaPartial(task, iterations))
  })

  return app
}
