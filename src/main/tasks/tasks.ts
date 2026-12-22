import {
  afterQuietRun,
  afterRun,
  checkTaskInput,
  clearExpiredBudgetPauses,
  computeNext,
  dueTasks,
  earliestNext,
  hasPendingBudgetTaskBefore,
  isBudgetPaused,
  isPending,
  isRoomOrSqlWatch,
  isWakeLag,
  pauseTasksForDailyBudget,
  pruneFinished,
  resolveWakeGrace,
  resumeBudgetPausedTasks,
  routeTaskOutput,
  shouldDeferTaskRun,
  STARTUP_GRACE_MS,
  TASK_WATCH_COOLDOWN_MS,
  taskKindOf,
  taskObserveOf,
  taskTargetRoomOf,
  TASKS_MAX,
  TIMER_MAX_MS,
  usesModelAlways,
  wakeGraceDelayMs,
  wakeGrids,
  WAKE_GRACE_MS,
  type Task,
  type TaskCall,
  type TaskInput,
  type TaskPatch,
} from '../../shared/tasks/tasks'
import { BUDGET_NOTE, budgetCentralWarning, isBudgetExhaustedError, nextLocalDayStart } from '../../shared/agent/budget'
import type { Citation } from '../../shared/agent/citations'
import { CENTRAL_CHAT } from '../../shared/agent/history'
import { LOOP_ID, loopName } from '../../shared/loops/loops'
import { delta, type Delta } from '../../shared/tasks/delta'
import type { TaskRunStatus } from '../../shared/tasks/runs'
import {
  diffSnapshots,
  mergePostRunSnapshot,
  parseSnapshot,
  serializeSnapshot,
  type ObservationSnapshot,
  type RoomSnapshotInput,
} from '../../shared/tasks/watch'
import { TASK_COMMANDS_MAX } from '../../shared/app/pro-mode'
import { archivedRoomIdsSet, archivedStoreScope, archivedTaskIdsSet } from '../../shared/tabs/archive'
import type { TaskAskResult, TaskRequest } from '../agent/orchestrator'
import { addNotice, fileNotice } from '../app/notices'
import { getState, subscribe, update } from '../state'
import {
  clearTaskNote,
  commitWatch,
  forgetTaskData,
  getTaskMemory,
  markTaskRead,
  readWatch,
  recordTaskRun,
  saveTaskMemory,
  syncArchivedStoreScope,
  taskUnreadCounts,
} from '../data/store'

// Tasks in main: the mutations every door goes through, the renderer's actions and the
// orchestrator's tools alike, and the scheduler that runs them. A task belongs to a workspace: the
// orchestrator on one workspace sees and changes only that workspace's tasks, and the caps count per
// workspace. The scheduler runs every workspace's tasks, whichever is on screen. Every change is one
// `update`, so it is pushed and written like any other. One timer is armed to the earliest pending
// task, and again whenever the tasks change; a run marks its task running, so a tick during it cannot
// start another.

export interface BudgetBlock {
  message: string
  resetAt: number
  dailyTokens: number
}

export interface SchedulerDeps {
  /** Whether the orchestrator has a tool by this name now, for a call to be checked against. */
  toolExists(name: string): boolean
  /** One tool call, the way the orchestrator would make it, on the task's workspace. Resolves with the tool's answer. */
  runCall(call: TaskCall, workspaceId: string): Promise<string>
  /** The task's instructions as a request: to its room's agent when it has one, else the orchestrator. Resolves with its reply. */
  runAsk(task: TaskRequest): Promise<TaskAskResult>
  /** Logs a speaking task's reply strictly to its target room's visible exchange log (never CENTRAL_CHAT). */
  intoChat(
    workspaceId: string,
    task: string,
    reply: string,
    roomId?: string | null,
    citations?: Citation[],
  ): Promise<boolean>
  /** Posts a single scheduler-level daily-budget warning into Central's conversation and thread. */
  intoCentral?: (workspaceId: string, note: string, reply: string) => Promise<boolean>
  /** Collects a deterministic, zero-token snapshot across a watch task's observed rooms and optional watchSql. */
  snapshotObservation?: (task: Task) => Promise<{ snapshot: ObservationSnapshot; roomIds: string[] }>
  /** Collects a single room's post-run snapshot so target-room self-writes are absorbed without swallowing other rooms' changes. */
  snapshotRoom?: (roomId: string) => Promise<RoomSnapshotInput | null>
  /** Whether today's autonomous background token budget is exhausted, and when the next local day begins. */
  budgetBlock?: (at: number) => Promise<BudgetBlock | null>
  /** Called when a timer fires late enough past its deadline that the machine woke before resume arrived. */
  onWake?: () => void
  /** Remaining milliseconds to hold off task execution while the machine or auth state is sleeping or waking (0 when ready, Infinity while sleeping). */
  wakeDelayMs?: () => number
  now?: () => number
}

