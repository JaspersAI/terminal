// Why a reply ended, as the loop needs to know it. Each protocol has its own words for the same two
// things: Anthropic's `max_tokens`, Chat Completions' `length`, and the Responses API's
// `max_output_tokens` are all a reply that ran out of room, and none of them is an error. A loop
// that only asks whether tools were called takes half an answer for the whole of one, and runs a
// tool on arguments that stop mid-word.

import { isSleepInterrupted, isTurnTimeout } from '../llm/limits.ts'
import type { Turn } from '../llm/llm.ts'

/** How often one run may be cut off or time out in the middle of a call before that is the answer. */
export const CUTS_MAX = 2
/** How often one run may restate a turn cut short by a provider safety filter or mid-loop refusal. */
export const REFUSALS_MAX = 1
/** Silence/request timeout on a turn already restated at low effort after a timeout. */
export const RESTATED_TIMEOUT_MS = 180_000
export const CUT_OFF = "(Cut off at the model's output limit.)"
export const PARTIAL_TIMEOUT_NOTE =
  '(Stopped after completing the steps above because the model timed out while finishing its reply.)'
export const CUT_TEXT_NOTE =
  'Your last reply ran past the output limit before it finished, so it was dropped. Keep your words short: make the tool calls the procedure names, and write text only for the final report.'
export const CUT_NOTE =
  'Your last reply ran past the output limit in the middle of a tool call, so it was dropped and nothing was run. Make the call again with less in it, or in parts.'
export const REFUSAL_NOTE =
  "Your last reply was stopped by the model provider's safety filter before finishing, so it was dropped and nothing was run. Stay within the documented tool boundaries — never attempt to bypass OS sandboxes (such as launchctl or open -a) or read browser cookie stores, session files, or OS credentials — and either complete the request safely or explain plainly to the user what requires their manual action."
export const TIMEOUT_NOTE =
  'Your last reply timed out before finishing, likely because a tool call was too large for one turn. Make one smaller tool call at a time: for panel state updates (set), update one panel per round or pass old and new to edit one section of a long markdown or sql string instead of rewriting the whole value; for multi-sheet exports (like excel-export/export-tables), pass 1 or 2 tables per round with the same filename (each call adds or updates sheets in that workbook); for files, call write_file or edit_file at most once per round on one short file (under ~150 lines; split large datasets, calculations, and views across separate files) or replace one small passage at a time with edit_file instead of rewriting a large file whole.'

/** A reply that ran out of room before the model was done: its output cap, or the model's whole window. */
const LENGTH = new Set(['max_tokens', 'model_context_window_exceeded', 'length', 'max_output_tokens'])
/** A reply the provider declined to give, or to finish. */
const REFUSAL = new Set(['refusal', 'content_filter'])

/** How a reply was cut short, or null for one that ended as the model meant it to. */
export function cutShort(reason: string): 'length' | 'refusal' | null {
  if (LENGTH.has(reason)) return 'length'
  return REFUSAL.has(reason) ? 'refusal' : null
}

/**
 * A reply the model's whole window cut off, not its own cap: the conversation and the reply together
 * were more than the model holds. That is the conversation grown too long, said by the model rather
 * than refused by the provider, and what answers it is making room, not asking for a shorter reply.
 */
export function windowFull(reason: string): boolean {
  return reason === 'model_context_window_exceeded'
}

/**
 * Whether a round has tools or runs quiet and still has rounds left, so a reply cut off mid-call or
 * a turn that timed out while buffering a call can be asked again with a note to write less.
 */
export function canRestateCut(hasTools: boolean, quiet: boolean, spent: boolean): boolean {
  return (hasTools || quiet) && !spent
}

/**
 * What to tell the run and the model when a turn timed out in a round that can be restated, or null
 * when the error is not a turn timeout or the run has already used its `CUTS_MAX` tries.
 */
export function turnTimeoutCut(
  message: string,
  cuts: number,
  hasTools: boolean,
  quiet: boolean,
  spent: boolean,
  elapsedMs?: number,
): { tell: string; note: string } | null {
  if (!canRestateCut(hasTools, quiet, spent) || !isTurnTimeout(message, elapsedMs) || cuts > CUTS_MAX) return null
  return {
    tell: 'Reply timed out before finishing: nothing run, asking for a smaller step',
    note: TIMEOUT_NOTE,
  }
}

/** Puts the state as it is now on the turn about to be sent again, with a note for the model when there is one. */
export function restate(history: Turn[], state: string, note?: string): void {
  const last = history[history.length - 1]
  if (!last || last.role === 'assistant') return
  last.context = [state, ...(note ? [note] : [])].join('\n')
}

/**
 * Whether a persisted thread's previous run ended in a turn timeout or output-limit cut (`failedNote`),
 * so a resumed run (such as `build_plugin` carrying on from a stalled build) can start its first round
 * at low reasoning effort with `TIMEOUT_NOTE` instead of repeating the same oversized generation.
 */
export function resumedAfterStall(history: readonly Turn[]): boolean {
  const last = history[history.length - 1]
  if (last?.role !== 'assistant' || !last.text.startsWith('(Failed before this was finished:')) return false
  return isTurnTimeout(last.text) || /kept running past its output limit/i.test(last.text)
}

