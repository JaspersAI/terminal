import { useEffect, type ReactElement } from 'react'
import { askedIn } from '../../../shared/agent/asking'
import { openSettings } from '../../lib/settings-nav'
import { useAppState } from '../../lib/state'
import { useRequest } from '../composer/request'

/**
 * Calm, non-modal banner below the top command bar when Press-to-talk cannot capture audio or hits
 * a microphone/provider error. Lives outside the grid so native `core/browser` views never cover it,
 * stays visible even while a QuestionField or SecretField replaces the command input, and clears
 * automatically once the user types, dismisses it, or resolves the underlying blocker.
 */
export function VoiceBanner(): ReactElement | null {
  const hasVoice = useAppState((s) => s.voice !== null)
  const question = useAppState((s) => askedIn(s.questions))
  const secretRequest = useAppState((s) => askedIn(s.secretRequests))
  const { voiceIssue, clearVoiceIssue, working, toggleVoice } = useRequest()

  useEffect(() => {
    if (!voiceIssue) return
    if (voiceIssue.kind === 'no-provider' && hasVoice) {
      clearVoiceIssue()
    } else if (voiceIssue.kind === 'central-busy' && !working && question === null && secretRequest === null) {
      clearVoiceIssue()
    }
  }, [voiceIssue, hasVoice, working, question, secretRequest, clearVoiceIssue])

  if (!voiceIssue) return null

  const caution = voiceIssue.kind === 'no-provider' || voiceIssue.kind === 'central-busy' || voiceIssue.kind === 'empty'

  return (
    <div
      role="status"
      aria-live="polite"
      data-voice-banner=""
      data-voice-issue-kind={voiceIssue.kind}
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden className={`h-2 w-2 shrink-0 ${caution ? 'bg-warning' : 'bg-destructive'}`} />
        <span className="text-foreground">{voiceIssue.detail}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {voiceIssue.action === 'open-voice-settings' && (
          <button
            type="button"
            data-voice-banner-settings=""
            onClick={() => openSettings('llm')}
            className="h-5 shrink-0 border border-primary bg-primary px-2 text-xs text-primary-foreground"
          >
            Voice settings
          </button>
        )}
        {voiceIssue.action === 'retry' && (
          <button
            type="button"
            data-voice-banner-retry=""
            onClick={() =>
              toggleVoice(voiceIssue.source ?? 'command', {
                hasVoice,
                hasQuestion: question !== null,
                hasSecretRequest: secretRequest !== null,
              })
            }
            className="h-5 shrink-0 border border-border bg-background px-2 text-xs text-foreground hover:bg-muted"
          >
            Try again
          </button>
        )}
        <button
          type="button"
          data-voice-banner-dismiss=""
          onClick={clearVoiceIssue}
          className="h-5 shrink-0 px-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}
