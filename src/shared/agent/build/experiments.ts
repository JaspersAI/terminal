// Disabled-by-default experiment switches and pure safety/eligibility rules for coding-agent
// latency trials: TSK-379 (grouped writes), TSK-380 (low-effort routine writes), and TSK-381
// (fresh test-on-save so the builder inspects real rows without an extra run_source round).
// Pure: no Node or DOM imports.

import type { Effort, Turn } from '../../llm/llm.ts'
import type { LlmApi, Provider } from '../../llm/providers.ts'
import type { PluginInfo } from '../../state.ts'
import { describeFolder, type FolderFile } from './files.ts'

export interface BuilderExperiments {
  /** TSK-379: allow grouped write_file calls for new plugins before plugin.tsx is written. */
  groupedWrites: boolean
  /** TSK-380: apply low reasoning effort on settled post-approval routine write rounds. */
  lowEffortWrites: boolean
  /** TSK-381: allow optional fresh read-only source test on write_file/edit_file save so the model still inspects real rows. */
  testOnSave: boolean
}

export const DEFAULT_BUILDER_EXPERIMENTS: Readonly<BuilderExperiments> = {
  groupedWrites: false,
  lowEffortWrites: false,
  testOnSave: false,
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
    testOnSave: on('JASPERS_BUILD_TEST_ON_SAVE') || on('JASPERS_BUILD_VERIFIED_HANDOFF'),
  }
}

// ---------------------------------------------------------------------------
// TSK-379: Grouped file writes on verified provider routes (new plugins only)
// ---------------------------------------------------------------------------

/** Soft prompt guidance for grouping small new-plugin files (never discards intact valid model output). */
export const GROUPED_WRITE_SOFT_MAX_FILES = 4
export const GROUPED_WRITE_SOFT_MAX_BYTES = 8 * 1024

/**
 * Provider routes eligible for opt-in grouped-write trials:
 * - Anthropic Messages (`anthropic`, `bedrock`): sends `eager_input_streaming: true`.
 * - OpenAI Responses (`openai-responses`): streams `function_call_arguments.delta`.
 * - Jaspers (`jaspers`): primary user route (25/27 recent builds, 0 timeouts in 304 calls since Nov 28);
 *   eligible behind the disabled-by-default trial switch so paired live A/B can measure small-plugin grouping.
 * - Other open/local Chat Completions routes (`ollama`, `custom`, `openrouter`, etc.) stay single-file until probed.
 */
export function isGroupedWriteEligibleRoute(provider: Pick<Provider<LlmApi>, 'id' | 'api'>): boolean {
  return provider.api === 'anthropic' || provider.api === 'openai-responses' || provider.id === 'jaspers'
}

/**
 * Whether grouped writes are active for this builder round:
 * - Requires a NEW plugin (`!startedLive`) whose entry file (`plugin.tsx`) has not been written yet (`!hasEntry`).
 *   Using `startedLive` rather than `session.folder.live` ensures grouping stays ON right after `install_plugin`
 *   lands the empty folder as live, and switches OFF as soon as `plugin.tsx` exists or on any live edit.
 */
export function shouldEnableGroupedWrites(options: {
  experiments: BuilderExperiments
  provider: Pick<Provider<LlmApi>, 'id' | 'api'>
  startedLive: boolean
  hasEntry: boolean
  fellBack: boolean
}): boolean {
  return (
    options.experiments.groupedWrites &&
    !options.startedLive &&
    !options.hasEntry &&
    !options.fellBack &&
    isGroupedWriteEligibleRoute(options.provider)
  )
}

export type GroupedWriteDecision<T> =
  { kind: 'ok'; calls: T[]; reordered: boolean } | { kind: 'reject'; reason: string; note: string }

/**
 * Pre-dispatch safety check for multi-file `write_file` rounds:
 * - Rejects BEFORE any file hits disk ONLY when a `write_file` call has malformed/incomplete arguments
 *   (e.g., missing `path` or `content` because `parseArguments` turned broken JSON into `{}`).
 * - Never throws away an already-generated intact batch for exceeding soft size/file hints.
 * - When all calls are valid `write_file` calls and `plugin.tsx` appears before helper/view files,
 *   reorders `plugin.tsx` to the end so supporting files exist before automatic validation runs.
 */
export function prepareGroupedWriteCalls<T extends { id: string; name: string; input: Record<string, unknown> }>(
  calls: readonly T[],
): GroupedWriteDecision<T> {
  const writes = calls.filter((c) => c.name === 'write_file')
  if (writes.length <= 1) return { kind: 'ok', calls: [...calls], reordered: false }

  for (let i = 0; i < writes.length; i++) {
    const input = writes[i]!.input
    const filePath = typeof input.path === 'string' ? input.path.trim() : ''
    const content = typeof input.content === 'string' ? input.content : null
    if (!filePath || content === null) {
      return {
        kind: 'reject',
        reason: `malformed write_file arguments at call index ${i}`,
        note: 'One of the grouped write_file calls had incomplete or malformed arguments, so nothing in that round was written. Fall back to writing one complete file per round, ending with plugin.tsx last.',
      }
    }
  }

  // Reorder plugin.tsx last only when every call in the round is write_file (preserving non-write ordering otherwise).
  if (calls.every((c) => c.name === 'write_file')) {
    const isEntry = (call: T): boolean => {
      const raw = typeof call.input.path === 'string' ? call.input.path.trim() : ''
      const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '')
      return normalized === 'plugin.tsx' || normalized.endsWith('/plugin.tsx')
    }
    const entries = calls.filter(isEntry)
    const others = calls.filter((c) => !isEntry(c))
    if (entries.length > 0 && !isEntry(calls[calls.length - 1]!)) {
      return { kind: 'ok', calls: [...others, ...entries], reordered: true }
    }
  }

  return { kind: 'ok', calls: [...calls], reordered: false }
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
 *   busts Vertex's implicit prefix cache (64 KB builder prompt).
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
 * Keeps normal effort for discovery, pre-approval, explicit user overrides, cache-sensitive or
 * non-effort routes, ambiguous/custom requests, and repair/post-entry rounds.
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
// TSK-381: Fresh read-only test-on-save (eliminates separate run_source turn
//          while keeping the model in the loop to inspect real rows)
// ---------------------------------------------------------------------------

