import { app, clipboard, ipcMain, net, shell } from 'electron'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { allScreensWithNotice, askForMissingSecret, dispatch, oneScreenOrNotice } from './actions'
import { watchLoops } from './agent/loop'
import { replicaAt, replicaQuery, replicaSource, replicaWatch, startCollab } from './collab/collab'
import { registerAgentIpc, runTask, runTaskCall, said, taskSaid } from './agent/orchestrator'
import { registerWelcomeIpc } from './agent/welcome'
import { closeAll, followSignIn, onMissingSecret, suspendRetries, wakeRetries } from './plugins/mcp'
import { registerInstallIpc, startPluginUpdates } from './plugins/install'
import { registerHubIpc } from './hub/hub-ipc'
import { registerSkillEditorIpc } from './skills/skill-editor'
import { registerSkillInstallIpc } from './skills/skill-install'
import { registerLiveIpc, setReplicaLiveReader } from './plugins/live-ipc'
import { flush } from './persist'
import { killAllHosts, quittingHosts, stopAllHosts, suspendHosts, wakeHosts } from './plugins/plugin-host'
import { deferPluginStartup, startPlugins } from './plugins/plugins'
import { recordPanelThreadApproval } from './plugins/approvals'
import { getSource, registerBuiltins } from './plugins/registry'
import { getSyncedBundle } from './plugins/synced-bundles'
import { viewPlugin } from '../shared/loops/loops'
import { routePanelSourceCall } from '../shared/plugins/approvals'
import { startSkills } from './skills/skills'
import { datasetRows, runSource } from './data/sources'
import { getState, start, toPublic } from './state'
import { registerConnectionIpc } from './plugins/connection-editor'
import { registerAppsIpc, startApps } from './plugins/apps'
import { adoptShellPath } from './app/shell-path'
import { jaspersHome } from './home'
import { registerMemoryIpc, startMemory } from './agent/memory'
import { startThreads } from './agent/thread-file'
import { startInbox } from './app/notices'
import { dayOf, nextLocalDayStart, overBudget } from '../shared/agent/budget'
import {
  compact,
  getTaskMemory,
  notifications,
  query,
  readTaskRuns,
  spentToday,
  startStore,
  stats,
  stopOnQuit,
  usageToday,
} from './data/store'
import { startBackground, startsHidden } from './app/background'
import { deleteRecordings, endSession, eyeFolder, record, startEye, suspendEye, wakeEye } from './eye/eye'
import { recordAction, recordNote, startTelemetry } from './eye/taps'
import { closePendingRuns } from './agent/utils/record'
import { hasLiveRuns, onLiveRunsChange } from './agent/utils/runs'
import { budget, knownSecrets } from './agent/utils/settings'
import { canFlushUploads, flushUploads, startUploads, stopUploads, suspendUploads, wakeUploads } from './eye/upload'
import { startTheme } from './app/theme'
import { installUpdate, startUpdates } from './app/updates'
import { startTasks, stopTasks, suspendTasks, wakeTasks } from './tasks/tasks'
import { collectRoomSnapshot, collectTaskObservation } from './tasks/snapshot'
import { findTool } from './agent/tools'
import { registerSchemes, registerViewHost } from './plugins/viewhost'
import { setOnlineCheck, suspendLlm, wakeLlm } from './llm/http'
import { registerVoiceIpc } from './llm/voice'
import { closeAllBrowsers, registerBrowserIpc, startBrowsers } from './grid/browser'
import { startLocalBrowserApi, stopLocalBrowserApi } from './grid/local-browser-api'
import {
  anyInFront,
  isHttps,
  openAllStored,
  openSettingsWindow,
  registerDragIpc,
  showAll,
  watchDisplays,
} from './grid/windows'
import { installMenu } from './app/menu'
import { isAccountPageUrl } from '../shared/app/jaspers'
import {
  accountAddress,
  accountPageAddress,
  checkSignIn,
  jaspersWakeDelayMs,
  onSignInChange,
  refreshTerms,
  suspendJaspers,
  wakeJaspers,
} from './jaspers/jaspers'

// The schemes a plugin view's iframe loads from have to be declared before the app is ready; their
// handlers come after it, below.
registerSchemes()
// Prevent embedded browser views from advertising navigator.webdriver = true to sites such as Google Sign-In.
app.commandLine.removeSwitch('enable-automation')
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled')

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason)
  const stack = reason instanceof Error ? (reason.stack ?? null) : null
  console.error('unhandled rejection:', message)
  record({ kind: 'error', name: 'main', data: { message, stack } })
})

process.on('uncaughtException', (err) => {
  console.error('uncaught exception:', err.message)
  record({ kind: 'error', name: 'main', data: { message: err.message, stack: err.stack ?? null } })
})

