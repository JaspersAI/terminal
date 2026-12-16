import { useId, useState, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { TEAM_CHAT_PLUGIN_ID, TEAM_CHAT_PLUGIN_TITLE } from '../../../shared/collab/team-chat'
import { BROWSER_PLUGIN_ID, BROWSER_PLUGIN_TITLE } from '../../../shared/grid/browser'
import type { ConnectionSummary } from '../../../shared/paths'
import type { Action, ConnectionInfo, PluginInfo, SourceApproval } from '../../../shared/state'
import { errorMessage } from '../../lib/errors'
import { dispatch, useAppState } from '../../lib/state'
import { Directory } from './Directory'
import { HubItems, PublishToHub } from './HubPublish'
import { StatusLine } from './InstallPrompt'
import { PluginMark } from './PluginMark'
import { useInstall, type Install } from './use-install'
import { BUTTON, FIELD, PRIMARY, Row } from './Row'
import { Entry, ListHeading, PlusIcon, Split } from './Split'
import { pluginLine, pluginUpdatesLine, shownEntry } from './summary'

type ShownConnection = ConnectionInfo | ConnectionSummary

/** The entry above the plugins. A plugin's id is a folder name, which never starts with +. */
const ADD = '+add'
/** The entry above the plugins for automatic updates and waiting plugin updates. */
const UPDATES = '+updates'
/** The entry under the plugins for what the user published to Jaspers Hub. */
const HUB_ITEMS = '+hub'

/** Settings' Plugins pane: installing one, and every plugin main found a folder for, with its keys and the servers it reaches. */
export function PluginsPane(): ReactElement {
  const plugins = useAppState((s) => s.plugins)
  const connections = useAppState((s) => s.connections)
  return <PluginList plugins={plugins} connections={connections} installs />
}

interface ListProps {
  plugins: Record<string, PluginInfo>
  connections: Record<string, ShownConnection>
  /** Settings puts installing above the plugins; the core/plugins view leaves it out. */
  installs?: boolean
}

/**
 * The plugins by id, and the one picked beside them. Settings shows the list, and so does the
 * core/plugins view. The install under way is held here rather than in a section, since picking
 * another plugin unmounts the section that started it and the prompt still has to ask.
 */
export function PluginList({ plugins, connections, installs = false }: ListProps): ReactElement {
  const [open, setOpen] = useState<string | null>(null)
  const installer = useInstall()
  // Settings lists what the user published to Hub, which needs the sign-in to read.
  const hubItems = useAppState((s) => installs && s.jaspers.signedIn)
  const autoUpdate = useAppState((s) => s.pluginAutoUpdate)
  const list = Object.values(plugins).sort((a, b) => a.id.localeCompare(b.id))
  const waiting = list.filter((plugin) => Boolean(plugin.install?.available))
  if (!installs && list.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        No plugins. Install one in Settings, or put a folder with plugin.tsx in ~/Jaspers/plugins.
      </p>
    )
  }

  const connectionsOf = (plugin: PluginInfo): ShownConnection[] =>
    plugin.connections.flatMap((id) => (connections[id] ? [connections[id]!] : []))
  const shown = shownEntry(open, [
    ...(installs ? [ADD, UPDATES] : []),
    ...list.map((plugin) => plugin.id),
    ...(hubItems ? [HUB_ITEMS] : []),
  ])
  const current = shown.id === null ? undefined : plugins[shown.id]

  return (
    <>
      <Split
        label="Plugins"
        shown={shown.id}
        picked={shown.picked}
        onBack={() => setOpen(null)}
        list={
          <>
            {installs && (
              <ul className="mb-2 border-b border-border pb-2">
                <Entry
                  id={ADD}
                  selected={shown.id === ADD}
                  onSelect={() => setOpen(ADD)}
                  title={
                    <span className="flex items-center gap-2">
                      <span className="shrink-0 text-muted-foreground">
                        <PlusIcon />
                      </span>
                      Add a plugin
                    </span>
                  }
                />
                <Entry
                  id={UPDATES}
                  selected={shown.id === UPDATES}
                  onSelect={() => setOpen(UPDATES)}
                  title={
                    <span className="flex items-center gap-2">
                      <span className="shrink-0 text-muted-foreground">
                        <UpdateIcon />
                      </span>
                      Updates
                    </span>
                  }
                  line={pluginUpdatesLine(autoUpdate, waiting.length)}
                />
              </ul>
            )}
            {list.length === 0 ? (
              <p className="px-4 py-2 text-sm text-muted-foreground">No plugins yet.</p>
            ) : (
              <ul>
                {list.map((plugin) => {
                  const { version, status, alert } = pluginLine(plugin, connectionsOf(plugin))
                  const title = pluginTitle(plugin.id)
                  return (
                    <Entry
                      key={plugin.id}
                      id={plugin.id}
                      selected={shown.id === plugin.id}
                      onSelect={() => setOpen(plugin.id)}
                      icon={<PluginMark id={plugin.id} title={title} plugin={plugin} size="xs" />}
                      title={title}
                      line={
                        <>
                          {version} · <span className={alert ? 'text-destructive' : undefined}>{status}</span>
                        </>
                      }
                    />
                  )
                })}
              </ul>
            )}
            {hubItems && (
              <section aria-label="Jaspers Hub">
                <ListHeading>Jaspers Hub</ListHeading>
                <ul>
                  <Entry
                    id={HUB_ITEMS}
                    selected={shown.id === HUB_ITEMS}
                    onSelect={() => setOpen(HUB_ITEMS)}
                    title="Your Hub items"
                  />
                </ul>
              </section>
            )}
          </>
        }
        detail={
          current ? (
            <PluginSection plugin={current} connections={connectionsOf(current)} installer={installer} />
          ) : shown.id === UPDATES ? (
            <PluginUpdatesSection waiting={waiting} installer={installer} />
          ) : shown.id === HUB_ITEMS ? (
            <HubItems />
          ) : (
            <Directory installer={installer} search />
          )
        }
      />
      {installer.prompt}
    </>
  )
}

