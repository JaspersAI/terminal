// A task: work the app does at a time, once or on an interval. With a call it is one tool call the
// scheduler makes itself; without one its instructions go to the orchestrator as a request. The
// clock here is pure: milliseconds since the epoch in, milliseconds out, and a time zone only where
// a time is written for someone to read. Keep this file free of Node and DOM imports.

import { isBudgetExhaustedError } from '../agent/budget.ts'
import { COMMAND_MAX, TASK_COMMANDS_MAX } from '../app/pro-mode.ts'
import { isModelClass, isRoutingEffort, type ModelClass, type RoutingEffort } from '../agent/model.ts'
import { checkQuery } from '../data/store.ts'
import { refreshGridOnWake, type Grid } from '../grid/grid.ts'
import { MAIN_WINDOW } from '../grid/windows.ts'
import { refreshTarget, VIEW_TOOLS, type Loops } from '../loops/loops.ts'
import type { Workspace } from '../state.ts'
import { checkRule, nextByRule, nextInWindow, ruleText, type ClockRule } from './clock-rule.ts'

export type { ClockRule } from './clock-rule.ts'

export const TASK_INSTRUCTIONS_MAX = 1000
/** Connections and plugin hosts come up in the first seconds; a run missed while the app was closed waits for them. */
export const STARTUP_GRACE_MS = 15_000
/** After sleep the network takes a few seconds to come back; overdue tasks wait this long on wake. */
export const WAKE_GRACE_MS = 5_000
/** A task days out re-arms every minute rather than overflowing a timeout. */
export const TIMER_MAX_MS = 60_000
/** A model name, which is whatever the provider calls one. */
export const TASK_MODEL_MAX = 200
/** Pending tasks at once on one workspace: enabled, with a next time. Past this, scheduling there is refused. */
export const TASKS_MAX = 50
/** Finished tasks one workspace keeps for the record; scheduling a new one there drops the oldest past this. */
export const FINISHED_MAX = 20
export const EVERY_MIN_CALL_MS = 1_000
/** Room and SQL watches run a deterministic zero-token pre-check before waking a model. */
export const EVERY_MIN_WATCH_MS = 15_000
/** An ask run takes the orchestrator's time, seconds of it, so it cannot come more often than this. */
export const EVERY_MIN_ASK_MS = 60_000
/** Maximum tool-call rounds for one scheduled LLM task run. */
export const TASK_MAX_ROUNDS = 8
/** Maximum characters of tool answers kept whole in front of a scheduled task's model at once. */
export const TASK_WHOLE_MAX = 60_000
/** Per-run input+output token soft ceiling before a scheduled task transitions to a tool-free final answer round. */
export const TASK_MAX_RUN_TOKENS = 40_000
/** Default minimum gap between model invocations for a room or SQL watch task. */
export const TASK_WATCH_COOLDOWN_MS = 60_000
/** Maximum characters in a task's watchSql SELECT query. */
export const TASK_WATCH_SQL_MAX = 2000
/** What is kept of the last run's result. */
export const RESULT_MAX = 4096
/** Runs kept before the last one, so an overnight task's earlier answers are still there in the morning. */
export const HISTORY_MAX = 9
/** What is kept of an earlier run's result. The whole tree is pushed on every change, so these stay short. */
export const HISTORY_RESULT_MAX = 500
/** Router handoff tools excluded from scheduled tasks so tasks never grow room threads or spawn rooms on a timer. */
export const TASK_ROUTER_EXCLUDED_TOOLS: readonly string[] = [
  'create_room',
  'update_room',
  'close_room',
  'reopen_room',
  'delete_room',
  'detach_tab',
]
/** Tools a task may not call, and an ask run is not offered: a key nobody is there to paste, a task that makes tasks. */
export const TASK_EXCLUDED_TOOLS: readonly string[] = [
  'set_secret',
  'ask_user',
  'schedule_task',
  'update_task',
  'cancel_task',
  // A plugin: the builder asks before anything is written.
  'build_plugin',
  // Installs and connections need the user's approval in a conversation.
  'install_plugin',
  'install_skill',
  'add_connection',
  // A plugin or a skill: the user is asked before it is written, and before it is sent to Hub.
  'write_skill',
  'publish_plugin',
  'publish_skill',
  // Settings dialog and teammate/share changes belong to the user's own session, not background tasks.
  'open_settings',
  'invite_teammate',
  'respond_team_invite',
  'remove_teammate',
  'share_room',
  'share_tab',
  'stop_sharing',
  // Router tools: scheduled tasks observe rooms via read_room/search_rooms and edit only their optional targetRoomId.
  ...TASK_ROUTER_EXCLUDED_TOOLS,
]

/** Read, query, data, and shell tools offered to every bounded scheduled task run. */
export const TASK_BASE_TOOL_NAMES: readonly string[] = [
  'get',
  'query',
  'run_source',
  'describe_source',
  'search_web',
  'fetch_page',
  'read_room',
  'search_rooms',
  'recall',
  'read_cells',
  'read_attachment',
  'refresh_element',
  'run_shell',
]

/**
 * Pure, fail-closed tool allowlist for a scheduled LLM task run:
 * - Always allows cross-room reads (`read_room`, `search_rooms`), store/source/web/shell reads.
 * - NEVER allows router handoff tools (`update_room`, `create_room`, etc.) or `TASK_EXCLUDED_TOOLS`.
 * - Allows `VIEW_TOOLS` (`place_view`, `set`, `use_browser`, `remove_element`) ONLY when
 *   `targetRoomId` is set AND matches `contextLoop` so `ownTile` cannot fail open.
 */
export function allowedTaskToolNames(targetRoomId?: string, contextLoop?: string): ReadonlySet<string> {
  const excluded = new Set<string>(TASK_EXCLUDED_TOOLS)
  const allowed = new Set<string>(TASK_BASE_TOOL_NAMES.filter((name) => !excluded.has(name)))
  if (targetRoomId && contextLoop === targetRoomId) {
    for (const name of VIEW_TOOLS) {
      if (!excluded.has(name)) allowed.add(name)
    }
  }
  return allowed
}

/**
 * A command is not on that list: a run may make one, and it runs unasked only when it is, to the
 * letter, one the user allowed the task (`Task.commands`). It is not a call, though: a call is made
 * with no run around it to say what it is for.
 */
export const SHELL_TOOL = 'run_shell'

export const TASK_PRO_MODE_OFF =
  'Pro mode is off, so a task cannot run anything on this computer. Tell the user it is in Settings > Pro mode, and that turning it on is theirs to do.'

