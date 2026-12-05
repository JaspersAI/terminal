import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkConnection,
  connectionFailureDecision,
  connectionUrls,
  httpStatusOf,
  isJaspersEndpoint,
  isStaleHttpSession,
  offeredTools,
  offersTool,
  resolveSecrets,
  retiredEndpointMessage,
  savedBearerToken,
  secretProgress,
  secretRefs,
  shouldPublishConnecting,
  shouldReconnectOnCall,
  withConnectionUrl,
} from './connections.ts'
import type { ConnectionInfo } from '../state.ts'

const STDIO = { kind: 'connection', command: ['node', 'server/main.ts'] }
const HTTP = {
  kind: 'connection',
  url: 'https://analyst-api.jsprai.com/mcp/open',
  auth: 'bearer',
  headers: { Authorization: 'Bearer ${secret:token}' },
}

test('a stdio connection checks, with cwd kept as written for main to resolve against the plugin folder', () => {
  assert.deepEqual(checkConnection(STDIO, 'earningscall/server'), {
    command: ['node', 'server/main.ts'],
    auth: 'none',
    headers: {},
    env: {},
  })
  assert.equal(checkConnection({ ...STDIO, cwd: 'server' }, 'earningscall/server').cwd, 'server')
})

test('an http connection takes auth, headers, and the tools it offers', () => {
  assert.deepEqual(checkConnection({ ...HTTP, tools: ['screen_companies'] }, 'jaspers/sec'), {
    url: 'https://analyst-api.jsprai.com/mcp/open',
    auth: 'bearer',
    headers: { Authorization: 'Bearer ${secret:token}' },
    env: {},
    tools: ['screen_companies'],
  })
  assert.equal(checkConnection(HTTP, 'jaspers/sec').tools, undefined)
})

test("a plugin's own server says so, and only true or false says it", () => {
  assert.equal(checkConnection({ ...STDIO, internal: true }, 'agents/research').internal, true)
  assert.equal(checkConnection({ ...STDIO, internal: false }, 'agents/research').internal, undefined)
  assert.throws(() => checkConnection({ ...STDIO, internal: 'yes' }, 'agents/research'), /internal is true or false/)
})

test('every rule names the connection and what was wrong', () => {
  const bad = (value: unknown): string => {
    try {
      checkConnection(value, 'jaspers/sec')
    } catch (err) {
      return (err as Error).message
    }
    throw new Error('expected a rejection')
  }
  assert.match(bad({ url: 'https://x.test' }), /^Connection jaspers\/sec: .*defineConnection/)
  assert.match(bad(7), /defineConnection/)
  // Exactly one of command or url.
  assert.match(bad({ kind: 'connection' }), /command or url/)
  assert.match(bad({ ...STDIO, url: 'https://x.test/mcp' }), /command or url/)
  assert.match(bad({ kind: 'connection', command: [] }), /command is a list/)
  assert.match(bad({ kind: 'connection', command: ['node', 1] }), /command is a list/)
  assert.match(bad({ kind: 'connection', url: 'ftp://x.test' }), /http or https/)
  assert.match(bad({ kind: 'connection', url: 'not a url' }), /not a URL/)
  // OAuth is an http flow.
  assert.match(bad({ ...STDIO, auth: 'oauth' }), /oauth needs url/)
  assert.match(bad({ ...STDIO, auth: 'token' }), /auth is one of/)
  assert.match(bad({ ...STDIO, cwd: 7 }), /cwd is a path/)
  assert.match(bad({ ...STDIO, env: { KEY: 1 } }), /env\.KEY is a string/)
  assert.match(bad({ ...HTTP, headers: 'x' }), /headers is a mapping/)
  // A field the other transport would ignore: a key written in one would be asked for and never sent.
  assert.match(bad({ ...STDIO, headers: { Authorization: 'Bearer x' } }), /headers are http only.*env/)
  assert.match(bad({ ...HTTP, env: { KEY: 'x' } }), /env is stdio only.*headers/)
  assert.match(bad({ ...HTTP, cwd: 'server' }), /cwd is stdio only/)
})

