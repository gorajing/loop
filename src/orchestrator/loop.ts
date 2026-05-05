import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import { buildClaudePrompt, buildClaudeArgs } from './claude.js'
import { buildCodexPrompt, buildCodexArgs } from './codex.js'
import { detectCodexStatus } from './stopping.js'
import { writeIterationArtifacts } from './artifacts.js'
import type { RunCliResult } from './runner.js'
import { runCli } from './runner.js'
import { config } from '../config.js'
import { makePublish } from './publish.js'

export interface RunnerInput {
  prompt: string
  cwd: string
  onChunk?: (text: string) => void
}

export interface LoopDeps {
  queries: Queries
  bus: Bus
  loopsDir: string
  runClaude?: (input: RunnerInput) => Promise<RunCliResult>
  runCodex?: (input: RunnerInput) => Promise<RunCliResult>
}

export interface LoopResult {
  status: 'done' | 'needs_attention' | 'failed'
  iterations: number
  reason: 'codex_done' | 'max_iterations' | 'cli_error' | 'cli_throw'
  errorMessage?: string
}

// Conditional spread on onChunk because tsconfig has exactOptionalPropertyTypes:true —
// passing `onChunk: undefined` to an optional field would be a type error.
const defaultRunClaude = (input: RunnerInput) =>
  runCli({
    bin: config.claudeBin, args: buildClaudeArgs(),
    stdin: input.prompt, cwd: input.cwd,
    timeoutMs: config.iterationTimeoutMs,
    ...(input.onChunk !== undefined && { onChunk: input.onChunk }),
  })

const defaultRunCodex = (input: RunnerInput) =>
  runCli({
    bin: config.codexBin, args: buildCodexArgs(),
    stdin: input.prompt, cwd: input.cwd,
    timeoutMs: config.iterationTimeoutMs,
    ...(input.onChunk !== undefined && { onChunk: input.onChunk }),
  })

