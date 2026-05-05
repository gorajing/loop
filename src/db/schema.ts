import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'

// All timestamp columns store milliseconds since epoch. This matches Date.now() used in
// the orchestrator and event bus, so values are directly comparable across tables and
// tasks created within the same second still order deterministically. Defaults are set
// in code (queries.ts) rather than via SQL so we don't drift between unit systems.
export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  prompt: text('prompt').notNull(),
  workingDir: text('working_dir').notNull(),
  // 'needs_attention' is distinct from 'done': loop exhausted maxIterations while codex still flagged issues.
  status: text('status', { enum: ['pending', 'running', 'done', 'needs_attention', 'failed', 'cancelled'] }).notNull(),
  maxIterations: integer('max_iterations').notNull().default(10),
  createdAt: integer('created_at').notNull(), // ms; set by createTask()
  startedAt: integer('started_at'),
  finishedAt: integer('finished_at'),
  errorMessage: text('error_message'),
})

export const iterations = sqliteTable('iterations', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  index: integer('index').notNull(),
  claudeInput: text('claude_input').notNull(),
  claudeOutput: text('claude_output'),
  codexInput: text('codex_input'),
  codexOutput: text('codex_output'),
  codexStatus: text('codex_status', { enum: ['pending', 'running', 'done', 'issues_found', 'failed'] }),
  startedAt: integer('started_at').notNull(), // ms; set by createIteration()
  finishedAt: integer('finished_at'),
})

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  taskId: text('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  iterationId: text('iteration_id'),
  kind: text('kind', { enum: ['task_started', 'iteration_started', 'claude_chunk', 'codex_chunk', 'iteration_finished', 'task_finished', 'error'] }).notNull(),
  payload: text('payload'), // JSON-serialized object; deserialize before emitting via SSE
  ts: integer('ts').notNull(), // milliseconds since epoch — written by publish(), NOT sql default. Matches Date.now() used on the live bus so replay and live events are interchangeable.
})

export type Task = typeof tasks.$inferSelect
export type NewTask = typeof tasks.$inferInsert
export type Iteration = typeof iterations.$inferSelect
export type NewIteration = typeof iterations.$inferInsert
export type Event = typeof events.$inferSelect
export type NewEvent = typeof events.$inferInsert
