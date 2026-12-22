import { useMemo, useState, type ReactElement } from 'react'
import type { ArchivedWorkspace } from '../../../shared/state'
import { filterArchivedWorkspaces, formatArchiveSummary } from '../../../shared/tabs/archive'
import { formatAsOf } from '../../../shared/tasks/tasks'
import { errorMessage } from '../../lib/errors'
import { dispatch, useAppState } from '../../lib/state'
import { BUTTON, FIELD } from './Row'

const EMPTY: ArchivedWorkspace[] = []

/**
 * Settings > Archive: tabs shelved from the bottom tab bar instead of directly deleted. Each entry
 * can be restored back to the tab bar intact (layout, rooms, views, color, and tasks) or deleted
 * permanently.
 */
export function ArchivePane(): ReactElement {
  const archived = useAppState((s) => s.archivedWorkspaces) ?? EMPTY
  const [query, setQuery] = useState('')
  const [failed, setFailed] = useState<string | null>(null)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const filtered = useMemo(() => filterArchivedWorkspaces(archived, query), [archived, query])

  const act = (action: Parameters<typeof dispatch>[0]): void => {
    setFailed(null)
    dispatch(action).catch((err: unknown) => setFailed(errorMessage(err)))
  }

  return (
    <section aria-labelledby="settings-archive-title">
      <h3 id="settings-archive-title" className="pr-8 text-base font-semibold">
        Archive
        {archived.length > 0 && (
          <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">({archived.length})</span>
        )}
      </h3>
      <p className="mt-1 pr-8 text-sm text-muted-foreground">
        Tabs you archived from the bottom tab bar. Restore a tab to bring back its layout, rooms, views, and tasks, or
        delete it permanently.
      </p>
      {archived.length > 0 && (
        <div className="mt-4">
          <input
            id="archive-search-input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter archived tabs by name…"
            aria-label="Filter archived tabs"
            className={FIELD}
          />
        </div>
      )}
      {failed && <p className="mt-2 text-sm text-destructive">{failed}</p>}
      {archived.length === 0 ? (
        <p className="mt-5 border-t border-border py-5 text-sm text-muted-foreground">
          No archived tabs yet. Right-click any tab in the bottom bar and choose Archive to keep it here instead of
          deleting it.
        </p>
      ) : filtered.length === 0 ? (
        <p className="mt-4 border-t border-border py-4 text-sm text-muted-foreground">
          No archived tabs match &ldquo;{query.trim()}&rdquo;.
        </p>
      ) : (
        <ol id="archived-tabs-list" className="mt-4 border-t border-border">
          {filtered.map((tab) => (
            <ArchivedTabRow
              key={tab.id}
              tab={tab}
              when={(at) => formatAsOf(at, timeZone)}
              onRestore={() => act({ type: 'tab.restore', id: tab.id })}
              onDelete={() => act({ type: 'tab.deleteArchived', id: tab.id })}
            />
          ))}
        </ol>
      )}
    </section>
  )
}

interface RowProps {
  tab: ArchivedWorkspace
  when: (at: number) => string
  onRestore: () => void
  onDelete: () => void
}

function ArchivedTabRow({ tab, when, onRestore, onDelete }: RowProps): ReactElement {
  const [confirming, setConfirming] = useState(false)
  return (
    <li
      data-archived-tab={tab.id}
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border py-3 last:border-b-0"
    >
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex items-center gap-2 truncate">
          {tab.color && (
            <span
              aria-hidden
              style={{ backgroundColor: tab.color }}
              className="inline-block h-3 w-3 shrink-0 border border-border"
            />
          )}
          <span className="truncate font-medium">{tab.name}</span>
          <span className="shrink-0 text-muted-foreground">· {formatArchiveSummary(tab)}</span>
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">Archived {when(tab.archivedAt)}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {confirming ? (
          <>
            <span className="text-xs text-muted-foreground">Delete permanently?</span>
            <button
              type="button"
              data-archive-delete-confirm={tab.id}
              onClick={onDelete}
              className={`${BUTTON} text-destructive`}
            >
              Delete
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={BUTTON}>
              Keep
            </button>
          </>
        ) : (
          <>
            <button type="button" data-archive-restore={tab.id} onClick={onRestore} className={BUTTON}>
              Restore
            </button>
            <button type="button" data-archive-delete={tab.id} onClick={() => setConfirming(true)} className={BUTTON}>
              Delete
            </button>
          </>
        )}
      </div>
    </li>
  )
}
