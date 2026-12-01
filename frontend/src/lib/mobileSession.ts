import { t } from './i18n';
import { cache } from './cache';

export function mobileAppUrl(address: string): URL {
  let url: URL;
  try { url = new URL(address.trim()); }
  catch { throw new Error(t("Bitte gib die vollständige BetterIlias-Adresse mit http:// oder https:// ein.")); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error(t('Bitte verwende eine BetterIlias-Adresse mit http:// oder https://.'));
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || /^127\./.test(hostname)
      || ['0.0.0.0', '[::1]', '[::]'].includes(hostname)) {
    throw new Error(t("Diese Adresse ist nur am Desktop erreichbar. Verwende die WLAN- oder öffentliche Adresse deiner BetterIlias-Installation."));
  }
  url.search = '';
  url.hash = '';
  if (url.toString().length > 1024) throw new Error(t("Diese Adresse ist zu lang für den QR-Code. Verwende die Startadresse von BetterIlias."));
  return url;
}

export function mobileSessionUrl(address: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(sessionId) || sessionId === 'default') throw new Error(t("Diese Sitzung hat keinen gültigen Verbindungsschlüssel. Bitte synchronisiere sie erneut."));
  const url = mobileAppUrl(address);
  url.hash = new URLSearchParams({ connect: sessionId }).toString();
  return url.toString();
}

// Scrub URL credentials synchronously, then exchange the one-use code before React starts.
export async function importSessionFromUrl() {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const token = fragment.get('connect');
  const legacy = fragment.has('session_id') || url.searchParams.has('session_id');
  if (!token && !legacy) return;
  fragment.delete('connect');
  fragment.delete('session_id');
  url.searchParams.delete('session_id');
  url.hash = fragment.toString();
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  if (!token) throw new Error(t('auth.handoff_expired'));
  const response = await fetch('/api/auth/claim', {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }), cache: 'no-store',
  });
  if (!response.ok) throw new Error(t('auth.handoff_expired'));
  const data = await response.json();
  if (!/^[a-zA-Z0-9_-]{1,256}$/.test(data.session_id) || data.session_id === 'default') throw new Error(t('auth.handoff_expired'));
  // A successfully claimed connection is another explicit source selection.
  try { localStorage.removeItem('betterilias_ilias_source'); } catch { /* Storage is optional. */ }
  localStorage.removeItem('betterilias_logout_paused');
  if (cache.getSessionId() !== data.session_id) cache.clearSessionContent();
  cache.setSessionId(data.session_id);
  if (typeof data.unisport_session === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.unisport_session)) {
    try {
      localStorage.setItem('betterilias_unisport_session', data.unisport_session);
      window.dispatchEvent(new Event('unisport-connection-changed'));
    } catch { /* Storage is optional. */ }
  }
}