test('tools is a list of names, each once', () => {
  const bad = (tools: unknown): string => {
    try {
      checkConnection({ ...STDIO, tools }, 'x/y')
    } catch (err) {
      return (err as Error).message
    }
    throw new Error('expected a rejection')
  }
  assert.match(bad('analyst'), /tools is a list/)
  assert.match(bad([]), /tools is a list/)
  assert.match(bad([1]), /tools is a list/)
  assert.match(bad(['']), /tools is a list/)
  assert.match(bad(['news', 'news']), /news.*twice|twice.*news/)
})

test('every reference is found, wherever it is written', () => {
  const stdio = checkConnection(
    { kind: 'connection', command: ['node', 'server.js'], env: { SCREENER_API_KEY: '${secret:ENVV}' } },
    'x/y',
  )
  assert.deepEqual(secretRefs(stdio), ['ENVV'])
  const http = checkConnection(
    {
      kind: 'connection',
      url: 'https://x.test/${secret:PATHKEY}/mcp',
      headers: { Authorization: 'Bearer ${secret:TOKEN}' },
    },
    'x/y',
  )
  assert.deepEqual(secretRefs(http).sort(), ['PATHKEY', 'TOKEN'])
  assert.deepEqual(secretRefs(checkConnection(STDIO, 'x/y')), [])
})

test('resolving replaces every reference, or says which of the keys it refers to are missing', () => {
  const connection = checkConnection(
    {
      kind: 'connection',
      url: 'https://x.test/${secret:PATHKEY}/mcp',
      headers: { Authorization: 'Bearer ${secret:TOKEN}' },
    },
    'x/y',
  )
  assert.deepEqual(resolveSecrets(connection, { PATHKEY: 'p' }), { missing: ['TOKEN'] })
  assert.deepEqual(resolveSecrets(connection, { PATHKEY: 'p', TOKEN: 't' }), {
    connection: { ...connection, url: 'https://x.test/p/mcp', headers: { Authorization: 'Bearer t' } },
  })
  // A value for a key the connection never refers to changes nothing.
  assert.deepEqual(resolveSecrets(checkConnection(STDIO, 'x/y'), { UNUSED: 'u' }), {
    connection: checkConnection(STDIO, 'x/y'),
  })
  // Missing is having no value, not having a falsy one: the same test main makes when it lists what
  // is missing, so a connection can never be needs-secret with an empty list of what it needs.
  assert.deepEqual(resolveSecrets(connection, { PATHKEY: '', TOKEN: '' }), {
    connection: { ...connection, url: 'https://x.test//mcp', headers: { Authorization: 'Bearer ' } },
  })
})

test('a stdio connection resolves in its env, and a reference in its command is refused', () => {
  const connection = checkConnection(
    { kind: 'connection', command: ['node', 's.js'], env: { SCREENER_API_KEY: '${secret:KEY}' } },
    'x/y',
  )
  const done = resolveSecrets(connection, { KEY: 'sk-1' })
  assert.deepEqual('connection' in done && done.connection.env, { SCREENER_API_KEY: 'sk-1' })
  // A value in a command becomes argv, which every user on the machine can read; env is the way.
  assert.throws(
    () => checkConnection({ kind: 'connection', command: ['node', 's.js', '--key=${secret:KEY}'] }, 'x/y'),
    /^Error: Connection x\/y: command cannot hold \$\{secret:KEY\}.*Pass it in env instead\.$/,
  )
})

