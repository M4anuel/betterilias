import { useSyncExternalStore } from 'react';
import { API_BASE, sessionFetch } from './api';
import { setLanguage } from './i18n';
import { theme } from './theme';
import {
  CUSTOMIZATION_CHANGED_EVENT,
  CUSTOMIZATIONS_SYNCED_EVENT,
  isSyncableCustomizationKey,
} from './syncEvents';

export { CUSTOMIZATION_CHANGED_EVENT, CUSTOMIZATIONS_SYNCED_EVENT, isSyncableCustomizationKey };

export type SyncDecision = 'unset' | 'enabled' | 'disabled';

const SYNC_DECISION_KEY = 'betterilias_sync_decision';

interface SyncSnapshot {
  decision: SyncDecision;
  shouldPrompt: boolean;
  isSyncing: boolean;
  authenticated: boolean;
}

let snapshot: SyncSnapshot = {
  decision: readStoredDecision(),
  shouldPrompt: false,
  isSyncing: false,
  authenticated: false,
};

let isApplyingRemote = false;
let pendingPatch: Record<string, string | null> = {};
let inFlightPatch: Record<string, string | null> = {};
let flushTimer: number | null = null;
let isFlushingPatch = false;
let failedPatchAttempts = 0;
let serverSyncRequest: Promise<void> | null = null;
let customizationRequestQueue: Promise<void> = Promise.resolve();
let serverSyncRetryTimer: number | null = null;
let serverSyncRetryAttempts = 0;
const listeners = new Set<() => void>();

const CUSTOMIZATION_PUT_TIMEOUT_MS = 5_000;

function putCustomizations(payload: Record<string, unknown>): Promise<Response> {
  const request = customizationRequestQueue.then(async () => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort(new DOMException('Customization request timed out', 'AbortError'));
    }, CUSTOMIZATION_PUT_TIMEOUT_MS);
    try {
      return await sessionFetch(`${API_BASE}/user/customizations`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(timeout);
    }
  });
  customizationRequestQueue = request.then(() => undefined, () => undefined);
  return request;
}

function getCustomizations(): Promise<Response> {
  const request = customizationRequestQueue.then(() => sessionFetch(`${API_BASE}/user/customizations`));
  customizationRequestQueue = request.then(() => undefined, () => undefined);
  return request;
}

function retryServerSync(forceForCookieSession: boolean): void {
  if (serverSyncRetryTimer !== null || serverSyncRetryAttempts >= 3 ||
      (!snapshot.authenticated && !forceForCookieSession)) return;
  const delay = 500 * (2 ** serverSyncRetryAttempts++);
  serverSyncRetryTimer = window.setTimeout(() => {
    serverSyncRetryTimer = null;
    void customizationSync.syncFromServer(forceForCookieSession);
  }, delay);
}

function readStoredDecision(): SyncDecision {
  try {
    const val = localStorage.getItem(SYNC_DECISION_KEY);
    if (val === 'enabled' || val === 'disabled' || val === 'unset') return val;
  } catch {
    // Storage may be unavailable
  }
  return 'unset';
}

function writeStoredDecision(decision: SyncDecision): void {
  try {
    localStorage.setItem(SYNC_DECISION_KEY, decision);
  } catch {
    // Storage may be unavailable
  }
}

function updateSnapshot(patch: Partial<SyncSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  if (patch.decision !== undefined) {
    writeStoredDecision(patch.decision);
  }
  for (const listener of listeners) listener();
}

const VIDEO_SYNC_PREFIX = 'betterilias_video_progress_sync_';
const VIDEO_LOCAL_PREFIX = 'betterilias_video_progress_';
const UNISPORT_PREFS_SYNC_KEY = 'betterilias_unisport_preferences_sync';
const UNISPORT_PREFS_LOCAL_PREFIX = 'betterilias_unisport_preferences:';

