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
