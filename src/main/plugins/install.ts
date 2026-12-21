import { BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions } from 'electron'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { asRequest, describeSource, parseSource, type PrepareResult } from '../../shared/plugins/install'
import { withoutPluginApprovals } from '../../shared/plugins/approvals'
import { isPluginId } from '../../shared/plugins/id'
import { withInstallLock } from './archive-fetch'
import { addNotice } from '../app/notices'
import { homePluginsRoot, installRoot } from '../home'
import { hubItem } from '../hub/hub'
import { bundlePlugin } from './bundle'
import { installDefaults } from './default-install'
import { readInstallRecord } from './install-record'
import {
  commitStaged,
  discardStaged,
  latestReleaseTag,
  stageFile,
  stageFromHub,
  stageHubUpdate,
  stageSource,
  type Staged,
} from './install-stage'
import { readBuildRecordFile } from './build-record'
import { onUpdateRequired } from './mcp'
import { evaluatePlugin } from './plugin-eval'
import { isHostBusy } from './plugin-host'
import {
  checkPluginUpdates,
  createPluginUpdateState,
  type PluginUpdateDeps,
  type PluginUpdateOptions,
} from './plugin-updates'
import { bundlePath, rebuildPlugin } from './plugins'
import { getState, update } from '../state'

// Installing a plugin from outside. Asked: the archive is staged and checked (install-stage.ts), and
// held under a token while the user decides. Nothing of the plugin is built or run before the user
// says Install; after that, the folder moves into the user's plugins and the watcher builds it like
// any other. The Settings pane and onboarding's Plugins step start this over the three IPC calls
// below; the assistant's install_plugin tool starts it from a link and asks the user before confirming.
// Unasked: Jaspers Research on setup sign-in (default-install.ts) and background auto-updates for
// already-installed official, Hub-reviewed plugins (plugin-updates.ts). No tool reaches either path.

/** The install the prompt is asking about, under its token. */
interface Held {
  token: string
  staged: Staged
}

let held: Held | null = null

/** Whether the user currently has a trust prompt open for this plugin. */
export function isInstallPending(id: string): boolean {
  return held?.staged.manifest.id === id
}

/** Clears staging left by earlier sessions and registers plugin prepare, confirm, and cancel IPC handlers. */
export function registerInstallIpc(): void {
  // What an earlier session left half done.
  fs.rmSync(installRoot(), { recursive: true, force: true })
  ipcMain.handle('plugin:install-prepare', (event, raw: unknown) =>
    prepareInstall(raw, BrowserWindow.fromWebContents(event.sender)),
  )
  ipcMain.handle('plugin:install-confirm', (_event, token: unknown) => confirmInstall(asToken(token)))
  ipcMain.handle('plugin:install-cancel', (_event, token: unknown) => cancelInstall(asToken(token)))
}

/** Stages a plugin and answers what the user is to be shown. `win` is where a file dialog opens. */
export async function prepareInstall(raw: unknown, win: BrowserWindow | null): Promise<PrepareResult> {
  const request = asRequest(raw)
  return withInstallLock(async () => {
    await drop()
    let staged: Staged
    if (request.kind === 'update') {
      const record = readInstallRecord(path.join(homePluginsRoot(), request.id))
      if (!record)
        throw new Error(`${request.id} was not installed from a source, so there is nothing to update it from.`)
      if (record.source.kind === 'file')
        throw new Error(`${request.id} was installed from a file. Choose the new file to update it.`)
      const changed = await stageSource(record.source, { id: request.id, sha256: record.sha256 })
      if (!changed) return { upToDate: true, id: request.id, version: record.version }
      staged = changed
    } else if (request.kind === 'file') {
      const file = await chooseFile(win)
      if (!file) return null
      staged = await stageFile(file)
    } else {
      staged = await stageSource(request.kind === 'hub' ? request : parseSource(request.text))
    }
    const token = randomBytes(16).toString('hex')
    held = { token, staged }
    const { manifest, source, sha256, replaces, hub } = staged
    return {
      token,
      id: manifest.id,
      title: manifest.title,
      version: manifest.version,
      description: manifest.description,
      source: describeSource(source),
      sha256,
      replaces,
      hub,
    }
  })
}

