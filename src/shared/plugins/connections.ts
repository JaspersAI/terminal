// A connection says where an MCP server is and what it needs to be reached: a command to run, or a
// URL to post to, plus the credentials the user has to supply once, written as ${secret:KEY}. It is
// declared in a plugin's own code, so every rule it breaks is named back at its author. What is pure
// lives here: checking one declaration, resolving its secrets, the tools it offers, and where a
// secret request stands. Holding them, sealing the values, and connecting are main's. No Node or DOM
// imports.

import { serviceUrl } from '../app/jaspers.ts'
import { messageOf } from '../rpc.ts'
import type { ConnectionInfo } from '../state'
import { isPluginId } from './id.ts'

/** An MCP server as a plugin declares it, checked. Its id and its secrets are the plugin's, not its own. */
export interface Connection {
  /** stdio: the program, then its arguments. Never ${secret:KEY}: argv is readable by every process. */
  command?: string[]
  /** stdio: as written, relative to the plugin's folder. Main resolves it. */
  cwd?: string
  /** http: a streamable HTTP endpoint. */
  url?: string
  auth: 'none' | 'bearer' | 'oauth'
  /** http only. Values may hold ${secret:KEY}. */
  headers: Record<string, string>
  /** stdio only. Values may hold ${secret:KEY}. */
  env: Record<string, string>
  /** Only these of the server's tools are offered, to the model and to every caller. Absent means all of them. */
  tools?: string[]
  /** The plugin's own server: the assistant is never offered its tools. */
  internal?: boolean
}

const REFERENCE = /\$\{secret:([^}]*)\}/g
const AUTHS = ['none', 'bearer', 'oauth'] as const

/**
 * Local connection URL overrides from `JASPERS_CONNECTION_URLS`: a JSON object mapping `<plugin>/<name>`
 * connection ids to `http:` or `https:` URLs without trailing slashes. Empty when unset. Anything
 * malformed is refused at startup rather than ignored.
 */
export function connectionUrls(env: string | undefined): Record<string, string> {
  const given = env?.trim()
  if (!given) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(given)
  } catch {
    throw new Error(`JASPERS_CONNECTION_URLS is not valid JSON: ${given}`)
  }
  if (!isRecord(parsed)) throw new Error(`JASPERS_CONNECTION_URLS is not a JSON object: ${given}`)
  const out: Record<string, string> = {}
  for (const [id, raw] of Object.entries(parsed)) {
    const parts = id.split('/')
    const [plugin, name] = parts
    if (parts.length !== 2 || !plugin || !name || !isPluginId(plugin) || !isPluginId(name)) {
      throw new Error(`JASPERS_CONNECTION_URLS key ${id} is not <plugin>/<name>`)
    }
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error(`JASPERS_CONNECTION_URLS[${id}] is not a URL: ${String(raw)}`)
    }
    out[id] = serviceUrl(`JASPERS_CONNECTION_URLS[${id}]`, raw, '')
  }
  return out
}

/**
 * A connection with its URL swapped when `JASPERS_CONNECTION_URLS` names its `<plugin>/<name>` id,
 * and the startup log line for the swap.
 */
export function withConnectionUrl(
  id: string,
  spec: Connection,
  urls: Record<string, string>,
): { spec: Connection; log: string | null } {
  if (!Object.hasOwn(urls, id)) return { spec, log: null }
  const url = urls[id]!
  const { command: _command, cwd: _cwd, env: _env, ...rest } = spec
  return {
    spec: { ...rest, env: {}, url },
    log: `[connections] ${id} overridden (JASPERS_CONNECTION_URLS)`,
  }
}

/**
 * One declaration into one connection, or a throw naming the connection and the rule it broke. The
 * message is what the plugin's author sees, in the tree and in the prompt.
 */
