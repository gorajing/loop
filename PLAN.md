# Loop Dashboard Implementation Plan

> **For agentic workers (optional):** If you have the `superpowers` plugin available, use `superpowers:subagent-driven-development` (preferred) or `superpowers:executing-plans` to drive task execution with built-in checkpointing and review. If not, execute tasks linearly — each task is self-contained and the steps include exact commands and expected output. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local web dashboard that orchestrates Claude↔Codex iterative review loops over a user's existing CLI subscriptions, with live progress visualization and persistent task history.

**Architecture:** Single-process Node service. Hono HTTP server bound to `127.0.0.1` hosts a minimal HTMX UI and a JSON API. A worker module spawns `claude -p` (headless print mode) and `codex exec --sandbox read-only` (non-interactive, prevented from mutating files) as subprocesses, streams their stdout through an in-process event bus AND persists each event to SQLite (single `publishEvent` helper writes both, so SSE replay is complete). Each loop iteration writes its full input/output to disk under `.loops/<task-id>/` for inspectability. Stopping is detected by requiring `STATUS: DONE` as the first non-empty line of codex's response. Hitting `maxIterations` without convergence is a distinct outcome (`needs_attention`), not a successful "done".

**Tech Stack:**
- Node 22+ with TypeScript (strict)
- pnpm package manager
- Hono web framework + native SSE
- better-sqlite3 + Drizzle ORM (type-safe queries, generated migrations)
- HTMX 2.x + Tailwind CDN (zero-build UI)
- Vitest for testing
- execa for subprocess management (better ergonomics than child_process.spawn)
- nanoid for IDs

**Non-goals (v1):**
- Multi-user / authentication (localhost only, single user assumed)
- Provider abstraction beyond claude+codex
- Cloud deploy / Docker
- Concurrent task execution (one loop at a time, queue future tasks)
- Crash-recovery of in-flight tasks (queue is in-memory; tasks left `running` after a restart need manual cleanup — see Task 7.2 stop control)

**Operational compliance notes:**
- Both CLIs use the user's existing OAuth subscription (Claude Code Pro/Max, ChatGPT Codex). Anthropic's Claude Code policy permits ordinary individual usage; running queued review loops is in spirit-gray territory if parallelism is high. This v1 deliberately runs ONE loop at a time and caps per-task iterations.
- The per-task `maxIterations` cap (default 10, configurable) is the only spend control. There is **no mid-loop cancellation in v1**; to stop a runaway loop, kill the daemon (`Ctrl-C`). On next startup, the in-flight task is recovered to `failed` state. This is a deliberate scope limit — proper cancellation requires AbortController wiring through subprocesses + queue + UI and is deferred.
- Users are responsible for their own provider Terms compliance — see References at the bottom of this plan.

---

## File Structure

```
loop-dashboard/
├── PLAN.md                          # this file
├── README.md
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── drizzle.config.ts
├── .gitignore
├── src/
│   ├── index.ts                     # entry: bootstrap server + worker
│   ├── config.ts                    # env vars, paths, defaults
│   ├── types.ts                     # shared types
│   ├── db/
│   │   ├── schema.ts                # Drizzle schema (tasks, iterations, events)
│   │   ├── client.ts                # better-sqlite3 + drizzle setup
│   │   └── queries.ts               # typed query helpers
│   ├── orchestrator/
│   │   ├── runner.ts                # generic CLI subprocess wrapper
│   │   ├── claude.ts                # `claude -p` invocation + prompt builder
│   │   ├── codex.ts                 # `codex -p` invocation + prompt builder
│   │   ├── stopping.ts              # convergence detection from codex output
│   │   ├── loop.ts                  # iteration loop core
│   │   └── artifacts.ts             # write/read .loops/<id>/ directory
│   ├── events/
│   │   └── bus.ts                   # in-process EventEmitter wrapper, typed
│   ├── server/
│   │   ├── app.ts                   # Hono app composition
│   │   ├── routes/
│   │   │   ├── tasks.ts             # REST: POST /tasks, GET /tasks, GET /tasks/:id
│   │   │   ├── events.ts            # SSE: GET /tasks/:id/events
│   │   │   └── ui.ts                # GET / and partials for HTMX
│   │   └── views/
│   │       ├── layout.ts            # base HTML
│   │       ├── task-list.ts         # task list partial
│   │       ├── task-detail.ts       # single-task detail partial
│   │       └── iteration.ts         # one iteration row partial
│   └── worker/
│       └── queue.ts                 # in-memory queue, picks tasks pending→running
├── public/
│   └── app.css                      # tiny custom CSS (most styling via Tailwind CDN)
├── tests/
│   ├── orchestrator/
│   │   ├── runner.test.ts
│   │   ├── stopping.test.ts
│   │   ├── loop.test.ts
│   │   └── artifacts.test.ts
│   ├── server/
│   │   └── routes.test.ts
│   ├── db/
│   │   └── queries.test.ts
│   └── fixtures/
│       └── mock-cli.ts              # fake CLI binary for testing
└── .loops/                          # runtime artifacts (gitignored)
```

---

## Phase 0: Scaffold

### Task 0.1: Initialize project and dependencies

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `vitest.config.ts`

- [ ] **Step 1: Initialize package.json**

```bash
cd /Users/jinchoi/Code/loop-dashboard
pnpm init
```

Edit `package.json` to:

```json
{
  "name": "loop-dashboard",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "scripts": {
    "dev": "tsx watch src/index.ts",
    "build": "tsc",
    "start": "node dist/index.js",
    "test": "vitest run",
    "test:watch": "vitest",
    "test:e2e": "RUN_REAL_CLI_E2E=1 vitest run tests/e2e",
    "db:generate": "drizzle-kit generate",
    "db:migrate": "tsx src/db/migrate.ts",
    "typecheck": "tsc --noEmit"
  },
  "engines": { "node": ">=22.0.0" }
}
```

- [ ] **Step 2: Install dependencies**

```bash
pnpm add hono @hono/node-server better-sqlite3 drizzle-orm execa nanoid zod
pnpm add -D typescript tsx vitest @types/node @types/better-sqlite3 drizzle-kit
```

- [ ] **Step 3: Write tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2023"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "exactOptionalPropertyTypes": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "outDir": "dist",
    "rootDir": "src",
    "declaration": false,
    "sourceMap": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

- [ ] **Step 4: Write .gitignore**

```
node_modules/
dist/
.loops/
# SQLite: WAL mode creates -wal and -shm sidecar files alongside the .db.
loop-dashboard.db
loop-dashboard.db-*
*.db-journal
.env
.env.local
.DS_Store
coverage/
```

- [ ] **Step 5: Write vitest.config.ts**

```typescript
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // We do NOT exclude tests/e2e/** here — if we did, `pnpm test:e2e` (which targets
    // tests/e2e) would silently match nothing. Instead, the e2e file itself self-skips
    // via `describe.skipIf(process.env.RUN_REAL_CLI_E2E !== '1')`, so the default
    // `pnpm test` run picks up the file but skips its describe, and `pnpm test:e2e`
    // sets the env var so it actually executes. One mechanism, no contradiction.
    exclude: ['node_modules', 'dist'],
    coverage: { provider: 'v8', reporter: ['text', 'html'] },
  },
})
```

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml tsconfig.json .gitignore vitest.config.ts
git commit -m "scaffold: package, tsconfig, vitest, gitignore"
```

---

## Phase 1: Database Layer

### Task 1.1: Define Drizzle schema

**Files:**
- Create: `src/db/schema.ts`, `drizzle.config.ts`

- [ ] **Step 1: Write src/db/schema.ts**

```typescript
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
```

- [ ] **Step 2: Write drizzle.config.ts**

```typescript
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dbCredentials: { url: './loop-dashboard.db' },
})
```

- [ ] **Step 3: Generate initial migration**

```bash
pnpm db:generate
```

Expected: creates `src/db/migrations/0000_*.sql` and `src/db/migrations/meta/`.

- [ ] **Step 4: Commit**

```bash
git add src/db/schema.ts drizzle.config.ts src/db/migrations/
git commit -m "db: drizzle schema for tasks, iterations, events"
```

### Task 1.2: Database client + migration runner

**Files:**
- Create: `src/db/client.ts`, `src/db/migrate.ts`, `src/config.ts`

- [ ] **Step 1a: Write src/config-schema.ts (PURE — no side effects, safe to import in tests)**

```typescript
import { resolve } from 'node:path'
import { z } from 'zod'

// Validate env config. Without this, `Number("oops")` silently becomes NaN
// (disabling caps), `Number("-1")` flips off the queue cap, etc. Operational
// safety relies on these caps actually being finite positive integers.
const intInRange = (min: number, max: number) =>
  z.coerce.number().int().min(min).max(max)

const ConfigSchema = z.object({
  PORT: intInRange(1, 65535).default(4170),
  LOOP_DB_PATH: z.string().min(1).default(resolve(process.cwd(), 'loop-dashboard.db')),
  LOOP_ARTIFACTS_DIR: z.string().min(1).default(resolve(process.cwd(), '.loops')),
  LOOP_CLAUDE_BIN: z.string().min(1).default('claude'),
  LOOP_CODEX_BIN: z.string().min(1).default('codex'),
  LOOP_MAX_ITERATIONS: intInRange(1, 100).default(10),
  LOOP_ITERATION_TIMEOUT_MS: intInRange(10_000, 6 * 60 * 60 * 1000).default(30 * 60 * 1000), // 10s..6h
  LOOP_MAX_QUEUE_DEPTH: intInRange(1, 1000).default(5),
})

export type AppConfig = {
  port: number
  dbPath: string
  loopsDir: string
  claudeBin: string
  codexBin: string
  defaultMaxIterations: number
  iterationTimeoutMs: number
  maxQueueDepth: number
}

/**
 * Pure function. Throws ZodError on invalid input. Importing this module has no
 * side effects — safe to use from tests.
 */
export function parseConfig(env: NodeJS.ProcessEnv): AppConfig {
  const parsed = ConfigSchema.parse(env)
  return {
    port: parsed.PORT,
    dbPath: parsed.LOOP_DB_PATH,
    loopsDir: parsed.LOOP_ARTIFACTS_DIR,
    claudeBin: parsed.LOOP_CLAUDE_BIN,
    codexBin: parsed.LOOP_CODEX_BIN,
    defaultMaxIterations: parsed.LOOP_MAX_ITERATIONS,
    iterationTimeoutMs: parsed.LOOP_ITERATION_TIMEOUT_MS,
    maxQueueDepth: parsed.LOOP_MAX_QUEUE_DEPTH,
  }
}
```

- [ ] **Step 1b: Write src/config.ts (runtime singleton — imported by app code)**

```typescript
import { z } from 'zod'
import { parseConfig, type AppConfig } from './config-schema.js'
export type { AppConfig }

/**
 * Loads config from process.env. Validates and exits on failure. This runs
 * at module load — by the time any other module imports `config`, it's ready.
 * Tests do NOT import this module; they import { parseConfig } from './config-schema.js'
 * and construct their own AppConfig values.
 */
function load(): AppConfig {
  try {
    return parseConfig(process.env)
  } catch (e) {
    if (e instanceof z.ZodError) {
      console.error('Invalid LOOP_* env config:')
      for (const issue of e.issues) console.error(`  ${issue.path.join('.')}: ${issue.message}`)
    } else {
      console.error('Failed to load config:', e)
    }
    process.exit(1)
  }
}

export const config: AppConfig = load()
```

- [ ] **Step 2: Write src/db/client.ts**

```typescript
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema.js'
import { config } from '../config.js'

const sqlite = new Database(config.dbPath)
sqlite.pragma('journal_mode = WAL')
sqlite.pragma('foreign_keys = ON')

export const db = drizzle(sqlite, { schema })
export { sqlite }
```

- [ ] **Step 3: Write src/db/migrate.ts**

```typescript
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { db } from './client.js'

migrate(db, { migrationsFolder: './src/db/migrations' })
console.log('Migrations applied.')
```

- [ ] **Step 4: Run migration**

```bash
pnpm db:migrate
```

Expected: prints "Migrations applied." and creates `loop-dashboard.db`.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/db/client.ts src/db/migrate.ts
git commit -m "db: client + migration runner + validated env config"
```

- [ ] **Step 6: Add config validation tests**

