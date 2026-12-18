import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ORCHESTRATOR_TOOLS } from '../loops/loops.ts'
import {
  afterQuietRun,
  afterRun,
  allowedTaskToolNames,
  checkCommands,
  checkRoomId,
  checkTaskInput,
  clearExpiredBudgetPauses,
  hasPendingBudgetTaskBefore,
  isBudgetPaused,
  isRoomOrSqlWatch,
  missingInRun,
  needsShellInRun,
  nextAfterBudgetReset,
  normalizeLoadedTask,
  pauseTasksForDailyBudget,
  resumeBudgetPausedTasks,
  routeTaskOutput,
  SHELL_TOOL,
  TASK_EXCLUDED_TOOLS,
  TASK_MODEL_MAX,
  TASK_PRO_MODE_OFF,
  taskKindOf,
  taskNeedsEdit,
  taskObserveOf,
  taskSpeaks,
  taskTargetRoomOf,
  usesModelAlways,
  computeNext,
  dueTasks,
  earliestNext,
  everyText,
  formatAsOf,
  formatLocal,
  formatLocalStamp,
  isDue,
  isSleepWakeError,
  isWakeLag,
  nextAfter,
  parseAt,
  pruneFinished,
  resolveWakeGrace,
  scheduleText,
  HISTORY_MAX,
  HISTORY_RESULT_MAX,
  RESULT_MAX,
  runNotice,
  shortLocal,
  shouldDeferTaskRun,
  taskStatus,
  wakeGraceDelayMs,
  wakeGrids,
  WAKE_GRACE_MS,
  type Task,
} from './tasks.ts'
import { EMPTY_GRID, panelOf, placeFramed, type PanelContent } from '../grid/grid.ts'

/** 2026-09-14 09:00:00 UTC. */
const T0 = Date.UTC(2026, 8, 14, 9, 0, 0)
const S = 1000
const MIN = 60 * S
const DAY = 24 * 60 * MIN

function task(over: Partial<Task> = {}): Task {
  const id = over.id ?? 't1'
  return {
    id,
    workspaceId: 'ws-1',
    instructions: 'Refresh e3',
    model: null,
    at: null,
    speak: 'always',
    call: { tool: 'refresh_element', input: { elementId: id === 't1' ? 'e3' : `e_${id}` } },
    executeAt: T0,
    every: 30 * S,
    enabled: true,
    createdAt: T0,
    runs: 0,
    lastRun: null,
    nextAt: T0,
    running: false,
    history: [],
    commands: [],
    ...over,
  }
}

test('nextAfter keeps the phase: the first slot on or after from', () => {
  assert.equal(nextAfter(T0, 30 * S, T0 - 5 * S), T0)
  assert.equal(nextAfter(T0, 30 * S, T0), T0)
  assert.equal(nextAfter(T0, 30 * S, T0 + 1), T0 + 30 * S)
  assert.equal(nextAfter(T0, 30 * S, T0 + 45 * S), T0 + 60 * S)
  // Days later, a daily task is still on its hour.
  assert.equal(nextAfter(T0, DAY, T0 + 3 * DAY + 1), T0 + 4 * DAY)
})

test('a one-shot is next at its time until a run on or after it, and a later time re-arms it', () => {
  const once = task({ every: null })
  assert.equal(computeNext(once, T0 - MIN), T0)
  // Past and never run: still due, so a missed one-shot runs once.
  assert.equal(computeNext(once, T0 + MIN), T0)
  const ran = { ...once, lastRun: { at: T0 + 2 * S, ok: true, result: '', ms: 10 } }
  assert.equal(computeNext(ran, T0 + MIN), null)
  assert.equal(computeNext({ ...ran, executeAt: T0 + DAY }, T0 + MIN), T0 + DAY)
})

test('a recurring task is next at its start, or at the first slot on or after now when the start has passed', () => {
  assert.equal(computeNext(task(), T0), T0)
  assert.equal(computeNext(task(), T0 - MIN), T0)
  assert.equal(computeNext(task(), T0 + 31 * S), T0 + 60 * S)
})

test('after a run the next slot follows the end of the run, so slots that passed during a long one are skipped', () => {
  const quick = { ...task(), lastRun: { at: T0, ok: true, result: '', ms: 0 } }
  assert.equal(computeNext(quick, T0), T0 + 30 * S)
  const slow = { ...task(), lastRun: { at: T0, ok: true, result: '', ms: 70 * S } }
  assert.equal(computeNext(slow, T0 + 70 * S), T0 + 90 * S)
})

test('due means enabled, not running, and next on or before now', () => {
  assert.equal(isDue(task(), T0), true)
  assert.equal(isDue(task(), T0 - 1), false)
  assert.equal(isDue(task({ enabled: false }), T0), false)
  assert.equal(isDue(task({ running: true }), T0), false)
  assert.equal(isDue(task({ nextAt: null }), T0), false)
  assert.deepEqual(
    dueTasks([task(), task({ id: 't2', nextAt: T0 + S })], T0).map((t) => t.id),
    ['t1'],
  )
})

test('the earliest next time among pending tasks, and none when nothing is pending', () => {
  assert.equal(earliestNext([]), null)
  assert.equal(earliestNext([task({ enabled: false })]), null)
  assert.equal(earliestNext([task({ nextAt: null })]), null)
  assert.equal(
    earliestNext([
      task({ nextAt: T0 + MIN }),
      task({ id: 't2', nextAt: T0 + S }),
      task({ id: 't3', nextAt: T0, running: true }),
    ]),
    T0 + S,
  )
})

test('a refresh_element task waits while another task on its workspace is due or running', () => {
  const fetchTask = task({
    id: 't1',
    workspaceId: 'ws-1',
    call: { tool: 'run_source', input: { source: 'alpaca/positions' } },
    nextAt: T0,
  })
  const askTask = task({
    id: 't2',
    workspaceId: 'ws-1',
    call: null,
    instructions: 'Update portfolio SQL',
    nextAt: T0,
  })
  const refresh8 = task({
    id: 't3',
    workspaceId: 'ws-1',
    call: { tool: 'refresh_element', input: { elementId: 'e8' } },
    nextAt: T0,
  })
  const refresh10 = task({
    id: 't4',
    workspaceId: 'ws-1',
    call: { tool: 'refresh_element', input: { elementId: 'e10' } },
    nextAt: T0,
  })
  const otherWorkspaceRefresh = task({
    id: 't5',
    workspaceId: 'ws-2',
    call: { tool: 'refresh_element', input: { elementId: 'e1' } },
    nextAt: T0,
  })

  // When both data tasks and refresh_element tasks are due on ws-1, the data tasks start first;
  // another workspace's refresh_element task is unaffected.
  assert.deepEqual(
    dueTasks([fetchTask, askTask, refresh8, refresh10, otherWorkspaceRefresh], T0).map((t) => t.id),
    ['t1', 't2', 't5'],
  )

  // While a non-refresh task on ws-1 is running, ws-1's refresh_element tasks stay held back and do not arm a 0ms timer.
  const whileRunning = [{ ...fetchTask, running: true }, refresh8, refresh10]
  assert.deepEqual(dueTasks(whileRunning, T0), [])
  assert.equal(earliestNext(whileRunning), null)

  // Once the data task finishes and moves to its next slot, the refresh_element tasks are due together at once.
  const afterFetch = [
    afterRun({ ...fetchTask, running: true }, { at: T0, ok: true, result: 'ok', ms: 500 }),
    refresh8,
    refresh10,
  ]
  assert.equal(earliestNext(afterFetch), T0)
  assert.deepEqual(
    dueTasks(afterFetch, T0 + 500).map((t) => t.id),
    ['t3', 't4'],
  )

  // When a refresh_element task's nextAt lands a split-second before a data task on the same workspace,
  // it waits for the data task to run and finish rather than reading stale store rows first.
  const slightlyLaterFetch = task({
    id: 't1',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0 + 400,
    nextAt: T0 + 400,
    call: { tool: 'run_source', input: { source: 'yfinance/quote' } },
  })
  const slightlyEarlierRefresh = [slightlyLaterFetch, refresh8, refresh10]
  assert.equal(earliestNext(slightlyEarlierRefresh), T0 + 400)
  assert.deepEqual(dueTasks(slightlyEarlierRefresh, T0), [])
  assert.deepEqual(
    dueTasks(slightlyEarlierRefresh, T0 + 400).map((t) => t.id),
    ['t1'],
  )
  const afterSlightlyLaterFetch = [
    afterRun({ ...slightlyLaterFetch, running: true }, { at: T0 + 400, ok: true, result: 'ok', ms: 300 }),
    refresh8,
    refresh10,
  ]
  assert.equal(earliestNext(afterSlightlyLaterFetch), T0)
  assert.deepEqual(
    dueTasks(afterSlightlyLaterFetch, T0 + 700).map((t) => t.id),
    ['t3', 't4'],
  )
})

