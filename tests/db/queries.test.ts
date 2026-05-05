import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'

function freshDb() {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  return makeQueries(db)
}

describe('queries', () => {
  let q: ReturnType<typeof freshDb>
  beforeEach(() => { q = freshDb() })

  it('creates and reads a task', () => {
    const task = q.createTask({ title: 'demo', prompt: 'hi', workingDir: '/tmp' })
    expect(task.status).toBe('pending')
    const found = q.getTask(task.id)
    expect(found?.title).toBe('demo')
  })

  it('creates iterations linked to a task', () => {
    const task = q.createTask({ title: 'demo', prompt: 'hi', workingDir: '/tmp' })
    const iter = q.createIteration({ taskId: task.id, index: 0, claudeInput: 'go' })
    expect(iter.taskId).toBe(task.id)
    expect(q.listIterations(task.id)).toHaveLength(1)
  })

  it('appends events and orders them by id', () => {
    const task = q.createTask({ title: 'demo', prompt: 'hi', workingDir: '/tmp' })
    q.appendEvent({ taskId: task.id, kind: 'task_started' })
    q.appendEvent({ taskId: task.id, kind: 'iteration_started', payload: '{"index":0}' })
    const events = q.listEvents(task.id)
    expect(events).toHaveLength(2)
    expect(events[0]?.kind).toBe('task_started')
  })

  it('updates task status with timestamps', () => {
    const task = q.createTask({ title: 'demo', prompt: 'hi', workingDir: '/tmp' })
    q.markTaskRunning(task.id)
    const t = q.getTask(task.id)
    expect(t?.status).toBe('running')
    expect(t?.startedAt).toBeTruthy()
  })
})