/**
 * The first tool a run does not have that these instructions name, or nothing. Instructions are a
 * request the assistant writes to itself, and it writes them with every tool in front of it: one that
 * says `cancel_task` makes a task that fails at every run, so it is refused while the assistant is
 * still there to say so to the user.
 */
export function missingInRun(instructions: string, proMode = true): string | undefined {
  const excluded = proMode ? TASK_EXCLUDED_TOOLS : [...TASK_EXCLUDED_TOOLS, SHELL_TOOL]
  return excluded.find((tool) => new RegExp(`\\b${tool}\\b`).test(instructions))
}

/**
 * Whether these instructions name `run_shell`: a task may call it while Pro mode is on, and while Pro
 * mode is off it is refused with where to turn Pro mode on rather than as a tool no task has.
 */
export function needsShellInRun(instructions: string): boolean {
  return new RegExp(`\\b${SHELL_TOOL}\\b`).test(instructions)
}

/**
 * Flags a persisted legacy task whose instructions reference a router tool removed from scheduled
 * execution (`update_room`, `create_room`, etc.), so the Tasks UI can mark it "Needs edit" rather
 * than failing silently on every run.
 */
export function taskNeedsEdit(task: Pick<Task, 'instructions' | 'call'>): string | null {
  if (task.call && TASK_ROUTER_EXCLUDED_TOOLS.includes(task.call.tool)) return task.call.tool
  const hit = TASK_ROUTER_EXCLUDED_TOOLS.find((tool) => new RegExp(`\\b${tool}\\b`).test(task.instructions))
  return hit ?? null
}

/** Explicit task execution shape: direct tool call, always-on LLM ask, or zero-token gated watch. */
export type TaskKind = 'call' | 'ask' | 'watch'

/** Which rooms across tabs a task observes (independent of where it runs or edits views). */
export type TaskObserve = { kind: 'none' } | { kind: 'rooms'; roomIds: string[] } | { kind: 'all_rooms' }

export interface TaskCall {
  tool: string
  input: Record<string, unknown>
}

export interface TaskRun {
  /** When the run started. */
  at: number
  ok: boolean
  /** The tool's answer, the orchestrator's reply, or the error; cut to RESULT_MAX. */
  result: string
  /** How long it took. */
  ms: number
}

export interface Task {
  /** t1, t2, … from a persisted counter; never reused. */
  id: string
  /** Home tab id (always a valid workspace id so rollbacks to older builds never drop cross-tab tasks). */
  workspaceId: string
  /** Explicit execution kind (`call` | `ask` | `watch`). Optional on legacy records; read via `taskKindOf`. */
  kind?: TaskKind
  /** Rooms observed across tabs. Optional on legacy records; read via `taskObserveOf`. */
  observe?: TaskObserve
  /** Optional single target room (`f3`) whose views this task may edit and whose display log receives its replies. */
  targetRoomId?: string
  /** Legacy mirror of `targetRoomId` kept written for rollback compatibility with older builds. */
  roomId?: string
  /** Optional read-only SQLite SELECT query watched deterministically before invoking the model. */
  watchSql?: string | null
  /** Minimum milliseconds between model invocations for a room or SQL watch (default TASK_WATCH_COOLDOWN_MS). */
  cooldownMs?: number | null
  /** What the task does, in words: the request an ask run starts from, the label of a call. */
  instructions: string
  /** Set: the scheduler runs this tool. Null: the orchestrator runs the instructions. */
  call: TaskCall | null
  /** The first run, and the phase every later one keeps. May be in the past. */
  executeAt: number
  /** Milliseconds between runs; null for once, or when `at` says when instead. */
  every: number | null
  /** When to run, as a rule in local time, which survives a daylight saving change. Null: `every`. */
  at: ClockRule | null
  /**
   * `always` has every run done in full, which is what a task has always done; one with instructions
   * still speaks only when it has something to tell. `changed` makes it a watch: the call runs, its
   * answer is compared with last time, and a run that found nothing finishes silently, waking no
   * model and spending nothing.
   */
  speak: 'always' | 'changed'
  /**
   * The model to run the instructions on, on the configured provider, or null for whatever the app
   * is set to. A watch that only has to notice a difference need not run on the model a person talks
   * to. Nothing for a call, which wakes no model at all.
   */
  model: string | null
  /** Semantic model class (`fast | main | code`) for standalone ask/watch runs; room tasks inherit their room's class. */
  modelClass?: ModelClass | null
  /** Reasoning effort (`low | medium | high`) for standalone ask/watch runs; room tasks inherit their room's effort. */
  effort?: RoutingEffort | null
  /** False is paused. */
  enabled: boolean
  createdAt: number
  runs: number
  lastRun: TaskRun | null
  /** When a quiet watch last checked with no change (keeps `lastRun` pointing at the last spoken finding). */
  lastCheckedAt?: number | null
  /** When it runs next; null once a one-shot has run. */
  nextAt: number | null
  /** A run is in flight. Always false after a load. */
  running: boolean
  /**
   * When set and in the future (`> now`), this enabled task is paused for today's spent daily
   * token budget until this timestamp (start of the next local day), when it resumes on schedule.
   */
  budgetPausedUntil?: number | null
  /**
   * The scripts the user allowed this task's runs to run without asking, each whole and to the
   * letter: asked for while the task was made, or at a run that reached for one. Only an answer from
   * the user puts one here, and they go when the task does.
   */
  commands: string[]
  /** The runs before `lastRun`, newest first: at most HISTORY_MAX, each result cut to HISTORY_RESULT_MAX. */
  history: TaskRun[]
}

export type TaskStatus = 'running' | 'paused' | 'budget-paused' | 'scheduled' | 'done' | 'failed'

/** What a task is made from. */
export interface TaskInput {
  workspaceId: string
  /** Explicit execution kind (`call` | `ask` | `watch`). Derived from `call` and `speak` when omitted. */
  kind?: TaskKind
  /** Rooms observed across tabs. Defaults to `[targetRoomId]` when targeting a room, else `{ kind: 'none' }`. */
  observe?: TaskObserve | null
  /** Optional single target room (`f3` or `room_3`) whose views this task may edit. */
  targetRoomId?: string | null
  /** Legacy alias for `targetRoomId`; nothing, null, or empty for no target room. */
  roomId?: string | null
  /** Optional read-only SQLite SELECT query watched deterministically before invoking the model. */
  watchSql?: string | null
  /** Minimum milliseconds between model invocations for a room or SQL watch. */
  cooldownMs?: number | null
  instructions: string
  executeAt: number
  every: number | null
  /** A rule in local time, instead of an interval. */
  at: ClockRule | null
  /** `changed` makes it a watch: it speaks only when what it watches changed. */
  speak: 'always' | 'changed'
  call: TaskCall | null
  /** A model on the configured provider; nothing for the app's. */
  model?: string | null
  /** Semantic model class (`fast | main | code`) for standalone tasks. */
  modelClass?: ModelClass | null
  /** Reasoning effort (`low | medium | high`) for standalone tasks. */
  effort?: RoutingEffort | null
  /** Scripts the user has already been asked about and allowed; nothing for none. */
  commands?: string[]
}

