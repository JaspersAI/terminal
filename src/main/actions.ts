import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ZodError } from 'zod'
import {
  activeViewErrors,
  NO_ROOM_TO_RESTORE,
  failPanel,
  layoutOf,
  panelOf,
  panelTargetsSettled,
  placeFrame,
  placeFramed,
  placeView,
  publishOutput,
  publishText,
  refreshPanel,
  removeElement,
  replacePanelState,
  restored,
  editIn,
  setIn,
  setPanelState,
  setRect,
  sizeProblem,
  summarizePanel,
  watchedViewPanels,
  withLayout,
  writeCells,
  swapElements,
  type ElementMode,
  type Grid,
  type GridElement,
  type GridSize,
  type Panel,
  type PanelContent,
  type Placement,
  type Rect,
  type Resolved,
} from '../shared/grid/grid'
import { askedIn, samePlace, type Place } from '../shared/agent/asking'
import { isModelClass, isRoutingEffort } from '../shared/agent/model'
import {
  LOOP_ID,
  frameOf,
  isTile,
  loopChat,
  loopName,
  NO_LOOPS,
  refreshTarget,
  withLoopFor,
  withLoopAsked,
  withLoopTitle,
  withLoopUpdated,
  type ClosedLoop,
  type Loop,
  type LoopPatch,
  type Loops,
  type LoopSpec,
} from '../shared/loops/loops'
import {
  archiveTargetTabId,
  closedLoop,
  closedWithout,
  globalSeq,
  reopenAcrossTabs,
  reopened,
  reopenRoomTasks,
  unifyTabRooms,
  withoutLoop,
  withoutRoomTasks,
} from '../shared/loops/closed'
import { readBudget } from '../shared/agent/budget'
import { isTheme } from '../shared/app/theme'
import { defaultEyeForSetup, EYE_CONSENT, eyeDisabledByEnv, readEye, readFeedbackText } from '../shared/app/eye'
import { sendFeedback } from './eye/eye'
import { createQuestions, type Asking } from './agent/utils/questions'
import { knownSecrets } from './agent/utils/settings'
import { readProMode } from '../shared/app/pro-mode'
import { addNotice, setUnread } from './app/notices'
import { forgetTaskData, forgetWorkspaceRuns, markRead } from './data/store'
import { parseClockRule } from '../shared/tasks/clock-rule'
import {
  findProvider,
  normalizeBaseUrl,
  signsIn,
  validateProviderInput,
  voiceWith,
  searchWith,
  withJaspersWhereNone,
} from '../shared/llm/providers'
import {
  WORKSPACE_NAME_MAX,
  type Action,
  type ProviderInput,
  type ProviderKind,
  type Workspace,
  type SecretRequest,
} from '../shared/state'
import { isTabColor, reorderTabs } from '../shared/tabs/tabs'
import {
  canArchiveTab,
  nextCurrentAfterArchive,
  restoreArchivedTasks,
  roomIdsOfLoops,
  summarizeArchivedWorkspace,
  tasksForArchivedRoom,
  tasksForArchivedTab,
  type StoredArchivedRoom,
} from '../shared/tabs/archive'
import type { TaskCall, TaskInput, TaskKind, TaskObserve, TaskPatch } from '../shared/tasks/tasks'
import { connectionsOf } from './plugins/connections'
import { secretProgress, secretRefs, type SecretProgress } from '../shared/plugins/connections'
import { unsetRequiredSecret } from '../shared/plugins/plugins'
import { isOpenWindow, MAIN_WINDOW, WINDOWS_MAX, withWindows } from '../shared/grid/windows'
import { BROWSER_VIEW } from '../shared/grid/browser'
import { findRoomTab, loopsOf, tidied, touchLoop, withLoops } from './loops/loops'
import { syncBrowserPanelText } from './grid/browser'
import {
  changeGrid,
  changeGridOf,
  changeInside,
  changeMode,
  changeWindow,
  changeZoom,
  findElement,
  focus,
  getGrid,
  getGrids,
  moveElementAcross,
  setGridSize,
} from './grid/grid'
import { defaultRoomSize, openWindow, surplusNote, useAllScreens, useOneScreen, windowOf } from './grid/windows'
import { checkInstalledPluginUpdates, installDefaultsForSignUp, removeInstalled } from './plugins/install'
import { connect } from './plugins/mcp'
import { dismissNotice } from './app/notices'
import { authorize } from './plugins/oauth'
import { isSharedRoomTab, personName } from '../shared/collab/collab'
import { TEAM_CHAT_PLUGIN_ID, TEAM_CHAT_VIEW } from '../shared/collab/team-chat'
import { checkSignIn, sendCode, signIn, signOut, signedIn, verifyCode } from './jaspers/jaspers'
import {
  acceptTeammateInvite,
  declineTeammateInvite,
  inviteTeammate,
  leaveShare,
  removeTeammate,
  replicaAt,
  replicaRefresh,
  replicaSet,
  setCollabHands,
  setCollabProfile,
  shareRoom,
  shareTab,
  stopSharing,
} from './collab/collab'
import { allowApps } from './plugins/app-consent'
import { removeSourceApproval } from './plugins/approvals'
import { authorizePluginSecret, clearPluginSecret } from './plugins/secret-oauth-service'
import { getLive } from './plugins/live'
import { abortWorkspaceJobs } from './plugins/plugin-host'
import { getView } from './plugins/registry'
import { RESEARCH_PLUGIN, researchLiveText, researchRoomOf } from '../shared/plugins/live'
import { readArchivedWorkspace, writeArchivedWorkspace } from './persist'
import { seal } from './secrets'
import { getState, update, subscribe } from './state'
import { setOpenAtLogin } from './app/background'
import { checkForUpdates, installUpdate } from './app/updates'
import { removeSkill, setSkillEnabled } from './skills/skills'
import {
  cancelTask,
  clearTaskMemoryNote,
  markTaskRunsRead,
  runTaskNow,
  scheduleTask,
  setTaskEnabled,
  updateTask,
} from './tasks/tasks'

// Every way the tree changes, by name. `dispatch` is the renderer's door: what comes over IPC is
// not trusted, so each handler checks the shape of its arguments before calling the mutation.
// Main's own callers, the tools, call the mutations directly.

type Handler = (raw: Record<string, unknown>) => void | Promise<void>

