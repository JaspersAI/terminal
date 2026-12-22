// Pure rules for archiving, restoring, and permanently deleting tabs (workspaces).
// Keep this file free of Node and DOM imports.

import { CHAT_VIEW, type Grid } from '../grid/grid.ts'
import type { ArchivedStoreScope } from '../data/store.ts'
import { MAIN_WINDOW } from '../grid/windows.ts'
import { loopChat, loopNumber, type Loops } from '../loops/loops.ts'
import { WORKSPACE_NAME_MAX, type ArchivedWorkspace, type Workspace } from '../state.ts'
import { computeNext, normalizeLoadedTask, type Task } from '../tasks/tasks.ts'
import { isTabColor } from './tabs.ts'

/**
 * Archived tab record persisted in `state.json`. Main holds these internal fields so room sequence
 * numbers never collide while a tab is archived and `watchLoops` keeps its room conversations on
 * disk until permanent deletion.
 */
export interface StoredArchivedWorkspace extends ArchivedWorkspace {
  /** Highest room sequence number inside the archived tab. */
  loopSeq: number
  /** Room ids (`f1`, `f2`, ...) kept inside this archived tab so cross-tab tasks skip cleanly while archived. */
  roomIds: string[]
  /** Canonical chat keys (`<tabId>/<loopId>` or carried `loop.chat`) of all rooms in the tab. */
  chats: string[]
  /** Task ids paused with this tab so permanent deletion can clean up their store records. */
  taskIds: string[]
}

/**
 * Whether `id` may be archived right now: returns null when allowed, or a user-facing refusal.
 * Teammate replica tabs cannot be archived, and neither the last tab in a window nor the last
 * owned tab in the app can be archived.
 */
export function canArchiveTab(workspaces: readonly Workspace[], id: string): string | null {
  const target = workspaces.find((w) => w.id === id)
  if (!target) return 'Unknown tab.'
  if (target.replica) return "A teammate's shared tab cannot be archived; leave it instead."
  const sourceWindow = target.window ?? MAIN_WINDOW
  const remainingInWindow = workspaces.filter((w) => w.id !== id && (w.window ?? MAIN_WINDOW) === sourceWindow)
  if (remainingInWindow.length === 0) return 'The last tab in a window cannot be archived.'
  const remainingOwned = workspaces.filter((w) => w.id !== id && !w.replica)
  if (remainingOwned.length === 0) return 'The last tab cannot be archived.'
  return null
}

/** Picks the active main-window workspace id after archiving `archivingId`. */
export function nextCurrentAfterArchive(
  workspaces: readonly Workspace[],
  archivingId: string,
  currentWorkspaceId: string,
): string {
  if (currentWorkspaceId !== archivingId) return currentWorkspaceId
  const target = workspaces.find((w) => w.id === archivingId)
  const sourceWindow = target?.window ?? MAIN_WINDOW
  const sameWindow = workspaces.filter((w) => (w.window ?? MAIN_WINDOW) === sourceWindow)
  const index = sameWindow.findIndex((w) => w.id === archivingId)
  const remainingSameWindow = sameWindow.filter((w) => w.id !== archivingId)
  if (remainingSameWindow.length > 0) {
    const pos = index < 0 ? 0 : Math.min(index, remainingSameWindow.length - 1)
    return remainingSameWindow[pos]!.id
  }
  const remainingMain = workspaces.filter((w) => w.id !== archivingId && (w.window ?? MAIN_WINDOW) === MAIN_WINDOW)
  if (remainingMain.length > 0) return remainingMain[0]!.id
  const remaining = workspaces.filter((w) => w.id !== archivingId)
  return remaining[0]?.id ?? currentWorkspaceId
}

