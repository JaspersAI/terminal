import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { formatFetchFailure, formatStreamDropFailure } from '../../shared/llm/connectivity.ts'
import { retryAfter, SLEEP_INTERRUPTED_MESSAGE, STALLED_TURN_MS } from '../../shared/llm/limits.ts'
import type { Provider } from '../../shared/llm/providers'
import { SSE_DONE, sseFrames, sseTail } from '../../shared/llm/sse.ts'
import { messageOf } from '../../shared/rpc.ts'
import { WAKE_GRACE_MS } from '../../shared/tasks/tasks.ts'
import { isConnectionDrop, RESET_RETRIES } from './wire.ts'

/**
 * Who a request is to and how it leaves: the provider, for the words of an error, and the fetch it
 * goes out through, which sends as the Jaspers account for the Jaspers provider and plainly for
 * every other. A provider's config is one.
 */
export interface Wire {
  provider: Provider
  fetch: FetchLike
}

/**
 * A request to a provider that failed. The message is what the user reads; the status and the wait
 * are for a caller deciding whether to try again, which should not have to read them back out of words.
 */
export class ProviderError extends Error {
  /** The HTTP status, or null when the request never got an answer. */
  readonly status: number | null
  /** How long the provider asked to be left alone, from `retry-after`. */
  readonly retryAfterMs: number | null
  /** True when a streamed socket dropped after tool-call generation had already begun. */
  readonly afterToolCall: boolean
  /** Single-attempt elapsed duration when thrown from `request.ts`, preventing cumulative retries from faking a stall. */
  readonly attemptMs: number | undefined

  constructor(
    message: string,
    status: number | null = null,
    retryAfterMs: number | null = null,
    afterToolCall = false,
    attemptMs?: number,
  ) {
    super(message)
    this.name = 'ProviderError'
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.afterToolCall = afterToolCall
    this.attemptMs = attemptMs
  }
}

/** POST to a provider and parse the JSON reply. Errors name the provider and carry whatever detail the response gave. */
export async function post<T>(
  { provider, fetch }: Wire,
  url: string,
  headers: Record<string, string>,
  body: string | Blob | FormData,
  timeoutMs = QUIET_MS,
  signal?: AbortSignal,
): Promise<T> {
  const sleep = new AbortController()
  const onSleep = (): void => sleep.abort(new Error(SLEEP_INTERRUPTED_MESSAGE))
  inFlight.add(onSleep)
  try {
    for (let reset = 0; ; reset++) {
      const attemptBegan = Date.now()
      let response: Response
      const limit = AbortSignal.timeout(timeoutMs)
      const requestSignal = AbortSignal.any(signal ? [limit, sleep.signal, signal] : [limit, sleep.signal])
      const requestHeaders = reset > 0 ? { ...headers, connection: 'close' } : headers
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: requestHeaders,
          body,
          signal: requestSignal,
        })
      } catch (err) {
        const online = isLlmOnline()
        if (
          !requestSignal.aborted &&
          Date.now() - attemptBegan < STALLED_TURN_MS &&
          reset < RESET_RETRIES &&
          online &&
          isConnectionDrop(new Error(messageOf(err)))
        ) {
          continue
        }
        throw new ProviderError(formatFetchFailure(provider.name, err, url, online))
      }
      if (!response.ok) throw await refused(provider, response)
      let text: string
      try {
        text = await response.text()
      } catch (err) {
        const online = isLlmOnline()
        if (
          !requestSignal.aborted &&
          Date.now() - attemptBegan < STALLED_TURN_MS &&
          reset < RESET_RETRIES &&
          online &&
          isConnectionDrop(new Error(messageOf(err)))
        ) {
          continue
        }
        throw new ProviderError(formatStreamDropFailure(provider.name, err, url, online))
      }
      try {
        return JSON.parse(text) as T
      } catch {
        throw new ProviderError(`${provider.name} returned something other than JSON.`, response.status)
      }
    }
  } finally {
    inFlight.delete(onSleep)
  }
}

const TIMEOUT_STATUS = new Set([408, 504, 522, 524])

/** A response that was not a success, as the error it is thrown as. */
async function refused(provider: Provider, response: Response): Promise<ProviderError> {
  const text = await response.text().catch(() => '')
  // Cloudflare attaches Retry-After: 120 to its 522/524 origin timeout error pages; a gateway or
  // request timeout is not a provider rate-limit backoff.
  const retryAfterMs = TIMEOUT_STATUS.has(response.status)
    ? null
    : retryAfter(response.headers.get('retry-after'), Date.now())
  return new ProviderError(
    `${provider.name} returned ${response.status}: ${detail(text, response.status, response.statusText)}`,
    response.status,
    retryAfterMs,
  )
}

