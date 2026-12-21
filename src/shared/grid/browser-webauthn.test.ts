import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import {
  browserWebAuthnCapabilityScript,
  browserWebAuthnScript,
  classifyWebAuthnOptions,
  parseWebAuthnClientEvent,
  sanitizeRelyingPartyId,
  selectWebAuthnAccountDecision,
  shouldManageBrowserWebAuthn,
  webAuthnNoticeBounds,
} from './browser-webauthn.ts'

test('shouldManageBrowserWebAuthn targets macOS and Linux while preserving native Windows Hello', () => {
  assert.equal(shouldManageBrowserWebAuthn('darwin'), true)
  assert.equal(shouldManageBrowserWebAuthn('linux'), true)
  assert.equal(shouldManageBrowserWebAuthn('win32'), false)
})

test('classifyWebAuthnOptions distinguishes non-WebAuthn, conditional, platform-only, and roaming-capable requests', () => {
  // Non-WebAuthn and silent conditional autofill pass through untouched.
  assert.equal(classifyWebAuthnOptions('get', null), 'ignore')
  assert.equal(classifyWebAuthnOptions('get', { password: true }), 'ignore')
  assert.equal(
    classifyWebAuthnOptions('get', { mediation: 'conditional', publicKey: { challenge: new Uint8Array([1]) } }),
    'ignore',
  )

  // Strictly platform-bound create fails fast instead of hanging.
  assert.equal(
    classifyWebAuthnOptions('create', {
      publicKey: { authenticatorSelection: { authenticatorAttachment: 'platform' } },
    }),
    'platform_only',
  )
  assert.equal(
    classifyWebAuthnOptions('create', {
      publicKey: { authenticatorSelection: { authenticatorAttachment: 'cross-platform' } },
    }),
    'roaming_possible',
  )
  assert.equal(classifyWebAuthnOptions('create', { publicKey: {} }), 'roaming_possible')

  // Get requests whose allowCredentials all specify only internal/hybrid transports fail fast.
  assert.equal(
    classifyWebAuthnOptions('get', {
      publicKey: {
        allowCredentials: [
          { type: 'public-key', id: new Uint8Array([1]), transports: ['internal'] },
          { type: 'public-key', id: new Uint8Array([2]), transports: ['internal', 'hybrid'] },
        ],
      },
    }),
    'platform_only',
  )

  // Any credential allowing usb/nfc/ble/smart-card, omitting transports, or discoverable get stays live for USB keys.
  assert.equal(
    classifyWebAuthnOptions('get', {
      publicKey: {
        allowCredentials: [
          { type: 'public-key', id: new Uint8Array([1]), transports: ['internal', 'hybrid'] },
          { type: 'public-key', id: new Uint8Array([2]), transports: ['usb', 'nfc'] },
        ],
      },
    }),
    'roaming_possible',
  )
  assert.equal(
    classifyWebAuthnOptions('get', {
      publicKey: {
        allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]) }],
      },
    }),
    'roaming_possible',
  )
  assert.equal(classifyWebAuthnOptions('get', { publicKey: { allowCredentials: [] } }), 'roaming_possible')
})

test('parseWebAuthnClientEvent and sanitizeRelyingPartyId validate untrusted preload payloads', () => {
  assert.deepEqual(
    parseWebAuthnClientEvent({
      type: 'start',
      id: '1',
      kind: 'get',
      relyingPartyId: 'signin.aws.amazon.com',
    }),
    {
      type: 'start',
      id: '1',
      kind: 'get',
      relyingPartyId: 'signin.aws.amazon.com',
    },
  )
  assert.equal(parseWebAuthnClientEvent(null), null)
  assert.equal(parseWebAuthnClientEvent({ type: 'unknown', id: '1' }), null)
  assert.equal(parseWebAuthnClientEvent({ type: 'start', id: '' }), null)
  assert.equal(parseWebAuthnClientEvent({ type: 'end', id: 'x'.repeat(80) }), null)

  assert.equal(sanitizeRelyingPartyId('signin.aws.amazon.com', 'https://example.com'), 'signin.aws.amazon.com')
  assert.equal(
    sanitizeRelyingPartyId('<script>alert(1)</script>', 'https://signin.aws.amazon.com/mfa'),
    'signin.aws.amazon.com',
  )
  assert.equal(sanitizeRelyingPartyId('', 'not-a-url'), 'this site')
})

test('selectWebAuthnAccountDecision cancels empty, auto-selects single, and formats unique labels for multiple accounts', () => {
  assert.deepEqual(selectWebAuthnAccountDecision([]), { action: 'cancel' })
  assert.deepEqual(selectWebAuthnAccountDecision([{ credentialId: 'cred-1', name: 'alice@example.com' }]), {
    action: 'select',
    credentialId: 'cred-1',
  })
  assert.deepEqual(
    selectWebAuthnAccountDecision([
      { credentialId: 'cred-11111111', name: 'alice@example.com', displayName: 'Alice' },
      { credentialId: 'cred-22222222', name: 'alice@example.com', displayName: 'Alice' },
      { credentialId: 'cred-33333333' },
    ]),
    {
      action: 'prompt',
      choices: [
        { credentialId: 'cred-11111111', label: 'alice@example.com (Alice)' },
        { credentialId: 'cred-22222222', label: 'alice@example.com (Alice) (cred-222…)' },
        { credentialId: 'cred-33333333', label: 'cred-3333333…' },
      ],
    },
  )
})

