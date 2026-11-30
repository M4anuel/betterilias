import { useId, useState } from 'react';
import { getLocale, t } from '../lib/i18n';
import type { TranslationKey } from '../lib/i18n';
import type { OutboundHistory, OutboundSample } from './api';

type Bucket = {
  start: number; end: number; requests: number; rejected: number; throttles: number;
  queued: number; active: number;
};
type Series = { key: 'requests' | 'rejected' | 'throttles' | 'queued' | 'active'; label: TranslationKey; className: string };

function count(value: number) { return new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(value); }
function clock(value: number, withDay = false) {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
  if (withDay) options.weekday = 'short';
  return new Date(value * 1000).toLocaleString(getLocale(), options);
}

function bucketize(samples: OutboundSample[], asOf: number, step: number, window: number): Bucket[] {
  const ordered = [...samples].sort((a, b) => a.minute - b.minute);
  const start = asOf - window;
  let previous = [...ordered].filter(sample => sample.minute < start).at(-1);
  return Array.from({ length: window / step }, (_, index) => {
    const from = start + index * step;
    const to = from + step;
    const interval = ordered.filter(sample => sample.minute >= from && sample.minute < to);
    const last = interval.at(-1) || previous;
    const delta = (field: 'requests' | 'rejected' | 'throttles') => Math.max(0, (last?.[field] ?? 0) - (previous?.[field] ?? 0));
    const bucket: Bucket = {
      start: from,
      end: to,
      requests: delta('requests'),
      rejected: delta('rejected'),
      throttles: delta('throttles'),
      queued: Math.max(0, ...interval.map(sample => sample.queued_peak)),
      active: Math.max(0, ...interval.map(sample => sample.active_peak)),
    };
    if (interval.length) previous = interval.at(-1);
    return bucket;
  });
}

function Chart({ title, buckets, series }: { title: string; buckets: Bucket[]; series: Series[] }) {
  const id = useId();
  const [selection, setSelection] = useState<number | null>(null);
  const index = Math.min(selection ?? buckets.length - 1, buckets.length - 1);
  const selected = buckets[index];
  const withDay = buckets.length > 12;
  const max = Math.max(1, ...series.flatMap(item => buckets.map(bucket => Number(bucket[item.key]))));
  const values = selected ? series.map(item => `${t(item.label)} ${count(Number(selected[item.key]))}`).join(', ') : t('admin.no_data');
  return <section className="admin-panel activity-chart outbound-chart" aria-labelledby={id}>
    <h3 id={id}>{title}</h3>
    <p className="admin-small">{t('admin.activity_scale', { count: count(max) })}</p>
    <div className="outbound-legend">{series.map(item => <span key={item.key}><i className={item.className} />{t(item.label)}</span>)}</div>
    <svg viewBox="0 0 480 150" role="img" aria-label={title}>
      <line x1="0" x2="480" y1="144" y2="144" stroke="currentColor" opacity="0.25" />
      {series.map(item => {
        const points = buckets.map((bucket, i) => `${buckets.length <= 1 ? 240 : i * 480 / (buckets.length - 1)},${144 - Number(bucket[item.key]) / max * 132}`).join(' ');
        return <g key={item.key} className={item.className}>
          <polyline points={points} />
          {buckets.map((bucket, i) => <circle key={i} cx={buckets.length <= 1 ? 240 : i * 480 / (buckets.length - 1)}
            cy={144 - Number(bucket[item.key]) / max * 132} r={i === index ? 4 : 2}>
            <title>{`${clock(bucket.start, withDay)}: ${t(item.label)} ${count(Number(bucket[item.key]))}`}</title>
          </circle>)}
        </g>;
      })}
    </svg>
    <div className="activity-axis" aria-hidden="true"><span>{buckets[0] && clock(buckets[0].start, withDay)}</span><span>{buckets.at(-1) && clock(buckets.at(-1)!.end, withDay)}</span></div>
    <label htmlFor={`${id}-range`} className="admin-small">{t('admin.activity_select')}</label>
    <input id={`${id}-range`} className="activity-range" type="range" min="0" max={Math.max(0, buckets.length - 1)} value={Math.max(0, index)}
      aria-valuetext={selected ? `${clock(selected.start, withDay)}–${clock(selected.end, withDay)}: ${values}` : t('admin.no_data')}
      onChange={event => setSelection(Number(event.target.value))} />
    <p className="activity-value" aria-live="polite">{selected ? `${clock(selected.start, withDay)}–${clock(selected.end, withDay)}: ${values}` : t('admin.no_data')}</p>
    <details><summary>{t('admin.activity_table')}</summary><div className="activity-table" tabIndex={0} role="region" aria-label={title}>
      <table><thead><tr><th>{t('admin.activity_interval')}</th>{series.map(item => <th key={item.key}>{t(item.label)}</th>)}</tr></thead>
        <tbody>{buckets.map((bucket, i) => <tr key={i}><td>{clock(bucket.start, withDay)}–{clock(bucket.end, withDay)}</td>{series.map(item => <td key={item.key}>{count(Number(bucket[item.key]))}</td>)}</tr>)}</tbody>
      </table></div></details>
  </section>;
}

export function OutboundCharts({ history }: { history?: OutboundHistory }) {
  if (!history || history.samples.length < 2) {
    return <section className="activity-section" id="outbound-trends" aria-labelledby="outbound-trends-title">
      <h2 id="outbound-trends-title">{t('admin.outbound_trends')}</h2>
      <p className="admin-small">{t('admin.outbound_trends_hint')}</p>
      <p className="admin-empty">{t('admin.outbound_trends_waiting')}</p>
    </section>;
  }
  const recent = bucketize(history.samples, history.as_of, 300, 3600);
  const hourly = bucketize(history.samples, history.as_of, 3600, 86400);
  const traffic: Series[] = [
    { key: 'requests' as const, label: 'admin.outbound_admitted', className: 'outbound-line-admitted' },
    { key: 'rejected' as const, label: 'admin.outbound_refused', className: 'outbound-line-rejected' },
    { key: 'throttles' as const, label: 'admin.throttles', className: 'outbound-line-throttles' },
  ];
  const pressure: Series[] = [
    { key: 'active' as const, label: 'admin.outbound_active_peak', className: 'outbound-line-active' },
    { key: 'queued' as const, label: 'admin.outbound_queued_peak', className: 'outbound-line-queued' },
  ];
  return <section className="activity-section" id="outbound-trends" aria-labelledby="outbound-trends-title">
    <h2 id="outbound-trends-title">{t('admin.outbound_trends')}</h2>
    <p className="admin-small">{t('admin.outbound_trends_hint')}</p>
    <div className="activity-charts">
      <Chart title={t('admin.outbound_request_chart')} buckets={recent} series={traffic} />
      <Chart title={t('admin.outbound_pressure_chart')} buckets={recent} series={pressure} />
      <Chart title={t('admin.outbound_hourly_chart')} buckets={hourly} series={traffic} />
      <Chart title={t('admin.outbound_hourly_pressure_chart')} buckets={hourly} series={pressure} />
    </div>
  </section>;
}
