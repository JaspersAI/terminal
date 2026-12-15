import { useEffect, useMemo, useRef, type ReactElement } from 'react'
import { BridgeProvider, PanelProvider } from '@jaspers-ai/sdk'
import { WorkingProvider, type BridgeRequest } from '@jaspers-ai/sdk/host'
import { viewErrorMessage } from '../../../shared/grid/grid'
import { liveKeyOf } from '../../../shared/plugins/live'
import { viewSandbox } from '../../../shared/plugins/plugins'
import { hostBridgeFor, runSourceIn } from '../../lib/bridge'
import { replicaShare } from '../../lib/replica'
import { subscribeLive } from '../../lib/live'
import { dispatch, useAppState } from '../../lib/state'
import { BUILT_IN_VIEWS } from '../../views'
import { microphonePermissionMessage } from '../../../shared/llm/voice'
import { Recorder } from '../composer/recorder'
import { send } from './send'
import { noteError, noteFromView } from '../../lib/eye'

interface Props {
  workspaceId: string
  panelId: string
  elementId: string
  /** A registry id, like core/note. */
  view: string
  active?: boolean
  focused: boolean
  working?: boolean
  zoom: number
  onZoomGesture?: (direction: 'in' | 'out' | 'reset') => void
}

/**
 * What mounts a view inside an element: the component for the id, with the bridge it reads and
 * writes the panel through. A built-in view is a component in this bundle and gets the host bridge
 * itself; a plugin's is a bundle of its own and gets an iframe, and a bridge over postMessage that
 * answers the same calls, so the hooks inside never learn which of the two they have. Either way
 * the view is keyed on its plugin's build version, so a rebuild remounts it and it reads its state
 * and output back from the tree.
 *
 * Nothing but a view is drawn here. A view nothing is registered for draws nothing: its plugin is
 * still being built as the app starts, or is gone. One whose plugin is waiting on the user is not
 * mounted at all: its tile asks for what the plugin needs, in its box (`ElementFrame`).
 */
export function ViewHost({
  workspaceId,
  panelId,
  elementId,
  view,
  active = true,
  focused,
  working = false,
  zoom,
  onZoomGesture,
}: Props): ReactElement | null {
  const panel = useMemo(() => ({ id: panelId, workspaceId }), [panelId, workspaceId])
  const bridge = useMemo(() => hostBridgeFor(workspaceId, panelId), [workspaceId, panelId])
  const views = useAppState((s) => s.views)
  const plugins = useAppState((s) => s.plugins)
  const plugin = views[view]?.plugin
  if (plugin) {
    const sandbox = viewSandbox(plugins[plugin]?.frames ?? [])
    return (
      <PluginView
        // A sandbox applies when a frame loads, so a new one remounts the frame just as a rebuild does.
        key={`${plugins[plugin]?.version ?? 0}:${sandbox}`}
        workspaceId={workspaceId}
        panelId={panelId}
        elementId={elementId}
        plugin={plugin}
        // The registry id is `<plugin>/<name>`, and the frame asks for the view by name.
        name={view.slice(plugin.length + 1)}
        version={plugins[plugin]?.version ?? 0}
        sandbox={sandbox}
        installed={plugins[plugin] !== undefined}
        microphone={plugins[plugin]?.capabilities.includes('microphone') ?? false}
        title={views[view]?.title ?? view}
        active={active}
        focused={focused}
        working={working}
        zoom={zoom}
        onZoomGesture={onZoomGesture}
      />
    )
  }
  const View = BUILT_IN_VIEWS[view]
  if (!View) return null
  return (
    <BridgeProvider value={bridge}>
      <PanelProvider value={panel}>
        <WorkingProvider value={working}>
          <View panel={panel} />
        </WorkingProvider>
      </PanelProvider>
    </BridgeProvider>
  )
}

interface FrameProps {
  workspaceId: string
  panelId: string
  elementId: string
  plugin: string
  name: string
  version: number
  sandbox: string
  /** True when the plugin is installed locally on this terminal (as opposed to a synced bundle). */
  installed: boolean
  /** Whether the plugin declared `microphone`, which its views' dictation needs. */
  microphone: boolean
  title: string
  active: boolean
  focused: boolean
  working: boolean
  zoom: number
  onZoomGesture?: (direction: 'in' | 'out' | 'reset') => void
}

/**
 * A plugin's view: an iframe on the plugin's own origin, and the relay between it and the host
 * bridge. Nothing in the frame is trusted beyond the shape of its messages: every write goes
 * through the same dispatch a built-in view uses and main validates it there.
 */
