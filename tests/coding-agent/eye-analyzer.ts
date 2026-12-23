// Aggregates consented Eye `events.jsonl` telemetry for `build_plugin` runs (TSK-377).
// Collects timings, counts, and outcome classes only — never emits raw user prompts or payloads.

import fs from 'node:fs'
import type { EyeEvent } from '../../src/shared/app/eye-events.ts'
import { mergeIntervals, percentile, roundMs, subtractIntervals, unionMs, type Interval } from './metrics.ts'

export interface EyeBuildRunSummary {
  runId: string
  ok: boolean
  outcome: string
  wallMs: number
  activeMs: number
  approvalWaitMs: number
  parentLlmMs: number
  builderLlmMs: number
  builderRounds: number
  builderAttempts: number
  builderTimeouts: number
  hubLookupMs: number
  discoveryToolMs: number
  writeEditToolMs: number
  sourceVerifyMs: number
  placementMs: number
  providers: string[]
  models: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number | null
  ttftP50Ms: number | null
}

export interface EyeAggregateReport {
  filesScanned: number
  linesParsed: number
  buildRunsFound: number
  smallSampleWarning: boolean
  p50ActiveMs: number | null
  p95ActiveMs: number | null
  p50WallMs: number | null
  p95WallMs: number | null
  medianBuilderRounds: number | null
  successRate: number | null
  runs: EyeBuildRunSummary[]
}

/** Parses Eye JSONL lines (from one or more sessions) and aggregates every run that invoked `build_plugin`. */
export function analyzeEyeLines(lines: readonly string[], filesScanned = 1): EyeAggregateReport {
  const byRun = new Map<string, Array<EyeEvent & { at: number }>>()
  let linesParsed = 0

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    let parsed: EyeEvent & { at?: number }
    try {
      parsed = JSON.parse(line) as EyeEvent & { at?: number }
    } catch {
      continue
    }
    linesParsed++
    if (!parsed.run || typeof parsed.at !== 'number') continue
    const list = byRun.get(parsed.run) ?? []
    list.push(parsed as EyeEvent & { at: number })
    byRun.set(parsed.run, list)
  }

  const summaries: EyeBuildRunSummary[] = []
  for (const [runId, events] of byRun.entries()) {
    const hasBuild = events.some(
      (e) =>
        (e.kind === 'tool' && e.name === 'build_plugin') ||
        (e.kind === 'llm' && typeof e.data?.label === 'string' && e.data.label.startsWith('build ')),
    )
    if (!hasBuild) continue
    summaries.push(summarizeEyeRun(runId, events))
  }

  const okRuns = summaries.filter((r) => r.ok)
  return {
    filesScanned,
    linesParsed,
    buildRunsFound: summaries.length,
    smallSampleWarning: summaries.length < 10,
    p50ActiveMs: percentile(
      okRuns.map((r) => r.activeMs),
      50,
    ),
    p95ActiveMs: percentile(
      okRuns.map((r) => r.activeMs),
      95,
    ),
    p50WallMs: percentile(
      okRuns.map((r) => r.wallMs),
      50,
    ),
    p95WallMs: percentile(
      okRuns.map((r) => r.wallMs),
      95,
    ),
    medianBuilderRounds: percentile(
      okRuns.map((r) => r.builderRounds),
      50,
    ),
    successRate: summaries.length > 0 ? roundMs((okRuns.length / summaries.length) * 100) : null,
    runs: summaries,
  }
}

export function analyzeEyeFiles(paths: readonly string[]): EyeAggregateReport {
  const allLines: string[] = []
  for (const file of paths) {
    allLines.push(...fs.readFileSync(file, 'utf8').split(/\r?\n/))
  }
  return analyzeEyeLines(allLines, paths.length)
}

