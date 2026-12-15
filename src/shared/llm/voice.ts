// Voice capture and transcription error classification, platform-aware recovery guidance, and
// microphone availability helpers. Pure: no Node or DOM imports.

import { messageOf } from '../rpc.ts'

export type VoiceSource = 'orb' | 'command'

export type VoiceIssueKind =
  'no-provider' | 'no-microphone' | 'permission-denied' | 'device-busy' | 'central-busy' | 'empty' | 'other'

export type VoiceIssueAction = 'open-voice-settings' | 'retry'

export interface VoiceIssue {
  kind: VoiceIssueKind
  /** Short headline for compact badges (e.g. near the Voice Orb). */
  title: string
  /** Plain-English explanation with concrete recovery steps. */
  detail: string
  /** Optional one-click recovery action. */
  action?: VoiceIssueAction
  /** Which surface initiated the attempt. */
  source?: VoiceSource
}

export type VoiceUnavailableReason = 'no-provider' | 'question-open' | 'secret-open' | 'central-running'

const IPC_WRAPPER = /^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/
const NOT_FOUND_TEXT = /\brequested device not found\b|\bno microphone (?:found|detected)\b|\bno audio input\b/i
const PERMISSION_TEXT = /\bmicrophone access is off\b|\bpermission denied\b|\bpermission dismissed\b|\bnot allowed\b/i
const DEVICE_BUSY_TEXT =
  /\bcould not start audio source\b|\bcould not open the microphone\b|\bdevice in use\b|\bhardware error\b/i
const NO_PROVIDER_TEXT = /\bno voice provider configured\b/i
const EMPTY_SPEECH_TEXT = /\bdid not catch that\b|\bno audio recorded\b/i
const PROVIDER_AUTH_TEXT = /\bdoes not include voice\b|\bapi key\b|\bunauthorized\b|\breturned (?:401|403)\b/i

function cleanMessage(err: unknown): string {
  return messageOf(err).replace(IPC_WRAPPER, '').trim()
}

function errorNameOf(err: unknown): string {
  return typeof err === 'object' && err !== null && typeof (err as { name?: unknown }).name === 'string'
    ? (err as { name: string }).name
    : ''
}

function voiceKindOf(err: unknown): VoiceIssueKind | null {
  if (typeof err !== 'object' || err === null) return null
  const kind = (err as { voiceKind?: unknown }).voiceKind
  switch (kind) {
    case 'no-provider':
    case 'no-microphone':
    case 'permission-denied':
    case 'device-busy':
    case 'central-busy':
    case 'empty':
    case 'other':
      return kind
    default:
      return null
  }
}

/** Platform-specific guidance when OS microphone permission is denied or turned off. */
export function microphonePermissionMessage(platform?: string): string {
  if (platform === 'darwin') {
    return 'Microphone access is off. Allow Jaspers Terminal in System Settings > Privacy & Security > Microphone, then try again.'
  }
  if (platform === 'win32') {
    return 'Microphone access is off. Allow desktop apps in Windows Settings > Privacy & security > Microphone, then try again.'
  }
  return 'Microphone access is off. Allow microphone access in your system privacy settings, then try again.'
}

/** Platform-specific guidance when no audio input device is available on the machine. */
export function noMicrophoneMessage(platform?: string): string {
  if (platform === 'win32') {
    return 'No microphone found. Connect a microphone or enable an input device in Windows Settings > System > Sound, then try again.'
  }
  if (platform === 'darwin') {
    return 'No microphone found. Connect a microphone or select an input device in System Settings > Sound > Input, then try again.'
  }
  return 'No microphone found. Connect a microphone or check your system audio input settings, then try again.'
}

/** Calm status hint for Settings > LLM > Voice when zero audio input devices are detected. */
export function noMicrophoneSettingsHint(platform?: string): string {
  if (platform === 'win32') {
    return 'No microphone detected. Connect a microphone or enable an input device in Windows Settings > System > Sound.'
  }
  if (platform === 'darwin') {
    return 'No microphone detected. Connect a microphone or select an input device in System Settings > Sound > Input.'
  }
  return 'No microphone detected. Connect a microphone or check your system audio input settings.'
}