export function checkConnection(value: unknown, id: string): Connection {
  const fail = (why: string): never => {
    throw new Error(`Connection ${id}: ${why}`)
  }
  if (!isRecord(value) || value['kind'] !== 'connection') fail('has to come from defineConnection.')
  const raw = value as Record<string, unknown>
  const command = raw.command === undefined ? undefined : asCommand(raw.command, fail)
  const url = raw.url === undefined ? undefined : asUrl(raw.url, fail)
  if ((command === undefined) === (url === undefined)) fail('give exactly one of command or url.')
  const auth =
    raw.auth === undefined ? 'none' : (AUTHS.find((a) => a === raw.auth) ?? fail(`auth is one of ${AUTHS.join(', ')}.`))
  if (auth === 'oauth' && !url) fail('oauth needs url: it is a browser flow against an http server.')
  // A field the transport ignores is a typo with consequences. A stdio connection written with a key
  // in `headers` validates, asks the user for the key, seals it, connects, and never sends it; the
  // author sees an unauthorized server and nothing saying why. Say it here, where they can read it.
  if (command) {
    if (given(raw.headers)) fail('headers are http only; a stdio server takes what it needs in env.')
  } else {
    if (given(raw.env)) fail('env is stdio only; an http server takes what it needs in headers or in the url.')
    if (given(raw.cwd)) fail('cwd is stdio only: an http connection runs no program of its own.')
  }
  // A value substituted into a command becomes process argv, which every user on the machine can
  // read with ps. No redaction reaches that, so the reference is refused rather than filled in.
  for (const part of command ?? []) {
    for (const key of refsIn(part))
      fail(`command cannot hold \${secret:${key}}: a command line is public. Pass it in env instead.`)
  }
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') fail("cwd is a path, relative to the plugin's folder.")
  const tools = raw.tools === undefined || raw.tools === null ? undefined : asTools(raw.tools, fail)
  if (raw.internal !== undefined && typeof raw.internal !== 'boolean') fail('internal is true or false.')
  return {
    ...(command ? { command, ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}) } : {}),
    ...(url ? { url } : {}),
    auth,
    headers: asStrings(raw.headers, 'headers', fail),
    env: asStrings(raw.env, 'env', fail),
    ...(tools ? { tools } : {}),
    ...(raw.internal === true ? { internal: true } : {}),
  }
}

/** Every secret key the connection refers to, wherever it is written. */
export function secretRefs(connection: Connection): string[] {
  const keys = new Set<string>()
  for (const text of texts(connection)) for (const key of refsIn(text)) keys.add(key)
  return [...keys]
}

/** The keys one string refers to, in the order they are written. */
function refsIn(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map(([, key]) => key ?? '')
}

/**
 * The connection with every ${secret:KEY} replaced, or the keys it refers to that still have no
 * value. By reference: the declaration is the plugin's, and a key the plugin declares for something
 * else is not this connection's to wait for. Missing is `undefined`, the same test `missingOf` in
 * main makes, so a connection can never read needs-secret with nothing named as missing.
 * `command` is filled in too, though `checkConnection` refuses a reference there: nothing reaches it.
 */
export function resolveSecrets<T extends Connection>(
  connection: T,
  values: Record<string, string>,
): { missing: string[] } | { connection: T } {
  const missing = secretRefs(connection).filter((key) => values[key] === undefined)
  if (missing.length > 0) return { missing }
  const fill = (text: string): string => text.replace(REFERENCE, (whole, key: string) => values[key] ?? whole)
  return {
    connection: {
      ...connection,
      ...(connection.url ? { url: fill(connection.url) } : {}),
      ...(connection.command ? { command: connection.command.map(fill) } : {}),
      headers: mapValues(connection.headers, fill),
      env: mapValues(connection.env, fill),
    },
  }
}

/**
 * A bearer token saved in the plugin's secrets (`token`) that an OAuth connection can use when the
 * plugin migrated from `auth: 'bearer'` (`${secret:token}`) to Jaspers sign-in (`auth: 'oauth'`).
 */
export function savedBearerToken(connection: Connection, values: Record<string, string>): string | null {
  if (connection.auth !== 'oauth') return null
  if (Object.keys(connection.headers).some((key) => key.toLowerCase() === 'authorization')) return null
  const token = values['token']?.trim()
  return token ? token : null
}

/**
 * The tools a connection offers: what the server listed, cut to the `tools` the declaration names
 * when it names any. `missing` is what it named that the server did not list, so a misspelling is
 * told, not silently dropped.
 */
