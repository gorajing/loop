import { eq, asc, desc, and, gt } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { drizzle } from 'drizzle-orm/better-sqlite3'
import { tasks, iterations, events, type Task, type Iteration, type Event } from './schema.js'
import { config } from '../config.js'

type Db = ReturnType<typeof drizzle>

export function makeQueries(db: Db) {
  return {
    createTask(input: { title: string; prompt: string; workingDir: string; maxIterations?: number }): Task {
      const row = {
        id: nanoid(12),
        title: input.title,
        prompt: input.prompt,
        workingDir: input.workingDir,
        status: 'pending' as const,
        maxIterations: input.maxIterations ?? config.defaultMaxIterations,
        createdAt: Date.now(),
      }
      db.insert(tasks).values(row).run()
      return db.select().from(tasks).where(eq(tasks.id, row.id)).get()!
    },

    getTask(id: string): Task | undefined {
      return db.select().from(tasks).where(eq(tasks.id, id)).get()
    },

    listTasks(): Task[] {
      // Newest-first by creation time. Tiebreak by id (text compare) for full determinism
      // even in the rare case two tasks share a millisecond.
      return db.select().from(tasks).orderBy(desc(tasks.createdAt), desc(tasks.id)).all()
    },

    listPendingTaskIds(): string[] {
      // Used at startup to requeue tasks that were filed but never picked up.
      return db.select({ id: tasks.id }).from(tasks).where(eq(tasks.status, 'pending')).orderBy(asc(tasks.createdAt)).all().map(r => r.id)
    },

    markTaskRunning(id: string) {
      db.update(tasks).set({ status: 'running', startedAt: Date.now() }).where(eq(tasks.id, id)).run()
    },

    markTaskFinished(id: string, status: 'done' | 'needs_attention' | 'failed' | 'cancelled', errorMessage?: string) {
      db.update(tasks).set({ status, finishedAt: Date.now(), errorMessage: errorMessage ?? null }).where(eq(tasks.id, id)).run()
    },

    createIteration(input: { taskId: string; index: number; claudeInput: string }): Iteration {
      const row = { id: nanoid(12), taskId: input.taskId, index: input.index, claudeInput: input.claudeInput, startedAt: Date.now() }
      db.insert(iterations).values(row).run()
      return db.select().from(iterations).where(eq(iterations.id, row.id)).get()!
    },

    updateIteration(id: string, patch: Partial<Pick<Iteration, 'claudeOutput' | 'codexInput' | 'codexOutput' | 'codexStatus' | 'finishedAt'>>) {
      db.update(iterations).set(patch).where(eq(iterations.id, id)).run()
    },

    listIterations(taskId: string): Iteration[] {
      return db.select().from(iterations).where(eq(iterations.taskId, taskId)).orderBy(asc(iterations.index)).all()
    },

    appendEvent(input: { taskId: string; iterationId?: string; kind: Event['kind']; payload?: string; ts?: number }): number {
      // Returns the inserted row's autoincrement id so callers (publish.ts) can attach
      // it to the bus event. Same id is used for SSE dedup (replayed + live converge).
      // ts in milliseconds. Defaults to Date.now() so DB and live-bus events share a clock unit.
      const result = db.insert(events).values({
        taskId: input.taskId,
        iterationId: input.iterationId ?? null,
        kind: input.kind,
        payload: input.payload ?? null,
        ts: input.ts ?? Date.now(),
      }).returning({ id: events.id }).get()!
      return result.id
    },

    listEvents(taskId: string, sinceId?: number): Event[] {
      // Push the sinceId predicate into SQL so reconnecting clients only fetch the
      // delta — long-running tasks accumulate many chunk events, and materializing
      // the full history just to drop old rows in JS scales with task lifetime.
      const where = sinceId === undefined
        ? eq(events.taskId, taskId)
        : and(eq(events.taskId, taskId), gt(events.id, sinceId))
      return db.select().from(events).where(where).orderBy(asc(events.id)).all()
    },

    maxEventIdForTask(taskId: string): number {
      // Used by the task-detail HTML render to seed client-side lastSeenId so the
      // suppression script knows which replayed events are "already shown".
      const last = db.select().from(events).where(eq(events.taskId, taskId)).orderBy(desc(events.id)).limit(1).get()
      return last?.id ?? 0
    },
  }
}

export type Queries = ReturnType<typeof makeQueries>
