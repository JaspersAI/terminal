import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callToolWithFreshSchema, listAllTools, type ToolMetadata } from './mcp-tools.ts'
import { streamableHttpFetch } from './oauth-refresh.ts'

interface MockTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  execution?: { taskSupport?: 'optional' | 'required' | 'forbidden' }
}

interface MockServer {
  client: Client
  listCount: () => number
  callCount: () => number
  setPages: (pages: MockTool[][]) => void
  setCallHandler: (handler: (name: string, args: Record<string, unknown>) => Record<string, unknown>) => void
  setFailNextList: (err: Error | null) => void
  close: () => Promise<void>
}

async function connectMockServer(
  initialPages: MockTool[][],
  initialCall: (name: string, args: Record<string, unknown>) => Record<string, unknown>,
): Promise<MockServer> {
  let pages = initialPages
  let onCall = initialCall
  let failNextList: Error | null = null
  let listCount = 0
  let callCount = 0

  const fetchImpl = streamableHttpFetch(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id?: unknown
      method?: string
      params?: Record<string, unknown>
    }
    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-bff', version: '1.0.0' },
        },
      })
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    if (body.method === 'tools/list') {
      listCount++
      if (failNextList) {
        const err = failNextList
        failNextList = null
        throw err
      }
      const cursor = typeof body.params?.cursor === 'string' ? Number(body.params.cursor) : 0
      const pageTools = pages[cursor] ?? []
      const nextCursor = cursor + 1 < pages.length ? String(cursor + 1) : undefined
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: pageTools, ...(nextCursor ? { nextCursor } : {}) },
      })
    }
    if (body.method === 'tools/call') {
      callCount++
      const name = String(body.params?.name ?? '')
      const args = (body.params?.arguments ?? {}) as Record<string, unknown>
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: onCall(name, args),
      })
    }
    return new Response('not found', { status: 404 })
  })

  const client = new Client({ name: 'test-terminal', version: '0.1.0' })
  const transport = new StreamableHTTPClientTransport(new URL('https://research-api.example/mcp'), {
    fetch: fetchImpl,
  })
  await client.connect(transport)
  return {
    client,
    listCount: () => listCount,
    callCount: () => callCount,
    setPages: (next) => {
      pages = next
    },
    setCallHandler: (next) => {
      onCall = next
    },
    setFailNextList: (err) => {
      failNextList = err
    },
    close: () => client.close(),
  }
}

const ASK_INPUT_SCHEMA = {
  type: 'object',
  properties: { message: { type: 'string' } },
  required: ['message'],
}

const OLD_RESULT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { result: { type: 'string' } },
  required: ['result'],
}

test('drops stale outputSchema validator across a stateless server deploy without re-executing tools/call', async () => {
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }]],
    () => ({
      content: [{ type: 'text', text: '{"session_id":"ses_1","turn":{"turn_id":"t_1"}}' }],
      structuredContent: { session_id: 'ses_1', turn: { turn_id: 't_1' } },
    }),
  )
  try {
    let metadata: ToolMetadata = (await listAllTools(srv.client)).metadata
    assert.equal(srv.listCount(), 1)

    // Server deploys structuredContent without outputSchema (like research-bff#23 / screener-bff#36).
    srv.setPages([[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA }]])

    const result = await callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'Analyze AAPL' } },
      undefined,
      {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      },
    )

    assert.deepEqual(result.structuredContent, { session_id: 'ses_1', turn: { turn_id: 't_1' } })
    assert.equal(srv.callCount(), 1, 'mutating tool must be executed exactly once')
    assert.equal(srv.listCount(), 2, 'stale validator triggers exactly one tools/list refresh')

    // Subsequent calls use the refreshed metadata with zero extra tools/list calls.
    const second = await callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'Follow up' } },
      undefined,
      {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      },
    )
    assert.deepEqual(second.structuredContent, { session_id: 'ses_1', turn: { turn_id: 't_1' } })
    assert.equal(srv.callCount(), 2)
    assert.equal(srv.listCount(), 2)
  } finally {
    await srv.close()
  }
})

