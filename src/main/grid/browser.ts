import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  session,
  shell,
  WebContentsView,
  type Session,
  type WebContents,
  type WebPreferences,
} from 'electron'
import { zoomKey } from '../../shared/app/eye-events'
import {
  browserWebAuthnCapabilityScript,
  parseWebAuthnClientEvent,
  selectWebAuthnAccountDecision,
  shouldManageBrowserWebAuthn,
  WEBAUTHN_IPC_CANCEL,
  WEBAUTHN_IPC_EVENT,
  webAuthnNoticeBounds,
  type WebAuthnNoticeState,
} from '../../shared/grid/browser-webauthn'
import {
  BROWSER_PARTITION,
  BROWSER_VIEW,
  browserEmulationOverrideForUrl,
  browserRequestHeaders,
  browserStealthScript,
  browserUserAgent,
  browserUserAgentForUrl,
  DEFAULT_BROWSER_BOUNDS,
  DEFAULT_BROWSER_URL,
  formatBrowserPageText,
  googleAuthUserAgent,
  isBlankBrowserPopupUrl,
  isBrowserUrl,
  isPerimeterXCookieName,
  ORB_OVERLAY_PAD,
  orbOverlayBounds,
  shouldShowOrbOverlay,
  type BrowserBounds,
  type BrowserEmulationOverride,
  type BrowserPageLink,
} from '../../shared/grid/browser'
import {
  browserEdgeScrollScript,
  browserReadPageScript,
  browserResolveTargetScript,
  browserSelectAllActiveScript,
  extractBrowserTextSummary,
  MAX_BROWSER_CONTROL_LABEL,
  MAX_BROWSER_CONTROLS,
  resolveBrowserKeySpec,
  type BrowserInteraction,
  type BrowserInteractionOutcome,
  type BrowserKeySpec,
  type BrowserPageControl,
} from '../../shared/grid/browser-interact'
import {
  buildLoginProbeScript,
  buildScriptEvalWrapper,
  buildScriptWaitProbeScript,
  capScriptOutputValue,
  evaluateLoginProgress,
  isLikelyAuthUrl,
  LOCAL_BROWSER_DOWNLOADS_CAP,
  LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES,
  sanitizeDownloadFilename,
  type BrowserDownloadRecord,
  type LocalBrowserActionRequest,
  type LocalBrowserPanelInfo,
  type LoginBaseline,
  type LoginPredicate,
  type LoginProbeSample,
} from '../../shared/grid/local-browser-api'
import type { LocalBrowserActionResponse } from './local-browser-server'
import { navigateLocalBrowserView, type LocalBrowserNavHandlers, type LocalBrowserNavTarget } from './local-browser-nav'
import { PANEL_TEXT_MAX, panelOf, stepZoom, tileZoom } from '../../shared/grid/grid'
import { replicaAt } from '../collab/collab'
import { getGrids } from './grid'
import { publishChecked, publishTextChecked, replacePanelStateChecked, setPanelStateChecked } from '../actions'
import { getState, subscribe } from '../state'
import {
  createBrowserLoadTracker,
  createBrowserManager,
  createBrowserUserAgentSync,
  type BrowserInteractionResult,
  type BrowserManager,
  type BrowserViewEvents,
  type ManagedBrowserView,
  type ManagedWindow,
} from './browser-manager'
import { changeZoom, findElement, focus } from './grid'
import { createBrowserWebAuthnController } from './browser-webauthn-controller'
import { isHttps, windowNumberOf, windowOf } from './windows'
import orbLogoDataUrl from '../../renderer/assets/jaspers-logo-black.png?inline'

// Electron's native `WebContentsView` backing for `core/browser` panels. Each tab runs in the
// persistent `persist:browser` session partition with sandboxed, context-isolated preferences and a
// clean Chrome User-Agent so user sign-ins persist across restarts without triggering bot blocks.

/** Only media playback and fullscreen are granted to browsed pages; camera, mic, geolocation, and device APIs are denied. */
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'mediaKeySystem'])

/** Dedicated isolated world for `core/browser` DOM scripts so page scripts never observe helper globals or stacks. */
const BROWSER_ISOLATED_WORLD_ID = 9001

/** Separate isolated world for caller-supplied `isolated` browser scripts so they cannot touch internal control state. */
const BROWSER_USER_SCRIPT_WORLD_ID = 9002

function executeInBrowserIsolatedWorld(webContents: WebContents, code: string): Promise<unknown> {
  if (webContents.isDestroyed()) return Promise.resolve(undefined)
  return webContents.executeJavaScriptInIsolatedWorld(BROWSER_ISOLATED_WORLD_ID, [{ code }], false)
}

async function clearPerimeterXCookies(part: Session): Promise<void> {
  try {
    const cookies = await part.cookies.get({})
    await Promise.all(
      cookies.map(async (cookie) => {
        const domain = (cookie.domain || '').replace(/^\./, '').toLowerCase()
        if (!isPerimeterXCookieName(cookie.name)) return
        if (domain !== 'bloomberg.com' && !domain.endsWith('.bloomberg.com')) return
        const scheme = cookie.secure ? 'https' : 'http'
        const cookieUrl = `${scheme}://${domain}${cookie.path || '/'}`
        try {
          await part.cookies.remove(cookieUrl, cookie.name)
        } catch {
          // Ignore individual cookie removal failures.
        }
      }),
    )
  } catch {
    // Ignore cookie store query failures.
  }
}

const THEATER_SCRIPT = (theater: boolean): string => `
(() => {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const id = '__jaspers-theater-mode';
  let style = document.getElementById(id);
  const w = window;
  if (${theater ? 'true' : 'false'}) {
    if (!style) {
      style = document.createElement('style');
      style.id = id;
      style.textContent = \`
        video {
          max-width: 100% !important;
          max-height: 100vh !important;
          object-fit: contain !important;
        }
        [class*="live-player"], [class*="video-player"], [data-component*="video"], #player-theater-container, #full-bleed-container {
          width: 100% !important;
          max-width: 100% !important;
          max-height: 100vh !important;
          min-height: 0 !important;
          background: #000 !important;
        }
      \`;
      (document.head || document.documentElement).appendChild(style);
    }
    const flexy = document.querySelector('ytd-watch-flexy');
    if (flexy && !flexy.hasAttribute('theater')) {
      const btn = document.querySelector('.ytp-size-button');
      if (btn instanceof HTMLElement) btn.click();
      else flexy.setAttribute('theater', '');
    }
    if (!w.__jaspersTheaterResize) {
      w.__jaspersTheaterResize = () => {
        if (!document.getElementById(id)) return;
        const target =
          document.querySelector('#player-theater-container, #full-bleed-container, [class*="live-player"], [class*="video-player"], [data-component*="video"]') ||
          document.querySelector('video');
        if (target instanceof HTMLElement) {
          const rect = target.getBoundingClientRect();
          if (rect.height > 0 && (rect.top < -4 || rect.top > 4)) {
            window.scrollBy({ top: rect.top, behavior: 'instant' });
          }
        }
      };
      window.addEventListener('resize', w.__jaspersTheaterResize, { passive: true });
    }
  } else {
    if (style) style.remove();
    if (w.__jaspersTheaterResize) {
      window.removeEventListener('resize', w.__jaspersTheaterResize);
      delete w.__jaspersTheaterResize;
    }
    const flexy = document.querySelector('ytd-watch-flexy');
    if (flexy && flexy.hasAttribute('theater')) {
      const btn = document.querySelector('.ytp-size-button');
      if (btn instanceof HTMLElement) btn.click();
      else flexy.removeAttribute('theater');
    }
  }
})()
`

const BACKGROUND_MEDIA_SCRIPT = (backgrounded: boolean): string => `
(() => {
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll('video, audio')) {
    if (!(el instanceof HTMLMediaElement)) continue;
    const media = el;
    if (${backgrounded ? 'true' : 'false'}) {
      if (!media.paused) {
        media.__jaspersPaused = true;
        try { media.pause(); } catch {}
      }
    } else if (media.__jaspersPaused) {
      delete media.__jaspersPaused;
      try { void media.play()?.catch(() => {}); } catch {}
    }
  }
})()
`

interface ResolvedDomTarget {
  ok: boolean
  error?: string
  x?: number
  y?: number
  role?: string
  label?: string
  editable?: boolean
  alreadyFocused?: boolean
  handledSelect?: boolean
  selectedText?: string
  nextControlSeq?: number
}

function capTargetLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > MAX_BROWSER_CONTROL_LABEL ? `${clean.slice(0, MAX_BROWSER_CONTROL_LABEL).trimEnd()}…` : clean
}

function ensureDebuggerAttached(webContents: WebContents): boolean {
  if (webContents.isDestroyed()) return false
  try {
    if (!webContents.debugger.isAttached()) {
      webContents.debugger.attach('1.3')
    }
    return webContents.debugger.isAttached()
  } catch {
    return false
  }
}

function electronModifiers(mask: number): ('alt' | 'control' | 'meta' | 'shift')[] {
  const mods: ('alt' | 'control' | 'meta' | 'shift')[] = []
  if (mask & 1) mods.push('alt')
  if (mask & 2) mods.push('control')
  if (mask & 4) mods.push('meta')
  if (mask & 8) mods.push('shift')
  return mods
}

async function dispatchSyntheticClick(
  webContents: WebContents,
  x: number,
  y: number,
  doubleClick = false,
): Promise<void> {
  if (webContents.isDestroyed()) return
  if (ensureDebuggerAttached(webContents)) {
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    })
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    if (doubleClick && !webContents.isDestroyed()) {
      await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 2,
      })
      await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 2,
      })
    }
    return
  }
  const zoom = webContents.getZoomFactor() || 1
  const dx = Math.round(x * zoom)
  const dy = Math.round(y * zoom)
  webContents.sendInputEvent({ type: 'mouseMove', x: dx, y: dy })
  webContents.sendInputEvent({ type: 'mouseDown', x: dx, y: dy, button: 'left', clickCount: 1 })
  webContents.sendInputEvent({ type: 'mouseUp', x: dx, y: dy, button: 'left', clickCount: 1 })
  if (doubleClick && !webContents.isDestroyed()) {
    webContents.sendInputEvent({ type: 'mouseDown', x: dx, y: dy, button: 'left', clickCount: 2 })
    webContents.sendInputEvent({ type: 'mouseUp', x: dx, y: dy, button: 'left', clickCount: 2 })
  }
}

async function dispatchSyntheticKey(webContents: WebContents, spec: BrowserKeySpec): Promise<void> {
  if (webContents.isDestroyed()) return
  if (ensureDebuggerAttached(webContents)) {
    await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
      modifiers: spec.modifiers,
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
    })
    if (!webContents.isDestroyed()) {
      await webContents.debugger.sendCommand('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
        nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
        modifiers: spec.modifiers,
      })
    }
    return
  }
  const modifiers = electronModifiers(spec.modifiers)
  webContents.sendInputEvent({ type: 'keyDown', keyCode: spec.accelerator, modifiers })
  if (spec.text && spec.text !== '\r') {
    webContents.sendInputEvent({ type: 'char', keyCode: spec.text, modifiers })
  }
  webContents.sendInputEvent({ type: 'keyUp', keyCode: spec.accelerator, modifiers })
}

async function dispatchSyntheticInsertText(webContents: WebContents, text: string): Promise<void> {
  if (webContents.isDestroyed() || !text) return
  if (ensureDebuggerAttached(webContents)) {
    await webContents.debugger.sendCommand('Input.insertText', { text })
    return
  }
  await webContents.insertText(text)
}

async function dispatchSyntheticWheel(
  webContents: WebContents,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  if (webContents.isDestroyed()) return
  if (ensureDebuggerAttached(webContents)) {
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    })
    await webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    })
    return
  }
  const zoom = webContents.getZoomFactor() || 1
  webContents.sendInputEvent({
    type: 'mouseWheel',
    x: Math.round(x * zoom),
    y: Math.round(y * zoom),
    deltaX: -Math.round(deltaX * zoom),
    deltaY: -Math.round(deltaY * zoom),
    canScroll: true,
  })
}

const nativeViews = new WeakMap<ManagedBrowserView, WebContentsView>()
const viewOwners = new WeakMap<WebContentsView, BrowserWindow>()
const watchedWindows = new WeakSet<BrowserWindow>()
const managedBrowserViewsByWcId = new Map<number, WebContentsView>()
const lastWebAuthnOverlayWindowByWcId = new Map<number, BrowserWindow>()
const inFlightUrlsByWebContentsId = new Map<number, string>()
let configuredSession: Session | null = null
let rawSessionUserAgent = ''
let activeManager: BrowserManager | null = null

interface WebAuthnOverlayEntry {
  view: WebContentsView
  ready: boolean
  activeWcId: number | null
  state: WebAuthnNoticeState | null
}

const webAuthnOverlays = new WeakMap<BrowserWindow, WebAuthnOverlayEntry>()
const activeWebAuthnWindows = new Set<BrowserWindow>()
let watchingWebAuthnTheme = false