const PLUGIN_STATUS: Record<PluginInfo['status'], string> = { building: 'Building', ready: 'Ready', error: 'Error' }
const PLUGIN_COLOR: Record<PluginInfo['status'], string> = {
  building: 'text-muted-foreground',
  ready: 'text-foreground',
  error: 'text-destructive',
}

const STATUS: Record<ConnectionInfo['status'], string> = {
  'needs-secret': 'Needs a key',
  'needs-auth': 'Needs authorization',
  'needs-sign-in': 'Needs sign-in',
  connecting: 'Connecting',
  ready: 'Ready',
  error: 'Error',
}

const STATUS_COLOR: Record<ConnectionInfo['status'], string> = {
  'needs-secret': 'text-destructive',
  'needs-auth': 'text-destructive',
  'needs-sign-in': 'text-destructive',
  connecting: 'text-muted-foreground',
  ready: 'text-foreground',
  error: 'text-destructive',
}

interface SectionProps {
  plugin: PluginInfo
  connections: ShownConnection[]
  installer: Install
}

/**
 * One plugin: what it built to, what it asks for, and what it reaches. This is where a key is pasted
 * and an OAuth flow is started, so it dispatches actions of its own: it is part of the host, not a
 * plugin, and the bridge deliberately carries no such call. A value goes straight to main and never
 * comes back; all the section ever learns is that it is set.
 */
function pluginTitle(id: string): string {
  return id === BROWSER_PLUGIN_ID ? BROWSER_PLUGIN_TITLE : id === TEAM_CHAT_PLUGIN_ID ? TEAM_CHAT_PLUGIN_TITLE : id
}

