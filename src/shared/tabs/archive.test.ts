import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkQuery } from '../data/store.ts'
import { CHAT_VIEW, EMPTY_GRID, type Grid } from '../grid/grid.ts'
import { globalSeq } from '../loops/closed.ts'
import { gone, type Loops } from '../loops/loops.ts'
import type { Workspace } from '../state.ts'
import type { Task } from '../tasks/tasks.ts'
import {
  archivedChatsGone,
  archivedChatsSet,
  archivedRoomIdsSet,
  archivedStoreScope,
  archivedTaskIdsSet,
  canArchiveTab,
  filterArchivedWorkspaces,
  formatArchiveSummary,
  nextCurrentAfterArchive,
  readArchivedWorkspaces,
  restoreArchivedTasks,
  summarizeArchivedWorkspace,
  toPublicArchivedWorkspace,
} from './archive.ts'

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    workspaceId: 'ws-2',
    instructions: 'Check rates',
    call: null,
    executeAt: 1_000,
    every: 60_000,
    at: null,
    speak: 'always',
    kind: 'ask',
    observe: { kind: 'none' },
    model: null,
    commands: [],
    enabled: true,
    createdAt: 1_000,
    runs: 0,
    lastRun: null,
    history: [],
    nextAt: 1_000,
    running: false,
    ...overrides,
  }
}

test('canArchiveTab allows owned tabs with a sibling and refuses last tabs or teammate replicas', () => {
  const twoOwned: Workspace[] = [
    { id: 'ws-1', name: 'Tab 1' },
    { id: 'ws-2', name: 'Tab 2' },
  ]
  assert.equal(canArchiveTab(twoOwned, 'ws-2'), null)
  assert.equal(canArchiveTab(twoOwned, 'missing'), 'Unknown tab.')

  assert.match(canArchiveTab([{ id: 'ws-1', name: 'Tab 1' }], 'ws-1')!, /last tab/i)

  const withReplica: Workspace[] = [
    { id: 'ws-1', name: 'Tab 1' },
    { id: 'ws-r', name: 'Shared', replica: true, shareId: 'sh-1' },
  ]
  assert.match(canArchiveTab(withReplica, 'ws-r')!, /teammate/i)
  assert.match(canArchiveTab(withReplica, 'ws-1')!, /last tab/i)

  const detachedSingle: Workspace[] = [
    { id: 'ws-1', name: 'Tab 1' },
    { id: 'ws-2', name: 'Detached', window: 2 },
  ]
  assert.match(canArchiveTab(detachedSingle, 'ws-2')!, /last tab in a window/i)

  const detachedPair: Workspace[] = [
    { id: 'ws-1', name: 'Tab 1' },
    { id: 'ws-2', name: 'Detached 1', window: 2 },
    { id: 'ws-3', name: 'Detached 2', window: 2 },
  ]
  assert.equal(canArchiveTab(detachedPair, 'ws-2'), null)
})

test('nextCurrentAfterArchive switches to the neighbor tab when archiving the current tab', () => {
  const tabs: Workspace[] = [
    { id: 'ws-1', name: 'Tab 1' },
    { id: 'ws-2', name: 'Tab 2' },
    { id: 'ws-3', name: 'Tab 3' },
  ]
  assert.equal(nextCurrentAfterArchive(tabs, 'ws-2', 'ws-1'), 'ws-1')
  assert.equal(nextCurrentAfterArchive(tabs, 'ws-2', 'ws-2'), 'ws-3')
  assert.equal(nextCurrentAfterArchive(tabs, 'ws-3', 'ws-3'), 'ws-2')
})