const webAuthnController = createBrowserWebAuthnController({
  onChange: (wcId) => {
    const raw = managedBrowserViewsByWcId.get(wcId)
    const owner = raw ? viewOwners.get(raw) : undefined
    const previousOwner = lastWebAuthnOverlayWindowByWcId.get(wcId)
    if (previousOwner && previousOwner !== owner && !previousOwner.isDestroyed()) {
      syncWebAuthnOverlayInWindow(previousOwner)
    }
    if (owner && !owner.isDestroyed()) {
      syncWebAuthnOverlayInWindow(owner)
    } else if (!owner) {
      lastWebAuthnOverlayWindowByWcId.delete(wcId)
    }
  },
  cancelInPage: (wcId) => {
    const raw = managedBrowserViewsByWcId.get(wcId)
    if (raw && !raw.webContents.isDestroyed()) {
      raw.webContents.send(WEBAUTHN_IPC_CANCEL)
    }
  },
})

function webAuthnNoticeHtml(): string {
  const isMac = process.platform === 'darwin'
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --bg: #ffffff;
    --fg: #111111;
    --muted: #525252;
    --border: #d4d4d4;
    --btn-bg: #111111;
    --btn-fg: #ffffff;
    --btn-hover: #2b2b2b;
    --sec-bg: #f5f5f5;
    --sec-fg: #111111;
    --sec-hover: #e5e5e5;
  }
  :root[data-theme="dark"] {
    --bg: #141414;
    --fg: #f5f5f5;
    --muted: #a3a3a3;
    --border: #333333;
    --btn-bg: #f5f5f5;
    --btn-fg: #111111;
    --btn-hover: #d4d4d4;
    --sec-bg: #222222;
    --sec-fg: #f5f5f5;
    --sec-hover: #2f2f2f;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 12px;
    line-height: 1.35;
    user-select: none;
    -webkit-user-select: none;
  }
  #card {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    width: 100%;
    height: 100%;
    padding: 10px 12px;
    border: 1px solid var(--border);
    background: var(--bg);
  }
  #head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  #title {
    font-weight: 600;
    font-size: 12px;
    color: var(--fg);
    margin: 0;
  }
  #close {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
    padding: 0 2px;
  }
  #close:hover { color: var(--fg); }
  #body {
    margin: 4px 0 8px 0;
    color: var(--muted);
    font-size: 11px;
    line-height: 1.35;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
  }
  #actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  button.action {
    appearance: none;
    border: 1px solid var(--border);
    border-radius: 0;
    padding: 4px 9px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    line-height: 1.2;
  }
  #cancel {
    background: var(--btn-bg);
    color: var(--btn-fg);
    border-color: var(--btn-bg);
  }
  #cancel:hover { background: var(--btn-hover); }
  #open {
    background: var(--sec-bg);
    color: var(--sec-fg);
  }
  #open:hover { background: var(--sec-hover); }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div id="card">
    <div>
      <div id="head">
        <p id="title"></p>
        <button id="close" type="button" aria-label="Dismiss" title="Dismiss">&#215;</button>
      </div>
      <p id="body"></p>
    </div>
    <div id="actions">
      <button id="cancel" class="action" type="button">Cancel passkey</button>
      <button id="open" class="action" type="button">Open in browser</button>
    </div>
  </div>
  <script>
    const isMac = ${isMac ? 'true' : 'false'};
    const titleEl = document.getElementById('title');
    const bodyEl = document.getElementById('body');
    const cancelBtn = document.getElementById('cancel');
    const openBtn = document.getElementById('open');
    const closeBtn = document.getElementById('close');
    cancelBtn.addEventListener('click', () => console.log('__WEBAUTHN_UI__:' + JSON.stringify({ action: 'cancel' })));
    openBtn.addEventListener('click', () => console.log('__WEBAUTHN_UI__:' + JSON.stringify({ action: 'open' })));
    closeBtn.addEventListener('click', () => console.log('__WEBAUTHN_UI__:' + JSON.stringify({ action: 'dismiss' })));
    window.__updateWebAuthnNotice = (state, dark) => {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      if (!state) return;
      const rp = state.relyingPartyId || 'this site';
      const platformLabel = isMac ? 'macOS Touch ID and iCloud passkeys' : 'Platform passkeys';
      if (state.phase === 'waiting') {
        titleEl.textContent = 'Waiting for security key (' + rp + ')';
        bodyEl.textContent = platformLabel + ' aren\u2019t available in this embedded browser. Touch a USB security key, or cancel to use another sign-in method.';
        cancelBtn.classList.remove('hidden');
      } else {
        titleEl.textContent = 'Passkey not available here (' + rp + ')';
        bodyEl.textContent = platformLabel + ' aren\u2019t available in this embedded browser. Use another MFA method on the page or open it in your default browser.';
        cancelBtn.classList.add('hidden');
      }
      if (state.canOpenExternal) {
        openBtn.classList.remove('hidden');
      } else {
        openBtn.classList.add('hidden');
      }
    };
  </script>
</body>
</html>`
}

function ensureWebAuthnThemeWatcher(): void {
  if (watchingWebAuthnTheme) return
  watchingWebAuthnTheme = true
  nativeTheme.on('updated', () => {
    for (const win of activeWebAuthnWindows) {
      if (win.isDestroyed()) {
        activeWebAuthnWindows.delete(win)
        continue
      }
      const entry = webAuthnOverlays.get(win)
      if (entry && entry.state) applyWebAuthnNoticeVisuals(entry)
    }
  })
}

function applyWebAuthnNoticeVisuals(entry: WebAuthnOverlayEntry): void {
  if (!entry.ready || !entry.state || entry.view.webContents.isDestroyed()) return
  const payload = {
    phase: entry.state.phase,
    relyingPartyId: entry.state.relyingPartyId,
    canOpenExternal: isHttps(entry.state.pageUrl),
  }
  const dark = nativeTheme.shouldUseDarkColors
  void entry.view.webContents
    .executeJavaScript(
      `window.__updateWebAuthnNotice && window.__updateWebAuthnNotice(${JSON.stringify(payload)}, ${dark ? 'true' : 'false'})`,
    )
    .catch(() => undefined)
}

function getOrCreateWebAuthnOverlay(win: BrowserWindow): WebAuthnOverlayEntry {
  let entry = webAuthnOverlays.get(win)
  if (entry && !entry.view.webContents.isDestroyed()) return entry
  ensureWebAuthnThemeWatcher()
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  view.setVisible(false)
  entry = { view, ready: false, activeWcId: null, state: null }
  webAuthnOverlays.set(win, entry)
  activeWebAuthnWindows.add(win)
  view.webContents.on('did-finish-load', () => {
    if (!entry) return
    entry.ready = true
    applyWebAuthnNoticeVisuals(entry)
  })
  view.webContents.on('console-message', (event) => {
    const msg = event.message
    if (!msg.startsWith('__WEBAUTHN_UI__:')) return
    try {
      const payload = JSON.parse(msg.slice('__WEBAUTHN_UI__:'.length)) as {
        action?: 'cancel' | 'open' | 'dismiss'
      }
      if (!entry || entry.activeWcId === null) return
      const wcId = entry.activeWcId
      const state = entry.state
      if (payload.action === 'cancel') {
        webAuthnController.cancel(wcId)
      } else if (payload.action === 'dismiss') {
        webAuthnController.dismiss(wcId)
      } else if (payload.action === 'open') {
        if (state && isHttps(state.pageUrl)) {
          void shell.openExternal(state.pageUrl).catch(() => undefined)
        }
        webAuthnController.cancel(wcId)
      }
    } catch {
      // Ignore malformed notice UI message.
    }
  })
  void view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(webAuthnNoticeHtml())}`)
  win.once('closed', () => {
    activeWebAuthnWindows.delete(win)
    if (!view.webContents.isDestroyed()) view.webContents.close()
  })
  return entry
}

function syncWebAuthnOverlayInWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const orbView = orbOverlays.get(win)?.view
  const existingOverlay = webAuthnOverlays.get(win)
  let targetWcId: number | null = null
  let targetView: WebContentsView | null = null
  let targetNotice: WebAuthnNoticeState | null = null

  for (const child of win.contentView.children) {
    if (child === orbView || child === existingOverlay?.view) continue
    if (!(child instanceof WebContentsView) || !child.getVisible() || child.webContents.isDestroyed()) continue
    const wcId = child.webContents.id
    if (!managedBrowserViewsByWcId.has(wcId)) continue
    const notice = webAuthnController.getNotice(wcId)
    if (notice) {
      targetWcId = wcId
      targetView = child
      targetNotice = notice
      break
    }
  }

  if (!targetView || !targetNotice || targetWcId === null) {
    if (existingOverlay && !existingOverlay.view.webContents.isDestroyed()) {
      existingOverlay.activeWcId = null
      existingOverlay.state = null
      existingOverlay.view.setVisible(false)
      if (win.contentView.children.includes(existingOverlay.view)) {
        win.contentView.removeChildView(existingOverlay.view)
      }
    }
    return
  }

  const [width = 0, height = 0] = win.getContentSize()
  const bounds = webAuthnNoticeBounds(targetView.getBounds(), { width, height })
  if (!bounds) {
    if (existingOverlay && !existingOverlay.view.webContents.isDestroyed()) {
      existingOverlay.view.setVisible(false)
      if (win.contentView.children.includes(existingOverlay.view)) {
        win.contentView.removeChildView(existingOverlay.view)
      }
    }
    return
  }

  const entry = getOrCreateWebAuthnOverlay(win)
  entry.activeWcId = targetWcId
  entry.state = targetNotice
  lastWebAuthnOverlayWindowByWcId.set(targetWcId, win)
  const children = win.contentView.children
  if (children[children.length - 1] !== entry.view) {
    win.contentView.addChildView(entry.view)
  }
  entry.view.setBounds(bounds)
  entry.view.setVisible(true)
  applyWebAuthnNoticeVisuals(entry)
  if (orbView) syncOrbInWindow(win)
}

interface OrbOverlayState {
  visible: boolean
  x: number
  y: number
  size: number
  phase: string
  logoSrc: string
}

interface OrbOverlayEntry {
  view: WebContentsView
  state: OrbOverlayState
  ready: boolean
  dragOrigin: { x: number; y: number } | null
}

const orbOverlays = new WeakMap<BrowserWindow, OrbOverlayEntry>()

function orbHtml(): string {
  const pad = ORB_OVERLAY_PAD
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
    pointer-events: none;
  }
  #stage {
    position: relative;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  #wave, #halo {
    position: absolute;
    left: ${pad}px;
    top: ${pad}px;
    width: 84px;
    height: 84px;
    border-radius: 9999px;
    pointer-events: none;
    opacity: 0;
    transform-origin: center center;
  }
  #wave {
    background: radial-gradient(circle, rgba(255,255,255,0.55) 0%, rgba(255,255,255,0.28) 50%, rgba(255,255,255,0.08) 72%, rgba(255,255,255,0) 100%);
    filter: blur(8px);
  }
  #halo {
    background: radial-gradient(circle, rgba(255,255,255,0.85) 36%, rgba(255,255,255,0.45) 62%, rgba(255,255,255,0.14) 80%, rgba(255,255,255,0) 100%);
    box-shadow: 0 0 24px 6px rgba(255,255,255,0.45);
    filter: blur(3px);
  }
  #orb {
    position: absolute;
    left: ${pad}px;
    top: ${pad}px;
    width: 84px;
    height: 84px;
    border-radius: 9999px;
    overflow: hidden;
    cursor: pointer;
    background: #111111;
    box-sizing: border-box;
    pointer-events: auto;
    transform-origin: center center;
    box-shadow: 0 14px 24px -10px rgba(0,0,0,0.6);
  }
  #orb.active {
    box-shadow: 0 0 22px 3px rgba(255,255,255,0.32), 0 14px 24px -10px rgba(0,0,0,0.6);
  }
  #orb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    pointer-events: none;
  }
  #gloss {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    pointer-events: none;
    background: radial-gradient(circle at var(--gloss, 32% 26%), rgba(255,255,255,var(--orb-spec,0.5)), rgba(255,255,255,0.06) 42%, rgba(0,0,0,0) 70%);
    box-shadow: inset 0 -6px 10px rgba(255,255,255,var(--orb-rim-bottom,0.14)), inset 0 6px 10px rgba(255,255,255,var(--orb-rim,0.2));
  }