// One Jaspers per user data folder, since two would write the same files. A second launch shows the
// first one's windows and leaves.
const primary = app.requestSingleInstanceLock()
if (!primary) app.quit()

app.whenReady().then(async () => {
  if (!primary) return
  setOnlineCheck(() => net.isOnline())
  start()
  await Promise.all([refreshTerms(), checkSignIn()])
  // Light, dark, or the system's, before the first window opens.
  startTheme()
  // What serves a plugin view's page and the runtime it borrows.
  registerViewHost()
  // The built-in views and sources go into the tree before the window opens, so the first push
  // already has them. The plugins follow, each bringing the connections it declares.
  registerBuiltins()
  // A call on a connection missing its key asks the user for it, whoever made the call.
  onMissingSecret(askForMissingSecret)
  // A server that signs its users in through Jaspers follows the app's sign-in: connected when it begins, waiting when it ends.
  onSignInChange(followSignIn)
  // The calls kept for the views that show a server's own page, less those whose panel is gone.
  startApps()
  startBrowsers()
  startLocalBrowserApi()
  // The user's skills; each plugin brings its own as it builds.
  startSkills()
  // What the assistant knows about the user, and what is always true.
  startMemory()
  // What was being said when the app was last closed.
  void startThreads()
  // Every source run is filed here. It is additive: a store that will not open costs the query
  // tool and the Data pane, and nothing else.
  startStore()
  stopOnQuit()
  // The badge's number, read back before anything new arrives.
  startInbox()
  // Before the plugins, since a stdio connection's command is looked up on PATH when it connects,
  // and an app opened from Finder has launchd's PATH rather than the user's.
  deferPluginStartup()
  void adoptShellPath().finally(() => {
    startPlugins()
    startPluginUpdates()
  })
  const wakeAll = (): void => {
    wakeEye()
    wakeJaspers()
    wakeHosts()
    wakeRetries()
    wakeLlm()
    wakeTasks()
    wakeUploads()
  }
  // The scheduler. A call task runs its tool the way the orchestrator would, on the task's
  // workspace; an instructions task is a request to the orchestrator, in a thread of its own, and its
  // reply joins the workspace's conversation. Neither can open the key field: nobody may be there to
  // answer it.
  startTasks({
    toolExists: (name) => findTool(name) !== undefined,
    runCall: runTaskCall,
    runAsk: runTask,
    intoChat: taskSaid,
    intoCentral: said,
    snapshotObservation: collectTaskObservation,
    snapshotRoom: collectRoomSnapshot,
    budgetBlock: async (at) => {
      const limit = budget()
      const message = overBudget(await spentToday(dayOf(at), 'task'), limit)
      return message ? { message, resetAt: nextLocalDayStart(at), dailyTokens: limit } : null
    },
    wakeDelayMs: jaspersWakeDelayMs,
    onWake: () => {
      wakeEye()
      wakeJaspers()
      wakeHosts()
      wakeRetries()
      wakeLlm()
      wakeUploads()
    },
  })
  registerConnectionIpc()
  registerAppsIpc()
  registerBrowserIpc()
  registerAgentIpc()
  // A loop that is gone stops what it was doing and is forgotten.
  watchLoops()
  startCollab()
  setReplicaLiveReader(replicaWatch)
  registerWelcomeIpc()
  registerVoiceIpc()
  registerLiveIpc()
  registerInstallIpc()
  registerHubIpc()
  registerSkillEditorIpc()
  registerMemoryIpc()
  registerSkillInstallIpc()
  registerDragIpc()

  // The renderer reads the tree once on load and hears every change after that over
  // state:changed. It changes nothing itself: it dispatches, and the result comes back by push.
  ipcMain.handle('state:get', () => toPublic(getState()))
  ipcMain.handle('state:dispatch', (event, action: unknown) =>
    recordAction(event.sender, action, () => dispatch(action)),
  )
  // What a window tells Eye: a click, how much was typed into a field, an error. Nothing comes back.
  ipcMain.on('eye:note', (event, note: unknown) => recordNote(event.sender, note))

  // A view runs a source and then reads its rows; the orchestrator reaches the same two functions
  // through its tools. Datasets stay in main: only the rows a view asked for cross.
  ipcMain.handle('source:run', async (_event, source: unknown, args: unknown, options: unknown) => {
    if (typeof source !== 'string' || !source) throw new Error('A source id is required.')
    const { fresh, workspaceId, panelId } = (typeof options === 'object' && options !== null ? options : {}) as {
      fresh?: unknown
      workspaceId?: unknown
      panelId?: unknown
    }
    const state = getState()
    // A view names the workspace it is on, since a plugin's code reads that one; main checks it is real.
    if (
      workspaceId !== undefined &&
      (typeof workspaceId !== 'string' || !state.workspaces.some((w) => w.id === workspaceId))
    )
      throw new Error('Unknown workspace.')
    const tab = typeof workspaceId === 'string' ? workspaceId : state.currentWorkspaceId
    // A view in a teammate's room is answered by the room's owner, except for `scope: 'viewer'`
    // sources, which run on the viewer's own terminal (or fail locally when uninstalled).
    const replica = typeof panelId === 'string' ? replicaAt(tab, panelId) : null
    const plugin = viewPlugin(source)
    const localPluginInstalled = plugin !== null && Object.hasOwn(state.plugins, plugin)
    const registered = getSource(source)
    const syncedViewerSources =
      plugin !== null && !localPluginInstalled ? getSyncedBundle(plugin)?.viewerSources : undefined
    const route = routePanelSourceCall({
      sourceId: source,
      isReplica: replica !== null,
      tilePlugin: replica?.view ? viewPlugin(replica.view) : null,
      localPluginInstalled,
      localSourceScope: registered?.def.scope,
      syncedViewerSources,
    })
    if (route.kind === 'plugin-not-installed') throw new Error(route.message)
    if (route.kind === 'replica-owner' && replica) return replicaSource(tab, replica, source, args)
    // Fresh skips a dataset still good for the arguments: a view refreshing asks for it.
    const result = await runSource(source, args, { fresh: fresh === true, workspaceId: tab })
    if (replica === null && registered?.def.confirm) {
      recordPanelThreadApproval(registered.plugin, registered.def.confirm, args, result.text)
    }
    return result
  })
  ipcMain.handle('store:query', (_event, sql: unknown, limit: unknown, from: unknown) => {
    if (typeof sql !== 'string') throw new Error('sql has to be a string.')
    const take = typeof limit === 'number' ? limit : undefined
    // The same for a statement over the store: a teammate's room reads its owner's.
    const { workspaceId, panelId } = (typeof from === 'object' && from !== null ? from : {}) as {
      workspaceId?: unknown
      panelId?: unknown
    }
    const replica =
      typeof workspaceId === 'string' && typeof panelId === 'string' ? replicaAt(workspaceId, panelId) : null
    if (replica) return replicaQuery(replica, sql, take)
    return query({ sql, limit: take })
  })
  ipcMain.handle('store:stats', () => stats())
  ipcMain.handle('store:usage', () => usageToday())
  ipcMain.handle('inbox:list', (_event, limit: unknown) => notifications(typeof limit === 'number' ? limit : 200))
  ipcMain.handle('tasks:runs', (_event, queryInput: unknown) => {
    const raw = (typeof queryInput === 'object' && queryInput !== null ? queryInput : {}) as Record<string, unknown>
    return readTaskRuns({
      ...(typeof raw.taskId === 'string' && raw.taskId.trim() ? { taskId: raw.taskId.trim() } : {}),
      ...(typeof raw.limit === 'number' && Number.isInteger(raw.limit) ? { limit: raw.limit } : {}),
      ...(typeof raw.before === 'number' && Number.isInteger(raw.before) ? { before: raw.before } : {}),
      ...(raw.includeUnchanged === true ? { includeUnchanged: true } : {}),
      ...(raw.onlyFailures === true ? { onlyFailures: true } : {}),
    })
  })
  ipcMain.handle('tasks:state', (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !/^t\d+$/.test(taskId.trim())) throw new Error('A task id like t1 is required.')
    return getTaskMemory(taskId.trim())
  })
  ipcMain.handle('store:compact', () => compact())
  ipcMain.handle('dataset:rows', (_event, datasetId: unknown) => {
    if (typeof datasetId !== 'string' || !datasetId) throw new Error('A dataset id is required.')
    return datasetRows(datasetId)
  })

  // Links out of the app: provider key pages, links in an answer, a view's `openLink`. https only.
  ipcMain.handle('shell:open-external', async (_event, url: unknown) => {
    if (!isHttps(url)) throw new Error('Only https links can be opened.')
    if (isAccountPageUrl(url, accountAddress())) {
      await checkSignIn(true)
      return shell.openExternal(accountPageAddress())
    }
    return shell.openExternal(url)
  })

  // Settings' link to the signed-in account's page on Account. Takes no address: main knows where
  // Account is, and the renderer never names it.
  ipcMain.handle('shell:open-account', async () => {
    await checkSignIn(true)
    return shell.openExternal(accountPageAddress())
  })

  // Settings > Eye's Reveal the folder, and its Delete all. Main knows the path; the renderer never
  // names one, and neither can reach a frame's contents.
  ipcMain.handle('shell:show-eye-folder', async () => {
    shell.openPath(await eyeFolder())
  })
  ipcMain.handle('eye:delete-all', () => deleteRecordings())

  // Settings > Pro mode's Show folder. Main knows the path; the renderer never names one.
  ipcMain.handle('shell:show-pro-folder', async () => {
    const folder = path.join(jaspersHome(), 'shell')
    await fsp.mkdir(folder, { recursive: true })
    shell.openPath(folder)
  })

  // A view's Copy button. Main writes the clipboard, since a plugin's sandboxed frame has none.
  ipcMain.handle('clipboard:write', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('Only text can be copied.')
    clipboard.writeText(text)
  })

  // Which build this is, and the checks that keep it current where it can be.
  startUpdates()
  // The menu bar icon, notifications while the window is away, and waking the scheduler after sleep.
  // Settings lives where a Mac user looks for it. Main does not own that screen, so the menu shows
  // the windows and the front one opens it.
  installMenu({
    openSettings: () => openSettingsWindow(),
    // With more windows open than screens, the ones left over stay open and a notice says which.
    useAllScreens: () => allScreensWithNotice(),
    // Going back refuses when a window holds something that cannot be moved into the main window's
    // grid; the message goes where the app says things, since the menu has nowhere to show one.
    useOneScreen: () => oneScreenOrNotice(),
  })

  const reopen = (): void => {
    void refreshTerms()
    void checkSignIn(true)
    showAll()
  }
  startBackground({
    showWindow: reopen,
    windowInFront: anyInFront,
    suspendTasks: () => {
      suspendEye()
      suspendTasks()
      suspendHosts()
      suspendRetries()
      suspendJaspers()
      suspendLlm()
      suspendUploads()
    },
    wakeTasks: wakeAll,
    installUpdate,
    runsInFlight: hasLiveRuns,
    onRunsChange: onLiveRunsChange,
  })
  // Eye, if the user has it on: a frame of the app's own windows every minute, and a line of
  // telemetry for what the app did. It records into a folder on this machine, and the uploader
  // sends each piece to Jaspers as soon as it is whole. Started here rather than with a window, so
  // recording carries on with the windows closed to the menu bar, as the tasks do.
  startEye({ secrets: knownSecrets, onWake: wakeAll })
  startTelemetry()
  startUploads()
  // A launch at login starts hidden: the windows load, so the views on screen keep working, and
  // stay out of the way until the menu bar icon or another launch shows them.
  openAllStored(!startsHidden())
  // Screens come and go while the app runs: a window whose display is unplugged comes back onto one
  // that exists rather than sitting off-screen. After the windows, since it moves them.
  watchDisplays()

  app.on('second-instance', reopen)
  // The dock icon on macOS.
  app.on('activate', reopen)
  app.on('browser-window-focus', () => void checkSignIn(true))
})

