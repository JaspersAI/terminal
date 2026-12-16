// Pure types and request/security validators for Terminal's opt-in local browser control API.
// Free of Node and DOM imports so every rule is unit-tested directly under Node's test runner.

import { isBrowserUrl, normalizeBrowserUrl } from './browser.ts'
import { readBrowserInteraction, type BrowserInteraction } from './browser-interact.ts'

export const LOCAL_BROWSER_API_FILENAME = '.local-browser-api.json'
export const LOCAL_BROWSER_MAX_BODY_BYTES = 128 * 1024
export const LOCAL_BROWSER_DOWNLOADS_CAP = 50
export const LOCAL_BROWSER_WAIT_MS_DEFAULT = 800
export const LOCAL_BROWSER_WAIT_MS_MAX = 15_000
export const LOCAL_BROWSER_SCRIPT_MAX_CHARS = 32_768
export const LOCAL_BROWSER_SCRIPT_MAX_STEPS = 50
export const LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_DEFAULT = 30_000
export const LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_MAX = 120_000
export const LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES = 48 * 1024
export const LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_DEFAULT = 180_000
export const LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_MAX = 300_000
export const LOCAL_BROWSER_WAIT_LOGIN_POLL_MS_DEFAULT = 750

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

export type LocalBrowserScriptStep =
  | { op: 'navigate'; url: string; waitMs?: number }
  | { op: 'click'; interaction: Extract<BrowserInteraction, { action: 'click' }>; waitMs?: number }
  | { op: 'type'; interaction: Extract<BrowserInteraction, { action: 'type' }>; waitMs?: number }
  | { op: 'press'; key: string; waitMs?: number }
  | { op: 'scroll'; interaction: Extract<BrowserInteraction, { action: 'scroll' }>; waitMs?: number }
  | { op: 'wait'; ms?: number; selector?: string; text?: string; urlIncludes?: string; timeoutMs?: number }
  | { op: 'eval'; code: string; world: 'main' | 'isolated'; saveAs?: string }
  | { op: 'read'; saveAs?: string }
  | { op: 'downloads'; limit: number; saveAs?: string }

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
  | {
      kind: 'script'
      url?: string
      code?: string
      world: 'main' | 'isolated'
      steps: LocalBrowserScriptStep[]
      args?: Record<string, unknown>
      show: boolean
      returnPage: boolean
      timeoutMs: number
      panelId?: string
      workspaceId?: string
    }
  | {
      kind: 'wait_for_login'
      url?: string
      targetUrlIncludes?: string
      leaveUrlIncludes?: string
      readySelector?: string
      readyText?: string
      cookieNames?: string[]
      hideOnSuccess: boolean
      checkBeforeShow: boolean
      timeoutMs: number
      pollMs: number
    }

export interface LoginBaseline {
  url: string
  origin: string
  isAuthUrl: boolean
  hasPasswordInput: boolean
  hasOtpInput: boolean
  cookieFingerprint: string
  sawAuthFlow?: boolean
  sawLoginForm?: boolean
}

export interface LoginProbeSample {
  url: string
  origin: string
  loading: boolean
  hasPasswordInput: boolean
  hasOtpInput: boolean
  readySelectorMatched: boolean
  readyTextMatched: boolean
  cookieNamesPresent: string[]
  cookieFingerprint: string
}

export interface LoginPredicate {
  targetUrlIncludes?: string
  leaveUrlIncludes?: string
  readySelector?: string
  readyText?: string
  cookieNames?: string[]
}

export interface LoginEvaluation {
  signedIn: boolean
  reason?: string
  waitingReason?: string
}

const SAVE_AS_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/

const AUTH_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
])