let deps: SchedulerDeps | null = null
let timer: NodeJS.Timeout | null = null
let grace: NodeJS.Timeout | null = null
let started = false
let expectedAt: number | null = null
let sleepWakeSeq = 0
/** The task and time the timer was last armed for, so the log says so once rather than on every change. */
let armedFor: string | null = null
/** Deduplicates the daily budget exhaustion notice to one notice per reset window and budget cap. */
let budgetNotifiedKey: string | null = null
let stopListening: (() => void) | null = null

const CHECK = { toolExists: (name: string): boolean => deps?.toolExists(name) ?? false }

function now(): number {
  return deps?.now?.() ?? Date.now()
}

function holdOffMs(): number {
  const delay = deps?.wakeDelayMs?.() ?? 0
  return delay > 0 ? delay : 0
}

function startAfterGrace(ms: number, waking = false): void {
  suspendTasks()
  const wait = wakeGraceDelayMs(ms, holdOffMs())
  if (!Number.isFinite(wait)) return
  const dueAt = now() + wait
  grace = setTimeout(() => {
    grace = null
    const decision = resolveWakeGrace({ expectedAt: dueAt, now: now(), authWakeDelayMs: holdOffMs() })
    if (decision.action === 'wake-lag') {
      deps?.onWake?.()
      wakeTasks()
      return
    }
    if (decision.action === 'suspend') return
    if (decision.action === 'wait') {
      startAfterGrace(decision.delayMs, waking)
      return
    }
    started = true
    const at = now()
    flushExpiredBudgetPauses(at)
    if (waking) {
      update((state) => {
        const grids = wakeGrids(state, at)
        return grids === state.grids ? state : { ...state, grids }
      })
    }
    arm()
  }, wait)
}

function flushExpiredBudgetPauses(at = now()): void {
  update((state) => {
    const tasks = clearExpiredBudgetPauses(state.tasks, at)
    return tasks === state.tasks ? state : { ...state, tasks }
  })
}

async function holdForDailyBudget(triggeredTaskId: string | undefined, blocked: BudgetBlock): Promise<void> {
  let heldAny = false
  let pausedTasks: Task[] = []
  update((state) => {
    const stopped =
      triggeredTaskId === undefined
        ? state.tasks
        : state.tasks.map((t) => (t.id === triggeredTaskId && t.running ? { ...t, running: false } : t))
    const paused = pauseTasksForDailyBudget(stopped, blocked.resetAt, triggeredTaskId)
    if (paused !== stopped) heldAny = true
    pausedTasks = paused.filter((t) => t.enabled && t.budgetPausedUntil === blocked.resetAt)
    return paused === state.tasks ? state : { ...state, tasks: paused }
  })
  if (!heldAny && triggeredTaskId === undefined) return
  const key = `${blocked.resetAt}:${blocked.dailyTokens}`
  if (budgetNotifiedKey !== key) {
    budgetNotifiedKey = key
    console.log(`[tasks] daily budget spent; paused scheduled tasks until ${new Date(blocked.resetAt).toISOString()}`)
    const pausedInfo = pausedTasks.map((t) => ({
      id: t.id,
      roomName: t.roomId ? (LOOP_ID.test(t.roomId) ? loopName(t.roomId) : t.roomId) : null,
    }))
    const warning = budgetCentralWarning(blocked.message, pausedInfo)
    const run = deps
    const inChat = run?.intoCentral
      ? await run.intoCentral(getState().currentWorkspaceId, BUDGET_NOTE, warning).catch(() => false)
      : false
    addNotice('tasks', blocked.message, inChat ? CENTRAL_CHAT : undefined)
  }
}

