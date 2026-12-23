// Disabled-by-default experiment switches and pure safety/eligibility rules for coding-agent
// latency trials: TSK-379 (grouped writes), TSK-380 (low-effort routine writes), and TSK-381
// (verified build handoff without a prose report round). Pure: no Node or DOM imports.

import type { Effort, Turn } from '../../llm/llm.ts'
import type { LlmApi, Provider } from '../../llm/providers.ts'
import type { PluginInfo } from '../../state.ts'
import { describeFolder, type FolderFile } from './files.ts'

export interface BuilderExperiments {
  /** TSK-379: allow bounded grouped write_file calls for new plugins on verified routes. */
  groupedWrites: boolean
  /** TSK-380: apply low reasoning effort on settled post-approval routine write rounds. */
  lowEffortWrites: boolean
  /** TSK-381: return structured verified build handoff without an extra builder prose report round. */
  verifiedHandoff: boolean
}

export const DEFAULT_BUILDER_EXPERIMENTS: Readonly<BuilderExperiments> = {
  groupedWrites: false,
  lowEffortWrites: false,
  verifiedHandoff: false,
}

/** Reads opt-in experiment switches from environment variables; all default to false. */
export function readBuilderExperiments(env: Record<string, string | undefined>): BuilderExperiments {
  const on = (key: string): boolean => {
    const v = env[key]?.trim().toLowerCase()
    return v === '1' || v === 'true'
  }
  return {
    groupedWrites: on('JASPERS_BUILD_GROUPED_WRITES'),
    lowEffortWrites: on('JASPERS_BUILD_LOW_EFFORT_WRITES'),
    verifiedHandoff: on('JASPERS_BUILD_VERIFIED_HANDOFF'),
  }
}

// ---------------------------------------------------------------------------
// TSK-379: Grouped file writes on verified provider routes (new plugins only)
// ---------------------------------------------------------------------------

/** Maximum write_file calls allowed in a single grouped builder response. */
export const GROUPED_WRITE_MAX_FILES = 4
/** Maximum combined UTF-8 byte size across all write_file contents in one grouped round (8 KiB). */
export const GROUPED_WRITE_MAX_BYTES = 8 * 1024

/**
 * Provider routes verified for bounded grouped-write trials based on TSK-378 diagnosis:
 * - Anthropic Messages (`anthropic`, `bedrock`) sends `eager_input_streaming: true`.
 * - OpenAI Responses (`openai-responses`) streams `function_call_arguments.delta` frames.
 * - OpenAI Chat Completions (`jaspers`/Vertex Gemini, `google`, `openrouter`, `ollama`, `custom`)
 *   remains excluded because 60-day production Eye telemetry proved 95.5–172.9 s p95 pre-first-token
 *   server buffering on `jaspers/code` single-file tool calls.
 */
export function isGroupedWriteEligibleRoute(provider: Pick<Provider<LlmApi>, 'id' | 'api'>): boolean {
  return provider.api === 'anthropic' || provider.api === 'openai-responses'
}

export function shouldEnableGroupedWrites(options: {
  experiments: BuilderExperiments
  provider: Pick<Provider<LlmApi>, 'id' | 'api'>
  live: boolean
  fellBack: boolean
}): boolean {
  return (
    options.experiments.groupedWrites &&
    !options.live &&
    !options.fellBack &&
    isGroupedWriteEligibleRoute(options.provider)
  )
}

export type GroupedWriteCheck = { ok: true } | { ok: false; reason: string; note: string }

/**
 * Pre-dispatch safety check for grouped `write_file` rounds. Ensures malformed/truncated tool JSON
 * (which `parseArguments` converts to `{}`), oversized batches, or misordered entry files (`plugin.tsx`
 * before helper/view files) are rejected cleanly BEFORE any partial file writes hit disk.
 */
