import crypto from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import {
  isAllowedLoopbackHost,
  LOCAL_BROWSER_API_FILENAME,
  LOCAL_BROWSER_MAX_BODY_BYTES,
  parseLocalBrowserRequest,
  type BrowserDownloadRecord,
  type LocalBrowserActionRequest,
  type LocalBrowserDiscovery,
  type LocalBrowserPanelInfo,
} from '../../shared/grid/local-browser-api.ts'

export interface LocalBrowserHealth {
  ok: true
  downloadsDir: string
  windowOpen: boolean
  windowVisible: boolean
  panels: LocalBrowserPanelInfo[]
}

export interface LocalBrowserActionResponse {
  ok: boolean
  target: string
  action: string
  detail?: string
  url?: string
  title?: string
  loading?: boolean
  visible?: boolean
  controls?: string[]
  textPreview?: string
  text?: string
  tabs?: Array<{ id: string; url: string; title: string; active: boolean }>
  downloads?: BrowserDownloadRecord[]
  screenshotPath?: string
  width?: number
  height?: number
  bytes?: number
  result?: unknown
  resultTruncated?: boolean
  stepCount?: number
  completedSteps?: number
  vars?: Record<string, unknown>
  signedIn?: boolean
  alreadySignedIn?: boolean
  timedOut?: boolean
  windowClosed?: boolean
  reason?: string
  webAuthn?: {
    phase: 'waiting' | 'unsupported'
    relyingPartyId: string
    kind: 'get' | 'create'
  }
}

export interface LocalBrowserApiBackend {
  downloadsDir: string
  getHealth: () => Promise<LocalBrowserHealth> | LocalBrowserHealth
  listPanels: () => Promise<LocalBrowserPanelInfo[]> | LocalBrowserPanelInfo[]
  listDownloads: (limit?: number) => Promise<BrowserDownloadRecord[]> | BrowserDownloadRecord[]
  executeAction: (req: LocalBrowserActionRequest, signal: AbortSignal) => Promise<LocalBrowserActionResponse>
}

export interface LocalBrowserServerHandle {
  port: number
  url: string
  token: string
  discoveryPath: string
  close: () => Promise<void>
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(payload)
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes.`) as Error & { status?: number }
      err.status = 413
      throw err
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    const err = new Error('Malformed JSON request body.') as Error & { status?: number }
    err.status = 400
    throw err
  }
}

function removeDiscoveryFileIfOwned(discoveryPath: string, token: string): void {
  try {
    const raw = fs.readFileSync(discoveryPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<LocalBrowserDiscovery>
    if (parsed.token === token) {
      fs.unlinkSync(discoveryPath)
    }
  } catch {
    // Already removed or unreadable.
  }
}

/**
 * Starts an opt-in, token-authenticated 127.0.0.1 HTTP server for controlling Terminal's
 * built-in browser session and writes a `0600` discovery file inside `homeDir`.
 */
export async function startLocalBrowserServer(options: {
  homeDir: string
  backend: LocalBrowserApiBackend
  token?: string
}): Promise<LocalBrowserServerHandle> {
  const token =
    options.token && options.token.trim().length >= 16 ? options.token.trim() : crypto.randomBytes(32).toString('hex')
  const discoveryPath = path.join(options.homeDir, LOCAL_BROWSER_API_FILENAME)
  let boundPort = 0

  const server = http.createServer(async (req, res) => {
    try {
      // Block DNS rebinding and cross-origin browser requests before checking auth.
      if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden host header.' })
        return
      }
      if (req.headers.origin !== undefined) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin browser requests are not allowed.' })
        return
      }
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : ''
      const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (!constantTimeTokenMatch(provided, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized.' })
        return
      }

      const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`)
      if (req.method === 'GET' && parsedUrl.pathname === '/v1/browser/health') {
        const health = await options.backend.getHealth()
        sendJson(res, 200, health)
        return
      }
      if (req.method === 'GET' && parsedUrl.pathname === '/v1/browser/panels') {
        const panels = await options.backend.listPanels()
        sendJson(res, 200, { ok: true, panels })
        return
      }
      if (req.method === 'GET' && parsedUrl.pathname === '/v1/browser/downloads') {
        const limitRaw = parsedUrl.searchParams.get('limit')
        const limit = limitRaw ? Math.max(1, Math.min(50, Number(limitRaw) || 20)) : 20
        const downloads = await options.backend.listDownloads(limit)
        sendJson(res, 200, { ok: true, downloadsDir: options.backend.downloadsDir, downloads })
        return
      }
      if (req.method === 'POST' && parsedUrl.pathname === '/v1/browser/action') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json.' })
          return
        }
        const rawBody = await readJsonBody(req, LOCAL_BROWSER_MAX_BODY_BYTES)
        let parsed: LocalBrowserActionRequest
        try {
          parsed = parseLocalBrowserRequest(rawBody)
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
          return
        }
        const ac = new AbortController()
        // Wait for the response socket to close before writing rather than `req` closing when the POST body finishes.
        const onClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onClose)
        if (res.destroyed || res.closed) ac.abort()
        try {
          const result = await options.backend.executeAction(parsed, ac.signal)
          sendJson(res, 200, result)
        } finally {
          res.off('close', onClose)
        }
        return
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' })
    } catch (err) {
      const status =
        typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500
      sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // Long-running actions such as `wait_for_login` enforce their own deadline via `timeoutMs` and `AbortSignal`.
  server.requestTimeout = 0

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('Failed to bind local browser API server.')
  }
  boundPort = addr.port
  const url = `http://127.0.0.1:${boundPort}`

  fs.mkdirSync(options.homeDir, { recursive: true })
  fs.mkdirSync(options.backend.downloadsDir, { recursive: true })
  const discovery: LocalBrowserDiscovery = {
    version: 1,
    pid: process.pid,
    port: boundPort,
    url,
    token,
    downloadsDir: options.backend.downloadsDir,
    startedAt: new Date().toISOString(),
  }
  const tmpPath = `${discoveryPath}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(discovery, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmpPath, discoveryPath)
  try {
    fs.chmodSync(discoveryPath, 0o600)
  } catch {
    // Ignore on platforms where chmod is unsupported.
  }

  let closed = false
  return {
    port: boundPort,
    url,
    token,
    discoveryPath,
    async close() {
      if (closed) return
      closed = true
      removeDiscoveryFileIfOwned(discoveryPath, token)
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
