import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeEyeLines } from '../../../../tests/coding-agent/eye-analyzer.ts'
import { runBaselineReplay, runVariantComparisonReplay } from '../../../../tests/coding-agent/bench.ts'
import { measurePromptFootprint, buildSyntheticPayloadMatrix } from '../../../../tests/coding-agent/fixtures.ts'
import {
  mergeIntervals,
  SpanTracker,
  subtractIntervals,
  summarizeCohort,
  unionMs,
} from '../../../../tests/coding-agent/metrics.ts'

test('interval merging and subtraction count overlapping stages once and separate human approval wait from active time', () => {
  assert.deepEqual(
    mergeIntervals([
      { startMs: 10, endMs: 50 },
      { startMs: 30, endMs: 70 },
      { startMs: 80, endMs: 90 },
    ]),
    [
      { startMs: 10, endMs: 70 },
      { startMs: 80, endMs: 90 },
    ],
  )
  assert.equal(
    unionMs(
      subtractIntervals(
        [{ startMs: 0, endMs: 1000 }],
        [
          { startMs: 200, endMs: 500 },
          { startMs: 400, endMs: 600 },
        ],
      ),
    ),
    600,
  )

  let clock = 0
  const tracker = new SpanTracker(() => clock)
  tracker.record('hub_lookup', 0, 50)
  tracker.record('builder_llm', 50, 200)
  tracker.record('approval_wait', 200, 700)
  tracker.record('builder_llm', 700, 850)
  // Overlap a tool write partially with builder_llm to confirm no double-counting.
  tracker.record('tool_write', 800, 900)
  tracker.record('validation_build', 900, 1000)
  clock = 1000

  const summary = tracker.summarize(1000)
  assert.equal(summary.wallMs, 1000)
  assert.equal(summary.approvalWaitMs, 500)
  assert.equal(summary.activeMs, 500)
  const parts = summary.criticalPathBreakdownMs
  assert.equal(
    parts.parentAndDiscoveryMs + parts.modelWaitMs + parts.localWorkMs + parts.unattributedActiveMs,
    summary.activeMs,
  )
  assert.equal(parts.modelWaitMs, 300)
  assert.equal(parts.localWorkMs, 150)
  assert.equal(parts.parentAndDiscoveryMs, 50)
})

test('prompt footprint and synthetic payload sizing reflect real bundled Terminal reference files', () => {
  const footprint = measurePromptFootprint()
  assert.ok(footprint.fixedBytes > 50_000, `expected >50 KB fixed prompt, got ${footprint.fixedBytes}`)
  assert.ok(footprint.templateBytes['feed-table']! > 3_500)

  const matrix = buildSyntheticPayloadMatrix()
  assert.deepEqual(
    matrix.map((m) => m.name),
    ['small-1file', 'medium-2file', 'grouped-4file', 'large-1file', 'oversized-4file'],
  )
  assert.ok(matrix[0]!.totalToolArgBytes < matrix[2]!.totalToolArgBytes)
  assert.ok(matrix[2]!.totalToolArgBytes < matrix[4]!.totalToolArgBytes)
})

