import { JASPERS } from '../../../shared/llm/providers'
import { isModelClass, isRoutingEffort } from '../../../shared/agent/model'
import { roomSharing } from '../../../shared/collab/collab'
import { archivedTaskIdsSet } from '../../../shared/tabs/archive'
import { canAccessTask, resolveScheduledTaskRoom, resolveUpdatedTaskRoom } from '../../../shared/loops/closed'
import { findAnyRoom, loopName } from '../../../shared/loops/loops'
import { parseSlash, skillUsable } from '../../../shared/skills/skills'
import {
  checkCommands,
  formatLocal,
  missingInRun,
  parseAt,
  scheduleText,
  SHELL_TOOL,
  TASK_PRO_MODE_OFF,
  taskKindOf,
  taskObserveOf,
  taskStatus,
  taskTargetRoomOf,
  type Task,
  type TaskCall,
  type TaskKind,
  type TaskObserve,
  type TaskPatch,
} from '../../../shared/tasks/tasks'
import { getState, toPublic } from '../../state'
import { askUser } from '../../actions'
import { getTaskMemory, readTaskRuns } from '../../data/store'
import { extractConfirmTarget } from '../../../shared/plugins/approvals'
import { approveDestinationsForTask, defaultApprovalDeps } from '../../plugins/approvals'
import { allSources, getSource } from '../../plugins/registry'
import { cancelTask, checkTask, getTask, scheduleTask, updateTask } from '../../tasks/tasks'
import { parseClockRule, type ClockRule } from '../../../shared/tasks/clock-rule'
import { askedBy } from '../utils/runs'
import { approveForTask } from './shell'
import type { Tool, ToolContext } from './types'
import { optional, unstring, asPathString, isRecord } from './input'

const TASK_ID = { type: 'string', description: 'A task id, like t2, as listed under Tasks.' }

const TASK_CALL = {
  type: 'object',
  properties: {
    tool: { type: 'string', description: 'One of your tools, by name, like refresh_element.' },
    input: { type: 'object', description: 'The input you would give that tool.' },
  },
  required: ['tool'],
}

/**
 * What a run will pass to run_shell. Offered only while pro mode is on, as the shell itself is:
 * otherwise the model is never told a command could be run.
 */
const COMMANDS = {
  type: 'array',
  items: { type: 'string' },
  description:
    "The scripts a run will pass to run_shell, each whole, as it will be typed. The user is asked to allow them now, while they are here, and a run then runs them without asking, so give every one the instructions need; a script not given here asks at the run, when nobody may be there to answer. A run must pass a script unchanged, so write nothing into it that differs from run to run, and put a run's shell work in one script where you can. At most 5.",
}

const DESTINATIONS = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      source: { type: 'string', description: 'Confirmed write source id, like slack/send.' },
      destination: { type: 'string', description: 'Target destination id the scheduled task will post to.' },
      label: { type: 'string', description: 'Optional human-readable label for the destination.' },
    },
    required: ['source', 'destination'],
  },
  description:
    'Write destinations this scheduled task will post to through confirmed sources. The user is asked to approve each destination now so unattended runs can post without prompting.',
}

/** The task tools as the model is offered them: with `commands` while pro mode is on, and `destinations` when confirmed sources exist. */
export function tasksTools(): Tool[] {
  const pro = getState().proMode.enabled
  const hasConfirm = allSources().some((s) => !s.def.internal && s.def.confirm !== undefined)
  if (!pro && !hasConfirm) return TOOLS
  return TOOLS.map((tool) =>
    tool.name === 'cancel_task' || tool.name === 'read_task_runs' ? tool : withTaskExtras(tool, pro, hasConfirm),
  )
}

function withTaskExtras(tool: Tool, pro: boolean, hasConfirm: boolean): Tool {
  const properties = tool.parameters['properties']
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...(isRecord(properties) ? properties : {}),
        ...(pro ? { commands: COMMANDS } : {}),
        ...(hasConfirm ? { destinations: DESTINATIONS } : {}),
      },
    },
  }
}

