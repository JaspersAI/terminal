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
import { BridgeProvider, type Bridge } from '@jaspers-ai/sdk'
import type { AgentEvent } from '../../../shared/agent/agent.ts'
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

function findById(nodes: readonly ChildNode[], id: string): Element | null {
  for (const node of nodes) {
    if (node.type === 'tag') {
      const el = node as Element
      if (el.attribs.id === id) return el
      const nested = findById(el.children, id)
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

function baseState(currentWorkspaceId: string): AppState {
  return {
    workspaces: [
      { id: 'tab1', name: 'Tab 1' },
      { id: 'tab2', name: 'Tab 2' },
    ],
    currentWorkspaceId,
    windows: [1],
    gridSize: EMPTY_GRID.size,
    grids: {
      tab1: { 1: EMPTY_GRID },
      tab2: { 1: EMPTY_GRID },
    },
    loops: { tab1: [], tab2: [] },
    closedLoops: { tab1: [], tab2: [] },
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
    voice: { providerId: 'jaspers', baseUrl: '', model: 'whisper', hasToken: true },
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
    updates: { version: '0.14.16', supported: false, status: 'idle', available: null, error: null },
  }
}

test('Central blocks command entry across tabs and surfaces while executing until stopped', async () => {
  installRendererHooks()

  const runCalls: { input: string; ask?: string }[] = []
  let resolveRun!: (reply: string) => void
  const callbacks: {
    emitEvent: ((event: AgentEvent) => void) | null
    pushState: ((next: AppState) => void) | null
  } = { emitEvent: null, pushState: null }
  let cleared = 0

  ;(globalThis as unknown as { window: unknown }).window = {
    app: {
      windowNumber: 1,
      initialTabId: null,
      state: {
        get: async () => baseState('tab1'),
        onChange: (listener: (next: AppState) => void) => {
          callbacks.pushState = listener
          return () => {
            callbacks.pushState = null
          }
        },
        dispatch: async () => undefined,
      },
      agent: {
        run: (input: string, ask?: string) => {
          runCalls.push({ input, ask })
          return new Promise<string>((resolve) => {
            resolveRun = resolve
          })
        },
        stop: async () => true,
        clear: async () => {
          cleared++
        },
        history: async () => [],
        running: async () => [],
        onEvent: (listener: (event: AgentEvent) => void) => {
          callbacks.emitEvent = listener
          return () => {
            callbacks.emitEvent = null
          }
        },
      },
    },
  }

  const { load } = await import('../../lib/state.ts')
  await load()
  const { Composer } = await import('./Composer.tsx')
  const { Chat } = await import('../../views/Chat.tsx')
  const { askCentral, clearCentralStore, toggleVoice } = await import('./request.ts')

  const chatPanel = {
    id: 'p1',
    elementId: 'e1',
    workspaceId: 'tab1',
    content: { kind: 'view' as const, view: 'core/chat' },
    state: {},
    output: null,
    summary: null,
    text: null,
    refreshedAt: null,
  }

  // Idle: both Composer and Docked Central inputs are enabled and no Stop button is shown.
  const idleComposer = parseDocument(renderToStaticMarkup(React.createElement(Composer)))
  const idleInput = findById(idleComposer.children, 'central-command-input')
  assert.ok(idleInput)
  assert.equal('disabled' in idleInput.attribs, false)
  assert.equal(findById(idleComposer.children, 'composer-stop'), null)

  // Start a Central run on Tab 1.
  const firstRun = askCentral('export comparison to md')
  assert.equal(runCalls.length, 1)
  callbacks.emitEvent?.({
    kind: 'start',
    runId: 'run1',
    origin: 'user',
    workspaceId: 'tab1',
    label: '',
    ask: runCalls[0]!.ask,
    central: true,
    request: 'export comparison to md',
  })

  // Second command, voice toggle, and clear are all blocked while Central is executing.
  await askCentral('move yourself to tab2')
  assert.equal(runCalls.length, 1, 'second Central command must not reach main while executing')
  clearCentralStore()
  assert.equal(cleared, 0, 'clearing Central must be blocked while executing')
  toggleVoice('command')

  const noopBridge: Bridge = {
    get: async () => undefined,
    subscribe: () => () => undefined,
    setState: async () => undefined,
    publish: async () => undefined,
    publishText: async () => undefined,
    runSource: async () => ({ kind: 'text', resultId: '', text: '' }),
    datasetRows: async () => [],
    openLink: async () => undefined,
    copyText: async () => undefined,
  }

  // Docked Central on Tab 1 disables input, voice, effort, and Clear while offering Stop.
  const busyChat = parseDocument(
    renderToStaticMarkup(
      React.createElement(BridgeProvider, { value: noopBridge }, React.createElement(Chat, { panel: chatPanel })),
    ),
  )
  assert.equal('disabled' in findById(busyChat.children, 'docked-chat-input')!.attribs, true)
  assert.equal('disabled' in findById(busyChat.children, 'docked-chat-voice')!.attribs, true)
  assert.equal('disabled' in findById(busyChat.children, 'docked-chat-effort')!.attribs, true)
  assert.equal('disabled' in findById(busyChat.children, 'docked-chat-clear')!.attribs, true)
  const dockedStop = findById(busyChat.children, 'docked-chat-stop')
  assert.ok(dockedStop)
  assert.equal('disabled' in dockedStop.attribs, false)
  assert.match(textOf(dockedStop), /Stop/)

  // Switching to Tab 2 keeps Top Command Line blocked and shows an enabled Stop button.
  callbacks.pushState?.(baseState('tab2'))
  const tab2Composer = parseDocument(renderToStaticMarkup(React.createElement(Composer)))
  const tab2Input = findById(tab2Composer.children, 'central-command-input')!
  assert.equal('disabled' in tab2Input.attribs, true)
  assert.equal('disabled' in findById(tab2Composer.children, 'central-voice-button')!.attribs, true)
  assert.equal('disabled' in findById(tab2Composer.children, 'central-effort-toggle')!.attribs, true)
  const topStop = findById(tab2Composer.children, 'composer-stop')
  assert.ok(topStop)
  assert.equal('disabled' in topStop.attribs, false)
  assert.match(textOf(topStop), /Stop/)

  // Stopping the running process unblocks Central immediately for a new command.
  callbacks.emitEvent?.({ kind: 'stopped', runId: 'run1' })
  resolveRun('')
  await firstRun

  const afterStopComposer = parseDocument(renderToStaticMarkup(React.createElement(Composer)))
  assert.equal('disabled' in findById(afterStopComposer.children, 'central-command-input')!.attribs, false)
  assert.equal(findById(afterStopComposer.children, 'composer-stop'), null)

  const secondRun = askCentral('now move yourself to tab2')
  assert.equal(runCalls.length, 2, 'Central accepts a new command once stopped')
  resolveRun('Moved to Tab 2.')
  await secondRun
})
