import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EMPTY_GRID, placeFrame, type Grid, type GridElement, type Panel, type PanelContent } from '../grid/grid.ts'
import { SHELL_TOOL, TASK_EXCLUDED_TOOLS } from '../tasks/tasks.ts'
import {
  addressed,
  adopt,
  asksForLoop,
  asksForRoomSize,
  asksForRoomSpot,
  DESC_MAX,
  findAnyRoom,
  findLoop,
  frameOf,
  LOOP_EXCLUDED_TOOLS,
  ORCHESTRATOR_TOOLS,
  ROOM_TITLE_MAX,
  VIEW_TOOLS,
  loopChat,
  loopOfChat,
  loopName,
  loopTitle,
  loopHeaderTitle,
  gone,
  isTile,
  named,
  NO,
  NO_LOOPS,
  notOwn,
  notPlaced,
  notStarted,
  prepareRoomUpdate,
  readLoops,
  elementTarget,
  refreshTarget,
  resolveNewRoomPlacement,
  resolveRefreshTarget,
  retagged,
  START,
  startQuestion,
  statusOf,
  tilesOf,
  viewPlugin,
  withLoopFor,
  withLoopAsked,
  withLoopTitle,
  withLoopUpdated,
  withPlugin,
  withoutTileless,
  editedInstructionsPrompt,
  handoffSummary,
  handoffWritten,
  parseRoomCreationMode,
  pluginsForViews,
  preparedSummary,
  resolveSetupViews,
  setupPluginsInput,
  startInstructions,
  type Loop,
  type Loops,
} from './loops.ts'

const view = (id: string): PanelContent => ({ kind: 'view', view: id })
const loop = (id: string, desc: string): Loop => ({
  id,
  desc,
  brief: '',
  plugins: [],
  skills: [],
  createdAt: 1,
})

/** A grid holding these tiles: [element number, content, the loop it is tagged with, its panel's summary, what else the element says of itself]. */
function grid(...tiles: [number, PanelContent, string?, string?, Partial<GridElement>?][]): Grid {
  const elements = tiles.map(([n, , tag, , more]): GridElement => ({
    id: `e${n}`,
    panelId: `p${n}`,
    rect: { x: 0, y: 0, w: 2, h: 2 },
    z: n,
    mode: 'tiled',
    ...(tag ? { loop: tag } : {}),
    ...more,
  }))
  const panels = tiles.map(([n, content, , summary]): Panel => ({
    id: `p${n}`,
    elementId: `e${n}`,
    content,
    state: {},
    output: null,
    summary: summary ?? null,
    text: null,
    refreshedAt: null,
  }))
  return { ...EMPTY_GRID, elements, panels, seq: Math.max(0, ...tiles.map(([n]) => n)) }
}
const frame: PanelContent = { kind: 'frame' }
const at = (x: number, y: number, w: number, h: number): Partial<GridElement> => ({ rect: { x, y, w, h } })
/** Each element as [id, its loop, the frame it is inside, its rect]. */
const shape = (g: Grid) =>
  g.elements.map((e) => [e.id, e.loop ?? null, e.parent ?? null, [e.rect.x, e.rect.y, e.rect.w, e.rect.h]])

test('a room is called room_ and the number its counter gave it, and titled Room N in the UI unless given a custom title', () => {
  assert.equal(loopName('f3'), 'room_3')
  assert.equal(loopName('f12'), 'room_12')
  assert.equal(loopTitle('f3'), 'Room 3')
  assert.equal(loopTitle('f38'), 'Room 38')
  assert.equal(loopTitle(loop('f3', 'note')), 'Room 3')
  assert.equal(loopTitle({ ...loop('f3', 'note'), title: 'Macro Rates' }), 'Macro Rates')
})

test('withLoopTitle sets, normalizes, caps, and clears custom titles on open and closed rooms, and readLoops persists them', () => {
  const base: Loops = {
    seq: 2,
    list: [loop('f1', 'Rates'), loop('f2', 'FX')],
    closed: [
      {
        loop: loop('f3', 'Commodities'),
        window: 1,
        elements: [{ id: 'e1', panelId: 'p1', loop: 'f3', rect: { x: 0, y: 0, w: 4, h: 4 }, z: 1, mode: 'tiled' }],
        panels: [
          {
            id: 'p1',
            elementId: 'e1',
            content: frame,
            state: {},
            output: null,
            summary: null,
            text: null,
            refreshedAt: null,
          },
        ],
      },
    ],
  }
  const namedOpen = withLoopTitle(base, 'f1', '  Macro   Rates  ')
  assert.equal(namedOpen.list[0]?.title, 'Macro Rates')
  assert.equal(loopTitle(namedOpen.list[0]!), 'Macro Rates')
  // Unchanged title or unknown room returns the same object.
  assert.equal(withLoopTitle(namedOpen, 'f1', 'Macro Rates'), namedOpen)
  assert.equal(withLoopTitle(namedOpen, 'f99', 'Other'), namedOpen)
  assert.equal(withLoopTitle(base, 'f2', ''), base)
  assert.equal(withLoopTitle(base, 'f2', 'Room 2'), base)

  // Capped at ROOM_TITLE_MAX.
  const long = withLoopTitle(base, 'f2', 'x'.repeat(ROOM_TITLE_MAX + 25))
  assert.equal(long.list[1]?.title?.length, ROOM_TITLE_MAX)

  // Clearing or entering the default Room N / room_N resets title back to undefined.
  for (const reset of ['', '   ', 'Room 1', 'room 1', 'room_1']) {
    const cleared = withLoopTitle(namedOpen, 'f1', reset)
    assert.equal(cleared.list[0]?.title, undefined, reset)
    assert.equal('title' in cleared.list[0]!, false, reset)
  }

  // Closed rooms can also be renamed and round-tripped through readLoops.
  const namedClosed = withLoopTitle(namedOpen, 'f3', 'Gold Desk')
  assert.equal(namedClosed.closed?.[0]?.loop.title, 'Gold Desk')
  const roundTripped = readLoops(namedClosed.list, namedClosed.seq, namedClosed.closed)
  assert.equal(roundTripped.list[0]?.title, 'Macro Rates')
  assert.equal(roundTripped.closed?.[0]?.loop.title, 'Gold Desk')

  // loopHeaderTitle formats a single unified header title, and withLoopTitle updates desc when editing after "Room N".
  assert.equal(loopHeaderTitle('f74'), 'Room 74')
  assert.equal(loopHeaderTitle(loop('f74', '')), 'Room 74')
  assert.equal(
    loopHeaderTitle(loop('f74', 'Live global stock indices monitor')),
    'Room 74 · Live global stock indices monitor',
  )
  assert.equal(
    loopHeaderTitle({ ...loop('f74', 'Live global stock indices monitor'), title: 'Global Indices' }),
    'Global Indices',
  )

  const editedAfterPrefix = withLoopTitle(namedOpen, 'f1', 'Room 1 · US Treasury Curve')
  assert.equal(editedAfterPrefix.list[0]?.title, undefined)
  assert.equal(editedAfterPrefix.list[0]?.desc, 'US Treasury Curve')
  assert.equal(loopHeaderTitle(editedAfterPrefix.list[0]!), 'Room 1 · US Treasury Curve')

  const clearedSuffix = withLoopTitle(editedAfterPrefix, 'f1', 'Room 1', '')
  assert.equal(clearedSuffix.list[0]?.title, undefined)
  assert.equal(clearedSuffix.list[0]?.desc, '')
  assert.equal(loopHeaderTitle(clearedSuffix.list[0]!), 'Room 1')
})

test('everything on a grid is a tile but the docked chat', () => {
  assert.equal(isTile(view('core/note')), true)
  assert.equal(isTile({ kind: 'frame' }), true)
  assert.equal(isTile(view('core/chat')), false)
})

test("a view's plugin is the first part of its id, and a built-in has none", () => {
  assert.equal(viewPlugin('watchlist/quotes'), 'watchlist')
  assert.equal(viewPlugin('core/note'), null)
})

