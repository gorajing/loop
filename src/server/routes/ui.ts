import { Hono } from 'hono'
import type { Queries } from '../../db/queries.js'
import { layout } from '../views/layout.js'
import { taskListPartial } from '../views/task-list.js'

export function uiRoutes(deps: { queries: Queries }) {
  const app = new Hono()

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

  return app
}