/** Builds the persisted archive summary for a tab being archived. */
export function summarizeArchivedWorkspace(
  tab: Workspace,
  grids: Record<number, Grid>,
  loops: Loops,
  tasks: readonly Task[],
  archivedAt: number,
): StoredArchivedWorkspace {
  let viewCount = 0
  for (const grid of Object.values(grids)) {
    for (const panel of grid.panels) {
      if (panel.content.kind === 'view' && panel.content.view !== CHAT_VIEW) viewCount += 1
    }
  }
  const closed = loops.closed ?? []
  let loopSeq = loops.seq
  const roomIds = new Set<string>()
  const chats = new Set<string>()
  for (const room of loops.list) {
    loopSeq = Math.max(loopSeq, loopNumber(room.id))
    roomIds.add(room.id)
    chats.add(loopChat(tab.id, room))
  }
  for (const shut of closed) {
    loopSeq = Math.max(loopSeq, loopNumber(shut.loop.id))
    roomIds.add(shut.loop.id)
    chats.add(loopChat(tab.id, shut.loop))
  }
  const color = tab.color && isTabColor(tab.color) ? tab.color.toLowerCase() : null
  return {
    id: tab.id,
    name: tab.name,
    ...(color ? { color } : {}),
    archivedAt,
    roomCount: loops.list.length,
    closedRoomCount: closed.length,
    viewCount,
    taskCount: tasks.length,
    loopSeq,
    roomIds: [...roomIds],
    chats: [...chats],
    taskIds: tasks.map((t) => t.id),
  }
}

/** Projects a stored archive record into the renderer-visible shape. */
export function toPublicArchivedWorkspace(stored: StoredArchivedWorkspace): ArchivedWorkspace {
  return {
    id: stored.id,
    name: stored.name,
    ...(stored.color ? { color: stored.color } : {}),
    archivedAt: stored.archivedAt,
    roomCount: stored.roomCount,
    closedRoomCount: stored.closedRoomCount,
    viewCount: stored.viewCount,
    taskCount: stored.taskCount,
  }
}

/** Reads and validates archived workspace metadata from `state.json`, sorted newest archived first. */
export function readArchivedWorkspaces(raw: unknown, activeIds: ReadonlySet<string>): StoredArchivedWorkspace[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const kept: StoredArchivedWorkspace[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id || activeIds.has(id) || seen.has(id)) continue
    const rawName = typeof rec.name === 'string' ? rec.name.trim().slice(0, WORKSPACE_NAME_MAX) : ''
    if (!rawName) continue
    const archivedAt = typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt) ? rec.archivedAt : 0
    const rawColor = typeof rec.color === 'string' ? rec.color.trim().toLowerCase() : null
    const color = rawColor && isTabColor(rawColor) ? rawColor : null
    const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0)
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))] : []
    seen.add(id)
    kept.push({
      id,
      name: rawName,
      ...(color ? { color } : {}),
      archivedAt,
      roomCount: nonNegInt(rec.roomCount),
      closedRoomCount: nonNegInt(rec.closedRoomCount),
      viewCount: nonNegInt(rec.viewCount),
      taskCount: nonNegInt(rec.taskCount),
      loopSeq: nonNegInt(rec.loopSeq),
      roomIds: strings(rec.roomIds),
      chats: strings(rec.chats),
      taskIds: strings(rec.taskIds),
    })
  }
  return kept.sort((a, b) => b.archivedAt - a.archivedAt)
}

/** Restores archived tasks back into active `tasks`, normalizing them and scheduling enabled tasks from `now`. */
export function restoreArchivedTasks(
  archivedTasks: readonly Task[],
  existingTasks: readonly Task[],
  workspaceId: string,
  now: number,
): Task[] {
  if (archivedTasks.length === 0) return existingTasks as Task[]
  const existingIds = new Set(existingTasks.map((t) => t.id))
  const restored: Task[] = []
  for (const raw of archivedTasks) {
    if (!raw || typeof raw.id !== 'string' || existingIds.has(raw.id)) continue
    const normalized = normalizeLoadedTask({ ...raw, workspaceId, running: false })
    const nextAt = normalized.enabled ? computeNext(normalized, now) : null
    restored.push({ ...normalized, nextAt })
    existingIds.add(normalized.id)
  }
  return restored.length > 0 ? [...existingTasks, ...restored] : (existingTasks as Task[])
}

