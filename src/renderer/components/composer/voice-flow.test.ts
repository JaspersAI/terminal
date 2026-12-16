import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { parseDocument } from 'htmlparser2'
import type { ChildNode, Element } from 'domhandler'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readEye } from '../../../shared/app/eye.ts'
import { readProMode } from '../../../shared/app/pro-mode.ts'
import { EMPTY_COLLAB } from '../../../shared/collab/collab.ts'
import { EMPTY_GRID } from '../../../shared/grid/grid.ts'
import type { AppState } from '../../../shared/state.ts'

let hooksInstalled = false
function installRendererHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  const reactResolved = JSON.stringify(import.meta.resolve('react'))
  const ssrReactUrl = `data:text/javascript,${encodeURIComponent(
    [
      `import * as R from ${reactResolved};`,
      `export * from ${reactResolved};`,
      'export default R;',
      'export function useSyncExternalStore(sub, get, getServer) {',
      '  return R.useSyncExternalStore(sub, get, getServer ?? get);',
      '}',
    ].join('\n'),
  )}`
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL?.includes('/src/renderer/')) {
        return { url: ssrReactUrl, shortCircuit: true }
      }
      if (specifier.endsWith('.png') && context.parentURL?.includes('/src/renderer/')) {
        return { url: 'data:text/javascript,export default "data:image/png;base64,"', shortCircuit: true }
      }
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith('file:')
      ) {
        const dir = path.dirname(fileURLToPath(context.parentURL))
        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          const candidate = path.resolve(dir, `${specifier}${ext}`)
          if (fs.existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true }
          }
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.includes('/src/renderer/') && (url.endsWith('.tsx') || url.endsWith('.ts'))) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8').replaceAll('import.meta.glob', '(() => ({}))')
        const { code } = transformSync(source, {
          loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
          jsx: 'automatic',
          format: 'esm',
          target: 'esnext',
          sourcefile: fileURLToPath(url),
        })
        return { format: 'module', source: code, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
}

function findByAttr(nodes: readonly ChildNode[], attr: string, value?: string): Element | null {
  for (const node of nodes) {
    if (node.type === 'tag') {
      const el = node as Element
      if (attr in el.attribs && (value === undefined || el.attribs[attr] === value)) return el
      const nested = findByAttr(el.children, attr, value)
      if (nested) return nested
    }
  }
  return null
}

function textOf(node: ChildNode): string {
  if (node.type === 'text') return node.data
  if (node.type === 'tag') return (node as Element).children.map(textOf).join('')
  return ''
}

function baseState(overrides: Partial<AppState> = {}): AppState {
  return {
    workspaces: [{ id: 'tab1', name: 'Tab 1' }],
    currentWorkspaceId: 'tab1',
    windows: [1],
    gridSize: EMPTY_GRID.size,
    grids: { tab1: { 1: EMPTY_GRID } },
    loops: { tab1: [] },
    closedLoops: { tab1: [] },
    views: {},
    sources: {},
    plugins: {},
    installing: null,
    pluginAutoUpdate: true,
    connections: {},
    secretRequests: [],
    questions: [],
    notices: [],
    unread: 0,
    memories: [],
    tasks: [],
    llm: null,
    voice: { providerId: 'jaspers', baseUrl: '', model: 'chirp_3', hasToken: true },
    search: null,
    jaspers: { signedIn: true, email: null, reason: null },
    collab: EMPTY_COLLAB,
    termsAccepted: true,
    termsText: '',
    onboardingComplete: true,
    welcome: null,
    skills: {},
    disabledSkills: [],
    sourceApprovals: [],
    proMode: readProMode({}),
    eye: { ...readEye({}), asked: true, frames: 0, runs: 0, bytes: 0, lastCaptureAt: null },
    budgets: { dailyTokens: 25_000_000 },
    theme: 'dark',
    background: { openAtLogin: false, canOpenAtLogin: false },
    updates: { version: '0.14.17', supported: false, status: 'idle', available: null, error: null },
    ...overrides,
  }
}