export function validateGroupedWriteCalls(
  calls: readonly { id: string; name: string; input: Record<string, unknown> }[],
): GroupedWriteCheck {
  const writes = calls.filter((c) => c.name === 'write_file')
  if (writes.length <= 1) return { ok: true }

  if (writes.length > GROUPED_WRITE_MAX_FILES) {
    return {
      ok: false,
      reason: `grouped write count ${writes.length} exceeds limit ${GROUPED_WRITE_MAX_FILES}`,
      note: `Your grouped write response had ${writes.length} write_file calls (limit ${GROUPED_WRITE_MAX_FILES}), so nothing was written. Fall back to writing one complete file per round, ending with plugin.tsx last.`,
    }
  }

  let totalBytes = 0
  let entryIndex = -1
  for (let i = 0; i < writes.length; i++) {
    const input = writes[i]!.input
    const filePath = typeof input.path === 'string' ? input.path.trim() : ''
    const content = typeof input.content === 'string' ? input.content : null
    if (!filePath || content === null) {
      return {
        ok: false,
        reason: `malformed write_file arguments at call index ${i}`,
        note: 'One of the grouped write_file calls had incomplete or malformed arguments, so nothing in that round was written. Fall back to writing one complete file per round, ending with plugin.tsx last.',
      }
    }
    totalBytes += utf8Bytes(content)
    const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '')
    if (normalized === 'plugin.tsx' || normalized.endsWith('/plugin.tsx')) {
      entryIndex = i
    }
  }

  if (totalBytes > GROUPED_WRITE_MAX_BYTES) {
    return {
      ok: false,
      reason: `grouped write payload ${totalBytes} B exceeds limit ${GROUPED_WRITE_MAX_BYTES} B`,
      note: `Your grouped write response totaled ${totalBytes} bytes (limit ${GROUPED_WRITE_MAX_BYTES} bytes), so nothing was written. Fall back to writing one complete file per round, ending with plugin.tsx last.`,
    }
  }

  if (entryIndex >= 0 && entryIndex !== writes.length - 1) {
    return {
      ok: false,
      reason: 'plugin.tsx must be the last write_file call in a grouped round',
      note: 'In a grouped write round, plugin.tsx must be the last write_file call so helper and view files exist before validation runs. Nothing was written; fall back to writing one complete file per round with plugin.tsx last.',
    }
  }

  return { ok: true }
}

/** Recovery guidance listing the exact files currently on disk before retrying in single-file mode. */
export function reconcileFolderNote(files: readonly FolderFile[], reason: string): string {
  const listing = describeFolder([...files])
  return `${reason}\nObserved files already on disk:\n${listing}\nReconcile from these actual files, do not rewrite files that are already complete, and write one file per round (plugin.tsx last).`
}

// ---------------------------------------------------------------------------
// TSK-380: Lower reasoning effort on routine post-approval builder writes
// ---------------------------------------------------------------------------

/**
 * Provider routes eligible for per-round low-effort writes:
 * - Anthropic Messages (`output_config.effort`) and OpenAI Responses (`reasoning.effort`).
 * - Excludes `jaspers` / `google` (Vertex Gemini): `model.ts` proved mid-thread effort flipping
 *   busts Vertex's implicit prefix cache (64 KB builder prompt), and 60d Eye showed `code/low`
 *   round p50 (19.0 s) slower than `code/medium` (17.6 s).
 * - Excludes `ollama`, `custom`, and other Chat Completions routes without guaranteed effort support.
 */
export function isLowEffortWriteEligibleRoute(provider: Pick<Provider<LlmApi>, 'id' | 'api'>): boolean {
  return provider.api === 'anthropic' || provider.api === 'openai-responses'
}

const AMBIGUOUS_OR_CUSTOM_RE =
  /\b(custom\s+(chart|layout|widget|ui|view)|interactive|dashboard|multi[- ]?(tab|pane|view)|oauth|webhook|mcp\s+server|figure\s+out|decide\s+which|choose\s+the\s+best|complex|ambiguous)\b/i

/** Returns true when a build prompt signals custom UI/architecture or ambiguity that should retain normal effort. */
export function isAmbiguousOrCustomBuildRequest(request: string): boolean {
  const trimmed = request.trim()
  return trimmed.length > 500 || AMBIGUOUS_OR_CUSTOM_RE.test(trimmed)
}

const DISCOVERY_OR_UNCERTAINTY_TOOLS = new Set([
  'search_web',
  'fetch_page',
  'ask_user',
  'read_file',
  'list_files',
  'recall',
])

/**
 * Resolves the reasoning effort for one builder round when TSK-380 is enabled.
 * Keeps normal effort for:
 * - discovery / pre-approval rounds (`!live`)
 * - explicit user effort choices (`explicitEffort`)
 * - providers without effort support or where mid-thread flipping busts prefix cache
 * - ambiguous/custom requests
 * - repair rounds (any tool error in the previous turn, or `pluginStatus === 'error'`, or post-entry edits)
 */