test('the offered tools are the server’s, cut to the connection’s list, with what the server did not have named', () => {
  const listed = [
    { name: 'quote', description: '', inputSchema: {} },
    { name: 'news', description: '', inputSchema: {} },
    { name: 'analyst', description: '', inputSchema: {} },
  ]
  assert.deepEqual(offeredTools(checkConnection(STDIO, 'x/y'), listed), { tools: listed, missing: [] })
  const some = checkConnection({ ...STDIO, tools: ['analyst', 'news', 'technicalIndicators'] }, 'x/y')
  assert.deepEqual(offeredTools(some, listed), { tools: [listed[1], listed[2]], missing: ['technicalIndicators'] })
})

test('a call is offered only what the connection lists', () => {
  assert.equal(offersTool(checkConnection(STDIO, 'x/y'), 'quote'), true)
  const some = checkConnection({ ...STDIO, tools: ['analyst', 'news'] }, 'x/y')
  assert.equal(offersTool(some, 'news'), true)
  assert.equal(offersTool(some, 'quote'), false)
})

test('a secret the assistant asked for is waited on until the user answers and every connection on it settles', () => {
  const info = (id: string, status: ConnectionInfo['status'], missing: string[] = []): ConnectionInfo => ({
    id,
    plugin: 'jaspers',
    transport: 'http',
    status,
    error: status === 'error' ? 'Bad gateway' : null,
    tools: status === 'ready' ? [{ name: 'screen_companies', description: '', inputSchema: {} }] : [],
    internal: false,
    missing,
    instructions: null,
  })
  const sec = info('jaspers/sec', 'needs-secret', ['token'])
  // The dialog is open: nothing to report yet.
  assert.deepEqual(secretProgress({ requestOpen: true, saved: false, connections: [sec] }, 'token'), {
    kind: 'waiting',
  })
  // Closed with nothing saved: the user cancelled.
  assert.deepEqual(secretProgress({ requestOpen: false, saved: false, connections: [sec] }, 'token'), {
    kind: 'cancelled',
  })
  // Saved, but a connection has not caught up yet: still needs-secret with the key missing, or connecting.
  assert.deepEqual(secretProgress({ requestOpen: false, saved: true, connections: [sec] }, 'token'), {
    kind: 'waiting',
  })
  assert.deepEqual(
    secretProgress(
      {
        requestOpen: false,
        saved: true,
        connections: [info('jaspers/sec', 'ready'), info('jaspers/two', 'connecting')],
      },
      'token',
    ),
    { kind: 'waiting' },
  )
  // Saved and settled, whichever way each went.
  assert.deepEqual(
    secretProgress(
      { requestOpen: false, saved: true, connections: [info('jaspers/sec', 'ready'), info('jaspers/two', 'error')] },
      'token',
    ),
    {
      kind: 'settled',
      connections: [
        { id: 'jaspers/sec', status: 'ready', error: null, tools: ['screen_companies'] },
        { id: 'jaspers/two', status: 'error', error: 'Bad gateway', tools: [] },
      ],
    },
  )
  // Another secret still missing on the same connection counts as settled for this one.
  assert.deepEqual(
    secretProgress(
      { requestOpen: false, saved: true, connections: [info('jaspers/sec', 'needs-secret', ['other'])] },
      'token',
    ),
    {
      kind: 'settled',
      connections: [{ id: 'jaspers/sec', status: 'needs-secret', error: null, tools: [] }],
    },
  )
  // A key nothing refers to settles as soon as it is saved.
  assert.deepEqual(secretProgress({ requestOpen: false, saved: true, connections: [] }, 'token'), {
    kind: 'settled',
    connections: [],
  })
  // The plugin went away.
  assert.deepEqual(secretProgress({ requestOpen: true, saved: false, connections: null }, 'token'), {
    kind: 'cancelled',
  })
})

