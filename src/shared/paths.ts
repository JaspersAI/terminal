// One grammar for reading the tree by name, used by the orchestrator's get and set and by the
// views' bridge, so what the model types and what a view subscribes to mean the same thing.
// Paths are resolved against the workspace they came from, which `workspace` names; a
// workspaces/<id>/ prefix reaches another one. Keep this file free of Node and DOM imports.

// The extension is explicit because Node's test runner resolves this import at run time.
import type { Grid, Panel } from './grid/grid.ts'
import { loopName } from './loops/loops.ts'
import { skillListing } from './skills/skills.ts'
import type { AppState, ConnectionInfo } from './state'

export type StorePath =
  | { kind: 'workspace'; workspaceId?: string }
  | { kind: 'panels'; workspaceId?: string }
  /** One panel's entry in the listing, by its id or its element's. */
  | { kind: 'panelEntry'; workspaceId?: string; panelId: string }
  | { kind: 'tasks'; workspaceId?: string }
  | { kind: 'views' }
  | { kind: 'sources' }
  | { kind: 'connections' }
  /** One connection's entry in the listing, by its <plugin>/<name> id or its plugin's id when the plugin has one. */
  | { kind: 'connection'; connectionId: string }
  | { kind: 'plugins' }
  | { kind: 'skills' }
  | {
      kind: 'panel'
      workspaceId?: string
      panelId: string
      field: 'state' | 'output' | 'summary' | 'text' | 'refreshedAt' | 'error'
      rest: string[]
    }

/** The slices that are the same everywhere, so a workspace prefix on one means nothing. */
const REGISTRIES = ['views', 'sources', 'connections', 'plugins', 'skills'] as const
type Registry = (typeof REGISTRIES)[number]

/** One connection in `connections` and `connections/<id>`: its state and tool names, without the tool schemas. */
export interface ConnectionSummary {
  id: string
  plugin: string
  transport: ConnectionInfo['transport']
  status: ConnectionInfo['status']
  error: string | null
  tools: string[]
  internal: boolean
  missing: string[]
  instructions: string | null
  updateRequired?: boolean
}

/** One panel in the `panels` listing: enough to pick one, not its contents. */
export interface PanelSummary {
  id: string
  elementId: string
  /** The window its element is in: 1 is the main window. */
  window: number
  view: string | null
  /** The piece of work it is a tile of, by name, like loop_3; null for the docked chat. */
  loop: string | null
  summary: string | null
  /** Characters in the text the view published, so a reader knows there is some to read; null when there is none. */
  textLength: number | null
  /** What the view threw in its frame, when it failed to render or run. */
  error?: string
}

const SHAPES =
  'workspace, panels, tasks, views, sources, connections, connections/<id>, plugins, skills, panels/<id>, panels/<id>/state, panels/<id>/output with a key path after either, panels/<id>/summary, panels/<id>/text, panels/<id>/refreshedAt, panels/<id>/error, and any of those under workspaces/<workspace id>/'

/** Parse a store path, preserving any workspace prefix; throw if its shape is unsupported. */
export function parsePath(raw: string): StorePath {
  const segments = raw.split('/')
  if (segments.some((s) => s === '')) reject(raw)
  const prefixed = segments[0] === 'workspaces' || segments[0] === 'tabs'
  if (prefixed && segments.length < 3) reject(raw)
  const workspaceId = prefixed ? segments[1]! : undefined
  const [head, panelId, field, ...rest] = prefixed ? segments.slice(2) : segments
  const at = workspaceId ? { workspaceId } : {}
  if (head === 'connections') {
    if (workspaceId || rest.length > 0) reject(raw)
    if (panelId === undefined) return { kind: 'connections' }
    return { kind: 'connection', connectionId: field === undefined ? panelId : `${panelId}/${field}` }
  }
  const registry = REGISTRIES.find((r) => r === head)
  if (registry) {
    // What is installed is the same everywhere, so a workspace prefix on it means nothing.
    if (panelId !== undefined || workspaceId) reject(raw)
    return { kind: registry }
  }
  if ((head === 'workspace' || head === 'tab') && panelId === undefined) return { kind: 'workspace', ...at }
  if (head === 'tasks' && panelId === undefined) return { kind: 'tasks', ...at }
  if (head !== 'panels') reject(raw)
  if (panelId === undefined) return { kind: 'panels', ...at }
  if (field === undefined) return { kind: 'panelEntry', ...at, panelId }
  if ((field === 'summary' || field === 'text' || field === 'refreshedAt' || field === 'error') && rest.length === 0)
    return { kind: 'panel', ...at, panelId, field, rest: [] }
  if (field === 'state' || field === 'output') return { kind: 'panel', ...at, panelId, field, rest }
  reject(raw)
}