const AUTH_PATH_RE =
  /(?:\/|#\/?)(?:login|signin|sign-in|log-in|auth|oauth\d*|sso|mfa|2fa|otp|challenge|checkpoint|verify|two-factor|servicelogin)(?:[/?#_-]|$)/i

const AUTH_TOKEN_RE =
  /(?:^|[/?#._-])(?:login|signin|sign-in|log-in|auth|oauth\d*|sso|mfa|2fa|otp|challenge|checkpoint|verify|two-factor|servicelogin)(?:[/?#._-]|$)/i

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

function readOptionalBrowserUrl(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const normalized = normalizeBrowserUrl(value)
  if (!normalized || !isBrowserUrl(normalized)) {
    throw new Error(`${label} must be an https:// or http:// url.`)
  }
  return normalized
}

function readOptionalSaveAs(step: Record<string, unknown>): string | undefined {
  const raw = step['saveAs'] ?? step['save_as']
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || !SAVE_AS_RE.test(raw)) {
    throw new Error('saveAs must be a valid identifier matching /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.')
  }
  return raw
}

function readOptionalStepWaitMs(step: Record<string, unknown>): number | undefined {
  const raw = step['waitMs'] ?? step['wait_ms']
  if (raw === undefined || raw === null) return undefined
  return clampInt(raw, 0, LOCAL_BROWSER_WAIT_MS_MAX, 0)
}

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function parseScriptStep(
  rawStep: unknown,
  defaultWorld: 'main' | 'isolated',
  index: number,
): { step: LocalBrowserScriptStep; codeChars: number } {
  if (!isRecord(rawStep)) {
    throw new Error(`steps[${index}] must be a JSON object.`)
  }
  const op = typeof rawStep['op'] === 'string' ? rawStep['op'].trim().toLowerCase() : ''
  if (!op) {
    throw new Error(`steps[${index}].op is required.`)
  }
  const waitMs = readOptionalStepWaitMs(rawStep)

  switch (op) {
    case 'navigate': {
      const normalized = normalizeBrowserUrl(rawStep['url'])
      if (!normalized || !isBrowserUrl(normalized)) {
        throw new Error(`steps[${index}].url must be an https:// or http:// url.`)
      }
      return {
        step: { op: 'navigate', url: normalized, ...(waitMs !== undefined ? { waitMs } : {}) },
        codeChars: 0,
      }
    }
    case 'click': {
      const normalizedRaw =
        rawStep['doubleClick'] === undefined && typeof rawStep['double_click'] === 'boolean'
          ? { ...rawStep, doubleClick: rawStep['double_click'], action: 'click' }
          : { ...rawStep, action: 'click' }
      const interaction = readBrowserInteraction(normalizedRaw) as Extract<BrowserInteraction, { action: 'click' }>
      return {
        step: { op: 'click', interaction, ...(waitMs !== undefined ? { waitMs } : {}) },
        codeChars: 0,
      }
    }
    case 'type': {
      const interaction = readBrowserInteraction({ ...rawStep, action: 'type' }) as Extract<
        BrowserInteraction,
        { action: 'type' }
      >
      return {
        step: { op: 'type', interaction, ...(waitMs !== undefined ? { waitMs } : {}) },
        codeChars: 0,
      }
    }
    case 'press': {
      const interaction = readBrowserInteraction({ ...rawStep, action: 'press' }) as Extract<
        BrowserInteraction,
        { action: 'press' }
      >
      return {
        step: { op: 'press', key: interaction.key, ...(waitMs !== undefined ? { waitMs } : {}) },
        codeChars: 0,
      }
    }
    case 'scroll': {
      const interaction = readBrowserInteraction({ ...rawStep, action: 'scroll' }) as Extract<
        BrowserInteraction,
        { action: 'scroll' }
      >
      return {
        step: { op: 'scroll', interaction, ...(waitMs !== undefined ? { waitMs } : {}) },
        codeChars: 0,
      }
    }
    case 'wait': {
      let ms: number | undefined
      if (rawStep['ms'] !== undefined && rawStep['ms'] !== null) {
        const n =
          typeof rawStep['ms'] === 'number'
            ? rawStep['ms']
            : typeof rawStep['ms'] === 'string' && rawStep['ms'].trim()
              ? Number(rawStep['ms'])
              : NaN
        if (!Number.isFinite(n)) {
          throw new Error(`steps[${index}].ms must be a finite number.`)
        }
        ms = Math.max(0, Math.min(30_000, Math.round(n)))
      }
      const selector = optionalNonEmptyString(rawStep['selector'])
      const text = optionalNonEmptyString(rawStep['text'])
      const urlIncludes = optionalNonEmptyString(rawStep['urlIncludes'] ?? rawStep['url_includes'])
      if (ms === undefined && !selector && !text && !urlIncludes) {
        throw new Error(`steps[${index}] wait requires at least one of ms, selector, text, or urlIncludes.`)
      }
      const timeoutMs = clampInt(rawStep['timeoutMs'] ?? rawStep['timeout_ms'], 500, 60_000, 10_000)
      return {
        step: {
          op: 'wait',
          ...(ms !== undefined ? { ms } : {}),
          ...(selector ? { selector } : {}),
          ...(text ? { text } : {}),
          ...(urlIncludes ? { urlIncludes } : {}),
          timeoutMs,
        },
        codeChars: 0,
      }
    }
    case 'eval': {
      if (typeof rawStep['code'] !== 'string' || rawStep['code'].trim().length === 0) {
        throw new Error(`steps[${index}].code must be a non-empty string.`)
      }
      const world: 'main' | 'isolated' =
        rawStep['world'] === 'isolated' ? 'isolated' : rawStep['world'] === 'main' ? 'main' : defaultWorld
      const saveAs = readOptionalSaveAs(rawStep)
      return {
        step: { op: 'eval', code: rawStep['code'], world, ...(saveAs ? { saveAs } : {}) },
        codeChars: rawStep['code'].length,
      }
    }
    case 'read': {
      const saveAs = readOptionalSaveAs(rawStep)
      return {
        step: { op: 'read', ...(saveAs ? { saveAs } : {}) },
        codeChars: 0,
      }
    }
    case 'downloads': {
      const limit = clampInt(rawStep['limit'], 1, LOCAL_BROWSER_DOWNLOADS_CAP, 20)
      const saveAs = readOptionalSaveAs(rawStep)
      return {
        step: { op: 'downloads', limit, ...(saveAs ? { saveAs } : {}) },
        codeChars: 0,
      }
    }
    default:
      throw new Error(`Unsupported script step op ${JSON.stringify(op)}.`)
  }
}

function parseScriptRequest(
  raw: Record<string, unknown>,
  panelId: string | undefined,
  workspaceId: string | undefined,
): Extract<LocalBrowserActionRequest, { kind: 'script' }> {
  const url = readOptionalBrowserUrl(raw['url'], 'script url')
  const world: 'main' | 'isolated' = raw['world'] === 'isolated' ? 'isolated' : 'main'
  const show = raw['show'] === true
  const returnPage = raw['returnPage'] === true || raw['return_page'] === true
  const timeoutMs = clampInt(
    raw['timeoutMs'] ?? raw['timeout_ms'],
    1_000,
    LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_MAX,
    LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_DEFAULT,
  )

  let args: Record<string, unknown> | undefined
  if (raw['args'] !== undefined && raw['args'] !== null) {
    if (!isRecord(raw['args'])) {
      throw new Error('args must be a JSON object.')
    }
    args = raw['args']
  }

  let code: string | undefined
  let totalCodeChars = 0
  if (raw['code'] !== undefined && raw['code'] !== null) {
    if (typeof raw['code'] !== 'string') {
      throw new Error('code must be a string.')
    }
    if (raw['code'].trim().length > 0) {
      code = raw['code']
      totalCodeChars += code.length
    }
  }

  const steps: LocalBrowserScriptStep[] = []
  if (raw['steps'] !== undefined && raw['steps'] !== null) {
    if (!Array.isArray(raw['steps'])) {
      throw new Error('steps must be an array.')
    }
    if (raw['steps'].length > LOCAL_BROWSER_SCRIPT_MAX_STEPS) {
      throw new Error(`steps may not exceed ${LOCAL_BROWSER_SCRIPT_MAX_STEPS} items.`)
    }
    for (let i = 0; i < raw['steps'].length; i++) {
      const parsed = parseScriptStep(raw['steps'][i], world, i)
      steps.push(parsed.step)
      totalCodeChars += parsed.codeChars
    }
  }

  if (!code && steps.length === 0) {
    throw new Error('script requires non-empty code or non-empty steps.')
  }
  if (totalCodeChars > LOCAL_BROWSER_SCRIPT_MAX_CHARS) {
    throw new Error(`Total script code may not exceed ${LOCAL_BROWSER_SCRIPT_MAX_CHARS} characters.`)
  }

  return {
    kind: 'script',
    ...(url ? { url } : {}),
    ...(code ? { code } : {}),
    world,
    steps,
    ...(args ? { args } : {}),
    show,
    returnPage,
    timeoutMs,
    ...(panelId ? { panelId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  }
}

function parseWaitForLoginRequest(
  raw: Record<string, unknown>,
): Extract<LocalBrowserActionRequest, { kind: 'wait_for_login' }> {
  const url = readOptionalBrowserUrl(raw['url'], 'wait_for_login url')
  const targetUrlIncludes = optionalNonEmptyString(raw['targetUrlIncludes'] ?? raw['target_url_includes'])
  const leaveUrlIncludes = optionalNonEmptyString(raw['leaveUrlIncludes'] ?? raw['leave_url_includes'])
  const readySelector = optionalNonEmptyString(raw['readySelector'] ?? raw['ready_selector'])
  const readyText = optionalNonEmptyString(raw['readyText'] ?? raw['ready_text'])

  let cookieNames: string[] | undefined
  const rawCookies = raw['cookieNames'] ?? raw['cookie_names']
  if (rawCookies !== undefined && rawCookies !== null) {
    if (!Array.isArray(rawCookies)) {
      throw new Error('cookieNames must be an array of non-empty strings.')
    }
    if (rawCookies.length > 20) {
      throw new Error('cookieNames may not exceed 20 items.')
    }
    const cleaned: string[] = []
    for (const item of rawCookies) {
      const name = optionalNonEmptyString(item)
      if (!name) {
        throw new Error('cookieNames entries must be non-empty strings.')
      }
      cleaned.push(name)
    }
    if (cleaned.length > 0) cookieNames = cleaned
  }

  const rawHide = raw['hideOnSuccess'] ?? raw['hide_on_success']
  const hideOnSuccess = rawHide !== false
  const rawCheck = raw['checkBeforeShow'] ?? raw['check_before_show']
  const checkBeforeShow = rawCheck !== false
  const timeoutMs = clampInt(
    raw['timeoutMs'] ?? raw['timeout_ms'],
    5_000,
    LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_MAX,
    LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_DEFAULT,
  )
  const pollMs = clampInt(raw['pollMs'] ?? raw['poll_ms'], 250, 5_000, LOCAL_BROWSER_WAIT_LOGIN_POLL_MS_DEFAULT)

  return {
    kind: 'wait_for_login',
    ...(url ? { url } : {}),
    ...(targetUrlIncludes ? { targetUrlIncludes } : {}),
    ...(leaveUrlIncludes ? { leaveUrlIncludes } : {}),
    ...(readySelector ? { readySelector } : {}),
    ...(readyText ? { readyText } : {}),
    ...(cookieNames ? { cookieNames } : {}),
    hideOnSuccess,
    checkBeforeShow,
    timeoutMs,
    pollMs,
  }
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
 * Returns true when `url` points to a known identity provider or login/MFA/OAuth route.
 */
export function isLikelyAuthUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase()
  if (AUTH_EXACT_HOSTS.has(host)) return true
  if (host === 'okta.com' || host.endsWith('.okta.com')) return true
  if (host === 'auth0.com' || host.endsWith('.auth0.com')) return true
  if (host === 'github.com' && /^\/(?:login|sessions)(?:\/|$)/i.test(parsed.pathname)) return true
  return AUTH_PATH_RE.test(`${parsed.pathname}${parsed.hash}`)
}

function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

function truncateUtf8(str: string, maxBytes: number): string {
  let lo = 0
  let hi = Math.min(str.length, maxBytes)
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (utf8ByteLength(str.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) {
    const lastCode = str.charCodeAt(lo - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) lo--
  }
  return str.slice(0, lo)
}

/**
 * Enforces a UTF-8 JSON byte cap in main process so script outputs (`eval`, `read`, `vars`) never
 * blow past downstream transport buffers even if a page monkey-patches `JSON.stringify`.
 */
export function capScriptOutputValue(
  value: unknown,
  maxBytes = LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES,
): { value: unknown; truncated: boolean } {
  const safeMax = Math.max(64, Math.floor(maxBytes))
  if (value === undefined) return { value: null, truncated: false }
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = JSON.stringify(String(value))
  }
  if (serialized === undefined) return { value: null, truncated: false }
  if (utf8ByteLength(serialized) <= safeMax) {
    return { value, truncated: false }
  }
  return { value: truncateUtf8(serialized, safeMax), truncated: true }
}

const DOM_IS_VISIBLE_HELPER = `const isVisible = (el) => {
    if (!el || el.nodeType !== 1 || el.isConnected === false) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(el)
      : null;
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      const op = parseFloat(style.opacity || '1');
      if (!Number.isNaN(op) && op <= 0.01) return false;
    }
    if (el.offsetParent !== null && el.offsetParent !== undefined) return true;
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  };`

/**
 * Wraps user-supplied script code in an async IIFE that safely JSON-serializes its return value
 * (handling undefined, circular refs, cross-origin proxies, and DOM nodes) and caps output at `maxResultBytes`.
 */
export function buildScriptEvalWrapper(
  code: string,
  args: Record<string, unknown>,
  vars: Record<string, unknown>,
  maxResultBytes = LOCAL_BROWSER_SCRIPT_RESULT_MAX_BYTES,
): string {
  const safeMaxBytes = Math.max(64, Math.floor(maxResultBytes))
  const argsJsonStr = safeJsonLiteral(JSON.stringify(args ?? {}))
  const varsJsonStr = safeJsonLiteral(JSON.stringify(vars ?? {}))
  return `(async (__argsJson, __varsJson) => {
  const args = JSON.parse(__argsJson);
  const vars = JSON.parse(__varsJson);
  const __maxBytes = ${safeMaxBytes};
  const __utf8Bytes = (s) => {
    let b = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) b += 1;
      else if (c < 0x800) b += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { b += 4; i++; }
      else b += 3;
    }
    return b;
  };
  const __sanitize = (val, ancestors, depth) => {
    if (val === null || val === undefined) return null;
    const t = typeof val;
    if (t === 'boolean' || t === 'string') return val;
    if (t === 'number') return Number.isFinite(val) ? val : String(val);
    if (t === 'bigint') return val.toString();
    if (t === 'symbol' || t === 'function') return '[' + t + ']';
    if (depth > 20) return '[MaxDepth]';
    try {
      if (typeof window !== 'undefined' && val === window) return '[Window]';
    } catch { return '[CrossOriginObject]'; }
    let isDomNode = false;
    let nodeType = -1;
    let nodeName = '';
    try {
      if ((typeof Node !== 'undefined' && val instanceof Node) || (typeof val.nodeType === 'number' && typeof val.nodeName === 'string')) {
        isDomNode = true;
        nodeType = val.nodeType;
        nodeName = String(val.nodeName);
      }
    } catch { return '[UnreadableObject]'; }
    if (isDomNode) {
      if (nodeType === 1) {
        let tag = nodeName.toLowerCase();
        let id = '';
        try {
          tag = String(val.tagName || nodeName).toLowerCase();
          id = typeof val.id === 'string' && val.id ? '#' + val.id : '';
        } catch {}
        return '<' + tag + id + '>';
      }
      return '[' + nodeName + ']';
    }
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
    if (val instanceof RegExp) return val.toString();
    if (val instanceof Error) return { name: val.name, message: val.message };
    if (ancestors.has(val)) return '[Circular]';
    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        const arr = [];
        for (let i = 0; i < val.length; i++) {
          arr.push(__sanitize(val[i], ancestors, depth + 1));
        }
        return arr;
      }
      if (val instanceof Set) {
        const arr = [];
        for (const item of val.values()) arr.push(__sanitize(item, ancestors, depth + 1));
        return arr;
      }
      if (val instanceof Map) {
        const arr = [];
        for (const [k, v] of val.entries()) {
          arr.push([__sanitize(k, ancestors, depth + 1), __sanitize(v, ancestors, depth + 1)]);
        }
        return arr;
      }
      try {
        if (typeof val.toJSON === 'function') {
          const jsonVal = val.toJSON();
          if (jsonVal !== val) return __sanitize(jsonVal, ancestors, depth + 1);
        }
      } catch {}
      const out = Object.create(null);
      let keys = [];
      try { keys = Object.keys(val); } catch { return '[UnreadableObject]'; }
      for (const k of keys) {
        let prop;
        try { prop = val[k]; } catch {
          Object.defineProperty(out, k, { value: '[Throws]', enumerable: true, writable: true, configurable: true });
          continue;
        }
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
        Object.defineProperty(out, k, {
          value: __sanitize(prop, ancestors, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    } finally {
      ancestors.delete(val);
    }
  };
  try {
    const __val = await (async () => {
${code}
    })();
    if (__val === undefined) {
      return { __jaspersScriptOk: true, __jaspersScriptValue: null, __jaspersScriptTruncated: false };
    }
    const __sanitized = __sanitize(__val, new Set(), 0);
    const __serialized = JSON.stringify(__sanitized);
    if (__serialized === undefined) {
      return { __jaspersScriptOk: true, __jaspersScriptValue: null, __jaspersScriptTruncated: false };
    }
    if (__utf8Bytes(__serialized) <= __maxBytes) {
      return { __jaspersScriptOk: true, __jaspersScriptValue: JSON.parse(__serialized), __jaspersScriptTruncated: false };
    }
    let __lo = 0;
    let __hi = Math.min(__serialized.length, __maxBytes);
    while (__lo < __hi) {
      const __mid = (__lo + __hi + 1) >> 1;
      if (__utf8Bytes(__serialized.slice(0, __mid)) <= __maxBytes) __lo = __mid;
      else __hi = __mid - 1;
    }
    if (__lo > 0) {
      const __lastCode = __serialized.charCodeAt(__lo - 1);
      if (__lastCode >= 0xd800 && __lastCode <= 0xdbff) __lo--;
    }
    return {
      __jaspersScriptOk: true,
      __jaspersScriptValue: __serialized.slice(0, __lo),
      __jaspersScriptTruncated: true,
    };
  } catch (err) {
    const __msg = err instanceof Error ? (err.message || err.name) : String(err);
    return { __jaspersScriptOk: false, __jaspersScriptError: __msg };
  }
})(${argsJsonStr}, ${varsJsonStr})`
}

/**
 * Isolated-world script probing visible password/OTP inputs and optional ready selector/text markers.
 */
export function buildLoginProbeScript(opts: { readySelector?: string; readyText?: string }): string {
  const payload = safeJsonLiteral({
    readySelector: opts.readySelector ?? '',
    readyText: opts.readyText ?? '',
  })
  return `(() => {
  const opts = ${payload};
  if (typeof document === 'undefined' || !document.documentElement) {
    return { hasPasswordInput: false, hasOtpInput: false, readySelectorMatched: false, readyTextMatched: false };
  }
  ${DOM_IS_VISIBLE_HELPER}

  let hasPasswordInput = false;
  let hasOtpInput = false;
  const otpRe = /\\b(?:otp|totp|2fa|mfa|passcode|one[-_\\s]?time|verification[-_\\s]?code|security[-_\\s]?code|auth[-_\\s]?code)\\b/i;

  for (const el of Array.from(document.querySelectorAll('input'))) {
    if (el.disabled || !isVisible(el)) continue;
    const type = String(el.type || 'text').toLowerCase();
    if (type === 'password') {
      hasPasswordInput = true;
      continue;
    }
    if (['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(type)) continue;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase().trim();
    if (ac === 'one-time-code') {
      hasOtpInput = true;
      continue;
    }
    const hints = [
      el.getAttribute('name') || '',
      el.getAttribute('id') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
    ].join(' ');
    if (otpRe.test(hints)) {
      hasOtpInput = true;
    }
  }

  let readySelectorMatched = false;
  if (opts.readySelector) {
    try {
      readySelectorMatched = Array.from(document.querySelectorAll(opts.readySelector)).some((el) => isVisible(el));
    } catch {
      readySelectorMatched = false;
    }
  }

  let readyTextMatched = false;
  if (opts.readyText && document.body) {
    const bodyText = String(document.body.innerText || document.body.textContent || '');
    readyTextMatched = bodyText.toLowerCase().includes(opts.readyText.toLowerCase());
  }

  return { hasPasswordInput, hasOtpInput, readySelectorMatched, readyTextMatched };
})()`
}

/**
 * Isolated-world script for `script` `wait` steps checking visible CSS selector and/or body text.
 */
export function buildScriptWaitProbeScript(opts: { selector?: string; text?: string }): string {
  const payload = safeJsonLiteral({
    selector: opts.selector ?? '',
    text: opts.text ?? '',
  })
  return `(() => {
  const opts = ${payload};
  if (typeof document === 'undefined' || !document.documentElement) {
    return { selectorMatched: false, textMatched: false };
  }
  ${DOM_IS_VISIBLE_HELPER}
  let selectorMatched = !opts.selector;
  if (opts.selector) {
    try {
      selectorMatched = Array.from(document.querySelectorAll(opts.selector)).some((el) => isVisible(el));
    } catch {
      selectorMatched = false;
    }
  }
  let textMatched = !opts.text;
  if (opts.text && document.body) {
    const bodyText = String(document.body.innerText || document.body.textContent || '');
    textMatched = bodyText.toLowerCase().includes(opts.text.toLowerCase());
  }
  return { selectorMatched, textMatched };
})()`
}

/**
 * Pure state-machine evaluator determining whether a browser tab has completed sign-in relative to
 * its pre-login baseline and optional caller predicates.
 */
export function evaluateLoginProgress(
  baseline: LoginBaseline,
  sample: LoginProbeSample,
  predicate: LoginPredicate,
): LoginEvaluation {
  if (sample.loading) {
    return { signedIn: false, waitingReason: 'loading' }
  }
  if (!sample.url || !/^https?:\/\//i.test(sample.url)) {
    return { signedIn: false, waitingReason: 'no_url' }
  }

  const hasTargetUrl = Boolean(predicate.targetUrlIncludes)
  const hasLeaveUrl = Boolean(predicate.leaveUrlIncludes)
  const hasReadySelector = Boolean(predicate.readySelector)
  const hasReadyText = Boolean(predicate.readyText)
  const hasCookies = Boolean(predicate.cookieNames && predicate.cookieNames.length > 0)
  const hasExplicit = hasTargetUrl || hasLeaveUrl || hasReadySelector || hasReadyText || hasCookies

  if (hasExplicit) {
    if (hasTargetUrl && !sample.url.toLowerCase().includes(predicate.targetUrlIncludes!.toLowerCase())) {
      return { signedIn: false, waitingReason: 'target_url_mismatch' }
    }
    if (hasLeaveUrl && sample.url.toLowerCase().includes(predicate.leaveUrlIncludes!.toLowerCase())) {
      return { signedIn: false, waitingReason: 'still_on_leave_url' }
    }
    if (hasReadySelector && sample.readySelectorMatched !== true) {
      return { signedIn: false, waitingReason: 'ready_selector_missing' }
    }
    if (hasReadyText && sample.readyTextMatched !== true) {
      return { signedIn: false, waitingReason: 'ready_text_missing' }
    }
    if (hasCookies) {
      const present = new Set(sample.cookieNamesPresent)
      if (!predicate.cookieNames!.every((name) => present.has(name))) {
        return { signedIn: false, waitingReason: 'missing_cookies' }
      }
    }

    const targetExplicitlyAuth =
      hasTargetUrl &&
      (isLikelyAuthUrl(predicate.targetUrlIncludes!) || AUTH_TOKEN_RE.test(predicate.targetUrlIncludes!))
    const hasContentOrCookieMatch = hasReadySelector || hasReadyText || hasCookies
    if (!targetExplicitlyAuth && !hasContentOrCookieMatch && isLikelyAuthUrl(sample.url)) {
      return { signedIn: false, waitingReason: 'auth_url' }
    }
    if (!hasContentOrCookieMatch && (sample.hasPasswordInput || sample.hasOtpInput)) {
      return { signedIn: false, waitingReason: 'login_form_visible' }
    }
    return { signedIn: true, reason: 'matched_explicit_predicate' }
  }

  if (isLikelyAuthUrl(sample.url)) {
    return { signedIn: false, waitingReason: 'auth_url' }
  }
  if (sample.hasPasswordInput || sample.hasOtpInput) {
    return { signedIn: false, waitingReason: 'login_form_visible' }
  }
  if (baseline.isAuthUrl || baseline.sawAuthFlow) {
    return { signedIn: true, reason: 'left_auth_url' }
  }
  if (
    (baseline.hasPasswordInput || baseline.hasOtpInput || baseline.sawLoginForm) &&
    (sample.url !== baseline.url || sample.cookieFingerprint !== baseline.cookieFingerprint)
  ) {
    return { signedIn: true, reason: 'login_form_cleared' }
  }
  if (sample.url !== baseline.url && sample.cookieFingerprint !== baseline.cookieFingerprint) {
    return { signedIn: true, reason: 'url_and_cookies_changed' }
  }
  return { signedIn: false, waitingReason: 'awaiting_transition' }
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
  if (rawAction === 'script' || rawAction === 'run_script' || rawAction === 'eval') {
    return parseScriptRequest(raw, panelId, workspaceId)
  }
  if (rawAction === 'wait_for_login' || rawAction === 'wait_for_signin' || rawAction === 'wait_for_auth') {
    return parseWaitForLoginRequest(raw)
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
