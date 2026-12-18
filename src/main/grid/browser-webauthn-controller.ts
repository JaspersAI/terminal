// Pure lifecycle controller for per-tab WebAuthn notices across `core/browser` panels and the
// dedicated local browser window. Kept free of Electron imports so multi-request tracking, Cancel,
// Dismiss, auto-hide, and navigation teardown run directly under Node's test runner.

import {
  sanitizeRelyingPartyId,
  type WebAuthnClientEvent,
  type WebAuthnNoticeState,
  type WebAuthnRequestKind,
} from '../../shared/grid/browser-webauthn.ts'

export const DEFAULT_UNSUPPORTED_NOTICE_MS = 12_000

export interface BrowserWebAuthnControllerDeps {
  onChange(webContentsId: number): void
  cancelInPage(webContentsId: number): void
  unsupportedNoticeMs?: number
}

export interface BrowserWebAuthnController {
  onClientEvent(webContentsId: number, event: WebAuthnClientEvent, pageUrl: string): void
  cancel(webContentsId: number): void
  dismiss(webContentsId: number): void
  clear(webContentsId: number): void
  getNotice(webContentsId: number): WebAuthnNoticeState | null
  getStatus(webContentsId: number): WebAuthnNoticeState | null
  clearAll(): void
}

interface Entry {
  waitingIds: Set<string>
  phase: 'waiting' | 'unsupported'
  relyingPartyId: string
  kind: WebAuthnRequestKind
  pageUrl: string
  dismissed: boolean
  autoHideTimer: ReturnType<typeof setTimeout> | null
}

export function createBrowserWebAuthnController(deps: BrowserWebAuthnControllerDeps): BrowserWebAuthnController {
  const entries = new Map<number, Entry>()
  const unsupportedNoticeMs = deps.unsupportedNoticeMs ?? DEFAULT_UNSUPPORTED_NOTICE_MS

  function clearTimer(entry: Entry): void {
    if (entry.autoHideTimer !== null) {
      clearTimeout(entry.autoHideTimer)
      entry.autoHideTimer = null
    }
  }

  function snapshot(entry: Entry): WebAuthnNoticeState {
    return {
      phase: entry.phase,
      relyingPartyId: entry.relyingPartyId,
      kind: entry.kind,
      pageUrl: entry.pageUrl,
    }
  }

  return {
    onClientEvent(webContentsId, event, pageUrl) {
      if (event.type === 'start') {
        const existing = entries.get(webContentsId)
        const relyingPartyId = sanitizeRelyingPartyId(event.relyingPartyId, pageUrl)
        const kind: WebAuthnRequestKind = event.kind ?? 'get'
        if (existing) {
          clearTimer(existing)
          existing.waitingIds.add(event.id)
          existing.phase = 'waiting'
          existing.relyingPartyId = relyingPartyId
          existing.kind = kind
          existing.pageUrl = pageUrl
          existing.dismissed = false
        } else {
          entries.set(webContentsId, {
            waitingIds: new Set([event.id]),
            phase: 'waiting',
            relyingPartyId,
            kind,
            pageUrl,
            dismissed: false,
            autoHideTimer: null,
          })
        }
        deps.onChange(webContentsId)
        return
      }

      if (event.type === 'unsupported') {
        const existing = entries.get(webContentsId)
        if (existing && existing.waitingIds.size > 0) {
          // A live roaming request is already waiting on this page; keep that notice active.
          return
        }
        const relyingPartyId = sanitizeRelyingPartyId(event.relyingPartyId, pageUrl)
        const kind: WebAuthnRequestKind = event.kind ?? 'get'
        if (existing) clearTimer(existing)
        const entry: Entry = {
          waitingIds: new Set(),
          phase: 'unsupported',
          relyingPartyId,
          kind,
          pageUrl,
          dismissed: false,
          autoHideTimer: null,
        }
        if (unsupportedNoticeMs > 0) {
          entry.autoHideTimer = setTimeout(() => {
            entry.autoHideTimer = null
            if (entries.get(webContentsId) === entry) {
              entries.delete(webContentsId)
              deps.onChange(webContentsId)
            }
          }, unsupportedNoticeMs)
          entry.autoHideTimer.unref?.()
        }
        entries.set(webContentsId, entry)
        deps.onChange(webContentsId)
        return
      }

      if (event.type === 'end') {
        const existing = entries.get(webContentsId)
        if (!existing) return
        if (!existing.waitingIds.delete(event.id)) return
        if (existing.waitingIds.size === 0 && existing.phase === 'waiting') {
          clearTimer(existing)
          entries.delete(webContentsId)
          deps.onChange(webContentsId)
        }
      }
    },

    cancel(webContentsId) {
      const existing = entries.get(webContentsId)
      const hadWaiting = Boolean(existing && existing.waitingIds.size > 0)
      if (existing) {
        clearTimer(existing)
        entries.delete(webContentsId)
      }
      if (hadWaiting) {
        deps.cancelInPage(webContentsId)
      }
      if (existing) {
        deps.onChange(webContentsId)
      }
    },

    dismiss(webContentsId) {
      const existing = entries.get(webContentsId)
      if (!existing) return
      if (existing.phase === 'unsupported' || existing.waitingIds.size === 0) {
        clearTimer(existing)
        entries.delete(webContentsId)
      } else {
        existing.dismissed = true
      }
      deps.onChange(webContentsId)
    },

    clear(webContentsId) {
      const existing = entries.get(webContentsId)
      if (!existing) return
      clearTimer(existing)
      entries.delete(webContentsId)
      deps.onChange(webContentsId)
    },

    getNotice(webContentsId) {
      const entry = entries.get(webContentsId)
      if (!entry || entry.dismissed) return null
      return snapshot(entry)
    },

    getStatus(webContentsId) {
      const entry = entries.get(webContentsId)
      if (!entry) return null
      return snapshot(entry)
    },

    clearAll() {
      const ids = Array.from(entries.keys())
      for (const entry of entries.values()) clearTimer(entry)
      entries.clear()
      for (const id of ids) deps.onChange(id)
    },
  }
}
