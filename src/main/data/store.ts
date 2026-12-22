import path from 'node:path'
import { app, BrowserWindow, utilityProcess, type UtilityProcess } from 'electron'
import { jaspersHome } from '../home'
import { getState, subscribe } from '../state'
import { createRpc, type Rpc } from '../../shared/rpc'
import type { ArchivedStoreScope, QueryRequest, QueryResult, RunRecord, StoreStats } from '../../shared/data/store'
import { archivedStoreScope } from '../../shared/tabs/archive'
import { dayOf, type Spent } from '../../shared/agent/budget'
import type { Exchange } from '../../shared/agent/transcript'
import type { NewTaskRun, StoredTaskRun, TaskMemoryState, TaskRunQuery } from '../../shared/tasks/runs'
import { createStoreQueue, type StoreQueue } from './store-queue'

// Main's side of the store. It forks the process, holds the one connection to it, and answers the
// three things anything here wants: file a run, read the file back, say how big it has got.
//
// Recording is best effort on purpose. The store is additive: views are still served from the Maps
// in sources.ts, so a store that will not start costs nothing but the query tool, and a source run
// must never fail because filing it did.

/** A query gets this long before main gives up on it: `node:sqlite` cannot interrupt one, so the process is killed instead. */
const QUERY_TIMEOUT_MS = 30_000
const RECORD_TIMEOUT_MS = 10_000
/** How soon a store that exited on its own may be started again. */
const RESTART_MS = 10_000

interface Live {
  child: UtilityProcess
  rpc: Rpc
  /** Resolves once `init` has answered, so nothing is sent to a store that has not opened its file. */
  ready: Promise<void>
  queue: StoreQueue
}

let live: Live | null = null
/** Every source the store holds runs of across active (non-archived) tabs, so a tool description can name them without a query. */
const seen = new Set<string>()
let startedAt = 0
let stopping = false
let stopArchiveWatch: (() => void) | null = null

function currentArchivedScope(): ArchivedStoreScope {
  try {
    const state = getState()
    return archivedStoreScope(state.archivedWorkspaces ?? [], state.archivedRooms ?? [])
  } catch {
    return { workspaces: [], taskIds: [], chats: [] }
  }
}

function replaceSeenSources(sources: readonly string[]): void {
  seen.clear()
  for (const source of sources) seen.add(source)
}

/** Syncs the active archived-tab scope into the SQLite store process so archived data/jobs stay hidden from agents. */
export async function syncArchivedStoreScope(scope: ArchivedStoreScope = currentArchivedScope()): Promise<void> {
  if (!live) return
  try {
    const current = live
    const sig = timeout(RECORD_TIMEOUT_MS)
    const activeSources = (await current.queue.foreground(
      () => current.rpc.request('archive.set', scope, sig),
      sig,
    )) as string[]
    if (Array.isArray(activeSources)) replaceSeenSources(activeSources)
  } catch (error) {
    console.warn(`[store] archive.set: ${message(error)}`)
  }
}

export function storeFile(): string {
  return path.join(jaspersHome(), 'data', 'jaspers.db')
}

