// Loops: a unit of work and the tiles that show it. Every element on a grid is a tile of one, but
// the docked chat, which is the global conversation in a tile. A loop has one frame, on the cells of
// a window: the tile that says what the work is and takes what is typed for it. The views the work
// shows are tiles laid out inside the frame, so a piece of work is one thing on the grid however many
// views it has. A loop is made with its frame, and closing the frame closes it: its record, its
// tiles, and its conversation are kept, and reopening it brings the frame back (`closed.ts`).
//
// Pure: the record, and every rule about names, tiles, and a saved workspace made whole. Main applies
// them where tiles are placed and removed.

import type { Asking } from '../agent/asking.ts'
import {
  formatRoutingLabel,
  isModelClass,
  isRoutingEffort,
  resolveStickyRoomTier,
  type ModelClass,
  type RoutingEffort,
} from '../agent/model.ts'
import { typedWords } from '../agent/typed.ts'
import {
  CHAT_VIEW,
  clampZoom,
  EMPTY_GRID,
  extent,
  layoutOf,
  rectProblem,
  resolvePlacement,
  restored,
  setMode,
  ZOOM_DEFAULT,
  type Grid,
  type GridElement,
  type GridSize,
  type Panel,
  type PanelContent,
  type Placement,
} from '../grid/grid.ts'
import { defaultRoomSizeForScreen, type ScreenDimensions } from '../grid/screens.ts'

/** What marks a room as a copy of a teammate's: see `Loop.replica`. */
export interface ReplicaMark {
  room: string
  tiles: Record<string, string>
}

export interface Loop {
  /**
   * f1, f2, … from a counter kept across the terminal, never reused: the key its tiles, its thread,
   * and its log are filed under. Users and models call it by its name, room_1 (`loopName` / `roomName`).
   */
  id: string
  /** Optional custom title set by the user in the UI. When absent, the room is titled Room N. */
  title?: string
  /** One line saying what the work is. */
  desc: string
  /** What its agent was set to do, in words written for it. Empty for a tile nobody asked for in words. */
  brief: string
  /** The plugins its agent is told of. */
  plugins: string[]
  /** The skills named for it, beyond its plugins' own. */
  skills: string[]
  createdAt: number
  /** Timestamp of most recent activity in this room, for chronological sorting. */
  lastActiveAt?: number
  /** Model chosen by Central for this room's agent, or null/undefined for the configured default. */
  model?: string | null
  /** Semantic model class (`fast | main | code`) assigned to this room's agent. */
  modelClass?: ModelClass
  /** Reasoning effort (`low | medium | high`) assigned to this room's agent. */
  effort?: RoutingEffort
  /** Concise digest of the room's most recent completed reply or failure, shown to Central in `workspace_state`. */
  lastResult?: string
  /** Consecutive failed runs on this room (reset on a successful run), used for deterministic escalation and digests. */
  failures?: number
  /** Custom system prompt populated by Central for this room's agent. */
  systemPrompt?: string
  /** Canonical chat key (`<originTabId>/<id>`) so a room moved or reopened across tabs keeps its thread. */
  chat?: string
  /** The share this room is in, when it is shared with teammates (shared/collab/collab.ts). */
  shareId?: string
  /**
   * Set on a copy of a teammate's room: the room itself lives on its owner's terminal, and this one
   * is drawn from what that terminal sends. It holds the owner's id for the room and, for each tile
   * here, the owner's id for that tile, which is what an edit made here is sent under.
   */
  replica?: ReplicaMark
  /** What happened to it since it was made, oldest first, for the room log. Absent until the first. */
  log?: LoopChange[]
}

/** One change in a loop's life, after it was made. */
export interface LoopChange {
  at: number
  change: 'closed' | 'reopened'
}

/**
 * A loop whose frame was closed: its record, and the frame with every tile inside it as they were,
 * so reopening it puts back what was there. Its thread and its log are kept under its id.
 */
export interface ClosedLoop {
  loop: Loop
  /** The window its frame was in. */
  window: number
  /** The frame first, then the tiles inside it. */
  elements: GridElement[]
  panels: Panel[]
}

/** A workspace's loops, and the counter their ids come from. */
export interface Loops {
  seq: number
  list: Loop[]
  /** The closed ones, most recently closed last. Absent when none is. */
  closed?: ClosedLoop[]
}

export const NO_LOOPS: Loops = { seq: 0, list: [] }

export const DESC_MAX = 80
export const ROOM_TITLE_MAX = 160
export const LAST_RESULT_MAX = 240

/** What is known of a tile when its loop is made for it: its view's title and plugin, and what it shows. */
export interface TileSeen {
  title?: string
  plugin?: string | null
  summary?: string | null
}

/** Whether what a panel holds is a loop's tile: everything is, but the docked chat. */
export function isTile(content: PanelContent): boolean {
  return content.kind !== 'view' || content.view !== CHAT_VIEW
}

/** What a room is made from when the orchestrator starts one: what it is for, and what its agent is told. */
export interface LoopSpec {
  desc: string
  brief: string
  plugins: string[]
  skills: string[]
  model?: string | null
  modelClass?: ModelClass
  effort?: RoutingEffort
  systemPrompt?: string
  chat?: string
}

export interface LoopPatch {
  desc?: string
  brief?: string
  systemPrompt?: string | null
  modelClass?: ModelClass
  effort?: RoutingEffort
  lastResult?: string | null
  failures?: number | null
}

/**
 * The refined instructions Central hands to a room's run as `written`: `message` when given, else
 * `brief`, else `systemPrompt`. Keeping this separate from `typed` preserves the user's raw prompt
 * above `HANDED` while showing the refined instructions in the room's conversation and timeline.
 */
export function handoffWritten(spec: {
  message?: string | null
  brief?: string | null
  systemPrompt?: string | null
}): string | undefined {
  for (const raw of [spec.message, spec.brief, spec.systemPrompt]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (trimmed) return trimmed
  }
  return undefined
}

/**
 * Formats the refined room instructions (`brief`, `message`, and `systemPrompt`) shown in `code`
 * when asking the user to confirm starting a room.
 */
