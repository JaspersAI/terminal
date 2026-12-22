import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ProviderSetting } from '../state'
import { findProvider } from '../llm/providers.ts'
import { isSettingsPane, resolveSettingsPane, settingChange, type SettingsNow } from './settings.ts'

const ANTHROPIC: ProviderSetting = {
  providerId: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-opus-5',
  hasToken: true,
}
const NOW: SettingsNow = { workspaceId: 'w1', providers: { llm: ANTHROPIC, voice: null, search: null } }

test('an everyday setting is the action Settings dispatches, applied without asking', () => {
  assert.deepEqual(settingChange({ setting: 'theme', theme: 'dark' }, NOW), {
    action: { type: 'theme.set', theme: 'dark' },
    confirm: null,
    done: 'Theme set to dark.',
  })
  assert.deepEqual(settingChange({ setting: 'grid_size', cols: 20, rows: 10 }, NOW).action, {
    type: 'grid.setSize',
    workspaceId: 'w1',
    size: { cols: 20, rows: 10 },
  })
  assert.deepEqual(settingChange({ setting: 'skill', id: 'dcf', enabled: false }, NOW).action, {
    type: 'skill.setEnabled',
    id: 'dcf',
    enabled: false,
  })
  assert.equal(settingChange({ setting: 'open_at_login', enabled: true }, NOW).confirm, null)
})

test('removing a plugin and switching a provider are asked first', () => {
  const removed = settingChange({ setting: 'remove_plugin', id: 'alpaca' }, NOW)
  assert.deepEqual(removed.action, { type: 'plugin.remove', id: 'alpaca' })
  assert.match(removed.confirm!, /^Remove the plugin alpaca\?/)
  const model = settingChange({ setting: 'provider', kind: 'llm', model: 'claude-sonnet-5' }, NOW)
  assert.match(
    model.confirm!,
    /^Switch the language model to Anthropic, claude-sonnet-5\? The conversation goes on with it/,
  )
})

