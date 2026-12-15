import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { CENTRAL_CHAT } from '../../../shared/agent/history'
import type { RoutingEffort } from '../../../shared/agent/model'
import { rejoin, type Exchange } from '../../../shared/agent/transcript'
import {
  classifyVoiceError,
  microphonePermissionMessage,
  voiceUnavailableIssue,
  type VoiceIssue,
  type VoiceSource,
} from '../../../shared/llm/voice'
import { noteConnectivityFailure, noteConnectivityRecovered } from '../../lib/connectivity'
import { errorMessage } from '../../lib/errors'
import {
  answered,
  awayOn,
  beginAsk,
  centralHeard,
  centralSeeded,
  centralSettled,
  dismissed,
  over,
  sent,
  shownOn,
  without,
  workingOn,
  type LiveExchange,
} from './live'
import type { Phase } from './phase'
import { Recorder, VoiceCaptureError } from './recorder'

/**
 * How much of the chat is read at a time: its newest exchanges when it comes up, and as many again
 * ahead of them each time the reader nears the top of what is there.
 */
export const PAGE = 100

/** The microphone's part of a request: nothing typed or said can be sent while it has the floor. */
type Voice = Exclude<Phase, 'thinking'>

export function firstLineOf(text: string | null | undefined): string {
  if (typeof text !== 'string' || !text) return ''
  for (const raw of text.split(/\r?\n/)) {
    const clean = raw.replace(/^[#>*\-\s]+/, '').trim()
    if (clean) return clean
  }
  return text.trim()
}

interface CentralStore {
  draft: string
  responsePreview: string | null
  voice: Voice
  voiceIssue: VoiceIssue | null
  live: LiveExchange[]
  earlier: Exchange[]
  sequence: number
  orbOpen: boolean
  effortOverride: RoutingEffort | null
}

let store: CentralStore = {
  draft: '',
  responsePreview: null,
  voice: 'idle',
  voiceIssue: null,
  live: [],
  earlier: [],
  sequence: 0,
  orbOpen: false,
  effortOverride: null,
}

export interface VoiceContext {
  hasVoice?: boolean
  hasQuestion?: boolean
  hasSecretRequest?: boolean
}

const EFFORT_CYCLE: readonly (RoutingEffort | null)[] = [null, 'low', 'medium', 'high']

export function cycleEffortOverride(current: RoutingEffort | null): RoutingEffort | null {
  const idx = EFFORT_CYCLE.indexOf(current)
  return EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length] ?? null
}

export function setCentralEffortOverride(effortOverride: RoutingEffort | null): void {
  if (store.effortOverride === effortOverride) return
  emitStore({ effortOverride })
}

export function cycleCentralEffort(): void {
  setCentralEffortOverride(cycleEffortOverride(store.effortOverride))
}

const listeners = new Set<() => void>()
const recorder = new Recorder()
let voiceAttempt = 0
let voiceSource: VoiceSource = 'command'
let orbDraftText: string | null = null
let listeningEvents = false

function currentPlatform(): string | undefined {
  return typeof window !== 'undefined' ? window.app?.platform : undefined
}

function emitStore(patch: Partial<CentralStore>): void {
  store = { ...store, ...patch }
  for (const listener of listeners) listener()
}

function subscribeCentral(listener: () => void): () => void {
  if (!listeningEvents && typeof window !== 'undefined' && window.app?.agent) {
    listeningEvents = true
    const endedRuns = new Set<string>()
    window.app.agent.onEvent((event) => {
      if (event.kind === 'done' || event.kind === 'failed' || event.kind === 'stopped') endedRuns.add(event.runId)
      const matched = store.live.find((one) => one.runId === event.runId)
      const isCentralRun = matched !== undefined && !matched.handed
      const nextLive = centralHeard(store.live, event)
      const clearBusyVoice = store.voiceIssue?.kind === 'central-busy' && !workingOn(nextLive, CENTRAL_CHAT)
      if (isCentralRun && event.kind === 'done' && event.text.trim()) {
        const clearOrbDraft = orbDraftText !== null && store.draft === orbDraftText
        if (clearOrbDraft) orbDraftText = null
        emitStore({
          live: nextLive,
          ...(clearOrbDraft ? { draft: '' } : {}),
          ...(clearBusyVoice ? { voiceIssue: null } : {}),
          responsePreview: firstLineOf(event.text),
        })
      } else if (isCentralRun && event.kind === 'failed' && event.message.trim()) {
        const clearOrbDraft = orbDraftText !== null && store.draft === orbDraftText
        if (clearOrbDraft) orbDraftText = null
        emitStore({
          live: nextLive,
          ...(clearOrbDraft ? { draft: '' } : {}),
          ...(clearBusyVoice ? { voiceIssue: null } : {}),
          responsePreview: firstLineOf(event.message),
        })
      } else if (matched !== undefined && event.kind === 'stopped') {
        const clearOrbDraft = orbDraftText !== null && store.draft === orbDraftText
        if (clearOrbDraft) orbDraftText = null
        emitStore({
          live: nextLive,
          ...(clearOrbDraft ? { draft: '' } : {}),
          ...(clearBusyVoice ? { voiceIssue: null } : {}),
        })
        void reread(false)
      } else if (nextLive !== store.live || clearBusyVoice) {
        emitStore({
          live: nextLive,
          ...(clearBusyVoice ? { voiceIssue: null } : {}),
        })
      }
    })
    void window.app.agent
      .running()
      .then((runs) => {
        const seeded = centralSeeded(store.live, runs, endedRuns)
        endedRuns.clear()
        if (seeded !== store.live) emitStore({ live: seeded })
      })
      .catch(() => {
        endedRuns.clear()
      })
  }
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getCentral(): CentralStore {
  return store
}

function changeLive(to: (list: LiveExchange[]) => LiveExchange[]): void {
  emitStore({ live: to(store.live) })
}

export function setCentralDraft(draft: string): void {
  orbDraftText = null
  if (store.draft === draft && store.responsePreview === null && store.voiceIssue === null) return
  emitStore({ draft, responsePreview: null, voiceIssue: null })
}

export function clearResponsePreview(): void {
  if (store.responsePreview === null && orbDraftText === null && store.voiceIssue === null) return
  const clearOrb = orbDraftText !== null && store.draft === orbDraftText
  orbDraftText = null
  emitStore({
    responsePreview: null,
    voiceIssue: null,
    ...(clearOrb ? { draft: '' } : {}),
  })
}

export function clearVoiceIssue(): void {
  if (store.voiceIssue === null) return
  emitStore({ voiceIssue: null })
}

export function setOrbOpen(orbOpen: boolean): void {
  if (store.orbOpen === orbOpen) return
  if (!orbOpen && voiceSource === 'orb') cancelVoice()
  emitStore({
    orbOpen,
    ...(!orbOpen && store.voiceIssue?.source === 'orb' ? { voiceIssue: null } : {}),
  })
}

export function toggleOrbOpen(): void {
  setOrbOpen(!store.orbOpen)
}

export function useOrbOpen(): boolean {
  return useSyncExternalStore(subscribeCentral, () => getCentral().orbOpen)
}

async function reread(
  fresh: boolean,
  done: ReadonlySet<string> = over(store.live),
  previewLatest = false,
): Promise<void> {
  const past = await window.app.agent.history(PAGE).catch(() => null)
  if (!past) {
    emitStore({ live: without(store.live, done) })
    return
  }
  const earlier = fresh ? past : rejoin(store.earlier, past)
  const latest = past[past.length - 1]
  const latestText = latest?.answer || latest?.error || ''
  emitStore({
    earlier,
    live: without(store.live, done),
    ...(previewLatest && latestText && store.draft === '' ? { responsePreview: firstLineOf(latestText) } : {}),
  })
}

let syncedSaid: string | null = null

/** Re-reads Central's history once when an unasked message (such as a task reply or budget warning) lands in it. */
export function syncCentralSaid(said: string): void {
  if (said === syncedSaid) return
  syncedSaid = said
  void reread(false, over(store.live), true)
}

/**
 * Sends one request to Central. Replicated across the top command line and Docked Central room.
 * When `options.fromOrb` is true, keeps the transcribed user text visible in the command line while
 * Central processes the request, then transitions to the first line of the response preview.
 */
export async function askCentral(text: string, options?: { fromOrb?: boolean }): Promise<void> {
  if (workingOn(store.live, CENTRAL_CHAT)) return
  emitStore({ voiceIssue: null, responsePreview: null })
  if (/^\/clear\s*$/i.test(text.trim())) {
    clearCentralStore()
    return
  }
  if (options?.fromOrb) {
    orbDraftText = text
    emitStore({ draft: text, responsePreview: null })
  } else {
    orbDraftText = null
  }
  const name = crypto.randomUUID()
  const begun = beginAsk(store.live, name, CENTRAL_CHAT, text)
  emitStore({
    sequence: store.sequence + 1,
    live: begun.list,
  })
  void reread(true, begun.done)
  try {
    const reply = await window.app.agent.run(text, name, undefined, store.effortOverride ?? undefined)
    console.log('[agent]', reply)
    const clearOrbDraft = orbDraftText !== null && store.draft === orbDraftText
    if (clearOrbDraft) orbDraftText = null
    const nextLive = centralSettled(store.live, name, reply, null)
    const clearBusyVoice = store.voiceIssue?.kind === 'central-busy' && !workingOn(nextLive, CENTRAL_CHAT)
    emitStore({
      live: nextLive,
      ...(clearOrbDraft ? { draft: '' } : {}),
      ...(clearBusyVoice ? { voiceIssue: null } : {}),
      ...(reply.trim() ? { responsePreview: firstLineOf(reply) } : {}),
    })
    if (!reply && nextLive !== store.live) void reread(false)
  } catch (err) {
    const msg = errorMessage(err)
    noteConnectivityFailure(msg)
    const clearOrbDraft = orbDraftText !== null && store.draft === orbDraftText
    if (clearOrbDraft) orbDraftText = null
    const nextLive = centralSettled(store.live, name, '', msg)
    const clearBusyVoice = store.voiceIssue?.kind === 'central-busy' && !workingOn(nextLive, CENTRAL_CHAT)
    emitStore({
      live: nextLive,
      ...(clearOrbDraft ? { draft: '' } : {}),
      ...(clearBusyVoice ? { voiceIssue: null } : {}),
      responsePreview: firstLineOf(msg),
    })
  }
}

export function clearCentralStore(): void {
  if (workingOn(store.live, CENTRAL_CHAT)) return
  orbDraftText = null
  emitStore({ earlier: [], live: [], voiceIssue: null, responsePreview: null })
  void window.app.agent.clear().catch(() => undefined)
}

/**
 * Surfaces an error (such as an attachment error) as a regular LLM response in Central's
 * conversation flow and sets the 1-line response preview.
 */
export function reportCentralResponse(question: string, answer: string): void {
  const name = crypto.randomUUID()
  const next = answered(sent(store.live, name, CENTRAL_CHAT, question), name, answer)
  emitStore({
    voiceIssue: null,
    responsePreview: firstLineOf(answer),
    sequence: store.sequence + 1,
    live: next,
  })
  void window.app?.agent?.logExchange?.(question, answer).catch(() => undefined)
}

async function attemptVoice(source: VoiceSource, attempt: number, action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch (err) {
    if (attempt !== voiceAttempt) return
    const issue = classifyVoiceError(err, currentPlatform(), source)
    noteConnectivityFailure(issue.detail)
    emitStore({ voiceIssue: issue, voice: 'idle' })
  }
}

async function finishVoice(source: VoiceSource, attempt: number): Promise<void> {
  const recording = await recorder.stop()
  if (attempt !== voiceAttempt) return
  emitStore({ voice: 'transcribing' })
  const text = await window.app.voice.transcribe(recording.audio, recording.mimeType)
  if (attempt !== voiceAttempt) return
  noteConnectivityRecovered()
  if (!text) throw new VoiceCaptureError('empty', 'Did not catch that. Try again.')
  console.log('[voice] heard:', text)
  // Always populate the command line with the user's transcribed words.
  emitStore({ voice: 'idle', voiceIssue: null, draft: text, responsePreview: null })
  if (source === 'orb' && !workingOn(store.live, CENTRAL_CHAT)) {
    // Orb auto-submits while keeping the transcribed text visible in the command line until answered.
    void askCentral(text, { fromOrb: true })
  }
}

/**
 * Press once to start listening (`recording`); press again to stop and transcribe (`transcribing`).
 * - Rapid repeat clicks while opening the microphone are coalesced instead of silently cancelling
 *   before microphone availability can be reported.
 * - When unavailable (no voice provider, prompt open, or Central busy), surfaces a dismissible
 *   `voiceIssue` instead of silently ignoring the click.
 * - When triggered from `'orb'`, populates the command line with the transcription and auto-submits.
 * - When triggered from `'command'`, populates the command line with the transcription and waits for `Enter`.
 */
export function toggleVoice(source: VoiceSource = 'command', context?: VoiceContext): void {
  if (store.voice === 'recording') {
    const activeSource = voiceSource
    const attempt = ++voiceAttempt
    if (recorder.active) void attemptVoice(activeSource, attempt, () => finishVoice(activeSource, attempt))
    else emitStore({ voice: 'idle' })
    return
  }
  if (store.voice === 'opening' || store.voice === 'transcribing') return
  if (context?.hasQuestion) {
    emitStore({ voiceIssue: voiceUnavailableIssue('question-open', source) })
    return
  }
  if (context?.hasSecretRequest) {
    emitStore({ voiceIssue: voiceUnavailableIssue('secret-open', source) })
    return
  }
  if (workingOn(store.live, CENTRAL_CHAT)) {
    emitStore({ voiceIssue: voiceUnavailableIssue('central-running', source) })
    return
  }
  if (context?.hasVoice === false) {
    emitStore({ voiceIssue: voiceUnavailableIssue('no-provider', source) })
    return
  }
  const attempt = ++voiceAttempt
  voiceSource = source
  emitStore({ voice: 'opening', voiceIssue: null, responsePreview: null })
  void attemptVoice(source, attempt, async () => {
    const platform = currentPlatform()
    if (!(await window.app.voice.requestMicrophone())) {
      throw new VoiceCaptureError('permission-denied', microphonePermissionMessage(platform))
    }
    if (attempt !== voiceAttempt) return
    await recorder.start(platform)
    if (attempt !== voiceAttempt) {
      if (recorder.active) void recorder.stop().catch(() => undefined)
      return
    }
    emitStore({ voice: 'recording', voiceIssue: null })
  })
}

export function pressVoice(context?: VoiceContext): void {
  toggleVoice('orb', context)
}

export function releaseVoice(): void {
  // No-op: voice uses press-once to listen, press-again to process.
}

/** Normalized 0..1 live microphone energy while recording, or 0 when idle. */
export function voiceLevel(): number {
  return recorder.level()
}

/** Silently aborts an in-progress voice attempt (e.g. closing the Orb while opening or listening). */
export function cancelVoice(): void {
  if (store.voice === 'idle' && !recorder.active) return
  voiceAttempt++
  if (recorder.active) {
    void recorder.stop().catch(() => undefined)
  }
  emitStore({ voice: 'idle' })
}

/**
 * Shared Central request hook used by both the Top Command Line (`Composer`), the Docked Central
 * room (`Chat`), and the draggable `FloatingOrb`, so typing, voice, and live responses stay
 * synchronized in all active regimes.
 */
export function useRequest() {
  const snap = useSyncExternalStore(subscribeCentral, getCentral)
  const { draft, responsePreview, voice, voiceIssue, live, earlier, sequence, effortOverride } = snap
  const shown = useMemo(() => shownOn(live, CENTRAL_CHAT), [live])
  const away = useMemo(() => awayOn(live, CENTRAL_CHAT), [live])
  const working = workingOn(live, CENTRAL_CHAT)
  const busy = voice !== 'idle' || working
  const phase: Phase = voice !== 'idle' ? voice : working ? 'thinking' : 'idle'

  const dismiss = useCallback((): void => {
    changeLive((list) => dismissed(list, CENTRAL_CHAT))
  }, [])

  const clear = useCallback((): void => {
    clearCentralStore()
  }, [])

  const setEarlier = useCallback((updater: Exchange[] | ((was: Exchange[]) => Exchange[])): void => {
    const next = typeof updater === 'function' ? updater(store.earlier) : updater
    if (next !== store.earlier) emitStore({ earlier: next })
  }, [])

  const stop = useCallback((ask?: string): void => {
    const mine = store.live.filter((one) => one.working && one.workspaceId === CENTRAL_CHAT)
    const target = ask === undefined ? mine[mine.length - 1] : store.live.find((one) => one.ask === ask)
    if (target) void window.app.agent.stop(target.runId ?? undefined, target.ask)
  }, [])

  useEffect(() => {
    if (earlier.length > 0 || shown.length > 0) return
    window.app.agent
      .history(PAGE)
      .then((got) => {
        if (got.length > 0 && store.earlier.length === 0) emitStore({ earlier: got })
      })
      .catch(() => undefined)
  }, [])

  return {
    draft,
    setDraft: setCentralDraft,
    responsePreview,
    clearResponsePreview,
    phase,
    voiceIssue,
    clearVoiceIssue,
    error: voiceIssue?.detail ?? null,
    busy,
    working,
    shown,
    away,
    earlier,
    sequence,
    effortOverride,
    setEffortOverride: setCentralEffortOverride,
    cycleEffort: cycleCentralEffort,
    ask: askCentral,
    reportResponse: reportCentralResponse,
    toggleVoice,
    press: pressVoice,
    release: releaseVoice,
    cancelVoice,
    stop,
    dismiss,
    clear,
    setEarlier,
  }
}

export type ComposerRequest = ReturnType<typeof useRequest>
