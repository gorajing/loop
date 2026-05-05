import { Hono } from 'hono'
import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import { tasksRoutes } from './routes/tasks.js'
import { eventsRoutes } from './routes/events.js'
import { uiRoutes } from './routes/ui.js'
import { config } from '../config.js'

export interface AppDeps {
  queries: Queries
  bus: Bus
  loopsDir: string
  // Throws QueueFullError synchronously if at capacity; never returns a rejected promise.
  submitTask: (id: string) => void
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
  app.use('/api/*', csrfGuard)
  app.route('/api/tasks', tasksRoutes({
    queries: deps.queries,
    submitTask: deps.submitTask,
  }))
  app.route('/api/tasks', eventsRoutes({ queries: deps.queries, bus: deps.bus }))
  app.get('/api/health', (c) => c.json({ ok: true }))
  // UI routes: not protected by csrfGuard (GET-only HTML pages). Host-header DNS-rebinding
  // check applies only to /api/*. An attacker could render the UI page under their own
  // hostname via DNS rebinding, but cannot POST tasks: /api/* is protected by csrfGuard.
  app.route('/', uiRoutes({ queries: deps.queries }))
  return app
}
