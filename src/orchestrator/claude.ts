export interface PriorIteration {
  claudeOutput: string
  codexOutput: string
}

export interface BuildClaudePromptInput {
  task: string
  priorIterations: PriorIteration[]
}

export function buildClaudePrompt(input: BuildClaudePromptInput): string {
  if (input.priorIterations.length === 0) {
    return `Task:\n\n${input.task}\n\nImplement this. When done, summarize what you changed.`
  }
  const history = input.priorIterations
    .map((it, i) => `--- Iteration ${i} ---\nYour work:\n${it.claudeOutput}\n\nReview:\n${it.codexOutput}\n`)
    .join('\n')
  return [
    `Task:`,
    input.task,
    ``,
    `History (your previous attempts and the previous review feedback):`,
    history,
    ``,
    `Address the previous review feedback. Focus on the specific issues raised. When done, summarize the changes you made in response.`,
  ].join('\n')
}

export function buildClaudeArgs(): string[] {
  // --print: non-interactive output; prompt is provided via stdin by runCli.
  // --no-session-persistence: don't write session files (we manage state ourselves).
  // --permission-mode acceptEdits: auto-accept file edits (the loop is implementation-shaped;
  //   blocking on permission prompts would deadlock since there's no tty to answer them).
  //   Codex on the other side runs --sandbox read-only as a counterweight — it cannot mutate.
  return ['--print', '--no-session-persistence', '--permission-mode', 'acceptEdits']
}
