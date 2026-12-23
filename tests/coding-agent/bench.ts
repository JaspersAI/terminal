// Repeatable coding-agent latency benchmark & stream-gap CLI (TSK-377 & TSK-378..382).
// Drives Terminal's real `createBuilderLoopHooks`, `runSaveTest`, `builderSystem`, wire adapters,
// and real esbuild/VM/source verification in `--mode replay` or `--mode live`.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  writeBuildFile,
  editBuildFile,
  listFilesSync,
  readBuildFile,
  type BuildFolder,
} from '../../src/main/agent/build/folder.ts'
import { createBuilderLoopHooks, createSaveHandler } from '../../src/main/agent/build/hooks.ts'
import { complete } from '../../src/main/llm/llm.ts'
import { bundlePlugin } from '../../src/main/plugins/bundle.ts'
import { evaluatePlugin } from '../../src/main/plugins/plugin-eval.ts'
import type { ProviderConfig } from '../../src/main/secrets.ts'
import { DEFAULT_BUILDER_EXPERIMENTS, type BuilderExperiments } from '../../src/shared/agent/build/experiments.ts'
import { describeFolder } from '../../src/shared/agent/build/files.ts'
import { builderRound } from '../../src/shared/agent/build/prompt.ts'
import { CUT_NOTE, CUTS_MAX, cutShort, restate } from '../../src/shared/agent/stop.ts'
import type { Effort, ToolCall, ToolDefinition, Turn } from '../../src/shared/llm/llm.ts'
import { findProvider, type LlmApi, type Provider } from '../../src/shared/llm/providers.ts'
import type { PluginInfo } from '../../src/shared/state.ts'
import { analyzeEyeFiles } from './eye-analyzer.ts'
import {
  BENCHMARK_FIXTURES,
  loadRealReference,
  measurePromptFootprint,
  startFixtureServer,
  verifyPluginFixture,
  type BenchmarkFixture,
  type FixtureServer,
} from './fixtures.ts'
import {
  roundMs,
  SpanTracker,
  summarizeCohort,
  type CohortSummary,
  type FailureOrigin,
  type RoundMetric,
  type RunRecord,
} from './metrics.ts'
import { createObservedFetch, runLiveStreamProbe, runStreamProbeReplayMatrix } from './stream-probe.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

export function currentGitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

function makeBuilderTools(testOnSave: boolean): ToolDefinition[] {
  const testProp = testOnSave
    ? {
        test: {
          type: 'object',
          description:
            'Optional fresh read-only sample test to run right after the build settles so you receive build status and real rows in one turn.',
          properties: {
            source: { type: 'string', description: 'Source id to test: <plugin>/<name>.' },
            input: { type: 'object', description: 'Sample arguments for the source.', additionalProperties: true },
          },
          required: ['source'],
        },
      }
    : {}
  return [
    {
      name: 'fetch_page',
      description: 'Reads a web page as text.',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
    {
      name: 'list_files',
      description: "The plugin folder's files and their sizes.",
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'read_file',
      description: 'One file of the plugin folder, whole.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
    {
      name: 'install_plugin',
      description: 'Requests approval and opens the live plugin folder.',
      parameters: {
        type: 'object',
        properties: {
          purpose: { type: 'string' },
          hosts: { type: 'array', items: { type: 'string' } },
        },
        required: ['purpose'],
      },
    },
    {
      name: 'write_file',
      description: 'Writes one file of the plugin folder whole.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' }, ...testProp },
        required: ['path', 'content'],
      },
    },
    {
      name: 'edit_file',
      description: 'Replaces one passage of a file.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' }, ...testProp },
        required: ['path', 'old', 'new'],
      },
    },
    {
      name: 'check_plugin',
      description: 'Reports the current plugin build status.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'run_source',
      description: 'Runs a registered plugin source with sample arguments.',
      parameters: {
        type: 'object',
        properties: { source: { type: 'string' }, input: { type: 'object', additionalProperties: true } },
        required: ['source'],
      },
    },
  ]
}

export type BenchVariant = 'baseline' | 'grouped-writes' | 'low-effort-writes' | 'test-on-save' | 'combined'

export function experimentsForVariant(variant: BenchVariant): BuilderExperiments {
  switch (variant) {
    case 'baseline':
      return { ...DEFAULT_BUILDER_EXPERIMENTS }
    case 'grouped-writes':
      return { groupedWrites: true, lowEffortWrites: false, testOnSave: false }
    case 'low-effort-writes':
      return { groupedWrites: false, lowEffortWrites: true, testOnSave: false }
    case 'test-on-save':
      return { groupedWrites: false, lowEffortWrites: false, testOnSave: true }
    case 'combined':
      return { groupedWrites: true, lowEffortWrites: true, testOnSave: true }
  }
}

interface ReplayTurn {
  text?: string
  toolCalls?: Array<{ name: string; input: Record<string, unknown> }>
}

