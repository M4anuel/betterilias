// Generated from Safari-owned config.js, core.js, unibe.js and background.js. Do not edit.
// config.js
// Safari is an independent client. Packaging changes only these exact origins.
globalThis.SafariCompanionConfig = Object.freeze({
  serverUrl: 'https://betterilias.ch', frontendUrl: 'https://betterilias.ch'
});

;
// core.js
// Safari background logic. No Chrome worker loaders or popup-owned writes.
globalThis.SafariCompanion = (() => {
  const api = browser, config = SafariCompanionConfig;
  const KEY = 'safariCompanion', ILIAS = 'https://ilias.unibe.ch', ALARM = 'betterilias-safari-check';
  let flight;
  let writes = Promise.resolve();
  function origin(value, expected) {
    try { return new URL(value).origin === new URL(expected).origin; } catch { return false; }
  }
  function authCookie(name) {
    return typeof name === 'string' && !/[|{}\[\]]/.test(name) &&
      (name === 'PHPSESSID' || name === 'ilClientId' || name.startsWith('_shibsession_') || name.startsWith('il_'));
  }
  async function state() {
    const stored = await api.storage.local.get([KEY, 'autoSyncEnabled', 'language']);
    const value = stored[KEY];
    return { autoSyncEnabled: stored.autoSyncEnabled !== false, language: stored.language || (navigator.language?.toLowerCase().startsWith('de') ? 'de' : 'en'),
      status: 'unknown', revision: 0, ...value,
      ...(value?.serverUrl && value.serverUrl !== config.serverUrl ? { sessionId: null, fingerprint: null, status: 'unknown', lastSync: 0, lease: null, leaseUntil: 0, lastAttempt: 0, userName: '' } : {}),
      serverUrl: config.serverUrl };
  }
  async function patch(values, expected = {}) {
    const previous = writes;
    let release;
    writes = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const current = await state();
      if (Object.entries(expected).some(([key, value]) => current[key] !== value)) return null;
      const next = { ...current, ...(typeof values === 'function' ? values(current) : values) };
      await api.storage.local.set({ [KEY]: next }); return next;
    } finally { release(); }
  }
  function publicState(value) {
    return { status: value.status, autoSyncEnabled: value.autoSyncEnabled, language: value.language,
      userName: value.status === 'connected' ? value.userName || '' : '', lastSync: value.lastSync || 0,
      serverUrl: config.serverUrl, frontendUrl: config.frontendUrl, automaticAvailable: Boolean(api.tabs?.onUpdated) };
  }
  async function status(value, values = {}, expected = {}) {
    const result = await patch({ ...values, status: value }, expected);
    if (!result) return { ...publicState(await state()), superseded: true };
    try { await api.action?.setBadgeText?.({ text: value === 'error' ? '!' : '' }); } catch { /* optional on iOS */ }
    return publicState(result);
  }
  async function cookieStores() {
    // Safari keeps one cookie store per profile, and cookies.getAll without a
    // storeId reads only the first one. Read the profile of the focused tab, so
    // a popup in one profile never syncs another profile's ILIAS account.
    // Without a focused tab in any store, try each profile in order.
    let stores, active;
    try { stores = await api.cookies.getAllCookieStores?.(); } catch { stores = undefined; }
    if (!Array.isArray(stores) || stores.length < 2) return [undefined];
    try { [active] = await api.tabs.query({ active: true, lastFocusedWindow: true }); } catch { active = undefined; }
    const focused = active?.id == null ? undefined : stores.find(store => (store.tabIds || []).includes(active.id));
    return focused ? [focused.id] : stores.map(store => store.id);
  }
  function authCookies(found) {
    return Object.fromEntries(found.filter(cookie => {
      const domain = cookie.domain?.replace(/^\./, '');
      return cookie.value && authCookie(cookie.name) && (!domain || new URL(ILIAS).hostname === domain || new URL(ILIAS).hostname.endsWith('.' + domain));
    }).map(cookie => [cookie.name, cookie.value]));
  }
  async function cookies() {
    let selected = {};
    try {
      if (api.permissions?.contains && !await api.permissions.contains({ origins: [ILIAS + '/*', new URL(config.serverUrl).origin + '/*'] })) throw new Error('permission');
      for (const storeId of await cookieStores()) {
        selected = authCookies(await api.cookies.getAll(storeId === undefined ? { url: ILIAS + '/' } : { url: ILIAS + '/', storeId }));
        if (selected.PHPSESSID) break;
      }
    } catch { throw new Error('permission'); }
    if (!selected.ilClientId) selected.ilClientId = 'ilias3_unibe';
    return selected;
  }
  async function fingerprint(values) {
    const input = JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
  }
  async function request(path, body, headers = {}, timeoutMs = 20000) {
    const controller = new AbortController(); let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetch(config.serverUrl + path, { method: 'POST', credentials: 'omit', redirect: 'error',
            headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
          return { response, data: await response.json() };
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('error')); }, timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }
  async function currentCredential(sessionId) {
    try {
      const current = await state();
      return current.status === 'connected' && current.sessionId === sessionId &&
        current.fingerprint === await fingerprint(await cookies());
    } catch { return false; }
  }
  async function notify(sessionId, recover = false) {
    let tabs; try { tabs = await api.tabs.query({}); } catch { return false; }
    let delivered = true;
    for (const tab of tabs) {
      if (tab.id == null || !origin(tab.url, config.frontendUrl)) continue;
      if (!await currentCredential(sessionId)) return false;
      try {
        const reply = await api.tabs.sendMessage(tab.id, { type: 'BETTERILIAS_SESSION_SYNCED', sessionId });
        if (reply?.success) continue;
      } catch { /* A tab open before installation may have no content script. */ }
      if (!recover) continue;
      try {
        const { response, data } = await request('/api/auth/mobile-session', undefined, { 'X-Session-Id': sessionId });
        if (!response.ok || !data.handoff_token) throw new Error('handoff');
        if (!await currentCredential(sessionId)) return false;
        const target = new URL(tab.url);
        target.hash = new URLSearchParams({ connect: data.handoff_token }).toString();
        await api.tabs.update(tab.id, { url: target.href });
        await api.tabs.reload(tab.id);
      } catch { delivered = false; }
    }
    return delivered;
  }
  async function verify(force, retry = false) {
    const before = await state();
    if (!force && !before.autoSyncEnabled) return status('disabled');
    const now = Date.now();
    if (before.leaseUntil > now) return { ...publicState(before), status: 'busy' };
    const lease = crypto.randomUUID();
    if (!await patch({ lease, leaseUntil: now + 30000, lastAttempt: now }, { revision: before.revision })) return publicState(await state());
    const expected = { revision: before.revision, lease };
    let changed = false;
    try {
      const jar = await cookies();
      if (!jar.PHPSESSID) return await status('login', { fingerprint: null, lastSync: 0 }, expected);
      const stamp = await fingerprint(jar);
      // Read the current login before applying cooldown. A fast account switch
      // must never hand the previous user's cached session to the app.
      if (!force && !retry && before.attemptFingerprint === stamp && now - (before.lastAttempt || 0) < 15000) {
        if (before.status === 'connected' && before.sessionId) await notify(before.sessionId);
        return publicState(before);
      }
      if (!force && before.status === 'connected' && before.sessionId && before.fingerprint === stamp && now - before.lastSync < 300000) {
        await notify(before.sessionId); return publicState(before);
      }
      const checking = await status('checking', {}, expected);
      if (checking.superseded) return checking;
      if (!await patch({ attemptFingerprint: stamp }, expected)) return publicState(await state());
      const { response, data } = await request('/api/auth/sync', { cookies: jar, session_id: before.sessionId || null,
        source: 'safari_extension', user_agent: navigator.userAgent }, { 'Accept-Language': before.language });
      const live = await state();
      if (live.lease !== lease || live.revision !== before.revision || (!force && !live.autoSyncEnabled)) return { ...publicState(live), superseded: true };
      if (await fingerprint(await cookies()) !== stamp) {
        changed = true; await patch({ lastAttempt: 0, fingerprint: null });
      } else if (response.ok && data.success === true && data.authenticated === true && typeof data.session_id === 'string' && data.session_id) {
        const result = await status('connected', { sessionId: data.session_id, fingerprint: stamp, lastSync: Date.now(), userName: data.user_name || '' }, expected);
        if (result.superseded) return result;
        await notify(data.session_id); return result;
      } else if (response.status === 401 || response.status === 403 || (response.ok && data.authenticated === false)) {
        return await status('login', { fingerprint: null, lastSync: 0 }, expected);
      } else { return await status('error', { fingerprint: null, lastSync: 0 }, expected); }
    } catch (error) {
      const current = await state();
      if (current.revision !== before.revision) return await status(current.autoSyncEnabled ? 'unknown' : 'disabled');
      // Preserve credentials for retry but never advertise failed verification.
      return await status(error.message === 'permission' ? 'permission' : 'error', { fingerprint: null, lastSync: 0 }, expected);
    } finally {
      if ((await state()).lease === lease) await patch({ lease: null, leaseUntil: 0 });
    }
    if (changed && !retry) return verify(force, true);
    return status('unknown');
  }
  async function sync(force = false) {
    if (flight) return flight;
    flight = verify(force);
    try { return await flight; } finally { flight = undefined; }
  }
  async function preferences(values) {
    await patch(current => ({ autoSyncEnabled: typeof values.autoSyncEnabled === 'boolean' ? values.autoSyncEnabled : current.autoSyncEnabled,
      language: ['de', 'en'].includes(values.language) ? values.language : current.language, revision: current.revision + 1, lastAttempt: 0,
      status: values.autoSyncEnabled === false ? 'disabled' : 'unknown' }));
    return publicState(await state());
  }
  async function setLanguage(language) {
    // Language alone must not reset a verified status or invalidate pending work.
    if (['de', 'en'].includes(language)) await patch({ language });
    return publicState(await state());
  }
  async function forget() {
    // Logout: drop the cookie-mode credential and stop automatic restoration.
    await patch(current => ({ sessionId: null, fingerprint: null, attemptFingerprint: null, lastSync: 0, userName: '',
      status: 'login', revision: current.revision + 1 }));
  }
  async function openApp() {
    const checked = await sync(true);
    if (checked.status !== 'connected') return checked;
    const verified = await state();
    const { response, data } = await request('/api/auth/mobile-session', undefined, { 'X-Session-Id': verified.sessionId, 'Accept-Language': verified.language });
    if (!response.ok || typeof data.handoff_token !== 'string' || !data.handoff_token) return { ...checked, status: 'error' };
    if (!await currentCredential(verified.sessionId)) return { ...checked, status: 'unknown', userName: '' };
    const url = new URL(config.frontendUrl);
    url.hash = new URLSearchParams({ connect: data.handoff_token }).toString();
    await api.tabs.create({ url: url.href }); return checked;
  }
  async function manualSync() {
    const checked = await sync(true);
    if (checked.status !== 'connected') return checked;
    // Reload recovery is reserved for the explicit Sync action. Opening the app
    // or an automatic check must not reload an existing tab with an editor draft.
    return { ...checked, pageConnectionFailed: !await notify((await state()).sessionId, true) };
  }
  async function alarm() {
    try { if (api.alarms?.get && api.alarms?.create && !await api.alarms.get(ALARM)) await api.alarms.create(ALARM, { periodInMinutes: 5 }); }
    catch { /* Activity/manual sync remain available. */ }
  }
  return { config, ILIAS, ALARM, origin, authCookie, cookieStores, state, publicState, sync, manualSync, preferences, setLanguage, forget, openApp, alarm, request };
})();

