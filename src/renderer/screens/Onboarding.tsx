import { useEffect, useRef, useState, type FormEvent, type ReactElement, type Ref } from 'react'
import { PRIVACY_URL, TERMS_URL } from '../../shared/app/jaspers'
import {
  defaultLlmProviderForPath,
  llmProvidersForPath,
  type LlmSetupPath,
  type Provider,
} from '../../shared/llm/providers'
import logo from '../assets/jaspers-logo-black.png'
import { errorMessage } from '../lib/errors'
import { FAST_MODEL_HINT, useProviderForm } from '../lib/provider-form'
import * as state from '../lib/state'

const FRAME = 'max-h-full w-full max-w-lg overflow-y-auto border border-border bg-background p-6 shadow-2xl'
const PRIMARY = 'w-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50'
const QUIET = 'text-xs text-muted-foreground underline hover:text-foreground disabled:opacity-50'
const INPUT = 'mt-1 w-full border border-input bg-background px-3 py-2 text-sm focus:border-ring focus:outline-none'

type Mode = 'jaspers' | 'byok'
type OtpStep = 'email' | 'code'

/**
 * Single-screen first-run onboarding: opens directly to Jaspers One Sign-In (in-app email + 6-digit
 * code, with browser fallback) carrying inline Terms & Privacy clickwrap and a secondary BYOK /
 * local-model link tucked underneath. Completing sign-in or saving a provider flips
 * `onboardingComplete` in main and drops straight into the workspace while `jaspers/agents`
 * installs in the background.
 */
export function Onboarding(): ReactElement {
  const [mode, setMode] = useState<Mode>('jaspers')
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="onboarding-title" className={FRAME}>
        <div className="flex items-center gap-3">
          <img src={logo} alt="Jaspers" className="h-9 w-9 shrink-0" />
          <div>
            <h1 id="onboarding-title" className="text-lg font-semibold">
              {mode === 'jaspers' ? 'Sign in to Jaspers One' : 'Use your own API key or local model'}
            </h1>
            <p className="text-xs text-muted-foreground">
              {mode === 'jaspers'
                ? 'Models, voice, web search, and Jaspers Research, ready in one step.'
                : 'Keys are sealed with your system keychain and stay on this machine.'}
            </p>
          </div>
        </div>

        {mode === 'jaspers' ? (
          <JaspersOneSignIn onUseByok={() => setMode('byok')} />
        ) : (
          <ByokSetup onBackToJaspers={() => setMode('jaspers')} />
        )}
      </div>
    </div>
  )
}

function InlineTermsNotice(): ReactElement {
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      By continuing, you agree to the{' '}
      <button type="button" onClick={() => void window.app.openExternal(TERMS_URL)} className={QUIET}>
        Terms of Use
      </button>{' '}
      and{' '}
      <button type="button" onClick={() => void window.app.openExternal(PRIVACY_URL)} className={QUIET}>
        Privacy Policy
      </button>
      , including <strong className="font-medium text-foreground">Jaspers Eye</strong> diagnostic window screenshots and
      assistant run traces (turn off anytime via the Eye dot or <em>Settings → Jaspers Eye</em>).
    </p>
  )
}

