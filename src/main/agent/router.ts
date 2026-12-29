import { isModelClass, isRoutingEffort } from '../../shared/agent/model'
import { handedBy } from '../../shared/agent/typed'
import { shareMemberDetail, shareMemberName, shareTargets } from '../../shared/collab/collab'
import { layoutOf } from '../../shared/grid/grid'
import { MAIN_WINDOW } from '../../shared/grid/windows'
import {
  asksForLoop,
  handoffSummary,
  handoffWritten,
  loopName,
  named,
  NO,
  notStarted,
  parseRoomCreationMode,
  preparedSummary,
  prepareRoomUpdate,
  resolveNewRoomPlacement,
  resolveSetupViews,
  setupPluginsInput,
  START,
  startInstructions,
  startQuestion,
  type Loop,
} from '../../shared/loops/loops'
import { checkModel } from '../../shared/tasks/tasks'
import {
  askUserFor,
  asWindow,
  closeLoop,
  createLoop,
  deleteLoop,
  detachTab,
  placeChecked,
  reopenLoop,
  roomForLoop,
  settlePanel,
  updateLoop,
} from '../actions'
import {
  acceptTeammateInvite,
  declineTeammateInvite,
  inviteTeammate,
  leaveShare,
  readOnly,
  removeTeammate,
  shareRoom,
  shareTab,
  stopSharing,
} from '../collab/collab'
import { getGrid, gridSizeOf } from '../grid/grid'
import { defaultRoomSize, windowScreenDimensions } from '../grid/windows'
import { findRoomTab } from '../loops/loops'
import { getView } from '../plugins/registry'
import { getState, toPublic } from '../state'
import { handOver, sendToLoop } from './loop'
import { setUpLoop } from './setup'
import { createCollabTools } from './tools/collab-tools'
import { findAnyRoom, findLoop } from './tools/loops'
import { asAnchor, asRect, asSize, placementProperties } from './tools/grid'
import { optional, WINDOW } from './tools/input'
import type { Tool, ToolContext } from './tools/types'
import { answeredIn, noteAnswered } from './utils/questions'
import { askedBy } from './utils/runs'

// The orchestrator's tools that hold rooms and collaboration: a room is started, handed a request,
// closed, reopened, permanently deleted, or shared; teammates and tabs are invited or shared.

const collabTools = createCollabTools({
  getState: () => toPublic(getState()),
  findRoomTab: (loopId) => findRoomTab(getState(), loopId),
  askUserFor: (text, choices, signal, runId) => askUserFor(text, choices, signal, undefined, askedBy(runId)),
  inviteTeammate,
  acceptTeammateInvite,
  declineTeammateInvite,
  removeTeammate,
  shareRoom,
  shareTab,
  stopSharing,
  leaveShare,
})

export function routerTools(context: ToolContext): Tool[] {
  return [
    createRoomTool(context),
    updateRoom,
    closeRoomTool,
    reopenRoomTool,
    deleteRoomTool,
    detachTabTool,
    ...collabTools,
  ]
}

const ROOM = { type: 'string', description: 'Its name, like room_3.' } as const
const MESSAGE = {
  type: 'string',
  description:
    "The refined, self-contained instructions you write for this room's agent under the user's request (unpacking any context from other rooms or panels since room agents are isolated, and clarifying rough or terse prompts). It is shown to the user as the instructions passed to the room.",
} as const

function asRoomArg(input: Record<string, unknown>): string {
  return asWords(input.room ?? input.loop, 'room')
}

/**
 * Hands the request to a room. The user's run does not wait: the tool answers with a line
 * saying it went, and the room answers for itself in its tile. A task's run waits for the work and
 * answers with what the work said, so one run of a task is over only when its work is, and what the
 * task says in the chat is what its work found, or nothing when the work had nothing to say.
 */
async function hand(context: ToolContext, loop: Loop, written: string | undefined, went: string): Promise<string> {
  const tabId = findRoomTab(getState(), loop.id) ?? context.workspaceId
  const handed = handedBy(context.asked, context.task, written, context.manualTask)
  if (context.task !== undefined) {
    context.handedToRoom?.()
    return sendToLoop(tabId, loop.id, handed)
  }
  handOver(tabId, loop.id, handed)
  return went
}

