// Pure rules for WebAuthn / Passkey handling in the built-in browser (`core/browser` and the local
// browser window). Free of Node and DOM imports so classification, capability overrides, bounds
// placement, and account-selection rules run directly under Node's test runner.

import { clipBounds, type BrowserBounds } from './browser.ts'

export type WebAuthnRequestKind = 'get' | 'create'
export type WebAuthnRequestDisposition = 'ignore' | 'platform_only' | 'roaming_possible'
export type WebAuthnNoticePhase = 'waiting' | 'unsupported'

export interface WebAuthnNoticeState {
  phase: WebAuthnNoticePhase
  relyingPartyId: string
  kind: WebAuthnRequestKind
  pageUrl: string
}

export interface WebAuthnClientEvent {
  type: 'start' | 'unsupported' | 'end'
  id: string
  kind?: WebAuthnRequestKind
  relyingPartyId?: string
}

export interface WebAuthnAccountCandidate {
  credentialId: string
  name?: string
  displayName?: string
  userHandle?: string
}

export interface WebAuthnAccountChoice {
  credentialId: string
  label: string
}

export type WebAuthnAccountDecision =
  | { action: 'cancel' }
  | { action: 'select'; credentialId: string }
  | { action: 'prompt'; choices: WebAuthnAccountChoice[] }

export const WEBAUTHN_IPC_EVENT = 'browser:webauthn-event'
export const WEBAUTHN_IPC_CANCEL = 'browser:webauthn-cancel'

export const WEBAUTHN_NOTICE_WIDTH = 390
export const WEBAUTHN_NOTICE_HEIGHT = 124
export const WEBAUTHN_NOTICE_MARGIN = 12

const ROAMING_TRANSPORTS = new Set(['usb', 'nfc', 'ble', 'smart-card'])
const MAX_EVENT_ID_CHARS = 64
const MAX_RP_ID_CHARS = 128

/**
 * True on platforms where Electron lacks a native OS WebAuthn dialog for arbitrary third-party
 * websites (macOS and Linux). Windows uses the native Windows Hello WebAuthn sheet, so it stays
 * untouched.
 */
export function shouldManageBrowserWebAuthn(platform: string): boolean {
  return platform === 'darwin' || platform === 'linux'
}

/**
 * Classifies a `navigator.credentials.get()` or `.create()` call on platforms without a native
 * platform passkey sheet:
 * - `'ignore'`: non-WebAuthn credential calls (passwords, federated, identity) and silent
 *   `mediation: 'conditional'` autofill requests.
 * - `'platform_only'`: requests that cannot be satisfied by any roaming USB/NFC security key
 *   (e.g. `create` with `authenticatorAttachment: 'platform'`, or `get` whose `allowCredentials`
 *   all specify only `'internal'`/`'hybrid'` transports). Failing fast with `NotAllowedError`
 *   unlocks site fallback MFA instead of hanging forever.
 * - `'roaming_possible'`: requests that a plugged-in USB FIDO2 security key may satisfy; kept live
 *   with an interactive notice offering Cancel and Open in default browser.
 */
export function classifyWebAuthnOptions(kind: WebAuthnRequestKind, options: unknown): WebAuthnRequestDisposition {
  if (!isRecord(options)) return 'ignore'
  const publicKey = options['publicKey']
  if (!isRecord(publicKey)) return 'ignore'
  if (options['mediation'] === 'conditional') return 'ignore'

  if (kind === 'create') {
    const selection = publicKey['authenticatorSelection']
    if (isRecord(selection) && selection['authenticatorAttachment'] === 'platform') {
      return 'platform_only'
    }
    return 'roaming_possible'
  }

  const allowCredentials = publicKey['allowCredentials']
  if (Array.isArray(allowCredentials) && allowCredentials.length > 0) {
    let everyHasExplicitNonRoamingTransports = true
    for (const item of allowCredentials) {
      if (!isRecord(item)) {
        everyHasExplicitNonRoamingTransports = false
        break
      }
      const transports = item['transports']
      if (!Array.isArray(transports) || transports.length === 0) {
        everyHasExplicitNonRoamingTransports = false
        break
      }
      const hasRoaming = transports.some((t) => typeof t === 'string' && ROAMING_TRANSPORTS.has(t.trim().toLowerCase()))
      if (hasRoaming) {
        everyHasExplicitNonRoamingTransports = false
        break
      }
    }
    if (everyHasExplicitNonRoamingTransports) {
      return 'platform_only'
    }
  }

  return 'roaming_possible'
}

