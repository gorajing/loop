export interface CodexPriorIteration {
  claudeOutput: string
  codexOutput: string
}

export interface BuildCodexPromptInput {
  task: string
  claudeOutput: string
  priorIterations: CodexPriorIteration[]
}

export function buildCodexPrompt(input: BuildCodexPromptInput): string {
  const historyBlock = input.priorIterations.length === 0
    ? '(no prior iterations)'
    : input.priorIterations
        .map((it, i) => `--- Iteration ${i} ---\nClaude's work:\n${it.claudeOutput}\n\nYour previous review:\n${it.codexOutput}\n`)
        .join('\n')

  return [
    `You are reviewing Claude's latest implementation against the original task.`,
    `Do NOT modify files. This is a read-only review.`,
    ``,
    `Begin your response with exactly one of these markers as the first non-empty line (nothing before it):`,
    `  STATUS: DONE          — no substantive issues remain`,
    `  STATUS: ISSUES_FOUND  — there are real concerns to address`,
    ``,
    `After the marker, provide your review. Be specific (cite files/lines). Flag bugs, design issues, missing tests, and unsafe assumptions. Do NOT flag stylistic preferences or alternative approaches that aren't strictly better.`,
    ``,
    `--- ORIGINAL TASK ---`,
    input.task,
    ``,
    `--- HISTORY ---`,
    historyBlock,
    ``,
    `--- CLAUDE'S LATEST WORK (for review) ---`,
    input.claudeOutput,
  ].join('\n')
}

export function buildCodexArgs(): string[] {
  // exec: non-interactive subcommand; prompt is read from stdin (no positional arg, codex defaults to stdin).
  // Determinism flags — chosen so the same review prompt always produces a reproducible call,
  // regardless of what the user has in ~/.codex/config.toml or project AGENTS.md/rules:
  //   --ignore-user-config: skip ~/.codex/config.toml
  //   --ignore-rules:       skip project rules files
  //   --ephemeral:          don't persist this session's history into Codex's session store
  //                         (we keep our own .loops/ artifacts; we don't want duplication)
  // Safety:
  //   --sandbox read-only:  prevent Codex from editing files (reviewer must not mutate state)
  //   --skip-git-repo-check: codex normally refuses to run outside a git repo; reviewer doesn't need one
  // Output cleanliness:
  //   --color never:        no ANSI escape codes in stdout
  return [
    'exec',
    '--sandbox', 'read-only',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--color', 'never',
  ]
}