async function reconcileBudgetChange(): Promise<void> {
  const run = deps
  const at = now()
  if (!run?.budgetBlock) {
    budgetNotifiedKey = null
    update((state) => {
      const tasks = resumeBudgetPausedTasks(state.tasks, at)
      return tasks === state.tasks ? state : { ...state, tasks }
    })
    return
  }
  const blocked = await run.budgetBlock(at)
  if (!blocked) {
    budgetNotifiedKey = null
    update((state) => {
      const tasks = resumeBudgetPausedTasks(state.tasks, at)
      return tasks === state.tasks ? state : { ...state, tasks }
    })
    return
  }
  if (hasPendingBudgetTaskBefore(getState().tasks, blocked.resetAt)) {
    await holdForDailyBudget(undefined, blocked)
  }
}

/** Wires the dependencies and, after the startup grace, arms the timer; from then on every change to the tasks re-arms it. */
export function startTasks(next: SchedulerDeps): void {
  deps = next
  const startupNow = now()
  const initialState = getState()
  const alreadyPaused = initialState.tasks.find((t) => isBudgetPaused(t, startupNow))
  budgetNotifiedKey = alreadyPaused ? `${alreadyPaused.budgetPausedUntil}:${initialState.budgets.dailyTokens}` : null
  stopListening?.()
  stopListening = subscribe((after, before) => {
    if (after.budgets.dailyTokens !== before.budgets.dailyTokens) {
      void reconcileBudgetChange()
    }
    if (after.archivedWorkspaces !== before.archivedWorkspaces || after.archivedRooms !== before.archivedRooms) {
      syncTaskUnread()
      void rebaselineWatchesForArchiveChange(
        after.tasks,
        before.archivedWorkspaces ?? [],
        after.archivedWorkspaces ?? [],
        before.archivedRooms ?? [],
        after.archivedRooms ?? [],
      )
    }
    if (started && after.tasks !== before.tasks) arm()
  })
  startAfterGrace(STARTUP_GRACE_MS)
  syncTaskUnread()
}

/** While the machine sleeps: disarm until wake, so an overdue timer does not fire before the network is back. */
export function suspendTasks(): void {
  sleepWakeSeq++
  started = false
  if (grace) clearTimeout(grace)
  if (timer) clearTimeout(timer)
  grace = null
  timer = null
  expectedAt = null
  armedFor = null
}

/** After sleep: wait the grace window for connections and the network to settle, then arm from the clock as it is now. */
export function wakeTasks(): void {
  sleepWakeSeq++
  if (!deps) return
  startAfterGrace(WAKE_GRACE_MS, true)
}

/** On quit: nothing more is started. A run in flight is lost, and its task runs at the next launch. */
export function stopTasks(): void {
  suspendTasks()
}

/** A task by id. With a workspace, only that workspace's: the orchestrator on one cannot reach another's. */
export function getTask(id: string, workspaceId?: string): Task {
  const task = getState().tasks.find((t) => t.id === id)
  if (!task) throw new Error(`Unknown task ${id}.`)
  if (workspaceId !== undefined && task.workspaceId !== workspaceId)
    throw new Error(`Unknown task ${id} on this workspace; get tasks lists the ones here.`)
  return task
}

/** Whether this could be a task, as the scheduler would check it: throws what is wrong, changes nothing. */
export function checkTask(raw: TaskInput): void {
  checkTaskInput(raw, CHECK)
}

/** Makes a task from checked input, with the next id, and puts it in the tree. The oldest finished tasks past the record's cap go. */
export function scheduleTask(raw: TaskInput, at = now()): Task {
  const input = checkTaskInput(raw, CHECK)
  if (!getState().workspaces.some((w) => w.id === input.workspaceId)) throw new Error('Unknown workspace.')
  let task!: Task
  update((state) => {
    const pending = state.tasks.filter((t) => t.workspaceId === input.workspaceId && isPending(t)).length
    if (pending >= TASKS_MAX) throw new Error(`${TASKS_MAX} tasks are pending on this workspace; cancel one first.`)
    const seq = state.taskSeq + 1
    const draft: Task = {
      id: `t${seq}`,
      ...input,
      enabled: true,
      createdAt: at,
      runs: 0,
      lastRun: null,
      history: [],
      nextAt: null,
      running: false,
    }
    task = { ...draft, nextAt: computeNext(draft, at) }
    return { ...state, taskSeq: seq, tasks: pruneFinished([...state.tasks, task], input.workspaceId) }
  })
  return task
}

