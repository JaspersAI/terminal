import type { Citation } from '../agent/citations.ts'

// Persistent scheduled-task run history and compact per-task working memory. Kept in SQLite
// (`task_runs`, `task_state`) rather than the pushed state tree, so full results, citations, steps,
// and token usage survive restarts without bloating every window push. Pure types and constants.

export type TaskRunStatus = 'ok' | 'unchanged' | 'failed' | 'limit' | 'skipped'

/** Maximum characters stored for a task's persisted working-memory note. */
export const TASK_NOTE_MAX = 2000

/** Maximum full run records retained per task in SQLite. */
export const TASK_RUNS_PER_TASK_MAX = 100

/** Maximum run records returned in one paged query. */
export const TASK_RUNS_READ_MAX = 200

/** One persisted execution of a scheduled task, stored whole in SQLite. */
export interface StoredTaskRun {
  id: number
  taskId: string
  at: number
  ms: number
  ok: boolean
  status: TaskRunStatus
  changed: boolean
  observedRooms: string[]
  result: string
  citations?: Citation[]
  steps?: string[]
  error?: string
  inputTokens: number
  outputTokens: number
}

export type NewTaskRun = Omit<StoredTaskRun, 'id'>

/** Compact per-task state persisted across runs in SQLite. */
export interface TaskMemoryState {
  taskId: string
  updatedAt: number
  /** Short model-maintained summary of prior findings so recurring runs avoid repeating alerts. */
  note: string
  /** Epoch ms when the user last viewed this task's runs; runs newer than this count as unread. */
  lastReadAt: number
  /** Hash of the last spoken alert for deterministic deduplication, or null. */
  lastAlertHash: string | null
  /** Epoch ms of the last model invocation for per-task cooldown gating, or null. */
  lastModelAt: number | null
}

/** Query options for reading stored task runs (newest first). */
export interface TaskRunQuery {
  taskId?: string
  limit?: number
  before?: number
  includeUnchanged?: boolean
  onlyFailures?: boolean
}

/** Clamps and normalizes a persisted task working-memory note. */
export function normalizeTaskNote(raw: string): string {
  return raw.trim().slice(0, TASK_NOTE_MAX)
}
