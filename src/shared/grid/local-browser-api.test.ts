import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import {
  buildLoginProbeScript,
  buildScriptEvalWrapper,
  capScriptOutputValue,
  evaluateLoginProgress,
  isAllowedLoopbackHost,
  isLikelyAuthUrl,
  LOCAL_BROWSER_MAX_BODY_BYTES,
  LOCAL_BROWSER_SCRIPT_MAX_CHARS,
  LOCAL_BROWSER_SCRIPT_MAX_STEPS,
  LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_DEFAULT,
  LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_MAX,
  LOCAL_BROWSER_WAIT_LOGIN_POLL_MS_DEFAULT,
  LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_DEFAULT,
  LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_MAX,
  LOCAL_BROWSER_WAIT_MS_MAX,
  parseLocalBrowserRequest,
  sanitizeDownloadFilename,
  type LoginBaseline,
  type LoginProbeSample,
} from './local-browser-api.ts'

test('isAllowedLoopbackHost accepts only loopback hosts on the bound port', () => {
  assert.equal(isAllowedLoopbackHost('127.0.0.1:45123', 45123), true)
  assert.equal(isAllowedLoopbackHost('localhost:45123', 45123), true)
  assert.equal(isAllowedLoopbackHost('[::1]:45123', 45123), true)
  assert.equal(isAllowedLoopbackHost('127.0.0.1:9999', 45123), false)
  assert.equal(isAllowedLoopbackHost('evil.example:45123', 45123), false)
  assert.equal(isAllowedLoopbackHost(undefined, 45123), false)
})

test('sanitizeDownloadFilename removes traversal, path separators, and control chars', () => {
  assert.equal(sanitizeDownloadFilename('receipt-2026.pdf'), 'receipt-2026.pdf')
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), '_._etc_passwd')
  assert.equal(sanitizeDownloadFilename('..\\evil\\a\u0000b.pdf'), '_evil_ab.pdf')
  assert.equal(sanitizeDownloadFilename('...'), 'download')
  assert.equal(sanitizeDownloadFilename(''), 'download')
})

test('parseLocalBrowserRequest parses read, open, show, screenshot, downloads, and browser interactions', () => {
  assert.equal(LOCAL_BROWSER_MAX_BODY_BYTES, 128 * 1024)

  const readReq = parseLocalBrowserRequest({ action: 'read', panelId: 'p15', waitMs: 50_000 })
  assert.deepEqual(readReq, { kind: 'read', panelId: 'p15', waitMs: LOCAL_BROWSER_WAIT_MS_MAX })

  const openReq = parseLocalBrowserRequest({ action: 'open', url: 'https://mail.google.com' })
  assert.equal(openReq.kind, 'interact')
  if (openReq.kind === 'interact') {
    assert.deepEqual(openReq.interaction, { action: 'navigate', url: 'https://mail.google.com/' })
    assert.equal(openReq.show, true)
  }

  const clickReq = parseLocalBrowserRequest({ action: 'click', control: 'c4', show: false })
  assert.equal(clickReq.kind, 'interact')
  if (clickReq.kind === 'interact') {
    assert.equal(clickReq.interaction.action, 'click')
    assert.equal(clickReq.show, false)
  }

  assert.deepEqual(parseLocalBrowserRequest({ action: 'show' }), { kind: 'show', focus: true })
  assert.deepEqual(parseLocalBrowserRequest({ action: 'hide' }), { kind: 'hide' })
  assert.deepEqual(parseLocalBrowserRequest({ action: 'screenshot' }), { kind: 'screenshot' })
  assert.deepEqual(parseLocalBrowserRequest({ action: 'downloads', limit: 5 }), { kind: 'downloads', limit: 5 })

  assert.throws(
    () => parseLocalBrowserRequest({ action: 'open', url: 'file:///etc/passwd' }),
    /https:\/\/ or http:\/\//,
  )
  assert.throws(
    () => parseLocalBrowserRequest({ action: 'navigate', url: 'javascript:alert(1)' }),
    /https:\/\/ or http:\/\//,
  )
  assert.throws(() => parseLocalBrowserRequest(null), /JSON object/)
})

