import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Turn } from '../../llm/llm.ts'
import { findProvider } from '../../llm/providers.ts'
import type { PluginInfo } from '../../state.ts'
import {
  DEFAULT_BUILDER_EXPERIMENTS,
  evaluateVerifiedHandoff,
  folderFingerprint,
  isGroupedWriteEligibleRoute,
  isLowEffortWriteEligibleRoute,
  parseVerifiedSourceOutput,
  readBuilderExperiments,
  reconcileFolderNote,
  resolveBuilderRoundEffort,
  shouldEnableGroupedWrites,
  validateGroupedWriteCalls,
  type VerifiedSourceEvidence,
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
    verifiedHandoff: false,
  })
  assert.deepEqual(readBuilderExperiments({}), DEFAULT_BUILDER_EXPERIMENTS)
  assert.deepEqual(
    readBuilderExperiments({
      JASPERS_BUILD_GROUPED_WRITES: '1',
      JASPERS_BUILD_LOW_EFFORT_WRITES: 'true',
      JASPERS_BUILD_VERIFIED_HANDOFF: '0',
    }),
    { groupedWrites: true, lowEffortWrites: true, verifiedHandoff: false },
  )
})

test('TSK-379 grouped writes only enable on verified streaming routes for new plugins and reject malformed, oversized, or misordered batches before dispatch', () => {
  const anthropic = findProvider('llm', 'anthropic')!
  const bedrock = findProvider('llm', 'bedrock')!
  const openai = findProvider('llm', 'openai')!
  const jaspers = findProvider('llm', 'jaspers')!
  const google = findProvider('llm', 'google')!
  const ollama = findProvider('llm', 'ollama')!

  assert.equal(isGroupedWriteEligibleRoute(anthropic), true)
  assert.equal(isGroupedWriteEligibleRoute(bedrock), true)
  assert.equal(isGroupedWriteEligibleRoute(openai), true)
  assert.equal(isGroupedWriteEligibleRoute(jaspers), false)
  assert.equal(isGroupedWriteEligibleRoute(google), false)
  assert.equal(isGroupedWriteEligibleRoute(ollama), false)

  const enabled = { ...DEFAULT_BUILDER_EXPERIMENTS, groupedWrites: true }
  assert.equal(
    shouldEnableGroupedWrites({ experiments: enabled, provider: anthropic, live: false, fellBack: false }),
    true,
  )
  // Live edits never batch.
  assert.equal(
    shouldEnableGroupedWrites({ experiments: enabled, provider: anthropic, live: true, fellBack: false }),
    false,
  )
  // Fallback after a cut/stall disables grouping for the remainder of the run.
  assert.equal(
    shouldEnableGroupedWrites({ experiments: enabled, provider: anthropic, live: false, fellBack: true }),
    false,
  )
  // Jaspers/Vertex remains single-file.
  assert.equal(
    shouldEnableGroupedWrites({ experiments: enabled, provider: jaspers, live: false, fellBack: false }),
    false,
  )

  // Valid 4-file batch with plugin.tsx last passes.
  assert.deepEqual(
    validateGroupedWriteCalls([
      { id: 'c1', name: 'write_file', input: { path: 'package.json', content: '{"name":"x"}' } },
      { id: 'c2', name: 'write_file', input: { path: 'styles.css', content: '.x{}' } },
      { id: 'c3', name: 'write_file', input: { path: 'Table.tsx', content: 'export const Table = () => null' } },
      { id: 'c4', name: 'write_file', input: { path: 'plugin.tsx', content: 'export default {}' } },
    ]),
    { ok: true },
  )

  // Malformed JSON turned into {} is caught before any write executes.
  const malformed = validateGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'package.json', content: '{"name":"x"}' } },
    { id: 'c2', name: 'write_file', input: {} },
  ])
  assert.equal(malformed.ok, false)

  // plugin.tsx before helper/view files is rejected.
  const misordered = validateGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'plugin.tsx', content: 'export default {}' } },
    { id: 'c2', name: 'write_file', input: { path: 'Table.tsx', content: 'export const Table = () => null' } },
  ])
  assert.equal(misordered.ok, false)

  // Oversized batch (>8 KB) or >4 files is rejected.
  const oversized = validateGroupedWriteCalls([
    { id: 'c1', name: 'write_file', input: { path: 'a.ts', content: 'x'.repeat(5000) } },
    { id: 'c2', name: 'write_file', input: { path: 'plugin.tsx', content: 'y'.repeat(5000) } },
  ])
  assert.equal(oversized.ok, false)

  const tooMany = validateGroupedWriteCalls(
    Array.from({ length: 5 }, (_, i) => ({
      id: `c${i}`,
      name: 'write_file',
      input: { path: i === 4 ? 'plugin.tsx' : `f${i}.ts`, content: 'export const x = 1' },
    })),
  )
  assert.equal(tooMany.ok, false)

  // Reconciliation note names actual files on disk.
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

  // Routine post-approval write round on Anthropic drops to low.
  assert.equal(resolveBuilderRoundEffort(base), 'low')
  // Disabled flag keeps medium.
  assert.equal(resolveBuilderRoundEffort({ ...base, experiments: DEFAULT_BUILDER_EXPERIMENTS }), 'medium')
  // Explicit user effort override is respected.
  assert.equal(resolveBuilderRoundEffort({ ...base, explicitEffort: true }), 'medium')
  // Pre-approval / discovery retains normal effort.
  assert.equal(resolveBuilderRoundEffort({ ...base, live: false }), 'medium')
  // Providers without effort support or Vertex/Jaspers retain normal effort.
  assert.equal(resolveBuilderRoundEffort({ ...base, provider: jaspers }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, provider: ollama, defaultEffort: undefined }), undefined)
  // Ambiguous or custom requests retain normal effort.
  assert.equal(
    resolveBuilderRoundEffort({ ...base, request: 'Build a custom interactive multi-tab dashboard with OAuth.' }),
    'medium',
  )
  // Repair rounds (plugin error, tool error, or post-entry edits) retain normal effort.
  assert.equal(resolveBuilderRoundEffort({ ...base, pluginStatus: 'error' }), 'medium')
  assert.equal(resolveBuilderRoundEffort({ ...base, hasEntry: true }), 'medium')
  const withToolErr: Turn[] = [
    ...afterInstall.slice(0, 2),
    { role: 'tool', results: [{ callId: 'c1', output: 'build failed', isError: true }] },
  ]
  assert.equal(resolveBuilderRoundEffort({ ...base, history: withToolErr }), 'medium')
  const afterDiscovery: Turn[] = [
    { role: 'user', text: 'Build rates feed' },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'c1', name: 'fetch_page', input: { url: 'https://x' } }],
      raw: null,
    },
    { role: 'tool', results: [{ callId: 'c1', output: '# docs', isError: false }] },
  ]
  assert.equal(resolveBuilderRoundEffort({ ...base, history: afterDiscovery }), 'medium')
})