export function resolveBuilderRoundEffort(options: {
  experiments: BuilderExperiments
  provider: Pick<Provider<LlmApi>, 'id' | 'api'>
  defaultEffort: Effort | undefined
  explicitEffort: boolean
  live: boolean
  request: string
  history: readonly Turn[]
  pluginStatus: PluginInfo['status'] | undefined
  hasEntry: boolean
}): Effort | undefined {
  const { experiments, provider, defaultEffort, explicitEffort, live, request, history, pluginStatus, hasEntry } =
    options
  if (!experiments.lowEffortWrites) return defaultEffort
  if (explicitEffort) return defaultEffort
  if (!isLowEffortWriteEligibleRoute(provider)) return defaultEffort
  if (!live || hasEntry) return defaultEffort
  if (pluginStatus === 'error') return defaultEffort
  if (isAmbiguousOrCustomBuildRequest(request)) return defaultEffort

  // Inspect the most recent assistant+tool pair to verify approval/writes are settled with zero errors or discovery.
  const lastTurn = history[history.length - 1]
  const prevTurn = history[history.length - 2]
  if (!lastTurn || lastTurn.role !== 'tool' || !prevTurn || prevTurn.role !== 'assistant') return defaultEffort
  if (lastTurn.results.some((r) => r.isError)) return defaultEffort
  if (prevTurn.toolCalls.length === 0) return defaultEffort
  if (prevTurn.toolCalls.some((c) => DISCOVERY_OR_UNCERTAINTY_TOOLS.has(c.name))) return defaultEffort
  const settledRoutine = prevTurn.toolCalls.every((c) => c.name === 'install_plugin' || c.name === 'write_file')
  if (!settledRoutine) return defaultEffort

  return 'low'
}

// ---------------------------------------------------------------------------
// TSK-381: Verified build handoff without a prose report round
// ---------------------------------------------------------------------------

export interface VerifiedSourceEvidence {
  sourceId: string
  args: Record<string, unknown>
  rowCount: number
  fields: string[]
  writes: boolean
  confirm: boolean
  isError: boolean
  verifiedAtBuildVersion: number
  folderStampAtVerify: string
}

export interface HandoffSourceMeta {
  id: string
  description?: string
  params?: string[]
}

export interface HandoffViewMeta {
  id: string
  title: string
  instructions?: string
  stateKeys?: string[]
  renders?: string[]
}

export type VerifiedHandoffDecision = { handoff: true; message: string } | { handoff: false; reason: string }

/**
 * Decides whether a builder round that just verified its source(s) via `run_source` can return
 * structured metadata + verification evidence directly to the parent without an extra prose report
 * model round. Fails closed on missing keys, stale revisions, concurrent edits, empty/uncertain rows,
 * side effects, connections, document producers, queued user messages, or cancellation.
 */
export function evaluateVerifiedHandoff(input: {
  enabled: boolean
  pluginId: string
  plugin: PluginInfo | undefined
  calls: readonly { name: string; input: Record<string, unknown> }[]
  results: readonly { output: string; isError?: boolean }[]
  joinedUserTurns: number
  aborted: boolean
  lastWriteBuildVersion: number
  currentFolderStamp: string
  evidence: readonly VerifiedSourceEvidence[]
  declaredSources: readonly HandoffSourceMeta[]
  declaredViews: readonly HandoffViewMeta[]
}): VerifiedHandoffDecision {
  if (!input.enabled) return { handoff: false, reason: 'disabled' }
  if (input.aborted) return { handoff: false, reason: 'aborted' }
  if (input.joinedUserTurns > 0) return { handoff: false, reason: 'queued_user_changes' }
  if (input.calls.length === 0 || !input.calls.every((c) => c.name === 'run_source')) {
    return { handoff: false, reason: 'non_verify_calls_in_round' }
  }
  if (input.results.length !== input.calls.length || input.results.some((r) => r.isError)) {
    return { handoff: false, reason: 'verification_error' }
  }

  const plugin = input.plugin
  if (!plugin || plugin.status !== 'ready' || plugin.errors.length > 0 || plugin.version <= 0) {
    return { handoff: false, reason: 'plugin_not_ready' }
  }
  if (plugin.version < input.lastWriteBuildVersion) {
    return { handoff: false, reason: 'stale_build_version' }
  }
  if (plugin.secrets.some((s) => !s.set && !s.optional)) {
    return { handoff: false, reason: 'missing_required_secret' }
  }
  if (plugin.connections.length > 0) {
    return { handoff: false, reason: 'connection_plugin_requires_report' }
  }
  if (plugin.capabilities.includes('files')) {
    return { handoff: false, reason: 'file_capability_requires_report' }
  }

  if (input.evidence.length === 0) {
    return { handoff: false, reason: 'no_verified_evidence' }
  }

  const prefix = `${input.pluginId}/`
  const verifiedIds = new Set<string>()
  for (const item of input.evidence) {
    if (!item.sourceId.startsWith(prefix)) return { handoff: false, reason: 'external_source_call' }
    if (item.isError) return { handoff: false, reason: 'source_run_failed' }
    if (item.writes || item.confirm) return { handoff: false, reason: 'side_effect_source' }
    if (item.verifiedAtBuildVersion !== plugin.version) return { handoff: false, reason: 'stale_verification_version' }
    if (item.folderStampAtVerify !== input.currentFolderStamp)
      return { handoff: false, reason: 'folder_changed_after_verify' }
    if (item.rowCount <= 0 || item.fields.length === 0) return { handoff: false, reason: 'empty_or_uncertain_rows' }
    verifiedIds.add(item.sourceId)
  }

  // If the plugin declares views with explicit `renders`, require every rendered source to be verified.
  for (const view of input.declaredViews) {
    if (view.renders && view.renders.length > 0 && !view.renders.every((src) => verifiedIds.has(src))) {
      return { handoff: false, reason: 'unverified_view_source' }
    }
  }

  const lines: string[] = [`Built and verified ${input.pluginId} (build ${plugin.version}).`]
  if (input.declaredSources.length > 0) {
    lines.push('Sources:')
    for (const src of input.declaredSources) {
      const params = src.params && src.params.length > 0 ? ` (${src.params.join(', ')})` : ''
      const desc = src.description ? ` — ${src.description}` : ''
      lines.push(`- ${src.id}${params}${desc}`)
    }
  }
  if (input.declaredViews.length > 0) {
    lines.push('Views:')
    for (const view of input.declaredViews) {
      const state = view.stateKeys && view.stateKeys.length > 0 ? ` [state: ${view.stateKeys.join(', ')}]` : ''
      const instr = view.instructions ? ` — ${view.instructions}` : ''
      lines.push(`- ${view.id} (${view.title})${state}${instr}`)
    }
  }
  lines.push('Verified checks:')
  for (const item of input.evidence) {
    lines.push(
      `- ${item.sourceId} with ${JSON.stringify(item.args)} -> ${item.rowCount} rows (fields: ${item.fields.join(', ')})`,
    )
  }
  return { handoff: true, message: lines.join('\n') }
}

