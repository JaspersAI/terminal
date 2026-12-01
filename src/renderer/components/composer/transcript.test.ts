import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transformSync } from 'esbuild'
import { parseDocument } from 'htmlparser2'
import type { ChildNode, Element } from 'domhandler'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { budgetCentralWarning, overBudget } from '../../../shared/agent/budget.ts'
import type { Exchange } from '../../../shared/agent/transcript.ts'

let hooksInstalled = false
function installRendererHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  const reactResolved = JSON.stringify(import.meta.resolve('react'))
  const ssrReactUrl = `data:text/javascript,${encodeURIComponent(
    [
      `import * as R from ${reactResolved};`,
      `export * from ${reactResolved};`,
      'export default R;',
      'export function useSyncExternalStore(sub, get, getServer) {',
      '  return R.useSyncExternalStore(sub, get, getServer ?? get);',
      '}',
    ].join('\n'),
  )}`
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' && context.parentURL?.includes('/src/renderer/')) {
        return { url: ssrReactUrl, shortCircuit: true }
      }
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith('file:')
      ) {
        const dir = path.dirname(fileURLToPath(context.parentURL))
        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          const candidate = path.resolve(dir, `${specifier}${ext}`)
          if (fs.existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true }
          }
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.includes('/src/renderer/') && (url.endsWith('.tsx') || url.endsWith('.ts'))) {
        const source = fs.readFileSync(fileURLToPath(url), 'utf8').replaceAll('import.meta.glob', '(() => ({}))')
        const { code } = transformSync(source, {
          loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
          jsx: 'automatic',
          format: 'esm',
          target: 'esnext',
          sourcefile: fileURLToPath(url),
        })
        return { format: 'module', source: code, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
}

function findAll(nodes: readonly ChildNode[], match: (el: Element) => boolean, out: Element[] = []): Element[] {
  for (const node of nodes) {
    if (node.type === 'tag') {
      const el = node as Element
      if (match(el)) out.push(el)
      findAll(el.children, match, out)
    }
  }
  return out
}

function textOf(node: ChildNode): string {
  if (node.type === 'text') return node.data
  if (node.type === 'tag') return (node as Element).children.map(textOf).join('')
  return ''
}

test('Transcript renders a daily budget warning as a caution block without a user question bubble', async () => {
  installRendererHooks()
  const { Transcript } = await import('./Transcript.tsx')
  const warning = budgetCentralWarning(overBudget({ input: 26_100_000, output: 0 }, 25_000_000)!, [
    { id: 't3', roomName: 'room_4' },
  ])
  const earlier: Exchange[] = [
    { id: 1, at: Date.parse('2026-12-01T17:00:00Z'), question: 'How is SPY?', answer: 'Up 0.4%.' },
    { id: 2, at: Date.parse('2026-12-01T18:00:00Z'), question: '', answer: warning },
  ]
  const html = renderToStaticMarkup(React.createElement(Transcript, { earlier, className: '' }))
  const doc = parseDocument(html)

  const warnings = findAll(doc.children, (el) => 'data-budget-warning' in el.attribs)
  assert.equal(warnings.length, 1, 'expected exactly one daily budget warning block')
  const warningText = textOf(warnings[0]!)
  assert.match(warningText, /Daily task budget reached/)
  assert.match(warningText, /26,100,000 of 25,000,000 tokens/)
  assert.match(warningText, /Paused: t3 \(room_4\)\./)

  // Only the real user question renders a right-aligned user bubble (never an empty bubble for the budget warning).
  const bubbles = findAll(doc.children, (el) => el.name === 'div' && (el.attribs.class ?? '').includes('justify-end'))
  assert.equal(bubbles.length, 1)
  assert.equal(textOf(bubbles[0]!).trim(), 'How is SPY?')
})