/**
 * Prompt-reactive replay model: inspects the actual system prompt & tool schema sent by Terminal's
 * real `createBuilderLoopHooks` on EACH round so broken gates cannot be masked by hardcoded scripts.
 */
function createPromptReactiveReplay(
  fixture: BenchmarkFixture,
  server: FixtureServer,
): (bodyText: string) => ReplayTurn {
  const files = fixture.files(server.baseUrl)
  let step = 0
  let fileIdx = 0
  let testedOnSave = false

  return (bodyText: string): ReplayTurn => {
    const allowsGrouped = bodyText.includes('group the write_file calls into one response')
    const allowsTestOnSave = bodyText.includes('Optional fresh read-only sample test')
    const testPayload = { source: fixture.testSource, input: fixture.testArgs }

    if (fixture.workflow === 'known-api-feed-table') {
      if (step === 0) {
        step++
        return {
          toolCalls: [{ name: 'install_plugin', input: { purpose: 'Rates feed and table', hosts: [server.host] } }],
        }
      }
      if (fileIdx < files.length) {
        if (allowsGrouped && fileIdx === 0) {
          fileIdx = files.length
          testedOnSave = allowsTestOnSave
          return {
            toolCalls: files.map((f, idx) => ({
              name: 'write_file',
              input: {
                path: f.path,
                content: f.content,
                ...(allowsTestOnSave && idx === files.length - 1 ? { test: testPayload } : {}),
              },
            })),
          }
        }
        const f = files[fileIdx++]!
        const isLast = fileIdx === files.length
        if (isLast && allowsTestOnSave) testedOnSave = true
        return {
          toolCalls: [
            {
              name: 'write_file',
              input: { path: f.path, content: f.content, ...(isLast && allowsTestOnSave ? { test: testPayload } : {}) },
            },
          ],
        }
      }
      if (!testedOnSave) {
        testedOnSave = true
        return { toolCalls: [{ name: 'run_source', input: testPayload }] }
      }
      return {
        text: `Built ${fixture.pluginId}. Source ${fixture.testSource} verified with sample rows. View ${fixture.pluginId}/table ready.`,
      }
    }

    if (fixture.workflow === 'unknown-api-discovery') {
      if (step === 0) {
        step++
        return { toolCalls: [{ name: 'fetch_page', input: { url: `${server.baseUrl}/docs/rates` } }] }
      }
      if (step === 1) {
        step++
        return { toolCalls: [{ name: 'fetch_page', input: { url: `${server.baseUrl}/docs/rates.md` } }] }
      }
      if (step === 2) {
        step++
        return {
          toolCalls: [{ name: 'install_plugin', input: { purpose: 'Discovered rates feed', hosts: [server.host] } }],
        }
      }
      if (fileIdx < files.length) {
        if (allowsGrouped && fileIdx === 0) {
          fileIdx = files.length
          testedOnSave = allowsTestOnSave
          return {
            toolCalls: files.map((f, idx) => ({
              name: 'write_file',
              input: {
                path: f.path,
                content: f.content,
                ...(allowsTestOnSave && idx === files.length - 1 ? { test: testPayload } : {}),
              },
            })),
          }
        }
        const f = files[fileIdx++]!
        const isLast = fileIdx === files.length
        if (isLast && allowsTestOnSave) testedOnSave = true
        return {
          toolCalls: [
            {
              name: 'write_file',
              input: { path: f.path, content: f.content, ...(isLast && allowsTestOnSave ? { test: testPayload } : {}) },
            },
          ],
        }
      }
      if (!testedOnSave) {
        testedOnSave = true
        return { toolCalls: [{ name: 'run_source', input: testPayload }] }
      }
      return {
        text: `Discovered ${server.baseUrl}/docs/rates.md and built ${fixture.pluginId}. Source ${fixture.testSource} verified.`,
      }
    }

    // live-edit-repair: deliberate failing edit -> build error -> repair edit (+ optional test-on-save) -> report
    const edit = fixture.brokenEdit!
    if (step === 0) {
      step++
      return { toolCalls: [{ name: 'edit_file', input: { path: edit.path, old: edit.old, new: edit.badNew } }] }
    }
    if (step === 1) {
      step++
      if (allowsTestOnSave) testedOnSave = true
      return {
        toolCalls: [
          {
            name: 'edit_file',
            input: {
              path: edit.path,
              old: edit.badNew,
              new: edit.fixedNew,
              ...(allowsTestOnSave ? { test: testPayload } : {}),
            },
          },
        ],
      }
    }
    if (!testedOnSave) {
      testedOnSave = true
      return { toolCalls: [{ name: 'run_source', input: testPayload }] }
    }
    return { text: `Repaired and verified ${fixture.pluginId} with spreadBps field.` }
  }
}

