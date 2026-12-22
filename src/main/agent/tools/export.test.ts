import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { EYE_OFF } from '../../../shared/app/eye.ts'
import { PRO_MODE_OFF } from '../../../shared/app/pro-mode.ts'
import { EMPTY_COLLAB } from '../../../shared/collab/collab.ts'
import { EMPTY_GRID, type Grid, type Panel } from '../../../shared/grid/grid.ts'
import type { Loop } from '../../../shared/loops/loops.ts'
import type { AppState } from '../../../shared/state.ts'
import { createExportTool, writeConfinedFile, type ExportToolDeps } from './export-tool.ts'
import type { ToolContext } from './types.ts'

async function makeTempDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'jaspers-export-test-'))
}

function makePanel(id: string, elementId: string, view: string, overrides: Partial<Panel> = {}): Panel {
  return {
    id,
    elementId,
    content: { kind: 'view', view },
    state: {},
    output: null,
    summary: null,
    text: null,
    refreshedAt: null,
    ...overrides,
  }
}

function makeState(): AppState {
  const room1: Loop = {
    id: 'f1',
    desc: 'ACME filing summary',
    brief: '',
    plugins: ['agents'],
    skills: [],
    createdAt: 1,
  }
  const room2: Loop = {
    id: 'f2',
    desc: 'ACME holder table',
    brief: '',
    plugins: ['demo'],
    skills: [],
    createdAt: 2,
  }
  const closedRoom: Loop = {
    id: 'f9',
    desc: 'Archived memo',
    brief: '',
    plugins: [],
    skills: [],
    createdAt: 0,
  }
  const gridWs1: Grid = {
    ...EMPTY_GRID,
    elements: [
      { id: 'e1', panelId: 'p1', rect: { x: 0, y: 0, w: 6, h: 6 }, mode: 'tiled', z: 1, loop: 'f2' },
      { id: 'e6', panelId: 'p6', rect: { x: 0, y: 0, w: 6, h: 6 }, mode: 'tiled', z: 2, parent: 'e1', loop: 'f2' },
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
      makePanel('p6', 'e6', 'demo/holders', {
        summary: '120 institutional holders',
        text: Array.from({ length: 120 }, (_, i) => `| ${i + 1} | Holder ${i + 1} | ${(120 - i) * 1000} |`).join('\n'),
        output: { count: 120, ticker: 'ACME' },
      }),
    ],
  }
  const gridWs2: Grid = {
    ...EMPTY_GRID,
    elements: [
      { id: 'e10', panelId: 'p10', rect: { x: 0, y: 0, w: 6, h: 6 }, mode: 'tiled', z: 1, loop: 'f1' },
      {
        id: 'e11',
        panelId: 'p11',
        rect: { x: 0, y: 0, w: 6, h: 6 },
        mode: 'tiled',
        z: 2,
        parent: 'e10',
        loop: 'f1',
      },
    ],
    panels: [
      {
        id: 'p10',
        elementId: 'e10',
        content: { kind: 'frame' },
        state: {},
        output: null,
        summary: null,
        text: null,
        refreshedAt: null,
      },
      makePanel('p11', 'e11', 'agents/agents', {
        summary: 'Filing holders',
        text: '# Filing Holders\n\nComplete owner list.',
      }),
    ],
  }

  return {
    termsAccepted: true,
    onboardingComplete: true,
    llm: null,
    voice: null,
    search: null,
    workspaces: [
      { id: 'ws1', name: 'Main' },
      { id: 'ws2', name: 'Research' },
    ],
    currentWorkspaceId: 'ws1',
    windows: [1],
    grids: { ws1: { 1: gridWs1 }, ws2: { 1: gridWs2 } },
    loops: { ws1: [room2], ws2: [room1] },
    closedLoops: { ws1: [closedRoom] },
    tasks: [],
    views: {},
    sources: {},
    connections: {},
    plugins: {},
    installing: null,
    skills: {},
    disabledSkills: [],
    secretRequests: [],
    questions: [],
    welcome: null,
    notices: [],
    unread: 0,
    memories: [],
    background: { openAtLogin: false, canOpenAtLogin: false },
    updates: { version: '0.14.16', supported: false, status: 'idle', available: null, error: null },
    budgets: { dailyTokens: 1_000_000 },
    theme: 'dark',
    proMode: PRO_MODE_OFF,
    eye: EYE_OFF,
    jaspers: { signedIn: false, email: null, reason: null },
    collab: EMPTY_COLLAB,
    sourceApprovals: [],
  }
}

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: 'run-1',
    workspaceId: 'ws1',
    conversationId: 'central',
    userSaid: () => false,
    inThread: () => false,
    userRan: () => false,
    ...overrides,
  }
}

