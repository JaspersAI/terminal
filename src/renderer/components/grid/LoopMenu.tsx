import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react'
import { endedAs, type Exchange } from '../../../shared/agent/transcript'
import { roomSharing } from '../../../shared/collab/collab'
import { editedInstructionsPrompt, loopTitle, type Loop } from '../../../shared/loops/loops'
import { menuOf } from '../../../shared/loops/menu'
import { formatAsOf } from '../../../shared/tasks/tasks'
import { dispatch, useAppState } from '../../lib/state'
import { SharePanel } from '../collab/SharePanel'
import { PluginMark } from '../settings/PluginMark'
import { PAGE } from '../composer/request'
import { sendToRoom } from './LoopBox'
import { send } from './send'
import { useLoopStatus } from './status'

interface Props {
  workspaceId: string
  elementId: string
  loop: Loop
  /** The button that opens it: a press there is the button's to answer, not a press outside. */
  opener: RefObject<HTMLButtonElement | null>
  /** True on a minimized tile, which is as tall as its bar: the menu hangs below it, as tall as it needs. */
  hangs: boolean
  onClose: () => void
  onRename?: () => void
}

/**
 * A tile's menu, under its bar. First what may be done, so it is reached however long the rest is:
 * what the loop is doing stopped, the room renamed or shared, the loop closed (which keeps it for
 * Rooms to reopen), and the loop deleted for good, which asks once here rather than in a dialog.
 * Then the room's standing instructions (editable here), who it is shared with, what plugins its
 * agent was told of with each connection's status, and the work's timeline, newest first, each
 * request with the steps its run took and how it ended. It is drawn inside its
 * tile, like the tile's box, so it works in every window. It closes on Escape, on a press outside it,
 * when the window loses the keyboard, and with its tile.
 */