/** Starts a local mock SSE server (OpenAI Chat Completions or Anthropic Messages) driven by `nextTurn(bodyText)`. */
async function startReplayLlmServer(
  nextTurn: (bodyText: string) => ReplayTurn,
  api: LlmApi = 'openai',
): Promise<{
  baseUrl: string
  close(): Promise<void>
}> {
  let cursor = 0
  const server = createServer((req, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const reqTokens = Math.max(1, Math.ceil(Buffer.byteLength(bodyText, 'utf8') / 4))
      const turn = nextTurn(bodyText)
      const isWarmTurn = cursor > 0
      cursor++

      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const calls = turn.toolCalls ?? []
      let outChars = 0

      if (api === 'anthropic') {
        res.write(
          `data: ${JSON.stringify({
            type: 'message_start',
            message: {
              model: 'replay-anthropic',
              usage: {
                input_tokens: isWarmTurn ? Math.ceil(reqTokens * 0.15) : reqTokens,
                cache_read_input_tokens: isWarmTurn ? Math.floor(reqTokens * 0.85) : 0,
              },
            },
          })}\n\n`,
        )
        let blockIndex = 0
        if (turn.text) {
          outChars += turn.text.length
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: turn.text } })}\n\n`,
          )
          res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`)
          blockIndex++
        }
        calls.forEach((call, idx) => {
          const args = JSON.stringify(call.input)
          outChars += args.length
          res.write(
            `data: ${JSON.stringify({
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'tool_use', id: `tu_${cursor}_${idx}`, name: call.name, input: {} },
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'input_json_delta', partial_json: args },
            })}\n\n`,
          )
          res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`)
          blockIndex++
        })
        const outTokens = Math.max(16, Math.ceil(outChars / 4))
        res.write(
          `data: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: outTokens },
          })}\n\n`,
        )
        res.end()
        return
      }

      if (turn.text) {
        outChars += turn.text.length
        res.write(`data: ${JSON.stringify({ model: 'replay-main', choices: [{ delta: { content: turn.text } }] })}\n\n`)
      }
      calls.forEach((call, idx) => {
        const args = JSON.stringify(call.input)
        outChars += args.length
        res.write(
          `data: ${JSON.stringify({
            model: 'replay-main',
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: idx, id: `call_${cursor}_${idx}`, function: { name: call.name, arguments: args } },
                  ],
                },
              },
            ],
          })}\n\n`,
        )
      })
      const finish = calls.length > 0 ? 'tool_calls' : 'stop'
      const outTokens = Math.max(16, Math.ceil(outChars / 4))
      res.write(
        `data: ${JSON.stringify({
          model: 'replay-main',
          choices: [{ delta: {}, finish_reason: finish }],
          usage: {
            prompt_tokens: reqTokens,
            completion_tokens: outTokens,
            prompt_tokens_details: { cached_tokens: isWarmTurn ? Math.floor(reqTokens * 0.85) : 0 },
          },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function runSingleFixture(options: {
  fixture: BenchmarkFixture
  fixtureServer: FixtureServer
  config: ProviderConfig<'llm'>
  mode: 'replay' | 'live'
  coldOrWarm: 'cold' | 'warm'
  pinnedSha: string
  approvalDelayMs: number
  experiments?: BuilderExperiments
}): Promise<RunRecord> {
  const {
    fixture,
    fixtureServer,
    config,
    mode,
    coldOrWarm,
    pinnedSha,
    approvalDelayMs,
    experiments = DEFAULT_BUILDER_EXPERIMENTS,
  } = options
  const tracker = new SpanTracker()
  const rounds: RoundMetric[] = []
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `jaspers-bench-${fixture.id}-`))
  const pluginDir = path.join(tmpRoot, 'plugins', fixture.pluginId)
  const bundleOutDir = path.join(tmpRoot, 'cache', fixture.pluginId)
  await fsp.mkdir(pluginDir, { recursive: true })

  const startedLive = fixture.workflow === 'live-edit-repair'
  let live = startedLive
  let buildVersion = live ? 1 : 0
  const pluginState: { status: PluginInfo['status'] | undefined } = { status: live ? 'ready' : undefined }
  if (live) {
    for (const file of fixture.files(fixtureServer.baseUrl)) {
      await writeBuildFile({ id: fixture.pluginId, live: true, dir: pluginDir }, file.path, file.content)
    }
  }

  let repairs = 0
  let timedOut = false
  let failureOrigin: FailureOrigin = 'none'
  let correctness: RunRecord['correctness'] = {
    bundled: false,
    evaluated: false,
    sourceVerified: false,
    viewRendered: false,
    details: [],
  }

  try {
    await tracker.measure('hub_lookup', async () => {
      await new Promise((r) => setTimeout(r, mode === 'replay' ? 2 : 0))
    })

    const folder = (): BuildFolder => ({ id: fixture.pluginId, live, dir: pluginDir })
    const pluginSnapshot = (): PluginInfo | undefined =>
      pluginState.status
        ? {
            id: fixture.pluginId,
            dir: pluginDir,
            status: pluginState.status,
            version: buildVersion,
            sources: [fixture.testSource],
            views: fixture.expectedView ? [`${fixture.pluginId}/${fixture.expectedView}`] : [],
            errors: pluginState.status === 'error' ? ['build error'] : [],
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
          }
        : undefined

    const history: Turn[] = [
      {
        role: 'user',
        text: fixture.prompt(fixtureServer.baseUrl),
        context: builderRound(
          live ? '(live plugin files)' : '(empty)',
          `${fixture.pluginId}: ${live ? 'ready' : 'not installed yet'}`,
        ),
      },
    ]

    // Drive Terminal's EXACT production builder hooks (same module `build.ts` uses).
    const hooks = createBuilderLoopHooks({
      experiments,
      provider: config.provider,
      defaultEffort: 'medium',
      reference: loadRealReference(),
      request: fixture.prompt(fixtureServer.baseUrl),
      history,
      startedLive,
      isLive: () => live,
      hasEntry: () => fs.existsSync(path.join(pluginDir, 'plugin.tsx')),
      listFiles: () => listFilesSync(folder()),
      pluginInfo: pluginSnapshot,
      runContext: () => ({
        request: fixture.prompt(fixtureServer.baseUrl),
        id: fixture.pluginId,
        taken: [],
        search: false,
        platform: process.platform,
        live,
        begun: false,
        built: [],
      }),
    })

    const tools = makeBuilderTools(experiments.testOnSave)
    let sawBuildFailure = false
    let cuts = 0
    let latestValidated: ReturnType<typeof evaluatePlugin> | null = null
    let latestBuildErrors: string[] = []
    const maxRounds = 12

    const rebuildAndEval = async (): Promise<PluginInfo> => {
      return tracker.measure('validation_build', async () => {
        await fsp.mkdir(bundleOutDir, { recursive: true })
        try {
          const code = await bundlePlugin(pluginDir, path.join(bundleOutDir, 'bundle.js'))
          latestValidated = evaluatePlugin(code, fixture.pluginId)
          latestBuildErrors = []
          buildVersion++
          pluginState.status = 'ready'
          if (sawBuildFailure) {
            repairs++
            sawBuildFailure = false
          }
        } catch (err) {
          latestBuildErrors = [err instanceof Error ? err.message : String(err)]
          pluginState.status = 'error'
          sawBuildFailure = true
        }
        return pluginSnapshot()!
      })
    }

    const runFreshRealSource = async (sourceId: string, args: Record<string, unknown>): Promise<string> => {
      return tracker.measure('source_verify', async () => {
        if (!latestValidated) await rebuildAndEval()
        if (!latestValidated) throw new Error(`Plugin ${fixture.pluginId} is not built.`)
        const sourceName = sourceId.split('/')[1] ?? ''
        const sourceDef = latestValidated.sources[sourceName]
        if (!sourceDef || !('run' in sourceDef)) throw new Error(`Unknown source "${sourceId}".`)
        const parsedArgs = sourceDef.input.parse(args)
        const rawResult = await sourceDef.run(parsedArgs, {
          fetch: (url: string | URL | Request, init?: RequestInit) => fetch(url, init),
          signal: new AbortController().signal,
        } as never)
        const rows = Array.isArray(rawResult) ? rawResult : (rawResult as { rows?: unknown[] })?.rows
        return JSON.stringify(rows ?? rawResult)
      })
    }

    const afterSave = createSaveHandler({
      pluginId: fixture.pluginId,
      testOnSave: experiments.testOnSave,
      canBuild: () => live && fs.existsSync(path.join(pluginDir, 'plugin.tsx')),
      rebuild: () => {},
      waitForBuild: rebuildAndEval,
      describeBuild: (info, id) =>
        info?.status === 'error'
          ? `${id}: error: ${latestBuildErrors[0] ?? 'unknown'}`
          : `${id}: ready (build ${info?.version ?? buildVersion})`,
      lookupSource: (sourceId) => {
        const name = sourceId.startsWith(`${fixture.pluginId}/`) ? sourceId.slice(fixture.pluginId.length + 1) : ''
        const def = name ? latestValidated?.sources[name] : undefined
        return {
          exists: Boolean(def && !def.internal),
          writes: Boolean(def?.writes),
          confirm: Boolean(def?.confirm),
          noStore: Boolean(def?.noStore),
          scope: def?.scope,
          connection: null,
        }
      },
      runFreshSource: runFreshRealSource,
    })

    const currentRoundContext = (): string =>
      builderRound(
        describeFolder(listFilesSync(folder())),
        `${fixture.pluginId}: ${pluginState.status ?? 'not installed yet'}`,
      )

    for (let round = 1; round <= maxRounds; round++) {
      const system = hooks.system()
      const systemBytes = system.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0)
      const requestBytes = systemBytes + Buffer.byteLength(JSON.stringify(history), 'utf8')
      const observer = createObservedFetch(config.provider.api, config.fetch)
      const observedConfig: ProviderConfig<'llm'> = { ...config, fetch: observer.fetch }
      const roundEffort: Effort = cuts > 0 ? 'low' : (hooks.roundEffort() ?? 'medium')

      const roundStart = tracker.elapsed()
      let reply
      try {
        reply = await complete(observedConfig, system, history, tools, {
          stream: true,
          loop: true,
          maxTokens: 16_000,
          effort: roundEffort,
        })
      } catch (err) {
        hooks.onTimeoutOrCut()
        const elapsedMs = tracker.elapsed() - roundStart
        tracker.record('builder_llm', roundStart, tracker.elapsed(), { round, attempt: 0 })
        const msg = err instanceof Error ? err.message : String(err)
        timedOut = /nothing arrived|timed out|524|504/i.test(msg)
        failureOrigin = timedOut ? 'local_quiet_timeout' : 'provider_error'
        rounds.push({
          role: 'builder',
          round,
          attempt: 0,
          provider: config.provider.id,
          model: config.model,
          effort: roundEffort,
          ok: false,
          elapsedMs: roundMs(elapsedMs),
          ttftMs: null,
          stopReason: '',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: null,
          requestBytes,
          toolCallCount: 0,
          errorOrigin: failureOrigin,
        })
        break
      }
      const roundEnd = tracker.elapsed()
      tracker.record('builder_llm', roundStart, roundEnd, { round, attempt: 0 })

      rounds.push({
        role: 'builder',
        round,
        attempt: 0,
        provider: config.provider.id,
        model: reply.resolvedModel ?? config.model,
        effort: roundEffort,
        ok: true,
        elapsedMs: roundMs(roundEnd - roundStart),
        ttftMs: reply.ttftMs !== undefined ? roundMs(reply.ttftMs) : observer.stats().firstDataFrameMs,
        stopReason: reply.stopReason,
        inputTokens: reply.usage.input,
        outputTokens: reply.usage.output,
        cacheReadTokens: reply.usage.cacheRead ?? 0,
        cacheWriteTokens: reply.usage.cacheWrite ?? 0,
        reasoningTokens: reply.usage.reasoningTokens ?? null,
        requestBytes,
        toolCallCount: reply.toolCalls.length,
      })

      if (cutShort(reply.stopReason) === 'length' && reply.toolCalls.length > 0) {
        hooks.onTimeoutOrCut()
        if (++cuts > CUTS_MAX) {
          failureOrigin = 'truncated_length'
          break
        }
        restate(history, currentRoundContext(), CUT_NOTE)
        round--
        continue
      }

      let dispatchCalls = reply.toolCalls
      if (reply.toolCalls.length > 0) {
        const guarded = hooks.beforeCalls(reply.toolCalls)
        if (guarded && 'reject' in guarded) {
          if (++cuts > CUTS_MAX) {
            failureOrigin = 'malformed_args'
            break
          }
          restate(history, currentRoundContext(), guarded.note)
          round--
          continue
        }
        if (guarded && 'calls' in guarded) dispatchCalls = guarded.calls
      }

      // Keep assistant turn's toolCalls and raw verbatim; dispatch reordered calls and map results back.
      history.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, raw: reply.raw })
      if (reply.toolCalls.length === 0) break

      const rawResults: Array<{ callId: string; output: string; isError: boolean }> = []
      for (const call of dispatchCalls) {
        const res = await executeBenchTool(call, {
          folder,
          setLive: () => {
            live = true
          },
          fixture,
          tracker,
          approvalDelayMs,
          afterSave,
          rebuildAndEval,
          runFreshRealSource,
          onSourceError: () => {
            sawBuildFailure = true
          },
        })
        rawResults.push(res)
      }
      const results =
        dispatchCalls === reply.toolCalls
          ? rawResults
          : reply.toolCalls.map((call, idx) => rawResults.find((r) => r.callId === call.id) ?? rawResults[idx]!)
      hooks.afterCalls({ calls: reply.toolCalls, results })
      history.push({
        role: 'tool',
        results,
        context: currentRoundContext(),
      })
    }

    const check = await tracker.measure('first_render', () => verifyPluginFixture(pluginDir, bundleOutDir, fixture))
    correctness = {
      bundled: check.bundled,
      evaluated: check.evaluated,
      sourceVerified: check.sourceVerified,
      viewRendered: check.viewRendered,
      details: check.details,
    }
    if (!check.ok && failureOrigin === 'none') failureOrigin = 'fixture_assertion'

    const summary = tracker.summarize()
    const builderRounds = rounds.filter((r) => r.role === 'builder' && r.ok).length
    const parentRounds = rounds.filter((r) => r.role === 'parent' && r.ok).length
    const sawReasoning = rounds.some((r) => r.reasoningTokens !== null)

    return {
      fixture: fixture.id,
      workflow: fixture.workflow,
      mode,
      coldOrWarm,
      provider: config.provider.id,
      model: config.model,
      os: `${process.platform}-${process.arch}`,
      pinnedSha,
      ok: check.ok && failureOrigin === 'none',
      firstPassSuccess: check.ok && failureOrigin === 'none' && repairs === 0,
      timedOut,
      failureOrigin,
      repairs,
      wallMs: summary.wallMs,
      activeMs: summary.activeMs,
      approvalWaitMs: summary.approvalWaitMs,
      stageMs: summary.stageMs,
      criticalPathBreakdownMs: summary.criticalPathBreakdownMs,
      rounds,
      totals: {
        builderRounds,
        parentRounds,
        totalAttempts: rounds.length,
        inputTokens: rounds.reduce((s, r) => s + r.inputTokens, 0),
        outputTokens: rounds.reduce((s, r) => s + r.outputTokens, 0),
        cacheReadTokens: rounds.reduce((s, r) => s + r.cacheReadTokens, 0),
        cacheWriteTokens: rounds.reduce((s, r) => s + r.cacheWriteTokens, 0),
        reasoningTokens: sawReasoning ? rounds.reduce((s, r) => s + (r.reasoningTokens ?? 0), 0) : null,
        estimatedCostUsd: null,
      },
      correctness,
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
}