function makeHarness(shellDir: string, state: AppState = makeState()) {
  const synced: string[] = []
  const closedPanel = makePanel('p9', 'e9', 'core/table', {
    summary: 'Closed table',
    output: { rows: [{ ticker: 'ACME', pct: 5.2 }] },
  })
  const deps: ExportToolDeps = {
    shellDir: () => shellDir,
    getPublicState: () => state,
    getClosedPanels: (_ws, loopId) => (loopId === 'f9' ? [closedPanel] : []),
    assertOwnTile: (ctx, panelId) => {
      if (ctx.loop === 'f2' && (panelId === 'e6' || panelId === 'p6')) return
      throw new Error(`Panel ${panelId} does not belong to ${ctx.loop}.`)
    },
    syncPanel: async (_ws, panel) => {
      synced.push(panel.elementId)
    },
    readExchanges: async (chat) => {
      if (chat === 'ws2/f1') {
        return [{ at: 1_765_240_000_000, question: 'List owners', answer: 'Full filing ownership breakdown.' }]
      }
      if (chat === 'ws1/f9') {
        return [{ at: 1_765_240_000_000, question: 'Archive', answer: 'Closed room answer.' }]
      }
      return [{ at: 1_765_240_000_000, question: 'Holders', answer: 'Loaded 120 holders.' }]
    },
    runQuery: async () => ({
      columns: ['symbol', 'shares'],
      rows: [
        ['ACME', 3500000],
        ['ACME', 3375000],
      ],
      rowCount: 2,
      truncated: false,
    }),
  }
  return { tool: createExportTool(deps), synced }
}

