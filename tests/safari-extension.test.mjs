import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const root = new URL('../extensions/safari/', import.meta.url);
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  // WebCrypto runs on a worker thread. A fixed number of setImmediate turns
  // can expire before that thread runs on a busy CI host.
  const deadline = performance.now() + 3000;
  while (!check() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check());
}
function event() { return { listeners: [], addListener(fn) { this.listeners.push(fn); } }; }
function harness({ alarms = true, mode = 'legacy' } = {}) {
  // Cookie-client tests opt into the deprecated cookie mode; SWITCH is the default.
  const h = { session: {}, removed: [], storage: mode === 'legacy' ? { authMethod: 'legacy' } : {}, now: 1000000, cookie: 'cookie-A', posts: [], notices: [], opened: [], recovered: [], reloads: [], valid: true, fail: false, denied: false, alarmCreates: 0 };
  const api = {
    storage: { local: { get: async () => structuredClone(h.storage), set: async values => Object.assign(h.storage, structuredClone(values)),
      remove: async keys => { for (const key of [keys].flat()) delete h.storage[key]; } },
      session: { get: async () => structuredClone(h.session), set: async values => Object.assign(h.session, structuredClone(values)),
        remove: async keys => { for (const key of [keys].flat()) delete h.session[key]; } } },
    cookies: { getAll: async details => { if (h.denied) throw Error('denied');
      if (h.stores) { h.storeReads.push(details.storeId); const value = h.storeCookies[details.storeId];
        return value ? [{ name: 'PHPSESSID', value, domain: 'ilias.unibe.ch' }] : []; }
      return h.cookie ? [
      { name: 'PHPSESSID', value: h.cookie, domain: 'ilias.unibe.ch' }, { name: '_shibsession_a', value: 'shib-A', domain: '.unibe.ch' },
      { name: 'preferences', value: 'never-forward' }, { name: 'il_bad[0]', value: 'never-forward' },
      { name: 'PHPSESSID', value: 'foreign-host', domain: 'evil.test' }] : []; } },
    tabs: { query: async query => query?.active ? (h.activeTabId == null ? [] : [{ id: h.activeTabId, url: 'https://ilias.unibe.ch/' }])
        : [{ id: 1, url: 'https://betterilias.ch/course' }, { id: 2, url: 'https://betterilias.ch.evil.test/' }],
      get: async () => ({ url: h.activeUrl || 'https://ilias.unibe.ch/' }),
      sendMessage: async (id, message) => { h.notices.push({ id, message }); if (h.noBridge) throw Error('no receiver');
        return message.type === 'UNIBE_CONTEXT' ? (h.pageContext || {}) : { success: true }; },
      create: async value => { h.opened.push(value); return { id: 100 + h.opened.length, ...value }; },
      remove: async id => { h.removed.push(id); }, update: async (id, value) => h.recovered.push({ id, ...value }), reload: async id => h.reloads.push(id),
      onUpdated: event(), onActivated: event() },
    runtime: { id: 'safari-test', getURL: path => 'safari-web-extension://unit/' + path, sendMessage: async () => {},
      getManifest: () => ({ version: '1.1.0' }), onMessage: event(), onInstalled: event(), onStartup: event() },
    action: { setBadgeText: async () => {} }
  };
  if (alarms) api.alarms = { get: async () => h.alarmExists ? {} : null,
    create: async () => { h.alarmCreates++; h.alarmExists = true; }, onAlarm: event() };
  h.worker = () => {
    class Clock extends Date { static now() { return h.now; } }
    const context = vm.createContext({ browser: api, URL, URLSearchParams, Date: Clock, crypto: webcrypto, TextEncoder,
      Uint8Array, AbortController, setTimeout, clearTimeout, btoa, navigator: { userAgent: 'Safari test' },
      fetch: async (url, init) => {
        assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
        if (h.server && !url.endsWith('/api/auth/sync') && !url.endsWith('/mobile-session')) return h.server(url, init);
        if (url.endsWith('/mobile-session')) {
          assert.ok(init.headers['X-Session-Id']);
          if (h.handoffGate) await h.handoffGate;
          return { ok: true, json: async () => ({ handoff_token: 'one-use-code' }) };
        }
        const payload = JSON.parse(init.body); h.posts.push(payload);
        assert.equal(payload.source, 'safari_extension');
        assert.equal(payload.cookies.preferences, undefined); assert.equal(payload.cookies['il_bad[0]'], undefined);
        assert.equal(payload.cookies.PHPSESSID, h.cookie);
        if (h.gate) await h.gate;
        if (h.fail) throw Error('offline');
        if (h.stall === 'headers') return new Promise(() => {});
        return { ok: h.httpStatus ? h.httpStatus < 400 : true, status: h.httpStatus || 200,
          json: async () => h.stall === 'body' ? new Promise(() => {}) :
            ({ success: h.valid, authenticated: h.valid, session_id: 'verified-' + payload.cookies.PHPSESSID, user_name: 'Student' }) };
      } });
    vm.runInContext(fs.readFileSync(new URL('service-worker.js', root), 'utf8'), context);
    h.context = context; return context.SafariCompanion;
  };
  h.api = api; h.core = h.worker();
  h.message = (message, sender = { id: 'safari-test', url: api.runtime.getURL('popup.html') }) => new Promise(resolve => {
    const listener = api.runtime.onMessage.listeners.at(-1);
    if (listener(message, sender, resolve) === false) resolve(undefined);
  });
  return h;
}

