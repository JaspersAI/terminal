// Adapter-boundary stream instrumentation and fault-replay probe (TSK-378).
// Wraps `fetch` around Terminal's unmodified `complete()` / `sse()` adapters to measure transport
// chunks, keep-alive comments, parsed `data:` frames, tool-argument deltas, silence gaps, and error
// origins across Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions.

import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { complete } from '../../src/main/llm/llm.ts'
import { ProviderError } from '../../src/main/llm/http.ts'
import type { ProviderConfig } from '../../src/main/secrets.ts'
import { cutShort } from '../../src/shared/agent/stop.ts'
import { isTurnTimeout } from '../../src/shared/llm/limits.ts'
import type { Completion, ToolDefinition } from '../../src/shared/llm/llm.ts'
import type { LlmApi, Provider } from '../../src/shared/llm/providers.ts'
import { sseFrames } from '../../src/shared/llm/sse.ts'
import { buildSyntheticPayloadMatrix, type FixtureFile, type SyntheticPayloadCase } from './fixtures.ts'
import { roundMs, type FailureOrigin } from './metrics.ts'

export interface StreamProbeStats {
  ttfbMs: number | null
  firstTransportChunkMs: number | null
  firstDataFrameMs: number | null
  firstArgDeltaMs: number | null
  maxTransportGapMs: number
  maxDataFrameGapMs: number
  maxArgDeltaGapMs: number
  transportChunks: number
  dataFrames: number
  keepAliveComments: number
  argDeltaEvents: number
  toolArgBytes: number
  httpStatus: number | null
  elapsedMs: number
}

export interface StreamProbeResult {
  scenario: string
  api: LlmApi
  provider: string
  model: string
  payloadCase: string
  fileCount: number
  expectedArgBytes: number
  ok: boolean
  stopReason: string
  toolCallCount: number
  parsedToolArgsValid: boolean
  failureOrigin: FailureOrigin
  errorMessage: string | null
  stats: StreamProbeStats
}

const WRITE_FILE_TOOL: ToolDefinition = {
  name: 'write_file',
  description: 'Writes one file of the plugin folder, whole.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
    },
    required: ['path', 'content'],
  },
}

/**
 * Wraps `fetch` at the adapter boundary without modifying production LLM transport code, observing
 * raw transport chunks, SSE keep-alive comments, parsed `data:` frames, and tool-argument deltas.
 */