test('panel set tasks wait for workspace data tasks and run one at a time per panel target on wake', () => {
  const quoteFetch = task({
    id: 't11',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0,
    nextAt: T0,
    call: { tool: 'run_source', input: { source: 'yfinance/quote' } },
  })
  const tableToggleA = task({
    id: 't12',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0,
    nextAt: T0,
    call: { tool: 'set', input: { path: 'panels/e46/state/sql', value: 'SELECT 1' } },
  })
  const chartToggleA = task({
    id: 't13',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0,
    nextAt: T0,
    call: { tool: 'set', input: { path: 'panels/e113/state/sql', value: 'SELECT 1' } },
  })
  const tableToggleB = task({
    id: 't14',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0 + 30 * S,
    nextAt: T0 + 30 * S,
    call: { tool: 'set', input: { path: 'panels/e46/state/sql', value: 'SELECT 1 -- toggle' } },
  })
  const chartToggleB = task({
    id: 't15',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0 + 30 * S,
    nextAt: T0 + 30 * S,
    call: { tool: 'set', input: { path: 'panels/e113/state/sql', value: 'SELECT 1 -- toggle' } },
  })
  const watchlistRefresh = task({
    id: 't20',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0,
    nextAt: T0,
    call: { tool: 'refresh_element', input: { elementId: 'e7' } },
  })

  const wakeTime = T0 + 10 * MIN
  const allOverdue = [quoteFetch, tableToggleA, chartToggleA, tableToggleB, chartToggleB, watchlistRefresh]

  // On wake, only the data fetch task starts; panel set and refresh_element tasks wait for it.
  assert.deepEqual(
    dueTasks(allOverdue, wakeTime).map((t) => t.id),
    ['t11'],
  )
  assert.equal(earliestNext([{ ...quoteFetch, running: true }, tableToggleA, chartToggleA, watchlistRefresh]), null)

  // Once the quote fetch finishes, one task per panel target (t12 on e46, t13 on e113, t20 on e7) starts;
  // duplicate overdue tasks targeting the same panels (t14 on e46, t15 on e113) wait until t12/t13 finish.
  const afterQuoteFetch = [
    afterRun({ ...quoteFetch, running: true }, { at: wakeTime, ok: true, result: 'ok', ms: 200 }),
    tableToggleA,
    chartToggleA,
    tableToggleB,
    chartToggleB,
    watchlistRefresh,
  ]
  assert.deepEqual(
    dueTasks(afterQuoteFetch, wakeTime + 200).map((t) => t.id),
    ['t12', 't13', 't20'],
  )

  // While t12 and t13 are running, t14 and t15 remain held back.
  const whileFirstTogglesRun = [
    afterQuoteFetch[0]!,
    { ...tableToggleA, running: true },
    { ...chartToggleA, running: true },
    tableToggleB,
    chartToggleB,
    { ...watchlistRefresh, running: true },
  ]
  assert.deepEqual(dueTasks(whileFirstTogglesRun, wakeTime + 200), [])
  assert.equal(earliestNext(whileFirstTogglesRun), wakeTime + 60 * S)

  // Once t12 and t13 finish, t14 and t15 become due.
  const afterFirstToggles = [
    afterQuoteFetch[0]!,
    afterRun({ ...tableToggleA, running: true }, { at: wakeTime + 200, ok: true, result: 'ok', ms: 250 }),
    afterRun({ ...chartToggleA, running: true }, { at: wakeTime + 200, ok: true, result: 'ok', ms: 250 }),
    tableToggleB,
    chartToggleB,
    afterRun({ ...watchlistRefresh, running: true }, { at: wakeTime + 200, ok: true, result: 'ok', ms: 250 }),
  ]
  assert.equal(earliestNext(afterFirstToggles), T0 + 30 * S)
  assert.deepEqual(
    dueTasks(afterFirstToggles, wakeTime + 450).map((t) => t.id),
    ['t14', 't15'],
  )

  // Two due refresh_element tasks targeting the same panel also run one at a time.
  const duplicateWatchlistRefresh = task({
    id: 't21',
    workspaceId: 'ws-1',
    every: 60 * S,
    executeAt: T0 + 30 * S,
    nextAt: T0 + 30 * S,
    call: { tool: 'refresh_element', input: { elementId: 'e7' } },
  })
  assert.deepEqual(
    dueTasks([watchlistRefresh, duplicateWatchlistRefresh], wakeTime).map((t) => t.id),
    ['t20'],
  )
  assert.deepEqual(dueTasks([{ ...watchlistRefresh, running: true }, duplicateWatchlistRefresh], wakeTime), [])
  assert.equal(earliestNext([{ ...watchlistRefresh, running: true }, duplicateWatchlistRefresh]), null)
})

