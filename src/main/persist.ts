import { DAILY_TOKENS_DEFAULT, readBudget } from '../shared/agent/budget'
import { readSavedOnboarding, savedOnboarding, type SavedOnboarding } from '../shared/agent/welcome'
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_SIZE,
  fitGridSize,
  fitWorkspaceGrids,
  parseGridSize,
  readGridSize,
  sameGridSize,
  withoutPanels,
  workspaceGridSizesChanged,
  type Grid,
  type GridSize,
  type Panel,
} from '../shared/grid/grid'
import {
  adopt,
  NO_LOOPS,
  readLoops,
  retagged,
  viewPlugin,
  type ClosedLoop,
  type Loop,
  type Loops,
} from '../shared/loops/loops'
import { globalSeq, unifyTabRooms } from '../shared/loops/closed'
import { findProvider, signsIn } from '../shared/llm/providers'
import type { Workspace, Budgets } from '../shared/state'
import {
  readArchivedRooms,
  readArchivedWorkspaces,
  type StoredArchivedRoom,
  type StoredArchivedWorkspace,
} from '../shared/tabs/archive'
import { isTheme, type Theme } from '../shared/app/theme'
import { EYE_OFF, eyeDisabledByEnv, readEye, type StoredEye } from '../shared/app/eye'
import { SIGNED_OUT, loadTermsState, readStoredJaspers, type StoredJaspers } from '../shared/app/jaspers'
import { PRO_MODE_OFF, readProMode, type ProMode } from '../shared/app/pro-mode'
import { EMPTY_COLLAB } from '../shared/collab/collab'
import { readAllowedApps } from '../shared/plugins/apps'
import { readSourceApprovals, type SourceApproval } from '../shared/plugins/approvals'
import { normalizeLoadedTask, type Task } from '../shared/tasks/tasks'
import { checkWindows, MAIN_WINDOW, restoreStoredGrids, withWindows } from '../shared/grid/windows'
import bundledTerms from '../../build/license.txt?raw'
import type { MainState, StoredOAuth, StoredProvider } from './state'

// Where the tree lives between runs. state.json holds everything but the grids and the tasks. Each
// workspace's grids, one per window, are in workspaces/<id>/workspace.json, the folder that will
// hold the rest of a workspace later, and the tasks are in tasks.json. A change marks what it touched dirty and one
// write runs a moment later, so a burst of tool calls is one write; `flush` runs on quit so the
// wait never loses the last change.

const SAVE_DELAY_MS = 300

/** <userData>/state.json. Delete it to become a new user. */
interface StateFile {
  version: 1
  termsAccepted: boolean
  acceptedTerms?: string | null
  termsText?: string
  onboardingComplete: boolean
  workspaceOnboarded?: boolean
  /** Onboarding begun and not yet finished or skipped. Files from before onboarding have none. */
  onboarding?: SavedOnboarding
  llm: StoredProvider | null
  voice: StoredProvider | null
  search?: StoredProvider | null
  workspaces: Workspace[]
  archivedWorkspaces?: StoredArchivedWorkspace[]
  /** Highest room number ever issued across the app; never lowered when tabs or rooms are deleted. */
  loopSeq?: number
  currentWorkspaceId: string
  /** The user's persistent grid size setting. Files from before it have none, and take their workspaces' size or 16 × 12. */
  gridSize?: GridSize
  /** The open extension windows, ascending. Files from before windows have none. */
  windows: number[]
  /** Sealed, by plugin id then key. The only place a plugin's credentials live. */
  secrets: Record<string, Record<string, string>>
  oauth: Record<string, StoredOAuth>
  /** The sign-in with Jaspers, tokens sealed. Files from before it have none, and are signed out. */
  jaspers?: StoredJaspers
  /** The connections that may show their own pages, by id, with where each pointed. Files from before those have none. */
  allowedApps?: Record<string, string>
  /** Approved write destinations and bound threads for `confirm` sources. */
  sourceApprovals?: SourceApproval[]
  /** Skills the user turned off, by id. Files from before skills have none. */
  disabledSkills: string[]
  /** Whether official, Hub-reviewed plugins update automatically in the background. Defaults to true. */
  pluginAutoUpdate?: boolean
  /** What the app may spend on work that runs on its own. Files from before budgets have none. */
  budgets?: Budgets
  /** How the app looks. Files from before themes have none, and follow the system. */
  theme?: Theme
  /** Whether the assistant may run shell commands. Files from before pro mode have none, and it is off. */
  proMode?: ProMode
  /**
   * Eye's setting and the endpoint's sealed token. Files from before Eye have none, so it is off and
   * the first-run question has not been asked. The counters are of a session and are not written.
   */
  eye?: StoredEye
}