const updateRoom: Tool = {
  name: 'update_room',
  handoff: true,
  description:
    "Hands the request to a room that already exists (including a shared room owned by a teammate, injecting the prompt into its owner's room agent over collaboration) when the work in its tile needs to change, run something new, or have its instructions corrected: more data to fetch, a new question to post to a research room, a change to what one of its views shows, a view to place or close, or a follow-up for its agent to run. Always refine and expand rough, terse, or cross-room prompts into explicit, self-contained instructions in message (and optionally update brief, systemPrompt, or desc on a room of this terminal's own when its standing instructions change), unpacking any context from other rooms or panels first. Its agent takes it up in its own tile, at once when it is free and with what it is doing now when it is at work, on the user's request as they typed it, with your refined instructions shown to the user and passed under it. Do not use this to summarize, explain, compare, or answer a question about what a room or its views already show or have found: read the room with read_room and its view text with get (panels/<id>/text) or query, and answer the user yourself. Never start a second room for what one is already doing.",
  parameters: {
    type: 'object',
    properties: {
      room: ROOM,
      loop: ROOM,
      message: MESSAGE,
      desc: { type: 'string', description: 'Optional updated one-line description for the room.' },
      brief: { type: 'string', description: "Optional updated standing brief for the room's agent." },
      systemPrompt: {
        type: 'string',
        description: "Optional updated system prompt instructions for the room's agent.",
      },
      modelClass: {
        type: 'string',
        enum: ['fast', 'main'],
        description:
          'Optional updated model class for the room (promote fast -> main when a chart/quote room expands into multi-step analysis or research). Sticky within an active sitting.',
      },
      effort: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description: 'Optional updated reasoning effort (low, medium, or high) when promoting or re-scoping a room.',
      },
    },
  },
  async run(input, context) {
    const wanted = asRoomArg(input)
    const state = toPublic(getState())
    // A task's run that reaches a room the user closed leaves it be and says nothing of it: the
    // task's work there picks up once the room is reopened.
    const open = named(Object.values(state.loops).flat(), wanted)
    if (context.task !== undefined && !open && named(Object.values(state.closedLoops).flat(), wanted)) {
      context.handedToRoom?.()
      return ''
    }
    const loop = findLoop(state, context.workspaceId, wanted)
    const desc = optional(input.desc, (value) => asWords(value, 'desc'))
    const brief = optional(input.brief, (value) => (typeof value === 'string' ? value.trim() : ''))
    const systemPrompt = optional(input.systemPrompt, (value) => (typeof value === 'string' ? value.trim() : ''))
    const message = optional(input.message, (value) => asWords(value, 'message'))
    const modelClass = isModelClass(input.modelClass) ? input.modelClass : undefined
    const effort = isRoutingEffort(input.effort) ? input.effort : undefined
    const { patch, written } = prepareRoomUpdate(
      loop,
      { message, desc, brief, systemPrompt, modelClass, effort },
      readOnly,
    )
    if (patch) updateLoop(context.workspaceId, loop.id, patch)
    return hand(context, loop, written, handoffSummary('Sent to', loop.id, written))
  },
}

const closeRoomTool: Tool = {
  name: 'close_room',
  description:
    'Closes a room: its tile goes with every view in it, and what it is doing stops. It is saved in memory, conversation and views: the user brings it back from Rooms, and reopen_room brings it back as it was. When the user asks for a room to be closed, put away, or taken off the grid. When replacing a misrouted or broken room whose request belongs on the grid, pair close_room with create_room in the same turn so a working live room takes its place immediately rather than answering only in Central text.',
  parameters: { type: 'object', properties: { room: ROOM, loop: ROOM } },
  async run(input, { workspaceId }) {
    const loop = findLoop(toPublic(getState()), workspaceId, asRoomArg(input))
    closeLoop(workspaceId, loop.id)
    return `Closed ${loopName(loop.id)}. Rooms can bring it back.`
  },
}