test('Safari verifies only auth cookies, hashes fingerprints and scopes tab delivery', async () => {
  const h = harness();
  assert.equal((await h.core.sync(true)).status, 'connected');
  assert.equal(h.notices.length, 1); assert.equal(h.notices[0].id, 1);
  assert.equal(h.storage.safariCompanion.sessionId, 'verified-cookie-A');
  assert.match(h.storage.safariCompanion.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(h.storage).includes('shib-A'));
  assert.equal(h.storage.safariCompanion.leaseUntil, 0);
  const publicState = await h.message({ type: 'SAFARI_GET_STATUS' });
  assert.equal(publicState.sessionId, undefined); assert.equal(publicState.fingerprint, undefined);
});

test('Safari observes a changed login even during the automatic cooldown', async () => {
  const h = harness(); await h.core.sync(false); h.cookie = 'cookie-B';
  await h.core.sync(false);
  assert.equal(h.posts.length, 2); assert.equal(h.storage.safariCompanion.sessionId, 'verified-cookie-B');
  assert.equal(h.notices.at(-1).message.sessionId, 'verified-cookie-B');
});

test('Safari wakeups retain cooldown/cache and do not postpone existing alarms', async () => {
  const h = harness(); await h.core.sync(false); await flush();
  assert.equal(h.alarmCreates, 1);
  h.core = h.worker(); await flush();
  await h.core.sync(false); assert.equal(h.posts.length, 1); assert.equal(h.alarmCreates, 1);
  h.now += 16000; await h.core.sync(false); assert.equal(h.posts.length, 1);
  h.now += 300001; await h.core.sync(false); assert.equal(h.posts.length, 2);
});

test('Safari survives missing alarm APIs and automatic-off still permits manual sync', async () => {
  const h = harness({ alarms: false });
  await h.core.preferences({ autoSyncEnabled: false });
  assert.equal((await h.core.sync()).status, 'disabled'); assert.equal(h.posts.length, 0);
  assert.equal((await h.core.sync(true)).status, 'connected');
});

test('Safari activity wakes sync only for the configured app or ILIAS', async () => {
  const h = harness(); const updated = h.api.tabs.onUpdated.listeners[0];
  updated(1, { status: 'complete' }, { url: 'https://unrelated.test/' }); await flush(); assert.equal(h.posts.length, 0);
  updated(1, { status: 'complete' }, { url: 'https://ilias.unibe.ch/' }); await until(() => h.posts.length === 1);
  await until(() => h.storage.safariCompanion.status === 'connected');
  await h.core.sync(false); // Join the navigation's complete delivery/lease cleanup.
  h.now += 300001; h.activeUrl = 'https://betterilias.ch/';
  await h.api.tabs.onActivated.listeners[0]({ tabId: 1 }); assert.equal(h.posts.length, 2);
});

