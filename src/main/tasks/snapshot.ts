import { layoutOf } from '../../shared/grid/grid'
import { frameOf, loopChat, NO_LOOPS } from '../../shared/loops/loops'
import { roomSharing } from '../../shared/collab/collab'
import { stableStringify } from '../../shared/data/hash'
import { taskTargetRoomOf, type Task } from '../../shared/tasks/tasks'
import {
  buildObservationSnapshot,
  type ObservationSnapshot,
  type PanelSnapshotInput,
  type RoomSnapshotInput,
} from '../../shared/tasks/watch'
import { resolveObservedRoomIds } from '../agent/orchestrator'
import { latestNonTaskExchangeId, query } from '../data/store'
import { findRoomTab } from '../loops/loops'
import { getState } from '../state'

/** Collects a deterministic, timestamp-free snapshot of one room across tabs (zero LLM tokens). */
export async function collectRoomSnapshot(roomId: string): Promise<RoomSnapshotInput | null> {
  const state = getState()
  const tabId = findRoomTab(state, roomId)
  if (!tabId) return null
  const loops = state.loops[tabId] ?? NO_LOOPS
  const openLoop = loops.list.find((one) => one.id === roomId)
  const closedRecord = openLoop ? undefined : loops.closed?.find((one) => one.loop.id === roomId)
  const record = openLoop ?? closedRecord?.loop
  if (!record) return null

  const panels: PanelSnapshotInput[] = []
  if (openLoop) {
    const grids = state.grids[tabId] ?? {}
    const frame = frameOf(grids, roomId)
    const grid = frame ? grids[frame.window] : undefined
    if (frame && grid) {
      for (const panel of layoutOf(grid, frame.element.id).panels) {
        if (panel.content.kind === 'frame') continue
        panels.push({
          id: panel.id,
          view: panel.content.view,
          summary: panel.summary,
          text: panel.text,
          output: panel.output,
          error: panel.error ?? null,
        })
      }
    }
  } else if (closedRecord) {
    for (const panel of closedRecord.panels) {
      if (panel.content.kind === 'frame') continue
      panels.push({
        id: panel.id,
        view: panel.content.view,
        summary: panel.summary,
        text: panel.text,
        output: panel.output,
        error: panel.error ?? null,
      })
    }
  }

  const chat = loopChat(tabId, record)
  const latestExchangeId = await latestNonTaskExchangeId(chat)
  return {
    roomId,
    open: Boolean(openLoop),
    lastResult: record.lastResult,
    failures: record.failures,
    latestExchangeId,
    panels,
  }
}

/** Collects a deterministic snapshot across all rooms observed by `task` and its optional `watchSql`. */
export async function collectTaskObservation(
  task: Task,
): Promise<{ snapshot: ObservationSnapshot; roomIds: string[] }> {
  const state = getState()
  const targetRoomId = taskTargetRoomOf(task)
  let sharedTargetOnly = false
  if (targetRoomId) {
    const tabId = findRoomTab(state, targetRoomId)
    const loops = tabId ? (state.loops[tabId] ?? NO_LOOPS) : NO_LOOPS
    const record =
      loops.list.find((l) => l.id === targetRoomId) ?? loops.closed?.find((c) => c.loop.id === targetRoomId)?.loop
    const ws = tabId ? state.workspaces.find((w) => w.id === tabId) : undefined
    if (record && roomSharing(state.collab, ws, record) !== null) {
      sharedTargetOnly = true
    }
  }

  const roomIds = resolveObservedRoomIds(task, sharedTargetOnly)
  const rooms: RoomSnapshotInput[] = []
  for (const roomId of roomIds) {
    const snap = await collectRoomSnapshot(roomId)
    if (snap) rooms.push(snap)
  }

  let sqlText: string | null = null
  if (task.watchSql?.trim()) {
    const res = await query({ sql: task.watchSql.trim(), limit: 200 })
    sqlText = res.rows.map((row) => stableStringify(row)).join('\n')
  }

  return {
    snapshot: buildObservationSnapshot(rooms, sqlText),
    roomIds: rooms.map((r) => r.roomId),
  }
}