const STATUS_DETAIL: Readonly<Record<number, string>> = {
  408: 'timed out',
  429: 'rate limited',
  500: 'server error',
  502: 'bad gateway',
  503: 'unavailable',
  504: 'timed out',
  520: 'unreachable',
  521: 'unreachable',
  522: 'timed out',
  523: 'unreachable',
  524: 'timed out',
  525: 'unreachable',
  526: 'unreachable',
  529: 'overloaded',
  530: 'unreachable',
}

function detail(text: string, status: number, statusText = ''): string {
  try {
    const raw: unknown = JSON.parse(text)
    const parsed = (Array.isArray(raw) ? raw[0] : raw) as
      | { error?: { message?: string } | string; message?: string; type?: string; title?: string; detail?: string }
      | undefined
    const message = typeof parsed?.error === 'string' ? parsed.error : (parsed?.error?.message ?? parsed?.message)
    if (typeof message === 'string' && message.trim() && !/^\s*</.test(message)) return message.trim()
    // Cloudflare answers non-HTML 5xx errors with RFC 9457 JSON (`{ type, title, status, detail }`).
    if (typeof parsed?.type === 'string' && /cloudflare\.com/i.test(parsed.type) && STATUS_DETAIL[status]) {
      return STATUS_DETAIL[status]
    }
    const rfcDetail = typeof parsed?.detail === 'string' ? parsed.detail : parsed?.title
    if (typeof rfcDetail === 'string' && rfcDetail.trim() && !/^\s*</.test(rfcDetail)) return rfcDetail.trim()
  } catch {
    // not JSON; fall through to the raw text
  }
  const trimmed = text.trim()
  // Cloudflare and nginx answer their own timeouts and limits with an HTML error page, which is not worth quoting.
  if (trimmed && !trimmed.startsWith('<') && !/<(!doctype|html|head|body)\b/i.test(trimmed)) {
    return trimmed.slice(0, 200)
  }
  if (STATUS_DETAIL[status]) return STATUS_DETAIL[status]
  const phrase = statusText.trim()
  if (phrase && phrase.toLowerCase() !== 'unknown') return phrase.toLowerCase()
  return status >= 500 ? 'server error' : 'no details'
}

/**
 * How long a stream may go without a `data:` frame, before its first or between two, before it is
 * given up on. Mid-stream silence is no shorter: a provider without eager tool-input streaming sends
 * nothing while it writes a whole tool call, and a builder's call at its 16,000-token cap took 220 s.
 */
export const QUIET_MS = 300_000

const inFlight = new Set<() => void>()
const wakeListeners = new Set<() => void>()
let sleeping = false
let wakeUntil = 0
let onlineCheck: () => boolean = () => true

/** Wires the OS network-reachability probe (`net.isOnline()` in Electron main; defaults to `true` in Node tests). */
export function setOnlineCheck(check: () => boolean): void {
  onlineCheck = check
}

export function isLlmOnline(): boolean {
  try {
    return onlineCheck()
  } catch {
    return true
  }
}

function abortInFlight(): void {
  for (const abort of [...inFlight]) abort()
}

function notifyWakeListeners(): void {
  for (const listener of [...wakeListeners]) listener()
}

/** Aborts in-flight provider streams when the machine suspends so dead sockets do not hang across sleep. */
export function suspendLlm(): void {
  sleeping = true
  abortInFlight()
  notifyWakeListeners()
}

/** Aborts pre-sleep provider streams on wake and holds off retries until `graceMs` has elapsed. */
export function wakeLlm(graceMs = WAKE_GRACE_MS): void {
  sleeping = false
  wakeUntil = Date.now() + Math.max(0, graceMs)
  abortInFlight()
  notifyWakeListeners()
}

export function isLlmSleeping(): boolean {
  return sleeping
}

/** Waits while the machine is sleeping or inside the post-wake network grace window. */
export function waitUntilLlmAwake(signal?: AbortSignal): Promise<void> {
  if (!sleeping && Date.now() >= wakeUntil) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const cleanup = (): void => {
      clearTimeout(timer)
      wakeListeners.delete(check)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(signal?.reason ?? new Error('Aborted'))
    }
    const check = (): void => {
      clearTimeout(timer)
      if (sleeping) return
      const remaining = wakeUntil - Date.now()
      if (remaining <= 0) {
        cleanup()
        resolve()
        return
      }
      timer = setTimeout(check, remaining)
    }
    wakeListeners.add(check)
    signal?.addEventListener('abort', onAbort, { once: true })
    check()
  })
}

