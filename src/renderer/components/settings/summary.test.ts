import assert from 'node:assert/strict'
import { test } from 'node:test'
import { skill } from '../../../shared/skills/skill-fixture.ts'
import type { ConnectionInfo, PluginInfo } from '../../../shared/state.ts'
import type { Task } from '../../../shared/tasks/tasks.ts'
import {
  filterTasks,
  pluginLine,
  pluginUpdatesLine,
  shownEntry,
  skillTitle,
  taskAnswerText,
  taskBadgeSummary,
  taskLine,
  taskScopeText,
} from './summary.ts'

function plugin(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    id: 'fmp',
    dir: '/home/me/Jaspers/plugins/fmp',
    status: 'ready',
    version: 1,
    sources: ['fmp/news'],
    views: ['fmp/news'],
    errors: [],
    capabilities: [],
    frames: [],
    secrets: [{ key: 'apikey', label: 'FMP API key', set: true }],
    connections: ['fmp/mcp'],
    skills: [],
    host: 'none',
    jobs: [],
    usage: { calls: 0, input: 0, output: 0 },
    origin: 'installed',
    install: {
      source: 'github.com/JaspersAI/plugin-fmp',
      updatable: true,
      version: '1.0.0',
      installedAt: '2026-09-16T00:00:00.000Z',
    },
    built: null,
    ...over,
  }
}

function connection(status: ConnectionInfo['status'], id = 'fmp/mcp'): ConnectionInfo {
  return {
    id,
    plugin: id.slice(0, id.indexOf('/')),
    transport: 'http',
    status,
    error: status === 'error' ? 'fetch failed' : null,
    tools: [],
    internal: false,
    missing: status === 'needs-secret' ? ['apikey'] : [],
    instructions: null,
  }
}

test('a plugin row reads its installed version and Ready when nothing is wrong, or the update waiting for it', () => {
  assert.deepEqual(pluginLine(plugin(), [connection('ready')]), { version: '1.0.0', status: 'Ready', alert: false })
  const withUpdate = plugin({
    install: {
      source: 'Jaspers Hub: jaspers/fmp',
      updatable: true,
      version: '1.0.0',
      installedAt: '2026-09-16T00:00:00.000Z',
      available: '1.2.0',
    },
  })
  assert.deepEqual(pluginLine(withUpdate, [connection('ready')]), {
    version: '1.0.0',
    status: 'Update to 1.2.0',
    alert: false,
  })
  assert.equal(pluginLine(withUpdate, [connection('needs-secret')]).status, 'Needs a key')
})

test('a folder of the user’s own reads local, having no installed version', () => {
  assert.equal(pluginLine(plugin({ origin: 'local', install: null }), []).version, 'local')
})

test('a plugin row names what needs the user, in red', () => {
  assert.deepEqual(pluginLine(plugin(), [connection('needs-secret')]), {
    version: '1.0.0',
    status: 'Needs a key',
    alert: true,
  })
  assert.deepEqual(pluginLine(plugin({ secrets: [{ key: 'apikey', label: 'FMP API key', set: false }] }), []), {
    version: '1.0.0',
    status: 'Needs a key',
    alert: true,
  })
  assert.deepEqual(
    pluginLine(plugin({ secrets: [{ key: 'apikey', label: 'FMP API key', set: false, optional: true }] }), []),
    {
      version: '1.0.0',
      status: 'Ready',
      alert: false,
    },
  )
  assert.deepEqual(pluginLine(plugin(), [connection('needs-auth')]), {
    version: '1.0.0',
    status: 'Needs authorization',
    alert: true,
  })
  assert.deepEqual(pluginLine(plugin(), [connection('needs-sign-in')]), {
    version: '1.0.0',
    status: 'Needs sign-in',
    alert: true,
  })
  assert.deepEqual(pluginLine(plugin(), [connection('error')]), {
    version: '1.0.0',
    status: 'Connection error',
    alert: true,
  })
})

test('a failed build, or a host that exited while the build stands, reads Error before anything else', () => {
  assert.deepEqual(
    pluginLine(plugin({ status: 'error', errors: ['plugin.tsx:3:1 Unexpected "="'] }), [connection('needs-secret')]),
    {
      version: '1.0.0',
      status: 'Error',
      alert: true,
    },
  )
  assert.equal(
    pluginLine(plugin({ host: 'exited', errors: ['plugin host exited with code 1'] }), [connection('ready')]).status,
    'Error',
  )
})

test('the worst connection wins: an error, then a key, then authorization', () => {
  const both = [connection('needs-auth', 'fmp/a'), connection('needs-secret', 'fmp/b')]
  assert.equal(pluginLine(plugin(), both).status, 'Needs a key')
  assert.equal(pluginLine(plugin(), [...both, connection('error', 'fmp/c')]).status, 'Connection error')
})

