import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Turn } from '../../llm/llm.ts'
import { findProvider } from '../../llm/providers.ts'
import type { PluginInfo } from '../../state.ts'
import {
  DEFAULT_BUILDER_EXPERIMENTS,
  isGroupedWriteEligibleRoute,
  isLowEffortWriteEligibleRoute,
  parseSaveTestSpec,
  prepareGroupedWriteCalls,
  readBuilderExperiments,
  reconcileFolderNote,
  resolveBuilderRoundEffort,
  shouldEnableGroupedWrites,
  validateSaveTestTarget,
} from './experiments.ts'

function pluginInfo(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: 'bench-rates',
    dir: '/tmp/plugins/bench-rates',
    status: 'ready',
    version: 2,
    sources: ['bench-rates/series'],
    views: ['bench-rates/table'],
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
    built: { purpose: 'Rates feed', at: '2026-12-23T00:00:00.000Z' },
    ...over,
  }
}

test('all builder experiments default to disabled and parse opt-in env flags cleanly', () => {
  assert.deepEqual(DEFAULT_BUILDER_EXPERIMENTS, {
    groupedWrites: false,
    lowEffortWrites: false,
    testOnSave: false,
  })
  assert.deepEqual(readBuilderExperiments({}), DEFAULT_BUILDER_EXPERIMENTS)
  assert.deepEqual(
    readBuilderExperiments({
      JASPERS_BUILD_GROUPED_WRITES: '1',
      JASPERS_BUILD_LOW_EFFORT_WRITES: 'true',
      JASPERS_BUILD_TEST_ON_SAVE: '1',
    }),
    { groupedWrites: true, lowEffortWrites: true, testOnSave: true },
  )
  // Backward-compatible alias for TSK-381 switch.
  assert.equal(readBuilderExperiments({ JASPERS_BUILD_VERIFIED_HANDOFF: '1' }).testOnSave, true)
})

test('TSK-379 grouped writes stay active after install_plugin until plugin.tsx exists, include jaspers opt-in, reorder plugin.tsx last, and only reject malformed calls', () => {
  const anthropic = findProvider('llm', 'anthropic')!
  const bedrock = findProvider('llm', 'bedrock')!
  const openai = findProvider('llm', 'openai')!
  const jaspers = findProvider('llm', 'jaspers')!
  const ollama = findProvider('llm', 'ollama')!

  assert.equal(isGroupedWriteEligibleRoute(anthropic), true)
  assert.equal(isGroupedWriteEligibleRoute(bedrock), true)
  assert.equal(isGroupedWriteEligibleRoute(openai), true)
  assert.equal(isGroupedWriteEligibleRoute(jaspers), true)
  assert.equal(isGroupedWriteEligibleRoute(ollama), false)

  const enabled = { ...DEFAULT_BUILDER_EXPERIMENTS, groupedWrites: true }
  // New plugin (startedLive=false) before plugin.tsx is written stays enabled even after install_plugin lands folder live.
  assert.equal(
    shouldEnableGroupedWrites({
      experiments: enabled,
      provider: jaspers,
      startedLive: false,
      hasEntry: false,
      fellBack: false,
    }),
    true,
  )
  // Turns off once plugin.tsx exists.
  assert.equal(
    shouldEnableGroupedWrites({
      experiments: enabled,
      provider: jaspers,
      startedLive: false,
      hasEntry: true,
      fellBack: false,
    }),
    false,
  )
  // Live edits (startedLive=true) never batch.
  assert.equal(
    shouldEnableGroupedWrites({
      experiments: enabled,
      provider: anthropic,
      startedLive: true,
      hasEntry: false,
      fellBack: false,
    }),
    false,
  )
  // Fallback disables grouping for the remainder of the build run.
  assert.equal(
    shouldEnableGroupedWrites({
      experiments: enabled,
      provider: anthropic,
      startedLive: false,
      hasEntry: false,
      fellBack: true,
    }),
    false,
  )

  // Intact valid batches (even > 8 KiB) are NEVER thrown away after generation.
  const largeIntact = prepareGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'a.ts', content: 'x'.repeat(6000) } },
    { id: 'c2', name: 'write_file', input: { path: 'plugin.tsx', content: 'y'.repeat(6000) } },
  ])
  assert.equal(largeIntact.kind, 'ok')
  if (largeIntact.kind === 'ok') {
    assert.equal(largeIntact.reordered, false)
    assert.equal(largeIntact.calls.length, 2)
  }

  // Misordered valid batch puts plugin.tsx last instead of discarding paid-for output.
  const misordered = prepareGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'plugin.tsx', content: 'export default {}' } },
    { id: 'c2', name: 'write_file', input: { path: 'package.json', content: '{"name":"x"}' } },
    { id: 'c3', name: 'write_file', input: { path: 'Table.tsx', content: 'export const Table = () => null' } },
  ])
  assert.equal(misordered.kind, 'ok')
  if (misordered.kind === 'ok') {
    assert.equal(misordered.reordered, true)
    assert.deepEqual(
      misordered.calls.map((c) => c.input.path),
      ['package.json', 'Table.tsx', 'plugin.tsx'],
    )
  }

  // Malformed JSON turned into {} is rejected BEFORE any file hits disk.
  const malformed = prepareGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'package.json', content: '{"name":"x"}' } },
    { id: 'c2', name: 'write_file', input: {} },
  ])
  assert.equal(malformed.kind, 'reject')

  // Reconciliation note lists actual files on disk.
  const note = reconcileFolderNote([{ path: 'package.json', size: 80 }], 'Grouped write cut off.')
  assert.match(note, /package\.json/)
  assert.match(note, /one file per round/i)
})