/** One handler per action. The type makes the table exhaustive: an `Action` without a handler fails typecheck. */
const HANDLERS: Record<Action['type'], Handler> = {
  'provider.set': (raw) => setProvider(asKind(raw.kind), asInput(raw.input)),
  // The browser flow, waited for: the screen that asked moves on once the sign-in is in.
  'jaspers.signIn': () => signInWithJaspers(),
  'jaspers.sendCode': (raw) => sendJaspersCode(asString(raw.email)),
  'jaspers.verifyCode': (raw) => verifyJaspersCode(asString(raw.email), asString(raw.code)),
  'jaspers.signOut': () => signOut(),
  'jaspers.check': () => checkSignIn(true),
  'terms.accept': () => acceptTerms(),
  'onboarding.complete': () => completeOnboarding(),
  'workspace.create': () => createWorkspace(),
  'workspace.rename': (raw) => renameWorkspace(asString(raw.id), asString(raw.name)),
  'workspace.select': (raw) => selectWorkspace(asString(raw.id)),
  'workspace.delete': (raw) => deleteWorkspace(asString(raw.id)),
  'tab.create': (raw) => createWorkspace(raw.window === undefined ? undefined : asWindow(raw.window)),
  'tab.rename': (raw) => renameWorkspace(asString(raw.id), asString(raw.name)),
  'tab.select': (raw) => selectWorkspace(asString(raw.id)),
  'tab.archive': (raw) => archiveWorkspace(asString(raw.id)),
  'tab.restore': (raw) => restoreWorkspace(asString(raw.id)),
  'tab.deleteArchived': (raw) => deleteArchivedWorkspace(asString(raw.id)),
  'tab.delete': (raw) => deleteWorkspace(asString(raw.id)),
  'tab.color': (raw) =>
    colorWorkspace(asString(raw.id), raw.color === null || raw.color === undefined ? null : asString(raw.color)),
  'tab.reorder': (raw) => reorderWorkspaces(asString(raw.id), asFiniteNumber(raw.toIndex)),
  'tab.detach': (raw) => detachTab(asString(raw.id)),
  // An element is addressed by id alone: ids are unique across a workspace's windows, and main finds the grid.
  'element.focus': (raw) => focus(asString(raw.workspaceId), asString(raw.elementId)),
  'element.remove': (raw) => {
    const elementId = asString(raw.elementId)
    ownTile(asString(raw.workspaceId), elementId)
    removeChecked(asString(raw.workspaceId), elementId)
  },
  'loop.delete': (raw) => {
    const loop = asString(raw.loop)
    if (!LOOP_ID.test(loop)) throw new Error('loop.delete names a piece of work by its id.')
    // One that is already gone is nothing to do: another window may have deleted it a moment ago.
    deleteLoop(asString(raw.workspaceId), loop)
  },
  'room.delete': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.delete names a room by its id.')
    deleteLoop(asString(raw.workspaceId), room)
  },
  'loop.close': (raw) => {
    const loop = asString(raw.loop)
    if (!LOOP_ID.test(loop)) throw new Error('loop.close names a loop by its id.')
    closeLoop(asString(raw.workspaceId), loop)
  },
  'room.close': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.close names a room by its id.')
    closeLoop(asString(raw.workspaceId), room)
  },
  'loop.reopen': (raw) => {
    const loop = asString(raw.loop)
    if (!LOOP_ID.test(loop)) throw new Error('loop.reopen names a loop by its id.')
    reopenLoop(asString(raw.workspaceId), loop, raw.window === undefined ? undefined : asWindow(raw.window))
  },
  'room.reopen': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.reopen names a room by its id.')
    reopenLoop(asString(raw.workspaceId), room, raw.window === undefined ? undefined : asWindow(raw.window))
  },
  'room.archive': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.archive names a room by its id.')
    archiveRoom(asString(raw.workspaceId), room)
  },
  'room.archiveAllClosed': () => archiveAllClosedRooms(),
  'room.restoreArchived': (raw) => {
    const id = asString(raw.id)
    if (!LOOP_ID.test(id)) throw new Error('room.restoreArchived names a room by its id.')
    restoreArchivedRoom(id)
  },
  'room.deleteArchived': (raw) => {
    const id = asString(raw.id)
    if (!LOOP_ID.test(id)) throw new Error('room.deleteArchived names a room by its id.')
    deleteArchivedRoom(id)
  },
  'loop.rename': (raw) => {
    const loop = asString(raw.loop)
    if (!LOOP_ID.test(loop)) throw new Error('loop.rename names a loop by its id.')
    renameLoop(
      asString(raw.workspaceId),
      loop,
      asString(raw.title ?? raw.name ?? ''),
      raw.desc === undefined ? undefined : asString(raw.desc),
    )
  },
  'room.rename': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.rename names a room by its id.')
    renameLoop(
      asString(raw.workspaceId),
      room,
      asString(raw.title ?? raw.name ?? ''),
      raw.desc === undefined ? undefined : asString(raw.desc),
    )
  },
  'loop.update': (raw) => {
    const loop = asString(raw.loop)
    if (!LOOP_ID.test(loop)) throw new Error('loop.update names a loop by its id.')
    updateLoop(asString(raw.workspaceId), loop, asLoopPatch(raw))
  },
  'room.update': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.update names a room by its id.')
    updateLoop(asString(raw.workspaceId), room, asLoopPatch(raw))
  },
  'element.setMode': (raw) => {
    const workspaceId = asString(raw.workspaceId)
    const elementId = asString(raw.elementId)
    const mode = asMode(raw.mode)
    ownTile(workspaceId, elementId)
    try {
      changeMode(workspaceId, elementId, mode)
    } catch (err) {
      // A tile restored by hand with no room left for it stays minimized, and its bar has nowhere of
      // its own to say why: it is said where the app says things. Any other refusal is the caller's.
      if (!message(err).startsWith(NO_ROOM_TO_RESTORE)) throw err
      const work = loopsOf(workspaceId).list.find((one) => one.id === tileLoop(workspaceId, elementId))
      addNotice(
        'grid',
        `No room to bring ${work ? loopName(work.id) : elementId} back: free some cells on the grid, then restore it again.`,
      )
    }
  },
  'element.setZoom': (raw) => {
    ownTile(asString(raw.workspaceId), asString(raw.elementId))
    changeZoom(asString(raw.workspaceId), asString(raw.elementId), asFiniteNumber(raw.zoom))
  },
  'element.setRect': (raw) => {
    const elementId = asString(raw.elementId)
    const rect = asRect(raw.rect)
    ownTile(asString(raw.workspaceId), elementId)
    changeGridOf(asString(raw.workspaceId), elementId, (grid) => setRect(grid, elementId, rect))
  },
  'element.swap': (raw) => {
    const elementId = asString(raw.elementId)
    const otherId = asString(raw.otherId)
    ownTile(asString(raw.workspaceId), elementId)
    ownTile(asString(raw.workspaceId), otherId)
    changeGridOf(asString(raw.workspaceId), elementId, (grid) => swapElements(grid, elementId, otherId))
  },
  'element.moveAcross': (raw) => {
    const elementId = asString(raw.elementId)
    ownTile(asString(raw.workspaceId), elementId)
    moveElementAcross(asString(raw.workspaceId), elementId, asWindow(raw.window), { rect: asRect(raw.rect) })
  },
  'element.place': (raw) => {
    placeChecked(
      asString(raw.workspaceId),
      asWindow(raw.window),
      asContent(raw.content),
      optionalRecord(raw.state),
      asPlacement(raw.placement),
    )
  },
  'cells.write': (raw) => {
    const cells = asCells(raw.cells)
    changeGrid(asString(raw.workspaceId), asWindow(raw.window), (grid) => writeCells(grid, cells))
  },
  'grid.setSize': (raw) => {
    setGridSize(asString(raw.workspaceId), asGridSize(raw.size))
  },
  'panel.setState': (raw) => {
    const workspaceId = asString(raw.workspaceId)
    const panelId = asString(raw.panelId)
    const path = asPath(raw.path)
    // A tile of a teammate's room: the edit is the owner's to take, and is shown here meanwhile.
    // It is refused, before anything changes here, while the owner's terminal cannot be reached.
    const replica = replicaAt(workspaceId, panelId)
    if (replica) replicaSet(replica, path, raw.value)
    setPanelStateChecked(workspaceId, panelId, path, raw.value)
  },
  'panel.publish': (raw) => {
    publishChecked(asString(raw.workspaceId), asString(raw.panelId), asRecord(raw.output))
  },
  'panel.publishText': (raw) => {
    publishTextChecked(asString(raw.workspaceId), asString(raw.panelId), asTextOrNull(raw.text))
  },
  'panel.fail': (raw) => {
    failPanelChecked(asString(raw.workspaceId), asString(raw.panelId), asString(raw.error))
  },
  'panel.refresh': async (raw) => {
    const workspaceId = asString(raw.workspaceId)
    const panelId = asString(raw.panelId)
    // A teammate's room fetches on its owner's terminal: what it fetched comes back with the room.
    const replica = replicaAt(workspaceId, panelId)
    if (replica) await replicaRefresh(replica)
    refreshChecked(workspaceId, panelId)
  },
  'plugin.setSecret': (raw) => setSecret(asString(raw.plugin), asString(raw.key), asString(raw.value)),
  'plugin.authorizeSecret': (raw) =>
    authorizePluginSecret(
      asString(raw.plugin),
      asString(raw.key),
      typeof raw.clientId === 'string' ? raw.clientId : undefined,
    ),
  'plugin.clearSecret': (raw) => clearPluginSecret(asString(raw.plugin), asString(raw.key)),
  'plugin.remove': (raw) => removeInstalled(asString(raw.id)),
  'plugins.setAutoUpdate': (raw) => setPluginAutoUpdate(asBoolean(raw.enabled)),
  'plugins.checkUpdates': () => checkInstalledPluginUpdates({ manual: true }),
  'sourceApproval.remove': (raw) => removeSourceApproval(asString(raw.id)),
  'proMode.set': (raw) => setProMode(raw['proMode']),
  'eye.set': (raw) => setEye(raw['eye']),
  // A frame of every window and a file written, so it is waited for: the popover says when it is sent.
  'eye.feedback': async (raw) => {
    await sendFeedback(readFeedbackText(raw['text']), knownSecrets())
  },
  'skill.setEnabled': (raw) => setSkillEnabled(asString(raw.id), asBoolean(raw.enabled)),
  'skill.remove': (raw) => removeSkill(asString(raw.id)),
  // Both of these take as long as a server does to answer, so they are started, not waited for.
  'connection.authorize': (raw) => {
    const id = asString(raw.id)
    void authorize(id).catch((err: unknown) => console.warn('[oauth]', message(err)))
  },
  'connection.allowApps': (raw) => allowApps(asString(raw.id)),
  'connection.reconnect': (raw) => {
    const id = asString(raw.id)
    void connect(id).catch((err: unknown) => console.warn('[mcp]', message(err)))
  },
  'secret.request': (raw) => {
    requestSecret(asString(raw.plugin), asString(raw.key))
  },
  'secret.dismiss': (raw) => dismissSecretRequest(asPlace(raw['place'])),
  'inbox.read': (raw) =>
    readInbox(Array.isArray(raw['ids']) ? raw['ids'].filter((id): id is number => typeof id === 'number') : []),
  'notice.dismiss': (raw) => dismissNotice(asString(raw.id)),
  'task.schedule': (raw) => {
    scheduleTask(asTaskInput(raw.input))
  },
  'task.update': (raw) => {
    updateTask(asString(raw.id), asTaskPatch(raw.patch))
  },
  'task.setEnabled': (raw) => {
    setTaskEnabled(asString(raw.id), asBoolean(raw.enabled))
  },
  'task.remove': (raw) => cancelTask(asString(raw.id)),
  // A run takes as long as its tool or the orchestrator does, so it is started, not waited for.
  'task.run': (raw) => runTaskNow(asString(raw.id)),
  'task.markRead': (raw) => markTaskRunsRead(asString(raw.id)),
  'task.clearNote': (raw) => clearTaskMemoryNote(asString(raw.id)),
  'background.setOpenAtLogin': (raw) => setOpenAtLogin(asBoolean(raw.enabled)),
  'updates.check': () => checkForUpdates(),
  'updates.install': () => installUpdate(),
  'budget.set': (raw) => setBudget(raw),
  'theme.set': (raw) => setTheme(raw),
  'question.answer': (raw) => questions.answer(String(raw['id'] ?? ''), String(raw['answer'] ?? '')),
  'question.seen': (raw) => seenQuestion(String(raw['id'] ?? '')),
  'window.open': () => {
    openWindow()
  },
  'window.allScreens': () => allScreensWithNotice(),
  'window.oneScreen': () => oneScreenOrNotice(),
  'collab.setProfile': (raw) => setCollabProfile(asString(raw.firstName), asString(raw.lastName)),
  'collab.invite': (raw) =>
    inviteTeammate(asString(raw.email), {
      firstName: typeof raw.firstName === 'string' ? raw.firstName : undefined,
      lastName: typeof raw.lastName === 'string' ? raw.lastName : undefined,
    }),
  'collab.accept': (raw) => acceptTeammateInvite(asString(raw.invite)),
  'collab.decline': (raw) => declineTeammateInvite(asString(raw.invite)),
  'collab.removeTeammate': (raw) => removeTeammate(asString(raw.accountId)),
  'collab.startChat': async (raw) => {
    await startTeammateChat(asString(raw.accountId), typeof raw.workspaceId === 'string' ? raw.workspaceId : undefined)
  },
  'room.share': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.share names a room by its id.')
    return shareRoom(asString(raw.workspaceId), room, asStringArray(raw.members))
  },
  // Its owner stops sharing it; a teammate leaves it, and it goes from this terminal.
  'room.unshare': (raw) => {
    const room = asString(raw.room)
    if (!LOOP_ID.test(room)) throw new Error('room.unshare names a room by its id.')
    const loop = loopsOf(asString(raw.workspaceId)).list.find((one) => one.id === room)
    if (!loop?.shareId) return
    return loop.replica ? leaveShare(loop.shareId) : stopSharing(loop.shareId)
  },
  'tab.share': (raw) => shareTab(asString(raw.id), asStringArray(raw.members)),
  'tab.unshare': (raw) => {
    const tab = getState().workspaces.find((one) => one.id === asString(raw.id))
    if (!tab?.shareId) return
    return tab.replica ? leaveShare(tab.shareId) : stopSharing(tab.shareId)
  },
}

/** Applies an action from the renderer. Anything malformed throws, with a message for the user. */
/** Most actions apply at once; the few that take longer (removing a plugin) resolve when done. */
export function dispatch(raw: unknown): void | Promise<void> {
  if (!isRecord(raw) || typeof raw.type !== 'string') throw new Error('Malformed action.')
  if (!Object.hasOwn(HANDLERS, raw.type)) throw new Error(`Unknown action "${raw.type}".`)
  return HANDLERS[raw.type as Action['type']](raw)
}

/**
 * All the screens, saying so when windows were left over: with more windows open than displays, the
 * ones without a display stay open rather than closing with their grids, and the menu has nowhere of
 * its own to say that.
 */
export function allScreensWithNotice(): void {
  const note = surplusNote(useAllScreens().surplus)
  if (note) addNotice('windows', note)
}

/**
 * Back to one window, with a refusal said where the app says things. Going back moves the other
 * windows' elements into the main window's grid and throws instead when something cannot be moved, and
 * neither the menu bar nor the workspace menu has anywhere of its own to show that message; the
 * assistant's tool calls `useOneScreen` directly, so the model still gets the error it can act on.
 */
export function oneScreenOrNotice(): void {
  try {
    useOneScreen()
  } catch (error) {
    addNotice('windows', message(error))
  }
}

// Secrets. The value arrives once, is sealed at once under its plugin, and is never read back out to
// anyone but the transport that needs it. Nothing here, and nothing it throws, may quote the value.

export function setSecret(plugin: string, key: string, value: string): void {
  const info = getState().plugins[plugin]
  if (!info) throw new Error(`Unknown plugin ${plugin}.`)
  if (!info.secrets.some((s) => s.key === key)) throw new Error(`${plugin} does not ask for a secret named ${key}.`)
  if (!value.trim()) throw new Error('Paste the value first.')
  const sealed = seal(value.trim())
  update((state) => {
    const current = state.plugins[plugin]
    return {
      ...state,
      secrets: { ...state.secrets, [plugin]: { ...state.secrets[plugin], [key]: sealed } },
      plugins: current
        ? {
            ...state.plugins,
            [plugin]: { ...current, secrets: current.secrets.map((s) => (s.key === key ? { ...s, set: true } : s)) },
          }
        : state.plugins,
      // The fields that asked for this value close with it.
      secretRequests: state.secretRequests.filter((one) => one.plugin !== plugin || one.key !== key),
    }
  })
  for (const { id } of referring(plugin, key))
    void connect(id).catch((err: unknown) => console.warn('[mcp]', message(err)))
}

/** The plugin's connections that carry ${secret:KEY} for this key (or OAuth connections that can fall back to `token`): the ones a value for it changes. */
function referring(plugin: string, key: string): { id: string }[] {
  return connectionsOf(plugin).filter(
    ({ spec }) => secretRefs(spec).includes(key) || (key === 'token' && spec.auth === 'oauth'),
  )
}

/**
 * Opens the secure field for one secret: the standard way a credential is collected. The assistant
 * calls this through set_secret when a connection is needs-secret, and askForMissingSecret calls it
 * for a view's source run, a plugin's model, or a task that reached one without its key, which is how
 * the user is asked when nothing thought to, as askForUnsetKey does for a plugin's own source the
 * assistant is about to run; either way the value goes from the field straight to setSecret, never
 * through the model.
 */
export function requestSecret(plugin: string, key: string): SecretRequest {
  const info = getState().plugins[plugin]
  if (!info) throw new Error(`Unknown plugin ${plugin}.`)
  const secret = info.secrets.find((s) => s.key === key)
  if (!secret) throw new Error(`${plugin} does not ask for a secret named ${key}.`)
  const place = here()
  const request: SecretRequest = { plugin, key, label: secret.label, ...(place ? { place } : {}) }
  // A place asks for one key at a time: this takes the place of whatever it was asking for.
  update((state) => ({
    ...state,
    secretRequests: [...state.secretRequests.filter((one) => !samePlace(one.place, place)), request],
  }))
  return request
}

/** Closes a place's key field unanswered: the tile's named, or the global box's. */
export function dismissSecretRequest(place?: Place): void {
  update((state) =>
    askedIn(state.secretRequests, place)
      ? { ...state, secretRequests: state.secretRequests.filter((one) => !samePlace(one.place, place)) }
      : state,
  )
}

/** How long a set_secret call waits for the user before handing the turn back. */
const SECRET_WAIT_MS = 10 * 60_000

/**
 * Resolves once the user has answered a secret request and every connection that refers to the key
 * has settled, or has cancelled, or the wait ran out. The assistant's run stays in flight meanwhile,
 * so it picks the request back up as soon as the key is in instead of ending on "fill in the field".
 */
export function waitForSecret(
  plugin: string,
  key: string,
  timeoutMs = SECRET_WAIT_MS,
): Promise<SecretProgress | { kind: 'timeout' }> {
  const ids = referring(plugin, key).map((c) => c.id)
  // The field this call opened is the one in its own place.
  const place = askingIn.getStore()
  return new Promise((resolve) => {
    const check = (): boolean => {
      const state = getState()
      const open = askedIn(state.secretRequests, place)
      const progress = secretProgress(
        {
          requestOpen: open?.plugin === plugin && open.key === key,
          saved: typeof state.secrets[plugin]?.[key] === 'string',
          connections: state.plugins[plugin]
            ? ids.flatMap((id) => (state.connections[id] ? [state.connections[id]!] : []))
            : null,
        },
        key,
      )
      if (progress.kind === 'waiting') return false
      finish(progress)
      return true
    }
    const finish = (outcome: SecretProgress | { kind: 'timeout' }): void => {
      clearTimeout(timer)
      stop()
      resolve(outcome)
    }
    const stop = subscribe(() => void check())
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    check()
  })
}