/** Starts the store, unless one is running or one died a moment ago. Safe to call again. */
export function startStore(): void {
  if (live || stopping) return
  if (Date.now() - startedAt < RESTART_MS) return
  startedAt = Date.now()

  const child = utilityProcess.fork(path.join(__dirname, 'store.js'), [], {
    serviceName: 'jaspers-store',
    stdio: 'pipe',
  })
  child.on('error', (type, location) => {
    console.warn(`[store] process ${type} at ${location}`)
  })
  lines(child.stdout, (line) => console.log(`[store] ${line}`))
  lines(child.stderr, (line) => console.warn(`[store] ${line}`))
  const rpc = createRpc({
    postMessage: (message) => child.postMessage(message),
    onMessage: (listener) => {
      const handler = (message: unknown): void => listener(message)
      child.on('message', handler)
      return () => void child.off('message', handler)
    },
  })

  const file = storeFile()
  const ready = rpc
    .request('init', { file, archived: currentArchivedScope() })
    .then((stats) => {
      const { runs, bytes, sources, activeSources } = stats as StoreStats
      replaceSeenSources(activeSources ?? sources)
      console.log(`[store] open ${file}: ${runs} runs, ${Math.round(bytes / 1024)} KB`)
    })
    .catch((error: unknown) => {
      console.warn(`[store] ${file}: ${message(error)}`)
      throw error
    })
  // A rejected ready is handled by every caller; this keeps Node from calling it unhandled.
  ready.catch(() => undefined)

  const queue = createStoreQueue({
    ready,
    sendRecord: async (run) => {
      const id = await rpc.request('record', run, timeout(RECORD_TIMEOUT_MS))
      if (!run.error && ((run.rows?.length ?? 0) > 0 || Boolean(run.text))) {
        publishRecorded(run.source)
      }
      return id
    },
    sendUsage: (usage) => rpc.request('usage.record', usage, timeout(RECORD_TIMEOUT_MS)),
    onError: (label, error) => console.warn(`[store] ${label}: ${message(error)}`),
  })

  child.on('exit', (code) => {
    if (live?.child === child) live = null
    queue.clear()
    rpc.close('the store stopped')
    if (!stopping) console.warn(`[store] exited with code ${code}`)
  })

  live = { child, rpc, ready, queue }
  if (!stopArchiveWatch) {
    stopArchiveWatch = subscribe((next, prev) => {
      if (next.archivedWorkspaces !== prev.archivedWorkspaces || next.archivedRooms !== prev.archivedRooms) {
        void syncArchivedStoreScope(archivedStoreScope(next.archivedWorkspaces ?? [], next.archivedRooms ?? []))
      }
    })
  }
}

/**
 * Files one run. Never throws and never waits on the caller's behalf: a source run is not held up,
 * and a store that is down loses the record rather than the answer.
 */
export function record(run: RunRecord): void {
  const archived = currentArchivedScope()
  if (run.workspace === null || !archived.workspaces.includes(run.workspace)) {
    seen.add(run.source)
  }
  if (!live) startStore()
  live?.queue.enqueueRecord(run)
}

/**
 * Files one run when the store is running and resolves with its `runs.id`, or `null` when the
 * store is not up. Used for attached files so their `run_id` can be named in the turn manifest.
 */
export async function recordRun(run: RunRecord): Promise<number | null> {
  const current = live
  if (!current) return null
  try {
    const sig = timeout(RECORD_TIMEOUT_MS)
    const id = await current.queue.foreground(() => current.rpc.request('record', run, sig), sig)
    if (typeof id === 'number' && !run.error && ((run.rows?.length ?? 0) > 0 || Boolean(run.text))) {
      publishRecorded(run.source)
    }
    return typeof id === 'number' ? id : null
  } catch (error) {
    console.warn(`[store] recordRun ${run.source}: ${message(error)}`)
    return null
  }
}

/** Files what one run of the model cost. Best effort, like recording a run: never holds the loop up. */
export function recordUsage(usage: Record<string, unknown>): void {
  live?.queue.enqueueUsage(usage)
}

/** What has been spent today by runs of one origin. Zero when the store is not up: a budget must not stop work because the file is missing. */
export async function spentToday(day: string, origin: string): Promise<Spent> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    const rows = (await current.queue.foreground(async () => {
      await current.queue.flushUsage()
      return current.rpc.request('usage.read', { day }, sig)
    }, sig)) as {
      origin: string
      input: number
      output: number
    }[]
    const found = rows.find((row) => row.origin === origin)
    return { input: found?.input ?? 0, output: found?.output ?? 0 }
  } catch {
    return { input: 0, output: 0 }
  }
}

/**
 * Files what a watch just saw and answers what it saw last time. Unlike recording a run this is
 * awaited, because the answer decides whether anything happens next; a store that is down means a
 * watch cannot tell what changed, so it says nothing rather than crying wolf.
 */
export async function watch(seen: {
  task: string
  at: number
  text: string
}): Promise<{ previous: { text: string } | null }> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(() => current.rpc.request('watch', seen, sig), sig)) as {
      previous: { text: string } | null
    }
  } catch (error) {
    console.warn(`[store] watch ${seen.task}: ${message(error)}`)
    // No previous reads as "nothing changed", which keeps a broken store quiet rather than noisy.
    return { previous: null }
  }
}