test('wakeGrids refreshes data and plugin views on visible workspaces while skipping inactive tabs, browsers, and panels with due refresh or set tasks', () => {
  const view = (id: string): PanelContent => ({ kind: 'view', view: id })
  let activeGrid = EMPTY_GRID
  const optionsChain = placeFramed(activeGrid, {
    rect: { x: 0, y: 0, w: 8, h: 6 },
    content: view('options/chain'),
    state: { symbol: 'FLWS' },
    loop: 'f1',
  })
  activeGrid = optionsChain.grid
  const fredExplorer = placeFramed(activeGrid, {
    rect: { x: 8, y: 0, w: 8, h: 6 },
    content: view('fred/explorer'),
    state: { series: 'FEDFUNDS' },
    loop: 'f2',
  })
  activeGrid = fredExplorer.grid
  const sqlTableWithTask = placeFramed(activeGrid, {
    rect: { x: 0, y: 6, w: 8, h: 6 },
    content: view('core/table'),
    state: { sql: 'SELECT 1' },
    loop: 'f3',
  })
  activeGrid = sqlTableWithTask.grid
  const watchlistWithRoomTask = placeFramed(activeGrid, {
    rect: { x: 8, y: 6, w: 8, h: 6 },
    content: view('yfinance/watchlist'),
    state: {},
    loop: 'f4',
  })
  activeGrid = watchlistWithRoomTask.grid

  const inactiveView = placeFramed(EMPTY_GRID, {
    rect: { x: 0, y: 0, w: 8, h: 6 },
    content: view('options/chain'),
    state: { symbol: 'SPY' },
  })
  const detachedView = placeFramed(EMPTY_GRID, {
    rect: { x: 0, y: 0, w: 8, h: 6 },
    content: view('core/chart'),
    state: { sql: 'SELECT 1' },
  })

  const wakeTime = T0 + 10 * MIN
  const nextGrids = wakeGrids(
    {
      workspaces: [
        { id: 'ws-active', name: 'Retail Portfolio Watch' },
        { id: 'ws-inactive', name: 'Tab 2' },
        { id: 'ws-detached', name: 'Detached', window: 2 },
      ],
      currentWorkspaceId: 'ws-active',
      windows: [2],
      grids: {
        'ws-active': { 1: activeGrid },
        'ws-inactive': { 1: inactiveView.grid },
        'ws-detached': { 2: detachedView.grid },
      },
      loops: {
        'ws-active': {
          seq: 4,
          list: [
            { id: 'f1', desc: 'Options', brief: '', plugins: [], skills: [], createdAt: T0 },
            { id: 'f2', desc: 'FRED', brief: '', plugins: [], skills: [], createdAt: T0 },
            { id: 'f3', desc: 'Table', brief: '', plugins: [], skills: [], createdAt: T0 },
            { id: 'f4', desc: 'Watchlist', brief: '', plugins: [], skills: [], createdAt: T0 },
          ],
        },
      },
      tasks: [
        task({
          id: 't12',
          workspaceId: 'ws-active',
          nextAt: T0,
          call: { tool: 'set', input: { path: `panels/${sqlTableWithTask.element.id}/state/sql`, value: 'SELECT 1' } },
        }),
        task({
          id: 't20',
          workspaceId: 'ws-active',
          nextAt: T0,
          call: { tool: 'refresh_element', input: { elementId: 'room_4' } },
        }),
      ],
    },
    wakeTime,
  )

  const wokenActive = nextGrids['ws-active']![1]!
  // Views without a scheduled task on the active workspace get refreshedAt stamped on wake.
  assert.equal(panelOf(wokenActive, optionsChain.panel.id).refreshedAt, wakeTime)
  assert.equal(panelOf(wokenActive, fredExplorer.panel.id).refreshedAt, wakeTime)
  // Views with a due set or refresh_element task (including by room_N name) are left to their task.
  assert.equal(panelOf(wokenActive, sqlTableWithTask.panel.id).refreshedAt, null)
  assert.equal(panelOf(wokenActive, watchlistWithRoomTask.panel.id).refreshedAt, null)
  // Detached window workspaces also refresh their data views on wake.
  assert.equal(panelOf(nextGrids['ws-detached']![2]!, detachedView.panel.id).refreshedAt, wakeTime)
  // Inactive tabs are untouched until selected.
  assert.equal(nextGrids['ws-inactive']![1], inactiveView.grid)
})

test('isWakeLag detects a timer firing after an OS sleep or event-loop lag spike', () => {
  assert.equal(WAKE_GRACE_MS, 5 * S)
  assert.equal(isWakeLag(null, T0), false)
  assert.equal(isWakeLag(T0, T0 + 50), false)
  assert.equal(isWakeLag(T0, T0 + WAKE_GRACE_MS - 1), false)
  assert.equal(isWakeLag(T0, T0 + WAKE_GRACE_MS), true)
  assert.equal(isWakeLag(T0, T0 + 550 * S), true)
})

test('afterRun records the run, caps its result, counts it, and moves to the next slot', () => {
  const next = afterRun(task({ running: true }), { at: T0, ok: true, result: 'x'.repeat(RESULT_MAX + 10), ms: 5 })
  assert.equal(next.runs, 1)
  assert.equal(next.running, false)
  assert.equal(next.lastRun?.result.length, RESULT_MAX)
  assert.equal(next.nextAt, T0 + 30 * S)
  const once = afterRun(task({ every: null }), { at: T0, ok: false, result: 'boom', ms: 5 })
  assert.equal(once.nextAt, null)
  assert.equal(taskStatus(once), 'failed')
})

test('status is derived', () => {
  assert.equal(taskStatus(task()), 'scheduled')
  assert.equal(taskStatus(task({ running: true })), 'running')
  assert.equal(taskStatus(task({ enabled: false })), 'paused')
  assert.equal(
    taskStatus(task({ every: null, nextAt: null, lastRun: { at: T0, ok: true, result: '', ms: 1 } })),
    'done',
  )
})

test('checkTaskInput refuses what a task cannot be and trims what it can', () => {
  const ok = { toolExists: (name: string) => name === 'refresh_element' }
  const input = {
    workspaceId: 'ws-1',
    instructions: '  Refresh e3 ',
    executeAt: T0 - DAY,
    every: 5 * S,
    at: null,
    speak: 'always' as const,
    call: { tool: 'refresh_element', input: { elementId: 'e3' } },
  }
  const checked = checkTaskInput(input, ok)
  assert.equal(checked.instructions, 'Refresh e3')
  // A start in the past is allowed: it means now.
  assert.equal(checked.executeAt, T0 - DAY)
  assert.throws(() => checkTaskInput({ ...input, instructions: ' ' }, ok), /instructions must be 1 to 1000/)
  assert.throws(
    () => checkTaskInput({ ...input, instructions: 'x'.repeat(1001) }, ok),
    /instructions must be 1 to 1000/,
  )
  assert.throws(() => checkTaskInput({ ...input, every: 500 }, ok), /at least 1 s for a call/)
  assert.throws(() => checkTaskInput({ ...input, call: null, every: 30 * S }, ok), /at least 60 s for instructions/)
  assert.throws(
    () => checkTaskInput({ ...input, call: { tool: 'set_secret', input: {} } }, ok),
    /cannot call set_secret/,
  )
  assert.throws(() => checkTaskInput({ ...input, call: { tool: 'nope', input: {} } }, ok), /Unknown tool nope/)
  assert.equal(checkTaskInput({ ...input, call: null, every: null }, ok).every, null)
})

test('instructions that name a tool a run does not have are caught when the task is made, not at every run', () => {
  assert.equal(missingInRun('Each run: ask_user whether to go on, then place the results in window 2.'), 'ask_user')
  assert.equal(missingInRun('When it is done, cancel_task this task.'), 'cancel_task')
  // A skill is written only with the user's yes, and nobody is there to give one.
  assert.equal(missingInRun('Each Friday, write_skill what worked this week.'), 'write_skill')
  // A command is a run's to make: it is checked against what the user allowed the task, not left out.
  assert.equal(missingInRun('Each run: run_shell `tail -40 out/run.log`.'), undefined)
  assert.equal(needsShellInRun('Each run: run_shell `tail -40 out/run.log`.'), true)
  assert.equal(needsShellInRun('Refresh e3 and say what changed.'), false)
  assert.equal(needsShellInRun('Note the prerun_shell_log figures.'), false)
  assert.equal(ORCHESTRATOR_TOOLS.includes(SHELL_TOOL), true)
  assert.equal(TASK_EXCLUDED_TOOLS.includes(SHELL_TOOL), false)
  // A whole name only: a word that merely holds one is not a tool being asked for.
  assert.equal(missingInRun('Refresh e3 and say what changed.'), undefined)
  assert.equal(missingInRun('Note the preask_userland figures.'), undefined)
})

