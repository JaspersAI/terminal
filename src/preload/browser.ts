import { ipcRenderer, webFrame } from 'electron'
import {
  browserWebAuthnScript,
  parseWebAuthnClientEvent,
  shouldManageBrowserWebAuthn,
  WEBAUTHN_IPC_CANCEL,
  WEBAUTHN_IPC_EVENT,
} from '../shared/grid/browser-webauthn'

// Sandboxed preload for `persist:browser` WebContentsViews. Exposes zero globals to untrusted web
// pages; on macOS and Linux it wires truthful WebAuthn capabilities and relays pending/unsupported
// passkey ceremony lifecycle events to main so the browser can offer Cancel and fallback controls.

function randomChannelSuffix(): string {
  const bytes = new Uint8Array(12)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

if (shouldManageBrowserWebAuthn(process.platform)) {
  const suffix = randomChannelSuffix()
  const eventName = `__jaspers_webauthn_ev_${suffix}`
  const cancelEventName = `__jaspers_webauthn_cancel_${suffix}`

  window.addEventListener(eventName, (event) => {
    const rawData =
      typeof (event as InputEvent).data === 'string'
        ? (event as InputEvent).data
        : typeof (event as ErrorEvent).message === 'string'
          ? (event as ErrorEvent).message
          : ''
    if (!rawData) return
    try {
      const parsed = parseWebAuthnClientEvent(JSON.parse(rawData))
      if (parsed) {
        ipcRenderer.send(WEBAUTHN_IPC_EVENT, parsed)
      }
    } catch {
      // Ignore malformed events.
    }
  })

  ipcRenderer.on(WEBAUTHN_IPC_CANCEL, () => {
    window.dispatchEvent(new Event(cancelEventName))
  })

  const script = browserWebAuthnScript({
    platform: process.platform,
    eventName,
    cancelEventName,
  })
  if (script) {
    void webFrame.executeJavaScript(script, false).catch(() => undefined)
  }
}
