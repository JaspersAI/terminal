import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentEvent } from '../../../shared/agent/agent.ts'
import { CENTRAL_CHAT } from '../../../shared/agent/history.ts'
import {
  answered,
  awayOn,
  beginAsk,
  centralActiveLine,
  centralHeard,
  centralSeeded,
  centralSettled,
  dismissed,
  failed,
  heard,
  over,
  sent,
  shownOn,
  trailOf,
  without,
  workingOn,
  type LiveExchange,
} from './live.ts'

const start = (runId: string, ask?: string): AgentEvent => ({
  kind: 'start',
  runId,
  origin: 'user',
  workspaceId: 'w1',
  label: '',
  ...(ask === undefined ? {} : { ask }),
})

/** Two requests sent a moment apart, both begun. */
function two(): LiveExchange[] {
  let list = sent([], 'a', 'w1', 'first')
  list = heard(list, start('run1', 'a'))
  list = sent(list, 'b', 'w1', 'second')
  return heard(list, start('run2', 'b'))
}

test('a second request joins the first while it is still working', () => {
  const list = two()
  assert.deepEqual(
    list.map((one) => [one.question, one.runId, one.working]),
    [
      ['first', 'run1', true],
      ['second', 'run2', true],
    ],
  )
})

test("each run's events land on its own exchange, whatever order they come in", () => {
  let list = two()
  list = heard(list, { kind: 'round', runId: 'run2', round: 1 })
  list = heard(list, { kind: 'tool', runId: 'run1', name: 'get', summary: 'get: panels' })
  list = heard(list, { kind: 'text', runId: 'run2', delta: 'Hel' })
  list = heard(list, { kind: 'text', runId: 'run2', delta: 'lo' })
  assert.deepEqual(list[0]?.steps, ['get: panels'])
  assert.equal(list[0]?.answer, null)
  assert.deepEqual(list[1]?.steps, [])
  assert.equal(list[1]?.answer, 'Hello')
})

test('what a run said before its calls stays in its trail, where it was said, for as long as it works', () => {
  let list = two()
  list = heard(list, { kind: 'round', runId: 'run1', round: 1 })
  list = heard(list, { kind: 'text', runId: 'run1', delta: '**162** \u2014 still over the limit.' })
  assert.equal(list[0]?.answer, '**162** \u2014 still over the limit.')
  // The reply ended in calls: its words are a step now, ahead of the calls, and the reply starts over.
  list = heard(list, { kind: 'said', runId: 'run1', text: '**162** \u2014 still over the limit.\n' })
  assert.equal(list[0]?.answer, null)
  assert.deepEqual(list[0]?.steps, ['162 \u2014 still over the limit.'])
  list = heard(list, { kind: 'tool', runId: 'run1', name: 'run_source', summary: 'screener screen companies' })
  list = heard(list, { kind: 'round', runId: 'run1', round: 2 })
  assert.deepEqual(list[0]?.steps, ['162 \u2014 still over the limit.', 'screener screen companies'])
  // Said again in a later round, it is said again: these are the model's words, not a status.
  list = heard(list, { kind: 'said', runId: 'run1', text: 'Tightening.' })
  list = heard(list, { kind: 'said', runId: 'run1', text: 'Tightening.' })
  assert.deepEqual(list[0]?.steps.slice(-2), ['Tightening.', 'Tightening.'])
  // Nothing but space is no step, and another run's words are not this one's.
  const quiet = heard(list, { kind: 'said', runId: 'run1', text: ' \n' })
  assert.deepEqual(quiet[0]?.steps, list[0]?.steps)
  assert.equal(heard(list, { kind: 'said', runId: 'run9', text: 'x' }), list)
})

test('a round asked again starts the reply over and keeps the trail', () => {
  let list = two()
  list = heard(list, { kind: 'text', runId: 'run1', delta: 'Let me look.' })
  list = heard(list, { kind: 'tool', runId: 'run1', name: 'get', summary: 'get: panels' })
  list = heard(list, { kind: 'round', runId: 'run1', round: 2 })
  assert.equal(list[0]?.answer, null)
  assert.deepEqual(list[0]?.steps, ['get: panels'])
})

