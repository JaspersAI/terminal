import { ipcMain } from 'electron'
import { CENTRAL_BUSY_ERROR } from '../../shared/agent/agent'
import { askedIn, matchChoice } from '../../shared/agent/asking'
import type { Citation } from '../../shared/agent/citations'
import { CENTRAL_CHAT } from '../../shared/agent/history'
import {
  isRoutingEffort,
  parsePromptRouting,
  type ModelClass,
  type RoutingEffort,
  type WorkRouting,
} from '../../shared/agent/model'
import { roomSharing } from '../../shared/collab/collab'
import { taskNote } from '../../shared/agent/transcript'
import { EXCHANGES_MAX } from '../../shared/data/store'
import { closedCallMessage, closedLoop } from '../../shared/loops/closed'
import { addressed, LOOP_ID, loopName, NO_LOOPS } from '../../shared/loops/loops'
import { archivedRoomIdsSet } from '../../shared/tabs/archive'
import type { Turn } from '../../shared/llm/llm'
import {
  TASK_EXCLUDED_TOOLS,
  TASK_MAX_ROUNDS,
  TASK_MAX_RUN_TOKENS,
  TASK_WHOLE_MAX,
  taskObserveOf,
  taskTargetRoomOf,
  type TaskCall,
  type TaskObserve,
} from '../../shared/tasks/tasks'
import { answerQuestion, withoutSecretPrompts } from '../actions'
import { readOnly } from '../collab/collab'
import { recordRun } from '../data/store'
import { jaspersWakeDelayMs } from '../jaspers/jaspers'
import { findRoomTab } from '../loops/loops'
import { getState, update } from '../state'
import { expandSlash } from '../skills/skills'
import { agentLoop } from './agent'
import { parseAttachment } from './attachments'
import { callOff, loopHistory, handOver, roomLogTaskReply, runLoop, setRoomDoneHook, withRoomTurn } from './loop'
import { NEW_THREAD, userRequest } from './request'
import { routerTools } from './router'
import { findTool, orchestratorTools, taskTools } from './tools'
import type { Tool, ToolContext } from './tools/types'
import { createCentralLock } from './utils/central-lock'
import { inBackground } from './utils/lanes'
import { orchestratorPrompt, stateNow, taskPrompt, taskStateNow } from './utils/prompt'
import { begin, ended, running, stop, stopAsked } from './utils/runs'
import { configured, modelFor } from './utils/settings'
import {
  centralGoesOn,
  citedBy,
  clearChat,
  exchanges,
  file,
  fileDirectExchange,
  keep,
  terminalSessions,
  threadFor,
  threadReads,
} from './utils/thread'
import { waitForThreads } from './thread-file'

// The orchestrator's requests: who asks the agent loop (agent.ts), on which thread, and when. The user's
// request continues Central's single thread across tabs, so follow-up questions work when switching tabs;
// a change of language model goes on with it (`portable`), /new starts it over, and its end is kept
// between sessions. A task's request starts a thread of its own and keeps nothing, since its
// instructions have to stand alone; its reply joins Central's thread, where the chat shows it and a
// follow-up can refer to it. A run acts on the workspace it started on. A request that starts with /name
// carries that skill's instructions by the time the model reads it, and a skill loaded once stays loaded
// for as long as its exchange is in the thread.
//
// Central executes at most one interactive user command at a time (`central-lock.ts`): while Central is
// working, new commands are blocked across every tab and window until the run finishes or the user stops
// it, so switching tabs and sending another command can never steer or skip in-flight Central work.
// Background scheduled tasks run independently in their own lanes (`utils/lanes.ts`).
//
// A thread goes on with its last few exchanges, which is what the model works from. Everything said
// is filed in the chat's log as it is said, and the chat shows that: the user reads the whole
// conversation, and the model is sent the end of it.

/** A window's own name for a request it sent. */
const ASK_ID = /^[\w-]{1,64}$/
const central = createCentralLock()

/** What the orchestrator may call: the tool families less what drives a view, and the tools that hold loops, which only it has. */
function tools(context: ToolContext): Tool[] {
  return [...orchestratorTools(context), ...routerTools(context)]
}

/**
 * The user's request from Central, on the workspace on screen when it is sent: its own chat,
 * which goes on with its last few exchanges, and what the orchestrator is told and may call. It
 * routes: the work itself is a loop's, started or handed the request by the router's tools. One
 * the user addressed to a loop by name is not routed at all. While Central is already executing a
 * command, new commands are refused until it finishes or is stopped (open Central questions remain
 * answerable so the running process can continue).
 */
