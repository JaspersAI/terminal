import { TEAM_CHAT_PLUGIN_ID, TEAM_CHAT_PLUGIN_TITLE } from '../../../shared/collab/team-chat.ts'
import { BROWSER_PLUGIN_ID, BROWSER_PLUGIN_TITLE } from '../../../shared/grid/browser.ts'
import { unsetRequiredSecret } from '../../../shared/plugins/plugins.ts'
import type { ConnectionInfo, PluginInfo, SkillInfo } from '../../../shared/state'
import { scheduleText, shortLocal, taskStatus, type Task, type TaskStatus } from '../../../shared/tasks/tasks.ts'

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

/** Display name for an installed or built-in plugin: its manifest title when present, else its id. */
export function pluginTitle(plugin: Pick<PluginInfo, 'id' | 'title'>): string {
  const title = plugin.title?.trim()
  if (title) return title
  if (plugin.id === BROWSER_PLUGIN_ID) return BROWSER_PLUGIN_TITLE
  if (plugin.id === TEAM_CHAT_PLUGIN_ID) return TEAM_CHAT_PLUGIN_TITLE
  return plugin.id
}

/** Installed plugins ordered by display title (case-insensitive), breaking ties by id. */
export function sortPlugins(plugins: readonly PluginInfo[]): PluginInfo[] {
  return [...plugins].sort((a, b) => {
    const byTitle = pluginTitle(a).localeCompare(pluginTitle(b), undefined, { sensitivity: 'base' })
    return byTitle !== 0 ? byTitle : a.id.localeCompare(b.id)
  })
}