test('parseLocalBrowserRequest parses script actions with code, steps, aliases, and validation caps', () => {
  const codeOnly = parseLocalBrowserRequest({ action: 'eval', code: 'return document.title' })
  assert.deepEqual(codeOnly, {
    kind: 'script',
    code: 'return document.title',
    world: 'main',
    steps: [],
    show: false,
    returnPage: false,
    timeoutMs: LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_DEFAULT,
  })

  const stepsOnly = parseLocalBrowserRequest({
    action: 'run_script',
    world: 'isolated',
    return_page: true,
    timeout_ms: 999_999,
    args: { query: 'invoices' },
    steps: [
      { op: 'navigate', url: 'https://example.com/billing', wait_ms: 500 },
      { op: 'click', control: 'c2', waitMs: 250 },
      { op: 'type', selector: 'input[name="q"]', value: '2026', clear: true, submit: true },
      { op: 'press', key: 'Enter' },
      { op: 'scroll', direction: 'down', pixels: 400 },
      { op: 'wait', url_includes: '/results', selector: '.row', text: 'Total', timeout_ms: 8000 },
      { op: 'eval', code: 'return args.query', save_as: 'q_val' },
      { op: 'read', saveAs: 'page_text' },
      { op: 'downloads', limit: 5, saveAs: 'files' },
    ],
  })
  assert.equal(stepsOnly.kind, 'script')
  if (stepsOnly.kind === 'script') {
    assert.equal(stepsOnly.world, 'isolated')
    assert.equal(stepsOnly.show, false)
    assert.equal(stepsOnly.returnPage, true)
    assert.equal(stepsOnly.timeoutMs, LOCAL_BROWSER_SCRIPT_TIMEOUT_MS_MAX)
    assert.deepEqual(stepsOnly.args, { query: 'invoices' })
    assert.equal(stepsOnly.steps.length, 9)
    assert.deepEqual(stepsOnly.steps[0], { op: 'navigate', url: 'https://example.com/billing', waitMs: 500 })
    assert.equal(stepsOnly.steps[1]?.op, 'click')
    assert.equal(stepsOnly.steps[2]?.op, 'type')
    assert.deepEqual(stepsOnly.steps[3], { op: 'press', key: 'Enter' })
    assert.equal(stepsOnly.steps[4]?.op, 'scroll')
    assert.deepEqual(stepsOnly.steps[5], {
      op: 'wait',
      urlIncludes: '/results',
      selector: '.row',
      text: 'Total',
      timeoutMs: 8000,
    })
    assert.deepEqual(stepsOnly.steps[6], {
      op: 'eval',
      code: 'return args.query',
      world: 'isolated',
      saveAs: 'q_val',
    })
    assert.deepEqual(stepsOnly.steps[7], { op: 'read', saveAs: 'page_text' })
    assert.deepEqual(stepsOnly.steps[8], { op: 'downloads', limit: 5, saveAs: 'files' })
  }

  const combined = parseLocalBrowserRequest({
    action: 'script',
    url: 'https://example.com',
    steps: [{ op: 'wait', ms: 200 }],
    code: 'return 42',
    show: true,
  })
  assert.equal(combined.kind, 'script')
  if (combined.kind === 'script') {
    assert.equal(combined.url, 'https://example.com/')
    assert.equal(combined.code, 'return 42')
    assert.equal(combined.steps.length, 1)
    assert.equal(combined.show, true)
  }

  assert.throws(() => parseLocalBrowserRequest({ action: 'script' }), /non-empty code or non-empty steps/)
  assert.throws(() => parseLocalBrowserRequest({ action: 'script', code: '   ' }), /non-empty code or non-empty steps/)
  assert.throws(
    () => parseLocalBrowserRequest({ action: 'script', url: 'file:///etc/passwd', code: 'return 1' }),
    /https:\/\/ or http:\/\//,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'script',
        steps: [{ op: 'navigate', url: 'javascript:alert(1)' }],
      }),
    /https:\/\/ or http:\/\//,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'script',
        steps: Array.from({ length: LOCAL_BROWSER_SCRIPT_MAX_STEPS + 1 }, () => ({ op: 'wait', ms: 10 })),
      }),
    /may not exceed 50/,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'script',
        code: 'a'.repeat(LOCAL_BROWSER_SCRIPT_MAX_CHARS - 5),
        steps: [{ op: 'eval', code: 'return 123456' }],
      }),
    /Total script code/,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'script',
        steps: [{ op: 'eval', code: 'return 1', saveAs: '1invalid' }],
      }),
    /saveAs/,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'script',
        steps: [{ op: 'eval', code: 'return 1', saveAs: 'bad-name' }],
      }),
    /saveAs/,
  )
  assert.throws(
    () => parseLocalBrowserRequest({ action: 'script', steps: [{ op: 'wait' }] }),
    /at least one of ms, selector, text, or urlIncludes/,
  )
  assert.throws(
    () => parseLocalBrowserRequest({ action: 'script', code: 'return 1', args: ['not-object'] }),
    /args must be a JSON object/,
  )
})

