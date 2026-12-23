import { READ_AGAIN, startOf } from '../../shared/agent/aside'
import { dayOf, overBudget, weightedTaskTokens } from '../../shared/agent/budget'
import type { Citation } from '../../shared/agent/citations'
import { portable } from '../../shared/agent/history'
import { shouldEscalateFastRun } from '../../shared/agent/model'
import {
  afterRound,
  handoffReply,
  keepRawCalls,
  MAX_ROUNDS,
  shouldDeferForAdded,
  trimToolCalls,
} from '../../shared/agent/rounds'
import {
  canCompletePartially,
  canRestateCut,
  CUT_NOTE,
  CUT_OFF,
  CUT_TEXT_NOTE,
  CUTS_MAX,
  cutShort,
  resolveRefusal,
  resolveRoundFailure,
  RESTATED_TIMEOUT_MS,
  windowFull,
} from '../../shared/agent/stop'
import type { Completion, Effort, ToolCall, ToolResult, Turn } from '../../shared/llm/llm'
import { recordUsage, spentToday } from '../data/store'
import { isLlmSleeping, ProviderError } from '../llm/http'
import { placementGrid } from './tools/grid'
import type { Tool, ToolContext } from './tools/types'
import { runCalls } from './utils/calls'
import { asRun } from './utils/record'
import { request } from './utils/request'
import { emit, stepsOf, Stopped, telling, type Live } from './utils/runs'
import { budget, type LlmConfig } from './utils/settings'
import { threadKey } from './threads'
import { citedBy, mend, offered, putAway, restate, sentOf, shorten, userLine } from './utils/thread'

// The agent loop. One run per request: call the model, run whatever tools it asks for, feed the results
// back, repeat until it answers in text, or until a round has handed the request over to work that
// answers for itself. What the user adds while it is at work joins after the round in flight. Every step is logged here in main; the final text is also
// returned to whoever asked. Who asks, on which thread, and in which lane is orchestrator.ts; the
// builder (build.ts) runs the same agent loop inside the user's run, with a prompt and tools of its own.
//
// A thread is kept whole and sent in part (`shared/agent/aside.ts`). The request at work goes as it
// is; what an earlier request found, and what this one found rounds ago once that is more than it
// keeps whole, goes as notes that say how to read it again (`read_again`). Every round sends the
// conversation again, and a provider charges a tenth for what it has already read, but only up to the
// first thing that changed; the newest models also tie their thinking to the conversation exactly as
// it stood. So a turn sent one way is sent that way on every round after, and what changes it is
// rare: a new request, a request passing its limit, a conversation its model cannot read (`shorten`
// in utils/thread.ts). What is true this round rides on the turn being sent, not in the system prompt.
//
// And a thread is kept as it grows (`keep`): a round's calls before they are run, their results once
// they are in. A run that goes no further, or an app that closes under one, then leaves the
// conversation as far as it got, for the next request to carry on from.

/** How often one run's thread may be mended before the refusal is the answer. Each time it is shorter, so this is a backstop. */
const MENDS_MAX = 8

/** A turn of the user's. */
export type UserTurn = Extract<Turn, { role: 'user' }>

/** What a run is told: its system prompt, and what is true this round, which rides on the turn being sent. */
export interface RunPrompt {
  /** The blocks of the system prompt, static first. Read each round; expected not to change within a run. */
  system: () => string[]
  /** The state as it is now, put on each tool turn. */
  round: () => string
}