async function executeBenchTool(
  call: ToolCall,
  deps: {
    folder: () => BuildFolder
    setLive: () => void
    fixture: BenchmarkFixture
    tracker: SpanTracker
    approvalDelayMs: number
    afterSave: (line: string, rawTest?: unknown) => Promise<string>
    rebuildAndEval: () => Promise<PluginInfo>
    runFreshRealSource: (sourceId: string, args: Record<string, unknown>) => Promise<string>
    onSourceError: () => void
  },
): Promise<{ callId: string; output: string; isError: boolean }> {
  try {
    if (call.name === 'fetch_page') {
      const url = String(call.input.url ?? '')
      const text = await deps.tracker.measure('discovery', async () => {
        const res = await fetch(url)
        const body = await res.text()
        if (body.includes('<div id="root"></div>')) {
          return 'Page appears JS-rendered and nearly empty. Try appending .md or reading /llms.txt.'
        }
        return body
      })
      return { callId: call.id, output: text, isError: false }
    }

    if (call.name === 'list_files') {
      return { callId: call.id, output: describeFolder(listFilesSync(deps.folder())), isError: false }
    }

    if (call.name === 'read_file') {
      return { callId: call.id, output: await readBuildFile(deps.folder(), call.input.path), isError: false }
    }

    if (call.name === 'check_plugin') {
      const info = await deps.rebuildAndEval()
      return {
        callId: call.id,
        output: `${deps.fixture.pluginId}: ${info.status} (build ${info.version})`,
        isError: false,
      }
    }

    if (call.name === 'install_plugin') {
      await deps.tracker.measure('approval_wait', () => new Promise((r) => setTimeout(r, deps.approvalDelayMs)))
      deps.setLive()
      return {
        callId: call.id,
        output: `${deps.fixture.pluginId}: approved; write its files, ending with plugin.tsx.`,
        isError: false,
      }
    }

    if (call.name === 'write_file' || call.name === 'edit_file') {
      const filePath = String(call.input.path ?? '')
      const written = await deps.tracker.measure('tool_write', () =>
        call.name === 'write_file'
          ? writeBuildFile(deps.folder(), filePath, call.input.content)
          : editBuildFile(deps.folder(), filePath, call.input.old, call.input.new),
      )
      const prefix =
        call.name === 'write_file'
          ? `Wrote ${written.path} (${written.size} B).`
          : `Edited ${written.path} (${written.size} B).`
      return { callId: call.id, output: await deps.afterSave(prefix, call.input.test), isError: false }
    }

    if (call.name === 'run_source') {
      const sourceId = String(call.input.source ?? '')
      const rawArgs = call.input.input
      const args =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {}
      try {
        const output = await deps.runFreshRealSource(sourceId, args)
        return { callId: call.id, output, isError: false }
      } catch (err) {
        deps.onSourceError()
        return { callId: call.id, output: err instanceof Error ? err.message : String(err), isError: true }
      }
    }

    return { callId: call.id, output: `Unknown benchmark tool: ${call.name}`, isError: true }
  } catch (err) {
    return { callId: call.id, output: err instanceof Error ? err.message : String(err), isError: true }
  }
}

