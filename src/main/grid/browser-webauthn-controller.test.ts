import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBrowserWebAuthnController } from './browser-webauthn-controller.ts'

test('keeps one waiting notice per page until the last active request ends', () => {
  const changes: number[] = []
  const cancelled: number[] = []
  const ctrl = createBrowserWebAuthnController({
    onChange: (id) => changes.push(id),
    cancelInPage: (id) => cancelled.push(id),
    unsupportedNoticeMs: 0,
  })

  // Request 1 starts waiting.
  ctrl.onClientEvent(
    10,
    { type: 'start', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.deepEqual(ctrl.getNotice(10), {
    phase: 'waiting',
    relyingPartyId: 'signin.aws.amazon.com',
    kind: 'get',
    pageUrl: 'https://signin.aws.amazon.com/mfa',
  })

  // Request 2 starts and immediately ends (e.g. Chromium rejects duplicate request); Request 1's notice must remain.
  ctrl.onClientEvent(
    10,
    { type: 'start', id: '2', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  ctrl.onClientEvent(
    10,
    { type: 'end', id: '2', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.equal(ctrl.getNotice(10)?.phase, 'waiting')

  // An unsupported event while Request 1 is waiting does not clobber the live waiting notice.
  ctrl.onClientEvent(
    10,
    { type: 'unsupported', id: '3', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.equal(ctrl.getNotice(10)?.phase, 'waiting')

  // Ending Request 1 clears the notice.
  ctrl.onClientEvent(
    10,
    { type: 'end', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.equal(ctrl.getNotice(10), null)
  assert.equal(ctrl.getStatus(10), null)
  assert.deepEqual(cancelled, [])
  assert.ok(changes.length >= 3)
})

test('cancel invokes cancelInPage and clears the notice; dismiss hides only the banner while keeping waiting status', () => {
  const cancelled: number[] = []
  const ctrl = createBrowserWebAuthnController({
    onChange: () => undefined,
    cancelInPage: (id) => cancelled.push(id),
    unsupportedNoticeMs: 0,
  })

  ctrl.onClientEvent(
    20,
    { type: 'start', id: '1', kind: 'get', relyingPartyId: 'github.com' },
    'https://github.com/session',
  )
  ctrl.dismiss(20)
  // Notice hidden from overlay, but status still reflects the live waiting USB request.
  assert.equal(ctrl.getNotice(20), null)
  assert.equal(ctrl.getStatus(20)?.phase, 'waiting')
  assert.deepEqual(cancelled, [])

  // Cancelling aborts in page and clears status.
  ctrl.cancel(20)
  assert.deepEqual(cancelled, [20])
  assert.equal(ctrl.getStatus(20), null)
})

test('unsupported notice auto-hides after its timeout and clears immediately on navigation or dismiss', async () => {
  const changes: number[] = []
  const ctrl = createBrowserWebAuthnController({
    onChange: (id) => changes.push(id),
    cancelInPage: () => undefined,
    unsupportedNoticeMs: 25,
  })

  ctrl.onClientEvent(
    30,
    { type: 'unsupported', id: '1', kind: 'get', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.deepEqual(ctrl.getNotice(30), {
    phase: 'unsupported',
    relyingPartyId: 'signin.aws.amazon.com',
    kind: 'get',
    pageUrl: 'https://signin.aws.amazon.com/mfa',
  })

  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(ctrl.getNotice(30), null)
  assert.equal(ctrl.getStatus(30), null)

  // Clear on navigation removes immediately.
  ctrl.onClientEvent(
    30,
    { type: 'unsupported', id: '2', kind: 'create', relyingPartyId: 'signin.aws.amazon.com' },
    'https://signin.aws.amazon.com/mfa',
  )
  assert.equal(ctrl.getNotice(30)?.phase, 'unsupported')
  ctrl.clear(30)
  assert.equal(ctrl.getNotice(30), null)
  assert.ok(changes.length >= 3)
})