export interface Request {
  /** In front of every log line: empty for the user, "task t3 " for a task. */
  label: string
  config: LlmConfig
  history: Turn[]
  context: ToolContext
  prompt: RunPrompt
  /** Rebuilt every round like the prompt: a connection coming up adds its sources to the list. */
  tools: () => Tool[]
  run: Live
  /**
   * Nothing of the reply reaches the answer box: neither its text as it streams nor its end. The
   * builder runs quiet inside the user's run, since its words are for the agent that called it, while
   * what it is doing, its thinking and its tool calls, still shows on the status line under the run
   * they belong to.
   */
  quiet: boolean
  /** The room a reply needs at least, where the provider's default is less: a builder's reply carries whole files. */
  maxTokens?: number
  /** Whether round 1 resumes from a stalled turn and should start at low reasoning effort without burning `cuts`. */
  lowEffortFirstRound?: boolean
  /** Optional per-round effort override (used by opt-in TSK-380 routine write trials when not already resting after a cut). */
  roundEffort?: (round: number) => Effort | undefined
  /** Optional pre-dispatch call guard (used by opt-in TSK-379 grouped writes to reorder plugin.tsx last or reject malformed args). */
  beforeCalls?: (calls: ToolCall[]) => { calls: ToolCall[] } | { reject: true; note: string } | null
  /** Optional hook notified when a round times out or cuts off mid-call so callers can fall back to safer single-step behavior. */
  onTimeoutOrCut?: (kind: 'timeout' | 'length') => void
  /** Optional post-call observer notified after tool calls settle. */
  afterCalls?: (info: { calls: ToolCall[]; results: ToolResult[]; joined: UserTurn[] }) => void
  /** The rounds of tool calls it gets, where the usual number is too few: a build is many short steps. */
  rounds?: number
  /** Characters of tool answers kept whole in front of the model at once (defaults to WHOLE_MAX). */
  wholeMax?: number
  /** Soft per-run token ceiling (input + output); once reached, transitions to one tool-free final answer round. */
  maxRunTokens?: number
  /** Receives final token usage, round count, limit status, citations, and recorded steps when the run ends. */
  onUsage?: (summary: {
    input: number
    output: number
    rounds: number
    hitLimit: boolean
    citations: Citation[]
    steps: string[]
  }) => void
  /**
   * Called when the run ends on the round past its last: it used every round it gets, so its end was
   * not its own choice. For whoever has to tell a run that finished from one that ran out.
   */
  outOfRounds?: () => void
  /**
   * What the user added while the run was at work, taken as it is asked for, each a turn of theirs.
   * It is asked for after a round of tool calls, once the results are in the thread: the turns join
   * after them, and the model reads both together. Nothing is taken while a reply is being written:
   * what arrives then is not this run's.
   */
  added?: () => UserTurn[]
  /**
   * Called as the history grows by a turn the run goes on from: whoever holds the thread keeps it
   * then, however long the run still has to go. A run that keeps nothing leaves it out.
   */
  keep?: () => void
  /**
   * Called when deterministic runtime outcome triggers escalate a `fast` room to `main`: upgrades
   * room state and returns the promoted `LlmConfig`.
   */
  onEscalate?: () => LlmConfig | null
}

/** One run of the agent loop, for whoever asks: the user, a task, a loop, the builder. */
export function agentLoop(request: Request): Promise<string> {
  // What the run changes in the tree, Eye says the run changed: its loop runs as the run's.
  return asRun(request.run.runId, () => loop(request))
}

