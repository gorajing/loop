#!/usr/bin/env node
// Tiny CLI used by tests. Reads stdin or args, writes deterministic output.
const args = process.argv.slice(2)
const mode = args[0] ?? 'echo'

if (mode === 'echo') {
  let input = ''
  process.stdin.on('data', c => input += c)
  process.stdin.on('end', () => {
    process.stdout.write(`echo: ${input.trim()}\n`)
    process.exit(0)
  })
} else if (mode === 'fail') {
  process.stderr.write('boom\n')
  process.exit(2)
} else if (mode === 'slow') {
  setTimeout(() => { process.stdout.write('slow done\n'); process.exit(0) }, 200)
} else if (mode === 'chunks') {
  let i = 0
  const t = setInterval(() => {
    process.stdout.write(`chunk-${i}\n`)
    i++
    if (i === 3) { clearInterval(t); process.exit(0) }
  }, 50)
}