test('missing microphone, rapid double-clicks, unconfigured voice, and open prompts produce clear dismissible recovery guidance without polluting the prompt bar', async () => {
  installRendererHooks()

  const callbacks: { pushState: ((next: AppState) => void) | null } = { pushState: null }
  let resolveMic!: (allowed: boolean) => void
  let micCalls = 0
  let getUserMediaCalls = 0

  ;(globalThis as unknown as { window: unknown }).window = {
    innerWidth: 1200,
    innerHeight: 800,
    app: {
      platform: 'win32',
      windowNumber: 1,
      initialTabId: null,
      state: {
        get: async () => baseState(),
        onChange: (listener: (next: AppState) => void) => {
          callbacks.pushState = listener
          return () => {
            callbacks.pushState = null
          }
        },
        dispatch: async () => undefined,
      },
      agent: {
        run: async () => '',
        stop: async () => true,
        clear: async () => undefined,
        history: async () => [],
        running: async () => [],
        onEvent: () => () => undefined,
      },
      voice: {
        requestMicrophone: () => {
          micCalls++
          return new Promise<boolean>((resolve) => {
            resolveMic = resolve
          })
        },
        transcribe: async () => '',
      },
      browser: {
        syncOrb: () => undefined,
        onOrbPointer: () => () => undefined,
      },
    },
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      onLine: true,
      mediaDevices: {
        getUserMedia: async () => {
          getUserMediaCalls++
          throw Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' })
        },
      },
    },
  })

  const { load } = await import('../../lib/state.ts')
  await load()
  const { Composer } = await import('./Composer.tsx')
  const { FloatingOrb } = await import('./Orb.tsx')
  const { VoiceBanner } = await import('../workspace/VoiceBanner.tsx')
  const { clearResponsePreview, clearVoiceIssue, setCentralDraft, setOrbOpen, toggleVoice } =
    await import('./request.ts')

  setOrbOpen(true)

  // 1. Rapid double-click on the Orb while opening the microphone must coalesce (not silently cancel
  //    before getUserMedia can run and diagnose the missing microphone).
  toggleVoice('orb', { hasVoice: true })
  toggleVoice('orb', { hasVoice: true })
  assert.equal(micCalls, 1)
  resolveMic(true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(getUserMediaCalls, 1)

  // VoiceBanner shows plain-English Windows recovery guidance (never raw "Requested device not found").
  const bannerDoc = parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner)))
  const banner = findByAttr(bannerDoc.children, 'data-voice-banner')
  assert.ok(banner, 'VoiceBanner must appear when no microphone is found')
  assert.equal(banner.attribs['data-voice-issue-kind'], 'no-microphone')
  assert.match(textOf(banner), /No microphone found/)
  assert.match(textOf(banner), /Windows Settings > System > Sound/)
  assert.doesNotMatch(textOf(banner), /Requested device not found/)
  assert.ok(findByAttr(bannerDoc.children, 'data-voice-banner-retry'))
  assert.ok(findByAttr(bannerDoc.children, 'data-voice-banner-dismiss'))

  // FloatingOrb shows compact feedback right at the Orb.
  const orbDoc = parseDocument(renderToStaticMarkup(React.createElement(FloatingOrb)))
  const orbFeedback = findByAttr(orbDoc.children, 'data-orb-feedback')
  assert.ok(orbFeedback, 'FloatingOrb must show status/error feedback')
  assert.match(textOf(orbFeedback), /No microphone found/)

  // Main prompt bar input is NOT polluted with a stale voice error.
  const composerDoc = parseDocument(renderToStaticMarkup(React.createElement(Composer)))
  const input = findByAttr(composerDoc.children, 'id', 'central-command-input')
  assert.ok(input)
  assert.equal(input.attribs.value ?? '', '')

  // Clicking/clearing preview or typing clears the voice issue cleanly so it never goes stale.
  clearResponsePreview()
  assert.equal(
    findByAttr(parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner))).children, 'data-voice-banner'),
    null,
  )

  // 2. Clicking the Orb when no voice provider is configured explains why and offers Voice settings.
  callbacks.pushState?.(baseState({ voice: null }))
  toggleVoice('orb', { hasVoice: false })
  const noProviderBanner = parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner)))
  assert.equal(
    findByAttr(noProviderBanner.children, 'data-voice-banner')?.attribs['data-voice-issue-kind'],
    'no-provider',
  )
  assert.ok(findByAttr(noProviderBanner.children, 'data-voice-banner-settings'))
  const noProviderOrb = parseDocument(renderToStaticMarkup(React.createElement(FloatingOrb)))
  assert.match(textOf(findByAttr(noProviderOrb.children, 'data-orb-feedback')!), /No voice provider/)
  assert.equal(
    findByAttr(noProviderOrb.children, 'id', 'talk')?.attribs['aria-label'],
    'Add a voice provider in Settings to talk',
  )

  // Typing clears the banner immediately.
  setCentralDraft('aapl')
  assert.equal(
    findByAttr(parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner))).children, 'data-voice-banner'),
    null,
  )
  setCentralDraft('')

  // 3. Clicking the Orb while a QuestionField prompt is open explains why voice is paused instead of
  //    silently doing nothing.
  callbacks.pushState?.(
    baseState({
      questions: [{ id: 'q1', text: 'Which ticker?', choices: ['AAPL', 'MSFT'] }],
    }),
  )
  toggleVoice('orb', { hasVoice: true, hasQuestion: true })
  const promptBanner = parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner)))
  assert.equal(findByAttr(promptBanner.children, 'data-voice-banner')?.attribs['data-voice-issue-kind'], 'central-busy')
  assert.match(textOf(findByAttr(promptBanner.children, 'data-voice-banner')!), /Finish or close the prompt at the top/)

  // Closing the Orb clears orb-originated issues.
  setOrbOpen(false)
  assert.equal(
    findByAttr(parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner))).children, 'data-voice-banner'),
    null,
  )

  // Explicit dismiss also clears command-originated issues.
  toggleVoice('command', { hasVoice: false })
  assert.ok(
    findByAttr(parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner))).children, 'data-voice-banner'),
  )
  clearVoiceIssue()
  assert.equal(
    findByAttr(parseDocument(renderToStaticMarkup(React.createElement(VoiceBanner))).children, 'data-voice-banner'),
    null,
  )
})