/** <userData>/workspaces/<id>/workspace.json. Version 1 held one grid; version 2 one per window number; version 3 adds the workspace's loops and the counter their ids come from; version 4 has each loop's tiles inside its frame; version 5 keeps the closed ones, with what was in their frames. A file written before loops had their name calls them Flurbs: `flurbs`, `flurbSeq`, `closedFlurbs`, and a tile's tag `flurb`. */
interface WorkspaceFile {
  version: 5
  grids: Record<number, Grid>
  loops: Loop[]
  loopSeq: number
  closedLoops: ClosedLoop[]
  /** Tasks paused with this tab when it is archived in Settings > Archive. */
  archivedTasks?: Task[]
}

/** <userData>/tasks.json: the tasks and the counter their ids come from. */
interface TasksFile {
  version: 1
  seq: number
  tasks: Task[]
}

/** <userData>/archived-rooms.json: rooms shelved in Settings > Archive. */
interface ArchivedRoomsFile {
  version: 1
  rooms: StoredArchivedRoom[]
}

const EMPTY: StateFile = {
  version: 1,
  termsAccepted: false,
  onboardingComplete: false,
  workspaceOnboarded: false,
  llm: null,
  voice: null,
  search: null,
  workspaces: [],
  currentWorkspaceId: '',
  gridSize: DEFAULT_SIZE,
  windows: [],
  secrets: {},
  oauth: {},
  jaspers: SIGNED_OUT,
  disabledSkills: [],
  pluginAutoUpdate: true,
  budgets: { dailyTokens: DAILY_TOKENS_DEFAULT },
  theme: 'system',
  proMode: PRO_MODE_OFF,
  eye: { recording: EYE_OFF.recording, consent: 0, install: '' },
}

let latest: MainState | null = null
let stateDirty = false
let tasksDirty = false
let archivedRoomsDirty = false
const dirtyWorkspaces = new Set<string>()
const deletedWorkspaces = new Set<string>()
let timer: NodeJS.Timeout | null = null

function statePath(): string {
  return path.join(app.getPath('userData'), 'state.json')
}

function tasksPath(): string {
  return path.join(app.getPath('userData'), 'tasks.json')
}

function archivedRoomsPath(): string {
  return path.join(app.getPath('userData'), 'archived-rooms.json')
}

function workspacePath(workspaceId: string): string {
  return path.join(app.getPath('userData'), 'workspaces', workspaceId, 'workspace.json')
}

