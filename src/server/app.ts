import { Hono } from 'hono'
import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import type { RecentProject } from '../projects/discover.js'
import { tasksRoutes } from './routes/tasks.js'
import { eventsRoutes } from './routes/events.js'
import { uiRoutes } from './routes/ui.js'
import { browseRoutes } from './routes/browse.js'
import { config } from '../config.js'

export interface AppDeps {
  queries: Queries
  bus: Bus
  loopsDir: string
  // Throws QueueFullError synchronously if at capacity; never returns a rejected promise.
  submitTask: (id: string) => void
  /**
   * Canonical absolute paths the /api/browse route is allowed to list under.
   * Empty array is allowed — the route returns a "no roots configured" message
   * rather than 500. The caller (index.ts at startup) is responsible for
   * realpath-canonicalizing roots before passing them in.
   */
  browseRoots: string[]
  /**
   * Override the recent-projects discovery used by the home page's <datalist>.
   * Tests pass a stub so the dashboard doesn't depend on the developer's
   * actual ~/.claude/projects directory. Production omits it; uiRoutes
   * defaults to the real discoverRecentProjects().
   */
  discoverProjects?: () => readonly RecentProject[]
}

// CSRF guard + DNS-rebinding defense for state-changing methods.
//
// Two attack classes to defend against:
//   1. Classic CSRF: a malicious webpage user has open POSTs to 127.0.0.1:PORT.
//      Defense: check Sec-Fetch-Site / Origin against our allowlist.
//   2. DNS rebinding: attacker.com first resolves to attacker IP (loads scripts),
//      then re-resolves to 127.0.0.1; the browser still treats requests as
//      same-origin (matching the URL) but they reach our service. Sec-Fetch-Site
//      and Origin are NOT sufficient — both reflect the page URL, which would
//      still be attacker.com. Defense: validate the HTTP Host header is a name
//      we expect (127.0.0.1 or localhost), since DNS-rebinding requests carry
//      the attacker's hostname in Host.
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${config.port}`,
  `http://localhost:${config.port}`,
])
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${config.port}`,
  `localhost:${config.port}`,
])

async function csrfGuard(c: any, next: any) {
  // Host validation runs on EVERY method (GETs too) — DNS-rebinding GETs can leak
  // task data even if they can't mutate.
  const host = c.req.header('host')
  if (!host || !ALLOWED_HOSTS.has(host)) {
    return c.json({ error: 'invalid host header (DNS rebinding defense)' }, 403)
  }

  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next()
  const sfs = c.req.header('sec-fetch-site')
  if (sfs === 'same-origin' || sfs === 'none') return next()
  const origin = c.req.header('origin')
  if (origin && ALLOWED_ORIGINS.has(origin)) return next()
  return c.json({ error: 'cross-origin requests are not allowed' }, 403)
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()
  // csrfGuard runs on EVERY route (UI included). The Host-header DNS-rebinding check
  // is the load-bearing protection for GET-only UI routes that expose task data
  // (prompts, working dirs, iteration outputs, errorMessage). Without it, an attacker
  // could DNS-rebind their domain to 127.0.0.1 and read task contents from the rendered
  // HTML — even though POST is blocked by the same-origin/origin check below, a leak
  // via GET is just as bad. The same-origin/origin check fires only for non-safe methods,
  // so applying csrfGuard globally has no impact on UI GETs beyond the Host check.
  app.use('*', csrfGuard)
  app.route('/api/tasks', tasksRoutes({
    queries: deps.queries,
    submitTask: deps.submitTask,
  }))
  app.route('/api/tasks', eventsRoutes({ queries: deps.queries, bus: deps.bus }))
  app.route('/api/browse', browseRoutes({ browseRoots: deps.browseRoots }))
  app.get('/api/health', (c) => c.json({ ok: true }))
  // exactOptionalPropertyTypes: only set discoverProjects when explicitly
  // provided. Spreading undefined into the object would fail the `() => ...`
  // type check on the property, even though it's marked optional.
  app.route('/', uiRoutes(
    deps.discoverProjects
      ? { queries: deps.queries, discoverProjects: deps.discoverProjects }
      : { queries: deps.queries },
  ))
  return app
}