;
// unibe.js
// Safari shared SWITCH/UniBE login. The server keeps the provider (offline)
// token; this worker stores only BetterIlias capabilities and display data.
globalThis.SafariUnibe = (() => {
  const api = browser, config = SafariCompanionConfig, companion = SafariCompanion;
  const ISSUER = 'https://login.eduid.ch', CALLBACK = 'ch.unibe.campusapp://campusapp.unibe.ch';
  const KEY = 'safariUnibe', PENDING = 'safariUnibePending';
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
  const isUnibe = value => typeof value === 'string' && value.slice(value.lastIndexOf('@') + 1).toLowerCase() === 'unibe.ch';
  const appTab = tab => companion.origin(tab?.url, config.frontendUrl);
  const pendingStore = () => api.storage.session || api.storage.local;

  async function record() {
    const value = (await api.storage.local.get(KEY))[KEY];
    return value?.server === config.serverUrl ? value : { server: config.serverUrl };
  }
  async function save(value) { await api.storage.local.set({ [KEY]: { ...value, server: config.serverUrl } }); }
  async function mode() { return (await api.storage.local.get('authMethod')).authMethod === 'legacy' ? 'legacy' : 'unibe'; }
  async function badge(error) { try { await api.action?.setBadgeText?.({ text: error ? '!' : '' }); } catch { /* optional on iOS */ } }
  function token() {
    return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }

  async function fetchJson(url, init, timeoutMs) {
    // Bound headers and body: a stalled response must not leave the popup checking.
    const controller = new AbortController(); let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetch(url, { ...init, signal: controller.signal });
          return { response, data: await response.json().catch(() => ({})) };
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('unreachable')); }, timeoutMs); })
      ]);
    } finally { clearTimeout(timer); }
  }
  async function call(value, path, method = 'GET', body, headers = {}) {
    let reply;
    try {
      reply = await fetchJson(config.serverUrl + '/api/auth/unibe' + path, {
        method, credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Accept-Language': (await companion.state()).language,
          ...(value.credential ? { 'X-Unisport-Session': value.credential } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      }, path.startsWith('/ilias-connection') ? 65000 : 20000);
    } catch { throw new Error('unreachable'); }
    if (!reply.response.ok) { const error = new Error('connection'); error.status = reply.response.status; throw error; }
    return reply.data;
  }

  async function context(value) {
    // Adopt the open app's login capability and nominated session so renewal
    // preserves its caches. Conflicting app tabs are never resolved by guessing.
    const contexts = [];
    for (const tab of await api.tabs.query({})) {
      if (tab.id == null || !appTab(tab)) continue;
      try {
        const result = await api.tabs.sendMessage(tab.id, { type: 'UNIBE_CONTEXT' });
        if (result && (valid(result.credential) || typeof result.sessionId === 'string')) contexts.push(result);
      } catch { /* A tab opened before installation has no receiver. */ }
    }
    const credentials = [...new Set(contexts.map(row => row.credential).filter(valid))];
    const sessions = [...new Set(contexts.map(row => row.sessionId).filter(Boolean))];
    if (credentials.length > 1 || sessions.length > 1) throw new Error('context');
    if (!value.loggedOut && credentials.length === 1 && credentials[0] !== value.credential) {
      value = { credential: credentials[0], active: false, previousSession: value.previousSession || value.sessionId };
    }
    if (!value.loggedOut && sessions.length === 1) value.previousSession = sessions[0];
    else if (!value.loggedOut && !value.previousSession && valid(value.sessionId)) value.previousSession = value.sessionId;
    if (!valid(value.credential)) value.credential = token();
    await save(value);
    return value;
  }
  function validCandidate(value, current) {
    const candidate = value?.candidate;
    if (!candidate || !valid(candidate.sessionId)) return null;
    if (!current || current.phase !== 'connected' || !current.scope || !current.affiliation) return null;
    return candidate.scope === current.scope && candidate.affiliation === current.affiliation ? candidate : null;
  }
  async function status(value) {
    const availability = await call({}, '/availability');
    if (typeof availability?.enabled !== 'boolean') throw new Error('connection');
    if (!availability.enabled) return { phase: 'unsupported' };
    const result = await call(value, '/connection');
    if (!['connected', 'disconnected', 'pending', 'exchanging'].includes(result?.phase)) throw new Error('connection');
    const candidate = validCandidate(value, result);
    if (value.candidate && !candidate) { value.candidate = null; await save(value); }
    const nominated = value.previousSession || value.sessionId;
    return { ...result, usage_retention_days: availability.usage_retention_days, ilias_connected: false,
      confirmation: Boolean(candidate && nominated && nominated !== candidate.sessionId),
      user_name: candidate?.userName || result.user_name || (value.scope === result.scope ? value.userName : null) || null };
  }
  async function notify(value) {
    if (!valid(value.sessionId) || !valid(value.credential)) return;
    for (const tab of await api.tabs.query({})) {
      if (tab.id == null || !appTab(tab)) continue;
      try { await api.tabs.sendMessage(tab.id, { type: 'UNIBE_SELECTED', credential: value.credential, sessionId: value.sessionId }); }
      catch { /* Reopening the app reads the stored selection. */ }
    }
  }
  async function connectIlias(value, current, renewOnly = false) {
    const nominated = value.previousSession || value.sessionId;
    const result = await call(value, renewOnly ? '/ilias-connection?renew_only=true' : '/ilias-connection', 'POST', undefined, {
      'X-Unisport-Scope': current.scope, 'X-Unisport-Affiliation': current.affiliation,
      ...(nominated ? { 'X-Session-Id': nominated } : {})
    });
    if (!result.authenticated || !valid(result.session_id)) throw new Error('connection');
    if (renewOnly && (!result.renewed || result.session_id !== value.sessionId)) throw new Error('context');
    const candidate = { sessionId: result.session_id, userName: result.user_name, scope: current.scope, affiliation: current.affiliation };
    value = { ...value, candidate };
    await save(value);
    return { value, confirmation: Boolean(nominated && nominated !== result.session_id && !result.renewed), user_name: result.user_name };
  }
  async function activate(value, current) {
    const candidate = validCandidate(value, current);
    if (!candidate) throw new Error('context');
    value = { ...value, ...candidate, previousSession: candidate.sessionId, candidate: null, active: true, loggedOut: false, renewalAttempted: false };
    await save(value);
    await api.storage.local.set({ authMethod: 'unibe' });
    await notify(value); await badge(false);
    return value;
  }
  async function refreshIlias(value, current) {
    // Verify the selected ILIAS session; renew it once from the server-held
    // SWITCH login when ILIAS expired. Never starts a provider login itself.
    const switchVerified = current.phase === 'connected' && !value.loggedOut;
    if (value.loggedOut || !value.active || !valid(value.sessionId) || value.candidate || value.previousSession !== value.sessionId) return current;
    if (switchVerified ? value.scope !== current.scope || value.affiliation !== current.affiliation : current.phase !== 'disconnected') return current;
    try {
      const { response, data } = await fetchJson(config.serverUrl + '/api/auth/status?verification=true', {
        credentials: 'omit', redirect: 'error', cache: 'no-store', headers: { 'X-Session-Id': value.sessionId } }, 35000);
      if (!response.ok) return current;
      if (data?.authenticated === true) {
        if (value.renewalAttempted) await save({ ...value, renewalAttempted: false });
        return { ...current, ilias_connected: true };
      }
      if (!switchVerified || data?.verification !== 'expired' || data.authenticated !== false || value.renewalAttempted) return current;
      value = { ...value, renewalAttempted: true }; await save(value);
      const renewed = await connectIlias(value, current, true);
      await activate(renewed.value, current);
      return { ...current, ilias_connected: true };
    } catch { return current; }
  }
  async function autoComplete(value, current) {
    // After a fresh SWITCH login, choose the unibe.ch affiliation and connect
    // ILIAS without waiting for the popup. A later explicit choice is kept.
    if (value.loggedOut || current.phase !== 'connected' || !current.scope || current.affiliation) return { value, status: current };
    if (value.autoAttemptedScope === current.scope) return { value, status: current };
    const choice = (current.affiliations || []).find(isUnibe);
    if (!choice) return { value, status: current };
    value = { ...value, autoAttemptedScope: current.scope, autoErrorScope: null, candidate: null };
    await save(value);
    try {
      await call(value, '/affiliation', 'PUT', { affiliation: choice }, { 'X-Unisport-Scope': current.scope });
      const updated = await status(value);
      if (updated.phase !== 'connected' || updated.scope !== current.scope || updated.affiliation !== choice) return { value, status: updated };
      const connected = await connectIlias(value, updated);
      value = connected.value;
      if (!connected.confirmation) {
        const verified = await status(value);
        if (verified.phase === 'connected' && verified.scope === updated.scope && verified.affiliation === updated.affiliation) value = await activate(value, verified);
      }
      return { value, status: await status(value) };
    } catch (error) {
      const latest = await record();
      if (!latest.loggedOut && latest.credential === value.credential) {
        value = { ...latest, autoAttemptedScope: current.scope, autoErrorScope: current.scope };
        await save(value);
      }
      throw error;
    }
  }

  function authorization(transaction, credential) {
    // Open only the official SWITCH authorize URL for this exact flow.
    const url = new URL(transaction.authorization_url), params = url.searchParams;
    if (url.origin !== ISSUER || url.pathname !== '/idp/profile/oidc/authorize' || url.hash || url.username || url.password
        || params.get('client_id') !== 'unibe-campusapp' || params.get('redirect_uri') !== CALLBACK
        || params.get('response_type') !== 'code' || params.get('response_mode') !== 'form_post'
        || params.get('code_challenge_method') !== 'S256' || !valid(params.get('code_challenge'))
        || params.get('state') !== transaction.state || !valid(transaction.state) || !valid(credential)
        || [...params.keys()].length !== new Set(params.keys()).size) throw new Error('connection');
    return url;
  }
  function callbackParameters(callback, state) {
    try {
      if (typeof callback !== 'string' || callback.length > 10000 || callback.split('?')[0] !== CALLBACK) return null;
      const url = new URL(callback), pairs = [...url.searchParams];
      if (url.hash || pairs.length > 16 || new Set(pairs.map(([key]) => key)).size !== pairs.length) return null;
      if (!state || url.searchParams.get('state') !== state) return null;
      if (url.searchParams.has('iss') && url.searchParams.get('iss') !== ISSUER + '/') return null;
      if (['access_token', 'id_token'].some(key => url.searchParams.has(key))) return null;
      return url.searchParams.get('code') || url.searchParams.has('error') ? callback : null;
    } catch { return null; }
  }
  async function pending() {
    const value = (await pendingStore().get(PENDING))[PENDING];
    return value && value.expires > Date.now() ? value : null;
  }
  async function cancelPending() {
    const value = (await pendingStore().get(PENDING))[PENDING];
    await pendingStore().remove(PENDING);
    if (value?.tab != null) { try { await api.tabs.remove(value.tab); } catch { /* already closed */ } }
  }
  async function login(value) {
    value = { ...value, loggedOut: false, candidate: null, autoAttemptedScope: null, autoErrorScope: null };
    const transaction = await call(value, '/start', 'POST');
    const url = authorization(transaction, value.credential);
    await save({ ...value, pendingState: transaction.state });
    await cancelPending();
    let owner;
    try { [owner] = await api.tabs.query({ active: true, lastFocusedWindow: true }); } catch { owner = undefined; }
    // Record the tab before it navigates, so its content script finds the flow.
    const tab = await api.tabs.create({ url: 'about:blank', active: true });
    await pendingStore().set({ [PENDING]: { tab: tab.id, owner: owner?.id ?? null, state: transaction.state,
      credential: value.credential, expires: Date.now() + 600000 } });
    await api.tabs.update(tab.id, { url: url.href });
    return { phase: 'pending' };
  }
  async function callback(tabId, url) {
    const flow = await pending();
    if (!flow || flow.tab !== tabId || !callbackParameters(url, flow.state)) return false;
    // The server consumes state atomically; an uncertain exchange is never retried.
    await pendingStore().remove(PENDING);
    let success = false;
    try {
      const { response } = await fetchJson(config.serverUrl + '/api/auth/unibe/complete', {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Unisport-Session': flow.credential },
        body: JSON.stringify({ callback: url }) }, 60000);
      success = response.ok;
    } catch { success = false; }
    if (success) {
      let value = await record();
      if (!value.loggedOut && value.credential === flow.credential && value.pendingState === flow.state) {
        try {
          value = await context(value);
          const current = await status(value);
          if (current.phase === 'connected' && !current.affiliation) await autoComplete(value, current);
        } catch { /* The popup shows the state and offers the choice. */ }
      }
      try { await api.tabs.remove(tabId); } catch { /* user closed it */ }
      if (flow.owner != null) { try { await api.tabs.update(flow.owner, { active: true }); } catch { /* closed */ } }
    }
    try { await api.runtime.sendMessage({ type: 'UNIBE_UPDATED' }); } catch { /* popup closed */ }
    return success;
  }

  async function clearCookies() {
    // End only the ILIAS browser session in the active profile and the app's
    // download cookie; SWITCH single sign-on stays untouched.
    for (const storeId of await companion.cookieStores()) {
      const scoped = storeId === undefined ? {} : { storeId };
      for (const [query, keep] of [
        [{ domain: 'ilias.unibe.ch' }, cookie => (cookie.domain || '').replace(/^\./, '') === 'ilias.unibe.ch' && companion.authCookie(cookie.name)],
        [{ url: new URL('/api/', config.serverUrl).href }, cookie => cookie.name === 'betterilias_session']
      ]) {
        let found = [];
        try { found = await api.cookies.getAll({ ...query, ...scoped }); } catch { found = []; }
        for (const cookie of found) {
          if (!keep(cookie)) continue;
          const host = (cookie.domain || '').replace(/^\./, '');
          try { await api.cookies.remove({ url: 'https://' + host + (cookie.path || '/'), name: cookie.name, ...(cookie.storeId ? { storeId: cookie.storeId } : scoped) }); }
          catch { /* best effort */ }
        }
      }
    }
  }
  async function logout(value, sessionId) {
    const legacy = await companion.state();
    const sid = sessionId || ((await mode()) === 'legacy' ? legacy.sessionId : null) || value.previousSession || value.sessionId;
    if (sessionId && value.previousSession && sessionId !== value.previousSession) throw new Error('context');
    // Pause restoration before any network wait: a failed remote logout must
    // never let automatic sync sign the user back in.
    await save({ ...value, active: false, loggedOut: true, candidate: null, pendingState: null });
    await companion.forget();
    let nativeConfirmed = true;
    if (typeof sid === 'string' && sid) {
      let result;
      try {
        result = await fetchJson(config.serverUrl + '/api/auth/logout', { method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
          headers: { 'X-Session-Id': sid, 'X-ILIAS-Logout': '1' } }, 20000);
      } catch { throw new Error('unreachable'); }
      if (!result.response.ok && result.response.status !== 401) throw new Error('connection');
      nativeConfirmed = result.data?.ilias_logout_confirmed !== false;
    }
    if (valid(value.credential)) await call(value, '/connection', 'DELETE');
    await cancelPending();
    await save({ loggedOut: true, active: false });
    await clearCookies();
    for (const tab of await api.tabs.query({})) {
      if (tab.id == null || !appTab(tab)) continue;
      try { await api.tabs.sendMessage(tab.id, { type: 'BETTERILIAS_LOGGED_OUT', sessionId: sid }); } catch { /* no receiver */ }
    }
    await badge(false);
    return { phase: 'disconnected', native_logout_confirmed: nativeConfirmed };
  }
  async function openApp() {
    const tab = (await api.tabs.query({})).find(appTab);
    if (tab?.id != null) await api.tabs.update(tab.id, { active: true });
    else await api.tabs.create({ url: config.frontendUrl });
    return { opened: true };
  }

  async function operate(message, source, sender) {
    let value = await record();
    if (source === 'eduid') {
      if (message.type === 'EDUID_CONTEXT') {
        const flow = await pending();
        return { state: flow && flow.tab === sender.tab?.id ? flow.state : null };
      }
      if (message.type === 'EDUID_CALLBACK') return { success: await callback(sender.tab?.id, message.callback) };
      throw new Error('message');
    }
    if (source === 'app') {
      if (message.type === 'UNIBE_LOGOUT') { value = await context(value); return await logout(value, message.sessionId); }
      if (message.type === 'UNIBE_OPEN_FROM_PAGE') {
        try { await api.action.openPopup(); return { opened: true }; } catch { return { opened: false }; }
      }
      throw new Error('message');
    }
    if (source !== 'popup') throw new Error('sender');
    if (message.type === 'UNIBE_LOGOUT') { value = await context(value); return await logout(value); }
    if (message.type === 'UNIBE_OPEN_APP') return await openApp();
    value = await context(value);
    if (message.type === 'UNIBE_STATUS') {
      let result;
      try { result = await status(value); } catch (error) { await badge(true); throw error; }
      if (result.phase === 'connected' && !result.affiliation && value.pendingState && value.autoAttemptedScope !== result.scope) {
        try { ({ value, status: result } = await autoComplete(value, result)); }
        catch { value = await record(); result = await status(value); }
      }
      result = await refreshIlias(value, result);
      await badge(false);
      return { ...result, ...(result.phase === 'connected' && result.scope && value.autoErrorScope === result.scope ? { auto_error: true } : {}) };
    }
    if (message.type === 'UNIBE_LOGIN') return await login(value);
    if (message.type === 'UNIBE_AFFILIATION') {
      if (typeof message.affiliation !== 'string' || !/^[a-f0-9]{64}$/.test(message.scope || '')) throw new Error('affiliation');
      await call(value, '/affiliation', 'PUT', { affiliation: message.affiliation }, { 'X-Unisport-Scope': message.scope });
      value = { ...value, candidate: null, autoAttemptedScope: message.scope, autoErrorScope: null };
      await save(value);
      return await status(value);
    }
    if (message.type === 'UNIBE_CONNECT') {
      const current = await status(value);
      if (current.phase !== 'connected' || !current.scope || !current.affiliation) throw new Error('affiliation');
      if (message.scope !== current.scope || message.affiliation !== current.affiliation) throw new Error('context');
      const connected = await connectIlias(value, current);
      return { confirmation: connected.confirmation, user_name: connected.user_name };
    }
    if (message.type === 'UNIBE_ACTIVATE') { value = await activate(value, await status(value)); return { connected: true, user_name: value.userName }; }
    if (message.type === 'UNIBE_CANCEL_CANDIDATE') { await save({ ...value, candidate: null }); return { cancelled: true }; }
    throw new Error('message');
  }
  let operations = Promise.resolve(); // Serialisation only; all state is persisted.
  function serial(task) {
    const action = operations.catch(() => {}).then(task);
    operations = action.then(() => {}, () => {});
    return action;
  }
  function handle(message, source, sender) {
    return serial(() => operate(message, source, sender)).then(data => ({ success: true, data }), error => ({ success: false,
      code: error.status >= 400 && error.status < 500 && message.type !== 'UNIBE_STATUS' ? 'rejected'
        : ['unreachable', 'context', 'affiliation'].includes(error.message) ? error.message : 'connection', status: error.status }));
  }
  async function pageConnection() {
    // The app asks on load. Only an active, verified SWITCH connection is shared.
    if ((await mode()) === 'legacy') return {};
    let value = await record();
    if (!value.active || value.loggedOut) return {};
    value = await context(value);
    if (!value.active || value.loggedOut) return {};
    try { await refreshIlias(value, await status(value)); } catch { await badge(true); }
    return valid(value.credential) && valid(value.sessionId) ? { credential: value.credential, sessionId: value.sessionId } : {};
  }
  const TYPES = ['UNIBE_STATUS', 'UNIBE_LOGIN', 'UNIBE_AFFILIATION', 'UNIBE_CONNECT', 'UNIBE_ACTIVATE', 'UNIBE_CANCEL_CANDIDATE',
    'UNIBE_LOGOUT', 'UNIBE_OPEN_APP', 'UNIBE_OPEN_FROM_PAGE', 'EDUID_CONTEXT', 'EDUID_CALLBACK'];
  return { TYPES, mode, handle, pageConnection: () => serial(pageConnection).catch(() => ({})), callbackParameters, authorization };
})();

