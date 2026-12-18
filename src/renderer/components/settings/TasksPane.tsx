import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { loopName } from '../../../shared/loops/loops'
import type { Action } from '../../../shared/state'
import type { StoredTaskRun, TaskMemoryState } from '../../../shared/tasks/runs'
import {
  isFinished,
  scheduleText,
  shortLocal,
  taskKindOf,
  taskNeedsEdit,
  taskObserveOf,
  taskStatus,
  taskTargetRoomOf,
  type Task,
  type TaskObserve,
  type TaskPatch,
  type TaskStatus,
} from '../../../shared/tasks/tasks'
import { errorMessage } from '../../lib/errors'
import { dispatch, useAppState } from '../../lib/state'
import { BUTTON } from './Row'
import { Entry, PinnedEntry, Split } from './Split'
import { shownEntry, TASK_STATUS, taskAnswerText, taskLine, taskScopeText } from './summary'

/** The entry above the tasks. Task ids are t<n>. */
const ABOUT = '+about'

/** Settings' Tasks pane: what tasks are, and every scheduled task across tabs and rooms, newest first. */
export function TasksPane(): ReactElement {
  const tasks = useAppState((s) => s.tasks)
  const workspaces = useAppState((s) => s.workspaces)
  const tabs = useMemo(
    () => (workspaces.length > 1 ? new Map(workspaces.map((w) => [w.id, w.name])) : undefined),
    [workspaces],
  )
  return (
    <TaskList
      tasks={tasks}
      tabs={tabs}
      about={
        <>
          <p className="pr-8 text-sm text-muted-foreground">
            Work the app runs on a schedule or when observed rooms, panels, or stored data change. Scheduled AI runs
            execute centrally on fresh, bounded threads without cluttering Central chat, and keep full run history in
            SQLite.
          </p>
          <p className="mt-2 mb-6 text-sm text-muted-foreground">
            Closing the window keeps Jaspers running in the menu bar, and every tab’s tasks with it. Quit from the menu
            bar icon to stop them.
          </p>
          <OpenAtLogin />
        </>
      }
    />
  )
}

/** Whether Jaspers starts, hidden, when the user logs in. The OS keeps the setting; main reads it back. */
function OpenAtLogin(): ReactElement {
  const { openAtLogin, canOpenAtLogin } = useAppState((s) => s.background)
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <div className="flex items-center justify-between gap-6 border-y border-border py-3">
      <div className="min-w-0 text-sm">
        <span>Open at login</span>
        <div className={`mt-0.5 text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`}>
          {failed ??
            (canOpenAtLogin
              ? 'Starts Jaspers hidden when you log in.'
              : 'Needs the packaged app, on macOS or Windows.')}
        </div>
      </div>
      <button
        type="button"
        aria-pressed={openAtLogin}
        disabled={!canOpenAtLogin}
        onClick={() => {
          setFailed(null)
          dispatch({ type: 'background.setOpenAtLogin', enabled: !openAtLogin }).catch((err: unknown) =>
            setFailed(errorMessage(err)),
          )
        }}
        className={`${BUTTON} disabled:opacity-50 disabled:hover:bg-transparent`}
      >
        {openAtLogin ? 'On' : 'Off'}
      </button>
    </div>
  )
}

const STATUS_COLOR: Record<TaskStatus, string> = {
  running: 'text-muted-foreground',
  paused: 'text-muted-foreground',
  'budget-paused': 'text-muted-foreground',
  scheduled: 'text-foreground',
  done: 'text-muted-foreground',
  failed: 'text-destructive',
}

const KIND_LABEL: Record<'call' | 'ask' | 'watch', string> = {
  call: 'Call',
  ask: 'Ask',
  watch: 'Watch',
}

interface ListProps {
  /** Tasks to show across tabs. */
  tasks: Task[]
  /** Tab names by workspace id when showing tasks across multiple tabs. */
  tabs?: ReadonlyMap<string, string>
  /** What Settings says above the tasks; the dialog and core/tasks view leave it out. */
  about?: ReactNode
  /** Optional handler to jump straight to an observed or target room. */
  onJumpRoom?: (roomId: string) => void
}