test('parseLocalBrowserRequest parses wait_for_login with camelCase, snake_case, defaults, and bounds', () => {
  const defaults = parseLocalBrowserRequest({ action: 'wait_for_login' })
  assert.deepEqual(defaults, {
    kind: 'wait_for_login',
    hideOnSuccess: true,
    checkBeforeShow: true,
    timeoutMs: LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_DEFAULT,
    pollMs: LOCAL_BROWSER_WAIT_LOGIN_POLL_MS_DEFAULT,
  })

  const camel = parseLocalBrowserRequest({
    action: 'wait_for_signin',
    url: 'https://mail.google.com',
    targetUrlIncludes: '/mail/u/',
    leaveUrlIncludes: 'accounts.google.com',
    readySelector: '[role="main"]',
    readyText: 'Inbox',
    cookieNames: ['SID', 'HSID'],
    hideOnSuccess: false,
    checkBeforeShow: false,
    timeoutMs: 999_999,
    pollMs: 100,
  })
  assert.deepEqual(camel, {
    kind: 'wait_for_login',
    url: 'https://mail.google.com/',
    targetUrlIncludes: '/mail/u/',
    leaveUrlIncludes: 'accounts.google.com',
    readySelector: '[role="main"]',
    readyText: 'Inbox',
    cookieNames: ['SID', 'HSID'],
    hideOnSuccess: false,
    checkBeforeShow: false,
    timeoutMs: LOCAL_BROWSER_WAIT_LOGIN_TIMEOUT_MS_MAX,
    pollMs: 250,
  })

  const snake = parseLocalBrowserRequest({
    action: 'wait_for_auth',
    url: 'https://github.com/login',
    target_url_includes: 'github.com/dashboard',
    leave_url_includes: '/login',
    ready_selector: 'main',
    ready_text: 'Repositories',
    cookie_names: ['user_session'],
    hide_on_success: false,
    check_before_show: false,
    timeout_ms: 1_000,
    poll_ms: 9_999,
  })
  assert.deepEqual(snake, {
    kind: 'wait_for_login',
    url: 'https://github.com/login',
    targetUrlIncludes: 'github.com/dashboard',
    leaveUrlIncludes: '/login',
    readySelector: 'main',
    readyText: 'Repositories',
    cookieNames: ['user_session'],
    hideOnSuccess: false,
    checkBeforeShow: false,
    timeoutMs: 5_000,
    pollMs: 5_000,
  })

  assert.throws(
    () => parseLocalBrowserRequest({ action: 'wait_for_login', url: 'file:///etc/passwd' }),
    /https:\/\/ or http:\/\//,
  )
  assert.throws(
    () =>
      parseLocalBrowserRequest({
        action: 'wait_for_login',
        cookieNames: Array.from({ length: 21 }, (_, i) => `c${i}`),
      }),
    /may not exceed 20/,
  )
  assert.throws(() => parseLocalBrowserRequest({ action: 'wait_for_login', cookieNames: [''] }), /non-empty strings/)
})