test('Safari serialises concurrent wakeups and recovers an expired persisted lease', async () => {
  const h = harness();
  await Promise.all(Array.from({ length: 6 }, () => h.core.sync(true))); assert.equal(h.posts.length, 1);
  h.storage.safariCompanion.leaseUntil = h.now + 30000;
  h.core = h.worker(); assert.equal((await h.core.sync(true)).status, 'busy');
  h.now += 30001; assert.equal((await h.core.sync(true)).status, 'connected'); assert.equal(h.posts.length, 2);
});

test('Safari never saves a response invalidated by preferences or a login change', async () => {
  const h = harness(); let release;
  h.gate = new Promise(resolve => { release = resolve; });
  const pending = h.core.sync(false); await until(() => h.posts.length === 1);
  await h.core.preferences({ autoSyncEnabled: false }); release(); await pending;
  assert.equal(h.storage.safariCompanion.sessionId, undefined); assert.equal(h.storage.safariCompanion.status, 'disabled');
  h.gate = undefined; await h.core.preferences({ autoSyncEnabled: true }); h.now += 16000;
  h.gate = new Promise(resolve => { release = resolve; });
  const changing = h.core.sync(false); await until(() => h.posts.length === 2);
  h.cookie = 'cookie-B'; h.gate = undefined; release(); await changing;
  assert.equal(h.posts.length, 3); assert.equal(h.storage.safariCompanion.sessionId, 'verified-cookie-B');
  assert.ok(!h.notices.some(notice => notice.message.sessionId === 'verified-cookie-A'));
});

test('Safari distinguishes permission/login/offline failures and retains retry credentials', async () => {
  const h = harness(); await h.core.sync(true);
  h.fail = true; assert.equal((await h.core.sync(true)).status, 'error');
  assert.equal(h.storage.safariCompanion.sessionId, 'verified-cookie-A');
  assert.equal(h.storage.safariCompanion.lastSync, 0);
  h.fail = false; h.valid = false; assert.equal((await h.core.sync(true)).status, 'login');
  h.cookie = null; const count = h.posts.length; assert.equal((await h.core.sync(true)).status, 'login'); assert.equal(h.posts.length, count);
  h.denied = true; assert.equal((await h.core.sync(true)).status, 'permission');
  h.denied = false; h.api.permissions = { contains: async () => false };
  assert.equal((await h.core.sync(true)).status, 'permission');
});

function profiles(h, storeCookies, activeTabId) {
  // Two Safari profiles: getAll without a storeId would read only persistent-1.
  h.stores = [{ id: 'persistent-1', tabIds: [3] }, { id: 'persistent-2', tabIds: [7] }];
  h.storeCookies = storeCookies; h.storeReads = []; h.activeTabId = activeTabId;
  h.api.cookies.getAllCookieStores = async () => structuredClone(h.stores);
}

test('Safari reads ILIAS cookies from the focused tab profile only', async () => {
  const h = harness(); profiles(h, { 'persistent-2': 'cookie-A' }, 7);
  assert.equal((await h.core.sync(true)).status, 'connected');
  assert.equal(h.posts[0].cookies.PHPSESSID, 'cookie-A');
  assert.ok(h.storeReads.every(id => id === 'persistent-2'));
  // Another profile's login is never used for the focused profile.
  const other = harness(); profiles(other, { 'persistent-1': 'cookie-A' }, 7);
  assert.equal((await other.core.sync(true)).status, 'login'); assert.equal(other.posts.length, 0);
  assert.ok(other.storeReads.every(id => id === 'persistent-2'));
});

test('Safari tries each profile in order when no profile holds the focused tab', async () => {
  const h = harness(); profiles(h, { 'persistent-2': 'cookie-A' }, null);
  assert.equal((await h.core.sync(true)).status, 'connected');
  assert.deepEqual(h.storeReads.slice(0, 2), ['persistent-1', 'persistent-2']);
});

test('Safari request deadlines include both response headers and response bodies', async () => {
  for (const stall of ['headers', 'body']) {
    const h = harness(); h.stall = stall;
    await assert.rejects(h.core.request('/api/auth/sync', { cookies: { PHPSESSID: h.cookie }, source: 'safari_extension' }, {}, 5), /error/);
  }
});

test('Safari opens the app with a one-use code and never puts a session ID in URLs', async () => {
  const h = harness(); assert.equal((await h.core.openApp()).status, 'connected');
  assert.equal(h.opened[0].url, 'https://betterilias.ch/#connect=one-use-code');
  assert.ok(!JSON.stringify(h.opened).includes('verified-cookie-A'));
});