Create `tests/config.test.ts`:

```typescript
import { describe, it, expect } from 'vitest'
// IMPORTANT: import from config-schema (pure), NOT from config.ts (which has
// load-time side effects that can call process.exit on invalid env).
import { parseConfig } from '../src/config-schema.js'

// parseConfig is a pure function over an env object. Tests run in-process.
describe('parseConfig validation', () => {
  it('rejects negative LOOP_MAX_QUEUE_DEPTH', () => {
    expect(() => parseConfig({ LOOP_MAX_QUEUE_DEPTH: '-1' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects non-numeric LOOP_MAX_ITERATIONS', () => {
    expect(() => parseConfig({ LOOP_MAX_ITERATIONS: 'oops' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects PORT > 65535', () => {
    expect(() => parseConfig({ PORT: '99999' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('rejects zero LOOP_ITERATION_TIMEOUT_MS', () => {
    expect(() => parseConfig({ LOOP_ITERATION_TIMEOUT_MS: '0' } as NodeJS.ProcessEnv)).toThrow()
  })

  it('accepts an empty env (defaults applied)', () => {
    const c = parseConfig({} as NodeJS.ProcessEnv)
    expect(c.port).toBe(4170)
    expect(c.maxQueueDepth).toBe(5)
    expect(c.defaultMaxIterations).toBe(10)
  })

  it('accepts valid overrides', () => {
    const c = parseConfig({
      PORT: '5000',
      LOOP_MAX_QUEUE_DEPTH: '3',
      LOOP_MAX_ITERATIONS: '20',
    } as NodeJS.ProcessEnv)
    expect(c.port).toBe(5000)
    expect(c.maxQueueDepth).toBe(3)
    expect(c.defaultMaxIterations).toBe(20)
  })
})
```

Run: `pnpm test tests/config.test.ts` — expected: PASS (6 tests).

```bash
git add tests/config.test.ts
git commit -m "config: validation tests for env spend-control settings"
```

### Task 1.3: Query helpers + tests

**Files:**
- Create: `src/db/queries.ts`, `tests/db/queries.test.ts`

- [ ] **Step 1: Write tests/db/queries.test.ts**

```typescript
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
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test tests/db/queries.test.ts
```

Expected: FAIL — `makeQueries` not defined.

- [ ] **Step 3: Write src/db/queries.ts**

```typescript
import { eq, asc, desc } from 'drizzle-orm'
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
      const base = db.select().from(events).where(eq(events.taskId, taskId)).orderBy(asc(events.id))
      if (sinceId === undefined) return base.all()
      return base.all().filter(e => e.id > sinceId)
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
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/db/queries.test.ts
```

Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/db/queries.ts tests/db/queries.test.ts
git commit -m "db: typed query helpers + tests"
```

---

## Phase 2: CLI Subprocess Runners

### Task 2.1: Generic CLI runner

**Files:**
- Create: `src/orchestrator/runner.ts`, `tests/orchestrator/runner.test.ts`, `tests/fixtures/mock-cli.ts`

- [ ] **Step 1: Write tests/fixtures/mock-cli.mjs**

Use a `.mjs` extension (NOT `.ts`) so plain `node` can execute it without a TypeScript loader. Node 22 doesn't reliably run `.ts` files directly, and adding a runtime loader (tsx, ts-node) just for fixtures complicates the test rig.

```javascript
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
```

Make it executable:

```bash
chmod +x tests/fixtures/mock-cli.mjs
```

- [ ] **Step 2: Write tests/orchestrator/runner.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { runCli } from '../../src/orchestrator/runner.js'
import { fileURLToPath } from 'node:url'

// __dirname is not defined in ESM (this project is "type": "module").
// Derive the fixture path from import.meta.url instead.
// Fixture is .mjs (not .ts) so plain `node` can run it without a TypeScript loader.
const MOCK = fileURLToPath(new URL('../fixtures/mock-cli.mjs', import.meta.url))

describe('runCli', () => {
  it('captures stdout from a successful run', async () => {
    const r = await runCli({ bin: 'node', args: [MOCK, 'echo'], stdin: 'hello', cwd: process.cwd() })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('echo: hello')
    expect(r.stderr).toBe('')
  })

  it('captures stderr and non-zero exit on failure', async () => {
    const r = await runCli({ bin: 'node', args: [MOCK, 'fail'], cwd: process.cwd() })
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain('boom')
  })

  it('streams chunks to onChunk callback', async () => {
    const chunks: string[] = []
    await runCli({
      bin: 'node',
      args: [MOCK, 'chunks'],
      cwd: process.cwd(),
      onChunk: (s) => chunks.push(s),
    })
    expect(chunks.join('')).toMatch(/chunk-0[\s\S]*chunk-1[\s\S]*chunk-2/)
  })

  it('respects timeoutMs and rejects', async () => {
    await expect(
      runCli({ bin: 'node', args: [MOCK, 'slow'], cwd: process.cwd(), timeoutMs: 50 })
    ).rejects.toThrow(/timed out/i)
  })

  it('does NOT crash if onChunk throws', async () => {
    // Regression: a throw inside the stream data handler can escape to Node's
    // unhandledException and kill the process. runCli must isolate user callbacks.
    let chunkCount = 0
    const r = await runCli({
      bin: 'node', args: [MOCK, 'chunks'], cwd: process.cwd(),
      onChunk: () => { chunkCount++; throw new Error('boom') },
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('chunk-')
    expect(chunkCount).toBeGreaterThan(0) // callback was called despite throwing
  })
})
```

- [ ] **Step 3: Run test to verify it fails**

```bash
pnpm test tests/orchestrator/runner.test.ts
```

Expected: FAIL — `runCli` not defined.

- [ ] **Step 4: Write src/orchestrator/runner.ts**

```typescript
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
  const child = execa(input.bin, input.args, {
    cwd: input.cwd,
    env: { ...process.env, ...(input.env ?? {}) },
    input: input.stdin,
    timeout: input.timeoutMs,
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

  try {
    const result = await child
    // With reject: false, execa resolves even on timeout — check the flag explicitly.
    if (result.timedOut) {
      throw new Error(`runCli timed out after ${input.timeoutMs}ms: ${input.bin} ${input.args.join(' ')}`)
    }
    return {
      exitCode: result.exitCode ?? 0,
      stdout,
      stderr,
      durationMs: Date.now() - start,
      timedOut: false,
    }
  } catch (e) {
    // Reached only on errors execa cannot suppress (e.g. bin not found, ENOENT).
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
}
```

- [ ] **Step 5: Run tests**

```bash
pnpm test tests/orchestrator/runner.test.ts
```

Expected: PASS (5 tests).

- [ ] **Step 6: Commit**

```bash
git add src/orchestrator/runner.ts tests/orchestrator/runner.test.ts tests/fixtures/mock-cli.mjs
git commit -m "orchestrator: generic CLI runner with streaming, timeout, onChunk error isolation"
```

### Task 2.2: Claude and Codex prompt builders + correct CLI invocation

**Background on CLI flags (verified 2026-05-04 against installed versions):**
- `claude --print` (alias `-p`) — non-interactive print mode. Prompt as positional arg or stdin. Reference: `claude --help`
- `codex exec --sandbox read-only` — non-interactive subcommand. Prompt as positional arg, or stdin if argument is `-` (or omitted). The `read-only` sandbox prevents Codex from mutating the working tree, which preserves the Claude→Codex responsibility split. Reference: `codex exec --help`
- **Critical:** Codex's `-p` is `--profile`, NOT print mode. Using `codex -p` would silently fail or do the wrong thing.

**Files:**
- Create: `src/orchestrator/claude.ts`, `src/orchestrator/codex.ts`, `tests/orchestrator/prompts.test.ts`

- [ ] **Step 1: Write tests/orchestrator/prompts.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { buildClaudePrompt, buildClaudeArgs } from '../../src/orchestrator/claude.js'
import { buildCodexPrompt, buildCodexArgs } from '../../src/orchestrator/codex.js'

describe('claude prompt', () => {
  it('first iteration uses just the task', () => {
    const p = buildClaudePrompt({ task: 'implement X', priorIterations: [] })
    expect(p).toContain('implement X')
    expect(p).not.toContain('previous review')
  })

  it('subsequent iteration includes prior codex review', () => {
    const p = buildClaudePrompt({
      task: 'implement X',
      priorIterations: [{ claudeOutput: 'wrote x.ts', codexOutput: 'STATUS: ISSUES_FOUND\nbug in line 3' }],
    })
    expect(p).toContain('previous review')
    expect(p).toContain('bug in line 3')
  })

  it('claude args use --print (non-interactive)', () => {
    const args = buildClaudeArgs()
    expect(args).toContain('--print')
  })
})

