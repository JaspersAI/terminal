import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assembleExportDocument,
  EXPORT_SECTIONS_MAX,
  formatCsv,
  formatMarkdownTable,
  formatPanelValue,
  formatQueryResult,
  formatRoomExport,
  inferExportFormat,
  normalizeExportPath,
  normalizePanelExportPath,
  parseExportRequest,
} from './export.ts'
import { QUERY_LIMIT_MAX } from './store.ts'

test('normalizeExportPath keeps paths confined inside ~/Jaspers/shell and strips redundant shell prefixes', () => {
  assert.equal(normalizeExportPath('comparison.md'), 'comparison.md')
  assert.equal(normalizeExportPath('reports/2026/holders.csv'), 'reports/2026/holders.csv')
  assert.equal(normalizeExportPath('~/Jaspers/shell/comparison.md'), 'comparison.md')
  assert.equal(normalizeExportPath('~/jaspers/shell/sub/out.json'), 'sub/out.json')
  assert.equal(normalizeExportPath('./sub\\out.md'), 'sub/out.md')

  for (const bad of [
    '',
    '   ',
    '/',
    '/etc/passwd',
    '~/Desktop/secret.md',
    '~/.ssh/id_rsa',
    'C:\\Users\\alice\\out.md',
    '../outside.md',
    'sub/../../outside.md',
    'sub/./out.md',
    'sub//out.md',
    'sub/',
    'bad\0name.md',
    'bad\nname.md',
  ]) {
    assert.throws(() => normalizeExportPath(bad), { message: /.+/ }, `expected rejection for ${JSON.stringify(bad)}`)
  }
})

test('inferExportFormat picks csv, json, markdown, or text from file extension', () => {
  assert.equal(inferExportFormat('holders.csv'), 'csv')
  assert.equal(inferExportFormat('holders.CSV'), 'csv')
  assert.equal(inferExportFormat('data.json'), 'json')
  assert.equal(inferExportFormat('report.md'), 'markdown')
  assert.equal(inferExportFormat('report.markdown'), 'markdown')
  assert.equal(inferExportFormat('notes.txt'), 'text')
  assert.equal(inferExportFormat('README'), 'text')
})

test('normalizePanelExportPath accepts full store paths and element/panel shorthands', () => {
  assert.equal(normalizePanelExportPath('e6'), 'panels/e6')
  assert.equal(normalizePanelExportPath('p12'), 'panels/p12')
  assert.equal(normalizePanelExportPath('panels/e6/text'), 'panels/e6/text')
  assert.equal(normalizePanelExportPath('panels/e6/output/rows'), 'panels/e6/output/rows')
  assert.equal(normalizePanelExportPath('workspaces/ws2/panels/e6/text'), 'workspaces/ws2/panels/e6/text')
  assert.throws(() => normalizePanelExportPath('tasks'), /must target a panel/)
  assert.throws(() => normalizePanelExportPath(''), /panel section requires path/)
})

test('parseExportRequest validates content, composable sections, SQL safety, and limits', () => {
  const simple = parseExportRequest({ path: 'memo.md', content: '# Summary\n\nAll good.' })
  assert.equal(simple.path, 'memo.md')
  assert.equal(simple.mode, 'overwrite')
  assert.deepEqual(simple.sections, [{ kind: 'text', content: '# Summary\n\nAll good.' }])

  const composed = parseExportRequest({
    path: '~/Jaspers/shell/acme_report.md',
    mode: 'append',
    content: '# Comparison',
    sections: [
      { kind: 'markdown', heading: 'Analysis', content: 'Room 1 vs Room 2' },
      { kind: 'room', heading: 'Room 1', loop: 'room_1', include: 'views' },
      { kind: 'panel', heading: 'Holders', panel: 'e6', room: 'room_2', format: 'markdown' },
      { kind: 'query', heading: 'Raw Rows', sql: 'SELECT 1 AS a', limit: 99999, format: 'csv' },
    ],
  })
  assert.equal(composed.path, 'acme_report.md')
  assert.equal(composed.mode, 'append')
  assert.equal(composed.sections.length, 5)
  assert.deepEqual(composed.sections[1], { kind: 'text', heading: 'Analysis', content: 'Room 1 vs Room 2' })
  assert.deepEqual(composed.sections[2], {
    kind: 'room',
    heading: 'Room 1',
    room: 'room_1',
    include: 'views',
    format: 'markdown',
  })
  assert.deepEqual(composed.sections[3], {
    kind: 'panel',
    heading: 'Holders',
    path: 'panels/e6',
    room: 'room_2',
    format: 'markdown',
  })
  assert.deepEqual(composed.sections[4], {
    kind: 'query',
    heading: 'Raw Rows',
    sql: 'SELECT 1 AS a',
    limit: QUERY_LIMIT_MAX,
    format: 'csv',
  })

  assert.throws(() => parseExportRequest({ path: 'empty.md' }), /Pass content or at least one section/)
  assert.throws(() => parseExportRequest({ path: 'bad.md', mode: 'delete', content: 'x' }), /overwrite.*append/)
  assert.throws(
    () => parseExportRequest({ path: 'bad.md', sections: [{ kind: 'query', sql: 'DELETE FROM runs' }] }),
    /Only SELECT/,
  )
  assert.throws(
    () => parseExportRequest({ path: 'bad.md', sections: [{ kind: 'query', sql: 'SELECT 1; DROP TABLE runs' }] }),
    /One statement/,
  )
  assert.throws(
    () =>
      parseExportRequest({
        path: 'too-many.md',
        sections: Array.from({ length: EXPORT_SECTIONS_MAX + 1 }, () => ({ kind: 'text', content: 'x' })),
      }),
    /At most/,
  )
})