export function offeredTools<T extends { name: string }>(
  connection: Connection,
  listed: T[],
): { tools: T[]; missing: string[] } {
  if (!connection.tools) return { tools: listed, missing: [] }
  const wanted = new Set(connection.tools)
  const names = new Set(listed.map((t) => t.name))
  return {
    tools: listed.filter((t) => wanted.has(t.name)),
    missing: connection.tools.filter((name) => !names.has(name)),
  }
}

/** Whether a call may reach this tool: every tool while the connection names none, otherwise only those. */
export function offersTool(connection: Connection, tool: string): boolean {
  return !connection.tools || connection.tools.includes(tool)
}

const AUTH_FAILURE = /\b(?:401|403)\b|unauthoriz|forbidden|insufficient_scope/i
const OFFLINE_OR_SLEEP_FAILURE =
  /\b(?:enotfound|eai_again|eai_fail|enetunreach|ehostunreach|enetdown|eaddrnotavail|err_internet_disconnected|while the computer is sleeping or waking)\b|^(?:no internet connection|connection issue) — /i
const STALE_HTTP_SESSION =
  /error posting to endpoint|failed to open sse stream|sse stream disconnected|session (?:not found|expired|id)|(?:invalid|missing|unknown|no valid) session|mcp-session-id|not initialized|fetch failed|socket hang up|econnreset|econnrefused/i

/**
 * Whether an error from a call on a connection means an HTTP session or transport died under it and
 * the connection should be established again. Auth refusals (401/403/OAuth), offline DNS/network or
 * sleep/wake errors, and ordinary tool errors are left alone; stdio connections have no HTTP session
 * to renew.
 */
export function isStaleHttpSession(err: unknown, connection: Connection): boolean {
  if (!connection.url || !(err instanceof Error)) return false
  if (
    err.name === 'AbortError' ||
    err.name === 'UnauthorizedError' ||
    err.name === 'SignedOutError' ||
    err.name === 'RefusedError'
  ) {
    return false
  }
  const code = (err as { code?: unknown }).code
  const message = messageOf(err)
  if (code === 401 || code === 403 || AUTH_FAILURE.test(message) || OFFLINE_OR_SLEEP_FAILURE.test(message)) return false
  if (err instanceof TypeError) return true
  if (typeof code === 'number' && (code === 400 || code === 404 || (code >= 500 && code < 600))) return true
  return STALE_HTTP_SESSION.test(message)
}

/**
 * Whether a connection attempt should publish `status: 'connecting'` before the handshake finishes.
 * A ready connection stays ready while reconnecting transparently, and an errored connection stays in
 * error during automatic retries (`retry > 0`) so failed probes do not cycle status between `error`
 * and `connecting`.
 */
export function shouldPublishConnecting(status: ConnectionInfo['status'] | undefined, retry: number): boolean {
  return status !== 'ready' && (retry === 0 || status !== 'error')
}

/**
 * Whether an on-demand call or page read on an errored connection may trigger a new reconnect
 * attempt now: only when awake, outside the post-wake grace window, on a retryable failure
 * (`nextRetry !== undefined`), and after the minimum retry cooldown has elapsed since `lastFailedAt`.
 */
export function shouldReconnectOnCall(state: {
  sleeping: boolean
  inWakeGrace: boolean
  nextRetry: number | undefined
  lastFailedAt: number | null
  now: number
  cooldownMs: number
}): boolean {
  if (state.sleeping || state.inWakeGrace) return false
  if (state.nextRetry === undefined) return false
  return state.lastFailedAt === null || state.now - state.lastFailedAt >= state.cooldownMs
}

const HTTP_STATUS_IN_MESSAGE = /\b(?:HTTP\s+|status(?:\s+code)?\s*[:=]?\s*)(\d{3})\b/i
/** Status codes where a server explicitly says the endpoint is gone or the client must upgrade. */
const IMMEDIATE_RETIRED_STATUSES = new Set([410, 426])
/** Status codes typical of removed routes or decommissioned origins (Cloudflare 521-523/530, 502, 404). */
const UNREACHABLE_ENDPOINT_STATUSES = new Set([404, 502, 521, 522, 523, 530])
/**
 * When a Jaspers endpoint is unreachable and an app or plugin update is already waiting, stop
 * retrying after this many 0-based attempts (~45 s) rather than looping through the full ladder.
 */