/** Deterministic folder fingerprint from file paths and sizes (pure, for freshness checks). */
export function folderFingerprint(files: readonly FolderFile[]): string {
  return [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.path}:${f.size}`)
    .join('|')
}

/**
 * Extracts verified row count and observed field names from `sourceOutput` text returned by
 * `run_source`, failing closed (0 rows / empty fields) on error prose, missing keys, or empty data.
 */
export function parseVerifiedSourceOutput(output: string): { rowCount: number; fields: string[] } {
  const trimmed = output.trim()
  if (!trimmed) return { rowCount: 0, fields: [] }
  const lines = trimmed.split('\n')
  let rowCount = 0
  let body = trimmed
  const last = lines[lines.length - 1]?.trim() ?? ''
  if (last.startsWith('{') && last.includes('"rowCount"')) {
    try {
      const meta = JSON.parse(last) as { rowCount?: unknown }
      if (typeof meta.rowCount === 'number' && Number.isFinite(meta.rowCount)) {
        rowCount = meta.rowCount
        body = lines.slice(0, -1).join('\n').trim()
      }
    } catch {
      // Fall through to body parsing.
    }
  }
  try {
    const parsed: unknown = JSON.parse(body)
    if (Array.isArray(parsed)) {
      const first = parsed[0]
      const fields =
        typeof first === 'object' && first !== null && !Array.isArray(first)
          ? Object.keys(first as Record<string, unknown>)
          : []
      return { rowCount: rowCount > 0 ? rowCount : parsed.length, fields }
    }
    if (typeof parsed === 'object' && parsed !== null) {
      const rec = parsed as { columns?: unknown; rows?: unknown }
      if (Array.isArray(rec.columns) && rec.columns.every((c) => typeof c === 'string')) {
        const count = rowCount > 0 ? rowCount : Array.isArray(rec.rows) ? rec.rows.length : 0
        return { rowCount: count, fields: rec.columns }
      }
      if (Array.isArray(rec.rows) && rec.rows.length > 0) {
        const first = rec.rows[0]
        const fields =
          typeof first === 'object' && first !== null && !Array.isArray(first)
            ? Object.keys(first as Record<string, unknown>)
            : []
        return { rowCount: rowCount > 0 ? rowCount : rec.rows.length, fields }
      }
    }
  } catch {
    // Non-JSON or truncated table output: fail closed so normal reporting runs.
  }
  return { rowCount: 0, fields: [] }
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}
