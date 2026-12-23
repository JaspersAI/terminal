// Electron-free builder loop hooks and save handler shared by production `build.ts`, `tools.ts`,
// unit/integration tests, and `tests/coding-agent/bench.ts` so benchmarked code is the exact code that ships.

import {
  isGroupedWriteEligibleRoute,
  parseSaveTestSpec,
  prepareGroupedWriteCalls,
  reconcileFolderNote,
  resolveBuilderRoundEffort,
  shouldEnableGroupedWrites,
  validateSaveTestTarget,
  type BuilderExperiments,
} from '../../../shared/agent/build/experiments.ts'
import type { FolderFile } from '../../../shared/agent/build/files.ts'
import { builderSystem, type BuildRun, type Reference } from '../../../shared/agent/build/prompt.ts'
import type { Effort, ToolCall, ToolResult, Turn } from '../../../shared/llm/llm.ts'
import type { LlmApi, Provider } from '../../../shared/llm/providers.ts'
import type { PluginInfo } from '../../../shared/state.ts'

export type BeforeCallsOutcome = { calls: ToolCall[] } | { reject: true; note: string } | null

export interface BuilderLoopHooksDeps {
  experiments: BuilderExperiments
  provider: Pick<Provider<LlmApi>, 'id' | 'api'>
  defaultEffort: Effort | undefined
  /** True when the user or calling room explicitly pinned effort rather than using default builder effort. */
  explicitEffort?: boolean
  reference: Reference
  request: string
  history: Turn[]
  startedLive: boolean
  isLive: () => boolean
  hasEntry: () => boolean
  listFiles: () => FolderFile[]
  pluginInfo: () => PluginInfo | undefined
  runContext: () => Omit<BuildRun, 'groupedWrites' | 'testOnSave'>
}

export interface BuilderLoopHooks {
  groupedWritesActive: () => boolean
  hasFellBack: () => boolean
  system: () => string[]
  roundEffort: () => Effort | undefined
  beforeCalls: (calls: ToolCall[]) => BeforeCallsOutcome
  onTimeoutOrCut: () => void
  afterCalls: (info: { calls: ToolCall[]; results: ToolResult[] }) => void
}

/**
 * Creates the production builder hooks for grouped writes (TSK-379), low-effort writes (TSK-380),
 * and test-on-save (TSK-381). Prompt wording (`groupedPromptEnabled`) is decided ONCE at build start
 * so the 64 KB fixed system block never mutates mid-build and preserves full prefix-cache hits.
 */
export function createBuilderLoopHooks(deps: BuilderLoopHooksDeps): BuilderLoopHooks {
  let groupedFellBack = false
  const startedHasEntry = deps.hasEntry()
  const groupedPromptEnabled =
    deps.experiments.groupedWrites &&
    !deps.startedLive &&
    !startedHasEntry &&
    isGroupedWriteEligibleRoute(deps.provider)

  const groupedWritesActive = (): boolean =>
    shouldEnableGroupedWrites({
      experiments: deps.experiments,
      provider: deps.provider,
      startedLive: deps.startedLive,
      hasEntry: deps.hasEntry(),
      fellBack: groupedFellBack,
    })

  return {
    groupedWritesActive,
    hasFellBack: () => groupedFellBack,
    system: () =>
      builderSystem(deps.reference, {
        ...deps.runContext(),
        groupedWrites: groupedPromptEnabled,
        testOnSave: deps.experiments.testOnSave,
      }),
    roundEffort: () =>
      deps.experiments.lowEffortWrites
        ? resolveBuilderRoundEffort({
            experiments: deps.experiments,
            provider: deps.provider,
            defaultEffort: deps.defaultEffort,
            explicitEffort: deps.explicitEffort === true,
            live: deps.isLive(),
            request: deps.request,
            history: deps.history,
            pluginStatus: deps.pluginInfo()?.status,
            hasEntry: deps.hasEntry(),
          })
        : undefined,
    beforeCalls: (calls) => {
      // Keep malformed-batch validation and plugin.tsx-last reordering active for the entire build whenever
      // the grouped prompt was offered (even after fallback) so malformed multi-file batches never hit disk.
      if (!groupedPromptEnabled) return null
      const decision = prepareGroupedWriteCalls(calls)
      if (decision.kind === 'reject') {
        groupedFellBack = true
        return { reject: true, note: reconcileFolderNote(deps.listFiles(), decision.note) }
      }
      return decision.reordered ? { calls: decision.calls } : null
    },
    onTimeoutOrCut: () => {
      if (deps.experiments.groupedWrites) groupedFellBack = true
    },
    afterCalls: ({ calls, results }) => {
      if (calls.some((c) => c.name === 'write_file' || c.name === 'edit_file') && results.some((r) => r.isError)) {
        groupedFellBack = true
      }
    },
  }
}