test('tasks cannot install plugins or skills, add connections, or publish a plugin or skill', () => {
  for (const tool of ['install_plugin', 'install_skill', 'add_connection', 'publish_plugin', 'publish_skill']) {
    assert.throws(() => checkTaskInput({ ...task(), call: { tool, input: {} } }, { toolExists: () => true }), {
      message: `A task cannot call ${tool}.`,
    })
    assert.equal(missingInRun(`Each run: ${tool}.`), tool)
  }
})

test('a task carries the commands the user allowed it: whole scripts, trimmed, each once, and only a few', () => {
  const ok = { toolExists: () => true }
  const input = {
    workspaceId: 'ws-1',
    instructions: 'Check the backtest',
    executeAt: T0,
    every: 5 * MIN,
    at: null,
    speak: 'always' as const,
    call: null,
  }
  // Nothing given is nothing allowed, which is every task made before this and every one from the Tasks pane.
  assert.deepEqual(checkTaskInput(input, ok).commands, [])
  assert.deepEqual(
    checkTaskInput(
      { ...input, commands: [' tail -40 out/run.log ', 'tail -40 out/run.log', 'cat out/summary.json'] },
      ok,
    ).commands,
    ['tail -40 out/run.log', 'cat out/summary.json'],
  )
  assert.throws(() => checkTaskInput({ ...input, commands: ['  '] }, ok), /commands are the scripts/)
  assert.throws(() => checkTaskInput({ ...input, commands: ['x'.repeat(10_001)] }, ok), /10,000 characters/)
  assert.throws(() => checkTaskInput({ ...input, commands: ['a', 'b', 'c', 'd', 'e', 'f'] }, ok), /at most 5 commands/)
  // A call is one of the app's own tools; a command belongs to a run of the instructions.
  assert.throws(
    () => checkTaskInput({ ...input, call: { tool: 'run_shell', input: { command: 'ls' } } }, ok),
    /cannot be run_shell/,
  )
})

test('when Pro mode is off, shell commands and run_shell instructions are refused while tasks without them still pass', () => {
  assert.equal(missingInRun('Each run: run_shell `tail -40 out/run.log`.', true), undefined)
  assert.equal(missingInRun('Each run: run_shell `tail -40 out/run.log`.', false), 'run_shell')
  assert.deepEqual(checkCommands(undefined, false), [])
  assert.deepEqual(checkCommands([], false), [])
  assert.throws(() => checkCommands(['tail -40 out/run.log'], false), { message: TASK_PRO_MODE_OFF })

  const off = { toolExists: () => true, proMode: false }
  const input = {
    workspaceId: 'ws-1',
    instructions: 'Check the backtest',
    executeAt: T0,
    every: 5 * MIN,
    at: null,
    speak: 'always' as const,
    call: null,
  }
  assert.deepEqual(checkTaskInput(input, off).commands, [])
  assert.deepEqual(checkTaskInput({ ...input, commands: [] }, off).commands, [])
  assert.throws(() => checkTaskInput({ ...input, commands: ['tail -40 out/run.log'] }, off), {
    message: TASK_PRO_MODE_OFF,
  })
  assert.throws(() => checkTaskInput({ ...input, call: { tool: 'run_shell', input: { command: 'ls' } } }, off), {
    message: TASK_PRO_MODE_OFF,
  })
  assert.throws(() => checkTaskInput({ ...input, instructions: 'Each run: run_shell `tail -40 out/run.log`.' }, off), {
    message: TASK_PRO_MODE_OFF,
  })
})

test("a task may name its model, and nothing but its length is checked, since the name is the provider's", () => {
  const ok = { toolExists: () => true }
  const input = {
    workspaceId: 'ws-1',
    instructions: 'Say what changed',
    executeAt: T0,
    every: null,
    at: null,
    speak: 'always' as const,
    call: null,
  }
  // Left out, empty, or blank all mean the app's model, so a task never carries a name that is not one.
  assert.equal(checkTaskInput(input, ok).model, null)
  assert.equal(checkTaskInput({ ...input, model: '' }, ok).model, null)
  assert.equal(checkTaskInput({ ...input, model: '  ' }, ok).model, null)
  assert.equal(checkTaskInput({ ...input, model: ' claude-haiku-4-5 ' }, ok).model, 'claude-haiku-4-5')
  assert.throws(() => checkTaskInput({ ...input, model: 'x'.repeat(TASK_MODEL_MAX + 1) }, ok), /at most 200 characters/)
})

test('everyText says an interval the way a person would', () => {
  assert.equal(everyText(30 * S), '30 s')
  assert.equal(everyText(90 * S), '1 min 30 s')
  assert.equal(everyText(5 * MIN), '5 min')
  assert.equal(everyText(90 * MIN), '1 h 30 min')
  assert.equal(everyText(DAY), '24 h')
  assert.equal(everyText(7 * DAY), '7 d')
})

test('parseAt reads now, a number, and an ISO date-time, and names the format otherwise', () => {
  assert.equal(parseAt(undefined, T0), T0)
  assert.equal(parseAt('', T0), T0)
  assert.equal(parseAt('now', T0), T0)
  assert.equal(parseAt(T0 + MIN, T0), T0 + MIN)
  assert.equal(parseAt('2026-09-15T09:00:00Z', T0), Date.UTC(2026, 8, 15, 9))
  assert.throws(() => parseAt('tomorrow', T0), /ISO 8601/)
})

test('formatLocal writes a time in a zone as YYYY-MM-DD HH:mm:ss', () => {
  assert.equal(formatLocal(T0, 'UTC'), '2026-09-14 09:00:00')
  assert.equal(formatLocal(T0, 'America/New_York'), '2026-09-14 05:00:00')
})

test("pruneFinished keeps a workspace's newest finished tasks, every task that will still run, and other workspaces' tasks, in order", () => {
  const done = (id: string, workspaceId = 'ws-1'): Task =>
    task({ id, workspaceId, every: null, nextAt: null, lastRun: { at: T0, ok: true, result: '', ms: 1 } })
  const tasks = [
    done('t1'),
    done('t0', 'ws-2'),
    task({ id: 't2' }),
    done('t3'),
    done('t4'),
    task({ id: 't5', enabled: false }),
    task({ id: 't6', nextAt: null, running: true }),
  ]
  assert.deepEqual(
    pruneFinished(tasks, 'ws-1', 2).map((t) => t.id),
    ['t0', 't2', 't3', 't4', 't5', 't6'],
  )
  assert.equal(pruneFinished(tasks, 'ws-1', 3), tasks)
  assert.equal(
    pruneFinished(tasks, 'ws-2', 0).some((t) => t.id === 't0'),
    false,
  )
})

test('shortLocal leaves the date out when it is today where the reader is', () => {
  assert.equal(shortLocal(T0 + 30 * S, T0, 'UTC'), '09:00:30')
  assert.equal(shortLocal(T0 + DAY, T0, 'UTC'), '2026-09-15 09:00:00')
  // 01:00 UTC on the 15th is still the 14th in New York.
  assert.equal(shortLocal(Date.UTC(2026, 8, 15, 1), T0, 'America/New_York'), '21:00:00')
})

test('afterRun keeps the runs before the last, newest first, shortened and capped', () => {
  const run = (at: number, result: string) => ({ at, ok: true, result, ms: 1 })
  let t = task({ every: 1000 })
  for (let i = 1; i <= HISTORY_MAX + 3; i++)
    t = afterRun(t, run(T0 + i * 1000, `run ${i} ${'x'.repeat(HISTORY_RESULT_MAX)}`))
  assert.equal(t.lastRun?.at, T0 + (HISTORY_MAX + 3) * 1000)
  assert.equal(t.history.length, HISTORY_MAX)
  assert.deepEqual(
    t.history.map((r) => r.at),
    Array.from({ length: HISTORY_MAX }, (_, i) => T0 + (HISTORY_MAX + 2 - i) * 1000),
  )
  assert.ok(t.history.every((r) => r.result.length <= HISTORY_RESULT_MAX))
  assert.equal(afterRun(task(), run(T0, 'first')).history.length, 0)
})