export interface BaselineReport {
  pinnedSha: string
  os: string
  nodeVersion: string
  mode: 'replay' | 'live'
  generatedAt: string
  promptFootprint: ReturnType<typeof measurePromptFootprint>
  cohorts: CohortSummary[]
  runs: RunRecord[]
}

/** Runs the repeatable TSK-377 baseline benchmark in prompt-reactive replay mode across all 3 fixtures. */
export async function runBaselineReplay(
  runsPerFixture = 3,
  variant: BenchVariant = 'baseline',
  providerId: 'anthropic' | 'jaspers' | 'ollama' = 'jaspers',
): Promise<BaselineReport> {
  const pinnedSha = currentGitSha()
  const fixtureServer = await startFixtureServer()
  const experiments = experimentsForVariant(variant)
  const baseProvider = findProvider('llm', providerId)!
  const runs: RunRecord[] = []
  try {
    for (const fixture of BENCHMARK_FIXTURES) {
      for (let i = 0; i < runsPerFixture; i++) {
        const llm = await startReplayLlmServer(createPromptReactiveReplay(fixture, fixtureServer), baseProvider.api)
        try {
          const provider: Provider<LlmApi> = { ...baseProvider, baseUrl: llm.baseUrl, tokenRequired: false }
          const config: ProviderConfig<'llm'> = {
            provider,
            baseUrl: llm.baseUrl,
            model: provider.model,
            token: '',
            fetch,
          }
          runs.push(
            await runSingleFixture({
              fixture,
              fixtureServer,
              config,
              mode: 'replay',
              coldOrWarm: i === 0 ? 'cold' : 'warm',
              pinnedSha,
              approvalDelayMs: 40,
              experiments,
            }),
          )
        } finally {
          await llm.close()
        }
      }
    }
  } finally {
    await fixtureServer.close()
  }

  const cohorts = BENCHMARK_FIXTURES.map((f) =>
    summarizeCohort(
      f.id,
      runs.filter((r) => r.fixture === f.id),
    ),
  )

  return {
    pinnedSha,
    os: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    mode: 'replay',
    generatedAt: new Date().toISOString(),
    promptFootprint: measurePromptFootprint(),
    cohorts,
    runs,
  }
}