test('TSK-380 low-effort write rounds apply only post-approval on routine settled writes for cache-safe effort routes', () => {
  const anthropic = findProvider('llm', 'anthropic')!
  const openai = findProvider('llm', 'openai')!
  const jaspers = findProvider('llm', 'jaspers')!
  const ollama = findProvider('llm', 'ollama')!

  assert.equal(isLowEffortWriteEligibleRoute(anthropic), true)
  assert.equal(isLowEffortWriteEligibleRoute(openai), true)
  assert.equal(isLowEffortWriteEligibleRoute(jaspers), false)
  assert.equal(isLowEffortWriteEligibleRoute(ollama), false)

  const enabled = { ...DEFAULT_BUILDER_EXPERIMENTS, lowEffortWrites: true }
  const afterInstall: Turn[] = [
    { role: 'user', text: 'Build FRED series feed and table' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'c1', name: 'install_plugin', input: { purpose: 'FRED' } }],
      raw: null,
    },
    { role: 'tool', results: [{ callId: 'c1', output: 'fred: approved', isError: false }] },
  ]
  const base = {
    experiments: enabled,
    provider: anthropic,
    defaultEffort: 'medium' as const,
    explicitEffort: false,
    live: true,
    request: 'Build a FRED Treasury yield series feed and table.',
    history: afterInstall,
    pluginStatus: undefined,
    hasEntry: false,
  }

  assert.equal(resolveBuilderRoundEffort(base), 'low')
  assert.equal(resolveBuilderRoundEffort({ ...base, experiments: DEFAULT_BUILDER_EXPERIMENTS }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, explicitEffort: true }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, live: false }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, provider: jaspers }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, provider: ollama, defaultEffort: undefined }), undefined)
  assert.equal(
    resolveBuilderRoundEffort({ ...base, request: 'Build a custom interactive multi-tab dashboard with OAuth.' }),
    'medium',
  )
  assert.equal(resolveBuilderRoundEffort({ ...base, pluginStatus: 'error' }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, hasEntry: true }), 'medium')
})

test('TSK-381 test-on-save parses stringified JSON safely, rejects invalid test.input, and fails closed on errors/privacy/side-effects', () => {
  assert.deepEqual(parseSaveTestSpec({ source: 'bench-rates/series', input: { series: 'DGS10' } }), {
    ok: true,
    spec: { source: 'bench-rates/series', input: { series: 'DGS10' } },
  })
  // Supports JSON-stringified input and JSON-stringified test objects (matching run_source's readInput).
  assert.deepEqual(parseSaveTestSpec({ source: 'bench-rates/series', input: '{"series":"DGS10"}' }), {
    ok: true,
    spec: { source: 'bench-rates/series', input: { series: 'DGS10' } },
  })
  assert.deepEqual(parseSaveTestSpec('{"source":"bench-rates/series","input":{"series":"DGS10"}}'), {
    ok: true,
    spec: { source: 'bench-rates/series', input: { series: 'DGS10' } },
  })
  // Rejects non-object / invalid JSON input instead of silently running with {}.
  assert.equal(parseSaveTestSpec({ source: 'bench-rates/series', input: ['DGS10'] }).ok, false)
  assert.equal(parseSaveTestSpec({ source: 'bench-rates/series', input: '{bad json' }).ok, false)
  assert.equal(parseSaveTestSpec(null).ok, false)
  assert.equal(parseSaveTestSpec({ source: '   ' }).ok, false)

  const spec = { source: 'bench-rates/series', input: { series: 'DGS10' } }
  const goodSource = { exists: true, writes: false, confirm: false, connection: null }

  assert.deepEqual(
    validateSaveTestTarget({ pluginId: 'bench-rates', plugin: pluginInfo(), spec, sourceMeta: goodSource }),
    { run: true, source: 'bench-rates/series', input: { series: 'DGS10' } },
  )
  // Build error skips test.
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo({ status: 'error', errors: ['syntax error'] }),
      spec,
      sourceMeta: goodSource,
    }).run,
    false,
  )
  // External source skips test.
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec: { source: 'other/series', input: {} },
      sourceMeta: goodSource,
    }).run,
    false,
  )
  // Side-effect (`writes` / `confirm`), `noStore`, `viewer`-scoped, connection, file-producing, or missing-secret sources skip auto-test.
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec,
      sourceMeta: { ...goodSource, noStore: true },
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec,
      sourceMeta: { ...goodSource, scope: 'viewer' },
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec,
      sourceMeta: { ...goodSource, writes: true },
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec,
      sourceMeta: { ...goodSource, confirm: true },
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo(),
      spec,
      sourceMeta: { ...goodSource, connection: 'bench-rates/mcp' },
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo({ capabilities: ['files'] }),
      spec,
      sourceMeta: goodSource,
    }).run,
    false,
  )
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo({ secrets: [{ key: 'apikey', label: 'Key', set: false }] }),
      spec,
      sourceMeta: goodSource,
    }).run,
    false,
  )
  // Optional secret is allowed.
  assert.equal(
    validateSaveTestTarget({
      pluginId: 'bench-rates',
      plugin: pluginInfo({ secrets: [{ key: 'opt', label: 'Opt', set: false, optional: true }] }),
      spec,
      sourceMeta: goodSource,
    }).run,
    true,
  )
})