const CLOCK_RULE_SCHEMA = {
  type: 'object',
  description:
    'A rule in local time, which keeps its hours across a daylight saving change: alone to run once a day at time, or paired with every and until to repeat on that interval between time and until each matching day (for US equity market hours: days ["mon","tue","wed","thu","fri"], time "09:30", until "16:00", timeZone "America/New_York", market true). days are mon to sun, empty for every day; time and optional until are HH:MM on a 24 hour clock; timeZone is an IANA zone; market true skips a day the US equity market is closed.',
  properties: {
    days: { type: 'array', items: { type: 'string' } },
    time: { type: 'string' },
    until: { type: 'string' },
    timeZone: { type: 'string' },
    market: { type: 'boolean' },
  },
  required: ['time', 'timeZone'],
}

const OBSERVE_SCHEMA = {
  description:
    'Which rooms across tabs this task observes: "all" for all open rooms across tabs, "none" for no rooms, or an array of room names/titles like ["room_1", "room_3"]. Defaults to [targetRoom] when targeting a room, else "none".',
  anyOf: [
    { type: 'string', enum: ['all', 'none'] },
    { type: 'array', items: { type: 'string' } },
  ],
}

const TOOLS: Tool[] = [
  {
    name: 'schedule_task',
    description:
      'Schedule work for later, or to repeat: a task that the app runs at its time, whether or not you are asked again, and whichever tab is on screen then. Every scheduled LLM task executes centrally on a fresh, bounded thread (never polluting Central chat or growing a room thread) with access to read across observed rooms, panels, and SQLite. Check existing tasks across tabs in workspace_state first and use update_task or cancel_task instead of scheduling a duplicate. Pass observe ("all" or ["room_1", "room_2"]) to monitor one, many, or all rooms across tabs, and optional targetRoom/roomId when the task should also update views or log replies inside one specific room. Set watch: true with call, observe, or watchSql to skip the model at zero token cost whenever nothing changed. Add call for a direct tool call (like refresh_element) with no model at all. Pair every with on (including until) for market hours or daily windows. Returns the task id and schedule.',
    parameters: {
      type: 'object',
      properties: {
        instructions: {
          type: 'string',
          description:
            'What the task does, up to 1000 characters: the request each run starts from when there is no call, its label when there is one.',
        },
        kind: {
          type: 'string',
          enum: ['call', 'ask', 'watch'],
          description: 'Optional explicit task kind (call, ask, or watch). Derived from call and watch when omitted.',
        },
        at: {
          type: 'string',
          description:
            'When it first runs: an ISO 8601 date-time with an offset, like 2026-09-15T09:00:00-07:00. The prompt says what time it is now. Leave out for now.',
        },
        in: {
          type: 'integer',
          minimum: 0,
          description: 'Seconds from now until the first run. Give at or in, or neither for now.',
        },
        every: {
          type: 'integer',
          minimum: 1,
          description:
            'Seconds between runs (24/7 alone, or within each day’s [time, until] window when paired with on). Leave out for once, or when on runs once a day.',
        },
        on: CLOCK_RULE_SCHEMA,
        call: {
          ...TASK_CALL,
          description: 'One tool call the app makes itself at every run, with the input you would give it.',
        },
        watch: {
          type: 'boolean',
          description:
            'Zero-token change gate: with call, observe, or watchSql, checks deterministically each interval and only wakes the model when something changed.',
        },
        observe: OBSERVE_SCHEMA,
        watchSql: {
          type: 'string',
          description:
            'Optional read-only SQLite SELECT query watched deterministically before waking the model (implies watch when watch is omitted or true).',
        },
        cooldown: {
          type: 'integer',
          minimum: 0,
          description: 'Optional minimum seconds between model invocations for a room or SQL watch (default 60).',
        },
        model: {
          type: 'string',
          description:
            'Optional BYOK model name on the configured provider. Leave out under Jaspers One (use modelClass instead).',
        },
        modelClass: {
          type: 'string',
          enum: ['fast', 'main'],
          description:
            'Model class for scheduled LLM tasks (default fast for routine checks/watches; main for multi-step analysis). Tasks with a target room inherit that room modelClass when omitted.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Reasoning effort for scheduled LLM tasks (default low for fast watches).',
        },
        targetRoom: {
          type: 'string',
          description:
            'Optional single target room (like room_3) whose views this task may edit and whose visible log receives its replies.',
        },
        roomId: {
          type: 'string',
          description:
            'Alias for targetRoom (like room_3). Automatically populated with the current room when scheduled from inside a room.',
        },
        room: {
          type: 'string',
          description: 'Alias for targetRoom, like room_3.',
        },
      },
      required: ['instructions'],
    },
    async run(input, context) {
      // Everything about the task is read and checked before the user is asked anything, so a
      // script is never approved for a task that is then refused for its schedule.
      const instructions = asTaskInstructions(input.instructions, context)
      const { workspaceId, roomId } = resolveScheduledRoom(input.targetRoom ?? input.roomId ?? input.room, context)
      const observe = resolveObserveInput(input.observe, context, roomId)
      assertSharedRoomObserveSafety(workspaceId, roomId, observe)
      const watchSql = optional(input.watchSql, (v) => (typeof v === 'string' ? v.trim() : '')) || null
      const kind = asTaskKindInput(input.kind)
      const speak: 'always' | 'changed' =
        kind === 'watch' || input.watch === true || (kind === undefined && watchSql !== null && input.watch !== false)
          ? 'changed'
          : 'always'
      const modelClass = isModelClass(input.modelClass) ? input.modelClass : undefined
      const effort = isRoutingEffort(input.effort) ? input.effort : undefined
      const cooldownMs =
        input.cooldown !== undefined && input.cooldown !== null ? asSeconds(input.cooldown, 'cooldown') * 1000 : null
      const draft = {
        workspaceId,
        ...(kind ? { kind } : {}),
        ...(observe !== undefined ? { observe } : {}),
        ...(roomId ? { targetRoomId: roomId, roomId } : {}),
        ...(watchSql ? { watchSql } : {}),
        ...(cooldownMs !== null ? { cooldownMs } : {}),
        instructions,
        executeAt: whenOf(input.at, input.in, Date.now()),
        every: secondsOf(input.every),
        at: ruleOf(input.on),
        speak,
        call: optional(input.call, asCall) ?? null,
        model: getState().llm?.providerId === JASPERS ? null : (optional(input.model, asPathString) ?? null),
        ...(modelClass ? { modelClass } : {}),
        ...(effort ? { effort } : {}),
      }
      const wanted = checkCommands(asCommands(input.commands), getState().proMode.enabled)
      const destTargets = collectTaskDestinations(draft.call, input.destinations)
      checkTask({ ...draft, commands: wanted })
      const commands = await approveForTask(wanted, context)
      await approveDestinationsForTask({
        targets: destTargets,
        signal: context.signal,
        about: askedBy(context.runId),
        deps: defaultApprovalDeps(askUser),
      })
      // The wait for an answer can be minutes: "in 60" counts from the answer, not from the question.
      const now = Date.now()
      const task = scheduleTask({ ...draft, executeAt: whenOf(input.at, input.in, now), commands }, now)
      return JSON.stringify(taskShown(task))
    },
  },
  {
    name: 'update_task',
    description:
      'Change a scheduled task: its instructions, kind, observed rooms (observe), target room (targetRoom/roomId, or empty string to clear), watchSql, cooldown, schedule (at/in/every/on), call, watch flag, or enabled (false to pause, true to resume). Only what you give changes.',
    parameters: {
      type: 'object',
      properties: {
        taskId: TASK_ID,
        instructions: { type: 'string' },
        kind: { type: 'string', enum: ['call', 'ask', 'watch'] },
        observe: OBSERVE_SCHEMA,
        watchSql: { type: 'string', description: 'Read-only SELECT query to watch, or empty string to clear.' },
        cooldown: { type: 'integer', minimum: 0, description: 'Minimum seconds between model calls for a watch.' },
        targetRoom: {
          type: 'string',
          description: 'Target room (like room_3) for view updates/logging, or empty string to clear.',
        },
        roomId: {
          type: 'string',
          description: 'Alias for targetRoom (like room_3), or empty string to clear.',
        },
        room: { type: 'string', description: 'Alias for targetRoom, like room_3.' },
        at: { type: 'string', description: 'An ISO 8601 date-time with an offset.' },
        in: { type: 'integer', minimum: 0, description: 'Seconds from now.' },
        every: { type: 'integer', minimum: 0, description: 'Seconds between runs; 0 for once.' },
        on: { ...CLOCK_RULE_SCHEMA, description: `${CLOCK_RULE_SCHEMA.description} Without until, replaces every.` },
        call: TASK_CALL,
        watch: { type: 'boolean', description: 'Whether it speaks only when what it watches changed.' },
        model: {
          type: 'string',
          description:
            "The model its instructions run on, on the same provider. An empty string puts it back on the app's.",
        },
        modelClass: {
          type: 'string',
          enum: ['fast', 'main'],
          description: 'Model class for scheduled LLM tasks (fast or main).',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description: 'Reasoning effort for scheduled LLM tasks (low, medium, or high).',
        },
        enabled: { type: 'boolean' },
      },
      required: ['taskId'],
    },
    async run(input, context) {
      const now = Date.now()
      const id = asTaskId(input.taskId)
      const existing = accessibleTask(id, context)
      const patch: TaskPatch = {}
      if (given(input.instructions)) patch.instructions = asTaskInstructions(input.instructions, context)
      const kind = asTaskKindInput(input.kind)
      if (kind) patch.kind = kind
      let nextTargetRoom: string | undefined = taskTargetRoomOf(existing)
      let nextWorkspaceId = existing.workspaceId
      if (input.targetRoom !== undefined || input.roomId !== undefined || input.room !== undefined) {
        const rawRoom =
          input.targetRoom !== undefined ? input.targetRoom : input.roomId !== undefined ? input.roomId : input.room
        const updatedRoom = resolveUpdatedRoom(rawRoom, context)
        patch.targetRoomId = updatedRoom.roomId
        patch.roomId = updatedRoom.roomId
        nextTargetRoom = updatedRoom.roomId ?? undefined
        if (updatedRoom.workspaceId) {
          patch.workspaceId = updatedRoom.workspaceId
          nextWorkspaceId = updatedRoom.workspaceId
        }
      }
      if (input.observe !== undefined) {
        const obs = resolveObserveInput(input.observe, context, nextTargetRoom)
        patch.observe = obs ?? null
      }
      const effectiveObserve =
        patch.observe !== undefined ? (patch.observe ?? { kind: 'none' }) : taskObserveOf(existing)
      assertSharedRoomObserveSafety(nextWorkspaceId, nextTargetRoom, effectiveObserve)
      if (input.watchSql !== undefined) {
        patch.watchSql = typeof input.watchSql === 'string' && input.watchSql.trim() ? input.watchSql.trim() : null
      }
      if (input.cooldown !== undefined) {
        patch.cooldownMs = input.cooldown === null ? null : asSeconds(input.cooldown, 'cooldown') * 1000
      }
      if (given(input.at) || given(input.in)) patch.executeAt = whenOf(input.at, input.in, now)
      if (given(input.every)) patch.every = secondsOf(input.every)
      if (input.on === null) patch.at = null
      else if (given(input.on)) patch.at = ruleOf(input.on)
      if (given(input.call)) patch.call = asCall(input.call)
      if (typeof input.watch === 'boolean') patch.speak = input.watch ? 'changed' : 'always'
      if (given(input.model))
        patch.model = getState().llm?.providerId === JASPERS ? null : asPathString(input.model).trim() || null
      if (given(input.modelClass)) patch.modelClass = isModelClass(input.modelClass) ? input.modelClass : null
      if (given(input.effort)) patch.effort = isRoutingEffort(input.effort) ? input.effort : null
      if (typeof input.enabled === 'boolean') patch.enabled = input.enabled
      if (input.commands !== undefined && input.commands !== null) {
        // The list given replaces the task's: one it already had stays allowed, a new one is asked about.
        const wanted = checkCommands(asCommands(input.commands), getState().proMode.enabled)
        const had = existing.commands
        const added = await approveForTask(
          wanted.filter((command) => !had.includes(command)),
          context,
        )
        patch.commands = wanted.filter((command) => had.includes(command) || added.includes(command))
      }
      const destTargets = collectTaskDestinations(patch.call ?? null, input.destinations)
      if (destTargets.length > 0) {
        await approveDestinationsForTask({
          targets: destTargets,
          signal: context.signal,
          about: askedBy(context.runId),
          deps: defaultApprovalDeps(askUser),
        })
      }
      return JSON.stringify(taskShown(updateTask(id, patch, Date.now())))
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a scheduled task: it never runs again, and it leaves the list.',
    parameters: { type: 'object', properties: { taskId: TASK_ID }, required: ['taskId'] },
    async run(input, context) {
      const id = asTaskId(input.taskId)
      accessibleTask(id, context)
      cancelTask(id)
      return JSON.stringify({ cancelled: id })
    },
  },
  {
    name: 'read_task_runs',
    readsOnly: true,
    description:
      'Reads full persisted run logs (results, citations, steps, observed rooms, errors, token counts) and working-memory note for one scheduled task or across all tasks from SQLite. Call this when the user asks what a scheduled task found, why it failed, or what its recent runs reported.',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Optional task id like t2. Omit to read recent runs across all tasks.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum runs to return, newest first (default 10, max 50).',
        },
        includeUnchanged: {
          type: 'boolean',
          description: 'Include zero-token unchanged watch ticks (default false).',
        },
        onlyFailures: {
          type: 'boolean',
          description: 'Return only failed runs (default false).',
        },
      },
    },
    async run(input) {
      const taskId = given(input.taskId) ? asTaskId(input.taskId) : undefined
      const stateNow = getState()
      const archivedIds = archivedTaskIdsSet(stateNow.archivedWorkspaces ?? [], stateNow.archivedRooms ?? [])
      if (taskId && archivedIds.has(taskId)) {
        throw new Error(`Unknown task ${taskId}.`)
      }
      const limit =
        typeof input.limit === 'number' && Number.isInteger(input.limit) ? Math.max(1, Math.min(input.limit, 50)) : 10
      const rawRuns = await readTaskRuns({
        ...(taskId ? { taskId } : {}),
        limit,
        includeUnchanged: input.includeUnchanged === true,
        onlyFailures: input.onlyFailures === true,
      })
      const runs = archivedIds.size > 0 ? rawRuns.filter((one) => !archivedIds.has(one.taskId)) : rawRuns
      const memory = taskId ? await getTaskMemory(taskId) : null
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      return JSON.stringify({
        ...(taskId ? { taskId } : {}),
        ...(memory?.note ? { workingMemoryNote: memory.note } : {}),
        runs: runs.map((one) => ({
          id: one.id,
          taskId: one.taskId,
          at: formatLocal(one.at, timeZone),
          ms: one.ms,
          ok: one.ok,
          status: one.status,
          changed: one.changed,
          observedRooms: one.observedRooms.map((r) => (/^f\d+$/.test(r) ? loopName(r) : r)),
          result: one.result,
          ...(one.citations?.length ? { citations: one.citations } : {}),
          ...(one.steps?.length ? { steps: one.steps } : {}),
          ...(one.error ? { error: one.error } : {}),
          inputTokens: one.inputTokens,
          outputTokens: one.outputTokens,
        })),
      })
    },
  },
]