const UPDATE_WAITING_STOP_RETRY = 2

/** Extracts an HTTP status code (100-599) from an error's numeric `code` or `HTTP <n>` / `status <n>` text. */
export function httpStatusOf(err: unknown, message: string): number | null {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code < 600) return code
  }
  const match = HTTP_STATUS_IN_MESSAGE.exec(message)
  if (!match) return null
  const code = Number(match[1])
  return code >= 100 && code < 600 ? code : null
}

/** Whether a connection URL points at a Jaspers-hosted domain (`jsprai.com` or `*.jsprai.com`). */
export function isJaspersEndpoint(url: string | undefined): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === 'jsprai.com' || host.endsWith('.jsprai.com')
  } catch {
    return false
  }
}

export interface ConnectionFailureInput {
  /** The connection's HTTP URL, when transport is http; undefined for stdio. */
  url?: string
  /** The owning plugin's id, for user-facing wording. */
  plugin: string
  /** Redacted error message from the failed attempt. */
  message: string
  /** HTTP status code extracted from the failure, if any. */
  statusCode: number | null
  /** 0-based retry index of the attempt that just failed. */
  retry: number
  /** Number of automatic background retry steps in the backoff ladder. */
  maxRetries: number
  /** Newer app version downloading or staged, if any. */
  appUpdateAvailable?: string | null
  /** Whether a staged app update is ready to install on restart. */
  appUpdateReady?: boolean
  /** Newer version of the owning plugin waiting to be installed, if any. */
  pluginUpdateAvailable?: string | null
}

export interface ConnectionFailureDecision {
  /** Whether main should arm another automatic background retry timer. */
  retry: boolean
  /** Whether the failure signals a retired/unsupported endpoint requiring an update. */
  updateRequired: boolean
  /** User-facing error text stored on `ConnectionInfo.error`. */
  message: string
}

/**
 * Decides whether a failed MCP connection attempt should retry in the background or stop and
 * prompt the user to update. Explicit `410 Gone` / `426 Upgrade Required` responses stop
 * immediately; persistent unreachable-origin errors (`404`, `502`, `521`-`523`, `530`) stop once
 * the backoff ladder is exhausted (or sooner when an app/plugin update is already waiting on a
 * Jaspers endpoint) instead of looping every 5 minutes indefinitely.
 */
export function connectionFailureDecision(input: ConnectionFailureInput): ConnectionFailureDecision {
  if (!input.url) return { retry: true, updateRequired: false, message: input.message }
  const code = input.statusCode
  if (code !== null && IMMEDIATE_RETIRED_STATUSES.has(code)) {
    return { retry: false, updateRequired: true, message: retiredEndpointMessage(input) }
  }
  if (code !== null && UNREACHABLE_ENDPOINT_STATUSES.has(code)) {
    const jaspers = isJaspersEndpoint(input.url)
    const updateWaiting = Boolean(input.appUpdateAvailable) || Boolean(input.pluginUpdateAvailable)
    if (jaspers && updateWaiting && input.retry >= UPDATE_WAITING_STOP_RETRY) {
      return { retry: false, updateRequired: true, message: retiredEndpointMessage(input) }
    }
    if (input.retry >= input.maxRetries) {
      if (jaspers || updateWaiting) {
        return { retry: false, updateRequired: true, message: retiredEndpointMessage(input) }
      }
      return {
        retry: false,
        updateRequired: false,
        message: `${input.message.replace(/\s+$/, '')} Automatic retries paused — click Reconnect when the server is back.`,
      }
    }
  }
  return { retry: true, updateRequired: false, message: input.message }
}