test('a tile nobody asked a loop for gets one, described by what it shows', () => {
  const first = withLoopFor(NO_LOOPS, view('watchlist/watchlist'), { title: 'Watchlist', plugin: 'watchlist' }, 5)
  assert.deepEqual(first.loop, {
    id: 'f1',
    desc: 'Watchlist',
    brief: '',
    plugins: ['watchlist'],
    skills: [],
    createdAt: 5,
  })
  assert.deepEqual(first.loops, { seq: 1, list: [first.loop] })
  const second = withLoopFor(first.loops, view('watchlist/watchlist'), { title: 'Watchlist', summary: 'AAPL, MSFT' }, 6)
  assert.equal(second.loop.id, 'f2')
  assert.equal(second.loop.desc, 'AAPL, MSFT')
  assert.deepEqual(second.loop.plugins, [])
  const bare = withLoopFor(NO_LOOPS, view('core/note'), {}, 8)
  assert.equal(bare.loop.desc, 'core/note')
})

test("a loop's tiles are found in every window, oldest first", () => {
  const grids = {
    1: grid([2, view('core/note'), 'f1'], [10, view('core/note'), 'f1']),
    2: grid([9, view('core/note'), 'f1'], [3, view('core/note'), 'f2']),
  }
  assert.deepEqual(
    tilesOf(grids, 'f1').map((one) => [one.window, one.element.id]),
    [
      [1, 'e2'],
      [2, 'e9'],
      [1, 'e10'],
    ],
  )
  assert.deepEqual(tilesOf(grids, 'f9'), [])
})

test("a loop's frame is its element that is inside nothing, in whichever window", () => {
  const grids = {
    1: grid([1, frame, 'f1'], [2, view('core/note'), 'f1', undefined, { parent: 'e1' }], [3, frame, 'f2']),
    2: grid([4, frame, 'f3']),
  }
  assert.deepEqual([frameOf(grids, 'f1')?.window, frameOf(grids, 'f1')?.element.id], [1, 'e1'])
  assert.deepEqual([frameOf(grids, 'f3')?.window, frameOf(grids, 'f3')?.element.id], [2, 'e4'])
  assert.equal(frameOf(grids, 'f9'), undefined)
})

test('a loop with no tile left goes, and the counter stays', () => {
  const loops: Loops = { seq: 3, list: [loop('f1', 'a'), loop('f3', 'c')] }
  const grids = { 1: grid([1, view('core/note'), 'f3']) }
  assert.deepEqual(withoutTileless(loops, grids), { seq: 3, list: [loop('f3', 'c')] })
  const whole: Loops = { seq: 3, list: [loop('f3', 'c')] }
  assert.equal(withoutTileless(whole, grids), whole)
})

test('what a file says its loops are is read with care', () => {
  assert.deepEqual(readLoops(undefined, undefined), NO_LOOPS)
  assert.deepEqual(readLoops('junk', 'junk'), NO_LOOPS)
  const good = loop('f2', 'note')
  // A record that is not one is left behind, and the counter is never behind the ids it handed out.
  assert.deepEqual(readLoops([good, { id: 'f7' }, null, { ...good, id: 'x1' }, { ...good, id: 'f2' }], 1), {
    seq: 2,
    list: [good],
  })
  assert.deepEqual(readLoops([good], 9), { seq: 9, list: [good] })
  // What is not a list of strings is an empty one.
  assert.deepEqual(readLoops([{ ...good, plugins: 'fmp', skills: [1, 'dcf'] }], 2).list[0], {
    ...good,
    plugins: [],
    skills: ['dcf'],
  })
})

test('a tile a file tagged before loops had their name carries the tag as loop', () => {
  const [tagged, chat] = grid([3, frame, 'f2'], [4, view('core/chat')]).elements as [GridElement, GridElement]
  const { loop: tag, ...bare } = tagged
  assert.deepEqual(retagged({ ...bare, flurb: tag } as GridElement), tagged)
  assert.equal(retagged(tagged), tagged)
  // The docked chat had no tag, and has none.
  assert.equal(retagged(chat), chat)
})

test('a workspace saved before loops opens with a piece of work for every tile, each in a frame where the tile was, and the docked chat left alone', () => {
  const grids = {
    1: grid(
      [1, view('core/note'), undefined, 'first', at(0, 0, 8, 6)],
      [2, view('core/note'), undefined, undefined, at(8, 0, 8, 6)],
      [4, view('core/chat'), undefined, undefined, at(0, 6, 16, 6)],
    ),
    2: grid([3, view('tradingview/chart'), undefined, 'FLWS price chart', at(4, 4, 4, 4)]),
  }
  const seen = (panel: Panel) => ({ summary: panel.summary })
  const whole = adopt(grids, NO_LOOPS, seen, 9)
  assert.deepEqual(shape(whole.grids[1]!), [
    ['e1', 'f1', 'e5', [0, 0, 8, 6]],
    ['e2', 'f2', 'e6', [8, 0, 8, 6]],
    ['e4', null, null, [0, 6, 16, 6]],
    ['e5', 'f1', null, [0, 0, 8, 6]],
    ['e6', 'f2', null, [8, 0, 8, 6]],
  ])
  assert.deepEqual(shape(whole.grids[2]!), [
    ['e3', 'f3', 'e7', [4, 4, 4, 4]],
    ['e7', 'f3', null, [4, 4, 4, 4]],
  ])
  // A frame has a panel of its own, which shows nothing itself, and its id is new in every window.
  assert.deepEqual(
    whole.grids[1]!.panels.filter((p) => p.content.kind === 'frame').map((p) => [p.id, p.elementId]),
    [
      ['p5', 'e5'],
      ['p6', 'e6'],
    ],
  )
  assert.deepEqual([whole.grids[1]!.seq, whole.grids[2]!.seq], [6, 7])
  assert.deepEqual(
    whole.loops.list.map((one) => [one.id, one.desc]),
    [
      ['f1', 'first'],
      ['f2', 'core/note'],
      ['f3', 'FLWS price chart'],
    ],
  )
  assert.equal(whole.loops.seq, 3)
  // Whole already: nothing is made again, and the same objects come back.
  const again = adopt(whole.grids, whole.loops, seen, 10)
  assert.equal(again.grids, whole.grids)
  assert.equal(again.loops, whole.loops)
})

test('the tiles of one piece of work open inside one frame, laid out as they were', () => {
  const grids = {
    1: grid(
      [1, view('core/chart'), 'f1', 'equity', at(0, 0, 8, 8)],
      [3, view('core/metric'), 'f1', undefined, at(0, 8, 2, 2)],
      [11, view('core/table'), 'f1', undefined, at(8, 0, 8, 8)],
      [12, view('core/note'), 'f1', undefined, at(8, 8, 8, 4)],
    ),
  }
  const loops: Loops = { seq: 1, list: [loop('f1', 'backtest-nvda')] }
  const whole = adopt(grids, loops, () => ({}), 9)
  assert.deepEqual(shape(whole.grids[1]!), [
    ['e1', 'f1', 'e13', [0, 0, 8, 8]],
    ['e3', 'f1', 'e13', [0, 8, 2, 2]],
    ['e11', 'f1', 'e13', [8, 0, 8, 8]],
    ['e12', 'f1', 'e13', [8, 8, 8, 4]],
    ['e13', 'f1', null, [0, 0, 16, 12]],
  ])
  assert.equal(whole.grids[1]!.elements.at(-1)!.mode, 'tiled')
  assert.equal(whole.loops, loops)
})

test('a tile alone hands its frame its place as it is, floating, maximized, or minimized, and is at home inside', () => {
  const note = view('core/note')
  const loops: Loops = { seq: 1, list: [loop('f1', 'note')] }
  const framed = (more: Partial<GridElement>): GridElement[] =>
    adopt({ 1: grid([1, note, 'f1', undefined, more]) }, loops, () => ({}), 9).grids[1]!.elements
  const home = { x: 0, y: 0, w: 8, h: 6 }
  const [floats, over] = framed({ rect: { x: 2, y: 2, w: 6, h: 6 }, mode: 'floating', z: 7 })
  assert.deepEqual([floats!.mode, floats!.parent, floats!.rect], ['tiled', 'e2', { x: 2, y: 2, w: 6, h: 6 }])
  assert.deepEqual([over!.mode, over!.rect, over!.z], ['floating', { x: 2, y: 2, w: 6, h: 6 }, 7])
  const [big, max] = framed({
    rect: { x: 0, y: 0, w: 16, h: 12 },
    mode: 'maximized',
    restoreRect: home,
    restoreMode: 'tiled',
  })
  assert.deepEqual([big!.mode, big!.rect, big!.restoreRect], ['tiled', home, undefined])
  assert.deepEqual(
    [max!.mode, max!.rect, max!.restoreRect, max!.restoreMode],
    ['maximized', { x: 0, y: 0, w: 16, h: 12 }, home, 'tiled'],
  )
  const [bar, min] = framed({ rect: { ...home, h: 1 }, mode: 'minimized', restoreRect: home, restoreMode: 'tiled' })
  assert.deepEqual([bar!.mode, bar!.rect, bar!.restoreRect], ['tiled', home, undefined])
  assert.deepEqual([min!.mode, min!.rect, min!.restoreRect], ['minimized', { ...home, h: 1 }, home])
})

