import { Hono } from 'hono'
import { readdirSync, statSync, realpathSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import { escapeHtml } from '../views/task-list.js'

export interface BrowseRoutesDeps {
  /**
   * Canonical (realpathSync.native'd) absolute paths the user is allowed to
   * browse under. Roots are pre-canonicalized at startup so the per-request
   * comparison can be a pure string-prefix check (no extra fs access).
   */
  browseRoots: string[]
}

/**
 * Server-side folder picker. The route renders an HTML partial — breadcrumb +
 * subdir list — that the modal in the create-task UI swaps via HTMX. The route
 * is mounted under `/api/*`, so it inherits the global CSRF guard
 * (Sec-Fetch-Site + Origin + Host header DNS-rebinding check).
 *
 * Path-traversal defense:
 *   1. realpathSync.native(requested) follows symlinks AND resolves `..`. So
 *      `/Users/jinchoi/Code/loop/../../../../etc` becomes `/private/etc` and
 *      `<root>/symlink-to-etc` becomes `/private/etc` — both fall outside any
 *      root and get rejected.
 *   2. The resolved path must be EQUAL to a root, OR start with `<root>/` —
 *      raw startsWith would let `/foo/Code-extra` slip past `/foo/Code`.
 *
 * Why we don't trust the unresolved path: if we just normalized via
 * path.resolve(), a symlink inside an allowed root pointing outside would still
 * pass — the linked-target read is what the FS actually returns to a directory
 * listing, so the only correct check is on the realpath'd target.
 */
export function browseRoutes(deps: BrowseRoutesDeps) {
  const app = new Hono()

  app.get('/', (c) => {
    const requested = c.req.query('path')
    // Empty / missing path → use the first configured root (the modal opens
    // with no path and expects the server to pick a sensible starting point).
    if (requested === undefined || requested === '') {
      const first = deps.browseRoots[0]
      if (first === undefined) {
        return c.html(emptyMessage('No browse roots configured.'))
      }
      return c.html(renderBrowsePartial(first, first))
    }

    if (!requested.startsWith('/')) {
      return c.json({ error: 'path must be absolute' }, 400)
    }

    let canonical: string
    try {
      canonical = realpathSync.native(requested)
    } catch {
      return c.json({ error: 'not found' }, 404)
    }

    const matchingRoot = deps.browseRoots.find((root) => isUnderRoot(canonical, root))
    if (matchingRoot === undefined) {
      return c.json({ error: 'path is outside the configured browse roots' }, 403)
    }

    let stat: import('node:fs').Stats
    try {
      stat = statSync(canonical)
    } catch {
      return c.json({ error: 'not found' }, 404)
    }
    if (!stat.isDirectory()) {
      return c.json({ error: 'path is not a directory' }, 400)
    }

    return c.html(renderBrowsePartial(canonical, matchingRoot))
  })

  return app
}

function isUnderRoot(p: string, root: string): boolean {
  if (p === root) return true
  // Special case: when root canonicalizes to the filesystem root (`/`), every
  // absolute path is under it. Without this, `root + sep` becomes `//` and
  // descendants like `/Users` correctly start with `/` but NOT with `//`,
  // so every child navigation would 403 even though the root listing renders.
  if (root === sep) return p.startsWith(sep)
  return p.startsWith(root + sep)
}

/**
 * Build a `?path=...` query string fragment safe to embed in an HTML attribute.
 * URL-encode the path FIRST so reserved query characters in directory names
 * (`&`, `#`, `?`, `+`, `%`, etc.) round-trip correctly through the browser's
 * query-string parser. Then HTML-escape the result for attribute insertion —
 * post-encoding the chars are alnum + `%` + safe punctuation, so escapeHtml
 * is a no-op in practice but kept for defense in depth.
 *
 * Without URL-encoding, a folder named `foo&bar` would emit
 * `hx-get="/api/browse?path=/x/foo&bar"`, which the browser parses as
 * path=/x/foo plus a separate `bar` parameter — navigation lands at the
 * wrong path or 403/404 depending on what `/x/foo` resolves to.
 */
function pathQuery(absolutePath: string): string {
  return escapeHtml(encodeURIComponent(absolutePath))
}

/**
 * Render the browse panel partial for `currentPath`, where `matchingRoot` is
 * the allowlisted root that contains it. The breadcrumb shows segments above
 * the root as plain text (so the user cannot click their way out of the
 * allowlist), root + descendant segments above the leaf as clickable buttons,
 * and the leaf as plain text.
 */
function renderBrowsePartial(currentPath: string, matchingRoot: string): string {
  // Subdirectories only, sorted, dotfiles filtered.
  let children: string[]
  try {
    children = readdirSync(currentPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b))
  } catch {
    children = []
  }

  // Breadcrumb. Path segments split on sep. Index of the root's leaf segment
  // tells us which segments are "above the root" (un-clickable plain text).
  const segs = currentPath.split(sep).filter((s) => s.length > 0)
  const rootSegs = matchingRoot.split(sep).filter((s) => s.length > 0)
  const rootDepth = rootSegs.length // number of segments matchingRoot itself occupies

  const crumbs: string[] = []
  let accum = ''
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    accum += sep + seg
    const isLeaf = i === segs.length - 1
    // Segments STRICTLY above the root are not clickable: index < rootDepth - 1
    // means the segment is a parent of the root segment itself. Index ===
    // rootDepth - 1 is the root segment, which IS clickable when it isn't the
    // current leaf.
    const isAboveRoot = i < rootDepth - 1
    const escapedSeg = escapeHtml(seg)
    if (isAboveRoot || isLeaf) {
      crumbs.push(`<span>${escapedSeg}</span>`)
    } else {
      crumbs.push(
        `<button type="button" class="text-blue-400 hover:underline"`
          + ` hx-get="/api/browse?path=${pathQuery(accum)}"`
          + ` hx-target="#browse-panel" hx-swap="innerHTML">${escapedSeg}</button>`,
      )
    }
  }
  const breadcrumbHtml = crumbs.join(' / ')

  // Up button: only when we're not already at the matching root. Stops the
  // user from navigating above the allowlist boundary.
  let upButton = ''
  if (currentPath !== matchingRoot) {
    const parent = dirname(currentPath)
    upButton =
      `<button type="button" class="text-zinc-400 hover:text-zinc-100 mb-2"`
      + ` hx-get="/api/browse?path=${pathQuery(parent)}"`
      + ` hx-target="#browse-panel" hx-swap="innerHTML">&uarr; Up</button>`
  }

  const subdirsHtml = children.length === 0
    ? `<li class="text-zinc-500 italic">(no subdirectories)</li>`
    : children.map((name) => {
        // Avoid emitting `//foo` if currentPath happens to be `/`.
        const childPath = currentPath === sep ? sep + name : currentPath + sep + name
        const escapedName = escapeHtml(name)
        return `<li>`
          + `<button type="button" class="block w-full text-left px-2 py-1 hover:bg-zinc-800 rounded"`
          + ` hx-get="/api/browse?path=${pathQuery(childPath)}"`
          + ` hx-target="#browse-panel" hx-swap="innerHTML">${escapedName}/</button>`
          + `</li>`
      }).join('')

  return `<div class="browse-panel" data-current-path="${escapeHtml(currentPath)}">`
    + `<div class="text-xs text-zinc-400 mb-2">${breadcrumbHtml}</div>`
    + `${upButton}`
    + `<ul class="space-y-1 max-h-64 overflow-y-auto">${subdirsHtml}</ul>`
    + `</div>`
}

function emptyMessage(text: string): string {
  return `<div class="browse-panel text-zinc-500 italic p-3">${escapeHtml(text)}</div>`
}
