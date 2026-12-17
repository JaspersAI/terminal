// Pure rules and formatters for assembling local files inside ~/Jaspers/shell (`export_file`):
// path confinement, request parsing, and lossless Markdown / CSV / JSON rendering of rooms,
// panels, and SQLite query results without passing raw rows through language-model output tokens.
// Keep this file free of Node and DOM imports.

import type { Exchange } from '../agent/transcript.ts'
import { formatPath, parsePath } from '../paths.ts'
import { formatAsOf } from '../tasks/tasks.ts'
import { checkQuery, QUERY_LIMIT_MAX, type QueryResult } from './store.ts'

/** Hard cap on the assembled UTF-8 file size written or appended inside ~/Jaspers/shell (10 MB). */
export const EXPORT_MAX_BYTES = 10 * 1024 * 1024
/** Maximum number of composable sections in one `export_file` call. */
export const EXPORT_SECTIONS_MAX = 50
/** Maximum normalized relative path length inside ~/Jaspers/shell. */
export const EXPORT_PATH_MAX = 512
/** Maximum exchanges exported from a single room conversation. */
export const ROOM_EXPORT_EXCHANGES_MAX = 50

export type ExportMode = 'overwrite' | 'append'
export type ExportFormat = 'auto' | 'markdown' | 'csv' | 'json' | 'text'
export type ConcreteExportFormat = Exclude<ExportFormat, 'auto'>
export type RoomExportInclude = 'all' | 'views' | 'conversation' | 'latest'

export type ExportSection =
  | { kind: 'text'; heading?: string; content: string }
  | { kind: 'panel'; heading?: string; path: string; room?: string; format?: ExportFormat }
  | { kind: 'room'; heading?: string; room: string; include: RoomExportInclude; format: 'markdown' | 'json' }
  | { kind: 'query'; heading?: string; sql: string; limit: number; format?: 'markdown' | 'csv' | 'json' }

export interface ExportRequest {
  /** Normalized POSIX-style relative path strictly inside ~/Jaspers/shell. */
  path: string
  mode: ExportMode
  sections: ExportSection[]
}

export interface RoomViewExport {
  elementId: string
  view: string
  summary: string | null
  text: string | null
  output: unknown
  error?: string | null
}

export interface RoomExportData {
  name: string
  title?: string
  desc: string
  open: boolean
  views: RoomViewExport[]
  exchanges: Exchange[]
}

export interface RenderedSection {
  heading?: string
  body: string
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const DRIVE_PREFIX = /^[A-Za-z]:/
const SHORTHAND_PANEL_ID = /^[ep][1-9]\d*$/
const SHELL_HOME_PREFIX = /^~\/Jaspers\/shell\/+/i
const LEADING_DOT_SLASH = /^(?:\.\/)+/

/**
 * Validates and normalizes a target path strictly relative to `~/Jaspers/shell`.
 * Strips a redundant leading `~/Jaspers/shell/` or `./` prefix, then rejects absolute paths,
 * Windows drive letters, `~` home prefixes, control characters, and any `.` or `..` segments.
 */
export function normalizeExportPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('path must be a relative file path inside ~/Jaspers/shell, like reports/comparison.md.')
  }
  let candidate = raw.trim().replace(/\\/g, '/')
  candidate = candidate.replace(SHELL_HOME_PREFIX, '').replace(LEADING_DOT_SLASH, '')
  if (!candidate) {
    throw new Error('path must name a file inside ~/Jaspers/shell, like comparison.md.')
  }
  if (candidate.length > EXPORT_PATH_MAX) {
    throw new Error(`path is too long (at most ${EXPORT_PATH_MAX} characters).`)
  }
  if (CONTROL_CHARS.test(candidate)) {
    throw new Error('path cannot contain control characters.')
  }
  if (candidate.startsWith('/') || candidate.startsWith('~') || DRIVE_PREFIX.test(candidate)) {
    throw new Error('path must stay inside ~/Jaspers/shell (use a relative path like reports/comparison.md).')
  }
  const segments = candidate.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('path must stay inside ~/Jaspers/shell without empty, ".", or ".." segments.')
    }
    if (segment.length > 255) {
      throw new Error('Each path segment must be at most 255 characters.')
    }
  }
  return segments.join('/')
}

/** Infers the natural output format from the destination file's extension. */
export function inferExportFormat(relativePath: string): ConcreteExportFormat {
  const lower = relativePath.toLowerCase()
  if (lower.endsWith('.csv')) return 'csv'
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'markdown'
  return 'text'
}

