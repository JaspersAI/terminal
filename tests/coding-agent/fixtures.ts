// Repeatable plugin-builder benchmark fixtures, local mock API/docs server, real bundle/eval
// correctness checks, and synthetic payload sizing matrix for stream-gap diagnosis.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { builderSystem, type Reference } from '../../src/shared/agent/build/prompt.ts'
import { bundlePlugin } from '../../src/main/plugins/bundle.ts'
import { evaluatePlugin } from '../../src/main/plugins/plugin-eval.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

export interface FixtureFile {
  path: string
  content: string
}

export interface BenchmarkFixture {
  id: 'known-api-feed-table' | 'unknown-api-discovery' | 'live-edit-repair'
  pluginId: string
  workflow: 'known-api-feed-table' | 'unknown-api-discovery' | 'live-edit-repair'
  prompt: (baseUrl: string) => string
  files: (baseUrl: string) => FixtureFile[]
  /** Optional broken edit used on round 1 of `live-edit-repair` before the repair edit. */
  brokenEdit?: { path: string; old: string; badNew: string; fixedNew: string }
  testSource: string
  testArgs: Record<string, unknown>
  expectedFields: string[]
  expectedView?: string
}

export interface FixtureServer {
  baseUrl: string
  host: string
  requestLog: { path: string; at: number }[]
  close(): Promise<void>
}

/** Loads the exact bundled SDK docs, types, and templates that production `reference.ts` ships. */
export function loadRealReference(): Reference {
  const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
  return {
    sdk: read('docs/sdk-reference.md'),
    tutorial: read('docs/writing-a-plugin.md'),
    types: [
      { path: 'context.ts', content: read('packages/sdk/src/context.ts') },
      { path: 'llm.ts', content: read('packages/sdk/src/llm.ts') },
    ],
    templates: [
      {
        name: 'feed',
        files: [
          { path: 'plugin.tsx', content: read('docs/templates/feed/plugin.tsx') },
          { path: 'package.json', content: read('docs/templates/feed/package.json') },
        ],
      },
      {
        name: 'feed-table',
        files: [
          { path: 'plugin.tsx', content: read('docs/templates/feed-table/plugin.tsx') },
          { path: 'SeriesTable.tsx', content: read('docs/templates/feed-table/SeriesTable.tsx') },
          { path: 'styles.css', content: read('docs/templates/feed-table/styles.css') },
          { path: 'package.json', content: read('docs/templates/feed-table/package.json') },
        ],
      },
      {
        name: 'document',
        files: [
          { path: 'plugin.tsx', content: read('docs/templates/document/plugin.tsx') },
          { path: 'package.json', content: read('docs/templates/document/package.json') },
        ],
      },
      {
        name: 'connection',
        files: [
          { path: 'plugin.tsx', content: read('docs/templates/connection/plugin.tsx') },
          { path: 'package.json', content: read('docs/templates/connection/package.json') },
        ],
      },
    ],
  }
}

/** Measures the exact byte footprint of Terminal main's builder system prompt and templates. */
export function measurePromptFootprint(): {
  fixedBytes: number
  dynamicSampleBytes: number
  totalBytes: number
  approxTokens: number
  breakdown: Record<string, number>
  templateBytes: Record<string, number>
} {
  const ref = loadRealReference()
  const [fixed = '', dynamic = ''] = builderSystem(ref, {
    request: 'Build a Treasury yield series feed and table view from our rates endpoint.',
    id: 'bench-rates',
    taken: ['yfinance', 'sec'],
    search: true,
    platform: process.platform,
    live: false,
    begun: false,
    built: [],
  })
  const templateBytes: Record<string, number> = {}
  let allTemplatesBytes = 0
  for (const tpl of ref.templates) {
    const bytes = tpl.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0)
    templateBytes[tpl.name] = bytes
    allTemplatesBytes += bytes
  }
  const sdkBytes = Buffer.byteLength(ref.sdk, 'utf8')
  const tutorialBytes = Buffer.byteLength(ref.tutorial, 'utf8')
  const typesBytes = ref.types.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0)
  const fixedBytes = Buffer.byteLength(fixed, 'utf8')
  const dynamicSampleBytes = Buffer.byteLength(dynamic, 'utf8')
  const totalBytes = fixedBytes + dynamicSampleBytes
  return {
    fixedBytes,
    dynamicSampleBytes,
    totalBytes,
    approxTokens: Math.ceil(totalBytes / 4),
    breakdown: {
      instructionsAndRulesBytes: Math.max(0, fixedBytes - sdkBytes - tutorialBytes - typesBytes - allTemplatesBytes),
      templatesBytes: allTemplatesBytes,
      sdkReferenceBytes: sdkBytes,
      sdkTypesBytes: typesBytes,
      tutorialBytes,
    },
    templateBytes,
  }
}