function isNonEmptyUnisportPrefs(raw: string): boolean {
  try {
    const p = JSON.parse(raw);
    return Boolean(p?.sports?.length || p?.offers?.length || p?.reminders?.length || p?.autoSignIn?.length);
  } catch {
    return false;
  }
}

function currentSessionScope(): string {
  try {
    return encodeURIComponent(localStorage.getItem('betterilias_session_id') || 'local');
  } catch {
    return 'local';
  }
}

export function collectLocalCustomizations(): Record<string, string> {
  const result: Record<string, string> = {};
  const scopePrefix = `${VIDEO_LOCAL_PREFIX}${currentSessionScope()}_`;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const val = localStorage.getItem(key);
      if (val === null) continue;
      if (key.startsWith(scopePrefix)) {
        const suffix = key.slice(scopePrefix.length);
        result[`${VIDEO_SYNC_PREFIX}${suffix}`] = val;
        continue;
      }
      if (key.startsWith(UNISPORT_PREFS_LOCAL_PREFIX)) {
        if (!result[UNISPORT_PREFS_SYNC_KEY] || isNonEmptyUnisportPrefs(val)) {
          result[UNISPORT_PREFS_SYNC_KEY] = val;
        }
        continue;
      }
      if (isSyncableCustomizationKey(key)) {
        result[key] = val;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return result;
}

function applyRemoteSettings(settings: Record<string, unknown>): void {
  isApplyingRemote = true;
  const scopePrefix = `${VIDEO_LOCAL_PREFIX}${currentSessionScope()}_`;
  const hasCanonicalUnisport = UNISPORT_PREFS_SYNC_KEY in settings;
  try {
    for (const [key, value] of Object.entries(settings)) {
      if (typeof value !== 'string') continue;
      if (key.startsWith(UNISPORT_PREFS_LOCAL_PREFIX)) {
        if (hasCanonicalUnisport) continue;
        const existingSync = localStorage.getItem(UNISPORT_PREFS_SYNC_KEY);
        if (existingSync && isNonEmptyUnisportPrefs(existingSync) && !isNonEmptyUnisportPrefs(value)) {
          continue;
        }
        localStorage.setItem(UNISPORT_PREFS_SYNC_KEY, value);
        for (let i = 0; i < localStorage.length; i++) {
          const lk = localStorage.key(i);
          if (lk && lk.startsWith(UNISPORT_PREFS_LOCAL_PREFIX)) {
            localStorage.setItem(lk, value);
          }
        }
        continue;
      }
      if (!isSyncableCustomizationKey(key)) continue;
      if (key.startsWith(VIDEO_SYNC_PREFIX)) {
        const localKey = `${scopePrefix}${key.slice(VIDEO_SYNC_PREFIX.length)}`;
        try {
          const existing = JSON.parse(localStorage.getItem(localKey) || 'null');
          const incoming = JSON.parse(value);
          if (existing && typeof existing.updatedAt === 'number' && typeof incoming?.updatedAt === 'number' && existing.updatedAt > incoming.updatedAt) {
            continue;
          }
        } catch {
          // Overwrite malformed local entry
        }
        localStorage.setItem(localKey, value);
        continue;
      }
      if (key === UNISPORT_PREFS_SYNC_KEY) {
        localStorage.setItem(UNISPORT_PREFS_SYNC_KEY, value);
        for (let i = 0; i < localStorage.length; i++) {
          const lk = localStorage.key(i);
          if (lk && lk.startsWith(UNISPORT_PREFS_LOCAL_PREFIX)) {
            localStorage.setItem(lk, value);
          }
        }
        continue;
      }
      localStorage.setItem(key, value);
    }
    theme.applyTheme();
    const remoteLang = settings['betterilias_language'];
    if (typeof remoteLang === 'string') {
      setLanguage(remoteLang);
    }
    if ('betterilias_unisport_auto_sign_in' in settings) {
      window.dispatchEvent(new Event('betterilias-unisport-settings-changed'));
    }
    window.dispatchEvent(new CustomEvent(CUSTOMIZATIONS_SYNCED_EVENT));
  } catch {
    // Ignore storage errors
  } finally {
    isApplyingRemote = false;
  }
}

async function flushPendingPatch(): Promise<void> {
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!snapshot.authenticated || snapshot.decision !== 'enabled') {
    pendingPatch = {};
    return;
  }
  // Keep writes ordered. Without this guard, an older request can reach the
  // server after a newer one and restore stale favourites/preferences.
  if (isFlushingPatch) return;
  const batch = { ...pendingPatch };
  pendingPatch = {};
  if (Object.keys(batch).length === 0) return;

  isFlushingPatch = true;
  inFlightPatch = batch;
  try {
    const res = await putCustomizations({
      expected_decision: 'enabled',
      settings: batch,
    });
    if (!res.ok) {
      // Retry transient server/rate-limit failures. Preserve newer local
      // values if the user changed the same key while this request was open.
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        for (const [key, value] of Object.entries(batch)) {
          if (!(key in pendingPatch)) pendingPatch[key] = value;
        }
        failedPatchAttempts += 1;
      }
      return;
    }
    failedPatchAttempts = 0;
    const data = await res.json();
    if (data.sync_decision === 'disabled' || data.conflict_disabled) {
      pendingPatch = {};
      updateSnapshot({ decision: 'disabled', shouldPrompt: false });
    }
  } catch {
    // Preserve the latest local values after network failures as well.
    for (const [key, value] of Object.entries(batch)) {
      if (!(key in pendingPatch)) pendingPatch[key] = value;
    }
    failedPatchAttempts += 1;
  } finally {
    inFlightPatch = {};
    isFlushingPatch = false;
    if (Object.keys(pendingPatch).length > 0 && snapshot.authenticated && snapshot.decision === 'enabled') {
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      const delay = failedPatchAttempts
        ? Math.min(30_000, 500 * (2 ** Math.min(failedPatchAttempts - 1, 6)))
        : 0;
      flushTimer = window.setTimeout(() => { void flushPendingPatch(); }, delay);
    }
  }
}

