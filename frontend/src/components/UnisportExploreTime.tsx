import { useRef, type PointerEvent } from 'react';
import { t } from '../lib/i18n';

export const exploreWeekdays = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'] as const;
export const defaultExploreHours: [number, number] = [7, 21];
const firstHour = 5;
const lastHour = 23;
const clock = (hour: number) => String(hour).padStart(2, '0') + ':00';
const position = (hour: number) => (hour - firstHour) / (lastHour - firstHour) * 100 + '%';

export function UnisportExploreTime({ days, hours, onDay, onHours }: {
  days: number[];
  hours: [number, number];
  onDay: (day: number) => void;
  onHours: (hours: [number, number]) => void;
}) {
  const [start, end] = hours;
  const slider = useRef<[HTMLInputElement | null, HTMLInputElement | null]>([null, null]);
  const drag = useRef<{ id: number; bound: 0 | 1 } | null>(null);

  function pointerHour(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - left - 22) / Math.max(1, width - 44);
    return Math.min(lastHour, Math.max(firstHour, firstHour + Math.round(fraction * (lastHour - firstHour))));
  }

  function move(bound: 0 | 1, hour: number) {
    onHours(bound === 0 ? [Math.min(hour, end), end] : [start, Math.max(hour, start)]);
  }
  return <>
    <fieldset className="min-w-0">
      <legend className="mb-1 text-sm font-medium">{t('calendar.rule_modal.weekdays')}</legend>
      <div className="grid grid-cols-7 gap-0.5">
        {exploreWeekdays.map((day, index) => (
          <button key={day} type="button" aria-label={t(`calendar.weekday_full.${day}`)}
            aria-pressed={days.includes(index)} onClick={() => onDay(index)}
            className="min-h-11 !min-w-0 cursor-pointer rounded-md border border-slate-300 text-xs font-medium hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-500 aria-pressed:border-teal-700 aria-pressed:bg-teal-700 aria-pressed:text-white dark:border-slate-600 dark:hover:bg-slate-800 dark:aria-pressed:border-teal-400 dark:aria-pressed:bg-teal-400 dark:aria-pressed:text-slate-950">
            {t(`calendar.weekday.${day}`)}
          </button>
        ))}
      </div>
    </fieldset>
    <fieldset className="min-w-0">
      <legend className="text-sm font-medium">{t('unisport.time')}</legend>
      <div className="flex justify-between text-xs tabular-nums" aria-hidden="true">
        <span>{clock(start)}</span><span>{clock(end)}</span>
      </div>
      <div className="relative h-11 touch-none cursor-pointer"
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          const hour = pointerHour(event);
          const bound = start === end ? (hour < start || start === lastHour ? 0 : 1)
            : Math.abs(hour - start) <= Math.abs(hour - end) ? 0 : 1;
          drag.current = { id: event.pointerId, bound };
          event.currentTarget.setPointerCapture(event.pointerId);
          slider.current[bound]?.focus();
          move(bound, hour);
        }}
        onPointerMove={event => {
          if (drag.current?.id === event.pointerId) move(drag.current.bound, pointerHour(event));
        }}
        onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}>
        <div aria-hidden="true" className="absolute inset-x-[22px] top-1/2 h-1 -translate-y-1/2 rounded-full bg-slate-200 dark:bg-slate-700">
          <div className="absolute inset-y-0 rounded-full bg-teal-600 dark:bg-teal-400"
            style={{ left: position(start), right: position(lastHour - end + firstHour) }} />
        </div>
        <input type="range" min={firstHour} max={lastHour} step={1} value={start}
          ref={element => { slider.current[0] = element; }}
          aria-label={t('unisport.starts_after')} aria-valuetext={clock(start)}
          onChange={event => move(0, event.currentTarget.valueAsNumber)}
          className="unisport-time-thumb absolute inset-0 m-0 h-11 w-full focus:z-10" />
        <input type="range" min={firstHour} max={lastHour} step={1} value={end}
          ref={element => { slider.current[1] = element; }}
          aria-label={t('unisport.starts_before')} aria-valuetext={clock(end)}
          onChange={event => move(1, event.currentTarget.valueAsNumber)}
          className="unisport-time-thumb absolute inset-0 m-0 h-11 w-full focus:z-10" />
      </div>
      <div className="flex justify-between text-xs tabular-nums text-slate-600 dark:text-slate-400" aria-hidden="true">
        <span>{clock(firstHour)}</span><span>{clock(lastHour)}</span>
      </div>
    </fieldset>
  </>;
}
