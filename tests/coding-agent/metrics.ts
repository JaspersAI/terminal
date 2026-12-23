// Monotonic critical-path span tracking, non-double-counting stage attribution, and benchmark
// scorecard helpers for Terminal's built-in plugin builder (no production behavior change).

export type BenchStage =
  | 'submit'
  | 'hub_lookup'
  | 'discovery'
  | 'approval_wait'
  | 'builder_llm'
  | 'parent_llm'
  | 'tool_write'
  | 'validation_build'
  | 'source_verify'
  | 'placement'
  | 'first_render'

export interface StageSpan {
  stage: BenchStage
  startMs: number
  endMs: number
  round?: number
  attempt?: number
  label?: string
}

export interface RoundMetric {
  role: 'parent' | 'builder'
  round: number
  attempt: number
  provider: string
  model: string
  effort?: string
  ok: boolean
  elapsedMs: number
  ttftMs: number | null
  stopReason: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number | null
  requestBytes: number
  toolCallCount: number
  errorOrigin?: FailureOrigin
}

export type FailureOrigin =
  | 'none'
  | 'local_quiet_timeout'
  | 'gateway_timeout'
  | 'provider_error'
  | 'stream_disconnect'
  | 'user_cancel'
  | 'malformed_args'
  | 'truncated_length'
  | 'fixture_assertion'

export interface RunRecord {
  fixture: string
  workflow: 'known-api-feed-table' | 'unknown-api-discovery' | 'live-edit-repair'
  mode: 'replay' | 'live'
  coldOrWarm: 'cold' | 'warm'
  provider: string
  model: string
  os: string
  pinnedSha: string
  ok: boolean
  firstPassSuccess: boolean
  timedOut: boolean
  failureOrigin: FailureOrigin
  repairs: number
  wallMs: number
  activeMs: number
  approvalWaitMs: number
  stageMs: Record<BenchStage, number>
  criticalPathBreakdownMs: {
    parentAndDiscoveryMs: number
    modelWaitMs: number
    localWorkMs: number
    approvalWaitMs: number
    unattributedActiveMs: number
  }
  rounds: RoundMetric[]
  totals: {
    builderRounds: number
    parentRounds: number
    totalAttempts: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens: number | null
    estimatedCostUsd: number | null
  }
  correctness: {
    bundled: boolean
    evaluated: boolean
    sourceVerified: boolean
    viewRendered: boolean
    details: string[]
  }
}

export interface CohortSummary {
  cohort: string
  sampleSize: number
  smallSampleWarning: boolean
  successCount: number
  firstPassSuccessCount: number
  failureCount: number
  timeoutCount: number
  totalRepairs: number
  p50ActiveMs: number | null
  p95ActiveMs: number | null
  p50WallMs: number | null
  p95WallMs: number | null
  deadlineMs: number
  deadlineScoredP50ActiveMs: number | null
  deadlineScoredP95ActiveMs: number | null
  medianBuilderRounds: number | null
  meanInputTokens: number | null
  meanOutputTokens: number | null
  meanCacheReadTokens: number | null
  costPerSuccessUsd: number | null
  missingFields: string[]
}

export interface Interval {
  startMs: number
  endMs: number
}

/** Merges overlapping half-open `[startMs, endMs]` intervals so concurrent work is counted once. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const valid = intervals
    .filter((one) => Number.isFinite(one.startMs) && Number.isFinite(one.endMs) && one.endMs > one.startMs)
    .map((one) => ({ startMs: one.startMs, endMs: one.endMs }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
  if (valid.length === 0) return []
  const merged: Interval[] = [valid[0]!]
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i]!
    const prev = merged[merged.length - 1]!
    if (cur.startMs <= prev.endMs) prev.endMs = Math.max(prev.endMs, cur.endMs)
    else merged.push(cur)
  }
  return merged
}

/** Total non-overlapping duration covered by `intervals`, in milliseconds. */
export function unionMs(intervals: readonly Interval[]): number {
  return mergeIntervals(intervals).reduce((sum, one) => sum + (one.endMs - one.startMs), 0)
}