/** Reads the tree. Files from older versions are patched into shape; no file is a new user. */
export function load(): MainState {
  const raw = readJson<Partial<StateFile>>(statePath())
  const eyeOff = raw === null && process.env['JASPERS_EYE_URL']?.trim() === 'off'
  const state: StateFile = {
    ...EMPTY,
    ...(eyeOff ? { termsAccepted: true, acceptedTerms: bundledTerms, termsText: bundledTerms } : {}),
    ...(raw ?? {}),
  }
  // Files written before the model field existed, or with a stale model on Jaspers, get the registry default.
  for (const kind of ['llm', 'voice', 'search'] as const) {
    const stored = state[kind]
    const provider = stored ? findProvider(kind, stored.providerId) : undefined
    if (stored && (!stored.model || (provider && signsIn(provider)))) stored.model = provider?.model ?? ''
  }
  // Files written before workspaces existed get one, and the current id always points at a real workspace.
  // Either patch is written with the first change, since grids and tasks are filed under the id.
  if (!Array.isArray(state.workspaces) || state.workspaces.length === 0) {
    state.workspaces = [{ id: randomUUID(), name: 'Tab 1' }]
    stateDirty = true
  } else {
    state.workspaces = state.workspaces.map((w) => {
      const m = /^Workspace (\d+)$/.exec(w.name)
      if (!m) return w
      stateDirty = true
      return { ...w, name: `Tab ${m[1]}` }
    })
  }
  if (!state.workspaces.some((w) => w.id === state.currentWorkspaceId)) {
    state.currentWorkspaceId = state.workspaces[0]!.id
    stateDirty = true
  }
  const windows = checkWindows(state.windows)
  const storedWorkspaces: Record<string, { grids: Record<number, Grid>; loops: Loops }> = {}
  const storedGrids: Record<string, Record<number, Grid>> = {}
  for (const w of state.workspaces) {
    const stored = loadWorkspace(workspacePath(w.id))
    storedWorkspaces[w.id] = stored
    storedGrids[w.id] = stored.grids
  }
  const restored = restoreStoredGrids(raw?.gridSize, state.workspaces, state.currentWorkspaceId, storedGrids, windows)
  const { gridSize } = restored
  if (raw !== null && parseGridSize(raw.gridSize) === null) {
    stateDirty = true
  }
  for (const id of restored.dirtyWorkspaceIds) dirtyWorkspaces.add(id)
  const rawGrids: Record<string, Record<number, Grid>> = {}
  const rawLoops: Record<string, Loops> = {}
  for (const w of state.workspaces) {
    const stored = storedWorkspaces[w.id]!
    const fitted = restored.grids[w.id]!
    // Every tile has a room, and every room a frame its other tiles are inside. A file from before
    // either is made so here, and is written so with the first change, as the patches above are.
    const whole = adopt(fitted, stored.loops, seenInFile, Date.now())
    if (whole.grids !== fitted || whole.loops !== stored.loops) dirtyWorkspaces.add(w.id)
    rawGrids[w.id] = whole.grids
    rawLoops[w.id] = whole.loops
  }
  const unified = unifyTabRooms(state.workspaces, rawGrids, rawLoops)
  if (unified.grids !== rawGrids || unified.loops !== rawLoops) {
    for (const w of state.workspaces) dirtyWorkspaces.add(w.id)
  }
  const { grids, loops } = unified
  const tasksFile = readJson<Partial<TasksFile>>(tasksPath())
  const tasks = loadTasks(Array.isArray(tasksFile?.tasks) ? tasksFile.tasks : [], state.workspaces)
  const archivedWorkspaces = readArchivedWorkspaces(
    state.archivedWorkspaces,
    new Set(state.workspaces.map((w) => w.id)),
  )
  const activeRoomIds = new Set<string>()
  for (const one of Object.values(loops)) {
    for (const r of one.list) activeRoomIds.add(r.id)
    for (const c of one.closed ?? []) activeRoomIds.add(c.loop.id)
  }
  const archivedRoomsFile = readJson<Partial<ArchivedRoomsFile>>(archivedRoomsPath())
  const archivedRooms = readArchivedRooms(archivedRoomsFile?.rooms, activeRoomIds)
  const storedLoopSeq =
    typeof state.loopSeq === 'number' && Number.isInteger(state.loopSeq) && state.loopSeq >= 0 ? state.loopSeq : 0
  const loopSeq = globalSeq(loops, archivedWorkspaces, archivedRooms, storedLoopSeq)
  const eye = readEye(state.eye)
  if (eyeDisabledByEnv(process.env)) {
    eye.recording = false
  }
  // An install is told apart by an id made once. A file without one gets it now, and it is written with
  // the first change, as the workspace patches above are.
  if (!eye.install) {
    eye.install = randomUUID()
    stateDirty = true
  }
  const terms = loadTermsState(state, bundledTerms)
  const loaded: MainState = {
    termsAccepted: terms.termsAccepted,
    acceptedTerms: terms.acceptedTerms,
    termsText: terms.termsText,
    onboardingComplete: state.onboardingComplete,
    workspaceOnboarded: state.workspaceOnboarded === true,
    llm: state.llm,
    voice: state.voice,
    search: state.search ?? null,
    workspaces: state.workspaces,
    archivedWorkspaces,
    archivedRooms,
    currentWorkspaceId: state.currentWorkspaceId,
    gridSize,
    grids,
    loops,
    loopSeq,
    windows,
    // The registry fills these in as it registers; nothing about views or sources comes off disk.
    views: {},
    sources: {},
    // Registering a plugin fills this in from the connections it declares; nothing comes off disk.
    connections: {},
    // The plugin scan fills this in the same way, from the folders it finds.
    plugins: {},
    // An install with no prompt ends with the session that started it.
    installing: null,
    pluginAutoUpdate: state.pluginAutoUpdate !== false,
    // The skill scan fills this in, from the folders it finds.
    skills: {},
    disabledSkills: checkIds(state.disabledSkills),
    secretRequests: [],
    // Nobody is waiting on an answer across a restart.
    questions: [],
    // Onboarding left partway is picked up again; its messages are said anew when it is.
    welcome: resumable(state),
    notices: [],
    // Counted from the store once it is open; the tree only carries the number.
    unread: 0,
    // The folder is read at startup; nothing about it comes off state.json.
    memories: [],
    tasks,
    taskUnread: {},
    taskSeq: typeof tasksFile?.seq === 'number' ? tasksFile.seq : 0,
    // The OS says; background.ts asks it once the app is ready.
    background: { openAtLogin: false, canOpenAtLogin: false },
    // Which build this is and what the feed says; updates.ts fills it in once the app is ready.
    updates: { version: '', supported: false, status: 'idle', available: null, error: null },
    budgets: { dailyTokens: readBudget(state.budgets?.dailyTokens ?? DAILY_TOKENS_DEFAULT) },
    theme: isTheme(state.theme) ? state.theme : 'system',
    // Read the careful way: a file edited by hand, or written by a later version, cannot turn it on by accident.
    proMode: readProMode(state.proMode),
    // The same care for Eye, and the counters start at nothing: they describe this session.
    eye: { ...eye, frames: 0, runs: 0, bytes: 0, lastCaptureAt: null },
    secrets: state.secrets ?? {},
    oauth: state.oauth ?? {},
    jaspers: readStoredJaspers(state.jaspers),
    collab: EMPTY_COLLAB,
    allowedApps: readAllowedApps(state.allowedApps),
    sourceApprovals: readSourceApprovals(state.sourceApprovals),
  }
  latest = loaded
  if (raw !== null && (stateDirty || dirtyWorkspaces.size > 0)) {
    flush()
  } else if (stateDirty || dirtyWorkspaces.size > 0) {
    timer ??= setTimeout(flush, SAVE_DELAY_MS)
  }
  return loaded
}

