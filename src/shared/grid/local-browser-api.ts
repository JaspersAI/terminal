// Pure types and request/security validators for Terminal's opt-in local browser control API.
// Free of Node and DOM imports so every rule is unit-tested directly under Node's test runner.

import { isBrowserUrl, normalizeBrowserUrl } from './browser.ts'
import { readBrowserInteraction, type BrowserInteraction } from './browser-interact.ts'

export const LOCAL_BROWSER_API_FILENAME = '.local-browser-api.json'
export const LOCAL_BROWSER_MAX_BODY_BYTES = 64 * 1024
export const LOCAL_BROWSER_DOWNLOADS_CAP = 50
export const LOCAL_BROWSER_WAIT_MS_DEFAULT = 800
export const LOCAL_BROWSER_WAIT_MS_MAX = 15_000

export type BrowserDownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

export interface BrowserDownloadRecord {
  id: string
  filename: string
  path: string
  mimeType: string
  url: string
  totalBytes: number
  receivedBytes: number
  state: BrowserDownloadState
  startedAt: string
  completedAt: string | null
}

export interface LocalBrowserDiscovery {
  version: 1
  pid: number
  port: number
  url: string
  token: string
  downloadsDir: string
  startedAt: string
}

export interface LocalBrowserPanelInfo {
  workspaceId: string
  panelId: string
  elementId: string
  url: string
  title: string
  loading: boolean
  active: boolean
}

export type LocalBrowserActionRequest =
  | {
      kind: 'read'
      panelId?: string
      workspaceId?: string
      waitMs: number
    }
  | {
      kind: 'show'
      focus: boolean
    }
  | {
      kind: 'hide'
    }
  | {
      kind: 'close'
    }
  | {
      kind: 'screenshot'
      panelId?: string
      workspaceId?: string
    }
  | {
      kind: 'downloads'
      limit: number
    }
  | {
      kind: 'interact'
      interaction: BrowserInteraction
      panelId?: string
      workspaceId?: string
      show?: boolean
      waitMs: number
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/**
 * Verifies the HTTP Host header names loopback on the bound ephemeral port (blocks DNS rebinding).
 */
export function isAllowedLoopbackHost(hostHeader: string | undefined, expectedPort: number): boolean {
  if (typeof hostHeader !== 'string' || !Number.isInteger(expectedPort) || expectedPort <= 0) return false
  const clean = hostHeader.trim().toLowerCase()
  return (
    clean === `127.0.0.1:${expectedPort}` || clean === `localhost:${expectedPort}` || clean === `[::1]:${expectedPort}`
  )
}

/**
 * Strips path separators, traversal segments, and control characters from a browser download filename.
 */
export function sanitizeDownloadFilename(raw: unknown): string {
  const base = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\]+/g, '_')
    .trim()
  const collapsed = base.replace(/^\.+/, '').replace(/\.\.+/g, '.').trim()
  if (!collapsed || collapsed === '.' || collapsed === '..') return 'download'
  return collapsed.length > 180 ? collapsed.slice(0, 180) : collapsed
}

/**
 * Parses and validates a POST `/v1/browser/action` request payload.
 */
export function parseLocalBrowserRequest(raw: unknown): LocalBrowserActionRequest {
  if (!isRecord(raw)) {
    throw new Error('Request body must be a JSON object.')
  }
  const rawAction = typeof raw['action'] === 'string' ? raw['action'].trim().toLowerCase() : ''
  if (!rawAction) {
    throw new Error('action is required.')
  }
  const panelId = optionalNonEmptyString(raw['panelId']) ?? optionalNonEmptyString(raw['elementId'])
  const workspaceId = optionalNonEmptyString(raw['workspaceId'])
  const waitMs = clampInt(raw['waitMs'], 0, LOCAL_BROWSER_WAIT_MS_MAX, LOCAL_BROWSER_WAIT_MS_DEFAULT)

  if (rawAction === 'read' || rawAction === 'snapshot' || rawAction === 'inspect') {
    return { kind: 'read', ...(panelId ? { panelId } : {}), ...(workspaceId ? { workspaceId } : {}), waitMs }
  }
  if (rawAction === 'show' || rawAction === 'focus') {
    return { kind: 'show', focus: raw['focus'] !== false }
  }
  if (rawAction === 'hide') {
    return { kind: 'hide' }
  }
  if (rawAction === 'close') {
    return { kind: 'close' }
  }
  if (rawAction === 'screenshot') {
    return { kind: 'screenshot', ...(panelId ? { panelId } : {}), ...(workspaceId ? { workspaceId } : {}) }
  }
  if (rawAction === 'downloads' || rawAction === 'list_downloads') {
    return { kind: 'downloads', limit: clampInt(raw['limit'], 1, LOCAL_BROWSER_DOWNLOADS_CAP, 20) }
  }

  // `open` is an alias for `navigate` that also allows bringing the window to front via `show`.
  if (rawAction === 'open' || rawAction === 'navigate' || rawAction === 'goto') {
    const normalized = normalizeBrowserUrl(raw['url'])
    if (!normalized || !isBrowserUrl(normalized)) {
      throw new Error('open/navigate requires an https:// or http:// url.')
    }
    const show = typeof raw['show'] === 'boolean' ? raw['show'] : rawAction === 'open' ? true : undefined
    return {
      kind: 'interact',
      interaction: { action: 'navigate', url: normalized },
      ...(panelId ? { panelId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(show !== undefined ? { show } : {}),
      waitMs,
    }
  }

  const interaction = readBrowserInteraction(raw)
  const show = typeof raw['show'] === 'boolean' ? raw['show'] : undefined
  return {
    kind: 'interact',
    interaction,
    ...(panelId ? { panelId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(show !== undefined ? { show } : {}),
    waitMs,
  }
}
