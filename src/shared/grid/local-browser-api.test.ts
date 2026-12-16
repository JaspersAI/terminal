import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isAllowedLoopbackHost,
  LOCAL_BROWSER_WAIT_MS_MAX,
  parseLocalBrowserRequest,
  sanitizeDownloadFilename,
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