test('an answer is told, and an empty one is the model staying silent', () => {
  const ask = task({ call: null })
  assert.equal(runNotice('t1', ask, { ok: true, result: 'SPY is at 761.02.', changed: false }), 't1: SPY is at 761.02.')
  assert.equal(runNotice('t1', ask, { ok: true, result: '', changed: false }), null)
  assert.equal(runNotice('t1', ask, { ok: true, result: ' \n', changed: false }), null)
})

test('a call that went well is quiet, unless it is a watch that found a change', () => {
  const watch = task({ speak: 'changed', call: { tool: 'get', input: { path: 'panels/e3/output' } } })
  assert.equal(runNotice('t2', watch, { ok: true, result: '{"price":759.4}', changed: false }), null)
  assert.equal(runNotice('t2', watch, { ok: true, result: 'SPY crossed 760.', changed: true }), 't2: SPY crossed 760.')
  assert.equal(runNotice('t2', watch, { ok: true, result: '', changed: true }), null)
  assert.equal(runNotice('t3', task(), { ok: true, result: 'refreshed', changed: false }), null)
})

test('a failure is told once, the first of a streak', () => {
  const failed = { at: T0, ok: false, result: 'down', ms: 5 }
  const fine = { at: T0, ok: true, result: '', ms: 5 }
  const daily = { every: 24 * 60 * 60 * S }
  assert.equal(runNotice('t1', task(daily), { ok: false, result: 'down', changed: false }), 't1 failed: down')
  assert.equal(
    runNotice('t1', task({ ...daily, lastRun: fine }), { ok: false, result: 'down', changed: false }),
    't1 failed: down',
  )
  assert.equal(
    runNotice('t1', task({ ...daily, lastRun: failed }), { ok: false, result: 'down', changed: false }),
    null,
  )
  assert.equal(
    runNotice('t1', task({ every: null, lastRun: fine }), { ok: false, result: 'down', changed: false }),
    't1 failed: down',
  )
})

test('a task that runs every few minutes tells a failure at its second in a row, not one the next run recovers from', () => {
  const failed = { at: T0, ok: false, result: 'fetch failed', ms: 5 }
  const fine = { at: T0, ok: true, result: '', ms: 5 }
  const minutely = { every: 60 * S }
  const run = { ok: false, result: 'fetch failed', changed: false }
  // The refresh that runs as the computer wakes, before the network is back.
  assert.equal(runNotice('t10', task({ ...minutely, lastRun: fine, history: [fine] }), run), null)
  assert.equal(runNotice('t10', task({ ...minutely }), run), null)
  // Still failing a minute later: now it is said, once.
  assert.equal(
    runNotice('t10', task({ ...minutely, lastRun: failed, history: [fine] }), run),
    't10 failed: fetch failed',
  )
  assert.equal(runNotice('t10', task({ ...minutely, lastRun: failed }), run), 't10 failed: fetch failed')
  assert.equal(runNotice('t10', task({ ...minutely, lastRun: failed, history: [failed, fine] }), run), null)
  // Fifteen minutes is still soon enough to wait for; more is not.
  assert.equal(runNotice('t1', task({ every: 15 * 60 * S, lastRun: fine }), run), null)
  assert.equal(runNotice('t1', task({ every: 16 * 60 * S, lastRun: fine }), run), 't1 failed: fetch failed')
})