// The stdio servers are children of this process and go with it.
app.on('will-quit', closeAll)
app.on('will-quit', stopLocalBrowserApi)
app.on('will-quit', closeAllBrowsers)
// So are plugins' hosts. Jobs still running get to save what they have first: the quit waits for
// the hosts to stop them, once, then goes ahead.
// Eye's session is complete once nothing more can be recorded into it, and only then may its
// telemetry be sent: so it ends on the quit that goes ahead, not the one held back, while stopping
// jobs can still raise notices and record. The closing line is written on this turn, since the app
// goes on it.
// A quit asked for again while the hosts are stopping waits with the first one.
let hostsStopping = false
let hostsStopped = false
let uploadsFlushing = false
let uploadsFlushed = false
app.on('before-quit', (event) => {
  flush()
  if (hostsStopping || uploadsFlushing) {
    event.preventDefault()
    return
  }
  if (!hostsStopped && Object.values(getState().plugins).some((p) => p.jobs.length > 0)) {
    event.preventDefault()
    hostsStopping = true
    void stopAllHosts('the app is quitting').finally(() => {
      hostsStopping = false
      hostsStopped = true
      app.quit()
    })
    return
  }
  // The quit goes ahead: a host that goes from here on goes with the app.
  quittingHosts()
  closePendingRuns()
  endSession()
  flush()
  if (!uploadsFlushed && canFlushUploads()) {
    event.preventDefault()
    uploadsFlushing = true
    void flushUploads().finally(() => {
      uploadsFlushing = false
      uploadsFlushed = true
      app.quit()
    })
  }
})
app.on('will-quit', killAllHosts)
app.on('will-quit', stopUploads)
// Nothing scheduled starts while the app goes.
app.on('will-quit', stopTasks)
// Writes wait a moment after a change; write anything still waiting before the app goes.
app.on('will-quit', flush)

// Closing hides the window rather than closing it, so this rarely fires; when it does, the app still
// stays, in the menu bar, on every platform. Quit from there ends it.
app.on('window-all-closed', () => undefined)