test("a run this window did not send changes nothing, and neither does a run's end", () => {
  const list = two()
  assert.equal(heard(list, start('run9')), list)
  assert.equal(heard(list, start('run9', 'someone-else')), list)
  assert.equal(heard(list, { kind: 'tool', runId: 'run9', name: 'get', summary: 'get: tasks' }), list)
  assert.equal(heard(list, { kind: 'done', runId: 'run1', text: 'x' }), list)
  // Nor does a line the trail already ends on.
  const stepped = heard(list, { kind: 'status', runId: 'run1', line: 'Waiting to try again' })
  assert.equal(heard(stepped, { kind: 'status', runId: 'run1', line: 'Waiting to try again' }), stepped)
})

test('what its model is thinking is the last a working run says, and gives way to what it then says or does', () => {
  let list = two()
  assert.equal(list[0]?.thinking, null)
  list = heard(list, { kind: 'round', runId: 'run1', round: 1 })
  assert.equal(list[0]?.thinking, 'Thinking')
  // Asked again, nothing changes, so nothing is drawn.
  assert.equal(heard(list, { kind: 'round', runId: 'run1', round: 1 }), list)
  list = heard(list, { kind: 'thinking', runId: 'run1', line: 'The guide lists the fields.' })
  list = heard(list, { kind: 'thinking', runId: 'run1', line: 'Margins are fractions.' })
  // One line, the newest thought, and no step: the trail is what it said and did.
  assert.equal(list[0]?.thinking, 'Margins are fractions.')
  assert.deepEqual(list[0]?.steps, [])
  // Its words arriving leave the line where it is until the reply is whole.
  list = heard(list, { kind: 'text', runId: 'run1', delta: 'Tightening.' })
  assert.equal(list[0]?.thinking, 'Margins are fractions.')
  list = heard(list, { kind: 'said', runId: 'run1', text: 'Tightening.' })
  assert.equal(list[0]?.thinking, null)
  list = heard(list, { kind: 'tool', runId: 'run1', name: 'run_source', summary: 'screener screen companies' })
  assert.deepEqual([list[0]?.thinking, list[0]?.steps], [null, ['Tightening.', 'screener screen companies']])
  // The calls are answered and it is asked again: it is thinking, whatever the last call was.
  list = heard(list, { kind: 'round', runId: 'run1', round: 2 })
  assert.deepEqual([list[0]?.thinking, list[0]?.steps], ['Thinking', ['Tightening.', 'screener screen companies']])
  // Another run's thinking is not this one's, and a run that is over thinks nothing.
  assert.equal(list[1]?.thinking, null)
  assert.equal(answered(list, 'a', 'Done.').find((one) => one.ask === 'a')?.thinking, null)
  assert.equal(failed(list, 'a', 'No.').find((one) => one.ask === 'a')?.thinking, null)
})

test('the second can finish first, and the first is still working', () => {
  let list = two()
  list = heard(list, { kind: 'citations', runId: 'run2', citations: [{ id: 's1', title: 'A source' }] })
  list = answered(list, 'b', 'Second is done.')
  assert.equal(list[1]?.working, false)
  assert.equal(list[1]?.answer, 'Second is done.')
  assert.equal(list[1]?.citations.length, 1)
  assert.equal(list[0]?.working, true)
  assert.equal(workingOn(list, 'w1'), true)
  assert.deepEqual([...over(list)], ['b'])
})

test('a request that ends goes under the ones that ended before it, answered or failed', () => {
  let list = answered(two(), 'b', 'Second is done.')
  list = answered(list, 'a', 'First is done.')
  assert.deepEqual(
    list.map((one) => [one.ask, one.answer]),
    [
      ['b', 'Second is done.'],
      ['a', 'First is done.'],
    ],
  )
  const failing = failed(answered(two(), 'b', 'Second is done.'), 'a', 'No key.')
  assert.deepEqual(
    failing.map((one) => [one.ask, one.error]),
    [
      ['b', null],
      ['a', 'No key.'],
    ],
  )
  // A request nobody here sent changes nothing.
  assert.equal(answered(list, 'z', 'x'), list)
  assert.equal(failed(list, 'z', 'x'), list)
})

test('a request that ends stays where it is with nothing over under it, and nothing still working moves', () => {
  // The first sent ends first: it is already above the one still working.
  const inOrder = answered(two(), 'a', 'First is done.')
  assert.deepEqual(
    inOrder.map((one) => [one.ask, one.working]),
    [
      ['a', false],
      ['b', true],
    ],
  )
  // Three sent, the second ends, then the first: the first goes under the second, above the third.
  let list = sent(two(), 'c', 'w1', 'third')
  list = answered(list, 'b', 'Second is done.')
  list = answered(list, 'a', 'First is done.')
  assert.deepEqual(
    list.map((one) => [one.ask, one.working]),
    [
      ['b', false],
      ['a', false],
      ['c', true],
    ],
  )
})