function run(input: string, ask?: string, composerEffort?: RoutingEffort | null): Promise<string> {
  const state = getState()
  const workspaceId = state.currentWorkspaceId
  // When Central has a question on screen (such as a confirmation prompt), a reply sent here answers
  // it so the running process can continue rather than being blocked by the busy lock.
  const open = askedIn(state.secretRequests) === null ? askedIn(state.questions) : null
  if (open && (central.active() || !(expandSlash(input) === null && NEW_THREAD.test(input)))) {
    answerQuestion(open.id, matchChoice(open.choices, input))
    return Promise.resolve('')
  }
  if (central.active()) {
    return Promise.reject(new Error(CENTRAL_BUSY_ERROR))
  }
  // A message that starts with a room's @name is that room's: it goes straight to its agent
  // as the user's own words, with no routing call, and is filed in its chat, not this one.
  const allOpen = Object.entries(state.loops).flatMap(([tabId, one]) => one.list.map((loop) => ({ tabId, loop })))
  const to = addressed(
    allOpen.map((one) => one.loop),
    input,
  )
  if (to) {
    if (to.loop.replica) {
      const blocked = readOnly(to.loop.shareId ?? '')
      if (blocked) throw new Error(blocked)
    }
    const ownerTab = allOpen.find((one) => one.loop.id === to.loop.id)?.tabId ?? workspaceId
    handOver(ownerTab, to.loop.id, { typed: to.message, composerEffort })
    const reply = `Sent to ${loopName(to.loop.id)}.`
    fileDirectExchange(CENTRAL_CHAT, input, reply)
    return Promise.resolve(reply)
  }
  const directive = parsePromptRouting(input, {
    composerEffort,
    hasSkill: (name) => expandSlash(`/${name}`) !== null,
  })
  const routing: WorkRouting | undefined = directive.explicit
    ? {
        ...(directive.modelClass ? { modelClass: directive.modelClass } : {}),
        ...(directive.effort ? { effort: directive.effort } : {}),
      }
    : directive.attachmentFloor
      ? { effort: directive.attachmentFloor }
      : undefined
  const effectiveInput = directive.cleanedInput
  if (expandSlash(effectiveInput) === null && NEW_THREAD.test(effectiveInput)) {
    const openQuestion = askedIn(getState().questions)
    if (openQuestion) answerQuestion(openQuestion.id, '')
  }
  return central.run(ask, async (wasStopped) => {
    await waitForThreads()
    if (wasStopped()) return ''
    return userRequest({
      workspaceId,
      chat: CENTRAL_CHAT,
      input: effectiveInput,
      ...(effectiveInput !== input ? { shownInput: input } : {}),
      ...(routing ? { routing } : {}),
      ...(directive.explicit && directive.effort ? { explicitEffort: directive.effort } : {}),
      ask,
      goesOn: centralGoesOn,
      prompt: orchestratorPrompt(workspaceId, []),
      tools,
      state: () => stateNow(workspaceId),
    })
  })
}

/** What a task's run is not offered, and a task's call may not name: a key nobody is there to paste, and tasks that make tasks. */
const EXCLUDED = new Set<string>(TASK_EXCLUDED_TOOLS)

/** What the scheduler hands the orchestrator for a scheduled LLM task run. */
export interface TaskRequest {
  id: string
  instructions: string
  workspaceId: string
  /** Optional single target room (`f3`) whose views this task may edit. */
  targetRoomId?: string
  /** Legacy alias for `targetRoomId`. */
  roomId?: string
  /** Observed room scope across tabs. */
  observe?: TaskObserve
  /** Compact persisted working-memory note from earlier runs (framed as untrusted data). */
  priorNote?: string
  /** A model on the configured provider, or null for whatever the app is set to. */
  model?: string | null
  /** Semantic model class (`fast | main | code`). */
  modelClass?: ModelClass | null
  /** Reasoning effort (`low | medium | high`). */
  effort?: RoutingEffort | null
  /** The scripts the user allowed this task, which the run is told so it can pass one to the letter. */
  commands?: readonly string[]
  /** Set when the user explicitly clicked Run now on the task. */
  manual?: boolean
}

/** What a task's bounded run produced, including usage and persisted metadata. */
export interface TaskAskResult {
  text: string
  /** Always false for unified bounded runs; kept for compatibility with routeTaskOutput. */
  inRoom: boolean
  /** True when skipped cleanly (e.g. target room is currently closed). */
  skipped?: boolean
  citations?: Citation[]
  steps?: string[]
  inputTokens?: number
  outputTokens?: number
  hitLimit?: boolean
  observedRooms?: string[]
  /** Updated working-memory note if the task called `update_task_note`. */
  updatedNote?: string
}