test('a frame that would lie on another takes the nearest free cells, and floats when there are none', () => {
  const note = view('core/note')
  const loops: Loops = { seq: 2, list: [loop('f1', 'a'), loop('f2', 'b')] }
  // f1's tiles are in two corners, so its frame spans the cells f2's tile is in.
  const corners = adopt(
    {
      1: grid(
        [1, note, 'f1', undefined, at(0, 0, 4, 4)],
        [2, note, 'f2', undefined, at(4, 4, 4, 4)],
        [3, note, 'f1', undefined, at(8, 8, 4, 4)],
      ),
    },
    loops,
    () => ({}),
    9,
  ).grids[1]!
  assert.deepEqual(shape(corners).slice(3), [
    ['e4', 'f1', null, [0, 0, 12, 12]],
    ['e5', 'f2', null, [12, 4, 4, 4]],
  ])
  assert.deepEqual(
    corners.elements.slice(3).map((e) => e.mode),
    ['tiled', 'tiled'],
  )
  // f1's two rows leave no cell free around f2's.
  const rows = adopt(
    {
      1: grid(
        [1, note, 'f1', undefined, at(0, 0, 16, 4)],
        [2, note, 'f2', undefined, at(0, 4, 16, 4)],
        [3, note, 'f1', undefined, at(0, 8, 16, 4)],
      ),
    },
    loops,
    () => ({}),
    9,
  ).grids[1]!
  assert.deepEqual(shape(rows).slice(3), [
    ['e4', 'f1', null, [0, 0, 16, 12]],
    ['e5', 'f2', null, [0, 4, 16, 4]],
  ])
  assert.deepEqual(
    rows.elements.slice(3).map((e) => e.mode),
    ['tiled', 'floating'],
  )
})

test('a tile of the same work in another window joins its frame, with its panel', () => {
  const note = view('core/note')
  const loops: Loops = { seq: 1, list: [loop('f1', 'a')] }
  const whole = adopt(
    {
      1: grid([1, note, 'f1', 'here', at(0, 0, 8, 6)]),
      2: grid([2, note, 'f1', 'there', at(0, 0, 8, 6)]),
    },
    loops,
    () => ({}),
    9,
  )
  assert.deepEqual(shape(whole.grids[1]!), [
    ['e1', 'f1', 'e3', [0, 0, 8, 6]],
    ['e3', 'f1', null, [0, 0, 8, 6]],
    // Its own cells were taken inside the frame, so it has the nearest that are free.
    ['e2', 'f1', 'e3', [0, 6, 8, 6]],
  ])
  assert.deepEqual(
    whole.grids[1]!.panels.map((p) => [p.elementId, p.summary]),
    [
      ['e1', 'here'],
      ['e3', null],
      ['e2', 'there'],
    ],
  )
  assert.deepEqual([whole.grids[2]!.elements, whole.grids[2]!.panels], [[], []])
})

test('what is inside a frame is that frame\u2019s work, and a tile whose frame is not there joins its work\u2019s', () => {
  const note = view('core/note')
  const loops: Loops = { seq: 2, list: [loop('f1', 'mine'), loop('f2', 'other')] }
  const whole = adopt(
    {
      1: grid(
        [1, frame, 'f1'],
        [2, note, 'f2', undefined, { parent: 'e1' }],
        [3, note, 'f1', undefined, { parent: 'e9' }],
      ),
    },
    loops,
    () => ({}),
    9,
  )
  assert.deepEqual(shape(whole.grids[1]!), [
    ['e1', 'f1', null, [0, 0, 2, 2]],
    ['e2', 'f1', 'e1', [0, 0, 2, 2]],
    ['e3', 'f1', 'e1', [2, 0, 2, 2]],
  ])
  // The work that lost its only tile to the frame it was inside is gone.
  assert.deepEqual(
    whole.loops.list.map((one) => one.id),
    ['f1'],
  )
})

test('a second frame of one piece of work becomes work of its own, named for what is inside it', () => {
  const whole = adopt(
    {
      1: grid(
        [1, frame, 'f1'],
        [2, frame, 'f1', undefined, at(4, 0, 2, 2)],
        [3, view('core/note'), 'f1', 'memo', { parent: 'e2' }],
      ),
    },
    { seq: 1, list: [loop('f1', 'first')] },
    (panel) => ({ summary: panel.summary }),
    9,
  )
  assert.deepEqual(
    whole.grids[1]!.elements.map((e) => [e.id, e.loop, e.parent ?? null]),
    [
      ['e1', 'f1', null],
      ['e2', 'f2', null],
      ['e3', 'f2', 'e2'],
    ],
  )
  assert.deepEqual(
    whole.loops.list.map((one) => [one.id, one.desc]),
    [
      ['f1', 'first'],
      ['f2', 'memo'],
    ],
  )
})

test('a tile whose loop\u2019s record is lost keeps its tag, a chat loses one, and a loop without tiles goes', () => {
  const note = view('core/note')
  const grids = {
    1: grid(
      [1, note, 'f8', undefined, at(0, 0, 4, 4)],
      [2, view('core/chat'), 'f1', undefined, at(12, 0, 4, 12)],
      [3, note, 'f2', undefined, at(4, 0, 4, 4)],
      [4, note, 'f8', undefined, at(0, 4, 4, 4)],
      [5, note, 'x', undefined, at(8, 0, 4, 4)],
    ),
  }
  const loops: Loops = { seq: 2, list: [loop('f1', 'gone'), loop('f2', 'kept')] }
  const whole = adopt(grids, loops, () => ({}), 9)
  // The conversation filed under f8 stays with the tiles that carried it; a tag that is no id gets a loop past every one handed out.
  assert.deepEqual(shape(whole.grids[1]!), [
    ['e1', 'f8', 'e6', [0, 0, 4, 4]],
    ['e2', null, null, [12, 0, 4, 12]],
    ['e3', 'f2', 'e7', [4, 0, 4, 4]],
    ['e4', 'f8', 'e6', [0, 4, 4, 4]],
    ['e5', 'f9', 'e8', [8, 0, 4, 4]],
    ['e6', 'f8', null, [0, 0, 4, 8]],
    ['e7', 'f2', null, [4, 0, 4, 4]],
    ['e8', 'f9', null, [8, 0, 4, 4]],
  ])
  assert.deepEqual(
    whole.loops.list.map((one) => one.id),
    ['f2', 'f8', 'f9'],
  )
  assert.equal(whole.loops.seq, 9)
})

test('a file that lost its records and kept its tags opens with the same ids, and the next is past them', () => {
  const note = view('core/note')
  const grids = {
    1: grid([1, frame, 'f1'], [2, note, 'f1', 'memo', { parent: 'e1' }], [3, frame, 'f3', undefined, at(4, 0, 2, 2)]),
  }
  const whole = adopt(grids, NO_LOOPS, (panel) => ({ summary: panel.summary }), 9)
  assert.equal(whole.grids, grids)
  // A frame's record is made again from what is inside it, or as work with no view yet.
  assert.deepEqual(
    whole.loops.list.map((one) => [one.id, one.desc]),
    [
      ['f1', 'memo'],
      ['f3', 'No view yet'],
    ],
  )
  assert.equal(withLoopFor(whole.loops, note, {}, 10).loop.id, 'f4')
})

test("a loop's chat is filed under its workspace and its id", () => {
  assert.equal(loopChat('w1', 'f12'), 'w1/f12')
})