test('recompiles an upgraded outputSchema even when the server reuses the same JSON Schema $id', async () => {
  const v1Schema = {
    $id: 'urn:jaspers:research_ask:output',
    type: 'object',
    properties: { result: { type: 'string' } },
    required: ['result'],
  }
  const v2Schema = {
    $id: 'urn:jaspers:research_ask:output',
    type: 'object',
    properties: { session_id: { type: 'string' } },
    required: ['session_id'],
  }
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: v1Schema }]],
    () => ({
      content: [{ type: 'text', text: '{"session_id":"ses_2"}' }],
      structuredContent: { session_id: 'ses_2' },
    }),
  )
  try {
    let metadata = (await listAllTools(srv.client)).metadata
    srv.setPages([[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: v2Schema }]])

    const result = await callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'Check MSFT' } },
      undefined,
      {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      },
    )
    assert.deepEqual(result.structuredContent, { session_id: 'ses_2' })
    assert.equal(srv.callCount(), 1)
    assert.equal(srv.listCount(), 2)
  } finally {
    await srv.close()
  }
})

test('still throws McpError without re-executing when the refreshed outputSchema genuinely rejects the response', async () => {
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }]],
    () => ({
      content: [{ type: 'text', text: '{"wrong":true}' }],
      structuredContent: { wrong: true },
    }),
  )
  try {
    let metadata = (await listAllTools(srv.client)).metadata

    await assert.rejects(
      callToolWithFreshSchema(srv.client, { name: 'research_ask', arguments: { message: 'Test' } }, undefined, {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      }),
      (err: unknown) =>
        err instanceof McpError &&
        err.code === ErrorCode.InvalidParams &&
        /Structured content does not match the tool's output schema/.test(err.message) &&
        /required property 'result'/.test(err.message),
    )
    assert.equal(srv.callCount(), 1)
    assert.equal(srv.listCount(), 2)
  } finally {
    await srv.close()
  }
})

test('keeps the original validation McpError if tools/list refresh fails so callers do not retry a mutating call', async () => {
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }]],
    () => ({
      content: [{ type: 'text', text: '{"session_id":"ses_3"}' }],
      structuredContent: { session_id: 'ses_3' },
    }),
  )
  try {
    let metadata = (await listAllTools(srv.client)).metadata
    srv.setFailNextList(new TypeError('fetch failed'))

    await assert.rejects(
      callToolWithFreshSchema(srv.client, { name: 'research_ask', arguments: { message: 'Test' } }, undefined, {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      }),
      (err: unknown) =>
        err instanceof McpError &&
        err.code === ErrorCode.InvalidParams &&
        /Structured content does not match the tool's output schema/.test(err.message),
    )
    assert.equal(srv.callCount(), 1)
    assert.equal(srv.listCount(), 2)
  } finally {
    await srv.close()
  }
})

test('skips outputSchema validation when isError is true and preserves validators across paginated tools/list', async () => {
  const srv = await connectMockServer(
    [
      [{ name: 'page_one_tool', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }],
      [{ name: 'page_two_tool', inputSchema: ASK_INPUT_SCHEMA }],
    ],
    (name) =>
      name === 'page_one_tool'
        ? { isError: true, content: [{ type: 'text', text: 'upstream failed' }] }
        : { content: [{ type: 'text', text: 'ok' }] },
  )
  try {
    const { listed, metadata } = await listAllTools(srv.client)
    assert.deepEqual(
      listed.map((t) => t.name),
      ['page_one_tool', 'page_two_tool'],
    )
    // Page 1's output validator must survive fetching page 2.
    assert.equal(metadata.validators.has('page_one_tool'), true)

    const errorResult = await callToolWithFreshSchema(
      srv.client,
      { name: 'page_one_tool', arguments: { message: 'Test' } },
      undefined,
      {
        getMetadata: () => metadata,
        refresh: async () => (await listAllTools(srv.client)).metadata,
      },
    )
    assert.equal(errorResult.isError, true)
    assert.equal(srv.listCount(), 2, 'only the two initial pages; isError does not trigger refresh')
  } finally {
    await srv.close()
  }
})