/**
 * Resolves the concrete room ids a task observes right now across all tabs, enforcing shared-room
 * privacy so a task targeting a shared room never reads private rooms.
 */
export function resolveObservedRoomIds(
  task: Pick<TaskRequest, 'observe' | 'targetRoomId' | 'roomId'>,
  sharedTargetOnly = false,
): string[] {
  const target = taskTargetRoomOf(task)
  if (sharedTargetOnly && target) return [target]
  const observe = taskObserveOf(task)
  if (observe.kind === 'none') return []
  if (observe.kind === 'rooms') return observe.roomIds
  const state = getState()
  return Object.values(state.loops)
    .flatMap((one) => one.list.map((loop) => loop.id))
    .sort()
}

/**
 * Unified bounded scheduled LLM task runner:
 * - Every scheduled LLM task executes centrally on a fresh, single-run, bounded thread (never
 *   appending to `CENTRAL_CHAT` or any room's persistent thread).
 * - Hard per-run caps: `TASK_MAX_ROUNDS`, `TASK_WHOLE_MAX`, and `TASK_MAX_RUN_TOKENS` (soft-landing
 *   with a tool-free final answer round).
 * - When `targetRoomId` is set on a locally owned open room, acquires that room's turn lock
 *   (`withRoomTurn`) and offers target-confined `VIEW_TOOLS` alongside cross-room read tools.
 * - Resolves room `modelClass`, `effort`, `model`, `brief`, `systemPrompt`, and `plugins` at run time.
 */
export function runTask(task: TaskRequest): Promise<TaskAskResult> {
  return inBackground(async () => {
    if (jaspersWakeDelayMs() > 0) {
      throw new Error('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.')
    }
    const saidText = expandSlash(task.instructions) ?? task.instructions
    const state = getState()
    const targetRoomId = taskTargetRoomOf(task)
    let targetTabId: string | undefined
    let targetLoop: (typeof state.loops)[string]['list'][number] | undefined
    let isSharedTarget = false
    let canEditTargetViews = false

    if (targetRoomId) {
      targetTabId = findRoomTab(state, targetRoomId)
      const loops = targetTabId ? (state.loops[targetTabId] ?? NO_LOOPS) : NO_LOOPS
      targetLoop = loops.list.find((one) => one.id === targetRoomId)
      if (!targetLoop) {
        if (
          closedLoop(loops, targetRoomId) ||
          archivedRoomIdsSet(state.archivedWorkspaces ?? [], state.archivedRooms ?? []).has(targetRoomId)
        ) {
          return {
            text: '',
            inRoom: false,
            skipped: true,
            citations: [],
            steps: [],
            inputTokens: 0,
            outputTokens: 0,
            hitLimit: false,
            observedRooms: [],
          }
        }
        throw new Error(`Unknown room ${loopName(targetRoomId)}.`)
      }
      const ws = state.workspaces.find((w) => w.id === targetTabId)
      isSharedTarget = roomSharing(state.collab, ws, targetLoop) !== null
      // Teammate replicas are strictly watch-only: never offer local view mutation tools.
      canEditTargetViews = !targetLoop.replica
    }

    const observedRooms = resolveObservedRoomIds(task, isSharedTarget)
    const ownerTabId = targetTabId ?? task.workspaceId
    const config = configured({
      model: task.model ?? targetLoop?.model ?? null,
      modelClass: task.modelClass ?? targetLoop?.modelClass ?? 'fast',
      effort: task.effort ?? targetLoop?.effort ?? 'low',
      surface: 'task',
    })

    const promptOptions = {
      taskId: task.id,
      workspaceId: task.workspaceId,
      observedRoomIds: observedRooms,
      ...(canEditTargetViews && targetRoomId ? { targetRoomId, targetTabId: ownerTabId } : {}),
      ...(task.priorNote ? { priorNote: task.priorNote } : {}),
      commands: getState().proMode.enabled ? (task.commands ?? []) : [],
    }

    const executeRun = async (): Promise<TaskAskResult> => {
      const history: Turn[] = [{ role: 'user', text: saidText, context: taskStateNow(promptOptions) }]
      const entry = begin(task.manual ? 'user' : 'task', ownerTabId, `task ${task.id}`, task.instructions)
      let updatedNote: string | undefined
      let summary = {
        input: 0,
        output: 0,
        rounds: 0,
        hitLimit: false,
        citations: [] as Citation[],
        steps: [] as string[],
      }
      const context: ToolContext = {
        runId: entry.runId,
        workspaceId: ownerTabId,
        ...(canEditTargetViews && targetRoomId ? { loop: targetRoomId } : {}),
        conversationId: `task ${task.id} ${entry.runId}`,
        task: task.id,
        ...(task.manual ? { manualTask: true } : {}),
        asked: saidText,
        signal: entry.controller.signal,
        ...threadReads(history),
        userSaid: () => false,
      }
      const text = await ended(
        entry,
        withoutSecretPrompts(() =>
          agentLoop({
            run: entry,
            label: `task ${task.id} `,
            config,
            history,
            context,
            prompt: taskPrompt(promptOptions),
            tools: () =>
              taskTools(context, {
                targetRoomId: canEditTargetViews ? targetRoomId : undefined,
                onNote: (note) => {
                  updatedNote = note
                },
              }),
            rounds: TASK_MAX_ROUNDS,
            wholeMax: TASK_WHOLE_MAX,
            maxRunTokens: TASK_MAX_RUN_TOKENS,
            onUsage: (u) => {
              summary = u
            },
            quiet: false,
          }),
        ),
      )
      return {
        text,
        inRoom: false,
        citations: summary.citations,
        steps: summary.steps,
        inputTokens: summary.input,
        outputTokens: summary.output,
        hitLimit: summary.hitLimit,
        observedRooms,
        ...(updatedNote !== undefined ? { updatedNote } : {}),
      }
    }

    if (canEditTargetViews && targetRoomId) {
      return withRoomTurn(ownerTabId, targetRoomId, executeRun, {
        text: '',
        inRoom: false,
        skipped: true,
        citations: [],
        steps: [],
        inputTokens: 0,
        outputTokens: 0,
        hitLimit: false,
        observedRooms,
      })
    }
    return executeRun()
  })
}

