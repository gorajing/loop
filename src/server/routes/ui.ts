import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Queries } from '../../db/queries.js'
import { layout } from '../views/layout.js'
import { taskListPartial, escapeHtml } from '../views/task-list.js'
import { iterationPartial } from '../views/iteration.js'
import { taskDetailPartial, taskMetaPartial } from '../views/task-detail.js'
import { discoverRecentProjects, type RecentProject } from '../../projects/discover.js'

// Locate public/app.css relative to the project root. Both `tsx watch src/index.ts`
// (dev) and `node dist/index.js` (prod) run with cwd at the repo root, so this
// resolves correctly in both. Read once at module load — the CSS file is committed
// after `pnpm css:build` runs, and the dev/build scripts always rebuild it first.
const APP_CSS_PATH = resolve(process.cwd(), 'public/app.css')

export interface UiRoutesDeps {
  queries: Queries
  /**
   * Override the recent-projects discovery. Tests pass a stub so the dashboard
   * doesn't depend on the developer's actual ~/.claude/projects directory.
   * Defaults to the real discoverRecentProjects().
   */
  discoverProjects?: () => readonly RecentProject[]
}

export function uiRoutes(deps: UiRoutesDeps) {
  const app = new Hono()
  const discover = deps.discoverProjects ?? discoverRecentProjects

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
    // Defense-in-depth: discoverRecentProjects is already resilient (returns []
    // on missing ~/.claude/projects), but if a future change ever lets an
    // unexpected error escape, we want to render the page without the datalist
    // rather than 500 the home page. The seam (deps.discoverProjects) is the
    // primary mechanism — this try/catch is a backstop only.
    let recentProjects: readonly RecentProject[] = []
    try {
      recentProjects = discover()
    } catch {
      recentProjects = []
    }
    const datalistOptions = recentProjects
      .map((p) => `<option value="${escapeHtml(p.cwd)}"></option>`)
      .join('')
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
          <div class="flex-1 relative">
            <input name="workingDir" id="workingDir" required list="recent-projects"
                   placeholder="Working directory (absolute path)"
                   class="w-full bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
            <datalist id="recent-projects">${datalistOptions}</datalist>
          </div>
          <button type="button"
                  class="bg-zinc-800 hover:bg-zinc-700 px-3 rounded"
                  onclick="openBrowse()">Browse&hellip;</button>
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
      </div>
      <!--
        Browse modal lives at the end of the body, OUTSIDE the form. The
        #browse-panel container is intentionally a passive shell — we trigger
        loads through htmx.ajax() in JS, NOT through hx-get on the element.
        HTMX captures hx-get when it processes an element and doesn't re-read
        after setAttribute, so the seeded path would have been ignored on
        every openBrowse() call after the first.
      -->
      <div id="browse-modal" class="fixed inset-0 bg-black/70 hidden items-center justify-center z-50">
        <div class="bg-zinc-900 border border-zinc-700 rounded p-4 w-full max-w-2xl">
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-lg">Select working directory</h3>
            <button type="button" class="text-zinc-400 hover:text-zinc-100"
                    onclick="closeBrowse()">&times;</button>
          </div>
          <div id="browse-panel"></div>
          <div class="flex justify-end gap-2 mt-3">
            <button type="button" class="bg-zinc-800 hover:bg-zinc-700 px-3 py-1 rounded"
                    onclick="closeBrowse()">Cancel</button>
            <button type="button" class="bg-emerald-600 hover:bg-emerald-500 px-3 py-1 rounded"
                    onclick="selectBrowsedFolder()">Select this folder</button>
          </div>
        </div>
      </div>
      <script>
      (function () {
        var modal = document.getElementById('browse-modal');
        var input = document.getElementById('workingDir');
        if (!modal || !input) return;

        window.openBrowse = function openBrowse() {
          // Seed the modal with the input's current value if it's an absolute path.
          // Otherwise let the server pick the first allowlist root.
          var v = input.value;
          var seed = (typeof v === 'string' && v.charAt(0) === '/') ? v : '';
          var url = seed ? '/api/browse?path=' + encodeURIComponent(seed) : '/api/browse';
          modal.classList.remove('hidden');
          modal.classList.add('flex');
          // Issue the request directly via htmx.ajax. This bypasses HTMX's
          // attribute caching: setAttribute('hx-get', url) on an already-
          // initialized element is a no-op for the next trigger because HTMX
          // captured the original value at element processing time. htmx.ajax
          // takes the URL as a parameter and processes the response into
          // #browse-panel, so the seeded path is honored on every call. HTMX
          // automatically processes the swapped-in HTML, so subdir-navigation
          // buttons inside the partial keep working.
          htmx.ajax('GET', url, { target: '#browse-panel', swap: 'innerHTML' });
        };

        window.closeBrowse = function closeBrowse() {
          modal.classList.add('hidden');
          modal.classList.remove('flex');
        };

        window.selectBrowsedFolder = function selectBrowsedFolder() {
          var panel = modal.querySelector('.browse-panel');
          if (!panel) return;
          var path = panel.getAttribute('data-current-path');
          if (typeof path === 'string' && path.length > 0) {
            input.value = path;
          }
          closeBrowse();
        };

        // Close on background click + Esc.
        modal.addEventListener('click', function (e) {
          if (e.target === modal) closeBrowse();
        });
        document.addEventListener('keydown', function (e) {
          if (!modal.classList.contains('hidden') && e.key === 'Escape') closeBrowse();
        });
      })();
      </script>`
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
