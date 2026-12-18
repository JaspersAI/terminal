import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { membersWithoutPerson, roomSharing, type DraggedPerson } from '../../../shared/collab/collab'
import { chatElement, EMPTY_GRID } from '../../../shared/grid/grid'
import { MAIN_WINDOW } from '../../../shared/grid/windows'
import { roomCounts } from '../../../shared/loops/closed'
import {
  INACTIVE_TAB_IDLE_MS,
  MAX_MOUNTED_TABS,
  pruneIdleMountedTabIds,
  updateMountedTabIds,
  updateRecentTabIds,
} from '../../../shared/tabs/tabs'
import { errorMessage } from '../../lib/errors'
import { currentWorkspace, dispatch, useAppState, windowWorkspaces } from '../../lib/state'
import {
  clearTeammateDrag,
  setTeammateRemoveCursor,
  TeammateRemoveCursor,
  triggerTeammateRemovedBurst,
  useTeammateDrag,
} from '../collab/RoomPeople'
import { Composer } from '../composer/Composer'
import { dockChat, useDockedChat } from '../composer/dock'
import { FloatingOrb } from '../composer/Orb'
import { toggleOrbOpen, useOrbOpen } from '../composer/request'
import { GridLayer } from '../grid/GridLayer'
import { ConnectivityBanner } from './ConnectivityBanner'
import { EyeDot } from './EyeDot'
import { ProfileBanner } from './ProfileBanner'
import { TabBar } from './TabBar'
import { UpdateBanner } from './UpdateBanner'
import { UpdateButton } from './UpdateButton'
import { VoiceBanner } from './VoiceBanner'
import { taskBadgeSummary } from '../settings/summary'

interface Props {
  onOpenRooms?: () => void
  onOpenTasks?: () => void
}

/**
 * The terminal workspace layout:
 * - Top header bar: Central's command line (expandable up to 5 lines), followed on the right by
 *   the "Dock" and "Orb" regime toggle buttons, "Rooms" directory button, Update button, and Eye dot.
 * - Middle canvas: the active tab's grid layer, plus the draggable FloatingOrb layer when Orb mode is on.
 * - Bottom bar: the Excel-style TabBar with smooth rounded bottom corners.
 */
