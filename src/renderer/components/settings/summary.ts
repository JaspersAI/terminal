import { loopName } from '../../../shared/loops/loops.ts'
import { unsetRequiredSecret } from '../../../shared/plugins/plugins.ts'
import type { ConnectionInfo, PluginInfo, SkillInfo } from '../../../shared/state'
import {
  isPending,
  isQuietRunResult,
  scheduleText,
  shortLocal,
  taskKindOf,
  taskObserveOf,
  taskSpeaks,
  taskStatus,
  taskTargetRoomOf,
  type Task,
  type TaskStatus,
} from '../../../shared/tasks/tasks.ts'
import type { StoredTaskRun } from '../../../shared/tasks/runs.ts'

// What a row in a Settings list says of its entry, in one short line, and which entry a split list
// shows. Pure, so a test reads it.

/** The second line of a plugin's row: where it came from, and the one thing most worth knowing now. */
export function pluginLine(
  plugin: PluginInfo,
  connections: Pick<ConnectionInfo, 'status'>[],
): { version: string; status: string; alert: boolean } {
  const version = plugin.dir === 'built-in' ? 'built-in' : (plugin.install?.version ?? 'local')
  const has = (status: ConnectionInfo['status']): boolean => connections.some((c) => c.status === status)
  const say = (status: string, alert: boolean): { version: string; status: string; alert: boolean } => ({
    version,
    status,
    alert,
  })
  // A host that exited leaves the build standing and says why in errors.
  if (plugin.status === 'error' || plugin.errors.length > 0) return say('Error', true)
  if (has('error')) return say('Connection error', true)
  if (has('needs-secret') || unsetRequiredSecret(plugin.secrets) !== undefined) return say('Needs a key', true)
  if (has('needs-auth')) return say('Needs authorization', true)
  if (has('needs-sign-in')) return say('Needs sign-in', true)
  if (plugin.status === 'building') return say('Building', false)
  if (has('connecting')) return say('Connecting', false)
  const jobs = plugin.jobs.length
  if (jobs > 0) return say(`${jobs} ${jobs === 1 ? 'job' : 'jobs'} running`, false)
  if (plugin.install?.available) return say(`Update to ${plugin.install.available}`, false)
  return say('Ready', false)
}

export const TASK_STATUS: Record<TaskStatus, string> = {
  running: 'Running',
  paused: 'Paused',
  'budget-paused': 'Paused (daily budget)',
  scheduled: 'Scheduled',
  done: 'Done',
  failed: 'Failed',
}

/** The second line of a task's row: where it stands, and how often it runs. */
export function taskLine(task: Task, now: number, timeZone: string): { status: string; when: string; alert: boolean } {
  const status = taskStatus(task, now)
  return {
    status: TASK_STATUS[status],
    when:
      task.at !== null || task.every !== null
        ? scheduleText(task)
        : `once at ${shortLocal(task.executeAt, now, timeZone)}`,
    alert: status === 'failed',
  }
}

/**
 * The entry a split list shows: the one picked while it is still in the list, else the first. Not
 * picked means the narrow layout shows the list rather than an entry.
 */
export function shownEntry(open: string | null, ids: readonly string[]): { id: string | null; picked: boolean } {
  if (open !== null && ids.includes(open)) return { id: open, picked: true }
  return { id: ids[0] ?? null, picked: false }
}

/** A skill by the /name that loads it, or by its id when /name would not. */
export function skillTitle(skill: SkillInfo): string {
  return skill.userInvocable && skill.error === null ? `/${skill.id}` : skill.id
}

/** The subtitle on Settings > Plugins' Updates row: waiting count when any wait, else the auto-update mode. */
export function pluginUpdatesLine(autoUpdate: boolean, waitingCount: number): string {
  if (waitingCount > 0) return `${waitingCount} ${waitingCount === 1 ? 'update' : 'updates'} available`
  return autoUpdate ? 'Automatic' : 'Manual'
}

export interface TaskBadgeSummary {
  total: number
  active: number
  running: number
  unread: number
  failed: number
}

/** Calm top-bar summary counts across all tabs: total, active, running, unread speaking/failed runs, and failed tasks. */
export function taskBadgeSummary(
  tasks: readonly Task[],
  taskUnread: Readonly<Record<string, number>> = {},
): TaskBadgeSummary {
  let active = 0
  let running = 0
  let unread = 0
  let failed = 0
  for (const task of tasks) {
    if (task.running) running++
    if (isPending(task) || task.running) active++
    if (task.lastRun !== null && !task.lastRun.ok) failed++
    unread += taskUnread[task.id] ?? 0
  }
  return { total: tasks.length, active, running, unread, failed }
}

/**
 * The latest spoken LLM reply for `task` (both `ask` and `watch` tasks, fixing the legacy `!task.call`
 * check that hid watch replies), falling back across `lastRun`, `history`, and loaded SQLite `runs`
 * so subsequent quiet `unchanged` ticks never erase the latest finding from the detail view.
 */
export function taskAnswerText(
  task: Pick<Task, 'kind' | 'call' | 'speak' | 'observe' | 'watchSql' | 'lastRun' | 'history'>,
  storedRuns?: readonly Pick<StoredTaskRun, 'ok' | 'status' | 'result'>[] | null,
): string {
  if (!taskSpeaks(task)) return ''
  for (const candidate of [task.lastRun, ...(task.history ?? [])]) {
    if (candidate?.ok && !isQuietRunResult(candidate.result)) {
      return candidate.result.trim()
    }
  }
  if (storedRuns) {
    for (const run of storedRuns) {
      if (run.ok && run.status !== 'unchanged' && run.status !== 'skipped' && !isQuietRunResult(run.result)) {
        return run.result.trim()
      }
    }
  }
  return ''
}

/** Compact label describing what a task observes across tabs. */
export function taskScopeText(task: Pick<Task, 'observe' | 'targetRoomId' | 'roomId' | 'watchSql' | 'call'>): string {
  const observe = taskObserveOf(task)
  const parts: string[] = []
  if (observe.kind === 'all_rooms') {
    parts.push('All rooms')
  } else if (observe.kind === 'rooms') {
    parts.push(observe.roomIds.map((id) => loopName(id)).join(', '))
  }
  if (task.watchSql?.trim()) parts.push('SQL')
  if (parts.length === 0) return task.call ? task.call.tool : 'Standalone'
  return parts.join(' + ')
}

export type TaskFilter = 'all' | 'active' | 'unread' | 'failed'

/** Filters tasks across tabs by status tab and keyword query. */
export function filterTasks(
  tasks: readonly Task[],
  filter: TaskFilter,
  query: string,
  taskUnread: Readonly<Record<string, number>> = {},
): Task[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return tasks.filter((task) => {
    if (filter === 'active' && !isPending(task) && !task.running) return false
    if (filter === 'unread' && (taskUnread[task.id] ?? 0) <= 0) return false
    if (filter === 'failed' && !(task.lastRun !== null && !task.lastRun.ok)) return false
    if (terms.length === 0) return true
    const target = taskTargetRoomOf(task)
    const hay = [
      task.id,
      taskKindOf(task),
      task.instructions,
      taskScopeText(task),
      target ? loopName(target) : '',
      task.watchSql ?? '',
      task.call?.tool ?? '',
      task.lastRun?.result ?? '',
    ]
      .join('\n')
      .toLowerCase()
    return terms.every((term) => hay.includes(term))
  })
}
