import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { LocalBrowserActionRequest } from '../../shared/grid/local-browser-api.ts'
import { startLocalBrowserServer, type LocalBrowserApiBackend } from './local-browser-server.ts'

test('local browser API enforces bearer token, Origin/Host checks, discovery file lifecycle, and dispatches actions', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jaspers-local-browser-'))
  const downloadsDir = path.join(tmpHome, 'shell', 'downloads')
  const seenActions: LocalBrowserActionRequest[] = []

  const backend: LocalBrowserApiBackend = {
    downloadsDir,
    getHealth: () => ({
      ok: true,
      downloadsDir,
      windowOpen: true,
      windowVisible: false,
      panels: [],
    }),
    listPanels: () => [
      {
        workspaceId: 'w1',
        panelId: 'p1',
        elementId: 'e1',
        url: 'https://example.com/',
        title: 'Example',
        loading: false,
        active: true,
      },
    ],
    listDownloads: () => [
      {
        id: 'dl_1',
        filename: 'receipt.pdf',
        path: path.join(downloadsDir, 'receipt.pdf'),
        mimeType: 'application/pdf',
        url: 'https://example.com/receipt.pdf',
        totalBytes: 1024,
        receivedBytes: 1024,
        state: 'completed',
        startedAt: '2026-12-16T00:00:00.000Z',
        completedAt: '2026-12-16T00:00:01.000Z',
      },
    ],
    executeAction: async (req) => {
      seenActions.push(req)
      if (req.kind === 'script') {
        return {
          ok: true,
          target: 'local_window',
          action: 'script',
          detail: 'Executed 1 script step.',
          url: 'https://example.com/',
          title: 'Example',
          loading: false,
          visible: false,
          stepCount: 1,
          completedSteps: 1,
          result: { count: 3 },
        }
      }
      if (req.kind === 'wait_for_login') {
        return {
          ok: true,
          target: 'local_window',
          action: 'wait_for_login',
          signedIn: true,
          alreadySignedIn: false,
          timedOut: false,
          visible: false,
          url: 'https://mail.google.com/mail/u/0/#inbox',
          title: 'Inbox',
          reason: 'left_auth_url',
          detail: 'Sign-in detected and browser window hidden.',
        }
      }
      return {
        ok: true,
        target: 'local_window',
        action: req.kind === 'interact' ? req.interaction.action : req.kind,
        detail: 'Done.',
        url: 'https://mail.google.com/',
        title: 'Inbox',
        loading: false,
        visible: true,
        textPreview: 'Receipt from Registrar',
      }
    },
  }

  const handle = await startLocalBrowserServer({ homeDir: tmpHome, backend })
  try {
    assert.equal(fs.existsSync(handle.discoveryPath), true)
    const discovery = JSON.parse(fs.readFileSync(handle.discoveryPath, 'utf8')) as {
      port: number
      token: string
      downloadsDir: string
    }
    assert.equal(discovery.port, handle.port)
    assert.equal(discovery.token, handle.token)
    assert.equal(discovery.downloadsDir, downloadsDir)

    const unauth = await fetch(`${handle.url}/v1/browser/health`)
    assert.equal(unauth.status, 401)

    const cors = await fetch(`${handle.url}/v1/browser/health`, {
      headers: {
        authorization: `Bearer ${handle.token}`,
        origin: 'https://evil.example',
      },
    })
    assert.equal(cors.status, 403)

    const health = await fetch(`${handle.url}/v1/browser/health`, {
      headers: { authorization: `Bearer ${handle.token}` },
    })
    assert.equal(health.status, 200)
    assert.equal(((await health.json()) as { windowOpen: boolean }).windowOpen, true)

    const dl = await fetch(`${handle.url}/v1/browser/downloads`, {
      headers: { authorization: `Bearer ${handle.token}` },
    })
    assert.equal(dl.status, 200)
    assert.equal(((await dl.json()) as { downloads: unknown[] }).downloads.length, 1)

    const wrongType = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)

    const act = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'open', url: 'https://mail.google.com' }),
    })
    assert.equal(act.status, 200)
    const actJson = (await act.json()) as { ok: boolean; title: string }
    assert.equal(actJson.ok, true)
    assert.equal(actJson.title, 'Inbox')

    const scriptRes = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'script', code: 'return { count: 3 }' }),
    })
    assert.equal(scriptRes.status, 200)
    const scriptJson = (await scriptRes.json()) as {
      ok: boolean
      action: string
      visible: boolean
      result: { count: number }
      text?: string
    }
    assert.equal(scriptJson.ok, true)
    assert.equal(scriptJson.action, 'script')
    assert.equal(scriptJson.visible, false)
    assert.deepEqual(scriptJson.result, { count: 3 })
    assert.equal(scriptJson.text, undefined)

    const loginRes = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'wait_for_login',
        url: 'https://mail.google.com',
        leave_url_includes: 'accounts.google.com',
      }),
    })
    assert.equal(loginRes.status, 200)
    const loginJson = (await loginRes.json()) as {
      ok: boolean
      signedIn: boolean
      visible: boolean
      reason: string
    }
    assert.equal(loginJson.ok, true)
    assert.equal(loginJson.signedIn, true)
    assert.equal(loginJson.visible, false)
    assert.equal(loginJson.reason, 'left_auth_url')

    assert.equal(seenActions.length, 3)
    assert.equal(seenActions[1]?.kind, 'script')
    assert.equal(seenActions[2]?.kind, 'wait_for_login')

    const badUrl = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'open', url: 'file:///etc/passwd' }),
    })
    assert.equal(badUrl.status, 400)
  } finally {
    await handle.close()
    assert.equal(fs.existsSync(handle.discoveryPath), false, 'Discovery file must be cleaned up on close')
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('local browser API keeps AbortSignal live after POST body completes and aborts only on client disconnect', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jaspers-local-browser-abort-'))
  const downloadsDir = path.join(tmpHome, 'shell', 'downloads')

  let resolveEntered!: () => void
  const entered = new Promise<void>((resolve) => {
    resolveEntered = resolve
  })
  let resolveAborted!: () => void
  const aborted = new Promise<void>((resolve) => {
    resolveAborted = resolve
  })
  let abortedImmediately = false

  const backend: LocalBrowserApiBackend = {
    downloadsDir,
    getHealth: () => ({ ok: true, downloadsDir, windowOpen: false, windowVisible: false, panels: [] }),
    listPanels: () => [],
    listDownloads: () => [],
    executeAction: async (_req, signal) => {
      abortedImmediately = signal.aborted
      resolveEntered()
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolveAborted()
          resolve()
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            resolveAborted()
            resolve()
          },
          { once: true },
        )
      })
      return { ok: false, target: 'local_window', action: 'wait_for_login', detail: 'aborted' }
    },
  }

  const handle = await startLocalBrowserServer({ homeDir: tmpHome, backend })
  try {
    const body = JSON.stringify({ action: 'wait_for_login', timeoutMs: 30_000 })
    const clientReq = http.request({
      host: '127.0.0.1',
      port: handle.port,
      path: '/v1/browser/action',
      method: 'POST',
      headers: {
        authorization: `Bearer ${handle.token}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    })
    clientReq.on('error', () => undefined)
    clientReq.end(body)

    await entered
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(abortedImmediately, false, 'AbortSignal must remain active after POST body finishes')

    clientReq.destroy()
    await Promise.race([
      aborted,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Expected AbortSignal to fire')), 2_000)),
    ])
  } finally {
    await handle.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