/** Set for the length of work nobody is there to answer a key field for: a scheduled task's run. */
const unattended = new AsyncLocalStorage<true>()

/** Set for the length of a loop's run: what it asks is asked in its frame. Unset, the global box asks. */
const askingIn = new AsyncLocalStorage<Place>()

/** Runs work whose questions and key asks belong in a tile: a loop's own run. */
export function asksFor<T>(place: Place, work: () => Promise<T>): Promise<T> {
  return askingIn.run(place, work)
}

/** The tile the caller's asks show in, or none for the global box. */
function here(): Place | undefined {
  return askingIn.getStore()
}

/**
 * Runs work nobody is there to answer a key field for, a scheduled task's run: a call anywhere under it
 * on a connection missing its key fails at once instead of opening the field and waiting ten minutes.
 * It holds for the work's own calls only, so a view the user has open still asks meanwhile.
 */
export function withoutSecretPrompts<T>(work: () => Promise<T>): Promise<T> {
  return unattended.run(true, work)
}

/** How long a closed key field keeps calls from opening it again, so a run of calls cannot reopen it at once. */
const DECLINED_HOLD_MS = 60_000
const declined = new Map<string, number>()

/**
 * Before a call on a connection that is missing a key: opens the secure field and waits, as set_secret
 * does, so the user is asked whoever made the call, a view or a plugin's model as much as the
 * assistant. Returns when nothing is missing or once the key is saved, and the call then says for
 * itself whether the connection came up; throws, in words for the user, when the field was closed or
 * went unanswered. A field closed in the last minute is not opened again by a call.
 */
export async function askForMissingSecret(id: string): Promise<void> {
  const info = getState().connections[id]
  const key = info?.status === 'needs-secret' ? info.missing[0] : undefined
  if (!info || !key) return
  const label = getState().plugins[info.plugin]?.secrets.find((s) => s.key === key)?.label ?? key
  const unmet = whyUnmet(`connection_unavailable: ${id}`, label, await askForKey(info.plugin, key))
  if (unmet) throw new Error(unmet)
}

/**
 * Before the assistant runs a plugin's own source: a key the plugin declares, not as optional, and has not been given is
 * asked for first, where the run is, and the run waits for it, as a call on a connection does. Run
 * without it the source fails on its first request, in words written for the assistant, and what it
 * began fails with it: a job, and the record of one that its view then shows. So the source is not run
 * until the key is in, and the call says why in the words a connection's does: the field was closed,
 * it went unanswered, or nobody was there to answer one.
 */
export async function askForUnsetKey(plugin: string): Promise<void> {
  const unset = unsetRequiredSecret(getState().plugins[plugin]?.secrets ?? [])
  if (!unset) return
  const unmet = whyUnmet(plugin, unset.label, await askForKey(plugin, unset.key))
  if (unmet) throw new Error(unmet)
}

/** Why a call that waited on a key does not go ahead, in words for whoever made it, or nothing once the key is saved. */
function whyUnmet(what: string, label: string, asked: Asked): string | null {
  if (asked === 'unattended')
    return `${what} needs its ${label}; a scheduled task cannot ask for it. Add it in Settings under Plugins.`
  if (asked === 'closed')
    return `${what} needs its ${label}, and the field asking for it was closed. Add it in Settings under Plugins.`
  if (asked === 'unanswered') return `${what} is still waiting for its ${label}; the field asking for it is open.`
  return null
}

/** How asking for a key ended: saved, its field closed, still open when the wait ran out, or never asked, with nobody there to answer. */
type Asked = 'saved' | 'closed' | 'unanswered' | 'unattended'

/**
 * Asks for one key of a plugin where the caller is, and waits: the secure field is opened there unless
 * it is already up for this key. Work nobody is there for opens none, and a field closed in the last
 * minute is not opened again.
 */