export function createObservedFetch(
  api: LlmApi,
  baseFetch: FetchLike = fetch,
): { fetch: FetchLike; stats: () => StreamProbeStats } {
  let startedAt = 0
  let endedAt = 0
  let httpStatus: number | null = null
  let ttfbMs: number | null = null
  let firstTransportChunkMs: number | null = null
  let firstDataFrameMs: number | null = null
  let firstArgDeltaMs: number | null = null
  let lastTransportAt: number | null = null
  let lastDataAt: number | null = null
  let lastArgAt: number | null = null
  let maxTransportGapMs = 0
  let maxDataFrameGapMs = 0
  let maxArgDeltaGapMs = 0
  let transportChunks = 0
  let dataFrames = 0
  let keepAliveComments = 0
  let argDeltaEvents = 0
  let toolArgBytes = 0

  const inspectDataPayload = (payload: string, now: number): void => {
    if (payload === '[DONE]') return
    let parsed: Record<string, unknown>
    try {
      const raw: unknown = JSON.parse(payload)
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
      parsed = raw as Record<string, unknown>
    } catch {
      return
    }
    let deltaBytes = 0
    if (api === 'anthropic') {
      const delta = parsed.delta as Record<string, unknown> | undefined
      if (
        parsed.type === 'content_block_delta' &&
        delta?.type === 'input_json_delta' &&
        typeof delta.partial_json === 'string'
      ) {
        deltaBytes = Buffer.byteLength(delta.partial_json, 'utf8')
      }
    } else if (api === 'openai-responses') {
      if (parsed.type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
        deltaBytes = Buffer.byteLength(parsed.delta, 'utf8')
      } else if (parsed.type === 'response.completed' || parsed.type === 'response.incomplete') {
        const resp = parsed.response as { output?: Array<{ type?: string; arguments?: string }> } | undefined
        if (deltaBytes === 0 && argDeltaEvents === 0 && Array.isArray(resp?.output)) {
          for (const item of resp.output) {
            if (item.type === 'function_call' && typeof item.arguments === 'string') {
              deltaBytes += Buffer.byteLength(item.arguments, 'utf8')
            }
          }
        }
      }
    } else {
      const choices = parsed.choices as
        Array<{ delta?: { tool_calls?: Array<{ function?: { arguments?: string } }> } }> | undefined
      const tcs = choices?.[0]?.delta?.tool_calls
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments.length > 0) {
            deltaBytes += Buffer.byteLength(tc.function.arguments, 'utf8')
          }
        }
      }
    }
    if (deltaBytes > 0) {
      argDeltaEvents++
      toolArgBytes += deltaBytes
      if (firstArgDeltaMs === null) firstArgDeltaMs = now - startedAt
      if (lastArgAt !== null) maxArgDeltaGapMs = Math.max(maxArgDeltaGapMs, now - lastArgAt)
      else maxArgDeltaGapMs = Math.max(maxArgDeltaGapMs, now - startedAt)
      lastArgAt = now
    }
  }

  const wrapped: FetchLike = async (input, init) => {
    startedAt = performance.now()
    const response = await baseFetch(input, init)
    httpStatus = response.status
    ttfbMs = performance.now() - startedAt
    if (!response.body) {
      endedAt = performance.now()
      return response
    }
    const decoder = new TextDecoder()
    let sseBuffer = ''
    const reader = response.body.getReader()
    const observedStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read()
          const now = performance.now()
          if (chunk.done) {
            endedAt = now
            controller.close()
            return
          }
          transportChunks++
          if (firstTransportChunkMs === null) firstTransportChunkMs = now - startedAt
          if (lastTransportAt !== null) maxTransportGapMs = Math.max(maxTransportGapMs, now - lastTransportAt)
          lastTransportAt = now

          const text = decoder.decode(chunk.value, { stream: true })
          const commentMatches = text.match(/(?:^|\r?\n):[^\r\n]*/g)
          if (commentMatches) keepAliveComments += commentMatches.length

          sseBuffer += text
          const { data, rest } = sseFrames(sseBuffer)
          sseBuffer = rest
          for (const payload of data) {
            dataFrames++
            if (firstDataFrameMs === null) firstDataFrameMs = now - startedAt
            if (lastDataAt !== null) maxDataFrameGapMs = Math.max(maxDataFrameGapMs, now - lastDataAt)
            lastDataAt = now
            inspectDataPayload(payload, now)
          }

          controller.enqueue(chunk.value)
        } catch (err) {
          endedAt = performance.now()
          controller.error(err)
        }
      },
      async cancel(reason) {
        endedAt = performance.now()
        await reader.cancel(reason).catch(() => {})
      },
    })
    return new Response(observedStream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }

  return {
    fetch: wrapped,
    stats: () => ({
      ttfbMs: ttfbMs === null ? null : roundMs(ttfbMs),
      firstTransportChunkMs: firstTransportChunkMs === null ? null : roundMs(firstTransportChunkMs),
      firstDataFrameMs: firstDataFrameMs === null ? null : roundMs(firstDataFrameMs),
      firstArgDeltaMs: firstArgDeltaMs === null ? null : roundMs(firstArgDeltaMs),
      maxTransportGapMs: roundMs(maxTransportGapMs),
      maxDataFrameGapMs: roundMs(maxDataFrameGapMs),
      maxArgDeltaGapMs: roundMs(maxArgDeltaGapMs),
      transportChunks,
      dataFrames,
      keepAliveComments,
      argDeltaEvents,
      toolArgBytes,
      httpStatus,
      elapsedMs: roundMs(Math.max(0, (endedAt || performance.now()) - startedAt)),
    }),
  }
}

export function classifyFailureOrigin(err: unknown, abortedByUser: boolean, elapsedMs: number): FailureOrigin {
  if (abortedByUser) return 'user_cancel'
  const message = err instanceof Error ? err.message : String(err)
  const status = err instanceof ProviderError ? err.status : null
  if (/nothing arrived for \d+ s/i.test(message)) return 'local_quiet_timeout'
  if (status === 504 || status === 522 || status === 524 || status === 408) return 'gateway_timeout'
  if (status !== null && status >= 400) return 'provider_error'
  if (isTurnTimeout(message, elapsedMs)) return 'local_quiet_timeout'
  if (/terminated|other side closed|premature close|ECONNRESET|socket hang up|stream/i.test(message)) {
    return 'stream_disconnect'
  }
  return 'provider_error'
}