/**
 * A task's one tool call, made the way the orchestrator would make it, on the task's workspace, with
 * no model in between and no run of the agent loop. Like a task's request it cannot open the key field.
 * Resolves with the tool's answer.
 */
export function runTaskCall(call: TaskCall, workspaceId: string): Promise<string> {
  return withoutSecretPrompts(async () => {
    if (jaspersWakeDelayMs() > 0) {
      throw new Error('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.')
    }
    if (EXCLUDED.has(call.tool)) throw new Error(`A task cannot call ${call.tool}.`)
    const tool = findTool(call.tool)
    if (!tool) throw new Error(`Unknown tool ${call.tool}.`)
    const asleep = closedTarget(call, workspaceId)
    if (asleep) return asleep
    // A task's call is its own, every time: nothing a run was allowed carries into the next.
    const id = `task call ${call.tool} ${Date.now()}`
    return tool.run(call.input, { runId: id, workspaceId, conversationId: id, unread: true, ...threadReads([]) })
  })
}

/**
 * What a scheduled refresh says when the tile it refreshes is in a loop the user closed: nothing to
 * do until the loop is reopened, which brings the tile back under its id. Not a failure, so it puts
 * up no notice every run; null for any other call, which runs as it is.
 */
function closedTarget(call: TaskCall, workspaceId: string): string | null {
  const state = getState()
  return closedCallMessage(call, workspaceId, state.grids, state.loops)
}

/**
 * Something said unasked, into a workspace's thread: a note saying what it is, in the user's place,
 * then the words as the assistant's own turn. It is an exchange like one the user asked for, so it
 * goes in the chat's log, the chat shows it where it was said, and the next request there knows it.
 * It lands in one step, whatever is running: a run works on its own copy of the thread, so nothing is
 * written under one. Resolves false when there is no conversation to put it in.
 */
export async function said(workspaceId: string, note: string, text: string): Promise<boolean> {
  await waitForThreads()
  const config = modelFor(CENTRAL_CHAT)
  if (!config) return false
  const history = threadFor(CENTRAL_CHAT, config)
  // What this workspace's sources brought is here for the words to cite.
  const citations = citedBy(text, history, workspaceId)
  centralGoesOn(history)
  history.push(
    { role: 'user', text: note },
    { role: 'assistant', text, toolCalls: [], raw: null, ...(citations.length > 0 ? { citations } : {}) },
  )
  keep(CENTRAL_CHAT, config, history)
  await file(CENTRAL_CHAT, history)
  return true
}