async function askForKey(plugin: string, key: string): Promise<Asked> {
  if (unattended.getStore()) return 'unattended'
  const name = `${plugin}/${key}`
  if (Date.now() - (declined.get(name) ?? Number.NEGATIVE_INFINITY) < DECLINED_HOLD_MS) return 'closed'
  const open = askedIn(getState().secretRequests, here())
  if (open?.plugin !== plugin || open.key !== key) requestSecret(plugin, key)
  const outcome = await waitForSecret(plugin, key)
  if (outcome.kind === 'cancelled') {
    declined.set(name, Date.now())
    return 'closed'
  }
  return outcome.kind === 'timeout' ? 'unanswered' : 'saved'
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Providers and onboarding.

/** The questions the assistant is waiting on, and what of them is on screen, which the tree shows. */
const questions = createQuestions((heads) => update((state) => ({ ...state, questions: heads })))

/** A tile's box says it has drawn a question: the log records that the user had it in front of them. */
function seenQuestion(id: string): void {
  if (questions.seen(id)) console.log(`[ask] ${id} drawn in its tile`)
}

/** Answers a question the assistant is waiting on, or closes it when `answer` is empty. */
export function answerQuestion(id: string, answer: string): void {
  questions.answer(id, answer)
}

/**
 * Asks the user something and waits. The same shape as a key being asked for: main puts the
 * question in the tree, the composer shows it where the key field appears, and the tool call sits
 * here until it is answered, dismissed, or the run is stopped. A task's run has no tool for asking a
 * question of its own, `TASK_EXCLUDED_TOOLS` leaves it out, and reaches this only for a command
 * nobody allowed the task: with nobody there the ten minutes pass, which is a refusal.
 *
 * The user's requests run side by side, and that task's run can ask while one of them has a question
 * up. The user reads one at a time in a place, so a question asked while another is up there waits
 * behind it (`utils/questions.ts`). `about` is the
 * request it came from, for the user to tell whose it is; whoever asks says so when it needs saying.
 *
 * `code` is text the question is about, shown as written and in full: a shell script to approve goes
 * there rather than into `text`, which is one sentence and is shortened by the tool that asks it.
 */
export function askUser(
  text: string,
  choices: string[],
  signal?: AbortSignal,
  code?: string,
  about?: string,
): Promise<string | null> {
  return askUserFor(text, choices, signal, code, about).then((one) => one.answer)
}

/** As `askUser`, and says why there is no answer when there is none: closed, timed out, or stopped. */
export function askUserFor(
  text: string,
  choices: string[],
  signal?: AbortSignal,
  code?: string,
  about?: string,
): Promise<Asking> {
  const place = here()
  console.log(`[ask] ${text}`)
  return questions.askFor(
    { text, choices, ...(code ? { code } : {}), ...(about ? { about } : {}), ...(place ? { place } : {}) },
    signal,
    // A run on a task's limits has nobody at it: its question does not wait to be looked at.
    unattended.getStore() === true,
  )
}

/** Marks notifications read; no ids means all of them. The badge follows from what the store says. */
function readInbox(ids: number[]): Promise<void> {
  return markRead(ids).then(setUnread)
}

function setPluginAutoUpdate(enabled: boolean): void {
  const was = getState().pluginAutoUpdate
  if (was === enabled) return
  update((state) => (state.pluginAutoUpdate === enabled ? state : { ...state, pluginAutoUpdate: enabled }))
  if (enabled) void checkInstalledPluginUpdates({ force: true }).catch(() => undefined)
}

/** The day's cap on work that runs on its own. Checked here, since the renderer only suggests it. */
function setTheme(raw: Record<string, unknown>): void {
  const theme = raw['theme']
  if (!isTheme(theme)) throw new Error('A theme is system, light, or dark.')
  update((state) => (state.theme === theme ? state : { ...state, theme }))
}

/**
 * Pro mode, or one of its limits. What arrives is merged into what is there and read through the
 * shared reader, so a malformed value falls back to the safe one rather than becoming permissive.
 * Only the renderer's own Settings pane dispatches this: no tool can reach it.
 */
function setProMode(raw: unknown): void {
  if (!isRecord(raw)) throw new Error('proMode is an object of the settings to change.')
  update((state) => ({ ...state, proMode: readProMode({ ...state.proMode, ...raw }) }))
}

/**
 * Eye's settings: recording, the interval, the endpoint, and whether the first-run question has been
 * answered. Read through the shared reader, as pro mode is, so nothing malformed can turn recording
 * on. `asked` only ever goes true: the question is asked once, and
 * a later change must not bring the modal back. Nothing here is reachable from a tool.
 */
function setEye(raw: unknown): void {
  if (!isRecord(raw)) throw new Error('eye is an object of the settings to change.')
  const disabled = eyeDisabledByEnv(process.env)
  if (disabled && raw['recording'] === true) {
    throw new Error('Jaspers Eye is disabled by JASPERS_EYE_DISABLED.')
  }
  update((state) => {
    const consent = raw['asked'] === true || 'recording' in raw ? EYE_CONSENT : state.eye.consent
    const recording = disabled ? false : 'recording' in raw ? raw['recording'] === true : state.eye.recording
    const stored = readEye({ recording, consent, install: state.eye.install })
    return { ...state, eye: { ...state.eye, recording: stored.recording, consent } }
  })
}

function setBudget(raw: Record<string, unknown>): void {
  const dailyTokens = readBudget(raw['dailyTokens'])
  update((state) => ({ ...state, budgets: { ...state.budgets, dailyTokens } }))
}

export function setProvider(kind: ProviderKind, raw: ProviderInput): void {
  const provider = findProvider(kind, raw.providerId)
  const viaJaspers = provider !== undefined && signsIn(provider)
  const input = {
    providerId: raw.providerId,
    baseUrl: viaJaspers ? provider.baseUrl : normalizeBaseUrl(raw.baseUrl),
    model: viaJaspers ? provider.model : raw.model.trim(),
    token: raw.token.trim(),
  }
  // A fast model is a language model's, named by its user. Jaspers picks its own, read from the
  // registry as its model is, and a voice or a search has none.
  const fastModel = kind === 'llm' && !viaJaspers ? (raw.fastModel ?? '').trim() : ''
  const previous = getState()[kind]
  const kept = previous && previous.providerId === input.providerId ? previous.token : null
  const isSignedIn = signedIn()
  const error = validateProviderInput(kind, input, { savedToken: kept !== null, signedIn: isSignedIn })
  if (error) throw new Error(error)
  // The Jaspers provider's credential is the sign-in: no key is kept for it, pasted or saved.
  const token = viaJaspers ? null : input.token ? seal(input.token) : kept
  const stored = {
    providerId: input.providerId,
    baseUrl: input.baseUrl,
    model: input.model,
    ...(fastModel ? { fastModel } : {}),
    token,
  }
  update((state) =>
    kind === 'llm'
      ? {
          ...state,
          llm: stored,
          voice: voiceWith(stored, state.voice, isSignedIn),
          search: searchWith(stored, state.search, isSignedIn),
          jaspers:
            !viaJaspers && !isSignedIn && state.jaspers.reason !== null
              ? { ...state.jaspers, reason: null }
              : state.jaspers,
        }
      : { ...state, [kind]: stored },
  )
}

/**
 * Signs in with Jaspers, then sets Jaspers up as the provider for every kind the user has none for:
 * the model, voice, and web search in one step for a new user, and nothing for a user whose
 * providers are already chosen, whose choices stay. During setup it also installs the Research
 * Agents plugin, in the background, as setup's sign-in box says it will.
 */
function finishJaspersSignIn(): void {
  acceptTerms()
  update((state) => {
    const { llm, voice, search } = withJaspersWhereNone(state)
    if (llm === state.llm && voice === state.voice && search === state.search) return state
    return { ...state, llm, voice, search }
  })
  // Signing in during first-run setup installs Jaspers Research in the background and enters the workspace directly.
  if (!getState().onboardingComplete) {
    void installDefaultsForSignUp()
    completeOnboarding()
  }
}

export async function signInWithJaspers(): Promise<void> {
  await signIn()
  finishJaspersSignIn()
}

export async function sendJaspersCode(email: string): Promise<void> {
  await sendCode(email)
}

export async function verifyJaspersCode(email: string, code: string): Promise<void> {
  await verifyCode(email, code)
  finishJaspersSignIn()
}

export function acceptTerms(): void {
  update((state) =>
    state.termsAccepted && state.acceptedTerms === state.termsText
      ? state
      : { ...state, termsAccepted: true, acceptedTerms: state.termsText },
  )
}

export function completeOnboarding(): void {
  const current = getState()
  if (!current.llm) throw new Error('Pick a language model provider first.')
  const resolved = Intl.DateTimeFormat().resolvedOptions()
  const nextEye = defaultEyeForSetup({
    providerId: current.llm.providerId,
    existingConsent: current.eye.consent,
    existingRecording: current.eye.recording,
    disabledByEnv: eyeDisabledByEnv(process.env),
    timeZone: resolved.timeZone,
    locale: resolved.locale,
  })
  update((state) => ({
    ...state,
    onboardingComplete: true,
    eye: { ...state.eye, recording: nextEye.recording, consent: nextEye.consent },
  }))
}

// Tabs (Workspaces).

/** "Tab N", N the lowest no tab is named after, since a closed one leaves a gap. */
function newWorkspace(workspaces: Workspace[]): Workspace {
  const names = new Set(workspaces.map((w) => w.name))
  let n = 1
  while (names.has(`Tab ${n}`) || names.has(`Workspace ${n}`)) n++
  return { id: randomUUID(), name: `Tab ${n}` }
}

/** Adds "Tab N" with an empty grid per open window and makes it current. */
export function createWorkspace(targetWindow?: number): void {
  update((state) => {
    const workspace: Workspace = {
      ...newWorkspace(state.workspaces),
      ...(targetWindow && targetWindow > MAIN_WINDOW ? { window: targetWindow } : {}),
    }
    const seq = globalSeq(state.loops, state.archivedWorkspaces, state.archivedRooms, state.loopSeq)
    return {
      ...state,
      workspaces: [...state.workspaces, workspace],
      currentWorkspaceId: targetWindow && targetWindow > MAIN_WINDOW ? state.currentWorkspaceId : workspace.id,
      grids: { ...state.grids, [workspace.id]: withWindows({}, state.windows, state.gridSize) },
      loops: { ...state.loops, [workspace.id]: { seq, list: [] } },
      loopSeq: seq,
    }
  })
}

/** Detaches a tab into a second Terminal window titled "Terminal (copy)" containing that single tab. */
export function detachTab(id: string): void {
  const state = getState()
  const target = state.workspaces.find((w) => w.id === id)
  if (!target) throw new Error('Unknown tab.')
  const sourceWindow = target.window ?? MAIN_WINDOW
  const tabsInSourceWindow = state.workspaces.filter((w) => (w.window ?? MAIN_WINDOW) === sourceWindow)
  if (tabsInSourceWindow.length <= 1) {
    throw new Error('The last tab in a window cannot be detached.')
  }
  const winNumber = openWindow(undefined, id)
  update((current) => {
    const workspaces = current.workspaces.map((w) => (w.id === id ? { ...w, window: winNumber } : w))
    const remainingMain = workspaces.filter((w) => (w.window ?? MAIN_WINDOW) === MAIN_WINDOW)
    const nextCurrentId =
      current.currentWorkspaceId === id && remainingMain.length > 0 ? remainingMain[0]!.id : current.currentWorkspaceId
    return {
      ...current,
      workspaces,
      currentWorkspaceId: nextCurrentId,
    }
  })
}

export function renameWorkspace(id: string, rawName: string): void {
  ownTabStyle(id)
  const name = rawName.trim()
  if (!name || name.length > WORKSPACE_NAME_MAX) {
    throw new Error(`Tab names are 1 to ${WORKSPACE_NAME_MAX} characters.`)
  }
  update((state) => {
    if (!state.workspaces.some((w) => w.id === id)) throw new Error('Unknown tab.')
    return { ...state, workspaces: state.workspaces.map((w) => (w.id === id ? { ...w, name } : w)) }
  })
}

export function colorWorkspace(id: string, rawColor: string | null): void {
  ownTabStyle(id)
  const color = rawColor === null ? null : rawColor.trim().toLowerCase()
  if (color !== null && !isTabColor(color)) {
    throw new Error('Choose a color from the 32-color palette, or null for default grayscale.')
  }
  update((state) => {
    if (!state.workspaces.some((w) => w.id === id)) throw new Error('Unknown tab.')
    return {
      ...state,
      workspaces: state.workspaces.map((w) => {
        if (w.id !== id) return w
        const { color: _prev, ...rest } = w
        return color ? { ...rest, color } : rest
      }),
    }
  })
}

export function reorderWorkspaces(id: string, toIndex: number): void {
  update((state) => {
    if (!state.workspaces.some((w) => w.id === id)) throw new Error('Unknown tab.')
    const workspaces = reorderTabs(state.workspaces, id, toIndex)
    return workspaces === state.workspaces ? state : { ...state, workspaces }
  })
}

export function selectWorkspace(id: string): void {
  update((state) => {
    if (!state.workspaces.some((w) => w.id === id)) throw new Error('Unknown tab.')
    return state.currentWorkspaceId === id ? state : { ...state, currentWorkspaceId: id }
  })
}

function stripShareIdsFromLoops(loops: Loops): Loops {
  const clear = (loop: Loop): Loop => {
    if (!loop.shareId) return loop
    const { shareId: _was, ...plain } = loop
    return plain
  }
  const list = loops.list.map(clear)
  const closed = loops.closed?.map((one) => ({ ...one, loop: clear(one.loop) }))
  return closed && closed.length > 0 ? { ...loops, list, closed } : { seq: loops.seq, list }
}

/**
 * Shelves an owned tab into Settings > Archive: stops its active room runs, plugin jobs, and
 * sharing, persists its full grids, rooms, views, and paused tasks (including cross-tab tasks
 * targeting its rooms) to disk, and removes it from the active tab bar. Archiving the last owned
 * tab in the main window opens a fresh blank tab in its place.
 */
export function archiveWorkspace(id: string): void {
  const initial = getState()
  const refusal = canArchiveTab(initial.workspaces, id)
  if (refusal) throw new Error(refusal)
  const target = initial.workspaces.find((one) => one.id === id)!
  const tabGrids = initial.grids[id] ?? {}
  const tabLoops = stripShareIdsFromLoops(initial.loops[id] ?? NO_LOOPS)
  const tabRoomIds = roomIdsOfLoops(tabLoops)
  const tabTasks = tasksForArchivedTab(initial.tasks, id, tabRoomIds)
  if (tabTasks.some((t) => t.running)) {
    const why = 'A task of this tab is running.'
    addNotice('tabs', `Cannot archive tab: ${why}`)
    throw new Error(why)
  }
  const shareIds = new Set<string>()
  if (target.shareId) shareIds.add(target.shareId)
  for (const room of initial.loops[id]?.list ?? []) {
    if (room.shareId && !room.replica) shareIds.add(room.shareId)
  }
  const now = Date.now()
  const summary = summarizeArchivedWorkspace(target, tabGrids, tabLoops, tabTasks, now)
  // Persist the exact archived snapshot to disk before mutating state so `update()` stays pure
  // and the saved workspace.json always matches the archive summary in state.json.
  writeArchivedWorkspace(id, tabGrids, tabLoops, tabTasks)
  for (const shareId of shareIds) void stopSharing(shareId).catch(() => undefined)
  void abortWorkspaceJobs(id, 'Tab archived.').catch(() => undefined)
  const archivedTaskIdSet = new Set(tabTasks.map((t) => t.id))
  update((state) => {
    const check = canArchiveTab(state.workspaces, id)
    if (check) throw new Error(check)
    const remainingTasks = tabTasks.length > 0 ? state.tasks.filter((t) => !archivedTaskIdSet.has(t.id)) : state.tasks
    let workspaces = state.workspaces.filter((w) => w.id !== id)
    const grids = { ...state.grids }
    delete grids[id]
    const loops = { ...state.loops }
    delete loops[id]
    const archivedWorkspaces = [summary, ...state.archivedWorkspaces.filter((w) => w.id !== id)]
    const loopSeq = globalSeq(loops, archivedWorkspaces, state.archivedRooms, state.loopSeq)
    let nextCurrentId = nextCurrentAfterArchive(state.workspaces, id, state.currentWorkspaceId)
    const hasOwnedMain = workspaces.some((w) => !w.replica && (w.window ?? MAIN_WINDOW) === MAIN_WINDOW)
    if (!hasOwnedMain) {
      const fresh = newWorkspace(workspaces)
      workspaces = [...workspaces, fresh]
      grids[fresh.id] = withWindows({}, state.windows, state.gridSize)
      loops[fresh.id] = { seq: loopSeq, list: [] }
      nextCurrentId = fresh.id
    }
    const secretRequests = state.secretRequests.filter((one) => one.place?.workspaceId !== id)
    const welcome = state.welcome?.workspaceId === id ? null : state.welcome
    let taskUnread = state.taskUnread
    if (tabTasks.length > 0 && Object.keys(state.taskUnread).length > 0) {
      const nextUnread = { ...state.taskUnread }
      let unreadChanged = false
      for (const task of tabTasks) {
        if (task.id in nextUnread) {
          delete nextUnread[task.id]
          unreadChanged = true
        }
      }
      if (unreadChanged) taskUnread = nextUnread
    }
    return {
      ...state,
      workspaces,
      archivedWorkspaces,
      currentWorkspaceId: nextCurrentId,
      grids,
      loops,
      loopSeq,
      tasks: remainingTasks,
      taskUnread,
      secretRequests,
      welcome,
    }
  })
}

/**
 * Restores an archived tab back to the bottom tab bar with its full grids, rooms, views, color,
 * and scheduled tasks intact, and selects it as the active tab.
 */
export function restoreWorkspace(id: string): void {
  const initial = getState()
  const archived = initial.archivedWorkspaces.find((w) => w.id === id)
  if (!archived) throw new Error('Unknown archived tab.')
  const stored = readArchivedWorkspace(id, initial.windows, initial.gridSize)
  update((state) => {
    const entry = state.archivedWorkspaces.find((w) => w.id === id)
    if (!entry) return state
    const restoredTab: Workspace = {
      id: entry.id,
      name: entry.name,
      ...(entry.color ? { color: entry.color } : {}),
    }
    const workspaces = [...state.workspaces, restoredTab]
    const nextArchived = state.archivedWorkspaces.filter((w) => w.id !== id)
    const seq = Math.max(stored.loops.seq, globalSeq(state.loops, nextArchived, state.archivedRooms, state.loopSeq))
    const rawGrids = { ...state.grids, [entry.id]: stored.grids }
    const rawLoops = { ...state.loops, [entry.id]: { ...stored.loops, seq } }
    const unified = unifyTabRooms(workspaces, rawGrids, rawLoops)
    const activeIds = new Set(workspaces.map((w) => w.id))
    const tasks = restoreArchivedTasks(stored.tasks, state.tasks, entry.id, Date.now(), activeIds)
    const loopSeq = globalSeq(unified.loops, nextArchived, state.archivedRooms, Math.max(state.loopSeq, seq))
    return {
      ...state,
      workspaces,
      archivedWorkspaces: nextArchived,
      currentWorkspaceId: entry.id,
      grids: unified.grids,
      loops: unified.loops,
      loopSeq,
      tasks,
    }
  })
}

/**
 * Permanently deletes an archived tab: removes it from Settings > Archive, cleans up its workspace
 * directory on disk, forgets its rooms' conversation threads (via `watchLoops`), and purges its
 * archived tasks' store data.
 */
export function deleteArchivedWorkspace(id: string): void {
  let taskIdsToForget: string[] = []
  update((state) => {
    const entry = state.archivedWorkspaces.find((w) => w.id === id)
    if (!entry) throw new Error('Unknown archived tab.')
    taskIdsToForget = entry.taskIds
    const loopSeq = globalSeq(state.loops, state.archivedWorkspaces, state.archivedRooms, state.loopSeq)
    return {
      ...state,
      loopSeq,
      archivedWorkspaces: state.archivedWorkspaces.filter((w) => w.id !== id),
    }
  })
  for (const taskId of taskIdsToForget) void forgetTaskData(taskId)
  void forgetWorkspaceRuns(id)
}

/**
 * Directly deletes a tab for good: removes the tab, its rooms (and their conversations via
 * `watchLoops`), its tasks, its plugin jobs, and its stored runs rather than spilling ghost rooms
 * or tasks onto another active tab. Use Archive to keep a tab and its rooms/tasks recoverable.
 */
export function deleteWorkspace(id: string): void {
  const initial = getState()
  const tab = initial.workspaces.find((one) => one.id === id)
  if (tab?.shareId && tab.replica) {
    // A teammate's tab is left, not closed: it goes from this terminal when the server has let go of it.
    void leaveShare(tab.shareId).catch((err: unknown) => addNotice('collab', message(err)))
    return
  }
  const shareIds = new Set<string>()
  if (tab?.shareId) shareIds.add(tab.shareId)
  for (const room of initial.loops[id]?.list ?? []) {
    if (room.shareId && !room.replica) shareIds.add(room.shareId)
  }
  let taskIdsToForget: string[] = []
  update((state) => {
    const index = state.workspaces.findIndex((w) => w.id === id)
    if (index < 0) throw new Error('Unknown tab.')
    const fallbackId = archiveTargetTabId(state.workspaces, id)
    if (!fallbackId) throw new Error('The last tab cannot be closed.')
    const closingLoops = state.loops[id] ?? NO_LOOPS
    const closingRoomIds = roomIdsOfLoops(closingLoops)
    const deletingTasks = tasksForArchivedTab(state.tasks, id, closingRoomIds)
    if (deletingTasks.some((t) => t.running)) throw new Error('A task of this tab is running.')
    const deletingTaskIds = new Set(deletingTasks.map((t) => t.id))
    taskIdsToForget = [...deletingTaskIds]
    const loopSeq = globalSeq(state.loops, state.archivedWorkspaces, state.archivedRooms, state.loopSeq)
    const workspaces = state.workspaces.filter((w) => w.id !== id)
    const nextCurrentId = workspaces[Math.min(index, workspaces.length - 1)]!.id
    const grids = { ...state.grids }
    delete grids[id]
    const loops = { ...state.loops }
    delete loops[id]
    const tasks = deletingTasks.length > 0 ? state.tasks.filter((t) => !deletingTaskIds.has(t.id)) : state.tasks
    let taskUnread = state.taskUnread
    if (deletingTasks.length > 0 && Object.keys(state.taskUnread).length > 0) {
      const nextUnread = { ...state.taskUnread }
      let unreadChanged = false
      for (const taskId of deletingTaskIds) {
        if (taskId in nextUnread) {
          delete nextUnread[taskId]
          unreadChanged = true
        }
      }
      if (unreadChanged) taskUnread = nextUnread
    }
    const secretRequests = state.secretRequests.filter((one) => one.place?.workspaceId !== id)
    const welcome = state.welcome?.workspaceId === id ? null : state.welcome
    return {
      ...state,
      workspaces,
      currentWorkspaceId: state.currentWorkspaceId === id ? nextCurrentId : state.currentWorkspaceId,
      grids,
      loops,
      loopSeq,
      tasks,
      taskUnread,
      secretRequests,
      welcome,
    }
  })
  for (const shareId of shareIds) void stopSharing(shareId).catch(() => undefined)
  void abortWorkspaceJobs(id, 'Tab deleted.').catch(() => undefined)
  for (const taskId of taskIdsToForget) void forgetTaskData(taskId)
  void forgetWorkspaceRuns(id)
}

/**
 * Shelves one owned room (open or closed) into Settings > Archive: removes it from Rooms and the
 * grid, pauses and hides its tasks, preserves its conversation thread on disk, and hides it from
 * the agent until restored or permanently deleted.
 */
export function archiveRoom(workspaceId: string, roomId: string): void {
  const initial = getState()
  const tabId = findRoomTab(initial, roomId) ?? workspaceId
  const tabLoops = initial.loops[tabId] ?? NO_LOOPS
  const openLoop = tabLoops.list.find((one) => one.id === roomId)
  const closedEntry = closedLoop(tabLoops, roomId)
  const record = openLoop ?? closedEntry?.loop
  if (!record) throw new Error(`Unknown room ${loopName(roomId)}.`)
  if (record.replica) throw new Error("A teammate's shared room cannot be archived; leave it instead.")
  const roomTasks = tasksForArchivedRoom(initial.tasks, roomId)
  if (roomTasks.some((t) => t.running)) throw new Error('A task of this room is running.')
  if (record.shareId) void stopSharing(record.shareId).catch(() => undefined)

  const openFrame = openLoop ? frameOf(initial.grids[tabId] ?? {}, roomId) : undefined
  update((state) => {
    const ownerTabId = findRoomTab(state, roomId) ?? tabId
    const ownerTab = state.workspaces.find((w) => w.id === ownerTabId)
    const loops = state.loops[ownerTabId] ?? NO_LOOPS
    const grids = state.grids[ownerTabId] ?? {}
    const now = Date.now()
    let shut: ClosedLoop | undefined = closedLoop(loops, roomId)
    let nextGrids = state.grids
    let nextLoopsForTab = loops
    if (!shut) {
      const frame = frameOf(grids, roomId)
      if (!frame) throw new Error(`Unknown room ${loopName(roomId)}.`)
      const winGrid = grids[frame.window]!
      const afterWinGrid = withLayout(winGrid, undefined, removeElement(layoutOf(winGrid), frame.element.id).grid)
      const afterTabGrids = { ...grids, [frame.window]: afterWinGrid }
      const closed = closedWithout(loops, grids, afterTabGrids, now)
      shut = closedLoop(closed, roomId)
      if (!shut) throw new Error(`Unknown room ${loopName(roomId)}.`)
      nextGrids = { ...state.grids, [ownerTabId]: afterTabGrids }
      nextLoopsForTab = closed
    }
    const tasksToArchive = tasksForArchivedRoom(state.tasks, roomId)
    if (tasksToArchive.some((t) => t.running)) throw new Error('A task of this room is running.')
    const archivedTaskIds = new Set(tasksToArchive.map((t) => t.id))
    const chat = loopChat(ownerTabId, shut.loop)
    const { shareId: _share, ...cleanLoop } = shut.loop
    const stored: StoredArchivedRoom = {
      closed: { ...shut, loop: { ...cleanLoop, chat } },
      fromTabId: ownerTabId,
      fromTabName: ownerTab?.name ?? 'Tab',
      archivedAt: now,
      chat,
      tasks: tasksToArchive,
    }
    const strippedLoops = withoutLoop(nextLoopsForTab, roomId)
    const remainingTasks =
      tasksToArchive.length > 0 ? state.tasks.filter((t) => !archivedTaskIds.has(t.id)) : state.tasks
    let taskUnread = state.taskUnread
    if (tasksToArchive.length > 0 && Object.keys(state.taskUnread).length > 0) {
      const nextUnread = { ...state.taskUnread }
      let unreadChanged = false
      for (const id of archivedTaskIds) {
        if (id in nextUnread) {
          delete nextUnread[id]
          unreadChanged = true
        }
      }
      if (unreadChanged) taskUnread = nextUnread
    }
    return {
      ...state,
      grids: nextGrids,
      loops: { ...state.loops, [ownerTabId]: strippedLoops },
      archivedRooms: [stored, ...state.archivedRooms.filter((one) => one.closed.loop.id !== roomId)],
      tasks: remainingTasks,
      taskUnread,
    }
  })
  if (openFrame) {
    dismissSecretRequest({ workspaceId: tabId, on: openFrame.element.id })
    syncPluginViewErrors()
  }
}

/**
 * Shelves every closed ("Saved in memory") owned room across all active tabs into Settings > Archive
 * in one step, along with any paused tasks targeting only those rooms.
 */
export function archiveAllClosedRooms(): void {
  update((state) => {
    const now = Date.now()
    const tabNameOf = new Map(state.workspaces.map((w) => [w.id, w.name]))
    const newlyArchived: StoredArchivedRoom[] = []
    const archivedTaskIds = new Set<string>()
    const nextLoops: Record<string, Loops> = { ...state.loops }
    let changed = false

    for (const [tabId, loops] of Object.entries(state.loops)) {
      const closed = loops.closed ?? []
      if (closed.length === 0) continue
      const keptClosed: ClosedLoop[] = []
      for (const shut of closed) {
        if (shut.loop.replica) {
          keptClosed.push(shut)
          continue
        }
        const roomTasks = tasksForArchivedRoom(state.tasks, shut.loop.id)
        if (roomTasks.some((t) => t.running)) {
          keptClosed.push(shut)
          continue
        }
        for (const t of roomTasks) archivedTaskIds.add(t.id)
        const chat = loopChat(tabId, shut.loop)
        const { shareId: _share, ...cleanLoop } = shut.loop
        newlyArchived.push({
          closed: { ...shut, loop: { ...cleanLoop, chat } },
          fromTabId: tabId,
          fromTabName: tabNameOf.get(tabId) ?? 'Tab',
          archivedAt: now,
          chat,
          tasks: roomTasks,
        })
        changed = true
      }
      if (keptClosed.length !== closed.length) {
        const { closed: _was, ...rest } = loops
        nextLoops[tabId] = keptClosed.length > 0 ? { ...rest, closed: keptClosed } : rest
      }
    }
    if (!changed) return state
    const archivedIds = new Set(newlyArchived.map((one) => one.closed.loop.id))
    const remainingTasks =
      archivedTaskIds.size > 0 ? state.tasks.filter((t) => !archivedTaskIds.has(t.id)) : state.tasks
    let taskUnread = state.taskUnread
    if (archivedTaskIds.size > 0 && Object.keys(state.taskUnread).length > 0) {
      const nextUnread = { ...state.taskUnread }
      let unreadChanged = false
      for (const id of archivedTaskIds) {
        if (id in nextUnread) {
          delete nextUnread[id]
          unreadChanged = true
        }
      }
      if (unreadChanged) taskUnread = nextUnread
    }
    return {
      ...state,
      loops: nextLoops,
      archivedRooms: [...newlyArchived, ...state.archivedRooms.filter((one) => !archivedIds.has(one.closed.loop.id))],
      tasks: remainingTasks,
      taskUnread,
    }
  })
}

/** Restores an archived room onto the active owned tab with its views, conversation, and tasks intact. */
export function restoreArchivedRoom(roomId: string): void {
  update((state) => {
    const entry = state.archivedRooms.find((one) => one.closed.loop.id === roomId)
    if (!entry) throw new Error('Unknown archived room.')
    const targetTab =
      state.workspaces.find((w) => w.id === state.currentWorkspaceId && !w.replica) ??
      state.workspaces.find((w) => !w.replica)
    if (!targetTab) throw new Error('No owned tab available to restore the room onto.')
    const targetGrids = state.grids[targetTab.id] ?? {}
    const where = isOpenWindow(state.windows, entry.closed.window) ? entry.closed.window : MAIN_WINDOW
    const now = Date.now()
    const targetLoops = state.loops[targetTab.id] ?? NO_LOOPS
    const nextArchivedRooms = state.archivedRooms.filter((one) => one.closed.loop.id !== roomId)
    const seq = Math.max(
      targetLoops.seq,
      globalSeq(state.loops, state.archivedWorkspaces, nextArchivedRooms, state.loopSeq),
      Number(roomId.slice(1)) || 0,
    )
    const staged: Loops = {
      ...targetLoops,
      seq,
      closed: [...(targetLoops.closed ?? []), { ...entry.closed, loop: { ...entry.closed.loop, chat: entry.chat } }],
    }
    const back = reopened(targetGrids, staged, roomId, where, now)
    const retargeted = reopenRoomTasks(
      entry.tasks,
      entry.closed,
      entry.fromTabId,
      targetTab.id,
      back.ids,
      back.panelIds,
    )
    const activeIds = new Set(state.workspaces.map((w) => w.id))
    const tasks = restoreArchivedTasks(retargeted, state.tasks, targetTab.id, now, activeIds)
    return {
      ...state,
      currentWorkspaceId: targetTab.id,
      grids: { ...state.grids, [targetTab.id]: back.grids },
      loops: { ...state.loops, [targetTab.id]: back.loops },
      loopSeq: Math.max(state.loopSeq, back.loops.seq),
      archivedRooms: nextArchivedRooms,
      tasks,
    }
  })
}

/** Permanently deletes an archived room, forgetting its conversation thread (via `watchLoops`) and tasks. */
export function deleteArchivedRoom(roomId: string): void {
  let taskIdsToForget: string[] = []
  update((state) => {
    const entry = state.archivedRooms.find((one) => one.closed.loop.id === roomId)
    if (!entry) throw new Error('Unknown archived room.')
    taskIdsToForget = entry.tasks.map((t) => t.id)
    const loopSeq = globalSeq(state.loops, state.archivedWorkspaces, state.archivedRooms, state.loopSeq)
    return {
      ...state,
      loopSeq,
      archivedRooms: state.archivedRooms.filter((one) => one.closed.loop.id !== roomId),
    }
  })
  for (const taskId of taskIdsToForget) void forgetTaskData(taskId)
}

// Panels. The orchestrator's get and set and the views' bridge come through the same three
// functions, so a view's state is checked against its schema wherever the write came from.

/** A view's output is what the model reads; cap it so one cannot fill the context window. */
const OUTPUT_MAX = 4096

/**
 * Puts a view on a workspace's grid. The view has to be installed and to accept the state. Every tile
 * belongs to a loop, and this is where that is kept. What a loop shows is inside its frame: a tile
 * placed for a loop, or in the place of one of a loop's tiles, is laid out there, on the frame's own
 * cells, whichever window that is in. A tile nobody named a loop for gets one made here, in the same
 * change as the grid's, with a frame on the window's cells where the placement says, which it fills.
 * The docked chat is no loop's, and sits on the window's cells itself.
 */
export function placeChecked(
  workspaceId: string,
  window: number,
  content: PanelContent,
  state: Record<string, unknown> | undefined,
  placement: Placement & { replace?: string },
  loop?: string,
): { element: GridElement; panel: Panel; resolved: Resolved } {
  const view = content.kind === 'view' ? getView(content.view) : undefined
  if (content.kind === 'view' && !view) {
    const installed = Object.keys(getState().views).join(', ') || 'none'
    throw new Error(`Unknown view ${content.view}. Installed: ${installed}.`)
  }
  if (state) checkState(content, state)
  // A teammate's room, and a teammate's tab, hold what their owner's terminal puts there.
  if (loop) ownRoom(workspaceId, loop, 'laid out')
  else ownTab(workspaceId)
  const had = loopsOf(workspaceId)
  if (loop !== undefined && !had.list.some((one) => one.id === loop)) throw new Error(`Unknown work ${loop}.`)
  if (!isTile(content)) {
    const before = getGrids(workspaceId)
    const placed = changeGrid(
      workspaceId,
      window,
      (grid) => placeView(grid, { ...placement, content, state }),
      // A frame whose place was taken closes its loop, which View loops can reopen.
      (next) => tidied(next, workspaceId, before),
    )
    // The key asked for in the box of a frame whose place it took went with the frame.
    if (placement.replace !== undefined) {
      dismissSecretRequest({ workspaceId, on: placement.replace })
      syncPluginViewErrors()
    }
    return placed
  }
  const owner = loop ?? (placement.replace === undefined ? undefined : tileLoop(workspaceId, placement.replace))
  if (owner === undefined) {
    const now = Date.now()
    const made = withLoopFor(
      had,
      content,
      { title: view?.title, plugin: view?.plugin ?? null },
      now,
      globalSeq(getState().loops, getState().archivedWorkspaces, getState().archivedRooms, getState().loopSeq),
    )
    const defaultSize = placement.replace === undefined ? (placement.size ?? defaultRoomSize(window)) : placement.size
    const placed = changeWindow(
      workspaceId,
      window,
      (grid) =>
        placeFramed(grid, {
          ...placement,
          ...(defaultSize !== undefined ? { size: defaultSize } : {}),
          content,
          state,
          loop: made.loop.id,
        }),
      (next) => withLoops(next, workspaceId, made.loops),
    )
    if (placement.replace !== undefined) syncPluginViewErrors()
    return placed
  }
  const frame = frameOf(getGrids(workspaceId), owner)?.element.id
  if (frame === undefined) throw new Error(`Unknown work ${owner}.`)
  if (placement.replace === frame) {
    throw new Error(
      `${frame} is the work's own tile, which holds its views: a view goes inside it. Leave replace out, or name one of the views in it.`,
    )
  }
  const placed = changeInside(workspaceId, frame, (grid) =>
    placeView(grid, { ...placement, content, state, loop: owner }),
  )
  touchLoop(workspaceId, owner)
  if (placement.replace !== undefined) syncPluginViewErrors()
  return placed
}

/**
 * Makes a room as specified, with its frame, in one change. Its agent puts its views inside the
 * frame; until the first one the frame shows what the agent is doing.
 */
export function createLoop(
  workspaceId: string,
  window: number,
  spec: LoopSpec,
  placement: Placement,
): { loop: Loop; element: GridElement } {
  ownTab(workspaceId)
  const made = withLoopAsked(
    loopsOf(workspaceId),
    spec,
    Date.now(),
    globalSeq(getState().loops, getState().archivedWorkspaces, getState().archivedRooms, getState().loopSeq),
  )
  const { element } = changeGrid(
    workspaceId,
    window,
    (grid) => placeView(grid, frameRequest(placement, made.loop.id, window)),
    (next) => withLoops(next, workspaceId, made.loops),
  )
  return { loop: made.loop, element }
}

/**
 * Starts a new direct Team Chat room (`core/team-chat`) on an owned tab and shares it with
 * `accountId`. Falls back to a floating frame when the tab's tiled cells are full.
 */
export async function startTeammateChat(accountId: string, preferredWorkspaceId?: string): Promise<Loop> {
  const state = getState()
  if (!state.collab.connected) {
    throw new Error('Not connected to Jaspers. Sign in, or check the connection, and try again.')
  }
  const teammate = state.collab.teammates.find((one) => one.accountId === accountId)
  if (!teammate) throw new Error('Unknown teammate.')
  const targetTab =
    (preferredWorkspaceId ? state.workspaces.find((w) => w.id === preferredWorkspaceId && !w.replica) : undefined) ??
    state.workspaces.find((w) => w.id === state.currentWorkspaceId && !w.replica) ??
    state.workspaces.find((w) => !w.replica)
  if (!targetTab) throw new Error('No owned tab available for a new chat room.')
  if (state.currentWorkspaceId !== targetTab.id) selectWorkspace(targetTab.id)

  const name = personName(teammate)
  const title = `Chat with ${name}`
  const spec: LoopSpec = {
    desc: `Direct chat with ${name}`,
    brief: '',
    plugins: [TEAM_CHAT_PLUGIN_ID],
    skills: [],
  }
  let createdLoop: Loop
  try {
    const created = createLoop(targetTab.id, MAIN_WINDOW, spec, {})
    createdLoop = created.loop
    placeChecked(
      targetTab.id,
      MAIN_WINDOW,
      { kind: 'view', view: TEAM_CHAT_VIEW },
      { messages: {} },
      { size: 'full' },
      createdLoop.id,
    )
  } catch (err) {
    if (!message(err).startsWith('grid_full:')) throw err
    const made = withLoopAsked(
      loopsOf(targetTab.id),
      spec,
      Date.now(),
      globalSeq(getState().loops, getState().archivedWorkspaces, getState().archivedRooms, getState().loopSeq),
    )
    createdLoop = made.loop
    changeWindow(
      targetTab.id,
      MAIN_WINDOW,
      (grid) => {
        const top = layoutOf(grid)
        const w = Math.min(Math.max(Math.round(grid.size.cols / 2), 6), grid.size.cols)
        const h = Math.min(Math.max(Math.round(grid.size.rows / 2), 6), grid.size.rows)
        const z = top.elements.reduce((most, e) => Math.max(most, e.z), 0) + 1
        const frameSeq = grid.seq + 1
        const frameId = `e${frameSeq}`
        const framePanelId = `p${frameSeq}`
        const frameElement: GridElement = {
          id: frameId,
          panelId: framePanelId,
          rect: { x: Math.max(0, grid.size.cols - w), y: Math.max(0, Math.floor((grid.size.rows - h) / 2)), w, h },
          z,
          mode: 'floating',
          loop: createdLoop.id,
        }
        const framePanel: Panel = {
          id: framePanelId,
          elementId: frameId,
          content: { kind: 'frame' },
          state: {},
          output: null,
          summary: null,
          text: null,
          refreshedAt: null,
        }
        const withFrame = withLayout(grid, undefined, {
          ...top,
          elements: [...top.elements.map((e) => (e.mode === 'maximized' ? restored(e) : e)), frameElement],
          panels: [...top.panels, framePanel],
          focus: [frameId, ...top.focus],
          seq: frameSeq,
        })
        const held = placeView(layoutOf(withFrame, frameId), {
          content: { kind: 'view', view: TEAM_CHAT_VIEW },
          state: { messages: {} },
          size: 'full',
          loop: createdLoop.id,
        })
        return { grid: withLayout(withFrame, frameId, held.grid) }
      },
      (next) => withLoops(next, targetTab.id, made.loops),
    )
  }
  renameLoop(targetTab.id, createdLoop.id, title)
  await shareRoom(targetTab.id, createdLoop.id, [teammate.accountId])
  return loopsOf(targetTab.id).list.find((one) => one.id === createdLoop.id) ?? createdLoop
}

/** A loop's frame as it is placed: where the orchestrator said, or top-left quarter on 15"+ screens and left half under 15". */
function frameRequest(placement: Placement, loop?: string, window = MAIN_WINDOW) {
  return {
    ...placement,
    size: placement.size ?? defaultRoomSize(window),
    content: { kind: 'frame' } as const,
    loop,
  }
}

/**
 * Refuses, as `createLoop` would, a loop whose frame has no room on the window as it is now. Asked
 * before the user is asked to start the work, so they are not asked to start what cannot be placed.
 */
export function roomForLoop(workspaceId: string, window: number, placement: Placement): void {
  placeFrame(getGrid(workspaceId, window), frameRequest(placement, undefined, window))
}

/** The loop an element on the workspace's grids belongs to, when it is there and has one. */
function tileLoop(workspaceId: string, elementId: string): string | undefined {
  for (const grid of Object.values(getState().grids[workspaceId] ?? {})) {
    const element = grid.elements.find((e) => e.id === elementId)
    if (element) return element.loop
  }
  return undefined
}

/**
 * Takes an element off its grid, and the panel in it. Both ways an element is closed come through
 * here, a tile's cross and the assistant's tool. A frame takes what is inside it, and its loop is
 * closed with it, in the same change: kept whole, so View loops can reopen it. A tile inside a
 * frame goes alone, and its work stays.
 */
export function removeChecked(workspaceId: string, elementId: string): void {
  const before = getGrids(workspaceId)
  changeGridOf(
    workspaceId,
    elementId,
    (grid) => removeElement(grid, elementId),
    (next) => tidied(next, workspaceId, before),
  )
  // The key asked for in a frame's box goes with the frame. A question asked there ends with the run
  // that asked it, which stops when its work closes (`watchLoops`).
  dismissSecretRequest({ workspaceId, on: elementId })
  syncPluginViewErrors()
}

/** Sets or clears a room's custom title (and optional description) on whichever tab holds it (open or closed). */
export function renameLoop(workspaceId: string, loopId: string, rawTitle: string, rawDesc?: string): void {
  ownRoom(workspaceId, loopId, 'renamed')
  update((state) => {
    const tabId = findRoomTab(state, loopId) ?? workspaceId
    return withLoops(state, tabId, withLoopTitle(state.loops[tabId] ?? NO_LOOPS, loopId, rawTitle, rawDesc))
  })
}

/** Closes a room: its frame goes, with every tile inside it, and the room is kept in memory to reopen. One that is not open is nothing to do. */
export function closeLoop(workspaceId: string, loopId: string): void {
  ownRoom(workspaceId, loopId, 'closed')
  const tabId = findRoomTab(getState(), loopId) ?? workspaceId
  const frame = frameOf(getGrids(tabId), loopId)
  if (frame) removeChecked(tabId, frame.element.id)
}

/**
 * Reopens a closed room onto `workspaceId` in a window: the one its frame was in when that is open,
 * else the main window. When the room is currently open on another tab, closes it there first so it
 * moves onto `workspaceId` with its tiles, conversation, and scheduled tasks.
 */
export function reopenLoop(workspaceId: string, loopId: string, window?: number): GridElement {
  const state = getState()
  const sourceTabId = Object.keys(state.loops).find((id) => closedLoop(state.loops[id] ?? NO_LOOPS, loopId))
  const shut = sourceTabId ? closedLoop(state.loops[sourceTabId] ?? NO_LOOPS, loopId) : undefined
  const openOtherTabId =
    shut === undefined
      ? Object.keys(state.loops).find(
          (id) => id !== workspaceId && (state.loops[id]?.list ?? []).some((one) => one.id === loopId),
        )
      : undefined
  const openFrame = openOtherTabId ? frameOf(state.grids[openOtherTabId] ?? {}, loopId) : undefined
  if (!shut && !openFrame) throw new Error(`${loopName(loopId)} is not closed.`)
  const savedWindow = shut?.window ?? openFrame!.window
  const where = window ?? (isOpenWindow(state.windows, savedWindow) ? savedWindow : MAIN_WINDOW)
  getGrid(workspaceId, where)
  let frame: GridElement | undefined
  update((current) => {
    const back = reopenAcrossTabs(current.grids, current.loops, workspaceId, loopId, where, Date.now(), current.tasks)
    frame = back.frame
    return { ...current, grids: back.grids, loops: back.loops, tasks: back.tasks }
  })
  if (openOtherTabId && openFrame) {
    dismissSecretRequest({ workspaceId: openOtherTabId, on: openFrame.element.id })
    syncPluginViewErrors()
  }
  return frame!
}

/** Updates a room's `desc`, `brief`, or `systemPrompt` across any tab. */
export function updateLoop(workspaceId: string, loopId: string, patch: LoopPatch, now = Date.now()): void {
  ownRoom(workspaceId, loopId, 'changed')
  update((state) => {
    const tabId = findRoomTab(state, loopId) ?? workspaceId
    return withLoops(state, tabId, withLoopUpdated(state.loops[tabId] ?? NO_LOOPS, loopId, patch, now))
  })
}

function asLoopPatch(raw: Record<string, unknown>): LoopPatch {
  const desc = raw.desc === undefined ? undefined : asString(raw.desc)
  const brief = raw.brief === undefined ? undefined : asString(raw.brief)
  const systemPrompt =
    raw.systemPrompt === undefined ? undefined : raw.systemPrompt === null ? null : asString(raw.systemPrompt)
  const modelClass = isModelClass(raw.modelClass) ? raw.modelClass : undefined
  const effort = isRoutingEffort(raw.effort) ? raw.effort : undefined
  return {
    ...(desc !== undefined ? { desc } : {}),
    ...(brief !== undefined ? { brief } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(modelClass !== undefined ? { modelClass } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

/**
 * Deletes a room for good, open or closed, across any tab: an open one's frame goes, with every tile
 * inside it, its record, and any scheduled tasks targeting it. What follows a room leaving the tree,
 * its run stopped and its conversation forgotten, is done where every way one goes is seen (`watchLoops`).
 */
export function deleteLoop(workspaceId: string, loopId: string): void {
  const initialState = getState()
  const tabId = findRoomTab(initialState, loopId) ?? workspaceId
  const existingLoop =
    initialState.loops[tabId]?.list.find((l) => l.id === loopId) ??
    initialState.loops[tabId]?.closed?.find((c) => c.loop.id === loopId)?.loop
  if (existingLoop?.shareId && existingLoop.replica) {
    // A teammate's room is not this terminal's to delete. Leaving a standalone shared room takes it
    // (and its dedicated Shared tab) off this terminal; one that came with a shared tab goes when
    // the tab is left.
    const tab = initialState.workspaces.find((one) => one.id === tabId)
    const share = initialState.collab.shares.find((one) => one.shareId === existingLoop.shareId)
    if (tab?.replica && !isSharedRoomTab(tab, share)) {
      throw new Error('This room is part of a tab a teammate shared. Leave the tab to take it off this terminal.')
    }
    void leaveShare(existingLoop.shareId).catch((err: unknown) => addNotice('collab', message(err)))
    return
  }
  // Deleted for good, so no longer shared: teammates' copies of it go.
  if (existingLoop?.shareId) void stopSharing(existingLoop.shareId).catch(() => undefined)
  const frame = frameOf(getGrids(tabId), loopId)
  if (frame) {
    const before = getGrids(tabId)
    changeGridOf(
      tabId,
      frame.element.id,
      (grid) => removeElement(grid, frame.element.id),
      (next) => {
        const currentLoops = next.loops[tabId] ?? NO_LOOPS
        const afterGrids = next.grids[tabId] ?? {}
        const closed = closedWithout(currentLoops, before, afterGrids, Date.now())
        const shut = closedLoop(closed, loopId)
        const tasks = shut ? withoutRoomTasks(next.tasks, shut, tabId, afterGrids) : next.tasks
        const stripped = withLoops(next, tabId, withoutLoop(currentLoops, loopId))
        return tasks === next.tasks ? stripped : { ...stripped, tasks }
      },
    )
    dismissSecretRequest({ workspaceId: tabId, on: frame.element.id })
    syncPluginViewErrors()
    return
  }
  update((state) => {
    const nextLoops = { ...state.loops }
    let changed = false
    let tasks = state.tasks
    for (const [id, loops] of Object.entries(state.loops)) {
      const shut = closedLoop(loops, loopId)
      if (shut) tasks = withoutRoomTasks(tasks, shut, id, state.grids[id])
      const stripped = withoutLoop(loops, loopId)
      if (stripped !== loops) {
        nextLoops[id] = stripped
        changed = true
      }
    }
    return changed || tasks !== state.tasks ? { ...state, loops: nextLoops, tasks } : state
  })
}

/**
 * Writes one value inside a panel's state, once the whole result passes the view's schema. A frame
 * holds no view of its own, so it has no state to write: the views inside it have.
 */
export function setPanelStateChecked(
  workspaceId: string,
  panelId: string,
  path: string[],
  value: unknown,
  at = Date.now(),
): Panel {
  const { grid } = findElement(workspaceId, panelId)
  const panel = panelOf(grid, panelId)
  if (panel.content.kind === 'frame') {
    const inside = layoutOf(grid, panel.elementId).elements.map((e) => e.id)
    throw new Error(
      `${panel.elementId} is a piece of work's tile, which holds no view of its own: set the state of a view inside it (${inside.join(', ') || 'none yet'}).`,
    )
  }
  checkState(panel.content, setIn(panel.state, path, value))
  const updated = changeGridOf(workspaceId, panel.id, (grid) => setPanelState(grid, panel.id, path, value, at)).panel
  const owner = tileLoop(workspaceId, panel.elementId)
  if (owner) touchLoop(workspaceId, owner, at)
  if (panel.error) syncPluginViewErrors()
  return updated
}

/**
 * Replaces a panel's whole state object once it passes the view's schema, omitting stale keys when
 * a view collapses optional fields (such as browser multi-tab state returning to a single tab).
 */
export function replacePanelStateChecked(
  workspaceId: string,
  panelId: string,
  state: Record<string, unknown>,
  options?: { touch?: boolean; at?: number },
): Panel {
  const { grid } = findElement(workspaceId, panelId)
  const panel = panelOf(grid, panelId)
  if (panel.content.kind === 'frame') {
    const inside = layoutOf(grid, panel.elementId).elements.map((e) => e.id)
    throw new Error(
      `${panel.elementId} is a piece of work's tile, which holds no view of its own: set the state of a view inside it (${inside.join(', ') || 'none yet'}).`,
    )
  }
  checkState(panel.content, state)
  const updated = changeGridOf(workspaceId, panel.id, (g) => replacePanelState(g, panel.id, state)).panel
  if (options?.touch !== false && updated !== panel) {
    const owner = tileLoop(workspaceId, panel.elementId)
    if (owner) touchLoop(workspaceId, owner, options?.at ?? Date.now())
  }
  if (panel.error) syncPluginViewErrors()
  return updated
}

/**
 * Replaces one passage in a string inside a panel's state, once the whole result passes the view's schema.
 */
export function editPanelStateChecked(
  workspaceId: string,
  panelId: string,
  path: string[],
  old: unknown,
  next: unknown,
  label = 'state',
  at = Date.now(),
): Panel {
  const { grid } = findElement(workspaceId, panelId)
  const panel = panelOf(grid, panelId)
  if (panel.content.kind === 'frame') {
    const inside = layoutOf(grid, panel.elementId).elements.map((e) => e.id)
    throw new Error(
      `${panel.elementId} is a piece of work's tile, which holds no view of its own: set the state of a view inside it (${inside.join(', ') || 'none yet'}).`,
    )
  }
  const nextState = editIn(panel.state, path, old, next, label)
  checkState(panel.content, nextState)
  const stampAt = nextState.sql !== panel.state.sql || path[0] === 'sql' ? at : undefined
  const updated = changeGridOf(workspaceId, panel.id, (g) => setPanelState(g, panel.id, [], nextState, stampAt)).panel
  const owner = tileLoop(workspaceId, panel.elementId)
  if (owner) touchLoop(workspaceId, owner, at)
  if (panel.error) syncPluginViewErrors()
  return updated
}

/** What the view is showing now. The summary comes from the view's own summarize. */
export function publishChecked(workspaceId: string, panelId: string, output: Record<string, unknown>): Panel {
  const panel = panelOf(findElement(workspaceId, panelId).grid, panelId)
  const bytes = Buffer.byteLength(JSON.stringify(output))
  if (bytes > OUTPUT_MAX) throw new Error(`Output is too large (${bytes} bytes, max ${OUTPUT_MAX}).`)
  const def = panel.content.kind === 'view' ? getView(panel.content.view) : undefined
  if (def) {
    const result = def.output.safeParse(output)
    if (!result.success) throw new Error(`Invalid output for ${def.id}: ${issues(result.error)}`)
  }
  const summary = summarizePanel(def?.summarize, panel.state, output)
  const room = researchRoomOf({ content: panel.content, state: panel.state, output })
  const roomText = room
    ? (researchLiveText(
        getLive(RESEARCH_PLUGIN, `rooms/${room}`),
        (seq) => getLive(RESEARCH_PLUGIN, `rooms/${room}/m/${seq}`),
        getLive(RESEARCH_PLUGIN, 'analysts'),
      ) ?? undefined)
    : output['room'] === null && panel.content.kind === 'view' && panel.content.view === 'research/room'
      ? null
      : undefined
  const updated = changeGridOf(workspaceId, panel.id, (grid) => {
    const next = publishOutput(grid, panel.id, output, summary)
    return roomText !== undefined ? publishText(next.grid, panel.id, roomText) : next
  }).panel
  if (panel.error) syncPluginViewErrors()
  return updated
}

/** The whole of what the view shows as text, for a model to read at length. The engine cuts what is past its cap. */
export function publishTextChecked(workspaceId: string, panelId: string, text: string | null): Panel {
  const panel = panelOf(findElement(workspaceId, panelId).grid, panelId)
  const updated = changeGridOf(workspaceId, panelId, (grid) => publishText(grid, panelId, text)).panel
  if (panel.error && text !== null) syncPluginViewErrors()
  return updated
}

/** Records what a panel's view threw in its frame, so the assistant can see why it is not showing anything. */
export function failPanelChecked(workspaceId: string, panelId: string, error: string): Panel {
  const panel = changeGridOf(workspaceId, panelId, (grid) => failPanel(grid, panelId, error)).panel
  syncPluginViewErrors()
  return panel
}

/** How long a tool that placed or updated a view waits for its frame to report an immediate mount error or output. */
const PANEL_SETTLE_MS = 250
/** How long an agent-initiated `refresh_element` waits for the view's source run and publish to finish. */
export const REFRESH_SETTLE_MS = 2_500
/** Brief grace window after `output` settles so a companion `publishText` from the same render lands too. */
const COMPANION_PUBLISH_GRACE_MS = 25

/**
 * Gives an open window a moment to mount or re-render a view panel (or the views inside a refreshed
 * frame) after main changed it, so a render error (`panel.fail`) or immediate publish is already on
 * the panel when the tool answers and the round's `workspace_state` is built. Returns at once when
 * no window is showing the workspace.
 */
export async function settlePanel(
  workspaceId: string,
  panelId: string,
  signal?: AbortSignal,
  timeoutMs: number = PANEL_SETTLE_MS,
): Promise<Panel | null> {
  const initial = readPanel(workspaceId, panelId)
  if (!initial) return null
  const targets = watchedViewPanels(initial.grid, panelId)
  if (targets.length === 0 || workspaceId !== getState().currentWorkspaceId || !windowOf(initial.window)) {
    return initial.panel
  }
  const beforeOutputs = new Map(targets.map((p) => [p.id, p.output]))
  const beforeTexts = new Map(targets.map((p) => [p.id, p.text]))
  const needsMountSettle = targets.some(
    (p) => !(p.content.kind === 'view' && p.content.view === BROWSER_VIEW && p.output !== null),
  )
  if (needsMountSettle) {
    await new Promise<void>((resolve) => {
      let companionTimer: NodeJS.Timeout | null = null
      const finish = (): void => {
        clearTimeout(timer)
        if (companionTimer) clearTimeout(companionTimer)
        stop()
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const stop = subscribe(() => {
        const now = readPanel(workspaceId, panelId)
        if (!now) {
          finish()
          return
        }
        const status = panelTargetsSettled(now.grid, panelId, beforeOutputs, beforeTexts)
        if (!status.settled) return
        if (status.error) {
          finish()
          return
        }
        const currentTargets = watchedViewPanels(now.grid, panelId)
        const bothChanged = currentTargets.every(
          (p) => p.output !== beforeOutputs.get(p.id) && p.text !== beforeTexts.get(p.id),
        )
        if (bothChanged) {
          finish()
          return
        }
        if (!companionTimer) {
          companionTimer = setTimeout(finish, COMPANION_PUBLISH_GRACE_MS)
        }
      })
      const timer = setTimeout(finish, timeoutMs)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }
  for (const target of targets) {
    if (signal?.aborted) break
    if (target.content.kind === 'view' && target.content.view === BROWSER_VIEW) {
      await syncBrowserPanelText(workspaceId, target.id, signal)
    }
  }
  const now = readPanel(workspaceId, panelId)
  if (!now) return initial.panel
  const { error } = panelTargetsSettled(now.grid, panelId, beforeOutputs, beforeTexts)
  return error ? { ...now.panel, error } : now.panel
}

function readPanel(workspaceId: string, panelId: string): { window: number; grid: Grid; panel: Panel } | null {
  try {
    const { window, grid } = findElement(workspaceId, panelId)
    return { window, grid, panel: panelOf(grid, panelId) }
  } catch {
    return null
  }
}

/**
 * Stamps the panel so its view fetches its data again. Takes a panel id or its element's, like the
 * other panel writes. A frame's stamp is every view's inside it: refreshing a piece of work's tile
 * refreshes what the work shows.
 */
export function refreshChecked(workspaceId: string, panelId: string, at = Date.now()): Panel {
  const { grid } = findElement(workspaceId, panelId)
  const panel = panelOf(grid, panelId)
  if (panel.content.kind === 'frame') {
    changeInside(workspaceId, panel.elementId, (inside) => ({
      grid: inside.panels.reduce((next, one) => refreshPanel(next, one.id, at).grid, inside),
    }))
  }
  const updated = changeGridOf(workspaceId, panelId, (layout) => refreshPanel(layout, panelId, at)).panel
  const owner = tileLoop(workspaceId, panel.elementId)
  if (owner) touchLoop(workspaceId, owner, at)
  syncPluginViewErrors()
  return updated
}

// What a teammate asks of a tile in a shared room of this terminal's own, done as the user's own
// hand would do it: the same checks, the same schema.
setCollabHands({
  setPanelState: (workspaceId, elementId, path, value) => {
    setPanelStateChecked(workspaceId, elementId, path, value)
  },
  refreshPanel: (workspaceId, elementId) => {
    refreshChecked(workspaceId, refreshTarget(getGrids(workspaceId), loopsOf(workspaceId).list, elementId))
  },
})

/** Whose a room is, when it is a teammate's: for saying why something is not done to it here. */
function ownerOf(shareId: string | undefined): string {
  const share = getState().collab.shares.find((one) => one.shareId === shareId)
  return share
    ? personName({ firstName: share.ownerFirstName, lastName: share.ownerLastName, email: share.ownerEmail })
    : 'a teammate'
}

/** Refuses a change to a teammate's room that only its owner's terminal makes. */
function ownRoom(workspaceId: string, loopId: string, done: string): void {
  const tabId = findRoomTab(getState(), loopId) ?? workspaceId
  const loop = loopsOf(tabId).list.find((one) => one.id === loopId)
  if (!loop?.replica) return
  throw new Error(
    `${loopName(loopId)} is ${ownerOf(loop.shareId)}'s room: it is ${done} on their terminal. Leave it to take it off this one.`,
  )
}

/** Refuses placing own rooms on a replica tab (a teammate's shared tab or a shared room's dedicated tab). */
function ownTab(id: string): void {
  const state = getState()
  const tab = state.workspaces.find((one) => one.id === id)
  if (!tab?.replica) return
  const share = tab.shareId ? state.collab.shares.find((one) => one.shareId === tab.shareId) : undefined
  if (isSharedRoomTab(tab, share)) {
    throw new Error(
      `This tab holds ${ownerOf(tab.shareId)}'s shared room: add new rooms on one of your own tabs instead.`,
    )
  }
  throw new Error(`This tab is ${ownerOf(tab.shareId)}'s: it follows theirs. Leave it to take it off this terminal.`)
}

/** Refuses renaming or recoloring a mirrored shared tab: its name and color follow the owner's. */
function ownTabStyle(id: string): void {
  const state = getState()
  const tab = state.workspaces.find((one) => one.id === id)
  if (!tab?.replica) return
  const share = tab.shareId ? state.collab.shares.find((one) => one.shareId === tab.shareId) : undefined
  if (isSharedRoomTab(tab, share)) return
  throw new Error(`This tab is ${ownerOf(tab.shareId)}'s: it follows theirs. Leave it to take it off this terminal.`)
}

/**
 * Refuses moving, resizing, or closing a tile inside a teammate's room: the room is laid out on its
 * owner's terminal, and a change made here would be undone by the next one made there. The room's
 * own frame is this terminal's to place.
 */
function ownTile(workspaceId: string, elementId: string): void {
  const replica = replicaAt(workspaceId, elementId)
  if (!replica) return
  const { grid } = findElement(workspaceId, elementId)
  if (grid.elements.find((one) => one.id === elementId || one.panelId === elementId)?.parent === undefined) return
  throw new Error(`This room is ${ownerOf(replica.shareId)}'s: its tiles are arranged on their terminal.`)
}

/** Synchronizes `errors` on every `ready` plugin with the active runtime view errors on `state.grids`. */
function syncPluginViewErrors(): void {
  update((state) => {
    let changed = false
    const plugins: typeof state.plugins = {}
    for (const [id, plugin] of Object.entries(state.plugins)) {
      if (plugin.status !== 'ready') {
        plugins[id] = plugin
        continue
      }
      const errors = activeViewErrors(state.grids, id)
      if (errors.length === plugin.errors.length && errors.every((e, i) => e === plugin.errors[i])) {
        plugins[id] = plugin
      } else {
        plugins[id] = { ...plugin, errors }
        changed = true
      }
    }
    return changed ? { ...state, plugins } : state
  })
}

/** A view whose plugin is not installed takes any state: it keeps what it had. */
function checkState(content: PanelContent, state: Record<string, unknown>): void {
  if (content.kind !== 'view') return
  const def = getView(content.view)
  if (!def) return
  const result = def.state.safeParse(state)
  if (!result.success) throw new Error(`Invalid state for ${content.view}: ${issues(result.error)}`)
}

/** Zod issues as one line, since this goes to the model as an error and to the user as a message. */
function issues(error: ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
}

// Arguments come from the renderer. Check each shape before trusting it, and say what was wrong.

function asKind(value: unknown): ProviderKind {
  if (value === 'llm' || value === 'voice' || value === 'search') return value
  throw new Error('Unknown provider kind.')
}

function asInput(value: unknown): ProviderInput {
  if (
    isRecord(value) &&
    typeof value.providerId === 'string' &&
    typeof value.baseUrl === 'string' &&
    typeof value.model === 'string' &&
    typeof value.token === 'string' &&
    (value.fastModel === undefined || typeof value.fastModel === 'string')
  ) {
    return {
      providerId: value.providerId,
      baseUrl: value.baseUrl,
      model: value.model,
      ...(value.fastModel === undefined ? {} : { fastModel: value.fastModel }),
      token: value.token,
    }
  }
  throw new Error('Malformed provider input.')
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value
  throw new Error('Malformed argument.')
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) return value
  throw new Error('Expected an array of strings.')
}

function asBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  throw new Error('Expected true or false.')
}

function asTaskKind(value: unknown): TaskKind | undefined {
  return value === 'call' || value === 'ask' || value === 'watch' ? value : undefined
}

function asTaskObserve(value: unknown): TaskObserve | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!isRecord(value)) throw new Error('observe must be { kind: "none" | "all_rooms" | "rooms" }.')
  if (value.kind === 'none') return { kind: 'none' }
  if (value.kind === 'all_rooms') return { kind: 'all_rooms' }
  if (value.kind === 'rooms' && Array.isArray(value.roomIds)) {
    return { kind: 'rooms', roomIds: value.roomIds.filter((id): id is string => typeof id === 'string') }
  }
  throw new Error('observe must be { kind: "none" | "all_rooms" | "rooms", roomIds?: string[] }.')
}

/** The shape only; scheduleTask checks the meaning. */
function asTaskInput(value: unknown): TaskInput {
  if (
    isRecord(value) &&
    typeof value.workspaceId === 'string' &&
    typeof value.instructions === 'string' &&
    typeof value.executeAt === 'number' &&
    (value.every === null || typeof value.every === 'number')
  ) {
    const kind = asTaskKind(value.kind)
    const observe = asTaskObserve(value.observe)
    return {
      workspaceId: value.workspaceId,
      ...(kind ? { kind } : {}),
      ...(observe !== undefined ? { observe } : {}),
      ...(typeof value.targetRoomId === 'string' ? { targetRoomId: value.targetRoomId } : {}),
      ...(typeof value.roomId === 'string' ? { roomId: value.roomId } : {}),
      ...(typeof value.watchSql === 'string' || value.watchSql === null ? { watchSql: value.watchSql } : {}),
      ...(typeof value.cooldownMs === 'number' || value.cooldownMs === null ? { cooldownMs: value.cooldownMs } : {}),
      instructions: value.instructions,
      executeAt: value.executeAt,
      every: value.every,
      at: parseClockRule(value.at),
      speak: value.speak === 'changed' ? 'changed' : 'always',
      call: asTaskCall(value.call),
      // Bounded and trimmed by checkTaskInput; anything that is not a string is the app's model.
      model: typeof value.model === 'string' ? value.model : null,
    }
  }
  throw new Error('A task is { workspaceId, instructions, executeAt, every, at, call, model }.')
}

function asTaskPatch(value: unknown): TaskPatch {
  if (!isRecord(value)) throw new Error('patch must be an object.')
  const patch: TaskPatch = {}
  if (typeof value.workspaceId === 'string') patch.workspaceId = value.workspaceId
  const kind = asTaskKind(value.kind)
  if (kind) patch.kind = kind
  if ('observe' in value) patch.observe = asTaskObserve(value.observe)
  if (typeof value.targetRoomId === 'string' || value.targetRoomId === null) patch.targetRoomId = value.targetRoomId
  if (typeof value.roomId === 'string' || value.roomId === null) patch.roomId = value.roomId
  if (typeof value.watchSql === 'string' || value.watchSql === null) patch.watchSql = value.watchSql
  if (typeof value.cooldownMs === 'number' || value.cooldownMs === null) patch.cooldownMs = value.cooldownMs
  if (typeof value.instructions === 'string') patch.instructions = value.instructions
  if (typeof value.executeAt === 'number') patch.executeAt = value.executeAt
  if (value.every === null || typeof value.every === 'number') patch.every = value.every
  if (value.at === null) patch.at = null
  else if (value.at !== undefined) patch.at = parseClockRule(value.at)
  if (value.speak === 'always' || value.speak === 'changed') patch.speak = value.speak
  if (typeof value.enabled === 'boolean') patch.enabled = value.enabled
  if (value.call === null) patch.call = null
  else if (value.call !== undefined) patch.call = asTaskCall(value.call)
  if (typeof value.model === 'string' || value.model === null) patch.model = value.model
  return patch
}

function asTaskCall(value: unknown): TaskCall | null {
  if (value === null || value === undefined) return null
  if (isRecord(value) && typeof value.tool === 'string')
    return { tool: value.tool, input: isRecord(value.input) ? value.input : {} }
  throw new Error('call is { tool, input } or null.')
}

function asTextOrNull(value: unknown): string | null {
  if (typeof value === 'string' || value === null) return value
  throw new Error('Text must be a string, or null for none.')
}

/**
 * A grid size from the renderer. Only the shape is checked here; whether the grid may become that
 * size, with what is on it, is the engine's rule in `resizeGrid`.
 */
function asGridSize(value: unknown): GridSize {
  if (isRecord(value)) {
    const { cols, rows } = value
    const size = { cols: asWholeNumber(cols), rows: asWholeNumber(rows) }
    const problem = sizeProblem(size)
    if (problem) throw new Error(`${size.cols} × ${size.rows} is not a grid size: ${problem}.`)
    return size
  }
  throw new Error('size is {"cols", "rows"} in cells.')
}

function asWholeNumber(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n === 'number' && Number.isInteger(n)) return n
  throw new Error('columns and rows are whole numbers.')
}

function asFiniteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  throw new Error('Malformed number.')
}

/** A window number from the renderer or the model; none means the main window. */
export function asWindow(value: unknown): number {
  if (value === undefined || value === null || value === '') return MAIN_WINDOW
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n === 'number' && Number.isInteger(n) && n >= MAIN_WINDOW && n <= WINDOWS_MAX) return n
  throw new Error(`window is a number from 1 to ${WINDOWS_MAX}.`)
}

function asMode(value: unknown): ElementMode {
  if (value === 'tiled' || value === 'floating' || value === 'maximized' || value === 'minimized') return value
  throw new Error('Unknown element mode.')
}

/** A tile named by a window as the place of an ask, or none for the global box. Anything else is refused. */
function asPlace(value: unknown): Place | undefined {
  if (value === undefined || value === null) return undefined
  const { workspaceId, on } = value as Partial<Place>
  if (typeof workspaceId !== 'string' || typeof on !== 'string')
    throw new Error('A place is a workspace and an element.')
  return { workspaceId, on }
}

function asContent(value: unknown): PanelContent {
  if (isRecord(value) && value.kind === 'view' && typeof value.view === 'string') {
    return { kind: 'view', view: value.view }
  }
  throw new Error('Content is {"kind": "view", "view"}.')
}

/** The engine checks the cells: whole, at least 2×2, inside the grid, and free for a tiled element. */
/** What a cell may be given: text, as long as a formula plausibly is, for cells the engine then checks are real. */
const CELL_INPUT_MAX = 1000
const CELLS_PER_WRITE = 500

function asCells(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new Error('cells is an object of cell names and what each one holds.')
  const entries = Object.entries(value)
  if (entries.length === 0 || entries.length > CELLS_PER_WRITE) {
    throw new Error(`Write between 1 and ${CELLS_PER_WRITE} cells at a time.`)
  }
  const cells: Record<string, string> = {}
  for (const [name, input] of entries) {
    if (typeof input !== 'string') throw new Error(`${name} holds text, a number, or a formula starting with =.`)
    if (input.length > CELL_INPUT_MAX) throw new Error(`${name} is longer than ${CELL_INPUT_MAX} characters.`)
    cells[name] = input
  }
  return cells
}

function asRect(value: unknown): Rect {
  if (isRecord(value)) {
    const { x, y, w, h } = value
    if (typeof x === 'number' && typeof y === 'number' && typeof w === 'number' && typeof h === 'number') {
      return { x, y, w, h }
    }
  }
  throw new Error('rect is {"x", "y", "w", "h"} in cells.')
}

/** The engine checks what is inside a placement, and names what was wrong with it. */
function asPlacement(value: unknown): Placement {
  if (value === undefined || value === null) return {}
  if (isRecord(value)) return value as Placement
  throw new Error('Malformed placement.')
}

function asPath(value: unknown): string[] {
  if (Array.isArray(value) && value.every((k) => typeof k === 'string' && k !== '')) return value
  throw new Error('path is an array of keys, like ["filters", "sector"].')
}

function asRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  throw new Error('Expected an object.')
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value === undefined || value === null ? undefined : asRecord(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
