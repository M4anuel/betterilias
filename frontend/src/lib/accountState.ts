import { useSyncExternalStore } from 'react';
import type { AuthStatus } from '../types';

/**
 * BetterIlias has two independent sign-ins:
 * - the ILIAS session (cookies held by the backend), required for course content;
 * - the UniBE/SWITCH login (from a Passkey or the UniBE exchange), which can renew
 *   an expired ILIAS session without the browser extension.
 */
export type AccountState = 'checking' | 'full' | 'ilias' | 'identity' | 'signed_out';

const CREDENTIAL = 'betterilias_unisport_session';
const listeners = new Set<() => void>();
let active = false;
let generation = 0;

function credential(): string | null {
  try {
    if (localStorage.getItem('betterilias_logout_paused') === '1') return null;
    const value = localStorage.getItem(CREDENTIAL);
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function publish(next: boolean) {
  if (next === active) return;
  active = next;
  listeners.forEach(listener => listener());
}

/**
 * Re-read the stored credential. `verify` confirms it with the server, which
 * contacts the identity provider, so callers use it only when the result
 * changes what is shown (ILIAS signed out).
 */
export async function refreshUnibeLogin(verify = false): Promise<boolean> {
  const current = ++generation;
  const value = credential();
  publish(Boolean(value));
  if (!value || !verify) return Boolean(value);
  try {
    const response = await fetch('/api/auth/unibe/connection', {
      credentials: 'omit', headers: { 'X-Unisport-Session': value }, cache: 'no-store',
    });
    if (current !== generation) return active;
    // Keep the login on temporary provider or network failures.
    if (response.ok) {
      const data = await response.json().catch(() => null);
      if (data?.phase && data.phase !== 'connected') publish(false);
    } else if (response.status === 401 || response.status === 404) {
      publish(false);
    }
  } catch { /* Offline: keep the optimistic state. */ }
  return active;
}

if (typeof window !== 'undefined') {
  active = Boolean(credential());
  const refresh = () => { void refreshUnibeLogin(); };
  for (const event of ['unisport-connection-changed', 'betterilias-logged-out', 'betterilias-passkey-logged-in']) {
    window.addEventListener(event, refresh);
  }
  window.addEventListener('storage', event => { if (!event.key || event.key === CREDENTIAL) refresh(); });
}

export function useUnibeLogin(): boolean {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => active);
}

export function accountState(auth: AuthStatus | null, unibeLogin: boolean): AccountState {
  if (!auth) return 'checking';
  if (auth.authenticated) return unibeLogin ? 'full' : 'ilias';
  return unibeLogin ? 'identity' : 'signed_out';
}
