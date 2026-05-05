import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface WriteArtifactsInput {
  loopsDir: string
  taskId: string
  index: number
  claudeInput: string
  claudeOutput: string
  codexInput: string
  codexOutput: string
}

function pad(n: number) { return String(n).padStart(2, '0') }

export function writeIterationArtifacts(input: WriteArtifactsInput): void {
  const dir = join(input.loopsDir, input.taskId)
  mkdirSync(dir, { recursive: true })
  const idx = pad(input.index)
  writeFileSync(join(dir, `${idx}-claude-input.md`), input.claudeInput)
  writeFileSync(join(dir, `${idx}-claude-output.md`), input.claudeOutput)
  writeFileSync(join(dir, `${idx}-codex-input.md`), input.codexInput)
  writeFileSync(join(dir, `${idx}-codex-output.md`), input.codexOutput)
}

export interface ReadArtifactsInput {
  loopsDir: string
  taskId: string
  index: number
}

export interface IterationArtifacts {
  claudeInput: string
  claudeOutput: string
  codexInput: string
  codexOutput: string
}

export function readIterationArtifacts(input: ReadArtifactsInput): IterationArtifacts | null {
  const dir = join(input.loopsDir, input.taskId)
  const idx = pad(input.index)
  const path = (kind: string) => join(dir, `${idx}-${kind}.md`)
  if (!existsSync(path('claude-input'))) return null
  return {
    claudeInput: readFileSync(path('claude-input'), 'utf8'),
    claudeOutput: readFileSync(path('claude-output'), 'utf8'),
    codexInput: readFileSync(path('codex-input'), 'utf8'),
    codexOutput: readFileSync(path('codex-output'), 'utf8'),
  }
}