test('scheduled tasks defer during sleep and post-wake auth grace instead of failing or surfacing a notice', () => {
  const sleepWakeMsg = 'Jaspers: Cannot refresh Jaspers sign-in while the computer is sleeping or waking.'
  const droppedSleepMsg = 'Jaspers: connection dropped across sleep'
  assert.equal(isSleepWakeError(sleepWakeMsg), true)
  assert.equal(isSleepWakeError('Cannot refresh Jaspers sign-in while the computer is sleeping or waking.'), true)
  assert.equal(isSleepWakeError(droppedSleepMsg), true)
  assert.equal(isSleepWakeError('Jaspers: fetch failed'), false)

  // Wake grace delay waits for the longer of the scheduler's grace and any active auth wake hold-off, and stays infinite while sleeping.
  assert.equal(wakeGraceDelayMs(WAKE_GRACE_MS, 0), WAKE_GRACE_MS)
  assert.equal(wakeGraceDelayMs(WAKE_GRACE_MS, 15 * S), 15 * S)
  assert.equal(wakeGraceDelayMs(WAKE_GRACE_MS, 2 * S), WAKE_GRACE_MS)
  assert.equal(wakeGraceDelayMs(0, 10 * S), 10 * S)
  assert.equal(wakeGraceDelayMs(WAKE_GRACE_MS, Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)

  // If the machine sleeps again while the grace timer is counting down, firing late triggers wake-lag even if the prior auth grace timestamp already passed.
  assert.deepEqual(resolveWakeGrace({ expectedAt: T0 + 15 * S, now: T0 + 16 * MIN, authWakeDelayMs: 0 }), {
    action: 'wake-lag',
  })
  assert.deepEqual(
    resolveWakeGrace({ expectedAt: T0 + 15 * S, now: T0 + 15 * S, authWakeDelayMs: Number.POSITIVE_INFINITY }),
    { action: 'suspend' },
  )
  assert.deepEqual(resolveWakeGrace({ expectedAt: T0 + 5 * S, now: T0 + 5 * S, authWakeDelayMs: 10 * S }), {
    action: 'wait',
    delayMs: 10 * S,
  })
  assert.deepEqual(resolveWakeGrace({ expectedAt: T0 + 15 * S, now: T0 + 15 * S + 200, authWakeDelayMs: 0 }), {
    action: 'ready',
  })

  // A run that hits a sleep/wake error, crosses a sleep/wake transition, or finishes with an error while the scheduler is disarmed or in auth wake grace, is deferred rather than recorded as failed.
  assert.equal(shouldDeferTaskRun({ ok: false, result: sleepWakeMsg }, { started: true, wakeDelayMs: 0 }), true)
  assert.equal(shouldDeferTaskRun({ ok: false, result: droppedSleepMsg }, { started: true, wakeDelayMs: 0 }), true)
  assert.equal(
    shouldDeferTaskRun(
      { ok: false, result: 'Jaspers: fetch failed (fetch failed)' },
      { started: true, wakeDelayMs: 0, sleptDuringRun: true },
    ),
    true,
  )
  assert.equal(shouldDeferTaskRun({ ok: false, result: 'fetch failed' }, { started: false, wakeDelayMs: 0 }), true)
  assert.equal(shouldDeferTaskRun({ ok: false, result: 'fetch failed' }, { started: true, wakeDelayMs: 8 * S }), true)
  assert.equal(
    shouldDeferTaskRun({ ok: false, result: 'fetch failed' }, { started: true, wakeDelayMs: Number.POSITIVE_INFINITY }),
    true,
  )
  assert.equal(shouldDeferTaskRun({ ok: false, result: 'fetch failed' }, { started: true, wakeDelayMs: 0 }), false)
  assert.equal(
    shouldDeferTaskRun({ ok: true, result: 'done' }, { started: false, wakeDelayMs: 10 * S, sleptDuringRun: true }),
    false,
  )

  // Even on consecutive failures or one-shot tasks, a sleep/wake deferral never surfaces a task failure notice.
  const failed = { at: T0, ok: false, result: sleepWakeMsg, ms: 14 }
  assert.equal(
    runNotice('t25 on Tab 6', task({ every: null }), { ok: false, result: sleepWakeMsg, changed: false }),
    null,
  )
  assert.equal(
    runNotice('t25 on Tab 6', task({ every: null }), { ok: false, result: droppedSleepMsg, changed: false }),
    null,
  )
  assert.equal(
    runNotice('t25 on Tab 6', task({ every: 10 * MIN, lastRun: failed, history: [failed] }), {
      ok: false,
      result: sleepWakeMsg,
      changed: false,
    }),
    null,
  )
})

test('formatAsOf and formatLocalStamp format timestamps as "as of YYYY-MM-DD <12h><am|pm> <TZ>" in system time', () => {
  // 2026-11-10 18:00:00 UTC is 10:00 AM PT (America/Los_Angeles) and 1:00 PM ET (America/New_York).
  const tenAmPt = Date.UTC(2026, 10, 10, 18, 0, 0)
  assert.equal(formatLocalStamp(tenAmPt, 'America/Los_Angeles'), '2026-11-10 10am PT')
  assert.equal(formatAsOf(tenAmPt, 'America/Los_Angeles'), 'as of 2026-11-10 10am PT')
  assert.equal(formatAsOf(tenAmPt, 'America/New_York'), 'as of 2026-11-10 1pm ET')
  assert.equal(formatAsOf(tenAmPt, 'UTC'), 'as of 2026-11-10 6pm UTC')

  // Non-zero minutes are included as HH:MMam/pm.
  const sevenTwentyFiveAmPt = Date.UTC(2026, 10, 10, 15, 25, 0)
  assert.equal(formatAsOf(sevenTwentyFiveAmPt, 'America/Los_Angeles'), 'as of 2026-11-10 7:25am PT')

  // Midnight (12am) and noon (12pm).
  const midnightPt = Date.UTC(2026, 10, 10, 8, 0, 0)
  const noonPt = Date.UTC(2026, 10, 10, 20, 0, 0)
  assert.equal(formatAsOf(midnightPt, 'America/Los_Angeles'), 'as of 2026-11-10 12am PT')
  assert.equal(formatAsOf(noonPt, 'America/Los_Angeles'), 'as of 2026-11-10 12pm PT')

  // Non-US IANA zone where shortGeneric is verbose falls back to short abbreviation.
  assert.equal(formatAsOf(tenAmPt, 'Europe/London'), 'as of 2026-11-10 6pm GMT')

  // Default timezone (omitted) and invalid timezone string do not throw.
  assert.match(formatAsOf(tenAmPt), /^as of 2026-11-\d{2} \d{1,2}(?::\d{2})?(?:am|pm) \S+$/)
  assert.match(formatAsOf(tenAmPt, 'Invalid/Time_Zone'), /^as of 2026-11-\d{2} \d{1,2}(?::\d{2})?(?:am|pm) \S+$/)

  // Non-finite or non-positive timestamps return empty string.
  assert.equal(formatLocalStamp(0, 'America/Los_Angeles'), '')
  assert.equal(formatAsOf(0, 'America/Los_Angeles'), '')
  assert.equal(formatAsOf(Number.NaN, 'America/Los_Angeles'), '')
})

test('a room is named as room_3, loop_3, or f3 and kept as f3; nothing, null, or empty is no room', () => {
  assert.equal(checkRoomId(undefined), undefined)
  assert.equal(checkRoomId(null), undefined)
  assert.equal(checkRoomId('  '), undefined)
  assert.equal(checkRoomId('room_110'), 'f110')
  assert.equal(checkRoomId(' @Room 73 '), 'f73')
  assert.equal(checkRoomId('loop_91'), 'f91')
  assert.equal(checkRoomId('f12'), 'f12')
  assert.throws(() => checkRoomId('not-a-room'), /roomId must name a room/)

  const ok = { toolExists: () => true }
  const base = {
    workspaceId: 'ws-1',
    instructions: 'Scan competitive updates',
    executeAt: T0,
    every: 15 * MIN,
    at: null,
    speak: 'always' as const,
    call: null,
  }
  assert.equal(checkTaskInput({ ...base, roomId: 'room_110' }, ok).roomId, 'f110')
  assert.equal('roomId' in checkTaskInput({ ...base, roomId: null }, ok), false)
  const routed = checkTaskInput({ ...base, modelClass: 'fast', effort: 'low' }, ok)
  assert.equal(routed.modelClass, 'fast')
  assert.equal(routed.effort, 'low')
  const cleared = checkTaskInput({ ...base, modelClass: null, effort: null }, ok)
  assert.equal(cleared.modelClass, null)
  assert.equal(cleared.effort, null)
  assert.equal('roomId' in checkTaskInput({ ...base, roomId: '' }, ok), false)
  // Words that name a room do not make the task that room's: only roomId does.
  assert.equal('roomId' in checkTaskInput({ ...base, instructions: 'Tell me what room_73 found' }, ok), false)
})

test('scheduled task replies route quietly to Inbox alerts (never CENTRAL_CHAT) and optional target-room display log', () => {
  // A task targeting a room: alerts go to Inbox + optional room display log, never to CENTRAL_CHAT.
  const bound = task({ id: 't10', roomId: 'f110', call: null, instructions: 'Post daily intelligence brief' })
  assert.deepEqual(routeTaskOutput('t10', bound, { ok: true, result: '### Morning Brief', changed: false }), {
    kind: 'alert',
    notice: 't10: ### Morning Brief',
    roomLog: 'f110',
  })
  assert.deepEqual(routeTaskOutput('t10', bound, { ok: true, result: '   ', changed: false }), { kind: 'none' })
  assert.deepEqual(routeTaskOutput('t10', bound, { ok: true, result: 'Done.', changed: false, inRoom: true }), {
    kind: 'alert',
    notice: 't10: Done.',
  })

  // A failure is an Inbox alert wherever the task belongs.
  const once = { ...bound, every: null }
  assert.deepEqual(routeTaskOutput('t10', once, { ok: false, result: 'timeout', changed: false }), {
    kind: 'alert',
    notice: 't10 failed: timeout',
  })

  // A watch targeting a room: quiet while nothing changed, alert + room log when something did.
  const roomWatch = task({
    id: 't30',
    roomId: 'f110',
    speak: 'changed',
    call: { tool: 'run_source', input: { source: 'sec/filings' } },
  })
  assert.deepEqual(routeTaskOutput('t30', roomWatch, { ok: true, result: '[]', changed: false }), { kind: 'none' })
  assert.deepEqual(routeTaskOutput('t30', roomWatch, { ok: true, result: 'New 8-K filed', changed: true }), {
    kind: 'alert',
    notice: 't30: New 8-K filed',
    roomLog: 'f110',
  })

  // A standalone/cross-room task alerts Inbox without a roomLog and never routes to CENTRAL_CHAT.
  const centralTask = task({ id: 't31', call: null, instructions: 'Tell me what room_73 found' })
  assert.deepEqual(routeTaskOutput('t31', centralTask, { ok: true, result: 'It found 3 leads.', changed: false }), {
    kind: 'alert',
    notice: 't31: It found 3 leads.',
  })
})

test('daily budget exhaustion pauses only LLM-spending tasks due before reset and auto-resumes on next-day specs or raised budget', () => {
  // T0 is 2026-09-14 09:00:00 UTC (Monday). Next UTC midnight is 2026-09-15 00:00:00 UTC.
  const resetAt = Date.UTC(2026, 8, 15, 0, 0, 0)
  const now = Date.UTC(2026, 8, 14, 14, 0, 0)

  const roomInterval = task({
    id: 't1',
    roomId: 'f91',
    call: null,
    instructions: 'Refresh sentiment brief',
    executeAt: Date.UTC(2026, 8, 14, 9, 7, 0),
    every: 15 * MIN,
    nextAt: Date.UTC(2026, 8, 14, 14, 7, 0),
  })
  const weekdayClock = task({
    id: 't2',
    roomId: 'f92',
    call: null,
    instructions: 'Afternoon wrap',
    executeAt: T0,
    every: null,
    at: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], time: '16:00', timeZone: 'UTC' },
    nextAt: Date.UTC(2026, 8, 14, 16, 0, 0),
  })
  const midnightClock = task({
    id: 't3',
    call: null,
    instructions: 'Midnight roll',
    executeAt: T0,
    every: null,
    at: { days: [], time: '00:00', timeZone: 'UTC' },
    // Simulate a missed midnight slot earlier today that is now held until tomorrow's 00:00.
    nextAt: Date.UTC(2026, 8, 14, 15, 0, 0),
  })
  const oneShotToday = task({
    id: 't4',
    call: null,
    instructions: 'One-off evening check',
    executeAt: Date.UTC(2026, 8, 14, 18, 0, 0),
    every: null,
    nextAt: Date.UTC(2026, 8, 14, 18, 0, 0),
  })
  const pureCall = task({
    id: 't5',
    call: { tool: 'refresh_element', input: { elementId: 'e1' } },
    speak: 'always',
    every: 30 * S,
    nextAt: now + 30 * S,
  })
  const quietWatch = task({
    id: 't6',
    call: { tool: 'get', input: { path: 'panels/e1/output' } },
    speak: 'changed',
    every: MIN,
    nextAt: now + MIN,
  })
  const alreadyTomorrow = task({
    id: 't7',
    call: null,
    instructions: 'Morning pre-market',
    executeAt: T0,
    every: null,
    at: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], time: '08:00', timeZone: 'UTC' },
    lastRun: { at: Date.UTC(2026, 8, 14, 8, 0, 0), ok: true, result: 'ok', ms: 100 },
    nextAt: Date.UTC(2026, 8, 15, 8, 0, 0),
  })

  const all = [roomInterval, weekdayClock, midnightClock, oneShotToday, pureCall, quietWatch, alreadyTomorrow]
  assert.equal(hasPendingBudgetTaskBefore(all, resetAt), true)

  const paused = pauseTasksForDailyBudget(all, resetAt)
  // LLM tasks with slots today pause cleanly until their next-day slots.
  assert.equal(paused[0]!.budgetPausedUntil, resetAt)
  assert.equal(paused[0]!.nextAt, Date.UTC(2026, 8, 15, 0, 7, 0))
  assert.equal(taskStatus(paused[0]!, now), 'budget-paused')
  assert.equal(isDue(paused[0]!, now), false)

  assert.equal(paused[1]!.budgetPausedUntil, resetAt)
  assert.equal(paused[1]!.nextAt, Date.UTC(2026, 8, 15, 16, 0, 0))

  // A rule at 00:00 lands right at resetAt (00:00 tomorrow), not a day later.
  assert.equal(nextAfterBudgetReset(midnightClock, resetAt), resetAt)
  assert.equal(paused[2]!.nextAt, resetAt)

  // Unrun one-shot today is deferred to resetAt rather than dropped or failed.
  assert.equal(paused[3]!.nextAt, resetAt)
  assert.equal(paused[3]!.budgetPausedUntil, resetAt)

  // Zero-token pure call, quiet watch, and already-tomorrow tasks stay scheduled untouched.
  assert.equal(paused[4], pureCall)
  assert.equal(paused[5], quietWatch)
  assert.equal(paused[6], alreadyTomorrow)
  assert.equal(taskStatus(paused[4]!, now), 'scheduled')
  assert.equal(taskStatus(paused[5]!, now), 'scheduled')

  // When a watch detects a change and hits the budget, passing its id holds that watch too.
  const withTriggeredWatch = pauseTasksForDailyBudget(paused, resetAt, 't6')
  assert.equal(withTriggeredWatch[5]!.budgetPausedUntil, resetAt)
  assert.equal(taskStatus(withTriggeredWatch[5]!, now), 'budget-paused')

  // Scheduler wakes at resetAt even if all paused tasks run later in the morning.
  assert.equal(earliestNext([paused[1]!]), resetAt)

  // Manual Run now while budget-paused records its run and preserves tomorrow's hold on recurring tasks.
  const afterManualRecurring = afterRun(paused[0]!, { at: now + MIN, ok: true, result: 'manual ok', ms: 50 })
  assert.equal(afterManualRecurring.budgetPausedUntil, resetAt)
  assert.equal(afterManualRecurring.nextAt, Date.UTC(2026, 8, 15, 0, 7, 0))
  // Manual Run now on a deferred one-shot finishes it cleanly.
  const afterManualOneShot = afterRun(paused[3]!, {
    at: Date.UTC(2026, 8, 14, 19, 0, 0),
    ok: true,
    result: 'done',
    ms: 50,
  })
  assert.equal(afterManualOneShot.nextAt, null)
  assert.equal(afterManualOneShot.budgetPausedUntil, null)
  assert.equal(taskStatus(afterManualOneShot, Date.UTC(2026, 8, 14, 19, 1, 0)), 'done')

  // Once resetAt arrives, budgetPausedUntil clears and tasks report scheduled / due on their specs.
  assert.equal(isBudgetPaused(paused[0]!, resetAt), false)
  assert.equal(taskStatus(paused[0]!, resetAt), 'scheduled')
  const clearedAtMidnight = clearExpiredBudgetPauses(withTriggeredWatch, resetAt)
  assert.ok(clearedAtMidnight.every((t) => !t.budgetPausedUntil))
  assert.equal(isDue(clearedAtMidnight[2]!, resetAt), true)

  // Raising Daily budget mid-day resumes held tasks from now.
  const raisedAt = Date.UTC(2026, 8, 14, 14, 20, 0)
  const resumed = resumeBudgetPausedTasks(withTriggeredWatch, raisedAt)
  assert.equal(resumed[0]!.budgetPausedUntil, null)
  assert.equal(resumed[0]!.nextAt, Date.UTC(2026, 8, 14, 14, 22, 0))
  assert.equal(taskStatus(resumed[0]!, raisedAt), 'scheduled')

  // Budget exhaustion never emits a per-task failure streak notice.
  assert.equal(
    runNotice('t1', roomInterval, {
      ok: false,
      result: "The day's budget for work that runs on its own is spent: 25,000,000 of 25,000,000 tokens.",
      changed: false,
    }),
    null,
  )
})