test('export_file assembles prose, cross-tab room, full 120-row panel text, and SQLite query in one call', async () => {
  const dir = await makeTempDir()
  try {
    const { tool, synced } = makeHarness(dir)
    const reply = await tool.run(
      {
        path: 'acme_comparison_room1_vs_room2.md',
        sections: [
          { kind: 'text', heading: 'Comparison Summary', content: 'Room 1 and Room 2 side-by-side summary.' },
          { kind: 'room', heading: 'Room 1 Output', room: 'room_1', include: 'all' },
          { kind: 'panel', heading: 'Room 2 Holders (e6)', path: 'panels/e6/text' },
          { kind: 'query', heading: 'Store Rows', sql: 'SELECT symbol, shares FROM run_rows' },
        ],
      },
      makeContext(),
    )

    assert.match(reply, /Wrote ~\/Jaspers\/shell\/acme_comparison_room1_vs_room2\.md/)
    assert.match(reply, /room_1 \(1 view, 1 exchange\)/)
    assert.match(reply, /query \(2 rows\)/)
    assert.deepEqual(synced, ['e11', 'e6'])

    const written = await fsp.readFile(path.join(dir, 'acme_comparison_room1_vs_room2.md'), 'utf8')
    assert.match(written, /## Comparison Summary/)
    assert.match(written, /Complete owner list\./)
    assert.match(written, /Full filing ownership breakdown\./)
    assert.match(written, /\| 1 \| Holder 1 \| 120000 \|/)
    assert.match(written, /\| 120 \| Holder 120 \| 1000 \|/)
    assert.match(written, /\| ACME \| 3500000 \|/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('export_file writes strict raw CSV and JSON files when exporting a single unheaded section', async () => {
  const dir = await makeTempDir()
  try {
    const { tool } = makeHarness(dir)
    await tool.run(
      {
        path: 'exports/holders.csv',
        sections: [{ kind: 'query', sql: 'SELECT symbol, shares FROM run_rows' }],
      },
      makeContext(),
    )
    const csv = await fsp.readFile(path.join(dir, 'exports/holders.csv'), 'utf8')
    assert.equal(csv, 'symbol,shares\nACME,3500000\nACME,3375000\n')

    await tool.run(
      {
        path: 'exports/room1.json',
        sections: [{ kind: 'room', room: 'room_1', include: 'views', format: 'json' }],
      },
      makeContext(),
    )
    const parsed = JSON.parse(await fsp.readFile(path.join(dir, 'exports/room1.json'), 'utf8')) as {
      room: string
      views: { elementId: string }[]
    }
    assert.equal(parsed.room, 'room_1')
    assert.equal(parsed.views[0]?.elementId, 'e11')
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('export_file resolves panels on another tab via room hint and supports closed rooms', async () => {
  const dir = await makeTempDir()
  try {
    const { tool } = makeHarness(dir)
    await tool.run(
      {
        path: 'cross_tab.md',
        sections: [
          { kind: 'panel', heading: 'Other Tab Panel', room: 'room_1', path: 'panels/e11/text' },
          { kind: 'room', heading: 'Closed Room', room: 'room_9', include: 'all' },
        ],
      },
      makeContext(),
    )
    const written = await fsp.readFile(path.join(dir, 'cross_tab.md'), 'utf8')
    assert.match(written, /Complete owner list\./)
    assert.match(written, /Closed table/)
    assert.match(written, /Closed room answer\./)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('export_file enforces room isolation and refuses remote teammates', async () => {
  const dir = await makeTempDir()
  try {
    const { tool } = makeHarness(dir)
    await assert.rejects(
      () => tool.run({ path: 'blocked.md', content: 'nope' }, makeContext({ fromTeammate: true })),
      /teammate/,
    )

    // Room 2 can export its own panel and own room.
    await tool.run(
      { path: 'own.md', sections: [{ kind: 'panel', path: 'panels/e6/text' }] },
      makeContext({ loop: 'f2' }),
    )
    assert.match(await fsp.readFile(path.join(dir, 'own.md'), 'utf8'), /Holder 120/)

    // Room 2 cannot export room_1 or panels on another tab.
    await assert.rejects(
      () => tool.run({ path: 'other.md', sections: [{ kind: 'room', room: 'room_1' }] }, makeContext({ loop: 'f2' })),
      /only export its own room/,
    )
    await assert.rejects(
      () =>
        tool.run(
          { path: 'other-panel.md', sections: [{ kind: 'panel', path: 'workspaces/ws2/panels/e11/text' }] },
          makeContext({ loop: 'f2' }),
        ),
      /only this room's own tiles/,
    )
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('writeConfinedFile appends cleanly, rejects symlink escapes, and enforces size caps', async () => {
  const root = await makeTempDir()
  const outside = await makeTempDir()
  try {
    const shell = path.join(root, 'shell')
    await fsp.mkdir(shell, { recursive: true })

    await writeConfinedFile(shell, 'log.md', 'Part 1', 'overwrite')
    const appended = await writeConfinedFile(shell, 'log.md', 'Part 2\n', 'append')
    assert.equal(await fsp.readFile(path.join(shell, 'log.md'), 'utf8'), 'Part 1\nPart 2\n')
    assert.equal(appended.totalBytes, Buffer.byteLength('Part 1\nPart 2\n', 'utf8'))

    // Symlinked directory pointing outside shell is refused.
    await fsp.symlink(outside, path.join(shell, 'escape-dir'))
    await assert.rejects(() => writeConfinedFile(shell, 'escape-dir/pwn.md', 'x', 'overwrite'), /symbolic link/)

    // Symlinked file pointing outside shell is refused.
    const outsideFile = path.join(outside, 'secret.txt')
    await fsp.writeFile(outsideFile, 'original', 'utf8')
    await fsp.symlink(outsideFile, path.join(shell, 'escape-file.txt'))
    await assert.rejects(() => writeConfinedFile(shell, 'escape-file.txt', 'x', 'overwrite'), /symbolic link/)
    assert.equal(await fsp.readFile(outsideFile, 'utf8'), 'original')

    // Target directory cannot be overwritten as a file.
    await fsp.mkdir(path.join(shell, 'existing-dir'))
    await assert.rejects(() => writeConfinedFile(shell, 'existing-dir', 'x', 'overwrite'), /is a directory/)

    // Size cap enforced on both overwrite and append.
    await assert.rejects(() => writeConfinedFile(shell, 'big.txt', '123456', 'overwrite', 5), /exceeding/)
    await writeConfinedFile(shell, 'grow.txt', '1234', 'overwrite', 5)
    await assert.rejects(() => writeConfinedFile(shell, 'grow.txt', '56', 'append', 5), /exceeding/)
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
    await fsp.rm(outside, { recursive: true, force: true })
  }
})
