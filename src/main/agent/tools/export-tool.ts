import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Exchange } from '../../../shared/agent/transcript.ts'
import {
  assembleExportDocument,
  EXPORT_MAX_BYTES,
  formatPanelValue,
  formatQueryResult,
  formatRoomExport,
  inferExportFormat,
  parseExportRequest,
  ROOM_EXPORT_EXCHANGES_MAX,
  type ConcreteExportFormat,
  type ExportMode,
  type ExportSection,
  type RenderedSection,
  type RoomViewExport,
} from '../../../shared/data/export.ts'
import type { QueryRequest, QueryResult } from '../../../shared/data/store.ts'
import { layoutOf, type Panel } from '../../../shared/grid/grid.ts'
import { findAnyRoom, frameOf, loopChat, loopName } from '../../../shared/loops/loops.ts'
import { panelIn, parsePath, readPath } from '../../../shared/paths.ts'
import type { AppState } from '../../../shared/state.ts'
import type { Tool, ToolContext } from './types.ts'

export interface ExportToolDeps {
  shellDir(): string
  getPublicState(): AppState
  getClosedPanels(workspaceId: string, loopId: string): readonly Panel[]
  assertOwnTile(context: ToolContext, panelId: string): void
  syncPanel(workspaceId: string, panel: Panel, signal?: AbortSignal): Promise<void>
  readExchanges(chat: string, limit: number): Promise<Exchange[]>
  runQuery(request: QueryRequest): Promise<QueryResult>
}

export interface WriteOutcome {
  fullPath: string
  bytesWritten: number
  totalBytes: number
  lines: number
}

/**
 * Writes or appends UTF-8 text strictly inside `rootDir` (`~/Jaspers/shell`), rejecting any
 * existing symbolic link along parent directories or at the destination file and enforcing
 * `EXPORT_MAX_BYTES`.
 */