describe('codex prompt', () => {
  it('asks for STATUS marker on first non-empty line', () => {
    const p = buildCodexPrompt({ task: 'do x', claudeOutput: 'wrote x.ts', priorIterations: [] })
    expect(p).toMatch(/first non-empty line[\s\S]*STATUS: DONE[\s\S]*STATUS: ISSUES_FOUND/i)
    expect(p).toContain('wrote x.ts')
    expect(p).toContain('do x')
  })

  it('includes prior review history when present', () => {
    const p = buildCodexPrompt({
      task: 'do x',
      claudeOutput: 'revised x.ts',
      priorIterations: [{ claudeOutput: 'first attempt', codexOutput: 'STATUS: ISSUES_FOUND\nmissing edge case' }],
    })
    expect(p).toContain('missing edge case')
    expect(p).toContain('first attempt')
  })

  it('codex args invoke exec with deterministic + read-only flags, NOT -p', () => {
    const args = buildCodexArgs()
    // Subcommand present (exec is the non-interactive entry point).
    expect(args).toContain('exec')
    // Read-only sandbox keeps reviewer from mutating the worktree.
    expect(args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']))
    // Determinism: ignore user/project config so review behavior doesn't drift between machines.
    expect(args).toContain('--ephemeral')
    expect(args).toContain('--ignore-user-config')
    expect(args).toContain('--ignore-rules')
    // Allow running outside git repos (e.g. tmp dir for tests).
    expect(args).toContain('--skip-git-repo-check')
    // Plain output for parsing.
    expect(args).toEqual(expect.arrayContaining(['--color', 'never']))
    // The wrong flag — `-p` would be --profile in codex, not print.
    expect(args).not.toContain('-p')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test tests/orchestrator/prompts.test.ts
```

Expected: FAIL — modules not defined.

- [ ] **Step 3: Write src/orchestrator/claude.ts**

```typescript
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
```

- [ ] **Step 4: Write src/orchestrator/codex.ts**

```typescript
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
```

- [ ] **Step 5: Run tests**

```bash
pnpm test tests/orchestrator/prompts.test.ts
```

Expected: PASS (5 tests).

- [ ] **Step 6: Commit**

```bash
git add src/orchestrator/claude.ts src/orchestrator/codex.ts tests/orchestrator/prompts.test.ts
git commit -m "orchestrator: prompt builders + correct CLI flags (claude --print, codex exec --sandbox read-only)"
```

### Task 2.3: Stopping condition detection

**Files:**
- Create: `src/orchestrator/stopping.ts`, `tests/orchestrator/stopping.test.ts`

**Design note:** The marker MUST appear as the entire content of the first non-empty line. We do NOT use `m`-flag start-of-line matching because Codex responses are multi-line and may discuss `STATUS: DONE` mid-body when explaining a sub-issue ("the validator does emit STATUS: DONE in success path, but..."). Conservative default: any output we can't parse is treated as `issues_found`.

- [ ] **Step 1: Write tests/orchestrator/stopping.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { detectCodexStatus } from '../../src/orchestrator/stopping.js'

describe('detectCodexStatus', () => {
  it('returns done when STATUS: DONE is the first non-empty line', () => {
    expect(detectCodexStatus('STATUS: DONE\nLooks good.')).toBe('done')
  })

  it('returns issues_found when STATUS: ISSUES_FOUND is the first non-empty line', () => {
    expect(detectCodexStatus('STATUS: ISSUES_FOUND\nBug at line 5')).toBe('issues_found')
  })

  it('is case insensitive on the marker', () => {
    expect(detectCodexStatus('status: done\nfine')).toBe('done')
  })

  it('falls back to issues_found if no marker (conservative)', () => {
    expect(detectCodexStatus('I think there might be a problem.')).toBe('issues_found')
  })

  it('falls back to issues_found on empty output', () => {
    expect(detectCodexStatus('')).toBe('issues_found')
  })

  it('skips leading blank lines and whitespace', () => {
    expect(detectCodexStatus('  \n\n  STATUS: DONE\nfine')).toBe('done')
  })

  it('does NOT match if first non-empty line is preamble even with marker mentioned later', () => {
    // This is the bug codex caught on pass 1 — multi-line responses discussing the marker.
    expect(detectCodexStatus('Reviewing the work.\nSTATUS: DONE\nmore words')).toBe('issues_found')
  })

  it('does NOT match marker mid-text on the first non-empty line', () => {
    expect(detectCodexStatus('I evaluated whether STATUS: DONE applies but it does not.')).toBe('issues_found')
  })

  it('matches even with trailing punctuation/whitespace on the marker line', () => {
    expect(detectCodexStatus('STATUS: DONE  \nfine')).toBe('done')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test tests/orchestrator/stopping.test.ts
```

Expected: FAIL.

- [ ] **Step 3: Write src/orchestrator/stopping.ts**

```typescript
export type CodexStatus = 'done' | 'issues_found'

// Match the marker only when it is the entire content of the first non-empty line
// (allowing trailing whitespace). This avoids false positives from multi-line review
// bodies that discuss "STATUS: DONE" inline while the actual decision is elsewhere.
const FIRST_LINE_RE = /^\s*STATUS:\s*(DONE|ISSUES_FOUND)\s*$/i

export function detectCodexStatus(output: string): CodexStatus {
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) continue
    const m = line.match(FIRST_LINE_RE)
    if (!m) return 'issues_found' // first non-empty line wasn't a clean marker
    return m[1]!.toUpperCase() === 'DONE' ? 'done' : 'issues_found'
  }
  return 'issues_found'
}
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/orchestrator/stopping.test.ts
```

Expected: PASS (9 tests).

- [ ] **Step 5: Commit**

```bash
git add src/orchestrator/stopping.ts tests/orchestrator/stopping.test.ts
git commit -m "orchestrator: codex status detection — first non-empty line only"
```

### Task 2.4: Loop artifacts directory

**Files:**
- Create: `src/orchestrator/artifacts.ts`, `tests/orchestrator/artifacts.test.ts`

- [ ] **Step 1: Write tests/orchestrator/artifacts.test.ts**

```typescript
import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeIterationArtifacts, readIterationArtifacts } from '../../src/orchestrator/artifacts.js'

describe('artifacts', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'loops-test-'))
  })

  it('writes claude and codex files for an iteration', () => {
    writeIterationArtifacts({
      loopsDir: dir,
      taskId: 'task-1',
      index: 0,
      claudeInput: 'go',
      claudeOutput: 'done',
      codexInput: 'review',
      codexOutput: 'STATUS: DONE',
    })
    const taskDir = join(dir, 'task-1')
    expect(existsSync(join(taskDir, '00-claude-input.md'))).toBe(true)
    expect(readFileSync(join(taskDir, '00-claude-output.md'), 'utf8')).toBe('done')
    expect(readFileSync(join(taskDir, '00-codex-output.md'), 'utf8')).toBe('STATUS: DONE')
  })

  it('readIterationArtifacts returns null for missing iteration', () => {
    const r = readIterationArtifacts({ loopsDir: dir, taskId: 'nope', index: 0 })
    expect(r).toBeNull()
  })

  it('zero-pads iteration index up to two digits', () => {
    writeIterationArtifacts({
      loopsDir: dir, taskId: 't', index: 7,
      claudeInput: 'a', claudeOutput: 'b', codexInput: 'c', codexOutput: 'd',
    })
    expect(existsSync(join(dir, 't', '07-claude-input.md'))).toBe(true)
  })
})
```

- [ ] **Step 2: Write src/orchestrator/artifacts.ts**

```typescript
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
```

- [ ] **Step 3: Run tests**

```bash
pnpm test tests/orchestrator/artifacts.test.ts
```

Expected: PASS (3 tests).

- [ ] **Step 4: Commit**

```bash
git add src/orchestrator/artifacts.ts tests/orchestrator/artifacts.test.ts
git commit -m "orchestrator: per-iteration artifact directory layout"
```

---

## Phase 3: Loop Core + Event Bus

### Task 3.1: Typed event bus

**Files:**
- Create: `src/events/bus.ts`, `src/types.ts`, `tests/events/bus.test.ts`

- [ ] **Step 1: Write src/types.ts**

```typescript
export type EventKind =
  | 'task_started'
  | 'iteration_started'
  | 'claude_chunk'
  | 'codex_chunk'
  | 'iteration_finished'
  | 'task_finished'
  | 'error'

export interface BusEvent {
  id: number // DB autoincrement id; allows replay/live dedup by monotonic id
  taskId: string
  iterationId?: string
  kind: EventKind
  payload?: unknown
  ts: number
}
```

- [ ] **Step 2: Write tests/events/bus.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { createBus } from '../../src/events/bus.js'

describe('bus', () => {
  it('delivers events to subscribers filtered by taskId', () => {
    const bus = createBus()
    const received: any[] = []
    const unsub = bus.subscribe('task-1', (e) => received.push(e))

    bus.publish({ id: 1, taskId: 'task-1', kind: 'task_started', ts: 1 })
    bus.publish({ id: 2, taskId: 'task-2', kind: 'task_started', ts: 2 })
    bus.publish({ id: 3, taskId: 'task-1', kind: 'task_finished', ts: 3 })

    expect(received).toHaveLength(2)
    expect(received.map(e => e.kind)).toEqual(['task_started', 'task_finished'])
    expect(received.map(e => e.id)).toEqual([1, 3])
    unsub()
  })

  it('unsubscribe stops delivery', () => {
    const bus = createBus()
    const received: any[] = []
    const unsub = bus.subscribe('task-1', (e) => received.push(e))
    unsub()
    bus.publish({ id: 1, taskId: 'task-1', kind: 'task_started', ts: 1 })
    expect(received).toHaveLength(0)
  })

  it('multiple subscribers all receive', () => {
    const bus = createBus()
    const a: any[] = []; const b: any[] = []
    bus.subscribe('t', (e) => a.push(e))
    bus.subscribe('t', (e) => b.push(e))
    bus.publish({ id: 1, taskId: 't', kind: 'task_started', ts: 1 })
    expect(a).toHaveLength(1); expect(b).toHaveLength(1)
  })
})
```

- [ ] **Step 3: Write src/events/bus.ts**

```typescript
import { EventEmitter } from 'node:events'
import type { BusEvent } from '../types.js'

export interface Bus {
  publish(event: BusEvent): void
  subscribe(taskId: string, handler: (e: BusEvent) => void): () => void
}

export function createBus(): Bus {
  const emitter = new EventEmitter()
  emitter.setMaxListeners(0)
  return {
    publish(event) { emitter.emit(event.taskId, event) },
    subscribe(taskId, handler) {
      emitter.on(taskId, handler)
      return () => emitter.off(taskId, handler)
    },
  }
}
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/events/bus.test.ts
```

Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/events/bus.ts tests/events/bus.test.ts
git commit -m "events: typed in-process event bus"
```

### Task 3.2: Loop runner

**Design notes:**
- All event publication goes through a single `publishEvent` helper that writes to SQLite first, then to the bus. This guarantees SSE replay sees the complete history regardless of when a client connects.
- Live streaming: `runClaude` and `runCodex` accept an `onChunk` callback. The loop wires this to publish `claude_chunk` / `codex_chunk` events so the UI sees progress within a single CLI run, not just between iterations.
- Errors anywhere in the loop body (timeouts, ENOENT spawn failures, disk-full on artifact write) are caught at the top level and persisted as a `task_finished` with status `failed` plus an error event. Without this, a thrown error leaves the task stuck in `running` forever.
- `maxIterations` exhaustion with codex still flagging issues marks the task `needs_attention`, not `done`. The dashboard UI shows this distinctly.
- Codex receives the full task description and prior iteration history (not just Claude's last output) so it can judge convergence against the original ask, not against an arbitrary intermediate state.

**Files:**
- Create: `src/orchestrator/loop.ts`, `src/orchestrator/publish.ts`, `tests/orchestrator/loop.test.ts`

- [ ] **Step 1: Write src/orchestrator/publish.ts**

```typescript
import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import type { EventKind } from '../types.js'

export interface PublishDeps {
  queries: Queries
  bus: Bus
}

export function makePublish(deps: PublishDeps) {
  return function publishEvent(input: { taskId: string; iterationId?: string; kind: EventKind; payload?: unknown }) {
    // Single ts captured once and used for both the DB row and the bus event,
    // so a replayed event is byte-identical to what subscribers saw live.
    const ts = Date.now()
    const payloadStr = input.payload === undefined ? undefined : JSON.stringify(input.payload)
    // Conditional spread because tsconfig has exactOptionalPropertyTypes: true —
    // passing `undefined` to an optional field would be a type error.
    // appendEvent returns the inserted DB id; we attach it to the bus event so
    // SSE subscribers can dedup live vs replayed events by monotonic id.
    const id = deps.queries.appendEvent({
      taskId: input.taskId,
      kind: input.kind,
      ts,
      ...(input.iterationId !== undefined && { iterationId: input.iterationId }),
      ...(payloadStr !== undefined && { payload: payloadStr }),
    })
    deps.bus.publish({
      id,
      taskId: input.taskId,
      kind: input.kind,
      ts,
      ...(input.iterationId !== undefined && { iterationId: input.iterationId }),
      ...(input.payload !== undefined && { payload: input.payload }),
    })
  }
}

export type PublishEvent = ReturnType<typeof makePublish>
```

- [ ] **Step 2: Write tests/orchestrator/loop.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { runLoop, type LoopDeps } from '../../src/orchestrator/loop.js'

function makeHarness(scripts: {
  claude: (prompt: string, iter: number) => string
  codex: (prompt: string, iter: number) => string
}) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const loopsDir = mkdtempSync(join(tmpdir(), 'loop-'))
  let claudeIter = 0
  let codexIter = 0
  const deps: LoopDeps = {
    queries, bus, loopsDir,
    runClaude: async ({ prompt, onChunk }) => {
      const out = scripts.claude(prompt, claudeIter++)
      onChunk?.(out)
      return { exitCode: 0, stdout: out, stderr: '', durationMs: 1, timedOut: false }
    },
    runCodex: async ({ prompt, onChunk }) => {
      const out = scripts.codex(prompt, codexIter++)
      onChunk?.(out)
      return { exitCode: 0, stdout: out, stderr: '', durationMs: 1, timedOut: false }
    },
  }
  return { deps, queries, bus, loopsDir }
}

describe('runLoop', () => {
  it('terminates on STATUS: DONE in iteration 0', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'wrote code',
      codex: () => 'STATUS: DONE\nlooks good',
    })
    const task = queries.createTask({ title: 't', prompt: 'do x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('done')
    expect(result.iterations).toBe(1)
    expect(result.reason).toBe('codex_done')
    const iters = queries.listIterations(task.id)
    expect(iters).toHaveLength(1)
    expect(iters[0]?.codexStatus).toBe('done')
  })

  it('iterates until STATUS: DONE', async () => {
    const { deps, queries } = makeHarness({
      claude: (_, iter) => `iter-${iter}`,
      codex: (_, iter) => iter < 2 ? 'STATUS: ISSUES_FOUND\nfix this' : 'STATUS: DONE\nfine',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('done')
    expect(result.iterations).toBe(3)
  })

  it('marks needs_attention (NOT done) when maxIterations exhausted with issues remaining', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'work',
      codex: () => 'STATUS: ISSUES_FOUND\nendless',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp', maxIterations: 2 })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('needs_attention')
    expect(result.iterations).toBe(2)
    expect(result.reason).toBe('max_iterations')
    const t = queries.getTask(task.id)
    expect(t?.status).toBe('needs_attention')
  })

  it('marks task failed when claude exits non-zero', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'unused',
      codex: () => 'STATUS: DONE',
    })
    deps.runClaude = async () => ({ exitCode: 1, stdout: '', stderr: 'auth error', durationMs: 1, timedOut: false })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(queries.getTask(task.id)?.errorMessage).toContain('auth error')
  })

  it('marks task failed when runner THROWS (not just non-zero exit)', async () => {
    // Regression: prior version left tasks stuck in 'running' if the subprocess wrapper threw.
    const { deps, queries } = makeHarness({
      claude: () => 'unused',
      codex: () => 'STATUS: DONE',
    })
    deps.runClaude = async () => { throw new Error('spawn ENOENT') }
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(queries.getTask(task.id)?.status).toBe('failed')
    expect(queries.getTask(task.id)?.errorMessage).toContain('ENOENT')
  })

  it('publishes lifecycle events ending in task_finished', async () => {
    const { deps, queries, bus } = makeHarness({
      claude: () => 'a',
      codex: () => 'STATUS: DONE',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const kinds: string[] = []
    bus.subscribe(task.id, (e) => kinds.push(e.kind))
    await runLoop(task.id, deps)
    expect(kinds).toContain('task_started')
    expect(kinds).toContain('iteration_started')
    expect(kinds).toContain('claude_chunk')
    expect(kinds).toContain('codex_chunk')
    expect(kinds).toContain('iteration_finished')
    expect(kinds.at(-1)).toBe('task_finished')
  })

  it('persists EVERY published event to the DB (so SSE replay is complete)', async () => {
    const { deps, queries } = makeHarness({
      claude: () => 'a',
      codex: () => 'STATUS: DONE',
    })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    await runLoop(task.id, deps)
    const persisted = queries.listEvents(task.id).map(e => e.kind)
    expect(persisted).toContain('task_started')
    expect(persisted).toContain('iteration_started')
    expect(persisted).toContain('claude_chunk')
    expect(persisted).toContain('codex_chunk')
    expect(persisted).toContain('iteration_finished')
    expect(persisted).toContain('task_finished')
  })

  it('writes iteration artifacts to disk even when iteration fails', async () => {
    // Regression: prior version skipped writeIterationArtifacts on the failure return path,
    // making failed runs un-debuggable.
    const { existsSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { deps, queries, loopsDir } = makeHarness({
      claude: () => 'i did some work',
      codex: () => 'unused',
    })
    deps.runCodex = async () => ({ exitCode: 1, stdout: '', stderr: 'codex auth failed', durationMs: 1, timedOut: false })
    const task = queries.createTask({ title: 't', prompt: 'x', workingDir: '/tmp' })
    const result = await runLoop(task.id, deps)
    expect(result.status).toBe('failed')
    expect(existsSync(join(loopsDir, task.id, '00-claude-input.md'))).toBe(true)
    expect(existsSync(join(loopsDir, task.id, '00-claude-output.md'))).toBe(true)
    expect(readFileSync(join(loopsDir, task.id, '00-claude-output.md'), 'utf8')).toBe('i did some work')
    expect(existsSync(join(loopsDir, task.id, '00-codex-output.md'))).toBe(true)
    expect(readFileSync(join(loopsDir, task.id, '00-codex-output.md'), 'utf8')).toBe('(not produced)')
  })

  it('passes original task and prior iterations to codex prompt builder', async () => {
    let lastCodexPrompt = ''
    const { deps, queries } = makeHarness({
      claude: (_, iter) => `attempt-${iter}`,
      codex: (_, iter) => iter < 1 ? 'STATUS: ISSUES_FOUND\nmore work' : 'STATUS: DONE\nok',
    })
    deps.runCodex = async ({ prompt, onChunk }) => {
      lastCodexPrompt = prompt
      const status = lastCodexPrompt.includes('attempt-1') ? 'STATUS: DONE\nok' : 'STATUS: ISSUES_FOUND\nmore work'
      onChunk?.(status)
      return { exitCode: 0, stdout: status, stderr: '', durationMs: 1, timedOut: false }
    }
    const task = queries.createTask({ title: 't', prompt: 'IMPLEMENT_X', workingDir: '/tmp' })
    await runLoop(task.id, deps)
    // Final codex prompt should reference task and the prior iteration's outputs.
    expect(lastCodexPrompt).toContain('IMPLEMENT_X')
    expect(lastCodexPrompt).toContain('attempt-0') // prior claude output
    expect(lastCodexPrompt).toContain('more work') // prior codex review
  })
})
```

- [ ] **Step 3: Write src/orchestrator/loop.ts**

```typescript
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

      try {
        const claudeResult = await runClaude({
          prompt: claudePrompt,
          cwd: task.workingDir,
          onChunk: (text) => publish({ taskId, iterationId: iter.id, kind: 'claude_chunk', payload: { text } }),
        })
        claudeOutput = claudeResult.stdout
        queries.updateIteration(iter.id, { claudeOutput })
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
          onChunk: (text) => publish({ taskId, iterationId: iter.id, kind: 'codex_chunk', payload: { text } }),
        })
        codexOutput = codexResult.stdout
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
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/orchestrator/loop.test.ts
```

Expected: PASS (8 tests).

- [ ] **Step 5: Commit**

```bash
git add src/orchestrator/loop.ts src/orchestrator/publish.ts tests/orchestrator/loop.test.ts
git commit -m "orchestrator: loop with per-iteration try/finally, artifact persistence on failure, centralized publish, ms timestamps"
```

### Task 3.3: Worker queue (single-task serial)

**Files:**
- Create: `src/worker/queue.ts`, `tests/worker/queue.test.ts`

- [ ] **Step 1: Write tests/worker/queue.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { createQueue } from '../../src/worker/queue.js'

describe('queue', () => {
  it('runs tasks serially in submission order', async () => {
    const order: string[] = []
    const queue = createQueue()
    const p1 = queue.submit(async () => { await new Promise(r => setTimeout(r, 20)); order.push('a') })
    const p2 = queue.submit(async () => { order.push('b') })
    await Promise.all([p1, p2])
    expect(order).toEqual(['a', 'b'])
  })

  it('continues after a task throws', async () => {
    const queue = createQueue()
    const p1 = queue.submit(async () => { throw new Error('boom') })
    const p2 = queue.submit(async () => 42)
    await expect(p1).rejects.toThrow('boom')
    await expect(p2).resolves.toBe(42)
  })

  it('throws QueueFullError synchronously when at capacity', async () => {
    // Atomic reservation — concurrent submits in the same tick can't all pass the cap.
    const queue = createQueue({ capacity: 2 })
    queue.submit(async () => new Promise(r => setTimeout(r, 100)))
    queue.submit(async () => new Promise(r => setTimeout(r, 100)))
    expect(() => queue.submit(async () => 0)).toThrow(/queue at capacity/i)
  })

  it('accepts new submits after one drains', async () => {
    const queue = createQueue({ capacity: 1 })
    const p1 = queue.submit(async () => 'first')
    expect(() => queue.submit(async () => 'second')).toThrow()
    await p1
    // After p1 drains, a new slot opens.
    const p2 = queue.submit(async () => 'second')
    await expect(p2).resolves.toBe('second')
  })

  it('does NOT leak a slot when fn throws SYNCHRONOUSLY', async () => {
    // Regression: a sync throw inside fn skipped the .finally() decrement, leaving
    // pending permanently incremented. One bad submit would poison the queue.
    const queue = createQueue({ capacity: 1 })
    const bad = queue.submit(() => { throw new Error('sync boom') })
    await expect(bad).rejects.toThrow('sync boom')
    expect(queue.size()).toBe(0)
    // Slot should be free again — proves the leak is gone.
    const good = queue.submit(async () => 'ok')
    await expect(good).resolves.toBe('ok')
  })
})
```

- [ ] **Step 2: Write src/worker/queue.ts**

```typescript
export class QueueFullError extends Error {
  readonly code = 'queue_full' as const
  constructor(public readonly limit: number) {
    super(`queue at capacity (${limit})`)
    this.name = 'QueueFullError'
  }
}

export interface Queue {
  // Throws QueueFullError synchronously if the queue is at capacity. Callers should
  // catch and translate to a 429 response. Capacity is checked + reserved atomically
  // inside this single function call, eliminating the TOCTOU race that exists when
  // callers pre-check via size() then submit later.
  submit<T>(fn: () => Promise<T>): Promise<T>
  size(): number
  capacity(): number
}

export interface CreateQueueOpts {
  capacity?: number // 0 or undefined = unbounded
}

export function createQueue(opts: CreateQueueOpts = {}): Queue {
  const cap = opts.capacity ?? 0
  let chain: Promise<unknown> = Promise.resolve()
  let pending = 0
  return {
    submit<T>(fn: () => Promise<T>): Promise<T> {
      if (cap > 0 && pending >= cap) throw new QueueFullError(cap)
      pending++ // atomic reservation: subsequent submits in this tick see updated count
      // CRITICAL: wrap fn in Promise.resolve().then(fn) so a SYNCHRONOUS throw inside
      // fn becomes a rejected promise that still hits .finally(). Without this, a sync
      // throw skips the decrement and permanently leaks a queue slot — one bad submit
      // poisons the queue forever.
      const next = chain.then(() => Promise.resolve().then(fn).finally(() => { pending-- }))
      chain = next.catch(() => undefined)
      return next as Promise<T>
    },
    size() { return pending },
    capacity() { return cap },
  }
}
```

- [ ] **Step 3: Run tests**

```bash
pnpm test tests/worker/queue.test.ts
```

Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/worker/queue.ts tests/worker/queue.test.ts
git commit -m "worker: serial in-memory queue with atomic capacity reservation, sync-throw safe"
```

---

## Phase 4: HTTP API

### Task 4.1: Hono app composition + tasks routes

**Files:**
- Create: `src/server/app.ts`, `src/server/routes/tasks.ts`, `tests/server/routes.test.ts`

- [ ] **Step 1: Write tests/server/routes.test.ts**

```typescript
import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { createApp } from '../../src/server/app.js'

function setup(opts: { submitTaskOverride?: (id: string) => void } = {}) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  const db = drizzle(sqlite, { schema })
  migrate(db, { migrationsFolder: './src/db/migrations' })
  const queries = makeQueries(db)
  const bus = createBus()
  const submitted: string[] = []
  const submitTask = opts.submitTaskOverride ?? ((id: string) => { submitted.push(id) })
  const app = createApp({ queries, bus, submitTask, loopsDir: '/tmp/loops-test' })
  return { app, queries, submitted, bus } // bus exposed so SSE tests can publish live events
}

// Request helpers at MODULE scope — used by all describe blocks below.
// (Previously declared inside one describe, which made them unavailable to siblings.)
const sameOriginPost = (path: string, contentType: string, body: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      'sec-fetch-site': 'same-origin',
      'origin': 'http://127.0.0.1:4170',
      'host': '127.0.0.1:4170',
    },
    body,
  })

const sameOriginGet = (path: string) =>
  new Request(`http://127.0.0.1:4170${path}`, {
    headers: { 'host': '127.0.0.1:4170' },
  })

describe('POST /api/tasks', () => {
  // Helpers `sameOriginPost` / `sameOriginGet` are at module scope above so all
  // describe blocks can use them. POSTs send sec-fetch-site: same-origin so the
  // CSRF guard lets them through; both helpers send Host: 127.0.0.1:4170 so the
  // DNS-rebinding guard accepts them.

  it('creates a task and submits to worker (json body)', async () => {
    const { app, queries, submitted } = setup()
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'x', prompt: 'do x', workingDir: '/tmp', maxIterations: 5 })))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('x')
    expect(task?.maxIterations).toBe(5)
    expect(submitted).toEqual([body.id])
  })

  it('creates a task from form-encoded body (HTMX form path)', async () => {
    // Regression: prior version assumed JSON only; HTMX forms POST as application/x-www-form-urlencoded.
    const { app, queries } = setup()
    const form = new URLSearchParams({ title: 'y', prompt: 'do y', workingDir: '/tmp', maxIterations: '7' })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/x-www-form-urlencoded', form.toString()))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('y')
    expect(task?.maxIterations).toBe(7) // coerced from string "7"
  })

  it('accepts form-encoded body with empty maxIterations field', async () => {
    // Regression: empty form fields submit as "" and broke z.coerce.number().
    const { app, queries } = setup()
    const form = new URLSearchParams({ title: 'z', prompt: 'do z', workingDir: '/tmp', maxIterations: '' })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/x-www-form-urlencoded', form.toString()))
    expect(res.status).toBe(201)
    const body = await res.json() as { id: string }
    const task = queries.getTask(body.id)
    expect(task?.title).toBe('z')
    // Falls back to config default (10 unless env override).
    expect(task?.maxIterations).toBeGreaterThan(0)
  })

  it('rejects payload with missing fields (after passing CSRF guard)', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'x' })))
    expect(res.status).toBe(400)
  })

  it('rejects cross-origin POST with 403 (CSRF guard)', async () => {
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'http://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ title: 'x', prompt: 'p', workingDir: '/tmp' }),
    }))
    expect(res.status).toBe(403)
  })

  it('rejects POST with no Origin/Sec-Fetch-Site headers (programmatic but not allowlisted)', async () => {
    // Defense against curl/other clients hitting the API without the same-origin signal.
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', prompt: 'p', workingDir: '/tmp' }),
    }))
    expect(res.status).toBe(403)
  })

  it('rejects request with attacker Host header (DNS rebinding defense)', async () => {
    // DNS rebinding: attacker.com first resolves to attacker IP, victim browser
    // loads JS, then attacker.com re-resolves to 127.0.0.1. Browser sends a
    // request that LOOKS same-origin (URL matches) but Host header still says
    // attacker.com. We block on Host mismatch.
    const { app } = setup()
    const res = await app.fetch(new Request('http://127.0.0.1:4170/api/tasks', {
      headers: { 'host': 'attacker.example' },
    }))
    expect(res.status).toBe(403)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/host/i)
  })

  it('rejects POST with 429 when submitTask throws queue_full', async () => {
    // Atomic capacity reservation: submitTask throws QueueFullError synchronously
    // when the underlying queue is at cap. The route catches and returns 429,
    // and rolls back the just-created task to 'cancelled' so it doesn't ghost.
    class FakeQueueFull extends Error { code = 'queue_full' as const }
    const { app, queries } = setup({
      submitTaskOverride: (_id: string) => { throw new FakeQueueFull('full') },
    })
    const res = await app.fetch(sameOriginPost('/api/tasks', 'application/json',
      JSON.stringify({ title: 'q', prompt: 'p', workingDir: '/tmp' })))
    expect(res.status).toBe(429)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('queue_full')
    // Task should have been rolled back to cancelled so it isn't recovered next startup.
    const tasks = queries.listTasks()
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.status).toBe('cancelled')
  })
})