/** Normalizes a panel export target (`panels/e6/text`, `panels/e6/output`, `panels/e6`, or shorthand `e6`). */
export function normalizePanelExportPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('panel section requires path (like panels/e6/text, panels/e6/output, or e6).')
  }
  const trimmed = raw.trim()
  const candidate = SHORTHAND_PANEL_ID.test(trimmed) ? `panels/${trimmed}` : trimmed
  const parsed = parsePath(candidate)
  if (parsed.kind !== 'panel' && parsed.kind !== 'panelEntry') {
    throw new Error(`panel section path must target a panel, not "${trimmed}".`)
  }
  return formatPath(parsed)
}

/** Parses and validates an `export_file` tool input into a typed `ExportRequest`. */
export function parseExportRequest(input: Record<string, unknown>): ExportRequest {
  const path = normalizeExportPath(input.path)
  const mode = parseMode(input.mode)
  const sections: ExportSection[] = []

  if (input.content !== undefined) {
    if (typeof input.content !== 'string') {
      throw new Error('content must be a string when provided.')
    }
    sections.push({ kind: 'text', content: input.content })
  }

  if (input.sections !== undefined) {
    if (!Array.isArray(input.sections)) {
      throw new Error('sections must be an array of section objects.')
    }
    if (input.sections.length + sections.length > EXPORT_SECTIONS_MAX) {
      throw new Error(`At most ${EXPORT_SECTIONS_MAX} sections can be assembled in one export_file call.`)
    }
    for (let i = 0; i < input.sections.length; i++) {
      sections.push(parseSection(input.sections[i], i))
    }
  }

  if (sections.length === 0) {
    throw new Error('Pass content or at least one section in sections.')
  }

  return { path, mode, sections }
}

function parseMode(raw: unknown): ExportMode {
  if (raw === undefined || raw === null || raw === '') return 'overwrite'
  if (raw === 'overwrite' || raw === 'append') return raw
  throw new Error('mode must be "overwrite" or "append".')
}

function parseHeading(raw: unknown, index: number): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error(`sections[${index}].heading must be a string.`)
  const trimmed = raw.trim()
  return trimmed || undefined
}

function parseFormat(raw: unknown, index: number): ExportFormat | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'auto' || raw === 'markdown' || raw === 'csv' || raw === 'json' || raw === 'text') return raw
  throw new Error(`sections[${index}].format must be one of auto, markdown, csv, json, or text.`)
}

function parseQueryFormat(raw: unknown, index: number): 'markdown' | 'csv' | 'json' | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw === 'markdown' || raw === 'csv' || raw === 'json') return raw
  throw new Error(`sections[${index}].format for query must be markdown, csv, or json.`)
}

function parseRoomInclude(raw: unknown, index: number): RoomExportInclude {
  if (raw === undefined || raw === null || raw === '') return 'all'
  if (raw === 'all' || raw === 'views' || raw === 'conversation' || raw === 'latest') return raw
  throw new Error(`sections[${index}].include must be one of all, views, conversation, or latest.`)
}

function parseRoomFormat(raw: unknown, index: number): 'markdown' | 'json' {
  if (raw === undefined || raw === null || raw === '') return 'markdown'
  if (raw === 'markdown' || raw === 'json') return raw
  throw new Error(`sections[${index}].format for room must be markdown or json.`)
}

function parseLimit(raw: unknown, index: number): number {
  if (raw === undefined || raw === null) return QUERY_LIMIT_MAX
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  if (typeof num !== 'number' || !Number.isFinite(num) || num < 1) {
    throw new Error(`sections[${index}].limit must be a positive integer.`)
  }
  return Math.min(Math.trunc(num), QUERY_LIMIT_MAX)
}