/** Moves what is staged under `token` into the user's plugins. Only ever called on the user's yes. */
export async function confirmInstall(token: string): Promise<void> {
  const waiting = held
  if (!waiting || waiting.token !== token) throw new Error('That install is no longer waiting. Start it again.')
  held = null
  await commitStaged(waiting.staged)
  rebuildPlugin(waiting.staged.manifest.id)
}

/** Removes the staged plugin only when `token` matches; stale tokens do nothing. */
export async function cancelInstall(token: string): Promise<void> {
  if (held?.token === token) await drop()
}

async function drop(): Promise<void> {
  const waiting = held
  if (!waiting) return
  held = null
  await discardStaged(waiting.staged)
}

/**
 * What a Jaspers sign-up comes with, which default-install.ts decides on: here with the plugins in
 * the tree and the folder, Hub, the stage, the notices, and the tree's mark for the plugin step.
 */
export function installDefaultsForSignUp(): Promise<void> {
  return installDefaults({
    installed: (id) => getState().plugins[id] !== undefined || fs.existsSync(path.join(homePluginsRoot(), id)),
    item: hubItem,
    stage: stageFromHub,
    commit: async (staged) => {
      await commitStaged(staged)
      rebuildPlugin(staged.manifest.id)
    },
    discard: discardStaged,
    notice: (text) => addNotice('plugins', text),
    setInstalling: (id) => update((state) => (state.installing === id ? state : { ...state, installing: id })),
  })
}

/**
 * An installed or built plugin leaves: its folder goes to the trash, and its keys, its connections' OAuth
 * sessions, its skills' switches, and its cached bundle go with it.
 */
export async function removeInstalled(id: string): Promise<void> {
  if (!isPluginId(id)) throw new Error(`Unknown plugin ${id}.`)
  const dir = path.join(homePluginsRoot(), id)
  if (!readInstallRecord(dir) && !readBuildRecordFile(dir))
    throw new Error(
      `${id} was neither installed from a source nor built by the assistant, so the app leaves its folder alone.`,
    )
  await shell.trashItem(dir)
  rebuildPlugin(id)
  console.log(`[install] ${id} removed`)
  update((state) => {
    const secrets = { ...state.secrets }
    delete secrets[id]
    const oauth = Object.fromEntries(
      Object.entries(state.oauth).filter(([connection]) => !connection.startsWith(`${id}/`)),
    )
    const allowedApps = Object.fromEntries(
      Object.entries(state.allowedApps).filter(([connection]) => !connection.startsWith(`${id}/`)),
    )
    const sourceApprovals = withoutPluginApprovals(state.sourceApprovals, id)
    const disabledSkills = state.disabledSkills.filter((skill) => !skill.startsWith(`${id}:`))
    return { ...state, secrets, oauth, allowedApps, sourceApprovals, disabledSkills }
  })
  await fsp.rm(path.dirname(bundlePath(id)), { recursive: true, force: true })
}

async function chooseFile(win: BrowserWindow | null): Promise<string | null> {
  // A driven run cannot press a native dialog. Only a sandboxed run sets JASPERS_HOME.
  const answer = process.env['JASPERS_TEST_INSTALL_FILE']
  if (answer && process.env['JASPERS_HOME']) return answer
  const options: OpenDialogOptions = {
    title: 'Install a plugin',
    properties: ['openFile'],
    filters: [{ name: 'Plugin archives', extensions: ['zip', 'gz', 'tgz'] }],
  }
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

function asToken(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[0-9a-f]{32}$/.test(raw)) throw new Error('Malformed install token.')
  return raw
}

const FIRST_UPDATE_CHECK_MS = 10_000
const UPDATE_CHECK_EVERY_MS = 4 * 60 * 60 * 1000
const BUSY_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000]

let checkingUpdates: Promise<void> | null = null
let busyUpdateRetry: NodeJS.Timeout | null = null
let busyRetryAttempt = 0
let updatesStarted = false
const pluginUpdateState = createPluginUpdateState()

