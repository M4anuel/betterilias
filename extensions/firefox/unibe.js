// Shared UniBE login controller. Provider tokens never enter extension storage.
(() => {
  const api = typeof browser !== 'undefined' ? browser : chrome;
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
  const isUnibeAffiliation = value => typeof value === 'string' && value.slice(value.lastIndexOf('@') + 1).toLowerCase() === 'unibe.ch';
  let operations = Promise.resolve(); // Serialization only; all connection state is persisted.

  async function instance() {
    const settings = await api.storage.local.get(['serverUrl', 'frontendUrl', 'language', 'authMethod']);
    const backend = new URL(settings.serverUrl || 'http://localhost:8000');
    const frontend = new URL(settings.frontendUrl || 'http://localhost:5173');
    for (const url of [backend, frontend]) {
      if (!(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
          || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('configuration');
    }
    const scope = backend.origin + '\n' + frontend.origin;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
    const key = 'unibe.connection.' + [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, '0')).join('');
    return { backend: backend.origin, frontend: frontend.origin, key, settings };
  }
  async function record(config) { return (await api.storage.local.get(config.key))[config.key] || {}; }
  async function save(config, value) { await api.storage.local.set({ [config.key]: value }); }
  async function call(config, value, path, method = 'GET', body, headers = {}) {
    let reply;
    try { reply = await globalThis.BetterIliasRequest(config.backend + '/api/auth/unibe' + path, {
      method, credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Accept-Language': config.settings.language || 'de',
        ...(value.credential ? { 'X-Unisport-Session': value.credential } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, 'connection', path.startsWith('/ilias-connection') ? 65000 : 20000); }
    catch (_) { throw new Error('unreachable'); }
    const { response, data: result } = reply;
    if (!response.ok) { const error=new Error('connection');error.status=response.status;throw error; }
    return result;
  }
  async function context(config, value) {
    // Read only configured top-level app tabs. Conflicting contexts are never
    // resolved by selecting a default/latest user.
    const contexts = [];
    for (const tab of await api.tabs.query({})) {
      try {
        if (![config.frontend, config.backend].includes(new URL(tab.url).origin)) continue;
        const result = await api.tabs.sendMessage(tab.id, { type: 'UNIBE_CONTEXT' });
        if (result && (valid(result.credential) || typeof result.sessionId === 'string')) contexts.push(result);
      } catch (_) {}
    }
    const credentials = [...new Set(contexts.map(row => row.credential).filter(valid))];
    const sessions = [...new Set(contexts.map(row => row.sessionId).filter(Boolean))];
    if (credentials.length > 1 || sessions.length > 1) throw new Error('context');
    if (!value.loggedOut && credentials.length === 1 && credentials[0] !== value.credential) {
      value = { credential: credentials[0], active: false, previousSession: value.previousSession || value.sessionId };
    }
    if (!value.loggedOut && sessions.length === 1) value.previousSession = sessions[0];
    else if (!value.loggedOut && !value.previousSession && valid(value.sessionId)) value.previousSession = value.sessionId;
    if (!value.credential) value.credential = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    await save(config, value);
    return value;
  }
  function validCandidate(value, current) {
    const candidate = value?.candidate;
    if (!candidate || !valid(candidate.sessionId)) return null;
    if (!current || current.phase !== 'connected' || !current.scope || !current.affiliation) return null;
    if (candidate.scope !== current.scope || candidate.affiliation !== current.affiliation) return null;
    return candidate;
  }
  async function status(config, value) {
    const availability = await call(config, {}, '/availability');
    if (typeof availability?.enabled !== 'boolean') throw new Error('connection');
    if (!availability.enabled) return { phase: 'unsupported' };
    const result = await call(config, value, '/connection');
    if (!['connected','disconnected','pending','exchanging'].includes(result?.phase)) throw new Error('connection');
    const candidate = validCandidate(value, result);
    if (value.candidate && !candidate) {
      value = { ...value, candidate: null };
      await save(config, value);
    }
    const nominated = value.previousSession || value.sessionId;
    const confirmation = Boolean(candidate && nominated && nominated !== candidate.sessionId);
    return { ...result, usage_retention_days: availability.usage_retention_days,
      ilias_connected: false,
      confirmation,
      user_name: (candidate?.userName || result.user_name || (value.scope === result.scope ? value.userName : null) || null) };
  }
  async function notify(config, value) {
    if (!valid(value.sessionId) || !valid(value.credential)) return;
    for (const tab of await api.tabs.query({})) {
      try {
        if (![config.frontend, config.backend].includes(new URL(tab.url).origin)) continue;
        await api.tabs.sendMessage(tab.id, { type: 'UNIBE_SELECTED', credential: value.credential, sessionId: value.sessionId });
      } catch (_) { /* Reopening the app will use the stored explicit selection. */ }
    }
  }
  async function connectIlias(config, value, current, renewOnly = false) {
    const nominated = value.previousSession || value.sessionId;
    const path = renewOnly ? '/ilias-connection?renew_only=true' : '/ilias-connection';
    const result = await call(config, value, path, 'POST', undefined, {
      'X-Unisport-Scope': current.scope, 'X-Unisport-Affiliation': current.affiliation,
      ...(nominated ? { 'X-Session-Id': nominated } : {}),
    });
    if (!result.authenticated || !valid(result.session_id)) throw new Error('connection');
    if (renewOnly && (!result.renewed || result.session_id !== value.sessionId)) throw new Error('context');
    const candidate = { sessionId: result.session_id, userName: result.user_name, scope: current.scope, affiliation: current.affiliation };
    const confirmation = Boolean(nominated && nominated !== result.session_id && !result.renewed);
    value = { ...value, candidate };
    await save(config, value);
    return { value, candidate, confirmation, user_name: result.user_name };
  }
  async function activateCandidate(config, value, current) {
    const candidate = validCandidate(value, current);
    if (!candidate) throw new Error('context');
    value = { ...value, ...candidate, previousSession: candidate.sessionId, candidate: null, active: true, loggedOut: false, renewalAttempted: false };
    await save(config, value);
    await api.storage.local.set({ authMethod: 'unibe', logoutPaused: false });
    await notify(config, value);
    await globalThis.BetterIliasToolbar?.setStatus('synced');
    return value;
  }
  async function refreshIlias(config, value, current) {
    const switchVerified = current.phase === 'connected' && !value.loggedOut;
    await globalThis.BetterIliasToolbar?.setStatus(switchVerified ? 'switch_verified'
      : ['pending', 'exchanging'].includes(current.phase) ? 'checking' : 'unauthenticated');
    if (value.loggedOut || !value.active || !valid(value.sessionId) || value.candidate
        || value.previousSession !== value.sessionId) return current;
    if (switchVerified ? value.scope !== current.scope || value.affiliation !== current.affiliation
      : current.phase !== 'disconnected') return current;

    try {
      const { response, data } = await globalThis.BetterIliasRequest(config.backend + '/api/auth/status?verification=true', {
        credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: { 'X-Session-Id': value.sessionId },
      }, 'connection', 35000);
      if (!response.ok) return current;
      if (data?.authenticated === true) {
        if (value.renewalAttempted) await save(config, { ...value, renewalAttempted: false });
        await globalThis.BetterIliasToolbar?.setStatus('synced');
        return { ...current, ilias_connected: true };
      }
      if (!switchVerified || data?.verification !== 'expired' || data.authenticated !== false || value.renewalAttempted) return current;
      value = { ...value, renewalAttempted: true };
      await save(config, value);
      const renewed = await connectIlias(config, value, current, true);
      await activateCandidate(config, renewed.value, current);
      return { ...current, ilias_connected: true };
    } catch (_) {
      return current;
    }
  }
  async function autoCompleteUnibe(config, value, current) {
    if (value.loggedOut || current.phase !== 'connected' || !current.scope || current.affiliation) return { value, status: current };
    if (value.autoAttemptedScope === current.scope) return { value, status: current };
    const unibeChoice = (current.affiliations || []).find(isUnibeAffiliation);
    if (!unibeChoice) return { value, status: current };
    value = { ...value, autoAttemptedScope: current.scope, autoErrorScope: null, candidate: null };
    await save(config, value);
    try {
      await call(config, value, '/affiliation', 'PUT', { affiliation: unibeChoice }, { 'X-Unisport-Scope': current.scope });
      const updated = await status(config, value);
      if (updated.phase !== 'connected' || updated.scope !== current.scope || updated.affiliation !== unibeChoice) return { value, status: updated };
      const connected = await connectIlias(config, value, updated);
      value = connected.value;
      if (!connected.confirmation) {
        const verified = await status(config, value);
        if (verified.phase === 'connected' && verified.scope === updated.scope && verified.affiliation === updated.affiliation) {
          value = await activateCandidate(config, value, verified);
        }
      }
      return { value, status: await status(config, value) };
    } catch (error) {
      const latest = await record(config);
      if (!latest.loggedOut && latest.credential === value.credential) {
        value = { ...latest, autoAttemptedScope: current.scope, autoErrorScope: current.scope };
        await save(config, value);
      }
      throw error;
    }
  }
  async function operate(message, sender) {
    const config = await instance();
    globalThis.BetterIliasI18n?.setLanguage(config.settings.language || 'de');
    let value = await record(config);
    if (message.type === 'UNIBE_PAGE_CONNECTION') {
      if (!await globalThis.BetterIliasUnisportPage(sender) || config.settings.authMethod === 'legacy' || !value.active) return {};
      value = await context(config, value);
      if (!value.active || value.loggedOut) return {};
      try { await refreshIlias(config, value, await status(config, value)); }
      catch (_) { await globalThis.BetterIliasToolbar?.setStatus('error'); }
      return { credential: value.credential, sessionId: value.sessionId };
    }
    const expected = api.runtime.getURL('popup.html');
    if (message.type === 'UNIBE_LOGOUT') {
      if (sender.url?.split('?')[0] !== expected && !await globalThis.BetterIliasUnisportPage(sender)) throw new Error('sender');
      value = await context(config, value);
      const stored = await api.storage.local.get(['sessionId','legacyServer']);
      const legacySid=stored.legacyServer===config.backend ? stored.sessionId : null;
      const sid = message.sessionId || (message.authMethod==='legacy' ? legacySid : null) || value.previousSession || value.sessionId;
      if (message.sessionId && value.previousSession && message.sessionId !== value.previousSession) throw new Error('context');
      // Pause restoration before any network wait. A failed remote logout must
      // never make startup/automatic cookie sync sign the user back in.
      await save(config,{...value,active:false,loggedOut:true,candidate:null,pendingState:null});
      await api.storage.local.set({autoSyncEnabled:false,logoutPaused:true});
      let nativeConfirmed = true;
      if (sid) {
        const result = await globalThis.BetterIliasRequest(config.backend + '/api/auth/logout', {
          method:'POST',credentials:'omit',redirect:'error',cache:'no-store',
          headers:{'X-Session-Id':sid,'X-ILIAS-Logout':'1'},
        }, 'connection');
        if (!result.response.ok && result.response.status !== 401) throw new Error('connection');
        nativeConfirmed = result.data.ilias_logout_confirmed !== false;
      }
      await call(config, value, '/connection', 'DELETE');
      await globalThis.BetterIliasCancelLogin?.(config.backend, value.credential);
      await save(config, { loggedOut:true, active:false });
      await api.storage.local.set({ sessionId:null,userName:null,lastSyncSignature:null,lastSyncTime:0,autoSyncEnabled:false,logoutPaused:true });
      await globalThis.BetterIliasClearIliasCookies();
      await globalThis.BetterIliasClearAppCookies(config.backend,config.frontend);
      for (const tab of await api.tabs.query({})) {
        try {
          if (new URL(tab.url).origin !== config.frontend) continue;
          await api.tabs.sendMessage(tab.id,{type:'BETTERILIAS_LOGGED_OUT',sessionId:sid});
        } catch (_) {}
      }
      await globalThis.BetterIliasToolbar?.setStatus('unauthenticated');
      return {phase:'disconnected',native_logout_confirmed:nativeConfirmed};
    }
    if (message.type === 'UNIBE_OPEN_FROM_PAGE') {
      if (!await globalThis.BetterIliasUnisportPage(sender)) throw new Error('sender');
      await context(config, value);
      await api.action.openPopup();
      return { opened: true };
    }
    if (message.type === 'UNIBE_COMPLETE_AUTO') {
      if (sender?.internal !== true || value.loggedOut || message.backend !== config.backend || message.credential !== value.credential || message.state !== value.pendingState) return {};
      value = await context(config, value);
      if (value.loggedOut || message.state !== value.pendingState) return {};
      const current = await status(config, value);
      if (current.phase === 'connected') await globalThis.BetterIliasToolbar?.setStatus('switch_verified');
      if (current.phase === 'connected' && !current.affiliation) {
        await autoCompleteUnibe(config, value, current);
      }
      return {};
    }
    if (sender.url?.split('?')[0] !== expected) throw new Error('sender');
    value = await context(config, value);
    if (message.type === 'UNIBE_STATUS') {
      let result;
      try { result = await status(config, value); }
      catch (error) { await globalThis.BetterIliasToolbar?.setStatus('error'); throw error; }
      if (result.phase === 'connected' && !result.affiliation && value.pendingState && value.autoAttemptedScope !== result.scope) {
        try {
          const auto = await autoCompleteUnibe(config, value, result);
          value = auto.value;
          result = auto.status;
        } catch (_) {
          value = await record(config);
          result = await status(config, value);
        }
      }
      result = await refreshIlias(config, value, result);
      const autoError = Boolean(result.phase === 'connected' && result.scope && value.autoErrorScope === result.scope);
      return { ...result, ...(autoError ? { auto_error: true } : {}) };
    }
    if (message.type === 'UNIBE_LOGIN' || message.type === 'UNIBE_OPEN_LOGIN') {
      value = { ...value, loggedOut: false, candidate: null, autoAttemptedScope: null, autoErrorScope: null };
      const transaction = await call(config, value, '/start', 'POST');
      await save(config, { ...value, pendingState: transaction.state });
      const [active] = await api.tabs.query({ active: true, currentWindow: true });
      await globalThis.BetterIliasUnisportStart({ ...transaction, credential: value.credential }, config.backend, sender.tab?.id || active?.id || null, 'unibe');
      return { phase: 'pending' };
    }
    if (message.type === 'UNIBE_AFFILIATION') {
      if (typeof message.affiliation !== 'string' || !/^[a-f0-9]{64}$/.test(message.scope || '')) throw new Error('affiliation');
      await call(config, value, '/affiliation', 'PUT', { affiliation: message.affiliation }, { 'X-Unisport-Scope': message.scope });
      value = { ...value, candidate: null, autoAttemptedScope: message.scope, autoErrorScope: null };
      await save(config, value);
      return await status(config, value);
    }
    if (message.type === 'UNIBE_CONNECT') {
      const current = await status(config, value);
      if (current.phase !== 'connected' || !current.scope || !current.affiliation) throw new Error('affiliation');
      if (message.scope !== current.scope || message.affiliation !== current.affiliation) throw new Error('context');
      const connected = await connectIlias(config, value, current);
      return { confirmation: connected.confirmation, user_name: connected.user_name };
    }
    if (message.type === 'UNIBE_ACTIVATE') {
      const current = await status(config, value);
      value = await activateCandidate(config, value, current);
      return { connected: true, user_name: value.userName };
    }
    if (message.type === 'UNIBE_CANCEL_CANDIDATE') {
      value = { ...value, candidate: null };
      await save(config, value);
      return { cancelled: true };
    }
    if (message.type === 'UNIBE_DISCONNECT') {
      await call(config, value, '/connection', 'DELETE');
      await save(config, { ...value, candidate: null, pendingState: null, autoAttemptedScope: null, autoErrorScope: null });
      await globalThis.BetterIliasToolbar?.setStatus('unauthenticated');
      return { phase: 'disconnected' };
    }
    if (message.type === 'UNIBE_OPEN_APP') {
      const tab = (await api.tabs.query({})).find(tab => { try { return new URL(tab.url).origin === config.frontend; } catch (_) { return false; } });
      if (tab) await api.tabs.update(tab.id, { active: true });
      else await api.tabs.create({ url: config.frontend });
      return { opened: true };
    }
    throw new Error('message');
  }
  globalThis.BetterIliasUnibe = {
    async completed(pending, success = true) {
      const config = await instance(), value = await record(config);
      if (pending.backend !== config.backend || pending.credential !== value.credential || pending.state !== value.pendingState) return;
      if (success && !value.loggedOut) {
        const action = operations.catch(() => {}).then(() => operate({ type: 'UNIBE_COMPLETE_AUTO', backend: pending.backend, credential: pending.credential, state: pending.state }, { internal: true }));
        operations = action.then(() => {}, () => {});
        await action.catch(() => {});
      }
      await api.runtime.sendMessage({ type: 'UNIBE_UPDATED' }).catch(() => {});
    },
  };
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (!['UNIBE_STATUS', 'UNIBE_LOGOUT', 'UNIBE_OPEN_LOGIN', 'UNIBE_OPEN_FROM_PAGE', 'UNIBE_LOGIN', 'UNIBE_AFFILIATION', 'UNIBE_CONNECT', 'UNIBE_ACTIVATE', 'UNIBE_CANCEL_CANDIDATE', 'UNIBE_DISCONNECT', 'UNIBE_OPEN_APP', 'UNIBE_PAGE_CONNECTION'].includes(message?.type)) return false;
    const action = operations.catch(() => {}).then(() => operate(message, sender));
    operations = action.then(() => {}, () => {});
    void action.then(data => respond({ success: true, data }), error => respond({ success: false,
      code:error.status>=400 && error.status<500 && message.type!=='UNIBE_STATUS' ? 'rejected' : ['unreachable', 'configuration', 'context', 'affiliation', 'login_page'].includes(error.message) ? error.message : 'connection', status:error.status }));
    return true;
  });
})();
