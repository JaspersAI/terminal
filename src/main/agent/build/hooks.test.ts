import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { defineSource } from '@jaspers-ai/sdk/define'
import { resolveRoundFailure } from '../../../shared/agent/stop.ts'
import { shouldRetryRoundError } from '../../../shared/llm/limits.ts'
import { findProvider } from '../../../shared/llm/providers.ts'
import type { Reference } from '../../../shared/agent/build/prompt.ts'
import type { PluginInfo } from '../../../shared/state.ts'
import { createSourceTools } from '../tools/source-tools.ts'
import { createBuilderLoopHooks, createSaveHandler, runSaveTest } from './hooks.ts'

const REF: Reference = {
  sdk: '# SDK',
  tutorial: '# Tutorial',
  types: [{ path: 'context.ts', content: 'export interface BackendContext {}' }],
  templates: [{ name: 'feed', files: [{ path: 'plugin.tsx', content: 'export default {}' }] }],
}

function readyPlugin(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: 'rates',
    dir: '/tmp/rates',
    status: 'ready',
    version: 1,
    sources: ['rates/series'],
    views: [],
    errors: [],
    capabilities: [],
    frames: [],
    secrets: [],
    connections: [],
    skills: [],
    host: 'ready',
    jobs: [],
    usage: { calls: 0, input: 0, output: 0 },
    origin: 'built',
    install: null,
    built: null,
    ...over,
  }
}

test('createBuilderLoopHooks keeps the 64 KB fixed prompt byte-identical across the whole build (no cache bust) and preserves file-splitting guidance', () => {
  let live = false
  let hasEntry = false
  const history: Parameters<typeof createBuilderLoopHooks>[0]['history'] = []
  const hooks = createBuilderLoopHooks({
    experiments: { groupedWrites: true, lowEffortWrites: true, testOnSave: true },
    provider: findProvider('llm', 'jaspers')!,
    defaultEffort: 'medium',
    reference: REF,
    request: 'Build a rates feed plugin',
    history,
    startedLive: false,
    isLive: () => live,
    hasEntry: () => hasEntry,
    listFiles: () => (hasEntry ? [{ path: 'plugin.tsx', size: 100 }] : []),
    pluginInfo: () => (hasEntry ? readyPlugin() : undefined),
    runContext: () => ({
      request: 'Build a rates feed plugin',
      id: 'rates',
      taken: [],
      search: false,
      platform: 'linux',
      live,
      begun: false,
      built: [],
    }),
  })

  // Before approval: groupedWrites active, fixed prompt includes file-splitting guidance and no contradiction.
  assert.equal(hooks.groupedWritesActive(), true)
  const [beforeFixed] = hooks.system()
  assert.match(beforeFixed!, /group the write_file calls into one response/)
  assert.match(beforeFixed!, /split static datasets, calculations, and view sections across separate files/)
  assert.doesNotMatch(beforeFixed!, /at most once per round/)
  assert.match(beforeFixed!, /pass test: \{ source:/)

  // After install_plugin lands folder live: groupedWrites STILL active and fixed prompt is strictly identical.
  live = true
  assert.equal(hooks.groupedWritesActive(), true)
  const [afterApprovalFixed] = hooks.system()
  assert.equal(afterApprovalFixed, beforeFixed)

  // beforeCalls reorders plugin.tsx last without discarding valid writes.
  const reordered = hooks.beforeCalls([
    { id: 'c1', name: 'write_file', input: { path: 'plugin.tsx', content: 'export default {}' } },
    { id: 'c2', name: 'write_file', input: { path: 'package.json', content: '{"name":"rates"}' } },
  ])
  assert.ok(reordered && 'calls' in reordered)
  assert.deepEqual(
    reordered.calls.map((c) => c.input.path),
    ['package.json', 'plugin.tsx'],
  )

  // After plugin.tsx exists AND after fallback: runtime gate turns off, yet fixed prompt stays byte-identical (0 cache bust!).
  hasEntry = true
  assert.equal(hooks.groupedWritesActive(), false)
  assert.equal(hooks.system()[0], beforeFixed)
  hooks.onTimeoutOrCut()
  assert.equal(hooks.hasFellBack(), true)
  assert.equal(hooks.system()[0], beforeFixed)
})

test('createBuilderLoopHooks respects explicit pinned effort and falls back with folder reconciliation on malformed grouped calls', () => {
  const history: Parameters<typeof createBuilderLoopHooks>[0]['history'] = [
    { role: 'user', text: 'Build rates feed' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'c1', name: 'install_plugin', input: { purpose: 'Rates' } }],
      raw: null,
    },
    { role: 'tool', results: [{ callId: 'c1', output: 'rates: approved', isError: false }] },
  ]
  const pinnedHooks = createBuilderLoopHooks({
    experiments: { groupedWrites: true, lowEffortWrites: true, testOnSave: false },
    provider: findProvider('llm', 'anthropic')!,
    defaultEffort: 'high',
    explicitEffort: true,
    reference: REF,
    request: 'Build rates feed',
    history,
    startedLive: false,
    isLive: () => true,
    hasEntry: () => false,
    listFiles: () => [{ path: 'package.json', size: 80 }],
    pluginInfo: () => undefined,
    runContext: () => ({
      request: 'Build rates feed',
      id: 'rates',
      taken: [],
      search: false,
      platform: 'linux',
      live: true,
      begun: false,
      built: [],
    }),
  })
  // Pinned effort is never downgraded to low.
  assert.equal(pinnedHooks.roundEffort(), 'high')

  const rejected = pinnedHooks.beforeCalls([
    { id: 'c1', name: 'write_file', input: { path: 'styles.css', content: '.a{}' } },
    { id: 'c2', name: 'write_file', input: {} },
  ])
  assert.ok(rejected && 'reject' in rejected)
  assert.match(rejected.note, /package\.json/)
  assert.equal(pinnedHooks.hasFellBack(), true)
  assert.equal(pinnedHooks.groupedWritesActive(), false)

  // Even AFTER fallback, a second malformed grouped batch is STILL rejected before hitting disk.
  const rejectedAgain = pinnedHooks.beforeCalls([
    { id: 'c3', name: 'write_file', input: { path: 'styles.css', content: '.a{}' } },
    { id: 'c4', name: 'write_file', input: {} },
  ])
  assert.ok(rejectedAgain && 'reject' in rejectedAgain)

  // Resumed staged build that already has plugin.tsx gets single-file prompt from round 1 (no prompt/gate mismatch).
  const resumedHooks = createBuilderLoopHooks({
    experiments: { groupedWrites: true, lowEffortWrites: false, testOnSave: false },
    provider: findProvider('llm', 'anthropic')!,
    defaultEffort: 'medium',
    reference: REF,
    request: 'Resume rates feed',
    history: [],
    startedLive: false,
    isLive: () => false,
    hasEntry: () => true,
    listFiles: () => [{ path: 'plugin.tsx', size: 500 }],
    pluginInfo: () => undefined,
    runContext: () => ({
      request: 'Resume rates feed',
      id: 'rates',
      taken: [],
      search: false,
      platform: 'linux',
      live: false,
      begun: true,
      built: [],
    }),
  })
  assert.equal(resumedHooks.groupedWritesActive(), false)
  assert.match(resumedHooks.system()[0]!, /one file per round/)
})