/** Extracts a safe display relying-party host label, falling back to `fallbackUrl`'s hostname. */
export function sanitizeRelyingPartyId(raw: unknown, fallbackUrl?: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, MAX_RP_ID_CHARS)
    if (cleaned && /^[a-z0-9.-]+$/i.test(cleaned)) {
      return cleaned
    }
  }
  if (typeof fallbackUrl === 'string' && fallbackUrl.trim()) {
    try {
      const host = new URL(fallbackUrl).hostname.trim()
      if (host) return host.slice(0, MAX_RP_ID_CHARS)
    } catch {
      // Ignore invalid fallback URLs.
    }
  }
  return 'this site'
}

/** Strictly validates an untrusted IPC event sent from the browser preload. */
export function parseWebAuthnClientEvent(raw: unknown): WebAuthnClientEvent | null {
  if (!isRecord(raw)) return null
  const type = raw['type']
  if (type !== 'start' && type !== 'unsupported' && type !== 'end') return null
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
  if (!id || id.length > MAX_EVENT_ID_CHARS) return null
  const rawKind = raw['kind']
  const kind: WebAuthnRequestKind | undefined = rawKind === 'get' || rawKind === 'create' ? rawKind : undefined
  const rawRp = raw['relyingPartyId']
  const relyingPartyId =
    typeof rawRp === 'string' && rawRp.trim()
      ? rawRp
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, MAX_RP_ID_CHARS)
      : undefined
  return {
    type,
    id,
    ...(kind ? { kind } : {}),
    ...(relyingPartyId ? { relyingPartyId } : {}),
  }
}

/** Decides how to respond to Electron's `select-webauthn-account` session event. */
export function selectWebAuthnAccountDecision(accounts: readonly WebAuthnAccountCandidate[]): WebAuthnAccountDecision {
  const valid = accounts.filter((a) => typeof a?.credentialId === 'string' && a.credentialId.length > 0)
  if (valid.length === 0) return { action: 'cancel' }
  if (valid.length === 1) return { action: 'select', credentialId: valid[0]!.credentialId }
  const seen = new Map<string, number>()
  const choices: WebAuthnAccountChoice[] = valid.map((account) => {
    const primary = (account.name || account.displayName || '').trim()
    const secondary =
      account.displayName && account.name && account.displayName !== account.name ? account.displayName.trim() : ''
    let base = primary || `${account.credentialId.slice(0, 12)}…`
    if (secondary) base = `${primary} (${secondary})`
    const count = (seen.get(base) ?? 0) + 1
    seen.set(base, count)
    const label = count > 1 ? `${base} (${account.credentialId.slice(0, 8)}…)` : base
    return { credentialId: account.credentialId, label }
  })
  return { action: 'prompt', choices }
}

/**
 * Computes window-coordinate bounds for the WebAuthn notice overlay anchored in the top-right
 * corner of a visible browser `WebContentsView`, clamped to both the browser view and viewport.
 */
export function webAuthnNoticeBounds(
  viewBounds: BrowserBounds,
  viewport: { width: number; height: number } | null,
): BrowserBounds | null {
  if (viewBounds.width <= 0 || viewBounds.height <= 0) return null
  const margin = viewBounds.width >= WEBAUTHN_NOTICE_WIDTH + WEBAUTHN_NOTICE_MARGIN * 2 ? WEBAUTHN_NOTICE_MARGIN : 6
  const width = Math.min(WEBAUTHN_NOTICE_WIDTH, Math.max(0, viewBounds.width - margin * 2))
  const height = Math.min(WEBAUTHN_NOTICE_HEIGHT, Math.max(0, viewBounds.height - margin * 2))
  if (width < 120 || height < 56) return null
  const raw: BrowserBounds = {
    x: Math.round(viewBounds.x + viewBounds.width - width - margin),
    y: Math.round(viewBounds.y + margin),
    width: Math.round(width),
    height: Math.round(height),
  }
  const clipped = viewport ? clipBounds(raw, viewport) : raw
  if (clipped.width < 120 || clipped.height < 56) return null
  return clipped
}

/**
 * Main-world script evaluated before page scripts on macOS/Linux so sites querying WebAuthn
 * capabilities do not see false-positive `hybridTransport: true` or
 * `passkeyPlatformAuthenticator: true` claims that Electron cannot fulfill.
 */