test('a stopped run goes, and a failed one stays with why and clears any partial streamed reply', () => {
  let list = two()
  list = answered(list, 'a', '')
  assert.deepEqual(
    list.map((one) => one.ask),
    ['b'],
  )
  list = heard(list, { kind: 'text', runId: 'run2', delta: 'Partial pre-tool announcement before failure.' })
  list = heard(list, { kind: 'citations', runId: 'run2', citations: [{ id: 's1', title: 'Source' }] })
  assert.equal(list[0]?.answer, 'Partial pre-tool announcement before failure.')
  list = failed(list, 'b', 'No key.')
  assert.equal(list[0]?.answer, null)
  assert.deepEqual(list[0]?.citations, [])
  assert.equal(list[0]?.error, 'No key.')
  assert.equal(list[0]?.working, false)
  assert.equal(workingOn(list, 'w1'), false)
})

// The reply comes back from the request and its pieces come as events, on two channels: the last
// piece can arrive after the whole reply has landed, and must not be written a second time.
test('a piece of the reply heard after the run is over changes nothing, and its sources still land', () => {
  let list = two()
  list = heard(list, { kind: 'text', runId: 'run1', delta: 'Ye' })
  list = answered(list, 'a', 'Yes.')
  const late = heard(list, { kind: 'text', runId: 'run1', delta: 's.' })
  assert.equal(late, list)
  assert.equal(late.find((one) => one.ask === 'a')?.answer, 'Yes.')
  const cited = heard(late, { kind: 'citations', runId: 'run1', citations: [{ id: 's1', title: 'Source' }] })
  assert.deepEqual(cited.find((one) => one.ask === 'a')?.citations, [{ id: 's1', title: 'Source' }])

  list = heard(cited, { kind: 'text', runId: 'run2', delta: 'Partial' })
  list = failed(list, 'b', 'No key.')
  const after = heard(list, { kind: 'text', runId: 'run2', delta: ' more' })
  assert.equal(after.find((one) => one.ask === 'b')?.answer, null)
})

test('dismissing the box lets go of what is over and hides what still works, until its reply lands', () => {
  let list = two()
  list = answered(list, 'b', 'Second is done.')
  list = dismissed(list, 'w1')
  assert.deepEqual(
    list.map((one) => [one.ask, one.hidden]),
    [['a', true]],
  )
  assert.deepEqual(shownOn(list, 'w1'), [])
  assert.equal(workingOn(list, 'w1'), true)
  // Dismissing again changes nothing.
  assert.equal(dismissed(list, 'w1'), list)
  list = answered(list, 'a', 'First is done.')
  assert.equal(shownOn(list, 'w1').length, 1)
})

test('what works on under a dismissed box is there for the conversation to show, and a request sent brings it back', () => {
  let list = sent(two(), 'c', 'w2', 'elsewhere')
  list = answered(list, 'b', 'Second is done.')
  assert.deepEqual(awayOn(list, 'w1'), [])
  list = dismissed(dismissed(list, 'w1'), 'w2')
  // Out of the box, still working, and its workspace's alone.
  assert.deepEqual(shownOn(list, 'w1'), [])
  assert.deepEqual(
    awayOn(list, 'w1').map((one) => [one.ask, one.working]),
    [['a', true]],
  )
  assert.deepEqual(
    awayOn(list, 'w2').map((one) => one.ask),
    ['c'],
  )
  // A request sent brings the box up, with what was working beside the new one.
  const joined = sent(list, 'd', 'w1', 'fourth')
  assert.deepEqual(
    shownOn(joined, 'w1').map((one) => one.ask),
    ['a', 'd'],
  )
  assert.deepEqual(awayOn(joined, 'w1'), [])
  assert.deepEqual(shownOn(joined, 'w2'), [])
  // Its own reply brings it back too, and it is no longer away.
  const landed = answered(list, 'a', 'First is done.')
  assert.deepEqual(awayOn(landed, 'w1'), [])
  assert.equal(shownOn(landed, 'w1').length, 1)
})

test('a workspace shows its own requests, and dismissing one leaves the other alone', () => {
  let list = two()
  list = sent(list, 'c', 'w2', 'elsewhere')
  assert.deepEqual(
    shownOn(list, 'w2').map((one) => one.ask),
    ['c'],
  )
  list = dismissed(list, 'w2')
  assert.equal(shownOn(list, 'w1').length, 2)
  assert.equal(workingOn(list, 'w2'), true)
})

