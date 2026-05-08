import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { createApp } from '../../src/server/app.js'
import type { RecentProject } from '../../src/projects/discover.js'

// We thread `discoverProjects` through `createApp` (rather than building a
// standalone `uiRoutes` test harness) so the test exercises the same path
// production uses — including the global csrfGuard, which has bitten us
// before. The downside is a tiny bit more setup boilerplate; worth it.
function setup(opts: { recent?: readonly RecentProject[] } = {}) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const submitTask = (_id: string) => { /* noop */ }
  // Default to an explicit empty list so the test never reads the developer's
  // real ~/.claude/projects. Pass `recent` to inject specific entries.
  const discoverProjects = () => opts.recent ?? []
  const app = createApp({
    queries, bus, submitTask, loopsDir: '/tmp/loops-test',
    browseRoots: [],
    discoverProjects,
  })
  return { app, queries }
}

const sameOriginGet = (path: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    headers: { 'host': '127.0.0.1:4170' },
  })

describe('GET / — recent-projects datalist + Browse modal', () => {
  it('renders an empty <datalist id="recent-projects"> when no projects are discovered', async () => {
    const { app } = setup({ recent: [] })
    const res = await app.fetch(sameOriginGet('/'))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('<datalist id="recent-projects">')
    expect(html).toContain('</datalist>')
    // No <option> elements when the list is empty.
    expect(html).not.toMatch(/<datalist id="recent-projects">\s*<option/)
  })

  it('renders one <option value="..."> per discovered project', async () => {
    const { app } = setup({
      recent: [
        { cwd: '/Users/me/Code/foo', lastSeenAt: 2 },
        { cwd: '/Users/me/Code/bar', lastSeenAt: 1 },
      ],
    })
    const res = await app.fetch(sameOriginGet('/'))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('<option value="/Users/me/Code/foo"></option>')
    expect(html).toContain('<option value="/Users/me/Code/bar"></option>')
  })

  it('HTML-escapes path values inside <option value>', async () => {
    // Directory names can legally contain `&`. The datalist is server-rendered
    // via string concat, so escaping is the caller's responsibility — guard
    // against regressions where escapeHtml is dropped from the option emit.
    const { app } = setup({
      recent: [{ cwd: '/Users/me/Code/proj&"<bad>', lastSeenAt: 1 }],
    })
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // The raw chars must NOT appear in the option value attribute.
    expect(html).toContain('<option value="/Users/me/Code/proj&amp;&quot;&lt;bad&gt;"></option>')
    expect(html).not.toContain('<option value="/Users/me/Code/proj&"<bad>"></option>')
  })

  it('the workingDir input declares list="recent-projects"', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // Must reference the datalist id so the browser shows autocomplete suggestions.
    expect(html).toMatch(/<input[^>]+name="workingDir"[^>]+list="recent-projects"/)
  })

  it('renders the browse modal scaffolding (modal + panel ids, action buttons)', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('id="browse-modal"')
    expect(html).toContain('id="browse-panel"')
    // The Browse... button opens the modal via the inline JS hook.
    expect(html).toContain('onclick="openBrowse()"')
    // Modal action buttons.
    expect(html).toContain('onclick="closeBrowse()"')
    expect(html).toContain('onclick="selectBrowsedFolder()"')
  })

  it('does not prefetch /api/browse on page load (#browse-panel has no hx-get)', async () => {
    // Regression: a previous version had hx-get + hx-trigger on #browse-panel
    // so the panel would request /api/browse on page render. Worse, HTMX
    // captures hx-get at element processing time, so a later setAttribute
    // call to seed the path was a no-op — the modal always opened at the
    // first allowlist root. The fix uses htmx.ajax(GET, url, ...) directly,
    // so the panel is a passive container with no hx-get / hx-trigger.
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // Find the <div id="browse-panel"> opening tag and assert no hx-get.
    const panelMatch = html.match(/<div\s+id="browse-panel"[^>]*>/)
    expect(panelMatch).not.toBeNull()
    expect(panelMatch?.[0] ?? '').not.toContain('hx-get')
    expect(panelMatch?.[0] ?? '').not.toContain('hx-trigger')
  })

  it('openBrowse uses htmx.ajax to honor the seeded path on every call', async () => {
    // Regression pin: setAttribute('hx-get', url) on an already-processed
    // element does NOT change which URL the next HTMX trigger uses, because
    // HTMX captures the value at element init. We must call htmx.ajax with
    // the URL as a parameter to guarantee the seeded path is used.
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('htmx.ajax(\'GET\', url')
    // And the previous mechanism is gone:
    expect(html).not.toContain("htmx.trigger(modal, 'loadBrowse')")
  })

  it('does not 500 when discoverProjects throws (defense-in-depth)', async () => {
    // Discovery is already resilient (returns [] on missing ~/.claude/projects),
    // but if a future change ever lets an unexpected error escape, we want to
    // render the page without the datalist rather than 500.
    const sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = ON')
    const db = drizzle(sqlite, { schema })
    migrate(db, { migrationsFolder: './src/db/migrations' })
    const queries = makeQueries(db)
    const bus = createBus()
    const app = createApp({
      queries, bus, submitTask: () => {}, loopsDir: '/tmp/loops-test',
      browseRoots: [],
      discoverProjects: () => { throw new Error('discover blew up') },
    })
    const res = await app.fetch(sameOriginGet('/'))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('<datalist id="recent-projects">')
  })
})

