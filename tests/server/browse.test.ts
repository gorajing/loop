import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { createApp } from '../../src/server/app.js'

// Build a minimal app with a configurable browseRoots list.
function setup(opts: { browseRoots: string[] }) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const submitTask = (_id: string) => { /* noop for browse tests */ }
  const app = createApp({
    queries, bus, submitTask, loopsDir: '/tmp/loops-test',
    browseRoots: opts.browseRoots,
  })
  return { app, queries, bus }
}

const sameOriginGet = (path: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    headers: { 'host': '127.0.0.1:4170' },
  })

describe('GET /api/browse', () => {
  let tmp: string
  let root: string // canonical (realpath'd) root we register with browseRoots

  beforeEach(() => {
    // mkdtempSync on macOS returns a path under /var/folders that's itself
    // behind /private — realpath resolves the symlink. We canonicalize here so
    // the roots we hand to the app match what realpathSync.native will return
    // for paths inside it.
    tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'loop-browse-')))
    root = tmp

    // Build a tree:
    //   <root>/sub-a/         (dir)
    //   <root>/sub-b/         (dir)
    //   <root>/sub-a/inner/   (dir)
    //   <root>/.hidden/       (dir, should be filtered)
    //   <root>/regular-file   (file, should never appear in listing)
    //   <root>/symlink-to-etc (symlink to /etc, must resolve outside root → 403)
    //   <sibling>/escape/     (dir we'll attempt to escape into via ..)
    mkdirSync(join(root, 'sub-a', 'inner'), { recursive: true })
    mkdirSync(join(root, 'sub-b'), { recursive: true })
    mkdirSync(join(root, '.hidden'), { recursive: true })
    writeFileSync(join(root, 'regular-file'), 'hello')
    // Symlink pointing outside the root.
    symlinkSync('/etc', join(root, 'symlink-to-etc'))
    // Sibling directory outside the root, used to validate path-traversal escape.
    const sibling = join(dirname(root), `${root.split('/').pop()}-escape-target`)
    mkdirSync(sibling, { recursive: true })
  })

  afterEach(() => {
    if (tmp) {
      try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
      const sibling = join(dirname(tmp), `${tmp.split('/').pop()}-escape-target`)
      try { rmSync(sibling, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  it('200: lists subdirs under a registered root, alphabetically, dotfiles filtered', async () => {
    const { app } = setup({ browseRoots: [root] })
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(root)}`))
    expect(res.status).toBe(200)
    const html = await res.text()
    // Subdirs present, alphabetically (sub-a before sub-b)
    expect(html).toContain('sub-a/')
    expect(html).toContain('sub-b/')
    expect(html.indexOf('sub-a/')).toBeLessThan(html.indexOf('sub-b/'))
    // Files NOT present
    expect(html).not.toContain('regular-file')
    // Dotfiles NOT present
    expect(html).not.toContain('.hidden')
    // Hidden input or data attribute holds the canonical current path.
    expect(html).toContain(root)
  })

  it('200: navigates into a subdirectory', async () => {
    const { app } = setup({ browseRoots: [root] })
    const subaPath = join(root, 'sub-a')
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(subaPath)}`))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('inner/')
  })

  it('200: empty path falls back to first allowlist root', async () => {
    const { app } = setup({ browseRoots: [root] })
    const res = await app.fetch(sameOriginGet(`/api/browse`))
    expect(res.status).toBe(200)
    const html = await res.text()
    // Should be browsing the root: subdirs visible.
    expect(html).toContain('sub-a/')
  })

  it('403: path outside all allowlist roots', async () => {
    const { app } = setup({ browseRoots: [root] })
    // /etc exists everywhere; it's outside our tmp root.
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent('/etc')}`))
    expect(res.status).toBe(403)
  })

  it('404: path does not exist', async () => {
    const { app } = setup({ browseRoots: [root] })
    const ghost = join(root, 'does-not-exist')
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(ghost)}`))
    expect(res.status).toBe(404)
  })

  it('400: path is a file, not a directory', async () => {
    const { app } = setup({ browseRoots: [root] })
    const filePath = join(root, 'regular-file')
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(filePath)}`))
    expect(res.status).toBe(400)
  })

  it('400: path is not absolute', async () => {
    const { app } = setup({ browseRoots: [root] })
    const res = await app.fetch(sameOriginGet(`/api/browse?path=relative/path`))
    expect(res.status).toBe(400)
  })

  it('403: path-traversal via .. that resolves OUTSIDE the allowlist root', async () => {
    const { app } = setup({ browseRoots: [root] })
    // Resolves to <sibling>-escape-target which exists but is NOT under root.
    const sibling = join(dirname(root), `${root.split('/').pop()}-escape-target`)
    const traversal = `${root}/../${sibling.split('/').pop()}`
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(traversal)}`))
    expect(res.status).toBe(403)
  })

  it('403: symlink inside the root that points outside the root', async () => {
    const { app } = setup({ browseRoots: [root] })
    // The link target /etc is outside any test root. realpathSync follows the
    // symlink, so the canonicalized path is /private/etc and falls outside root.
    const linked = join(root, 'symlink-to-etc')
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(linked)}`))
    expect(res.status).toBe(403)
  })

  it('breadcrumb: at the root, parent segments are not clickable buttons', async () => {
    const { app } = setup({ browseRoots: [root] })
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(root)}`))
    expect(res.status).toBe(200)
    const html = await res.text()
    // For the root path, only the leaf segment is non-clickable; segments
    // above the root should be present as plain text (spans), not as buttons
    // pointing OUTSIDE the root via hx-get.
    // Root is e.g. /private/var/folders/.../loop-browse-XXXX (after realpath).
    // Any breadcrumb hx-get must point to a path that begins with `root` itself
    // (we only allow drilling into descendants of root, not above it).
    const hxGets = Array.from(html.matchAll(/hx-get="\/api\/browse\?path=([^"]+)"/g)).map(m => decodeURIComponent(m[1]!))
    for (const target of hxGets) {
      const isUnderRoot = target === root || target.startsWith(root + '/')
      expect(isUnderRoot, `breadcrumb hx-get target ${target} escapes the root ${root}`).toBe(true)
    }
  })

  it('breadcrumb: deep child shows segments above the root as plain text', async () => {
    const { app } = setup({ browseRoots: [root] })
    const deep = join(root, 'sub-a', 'inner')
    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(deep)}`))
    expect(res.status).toBe(200)
    const html = await res.text()
    // Every clickable hx-get must point at path inside root.
    const hxGets = Array.from(html.matchAll(/hx-get="\/api\/browse\?path=([^"]+)"/g)).map(m => decodeURIComponent(m[1]!))
    for (const target of hxGets) {
      const isUnderRoot = target === root || target.startsWith(root + '/')
      expect(isUnderRoot, `breadcrumb/up button ${target} escapes the root`).toBe(true)
    }
    // Sub-a should be a clickable breadcrumb segment to <root>/sub-a.
    expect(hxGets).toContain(join(root, 'sub-a'))
  })

  it('renders a placeholder when no browseRoots are configured and path is missing', async () => {
    const { app } = setup({ browseRoots: [] })
    const res = await app.fetch(sameOriginGet(`/api/browse`))
    expect(res.status).toBe(200) // empty placeholder, not an error
    const html = await res.text()
    expect(html.toLowerCase()).toContain('no browse roots')
  })

  it('accepts descendants when the configured root is filesystem root `/`', async () => {
    // Regression: isUnderRoot did `root + sep` then prefix-matched, so when
    // root is "/", root + sep = "//" and descendants like "/Users" failed the
    // check even though they were obviously under "/". The special case now
    // makes every absolute path pass when root is "/".
    const { app } = setup({ browseRoots: ['/'] })
    // Listing `/` itself should succeed.
    const rootRes = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent('/')}`))
    expect(rootRes.status).toBe(200)
    // A descendant we can rely on existing on macOS / Linux: the test tmp dir.
    const desc = root // already canonicalized to a real existing path under /
    const descRes = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(desc)}`))
    expect(descRes.status).toBe(200)
  })

  it('URL-encodes path query values for directory names with reserved chars (& # ? + %)', async () => {
    // Regression: directory names can legally contain `&`, `#`, `?`, `+`, `%`.
    // If we'd embedded the raw path into hx-get="/api/browse?path=...", the
    // browser would parse e.g. `path=/x/foo&bar` as path=/x/foo plus a separate
    // bar parameter, navigation lands at the wrong path. The fix uses
    // encodeURIComponent before HTML escaping. Pin both the rendering AND that
    // a follow-up navigation with the encoded path resolves correctly.
    const trickyName = 'a&b c%d#e+f'
    mkdirSync(join(root, trickyName))
    const { app } = setup({ browseRoots: [root] })

    const res = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(root)}`))
    expect(res.status).toBe(200)
    const html = await res.text()
    // Listing must render the displayed name HTML-escaped (note: `&` becomes
    // `&amp;` in display text, but the query string in hx-get must be
    // percent-encoded — those are different escapings).
    expect(html).toContain('a&amp;b c%d#e+f') // display text is HTML-escaped
    // The hx-get attribute must contain the percent-encoded form. Look for the
    // encoded segment characters: `%26` (&), `%23` (#), `%2B` (+).
    const childAbsolute = join(root, trickyName)
    const expectedQuery = encodeURIComponent(childAbsolute)
    expect(html).toContain(`hx-get="/api/browse?path=${expectedQuery}"`)

    // Now follow-navigate using the encoded path — the route must decode and
    // resolve correctly to the same directory.
    const res2 = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(childAbsolute)}`))
    expect(res2.status).toBe(200)
    const html2 = await res2.text()
    expect(html2).toContain(`data-current-path="${childAbsolute.replaceAll('&', '&amp;')}"`)
  })

  it('emits a clickable / crumb when matchingRoot is the filesystem root', async () => {
    // Regression: with LOOP_BROWSE_ROOTS=/, currentPath='/' had no path
    // segments → empty breadcrumb → no visible "you're at root" indicator
    // and no way back from descendants. Always emit a leading / crumb when
    // the matching root is /.
    const { app } = setup({ browseRoots: ['/'] })
    // Listing / itself: the / crumb is the leaf (data-current="true"), rendered
    // as a <span> NOT a <button> — non-actionable leaves shouldn't be focusable
    // (a focusable-but-inert button is misleading + an accessibility bug).
    const rootRes = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent('/')}`))
    expect(rootRes.status).toBe(200)
    const rootHtml = await rootRes.text()
    expect(rootHtml).toMatch(/<span[^>]+class="crumb"[^>]+data-current="true"[^>]*>\/<\/span>/)

    // Listing a descendant under /: the / crumb is now clickable to navigate
    // back, AND the descendant segment is the leaf.
    const descRes = await app.fetch(sameOriginGet(`/api/browse?path=${encodeURIComponent(root)}`))
    expect(descRes.status).toBe(200)
    const descHtml = await descRes.text()
    // / crumb is a clickable hx-get back to /.
    expect(descHtml).toMatch(/<button[^>]+class="crumb"[^>]+hx-get="\/api\/browse\?path=%2F"[^>]*>\/<\/button>/)
  })
})