/**
 * Logs a scheduled task's reply strictly into its target room's visible exchange log (never into
 * `CENTRAL_CHAT` and never into the room's model thread).
 */
export function taskSaid(
  _workspaceId: string,
  task: string,
  text: string,
  roomId?: string | null,
  citations?: Citation[],
): Promise<boolean> {
  if (!roomId) return Promise.resolve(false)
  return roomLogTaskReply(roomId, task, taskNote(task), text, citations)
}

/** A tile's element id, which a message for a tile names it by. */
const ELEMENT_ID = /^e[1-9]\d*$/

export function roomCompletionNote(loopId: string): string {
  return `[Completed in ${loopName(loopId)}]`
}

export function registerAgentIpc(): void {
  setRoomDoneHook((workspaceId, loopId, reply) => {
    const summary = reply.trim().replace(/\s+/g, ' ').slice(0, 280)
    if (summary) void said(workspaceId, roomCompletionNote(loopId), summary)
  })
  // An argument left out arrives as undefined or as null, depending on what came after it.
  ipcMain.handle('agent:run', (_event, input: unknown, ask: unknown, on: unknown, effort: unknown) => {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Nothing to send.')
    if (ask != null && (typeof ask !== 'string' || !ASK_ID.test(ask)))
      throw new Error('agent:run names a request with a short id.')
    if (on != null && (typeof on !== 'string' || (!ELEMENT_ID.test(on) && !LOOP_ID.test(on))))
      throw new Error('agent:run names the tile or room a message is for by its id.')
    const composerEffort = isRoutingEffort(effort) ? effort : null
    return on == null
      ? run(input.trim(), ask ?? undefined, composerEffort)
      : runLoop(input.trim(), on, ask ?? undefined, composerEffort)
  })
  ipcMain.handle('agent:stop', (_event, runId: unknown, ask: unknown) => {
    const id = typeof runId === 'string' && runId ? runId : undefined
    // Named by the name its window gave it: one still waiting its turn is called off, one that has
    // begun is stopped, and no other run is touched, whatever else is working.
    if (typeof ask === 'string' && ASK_ID.test(ask)) {
      const marked = central.markStopped(ask)
      return callOff(ask) || stopAsked(ask) || (id !== undefined && stop(id)) || marked
    }
    const stopped = stop(id)
    return stopped || (id === undefined && central.markStopped())
  })
  ipcMain.handle('agent:parse-file', (_event, name: unknown, bytes: unknown) =>
    parseAttachment(name, bytes, { recordRun }),
  )
  ipcMain.handle('agent:clear', () => {
    if (central.active()) throw new Error(CENTRAL_BUSY_ERROR)
    const open = askedIn(getState().questions)
    if (open) answerQuestion(open.id, '')
    update((state) => (state.welcome === null ? state : { ...state, workspaceOnboarded: true, welcome: null }))
    clearChat(CENTRAL_CHAT)
  })
  ipcMain.handle('agent:sessions', () => terminalSessions())
  ipcMain.handle('agent:log-exchange', (_event, question: unknown, answer: unknown, loop: unknown) => {
    if (typeof question !== 'string' || typeof answer !== 'string') return
    if (loop != null && typeof loop === 'string' && LOOP_ID.test(loop)) {
      const state = getState()
      const ownerTab =
        Object.entries(state.loops).find(([, one]) => one.list.some((l) => l.id === loop))?.[0] ??
        state.currentWorkspaceId
      fileDirectExchange(`${ownerTab}/${loop}`, question, answer)
      return
    }
    fileDirectExchange(CENTRAL_CHAT, question, answer)
  })
  // A window that opened partway through a run, or reloaded, asks what is in flight.
  ipcMain.handle('agent:running', () => running())
  ipcMain.handle('agent:history', (_event, limit: unknown, before: unknown, loop: unknown) => {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > EXCHANGES_MAX)
      throw new Error(`agent:history takes a count from 1 to ${EXCHANGES_MAX}.`)
    if (before != null && (typeof before !== 'number' || !Number.isInteger(before) || before < 1))
      throw new Error('agent:history reads before an exchange by its id.')
    if (loop != null && (typeof loop !== 'string' || !LOOP_ID.test(loop)))
      throw new Error('agent:history names a piece of work by its id.')
    // A room's chat when one is named; else the single Central flow across all tabs.
    return loop == null
      ? exchanges(CENTRAL_CHAT, limit, before ?? undefined)
      : loopHistory(loop, limit, before ?? undefined)
  })
}
