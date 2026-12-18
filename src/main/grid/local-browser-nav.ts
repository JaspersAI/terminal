// Pure navigation controller for Terminal's dedicated local browser window.
// Handles slow-subresource pages (dom-ready grace), client-side redirects (ERR_ABORTED / -3),
// pre-existing hung loads (stop before navigating), and strict deadline/AbortSignal cleanup.

export const ERR_ABORTED = -3
export const LOCAL_BROWSER_DOM_READY_GRACE_MS = 5_000
export const LOCAL_BROWSER_REDIRECT_GRACE_MS = 1_500

export interface LocalBrowserNavHandlers {
  onDidStartNavigation: (url: string, isMainFrame: boolean, isSameDocument: boolean) => void
  onDomReady: () => void
  onDidFinishLoad: () => void
  onDidStopLoading: () => void
  onDidFailLoad: (errorCode: number, errorDescription: string, validatedUrl: string, isMainFrame: boolean) => void
  onDestroyed: () => void
}

export interface LocalBrowserNavTarget {
  loadURL: (url: string) => Promise<void>
  stop: () => void
  getURL: () => string
  isLoadingMainFrame: () => boolean
  isDestroyed: () => boolean
  subscribe: (handlers: LocalBrowserNavHandlers) => () => void
}

export interface LocalBrowserNavResult {
  settledBy: 'load' | 'dom_ready' | 'redirect'
  url: string
}

export function isAbortedLoadError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const record = err as { errno?: unknown; code?: unknown; message?: unknown }
  return (
    record.errno === ERR_ABORTED ||
    record.code === 'ERR_ABORTED' ||
    (typeof record.message === 'string' && record.message.includes('ERR_ABORTED'))
  )
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl
  } catch {
    return rawUrl
  }
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/**
 * Navigates `target` to `url` with bounded waiting:
 * - Cancels any wedged in-flight main-frame load before starting the new navigation.
 * - Rides benign `ERR_ABORTED` (-3) rejections caused by immediate client-side/token redirects.
 * - Proceeds after `domReadyGraceMs` once `dom-ready` has fired, so slow subresources/beacons do
 *   not stall automation waiting for `window.onload` (`did-finish-load`).
 * - Calls `target.stop()` on timeout or `AbortSignal` cancellation so Chromium never stays wedged.
 */
