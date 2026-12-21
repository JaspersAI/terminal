import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ERR_ABORTED,
  isAbortedLoadError,
  navigateLocalBrowserView,
  type LocalBrowserNavHandlers,
  type LocalBrowserNavTarget,
} from './local-browser-nav.ts'

function createFakeNavTarget(initialUrl = 'https://example.com/', initiallyLoading = false) {
  let currentUrl = initialUrl
  let loading = initiallyLoading
  let destroyed = false
  let stopCount = 0
  let activeHandlers: LocalBrowserNavHandlers | null = null
  let unsubscribedCount = 0
  let loadImpl: (url: string) => Promise<void> = () => new Promise<void>(() => {})

  const target: LocalBrowserNavTarget = {
    loadURL: (url) => loadImpl(url),
    stop: () => {
      stopCount++
      loading = false
    },
    getURL: () => currentUrl,
    isLoadingMainFrame: () => loading,
    isDestroyed: () => destroyed,
    subscribe: (handlers) => {
      activeHandlers = handlers
      return () => {
        unsubscribedCount++
        if (activeHandlers === handlers) activeHandlers = null
      }
    },
  }

  return {
    target,
    setUrl: (u: string) => {
      currentUrl = u
    },
    setLoading: (v: boolean) => {
      loading = v
    },
    setDestroyed: (v: boolean) => {
      destroyed = v
    },
    setLoadImpl: (fn: (url: string) => Promise<void>) => {
      loadImpl = fn
    },
    get stopCount() {
      return stopCount
    },
    get activeHandlers() {
      return activeHandlers
    },
    get unsubscribedCount() {
      return unsubscribedCount
    },
    emitStart: (url: string, isMainFrame = true, isSameDocument = false) => {
      loading = true
      activeHandlers?.onDidStartNavigation(url, isMainFrame, isSameDocument)
    },
    emitDomReady: () => {
      activeHandlers?.onDomReady()
    },
    emitFinishLoad: () => {
      loading = false
      activeHandlers?.onDidFinishLoad()
    },
    emitStopLoading: () => {
      loading = false
      activeHandlers?.onDidStopLoading()
    },
    emitFailLoad: (code: number, desc: string, url: string, isMainFrame = true) => {
      loading = false
      activeHandlers?.onDidFailLoad(code, desc, url, isMainFrame)
    },
    emitDestroyed: () => {
      destroyed = true
      activeHandlers?.onDestroyed()
    },
  }
}

test('isAbortedLoadError recognizes Chromium ERR_ABORTED error shapes', () => {
  assert.equal(isAbortedLoadError({ errno: ERR_ABORTED }), true)
  assert.equal(isAbortedLoadError({ code: 'ERR_ABORTED' }), true)
  assert.equal(isAbortedLoadError(new Error('ERR_ABORTED (-3) loading url')), true)
  assert.equal(isAbortedLoadError(new Error('ERR_NAME_NOT_RESOLVED')), false)
  assert.equal(isAbortedLoadError(null), false)
})

test('navigateLocalBrowserView resolves promptly on normal loadURL + did-finish-load', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  fake.setLoadImpl(async (url) => {
    fake.emitStart(url)
    fake.setUrl(url)
    fake.emitDomReady()
    fake.emitFinishLoad()
  })

  const ac = new AbortController()
  const res = await navigateLocalBrowserView(fake.target, 'https://checkout.example.com/paynow?token=abc', {
    deadlineMs: Date.now() + 5_000,
    signal: ac.signal,
    label: 'Script navigation',
  })
  assert.equal(res.settledBy, 'load')
  assert.equal(res.url, 'https://checkout.example.com/paynow?token=abc')
  assert.equal(fake.activeHandlers, null)
  assert.equal(fake.unsubscribedCount, 1)
})

test('navigateLocalBrowserView proceeds via dom-ready grace when slow subresources hold did-finish-load', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  // loadURL never resolves because a slow analytics/fraud subresource hangs window.onload.
  fake.setLoadImpl(
    (url) =>
      new Promise<void>(() => {
        setTimeout(() => {
          fake.emitStart(url)
          fake.setUrl(url)
          fake.emitDomReady()
        }, 10)
      }),
  )

  const ac = new AbortController()
  const start = Date.now()
  const res = await navigateLocalBrowserView(fake.target, 'https://checkout.example.com/paynow?token=abc', {
    deadlineMs: Date.now() + 5_000,
    signal: ac.signal,
    label: 'Script navigation',
    domReadyGraceMs: 40,
  })
  assert.equal(res.settledBy, 'dom_ready')
  assert.equal(res.url, 'https://checkout.example.com/paynow?token=abc')
  assert.ok(Date.now() - start < 1_000, 'should settle quickly after dom-ready rather than waiting full deadline')
  assert.equal(fake.activeHandlers, null)
})

test('navigateLocalBrowserView rides client-side redirects that emit ERR_ABORTED (-3)', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  const tokenUrl = 'https://checkout.example.com/paynow?token=abc'
  const sessionUrl = 'https://checkout.example.com/checkout/session-123'

  fake.setLoadImpl(
    (url) =>
      new Promise<void>((_resolve, reject) => {
        setTimeout(() => {
          fake.emitStart(url)
          const err = Object.assign(new Error('ERR_ABORTED (-3)'), { errno: ERR_ABORTED, code: 'ERR_ABORTED' })
          fake.emitFailLoad(ERR_ABORTED, 'ERR_ABORTED', url)
          reject(err)
          setTimeout(() => {
            fake.emitStart(sessionUrl)
            fake.setUrl(sessionUrl)
            fake.emitDomReady()
            fake.emitFinishLoad()
          }, 25)
        }, 10)
      }),
  )

  const ac = new AbortController()
  const res = await navigateLocalBrowserView(fake.target, tokenUrl, {
    deadlineMs: Date.now() + 5_000,
    signal: ac.signal,
    label: 'Script navigation',
    redirectGraceMs: 250,
  })
  assert.equal(res.settledBy, 'load')
  assert.equal(res.url, sessionUrl)
  assert.equal(fake.activeHandlers, null)
})

