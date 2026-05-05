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
