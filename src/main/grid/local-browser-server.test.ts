import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { startLocalBrowserServer, type LocalBrowserApiBackend } from './local-browser-server.ts'

test('local browser API enforces bearer token, Origin/Host checks, discovery file lifecycle, and dispatches actions', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jaspers-local-browser-'))
  const downloadsDir = path.join(tmpHome, 'shell', 'downloads')
  const seenActions: unknown[] = []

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

    // Missing auth -> 401
    const unauth = await fetch(`${handle.url}/v1/browser/health`)
    assert.equal(unauth.status, 401)

    // Cross-origin request -> 403 even with valid token
    const cors = await fetch(`${handle.url}/v1/browser/health`, {
      headers: {
        authorization: `Bearer ${handle.token}`,
        origin: 'https://evil.example',
      },
    })
    assert.equal(cors.status, 403)

    // Valid health, panels, downloads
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

    // Non-JSON POST -> 415
    const wrongType = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'text/plain' },
      body: '{}',
    })
    assert.equal(wrongType.status, 415)

    // Valid POST action
    const act = await fetch(`${handle.url}/v1/browser/action`, {
      method: 'POST',
      headers: { authorization: `Bearer ${handle.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'open', url: 'https://mail.google.com' }),
    })
    assert.equal(act.status, 200)
    const actJson = (await act.json()) as { ok: boolean; title: string }
    assert.equal(actJson.ok, true)
    assert.equal(actJson.title, 'Inbox')
    assert.equal(seenActions.length, 1)

    // Invalid URL scheme -> 400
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