test('navigateLocalBrowserView stops pre-existing stuck load and ignores its stale abort event', async () => {
  const fake = createFakeNavTarget('https://portal.example.com/login', true)
  const targetUrl = 'https://checkout.example.com/paynow?token=abc'

  fake.setLoadImpl(
    (url) =>
      new Promise<void>((resolve) => {
        // Stale abort arrives right after subscribe before our new navigation starts.
        setTimeout(() => {
          fake.emitFailLoad(ERR_ABORTED, 'ERR_ABORTED', 'https://portal.example.com/login')
          fake.emitStopLoading()
        }, 5)
        setTimeout(() => {
          fake.emitStart(url)
          fake.setUrl(url)
          fake.emitDomReady()
          fake.emitFinishLoad()
          resolve()
        }, 25)
      }),
  )

  const ac = new AbortController()
  const res = await navigateLocalBrowserView(fake.target, targetUrl, {
    deadlineMs: Date.now() + 5_000,
    signal: ac.signal,
    label: 'Script navigation',
    redirectGraceMs: 15,
  })
  assert.equal(fake.stopCount, 1)
  assert.equal(res.settledBy, 'load')
  assert.equal(res.url, targetUrl)
})

test('navigateLocalBrowserView calls stop() and rejects with target host when deadline expires before dom-ready', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  fake.setLoadImpl(() => new Promise<void>(() => {}))

  const ac = new AbortController()
  await assert.rejects(
    () =>
      navigateLocalBrowserView(fake.target, 'https://checkout.example.com/paynow?token=abc', {
        deadlineMs: Date.now() + 50,
        signal: ac.signal,
        label: 'Script navigation',
      }),
    /Script navigation timed out while loading checkout\.example\.com/,
  )
  assert.equal(fake.stopCount, 1)
  assert.equal(fake.activeHandlers, null)
})

test('navigateLocalBrowserView resolves via dom_ready if deadline expires after dom-ready already fired', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  fake.setLoadImpl(
    (url) =>
      new Promise<void>(() => {
        setTimeout(() => {
          fake.emitStart(url)
          fake.setUrl(url)
          fake.emitDomReady()
        }, 10)
      }),
  )

  const ac = new AbortController()
  const res = await navigateLocalBrowserView(fake.target, 'https://checkout.example.com/paynow', {
    deadlineMs: Date.now() + 50,
    signal: ac.signal,
    label: 'Script navigation',
    domReadyGraceMs: 5_000,
  })
  assert.equal(res.settledBy, 'dom_ready')
  assert.equal(fake.stopCount, 0)
})

test('navigateLocalBrowserView stops load immediately on AbortSignal cancellation', async () => {
  const fake = createFakeNavTarget('https://signin.example.com/')
  fake.setLoadImpl(() => new Promise<void>(() => {}))

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 20)

  await assert.rejects(
    () =>
      navigateLocalBrowserView(fake.target, 'https://checkout.example.com/paynow', {
        deadlineMs: Date.now() + 5_000,
        signal: ac.signal,
        label: 'Script navigation',
      }),
    /Script navigation was stopped/,
  )
  assert.equal(fake.stopCount, 1)
  assert.equal(fake.activeHandlers, null)
})

test('navigateLocalBrowserView rejects immediately on real load errors and view destruction', async () => {
  const fake1 = createFakeNavTarget('https://example.com/')
  fake1.setLoadImpl(
    (url) =>
      new Promise<void>(() => {
        setTimeout(() => {
          fake1.emitStart(url)
          fake1.emitFailLoad(-105, 'ERR_NAME_NOT_RESOLVED', url)
        }, 10)
      }),
  )
  await assert.rejects(
    () =>
      navigateLocalBrowserView(fake1.target, 'https://does-not-exist.invalid/', {
        deadlineMs: Date.now() + 5_000,
        signal: new AbortController().signal,
        label: 'Script navigation',
      }),
    /ERR_NAME_NOT_RESOLVED/,
  )

  const fake2 = createFakeNavTarget('https://example.com/')
  fake2.setLoadImpl(
    () =>
      new Promise<void>(() => {
        setTimeout(() => fake2.emitDestroyed(), 10)
      }),
  )
  await assert.rejects(
    () =>
      navigateLocalBrowserView(fake2.target, 'https://example.com/page', {
        deadlineMs: Date.now() + 5_000,
        signal: new AbortController().signal,
        label: 'Script navigation',
      }),
    /Browser view was closed/,
  )
})

test('navigateLocalBrowserView rejects ERR_ABORTED when no superseding navigation occurs', async () => {
  const fake = createFakeNavTarget('https://example.com/')
  fake.setLoadImpl(
    (url) =>
      new Promise<void>((_resolve, reject) => {
        setTimeout(() => {
          fake.emitStart(url)
          const err = Object.assign(new Error('ERR_ABORTED (-3)'), { errno: ERR_ABORTED, code: 'ERR_ABORTED' })
          fake.emitFailLoad(ERR_ABORTED, 'ERR_ABORTED', url)
          reject(err)
        }, 10)
      }),
  )

  await assert.rejects(
    () =>
      navigateLocalBrowserView(fake.target, 'https://example.com/aborted', {
        deadlineMs: Date.now() + 5_000,
        signal: new AbortController().signal,
        label: 'Script navigation',
        redirectGraceMs: 40,
      }),
    /Script navigation was aborted/,
  )
})