/** Changes what is given and recomputes when the task runs next. With a workspace, only a task of that workspace. */
export function updateTask(id: string, patch: TaskPatch, at = now(), workspaceId?: string): Task {
  const existing = getTask(id, workspaceId)
  // Switching to a once-daily rule replaces a prior interval; switching to once (`every: null`) or
  // replacing a once-daily rule with an interval clears the rule.
  const normalized: TaskPatch = { ...patch }
  if (patch.at !== undefined && patch.at !== null && !patch.at.until && patch.every === undefined) {
    normalized.every = null
  } else if (patch.every !== undefined && patch.at === undefined) {
    if (patch.every === null || (existing.at && !existing.at.until)) normalized.at = null
  }
  // The target room is what checkTaskInput settles: one taken away (null) is none.
  const rawTarget =
    normalized.targetRoomId !== undefined
      ? normalized.targetRoomId
      : normalized.roomId !== undefined
        ? normalized.roomId
        : (existing.targetRoomId ?? existing.roomId)
  const {
    roomId: _oldRoom,
    targetRoomId: _oldTarget,
    observe: _oldObserve,
    kind: _oldKind,
    ...merged
  } = {
    ...existing,
    ...normalized,
  }
  const mergedKind =
    normalized.kind !== undefined
      ? normalized.kind
      : normalized.speak !== undefined || normalized.call !== undefined
        ? undefined
        : existing.kind
  const mergedObserve = normalized.observe !== undefined ? normalized.observe : existing.observe
  const checked = checkTaskInput(
    {
      workspaceId: merged.workspaceId,
      ...(mergedKind ? { kind: mergedKind } : {}),
      ...(mergedObserve !== undefined ? { observe: mergedObserve } : {}),
      targetRoomId: rawTarget,
      watchSql: merged.watchSql,
      cooldownMs: merged.cooldownMs,
      instructions: merged.instructions,
      executeAt: merged.executeAt,
      every: merged.every,
      at: merged.at,
      speak: merged.speak,
      call: merged.call,
      model: merged.model,
      modelClass: merged.modelClass,
      effort: merged.effort,
      commands: merged.commands,
    },
    CHECK,
  )
  const next: Task = { ...merged, ...checked, budgetPausedUntil: null }
  const task: Task = { ...next, nextAt: computeNext(next, at) }
  replace(task)
  return task
}

/** Whether the user allowed this task this script, to the letter. A task that is gone allows nothing. */
export function taskAllows(id: string, command: string): boolean {
  return getState().tasks.some((t) => t.id === id && t.commands.includes(command))
}

/**
 * Keeps a script the user has just allowed a task, so its later runs do not ask. Called only with
 * the user's answer in hand. Past the cap it is not kept, and the next run asks again.
 */
export function allowTaskCommand(id: string, command: string): void {
  const task = getState().tasks.find((t) => t.id === id)
  if (!task || task.commands.includes(command) || task.commands.length >= TASK_COMMANDS_MAX) return
  replace({ ...task, commands: [...task.commands, command] })
}

/**
 * Pausing keeps the next time; resuming computes it from now, so a paused recurring task skips the
 * slots it missed, and a paused one-shot whose time has passed runs at once.
 */
export function setTaskEnabled(id: string, enabled: boolean, at = now()): Task {
  const current = getTask(id)
  const task: Task = {
    ...current,
    enabled,
    budgetPausedUntil: null,
    nextAt: enabled ? computeNext(current, at) : current.nextAt,
  }
  replace(task)
  return task
}

/** Syncs unread task run counts from SQLite into the state tree, hiding counts for archived tabs' and rooms' tasks. */
export function setTaskUnread(counts: Record<string, number>): void {
  update((state) => {
    const archivedIds = archivedTaskIdsSet(state.archivedWorkspaces ?? [], state.archivedRooms ?? [])
    if (archivedIds.size === 0) return { ...state, taskUnread: counts }
    const filtered: Record<string, number> = {}
    for (const [id, n] of Object.entries(counts)) {
      if (!archivedIds.has(id)) filtered[id] = n
    }
    return { ...state, taskUnread: filtered }
  })
}

/** Reads initial unread task counts from SQLite at startup. */
export function syncTaskUnread(): void {
  void taskUnreadCounts().then(setTaskUnread)
}

/**
 * Re-baselines active room/SQL watch tasks silently after a tab or room is archived or restored so
 * the visibility shift itself does not look like newly arrived data and trigger a false alert.
 */