/** Reads the latest committed watch baseline without writing a new observation. */
export async function readWatch(task: string): Promise<{ task: string; at: number; text: string } | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(() => current.rpc.request('watch.read', { task }, sig), sig)) as {
      task: string
      at: number
      text: string
    } | null
  } catch (error) {
    console.warn(`[store] readWatch ${task}: ${message(error)}`)
    return null
  }
}

/** Commits a watch baseline after a run succeeds (or initializes on first check). */
export async function commitWatch(seen: { task: string; at: number; text: string }): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    await current.queue.foreground(() => current.rpc.request('watch.commit', seen, sig), sig)
  } catch (error) {
    console.warn(`[store] commitWatch ${seen.task}: ${message(error)}`)
  }
}

/** Persists a full scheduled-task run record in SQLite. Best effort when the store is down. */
export async function recordTaskRun(run: NewTaskRun): Promise<number | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    const id = await current.queue.foreground(() => current.rpc.request('taskRun.record', run, sig), sig)
    return typeof id === 'number' ? id : null
  } catch (error) {
    console.warn(`[store] recordTaskRun ${run.taskId}: ${message(error)}`)
    return null
  }
}

/** Reads persisted scheduled-task runs newest first. */
export async function readTaskRuns(query: TaskRunQuery = {}): Promise<StoredTaskRun[]> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskRun.read', query, sig),
      sig,
    )) as StoredTaskRun[]
  } catch (error) {
    console.warn(`[store] readTaskRuns: ${message(error)}`)
    return []
  }
}

/** Reads a task's persisted working-memory state, or null when absent or store unavailable. */
export async function getTaskMemory(taskId: string): Promise<TaskMemoryState | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskState.get', { taskId }, sig),
      sig,
    )) as TaskMemoryState | null
  } catch (error) {
    console.warn(`[store] getTaskMemory ${taskId}: ${message(error)}`)
    return null
  }
}

/** Upserts a task's persisted working-memory state. */
export async function saveTaskMemory(
  patch: Partial<Omit<TaskMemoryState, 'taskId'>> & { taskId: string; updatedAt?: number },
): Promise<TaskMemoryState | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskState.save', { ...patch, updatedAt: patch.updatedAt ?? Date.now() }, sig),
      sig,
    )) as TaskMemoryState
  } catch (error) {
    console.warn(`[store] saveTaskMemory ${patch.taskId}: ${message(error)}`)
    return null
  }
}

/** Clears a task's working-memory note while preserving read and cooldown timestamps. */
export async function clearTaskNote(taskId: string, updatedAt = Date.now()): Promise<TaskMemoryState | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskState.clearNote', { taskId, updatedAt }, sig),
      sig,
    )) as TaskMemoryState
  } catch (error) {
    console.warn(`[store] clearTaskNote ${taskId}: ${message(error)}`)
    return null
  }
}

/** Marks runs of `taskId` up to `readAt` as read and returns updated unread counts per task. */
export async function markTaskRead(taskId: string, readAt = Date.now()): Promise<Record<string, number> | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskState.markRead', { taskId, readAt }, sig),
      sig,
    )) as Record<string, number>
  } catch (error) {
    console.warn(`[store] markTaskRead ${taskId}: ${message(error)}`)
    return null
  }
}

/** Reads current unread run counts keyed by task id. */
export async function taskUnreadCounts(): Promise<Record<string, number>> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('taskState.unread', undefined, sig),
      sig,
    )) as Record<string, number>
  } catch {
    return {}
  }
}

/** Deletes all stored runs, working memory, and watch baselines for a cancelled task. */
export function forgetTaskData(taskId: string): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return current.queue
      .foreground(() => current.rpc.request('task.forget', { taskId }, sig), sig)
      .then(() => undefined)
      .catch((error: unknown) => console.warn(`[store] forgetTask ${taskId}: ${message(error)}`))
  } catch {
    return Promise.resolve()
  }
}

/** Deletes all stored source runs (and cascaded rows / docs) for a permanently deleted archived tab. */
export function forgetWorkspaceRuns(workspaceId: string): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return current.queue
      .foreground(() => current.rpc.request('workspace.forgetRuns', { workspaceId }, sig), sig)
      .then(() => undefined)
      .catch((error: unknown) => console.warn(`[store] forgetWorkspaceRuns ${workspaceId}: ${message(error)}`))
  } catch {
    return Promise.resolve()
  }
}

