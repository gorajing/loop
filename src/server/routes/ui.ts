import { Hono } from 'hono'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Queries } from '../../db/queries.js'
import type { Task } from '../../db/schema.js'
import { layout } from '../views/layout.js'
import { taskListPartial, escapeHtml } from '../views/task-list.js'
import { iterationsListPartial } from '../views/iteration.js'
import { taskDetailPartial, taskMetaPartial, renderIterationsEmpty } from '../views/task-detail.js'
import { discoverRecentProjects, type RecentProject } from '../../projects/discover.js'
import { config } from '../../config.js'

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

/**
 * Render the top bar — brand mark + host chip + non-zero status summary chips
 * + primary "+ New task" button. The done chip is always rendered (even at
 * zero) so users see their cumulative converged count; other chips appear
 * only when their count is non-zero (avoids visual noise on first run).
 */
/**
 * Render the topbar's summary chips inner content. Split out so /tasks/list
 * can return a matching OOB fragment that keeps the chips in sync with the
 * task list during the 5s polling cycle. Without this, the topbar's counts
 * stay frozen at page-load values until a full reload.
 */
function renderTopBarSummaryInner(tasks: readonly Task[]): string {
  const counts: Record<string, number> = {
    running: 0, done: 0, needs_attention: 0, failed: 0, pending: 0, cancelled: 0,
  }
  for (const t of tasks) {
    counts[t.status] = (counts[t.status] ?? 0) + 1
  }
  const chip = (tone: string, status: string, label: string, count: number) =>
    `<span class="summary-chip" data-tone="${tone}">
      <span class="status-icon" data-status="${status}" aria-label="${status}"></span>
      <span class="summary-chip-num">${count}</span> ${label}
    </span>`
  const chips: string[] = []
  if (counts.running! > 0) chips.push(chip('running', 'running', 'running', counts.running!))
  if (counts.needs_attention! > 0) chips.push(chip('attention', 'needs_attention', 'need review', counts.needs_attention!))
  if (counts.failed! > 0) chips.push(chip('failed', 'failed', 'failed', counts.failed!))
  // Done chip always rendered.
  chips.push(chip('done', 'done', 'converged', counts.done ?? 0))
  return chips.join('') + `<button type="button" class="btn btn-primary" style="margin-left: 12px"
              onclick="window.openNewTaskForm && window.openNewTaskForm()">
        <span style="font-size: 14px; line-height: 1">+</span> New task
        <span class="kbd-hint" style="color: var(--color-bg); opacity: 0.55">N</span>
      </button>`
}

function renderTopBar(tasks: readonly Task[]): string {
  return `<header class="topbar">
    <div class="brand">
      <div class="brand-mark">L</div>
      loop
      <span class="brand-host">127.0.0.1:${config.port}</span>
    </div>
    <div id="topbar-summary" class="summary" role="status" aria-label="Task counts">
      ${renderTopBarSummaryInner(tasks)}
    </div>
  </header>`
}

/**
 * Render the empty-state for #detail. Two variants:
 *  - hasTasks=false: first-run welcome with the loop glyph + intro text.
 *  - hasTasks=true: prompt to pick a task (the user has tasks but hasn't
 *    selected one yet).
 */
function renderDetailEmpty(hasTasks: boolean): string {
  // Render BOTH empty-state variants and toggle visibility via the `hidden`
  // attribute. Reason: after the first POST /api/tasks succeeds, the JS
  // after-submit hook needs to flip from the first-run welcome to the
  // has-tasks "pick a task" hint without doing any innerHTML splice. Both
  // markups live in the DOM from page load; we only twiddle `hidden`.
  // data-empty-variant lets the JS hook find each.
  const firstRunHidden = hasTasks ? 'hidden' : ''
  const hasTasksHidden = hasTasks ? '' : 'hidden'
  return `<div class="detail-empty" data-empty-variant="first-run" ${firstRunHidden}>
      <div class="detail-empty-card">
        <div class="glyph">&#x21bb;</div>
        <div style="font-weight: 600; color: var(--color-text); font-size: 15px">File a task to start a loop</div>
        <div style="color: var(--color-text-mute); max-width: 320px">
          Loop runs Claude &rarr; Codex &rarr; Claude until Codex says <code style="font-family: var(--font-mono); color: var(--color-status-done-fg)">DONE</code> or it hits the iteration cap. Filed tasks land in this list and stream events live.
        </div>
      </div>
    </div>
    <div class="detail-empty" data-empty-variant="has-tasks" ${hasTasksHidden}>
    <div class="detail-empty-card">
      <div style="color: var(--color-text-soft)">Pick a task to watch it converge.</div>
      <div class="kbd-row">
        <span class="kbd">&uarr;</span><span class="kbd">&darr;</span> to browse · <span class="kbd">&crarr;</span> to open
      </div>
    </div>
  </div>`
}