async function rebaselineWatchesForArchiveChange(
  tasks: readonly Task[],
  prevArchived: readonly { id: string; roomIds?: string[]; taskIds: string[]; chats: string[] }[],
  nextArchived: readonly { id: string; roomIds?: string[]; taskIds: string[]; chats: string[] }[],
  prevRoomsArchived: readonly { closed: { loop: { id: string } }; chat: string; tasks: Task[] }[] = [],
  nextRoomsArchived: readonly { closed: { loop: { id: string } }; chat: string; tasks: Task[] }[] = [],
): Promise<void> {
  const snapshot = deps?.snapshotObservation
  if (!snapshot) return
  const prevRooms = new Set([
    ...prevArchived.flatMap((w) => w.roomIds ?? []),
    ...prevRoomsArchived.map((r) => r.closed.loop.id),
  ])
  const nextRooms = new Set([
    ...nextArchived.flatMap((w) => w.roomIds ?? []),
    ...nextRoomsArchived.map((r) => r.closed.loop.id),
  ])
  const changedRooms = new Set<string>()
  for (const r of prevRooms) if (!nextRooms.has(r)) changedRooms.add(r)
  for (const r of nextRooms) if (!prevRooms.has(r)) changedRooms.add(r)

  const affected = tasks.filter((task) => {
    if (!task.enabled || task.running || !isRoomOrSqlWatch(task)) return false
    if (task.watchSql?.trim()) return true
    const observe = taskObserveOf(task)
    if (observe.kind === 'all_rooms') return true
    if (observe.kind === 'rooms') return observe.roomIds.some((id) => changedRooms.has(id))
    return false
  })
  if (affected.length === 0) return

  await syncArchivedStoreScope(archivedStoreScope(nextArchived, nextRoomsArchived))
  for (const task of affected) {
    try {
      const existing = await readWatch(task.id)
      if (!existing) continue
      const fresh = await snapshot(task)
      await commitWatch({ task: task.id, at: now(), text: serializeSnapshot(fresh.snapshot) })
    } catch {
      // Leave baseline untouched if a snapshot fails; next tick handles it normally.
    }
  }
}

/** Marks all runs of `id` up to now as read and updates the pushed unread counts. */
export async function markTaskRunsRead(id: string): Promise<void> {
  getTask(id)
  const counts = await markTaskRead(id, now())
  if (counts !== null) setTaskUnread(counts)
}

/** Clears a task's persisted working-memory note in SQLite. */
export async function clearTaskMemoryNote(id: string): Promise<void> {
  getTask(id)
  await clearTaskNote(id, now())
}

export function cancelTask(id: string, workspaceId?: string): void {
  getTask(id, workspaceId)
  update((state) => {
    const nextUnread = { ...state.taskUnread }
    delete nextUnread[id]
    return { ...state, tasks: state.tasks.filter((t) => t.id !== id), taskUnread: nextUnread }
  })
  void forgetTaskData(id)
}

/** Runs a task at once, whatever its time and whether it is paused. Refused while a run of it is in flight. */
export function runTaskNow(id: string): void {
  const task = getTask(id)
  if (task.running) throw new Error(`${id} is running.`)
  void execute(task, { manual: true })
}

function replace(task: Task): void {
  update((state) => ({ ...state, tasks: state.tasks.map((t) => (t.id === task.id ? task : t)) }))
}

function arm(): void {
  if (timer) clearTimeout(timer)
  timer = null
  expectedAt = null
  const tasks = getState().tasks
  const at = earliestNext(tasks)
  if (at === null) {
    armedFor = null
    return
  }
  const currentNow = now()
  const wait = Math.max(0, at - currentNow)
  const soonest = tasks.find((t) => isPending(t) && !t.running && (t.nextAt === at || t.budgetPausedUntil === at))
  const label = `${soonest?.id ?? '?'}@${at}`
  if (label !== armedFor) {
    armedFor = label
    console.log(`[tasks] armed ${soonest?.id ?? '?'} in ${Math.round(wait / 1000)} s`)
  }
  const delay = Math.min(wait, TIMER_MAX_MS)
  expectedAt = currentNow + delay
  timer = setTimeout(tick, delay)
}