test('Safari manual sync reconnects receiver-less tabs with distinct one-use navigation', async () => {
  const h = harness(); h.noBridge = true;
  assert.equal((await h.core.manualSync()).pageConnectionFailed, false);
  assert.equal(h.recovered[0].id, 1);
  assert.equal(h.recovered[0].url, 'https://betterilias.ch/course#connect=one-use-code');
  assert.deepEqual(h.reloads, [1]); assert.ok(!JSON.stringify(h.recovered).includes('verified-cookie-A'));
  h.recovered.length = 0; await h.core.sync(true); assert.equal(h.recovered.length, 0);
});

test('Safari discards a handoff if the browser login changes while it is issued', async () => {
  const h = harness(); h.noBridge = true; let release;
  h.handoffGate = new Promise(resolve => { release = resolve; });
  const pending = h.core.manualSync(); await until(() => h.storage.safariCompanion?.status === 'connected');
  h.cookie = 'cookie-B'; release(); await pending;
  assert.equal(h.recovered.length, 0); assert.equal(h.reloads.length, 0);
});

test('Safari content scripts cannot change preferences, force sync or choose endpoints', async () => {
  const h = harness();
  const app = { id: 'safari-test', url: 'https://betterilias.ch/', tab: { id: 1 } };
  const ilias = { id: 'safari-test', url: 'https://ilias.unibe.ch/', tab: { id: 2 } };
  assert.equal(await h.message({ type: 'SAFARI_PREFERENCES', autoSyncEnabled: false }, app), undefined);
  assert.equal(await h.message({ type: 'SAFARI_SYNC' }, ilias), undefined);
  assert.equal(await h.message({ type: 'SAFARI_SYNC' }, { id: 'foreign' }), undefined);
  const first = await h.message({ type: 'SAFARI_PAGE_READY' }, ilias); assert.equal(first.sessionId, undefined);
  const second = await h.message({ type: 'SAFARI_PAGE_READY' }, app); assert.equal(second.sessionId, 'verified-cookie-A');
});

test('Safari discards credentials from a different packaged server', async () => {
  const h = harness(); h.storage.safariCompanion = { serverUrl: 'https://other.test', sessionId: 'other-tenant', leaseUntil: h.now + 90000 };
  await h.core.sync(true); assert.equal(h.posts[0].session_id, null);
});

test('Safari page bridge checks exact origin/top frame and publishes page-readable updates', async () => {
  for (const [site, frame, allowed] of [['https://betterilias.ch', false, true], ['https://betterilias.ch.evil.test', false, false], ['https://betterilias.ch', true, false]]) {
    const writes = [], messages = [], listeners = [], events = [];
    const page = { location: { origin: site }, localStorage: { setItem: (key, value) => writes.push({ key, value }),
      getItem: () => null, removeItem: () => {} },
      postMessage: (value, target) => messages.push({ value, target }), addEventListener: () => {} };
    page.top = frame ? {} : page;
    const context = vm.createContext({ URL, URLSearchParams, window: page,
      document: { dispatchEvent: value => events.push(value), addEventListener: () => {}, documentElement: { dataset: {} } },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
      browser: { runtime: { id: 'safari-test', getManifest: () => ({ version: '1.1.0' }),
        onMessage: { addListener: fn => listeners.push(fn) }, sendMessage: async () => ({ status: 'connected', sessionId: 'verified-page' }) } } });
    for (const file of ['config.js', 'content.js']) vm.runInContext(fs.readFileSync(new URL(file, root), 'utf8'), context);
    await flush();
    assert.equal(listeners.length, allowed ? 1 : 0);
    if (!allowed) { assert.equal(writes.length, 0); continue; }
    assert.equal(writes[0].key, 'betterilias_session_id'); assert.equal(writes[0].value, 'verified-page');
    assert.ok(messages.every(message => message.target === 'https://betterilias.ch'));
    assert.equal(events[0].detail.sessionId, 'verified-page');
    listeners[0]({ type: 'BETTERILIAS_SESSION_SYNCED', sessionId: 'foreign' }, { id: 'other-extension' }, () => {});
    assert.equal(writes.length, 1);
    listeners[0]({ type: 'BETTERILIAS_SESSION_SYNCED', sessionId: 'new-session' }, { id: 'safari-test' }, () => {});
    assert.equal(writes.at(-1).value, 'new-session');
  }
});

