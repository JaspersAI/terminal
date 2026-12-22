import { useMemo, useState, type ReactElement } from 'react'
import { loopTitle } from '../../../shared/loops/loops'
import type { ArchivedRoom, ArchivedWorkspace } from '../../../shared/state'
import { filterArchivedRooms, filterArchivedWorkspaces, formatArchiveSummary } from '../../../shared/tabs/archive'
import { formatAsOf } from '../../../shared/tasks/tasks'
import { errorMessage } from '../../lib/errors'
import { dispatch, useAppState } from '../../lib/state'
import { BUTTON, FIELD } from './Row'

const EMPTY_TABS: ArchivedWorkspace[] = []
const EMPTY_ROOMS: ArchivedRoom[] = []

/**
 * Settings > Archive: tabs and rooms shelved instead of directly deleted. Archived items and their
 * jobs, notifications, and stored context stay hidden from the agent until restored, or can be
 * deleted permanently.
 */
export function ArchivePane(): ReactElement {
  const archivedTabs = useAppState((s) => s.archivedWorkspaces) ?? EMPTY_TABS
  const archivedRooms = useAppState((s) => s.archivedRooms) ?? EMPTY_ROOMS
  const [query, setQuery] = useState('')
  const [failed, setFailed] = useState<string | null>(null)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const filteredTabs = useMemo(() => filterArchivedWorkspaces(archivedTabs, query), [archivedTabs, query])
  const filteredRooms = useMemo(() => filterArchivedRooms(archivedRooms, query), [archivedRooms, query])
  const totalCount = archivedTabs.length + archivedRooms.length

  const act = (action: Parameters<typeof dispatch>[0]): void => {
    setFailed(null)
    dispatch(action).catch((err: unknown) => setFailed(errorMessage(err)))
  }

  return (
    <section aria-labelledby="settings-archive-title">
      <h3 id="settings-archive-title" className="pr-8 text-base font-semibold">
        Archive
        {totalCount > 0 && (
          <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">({totalCount})</span>
        )}
      </h3>
      <p className="mt-1 pr-8 text-sm text-muted-foreground">
        Tabs and rooms you archived. Archived tabs hide their rooms, jobs, notifications, and stored data from the
        agent; archived rooms hide their room record, conversation, and tasks (datasets fetched on a tab stay with that
        tab). Restore any item to bring it back intact, or delete it permanently.
      </p>
      {totalCount > 0 && (
        <div className="mt-4">
          <input
            id="archive-search-input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter archived tabs and rooms…"
            aria-label="Filter archived tabs and rooms"
            className={FIELD}
          />
        </div>
      )}
      {failed && <p className="mt-2 text-sm text-destructive">{failed}</p>}
      {totalCount === 0 ? (
        <p className="mt-5 border-t border-border py-5 text-sm text-muted-foreground">
          Nothing archived yet. Right-click any tab in the bottom bar or choose Archive in Rooms to keep work here
          instead of deleting it.
        </p>
      ) : filteredTabs.length === 0 && filteredRooms.length === 0 ? (
        <p className="mt-4 border-t border-border py-4 text-sm text-muted-foreground">
          No archived tabs or rooms match &ldquo;{query.trim()}&rdquo;.
        </p>
      ) : (
        <div className="mt-5 space-y-6">
          {filteredTabs.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-medium text-muted-foreground">Tabs ({filteredTabs.length})</h4>
              <ol id="archived-tabs-list" className="border-t border-border">
                {filteredTabs.map((tab) => (
                  <ArchivedTabRow
                    key={tab.id}
                    tab={tab}
                    when={(at) => formatAsOf(at, timeZone)}
                    onRestore={() => act({ type: 'tab.restore', id: tab.id })}
                    onDelete={() => act({ type: 'tab.deleteArchived', id: tab.id })}
                  />
                ))}
              </ol>
            </div>
          )}
          {filteredRooms.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-medium text-muted-foreground">Rooms ({filteredRooms.length})</h4>
              <ol id="archived-rooms-list" className="border-t border-border">
                {filteredRooms.map((room) => (
                  <ArchivedRoomRow
                    key={room.id}
                    room={room}
                    when={(at) => formatAsOf(at, timeZone)}
                    onRestore={() => act({ type: 'room.restoreArchived', id: room.id })}
                    onDelete={() => act({ type: 'room.deleteArchived', id: room.id })}
                  />
                ))}
              </ol>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

interface TabRowProps {
  tab: ArchivedWorkspace
  when: (at: number) => string
  onRestore: () => void
  onDelete: () => void
}

function ArchivedTabRow({ tab, when, onRestore, onDelete }: TabRowProps): ReactElement {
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

interface RoomRowProps {
  room: ArchivedRoom
  when: (at: number) => string
  onRestore: () => void
  onDelete: () => void
}

function ArchivedRoomRow({ room, when, onRestore, onDelete }: RoomRowProps): ReactElement {
  const [confirming, setConfirming] = useState(false)
  return (
    <li
      data-archived-room={room.id}
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border py-3 last:border-b-0"
    >
      <div className="min-w-0 flex-1 text-sm">
        <p className="truncate">
          <span className="font-medium">{loopTitle(room)}</span>
          {room.title && (
            <span className="text-muted-foreground">
              {' · '}
              {loopTitle(room.id)}
            </span>
          )}
          <span className="text-muted-foreground">
            {' · '}From {room.fromTabName}
            {room.taskCount > 0 ? ` · ${room.taskCount} ${room.taskCount === 1 ? 'task' : 'tasks'}` : ''}
          </span>
        </p>
        {room.desc && <p className="truncate text-muted-foreground">{room.desc}</p>}
        <p className="mt-0.5 text-xs text-muted-foreground">Archived {when(room.archivedAt)}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {confirming ? (
          <>
            <span className="text-xs text-muted-foreground">Delete permanently?</span>
            <button
              type="button"
              data-archive-room-delete-confirm={room.id}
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
            <button type="button" data-archive-room-restore={room.id} onClick={onRestore} className={BUTTON}>
              Restore
            </button>
            <button
              type="button"
              data-archive-room-delete={room.id}
              onClick={() => setConfirming(true)}
              className={BUTTON}
            >
              Delete
            </button>
          </>
        )}
      </div>
    </li>
  )
}
