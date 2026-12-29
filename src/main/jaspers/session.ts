import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { AuthorizationServerMetadata, OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { randomUUID } from 'node:crypto'
import {
  JASPERS_SCOPE,
  SIGNED_OUT,
  emailOf,
  nearExpiry,
  needsSubscription,
  parseTermsText,
  readTokens,
  refusalMessage,
  tokensOf,
  type JaspersTokens,
  type StoredJaspers,
} from '../../shared/app/jaspers.ts'
import type { Loopback } from '../app/loopback'

// The sign-in with Jaspers: the browser flow against Account, the tokens it issues kept sealed in the
// tree, and the one way the rest of main sends a request as the account. Account rotates refresh
// tokens and reads a spent one presented again as theft, ending the whole grant, so a renewal is made
// once however many requests need it at the same moment. What the app provides around this, the
// tree, the seal, the browser, and the clock, comes in through `deps`, which is what lets a test drive
// it against an Account of its own.

export interface SessionDeps {
  /** Account's address, the issuer: where the sign-in happens, and the resource the tokens are asked for. */
  account: string
  read(): StoredJaspers
  write(next: StoredJaspers): void
  seal(text: string): string
  /** Null when the value cannot be opened here: sealed by another machine, say. */
  unseal(sealed: string): string | null
  openBrowser(url: string): void
  fetch: FetchLike
  now(): number
  loopback(): Promise<Loopback>
}

export interface Session {
  /** The browser flow, start to finish. Asked again while one is waiting on the browser, it opens that flow's page again and waits with it. */
  signIn(): Promise<void>
  /** Sends a 6-digit sign-in code to `email` via Account's Supabase auth config, with no browser bounce. */
  sendCode(email: string): Promise<void>
  /** Verifies an emailed 6-digit code and exchanges it through Account's PKCE OAuth flow without opening a browser. */
  verifyCode(email: string, code: string): Promise<void>
  /** Revokes the grant at Account, as far as it can, and forgets the sign-in either way. */
  signOut(): Promise<void>
  signedIn(): boolean
  /** Checks a stored sign-in: unseals the tokens and renews an expiring one (or renews immediately when `force` is true), ending with `reason` when invalid, revoked, or unreadable. */
  check(force?: boolean): Promise<void>
  /** Disarms token refreshes while the machine sleeps so a single-use refresh token is never sent on a dying socket. */
  suspend(): void
  /** Holds off token refreshes for `graceMs` after wake while the network settles. */
  wake(graceMs?: number): void
  /** Remaining milliseconds before token refreshes are allowed again (0 when ready, > 0 during post-wake grace, Infinity while sleeping). */
  wakeDelayMs(): number
  /** The access token for a request made now, renewed first when it is about to run out. Rejects with `SignedOutError` when there is no sign-in. */
  token(): Promise<string>
  /** A fetch that goes out as the account: the bearer added, a 401, 402, or 403 renewed once and sent again, a refusal thrown in the service's own words. */
  fetch: FetchLike
  /** Runs a call made as the account, renewing the sign-in once and trying again when the result says a subscription is needed. */
  call<T>(send: () => Promise<T>): Promise<T>
}

/** A request that needed the sign-in when there was none: never signed in, signed out, or signed out by Account, which the message says. */
export class SignedOutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SignedOutError'
  }
}

/**
 * A service turned the request away, and signing in again would not change its mind: 402, the month's
 * allowance is used up; 403, the account does not include this; or 401 on a token Account had just
 * issued, a service that does not take the sign-in, which every other service still does.
 */
export class RefusedError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'RefusedError'
    this.status = status
  }
}

const CLIENT_NAME = 'Jaspers Terminal'
const DIRECT_REDIRECT_URI = 'http://127.0.0.1/callback'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const OTP_RE = /^[0-9]{6,10}$/
const DEFAULT_WAKE_GRACE_MS = 15_000

interface AccountAuthConfig {
  supabase_url: string
  supabase_anon_key: string
  sign_up_open?: boolean
  terms_version?: string
}

/** Account's word that a grant is over, which no retry mends; anything else it answers is a passing failure, and the tokens stay for the next try. */
const GRANT_OVER = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'invalid_target',
  'invalid_scope',
])