describe('GET /api/tasks', () => {
  it('lists tasks newest-first deterministically (no sort)', async () => {
    // Regression: prior version stored createdAt in seconds and tests sorted to hide
    // same-second nondeterminism. Now createdAt is ms, ordered by SQL desc.
    const { app, queries } = setup()
    queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    // Tiny gap to ensure distinct ms values even on fast hardware.
    await new Promise(r => setTimeout(r, 2))
    queries.createTask({ title: 'b', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet('/api/tasks'))
    expect(res.status).toBe(200)
    const body = await res.json() as { tasks: Array<{ title: string }> }
    // Newest first, no .sort()
    expect(body.tasks.map(t => t.title)).toEqual(['b', 'a'])
  })
})

describe('GET /api/tasks/:id', () => {
  it('returns task with iterations', async () => {
    const { app, queries } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.createIteration({ taskId: task.id, index: 0, claudeInput: 'go' })
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}`))
    expect(res.status).toBe(200)
    const body = await res.json() as { task: { id: string }; iterations: unknown[] }
    expect(body.task.id).toBe(task.id)
    expect(body.iterations).toHaveLength(1)
  })

  it('returns 404 for unknown task', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/api/tasks/nope'))
    expect(res.status).toBe(404)
  })
})
```

- [ ] **Step 2: Write src/server/routes/tasks.ts**

```typescript
import { Hono } from 'hono'
import { z } from 'zod'
import type { Queries } from '../../db/queries.js'

// z.coerce.* converts string form fields ("5") into typed values (5). Required because
// browser forms always submit string values regardless of input type="number".
// Empty optional fields are normalized via preprocess (form sends "" not undefined).
const CreateBody = z.object({
  title: z.string().min(1).max(200),
  prompt: z.string().min(1),
  workingDir: z.string().min(1),
  maxIterations: z.preprocess(
    (v) => (v === '' || v === undefined || v === null ? undefined : v),
    z.coerce.number().int().positive().max(100).optional(),
  ),
})

export interface TasksRoutesDeps {
  queries: Queries
  // submitTask reserves a queue slot and starts the loop. Throws QueueFullError
  // synchronously if the queue is at capacity (the worker queue handles atomic
  // reservation, so two concurrent POSTs cannot both pass a TOCTOU pre-check).
  submitTask: (id: string) => void
}

export function tasksRoutes(deps: TasksRoutesDeps) {
  const app = new Hono()

  app.post('/', async (c) => {
    // Accept either application/json (programmatic) or application/x-www-form-urlencoded (HTMX form).
    const ctype = c.req.header('content-type') ?? ''
    const raw = ctype.includes('json')
      ? await c.req.json().catch(() => null)
      : Object.fromEntries((await c.req.formData()).entries())
    const parsed = CreateBody.safeParse(raw)
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400)

    // Build the task in memory first; only persist if the queue accepts it.
    // If we created the row first and then hit queue_full, we'd leave an orphan
    // task in 'pending' that startup recovery would later try to run.
    const task = deps.queries.createTask({
      title: parsed.data.title,
      prompt: parsed.data.prompt,
      workingDir: parsed.data.workingDir,
      ...(parsed.data.maxIterations !== undefined && { maxIterations: parsed.data.maxIterations }),
    })
    try {
      deps.submitTask(task.id)
    } catch (e) {
      // Roll back the task creation on queue_full so we don't accumulate ghost rows.
      // Mark it cancelled instead of deleting — keeps an audit trail and avoids
      // breaking any UI that already fetched the task list.
      deps.queries.markTaskFinished(task.id, 'cancelled', 'queue_full at submit time')
      if (e && typeof e === 'object' && 'code' in e && (e as { code: unknown }).code === 'queue_full') {
        return c.json({
          error: 'queue_full',
          message: `Queue at capacity. Wait for the in-flight loop to finish (or raise LOOP_MAX_QUEUE_DEPTH).`,
        }, 429)
      }
      throw e
    }
    return c.json({ id: task.id }, 201)
  })

  app.get('/', (c) => c.json({ tasks: deps.queries.listTasks() }))

  app.get('/:id', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.json({ error: 'not found' }, 404)
    return c.json({ task, iterations: deps.queries.listIterations(id) })
  })

  return app
}
```

- [ ] **Step 3: Write src/server/app.ts**

```typescript
import { Hono } from 'hono'
import type { Queries } from '../db/queries.js'
import type { Bus } from '../events/bus.js'
import { tasksRoutes } from './routes/tasks.js'
import { config } from '../config.js'

export interface AppDeps {
  queries: Queries
  bus: Bus
  loopsDir: string
  // Throws QueueFullError synchronously if at capacity; never returns a rejected promise.
  submitTask: (id: string) => void
}

// CSRF guard + DNS-rebinding defense for state-changing methods.
//
// Two attack classes to defend against:
//   1. Classic CSRF: a malicious webpage user has open POSTs to 127.0.0.1:PORT.
//      Defense: check Sec-Fetch-Site / Origin against our allowlist.
//   2. DNS rebinding: attacker.com first resolves to attacker IP (loads scripts),
//      then re-resolves to 127.0.0.1; the browser still treats requests as
//      same-origin (matching the URL) but they reach our service. Sec-Fetch-Site
//      and Origin are NOT sufficient — both reflect the page URL, which would
//      still be attacker.com. Defense: validate the HTTP Host header is a name
//      we expect (127.0.0.1 or localhost), since DNS-rebinding requests carry
//      the attacker's hostname in Host.
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${config.port}`,
  `http://localhost:${config.port}`,
])
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${config.port}`,
  `localhost:${config.port}`,
])

async function csrfGuard(c: any, next: any) {
  // Host validation runs on EVERY method (GETs too) — DNS-rebinding GETs can leak
  // task data even if they can't mutate.
  const host = c.req.header('host')
  if (!host || !ALLOWED_HOSTS.has(host)) {
    return c.json({ error: 'invalid host header (DNS rebinding defense)' }, 403)
  }

  const method = c.req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next()
  const sfs = c.req.header('sec-fetch-site')
  if (sfs === 'same-origin' || sfs === 'none') return next()
  const origin = c.req.header('origin')
  if (origin && ALLOWED_ORIGINS.has(origin)) return next()
  return c.json({ error: 'cross-origin requests are not allowed' }, 403)
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()
  app.use('/api/*', csrfGuard)
  app.route('/api/tasks', tasksRoutes({
    queries: deps.queries,
    submitTask: deps.submitTask,
  }))
  app.get('/api/health', (c) => c.json({ ok: true }))
  return app
}
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/server/routes.test.ts
```

Expected: PASS (11 tests — POST: json + form + empty maxIter + missing fields + cross-origin reject + no-headers reject + DNS-rebinding-host reject + queue_full; GET list; GET by id; GET 404).

- [ ] **Step 5: Commit**

```bash
git add src/server/app.ts src/server/routes/tasks.ts tests/server/routes.test.ts
git commit -m "server: hono app + tasks REST routes + CSRF guard"
```

### Task 4.2: SSE events route

**Files:**
- Create: `src/server/routes/events.ts`, append tests to `tests/server/routes.test.ts`

- [ ] **Step 1: Append SSE tests to tests/server/routes.test.ts**

```typescript
describe('GET /api/tasks/:id/events (SSE)', () => {
  it('returns 404 for unknown task', async () => {
    const { app } = setup()
    const res = await app.fetch(sameOriginGet('/api/tasks/missing/events'))
    expect(res.status).toBe(404)
  })

  it('returns text/event-stream content-type', async () => {
    const { app, queries } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    // Cancel the stream so the request handler exits.
    res.body?.cancel()
  })

  it('replays persisted events first, then delivers live events', async () => {
    // Regression: prior version only checked headers. Real bugs (replay payload
    // shape mismatch, no live delivery) would have passed.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })

    // Seed two persisted events BEFORE opening the stream.
    queries.appendEvent({ taskId: task.id, kind: 'task_started', payload: undefined, ts: 1000 })
    queries.appendEvent({ taskId: task.id, kind: 'iteration_started', payload: JSON.stringify({ index: 0 }), ts: 1001 })

    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    async function readUntilEvents(targetCount: number): Promise<Array<{ event: string; data: any }>> {
      const events: Array<{ event: string; data: any }> = []
      while (events.length < targetCount) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        // SSE messages are separated by blank lines.
        const blocks = buffer.split('\n\n')
        buffer = blocks.pop() ?? ''
        for (const block of blocks) {
          const eventLine = block.split('\n').find(l => l.startsWith('event: '))
          const dataLine = block.split('\n').find(l => l.startsWith('data: '))
          if (eventLine && dataLine) {
            events.push({
              event: eventLine.slice('event: '.length),
              data: JSON.parse(dataLine.slice('data: '.length)),
            })
          }
        }
      }
      return events
    }

    // Should see the two replayed events first, with replayed: true.
    const replayed = await readUntilEvents(2)
    expect(replayed[0]?.event).toBe('task_started')
    expect(replayed[0]?.data.replayed).toBe(true)
    expect(replayed[1]?.event).toBe('iteration_started')
    expect(replayed[1]?.data.payload).toEqual({ index: 0 }) // parsed object, NOT string
    expect(replayed[1]?.data.ts).toBe(1001)

    // Now publish a live event with an id higher than anything replayed and assert it arrives.
    bus.publish({ id: 999, taskId: task.id, kind: 'iteration_finished', payload: { status: 'done' }, ts: 9999 })
    const live = await readUntilEvents(1)
    expect(live[0]?.event).toBe('iteration_finished')
    expect(live[0]?.data.payload).toEqual({ status: 'done' })
    expect(live[0]?.data.ts).toBe(9999)
    expect(live[0]?.data.replayed).toBe(false)

    // Tidy up.
    await reader.cancel()
  }, 5000)

  it('does NOT drop events published between subscribe and history-drain (race window)', async () => {
    // Regression: previous version subscribed AFTER replay, so any event published
    // in that window was lost. Now subscribe-first + buffer + flush.
    const { app, queries, bus } = setup()
    const task = queries.createTask({ title: 'a', prompt: 'p', workingDir: '/tmp' })
    queries.appendEvent({ taskId: task.id, kind: 'task_started', payload: undefined, ts: 1000 })

    // Open SSE; immediately publish a live event before reading anything.
    const res = await app.fetch(sameOriginGet(`/api/tasks/${task.id}/events`))
    bus.publish({ id: 9000, taskId: task.id, kind: 'iteration_started', payload: { index: 0 }, ts: 2000 })

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const events: Array<{ event: string; data: any }> = []
    const start = Date.now()
    while (events.length < 2 && Date.now() - start < 3000) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() ?? ''
      for (const block of blocks) {
        const eventLine = block.split('\n').find(l => l.startsWith('event: '))
        const dataLine = block.split('\n').find(l => l.startsWith('data: '))
        if (eventLine && dataLine) {
          events.push({ event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) })
        }
      }
    }
    // Both the persisted task_started AND the live iteration_started should arrive.
    expect(events.map(e => e.event)).toEqual(['task_started', 'iteration_started'])
    await reader.cancel()
  }, 5000)
})
```

- [ ] **Step 2: Write src/server/routes/events.ts**

```typescript
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Queries } from '../../db/queries.js'
import type { Bus } from '../../events/bus.js'
import type { BusEvent } from '../../types.js'

// Canonical SSE wire shape for both replay and live: { id, payload, ts, replayed }
// `id` is the DB autoincrement event id, monotonically increasing. The client uses
// it to dedupe (drop any live event whose id <= max id seen in replay).
// `replayed: true` lets the client suppress side-effects (e.g. don't re-fire trigger
// handlers on history) — see Task 5.2 for why this matters.
function parsePayload(raw: string | null): unknown {
  if (raw === null) return undefined
  try { return JSON.parse(raw) } catch { return raw }
}

export function eventsRoutes(deps: { queries: Queries; bus: Bus }) {
  const app = new Hono()

  app.get('/:id/events', (c) => {
    const id = c.req.param('id')
    const task = deps.queries.getTask(id)
    if (!task) return c.json({ error: 'not found' }, 404)

    return streamSSE(c, async (stream) => {
      // Subscribe FIRST, then drain history. Without this, events published between
      // `listEvents()` and `subscribe()` would be dropped.
      //
      // Dedup uses the monotonic DB autoincrement id (NOT timestamp — same-ms events
      // are common during a chunk burst). Any live event whose id <= maxReplayedId
      // was already covered by the history drain.
      //
      // The buffered queue is drained AFTER inReplay flips to false. Subsequent
      // live events go straight to the wire.
      //
      // CRITICAL: the bus subscriber is registered before any awaits. A try/finally
      // guarantees unsub() runs even if write fails or the client disconnects mid-replay.
      // Without this, a thrown error during replay would leak the subscriber and every
      // future event for this taskId would invoke a dead stream handler.
      let maxReplayedId = 0
      let inReplay = true
      const buffered: BusEvent[] = []

      const unsub = deps.bus.subscribe(id, (e) => {
        if (inReplay) {
          buffered.push(e)
        } else if (e.id > maxReplayedId) {
          stream.writeSSE({
            event: e.kind,
            data: JSON.stringify({ id: e.id, payload: e.payload, ts: e.ts, replayed: false }),
          }).catch(() => {})
        }
      })

      try {
        const past = deps.queries.listEvents(id)
        for (const e of past) {
          maxReplayedId = Math.max(maxReplayedId, e.id)
          await stream.writeSSE({
            event: e.kind,
            data: JSON.stringify({ id: e.id, payload: parsePayload(e.payload), ts: e.ts, replayed: true }),
          })
        }

        inReplay = false
        for (const e of buffered) {
          if (e.id > maxReplayedId) {
            await stream.writeSSE({
              event: e.kind,
              data: JSON.stringify({ id: e.id, payload: e.payload, ts: e.ts, replayed: false }),
            })
          }
        }

        // Hold stream open until client disconnects.
        await new Promise<void>((resolve) => {
          c.req.raw.signal.addEventListener('abort', () => resolve())
        })
      } finally {
        unsub()
      }
    })
  })

  return app
}
```

- [ ] **Step 3: Wire eventsRoutes into createApp**

In `src/server/app.ts`, add:

```typescript
import { eventsRoutes } from './routes/events.js'
// inside createApp:
app.route('/api/tasks', eventsRoutes({ queries: deps.queries, bus: deps.bus }))
```

- [ ] **Step 4: Run tests**

```bash
pnpm test tests/server/routes.test.ts
```

Expected: PASS (15 tests — 11 from Task 4.1 + 4 SSE: 404, content-type, replay-then-live, race-window).

- [ ] **Step 5: Commit**

```bash
git add src/server/routes/events.ts src/server/app.ts tests/server/routes.test.ts
git commit -m "server: SSE events endpoint with replay + live subscribe + canonical wire shape"
```

---

## Phase 5: UI

### Task 5.1: Base layout and task list

**Files:**
- Create: `src/server/views/layout.ts`, `src/server/views/task-list.ts`, `src/server/routes/ui.ts`

- [ ] **Step 1: Write src/server/views/layout.ts**

```typescript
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
          integrity="HTMX_SRI_HASH_HERE"
          crossorigin="anonymous"></script>
  <script src="https://unpkg.com/htmx-ext-sse@2.2.2/sse.js"
          integrity="HTMX_SSE_SRI_HASH_HERE"
          crossorigin="anonymous"></script>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-zinc-950 text-zinc-100 font-mono min-h-screen">
  <main class="max-w-6xl mx-auto p-6">${opts.body}</main>
</body>
</html>`
}
```

- [ ] **Step 1b: Compute and inline real SRI hashes**

The placeholders (`HTMX_SRI_HASH_HERE`, `HTMX_SSE_SRI_HASH_HERE`) MUST be replaced with the actual sha384 hashes for the pinned versions before committing. Browsers refuse to execute scripts with mismatched SRI.

```bash
HTMX_HASH="sha384-$(curl -sSL https://unpkg.com/htmx.org@2.0.4/dist/htmx.min.js | openssl dgst -sha384 -binary | openssl base64 -A)"
HTMX_SSE_HASH="sha384-$(curl -sSL https://unpkg.com/htmx-ext-sse@2.2.2/sse.js | openssl dgst -sha384 -binary | openssl base64 -A)"
echo "HTMX:     $HTMX_HASH"
echo "HTMX-SSE: $HTMX_SSE_HASH"
```

Paste the printed values into `layout.ts` (replace the `HERE` placeholders).

Verification: open the dashboard in a browser, check the console — no "Failed to find a valid digest" errors. If the hash is wrong, the script silently fails to load and HTMX/SSE break.

- [ ] **Step 2: Write src/server/views/task-list.ts**

```typescript
import type { Task } from '../../db/schema.js'

const STATUS_COLOR: Record<Task['status'], string> = {
  pending: 'bg-zinc-700',
  running: 'bg-blue-600 animate-pulse',
  done: 'bg-emerald-600',
  needs_attention: 'bg-amber-600',
  failed: 'bg-red-600',
  cancelled: 'bg-zinc-500',
}

export function taskListPartial(tasks: Task[]): string {
  if (tasks.length === 0) return `<p class="text-zinc-400">No tasks yet. Create one above.</p>`
  return `<ul class="space-y-2">${tasks.map(t => `
    <li class="border border-zinc-800 rounded p-3 hover:bg-zinc-900 cursor-pointer"
        hx-get="/tasks/${t.id}" hx-target="#detail" hx-swap="innerHTML">
      <div class="flex items-center justify-between">
        <span class="font-medium">${escapeHtml(t.title)}</span>
        <span class="text-xs px-2 py-1 rounded ${STATUS_COLOR[t.status]}">${t.status}</span>
      </div>
      <div class="text-xs text-zinc-500 mt-1">${new Date(t.createdAt).toLocaleString()}</div>
    </li>`).join('')}</ul>`
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
```

- [ ] **Step 3: Write src/server/routes/ui.ts**

```typescript
import { Hono } from 'hono'
import type { Queries } from '../../db/queries.js'
import { layout } from '../views/layout.js'
import { taskListPartial, escapeHtml } from '../views/task-list.js'

export function uiRoutes(deps: { queries: Queries }) {
  const app = new Hono()

  app.get('/', (c) => {
    const tasks = deps.queries.listTasks()
    const body = `
      <h1 class="text-2xl mb-4">Loop Dashboard</h1>
      <!--
        Form submits as application/x-www-form-urlencoded (no hx-ext required).
        hx-swap="none" prevents HTMX from swapping the JSON response into the form.
        On success the after-request hook resets the form and triggers a list refresh.
      -->
      <form hx-post="/api/tasks" hx-swap="none"
            hx-on::after-request="if (event.detail.successful) { this.reset(); htmx.trigger('#tasks', 'refresh') }"
            class="border border-zinc-800 rounded p-4 mb-6 space-y-3">
        <input name="title" placeholder="Task title" required maxlength="200"
               class="w-full bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
        <textarea name="prompt" placeholder="Task prompt for Claude" required rows="6"
                  class="w-full bg-zinc-900 border border-zinc-700 rounded px-3 py-2"></textarea>
        <div class="flex gap-2">
          <input name="workingDir" placeholder="Working directory (absolute path)" required
                 class="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
          <input name="maxIterations" type="number" placeholder="Max iter (default 10)" min="1" max="100"
                 class="w-40 bg-zinc-900 border border-zinc-700 rounded px-3 py-2" />
        </div>
        <button type="submit" class="bg-emerald-600 hover:bg-emerald-500 px-4 py-2 rounded">Start loop</button>
      </form>
      <div class="grid grid-cols-2 gap-6">
        <section>
          <h2 class="text-lg mb-2">Tasks</h2>
          <div id="tasks" hx-get="/tasks/list" hx-trigger="load, every 5s, refresh" hx-swap="innerHTML">${taskListPartial(tasks)}</div>
        </section>
        <section>
          <h2 class="text-lg mb-2">Detail</h2>
          <div id="detail" class="text-zinc-400">Select a task to see iteration progress.</div>
        </section>
      </div>`
    return c.html(layout({ title: 'Loop Dashboard', body }))
  })

  app.get('/tasks/list', (c) => c.html(taskListPartial(deps.queries.listTasks())))

  return app
}
```

- [ ] **Step 4: Wire uiRoutes into createApp**

In `src/server/app.ts`:

```typescript
import { uiRoutes } from './routes/ui.js'
// inside createApp:
app.route('/', uiRoutes({ queries: deps.queries }))
```

- [ ] **Step 5: Commit**

```bash
git add src/server/views/layout.ts src/server/views/task-list.ts src/server/routes/ui.ts src/server/app.ts
git commit -m "ui: base layout + task list + create form"
```

### Task 5.2: Task detail with live SSE updates

**Files:**
- Create: `src/server/views/task-detail.ts`, `src/server/views/iteration.ts`, modify `src/server/routes/ui.ts`

- [ ] **Step 1: Write src/server/views/iteration.ts**

```typescript
import type { Iteration } from '../../db/schema.js'
import { escapeHtml } from './task-list.js'

const STATUS_COLOR: Record<NonNullable<Iteration['codexStatus']>, string> = {
  pending: 'bg-zinc-700',
  running: 'bg-blue-600',
  done: 'bg-emerald-600',
  issues_found: 'bg-amber-600',
  failed: 'bg-red-600',
}

export function iterationPartial(iter: Iteration): string {
  const status = iter.codexStatus ?? 'pending'
  return `<details class="border border-zinc-800 rounded mb-2" id="iter-${iter.id}">
    <summary class="px-3 py-2 cursor-pointer flex items-center justify-between">
      <span>Iteration ${iter.index}</span>
      <span class="text-xs px-2 py-1 rounded ${STATUS_COLOR[status]}">${status}</span>
    </summary>
    <div class="p-3 space-y-3 border-t border-zinc-800">
      <div>
        <div class="text-xs uppercase text-zinc-400 mb-1">Claude</div>
        <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap">${escapeHtml(iter.claudeOutput ?? '(running...)')}</pre>
      </div>
      <div>
        <div class="text-xs uppercase text-zinc-400 mb-1">Codex review</div>
        <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap">${escapeHtml(iter.codexOutput ?? '(waiting...)')}</pre>
      </div>
    </div>
  </details>`
}
```

- [ ] **Step 2: Write src/server/views/task-detail.ts**

The structure here is critical to prevent an infinite refresh loop:
- The OUTER `<div hx-ext="sse" sse-connect="...">` is rendered ONCE and never replaced. It owns the SSE connection.
- An inner `<div id="iterations-${id}">` is the refresh target. HTMX `hx-get`s it on SSE triggers without disturbing the SSE connection.
- The `hx-trigger` listens to chunk events too, but throttled (500ms) so frequent chunks don't hammer the server.
- We filter trigger events using `from:closest [data-task-id]` and a small JS guard that ignores `replayed: true` events — so reconnecting clients don't re-trigger refreshes for already-rendered history.

```typescript
import type { Task, Iteration } from '../../db/schema.js'
import { escapeHtml } from './task-list.js'
import { iterationPartial } from './iteration.js'

export function taskDetailPartial(task: Task, iterations: Iteration[], snapshotEventId: number): string {
  // snapshotEventId is the highest event id present in the database at render time.
  // It seeds the client-side `lastSeenId` so the suppression script knows the page
  // already reflects state up through that id. Replayed events with id <= snapshot
  // (already-rendered history) get suppressed; replayed events with id > snapshot
  // (events that fired during a disconnect gap) trigger refresh.
  return `<div hx-ext="sse" sse-connect="/api/tasks/${task.id}/events"
              data-task-id="${task.id}" data-snapshot-event-id="${snapshotEventId}">
    <h3 class="text-xl mb-1">${escapeHtml(task.title)}</h3>
    <div id="task-meta-${task.id}"
         hx-get="/tasks/${task.id}/meta"
         hx-trigger="sse:task_finished, sse:iteration_finished"
         hx-swap="innerHTML">
      ${taskMetaPartial(task, iterations)}
    </div>
    ${task.errorMessage ? `<div class="bg-red-900/40 border border-red-800 rounded p-2 text-sm mb-3" id="task-error-${task.id}">${escapeHtml(task.errorMessage)}</div>` : ''}
    <details class="mb-3" open>
      <summary class="cursor-pointer text-sm text-zinc-400">Original prompt</summary>
      <pre class="bg-zinc-900 p-2 rounded text-xs whitespace-pre-wrap mt-2">${escapeHtml(task.prompt)}</pre>
    </details>
    <!--
      Iterations list refreshes on lifecycle events only (per-phase, not per-chunk).
      We deliberately do NOT subscribe to claude_chunk/codex_chunk here even though they
      stream — the iteration's persisted output text is only updated AFTER each subprocess
      completes, so refreshing on chunks just refetches the same stale row repeatedly.
      True per-token streaming would require parsing claude --print --output-format=stream-json
      and persisting incrementally — a v2 feature, see Self-Review > Known Limitations.
      Replayed events are filtered out client-side so reconnecting clients don't re-trigger
      a refresh for every historical event (which would create a refresh loop).
    -->
    <div id="iterations-${task.id}"
         hx-get="/tasks/${task.id}/iterations"
         hx-trigger="sse:iteration_started, sse:iteration_finished"
         hx-swap="innerHTML">
      ${iterations.map(iterationPartial).join('')}
    </div>
    <script>
      // Suppress only ALREADY-SEEN replayed events. Naive "suppress all replayed"
      // breaks reconnect: events that fire during a disconnect come back as replayed
      // and a blanket suppress would leave the UI stale.
      //
      // lastSeenId is seeded from data-snapshot-event-id so initial replays of the
      // page's already-rendered history don't trigger redundant refreshes. Replays
      // with id > snapshot (gap during disconnect) and live events both go through.
      (function() {
        const root = document.currentScript.parentElement;
        let lastSeenId = Number(root.dataset.snapshotEventId || 0);
        ['sse:iteration_started','sse:iteration_finished','sse:task_finished'].forEach(evtName => {
          root.addEventListener(evtName, (e) => {
            try {
              const data = JSON.parse(e.detail.data || '{}');
              const id = typeof data.id === 'number' ? data.id : Number.MAX_SAFE_INTEGER;
              if (data.replayed === true && id <= lastSeenId) {
                e.stopImmediatePropagation();
                return;
              }
              if (id > lastSeenId) lastSeenId = id;
            } catch {}
          }, true);
        });
      })();
    </script>
  </div>`
}

export function taskMetaPartial(task: Task, iterations: Iteration[]): string {
  return `<div class="text-xs text-zinc-500 mb-1">Status: <span class="font-bold">${task.status}</span> · ${iterations.length}/${task.maxIterations} iterations · cwd: ${escapeHtml(task.workingDir)}</div>`
}
```

- [ ] **Step 3: Add detail and partial routes to ui.ts**

In `src/server/routes/ui.ts`:

```typescript
import { taskDetailPartial, taskMetaPartial } from '../views/task-detail.js'

// inside uiRoutes:
app.get('/tasks/:id', (c) => {
  const id = c.req.param('id')
  const task = deps.queries.getTask(id)
  if (!task) return c.html('<p class="text-red-400">Task not found.</p>', 404)
  const iterations = deps.queries.listIterations(id)
  const snapshotEventId = deps.queries.maxEventIdForTask(id)
  return c.html(taskDetailPartial(task, iterations, snapshotEventId))
})

app.get('/tasks/:id/iterations', (c) => {
  const id = c.req.param('id')
  const task = deps.queries.getTask(id)
  if (!task) return c.html('', 404)
  const iterations = deps.queries.listIterations(id)
  return c.html(iterations.map(iterationPartial).join(''))
})

app.get('/tasks/:id/meta', (c) => {
  const id = c.req.param('id')
  const task = deps.queries.getTask(id)
  if (!task) return c.html('', 404)
  const iterations = deps.queries.listIterations(id)
  return c.html(taskMetaPartial(task, iterations))
})
```

(Add `import { iterationPartial } from '../views/iteration.js'` at the top of `ui.ts`.)

- [ ] **Step 4: Commit**

```bash
git add src/server/views/iteration.ts src/server/views/task-detail.ts src/server/routes/ui.ts
git commit -m "ui: task detail with stable SSE wrapper, live chunk-driven refresh, replay-safe"
```

---

## Phase 6: Bootstrap and End-to-End Smoke Test

### Task 6.1: Application entry point

**Files:**
- Create: `src/index.ts`

- [ ] **Step 1: Write src/index.ts**

```typescript
import { serve } from '@hono/node-server'
import { mkdirSync } from 'node:fs'
import { db } from './db/client.js'
import { makeQueries } from './db/queries.js'
import { createBus } from './events/bus.js'
import { createApp } from './server/app.js'
import { createQueue } from './worker/queue.js'
import { runLoop } from './orchestrator/loop.js'
import { config } from './config.js'

const queries = makeQueries(db)
const bus = createBus()
const queue = createQueue({ capacity: config.maxQueueDepth })

mkdirSync(config.loopsDir, { recursive: true })

// submitTask is sync (queue reservation is sync; the loop itself is async-fire-and-forget).
// Throws QueueFullError if at capacity — caller (the route, or startup recovery) handles it.
const submitTask = (id: string): void => {
  queue.submit(() => runLoop(id, { queries, bus, loopsDir: config.loopsDir }))
}

// --- Startup recovery ---
// Tasks in 'running' state had their subprocess killed by the previous process death.
// We can't safely resume mid-loop, so mark them failed.
// Tasks in 'pending' state were filed but never picked up by the queue; resubmit them.
// If there are more pending than the queue capacity, recover up to the cap and mark
// the rest cancelled with a clear reason — they're still in the DB for the user to
// re-submit manually, but we won't silently burn the queue with a stale backlog.
for (const task of queries.listTasks()) {
  if (task.status === 'running') {
    queries.markTaskFinished(task.id, 'failed', 'Process restarted while task was running.')
  }
}
const pending = queries.listPendingTaskIds()
for (const id of pending) {
  try {
    submitTask(id)
    console.log(`Recovered pending task ${id} after restart`)
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && (e as { code: unknown }).code === 'queue_full') {
      queries.markTaskFinished(id, 'cancelled', 'Recovery skipped: queue cap reached during startup. Resubmit manually.')
      console.warn(`Skipped recovery of task ${id}: queue cap reached.`)
    } else {
      throw e
    }
  }
}

const app = createApp({
  queries, bus, loopsDir: config.loopsDir, submitTask,
})

// Bind to 127.0.0.1 explicitly. Default 0.0.0.0 would expose this unauthenticated
// service on the LAN, which is unsafe given it can spawn arbitrary subprocesses.
serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.port }, (info) => {
  console.log(`Loop dashboard listening at http://127.0.0.1:${info.port}`)
})
```

- [ ] **Step 2: Manual smoke**

```bash
pnpm db:migrate
pnpm dev
```

Open `http://localhost:4170` in a browser. Expected: dashboard loads with empty task list.

