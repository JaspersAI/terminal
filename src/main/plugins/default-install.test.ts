import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { HubItemInfo } from '../../shared/hub/hub.ts'
import { installDefaults, type DefaultInstallDeps } from './default-install.ts'
import type { Staged } from './install-stage.ts'

// What a Jaspers sign-up comes with, the Research Agents, with everything the install reaches
// stood in for: what is installed, what Hub says of an item, the stage and the commit, the notices,
// and the tree's mark of what is being installed.

const approved = (name: string): HubItemInfo => ({
  official: true,
  shown: { version: '0.2.5', state: 'approved' },
  page: `https://hub.jsprai.com/jaspers/${name}`,
})

function staged(
  name: string,
  hub: Staged['hub'] = { handle: 'jaspers', official: true, reviewed: true, page: approved(name).page },
): Staged {
  return {
    dir: '/stage',
    root: `/stage/files/${name}`,
    manifest: { id: name, version: '0.2.5', description: '', sdk: null },
    source: { kind: 'hub', handle: 'jaspers', name },
    sha256: 'ab',
    replaces: null,
    hub,
  }
}

/** Deps that record what was done to them, in order. */
function fake(over: Partial<DefaultInstallDeps> = {}): { deps: DefaultInstallDeps; done: string[] } {
  const done: string[] = []
  const deps: DefaultInstallDeps = {
    installed: () => false,
    item: async (handle, name) => {
      done.push(`item ${handle}/${name}`)
      return approved(name)
    },
    stage: async (handle, name) => {
      done.push(`stage ${handle}/${name}`)
      return staged(name)
    },
    commit: async (one) => {
      done.push(`commit ${one.manifest.id}`)
    },
    discard: async (one) => {
      done.push(`discard ${one.manifest.id}`)
    },
    notice: (text) => {
      done.push(`notice ${text}`)
    },
    setInstalling: (id) => {
      done.push(`installing ${id}`)
    },
    ...over,
  }
  return { deps, done }
}

test("the Research Agents plugin, Jaspers' own and reviewed, is staged and committed, marked as installing while it is, and screener-mcp is not installed", async () => {
  const { deps, done } = fake()
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    'item jaspers/agents',
    'stage jaspers/agents',
    'commit agents',
    'installing null',
  ])
})

test('one already here, from anywhere, is left as it is', async () => {
  const already = fake({ installed: (id) => id === 'agents' })
  await installDefaults(already.deps)
  assert.deepEqual(already.done, [])
})

test("one on Hub that is not Jaspers' own is not installed, and the notice says why", async () => {
  const { deps, done } = fake({
    item: async (_handle, name) => ({ ...approved(name), official: false }),
  })
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    "notice The Research Agents could not be installed: it is not Jaspers' own on Hub. Install it from the list.",
    'installing null',
  ])
})

test('one whose version on Hub is not reviewed is not installed, and the notice says why', async () => {
  const { deps, done } = fake({
    item: async (_handle, name) => ({ ...approved(name), shown: { version: '0.2.5', state: 'pending' } }),
  })
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    'notice The Research Agents could not be installed: its version on Hub is not reviewed. Install it from the list.',
    'installing null',
  ])
})

test('an archive Hub served as not reviewed after all is dropped, not committed', async () => {
  const { deps, done } = fake({
    stage: async (_handle, name) =>
      staged(name, { handle: 'jaspers', official: true, reviewed: false, page: approved(name).page }),
  })
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    'item jaspers/agents',
    'discard agents',
    'notice The Research Agents could not be installed: its version on Hub is not reviewed. Install it from the list.',
    'installing null',
  ])
})

test('a stage that fails, such as an archive whose hash is not the one Hub sent, is said in its own words', async () => {
  const words =
    'The archive from Jaspers Hub is not the one Hub described (its SHA-256 differs). Nothing was installed.'
  const { deps, done } = fake({
    stage: async () => {
      throw new Error(words)
    },
  })
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    'item jaspers/agents',
    `notice The Research Agents could not be installed: ${words} Install it from the list.`,
    'installing null',
  ])
})

test('a Hub that cannot be reached, or does not have one, is said the same way', async () => {
  const unreachable = fake({
    item: async () => {
      throw new Error('Hub could not be reached: no answer in 15 seconds.')
    },
  })
  await installDefaults(unreachable.deps)
  assert.ok(
    unreachable.done.includes(
      'notice The Research Agents could not be installed: Hub could not be reached: no answer in 15 seconds. Install it from the list.',
    ),
  )
  const missing = fake({ item: async () => null })
  await installDefaults(missing.deps)
  assert.ok(
    missing.done.includes(
      'notice The Research Agents could not be installed: it is not on Jaspers Hub. Install it from the list.',
    ),
  )
})

test('one that arrived some other way while it was staged stays, and the staged one is dropped', async () => {
  let checks = 0
  const { deps, done } = fake({ installed: () => checks++ > 0 })
  await installDefaults(deps)
  assert.deepEqual(done, [
    'installing agents',
    'item jaspers/agents',
    'stage jaspers/agents',
    'discard agents',
    'installing null',
  ])
})

test('concurrent installDefaults calls coalesce so each default plugin is staged and committed only once', async () => {
  const installedSet = new Set<string>()
  const { deps, done } = fake({
    installed: (id) => installedSet.has(id),
    commit: async (one) => {
      installedSet.add(one.manifest.id)
      done.push(`commit ${one.manifest.id}`)
    },
  })
  await Promise.all([installDefaults(deps), installDefaults(deps)])
  assert.deepEqual(done, [
    'installing agents',
    'item jaspers/agents',
    'stage jaspers/agents',
    'commit agents',
    'installing null',
  ])
})