test('JASPERS_CONNECTION_URLS reads a mapping of <plugin>/<name> ids to http(s) URLs without trailing slashes', () => {
  assert.deepEqual(connectionUrls(undefined), {})
  assert.deepEqual(connectionUrls(''), {})
  assert.deepEqual(connectionUrls('   \n '), {})
  assert.deepEqual(connectionUrls('{}'), {})
  assert.deepEqual(
    connectionUrls(
      JSON.stringify({
        'screener-mcp/screener': 'http://localhost:3380/mcp/',
        'research/api': '  https://research.test.jsprai.com/mcp/// ',
      }),
    ),
    {
      'screener-mcp/screener': 'http://localhost:3380/mcp',
      'research/api': 'https://research.test.jsprai.com/mcp',
    },
  )
})

test('an invalid JASPERS_CONNECTION_URLS value is refused, naming the variable', () => {
  for (const bad of [
    '{not json',
    'null',
    '[]',
    '"http://localhost:3380"',
    '42',
    'true',
    JSON.stringify({ screener: 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'screener/mcp/extra': 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'Screener/mcp': 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'screener/Mcp': 'http://localhost:3380/mcp' }),
    JSON.stringify({ '-screener/mcp': 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'screener/-mcp': 'http://localhost:3380/mcp' }),
    JSON.stringify({ '/mcp': 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'screener/': 'http://localhost:3380/mcp' }),
    JSON.stringify({ 'screener/mcp': 123 }),
    JSON.stringify({ 'screener/mcp': null }),
    JSON.stringify({ 'screener/mcp': '' }),
    JSON.stringify({ 'screener/mcp': '   ' }),
    JSON.stringify({ 'screener/mcp': 'not a url' }),
    JSON.stringify({ 'screener/mcp': 'ftp://localhost:3380/mcp' }),
  ]) {
    assert.throws(() => connectionUrls(bad), /JASPERS_CONNECTION_URLS/, bad)
  }
})

test('withConnectionUrl swaps the URL of a mapped connection and logs it, leaving others and prototype keys alone', () => {
  const urls = connectionUrls(JSON.stringify({ 'jaspers/sec': 'http://localhost:3380/mcp/' }))
  const http = checkConnection(HTTP, 'jaspers/sec')
  assert.deepEqual(withConnectionUrl('jaspers/sec', http, urls), {
    spec: { ...http, url: 'http://localhost:3380/mcp' },
    log: '[connections] jaspers/sec overridden (JASPERS_CONNECTION_URLS)',
  })
  const stdio = checkConnection(
    { ...STDIO, cwd: 'server', env: { SCREENER_API_KEY: '${secret:KEY}' } },
    'earningscall/server',
  )
  const overridden = withConnectionUrl('earningscall/server', stdio, {
    'earningscall/server': 'http://user:pass@localhost:3390/mcp?key=test',
  })
  assert.deepEqual(overridden, {
    spec: {
      auth: 'none',
      headers: {},
      env: {},
      url: 'http://user:pass@localhost:3390/mcp?key=test',
    },
    log: '[connections] earningscall/server overridden (JASPERS_CONNECTION_URLS)',
  })
  assert.deepEqual(stdio.env, { SCREENER_API_KEY: '${secret:KEY}' })
  assert.deepEqual(secretRefs(overridden.spec), [])
  assert.deepEqual(resolveSecrets(overridden.spec, {}), { connection: overridden.spec })
  assert.deepEqual(withConnectionUrl('other/server', http, urls), {
    spec: http,
    log: null,
  })
  assert.deepEqual(withConnectionUrl('toString', http, urls), {
    spec: http,
    log: null,
  })
  assert.deepEqual(withConnectionUrl('constructor', http, urls), {
    spec: http,
    log: null,
  })
})