export const customizationSync = {
  setAuthenticated(authenticated: boolean): void {
    if (snapshot.authenticated === authenticated) return;
    updateSnapshot({
      authenticated,
      shouldPrompt: authenticated ? snapshot.shouldPrompt : false,
    });
  },

  syncFromServer(forceForCookieSession = false): Promise<void> {
    if (!snapshot.authenticated && !forceForCookieSession) return Promise.resolve();
    // App startup and focus can both trigger auth checks. Share one GET so the
    // same account's settings aren't applied or backfilled concurrently.
    if (serverSyncRequest) return serverSyncRequest;
    updateSnapshot({ isSyncing: true });
    const operation = (async () => {
      try {
        const res = await getCustomizations();
        if (!res.ok) {
          if (res.status === 408 || res.status === 429 || res.status >= 500) retryServerSync(forceForCookieSession);
          return;
        }
        const data = await res.json();
        const serverDecision: SyncDecision =
          data.sync_decision === 'enabled' || data.sync_decision === 'disabled'
            ? data.sync_decision
            : 'unset';

        if (serverDecision === 'enabled') {
          updateSnapshot({ decision: 'enabled', shouldPrompt: false });
          const remoteSettings = (data.settings || {}) as Record<string, unknown>;
          if (Object.keys(remoteSettings).length > 0) {
            // A slow startup GET must not overwrite an edit made while it was
            // in flight. Local pending/in-flight changes win for their keys.
            const localEdits = { ...inFlightPatch, ...pendingPatch };
            const effectiveSettings = { ...remoteSettings };
            for (const [key, value] of Object.entries(localEdits)) {
              if (value === null) delete effectiveSettings[key];
              else effectiveSettings[key] = value;
            }
            applyRemoteSettings(effectiveSettings);
          }
          // Backfill newly syncable keys only when the server has no value for them.
          const local = collectLocalCustomizations();
          const missing: Record<string, string> = {};
          const locallyChanging = new Set([...Object.keys(inFlightPatch), ...Object.keys(pendingPatch)]);
          for (const [k, v] of Object.entries(local)) {
            if (!(k in remoteSettings) && !locallyChanging.has(k)) missing[k] = v;
          }
          if (Object.keys(missing).length > 0) {
            const saved = await putCustomizations({ expected_decision: 'enabled', settings: missing });
            if (!saved.ok) {
              if (saved.status === 408 || saved.status === 429 || saved.status >= 500) {
                retryServerSync(forceForCookieSession);
              }
              return;
            }
          }
        } else if (serverDecision === 'disabled') {
          pendingPatch = {};
          updateSnapshot({ decision: 'disabled', shouldPrompt: false });
        } else {
          updateSnapshot({ decision: 'unset' });
        }
        serverSyncRetryAttempts = 0;
      } catch {
        // Retry a few times for transient network, busy-server, and timeout
        // failures. Authentication failures settle after this small retry cap.
        retryServerSync(forceForCookieSession);
      } finally {
        updateSnapshot({ isSyncing: false });
      }
    })();
    serverSyncRequest = operation.finally(() => { serverSyncRequest = null; });
    return serverSyncRequest;
  },

  async enableSync(): Promise<void> {
    updateSnapshot({ isSyncing: true, shouldPrompt: false });
    try {
      const local = collectLocalCustomizations();
      const res = await putCustomizations({
        sync_decision: 'enabled',
        settings: local,
        replace: false,
      });
      if (res.ok) {
        const data = await res.json();
        updateSnapshot({ decision: 'enabled', shouldPrompt: false });
        if (data.settings && Object.keys(data.settings).length > 0) {
          applyRemoteSettings(data.settings);
        }
      }
    } finally {
      updateSnapshot({ isSyncing: false });
    }
  },

  async disableSync(): Promise<void> {
    pendingPatch = {};
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (serverSyncRetryTimer !== null) {
      window.clearTimeout(serverSyncRetryTimer);
      serverSyncRetryTimer = null;
    }
    serverSyncRetryAttempts = 0;
    updateSnapshot({ isSyncing: true, shouldPrompt: false });
    try {
      const res = await putCustomizations({ sync_decision: 'disabled' });
      if (res.ok) {
        updateSnapshot({ decision: 'disabled', shouldPrompt: false });
      }
    } finally {
      updateSnapshot({ isSyncing: false });
    }
  },

  dismissPrompt(): void {
    updateSnapshot({ shouldPrompt: false });
  },

  promptIfUnset(): void {
    if (snapshot.authenticated && snapshot.decision === 'unset' && !snapshot.shouldPrompt) {
      updateSnapshot({ shouldPrompt: true });
    }
  },

  handleLocalChange(key: string, value: string | null): void {
    if (isApplyingRemote || !isSyncableCustomizationKey(key)) return;
    if (!snapshot.authenticated) return;

    if (snapshot.decision === 'unset') {
      if (!snapshot.shouldPrompt && !key.startsWith(VIDEO_SYNC_PREFIX)) {
        updateSnapshot({ shouldPrompt: true });
      }
      return;
    }

    if (snapshot.decision === 'enabled') {
      pendingPatch[key] = value;
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
      }
      flushTimer = window.setTimeout(() => {
        void flushPendingPatch();
      }, 150);
    }
  },
};

if (typeof window !== 'undefined') {
  window.addEventListener(CUSTOMIZATION_CHANGED_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<{ key: string; value: string | null }>).detail;
    if (detail?.key) {
      customizationSync.handleLocalChange(detail.key, detail.value ?? null);
    }
  });
  window.addEventListener('pagehide', () => {
    if (Object.keys(pendingPatch).length > 0) void flushPendingPatch();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCustomizationSync(): SyncSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}