function tick(): void {
  timer = null
  const dueAt = expectedAt
  expectedAt = null
  if (!started) return
  if (isWakeLag(dueAt, now())) {
    deps?.onWake?.()
    wakeTasks()
    return
  }
  const holdMs = holdOffMs()
  if (holdMs > 0) {
    if (Number.isFinite(holdMs)) startAfterGrace(holdMs, true)
    else suspendTasks()
    return
  }
  const tickNow = now()
  flushExpiredBudgetPauses(tickNow)
  for (const task of dueTasks(getState().tasks, tickNow)) {
    if (!started) return
    void execute(task)
  }
  if (started) arm()
}

function deferAfterSleepWake(): void {
  const remaining = holdOffMs()
  if (!Number.isFinite(remaining)) {
    suspendTasks()
    return
  }
  if (remaining > 0) {
    startAfterGrace(remaining, true)
    return
  }
  if (started || !grace) {
    startAfterGrace(WAKE_GRACE_MS, true)
  }
}

/**
 * One run. The task is marked running first, so a tick during the run does not start another. The
 * result lands on the task as it is by the end, since it may have been changed or paused meanwhile,
 * and is dropped if the task was removed. Whether it becomes a notice is `runNotice`'s to say; a
 * reply is said in the chat as well.
 */