/** Subtracts merged `excluded` intervals from `source` intervals (e.g., removing human approval wait from active time). */
export function subtractIntervals(source: readonly Interval[], excluded: readonly Interval[]): Interval[] {
  const src = mergeIntervals(source)
  const cut = mergeIntervals(excluded)
  if (src.length === 0 || cut.length === 0) return src
  const out: Interval[] = []
  for (const item of src) {
    let cursor = item.startMs
    for (const hole of cut) {
      if (hole.endMs <= cursor) continue
      if (hole.startMs >= item.endMs) break
      if (hole.startMs > cursor) out.push({ startMs: cursor, endMs: hole.startMs })
      cursor = Math.max(cursor, hole.endMs)
    }
    if (cursor < item.endMs) out.push({ startMs: cursor, endMs: item.endMs })
  }
  return out
}

const ALL_STAGES: readonly BenchStage[] = [
  'submit',
  'hub_lookup',
  'discovery',
  'approval_wait',
  'builder_llm',
  'parent_llm',
  'tool_write',
  'validation_build',
  'source_verify',
  'placement',
  'first_render',
]

/** Monotonic clock tracker for a single benchmark run. */
export class SpanTracker {
  readonly originMs: number
  readonly spans: StageSpan[] = []
  private readonly now: () => number

  constructor(now: () => number = () => performance.now()) {
    this.now = now
    this.originMs = this.now()
  }

  elapsed(): number {
    return this.now() - this.originMs
  }

  record(
    stage: BenchStage,
    startMs: number,
    endMs: number,
    extra?: Omit<StageSpan, 'stage' | 'startMs' | 'endMs'>,
  ): void {
    this.spans.push({ stage, startMs, endMs: Math.max(startMs, endMs), ...extra })
  }

  async measure<T>(
    stage: BenchStage,
    fn: () => Promise<T> | T,
    extra?: Omit<StageSpan, 'stage' | 'startMs' | 'endMs'>,
  ): Promise<T> {
    const startMs = this.elapsed()
    try {
      return await fn()
    } finally {
      this.record(stage, startMs, this.elapsed(), extra)
    }
  }

  /**
   * Computes non-double-counted wall time, active time (excluding `approval_wait`), per-stage union
   * durations, and a disjoint critical-path bucket breakdown whose active parts sum to `activeMs`.
   */
  summarize(endMs = this.elapsed()): {
    wallMs: number
    activeMs: number
    approvalWaitMs: number
    stageMs: Record<BenchStage, number>
    criticalPathBreakdownMs: RunRecord['criticalPathBreakdownMs']
  } {
    const wallMs = Math.max(0, endMs)
    const byStage = (stage: BenchStage): Interval[] =>
      this.spans.filter((s) => s.stage === stage).map((s) => ({ startMs: s.startMs, endMs: s.endMs }))

    const stageMs = Object.fromEntries(ALL_STAGES.map((stage) => [stage, roundMs(unionMs(byStage(stage)))])) as Record<
      BenchStage,
      number
    >

    const approvalIntervals = mergeIntervals(byStage('approval_wait'))
    const approvalWaitMs = unionMs(approvalIntervals)
    const activeIntervals = subtractIntervals([{ startMs: 0, endMs: wallMs }], approvalIntervals)
    const activeMs = unionMs(activeIntervals)

    // Attribute active time into disjoint priority buckets so overlapping spans are never double-counted:
    // 1. model wait (builder_llm + parent_llm)
    // 2. local work (tool_write + validation_build + source_verify) outside model wait
    // 3. parent & discovery (hub_lookup + discovery + placement + first_render) outside model wait & local work
    const modelRaw = subtractIntervals([...byStage('builder_llm'), ...byStage('parent_llm')], approvalIntervals)
    const modelIntervals = mergeIntervals(modelRaw)
    const localRaw = subtractIntervals(
      [...byStage('tool_write'), ...byStage('validation_build'), ...byStage('source_verify')],
      [...approvalIntervals, ...modelIntervals],
    )
    const localIntervals = mergeIntervals(localRaw)
    const parentDiscRaw = subtractIntervals(
      [...byStage('hub_lookup'), ...byStage('discovery'), ...byStage('placement'), ...byStage('first_render')],
      [...approvalIntervals, ...modelIntervals, ...localIntervals],
    )
    const parentDiscIntervals = mergeIntervals(parentDiscRaw)

    const modelWaitMs = unionMs(modelIntervals)
    const localWorkMs = unionMs(localIntervals)
    const parentAndDiscoveryMs = unionMs(parentDiscIntervals)
    const unattributedActiveMs = Math.max(0, activeMs - modelWaitMs - localWorkMs - parentAndDiscoveryMs)

    return {
      wallMs: roundMs(wallMs),
      activeMs: roundMs(activeMs),
      approvalWaitMs: roundMs(approvalWaitMs),
      stageMs,
      criticalPathBreakdownMs: {
        parentAndDiscoveryMs: roundMs(parentAndDiscoveryMs),
        modelWaitMs: roundMs(modelWaitMs),
        localWorkMs: roundMs(localWorkMs),
        approvalWaitMs: roundMs(approvalWaitMs),
        unattributedActiveMs: roundMs(unattributedActiveMs),
      },
    }
  }
}

