import type { StoredSource } from '../../shared/plugins/install.ts'
import { isNewerVersion } from '../../shared/plugins/semver.ts'
import { HubError } from '../hub/hub.ts'
import { DownloadError } from './archive-fetch.ts'
import type { Installed, Staged } from './install-stage.ts'

// Keeping installed plugins current with their sources (Jaspers Hub and GitHub releases).
// Official, Hub-reviewed plugins share the same trust boundary as Jaspers Terminal itself, so when
// auto-updates are on they stage, verify (X-Hub-Sha256, official metadata + X-Hub-Reviewed header,
// isolated bundle and definition evaluation), and swap in automatically while no runs or jobs are
// active. Third-party Hub plugins, unreviewed versions, and GitHub plugins always require user
// confirmation before evaluation (CLAUDE.md): checks record the available version in the tree and
// alert once per version. What this reaches comes in through `deps` (install.ts hands it the app's),
// so tests drive it cleanly.

export interface PluginUpdateEntry {
  id: string
  version: string
  sha256: string
  source: StoredSource
}

export interface HubUpdateLookup {
  version: string
  official: boolean
  reviewed: boolean
}

export interface PluginUpdateState {
  /** `<id>@<version>` keys the user has already been notified about this session. */
  told: Set<string>
  /** `<id>@<version>` keys whose auto-update failed archive/manifest/build verification this session. */
  failed: Set<string>
}

export function createPluginUpdateState(): PluginUpdateState {
  return { told: new Set(), failed: new Set() }
}

export interface PluginUpdateOptions {
  /** True when the user explicitly clicked Check for updates (clears session skips and surfaces lookup errors). */
  manual?: boolean
  /** When set, check only these plugin ids (used for bounded retries of previously busy plugins). */
  onlyIds?: ReadonlySet<string>
}

export interface PluginUpdateResult {
  updated: { id: string; from: string; to: string }[]
  available: { id: string; version: string; available: string }[]
  /** Official eligible plugins deferred because they had active runs, jobs, builds, or a pending prompt. */
  deferred: string[]
  failed: { id: string; version: string; reason: string }[]
  lookupErrors: string[]
}

export interface PluginUpdateDeps {
  installed(): PluginUpdateEntry[]
  autoUpdateEnabled(): boolean
  hubItem(handle: string, name: string): Promise<HubUpdateLookup | null>
  githubVersion(owner: string, repo: string): Promise<string | null>
  /** Whether the plugin currently has active source runs, background jobs, a build, or a pending manual prompt. */
  isBusy(id: string): boolean
  /** Whether the installed plugin on disk still matches the entry we began updating. */
  isUnchanged(entry: PluginUpdateEntry): boolean
  /** Downloads, checks X-Hub-Sha256 and manifest, and unpacks into a stage; null when the hash matches. */
  stageHubUpdate(handle: string, name: string, installed: Installed): Promise<Staged | null>
  /** Bundles and evaluates the staged plugin in isolation before touching the installed folder. */
  verifyStaged(staged: Staged): Promise<void>
  /** Commits a verified stage into the user's plugins folder and rebuilds the plugin. */
  commit(staged: Staged): Promise<void>
  discard(staged: Staged): Promise<void>
  setAvailable(id: string, installedVersion: string, available: string | null): void
  notice(text: string): void
  log?(message: string): void
  warn?(message: string): void
}

const defaultState = createPluginUpdateState()

/**
 * Checks installed plugins against their sources for newer versions. Official, Hub-reviewed plugins
 * auto-update when enabled and idle; all other updatable plugins record the available version
 * in the tree and notify once per version.
 */
export async function checkPluginUpdates(
  deps: PluginUpdateDeps,
  state: PluginUpdateState = defaultState,
  options: PluginUpdateOptions = {},
): Promise<PluginUpdateResult> {
  if (options.manual) state.failed.clear()
  const updated: PluginUpdateResult['updated'] = []
  const availableList: PluginUpdateResult['available'] = []
  const deferred: string[] = []
  const failed: PluginUpdateResult['failed'] = []
  const lookupErrors: string[] = []
  const toNotify: { id: string; version: string; available: string }[] = []

  const recordManual = (id: string, version: string, available: string): void => {
    deps.setAvailable(id, version, available)
    availableList.push({ id, version, available })
    const key = `${id}@${available}`
    if (!state.told.has(key)) {
      state.told.add(key)
      toNotify.push({ id, version, available })
    }
  }

  for (const entry of deps.installed()) {
    const { id, version, source } = entry
    if (options.onlyIds && !options.onlyIds.has(id)) continue
    if (source.kind === 'hub') {
      let info: HubUpdateLookup | null = null
      try {
        info = await deps.hubItem(source.handle, source.name)
      } catch (err) {
        lookupErrors.push(`${id}: ${errorMessage(err)}`)
        continue
      }
      const candidate = normalizeVersion(info?.version ?? null)
      const available = candidate !== null && isNewerVersion(candidate, version) ? candidate : null
      if (available === null) {
        deps.setAvailable(id, version, null)
        continue
      }
      const autoEligible = deps.autoUpdateEnabled() && info !== null && info.official && info.reviewed
      if (!autoEligible) {
        recordManual(id, version, available)
        continue
      }
      const key = `${id}@${available}`
      if (state.failed.has(key)) {
        // Do not advertise a version whose archive or build already failed verification.
        deps.setAvailable(id, version, null)
        continue
      }
      if (deps.isBusy(id)) {
        deps.setAvailable(id, version, available)
        deferred.push(id)
        continue
      }
      const outcome = await tryAutoUpdate(entry, source.handle, source.name, available, deps, state)
      if (outcome.kind === 'updated') {
        updated.push({ id, from: version, to: outcome.version })
      } else if (outcome.kind === 'deferred') {
        deps.setAvailable(id, version, available)
        deferred.push(id)
      } else if (outcome.kind === 'manual') {
        recordManual(id, version, available)
      } else if (outcome.kind === 'rejected') {
        deps.setAvailable(id, version, null)
        failed.push({ id, version: available, reason: outcome.reason })
      } else if (outcome.kind === 'failed') {
        deps.setAvailable(id, version, available)
        availableList.push({ id, version, available })
        failed.push({ id, version: available, reason: outcome.reason })
      } else if (outcome.kind === 'up-to-date') {
        deps.setAvailable(id, version, null)
      }
      continue
    }

    if (source.kind === 'github') {
      let raw: string | null = null
      try {
        raw = await deps.githubVersion(source.owner, source.repo)
      } catch (err) {
        lookupErrors.push(`${id}: ${errorMessage(err)}`)
        continue
      }
      const candidate = normalizeVersion(raw)
      const available = candidate !== null && isNewerVersion(candidate, version) ? candidate : null
      if (available === null) {
        deps.setAvailable(id, version, null)
        continue
      }
      recordManual(id, version, available)
    }
  }

  if (toNotify.length === 1) {
    const [only] = toNotify
    deps.notice(
      `Plugin ${only!.id} ${only!.available} is available (installed: ${only!.version}). Update it in Settings > Plugins.`,
    )
  } else if (toNotify.length > 1) {
    const list = toNotify.map((u) => `${u.id} ${u.available}`).join(', ')
    deps.notice(`Plugin updates are available: ${list}. Update them in Settings > Plugins.`)
  }

  if (options.manual && lookupErrors.length > 0) {
    throw new Error(`Could not check all plugins for updates (${lookupErrors[0]}).`)
  }

  return { updated, available: availableList, deferred, failed, lookupErrors }
}