function PluginView({
  workspaceId,
  panelId,
  elementId,
  plugin,
  name,
  version,
  sandbox,
  installed,
  microphone,
  title,
  active,
  focused,
  working,
  zoom,
  onZoomGesture,
}: FrameProps): ReactElement {
  const frame = useRef<HTMLIFrameElement>(null)
  const bridge = useMemo(() => hostBridgeFor(workspaceId, panelId), [workspaceId, panelId])
  const activeRef = useRef(active)
  activeRef.current = active
  const flushActiveRef = useRef<(() => void) | null>(null)
  const initialWorking = useRef(working)
  const workingNow = useRef(working)
  workingNow.current = working
  const initialZoom = useRef(zoom)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const zoomGestureRef = useRef(onZoomGesture)
  zoomGestureRef.current = onZoomGesture

  useEffect(() => {
    const iframe = frame.current
    if (!iframe) return
    const subscriptions = new Map<number, () => void>()
    const deferredSubs = new Map<number, unknown>()
    let deferredOutput: { panel: { id: string; workspaceId: string }; output: Record<string, unknown> } | null = null
    let deferredText: { panel: { id: string; workspaceId: string }; text: string | null } | null = null
    let publishedOutputOnce = false
    let publishedTextOnce = false
    let nextSub = 1
    // Dictation records here, in the app's window, so the frame gets the words and never the audio.
    const recorder = new Recorder()

    const post = (message: unknown): void => iframe.contentWindow?.postMessage(message, '*')

    flushActiveRef.current = () => {
      for (const [subId, value] of deferredSubs) {
        if (subscriptions.has(subId)) post({ method: 'store.changed', params: { subId, value } })
      }
      deferredSubs.clear()
      if (deferredOutput) {
        const pending = deferredOutput
        deferredOutput = null
        void bridge.publish(pending.panel, pending.output).catch(() => undefined)
      }
      if (deferredText) {
        const pending = deferredText
        deferredText = null
        void bridge.publishText(pending.panel, pending.text).catch(() => undefined)
      }
      const box = iframe.getBoundingClientRect()
      const scale = zoomRef.current
      if (box.width > 0 || box.height > 0) {
        post({ method: 'resize', params: { width: box.width / scale, height: box.height / scale } })
      }
    }

    function onMessage(event: MessageEvent): void {
      // Only this element's own frame. Its origin is opaque, or shared with every frame of its
      // plugin when the plugin frames a site, so the window is what identifies it.
      if (event.source !== iframe?.contentWindow) return
      // An error or an interaction in the view, told by the page the app put around it: recorded on the panel and in Eye.
      const told = event.data as { method?: unknown; params?: unknown } | null
      if (told?.method === 'view.error') {
        const message = viewErrorMessage(told.params)
        if (message) send({ type: 'panel.fail', workspaceId, panelId, error: message })
        noteError('view', told.params, { view: `${plugin}/${name}`, plugin })
        return
      }
      if (told?.method === 'view.zoom' && typeof told.params === 'object' && told.params !== null) {
        const dir = (told.params as { name?: unknown }).name
        if (dir === 'in' || dir === 'out' || dir === 'reset') {
          zoomGestureRef.current?.(dir)
        }
        return
      }
      if (told?.method === 'view.eye' && typeof told.params === 'object' && told.params !== null) {
        const raw = told.params as Record<string, unknown>
        const box = iframe?.getBoundingClientRect()
        const scale = zoomRef.current
        const translated =
          raw['kind'] === 'click' && typeof raw['x'] === 'number' && typeof raw['y'] === 'number' && box
            ? { ...raw, x: raw['x'] * scale + box.left, y: raw['y'] * scale + box.top }
            : raw
        noteFromView(translated, { view: `${plugin}/${name}`, plugin, panel: panelId })
        return
      }
      const request = event.data as BridgeRequest
      if (typeof request?.id !== 'number' || typeof request.method !== 'string') return
      const params = (request.params ?? {}) as Record<string, unknown>
      if (request.method === 'store.subscribe') return subscribe(request.id, String(params['path']))
      if (request.method === 'store.unsubscribe') {
        const subId = Number(params['subId'])
        subscriptions.get(subId)?.()
        subscriptions.delete(subId)
        deferredSubs.delete(subId)
        post({ id: request.id, result: null })
        return
      }
      void (async () => {
        try {
          post({ id: request.id, result: await run(request.method, params) })
        } catch (err) {
          post({ id: request.id, error: { message: err instanceof Error ? err.message : String(err) } })
        }
      })()
    }

    /**
     * The value there now arrives while `subscribe` is still running, and the frame cannot route it
     * until it knows the id, so it goes out behind the reply rather than in front of it. A `live/`
     * path is a value the frame's own plugin published; every other path is the tree.
     */
    function subscribe(id: number, path: string): void {
      const subId = nextSub++
      const held: unknown[] = []
      let replied = false
      const deliver = (value: unknown): void => {
        if (!replied) {
          held.push(value)
          return
        }
        if (!activeRef.current) {
          deferredSubs.set(subId, value)
          return
        }
        post({ method: 'store.changed', params: { subId, value } })
      }
      try {
        const key = liveKeyOf(path)
        subscriptions.set(
          subId,
          key !== null
            ? subscribeLive(plugin, key, deliver, replicaShare(workspaceId, panelId))
            : bridge.subscribe(path, deliver),
        )
      } catch (err) {
        post({ id, error: { message: err instanceof Error ? err.message : String(err) } })
        return
      }
      post({ id, result: subId })
      post({ method: 'working', params: { working: workingNow.current } })
      replied = true
      for (const value of held) post({ method: 'store.changed', params: { subId, value } })
    }

    /**
     * The rest of the bridge, one call each. The panel and the workspace are this host's own, never
     * ones the frame names: a frame may hold a teammate's code, and it speaks for its own tile only.
     */
    async function run(method: string, params: Record<string, unknown>): Promise<unknown> {
      const panel = { id: panelId, workspaceId }
      switch (method) {
        case 'store.get': {
          const path = String(params['path'])
          const key = liveKeyOf(path)
          return key !== null ? window.app.live.get(plugin, key, replicaShare(workspaceId, panelId)) : bridge.get(path)
        }
        case 'panel.setState':
          return bridge.setState(panel, params['path'] as string[], params['value'])
        case 'panel.publish': {
          const output = params['output'] as Record<string, unknown>
          if (!activeRef.current && publishedOutputOnce) {
            deferredOutput = { panel, output }
            return null
          }
          publishedOutputOnce = true
          deferredOutput = null
          return bridge.publish(panel, output)
        }
        case 'panel.publishText': {
          const text = params['text'] as string | null
          if (!activeRef.current && publishedTextOnce) {
            deferredText = { panel, text }
            return null
          }
          publishedTextOnce = true
          deferredText = null
          return bridge.publishText(panel, text)
        }
        case 'source.run':
          // The frame's own workspace, never one the frame names: a plugin's code reads it as ctx.workspace.
          return runSourceIn(
            workspaceId,
            String(params['source']),
            params['args'],
            { fresh: params['fresh'] === true },
            panelId,
          )
        case 'dataset.rows':
          return bridge.datasetRows(String(params['datasetId']))
        case 'link.open':
          return bridge.openLink(String(params['url']))
        case 'clipboard.write':
          return bridge.copyText(params['text'] as string)
        case 'secret.authorize': {
          if (!installed) {
            throw new Error(`PLUGIN_NOT_INSTALLED: Install the ${plugin} plugin on this terminal to sign in.`)
          }
          const key = String(params['key'] ?? '')
          const clientId = typeof params['clientId'] === 'string' ? params['clientId'] : undefined
          return dispatch({ type: 'plugin.authorizeSecret', plugin, key, ...(clientId ? { clientId } : {}) })
        }
        case 'voice.start':
          if (!microphone) throw new Error(`Declare "microphone" in ${plugin}'s capabilities to listen.`)
          if (!(await window.app.voice.requestMicrophone())) {
            throw new Error(microphonePermissionMessage(window.app.platform))
          }
          return recorder.start(window.app.platform)
        case 'voice.stop': {
          const recording = await recorder.stop()
          return recording.durationMs < 400 ? '' : window.app.voice.transcribe(recording.audio, recording.mimeType)
        }
        case 'voice.cancel':
          if (recorder.active) await recorder.stop()
          return null
        default:
          throw new Error(`Unknown bridge method ${method}.`)
      }
    }

    window.addEventListener('message', onMessage)
    // A frame cannot measure the element it fills, so the size it is drawn at is sent to it.
    const observer = new ResizeObserver((entries) => {
      if (!activeRef.current) return
      const box = entries[0]?.contentRect
      const scale = zoomRef.current
      if (box) post({ method: 'resize', params: { width: box.width / scale, height: box.height / scale } })
    })
    observer.observe(iframe)
    return () => {
      flushActiveRef.current = null
      window.removeEventListener('message', onMessage)
      observer.disconnect()
      for (const unsubscribe of subscriptions.values()) unsubscribe()
      subscriptions.clear()
      deferredSubs.clear()
      // A view that goes away while listening lets go of the microphone.
      if (recorder.active) void recorder.stop()
    }
  }, [workspaceId, bridge, plugin, name, panelId, microphone])

  useEffect(() => {
    if (active) flushActiveRef.current?.()
  }, [active])

  // Nothing in the SDK reads this yet; it is the half of the protocol the host owns.
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ method: 'focus', params: { focused } }, '*')
  }, [focused])

  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ method: 'working', params: { working } }, '*')
  }, [working])

  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ method: 'zoom', params: { zoom } }, '*')
  }, [zoom])

  // A press inside the frame never reaches this page. The window losing focus to the frame is the
  // only sign of one, and it is what focuses the element then.
  useEffect(() => {
    if (focused) return
    function onBlur(): void {
      if (document.activeElement === frame.current) send({ type: 'element.focus', workspaceId, elementId })
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [focused, workspaceId, elementId])

  return (
    <iframe
      ref={frame}
      title={title}
      sandbox={sandbox}
      src={`jaspers-plugin://${plugin}/index.html?view=${encodeURIComponent(name)}&panel=${panelId}&workspace=${workspaceId}&v=${version}&working=${initialWorking.current ? '1' : '0'}&zoom=${initialZoom.current}`}
      className="absolute inset-0 h-full w-full border-0 bg-background"
    />
  )
}