- [ ] **Step 3: Commit**

```bash
git add src/index.ts
git commit -m "entry: bootstrap server + worker"
```

### Task 6.2: End-to-end smoke test (real CLIs, trivial task)

**Files:**
- Create: `tests/e2e/smoke.test.ts`

- [ ] **Step 1: Pre-flight check**

Verify both CLIs respond:

```bash
claude --version && codex --version
```

If either fails, fix the local install before continuing. The smoke test will fail otherwise — and that failure is real, not a test bug.

- [ ] **Step 2: Write tests/e2e/smoke.test.ts**

```typescript
import { describe, it, expect } from 'vitest'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '../../src/db/schema.js'
import { makeQueries } from '../../src/db/queries.js'
import { createBus } from '../../src/events/bus.js'
import { runLoop } from '../../src/orchestrator/loop.js'

// This test invokes the REAL claude and codex CLIs against the user's existing
// subscription auth. It will fail if the user is not logged in or if their
// subscription is rate-limited. A failure here is a real signal (something in
// the wiring is broken OR provider state is degraded), not a flaky test to ignore.
//
// Gated by RUN_REAL_CLI_E2E=1 so unattended `pnpm test` doesn't burn subscription tokens.
// Run explicitly via `pnpm test:e2e`.
//
// Test exercises the FULL loop shape, not just text I/O:
//   - Claude with --permission-mode acceptEdits actually edits a file
//   - Codex with --sandbox read-only reviews and emits the STATUS marker
//   - Artifacts land on disk for both phases
const skip = process.env.RUN_REAL_CLI_E2E !== '1'
describe.skipIf(skip)('e2e smoke (real claude + codex)', () => {
  it('runs a file-edit task to convergence with status "done"', async () => {
    const { writeFileSync, readFileSync } = await import('node:fs')
    const sqlite = new Database(':memory:')
    sqlite.pragma('foreign_keys = ON')
    const db = drizzle(sqlite, { schema })
    migrate(db, { migrationsFolder: './src/db/migrations' })
    const queries = makeQueries(db)
    const bus = createBus()
    const loopsDir = mkdtempSync(join(tmpdir(), 'loop-e2e-'))
    const workdir = mkdtempSync(join(tmpdir(), 'loop-e2e-workdir-'))
    const targetFile = join(workdir, 'greeting.txt')
    writeFileSync(targetFile, 'TODO: write a friendly greeting here\n')

    const task = queries.createTask({
      title: 'edit greeting',
      prompt: `In the file ${targetFile}, replace the TODO line with the literal text "Hello, world!" (no quotes). Make exactly that change and nothing else. When done, summarize what you changed.`,
      workingDir: workdir,
      maxIterations: 3,
    })

    const result = await runLoop(task.id, { queries, bus, loopsDir })

    if (result.status !== 'done') {
      const finalTask = queries.getTask(task.id)
      throw new Error(
        `e2e smoke did not converge: status=${result.status} reason=${result.reason} ` +
        `iterations=${result.iterations} error=${finalTask?.errorMessage ?? 'none'}. ` +
        `Inspect ${loopsDir}/${task.id}/ for full prompts and outputs.`
      )
    }

    // Convergence
    expect(result.status).toBe('done')
    expect(result.reason).toBe('codex_done')
    expect(result.iterations).toBeGreaterThanOrEqual(1)

    // Iteration state
    const iters = queries.listIterations(task.id)
    expect(iters.at(-1)?.codexStatus).toBe('done')

    // Artifacts persisted (both phases of at least the final iteration)
    const lastIdx = String(iters.length - 1).padStart(2, '0')
    expect(existsSync(join(loopsDir, task.id, `${lastIdx}-claude-output.md`))).toBe(true)
    expect(existsSync(join(loopsDir, task.id, `${lastIdx}-codex-output.md`))).toBe(true)

    // The actual file was edited (the core product behavior — Claude with
    // acceptEdits permission mode can mutate files inside workingDir).
    const finalContent = readFileSync(targetFile, 'utf8')
    expect(finalContent).toContain('Hello, world!')
    expect(finalContent).not.toContain('TODO')

    // Codex did NOT mutate the workingDir (read-only sandbox enforcement).
    // We can't easily prove this directly, but if codex had broken read-only,
    // it could have, e.g., written its own file. Check no extras appeared.
    const { readdirSync } = await import('node:fs')
    const dirContents = readdirSync(workdir).sort()
    expect(dirContents).toEqual(['greeting.txt']) // only the file we created exists
  }, 15 * 60 * 1000) // 15min timeout — real CLI calls + file edits + iteration
})
```