</style>
</head>
<body>
  <div id="stage">
    <span id="wave"></span>
    <span id="halo"></span>
    <div id="orb">
      <img id="logo" alt="" draggable="false" />
      <span id="gloss"></span>
    </div>
  </div>
  <script>
    const orb = document.getElementById('orb');
    const wave = document.getElementById('wave');
    const halo = document.getElementById('halo');
    const gloss = document.getElementById('gloss');
    let drag = null;
    let currentPhase = 'idle';
    let animFrame = 0;
    let startAt = performance.now();

    function stepVibration(now) {
      if (currentPhase !== 'recording') {
        animFrame = 0;
        return;
      }
      const t = Math.max(0, now - startAt) / 1000;
      const primary = 0.5 + 0.5 * Math.sin(t * 7.2);
      const shimmer = 0.5 + 0.5 * Math.sin(t * 13.5 + 1.1);
      const ripple = 0.5 + 0.5 * Math.cos(t * 4.6 + 0.6);
      const energy = Math.min(1, 0.34 + 0.26 * primary + 0.16 * shimmer);
      const baseScale = 1.14;
      const scaleOffset = 0.025 * primary + 0.015 * shimmer;
      const gx = 32 + Math.sin(t * 4.8) * 7 + Math.cos(t * 9.3) * 2.5;
      const gy = 26 + Math.cos(t * 3.9) * 6 + Math.sin(t * 8.1) * 2;
      const rim = Math.min(0.85, 0.34 + 0.26 * energy);
      orb.style.transform = 'scale(' + (baseScale + scaleOffset).toFixed(4) + ')';
      halo.style.transform = 'scale(' + (1.08 + 0.12 * energy + 0.05 * primary).toFixed(4) + ')';
      halo.style.opacity = Math.min(0.92, 0.42 + 0.34 * energy).toFixed(3);
      wave.style.transform = 'scale(' + (1.16 + 0.18 * ripple + 0.08 * shimmer).toFixed(4) + ')';
      wave.style.opacity = Math.min(0.78, 0.22 + 0.28 * (1 - ripple * 0.5)).toFixed(3);
      gloss.style.setProperty('--gloss', gx.toFixed(1) + '% ' + gy.toFixed(1) + '%');
      gloss.style.setProperty('--orb-spec', Math.min(0.82, 0.46 + rim * 0.4).toFixed(3));
      gloss.style.setProperty('--orb-rim', rim.toFixed(3));
      gloss.style.setProperty('--orb-rim-bottom', (rim * 0.78).toFixed(3));
      animFrame = requestAnimationFrame(stepVibration);
    }

    orb.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      drag = { sx: e.screenX, sy: e.screenY, dragging: false };
      try { orb.setPointerCapture(e.pointerId); } catch {}
      console.log('__ORB__:' + JSON.stringify({ kind: 'down' }));
    });
    orb.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.screenX - drag.sx;
      const dy = e.screenY - drag.sy;
      if (!drag.dragging && Math.hypot(dx, dy) < 10) return;
      drag.dragging = true;
      console.log('__ORB__:' + JSON.stringify({ kind: 'move', dx, dy }));
    });
    const end = (e) => {
      if (!drag) return;
      const wasDragging = drag.dragging;
      drag = null;
      try { if (orb.hasPointerCapture(e.pointerId)) orb.releasePointerCapture(e.pointerId); } catch {}
      console.log('__ORB__:' + JSON.stringify({ kind: wasDragging ? 'up' : 'click' }));
    };
    orb.addEventListener('pointerup', end);
    orb.addEventListener('pointercancel', () => {
      if (!drag) return;
      drag = null;
      console.log('__ORB__:' + JSON.stringify({ kind: 'up' }));
    });
    window.__updateOrb = (logoSrc, phase) => {
      const img = document.getElementById('logo');
      if (logoSrc && img.getAttribute('src') !== logoSrc) img.setAttribute('src', logoSrc);
      const nextPhase = typeof phase === 'string' ? phase : 'idle';
      if (currentPhase !== nextPhase) {
        currentPhase = nextPhase;
        startAt = performance.now();
      }
      const radiating = currentPhase === 'recording';
      orb.className = radiating ? 'active' : '';
      if (!radiating) {
        if (animFrame) { cancelAnimationFrame(animFrame); animFrame = 0; }
        orb.style.transform = currentPhase === 'opening' ? 'scale(0.94)' : 'scale(1)';
        halo.style.opacity = '0';
        halo.style.transform = 'scale(1)';
        wave.style.opacity = '0';
        wave.style.transform = 'scale(1)';
        gloss.style.setProperty('--gloss', '32% 26%');
        gloss.style.setProperty('--orb-spec', '0.5');
        gloss.style.setProperty('--orb-rim', '0.2');
        gloss.style.setProperty('--orb-rim-bottom', '0.14');
      } else if (!animFrame) {
        animFrame = requestAnimationFrame(stepVibration);
      }
    };
  </script>
</body>
</html>`
}

function getOrCreateOrbOverlay(win: BrowserWindow): OrbOverlayEntry {
  let entry = orbOverlays.get(win)
  if (entry && !entry.view.webContents.isDestroyed()) return entry
  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  view.setBackgroundColor('#00000000')
  view.setVisible(false)
  entry = {
    view,
    state: { visible: false, x: 400, y: 500, size: 84, phase: 'idle', logoSrc: '' },
    ready: false,
    dragOrigin: null,
  }
  orbOverlays.set(win, entry)
  view.webContents.on('did-finish-load', () => {
    if (!entry) return
    entry.ready = true
    applyOrbVisuals(entry)
  })
  view.webContents.on('console-message', (event) => {
    const msg = event.message
    if (!msg.startsWith('__ORB__:')) return
    try {
      const payload = JSON.parse(msg.slice('__ORB__:'.length)) as {
        kind: 'down' | 'move' | 'click' | 'up'
        dx?: number
        dy?: number
      }
      if (!entry || win.isDestroyed() || win.webContents.isDestroyed()) return
      if (payload.kind === 'down') {
        entry.dragOrigin = { x: entry.state.x, y: entry.state.y }
      } else if (payload.kind === 'move' && entry.dragOrigin) {
        const [winW = 1200, winH = 800] = win.getContentSize()
        const maxX = Math.max(16, winW - entry.state.size - 16)
        const maxY = Math.max(40, winH - entry.state.size - 32)
        const nextX = Math.max(16, Math.min(maxX, Math.round(entry.dragOrigin.x + (payload.dx ?? 0))))
        const nextY = Math.max(40, Math.min(maxY, Math.round(entry.dragOrigin.y + (payload.dy ?? 0))))
        entry.state.x = nextX
        entry.state.y = nextY
        entry.view.setBounds(orbOverlayBounds(nextX, nextY, entry.state.size))
        win.webContents.send('orb:pointer', { kind: 'move', x: nextX, y: nextY })
      } else if (payload.kind === 'click' || payload.kind === 'up') {
        entry.dragOrigin = null
        if (payload.kind === 'click') {
          win.webContents.send('orb:pointer', { kind: 'click' })
        }
        syncOrbInWindow(win)
      }
    } catch {
      // ignore malformed message
    }
  })
  void view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(orbHtml())}`)
  win.once('closed', () => {
    if (!view.webContents.isDestroyed()) view.webContents.close()
  })
  return entry
}

function applyOrbVisuals(entry: OrbOverlayEntry): void {
  if (!entry.ready || entry.view.webContents.isDestroyed()) return
  const logoSrc = entry.state.logoSrc.startsWith('data:') ? entry.state.logoSrc : orbLogoDataUrl
  const { phase } = entry.state
  void entry.view.webContents
    .executeJavaScript(`window.__updateOrb && window.__updateOrb(${JSON.stringify(logoSrc)}, ${JSON.stringify(phase)})`)
    .catch(() => undefined)
}

function syncOrbInWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const entry = orbOverlays.get(win)
  if (!entry || entry.view.webContents.isDestroyed()) return
  const webAuthnView = webAuthnOverlays.get(win)?.view
  const orbBounds = orbOverlayBounds(entry.state.x, entry.state.y, entry.state.size)
  const browserBounds = win.contentView.children
    .filter((c) => c !== entry.view && c !== webAuthnView && c.getVisible())
    .map((c) => c.getBounds())
  if (
    shouldShowOrbOverlay({
      visible: entry.state.visible,
      dragging: entry.dragOrigin !== null,
      orbBounds,
      browserBounds,
    })
  ) {
    const children = win.contentView.children
    if (children[children.length - 1] !== entry.view) {
      win.contentView.addChildView(entry.view)
    }
    entry.view.setBounds(orbBounds)
    entry.view.setVisible(true)
    applyOrbVisuals(entry)
  } else {
    entry.view.setVisible(false)
    if (win.contentView.children.includes(entry.view)) {
      win.contentView.removeChildView(entry.view)
    }
  }
}

function browserWebPreferences(part: Session): WebPreferences {
  const manageWebAuthn = shouldManageBrowserWebAuthn(process.platform)
  return {
    session: part,
    ...(manageWebAuthn ? { preload: path.join(__dirname, '../preload/browser.js') } : {}),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    backgroundThrottling: false,
    spellcheck: false,
  }
}

function browserSession(): Session {
  if (configuredSession) return configuredSession
  const partition = session.fromPartition(BROWSER_PARTITION)
  const fullChrome = process.versions.chrome || '136.0.0.0'
  const electronVersion = process.versions.electron || '44.10.0'
  const rawUa = googleAuthUserAgent(partition.getUserAgent(), electronVersion, app.getVersion())
  rawSessionUserAgent = rawUa
  const cleanUa = browserUserAgent(rawUa)
  if (cleanUa) partition.setUserAgent(cleanUa, 'en-US,en;q=0.9')
  void clearPerimeterXCookies(partition)
  partition.webRequest.onBeforeSendHeaders((details, callback) => {
    let pageUrl =
      details.webContentsId !== undefined ? inFlightUrlsByWebContentsId.get(details.webContentsId) : undefined
    if (!pageUrl && details.webContents && !details.webContents.isDestroyed()) {
      pageUrl = details.webContents.getURL()
    }
    const requestHeaders = browserRequestHeaders(details.requestHeaders, {
      url: details.url,
      referrer: details.referrer,
      resourceType: details.resourceType,
      pageUrl,
      baseUserAgent: rawUa,
      chromeVersion: fullChrome,
      electronVersion,
    })
    callback({ requestHeaders })
  })
  partition.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(permission))
  })
  partition.setPermissionCheckHandler((_webContents, permission) => ALLOWED_PERMISSIONS.has(permission))
  partition.on('select-webauthn-account', (_event, details, callback) => {
    let settled = false
    const finish = (credentialId: string | null): void => {
      if (settled) return
      settled = true
      callback(credentialId)
    }
    const decision = selectWebAuthnAccountDecision(details.accounts)
    if (decision.action === 'cancel') {
      finish(null)
      return
    }
    if (decision.action === 'select') {
      finish(decision.credentialId)
      return
    }
    void (async () => {
      try {
        let parentWin: BrowserWindow | undefined
        const frameUrl = details.frame?.url || ''
        for (const view of managedBrowserViewsByWcId.values()) {
          if (view.webContents.isDestroyed()) continue
          if (details.frame && view.webContents.mainFrame === details.frame.top) {
            parentWin = viewOwners.get(view)
            break
          }
          if (!parentWin && frameUrl && view.webContents.getURL() === frameUrl) {
            parentWin = viewOwners.get(view)
          }
        }
        if (!parentWin || parentWin.isDestroyed()) {
          parentWin = BrowserWindow.getFocusedWindow() ?? undefined
        }
        const buttons = [...decision.choices.map((c) => c.label), 'Cancel']
        const cancelId = buttons.length - 1
        const boxOptions = {
          type: 'question' as const,
          title: 'Choose a passkey',
          message: `Select an account for ${details.relyingPartyId || 'this site'}`,
          buttons,
          cancelId,
          defaultId: 0,
        }
        const result = parentWin
          ? await dialog.showMessageBox(parentWin, boxOptions)
          : await dialog.showMessageBox(boxOptions)
        const chosen = decision.choices[result.response]
        finish(chosen ? chosen.credentialId : null)
      } catch {
        finish(null)
      } finally {
        finish(null)
      }
    })()
  })
  partition.on('will-download', (_event, item) => {
    if (!localBrowserDownloadsDir) return
    try {
      fs.mkdirSync(localBrowserDownloadsDir, { recursive: true })
      const safeName = sanitizeDownloadFilename(item.getFilename())
      const destPath = uniqueDownloadPath(localBrowserDownloadsDir, safeName)
      item.setSavePath(destPath)
      const record: BrowserDownloadRecord = {
        id: `dl_${crypto.randomBytes(6).toString('hex')}`,
        filename: path.basename(destPath),
        path: destPath,
        mimeType: item.getMimeType() || 'application/octet-stream',
        url: item.getURL() || '',
        totalBytes: item.getTotalBytes(),
        receivedBytes: item.getReceivedBytes(),
        state: 'progressing',
        startedAt: new Date().toISOString(),
        completedAt: null,
      }
      recentBrowserDownloads.unshift(record)
      if (recentBrowserDownloads.length > LOCAL_BROWSER_DOWNLOADS_CAP) {
        recentBrowserDownloads.length = LOCAL_BROWSER_DOWNLOADS_CAP
      }
      item.on('updated', (_e, state) => {
        record.receivedBytes = item.getReceivedBytes()
        record.totalBytes = item.getTotalBytes()
        record.state = state === 'interrupted' ? 'interrupted' : 'progressing'
      })
      item.once('done', (_e, state) => {
        record.receivedBytes = item.getReceivedBytes()
        record.totalBytes = item.getTotalBytes()
        record.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
        record.completedAt = new Date().toISOString()
      })
    } catch {
      // Leave default Electron download behavior if save path setup fails.
    }
  })
  configuredSession = partition
  return partition
}