/** Returns the latest non-task-authored exchange id for a chat, or 0 when unavailable. */
export async function latestNonTaskExchangeId(chat: string): Promise<number> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('exchange.latestNonTask', { chat }, sig),
      sig,
    )) as number
  } catch {
    return 0
  }
}

/**
 * Writes down one thing the app told the user, and answers how many are unread. Best effort like
 * recording a run: a store that is down must not stop a notice being shown.
 */
export async function notify(at: number, source: string, text: string): Promise<number | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    const { unread } = (await current.queue.foreground(
      () => current.rpc.request('notify', { at, source, text }, sig),
      sig,
    )) as {
      unread: number
    }
    return unread
  } catch (error) {
    console.warn(`[store] notify: ${message(error)}`)
    return null
  }
}

/** Keeps the end of one chat's conversation. Best effort: losing it costs continuity, not work. */
export function saveThread(chat: string, at: number, model: string, turns: string): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return current.queue
      .foreground(() => current.rpc.request('saveThread', { chat, at, model, turns }, sig), sig)
      .then(() => undefined)
      .catch((error: unknown) => console.warn(`[store] thread ${chat}: ${message(error)}`))
  } catch {
    return Promise.resolve()
  }
}

/** Forgets a chat for good: its kept thread and its log. Best effort, as keeping them is. */
export function forgetChat(chat: string): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return current.queue
      .foreground(() => current.rpc.request('chat.forget', { chat }, sig), sig)
      .then(() => undefined)
      .catch((error: unknown) => console.warn(`[store] forget ${chat}: ${message(error)}`))
  } catch {
    return Promise.resolve()
  }
}

/** What was kept for a chat, or null when there is nothing or the store is not up. */
export async function loadThread(chat: string): Promise<{ at: number; model: string; turns: string } | null> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(() => current.rpc.request('loadThread', { chat }, sig), sig)) as {
      at: number
      model: string
      turns: string
    } | null
  } catch {
    return null
  }
}

/** Every chat's kept conversation, by its key, read once at startup. */
export async function allThreads(): Promise<Record<string, { at: number; model: string; turns: string }>> {
  try {
    const current = running()
    const sig = timeout(QUERY_TIMEOUT_MS)
    return (await current.queue.foreground(() => current.rpc.request('allThreads', undefined, sig), sig)) as Record<
      string,
      { at: number; model: string; turns: string }
    >
  } catch {
    return {}
  }
}

/** Reads every Central exchange (including legacy workspace-level Central chats) from the store, or null if the store is not up. */
export async function readCentralExchanges(): Promise<Exchange[] | null> {
  try {
    const current = running()
    const sig = timeout(QUERY_TIMEOUT_MS)
    return (await current.queue.foreground(
      () => current.rpc.request('exchange.central', undefined, sig),
      sig,
    )) as Exchange[]
  } catch {
    return null
  }
}

/** Clears active Central exchanges and legacy workspace-level Central threads after they have been archived into Sessions. */
export async function clearCentralExchanges(): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    await current.queue.foreground(() => current.rpc.request('exchange.clearCentral', undefined, sig), sig)
  } catch (error) {
    console.warn(`[store] clearCentralExchanges: ${message(error)}`)
  }
}

/**
 * Files one exchange of a chat, as it was shown. Best effort, like keeping the thread: a store that is
 * down loses the line from the log, not the reply from the screen.
 */
export async function fileExchange(chat: string, at: number, exchange: Exchange): Promise<void> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    await current.queue.foreground(() => current.rpc.request('exchange.file', { chat, at, exchange }, sig), sig)
  } catch (error) {
    console.warn(`[store] chat ${chat}: ${message(error)}`)
  }
}

/**
 * The end of a chat, oldest first: its last `limit` exchanges, or with `before` the last
 * ones filed ahead of that id. Throws when the store is not up, since nothing is not the same answer
 * as not knowing: the caller has the thread to read the last few from.
 */
export async function readExchanges(chat: string, limit: number, before?: number): Promise<Exchange[]> {
  const current = running()
  const sig = timeout(RECORD_TIMEOUT_MS)
  return (await current.queue.foreground(
    () => current.rpc.request('exchange.read', { chat, limit, before }, sig),
    sig,
  )) as Exchange[]
}