describe('GET / — Phase B design markup', () => {
  // These tests pin the structural shape of the new design so future refactors
  // either preserve it or update these tests intentionally. Each assertion
  // captures a load-bearing piece of the design vocabulary (top bar, workspace
  // grid, status icon, task row attributes, form scaffold, summary chip).
  it('renders the app shell + top bar + workspace grid', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('class="app-shell"')
    expect(html).toContain('class="topbar"')
    expect(html).toContain('class="workspace"')
    expect(html).toContain('class="tasklist-col"')
    expect(html).toContain('class="detail-col"')
  })

  it('top bar always renders the done summary chip even when count is 0', async () => {
    // Done is the cumulative-converged counter — even on first run with zero
    // tasks the user should see "0 converged" so the location is stable.
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toMatch(/<span class="summary-chip" data-tone="done">/)
    // Number is wrapped in summary-chip-num for mono styling.
    expect(html).toMatch(/<span class="summary-chip-num">0<\/span> converged/)
  })

  it('top bar omits zero-count chips other than done', async () => {
    // Running / attention / failed chips appear only when the corresponding
    // count is non-zero — keeps the bar visually quiet on first run.
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).not.toContain('data-tone="running"')
    expect(html).not.toContain('data-tone="attention"')
    expect(html).not.toContain('data-tone="failed"')
  })

  it('top bar shows running chip when at least one task is running', async () => {
    const { app, queries } = setup()
    const t = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.markTaskRunning(t.id)
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('data-tone="running"')
  })

  it('renders the new-task form-card hidden by default', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // Form-card present but hidden so JS can show it on the New-task buttons.
    expect(html).toMatch(/<div id="new-task-form" class="form-card" hidden>/)
    // Trigger button (collapsed-state UI) is also present.
    expect(html).toContain('class="new-task-trigger"')
  })

  it('first-run empty state in the detail column when no tasks exist', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('class="detail-empty"')
    // First-run copy from the design.
    expect(html).toContain('File a task to start a loop')
  })

  it('"pick a task" empty state when tasks exist but none selected', async () => {
    const { app, queries } = setup()
    queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('class="detail-empty"')
    expect(html).toContain('Pick a task to watch it converge.')
  })
})