test('all three TSK-377 baseline replay fixtures bundle, evaluate, render, and verify rows end-to-end', async () => {
  const report = await runBaselineReplay(2)
  assert.equal(report.runs.length, 6)
  assert.equal(report.cohorts.length, 3)

  for (const run of report.runs) {
    assert.equal(run.ok, true, `${run.fixture} failed: ${run.correctness.details.join('; ')}`)
    assert.equal(run.correctness.bundled, true)
    assert.equal(run.correctness.evaluated, true)
    assert.equal(run.correctness.sourceVerified, true)
    assert.equal(run.correctness.viewRendered, true)
    assert.ok(run.wallMs >= run.activeMs)
    if (run.workflow !== 'live-edit-repair') {
      assert.ok(run.approvalWaitMs >= 30, `expected approval wait excluded from activeMs on ${run.fixture}`)
      assert.ok(run.wallMs - run.activeMs >= 30)
    }
  }

  const known = report.runs.find((r) => r.workflow === 'known-api-feed-table')!
  assert.equal(known.totals.builderRounds, 7)
  assert.equal(known.repairs, 0)

  const unknown = report.runs.find((r) => r.workflow === 'unknown-api-discovery')!
  assert.equal(unknown.totals.builderRounds, 7)
  assert.ok(unknown.stageMs.discovery > 0)

  const liveEdit = report.runs.find((r) => r.workflow === 'live-edit-repair')!
  assert.equal(liveEdit.repairs, 1)
  assert.equal(liveEdit.firstPassSuccess, false)
  assert.equal(liveEdit.ok, true)

  // Deadline-scored cohort summary penalizes failed runs so lower success cannot look faster.
  const syntheticFailed = { ...known, ok: false, activeMs: 50, timedOut: true }
  const cohort = summarizeCohort('mixed', [known, syntheticFailed], 300_000)
  assert.equal(cohort.sampleSize, 2)
  assert.equal(cohort.smallSampleWarning, true)
  assert.equal(cohort.successCount, 1)
  assert.equal(cohort.failureCount, 1)
  assert.equal(cohort.deadlineScoredP95ActiveMs, 300_000)
})

test('Eye JSONL analyzer isolates build_plugin runs and separates approval wait from active time', () => {
  const lines = [
    JSON.stringify({ kind: 'run', at: 1000, run: 'r1', name: 'user' }),
    JSON.stringify({ kind: 'tool', at: 1010, run: 'r1', span: 't1', name: 'find_plugin' }),
    JSON.stringify({ kind: 'tool-end', at: 1210, run: 'r1', span: 't1', name: 'find_plugin', ok: true, ms: 200 }),
    JSON.stringify({ kind: 'tool', at: 1220, run: 'r1', span: 't2', name: 'build_plugin' }),
    JSON.stringify({
      kind: 'llm',
      at: 2220,
      run: 'r1',
      span: 'r1',
      name: 'main',
      ok: true,
      ms: 1000,
      data: {
        provider: 'jaspers',
        label: 'build rates',
        input: 16000,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        ttftMs: 400,
      },
    }),
    JSON.stringify({ kind: 'tool', at: 2230, run: 'r1', span: 't3', name: 'install_plugin' }),
    JSON.stringify({ kind: 'tool-end', at: 12230, run: 'r1', span: 't3', name: 'install_plugin', ok: true, ms: 10000 }),
    JSON.stringify({
      kind: 'llm',
      at: 14230,
      run: 'r1',
      span: 'r2',
      name: 'main',
      ok: true,
      ms: 2000,
      data: {
        provider: 'jaspers',
        label: 'build rates',
        input: 16500,
        output: 500,
        cacheRead: 15000,
        cacheWrite: 0,
        ttftMs: 350,
      },
    }),
    JSON.stringify({ kind: 'tool-end', at: 14300, run: 'r1', span: 't2', name: 'build_plugin', ok: true, ms: 13080 }),
    JSON.stringify({ kind: 'run-end', at: 14500, run: 'r1', name: 'answered', ok: true, ms: 13500 }),
    // Unrelated run without build_plugin must be ignored.
    JSON.stringify({ kind: 'run', at: 20000, run: 'r2', name: 'user' }),
    JSON.stringify({ kind: 'run-end', at: 21000, run: 'r2', name: 'answered', ok: true, ms: 1000 }),
  ]

  const report = analyzeEyeLines(lines)
  assert.equal(report.buildRunsFound, 1)
  assert.equal(report.smallSampleWarning, true)
  const run = report.runs[0]!
  assert.equal(run.runId, 'r1')
  assert.equal(run.ok, true)
  assert.equal(run.wallMs, 13500)
  assert.equal(run.approvalWaitMs, 10000)
  assert.equal(run.activeMs, 3500)
  assert.equal(run.builderRounds, 2)
  assert.equal(run.builderLlmMs, 3000)
  assert.equal(run.hubLookupMs, 200)
  assert.equal(run.cacheReadTokens, 15000)
  assert.equal(run.ttftP50Ms, 350)
})