/** A stored list of skill ids: strings, each once, sorted. */
function checkIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string'))].sort() : []
}

/**
 * A run in flight when the app quit is lost: the task is not running now, and its next time, still
 * the one it had, is a missed run when it has passed. A task of a workspace that is gone goes with it,
 * and one written before tasks kept their earlier runs starts with none.
 */
function loadTasks(tasks: Task[], workspaces: Workspace[]): Task[] {
  const known = new Set(workspaces.map((w) => w.id))
  return tasks.flatMap((task) => {
    if (!known.has(task.workspaceId)) {
      console.warn(`tasks: dropping ${task.id}, its workspace is gone`)
      return []
    }
    return [normalizeLoadedTask(task)]
  })
}

/** A workspace off disk: its grids (keyed by window from version 2, version 1 one grid, which is window 1's) and its loops, which a file before version 3 has none of, and one before version 5 none closed. Nothing on disk is an empty one. */
function loadWorkspace(file: string): { grids: Record<number, Grid>; loops: Loops; archivedTasks: Task[] } {
  const raw = readJson<{
    version?: number
    grid?: Grid
    grids?: Record<string, Grid>
    loops?: unknown
    loopSeq?: unknown
    closedLoops?: unknown
    flurbs?: unknown
    flurbSeq?: unknown
    closedFlurbs?: unknown
    archivedTasks?: unknown
  }>(file)
  const stored: Record<number, Grid> = {}
  if (raw?.grids && typeof raw.grids === 'object') {
    for (const [key, grid] of Object.entries(raw.grids)) {
      const n = Number(key)
      if (Number.isInteger(n) && n >= MAIN_WINDOW && grid) stored[n] = patchGrid(grid)
    }
  } else if (raw?.grid) {
    stored[MAIN_WINDOW] = patchGrid(raw.grid)
  }
  const loops = readLoops(
    raw?.loops ?? raw?.flurbs,
    raw?.loopSeq ?? raw?.flurbSeq,
    raw?.closedLoops ?? raw?.closedFlurbs,
  )
  const archivedTasks = Array.isArray(raw?.archivedTasks) ? (raw.archivedTasks as Task[]) : []
  return { grids: stored, loops, archivedTasks }
}