function parseSection(raw: unknown, index: number): ExportSection {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`sections[${index}] must be an object.`)
  }
  const entry = raw as Record<string, unknown>
  const kind = typeof entry.kind === 'string' ? entry.kind.trim().toLowerCase() : ''
  const heading = parseHeading(entry.heading, index)

  if (kind === 'text' || kind === 'markdown') {
    if (typeof entry.content !== 'string') {
      throw new Error(`sections[${index}] (${kind}) requires a string content field.`)
    }
    return { kind: 'text', ...(heading ? { heading } : {}), content: entry.content }
  }

  if (kind === 'panel') {
    const path = normalizePanelExportPath(entry.path ?? entry.panel)
    const room =
      typeof entry.room === 'string' && entry.room.trim()
        ? entry.room.trim()
        : typeof entry.loop === 'string' && entry.loop.trim()
          ? entry.loop.trim()
          : undefined
    const format = parseFormat(entry.format, index)
    return {
      kind: 'panel',
      ...(heading ? { heading } : {}),
      path,
      ...(room ? { room } : {}),
      ...(format ? { format } : {}),
    }
  }

  if (kind === 'room') {
    const roomRaw = entry.room ?? entry.loop
    if (typeof roomRaw !== 'string' || !roomRaw.trim()) {
      throw new Error(`sections[${index}] (room) requires a room name like room_3.`)
    }
    return {
      kind: 'room',
      ...(heading ? { heading } : {}),
      room: roomRaw.trim(),
      include: parseRoomInclude(entry.include, index),
      format: parseRoomFormat(entry.format, index),
    }
  }

  if (kind === 'query') {
    if (typeof entry.sql !== 'string' || !entry.sql.trim()) {
      throw new Error(`sections[${index}] (query) requires a SELECT sql string.`)
    }
    const refusal = checkQuery(entry.sql)
    if (refusal) throw new Error(`sections[${index}].sql: ${refusal}`)
    const format = parseQueryFormat(entry.format, index)
    return {
      kind: 'query',
      ...(heading ? { heading } : {}),
      sql: entry.sql.trim(),
      limit: parseLimit(entry.limit, index),
      ...(format ? { format } : {}),
    }
  }

  throw new Error(`sections[${index}].kind must be one of text, panel, room, or query.`)
}

/** Formats tabular columns and rows as a GitHub-Flavored Markdown table. */
export function formatMarkdownTable(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  if (columns.length === 0) return '_(no columns)_'
  const header = `| ${columns.map(escapeMarkdownCell).join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  if (rows.length === 0) return `${header}\n${divider}`
  const body = rows.map((row) => `| ${columns.map((_, col) => escapeMarkdownCell(cellText(row[col]))).join(' | ')} |`)
  return [header, divider, ...body].join('\n')
}

/** Formats tabular columns and rows as RFC 4180 CSV. */
export function formatCsv(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  if (columns.length === 0) return ''
  const lines = [columns.map(escapeCsvCell).join(',')]
  for (const row of rows) {
    lines.push(columns.map((_, col) => escapeCsvCell(cellText(row[col]))).join(','))
  }
  return lines.join('\n')
}

/** Formats a SQLite `QueryResult` as Markdown table, CSV, or JSON array of row objects. */
export function formatQueryResult(result: QueryResult, format: 'markdown' | 'csv' | 'json'): string {
  if (format === 'csv') {
    return formatCsv(result.columns, result.rows)
  }
  if (format === 'json') {
    const objects = result.rows.map((row) =>
      Object.fromEntries(result.columns.map((col, idx) => [col, row[idx] ?? null])),
    )
    return JSON.stringify(objects, null, 2)
  }
  const table = formatMarkdownTable(result.columns, result.rows)
  if (!result.truncated) return table
  return `${table}\n\n_Showing first ${result.rowCount.toLocaleString('en-US')} rows (truncated at query limit)._`
}

/**
 * Formats a panel's `text`, `output`, or `state` value for file export without truncating rows.
 * Strings are written verbatim (or JSON-encoded when `format === 'json'`); arrays of plain objects
 * render as Markdown tables or CSV automatically; structured objects render as JSON.
 */
export function formatPanelValue(value: unknown, format: ConcreteExportFormat): string {
  if (value === null || value === undefined) {
    return format === 'json' ? 'null' : '_(empty)_'
  }
  if (typeof value === 'string') {
    if (format === 'json') return JSON.stringify(value, null, 2)
    return value.trimEnd()
  }
  const tabular = extractTabular(value, format === 'csv')
  if (tabular) {
    if (format === 'csv') return formatCsv(tabular.columns, tabular.rows)
    if (format === 'json') return JSON.stringify(value, null, 2)
    return formatMarkdownTable(tabular.columns, tabular.rows)
  }
  if (format === 'json') return JSON.stringify(value, null, 2)
  if (format === 'markdown') return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``
  if (typeof value === 'object') return JSON.stringify(value, null, 2)
  return String(value)
}

/** Formats an exported room (views and/or full unsliced conversation exchanges) as Markdown or JSON. */
export function formatRoomExport(
  room: RoomExportData,
  options: { include: RoomExportInclude; format: 'markdown' | 'json' },
): string {
  const { include, format } = options
  const wantViews = include === 'all' || include === 'views' || include === 'latest'
  const wantExchanges = include === 'all' || include === 'conversation' || include === 'latest'
  const keptExchanges = !wantExchanges ? [] : include === 'latest' ? room.exchanges.slice(-1) : room.exchanges

  if (format === 'json') {
    return JSON.stringify(
      {
        room: room.name,
        ...(room.title ? { title: room.title } : {}),
        desc: room.desc,
        open: room.open,
        ...(wantViews ? { views: room.views } : {}),
        ...(wantExchanges ? { exchanges: keptExchanges } : {}),
      },
      null,
      2,
    )
  }

  const blocks: string[] = []
  if (wantViews && room.views.length > 0) {
    for (const view of room.views) {
      const label = view.summary
        ? `${view.view} (${view.elementId}) — ${view.summary}`
        : `${view.view} (${view.elementId})`
      let body: string
      if (typeof view.text === 'string' && view.text.trim()) {
        body = view.text.trimEnd()
      } else if (view.output !== null && view.output !== undefined) {
        body = formatPanelValue(view.output, 'markdown')
      } else if (view.error) {
        body = `Error: ${view.error}`
      } else {
        body = '_(no output)_'
      }
      blocks.push(`### ${label}\n\n${body}`)
    }
  }

  if (wantExchanges && keptExchanges.length > 0) {
    if (include === 'latest') {
      const latest = keptExchanges[0]!
      const stamp = typeof latest.at === 'number' && latest.at > 0 ? ` (${formatAsOf(latest.at)})` : ''
      const body = latest.error ? `Error: ${latest.error}` : latest.answer.trimEnd() || '_(empty reply)_'
      blocks.push(`### Latest Response${stamp}\n\n${body}`)
    } else {
      const items = keptExchanges.map((ex, idx) => {
        const stamp = typeof ex.at === 'number' && ex.at > 0 ? ` — ${formatAsOf(ex.at)}` : ''
        const reply = ex.error ? `**Error:** ${ex.error}` : ex.answer.trimEnd() || '_(empty reply)_'
        return `#### Exchange ${idx + 1}${stamp}\n\n**Prompt:** ${ex.question}\n\n${reply}`
      })
      blocks.push(`### Conversation\n\n${items.join('\n\n')}`)
    }
  }

  if (blocks.length === 0) {
    return `_(${room.name} has no recorded ${include === 'views' ? 'view output' : include === 'conversation' ? 'conversation' : 'output'} yet)_`
  }
  return blocks.join('\n\n')
}