test('createSaveHandler enforces noStore/viewer privacy, reports pre-build/malformed skips explicitly, and returns fresh rows on ready saves', async () => {
  let canBuild = false
  let ranFresh = 0
  let sourceMeta: { exists: boolean; noStore?: boolean; scope?: string; writes?: boolean } = { exists: true }
  const afterSave = createSaveHandler({
    pluginId: 'rates',
    testOnSave: true,
    canBuild: () => canBuild,
    rebuild: () => {},
    waitForBuild: async () => readyPlugin(),
    describeBuild: (_info, id) => `${id}: ready (build 1)`,
    lookupSource: () => sourceMeta,
    runFreshSource: async () => {
      ranFresh++
      return '[{"date":"2026-12-22","value":null}]'
    },
  })

  // Before plugin.tsx / live: test is NOT silently ignored.
  const preBuild = await afterSave('Wrote package.json.', { source: 'rates/series' })
  assert.match(preBuild, /Test skipped: install the plugin and write plugin\.tsx/)
  assert.equal(ranFresh, 0)

  canBuild = true
  // Malformed test object returns explicit skip note.
  const malformed = await afterSave('Wrote plugin.tsx.', { input: { series: 'DGS10' } })
  assert.match(malformed, /Test skipped: pass test as/)
  assert.equal(ranFresh, 0)

  // noStore source MUST NOT run via write_file/edit_file so its output never leaks to logs/Eye/threads.
  sourceMeta = { exists: true, noStore: true }
  const noStoreRes = await afterSave('Wrote plugin.tsx.', { source: 'rates/series' })
  assert.match(noStoreRes, /marked noStore/)
  assert.equal(ranFresh, 0)

  // viewer-scoped source MUST NOT run via write_file/edit_file.
  sourceMeta = { exists: true, scope: 'viewer' }
  const viewerRes = await afterSave('Wrote plugin.tsx.', { source: 'rates/series' })
  assert.match(viewerRes, /viewer-scoped/)
  assert.equal(ranFresh, 0)

  // Read-only public source runs fresh and returns actual rows (even bad null rows) for the model to inspect.
  sourceMeta = { exists: true }
  const okRes = await afterSave('Wrote plugin.tsx.', { source: 'rates/series', input: { series: 'DGS10' } })
  assert.equal(ranFresh, 1)
  assert.match(okRes, /rates: ready \(build 1\)/)
  assert.match(okRes, /"value":null/)

  // Direct runSaveTest with undefined rawTest returns null.
  assert.equal(
    await runSaveTest({
      pluginId: 'rates',
      plugin: readyPlugin(),
      rawTest: undefined,
      lookupSource: () => ({ exists: true }),
      runFreshSource: async () => '',
    }),
    null,
  )
})