function given(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}

function collectTaskDestinations(
  call: TaskCall | null,
  rawDestinations: unknown,
): {
  sourceId: string
  plugin: string
  confirm: NonNullable<ReturnType<typeof getSource>>['def']['confirm'] & object
  destination: string
  label?: string
}[] {
  const out: {
    sourceId: string
    plugin: string
    confirm: NonNullable<ReturnType<typeof getSource>>['def']['confirm'] & object
    destination: string
    label?: string
  }[] = []
  if (call?.tool === 'run_source' && isRecord(call.input) && typeof call.input['source'] === 'string') {
    const src = getSource(call.input['source'].trim())
    if (src?.plugin && src.def.confirm) {
      const inner = isRecord(call.input['input']) ? call.input['input'] : call.input
      const extracted = extractConfirmTarget(src.def.confirm, inner)
      if (extracted) {
        out.push({
          sourceId: src.id,
          plugin: src.plugin,
          confirm: src.def.confirm,
          destination: extracted.destination,
          ...(extracted.label ? { label: extracted.label } : {}),
        })
      }
    }
  }
  const items = unstring(rawDestinations)
  if (Array.isArray(items)) {
    for (const item of items) {
      if (!isRecord(item) || typeof item['source'] !== 'string' || typeof item['destination'] !== 'string') continue
      const src = getSource(item['source'].trim())
      const dest = item['destination'].trim()
      if (!src?.plugin || !src.def.confirm || !dest) continue
      const label = typeof item['label'] === 'string' && item['label'].trim() ? item['label'].trim() : undefined
      out.push({
        sourceId: src.id,
        plugin: src.plugin,
        confirm: src.def.confirm,
        destination: dest,
        ...(label ? { label } : {}),
      })
    }
  }
  return out
}