test('buildScriptEvalWrapper executes cleanly in vm for JSON, args/vars, errors, circular/DOM values, and truncation', async () => {
  type EvalRes = {
    __jaspersScriptOk: boolean
    __jaspersScriptValue?: unknown
    __jaspersScriptTruncated?: boolean
    __jaspersScriptError?: string
  }

  const run = async (
    code: string,
    args: Record<string, unknown> = {},
    vars: Record<string, unknown> = {},
    maxBytes?: number,
  ): Promise<EvalRes> => {
    const wrapped = buildScriptEvalWrapper(code, args, vars, maxBytes)
    return structuredClone(await vm.runInNewContext(wrapped)) as EvalRes
  }

  const okStructured = await run('return { sum: args.a + vars.b, items: [1, true, null, "hi"] }', { a: 10 }, { b: 32 })
  assert.deepEqual(okStructured, {
    __jaspersScriptOk: true,
    __jaspersScriptValue: { sum: 42, items: [1, true, null, 'hi'] },
    __jaspersScriptTruncated: false,
  })

  const okUndefined = await run('const x = 1 + 1;')
  assert.deepEqual(okUndefined, {
    __jaspersScriptOk: true,
    __jaspersScriptValue: null,
    __jaspersScriptTruncated: false,
  })

  const thrown = await run('throw new Error("boom from page")')
  assert.deepEqual(thrown, {
    __jaspersScriptOk: false,
    __jaspersScriptError: 'boom from page',
  })

  const nonJson = await run(`
    const shared = { k: 'v' };
    const cyclic = { name: 'root', pair: [shared, shared] };
    cyclic.self = cyclic;
    const fakeNode = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', id: 'app' };
    return { cyclic, fakeNode, big: 9007199254740993n, fn: () => 1 };
  `)
  assert.equal(nonJson.__jaspersScriptOk, true)
  assert.equal(nonJson.__jaspersScriptTruncated, false)
  assert.deepEqual(nonJson.__jaspersScriptValue, {
    cyclic: { name: 'root', pair: [{ k: 'v' }, { k: 'v' }], self: '[Circular]' },
    fakeNode: '<div#app>',
    big: '9007199254740993',
  })

  const truncated = await run('return { payload: "x".repeat(500) }', {}, {}, 128)
  assert.equal(truncated.__jaspersScriptOk, true)
  assert.equal(truncated.__jaspersScriptTruncated, true)
  assert.equal(typeof truncated.__jaspersScriptValue, 'string')
  assert.ok(Buffer.byteLength(truncated.__jaspersScriptValue as string, 'utf8') <= 128)
  assert.ok((truncated.__jaspersScriptValue as string).startsWith('{"payload":"xxx'))
})

test('isLikelyAuthUrl identifies identity providers and login/MFA/OAuth paths without false positives', () => {
  const authUrls = [
    'https://accounts.google.com/v3/signin/identifier',
    'https://accounts.youtube.com/accounts/SetSID',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://login.live.com/login.srf',
    'https://appleid.apple.com/auth/authorize',
    'https://acme.okta.com/app/UserHome',
    'https://jaspers.us.auth0.com/u/login',
    'https://github.com/login',
    'https://github.com/sessions/two-factor/app',
    'https://app.example.com/sign-in?next=/billing',
    'https://app.example.com/en/log-in',
    'https://app.example.com/#/signin',
    'https://app.example.com/oauth2/authorize',
    'https://app.example.com/sso/saml',
    'https://app.example.com/mfa/verify',
    'https://app.example.com/2fa',
    'https://app.example.com/otp',
    'https://app.example.com/challenge/code',
    'https://app.example.com/checkpoint',
    'https://app.example.com/ServiceLogin',
  ]
  for (const url of authUrls) {
    assert.equal(isLikelyAuthUrl(url), true, `expected auth URL: ${url}`)
  }

  const normalUrls = [
    'https://mail.google.com/mail/u/0/#inbox',
    'https://github.com/JaspersAI/terminal',
    'https://example.com/authors/jane-doe',
    'https://dashboard.stripe.com/payments',
    'not-a-url',
    '',
  ]
  for (const url of normalUrls) {
    assert.equal(isLikelyAuthUrl(url), false, `expected non-auth URL: ${url}`)
  }
})