test('what the log now holds leaves the list', () => {
  let list = two()
  list = answered(list, 'b', 'Second is done.')
  const done = over(list)
  assert.deepEqual(
    without(list, done).map((one) => one.ask),
    ['a'],
  )
  assert.equal(without(list, new Set()), list)
})

test('a run that handed its request over marks its exchange, and no other', () => {
  let list = heard(two(), { kind: 'handed', runId: 'run2' })
  list = answered(list, 'b', 'Started loop_1.')
  assert.deepEqual(
    list.map((one) => [one.question, one.handed, one.working]),
    [
      ['first', false, true],
      ['second', true, false],
    ],
  )
  // Said again, it changes nothing.
  assert.equal(heard(list, { kind: 'handed', runId: 'run2' }), list)
})

test('trailOf keeps the active step or thought visible while working and folds completed steps into a summary log', () => {
  assert.deepEqual(trailOf([], null, true, null), {
    folded: [],
    summary: null,
    active: { text: 'Thinking', thought: true },
  })
  assert.deepEqual(trailOf(['get: panels'], null, true, null), {
    folded: [],
    summary: null,
    active: { text: 'get: panels', thought: false },
  })
  assert.deepEqual(trailOf(['get: panels', 'query: the store'], null, true, null), {
    folded: ['get: panels'],
    summary: '1 step',
    active: { text: 'query: the store', thought: false },
  })
  assert.deepEqual(trailOf(['get: panels', 'query: the store'], 'Checking margins.', true, null), {
    folded: ['get: panels', 'query: the store'],
    summary: '2 steps',
    active: { text: 'Checking margins.', thought: true },
  })
  assert.deepEqual(trailOf(['get: panels', 'query: the store'], null, false, null), {
    folded: ['get: panels', 'query: the store'],
    summary: '2 steps',
    active: null,
  })
})

test('a sent request with attached_file blocks shows the concise attachment summary in its live question', () => {
  const list = sent([], 'a1', 'w1', 'Summarize this.\n\n<attached_file name="report.pdf">\nFull text\n</attached_file>')
  assert.equal(list[0]?.question, 'Summarize this.\n[Attached: report.pdf]')
})

test('beginAsk puts the new request on screen at once and marks only prior finished requests for removal when history arrives', () => {
  let list = two()
  list = answered(list, 'b', 'Second is done.')
  const begun = beginAsk(list, 'c', 'w1', 'third')
  assert.deepEqual(
    begun.list.map((one) => [one.ask, one.working]),
    [
      ['a', true],
      ['b', false],
      ['c', true],
    ],
  )
  assert.deepEqual([...begun.done], ['b'])
  // When the history read finishes later, it drops `b` and keeps both working requests (`a` and `c`).
  assert.deepEqual(
    without(begun.list, begun.done).map((one) => one.ask),
    ['a', 'c'],
  )
})

test('a follow-up request steered into an active run joins its trail and drops its waiting row', () => {
  let list = sent([], 'a', 'w1', 'Screen for software companies')
  list = heard(list, start('run1', 'a'))
  list = sent(list, 'b', 'w1', 'and focus on the biggest growing ones')
  assert.equal(list.length, 2)

  list = heard(list, {
    kind: 'steered',
    runId: 'run1',
    text: 'and focus on the biggest growing ones',
    ask: 'b',
  })
  assert.equal(list.length, 1)
  assert.equal(list[0]?.ask, 'a')
  assert.deepEqual(list[0]?.steps, ['Added: and focus on the biggest growing ones'])
})

test('answered and failed stamp completion timestamps on finished live exchanges while working exchanges have at null', () => {
  let list = two()
  assert.equal(list[0]?.at, null)
  assert.equal(list[1]?.at, null)
  list = answered(list, 'b', 'Second is done.', 1_700_000_001_000)
  list = failed(list, 'a', 'No key.', 1_700_000_002_000)
  assert.deepEqual(
    list.map((one) => [one.ask, one.at]),
    [
      ['b', 1_700_000_001_000],
      ['a', 1_700_000_002_000],
    ],
  )
})

