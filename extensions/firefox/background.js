// background.js - BetterIlias Companion Background Service Worker / Script
if (typeof importScripts === 'function') importScripts('i18n.js', 'toolbar.js', 'request.js');
if (typeof importScripts === 'function') importScripts('unisport.js');
if (typeof importScripts === 'function') importScripts('language.js');
if (typeof importScripts === 'function') importScripts('logout.js');
if (typeof importScripts === 'function') importScripts('unibe.js');
if (typeof importScripts === 'function') importScripts('unisport-participants.js');
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

let syncDebounceTimeout = null;
let isSyncing = false;
let syncGeneration = 0;
let syncPending = false;
let pendingForce = false;
let lastAttemptTime = 0;

function isIliasAuthCookie(name) {
  if (!name || typeof name !== 'string') return false;
  if (name.includes('|') || name.includes('{') || name.includes('}') || name.includes('[') || name.includes(']')) return false;
  return name === 'PHPSESSID' || name.startsWith('_shibsession_') || name === 'ilClientId' || name.startsWith('il_');
}

async function getStoredSettings() {
  try {
    const stored = await browserAPI.storage.local.get([
      'serverUrl',
      'frontendUrl',
      'autoSyncEnabled',
      'authMethod',
      'sessionId',
      'lastSyncSignature',
      'lastSyncTime',
      'language',
      'logoutPaused'
    ]);
    return {
      serverUrl: (stored.serverUrl || 'http://localhost:8000').replace(/\/+$/, ''),
      frontendUrl: (stored.frontendUrl || 'http://localhost:5173').replace(/\/+$/, ''),
      autoSyncEnabled: stored.authMethod === 'legacy' && stored.autoSyncEnabled !== false,
      authMethod: stored.authMethod || 'unibe',
      sessionId: stored.sessionId || null,
      lastSyncSignature: stored.lastSyncSignature || null,
      lastSyncTime: stored.lastSyncTime || 0,
      language: stored.language || 'de',
      logoutPaused: stored.logoutPaused === true,
    };
  } catch (error) {
    console.warn('[BetterIlias Background] Could not read settings:', error);
    return {
      serverUrl: 'http://localhost:8000',
      frontendUrl: 'http://localhost:5173',
      autoSyncEnabled: false,
      authMethod: 'unibe',
      sessionId: null,
      lastSyncSignature: null,
      lastSyncTime: 0,
      language: 'de',
    };
  }
}

async function fetchCookies() {
  const cookies = new Map();
  for (const query of [
    { url: 'https://ilias.unibe.ch/' },
    { domain: 'ilias.unibe.ch' },
    { domain: 'ilias.unibe.ch', firstPartyDomain: null }
  ]) {
    try {
      const list = await browserAPI.cookies.getAll(query);
      for (const cookie of list) {
        if (cookie.name && cookie.value && isIliasAuthCookie(cookie.name)) {
          cookies.set(cookie.name, cookie.value);
        }
      }
    } catch (_) { /* Query support differs between browsers. */ }
  }
  if (!cookies.has('ilClientId')) cookies.set('ilClientId', 'ilias3_unibe');
  return Object.fromEntries(cookies);
}

async function notifyTabs(frontendUrl, sessionId, manual = false) {
  if (!sessionId) return;
  try {
    const tabs = await browserAPI.tabs.query({});
    for (const tab of tabs) {
      if (tab.url && tab.id) {
        const u = tab.url;
        if (
          u.startsWith(frontendUrl) ||
          u.includes('localhost:5173') ||
          u.includes('127.0.0.1:5173') ||
          u.includes('localhost:8000') ||
          u.includes('127.0.0.1:8000')
        ) {
          try {
            await browserAPI.tabs.sendMessage(tab.id, {
              type: 'BETTERILIAS_SESSION_SYNCED',
              sessionId, manual,
            });
          } catch (_) {
            // Tab might not be ready or has closed
          }
        }
      }
    }
  } catch (e) {
    console.warn('[BetterIlias Background] Failed to notify tabs:', e);
  }
}

function updateBadge(status, options) {
  void BetterIliasToolbar.setStatus(status, options);
}