/**
 * Joins rendered sections into the final file text.
 * When `rawSingle` is true (a single unheaded CSV/JSON section), emits the payload verbatim with a
 * trailing newline so the file remains strict CSV or JSON without Markdown headings.
 */
export function assembleExportDocument(parts: readonly RenderedSection[], rawSingle: boolean): string {
  if (rawSingle && parts.length === 1) {
    const body = parts[0]!.body
    if (!body) return ''
    return body.endsWith('\n') ? body : `${body}\n`
  }
  const rendered = parts
    .map(({ heading, body }) => {
      const clean = body.trimEnd()
      if (heading && clean) return `## ${heading}\n\n${clean}`
      if (heading) return `## ${heading}`
      return clean
    })
    .filter((block) => block.length > 0)
  if (rendered.length === 0) return ''
  return `${rendered.join('\n\n')}\n`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toTabular(records: readonly Record<string, unknown>[]): { columns: string[]; rows: unknown[][] } | null {
  if (records.length === 0) return null
  const columns: string[] = []
  const seen = new Set<string>()
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key)
        columns.push(key)
      }
    }
  }
  if (columns.length === 0) return null
  const rows = records.map((record) => columns.map((col) => record[col] ?? null))
  return { columns, rows }
}

function extractTabular(value: unknown, unwrapSingleArray: boolean): { columns: string[]; rows: unknown[][] } | null {
  if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject)) {
    return toTabular(value)
  }
  if (unwrapSingleArray && isPlainObject(value)) {
    const arrays = Object.values(value).filter(
      (entry): entry is Record<string, unknown>[] =>
        Array.isArray(entry) && entry.length > 0 && entry.every(isPlainObject),
    )
    if (arrays.length === 1) return toTabular(arrays[0]!)
  }
  return null
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

function escapeCsvCell(text: string): string {
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}