export interface VariantComparisonReport {
  pinnedSha: string
  mode: 'replay' | 'live'
  providerId: string
  generatedAt: string
  variants: Record<BenchVariant, BaselineReport>
}

/** Runs paired prompt-reactive replay comparisons for baseline, TSK-379/380/381 variants, and combined (TSK-382). */
export async function runVariantComparisonReplay(
  runsPerFixture = 2,
  providerId: 'anthropic' | 'jaspers' | 'ollama' = 'anthropic',
): Promise<VariantComparisonReport> {
  const variants: BenchVariant[] = ['baseline', 'grouped-writes', 'low-effort-writes', 'test-on-save', 'combined']
  const out = {} as Record<BenchVariant, BaselineReport>
  for (const variant of variants) {
    out[variant] = await runBaselineReplay(runsPerFixture, variant, providerId)
  }
  return {
    pinnedSha: currentGitSha(),
    mode: 'replay',
    providerId,
    generatedAt: new Date().toISOString(),
    variants: out,
  }
}

function resolveLiveConfig(
  providerId: string,
  modelOverride?: string,
  baseUrlOverride?: string,
): ProviderConfig<'llm'> {
  const provider = findProvider('llm', providerId)
  if (!provider) throw new Error(`Unknown provider "${providerId}".`)
  const envKeyByProvider: Record<string, string | undefined> = {
    anthropic: 'ANTHROPIC_API_KEY',
    bedrock: 'AWS_BEARER_TOKEN_BEDROCK',
    openai: 'OPENAI_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    google: 'GOOGLE_API_KEY',
    groq: 'GROQ_API_KEY',
    xai: 'XAI_API_KEY',
    jaspers: 'JASPERS_TOKEN',
    ollama: undefined,
    custom: 'CUSTOM_API_KEY',
  }
  const envName = envKeyByProvider[providerId]
  const token = envName ? (process.env[envName] ?? '') : ''
  if (provider.tokenRequired && !token) {
    throw new Error(`Missing ${envName ?? 'API key'} in environment for live provider "${providerId}".`)
  }
  const defaultBaseUrl =
    providerId === 'ollama' ? (process.env['OLLAMA_BASE_URL'] ?? provider.baseUrl) : provider.baseUrl
  const baseUrl = baseUrlOverride || defaultBaseUrl
  if (!baseUrl) throw new Error(`Pass --base-url for live provider "${providerId}".`)
  const defaultModel = providerId === 'jaspers' ? 'code' : provider.model
  return {
    provider,
    baseUrl,
    model: modelOverride || defaultModel,
    token,
    fetch,
  }
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

function parseVariant(raw: string | undefined): BenchVariant {
  if (!raw) return 'baseline'
  if (raw === 'verified-handoff') return 'test-on-save'
  const valid: BenchVariant[] = ['baseline', 'grouped-writes', 'low-effort-writes', 'test-on-save', 'combined']
  if ((valid as string[]).includes(raw)) return raw as BenchVariant
  throw new Error(`Unknown --variant "${raw}". Expected ${valid.join(' | ')}.`)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const cmd = args[0] ?? 'baseline'
  const mode = (argValue(args, '--mode') ?? 'replay') as 'replay' | 'live'
  const outPath = argValue(args, '--out')
  const variant = parseVariant(argValue(args, '--variant'))

  if (cmd === 'baseline') {
    const runsPerFixture = Math.max(1, Number(argValue(args, '--runs') ?? '3') || 3)
    if (mode === 'replay') {
      const providerId = (argValue(args, '--provider') as 'anthropic' | 'jaspers' | 'ollama' | undefined) ?? 'jaspers'
      const report = await runBaselineReplay(runsPerFixture, variant, providerId)
      if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
      console.log(JSON.stringify(report, null, 2))
      return
    }
    const providerId = argValue(args, '--provider') ?? 'jaspers'
    const config = resolveLiveConfig(providerId, argValue(args, '--model'), argValue(args, '--base-url'))
    const pinnedSha = currentGitSha()
    const fixtureServer = await startFixtureServer()
    const runs: RunRecord[] = []
    try {
      for (const fixture of BENCHMARK_FIXTURES) {
        for (let i = 0; i < runsPerFixture; i++) {
          runs.push(
            await runSingleFixture({
              fixture,
              fixtureServer,
              config,
              mode: 'live',
              coldOrWarm: i === 0 ? 'cold' : 'warm',
              pinnedSha,
              approvalDelayMs: 50,
              experiments: experimentsForVariant(variant),
            }),
          )
        }
      }
    } finally {
      await fixtureServer.close()
    }
    const report: BaselineReport = {
      pinnedSha,
      os: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      mode: 'live',
      generatedAt: new Date().toISOString(),
      promptFootprint: measurePromptFootprint(),
      cohorts: BENCHMARK_FIXTURES.map((f) =>
        summarizeCohort(
          f.id,
          runs.filter((r) => r.fixture === f.id),
        ),
      ),
      runs,
    }
    if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))
    return
  }

  if (cmd === 'compare') {
    const runsPerFixture = Math.max(1, Number(argValue(args, '--runs') ?? '3') || 3)
    if (mode === 'replay') {
      const providerId = (argValue(args, '--provider') as 'anthropic' | 'jaspers' | 'ollama' | undefined) ?? 'anthropic'
      const report = await runVariantComparisonReplay(runsPerFixture, providerId)
      if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
      console.log(JSON.stringify(report, null, 2))
      return
    }
    const providerId = argValue(args, '--provider') ?? 'jaspers'
    const config = resolveLiveConfig(providerId, argValue(args, '--model'), argValue(args, '--base-url'))
    const pinnedSha = currentGitSha()
    const fixtureServer = await startFixtureServer()
    const variants: BenchVariant[] = ['baseline', 'grouped-writes', 'low-effort-writes', 'test-on-save', 'combined']
    const runsByVariant = Object.fromEntries(variants.map((v) => [v, [] as RunRecord[]])) as Record<
      BenchVariant,
      RunRecord[]
    >
    try {
      for (const fixture of BENCHMARK_FIXTURES) {
        for (let i = 0; i < runsPerFixture; i++) {
          const ordered = i % 2 === 0 ? variants : [...variants].reverse()
          for (const v of ordered) {
            runsByVariant[v].push(
              await runSingleFixture({
                fixture,
                fixtureServer,
                config,
                mode: 'live',
                coldOrWarm: i === 0 ? 'cold' : 'warm',
                pinnedSha,
                approvalDelayMs: 50,
                experiments: experimentsForVariant(v),
              }),
            )
          }
        }
      }
    } finally {
      await fixtureServer.close()
    }
    const report: VariantComparisonReport = {
      pinnedSha,
      mode: 'live',
      providerId,
      generatedAt: new Date().toISOString(),
      variants: Object.fromEntries(
        variants.map((v) => [
          v,
          {
            pinnedSha,
            os: `${process.platform}-${process.arch}`,
            nodeVersion: process.version,
            mode: 'live',
            generatedAt: new Date().toISOString(),
            promptFootprint: measurePromptFootprint(),
            cohorts: BENCHMARK_FIXTURES.map((f) =>
              summarizeCohort(
                f.id,
                runsByVariant[v].filter((r) => r.fixture === f.id),
              ),
            ),
            runs: runsByVariant[v],
          },
        ]),
      ) as Record<BenchVariant, BaselineReport>,
    }
    if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))
    return
  }

  if (cmd === 'probe') {
    const results =
      mode === 'replay'
        ? await runStreamProbeReplayMatrix()
        : await runLiveStreamProbe(
            resolveLiveConfig(
              argValue(args, '--provider') ?? 'jaspers',
              argValue(args, '--model'),
              argValue(args, '--base-url'),
            ),
          )
    const report = {
      pinnedSha: currentGitSha(),
      os: `${process.platform}-${process.arch}`,
      mode,
      generatedAt: new Date().toISOString(),
      results,
    }
    if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))
    return
  }

  if (cmd === 'eye') {
    const input = argValue(args, '--input')
    if (!input) throw new Error('Pass --input <events.jsonl or directory>')
    const stat = fs.statSync(input)
    const files = stat.isDirectory()
      ? fs
          .readdirSync(input, { recursive: true })
          .map((f) => path.join(input, String(f)))
          .filter((f) => f.endsWith('events.jsonl'))
      : [input]
    const report = analyzeEyeFiles(files)
    if (outPath) await fsp.writeFile(outPath, JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))
    return
  }

  throw new Error(`Unknown command "${cmd}". Expected baseline | compare | probe | eye.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
