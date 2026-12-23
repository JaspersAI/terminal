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
import { createBuilderLoopHooks, runSaveTest } from './hooks.ts'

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

test('createBuilderLoopHooks keeps grouped writes active after install_plugin lands folder live and removes fixed-prompt contradiction', () => {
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

  // Before approval: active, prompt allows grouping with no contradiction.
  assert.equal(hooks.groupedWritesActive(), true)
  const [beforeFixed] = hooks.system()
  assert.match(beforeFixed!, /group the write_file calls into one response/)
  assert.doesNotMatch(beforeFixed!, /at most once per round/)
  assert.match(beforeFixed!, /pass test: \{ source:/)

  // After install_plugin approves: folder is now live=true, plugin.tsx still does not exist -> grouped writes MUST stay ON!
  live = true
  assert.equal(hooks.groupedWritesActive(), true)
  const [afterApprovalFixed] = hooks.system()
  assert.match(afterApprovalFixed!, /group the write_file calls into one response/)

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

  // Once plugin.tsx is written, grouped writes turn off so follow-up repairs stay single-file.
  hasEntry = true
  assert.equal(hooks.groupedWritesActive(), false)
  const [afterEntryFixed] = hooks.system()
  assert.match(afterEntryFixed!, /one file per round/)
})

test('createBuilderLoopHooks falls back to single-file mode with folder reconciliation on malformed grouped writes or timeouts', () => {
  const hooks = createBuilderLoopHooks({
    experiments: { groupedWrites: true, lowEffortWrites: false, testOnSave: false },
    provider: findProvider('llm', 'anthropic')!,
    defaultEffort: 'medium',
    reference: REF,
    request: 'Build rates feed',
    history: [],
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

  const rejected = hooks.beforeCalls([
    { id: 'c1', name: 'write_file', input: { path: 'styles.css', content: '.a{}' } },
    { id: 'c2', name: 'write_file', input: {} },
  ])
  assert.ok(rejected && 'reject' in rejected)
  assert.match(rejected.note, /package\.json/)
  assert.equal(hooks.hasFellBack(), true)
  assert.equal(hooks.groupedWritesActive(), false)
})

test('runSaveTest runs fresh read-only source check on save and returns actual rows so the model inspects them', async () => {
  const seenCalls: Array<{ sourceId: string; args: Record<string, unknown> }> = []
  const output = await runSaveTest({
    pluginId: 'rates',
    plugin: readyPlugin(),
    rawTest: { source: 'rates/series', input: { series: 'DGS10' } },
    lookupSource: () => ({ exists: true, writes: false, confirm: false, connection: null }),
    runFreshSource: async (sourceId, args) => {
      seenCalls.push({ sourceId, args })
      return '[{"date":"2026-12-22","value":null}]'
    },
  })
  assert.deepEqual(seenCalls, [{ sourceId: 'rates/series', args: { series: 'DGS10' } }])
  // Even bad rows (value: null) are returned directly for the model to inspect rather than blindly certified.
  assert.match(output ?? '', /"value":null/)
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

  // Builder passes no `ask` callback -> MUST fetch fresh.
  const builderRunSource = makeTools(undefined).find((t) => t.name === 'run_source')!
  await builderRunSource.run({ source: 'rates/series', input: { series: 'DGS10' } }, {
    workspaceId: 'ws1',
    runId: 'run1',
    signal: new AbortController().signal,
  } as never)
  assert.equal(seenOptions[0]?.fresh, true)

  // Ordinary orchestrator read passes `ask` -> keeps normal caching unless explicitly fresh.
  const normalRunSource = makeTools(async () => {}).find((t) => t.name === 'run_source')!
  await normalRunSource.run({ source: 'rates/series', input: { series: 'DGS10' } }, {
    workspaceId: 'ws1',
    runId: 'run2',
    signal: new AbortController().signal,
  } as never)
  assert.equal(seenOptions[1]?.fresh, undefined)
})

test('a socket drop after tool-call streaming begins throws immediately on attempt 0 and restates without outer retries', () => {
  // Even under 60 s (e.g. 5 s elapsed), afterToolCall=true must NOT retry in request.ts.
  const retryDecision = shouldRetryRoundError({
    message: 'Anthropic: stream terminated',
    attempt: 0,
    retryAfterMs: null,
    elapsedMs: 5_000,
    restateOnTimeout: true,
    afterToolCall: true,
  })
  assert.deepEqual(retryDecision, { action: 'throw', sleepInterrupted: false })

  // And agentLoop's resolveRoundFailure restates immediately with TIMEOUT_NOTE.
  const failureAction = resolveRoundFailure({
    message: 'Anthropic: stream terminated',
    cuts: 0,
    hasTools: true,
    quiet: true,
    spent: false,
    partial: false,
    elapsedMs: 5_000,
    afterToolCall: true,
  })
  assert.equal(failureAction.kind, 'restate')
  assert.equal(failureAction.cuts, 1)
})
