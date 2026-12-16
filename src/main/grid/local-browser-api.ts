import path from 'node:path'
import { jaspersHome } from '../home'
import { getState, subscribe } from '../state'
import {
  closeLocalBrowserWindow,
  executeLocalBrowserAction,
  getLocalBrowserWindowStatus,
  listBrowserDownloads,
  listLocalBrowserPanels,
  setLocalBrowserDownloadsDir,
} from './browser'
import { startLocalBrowserServer, type LocalBrowserServerHandle } from './local-browser-server'

let activeServer: LocalBrowserServerHandle | null = null
let pendingTransition: Promise<void> = Promise.resolve()

function shouldEnable(): boolean {
  if (process.env['JASPERS_LOCAL_BROWSER_API'] === '1') return true
  return getState().proMode.localBrowserApi === true
}

function downloadsRoot(): string {
  return path.join(jaspersHome(), 'shell', 'downloads')
}

function enqueueSync(): void {
  pendingTransition = pendingTransition
    .then(async () => {
      const enabled = shouldEnable()
      if (enabled && !activeServer) {
        const downloadsDir = downloadsRoot()
        setLocalBrowserDownloadsDir(downloadsDir)
        activeServer = await startLocalBrowserServer({
          homeDir: jaspersHome(),
          backend: {
            downloadsDir,
            getHealth: () => {
              const win = getLocalBrowserWindowStatus()
              return {
                ok: true,
                downloadsDir,
                windowOpen: win.windowOpen,
                windowVisible: win.windowVisible,
                panels: listLocalBrowserPanels(),
              }
            },
            listPanels: () => listLocalBrowserPanels(),
            listDownloads: (limit) => listBrowserDownloads(limit),
            executeAction: (req, signal) => executeLocalBrowserAction(req, downloadsDir, signal),
          },
        })
      } else if (!enabled && activeServer) {
        const handle = activeServer
        activeServer = null
        setLocalBrowserDownloadsDir(null)
        closeLocalBrowserWindow()
        await handle.close()
      }
    })
    .catch((err: unknown) => {
      console.warn('[local-browser-api]', err instanceof Error ? err.message : String(err))
    })
}

export function startLocalBrowserApi(): void {
  enqueueSync()
  subscribe((next, prev) => {
    if (next.proMode.localBrowserApi !== prev.proMode.localBrowserApi) {
      enqueueSync()
    }
  })
}

export function stopLocalBrowserApi(): void {
  setLocalBrowserDownloadsDir(null)
  closeLocalBrowserWindow()
  const handle = activeServer
  activeServer = null
  if (handle) {
    void handle.close()
  }
}