test('isStaleHttpSession detects expired or broken Streamable HTTP sessions while ignoring auth and tool errors', () => {
  const http = checkConnection(HTTP, 'jaspers/sec')
  const stdio = checkConnection(STDIO, 'earningscall/server')
  const httpError = (code: number, detail: string): Error =>
    Object.assign(new Error(`Streamable HTTP error: Error POSTing to endpoint: ${detail}`), { code })

  assert.equal(isStaleHttpSession(httpError(400, 'Bad Request: Mcp-Session-Id header is required'), http), true)
  assert.equal(isStaleHttpSession(httpError(400, 'Bad Request: No valid session ID provided'), http), true)
  assert.equal(isStaleHttpSession(httpError(404, 'Session not found'), http), true)
  assert.equal(isStaleHttpSession(httpError(502, 'Bad Gateway'), http), true)
  assert.equal(isStaleHttpSession(httpError(503, 'Service Unavailable'), http), true)
  assert.equal(
    isStaleHttpSession(new Error('Streamable HTTP error: Error POSTing to endpoint: Session not found'), http),
    true,
  )
  assert.equal(isStaleHttpSession(new TypeError('fetch failed'), http), true)
  assert.equal(isStaleHttpSession(new Error('MCP error -32001: Session not found'), http), true)
  assert.equal(isStaleHttpSession(new Error('MCP error -32000: Bad Request: Server not initialized'), http), true)

  assert.equal(isStaleHttpSession(httpError(401, 'Unauthorized'), http), false)
  assert.equal(isStaleHttpSession(httpError(403, 'Forbidden'), http), false)
  assert.equal(isStaleHttpSession(Object.assign(new Error('Unauthorized'), { name: 'UnauthorizedError' }), http), false)
  assert.equal(isStaleHttpSession(new Error('MCP error -32602: Invalid params: ticker is required'), http), false)
  assert.equal(isStaleHttpSession(new Error('Unknown ticker symbol'), http), false)
  assert.equal(isStaleHttpSession(httpError(404, 'Session not found'), stdio), false)
  assert.equal(isStaleHttpSession(new TypeError('fetch failed'), stdio), false)

  // Offline DNS/network failures and sleep/wake auth holds are not stale HTTP sessions and must not tear down a ready client.
  const dnsCause = Object.assign(new Error('getaddrinfo ENOTFOUND account.jsprai.com'), { code: 'ENOTFOUND' })
  assert.equal(isStaleHttpSession(new TypeError('fetch failed', { cause: dnsCause }), http), false)
  assert.equal(
    isStaleHttpSession(new Error('fetch failed', { cause: new TypeError('fetch failed', { cause: dnsCause }) }), http),
    false,
  )
  assert.equal(
    isStaleHttpSession(new Error('fetch failed (fetch failed (getaddrinfo ENOTFOUND account.jsprai.com))'), http),
    false,
  )
  assert.equal(
    isStaleHttpSession(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo EAI_AGAIN s.jsprai.com'), { code: 'EAI_AGAIN' }),
      }),
      http,
    ),
    false,
  )
  assert.equal(
    isStaleHttpSession(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ENETUNREACH 3.19.30.251:443'), { code: 'ENETUNREACH' }),
      }),
      http,
    ),
    false,
  )
  assert.equal(
    isStaleHttpSession(new Error('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.'), http),
    false,
  )
})

test('shouldPublishConnecting keeps ready connections ready and errored connections in error during background retries', () => {
  assert.equal(shouldPublishConnecting(undefined, 0), true)
  assert.equal(shouldPublishConnecting('connecting', 0), true)
  assert.equal(shouldPublishConnecting('needs-secret', 0), true)
  assert.equal(shouldPublishConnecting('needs-sign-in', 0), true)
  assert.equal(shouldPublishConnecting('error', 0), true)
  assert.equal(shouldPublishConnecting('ready', 0), false)
  assert.equal(shouldPublishConnecting('ready', 1), false)
  assert.equal(shouldPublishConnecting('error', 1), false)
  assert.equal(shouldPublishConnecting('error', 3), false)
})