export function navigateLocalBrowserView(
  target: LocalBrowserNavTarget,
  url: string,
  options: {
    deadlineMs: number
    signal: AbortSignal
    label: string
    domReadyGraceMs?: number
    redirectGraceMs?: number
  },
): Promise<LocalBrowserNavResult> {
  const { deadlineMs, signal, label } = options
  const domReadyGraceMs = Math.max(0, options.domReadyGraceMs ?? LOCAL_BROWSER_DOM_READY_GRACE_MS)
  const redirectGraceMs = Math.max(0, options.redirectGraceMs ?? LOCAL_BROWSER_REDIRECT_GRACE_MS)

  if (signal.aborted) {
    return Promise.reject(new Error(`${label} was stopped.`))
  }
  if (target.isDestroyed()) {
    return Promise.reject(new Error(`Browser view was closed during ${label.toLowerCase()}.`))
  }
  const initialRemaining = deadlineMs - Date.now()
  if (initialRemaining <= 0) {
    return Promise.reject(new Error(`${label} timed out.`))
  }

  const safeUrl = (): string => {
    try {
      return target.isDestroyed() ? '' : target.getURL()
    } catch {
      return ''
    }
  }
  const safeStop = (): void => {
    try {
      if (!target.isDestroyed()) target.stop()
    } catch {
      // Ignore stop errors if the WebContents is already closing.
    }
  }

  const initialUrl = safeUrl()
  if (target.isLoadingMainFrame()) {
    safeStop()
  }

  return new Promise<LocalBrowserNavResult>((resolve, reject) => {
    let settled = false
    let sawMainFrameStart = false
    let domReadyReached = false
    let domReadyGraceTimer: ReturnType<typeof setTimeout> | null = null
    let abortedGraceTimer: ReturnType<typeof setTimeout> | null = null
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null
    let unsubscribe: (() => void) | null = null

    const clearDomReadyGrace = (): void => {
      if (domReadyGraceTimer) {
        clearTimeout(domReadyGraceTimer)
        domReadyGraceTimer = null
      }
    }
    const clearAbortedGrace = (): void => {
      if (abortedGraceTimer) {
        clearTimeout(abortedGraceTimer)
        abortedGraceTimer = null
      }
    }
    const cleanup = (): void => {
      clearDomReadyGrace()
      clearAbortedGrace()
      if (deadlineTimer) {
        clearTimeout(deadlineTimer)
        deadlineTimer = null
      }
      signal.removeEventListener('abort', onAbort)
      if (unsubscribe) {
        const unsub = unsubscribe
        unsubscribe = null
        try {
          unsub()
        } catch {
          // Ignore teardown errors.
        }
      }
    }
    const finishResolve = (result: LocalBrowserNavResult): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const remainingMs = (): number => Math.max(0, deadlineMs - Date.now())

    const armAbortedGrace = (reason: string): void => {
      if (settled || abortedGraceTimer) return
      const waitMs = Math.min(redirectGraceMs, remainingMs())
      abortedGraceTimer = setTimeout(() => {
        abortedGraceTimer = null
        if (settled) return
        if (domReadyReached) {
          finishResolve({ settledBy: 'dom_ready', url: safeUrl() })
          return
        }
        const curUrl = safeUrl()
        if (!target.isLoadingMainFrame() && isHttpUrl(curUrl) && curUrl !== initialUrl) {
          finishResolve({ settledBy: 'redirect', url: curUrl })
          return
        }
        finishReject(new Error(`${label} was aborted (${reason || 'ERR_ABORTED'}).`))
      }, waitMs)
      abortedGraceTimer.unref?.()
    }

    const onAbort = (): void => {
      safeStop()
      finishReject(new Error(`${label} was stopped.`))
    }

    signal.addEventListener('abort', onAbort, { once: true })

    deadlineTimer = setTimeout(() => {
      deadlineTimer = null
      if (settled) return
      if (domReadyReached) {
        finishResolve({ settledBy: 'dom_ready', url: safeUrl() })
        return
      }
      safeStop()
      const current = safeUrl() || 'none'
      finishReject(new Error(`${label} timed out while loading ${safeHost(url)} (current URL: ${current}).`))
    }, initialRemaining)
    deadlineTimer.unref?.()

    unsubscribe = target.subscribe({
      onDidStartNavigation: (_navUrl, isMainFrame, isSameDocument) => {
        if (settled || !isMainFrame || isSameDocument) return
        sawMainFrameStart = true
        domReadyReached = false
        clearDomReadyGrace()
        clearAbortedGrace()
      },
      onDomReady: () => {
        if (settled) return
        sawMainFrameStart = true
        domReadyReached = true
        clearAbortedGrace()
        clearDomReadyGrace()
        const waitMs = Math.min(domReadyGraceMs, remainingMs())
        domReadyGraceTimer = setTimeout(() => {
          domReadyGraceTimer = null
          if (settled || !domReadyReached) return
          finishResolve({ settledBy: 'dom_ready', url: safeUrl() })
        }, waitMs)
        domReadyGraceTimer.unref?.()
      },
      onDidFinishLoad: () => {
        if (settled) return
        if (sawMainFrameStart || domReadyReached) {
          finishResolve({ settledBy: 'load', url: safeUrl() })
        }
      },
      onDidStopLoading: () => {
        if (settled) return
        if (domReadyReached) {
          finishResolve({ settledBy: 'load', url: safeUrl() })
        }
      },
      onDidFailLoad: (errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (settled || !isMainFrame) return
        if (errorCode === ERR_ABORTED) {
          if (!sawMainFrameStart) return
          armAbortedGrace(errorDescription || 'ERR_ABORTED')
          return
        }
        const hostNote = validatedUrl ? ` while loading ${safeHost(validatedUrl)}` : ''
        finishReject(new Error(`${label} failed (${errorDescription || `error ${errorCode}`})${hostNote}.`))
      },
      onDestroyed: () => {
        finishReject(new Error(`Browser view was closed during ${label.toLowerCase()}.`))
      },
    })

    let loadPromise: Promise<void>
    try {
      loadPromise = target.loadURL(url)
    } catch (err) {
      finishReject(err instanceof Error ? err : new Error(String(err)))
      return
    }

    loadPromise.then(
      () => {
        if (!settled) {
          finishResolve({ settledBy: 'load', url: safeUrl() })
        }
      },
      (err: unknown) => {
        if (settled) return
        if (isAbortedLoadError(err)) {
          armAbortedGrace(err instanceof Error ? err.message : 'ERR_ABORTED')
          return
        }
        finishReject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}