/** Nearest-rank percentile over sorted numbers, or null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return roundMs(sorted[index]!)
}

/** Summarizes a cohort of runs with p50/p95 active & wall times plus deadline-scored sensitivity. */
export function summarizeCohort(cohort: string, runs: readonly RunRecord[], deadlineMs = 300_000): CohortSummary {
  const successes = runs.filter((r) => r.ok)
  const activeSuccess = successes.map((r) => r.activeMs)
  const wallSuccess = successes.map((r) => r.wallMs)
  const deadlineScoredActive = runs.map((r) => (r.ok ? r.activeMs : Math.max(r.activeMs, deadlineMs)))
  const builderRounds = successes.map((r) => r.totals.builderRounds)

  const totalCostKnown = runs.every((r) => r.totals.estimatedCostUsd !== null) && runs.length > 0
  const totalCost = totalCostKnown ? runs.reduce((sum, r) => sum + (r.totals.estimatedCostUsd ?? 0), 0) : null
  const costPerSuccessUsd =
    totalCost !== null && successes.length > 0 ? Number((totalCost / successes.length).toFixed(6)) : null

  const missingFields: string[] = []
  if (runs.every((r) => r.mode === 'replay')) missingFields.push('live_provider_latency')
  if (runs.every((r) => r.totals.reasoningTokens === null)) missingFields.push('reasoning_tokens')
  if (!totalCostKnown) missingFields.push('billed_cost_usd')

  const mean = (arr: readonly number[]): number | null =>
    arr.length === 0 ? null : roundMs(arr.reduce((a, b) => a + b, 0) / arr.length)

  return {
    cohort,
    sampleSize: runs.length,
    smallSampleWarning: runs.length < 10,
    successCount: successes.length,
    firstPassSuccessCount: runs.filter((r) => r.firstPassSuccess).length,
    failureCount: runs.length - successes.length,
    timeoutCount: runs.filter((r) => r.timedOut).length,
    totalRepairs: runs.reduce((sum, r) => sum + r.repairs, 0),
    p50ActiveMs: percentile(activeSuccess, 50),
    p95ActiveMs: percentile(activeSuccess, 95),
    p50WallMs: percentile(wallSuccess, 50),
    p95WallMs: percentile(wallSuccess, 95),
    deadlineMs,
    deadlineScoredP50ActiveMs: percentile(deadlineScoredActive, 50),
    deadlineScoredP95ActiveMs: percentile(deadlineScoredActive, 95),
    medianBuilderRounds: percentile(builderRounds, 50),
    meanInputTokens: mean(runs.map((r) => r.totals.inputTokens)),
    meanOutputTokens: mean(runs.map((r) => r.totals.outputTokens)),
    meanCacheReadTokens: mean(runs.map((r) => r.totals.cacheReadTokens)),
    costPerSuccessUsd,
    missingFields,
  }
}

export function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100
}
