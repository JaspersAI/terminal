import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DownloadError } from './archive-fetch.ts'
import type { Staged } from './install-stage.ts'
import {
  checkPluginUpdates,
  createPluginUpdateState,
  type PluginUpdateDeps,
  type PluginUpdateEntry,
} from './plugin-updates.ts'

function stagedOf(
  id: string,
  version: string,
  over: { handle?: string; official?: boolean; reviewed?: boolean; sha256?: string } = {},
): Staged {
  const handle = over.handle ?? 'jaspers'
  return {
    dir: `/stage/${id}`,
    root: `/stage/${id}/files/${id}`,
    manifest: { id, version, description: '', sdk: null },
    source: { kind: 'hub', handle, name: id },
    sha256: over.sha256 ?? `sha-${id}-${version}`,
    replaces: { origin: 'installed', version: '1.0.0' },
    hub: {
      handle,
      official: over.official ?? true,
      reviewed: over.reviewed ?? true,
      page: `https://hub.jsprai.com/${handle}/${id}`,
    },
  }
}

function fake(
  entries: PluginUpdateEntry[],
  over: Partial<PluginUpdateDeps> = {},
): {
  deps: PluginUpdateDeps
  available: Record<string, string | null>
  notices: string[]
  committed: string[]
  discarded: string[]
  stagedCount: Record<string, number>
} {
  const available: Record<string, string | null> = {}
  const notices: string[] = []
  const committed: string[] = []
  const discarded: string[] = []
  const stagedCount: Record<string, number> = {}
  const deps: PluginUpdateDeps = {
    installed: () => entries,
    autoUpdateEnabled: () => true,
    hubItem: async () => null,
    githubVersion: async () => null,
    isBusy: () => false,
    isUnchanged: () => true,
    stageHubUpdate: async (handle, name) => {
      stagedCount[name] = (stagedCount[name] ?? 0) + 1
      return stagedOf(name, '1.1.0', { handle })
    },
    verifyStaged: async () => undefined,
    commit: async (one) => {
      committed.push(`${one.manifest.id}@${one.manifest.version}`)
    },
    discard: async (one) => {
      discarded.push(`${one.manifest.id}@${one.manifest.version}`)
    },
    setAvailable: (id, _installedVersion, version) => {
      available[id] = version
    },
    notice: (text) => {
      notices.push(text)
    },
    ...over,
  }
  return { deps, available, notices, committed, discarded, stagedCount }
}

test('official, Hub-reviewed plugins auto-update silently when enabled and idle', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'finra', version: '1.0.0', sha256: 'old-finra', source: { kind: 'hub', handle: 'jaspers', name: 'finra' } },
    { id: 'fmp', version: '1.0.1', sha256: 'old-fmp', source: { kind: 'hub', handle: 'jaspers', name: 'fmp' } },
    { id: 'sec', version: '1.0.0', sha256: 'old-sec', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const versions: Record<string, string> = { finra: '1.1.0', fmp: '1.0.2', sec: '1.1.0' }
  const { deps, available, notices, committed, discarded } = fake(entries, {
    hubItem: async (_handle, name) => ({ version: versions[name]!, official: true, reviewed: true }),
    stageHubUpdate: async (handle, name) => stagedOf(name, versions[name]!, { handle }),
  })
  const result = await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, ['finra@1.1.0', 'fmp@1.0.2', 'sec@1.1.0'])
  assert.deepEqual(discarded, [])
  assert.deepEqual(available, { finra: null, fmp: null, sec: null })
  assert.deepEqual(notices, [])
  assert.deepEqual(result.updated, [
    { id: 'finra', from: '1.0.0', to: '1.1.0' },
    { id: 'fmp', from: '1.0.1', to: '1.0.2' },
    { id: 'sec', from: '1.0.0', to: '1.1.0' },
  ])
})