export function Workspace({ onOpenRooms, onOpenTasks }: Props): ReactElement {
  const app = useAppState()
  const current = currentWorkspace(app)
  const tabs = windowWorkspaces(app)
  const recentRef = useRef<string[]>([])
  const recentIds = updateRecentTabIds(recentRef.current, tabs, current.id)
  recentRef.current = recentIds
  const mountedRef = useRef<string[]>([])
  const [, setPruneTick] = useState(0)
  const mountedIds = updateMountedTabIds(mountedRef.current, tabs, current.id, MAX_MOUNTED_TABS, recentIds)
  mountedRef.current = mountedIds
  useEffect(() => {
    if (mountedRef.current.length <= 1) return
    const timer = window.setTimeout(() => {
      const pruned = pruneIdleMountedTabIds(mountedRef.current, current.id)
      if (pruned !== mountedRef.current) {
        mountedRef.current = pruned
        setPruneTick((n) => n + 1)
      }
    }, INACTIVE_TAB_IDLE_MS)
    return () => window.clearTimeout(timer)
  }, [current.id, mountedIds.length])
  const docked = useDockedChat(current.id, MAIN_WINDOW)
  const orbOpen = useOrbOpen()
  const dragged = useTeammateDrag()
  const counts = useMemo(
    () => roomCounts(app.workspaces, app.loops, app.closedLoops),
    [app.workspaces, app.loops, app.closedLoops],
  )
  const taskCounts = useMemo(() => taskBadgeSummary(app.tasks, app.taskUnread), [app.tasks, app.taskUnread])
  const tasksTitle = useMemo(() => {
    if (taskCounts.total === 0) return 'Open Tasks'
    const parts = [`${taskCounts.total} ${taskCounts.total === 1 ? 'task' : 'tasks'}`]
    if (taskCounts.running > 0) parts.push(`${taskCounts.running} running`)
    if (taskCounts.unread > 0) parts.push(`${taskCounts.unread} unread`)
    if (taskCounts.failed > 0) parts.push(`${taskCounts.failed} failed`)
    return parts.join(' · ')
  }, [taskCounts])
  const totalRooms = counts.total
  const roomsTitle = useMemo(() => {
    if (totalRooms === 0) return 'Open Rooms'
    const parts = [
      counts.sharedWithYou > 0
        ? `${counts.own} ${counts.own === 1 ? 'room' : 'rooms'} of your own · ${counts.sharedWithYou} shared with you`
        : `${counts.own} ${counts.own === 1 ? 'room' : 'rooms'} in memory`,
    ]
    if (counts.highestNumber > totalRooms) {
      parts.push(`latest Room ${counts.highestNumber}`)
    }
    return parts.join(' · ')
  }, [counts, totalRooms])

  function removeDraggedFromRoom(person: DraggedPerson): void {
    const origin = person.from
    if (!origin) return
    const targetLoop = app.loops[origin.workspaceId]?.find((one) => one.id === origin.room)
    const targetWorkspace = app.workspaces.find((one) => one.id === origin.workspaceId)
    const sharing = targetLoop ? roomSharing(app.collab, targetWorkspace, targetLoop) : null
    const nextMembers = membersWithoutPerson(sharing?.share, person)
    if (nextMembers === null) return
    dispatch({
      type: 'room.share',
      workspaceId: origin.workspaceId,
      room: origin.room,
      members: nextMembers,
    }).catch((err: unknown) => console.error('[collab]', errorMessage(err)))
  }

  function toggleDock(): void {
    const grid = app.grids[current.id]?.[MAIN_WINDOW] ?? EMPTY_GRID
    const existing = chatElement(grid)
    if (existing) {
      dispatch({ type: 'element.remove', workspaceId: current.id, elementId: existing.id }).catch((err: unknown) =>
        console.error('[dock]', errorMessage(err)),
      )
    } else {
      dockChat(current.id, MAIN_WINDOW).catch((err: unknown) => console.error('[dock]', errorMessage(err)))
    }
  }

  return (
    <main
      id="workspace"
      onDragOver={
        dragged?.from
          ? (event) => {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              setTeammateRemoveCursor({ x: event.clientX, y: event.clientY })
            }
          : undefined
      }
      onDragLeave={
        dragged?.from
          ? (event) => {
              const related = event.relatedTarget as Node | null
              if (!related || !event.currentTarget.contains(related)) {
                setTeammateRemoveCursor(null)
              }
            }
          : undefined
      }
      onDrop={
        dragged?.from
          ? (event) => {
              event.preventDefault()
              const currentDrag = dragged
              triggerTeammateRemovedBurst(event.clientX, event.clientY)
              clearTeammateDrag()
              removeDraggedFromRoom(currentDrag)
            }
          : undefined
      }
      className="flex h-screen flex-col"
    >
      <header className="flex min-h-8 shrink-0 items-start gap-2 border-b border-border bg-background px-4 py-1">
        <Composer />
        <div className="flex h-6 shrink-0 items-center gap-1.5 self-start">
          {!docked && app.welcome?.onboarding && (
            <button
              type="button"
              id="reopen-onboarding-button"
              onClick={() =>
                dockChat(current.id, MAIN_WINDOW).catch((err: unknown) => console.error('[dock]', errorMessage(err)))
              }
              className="flex h-6 items-center justify-center border border-central bg-central px-2.5 text-xs leading-none font-medium text-central-foreground transition-opacity hover:opacity-90"
            >
              Onboarding
            </button>
          )}
          <button
            type="button"
            id="central-dock-toggle"
            aria-pressed={docked}
            onClick={toggleDock}
            className={`flex h-6 items-center justify-center border px-2.5 text-xs leading-none transition-colors ${
              docked
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            Dock
          </button>
          <button
            type="button"
            id="central-orb-toggle"
            aria-pressed={orbOpen}
            onClick={toggleOrbOpen}
            className={`flex h-6 items-center justify-center border px-2.5 text-xs leading-none transition-colors ${
              orbOpen
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            Orb
          </button>
          {onOpenRooms && (
            <button
              type="button"
              id="open-rooms-button"
              aria-label="Open Rooms"
              title={roomsTitle}
              onClick={onOpenRooms}
              className="flex h-6 items-center justify-center gap-1.5 border border-border bg-background px-2.5 text-xs leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <span>Rooms</span>
              {totalRooms > 0 && <span className="tabular-nums text-foreground">{totalRooms}</span>}
            </button>
          )}
          {onOpenTasks && (
            <button
              type="button"
              id="open-tasks-button"
              aria-label="Open Tasks"
              title={tasksTitle}
              onClick={onOpenTasks}
              className="flex h-6 items-center justify-center gap-1.5 border border-border bg-background px-2.5 text-xs leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <span>Tasks</span>
              {taskCounts.running > 0 && (
                <span
                  aria-label={`${taskCounts.running} running`}
                  className="h-1.5 w-1.5 animate-pulse bg-foreground"
                />
              )}
              {taskCounts.failed > 0 ? (
                <span className="tabular-nums text-destructive">{taskCounts.failed}</span>
              ) : taskCounts.unread > 0 ? (
                <span className="tabular-nums font-medium text-foreground">{taskCounts.unread}</span>
              ) : taskCounts.total > 0 ? (
                <span className="tabular-nums text-foreground">{taskCounts.total}</span>
              ) : null}
            </button>
          )}
          <UpdateButton />
          <EyeDot />
        </div>
      </header>
      <ConnectivityBanner />
      <VoiceBanner />
      <ProfileBanner />
      <UpdateBanner />
      <div className="relative min-h-0 flex-1">
        {/* Keep visited tabs mounted in stable order so switching tabs preserves live view state. */}
        {mountedIds.map((id) => (
          <GridLayer key={id} workspaceId={id} windowNumber={MAIN_WINDOW} active={id === current.id} />
        ))}
        {orbOpen && <FloatingOrb />}
      </div>
      <TabBar workspaces={tabs} currentId={current.id} />
      <TeammateRemoveCursor />
    </main>
  )
}