test("a chat's room is found by the chat it was given or by its tab and id, and Central's and a build's are no room's", () => {
  const loops = {
    w1: { list: [loop('f1', 'One'), { ...loop('f2', 'Two'), chat: 'w0/f2' }] },
    w2: { list: [loop('f3', 'Three')] },
  }
  assert.equal(loopOfChat(loops, 'w1/f1')?.id, 'f1')
  assert.equal(loopOfChat(loops, 'w0/f2')?.id, 'f2')
  assert.equal(loopOfChat(loops, 'w1/f2'), undefined)
  assert.equal(loopOfChat(loops, 'w2/f3')?.id, 'f3')
  assert.equal(loopOfChat(loops, 'central'), undefined)
  assert.equal(loopOfChat(loops, 'build/fred'), undefined)
  // A closed room is still a room: its conversation is read from Rooms, and goes on when it is reopened.
  const closed = { loop: { ...loop('f7', 'Seven'), model: 'its-own' }, window: 1, elements: [], panels: [] }
  assert.equal(loopOfChat({ w1: { list: [loop('f1', 'One')], closed: [closed] } }, 'w1/f7')?.model, 'its-own')
})

test("a loop's agent may change its own tiles, by element or by panel, and no other's", () => {
  const grids = {
    1: grid([1, view('core/note'), 'f1'], [2, view('core/note'), 'f2']),
    2: grid([3, view('core/note'), 'f1']),
  }
  const loops = [loop('f1', 'mine'), loop('f2', 'news')]
  assert.equal(notOwn(grids, loops, 'f1', 'e1'), null)
  assert.equal(notOwn(grids, loops, 'f1', 'p3'), null)
  assert.equal(
    notOwn(grids, loops, 'f1', 'e2'),
    "e2 is not one of this work's tiles: it belongs to room_2. Yours are e1, e3.",
  )
  assert.match(notOwn(grids, loops, 'f1', 'p2') ?? '', /^e2 is not one of this work's tiles/)
  // One that is not on the grid at all is the tool's to refuse, in the words it always has.
  assert.equal(notOwn(grids, loops, 'f1', 'e9'), null)
  // The docked chat is nobody's tile.
  const withChat = { 1: grid([1, view('core/note'), 'f1'], [4, view('core/chat')]) }
  assert.match(notOwn(withChat, loops, 'f1', 'e4') ?? '', /^e4 is not one of this work's tiles: it is the chat\./)
})

test('what a room’s agent is not offered is the window’s, and extension window tools are gone', () => {
  assert.deepEqual([...LOOP_EXCLUDED_TOOLS].sort(), [
    'arrange',
    'change_setting',
    'clear_cells',
    'focus',
    'open_settings',
    'read_cells',
    'read_room',
    'read_task_runs',
    'search_rooms',
    'write_cells',
  ])
  assert.equal(ORCHESTRATOR_TOOLS.includes('read_task_runs'), true)
  for (const removed of ['open_window', 'use_all_screens', 'use_one_screen']) {
    assert.equal(ORCHESTRATOR_TOOLS.includes(removed), false, removed)
    assert.equal(LOOP_EXCLUDED_TOOLS.includes(removed), false, removed)
  }
})

test('the loops that are gone are told by their chats, a deleted workspace\u2019s among them', () => {
  const prev = { w1: { seq: 2, list: [loop('f1', 'a'), loop('f2', 'b')] }, w2: { seq: 1, list: [loop('f1', 'c')] } }
  assert.deepEqual(gone(prev, prev), [])
  assert.deepEqual(gone(prev, { w1: { seq: 2, list: [loop('f2', 'b')] } }), ['w1/f1', 'w2/f1'])
})

test('a plugin told of is kept for the loop, once', () => {
  const loops: Loops = { seq: 2, list: [loop('f1', 'a'), { ...loop('f2', 'b'), plugins: ['news'] }] }
  const more = withPlugin(loops, 'f1', 'news')
  assert.deepEqual(more.list[0]!.plugins, ['news'])
  assert.equal(more.list[1], loops.list[1])
  assert.equal(withPlugin(loops, 'f2', 'news'), loops)
  assert.equal(withPlugin(loops, 'f9', 'news'), loops)
})

test('a room is named by its name however it is written, by its custom title, or by its id', () => {
  const list = [
    { ...loop('f1', 'Note'), title: 'Macro Rates' },
    loop('f12', 'Backtest FLWS'),
    { ...loop('f2', 'Other'), title: 'Room 12' },
  ]
  for (const text of [
    'room_12',
    ' @room_12 ',
    'Room 12',
    'room #12',
    'ROOM12',
    'room-12',
    'loop_12',
    ' @loop_12 ',
    'f12',
  ])
    assert.equal(named(list, text)?.id, 'f12', text)
  for (const text of [
    'Macro Rates',
    '  macro   rates ',
    '@Macro Rates',
    '@macro_rates',
    '@macro-rates',
    '"Macro Rates"',
  ])
    assert.equal(named(list, text)?.id, 'f1', text)
  for (const text of ['room_3', 'room_0', 'room', 'Backtest FLWS', '12', 'f0', 'room_12x'])
    assert.equal(named(list, text), undefined, text)

  // Across multiple tabs and closed memory, canonical room_N matches before a custom title on the active tab.
  const multiTabState = {
    loops: {
      t1: [{ ...loop('f2', 'Active tab room'), title: 'Room 12' }],
      t2: [loop('f12', 'Second tab room'), { ...loop('f3', 'Other tab'), title: 'Macro Rates' }],
    },
    closedLoops: {
      t1: [{ ...loop('f15', 'Closed room'), title: 'Saved Rates' }],
    },
  }
  assert.equal(findLoop(multiTabState, 't1', 'room_12').id, 'f12')
  assert.equal(findLoop(multiTabState, 't1', 'Macro Rates').id, 'f3')
  assert.deepEqual(findAnyRoom(multiTabState, 't1', 'room_15'), {
    loop: multiTabState.closedLoops.t1[0],
    workspaceId: 't1',
    open: false,
  })
  assert.deepEqual(findAnyRoom(multiTabState, 't1', 'Saved Rates'), {
    loop: multiTabState.closedLoops.t1[0],
    workspaceId: 't1',
    open: false,
  })
})

test('a loop waiting on the user is asking, whatever else: its run is in flight then too', () => {
  assert.equal(statusOf(true, true), 'asking')
  assert.equal(statusOf(true, false), 'working')
  assert.equal(statusOf(false, false), 'idle')
})

test('a frame is a tile, as everything on a grid is but the docked chat', () => {
  assert.equal(isTile(frame), true)
})

test('a loop the orchestrator asks for takes the next id and what it was told', () => {
  const had: Loops = { seq: 4, list: [loop('f2', 'backtest')] }
  const made = withLoopAsked(
    had,
    {
      desc: 'x'.repeat(200),
      brief: 'Backtest FLWS.',
      plugins: ['databento'],
      skills: ['backtesting'],
    },
    7,
  )
  assert.deepEqual(
    [made.loop.id, made.loop.desc.length, made.loop.brief, made.loop.createdAt],
    ['f5', DESC_MAX, 'Backtest FLWS.', 7],
  )
  assert.deepEqual([made.loop.plugins, made.loop.skills], [['databento'], ['backtesting']])
  assert.deepEqual([made.loops.seq, made.loops.list.length], [5, 2])
})

test('the orchestrator is offered nothing that drives a view, and a loop\u2019s agent lacks none of that', () => {
  assert.deepEqual(
    VIEW_TOOLS.filter((tool) => ORCHESTRATOR_TOOLS.includes(tool)),
    [],
  )
  assert.deepEqual(
    VIEW_TOOLS.filter((tool) => LOOP_EXCLUDED_TOOLS.includes(tool)),
    [],
  )
  assert.equal(ORCHESTRATOR_TOOLS.includes('refresh_element'), true)
  assert.equal(LOOP_EXCLUDED_TOOLS.includes('refresh_element'), false)
  assert.equal(ORCHESTRATOR_TOOLS.includes('export_file'), true)
  assert.equal(LOOP_EXCLUDED_TOOLS.includes('export_file'), false)
  assert.equal(ORCHESTRATOR_TOOLS.includes('run_shell'), true)
  assert.equal(LOOP_EXCLUDED_TOOLS.includes('run_shell'), false)
  assert.equal(ORCHESTRATOR_TOOLS.includes('publish_plugin'), true)
  assert.equal(LOOP_EXCLUDED_TOOLS.includes('publish_plugin'), false)
  for (const tool of [
    'read_room',
    'search_rooms',
    'get',
    'query',
    'run_source',
    'describe_source',
    'search_web',
    'fetch_page',
  ]) {
    assert.equal(ORCHESTRATOR_TOOLS.includes(tool), true, tool)
  }
  for (const tool of ['read_room', 'search_rooms']) {
    assert.equal(LOOP_EXCLUDED_TOOLS.includes(tool), true, tool)
  }
})

test('the orchestrator, a loop, and a scheduled task are all offered run_shell when Pro mode is on', () => {
  assert.equal(SHELL_TOOL, 'run_shell')
  assert.equal(ORCHESTRATOR_TOOLS.includes('run_shell'), true)
  assert.equal(LOOP_EXCLUDED_TOOLS.includes('run_shell'), false)
  assert.equal(TASK_EXCLUDED_TOOLS.includes('run_shell'), false)
})

test('a name a file saved from before loops were numbered is left behind: a loop is called by its number', () => {
  const read = readLoops([{ id: 'f1', name: 'note', desc: 'A note' }], 1)
  assert.deepEqual(read.list, [{ id: 'f1', desc: 'A note', brief: '', plugins: [], skills: [], createdAt: 0 }])
})

test('a typed message that starts with a room\u2019s @name or @title is for that room, and says something after the name', () => {
  const all = [
    { ...loop('f1', 'Note'), title: 'Macro Rates' },
    { ...loop('f2', 'Note'), title: 'FX Watch' },
    loop('f12', 'Backtest FLWS'),
  ]
  const to = (input: string): [string, string] | null => {
    const found = addressed(all, input)
    return found && [found.loop.id, found.message]
  }
  assert.deepEqual(to('@room_1 add SPY'), ['f1', 'add SPY'])
  assert.deepEqual(to('@loop_1 add SPY'), ['f1', 'add SPY'])
  // As a person types it: capitals, a space, no underscore or a dash, more than one space, space around it.
  assert.deepEqual(to('  @ROOM12   use two years  '), ['f12', 'use two years'])
  assert.deepEqual(to('@Room 12 use two years'), ['f12', 'use two years'])
  assert.deepEqual(to('@room-2 hi'), ['f2', 'hi'])
  // Custom room titles can be addressed directly with @, or with underscores/dashes or quotes.
  assert.deepEqual(to('@Macro Rates add 2Y yield'), ['f1', 'add 2Y yield'])
  assert.deepEqual(to('@macro_rates add 2Y yield'), ['f1', 'add 2Y yield'])
  assert.deepEqual(to('@macro-rates add 2Y yield'), ['f1', 'add 2Y yield'])
  assert.deepEqual(to('@"Macro Rates" add 2Y yield'), ['f1', 'add 2Y yield'])
  // The whole number decides, never a start of it.
  assert.equal(to('@room_1x hi'), null)
  // A message of several lines is kept whole, and a /command after the address is that room's.
  assert.deepEqual(to('@room_1 first line\nsecond line'), ['f1', 'first line\nsecond line'])
  assert.deepEqual(to('@room_1\nall on the next line'), ['f1', 'all on the next line'])
  assert.deepEqual(to('@room_1 /new'), ['f1', '/new'])
  // For no room by name: nothing after it, a number no room has, a name not at the start, an id.
  assert.equal(to('@room_1'), null)
  assert.equal(to('@room_1   '), null)
  assert.equal(to('@Macro Rates'), null)
  assert.equal(to('@room_9 hi'), null)
  assert.equal(to('hi @room_1'), null)
  assert.equal(to('room_1 hi'), null)
  assert.equal(to('@f1 hi'), null)
})

test('the note and the docked chat are no agent’s to place: words go in the reply, chat is docked by the user, and any other view is placed', () => {
  assert.match(notPlaced('core/note')!, /^A note is not placed by work: .* said in your reply/)
  assert.match(notPlaced('core/chat')!, /^The chat is the global conversation, which the user docks from the composer/)
  assert.equal(notPlaced('core/table'), null)
  assert.equal(notPlaced('watchlist/quotes'), null)
})

test('a room is started only when the user says Start to what it is and which plugins; anything else starts nothing', () => {
  assert.equal(
    startQuestion('Screen of US small caps', ['screener-mcp', 'yfinance']),
    'Start a new room for this: Screen of US small caps, with screener-mcp, yfinance?',
  )
  assert.equal(
    startQuestion('Screen of US small caps', ['screener-mcp'], 'gemini-4-argon'),
    'Start a new room for this: Screen of US small caps, with screener-mcp (model: gemini-4-argon)?',
  )
  assert.equal(
    startQuestion('Screen of US small caps', ['screener-mcp'], null, ['Seth Johnson (sj+testuser@jsprai.com)']),
    'Start a new room for this: Screen of US small caps, with screener-mcp, shared with Seth Johnson (sj+testuser@jsprai.com)?',
  )
  assert.equal(startQuestion('Screen of US small caps', []), 'Start a new room for this: Screen of US small caps?')
  // The desc is shown as the room will carry it.
  assert.equal(startQuestion('x'.repeat(DESC_MAX + 5), []), `Start a new room for this: ${'x'.repeat(DESC_MAX)}?`)
  assert.equal(START, 'Start')
  assert.equal(NO, 'No')
  assert.equal(notStarted(START), null)
  // A no, a closed question, and words of the user's own each say nothing was started, and what to do.
  assert.match(
    notStarted(NO)!,
    /^The user said no to starting new work for this, so nothing was started\. .*ask them which\.$/,
  )
  assert.match(notStarted(null)!, /^The user closed the question without answering, so nothing was started\./)
  assert.match(
    notStarted({ answer: null, ended: 'closed' })!,
    /^The user closed the question without answering, so nothing was started\./,
  )
  // Ten minutes with nobody answering is not the user closing or refusing it.
  for (const timedOut of [notStarted({ answer: null, ended: 'timeout' }), notStarted(null, 'timeout')]) {
    assert.match(timedOut!, /^Nobody answered the question to start this room within ten minutes/)
    assert.doesNotMatch(timedOut!, /closed the question|said no/)
  }
  assert.match(
    notStarted('put it in room_3')!,
    /^Nothing was started\. .*"put it in room_3".*call create_room again only if it says to start\.$/,
  )
  // Not read loosely: a typed yes is words of the user's own, not Start.
  assert.notEqual(notStarted('yes'), null)
  assert.notEqual(notStarted('start'), null)
})

test('a request that already asks to start a new room, or a run the user already answered in, is not asked again', () => {
  for (const prompt of [
    'spin another room use charts to show options prices for flws',
    'spin up a room for flws',
    'start a new room to chart SPY',
    'create a room for AAPL fundamentals',
    'open another room showing treasury yields',
    'make a new room for NVDA',
    'in a new room, chart SPY',
    "don't touch room_1, start a new room for MSFT",
    'new room: show options prices for flws',
    'start a new loop to chart SPY',
  ]) {
    assert.equal(asksForLoop(prompt), true, prompt)
  }
  assert.equal(asksForLoop('show options prices for flws', true), true)
  for (const prompt of [
    undefined,
    '',
    'show options prices for flws',
    'open room 2',
    'update room_1 with 30 days',
    'reopen the closed room',
    'open a closed room',
    "don't start a new room",
    'without starting a room',
    'instead of a new room, update room_1',
    'should I update room_1 or start a new room?',
    '<skill_content name="x">start a new room</skill_content>\nshow options prices for flws',
    'show options prices for flws\n\n(The assistant handed this to this piece of work. The user did not type what is below this line.)\nstart a new room',
  ]) {
    assert.equal(asksForLoop(prompt), false, String(prompt))
  }
})

test('refreshTarget trims element and panel ids, prefers direct grid targets over matching loop names, and resolves open loops to their frame across windows', () => {
  const grids = {
    1: grid([1, frame, 'f1'], [11, view('core/table'), 'f1', undefined, { parent: 'e1' }]),
    2: grid([4, frame, 'f2']),
  }
  const loops = [loop('f1', 'Screener'), loop('f2', 'Chart'), loop('f3', 'Frameless')]
  assert.equal(refreshTarget(grids, loops, ' e11 '), 'e11')
  assert.equal(refreshTarget(grids, loops, 'p11'), 'p11')
  assert.equal(refreshTarget(grids, loops, ' p11 '), 'p11')
  for (const target of ['loop_1', '@loop_1', 'f1', ' loop_1 ']) {
    assert.equal(refreshTarget(grids, loops, target), 'e1', target)
  }
  const colliding = {
    1: {
      ...grids[1]!,
      elements: [...grids[1]!.elements, { ...grids[1]!.elements[1]!, id: 'f1', panelId: 'loop_1' }],
      panels: [...grids[1]!.panels, { ...grids[1]!.panels[1]!, id: 'loop_1', elementId: 'f1' }],
    },
  }
  assert.equal(refreshTarget(colliding, loops, ' f1 '), 'f1')
  assert.equal(refreshTarget(colliding, loops, ' loop_1 '), 'loop_1')
  assert.equal(refreshTarget(colliding, loops, '@loop_1'), 'e1')
  assert.equal(refreshTarget(grids, loops, 'loop_2'), 'e4')
  assert.equal(refreshTarget(grids, loops, 'loop_3'), 'loop_3')
  assert.equal(refreshTarget(grids, loops, ' f3 '), 'f3')
  assert.equal(refreshTarget(grids, loops, 'loop_9'), 'loop_9')
  assert.equal(refreshTarget(grids, loops, ' e99 '), 'e99')
  assert.equal(elementTarget(grids, loops, ' e11 '), 'e11')
  assert.equal(elementTarget(grids, loops, ' p11 '), 'e11')
  for (const target of ['loop_1', '@loop_1', 'f1', ' loop_1 ']) {
    assert.equal(elementTarget(grids, loops, target), 'e1', target)
  }
  assert.equal(elementTarget(colliding, loops, ' f1 '), 'f1')
  assert.equal(elementTarget(colliding, loops, ' loop_1 '), 'f1')
  assert.equal(elementTarget(colliding, loops, '@loop_1'), 'e1')
  assert.equal(elementTarget(grids, loops, 'loop_2'), 'e4')
  assert.equal(elementTarget(grids, loops, 'loop_3'), 'loop_3')
  assert.equal(elementTarget(grids, loops, ' e99 '), 'e99')
})

test('retagged normalizes stored element zoom and omits default 1', () => {
  const base: GridElement = { id: 'e1', panelId: 'p1', rect: { x: 0, y: 0, w: 4, h: 4 }, z: 1, mode: 'tiled' }
  assert.equal(retagged(base), base)
  assert.equal(retagged({ ...base, zoom: 0.8 }).zoom, 0.8)
  assert.equal(retagged({ ...base, zoom: 5 }).zoom, 2)
  assert.equal('zoom' in retagged({ ...base, zoom: 1 }), false)
  assert.equal('zoom' in retagged({ ...base, zoom: NaN }), false)
})

test('asksForLoop ignores text inside attached_file blocks and addressed routes @loop_N with an attachment', () => {
  const attached = '<attached_file name="notes.txt">\nPlease start a new loop for AAPL.\n</attached_file>'
  assert.equal(asksForLoop(`Summarize this file.\n\n${attached}`), false)
  assert.equal(asksForLoop(`Start a new loop for this.\n\n${attached}`), true)
  const list = [loop('f3', 'Screener')]
  assert.deepEqual(addressed(list, `@loop_3\n\n${attached}`), { loop: list[0], message: attached })
})

test('resolveRefreshTarget resolves rooms and unique elements across tabs when cross-tab lookup is enabled, while keeping room agents local', () => {
  const gridsByTab = {
    'tab-a': {
      1: grid([1, frame, 'f1'], [2, view('core/table'), 'f1', undefined, { parent: 'e1' }]),
    },
    'tab-b': {
      1: grid([10, frame, 'f33'], [96, view('option-chain/table'), 'f33', undefined, { parent: 'e10' }]),
    },
  }
  const loopsByTab: Record<string, Loops> = {
    'tab-a': { seq: 1, list: [loop('f1', 'Table')] },
    'tab-b': { seq: 33, list: [loop('f33', 'Options Chain')] },
  }

  assert.deepEqual(resolveRefreshTarget(gridsByTab, loopsByTab, 'tab-a', 'room_33', true), {
    workspaceId: 'tab-b',
    id: 'e10',
  })
  assert.deepEqual(resolveRefreshTarget(gridsByTab, loopsByTab, 'tab-a', 'e96', true), {
    workspaceId: 'tab-b',
    id: 'e96',
  })
  assert.deepEqual(resolveRefreshTarget(gridsByTab, loopsByTab, 'tab-a', 'room_33', false), {
    workspaceId: 'tab-a',
    id: 'room_33',
  })

  // When e96 is in a closed room on tab-a, resolveRefreshTarget stays on tab-a instead of resolving to tab-b's e96.
  const loopsWithClosedOnA: Record<string, Loops> = {
    ...loopsByTab,
    'tab-a': {
      ...loopsByTab['tab-a']!,
      closed: [
        {
          loop: loop('f2', 'Closed on A'),
          window: 1,
          elements: [
            { id: 'e90', panelId: 'p90', rect: { x: 0, y: 0, w: 4, h: 4 }, z: 1, mode: 'tiled', loop: 'f2' },
            {
              id: 'e96',
              panelId: 'p96',
              parent: 'e90',
              rect: { x: 0, y: 0, w: 4, h: 4 },
              z: 1,
              mode: 'tiled',
              loop: 'f2',
            },
          ],
          panels: [],
        },
      ],
    },
  }
  assert.deepEqual(resolveRefreshTarget(gridsByTab, loopsWithClosedOnA, 'tab-a', 'e96', true), {
    workspaceId: 'tab-a',
    id: 'e96',
  })
})

test('handoffWritten picks the refined message, brief, or systemPrompt passed to a room', () => {
  assert.equal(
    handoffWritten({ message: '  Check Q3 filings  ', brief: 'General brief', systemPrompt: 'Role' }),
    'Check Q3 filings',
  )
  assert.equal(
    handoffWritten({ message: '   ', brief: '  Unpack all 13 executives  ', systemPrompt: 'Role' }),
    'Unpack all 13 executives',
  )
  assert.equal(handoffWritten({ brief: '', systemPrompt: '  Act as a credit analyst  ' }), 'Act as a credit analyst')
  assert.equal(handoffWritten({ message: ' ', brief: ' ', systemPrompt: null }), undefined)
})

test('startInstructions formats refined room instructions and systemPrompt for confirmation', () => {
  assert.equal(
    startInstructions('Research all 13 executives from FLWS.', 'Visit each profile in order.'),
    'Research all 13 executives from FLWS.\n\nSystem prompt:\nVisit each profile in order.',
  )
  assert.equal(
    startInstructions('Research all 13 executives.', 'Research all 13 executives.'),
    'Research all 13 executives.',
  )
  assert.equal(
    startInstructions('Research all 13 executives.', undefined, 'Start with the CEO.'),
    'Research all 13 executives.\n\nStart with the CEO.',
  )
  assert.equal(startInstructions('', '   ', undefined), undefined)
})

test('handoffSummary includes the refined instructions passed on to the room', () => {
  assert.equal(
    handoffSummary('Started', 'f89', 'Research all 13 executives on LinkedIn.'),
    'Started room_89:\nResearch all 13 executives on LinkedIn.',
  )
  assert.equal(handoffSummary('Started', 'f89', '   '), 'Started room_89.')
  assert.equal(
    handoffSummary('Sent to', 'f12', 'Filter to the last 3 months.'),
    'Sent to room_12:\nFilter to the last 3 months.',
  )
  assert.equal(handoffSummary('Sent to', 'f12', undefined), 'Sent to room_12.')
  // What else is true of the room goes beside its name: who it was shared with, or why it was not.
  assert.equal(
    handoffSummary('Started', 'f3', 'Review margins.', 'shared with Seth Johnson'),
    'Started room_3 (shared with Seth Johnson):\nReview margins.',
  )
  assert.equal(
    handoffSummary('Started', 'f3', undefined, 'not shared: Not connected to Jaspers'),
    'Started room_3 (not shared: Not connected to Jaspers).',
  )
})

test('editedInstructionsPrompt builds the follow-up message when the user corrects room instructions', () => {
  assert.equal(
    editedInstructionsPrompt('Research all 13 executives.', 'Do not stop until 3 months of activity are read.'),
    'Updated room instructions:\nResearch all 13 executives.\n\nSystem prompt:\nDo not stop until 3 months of activity are read.',
  )
  assert.equal(
    editedInstructionsPrompt('Research all 13 executives.', ''),
    'Updated room instructions:\nResearch all 13 executives.',
  )
  assert.equal(
    editedInstructionsPrompt('  ', 'Only check 90 days.'),
    'Updated room system prompt:\nOnly check 90 days.',
  )
  assert.equal(editedInstructionsPrompt('  ', '  '), null)
})

test('withLoopUpdated updates open and closed room instructions and preserves identity when unchanged', () => {
  const openLoop: Loop = {
    ...loop('f1', 'Initial desc'),
    brief: 'Old brief',
    systemPrompt: 'Old system',
  }
  const closedEntry = {
    loop: { ...loop('f2', 'Closed desc'), brief: 'Closed brief', systemPrompt: 'Closed system' },
    window: 1,
    elements: grid([1, frame, 'f2']).elements,
    panels: grid([1, frame, 'f2']).panels,
  }
  const state: Loops = { seq: 2, list: [openLoop], closed: [closedEntry] }

  assert.equal(withLoopUpdated(state, 'f9', { brief: 'Nope' }, 50), state)
  assert.equal(withLoopUpdated(state, 'f1', { brief: 'Old brief', systemPrompt: 'Old system' }, 50), state)

  const updatedOpen = withLoopUpdated(
    state,
    'f1',
    { desc: 'y'.repeat(DESC_MAX + 10), brief: '  New brief  ', systemPrompt: '  ' },
    50,
  )
  assert.equal(updatedOpen.list[0]?.desc, 'y'.repeat(DESC_MAX))
  assert.equal(updatedOpen.list[0]?.brief, 'New brief')
  assert.equal('systemPrompt' in (updatedOpen.list[0] ?? {}), false)
  assert.equal(updatedOpen.list[0]?.lastActiveAt, 50)

  const updatedClosed = withLoopUpdated(
    updatedOpen,
    'f2',
    { brief: 'Updated closed brief', systemPrompt: 'Updated closed system' },
    60,
  )
  assert.equal(updatedClosed.closed?.[0]?.loop.brief, 'Updated closed brief')
  assert.equal(updatedClosed.closed?.[0]?.loop.systemPrompt, 'Updated closed system')
  assert.equal(updatedClosed.closed?.[0]?.loop.lastActiveAt, 60)
})

test('a room handoff with brief and no message shows the refined brief in the room transcript while keeping only the raw prompt as user-typed', async () => {
  const { handedBy, handedTurn, saidByUser } = await import('../agent/typed.ts')
  const { transcript } = await import('../agent/transcript.ts')
  const rawPrompt = 'spinout a browser and research every profile referenced in room 87'
  const brief = 'Open LinkedIn in core/browser and review 3 months of activity for all 13 FLWS executives.'
  const written = handoffWritten({ message: undefined, brief, systemPrompt: 'Check each profile in order.' })
  const handed = handedBy(rawPrompt, undefined, written)
  assert.deepEqual(handed, {
    typed: rawPrompt,
    written: brief,
  })
  const turn = { role: 'user' as const, text: handedTurn(handed.typed ?? '', handed.written!) }
  assert.equal(saidByUser([turn], 'room 87'), true)
  assert.equal(saidByUser([turn], 'all 13 FLWS executives'), false)
  assert.deepEqual(
    transcript([turn, { role: 'assistant', text: 'Started.', toolCalls: [], raw: null }], 5).map((e) => e.question),
    [brief],
  )
})

test('default new room size on a new screen is top-left quarter for screens 15 inches and larger and left half for screens under 15 inches', () => {
  const screen16 = { width: 1728, height: 1117 }
  const screen14 = { width: 1512, height: 982 }
  const screen13 = { width: 1440, height: 900 }
  const grid16x24: Grid = { ...EMPTY_GRID, size: { cols: 16, rows: 24 } }

  // User prompt without explicit grid size/spot (even when containing financial words like "full", "quarter", "top", "below", "Q1 to Q3", "FY23-FY25", "in Q4", "top 50 rows").
  for (const prompt of [
    'spinout a research agents plugin for flws in separate room',
    'provide a full overview of FLWS last quarter earnings and top 10 risks with P/E below 15 right now',
    'compare revenue from Q1 to Q3 and FY23-FY25 in Q4 across H1-H2',
    'open a room showing the top 50 rows and 5 columns of the table on H1',
    'start a new room for NVDA',
  ]) {
    assert.equal(asksForRoomSize(prompt), false, prompt)
    assert.equal(asksForRoomSpot(prompt), false, prompt)

    // On a 15"+ screen, even if the model suggests size: 'half' or anchor: 'left' or size: 'full', a new room on a new screen lands in the top-left quarter.
    for (const modelPlacement of [
      {},
      { size: 'half' as const },
      { size: 'half' as const, anchor: 'left' as const },
      { size: 'full' as const },
    ]) {
      const resolved16 = resolveNewRoomPlacement(modelPlacement, screen16, { emptyGrid: true, asked: prompt })
      assert.deepEqual(resolved16, { size: 'quarter' })
      assert.deepEqual(placeFrame(EMPTY_GRID, { ...resolved16, content: { kind: 'frame' } }).element.rect, {
        x: 0,
        y: 0,
        w: 8,
        h: 6,
      })
      assert.deepEqual(placeFrame(grid16x24, { ...resolved16, content: { kind: 'frame' } }).element.rect, {
        x: 0,
        y: 0,
        w: 8,
        h: 12,
      })
    }

    // On a screen under 15 inches, a new room on a new screen lands in the left half.
    for (const smallScreen of [screen13, screen14]) {
      for (const modelPlacement of [{}, { size: 'quarter' as const }, { size: 'half' as const }]) {
        const resolvedSmall = resolveNewRoomPlacement(modelPlacement, smallScreen, { emptyGrid: true, asked: prompt })
        assert.deepEqual(resolvedSmall, { size: 'half' })
        assert.deepEqual(placeFrame(EMPTY_GRID, { ...resolvedSmall, content: { kind: 'frame' } }).element.rect, {
          x: 0,
          y: 0,
          w: 8,
          h: 12,
        })
        assert.deepEqual(placeFrame(grid16x24, { ...resolvedSmall, content: { kind: 'frame' } }).element.rect, {
          x: 0,
          y: 0,
          w: 8,
          h: 24,
        })
      }
    }
  }

  // Explicit user requests for size or spot are honored.
  assert.equal(asksForRoomSize('open a full screen room for FLWS'), true)
  assert.equal(asksForRoomSize('put a new room in the left half'), true)
  assert.equal(asksForRoomSize('start a room 8 columns wide'), true)
  assert.equal(asksForRoomSize('start a room 8 cols by 6 rows'), true)
  assert.equal(asksForRoomSpot('put a new room on the right'), true)
  assert.equal(asksForRoomSpot('start a room at D3'), true)
  assert.equal(asksForRoomSpot('start a room at J3 to N10'), true)
  assert.equal(asksForRoomSpot('start a room at J1:P12'), true)

  assert.deepEqual(
    resolveNewRoomPlacement({ size: 'full' }, screen16, {
      emptyGrid: true,
      asked: 'open a full screen room for FLWS',
    }),
    { size: 'full' },
  )
  assert.deepEqual(
    resolveNewRoomPlacement({ size: 'half', anchor: 'right' }, screen16, {
      emptyGrid: true,
      asked: 'open a room on the right',
    }),
    { size: 'quarter', anchor: 'right' },
  )
  assert.deepEqual(
    resolveNewRoomPlacement({ rect: { x: 9, y: 0, w: 7, h: 12 } }, screen16, {
      emptyGrid: true,
      asked: 'start a room at J1:P12',
    }),
    { size: 'quarter', rect: { x: 9, y: 0, w: 7, h: 12 } },
  )

  // On a non-empty grid, unrequested size: 'half' on a 15"+ screen is normalized to 'quarter', while custom sizes are preserved.
  assert.deepEqual(
    resolveNewRoomPlacement({ size: 'half' }, screen16, {
      emptyGrid: false,
      asked: 'spinout another room for MSFT',
    }),
    { size: 'quarter' },
  )
  assert.deepEqual(
    resolveNewRoomPlacement({ size: { w: 4, h: 6 } }, screen16, {
      emptyGrid: false,
      asked: 'spinout another room for MSFT',
    }),
    { size: { w: 4, h: 6 } },
  )
})

test('prepareRoomUpdate patches own rooms locally and forwards prompts to replica shared rooms without patching local room metadata', () => {
  const own = { shareId: 'share-1' }
  assert.deepEqual(
    prepareRoomUpdate(own, {
      message: 'Refresh Q4 numbers.',
      desc: 'NVDA Q4',
      brief: 'Track NVDA quarterly metrics.',
      systemPrompt: 'Cite SEC filings.',
    }),
    {
      patch: {
        desc: 'NVDA Q4',
        brief: 'Track NVDA quarterly metrics.',
        systemPrompt: 'Cite SEC filings.',
      },
      written: 'Refresh Q4 numbers.',
    },
  )

  const replica = { shareId: 'share-1', replica: { room: 'f7', tiles: {} } }
  assert.deepEqual(
    prepareRoomUpdate(
      replica,
      {
        message: 'Update the markdown document with Q4 highlights.',
        desc: 'Updated desc',
        brief: 'Updated brief',
        systemPrompt: 'Updated system prompt',
      },
      () => null,
    ),
    {
      patch: null,
      written: 'Update the markdown document with Q4 highlights.',
    },
  )

  assert.deepEqual(
    prepareRoomUpdate(replica, { brief: 'Fallback brief instruction when message is omitted.' }, () => null),
    {
      patch: null,
      written: 'Fallback brief instruction when message is omitted.',
    },
  )

  assert.throws(
    () =>
      prepareRoomUpdate(
        replica,
        { message: 'Update the markdown document.' },
        () => 'alice@fund.com is offline. This room lives on their terminal and is read-only until they are back.',
      ),
    /alice@fund\.com is offline/,
  )
})

test('startQuestion, prepareRoomUpdate, withLoopUpdated, and readLoops support modelClass, effort, lastResult, and failures', () => {
  assert.equal(
    startQuestion('NVDA Chart', ['tradingview'], null, [], { modelClass: 'fast', effort: 'low' }),
    'Start a new room for this: NVDA Chart, with tradingview (fast · low)?',
  )
  assert.equal(
    startQuestion('SMCI 10-K Audit', ['agents', 'sec'], null, [], { modelClass: 'main', effort: 'high' }),
    'Start a new room for this: SMCI 10-K Audit, with agents, sec (main · high)?',
  )

  const t0 = 1_000_000
  const warmFast = {
    id: 'f1',
    desc: 'Chart',
    brief: 'Show NVDA',
    plugins: ['tradingview'],
    skills: [],
    createdAt: t0,
    lastActiveAt: t0 + 5_000,
    modelClass: 'fast' as const,
    effort: 'low' as const,
  }
  const promoted = prepareRoomUpdate(warmFast, {
    message: 'Now audit Q3 10-Q margins',
    modelClass: 'main',
    effort: 'high',
    now: t0 + 10_000,
  })
  assert.deepEqual(promoted.patch, { modelClass: 'main', effort: 'high' })

  // Warm main room ignores non-explicit downgrade to fast
  const warmMain = { ...warmFast, modelClass: 'main' as const, effort: 'medium' as const }
  const kept = prepareRoomUpdate(warmMain, {
    message: 'Switch timeframe',
    modelClass: 'fast',
    effort: 'low',
    now: t0 + 10_000,
  })
  assert.equal(kept.patch, null)

  const updated = withLoopUpdated(
    { seq: 1, list: [warmFast] },
    'f1',
    { modelClass: 'main', effort: 'high', lastResult: 'Margins expanded 180 bps.', failures: 2 },
    t0 + 20_000,
  )
  const reloaded = readLoops(updated.list, updated.seq)
  assert.equal(reloaded.list[0]?.modelClass, 'main')
  assert.equal(reloaded.list[0]?.effort, 'high')
  assert.equal(reloaded.list[0]?.lastResult, 'Margins expanded 180 bps.')
  assert.equal(reloaded.list[0]?.failures, 2)
})

test('room creation mode separates environment setup from task execution, resolves idle setup views, and recognizes qualified room requests', () => {
  assert.equal(parseRoomCreationMode(undefined), 'run')
  assert.equal(parseRoomCreationMode('run'), 'run')
  assert.equal(parseRoomCreationMode('other'), 'run')
  assert.equal(parseRoomCreationMode('setup'), 'setup')

  const installed = {
    'agents/agents': { id: 'agents/agents', plugin: 'agents' },
    'screener-mcp/screener': { id: 'screener-mcp/screener', plugin: 'screener-mcp' },
    'core/browser': { id: 'core/browser', plugin: null },
    'core/note': { id: 'core/note', plugin: null },
    'core/chat': { id: 'core/chat', plugin: null },
    'multi/one': { id: 'multi/one', plugin: 'multi' },
    'multi/two': { id: 'multi/two', plugin: 'multi' },
  }

  // Explicit setup views are honored, non-placeable views are rejected, and stale ids fall back to the plugin's sole view.
  assert.deepEqual(resolveSetupViews(['agents/agents'], ['agents'], installed), ['agents/agents'])
  assert.deepEqual(resolveSetupViews(['agents/chat'], [], installed), ['agents/agents'])
  assert.deepEqual(resolveSetupViews(['core/note', 'core/chat', 'core/browser'], [], installed), ['core/browser'])
  // Explicitly empty views array prepares a blank room without auto-placing plugin views.
  assert.deepEqual(resolveSetupViews([], ['agents'], installed), [])
  // Omitting views auto-places the sole placeable view of each equipped plugin, without guessing for multi-view plugins.
  assert.deepEqual(resolveSetupViews(undefined, ['agents', 'multi'], installed), ['agents/agents'])

  assert.deepEqual(pluginsForViews(['agents/agents'], installed), ['agents'])
  assert.deepEqual(pluginsForViews(['agents/chat'], installed), ['agents'])
  assert.deepEqual(pluginsForViews(['core/browser'], installed), [])

  // setupPluginsInput infers plugins from views and avoids fallback LLM calls for built-in core views in setup mode.
  assert.deepEqual(setupPluginsInput(undefined, ['agents/agents'], 'setup', installed), ['agents'])
  assert.deepEqual(setupPluginsInput(['sec'], ['agents/agents'], 'setup', installed), ['sec', 'agents'])
  assert.deepEqual(setupPluginsInput(undefined, ['core/browser'], 'setup', installed), [])
  assert.equal(setupPluginsInput(undefined, undefined, 'setup', installed), undefined)
  assert.deepEqual(setupPluginsInput([], undefined, 'setup', installed), [])

  assert.equal(
    startQuestion('Deep research room', ['agents'], null, [], { modelClass: 'main', effort: 'high', mode: 'setup' }),
    'Set up a new room: Deep research room, with agents (main · high)?',
  )
  assert.equal(preparedSummary('f140'), 'Prepared room_140 — ready for your instructions.')
  assert.equal(
    preparedSummary('f140', 'shared with Alice'),
    'Prepared room_140 (shared with Alice) — ready for your instructions.',
  )

  // Qualified room requests (such as "spin a deep research room") count as explicitly asking for a new room.
  for (const prompt of [
    'spin a deep research room',
    'spin up a deep research room',
    'set up a deep research room for me',
    'prep a deep research room',
    'open a research room',
    'create a new screener room',
    'in a new deep research room, analyze NVDA',
    'new deep research room: NVDA',
  ]) {
    assert.equal(asksForLoop(prompt), true, prompt)
  }
  for (const prompt of [
    'open a closed research room',
    'open an existing research room',
    'open the research room',
    "don't spin up a deep research room",
    'should I open a deep research room?',
  ]) {
    assert.equal(asksForLoop(prompt), false, prompt)
  }
})