/**
 * Persists an archived tab's latest grids, rooms, and paused tasks atomically to its workspace.json
 * before it leaves active state, ensuring zero data loss even if archived right after an edit.
 */
export function writeArchivedWorkspace(
  workspaceId: string,
  grids: Record<number, Grid>,
  loops: Loops,
  archivedTasks: Task[],
): void {
  const file: WorkspaceFile = {
    version: 5,
    grids,
    loops: loops.list,
    loopSeq: loops.seq,
    closedLoops: loops.closed ?? [],
    ...(archivedTasks.length > 0 ? { archivedTasks } : {}),
  }
  writeJson(workspacePath(workspaceId), file)
  dirtyWorkspaces.delete(workspaceId)
  deletedWorkspaces.delete(workspaceId)
}

/**
 * Loads an archived tab back off disk, fitting its grids to the current open windows and grid size
 * and adopting any unframed tiles with the exact same pipeline used on app startup.
 */
export function readArchivedWorkspace(
  workspaceId: string,
  openWindows: number[],
  gridSize: GridSize = DEFAULT_SIZE,
): { grids: Record<number, Grid>; loops: Loops; tasks: Task[] } {
  const stored = loadWorkspace(workspacePath(workspaceId))
  const windowed = withWindows(stored.grids, openWindows, gridSize)
  const fitted = fitWorkspaceGrids(windowed, gridSize)
  const whole = adopt(fitted, stored.loops, seenInFile, Date.now())
  return { grids: whole.grids, loops: whole.loops, tasks: stored.archivedTasks }
}

/** What a saved tile says of itself, for the loop made for it: what it showed, and its view's plugin. The registry is not up yet, so not its title. */
function seenInFile(panel: Panel): { summary: string | null; plugin: string | null } {
  return { summary: panel.summary, plugin: panel.content.kind === 'view' ? viewPlugin(panel.content.view) : null }
}

/**
 * Views 0.2.19 to 0.2.22 had and this version does not: the element each message was given
 * (`core/reply`) and the tree of runs (`core/runs`). Their elements are dropped as a grid is read;
 * what a reply held is in the chat's log.
 */
const GONE_VIEWS: ReadonlySet<string> = new Set(['core/reply', 'core/runs'])

/**
 * Whether a saved panel holds what this version does not have: one of those views, or the line of
 * text a panel could hold in a view's place up to 0.3.3. A panel now holds a view, and its element is
 * dropped with it.
 */
function gone(panel: Panel): boolean {
  const content = panel.content as { kind: string; view?: string }
  return content.kind === 'text' || (content.kind === 'view' && GONE_VIEWS.has(content.view ?? ''))
}