function createNativeView(
  events: BrowserViewEvents,
  adoptedWebContents?: WebContents,
  initialUrl = '',
): ManagedBrowserView {
  const part = browserSession()
  const raw = adoptedWebContents
    ? new WebContentsView({ webContents: adoptedWebContents })
    : new WebContentsView({ webPreferences: browserWebPreferences(part) })
  raw.setVisible(false)
  raw.setBounds(DEFAULT_BROWSER_BOUNDS)
  let lastBounds: BrowserBounds | null = { ...DEFAULT_BROWSER_BOUNDS }
  let lastVisible = false
  let lastBackgrounded = false
  let appliedTheater = false
  let closedByManager = false
  let stealthScriptRegistered = false
  const { webContents } = raw
  managedBrowserViewsByWcId.set(webContents.id, raw)
  const fullChrome = process.versions.chrome || '136.0.0.0'
  const systemVersion = process.platform === 'darwin' ? (process.getSystemVersion?.() ?? '') : undefined
  const arm64Translation = app.runningUnderARM64Translation === true
  const baseStealthScript = browserStealthScript({
    chromeVersion: fullChrome,
    platform: process.platform,
    arch: process.arch,
  })
  const webAuthnCapsScript = browserWebAuthnCapabilityScript(process.platform)
  const stealthScript = webAuthnCapsScript ? `${baseStealthScript}\n${webAuthnCapsScript}` : baseStealthScript
  const baseUa = rawSessionUserAgent || webContents.getUserAgent() || part.getUserAgent()
  const startUa = browserUserAgentForUrl(initialUrl, baseUa)
  if (startUa && webContents.getUserAgent() !== startUa) webContents.setUserAgent(startUa)
  if (adoptedWebContents && isBrowserUrl(initialUrl)) {
    inFlightUrlsByWebContentsId.set(webContents.id, initialUrl)
  }

  let activeInteractions = 0
  let nextControlSeq = 0
  const updateControlSeq = (candidate: unknown): void => {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > nextControlSeq) {
      nextControlSeq = Math.floor(candidate)
    }
  }
  const syncBackgroundThrottling = (): void => {
    if (webContents.isDestroyed()) return
    const throttle = activeInteractions === 0 && (!lastVisible || lastBackgrounded) && !loadTracker.isLoading()
    webContents.setBackgroundThrottling(throttle)
  }

  const loadTracker = createBrowserLoadTracker(
    {
      isLoadingMainFrame: () => !webContents.isDestroyed() && webContents.isLoadingMainFrame(),
    },
    {
      onDidStartLoading: () => {
        syncBackgroundThrottling()
        events.onDidStartLoading()
      },
      onDidStopLoading: () => {
        syncBackgroundThrottling()
        events.onDidStopLoading()
      },
    },
  )

  const applyCdpEmulation = (override: BrowserEmulationOverride): void => {
    if (webContents.isDestroyed()) return
    try {
      if (!webContents.debugger.isAttached()) {
        webContents.debugger.attach('1.3')
        stealthScriptRegistered = false
      }
      if (!stealthScriptRegistered) {
        stealthScriptRegistered = true
        void webContents.debugger
          .sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: stealthScript })
          .catch(() => {
            stealthScriptRegistered = false
          })
      }
      void webContents.debugger
        .sendCommand('Emulation.setUserAgentOverride', {
          userAgent: override.userAgent,
          acceptLanguage: override.acceptLanguage,
          platform: override.platform,
          ...(override.userAgentMetadata ? { userAgentMetadata: override.userAgentMetadata } : {}),
        })
        .catch(() => {
          uaSync.onDebuggerDetach()
        })
    } catch {
      uaSync.onDebuggerDetach()
    }
  }

  const uaSync = createBrowserUserAgentSync(
    {
      getURL: () => (webContents.isDestroyed() ? '' : webContents.getURL()),
      getUserAgent: () => (webContents.isDestroyed() ? '' : webContents.getUserAgent()),
      setUserAgent: (ua) => {
        if (!webContents.isDestroyed()) webContents.setUserAgent(ua)
      },
      setEmulationOverride: applyCdpEmulation,
    },
    baseUa,
    process.platform,
    {
      chromeVersion: fullChrome,
      arch: process.arch,
      systemVersion,
      arm64Translation,
    },
  )
  webContents.debugger.on('detach', () => {
    stealthScriptRegistered = false
    uaSync.onDebuggerDetach()
  })
  applyCdpEmulation(
    browserEmulationOverrideForUrl(initialUrl || DEFAULT_BROWSER_URL, baseUa, {
      chromeVersion: fullChrome,
      platform: process.platform,
      arch: process.arch,
      systemVersion,
      arm64Translation,
    }),
  )
  webContents.on('dom-ready', () => {
    if (webContents.isDestroyed() || webContents.debugger.isAttached()) return
    void webContents.executeJavaScript(stealthScript, false).catch(() => undefined)
  })

  webContents.on('will-attach-webview', (event) => event.preventDefault())
  webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument || !isBrowserUrl(details.url)) return
    inFlightUrlsByWebContentsId.set(webContents.id, details.url)
    uaSync.onDidStartNavigation(details.url, details.isMainFrame, details.isSameDocument)
    loadTracker.onDidStartNavigation(details.isMainFrame, details.isSameDocument)
    if (!isBrowserUrl(webContents.getURL())) events.onDidNavigate(details.url)
  })
  webContents.on('will-navigate', (event) => {
    if (!isBrowserUrl(event.url)) event.preventDefault()
  })
  webContents.on('will-redirect', (event) => {
    if (!isBrowserUrl(event.url)) {
      event.preventDefault()
      return
    }
    if (event.isMainFrame) {
      inFlightUrlsByWebContentsId.set(webContents.id, event.url)
      uaSync.onWillRedirect(event.url, event.isMainFrame)
    }
  })
  // Additional browser windows open as switchable tabs inside the same browser panel rather than new windows or tiles.
  // Adopting Chromium's child WebContents preserves window.opener and POST state for OAuth sign-in popups.
  webContents.setWindowOpenHandler(({ url }) => {
    if (!isBrowserUrl(url) && !isBlankBrowserPopupUrl(url)) {
      return { action: 'deny' }
    }
    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: browserWebPreferences(part),
      },
      createWindow: (options) => {
        const guest = (options as { webContents?: WebContents }).webContents
        if (!guest) {
          if (isBrowserUrl(url)) {
            setImmediate(() => events.onOpenWindow?.(url))
          }
          return webContents
        }
        const opened = events.onOpenWindow?.(url, (childEvents) => createNativeView(childEvents, guest, url))
        if (!opened && !guest.isDestroyed()) {
          guest.close()
        }
        return guest
      },
    }
  })

  webContents.on('did-start-loading', () => loadTracker.onDidStartLoading())
  webContents.on('did-frame-finish-load', (_event, isMainFrame) => loadTracker.onDidFinishFrameLoad(isMainFrame))
  webContents.on('did-stop-loading', () => loadTracker.onDidStopLoading())
  webContents.on('did-navigate', (_event, url) => {
    inFlightUrlsByWebContentsId.delete(webContents.id)
    webAuthnController.clear(webContents.id)
    uaSync.onDidNavigate(url)
    events.onDidNavigate(url)
  })
  webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) events.onDidNavigate(url)
  })
  webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame) {
      inFlightUrlsByWebContentsId.delete(webContents.id)
      webAuthnController.clear(webContents.id)
      uaSync.onDidFailLoad(isMainFrame)
      loadTracker.onDidFailLoad(isMainFrame)
    }
    events.onDidFailLoad(errorCode, errorDescription, isMainFrame)
  })
  webContents.on('page-title-updated', (_event, title) => events.onPageTitleUpdated(title))
  webContents.on('focus', () => events.onFocus())
  webContents.once('destroyed', () => {
    inFlightUrlsByWebContentsId.delete(webContents.id)
    webAuthnController.clear(webContents.id)
    managedBrowserViewsByWcId.delete(webContents.id)
    lastWebAuthnOverlayWindowByWcId.delete(webContents.id)
    if (!closedByManager) events.onClose?.()
  })
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const dir = zoomKey({
      key: input.key,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
    })
    if (!dir) return
    event.preventDefault()
    events.onZoom?.(dir)
  })

  const managed: ManagedBrowserView = {
    loadURL: (url) => {
      if (webContents.isDestroyed()) return Promise.resolve()
      if (isBrowserUrl(url)) {
        inFlightUrlsByWebContentsId.set(webContents.id, url)
        uaSync.onDidStartNavigation(url, true, false)
      }
      return webContents.loadURL(url)
    },
    reload: () => {
      if (!webContents.isDestroyed()) webContents.reload()
    },
    canGoBack: () => !webContents.isDestroyed() && webContents.navigationHistory.canGoBack(),
    canGoForward: () => !webContents.isDestroyed() && webContents.navigationHistory.canGoForward(),
    goBack: () => {
      if (!webContents.isDestroyed() && webContents.navigationHistory.canGoBack()) {
        webContents.navigationHistory.goBack()
      }
    },
    goForward: () => {
      if (!webContents.isDestroyed() && webContents.navigationHistory.canGoForward()) {
        webContents.navigationHistory.goForward()
      }
    },
    getURL: () => (webContents.isDestroyed() ? '' : webContents.getURL()),
    getTitle: () => (webContents.isDestroyed() ? '' : webContents.getTitle()),
    isLoading: () => loadTracker.isLoading(),
    setBounds: (bounds) => {
      if (webContents.isDestroyed()) return
      if (
        lastBounds &&
        lastBounds.x === bounds.x &&
        lastBounds.y === bounds.y &&
        lastBounds.width === bounds.width &&
        lastBounds.height === bounds.height
      ) {
        return
      }
      lastBounds = { ...bounds }
      raw.setBounds(bounds)
      const owner = viewOwners.get(raw)
      if (owner && !owner.isDestroyed()) {
        syncWebAuthnOverlayInWindow(owner)
        syncOrbInWindow(owner)
      }
    },
    setVisible: (visible) => {
      if (webContents.isDestroyed()) return
      if (lastVisible === visible) return
      lastVisible = visible
      if (!visible) lastBounds = null
      raw.setVisible(visible)
      syncBackgroundThrottling()
      const owner = viewOwners.get(raw)
      if (owner && !owner.isDestroyed()) {
        syncWebAuthnOverlayInWindow(owner)
        syncOrbInWindow(owner)
      }
    },
    setBackgrounded: (backgrounded) => {
      if (webContents.isDestroyed() || lastBackgrounded === backgrounded) return
      lastBackgrounded = backgrounded
      syncBackgroundThrottling()
      webContents.setAudioMuted(backgrounded)
      if (isBrowserUrl(webContents.getURL())) {
        void executeInBrowserIsolatedWorld(webContents, BACKGROUND_MEDIA_SCRIPT(backgrounded)).catch(() => undefined)
      }
    },
    setTheaterMode: (theater, url) => {
      if (webContents.isDestroyed()) return
      if (!theater && !appliedTheater) return
      appliedTheater = theater
      if (/youtube\.com|youtu\.be/i.test(url)) {
        void part.cookies
          .set({
            url: 'https://www.youtube.com',
            domain: '.youtube.com',
            name: 'wide',
            value: theater ? '1' : '0',
            path: '/',
          })
          .catch(() => undefined)
      }
      void executeInBrowserIsolatedWorld(webContents, THEATER_SCRIPT(theater)).catch(() => undefined)
    },
    setZoomFactor: (zoom) => {
      if (webContents.isDestroyed() || Math.abs(webContents.getZoomFactor() - zoom) < 0.001) return
      webContents.setZoomFactor(zoom)
    },
    clearBotCookies: () => clearPerimeterXCookies(part),
    readPageText: async () => {
      if (webContents.isDestroyed()) return null
      try {
        const raw: unknown = await executeInBrowserIsolatedWorld(
          webContents,
          browserReadPageScript(MAX_BROWSER_CONTROLS, nextControlSeq),
        )
        const pageUrl = webContents.isDestroyed() ? '' : webContents.getURL()
        if (typeof raw === 'string') {
          return formatBrowserPageText(raw, [], pageUrl, PANEL_TEXT_MAX)
        }
        if (typeof raw === 'object' && raw !== null) {
          const record = raw as { text?: unknown; links?: unknown; controls?: unknown; nextControlSeq?: unknown }
          updateControlSeq(record.nextControlSeq)
          const links = Array.isArray(record.links) ? (record.links as BrowserPageLink[]) : []
          const controls = Array.isArray(record.controls) ? (record.controls as BrowserPageControl[]) : []
          return formatBrowserPageText(record.text, links, pageUrl, PANEL_TEXT_MAX, controls)
        }
        return null
      } catch {
        return null
      }
    },
    interact: async (interaction, signal): Promise<BrowserInteractionOutcome> => {
      if (webContents.isDestroyed()) {
        throw new Error('Browser view was closed.')
      }
      if (signal?.aborted) {
        throw new Error('Browser action was stopped.')
      }
      activeInteractions++
      syncBackgroundThrottling()
      try {
        switch (interaction.action) {
          case 'click': {
            const raw = (await executeInBrowserIsolatedWorld(
              webContents,
              browserResolveTargetScript({ mode: 'click', target: interaction, minNextSeq: nextControlSeq }),
            )) as ResolvedDomTarget | undefined
            updateControlSeq(raw?.nextControlSeq)
            if (!raw?.ok || typeof raw.x !== 'number' || typeof raw.y !== 'number') {
              throw new Error(raw?.error || 'Could not find target control to click.')
            }
            if (signal?.aborted) throw new Error('Browser action was stopped.')
            await dispatchSyntheticClick(webContents, raw.x, raw.y, interaction.doubleClick === true)
            const verb = interaction.doubleClick ? 'Double-clicked' : 'Clicked'
            const label = capTargetLabel(raw.label)
            const byCoords = typeof interaction.x === 'number' && typeof interaction.y === 'number'
            const desc = label
              ? `${raw.role || 'element'} ${JSON.stringify(label)}`
              : byCoords || !raw.role || raw.role === 'page' || raw.role === 'point'
                ? `(${raw.x}, ${raw.y})`
                : `${raw.role} at (${raw.x}, ${raw.y})`
            return {
              detail: `${verb} ${desc}.`,
              x: raw.x,
              y: raw.y,
              role: raw.role,
              ...(label ? { label } : {}),
            }
          }
          case 'type': {
            const raw = (await executeInBrowserIsolatedWorld(
              webContents,
              browserResolveTargetScript({
                mode: 'type',
                target: interaction,
                selectValue: interaction.value,
                minNextSeq: nextControlSeq,
              }),
            )) as ResolvedDomTarget | undefined
            updateControlSeq(raw?.nextControlSeq)
            if (!raw?.ok) {
              throw new Error(raw?.error || 'Could not find target field to type into.')
            }
            if (signal?.aborted) throw new Error('Browser action was stopped.')
            const label = capTargetLabel(raw.label)
            if (raw.handledSelect) {
              const selectedLabel = capTargetLabel(raw.selectedText) || capTargetLabel(interaction.value)
              const selected = JSON.stringify(selectedLabel)
              return {
                detail: `Selected ${selected} in ${label ? JSON.stringify(label) : 'dropdown'}.`,
                role: raw.role,
                ...(label ? { label } : {}),
              }
            }
            if (!raw.alreadyFocused && typeof raw.x === 'number' && typeof raw.y === 'number') {
              await dispatchSyntheticClick(webContents, raw.x, raw.y, false)
            }
            if (interaction.clear && !webContents.isDestroyed()) {
              const selected = (await executeInBrowserIsolatedWorld(webContents, browserSelectAllActiveScript())) as
                { hasContent?: boolean } | undefined
              if (selected?.hasContent) {
                const backspace = resolveBrowserKeySpec('Backspace')!
                await dispatchSyntheticKey(webContents, backspace)
              }
            }
            if (interaction.value.length > 0 && !webContents.isDestroyed()) {
              await dispatchSyntheticInsertText(webContents, interaction.value)
            }
            if (interaction.submit && !webContents.isDestroyed()) {
              const enter = resolveBrowserKeySpec('Enter')!
              await dispatchSyntheticKey(webContents, enter)
            }
            const fieldDesc = label ? `${raw.role || 'field'} ${JSON.stringify(label)}` : 'focused field'
            const submitNote = interaction.submit ? ' and pressed Enter' : ''
            return {
              detail: `Typed into ${fieldDesc}${submitNote}.`,
              x: raw.x,
              y: raw.y,
              role: raw.role,
              ...(label ? { label } : {}),
            }
          }
          case 'press': {
            const spec = resolveBrowserKeySpec(interaction.key)
            if (!spec) {
              throw new Error(`Unsupported key ${JSON.stringify(interaction.key)}.`)
            }
            await dispatchSyntheticKey(webContents, spec)
            return { detail: `Pressed ${interaction.key}.` }
          }
          case 'scroll': {
            const raw = (await executeInBrowserIsolatedWorld(
              webContents,
              browserResolveTargetScript({ mode: 'scroll', target: interaction, minNextSeq: nextControlSeq }),
            )) as ResolvedDomTarget | undefined
            updateControlSeq(raw?.nextControlSeq)
            if (!raw?.ok || typeof raw.x !== 'number' || typeof raw.y !== 'number') {
              throw new Error(raw?.error || 'Could not resolve scroll target.')
            }
            const label = capTargetLabel(raw.label)
            if (interaction.direction === 'top' || interaction.direction === 'bottom') {
              await executeInBrowserIsolatedWorld(
                webContents,
                browserEdgeScrollScript(interaction.direction, { x: raw.x, y: raw.y }),
              )
              return {
                detail: `Scrolled to ${interaction.direction}.`,
                x: raw.x,
                y: raw.y,
              }
            }
            const deltaX =
              interaction.direction === 'right'
                ? interaction.pixels
                : interaction.direction === 'left'
                  ? -interaction.pixels
                  : 0
            const deltaY =
              interaction.direction === 'down'
                ? interaction.pixels
                : interaction.direction === 'up'
                  ? -interaction.pixels
                  : 0
            await dispatchSyntheticWheel(webContents, raw.x, raw.y, deltaX, deltaY)
            return {
              detail: `Scrolled ${interaction.direction} by ${interaction.pixels}px.`,
              x: raw.x,
              y: raw.y,
              role: raw.role,
              ...(label ? { label } : {}),
            }
          }
          default:
            throw new Error(`Unsupported native browser interaction: ${interaction.action}`)
        }
      } finally {
        activeInteractions = Math.max(0, activeInteractions - 1)
        syncBackgroundThrottling()
      }
    },
    destroy: () => {
      closedByManager = true
      if (!webContents.isDestroyed()) {
        raw.setVisible(false)
        try {
          if (webContents.debugger.isAttached()) webContents.debugger.detach()
        } catch {
          // Ignore debugger detach errors on closing WebContents.
        }
        webContents.close()
      }
    },
  }

  nativeViews.set(managed, raw)
  return managed
}

