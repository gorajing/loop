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
 * the allowlisted root that contains it.
 *
 * Layout uses the design's `.crumbs` + `.modal-row` shape:
 *  - Breadcrumbs: clickable for root + descendants above the leaf, plain text
 *    for segments above the root and the leaf itself. The leaf carries
 *    data-current="true" so it picks up the bold "you are here" styling.
 *  - Subdirectory rows: `<div class="modal-row" data-dir="true">` with an
 *    icon, name, and arrow. Each row has hx-get to navigate into itself.
 *
 * The selected-path is shown in the modal foot (rendered in ui.ts), so this
 * partial just exposes `data-current-path` on the outer wrapper for the
 * MutationObserver in ui.ts to pick up.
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
  // Special case: matchingRoot === '/' (filesystem root). With root='/',
  // segs from currentPath strips the leading slash and produces 0..N entries.
  // A path of just '/' yields an empty segs array, which would render an
  // empty breadcrumb — leaving no visible "you're at the root" indicator and
  // no way back from descendants. Always emit a leading '/' crumb in that
  // case: it's the leaf when currentPath === '/', otherwise clickable to
  // navigate back.
  if (matchingRoot === sep) {
    if (currentPath === sep) {
      // Same accessibility rationale as the leaf case below: a button
      // without hx-get is focusable-but-inert, so render the current `/`
      // crumb as a span that sits outside the tab order.
      crumbs.push(`<span class="crumb" data-current="true">/</span>`)
    } else {
      crumbs.push(
        `<button type="button" class="crumb"`
          + ` hx-get="/api/browse?path=${pathQuery(sep)}"`
          + ` hx-target="#browse-panel" hx-swap="innerHTML">/</button>`,
      )
    }
  }
  let accum = ''
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    accum += sep + seg
    const isLeaf = i === segs.length - 1
    const isAboveRoot = i < rootDepth - 1
    const escapedSeg = escapeHtml(seg)
    // Separator between crumbs. With matchingRoot==='/', we emitted a leading
    // '/' crumb above; subsequent segments need separators too. Without
    // matchingRoot==='/', segments only need separators between themselves.
    if (matchingRoot === sep || i > 0) crumbs.push(`<span class="crumb-sep">/</span>`)
    if (isAboveRoot) {
      // Above-the-root segments: plain non-clickable text. We still wrap in
      // a span so the styling is uniform with sibling crumbs.
      crumbs.push(`<span class="crumb" style="cursor: default; pointer-events: none">${escapedSeg}</span>`)
    } else if (isLeaf) {
      // Current leaf: <span>, NOT <button>. The button form would be
      // focusable but does nothing on Enter/Space (no hx-get), and the
      // hover styles would mislead the user into thinking it's actionable.
      // <span> sits naturally outside the tab order.
      crumbs.push(`<span class="crumb" data-current="true">${escapedSeg}</span>`)
    } else {
      crumbs.push(
        `<button type="button" class="crumb"`
          + ` hx-get="/api/browse?path=${pathQuery(accum)}"`
          + ` hx-target="#browse-panel" hx-swap="innerHTML">${escapedSeg}</button>`,
      )
    }
  }
  const breadcrumbHtml = crumbs.join('')

  // Subdirectory rows. Each row navigates into itself via hx-get on click.
  const subdirsHtml = children.length === 0
    ? `<div class="modal-row" style="cursor: default; color: var(--color-text-faint); font-style: italic">
         <span class="icon">·</span>
         <span class="name">(no subdirectories)</span>
         <span></span>
       </div>`
    : children.map((name) => {
        // Avoid emitting `//foo` if currentPath happens to be `/`.
        const childPath = currentPath === sep ? sep + name : currentPath + sep + name
        const escapedName = escapeHtml(name)
        // <button> instead of <div>: keeps the row in tab order and lets
        // Enter/Space activate navigation. Earlier markup used a <div> with
        // hx-get only, which made the modal unreachable for keyboard-only
        // users (the modal could open but you couldn't drill into folders).
        // CSS for .modal-row already strips button defaults (background,
        // border, font) so the visual treatment is identical.
        return `<button type="button" class="modal-row" data-dir="true"`
          + ` hx-get="/api/browse?path=${pathQuery(childPath)}"`
          + ` hx-target="#browse-panel" hx-swap="innerHTML">`
          + `<span class="icon">&#9656;</span>`
          + `<span class="name">${escapedName}/</span>`
          + `<span class="arrow">&rarr;</span>`
          + `</button>`
      }).join('')

  return `<div class="browse-panel" data-current-path="${escapeHtml(currentPath)}">`
    + `<div class="crumbs">${breadcrumbHtml}</div>`
    + `<div class="modal-body">${subdirsHtml}</div>`
    + `</div>`
}

function emptyMessage(text: string): string {
  return `<div class="browse-panel" data-current-path="">`
    + `<div class="crumbs"></div>`
    + `<div class="modal-body">`
    + `<div class="modal-row" style="cursor: default; color: var(--color-text-faint); font-style: italic">`
    + `<span class="icon">·</span>`
    + `<span class="name">${escapeHtml(text)}</span>`
    + `<span></span>`
    + `</div>`
    + `</div>`
    + `</div>`
}
