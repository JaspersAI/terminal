import { stableStringify } from '../data/hash.ts'
import { loopName } from '../loops/loops.ts'
import { delta, DELTA_MAX, forComparison, type Delta } from './delta.ts'

// Deterministic, zero-token observation snapshots for room- and store-watching scheduled tasks.
// Pure (no Node or DOM imports). Volatile timestamps are stripped before comparison so routine
// panel refreshes never wake a language model when nothing actually changed.

const VOLATILE_KEYS = new Set([
  'refreshedAt',
  'fetchedAt',
  'timestamp',
  'updatedAt',
  'lastActiveAt',
  'asOf',
  'generatedAt',
  'now',
])

export interface PanelSnapshotInput {
  id: string
  view: string
  summary: string | null
  text: string | null
  output: unknown
  error?: string | null
}

export interface RoomSnapshotInput {
  roomId: string
  open: boolean
  lastResult?: string
  failures?: number
  /** Latest non-task-authored exchange id for this room, so task replies never self-trigger. */
  latestExchangeId: number
  panels: readonly PanelSnapshotInput[]
}

export interface ObservationSnapshot {
  /** Canonical text per observed room id. */
  rooms: Record<string, string>
  /** Canonical text of `watchSql` result rows, when the task watches a SQL query. */
  sql?: string
}

/** Recursively removes volatile timestamp keys before canonical JSON serialization. */
export function stripVolatile(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => stripVolatile(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (VOLATILE_KEYS.has(key)) continue
    out[key] = stripVolatile(entry, depth + 1)
  }
  return out
}

/** Deterministic canonical text for one room, independent of refresh timestamps and panel ordering. */
export function canonicalRoomSnapshot(room: RoomSnapshotInput): string {
  const lines: string[] = [
    `state open=${room.open ? '1' : '0'} ex=${room.latestExchangeId} failures=${room.failures ?? 0}`,
  ]
  const last = forComparison(room.lastResult ?? '')
  if (last) lines.push(`lastResult=${last}`)
  const panels = [...room.panels].sort((a, b) => a.id.localeCompare(b.id))
  for (const panel of panels) {
    const summary = forComparison(panel.summary ?? '')
    const error = forComparison(panel.error ?? '')
    const text = forComparison(panel.text ?? '')
    const output =
      panel.output === null || panel.output === undefined ? '' : stableStringify(stripVolatile(panel.output))
    lines.push(
      `panel ${panel.id} [${panel.view}] summary=${summary} error=${error} output=${output} text=${text}`.trim(),
    )
  }
  return lines.join('\n')
}

/** Builds a sorted `ObservationSnapshot` from room inputs and optional SQL rows text. */
export function buildObservationSnapshot(
  rooms: readonly RoomSnapshotInput[],
  sqlText?: string | null,
): ObservationSnapshot {
  const sorted = [...rooms].sort((a, b) => a.roomId.localeCompare(b.roomId))
  const map: Record<string, string> = {}
  for (const room of sorted) {
    map[room.roomId] = canonicalRoomSnapshot(room)
  }
  return sqlText !== undefined && sqlText !== null ? { rooms: map, sql: sqlText } : { rooms: map }
}

/** Serializes an observation snapshot for storage in the `watched` SQLite table. */
export function serializeSnapshot(snapshot: ObservationSnapshot): string {
  const rooms: Record<string, string> = {}
  for (const key of Object.keys(snapshot.rooms).sort()) {
    rooms[key] = snapshot.rooms[key]!
  }
  return JSON.stringify(snapshot.sql !== undefined ? { v: 1, rooms, sql: snapshot.sql } : { v: 1, rooms })
}

/** Parses a stored observation snapshot, or null when missing/malformed. */
export function parseSnapshot(raw: string | null | undefined): ObservationSnapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; rooms?: unknown; sql?: unknown }
    if (parsed.v !== 1 || typeof parsed.rooms !== 'object' || parsed.rooms === null || Array.isArray(parsed.rooms)) {
      return null
    }
    const rooms: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.rooms as Record<string, unknown>)) {
      if (typeof v === 'string') rooms[k] = v
    }
    return typeof parsed.sql === 'string' ? { rooms, sql: parsed.sql } : { rooms }
  } catch {
    return null
  }
}

/**
 * Concurrency-safe baseline merge: keeps the pre-run snapshot `preRun` for every untouched room
 * (so unrelated changes that arrived during a slow run are never swallowed) while absorbing the
 * post-run state of `targetRoomId` alone (so the task's own view edits never self-trigger).
 */
export function mergePostRunSnapshot(
  preRun: ObservationSnapshot,
  postTargetRoom: RoomSnapshotInput | null,
  targetRoomId?: string,
): ObservationSnapshot {
  if (!targetRoomId || !postTargetRoom) return preRun
  if (!(targetRoomId in preRun.rooms)) return preRun
  return {
    ...preRun,
    rooms: {
      ...preRun.rooms,
      [targetRoomId]: canonicalRoomSnapshot(postTargetRoom),
    },
  }
}

/** Computes a deterministic, zero-token diff across all observed rooms and optional `watchSql`. */
export function diffSnapshots(previous: ObservationSnapshot, current: ObservationSnapshot): Delta {
  const roomIds = [...new Set([...Object.keys(previous.rooms), ...Object.keys(current.rooms)])].sort()
  const added: string[] = []
  const removed: string[] = []
  const sections: string[] = []

  for (const roomId of roomIds) {
    const before = previous.rooms[roomId] ?? ''
    const after = current.rooms[roomId] ?? ''
    const d = delta(before, after)
    if (!d.changed) continue
    const label = /^f\d+$/.test(roomId) ? loopName(roomId) : roomId
    added.push(...d.added.map((line) => `${label}: ${line}`))
    removed.push(...d.removed.map((line) => `${label}: ${line}`))
    sections.push(`[${label}]\n${d.text}`)
  }

  if (previous.sql !== undefined || current.sql !== undefined) {
    const d = delta(previous.sql ?? '', current.sql ?? '')
    if (d.changed) {
      added.push(...d.added.map((line) => `sql: ${line}`))
      removed.push(...d.removed.map((line) => `sql: ${line}`))
      sections.push(`[watchSql]\n${d.text}`)
    }
  }

  if (sections.length === 0) return { changed: false, added: [], removed: [], text: '' }
  const joined = sections.join('\n\n')
  const text = joined.length <= DELTA_MAX ? joined : `${joined.slice(0, DELTA_MAX)}\n… [cut]`
  return { changed: true, added, removed, text }
}