/** What update_task changes. A `targetRoomId` / `roomId` of null clears the target room. */
export type TaskPatch = Partial<
  Pick<
    Task,
    | 'workspaceId'
    | 'kind'
    | 'instructions'
    | 'executeAt'
    | 'every'
    | 'at'
    | 'speak'
    | 'enabled'
    | 'call'
    | 'model'
    | 'modelClass'
    | 'effort'
    | 'commands'
    | 'watchSql'
    | 'cooldownMs'
  >
> & {
  roomId?: string | null
  targetRoomId?: string | null
  observe?: TaskObserve | null
}

/** What checkTaskInput answers with: an input whose kind, scope, model, and commands have been settled. */
export type CheckedTaskInput = Omit<TaskInput, 'roomId' | 'targetRoomId' | 'observe' | 'kind'> & {
  kind: TaskKind
  observe: TaskObserve
  targetRoomId?: string
  roomId?: string
  watchSql?: string | null
  cooldownMs?: number | null
  model: string | null
  modelClass?: ModelClass | null
  effort?: RoutingEffort | null
  commands: string[]
}

export interface CheckOptions {
  /** Whether the orchestrator has a tool by this name now. */
  toolExists: (name: string) => boolean
  /** Whether Pro mode is enabled, so shell commands and `run_shell` instructions can run. */
  proMode?: boolean
}

/** The smallest executeAt + k × every (k ≥ 0) on or after `from`, so a task keeps its phase. */
export function nextAfter(executeAt: number, every: number, from: number): number {
  if (from <= executeAt) return executeAt
  return executeAt + Math.ceil((from - executeAt) / every) * every
}

/**
 * When a task runs next. A one-shot: its time, until a run has happened on or after it. A recurring
 * task: its first slot on or after now, or after its last run's start when there was one, so slots
 * that passed during a run are skipped rather than queued. Not applied on load: a stored next time
 * in the past is a missed run, and it runs once.
 */
export function computeNext(task: Pick<Task, 'executeAt' | 'every' | 'at' | 'lastRun'>, now: number): number | null {
  const { executeAt, every, at, lastRun } = task
  if (at?.until && every !== null) {
    return nextInWindow(at, every, lastRun === null ? Math.max(now, executeAt) : Math.max(now, lastRun.at + 1))
  }
  // A rule names its own next moment, in its own zone, so nothing here does arithmetic on days.
  if (at) return nextByRule(at, Math.max(now, lastRun === null ? executeAt - 1 : lastRun.at))
  if (every === null) return lastRun === null || lastRun.at < executeAt ? executeAt : null
  return nextAfter(executeAt, every, lastRun === null ? now : Math.max(now, lastRun.at + 1))
}

export function isBudgetPaused(task: Pick<Task, 'enabled' | 'budgetPausedUntil'>, now = Date.now()): boolean {
  return task.enabled && typeof task.budgetPausedUntil === 'number' && task.budgetPausedUntil > now
}

/** Resolves a task's explicit execution kind, falling back cleanly for legacy records without `kind`. */
export function taskKindOf(task: Partial<Pick<Task, 'kind' | 'call' | 'speak' | 'observe' | 'watchSql'>>): TaskKind {
  if (task.kind === 'call' || task.kind === 'ask' || task.kind === 'watch') return task.kind
  if (task.speak === 'changed') return 'watch'
  return task.call != null ? 'call' : 'ask'
}

/** Resolves a task's optional target room id (`targetRoomId`, falling back to legacy `roomId`). */
export function taskTargetRoomOf(task: Partial<Pick<Task, 'targetRoomId' | 'roomId'>>): string | undefined {
  return task.targetRoomId ?? task.roomId ?? undefined
}

/** Resolves a task's observed room scope, migrating legacy `roomId` tasks to single-room observation. */
export function taskObserveOf(task: Partial<Pick<Task, 'observe' | 'targetRoomId' | 'roomId'>>): TaskObserve {
  if (task.observe) {
    if (task.observe.kind === 'all_rooms') return { kind: 'all_rooms' }
    if (task.observe.kind === 'rooms') {
      const ids = [...new Set(task.observe.roomIds.filter(Boolean))]
      return ids.length > 0 ? { kind: 'rooms', roomIds: ids } : { kind: 'none' }
    }
    return { kind: 'none' }
  }
  const target = taskTargetRoomOf(task)
  return target ? { kind: 'rooms', roomIds: [target] } : { kind: 'none' }
}

/** Whether every scheduled run of this task calls a language model (unlike a pure tool call or quiet watch). */
export function usesModelAlways(
  task: Partial<Pick<Task, 'kind' | 'call' | 'speak' | 'observe' | 'watchSql'>>,
): boolean {
  return taskKindOf(task) === 'ask'
}

/** Whether a task can produce spoken LLM answers (both `ask` and `watch`, never a pure `call`). */
export function taskSpeaks(task: Partial<Pick<Task, 'kind' | 'call' | 'speak' | 'observe' | 'watchSql'>>): boolean {
  return taskKindOf(task) !== 'call'
}

/** Whether a task is a deterministic room or SQL watch (a `watch` without a tool `call`). */
export function isRoomOrSqlWatch(
  task: Partial<Pick<Task, 'kind' | 'call' | 'speak' | 'observe' | 'watchSql'>>,
): boolean {
  return (
    taskKindOf(task) === 'watch' &&
    task.call == null &&
    (Boolean(task.watchSql?.trim()) || taskObserveOf(task).kind !== 'none')
  )
}

/**
 * Normalizes a task loaded from `tasks.json`, migrating legacy single-`roomId` tasks onto explicit
 * `kind`, `observe`, and `targetRoomId` while mirroring `roomId` for rollback safety.
 */