function whenOf(at: unknown, inSeconds: unknown, now: number): number {
  if (given(at) && given(inSeconds)) throw new Error('Give at or in, not both.')
  if (given(inSeconds)) return now + asSeconds(inSeconds, 'in') * 1000
  return parseAt(at, now)
}

/** The model calls the rule `on` and its market flag `market`. Normalize those at this boundary. */
function ruleOf(on: unknown): ClockRule | null {
  if (!given(on)) return null
  const raw = unstring(on)
  return parseClockRule(isRecord(raw) ? { ...raw, marketOnly: raw.market ?? raw.marketOnly } : raw)
}

function secondsOf(every: unknown): number | null {
  if (!given(every) || every === 0 || every === '0') return null
  return asSeconds(every, 'every') * 1000
}

function asSeconds(value: unknown, what: string): number {
  const seconds = typeof value === 'string' ? Number(value) : value
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) return seconds
  throw new Error(`${what} must be a number of seconds.`)
}

function asTaskInstructions(value: unknown, context: ToolContext): string {
  const instructions = asInstructions(value)
  const missing = missingInRun(instructions, getState().proMode.enabled)
  if (missing === SHELL_TOOL) {
    throw new Error(TASK_PRO_MODE_OFF)
  }
  if (missing) {
    throw new Error(
      `A task's run does not have ${missing}: it works on its own, with nobody there to answer or approve, and it cannot schedule, change, or cancel a task. Schedule only what a run can do without it; if the work needs it, tell the user it cannot be scheduled and why.`,
    )
  }
  const slash = parseSlash(instructions)
  if (slash) {
    const state = getState()
    if (!skillUsable(state, slash.id, 'model') && skillUsable(state, slash.id, 'user') && !context.userRan(slash.id)) {
      throw new Error(
        `Skill ${slash.id} is loaded only when the user types /${slash.id}; a task can start with /${slash.id} only after the user has run it in this conversation.`,
      )
    }
  }
  return instructions
}