test('webAuthnNoticeBounds anchors inside the top-right corner of the browser view and clips to the viewport', () => {
  assert.deepEqual(webAuthnNoticeBounds({ x: 100, y: 50, width: 800, height: 600 }, { width: 1200, height: 800 }), {
    x: 498,
    y: 62,
    width: 390,
    height: 124,
  })
  // Narrow tile shrinks notice width without overflowing.
  assert.deepEqual(webAuthnNoticeBounds({ x: 20, y: 40, width: 260, height: 200 }, { width: 1200, height: 800 }), {
    x: 26,
    y: 46,
    width: 248,
    height: 124,
  })
  // Too-tiny bounds hide notice cleanly.
  assert.equal(webAuthnNoticeBounds({ x: 0, y: 0, width: 80, height: 40 }, { width: 1200, height: 800 }), null)
})

interface SimEnv {
  events: Array<Record<string, unknown>>
  dispatchCancel(): void
  PublicKeyCredential: {
    isUserVerifyingPlatformAuthenticatorAvailable: () => Promise<boolean>
    isConditionalMediationAvailable: () => Promise<boolean>
    getClientCapabilities: () => Promise<Record<string, boolean>>
  }
  credentials: {
    get: (options?: Record<string, unknown>) => Promise<unknown>
    create: (options?: Record<string, unknown>) => Promise<unknown>
  }
  nativeCalls: Array<{ kind: 'get' | 'create'; options: Record<string, unknown> | undefined }>
}