export function normalizeLoadedTask(task: Task): Task {
  const rawTarget = task.targetRoomId ?? task.roomId
  const targetRoomId = rawTarget ? checkRoomId(rawTarget) : undefined
  const observe = taskObserveOf({ observe: task.observe, targetRoomId })
  const watchSql = typeof task.watchSql === 'string' && task.watchSql.trim() ? task.watchSql.trim() : null
  const kind = taskKindOf({ ...task, observe, watchSql })
  const speak: 'always' | 'changed' = kind === 'watch' ? 'changed' : 'always'
  const cooldownMs =
    typeof task.cooldownMs === 'number' && Number.isFinite(task.cooldownMs) && task.cooldownMs >= 0
      ? Math.floor(task.cooldownMs)
      : null
  const { roomId: _r, targetRoomId: _t, watchSql: _w, cooldownMs: _c, ...rest } = task
  return {
    ...rest,
    kind,
    speak,
    observe,
    ...(targetRoomId ? { targetRoomId, roomId: targetRoomId } : {}),
    ...(watchSql ? { watchSql } : {}),
    ...(cooldownMs !== null ? { cooldownMs } : {}),
    at: task.at ?? null,
    model: task.model ?? null,
    ...(task.modelClass ? { modelClass: task.modelClass } : {}),
    ...(task.effort ? { effort: task.effort } : {}),
    running: false,
    budgetPausedUntil:
      typeof task.budgetPausedUntil === 'number' && Number.isFinite(task.budgetPausedUntil)
        ? task.budgetPausedUntil
        : null,
    history: Array.isArray(task.history) ? task.history : [],
    commands: Array.isArray(task.commands) ? task.commands.filter((c) => typeof c === 'string') : [],
  }
}

/**
 * The next scheduled slot for a task on or after `resetAt` (start of the next local day), preserving
 * clock-rule days/times, interval phase, and unrun one-shots deferred past today's spent budget.
 */
export function nextAfterBudgetReset(
  task: Pick<Task, 'executeAt' | 'every' | 'at' | 'lastRun'>,
  resetAt: number,
): number | null {
  const { executeAt, every, at, lastRun } = task
  if (at?.until && every !== null) {
    return nextInWindow(at, every, lastRun === null ? Math.max(resetAt, executeAt) : Math.max(resetAt, lastRun.at + 1))
  }
  if (at) return nextByRule(at, Math.max(resetAt - 1, lastRun === null ? executeAt - 1 : lastRun.at))
  if (every === null) return lastRun === null || lastRun.at < executeAt ? Math.max(executeAt, resetAt) : null
  return nextAfter(executeAt, every, lastRun === null ? resetAt : Math.max(resetAt, lastRun.at + 1))
}

/** Whether any enabled LLM-always task has a scheduled slot before `resetAt` that today's spent budget will hold. */
export function hasPendingBudgetTaskBefore(tasks: readonly Task[], resetAt: number): boolean {
  return tasks.some((t) => usesModelAlways(t) && isPending(t) && t.nextAt! < resetAt)
}

/**
 * Holds `triggeredTaskId` (including a watch that just saw a change) and any enabled LLM-always
 * tasks scheduled before `resetAt` until their first slot on or after `resetAt`, leaving pure tool
 * calls, quiet watches, manually paused tasks, and tasks already scheduled on a future day untouched.
 */
export function pauseTasksForDailyBudget(tasks: readonly Task[], resetAt: number, triggeredTaskId?: string): Task[] {
  let changed = false
  const next = tasks.map((task) => {
    const shouldHold =
      task.enabled &&
      task.nextAt !== null &&
      (task.id === triggeredTaskId || (usesModelAlways(task) && task.nextAt < resetAt))
    if (!shouldHold) return task
    const nextAt = nextAfterBudgetReset(task, resetAt)
    const budgetPausedUntil = nextAt !== null ? resetAt : null
    if (task.nextAt === nextAt && (task.budgetPausedUntil ?? null) === budgetPausedUntil) return task
    changed = true
    return { ...task, nextAt, budgetPausedUntil }
  })
  return changed ? next : (tasks as Task[])
}

/** Clears `budgetPausedUntil` on tasks whose daily budget reset time has arrived. */
export function clearExpiredBudgetPauses(tasks: readonly Task[], now: number): Task[] {
  let changed = false
  const next = tasks.map((task) => {
    if (task.budgetPausedUntil == null || task.budgetPausedUntil > now) return task
    changed = true
    return { ...task, budgetPausedUntil: null }
  })
  return changed ? next : (tasks as Task[])
}

/** Resumes all budget-paused tasks from `now` when the user raises the daily token budget above today's spend. */
export function resumeBudgetPausedTasks(tasks: readonly Task[], now: number): Task[] {
  let changed = false
  const next = tasks.map((task) => {
    if (task.budgetPausedUntil == null) return task
    changed = true
    return {
      ...task,
      budgetPausedUntil: null,
      nextAt: task.enabled ? computeNext(task, now) : task.nextAt,
    }
  })
  return changed ? next : (tasks as Task[])
}

export function isPending(task: Task): boolean {
  return task.enabled && task.nextAt !== null
}

export function isDue(task: Task, now: number): boolean {
  return isPending(task) && !task.running && !isBudgetPaused(task, now) && task.nextAt! <= now
}

/** Whether a timer fired late enough past its deadline that the machine slept before resume arrived. */
export function isWakeLag(expectedAt: number | null, now: number): boolean {
  return expectedAt !== null && now - expectedAt >= WAKE_GRACE_MS
}

/** Whether a failure came from a request made while the machine was sleeping or inside its post-wake auth grace window. */
export function isSleepWakeError(message: string): boolean {
  return /\bwhile the computer is sleeping or waking\b|\bconnection dropped across sleep\b/i.test(message)
}

/**
 * How long the scheduler waits before running tasks after wake: the longer of its own `graceMs` and
 * any remaining auth wake hold-off (`authWakeDelayMs`), or `Infinity` while the machine is sleeping.
 */
export function wakeGraceDelayMs(graceMs: number, authWakeDelayMs = 0): number {
  if (!Number.isFinite(authWakeDelayMs)) return Number.POSITIVE_INFINITY
  return Math.max(0, graceMs, authWakeDelayMs)
}

export type WakeGraceAction =
  { action: 'wake-lag' } | { action: 'suspend' } | { action: 'wait'; delayMs: number } | { action: 'ready' }

/**
 * Decides what the scheduler's startup or post-wake grace timer should do when it fires:
 * - If the grace timer itself fired late past `expectedAt` (`isWakeLag`), the machine slept again
 *   before the grace window finished: notify wake handlers and restart the wake grace window.
 * - If auth is suspended (`!Number.isFinite(authWakeDelayMs)`), stay disarmed.
 * - If auth still has post-wake hold-off remaining (`authWakeDelayMs > 0`), wait that remaining duration.
 * - Otherwise the grace window has elapsed while awake and tasks may arm.
 */