const reopenRoomTool: Tool = {
  name: 'reopen_room',
  description:
    'Reopens a room that was closed and saved in memory (or moves an open room from another tab onto the current tab): its tile comes back with its views on the current tab, where it was when there is room, and its agent goes on with its conversation. When the user asks for a closed room back or to bring a room from another tab onto this tab.',
  parameters: { type: 'object', properties: { room: ROOM, loop: ROOM, window: WINDOW } },
  async run(input, context) {
    const { workspaceId } = context
    const wanted = asRoomArg(input)
    const state = toPublic(getState())
    const orderedClosed = [
      ...(state.closedLoops[workspaceId] ?? []),
      ...Object.entries(state.closedLoops)
        .filter(([tabId]) => tabId !== workspaceId)
        .flatMap(([, list]) => list),
    ]
    const otherOpen = Object.entries(state.loops)
      .filter(([tabId]) => tabId !== workspaceId)
      .flatMap(([, list]) => list)
    const candidates = [...orderedClosed, ...otherOpen]
    const loop = named(candidates, wanted)
    if (!loop) {
      const have = candidates.map((one) => loopName(one.id)).join(', ') || 'none'
      throw new Error(`No closed room named ${JSON.stringify(wanted)}. Closed: ${have}.`)
    }
    const frame = reopenLoop(workspaceId, loop.id, input.window === undefined ? undefined : asWindow(input.window))
    await settlePanel(workspaceId, frame.id, context.signal)
    return `Reopened ${loopName(loop.id)} in tile ${frame.id}.`
  },
}

export const CONFIRM_DELETE = 'Delete permanently'
export const KEEP_ROOM = 'Keep'

const deleteRoomTool: Tool = {
  name: 'delete_room',
  description:
    'Permanently deletes a room, open or closed: its tile with every view in it, its conversation, and whatever it is doing now; it is gone from memory too. Only when the user explicitly asked for permanent deletion of that room; closing is close_room. Asks the user to confirm before deleting.',
  parameters: { type: 'object', properties: { room: ROOM, loop: ROOM } },
  async run(input, ran) {
    if (ran.task !== undefined) throw new Error('A scheduled task cannot permanently delete a room.')
    const state = toPublic(getState())
    const wanted = asRoomArg(input)
    const { loop, workspaceId: ownerTabId } = findAnyRoom(state, ran.workspaceId, wanted)
    const asked = await askUserFor(
      `Permanently delete ${loopName(loop.id)} (${loop.desc}) and its conversation?`,
      [CONFIRM_DELETE, KEEP_ROOM],
      ran.signal,
      undefined,
      askedBy(ran.runId),
    )
    if (asked.answer !== CONFIRM_DELETE) {
      throw new Error(`The user did not confirm permanent deletion of ${loopName(loop.id)}, so nothing was deleted.`)
    }
    deleteLoop(ownerTabId, loop.id)
    return `Deleted ${loopName(loop.id)}.`
  },
}

const detachTabTool: Tool = {
  name: 'detach_tab',
  description:
    'Detaches a tab from the main terminal into a second window titled "Terminal (copy)" starting on that tab. Pass the tab name or id, or leave it out to detach the active tab.',
  parameters: {
    type: 'object',
    properties: {
      tab: { type: 'string', description: 'The tab name or id to detach. Defaults to the active tab.' },
    },
  },
  async run(input, { workspaceId }) {
    const state = getState()
    const raw = optional(input.tab, (v) => (typeof v === 'string' ? v.trim() : ''))
    const target = raw
      ? state.workspaces.find((w) => w.id === raw || w.name.toLowerCase() === raw.toLowerCase())
      : state.workspaces.find((w) => w.id === workspaceId)
    if (!target) {
      throw new Error(`No tab named ${JSON.stringify(raw)}. Tabs: ${state.workspaces.map((w) => w.name).join(', ')}.`)
    }
    detachTab(target.id)
    return `Detached ${target.name} into Terminal (copy).`
  },
}