/**
 * Render the new-task form (the expanded variant). Hidden by default; the
 * "New task" buttons in the top bar and the form-region toggle visibility
 * via JS rather than HTMX swaps — the form template is small and shipping
 * it on initial page load avoids round-trips.
 */
function renderNewTaskForm(datalistOptions: string): string {
  return `<div id="new-task-form" class="form-card" hidden>
    <div class="form-card-head">
      <h3>New task</h3>
      <button type="button" class="btn-icon" aria-label="Collapse form"
              onclick="window.closeNewTaskForm && window.closeNewTaskForm()">&times;</button>
    </div>
    <!--
      Form submits as application/x-www-form-urlencoded (no hx-ext required).
      hx-swap="none" prevents HTMX from swapping the JSON response into the
      form. On success the after-request hook resets the form, collapses it,
      and triggers a list refresh.
    -->
    <!--
      htmx:config-request fires before the request is sent. We use it to
      auto-derive a title from the prompt when the user left it blank — the
      visible label says "(optional)" but POST /api/tasks validates
      title.min(1). Without this client-side fill, an empty title would
      400 silently and the user would see nothing happen.
    -->
    <form id="new-task-form-el" hx-post="/api/tasks" hx-swap="none"
          hx-on::config-request="(function(e){var p=e.detail.parameters; if(!p.title || !String(p.title).trim()){var src=String(p.prompt||'').replace(/\\s+/g,' ').trim(); p.title = src.length>60 ? src.slice(0,57)+'...' : (src||'untitled task');}})(event)"
          hx-on::after-request="if (event.detail.successful) { this.reset(); window.closeNewTaskForm && window.closeNewTaskForm(); htmx.trigger('#tasks', 'refresh'); window.swapDetailToHasTasksEmptyState && window.swapDetailToHasTasksEmptyState(); }">
      <div class="form-row">
        <label class="form-prompt-label" for="new-task-prompt">
          Prompt
          <small>What should Claude do?</small>
        </label>
        <textarea id="new-task-prompt" name="prompt" required rows="5"
                  class="form-textarea form-prompt-input form-emphasis"
                  placeholder="Tighten the SSE replay-suppression script — add a comment for every branch and a regression test for the disconnect-during-iteration case."></textarea>
      </div>

      <div class="form-row">
        <label for="workingDir">Working directory</label>
        <div class="form-row-inline">
          <input id="workingDir" name="workingDir" required list="recent-projects"
                 class="form-input" style="font-family: var(--font-mono)"
                 placeholder="/Users/jinchoi/Code/loop" />
          <datalist id="recent-projects">${datalistOptions}</datalist>
          <button type="button" class="btn btn-ghost" onclick="openBrowse()">Browse&hellip;</button>
          <input name="maxIterations" type="number" placeholder="10" min="1" max="100"
                 class="form-input" style="width: 64px; font-family: var(--font-mono)"
                 aria-label="Max iterations" />
        </div>
      </div>

      <div class="form-row">
        <label for="new-task-title">Title <small style="color: var(--color-text-faint); text-transform: none; letter-spacing: 0">(optional)</small></label>
        <input id="new-task-title" name="title" maxlength="200"
               class="form-input" placeholder="Auto-derived from prompt" />
      </div>

      <div class="form-actions">
        <button type="button" class="btn btn-ghost"
                onclick="window.closeNewTaskForm && window.closeNewTaskForm()">Cancel</button>
        <span style="flex: 1"></span>
        <span class="kbd-hint">&#8984;&crarr; to start</span>
        <button type="submit" class="btn btn-primary">Start loop</button>
      </div>
    </form>
  </div>`
}

/**
 * Render the Browse modal scaffold. Markup matches the design's `.modal-*`
 * shape; the contents of `#browse-panel` are filled by /api/browse on every
 * openBrowse() call (passive shell — no hx-get on the panel).
 */
