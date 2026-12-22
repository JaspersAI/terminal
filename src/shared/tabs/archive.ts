// Pure rules for archiving, restoring, and permanently deleting tabs (workspaces) and rooms (loops).
// Keep this file free of Node and DOM imports.

import type { ArchivedStoreScope } from '../data/store.ts'
import { CHAT_VIEW, type Grid } from '../grid/grid.ts'
import { MAIN_WINDOW } from '../grid/windows.ts'
import { loopChat, loopName, loopNumber, readLoops, type ClosedLoop, type Loops } from '../loops/loops.ts'
import { WORKSPACE_NAME_MAX, type ArchivedRoom, type ArchivedWorkspace, type Workspace } from '../state.ts'
import { computeNext, normalizeLoadedTask, taskObserveOf, taskTargetRoomOf, type Task } from '../tasks/tasks.ts'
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
 * Archived room record persisted in `archived-rooms.json`. Keeps the room's full `ClosedLoop`
 * snapshot, canonical chat key, and paused tasks so it can be restored intact onto any owned tab.
 */
export interface StoredArchivedRoom {
  closed: ClosedLoop
  fromTabId: string
  fromTabName: string
  archivedAt: number
  chat: string
  tasks: Task[]
}

/**
 * Whether `id` may be archived right now: returns null when allowed, or a user-facing refusal.
 * Teammate replica tabs cannot be archived (leave them instead), and the last tab of a detached
 * `Terminal (copy)` window cannot be archived while that window is open. Archiving the last owned
 * tab in the main window is allowed: main opens a fresh blank tab in its place.
 */