export function startInstructions(
  brief?: string | null,
  systemPrompt?: string | null,
  message?: string | null,
): string | undefined {
  const b = typeof brief === 'string' ? brief.trim() : ''
  const m = typeof message === 'string' ? message.trim() : ''
  const s = typeof systemPrompt === 'string' ? systemPrompt.trim() : ''
  const parts: string[] = []
  if (b) parts.push(b)
  if (m && m !== b) parts.push(m)
  if (s && s !== b && s !== m) {
    parts.push(parts.length > 0 ? `System prompt:\n${s}` : s)
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

/**
 * Whether `create_room` immediately runs a task in the new room (`run`, default) or only prepares
 * the room environment and its idle initial view(s) (`setup`) for the user to follow up separately.
 */
export type RoomCreationMode = 'run' | 'setup'

/** Parses `create_room`'s optional `mode` parameter, defaulting to `'run'`. */
export function parseRoomCreationMode(value: unknown): RoomCreationMode {
  return value === 'setup' ? 'setup' : 'run'
}

/** Minimal installed view shape needed to resolve idle setup views and their owning plugins. */
export interface InstalledViewRef {
  id: string
  plugin: string | null
}

function singlePluginView(pluginId: string, installed: Record<string, InstalledViewRef>): string | undefined {
  const matches = Object.values(installed).filter((v) => v.plugin === pluginId && notPlaced(v.id) === null)
  return matches.length === 1 ? matches[0]!.id : undefined
}

/**
 * Resolves the idle initial view ids to place directly inside a newly prepared (`mode: 'setup'`)
 * room. Honors an explicit `requested` list (including `[]` for no views), falling back from a
 * stale view id (such as `agents/chat`) to its installed plugin's sole placeable view (such as
 * `agents/agents`), and rejecting non-placeable views (`core/note`, `core/chat`). When `requested`
 * is omitted, places the sole placeable view of each equipped plugin that has exactly one.
 */
export function resolveSetupViews(
  requested: readonly string[] | undefined,
  plugins: readonly string[],
  installed: Record<string, InstalledViewRef>,
): string[] {
  const out: string[] = []
  const add = (id: string): void => {
    if (!out.includes(id)) out.push(id)
  }
  if (requested !== undefined) {
    for (const raw of requested) {
      const id = raw.trim()
      if (!id) continue
      if (id in installed && notPlaced(id) === null) {
        add(id)
        continue
      }
      const plugin = viewPlugin(id)
      if (!plugin) continue
      const fallback = singlePluginView(plugin, installed)
      if (fallback) add(fallback)
    }
    return out
  }
  for (const pluginId of plugins) {
    const only = singlePluginView(pluginId, installed)
    if (only) add(only)
  }
  return out
}

/** Returns the installed plugin ids implied by explicitly requested setup views. */
export function pluginsForViews(
  requested: readonly string[] | undefined,
  installed: Record<string, InstalledViewRef>,
): string[] {
  if (!requested || requested.length === 0) return []
  const resolved = resolveSetupViews(requested, [], installed)
  const out: string[] = []
  for (const viewId of resolved) {
    const plugin = installed[viewId]?.plugin
    if (plugin && !out.includes(plugin)) out.push(plugin)
  }
  return out
}

/**
 * Resolves the `plugins` input handed to `setUpLoop` from Central's explicit `plugins` and `views`
 * arguments. In `setup` mode, requesting only built-in (`core/*`) views with `plugins` omitted
 * resolves directly to `[]` rather than running the fallback plugin-picker LLM.
 */
export function setupPluginsInput(
  rawPlugins: unknown[] | undefined,
  rawViews: readonly string[] | undefined,
  mode: RoomCreationMode,
  installed: Record<string, InstalledViewRef>,
): unknown[] | undefined {
  const inferred = pluginsForViews(rawViews, installed)
  if (rawPlugins !== undefined) return [...rawPlugins, ...inferred]
  if (inferred.length > 0) return inferred
  if (mode === 'setup' && rawViews !== undefined && rawViews.length > 0) {
    const resolved = resolveSetupViews(rawViews, [], installed)
    if (resolved.length > 0) return []
  }
  return undefined
}

/**
 * Formats the tool return string for `create_room` (`Started`) and `update_room` (`Sent to`),
 * including the refined instructions passed on to the room when present.
 */
export function handoffSummary(
  prefix: 'Started' | 'Sent to',
  loopId: string,
  instructions?: string | null,
  aside?: string,
): string {
  const trimmed = typeof instructions === 'string' ? instructions.trim() : ''
  const room = aside ? `${loopName(loopId)} (${aside})` : loopName(loopId)
  return trimmed ? `${prefix} ${room}:\n${trimmed}` : `${prefix} ${room}.`
}

/** Formats the tool return string for a room created in `mode: 'setup'` (idle environment, no task started). */
export function preparedSummary(loopId: string, aside?: string): string {
  const room = aside ? `${loopName(loopId)} (${aside})` : loopName(loopId)
  return `Prepared ${room} — ready for your instructions.`
}

/**
 * Resolves what `update_room` changes locally (`patch`) and what instructions (`written`) it
 * hands to the room's agent. On a replica of a teammate's shared room, standing record fields
 * (`desc`, `brief`, `systemPrompt`) belong to the owner's terminal and are never patched locally;
 * instead, `handoffWritten` extracts the prompt to inject over collaboration, failing up front
 * when the share is currently read-only (owner offline or disconnected).
 */
export function prepareRoomUpdate(
  loop: Partial<Pick<Loop, 'replica' | 'shareId' | 'modelClass' | 'effort' | 'lastActiveAt' | 'createdAt'>>,
  spec: {
    message?: string
    desc?: string
    brief?: string
    systemPrompt?: string
    modelClass?: ModelClass
    effort?: RoutingEffort
    now?: number
    explicit?: boolean
  },
  readOnlyReason?: (shareId: string) => string | null,
): { patch: LoopPatch | null; written: string | undefined } {
  const written = handoffWritten({ message: spec.message, brief: spec.brief, systemPrompt: spec.systemPrompt })
  if (loop.replica) {
    if (readOnlyReason) {
      const blocked = readOnlyReason(loop.shareId ?? '')
      if (blocked) throw new Error(blocked)
    }
    return { patch: null, written }
  }
  const tier =
    spec.modelClass !== undefined || spec.effort !== undefined
      ? resolveStickyRoomTier(
          {
            modelClass: loop.modelClass,
            effort: loop.effort,
            lastActiveAt: loop.lastActiveAt,
            createdAt: loop.createdAt ?? 0,
          },
          { modelClass: spec.modelClass, effort: spec.effort },
          { now: spec.now ?? Date.now(), explicit: spec.explicit },
        )
      : null
  const hasPatch =
    spec.desc !== undefined || spec.brief !== undefined || spec.systemPrompt !== undefined || Boolean(tier?.changed)
  return {
    patch: hasPatch
      ? {
          ...(spec.desc !== undefined ? { desc: spec.desc } : {}),
          ...(spec.brief !== undefined ? { brief: spec.brief } : {}),
          ...(spec.systemPrompt !== undefined ? { systemPrompt: spec.systemPrompt } : {}),
          ...(tier?.changed ? { modelClass: tier.modelClass, effort: tier.effort } : {}),
        }
      : null,
    written,
  }
}

/**
 * Builds the follow-up message sent to a room's agent when the user edits and applies the room's
 * instructions (`brief` and `systemPrompt`) in the UI.
 */
export function editedInstructionsPrompt(brief: string, systemPrompt?: string | null): string | null {
  const b = brief.trim()
  const s = typeof systemPrompt === 'string' ? systemPrompt.trim() : ''
  if (!b && !s) return null
  if (b && s && b !== s) return `Updated room instructions:\n${b}\n\nSystem prompt:\n${s}`
  if (b) return `Updated room instructions:\n${b}`
  return `Updated room system prompt:\n${s}`
}

function patchLoopRecord(loop: Loop, patch: LoopPatch, now?: number): Loop {
  const nextDesc = patch.desc !== undefined && patch.desc.trim() ? patch.desc.trim().slice(0, DESC_MAX) : loop.desc
  const nextBrief = patch.brief !== undefined ? patch.brief.trim() : loop.brief
  const nextSystemPrompt =
    patch.systemPrompt !== undefined
      ? typeof patch.systemPrompt === 'string' && patch.systemPrompt.trim()
        ? patch.systemPrompt.trim()
        : undefined
      : loop.systemPrompt
  const nextModelClass =
    patch.modelClass !== undefined && isModelClass(patch.modelClass) ? patch.modelClass : loop.modelClass
  const nextEffort = patch.effort !== undefined && isRoutingEffort(patch.effort) ? patch.effort : loop.effort
  const nextLastResult =
    patch.lastResult !== undefined
      ? typeof patch.lastResult === 'string' && patch.lastResult.trim()
        ? patch.lastResult.trim().replace(/\s+/g, ' ').slice(0, LAST_RESULT_MAX)
        : undefined
      : loop.lastResult
  const nextFailures =
    patch.failures !== undefined
      ? typeof patch.failures === 'number' && patch.failures > 0
        ? Math.floor(patch.failures)
        : undefined
      : loop.failures
  if (
    nextDesc === loop.desc &&
    nextBrief === loop.brief &&
    nextSystemPrompt === loop.systemPrompt &&
    nextModelClass === loop.modelClass &&
    nextEffort === loop.effort &&
    nextLastResult === loop.lastResult &&
    nextFailures === loop.failures
  ) {
    return loop
  }
  const {
    systemPrompt: _prevSystem,
    modelClass: _prevClass,
    effort: _prevEffort,
    lastResult: _prevResult,
    failures: _prevFailures,
    ...rest
  } = loop
  return {
    ...rest,
    desc: nextDesc,
    brief: nextBrief,
    ...(nextSystemPrompt ? { systemPrompt: nextSystemPrompt } : {}),
    ...(nextModelClass ? { modelClass: nextModelClass } : {}),
    ...(nextEffort ? { effort: nextEffort } : {}),
    ...(nextLastResult ? { lastResult: nextLastResult } : {}),
    ...(nextFailures ? { failures: nextFailures } : {}),
    ...(now !== undefined ? { lastActiveAt: now } : {}),
  }
}

/** Updates a room's `desc`, `brief`, and `systemPrompt` on an open or closed room record. */
export function withLoopUpdated(loops: Loops, loopId: string, patch: LoopPatch, now?: number): Loops {
  const openIndex = loops.list.findIndex((one) => one.id === loopId)
  if (openIndex >= 0) {
    const current = loops.list[openIndex]!
    const updated = patchLoopRecord(current, patch, now)
    if (updated === current) return loops
    return {
      ...loops,
      list: loops.list.map((one, idx) => (idx === openIndex ? updated : one)),
    }
  }
  if (!loops.closed) return loops
  const closedIndex = loops.closed.findIndex((one) => one.loop.id === loopId)
  if (closedIndex < 0) return loops
  const currentClosed = loops.closed[closedIndex]!
  const updatedLoop = patchLoopRecord(currentClosed.loop, patch, now)
  if (updatedLoop === currentClosed.loop) return loops
  return {
    ...loops,
    closed: loops.closed.map((one, idx) => (idx === closedIndex ? { ...one, loop: updatedLoop } : one)),
  }
}

/** A tab's rooms with one more, made as the orchestrator asked, under the next id: its desc cut. */
export function withLoopAsked(loops: Loops, spec: LoopSpec, now: number, minSeq = 0): { loops: Loops; loop: Loop } {
  const seq = Math.max(loops.seq, minSeq) + 1
  const loop: Loop = {
    id: `f${seq}`,
    desc: spec.desc.slice(0, DESC_MAX),
    brief: spec.brief,
    plugins: [...spec.plugins],
    skills: [...spec.skills],
    createdAt: now,
    ...(spec.model ? { model: spec.model } : {}),
    ...(spec.modelClass && isModelClass(spec.modelClass) ? { modelClass: spec.modelClass } : {}),
    ...(spec.effort && isRoutingEffort(spec.effort) ? { effort: spec.effort } : {}),
    ...(spec.systemPrompt ? { systemPrompt: spec.systemPrompt } : {}),
    ...(spec.chat ? { chat: spec.chat } : {}),
  }
  return { loops: { ...loops, seq, list: [...loops.list, loop] }, loop }
}

/** The plugin a view came with, by its id: none for a built-in. */
export function viewPlugin(view: string): string | null {
  const [first] = view.split('/')
  return !first || first === 'core' ? null : first
}

/** What an id looks like: f1, f2, … */
export const LOOP_ID = /^f[1-9]\d*$/

/** A loop's number: f3 is 3. */
export function loopNumber(id: string): number {
  return Number(id.slice(1))
}

/**
 * What a room is called, by the user, by the models, and on its tile: room_3 for f3. The number is
 * the one the counter gave it, so a name is never given twice and says nothing of the work.
 */
export function loopName(id: string): string {
  return `room_${loopNumber(id)}`
}

/** What a room is titled in the UI: its custom title when set, or Room 3 for f3. */
export function loopTitle(loop: string | Pick<Loop, 'id' | 'title'>): string {
  if (typeof loop === 'object') {
    const custom = loop.title?.trim()
    if (custom) return custom
    return `Room ${loopNumber(loop.id)}`
  }
  return `Room ${loopNumber(loop)}`
}

/** What a room's header bar shows as its single title: its custom title when set, else Room N · <desc> when desc is non-empty, else Room N. */
export function loopHeaderTitle(loop: string | Pick<Loop, 'id' | 'title' | 'desc'>): string {
  if (typeof loop === 'string') return loopTitle(loop)
  const custom = loop.title?.trim()
  if (custom) return custom
  const base = loopTitle(loop.id)
  const desc = loop.desc.trim()
  return desc ? `${base} · ${desc}` : base
}

/**
 * Splits a raw room header edit into either a default `Room N` prefix with an updated description
 * after it, or a custom title replacing `Room N`.
 */
export function parseLoopHeader(id: string, rawTitle: string): { title: string | undefined; desc?: string } {
  const cleaned = rawTitle.trim().replace(/\s+/g, ' ').slice(0, ROOM_TITLE_MAX).trim()
  if (!cleaned) return { title: undefined }
  const n = loopNumber(id)
  if (new RegExp(`^(?:(?:room|loop)[\\s_#-]*|f)${n}(?:\\s*[·:\\-—]+)?$`, 'i').test(cleaned)) {
    return { title: undefined }
  }
  const prefixed = new RegExp(
    `^(?:(?:room|loop)[\\s_#-]*|f)${n}(?:\\s*[·:\\-—]+\\s*|\\s+|(?=[A-Za-z]))(.+)$`,
    'i',
  ).exec(cleaned)
  if (prefixed) {
    const after = (prefixed[1] ?? '').replace(/^[·:\-—\s]+/, '').trim()
    return after ? { title: undefined, desc: after.slice(0, ROOM_TITLE_MAX) } : { title: undefined, desc: '' }
  }
  return { title: cleaned }
}

/** Normalizes a custom room title, or returns undefined when blank or equal to the room's default Room N / room_N name. */
export function normalizeLoopTitle(id: string, rawTitle: string): string | undefined {
  return parseLoopHeader(id, rawTitle).title
}

/** Sets or clears a room's custom title (and optional description) on an open or closed room record. Returns the same object when unchanged. */
export function withLoopTitle(loops: Loops, loopId: string, rawTitle: string, rawDesc?: string): Loops {
  const parsed = parseLoopHeader(loopId, rawTitle)
  const nextTitle = parsed.title
  const nextDesc =
    rawDesc !== undefined ? rawDesc.trim().replace(/\s+/g, ' ').slice(0, ROOM_TITLE_MAX).trim() : parsed.desc
  const apply = (loop: Loop): Loop => {
    const targetDesc = nextDesc !== undefined ? nextDesc : loop.desc
    if (loop.title === nextTitle && loop.desc === targetDesc) return loop
    const { title: _prev, ...rest } = loop
    return {
      ...rest,
      desc: targetDesc,
      ...(nextTitle ? { title: nextTitle } : {}),
    }
  }
  const openTarget = loops.list.find((one) => one.id === loopId)
  if (openTarget) {
    const updated = apply(openTarget)
    return updated === openTarget
      ? loops
      : { ...loops, list: loops.list.map((one) => (one.id === loopId ? updated : one)) }
  }
  const closedTarget = loops.closed?.find((one) => one.loop.id === loopId)
  if (closedTarget && loops.closed) {
    const updated = apply(closedTarget.loop)
    return updated === closedTarget.loop
      ? loops
      : {
          ...loops,
          closed: loops.closed.map((one) => (one.loop.id === loopId ? { ...one, loop: updated } : one)),
        }
  }
  return loops
}

/** The plugin of the Jaspers deep research agent: its research rooms. */
export const DEEP_RESEARCH_PLUGIN = 'research'

/**
 * Whether a loop shows its conversation under its command line: only a deep research loop does,
 * whose answer is the conversation itself. Any other shows what it found in its views, and says
 * what came of a command in one line.
 */
export function showsChat(loop: Pick<Loop, 'plugins'>): boolean {
  return loop.plugins.includes(DEEP_RESEARCH_PLUGIN)
}

/**
 * A loop's record for a tile nobody asked for one for, under the id given: described by what it shows
 * or else what it is, and told of the plugin its view came with.
 */
function recordFor(id: string, content: PanelContent, seen: TileSeen, now: number): Loop {
  const desc = content.kind === 'view' ? seen.summary || seen.title || content.view : 'No view yet'
  return {
    id,
    desc: desc.slice(0, DESC_MAX),
    brief: '',
    plugins: seen.plugin ? [seen.plugin] : [],
    skills: [],
    createdAt: now,
  }
}

/** A tab's rooms with one more, made for a tile nobody named a room for, under the next id. */
export function withLoopFor(
  loops: Loops,
  content: PanelContent,
  seen: TileSeen,
  now: number,
  minSeq = 0,
): { loops: Loops; loop: Loop } {
  const seq = Math.max(loops.seq, minSeq) + 1
  const loop = recordFor(`f${seq}`, content, seen, now)
  return { loops: { ...loops, seq, list: [...loops.list, loop] }, loop }
}

/** Updates a room's lastActiveAt timestamp when it is run or modified. */
export function withActivity(loops: Loops, loopId: string, at: number): Loops {
  const target = loops.list.find((one) => one.id === loopId)
  if (!target || target.lastActiveAt === at) return loops
  return {
    ...loops,
    list: loops.list.map((one) => (one.id === loopId ? { ...one, lastActiveAt: at } : one)),
  }
}

/** What a loop is doing: read off the runs in flight and what is asked on its tiles, never stored, so a restart cannot leave one working that is not. */
export type LoopStatus = 'working' | 'asking' | 'idle'

/** A loop waiting on the user is asking, though its run is in flight then too; one with a run that is not waiting is working. */
export function statusOf(working: boolean, asking: boolean): LoopStatus {
  return asking ? 'asking' : working ? 'working' : 'idle'
}

function titleSlug(value: string): string {
  return value
    .trim()
    .replace(/[\s_-]+/g, ' ')
    .toLowerCase()
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1).trim()
  }
  return value
}