export function resolveWakeGrace(options: {
  expectedAt: number | null
  now: number
  authWakeDelayMs?: number
}): WakeGraceAction {
  const { expectedAt, now, authWakeDelayMs = 0 } = options
  if (isWakeLag(expectedAt, now)) return { action: 'wake-lag' }
  if (!Number.isFinite(authWakeDelayMs)) return { action: 'suspend' }
  if (authWakeDelayMs > 0) return { action: 'wait', delayMs: authWakeDelayMs }
  return { action: 'ready' }
}

/**
 * Whether a task run that failed should be deferred until the machine finishes waking rather than
 * recorded as a failed run or surfaced as a notice.
 */
export function shouldDeferTaskRun(
  run: Pick<TaskRun, 'ok' | 'result'>,
  state: { started: boolean; wakeDelayMs?: number; sleptDuringRun?: boolean },
): boolean {
  if (run.ok) return false
  return isSleepWakeError(run.result) || !state.started || (state.wakeDelayMs ?? 0) > 0 || Boolean(state.sleptDuringRun)
}

/**
 * How far ahead of a panel refresh or state task a non-refresh task on the same workspace holds it
 * back, so a refresh scheduled in the same turn (a split-second earlier) waits for the data task to
 * run and finish first.
 */
const REFRESH_COALESCE_MS = 2_000

function isRefreshCall(task: Pick<Task, 'call'>): boolean {
  const tool = task.call?.tool
  return tool === 'refresh_element' || tool === 'set'
}

/** The workspace and panel/element/room identifier targeted by a `refresh_element` or `set` task call, or null. */
export function panelTargetOfCall(
  task: Pick<Task, 'workspaceId' | 'call'>,
): { workspaceId: string; panelId: string } | null {
  const call = task.call
  if (!call) return null
  if (call.tool === 'refresh_element') {
    const id = firstTrimmed(call.input.elementId, call.input.panelId, call.input.id)
    return id ? { workspaceId: task.workspaceId, panelId: id } : null
  }
  if (call.tool === 'set') {
    const raw = firstTrimmed(call.input.path)
    if (!raw) return null
    const segments = raw.split('/')
    if (segments[0] === 'panels' && segments[1]) {
      return { workspaceId: task.workspaceId, panelId: segments[1] }
    }
    if (
      (segments[0] === 'workspaces' || segments[0] === 'tabs') &&
      segments[1] &&
      segments[2] === 'panels' &&
      segments[3]
    ) {
      return { workspaceId: segments[1], panelId: segments[3] }
    }
  }
  return null
}

function firstTrimmed(...values: unknown[]): string | null {
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (trimmed) return trimmed
  }
  return null
}

function targetKey(task: Pick<Task, 'workspaceId' | 'call'>): string | null {
  const target = panelTargetOfCall(task)
  return target ? `${target.workspaceId}:${target.panelId}` : null
}

function holdsBackRefresh(refreshTask: Task, tasks: readonly Task[], now?: number): boolean {
  const target = targetKey(refreshTask)
  return tasks.some((other) => {
    if (other.id === refreshTask.id) return false
    if (target !== null && other.running && targetKey(other) === target) return true
    if (other.workspaceId !== refreshTask.workspaceId || isRefreshCall(other)) return false
    if (other.running) return true
    if (now !== undefined && isDue(other, now)) return true
    if (!isPending(other)) return false
    const windowMs = other.every === null || other.every > REFRESH_COALESCE_MS ? REFRESH_COALESCE_MS : 0
    return other.nextAt! <= refreshTask.nextAt! + windowMs
  })
}

/**
 * The tasks due to start now. A `refresh_element` or `set` panel call on a workspace waits while
 * another task on that workspace is running, also due, or about to run within `REFRESH_COALESCE_MS`,
 * and at most one task per panel target starts in a tick, so panels refresh after the workspace's
 * data tasks settle and never race duplicate overdue toggles on the same panel.
 */
export function dueTasks(tasks: Task[], now: number): Task[] {
  const seenTargets = new Set<string>()
  const due: Task[] = []
  for (const task of tasks) {
    if (!isDue(task, now)) continue
    if (isRefreshCall(task)) {
      if (holdsBackRefresh(task, tasks, now)) continue
      const target = targetKey(task)
      if (target !== null) {
        if (seenTargets.has(target)) continue
        seenTargets.add(target)
      }
    }
    due.push(task)
  }
  return due
}

/**
 * The next time any pending task is due, or null. A running task waits for its run to end, and a
 * panel refresh waits while another task on its workspace is running or imminent.
 */
export function earliestNext(tasks: Task[]): number | null {
  let earliest: number | null = null
  for (const task of tasks) {
    if (!isPending(task) || task.running) continue
    if (typeof task.budgetPausedUntil === 'number' && (earliest === null || task.budgetPausedUntil < earliest)) {
      earliest = task.budgetPausedUntil
    }
    if (isRefreshCall(task) && holdsBackRefresh(task, tasks)) continue
    if (earliest === null || task.nextAt! < earliest) earliest = task.nextAt!
  }
  return earliest
}

export interface WakeGridState {
  workspaces: readonly Workspace[]
  currentWorkspaceId: string
  windows: readonly number[]
  grids: Record<string, Record<number, Grid>>
  loops: Record<string, Loops>
  tasks: readonly Task[]
}

/**
 * The workspace grids after system wake: stamps `refreshedAt` on data and plugin views in visible
 * workspaces that do not already have a due task targeting them, leaving inactive tabs, browsers,
 * apps, and static core views untouched.
 */
export function wakeGrids(state: WakeGridState, at: number): Record<string, Record<number, Grid>> {
  const visible = new Set<string>([state.currentWorkspaceId])
  for (const ws of state.workspaces) {
    if (ws.window !== undefined && ws.window > MAIN_WINDOW && state.windows.includes(ws.window)) {
      visible.add(ws.id)
    }
  }
  let nextGrids = state.grids
  for (const workspaceId of visible) {
    const grids = state.grids[workspaceId]
    if (!grids) continue
    const loops = state.loops[workspaceId]?.list ?? []
    const skipIds = new Set<string>()
    for (const task of state.tasks) {
      if (!isDue(task, at)) continue
      const target = panelTargetOfCall(task)
      if (!target || target.workspaceId !== workspaceId) continue
      skipIds.add(target.panelId)
      skipIds.add(refreshTarget(grids, loops, target.panelId))
    }
    let nextWorkspaceGrids = grids
    for (const [win, grid] of Object.entries(grids)) {
      const refreshed = refreshGridOnWake(grid, at, skipIds)
      if (refreshed !== grid) {
        if (nextWorkspaceGrids === grids) nextWorkspaceGrids = { ...grids }
        nextWorkspaceGrids[Number(win)] = refreshed
      }
    }
    if (nextWorkspaceGrids !== grids) {
      if (nextGrids === state.grids) nextGrids = { ...state.grids }
      nextGrids[workspaceId] = nextWorkspaceGrids
    }
  }
  return nextGrids
}