function wrapWindow(number: number, win: BrowserWindow): ManagedWindow {
  if (!watchedWindows.has(win)) {
    watchedWindows.add(win)
    win.on('resize', () => manager().sweep())
    win.once('closed', () => manager().windowClosed(number))
  }
  return {
    number,
    viewport: () => {
      if (win.isDestroyed()) return null
      const [width = 0, height = 0] = win.getContentSize()
      return { width, height }
    },
    attach: (view) => {
      const raw = nativeViews.get(view)
      if (!raw || win.isDestroyed() || raw.webContents.isDestroyed()) return
      viewOwners.set(raw, win)
      if (!win.contentView.children.includes(raw)) win.contentView.addChildView(raw)
      syncWebAuthnOverlayInWindow(win)
      syncOrbInWindow(win)
    },
    detach: (view) => {
      const raw = nativeViews.get(view)
      if (!raw || win.isDestroyed() || raw.webContents.isDestroyed()) return
      if (viewOwners.get(raw) === win) viewOwners.delete(raw)
      if (win.contentView.children.includes(raw)) win.contentView.removeChildView(raw)
      syncWebAuthnOverlayInWindow(win)
      syncOrbInWindow(win)
    },
    sendState: (snapshot) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('browser:state', snapshot)
    },
  }
}

function manager(): BrowserManager {
  activeManager ??= createBrowserManager({
    getState,
    getWindow: (n) => {
      const win = windowOf(n)
      return win ? wrapWindow(n, win) : null
    },
    createView: createNativeView,
    setPanelUrl: (workspaceId, panelId, url) => {
      setPanelStateChecked(workspaceId, panelId, ['url'], url)
    },
    setPanelState: (workspaceId, panelId, nextState, options) => {
      try {
        replacePanelStateChecked(workspaceId, panelId, { ...nextState }, options)
      } catch {
        // Panel was removed concurrently.
      }
    },
    focusElement: (workspaceId, elementId) => {
      focus(workspaceId, elementId)
    },
    zoomElement: (workspaceId, elementId, direction) => {
      try {
        const { grid } = findElement(workspaceId, elementId)
        changeZoom(workspaceId, elementId, stepZoom(tileZoom(grid, elementId), direction))
      } catch {
        // Element was removed concurrently.
      }
    },
    publishPanel: (workspaceId, panelId, snapshot) => {
      try {
        const panel = panelOf(findElement(workspaceId, panelId).grid, panelId)
        const nextOutput = {
          url: snapshot.url,
          title: snapshot.title,
          loading: snapshot.loading,
          canGoBack: snapshot.canGoBack,
          canGoForward: snapshot.canGoForward,
          theater: snapshot.theater ?? false,
          tabCount: snapshot.tabCount ?? 1,
          error: snapshot.error,
        }
        if (JSON.stringify(panel.output) !== JSON.stringify(nextOutput)) {
          publishChecked(workspaceId, panelId, nextOutput)
        }
        if (panel.text !== snapshot.text) {
          publishTextChecked(workspaceId, panelId, snapshot.text)
        }
      } catch {
        // Panel was removed concurrently.
      }
    },
  })
  return activeManager
}

/** Keeps native browser views in sync with workspace switches, panel state updates, and removed tiles. */
export function startBrowsers(): void {
  manager().sweep(getState())
  subscribe((next, prev) => {
    if (
      next.grids !== prev.grids ||
      next.currentWorkspaceId !== prev.currentWorkspaceId ||
      next.workspaces !== prev.workspaces
    ) {
      manager().sweep(next)
    }
  })
}

export function registerBrowserIpc(): void {
  ipcMain.handle(
    'browser:sync',
    async (event, workspaceId: unknown, panelId: unknown, bounds: unknown, visible: unknown) => {
      const winNum = windowNumberOf(event.sender)
      const snap = await manager().sync(winNum, workspaceId, panelId, bounds, visible)
      const win = winNum !== null ? windowOf(winNum) : null
      if (win && !win.isDestroyed()) syncOrbInWindow(win)
      return snap
    },
  )
  ipcMain.handle('browser:navigate', (event, workspaceId: unknown, panelId: unknown, action: unknown, url: unknown) =>
    manager().navigate(windowNumberOf(event.sender), workspaceId, panelId, action, url),
  )
  ipcMain.handle('browser:detach', (event, workspaceId: unknown, panelId: unknown) => {
    manager().detach(windowNumberOf(event.sender), workspaceId, panelId)
  })
  ipcMain.on('orb:sync', (event, raw: unknown) => {
    const winNum = windowNumberOf(event.sender)
    if (winNum === null) return
    const win = windowOf(winNum)
    if (!win || win.isDestroyed()) return
    const payload = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<OrbOverlayState>
    if (!payload.visible && !orbOverlays.has(win)) return
    const entry = getOrCreateOrbOverlay(win)
    entry.state = {
      visible: Boolean(payload.visible),
      x: typeof payload.x === 'number' ? payload.x : entry.state.x,
      y: typeof payload.y === 'number' ? payload.y : entry.state.y,
      size: typeof payload.size === 'number' ? payload.size : 84,
      phase: typeof payload.phase === 'string' ? payload.phase : 'idle',
      logoSrc: typeof payload.logoSrc === 'string' ? payload.logoSrc : entry.state.logoSrc,
    }
    syncOrbInWindow(win)
  })
  ipcMain.on(WEBAUTHN_IPC_EVENT, (event, raw: unknown) => {
    const sender = event.sender
    if (sender.isDestroyed()) return
    if (!managedBrowserViewsByWcId.has(sender.id)) return
    if (event.senderFrame !== sender.mainFrame) return
    const parsed = parseWebAuthnClientEvent(raw)
    if (!parsed) return
    webAuthnController.onClientEvent(sender.id, parsed, sender.getURL())
  })
}

export function closeAllBrowsers(): void {
  webAuthnController.clearAll()
  closeLocalBrowserWindow()
  activeManager?.closeAll()
}

export async function syncBrowserPanelText(
  workspaceId: string,
  panelId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!activeManager) return null
  return activeManager.syncPanelText(workspaceId, panelId, signal)
}

export async function interactBrowserPanel(
  workspaceId: string,
  panelId: string,
  interaction: BrowserInteraction,
  signal?: AbortSignal,
): Promise<BrowserInteractionResult> {
  return manager().interact(workspaceId, panelId, interaction, signal)
}

// Local browser API backing: shares `persist:browser` and `createNativeView` so local tools can drive
// either an existing `core/browser` panel or a dedicated window without disrupting the user's grid.

let localBrowserDownloadsDir: string | null = null
const recentBrowserDownloads: BrowserDownloadRecord[] = []

interface LocalBrowserTab {
  id: string
  view: ManagedBrowserView
}

interface LocalBrowserController {
  win: BrowserWindow
  tabs: LocalBrowserTab[]
  activeTabId: string
  nextTabSeq: number
}