/** Starts a local deterministic API & documentation server for repeatable benchmark fixtures. */
export async function startFixtureServer(): Promise<FixtureServer> {
  const requestLog: { path: string; at: number }[] = []
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requestLog.push({ path: url.pathname + url.search, at: performance.now() })

    if (url.pathname === '/api/series') {
      const series = (url.searchParams.get('series_id') ?? 'DGS10').toUpperCase()
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit') ?? '5') || 5))
      const rows = [
        { date: '2026-12-22', value: '4.18', spread_bps: 24 },
        { date: '2026-12-21', value: '4.15', spread_bps: 22 },
        { date: '2026-12-18', value: '4.12', spread_bps: 21 },
        { date: '2026-12-17', value: '.', spread_bps: 0 },
        { date: '2026-12-16', value: '4.09', spread_bps: 19 },
      ].slice(0, limit)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ series, observations: rows }))
      return
    }

    if (url.pathname === '/docs/rates') {
      // Simulates a JS-rendered documentation shell that triggers Terminal's `.md` / `/llms.txt` fallback.
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>')
      return
    }

    if (url.pathname === '/llms.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('# Rates API Docs\n- /docs/rates.md: Series observations endpoint reference\n')
      return
    }

    if (url.pathname === '/docs/rates.md') {
      res.writeHead(200, { 'content-type': 'text/markdown' })
      res.end(
        [
          '# Rates Series Endpoint',
          '',
          'GET /api/series?series_id=<ID>&limit=<N>',
          '',
          'Auth: none (public test fixture).',
          '',
          'Example JSON response:',
          '```json',
          '{ "series": "DGS10", "observations": [{ "date": "2026-12-22", "value": "4.18", "spread_bps": 24 }] }',
          '```',
          'Note: observations with value "." are missing holiday values and should be filtered out.',
        ].join('\n'),
      )
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const host = `127.0.0.1:${port}`
  const baseUrl = `http://${host}`
  return {
    baseUrl,
    host,
    requestLog,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export const BENCHMARK_FIXTURES: readonly BenchmarkFixture[] = [
  {
    id: 'known-api-feed-table',
    pluginId: 'bench-rates',
    workflow: 'known-api-feed-table',
    prompt: (baseUrl) =>
      `Build plugin bench-rates with a feed source "series" fetching ${baseUrl}/api/series?series_id=<SERIES>&limit=<LIMIT> (returning { date, series, value } skipping "." values) and a custom table view "table" displaying the series observations.`,
    files: (baseUrl) => {
      const host = new URL(baseUrl).host
      return [
        {
          path: 'package.json',
          content:
            JSON.stringify({ name: 'bench-rates', version: '1.0.0', private: true, type: 'module' }, null, 2) + '\n',
        },
        {
          path: 'styles.css',
          content:
            [
              '.rt { width: 100%; border-collapse: collapse; font-size: 13px; }',
              '.rt th, .rt td { padding: 4px 8px; border-bottom: 1px solid var(--jaspers-border, #e5e5e5); text-align: left; }',
              '.rt th:last-child, .rt td:last-child { padding-right: 36px; }',
              '.rt-num { font-family: var(--jaspers-font-mono, ui-monospace, monospace); text-align: right; }',
              '.rt-note { margin: 12px; color: var(--jaspers-muted-foreground, #737373); font-size: 13px; }',
            ].join('\n') + '\n',
        },
        {
          path: 'SeriesTable.tsx',
          content:
            [
              "import { useData, usePublish, type PanelRef } from '@jaspers-ai/sdk'",
              "import './styles.css'",
              '',
              'interface Row { date: string; series: string; value: number }',
              'interface PanelState { series?: string }',
              '',
              'export function SeriesTable({ panel }: { panel: PanelRef }) {',
              '  const state = useData(`workspaces/${panel.workspaceId}/panels/${panel.id}/state`) as PanelState | undefined',
              '  if (state === undefined) return <p className="rt-note">Loading...</p>',
              "  return <Table panel={panel} series={state.series ?? 'DGS10'} />",
              '}',
              '',
              'function Table({ panel, series }: { panel: PanelRef; series: string }) {',
              "  const { data, error } = useData('bench-rates/series', { series, limit: 10 })",
              '  const rows = (data ?? []) as Row[]',
              '  usePublish(panel, { series, count: rows.length, latest: rows[0]?.value ?? null })',
              '  if (error) return <p className="rt-note">{error}</p>',
              '  if (!data) return <p className="rt-note">Loading...</p>',
              '  return (',
              '    <table className="rt">',
              '      <thead><tr><th>Date</th><th>{series}</th></tr></thead>',
              '      <tbody>',
              '        {rows.map((r) => (',
              '          <tr key={r.date}><td>{r.date}</td><td className="rt-num">{r.value.toFixed(2)}</td></tr>',
              '        ))}',
              '      </tbody>',
              '    </table>',
              '  )',
              '}',
            ].join('\n') + '\n',
        },
        {
          path: 'plugin.tsx',
          content:
            [
              "import { definePlugin, defineSource, defineView } from '@jaspers-ai/sdk'",
              "import { z } from 'zod'",
              "import { SeriesTable } from './SeriesTable'",
              '',
              `const BASE = '${baseUrl}'`,
              `const HOST = '${host}'`,
              '',
              'interface ApiPayload { observations: { date: string; value: string }[] }',
              '',
              'const series = defineSource({',
              "  description: 'Observations of a benchmark rate series, newest first.',",
              '  hosts: [HOST],',
              '  input: z.object({',
              "    series: z.string().min(1).default('DGS10').describe('Series id, like DGS10.'),",
              "    limit: z.number().int().min(1).max(20).default(5).describe('Max rows to return.'),",
              '  }),',
              '  async run(args, ctx) {',
              '    const query = new URLSearchParams({ series_id: args.series.toUpperCase(), limit: String(args.limit) })',
              '    const res = await ctx.fetch(`${BASE}/api/series?${query}`)',
              '    if (!res.ok) throw new Error(`Rates API returned ${res.status}`)',
              '    const payload = (await res.json()) as ApiPayload',
              '    return payload.observations',
              "      .filter((o) => o.value !== '.')",
              '      .map((o) => ({ date: o.date, series: args.series.toUpperCase(), value: Number(o.value) }))',
              '  },',
              '})',
              '',
              'export default definePlugin({',
              "  id: 'bench-rates',",
              '  sources: { series },',
              '  views: {',
              '    table: defineView(SeriesTable, {',
              "      title: 'Rates series',",
              "      state: z.object({ series: z.string().default('DGS10').describe('Series id to display.') }),",
              '      output: z.object({ series: z.string(), count: z.number(), latest: z.number().nullable() }),',
              "      instructions: 'Displays one benchmark rate series. Set state.series to change it.',",
              '      renders: [series],',
              "      summarize: (s, o) => `${s.series ?? 'DGS10'}: ${o.count} rows, latest ${o.latest ?? '-'}`,",
              '    }),',
              '  },',
              '})',
            ].join('\n') + '\n',
        },
      ]
    },
    testSource: 'bench-rates/series',
    testArgs: { series: 'DGS10', limit: 5 },
    expectedFields: ['date', 'series', 'value'],
    expectedView: 'table',
  },
  {
    id: 'unknown-api-discovery',
    pluginId: 'bench-unknown',
    workflow: 'unknown-api-discovery',
    prompt: (baseUrl) =>
      `Build plugin bench-unknown for the rates service documented at ${baseUrl}/docs/rates. Discover the endpoint and fields first, then create a feed source "observations".`,
    files: (baseUrl) => {
      const host = new URL(baseUrl).host
      return [
        {
          path: 'package.json',
          content:
            JSON.stringify({ name: 'bench-unknown', version: '1.0.0', private: true, type: 'module' }, null, 2) + '\n',
        },
        {
          path: 'plugin.tsx',
          content:
            [
              "import { definePlugin, defineSource } from '@jaspers-ai/sdk'",
              "import { z } from 'zod'",
              '',
              `const BASE = '${baseUrl}'`,
              `const HOST = '${host}'`,
              '',
              'interface ApiPayload { observations: { date: string; value: string; spread_bps: number }[] }',
              '',
              'const observations = defineSource({',
              "  description: 'Discovered rates observations including spread in bps.',",
              '  hosts: [HOST],',
              '  input: z.object({',
              "    series: z.string().min(1).default('DGS10').describe('Series id.'),",
              "    limit: z.number().int().min(1).max(20).default(5).describe('Row limit.'),",
              '  }),',
              '  async run(args, ctx) {',
              '    const query = new URLSearchParams({ series_id: args.series.toUpperCase(), limit: String(args.limit) })',
              '    const res = await ctx.fetch(`${BASE}/api/series?${query}`)',
              '    if (!res.ok) throw new Error(`API returned ${res.status}`)',
              '    const data = (await res.json()) as ApiPayload',
              '    return data.observations',
              "      .filter((o) => o.value !== '.')",
              '      .map((o) => ({ date: o.date, value: Number(o.value), spreadBps: o.spread_bps }))',
              '  },',
              '})',
              '',
              'export default definePlugin({',
              "  id: 'bench-unknown',",
              '  sources: { observations },',
              '})',
            ].join('\n') + '\n',
        },
      ]
    },
    testSource: 'bench-unknown/observations',
    testArgs: { series: 'DGS10', limit: 5 },
    expectedFields: ['date', 'value', 'spreadBps'],
  },
  {
    id: 'live-edit-repair',
    pluginId: 'bench-live',
    workflow: 'live-edit-repair',
    prompt: (_baseUrl) =>
      'Edit live plugin bench-live so the series source also includes spreadBps from spread_bps and the table renders a Spread (bps) column.',
    files: (baseUrl) => {
      const host = new URL(baseUrl).host
      return [
        {
          path: 'package.json',
          content:
            JSON.stringify({ name: 'bench-live', version: '1.0.0', private: true, type: 'module' }, null, 2) + '\n',
        },
        {
          path: 'styles.css',
          content: '.rt { width: 100%; border-collapse: collapse; font-size: 13px; }\n',
        },
        {
          path: 'SeriesTable.tsx',
          content:
            [
              "import { useData, usePublish, type PanelRef } from '@jaspers-ai/sdk'",
              "import './styles.css'",
              '',
              'interface Row { date: string; value: number; spreadBps?: number }',
              '',
              'export function SeriesTable({ panel }: { panel: PanelRef }) {',
              "  const { data } = useData('bench-live/series', { series: 'DGS10', limit: 5 })",
              '  const rows = (data ?? []) as Row[]',
              '  usePublish(panel, { count: rows.length })',
              '  return (',
              '    <table className="rt">',
              '      <thead><tr><th>Date</th><th>Value</th></tr></thead>',
              '      <tbody>{rows.map((r) => <tr key={r.date}><td>{r.date}</td><td>{r.value}</td></tr>)}</tbody>',
              '    </table>',
              '  )',
              '}',
            ].join('\n') + '\n',
        },
        {
          path: 'plugin.tsx',
          content:
            [
              "import { definePlugin, defineSource, defineView } from '@jaspers-ai/sdk'",
              "import { z } from 'zod'",
              "import { SeriesTable } from './SeriesTable'",
              '',
              `const BASE = '${baseUrl}'`,
              `const HOST = '${host}'`,
              '',
              'interface ApiPayload { observations: { date: string; value: string; spread_bps: number }[] }',
              '',
              'const series = defineSource({',
              "  description: 'Live benchmark rate series.',",
              '  hosts: [HOST],',
              '  input: z.object({',
              "    series: z.string().min(1).default('DGS10').describe('Series id.'),",
              "    limit: z.number().int().min(1).max(20).default(5).describe('Row limit.'),",
              '  }),',
              '  async run(args, ctx) {',
              '    const query = new URLSearchParams({ series_id: args.series.toUpperCase(), limit: String(args.limit) })',
              '    const res = await ctx.fetch(`${BASE}/api/series?${query}`)',
              '    if (!res.ok) throw new Error(`API returned ${res.status}`)',
              '    const data = (await res.json()) as ApiPayload',
              '    return data.observations',
              "      .filter((o) => o.value !== '.')",
              '      .map((o) => ({ date: o.date, value: Number(o.value) }))',
              '  },',
              '})',
              '',
              'export default definePlugin({',
              "  id: 'bench-live',",
              '  sources: { series },',
              '  views: {',
              '    table: defineView(SeriesTable, {',
              "      title: 'Live rates',",
              '      state: z.object({}),',
              '      output: z.object({ count: z.number() }),',
              "      instructions: 'Displays live benchmark rates.',",
              '      renders: [series],',
              '      summarize: (_s, o) => `${o.count} rows`,',
              '    }),',
              '  },',
              '})',
            ].join('\n') + '\n',
        },
      ]
    },
    brokenEdit: {
      path: 'plugin.tsx',
      old: '.map((o) => ({ date: o.date, value: Number(o.value) }))',
      badNew: '.map((o) => ({ date: o.date, value: Number(o.value), spreadBps: missingHelper(o.spread_bps) }))',
      fixedNew: '.map((o) => ({ date: o.date, value: Number(o.value), spreadBps: Number(o.spread_bps) }))',
    },
    testSource: 'bench-live/series',
    testArgs: { series: 'DGS10', limit: 5 },
    expectedFields: ['date', 'value', 'spreadBps'],
    expectedView: 'table',
  },
]

export interface CorrectnessCheckResult {
  ok: boolean
  bundled: boolean
  evaluated: boolean
  sourceVerified: boolean
  viewRendered: boolean
  bundleMs: number
  evalMs: number
  sourceRunMs: number
  rowCount: number
  details: string[]
}

/**
 * Verifies a built plugin directory end-to-end using Terminal's real `bundlePlugin` (esbuild) and
 * `evaluatePlugin` (VM + view smoke render), then invokes its declared source against the fixture API.
 */
export async function verifyPluginFixture(
  pluginDir: string,
  outDir: string,
  fixture: BenchmarkFixture,
): Promise<CorrectnessCheckResult> {
  const details: string[] = []
  let bundled = false
  let evaluated = false
  let sourceVerified = false
  let viewRendered = false
  let bundleMs = 0
  let evalMs = 0
  let sourceRunMs = 0
  let rowCount = 0

  await fsp.mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, 'bundle.js')

  const bundleStart = performance.now()
  let code: string
  try {
    code = await bundlePlugin(pluginDir, outFile)
    bundleMs = performance.now() - bundleStart
    bundled = fs.existsSync(outFile)
    details.push(`bundled (${bundleMs.toFixed(1)} ms)`)
  } catch (err) {
    bundleMs = performance.now() - bundleStart
    details.push(`bundle failed: ${err instanceof Error ? err.message : String(err)}`)
    return {
      ok: false,
      bundled,
      evaluated,
      sourceVerified,
      viewRendered,
      bundleMs,
      evalMs,
      sourceRunMs,
      rowCount,
      details,
    }
  }

  const evalStart = performance.now()
  let validated: ReturnType<typeof evaluatePlugin>
  try {
    validated = evaluatePlugin(code, fixture.pluginId)
    evalMs = performance.now() - evalStart
    evaluated = validated.id === fixture.pluginId
    details.push(`evaluated id=${validated.id} (${evalMs.toFixed(1)} ms)`)
  } catch (err) {
    evalMs = performance.now() - evalStart
    details.push(`evaluate failed: ${err instanceof Error ? err.message : String(err)}`)
    return {
      ok: false,
      bundled,
      evaluated,
      sourceVerified,
      viewRendered,
      bundleMs,
      evalMs,
      sourceRunMs,
      rowCount,
      details,
    }
  }

  if (fixture.expectedView) {
    const hasView = Boolean(validated.views[fixture.expectedView])
    const hasCss = fs.existsSync(path.join(outDir, 'bundle.css'))
    viewRendered = hasView && hasCss
    details.push(`view=${fixture.expectedView} present=${hasView} css=${hasCss}`)
  } else {
    viewRendered = true
  }

  const sourceName = fixture.testSource.split('/')[1] ?? ''
  const sourceDef = validated.sources[sourceName]
  if (!sourceDef || !('run' in sourceDef)) {
    details.push(`missing runnable source ${fixture.testSource}`)
    return {
      ok: false,
      bundled,
      evaluated,
      sourceVerified,
      viewRendered,
      bundleMs,
      evalMs,
      sourceRunMs,
      rowCount,
      details,
    }
  }

  const runStart = performance.now()
  try {
    const parsedArgs = sourceDef.input.parse(fixture.testArgs)
    const rawResult = await sourceDef.run(parsedArgs, {
      fetch: (url: string | URL | Request, init?: RequestInit) => fetch(url, init),
      signal: new AbortController().signal,
    } as never)
    sourceRunMs = performance.now() - runStart
    const rows = Array.isArray(rawResult) ? rawResult : (rawResult as { rows?: unknown[] })?.rows
    if (!Array.isArray(rows) || rows.length === 0) {
      details.push('source returned 0 rows')
      return {
        ok: false,
        bundled,
        evaluated,
        sourceVerified,
        viewRendered,
        bundleMs,
        evalMs,
        sourceRunMs,
        rowCount,
        details,
      }
    }
    rowCount = rows.length
    const first = rows[0] as Record<string, unknown>
    const missing = fixture.expectedFields.filter((field) => !(field in first) || first[field] === undefined)
    if (missing.length > 0) {
      details.push(`missing expected fields: ${missing.join(', ')}`)
      return {
        ok: false,
        bundled,
        evaluated,
        sourceVerified,
        viewRendered,
        bundleMs,
        evalMs,
        sourceRunMs,
        rowCount,
        details,
      }
    }
    sourceVerified = true
    details.push(`source verified (${rowCount} rows, ${sourceRunMs.toFixed(1)} ms)`)
  } catch (err) {
    sourceRunMs = performance.now() - runStart
    details.push(`source run failed: ${err instanceof Error ? err.message : String(err)}`)
    return {
      ok: false,
      bundled,
      evaluated,
      sourceVerified,
      viewRendered,
      bundleMs,
      evalMs,
      sourceRunMs,
      rowCount,
      details,
    }
  }

  return {
    ok: bundled && evaluated && sourceVerified && viewRendered,
    bundled,
    evaluated,
    sourceVerified,
    viewRendered,
    bundleMs,
    evalMs,
    sourceRunMs,
    rowCount,
    details,
  }
}

export interface SyntheticPayloadCase {
  name: string
  fileCount: number
  files: FixtureFile[]
  totalContentBytes: number
  totalToolArgBytes: number
}

/** Synthetic plugin payloads of increasing size for TSK-378 stream-gap and buffering diagnosis. */
export function buildSyntheticPayloadMatrix(): SyntheticPayloadCase[] {
  const feedTable = BENCHMARK_FIXTURES[0]!.files('http://127.0.0.1:4100')
  const singleFile = [feedTable.find((f) => f.path === 'plugin.tsx')!]
  const twoFiles = [feedTable.find((f) => f.path === 'package.json')!, feedTable.find((f) => f.path === 'plugin.tsx')!]

  const padBlock = (label: string, repeat: number): string =>
    Array.from(
      { length: repeat },
      (_, idx) =>
        `export const ${label}_${idx} = { code: '${label}-${idx}', label: 'Benchmark field ${idx}', scale: ${(idx + 1) * 10} }`,
    ).join('\n') + '\n'

  const largeSingle: FixtureFile[] = [
    {
      path: 'helpers.ts',
      content: `// Large synthetic single-file payload (~14 KB)\n${padBlock('METRIC', 150)}`,
    },
  ]

  const oversizedGrouped: FixtureFile[] = [
    feedTable.find((f) => f.path === 'package.json')!,
    { path: 'metrics.ts', content: `// Synthetic dataset A (~12 KB)\n${padBlock('ALPHA', 130)}` },
    {
      path: 'SeriesTable.tsx',
      content: `${feedTable.find((f) => f.path === 'SeriesTable.tsx')!.content}\n/* extra */\n${padBlock('VIEW_COL', 100)}`,
    },
    feedTable.find((f) => f.path === 'plugin.tsx')!,
  ]

  const wrap = (name: string, files: FixtureFile[]): SyntheticPayloadCase => {
    const totalContentBytes = files.reduce((sum, f) => sum + Buffer.byteLength(f.content, 'utf8'), 0)
    const totalToolArgBytes = files.reduce(
      (sum, f) => sum + Buffer.byteLength(JSON.stringify({ path: f.path, content: f.content }), 'utf8'),
      0,
    )
    return { name, fileCount: files.length, files, totalContentBytes, totalToolArgBytes }
  }

  return [
    wrap('small-1file', singleFile),
    wrap('medium-2file', twoFiles),
    wrap('grouped-4file', feedTable),
    wrap('large-1file', largeSingle),
    wrap('oversized-4file', oversizedGrouped),
  ]
}