const updateDeps: PluginUpdateDeps = {
  installed: () =>
    Object.values(getState().plugins).flatMap((plugin) => {
      if (plugin.origin !== 'installed') return []
      const record = readInstallRecord(plugin.dir)
      return record ? [{ id: plugin.id, version: record.version, sha256: record.sha256, source: record.source }] : []
    }),
  autoUpdateEnabled: () => getState().pluginAutoUpdate,
  hubItem: async (handle, name) => {
    const item = await hubItem(handle, name)
    if (!item?.shown) return null
    return {
      version: item.shown.version,
      official: item.official,
      reviewed: item.shown.state === 'approved',
    }
  },
  githubVersion: latestReleaseTag,
  isBusy: (id) => {
    const plugin = getState().plugins[id]
    return isHostBusy(id) || isInstallPending(id) || plugin?.status === 'building' || (plugin?.jobs.length ?? 0) > 0
  },
  isUnchanged: (entry) => {
    const plugin = getState().plugins[entry.id]
    if (!plugin || plugin.origin !== 'installed') return false
    const record = readInstallRecord(plugin.dir)
    if (!record || record.version !== entry.version || record.sha256 !== entry.sha256) return false
    return describeSource(record.source) === describeSource(entry.source)
  },
  stageHubUpdate,
  verifyStaged: async (staged) => {
    const code = await bundlePlugin(staged.root, path.join(staged.dir, 'check.bundle.js'))
    evaluatePlugin(code, staged.manifest.id)
  },
  commit: async (staged) => {
    await commitStaged(staged)
    rebuildPlugin(staged.manifest.id)
  },
  discard: discardStaged,
  setAvailable: (id, installedVersion, available) => {
    update((state) => {
      const plugin = state.plugins[id]
      if (!plugin?.install || plugin.install.version !== installedVersion) return state
      if ((plugin.install.available ?? null) === available) return state
      return {
        ...state,
        plugins: {
          ...state.plugins,
          [id]: { ...plugin, install: { ...plugin.install, available } },
        },
      }
    })
  },
  notice: (text) => addNotice('plugins', text),
  log: (message) => console.log(message),
  warn: (message) => console.warn(message),
}

/** Checks installed plugins for updates now, auto-updating eligible official Hub plugins when enabled. */
export async function checkInstalledPluginUpdates(
  options: PluginUpdateOptions & { force?: boolean } = {},
): Promise<void> {
  if (busyUpdateRetry) {
    clearTimeout(busyUpdateRetry)
    busyUpdateRetry = null
  }
  const mustRun = options.manual === true || options.force === true
  if (checkingUpdates && !mustRun) {
    return checkingUpdates
  }
  while (checkingUpdates) {
    await checkingUpdates.catch(() => undefined)
  }
  if (!options.onlyIds) busyRetryAttempt = 0
  const run = checkPluginUpdates(updateDeps, pluginUpdateState, options)
    .then((result) => {
      if (result.deferred.length > 0 && busyRetryAttempt < BUSY_RETRY_DELAYS_MS.length && busyUpdateRetry === null) {
        const delay = BUSY_RETRY_DELAYS_MS[busyRetryAttempt++]!
        const deferredIds = new Set(result.deferred)
        busyUpdateRetry = setTimeout(() => {
          busyUpdateRetry = null
          void checkInstalledPluginUpdates({ onlyIds: deferredIds }).catch(() => undefined)
        }, delay)
      } else if (result.deferred.length === 0) {
        busyRetryAttempt = 0
      }
    })
    .finally(() => {
      if (checkingUpdates === run) checkingUpdates = null
    })
  checkingUpdates = run
  return run
}

/** Starts periodic background checks and wires retired-endpoint triggers to check plugin updates. */
export function startPluginUpdates(): void {
  if (updatesStarted) return
  updatesStarted = true
  onUpdateRequired(() => checkInstalledPluginUpdates())
  setTimeout(() => void checkInstalledPluginUpdates().catch(() => undefined), FIRST_UPDATE_CHECK_MS)
  setInterval(() => void checkInstalledPluginUpdates().catch(() => undefined), UPDATE_CHECK_EVERY_MS)
}