test('builder run_source always passes fresh: true so code fixes never read stale 60s cached rows', async () => {
  const seenOptions: Array<{ fresh?: boolean }> = []
  const sourceDef = defineSource({
    description: 'Test series',
    hosts: ['example.com'],
    input: z.object({ series: z.string() }),
    async run() {
      return [{ date: '2026-12-22', value: 4.18 }]
    },
  })
  const runnerSource = { id: 'rates/series', plugin: 'rates', def: sourceDef, connection: null }

  const makeTools = (ask?: (plugin: string) => Promise<void>) =>
    createSourceTools({
      ask,
      approvalDeps: {} as never,
      hasPendingPluginRegistration: () => false,
      waitForPluginRegistration: async () => {},
      getSource: (id) => (id === 'rates/series' ? runnerSource : undefined),
      allSources: () => [runnerSource],
      state: () => ({ sources: {}, connections: {} }),
      runSource: async (_id, _args, options) => {
        seenOptions.push({ fresh: options.fresh })
        return { kind: 'dataset', datasetId: 'd1', rowCount: 1, meta: {}, text: '[{"date":"2026-12-22","value":4.18}]' }
      },
    })

  const builderRunSource = makeTools(undefined).find((t) => t.name === 'run_source')!
  await builderRunSource.run({ source: 'rates/series', input: { series: 'DGS10' } }, {
    workspaceId: 'ws1',
    runId: 'run1',
    signal: new AbortController().signal,
  } as never)
  assert.equal(seenOptions[0]?.fresh, true)

  const normalRunSource = makeTools(async () => {}).find((t) => t.name === 'run_source')!
  await normalRunSource.run({ source: 'rates/series', input: { series: 'DGS10' } }, {
    workspaceId: 'ws1',
    runId: 'run2',
    signal: new AbortController().signal,
  } as never)
  assert.equal(seenOptions[1]?.fresh, undefined)
})

test('brief (<60s) mid-tool-call socket drops get exactly 1 clean retry without false size/effort penalties, while >=60s stalls restate immediately', () => {
  // Brief 5s network blip mid-tool-call: attempt 0 retries once; attempt 1 throws; never triggers false TIMEOUT_NOTE/cuts++.
  const firstBlip = shouldRetryRoundError(
    {
      message: 'Anthropic: stream terminated',
      attempt: 0,
      retryAfterMs: null,
      elapsedMs: 5_000,
      restateOnTimeout: true,
      afterToolCall: true,
    },
    () => 0.5,
  )
  assert.equal(firstBlip.action, 'retry')

  // Brief 5s network blip mid-tool-call after a prior 503 retry (attempt=1, toolCallDrops=0) STILL gets its 1 clean retry!
  const blipAfter503 = shouldRetryRoundError(
    {
      message: 'Anthropic: stream terminated',
      attempt: 1,
      retryAfterMs: null,
      elapsedMs: 5_000,
      restateOnTimeout: true,
      afterToolCall: true,
      toolCallDrops: 0,
    },
    () => 0.5,
  )
  assert.equal(blipAfter503.action, 'retry')

  const secondBlip = shouldRetryRoundError({
    message: 'Anthropic: stream terminated',
    attempt: 2,
    retryAfterMs: null,
    elapsedMs: 5_000,
    restateOnTimeout: true,
    afterToolCall: true,
    toolCallDrops: 1,
  })
  assert.deepEqual(secondBlip, { action: 'throw', sleepInterrupted: false })

  const blipOutcome = resolveRoundFailure({
    message: 'Anthropic: stream terminated',
    cuts: 0,
    hasTools: true,
    quiet: true,
    spent: false,
    partial: false,
    elapsedMs: 5_000,
  })
  assert.deepEqual(blipOutcome, { kind: 'throw', cuts: 0 })

  // Real >=60s stall/proxy drop (e.g. Cloudflare ~100s kill on buffered stream): throws on attempt 0 and restates cleanly.
  const stallRetry = shouldRetryRoundError({
    message: 'Jaspers: stream terminated',
    attempt: 0,
    retryAfterMs: null,
    elapsedMs: 100_000,
    restateOnTimeout: true,
    afterToolCall: false,
  })
  assert.deepEqual(stallRetry, { action: 'throw', sleepInterrupted: false })

  const stallOutcome = resolveRoundFailure({
    message: 'Jaspers: stream terminated',
    cuts: 0,
    hasTools: true,
    quiet: true,
    spent: false,
    partial: false,
    elapsedMs: 100_000,
  })
  assert.equal(stallOutcome.kind, 'restate')
  assert.equal(stallOutcome.cuts, 1)
})