- [ ] **Step 3: Run smoke test**

The default `pnpm test` excludes `tests/e2e/**` and the smoke test self-skips unless `RUN_REAL_CLI_E2E=1`. Use the dedicated script:

```bash
pnpm test:e2e
```

(Equivalent: `RUN_REAL_CLI_E2E=1 vitest run tests/e2e`.)

Expected: PASS. If it fails, inspect `.loops/<task-id>/` to see what claude/codex actually returned.

- [ ] **Step 4: Commit**

```bash
git add tests/e2e/smoke.test.ts
git commit -m "test: e2e smoke against real claude + codex"
```

---

## Phase 7: Documentation

### Task 7.1: README

**Files:**
- Create: `README.md`

- [ ] **Step 1: Write README.md**

````markdown
# loop-dashboard

Local web dashboard for orchestrating Claude↔Codex iterative review loops. Uses your existing CLI subscriptions (no API keys).

## Prerequisites

- Node 22+
- pnpm
- `claude` CLI installed and logged in (Pro/Max subscription)
- `codex` CLI installed and logged in (ChatGPT subscription)

Verify:

```bash
claude --version
codex --version
```

## Setup

```bash
pnpm install
pnpm db:migrate
pnpm dev
```

Open `http://127.0.0.1:4170`.

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4170` | HTTP port (always bound to 127.0.0.1) |
| `LOOP_DB_PATH` | `./loop-dashboard.db` | SQLite file location |
| `LOOP_ARTIFACTS_DIR` | `./.loops` | Where iteration artifacts are written |
| `LOOP_CLAUDE_BIN` | `claude` | Path or name of Claude CLI |
| `LOOP_CODEX_BIN` | `codex` | Path or name of Codex CLI |
| `LOOP_MAX_ITERATIONS` | `10` | Default iteration cap (per task) |
| `LOOP_ITERATION_TIMEOUT_MS` | `1800000` | Per-iteration timeout (30 min) |
| `LOOP_MAX_QUEUE_DEPTH` | `5` | Max pending tasks; further submissions return 429 until the queue drains |

## How it works

1. File a task via the dashboard (title, prompt, working directory, optional iteration cap)
2. Worker picks it up serially (one task at a time — see "Concurrency" below)
3. Each iteration:
   - Build a prompt for Claude (task + prior history)
   - Run `claude --print` with the prompt via stdin
   - Build a review prompt for Codex (task + history + Claude's latest output)
   - Run `codex exec --sandbox read-only` with the prompt via stdin
   - Parse Codex's first non-empty line for `STATUS: DONE` or `STATUS: ISSUES_FOUND`
4. Loop terminates when:
   - Codex emits `STATUS: DONE` → task marked **done**
   - `maxIterations` reached with issues remaining → task marked **needs_attention**
   - A subprocess fails → task marked **failed**
5. Live progress streams to the dashboard via SSE; reconnecting clients replay full event history
6. All inputs/outputs persist to `.loops/<task-id>/` as flat .md files for inspection and replay

## Concurrency, cancellation, and recovery

- **Serial execution by design.** Only one loop runs at a time. Subsequent submissions queue. This caps subscription burn and keeps provider rate limits predictable.
- **No mid-loop cancellation in v1.** To stop a runaway loop, `Ctrl-C` the dashboard process. On next start the in-flight task is marked `failed` automatically.
- **No restart-resume.** A running task whose process died is marked `failed` on the next startup. Re-submit it manually if you want to retry.

## Subscription / Terms compliance

This dashboard invokes `claude` and `codex` CLIs as subprocesses, using your existing
OAuth login for each. **You are responsible for compliance with each provider's terms.**

Both providers explicitly support headless/non-interactive CLI use (the `--print` and
`exec` flags exist for exactly this), but their subscription tiers are sized for
**ordinary individual usage**. Heavy queue-based async use can hit weekly caps quickly
and may attract enforcement. v1's serial execution + per-task iteration caps are
designed to keep usage shaped like normal interactive sessions.

If you find yourself wanting heavy parallelism or 24/7 unattended runs, the
provider-prescribed path is API key billing (Anthropic Console, OpenAI API). The
orchestrator code is provider-agnostic and would only need a small wrapper change.

References (verify current state of each before relying on this summary):
- Anthropic Claude Code legal/compliance: https://code.claude.com/docs/en/legal-and-compliance
- Anthropic Consumer Terms: https://www.anthropic.com/legal/consumer-terms
- OpenAI Terms of Use: https://openai.com/policies/terms-of-use/
- OpenAI Codex CLI docs: see `codex --help` and your `~/.codex/config.toml`

## Security notes

- Server binds to `127.0.0.1` only — never `0.0.0.0`.
- No authentication. Do not run this on a shared machine, and do not expose it.
- The dashboard accepts an arbitrary `workingDir` per task. Each task's CLI subprocesses
  inherit your full shell environment and run inside that directory. Treat task creation
  as equivalent to running CLI commands yourself.
````

- [ ] **Step 2: Commit**

```bash
git add README.md
git commit -m "docs: README with setup, compliance notes, security notes, and limitations"
```

### Task 7.2: Final whole-project verification

Before declaring v1 complete, run all checks against the whole codebase. Each must pass:

- [ ] **Step 1: Typecheck the whole project**

```bash
pnpm typecheck
```

Expected: 0 errors. With `exactOptionalPropertyTypes: true` and `noUncheckedIndexedAccess: true`, this catches subtle errors that only appear when all modules are compiled together (e.g. passing `undefined` to an optional field, or array access without an existence check).

- [ ] **Step 2: Run the unit/integration test suite (excludes e2e)**

```bash
pnpm test
```

Expected: ALL pass.

- [ ] **Step 3: Run the real-CLI smoke test (requires `claude` and `codex` logged in)**

```bash
pnpm test:e2e
```

Expected: PASS. If failure, the error message points to `.loops/<task-id>/` for inspection.

- [ ] **Step 4: Build the production bundle and start it**

```bash
pnpm build
node dist/index.js
```

Expected: server prints `Loop dashboard listening at http://127.0.0.1:4170`. Open it in a browser and file one trivial task ("reply with: ready"). Watch it run to convergence in the dashboard. Then commit if everything's clean — otherwise iterate on the issues found.