test('a task with a daily market-hours window checks every + until, computes slots inside the window, and formats cleanly', () => {
  const ok = { toolExists: () => true }
  const marketWindow = {
    days: ['mon', 'tue', 'wed', 'thu', 'fri'] as ('mon' | 'tue' | 'wed' | 'thu' | 'fri')[],
    time: '09:30',
    until: '16:00',
    timeZone: 'America/New_York',
    marketOnly: true,
  }
  const base = {
    workspaceId: 'ws-1',
    roomId: 'room_73',
    instructions: 'Refresh Bloomberg feed and summarize new headlines',
    executeAt: Date.parse('2026-11-24T20:30:00Z'),
    every: 15 * MIN,
    at: marketWindow,
    speak: 'always' as const,
    call: null,
  }
  const checked = checkTaskInput(base, ok)
  assert.equal(checked.every, 15 * MIN)
  assert.equal(checked.at?.until, '16:00')
  assert.equal(
    scheduleText(checked),
    'every 15 min, every weekday from 09:30 to 16:00 America/New_York, when the market is open',
  )

  // Passing every + on without until fails rather than silently dropping every.
  const onceRule = { days: marketWindow.days, time: '09:30', timeZone: 'America/New_York', marketOnly: true }
  assert.throws(() => checkTaskInput({ ...base, at: onceRule }, ok), /until/)
  // Passing until without every fails rather than guessing an interval.
  assert.throws(() => checkTaskInput({ ...base, every: null }, ok), /needs every/)

  // After the 16:00 EST slot (21:00 UTC), afterRun schedules the next run at 09:30 EST the next trading day (14:30 UTC).
  const windowed = task({
    id: 't43',
    roomId: 'f73',
    call: null,
    every: 15 * MIN,
    at: checked.at,
    executeAt: Date.parse('2026-11-24T14:30:00Z'),
    nextAt: Date.parse('2026-11-24T21:00:00Z'),
  })
  const afterClose = afterRun(windowed, {
    at: Date.parse('2026-11-24T21:00:00Z'),
    ok: true,
    result: 'Closing summary',
    ms: 5_000,
  })
  assert.equal(afterClose.nextAt, Date.parse('2026-11-25T14:30:00Z'))
  // When paused for daily budget exhaustion mid-afternoon, nextAfterBudgetReset resumes at 09:30 EST next trading day.
  const paused = pauseTasksForDailyBudget([windowed], Date.parse('2026-11-25T05:00:00Z'))
  assert.equal(paused[0]?.nextAt, Date.parse('2026-11-25T14:30:00Z'))
})