/** A task that will not run again unless it is changed: no next time, and no run in flight. */
export function isFinished(task: Task): boolean {
  return !task.running && task.nextAt === null
}

/**
 * The tasks with only a workspace's newest `max` finished ones kept, everything else in order. Every
 * change pushes the whole tree and the prompt lists the workspace's tasks, so a record of what ran
 * cannot grow without end.
 */
export function pruneFinished(tasks: Task[], workspaceId: string, max = FINISHED_MAX): Task[] {
  const finished = tasks.filter((t) => t.workspaceId === workspaceId && isFinished(t))
  if (finished.length <= max) return tasks
  const drop = new Set(finished.slice(0, finished.length - max))
  return tasks.filter((t) => !drop.has(t))
}

/**
 * The task after a run: counted, the run kept with its result cut, the one before it moved into the
 * history, and the next slot after the run's end.
 */
export function afterRun(task: Task, run: TaskRun): Task {
  const lastRun: TaskRun = { ...run, result: run.result.slice(0, RESULT_MAX) }
  const history = task.lastRun
    ? [{ ...task.lastRun, result: task.lastRun.result.slice(0, HISTORY_RESULT_MAX) }, ...task.history].slice(
        0,
        HISTORY_MAX,
      )
    : task.history
  const finishedAt = run.at + run.ms
  const next = { ...task, runs: task.runs + 1, lastRun, lastCheckedAt: run.at, history, running: false }
  if (isBudgetPaused(task, finishedAt)) {
    const nextAt = nextAfterBudgetReset(next, task.budgetPausedUntil!)
    return { ...next, nextAt, budgetPausedUntil: nextAt === null ? null : task.budgetPausedUntil }
  }
  return { ...next, nextAt: computeNext(next, finishedAt), budgetPausedUntil: null }
}

const QUIET_RESULTS = new Set(['unchanged', 'cooldown'])

/** Whether a TaskRun holds a quiet sentinel (`unchanged` / `cooldown`) rather than a real finding or error. */
export function isQuietRunResult(result: string): boolean {
  const trimmed = result.trim()
  return trimmed === '' || QUIET_RESULTS.has(trimmed)
}

/**
 * Updates a watch task after a quiet zero-token tick (`unchanged` or `cooldown`): advances `runs`,
 * `nextAt`, and `lastCheckedAt` without overwriting a prior meaningful `lastRun` or evicting real
 * findings from `task.history`.
 */
export function afterQuietRun(task: Task, run: Pick<TaskRun, 'at' | 'ms' | 'result'>): Task {
  const quietRun: TaskRun = { at: run.at, ok: true, result: run.result.slice(0, RESULT_MAX), ms: run.ms }
  const keepLast = task.lastRun !== null && (!task.lastRun.ok || !isQuietRunResult(task.lastRun.result))
  const finishedAt = run.at + run.ms
  const scheduleBasis = { executeAt: task.executeAt, every: task.every, at: task.at, lastRun: quietRun }
  const next: Task = {
    ...task,
    runs: task.runs + 1,
    lastRun: keepLast ? task.lastRun : quietRun,
    lastCheckedAt: run.at,
    running: false,
  }
  if (isBudgetPaused(task, finishedAt)) {
    const nextAt = nextAfterBudgetReset(scheduleBasis, task.budgetPausedUntil!)
    return { ...next, nextAt, budgetPausedUntil: nextAt === null ? null : task.budgetPausedUntil }
  }
  return { ...next, nextAt: computeNext(scheduleBasis, finishedAt), budgetPausedUntil: null }
}

/** The input a task is made from, checked and trimmed. What is wrong is said for the model and the user alike. */
export function checkTaskInput(input: TaskInput, options: CheckOptions): CheckedTaskInput {
  const proMode = options.proMode ?? true
  const instructions = input.instructions.trim()
  if (!instructions || instructions.length > TASK_INSTRUCTIONS_MAX) {
    throw new Error(`instructions must be 1 to ${TASK_INSTRUCTIONS_MAX} characters saying what the task does.`)
  }
  if (!proMode && missingInRun(instructions, false) === SHELL_TOOL) {
    throw new Error(TASK_PRO_MODE_OFF)
  }
  if (!Number.isFinite(input.executeAt)) throw new Error('executeAt must be a time in milliseconds since the epoch.')
  const call = checkCall(input.call, options)
  const at = checkAt(input.at)
  const rawTarget = input.targetRoomId !== undefined ? input.targetRoomId : input.roomId
  const targetRoomId = checkRoomId(rawTarget)
  const observe = checkObserve(input.observe, targetRoomId)
  const watchSql = checkWatchSql(input.watchSql)
  const kind: TaskKind =
    input.kind === 'call' || input.kind === 'ask' || input.kind === 'watch'
      ? input.kind
      : input.speak === 'changed'
        ? 'watch'
        : call !== null
          ? 'call'
          : 'ask'
  const speak: 'always' | 'changed' = kind === 'watch' ? 'changed' : 'always'
  if (kind === 'call' && !call) {
    throw new Error('A call task needs call: { tool, input }.')
  }
  if (kind === 'watch' && !call && !watchSql && observe.kind === 'none') {
    throw new Error(
      'A watch needs a call, watchSql, or observed rooms to watch: give call, watchSql, or observe, and instructions saying what to do when it changes.',
    )
  }
  if (at?.until && input.every === null) {
    throw new Error(
      'until in a clock rule needs every (seconds between runs within the daily window); leave until out to run once a day at time.',
    )
  }
  if (at && !at.until && input.every !== null) {
    throw new Error(
      'Give until (HH:MM, like 16:00) in on to repeat every within a daily window, or leave every out to run once a day at time.',
    )
  }
  const every = at && !at.until ? null : checkEvery(input.every, call !== null, kind === 'watch')
  const cooldownMs = checkCooldown(input.cooldownMs)
  return {
    workspaceId: input.workspaceId,
    kind,
    observe,
    ...(targetRoomId ? { targetRoomId, roomId: targetRoomId } : {}),
    ...(watchSql ? { watchSql } : {}),
    ...(cooldownMs !== null ? { cooldownMs } : {}),
    instructions,
    executeAt: Math.floor(input.executeAt),
    every,
    at,
    speak,
    call,
    model: checkModel(input.model),
    ...(isModelClass(input.modelClass)
      ? { modelClass: input.modelClass }
      : input.modelClass === null
        ? { modelClass: null }
        : {}),
    ...(isRoutingEffort(input.effort) ? { effort: input.effort } : input.effort === null ? { effort: null } : {}),
    commands: checkCommands(input.commands, proMode),
  }
}