test('formatMarkdownTable and formatCsv escape pipes, quotes, commas, and newlines', () => {
  const cols = ['Holder', 'Notes', 'Shares']
  const rows = [
    ['Alpha | Beta', 'Line 1\nLine 2', 1200],
    ['"Gamma", Inc.', null, { pct: 1.5 }],
  ]
  assert.equal(
    formatMarkdownTable(cols, rows),
    [
      '| Holder | Notes | Shares |',
      '| --- | --- | --- |',
      '| Alpha \\| Beta | Line 1<br>Line 2 | 1200 |',
      '| "Gamma", Inc. |  | {"pct":1.5} |',
    ].join('\n'),
  )
  assert.equal(
    formatCsv(cols, rows),
    ['Holder,Notes,Shares', 'Alpha | Beta,"Line 1\nLine 2",1200', '"""Gamma"", Inc.",,"{""pct"":1.5}"'].join('\n'),
  )
})

test('formatQueryResult renders markdown tables with truncation note, CSV, and JSON objects', () => {
  const result = {
    columns: ['symbol', 'shares'],
    rows: [
      ['ACME', 3500000],
      ['GLOB', 1250000],
    ],
    rowCount: 2,
    truncated: true,
  }
  assert.match(formatQueryResult(result, 'markdown'), /\| ACME \| 3500000 \|/)
  assert.match(formatQueryResult(result, 'markdown'), /Showing first 2 rows \(truncated/)
  assert.equal(formatQueryResult(result, 'csv'), 'symbol,shares\nACME,3500000\nGLOB,1250000')
  assert.deepEqual(JSON.parse(formatQueryResult(result, 'json')), [
    { symbol: 'ACME', shares: 3500000 },
    { symbol: 'GLOB', shares: 1250000 },
  ])
})

test('formatPanelValue renders strings verbatim, tabular arrays as tables/CSV, and wrapped objects', () => {
  assert.equal(formatPanelValue('# Full table\n\nRow 1\n', 'markdown'), '# Full table\n\nRow 1')
  assert.equal(
    formatPanelValue(
      [
        { rank: 1, institution: 'North Capital' },
        { rank: 2, institution: 'Harbor Fund', pct: 0.05 },
      ],
      'markdown',
    ),
    '| rank | institution | pct |\n| --- | --- | --- |\n| 1 | North Capital |  |\n| 2 | Harbor Fund | 0.05 |',
  )
  assert.equal(
    formatPanelValue({ ticker: 'ACME', holders: [{ name: 'Harbor Fund', shares: 100 }] }, 'csv'),
    'name,shares\nHarbor Fund,100',
  )
  assert.match(formatPanelValue({ count: 120 }, 'markdown'), /^```json\n\{\n  "count": 120\n\}\n```$/)
})

test('formatRoomExport includes full unsliced view text and exchanges without 4 KB truncation', () => {
  const longAnswer = 'A'.repeat(12_000)
  const md = formatRoomExport(
    {
      name: 'room_2',
      desc: 'ACME holders',
      open: true,
      views: [
        {
          elementId: 'e6',
          view: 'demo/holders',
          summary: '120 holders',
          text: '| # | Institution |\n| --- | --- |\n| 1 | Harbor Fund |',
          output: { count: 120 },
        },
      ],
      exchanges: [{ at: 1_765_240_000_000, question: 'List holders', answer: longAnswer }],
    },
    { include: 'all', format: 'markdown' },
  )
  assert.match(md, /### demo\/holders \(e6\) — 120 holders/)
  assert.match(md, /\| 1 \| Harbor Fund \|/)
  assert.equal(md.includes(longAnswer), true)

  const latestOnly = formatRoomExport(
    {
      name: 'room_2',
      desc: 'ACME holders',
      open: true,
      views: [],
      exchanges: [
        { at: 1, question: 'First', answer: 'Old answer' },
        { at: 2, question: 'Second', answer: 'Newest answer' },
      ],
    },
    { include: 'latest', format: 'markdown' },
  )
  assert.doesNotMatch(latestOnly, /Old answer/)
  assert.match(latestOnly, /Newest answer/)

  const asJson = JSON.parse(
    formatRoomExport(
      {
        name: 'room_1',
        desc: 'Comparison',
        open: false,
        views: [],
        exchanges: [{ question: 'Compare', answer: 'Done' }],
      },
      { include: 'conversation', format: 'json' },
    ),
  ) as { room: string; open: boolean; exchanges: { answer: string }[] }
  assert.equal(asJson.room, 'room_1')
  assert.equal(asJson.open, false)
  assert.equal(asJson.exchanges[0]?.answer, 'Done')
})

test('assembleExportDocument omits markdown headings for strict single-section raw exports', () => {
  assert.equal(assembleExportDocument([{ body: 'a,b\n1,2' }], true), 'a,b\n1,2\n')
  assert.equal(
    assembleExportDocument(
      [
        { heading: 'Summary', body: 'Short intro.' },
        { heading: 'Data', body: '| a |\n| --- |\n| 1 |' },
      ],
      false,
    ),
    '## Summary\n\nShort intro.\n\n## Data\n\n| a |\n| --- |\n| 1 |\n',
  )
})