function createRoomTool(context: ToolContext): Tool {
  return {
    name: 'create_room',
    handoff: true,
    description:
      'Proposes and sets up a new room with a tile and an isolated agent of its own. Clearly separate two cases with mode: (1) mode "setup" — when the user only asks to spin up, open, set up, or prep a room environment (such as a deep research room, screener room, or blank workspace) without giving a specific research question or task to execute yet, or says they will follow up with the task separately: creates the room and places its idle initial view(s) (e.g. agents/agents in its Ready state) with optional background context in systemPrompt, without inventing a task prompt or starting agent/research work; (2) mode "run" (default) — when the user gives a specific task, question, analysis, screen, or workflow to execute now (extensive, multi-step, repeatable, or lasting work taking > 3-6 seconds, or anything needing views on the grid): give it desc and a refined, self-contained brief/systemPrompt unpacking any cross-room context first. The user is asked whether to start or set it up when they did not explicitly ask for a new room, and nothing is made unless they confirm: do not ask that yourself. A round in which you only started, prepared, or sent work ends your part: the user is told what these calls answered, and you write nothing more.',
    parameters: {
      type: 'object',
      properties: {
        desc: { type: 'string', description: 'One line saying what the room is for.' },
        mode: {
          type: 'string',
          enum: ['run', 'setup'],
          description:
            'Use "setup" when the user only asked to spin up, open, or prepare a room environment and will follow up with the task separately — creates the room and places its idle initial view(s) without inventing a prompt or kicking off research/agent work. Use "run" (default) when the user gave a specific task, research question, or action to execute now.',
        },
        brief: {
          type: 'string',
          description:
            'Required when mode is "run"; omit or leave empty when mode is "setup" (never invent a research prompt or task in setup mode). In "run" mode, what its agent is to do, in words written for it. It says what it found in its own conversation, so ask it only for the views the user asked for (or no views when the work is a web-based private-startup or non-SEC profile, shell, file-download, or scraping task into ~/Jaspers/shell) — placing and driving a plugin\'s own view from the start (such as screener-mcp/screener for fundamental or SEC-filing stock screens, including ranked or top-N subsets — never for live intraday gainers/losers/movers, which belong in a live market-data view such as yfinance/markets — never a generic core/table in its place; core/team-chat for direct human-to-human teammate chat rooms; and agents/agents, agents/chat, or research/room only for SEC-reporting public companies and SEC filings, never for human team chats, private startups, or general web searches, which use search_web and fetch_page), never unrequested chart views alongside a watchlist or table (where indicators belong as numeric columns), never one chart per symbol unless the user asked for separate charts, and never a note or a written summary on the grid.',
        },
        systemPrompt: {
          type: 'string',
          description:
            'Custom system prompt instructions for the room agent (role, methodology, constraints, or background reference context carried over from another room in setup mode without triggering execution). Populates the room agent system prompt.',
        },
        model: {
          type: 'string',
          description:
            'Optional BYOK model identifier for the room agent on the configured provider. Leave out under Jaspers One (use modelClass and effort instead).',
        },
        modelClass: {
          type: 'string',
          enum: ['fast', 'main'],
          description:
            'Model class for the room agent: fast for single-view chart, quote, yield-curve, browser, or team-chat rooms; main for multi-view dashboards, stock screens, multi-source comparisons, web profiles, shell workflows, and deep SEC research.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description:
            'Reasoning effort for the room agent: low for fast single-view rooms, medium for standard multi-step screens/profiles/workflows, high for deep SEC filing forensics and multi-filing synthesis.',
        },
        plugins: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of installed plugin ids to equip the room with. Pass [] for web-based startup/non-SEC research, scraping, or shell tasks that use built-in search_web, fetch_page, or run_shell rather than an installed plugin.',
        },
        views: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of installed view ids (such as ["agents/agents"], ["screener-mcp/screener"], or ["core/browser"]) to place idle inside the room when mode is "setup". When omitted in setup mode, any equipped plugin with a single placeable view is placed automatically in its idle/ready state. Pass [] in setup mode for a blank room with no view.',
        },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of skill ids to equip the room with.',
        },
        teammates: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional: who to share the new room with, named as for share_room.',
        },
        message: MESSAGE,
        // Defaults to top-left quarter on screens 15 inches and larger, and left half on screens under 15 inches.
        ...placementProperties(gridSizeOf(context.workspaceId), defaultRoomSize(MAIN_WINDOW)),
        window: WINDOW,
      },
      required: ['desc'],
    },
    async run(input, ran) {
      const { workspaceId } = ran
      const desc = asWords(input.desc, 'desc')
      const mode = parseRoomCreationMode(input.mode)
      const brief = typeof input.brief === 'string' ? input.brief.trim() : ''
      const systemPrompt = typeof input.systemPrompt === 'string' ? input.systemPrompt.trim() : undefined
      const message = optional(input.message, (value) => asWords(value, 'message'))
      if (mode === 'run' && !brief && !message) {
        throw new Error(
          'brief must say something when mode is "run" (or pass mode: "setup" to prepare a ready room without running a task).',
        )
      }
      const model = checkModel(typeof input.model === 'string' ? input.model : null)
      const modelClass = isModelClass(input.modelClass) ? input.modelClass : undefined
      const effort = isRoutingEffort(input.effort) ? input.effort : undefined
      const window = asWindow(input.window)
      const grid = getGrid(workspaceId, window)
      const emptyGrid = layoutOf(grid).elements.every((e) => e.loop === undefined)
      const placement = resolveNewRoomPlacement(
        {
          size: optional(input.size, asSize),
          anchor: optional(input.anchor, asAnchor),
          rect: optional(input.rect, (raw) => asRect(raw, gridSizeOf(workspaceId))),
        },
        windowScreenDimensions(window),
        { emptyGrid, asked: ran.asked },
      )
      // Sandbox pre-flight: validate that the room frame fits on the tab before setting up or asking the user.
      roomForLoop(workspaceId, window, placement)
      const namedTeammates = Array.isArray(input.teammates)
        ? input.teammates.filter((x): x is string => typeof x === 'string')
        : []
      let initialMembers: string[] = []
      let shareDetailLabels: string[] = []
      let shareShortLabels: string[] = []
      if (namedTeammates.length > 0) {
        if (ran.task !== undefined) throw new Error('A scheduled task cannot share a room.')
        // Before the user is asked and anything is made: a room that cannot be shared now is not started as one that is.
        if (!getState().collab.connected) {
          throw new Error(
            'Not connected to Jaspers, so a room cannot be shared right now. Sign in, or check the connection, and try again.',
          )
        }
        const currentTeammates = getState().collab.teammates
        const resolved = shareTargets(namedTeammates, currentTeammates)
        if (resolved.unknown.length > 0) {
          throw new Error(`No teammate is called ${resolved.unknown.join(', ')}. Ask the user for their email address.`)
        }
        initialMembers = resolved.members
        shareDetailLabels = initialMembers.map((m) => shareMemberDetail(m, currentTeammates))
        shareShortLabels = initialMembers.map((m) => shareMemberName(m, currentTeammates))
      }
      const rawViews = Array.isArray(input.views)
        ? input.views.filter((x): x is string => typeof x === 'string')
        : undefined
      const rawPlugins = Array.isArray(input.plugins) ? input.plugins : undefined
      const givenPlugins = setupPluginsInput(rawPlugins, rawViews, mode, toPublic(getState()).views)
      const { plugins, skills } = await setUpLoop(desc, systemPrompt ? `${brief}\n${systemPrompt}` : brief, ran, {
        plugins: givenPlugins,
        skills: Array.isArray(input.skills) ? input.skills : undefined,
      })
      if (ran.task === undefined && (initialMembers.length > 0 || !asksForLoop(ran.asked, answeredIn(ran.runId)))) {
        const asked = await askUserFor(
          startQuestion(desc, plugins, model, shareDetailLabels, { modelClass, effort, mode }),
          [START, NO],
          ran.signal,
          mode === 'setup' ? startInstructions(brief, systemPrompt) : startInstructions(brief, systemPrompt, message),
          askedBy(ran.runId),
        )
        if (asked.answer !== null) noteAnswered(ran.runId, asked.answer)
        const refused = notStarted(asked)
        if (refused !== null) throw new Error(refused)
      }
      const { loop } = createLoop(
        workspaceId,
        window,
        {
          desc,
          brief,
          plugins,
          skills,
          ...(model ? { model } : {}),
          ...(modelClass ? { modelClass } : {}),
          ...(effort ? { effort } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
        },
        placement,
      )
      if (mode === 'setup') {
        const viewsToPlace = resolveSetupViews(rawViews, plugins, toPublic(getState()).views)
        for (const viewId of viewsToPlace) {
          const def = getView(viewId)
          if (!def || !def.state.safeParse({}).success) continue
          const placed = placeChecked(
            workspaceId,
            window,
            { kind: 'view', view: viewId },
            undefined,
            viewsToPlace.length === 1 ? { size: 'full' } : {},
            loop.id,
          )
          await settlePanel(workspaceId, placed.panel.id, ran.signal)
        }
      }
      // The room is made and the user said Start: its work begins whatever its sharing comes to, and
      // a share that failed is said with the room, not instead of it.
      const shared =
        initialMembers.length === 0
          ? undefined
          : await shareRoom(workspaceId, loop.id, initialMembers).then(
              () => `shared with ${shareShortLabels.join(', ')}`,
              (err: unknown) => `not shared: ${(err instanceof Error ? err.message : String(err)).replace(/\.$/, '')}`,
            )
      if (mode === 'setup') return preparedSummary(loop.id, shared)
      const written = handoffWritten({ message, brief, systemPrompt })
      return hand(ran, loop, written, handoffSummary('Started', loop.id, written, shared))
    },
  }
}

/** A line of words a model wrote: there, and not empty. */
function asWords(value: unknown, what: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text) return text
  throw new Error(`${what} must say something.`)
}