test('shouldReconnectOnCall backs off while sleeping, in wake grace, on non-retryable errors, or inside the retry cooldown', () => {
  const base = {
    sleeping: false,
    inWakeGrace: false,
    nextRetry: 1 as number | undefined,
    lastFailedAt: 100_000 as number | null,
    now: 120_000,
    cooldownMs: 15_000,
  }
  assert.equal(shouldReconnectOnCall(base), true)
  assert.equal(shouldReconnectOnCall({ ...base, sleeping: true }), false)
  assert.equal(shouldReconnectOnCall({ ...base, inWakeGrace: true }), false)
  assert.equal(shouldReconnectOnCall({ ...base, nextRetry: undefined }), false)
  assert.equal(shouldReconnectOnCall({ ...base, now: 100_500 }), false)
  assert.equal(shouldReconnectOnCall({ ...base, now: 114_999 }), false)
  assert.equal(shouldReconnectOnCall({ ...base, now: 115_000 }), true)
  assert.equal(shouldReconnectOnCall({ ...base, lastFailedAt: null, now: 100_000 }), true)
})

test('savedBearerToken lets an OAuth connection reuse a saved plugin token secret unless an Authorization header is set', () => {
  const oauth = checkConnection(
    { kind: 'connection', url: 'https://r.jsprai.com/mcp', auth: 'oauth', tools: ['search_filings'] },
    'research/jaspers-v2',
  )
  assert.equal(savedBearerToken(oauth, {}), null)
  assert.equal(savedBearerToken(oauth, { token: '   ' }), null)
  assert.equal(savedBearerToken(oauth, { token: '  key-123  ' }), 'key-123')
  assert.equal(
    savedBearerToken({ ...oauth, headers: { authorization: 'Bearer existing' } }, { token: 'key-123' }),
    null,
  )
  assert.equal(savedBearerToken(checkConnection(HTTP, 'research/jaspers'), { token: 'key-123' }), null)
})

test('httpStatusOf extracts valid HTTP status codes from error codes and SDK messages without matching ports', () => {
  assert.equal(httpStatusOf(Object.assign(new Error('Gone'), { code: 410 }), 'Gone'), 410)
  assert.equal(
    httpStatusOf(new Error('HTTP 522'), 'HTTP 522 trying to load well-known OAuth protected resource metadata.'),
    522,
  )
  assert.equal(
    httpStatusOf(new Error('HTTP 521'), 'HTTP 521 trying to load well-known OAuth protected resource metadata.'),
    521,
  )
  assert.equal(httpStatusOf(new Error('bad'), 'Error POSTing to endpoint (HTTP 502): Bad Gateway'), 502)
  assert.equal(httpStatusOf(new Error('upgrade'), 'Server responded with status code: 426'), 426)
  assert.equal(httpStatusOf(new Error('conn'), 'connect ECONNREFUSED 127.0.0.1:5220'), null)
  assert.equal(httpStatusOf(Object.assign(new Error('dns'), { code: 'ENOTFOUND' }), 'getaddrinfo ENOTFOUND'), null)
})

test('isJaspersEndpoint matches jsprai.com and subdomains only', () => {
  assert.equal(isJaspersEndpoint('https://jsprai.com/mcp'), true)
  assert.equal(isJaspersEndpoint('https://r.jsprai.com/mcp'), true)
  assert.equal(isJaspersEndpoint('https://analyst-api.jsprai.com/mcp/open'), true)
  assert.equal(isJaspersEndpoint('https://notjsprai.com/mcp'), false)
  assert.equal(isJaspersEndpoint('https://jsprai.com.example.com/mcp'), false)
  assert.equal(isJaspersEndpoint('not a url'), false)
  assert.equal(isJaspersEndpoint(undefined), false)
})