/** The tasks, newest first, and the one picked beside them. Shared by TasksDialog, Settings, and core/tasks. */
export function TaskList({ tasks, tabs, about, onJumpRoom }: ListProps): ReactElement {
  const [open, setOpen] = useState<string | null>(null)
  const taskUnread = useAppState((s) => s.taskUnread ?? {})
  if (about === undefined && tasks.length === 0) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        No scheduled tasks yet. Ask Central or a room’s assistant to schedule one.
      </p>
    )
  }

  const newest = [...tasks].reverse()
  const shown = shownEntry(open, [...(about === undefined ? [] : [ABOUT]), ...newest.map((task) => task.id)])
  const current = newest.find((task) => task.id === shown.id)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const now = Date.now()

  return (
    <Split
      label="Tasks"
      shown={shown.id}
      picked={shown.picked}
      onBack={() => setOpen(null)}
      list={
        <>
          {about !== undefined && (
            <PinnedEntry id={ABOUT} selected={shown.id === ABOUT} onSelect={() => setOpen(ABOUT)}>
              About tasks
            </PinnedEntry>
          )}
          {newest.length === 0 ? (
            <p className="px-4 py-2 text-sm text-muted-foreground">No scheduled tasks.</p>
          ) : (
            <ul>
              {newest.map((task) => {
                const { status, when, alert } = taskLine(task, now, timeZone)
                const unread = taskUnread[task.id] ?? 0
                const scope = taskScopeText(task)
                const tab = tabs?.get(task.workspaceId)
                const needsEdit = taskNeedsEdit(task)
                return (
                  <Entry
                    key={task.id}
                    id={task.id}
                    selected={shown.id === task.id}
                    onSelect={() => setOpen(task.id)}
                    title={task.instructions}
                    line={
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {unread > 0 && <span aria-label={`${unread} unread`} className="h-1.5 w-1.5 bg-foreground" />}
                        <span className={alert || needsEdit ? 'text-destructive' : undefined}>
                          {needsEdit ? 'Needs edit' : status}
                        </span>
                        <span>· {KIND_LABEL[taskKindOf(task)]}</span>
                        {scope ? <span>· {scope}</span> : null}
                        {tab ? <span>· {tab}</span> : null}
                        <span>· {when}</span>
                      </span>
                    }
                  />
                )
              })}
            </ul>
          )}
        </>
      }
      detail={
        current ? (
          <TaskDetail
            task={current}
            tab={tabs?.get(current.workspaceId)}
            unread={taskUnread[current.id] ?? 0}
            now={now}
            timeZone={timeZone}
            onJumpRoom={onJumpRoom}
          />
        ) : (
          about
        )
      }
    />
  )
}