// Shared SWITCH/UniBE login (default mode). A fake BetterIlias server stands in
// for /api/auth/unibe; provider tokens never reach the extension.
const SCOPE = 'a'.repeat(64), NEW_SESSION = 'N'.repeat(43), OLD_SESSION = 'O'.repeat(43);
const popup = { id: 'safari-test', url: 'safari-web-extension://unit/popup.html' };
const appPage = { id: 'safari-test', url: 'https://betterilias.ch/course', tab: { id: 1 }, frameId: 0 };
function unibeServer(h, { affiliations = ['student@unibe.ch', 'student@other.ch'], renewed = false } = {}) {
  const srv = h.srv = { phase: 'disconnected', affiliation: null, calls: [], state: 'S'.repeat(43) };
  h.server = async (url, init) => {
    const { pathname, search } = new URL(url), method = init.method || 'GET', headers = init.headers || {};
    srv.calls.push({ path: pathname + search, method, headers, body: init.body });
    const json = value => ({ ok: true, status: 200, json: async () => value });
    if (pathname.startsWith('/api/auth/unibe/') && pathname !== '/api/auth/unibe/availability') assert.match(headers['X-Unisport-Session'], /^[A-Za-z0-9_-]{43}$/);
    if (pathname === '/api/auth/unibe/availability') return json({ enabled: true, usage_retention_days: 30 });
    if (pathname === '/api/auth/unibe/connection' && method === 'GET') return json(srv.phase === 'connected'
      ? { phase: 'connected', scope: SCOPE, affiliation: srv.affiliation, affiliations, user_name: 'Student', expires_at: Date.now() / 1000 + 3600 }
      : { phase: srv.phase });
    if (pathname === '/api/auth/unibe/connection' && method === 'DELETE') { srv.phase = 'disconnected'; return json({}); }
    if (pathname === '/api/auth/unibe/start') {
      const authorize = new URL('https://login.eduid.ch/idp/profile/oidc/authorize');
      for (const [key, value] of Object.entries({ client_id: 'unibe-campusapp', redirect_uri: 'ch.unibe.campusapp://campusapp.unibe.ch',
        response_type: 'code', response_mode: 'form_post', scope: 'openid offline_access', state: srv.state, nonce: 'n',
        code_challenge: 'C'.repeat(43), code_challenge_method: 'S256', prompt: 'login' })) authorize.searchParams.set(key, value);
      srv.phase = 'pending'; return json({ authorization_url: authorize.href, state: srv.state, expires_at: 0 });
    }
    if (pathname === '/api/auth/unibe/complete') { srv.phase = 'connected'; srv.completed = JSON.parse(init.body).callback; return json({ phase: 'connected' }); }
    if (pathname === '/api/auth/unibe/affiliation') { srv.affiliation = JSON.parse(init.body).affiliation; return json({}); }
    if (pathname === '/api/auth/unibe/ilias-connection') return json({ authenticated: true, session_id: NEW_SESSION, user_name: 'Student', renewed });
    if (pathname === '/api/auth/status') return json({ authenticated: true });
    if (pathname === '/api/auth/logout') return json({ ilias_logout_confirmed: true });
    throw Error('unexpected ' + pathname);
  };
  return srv;
}
const eduidTab = id => ({ id: 'safari-test', url: 'https://login.eduid.ch/idp/profile/oidc/authorize', tab: { id }, frameId: 0 });