function PluginSection({ plugin, connections, installer }: SectionProps): ReactElement {
  // Two lines, not one falling back to the other: a dispatch that failed stays until the next one
  // starts, and it must not stand in front of the build error its author is here to read.
  const [failed, setFailed] = useState<string | null>(null)
  const sourceApprovals = useAppState((s) => s.sourceApprovals)
  const approvals = sourceApprovals.filter((a) => a.plugin === plugin.id)
  const builtIn = plugin.dir === 'built-in'
  const title = pluginTitle(plugin.id)
  return (
    <section aria-label={`Plugin ${plugin.id}`}>
      {/* Clear of the close cross in the corner. */}
      <div className="flex items-center gap-3 pr-8">
        <PluginMark id={plugin.id} title={title} plugin={plugin} size="sm" />
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-base font-semibold">{title}</h3>
          <span className={`text-sm ${PLUGIN_COLOR[plugin.status]}`}>{PLUGIN_STATUS[plugin.status]}</span>
          {/* Builds, not the package's version, which the Installed row and the list show. */}
          <span className="text-sm text-muted-foreground">{builtIn ? 'built-in' : `build ${plugin.version}`}</span>
        </div>
      </div>
      {builtIn && plugin.built?.purpose && <p className="mt-1 text-sm text-muted-foreground">{plugin.built.purpose}</p>}
      {plugin.errors[0] && <p className="mt-1 text-sm break-words text-destructive">{plugin.errors[0]}</p>}
      {failed && <p className="mt-1 text-sm break-words text-destructive">{failed}</p>}

      <div className="mt-3 border-t border-border">
        {plugin.secrets.map((secret) => (
          <SecretRow key={secret.key} plugin={plugin.id} secret={secret} onFail={setFailed} />
        ))}
        {connections.map((connection) => (
          <ConnectionBlock key={connection.id} connection={connection} onFail={setFailed} />
        ))}
        {approvals.length > 0 && <ApprovalsBlock approvals={approvals} onFail={setFailed} />}
        {plugin.origin === 'installed' && plugin.install && (
          <InstalledRow plugin={plugin} install={plugin.install} installer={installer} />
        )}
        {plugin.origin === 'built' && plugin.built && (
          <BuiltRow plugin={plugin} built={plugin.built} installer={installer} />
        )}
        {!builtIn && (plugin.origin === 'local' || plugin.origin === 'built') && (
          <Row label="Jaspers Hub" hint="Others can install it once Hub reviews it.">
            <PublishToHub kind="plugin" id={plugin.id} />
          </Row>
        )}
        <Row label="Views">
          <Names ids={plugin.views} />
        </Row>
        <Row label="Sources">
          <Names ids={plugin.sources} />
        </Row>
        {plugin.skills.length > 0 && (
          <Row label="Skills">
            <span className="text-right font-mono text-xs break-words text-muted-foreground">
              {plugin.skills.map((id) => id.slice(id.indexOf(':') + 1)).join(', ')}
            </span>
          </Row>
        )}
        {plugin.host !== 'none' && (
          <Row label="Backend">
            <span className="text-right text-sm text-muted-foreground">
              host {plugin.host}
              {plugin.capabilities.length > 0 && `, ${plugin.capabilities.join(', ')}`}
              {plugin.jobs.length > 0 && `, ${plugin.jobs.length} job${plugin.jobs.length === 1 ? '' : 's'} running`}
            </span>
          </Row>
        )}
        {!builtIn && (
          <div className="border-b border-border py-3 text-sm">
            <span>Folder</span>
            <p className="mt-1 font-mono text-xs break-all text-muted-foreground">{plugin.dir}</p>
          </div>
        )}
      </div>
    </section>
  )
}

interface InstalledProps {
  plugin: PluginInfo
  install: NonNullable<PluginInfo['install']>
  installer: Install
}

const APPROVAL_VIA: Record<SourceApproval['via'], string> = {
  tile: 'bound thread',
  prompt: 'standing approval',
  task: 'scheduled task',
}