/** Panels written before views existed have no state, output, or summary, ones written before views published text have no text, and ones written before refreshes were never refreshed. A panel written as holding nothing yet (version 3) was a piece of work's first tile, which is its frame. A grid written before the size was the workspace's is 16 × 12, which is what it was drawn at. */
function patchGrid(stored: Grid): Grid {
  const grid = withoutPanels(stored, gone)
  const cells = grid.cells ?? {}
  // Wide enough for what the file holds. A grid saved by a later version, or edited by hand, can
  // carry elements past the size it records; the size grows to cover them rather than leaving them
  // off the grid, where every placement and every map for the model would have to guard for them.
  const elements = (grid.elements ?? []).map(retagged)
  const panels: Panel[] = grid.panels.map(({ error: _error, ...p }): Panel => ({
    ...p,
    content: (p.content as { kind: string }).kind === 'empty' ? { kind: 'frame' } : p.content,
    state: p.state ?? {},
    output: p.output ?? null,
    summary: p.summary ?? null,
    text: p.text ?? null,
    refreshedAt: p.refreshedAt ?? null,
  }))
  const baseSize = readGridSize(grid.size)
  return fitGridSize({ ...grid, cells, size: baseSize, elements, panels }, baseSize)
}

/** The onboarding a launch picks up: one begun and neither finished nor skipped. */
function resumable(state: StateFile): MainState['welcome'] {
  if (state.workspaceOnboarded === true) return null
  const saved = readSavedOnboarding(state.onboarding)
  if (!saved) return null
  const { workspaceId, step, answers, startedRooms } = saved
  return { workspaceId, said: 0, onboarding: { step, answers, startedRooms, profile: null } }
}

/** The store's subscriber. Notes what changed, by reference, and arms the write. */
export function save(next: MainState, prev: MainState): void {
  latest = next
  const gridSizeChanged =
    next.gridSize !== prev.gridSize && !sameGridSize(next.gridSize ?? DEFAULT_SIZE, prev.gridSize ?? DEFAULT_SIZE)
  const tabGridSizesChanged = next.grids !== prev.grids && workspaceGridSizesChanged(next.grids, prev.grids)
  if (
    next.termsAccepted !== prev.termsAccepted ||
    next.acceptedTerms !== prev.acceptedTerms ||
    next.termsText !== prev.termsText ||
    next.onboardingComplete !== prev.onboardingComplete ||
    next.workspaceOnboarded !== prev.workspaceOnboarded ||
    next.welcome?.workspaceId !== prev.welcome?.workspaceId ||
    next.welcome?.onboarding !== prev.welcome?.onboarding ||
    next.llm !== prev.llm ||
    next.voice !== prev.voice ||
    next.search !== prev.search ||
    next.workspaces !== prev.workspaces ||
    next.archivedWorkspaces !== prev.archivedWorkspaces ||
    next.loopSeq !== prev.loopSeq ||
    next.currentWorkspaceId !== prev.currentWorkspaceId ||
    gridSizeChanged ||
    next.windows !== prev.windows ||
    next.secrets !== prev.secrets ||
    next.oauth !== prev.oauth ||
    next.jaspers !== prev.jaspers ||
    next.allowedApps !== prev.allowedApps ||
    next.sourceApprovals !== prev.sourceApprovals ||
    next.disabledSkills !== prev.disabledSkills ||
    next.pluginAutoUpdate !== prev.pluginAutoUpdate ||
    next.budgets !== prev.budgets ||
    next.theme !== prev.theme ||
    next.proMode !== prev.proMode ||
    // The setting, the answer, and the id, not the counters: a frame every minute is not a reason to write state.json.
    next.eye.recording !== prev.eye.recording ||
    next.eye.consent !== prev.eye.consent ||
    next.eye.install !== prev.eye.install
  ) {
    stateDirty = true
  }
  if (next.tasks !== prev.tasks || next.taskSeq !== prev.taskSeq) tasksDirty = true
  if (next.archivedRooms !== prev.archivedRooms) archivedRoomsDirty = true
  const archivedIds = new Set(next.archivedWorkspaces.map((w) => w.id))
  for (const id of Object.keys(next.grids)) {
    deletedWorkspaces.delete(id)
    if (next.grids[id] !== prev.grids[id] || next.loops[id] !== prev.loops[id]) dirtyWorkspaces.add(id)
  }
  for (const id of archivedIds) deletedWorkspaces.delete(id)
  for (const id of Object.keys(prev.grids)) {
    if (!Object.hasOwn(next.grids, id) && !archivedIds.has(id)) deletedWorkspaces.add(id)
  }
  for (const prevArchived of prev.archivedWorkspaces) {
    if (!archivedIds.has(prevArchived.id) && !Object.hasOwn(next.grids, prevArchived.id)) {
      deletedWorkspaces.add(prevArchived.id)
    }
  }
  if (
    next.jaspers !== prev.jaspers ||
    next.oauth !== prev.oauth ||
    gridSizeChanged ||
    tabGridSizesChanged ||
    next.archivedWorkspaces !== prev.archivedWorkspaces ||
    next.archivedRooms !== prev.archivedRooms
  ) {
    flush()
    return
  }
  timer ??= setTimeout(flush, SAVE_DELAY_MS)
}

