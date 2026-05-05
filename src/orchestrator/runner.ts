import { execa, type ExecaError } from 'execa'

export interface RunCliInput {
  bin: string
  args: string[]
  cwd: string
  stdin?: string
  env?: Record<string, string>
  timeoutMs?: number
  onChunk?: (text: string) => void
}

export interface RunCliResult {
  exitCode: number
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
}

export async function runCli(input: RunCliInput): Promise<RunCliResult> {
  const start = Date.now()
  // We use reject: false so non-zero exits return a result; we still need to throw on timeout
  // because callers should treat that as a hard failure (unbounded subprocess wait).
  // exactOptionalPropertyTypes: true forbids passing `input: undefined` /
  // `timeout: undefined` because execa's option types don't include `undefined`.
  // Conditional spread keeps the keys absent when the caller didn't set them.
  const child = execa(input.bin, input.args, {
    cwd: input.cwd,
    env: { ...process.env, ...(input.env ?? {}) },
    ...(input.stdin !== undefined && { input: input.stdin }),
    ...(input.timeoutMs !== undefined && { timeout: input.timeoutMs }),
    reject: false,
    all: false,
  })

  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (b: Buffer) => {
    const s = b.toString('utf8')
    stdout += s
    // Catch onChunk failures: a stream-event-handler exception bubbles to Node's
    // unhandledException, NOT to the awaiter — which would crash the process. The
    // chunk content is still captured in `stdout` regardless, so dropping a chunk
    // notification is acceptable; killing the user's session is not.
    try { input.onChunk?.(s) } catch (e) { console.error('onChunk threw (suppressed):', e) }
  })
  child.stderr?.on('data', (b: Buffer) => { stderr += b.toString('utf8') })

  let result: Awaited<typeof child> | undefined
  try {
    result = await child
  } catch (e) {
    // With reject: false, execa resolves (with ExecaError) for ENOENT, signal kills,
    // and max-buffer overruns — so this catch is reached only by errors execa cannot
    // suppress at all (very rare). Treat them like any other failure.
    const err = e as ExecaError
    if (err.timedOut) {
      throw new Error(`runCli timed out after ${input.timeoutMs}ms: ${input.bin} ${input.args.join(' ')}`)
    }
    return {
      exitCode: err.exitCode ?? 1,
      stdout,
      stderr: stderr || err.stderr?.toString() || err.message,
      durationMs: Date.now() - start,
      timedOut: false,
    }
  }

  // With reject: false, execa resolves with ExecaError-shaped objects for many failure
  // modes (spawn ENOENT, signal kill, maxBuffer). Those carry `failed: true` and may
  // have exitCode = 0 (e.g. maxBuffer) or undefined (spawn). If we relied on
  // `result.exitCode ?? 0` alone, those cases would be reported as a successful run
  // with empty output — and downstream `if (exitCode !== 0)` would never fire, so the
  // loop would treat a missing CLI binary as "claude returned nothing, OK" and march on.
  // Check `failed` and `timedOut` explicitly.
  if (result.timedOut) {
    throw new Error(`runCli timed out after ${input.timeoutMs}ms: ${input.bin} ${input.args.join(' ')}`)
  }
  if (result.failed) {
    // Force exitCode != 0 so callers' (exitCode !== 0) checks fire. Surface signal name
    // or execa's message in stderr so the error is debuggable from the persisted artifact.
    const failureMsg = result.signal
      ? `terminated by signal ${result.signal}`
      : (result.message ?? 'subprocess reported failure')
    return {
      exitCode: result.exitCode && result.exitCode !== 0 ? result.exitCode : 1,
      stdout,
      stderr: stderr || failureMsg,
      durationMs: Date.now() - start,
      timedOut: false,
    }
  }
  return {
    exitCode: result.exitCode ?? 0,
    stdout,
    stderr,
    durationMs: Date.now() - start,
    timedOut: false,
  }
}
