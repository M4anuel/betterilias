import { useEffect, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import {
  getUnisportCalendarExcluded,
  isUnisportCalendarSyncEnabled,
  publishUnisportCalendarSource,
  setUnisportCalendarExcluded,
  setUnisportCalendarSyncEnabled,
  type SportCalendarEntry,
} from '../lib/unisportOffers';

export type SportTableRow = {
  key: string;
  name: string;
  date: string;
  status?: string;
  calendar?: SportCalendarEntry;
  actions?: ReactNode;
  onOpen?: () => void;
};

export function UnisportPersonalTable({ label, rows, dateLabel, syncSource }: {
  label: string;
  rows: SportTableRow[];
  dateLabel: string;
  syncSource?: string;
}) {
  const source = syncSource || label;
  const [excluded, setExcluded] = useState<Set<string>>(() => getUnisportCalendarExcluded());
  const [syncEnabled, setSyncEnabled] = useState<boolean>(() => isUnisportCalendarSyncEnabled(source));
  useEffect(() => {
    publishUnisportCalendarSource(source, rows.flatMap(row => row.calendar ? [{ key: row.key, ...row.calendar }] : []));
  }, [rows, source]);
  const showActions = rows.some(row => row.actions);
  const showStatus = rows.some(row => row.status);
  const cell = 'px-2 py-1.5 align-middle sm:px-3';
  return <div className="min-w-0 space-y-2">
    <div aria-label={label} role="region" tabIndex={0}
      className="relative min-w-0 overflow-x-auto rounded-xl border border-slate-200 focus-visible:outline-2 focus-visible:outline-teal-500 dark:border-slate-700">
      <table className="w-full table-fixed text-left text-sm md:table-auto">
        <caption className="sr-only">{label}</caption>
        <thead className="bg-slate-100 dark:bg-slate-800"><tr>
          <th scope="col" className={cell}>{t('unisport.offer')}</th>
          <th scope="col" className={`${cell} hidden md:table-cell`}>{dateLabel}</th>
          {showStatus && <th scope="col" className={`${cell} hidden md:table-cell`}>{t('unisport.table_status')}</th>}
          <th scope="col" className={`${cell} w-16 md:w-auto`}>{t('unisport.table_calendar')}</th>
          {showActions && <th scope="col" className={`${cell} w-[36%] md:w-auto`}>{t('unisport.table_actions')}</th>}
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.key} className="border-t border-slate-200 dark:border-slate-700">
          <th scope="row" className={`${cell} [overflow-wrap:anywhere] md:min-w-28`}>
            {row.onOpen ? <button type="button" onClick={row.onOpen} aria-haspopup="dialog"
              className="min-h-11 cursor-pointer text-left font-semibold text-teal-800 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-teal-300">
              {row.name}
            </button> : row.name}
            <span className="block text-xs font-normal text-slate-600 dark:text-slate-300 md:hidden">
              {row.date && <span className="block">{row.date}</span>}
              {row.status && <span className="block">{row.status}</span>}
            </span>
          </th>
          <td className={`${cell} hidden min-w-24 tabular-nums md:table-cell`}>{row.date}</td>
          {showStatus && <td className={`${cell} hidden min-w-24 md:table-cell`}>{row.status}</td>}
          <td className={cell}>{row.calendar && <label className="grid size-11 cursor-pointer place-items-center rounded hover:bg-slate-100 dark:hover:bg-slate-800">
            <input type="checkbox" checked={!excluded.has(row.key)} className="size-4 accent-teal-600 focus-visible:outline-2 focus-visible:outline-teal-500"
              aria-label={t('unisport.calendar_include', { name: row.name, date: row.date })}
              onChange={event => {
                const checked = event.currentTarget.checked;
                setExcluded(previous => {
                  const next = new Set(previous);
                  if (checked) next.delete(row.key);
                  else next.add(row.key);
                  setUnisportCalendarExcluded(next);
                  return next;
                });
              }} />
          </label>}</td>
          {showActions && <td className={cell}><div className="flex flex-wrap gap-1 max-md:[&>button]:!w-full max-md:[&>button]:!min-w-0 max-md:[&>button]:!px-1 max-md:[&>button]:!text-xs max-md:[&>button]:[overflow-wrap:anywhere]">{row.actions}</div></td>}
        </tr>)}</tbody>
      </table>
    </div>
    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
      <input type="checkbox" checked={syncEnabled} className="size-4 accent-teal-600 focus-visible:outline-2 focus-visible:outline-teal-500"
        onChange={event => {
          const next = event.currentTarget.checked;
          setSyncEnabled(next);
          setUnisportCalendarSyncEnabled(source, next);
        }} />
      {t('unisport.sync_to_calendar')}
    </label>
  </div>;
}