/** Writes everything that changed since the last write. */
export function flush(): void {
  if (timer) clearTimeout(timer)
  timer = null
  if (!latest) return
  if (stateDirty) {
    const file: StateFile = {
      version: 1,
      termsAccepted: latest.termsAccepted,
      acceptedTerms: latest.acceptedTerms,
      termsText: latest.termsText,
      onboardingComplete: latest.onboardingComplete,
      workspaceOnboarded: latest.workspaceOnboarded,
      ...(latest.welcome?.onboarding
        ? { onboarding: savedOnboarding(latest.welcome.workspaceId, latest.welcome.onboarding) }
        : {}),
      llm: latest.llm,
      voice: latest.voice,
      search: latest.search,
      workspaces: latest.workspaces,
      archivedWorkspaces: latest.archivedWorkspaces,
      loopSeq: latest.loopSeq,
      currentWorkspaceId: latest.currentWorkspaceId,
      gridSize: latest.gridSize ?? DEFAULT_SIZE,
      windows: latest.windows,
      secrets: latest.secrets,
      oauth: latest.oauth,
      jaspers: latest.jaspers,
      allowedApps: latest.allowedApps,
      sourceApprovals: latest.sourceApprovals,
      disabledSkills: latest.disabledSkills,
      pluginAutoUpdate: latest.pluginAutoUpdate,
      budgets: latest.budgets,
      theme: latest.theme,
      proMode: latest.proMode,
      eye: { recording: latest.eye.recording, consent: latest.eye.consent, install: latest.eye.install },
    }
    writeJson(statePath(), file)
    stateDirty = false
  }
  if (tasksDirty) {
    writeJson(tasksPath(), { version: 1, seq: latest.taskSeq, tasks: latest.tasks } satisfies TasksFile)
    tasksDirty = false
  }
  if (archivedRoomsDirty) {
    writeJson(archivedRoomsPath(), { version: 1, rooms: latest.archivedRooms } satisfies ArchivedRoomsFile)
    archivedRoomsDirty = false
  }
  for (const id of dirtyWorkspaces) {
    const grids = latest.grids[id]
    const { list, seq, closed = [] } = latest.loops[id] ?? NO_LOOPS
    if (grids) {
      const file = { version: 5, grids, loops: list, loopSeq: seq, closedLoops: closed } satisfies WorkspaceFile
      writeJson(workspacePath(id), file)
    }
  }
  dirtyWorkspaces.clear()
  const root = path.join(app.getPath('userData'), 'workspaces')
  for (const id of deletedWorkspaces) {
    const dir = path.dirname(workspacePath(id))
    if (path.dirname(dir) !== root) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      console.warn(`state: could not remove workspace ${id}:`, err)
    }
  }
  deletedWorkspaces.clear()
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn(`state: ${file} unreadable, starting fresh:`, err)
    return null
  }
}

/** Temp file then rename, so a crash mid-write cannot leave a half-written file. Mode 0600: tokens live here. */
function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    console.warn(`state: could not write ${file}:`, err)
  }
}