test('buildLoginProbeScript detects visible password/OTP inputs and ready markers while ignoring hidden inputs', () => {
  const makeInput = (props: {
    type?: string
    disabled?: boolean
    visible?: boolean
    attrs?: Record<string, string>
  }) => ({
    nodeType: 1,
    isConnected: true,
    disabled: props.disabled ?? false,
    type: props.type ?? 'text',
    offsetParent: props.visible ? {} : null,
    getBoundingClientRect: () => (props.visible ? { width: 120, height: 32 } : { width: 0, height: 0 }),
    getAttribute: (k: string) => props.attrs?.[k] ?? null,
    closest: () => null,
  })

  const hiddenPassword = makeInput({ type: 'password', visible: false })
  const visibleOtp = makeInput({ type: 'text', visible: true, attrs: { autocomplete: 'one-time-code' } })
  const readyEl = makeInput({ visible: true })

  const mockDocument = {
    documentElement: {},
    body: { innerText: 'Welcome back, Inbox (3)' },
    querySelectorAll: (sel: string) => {
      if (sel === 'input') return [hiddenPassword, visibleOtp]
      if (sel === '[data-inbox]') return [readyEl]
      return []
    },
  }

  const res = structuredClone(
    vm.runInNewContext(buildLoginProbeScript({ readySelector: '[data-inbox]', readyText: 'inbox' }), {
      document: mockDocument,
    }),
  ) as {
    hasPasswordInput: boolean
    hasOtpInput: boolean
    readySelectorMatched: boolean
    readyTextMatched: boolean
  }

  assert.deepEqual(res, {
    hasPasswordInput: false,
    hasOtpInput: true,
    readySelectorMatched: true,
    readyTextMatched: true,
  })
})