test('connectionFailureDecision stops immediately on 410/426 and caps persistent unreachable-origin retries', () => {
  const base = {
    url: 'https://r.jsprai.com/mcp',
    plugin: 'research',
    message: 'HTTP 522 trying to load well-known OAuth protected resource metadata.',
    statusCode: 522,
    retry: 0,
    maxRetries: 5,
  }

  // Explicit 410 Gone or 426 Upgrade Required stops immediately on retry 0 for any HTTP endpoint.
  const gone = connectionFailureDecision({ ...base, url: 'https://api.example.com/mcp', statusCode: 410 })
  assert.equal(gone.retry, false)
  assert.equal(gone.updateRequired, true)
  assert.match(gone.message, /no longer supported or has moved/i)

  const upgrade = connectionFailureDecision({
    ...base,
    statusCode: 426,
    appUpdateAvailable: '0.14.16',
    appUpdateReady: true,
  })
  assert.equal(upgrade.retry, false)
  assert.equal(upgrade.updateRequired, true)
  assert.match(upgrade.message, /Restart to update Jaspers to 0\.14\.16/)

  // Early 522 attempts still retry so brief deploys recover automatically.
  assert.deepEqual(connectionFailureDecision(base), { retry: true, updateRequired: false, message: base.message })
  assert.deepEqual(
    connectionFailureDecision({ ...base, retry: 1, appUpdateAvailable: '0.14.16', appUpdateReady: true }),
    {
      retry: true,
      updateRequired: false,
      message: base.message,
    },
  )

  // When a Jaspers endpoint keeps returning 522 and an update is waiting, stop at retry 2 instead of looping forever.
  const stoppedEarly = connectionFailureDecision({
    ...base,
    retry: 2,
    appUpdateAvailable: '0.14.16',
    appUpdateReady: true,
  })
  assert.equal(stoppedEarly.retry, false)
  assert.equal(stoppedEarly.updateRequired, true)
  assert.match(stoppedEarly.message, /Restart to update Jaspers to 0\.14\.16/)

  // Even without a staged update, exhausting the retry ladder on a Jaspers 522 stops the 5-minute loop and prompts an update.
  const exhaustedJaspers = connectionFailureDecision({ ...base, retry: 5 })
  assert.equal(exhaustedJaspers.retry, false)
  assert.equal(exhaustedJaspers.updateRequired, true)
  assert.match(exhaustedJaspers.message, /Update Jaspers Terminal or the research plugin/)

  // Third-party unreachable origin with no waiting update pauses background retries without claiming an app update is required.
  const exhaustedThirdParty = connectionFailureDecision({
    ...base,
    url: 'https://mcp.example.com/mcp',
    retry: 5,
  })
  assert.equal(exhaustedThirdParty.retry, false)
  assert.equal(exhaustedThirdParty.updateRequired, false)
  assert.match(exhaustedThirdParty.message, /Automatic retries paused/)

  // Transient 503, offline DNS errors, and stdio servers keep retrying normally.
  assert.equal(connectionFailureDecision({ ...base, statusCode: 503, retry: 5 }).retry, true)
  assert.equal(connectionFailureDecision({ ...base, statusCode: null, retry: 5 }).retry, true)
  assert.equal(connectionFailureDecision({ ...base, url: undefined, statusCode: 410, retry: 0 }).retry, true)
})

test('retiredEndpointMessage names whichever app or plugin update is ready', () => {
  assert.match(
    retiredEndpointMessage({
      plugin: 'research',
      appUpdateAvailable: '0.14.16',
      appUpdateReady: true,
      pluginUpdateAvailable: '1.2.0',
    }),
    /Restart to update Jaspers to 0\.14\.16, or update the research plugin to 1\.2\.0/,
  )
  assert.match(
    retiredEndpointMessage({
      plugin: 'research',
      pluginUpdateAvailable: '1.2.0',
    }),
    /Update the research plugin to 1\.2\.0 in Settings > Plugins/,
  )
  assert.match(
    retiredEndpointMessage({
      plugin: 'research',
      appUpdateAvailable: '0.14.16',
      appUpdateReady: false,
    }),
    /Jaspers 0\.14\.16 is downloading/,
  )
})