test('recovers when a server drops outputSchema and stops returning structuredContent', async () => {
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }]],
    () => ({ content: [{ type: 'text', text: 'plain text reply' }] }),
  )
  try {
    let metadata = (await listAllTools(srv.client)).metadata
    srv.setPages([[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA }]])

    const result = await callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'Test' } },
      undefined,
      {
        getMetadata: () => metadata,
        refresh: async () => {
          metadata = (await listAllTools(srv.client)).metadata
          return metadata
        },
      },
    )
    assert.deepEqual(result.content, [{ type: 'text', text: 'plain text reply' }])
    assert.equal(srv.callCount(), 1)
    assert.equal(srv.listCount(), 2)
  } finally {
    await srv.close()
  }
})

test('refuses task-required tools before sending tools/call', async () => {
  const srv = await connectMockServer(
    [[{ name: 'long_job', inputSchema: ASK_INPUT_SCHEMA, execution: { taskSupport: 'required' } }]],
    () => ({ content: [{ type: 'text', text: 'should not run' }] }),
  )
  try {
    const { metadata } = await listAllTools(srv.client)
    await assert.rejects(
      callToolWithFreshSchema(srv.client, { name: 'long_job', arguments: { message: 'Go' } }, undefined, {
        getMetadata: () => metadata,
        refresh: async () => metadata,
      }),
      (err: unknown) =>
        err instanceof McpError &&
        err.code === ErrorCode.InvalidRequest &&
        /requires task-based execution/.test(err.message),
    )
    assert.equal(srv.callCount(), 0)
  } finally {
    await srv.close()
  }
})

test('concurrent calls hitting a stale validator share one refresh and honor per-caller abort signals', async () => {
  const srv = await connectMockServer(
    [[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA, outputSchema: OLD_RESULT_OUTPUT_SCHEMA }]],
    (_name, args) => ({
      content: [{ type: 'text', text: JSON.stringify({ echo: args.message }) }],
      structuredContent: { echo: args.message },
    }),
  )
  try {
    let metadata = (await listAllTools(srv.client)).metadata
    srv.setPages([[{ name: 'research_ask', inputSchema: ASK_INPUT_SCHEMA }]])

    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    let inflight: Promise<ToolMetadata> | undefined
    const sharedRefresh = (): Promise<ToolMetadata> => {
      if (inflight) return inflight
      inflight = (async () => {
        await refreshGate
        metadata = (await listAllTools(srv.client)).metadata
        return metadata
      })().finally(() => {
        inflight = undefined
      })
      return inflight
    }

    const abortOne = new AbortController()
    const callA = callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'A' } },
      { signal: abortOne.signal },
      { getMetadata: () => metadata, refresh: sharedRefresh },
    )
    const callB = callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'B' } },
      undefined,
      { getMetadata: () => metadata, refresh: sharedRefresh },
    )
    const callC = callToolWithFreshSchema(
      srv.client,
      { name: 'research_ask', arguments: { message: 'C' } },
      undefined,
      { getMetadata: () => metadata, refresh: sharedRefresh },
    )

    // Let all three tools/call responses arrive and park on sharedRefresh, then abort only callA.
    await new Promise((resolve) => setTimeout(resolve, 25))
    abortOne.abort(new Error('caller cancelled'))
    await assert.rejects(callA, /caller cancelled/)

    releaseRefresh()
    const [resB, resC] = await Promise.all([callB, callC])
    assert.deepEqual(resB.structuredContent, { echo: 'B' })
    assert.deepEqual(resC.structuredContent, { echo: 'C' })
    assert.equal(srv.callCount(), 3, 'each call executes tools/call once')
    assert.equal(srv.listCount(), 2, 'concurrent mismatches share one tools/list refresh')
  } finally {
    await srv.close()
  }
})
