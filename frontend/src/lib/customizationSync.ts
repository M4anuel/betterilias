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
let flushTimer: number | null = null;
const listeners = new Set<() => void>();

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
  try {
    for (const [key, value] of Object.entries(settings)) {
      if (!isSyncableCustomizationKey(key) || typeof value !== 'string') continue;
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
      localStorage.setItem(key, value);
    }
    theme.applyTheme();
    const remoteLang = settings['betterilias_language'];
    if (typeof remoteLang === 'string') {
      setLanguage(remoteLang);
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
  const batch = { ...pendingPatch };
  pendingPatch = {};
  if (Object.keys(batch).length === 0) return;

  try {
    const res = await sessionFetch(`${API_BASE}/user/customizations`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expected_decision: 'enabled',
        settings: batch,
      }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.sync_decision === 'disabled' || data.conflict_disabled) {
      pendingPatch = {};
      updateSnapshot({ decision: 'disabled', shouldPrompt: false });
    }
  } catch {
    // Keep local changes; next sync or edit will retry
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

  async syncFromServer(): Promise<void> {
    if (!snapshot.authenticated) return;
    updateSnapshot({ isSyncing: true });
    try {
      const res = await sessionFetch(`${API_BASE}/user/customizations`);
      if (!res.ok) return;
      const data = await res.json();
      const serverDecision: SyncDecision =
        data.sync_decision === 'enabled' || data.sync_decision === 'disabled'
          ? data.sync_decision
          : 'unset';

      if (serverDecision === 'enabled') {
        updateSnapshot({ decision: 'enabled', shouldPrompt: false });
        const remoteSettings = (data.settings || {}) as Record<string, unknown>;
        if (Object.keys(remoteSettings).length > 0) {
          applyRemoteSettings(remoteSettings);
        } else {
          // First device enabled sync with empty server store: seed from local customizations
          const local = collectLocalCustomizations();
          if (Object.keys(local).length > 0) {
            await sessionFetch(`${API_BASE}/user/customizations`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sync_decision: 'enabled',
                settings: local,
              }),
            });
          }
        }
      } else if (serverDecision === 'disabled') {
        pendingPatch = {};
        updateSnapshot({ decision: 'disabled', shouldPrompt: false });
      } else {
        updateSnapshot({ decision: 'unset' });
      }
    } catch {
      // Fail gracefully when offline or unauthenticated
    } finally {
      updateSnapshot({ isSyncing: false });
    }
  },

  async enableSync(): Promise<void> {
    updateSnapshot({ isSyncing: true, shouldPrompt: false });
    try {
      const local = collectLocalCustomizations();
      const res = await sessionFetch(`${API_BASE}/user/customizations`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sync_decision: 'enabled',
          settings: local,
          replace: false,
        }),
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
    updateSnapshot({ isSyncing: true, shouldPrompt: false });
    try {
      const res = await sessionFetch(`${API_BASE}/user/customizations`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync_decision: 'disabled' }),
      });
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
      if (!snapshot.shouldPrompt) {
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
      }, 400);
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