export async function writeConfinedFile(
  rootDir: string,
  relativePath: string,
  content: string,
  mode: ExportMode,
  maxBytes: number = EXPORT_MAX_BYTES,
): Promise<WriteOutcome> {
  const initialBytes = Buffer.byteLength(content, 'utf8')
  if (initialBytes > maxBytes) {
    throw new Error(
      `Assembled file is ${initialBytes.toLocaleString('en-US')} bytes, exceeding the ${maxBytes.toLocaleString('en-US')}-byte export limit.`,
    )
  }

  await fsp.mkdir(rootDir, { recursive: true })
  const rootReal = await fsp.realpath(rootDir)
  const segments = relativePath.split('/')
  const parentSegments = segments.slice(0, -1)
  const fileName = segments[segments.length - 1]!

  let current = rootDir
  for (const segment of parentSegments) {
    current = path.join(current, segment)
    const stat = await lstatOrNull(current)
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new Error(`Cannot write through symbolic link "${segment}" inside ~/Jaspers/shell.`)
      }
      if (!stat.isDirectory()) {
        throw new Error(`Path component "${segment}" inside ~/Jaspers/shell is not a directory.`)
      }
    } else {
      await fsp.mkdir(current)
    }
  }

  const parentReal = await fsp.realpath(current)
  if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error('Target path escapes ~/Jaspers/shell.')
  }

  const target = path.join(current, fileName)
  const existing = await lstatOrNull(target)
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Cannot write to symbolic link "${relativePath}" inside ~/Jaspers/shell.`)
    }
    if (existing.isDirectory()) {
      throw new Error(`Target "${relativePath}" inside ~/Jaspers/shell is a directory.`)
    }
  }

  if (mode === 'append' && existing && existing.size > 0) {
    const needsLeadingNewline = content.length > 0 && !content.startsWith('\n') && !(await endsWithNewline(target))
    const payload = needsLeadingNewline ? `\n${content}` : content
    const bytesWritten = Buffer.byteLength(payload, 'utf8')
    const totalBytes = existing.size + bytesWritten
    if (totalBytes > maxBytes) {
      throw new Error(
        `Appending ${bytesWritten.toLocaleString('en-US')} bytes would make "${relativePath}" ${totalBytes.toLocaleString('en-US')} bytes, exceeding the ${maxBytes.toLocaleString('en-US')}-byte export limit.`,
      )
    }
    await fsp.appendFile(target, payload, 'utf8')
    return { fullPath: target, bytesWritten, totalBytes, lines: countLines(payload) }
  }

  await fsp.writeFile(target, content, 'utf8')
  return { fullPath: target, bytesWritten: initialBytes, totalBytes: initialBytes, lines: countLines(content) }
}

/**
 * Builds the `export_file` tool for assembling Markdown, CSV, JSON, or text files directly in
 * `~/Jaspers/shell` from assistant prose, room outputs, panel text/output, and read-only SQLite
 * queries without passing raw data through LLM output tokens.
 */
export function createExportTool(deps: ExportToolDeps): Tool {
  return {
    name: 'export_file',
    description: [
      'Writes or appends a file inside ~/Jaspers/shell directly in the app without transcribing raw outputs through your reply or chunked run_shell heredocs.',
      'Compose sections mixing your own written analysis (kind: "text") with verbatim live data pulled directly from rooms (kind: "room"), panels (kind: "panel", full unsliced panels/<id>/text, output, or state), or read-only SQLite queries over jaspers.db (kind: "query", rendered as Markdown table, CSV, or JSON).',
      'Always use export_file instead of run_shell heredocs when generating Markdown reports from room/panel outputs or exporting datasets to ~/Jaspers/shell; use run_shell afterwards only when you need Python, R, or CLI processing on the exported file.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Relative file path inside ~/Jaspers/shell, like comparison.md or reports/holders.csv. Subfolders are created automatically; stays confined inside ~/Jaspers/shell.',
        },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description: 'overwrite (default) creates or replaces the file; append adds to the end of an existing file.',
        },
        content: {
          type: 'string',
          description:
            'Optional literal text or Markdown to write directly (shorthand for a single text section, or an intro written before sections).',
        },
        sections: {
          type: 'array',
          description:
            'Ordered list of sections to assemble into the file. Each item has kind: "text" | "panel" | "room" | "query" and an optional heading.',
          items: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                enum: ['text', 'panel', 'room', 'query'],
                description:
                  'text: literal analysis/Markdown you write; panel: full unsliced panel text, output, or state; room: full views and/or conversation from a room; query: read-only SELECT from jaspers.db.',
              },
              heading: {
                type: 'string',
                description: 'Optional Markdown heading (## <heading>) placed before this section.',
              },
              content: {
                type: 'string',
                description: 'For kind: "text": the literal Markdown or text content.',
              },
              path: {
                type: 'string',
                description:
                  'For kind: "panel": a panel path like panels/e6/text, panels/e6/output, panels/e6, workspaces/<tabId>/panels/e6/text, or shorthand e6.',
              },
              room: {
                type: 'string',
                description:
                  'For kind: "room" (required): room name like room_3 or custom title. For kind: "panel" (optional): owning room name when targeting a panel on another tab.',
              },
              include: {
                type: 'string',
                enum: ['all', 'views', 'conversation', 'latest'],
                description:
                  'For kind: "room": what to include (all: views + conversation, default; views: only view texts/outputs; conversation: only exchanges; latest: views + latest exchange).',
              },
              sql: {
                type: 'string',
                description: 'For kind: "query": one read-only SELECT (or WITH … SELECT) against jaspers.db.',
              },
              limit: {
                type: 'integer',
                minimum: 1,
                description: 'For kind: "query": maximum rows to export (defaults to 2000, the store ceiling).',
              },
              format: {
                type: 'string',
                enum: ['auto', 'markdown', 'csv', 'json', 'text'],
                description:
                  'Output format for panel, room, or query sections. Defaults to the destination file extension (.csv, .json, .md).',
              },
            },
            required: ['kind'],
          },
        },
      },
      required: ['path'],
    },
    async run(input, context) {
      if (context.fromTeammate) {
        throw new Error('A teammate in a shared room cannot export files to the owner computer.')
      }
      const request = parseExportRequest(input)
      const defaultFormat = inferExportFormat(request.path)
      const rendered: RenderedSection[] = []
      const summaries: string[] = []

      for (const section of request.sections) {
        const one = await resolveSection(section, defaultFormat, context, deps)
        rendered.push({ ...(section.heading ? { heading: section.heading } : {}), body: one.body })
        summaries.push(one.summary)
      }

      const rawSingle = isRawSingleExport(request.sections, defaultFormat)
      const document = assembleExportDocument(rendered, rawSingle)
      const outcome = await writeConfinedFile(deps.shellDir(), request.path, document, request.mode)
      const verb = request.mode === 'append' ? 'Appended to' : 'Wrote'
      return `${verb} ~/Jaspers/shell/${request.path} (${outcome.bytesWritten.toLocaleString('en-US')} bytes${request.mode === 'append' ? `, ${outcome.totalBytes.toLocaleString('en-US')} bytes total` : ''}, ${outcome.lines.toLocaleString('en-US')} lines; sections: ${summaries.join(', ')}).`
    },
  }
}

function isRawSingleExport(sections: readonly ExportSection[], defaultFormat: ConcreteExportFormat): boolean {
  if (sections.length !== 1) return false
  const single = sections[0]!
  if (single.heading) return false
  if (single.kind === 'query') {
    const fmt = single.format ?? (defaultFormat === 'csv' || defaultFormat === 'json' ? defaultFormat : 'markdown')
    return fmt === 'csv' || fmt === 'json'
  }
  if (single.kind === 'panel') {
    const fmt: ConcreteExportFormat = single.format && single.format !== 'auto' ? single.format : defaultFormat
    return fmt === 'csv' || fmt === 'json'
  }
  if (single.kind === 'room') {
    return single.format === 'json'
  }
  return defaultFormat === 'csv' || defaultFormat === 'json'
}

async function resolveSection(
  section: ExportSection,
  defaultFormat: ConcreteExportFormat,
  context: ToolContext,
  deps: ExportToolDeps,
): Promise<{ body: string; summary: string }> {
  if (section.kind === 'text') {
    return { body: section.content, summary: 'text' }
  }

  if (section.kind === 'query') {
    const result = await deps.runQuery({ sql: section.sql, limit: section.limit })
    const format = section.format ?? (defaultFormat === 'csv' || defaultFormat === 'json' ? defaultFormat : 'markdown')
    const body = formatQueryResult(result, format)
    const rowsLabel = `${result.rowCount} row${result.rowCount === 1 ? '' : 's'}${result.truncated ? ', truncated' : ''}`
    return { body, summary: `query (${rowsLabel})` }
  }

  if (section.kind === 'room') {
    const state = deps.getPublicState()
    const found = findAnyRoom(state, context.workspaceId, section.room)
    if (context.loop !== undefined && found.loop.id !== context.loop) {
      throw new Error('A room agent can only export its own room.')
    }
    const views = await collectRoomViews(found.workspaceId, found.loop.id, found.open, context.signal, deps)
    const wantExchanges = section.include !== 'views'
    const said = wantExchanges
      ? await deps.readExchanges(loopChat(found.workspaceId, found.loop), ROOM_EXPORT_EXCHANGES_MAX)
      : []
    const body = formatRoomExport(
      {
        name: loopName(found.loop.id),
        title: found.loop.title,
        desc: found.loop.desc,
        open: found.open,
        views,
        exchanges: said,
      },
      { include: section.include, format: section.format },
    )
    const viewLabel = `${views.length} view${views.length === 1 ? '' : 's'}`
    const exchangeLabel = wantExchanges ? `, ${said.length} exchange${said.length === 1 ? '' : 's'}` : ''
    return { body, summary: `${loopName(found.loop.id)} (${viewLabel}${exchangeLabel})` }
  }

  // kind === 'panel'
  const parsed = parsePath(section.path)
  if (parsed.kind !== 'panel' && parsed.kind !== 'panelEntry') {
    throw new Error(`Unsupported panel path "${section.path}".`)
  }
  const initialState = deps.getPublicState()
  let targetWorkspace = parsed.workspaceId ?? context.workspaceId
  let closedRoomId: string | null = null
  if (!parsed.workspaceId && section.room) {
    const found = findAnyRoom(initialState, context.workspaceId, section.room)
    if (context.loop !== undefined && found.loop.id !== context.loop) {
      throw new Error('A room agent can only export panels from its own room.')
    }
    targetWorkspace = found.workspaceId
    if (!found.open) closedRoomId = found.loop.id
  }
  if (context.loop !== undefined) {
    if (targetWorkspace !== context.workspaceId) {
      throw new Error("export_file reaches only this room's own tiles.")
    }
    deps.assertOwnTile(context, parsed.panelId)
  }

  const format: ConcreteExportFormat = section.format && section.format !== 'auto' ? section.format : defaultFormat

  if (closedRoomId) {
    const closedPanels = deps.getClosedPanels(targetWorkspace, closedRoomId)
    const panel = closedPanels.find((p) => p.id === parsed.panelId || p.elementId === parsed.panelId)
    if (!panel) {
      throw new Error(`No panel ${parsed.panelId} in closed room ${section.room}.`)
    }
    const raw = extractPanelField(panel, parsed, format)
    return { body: formatPanelValue(raw, format), summary: section.path }
  }

  const grids = initialState.grids[targetWorkspace]
  if (grids) {
    try {
      const { panel } = panelIn(grids, parsed.panelId)
      await deps.syncPanel(targetWorkspace, panel, context.signal)
    } catch {
      // Unknown panel: read below will throw the standard error.
    }
  }

  const freshState = deps.getPublicState()
  const freshGrids = freshState.grids[targetWorkspace]
  if (!freshGrids) throw new Error('Unknown workspace.')
  const { panel } = panelIn(freshGrids, parsed.panelId)

  const raw =
    parsed.kind === 'panelEntry'
      ? extractPanelEntryValue(panel, format)
      : readPath(freshState, targetWorkspace, parsed.workspaceId ? parsed : { ...parsed, workspaceId: targetWorkspace })

  return { body: formatPanelValue(raw, format), summary: section.path }
}

function extractPanelEntryValue(panel: Panel, format: ConcreteExportFormat): unknown {
  if (format === 'json') {
    if (panel.output !== null && panel.output !== undefined && !panel.text) return panel.output
    return {
      ...(panel.summary !== null ? { summary: panel.summary } : {}),
      ...(panel.output !== null && panel.output !== undefined ? { output: panel.output } : {}),
      ...(panel.text !== null ? { text: panel.text } : {}),
    }
  }
  if (typeof panel.text === 'string' && panel.text.trim()) return panel.text
  if (panel.output !== null && panel.output !== undefined) return panel.output
  return panel.text
}

function extractPanelField(
  panel: Panel,
  parsed: Extract<ReturnType<typeof parsePath>, { kind: 'panel' | 'panelEntry' }>,
  format: ConcreteExportFormat,
): unknown {
  if (parsed.kind === 'panelEntry') return extractPanelEntryValue(panel, format)
  if (parsed.field === 'text') return panel.text
  if (parsed.field === 'summary') return panel.summary
  if (parsed.field === 'refreshedAt') return panel.refreshedAt
  if (parsed.field === 'error') return panel.error ?? null
  let current: unknown = panel[parsed.field]
  for (const key of parsed.rest) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

async function collectRoomViews(
  workspaceId: string,
  loopId: string,
  open: boolean,
  signal: AbortSignal | undefined,
  deps: ExportToolDeps,
): Promise<RoomViewExport[]> {
  if (!open) {
    return deps
      .getClosedPanels(workspaceId, loopId)
      .filter((panel): panel is Panel & { content: { kind: 'view'; view: string } } => panel.content.kind === 'view')
      .map(toRoomViewExport)
  }
  const initialState = deps.getPublicState()
  const initialGrids = initialState.grids[workspaceId] ?? {}
  const initialFrame = frameOf(initialGrids, loopId)
  if (initialFrame) {
    const grid = initialGrids[initialFrame.window]
    if (grid) {
      for (const panel of layoutOf(grid, initialFrame.element.id).panels) {
        await deps.syncPanel(workspaceId, panel, signal)
      }
    }
  }
  const freshState = deps.getPublicState()
  const grids = freshState.grids[workspaceId] ?? {}
  const frame = frameOf(grids, loopId)
  if (!frame) return []
  const grid = grids[frame.window]
  if (!grid) return []
  return layoutOf(grid, frame.element.id)
    .panels.filter(
      (panel): panel is Panel & { content: { kind: 'view'; view: string } } => panel.content.kind === 'view',
    )
    .map(toRoomViewExport)
}

function toRoomViewExport(panel: Panel & { content: { kind: 'view'; view: string } }): RoomViewExport {
  return {
    elementId: panel.elementId,
    view: panel.content.view,
    summary: panel.summary,
    text: panel.text,
    output: panel.output,
    ...(panel.error ? { error: panel.error } : {}),
  }
}

async function lstatOrNull(filePath: string) {
  try {
    return await fsp.lstat(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
}

async function endsWithNewline(filePath: string): Promise<boolean> {
  const handle = await fsp.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    if (stat.size === 0) return true
    const buf = Buffer.alloc(1)
    await handle.read(buf, 0, 1, stat.size - 1)
    return buf[0] === 0x0a
  } finally {
    await handle.close()
  }
}

function countLines(text: string): number {
  if (!text) return 0
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!trimmed) return 1
  return trimmed.split('\n').length
}