test('summarizeArchivedWorkspace records room/view/task counts, chat keys, loopSeq, and public projection', () => {
  const grid: Grid = {
    ...EMPTY_GRID,
    elements: [
      { id: 'e1', panelId: 'p1', rect: { x: 0, y: 0, w: 8, h: 6 }, z: 1, mode: 'tiled', loop: 'f2' },
      { id: 'e2', panelId: 'p2', rect: { x: 0, y: 0, w: 8, h: 6 }, z: 2, mode: 'tiled', parent: 'e1', loop: 'f2' },
      { id: 'e3', panelId: 'p3', rect: { x: 8, y: 0, w: 4, h: 6 }, z: 3, mode: 'tiled' },
    ],
    panels: [
      {
        id: 'p1',
        elementId: 'e1',
        content: { kind: 'frame' },
        state: {},
        output: null,
        summary: null,
        text: null,
        refreshedAt: null,
      },
      {
        id: 'p2',
        elementId: 'e2',
        content: { kind: 'view', view: 'core/chart' },
        state: {},
        output: null,
        summary: null,
        text: null,
        refreshedAt: null,
      },
      {
        id: 'p3',
        elementId: 'e3',
        content: { kind: 'view', view: CHAT_VIEW },
        state: {},
        output: null,
        summary: null,
        text: null,
        refreshedAt: null,
      },
    ],
  }
  const loops: Loops = {
    seq: 4,
    list: [{ id: 'f2', desc: 'Yield curve', brief: '', plugins: [], skills: [], createdAt: 10 }],
    closed: [
      {
        loop: { id: 'f5', desc: 'Carry trade', brief: '', plugins: [], skills: [], createdAt: 20, chat: 'ws-old/f5' },
        window: 1,
        elements: [],
        panels: [],
      },
    ],
  }
  const stored = summarizeArchivedWorkspace(
    { id: 'ws-2', name: 'Rates', color: '#1d4ed8', window: 2, shareId: 'sh-1' },
    { 1: grid },
    loops,
    [task({ id: 't9', workspaceId: 'ws-2' })],
    50_000,
  )
  assert.deepEqual(stored, {
    id: 'ws-2',
    name: 'Rates',
    color: '#1d4ed8',
    archivedAt: 50_000,
    roomCount: 1,
    closedRoomCount: 1,
    viewCount: 1,
    taskCount: 1,
    loopSeq: 5,
    roomIds: ['f2', 'f5'],
    chats: ['ws-2/f2', 'ws-old/f5'],
    taskIds: ['t9'],
  })

  const pub = toPublicArchivedWorkspace(stored)
  assert.deepEqual(pub, {
    id: 'ws-2',
    name: 'Rates',
    color: '#1d4ed8',
    archivedAt: 50_000,
    roomCount: 1,
    closedRoomCount: 1,
    viewCount: 1,
    taskCount: 1,
  })
  assert.equal(globalSeq({ 'ws-1': { seq: 2, list: [] } }, [stored]), 5)
})

test('readArchivedWorkspaces validates disk records, skips active/duplicate ids, and sorts newest first', () => {
  const parsed = readArchivedWorkspaces(
    [
      null,
      { id: 'ws-active', name: 'Active', archivedAt: 999 },
      { id: 'ws-old', name: 'Older', color: '#invalid', archivedAt: 1_000, roomCount: 2, chats: ['ws-old/f1'] },
      { id: 'ws-new', name: '  Newer  ', color: '#1d4ed8', archivedAt: 2_000, viewCount: 3, loopSeq: 4 },
      { id: 'ws-new', name: 'Duplicate', archivedAt: 3_000 },
      { id: 'ws-empty-name', name: '   ', archivedAt: 4_000 },
    ],
    new Set(['ws-active']),
  )
  assert.deepEqual(
    parsed.map((w) => ({ id: w.id, name: w.name, color: w.color ?? null, archivedAt: w.archivedAt })),
    [
      { id: 'ws-new', name: 'Newer', color: '#1d4ed8', archivedAt: 2_000 },
      { id: 'ws-old', name: 'Older', color: null, archivedAt: 1_000 },
    ],
  )
})