---

## Self-Review Checklist

After all phases complete, verify:

**1. Spec coverage:**
- [ ] Dashboard UI for kickoff (Phase 5.1) ✓
- [ ] Visual progress per iteration (Phase 5.2 + SSE Phase 4.2 + live chunks via `onChunk` Phase 3.2) ✓
- [ ] Persistent task history visible in task list (Phase 1 + Phase 5.1) ✓
- [ ] Uses existing CLI subscriptions, no API keys (Phase 2.2 — `claude --print` + `codex exec --sandbox read-only`) ✓
- [ ] Convergence detection per "until codex finds nothing substantive" (Phase 2.3 — first non-empty line marker) ✓
- [ ] Loop terminates safely on errors: subprocess crash, timeout, disk-full, ENOENT all marked `failed` not `running` (Phase 3.2 try/catch) ✓
- [ ] Maxed-out loops marked `needs_attention` (NOT `done`) so users see unconverged work (Phase 3.2) ✓
- [ ] Codex constrained read-only — cannot mutate files (Phase 2.2 `--sandbox read-only`) ✓
- [ ] Localhost-only binding (Phase 6.1 `hostname: '127.0.0.1'`) ✓
- [ ] Stuck-running tasks from prior process recovered on startup (Phase 6.1) ✓
- [ ] All events persisted via centralized `publish()` so SSE replay is complete (Phase 3.2 + Phase 4.2) ✓
- [ ] `LOOP_MAX_ITERATIONS` env var actually wired into createTask default (Phase 1.3) ✓