test('what needs the user outranks a build or a connection under way', () => {
  assert.equal(pluginLine(plugin({ status: 'building' }), [connection('needs-secret')]).status, 'Needs a key')
  assert.deepEqual(pluginLine(plugin({ status: 'building' }), [connection('ready')]), {
    version: '1.0.0',
    status: 'Building',
    alert: false,
  })
  assert.deepEqual(pluginLine(plugin(), [connection('connecting'), connection('ready', 'fmp/b')]), {
    version: '1.0.0',
    status: 'Connecting',
    alert: false,
  })
})

test('a plugin at work says how many jobs are running', () => {
  assert.deepEqual(pluginLine(plugin({ host: 'ready', jobs: ['room-1'] }), []), {
    version: '1.0.0',
    status: '1 job running',
    alert: false,
  })
  assert.equal(pluginLine(plugin({ host: 'ready', jobs: ['room-1', 'room-2'] }), []).status, '2 jobs running')
})

const HOUR = 3_600_000
// 2026-09-16 14:00:00 UTC.
const NOW = Date.UTC(2026, 8, 16, 14)

function task(over: Partial<Task> = {}): Task {
  return {
    id: 't1',
    workspaceId: 'w1',
    instructions: 'Keep e1 current',
    model: null,
    call: { tool: 'refresh_element', input: { elementId: 'e1' } },
    executeAt: NOW + HOUR,
    every: 30_000,
    at: null,
    speak: 'always',
    enabled: true,
    createdAt: NOW - HOUR,
    runs: 0,
    lastRun: null,
    nextAt: NOW + HOUR,
    running: false,
    history: [],
    commands: [],
    ...over,
  }
}

test('a task row reads its status and how often it runs', () => {
  assert.deepEqual(taskLine(task(), NOW, 'UTC'), { status: 'Scheduled', when: 'every 30 s', alert: false })
  assert.deepEqual(taskLine(task({ enabled: false, every: 86_400_000 }), NOW, 'UTC'), {
    status: 'Paused',
    when: 'every 24 h',
    alert: false,
  })
  assert.deepEqual(
    taskLine(task({ call: null, budgetPausedUntil: NOW + 10 * HOUR, nextAt: NOW + 10 * HOUR }), NOW, 'UTC'),
    {
      status: 'Paused (daily budget)',
      when: 'every 30 s',
      alert: false,
    },
  )
  assert.deepEqual(
    taskLine(
      task({
        every: null,
        at: {
          days: ['mon', 'tue', 'wed', 'thu', 'fri'],
          time: '09:30',
          timeZone: 'America/New_York',
          marketOnly: true,
        },
      }),
      NOW,
      'UTC',
    ),
    {
      status: 'Scheduled',
      when: 'every weekday at 09:30 America/New_York, when the market is open',
      alert: false,
    },
  )
  assert.deepEqual(
    taskLine(
      task({
        every: 900_000,
        at: {
          days: ['mon', 'tue', 'wed', 'thu', 'fri'],
          time: '09:30',
          until: '16:00',
          timeZone: 'America/New_York',
          marketOnly: true,
        },
      }),
      NOW,
      'UTC',
    ),
    {
      status: 'Scheduled',
      when: 'every 15 min, every weekday from 09:30 to 16:00 America/New_York, when the market is open',
      alert: false,
    },
  )
})

test('a one-shot reads when it runs, the clock alone for today', () => {
  assert.equal(taskLine(task({ every: null }), NOW, 'UTC').when, 'once at 15:00:00')
  assert.equal(
    taskLine(task({ every: null, executeAt: NOW + 24 * HOUR, nextAt: NOW + 24 * HOUR }), NOW, 'UTC').when,
    'once at 2026-09-17 14:00:00',
  )
})

test('a task whose last run failed reads Failed in red once it will not run again', () => {
  const failed = { at: NOW - HOUR, ok: false, result: 'connection_unavailable', ms: 20 }
  assert.deepEqual(taskLine(task({ every: null, nextAt: null, runs: 1, lastRun: failed }), NOW, 'UTC'), {
    status: 'Failed',
    when: 'once at 15:00:00',
    alert: true,
  })
  assert.deepEqual(taskLine(task({ running: true }), NOW, 'UTC'), {
    status: 'Running',
    when: 'every 30 s',
    alert: false,
  })
})

test('a split list shows the entry picked while it is still there', () => {
  assert.deepEqual(shownEntry('fmp', ['+add', 'fmp', 'yfinance']), { id: 'fmp', picked: true })
})