let localBrowser: LocalBrowserController | null = null

function uniqueDownloadPath(dir: string, filename: string): string {
  const ext = path.extname(filename)
  const stem = ext ? filename.slice(0, -ext.length) : filename
  let candidate = path.join(dir, filename)
  let suffix = 1
  while (fs.existsSync(candidate) && suffix < 1000) {
    candidate = path.join(dir, `${stem}-${suffix}${ext}`)
    suffix++
  }
  return candidate
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withDeadline<T>(promise: Promise<T>, deadlineMs: number, signal: AbortSignal, label: string): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(new Error(`${label} was stopped.`))
  }
  const remaining = deadlineMs - Date.now()
  if (remaining <= 0) {
    void promise.catch(() => undefined)
    return Promise.reject(new Error(`${label} timed out.`))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`${label} timed out.`)))
    }, remaining)
    const onAbort = (): void => {
      finish(() => reject(new Error(`${label} was stopped.`)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    )
  })
}

const NOISE_COOKIE_RE = /^(?:_ga|_gid|_gat|_fbp|_fbc|__cf_bm|cf_clearance|_px|_dd_s|OptanonConsent|amplitude_|mp_)/i

async function cookieSnapshotForUrl(url: string, salt = ''): Promise<{ names: string[]; fingerprint: string }> {
  if (!url || !isBrowserUrl(url)) return { names: [], fingerprint: '' }
  try {
    const cookies = await browserSession().cookies.get({ url })
    const names = Array.from(new Set(cookies.map((c) => c.name))).sort()
    const summary = cookies
      .filter((c) => !NOISE_COOKIE_RE.test(c.name))
      .map((c) => `${c.name}=${c.value ?? ''}`)
      .sort()
      .join('\n')
    const fingerprint = summary
      ? crypto.createHash('sha256').update(`${salt}\0${summary}`).digest('hex').slice(0, 16)
      : ''
    return { names, fingerprint }
  } catch {
    return { names: [], fingerprint: '' }
  }
}

function showAndFocusLocalBrowser(ctrl: LocalBrowserController, focusWindow: boolean): void {
  if (ctrl.win.isDestroyed()) return
  ctrl.win.show()
  if (focusWindow) {
    ctrl.win.focus()
    if (process.platform === 'darwin') {
      try {
        app.focus({ steal: true })
      } catch {
        // Ignore focus errors in headless/sandbox environments.
      }
    }
  }
}

async function waitForViewSettle(view: ManagedBrowserView, waitMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + Math.max(0, waitMs)
  if (view.isLoading()) {
    while (view.isLoading() && Date.now() < deadline && !signal?.aborted) {
      await waitAbortable(100, signal)
    }
  }
  const remaining = Math.min(350, Math.max(0, deadline - Date.now()))
  if (remaining > 0) await waitAbortable(remaining, signal)
}

export function setLocalBrowserDownloadsDir(dir: string | null): void {
  localBrowserDownloadsDir = dir
  if (dir) {
    // Ensure the persist:browser session has its will-download listener attached before first use.
    browserSession()
  }
}

export function listBrowserDownloads(limit = 20): BrowserDownloadRecord[] {
  const cap = Math.max(1, Math.min(LOCAL_BROWSER_DOWNLOADS_CAP, Math.round(limit)))
  return recentBrowserDownloads.slice(0, cap).map((r) => ({ ...r }))
}

export function listLocalBrowserPanels(): LocalBrowserPanelInfo[] {
  const state = getState()
  const out: LocalBrowserPanelInfo[] = []
  for (const workspace of state.workspaces) {
    const grids = getGrids(workspace.id)
    for (const grid of Object.values(grids)) {
      for (const el of grid.elements) {
        let panel: ReturnType<typeof panelOf>
        try {
          panel = panelOf(grid, el.panelId)
        } catch {
          continue
        }
        if (panel.content.kind !== 'view' || panel.content.view !== BROWSER_VIEW) continue
        if (replicaAt(workspace.id, el.id)) continue
        const output = (typeof panel.output === 'object' && panel.output !== null ? panel.output : {}) as Record<
          string,
          unknown
        >
        const stateObj = (typeof panel.state === 'object' && panel.state !== null ? panel.state : {}) as Record<
          string,
          unknown
        >
        out.push({
          workspaceId: workspace.id,
          panelId: panel.id,
          elementId: el.id,
          url:
            typeof output['url'] === 'string'
              ? output['url']
              : typeof stateObj['url'] === 'string'
                ? stateObj['url']
                : '',
          title: typeof output['title'] === 'string' ? output['title'] : '',
          loading: output['loading'] === true,
          active: workspace.id === state.currentWorkspaceId,
        })
      }
    }
  }
  return out
}

function layoutLocalBrowser(ctrl: LocalBrowserController): void {
  if (ctrl.win.isDestroyed()) return
  const [width = 1280, height = 860] = ctrl.win.getContentSize()
  const bounds: BrowserBounds = { x: 0, y: 0, width: Math.max(100, width), height: Math.max(100, height) }
  for (const tab of ctrl.tabs) {
    const raw = nativeViews.get(tab.view)
    if (!raw || raw.webContents.isDestroyed()) continue
    const isActive = tab.id === ctrl.activeTabId
    if (isActive) {
      viewOwners.set(raw, ctrl.win)
      if (!ctrl.win.contentView.children.includes(raw)) ctrl.win.contentView.addChildView(raw)
      tab.view.setBounds(bounds)
      tab.view.setVisible(true)
      tab.view.setBackgrounded?.(false)
    } else {
      if (viewOwners.get(raw) === ctrl.win) viewOwners.delete(raw)
      tab.view.setVisible(false)
      tab.view.setBackgrounded?.(true)
      if (ctrl.win.contentView.children.includes(raw)) ctrl.win.contentView.removeChildView(raw)
    }
  }
  syncWebAuthnOverlayInWindow(ctrl.win)
}

function createLocalBrowserTab(
  ctrl: LocalBrowserController,
  initialUrl = DEFAULT_BROWSER_URL,
  factory?: (events: BrowserViewEvents) => ManagedBrowserView,
): LocalBrowserTab {
  const id = `t${ctrl.nextTabSeq++}`
  const tabEvents: BrowserViewEvents = {
    onDidStartLoading: () => undefined,
    onDidStopLoading: () => undefined,
    onDidNavigate: () => undefined,
    onDidFailLoad: () => undefined,
    onPageTitleUpdated: (title) => {
      if (ctrl.activeTabId === id && !ctrl.win.isDestroyed() && title) {
        ctrl.win.setTitle(`Jaspers Browser — ${title}`)
      }
    },
    onFocus: () => undefined,
    onOpenWindow: (url, createAdopted) => {
      const next = createLocalBrowserTab(ctrl, url || DEFAULT_BROWSER_URL, createAdopted)
      ctrl.tabs.push(next)
      ctrl.activeTabId = next.id
      layoutLocalBrowser(ctrl)
      if (!createAdopted && isBrowserUrl(url)) {
        void next.view.loadURL(url).catch(() => undefined)
      }
      return next.view
    },
    onClose: () => {
      const idx = ctrl.tabs.findIndex((t) => t.id === id)
      if (idx === -1) return
      ctrl.tabs.splice(idx, 1)
      if (ctrl.tabs.length === 0) {
        const replacement = createLocalBrowserTab(ctrl, DEFAULT_BROWSER_URL)
        ctrl.tabs.push(replacement)
        ctrl.activeTabId = replacement.id
      } else if (ctrl.activeTabId === id) {
        ctrl.activeTabId = ctrl.tabs[Math.max(0, idx - 1)]!.id
      }
      layoutLocalBrowser(ctrl)
    },
  }
  const view = factory ? factory(tabEvents) : createNativeView(tabEvents, undefined, initialUrl)
  const raw = nativeViews.get(view)
  if (raw && !raw.webContents.isDestroyed()) {
    // Prevent dirty-form beforeunload prompts on the hidden automation window from blocking scripted navigation.
    raw.webContents.on('will-prevent-unload', (event) => {
      event.preventDefault()
    })
  }
  return { id, view }
}

function ensureLocalBrowser(): LocalBrowserController {
  if (localBrowser && !localBrowser.win.isDestroyed()) {
    return localBrowser
  }
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    title: 'Jaspers Browser',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  const ctrl: LocalBrowserController = {
    win,
    tabs: [],
    activeTabId: '',
    nextTabSeq: 1,
  }
  const firstTab = createLocalBrowserTab(ctrl, DEFAULT_BROWSER_URL)
  ctrl.tabs.push(firstTab)
  ctrl.activeTabId = firstTab.id
  win.on('resize', () => layoutLocalBrowser(ctrl))
  win.once('closed', () => {
    for (const tab of ctrl.tabs) {
      try {
        tab.view.destroy()
      } catch {
        // Ignore teardown errors on close.
      }
    }
    ctrl.tabs = []
    if (localBrowser === ctrl) localBrowser = null
  })
  layoutLocalBrowser(ctrl)
  localBrowser = ctrl
  return ctrl
}

export function closeLocalBrowserWindow(): void {
  const ctrl = localBrowser
  localBrowser = null
  if (!ctrl) return
  for (const tab of ctrl.tabs) {
    try {
      tab.view.destroy()
    } catch {
      // Ignore teardown errors.
    }
  }
  ctrl.tabs = []
  if (!ctrl.win.isDestroyed()) ctrl.win.destroy()
}

export function getLocalBrowserWindowStatus(): { windowOpen: boolean; windowVisible: boolean } {
  const open = Boolean(localBrowser && !localBrowser.win.isDestroyed())
  const visible = Boolean(open && localBrowser!.win.isVisible())
  return { windowOpen: open, windowVisible: visible }
}

function activeLocalTab(ctrl: LocalBrowserController): LocalBrowserTab {
  return ctrl.tabs.find((t) => t.id === ctrl.activeTabId) ?? ctrl.tabs[0]!
}

function formatLocalTabs(
  ctrl: LocalBrowserController,
): Array<{ id: string; url: string; title: string; active: boolean }> {
  return ctrl.tabs.map((t) => ({
    id: t.id,
    url: t.view.getURL(),
    title: t.view.getTitle(),
    active: t.id === ctrl.activeTabId,
  }))
}