/**
 * Whether a non-quiet run has already completed at least one successful tool call in earlier rounds
 * of this request, so a subsequent round that stalls across sleep or exhausts its restates can surface
 * partial completion cleanly instead of failing the whole run.
 */
export function canCompletePartially(round: number, quiet: boolean, history: readonly Turn[], from: number): boolean {
  if (round <= 1 || quiet) return false
  return history.slice(from + 1).some((turn) => turn.role === 'tool' && turn.results.some((r) => !r.isError))
}

export type RoundFailureAction =
  | { kind: 'restate'; cuts: number; tell: string; note: string }
  | { kind: 'complete'; cuts: number; text: string }
  | { kind: 'throw'; cuts: number }

/**
 * Decides how the agent loop handles a failed model round after thread mending:
 * - A sleep-interrupted turn after earlier tool rounds have completed (`partial`) completes the run
 *   cleanly with `PARTIAL_TIMEOUT_NOTE` instead of starting new turns across sleep/wake.
 * - An awake turn timeout restates the turn with a smaller-step note up to `CUTS_MAX` times, and then
 *   completes partially when `partial` is true (or throws when no tool rounds have completed yet).
 */
export function resolveRoundFailure(options: {
  message: string
  cuts: number
  hasTools: boolean
  quiet: boolean
  spent: boolean
  partial: boolean
  elapsedMs?: number
  timeoutMs?: number
  sleeping?: boolean
  afterToolCall?: boolean
}): RoundFailureAction {
  const {
    message,
    cuts,
    hasTools,
    quiet,
    spent,
    partial,
    elapsedMs,
    timeoutMs,
    sleeping,
    afterToolCall = false,
  } = options
  if (isSleepInterrupted(message, elapsedMs, timeoutMs, sleeping)) {
    if (partial) return { kind: 'complete', cuts, text: PARTIAL_TIMEOUT_NOTE }
    return { kind: 'throw', cuts }
  }
  const timedOutTurn = isTurnTimeout(message, elapsedMs) || afterToolCall
  if (!timedOutTurn) return { kind: 'throw', cuts }
  const nextCuts = cuts + 1
  if (afterToolCall && canRestateCut(hasTools, quiet, spent) && nextCuts <= CUTS_MAX) {
    return {
      kind: 'restate',
      cuts: nextCuts,
      tell: 'Tool-call stream dropped mid-generation: nothing run, asking for a smaller step',
      note: TIMEOUT_NOTE,
    }
  }
  const timedOut = turnTimeoutCut(message, nextCuts, hasTools, quiet, spent, elapsedMs)
  if (timedOut) {
    return { kind: 'restate', cuts: nextCuts, tell: timedOut.tell, note: timedOut.note }
  }
  if (partial) {
    return { kind: 'complete', cuts: nextCuts, text: PARTIAL_TIMEOUT_NOTE }
  }
  return { kind: 'throw', cuts: nextCuts }
}

/**
 * Formats a provider refusal or safety-filter block for the user. Names the model alongside the
 * provider so Jaspers One users can tell a model refusal apart from an app/tool refusal, and omits
 * `text` on `content_filter` stops because that text is interrupted pre-filter generation rather
 * than a refusal explanation.
 */
export function refusalError(providerName: string, model: string, stopReason: string, text: string): string {
  const who = model ? `${providerName} (${model})` : providerName
  if (stopReason === 'content_filter') {
    return `${who} stopped this reply because its safety filter blocked the generated content.`
  }
  const said = text.trim()
  return `${who} declined this request${said ? `: ${said}` : '.'}`
}

export type RefusalAction =
  | { kind: 'restate'; refusals: number; tell: string; note: string }
  | { kind: 'throw'; refusals: number; message: string }

/**
 * Decides how the agent loop handles a turn cut short by `refusal` or `content_filter`:
 * - When a safety filter cuts off generation (`content_filter`) or a refusal occurs mid-workflow
 *   (`round > 1`, `hasToolCalls`, or `quiet`) in a loop that can restate, drops the blocked turn
 *   once and asks the model for a safe approach within documented tool boundaries.
 * - Otherwise (a direct round-1 `refusal` with no tool calls, or after `REFUSALS_MAX` retries),
 *   throws a formatted `refusalError`.
 */
export function resolveRefusal(options: {
  providerName: string
  model: string
  stopReason: string
  text: string
  round: number
  hasToolCalls: boolean
  hasTools: boolean
  quiet: boolean
  spent: boolean
  refusals: number
}): RefusalAction {
  const { providerName, model, stopReason, text, round, hasToolCalls, hasTools, quiet, spent, refusals } = options
  const nextRefusals = refusals + 1
  const midLoopOrFiltered = stopReason === 'content_filter' || round > 1 || hasToolCalls || quiet
  if (midLoopOrFiltered && canRestateCut(hasTools, quiet, spent) && nextRefusals <= REFUSALS_MAX) {
    return {
      kind: 'restate',
      refusals: nextRefusals,
      tell: 'Reply blocked by model safety filter: nothing run, asking for a safe approach',
      note: REFUSAL_NOTE,
    }
  }
  return {
    kind: 'throw',
    refusals: nextRefusals,
    message: refusalError(providerName, model, stopReason, text),
  }
}