/** The inbox, newest first. */
export async function notifications(
  limit: number,
): Promise<{ id: number; at: number; source: string; text: string; read: boolean }[]> {
  const current = running()
  const sig = timeout(RECORD_TIMEOUT_MS)
  return (await current.queue.foreground(() => current.rpc.request('notifications', { limit }, sig), sig)) as {
    id: number
    at: number
    source: string
    text: string
    read: boolean
  }[]
}

/** Marks them read; no ids means all of them. Answers how many are unread after. */
export async function markRead(ids: number[]): Promise<number> {
  const current = running()
  const sig = timeout(RECORD_TIMEOUT_MS)
  const { unread } = (await current.queue.foreground(() => current.rpc.request('markRead', { ids }, sig), sig)) as {
    unread: number
  }
  return unread
}

/** How many are unread, for the inbox view. Zero when the store is not up, since a count must not guess. */
export async function unreadCount(): Promise<number> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(() => current.rpc.request('unread', undefined, sig), sig)) as number
  } catch {
    return 0
  }
}

/** What every origin has spent today, for the Data pane. */
export async function usageToday(): Promise<{ origin: string; input: number; output: number; runs: number }[]> {
  try {
    const current = running()
    const sig = timeout(RECORD_TIMEOUT_MS)
    return (await current.queue.foreground(async () => {
      await current.queue.flushUsage()
      return current.rpc.request('usage.read', { day: dayOf(Date.now()) }, sig)
    }, sig)) as {
      origin: string
      input: number
      output: number
      runs: number
    }[]
  } catch {
    return []
  }
}

/** Reads the store. Throws with words the model can act on, since it is behind a tool. */
export async function query(request: QueryRequest): Promise<QueryResult> {
  const current = running()
  try {
    const sig = timeout(QUERY_TIMEOUT_MS)
    return await current.queue.foreground(async () => {
      await current.queue.flushForQuery(request.sql)
      return (await current.rpc.request('query', request, sig)) as QueryResult
    }, sig)
  } catch (error) {
    // Nothing can interrupt a statement inside SQLite, so a query that ran past its time leaves a
    // process that is still working. It goes, and the next call starts a fresh one.
    if (isTimeout(error)) {
      killStore(current)
      throw new Error('The query took too long. Narrow it, or add a LIMIT.')
    }
    throw new Error(message(error))
  }
}

/**
 * Kills a store process that is wedged in a timed-out synchronous SQLite statement and clears the
 * restart cooldown so the next call can fork a fresh process at once.
 */
function killStore(target: Live): void {
  if (live === target) {
    live = null
    startedAt = 0
  }
  target.queue.clear()
  target.rpc.close('the store stopped')
  target.child.kill()
}

/** The sources the store holds runs of, as far as this session knows. */
export function sourcesSeen(): string[] {
  return [...seen].sort()
}

export async function stats(): Promise<StoreStats> {
  const current = running()
  return (await current.queue.foreground(() => current.rpc.request('stats'))) as StoreStats
}

export async function compact(): Promise<StoreStats> {
  const current = running()
  return (await current.queue.foreground(() =>
    current.rpc.request('compact', undefined, timeout(QUERY_TIMEOUT_MS)),
  )) as StoreStats
}

/** Closes the file and stops the process. Called on quit. */
export function stop(): void {
  const current = live
  if (!current) return
  live = null
  stopping = true
  current.queue.clear()
  const done = current.rpc.request('shutdown', undefined, timeout(2000)).catch(() => undefined)
  void done.finally(() => {
    current.child.kill()
    stopping = false
  })
}

export function stopOnQuit(): void {
  app.on('will-quit', () => stop())
}

function running(): Live {
  if (!live) startStore()
  if (!live) throw new Error('The store is not running.')
  return live
}

/** Tells open windows when a source run with rows or text has landed in the store, so SQL views can refresh. */
function publishRecorded(source: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('store:recorded', source)
  }
}

function timeout(ms: number): AbortSignal {
  return AbortSignal.timeout(ms)
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && /abort|timeout/i.test(error.message)
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A stream of output, a line at a time, the way a plugin host's is read. */
function lines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) return
  let rest = ''
  stream.on('data', (chunk: Buffer) => {
    const parts = (rest + chunk.toString()).split('\n')
    rest = parts.pop() ?? ''
    for (const line of parts) if (line.trim()) onLine(line)
  })
  stream.on('error', () => undefined)
}