test('third-party Hub plugins, unreviewed Hub versions, and GitHub plugins never auto-update and alert once per version', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'community', version: '1.0.0', sha256: 'a', source: { kind: 'hub', handle: 'acme', name: 'community' } },
    { id: 'pending', version: '1.0.0', sha256: 'b', source: { kind: 'hub', handle: 'jaspers', name: 'pending' } },
    { id: 'fmp', version: '1.2.0', sha256: 'c', source: { kind: 'github', owner: 'JaspersAI', repo: 'plugin-fmp' } },
  ]
  const state = createPluginUpdateState()
  const { deps, available, notices, committed, stagedCount } = fake(entries, {
    hubItem: async (handle, name) => {
      if (handle === 'acme' && name === 'community') return { version: '1.1.0', official: false, reviewed: true }
      if (handle === 'jaspers' && name === 'pending') return { version: '1.2.0', official: true, reviewed: false }
      return null
    },
    githubVersion: async (owner, repo) => (owner === 'JaspersAI' && repo === 'plugin-fmp' ? 'v1.3.0' : null),
  })
  await checkPluginUpdates(deps, state)
  assert.deepEqual(committed, [])
  assert.deepEqual(stagedCount, {})
  assert.deepEqual(available, { community: '1.1.0', pending: '1.2.0', fmp: '1.3.0' })
  assert.deepEqual(notices, [
    'Plugin updates are available: community 1.1.0, pending 1.2.0, fmp 1.3.0. Update them in Settings > Plugins.',
  ])

  // A repeat check finding the same versions does not send duplicate notices.
  notices.length = 0
  await checkPluginUpdates(deps, state)
  assert.deepEqual(notices, [])
})

test('when auto-updates are off, official Hub plugins record available and notify instead of updating', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const { deps, available, notices, committed, stagedCount } = fake(entries, {
    autoUpdateEnabled: () => false,
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
  })
  await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(stagedCount, {})
  assert.deepEqual(available, { sec: '1.1.0' })
  assert.deepEqual(notices, ['Plugin sec 1.1.0 is available (installed: 1.0.0). Update it in Settings > Plugins.'])
})

test('equal, older, or unparseable remote versions clear any available mark and send no notice', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.1.0', sha256: 'a', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
    { id: 'fed', version: '1.1.0', sha256: 'b', source: { kind: 'hub', handle: 'jaspers', name: 'fed' } },
    { id: 'bls', version: '1.1.0', sha256: 'c', source: { kind: 'github', owner: 'JaspersAI', repo: 'plugin-bls' } },
  ]
  const { deps, available, notices, committed } = fake(entries, {
    hubItem: async (_handle, name) => ({ version: name === 'sec' ? '1.1.0' : '1.0.0', official: true, reviewed: true }),
    githubVersion: async () => 'not-semver',
  })
  await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(available, { sec: null, fed: null, bls: null })
  assert.deepEqual(notices, [])
})

test('a lookup that fails for one plugin leaves its state alone and does not stop checking the rest', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'broken', version: '1.0.0', sha256: 'a', source: { kind: 'hub', handle: 'acme', name: 'broken' } },
    { id: 'sec', version: '1.0.0', sha256: 'b', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const { deps, available, notices, committed } = fake(entries, {
    autoUpdateEnabled: () => false,
    hubItem: async (_handle, name) => {
      if (name === 'broken') throw new Error('Hub could not be reached')
      return { version: '1.0.1', official: true, reviewed: true }
    },
  })
  await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(available, { sec: '1.0.1' })
  assert.deepEqual(notices, ['Plugin sec 1.0.1 is available (installed: 1.0.0). Update it in Settings > Plugins.'])
})

test('archive headers that drop official or reviewed status abort auto-update and fall back to manual', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const { deps, available, notices, committed, discarded } = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    stageHubUpdate: async () => stagedOf('sec', '1.1.0', { official: true, reviewed: false }),
  })
  await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(discarded, ['sec@1.1.0'])
  assert.deepEqual(available, { sec: '1.1.0' })
  assert.deepEqual(notices, ['Plugin sec 1.1.0 is available (installed: 1.0.0). Update it in Settings > Plugins.'])
})

