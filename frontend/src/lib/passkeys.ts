import { cache } from './cache';
import { t } from './i18n';

const API_BASE = '/api';

export interface PasskeyItem {
  id: string;
  label: string;
  created_at: number;
  last_used_at: number | null;
  linked?: boolean;
}

export function isPasskeySupported(): boolean {
  return typeof window !== 'undefined' && Boolean(window.PublicKeyCredential && navigator.credentials);
}

function b64uToBytes(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bytesToB64u(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sessionHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const sid = cache.getSessionId();
  if (sid && sid !== 'default') headers['X-Session-Id'] = sid;
  const unisport = localStorage.getItem('betterilias_unisport_session');
  if (unisport && /^[A-Za-z0-9_-]{43}$/.test(unisport)) headers['X-Unisport-Session'] = unisport;
  return headers;
}

export async function listPasskeys(): Promise<PasskeyItem[]> {
  const res = await fetch(`${API_BASE}/auth/passkeys`, {
    credentials: 'same-origin',
    headers: sessionHeaders(),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(t('passkeys.load_failed'));
  const data = await res.json();
  return Array.isArray(data.passkeys) ? data.passkeys : [];
}

export async function registerPasskey(label: string): Promise<{ passkey: PasskeyItem; linked: boolean }> {
  if (!isPasskeySupported()) throw new Error(t('passkeys.unsupported'));
  const optRes = await fetch(`${API_BASE}/auth/passkeys/register/options`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: sessionHeaders(),
    cache: 'no-store',
  });
  if (!optRes.ok) {
    const err = await optRes.json().catch(() => ({}));
    throw new Error(err.detail || t('passkeys.register_failed'));
  }
  const options = await optRes.json();
  const publicKey: PublicKeyCredentialCreationOptions = {
    ...options,
    challenge: b64uToBytes(options.challenge),
    user: { ...options.user, id: b64uToBytes(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((cred: { id: string; type: 'public-key' }) => ({
      ...cred,
      id: b64uToBytes(cred.id),
    })),
  };
  const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error(t('passkeys.register_failed'));
  const response = credential.response as AuthenticatorAttestationResponse;
  const payload = {
    label: label.trim() || 'Passkey',
    credential: {
      id: credential.id,
      response: {
        clientDataJSON: bytesToB64u(response.clientDataJSON),
        attestationObject: bytesToB64u(response.attestationObject),
        transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
      },
    },
  };
  const verifyRes = await fetch(`${API_BASE}/auth/passkeys/register/verify`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: sessionHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  if (!verifyRes.ok) {
    const err = await verifyRes.json().catch(() => ({}));
    throw new Error(err.detail || t('passkeys.register_failed'));
  }
  return verifyRes.json();
}

export async function deletePasskey(credentialId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/auth/passkeys/${encodeURIComponent(credentialId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: sessionHeaders(),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(t('passkeys.delete_failed'));
}

export async function loginWithPasskey(): Promise<{ session_id: string; unisport_session?: string; user_name?: string }> {
  if (!isPasskeySupported()) throw new Error(t('passkeys.unsupported'));
  const optRes = await fetch(`${API_BASE}/auth/passkeys/login/options`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (!optRes.ok) throw new Error(t('passkeys.login_failed'));
  const options = await optRes.json();
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...options,
    challenge: b64uToBytes(options.challenge),
  };
  const credential = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error(t('passkeys.login_failed'));
  const response = credential.response as AuthenticatorAssertionResponse;
  const verifyRes = await fetch(`${API_BASE}/auth/passkeys/login/verify`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      credential: {
        id: credential.id,
        response: {
          clientDataJSON: bytesToB64u(response.clientDataJSON),
          authenticatorData: bytesToB64u(response.authenticatorData),
          signature: bytesToB64u(response.signature),
        },
      },
    }),
    cache: 'no-store',
  });
  if (!verifyRes.ok) {
    const err = await verifyRes.json().catch(() => ({}));
    throw new Error(err.detail || t('passkeys.login_failed'));
  }
  const data = await verifyRes.json();
  localStorage.removeItem('betterilias_logout_paused');
  try { localStorage.removeItem('betterilias_ilias_source'); } catch { /* Optional storage */ }
  if (cache.getSessionId() !== data.session_id) cache.clearSessionContent();
  cache.setSessionId(data.session_id);
  if (typeof data.unisport_session === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.unisport_session)) {
    try {
      localStorage.setItem('betterilias_unisport_session', data.unisport_session);
      window.dispatchEvent(new Event('unisport-connection-changed'));
    } catch { /* Optional storage */ }
  }
  window.dispatchEvent(new Event('betterilias-passkey-logged-in'));
  return data;
}