export async function runLoop(taskId: string, deps: LoopDeps): Promise<LoopResult> {
  const { queries, bus, loopsDir } = deps
  const runClaude = deps.runClaude ?? defaultRunClaude
  const runCodex = deps.runCodex ?? defaultRunCodex
  // makePublish persists each event to SQLite first, then emits on the bus best-effort
  // (subscriber throws are swallowed). That layer is what protects task state from
  // being corrupted by a notification handler — see publish.ts for rationale.
  const publish = makePublish({ queries, bus })

  const task = queries.getTask(taskId)
  if (!task) throw new Error(`task ${taskId} not found`)

  const priorIterations: { claudeOutput: string; codexOutput: string }[] = []
  let i = 0

  try {
    // Inside try so any failure here (DB write fails, publish throws) is caught
    // and the task is properly marked failed instead of left in 'pending'/'running'.
    queries.markTaskRunning(taskId)
    publish({ taskId, kind: 'task_started' })
    while (i < task.maxIterations) {
      const claudePrompt = buildClaudePrompt({ task: task.prompt, priorIterations })
      const iter = queries.createIteration({ taskId, index: i, claudeInput: claudePrompt })
      publish({ taskId, iterationId: iter.id, kind: 'iteration_started', payload: { index: i } })

      // Per-iteration accumulators so we can persist artifacts on ANY exit path (success or failure).
      let claudeOutput = ''
      let codexInput: string | undefined
      let codexOutput: string | undefined
      let codexStatus: 'done' | 'issues_found' | undefined
      let iterError: string | undefined

      // runCli (Task 2.1) intentionally suppresses throws inside onChunk so a stream-
      // handler exception can't crash the process via Node's unhandledException. That
      // same suppression would silently swallow a publish() failure on a chunk event
      // (e.g., SQLite locked / disk full / closed connection), letting the loop march
      // on and mark the task done with an incomplete persisted event history. Capture
      // the first chunk-publish error here and surface it as an iteration failure
      // after the CLI run, so durable-replay claims hold.
      let chunkPersistError: Error | undefined
      const persistChunk = (kind: 'claude_chunk' | 'codex_chunk') => (text: string) => {
        if (chunkPersistError) return // already failing; don't pile on more errors
        try {
          publish({ taskId, iterationId: iter.id, kind, payload: { text } })
        } catch (e) {
          chunkPersistError = e instanceof Error ? e : new Error(String(e))
        }
      }

      try {
        const claudeResult = await runClaude({
          prompt: claudePrompt,
          cwd: task.workingDir,
          onChunk: persistChunk('claude_chunk'),
        })
        // Copy CLI output into the iteration accumulators BEFORE surfacing
        // chunk-persist errors. Otherwise the catch/finally records `null` /
        // `(not produced)` even though the CLI actually produced text — and the
        // disk artifact for a chunk-failure case is exactly what the user needs
        // to debug "why did this iteration fail?". updateIteration also runs here
        // so the row reflects the actual stdout even if we throw next.
        claudeOutput = claudeResult.stdout
        queries.updateIteration(iter.id, { claudeOutput })
        if (chunkPersistError) throw chunkPersistError
        if (claudeResult.exitCode !== 0) {
          throw new Error(`claude exit ${claudeResult.exitCode}: ${claudeResult.stderr.slice(0, 500)}`)
        }

        codexInput = buildCodexPrompt({
          task: task.prompt,
          claudeOutput,
          priorIterations,
        })
        queries.updateIteration(iter.id, { codexInput })

        const codexResult = await runCodex({
          prompt: codexInput,
          cwd: task.workingDir,
          onChunk: persistChunk('codex_chunk'),
        })
        // Same ordering as claude: capture stdout in the accumulator before any
        // throw, so failure-path artifacts on disk reflect what the CLI actually
        // produced.
        codexOutput = codexResult.stdout
        if (chunkPersistError) throw chunkPersistError
        if (codexResult.exitCode !== 0) {
          throw new Error(`codex exit ${codexResult.exitCode}: ${codexResult.stderr.slice(0, 500)}`)
        }
        codexStatus = detectCodexStatus(codexOutput)
        queries.updateIteration(iter.id, { codexOutput, codexStatus, finishedAt: Date.now() })
      } catch (e) {
        iterError = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
        queries.updateIteration(iter.id, {
          claudeOutput: claudeOutput || null,
          codexInput: codexInput ?? null,
          codexOutput: codexOutput ?? null,
          codexStatus: 'failed',
          finishedAt: Date.now(),
        })
      } finally {
        // ALWAYS persist artifacts to disk, even on failure, so the user can inspect what
        // claude/codex actually produced (or didn't) when debugging.
        // Use `||` (not `??`): an empty string from a CLI that ran but produced nothing
        // should also fall back to the "(not produced)" sentinel — empty stdout is
        // operationally indistinguishable from "didn't run" for the user.
        writeIterationArtifacts({
          loopsDir, taskId, index: i,
          claudeInput: claudePrompt,
          claudeOutput: claudeOutput || '(not produced)',
          codexInput: codexInput || '(not produced)',
          codexOutput: codexOutput || '(not produced)',
        })
      }

      if (iterError) {
        publish({ taskId, iterationId: iter.id, kind: 'error', payload: { message: iterError } })
        publish({ taskId, iterationId: iter.id, kind: 'iteration_finished', payload: { status: 'failed' } })
        queries.markTaskFinished(taskId, 'failed', iterError)
        publish({ taskId, kind: 'task_finished', payload: { status: 'failed', reason: 'cli_error' } })
        return { status: 'failed', iterations: i + 1, reason: 'cli_error', errorMessage: iterError }
      }

      publish({ taskId, iterationId: iter.id, kind: 'iteration_finished', payload: { status: codexStatus } })
      priorIterations.push({ claudeOutput, codexOutput: codexOutput! })
      i++

      if (codexStatus === 'done') {
        queries.markTaskFinished(taskId, 'done')
        publish({ taskId, kind: 'task_finished', payload: { status: 'done', reason: 'codex_done' } })
        return { status: 'done', iterations: i, reason: 'codex_done' }
      }
    }

    // Loop exited because we hit maxIterations with codex still flagging issues.
    const msg = `Hit maxIterations (${task.maxIterations}) without convergence — codex still flagged issues.`
    queries.markTaskFinished(taskId, 'needs_attention', msg)
    publish({ taskId, kind: 'task_finished', payload: { status: 'needs_attention', reason: 'max_iterations' } })
    return { status: 'needs_attention', iterations: i, reason: 'max_iterations', errorMessage: msg }
  } catch (e) {
    // Outer catch: defense for non-iteration failures (markTaskRunning fails, an init
    // publish throws, etc.).
    //
    // CRITICAL ORDERING: mark the task failed FIRST, then best-effort publish.
    // If we published before marking, and publish itself was the source of the throw
    // (or a bus subscriber threw), the catch would re-throw and never mark the task.
    // The whole point of this handler is to guarantee the task leaves the running state.
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    try { queries.markTaskFinished(taskId, 'failed', msg) } catch { /* DB write must not block recovery */ }
    try { publish({ taskId, kind: 'error', payload: { message: msg } }) } catch { /* best-effort */ }
    try { publish({ taskId, kind: 'task_finished', payload: { status: 'failed', reason: 'cli_throw' } }) } catch { /* best-effort */ }
    return { status: 'failed', iterations: i, reason: 'cli_throw', errorMessage: msg }
  }
}