/** Main agent loop, if you are editing the actual loop it goes here */
async function loop({
  label,
  config,
  history,
  context,
  prompt,
  tools,
  run: entry,
  quiet,
  maxTokens,
  lowEffortFirstRound = false,
  roundEffort,
  beforeCalls,
  onTimeoutOrCut,
  afterCalls,
  rounds: limit = MAX_ROUNDS,
  wholeMax,
  maxRunTokens,
  onUsage,
  outOfRounds,
  added,
  keep,
  onEscalate,
}: Request): Promise<string> {
  const log = (line: string): void => console.log(`[agent] ${label}${line}`)
  const tell = telling(entry.runId, log)
  const asked = history[history.length - 1]
  if (asked?.role === 'user') log(`user: ${userLine(asked.text)}`)
  // Which of the history goes as it is: the request, from the turn that asked.
  const sending = startOf(history)
  const signal = entry.controller.signal
  const day = dayOf(Date.now())
  const cost = { input: 0, output: 0 }
  let activeConfig = config
  let toolErrors = 0
  let escalated = false
  const tryEscalate = (triggers: { refused?: boolean; timedOut?: boolean }, nextRound: number): boolean => {
    if (escalated || !onEscalate) return false
    if (
      !shouldEscalateFastRun({
        modelClass: activeConfig.modelClass,
        round: nextRound,
        toolErrors,
        ...triggers,
      })
    ) {
      return false
    }
    const upgraded = onEscalate()
    if (!upgraded) return false
    escalated = true
    const switchedModel = threadKey(upgraded) !== threadKey(activeConfig)
    activeConfig = upgraded
    if (switchedModel) history.splice(0, history.length, ...portable(history))
    tell('Escalating room to main model')
    return true
  }
  let most = limit
  let rounds = 0
  let mends = 0
  let cuts = 0
  let refusals = 0
  let hitLimit = false
  let finalCitations: Citation[] = []

  try {
    // One round past the last is for the answer alone: the model is told the round before that its
    // calls are spent, and a run that used them all still ends by saying where it got to.
    for (let round = 1; round <= most + 1; round++) {
      if (signal.aborted) throw new Stopped()
      // Only work that runs on its own is capped: the user is sitting there waiting for theirs.
      if (entry.origin === 'task') {
        const todays = await spentToday(day, 'task')
        const refused = overBudget(
          {
            input: todays.input + weightedTaskTokens(cost.input, activeConfig.modelClass),
            output: todays.output + weightedTaskTokens(cost.output, activeConfig.modelClass),
          },
          budget(),
        )
        if (refused) throw new Error(refused)
      }
      rounds = round
      log(`call ${round}: ${activeConfig.provider.name} ${activeConfig.model}`)
      emit({ kind: 'round', runId: entry.runId, round })

      // What the rounds so far brought may be more than the request keeps whole in front of its model.
      putAway(history, sending, log, wholeMax)
      const tokenLimitHit = maxRunTokens !== undefined && cost.input + cost.output >= maxRunTokens
      const spent = round > most || tokenLimitHit
      if (tokenLimitHit) {
        hitLimit = true
        const last = history[history.length - 1]
        if (last?.role === 'tool') {
          const note =
            'Per-run token limit reached. Answer concisely now with what you have found so far; no more tool calls are available.'
          history[history.length - 1] = { ...last, context: last.context ? `${last.context}\n${note}` : note }
        }
      }
      const available = spent ? [] : offered(tools(), history)
      const partial = entry.origin !== 'task' && canCompletePartially(round, quiet, history, sending.asked)
      const roundTimeoutMs = cuts > 0 ? RESTATED_TIMEOUT_MS : undefined
      const finishPartial = (text: string): string => {
        const citations = citedBy(text, history, context.workspaceId)
        const sources = citations.length > 0 ? { citations } : {}
        history.push({ role: 'assistant', text, toolCalls: [], raw: null, ...sources })
        log(`final: ${text} [partial]`)
        if (!quiet) {
          emit({ kind: 'round', runId: entry.runId, round })
          emit({ kind: 'text', runId: entry.runId, delta: text })
          if (citations.length > 0) emit({ kind: 'citations', runId: entry.runId, citations })
        }
        return text
      }
      const roundBegan = Date.now()
      let reply: Completion
      const effectiveEffort = cuts > 0 || (lowEffortFirstRound && round === 1) ? ('low' as const) : roundEffort?.(round)
      try {
        reply = await request({
          round,
          label,
          config: activeConfig,
          system: prompt.system(),
          history: sentOf(history, sending),
          tools: available,
          run: entry,
          tell,
          shown: !quiet,
          maxTokens,
          timeoutMs: roundTimeoutMs,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          restateOnTimeout: canRestateCut(available.length > 0, quiet, spent) || partial,
          abortOnSleep: partial || entry.origin === 'task',
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const elapsedMs =
          err instanceof ProviderError && err.attemptMs !== undefined ? err.attemptMs : Date.now() - roundBegan
        // A refusal that is about the thread rather than the request is mended, and asked again.
        const mendable = !signal.aborted && mends < MENDS_MAX
        if (mendable && mend(history, sending, message, tell)) {
          mends++
          restate(history, prompt.round())
          // The provider answered nothing, so the round is not spent: it is asked again as the same one.
          round--
          continue
        }
        // A turn that timed out (stream silence or a gateway 524/504 timeout) in a tool loop was likely
        // stalled buffering a tool call too large for one turn: tell the model what happened and ask for
        // a smaller step at low reasoning effort instead of repeating the identical prompt 6 times. When
        // earlier rounds have already completed tool calls and the turn was interrupted by sleep or has
        // exhausted its restates, surface partial completion cleanly instead of failing the run.
        if (!signal.aborted) {
          const outcome = resolveRoundFailure({
            message,
            cuts,
            hasTools: available.length > 0,
            quiet,
            spent,
            partial,
            elapsedMs,
            timeoutMs: roundTimeoutMs,
            sleeping: isLlmSleeping(),
          })
          cuts = outcome.cuts
          if (outcome.kind === 'restate') {
            onTimeoutOrCut?.('timeout')
            tryEscalate({ timedOut: true }, round)
            tell(outcome.tell)
            restate(history, prompt.round(), outcome.note)
            round--
            continue
          }
          if (outcome.kind === 'complete') {
            return finishPartial(outcome.text)
          }
        }
        throw err
      }
      cost.input += reply.usage.input
      cost.output += reply.usage.output
      const { cacheRead = 0, cacheWrite = 0 } = reply.usage
      log(
        `stop=${reply.stopReason || '?'} tokens in=${reply.usage.input} (cached ${cacheRead}, wrote ${cacheWrite}) out=${reply.usage.output}`,
      )

      // A reply the model's whole window cut off is the conversation grown too long, said by the model
      // rather than refused by the provider. The reply is not kept: room is made, and it is asked again.
      if (windowFull(reply.stopReason) && mends < MENDS_MAX && shorten(history, sending, tell)) {
        mends++
        restate(history, prompt.round())
        round--
        continue
      }

      if (reply.toolCalls.length > 1) {
        const trimmed = trimToolCalls(reply.toolCalls, placementGrid(context))
        if (trimmed.length < reply.toolCalls.length) {
          const keptIds = new Set(trimmed.map((call) => call.id))
          const tailTrimmed = trimmed[trimmed.length - 1] !== reply.toolCalls[reply.toolCalls.length - 1]
          const stopReason =
            trimmed.length > 0 && tailTrimmed && cutShort(reply.stopReason) === 'length'
              ? 'tool_calls'
              : reply.stopReason
          reply = { ...reply, toolCalls: trimmed, stopReason, raw: keepRawCalls(reply.raw, keptIds) }
        }
      }

      const short = cutShort(reply.stopReason)
      if (short === 'refusal') {
        if (tryEscalate({ refused: true }, round)) {
          restate(history, prompt.round())
          round--
          continue
        }
        const outcome = resolveRefusal({
          providerName: activeConfig.provider.name,
          model: activeConfig.model,
          stopReason: reply.stopReason,
          text: reply.text,
          round,
          hasToolCalls: reply.toolCalls.length > 0,
          hasTools: available.length > 0,
          quiet,
          spent,
          refusals,
        })
        refusals = outcome.refusals
        if (outcome.kind === 'restate') {
          tell(outcome.tell)
          restate(history, prompt.round(), outcome.note)
          round--
          continue
        }
        throw new Error(outcome.message)
      }
      if (short === 'length' && (reply.toolCalls.length > 0 || quiet) && !spent) {
        // A call cut off part way has arguments that stop mid-word. It is never run, and the reply is
        // not kept: the model is told what happened and asked again. A quiet run's words are for
        // whoever asked, so a reply cut off before any call is not an answer either: it is asked again.
        onTimeoutOrCut?.('length')
        if (++cuts > CUTS_MAX) {
          if (partial) return finishPartial([reply.text, CUT_OFF].filter(Boolean).join('\n\n'))
          throw new Error(`${activeConfig.provider.name} kept running past its output limit.`)
        }
        tell(
          reply.toolCalls.length > 0
            ? 'Reply cut off in the middle of a call: nothing run, asking again'
            : 'Reply cut off before any call: asking again',
        )
        restate(history, prompt.round(), reply.toolCalls.length > 0 ? CUT_NOTE : CUT_TEXT_NOTE)
        round--
        continue
      }

      let dispatchCalls = reply.toolCalls
      if (reply.toolCalls.length > 0 && !spent && beforeCalls) {
        const guarded = beforeCalls(reply.toolCalls)
        if (guarded && 'reject' in guarded) {
          if (++cuts > CUTS_MAX) {
            if (partial) return finishPartial([reply.text, CUT_OFF].filter(Boolean).join('\n\n'))
            throw new Error(`${activeConfig.provider.name} emitted invalid grouped calls repeatedly.`)
          }
          tell('Grouped tool calls rejected before dispatch: nothing run, asking for one step at a time')
          restate(history, prompt.round(), guarded.note)
          round--
          continue
        }
        if (guarded && 'calls' in guarded) {
          // Reorder execution only; keep reply.toolCalls and reply.raw verbatim in history so provider
          // signatures (Gemini thought_signature on index 0, Anthropic thinking/tool_use order) stay intact.
          dispatchCalls = guarded.calls
        }
      }

      if (reply.toolCalls.length === 0 || spent) {
        // A call made on the round past the last is not run, and not kept, since a call with no result is
        // refused; the turn is then rebuilt from its words, and has to have some.
        const dangling = reply.toolCalls.length > 0
        const note = short === 'length' ? CUT_OFF : dangling && !reply.text ? `Stopped after ${most} rounds.` : ''
        const text = [reply.text, note].filter(Boolean).join('\n\n')
        // The sources it cites stay on the turn, so the chat shows them again after a restart.
        const citations = citedBy(text, history, context.workspaceId)
        finalCitations = citations
        const sources = citations.length > 0 ? { citations } : {}
        history.push(
          dangling
            ? { role: 'assistant', text, toolCalls: [], raw: null, ...sources }
            : { role: 'assistant', text: reply.text, toolCalls: [], raw: reply.raw, ...sources },
        )
        log(
          `final: ${text || '(no text)'}${citations.length > 0 ? ` [cites ${citations.map((c) => c.id).join(', ')}]` : ''}`,
        )
        // A streamed run has already sent the reply, piece by piece; a run that did not stream sends it
        // now; a quiet run's words are for whoever asked, not the box.
        const unsent = quiet ? '' : entry.origin === 'user' ? (note && reply.text ? `\n\n${note}` : note) : text
        if (unsent) emit({ kind: 'text', runId: entry.runId, delta: unsent })
        // After the last of the words, so the marks land on a reply that is whole.
        if (citations.length > 0 && !quiet) emit({ kind: 'citations', runId: entry.runId, citations })
        if (spent) {
          hitLimit = true
          outOfRounds?.()
        }
        return text
      }
      const earlierTurns = history.slice()
      history.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, raw: reply.raw })
      const isHandoff = (name: string): boolean => available.find((tool) => tool.name === name)?.handoff === true
      const allHandoff = reply.toolCalls.every((call) => isHandoff(call.name))
      if (reply.text && !allHandoff) {
        log(`assistant: ${reply.text}`)
        // Whoever watches keeps what it said in the run's trail, ahead of the calls it is about.
        emit({ kind: 'said', runId: entry.runId, text: reply.text })
      }
      // Kept before the calls are run: one of them may take as long as a build.
      keep?.()
      const readsOnly = (call: { name: string; input: Record<string, unknown> }): boolean => {
        const flag = available.find((tool) => tool.name === call.name)?.readsOnly
        return typeof flag === 'function' ? flag(call.input) : flag === true
      }
      const earlyJoined = !signal.aborted && shouldDeferForAdded(dispatchCalls, readsOnly) ? (added?.() ?? []) : []
      // All results from one round go back together, in one turn, matching the original reply.toolCalls order.
      const rawResults = await runCalls(
        dispatchCalls,
        context,
        available,
        log,
        entry,
        earlierTurns,
        earlyJoined.length > 0,
      )
      const results =
        dispatchCalls === reply.toolCalls
          ? rawResults
          : reply.toolCalls.map((call, idx) => rawResults.find((r) => r.callId === call.id) ?? rawResults[idx]!)
      toolErrors += results.filter((r) => r.isError).length
      // What the user added while this round was in flight joins the thread after its results. The
      // state rides on the last turn of the round, so it is said once. A run stopped under its calls
      // takes nothing: what was added then is left for the run after it.
      const joined = signal.aborted ? [] : [...earlyJoined, ...(added?.() ?? [])]
      const readingAgain = reply.toolCalls.length > 0 && reply.toolCalls.every((call) => call.name === READ_AGAIN)
      const next = afterRound(round, most, limit, prompt.round(), joined.length, readingAgain)
      most = next.most
      history.push({ role: 'tool', results, ...(joined.length === 0 ? { context: next.riding } : {}) })
      joined.forEach((turn, at) => {
        history.push(at === joined.length - 1 ? { ...turn, context: next.riding } : turn)
        log(`user added: ${userLine(turn.text)}`)
      })
      tryEscalate({}, round + 1)
      keep?.()
      // A round that only handed the request over is the run's end: the work goes on in runs of its
      // own, and what each handoff answered is the reply. A run stopped under its calls is not one.
      const handed = joined.length === 0 ? handoffReply(reply.toolCalls, results, isHandoff, reply.text) : null
      if (handed !== null && !signal.aborted) {
        const citations = citedBy(handed, history, context.workspaceId)
        const sources = citations.length > 0 ? { citations } : {}
        history.push({ role: 'assistant', text: handed, toolCalls: [], raw: null, ...sources })
        log(`final: ${handed} [handed over]`)
        if (citations.length > 0 && !quiet) emit({ kind: 'citations', runId: entry.runId, citations })
        // The box that asked has nothing more to show when the run only handed work over; when it also
        // answered in words, keep the box up so the user can read them.
        if (!quiet && !reply.text.trim()) emit({ kind: 'handed', runId: entry.runId })
        return handed
      }
      if (!signal.aborted && afterCalls) {
        afterCalls({ calls: reply.toolCalls, results, joined })
      }
      if (reply.text && allHandoff) {
        log(`assistant: ${reply.text}`)
        emit({ kind: 'said', runId: entry.runId, text: reply.text })
      }
    }
    throw new Error(`Gave up after ${most} rounds of tool calls.`)
  } finally {
    // However it ended, what it spent is what it spent; background tasks weight `fast` tokens at 0.25x.
    if (rounds > 0) {
      const weightClass = entry.origin === 'task' ? activeConfig.modelClass : undefined
      recordUsage({
        day,
        at: Date.now(),
        origin: entry.origin,
        provider: activeConfig.provider.id,
        model: activeConfig.model,
        input: entry.origin === 'task' ? weightedTaskTokens(cost.input, weightClass) : cost.input,
        output: entry.origin === 'task' ? weightedTaskTokens(cost.output, weightClass) : cost.output,
        rounds,
      })
    }
    onUsage?.({
      input: cost.input,
      output: cost.output,
      rounds,
      hitLimit,
      citations: finalCitations,
      steps: stepsOf(entry.runId),
    })
  }
}
