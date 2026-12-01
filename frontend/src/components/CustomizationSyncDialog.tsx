import React, { useEffect, useRef } from 'react';
import { Cloud, ShieldCheck, X } from 'lucide-react';
import { t } from '../lib/i18n';
import { customizationSync, useCustomizationSync } from '../lib/customizationSync';

export const CustomizationSyncDialog: React.FC = () => {
  const { shouldPrompt, isSyncing } = useCustomizationSync();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (shouldPrompt && !dialog.open) {
      dialog.showModal();
    } else if (!shouldPrompt && dialog.open) {
      dialog.close();
    }
  }, [shouldPrompt]);

  if (!shouldPrompt) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="sync-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        void customizationSync.disableSync();
      }}
      className="m-auto w-[min(calc(100vw-2rem),28rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/60 backdrop:backdrop-blur-xs dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
    >
      <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4 dark:border-slate-800">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#0AACA5]/10 text-[#0AACA5]">
            <Cloud className="h-5 w-5" />
          </div>
          <h2 id="sync-dialog-title" className="text-base font-bold leading-snug text-slate-900 dark:text-slate-100">
            {t('sync.dialog_title')}
          </h2>
        </div>
        <button
          type="button"
          onClick={() => void customizationSync.disableSync()}
          aria-label={t('Schliessen')}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="space-y-3 px-5 py-4 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
        <p>{t('sync.dialog_description')}</p>
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200/70 bg-emerald-50/70 p-3 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>{t('sync.dialog_privacy')}</span>
        </div>
      </div>

      <div className="flex flex-col-reverse gap-2 border-t border-slate-100 px-5 py-4 sm:flex-row sm:justify-end dark:border-slate-800">
        <button
          type="button"
          disabled={isSyncing}
          onClick={() => void customizationSync.disableSync()}
          className="min-h-[44px] rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          {t('sync.dialog_decline')}
        </button>
        <button
          type="button"
          disabled={isSyncing}
          onClick={() => void customizationSync.enableSync()}
          className="min-h-[44px] rounded-xl bg-[#0AACA5] px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-[#099791] disabled:opacity-50"
        >
          {t('sync.dialog_accept')}
        </button>
      </div>
    </dialog>
  );
};