/** Explains why voice input cannot start right now without an exception being thrown. */
export function voiceUnavailableIssue(reason: VoiceUnavailableReason, source: VoiceSource): VoiceIssue {
  switch (reason) {
    case 'no-provider':
      return {
        kind: 'no-provider',
        title: 'No voice provider',
        detail: 'No voice provider configured. Choose one in Settings > LLM > Voice to talk.',
        action: 'open-voice-settings',
        source,
      }
    case 'question-open':
      return {
        kind: 'central-busy',
        title: 'Answer prompt first',
        detail: 'Finish or close the prompt at the top before using voice.',
        source,
      }
    case 'secret-open':
      return {
        kind: 'central-busy',
        title: 'Finish key prompt first',
        detail: 'Finish or close the key prompt at the top before using voice.',
        source,
      }
    case 'central-running':
      return {
        kind: 'central-busy',
        title: 'Central is running',
        detail: 'Central is running — wait for it to finish or press Stop before speaking a new command.',
        source,
      }
  }
}

/**
 * Classifies an error thrown while opening the microphone, recording, or transcribing into a
 * plain-English `VoiceIssue` with concrete recovery steps.
 */
export function classifyVoiceError(err: unknown, platform?: string, source?: VoiceSource): VoiceIssue {
  const kind = voiceKindOf(err)
  const name = errorNameOf(err)
  const raw = cleanMessage(err)

  if (
    kind === 'no-microphone' ||
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError' ||
    NOT_FOUND_TEXT.test(raw)
  ) {
    return {
      kind: 'no-microphone',
      title: 'No microphone found',
      detail: noMicrophoneMessage(platform),
      action: 'retry',
      ...(source ? { source } : {}),
    }
  }

  if (
    kind === 'permission-denied' ||
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError' ||
    PERMISSION_TEXT.test(raw)
  ) {
    return {
      kind: 'permission-denied',
      title: 'Microphone access is off',
      detail: microphonePermissionMessage(platform),
      action: 'retry',
      ...(source ? { source } : {}),
    }
  }

  if (
    kind === 'device-busy' ||
    name === 'NotReadableError' ||
    name === 'TrackStartError' ||
    name === 'AbortError' ||
    name === 'OverconstrainedError' ||
    DEVICE_BUSY_TEXT.test(raw)
  ) {
    return {
      kind: 'device-busy',
      title: 'Microphone unavailable',
      detail:
        'Could not open the microphone. Another app may be using it — close other audio apps or reconnect the mic and try again.',
      action: 'retry',
      ...(source ? { source } : {}),
    }
  }

  if (kind === 'no-provider' || NO_PROVIDER_TEXT.test(raw)) {
    return {
      kind: 'no-provider',
      title: 'No voice provider',
      detail: 'No voice provider configured. Choose one in Settings > LLM > Voice to talk.',
      action: 'open-voice-settings',
      ...(source ? { source } : {}),
    }
  }

  if (kind === 'empty' || EMPTY_SPEECH_TEXT.test(raw)) {
    return {
      kind: 'empty',
      title: 'Did not catch that',
      detail: 'No speech was detected. Check your microphone input level and try again.',
      action: 'retry',
      ...(source ? { source } : {}),
    }
  }

  if (PROVIDER_AUTH_TEXT.test(raw)) {
    return {
      kind: 'other',
      title: 'Voice provider error',
      detail: raw,
      action: 'open-voice-settings',
      ...(source ? { source } : {}),
    }
  }

  return {
    kind: kind ?? 'other',
    title: 'Voice error',
    detail: raw || 'Could not complete voice input. Try again.',
    action: 'retry',
    ...(source ? { source } : {}),
  }
}

export interface AudioInputSummary {
  available: boolean
  count: number
  /** Plain-English status line for Settings > LLM > Voice. */
  label: string
}

/** Summarizes the result of `navigator.mediaDevices.enumerateDevices()` for Settings > LLM > Voice. */
export function summarizeAudioInputs(
  devices: readonly { kind: string; label?: string }[],
  platform?: string,
): AudioInputSummary {
  const inputs = devices.filter((d) => d.kind === 'audioinput')
  if (inputs.length === 0) {
    return { available: false, count: 0, label: noMicrophoneSettingsHint(platform) }
  }
  const named = inputs.map((d) => d.label?.trim() ?? '').filter(Boolean)
  if (named.length === 1) {
    return { available: true, count: 1, label: `Microphone detected (${named[0]})` }
  }
  if (inputs.length === 1) {
    return { available: true, count: 1, label: 'Microphone detected' }
  }
  return { available: true, count: inputs.length, label: `${inputs.length} microphones detected` }
}