test('Safari SWITCH login opens only the official SWITCH page and completes from its own tab', async () => {
  const h = harness({ mode: 'unibe' }); const srv = unibeServer(h);
  assert.equal(JSON.stringify((await h.message({ type: 'UNIBE_LOGIN' }, popup)).data), '{"phase":"pending"}');
  const login = 101; // about:blank first, so the content script finds the flow
  assert.equal(h.opened[0].url, 'about:blank');
  const navigation = h.recovered.find(row => row.id === login);
  assert.equal(new URL(navigation.url).origin, 'https://login.eduid.ch');
  assert.equal((await h.message({ type: 'EDUID_CONTEXT' }, eduidTab(login))).data.state, srv.state);
  assert.equal((await h.message({ type: 'EDUID_CONTEXT' }, eduidTab(999))).data.state, null);
  const callback = 'ch.unibe.campusapp://campusapp.unibe.ch?code=one-time&state=';
  assert.equal((await h.message({ type: 'EDUID_CALLBACK', callback: callback + srv.state }, eduidTab(999))).data.success, false);
  assert.equal((await h.message({ type: 'EDUID_CALLBACK', callback: callback + 'wrong' }, eduidTab(login))).data.success, false);
  assert.equal(srv.completed, undefined);
  assert.equal((await h.message({ type: 'EDUID_CALLBACK', callback: callback + srv.state }, eduidTab(login))).data.success, true);
  assert.equal(srv.completed, callback + srv.state);
  assert.equal(srv.affiliation, 'student@unibe.ch'); // chosen automatically after a fresh login
  assert.deepEqual(h.removed, [login]);
  const selected = h.notices.find(row => row.message.type === 'UNIBE_SELECTED');
  assert.equal(selected.id, 1); assert.equal(selected.message.sessionId, NEW_SESSION);
  assert.ok(!h.notices.some(row => row.id === 2 && row.message.type === 'UNIBE_SELECTED'));
  assert.equal(h.storage.authMethod, 'unibe');
  // A replayed callback cannot start a second exchange.
  assert.equal((await h.message({ type: 'EDUID_CALLBACK', callback: callback + srv.state }, eduidTab(login))).data.success, false);
  const status = (await h.message({ type: 'UNIBE_STATUS' }, popup)).data;
  assert.equal(status.phase, 'connected'); assert.equal(status.ilias_connected, true); assert.equal(status.user_name, 'Student');
  const page = await h.message({ type: 'SAFARI_PAGE_READY' }, appPage);
  assert.equal(page.status, 'unibe'); assert.equal(page.sessionId, NEW_SESSION); assert.equal(page.credential, selected.message.credential);
  assert.ok(!JSON.stringify(h.storage).includes('one-time'));
});

test('Safari rejects callbacks carrying tokens and authorize URLs from other hosts', () => {
  const h = harness({ mode: 'unibe' }), unibe = h.context.SafariUnibe, state = 'S'.repeat(43);
  assert.ok(unibe.callbackParameters('ch.unibe.campusapp://campusapp.unibe.ch?code=x&state=' + state, state));
  assert.equal(unibe.callbackParameters('ch.unibe.campusapp://campusapp.unibe.ch?code=x&state=' + state + '&id_token=y', state), null);
  assert.equal(unibe.callbackParameters('https://evil.test/?code=x&state=' + state, state), null);
  assert.throws(() => unibe.authorization({ authorization_url: 'https://evil.test/idp/profile/oidc/authorize', state }, 'C'.repeat(43)));
});

test('Safari asks before switching the app to a different ILIAS account', async () => {
  const h = harness({ mode: 'unibe' }); const srv = unibeServer(h);
  srv.phase = 'connected';
  h.storage.safariUnibe = { server: 'https://betterilias.ch', credential: 'K'.repeat(43), sessionId: OLD_SESSION, previousSession: OLD_SESSION, active: true };
  await h.message({ type: 'UNIBE_AFFILIATION', affiliation: 'student@other.ch', scope: SCOPE }, popup);
  const connect = (await h.message({ type: 'UNIBE_CONNECT', affiliation: 'student@other.ch', scope: SCOPE }, popup)).data;
  assert.equal(connect.confirmation, true);
  assert.equal(h.storage.safariUnibe.sessionId, OLD_SESSION); // not switched yet
  assert.ok(!h.notices.some(row => row.message.type === 'UNIBE_SELECTED'));
  assert.equal(srv.calls.find(call => call.path === '/api/auth/unibe/ilias-connection').headers['X-Session-Id'], OLD_SESSION);
  assert.equal((await h.message({ type: 'UNIBE_ACTIVATE' }, popup)).data.connected, true);
  assert.equal(h.storage.safariUnibe.sessionId, NEW_SESSION);
});