async function snapshotLocalWindow(
  ctrl: LocalBrowserController,
  action: string,
  detail: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<LocalBrowserActionResponse> {
  const tab = activeLocalTab(ctrl)
  const readTimeoutMs = Math.max(500, options?.timeoutMs ?? 5_000)
  let rawText = ''
  if (options?.signal) {
    try {
      rawText =
        (await withDeadline(tab.view.readPageText(), Date.now() + readTimeoutMs, options.signal, 'Read page text')) ||
        ''
    } catch (err) {
      if (options.signal.aborted) throw err
      rawText = ''
    }
  } else {
    rawText = (await tab.view.readPageText()) || ''
  }
  const rawView = nativeViews.get(tab.view)
  const webAuthnStatus =
    rawView && !rawView.webContents.isDestroyed() ? webAuthnController.getStatus(rawView.webContents.id) : null
  const { textPreview, controls } = extractBrowserTextSummary(rawText)
  return {
    ok: true,
    target: 'local_window',
    action,
    detail,
    url: tab.view.getURL(),
    title: tab.view.getTitle(),
    loading: tab.view.isLoading(),
    visible: !ctrl.win.isDestroyed() && ctrl.win.isVisible(),
    controls,
    textPreview,
    text: rawText,
    tabs: formatLocalTabs(ctrl),
    downloads: listBrowserDownloads(10),
    ...(webAuthnStatus
      ? {
          webAuthn: {
            phase: webAuthnStatus.phase,
            relyingPartyId: webAuthnStatus.relyingPartyId,
            kind: webAuthnStatus.kind,
          },
        }
      : {}),
  }
}

function resolveGridPanelTarget(panelId: string, workspaceId?: string): { workspaceId: string; panelId: string } {
  const panels = listLocalBrowserPanels()
  const match = panels.find(
    (p) => (!workspaceId || p.workspaceId === workspaceId) && (p.panelId === panelId || p.elementId === panelId),
  )
  if (!match) {
    throw new Error(`No browser panel found matching ${JSON.stringify(panelId)}.`)
  }
  return { workspaceId: match.workspaceId, panelId: match.panelId }
}

function navTargetForLocalTab(tab: LocalBrowserTab): LocalBrowserNavTarget {
  const raw = nativeViews.get(tab.view)
  const wc = raw?.webContents
  return {
    loadURL: (url) => tab.view.loadURL(url),
    stop: () => {
      if (wc && !wc.isDestroyed()) wc.stop()
    },
    getURL: () => tab.view.getURL(),
    isLoadingMainFrame: () => (wc && !wc.isDestroyed() ? wc.isLoadingMainFrame() : tab.view.isLoading()),
    isDestroyed: () => Boolean(!wc || wc.isDestroyed()),
    subscribe: (handlers: LocalBrowserNavHandlers) => {
      if (!wc || wc.isDestroyed()) return () => undefined
      const onDidStartNavigation = (details: { url: string; isMainFrame: boolean; isSameDocument: boolean }): void => {
        handlers.onDidStartNavigation(details.url, details.isMainFrame, details.isSameDocument)
      }
      const onDomReady = (): void => handlers.onDomReady()
      const onDidFinishLoad = (): void => handlers.onDidFinishLoad()
      const onDidStopLoading = (): void => handlers.onDidStopLoading()
      const onDidFailLoad = (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        validatedUrl: string,
        isMainFrame: boolean,
      ): void => {
        handlers.onDidFailLoad(errorCode, errorDescription, validatedUrl, isMainFrame)
      }
      const onDestroyed = (): void => handlers.onDestroyed()
      wc.on('did-start-navigation', onDidStartNavigation)
      wc.on('dom-ready', onDomReady)
      wc.on('did-finish-load', onDidFinishLoad)
      wc.on('did-stop-loading', onDidStopLoading)
      wc.on('did-fail-load', onDidFailLoad)
      wc.once('destroyed', onDestroyed)
      return () => {
        if (wc.isDestroyed()) return
        wc.off('did-start-navigation', onDidStartNavigation)
        wc.off('dom-ready', onDomReady)
        wc.off('did-finish-load', onDidFinishLoad)
        wc.off('did-stop-loading', onDidStopLoading)
        wc.off('did-fail-load', onDidFailLoad)
        wc.off('destroyed', onDestroyed)
      }
    },
  }
}

async function executeLocalBrowserScript(
  req: Extract<LocalBrowserActionRequest, { kind: 'script' }>,
  signal: AbortSignal,
): Promise<LocalBrowserActionResponse> {
  if (req.panelId) {
    throw new Error('Script execution is only supported on the dedicated local browser window (omit panelId).')
  }
  const ctrl = ensureLocalBrowser()
  layoutLocalBrowser(ctrl)

  if (req.show) {
    showAndFocusLocalBrowser(ctrl, true)
  } else if (ctrl.win.isVisible()) {
    ctrl.win.hide()
  }

  const deadline = Date.now() + req.timeoutMs
  const remainingMs = (): number => Math.max(0, deadline - Date.now())

  if (req.url) {
    const tab = activeLocalTab(ctrl)
    await navigateLocalBrowserView(navTargetForLocalTab(tab), req.url, {
      deadlineMs: deadline,
      signal,
      label: 'Script navigation',
    })
    await waitForViewSettle(tab.view, Math.min(1_500, remainingMs()), signal)
  }

  const steps = [...req.steps, ...(req.code ? [{ op: 'eval' as const, code: req.code, world: req.world }] : [])]
  const vars: Record<string, unknown> = {}
  let lastResult: unknown = undefined
  let lastTruncated = false
  let completedSteps = 0

  for (const step of steps) {
    if (signal.aborted) throw new Error('Browser script was stopped.')
    if (Date.now() >= deadline) throw new Error('Browser script timed out.')
    if (ctrl.win.isDestroyed()) throw new Error('Browser window was closed during script execution.')
    const tab = activeLocalTab(ctrl)

    switch (step.op) {
      case 'navigate': {
        await navigateLocalBrowserView(navTargetForLocalTab(tab), step.url, {
          deadlineMs: deadline,
          signal,
          label: 'Script navigate step',
        })
        await waitForViewSettle(tab.view, Math.min(step.waitMs ?? 1_000, remainingMs()), signal)
        break
      }
      case 'click':
      case 'type':
      case 'scroll': {
        if (!tab.view.interact) throw new Error('Browser view does not support interactive input.')
        await withDeadline(tab.view.interact(step.interaction, signal), deadline, signal, `Script ${step.op} step`)
        await waitForViewSettle(tab.view, Math.min(step.waitMs ?? 500, remainingMs()), signal)
        break
      }
      case 'press': {
        if (!tab.view.interact) throw new Error('Browser view does not support interactive input.')
        await withDeadline(
          tab.view.interact({ action: 'press', key: step.key }, signal),
          deadline,
          signal,
          'Script press step',
        )
        await waitForViewSettle(tab.view, Math.min(step.waitMs ?? 400, remainingMs()), signal)
        break
      }
      case 'wait': {
        const hasCondition = Boolean(step.selector || step.text || step.urlIncludes)
        if (step.ms !== undefined && step.ms > 0) {
          await waitAbortable(Math.min(step.ms, remainingMs()), signal)
          if (signal.aborted) throw new Error('Browser script was stopped.')
        }
        if (hasCondition) {
          const stepDeadline = Math.min(deadline, Date.now() + (step.timeoutMs ?? 10_000))
          let matched = false
          while (!signal.aborted) {
            if (ctrl.win.isDestroyed()) throw new Error('Browser window was closed during script execution.')
            const curTab = activeLocalTab(ctrl)
            const urlOk =
              !step.urlIncludes || curTab.view.getURL().toLowerCase().includes(step.urlIncludes.toLowerCase())
            let domOk = true
            if (urlOk && (step.selector || step.text)) {
              const rawView = nativeViews.get(curTab.view)
              if (!rawView || rawView.webContents.isDestroyed()) {
                domOk = false
              } else {
                try {
                  const probe = (await withDeadline(
                    executeInBrowserIsolatedWorld(
                      rawView.webContents,
                      buildScriptWaitProbeScript({ selector: step.selector, text: step.text }),
                    ),
                    stepDeadline,
                    signal,
                    'Script wait step',
                  )) as { selectorMatched?: boolean; textMatched?: boolean } | undefined
                  domOk =
                    (!step.selector || probe?.selectorMatched === true) && (!step.text || probe?.textMatched === true)
                } catch {
                  if (signal.aborted) throw new Error('Browser script was stopped.')
                  domOk = false
                }
              }
            }
            if (urlOk && domOk) {
              matched = true
              break
            }
            if (Date.now() >= stepDeadline) break
            await waitAbortable(Math.min(150, Math.max(0, stepDeadline - Date.now())), signal)
          }
          if (signal.aborted) throw new Error('Browser script was stopped.')
          if (!matched) {
            const parts = [
              step.urlIncludes ? `urlIncludes=${JSON.stringify(step.urlIncludes)}` : '',
              step.selector ? `selector=${JSON.stringify(step.selector)}` : '',
              step.text ? `text=${JSON.stringify(step.text)}` : '',
            ].filter(Boolean)
            throw new Error(`Wait step timed out waiting for ${parts.join(', ')}.`)
          }
        }
        break
      }
      case 'eval': {
        const raw = nativeViews.get(tab.view)
        if (!raw || raw.webContents.isDestroyed()) {
          throw new Error('Local browser view is not available for script execution.')
        }
        const wrapped = buildScriptEvalWrapper(step.code, req.args ?? {}, vars)
        const evalPromise =
          step.world === 'isolated'
            ? raw.webContents.executeJavaScriptInIsolatedWorld(BROWSER_USER_SCRIPT_WORLD_ID, [{ code: wrapped }], true)
            : raw.webContents.executeJavaScript(wrapped, true)
        const evalRes = (await withDeadline(evalPromise, deadline, signal, 'Browser script eval')) as
          | {
              __jaspersScriptOk?: boolean
              __jaspersScriptValue?: unknown
              __jaspersScriptTruncated?: boolean
              __jaspersScriptError?: string
            }
          | undefined
        if (!evalRes || evalRes.__jaspersScriptOk !== true) {
          throw new Error(evalRes?.__jaspersScriptError || 'Browser script failed.')
        }
        lastResult = evalRes.__jaspersScriptValue
        lastTruncated = Boolean(evalRes.__jaspersScriptTruncated)
        if (step.saveAs) {
          vars[step.saveAs] = lastResult
        }
        break
      }
      case 'read': {
        const rawText = (await withDeadline(tab.view.readPageText(), deadline, signal, 'Script read step')) ?? ''
        const capped = capScriptOutputValue(rawText, LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES)
        lastResult = capped.value
        lastTruncated = capped.truncated
        if (step.saveAs) {
          vars[step.saveAs] = lastResult
        }
        break
      }
      case 'downloads': {
        const downloads = listBrowserDownloads(step.limit)
        lastResult = downloads
        lastTruncated = false
        if (step.saveAs) {
          vars[step.saveAs] = downloads
        }
        break
      }
    }
    completedSteps++
  }

  if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
    throw new Error('Browser window was closed during script execution.')
  }

  // Enforce byte bounds in main process so monkey-patched page globals or multiple `saveAs` vars
  // can never push the serialized HTTP response past downstream 64 KiB bridge buffers.
  const cappedResult = capScriptOutputValue(lastResult, Math.min(36 * 1024, LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES))
  const finalResult = cappedResult.value
  const finalTruncated = lastTruncated || cappedResult.truncated
  let cappedVars: Record<string, unknown> | undefined
  if (Object.keys(vars).length > 0) {
    const varsCheck = capScriptOutputValue(vars, 12 * 1024)
    if (!varsCheck.truncated && typeof varsCheck.value === 'object' && varsCheck.value !== null) {
      cappedVars = varsCheck.value as Record<string, unknown>
    }
  }

  const detail = `Executed ${completedSteps} script step${completedSteps === 1 ? '' : 's'}.`
  const extra = {
    stepCount: steps.length,
    completedSteps,
    result: finalResult,
    ...(finalTruncated ? { resultTruncated: true } : {}),
    ...(cappedVars ? { vars: cappedVars } : {}),
  }
  if (req.returnPage) {
    const snap = await snapshotLocalWindow(ctrl, 'script', detail, {
      timeoutMs: Math.min(5_000, Math.max(1_000, remainingMs())),
      signal,
    })
    return { ...snap, ...extra }
  }
  const finalTab = activeLocalTab(ctrl)
  return {
    ok: true,
    target: 'local_window',
    action: 'script',
    detail,
    url: finalTab.view.getURL(),
    title: finalTab.view.getTitle(),
    loading: finalTab.view.isLoading(),
    visible: !ctrl.win.isDestroyed() && ctrl.win.isVisible(),
    ...extra,
    downloads: listBrowserDownloads(10),
  }
}

function windowClosedLoginResponse(): LocalBrowserActionResponse {
  return {
    ok: true,
    target: 'local_window',
    action: 'wait_for_login',
    signedIn: false,
    windowClosed: true,
    visible: false,
    detail: 'Browser window was closed before sign-in finished.',
  }
}