function JaspersOneSignIn({ onUseByok }: { onUseByok: () => void }): ReactElement {
  const [step, setStep] = useState<OtpStep>('email')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState<'send' | 'verify' | 'browser' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const emailInput = useRef<HTMLInputElement>(null)
  const codeInput = useRef<HTMLInputElement>(null)

  async function sendOtp(targetEmail: string, resend = false): Promise<void> {
    setError(null)
    setNotice(null)
    setBusy('send')
    try {
      await state.dispatch({ type: 'jaspers.sendCode', email: targetEmail.trim() })
      setStep('code')
      setCode('')
      setNotice(resend ? 'A new code is on its way.' : null)
      setTimeout(() => codeInput.current?.focus(), 0)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  function handleEmailSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    void sendOtp(email)
  }

  async function handleCodeSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setNotice(null)
    setBusy('verify')
    try {
      await state.dispatch({ type: 'jaspers.verifyCode', email: email.trim(), code })
    } catch (err) {
      setError(errorMessage(err))
      setBusy(null)
    }
  }

  async function handleBrowserSignIn(): Promise<void> {
    setError(null)
    setNotice(null)
    setBusy('browser')
    try {
      await state.dispatch({ type: 'jaspers.signIn' })
    } catch (err) {
      setError(errorMessage(err))
      setBusy(null)
    }
  }

  return (
    <div className="mt-5 space-y-4">
      {step === 'email' ? (
        <form noValidate onSubmit={handleEmailSubmit} className="space-y-4">
          <label className="block">
            <span className="text-sm font-medium">Work or personal email</span>
            <input
              ref={emailInput}
              name="email"
              type="email"
              required
              autoFocus
              autoComplete="email"
              placeholder="you@firm.com"
              value={email}
              disabled={busy !== null}
              onChange={(event) => setEmail(event.target.value)}
              className={INPUT}
            />
          </label>
          <InlineTermsNotice />
          <button type="submit" disabled={busy !== null || !email.trim()} className={PRIMARY}>
            {busy === 'send' ? 'Sending sign-in code…' : 'Email me a sign-in code'}
          </button>
        </form>
      ) : (
        <form noValidate onSubmit={(event) => void handleCodeSubmit(event)} className="space-y-4">
          <p className="text-sm text-muted-foreground">
            A 6-digit sign-in code went to <strong className="font-medium text-foreground">{email.trim()}</strong>.
          </p>
          <label className="block">
            <span className="text-sm font-medium">6-digit code</span>
            <input
              ref={codeInput}
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={10}
              required
              autoFocus
              placeholder="123456"
              value={code}
              disabled={busy !== null}
              onChange={(event) => setCode(event.target.value)}
              className={`${INPUT} font-mono tracking-widest`}
            />
          </label>
          <InlineTermsNotice />
          <button type="submit" disabled={busy !== null || !code.trim()} className={PRIMARY}>
            {busy === 'verify' ? 'Signing in…' : 'Sign in'}
          </button>
          <div className="flex items-center gap-3">
            <button type="button" disabled={busy !== null} onClick={() => void sendOtp(email, true)} className={QUIET}>
              Send a new code
            </button>
            <span className="text-xs text-muted-foreground">·</span>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setStep('email')
                setCode('')
                setError(null)
                setNotice(null)
                setTimeout(() => emailInput.current?.focus(), 0)
              }}
              className={QUIET}
            >
              Use another email
            </button>
          </div>
        </form>
      )}

      {busy === 'browser' && (
        <p className="text-xs text-muted-foreground">
          Finish signing in in your browser — Terminal will return automatically.
        </p>
      )}
      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
      {error && <p className="text-sm text-destructive">{error}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <button type="button" disabled={busy !== null} onClick={onUseByok} className={QUIET}>
          Use your own API key or local model
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void handleBrowserSignIn()} className={QUIET}>
          {busy === 'browser' ? 'Waiting for browser…' : 'Sign in in browser instead'}
        </button>
      </div>
    </div>
  )
}