export function canArchiveTab(workspaces: readonly Workspace[], id: string): string | null {
  const target = workspaces.find((w) => w.id === id)
  if (!target) return 'Unknown tab.'
  if (target.replica) return "A teammate's shared tab cannot be archived; leave it instead."
  const sourceWindow = target.window ?? MAIN_WINDOW
  if (sourceWindow > MAIN_WINDOW) {
    const remainingInWindow = workspaces.filter((w) => w.id !== id && (w.window ?? MAIN_WINDOW) === sourceWindow)
    if (remainingInWindow.length === 0) return 'The last tab in a detached window cannot be archived.'
  }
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

/** Collects every open and closed room id inside `loops`. */
export function roomIdsOfLoops(loops: Loops): Set<string> {
  const ids = new Set<string>()
  for (const room of loops.list) ids.add(room.id)
  for (const shut of loops.closed ?? []) ids.add(shut.loop.id)
  return ids
}

/**
 * Tasks that belong to a tab being archived (or deleted): tasks whose `workspaceId` is `tabId`,
 * plus cross-tab tasks targeting a room on `tabId` or room-only watches whose observed rooms all
 * live on `tabId`.
 */
export function tasksForArchivedTab(tasks: readonly Task[], tabId: string, tabRoomIds: ReadonlySet<string>): Task[] {
  return tasks.filter((task) => {
    if (task.workspaceId === tabId) return true
    if (tabRoomIds.size === 0) return false
    const targetRoom = taskTargetRoomOf(task)
    if (targetRoom && tabRoomIds.has(targetRoom)) return true
    if (!task.watchSql?.trim()) {
      const observe = taskObserveOf(task)
      if (observe.kind === 'rooms' && observe.roomIds.length > 0 && observe.roomIds.every((r) => tabRoomIds.has(r))) {
        return true
      }
    }
    return false
  })
}

/**
 * Tasks that belong exclusively to a single room being archived: tasks targeting `roomId` or
 * room-only watches (without `watchSql`) observing only `[roomId]`.
 */
export function tasksForArchivedRoom(tasks: readonly Task[], roomId: string): Task[] {
  return tasks.filter((task) => {
    if (taskTargetRoomOf(task) === roomId) return true
    if (!task.watchSql?.trim()) {
      const observe = taskObserveOf(task)
      if (observe.kind === 'rooms' && observe.roomIds.length === 1 && observe.roomIds[0] === roomId) return true
    }
    return false
  })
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

/** Projects a stored archived tab record into the renderer-visible shape. */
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

/** Projects a stored archived room record into the renderer-visible shape. */
export function toPublicArchivedRoom(stored: StoredArchivedRoom): ArchivedRoom {
  return {
    id: stored.closed.loop.id,
    ...(stored.closed.loop.title ? { title: stored.closed.loop.title } : {}),
    desc: stored.closed.loop.desc,
    fromTabName: stored.fromTabName,
    archivedAt: stored.archivedAt,
    taskCount: stored.tasks.length,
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

/** Reads and validates archived room records from `archived-rooms.json`, sorted newest archived first. */
export function readArchivedRooms(raw: unknown, activeRoomIds: ReadonlySet<string>): StoredArchivedRoom[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const kept: StoredArchivedRoom[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const parsed = readLoops([], 0, [rec.closed]).closed?.[0]
    if (!parsed) continue
    const id = parsed.loop.id
    if (activeRoomIds.has(id) || seen.has(id)) continue
    const fromTabId = typeof rec.fromTabId === 'string' ? rec.fromTabId.trim() : ''
    const fromTabName =
      typeof rec.fromTabName === 'string' && rec.fromTabName.trim()
        ? rec.fromTabName.trim().slice(0, WORKSPACE_NAME_MAX)
        : 'Tab'
    const archivedAt = typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt) ? rec.archivedAt : 0
    const chat =
      typeof rec.chat === 'string' && rec.chat.trim()
        ? rec.chat.trim()
        : (parsed.loop.chat ?? (fromTabId ? `${fromTabId}/${id}` : id))
    const tasks = Array.isArray(rec.tasks)
      ? (rec.tasks as Task[]).filter((t) => t && typeof t === 'object' && typeof t.id === 'string')
      : []
    seen.add(id)
    kept.push({
      closed: { ...parsed, loop: { ...parsed.loop, chat } },
      fromTabId,
      fromTabName,
      archivedAt,
      chat,
      tasks,
    })
  }
  return kept.sort((a, b) => b.archivedAt - a.archivedAt)
}

/**
 * Restores archived tasks back into active `tasks`, normalizing them and scheduling enabled tasks
 * from `now`. Keeps each task's original `workspaceId` when `activeWorkspaceIds` contains it, else
 * falls back to `fallbackWorkspaceId`.
 */
export function restoreArchivedTasks(
  archivedTasks: readonly Task[],
  existingTasks: readonly Task[],
  fallbackWorkspaceId: string,
  now: number,
  activeWorkspaceIds?: ReadonlySet<string>,
): Task[] {
  if (archivedTasks.length === 0) return existingTasks as Task[]
  const existingIds = new Set(existingTasks.map((t) => t.id))
  const restored: Task[] = []
  for (const raw of archivedTasks) {
    if (!raw || typeof raw.id !== 'string' || existingIds.has(raw.id)) continue
    const targetWorkspaceId =
      activeWorkspaceIds && typeof raw.workspaceId === 'string' && activeWorkspaceIds.has(raw.workspaceId)
        ? raw.workspaceId
        : fallbackWorkspaceId
    const normalized = normalizeLoadedTask({ ...raw, workspaceId: targetWorkspaceId, running: false })
    const nextAt = normalized.enabled ? computeNext(normalized, now) : null
    restored.push({ ...normalized, nextAt })
    existingIds.add(normalized.id)
  }
  return restored.length > 0 ? [...existingTasks, ...restored] : (existingTasks as Task[])
}

/** Union of all room chat keys currently held inside archived tabs and archived rooms. */
export function archivedChatsSet(
  archivedTabs: readonly Pick<StoredArchivedWorkspace, 'chats'>[],
  archivedRooms: readonly Pick<StoredArchivedRoom, 'chat'>[] = [],
): Set<string> {
  const chats = new Set<string>()
  for (const tab of archivedTabs) {
    for (const chat of tab.chats) chats.add(chat)
  }
  for (const room of archivedRooms) {
    if (room.chat) chats.add(room.chat)
  }
  return chats
}

/** Union of all paused task ids currently held inside archived tabs and archived rooms. */
export function archivedTaskIdsSet(
  archivedTabs: readonly Pick<StoredArchivedWorkspace, 'taskIds'>[],
  archivedRooms: readonly Pick<StoredArchivedRoom, 'tasks'>[] = [],
): Set<string> {
  const ids = new Set<string>()
  for (const tab of archivedTabs) {
    for (const id of tab.taskIds) ids.add(id)
  }
  for (const room of archivedRooms) {
    for (const task of room.tasks) ids.add(task.id)
  }
  return ids
}

/** Union of all room ids (`f1`, `f2`, ...) currently held inside archived tabs and archived rooms. */
export function archivedRoomIdsSet(
  archivedTabs: readonly Pick<StoredArchivedWorkspace, 'roomIds'>[],
  archivedRooms: readonly { closed: { loop: { id: string } } }[] = [],
): Set<string> {
  const ids = new Set<string>()
  for (const tab of archivedTabs) {
    for (const id of tab.roomIds ?? []) ids.add(id)
  }
  for (const room of archivedRooms) {
    ids.add(room.closed.loop.id)
  }
  return ids
}

/** Builds the SQLite archive visibility scope for hiding archived tabs' and rooms' data, jobs, and chats from agents. */
export function archivedStoreScope(
  archivedTabs: readonly Pick<StoredArchivedWorkspace, 'id' | 'taskIds' | 'chats'>[],
  archivedRooms: readonly Pick<StoredArchivedRoom, 'chat' | 'tasks'>[] = [],
): ArchivedStoreScope {
  const workspaces = new Set<string>()
  const taskIds = new Set<string>()
  const chats = new Set<string>()
  for (const tab of archivedTabs) {
    workspaces.add(tab.id)
    for (const id of tab.taskIds) taskIds.add(id)
    for (const chat of tab.chats) chats.add(chat)
  }
  for (const room of archivedRooms) {
    if (room.chat) chats.add(room.chat)
    for (const task of room.tasks) taskIds.add(task.id)
  }
  return { workspaces: [...workspaces], taskIds: [...taskIds], chats: [...chats] }
}

/**
 * Room chat keys that left `archivedWorkspaces` or `archivedRooms` (permanent deletion) and are
 * not present in any active tab's open or closed rooms: their threads on disk should be forgotten.
 */
export function archivedChatsGone(
  prevTabs: readonly Pick<StoredArchivedWorkspace, 'chats'>[],
  nextTabs: readonly Pick<StoredArchivedWorkspace, 'chats'>[],
  activeLoops: Record<string, Loops>,
  prevRooms: readonly Pick<StoredArchivedRoom, 'chat'>[] = [],
  nextRooms: readonly Pick<StoredArchivedRoom, 'chat'>[] = [],
): string[] {
  if (prevTabs.length === 0 && prevRooms.length === 0) return []
  const stillKept = archivedChatsSet(nextTabs, nextRooms)
  for (const [workspaceId, loops] of Object.entries(activeLoops)) {
    for (const room of loops.list) stillKept.add(loopChat(workspaceId, room))
    for (const shut of loops.closed ?? []) stillKept.add(loopChat(workspaceId, shut.loop))
  }
  const removed: string[] = []
  const seen = new Set<string>()
  const check = (chat: string): void => {
    if (!chat || stillKept.has(chat) || seen.has(chat)) return
    seen.add(chat)
    removed.push(chat)
  }
  for (const tab of prevTabs) {
    for (const chat of tab.chats) check(chat)
  }
  for (const room of prevRooms) check(room.chat)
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

/** Case-insensitive multi-term filter over archived rooms by name, title, description, or origin tab. */
export function filterArchivedRooms<T extends Pick<ArchivedRoom, 'id' | 'title' | 'desc' | 'fromTabName'>>(
  archived: readonly T[],
  query: string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...archived]
  return archived.filter((room) => {
    const hay = [
      room.id,
      loopName(room.id),
      `room ${loopNumber(room.id)}`,
      room.title ?? '',
      room.desc,
      room.fromTabName,
    ]
      .join('\n')
      .toLowerCase()
    return terms.every((term) => hay.includes(term))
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

/** Confirmation prompt for direct tab deletion naming what will be permanently removed vs kept by Archive. */
export function tabDeleteWarning(roomCount: number, taskCount: number): string {
  const rooms = Math.max(0, Math.trunc(roomCount))
  const tasks = Math.max(0, Math.trunc(taskCount))
  if (rooms > 0 && tasks > 0) {
    const roomPart = rooms === 1 ? '1 room, its conversation' : `${rooms} rooms, their conversations`
    const taskPart = tasks === 1 ? '1 task' : `${tasks} tasks`
    return `Delete ${roomPart}, and ${taskPart} permanently? Archive keeps them.`
  }
  if (rooms > 0) {
    return rooms === 1
      ? 'Delete 1 room and its conversation permanently? Archive keeps it.'
      : `Delete ${rooms} rooms and their conversations permanently? Archive keeps them.`
  }
  if (tasks > 0) {
    return tasks === 1
      ? 'Delete this tab and 1 task permanently? Archive keeps it.'
      : `Delete this tab and ${tasks} tasks permanently? Archive keeps them.`
  }
  return 'Delete this tab permanently? Archive keeps it.'
}