;
// background.js
// Register synchronously on every Safari service-worker wakeup.
(() => {
  const companion = SafariCompanion, unibe = SafariUnibe;
  // Browser-cookie sync is the deprecated mode; the default SWITCH login never
  // reads ILIAS cookies, so automatic checks run only in cookie mode.
  const run = async () => {
    try { if (await unibe.mode() === 'legacy') await companion.sync(false); } catch { /* Retry from popup/next activity. */ }
  };
  function trusted(sender) {
    if (sender?.id !== browser.runtime.id) return false;
    if (sender.tab) {
      if (sender.frameId != null && sender.frameId !== 0) return false;
      const url = sender.url || sender.tab.url;
      return companion.origin(url, companion.config.frontendUrl) ? 'app'
        : companion.origin(url, companion.ILIAS) ? 'ilias'
        : companion.origin(url, 'https://login.eduid.ch') ? 'eduid' : false;
    }
    return sender.url?.split(/[?#]/)[0] === browser.runtime.getURL('popup.html') ? 'popup' : false;
  }
  const ALLOWED = {
    popup: ['SAFARI_GET_STATUS', 'SAFARI_SYNC', 'SAFARI_CHECK', 'SAFARI_PREFERENCES', 'SAFARI_LANGUAGE', 'SAFARI_MODE',
      'SAFARI_OPEN_APP', 'SAFARI_LOGIN', ...unibe.TYPES.filter(type => !type.startsWith('EDUID_') && type !== 'UNIBE_OPEN_FROM_PAGE')],
    app: ['SAFARI_PAGE_READY', 'UNIBE_LOGOUT', 'UNIBE_OPEN_FROM_PAGE'],
    ilias: ['SAFARI_PAGE_READY'],
    eduid: ['EDUID_CONTEXT', 'EDUID_CALLBACK']
  };
  browser.runtime.onMessage.addListener((message, sender, reply) => {
    const source = trusted(sender);
    if (!source || !message || typeof message.type !== 'string' || !ALLOWED[source].includes(message.type)) return false;
    const type = message.type;
    const respond = async () => {
      if (unibe.TYPES.includes(type)) return unibe.handle(message, source, sender);
      try {
        if (type === 'SAFARI_GET_STATUS') return { ...companion.publicState(await companion.state()), authMethod: await unibe.mode() };
        if (type === 'SAFARI_SYNC') return await companion.manualSync();
        if (type === 'SAFARI_CHECK') return await companion.sync(false);
        if (type === 'SAFARI_LANGUAGE') return await companion.setLanguage(message.language);
        if (type === 'SAFARI_MODE') {
          const authMethod = message.authMethod === 'legacy' ? 'legacy' : 'unibe';
          await browser.storage.local.set({ authMethod });
          return { authMethod };
        }
        if (type === 'SAFARI_PREFERENCES') {
          const updated = await companion.preferences(message);
          return updated.autoSyncEnabled ? await companion.sync(false) : updated;
        }
        if (type === 'SAFARI_OPEN_APP') return await companion.openApp();
        if (type === 'SAFARI_LOGIN') { await browser.tabs.create({ url: companion.ILIAS + '/' }); return { status: 'login' }; }
        if (type === 'SAFARI_PAGE_READY') {
          if (await unibe.mode() !== 'legacy') {
            // SWITCH mode: ILIAS pages wake nothing; the app gets the verified selection.
            return source === 'app' ? { status: 'unibe', ...await unibe.pageConnection() } : { status: 'unibe' };
          }
          const result = await companion.sync(false), stored = await companion.state();
          return source === 'app' && result.status === 'connected' ? { ...result, sessionId: stored.sessionId } : { status: result.status };
        }
        return { status: 'error' };
      } catch { return { status: 'error' }; }
    };
    void (async () => reply(await respond()))(); return true;
  });
  browser.tabs?.onUpdated?.addListener((_, change, tab) => {
    if (change.status === 'complete' && (companion.origin(tab.url, companion.ILIAS) || companion.origin(tab.url, companion.config.frontendUrl))) void run();
  });
  browser.tabs?.onActivated?.addListener(async info => {
    try { const tab = await browser.tabs.get(info.tabId);
      if (companion.origin(tab.url, companion.ILIAS) || companion.origin(tab.url, companion.config.frontendUrl)) await run();
    } catch { /* Closed/restricted tab. */ }
  });
  browser.alarms?.onAlarm?.addListener(event => { if (event.name === companion.ALARM) void run(); });
  browser.runtime.onInstalled?.addListener(async () => {
    await browser.storage.local.remove?.(['lastSyncSignature', 'syncLeaseUntil', 'syncPending']); await companion.alarm();
  });
  browser.runtime.onStartup?.addListener(async () => { await companion.alarm(); await run(); });
  void companion.alarm();
})();