export function browserWebAuthnCapabilityScript(platform: string): string {
  if (!shouldManageBrowserWebAuthn(platform)) return ''
  return `(() => {
  try {
    const w = typeof window !== 'undefined' ? window : globalThis;
    const PKC = w.PublicKeyCredential;
    if (!PKC) return;
    const guard = Symbol.for('__jaspersWebAuthnCaps');
    if (PKC[guard]) return;
    try {
      Object.defineProperty(PKC, guard, { value: true, enumerable: false, configurable: false });
    } catch {
      return;
    }

    if (typeof PKC.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      try {
        Object.defineProperty(PKC, 'isUserVerifyingPlatformAuthenticatorAvailable', {
          value: function isUserVerifyingPlatformAuthenticatorAvailable() {
            return Promise.resolve(false);
          },
          writable: true,
          configurable: true,
        });
      } catch {}
    }

    if (typeof PKC.isConditionalMediationAvailable === 'function') {
      try {
        Object.defineProperty(PKC, 'isConditionalMediationAvailable', {
          value: function isConditionalMediationAvailable() {
            return Promise.resolve(false);
          },
          writable: true,
          configurable: true,
        });
      } catch {}
    }

    if (typeof PKC.getClientCapabilities === 'function') {
      const origCaps = PKC.getClientCapabilities.bind(PKC);
      try {
        Object.defineProperty(PKC, 'getClientCapabilities', {
          value: async function getClientCapabilities() {
            let caps = {};
            try {
              const res = await origCaps();
              if (res && typeof res === 'object') caps = { ...res };
            } catch {}
            return {
              ...caps,
              userVerifyingPlatformAuthenticator: false,
              passkeyPlatformAuthenticator: false,
              hybridTransport: false,
              conditionalGet: false,
              conditionalCreate: false,
            };
          },
          writable: true,
          configurable: true,
        });
      } catch {}
    }
  } catch {}
})()`
}

/**
 * Main-world script installed by the sandboxed browser preload on macOS/Linux. Ensures truthful
 * WebAuthn capability reporting and wraps `navigator.credentials.get/create` so:
 * - platform/hybrid-only requests fail fast with `NotAllowedError` instead of hanging forever,
 * - roaming-capable requests stay live for USB FIDO2 keys while reporting lifecycle events to main,
 * - clicking Cancel aborts Chromium's native request and rejects the page with `NotAllowedError`,
 * - non-WebAuthn and `mediation: 'conditional'` requests pass through untouched.
 */