test('TSK-381 verified build handoff skips report round only on fresh read-only verified builds and fails closed on every unsafe case', () => {
  const stamp = folderFingerprint([
    { path: 'package.json', size: 80 },
    { path: 'plugin.tsx', size: 1200 },
  ])
  const goodEvidence: VerifiedSourceEvidence = {
    sourceId: 'bench-rates/series',
    args: { series: 'DGS10', limit: 5 },
    rowCount: 4,
    fields: ['date', 'series', 'value'],
    writes: false,
    confirm: false,
    isError: false,
    verifiedAtBuildVersion: 2,
    folderStampAtVerify: stamp,
  }
  const base = {
    enabled: true,
    pluginId: 'bench-rates',
    plugin: pluginInfo(),
    calls: [{ name: 'run_source', input: { source: 'bench-rates/series', input: { series: 'DGS10', limit: 5 } } }],
    results: [
      {
        output:
          '{"columns":["date","series","value"],"rows":[["2026-12-22","DGS10",4.18]]}\n{"datasetId":"d1","rowCount":4}',
        isError: false,
      },
    ],
    joinedUserTurns: 0,
    aborted: false,
    lastWriteBuildVersion: 2,
    currentFolderStamp: stamp,
    evidence: [goodEvidence],
    declaredSources: [{ id: 'bench-rates/series', description: 'Rate observations', params: ['series', 'limit'] }],
    declaredViews: [
      { id: 'bench-rates/table', title: 'Rates', stateKeys: ['series'], renders: ['bench-rates/series'] },
    ],
  }

  // Current-build verified read-only success hands off immediately.
  const ok = evaluateVerifiedHandoff(base)
  assert.equal(ok.handoff, true)
  if (ok.handoff) {
    assert.match(ok.message, /bench-rates \(build 2\)/)
    assert.match(ok.message, /bench-rates\/series/)
    assert.match(ok.message, /bench-rates\/table/)
    assert.match(ok.message, /4 rows \(fields: date, series, value\)/)
  }

  // Disabled switch stays on normal path.
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, enabled: false }), { handoff: false, reason: 'disabled' })
  // Stale build version / modified files after verification.
  assert.deepEqual(
    evaluateVerifiedHandoff({
      ...base,
      evidence: [{ ...goodEvidence, verifiedAtBuildVersion: 1 }],
    }),
    { handoff: false, reason: 'stale_verification_version' },
  )
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, currentFolderStamp: `${stamp}|extra.ts:10` }), {
    handoff: false,
    reason: 'folder_changed_after_verify',
  })
  // Empty rows / missing schema.
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, evidence: [{ ...goodEvidence, rowCount: 0 }] }), {
    handoff: false,
    reason: 'empty_or_uncertain_rows',
  })
  // Unverified view source.
  assert.deepEqual(
    evaluateVerifiedHandoff({
      ...base,
      declaredViews: [{ id: 'bench-rates/table', title: 'Rates', renders: ['bench-rates/other'] }],
    }),
    { handoff: false, reason: 'unverified_view_source' },
  )
  // Missing required secret (optional secret is allowed).
  assert.deepEqual(
    evaluateVerifiedHandoff({
      ...base,
      plugin: pluginInfo({ secrets: [{ key: 'apikey', label: 'Key', set: false }] }),
    }),
    { handoff: false, reason: 'missing_required_secret' },
  )
  assert.equal(
    evaluateVerifiedHandoff({
      ...base,
      plugin: pluginInfo({ secrets: [{ key: 'opt', label: 'Opt', set: false, optional: true }] }),
    }).handoff,
    true,
  )
  // Cancellation and queued user changes.
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, aborted: true }), { handoff: false, reason: 'aborted' })
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, joinedUserTurns: 1 }), {
    handoff: false,
    reason: 'queued_user_changes',
  })
  // Side-effect source (`writes` / `confirm`), document producer (`files`), and connection plugins.
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, evidence: [{ ...goodEvidence, writes: true }] }), {
    handoff: false,
    reason: 'side_effect_source',
  })
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, evidence: [{ ...goodEvidence, confirm: true }] }), {
    handoff: false,
    reason: 'side_effect_source',
  })
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, plugin: pluginInfo({ capabilities: ['files'] }) }), {
    handoff: false,
    reason: 'file_capability_requires_report',
  })
  assert.deepEqual(evaluateVerifiedHandoff({ ...base, plugin: pluginInfo({ connections: ['bench-rates/mcp'] }) }), {
    handoff: false,
    reason: 'connection_plugin_requires_report',
  })

  // Output parser handles both table JSON + dataset metadata line and row arrays, and fails closed on prose errors.
  assert.deepEqual(
    parseVerifiedSourceOutput(
      '{"columns":["date","value"],"rows":[["2026-12-22",4.18]]}\n{"datasetId":"d1","rowCount":12}',
    ),
    { rowCount: 12, fields: ['date', 'value'] },
  )
  assert.deepEqual(parseVerifiedSourceOutput('[{"date":"2026-12-22","value":4.18}]'), {
    rowCount: 1,
    fields: ['date', 'value'],
  })
  assert.deepEqual(parseVerifiedSourceOutput('Missing API key: call set_secret first.'), { rowCount: 0, fields: [] })
})