/**
 * POST to a provider and read back a server-sent event stream, one payload at a time. The errors are
 * the same shape as `post`'s, since the failure a caller has to explain is the same one: a provider
 * that refused, with whatever it said about why.
 *
 * The limit is on the silence between `data:` pieces, not on the whole stream, which is the point of
 * streaming a long reply: a model that thinks for ten minutes and says so as it goes is working, and
 * one that has sent no `data:` frame for five minutes, before starting or part way, is not, even if a
 * proxy sends keep-alive comments. A caller that stops reading (a `break`, or an error thrown at it)
 * cancels the body.
 */
export async function* sse(
  { provider, fetch }: Wire,
  url: string,
  headers: Record<string, string>,
  body: string,
  quietMs = QUIET_MS,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const quiet = new AbortController()
  const onSleep = (): void => quiet.abort(new Error(SLEEP_INTERRUPTED_MESSAGE))
  inFlight.add(onSleep)
  let timer: NodeJS.Timeout | undefined
  let currentLimit = quietMs
  let heardAt = Date.now()
  let lastTick = heardAt
  const heard = (limitMs = currentLimit): void => {
    currentLimit = limitMs
    heardAt = Date.now()
    lastTick = heardAt
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (Date.now() - heardAt >= currentLimit + WAKE_GRACE_MS) {
        if (!sleeping) wakeLlm()
        quiet.abort(new Error(SLEEP_INTERRUPTED_MESSAGE))
        return
      }
      quiet.abort(new Error(`nothing arrived for ${Math.round(currentLimit / 1000)} s`))
    }, currentLimit)
  }
  heard(quietMs)
  const watch =
    quietMs > WAKE_GRACE_MS
      ? setInterval(() => {
          const now = Date.now()
          if (now - lastTick >= WAKE_GRACE_MS || now - heardAt >= currentLimit + WAKE_GRACE_MS) {
            if (!sleeping) wakeLlm()
            quiet.abort(new Error(SLEEP_INTERRUPTED_MESSAGE))
            return
          }
          lastTick = now
        }, 2_000).unref()
      : undefined
  try {
    for (let reset = 0; ; reset++) {
      const attemptBegan = Date.now()
      heard(quietMs)
      let yielded = false
      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            ...headers,
            accept: 'text/event-stream',
            ...(reset > 0 ? { connection: 'close' } : {}),
          },
          body,
          signal: signal ? AbortSignal.any([quiet.signal, signal]) : quiet.signal,
        })
      } catch (err) {
        const online = isLlmOnline()
        if (
          !signal?.aborted &&
          !quiet.signal.aborted &&
          Date.now() - attemptBegan < STALLED_TURN_MS &&
          reset < RESET_RETRIES &&
          online &&
          isConnectionDrop(new Error(messageOf(err)))
        ) {
          continue
        }
        throw new ProviderError(formatFetchFailure(provider.name, err, url, online))
      }
      if (!response.ok) throw await refused(provider, response)
      if (!response.body) throw new ProviderError(`${provider.name} returned no body to read.`, response.status)
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<string>
          try {
            if (quiet.signal.aborted) throw quiet.signal.reason
            chunk = await reader.read()
          } catch (err) {
            if (!signal?.aborted && !quiet.signal.aborted) {
              const tail = sseTail(buffer)
              buffer = ''
              if (tail === SSE_DONE) return
              if (tail !== null) {
                yielded = true
                yield tail
              }
            }
            const online = isLlmOnline()
            if (
              !yielded &&
              !signal?.aborted &&
              !quiet.signal.aborted &&
              Date.now() - attemptBegan < STALLED_TURN_MS &&
              reset < RESET_RETRIES &&
              online &&
              isConnectionDrop(new Error(messageOf(err)))
            ) {
              break
            }
            throw new ProviderError(formatStreamDropFailure(provider.name, err, url, online))
          }
          if (chunk.done) {
            const last = sseTail(buffer)
            if (last !== null && last !== SSE_DONE) yield last
            return
          }
          buffer += chunk.value
          const { data, rest } = sseFrames(buffer)
          buffer = rest
          if (data.length > 0) heard()
          for (const payload of data) {
            if (payload === SSE_DONE) return
            yielded = true
            yield payload
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
    }
  } finally {
    inFlight.delete(onSleep)
    clearTimeout(timer)
    clearInterval(watch)
  }
}