/** What a path names in the tree. A key that is not there reads as undefined; an unknown panel throws. */
export function readPath(state: AppState, workspaceId: string, path: StorePath): unknown {
  // Every skill, whether it is on, and who may load it: the list, not the registry's record.
  if (path.kind === 'skills') return skillListing(state)
  if (path.kind === 'connections') {
    return Object.fromEntries(Object.entries(state.connections).map(([id, c]) => [id, connectionSummary(c)]))
  }
  if (path.kind === 'connection') return connectionSummary(connectionIn(state.connections, path.connectionId))
  if (isRegistry(path)) return state[path.kind]
  if (path.kind === 'workspace') {
    const workspace = state.workspaces.find((w) => w.id === (path.workspaceId ?? workspaceId))
    if (!workspace) throw new Error('Unknown workspace.')
    return { id: workspace.id, name: workspace.name }
  }
  if (path.kind === 'tasks') {
    const id = path.workspaceId ?? workspaceId
    if (!state.workspaces.some((w) => w.id === id)) throw new Error('Unknown workspace.')
    return state.tasks.filter((t) => t.workspaceId === id)
  }
  const grids = gridsOf(state, path.workspaceId ?? workspaceId)
  if (path.kind === 'panels') {
    return byWindow(grids).flatMap(([window, grid]) => grid.panels.map((p) => panelSummary(window, grid, p)))
  }
  const { window, grid, panel } = panelIn(grids, path.panelId)
  if (path.kind === 'panelEntry') return panelSummary(window, grid, panel)
  if (path.field === 'summary') return panel.summary
  if (path.field === 'text') return panel.text
  if (path.field === 'refreshedAt') return panel.refreshedAt
  if (path.field === 'error') return panel.error ?? null
  return walk(panel[path.field], path.rest)
}

/** The recorded runtime error of the panel a path points at, or null when it has none. */
export function panelErrorAt(state: AppState, workspaceId: string, path: StorePath): string | null {
  if (path.kind !== 'panel') return null
  const grids = gridsOf(state, path.workspaceId ?? workspaceId)
  return panelIn(grids, path.panelId).panel.error ?? null
}

/** Optional URL and title metadata of a panel (such as core/browser) to include ahead of its text part. */
export function panelTextMeta(panel: Panel): { url?: string; title?: string } {
  const out =
    typeof panel.output === 'object' && panel.output !== null ? (panel.output as Record<string, unknown>) : null
  const state =
    typeof panel.state === 'object' && panel.state !== null ? (panel.state as Record<string, unknown>) : null
  const outUrl = typeof out?.url === 'string' && out.url.trim() ? out.url.trim() : undefined
  const stateUrl = typeof state?.url === 'string' && state.url.trim() ? state.url.trim() : undefined
  const url = outUrl ?? stateUrl
  const title = typeof out?.title === 'string' && out.title.trim() ? out.title.trim() : undefined
  return {
    ...(url ? { url } : {}),
    ...(title ? { title } : {}),
  }
}

/** The URL and title metadata of the panel a path points at, when present on its output or state. */
export function panelTextMetaAt(
  state: AppState,
  workspaceId: string,
  path: StorePath,
): { url?: string; title?: string } {
  if (path.kind !== 'panel') return {}
  const grids = gridsOf(state, path.workspaceId ?? workspaceId)
  return panelTextMeta(panelIn(grids, path.panelId).panel)
}

/** Formats a path's value (or state) as JSON for `get` and `set`, cutting long values and including any panel error. */
export function showPathValue(
  path: string,
  key: 'value' | 'state',
  value: unknown,
  max: number,
  error: string | null = null,
): string {
  const json = value === undefined ? 'null' : JSON.stringify(value)
  const cut = json.length <= max ? json : `${json.slice(0, max)}…(cut)`
  const failed = error ? { error } : {}
  return cut === json
    ? JSON.stringify({ path, [key]: value ?? null, ...failed })
    : JSON.stringify({ path, [key]: cut, truncated: true, ...failed })
}