test('centralHeard tracks Central runs across windows, ignores non-central starts, and settles on done, failed, or stopped', () => {
  // Room and background task starts do not mark Central as working.
  let list: LiveExchange[] = []
  list = centralHeard(list, {
    kind: 'start',
    runId: 'run-room',
    origin: 'user',
    workspaceId: 'w1',
    label: 'f1 ',
    loop: 'f1',
    on: 'e1',
    request: 'room prompt',
  })
  list = centralHeard(list, {
    kind: 'start',
    runId: 'run-task',
    origin: 'task',
    workspaceId: 'w1',
    label: 'task t1',
  })
  assert.equal(list.length, 0)
  assert.equal(workingOn(list, CENTRAL_CHAT), false)

  // A Central run started in another window appears immediately as working.
  list = centralHeard(list, {
    kind: 'start',
    runId: 'run-c1',
    origin: 'user',
    workspaceId: 'w1',
    label: '',
    ask: 'remote-ask',
    central: true,
    request: 'export comparison to md',
  })
  assert.equal(workingOn(list, CENTRAL_CHAT), true)
  assert.equal(list[0]?.question, 'export comparison to md')
  assert.equal(list[0]?.runId, 'run-c1')

  // Stopping removes the running row and unblocks Central.
  list = centralHeard(list, { kind: 'stopped', runId: 'run-c1' })
  assert.equal(list.length, 0)
  assert.equal(workingOn(list, CENTRAL_CHAT), false)

  // Local Central ask attaches runId on start and settles idempotently on done + centralSettled.
  list = sent([], 'local-ask', CENTRAL_CHAT, 'summarize rooms')
  list = centralHeard(list, {
    kind: 'start',
    runId: 'run-c2',
    origin: 'user',
    workspaceId: 'w1',
    label: '',
    ask: 'local-ask',
    central: true,
    request: 'summarize rooms',
  })
  assert.equal(list.length, 1)
  assert.equal(list[0]?.runId, 'run-c2')

  list = centralHeard(list, { kind: 'done', runId: 'run-c2', text: 'All summarized.' }, 1_700_000_010_000)
  assert.equal(workingOn(list, CENTRAL_CHAT), false)
  assert.equal(list[0]?.answer, 'All summarized.')
  assert.equal(list[0]?.at, 1_700_000_010_000)
  // A subsequent centralSettled after the done event is a clean no-op.
  assert.equal(centralSettled(list, 'local-ask', 'All summarized.', null, 1_700_000_020_000), list)

  // Direct commands that never emit start (like /new or @room_N) settle via centralSettled.
  let direct = sent([], 'direct-ask', CENTRAL_CHAT, '/new')
  direct = centralSettled(direct, 'direct-ask', 'Started a new conversation.', null, 1_700_000_030_000)
  assert.equal(workingOn(direct, CENTRAL_CHAT), false)
  assert.equal(direct[0]?.answer, 'Started a new conversation.')
})

test('centralSeeded restores in-flight Central runs on reload without duplicating tracked or ended runs', () => {
  const endedRuns = new Set(['run-ended'])
  const seeded = centralSeeded(
    [],
    [
      { runId: 'run-room', request: 'room task' },
      { runId: 'run-ended', central: true, ask: 'a0', request: 'old task' },
      { runId: 'run-live', central: true, ask: 'a1', request: 'export report' },
    ],
    endedRuns,
  )
  assert.equal(seeded.length, 1)
  assert.equal(seeded[0]?.runId, 'run-live')
  assert.equal(seeded[0]?.question, 'export report')
  assert.equal(workingOn(seeded, CENTRAL_CHAT), true)
  // Seeding again with the same run does not duplicate it.
  assert.equal(
    centralSeeded(seeded, [{ runId: 'run-live', central: true, ask: 'a1', request: 'export report' }]),
    seeded,
  )
})

test('centralActiveLine reflects the active step, thought, or streaming reply while Central works', () => {
  assert.equal(centralActiveLine([]), null)
  let list = sent([], 'a1', CENTRAL_CHAT, 'export files')
  assert.equal(centralActiveLine(list), 'Thinking')
  list = centralHeard(list, {
    kind: 'start',
    runId: 'run1',
    origin: 'user',
    workspaceId: 'w1',
    label: '',
    ask: 'a1',
    central: true,
    request: 'export files',
  })
  list = centralHeard(list, { kind: 'tool', runId: 'run1', name: 'run_shell', summary: 'run shell' })
  assert.equal(centralActiveLine(list), 'run shell')
  list = centralHeard(list, { kind: 'text', runId: 'run1', delta: 'Part 1 complete.\nMore details.' })
  assert.equal(
    centralActiveLine(list, (text) => text.split('\n')[0] ?? ''),
    'Part 1 complete.',
  )
  list = centralHeard(list, { kind: 'done', runId: 'run1', text: 'Part 1 complete.' })
  assert.equal(centralActiveLine(list), null)
})
