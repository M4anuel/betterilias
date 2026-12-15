import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, LogOut, Plus, PlugZap, QrCode, RefreshCw, ShieldAlert, ShieldCheck, Trash2, User } from 'lucide-react';
import type { AccountState } from '../lib/accountState';
import { DialogShell } from './ui/DialogShell';
import { MobileSessionShare } from './MobileSessionShare';
import { DiagnosticSettings } from './DiagnosticSettings';
import { t, useLanguage } from '../lib/i18n';
import {
  deletePasskey,
  getUnibeConnection,
  isPasskeySupported,
  listPasskeys,
  loginWithPasskey,
  PasskeyItem,
  registerPasskey,
  switchUnibeAffiliation,
  UnibeConnectionInfo,
} from '../lib/passkeys';

interface ProfileSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  isAuthenticated: boolean;
  account: AccountState;
  userName?: string | null;
  onLogout: (revokeSwitch: boolean) => Promise<void> | void;
  onRenew: () => Promise<boolean>;
  onConnect?: () => void;
}

export const ProfileSettingsModal: React.FC<ProfileSettingsModalProps> = ({
  isOpen,
  onClose,
  isAuthenticated,
  account,
  userName,
  onLogout,
  onRenew,
  onConnect,
}) => {
  const language = useLanguage();
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [loadingPasskeys, setLoadingPasskeys] = useState(false);
  const [label, setLabel] = useState('');
  const [busyPasskey, setBusyPasskey] = useState(false);
  const [passkeyMessage, setPasskeyMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [unibeConn, setUnibeConn] = useState<UnibeConnectionInfo | null>(null);
  const [selectedAffiliation, setSelectedAffiliation] = useState('');
  const [affiliationBusy, setAffiliationBusy] = useState(false);
  const [affiliationMessage, setAffiliationMessage] = useState<{ text: string; error?: boolean } | null>(null);

  const [signInBusy, setSignInBusy] = useState<'passkey' | 'renew' | null>(null);
  const [signInMessage, setSignInMessage] = useState<string | null>(null);

  const supported = isPasskeySupported();
  const unibeLogin = account === 'full' || account === 'identity';
  const signedIn = unibeLogin || account === 'ilias';

  const loadPasskeys = useCallback(async () => {
    if (!isAuthenticated) {
      setPasskeys([]);
      setUnibeConn(unibeLogin ? await getUnibeConnection().catch(() => null) : null);
      return;
    }
    setLoadingPasskeys(true);
    try {
      const [items, conn] = await Promise.all([listPasskeys(), unibeLogin ? getUnibeConnection() : Promise.resolve(null)]);
      setPasskeys(items);
      setUnibeConn(conn);
      if (conn?.affiliation) setSelectedAffiliation(conn.affiliation);
      else if (conn?.affiliations?.length) setSelectedAffiliation(conn.affiliations[0]);
    } catch (err) {
      setPasskeyMessage({
        text: err instanceof Error ? err.message : t('passkeys.load_failed'),
        error: true,
      });
    } finally {
      setLoadingPasskeys(false);
    }
  }, [isAuthenticated, unibeLogin]);

  useEffect(() => {
    if (isOpen) {
      setPasskeyMessage(null);
      setAffiliationMessage(null);
      setConfirmDeleteId(null);
      setConfirmRevoke(false);
      setSignInMessage(null);
      void loadPasskeys();
    }
  }, [isOpen, loadPasskeys]);

  const handleSignIn = async (kind: 'passkey' | 'renew') => {
    if (signInBusy) return;
    setSignInBusy(kind);
    setSignInMessage(null);
    try {
      if (kind === 'passkey') await loginWithPasskey();
      else if (!await onRenew()) setSignInMessage(t('account.identity.renew_failed'));
    } catch (err) {
      setSignInMessage(err instanceof Error ? err.message : t('passkeys.login_failed'));
    } finally {
      setSignInBusy(null);
    }
  };

  const handleAffiliationApply = async () => {
    if (affiliationBusy || !unibeConn?.scope || !selectedAffiliation) return;
    setAffiliationBusy(true);
    setAffiliationMessage(null);
    try {
      await switchUnibeAffiliation(selectedAffiliation, unibeConn.scope, unibeConn.affiliation);
      const updated = await getUnibeConnection();
      setUnibeConn(updated);
      setAffiliationMessage({ text: t('profile.affiliation_updated') });
    } catch (err) {
      setAffiliationMessage({
        text: err instanceof Error ? err.message : t('unisport.ilias_connect_failed'),
        error: true,
      });
    } finally {
      setAffiliationBusy(false);
    }
  };

  const handleRegister = async (mode: 'local' | 'hybrid' = 'local') => {
    if (busyPasskey) return;
    setBusyPasskey(true);
    setPasskeyMessage(null);
    try {
      const result = await registerPasskey(label, mode);
      setLabel('');
      setPasskeys(prev => [result.passkey, ...prev]);
      setPasskeyMessage({
        text: result.linked ? t('passkeys.created_linked') : t('passkeys.created_unlinked'),
      });
    } catch (err) {
      setPasskeyMessage({
        text: err instanceof Error ? err.message : t('passkeys.register_failed'),
        error: true,
      });
    } finally {
      setBusyPasskey(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (busyPasskey) return;
    setBusyPasskey(true);
    setPasskeyMessage(null);
    try {
      await deletePasskey(id);
      setPasskeys(prev => prev.filter(item => item.id !== id));
      setConfirmDeleteId(null);
      setPasskeyMessage({ text: t('passkeys.deleted') });
    } catch (err) {
      setPasskeyMessage({
        text: err instanceof Error ? err.message : t('passkeys.delete_failed'),
        error: true,
      });
    } finally {
      setBusyPasskey(false);
    }
  };

  const handleLogout = async (revokeSwitch: boolean) => {
    if (logoutBusy) return;
    setLogoutBusy(true);
    try {
      await onLogout(revokeSwitch);
      onClose();
    } finally {
      setLogoutBusy(false);
      setConfirmRevoke(false);
    }
  };

  const formatDate = (ts: number | null) => {
    if (!ts) return t('passkeys.never_used');
    try {
      return new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-CH', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(ts * 1000));
    } catch {
      return '';
    }
  };

  return (
    <DialogShell
      open={isOpen}
      onRequestClose={onClose}
      dismissOnBackdrop
      size="medium"
      title={t('profile.title')}
      description={t('profile.subtitle')}
    >
      <div className="space-y-4">
        {/* 1. Account & Connection */}
        <section aria-labelledby="profile-account-heading" className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40 space-y-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0AACA5]/15 text-[#0AACA5]">
              <User className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 id="profile-account-heading" className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                {signedIn ? (userName || unibeConn?.user_name || t('Angemeldet')) : t('Nicht angemeldet')}
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                {t(`account.${account === 'checking' ? 'signed_out' : account}.profile_hint`)}
              </p>
            </div>
          </div>

          <dl className="grid gap-2 border-t border-slate-200/80 pt-3 text-xs dark:border-slate-700/80" data-account-state={account}>
            <div className="flex min-h-6 items-center justify-between gap-3">
              <dt className="font-semibold text-slate-700 dark:text-slate-300">{t('account.ilias_label')}</dt>
              <dd><StatusPill tone={isAuthenticated ? 'ok' : unibeLogin ? 'warn' : 'off'}>
                {t(isAuthenticated ? 'account.ilias_connected' : unibeLogin ? 'account.ilias_expired' : 'account.ilias_disconnected')}
              </StatusPill></dd>
            </div>
            <div className="flex min-h-6 items-center justify-between gap-3">
              <dt className="font-semibold text-slate-700 dark:text-slate-300">{t('account.unibe_label')}</dt>
              <dd><StatusPill tone={unibeLogin ? 'ok' : 'off'}>
                {t(unibeLogin ? 'account.unibe_active' : 'account.unibe_inactive')}
              </StatusPill></dd>
            </div>
          </dl>

          {(account === 'identity' || account === 'signed_out') && (
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              {account === 'identity' && (
                <button type="button" disabled={Boolean(signInBusy)} onClick={() => void handleSignIn('renew')}
                  className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0AACA5] px-4 py-2 text-xs font-bold text-white hover:bg-[#099891] disabled:opacity-60 transition cursor-pointer">
                  <RefreshCw className={`h-4 w-4 ${signInBusy === 'renew' ? 'animate-spin motion-reduce:animate-none' : ''}`} aria-hidden="true" />
                  <span>{t(signInBusy === 'renew' ? 'account.renewing' : 'account.renew')}</span>
                </button>
              )}
              {supported && (account === 'signed_out' || signInMessage) && (
                <button type="button" disabled={Boolean(signInBusy)} onClick={() => void handleSignIn('passkey')}
                  className={`min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold transition cursor-pointer disabled:opacity-60 ${account === 'signed_out'
                    ? 'bg-[#0AACA5] text-white hover:bg-[#099891]'
                    : 'border border-slate-200 bg-white text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800'}`}>
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                  <span>{t(signInBusy === 'passkey' ? 'passkeys.signing_in' : 'passkeys.sign_in')}</span>
                </button>
              )}
              {account === 'signed_out' && onConnect && (
                <button type="button" onClick={onConnect}
                  className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 transition cursor-pointer dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800">
                  <PlugZap className="h-4 w-4 text-[#0AACA5]" aria-hidden="true" />
                  <span>{t('connection.connect')}</span>
                </button>
              )}
            </div>
          )}
          {signInMessage && <p role="alert" className="text-xs font-medium text-red-600 dark:text-red-400">{signInMessage}</p>}

          {unibeConn?.phase === 'connected' && Array.isArray(unibeConn.affiliations) && unibeConn.affiliations.length > 0 && (
            <div className="border-t border-slate-200/80 pt-3 dark:border-slate-700/80 space-y-2">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <label htmlFor="profile-affiliation-select" className="text-xs font-semibold text-slate-700 dark:text-slate-300 shrink-0">
                  {t('unisport.affiliation')}
                </label>
                <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-end">
                  <select
                    id="profile-affiliation-select"
                    value={selectedAffiliation}
                    onChange={e => setSelectedAffiliation(e.target.value)}
                    disabled={affiliationBusy}
                    className="min-h-11 w-full sm:w-48 rounded-xl border border-slate-200 bg-white px-3 py-2 text-base md:text-xs text-slate-900 focus:border-[#0AACA5] focus:outline-hidden dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    {unibeConn.affiliations.map(item => {
                      const idx = item.lastIndexOf('@');
                      const shortLabel = idx >= 0 && idx < item.length - 1 ? item.slice(idx + 1) : item;
                      return (
                        <option key={item} value={item}>
                          {shortLabel}
                        </option>
                      );
                    })}
                  </select>
                  <button
                    type="button"
                    disabled={affiliationBusy || !selectedAffiliation}
                    onClick={() => void handleAffiliationApply()}
                    className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60 transition dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-slate-200 cursor-pointer shrink-0 whitespace-nowrap"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${affiliationBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
                    <span>{affiliationBusy ? t('profile.affiliation_applying') : t('profile.affiliation_apply')}</span>
                  </button>
                </div>
              </div>
              {affiliationMessage && (
                <p
                  role="status"
                  className={`text-xs font-medium ${
                    affiliationMessage.error ? 'text-red-600 dark:text-red-400' : 'text-teal-700 dark:text-teal-300'
                  }`}
                >
                  {affiliationMessage.text}
                </p>
              )}
            </div>
          )}
        </section>

        {/* 2. Passkeys */}
        <section aria-labelledby="profile-passkeys-heading" className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40 space-y-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[#0AACA5] shrink-0" aria-hidden="true" />
              <h3 id="profile-passkeys-heading" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {t('passkeys.title')}
              </h3>
            </div>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              {t('passkeys.description')}
            </p>
          </div>

          {!supported ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              {t('passkeys.unsupported')}
            </p>
          ) : !isAuthenticated ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {t(account === 'identity' ? 'account.identity.passkeys_hint' : 'passkeys.sign_in_required')}
            </p>
          ) : (
            <>
              <form
                onSubmit={e => {
                  e.preventDefault();
                  void handleRegister('local');
                }}
                className="space-y-2"
              >
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <input
                    type="text"
                    value={label}
                    onChange={e => setLabel(e.target.value)}
                    maxLength={80}
                    aria-label={t('passkeys.label_placeholder')}
                    placeholder={t('passkeys.label_placeholder')}
                    className="min-h-11 w-full sm:flex-1 sm:max-w-xs rounded-xl border border-slate-200 bg-white px-3 py-2 text-base md:text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#0AACA5] focus:outline-hidden dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  <div className="flex flex-col sm:flex-row gap-2 sm:ml-auto">
                    <button
                      type="submit"
                      disabled={busyPasskey}
                      className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#0AACA5] px-4 py-2 text-xs font-bold text-white hover:bg-[#099891] disabled:opacity-60 transition cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>{busyPasskey ? t('passkeys.creating') : t('passkeys.add')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyPasskey}
                      onClick={() => void handleRegister('hybrid')}
                      className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60 transition dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      <QrCode className="h-4 w-4 text-[#0AACA5]" aria-hidden="true" />
                      <span>{t('passkeys.add_phone_qr')}</span>
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {t('passkeys.phone_qr_hint')}
                </p>
              </form>

              {passkeyMessage && (
                <p
                  role="status"
                  className={`rounded-xl px-3 py-2 text-xs font-medium ${
                    passkeyMessage.error
                      ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
                      : 'bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-200'
                  }`}
                >
                  {passkeyMessage.text}
                </p>
              )}

              {loadingPasskeys ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">{t('passkeys.loading')}</p>
              ) : passkeys.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400">{t('passkeys.empty')}</p>
              ) : (
                <ul className="space-y-2">
                  {passkeys.map(item => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-800/60"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                            {item.label}
                          </span>
                          {item.linked && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                              <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                              {t('passkeys.linked_badge')}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {t('passkeys.created')}: {formatDate(item.created_at)} · {t('passkeys.last_used')}: {formatDate(item.last_used_at)}
                        </p>
                      </div>

                      {confirmDeleteId === item.id ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyPasskey}
                            onClick={() => void handleDelete(item.id)}
                            className="min-h-11 rounded-xl bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                          >
                            {t('passkeys.confirm_delete')}
                          </button>
                          <button
                            type="button"
                            disabled={busyPasskey}
                            onClick={() => setConfirmDeleteId(null)}
                            className="min-h-11 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            {t('Abbrechen')}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(item.id)}
                          aria-label={`${t('passkeys.delete')} ${item.label}`}
                          className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-slate-500 hover:bg-red-50 hover:text-red-600 dark:text-slate-400 dark:hover:bg-red-950/40 dark:hover:text-red-400 transition cursor-pointer"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>

        {/* 3. Mobile Handoff */}
        <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40">
          <MobileSessionShare isAuthenticated={isAuthenticated} />
        </div>

        {/* 4. Error Diagnostics */}
        <div className="rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-800/40">
          <DiagnosticSettings />
        </div>

        {/* 5. Sign Out & SWITCH Token Revocation */}
        {signedIn && (
          <section aria-labelledby="profile-security-heading" className="rounded-2xl border border-red-200/80 bg-red-50/30 p-4 dark:border-red-900/40 dark:bg-red-950/15 space-y-3">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-red-500 shrink-0" aria-hidden="true" />
              <h3 id="profile-security-heading" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                {t('profile.session_actions')}
              </h3>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <button
                type="button"
                disabled={logoutBusy}
                onClick={() => void handleLogout(false)}
                className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60 transition dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0 whitespace-nowrap"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                <span>{t('profile.logout_device')}</span>
              </button>

              {!confirmRevoke ? (
                <button
                  type="button"
                  disabled={logoutBusy}
                  onClick={() => setConfirmRevoke(true)}
                  className="min-h-11 w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-red-50 px-4 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60 transition dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/60 cursor-pointer shrink-0 whitespace-nowrap"
                >
                  <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                  <span>{t('profile.revoke_switch')}</span>
                </button>
              ) : (
                <div className="w-full rounded-xl border border-red-200 bg-red-50 p-3 dark:border-red-900/60 dark:bg-red-950/30 space-y-2">
                  <p className="text-xs text-red-800 dark:text-red-200">
                    {t('profile.revoke_confirm_hint')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={logoutBusy}
                      onClick={() => void handleLogout(true)}
                      className="min-h-11 rounded-xl bg-red-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                    >
                      {t('profile.revoke_confirm_button')}
                    </button>
                    <button
                      type="button"
                      disabled={logoutBusy}
                      onClick={() => setConfirmRevoke(false)}
                      className="min-h-11 rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 cursor-pointer"
                    >
                      {t('Abbrechen')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </div>
    </DialogShell>
  );
};

function StatusPill({ tone, children }: { tone: 'ok' | 'warn' | 'off'; children: React.ReactNode }) {
  const styles = {
    ok: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300',
    warn: 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300',
    off: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  }[tone];
  const dot = { ok: 'bg-emerald-500', warn: 'bg-amber-500', off: 'bg-slate-400' }[tone];
  return <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-semibold ${styles}`}>
    <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden="true" />{children}
  </span>;
}