/** One part of a long text, like a view's, with where it sits in the whole and where the next part starts while there is more. */
export function textPart(
  text: string,
  offset: number,
  size: number,
): { from: number; to: number; length: number; next?: number; text: string } {
  const from = Math.min(Math.max(0, offset), text.length)
  const to = Math.min(from + size, text.length)
  return { from, to, length: text.length, ...(to < text.length ? { next: to } : {}), text: text.slice(from, to) }
}

/** The path as it was written, so an error or a subscription key reads back the way it came in. */
export function formatPath(path: StorePath): string {
  if (isRegistry(path)) return path.kind
  if (path.kind === 'connection') return `connections/${path.connectionId}`
  const prefix = path.workspaceId ? `workspaces/${path.workspaceId}/` : ''
  if (path.kind === 'workspace') return `${prefix}workspace`
  if (path.kind === 'panels') return `${prefix}panels`
  if (path.kind === 'tasks') return `${prefix}tasks`
  if (path.kind === 'panelEntry') return `${prefix}panels/${path.panelId}`
  return `${prefix}panels/${path.panelId}/${path.field}${path.rest.map((k) => `/${k}`).join('')}`
}

function isRegistry(path: StorePath): path is { kind: Registry } {
  return REGISTRIES.some((r) => r === path.kind)
}

/** A connection by its <plugin>/<name> id, or by its plugin's id when that plugin declares one connection. */
function connectionIn(connections: Record<string, ConnectionInfo>, id: string): ConnectionInfo {
  const direct = connections[id]
  if (direct) return direct
  if (!id.includes('/')) {
    const byPlugin = Object.values(connections).filter((c) => c.plugin === id || c.id.startsWith(`${id}/`))
    if (byPlugin.length === 1) return byPlugin[0]!
  }
  const ids = Object.keys(connections).join(', ')
  throw new Error(`No connection ${id}. ${ids ? `Connections are ${ids}.` : 'No connections are installed.'}`)
}

/** Build the same summary for the connections listing and a single connection entry, without tool schemas. */
function connectionSummary(c: ConnectionInfo): ConnectionSummary {
  return {
    id: c.id,
    plugin: c.plugin,
    transport: c.transport,
    status: c.status,
    error: c.error,
    tools: c.internal ? [] : c.tools.map((t) => t.name),
    internal: c.internal,
    missing: c.missing,
    instructions: c.internal ? null : c.instructions,
    ...(c.updateRequired ? { updateRequired: true } : {}),
  }
}

/**
 * A panel by its own id or its element's, across a workspace's windows, and which window holds it.
 * Ids are unique across the windows, so the first grid holding one is the only one.
 */
export function panelIn(grids: Record<number, Grid>, id: string): { window: number; grid: Grid; panel: Panel } {
  for (const [window, grid] of byWindow(grids)) {
    const panel = grid.panels.find((p) => p.id === id || p.elementId === id)
    if (panel) return { window, grid, panel }
  }
  const ids = byWindow(grids)
    .flatMap(([, g]) => g.panels)
    .map((p) => `${p.id} (${p.elementId})`)
    .join(', ')
  throw new Error(`No panel ${id}. ${ids ? `The workspace has ${ids}.` : 'The workspace has no panels.'}`)
}

/** Build the same summary for a panel listing and a single panel entry, including its window and loop. */
function panelSummary(window: number, grid: Grid, p: Panel): PanelSummary {
  const loop = grid.elements.find((e) => e.id === p.elementId)?.loop
  return {
    id: p.id,
    elementId: p.elementId,
    window,
    view: p.content.kind === 'view' ? p.content.view : null,
    loop: loop === undefined ? null : loopName(loop),
    summary: p.summary,
    textLength: p.text === null ? null : p.text.length,
    ...(p.error ? { error: p.error } : {}),
  }
}

/** A workspace's grids in window order. */
function byWindow(grids: Record<number, Grid>): [number, Grid][] {
  return Object.entries(grids)
    .map(([k, g]): [number, Grid] => [Number(k), g])
    .sort((a, b) => a[0] - b[0])
}

function gridsOf(state: AppState, workspaceId: string): Record<number, Grid> {
  const grids = state.grids[workspaceId]
  if (!grids) throw new Error('Unknown workspace.')
  return grids
}

function walk(value: unknown, keys: string[]): unknown {
  let current = value
  for (const key of keys) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

function reject(raw: string): never {
  throw new Error(`Cannot read "${raw}". Paths are ${SHAPES}.`)
}