function summarizeEyeRun(runId: string, events: readonly (EyeEvent & { at: number })[]): EyeBuildRunSummary {
  const sorted = [...events].sort((a, b) => a.at - b.at)
  const startAt = sorted[0]!.at
  const runEnd = [...sorted].reverse().find((e) => e.kind === 'run-end')
  const endAt = runEnd ? runEnd.at : sorted[sorted.length - 1]!.at
  const wallMs = runEnd?.ms ?? Math.max(0, endAt - startAt)

  const toolStarts = new Map<string, number>()
  const intervalOf = (e: EyeEvent & { at: number }): Interval => {
    const ms = typeof e.ms === 'number' && e.ms > 0 ? e.ms : 0
    return { startMs: Math.max(0, e.at - startAt - ms), endMs: Math.max(0, e.at - startAt) }
  }

  const approvalIntervals: Interval[] = []
  const parentLlmIntervals: Interval[] = []
  const builderLlmIntervals: Interval[] = []
  const hubIntervals: Interval[] = []
  const discoveryIntervals: Interval[] = []
  const writeEditIntervals: Interval[] = []
  const verifyIntervals: Interval[] = []
  const placementIntervals: Interval[] = []

  const providers = new Set<string>()
  const models = new Set<string>()
  const ttfts: number[] = []
  let builderRounds = 0
  let builderAttempts = 0
  let builderTimeouts = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningSum = 0
  let sawReasoning = false

  for (const e of sorted) {
    if (e.kind === 'tool' && e.span) {
      toolStarts.set(e.span, e.at)
      continue
    }
    if (e.kind === 'tool-end') {
      const started = e.span ? toolStarts.get(e.span) : undefined
      const iv: Interval =
        started !== undefined
          ? { startMs: Math.max(0, started - startAt), endMs: Math.max(0, e.at - startAt) }
          : intervalOf(e)
      if (e.name === 'install_plugin' || e.name === 'ask_user') approvalIntervals.push(iv)
      else if (e.name === 'find_plugin') hubIntervals.push(iv)
      else if (e.name === 'search_web' || e.name === 'fetch_page') discoveryIntervals.push(iv)
      else if (e.name === 'write_file' || e.name === 'edit_file' || e.name === 'check_plugin')
        writeEditIntervals.push(iv)
      else if (e.name === 'run_source') verifyIntervals.push(iv)
      else if (e.name === 'place_view') placementIntervals.push(iv)
      continue
    }
    if (e.kind === 'llm') {
      const label = typeof e.data?.label === 'string' ? e.data.label : ''
      const isBuilder = label.startsWith('build ')
      const iv = intervalOf(e)
      if (isBuilder) {
        builderLlmIntervals.push(iv)
        builderAttempts++
        if (e.ok) builderRounds++
        else if (typeof e.data?.message === 'string' && /nothing arrived|timed out|524|504/i.test(e.data.message)) {
          builderTimeouts++
        }
      } else {
        parentLlmIntervals.push(iv)
      }
      if (typeof e.data?.provider === 'string') providers.add(e.data.provider)
      if (typeof e.name === 'string') models.add(e.name)
      if (e.ok && e.data) {
        inputTokens += numField(e.data.input)
        outputTokens += numField(e.data.output)
        cacheReadTokens += numField(e.data.cacheRead)
        cacheWriteTokens += numField(e.data.cacheWrite)
        if (typeof e.data.reasoningTokens === 'number') {
          sawReasoning = true
          reasoningSum += e.data.reasoningTokens
        }
        if (typeof e.data.ttftMs === 'number') ttfts.push(e.data.ttftMs)
      }
    }
  }

  const mergedApproval = mergeIntervals(approvalIntervals)
  const approvalWaitMs = unionMs(mergedApproval)
  const activeMs = unionMs(subtractIntervals([{ startMs: 0, endMs: wallMs }], mergedApproval))

  return {
    runId,
    ok: runEnd?.ok === true,
    outcome: runEnd?.name ?? 'incomplete',
    wallMs: roundMs(wallMs),
    activeMs: roundMs(activeMs),
    approvalWaitMs: roundMs(approvalWaitMs),
    parentLlmMs: roundMs(unionMs(parentLlmIntervals)),
    builderLlmMs: roundMs(unionMs(builderLlmIntervals)),
    builderRounds,
    builderAttempts,
    builderTimeouts,
    hubLookupMs: roundMs(unionMs(hubIntervals)),
    discoveryToolMs: roundMs(unionMs(discoveryIntervals)),
    writeEditToolMs: roundMs(unionMs(writeEditIntervals)),
    sourceVerifyMs: roundMs(unionMs(verifyIntervals)),
    placementMs: roundMs(unionMs(placementIntervals)),
    providers: [...providers],
    models: [...models],
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: sawReasoning ? reasoningSum : null,
    ttftP50Ms: percentile(ttfts, 50),
  }
}

function numField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