/** Clear user-facing guidance when a connection hits a retired or unsupported endpoint. */
export function retiredEndpointMessage(
  input: Pick<ConnectionFailureInput, 'plugin' | 'appUpdateAvailable' | 'appUpdateReady' | 'pluginUpdateAvailable'>,
): string {
  const { plugin, appUpdateAvailable, appUpdateReady, pluginUpdateAvailable } = input
  if (appUpdateReady && appUpdateAvailable && pluginUpdateAvailable) {
    return `This endpoint is no longer reachable. Restart to update Jaspers to ${appUpdateAvailable}, or update the ${plugin} plugin to ${pluginUpdateAvailable} in Settings > Plugins.`
  }
  if (appUpdateReady && appUpdateAvailable) {
    return `This endpoint is no longer reachable. Restart to update Jaspers to ${appUpdateAvailable}.`
  }
  if (pluginUpdateAvailable) {
    return `This endpoint is no longer reachable. Update the ${plugin} plugin to ${pluginUpdateAvailable} in Settings > Plugins.`
  }
  if (appUpdateAvailable) {
    return `This endpoint is no longer reachable. Jaspers ${appUpdateAvailable} is downloading — restart once it is ready.`
  }
  return `This endpoint is no longer supported or has moved. Update Jaspers Terminal or the ${plugin} plugin, then reconnect.`
}

function texts(connection: Connection): string[] {
  return [
    ...(connection.url ? [connection.url] : []),
    ...(connection.command ?? []),
    ...Object.entries(connection.headers).flat(),
    ...Object.entries(connection.env).flat(),
  ]
}

type Fail = (why: string) => never

function asCommand(value: unknown, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((part) => typeof part !== 'string')) {
    fail('command is a list of strings, the program then its arguments.')
  }
  return value as string[]
}

function asUrl(value: unknown, fail: Fail): string {
  if (typeof value !== 'string') fail('url is a string.')
  // The secret is filled in later, so check the shape of what is left around it.
  const probe = (value as string).replace(REFERENCE, 'x')
  let protocol: string
  try {
    protocol = new URL(probe).protocol
  } catch {
    fail(`url ${String(value)} is not a URL.`)
  }
  // Checked outside the try: fail() throws, and inside the try that throw would land back in the catch above.
  if (protocol !== 'http:' && protocol !== 'https:') fail('url is http or https.')
  return value as string
}

function asTools(value: unknown, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((name) => typeof name !== 'string' || name === '')) {
    fail('tools is a list of at least one tool name.')
  }
  const names = value as string[]
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) fail(`tool ${name} is listed twice.`)
    seen.add(name)
  }
  return names
}

function asStrings(value: unknown, field: string, fail: Fail): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) fail(`${field} is a mapping of names to strings.`)
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') fail(`${field}.${key} is a string.`)
    out[key] = entry
  }
  return out
}

function mapValues(record: Record<string, string>, fn: (value: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, fn(value)]))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a field was written at all. Null counts as left out, the way `asStrings` reads it. */
function given(value: unknown): boolean {
  return value !== undefined && value !== null
}

export type SecretProgress =
  | { kind: 'waiting' }
  | { kind: 'cancelled' }
  | {
      kind: 'settled'
      connections: { id: string; status: ConnectionInfo['status']; error: string | null; tools: string[] }[]
    }

/**
 * Where a secret the assistant asked for stands, so its tool call can wait for the answer and then
 * carry on with the request. `connections` are the plugin's connections that refer to the key, or
 * null when the plugin is gone. Closed with nothing saved is a cancel. Saved, it waits for every
 * connection to catch up: `connecting`, or a `needs-secret` that still lists this key, is the moment
 * before the reconnect has published. Then each one's outcome.
 */
export function secretProgress(
  now: { requestOpen: boolean; saved: boolean; connections: ConnectionInfo[] | null },
  key: string,
): SecretProgress {
  const { connections } = now
  if (connections === null) return { kind: 'cancelled' }
  if (!now.saved) return now.requestOpen ? { kind: 'waiting' } : { kind: 'cancelled' }
  if (connections.some((c) => c.status === 'connecting' || (c.status === 'needs-secret' && c.missing.includes(key))))
    return { kind: 'waiting' }
  return {
    kind: 'settled',
    connections: connections.map((c) => ({
      id: c.id,
      status: c.status,
      error: c.error,
      tools: c.internal ? [] : c.tools.map((t) => t.name),
    })),
  }
}
