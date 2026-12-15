import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyVoiceError,
  microphonePermissionMessage,
  noMicrophoneMessage,
  summarizeAudioInputs,
  voiceUnavailableIssue,
} from './voice.ts'

test('NotFoundError and raw Chromium "Requested device not found" map to platform-specific microphone guidance', () => {
  const winErr = Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' })
  const winIssue = classifyVoiceError(winErr, 'win32', 'orb')
  assert.equal(winIssue.kind, 'no-microphone')
  assert.equal(winIssue.title, 'No microphone found')
  assert.equal(winIssue.action, 'retry')
  assert.equal(winIssue.source, 'orb')
  assert.match(winIssue.detail, /Windows Settings > System > Sound/)
  assert.doesNotMatch(winIssue.detail, /Requested device not found/)

  const macIssue = classifyVoiceError(new Error('Requested device not found'), 'darwin', 'command')
  assert.equal(macIssue.kind, 'no-microphone')
  assert.match(macIssue.detail, /System Settings > Sound > Input/)
  assert.equal(macIssue.detail, noMicrophoneMessage('darwin'))

  const linuxIssue = classifyVoiceError(new Error('Requested device not found'), 'linux')
  assert.equal(linuxIssue.kind, 'no-microphone')
  assert.match(linuxIssue.detail, /system audio input settings/i)
})

test('permission-denied errors map to platform-accurate OS privacy instructions', () => {
  const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
  const mac = classifyVoiceError(denied, 'darwin')
  assert.equal(mac.kind, 'permission-denied')
  assert.equal(mac.detail, microphonePermissionMessage('darwin'))
  assert.match(mac.detail, /System Settings > Privacy & Security > Microphone/)

  const win = classifyVoiceError(denied, 'win32')
  assert.equal(win.kind, 'permission-denied')
  assert.equal(win.detail, microphonePermissionMessage('win32'))
  assert.match(win.detail, /Windows Settings > Privacy & security > Microphone/)
})

test('device-busy, empty speech, missing provider, and provider auth errors classify cleanly', () => {
  const busy = Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' })
  const busyIssue = classifyVoiceError(busy, 'win32')
  assert.equal(busyIssue.kind, 'device-busy')
  assert.equal(busyIssue.action, 'retry')
  assert.match(busyIssue.detail, /Another app may be using it/)

  const empty = classifyVoiceError(
    new Error("Error invoking remote method 'voice:transcribe': Error: No audio recorded."),
  )
  assert.equal(empty.kind, 'empty')
  assert.equal(empty.action, 'retry')
  assert.match(empty.detail, /No speech was detected/)

  const noProvider = classifyVoiceError(
    new Error("Error invoking remote method 'voice:transcribe': Error: No voice provider configured."),
  )
  assert.equal(noProvider.kind, 'no-provider')
  assert.equal(noProvider.action, 'open-voice-settings')

  const authErr = classifyVoiceError(new Error('Jaspers: This account does not include voice.'))
  assert.equal(authErr.kind, 'other')
  assert.equal(authErr.action, 'open-voice-settings')
  assert.equal(authErr.detail, 'Jaspers: This account does not include voice.')
})

test('voiceUnavailableIssue explains missing voice provider, active prompts, and busy Central', () => {
  const noProvider = voiceUnavailableIssue('no-provider', 'orb')
  assert.equal(noProvider.kind, 'no-provider')
  assert.equal(noProvider.action, 'open-voice-settings')
  assert.match(noProvider.detail, /Settings > LLM > Voice/)

  const question = voiceUnavailableIssue('question-open', 'orb')
  assert.equal(question.kind, 'central-busy')
  assert.match(question.detail, /prompt at the top/i)

  const secret = voiceUnavailableIssue('secret-open', 'orb')
  assert.equal(secret.kind, 'central-busy')
  assert.match(secret.detail, /key prompt/i)

  const running = voiceUnavailableIssue('central-running', 'orb')
  assert.equal(running.kind, 'central-busy')
  assert.match(running.detail, /Stop/)
})

test('summarizeAudioInputs reports zero microphones with platform recovery hint and counts detected inputs', () => {
  const none = summarizeAudioInputs([{ kind: 'audiooutput', label: 'Speakers' }], 'win32')
  assert.equal(none.available, false)
  assert.equal(none.count, 0)
  assert.match(none.label, /Windows Settings > System > Sound/)

  const oneUnlabeled = summarizeAudioInputs([{ kind: 'audioinput', label: '' }], 'darwin')
  assert.equal(oneUnlabeled.available, true)
  assert.equal(oneUnlabeled.count, 1)
  assert.equal(oneUnlabeled.label, 'Microphone detected')

  const oneNamed = summarizeAudioInputs([{ kind: 'audioinput', label: 'USB Microphone' }], 'win32')
  assert.equal(oneNamed.available, true)
  assert.equal(oneNamed.label, 'Microphone detected (USB Microphone)')

  const many = summarizeAudioInputs(
    [
      { kind: 'audioinput', label: 'Built-in' },
      { kind: 'audioinput', label: 'Headset' },
    ],
    'win32',
  )
  assert.equal(many.available, true)
  assert.equal(many.count, 2)
  assert.equal(many.label, '2 microphones detected')
})