/** Validates and normalizes `observe`. When omitted, defaults to `[targetRoomId]` if a target room is set. */
export function checkObserve(observe: TaskObserve | null | undefined, targetRoomId?: string): TaskObserve {
  if (observe === undefined) {
    return targetRoomId ? { kind: 'rooms', roomIds: [targetRoomId] } : { kind: 'none' }
  }
  if (observe === null || observe.kind === 'none') return { kind: 'none' }
  if (observe.kind === 'all_rooms') return { kind: 'all_rooms' }
  if (observe.kind === 'rooms') {
    const ids: string[] = []
    for (const raw of observe.roomIds ?? []) {
      const id = checkRoomId(raw)
      if (id && !ids.includes(id)) ids.push(id)
    }
    return ids.length > 0 ? { kind: 'rooms', roomIds: ids } : { kind: 'none' }
  }
  throw new Error('observe must be { kind: "none" }, { kind: "all_rooms" }, or { kind: "rooms", roomIds: [...] }.')
}

function checkWatchSql(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null
  const sql = String(raw).trim()
  if (!sql) return null
  if (sql.length > TASK_WATCH_SQL_MAX) {
    throw new Error(`watchSql must be at most ${TASK_WATCH_SQL_MAX} characters.`)
  }
  const refusal = checkQuery(sql)
  if (refusal) throw new Error(`watchSql: ${refusal}`)
  return sql
}

function checkCooldown(raw: number | null | undefined): number | null {
  if (raw === undefined || raw === null) return null
  if (!Number.isFinite(raw) || raw < 0) throw new Error('cooldownMs must be a non-negative number of milliseconds.')
  return Math.floor(raw)
}

/** A room as a task names it (`room_3`, `loop_3`, `f3`), as it is kept (`f3`). Nothing, null, or empty: no room. */
export function checkRoomId(roomId: string | null | undefined): string | undefined {
  const trimmed = String(roomId ?? '').trim()
  if (!trimmed) return undefined
  const number = /^@?(?:(?:room|loop)[\s_#-]*|f)([1-9]\d*)$/i.exec(trimmed)?.[1]
  if (number !== undefined) return `f${number}`
  throw new Error('roomId must name a room like room_3.')
}

/** The scripts as they are kept and compared: trimmed, each once, in the order given. Nothing here allows one. */
export function checkCommands(commands: string[] | undefined, proMode = true): string[] {
  const scripts = [...new Set((commands ?? []).map((command) => String(command).trim()))]
  if (scripts.length > 0 && !proMode) {
    throw new Error(TASK_PRO_MODE_OFF)
  }
  if (scripts.some((script) => !script)) {
    throw new Error('commands are the scripts a run will run, each as it would be typed in a terminal.')
  }
  const long = scripts.find((script) => script.length > COMMAND_MAX)
  if (long) {
    throw new Error(
      `A command is ${long.length.toLocaleString('en-US')} characters; ${COMMAND_MAX.toLocaleString('en-US')} characters is the most the user can be asked to read at once.`,
    )
  }
  if (scripts.length > TASK_COMMANDS_MAX) {
    throw new Error(`A task has at most ${TASK_COMMANDS_MAX} commands; put a run's work in one script.`)
  }
  return scripts
}

/** A model name is the provider's own, so nothing here knows what is valid; it is only bounded. */
export function checkModel(model: string | null | undefined): string | null {
  if (model === null || model === undefined) return null
  const name = String(model).trim()
  if (!name) return null
  if (name.length > TASK_MODEL_MAX) throw new Error(`model must be at most ${TASK_MODEL_MAX} characters.`)
  return name
}

function checkAt(at: ClockRule | null | undefined): ClockRule | null {
  if (!at) return null
  const refusal = checkRule(at)
  if (refusal) throw new Error(`at: ${refusal}`)
  return {
    days: [...at.days],
    time: at.time,
    ...(at.until ? { until: at.until } : {}),
    timeZone: at.timeZone,
    ...(at.marketOnly ? { marketOnly: true } : {}),
  }
}

function checkEvery(every: number | null, isCall: boolean, isWatchTask = false): number | null {
  if (every === null) return null
  const min = isCall ? EVERY_MIN_CALL_MS : isWatchTask ? EVERY_MIN_WATCH_MS : EVERY_MIN_ASK_MS
  if (!Number.isFinite(every) || every < min) {
    throw new Error(
      isCall
        ? `every must be at least ${min / 1000} s for a call.`
        : isWatchTask
          ? `every must be at least ${min / 1000} s for a room or SQL watch.`
          : `every must be at least ${min / 1000} s for instructions, since each run takes the assistant's time; use a call for anything faster.`,
    )
  }
  return Math.floor(every)
}

function checkCall(call: TaskCall | null, options: CheckOptions): TaskCall | null {
  if (call === null) return null
  const tool = call.tool.trim()
  if (!tool) throw new Error('call.tool must name a tool.')
  if (TASK_EXCLUDED_TOOLS.includes(tool)) throw new Error(`A task cannot call ${tool}.`)
  if (tool === SHELL_TOOL) {
    if (options.proMode === false) throw new Error(TASK_PRO_MODE_OFF)
    throw new Error(
      `A call cannot be ${SHELL_TOOL}: leave call out, say in instructions what to run, and give the script in commands.`,
    )
  }
  if (!options.toolExists(tool))
    throw new Error(`Unknown tool ${tool}. A call names one of your tools, like refresh_element.`)
  return { tool, input: call.input }
}

export function taskStatus(task: Task, now = Date.now()): TaskStatus {
  if (task.running) return 'running'
  if (!task.enabled) return 'paused'
  if (isBudgetPaused(task, now)) return 'budget-paused'
  if (task.nextAt !== null) return 'scheduled'
  return task.lastRun !== null && !task.lastRun.ok ? 'failed' : 'done'
}

/** Whether a task only speaks when what it watches changed (tool call, observed rooms, or watchSql). */
export function isWatch(task: Partial<Pick<Task, 'kind' | 'speak' | 'call' | 'observe' | 'watchSql'>>): boolean {
  return taskKindOf(task) === 'watch'
}

/**
 * A task that runs at least this often has its next run soon enough to wait for: its first failure
 * is often the network a moment after the computer wakes, and the next run, which works, says that.
 */
export const FAILURE_WAIT_MAX_MS = 15 * 60_000

/**
 * What a finished run tells the user, or null for nothing. A model's answer is told, and an empty one
 * is the model having nothing to tell, which is how a run with no outcome answers: nobody needs to
 * hear that a job ran. A call that went well is quiet, except a watch's that found a change, since
 * that is what a watch is for. A failure is told once a streak, so a task failing every few seconds
 * says so once: at its first failure, or, for a task that runs every few minutes, at its second, so a
 * single failure the next run recovers from (every refresh as the computer wakes, before the network
 * is back) says nothing.
 */
export function runNotice(
  label: string,
  task: Pick<Task, 'call' | 'lastRun' | 'history' | 'every'> &
    Partial<Pick<Task, 'kind' | 'speak' | 'observe' | 'watchSql'>>,
  run: Pick<TaskRun, 'ok' | 'result'> & { changed: boolean },
): string | null {
  if (!run.ok) {
    if (isSleepWakeError(run.result) || isBudgetExhaustedError(run.result)) return null
    const before = [task.lastRun, ...task.history]
    const failedBefore = before.findIndex((one) => one === null || one.ok)
    const streak = failedBefore === -1 ? before.length : failedBefore
    const waits = task.every !== null && task.every <= FAILURE_WAIT_MAX_MS
    return streak === (waits ? 1 : 0) ? `${label} failed: ${run.result}` : null
  }
  const said = run.result.trim()
  if (!said) return null
  const kind = taskKindOf(task)
  if (kind === 'call') return null
  if (kind === 'watch') return run.changed ? `${label}: ${said}` : null
  return `${label}: ${said}`
}

/**
 * Where a finished run's alert goes. Scheduled tasks never write into `CENTRAL_CHAT` or `state.notices`:
 * speaking results and streak failures go to Inbox + OS notifications (`fileNotice`), and a speaking
 * run with a target room also appends to that room's visible display log (`exchanges`, never its
 * model thread).
 */
export type TaskOutputSink = { kind: 'none' } | { kind: 'alert'; notice: string; roomLog?: string }

export function routeTaskOutput(
  label: string,
  task: Pick<Task, 'roomId' | 'call' | 'lastRun' | 'history' | 'every'> &
    Partial<Pick<Task, 'kind' | 'speak' | 'observe' | 'watchSql' | 'targetRoomId'>>,
  run: Pick<TaskRun, 'ok' | 'result'> & { changed: boolean; inRoom?: boolean },
): TaskOutputSink {
  const notice = runNotice(label, task, run)
  if (!notice) return { kind: 'none' }
  if (!run.ok) return { kind: 'alert', notice }
  const target = taskTargetRoomOf(task)
  return target && !run.inRoom ? { kind: 'alert', notice, roomLog: target } : { kind: 'alert', notice }
}

/** How often a task runs, however it was said. */
export function scheduleText(task: Pick<Task, 'every' | 'at'>): string {
  if (task.at && task.every !== null) return `every ${everyText(task.every)}, ${ruleText(task.at)}`
  if (task.at) return ruleText(task.at)
  return task.every === null ? 'once' : `every ${everyText(task.every)}`
}

export function everyText(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s >= 2 * 86_400 && s % 86_400 === 0) return `${s / 86_400} d`
  const parts: string[] = []
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h) parts.push(`${h} h`)
  if (m) parts.push(`${m} min`)
  if (r || parts.length === 0) parts.push(`${r} s`)
  return parts.slice(0, 2).join(' ')
}