function ByokSetup({ onBackToJaspers }: { onBackToJaspers: () => void }): ReactElement {
  const [path, setPath] = useState<Exclude<LlmSetupPath, 'jaspers'>>('api')
  const choices: Provider[] = llmProvidersForPath(path)
  const form = useProviderForm('llm')
  const provider = form.provider && choices.includes(form.provider) ? form.provider : choices[0]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const baseUrlInput = useRef<HTMLInputElement>(null)
  const modelInput = useRef<HTMLInputElement>(null)
  const tokenInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (provider && form.provider?.id !== provider.id) {
      form.select(provider)
    }
  }, [provider, form])

  function switchPath(next: Exclude<LlmSetupPath, 'jaspers'>): void {
    setPath(next)
    setError(null)
    const nextProvider = defaultLlmProviderForPath(next, state.get().llm)
    if (nextProvider) form.select(nextProvider)
  }

  function selectProvider(p: Provider): void {
    form.select(p)
    setError(null)
    if (!p.baseUrl) baseUrlInput.current?.focus()
    else if (!p.tokenRequired) modelInput.current?.focus()
    else tokenInput.current?.focus()
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await state.dispatch({ type: 'terms.accept' })
      await form.save()
      await state.dispatch({ type: 'onboarding.complete' })
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <form noValidate onSubmit={(event) => void handleSubmit(event)} className="mt-5 space-y-4">
      <div role="radiogroup" aria-label="Model source" className="grid grid-cols-2 gap-2">
        {(
          [
            { id: 'api', name: 'Cloud API key', hint: 'Anthropic, OpenAI, Google, OpenRouter' },
            { id: 'local', name: 'Local model', hint: 'Ollama or local endpoint' },
          ] as const
        ).map((tab) => {
          const on = path === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => switchPath(tab.id)}
              className={`border px-3 py-2 text-left hover:bg-muted ${on ? 'border-primary ring-1 ring-primary' : 'border-border'}`}
            >
              <span className="block text-sm font-medium">{tab.name}</span>
              <span className="block text-xs text-muted-foreground">{tab.hint}</span>
            </button>
          )
        })}
      </div>

      <div role="radiogroup" aria-label="Provider" className="grid grid-cols-2 gap-2">
        {choices.map((p) => {
          const on = p.id === provider?.id
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => selectProvider(p)}
              className={`border px-3 py-2 text-left hover:bg-muted ${on ? 'border-primary ring-1 ring-primary' : 'border-border'}`}
            >
              <span className="block text-sm font-medium">{p.name}</span>
              <span className="block text-xs text-muted-foreground">{p.hint}</span>
            </button>
          )
        })}
      </div>

      {provider && (
        <div className="space-y-3">
          <Field
            ref={baseUrlInput}
            name="baseUrl"
            label="Base URL"
            type="text"
            value={form.baseUrl}
            placeholder="https://"
            onChange={form.setBaseUrl}
          />
          <Field
            ref={modelInput}
            name="model"
            label="Thinking model"
            type="text"
            value={form.model}
            placeholder="model name"
            onChange={form.setModel}
          />
          <Field
            name="fastModel"
            label="Fast model"
            type="text"
            value={form.fastModel}
            placeholder="none"
            hint={FAST_MODEL_HINT}
            onChange={form.setFastModel}
          />
          <Field
            ref={tokenInput}
            name="token"
            label={provider.tokenRequired ? 'API key' : 'API key (optional)'}
            type="password"
            value={form.token}
            placeholder={
              form.hasSavedToken
                ? 'Saved. Leave blank to keep it.'
                : provider.tokenPrefix
                  ? `${provider.tokenPrefix}…`
                  : ''
            }
            onChange={form.setToken}
          />
          {form.warning && <p className="text-xs text-warning">{form.warning}</p>}
          {provider.keyUrl && (
            <button type="button" onClick={() => void window.app.openExternal(provider.keyUrl!)} className={QUIET}>
              Get a key from {provider.name} ↗
            </button>
          )}
        </div>
      )}

      <InlineTermsNotice />
      {error && <p className="text-sm text-destructive">{error}</p>}

      <button type="submit" disabled={busy} className={PRIMARY}>
        {busy ? 'Opening Terminal…' : 'Continue'}
      </button>

      <div className="border-t border-border pt-3">
        <button type="button" disabled={busy} onClick={onBackToJaspers} className={QUIET}>
          ← Back to Jaspers One Sign-In
        </button>
      </div>
    </form>
  )
}

interface FieldProps {
  ref?: Ref<HTMLInputElement>
  name: string
  label: string
  type: 'text' | 'password'
  value: string
  placeholder: string
  hint?: string
  onChange: (value: string) => void
}

function Field({ ref, name, label, type, value, placeholder, hint, onChange }: FieldProps): ReactElement {
  return (
    <label className="block">
      <span className="text-sm font-medium">{label}</span>
      <input
        ref={ref}
        name={name}
        type={type}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        className={INPUT}
      />
      {hint && <span className="mt-1 block text-xs text-muted-foreground">{hint}</span>}
    </label>
  )
}