function renderBrowseModal(): string {
  return `<div id="browse-modal" class="modal-backdrop" hidden>
    <div class="modal" role="dialog" aria-label="Select working directory" onclick="event.stopPropagation()">
      <div class="modal-head">
        <h3>Select working directory</h3>
        <button type="button" class="btn-icon" aria-label="Close" onclick="closeBrowse()">&times;</button>
      </div>
      <div id="browse-panel"></div>
      <div class="modal-foot">
        <span class="selected-path" id="browse-selected-path"></span>
        <div class="modal-foot-actions">
          <button type="button" class="btn btn-ghost" onclick="closeBrowse()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="selectBrowsedFolder()">Select this folder</button>
        </div>
      </div>
    </div>
  </div>`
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
    // Per-task iteration counts for the task-list rendering. One query per
    // task is fine for typical loads (dozens of tasks); revisit if this
    // becomes a hot path.
    const iterCounts: Record<string, number> = {}
    for (const t of tasks) iterCounts[t.id] = deps.queries.listIterations(t.id).length

    // Defense-in-depth: discoverRecentProjects is already resilient (returns []
    // on missing ~/.claude/projects), but if a future change ever lets an
    // unexpected error escape, we want to render the page without the datalist
    // rather than 500 the home page.
    let recentProjects: readonly RecentProject[] = []
    try {
      recentProjects = discover()
    } catch {
      recentProjects = []
    }
    const datalistOptions = recentProjects
      .map((p) => `<option value="${escapeHtml(p.cwd)}"></option>`)
      .join('')

    const hasTasks = tasks.length > 0
    const detailInitial = renderDetailEmpty(hasTasks)

    const body = `
      ${renderTopBar(tasks)}
      <div class="workspace">
        <aside class="tasklist-col">
          <div class="form-region">
            <button type="button" id="new-task-trigger" class="new-task-trigger"
                    onclick="window.openNewTaskForm && window.openNewTaskForm()">
              <span class="plus">+</span>
              New task
              <span class="kbd">N</span>
            </button>
            ${renderNewTaskForm(datalistOptions)}
          </div>
          <div class="tasklist-header">
            <h2>Tasks</h2>
            <!-- The count refreshes alongside the task list via the OOB swap
                 emitted by /tasks/list. Without an id on this span, creating
                 a task would update the rows but leave the header at its
                 page-load value until a full reload. -->
            <span id="tasklist-count">${tasks.length}</span>
          </div>
          <div id="tasks" class="tasklist"
               hx-get="/tasks/list" hx-trigger="load, every 5s, refresh" hx-swap="innerHTML">${taskListPartial(tasks, iterCounts)}</div>
        </aside>
        <main class="detail-col">
          <div id="detail">${detailInitial}</div>
        </main>
      </div>
      ${renderBrowseModal()}
      <script>
      (function () {
        var modal = document.getElementById('browse-modal');
        var input = document.getElementById('workingDir');
        var trigger = document.getElementById('new-task-trigger');
        var formCard = document.getElementById('new-task-form');
        var formEl = document.getElementById('new-task-form-el');
        var promptEl = document.getElementById('new-task-prompt');

        // ---- New-task form expand/collapse ---------------------------------
        window.openNewTaskForm = function openNewTaskForm() {
          if (!formCard || !trigger) return;
          formCard.hidden = false;
          trigger.hidden = true;
          // Move focus into the prompt for keyboard-only flow.
          if (promptEl) promptEl.focus();
        };
        window.closeNewTaskForm = function closeNewTaskForm() {
          if (!formCard || !trigger) return;
          formCard.hidden = true;
          trigger.hidden = false;
        };

        // ---- First-run welcome → has-tasks empty state ---------------------
        // After a successful POST /api/tasks, swap visibility of the two
        // empty-state variants in #detail (rendered server-side as siblings,
        // both present in the DOM from page load — see renderDetailEmpty).
        // Without this, the first task lands in the list but #detail keeps
        // showing the first-run welcome until a full reload. Idempotent: a
        // no-op if first-run is already hidden. Uses the hidden attribute,
        // NOT innerHTML, to keep the JS XSS-safe.
        window.swapDetailToHasTasksEmptyState = function swapDetailToHasTasksEmptyState() {
          var detail = document.getElementById('detail');
          if (!detail) return;
          var firstRun = detail.querySelector('[data-empty-variant="first-run"]');
          var hasTasks = detail.querySelector('[data-empty-variant="has-tasks"]');
          if (firstRun && !firstRun.hidden) firstRun.hidden = true;
          if (hasTasks && hasTasks.hidden) hasTasks.hidden = false;
        };

        // ---- Task selection (client-side data-selected toggle) -------------
        // We track the currently-selected task id in a window-local so the
        // 5-second /tasks/list poll can re-apply the selection after the
        // server's swap (which renders every row with data-selected="false").
        // Without this, the active row would lose its highlight every 5s
        // while the detail pane stayed open.
        window.__loopSelectedTaskId = null;
        window.selectTaskRow = function selectTaskRow(row) {
          if (!row || !row.parentElement) return;
          var rows = row.parentElement.querySelectorAll('.task-row');
          for (var i = 0; i < rows.length; i++) rows[i].setAttribute('data-selected', 'false');
          row.setAttribute('data-selected', 'true');
          var id = row.getAttribute('data-task-id');
          if (id) window.__loopSelectedTaskId = id;
        };
        // Re-apply selection after the task list re-renders. htmx fires
        // htmx:afterSwap on the swapped target, so we listen on #tasks for
        // any swap (poll, refresh trigger, etc.).
        var tasksContainer = document.getElementById('tasks');
        if (tasksContainer) {
          tasksContainer.addEventListener('htmx:afterSwap', function () {
            var id = window.__loopSelectedTaskId;
            if (!id) return;
            var row = tasksContainer.querySelector('.task-row[data-task-id="' + CSS.escape(id) + '"]');
            if (row) row.setAttribute('data-selected', 'true');
          });
        }

        // ---- Cmd/Ctrl+Enter submit + global "n" shortcut -------------------
        document.addEventListener('keydown', function (e) {
          // Submit form on cmd/ctrl+Enter when focused inside it.
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && formEl && formCard && !formCard.hidden && formEl.contains(e.target)) {
            e.preventDefault();
            if (typeof formEl.requestSubmit === 'function') formEl.requestSubmit();
            else formEl.submit();
            return;
          }
          // Open form on bare "n" — but only when we're not typing into an
          // input/textarea/contenteditable (don't hijack the user's typing).
          var t = e.target;
          var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || (t.isContentEditable === true));
          if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
            // If the form is already open, treat n as a normal key and bail.
            if (formCard && formCard.hidden) {
              e.preventDefault();
              window.openNewTaskForm();
            }
          }
        });

        if (!modal || !input) return;

        // ---- Browse modal --------------------------------------------------
        window.openBrowse = function openBrowse() {
          // Seed the modal with the input's current value if it's an absolute
          // path. Otherwise let the server pick the first allowlist root.
          var v = input.value;
          var seed = (typeof v === 'string' && v.charAt(0) === '/') ? v : '';
          var url = seed ? '/api/browse?path=' + encodeURIComponent(seed) : '/api/browse';
          modal.hidden = false;
          // Issue the request directly via htmx.ajax. This bypasses HTMX's
          // attribute caching: setAttribute('hx-get', url) on an already-
          // initialized element is a no-op for the next trigger because HTMX
          // captured the original value at element processing time. htmx.ajax
          // takes the URL as a parameter and processes the response into
          // #browse-panel, so the seeded path is honored on every call. HTMX
          // automatically processes the swapped-in HTML, so subdir-navigation
          // inside the partial keeps working.
          htmx.ajax('GET', url, { target: '#browse-panel', swap: 'innerHTML' });
        };

        window.closeBrowse = function closeBrowse() {
          modal.hidden = true;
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

        // Update the selected-path display whenever the panel content changes.
        // The browse partial sets data-current-path on its outer wrapper; the
        // shell reads that attribute and mirrors it into the modal foot.
        var sel = document.getElementById('browse-selected-path');
        var panelHost = document.getElementById('browse-panel');
        if (sel && panelHost && typeof MutationObserver !== 'undefined') {
          var mo = new MutationObserver(function () {
            var inner = panelHost.querySelector('.browse-panel');
            sel.textContent = inner ? (inner.getAttribute('data-current-path') || '') : '';
          });
          mo.observe(panelHost, { childList: true, subtree: true });
        }

        // Close on background click + Esc.
        modal.addEventListener('click', function (e) {
          if (e.target === modal) closeBrowse();
        });
        document.addEventListener('keydown', function (e) {
          if (!modal.hidden && e.key === 'Escape') closeBrowse();
        });
      })();
      </script>`
    return c.html(layout({ title: 'Loop Dashboard', body }))
  })

  app.get('/tasks/list', (c) => {
    const tasks = deps.queries.listTasks()
    const iterCounts: Record<string, number> = {}
    for (const t of tasks) iterCounts[t.id] = deps.queries.listIterations(t.id).length
    // Emit the task list AND out-of-band fragments that refresh the topbar
    // summary chips and the sidebar's task count. HTMX picks up `hx-swap-oob`
    // on any element in the response and swaps it into the matching id
    // elsewhere on the page. Without these, creating a task or watching one
    // transition state would leave both counters frozen at page-load values
    // until a full reload.
    return c.html(
      taskListPartial(tasks, iterCounts) +
      `<div id="topbar-summary" hx-swap-oob="innerHTML">${renderTopBarSummaryInner(tasks)}</div>` +
      `<span id="tasklist-count" hx-swap-oob="innerHTML">${tasks.length}</span>`,
    )
  })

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
    if (!task) return c.html('<div class="detail-empty"><div class="detail-empty-card">Task not found.</div></div>', 404)
    const iterations = deps.queries.listIterations(id)
    return c.html(taskDetailPartial(task, iterations, snapshotEventId))
  })

  app.get('/tasks/:id/iterations', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.html('', 404)
    const iterations = deps.queries.listIterations(id)
    // Mirror the initial-render shape: when iterations is empty, return the
    // status-specific empty-state. Without this, a task that fails before
    // iteration_started would refresh the timeline to an empty fragment
    // (which then has no "Loop never started" hint to read).
    if (iterations.length === 0) {
      return c.html(renderIterationsEmpty(task))
    }
    return c.html(iterationsListPartial(iterations))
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