test('paired TSK-379/380/381 prompt-reactive replay cuts known-api-feed-table rounds from 7 to 3 on jaspers and anthropic while keeping live edits unbatched and ollama single-file', async () => {
  const anthropicReport = await runVariantComparisonReplay(1, 'anthropic')
  const roundsOf = (
    report: Awaited<ReturnType<typeof runVariantComparisonReplay>>,
    variant: keyof typeof report.variants,
    workflow: string,
  ) => {
    const run = report.variants[variant].runs.find((r) => r.workflow === workflow)!
    assert.equal(run.ok, true, `${variant}/${workflow} failed`)
    return run
  }

  assert.equal(roundsOf(anthropicReport, 'baseline', 'known-api-feed-table').totals.builderRounds, 7)
  assert.equal(roundsOf(anthropicReport, 'baseline', 'live-edit-repair').totals.builderRounds, 4)

  // TSK-379 grouped writes stay active after install_plugin (7 -> 4) while live edits stay unbatched (4).
  assert.equal(roundsOf(anthropicReport, 'grouped-writes', 'known-api-feed-table').totals.builderRounds, 4)
  assert.equal(roundsOf(anthropicReport, 'grouped-writes', 'live-edit-repair').totals.builderRounds, 4)

  // TSK-380 low-effort writes apply post-approval on routine writes and stay medium on approval & repair.
  const lowKnown = roundsOf(anthropicReport, 'low-effort-writes', 'known-api-feed-table')
  assert.equal(lowKnown.rounds[0]!.effort, 'medium')
  assert.equal(lowKnown.rounds[1]!.effort, 'low')
  assert.equal(
    roundsOf(anthropicReport, 'low-effort-writes', 'live-edit-repair').rounds.every((r) => r.effort === 'medium'),
    true,
  )

  // TSK-381 test-on-save returns build + fresh rows together so model still inspects rows (7 -> 6 new, 4 -> 3 live).
  assert.equal(roundsOf(anthropicReport, 'test-on-save', 'known-api-feed-table').totals.builderRounds, 6)
  assert.equal(roundsOf(anthropicReport, 'test-on-save', 'live-edit-repair').totals.builderRounds, 3)

  // Combined (TSK-382): install -> grouped write with test-on-save -> model inspects rows & reports (3 rounds).
  const combinedAnthropic = roundsOf(anthropicReport, 'combined', 'known-api-feed-table')
  assert.equal(combinedAnthropic.totals.builderRounds, 3)
  assert.equal(combinedAnthropic.rounds[0]!.effort, 'medium')
  assert.equal(combinedAnthropic.rounds[1]!.effort, 'low')
  assert.equal(combinedAnthropic.rounds[2]!.effort, 'medium')

  // Jaspers route (primary user route): grouped writes & test-on-save both activate (7 -> 3) while effort stays medium.
  const jaspersReport = await runVariantComparisonReplay(1, 'jaspers')
  const combinedJaspers = roundsOf(jaspersReport, 'combined', 'known-api-feed-table')
  assert.equal(combinedJaspers.totals.builderRounds, 3)
  assert.equal(
    combinedJaspers.rounds.every((r) => r.effort === 'medium'),
    true,
  )

  // Ollama route: grouped writes and low-effort flips remain off; test-on-save still saves 1 round safely.
  const ollamaReport = await runVariantComparisonReplay(1, 'ollama')
  assert.equal(roundsOf(ollamaReport, 'grouped-writes', 'known-api-feed-table').totals.builderRounds, 7)
  assert.equal(roundsOf(ollamaReport, 'test-on-save', 'known-api-feed-table').totals.builderRounds, 6)
})