function createSimWebAuthnEnv(options: {
  platform: string
  nativeGetImpl?: (opts: Record<string, unknown> | undefined) => Promise<unknown>
  nativeCreateImpl?: (opts: Record<string, unknown> | undefined) => Promise<unknown>
}): SimEnv {
  const events: Array<Record<string, unknown>> = []
  const listeners = new Map<string, Array<(ev: unknown) => void>>()
  const nativeCalls: Array<{ kind: 'get' | 'create'; options: Record<string, unknown> | undefined }> = []

  class FakeInputEvent {
    type: string
    data: string
    constructor(type: string, init?: { data?: string }) {
      this.type = type
      this.data = init?.data ?? ''
    }
  }

  const PublicKeyCredential = {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    isConditionalMediationAvailable: async () => true,
    getClientCapabilities: async () => ({
      userVerifyingPlatformAuthenticator: false,
      passkeyPlatformAuthenticator: true,
      hybridTransport: true,
      conditionalGet: true,
      conditionalCreate: true,
      extensionPrf: true,
    }),
  }

  class CredentialsContainer {
    get(opts?: Record<string, unknown>) {
      nativeCalls.push({ kind: 'get', options: opts })
      if (options.nativeGetImpl) return options.nativeGetImpl(opts)
      return new Promise((_resolve, reject) => {
        const signal = opts?.['signal'] as AbortSignal | undefined
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    }
    create(opts?: Record<string, unknown>) {
      nativeCalls.push({ kind: 'create', options: opts })
      if (options.nativeCreateImpl) return options.nativeCreateImpl(opts)
      return new Promise((_resolve, reject) => {
        const signal = opts?.['signal'] as AbortSignal | undefined
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    }
  }

  const credentials = new CredentialsContainer()
  const eventName = '__test_webauthn_ev'
  const cancelEventName = '__test_webauthn_cancel'

  const sandbox: Record<string, unknown> = {
    PublicKeyCredential,
    CredentialsContainer,
    navigator: { credentials },
    location: { hostname: 'signin.aws.amazon.com' },
    AbortController,
    DOMException,
    InputEvent: FakeInputEvent,
    Event: class FakeEvent {
      type: string
      constructor(type: string) {
        this.type = type
      }
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    dispatchEvent(ev: { type: string; data?: string }) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev)
      return true
    },
  }
  sandbox['window'] = sandbox
  sandbox['globalThis'] = sandbox

  listeners.set(eventName, [
    (ev) => {
      const data = (ev as { data?: string }).data
      if (data) events.push(JSON.parse(data) as Record<string, unknown>)
    },
  ])

  const capsScript = browserWebAuthnCapabilityScript(options.platform)
  const fullScript = browserWebAuthnScript({
    platform: options.platform,
    eventName,
    cancelEventName,
  })
  const ctx = vm.createContext(sandbox)
  if (capsScript) vm.runInContext(capsScript, ctx)
  if (fullScript) vm.runInContext(fullScript, ctx)
  // Running a second time must be idempotent (no double wrapping).
  if (fullScript) vm.runInContext(fullScript, ctx)

  return {
    events,
    dispatchCancel() {
      for (const fn of listeners.get(cancelEventName) ?? []) fn({ type: cancelEventName })
    },
    PublicKeyCredential,
    credentials,
    nativeCalls,
  }
}

test('browserWebAuthnScript overrides false capability claims on macOS and stays a no-op on Windows', async () => {
  assert.equal(browserWebAuthnCapabilityScript('win32'), '')
  assert.equal(browserWebAuthnScript({ platform: 'win32', eventName: 'a', cancelEventName: 'b' }), '')

  const mac = createSimWebAuthnEnv({ platform: 'darwin' })
  assert.equal(await mac.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), false)
  assert.equal(await mac.PublicKeyCredential.isConditionalMediationAvailable(), false)
  assert.deepEqual(
    { ...(await mac.PublicKeyCredential.getClientCapabilities()) },
    {
      userVerifyingPlatformAuthenticator: false,
      passkeyPlatformAuthenticator: false,
      hybridTransport: false,
      conditionalGet: false,
      conditionalCreate: false,
      extensionPrf: true,
    },
  )
})

test('browserWebAuthnScript rejects platform-only requests immediately with NotAllowedError without hanging', async () => {
  const env = createSimWebAuthnEnv({ platform: 'darwin' })

  await assert.rejects(
    () =>
      env.credentials.get({
        publicKey: {
          rpId: 'signin.aws.amazon.com',
          challenge: new Uint8Array([1, 2, 3]),
          allowCredentials: [{ type: 'public-key', id: new Uint8Array([9]), transports: ['internal', 'hybrid'] }],
        },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  )
  assert.equal(env.nativeCalls.length, 0)
  assert.deepEqual(env.events, [{ type: 'unsupported', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' }])

  await assert.rejects(
    () =>
      env.credentials.create({
        publicKey: {
          rp: { id: 'example.com' },
          authenticatorSelection: { authenticatorAttachment: 'platform' },
        },
      }),
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  )
  assert.equal(env.nativeCalls.length, 0)
  assert.deepEqual(env.events[1], {
    type: 'unsupported',
    id: '2',
    kind: 'create',
    relyingPartyId: 'example.com',
  })
})

test('browserWebAuthnScript keeps roaming requests live, aborts native FIDO on Cancel with NotAllowedError, and preserves page aborts and successes', async () => {
  // 1. User clicks Cancel -> aborts native Chromium signal and rejects page with NotAllowedError.
  let nativeSignalAborted = false
  const env1 = createSimWebAuthnEnv({
    platform: 'darwin',
    nativeGetImpl: (opts) =>
      new Promise((_resolve, reject) => {
        const signal = opts?.['signal'] as AbortSignal | undefined
        signal?.addEventListener('abort', () => {
          nativeSignalAborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
      }),
  })
  const pending1 = env1.credentials.get({
    publicKey: {
      rpId: 'signin.aws.amazon.com',
      allowCredentials: [{ type: 'public-key', id: new Uint8Array([1]), transports: ['usb', 'internal'] }],
    },
  })
  assert.deepEqual(env1.events, [{ type: 'start', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' }])
  env1.dispatchCancel()
  await assert.rejects(
    () => pending1,
    (err: unknown) => err instanceof DOMException && err.name === 'NotAllowedError',
  )
  assert.equal(nativeSignalAborted, true)
  assert.deepEqual(env1.events, [
    { type: 'start', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    { type: 'end', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
  ])

  // 2. Page's own AbortController keeps AbortError intact and emits end.
  const pageAbort = new AbortController()
  const pending2 = env1.credentials.get({
    publicKey: { rpId: 'signin.aws.amazon.com' },
    signal: pageAbort.signal,
  })
  pageAbort.abort()
  await assert.rejects(
    () => pending2,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  )
  assert.equal(env1.events[env1.events.length - 1]?.['type'], 'end')

  // 3. Hardware USB key success returns the credential intact and emits end.
  const fakeCred = { id: 'yubikey-cred', type: 'public-key' }
  const env2 = createSimWebAuthnEnv({
    platform: 'darwin',
    nativeGetImpl: async () => fakeCred,
  })
  const res = await env2.credentials.get({ publicKey: { rpId: 'signin.aws.amazon.com' } })
  assert.equal(res, fakeCred)
  assert.deepEqual(env2.events, [
    { type: 'start', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    { type: 'end', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
  ])

  // 4. Password and conditional requests pass through completely unreported.
  const env3 = createSimWebAuthnEnv({
    platform: 'darwin',
    nativeGetImpl: async () => null,
  })
  await env3.credentials.get({ password: true })
  await env3.credentials.get({ mediation: 'conditional', publicKey: { rpId: 'signin.aws.amazon.com' } })
  assert.equal(env3.nativeCalls.length, 2)
  assert.deepEqual(env3.events, [])
})