test('auto-update never silently downgrades if the unpacked manifest version is not newer', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.2.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const { deps, available, committed, discarded } = fake(entries, {
    hubItem: async () => ({ version: '1.3.0', official: true, reviewed: true }),
    stageHubUpdate: async () => stagedOf('sec', '1.1.0'),
  })
  await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(discarded, ['sec@1.1.0'])
  assert.deepEqual(available, { sec: null })
})

test('busy plugins are deferred without nagging notices and updated once idle', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'agents', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'agents' } },
  ]
  let busy = true
  const state = createPluginUpdateState()
  const { deps, available, notices, committed, stagedCount } = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    isBusy: () => busy,
  })

  const first = await checkPluginUpdates(deps, state)
  assert.deepEqual(first.deferred, ['agents'])
  assert.deepEqual(committed, [])
  assert.deepEqual(stagedCount, {})
  assert.deepEqual(available, { agents: '1.1.0' })
  assert.deepEqual(notices, [])

  busy = false
  const second = await checkPluginUpdates(deps, state)
  assert.deepEqual(second.deferred, [])
  assert.deepEqual(committed, ['agents@1.1.0'])
  assert.deepEqual(available, { agents: null })
  assert.deepEqual(notices, [])
})

test('concurrent plugin edits or turning off auto-update mid-flight discard the stage without committing', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  const changed = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    isUnchanged: () => false,
  })
  await checkPluginUpdates(changed.deps, createPluginUpdateState())
  assert.deepEqual(changed.committed, [])
  assert.deepEqual(changed.discarded, ['sec@1.1.0'])

  let enabled = true
  const toggled = fake(entries, {
    autoUpdateEnabled: () => enabled,
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    verifyStaged: async () => {
      enabled = false
    },
  })
  await checkPluginUpdates(toggled.deps, createPluginUpdateState())
  assert.deepEqual(toggled.committed, [])
  assert.deepEqual(toggled.discarded, ['sec@1.1.0'])
  assert.deepEqual(toggled.available, { sec: '1.1.0' })
})

test('a staged update that fails isolated verification is discarded, skipped until manual recheck, and never touches the live plugin', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  let failVerify = true
  const state = createPluginUpdateState()
  const { deps, available, committed, discarded, stagedCount } = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    verifyStaged: async () => {
      if (failVerify) throw new Error('View sec/filings: ReferenceError: broken')
    },
  })

  const first = await checkPluginUpdates(deps, state)
  assert.deepEqual(committed, [])
  assert.deepEqual(discarded, ['sec@1.1.0'])
  assert.equal(stagedCount['sec'], 1)
  assert.equal(first.failed.length, 1)
  assert.deepEqual(available, { sec: '1.1.0' })

  // A subsequent background check skips re-downloading the same failing version.
  await checkPluginUpdates(deps, state)
  assert.equal(stagedCount['sec'], 1)

  // A manual Check for updates clears the skip and retries.
  failVerify = false
  const third = await checkPluginUpdates(deps, state, { manual: true })
  assert.equal(stagedCount['sec'], 2)
  assert.deepEqual(committed, ['sec@1.1.0'])
  assert.deepEqual(third.updated, [{ id: 'sec', from: '1.0.0', to: '1.1.0' }])
})

test('transient download failures retry automatically on the next check without pinning a session skip', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  let attempts = 0
  const state = createPluginUpdateState()
  const { deps, committed } = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    stageHubUpdate: async () => {
      attempts++
      if (attempts === 1) throw new DownloadError('hub-api.jsprai.com answered 503 for the archive.', 503)
      return stagedOf('sec', '1.1.0')
    },
  })

  const first = await checkPluginUpdates(deps, state)
  assert.equal(first.failed.length, 1)
  assert.deepEqual(committed, [])

  const second = await checkPluginUpdates(deps, state)
  assert.equal(attempts, 2)
  assert.deepEqual(second.updated, [{ id: 'sec', from: '1.0.0', to: '1.1.0' }])
  assert.deepEqual(committed, ['sec@1.1.0'])
})