/** A time as someone in `timeZone` reads it: YYYY-MM-DD HH:mm:ss. */
export function formatLocal(at: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
}

/** A time as the Tasks list shows it: the clock alone when it falls on today where the reader is, the date too otherwise. */
export function shortLocal(at: number, now: number, timeZone: string): string {
  const full = formatLocal(at, timeZone)
  return full.slice(0, 10) === formatLocal(now, timeZone).slice(0, 10) ? full.slice(11) : full
}

function resolveTimeZone(timeZone?: string): string {
  const candidate = timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate })
    return candidate
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  }
}

function zoneAbbrev(date: Date, timeZone: string): string {
  try {
    const generic =
      new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortGeneric' })
        .formatToParts(date)
        .find((p) => p.type === 'timeZoneName')?.value ?? ''
    if (/^[A-Z]{2,5}$/.test(generic)) return generic
  } catch {
    // Fall back to short zone name below.
  }
  return (
    new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
      .formatToParts(date)
      .find((p) => p.type === 'timeZoneName')?.value ?? 'UTC'
  )
}

/**
 * Formats an epoch timestamp in the user's system timezone (or `timeZone`) as
 * `YYYY-MM-DD <12h><am|pm> <TZ>` (e.g., `2026-11-10 10am PT` on the hour and `2026-11-10 7:25am PT`
 * when minutes are non-zero). Returns `''` for non-finite or non-positive timestamps.
 */
export function formatLocalStamp(at: number, timeZone?: string): string {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
  const zone = resolveTimeZone(timeZone)
  const date = new Date(at)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00'
  const hour24 = Number(get('hour')) % 24
  const hour12 = hour24 % 12 || 12
  const ampm = hour24 < 12 ? 'am' : 'pm'
  const minute = get('minute')
  const clock = minute === '00' ? `${hour12}${ampm}` : `${hour12}:${minute}${ampm}`
  return `${get('year')}-${get('month')}-${get('day')} ${clock} ${zoneAbbrev(date, zone)}`
}

/**
 * Formats an epoch timestamp in the user's system timezone (or `timeZone`) as
 * `as of YYYY-MM-DD <12h><am|pm> <TZ>` (e.g., `as of 2026-11-10 10am PT`).
 */
export function formatAsOf(at: number, timeZone?: string): string {
  const stamp = formatLocalStamp(at, timeZone)
  return stamp ? `as of ${stamp}` : ''
}

/**
 * A time the model or the user wrote: nothing or "now" for now, a number as it is, a string as
 * Date.parse reads it (a date-time without an offset is local time). Anything else says the format.
 */
export function parseAt(raw: unknown, now: number): number {
  if (raw === undefined || raw === null || raw === '' || raw === 'now') return now
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  throw new Error(
    `at must be an ISO 8601 date-time with an offset, like 2026-09-15T09:00:00-07:00, or "now". Now is ${new Date(now).toISOString()}.`,
  )
}