test('explicit task kind, observe scope, watchSql, targetRoomId mirroring, migration, and router-tool edit warnings', () => {
  const ok = { toolExists: () => true }
  const base = {
    workspaceId: 'ws-1',
    instructions: 'Summarize material changes across watched rooms',
    executeAt: T0,
    every: 30 * S,
    at: null,
    speak: 'changed' as const,
    call: null,
  }

  // Room-observing watch works without a call and allows 15s+ interval.
  const roomWatch = checkTaskInput(
    { ...base, kind: 'watch', observe: { kind: 'rooms', roomIds: ['room_1', 'room_2', 'f1'] } },
    ok,
  )
  assert.equal(roomWatch.kind, 'watch')
  assert.deepEqual(roomWatch.observe, { kind: 'rooms', roomIds: ['f1', 'f2'] })
  assert.equal(isRoomOrSqlWatch(roomWatch), true)
  assert.equal(usesModelAlways(roomWatch), false)
  assert.equal(taskSpeaks(roomWatch), true)

  // SQL watch accepts read-only SELECT/WITH and rejects writes or multi-statements.
  const sqlWatch = checkTaskInput(
    {
      ...base,
      kind: 'watch',
      observe: { kind: 'none' },
      watchSql: 'SELECT source, count(*) FROM runs GROUP BY source',
    },
    ok,
  )
  assert.equal(sqlWatch.kind, 'watch')
  assert.equal(isRoomOrSqlWatch(sqlWatch), true)
  assert.throws(() => checkTaskInput({ ...base, kind: 'watch', watchSql: 'DELETE FROM runs' }, ok), /Only SELECT/)
  assert.throws(
    () => checkTaskInput({ ...base, kind: 'watch', observe: { kind: 'none' } }, ok),
    /needs a call, watchSql, or observed rooms/,
  )

  // Target room mirrors roomId for rollback compatibility and defaults observe to [targetRoomId].
  const targeted = checkTaskInput({ ...base, kind: 'ask', every: MIN, speak: 'always', targetRoomId: 'room_9' }, ok)
  assert.equal(targeted.targetRoomId, 'f9')
  assert.equal(targeted.roomId, 'f9')
  assert.deepEqual(targeted.observe, { kind: 'rooms', roomIds: ['f9'] })

  // Legacy roomId task migrates cleanly on load without losing target or kind.
  const migrated = normalizeLoadedTask(task({ id: 't90', roomId: 'f4', call: null, speak: 'always' }))
  assert.equal(taskKindOf(migrated), 'ask')
  assert.equal(taskTargetRoomOf(migrated), 'f4')
  assert.equal(migrated.roomId, 'f4')
  assert.deepEqual(taskObserveOf(migrated), { kind: 'rooms', roomIds: ['f4'] })

  // Legacy tasks naming removed router tools are flagged as needing edit.
  assert.equal(taskNeedsEdit({ instructions: 'Use update_room on room_3 to refresh', call: null }), 'update_room')
  assert.equal(taskNeedsEdit({ instructions: 'Call create_room for daily digest', call: null }), 'create_room')
  assert.equal(taskNeedsEdit({ instructions: 'Read room_3 and summarize', call: null }), null)
})

test('allowedTaskToolNames is strictly fail-closed on view tools and excludes router handoff tools', () => {
  const withoutTarget = allowedTaskToolNames(undefined, undefined)
  assert.equal(withoutTarget.has('read_room'), true)
  assert.equal(withoutTarget.has('search_rooms'), true)
  assert.equal(withoutTarget.has('place_view'), false)
  assert.equal(withoutTarget.has('set'), false)
  assert.equal(withoutTarget.has('remove_element'), false)
  assert.equal(withoutTarget.has('update_room'), false)
  assert.equal(withoutTarget.has('create_room'), false)

  // Fail-closed: targetRoomId set without matching contextLoop still withholds view tools.
  const mismatched = allowedTaskToolNames('f3', undefined)
  assert.equal(mismatched.has('place_view'), false)
  assert.equal(mismatched.has('set'), false)

  // Bound targetRoomId === contextLoop grants target-confined view tools while keeping cross-room reads and excluding build_plugin/router tools.
  const bound = allowedTaskToolNames('f3', 'f3')
  assert.equal(bound.has('read_room'), true)
  assert.equal(bound.has('search_rooms'), true)
  assert.equal(bound.has('place_view'), true)
  assert.equal(bound.has('set'), true)
  assert.equal(bound.has('use_browser'), true)
  assert.equal(bound.has('remove_element'), true)
  assert.equal(bound.has('build_plugin'), false)
  assert.equal(bound.has('update_room'), false)
  assert.equal(bound.has('create_room'), false)
})

test('afterQuietRun advances runs, nextAt, and lastCheckedAt without overwriting the last spoken finding or evicting history', () => {
  const spoken = afterRun(
    task({ id: 't60', kind: 'watch', speak: 'changed', call: null, every: 15 * S, executeAt: T0 }),
    { at: T0, ok: true, result: 'Oil inventory fell 4.2M bbl.', ms: 120 },
  )
  let current = spoken
  for (let i = 1; i <= 20; i++) {
    current = afterQuietRun(current, { at: T0 + i * 15 * S, ms: 5, result: 'unchanged' })
  }
  assert.equal(current.runs, 21)
  assert.equal(current.lastRun?.result, 'Oil inventory fell 4.2M bbl.')
  assert.equal(current.lastCheckedAt, T0 + 20 * 15 * S)
  assert.equal(current.nextAt, T0 + 21 * 15 * S)
  assert.equal(current.history.length, 0, 'quiet unchanged ticks never evict real findings from history')
})
