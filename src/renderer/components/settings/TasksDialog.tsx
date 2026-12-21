import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { frameOf } from '../../../shared/loops/loops'
import { currentWorkspace, dispatch, useAppState } from '../../lib/state'
import { TaskList } from './TasksPane'
import { filterTasks, taskBadgeSummary, type TaskFilter } from './summary'

interface Props {
  onClose: () => void
}

/**
 * Top-bar Tasks dialog, parallel to Rooms (`LoopsDialog`):
 * shows every scheduled task across all tabs with running, unread, and failure counts,
 * search and status filters, full SQLite run history, working-memory controls, and edit/pause/run actions.
 */
export function TasksDialog({ onClose }: Props): ReactElement {
  const workspace = useAppState(currentWorkspace)
  const workspaces = useAppState((s) => s.workspaces)
  const tasks = useAppState((s) => s.tasks)
  const taskUnread = useAppState((s) => s.taskUnread ?? {})
  const loops = useAppState((s) => s.loops)
  const grids = useAppState((s) => s.grids)

  const [filter, setFilter] = useState<TaskFilter>('all')
  const [query, setQuery] = useState('')
  const dialog = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    searchInput.current?.focus() ?? dialog.current?.focus()
  }, [])

  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      close.current()
    }
    window.addEventListener('keydown', down, true)
    return () => window.removeEventListener('keydown', down, true)
  }, [])

  const tabs = useMemo(
    () => (workspaces.length > 1 ? new Map(workspaces.map((w) => [w.id, w.name])) : undefined),
    [workspaces],
  )
  const summary = useMemo(() => taskBadgeSummary(tasks, taskUnread), [tasks, taskUnread])
  const filtered = useMemo(() => filterTasks(tasks, filter, query, taskUnread), [tasks, filter, query, taskUnread])

  function jumpToRoom(roomId: string): void {
    const ownerTab = Object.entries(loops).find(([, list]) => list.some((one) => one.id === roomId))?.[0]
    if (!ownerTab) return
    if (ownerTab !== workspace.id) {
      void dispatch({ type: 'tab.select', id: ownerTab })
    }
    const frame = frameOf(grids[ownerTab] ?? {}, roomId)
    if (frame) {
      void dispatch({ type: 'element.focus', workspaceId: ownerTab, elementId: frame.element.id })
    }
    onClose()
  }

  const filterButtons: { id: TaskFilter; label: string; count?: number; alert?: boolean }[] = [
    { id: 'all', label: 'All', count: summary.total },
    { id: 'active', label: 'Active', count: summary.active },
    { id: 'unread', label: 'Unread', count: summary.unread },
    { id: 'failed', label: 'Failed', count: summary.failed, alert: summary.failed > 0 },
  ]

  return (
    <div
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-4"
    >
      <div
        ref={dialog}
        id="tasks-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tasks-dialog-title"
        tabIndex={-1}
        className="relative flex h-160 max-h-[85vh] w-full max-w-4xl flex-col border border-border bg-background shadow-2xl outline-none"
      >
        <button
          type="button"
          aria-label="Close tasks"
          onClick={onClose}
          className="absolute top-2 right-2 z-10 flex h-8 w-8 items-center justify-center bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <svg viewBox="0 0 10 10" fill="none" aria-hidden className="h-3 w-3 stroke-current stroke-[1.25]">
            <path d="M1 1 9 9M9 1 1 9" />
          </svg>
        </button>

        <div className="shrink-0 border-b border-border px-6 pt-5 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3 pr-8">
            <div className="flex items-baseline gap-2">
              <h2 id="tasks-dialog-title" className="text-base font-semibold">
                Tasks
                {summary.total > 0 && (
                  <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">({summary.total})</span>
                )}
              </h2>
              {summary.running > 0 && (
                <span className="text-xs text-muted-foreground tabular-nums">{summary.running} running</span>
              )}
              {summary.unread > 0 && (
                <span className="text-xs text-foreground tabular-nums">{summary.unread} unread</span>
              )}
              {summary.failed > 0 && (
                <span className="text-xs text-destructive tabular-nums">{summary.failed} failed</span>
              )}
            </div>
            <div className="flex items-center gap-1">
              {filterButtons.map((btn) => (
                <button
                  key={btn.id}
                  type="button"
                  onClick={() => setFilter(btn.id)}
                  className={`flex h-6 items-center gap-1 border px-2 text-xs leading-none transition-colors ${
                    filter === btn.id
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <span>{btn.label}</span>
                  {btn.count !== undefined && btn.count > 0 && (
                    <span
                      className={`tabular-nums ${filter === btn.id ? '' : btn.alert ? 'text-destructive' : 'text-foreground'}`}
                    >
                      {btn.count}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>

          <input
            ref={searchInput}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter tasks by instruction, room, or output…"
            aria-label="Filter tasks"
            className="mt-3 w-full border border-border bg-background px-2.5 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-foreground"
          />
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          <TaskList tasks={filtered} tabs={tabs} onJumpRoom={jumpToRoom} />
        </div>
      </div>
    </div>
  )
}