/** Union of all room chat keys currently held inside archived tabs. */
export function archivedChatsSet(archived: readonly Pick<StoredArchivedWorkspace, 'chats'>[]): Set<string> {
  const chats = new Set<string>()
  for (const tab of archived) {
    for (const chat of tab.chats) chats.add(chat)
  }
  return chats
}

/** Union of all paused task ids currently held inside archived tabs. */
export function archivedTaskIdsSet(archived: readonly Pick<StoredArchivedWorkspace, 'taskIds'>[]): Set<string> {
  const ids = new Set<string>()
  for (const tab of archived) {
    for (const id of tab.taskIds) ids.add(id)
  }
  return ids
}

/** Union of all room ids (`f1`, `f2`, ...) currently held inside archived tabs. */
export function archivedRoomIdsSet(archived: readonly Pick<StoredArchivedWorkspace, 'roomIds'>[]): Set<string> {
  const ids = new Set<string>()
  for (const tab of archived) {
    for (const id of tab.roomIds ?? []) ids.add(id)
  }
  return ids
}

/** Builds the SQLite archive visibility scope for hiding archived tabs' data, jobs, and chats from agents. */
export function archivedStoreScope(
  archived: readonly Pick<StoredArchivedWorkspace, 'id' | 'taskIds' | 'chats'>[],
): ArchivedStoreScope {
  const workspaces = new Set<string>()
  const taskIds = new Set<string>()
  const chats = new Set<string>()
  for (const tab of archived) {
    workspaces.add(tab.id)
    for (const id of tab.taskIds) taskIds.add(id)
    for (const chat of tab.chats) chats.add(chat)
  }
  return { workspaces: [...workspaces], taskIds: [...taskIds], chats: [...chats] }
}

/**
 * Room chat keys that left `archivedWorkspaces` (permanent deletion of an archived tab) and are not
 * present in any active tab's open or closed rooms: their threads on disk should be forgotten.
 */
export function archivedChatsGone(
  prev: readonly Pick<StoredArchivedWorkspace, 'chats'>[],
  next: readonly Pick<StoredArchivedWorkspace, 'chats'>[],
  activeLoops: Record<string, Loops>,
): string[] {
  if (prev.length === 0) return []
  const stillKept = archivedChatsSet(next)
  for (const [workspaceId, loops] of Object.entries(activeLoops)) {
    for (const room of loops.list) stillKept.add(loopChat(workspaceId, room))
    for (const shut of loops.closed ?? []) stillKept.add(loopChat(workspaceId, shut.loop))
  }
  const removed: string[] = []
  const seen = new Set<string>()
  for (const tab of prev) {
    for (const chat of tab.chats) {
      if (stillKept.has(chat) || seen.has(chat)) continue
      seen.add(chat)
      removed.push(chat)
    }
  }
  return removed
}

/** Case-insensitive multi-term filter over archived tabs by name. */
export function filterArchivedWorkspaces<T extends Pick<ArchivedWorkspace, 'name'>>(
  archived: readonly T[],
  query: string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...archived]
  return archived.filter((tab) => {
    const name = tab.name.toLowerCase()
    return terms.every((term) => name.includes(term))
  })
}

/** Concise metadata line for an archived tab row in Settings > Archive. */
export function formatArchiveSummary(
  tab: Pick<ArchivedWorkspace, 'roomCount' | 'closedRoomCount' | 'viewCount' | 'taskCount'>,
): string {
  const parts: string[] = []
  if (tab.roomCount > 0) parts.push(`${tab.roomCount} ${tab.roomCount === 1 ? 'room' : 'rooms'}`)
  if (tab.closedRoomCount > 0) {
    parts.push(`${tab.closedRoomCount} saved ${tab.closedRoomCount === 1 ? 'room' : 'rooms'}`)
  }
  if (tab.viewCount > 0) parts.push(`${tab.viewCount} ${tab.viewCount === 1 ? 'view' : 'views'}`)
  if (tab.taskCount > 0) parts.push(`${tab.taskCount} ${tab.taskCount === 1 ? 'task' : 'tasks'}`)
  return parts.length > 0 ? parts.join(' · ') : 'Empty tab'
}
