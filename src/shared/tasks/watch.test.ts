import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildObservationSnapshot,
  diffSnapshots,
  mergePostRunSnapshot,
  parseSnapshot,
  serializeSnapshot,
  type RoomSnapshotInput,
} from './watch.ts'

const room = (over: Partial<RoomSnapshotInput> & { roomId: string }): RoomSnapshotInput => ({
  open: true,
  lastResult: 'Steady.',
  failures: 0,
  latestExchangeId: 5,
  panels: [
    {
      id: 'p1',
      view: 'core/table',
      summary: '5 rows',
      text: 'AAPL 230',
      output: { rows: 5, refreshedAt: 1000, fetchedAt: 1000 },
      error: null,
    },
  ],
  ...over,
})

test('identical room snapshots with changing volatile timestamps produce zero diff', () => {
  const s1 = buildObservationSnapshot([
    room({
      roomId: 'f1',
      panels: [
        {
          id: 'p1',
          view: 'core/table',
          summary: '5 rows',
          text: 'AAPL 230',
          output: { price: 230, refreshedAt: 1000, updatedAt: 1000 },
        },
      ],
    }),
  ])
  const s2 = buildObservationSnapshot([
    room({
      roomId: 'f1',
      panels: [
        {
          id: 'p1',
          view: 'core/table',
          summary: '5 rows',
          text: 'AAPL 230',
          output: { price: 230, refreshedAt: 9999, updatedAt: 9999 },
        },
      ],
    }),
  ])
  assert.equal(diffSnapshots(s1, s2).changed, false)
  assert.equal(serializeSnapshot(s1), serializeSnapshot(s2))
})

test('diffSnapshots detects changes across multiple rooms and watchSql and round-trips through JSON', () => {
  const before = buildObservationSnapshot(
    [room({ roomId: 'f1' }), room({ roomId: 'f2', lastResult: 'Old' })],
    'AAPL 230',
  )
  const after = buildObservationSnapshot(
    [
      room({ roomId: 'f1' }),
      room({
        roomId: 'f2',
        lastResult: 'New 8-K filed',
        latestExchangeId: 6,
        panels: [{ id: 'p2', view: 'core/table', summary: '6 rows', text: 'AAPL 245', output: { price: 245 } }],
      }),
    ],
    'AAPL 245',
  )
  const parsed = parseSnapshot(serializeSnapshot(before))
  assert.ok(parsed)
  const diff = diffSnapshots(parsed!, after)
  assert.equal(diff.changed, true)
  assert.match(diff.text, /\[room_2\]/)
  assert.match(diff.text, /\[watchSql\]/)
  assert.doesNotMatch(diff.text, /\[room_1\]/)
})

test('mergePostRunSnapshot absorbs target room self-writes without swallowing concurrent changes in other rooms', () => {
  const preRun = buildObservationSnapshot([
    room({ roomId: 'f1', lastResult: 'Before self edit' }),
    room({ roomId: 'f2', lastResult: 'State A' }),
  ])
  // During the run, the task updated its target room f1, while the user concurrently updated f2 to State B.
  const postTargetF1 = room({ roomId: 'f1', lastResult: 'After self edit' })
  const committed = mergePostRunSnapshot(preRun, postTargetF1, 'f1')

  // Next tick sees f1 still at 'After self edit' and f2 at 'State B':
  const nextTick = buildObservationSnapshot([postTargetF1, room({ roomId: 'f2', lastResult: 'State B' })])
  const diff = diffSnapshots(committed, nextTick)
  assert.equal(diff.changed, true)
  assert.match(diff.text, /\[room_2\]/, 'concurrent change in f2 is preserved for the next tick')
  assert.doesNotMatch(diff.text, /\[room_1\]/, 'self-edit in target room f1 does not re-trigger')
})