export function browserWebAuthnScript(options: {
  platform: string
  eventName: string
  cancelEventName: string
}): string {
  if (!shouldManageBrowserWebAuthn(options.platform)) return ''
  const capsScript = browserWebAuthnCapabilityScript(options.platform)
  return `(() => {
  ${capsScript};
  try {
    const w = typeof window !== 'undefined' ? window : globalThis;
    const nav = w.navigator;
    const creds = nav && nav.credentials;
    if (!creds) return;
    const proto = (w.CredentialsContainer && w.CredentialsContainer.prototype) || Object.getPrototypeOf(creds);
    if (!proto) return;
    const guard = Symbol.for('__jaspersWebAuthnCreds');
    if (proto[guard]) return;
    try {
      Object.defineProperty(proto, guard, { value: true, enumerable: false, configurable: false });
    } catch {
      return;
    }

    const eventName = ${JSON.stringify(options.eventName)};
    const cancelEventName = ${JSON.stringify(options.cancelEventName)};
    const roamingTransports = new Set(['usb', 'nfc', 'ble', 'smart-card']);
    const activeCancels = new Map();
    let seq = 0;

    const emit = (payload) => {
      try {
        const json = JSON.stringify(payload);
        if (typeof w.InputEvent === 'function') {
          w.dispatchEvent(new w.InputEvent(eventName, { data: json }));
        } else if (typeof w.ErrorEvent === 'function') {
          w.dispatchEvent(new w.ErrorEvent(eventName, { message: json }));
        }
      } catch {}
    };

    const notAllowed = (message) => {
      if (typeof w.DOMException === 'function') {
        return new w.DOMException(message, 'NotAllowedError');
      }
      const err = new Error(message);
      err.name = 'NotAllowedError';
      return err;
    };

    const classify = (kind, options) => {
      if (!options || typeof options !== 'object') return 'ignore';
      const pk = options.publicKey;
      if (!pk || typeof pk !== 'object') return 'ignore';
      if (options.mediation === 'conditional') return 'ignore';
      if (kind === 'create') {
        const sel = pk.authenticatorSelection;
        if (sel && typeof sel === 'object' && sel.authenticatorAttachment === 'platform') {
          return 'platform_only';
        }
        return 'roaming_possible';
      }
      const allow = pk.allowCredentials;
      if (Array.isArray(allow) && allow.length > 0) {
        let allNonRoaming = true;
        for (const item of allow) {
          if (!item || typeof item !== 'object') {
            allNonRoaming = false;
            break;
          }
          const transports = item.transports;
          if (!Array.isArray(transports) || transports.length === 0) {
            allNonRoaming = false;
            break;
          }
          const hasRoaming = transports.some(
            (t) => typeof t === 'string' && roamingTransports.has(t.trim().toLowerCase()),
          );
          if (hasRoaming) {
            allNonRoaming = false;
            break;
          }
        }
        if (allNonRoaming) return 'platform_only';
      }
      return 'roaming_possible';
    };

    const relyingPartyOf = (kind, options) => {
      try {
        const pk = options && options.publicKey;
        if (kind === 'create') {
          const rpId = pk && pk.rp && typeof pk.rp.id === 'string' ? pk.rp.id.trim() : '';
          if (rpId) return rpId;
        } else {
          const rpId = pk && typeof pk.rpId === 'string' ? pk.rpId.trim() : '';
          if (rpId) return rpId;
        }
        return (w.location && w.location.hostname) || '';
      } catch {
        return '';
      }
    };

    w.addEventListener(cancelEventName, () => {
      const cancels = Array.from(activeCancels.values());
      for (const fn of cancels) {
        try { fn(); } catch {}
      }
    });

    const wrapMethod = (kind, orig) => {
      if (typeof orig !== 'function') return null;
      return function wrappedCredentialCall(options) {
        const disposition = classify(kind, options);
        if (disposition === 'ignore') {
          return orig.apply(this, arguments);
        }
        const id = String(++seq);
        const relyingPartyId = relyingPartyOf(kind, options);
        if (disposition === 'platform_only') {
          emit({ type: 'unsupported', id, kind, relyingPartyId });
          return Promise.reject(
            notAllowed('Platform passkeys are not available in this embedded browser.'),
          );
        }
        const pageSignal = options && options.signal;
        if (pageSignal && pageSignal.aborted) {
          return orig.apply(this, arguments);
        }
        if (typeof w.AbortController !== 'function') {
          emit({ type: 'start', id, kind, relyingPartyId });
          return Promise.resolve()
            .then(() => orig.apply(this, arguments))
            .finally(() => emit({ type: 'end', id, kind, relyingPartyId }));
        }
        const localAbort = new w.AbortController();
        let cancelledByUser = false;
        let onPageAbort = null;
        if (pageSignal && typeof pageSignal.addEventListener === 'function') {
          onPageAbort = () => {
            try { localAbort.abort(pageSignal.reason); } catch { localAbort.abort(); }
          };
          pageSignal.addEventListener('abort', onPageAbort, { once: true });
        }
        activeCancels.set(id, () => {
          cancelledByUser = true;
          try { localAbort.abort(); } catch {}
        });
        emit({ type: 'start', id, kind, relyingPartyId });
        const forwarded = Object.assign({}, options, {
          publicKey: options.publicKey,
          ...(options.mediation !== undefined ? { mediation: options.mediation } : {}),
          signal: localAbort.signal,
        });
        let settled = false;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          activeCancels.delete(id);
          if (pageSignal && onPageAbort && typeof pageSignal.removeEventListener === 'function') {
            try { pageSignal.removeEventListener('abort', onPageAbort); } catch {}
          }
          emit({ type: 'end', id, kind, relyingPartyId });
        };
        let promise;
        try {
          promise = orig.call(this, forwarded);
        } catch (err) {
          cleanup();
          throw err;
        }
        return Promise.resolve(promise).then(
          (result) => {
            cleanup();
            return result;
          },
          (err) => {
            cleanup();
            if (cancelledByUser) {
              throw notAllowed('The operation either timed out or was not allowed.');
            }
            throw err;
          },
        );
      };
    };

    if (typeof proto.get === 'function') {
      const wrappedGet = wrapMethod('get', proto.get);
      if (wrappedGet) {
        try {
          Object.defineProperty(wrappedGet, 'name', { value: 'get', configurable: true });
          Object.defineProperty(proto, 'get', { value: wrappedGet, writable: true, configurable: true });
        } catch {}
      }
    }

    if (typeof proto.create === 'function') {
      const wrappedCreate = wrapMethod('create', proto.create);
      if (wrappedCreate) {
        try {
          Object.defineProperty(wrappedCreate, 'name', { value: 'create', configurable: true });
          Object.defineProperty(proto, 'create', { value: wrappedCreate, writable: true, configurable: true });
        } catch {}
      }
    }
  } catch {}
})()`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
