import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EMPTY_GRID,
  failPanel,
  layoutOf,
  placeView,
  publishOutput,
  publishText,
  withLayout,
  type Grid,
  type PlaceRequest,
} from '../grid/grid.ts'
import { RECENT } from './history.ts'
import {
  describeContext,
  describeFiled,
  describeLoop,
  describeConnectionStatuses,
  describeLoops,
  describeInstalled,
  describeInstalledFor,
  describeInstalledToRoute,
  describeCatalog,
  describeOthers,
  describePlugin,
  describeRoomTasks,
  describeRound,
  describeTiles,
  describeWork,
  LOOP_PLACEMENT,
  LOOP_RULES,
  loopRules,
  gridPrimer,
  ROUTER_RULES,
  taskPreface,
  tilePrimer,
  toldOf,
  withoutOwnerPrivateSources,
} from './prompt.ts'
import { VIEW_TOOLS } from '../loops/loops.ts'
import { skill } from '../skills/skill-fixture.ts'
import type { AppState, ConnectionInfo, PluginInfo, SkillInfo, SourceInfo, ViewInfo } from '../state.ts'
import { EYE_OFF } from '../app/eye.ts'
import { PRO_MODE_OFF } from '../app/pro-mode.ts'
import { EMPTY_COLLAB } from '../collab/collab.ts'

const WS = 'ws-1'
/** 2026-09-14 09:12:00 UTC, so a time in the prompt reads the same wherever the tests run. */
const CLOCK = { now: Date.UTC(2026, 8, 14, 9, 12, 0), timeZone: 'UTC' }
const NOTE: ViewInfo = {
  id: 'core/note',
  plugin: null,
  title: 'Note',
  renders: [],
  stateSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}
/** A plugin's view, whose state is the case a model cannot guess from key names alone. */
const TV: ViewInfo = {
  id: 'tradingview/chart',
  plugin: 'tradingview',
  title: 'Chart',
  renders: [],
  stateSchema: {
    type: 'object',
    properties: {
      symbol: { type: 'string' },
      range: { type: 'string', enum: ['1D', '12M', 'ALL'] },
      studies: { type: 'array', items: { type: 'string', enum: ['rsi', 'macd'] } },
    },
    required: ['symbol', 'range', 'studies'],
  },
}
const INSTRUCTIONS = 'A note. Set state.text to write it; output.text is what it shows.'
const instructionsFor = (id: string): string | undefined => (id === 'core/note' ? INSTRUCTIONS : undefined)

const SCREEN: SourceInfo = {
  id: 'screener/screen',
  plugin: 'screener',
  description: 'Screen companies. Raw units: USD, fractions.',
  parameterNames: 'filters, [limit]',
  connection: 'jaspers/sec',
  tool: 'screen_companies',
  internal: false,
}
const READY: ConnectionInfo = {
  id: 'jaspers/sec',
  plugin: 'jaspers',
  transport: 'http',
  status: 'ready',
  error: null,
  tools: [{ name: 'screen_companies', description: '', inputSchema: {} }],
  internal: false,
  missing: [],
  instructions: null,
}

/** A plugin that built, with what it brought. */
const plugin = (id: string, more: Partial<PluginInfo> = {}): PluginInfo => ({
  id,
  dir: `/h/plugins/${id}`,
  status: 'ready',
  version: 1,
  sources: [],
  views: [],
  errors: [],
  capabilities: [],
  frames: [],
  secrets: [],
  connections: [],
  skills: [],
  host: 'none',
  jobs: [],
  usage: { calls: 0, input: 0, output: 0 },
  origin: 'local',
  install: null,
  built: null,
  ...more,
})

function tree(
  grid: Grid,
  views: Record<string, ViewInfo> = { 'core/note': NOTE },
  sources: Record<string, SourceInfo> = {},
  connections: Record<string, ConnectionInfo> = {},
  plugins: Record<string, PluginInfo> = {},
  skills: Record<string, SkillInfo> = {},
): AppState {
  return {
    termsAccepted: true,
    onboardingComplete: true,
    llm: null,
    voice: null,
    search: null,
    workspaces: [{ id: WS, name: 'Workspace 1' }],
    currentWorkspaceId: WS,
    grids: { [WS]: { 1: grid } },
    loops: {},
    closedLoops: {},
    windows: [],
    views,
    sources,
    connections,
    secretRequests: [],
    questions: [],
    welcome: null,
    plugins,
    skills,
    disabledSkills: [],
    installing: null,
    pluginAutoUpdate: true,
    notices: [],
    unread: 0,
    memories: [],
    tasks: [],
    background: { openAtLogin: false, canOpenAtLogin: false },
    updates: { version: '0.1.0', supported: false, status: 'idle', available: null, error: null },
    budgets: { dailyTokens: 2_000_000 },
    theme: 'system',
    proMode: PRO_MODE_OFF,
    eye: EYE_OFF,
    jaspers: { signedIn: false, email: null, reason: null },
    collab: EMPTY_COLLAB,
    sourceApprovals: [],
  }
}

test('with nothing on the grid the model is told what it can place, and that nothing is focused', () => {
  const chat: ViewInfo = {
    id: 'core/chat',
    plugin: null,
    title: 'Central',
    renders: [],
    stateSchema: { type: 'object', properties: {} },
  }
  assert.equal(
    describeContext(
      tree(EMPTY_GRID, { 'core/note': NOTE, 'core/chat': chat, 'tradingview/chart': TV }),
      WS,
      instructionsFor,
      CLOCK,
    ),
    [
      'Installed views (place_view { view, state }):',
      // Neither the note nor the docked chat is an agent's to place, so neither is among them.
      '- tradingview/chart: Chart. state: { symbol: string, range: 1D|12M|ALL, studies: (rsi|macd)[] }',
      'No element is focused.',
      'Now: 2026-09-14 09:12 (UTC, UTC+00:00)',
      'Tasks on this workspace: none.',
    ].join('\n'),
  )
  // With the note alone installed, there is nothing to place.
  assert.match(describeContext(tree(EMPTY_GRID), WS, instructionsFor, CLOCK), /^No views are installed\.\n/)
})

test('a view lists the options and lists its state takes, not only the key names', () => {
  const lines = describeContext(tree(EMPTY_GRID, { 'tradingview/chart': TV }), WS, instructionsFor, CLOCK).split('\n')
  assert.equal(
    lines[1],
    '- tradingview/chart: Chart. state: { symbol: string, range: 1D|12M|ALL, studies: (rsi|macd)[] }',
  )
})

