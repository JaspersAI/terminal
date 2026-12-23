// Electron-free builder loop hooks shared by production `build.ts`, unit/integration tests,
// and the `tests/coding-agent/bench.ts` benchmark harness so benchmarked code is the exact code that ships.

import {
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

/** Creates the production builder hooks for grouped writes (TSK-379), low-effort writes (TSK-380), and test-on-save (TSK-381). */
export function createBuilderLoopHooks(deps: BuilderLoopHooksDeps): BuilderLoopHooks {
  let groupedFellBack = false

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
        groupedWrites: groupedWritesActive(),
        testOnSave: deps.experiments.testOnSave,
      }),
    roundEffort: () =>
      deps.experiments.lowEffortWrites
        ? resolveBuilderRoundEffort({
            experiments: deps.experiments,
            provider: deps.provider,
            defaultEffort: deps.defaultEffort,
            explicitEffort: false,
            live: deps.isLive(),
            request: deps.request,
            history: deps.history,
            pluginStatus: deps.pluginInfo()?.status,
            hasEntry: deps.hasEntry(),
          })
        : undefined,
    beforeCalls: (calls) => {
      if (!groupedWritesActive()) return null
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

export interface SaveTestRunnerDeps {
  pluginId: string
  plugin: PluginInfo | null | undefined
  rawTest: unknown
  lookupSource: (sourceId: string) => {
    exists: boolean
    writes?: boolean
    confirm?: boolean
    connection?: string | null
  }
  runFreshSource: (sourceId: string, input: Record<string, unknown>) => Promise<string>
}

/**
 * Executes an optional fresh read-only source check attached to `write_file` / `edit_file` (`testOnSave`),
 * returning formatted text to append below the build status so the model inspects real rows in one turn.
 */
export async function runSaveTest(deps: SaveTestRunnerDeps): Promise<string | null> {
  const spec = parseSaveTestSpec(deps.rawTest)
  if (!spec) return null
  const decision = validateSaveTestTarget({
    pluginId: deps.pluginId,
    plugin: deps.plugin,
    spec,
    sourceMeta: deps.lookupSource(spec.source),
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