async function checkAndAutoSync(force = false) {
  if (isSyncing) { if (force) { syncPending = true; pendingForce = true; } return { status: 'in_progress' }; }
  if (!force && Date.now() - lastAttemptTime < 15000) {
    return { status: 'cooldown' };
  }
  lastAttemptTime = Date.now();
  isSyncing = true;
  const generation = syncGeneration;
  const superseded = () => { if (generation === syncGeneration) return false; syncPending = true; return true; };
  try {
    const settings = await getStoredSettings();
    if (superseded()) return { status: 'superseded' };
    BetterIliasI18n.setLanguage(settings.language);
    if(settings.logoutPaused) { updateBadge('unauthenticated');return {status:'signed_out'}; }
    if (settings.authMethod !== 'legacy') return { status: 'unibe' };
    if (!settings.autoSyncEnabled && !force) {
      updateBadge('disabled');
      return { status: 'disabled' };
    }

    updateBadge('checking');
    const cookies = await fetchCookies();
    if (superseded()) return { status: 'superseded' };
    const hasPhp = Boolean(cookies.PHPSESSID);
    const shibEntry = Object.entries(cookies).find(([k]) => k.startsWith('_shibsession_'));
    if (!hasPhp) {
      updateBadge('unauthenticated');
      await browserAPI.storage.local.set({ lastSyncSignature: null, lastSyncTime: 0 }).catch(() => {});
      return { status: 'unauthenticated', hasPhp, verified: false };
    }

    const currentSignature = `${cookies.PHPSESSID}:${shibEntry ? shibEntry[1] : ''}`;
    const fiveMinutes = 5 * 60 * 1000;
    const isRecent =
      settings.lastSyncSignature === currentSignature &&
      Date.now() - settings.lastSyncTime < fiveMinutes;

    if (!force && isRecent && settings.sessionId) {
      updateBadge('synced');
      return { status: 'cached', sessionId: settings.sessionId };
    }

    // Call BetterIlias backend auth sync
    const source = typeof browser !== 'undefined' ? 'firefox_extension' : 'chrome_extension';
    const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'BetterIlias Extension';

    const { response, data } = await BetterIliasRequest(`${settings.serverUrl}/api/auth/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': settings.language,
      },
      body: JSON.stringify({
        cookies,
        session_id: settings.sessionId || null,
        source,
        user_agent: userAgent,
      }),
    }, 'Session verification timed out.');
    if (superseded()) return { status: 'superseded' };
    if (response.ok && data.success && data.authenticated && data.session_id) {
      await browserAPI.storage.local.set({
        sessionId: data.session_id,
        lastSyncSignature: currentSignature,
        lastSyncTime: Date.now(),
        userName: data.user_name || null,
      });

      if (superseded()) return { status: 'superseded' };
      updateBadge('synced');
      await notifyTabs(settings.frontendUrl, data.session_id, force);

      return {
        status: 'synced',
        sessionId: data.session_id,
        userName: data.user_name,
        authenticated: true,
      };
    }

    if (response.status === 401 || response.status === 403 || (response.ok && data.authenticated === false)) {
      updateBadge('unauthenticated');
      await browserAPI.storage.local.set({ lastSyncSignature: null, lastSyncTime: 0 }).catch(() => {});
      return { status: 'unauthenticated', hasPhp, verified: false, detail: data.detail || data.message };
    }
    updateBadge('error');
    await browserAPI.storage.local.set({ lastSyncSignature: null, lastSyncTime: 0 }).catch(() => {});
    return { status: 'failed', detail: data.detail || data.message };
  } catch (err) {
    if (superseded()) return { status: 'superseded' };
    updateBadge('error');
    await browserAPI.storage.local.set({ lastSyncSignature: null, lastSyncTime: 0 }).catch(() => {});
    console.warn('[BetterIlias Background] Auto-sync encountered error:', err);
    return { status: 'error', error: err.message };
  } finally {
    isSyncing = false;
    if (syncPending) {
      const forceNext = pendingForce;
      syncPending = false; pendingForce = false; lastAttemptTime = 0;
      scheduleSyncDebounced(0, forceNext);
    }
  }
}

function scheduleSyncDebounced(delay = 2500, force = false) {
  if (syncDebounceTimeout) clearTimeout(syncDebounceTimeout);
  syncDebounceTimeout = setTimeout(() => {
    checkAndAutoSync(force);
  }, delay);
}

// 1. Listen for ILIAS cookie changes (strictly auth cookies, never media/preferences)
if (browserAPI.cookies && browserAPI.cookies.onChanged) {
  browserAPI.cookies.onChanged.addListener((changeInfo) => {
    const name = changeInfo?.cookie?.name || '';
    if (name === 'PHPSESSID' || name.startsWith('_shibsession_')) {
      ++syncGeneration;
      if (isSyncing) syncPending = true;
      // Cookie changes invalidate the previous successful verification immediately.
      updateBadge('checking', { legacyOnly: true });
      lastAttemptTime = 0;
      browserAPI.storage.local.set({ lastSyncSignature: null, lastSyncTime: 0 }).catch(() => {});
      scheduleSyncDebounced(2500);
    }
  });
}

// 2. Listen for runtime messages
browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'CHECK_AND_AUTO_SYNC') {
    checkAndAutoSync(Boolean(message.force)).then((result) => {
      sendResponse(result);
    });
    return true; // Keep channel open for async response
  }

  if (message.type === 'GET_AUTO_SYNC_STATUS') {
    getStoredSettings().then((settings) => {
      sendResponse(settings);
    });
    return true;
  }

  if (message.type === 'SET_AUTO_SYNC_ENABLED') {
    ++syncGeneration;
    browserAPI.storage.local.set({ autoSyncEnabled: Boolean(message.enabled) }).then(() => {
      if (message.enabled) {
        checkAndAutoSync(true);
      }
      sendResponse({ success: true });
    });
    return true;
  }

  return false;
});

// 3. Periodic alarm (every 5 minutes)
if (browserAPI.alarms) {
  try {
    browserAPI.alarms.create('betterilias_periodic_sync', { periodInMinutes: 5 });
    browserAPI.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === 'betterilias_periodic_sync') {
        checkAndAutoSync(false);
      }
    });
  } catch (e) {
    console.warn('[BetterIlias Background] Alarm setup failed:', e);
  }
}

// 4. Initial check when background starts / extension installs
if (browserAPI.runtime?.onInstalled) {
  browserAPI.runtime.onInstalled.addListener(() => {
    checkAndAutoSync(true);
  });
}

if (browserAPI.runtime?.onStartup) {
  browserAPI.runtime.onStartup.addListener(() => {
    checkAndAutoSync(true);
  });
}

// Run initial check on load
checkAndAutoSync(false);
