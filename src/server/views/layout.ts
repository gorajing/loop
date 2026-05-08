// Note on script/CSS choices:
// - htmx 2.x core + htmx-ext-sse: the OFFICIAL SSE extension as a separate package on
//   unpkg (htmx 2 split extensions out; the old /dist/ext/sse.js path does NOT serve in v2).
//   We pin both versions AND use Subresource Integrity (SRI) hashes so a CDN compromise
//   or DNS hijack can't silently swap the script. Mismatch → browser refuses to execute.
//   SRI hashes are correct for the pinned versions below — bump together if you upgrade.
//   (Generate with: curl -s URL | openssl dgst -sha384 -binary | openssl base64 -A)
//
// - Tailwind: VENDORED locally. We previously loaded cdn.tailwindcss.com (Play CDN)
//   which publishes no stable SRI hashes — that script ran with the dashboard's
//   origin and could trivially POST tasks (which spawn Claude/Codex with the user's
//   environment). A compromised or modified CDN response would bypass every other
//   protection (Host-header check, CSRF guard) we added. Now: src/styles/app.css
//   is compiled to public/app.css by the css:build script and served from /app.css
//   by the dashboard itself. Same origin, no third-party trust.
//
// - body wrapper: Phase B switches from a centered max-w wrapper to a full-bleed
//   `.app-shell` grid. Routes that need the top bar (the home page) emit it as
//   part of `body`; partials (e.g. /tasks/list) emit just the inner HTML and the
//   .app-shell wrapper is a no-op for them.
export function layout(opts: { title: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${opts.title}</title>
  <link rel="stylesheet" href="/app.css" />
  <script src="https://unpkg.com/htmx.org@2.0.4/dist/htmx.min.js"
          integrity="sha384-HGfztofotfshcF7+8n44JQL2oJmowVChPTg48S+jvZoztPfvwD79OC/LTtG6dMp+"
          crossorigin="anonymous"></script>
  <script src="https://unpkg.com/htmx-ext-sse@2.2.2/sse.js"
          integrity="sha384-fw+eTlCc7suMV/1w/7fr2/PmwElUIt5i82bi+qTiLXvjRXZ2/FkiTNA/w0MhXnGI"
          crossorigin="anonymous"></script>
</head>
<body>
  <div class="app-shell">${opts.body}</div>
</body>
</html>`
}