describe('GET /tasks/list — Phase B markup', () => {
  it('emits .task-row[data-status][data-selected="false"] for each task', async () => {
    const { app, queries } = setup()
    queries.createTask({ title: 'alpha', prompt: 'p', workingDir: '/tmp' })
    queries.createTask({ title: 'beta', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/tasks/list'))
    expect(res.status).toBe(200)
    const html = await res.text()
    // Both rows present with status + selection attributes (and data-task-id).
    // Regex tolerates attribute reordering — only the set must be present.
    const matches = html.match(/<div class="task-row"[^>]*data-selected="false"[^>]*data-status="pending"/g)
    expect(matches?.length).toBe(2)
    // Each row has a status-icon child driven by data-status.
    expect(html).toContain('<span class="status-icon" data-status="pending"')
  })

  it('emits .tasklist-empty when there are no tasks', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/tasks/list'))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('class="tasklist-empty"')
  })

  it('returns an OOB topbar-summary fragment so the chips refresh on poll', async () => {
    // Regression: the topbar's summary chips were rendered server-side at
    // page load and never refreshed, so creating a task or watching one
    // transition status left the chip counts frozen until a full reload.
    // Now /tasks/list emits an `id="topbar-summary" hx-swap-oob="innerHTML"`
    // fragment alongside the task list, which HTMX swaps into the matching
    // element in the topbar.
    const { app, queries } = setup()
    queries.createTask({ title: 'alpha', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/tasks/list'))
    const html = await res.text()
    expect(html).toMatch(/<div id="topbar-summary"[^>]+hx-swap-oob="innerHTML"/)
    // The OOB block contains a summary chip for the task we just created
    // (pending → no chip, but `done` chip is always rendered).
    expect(html).toContain('data-tone="done"')
  })

  it('returns an OOB tasklist-count fragment so the sidebar count refreshes', async () => {
    // Regression: the .tasklist-header span "Tasks N" was page-load-only,
    // so creating a task left it stale until a full reload.
    const { app, queries } = setup()
    queries.createTask({ title: 'alpha', prompt: 'p', workingDir: '/tmp' })
    queries.createTask({ title: 'beta', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/tasks/list'))
    const html = await res.text()
    expect(html).toMatch(/<span id="tasklist-count"[^>]+hx-swap-oob="innerHTML">2</)
  })

  it('emits data-task-id on each task-row so client-side selection survives polls', async () => {
    // Regression: the 5s poll re-renders all rows with data-selected="false".
    // Without data-task-id, the inline JS that re-applies selection after
    // htmx:afterSwap would have nothing to match against, and the active
    // row would lose its highlight every 5 seconds.
    const { app, queries } = setup()
    const t = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/tasks/list'))
    const html = await res.text()
    expect(html).toContain(`data-task-id="${t.id}"`)
  })
})

describe('iterationPartial — completed-with-empty-output not shown as running', () => {
  // Regression: a `!output` falsy check treated DB-stored empty stdout `''`
  // as "not produced yet" and showed the running shimmer + 'streaming' verb
  // on a terminal iteration. Use null/undefined check for "not produced".
  it('renders empty-string output as a completed (empty) pane, not as shimmer', async () => {
    const { iterationCard } = await import('../../src/server/views/iteration.js')
    // codexStatus='done' → iteration is terminal. Both outputs are '' (empty
    // but persisted) → NOT a shimmer state.
    const html = iterationCard({
      id: 'x', taskId: 't', index: 0,
      claudeInput: 'go',
      claudeOutput: '', codexInput: '', codexOutput: '',
      codexStatus: 'done',
      startedAt: 1, finishedAt: 2,
    } as never, true)
    expect(html).not.toContain('class="shimmer"')
    // Verb should reflect the terminal state, not 'implementing' / 'reviewing'.
    expect(html).toContain('wrote')
    expect(html).toContain('reviewed')
  })

  it('renders null output as the running shimmer (genuine in-flight)', async () => {
    const { iterationCard } = await import('../../src/server/views/iteration.js')
    const html = iterationCard({
      id: 'x', taskId: 't', index: 0,
      claudeInput: 'go',
      claudeOutput: null, codexInput: null, codexOutput: null,
      codexStatus: 'running',
      startedAt: 1, finishedAt: null,
    } as never, true)
    expect(html).toContain('class="shimmer"')
    expect(html).toContain('streaming')
  })

  it('renders Codex pane as queued (not reviewing) when codexInput is null', async () => {
    // Regression: while a new iteration is in the Claude phase, codexInput is
    // null and the codex pane used to render a "reviewing" shimmer even
    // though codex hadn't been launched. The phaseStarted flag (codexInput
    // != null) now gates the shimmer/verb to keep codex visibly queued.
    const { iterationCard } = await import('../../src/server/views/iteration.js')
    const html = iterationCard({
      id: 'x', taskId: 't', index: 0,
      claudeInput: 'go', claudeOutput: null,
      codexInput: null, codexOutput: null,
      codexStatus: null,
      startedAt: 1, finishedAt: null,
    } as never, true)
    // Claude pane: streaming (claudeInput set, claudeOutput null, status non-terminal).
    expect(html).toContain('streaming')
    expect(html).toContain('implementing')
    // Codex pane: queued (codexInput is null → phase not started).
    expect(html).not.toContain('reviewing')
    // Codex queued meta is the literal word "queued".
    expect(html.match(/queued/g)?.length ?? 0).toBeGreaterThan(0)
  })

  it('renders null output as a completed (empty) pane on a FAILED iteration', async () => {
    // Regression: a terminal `failed` status with null output (Claude exited
    // before Codex ran, or startup recovery marked a mid-flight row failed)
    // used to render as the running shimmer + 'implementing'/'reviewing'
    // verb forever. The shimmer is now gated on non-terminal status as well
    // as null output.
    const { iterationCard } = await import('../../src/server/views/iteration.js')
    const html = iterationCard({
      id: 'x', taskId: 't', index: 0,
      claudeInput: 'go',
      claudeOutput: null, codexInput: null, codexOutput: null,
      codexStatus: 'failed',
      startedAt: 1, finishedAt: 2,
    } as never, true)
    expect(html).not.toContain('class="shimmer"')
    expect(html).not.toContain('implementing')
    expect(html).not.toContain('reviewing')
    expect(html).toContain('wrote')
    expect(html).toContain('reviewed')
  })
})

describe('message banner — non-failed terminal statuses', () => {
  // Regression: the banner used to render every errorMessage with the failed
  // icon and "Loop aborted" title, even though needs_attention (cap reached)
  // and cancelled also persist a message via task.errorMessage.
  it('renders needs_attention with attention tone, not "Loop aborted"', async () => {
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const html = taskMetaPartial({
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'needs_attention' as const, maxIterations: 5,
      createdAt: 1, startedAt: 1, finishedAt: 2,
      errorMessage: 'Hit maxIterations (5) without convergence.',
    }, [])
    expect(html).toContain('data-tone="attention"')
    expect(html).toContain('Needs review')
    expect(html).not.toContain('Loop aborted')
    // Icon is the attention diamond, not the failed cross.
    expect(html).toMatch(/<span class="status-icon" data-status="needs_attention"/)
  })
  it('renders cancelled with cancelled tone', async () => {
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const html = taskMetaPartial({
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'cancelled' as const, maxIterations: 5,
      createdAt: 1, startedAt: 1, finishedAt: 2,
      errorMessage: 'queue_full at submit time',
    }, [])
    expect(html).toContain('data-tone="cancelled"')
    expect(html).toContain('Cancelled')
    expect(html).not.toContain('Loop aborted')
  })
  it('renders failed with the original "Loop aborted" treatment', async () => {
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const html = taskMetaPartial({
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'failed' as const, maxIterations: 5,
      createdAt: 1, startedAt: 1, finishedAt: 2,
      errorMessage: 'claude exit 1: auth error',
    }, [])
    expect(html).toContain('data-tone="failed"')
    expect(html).toContain('Loop aborted')
  })
})

describe('first-run welcome → has-tasks empty state', () => {
  // Regression: after the first POST /api/tasks succeeded, only #tasks
  // refreshed; #detail kept showing "File a task to start a loop". Now both
  // empty-state variants render server-side (one hidden) and a JS hook
  // toggles visibility on after-submit.
  it('renders both empty-state variants in #detail with appropriate hidden attrs', async () => {
    const { app } = setup({ recent: [] })
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // Both variants present in the DOM.
    expect(html).toMatch(/data-empty-variant="first-run"/)
    expect(html).toMatch(/data-empty-variant="has-tasks"/)
    // First-run is visible (no hidden attr); has-tasks is hidden by default
    // when there are 0 tasks.
    expect(html).toMatch(/data-empty-variant="first-run"\s*>/)
    expect(html).toMatch(/data-empty-variant="has-tasks"\s+hidden\s*>/)
  })
  it('renders the swap JS function (called from form after-submit)', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('window.swapDetailToHasTasksEmptyState')
    // The form's after-request hook calls it.
    expect(html).toContain('window.swapDetailToHasTasksEmptyState && window.swapDetailToHasTasksEmptyState()')
  })
})

describe('detail header — startedAt vs createdAt label', () => {
  // Regression: pending/cancelled-before-start tasks have startedAt=null but
  // we used to fall back to createdAt while still labeling it "started",
  // which falsely claimed queued/cancelled tasks had started.
  it('shows "filed" for tasks that have not started yet', async () => {
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const html = taskMetaPartial({
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'pending' as const, maxIterations: 5,
      createdAt: 1, startedAt: null, finishedAt: null,
      errorMessage: null,
    }, [])
    // Must render the "filed" span. Match on the actual <span> wrapper —
    // the word might appear in code comments.
    expect(html).toMatch(/<span>filed [^<]+<\/span>/)
    expect(html).not.toMatch(/<span>started [^<]+<\/span>/)
  })
  it('shows "started" once startedAt exists', async () => {
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const html = taskMetaPartial({
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'running' as const, maxIterations: 5,
      createdAt: 1, startedAt: 2, finishedAt: null,
      errorMessage: null,
    }, [])
    // Must render the "started" span (not the "filed" fallback). Comments in
    // the HTML can mention either word — match on the actual <span> wrapper.
    expect(html).toMatch(/<span>started [^<]+<\/span>/)
    expect(html).not.toMatch(/<span>filed [^<]+<\/span>/)
  })
})

describe('iterations region — terminal-event refresh + status-specific empty', () => {
  // Regression: when a pending task fails before iteration_started fires,
  // the timeline kept showing "Queued..." until the user reselected/reloaded.
  // Now: iterations region also refreshes on sse:task_finished and sse:error,
  // and /tasks/:id/iterations renders status-specific empty copy when the
  // list is empty (so the swap actually changes the visible text).
  it('iterations region subscribes to terminal SSE events', async () => {
    const { app, queries } = setup()
    const t = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet(`/tasks/${t.id}`))
    const html = await res.text()
    expect(html).toMatch(/id="iterations-[^"]+"[^>]+hx-trigger="[^"]*sse:task_finished/)
    expect(html).toMatch(/id="iterations-[^"]+"[^>]+hx-trigger="[^"]*sse:error/)
  })
  it('/tasks/:id/iterations returns status-specific empty when no iterations', async () => {
    const { app, queries } = setup()
    const t = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.markTaskFinished(t.id, 'failed', 'auth error')
    const res = await app.fetch(sameOriginGet(`/tasks/${t.id}/iterations`))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('class="iter-empty"')
    expect(html).toContain('Loop never started')
  })
})

describe('codex pane meta — uses isRunning, not status', () => {
  // Regression: during the normal codex phase (codexInput set, codexOutput
  // null, codexStatus null), the pane shimmer + verb correctly said
  // "reviewing" but the meta string fell through to "queued" because the
  // codex status was `pending`. Codex meta now tracks isRunning.
  it('codex pane meta is "reading" when codex is in flight', async () => {
    const { iterationCard } = await import('../../src/server/views/iteration.js')
    const html = iterationCard({
      id: 'x', taskId: 't', index: 0,
      claudeInput: 'go', claudeOutput: 'done',
      codexInput: 'review', codexOutput: null,
      codexStatus: null,
      startedAt: 1, finishedAt: null,
    } as never, true)
    // Codex pane is in-flight: shimmer present.
    expect(html).toContain('class="shimmer"')
    // Meta says "reading", not "queued".
    expect(html).toContain('reading')
  })
})

describe('browse modal — directory rows are keyboard-accessible', () => {
  // Regression: directory rows used to render as <div> with hx-get only,
  // which removed them from tab order and made Enter/Space ineffective.
  // Now they're <button> elements with the same hx-get wiring.
  it('renders directory entries as <button>, not <div>', async () => {
    const { join } = require('node:path') as typeof import('node:path')
    const { realpathSync, mkdirSync, mkdtempSync } = require('node:fs') as typeof import('node:fs')
    const { tmpdir } = require('node:os') as typeof import('node:os')
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'loop-browse-keyb-')))
    mkdirSync(join(tmp, 'subdir'))
    const sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = ON')
    const db = drizzle(sqlite, { schema })
    migrate(db, { migrationsFolder: './src/db/migrations' })
    const queries = makeQueries(db)
    const bus = createBus()
    const app = createApp({
      queries, bus, submitTask: () => {}, loopsDir: '/tmp/loops-test',
      browseRoots: [tmp],
    })
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(tmp)}`))
    const html = await res.text()
    // Directory row must be a button (keyboard accessible).
    expect(html).toMatch(/<button[^>]+class="modal-row"[^>]+data-dir="true"/)
    // And NOT a div with the same role.
    expect(html).not.toMatch(/<div\s+class="modal-row"\s+data-dir="true"/)
  })
})

describe('progress strip — active in-flight cell', () => {
  it('marks the latest null-status iteration on a running task as running', async () => {
    // Regression: createIteration leaves codexStatus null, so the active
    // cell rendered as 'pending' (gray) for the entire iteration. The fix
    // detects task.status === 'running' and treats the highest-index
    // iteration with null codexStatus as 'running' (animated pulse).
    const { taskMetaPartial } = await import('../../src/server/views/task-detail.js')
    const task = {
      id: 't', title: 'a', prompt: 'p', workingDir: '/tmp',
      status: 'running' as const, maxIterations: 5,
      createdAt: 1, startedAt: 1, finishedAt: null, errorMessage: null,
    }
    const iters = [
      { id: 'i0', taskId: 't', index: 0, claudeInput: 'a', claudeOutput: 'a', codexInput: 'b', codexOutput: 'b', codexStatus: 'done' as const, startedAt: 1, finishedAt: 2 },
      { id: 'i1', taskId: 't', index: 1, claudeInput: 'a', claudeOutput: null, codexInput: null, codexOutput: null, codexStatus: null, startedAt: 3, finishedAt: null },
    ]
    const html = taskMetaPartial(task, iters)
    // Cell 0 = done (terminal status preserved).
    expect(html).toMatch(/<span class="progress-strip-cell" data-status="done"/)
    // Cell 1 = running (the fix). Without it, this would be 'pending'.
    expect(html).toMatch(/<span class="progress-strip-cell" data-status="running"/)
  })
})

describe('GET / — form auto-derives title when blank', () => {
  // Regression: the form labels Title as "(optional)" with placeholder
  // "Auto-derived from prompt", but POST /api/tasks validates title.min(1).
  // Submitting blank used to silently 400. The htmx:config-request hook
  // now derives a title from the prompt when the title field is empty.
  it('emits the htmx:config-request hook on the form', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    // The hook must be wired and reference both `title` and `prompt`.
    expect(html).toContain('hx-on::config-request=')
    const formMatch = html.match(/<form[^>]+id="new-task-form-el"[^>]*>/)
    expect(formMatch).not.toBeNull()
    expect(formMatch?.[0] ?? '').toContain('config-request')
  })

  it('renders the whitespace-collapse regex as /\\s+/g (not /s+/g)', async () => {
    // Regression: a TypeScript string literal silently consumes the
    // backslash in `\s`, so the source `/\s+/g` renders to the browser as
    // `/s+/g` — which collapses runs of the letter `s` instead of
    // whitespace, and "Fix tests" auto-derives to "Fix te t". The fix
    // doubles the backslash in the source so the rendered string contains
    // a literal backslash.
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/'))
    const html = await res.text()
    expect(html).toContain('/\\s+/g')
    // And the buggy form must NOT appear:
    expect(html).not.toContain('/s+/g')
  })
})