export function createSession(deps: SessionDeps): Session {
  let metadata: Promise<AuthorizationServerMetadata> | null = null
  let running: Promise<void> | null = null
  /** The page the running flow sent the browser to, once it has. */
  let page: string | null = null
  let renewing: Promise<JaspersTokens | null> | null = null
  let sleeping = false
  let wakeUntil = 0

  function suspend(): void {
    sleeping = true
  }

  function wake(graceMs = DEFAULT_WAKE_GRACE_MS): void {
    sleeping = false
    wakeUntil = deps.now() + Math.max(0, graceMs)
  }

  function wakeDelayMs(): number {
    if (sleeping) return Number.POSITIVE_INFINITY
    return Math.max(0, wakeUntil - deps.now())
  }

  function asleepOrWaking(): boolean {
    return wakeDelayMs() > 0
  }

  /**
   * Fetch for metadata discovery, with a failure to reach Account thrown as a plain Error: the MCP
   * SDK reads a TypeError as a browser's CORS refusal, retries without headers across every
   * fallback URL, and then reports that the server publishes no metadata.
   */
  const reach: FetchLike = (url, init) =>
    Promise.resolve(deps.fetch(url, init)).catch((err: unknown) => {
      throw new Error(err instanceof Error ? err.message : String(err), { cause: err })
    })

  /** Account's endpoints, read once and kept unless `fresh` asks to probe reachability first. A failure is not kept, so the next call asks again. */
  function discover(fresh = false): Promise<AuthorizationServerMetadata> {
    if (fresh) metadata = null
    if (!metadata) {
      const request = discoverAuthorizationServerMetadata(deps.account, { fetchFn: reach }).then((found) => {
        if (found) return found
        throw new Error(`${deps.account} publishes no OAuth metadata.`)
      })
      request.catch(() => {
        if (metadata === request) metadata = null
      })
      metadata = request
    }
    return metadata
  }

  /** The tokens as they stand, opened, or null when there is no sign-in. */
  function current(): JaspersTokens | null {
    const stored = deps.read()
    if (stored.tokens === null) return null
    const plain = deps.unseal(stored.tokens)
    const tokens = plain === null ? null : readTokens(parse(plain))
    if (tokens) return tokens
    // Sealed by another machine or another user: nothing here can open it, and it would refuse
    // every request. Signed out, and said so, rather than failing each request the same way.
    end('The sign-in could not be opened on this machine. Sign in again.')
    return null
  }

  function end(reason: string): void {
    deps.write({ ...SIGNED_OUT, reason })
  }

  /** What Account answered, kept: the tokens sealed, and who they are for in the open. */
  function keep(
    client: unknown,
    answer: { access_token: string; refresh_token?: string; expires_in?: number },
  ): JaspersTokens {
    const tokens = tokensOf(answer, deps.now())
    if (!tokens) throw new Error('Account answered without a refresh token.')
    deps.write({ client, tokens: deps.seal(JSON.stringify(tokens)), email: emailOf(tokens.access), reason: null })
    return tokens
  }

  async function flow(): Promise<void> {
    const found = await discover()
    const loopback = await deps.loopback()
    try {
      // The redirect URI is part of the registration and its port changes every run, so each sign-in registers afresh.
      const client = await registerClient(deps.account, {
        metadata: found,
        clientMetadata: {
          client_name: CLIENT_NAME,
          redirect_uris: [loopback.url],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: JASPERS_SCOPE,
        },
        fetchFn: deps.fetch,
      })
      const state = randomUUID()
      const { authorizationUrl, codeVerifier } = await startAuthorization(deps.account, {
        metadata: found,
        clientInformation: client,
        redirectUrl: loopback.url,
        scope: JASPERS_SCOPE,
        state,
      })
      // The token is asked for the platform (RFC 8707): the issuer itself, which Account compares to
      // the character, so it is set as text; a URL's href would end it with a slash.
      authorizationUrl.searchParams.set('resource', deps.account)
      page = authorizationUrl.toString()
      deps.openBrowser(page)
      const code = await loopback.code(state)
      // The resource is not named again here: Account reads an exchange that names none as the one the grant was asked for.
      const answer = await exchangeAuthorization(deps.account, {
        metadata: found,
        clientInformation: client,
        authorizationCode: code,
        codeVerifier,
        redirectUri: loopback.url,
        fetchFn: deps.fetch,
      })
      keep(client, answer)
    } finally {
      loopback.close()
    }
  }

  function signIn(): Promise<void> {
    if (running) {
      // Pressed again while a flow still waits on the browser: the page was closed, or never seen.
      // That flow is still listening for its answer, so its page is opened again rather than a second
      // flow started beside it. No page yet means it is on its way to the browser by itself.
      if (page) deps.openBrowser(page)
      return running
    }
    running = flow().finally(() => {
      running = null
      page = null
    })
    return running
  }

  async function authConfig(): Promise<AccountAuthConfig> {
    const response = await reach(`${deps.account}/auth/config.json`, { cache: 'no-store' })
    if (response.status < 200 || response.status > 299) {
      await response.body?.cancel()
      throw new Error('Could not reach Jaspers sign-in settings. Try again in a moment.')
    }
    const raw = parse(await text(response)) as Partial<AccountAuthConfig> | null
    const supabaseUrl = typeof raw?.supabase_url === 'string' ? raw.supabase_url.trim().replace(/\/+$/, '') : ''
    const anonKey = typeof raw?.supabase_anon_key === 'string' ? raw.supabase_anon_key.trim() : ''
    if (!supabaseUrl || !anonKey) {
      throw new Error('Jaspers sign-in settings are incomplete. Try signing in through the browser.')
    }
    return {
      supabase_url: supabaseUrl,
      supabase_anon_key: anonKey,
      sign_up_open: raw?.sign_up_open === true,
      terms_version: typeof raw?.terms_version === 'string' ? raw.terms_version.trim() : undefined,
    }
  }

  async function sendCode(rawEmail: string): Promise<void> {
    const email = normalizeEmail(rawEmail)
    const config = await authConfig()
    const data = config.sign_up_open && config.terms_version ? { terms_version: config.terms_version } : undefined
    const response = await reach(`${config.supabase_url}/auth/v1/otp`, {
      method: 'POST',
      headers: {
        apikey: config.supabase_anon_key,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email,
        create_user: config.sign_up_open === true,
        ...(data ? { data } : {}),
      }),
    })
    if (response.status < 200 || response.status > 299) {
      throw new Error(supabaseErrorWords(response.status, await text(response)))
    }
    await response.body?.cancel()
  }

  async function verifySupabaseOtp(
    config: AccountAuthConfig,
    email: string,
    token: string,
    type: 'email' | 'signup',
  ): Promise<{ ok: true; accessToken: string } | { ok: false; status: number; body: string }> {
    const response = await reach(`${config.supabase_url}/auth/v1/verify`, {
      method: 'POST',
      headers: {
        apikey: config.supabase_anon_key,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, token, type }),
    })
    const body = await text(response)
    if (response.status < 200 || response.status > 299) {
      return { ok: false, status: response.status, body }
    }
    const parsed = parse(body) as { access_token?: unknown; session?: { access_token?: unknown } } | null
    const accessToken =
      typeof parsed?.access_token === 'string'
        ? parsed.access_token
        : typeof parsed?.session?.access_token === 'string'
          ? parsed.session.access_token
          : ''
    if (!accessToken) throw new Error('Sign-in did not return a session. Request a new code and try again.')
    return { ok: true, accessToken }
  }

  async function verifyCode(rawEmail: string, rawCode: string): Promise<void> {
    const email = normalizeEmail(rawEmail)
    const code = rawCode.replace(/\s+/g, '')
    if (!OTP_RE.test(code)) throw new Error('Enter the 6-digit code from your email.')
    const config = await authConfig()
    let verified = await verifySupabaseOtp(config, email, code, 'email')
    if (!verified.ok && config.sign_up_open) {
      const retry = await verifySupabaseOtp(config, email, code, 'signup')
      if (retry.ok) verified = retry
    }
    if (!verified.ok) throw new Error(supabaseErrorWords(verified.status, verified.body))

    const found = await discover()
    const client = await registerClient(deps.account, {
      metadata: found,
      clientMetadata: {
        client_name: CLIENT_NAME,
        redirect_uris: [DIRECT_REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: JASPERS_SCOPE,
      },
      fetchFn: deps.fetch,
    })
    const state = randomUUID()
    const { authorizationUrl, codeVerifier } = await startAuthorization(deps.account, {
      metadata: found,
      clientInformation: client,
      redirectUrl: DIRECT_REDIRECT_URI,
      scope: JASPERS_SCOPE,
      state,
    })
    authorizationUrl.searchParams.set('resource', deps.account)

    const authResponse = await reach(authorizationUrl.toString(), { method: 'GET', redirect: 'manual' })
    const location = authResponse.headers.get('location')
    await authResponse.body?.cancel()
    if (!location) {
      throw new Error('Could not start Jaspers authorization. Try signing in through the browser.')
    }
    const requestId = new URL(location, deps.account).searchParams.get('request_id')
    if (!requestId) {
      throw new Error('Could not start Jaspers authorization. Try signing in through the browser.')
    }

    const decisionResponse = await reach(`${deps.account}/oauth/decision`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${verified.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ request_id: requestId, approve: true }),
    })
    const decisionBody = await text(decisionResponse)
    if (decisionResponse.status < 200 || decisionResponse.status > 299) {
      throw new Error('Could not complete Jaspers sign-in. Try again in a moment.')
    }
    const decision = parse(decisionBody) as { redirect_url?: unknown } | null
    if (typeof decision?.redirect_url !== 'string') {
      throw new Error('Could not complete Jaspers sign-in. Try again in a moment.')
    }
    const returned = new URL(decision.redirect_url)
    const oauthError = returned.searchParams.get('error')
    if (oauthError) throw new Error(`Jaspers refused sign-in: ${oauthError}.`)
    if (returned.searchParams.get('state') !== state) {
      throw new Error('Sign-in reply did not match this request. Try again.')
    }
    const authorizationCode = returned.searchParams.get('code')
    if (!authorizationCode) throw new Error('Sign-in returned no authorization code. Try again.')

    const answer = await exchangeAuthorization(deps.account, {
      metadata: found,
      clientInformation: client,
      authorizationCode,
      codeVerifier,
      redirectUri: DIRECT_REDIRECT_URI,
      fetchFn: deps.fetch,
    })
    keep(client, answer)
  }

  /** One renewal for everyone asking at once: a rotating refresh token presented twice ends the whole grant. */
  function renew(spent: JaspersTokens): Promise<JaspersTokens | null> {
    renewing ??= exchange(spent).finally(() => {
      renewing = null
    })
    return renewing
  }

  async function exchange(spent: JaspersTokens): Promise<JaspersTokens | null> {
    const stored = deps.read()
    const held = current()
    if (!held) return null
    // Renewed meanwhile by a caller that got in first: what it was given is what to use, and the
    // token it spent is never presented again.
    if (held.refresh !== spent.refresh) return held
    const client = stored.client as OAuthClientInformationFull | null
    if (!client) {
      end('The sign-in has no client registration to renew it with. Sign in again.')
      return null
    }
    if (asleepOrWaking()) {
      throw new Error('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.')
    }
    try {
      const found = await discover(true)
      if (asleepOrWaking()) {
        throw new Error('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.')
      }
      const answer = await refreshAuthorization(deps.account, {
        metadata: found,
        clientInformation: client,
        refreshToken: held.refresh,
        fetchFn: deps.fetch,
      })
      const after = current()
      if (!after) return null
      if (after.refresh !== held.refresh) return after
      return keep(client, answer)
    } catch (err) {
      if (!(err instanceof OAuthError && GRANT_OVER.has(err.errorCode))) throw err
      const after = current()
      if (!after || after.refresh !== held.refresh) return after
      end(`Jaspers signed you out: ${sentence(err.message || err.errorCode)} Sign in again.`)
      return null
    }
  }

  async function token(): Promise<string> {
    const held = current()
    if (!held) throw signedOut()
    if (!nearExpiry(held, deps.now())) return held.access
    const fresh = await renew(held)
    if (!fresh) throw signedOut()
    return fresh.access
  }

  async function check(force = false): Promise<void> {
    if (running) return
    const held = current()
    if (!held || (!force && !nearExpiry(held, deps.now()))) return
    try {
      await renew(held)
    } catch {
      // A passing failure at Account leaves the sign-in for the next try.
    }
  }

  /** After a request was refused under `refused`: a token to send it again with, or null when the sign-in is over. One renewed meanwhile is given as it is. */
  async function renewed(refused: string): Promise<string | null> {
    const held = current()
    if (!held) return null
    if (held.access !== refused) return held.access
    return (await renew(held))?.access ?? null
  }

  function signedOut(): SignedOutError {
    return new SignedOutError(deps.read().reason ?? 'Not signed in to Jaspers. Sign in with Jaspers in Settings.')
  }

  const asAccount: FetchLike = async (url, init) => {
    const first = await token()
    const response = await deps.fetch(url, withBearer(init, first))
    if (response.status !== 401 && response.status !== 402 && response.status !== 403) return response
    await response.body?.cancel()
    const again = await renewed(first)
    if (again === null) throw signedOut()
    const retried = await deps.fetch(url, withBearer(init, again))
    if (retried.status === 401) {
      // Refused on a token Account just issued: this service does not take the sign-in, which is its
      // to mend. The sign-in stays, good at every other service.
      const words = sentence(refusalMessage(401, await text(retried)))
      throw new RefusedError(401, `${new URL(String(url)).host} refused the Jaspers sign-in: ${words}`)
    }
    return refusedOr(retried)
  }

  async function call<T>(send: () => Promise<T>): Promise<T> {
    const held = current()
    const before = held ? (nearExpiry(held, deps.now()) ? await token() : held.access) : null
    const result = await send()
    if (!before || !needsSubscription(result)) return result
    let again: string | null
    try {
      again = await renewed(before)
    } catch {
      return result
    }
    if (again === null) throw signedOut()
    return send()
  }

  async function signOut(): Promise<void> {
    const stored = deps.read()
    const held = stored.tokens === null ? null : current()
    const client = stored.client as OAuthClientInformationFull | null
    deps.write(SIGNED_OUT)
    if (!held || !client) return
    try {
      // Named by OAuth's metadata and not by OpenID's, so it may not be there.
      const found = await discover()
      const endpoint = 'revocation_endpoint' in found ? found.revocation_endpoint : undefined
      if (!endpoint) return
      const response = await deps.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: held.refresh,
          token_type_hint: 'refresh_token',
          client_id: client.client_id,
        }),
      })
      await response.body?.cancel()
    } catch (err) {
      // Best effort: the sign-in is gone here either way, and the refresh token runs out on its own.
      console.warn(`[jaspers] revoke: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return {
    signIn,
    sendCode,
    verifyCode,
    signOut,
    signedIn: () => deps.read().tokens !== null,
    check,
    suspend,
    wake,
    wakeDelayMs,
    token,
    fetch: asAccount,
    call,
  }
}

function normalizeEmail(raw: string): string {
  const email = raw.trim()
  if (!email || /[\u0000-\u001f\u007f]/.test(email) || !EMAIL_RE.test(email)) {
    throw new Error('Enter a valid email address.')
  }
  return email
}

function supabaseErrorWords(status: number, body: string): string {
  const parsed = parse(body) as {
    error_code?: unknown
    code?: unknown
    msg?: unknown
    message?: unknown
    error_description?: unknown
  } | null
  const code = String(parsed?.error_code ?? parsed?.code ?? '').toLowerCase()
  const message = String(parsed?.msg ?? parsed?.error_description ?? parsed?.message ?? '').trim()
  if (code === 'otp_disabled' || code === 'signup_disabled' || /signups? not allowed/i.test(message)) {
    return 'No Jaspers account uses that address. Accounts are by invitation for now.'
  }
  if (status === 429 || code === 'over_email_send_rate_limit' || /rate limit|too many/i.test(message)) {
    return 'Please wait a moment before requesting another code.'
  }
  if (code === 'otp_expired' || /expired|invalid|token/i.test(message)) {
    return 'That code is wrong or has expired. Send a new one.'
  }
  return message || `Sign-in failed (HTTP ${status}). Try again in a moment.`
}

/** Pulls and validates the latest Terms of Use from `url`; null when unreachable or invalid. */
export async function pullTerms(url: string, send: FetchLike = fetch, timeoutMs = 3_000): Promise<string | null> {
  try {
    const response = await send(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
    if (response.status < 200 || response.status > 299) {
      await response.body?.cancel()
      return null
    }
    return parseTermsText(await text(response))
  } catch {
    return null
  }
}

/** A 402 or 403 as the error it is thrown as; anything else goes back as it came. */
async function refusedOr(response: Response): Promise<Response> {
  if (response.status !== 402 && response.status !== 403) return response
  throw new RefusedError(response.status, refusalMessage(response.status, await text(response)))
}

function withBearer(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers)
  headers.set('authorization', `Bearer ${token}`)
  return { ...init, headers }
}

/** A service's words as one sentence of a longer message: ended with one period, however it ended them. */
function sentence(words: string): string {
  return `${words.replace(/[.\s]+$/, '')}.`
}

function text(response: Response): Promise<string> {
  return response.text().catch(() => '')
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}
