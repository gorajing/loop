// Note on script choices:
// - htmx 2.x core + htmx-ext-sse: the OFFICIAL SSE extension as a separate package on
//   unpkg (htmx 2 split extensions out; the old /dist/ext/sse.js path does NOT serve in v2).
// - Tailwind via Play CDN is acceptable for a localhost dev tool.
//
// CDN trust: this dashboard is privileged (can spawn CLIs in arbitrary working dirs).
// We pin both versions AND use Subresource Integrity (SRI) hashes so a CDN compromise
// or DNS hijack can't silently swap the script. Mismatch → browser refuses to execute.
// SRI hashes are correct for the pinned versions below — bump together if you upgrade.
// (Generate with: curl -s URL | openssl dgst -sha384 -binary | openssl base64 -A)
//
// Tailwind Play CDN does not publish stable SRI-friendly hashes; for v2 consider
// vendoring Tailwind output via the CLI build step.
export function layout(opts: { title: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${opts.title}</title>
  <script src="https://unpkg.com/htmx.org@2.0.4/dist/htmx.min.js"
          integrity="sha384-HGfztofotfshcF7+8n44JQL2oJmowVChPTg48S+jvZoztPfvwD79OC/LTtG6dMp+"
          crossorigin="anonymous"></script>
  <script src="https://unpkg.com/htmx-ext-sse@2.2.2/sse.js"
          integrity="sha384-fw+eTlCc7suMV/1w/7fr2/PmwElUIt5i82bi+qTiLXvjRXZ2/FkiTNA/w0MhXnGI"
          crossorigin="anonymous"></script>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-zinc-950 text-zinc-100 font-mono min-h-screen">
  <main class="max-w-6xl mx-auto p-6">${opts.body}</main>
</body>
</html>`
}