export interface SaveSourceMeta {
  exists: boolean
  writes?: boolean
  confirm?: boolean
  noStore?: boolean
  scope?: string
  connection?: string | null
}

export interface SaveTestRunnerDeps {
  pluginId: string
  plugin: PluginInfo | null | undefined
  rawTest: unknown
  lookupSource: (sourceId: string) => SaveSourceMeta
  runFreshSource: (sourceId: string, input: Record<string, unknown>) => Promise<string>
}

/**
 * Executes an optional fresh read-only source check attached to `write_file` / `edit_file` (`testOnSave`),
 * returning formatted text to append below the build status so the model inspects real rows in one turn.
 */
export async function runSaveTest(deps: SaveTestRunnerDeps): Promise<string | null> {
  if (deps.rawTest === undefined) return null
  const parsed = parseSaveTestSpec(deps.rawTest)
  if (!parsed.ok) return parsed.note
  const decision = validateSaveTestTarget({
    pluginId: deps.pluginId,
    plugin: deps.plugin,
    spec: parsed.spec,
    sourceMeta: deps.lookupSource(parsed.spec.source),
  })
  if (!decision.run) return decision.note
  try {
    const output = await deps.runFreshSource(decision.source, decision.input)
    return `Test ${decision.source} (${JSON.stringify(decision.input)}):\n${output}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return `Test ${decision.source} failed: ${msg}`
  }
}

export interface SaveHandlerDeps {
  pluginId: string
  testOnSave: boolean
  canBuild: () => boolean
  rebuild: () => void
  waitForBuild: () => Promise<PluginInfo>
  describeBuild: (info: PluginInfo | null, id: string) => string
  lookupSource: (sourceId: string) => SaveSourceMeta
  runFreshSource: (sourceId: string, input: Record<string, unknown>) => Promise<string>
}

/**
 * Shared `afterSave` handler used verbatim by `builderTools` (`tools.ts`) and directly exercised by unit
 * tests. Rebuilds once live + `plugin.tsx` exists, runs optional fresh `test` when `testOnSave` is on,
 * and never silently ignores a `test` attached to an unbuildable save.
 */
export function createSaveHandler(deps: SaveHandlerDeps): (line: string, rawTest?: unknown) => Promise<string> {
  return async (line: string, rawTest?: unknown): Promise<string> => {
    if (!deps.canBuild()) {
      if (deps.testOnSave && rawTest !== undefined) {
        return `${line}\nTest skipped: install the plugin and write plugin.tsx before running a save test.`
      }
      return line
    }
    deps.rebuild()
    const info = await deps.waitForBuild()
    const built = `${line}\n${deps.describeBuild(info, deps.pluginId)}`
    if (!deps.testOnSave || rawTest === undefined) return built
    const tested = await runSaveTest({
      pluginId: deps.pluginId,
      plugin: info,
      rawTest,
      lookupSource: deps.lookupSource,
      runFreshSource: deps.runFreshSource,
    })
    return tested ? `${built}\n${tested}` : built
  }
}