test('with nothing picked, or the pick gone, a split list shows its first entry and the narrow layout its list', () => {
  assert.deepEqual(shownEntry(null, ['+add', 'fmp']), { id: '+add', picked: false })
  assert.deepEqual(shownEntry('research', ['+add', 'fmp']), { id: '+add', picked: false })
  assert.deepEqual(shownEntry(null, []), { id: null, picked: false })
})

test('a skill is titled by the /name that loads it, or its bare id when that cannot be typed', () => {
  assert.equal(skillTitle(skill('dcf')), '/dcf')
  assert.equal(skillTitle(skill('research:dcf-room')), '/research:dcf-room')
  assert.equal(skillTitle(skill('quiet', { userInvocable: false })), 'quiet')
  assert.equal(skillTitle(skill('broken', { error: 'SKILL.md has no description' })), 'broken')
})

test('the plugin updates row shows waiting update counts before the auto-update mode', () => {
  assert.equal(pluginUpdatesLine(true, 0), 'Automatic')
  assert.equal(pluginUpdatesLine(false, 0), 'Manual')
  assert.equal(pluginUpdatesLine(true, 1), '1 update available')
  assert.equal(pluginUpdatesLine(false, 3), '3 updates available')
})

test('taskAnswerText displays spoken watch LLM replies while hiding pure tool calls and unchanged ticks', () => {
  const watchWithCall = task({
    kind: 'watch',
    speak: 'changed',
    call: { tool: 'run_source', input: { source: 'sec/filings' } },
    lastRun: { at: NOW, ok: true, result: 'NVDA filed a new 8-K.', ms: 500 },
  })
  assert.equal(taskAnswerText(watchWithCall), 'NVDA filed a new 8-K.')

  const unchangedWatch = {
    ...watchWithCall,
    lastRun: { at: NOW, ok: true, result: 'unchanged', ms: 12 },
  }
  assert.equal(taskAnswerText(unchangedWatch), '')

  // Even when lastRun was overwritten by a quiet tick, history or SQLite runs still supply Latest output.
  assert.equal(
    taskAnswerText({
      ...unchangedWatch,
      history: [{ at: NOW - 15_000, ok: true, result: 'NVDA filed a new 8-K.', ms: 500 }],
    }),
    'NVDA filed a new 8-K.',
  )
  assert.equal(
    taskAnswerText(unchangedWatch, [
      { ok: true, status: 'unchanged', result: 'unchanged' },
      { ok: true, status: 'ok', result: 'Cross-tab finding from SQLite.' },
    ]),
    'Cross-tab finding from SQLite.',
  )

  const pureCall = task({
    kind: 'call',
    speak: 'always',
    call: { tool: 'refresh_element', input: { elementId: 'e1' } },
    lastRun: { at: NOW, ok: true, result: 'Refreshed e1.', ms: 50 },
  })
  assert.equal(taskAnswerText(pureCall), '')
})

test('taskBadgeSummary, taskScopeText, and filterTasks summarize and filter cross-tab tasks accurately', () => {
  const t1 = task({
    id: 't1',
    kind: 'watch',
    speak: 'changed',
    call: null,
    observe: { kind: 'all_rooms' },
    running: true,
    instructions: 'Watch all rooms for earnings surprises',
  })
  const t2 = task({
    id: 't2',
    kind: 'ask',
    call: null,
    observe: { kind: 'rooms', roomIds: ['f1', 'f3'] },
    lastRun: { at: NOW, ok: false, result: 'timeout', ms: 100 },
    instructions: 'Compare Rates and Energy',
  })
  const t3 = task({
    id: 't3',
    kind: 'call',
    enabled: false,
    nextAt: null,
    instructions: 'Paused refresh',
  })

  assert.deepEqual(taskBadgeSummary([t1, t2, t3], { t1: 2, t2: 1 }), {
    total: 3,
    active: 2,
    running: 1,
    unread: 3,
    failed: 1,
  })
  assert.equal(taskScopeText(t1), 'All rooms')
  assert.equal(taskScopeText(t2), 'room_1, room_3')
  assert.deepEqual(
    filterTasks([t1, t2, t3], 'active', '', { t1: 2, t2: 1 }).map((t) => t.id),
    ['t1', 't2'],
  )
  assert.deepEqual(
    filterTasks([t1, t2, t3], 'unread', '', { t1: 2 }).map((t) => t.id),
    ['t1'],
  )
  assert.deepEqual(
    filterTasks([t1, t2, t3], 'failed', '').map((t) => t.id),
    ['t2'],
  )
  assert.deepEqual(
    filterTasks([t1, t2, t3], 'all', 'room_3').map((t) => t.id),
    ['t2'],
  )
})