test('gone preserves room chats held in archived tabs and archivedChatsGone forgets them only on permanent delete', () => {
  const prevLoops: Record<string, Loops> = {
    'ws-1': { seq: 1, list: [{ id: 'f1', desc: 'A', brief: '', plugins: [], skills: [], createdAt: 1 }] },
    'ws-2': { seq: 2, list: [{ id: 'f2', desc: 'B', brief: '', plugins: [], skills: [], createdAt: 2 }] },
  }
  const afterArchiveLoops: Record<string, Loops> = { 'ws-1': prevLoops['ws-1']! }
  const archived = [{ chats: ['ws-2/f2'] }]

  // Archiving ws-2 removes it from active loops, but keeping its chat in archivedWorkspaces prevents forget().
  assert.deepEqual(gone(prevLoops, afterArchiveLoops, archivedChatsSet(archived)), [])

  // Restoring ws-2 removes it from archivedWorkspaces while returning it to active loops: nothing forgotten.
  assert.deepEqual(archivedChatsGone(archived, [], prevLoops), [])

  // Permanently deleting ws-2 from archivedWorkspaces removes it from both: ws-2/f2 is forgotten.
  assert.deepEqual(archivedChatsGone(archived, [], afterArchiveLoops), ['ws-2/f2'])
})

test('restoreArchivedTasks schedules enabled tasks from now without colliding with existing tasks', () => {
  const existing = [task({ id: 't1', workspaceId: 'ws-1' })]
  const archived = [
    task({ id: 't1', workspaceId: 'ws-2' }),
    task({ id: 't2', workspaceId: 'ws-2', enabled: true, executeAt: 1_000, every: 60_000, running: true }),
    task({ id: 't3', workspaceId: 'ws-2', enabled: false, executeAt: 1_000, every: 60_000, nextAt: 5_000 }),
  ]
  const restored = restoreArchivedTasks(archived, existing, 'ws-2', 100_000)
  assert.deepEqual(
    restored.map((t) => ({ id: t.id, running: t.running, nextAt: t.nextAt })),
    [
      { id: 't1', running: false, nextAt: 1_000 },
      { id: 't2', running: false, nextAt: 121_000 },
      { id: 't3', running: false, nextAt: null },
    ],
  )
})

test('filterArchivedWorkspaces and formatArchiveSummary format Archive pane listings cleanly', () => {
  const items = [
    { id: 'a', name: 'Macro Rates', archivedAt: 2, roomCount: 2, closedRoomCount: 1, viewCount: 3, taskCount: 1 },
    { id: 'b', name: 'Energy Watch', archivedAt: 1, roomCount: 0, closedRoomCount: 0, viewCount: 0, taskCount: 0 },
  ]
  assert.deepEqual(
    filterArchivedWorkspaces(items, 'rates macro').map((t) => t.id),
    ['a'],
  )
  assert.equal(formatArchiveSummary(items[0]!), '2 rooms · 1 saved room · 3 views · 1 task')
  assert.equal(formatArchiveSummary(items[1]!), 'Empty tab')
})

test('archivedStoreScope and checkQuery isolate archived tabs data, tasks, and chats from agent queries', () => {
  const archived = [
    { id: 'ws-2', roomIds: ['f2', 'f5'], taskIds: ['t2', 't3'], chats: ['ws-2/f2', 'ws-old/f5'] },
    { id: 'ws-3', roomIds: ['f6'], taskIds: ['t3', 't4'], chats: ['ws-3/f6'] },
  ]
  assert.deepEqual([...archivedRoomIdsSet(archived)], ['f2', 'f5', 'f6'])
  assert.deepEqual([...archivedTaskIdsSet(archived)], ['t2', 't3', 't4'])
  assert.deepEqual(archivedStoreScope(archived), {
    workspaces: ['ws-2', 'ws-3'],
    taskIds: ['t2', 't3', 't4'],
    chats: ['ws-2/f2', 'ws-old/f5', 'ws-3/f6'],
  })
  assert.equal(checkQuery("select * from runs where text = 'main.runs'"), null)
  assert.match(checkQuery('select * from main.runs')!, /schema qualifiers/i)
  assert.match(checkQuery('select * from "main".runs')!, /schema qualifiers/i)
  assert.match(checkQuery('select * from [main].runs')!, /schema qualifiers/i)
  assert.match(checkQuery('select * from `main`.runs')!, /schema qualifiers/i)
  assert.match(checkQuery('select * from TEMP._archived_workspaces')!, /schema qualifiers/i)
  assert.match(checkQuery('select * from "temp"._archived_workspaces')!, /schema qualifiers/i)
})