test('Safari logout ends ILIAS and SWITCH connections and stops restoring the app', async () => {
  const h = harness({ mode: 'unibe' }); const srv = unibeServer(h);
  srv.phase = 'connected'; srv.affiliation = 'student@unibe.ch';
  h.storage.safariUnibe = { server: 'https://betterilias.ch', credential: 'K'.repeat(43), sessionId: NEW_SESSION, previousSession: NEW_SESSION,
    scope: SCOPE, affiliation: 'student@unibe.ch', active: true };
  const result = (await h.message({ type: 'UNIBE_LOGOUT' }, popup)).data;
  assert.equal(JSON.stringify(result), '{"phase":"disconnected","native_logout_confirmed":true}');
  assert.equal(srv.calls.find(call => call.path === '/api/auth/logout').headers['X-Session-Id'], NEW_SESSION);
  assert.ok(srv.calls.some(call => call.path === '/api/auth/unibe/connection' && call.method === 'DELETE'));
  assert.ok(h.notices.some(row => row.id === 1 && row.message.type === 'BETTERILIAS_LOGGED_OUT'));
  assert.equal(h.storage.safariUnibe.loggedOut, true);
  const page = await h.message({ type: 'SAFARI_PAGE_READY' }, appPage);
  assert.equal(page.sessionId, undefined);
  // A web page cannot reach the popup-only controls.
  assert.equal(await h.message({ type: 'UNIBE_LOGIN' }, appPage), undefined);
  assert.equal(await h.message({ type: 'EDUID_CALLBACK', callback: 'x' }, appPage), undefined);
});

test('Safari never syncs browser cookies automatically in the default SWITCH mode', async () => {
  const h = harness({ mode: 'unibe' }); const updated = h.api.tabs.onUpdated.listeners[0];
  updated(1, { status: 'complete' }, { url: 'https://ilias.unibe.ch/' }); await flush(); await flush();
  assert.equal(h.posts.length, 0);
  assert.equal(JSON.stringify(await h.message({ type: 'SAFARI_PAGE_READY' }, { id: 'safari-test', url: 'https://ilias.unibe.ch/', tab: { id: 2 }, frameId: 0 })), '{"status":"unibe"}');
  assert.equal(h.posts.length, 0);
});

test('Safari SWITCH page script takes only its own callback form and restores others', async () => {
  for (const [ours, state] of [[true, 'S'.repeat(43)], [false, 'X'.repeat(43)]]) {
    const sent = [], removed = [], restored = [], submitted = [];
    class HTMLFormElement {}
    const form = Object.assign(new HTMLFormElement(), {
      parentNode: { insertBefore: node => restored.push(node) }, nextSibling: null,
      getAttribute: name => ({ method: 'POST', action: 'ch.unibe.campusapp://campusapp.unibe.ch' })[name],
      querySelectorAll: () => [{ type: 'hidden', name: 'code', value: 'one-time' }, { type: 'hidden', name: 'state', value: state }],
      remove() { removed.push(this); }, submit() { submitted.push(this); }
    });
    let observer;
    const context = vm.createContext({ URLSearchParams, HTMLFormElement,
      window: { location: { origin: 'https://login.eduid.ch' }, addEventListener: () => {} },
      document: { forms: [], addEventListener: () => {} },
      MutationObserver: class { constructor(fn) { observer = fn; } observe() {} disconnect() {} },
      browser: { runtime: { sendMessage: async message => {
        sent.push(message);
        return message.type === 'EDUID_CONTEXT' ? { success: true, data: { state: 'S'.repeat(43) } } : { success: true };
      } } } });
    context.window.top = context.window;
    vm.runInContext(fs.readFileSync(new URL('eduid.js', root), 'utf8'), context);
    context.document.forms = [form]; observer(); // the form appears before the context reply
    await until(() => ours ? sent.some(m => m.type === 'EDUID_CALLBACK') : submitted.length === 1);
    assert.equal(removed.length, 1);
    if (ours) {
      assert.equal(sent.find(m => m.type === 'EDUID_CALLBACK').callback, 'ch.unibe.campusapp://campusapp.unibe.ch?code=one-time&state=' + state);
      assert.equal(restored.length, 0);
    } else {
      assert.equal(restored.length, 1); assert.ok(!sent.some(m => m.type === 'EDUID_CALLBACK'));
    }
  }
});