async function executeLocalBrowserWaitForLogin(
  req: Extract<LocalBrowserActionRequest, { kind: 'wait_for_login' }>,
  signal: AbortSignal,
): Promise<LocalBrowserActionResponse> {
  const ctrl = ensureLocalBrowser()
  layoutLocalBrowser(ctrl)
  const deadline = Date.now() + req.timeoutMs
  const cookieSalt = crypto.randomBytes(16).toString('hex')
  const initialTabIds = new Set(ctrl.tabs.map((t) => t.id))

  if (req.url) {
    const tab = activeLocalTab(ctrl)
    await navigateLocalBrowserView(navTargetForLocalTab(tab), req.url, {
      deadlineMs: deadline,
      signal,
      label: 'Sign-in navigation',
    })
    await waitForViewSettle(tab.view, Math.min(1_500, Math.max(0, deadline - Date.now())), signal)
  }

  const hasNewAuthPopupOpen = (): boolean => {
    if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) return false
    const activeTabId = activeLocalTab(ctrl).id
    return ctrl.tabs.some((t) => t.id !== activeTabId && !initialTabIds.has(t.id) && isLikelyAuthUrl(t.view.getURL()))
  }

  const probeActiveTab = async (): Promise<LoginProbeSample> => {
    if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
      return {
        url: '',
        origin: '',
        loading: true,
        hasPasswordInput: false,
        hasOtpInput: false,
        readySelectorMatched: false,
        readyTextMatched: false,
        cookieNamesPresent: [],
        cookieFingerprint: '',
      }
    }
    const tab = activeLocalTab(ctrl)
    const url = tab.view.getURL()
    let origin = ''
    try {
      if (url && isBrowserUrl(url)) origin = new URL(url).origin
    } catch {
      origin = ''
    }
    let loading = tab.view.isLoading()
    let hasPasswordInput = false
    let hasOtpInput = false
    let readySelectorMatched = false
    let readyTextMatched = false
    const raw = nativeViews.get(tab.view)
    if (raw && !raw.webContents.isDestroyed() && isBrowserUrl(url)) {
      try {
        const probe = (await withDeadline(
          executeInBrowserIsolatedWorld(
            raw.webContents,
            buildLoginProbeScript({ readySelector: req.readySelector, readyText: req.readyText }),
          ),
          Math.min(deadline, Date.now() + 3_000),
          signal,
          'Login probe',
        )) as
          | {
              hasPasswordInput?: boolean
              hasOtpInput?: boolean
              readySelectorMatched?: boolean
              readyTextMatched?: boolean
            }
          | undefined
        hasPasswordInput = probe?.hasPasswordInput === true
        hasOtpInput = probe?.hasOtpInput === true
        readySelectorMatched = probe?.readySelectorMatched === true
        readyTextMatched = probe?.readyTextMatched === true
      } catch {
        if (signal.aborted) throw new Error('Browser sign-in wait was stopped.')
        loading = true
      }
    }
    const cookies = await cookieSnapshotForUrl(url, cookieSalt)
    if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
      return {
        url: '',
        origin: '',
        loading: true,
        hasPasswordInput: false,
        hasOtpInput: false,
        readySelectorMatched: false,
        readyTextMatched: false,
        cookieNamesPresent: [],
        cookieFingerprint: '',
      }
    }
    return {
      url,
      origin,
      loading,
      hasPasswordInput,
      hasOtpInput,
      readySelectorMatched,
      readyTextMatched,
      cookieNamesPresent: cookies.names,
      cookieFingerprint: cookies.fingerprint,
    }
  }

  const initialSample = await probeActiveTab()
  if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
    return windowClosedLoginResponse()
  }
  const baseline: LoginBaseline = {
    url: initialSample.url,
    origin: initialSample.origin,
    isAuthUrl: isLikelyAuthUrl(initialSample.url),
    hasPasswordInput: initialSample.hasPasswordInput,
    hasOtpInput: initialSample.hasOtpInput,
    cookieFingerprint: initialSample.cookieFingerprint,
    sawAuthFlow: isLikelyAuthUrl(initialSample.url),
    sawLoginForm: initialSample.hasPasswordInput || initialSample.hasOtpInput,
  }
  const predicate: LoginPredicate = {
    ...(req.targetUrlIncludes ? { targetUrlIncludes: req.targetUrlIncludes } : {}),
    ...(req.leaveUrlIncludes ? { leaveUrlIncludes: req.leaveUrlIncludes } : {}),
    ...(req.readySelector ? { readySelector: req.readySelector } : {}),
    ...(req.readyText ? { readyText: req.readyText } : {}),
    ...(req.cookieNames && req.cookieNames.length > 0 ? { cookieNames: req.cookieNames } : {}),
  }
  const hasExplicitPredicate = Boolean(
    req.targetUrlIncludes ||
    req.leaveUrlIncludes ||
    req.readySelector ||
    req.readyText ||
    (req.cookieNames && req.cookieNames.length > 0),
  )

  if (req.checkBeforeShow && hasExplicitPredicate && !hasNewAuthPopupOpen()) {
    const initialEval = evaluateLoginProgress(baseline, initialSample, predicate)
    if (initialEval.signedIn) {
      const tab = activeLocalTab(ctrl)
      return {
        ok: true,
        target: 'local_window',
        action: 'wait_for_login',
        signedIn: true,
        alreadySignedIn: true,
        timedOut: false,
        visible: !ctrl.win.isDestroyed() && ctrl.win.isVisible(),
        url: initialSample.url,
        title: tab.view.getTitle(),
        reason: initialEval.reason,
        detail: 'Already signed in.',
      }
    }
  }

  showAndFocusLocalBrowser(ctrl, true)

  let consecutivePasses = 0
  while (Date.now() < deadline && !signal.aborted) {
    if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
      return windowClosedLoginResponse()
    }
    const sample = await probeActiveTab()
    if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
      return windowClosedLoginResponse()
    }
    if (isLikelyAuthUrl(sample.url)) baseline.sawAuthFlow = true
    if (sample.hasPasswordInput || sample.hasOtpInput) baseline.sawLoginForm = true

    const ev = hasNewAuthPopupOpen()
      ? { signedIn: false, waitingReason: 'auth_popup_open' }
      : evaluateLoginProgress(baseline, sample, predicate)
    if (ev.signedIn) {
      consecutivePasses++
      if (consecutivePasses >= 2) {
        if (req.hideOnSuccess && !ctrl.win.isDestroyed()) {
          ctrl.win.hide()
        }
        const tab = activeLocalTab(ctrl)
        return {
          ok: true,
          target: 'local_window',
          action: 'wait_for_login',
          signedIn: true,
          alreadySignedIn: false,
          timedOut: false,
          visible: !ctrl.win.isDestroyed() && ctrl.win.isVisible(),
          url: sample.url,
          title: tab.view.getTitle(),
          reason: ev.reason,
          detail: req.hideOnSuccess ? 'Sign-in detected and browser window hidden.' : 'Sign-in detected.',
        }
      }
    } else {
      consecutivePasses = 0
    }
    await waitAbortable(Math.min(req.pollMs, Math.max(0, deadline - Date.now())), signal)
  }

  if (signal.aborted) {
    throw new Error('Browser sign-in wait was stopped.')
  }
  if (ctrl.win.isDestroyed() || ctrl.tabs.length === 0) {
    return windowClosedLoginResponse()
  }
  const finalTab = activeLocalTab(ctrl)
  return {
    ok: true,
    target: 'local_window',
    action: 'wait_for_login',
    signedIn: false,
    alreadySignedIn: false,
    timedOut: true,
    visible: !ctrl.win.isDestroyed() && ctrl.win.isVisible(),
    url: finalTab.view.getURL(),
    title: finalTab.view.getTitle(),
    detail: 'Timed out waiting for sign-in.',
  }
}

export async function executeLocalBrowserAction(
  req: LocalBrowserActionRequest,
  downloadsDir: string,
  signal: AbortSignal,
): Promise<LocalBrowserActionResponse> {
  if (req.kind === 'downloads') {
    return {
      ok: true,
      target: 'downloads',
      action: 'downloads',
      downloads: listBrowserDownloads(req.limit),
    }
  }
  if (req.kind === 'close') {
    closeLocalBrowserWindow()
    return {
      ok: true,
      target: 'local_window',
      action: 'close',
      detail: 'Closed local browser window.',
      visible: false,
    }
  }
  if (req.kind === 'hide') {
    if (localBrowser && !localBrowser.win.isDestroyed()) {
      localBrowser.win.hide()
    }
    return {
      ok: true,
      target: 'local_window',
      action: 'hide',
      detail: 'Hid local browser window.',
      visible: false,
    }
  }
  if (req.kind === 'show') {
    const ctrl = ensureLocalBrowser()
    layoutLocalBrowser(ctrl)
    showAndFocusLocalBrowser(ctrl, req.focus)
    return snapshotLocalWindow(ctrl, 'show', 'Brought Jaspers Browser window to the front.', { signal })
  }
  if (req.kind === 'script') {
    return executeLocalBrowserScript(req, signal)
  }
  if (req.kind === 'wait_for_login') {
    return executeLocalBrowserWaitForLogin(req, signal)
  }

  // Optional grid panel targeting when caller specifies an existing `core/browser` panelId/elementId.
  if (req.panelId) {
    const target = resolveGridPanelTarget(req.panelId, req.workspaceId)
    if (req.kind === 'screenshot') {
      throw new Error('Screenshot is only supported on the dedicated local browser window (omit panelId).')
    }
    if (req.kind === 'read') {
      const text = (await syncBrowserPanelText(target.workspaceId, target.panelId, signal)) || ''
      const { textPreview, controls } = extractBrowserTextSummary(text)
      const panelInfo = listLocalBrowserPanels().find(
        (p) => p.workspaceId === target.workspaceId && p.panelId === target.panelId,
      )
      return {
        ok: true,
        target: `panel:${target.panelId}`,
        action: 'read',
        url: panelInfo?.url || '',
        title: panelInfo?.title || '',
        loading: panelInfo?.loading === true,
        controls,
        textPreview,
        text,
        downloads: listBrowserDownloads(10),
      }
    }
    const result = await interactBrowserPanel(target.workspaceId, target.panelId, req.interaction, signal)
    const { textPreview, controls } = extractBrowserTextSummary(result.snapshot.text)
    return {
      ok: true,
      target: `panel:${target.panelId}`,
      action: result.action,
      detail: result.detail,
      url: result.snapshot.url,
      title: result.snapshot.title,
      loading: result.snapshot.loading,
      controls,
      textPreview,
      text: result.snapshot.text || '',
      tabs: result.snapshot.tabs?.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: t.id === result.snapshot.activeTabId,
      })),
      downloads: listBrowserDownloads(10),
    }
  }

  const ctrl = ensureLocalBrowser()
  layoutLocalBrowser(ctrl)

  if (req.kind === 'screenshot') {
    const tab = activeLocalTab(ctrl)
    const raw = nativeViews.get(tab.view)
    if (!raw || raw.webContents.isDestroyed()) {
      throw new Error('Local browser view is not available for screenshot.')
    }
    fs.mkdirSync(downloadsDir, { recursive: true })
    const image = await raw.webContents.capturePage()
    const png = image.toPNG()
    const size = image.getSize()
    const filename = `browser-${Date.now()}.png`
    const outPath = path.join(downloadsDir, filename)
    fs.writeFileSync(outPath, png)
    return {
      ok: true,
      target: 'local_window',
      action: 'screenshot',
      detail: `Captured ${size.width}x${size.height} PNG screenshot.`,
      url: tab.view.getURL(),
      title: tab.view.getTitle(),
      visible: ctrl.win.isVisible(),
      screenshotPath: outPath,
      width: size.width,
      height: size.height,
      bytes: png.length,
    }
  }

  if (req.kind === 'read') {
    const tab = activeLocalTab(ctrl)
    await waitForViewSettle(tab.view, req.waitMs, signal)
    return snapshotLocalWindow(ctrl, 'read', 'Read active local browser tab.', { signal })
  }

  if (req.show === true) {
    ctrl.win.show()
    ctrl.win.focus()
    if (process.platform === 'darwin') {
      try {
        app.focus({ steal: true })
      } catch {
        // Ignore focus errors.
      }
    }
  } else if (req.show === false && ctrl.win.isVisible()) {
    ctrl.win.hide()
  }

  const interaction = req.interaction
  let detail = ''
  switch (interaction.action) {
    case 'navigate': {
      const tab = activeLocalTab(ctrl)
      await navigateLocalBrowserView(navTargetForLocalTab(tab), interaction.url, {
        deadlineMs: Date.now() + 45_000,
        signal,
        label: 'Browser navigation',
      })
      await waitForViewSettle(tab.view, Math.max(req.waitMs, 1_000), signal)
      detail = `Navigated to ${interaction.url}.`
      break
    }
    case 'back': {
      const tab = activeLocalTab(ctrl)
      tab.view.goBack()
      await waitForViewSettle(tab.view, req.waitMs, signal)
      detail = 'Navigated back.'
      break
    }
    case 'forward': {
      const tab = activeLocalTab(ctrl)
      tab.view.goForward()
      await waitForViewSettle(tab.view, req.waitMs, signal)
      detail = 'Navigated forward.'
      break
    }
    case 'reload': {
      const tab = activeLocalTab(ctrl)
      tab.view.reload()
      await waitForViewSettle(tab.view, Math.max(req.waitMs, 800), signal)
      detail = 'Reloaded page.'
      break
    }
    case 'new_tab': {
      const next = createLocalBrowserTab(ctrl, interaction.url)
      ctrl.tabs.push(next)
      ctrl.activeTabId = next.id
      layoutLocalBrowser(ctrl)
      await navigateLocalBrowserView(navTargetForLocalTab(next), interaction.url, {
        deadlineMs: Date.now() + 45_000,
        signal,
        label: 'New tab navigation',
      })
      await waitForViewSettle(next.view, Math.max(req.waitMs, 1_000), signal)
      detail = `Opened tab ${next.id} at ${interaction.url}.`
      break
    }
    case 'select_tab': {
      const target = ctrl.tabs.find((t) => t.id === interaction.tabId)
      if (!target) throw new Error(`Unknown browser tab ${JSON.stringify(interaction.tabId)}.`)
      ctrl.activeTabId = target.id
      layoutLocalBrowser(ctrl)
      detail = `Switched to tab ${target.id}.`
      break
    }
    case 'close_tab': {
      const targetId = interaction.tabId || ctrl.activeTabId
      const idx = ctrl.tabs.findIndex((t) => t.id === targetId)
      if (idx === -1) throw new Error(`Unknown browser tab ${JSON.stringify(targetId)}.`)
      const [removed] = ctrl.tabs.splice(idx, 1)
      removed?.view.destroy()
      if (ctrl.tabs.length === 0) {
        const replacement = createLocalBrowserTab(ctrl, DEFAULT_BROWSER_URL)
        ctrl.tabs.push(replacement)
        ctrl.activeTabId = replacement.id
      } else if (ctrl.activeTabId === targetId) {
        ctrl.activeTabId = ctrl.tabs[Math.max(0, idx - 1)]!.id
      }
      layoutLocalBrowser(ctrl)
      detail = `Closed tab ${targetId}.`
      break
    }
    default: {
      const tab = activeLocalTab(ctrl)
      if (!tab.view.interact) {
        throw new Error('Browser view does not support interactive input.')
      }
      const outcome = await tab.view.interact(interaction, signal)
      await waitForViewSettle(tab.view, req.waitMs, signal)
      detail = outcome.detail
      break
    }
  }

  return snapshotLocalWindow(ctrl, interaction.action, detail, { signal })
}
