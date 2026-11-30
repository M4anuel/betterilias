import './ReminderBellIcon.css';

export function ReminderBellIcon({ active, swing = true, size = 22 }: {
  active: boolean; swing?: boolean; size?: number;
}) {
  return <svg width={size} height={size} data-active={active} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <g className={active && swing ? 'unisport-bell-swing' : !active ? 'unisport-bell-hover' : undefined}>
        <path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21a2.3 2.3 0 0 0 4 0" />
      </g>
      <path className="unisport-bell-wave" d="M2 8a9 9 0 0 1 3-5M22 8a9 9 0 0 0-3-5" />
    </svg>;
}
