import { KeyRound, PlugZap, RefreshCw, WifiOff, X } from 'lucide-react';
import type { AccountState } from '../lib/accountState';
import { AuthStatus } from '../types';
import { t, useLanguage } from '../lib/i18n';
import { retryConnection, useConnectionIssue, useConnectionFailureSeq } from '../lib/connection';
import { isPasskeySupported, loginWithPasskey } from '../lib/passkeys';
import { useState, useEffect } from 'react';

export function ConnectionNotice({ auth, account, landing, onConnect, onRenew }: {
  auth: AuthStatus | null; account: AccountState; landing: boolean; onConnect: () => void; onRenew: () => Promise<boolean>;
}) {
  useLanguage();
  const issue = useConnectionIssue();
  const failureSeq = useConnectionFailureSeq();
  const [retrying, setRetrying] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [dismissedAtSeq, setDismissedAtSeq] = useState<number | null>(null);
  const [renewing, setRenewing] = useState(false);
  const [renewFailed, setRenewFailed] = useState(false);
  const inactive = auth && !auth.authenticated;
  // A UniBE (Passkey) login can renew ILIAS without the extension.
  const reason = issue || (inactive ? account === 'identity' ? 'renewal' : auth.cookies_present ? 'expired' : 'signed_out' : null);
  const base = reason && reason !== 'renewal' ? reason : 'signed_out';
  const titleKey = reason === 'renewal' ? 'account.identity.title' as const : `connection.${base}.title` as const;
  const hintKey = reason === 'renewal' ? renewFailed ? 'account.identity.renew_failed' as const : 'account.identity.hint' as const : `connection.${base}.hint` as const;

  useEffect(() => {
    if (!reason) {
      setDismissedAtSeq(null);
      setPasskeyError(null);
      setRenewFailed(false);
    }
  }, [reason]);

  // If a new connection failure occurs (failureSeq updates upon reload/sync failure), the notice reappears
  const isDismissed = dismissedAtSeq !== null && dismissedAtSeq === failureSeq;
  const visible = reason && (!landing || issue) && !isDismissed;

  const handleDismiss = () => {
    setDismissedAtSeq(failureSeq);
  };

  const handlePasskeyLogin = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setPasskeyError(null);
    try {
      await loginWithPasskey();
    } catch (err) {
      setPasskeyError(err instanceof Error ? err.message : t('passkeys.login_failed'));
    } finally {
      setPasskeyBusy(false);
    }
  };

  const handleRenew = async () => {
    if (renewing) return;
    setRenewing(true);
    try { setRenewFailed(!await onRenew()); } finally { setRenewing(false); }
  };
  const showPasskey = !issue && isPasskeySupported() && (reason !== 'renewal' || renewFailed);

  return <><div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{visible ? `${t(titleKey)}. ${t(hintKey)}` : ''}</div>
    {visible && <div data-connection-notice className="shrink-0 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6">
    <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-slate-200 bg-white px-4 py-2 shadow-lg shadow-slate-900/5 dark:border-slate-700 dark:bg-slate-900">
      <div className="flex w-full min-w-0 items-start gap-3 sm:w-auto sm:flex-1 sm:items-center">
        {issue ? <WifiOff aria-hidden="true" className="h-5 w-5 shrink-0 text-slate-500 dark:text-slate-300" /> : reason === 'renewal' ? <RefreshCw aria-hidden="true" className="h-5 w-5 shrink-0 text-amber-700 dark:text-amber-300" /> : <PlugZap aria-hidden="true" className="h-5 w-5 shrink-0 text-teal-700 dark:text-teal-300" />}
        <div>
          <p className="text-sm font-semibold">{t(titleKey)}</p>
          <p className="text-xs text-slate-600 dark:text-slate-300">{t(hintKey)}</p>
          {passkeyError && <p role="status" className="mt-1 text-xs font-medium text-red-600 dark:text-red-400">{passkeyError}</p>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0 ml-auto">
        {showPasskey && (
          <button
            type="button"
            disabled={passkeyBusy}
            onClick={() => void handlePasskeyLogin()}
            className="min-h-11 inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5 text-[#0AACA5]" aria-hidden="true" />
            <span>{passkeyBusy ? t('passkeys.signing_in') : t('passkeys.sign_in')}</span>
          </button>
        )}
        {reason === 'renewal' ? <button type="button" disabled={renewing} onClick={() => void handleRenew()} className="min-h-11 inline-flex items-center gap-1.5 rounded-xl bg-[#0AACA5] px-3 text-sm font-semibold text-white hover:bg-[#099891] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:opacity-60 cursor-pointer">
          <RefreshCw aria-hidden="true" className={`h-4 w-4 ${renewing ? 'animate-spin motion-reduce:animate-none' : ''}`} />{t(renewing ? 'account.renewing' : 'account.renew')}
        </button> : <button type="button" disabled={retrying} onClick={issue ? async () => { setRetrying(true); try { await retryConnection(); } finally { setRetrying(false); } } : onConnect} className="min-h-11 rounded-xl px-3 text-sm font-semibold text-teal-800 hover:bg-teal-50 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-60 dark:text-teal-200 dark:hover:bg-teal-950 cursor-pointer">{t(retrying ? 'connection.retrying' : issue ? 'Erneut versuchen' : 'connection.connect')}</button>}
        <button type="button" onClick={handleDismiss} aria-label={t('Schliessen')} title={t('Schliessen')} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer focus-visible:outline-2">
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
    </div>
  </div>}</>;
}