test('a source says what it takes; its connection is named only when that is not ready, since the Connections block has the rest', () => {
  const lines = describeContext(
    tree(EMPTY_GRID, { 'core/note': NOTE }, { 'screener/screen': SCREEN }, { 'jaspers/sec': READY }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.match(lines[1] ?? '', /^Sources, run with run_source/)
  assert.equal(lines[2], '- screener/screen: Screen companies. — takes filters, [limit]')
  assert.deepEqual(lines.slice(3, 5), ['Connections:', '- jaspers/sec: ready'])
})

test('a source on a connection whose plugin is not installed says so', () => {
  const lines = describeContext(tree(EMPTY_GRID, {}, { 'screener/screen': SCREEN }, {}), WS, instructionsFor).split(
    '\n',
  )
  assert.ok(
    lines.includes('- screener/screen: Screen companies. — takes filters, [limit] [connection jaspers/sec: missing]'),
    lines.join('\n'),
  )
})

test('a connection that is not ready says what would fix it', () => {
  const waiting: ConnectionInfo = { ...READY, status: 'needs-auth', tools: [] }
  const lines = describeContext(tree(EMPTY_GRID, {}, {}, { 'jaspers/sec': waiting }), WS, instructionsFor).split('\n')
  assert.deepEqual(lines.slice(1, 3), [
    'Connections:',
    '- jaspers/sec: needs-auth (authorize in Settings under Plugins)',
  ])
})

test('a connection whose server signs in through Jaspers says it is the user who signs in, in Settings', () => {
  const waiting: ConnectionInfo = { ...READY, status: 'needs-sign-in', tools: [] }
  const lines = describeContext(tree(EMPTY_GRID, {}, {}, { 'jaspers/sec': waiting }), WS, instructionsFor).split('\n')
  assert.equal(lines[2], '- jaspers/sec: needs-sign-in (the user signs in with Jaspers in Settings)')
})

test('a connection that needs a key tells the model to ask its plugin for it with set_secret', () => {
  const needing: ConnectionInfo = { ...READY, status: 'needs-secret', tools: [], missing: ['token'] }
  const lines = describeContext(tree(EMPTY_GRID, {}, {}, { 'jaspers/sec': needing }), WS, instructionsFor).split('\n')
  assert.equal(
    lines[2],
    '- jaspers/sec: needs-secret (needs a key: ask the user with set_secret { plugin: "jaspers", key: "token" })',
  )
})

test('a connection flagged updateRequired tells the model an update is required', () => {
  const retired: ConnectionInfo = {
    ...READY,
    status: 'error',
    tools: [],
    error: 'This endpoint is no longer reachable. Restart to update Jaspers to 0.14.16.',
    updateRequired: true,
  }
  const lines = describeContext(tree(EMPTY_GRID, {}, {}, { 'jaspers/sec': retired }), WS, instructionsFor).split('\n')
  assert.equal(
    lines[2],
    '- jaspers/sec: error (update required: This endpoint is no longer reachable. Restart to update Jaspers to 0.14.16.)',
  )
})

test('nothing installed, nothing said: the blocks are left out rather than left empty', () => {
  const lines = describeContext(tree(EMPTY_GRID), WS, instructionsFor).split('\n')
  assert.equal(lines.filter((l) => l.startsWith('Sources') || l.startsWith('Connections')).length, 0)
})

test('a plugin says whether it built, and a broken one says where it stopped', () => {
  const ready: PluginInfo = {
    id: 'screener',
    dir: '/h/plugins/screener',
    status: 'ready',
    version: 3,
    sources: [],
    views: [],
    errors: [],
    capabilities: [],
    frames: [],
    secrets: [],
    connections: [],
    skills: [],
    host: 'none',
    jobs: [],
    usage: { calls: 0, input: 0, output: 0 },
    origin: 'local',
    install: null,
    built: null,
  }
  const broken: PluginInfo = {
    ...ready,
    id: 'hello',
    status: 'error',
    version: 2,
    errors: [`plugin.tsx:12:5 Expected ";" but found "="${'x'.repeat(300)}`],
  }
  const lines = describeContext(
    tree(EMPTY_GRID, {}, {}, {}, { screener: ready, hello: broken }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.equal(lines[1], 'Plugins:')
  assert.equal(lines[2], '- screener: ready (v3)')
  assert.equal(lines[3]!.startsWith('- hello: error: plugin.tsx:12:5 Expected'), true)
  assert.equal(lines[3]!.endsWith('…(cut)'), true)
})

test('a plugin with declared secrets says when a required key is missing and when its keys are set', () => {
  const fredObs: SourceInfo = {
    id: 'fred/observations',
    plugin: 'fred',
    description: 'Fetch FRED series observations.',
    parameterNames: 'series, [limit]',
    connection: null,
    tool: null,
    internal: false,
  }
  const unset = plugin('fred', {
    sources: ['fred/observations'],
    capabilities: ['web'],
    secrets: [{ key: 'apikey', label: 'FRED API key', set: false }],
  })
  const set = plugin('fred', {
    version: 2,
    sources: ['fred/observations'],
    capabilities: ['web'],
    secrets: [
      { key: 'apikey', label: 'FRED API key', set: true },
      { key: 'live', label: 'Live key', set: false, optional: true },
    ],
  })
  const multi = plugin('alpaca', {
    secrets: [
      { key: 'key', label: 'API key', set: true },
      { key: 'secret', label: 'API secret', set: true },
    ],
  })

  const before = describeContext(
    tree(EMPTY_GRID, {}, { 'fred/observations': fredObs }, {}, { fred: unset }),
    WS,
    instructionsFor,
  )
  assert.match(
    before,
    /- fred\/observations: Fetch FRED series observations\. — takes series, \[limit\] \[plugin fred: needs-secret\]/,
  )
  assert.match(
    before,
    /- fred: ready \(v1\), capabilities web \(needs a key: ask the user with set_secret \{ plugin: "fred", key: "apikey" \}\)/,
  )
  assert.match(
    describeInstalledToRoute(tree(EMPTY_GRID, {}, { 'fred/observations': fredObs }, {}, { fred: unset })),
    /- fred: ready \(v1\), capabilities web \(needs a key: ask the user with set_secret \{ plugin: "fred", key: "apikey" \}\)/,
  )

  const after = describeContext(
    tree(EMPTY_GRID, {}, { 'fred/observations': fredObs }, {}, { fred: set, alpaca: multi }),
    WS,
    instructionsFor,
  )
  assert.match(after, /- fred\/observations: Fetch FRED series observations\. — takes series, \[limit\]\n/)
  assert.doesNotMatch(after, /needs-secret|needs a key/)
  assert.match(after, /- fred: ready \(v2\), capabilities web, key apikey set/)
  assert.match(after, /- alpaca: ready \(v1\), keys key, secret set/)
  assert.match(
    describeInstalledToRoute(tree(EMPTY_GRID, {}, { 'fred/observations': fredObs }, {}, { fred: set })),
    /- fred: ready \(v2\), capabilities web, key apikey set/,
  )
})

test('the skills a model may load are listed after the plugins, and none leaves the block out', () => {
  const skills = {
    dcf: skill('dcf', { description: 'Builds a DCF.' }),
    brief: skill('brief', { modelInvocable: false }),
    'research:rooms': skill('research:rooms', { description: 'How rooms work.' }),
  }
  const lines = describeContext(tree(EMPTY_GRID, {}, {}, {}, {}, skills), WS, instructionsFor, CLOCK).split('\n')
  const start = lines.findIndex((l) => l.startsWith('Skills are instructions'))
  assert.equal(start, 1)
  assert.deepEqual(lines.slice(start + 1, start + 11), [
    '<available_skills>',
    '<skill>',
    '<name>dcf</name>',
    '<description>Builds a DCF.</description>',
    '</skill>',
    '<skill>',
    '<name>research:rooms</name>',
    '<description>How rooms work.</description>',
    '</skill>',
    '</available_skills>',
  ])
  assert.equal(lines[start + 11], 'No element is focused.')
  assert.doesNotMatch(describeContext(tree(EMPTY_GRID), WS, instructionsFor, CLOCK), /available_skills/)
})

test('a focused view carries its instructions, its state, and what it is showing', () => {
  const placed = placeView(EMPTY_GRID, { content: { kind: 'view', view: 'core/note' }, state: { text: 'hi' } }).grid
  const grid = publishOutput(placed, 'p1', { text: 'hi' }, 'hi').grid
  assert.equal(
    describeContext(tree(grid), WS, instructionsFor).split('\n').slice(1, 5).join('\n'),
    [
      'Focused element e1, view core/note.',
      `Instructions: ${INSTRUCTIONS}`,
      'state: {"text":"hi"}',
      'output: {"text":"hi"}',
    ].join('\n'),
  )
})

test('a focused view with text says how long it is and where to read it, and leaves the text itself out', () => {
  const placed = placeView(EMPTY_GRID, { content: { kind: 'view', view: 'core/note' }, state: { text: 'hi' } }).grid
  const withText = describeContext(tree(publishText(placed, 'p1', 'Good afternoon.').grid), WS, instructionsFor)
  assert.match(withText, /\ntext: 15 characters\b.*panels\/e1\/text/)
  assert.equal(withText.includes('Good afternoon.'), false)
  assert.equal(describeContext(tree(placed), WS, instructionsFor).includes('\ntext:'), false)
})

test('long values are cut where the model can see that they were and how to read a cut state', () => {
  const placed = placeView(EMPTY_GRID, {
    content: { kind: 'view', view: 'core/note' },
    state: { text: 'x'.repeat(4000) },
  })
  const line = describeContext(tree(placed.grid), WS, instructionsFor)
    .split('\n')
    .find((l) => l.startsWith('state:'))!
  assert.equal(line.length, 'state: '.length + 2048 + '…(cut; read it with get panels/e1/state)'.length)
  assert.equal(line.endsWith('…(cut; read it with get panels/e1/state)'), true)
})

test('an internal source is not offered, and a plugin says what it may use and what is running', () => {
  const hidden: SourceInfo = {
    ...SCREEN,
    id: 'research/load-room',
    plugin: 'research',
    connection: null,
    tool: null,
    internal: true,
    parameterNames: '',
  }
  const research: PluginInfo = {
    id: 'research',
    dir: '/h/plugins/research',
    status: 'ready',
    version: 2,
    sources: ['research/load-room'],
    views: [],
    errors: [],
    capabilities: ['llm', 'files'],
    frames: [],
    secrets: [],
    connections: [],
    skills: [],
    host: 'ready',
    jobs: ['r1/credit', 'r1/risk'],
    usage: { calls: 3, input: 100, output: 20 },
    origin: 'local',
    install: null,
    built: null,
  }
  const lines = describeContext(
    tree(EMPTY_GRID, {}, { 'research/load-room': hidden }, {}, { research }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.equal(
    lines.some((l) => l.includes('load-room')),
    false,
  )
  // What is running changes by the minute, so it is said with the round, not with what is installed:
  // a line that moved in the installed block would cost a provider everything it had cached after it.
  assert.equal(lines.includes('- research: ready (v2), capabilities llm, files'), true)
  assert.equal(lines.includes('Jobs running: research 2.'), true)
  assert.doesNotMatch(describeInstalled(tree(EMPTY_GRID, {}, {}, {}, { research })), /running/)
})

test('the store line names what the installed sources filed, and nothing of a plugin that is gone', () => {
  const installed = { 'screener/screen': SCREEN }
  // The store keeps a removed plugin's runs, and its sources named here would read as ones to run.
  assert.equal(
    describeFiled(['screener/screen', 'yfinance/quote', 'yfinance/options'], installed),
    'Sources filed in the store so far: screener/screen.',
  )
  const none = 'No installed source has filed anything in the store yet: run a source first.'
  assert.equal(describeFiled(['yfinance/quote'], installed), none)
  assert.equal(describeFiled([], installed), none)
})

test('the prompt says what time it is, and that there are no tasks', () => {
  const text = describeContext(tree(EMPTY_GRID), WS, instructionsFor, CLOCK)
  // To the minute: a clock that moved every second would make every round's state new, and it is kept.
  assert.match(text, /^Now: 2026-09-14 09:12 \(UTC, UTC\+00:00\)$/m)
  assert.match(text, /^Tasks on this workspace: none\.$/m)
  const pacific = describeContext(tree(EMPTY_GRID), WS, instructionsFor, { ...CLOCK, timeZone: 'America/Los_Angeles' })
  assert.match(pacific, /^Now: 2026-09-14 02:12 \(America\/Los_Angeles, UTC-07:00\)$/m)
})

test('a task is one line: its schedule and state, its instructions, its call, and its last run; tasks on other tabs show under Tasks on other tabs with their tab name', () => {
  const state = tree(EMPTY_GRID)
  state.workspaces.push({ id: 'ws-2', name: 'Research' })
  state.tasks = [
    {
      id: 't1',
      workspaceId: WS,
      instructions: 'Refresh the technicals at e3',
      call: { tool: 'refresh_element', input: { elementId: 'e3' } },
      executeAt: CLOCK.now - 30_000,
      every: 30_000,
      at: null,
      speak: 'always' as const,
      model: null,
      enabled: true,
      createdAt: CLOCK.now - 30_000,
      runs: 1,
      lastRun: { at: CLOCK.now - 30_000, ok: true, result: '{}', ms: 12 },
      nextAt: CLOCK.now,
      running: false,
      history: [],
      commands: [],
    },
    {
      id: 't2',
      workspaceId: 'ws-2',
      instructions: 'Post the morning question',
      call: null,
      executeAt: CLOCK.now + 86_400_000,
      every: null,
      at: null,
      speak: 'always' as const,
      model: null,
      enabled: false,
      createdAt: CLOCK.now,
      runs: 0,
      lastRun: null,
      nextAt: CLOCK.now + 86_400_000,
      running: false,
      history: [],
      commands: [],
    },
    {
      id: 't3',
      workspaceId: WS,
      instructions: 'Check the calendar',
      call: null,
      executeAt: CLOCK.now - 60_000,
      every: null,
      at: null,
      speak: 'always' as const,
      model: null,
      enabled: true,
      createdAt: CLOCK.now - 60_000,
      runs: 1,
      lastRun: {
        at: CLOCK.now - 60_000,
        ok: false,
        result: 'connection_unavailable: earningscall needs its key',
        ms: 900,
      },
      nextAt: null,
      running: false,
      history: [],
      commands: [],
    },
  ]
  const lines = describeContext(state, WS, instructionsFor, CLOCK).split('\n')
  assert.ok(lines.includes('Tasks on this workspace (schedule_task, update_task, cancel_task; get tasks for details):'))
  assert.ok(
    lines.includes(
      '- t1 [every 30 s, next 2026-09-14 09:12:00]: "Refresh the technicals at e3" → refresh_element {"elementId":"e3"}; last 2026-09-14 09:11:30 ok',
    ),
  )
  assert.ok(lines.includes('Tasks on other tabs:'))
  assert.ok(lines.includes('- t2 [once at 2026-09-15 09:12:00, paused] (in Research): "Post the morning question"'))
  assert.ok(
    lines.includes(
      '- t3 [once at 2026-09-14 09:11:00, failed]: "Check the calendar"; last 2026-09-14 09:11:00 failed: connection_unavailable: earningscall needs its key',
    ),
  )
})

test('the focused element comes from the focused window', () => {
  const main = placeView(EMPTY_GRID, { content: { kind: 'view', view: 'core/note' }, state: { text: 'main' } }).grid
  const second = placeView(
    { ...EMPTY_GRID, seq: 1 },
    { content: { kind: 'view', view: 'core/note' }, state: { text: 'second' } },
  ).grid
  const state: AppState = { ...tree(main), grids: { [WS]: { 1: main, 2: second } }, windows: [2] }
  assert.match(describeContext(state, WS, instructionsFor, CLOCK), /Focused element e1/)
  assert.match(describeContext(state, WS, instructionsFor, CLOCK, 2), /Focused element e2/)
  assert.match(describeContext(state, WS, instructionsFor, CLOCK, 3), /No element is focused/)
})

test('what is installed and what is true this round are separate, so the prefix can be cached', () => {
  const state = tree(
    EMPTY_GRID,
    { 'core/note': NOTE, 'tradingview/chart': TV },
    { 'screener/screen': SCREEN },
    { 'jaspers/sec': READY },
  )
  const installed = describeInstalled(state)
  const round = describeRound(state, WS, instructionsFor, CLOCK)

  // What is installed changes when a plugin is built, and says nothing about this round.
  assert.match(installed, /tradingview\/chart/)
  assert.match(installed, /screener\/screen/)
  assert.doesNotMatch(installed, /Focused element|No element is focused/)
  assert.doesNotMatch(installed, /The time is/)

  // This round is the focused element and the clock, and repeats none of the catalogue.
  assert.match(round, /No element is focused|Focused element/)
  assert.doesNotMatch(round, /Installed views/)

  // Together they are what describeContext is.
  assert.equal(describeContext(state, WS, instructionsFor, CLOCK), [installed, round].join('\n'))
})

test('the rules leave the grid rules to the placement block, and send a needed key to set_secret', () => {
  for (const rules of [LOOP_RULES, ROUTER_RULES]) {
    assert.doesNotMatch(rules, /Never remove an element/)
    assert.doesNotMatch(rules, /secure field/)
    assert.match(rules, /needs-secret, call set_secret/)
  }
  assert.match(LOOP_RULES, /call build_plugin with the whole request/)
})

test('a loop is told to look on Jaspers Hub before it builds a plugin, and to keep the same plugin id rather than re-prompting on timeout or refusal', () => {
  for (const rules of [loopRules(true), loopRules(false)]) {
    const find = rules.indexOf('call find_plugin')
    assert.ok(find >= 0)
    assert.ok(find < rules.indexOf('call build_plugin'))
    assert.match(rules, /do not build: tell the user its id and title/)
    assert.match(rules, /Keep the same plugin id when continuing or retrying an unfinished build/)
    assert.match(rules, /do not call build_plugin again in the same run/)
  }
})

test('a loop whose conversation is folded is told it has one, folded behind its bar; one that shows it, as a conversation', () => {
  const quiet = loopRules(false)
  assert.match(quiet, /This work has a conversation of its own with the user, kept whole and sent to you whole/)
  assert.match(quiet, /keeps it folded behind a small status in its bar, and opened it shows that conversation/)
  assert.doesNotMatch(quiet, /shows the latest request/)
  assert.doesNotMatch(quiet, /Your reply is the conversation in your work's tile/)
  assert.match(LOOP_RULES, /Your reply is the conversation in your work's tile/)
  // Everything else is the same.
  assert.match(quiet, /call build_plugin with the whole request/)
  assert.match(ROUTER_RULES, /called by its number, like room_3/)
})

test('the rules say what calling a tool marked (has a view) does, to the agent that shows it and to the one that does not', () => {
  assert.match(LOOP_RULES, /marked \(has a view\) puts its server's own view of the answer on the grid/)
  assert.match(LOOP_RULES, /do not place a table or a document for the same result/)
  assert.match(LOOP_RULES, /agents\/chat/)
  assert.match(ROUTER_RULES, /agents\/chat/)
  // Central answers fast queries in chat and never places views on the grid.
  assert.doesNotMatch(ROUTER_RULES, /has a view/)
  assert.match(ROUTER_RULES, /3 to 6 seconds/)
  assert.match(ROUTER_RULES, /systemPrompt/)
})

test("a loop's agent is told how soon what it shows has to show, and to keep long waits out of it; the orchestrator, which shows nothing, is not", () => {
  for (const rules of [loopRules(true), loopRules(false)]) {
    assert.match(rules, /nothing they are waiting to see may take more than about five seconds to show/)
    assert.match(rules, /never put a wait, a timeout, or a poll of more than 5 seconds/)
    assert.match(rules, /whatever a server's guide suggests/)
  }
  assert.doesNotMatch(ROUTER_RULES, /five seconds/)
})

test('the rules say how much of the conversation the orchestrator is sent, by the count the thread is cut to', () => {
  // The count is the one a thread goes on with: a rule naming another would have the model sure of what it lacks.
  assert.match(ROUTER_RULES, new RegExp(`only the last ${RECENT} exchanges of the conversation`))
  assert.match(ROUTER_RULES, /say you no longer have it and ask, rather than guess/)
})

test('the orchestrator is told to oversee the rooms and route work, by the tools that inspect and hold work, and of no tool that drives a view', () => {
  for (const tool of ['create_room', 'update_room', 'read_room', 'search_rooms', 'delete_room', 'get', 'query']) {
    assert.match(ROUTER_RULES, new RegExp(`\\b${tool}\\b`), tool)
  }
  for (const tool of VIEW_TOOLS) {
    assert.doesNotMatch(ROUTER_RULES, new RegExp(`\\b${tool}\\b`), tool)
  }
  assert.match(ROUTER_RULES, /^Rules: you route/)
  assert.match(ROUTER_RULES, /never to a second piece/)
  assert.match(ROUTER_RULES, /to bring a view's data up to date now, call refresh_element\./)
  assert.doesNotMatch(ROUTER_RULES, /only about the app itself/)
  assert.doesNotMatch(ROUTER_RULES, /update_room[^.]*a question about what it shows/)
  assert.match(ROUTER_RULES, /read_room[^.]*get[^.]*query/)
  assert.match(
    ROUTER_RULES,
    /Never send a question about what a room shows or why it looks the way it does, or a request to summarize, explain, or compare what a room or its views already show, to update_room/,
  )
})

test('the orchestrator is told a skill to write or publish is its own to do, as a task to schedule is, and not a piece of work', () => {
  assert.match(
    ROUTER_RULES,
    /Answer in words yourself when words are the whole answer: [^.]*a skill to write or publish\./,
  )
})

test('the rules tell the assistant to run quick single shell commands with run_shell when offered, spin out a room worker for extensive scraping or file-download workflows, and point to Settings > Pro mode when off', () => {
  assert.match(
    ROUTER_RULES,
    /Answer in words yourself when words are the whole answer: [^.]*a command to run, a skill to write or publish\./,
  )
  assert.match(ROUTER_RULES, /call run_shell\b[^.]*rather than starting a room or scheduling a task/)
  assert.match(
    ROUTER_RULES,
    /extensive, multi-step, repeatable, or lasting.*scraping web pages, audio, video, or files.*create_room.*instead of.*cluttering Central/i,
  )
  assert.match(ROUTER_RULES, /stop doing the work in Central and hand it off with create_room/i)
  for (const rules of [ROUTER_RULES, LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /when run_shell is not in your tools[^.]*Settings > Pro mode/)
  }
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /scrape, download, or process files into the folder.*run_shell/i)
  }
})

test('the orchestrator is told create_room asks the user first, and to ask which place a request belongs in when that is not certain', () => {
  // The tool asks, so the model is told not to: one question, not two.
  assert.match(
    ROUTER_RULES,
    /Start one with create_room[^.]*\. It asks the user whether to start that work before anything is made, so do not ask that yourself\./,
  )
  assert.match(
    ROUTER_RULES,
    /When the request is unclear, or it is not certain where a request belongs, in words from you, with work that exists, or in new work, ask the user which with ask_user before doing any of them/,
  )
  assert.match(ROUTER_RULES, /never settle that yourself when it could go either way/)
  // A room's agent routes nothing, and is told none of it.
  for (const rules of [loopRules(true), loopRules(false)]) {
    assert.doesNotMatch(rules, /ask the user which with ask_user/)
    assert.doesNotMatch(rules, /whether to start that work/)
  }
})

test('the orchestrator is told to use invite_teammate for team invites, open_settings for Settings panes, and inline Central prompts rather than centered modals', () => {
  assert.match(ROUTER_RULES, /call invite_teammate directly \(never share_room on an unrequested room\)/)
  assert.match(ROUTER_RULES, /call open_settings with the relevant pane/)
  assert.match(ROUTER_RULES, /there is no Settings button in the top bar/)
  assert.match(ROUTER_RULES, /Confirmation prompts from tools appear inline in Central's top command bar/)
  assert.match(ROUTER_RULES, /never as a centered modal dialog/)
})

test('the orchestrator cached catalog gives a compact 1-line index of views and sources without state schemas, while live connection status lives separately for stateNow', () => {
  const needing: ConnectionInfo = {
    ...READY,
    id: 'jaspers/keyed',
    status: 'needs-secret',
    tools: [],
    missing: ['token'],
  }
  const state = tree(
    EMPTY_GRID,
    { 'core/note': NOTE, 'tradingview/chart': TV },
    { 'jaspers/screen': SCREEN },
    { 'jaspers/sec': READY, 'jaspers/keyed': needing },
    { jaspers: plugin('jaspers', { sources: ['jaspers/screen'], connections: ['jaspers/sec', 'jaspers/keyed'] }) },
  )
  const told = describeInstalledToRoute(state)
  assert.match(told, /^Plugins:\n- jaspers: ready/)
  assert.match(told, /\nViews, by id:\n- tradingview\/chart: Chart\./)
  assert.match(told, /\nSources, by id:\n- screener\/screen: Screen companies\./)
  // No full state schemas and no volatile connection statuses in the cached static block.
  assert.doesNotMatch(told, /Connections:|tools without a source|state:/)
  assert.match(
    describeConnectionStatuses(state.connections).join('\n'),
    /^Connections:\n- jaspers\/sec: ready\n- jaspers\/keyed: needs-secret \(needs a key: ask the user with set_secret/,
  )
  assert.equal(describeInstalledToRoute(tree(EMPTY_GRID, {})), 'No plugins are installed.')
})

test('the orchestrator is told the skills by id, one line each, the ones turned off marked, and nothing on loading them', () => {
  const state = {
    ...tree(EMPTY_GRID, {}, {}, {}, {}, { dcf: skill('dcf'), 'research:memo': skill('research:memo') }),
    disabledSkills: ['dcf'],
  }
  const told = describeInstalledToRoute(state)
  assert.match(
    told,
    /\nSkills, by id:\n- dcf: What dcf does\. \(turned off\)\n- research:memo: What research:memo does\.$/,
  )
  assert.doesNotMatch(told, /activate_skill|read_skill_file/)
})

test('the call that sets up work is told of every view with its state, every source, and the skills', () => {
  const state = tree(
    EMPTY_GRID,
    { 'core/note': NOTE, 'tradingview/chart': TV },
    { 'jaspers/screen': SCREEN },
    { 'jaspers/sec': READY },
    { jaspers: plugin('jaspers', { sources: ['jaspers/screen'], connections: ['jaspers/sec'] }) },
  )
  const catalog = describeCatalog(state)
  assert.match(catalog, /- tradingview\/chart: Chart\. state: /)
  assert.match(catalog, /- screener\/screen: Screen companies/)
  assert.match(catalog, /\nPlugins:\n- jaspers: ready/)
  assert.deepEqual(catalog.split('\n')[0], describeInstalled(state).split('\n')[0])
})

test('the orchestrator is told each room on the tab by its name: what it is doing, what it is, its tile, rooms on other tabs, and the closed ones', () => {
  assert.equal(
    describeLoops(tree(EMPTY_GRID), WS, () => 'idle'),
    'Work on this workspace: none.',
  )
  const one = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f1' })
  const two = placeView(one.grid, { content: { kind: 'frame' }, loop: 'f2' })
  const three = inside(two.grid, 'e1', { content: { kind: 'view', view: 'core/note' }, loop: 'f1' })
  const backtest = { ...NOTE_LOOP, id: 'f2', desc: 'Backtest FLWS' }
  const state = { ...tree(three), loops: { [WS]: [NOTE_LOOP, backtest] } }
  assert.equal(
    describeLoops(state, WS, (loop) => (loop.id === 'f2' ? 'working' : 'idle')),
    [
      'Work on this workspace, each piece with a tile and an agent of its own:',
      '- room_1, idle: "Note". Tile: e1.',
      '- room_2, working: "Backtest FLWS". Tile: e2.',
    ].join('\n'),
  )
  const closed = { ...NOTE_LOOP, id: 'f3', desc: 'Screen' }
  assert.equal(
    describeLoops({ ...tree(EMPTY_GRID), closedLoops: { [WS]: [closed] } }, WS, () => 'idle'),
    'Work on this workspace: none.\nClosed work, which reopen_room brings back: room_3, "Screen".',
  )
  // Central also sees rooms open on other tabs with their tab-specific status so it has full context across the terminal.
  assert.equal(
    describeLoops(
      {
        ...state,
        workspaces: [
          { id: WS, name: 'Tab 1' },
          { id: 'other', name: 'Tab 2' },
        ],
        loops: { other: [backtest] },
      },
      WS,
      (loop, tabId) => (tabId === 'other' && loop.id === 'f2' ? 'working' : 'idle'),
    ),
    'Work on this workspace: none.\nRooms open on other tabs: room_2 (in Tab 2, working): "Backtest FLWS".',
  )
  const sharedReplica = {
    ...NOTE_LOOP,
    id: 'f107',
    desc: 'ASCII cat art',
    shareId: 'share-107',
    replica: { room: 'f1', tiles: {} },
  }
  const withShare = {
    ...tree(placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f107' }).grid),
    loops: { [WS]: [sharedReplica] },
    collab: {
      ...EMPTY_COLLAB,
      shares: [
        {
          shareId: 'share-107',
          kind: 'room' as const,
          role: 'member' as const,
          ownerAccountId: 'acct-seth',
          ownerEmail: 'sj+testuser@jsprai.com',
          ownerFirstName: 'Seth',
          ownerLastName: 'Johnson',
          ownerOnline: true,
          title: 'ASCII cat art',
          members: [],
          pendingEmails: [],
        },
      ],
    },
  }
  assert.match(
    describeLoops(withShare, WS, () => 'idle'),
    /- room_107, idle, owned by Seth Johnson \(sj\+testuser@jsprai\.com\): "ASCII cat art"\. Tile: e1\./,
  )

  const richRoom = {
    ...NOTE_LOOP,
    id: 'f9',
    desc: 'NVDA Audit',
    plugins: ['agents', 'sec'],
    modelClass: 'main' as const,
    effort: 'high' as const,
    failures: 1,
    lastResult: 'Q3 data center margin expanded 180 bps YoY.',
  }
  const richGrid = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f9' }).grid
  assert.match(
    describeLoops({ ...tree(richGrid), loops: { [WS]: [richRoom] } }, WS, () => 'idle'),
    /- room_9, idle: "NVDA Audit"\. Tile: e1\. \[tier: main · high; plugins: agents, sec\] Failures: 1\. Last result: "Q3 data center margin expanded 180 bps YoY\."\./,
  )
})

test("the grid primer explains the map and the cells for the workspace's own size, once, for the system prompt", () => {
  const [map, cells, ...rest] = gridPrimer({ cols: 16, rows: 12 }).split('\n\n')
  assert.equal(rest.length, 0)
  assert.match(map!, /^Grid: 16 columns × 12 rows in each window/)
  assert.match(map!, /columns lettered A to P and rows numbered 1 to 12/)
  assert.match(cells!, /^Cells: /)
  assert.match(cells!, /write_cells, read_cells, and clear_cells/)
  assert.match(gridPrimer({ cols: 20, rows: 10 }).split('\n\n')[0]!, /A to T and rows numbered 1 to 10/)
})

test('a source is listed by its first sentence, and the block says where the rest is', () => {
  const lines = describeContext(
    tree(EMPTY_GRID, {}, { 'screener/screen': SCREEN }, { 'jaspers/sec': READY }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.match(lines[1]!, /describe_source gives the whole description and schema of one/)
  assert.equal(lines[2], '- screener/screen: Screen companies. — takes filters, [limit]')
})

test('a ready connection lists only the tools no source reaches, since those need core/mcp', () => {
  const two: ConnectionInfo = {
    ...READY,
    tools: [...READY.tools, { name: 'get_company', description: '', inputSchema: {} }],
  }
  const lines = describeContext(
    tree(EMPTY_GRID, {}, { 'screener/screen': SCREEN }, { 'jaspers/sec': two }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.ok(lines.includes('- jaspers/sec: ready, tools without a source: get_company'), lines.join('\n'))
})

test("a plugin's own server is not among the connections the model is told of", () => {
  const own: ConnectionInfo = { ...READY, internal: true }
  const told = describeContext(tree(EMPTY_GRID, {}, {}, { 'jaspers/sec': own }), WS, instructionsFor)
  assert.ok(!told.includes('jaspers/sec'), told)
})

test('teammate-triggered room prompts never see viewer-scoped, noStore, or write sources', () => {
  const slackSend: SourceInfo = {
    id: 'slack/send',
    plugin: 'slack',
    description: 'Post a message to Slack.',
    connection: null,
    tool: null,
    internal: false,
    parameterNames: 'channel, text',
    scope: 'viewer',
    noStore: true,
    writes: true,
  }
  const slackPlugin: PluginInfo = {
    id: 'slack',
    dir: '/h/plugins/slack',
    status: 'ready',
    version: 1,
    sources: ['slack/send'],
    views: [],
    errors: [],
    capabilities: [],
    frames: [],
    secrets: [],
    connections: [],
    skills: [],
    host: 'ready',
    jobs: [],
    usage: { calls: 0, input: 0, output: 0 },
    origin: 'local',
    install: null,
    built: null,
  }
  const base = tree(
    EMPTY_GRID,
    { 'core/note': NOTE },
    { 'screener/screen': SCREEN, 'slack/send': slackSend },
    {},
    { slack: slackPlugin },
  )
  const ownerPrompt = describeInstalledFor(base, ['screener', 'slack'], [])
  assert.ok(ownerPrompt.includes('slack/send'))

  const teammateState = withoutOwnerPrivateSources(base)
  const teammatePrompt = describeInstalledFor(teammateState, ['screener', 'slack'], [])
  assert.ok(!teammatePrompt.includes('slack/send'), 'teammate prompt hides private/write sources')
  assert.ok(teammatePrompt.includes('screener/screen'), 'room-scoped read sources remain visible')
  assert.ok(!describePlugin(teammateState, 'slack').includes('slack/send'), 'use_plugin hides them too')
})

test('a tool no source reaches says what it takes, so it is not called bare to find out', () => {
  const two: ConnectionInfo = {
    ...READY,
    tools: [
      ...READY.tools,
      {
        name: 'get_guide',
        description: '',
        inputSchema: { type: 'object', properties: { topic: {} }, required: ['topic'] },
      },
      {
        name: 'show_run',
        description: '',
        inputSchema: { type: 'object', properties: { run: {}, page: {} }, required: ['run'] },
        app: 'ui://screener/run-view.html',
      },
    ],
  }
  const lines = describeContext(
    tree(EMPTY_GRID, {}, { 'screener/screen': SCREEN }, { 'jaspers/sec': two }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.ok(
    lines.includes(
      '- jaspers/sec: ready, tools without a source: get_guide (takes topic), show_run (takes run, [page]; has a view)',
    ),
    lines.join('\n'),
  )
})

test('a tool whose server has a view of its own for it says so beside its name', () => {
  const two: ConnectionInfo = {
    ...READY,
    tools: [
      ...READY.tools,
      { name: 'get_company', description: '', inputSchema: {} },
      { name: 'show_run', description: '', inputSchema: {}, app: 'ui://screener/run-view.html' },
    ],
  }
  const lines = describeContext(
    tree(EMPTY_GRID, {}, { 'screener/screen': SCREEN }, { 'jaspers/sec': two }),
    WS,
    instructionsFor,
  ).split('\n')
  assert.ok(
    lines.includes('- jaspers/sec: ready, tools without a source: get_company, show_run (has a view)'),
    lines.join('\n'),
  )
})

const NOTE_LOOP = { id: 'f1', desc: 'Note', brief: '', plugins: [], skills: [], createdAt: 1 }

/** The grid with one more element inside a frame. */
function inside(grid: Grid, frame: string, request: PlaceRequest): Grid {
  return withLayout(grid, frame, placeView(layoutOf(grid, frame), request).grid)
}

test("a loop's rules keep what applies to it and drop what does not", () => {
  assert.match(LOOP_RULES, /^Rules: the plugins do the work the user asks for, not you\./)
  // What it has to say is said in the conversation in its tile, not put on the grid as a note, which it cannot place.
  assert.match(LOOP_RULES, /Your reply is the conversation in your work's tile/)
  assert.match(LOOP_RULES, /The views under the conversation are for what the plugins show\./)
  assert.match(loopRules(false), /what the plugins show, never a note of your own words/)
  assert.doesNotMatch(LOOP_RULES, /document view when one is installed|closes itself/)
  assert.match(LOOP_RULES, /put \[\^id\] right after each claim/)
  assert.doesNotMatch(LOOP_RULES, /only the last \d+ exchanges/)
  // A build takes minutes, and work that long belongs in a tile: its agent starts one.
  assert.match(LOOP_RULES, /call build_plugin with the whole request/)
  // The orchestrator's say where its reply shows and how much of the conversation it is sent.
  assert.match(ROUTER_RULES, /fades after a few seconds.*You are sent only the last 6 exchanges/s)
  assert.match(ROUTER_RULES, /Model routing:.*modelClass "fast" with effort "low"/s)
})

test("a loop's agent is told its tile, how the views inside it are laid out, and what each holds", () => {
  const frame = placeView(EMPTY_GRID, { content: { kind: 'frame' }, size: 'half', anchor: 'left', loop: 'f1' })
  const one = inside(frame.grid, 'e1', {
    content: { kind: 'view', view: 'core/note' },
    state: { text: 'a' },
    rect: { x: 0, y: 0, w: 16, h: 8 },
    loop: 'f1',
  })
  const two = inside(one, 'e1', {
    content: { kind: 'view', view: 'tradingview/chart' },
    state: { symbol: 'FLWS' },
    rect: { x: 0, y: 8, w: 16, h: 4 },
    loop: 'f1',
  })
  const other = placeView(layoutOf(two), { content: { kind: 'frame' }, loop: 'f2' })
  const grid = publishOutput(withLayout(two, undefined, other.grid), 'p2', { text: 'a' }, 'a').grid
  const state = { ...tree(grid), loops: { [WS]: [NOTE_LOOP] } }
  assert.equal(
    describeTiles(state, WS, NOTE_LOOP, () => 'How a note works.'),
    [
      'Your tile, of room_1: e1 in window 1, [0,0 8×12] A1:H12. Inside it:',
      'e2 [0,0 16×8] view core/note: "a"',
      'e3 [0,8 16×4] view tradingview/chart: "tradingview/chart"  ← focused',
      'free: none',
      'e2, view core/note.',
      'Instructions: How a note works.',
      'state: {"text":"a"}',
      'output: {"text":"a"}',
      'e3, view tradingview/chart.',
      'Instructions: How a note works.',
      'state: {"symbol":"FLWS"}',
      'output: null',
    ].join('\n'),
  )
})

test('what is running, the time, and the tasks are said the same with or without a focus line', () => {
  const state = tree(EMPTY_GRID)
  const round = describeRound(state, WS, instructionsFor, CLOCK)
  assert.equal(round, ['No element is focused.', describeWork(state, WS, CLOCK)].join('\n'))
})

test('a loop\u2019s agent is told of its own plugins and the built-ins in full, and of the rest by name', () => {
  const news: ViewInfo = { ...TV, id: 'news/feed', plugin: 'news', title: 'Feed' }
  const state = tree(
    EMPTY_GRID,
    { 'core/note': NOTE, 'tradingview/chart': TV, 'news/feed': news },
    { 'jaspers/screen': SCREEN },
    { 'jaspers/sec': READY },
    {
      tradingview: plugin('tradingview', { views: ['tradingview/chart'] }),
      news: plugin('news', { views: ['news/feed'] }),
      jaspers: plugin('jaspers', { sources: ['jaspers/screen'], connections: ['jaspers/sec'] }),
    },
  )
  const told = describeInstalledFor(state, ['tradingview', 'gone'], [])
  // The built-in note is kept on what it is told of, for a note already on its tile, and never listed to place.
  assert.doesNotMatch(told, /core\/note/)
  assert.match(told, /- tradingview\/chart: Chart\./)
  assert.doesNotMatch(told, /news\/feed|jaspers\/screen|jaspers\/sec: ready/)
  assert.match(told, /- tradingview: ready/)
  assert.match(
    told,
    /Other plugins installed, which you are not told of here; use_plugin \{ id \} tells you of one and keeps it for this work: news \(1 view\); jaspers \(1 source, 1 connection\)\.$/,
  )
  // Told of everything, nothing is left to name.
  assert.deepEqual(describeOthers(state, ['tradingview', 'news', 'jaspers']), [])
  // What it is told of is a copy: the tree it was made from is as it was.
  assert.equal(Object.keys(state.views).length, 3)
  assert.equal(Object.keys(toldOf(state, [], []).views).join(), 'core/note')
})

test('the skills a loop\u2019s agent is told of are its plugins\u2019 and the ones named for it', () => {
  const state = tree(
    EMPTY_GRID,
    {},
    {},
    {},
    {},
    {
      dcf: skill('dcf'),
      memo: skill('memo'),
      'research:screen': skill('research:screen'),
    },
  )
  assert.deepEqual(Object.keys(toldOf(state, ['research'], ['memo']).skills).sort(), ['memo', 'research:screen'])
  assert.deepEqual(Object.keys(toldOf(state, [], []).skills), [])
})

test('told of one plugin, an agent reads what it brought and nothing else, and no block it has nothing for', () => {
  const state = tree(
    EMPTY_GRID,
    { 'core/note': NOTE, 'tradingview/chart': TV },
    {},
    { 'jaspers/sec': READY },
    { tradingview: plugin('tradingview', { views: ['tradingview/chart'] }), jaspers: plugin('jaspers') },
  )
  const chart = describePlugin(state, 'tradingview')
  assert.match(chart, /- tradingview\/chart: Chart\./)
  assert.doesNotMatch(chart, /core\/note|jaspers/)
  const server = describePlugin(state, 'jaspers')
  assert.match(server, /- jaspers\/sec: ready, tools without a source: screen_companies/)
  assert.doesNotMatch(server, /No views are installed|tradingview/)
})

test('reading a loop gives its record, its status, its tile with what the views in it show, and what was said with what each run did', () => {
  const frame = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f1' })
  const placed = {
    grid: inside(frame.grid, 'e1', {
      content: { kind: 'view', view: 'core/note' },
      state: { text: 'hi' },
      loop: 'f1',
    }),
  }
  const read = describeLoop(
    tree(placed.grid),
    WS,
    { ...NOTE_LOOP, brief: 'Keep the note.', plugins: ['news'] },
    'idle',
    [
      { question: 'write hi', answer: 'Done.', steps: ['Thinking', 'set: panels/e1/state'] },
      { question: 'and again', answer: '', steps: ['Thinking'], error: 'The provider refused.' },
    ],
    () => undefined,
  )
  assert.match(read, /^room_1: Note\n/)
  assert.match(read, /\nstatus: idle\n/)
  assert.match(read, /\nbrief: Keep the note\.\n/)
  assert.match(read, /\nplugins: news\n/)
  assert.match(read, /\nIts tile is e1 in window 1, holding:\ne2, view core\/note\.\nstate: \{"text":"hi"\}\n/)
  assert.match(read, /- asked: "write hi"\n  did: Thinking; set: panels\/e1\/state\n  said: Done\./)
  assert.match(read, /- asked: "and again"\n  did: Thinking\n  failed: The provider refused\./)
  // One nobody has spoken in yet says so.
  assert.match(
    describeLoop(tree(placed.grid), WS, NOTE_LOOP, 'working', [], () => undefined),
    /status: working\n[\s\S]*Nothing has been said in it yet\.$/,
  )
})

test('a view that threw in its frame exposes its error in focus, in its tile, and in read_room', () => {
  const frame = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f1' })
  const placed = inside(frame.grid, 'e1', {
    content: { kind: 'view', view: 'option-chain/table' },
    state: { symbol: 'FLWS' },
    loop: 'f1',
  })
  const failed = withLayout(placed, 'e1', failPanel(layoutOf(placed, 'e1'), 'e2', 'children is not defined').grid)
  const state = { ...tree(failed), loops: { [WS]: [NOTE_LOOP] } }
  assert.match(
    describeTiles(state, WS, NOTE_LOOP, () => undefined),
    /e2 \[0,0 8×6\] view option-chain\/table: "option-chain\/table" \(error: children is not defined\)  ← focused\nfree: \[8,0 8×12\] \[0,6 16×6\]\ne2, view option-chain\/table\.\nstate: \{"symbol":"FLWS"\}\noutput: null\nerror: children is not defined/,
  )
  assert.match(
    describeLoop(state, WS, NOTE_LOOP, 'idle', [], () => undefined),
    /Its tile is e1 in window 1, holding:\ne2, view option-chain\/table\.\nstate: \{"symbol":"FLWS"\}\noutput: null\nerror: children is not defined/,
  )
  const topFailed = failPanel(
    placeView(EMPTY_GRID, { content: { kind: 'view', view: 'core/note' }, state: { text: 'hi' } }).grid,
    'e1',
    'boom',
  ).grid
  assert.match(
    describeContext(tree(topFailed), WS, instructionsFor),
    /Focused element e1, view core\/note\.\nInstructions: .*\nstate: \{"text":"hi"\}\noutput: null\nerror: boom/,
  )
})

test('a tile that holds no view yet says so, to its agent and to whoever reads its work', () => {
  const placed = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f1' })
  const state = tree(placed.grid)
  assert.equal(
    describeTiles(state, WS, NOTE_LOOP, () => undefined),
    'Your tile, of room_1: e1 in window 1, [0,0 8×6] A1:H6. Nothing is inside it yet.',
  )
  assert.match(
    describeLoop(state, WS, NOTE_LOOP, 'working', [], () => undefined),
    /\nIts tile is e1 in window 1, with no view yet\.\n/,
  )
})

test('the focused tile of a piece of work is said by the work it is, since that is what "that" means to whoever routes', () => {
  const frame = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f1' })
  const grid = inside(frame.grid, 'e1', { content: { kind: 'view', view: 'core/note' }, loop: 'f1' })
  const state = { ...tree(grid), loops: { [WS]: [NOTE_LOOP] } }
  assert.equal(
    describeRound(state, WS, instructionsFor, CLOCK).split('\n')[0],
    'Focused element e1, the tile of room_1.',
  )
  const namedLoop = { ...NOTE_LOOP, title: 'Macro Rates' }
  const namedState = {
    ...tree(grid),
    loops: { [WS]: [namedLoop] },
    closedLoops: { [WS]: [{ ...NOTE_LOOP, id: 'f2', title: 'Gold Desk', desc: 'Gold chart' }] },
  }
  assert.equal(
    describeRound(namedState, WS, instructionsFor, CLOCK).split('\n')[0],
    'Focused element e1, the tile of room_1 ("Macro Rates").',
  )
  assert.match(
    describeLoops(namedState, WS, () => 'idle'),
    /- room_1 \("Macro Rates"\), idle: "Note"\. Tile: e1\.\nClosed work, which reopen_room brings back: room_2 \("Gold Desk"\), "Gold chart"\./,
  )
  assert.match(
    describeTiles(namedState, WS, namedLoop, () => undefined),
    /^Your tile, of room_1 \("Macro Rates"\): e1 in window 1/,
  )
  assert.match(
    describeLoop(namedState, WS, namedLoop, 'idle', [], () => undefined),
    /^room_1 \("Macro Rates"\): Note\n/,
  )
})

test("the tile primer says a piece of work's views are laid out inside its tile, on cells of its own, and says nothing of the window's cells", () => {
  const tile = tilePrimer({ cols: 20, rows: 10 })
  assert.match(tile, /^Your tile: /)
  assert.match(tile, /20 columns × 10 rows of its own/)
  assert.match(tile, /fitted to what is in it/)
  assert.doesNotMatch(tile, /write_cells|Cells:/)
})

test('the rules instruct the assistant to launch the Browser view when the user asks for Bloomberg', () => {
  assert.match(ROUTER_RULES, /Bloomberg/i)
  assert.match(ROUTER_RULES, /Browser/i)
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /Bloomberg/i)
    assert.match(rules, /core\/browser/)
  }
})

test('a task preface lists allowed commands for run_shell only while Pro mode is on', () => {
  const withShell = taskPreface('t4', ['tail -40 out/run.log', 'cat out/summary.json'], true)
  assert.match(withShell, /^This request is scheduled task t4, running on its own at its time:/)
  assert.match(
    withShell,
    /Pass one to run_shell exactly as it is written, whole, and it runs without asking[\s\S]*<command>\ntail -40 out\/run\.log\n<\/command>\n<command>\ncat out\/summary\.json\n<\/command>$/,
  )
  const withoutCommands = taskPreface('t4', [], true)
  assert.match(withoutCommands, /^This request is scheduled task t4, running on its own at its time:/)
  assert.doesNotMatch(withoutCommands, /<command>|run_shell/)
  const proModeOff = taskPreface('t4', ['tail -40 out/run.log'], false)
  assert.equal(proModeOff, withoutCommands)
  assert.doesNotMatch(proModeOff, /<command>|run_shell/)
})

test('the rules forbid unsolicited chart views on watchlist or table requests, fanning out one chart per symbol, and leaving extra views when narrowing to one', () => {
  assert.match(ROUTER_RULES, /never unrequested charts alongside a watchlist or table/i)
  assert.match(ROUTER_RULES, /indicators belong as columns/i)
  assert.match(ROUTER_RULES, /never one chart per symbol unless they asked for separate charts/i)
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /never add unsolicited chart views alongside a watchlist, screen, or table/i)
    assert.match(rules, /numeric columns inside the watchlist or table/i)
    assert.match(rules, /place one chart view.*rather than a separate chart tile per symbol/i)
    assert.match(rules, /replace or close the extra views in your tile so only the view they asked for remains/i)
  }
  assert.match(LOOP_PLACEMENT, /do not add chart views alongside a watchlist or table/i)
  assert.match(LOOP_PLACEMENT, /do not place a separate chart per symbol when one chart/i)
  assert.match(LOOP_PLACEMENT, /pass replace to place_view or call remove_element on the extra views/i)
  assert.match(LOOP_PLACEMENT, /old and new/i)
  // Preserves isolated room blindness from PR #122:
  assert.doesNotMatch(LOOP_PLACEMENT, /Other work has a tile of its own/i)
})

test("a room's agent is told the instructions of its own plugins' views from the start, and to place a plugin's own view rather than core/table", () => {
  const table: ViewInfo = {
    id: 'core/table',
    plugin: null,
    title: 'Table',
    renders: [],
    stateSchema: { type: 'object', properties: { source: { type: ['string', 'null'] } } },
  }
  const screener: ViewInfo = {
    id: 'screener-mcp/screener',
    plugin: 'screener-mcp',
    title: 'Screener',
    renders: ['screener-mcp/screen'],
    stateSchema: { type: 'object', properties: { filters: { type: 'array', items: { type: 'object' } } } },
  }
  const state = tree(
    EMPTY_GRID,
    { 'core/table': table, 'screener-mcp/screener': screener },
    {},
    {},
    { 'screener-mcp': plugin('screener-mcp', { views: ['screener-mcp/screener'] }) },
  )
  const lookup = (id: string): string | undefined =>
    id === 'screener-mcp/screener'
      ? 'This element is the whole screen: drive it by its state only.'
      : id === 'core/table'
        ? 'A generic table.'
        : undefined
  const told = describeInstalledFor(state, ['screener-mcp'], [], lookup)
  assert.match(
    told,
    /- screener-mcp\/screener: Screener\. Renders screener-mcp\/screen\. state: \{ filters\?: object\[\] \}\n  Instructions: This element is the whole screen: drive it by its state only\./,
  )
  // Built-in views stay one line in the installed block; only the work's own plugins' views carry their instructions up front.
  assert.doesNotMatch(told, /Instructions: A generic table\./)

  const fromUsePlugin = describePlugin(state, 'screener-mcp', lookup)
  assert.match(
    fromUsePlugin,
    /- screener-mcp\/screener: Screener\. Renders screener-mcp\/screen\. state: \{ filters\?: object\[\] \}\n  Instructions: This element is the whole screen: drive it by its state only\./,
  )
})

test('the rules and source catalog direct screening and rendered sources to the plugin view rather than core/table', () => {
  const screener: ViewInfo = {
    id: 'screener-mcp/screener',
    plugin: 'screener-mcp',
    title: 'Screener',
    renders: ['screener-mcp/screen'],
    stateSchema: { type: 'object', properties: {} },
  }
  const screen: SourceInfo = {
    ...SCREEN,
    id: 'screener-mcp/screen',
    plugin: 'screener-mcp',
  }
  const state = tree(
    EMPTY_GRID,
    { 'screener-mcp/screener': screener },
    { 'screener-mcp/screen': screen },
    { 'jaspers/sec': READY },
  )
  const context = describeContext(state, WS, instructionsFor, CLOCK)
  assert.match(
    context,
    /- screener-mcp\/screen: Screen companies\. — takes filters, \[limit\] \(rendered by screener-mcp\/screener\)/,
  )

  assert.match(ROUTER_RULES, /plugin's own view.*rather than a generic/i)
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /screener-mcp\/screener/)
    assert.match(rules, /never.*core\/table.*run_rows/i)
    assert.match(rules, /top 10/i)
  }
  assert.match(LOOP_PLACEMENT, /screener-mcp\/screener/)
  assert.match(LOOP_PLACEMENT, /core\/table/)
})

test('excel-export/export-tables is described with multi-sheet batching guidance so models pass 1–2 tables per round with the same filename', () => {
  const exportTables: SourceInfo = {
    id: 'excel-export/export-tables',
    plugin: 'excel-export',
    description:
      "Writes one or more tables to an .xlsx workbook (one sheet per table, bold frozen header, numeric cells, fitted column widths) in the plugin's exports folder and opens it. Answers the path, sheet names, and row counts.",
    parameterNames: 'tables: { title, columns[], rows[] }[], [filename]',
    connection: null,
    tool: null,
    internal: false,
  }
  const told = describePlugin(
    tree(
      EMPTY_GRID,
      {},
      { 'excel-export/export-tables': exportTables },
      {},
      {
        'excel-export': plugin('excel-export', {
          sources: ['excel-export/export-tables'],
          capabilities: ['files', 'state'],
        }),
      },
    ),
    'excel-export',
  )
  assert.match(
    told,
    /- excel-export\/export-tables: .* — takes tables: \{ title, columns\[\], rows\[\] \}\[\], \[filename\] \(for multi-sheet workbooks, pass 1–2 tables per round with the same filename; each call adds or updates sheets by title\)/,
  )
})

test('a loop agent is told to equip research/room analysts with needed ready connections such as earningscall/server via research/save-analyst before starting or posting to the room', () => {
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /research\/room/)
    assert.match(rules, /earningscall\/server/)
    assert.match(rules, /research\/save-analyst/)
  }
})

test('loop rules instruct the agent to call read_again on set-aside tool results rather than guessing or attributing items from memory', () => {
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /read_again/)
    assert.match(rules, /\[Set aside:/)
  }
})

test('the orchestrator is told to refine and expand rough, terse, or cross-room prompts into explicit self-contained instructions when starting or updating a room', () => {
  assert.match(
    ROUTER_RULES,
    /refine and expand rough, terse, voice-transcribed, or cross-room prompts into explicit, self-contained instructions/i,
  )
  assert.match(ROUTER_RULES, /unpack any referenced rooms, panels, or data first/i)
})

test('agent prompts instruct Central and room agents to include an "as of YYYY-MM-DD 10am PT" system-time stamp in responses and work product, and describeLoop includes exchange timestamps', () => {
  for (const rules of [ROUTER_RULES, LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /as of 2026-11-10 10am PT/)
    assert.match(rules, /system time/i)
  }
  const read = describeLoop(
    tree(EMPTY_GRID),
    WS,
    NOTE_LOOP,
    'idle',
    [{ at: Date.UTC(2026, 10, 10, 18, 0, 0), question: 'how old is the summary?', answer: 'Fresh.' }],
    () => undefined,
  )
  assert.match(
    read,
    /- asked: "how old is the summary\?"\n  when: as of 2026-11-\d{2} \d{1,2}(?::\d{2})?(?:am|pm) \S+\n  said: Fresh\./,
  )
})

test('orchestrator and room rules triage public-company SEC research vs web-based startup or non-SEC searches before opening research/room or agents/chat', () => {
  assert.match(ROUTER_RULES, /research\/room and agents\/chat are strictly for SEC-reporting public companies/i)
  assert.match(ROUTER_RULES, /private startups.*never.*research\/room or agents\/chat/i)
  assert.match(ROUTER_RULES, /search_web and fetch_page/i)
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /research\/room and agents\/chat.*SEC-reporting public companies/i)
    assert.match(rules, /private startup.*search_web and fetch_page/i)
    assert.match(rules, /never.*research\/room or agents\/chat/i)
  }
  assert.match(loopRules(false), /web-based startup or company profile.*full Markdown answer or profile in your reply/i)
})

test('describeLoops, describeLoop, and ROUTER_RULES identify shared teammate rooms and route prompts to them via update_room', () => {
  assert.match(ROUTER_RULES, /including a shared room owned by a teammate.*update_room/i)
  assert.match(ROUTER_RULES, /injects the prompt in message into their room agent over collaboration/i)

  const frame = placeView(EMPTY_GRID, { content: { kind: 'frame' }, loop: 'f5' })
  const sharedLoop = {
    ...NOTE_LOOP,
    id: 'f5',
    desc: 'Shared research memo',
    shareId: 'share-5',
    replica: { room: 'f1', tiles: {} },
  }
  const onlineState = {
    ...tree(frame.grid),
    loops: { [WS]: [sharedLoop] },
    collab: {
      connected: true,
      accountId: 'acct-bob',
      firstName: '',
      lastName: '',
      teammates: [],
      outgoingInvites: [],
      incomingInvites: [],
      shares: [
        {
          shareId: 'share-5',
          kind: 'room' as const,
          role: 'member' as const,
          ownerAccountId: 'acct-alice',
          ownerEmail: 'alice@fund.com',
          ownerOnline: true,
          title: 'Room 1',
          members: [],
          pendingEmails: [],
        },
      ],
      error: null,
    },
  }
  assert.match(
    describeLoops(onlineState, WS, () => 'idle'),
    /- room_5, idle, owned by alice@fund\.com: "Shared research memo"\. Tile: e1\./,
  )
  assert.match(
    describeLoop(onlineState, WS, sharedLoop, 'idle', [], () => undefined),
    /\nshared: owned by alice@fund\.com\n/,
  )

  const offlineState = {
    ...onlineState,
    collab: {
      ...onlineState.collab,
      shares: [{ ...onlineState.collab.shares[0]!, ownerOnline: false }],
    },
  }
  assert.match(
    describeLoops(offlineState, WS, () => 'idle'),
    /- room_5, idle, owned by alice@fund\.com \(offline\): "Shared research memo"\. Tile: e1\./,
  )
})

test('room-affiliated tasks show their room in workspace state, render per-room task lists, and carry a room-scoped preface', () => {
  const state = tree(EMPTY_GRID)
  const roomTask = {
    id: 't7',
    workspaceId: WS,
    roomId: 'f110',
    instructions: 'Post morning competitive intelligence brief',
    call: null,
    executeAt: CLOCK.now,
    every: 900_000,
    at: null,
    speak: 'always' as const,
    model: null,
    enabled: true,
    createdAt: CLOCK.now,
    runs: 0,
    lastRun: null,
    nextAt: CLOCK.now + 900_000,
    running: false,
    history: [],
    commands: [],
  }
  state.tasks = [roomTask]
  const lines = describeContext(state, WS, instructionsFor, CLOCK).split('\n')
  assert.ok(
    lines.includes(
      '- t7 [every 15 min, next 2026-09-14 09:27:00] in room_110: "Post morning competitive intelligence brief"',
    ),
  )

  const roomSection = describeRoomTasks([roomTask], CLOCK)
  assert.match(roomSection, /^Tasks for this room \(schedule_task, update_task, cancel_task; get tasks for details\):/)
  assert.match(
    roomSection,
    /- t7 \[every 15 min, next 2026-09-14 09:27:00\]: "Post morning competitive intelligence brief"/,
  )

  const preface = taskPreface('t7', [], false, true)
  assert.match(preface, /shown strictly inside this room's tile, never in Central/)

  const budgetPausedRoomTask = {
    ...roomTask,
    budgetPausedUntil: CLOCK.now + 36_000_000,
    nextAt: CLOCK.now + 36_000_000,
  }
  assert.match(
    describeRoomTasks([budgetPausedRoomTask], CLOCK),
    /- t7 \[every 15 min, paused \(daily budget\), resumes 2026-09-14 19:12:00\]: "Post morning competitive intelligence brief"/,
  )

  // When the active tab has no tasks of its own, tasks scheduled for rooms on other tabs still show in workspace_state
  // with their room, tab name, and clock-rule / market-hours schedule rather than disappearing behind "none".
  const multiTab = tree(EMPTY_GRID)
  multiTab.workspaces.push({ id: 'ws-bbg', name: 'BBG Market Watch' }, { id: 'ws-comps', name: 'Comps' })
  multiTab.tasks = [
    {
      ...roomTask,
      id: 't43',
      workspaceId: 'ws-bbg',
      roomId: 'f73',
      every: 900_000,
      at: {
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
        time: '09:30',
        until: '16:00',
        timeZone: 'America/New_York',
        marketOnly: true,
      },
      instructions: 'Refresh Bloomberg feed',
    },
    {
      ...roomTask,
      id: 't46',
      workspaceId: 'ws-comps',
      roomId: 'f110',
      every: null,
      at: {
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
        time: '09:30',
        timeZone: 'America/New_York',
        marketOnly: true,
      },
      instructions: 'Run daily competitive intelligence',
    },
  ]
  const multiLines = describeContext(multiTab, WS, instructionsFor, CLOCK).split('\n')
  assert.ok(multiLines.includes('Tasks on this workspace: none.'))
  assert.ok(
    multiLines.includes('Tasks on other tabs (schedule_task, update_task, cancel_task; get tasks for details):'),
  )
  assert.ok(
    multiLines.includes(
      '- t43 [every 15 min, every weekday from 09:30 to 16:00 America/New_York, when the market is open, next 2026-09-14 09:27:00] in room_73 (in BBG Market Watch): "Refresh Bloomberg feed"',
    ),
  )
  assert.ok(
    multiLines.includes(
      '- t46 [every weekday at 09:30 America/New_York, when the market is open, next 2026-09-14 09:27:00] in room_110 (in Comps): "Run daily competitive intelligence"',
    ),
  )
})

test('orchestrator and room rules separate environment-only room setup from task execution without fabricating a research prompt', () => {
  assert.match(ROUTER_RULES, /Clearly separate environment setup from task execution when calling create_room/i)
  assert.match(ROUTER_RULES, /mode: "setup"/)
  assert.match(ROUTER_RULES, /views: \["agents\/agents"\]/)
  assert.match(ROUTER_RULES, /never fabricate a research prompt or kick off research on your own/i)
  assert.match(ROUTER_RULES, /mode: "run"/)
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /agents\/agents/)
    assert.match(
      rules,
      /without a specific research question or task from the user, place the view in its idle\/ready state \(leaving prompt empty/i,
    )
  }
})

test('orchestrator and room rules triage live intraday movers away from screener-mcp/screener and replace misrouted rooms immediately on the grid', () => {
  assert.match(ROUTER_RULES, /Triage stock screens vs\. live market movers before routing/i)
  assert.match(
    ROUTER_RULES,
    /screener-mcp\/screener is strictly for fundamental, SEC-filing, and earnings-transcript screens/i,
  )
  assert.match(
    ROUTER_RULES,
    /best performers, top gainers, biggest losers.*never route them to screener-mcp\/screener/i,
  )
  assert.match(ROUTER_RULES, /yfinance\/markets.*all_gainers.*all_losers/i)
  assert.match(
    ROUTER_RULES,
    /corrects a misrouted or broken room.*close_room.*immediately call create_room.*rather than only closing it/i,
  )
  for (const rules of [LOOP_RULES, loopRules(false)]) {
    assert.match(rules, /screener-mcp\/screener for fundamental\/SEC screens.*never for live intraday movers/i)
    assert.match(rules, /yfinance\/markets with list "all_gainers"\/"all_losers"/i)
  }
  assert.match(LOOP_PLACEMENT, /yfinance\/markets for live intraday market movers/i)
})
