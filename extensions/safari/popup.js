// Safari popup: a view/controller. Credentials and network work stay in the worker.
document.addEventListener('DOMContentLoaded', () => {
  const { t, languages, getLanguage, setLanguage } = BetterIliasI18n;
  const byId = id => document.getElementById(id);
  const app = new URL(SafariCompanionConfig.frontendUrl);
  const SITES = {
    eduid: { origins: ['https://login.eduid.ch/*', app.origin + '/*'], hosts: 'login.eduid.ch · ' + app.hostname, help: 'safari.eduid_access' },
    cookies: { origins: ['https://ilias.unibe.ch/*', app.origin + '/*'], hosts: 'ilias.unibe.ch · ' + app.hostname, help: 'safari.access_help' }
  };
  let state = { phase: 'checking' }, busy = false, unverified = true, warningText = '', confirmation = false;
  let draft = '', scope = null, expiry, poll, savedTimer, access = null;
  let saved = { authMethod: 'unibe', autoSyncEnabled: true };
  const legacy = () => byId('legacy-mode').checked;

  async function send(type, extra = {}) {
    // SWITCH messages answer { success, data, code } like the Chrome Companion.
    const reply = await browser.runtime.sendMessage({ type, ...extra });
    if (!reply?.success) {
      const error = new Error(t(reply?.code === 'rejected' ? 'unisport.login_failed' : reply?.code === 'context' ? 'unisport.ilias_context_changed'
        : reply?.code === 'unreachable' ? 'companion.backend_warning' : 'companion.check_failed'));
      error.connection = !['rejected', 'context', 'affiliation'].includes(reply?.code); throw error;
    }
    return reply.data;
  }
  async function plain(type, extra = {}) {
    // Cookie-mode messages answer the cookie client's public state directly.
    let timer;
    try {
      return await Promise.race([browser.runtime.sendMessage({ type, ...extra }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('unavailable')), 25000); })]);
    } finally { clearTimeout(timer); }
  }
  function warning(message) { warningText = message || ''; byId('backend-warning').hidden = !warningText; byId('warning-message').textContent = warningText; }
  function feedback(message, error = false) {
    const box = byId('feedback-box');
    box.textContent = message; box.className = 'feedback visible ' + (error ? 'error' : 'success'); box.setAttribute('role', error ? 'alert' : 'status');
  }
  function settingsDirty() {
    return (legacy() ? 'legacy' : 'unibe') !== saved.authMethod || (legacy() && byId('automatic').checked !== (saved.autoSyncEnabled !== false));
  }
  function settingsState(success = false) {
    const dirty = settingsDirty(), button = byId('save-settings');
    button.classList.toggle('dirty', dirty); button.classList.toggle('saved', success && !dirty);
    byId('save-label').textContent = t(success && !dirty ? 'companion.saved' : 'Einstellungen speichern');
    byId('save-status').textContent = dirty ? t('companion.unsaved') : '';
  }

  function render() {
    document.documentElement.lang = getLanguage();
    for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    byId('language').value = getLanguage();
    const connected = state.phase === 'connected', pending = ['pending', 'exchanging'].includes(state.phase);
    byId('account-heading').textContent = t(legacy() ? 'companion.legacy_title' : 'companion.switch');
    const connectedLabel = t(legacy() ? 'companion.signed_in' : state.ilias_connected ? 'companion.ilias_verified' : 'companion.switch_verified');
    byId('account-state').textContent = connected && !unverified ? connectedLabel
      : t(busy && state.phase === 'checking' ? 'Prüfe...' : unverified ? 'companion.unknown' : pending ? 'unisport.waiting' : 'Nicht angemeldet');
    const verified = !unverified && (legacy() ? connected : state.ilias_connected);
    byId('account-state').className = 'status-badge ' + (verified ? 'badge-success' : 'badge-warning');
    byId('account-name').textContent = connected ? state.user_name || '' : '';
    byId('login-btn').hidden = legacy() || connected || pending || state.phase === 'unsupported';
    byId('legacy-sync').hidden = !legacy();
    byId('legacy-login').hidden = !legacy() || connected;
    byId('auto-sync-info').hidden = !legacy() || !connected;
    byId('auto-sync-info').textContent = t(saved.autoSyncEnabled === false ? 'companion.auto_sync_off' : 'companion.auto_sync_on');
    byId('affiliation-form').hidden = legacy() || !connected || confirmation;
    byId('confirm-switch').hidden = legacy() || !confirmation;
    byId('confirm-message').textContent = t('unisport.ilias_replace_confirm', { name: state.user_name || t('Benutzer') });
    byId('disconnect-btn').hidden = !(connected || (!legacy() && pending));
    byId('access-card').hidden = !access;
    if (access) { byId('access-help').textContent = t(SITES[access].help); byId('sites').textContent = SITES[access].hosts; }
    byId('automatic-group').hidden = !legacy();
    const select = byId('affiliation'), choices = state.affiliations || [];
    if (select.dataset.choices !== JSON.stringify([getLanguage(), choices])) {
      select.replaceChildren();
      for (const value of ['', ...choices]) {
        const option = document.createElement('option');
        option.value = value; option.textContent = value ? value.slice(value.lastIndexOf('@') + 1) : t('unisport.choose_affiliation');
        select.append(option);
      }
      select.dataset.choices = JSON.stringify([getLanguage(), choices]);
    }
    select.value = draft;
    for (const node of document.querySelectorAll('button, select, input')) node.disabled = busy;
    for (const id of ['login-btn', 'legacy-sync', 'connect-btn', 'affiliation', 'confirm-btn']) byId(id).disabled = busy || unverified || Boolean(warningText);
    byId('connect-btn').textContent = t(busy ? 'Synchronisiere...' : 'unibe.connect');
    settingsState();
  }

  async function apply(next, showAutoFeedback = true) {
    const previousScope = scope, previousAffiliation = state.affiliation, wasIlias = Boolean(state.ilias_connected);
    if (next.scope !== scope) {
      scope = next.scope || null; confirmation = Boolean(next.confirmation);
      draft = next.affiliation || next.affiliations?.find(value => value.slice(value.lastIndexOf('@') + 1).toLowerCase() === 'unibe.ch') || '';
    } else {
      if (next.affiliation && next.affiliation !== previousAffiliation) draft = next.affiliation;
      if (typeof next.confirmation === 'boolean') confirmation = next.confirmation;
      else if (next.phase !== 'connected' || next.affiliation !== previousAffiliation) confirmation = false;
    }
    if (draft && !next.affiliations?.includes(draft)) draft = next.affiliation || '';
    state = next; unverified = false;
    if (showAutoFeedback) {
      if (next.auto_error) feedback(t('unisport.ilias_connect_failed'), true);
      else if (next.ilias_connected && (previousScope !== next.scope || !wasIlias) && !byId('feedback-box').classList.contains('error')) feedback(t('unibe.connected_success'));
    }
    render(); clearTimeout(expiry); clearTimeout(poll);
    if (next.phase === 'connected' && Number.isFinite(next.expires_at)) {
      expiry = setTimeout(() => { state = { phase: 'disconnected' }; confirmation = false; render(); }, Math.max(0, next.expires_at * 1000 - Date.now()));
    } else if (['pending', 'exchanging'].includes(next.phase)) poll = setTimeout(() => void refresh(), 2000);
  }
  function fromCookieModel(model) {
    // Map the cookie client's status onto the shared popup states.
    if (!model?.status || model.status === 'error') { const error = new Error(t('companion.backend_warning')); error.connection = true; throw error; }
    if (typeof model.autoSyncEnabled === 'boolean') saved.autoSyncEnabled = model.autoSyncEnabled;
    access = model.status === 'permission' ? 'cookies' : null;
    if (model.status === 'busy' || model.status === 'checking') return { phase: 'checking' };
    return model.status === 'connected' ? { phase: 'connected', user_name: model.userName || '' } : { phase: 'disconnected' };
  }
  async function run(action) {
    if (busy) return;
    busy = true; render(); byId('feedback-box').className = 'feedback';
    try { await action(); }
    catch (error) { if (error.connection) warning(error.message); else feedback(error.message || t('companion.check_failed'), true); }
    finally { busy = false; render(); }
  }
  async function refresh() {
    await run(async () => {
      try {
        if (legacy()) {
          const stored = await plain('SAFARI_GET_STATUS');
          await apply(fromCookieModel(stored.autoSyncEnabled === false ? stored : await plain('SAFARI_CHECK')), false);
        } else {
          const next = await send('UNIBE_STATUS');
          if (!['connected', 'disconnected', 'pending', 'exchanging', 'unsupported'].includes(next?.phase)) throw new Error('invalid');
          access = null;
          if (next.phase === 'disconnected' && browser.permissions?.contains) {
            try { if (!await browser.permissions.contains({ origins: SITES.eduid.origins })) access = 'eduid'; } catch { /* the login button asks */ }
          }
          await apply(next);
          warning(next.phase === 'unsupported' ? t('unibe.unsupported') : null);
          return;
        }
        warning(null);
      } catch (error) {
        unverified = true; if (state.phase === 'checking') state = { phase: 'disconnected' };
        if (!error.connection) error.message = t('companion.backend_warning');
        error.connection = true; throw error;
      }
    });
  }
  function askAccess(kind) {
    // Must run inside the click: Safari shows its website-access prompt only then.
    try { return browser.permissions?.request?.({ origins: SITES[kind].origins }) ?? Promise.resolve(true); }
    catch { return Promise.resolve(false); }
  }

  for (const [code, definition] of Object.entries(languages)) {
    const option = document.createElement('option'); option.value = code; option.textContent = definition.name; byId('language').append(option);
  }
  byId('language').addEventListener('change', event => {
    setLanguage(event.target.value); render();
    void plain('SAFARI_LANGUAGE', { language: getLanguage() }).catch(() => {});
  });
  byId('login-btn').addEventListener('click', () => {
    const permission = askAccess('eduid');
    void run(async () => {
      let granted = false; try { granted = Boolean(await permission); } catch { granted = false; }
      if (!granted) { access = 'eduid'; feedback(t('safari.eduid_access'), true); return; }
      access = null; await apply(await send('UNIBE_LOGIN'));
    });
  });
  byId('grant-btn').addEventListener('click', () => {
    const kind = access || (legacy() ? 'cookies' : 'eduid'), permission = askAccess(kind);
    void run(async () => {
      let granted = false; try { granted = Boolean(await permission); } catch { granted = false; }
      if (!granted) { feedback(t(SITES[kind].help), true); return; }
      access = null;
      if (kind === 'cookies') await apply(fromCookieModel(await plain('SAFARI_SYNC')));
    });
  });
  byId('retry-btn').addEventListener('click', () => { warning(null); void refresh(); });
  byId('legacy-sync').addEventListener('click', () => void run(async () => {
    const model = await plain('SAFARI_SYNC');
    await apply(fromCookieModel(model), false);
    if (model.pageConnectionFailed) feedback(t('safari.page_retry'));
    else if (model.status === 'login') feedback(t('safari.status.login'), true);
  }));
  byId('legacy-login').addEventListener('click', () => void run(async () => { await plain('SAFARI_LOGIN'); }));
  byId('affiliation').addEventListener('change', event => {
    draft = event.target.value;
    if (confirmation) { confirmation = false; void send('UNIBE_CANCEL_CANDIDATE').catch(() => {}); render(); }
  });
  byId('affiliation-form').addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      await apply(await send('UNIBE_AFFILIATION', { affiliation: draft, scope: state.scope }), false);
      const result = await send('UNIBE_CONNECT', { scope: state.scope, affiliation: state.affiliation });
      state.user_name = result.user_name || state.user_name;
      if (result.confirmation) confirmation = true;
      else { await send('UNIBE_ACTIVATE'); await apply(await send('UNIBE_STATUS'), false); feedback(t('unibe.connected_success')); }
    }).then(() => { if (confirmation) byId('confirm-btn').focus(); });
  });
  byId('confirm-btn').addEventListener('click', () => void run(async () => {
    await send('UNIBE_ACTIVATE'); confirmation = false; await apply(await send('UNIBE_STATUS'), false); feedback(t('unibe.connected_success'));
  }));
  byId('cancel-switch-btn').addEventListener('click', () => {
    confirmation = false; void send('UNIBE_CANCEL_CANDIDATE').catch(() => {}); render(); byId('affiliation').focus();
  });
  byId('disconnect-btn').addEventListener('click', () => void run(async () => {
    const result = await send('UNIBE_LOGOUT');
    await apply(result); warning(null);
    feedback(t(result.native_logout_confirmed === false ? 'companion.logout_partial' : 'companion.logged_out'), result.native_logout_confirmed === false);
  }));
  byId('open-app-btn').addEventListener('click', () => void run(async () => {
    if (!legacy()) { await send('UNIBE_OPEN_APP'); return; }
    await apply(fromCookieModel(await plain('SAFARI_OPEN_APP')), false);
  }));
  byId('legacy-mode').addEventListener('change', () => { confirmation = false; access = null; state = { phase: 'checking' }; render(); void refresh(); });
  byId('automatic').addEventListener('change', () => settingsState());
  byId('settings-form').addEventListener('submit', event => {
    event.preventDefault();
    void (async () => {
      const authMethod = legacy() ? 'legacy' : 'unibe';
      await plain('SAFARI_MODE', { authMethod });
      if (legacy()) {
        const model = await plain('SAFARI_PREFERENCES', { autoSyncEnabled: byId('automatic').checked, language: getLanguage() });
        if (typeof model?.autoSyncEnabled === 'boolean') saved.autoSyncEnabled = model.autoSyncEnabled;
      }
      saved.authMethod = authMethod;
      settingsState(true); clearTimeout(savedTimer); savedTimer = setTimeout(() => settingsState(), 1400);
      await refresh();
    })().catch(() => feedback(t('companion.check_failed'), true));
  });
  browser.runtime.onMessage.addListener(message => { if (message?.type === 'UNIBE_UPDATED') void refresh(); });
  window.addEventListener('focus', () => void refresh());
  window.addEventListener('pagehide', () => { clearTimeout(expiry); clearTimeout(poll); clearTimeout(savedTimer); });

  void (async () => {
    try {
      const stored = await plain('SAFARI_GET_STATUS');
      if (stored?.language) setLanguage(stored.language);
      saved = { authMethod: stored?.authMethod === 'legacy' ? 'legacy' : 'unibe', autoSyncEnabled: stored?.autoSyncEnabled !== false };
    } catch { /* Defaults: SWITCH mode. */ }
    byId('legacy-mode').checked = saved.authMethod === 'legacy';
    byId('automatic').checked = saved.autoSyncEnabled !== false;
    render(); await refresh();
  })();
});