function ApprovalsBlock({
  approvals,
  onFail,
}: {
  approvals: readonly SourceApproval[]
  onFail: (message: string | null) => void
}): ReactElement {
  return (
    <div className="border-b border-border py-3 text-sm" aria-label="Approved destinations">
      <div className="font-medium">Approved destinations</div>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Channels or threads the assistant and scheduled tasks may write to without asking again.
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {approvals.map((entry) => {
          const title = entry.label ? `${entry.label} (${entry.destination})` : entry.destination
          const scope = entry.thread ? `thread ${entry.thread}` : 'whole channel'
          return (
            <li key={entry.id} className="flex items-center justify-between gap-3 border border-border px-2.5 py-1.5">
              <div className="min-w-0">
                <div className="truncate font-mono text-xs">{title}</div>
                <div className="text-xs text-muted-foreground">
                  {scope} · {APPROVAL_VIA[entry.via]}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onFail(null)
                  void Promise.resolve(dispatch({ type: 'sourceApproval.remove', id: entry.id })).catch(
                    (err: unknown) => onFail(errorMessage(err)),
                  )
                }}
                className={BUTTON}
              >
                Remove
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** An installed plugin: where it came from, a new version from there, or away with it. */
function InstalledRow({ plugin, install, installer }: InstalledProps): ReactElement {
  const { busy, start } = installer
  const available = install.available
  return (
    <Row
      label={available ? `Installed ${install.version} · ${available} available` : `Installed ${install.version}`}
      hint={install.source}
    >
      <Removal plugin={plugin} installer={installer}>
        {install.updatable && (
          <button
            type="button"
            disabled={busy}
            onClick={() => start({ kind: 'update', id: plugin.id })}
            className={available ? PRIMARY : BUTTON}
          >
            {available ? `Update to ${available}` : 'Update'}
          </button>
        )}
      </Removal>
    </Row>
  )
}

interface BuiltProps {
  plugin: PluginInfo
  built: NonNullable<PluginInfo['built']>
  installer: Install
}

/** A plugin the assistant built: what it is for, when the user approved it, or away with it. */
function BuiltRow({ plugin, built, installer }: BuiltProps): ReactElement {
  const when = new Date(built.at)
  const date = Number.isNaN(when.getTime()) ? '' : ` ${when.toLocaleDateString()}`
  return (
    <Row label={`Built by the assistant${date}`} hint={built.purpose}>
      <Removal plugin={plugin} installer={installer} />
    </Row>
  )
}

/** How a plugin the app put there leaves: a confirmation, then its folder to the trash. `children` are the row's other buttons. */
function Removal({
  plugin,
  installer,
  children,
}: {
  plugin: PluginInfo
  installer: Install
  children?: ReactNode
}): ReactElement {
  const { busy } = installer
  const [confirming, setConfirming] = useState(false)
  const [removal, setRemoval] = useState<{ text: string; error: boolean } | null>(null)
  // The plugin's own files live beside the plugins folder, under its id.
  const data = plugin.dir.replace(/[/\\]plugins[/\\][^/\\]+$/, (match) => `${match[0]}${plugin.id}`)

  function remove(): void {
    setConfirming(false)
    setRemoval({ text: `Removing ${plugin.id}…`, error: false })
    dispatch({ type: 'plugin.remove', id: plugin.id }).catch((err: unknown) =>
      setRemoval({ text: errorMessage(err), error: true }),
    )
  }

  return (
    <>
      {confirming ? (
        <>
          <p className="text-sm">
            Remove {plugin.id}? Its keys are deleted. Its files in {data} stay.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setConfirming(false)} className={BUTTON}>
              Keep
            </button>
            <button type="button" onClick={remove} className={`${BUTTON} text-destructive`}>
              Remove
            </button>
          </div>
        </>
      ) : (
        <div className="flex justify-end gap-2">
          {children}
          <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={BUTTON}>
            Remove
          </button>
        </div>
      )}
      <StatusLine line={removal ?? (installer.lineFor === plugin.id ? installer.line : null)} />
    </>
  )
}

/** Registry ids without the plugin's own prefix, since the section is the plugin's. */
function Names({ ids }: { ids: string[] }): ReactElement {
  return (
    <span className="text-right font-mono text-xs break-words text-muted-foreground">
      {ids.map((id) => id.slice(id.indexOf('/') + 1)).join(', ') || 'none'}
    </span>
  )
}

function ConnectionBlock({
  connection,
  onFail,
}: {
  connection: ShownConnection
  onFail: (message: string | null) => void
}): ReactElement {
  const updates = useAppState((s) => s.updates)
  const { id, status, tools } = connection
  const name = id.slice(id.indexOf('/') + 1)

  function act(action: Action): void {
    onFail(null)
    dispatch(action).catch((err: unknown) => onFail(errorMessage(err)))
  }

  return (
    <div className="border-b border-border py-3 text-sm">
      <div className="flex items-center gap-x-2">
        <span className="min-w-0 truncate">
          Connection <span className="font-mono">{name}</span>
        </span>
        <span className="shrink-0 text-muted-foreground">
          {connection.transport === 'http' ? 'Streamable HTTP' : 'stdio'}
        </span>
        <span className={`shrink-0 ${STATUS_COLOR[status]}`}>
          {connection.updateRequired ? 'Update required' : STATUS[status]}
        </span>
        <div className="ml-auto flex shrink-0 gap-1.5">
          {status === 'needs-auth' && (
            <button type="button" onClick={() => act({ type: 'connection.authorize', id })} className={BUTTON}>
              Authorize
            </button>
          )}
          {status === 'needs-sign-in' && (
            <button type="button" onClick={() => act({ type: 'jaspers.signIn' })} className={BUTTON}>
              Sign in with Jaspers
            </button>
          )}
          {connection.updateRequired && updates.status === 'ready' && (
            <button type="button" onClick={() => act({ type: 'updates.install' })} className={BUTTON}>
              Restart to update
            </button>
          )}
          {connection.updateRequired &&
            updates.supported &&
            updates.status !== 'ready' &&
            updates.status !== 'checking' &&
            updates.status !== 'downloading' && (
              <button type="button" onClick={() => act({ type: 'updates.check' })} className={BUTTON}>
                Check for updates
              </button>
            )}
          <button type="button" onClick={() => act({ type: 'connection.reconnect', id })} className={BUTTON}>
            Reconnect
          </button>
        </div>
      </div>
      {connection.error && <p className="mt-1 break-words text-destructive">{connection.error}</p>}
      <p className="mt-1 text-muted-foreground">
        {tools.length} tool{tools.length === 1 ? '' : 's'}
        {tools.length > 0 && (
          <span className="font-mono text-xs">
            : {tools.map((t) => (typeof t === 'string' ? t : t.name)).join(', ')}
          </span>
        )}
      </p>
    </div>
  )
}

interface SecretProps {
  plugin: string
  secret: PluginInfo['secrets'][number]
  onFail: (message: string | null) => void
}

function SecretRow({ plugin, secret, onFail }: SecretProps): ReactElement {
  const [value, setValue] = useState('')
  const [clientId, setClientId] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const field = useId()

  function save(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (!value) return
    onFail(null)
    // The field is cleared first: nothing keeps the value once it is on its way to main.
    const sending = value
    setValue('')
    dispatch({ type: 'plugin.setSecret', plugin, key: secret.key, value: sending }).catch((err: unknown) =>
      onFail(errorMessage(err)),
    )
  }

  function signIn(): void {
    if (signingIn) return
    onFail(null)
    setSigningIn(true)
    dispatch({
      type: 'plugin.authorizeSecret',
      plugin,
      key: secret.key,
      ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
    })
      .catch((err: unknown) => onFail(errorMessage(err)))
      .finally(() => setSigningIn(false))
  }

  function clear(): void {
    onFail(null)
    dispatch({ type: 'plugin.clearSecret', plugin, key: secret.key }).catch((err: unknown) => onFail(errorMessage(err)))
  }

  return (
    <Row label={secret.label} htmlFor={field} hint={secret.set ? 'Saved in system keychain' : 'Not set'}>
      <div className="flex flex-col items-end gap-2">
        {secret.oauth && (
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            {!secret.oauth.hasClientId && (
              <input
                type="text"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="OAuth Client ID"
                className={`${FIELD} min-w-0 flex-1 font-mono`}
              />
            )}
            <button
              type="button"
              disabled={signingIn || (!secret.oauth.hasClientId && !clientId.trim())}
              onClick={signIn}
              className={PRIMARY}
            >
              {signingIn ? 'Waiting for browser…' : secret.set ? 'Reconnect' : 'Sign in'}
            </button>
            {secret.set && (
              <button type="button" onClick={clear} className={BUTTON}>
                Disconnect
              </button>
            )}
          </div>
        )}
        <form onSubmit={save} className="flex w-full gap-2">
          <input
            id={field}
            name={secret.key}
            type="password"
            value={value}
            autoComplete="off"
            placeholder={
              secret.set ? 'Paste token to replace' : secret.oauth ? 'Or paste token directly' : 'Paste the value'
            }
            onChange={(event) => setValue(event.target.value)}
            className={`${FIELD} min-w-0 flex-1 font-mono`}
          />
          <button type="submit" className={BUTTON}>
            Save
          </button>
        </form>
      </div>
    </Row>
  )
}

function PluginUpdatesSection({ waiting, installer }: { waiting: PluginInfo[]; installer: Install }): ReactElement {
  const autoUpdate = useAppState((s) => s.pluginAutoUpdate)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)

  function setAuto(enabled: boolean): void {
    setFailed(null)
    dispatch({ type: 'plugins.setAutoUpdate', enabled }).catch((err: unknown) => setFailed(errorMessage(err)))
  }

  function checkNow(): void {
    if (checking) return
    setFailed(null)
    setChecking(true)
    dispatch({ type: 'plugins.checkUpdates' })
      .then(() => setChecked(true))
      .catch((err: unknown) => setFailed(errorMessage(err)))
      .finally(() => setChecking(false))
  }

  const checkHint = checking
    ? 'Checking installed plugins…'
    : checked
      ? waiting.length === 0
        ? 'All plugins are up to date.'
        : `${waiting.length} ${waiting.length === 1 ? 'update' : 'updates'} waiting below.`
      : 'Check installed Hub and GitHub plugins now.'

  return (
    <section aria-labelledby="plugin-updates-title">
      <div className="pr-8">
        <h3 id="plugin-updates-title" className="text-base font-semibold">
          Plugin updates
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Checks after launch and every few hours. Official, reviewed Jaspers Hub plugins update automatically when no
          jobs or requests are running; third-party and GitHub plugins always ask first.
        </p>
      </div>
      {failed && <p className="mt-3 text-sm break-words text-destructive">{failed}</p>}

      <div className="mt-4 border-t border-border">
        <Row
          label="Automatic updates"
          hint={
            autoUpdate
              ? 'On: official, reviewed plugins from Jaspers Hub update automatically when no jobs or requests are running.'
              : 'Off: updates are checked in the background and wait here until you install them.'
          }
        >
          <div className="flex justify-end">
            {[false, true].map((on) => (
              <button
                key={String(on)}
                type="button"
                aria-pressed={autoUpdate === on}
                onClick={() => setAuto(on)}
                className={`-ml-px border border-border px-3 py-1 text-sm first:ml-0 ${
                  autoUpdate === on
                    ? 'relative z-10 border-primary bg-primary text-primary-foreground'
                    : 'hover:bg-muted'
                }`}
              >
                {on ? 'On' : 'Off'}
              </button>
            ))}
          </div>
        </Row>

        <Row label="Check for updates" hint={checkHint}>
          <div className="flex justify-end">
            <button type="button" disabled={checking} onClick={checkNow} className={BUTTON}>
              {checking ? 'Checking…' : 'Check for updates'}
            </button>
          </div>
        </Row>
      </div>

      {waiting.length > 0 && (
        <div className="mt-6">
          <h4 className="text-xs text-muted-foreground">Available updates</h4>
          <ul className="mt-2 border-t border-border">
            {waiting.map((plugin) => {
              const install = plugin.install
              if (!install?.available) return null
              const title = pluginTitle(plugin.id)
              return (
                <li key={plugin.id} className="border-b border-border py-2.5">
                  <div className="flex items-center gap-3">
                    <PluginMark id={plugin.id} title={title} plugin={plugin} size="sm" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{title}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {install.version} → {install.available} · {install.source}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={installer.busy}
                      onClick={() => installer.start({ kind: 'update', id: plugin.id })}
                      className={PRIMARY}
                    >
                      Update to {install.available}
                    </button>
                  </div>
                  <StatusLine line={installer.lineFor === plugin.id ? installer.line : null} />
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </section>
  )
}

function UpdateIcon(): ReactElement {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden className="h-4 w-4 stroke-current stroke-[1.25]">
      <path d="M13 6.5A5 5 0 0 0 3.6 5M3 9.5A5 5 0 0 0 12.4 11M3.5 2.5V5H6M12.5 13.5V11H10" />
    </svg>
  )
}