type AutoOutcome =
  | { kind: 'updated'; version: string }
  | { kind: 'deferred' }
  | { kind: 'manual' }
  | { kind: 'up-to-date' }
  | { kind: 'unchanged-skip' }
  /** Archive integrity, manifest, or build/eval verification rejected this version: do not advertise it for manual install. */
  | { kind: 'rejected'; reason: string }
  /** Transient network/IO failure: leave available recorded and retry on the next check. */
  | { kind: 'failed'; reason: string }

async function tryAutoUpdate(
  entry: PluginUpdateEntry,
  handle: string,
  name: string,
  available: string,
  deps: PluginUpdateDeps,
  state: PluginUpdateState,
): Promise<AutoOutcome> {
  const { id, version, sha256 } = entry
  const key = `${id}@${available}`
  let staged: Staged | null
  try {
    staged = await deps.stageHubUpdate(handle, name, { id, sha256 })
  } catch (err) {
    const reason = errorMessage(err)
    deps.warn?.(`[plugins] auto-update download failed for ${id} ${available}: ${reason}`)
    if (isArchiveRejection(err)) {
      state.failed.add(key)
      return { kind: 'rejected', reason }
    }
    return { kind: 'failed', reason }
  }
  if (!staged) return { kind: 'up-to-date' }

  let committed = false
  try {
    // Re-check auto-update toggle and what Hub attested before evaluating any code from the stage.
    if (!deps.autoUpdateEnabled()) return { kind: 'manual' }
    if (!staged.hub?.official || !staged.hub.reviewed) return { kind: 'manual' }
    if (!isNewerVersion(staged.manifest.version, version)) return { kind: 'up-to-date' }
    if (!deps.isUnchanged(entry)) return { kind: 'unchanged-skip' }
    if (deps.isBusy(id)) return { kind: 'deferred' }

    try {
      await deps.verifyStaged(staged)
    } catch (err) {
      const reason = errorMessage(err)
      state.failed.add(key)
      deps.warn?.(`[plugins] auto-update verification failed for ${id} ${staged.manifest.version}: ${reason}`)
      return { kind: 'rejected', reason }
    }

    if (!deps.autoUpdateEnabled()) return { kind: 'manual' }
    if (!deps.isUnchanged(entry)) return { kind: 'unchanged-skip' }
    if (deps.isBusy(id)) return { kind: 'deferred' }

    await deps.commit(staged)
    committed = true
    deps.setAvailable(id, staged.manifest.version, null)
    deps.log?.(`[plugins] auto-updated ${id} ${version} -> ${staged.manifest.version}`)
    return { kind: 'updated', version: staged.manifest.version }
  } catch (err) {
    const reason = errorMessage(err)
    deps.warn?.(`[plugins] auto-update commit failed for ${id} ${available}: ${reason}`)
    return { kind: 'failed', reason }
  } finally {
    if (!committed) await deps.discard(staged)
  }
}

function normalizeVersion(raw: string | null): string | null {
  const trimmed = raw?.trim().replace(/^v/, '') ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Errors proving the staged archive itself is invalid or tampered with (hash mismatch, bad archive,
 * malformed manifest, or wrong plugin/version), as opposed to transient network/Hub/stream errors
 * which should retry automatically on the next cycle.
 */
function isArchiveRejection(err: unknown): boolean {
  if (err instanceof DownloadError || err instanceof HubError) return false
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.name === 'TypeError')) {
    return false
  }
  const msg = errorMessage(err)
  return (
    msg.includes('SHA-256 differs') ||
    msg.includes('package.json') ||
    msg.includes('plugin.tsx') ||
    msg.includes('The archive holds') ||
    msg.includes('not a .zip or .tar.gz') ||
    msg.includes('The new archive is the plugin') ||
    msg.includes('on Jaspers Hub is the plugin') ||
    msg.includes('Jaspers Hub served ') ||
    msg.includes('is larger than')
  )
}
