import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HubError } from '../hub/hub.ts'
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
    manifest: { id, title: null, version, description: '', sdk: null },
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

test('a lookup failure in background checks leaves that plugin alone and still checks the rest; manual checks surface the error', async () => {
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
  const bg = await checkPluginUpdates(deps, createPluginUpdateState())
  assert.deepEqual(committed, [])
  assert.deepEqual(available, { sec: '1.0.1' })
  assert.deepEqual(notices, ['Plugin sec 1.0.1 is available (installed: 1.0.0). Update it in Settings > Plugins.'])
  assert.equal(bg.lookupErrors.length, 1)

  await assert.rejects(
    checkPluginUpdates(deps, createPluginUpdateState(), { manual: true }),
    /Could not check all plugins for updates.*Hub could not be reached/,
  )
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

test('busy plugins are deferred without nagging notices and scoped retries only re-check deferred ids', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'agents', version: '1.0.0', sha256: 'old-a', source: { kind: 'hub', handle: 'jaspers', name: 'agents' } },
    { id: 'sec', version: '1.0.0', sha256: 'old-s', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  let busy = true
  const lookedUp: string[] = []
  const state = createPluginUpdateState()
  const { deps, available, notices, committed, stagedCount } = fake(entries, {
    hubItem: async (_handle, name) => {
      lookedUp.push(name)
      return { version: name === 'agents' ? '1.1.0' : '1.0.0', official: true, reviewed: true }
    },
    isBusy: (id) => id === 'agents' && busy,
  })

  const first = await checkPluginUpdates(deps, state)
  assert.deepEqual(first.deferred, ['agents'])
  assert.deepEqual(committed, [])
  assert.deepEqual(stagedCount, {})
  assert.deepEqual(available, { agents: '1.1.0', sec: null })
  assert.deepEqual(notices, [])

  busy = false
  lookedUp.length = 0
  const second = await checkPluginUpdates(deps, state, { onlyIds: new Set(first.deferred) })
  assert.deepEqual(lookedUp, ['agents'])
  assert.deepEqual(second.deferred, [])
  assert.deepEqual(committed, ['agents@1.1.0'])
  assert.deepEqual(available, { agents: null, sec: null })
  assert.deepEqual(notices, [])
})

test('toggling auto-update off mid-download skips verifyStaged, and edits during verifyStaged abort before commit', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  let enabled = true
  let verifiedDuringToggle = false
  const toggledBeforeVerify = fake(entries, {
    autoUpdateEnabled: () => enabled,
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    stageHubUpdate: async () => {
      enabled = false
      return stagedOf('sec', '1.1.0')
    },
    verifyStaged: async () => {
      verifiedDuringToggle = true
    },
  })
  await checkPluginUpdates(toggledBeforeVerify.deps, createPluginUpdateState())
  assert.equal(verifiedDuringToggle, false)
  assert.deepEqual(toggledBeforeVerify.committed, [])
  assert.deepEqual(toggledBeforeVerify.discarded, ['sec@1.1.0'])
  assert.deepEqual(toggledBeforeVerify.available, { sec: '1.1.0' })

  let unchanged = true
  const editedDuringVerify = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    isUnchanged: () => unchanged,
    verifyStaged: async () => {
      unchanged = false
    },
  })
  await checkPluginUpdates(editedDuringVerify.deps, createPluginUpdateState())
  assert.deepEqual(editedDuringVerify.committed, [])
  assert.deepEqual(editedDuringVerify.discarded, ['sec@1.1.0'])
})

test('a staged update that fails isolated verification is discarded, not advertised for manual install, and retried on manual check', async () => {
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
  assert.deepEqual(available, { sec: null })

  // A subsequent background check skips re-downloading and still hides the rejected version.
  await checkPluginUpdates(deps, state)
  assert.equal(stagedCount['sec'], 1)
  assert.deepEqual(available, { sec: null })

  // A manual Check for updates clears the skip and retries.
  failVerify = false
  const third = await checkPluginUpdates(deps, state, { manual: true })
  assert.equal(stagedCount['sec'], 2)
  assert.deepEqual(committed, ['sec@1.1.0'])
  assert.deepEqual(third.updated, [{ id: 'sec', from: '1.0.0', to: '1.1.0' }])
})

test('transient HubError, DownloadError, and stream drop failures retry automatically; SHA-256 rejection pins a session skip', async () => {
  const entries: PluginUpdateEntry[] = [
    { id: 'sec', version: '1.0.0', sha256: 'old', source: { kind: 'hub', handle: 'jaspers', name: 'sec' } },
  ]
  let attempts = 0
  const state = createPluginUpdateState()
  const transientErrors: Error[] = [
    new HubError(503, 'Service unavailable'),
    new DownloadError('hub-api.jsprai.com answered 503 for the archive.', 503),
    new TypeError('terminated'),
  ]
  const { deps, committed } = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    stageHubUpdate: async () => {
      const err = transientErrors[attempts++]
      if (err) throw err
      return stagedOf('sec', '1.1.0')
    },
  })

  for (let i = 0; i < transientErrors.length; i++) {
    const failed = await checkPluginUpdates(deps, state)
    assert.equal(failed.failed.length, 1)
    assert.equal(state.failed.size, 0)
  }

  const succeeded = await checkPluginUpdates(deps, state)
  assert.equal(attempts, transientErrors.length + 1)
  assert.deepEqual(succeeded.updated, [{ id: 'sec', from: '1.0.0', to: '1.1.0' }])
  assert.deepEqual(committed, ['sec@1.1.0'])

  // A SHA-256 mismatch is an archive rejection and pins a session skip instead of re-downloading.
  const badState = createPluginUpdateState()
  let badAttempts = 0
  const bad = fake(entries, {
    hubItem: async () => ({ version: '1.1.0', official: true, reviewed: true }),
    stageHubUpdate: async () => {
      badAttempts++
      throw new Error(
        'The archive from Jaspers Hub is not the one Hub described (its SHA-256 differs). Nothing was installed.',
      )
    },
  })
  await checkPluginUpdates(bad.deps, badState)
  await checkPluginUpdates(bad.deps, badState)
  assert.equal(badAttempts, 1)
  assert.deepEqual(bad.available, { sec: null })
})