function asInstructions(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  throw new Error('instructions must say what the task does.')
}

/** The model sends a list, a list as a string, or one script alone. */
function asCommands(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return []
  const value = unstring(raw)
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((one) => typeof one === 'string')) return value
  throw new Error('commands is a list of scripts, each a string as it would be typed in a terminal.')
}

function asCall(raw: unknown): TaskCall {
  const value = unstring(raw)
  if (isRecord(value) && typeof value.tool === 'string') {
    if (value.tool.trim() === SHELL_TOOL && !getState().proMode.enabled) {
      throw new Error(TASK_PRO_MODE_OFF)
    }
    const input = unstring(value.input)
    return { tool: value.tool, input: isRecord(input) ? input : {} }
  }
  throw new Error('call must be { tool, input }: one of your tools by name, and the input you would give it.')
}

function asTaskId(value: unknown): string {
  if (typeof value === 'string' && /^t\d+$/.test(value.trim())) return value.trim()
  throw new Error('taskId must be a task id like t2, as listed under Tasks.')
}

function taskShown(task: Task): Record<string, unknown> {
  const state = getState()
  const tab = state.workspaces.find((w) => w.id === task.workspaceId)?.name ?? null
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const target = taskTargetRoomOf(task)
  const observe = taskObserveOf(task)
  return {
    taskId: task.id,
    kind: taskKindOf(task),
    tab,
    targetRoom: target ? loopName(target) : null,
    roomId: target ? loopName(target) : null,
    observe:
      observe.kind === 'all_rooms'
        ? 'all'
        : observe.kind === 'rooms'
          ? observe.roomIds.map((r) => loopName(r))
          : 'none',
    ...(task.watchSql ? { watchSql: task.watchSql } : {}),
    status: taskStatus(task),
    nextAt: task.nextAt === null ? null : formatLocal(task.nextAt, timeZone),
    every: scheduleText(task),
    at: task.at,
    watch: taskKindOf(task) === 'watch',
    model: task.model,
    call: task.call,
    ...(task.commands.length ? { commands: task.commands } : {}),
  }
}