test('a provider switch keeps what is set on the same provider, takes the default on another, and carries no key', () => {
  const same = settingChange({ setting: 'provider', kind: 'llm', model: 'claude-sonnet-5' }, NOW)
  assert.deepEqual(same.action, {
    type: 'provider.set',
    kind: 'llm',
    input: { providerId: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5', token: '' },
  })
  const other = settingChange({ setting: 'provider', kind: 'llm', provider: 'openai' }, NOW).action
  assert.ok(other.type === 'provider.set' && other.input.providerId === 'openai' && other.input.baseUrl !== '')
  const jaspers = settingChange({ setting: 'provider', kind: 'llm', provider: 'jaspers', model: 'openai/gpt-5.4' }, NOW)
  assert.deepEqual(jaspers, {
    action: {
      type: 'provider.set',
      kind: 'llm',
      input: {
        providerId: 'jaspers',
        baseUrl: 'https://account.jsprai.com/v1',
        model: 'main',
        token: '',
      },
    },
    confirm:
      'Switch the language model to Jaspers? Rooms go on with it from their next request, and the global box with its fast model.',
    done: 'The language model is now Jaspers. Rooms go on with it from their next request, and the global box with its fast model.',
  })
  assert.throws(
    () => settingChange({ setting: 'provider', kind: 'llm', provider: 'nope' }, NOW),
    /No language model provider nope/,
  )
  assert.throws(() => settingChange({ setting: 'provider', kind: 'voice' }, NOW), /Name the provider/)
})

test('a call that names no setting, or gives the wrong kind of value, is refused with what to give', () => {
  assert.throws(() => settingChange({ setting: 'pro_mode' }, NOW), /setting is one of theme, open_at_login/)
  assert.throws(() => settingChange({ setting: 'theme', theme: 'blue' }, NOW), /theme is one of system, light, dark/)
  assert.throws(() => settingChange({ setting: 'grid_size', cols: '20', rows: 10 }, NOW), /cols is a whole number/)
  assert.throws(() => settingChange({ setting: 'skill', id: 'dcf', enabled: 'yes' }, NOW), /enabled is true or false/)
})

test('a model switched by the assistant keeps the fast model saved for the same provider, and takes the default on another', () => {
  const now: SettingsNow = { ...NOW, providers: { ...NOW.providers, llm: { ...ANTHROPIC, fastModel: 'my-fast' } } }
  const same = settingChange({ setting: 'provider', kind: 'llm', model: 'claude-sonnet-5' }, now).action
  assert.ok(same.type === 'provider.set' && same.input.fastModel === 'my-fast')
  const other = settingChange({ setting: 'provider', kind: 'llm', provider: 'openai' }, now).action
  assert.ok(other.type === 'provider.set' && other.input.fastModel === findProvider('llm', 'openai')!.fastModel)
  assert.ok(other.type === 'provider.set' && other.input.fastModel === 'gpt-5.4-mini')
  // One saved with none keeps none: the assistant changing the model is not the user naming a fast one.
  const none = settingChange({ setting: 'provider', kind: 'llm', model: 'claude-sonnet-5' }, NOW).action
  assert.ok(none.type === 'provider.set' && none.input.fastModel === undefined)
})

test('switching to another provider says which fast model comes with it, and a switch of model on the same provider does not', () => {
  const now: SettingsNow = { ...NOW, providers: { ...NOW.providers, llm: { ...ANTHROPIC, fastModel: 'my-fast' } } }
  const other = settingChange({ setting: 'provider', kind: 'llm', provider: 'openai' }, now)
  assert.equal(
    other.confirm,
    'Switch the language model to OpenAI, gpt-5.4 (fast model gpt-5.4-mini)? Rooms go on with it from their next request, and the global box with its fast model.',
  )
  assert.match(other.done, /OpenAI, gpt-5\.4 \(fast model gpt-5\.4-mini\)/)
  const same = settingChange({ setting: 'provider', kind: 'llm', model: 'claude-sonnet-5' }, now)
  assert.equal(
    same.confirm,
    'Switch the language model to Anthropic, claude-sonnet-5? Rooms go on with it from their next request, and the global box with its fast model.',
  )
  const ollama = settingChange({ setting: 'provider', kind: 'llm', provider: 'ollama' }, now)
  assert.equal(
    ollama.confirm,
    'Switch the language model to Ollama, llama3.2? The conversation goes on with it from the next request.',
  )
})

test('a switch to Jaspers, which has a fast model of its own, says the global box goes on with that', () => {
  const jaspers = settingChange({ setting: 'provider', kind: 'llm', provider: 'jaspers' }, NOW)
  assert.equal(
    jaspers.confirm,
    'Switch the language model to Jaspers? Rooms go on with it from their next request, and the global box with its fast model.',
  )
})

test('setting profile updates first and last name directly and refuses missing parts', () => {
  assert.deepEqual(settingChange({ setting: 'profile', first_name: ' Seth ', last_name: ' Johnson ' }, NOW), {
    action: { type: 'collab.setProfile', firstName: 'Seth', lastName: 'Johnson' },
    confirm: null,
    done: 'Your name is now Seth Johnson.',
  })
  assert.throws(
    () => settingChange({ setting: 'profile', first_name: 'Seth', last_name: '  ' }, NOW),
    /first_name and last_name are both required/,
  )
})

test('resolveSettingsPane accepts exact pane ids, common synonyms, and defaults to llm when omitted', () => {
  assert.equal(resolveSettingsPane(undefined), 'llm')
  assert.equal(resolveSettingsPane(''), 'llm')
  assert.equal(resolveSettingsPane('team'), 'team')
  assert.equal(resolveSettingsPane('Teammates'), 'team')
  assert.equal(resolveSettingsPane('pro-mode'), 'pro')
  assert.equal(resolveSettingsPane('archive'), 'archive')
  assert.equal(resolveSettingsPane('archived tabs'), 'archive')
  assert.equal(isSettingsPane('archive'), true)
  assert.equal(isSettingsPane('team'), true)
  assert.equal(isSettingsPane('nope'), false)
  assert.throws(() => resolveSettingsPane('nope'), /pane is one of llm, team/)
})