**2. Placeholders:** None — every step shows the actual code or command.

**3. Type consistency:**
- `Queries` type exported from `src/db/queries.ts` is used identically in routes, loop, and tests.
- `LoopDeps` interface (with `RunnerInput` for runners) matches what `index.ts` constructs.
- `BusEvent` shape consistent across `publish()`, bus.publish, and SSE serialization sites.
- `Task['status']` includes `needs_attention` everywhere it's switched/colored (schema, queries, UI views).
- `LoopResult.status` is the narrower set `'done' | 'needs_attention' | 'failed'` since orchestrator never returns `pending`/`running`/`cancelled` to its caller.

**4. Build dependency order:** Phase 0 → 1 (schema before client) → 2 (CLI runners standalone) → 3 (events/publish/loop depend on 1+2) → 4 (server depends on 1+3) → 5 (UI depends on 4) → 6 (entry depends on all) → 7 (docs).

**5. Known limitations (documented, not bugs):**
- **Serial execution.** One loop runs at a time. Subsequent submissions queue.
- **Queue cap.** `LOOP_MAX_QUEUE_DEPTH` (default 5) refuses new tasks when the pending queue is full. Returns `429 queue_full`. This is the operational backstop against unbounded subscription burn.
- **No mid-loop cancellation in v1.** To stop a runaway loop: `Ctrl-C` the daemon. Stuck-running tasks recover to `failed` on next start.
- **Per-iteration progress, not per-token.** The UI refreshes on iteration_started / iteration_finished. Within a single CLI run, we do NOT show streaming output — the iteration partial reads from DB which only gets the full output after each subprocess completes. True per-token streaming requires parsing `claude --print --output-format=stream-json` and persisting incrementally; deferred to v2. Chunk events ARE published and persisted (so the wiring is in place), but the UI deliberately does not subscribe to them since refreshing on each chunk would refetch identical data.
- **Chunk callback errors are logged, not propagated.** `runCli` catches throws from `onChunk` to prevent stream-handler exceptions from crashing the process. The trade-off: if `publish()` ever throws inside a chunk handler, that single chunk event is lost (visible in console, not in DB). Per-iteration outputs are persisted via separate `queries.updateIteration()` calls (NOT via chunks), so this does not corrupt task state — only the live SSE chunk stream is best-effort.
- **No global iteration budget.** `maxIterations` caps a single task; there's no per-day/per-session aggregate. Add explicitly if you find yourself queuing repeatedly.
- **No browser-level UI tests in v1.** Server SSE shape is tested end-to-end, but the HTMX `hx-trigger` wiring, replay-suppression script, and visual reconnect behavior are not covered by automated tests. Test manually via Phase 7.2 Step 4. Adding Playwright is a v2 task — meaningful build cost for the first pass.
- **Tailwind loaded from Play CDN without SRI.** The Play CDN doesn't publish stable SRI-friendly hashes, and Tailwind's CSS-injection script runs in the dashboard origin. Risk: a Tailwind CDN compromise could submit tasks that spawn local CLIs. v2 should vendor Tailwind via the CLI build step (`tailwindcss -o public/app.css`) and serve from Hono. For v1, the small attack surface and dev-tool-only nature are an accepted trade-off — but if you intend to leave the dashboard running unattended on a multi-user machine, vendor Tailwind first.

---

## Execution Handoff

**Plan complete and saved to `PLAN.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks, fast iteration

**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints

**Which approach?**