function asTaskKindInput(raw: unknown): TaskKind | undefined {
  return raw === 'call' || raw === 'ask' || raw === 'watch' ? raw : undefined
}

function resolveObserveInput(raw: unknown, context: ToolContext, targetRoomId?: string): TaskObserve | undefined {
  if (raw === undefined) return undefined
  if (context.loop !== undefined) {
    // An isolated room agent can only observe its own room.
    return { kind: 'rooms', roomIds: [context.loop] }
  }
  const value = unstring(raw)
  if (value === null || value === '' || value === 'none') return { kind: 'none' }
  if (value === 'all' || value === 'all_rooms') return { kind: 'all_rooms' }
  if (typeof value === 'string') {
    const found = findAnyRoom(toPublic(getState()), context.workspaceId, value)
    return { kind: 'rooms', roomIds: [found.loop.id] }
  }
  if (Array.isArray(value)) {
    const pub = toPublic(getState())
    const ids: string[] = []
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) continue
      const found = findAnyRoom(pub, context.workspaceId, item)
      if (!ids.includes(found.loop.id)) ids.push(found.loop.id)
    }
    return ids.length > 0 ? { kind: 'rooms', roomIds: ids } : { kind: 'none' }
  }
  if (isRecord(value) && typeof value.kind === 'string') {
    if (value.kind === 'none') return { kind: 'none' }
    if (value.kind === 'all_rooms') return { kind: 'all_rooms' }
    if (value.kind === 'rooms' && Array.isArray(value.roomIds)) {
      return resolveObserveInput(value.roomIds, context, targetRoomId)
    }
  }
  throw new Error('observe must be "all", "none", or an array of room names like ["room_1", "room_2"].')
}