function makeTestConfig(api: LlmApi, baseUrl: string, observedFetch: FetchLike): ProviderConfig<'llm'> {
  const provider: Provider<LlmApi> = {
    id: `replay-${api}`,
    name: `Replay (${api})`,
    hint: '',
    api,
    baseUrl,
    model: api === 'anthropic' ? 'claude-replay' : api === 'openai-responses' ? 'gpt-replay' : 'gemini-replay',
    tokenRequired: false,
  }
  return {
    provider,
    baseUrl,
    model: provider.model,
    token: '',
    fetch: observedFetch,
  }
}

function checkToolCallsComplete(reply: Completion, files: readonly FixtureFile[]): boolean {
  if (reply.toolCalls.length !== files.length) return false
  return files.every((file, idx) => {
    const call = reply.toolCalls[idx]
    return call?.name === 'write_file' && call.input.path === file.path && call.input.content === file.content
  })
}

/** Emits SSE frames for one replay scenario on the selected wire protocol. */
function writeReplayStream(
  api: LlmApi,
  res: ServerResponse,
  payloadCase: SyntheticPayloadCase,
  mode:
    | 'eager-complete'
    | 'buffered-keepalive-ok'
    | 'buffered-keepalive-timeout'
    | 'truncated-length'
    | 'malformed-normal-stop'
    | 'gateway-524'
    | 'disconnect-mid-stream'
    | 'disconnect-after-finish'
    | 'slow-for-cancel',
): void {
  if (mode === 'gateway-524') {
    res.writeHead(524, { 'content-type': 'text/html', 'retry-after': '120' })
    res.end('<!doctype html><html><head><title>524: A timeout occurred</title></head></html>')
    return
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const timers: NodeJS.Timeout[] = []
  res.on('close', () => {
    for (const t of timers) clearTimeout(t)
  })
  const later = (ms: number, fn: () => void): void => {
    const t = setTimeout(fn, ms)
    timers.push(t)
  }

  const writeSse = (obj: unknown): void => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`)
  }

  if (mode === 'slow-for-cancel') {
    if (api === 'anthropic') {
      writeSse({ type: 'message_start', message: { model: 'claude-replay', usage: { input_tokens: 100 } } })
      writeSse({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'tu_0', name: 'write_file', input: {} },
      })
    } else if (api === 'openai-responses') {
      writeSse({
        type: 'response.output_item.added',
        item: { type: 'function_call', call_id: 'fc_0', name: 'write_file' },
      })
    } else {
      writeSse({
        choices: [
          { delta: { tool_calls: [{ index: 0, id: 'tc_0', function: { name: 'write_file', arguments: '' } }] } },
        ],
      })
    }
    const ka = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n')
    }, 20)
    timers.push(ka as unknown as NodeJS.Timeout)
    return
  }

  if (mode === 'buffered-keepalive-timeout') {
    // Emit one thinking/start frame, then only transport keep-alive comments until client QUIET_MS aborts.
    if (api === 'anthropic') {
      writeSse({ type: 'message_start', message: { model: 'claude-replay', usage: { input_tokens: 100 } } })
      writeSse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
      writeSse({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Planning plugin files...' },
      })
    } else if (api === 'openai-responses') {
      writeSse({ type: 'response.created', response: { status: 'in_progress' } })
    } else {
      writeSse({ choices: [{ delta: { reasoning: 'Planning plugin files...' } }] })
    }
    const ka = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n')
    }, 15)
    timers.push(ka as unknown as NodeJS.Timeout)
    return
  }

  const sendCalls = (
    calls: Array<{ id: string; argsJson: string }>,
    options: {
      chunked: boolean
      truncateLast?: boolean
      disconnectMid?: boolean
      disconnectAfter?: boolean
      delayBeforeCallsMs?: number
    },
  ): void => {
    const startDelay = options.delayBeforeCallsMs ?? 0
    if (startDelay > 0) {
      if (api === 'anthropic') {
        writeSse({ type: 'message_start', message: { model: 'claude-replay', usage: { input_tokens: 100 } } })
      } else if (api === 'openai-responses') {
        writeSse({ type: 'response.created', response: { status: 'in_progress' } })
      } else {
        writeSse({ choices: [{ delta: { reasoning: 'Buffering tool payload...' } }] })
      }
      const ka = setInterval(() => {
        if (!res.writableEnded) res.write(': keep-alive\n\n')
      }, 15)
      timers.push(ka as unknown as NodeJS.Timeout)
      later(startDelay, () => {
        clearInterval(ka)
        emitAll()
      })
      return
    }
    emitAll()

    function emitAll(): void {
      if (api === 'anthropic') {
        if (startDelay === 0) {
          writeSse({ type: 'message_start', message: { model: 'claude-replay', usage: { input_tokens: 500 } } })
        }
        let delay = 0
        calls.forEach((call, idx) => {
          later(delay, () => {
            writeSse({
              type: 'content_block_start',
              index: idx,
              content_block: { type: 'tool_use', id: call.id, name: 'write_file', input: {} },
            })
          })
          const parts = options.chunked ? sliceText(call.argsJson, 512) : [call.argsJson]
          for (const part of parts) {
            delay += options.chunked ? 4 : 0
            later(delay, () => {
              writeSse({
                type: 'content_block_delta',
                index: idx,
                delta: { type: 'input_json_delta', partial_json: part },
              })
            })
          }
          if (options.disconnectMid && idx === calls.length - 1) {
            later(delay + 5, () => res.socket?.resetAndDestroy())
            return
          }
          delay += 2
          later(delay, () => {
            writeSse({ type: 'content_block_stop', index: idx })
          })
        })
        if (options.disconnectMid) return
        later(delay + 4, () => {
          writeSse({
            type: 'message_delta',
            delta: { stop_reason: options.truncateLast ? 'max_tokens' : 'tool_use' },
            usage: { output_tokens: 300 },
          })
          if (options.disconnectAfter) {
            later(5, () => res.socket?.resetAndDestroy())
          } else {
            res.end()
          }
        })
        return
      }

      if (api === 'openai-responses') {
        let delay = 0
        calls.forEach((call) => {
          later(delay, () => {
            writeSse({
              type: 'response.output_item.added',
              item: { type: 'function_call', call_id: call.id, name: 'write_file' },
            })
          })
          const parts = options.chunked ? sliceText(call.argsJson, 512) : [call.argsJson]
          for (const part of parts) {
            delay += options.chunked ? 4 : 0
            later(delay, () => {
              writeSse({ type: 'response.function_call_arguments.delta', call_id: call.id, delta: part })
            })
          }
        })
        if (options.disconnectMid) {
          later(delay + 5, () => res.socket?.resetAndDestroy())
          return
        }
        later(delay + 5, () => {
          const output = calls.map((call) => ({
            type: 'function_call',
            call_id: call.id,
            name: 'write_file',
            arguments: call.argsJson,
          }))
          writeSse({
            type: options.truncateLast ? 'response.incomplete' : 'response.completed',
            response: {
              model: 'gpt-replay',
              status: options.truncateLast ? 'incomplete' : 'completed',
              incomplete_details: options.truncateLast ? { reason: 'max_output_tokens' } : null,
              output,
              usage: { input_tokens: 500, output_tokens: 300 },
            },
          })
          if (options.disconnectAfter) {
            later(5, () => res.socket?.resetAndDestroy())
          } else {
            res.end()
          }
        })
        return
      }

      // OpenAI Chat Completions
      let delay = 0
      calls.forEach((call, idx) => {
        const parts = options.chunked ? sliceText(call.argsJson, 512) : [call.argsJson]
        parts.forEach((part, partIdx) => {
          delay += options.chunked ? 4 : 0
          later(delay, () => {
            writeSse({
              model: 'gemini-replay',
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        ...(partIdx === 0 ? { id: call.id } : {}),
                        function: { ...(partIdx === 0 ? { name: 'write_file' } : {}), arguments: part },
                      },
                    ],
                  },
                },
              ],
            })
          })
        })
      })
      if (options.disconnectMid) {
        later(delay + 5, () => res.socket?.resetAndDestroy())
        return
      }
      later(delay + 5, () => {
        writeSse({
          model: 'gemini-replay',
          choices: [{ delta: {}, finish_reason: options.truncateLast ? 'length' : 'tool_calls' }],
          usage: { prompt_tokens: 500, completion_tokens: 300 },
        })
        if (options.disconnectAfter) {
          later(5, () => res.socket?.resetAndDestroy())
        } else {
          res.write('data: [DONE]\n\n')
          res.end()
        }
      })
    }
  }

  const baseCalls = payloadCase.files.map((f, idx) => ({
    id: `call_${idx}`,
    argsJson: JSON.stringify({ path: f.path, content: f.content }),
  }))

  switch (mode) {
    case 'eager-complete':
      sendCalls(baseCalls, { chunked: true })
      return
    case 'buffered-keepalive-ok':
      sendCalls(baseCalls, { chunked: false, delayBeforeCallsMs: 90 })
      return
    case 'truncated-length': {
      const cutCalls = baseCalls.map((c, idx) =>
        idx === baseCalls.length - 1 ? { ...c, argsJson: c.argsJson.slice(0, Math.floor(c.argsJson.length / 2)) } : c,
      )
      sendCalls(cutCalls, { chunked: true, truncateLast: true })
      return
    }
    case 'malformed-normal-stop': {
      const badCalls = baseCalls.map((c, idx) =>
        idx === baseCalls.length - 1 ? { ...c, argsJson: '{"path":"plugin.tsx","content":"unterminated' } : c,
      )
      sendCalls(badCalls, { chunked: true, truncateLast: false })
      return
    }
    case 'disconnect-mid-stream':
      sendCalls(baseCalls, { chunked: true, disconnectMid: true })
      return
    case 'disconnect-after-finish':
      sendCalls(baseCalls, { chunked: true, disconnectAfter: true })
      return
  }
}

function sliceText(text: string, size: number): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out.length > 0 ? out : ['']
}

/** Runs the full deterministic TSK-378 replay matrix across all three Terminal LLM wire adapters. */
export async function runStreamProbeReplayMatrix(): Promise<StreamProbeResult[]> {
  const payloads = buildSyntheticPayloadMatrix()
  const groupedCase = payloads.find((p) => p.name === 'grouped-4file')!
  const smallCase = payloads.find((p) => p.name === 'small-1file')!
  const oversizedCase = payloads.find((p) => p.name === 'oversized-4file')!
  const apis: readonly LlmApi[] = ['anthropic', 'openai-responses', 'openai']

  const scenarios: Array<{
    name: string
    payload: SyntheticPayloadCase
    mode: Parameters<typeof writeReplayStream>[3]
    timeoutMs: number
    cancelAfterMs?: number
  }> = [
    { name: 'eager-small-1file', payload: smallCase, mode: 'eager-complete', timeoutMs: 2_000 },
    { name: 'eager-grouped-4file', payload: groupedCase, mode: 'eager-complete', timeoutMs: 2_000 },
    { name: 'eager-oversized-4file', payload: oversizedCase, mode: 'eager-complete', timeoutMs: 3_000 },
    { name: 'buffered-keepalive-within-limit', payload: groupedCase, mode: 'buffered-keepalive-ok', timeoutMs: 2_000 },
    {
      name: 'buffered-keepalive-exceeds-quiet',
      payload: groupedCase,
      mode: 'buffered-keepalive-timeout',
      timeoutMs: 110,
    },
    { name: 'truncated-length-mid-call', payload: groupedCase, mode: 'truncated-length', timeoutMs: 2_000 },
    { name: 'malformed-json-normal-stop', payload: groupedCase, mode: 'malformed-normal-stop', timeoutMs: 2_000 },
    { name: 'gateway-524-timeout', payload: groupedCase, mode: 'gateway-524', timeoutMs: 2_000 },
    { name: 'disconnect-mid-stream', payload: groupedCase, mode: 'disconnect-mid-stream', timeoutMs: 2_000 },
    {
      name: 'disconnect-after-finish-salvage',
      payload: groupedCase,
      mode: 'disconnect-after-finish',
      timeoutMs: 2_000,
    },
    {
      name: 'user-cancel-mid-stream',
      payload: groupedCase,
      mode: 'slow-for-cancel',
      timeoutMs: 2_000,
      cancelAfterMs: 60,
    },
  ]

  const results: StreamProbeResult[] = []

  for (const api of apis) {
    for (const sc of scenarios) {
      const server = createServer((_req, res) => writeReplayStream(api, res, sc.payload, sc.mode))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as AddressInfo).port
      const baseUrl = `http://127.0.0.1:${port}`
      const observer = createObservedFetch(api)
      const config = makeTestConfig(api, baseUrl, observer.fetch)
      const controller = new AbortController()
      let abortedByUser = false
      const cancelTimer =
        sc.cancelAfterMs !== undefined
          ? setTimeout(() => {
              abortedByUser = true
              controller.abort(new Error('Stopped by user'))
            }, sc.cancelAfterMs)
          : undefined

      const started = performance.now()
      try {
        const reply = await complete(
          config,
          'You are the plugin builder.',
          [{ role: 'user', text: `Write ${sc.payload.name}` }],
          [WRITE_FILE_TOOL],
          { stream: true, loop: true, timeoutMs: sc.timeoutMs, signal: controller.signal },
        )
        const valid = checkToolCallsComplete(reply, sc.payload.files)
        const isCut = cutShort(reply.stopReason) === 'length'
        const failureOrigin: FailureOrigin = isCut ? 'truncated_length' : valid ? 'none' : 'malformed_args'
        results.push({
          scenario: sc.name,
          api,
          provider: config.provider.id,
          model: config.model,
          payloadCase: sc.payload.name,
          fileCount: sc.payload.fileCount,
          expectedArgBytes: sc.payload.totalToolArgBytes,
          ok: !isCut && valid,
          stopReason: reply.stopReason,
          toolCallCount: reply.toolCalls.length,
          parsedToolArgsValid: valid,
          failureOrigin,
          errorMessage: null,
          stats: observer.stats(),
        })
      } catch (err) {
        const elapsedMs = performance.now() - started
        const origin = classifyFailureOrigin(err, abortedByUser, elapsedMs)
        results.push({
          scenario: sc.name,
          api,
          provider: config.provider.id,
          model: config.model,
          payloadCase: sc.payload.name,
          fileCount: sc.payload.fileCount,
          expectedArgBytes: sc.payload.totalToolArgBytes,
          ok: false,
          stopReason: '',
          toolCallCount: 0,
          parsedToolArgsValid: false,
          failureOrigin: origin,
          errorMessage: err instanceof Error ? err.message : String(err),
          stats: observer.stats(),
        })
      } finally {
        if (cancelTimer) clearTimeout(cancelTimer)
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  }

  return results
}

/**
 * Runs the TSK-378 live stream-gap probe against a real configured provider route using Terminal's
 * unmodified `complete()` wire adapter and `createObservedFetch`.
 */
export async function runLiveStreamProbe(config: ProviderConfig<'llm'>): Promise<StreamProbeResult[]> {
  const payloads = buildSyntheticPayloadMatrix().filter((p) =>
    ['small-1file', 'medium-2file', 'grouped-4file', 'large-1file'].includes(p.name),
  )
  const results: StreamProbeResult[] = []

  for (const payloadCase of payloads) {
    const observer = createObservedFetch(config.provider.api, config.fetch)
    const observedConfig: ProviderConfig<'llm'> = { ...config, fetch: observer.fetch }
    const fileList = payloadCase.files
      .map((f) => `File: ${f.path} (${Buffer.byteLength(f.content, 'utf8')} bytes)\n\`\`\`\n${f.content}\n\`\`\``)
      .join('\n\n')
    const prompt = `Emit exactly ${payloadCase.fileCount} write_file tool call(s) in this single response with the exact file path and content below. Do not add extra prose.\n\n${fileList}`
    const started = performance.now()
    try {
      const reply = await complete(
        observedConfig,
        'You are a benchmark harness testing tool-call streaming fidelity. Follow instructions exactly.',
        [{ role: 'user', text: prompt }],
        [WRITE_FILE_TOOL],
        { stream: true, loop: true, maxTokens: 16_000, effort: 'medium' },
      )
      const valid =
        reply.toolCalls.length === payloadCase.fileCount &&
        reply.toolCalls.every((c) => typeof c.input.path === 'string' && typeof c.input.content === 'string')
      const isCut = cutShort(reply.stopReason) === 'length'
      results.push({
        scenario: `live-${payloadCase.name}`,
        api: config.provider.api,
        provider: config.provider.id,
        model: config.model,
        payloadCase: payloadCase.name,
        fileCount: payloadCase.fileCount,
        expectedArgBytes: payloadCase.totalToolArgBytes,
        ok: !isCut && valid,
        stopReason: reply.stopReason,
        toolCallCount: reply.toolCalls.length,
        parsedToolArgsValid: valid,
        failureOrigin: isCut ? 'truncated_length' : valid ? 'none' : 'malformed_args',
        errorMessage: null,
        stats: observer.stats(),
      })
    } catch (err) {
      const elapsedMs = performance.now() - started
      results.push({
        scenario: `live-${payloadCase.name}`,
        api: config.provider.api,
        provider: config.provider.id,
        model: config.model,
        payloadCase: payloadCase.name,
        fileCount: payloadCase.fileCount,
        expectedArgBytes: payloadCase.totalToolArgBytes,
        ok: false,
        stopReason: '',
        toolCallCount: 0,
        parsedToolArgsValid: false,
        failureOrigin: classifyFailureOrigin(err, false, elapsedMs),
        errorMessage: err instanceof Error ? err.message : String(err),
        stats: observer.stats(),
      })
    }
  }

  return results
}