export function LoopMenu({
  workspaceId,
  elementId,
  loop,
  opener,
  hangs,
  onClose,
  onRename,
}: Props): ReactElement | null {
  // The slices the rule reads, each as the tree holds it, so the menu is rebuilt only when one changes.
  const loops = useAppState((s) => s.loops[workspaceId])
  const plugins = useAppState((s) => s.plugins)
  const connections = useAppState((s) => s.connections)
  const collab = useAppState((s) => s.collab)
  const workspace = useAppState((s) => s.workspaces.find((one) => one.id === workspaceId))
  const sharing = useMemo(() => roomSharing(collab, workspace, loop), [collab, workspace, loop])
  /** Shared with its whole tab and not on its own: who is in it is the tab's to say. */
  const withTab = sharing !== null && !loop.shareId
  const shareSection = useRef<HTMLElement>(null)
  /** A teammate's room: named, instructed, closed, and deleted on its owner's terminal. Here it is left. */
  const replica = sharing?.role === 'member'
  const menu = useMemo(
    () => menuOf({ loops: { [workspaceId]: loops ?? [] }, plugins, connections }, workspaceId, loop.id),
    [workspaceId, loop.id, loops, plugins, connections],
  )
  const [timeline, setTimeline] = useState<Exchange[]>([])
  /** The oldest exchange read, while there may be more before it. */
  const [earlier, setEarlier] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [editingInstructions, setEditingInstructions] = useState(false)
  const [briefDraft, setBriefDraft] = useState(loop.brief)
  const [systemDraft, setSystemDraft] = useState(loop.systemPrompt ?? '')
  const root = useRef<HTMLDivElement>(null)
  const briefInput = useRef<HTMLTextAreaElement>(null)
  const reading = useRef(0)
  const status = useLoopStatus(workspaceId, loop.id)

  useEffect(() => {
    if (!editingInstructions) {
      setBriefDraft(loop.brief)
      setSystemDraft(loop.systemPrompt ?? '')
    }
  }, [loop.brief, loop.systemPrompt, editingInstructions])

  function saveInstructions(andRun: boolean): void {
    send({
      type: 'room.update',
      workspaceId,
      room: loop.id,
      brief: briefDraft,
      systemPrompt: systemDraft,
    })
    setEditingInstructions(false)
    if (andRun) {
      const prompt = editedInstructionsPrompt(briefDraft, systemDraft)
      if (prompt) {
        sendToRoom({ workspaceId, on: elementId }, loop.id, prompt)
        onClose()
      }
    }
  }

  /** Reads a page of the work's log, as its box reads it (every key the app holds masked), newest first. */
  const read = useCallback(
    (before?: number) => {
      const request = ++reading.current
      window.app.agent.history(PAGE, before, loop.id).then(
        (page) => {
          if (request !== reading.current) return
          const newestFirst = [...page].reverse()
          setTimeline((had) => (before === undefined ? newestFirst : [...had, ...newestFirst]))
          setEarlier(page.length === PAGE ? (page[0]?.id ?? null) : null)
        },
        // The work went while this was open: there is nothing to read, and the menu goes with its tile.
        () => {
          if (request === reading.current) setEarlier(null)
        },
      )
    },
    [workspaceId, loop.id],
  )

  useEffect(() => {
    read()
    return () => {
      reading.current++
    }
  }, [read])

  // The menu holds the keyboard while it is open, so Escape reaches it: on opening, and again when
  // the button or field that held focus goes (Delete becoming its question, Keep taking that back,
  // or instruction editing ending).
  useEffect(() => {
    if (!editingInstructions) root.current?.focus()
  }, [confirming, editingInstructions])

  useEffect(() => {
    if (editingInstructions) briefInput.current?.focus()
  }, [editingInstructions])

  /** Stops what the work is doing: every run of its in flight, and no other. */
  const stop = useCallback(() => {
    void window.app.agent.running().then((runs) => {
      for (const run of runs) {
        if (run.loop === loop.id && run.workspaceId === workspaceId) void window.app.agent.stop(run.runId)
      }
    })
  }, [workspaceId, loop.id])

  useEffect(() => {
    const pressed = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (root.current?.contains(target) || opener.current?.contains(target)) return
      onClose()
    }
    // In the capture phase: a press on a tile's bar is stopped before it reaches the document.
    document.addEventListener('pointerdown', pressed, true)
    // A press inside a view's own frame never reaches this document; the window losing the keyboard does.
    window.addEventListener('blur', onClose)
    return () => {
      document.removeEventListener('pointerdown', pressed, true)
      window.removeEventListener('blur', onClose)
    }
  }, [onClose, opener])

  if (!menu) return null
  const item = 'px-2 py-1 text-left hover:bg-muted'

  return (
    <div
      ref={root}
      id={`loop-menu-${elementId}`}
      role="dialog"
      aria-label={`More for ${loopTitle(loop)}`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        if (editingInstructions) {
          setEditingInstructions(false)
          setBriefDraft(loop.brief)
          setSystemDraft(loop.systemPrompt ?? '')
          return
        }
        onClose()
      }}
      // Above the edges that resize and the bar's buttons, and inside the tile: it scrolls when the tile is short.
      className={`absolute top-6 right-0 z-30 flex w-72 max-w-full flex-col overflow-y-auto border border-border bg-background text-xs outline-none select-text ${
        hangs ? 'max-h-80' : 'max-h-[calc(100%-1.5rem)]'
      }`}
    >
      <div className="flex shrink-0 flex-col border-b border-border py-1">
        {status === 'working' && (
          <button type="button" data-stop onClick={stop} className={item}>
            Stop what it is doing
          </button>
        )}
        {onRename && !replica && (
          <button type="button" data-rename onClick={onRename} className={item}>
            Rename this room
          </button>
        )}
        <button
          type="button"
          data-menu-share-button
          onClick={() => {
            shareSection.current?.scrollIntoView({ block: 'nearest' })
            shareSection.current?.querySelector('input')?.focus()
          }}
          className={item}
        >
          {sharing?.role === 'member' ? 'Shared with you' : sharing ? 'Shared' : 'Share'}
        </button>
        {!replica && (
          <button
            type="button"
            data-close
            onClick={() => send({ type: 'room.close', workspaceId, room: loop.id })}
            className={item}
          >
            Close this room
          </button>
        )}
        {!replica && (
          <button
            type="button"
            data-archive
            onClick={() => send({ type: 'room.archive', workspaceId, room: loop.id })}
            className={item}
          >
            Archive this room
          </button>
        )}
        {replica ? null : confirming ? (
          <div data-confirm className="px-2 py-1">
            <p>
              Permanently delete it, with its conversation? Closing keeps it saved in Rooms.
              {sharing ? ' The teammates it is shared with lose it too.' : ''}
            </p>
            <div className="mt-1 flex gap-1">
              <button
                type="button"
                data-delete-now
                onClick={() => send({ type: 'room.delete', workspaceId, room: loop.id })}
                className="border border-destructive px-2 py-0.5 text-destructive"
              >
                Delete permanently
              </button>
              <button
                type="button"
                data-keep
                onClick={() => setConfirming(false)}
                className="border border-border px-2 py-0.5"
              >
                Keep
              </button>
            </div>
          </div>
        ) : (
          <button type="button" data-delete onClick={() => setConfirming(true)} className={`${item} text-destructive`}>
            Delete this room
          </button>
        )}
      </div>
      <section data-menu-instructions className="border-b border-border p-2">
        <div className="mb-1 flex items-center justify-between gap-2">
          <h3 className="text-muted-foreground">Instructions</h3>
          {!editingInstructions && !replica && (
            <button
              type="button"
              data-menu-edit-instructions
              onClick={() => {
                setBriefDraft(loop.brief)
                setSystemDraft(loop.systemPrompt ?? '')
                setEditingInstructions(true)
              }}
              className="text-muted-foreground underline hover:text-foreground"
            >
              {menu.brief || menu.systemPrompt ? 'Edit' : 'Add'}
            </button>
          )}
        </div>
        {editingInstructions ? (
          <div className="flex flex-col gap-1.5">
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-muted-foreground">Room brief</span>
              <textarea
                ref={briefInput}
                data-menu-brief-input
                aria-label="Room instructions"
                rows={3}
                value={briefDraft}
                placeholder="Instructions for what this room's agent should do…"
                onChange={(event) => setBriefDraft(event.target.value)}
                className="w-full resize-y border border-border bg-background px-1.5 py-1 text-xs leading-snug outline-none focus:border-foreground"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[11px] text-muted-foreground">System prompt (optional)</span>
              <textarea
                data-menu-system-prompt-input
                aria-label="Room system prompt"
                rows={2}
                value={systemDraft}
                placeholder="Role, methodology, or constraints for this room's agent…"
                onChange={(event) => setSystemDraft(event.target.value)}
                className="w-full resize-y border border-border bg-background px-1.5 py-1 text-xs leading-snug outline-none focus:border-foreground"
              />
            </label>
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                data-menu-apply-instructions
                onClick={() => saveInstructions(true)}
                className="border border-primary bg-primary px-2 py-0.5 text-primary-foreground"
              >
                Save &amp; run
              </button>
              <button
                type="button"
                data-menu-save-instructions
                onClick={() => saveInstructions(false)}
                className="border border-border px-2 py-0.5 hover:bg-muted"
              >
                Save
              </button>
              <button
                type="button"
                data-menu-cancel-instructions
                onClick={() => {
                  setEditingInstructions(false)
                  setBriefDraft(loop.brief)
                  setSystemDraft(loop.systemPrompt ?? '')
                }}
                className="px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : menu.brief || menu.systemPrompt ? (
          <div className="space-y-1">
            {menu.brief && (
              <p data-menu-brief className="whitespace-pre-wrap break-words">
                {menu.brief}
              </p>
            )}
            {menu.systemPrompt && (
              <p data-menu-system-prompt className="whitespace-pre-wrap break-words text-muted-foreground">
                <span className="font-medium">System prompt:</span> {menu.systemPrompt}
              </p>
            )}
          </div>
        ) : (
          <p className="text-muted-foreground">{replica ? "Kept on the owner's terminal" : 'No instructions set'}</p>
        )}
      </section>
      <section ref={shareSection} data-menu-share className="border-b border-border p-2">
        <h3 className="mb-1 text-muted-foreground">Share</h3>
        {withTab ? (
          <p className="text-muted-foreground">Shared with its tab: right-click the tab to change who is in it.</p>
        ) : (
          <SharePanel
            what="room"
            sharing={sharing}
            share={(members) => dispatch({ type: 'room.share', workspaceId, room: loop.id, members })}
            stop={() => dispatch({ type: 'room.unshare', workspaceId, room: loop.id })}
          />
        )}
      </section>
      <section className="border-b border-border p-2">
        <h3 className="mb-1 text-muted-foreground">Told of</h3>
        {menu.plugins.length === 0 ? (
          <p>No plugins</p>
        ) : (
          <ul>
            {menu.plugins.map((plugin) => (
              <li key={plugin.id} data-plugin={plugin.id} className="mb-1 last:mb-0">
                <p className="flex items-center gap-1.5 truncate">
                  <PluginMark id={plugin.id} title={plugin.id} plugin={plugins[plugin.id]} size="2xs" />
                  <span className="truncate">
                    {plugin.id}
                    {plugin.installed ? '' : ' · not installed'}
                  </span>
                </p>
                {plugin.connections.map((one) => (
                  <p key={one.id} data-connection={one.id} className="truncate pl-2 text-muted-foreground">
                    {one.id} · {one.status}
                    {one.error ? ` · ${one.error}` : ''}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="p-2">
        <h3 className="mb-1 text-muted-foreground">Timeline</h3>
        {timeline.length === 0 ? (
          <p>Nothing has been said yet</p>
        ) : (
          <ol>
            {timeline.map((one, at) => (
              <Entry key={one.id ?? `at-${at}`} exchange={one} />
            ))}
          </ol>
        )}
        {earlier !== null && (
          <button
            type="button"
            data-earlier
            onClick={() => read(earlier)}
            className="mt-1 text-muted-foreground underline"
          >
            Earlier
          </button>
        )}
      </section>
    </div>
  )
}

/** One request in the timeline: what was asked, the steps its run took, and how it ended. */
function Entry({ exchange }: { exchange: Exchange }): ReactElement {
  const ended = endedAs(exchange)
  const how =
    ended === 'failed'
      ? `Failed: ${exchange.error ?? ''}`
      : ended === 'stopped'
        ? 'Stopped'
        : (exchange.answer.trim().split('\n')[0] ?? '')
  const asOf = exchange.at !== undefined ? formatAsOf(exchange.at) : ''
  return (
    <li data-exchange data-ended={ended} className="mb-2 last:mb-0">
      <p className="truncate">{exchange.question}</p>
      {exchange.steps && exchange.steps.length > 0 && (
        <p className="truncate text-muted-foreground">{exchange.steps.join(' · ')}</p>
      )}
      <p className={`truncate ${ended === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{how}</p>
      {asOf && <p className="truncate text-[11px] text-muted-foreground">{asOf}</p>}
    </li>
  )
}
