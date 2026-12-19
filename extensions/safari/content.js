// Deliver credentials only to this package's exact app origin, never subframes.
// Uses the same page storage keys and events as the Chrome/Firefox Companion.
(() => {
  if (window.top !== window || window.location.origin !== new URL(SafariCompanionConfig.frontendUrl).origin) return;
  const storage = window.localStorage;
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
  let generation = 0;
  const mark = () => { if (document.documentElement?.dataset) document.documentElement.dataset.betteriliasCompanion = '1'; };
  mark(); document.addEventListener('DOMContentLoaded', mark, { once: true });

  function synced(detail) {
    window.postMessage({ type: 'BETTERILIAS_SESSION_SYNCED', sessionId: detail.sessionId }, window.location.origin);
    document.dispatchEvent(new CustomEvent('BETTERILIAS_SESSION_SYNCED', { detail }));
  }
  function applyCookieSession(sessionId) {
    // Deprecated browser-cookie mode: an explicit sync switches the app back to cookies.
    if (typeof sessionId !== 'string' || !sessionId) return;
    try {
      for (const key of ['betterilias_logout_paused', 'betterilias_ilias_source']) storage.removeItem(key);
      storage.setItem('betterilias_session_id', sessionId);
    } catch { return; }
    synced({ sessionId });
  }
  function applyUnibe(message) {
    if (!valid(message?.credential) || !valid(message?.sessionId)) return;
    try {
      storage.removeItem('betterilias_logout_paused');
      storage.setItem('betterilias_unisport_session', message.credential);
      storage.setItem('betterilias_ilias_source', 'unisport');
      // Persist before React initialises; keep the old cache owner so the app
      // clears a genuinely different account's data.
      storage.setItem('betterilias_session_id', message.sessionId);
      storage.setItem('betterilias_unibe_selected_session', message.sessionId);
    } catch { return; }
    synced({ sessionId: message.sessionId, source: 'unisport' });
    window.postMessage({ type: 'UNIBE_CONNECTION_SELECTED' }, window.location.origin);
  }
  function loggedOut(sessionId) {
    const current = storage.getItem('betterilias_session_id');
    if (sessionId && current && sessionId !== current) return false;
    storage.setItem('betterilias_logout_paused', '1');
    for (const key of ['betterilias_unisport_session', 'betterilias_ilias_source', 'betterilias_unibe_selected_session']) storage.removeItem(key);
    document.dispatchEvent(new CustomEvent('BETTERILIAS_LOGGED_OUT'));
    return true;
  }

  browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender?.id !== browser.runtime.id) return false;
    if (message?.type === 'BETTERILIAS_SESSION_SYNCED') { applyCookieSession(message.sessionId); reply({ success: true }); }
    else if (message?.type === 'UNIBE_SELECTED') { applyUnibe(message); reply({ success: true }); }
    else if (message?.type === 'BETTERILIAS_LOGGED_OUT') { ++generation; reply({ success: loggedOut(message.sessionId) }); }
    else if (message?.type === 'UNIBE_CONTEXT') {
      const selected = storage.getItem('betterilias_unibe_selected_session');
      const owner = storage.getItem('betterilias_cache_owner'), active = storage.getItem('betterilias_session_id');
      reply({ credential: storage.getItem('betterilias_unisport_session'),
        sessionId: selected || (storage.getItem('betterilias_ilias_source') === 'unisport' ? owner || active : active || owner) });
    }
    return false;
  });

  // The app may ask the Companion to log out or to open its popup. UniSport
  // participant lists are not offered in Safari; answer them at once.
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (typeof message?.type !== 'string' || typeof message.requestId !== 'string' || message.requestId.length > 80) return;
    const forward = ['UNIBE_LOGOUT', 'UNIBE_OPEN_FROM_PAGE'].includes(message.type);
    if (!forward && !message.type.startsWith('UNISPORT_')) return;
    if (message.type === 'UNISPORT_REPLY' || message.type === 'UNISPORT_FINISHED') return;
    void (async () => {
      let result;
      if (forward) {
        try { result = await browser.runtime.sendMessage({ type: message.type, ...(message.type === 'UNIBE_LOGOUT' && typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}) }); }
        catch { result = undefined; }
      }
      window.postMessage({ type: 'UNISPORT_REPLY', requestId: message.requestId, success: result?.success === true,
        ...(message.type === 'UNIBE_LOGOUT' ? { data: result?.data, code: result?.code } : {}) }, window.location.origin);
    })();
  });

  window.postMessage({ type: 'BETTERILIAS_EXTENSION_INSTALLED', version: browser.runtime.getManifest().version }, window.location.origin);
  void (async () => {
    const started = generation;
    try {
      const result = await browser.runtime.sendMessage({ type: 'SAFARI_PAGE_READY' });
      if (started !== generation) return;
      if (result?.status === 'unibe') { if (result.sessionId) applyUnibe(result); }
      else if (result?.status === 'connected') applyCookieSession(result.sessionId);
    } catch { /* The popup remains available after suspension. */ }
  })();
})();