function TaskDetail({
  task,
  tab,
  unread,
  now,
  timeZone,
  onJumpRoom,
}: {
  task: Task
  tab?: string
  unread: number
  now: number
  timeZone: string
  onJumpRoom?: (roomId: string) => void
}): ReactElement {
  const loops = useAppState((s) => s.loops)
  const closedLoops = useAppState((s) => s.closedLoops)
  const [failed, setFailed] = useState<string | null>(null)
  const [runs, setRuns] = useState<StoredTaskRun[] | null>(null)
  const [includeUnchanged, setIncludeUnchanged] = useState(false)
  const [memory, setMemory] = useState<TaskMemoryState | null>(null)
  const [editing, setEditing] = useState(false)
  const [draftInstructions, setDraftInstructions] = useState(task.instructions)
  const [draftEverySec, setDraftEverySec] = useState(task.every !== null ? String(Math.round(task.every / 1000)) : '')
  const [draftObserveMode, setDraftObserveMode] = useState<'none' | 'all_rooms' | 'rooms'>(taskObserveOf(task).kind)
  const [draftRooms, setDraftRooms] = useState(() => {
    const obs = taskObserveOf(task)
    return obs.kind === 'rooms' ? obs.roomIds.map(loopName).join(', ') : ''
  })

  useEffect(() => {
    setEditing(false)
    setFailed(null)
    setDraftInstructions(task.instructions)
    setDraftEverySec(task.every !== null ? String(Math.round(task.every / 1000)) : '')
    const obs = taskObserveOf(task)
    setDraftObserveMode(obs.kind)
    setDraftRooms(obs.kind === 'rooms' ? obs.roomIds.map(loopName).join(', ') : '')
  }, [task.id, task.instructions, task.every, task.observe, task.targetRoomId, task.roomId])

  const loadHistory = useCallback(() => {
    if (typeof window === 'undefined' || !window.app?.tasks) return
    void window.app.tasks
      .runs({ taskId: task.id, limit: 30, includeUnchanged })
      .then(setRuns)
      .catch(() => setRuns([]))
    void window.app.tasks
      .state(task.id)
      .then(setMemory)
      .catch(() => setMemory(null))
  }, [task.id, includeUnchanged])

  useEffect(() => {
    loadHistory()
  }, [loadHistory, task.runs, task.running, task.lastRun?.at])

  useEffect(() => {
    if (unread > 0) {
      void dispatch({ type: 'task.markRead', id: task.id }).catch(() => undefined)
    }
  }, [task.id, unread])

  const status = taskStatus(task, now)
  const kind = taskKindOf(task)
  const observe = taskObserveOf(task)
  const targetRoomId = taskTargetRoomOf(task)
  const needsEditTool = taskNeedsEdit(task)
  const when = (at: number): string => shortLocal(at, now, timeZone)

  const targetIsReplica = useMemo(() => {
    if (!targetRoomId) return false
    const all = [...Object.values(loops).flat(), ...Object.values(closedLoops).flat()]
    return Boolean(all.find((l) => l.id === targetRoomId)?.replica)
  }, [targetRoomId, loops, closedLoops])

  function act(action: Action): void {
    setFailed(null)
    dispatch(action)
      .then(() => {
        if (action.type === 'task.clearNote') setMemory((prev) => (prev ? { ...prev, note: '' } : prev))
      })
      .catch((err: unknown) => setFailed(errorMessage(err)))
  }

  function saveEdit(): void {
    setFailed(null)
    const patch: TaskPatch = { instructions: draftInstructions.trim() }
    if (!task.at || task.at.until) {
      const trimmedSec = draftEverySec.trim()
      if (trimmedSec === '') {
        if (!task.at) patch.every = null
      } else {
        const secs = Number(trimmedSec)
        if (!Number.isFinite(secs) || secs <= 0) {
          setFailed('Interval must be a positive number of seconds.')
          return
        }
        patch.every = Math.round(secs * 1000)
      }
    }
    const nextObserve: TaskObserve =
      draftObserveMode === 'all_rooms'
        ? { kind: 'all_rooms' }
        : draftObserveMode === 'rooms'
          ? {
              kind: 'rooms',
              roomIds: draftRooms
                .split(/[,\s]+/)
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : { kind: 'none' }
    patch.observe = nextObserve
    dispatch({ type: 'task.update', id: task.id, patch })
      .then(() => setEditing(false))
      .catch((err: unknown) => setFailed(errorMessage(err)))
  }

  const schedule = task.at !== null || task.every !== null ? scheduleText(task) : `once at ${when(task.executeAt)}`
  const parts = [task.id, KIND_LABEL[kind], schedule]
  if (tab) parts.push(tab)
  if (task.model) parts.push(`on ${task.model}`)
  if (task.enabled && task.nextAt !== null) parts.push(`next ${when(task.nextAt)}`)
  if (task.lastRun) parts.push(`last ${when(task.lastRun.at)} ${task.lastRun.ok ? 'ok' : 'failed'}`)
  if (task.lastCheckedAt && (!task.lastRun || task.lastCheckedAt > task.lastRun.at)) {
    parts.push(`checked ${when(task.lastCheckedAt)}`)
  }
  parts.push(`${task.runs} ${task.runs === 1 ? 'run' : 'runs'}`)
  const failure = task.lastRun && !task.lastRun.ok ? task.lastRun.result : ''
  const answer = taskAnswerText(task, runs)
  const commands = task.commands ?? []

  return (
    <section aria-label={`Task ${task.id}`}>
      {/* Clear of the close cross in the corner. */}
      <h3 className="pr-8 text-base font-semibold break-words whitespace-pre-wrap">{task.instructions}</h3>
      <p className="mt-1 text-sm">
        <span className={STATUS_COLOR[status]}>{TASK_STATUS[status]}</span>
        <span className="text-muted-foreground"> · {parts.join(' · ')}</span>
      </p>

      {/* Observation scope and target room */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span>Observes:</span>
        {observe.kind === 'all_rooms' ? (
          <span className="border border-border px-1.5 py-0.5 text-foreground">All rooms</span>
        ) : observe.kind === 'rooms' ? (
          observe.roomIds.map((roomId) =>
            onJumpRoom ? (
              <button
                key={roomId}
                type="button"
                onClick={() => onJumpRoom(roomId)}
                className="border border-border px-1.5 py-0.5 text-foreground hover:bg-muted"
              >
                {loopName(roomId)}
              </button>
            ) : (
              <span key={roomId} className="border border-border px-1.5 py-0.5 text-foreground">
                {loopName(roomId)}
              </span>
            ),
          )
        ) : (
          <span>None</span>
        )}
        {targetRoomId && (
          <>
            <span className="ml-2">Target room:</span>
            {onJumpRoom ? (
              <button
                type="button"
                onClick={() => onJumpRoom(targetRoomId)}
                className="border border-border px-1.5 py-0.5 text-foreground hover:bg-muted"
              >
                {loopName(targetRoomId)}
              </button>
            ) : (
              <span className="border border-border px-1.5 py-0.5 text-foreground">{loopName(targetRoomId)}</span>
            )}
          </>
        )}
      </div>

      {targetIsReplica && (
        <p className="mt-2 border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
          Target room is a teammate’s shared replica: this task runs watch-only and cannot edit views in that room.
        </p>
      )}

      {needsEditTool && (
        <p className="mt-2 border border-destructive/40 px-2.5 py-1.5 text-xs text-destructive">
          Needs edit: instructions reference <code className="font-mono">{needsEditTool}</code>, which scheduled tasks
          no longer call. Click Edit to update instructions.
        </p>
      )}

      {status === 'budget-paused' && (
        <p className="mt-2 text-xs text-muted-foreground">
          Daily autonomous token budget is spent. Resumes automatically tomorrow, or raise Daily budget in Settings &gt;
          Data.
        </p>
      )}
      {task.call && (
        <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
          {task.call.tool} {JSON.stringify(task.call.input)}
        </p>
      )}
      {task.watchSql && (
        <pre className="mt-1 max-h-24 overflow-auto border border-border p-2 font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">
          {task.watchSql}
        </pre>
      )}
      {commands.length > 0 && (
        <div className="mt-2">
          <p className="text-xs text-muted-foreground">
            Runs without asking, as you allowed. Remove the task to end it.
          </p>
          {commands.map((command) => (
            <pre
              key={command}
              className="mt-1 max-h-40 overflow-auto border border-border p-2 font-mono text-xs break-all whitespace-pre-wrap"
            >
              {command}
            </pre>
          ))}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={task.running}
          onClick={() => act({ type: 'task.run', id: task.id })}
          className={`${BUTTON} disabled:opacity-50 disabled:hover:bg-transparent`}
        >
          Run now
        </button>
        {(!isFinished(task) || !task.enabled) && (
          <button
            type="button"
            onClick={() => act({ type: 'task.setEnabled', id: task.id, enabled: !task.enabled })}
            className={BUTTON}
          >
            {task.enabled ? 'Pause' : 'Resume'}
          </button>
        )}
        <button type="button" onClick={() => setEditing((v) => !v)} className={BUTTON}>
          {editing ? 'Cancel edit' : 'Edit'}
        </button>
        <button type="button" onClick={() => act({ type: 'task.remove', id: task.id })} className={BUTTON}>
          Remove
        </button>
      </div>

      {editing && (
        <div className="mt-3 flex flex-col gap-2.5 border border-border bg-muted/20 p-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">Instructions</span>
            <textarea
              value={draftInstructions}
              onChange={(e) => setDraftInstructions(e.target.value)}
              rows={3}
              className="border border-border bg-background p-2 text-xs text-foreground outline-none focus:border-foreground"
            />
          </label>
          {(!task.at || task.at.until) && (
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">Repeat every (seconds, empty for once)</span>
              <input
                type="number"
                min={1}
                value={draftEverySec}
                onChange={(e) => setDraftEverySec(e.target.value)}
                className="w-40 border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-foreground"
              />
            </label>
          )}
          <div className="flex flex-col gap-1">
            <span className="text-muted-foreground">Observed rooms</span>
            <div className="flex flex-wrap gap-2">
              {(['none', 'rooms', 'all_rooms'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setDraftObserveMode(mode)}
                  className={`border px-2 py-1 text-xs ${
                    draftObserveMode === mode
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {mode === 'none' ? 'None' : mode === 'all_rooms' ? 'All rooms' : 'Specific rooms'}
                </button>
              ))}
            </div>
            {draftObserveMode === 'rooms' && (
              <input
                type="text"
                value={draftRooms}
                onChange={(e) => setDraftRooms(e.target.value)}
                placeholder="room_1, room_3"
                className="mt-1 border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-foreground"
              />
            )}
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={saveEdit} className={BUTTON}>
              Save changes
            </button>
          </div>
        </div>
      )}

      {failed && <p className="mt-2 text-sm break-words text-destructive">{failed}</p>}

      {memory?.note && (
        <div className="mt-4 border border-border bg-muted/20 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">Working memory (passed to next run)</span>
            <button
              type="button"
              onClick={() => act({ type: 'task.clearNote', id: task.id })}
              className="border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Clear memory
            </button>
          </div>
          <p className="mt-1 text-xs break-words whitespace-pre-wrap text-foreground">{memory.note}</p>
        </div>
      )}

      {(failure || answer) && (
        <div className="mt-4 flex flex-col gap-2 border-t border-border pt-3">
          <span className="text-xs font-medium text-muted-foreground">Latest output</span>
          {failure && <p className="text-sm break-words whitespace-pre-wrap text-destructive">{failure}</p>}
          {answer && <p className="text-sm break-words whitespace-pre-wrap">{answer}</p>}
        </div>
      )}

      {/* Full SQLite run history */}
      <div className="mt-4 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">Run history</span>
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
            <input type="checkbox" checked={includeUnchanged} onChange={(e) => setIncludeUnchanged(e.target.checked)} />
            Show unchanged ticks
          </label>
        </div>
        {runs && runs.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-2">
            {runs.map((run) => (
              <li key={run.id} className="border border-border/70 p-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={run.ok ? 'text-muted-foreground' : 'text-destructive'}>
                    {when(run.at)} · {run.status}
                    {run.ms > 0 ? ` · ${run.ms} ms` : ''}
                  </span>
                  {(run.inputTokens > 0 || run.outputTokens > 0) && (
                    <span className="tabular-nums text-muted-foreground">
                      {run.inputTokens.toLocaleString()} in / {run.outputTokens.toLocaleString()} out
                    </span>
                  )}
                </div>
                {run.observedRooms.length > 0 && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    Observed: {run.observedRooms.map((r) => (/^f\d+$/.test(r) ? loopName(r) : r)).join(', ')}
                  </p>
                )}
                {run.result && run.status !== 'unchanged' && (
                  <p
                    className={`mt-1 break-words whitespace-pre-wrap ${run.ok ? 'text-foreground' : 'text-destructive'}`}
                  >
                    {run.result}
                  </p>
                )}
                {run.citations && run.citations.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {run.citations.map((cite) => (
                      <button
                        key={cite.id}
                        type="button"
                        onClick={() => cite.url && void window.app.openExternal(cite.url)}
                        className="border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        {cite.title || cite.id}
                      </button>
                    ))}
                  </div>
                )}
                {run.steps && run.steps.length > 0 && (
                  <details className="mt-1 text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer select-none">
                      {run.steps.length} {run.steps.length === 1 ? 'step' : 'steps'}
                    </summary>
                    <ul className="mt-1 flex flex-col gap-0.5 pl-2">
                      {run.steps.map((step, i) => (
                        <li key={i} className="break-words">
                          {step}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
        ) : task.history.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-1 text-xs">
            {task.history.map((run) => (
              <li key={run.at} className="break-words">
                <span className={run.ok ? 'text-muted-foreground' : 'text-destructive'}>
                  {when(run.at)} {run.ok ? 'ok' : 'failed'}
                </span>
                {run.result && <span className="text-muted-foreground"> · {run.result.split('\n')[0]}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">No recorded runs yet.</p>
        )}
      </div>
    </section>
  )
}