/**
 * Shared-room privacy guard: a task that writes or logs into a shared room cannot observe other
 * rooms, preventing private-room findings from leaking to teammates over collaboration.
 */
function assertSharedRoomObserveSafety(
  workspaceId: string,
  targetRoomId: string | undefined,
  observe: TaskObserve | undefined,
): void {
  if (!targetRoomId || !observe) return
  const state = getState()
  const ws = state.workspaces.find((w) => w.id === workspaceId)
  const record =
    state.loops[workspaceId]?.list.find((l) => l.id === targetRoomId) ??
    state.loops[workspaceId]?.closed?.find((c) => c.loop.id === targetRoomId)?.loop
  if (!record) return
  const shared = roomSharing(state.collab, ws, record) !== null
  if (!shared) return
  const crossesRooms =
    observe.kind === 'all_rooms' || (observe.kind === 'rooms' && observe.roomIds.some((id) => id !== targetRoomId))
  if (crossesRooms) {
    throw new Error(
      `${loopName(targetRoomId)} is shared with teammates, so a task targeting it can only observe ${loopName(targetRoomId)} (never private rooms or all rooms).`,
    )
  }
}

function resolveScheduledRoom(rawRoom: unknown, context: ToolContext): { workspaceId: string; roomId?: string } {
  return resolveScheduledTaskRoom({
    loopsByTab: getState().loops,
    workspaceId: context.workspaceId,
    currentLoopId: context.loop,
    rawRoom: asRoomName(rawRoom),
  })
}

function resolveUpdatedRoom(rawRoom: unknown, context: ToolContext): { roomId: string | null; workspaceId?: string } {
  return resolveUpdatedTaskRoom({
    loopsByTab: getState().loops,
    workspaceId: context.workspaceId,
    currentLoopId: context.loop,
    rawRoom: asRoomName(rawRoom),
  })
}

/** A room as the model named it: empty for none. */
function asRoomName(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  throw new Error('roomId must name a room like room_3.')
}

function accessibleTask(id: string, context: ToolContext): Task {
  const task = getTask(id)
  if (!canAccessTask(task, context.workspaceId, context.loop)) {
    if (context.loop !== undefined) throw new Error(`Unknown task ${id} in this room.`)
    return getTask(id, context.workspaceId)
  }
  return task
}