/**
 * The room a model or a user names: by its name, room_3 (or legacy loop_3), however it is written
 * (@room_3, room 3, Room #3, room3, @loop_3, loop_3), by its id, f3, or by its custom title.
 */
export function named(loops: readonly Loop[], text: string): Loop | undefined {
  const trimmed = text.trim()
  const number = /^@?(?:(?:room|loop)[\s_#-]*|f)([1-9]\d*)$/i.exec(trimmed)?.[1]
  if (number !== undefined) {
    const byNumber = loops.find((one) => one.id === `f${number}`)
    if (byNumber) return byNumber
  }
  const stripped = unquote(trimmed.replace(/^@/, '').trim())
  if (!stripped) return undefined
  const slug = titleSlug(stripped)
  return loops.find((one) => one.title !== undefined && titleSlug(one.title) === slug)
}

/** The open room on a tab (or any tab) that a model names; or the refusal, which says what there is. */
export function findLoop(state: { loops: Record<string, readonly Loop[]> }, workspaceId: string, wanted: string): Loop {
  const ordered = [
    ...(state.loops[workspaceId] ?? []),
    ...Object.entries(state.loops)
      .filter(([tabId]) => tabId !== workspaceId)
      .flatMap(([, list]) => list),
  ]
  const found = named(ordered, wanted)
  if (found) return found
  const allOpen = Object.values(state.loops).flat()
  const have = allOpen.map((one) => loopName(one.id)).join(', ') || 'none'
  throw new Error(`No open room named ${JSON.stringify(wanted)}. Open: ${have}.`)
}

/** Finds a room (open or closed) across all tabs, returning its record and owning tab id. */
export function findAnyRoom(
  state: { loops: Record<string, readonly Loop[]>; closedLoops: Record<string, readonly Loop[]> },
  preferredWorkspaceId: string,
  wanted: string,
): { loop: Loop; workspaceId: string; open: boolean } {
  const candidates: { loop: Loop; workspaceId: string; open: boolean }[] = [
    ...(state.loops[preferredWorkspaceId] ?? []).map((loop) => ({
      loop,
      workspaceId: preferredWorkspaceId,
      open: true,
    })),
    ...Object.entries(state.loops)
      .filter(([tabId]) => tabId !== preferredWorkspaceId)
      .flatMap(([tabId, list]) => list.map((loop) => ({ loop, workspaceId: tabId, open: true }))),
    ...(state.closedLoops[preferredWorkspaceId] ?? []).map((loop) => ({
      loop,
      workspaceId: preferredWorkspaceId,
      open: false,
    })),
    ...Object.entries(state.closedLoops)
      .filter(([tabId]) => tabId !== preferredWorkspaceId)
      .flatMap(([tabId, list]) => list.map((loop) => ({ loop, workspaceId: tabId, open: false }))),
  ]
  const matched = named(
    candidates.map((c) => c.loop),
    wanted,
  )
  const hit = matched ? candidates.find((c) => c.loop.id === matched.id) : undefined
  if (hit) return hit
  const all = [...Object.values(state.loops).flat(), ...Object.values(state.closedLoops).flat()]
  const have = all.map((one) => loopName(one.id)).join(', ') || 'none'
  throw new Error(`No room named ${JSON.stringify(wanted)}. Rooms: ${have}.`)
}

/**
 * The room a typed message is for, and the message without its address: it starts with that room's
 * name or custom title behind an @, @room_3 (or @loop_3 or @Custom Title), and says something after
 * it. Null when the message is for no room by name, which leaves it the orchestrator's.
 */
export function addressed(loops: readonly Loop[], input: string): { loop: Loop; message: string } | null {
  const trimmed = input.trim()
  const match = /^@(?:room|loop)[ _-]?([1-9]\d*)\s+(\S[\s\S]*)$/i.exec(trimmed)
  const byNumber = match ? loops.find((one) => one.id === `f${match[1]}`) : undefined
  if (byNumber) return { loop: byNumber, message: match![2]! }
  if (!trimmed.startsWith('@')) return null
  const quoted = /^@(?:"([^"]+)"|'([^']+)')\s+(\S[\s\S]*)$/.exec(trimmed)
  if (quoted) {
    const target = quoted[1] ?? quoted[2] ?? ''
    const slug = titleSlug(target)
    const found = loops.find((one) => one.title !== undefined && titleSlug(one.title) === slug)
    if (found) return { loop: found, message: quoted[3]! }
  }
  const titled = loops
    .filter((one): one is Loop & { title: string } => Boolean(one.title?.trim()))
    .sort((a, b) => b.title.length - a.title.length)
  for (const one of titled) {
    const parts = one.title
      .trim()
      .split(/[\s_-]+/)
      .filter(Boolean)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    if (parts.length === 0) continue
    const pattern = new RegExp(`^@${parts.join('[\\s_-]+')}\\s+(\\S[\\s\\S]*)$`, 'i')
    const hit = pattern.exec(trimmed)
    if (hit) return { loop: one, message: hit[1]! }
  }
  return null
}

/** A workspace's loops with one more plugin its agent is told of. The same object when it already is, or there is no such loop. */
export function withPlugin(loops: Loops, loopId: string, plugin: string): Loops {
  const loop = loops.list.find((one) => one.id === loopId)
  if (!loop || loop.plugins.includes(plugin)) return loops
  const told = { ...loop, plugins: [...loop.plugins, plugin] }
  return { ...loops, list: loops.list.map((one) => (one === loop ? told : one)) }
}

/** An element's number: e12 is 12. Elements are numbered as they are made, so the lower is the older. */
function numberOf(element: GridElement): number {
  return Number(element.id.slice(1))
}

/** A loop's frame, in whichever window it is: its tile on a window's own cells, which its other tiles are inside. */
export function frameOf(
  grids: Record<number, Grid>,
  loop: string,
): { window: number; element: GridElement } | undefined {
  for (const window of windowsOf(grids)) {
    const element = grids[window]!.elements.find((e) => e.loop === loop && e.parent === undefined)
    if (element) return { window, element }
  }
  return undefined
}

/** A workspace's window numbers, ascending. */
function windowsOf(grids: Record<number, Grid>): number[] {
  return Object.keys(grids)
    .map(Number)
    .sort((a, b) => a - b)
}

/** A loop's tiles across a workspace's windows, oldest first: its frame, and the tiles inside it. */
export function tilesOf(grids: Record<number, Grid>, loop: string): { window: number; element: GridElement }[] {
  return Object.entries(grids)
    .flatMap(([window, grid]) =>
      grid.elements.filter((e) => e.loop === loop).map((element) => ({ window: Number(window), element })),
    )
    .sort((a, b) => numberOf(a.element) - numberOf(b.element))
}

/** The loops without the ones that have no tile left. The same object when every one has. */
export function withoutTileless(loops: Loops, grids: Record<number, Grid>): Loops {
  const tagged = new Set(Object.values(grids).flatMap((grid) => grid.elements.map((e) => e.loop)))
  const list = loops.list.filter((one) => tagged.has(one.id))
  return list.length === loops.list.length ? loops : { ...loops, list }
}

/**
 * What a workspace's file says its loops are, read with care: a record that is not one is left
 * behind, an id is kept once, open or closed, and the counter is never behind the ids it handed out. A file from before loops could be closed has none
 * closed.
 */
export function readLoops(list: unknown, seq: unknown, closed?: unknown): Loops {
  const kept: Loop[] = []
  for (const raw of Array.isArray(list) ? list : []) {
    const one = readRecord(raw, kept)
    if (one) kept.push(one)
  }
  const shut: ClosedLoop[] = []
  for (const raw of Array.isArray(closed) ? closed : []) {
    if (typeof raw !== 'object' || raw === null) continue
    const one = raw as Record<string, unknown>
    const record = readRecord(one.loop ?? one.flurb, [...kept, ...shut.map((had) => had.loop)])
    const elements = Array.isArray(one.elements) ? one.elements.filter(isElement).map(retagged) : []
    const panels = Array.isArray(one.panels) ? one.panels.filter(isPanel) : []
    const window = typeof one.window === 'number' && Number.isInteger(one.window) && one.window >= 1 ? one.window : 1
    // A closed loop is its frame and what was in it: without the frame there is nothing to reopen.
    const frame = elements[0]
    if (!record || !frame || frame.parent !== undefined) continue
    if (!panels.some((p) => p.elementId === frame.id && p.content.kind === 'frame')) continue
    shut.push({ loop: record, window, elements, panels })
  }
  const ids = [...kept, ...shut.map((one) => one.loop)].map((one) => Number(one.id.slice(1)))
  const highest = Math.max(0, ...ids)
  const counted = typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : 0
  if (kept.length === 0 && shut.length === 0 && counted === 0) return NO_LOOPS
  const read: Loops = { seq: Math.max(counted, highest), list: kept }
  return shut.length > 0 ? { ...read, closed: shut } : read
}

/** One record off disk, or null when it is not one or its id is taken. A name a file from before names were numbered holds is left behind. */
function readReplica(raw: unknown): ReplicaMark | null {
  if (typeof raw !== 'object' || raw === null) return null
  const { room, tiles } = raw as { room?: unknown; tiles?: unknown }
  if (typeof room !== 'string' || !LOOP_ID.test(room)) return null
  const kept: Record<string, string> = {}
  for (const [local, owner] of Object.entries(typeof tiles === 'object' && tiles !== null ? tiles : {})) {
    if (typeof owner === 'string') kept[local] = owner
  }
  return { room, tiles: kept }
}

function readRecord(raw: unknown, taken: readonly Loop[]): Loop | null {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []
  if (typeof raw !== 'object' || raw === null) return null
  const one = raw as Record<string, unknown>
  if (typeof one.id !== 'string' || !LOOP_ID.test(one.id) || taken.some((had) => had.id === one.id)) return null
  if (typeof one.desc !== 'string') return null
  const title = typeof one.title === 'string' ? normalizeLoopTitle(one.id, one.title) : undefined
  const log = Array.isArray(one.log) ? one.log.filter(isChange).map(({ at, change }) => ({ at, change })) : []
  return {
    id: one.id,
    ...(title ? { title } : {}),
    desc: one.desc,
    brief: typeof one.brief === 'string' ? one.brief : '',
    plugins: strings(one.plugins),
    skills: strings(one.skills),
    createdAt: typeof one.createdAt === 'number' ? one.createdAt : 0,
    ...(typeof one.lastActiveAt === 'number' ? { lastActiveAt: one.lastActiveAt } : {}),
    ...(typeof one.model === 'string' && one.model.trim() ? { model: one.model.trim() } : {}),
    ...(isModelClass(one.modelClass) ? { modelClass: one.modelClass } : {}),
    ...(isRoutingEffort(one.effort) ? { effort: one.effort } : {}),
    ...(typeof one.lastResult === 'string' && one.lastResult.trim()
      ? { lastResult: one.lastResult.trim().slice(0, LAST_RESULT_MAX) }
      : {}),
    ...(typeof one.failures === 'number' && Number.isInteger(one.failures) && one.failures > 0
      ? { failures: one.failures }
      : {}),
    ...(typeof one.systemPrompt === 'string' && one.systemPrompt.trim()
      ? { systemPrompt: one.systemPrompt.trim() }
      : {}),
    ...(typeof one.chat === 'string' && one.chat.trim() ? { chat: one.chat.trim() } : {}),
    ...(typeof one.shareId === 'string' && one.shareId.trim() ? { shareId: one.shareId.trim() } : {}),
    ...(readReplica(one.replica) ? { replica: readReplica(one.replica)! } : {}),
    ...(log.length > 0 ? { log } : {}),
  }
}

/**
 * An element as a file holds it, with its loop's tag where it is now: a file written before loops had
 * their name tags a tile `flurb`. The same object when there is nothing to move.
 */
export function retagged(element: GridElement): GridElement {
  const { flurb, zoom: rawZoom, ...rest } = element as GridElement & { flurb?: unknown }
  const nextZoom = rawZoom === undefined ? undefined : clampZoom(rawZoom)
  const keptZoom = nextZoom === undefined || nextZoom === ZOOM_DEFAULT ? undefined : nextZoom
  if (flurb === undefined && rawZoom === keptZoom) return element
  const tagged = typeof flurb === 'string' && rest.loop === undefined ? { ...rest, loop: flurb } : rest
  return keptZoom === undefined ? tagged : { ...tagged, zoom: keptZoom }
}

function isChange(value: unknown): value is LoopChange {
  if (typeof value !== 'object' || value === null) return false
  const one = value as Record<string, unknown>
  return typeof one.at === 'number' && (one.change === 'closed' || one.change === 'reopened')
}

function isElement(value: unknown): value is GridElement {
  if (typeof value !== 'object' || value === null) return false
  const one = value as Record<string, unknown>
  const rect = one.rect as Record<string, unknown> | undefined
  return (
    typeof one.id === 'string' &&
    typeof one.panelId === 'string' &&
    typeof rect === 'object' &&
    rect !== null &&
    ['x', 'y', 'w', 'h'].every((k) => typeof rect[k] === 'number')
  )
}

function isPanel(value: unknown): value is Panel {
  if (typeof value !== 'object' || value === null) return false
  const one = value as Record<string, unknown>
  const content = one.content as Record<string, unknown> | undefined
  return (
    typeof one.id === 'string' &&
    typeof one.elementId === 'string' &&
    typeof content === 'object' &&
    content !== null &&
    (content.kind === 'frame' || (content.kind === 'view' && typeof content.view === 'string'))
  )
}

/**
 * A workspace as it was saved, made whole: every tile has a loop, every loop has one frame, and its
 * other tiles are inside it. A file from before loops, one from when a loop's tiles lay loose on the
 * window, and one a view was dropped from all come through here. The same objects come back when
 * nothing had to change.
 */
export function adopt(
  grids: Record<number, Grid>,
  loops: Loops,
  seen: (panel: Panel) => TileSeen,
  now: number,
): { grids: Record<number, Grid>; loops: Loops } {
  const tagged = everyTileTagged(grids, loops, seen, now)
  const whole = everyTileFramed(tagged.grids)
  const kept = withoutTileless(tagged.loops, whole)
  // A tile carries the tag of a loop the file also has closed only when the file was changed by hand:
  // what is on the grid is the loop, open.
  const open = new Set(kept.list.map((one) => one.id))
  const closed = kept.closed?.filter((one) => !open.has(one.loop.id))
  if (closed === undefined || closed.length === kept.closed!.length) return { grids: whole, loops: kept }
  const { closed: _was, ...rest } = kept
  return { grids: whole, loops: closed.length > 0 ? { ...rest, closed } : rest }
}

/**
 * Every tile with a loop. A tile with no tag gets a loop of its own, in window and then element
 * order; the docked chat loses a tag it should not have. A tile whose tag names no record keeps the
 * tag, and the record is made again under it: its thread and its log are filed under that id, and a
 * file that lost its records (damaged by hand, or written by a build from before them, which keeps
 * the tags) must not hand the conversation to another tile. For the same reason the counter is never
 * behind a tag a tile carries. What is inside a frame is that frame's work, and only a frame has
 * anything inside it; a second frame under one tag is work of its own.
 */
function everyTileTagged(
  grids: Record<number, Grid>,
  loops: Loops,
  seen: (panel: Panel) => TileSeen,
  now: number,
): { grids: Record<number, Grid>; loops: Loops } {
  const carried = Object.values(grids).flatMap((grid) =>
    grid.elements.flatMap((e) => (e.loop !== undefined && LOOP_ID.test(e.loop) ? [Number(e.loop.slice(1))] : [])),
  )
  const highest = Math.max(loops.seq, ...carried)
  let next = highest === loops.seq ? loops : { ...loops, seq: highest }
  const known = new Set(loops.list.map((one) => one.id))
  const framed = new Set<string>()
  const whole: Record<number, Grid> = {}
  let changed = false
  for (const window of windowsOf(grids)) {
    const grid = grids[window]!
    const panelOf = (element: GridElement): Panel | undefined => grid.panels.find((p) => p.elementId === element.id)
    const frames = new Set(grid.elements.filter((e) => panelOf(e)?.content.kind === 'frame').map((e) => e.id))
    let touched = false
    // The window's own first, so what is inside a frame can take the frame's work.
    const own = grid.elements.map((element): GridElement => {
      const panel = panelOf(element)
      const frame = frames.has(element.id)
      if (element.parent !== undefined && frames.has(element.parent) && !frame && panel && isTile(panel.content)) {
        return element
      }
      let one: GridElement = element
      if (one.parent !== undefined) {
        const { parent: _lost, ...out } = one
        one = out
        touched = true
      }
      const tag = one.loop
      if (!panel || !isTile(panel.content)) {
        if (tag === undefined) return one
        touched = true
        const { loop: _dropped, ...bare } = one
        return bare
      }
      // A frame's record is made from what is inside it: that is what the work shows.
      const first = frame ? grid.elements.find((e) => e.parent === element.id) : undefined
      const shown = (first && panelOf(first)) ?? panel
      const taken = frame && tag !== undefined && framed.has(tag)
      if (tag !== undefined && !taken && LOOP_ID.test(tag)) {
        if (!known.has(tag)) {
          next = { ...next, list: [...next.list, recordFor(tag, shown.content, seen(shown), now)] }
          known.add(tag)
        }
      } else {
        const made = withLoopFor(next, shown.content, seen(shown), now)
        next = made.loops
        known.add(made.loop.id)
        one = { ...one, loop: made.loop.id }
        touched = true
      }
      if (frame) framed.add(one.loop!)
      return one
    })
    const tagOf = new Map(own.map((e) => [e.id, e.loop]))
    const elements = own.map((element): GridElement => {
      const tag = element.parent === undefined ? element.loop : tagOf.get(element.parent)
      if (element.loop === tag) return element
      touched = true
      return { ...element, loop: tag }
    })
    whole[window] = touched ? { ...grid, elements } : grid
    changed ||= touched
  }
  return { grids: changed ? whole : grids, loops: next }
}

/**
 * Every loop's tiles inside its frame. A loop whose tiles lie loose on a window gets a frame where
 * they are, in the window of its oldest tile, and they go inside it laid out as they were; a tile of
 * its in another window joins them. A frame is new in every window: its id is past every one the
 * workspace handed out.
 */
function everyTileFramed(grids: Record<number, Grid>): Record<number, Grid> {
  type Found = { window: number; element: GridElement }
  const works = new Map<string, { frame?: Found; loose: Found[] }>()
  for (const window of windowsOf(grids)) {
    const grid = grids[window]!
    for (const element of grid.elements) {
      if (element.loop === undefined || element.parent !== undefined) continue
      const work = works.get(element.loop) ?? { loose: [] }
      works.set(element.loop, work)
      if (grid.panels.find((p) => p.elementId === element.id)?.content.kind === 'frame')
        work.frame = { window, element }
      else work.loose.push({ window, element })
    }
  }
  // The tiles still to go inside a frame: they hold no cells of the window against a frame being made.
  const loose = new Set([...works.values()].flatMap((work) => work.loose.map((one) => one.element.id)))
  if (loose.size === 0) return grids
  const next = { ...grids }
  let seq = Math.max(0, ...Object.values(grids).map((grid) => grid.seq))
  for (const [loop, work] of works) {
    if (work.loose.length === 0) continue
    const tiles = [...work.loose].sort((a, b) => numberOf(a.element) - numberOf(b.element))
    const home = work.frame?.window ?? tiles[0]!.window
    const alone = !work.frame && tiles.length === 1
    let grid = next[home]!
    let frame = work.frame?.element.id
    if (frame === undefined) {
      seq += 1
      frame = `e${seq}`
      const settled = layoutOf(grid).elements.filter((e) => !loose.has(e.id))
      const here = tiles.filter((one) => one.window === home).map((one) => one.element)
      const element = frameFor({ id: frame, panelId: `p${seq}`, loop }, here, alone, settled, grid.size)
      const panel: Panel = {
        id: element.panelId,
        elementId: frame,
        content: { kind: 'frame' },
        state: {},
        output: null,
        summary: null,
        text: null,
        refreshedAt: null,
      }
      grid = { ...grid, elements: [...grid.elements, element], panels: [...grid.panels, panel], seq }
    }
    for (const { window, element } of tiles) {
      const beside = grid.elements.filter((e) => e.parent === frame)
      const joined = insideFrame(restored(element), frame, alone, beside, grid.size)
      loose.delete(element.id)
      if (window === home) {
        grid = { ...grid, elements: grid.elements.map((e) => (e.id === element.id ? joined : e)) }
        continue
      }
      const from = next[window]!
      const panel = from.panels.find((p) => p.elementId === element.id)
      next[window] = {
        ...from,
        elements: from.elements.filter((e) => e.id !== element.id),
        panels: from.panels.filter((p) => p.elementId !== element.id),
        focus: from.focus.filter((id) => id !== element.id),
      }
      grid = { ...grid, elements: [...grid.elements, joined], panels: panel ? [...grid.panels, panel] : grid.panels }
    }
    next[home] = grid
  }
  return next
}

/**
 * The frame for tiles that lay loose on a window. One tile alone hands the frame its place as it is:
 * its cells, and whether it floated, or was maximized or minimized. Several hand it the cells they
 * spanned, tiled. Where those cells are another's the frame takes the nearest that are free, and
 * with none it floats over what is there, since nothing is ever dropped to make room.
 */
function frameFor(
  made: { id: string; panelId: string; loop: string },
  tiles: GridElement[],
  alone: boolean,
  settled: GridElement[],
  size: GridSize,
): GridElement {
  const homes = tiles.map(restored)
  const rect = extent(homes)!
  const base = { ...made, rect, z: Math.max(...tiles.map((e) => e.z)) }
  const only = alone ? tiles[0]! : undefined
  const found =
    homes[0]!.mode === 'floating' && only !== undefined
      ? null
      : rectProblem(rect, size) === null
        ? resolvePlacement(settled, size, { rect })
        : null
  const element: GridElement = found ? { ...base, rect: found.rect, mode: 'tiled' } : { ...base, mode: 'floating' }
  if (only?.mode !== 'maximized' && only?.mode !== 'minimized') return element
  return setMode({ ...EMPTY_GRID, size, elements: [...settled, element] }, made.id, only.mode).element
}

/** A tile that lay loose, inside its frame: where it was when those cells are free there, else the nearest, else floating. */
function insideFrame(
  tile: GridElement,
  frame: string,
  alone: boolean,
  beside: GridElement[],
  size: GridSize,
): GridElement {
  const inside = { ...tile, parent: frame }
  // What a tile alone was, floating or not, its frame is now.
  if (alone) return { ...inside, mode: 'tiled' }
  if (tile.mode === 'floating') return inside
  const found = rectProblem(tile.rect, size) === null ? resolvePlacement(beside, size, { rect: tile.rect }) : null
  return found ? { ...inside, rect: found.rect, mode: 'tiled' } : { ...inside, mode: 'floating' }
}

/** The chat a room's thread and log are filed under: its canonical chat key if carried across tabs, else its tab's key then its own id. */
export function loopChat(workspaceId: string, loop: string | Pick<Loop, 'id' | 'chat'>): string {
  if (typeof loop === 'object') return loop.chat ?? `${workspaceId}/${loop.id}`
  return `${workspaceId}/${loop}`
}

/**
 * The room whose conversation `chat` is, on any tab, open or closed: a closed room's is still read
 * from Rooms and goes on when it is reopened. None for Central's chat or a plugin's build.
 */
export function loopOfChat(
  loops: Record<string, { list: readonly Loop[]; closed?: readonly ClosedLoop[] }>,
  chat: string,
): Loop | undefined {
  for (const [workspaceId, { list, closed = [] }] of Object.entries(loops)) {
    const found = [...list, ...closed.map((one) => one.loop)].find((loop) => loopChat(workspaceId, loop) === chat)
    if (found) return found
  }
  return undefined
}

/**
 * What a room's agent is not offered, of what the global assistant has: arranging the window and
 * what is focused in it, the window's cells behind the tiles, the app's settings, and reading or
 * searching other rooms (since a room agent is blind to other rooms).
 */
export const LOOP_EXCLUDED_TOOLS: readonly string[] = [
  'arrange',
  'focus',
  'write_cells',
  'read_cells',
  'clear_cells',
  'change_setting',
  'open_settings',
  'read_room',
  'search_rooms',
  'read_task_runs',
]

/**
 * What the orchestrator is offered of the tool families, by name: a tool not named here is a room's.
 * It runs the app and oversees the tabs and rooms: the grid, the cells, keys, plugins,
 * skills, tasks, the shell, memory, and reading/searching rooms, panels, and the store, and it asks the user.
 * It has nothing that drives a view: work in a room does those. The tools
 * that hold rooms are added where it is run.
 */
export const ORCHESTRATOR_TOOLS: readonly string[] = [
  'move_element',
  'resize_element',
  'set_mode',
  'arrange',
  'free_space',
  'focus',
  'refresh_element',
  'write_cells',
  'read_cells',
  'clear_cells',
  'remember',
  'recall',
  'ask_user',
  'set_secret',
  'get',
  'query',
  'read_attachment',
  'run_source',
  'describe_source',
  'search_web',
  'fetch_page',
  'install_plugin',
  'install_skill',
  'add_connection',
  'find_plugin',
  'publish_plugin',
  'publish_skill',
  'schedule_task',
  'update_task',
  'cancel_task',
  'read_task_runs',
  'write_skill',
  'change_setting',
  'open_settings',
  'read_room',
  'search_rooms',
  'export_file',
  'run_shell',
]

/** What drives a view or builds a plugin: a loop's agent's alone, never the orchestrator's. */
export const VIEW_TOOLS: readonly string[] = ['place_view', 'set', 'use_browser', 'remove_element', 'build_plugin']

/** The built-in note: a text area on the grid. */
export const NOTE_VIEW = 'core/note'

/**
 * Why a loop's agent may not place this view, in words for its model, or null when it may. The note
 * is no agent's to place: a model left to itself writes its status and its findings into one, a call
 * and a view for words that belong in its reply, which the user reads in its tile. The docked chat is
 * the global conversation, which the user docks from the composer. The views are for what the plugins
 * show. A note already on the grid is driven and read as any tile is.
 */
export function notPlaced(view: string): string | null {
  if (view === NOTE_VIEW) {
    return 'A note is not placed by work: a status, a plan, or a finding is said in your reply, which the user reads in your tile. The views are for what the plugins show.'
  }
  if (view === CHAT_VIEW) {
    return "The chat is the global conversation, which the user docks from the composer: it is not this work's to place."
  }
  return null
}

/** What the user is offered when the orchestrator would start a loop: start it, or not. */
export const START = 'Start'
export const NO = 'No'

/**
 * What the user is asked before the orchestrator starts a room, since none is started without their
 * say: what the work is, as the room will carry it, which plugins do it, and the model if chosen.
 */
export function startQuestion(
  desc: string,
  plugins: readonly string[],
  model?: string | null,
  sharedWith?: readonly string[],
  routing?: { modelClass?: ModelClass | null; effort?: RoutingEffort | null; mode?: RoomCreationMode },
): string {
  const what = desc.slice(0, DESC_MAX)
  const withPlugins = plugins.length > 0 ? `, with ${plugins.join(', ')}` : ''
  const tierLabel = model
    ? ` (model: ${model})`
    : routing?.modelClass || routing?.effort
      ? ` (${formatRoutingLabel(routing.modelClass, routing.effort)})`
      : ''
  const withPeople = sharedWith && sharedWith.length > 0 ? `, shared with ${sharedWith.join(', ')}` : ''
  const opening = routing?.mode === 'setup' ? 'Set up a new room' : 'Start a new room for this'
  return `${opening}: ${what}${withPlugins}${tierLabel}${withPeople}?`
}

/**
 * Whether the user's request already asks to start a new room, or the run has already asked the
 * user and been answered. Only the words the user typed count, never a skill's text or what the
 * assistant handed over, and a clause that says not to start one, names an existing or closed room,
 * or asks which place to use still asks.
 */
const START_LOOP_CLAUSE =
  /\b(?:(?:spin(?:\s+up)?|start|create|open|make|add|launch|build|set\s+up|prep(?:are)?|run)\s+(?:a|an|new|another|a\s+new|one\s+more|(?:a\s+)?separate|(?:a\s+)?fresh|(?:a\s+)?second)\s+(?:(?!(?:closed|existing|saved|previous|same|current|old|last|this|that|the)\b)[a-z0-9-]+\s+){0,3}(?:room|loop)|(?:in|on|as|into|with)\s+(?:a\s+new|another|a\s+separate|a\s+fresh|a\s+second|one\s+more)\s+(?:(?!(?:closed|existing|saved|previous|same|current|old|last|this|that|the)\b)[a-z0-9-]+\s+){0,3}(?:room|loop))\b|^(?:a\s+)?(?:new|another|separate|fresh)\s+(?:(?!(?:closed|existing|saved|previous|same|current|old|last|this|that|the)\b)[a-z0-9-]+\s+){0,3}(?:room|loop)\s*(?:[:,;-]|\b(?:for|to|with|using|use|showing|show|that|where)\b)/i
const NEGATED_LOOP_CLAUSE =
  /\b(?:don'?t|do\s+not|doesn'?t|did\s+not|didn'?t|never|no|not|without|instead\s+of|rather\s+than|whether(?:\s+to)?|should\s+(?:i|we|you))\b/i

export function asksForLoop(asked: string | undefined, answered = false): boolean {
  if (answered) return true
  if (!asked) return false
  const text = typedWords(asked).trim()
  if (!text) return false
  for (const clause of text.split(/[.!?;,\n]+|\b(?:but|and|then)\b/i)) {
    const trimmed = clause.trim()
    if (!trimmed || NEGATED_LOOP_CLAUSE.test(trimmed)) continue
    if (/\b(?:closed\s+(?:room|loop)|(?:room|loop)[\s_#-]*\d)\b/i.test(trimmed)) continue
    if (START_LOOP_CLAUSE.test(trimmed)) return true
  }
  return false
}

const PERIOD_TOKEN = /^(?:Q[1-4]|H[12]|FY\d+|CY\d+)$/i

function hasExplicitCellRange(text: string): boolean {
  for (const match of text.matchAll(/\b([A-Z]{1,2}[1-9]\d*)\s*(:|to|-)\s*([A-Z]{1,2}[1-9]\d*)\b/gi)) {
    const [, start = '', sep = '', end = ''] = match
    if (PERIOD_TOKEN.test(start) || PERIOD_TOKEN.test(end)) continue
    if (sep === ':') return true
    const colStart = start.replace(/\d+$/, '').toUpperCase()
    const colEnd = end.replace(/\d+$/, '').toUpperCase()
    if (colStart !== colEnd) return true
  }
  return false
}

const ROOM_SIZE_CLAUSE =
  /\b(?:(?:full|whole|entire)[- ]?(?:screen|window|grid|tab|size|width|height)|(?:left|right|top|bottom|upper|lower)\s+(?:half|quarter|third|quadrant)|(?:top|bottom|upper|lower)[- ](?:left|right)\s+(?:quarter|quadrant)|(?:half|quarter|third)\s+(?:of\s+)?(?:the\s+)?(?:screen|window|grid|tab|width|height)|(?:half|quarter)[- ](?:screen|window|grid|size|sized|width)|(?:wide|tall)\s+(?:room|tile|loop|panel|view)|size\s*[:=]?\s*(?:full|half|quarter|third|wide|tall)|\d+\s*[x×]\s*\d+|\d+\s+by\s+\d+(?:\s+cells?)?|\d+\s+(?:cols?|columns?)\s*(?:by|x|×|,|\s+and)\s*\d+\s*rows?|\d+\s+(?:cols?|columns?|rows?|cells?)\s+(?:wide|tall|high))\b/i

const ROOM_SPOT_CLAUSE =
  /\b(?:(?:on|in|at|to|into|along)\s+(?:the\s+)?(?:(?:top|bottom|upper|lower)[- ]?(?:left|right)|left|right|top|bottom|center|middle)(?:\s+(?:side|edge|half|quarter|corner|quadrant|of\s+the\s+(?:screen|window|grid|tab)))?|(?:top|bottom|upper|lower)[- ](?:left|right)(?:\s+(?:quarter|corner|quadrant))?|(?:beside|next\s+to|to\s+the\s+(?:left|right)\s+of|below|under(?:neath)?|beneath|above|on\s+top\s+of)\s+(?:@?(?:room|loop)[\s_#-]*\d+|e\d+|p\d+|the\s+(?:chart|table|room|loop|tile|panel|view|screener|browser|chat))|(?:at|cells?)\s+(?!(?:Q[1-4]|H[12]|FY\d+|CY\d+)\b)[A-Z]{1,2}[1-9]\d*)\b/i

export function asksForRoomSize(asked: string | undefined): boolean {
  if (!asked) return false
  const text = typedWords(asked).trim()
  if (!text) return false
  return ROOM_SIZE_CLAUSE.test(text) || hasExplicitCellRange(text)
}

export function asksForRoomSpot(asked: string | undefined): boolean {
  if (!asked) return false
  const text = typedWords(asked).trim()
  if (!text) return false
  return ROOM_SPOT_CLAUSE.test(text) || hasExplicitCellRange(text)
}

/**
 * Resolves a new room's placement on a screen: defaults to `'quarter'` (top-left quarter on a new
 * screen) for screens 15 inches and larger, and `'half'` (left half on a new screen) for screens
 * under 15 inches, ignoring unrequested model size/spot overrides on a new screen while honoring
 * sizes and positions the user asked for.
 */
export function resolveNewRoomPlacement(
  placement: Placement,
  screen: ScreenDimensions | null | undefined,
  options?: { emptyGrid?: boolean; asked?: string },
): Placement {
  const defaultSize = defaultRoomSizeForScreen(screen)
  if (options?.asked === undefined) {
    return {
      ...placement,
      size: placement.size ?? defaultSize,
    }
  }
  const sizeAsked = asksForRoomSize(options.asked)
  const spotAsked = asksForRoomSpot(options.asked)
  if (options.emptyGrid) {
    if (!sizeAsked && !spotAsked) {
      return { size: defaultSize }
    }
    const size = sizeAsked ? (placement.size ?? defaultSize) : defaultSize
    const anchor = spotAsked || sizeAsked ? placement.anchor : undefined
    const rect = spotAsked || sizeAsked ? placement.rect : undefined
    return {
      size,
      ...(anchor !== undefined ? { anchor } : {}),
      ...(rect !== undefined ? { rect } : {}),
    }
  }
  const size =
    !sizeAsked && placement.size === 'half' && defaultSize === 'quarter' ? 'quarter' : (placement.size ?? defaultSize)
  return {
    ...placement,
    size,
  }
}

/**
 * Why no room was started, in words for the orchestrator's model, or null when the user said Start.
 * Only that one choice starts one: a no, a closed question, a question nobody answered in time, and
 * words of the user's own all leave the request where it was, and the words are the model's to follow.
 */
export function notStarted(
  asked: Asking | string | null,
  ended?: Extract<Asking, { answer: null }>['ended'],
): string | null {
  const answer = typeof asked === 'object' && asked !== null ? asked.answer : asked
  const why = typeof asked === 'object' && asked !== null && asked.answer === null ? asked.ended : ended
  if (answer === START) return null
  if (answer === null) {
    if (why === 'timeout') {
      return 'Nobody answered the question to start this room within ten minutes, so nothing was started. The user did not close or refuse it; they may be away. Say it is waiting on their confirmation and that they can ask for it again.'
    }
    return 'The user closed the question without answering, so nothing was started. Say what you would have started, and leave it to them.'
  }
  if (answer === NO) {
    return 'The user said no to starting new work for this, so nothing was started. Answer in words, send it to work that exists, or ask them which.'
  }
  return `Nothing was started. In place of an answer the user wrote ${JSON.stringify(answer)}: do as it says, and call create_room again only if it says to start.`
}

/**
 * The element id a grid tool (`move_element`, `resize_element`, `set_mode`, `focus`, `remove_element`)
 * acts on: trimmed, a direct element id as it is, a panel id on a grid resolved to its element id, and
 * otherwise, when `id` names an open loop or its id, that loop's frame element id.
 */
export function elementTarget(grids: Record<number, Grid>, loops: readonly Loop[], id: string): string {
  const trimmed = id.trim()
  for (const grid of Object.values(grids)) {
    if (grid.elements.some((element) => element.id === trimmed)) return trimmed
    const panel = grid.panels.find((one) => one.id === trimmed)
    if (panel) return panel.elementId
  }
  const loop = named(loops, trimmed)
  return (loop ? frameOf(grids, loop.id)?.element.id : undefined) ?? trimmed
}

/**
 * The element or panel id `refresh_element` acts on: trimmed, an exact element or panel id on a grid
 * as it is, and otherwise, when `id` names an open loop or its id, that loop's frame element id so
 * refreshing a piece of work refreshes every view inside its tile.
 */
export function refreshTarget(grids: Record<number, Grid>, loops: readonly Loop[], id: string): string {
  const trimmed = id.trim()
  const direct = Object.values(grids).some(
    (grid) =>
      grid.elements.some((element) => element.id === trimmed) || grid.panels.some((panel) => panel.id === trimmed),
  )
  if (direct) return trimmed
  const loop = named(loops, trimmed)
  return (loop ? frameOf(grids, loop.id)?.element.id : undefined) ?? trimmed
}

/**
 * Resolves the workspace and element/panel id `refresh_element` acts on: checks `preferredWorkspaceId`
 * first, and when `allowCrossTab` is true (Central or a scheduled task), resolves a room name or a
 * unique element/panel id across other tabs.
 */
export function resolveRefreshTarget(
  gridsByTab: Record<string, Record<number, Grid>>,
  loopsByTab: Record<string, Loops>,
  preferredWorkspaceId: string,
  id: string,
  allowCrossTab: boolean = false,
): { workspaceId: string; id: string } {
  const trimmed = id.trim()
  const localGrids = gridsByTab[preferredWorkspaceId] ?? {}
  const localLoops = loopsByTab[preferredWorkspaceId]?.list ?? []
  const localDirect = Object.values(localGrids).some(
    (grid) =>
      grid.elements.some((element) => element.id === trimmed) || grid.panels.some((panel) => panel.id === trimmed),
  )
  if (localDirect) return { workspaceId: preferredWorkspaceId, id: trimmed }
  const localLoop = named(localLoops, trimmed)
  const localFrame = localLoop ? frameOf(localGrids, localLoop.id)?.element.id : undefined
  if (localFrame) return { workspaceId: preferredWorkspaceId, id: localFrame }

  const localClosed = loopsByTab[preferredWorkspaceId]?.closed ?? []
  const isClosedLocally =
    named(
      localClosed.map((c) => c.loop),
      trimmed,
    ) !== undefined ||
    localClosed.some(
      (c) =>
        c.elements.some((e) => e.id === trimmed) || c.panels.some((p) => p.id === trimmed || p.elementId === trimmed),
    )

  if (allowCrossTab && !isClosedLocally) {
    for (const [tabId, loops] of Object.entries(loopsByTab)) {
      if (tabId === preferredWorkspaceId) continue
      const match = named(loops.list, trimmed)
      if (!match) continue
      const frame = frameOf(gridsByTab[tabId] ?? {}, match.id)?.element.id
      if (frame) return { workspaceId: tabId, id: frame }
    }
    const matchingTabs = Object.entries(gridsByTab)
      .filter(
        ([tabId, grids]) =>
          tabId !== preferredWorkspaceId &&
          Object.values(grids).some(
            (grid) =>
              grid.elements.some((element) => element.id === trimmed) ||
              grid.panels.some((panel) => panel.id === trimmed),
          ),
      )
      .map(([tabId]) => tabId)
    if (matchingTabs.length === 1) {
      return { workspaceId: matchingTabs[0]!, id: trimmed }
    }
  }

  return { workspaceId: preferredWorkspaceId, id: refreshTarget(localGrids, localLoops, id) }
}

/**
 * Why a loop's agent may not change this element, in words for its model, or null when it may: the
 * tile is its own. `id` is an element's or a panel's. One that is on no grid answers null too: the
 * tool says that in the words it always has.
 */
export function notOwn(grids: Record<number, Grid>, loops: readonly Loop[], loop: string, id: string): string | null {
  for (const grid of Object.values(grids)) {
    const panel = grid.panels.find((p) => p.id === id || p.elementId === id)
    const element = panel ? grid.elements.find((e) => e.id === panel.elementId) : undefined
    if (!element) continue
    if (element.loop === loop) return null
    const owner = loops.find((one) => one.id === element.loop)
    const whose = owner ? `it belongs to ${loopName(owner.id)}` : 'it is the chat'
    const mine = tilesOf(grids, loop).map((one) => one.element.id)
    return `${element.id} is not one of this work's tiles: ${whose}. Yours are ${mine.join(', ') || 'none'}.`
  }
  return null
}

/** The chats of the rooms that were there and are not in any tab, open or closed (nor kept in archived tabs): permanently deleted. */
export function gone(
  prev: Record<string, Loops>,
  next: Record<string, Loops>,
  keepChats?: ReadonlySet<string>,
): string[] {
  const stillKept = new Set(
    Object.entries(next).flatMap(([workspaceId, now]) =>
      [...now.list, ...(now.closed ?? []).map((one) => one.loop)].map((one) => loopChat(workspaceId, one)),
    ),
  )
  if (keepChats) {
    for (const chat of keepChats) stillKept.add(chat)
  }
  return Object.entries(prev).flatMap(([workspaceId, had]) => {
    const all = [...had.list, ...(had.closed ?? []).map((one) => one.loop)]
    return all.map((one) => loopChat(workspaceId, one)).filter((chat) => !stillKept.has(chat))
  })
}

/** The chats of the rooms that were open and are not: closed, deleted, or their tab was closed. What they were doing stops. */
export function shut(prev: Record<string, Loops>, next: Record<string, Loops>): string[] {
  const open = new Set(Object.values(next).flatMap((now) => now.list.map((one) => one.id)))
  return Object.entries(prev).flatMap(([workspaceId, had]) =>
    had.list.filter((one) => !open.has(one.id)).map((one) => loopChat(workspaceId, one)),
  )
}
