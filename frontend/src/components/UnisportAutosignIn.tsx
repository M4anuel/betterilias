import { useId } from 'react';
import { t } from '../lib/i18n';
import { Button } from './ui/Button';

export type AutosignStatus = 'scheduled' | 'running' | 'confirmed' | 'waiting_list' | 'skipped' | 'auth_expired' | 'failed';

const statusLabels = {
  scheduled: 'unisport.autosign_scheduled',
  running: 'unisport.autosign_running',
  confirmed: 'unisport.autosign_confirmed',
  waiting_list: 'unisport.autosign_waiting_list',
  skipped: 'unisport.autosign_skipped',
  auth_expired: 'unisport.autosign_auth_expired',
  failed: 'unisport.autosign_status_failed',
} as const;

export function UnisportAutosignIn({ active, weekly, status, toggle, inDialog = false }: {
  active: boolean; weekly: boolean; status?: AutosignStatus; toggle: () => void; inDialog?: boolean;
}) {
  const description = useId();
  const mode = t(weekly ? 'unisport.autosign_weekly' : 'unisport.autosign_once');
  const statusKey = active ? statusLabels[status ?? 'scheduled'] : undefined;
  const tone = status === 'failed' || status === 'auth_expired'
    ? 'text-rose-700 dark:text-rose-300'
    : status === 'skipped' || status === 'waiting_list'
      ? 'text-amber-700 dark:text-amber-300'
      : 'text-slate-600 dark:text-slate-300';
  const showCheck = active && status !== 'failed' && status !== 'auth_expired' && status !== 'skipped';
  return <Button variant="ghost" aria-label={t('unisport.autosign_in')} aria-pressed={active} aria-describedby={description} onClick={toggle}
    className={`relative w-full !gap-1 ${inDialog
      ? 'bg-slate-100 !px-3 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700'
      : '!rounded-none !px-1'}`}>
    <span aria-hidden="true" className="order-last grid size-4 shrink-0 place-items-center">
      {showCheck && <svg className="unisport-autosign-success size-4" viewBox="0 0 26 24"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path className="unisport-autosign-ring" pathLength="1" d="M13.74 2.15 A10 10 0 1 0 21.86 10.26" />
        <path className="unisport-autosign-check" pathLength="1" d="M6.8 12.2 L10.6 16 L23.3 3.4" />
      </svg>}
    </span>
    <span className="min-w-0">
      {t('unisport.autosign_in')}
      <span className={`block text-[11px] leading-tight ${tone}`} title={t('unisport.autosign_hint')}>
        {active && statusKey ? <>{t(statusKey)} · {mode}</> : mode}
      </span>
      <span id={description} className="sr-only">{t('unisport.autosign_hint')} {mode}</span>
    </span>
  </Button>;
}