export interface SaveTestSpec {
  source: string
  input: Record<string, unknown>
}

export type SaveTestDecision =
  { run: true; source: string; input: Record<string, unknown> } | { run: false; note: string }

export type SaveTestParseResult = { ok: true; spec: SaveTestSpec } | { ok: false; note: string }

/**
 * Parses optional `test: { source, input? }` on `write_file` / `edit_file`, supporting JSON-stringified
 * `test` or `test.input` (matching `run_source`'s `readInput`) and rejecting invalid non-object `input`
 * instead of silently running the source with `{}`.
 */
export function parseSaveTestSpec(raw: unknown): SaveTestParseResult {
  let obj: unknown = raw
  if (typeof obj === 'string') {
    const trimmed = obj.trim()
    if (!trimmed)
      return { ok: false, note: 'Test skipped: pass test as { source: "<plugin>/<name>", input?: { ... } }.' }
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return { ok: false, note: 'Test skipped: test must be a JSON object { source, input? }.' }
    }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, note: 'Test skipped: pass test as { source: "<plugin>/<name>", input?: { ... } }.' }
  }
  const record = obj as Record<string, unknown>
  const source = typeof record.source === 'string' ? record.source.trim() : ''
  if (!source) {
    return { ok: false, note: 'Test skipped: pass test as { source: "<plugin>/<name>", input?: { ... } }.' }
  }
  let rawInput = record.input
  if (rawInput === undefined || rawInput === null) {
    return { ok: true, spec: { source, input: {} } }
  }
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed) return { ok: true, spec: { source, input: {} } }
    try {
      rawInput = JSON.parse(trimmed)
    } catch {
      return { ok: false, note: 'Test skipped: test.input must be a valid JSON object of source arguments.' }
    }
  }
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return { ok: false, note: 'Test skipped: test.input must be a JSON object of source arguments.' }
  }
  return { ok: true, spec: { source, input: rawInput as Record<string, unknown> } }
}

/**
 * Validates whether an automatic fresh sample test may execute immediately after a build settles.
 * Fails closed on build errors, external sources, side-effect (`writes` / `confirm`) sources,
 * connections, file-producing capabilities, or missing required secrets, returning a clear note so
 * the model follows the normal recovery or reporting path.
 */
export function validateSaveTestTarget(options: {
  pluginId: string
  plugin: PluginInfo | null | undefined
  spec: SaveTestSpec
  sourceMeta: {
    exists: boolean
    writes?: boolean
    confirm?: boolean
    noStore?: boolean
    scope?: string
    connection?: string | null
  }
}): SaveTestDecision {
  const { pluginId, plugin, spec, sourceMeta } = options
  if (!plugin || plugin.status !== 'ready' || plugin.errors.length > 0) {
    return { run: false, note: 'Test skipped: plugin build is not ready.' }
  }
  if (!spec.source.startsWith(`${pluginId}/`)) {
    return { run: false, note: `Test skipped: ${spec.source} does not belong to ${pluginId}.` }
  }
  if (!sourceMeta.exists) {
    return { run: false, note: `Test skipped: source ${spec.source} is not registered on ${pluginId}.` }
  }
  if (sourceMeta.noStore) {
    return {
      run: false,
      note: `Test skipped: ${spec.source} is marked noStore and must be tested directly with run_source so its output is never logged or persisted.`,
    }
  }
  if (sourceMeta.scope === 'viewer') {
    return {
      run: false,
      note: `Test skipped: ${spec.source} is viewer-scoped and must be tested directly with run_source.`,
    }
  }
  if (sourceMeta.writes || sourceMeta.confirm) {
    return { run: false, note: `Test skipped: ${spec.source} has side effects or requires confirmation.` }
  }
  if (sourceMeta.connection) {
    return { run: false, note: `Test skipped: ${spec.source} runs on a connection and must be tested explicitly.` }
  }
  if (plugin.capabilities.includes('files')) {
    return { run: false, note: 'Test skipped: file-producing plugins must be tested explicitly.' }
  }
  if (plugin.secrets.some((s) => !s.set && !s.optional)) {
    return {
      run: false,
      note: 'Test skipped: a required API key is not set yet. Report the missing key without asking for its value.',
    }
  }
  return { run: true, source: spec.source, input: spec.input }
}
