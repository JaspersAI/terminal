import sdk from '../../../../docs/sdk-reference.md?raw'
import tutorial from '../../../../docs/writing-a-plugin.md?raw'
import context from '../../../../packages/sdk/src/context.ts?raw'
import llm from '../../../../packages/sdk/src/llm.ts?raw'
import connectionPlugin from '../../../../docs/templates/connection/plugin.tsx?raw'
import documentPlugin from '../../../../docs/templates/document/plugin.tsx?raw'
import feedPlugin from '../../../../docs/templates/feed/plugin.tsx?raw'
import feedTablePlugin from '../../../../docs/templates/feed-table/plugin.tsx?raw'
import feedTableView from '../../../../docs/templates/feed-table/SeriesTable.tsx?raw'
import feedTableStyles from '../../../../docs/templates/feed-table/styles.css?raw'

// The same checked-in material people read, bundled as text and returned on demand.
const templates = new Map([
  ['feed', { 'plugin.tsx': feedPlugin }],
  ['feed-table', { 'plugin.tsx': feedTablePlugin, 'SeriesTable.tsx': feedTableView, 'styles.css': feedTableStyles }],
  ['document', { 'plugin.tsx': documentPlugin }],
  ['connection', { 'plugin.tsx': connectionPlugin }],
])

const reference = new Map<string, string>([
  ['sdk-reference.md', sdk],
  ['writing-a-plugin.md', tutorial],
  ['context.ts', context],
  ['llm.ts', llm],
  ...Array.from(templates, ([name, files]): [string, string] => [
    name,
    Object.entries(files)
      .map(([file, content]) => `--- ${file} ---\n${content.trimEnd()}`)
      .join('\n\n'),
  ]),
])

export const TEMPLATE_NAMES = [...templates.keys()]
export const REFERENCE_NAMES = [...reference.keys()]

export function readReference(value: unknown): string {
  const content = typeof value === 'string' ? reference.get(value) : undefined
  if (content === undefined) throw new Error(`Choose a bundled reference: ${REFERENCE_NAMES.join(', ')}.`)
  return content
}