async function execute(task: Task, options?: { manual?: boolean }): Promise<void> {
  const run = deps
  if (!run) return
  const manual = options?.manual === true
  const holdMs = manual ? 0 : holdOffMs()
  if (holdMs > 0) {
    if (Number.isFinite(holdMs)) {
      if (started || !grace) startAfterGrace(holdMs, true)
    } else {
      suspendTasks()
    }
    return
  }
  const current = getState().tasks.find((t) => t.id === task.id)
  if (!current || current.running) return
  replace({ ...current, running: true })
  const seqAtStart = sleepWakeSeq
  const at = now()
  const kind = taskKindOf(current)
  const targetRoomId = taskTargetRoomOf(current)

  if (!manual && usesModelAlways(current) && run.budgetBlock) {
    const blocked = await run.budgetBlock(at)
    if (blocked) {
      await holdForDailyBudget(current.id, blocked)
      return
    }
  }

  const memory = kind === 'call' ? null : await getTaskMemory(current.id)
  let ok = true
  let result = ''
  let modelInvoked = false
  const askMeta: { value: TaskAskResult | null } = { value: null }
  let found: Delta | null = null
  let observedRooms: string[] = []
  let pendingCallBaseline: string | null = null
  let pendingObsBaseline: ObservationSnapshot | null = null

  const ask = async (instructions: string): Promise<string> => {
    modelInvoked = true
    const answer = await run.runAsk({
      id: current.id,
      instructions,
      workspaceId: current.workspaceId,
      targetRoomId,
      roomId: targetRoomId,
      observe: current.observe,
      priorNote: memory?.note || undefined,
      model: current.model,
      modelClass: current.modelClass,
      effort: current.effort,
      commands: current.commands,
      ...(manual ? { manual: true } : {}),
    })
    askMeta.value = answer
    if (answer.observedRooms) observedRooms = answer.observedRooms
    return answer.text
  }

  const finishQuiet = async (status: 'unchanged' | 'skipped', labelText: string): Promise<void> => {
    const ms = now() - at
    console.log(`[tasks] ${current.id} ${status} (${ms} ms)`)
    const still = getState().tasks.find((t) => t.id === current.id)
    if (still) replace(afterQuietRun(still, { at, result: labelText, ms }))
    await recordTaskRun({
      taskId: current.id,
      at,
      ms,
      ok: true,
      status,
      changed: false,
      observedRooms,
      result: labelText,
      inputTokens: 0,
      outputTokens: 0,
    })
  }

  if (kind === 'call') {
    try {
      result = await run.runCall(current.call!, current.workspaceId)
    } catch (err) {
      ok = false
      result = err instanceof Error ? err.message : String(err)
    }
  } else if (kind === 'ask') {
    try {
      result = await ask(current.instructions)
    } catch (err) {
      ok = false
      result = err instanceof Error ? err.message : String(err)
    }
  } else if (current.call !== null) {
    // Tool-call watch: run the call, peek baseline without mutating, and commit ONLY after the run succeeds.
    let rawCall = ''
    try {
      rawCall = await run.runCall(current.call, current.workspaceId)
    } catch (err) {
      ok = false
      result = err instanceof Error ? err.message : String(err)
    }
    if (ok) {
      if (!manual && (sleepWakeSeq !== seqAtStart || !started || holdOffMs() > 0)) {
        ok = false
        result = 'Cannot refresh Jaspers sign-in while the computer is sleeping or waking.'
      } else {
        const prev = await readWatch(current.id)
        if (!prev && !manual) {
          await commitWatch({ task: current.id, at, text: rawCall })
          await finishQuiet('unchanged', 'unchanged')
          return
        }
        found = prev ? delta(prev.text, rawCall) : { changed: true, added: [], removed: [], text: rawCall }
        if (!found.changed && !manual) {
          await finishQuiet('unchanged', 'unchanged')
          return
        }
        if (!manual && run.budgetBlock) {
          const blocked = await run.budgetBlock(now())
          if (blocked) {
            await holdForDailyBudget(current.id, blocked)
            return
          }
        }
        pendingCallBaseline = rawCall
        console.log(`[tasks] ${current.id} watch: changed`)
        try {
          const diffBlock = found.changed
            ? `\n\nWhat you are watching changed. This is the difference since last time:\n\n${found.text}`
            : ''
          result = await ask(`${current.instructions}${diffBlock}`)
        } catch (err) {
          ok = false
          result = err instanceof Error ? err.message : String(err)
        }
      }
    }
  } else {
    // Deterministic zero-token room / SQL watch: snapshot rooms + optional watchSql, diff against last committed baseline.
    const observe = taskObserveOf(current)
    const stateNow = getState()
    const archivedRooms = archivedRoomIdsSet(stateNow.archivedWorkspaces ?? [], stateNow.archivedRooms ?? [])
    if (
      !manual &&
      !current.watchSql?.trim() &&
      observe.kind === 'rooms' &&
      observe.roomIds.length > 0 &&
      observe.roomIds.every((id) => archivedRooms.has(id))
    ) {
      await finishQuiet('skipped', 'Skipped: observed rooms are in an archived tab.')
      return
    }
    let pre: { snapshot: ObservationSnapshot; roomIds: string[] } = { snapshot: { rooms: {} }, roomIds: [] }
    try {
      pre = run.snapshotObservation ? await run.snapshotObservation(current) : pre
      observedRooms = pre.roomIds
    } catch (err) {
      ok = false
      result = err instanceof Error ? err.message : String(err)
    }
    if (ok) {
      if (!manual && (sleepWakeSeq !== seqAtStart || !started || holdOffMs() > 0)) {
        ok = false
        result = 'Cannot refresh Jaspers sign-in while the computer is sleeping or waking.'
      } else {
        const prevRow = await readWatch(current.id)
        const prevObs = parseSnapshot(prevRow?.text)
        if (!prevObs && !manual) {
          await commitWatch({ task: current.id, at, text: serializeSnapshot(pre.snapshot) })
          await finishQuiet('unchanged', 'unchanged')
          return
        }
        found = prevObs
          ? diffSnapshots(prevObs, pre.snapshot)
          : { changed: true, added: [], removed: [], text: 'Manual check requested.' }
        if (!found.changed && !manual) {
          await finishQuiet('unchanged', 'unchanged')
          return
        }
        const cooldown = current.cooldownMs ?? TASK_WATCH_COOLDOWN_MS
        if (!manual && memory?.lastModelAt != null && at - memory.lastModelAt < cooldown) {
          // Leave baseline uncommitted so the change is picked up on the first tick after cooldown.
          await finishQuiet('skipped', 'cooldown')
          return
        }
        if (!manual && run.budgetBlock) {
          const blocked = await run.budgetBlock(now())
          if (blocked) {
            await holdForDailyBudget(current.id, blocked)
            return
          }
        }
        pendingObsBaseline = pre.snapshot
        console.log(`[tasks] ${current.id} room/sql watch: changed`)
        try {
          const diffBlock = found.changed
            ? `\n\nObserved rooms or stored data changed since last check:\n\n${found.text}`
            : ''
          result = await ask(`${current.instructions}${diffBlock}`)
        } catch (err) {
          ok = false
          result = err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  const ms = now() - at
  if (!ok && !manual && isBudgetExhaustedError(result)) {
    const atNow = now()
    await holdForDailyBudget(current.id, {
      message: result,
      resetAt: nextLocalDayStart(atNow),
      dailyTokens: getState().budgets.dailyTokens,
    })
    return
  }
  if (
    !manual &&
    shouldDeferTaskRun(
      { ok, result },
      { started, wakeDelayMs: holdOffMs(), sleptDuringRun: sleepWakeSeq !== seqAtStart },
    )
  ) {
    console.log(`[tasks] ${current.id} deferred during sleep/wake (${ms} ms)`)
    deferAfterSleepWake()
    const still = getState().tasks.find((t) => t.id === current.id)
    if (still && still.running) replace({ ...still, running: false })
    return
  }

  // Commit watch baselines ONLY after the run succeeded (never on failure, crash, budget hold, or sleep defer).
  const completed = askMeta.value
  if (ok && !completed?.skipped) {
    if (pendingCallBaseline !== null) {
      await commitWatch({ task: current.id, at: now(), text: pendingCallBaseline })
    } else if (pendingObsBaseline !== null) {
      const postTarget = targetRoomId && run.snapshotRoom ? await run.snapshotRoom(targetRoomId) : null
      const toCommit = mergePostRunSnapshot(pendingObsBaseline, postTarget, targetRoomId)
      await commitWatch({ task: current.id, at: now(), text: serializeSnapshot(toCommit) })
    }
  }

  const status: TaskRunStatus = !ok ? 'failed' : completed?.skipped ? 'skipped' : completed?.hitLimit ? 'limit' : 'ok'

  console.log(`[tasks] ${current.id} run: ${ok ? status : `failed: ${result}`} (${ms} ms)`)
  const before = getState().tasks.find((t) => t.id === current.id)
  if (!before) return
  replace(afterRun(before, { at, ok, result, ms }))

  await recordTaskRun({
    taskId: current.id,
    at,
    ms,
    ok,
    status,
    changed: Boolean(found?.changed),
    observedRooms,
    result,
    ...(completed?.citations?.length ? { citations: completed.citations } : {}),
    ...(completed?.steps?.length ? { steps: completed.steps } : {}),
    ...(!ok ? { error: result } : {}),
    inputTokens: completed?.inputTokens ?? 0,
    outputTokens: completed?.outputTokens ?? 0,
  })

  if (modelInvoked && ok && !completed?.skipped) {
    const trimmed = result.trim()
    const fallbackNote = trimmed
      ? `Last reported (${new Date(at).toISOString().slice(0, 16)}Z): ${trimmed.slice(0, 500)}`
      : undefined
    const nextNote = completed?.updatedNote !== undefined ? completed.updatedNote : fallbackNote
    await saveTaskMemory({
      taskId: current.id,
      updatedAt: now(),
      lastModelAt: at,
      ...(nextNote !== undefined ? { note: nextNote } : {}),
    })
  }

  setTaskUnread(await taskUnreadCounts())

  const checkPostRunBudget = async (): Promise<void> => {
    if (!ok || manual || !run.budgetBlock || !modelInvoked) return
    const blocked = await run.budgetBlock(now())
    if (blocked && hasPendingBudgetTaskBefore(getState().tasks, blocked.resetAt)) {
      await holdForDailyBudget(undefined, blocked)
    }
  }
  const sink = routeTaskOutput(
    taskLabel(current),
    {
      kind: current.kind,
      speak: current.speak,
      observe: current.observe,
      watchSql: current.watchSql,
      targetRoomId: current.targetRoomId,
      roomId: current.roomId,
      call: current.call,
      every: current.every,
      lastRun: before.lastRun,
      history: before.history,
    },
    { ok, result, changed: Boolean(found?.changed || manual), inRoom: completed?.inRoom ?? false },
  )
  if (sink.kind === 'none') {
    await checkPostRunBudget()
    return
  }
  // Scheduled tasks never inject into CENTRAL_CHAT or hijack Composer's 1-line command bar:
  // alerts go to Inbox + desktop notifications via fileNotice, and a target-room task also logs
  // its reply to that room's visible chat log without growing its model thread.
  if (sink.roomLog && ok) {
    await run
      .intoChat(current.workspaceId, current.id, result.trim(), sink.roomLog, completed?.citations)
      .catch(() => false)
  }
  fileNotice('tasks', sink.notice)
  await checkPostRunBudget()
}

/** "t3", or "t3 on Research" when there is more than one workspace to tell apart. */
function taskLabel(task: Task): string {
  const { workspaces } = getState()
  const name = workspaces.length > 1 ? workspaces.find((w) => w.id === task.workspaceId)?.name : undefined
  return name ? `${task.id} on ${name}` : task.id
}
