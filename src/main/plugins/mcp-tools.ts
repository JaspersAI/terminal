import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
  type CallToolRequest,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js'
import { untilAborted } from '../../shared/abort.ts'
import type { ListedTool } from '../../shared/plugins/apps.ts'

// Tool listing and call-time output validation kept out of Electron so tests can drive a real MCP
// Client against an upgrading server. Stateless HTTP servers (including Jaspers' BFFs) cannot push
// `notifications/tools/list_changed` across a deploy, so a long-lived Client's cached outputSchema
// validator goes stale the moment a server changes or drops an outputSchema. Sending `tools/call`
// once and refreshing `tools/list` on output-schema mismatch recovers the already-received response
// without double-executing mutating tools.

/** A server with many tools lists them a page at a time; this many pages is a server that is not going to stop. */
const PAGES_MAX = 50

export interface ToolMetadata {
  /** Output-schema validators compiled from the latest `tools/list` snapshot, keyed by tool name. */
  validators: ReadonlyMap<string, JsonSchemaValidator<unknown>>
  /** Tools that declare `execution.taskSupport === 'required'`. */
  taskRequired: ReadonlySet<string>
}

interface RawListedTool {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  execution?: { taskSupport?: string }
  _meta?: unknown
}

/** A tool as its server listed it. Its `_meta` rides along, since that is where it names its page and its callers. */
export function toolInfo(tool: {
  name: string
  description?: string
  inputSchema?: unknown
  _meta?: unknown
}): ListedTool {
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
    ...(tool._meta === undefined ? {} : { meta: tool._meta }),
  }
}

/**
 * Compiles output-schema validators and task flags across every tool in one snapshot. Each snapshot
 * uses a fresh AJV instance so a server upgrading an outputSchema under the same `$id` is never
 * validated against a stale compiled schema.
 */
export function compileToolMetadata(tools: readonly RawListedTool[]): ToolMetadata {
  const provider = new AjvJsonSchemaValidator()
  const validators = new Map<string, JsonSchemaValidator<unknown>>()
  const taskRequired = new Set<string>()
  for (const tool of tools) {
    if (tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)) {
      validators.set(tool.name, provider.getValidator(tool.outputSchema as JsonSchemaType))
    }
    if (tool.execution?.taskSupport === 'required') {
      taskRequired.add(tool.name)
    }
  }
  return { validators, taskRequired }
}

/**
 * Every tool a server lists, across however many pages it lists them in, together with compiled
 * metadata across all pages (so later pages never wipe validators from earlier pages).
 */
export async function listAllTools(client: Client): Promise<{ listed: ListedTool[]; metadata: ToolMetadata }> {
  const raw: RawListedTool[] = []
  let cursor: string | undefined
  for (let page = 0; page < PAGES_MAX; page++) {
    const pageResult = await client.listTools(cursor ? { cursor } : undefined)
    raw.push(...pageResult.tools)
    cursor = pageResult.nextCursor
    if (!cursor) break
  }
  return {
    listed: raw.map(toolInfo),
    metadata: compileToolMetadata(raw),
  }
}

/**
 * Validates one `tools/call` result against the tool's outputSchema validator, matching the MCP
 * client specification. Returns null when valid (or when no outputSchema applies / `isError` is set),
 * or the `McpError` describing the mismatch.
 */
export function validateToolOutput(
  toolName: string,
  result: CallToolResult,
  validators: ReadonlyMap<string, JsonSchemaValidator<unknown>>,
): McpError | null {
  const validator = validators.get(toolName)
  if (!validator || result.isError) return null
  if (!result.structuredContent) {
    return new McpError(
      ErrorCode.InvalidRequest,
      `Tool ${toolName} has an output schema but did not return structured content`,
    )
  }
  try {
    const checked = validator(result.structuredContent)
    if (!checked.valid) {
      return new McpError(
        ErrorCode.InvalidParams,
        `Structured content does not match the tool's output schema: ${checked.errorMessage}`,
      )
    }
  } catch (error) {
    if (error instanceof McpError) return error
    return new McpError(
      ErrorCode.InvalidParams,
      `Failed to validate structured content: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return null
}

/**
 * Calls an MCP tool once and validates its structured output against the cached `outputSchema`.
 * When validation fails — e.g. because a stateless HTTP server deployed a changed or removed
 * `outputSchema` since `connect` — refreshes `tools/list` once and re-validates the already-received
 * result against the fresh schema without re-sending `tools/call`.
 */
export async function callToolWithFreshSchema(
  client: Client,
  params: CallToolRequest['params'],
  options: RequestOptions | undefined,
  state: {
    getMetadata: () => ToolMetadata
    refresh: () => Promise<ToolMetadata>
  },
): Promise<CallToolResult> {
  if (state.getMetadata().taskRequired.has(params.name)) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Tool "${params.name}" requires task-based execution. Use client.experimental.tasks.callToolStream() instead.`,
    )
  }
  const result = await client.request({ method: 'tools/call', params }, CallToolResultSchema, options)
  const firstError = validateToolOutput(params.name, result, state.getMetadata().validators)
  if (!firstError) return result
  let fresh: ToolMetadata
  try {
    fresh = await untilAborted(state.refresh(), options?.signal)
  } catch (refreshError) {
    if (options?.signal?.aborted) throw refreshError
    // Keep the original validation error rather than surfacing a transport failure from refresh,
    // so callers never treat an already-executed tool call as a stale session to retry.
    throw firstError
  }
  const secondError = validateToolOutput(params.name, result, fresh.validators)
  if (secondError) throw secondError
  return result
}