test('evaluateLoginProgress handles loading, explicit predicates, auth-URL guards, and default transitions', () => {
  const baseAuth: LoginBaseline = {
    url: 'https://accounts.google.com/v3/signin?continue=https://mail.google.com/mail/u/0/',
    origin: 'https://accounts.google.com',
    isAuthUrl: true,
    hasPasswordInput: true,
    hasOtpInput: false,
    cookieFingerprint: 'fp1',
  }

  const sample = (overrides: Partial<LoginProbeSample> = {}): LoginProbeSample => ({
    url: 'https://mail.google.com/mail/u/0/#inbox',
    origin: 'https://mail.google.com',
    loading: false,
    hasPasswordInput: false,
    hasOtpInput: false,
    readySelectorMatched: false,
    readyTextMatched: false,
    cookieNamesPresent: ['SID', 'HSID'],
    cookieFingerprint: 'fp2',
    ...overrides,
  })

  assert.deepEqual(evaluateLoginProgress(baseAuth, sample({ loading: true }), {}), {
    signedIn: false,
    waitingReason: 'loading',
  })

  assert.deepEqual(evaluateLoginProgress(baseAuth, sample(), {}), {
    signedIn: true,
    reason: 'left_auth_url',
  })

  assert.deepEqual(evaluateLoginProgress(baseAuth, sample({ url: 'https://app.example.com/2fa/verify' }), {}), {
    signedIn: false,
    waitingReason: 'auth_url',
  })

  assert.deepEqual(
    evaluateLoginProgress(baseAuth, sample({ url: 'https://app.example.com/home', hasOtpInput: true }), {}),
    { signedIn: false, waitingReason: 'login_form_visible' },
  )

  const baseForm: LoginBaseline = {
    url: 'https://portal.example.com/',
    origin: 'https://portal.example.com',
    isAuthUrl: false,
    hasPasswordInput: true,
    hasOtpInput: false,
    cookieFingerprint: 'fp1',
  }
  assert.deepEqual(
    evaluateLoginProgress(
      baseForm,
      sample({ url: 'https://portal.example.com/', hasPasswordInput: false, cookieFingerprint: 'fp2' }),
      {},
    ),
    { signedIn: true, reason: 'login_form_cleared' },
  )

  assert.deepEqual(
    evaluateLoginProgress(
      baseForm,
      sample({ url: 'https://portal.example.com/', hasPasswordInput: false, cookieFingerprint: 'fp1' }),
      {},
    ),
    { signedIn: false, waitingReason: 'awaiting_transition' },
  )

  const fullPredicate = {
    targetUrlIncludes: 'mail.google.com',
    leaveUrlIncludes: 'accounts.google.com',
    readySelector: '[role="main"]',
    readyText: 'Inbox',
    cookieNames: ['SID', 'HSID'],
  }
  assert.equal(
    evaluateLoginProgress(baseAuth, sample({ readySelectorMatched: true, readyTextMatched: false }), fullPredicate)
      .signedIn,
    false,
  )
  assert.deepEqual(
    evaluateLoginProgress(baseAuth, sample({ readySelectorMatched: true, readyTextMatched: true }), fullPredicate),
    { signedIn: true, reason: 'matched_explicit_predicate' },
  )

  assert.deepEqual(
    evaluateLoginProgress(
      baseAuth,
      sample({ url: 'https://accounts.google.com/v3/signin?continue=https://mail.google.com/' }),
      { targetUrlIncludes: 'mail.google.com' },
    ),
    { signedIn: false, waitingReason: 'auth_url' },
  )

  assert.deepEqual(evaluateLoginProgress(baseAuth, sample({ url: 'about:blank' }), { leaveUrlIncludes: '/login' }), {
    signedIn: false,
    waitingReason: 'no_url',
  })

  assert.deepEqual(
    evaluateLoginProgress(baseAuth, sample({ url: 'https://portal.example.com/billing', hasPasswordInput: true }), {
      targetUrlIncludes: '/billing',
    }),
    { signedIn: false, waitingReason: 'login_form_visible' },
  )

  const baseDelayedAuth: LoginBaseline = {
    url: 'https://portal.example.com/',
    origin: 'https://portal.example.com',
    isAuthUrl: false,
    hasPasswordInput: false,
    hasOtpInput: false,
    cookieFingerprint: 'fp1',
    sawAuthFlow: true,
  }
  assert.deepEqual(evaluateLoginProgress(baseDelayedAuth, sample({ url: 'https://portal.example.com/' }), {}), {
    signedIn: true,
    reason: 'left_auth_url',
  })
})

test('capScriptOutputValue and buildScriptEvalWrapper handle throwing proxies and __proto__ keys safely', async () => {
  const capped = capScriptOutputValue({ text: 'a'.repeat(500) }, 128)
  assert.equal(capped.truncated, true)
  assert.equal(typeof capped.value, 'string')
  assert.ok(Buffer.byteLength(capped.value as string, 'utf8') <= 128)

  const code = `
    const crossOrigin = new Proxy({}, {
      get() { throw new Error('Blocked a frame with origin'); },
      ownKeys() { throw new Error('Blocked a frame with origin'); },
    });
    const protoObj = JSON.parse('{"__proto__":{"polluted":1},"ok":true}');
    return { crossOrigin, protoObj };
  `
  const wrapped = buildScriptEvalWrapper(code, JSON.parse('{"__proto__":{"x":1}}'), {})
  const res = (await vm.runInNewContext(wrapped)) as {
    __jaspersScriptOk: boolean
    __jaspersScriptValue: Record<string, unknown>
  }
  assert.equal(res.__jaspersScriptOk, true)
  assert.equal(res.__jaspersScriptValue['crossOrigin'], '[UnreadableObject]')
  assert.equal(Object.prototype.hasOwnProperty.call(res.__jaspersScriptValue['protoObj'], '__proto__'), true)
})
