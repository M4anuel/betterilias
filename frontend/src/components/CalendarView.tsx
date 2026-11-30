import { ErrorNotice } from './ErrorNotice';
import { useConnectionRetry } from '../lib/connection';
import { SyncIndicator } from './SyncIndicator';
import { SyncRefreshControl } from './SyncRefreshControl';
import { customizationSync } from '../lib/customizationSync';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Calendar as CalendarIcon,
  Clock,
  MapPin,
  Plus,
  RefreshCw,
  Download,
  Share2,
  Edit3,
  Copy,
  Trash2,
  ChevronLeft,
  ChevronRight,
  Check,
  AlertTriangle,
  Info,
  X,
  Eye,
  EyeOff,
  Upload,
  KeyRound,
  ExternalLink,
  BookOpen,
  FileText,
  Sparkles,
  Filter,
  BellOff,
  Bell,
} from 'lucide-react';
import {
  CalendarEvent,
  CalendarSubscriptionResponse,
  CalendarViewMode,
  CourseCalendarFeedStatus,
  CourseCalendarInfo,
  CourseItem,
  CourseScheduleRule,
  CourseScheduleRuleInput,
  SemesterCalendarResponse,
} from '../types';
import { api } from '../lib/api';
import { cache } from '../lib/cache';
import { t, useLanguage } from '../lib/i18n';
import { getCurrentSemester, getSemesterOrderKey } from '../lib/semesterUtils';
import {
  getSyncedUnisportCalendarEntries,
  UNISPORT_CALENDAR_COURSE_ID,
  type SyncedSportCalendarEntry,
} from '../lib/unisportOffers';
import { useMobileViewport } from '../lib/useMobileViewport';

interface CalendarViewProps {
  selectedSemester: string;
  coursesList: CourseItem[];
  onSelectCourse: (courseRefId: string) => void;
  onSelectExercise?: (courseRefId: string, exerciseRefId: string) => void;
  onOpenUnisport?: () => void;
}

const COURSE_COLOR_PALETTE = [
  '#0AACA5',
  '#2563EB',
  '#7C3AED',
  '#DB2777',
  '#EA580C',
  '#16A34A',
  '#0284C7',
  '#9333EA',
  '#DC2626',
  '#D97706',
  '#059669',
  '#4F46E5',
];

const ILIAS_DEFAULT_AGENDA_COLORS = new Set([
  '#F47C94',
  '#98B3CE',
  '#ADD8E6',
  '#AE98CE',
  '#B4CDCD',
  '#EEEED1',
  '#FFEC8B',
]);

function normalizeHexColor(raw: string | undefined | null, fallback = '#0aaca5'): string {
  const cleaned = (raw || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(cleaned) ? cleaned.toLowerCase() : fallback;
}

function isUsableCourseColor(raw: string | undefined | null, allowIliasDefault = false): boolean {
  const cleaned = (raw || '').trim().toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(cleaned)) return false;
  if (!allowIliasDefault && ILIAS_DEFAULT_AGENDA_COLORS.has(cleaned)) return false;
  return true;
}

function pickRandomCourseColor(existingColors: Record<string, string>): string {
  const counts = new Map<string, number>();
  for (const c of COURSE_COLOR_PALETTE) {
    counts.set(c.toUpperCase(), 0);
  }
  for (const col of Object.values(existingColors)) {
    const upper = (col || '').toUpperCase();
    if (counts.has(upper)) {
      counts.set(upper, (counts.get(upper) || 0) + 1);
    }
  }
  let minCount = Infinity;
  for (const cnt of counts.values()) {
    if (cnt < minCount) minCount = cnt;
  }
  const candidates = COURSE_COLOR_PALETTE.filter(
    (c) => (counts.get(c.toUpperCase()) || 0) === minCount
  );
  const pool = candidates.length > 0 ? candidates : COURSE_COLOR_PALETTE;
  return pool[Math.floor(Math.random() * pool.length)];
}

const TIME_SLOT_PRESETS = [
  { label: '08:15–10:00', start: '08:15', end: '10:00' },
  { label: '10:15–12:00', start: '10:15', end: '12:00' },
  { label: '12:15–14:00', start: '12:15', end: '14:00' },
  { label: '14:15–16:00', start: '14:15', end: '16:00' },
  { label: '16:15–18:00', start: '16:15', end: '18:00' },
];

const WEEKDAY_SHORT_KEYS = [
  'calendar.weekday.mon_short',
  'calendar.weekday.tue_short',
  'calendar.weekday.wed_short',
  'calendar.weekday.thu_short',
  'calendar.weekday.fri_short',
  'calendar.weekday.sat_short',
  'calendar.weekday.sun_short',
] as const;

const WEEKDAY_LONG_KEYS = [
  'calendar.weekday.mon',
  'calendar.weekday.tue',
  'calendar.weekday.wed',
  'calendar.weekday.thu',
  'calendar.weekday.fri',
  'calendar.weekday.sat',
  'calendar.weekday.sun',
] as const;

const CURRENT_SEMESTER_TTL_MS = 6 * 3600 * 1000; // 6 hours for current-semester courses
const HOUR_HEIGHT_PX = 46;

function parseYmd(dateStr: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 12, 0, 0);
}

function formatYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getMondayOfWeek(d: Date): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0);
  const jsDay = copy.getDay(); // 0=Sun..6=Sat
  const diff = jsDay === 0 ? -6 : 1 - jsDay;
  copy.setDate(copy.getDate() + diff);
  return copy;
}

function addDays(d: Date, days: number): Date {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0);
  copy.setDate(copy.getDate() + days);
  return copy;
}

function timeToMinutes(timeStr: string): number {
  const [h, m] = (timeStr || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function formatTimestampAge(isoOrMs?: string | number | null, lang: string = 'de'): string {
  if (!isoOrMs) return '—';
  const tsMs = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(tsMs)) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - tsMs) / 1000));
  try {
    const rtf = new Intl.RelativeTimeFormat(lang === 'en' ? 'en' : 'de', { numeric: 'auto' });
    if (diffSec < 60) return rtf.format(0, 'minute');
    if (diffSec < 3600) return rtf.format(-Math.floor(diffSec / 60), 'minute');
    if (diffSec < 86400) return rtf.format(-Math.floor(diffSec / 3600), 'hour');
    if (diffSec < 86400 * 30) return rtf.format(-Math.floor(diffSec / 86400), 'day');
    return rtf.format(-Math.floor(diffSec / (86400 * 30)), 'month');
  } catch {
    return new Date(tsMs).toLocaleDateString();
  }
}

function isCourseAutoSyncNeeded(
  existing: CourseCalendarInfo | undefined,
  courseSemester: string | null | undefined,
  currentSem: string
): boolean {
  if (!existing) return true;
  const status = existing.status || existing.feed_status || 'not_imported';
  if (status === 'not_imported' || status === 'not_checked' || !existing.last_imported_at) {
    return true;
  }
  const checkedTerminal =
    status === 'imported_with_lectures' ||
    status === 'imported_deadlines_only' ||
    status === 'valid_empty';

  const normCourseSem = (courseSemester || existing.semester || '').trim().toUpperCase();
  const normCurrSem = currentSem.trim().toUpperCase();

  // Past-semester courses and undated groups are cached indefinitely once checked
  if (normCourseSem !== normCurrSem) {
    return !checkedTerminal;
  }

  // Current-semester courses are re-checked if older than CURRENT_SEMESTER_TTL_MS (6h)
  const tsMs = Date.parse(existing.last_imported_at);
  if (!Number.isFinite(tsMs)) return true;
  return Date.now() - tsMs > CURRENT_SEMESTER_TTL_MS;
}

interface PositionedEvent {
  event: CalendarEvent;
  topPct: number;
  heightPct: number;
  durationMin: number;
  colIndex: number;
  colCount: number;
}

function layoutDayEvents(
  events: CalendarEvent[],
  gridStartMin: number,
  gridEndMin: number
): PositionedEvent[] {
  const timed = events
    .filter((e) => !e.all_day && !e.is_cancelled)
    .sort((a, b) => {
      const diff = timeToMinutes(a.start_time_str) - timeToMinutes(b.start_time_str);
      if (diff !== 0) return diff;
      return timeToMinutes(b.end_time_str) - timeToMinutes(a.end_time_str);
    });

  const totalRange = Math.max(60, gridEndMin - gridStartMin);
  const clusters: CalendarEvent[][] = [];
  let currentCluster: CalendarEvent[] = [];
  let clusterMaxEnd = -1;

  for (const ev of timed) {
    const startMin = timeToMinutes(ev.start_time_str);
    const endMin = Math.max(startMin + 30, timeToMinutes(ev.end_time_str));
    if (currentCluster.length === 0 || startMin < clusterMaxEnd) {
      currentCluster.push(ev);
      clusterMaxEnd = Math.max(clusterMaxEnd, endMin);
    } else {
      clusters.push(currentCluster);
      currentCluster = [ev];
      clusterMaxEnd = endMin;
    }
  }
  if (currentCluster.length > 0) {
    clusters.push(currentCluster);
  }

  const result: PositionedEvent[] = [];
  for (const cluster of clusters) {
    const colEnds: number[] = [];
    const placements: { event: CalendarEvent; colIndex: number }[] = [];

    for (const ev of cluster) {
      const startMin = timeToMinutes(ev.start_time_str);
      const endMin = Math.max(startMin + 30, timeToMinutes(ev.end_time_str));
      let assignedCol = -1;
      for (let c = 0; c < colEnds.length; c++) {
        if (colEnds[c] <= startMin) {
          assignedCol = c;
          colEnds[c] = endMin;
          break;
        }
      }
      if (assignedCol === -1) {
        assignedCol = colEnds.length;
        colEnds.push(endMin);
      }
      placements.push({ event: ev, colIndex: assignedCol });
    }

    const colCount = Math.max(1, colEnds.length);
    for (const p of placements) {
      const startMin = Math.max(gridStartMin, timeToMinutes(p.event.start_time_str));
      const rawEnd = Math.max(startMin + 30, timeToMinutes(p.event.end_time_str));
      const endMin = Math.min(gridEndMin, rawEnd);
      const durationMin = Math.max(25, endMin - startMin);
      let topPct = ((startMin - gridStartMin) / totalRange) * 100;
      const heightPct = Math.max(4, (durationMin / totalRange) * 100);
      // Ensure bottom-aligned or late-night events never poke out of the bottom of the table
      if (topPct + heightPct > 100) {
        topPct = Math.max(0, 100 - heightPct);
      }
      result.push({
        event: p.event,
        topPct,
        heightPct,
        durationMin,
        colIndex: p.colIndex,
        colCount,
      });
    }
  }

  return result;
}

interface CourseColorPickerProps {
  courseRefId: string;
  courseTitle: string;
  color: string;
  onLivePreview: (courseRefId: string, color: string) => void;
  onCommit: (courseRefId: string, color: string) => void;
}

const CourseColorPicker: React.FC<CourseColorPickerProps> = ({
  courseRefId,
  courseTitle,
  color,
  onLivePreview,
  onCommit,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const onLivePreviewRef = useRef(onLivePreview);
  const onCommitRef = useRef(onCommit);
  onLivePreviewRef.current = onLivePreview;
  onCommitRef.current = onCommit;

  const normalizedPropColor = normalizeHexColor(color);
  const [pickerValue, setPickerValue] = useState<string>(normalizedPropColor);
  const latestValueRef = useRef<string>(normalizedPropColor);

  useEffect(() => {
    latestValueRef.current = normalizedPropColor;
    setPickerValue(normalizedPropColor);
  }, [normalizedPropColor]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;

    let rafId: number | null = null;

    // Native 'input' event fires continuously while dragging slider without network request.
    // requestAnimationFrame synchronizes updates with the monitor refresh rate for 0-lag 60-120fps.
    const handleNativeInput = (e: Event) => {
      const val = normalizeHexColor((e.target as HTMLInputElement).value, latestValueRef.current);
      latestValueRef.current = val;
      setPickerValue(val);
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        onLivePreviewRef.current(courseRefId, val);
      });
    };

    // Native 'change' event fires only when user releases/drops color slider or dismisses picker
    const handleNativeChange = (e: Event) => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      const val = normalizeHexColor((e.target as HTMLInputElement).value, latestValueRef.current);
      latestValueRef.current = val;
      setPickerValue(val);
      onCommitRef.current(courseRefId, val);
    };

    el.addEventListener('input', handleNativeInput);
    el.addEventListener('change', handleNativeChange);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      el.removeEventListener('input', handleNativeInput);
      el.removeEventListener('change', handleNativeChange);
    };
  }, [courseRefId]);

  return (
    <label
      className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full cursor-pointer shadow-2xs border border-white/50"
      style={{ backgroundColor: `var(--course-color-${courseRefId}, ${pickerValue})` }}
      title={t('calendar.change_color')}
    >
      <input
        ref={inputRef}
        type="color"
        value={pickerValue}
        onChange={(e) => {
          const val = normalizeHexColor(e.target.value, latestValueRef.current);
          latestValueRef.current = val;
          setPickerValue(val);
        }}
        onBlur={() => onCommitRef.current(courseRefId, latestValueRef.current)}
        aria-label={`${t('calendar.change_color')}: ${courseTitle}`}
        className="sr-only"
      />
    </label>
  );
};

function formatZurichDateTime(ms: number): { date: string; time: string } {
  const dt = new Date(ms);
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Zurich',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zurich',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(dt);
  return { date, time: time === '24:00' ? '00:00' : time };
}

export const CalendarView: React.FC<CalendarViewProps> = ({
  selectedSemester,
  coursesList,
  onSelectCourse,
  onOpenUnisport,
}) => {
  const language = useLanguage();
  const isMobile = useMobileViewport();
  const [unisportEntries, setUnisportEntries] = useState<SyncedSportCalendarEntry[]>(() =>
    getSyncedUnisportCalendarEntries()
  );
  useEffect(() => {
    const refresh = () => setUnisportEntries(getSyncedUnisportCalendarEntries());
    window.addEventListener('unisport-calendar-updated', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('unisport-calendar-updated', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);

  const currentSemesterId = useMemo(() => getCurrentSemester(), []);

  const [viewMode, setViewMode] = useState<CalendarViewMode>(() => cache.getCalendarViewMode());
  const [mobileWeekSubView, setMobileWeekSubView] = useState<'day' | 'grid'>('day');
  const [selectedWeekday, setSelectedWeekday] = useState<number>(() => {
    const jsDay = new Date().getDay();
    return jsDay === 0 ? 0 : jsDay - 1;
  });

  const [calendarData, setCalendarData] = useState<SemesterCalendarResponse | null>(() => {
    return cache.getCachedCalendar('ALL') || cache.getCachedCalendar(selectedSemester);
  });
  const [cacheTimestamp, setCacheTimestamp] = useState<number | null>(() =>
    cache.getCalendarCacheTimestamp('ALL')
  );
  const [allMemberships, setAllMemberships] = useState<CourseItem[]>(
    () => cache.getCachedAllMemberships()?.courses || []
  );

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncProgress, setSyncProgress] = useState<{
    current: number;
    total: number;
    title: string;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Root calendar container ref for zero-re-render 120fps CSS variable color updates
  const calendarContainerRef = useRef<HTMLDivElement>(null);
  const lastCommittedColorRef = useRef<Record<string, string>>({});
  const presetColorsRef = useRef<Record<string, string>>({});

  const [hiddenCourses, setHiddenCourses] = useState<string[]>(() =>
    cache.getHiddenCalendarCourses('ALL')
  );
  const [ignoredCoursesLocal, setIgnoredCoursesLocal] = useState<string[]>(() =>
    cache.getIgnoredCalendarCourses()
  );

  // Manual schedule hint banner dismissal state
  const [isScheduleWarningDismissed, setIsScheduleWarningDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ilias_calendar_dismiss_schedule_warning') === 'true';
    } catch {
      return false;
    }
  });

  const handleDismissScheduleWarning = () => {
    setIsScheduleWarningDismissed(true);
    try {
      localStorage.setItem('ilias_calendar_dismiss_schedule_warning', 'true');
    } catch {}
  };

  // Courses & Calendar Status Panel Filters
  const [panelSemesterFilter, setPanelSemesterFilter] = useState<string>('ALL');
  const [panelCategoryFilter, setPanelCategoryFilter] = useState<'all' | 'courses' | 'groups'>(
    'all'
  );

  // Manual Recheck Modal State
  const [isRecheckModalOpen, setIsRecheckModalOpen] = useState<boolean>(false);
  const [selectedRecheckIds, setSelectedRecheckIds] = useState<string[]>([]);

  // Reference date for Week / Timetable / Month navigation
  const [referenceDate, setReferenceDate] = useState<Date>(() => new Date());
  const [selectedMonthDateStr, setSelectedMonthDateStr] = useState<string>(() =>
    formatYmd(new Date())
  );
  const [agendaFilter, setAgendaFilter] = useState<'upcoming' | 'all'>('all');

  // Rule Editor Modal State
  const [isRuleModalOpen, setIsRuleModalOpen] = useState<boolean>(false);
  const [editingRule, setEditingRule] = useState<CourseScheduleRule | null>(null);
  const [ruleCourseId, setRuleCourseId] = useState<string>('');
  const [ruleTitle, setRuleTitle] = useState<string>('');
  const [ruleLocation, setRuleLocation] = useState<string>('');
  const [ruleWeekdays, setRuleWeekdays] = useState<number[]>([0]);
  const [ruleStartTime, setRuleStartTime] = useState<string>('10:15');
  const [ruleEndTime, setRuleEndTime] = useState<string>('12:00');
  const [ruleStartDate, setRuleStartDate] = useState<string>('');
  const [ruleEndDate, setRuleEndDate] = useState<string>('');
  const [ruleExceptions, setRuleExceptions] = useState<string[]>([]);
  const [newExceptionDate, setNewExceptionDate] = useState<string>('');
  const [isSavingRule, setIsSavingRule] = useState<boolean>(false);

  // Export & Subscription Modal State
  const [isExportModalOpen, setIsExportModalOpen] = useState<boolean>(false);
  const [subscriptionInfo, setSubscriptionInfo] = useState<CalendarSubscriptionResponse | null>(
    null
  );
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [icsImportCourseId, setIcsImportCourseId] = useState<string>('');
  const [icsImportText, setIcsImportText] = useState<string>('');
  const [isImportingIcs, setIsImportingIcs] = useState<boolean>(false);

  // Selected Event Details Modal
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  const [openInfoCourseId, setOpenInfoCourseId] = useState<string | null>(null);
  const [isCoursesPanelCollapsed, setIsCoursesPanelCollapsed] = useState<boolean>(() =>
    cache.getCalendarCoursesPanelCollapsed()
  );

  const toggleCoursesPanelCollapsed = useCallback((collapsed: boolean) => {
    setIsCoursesPanelCollapsed(collapsed);
    cache.setCalendarCoursesPanelCollapsed(collapsed);
  }, []);

  // Close active modal or info popover on Escape key (project-wide modal convention)
  useEffect(() => {
    if (
      !selectedEvent &&
      !isRecheckModalOpen &&
      !isRuleModalOpen &&
      !isExportModalOpen &&
      !openInfoCourseId
    ) {
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedEvent) setSelectedEvent(null);
        else if (isRecheckModalOpen) setIsRecheckModalOpen(false);
        else if (isRuleModalOpen) setIsRuleModalOpen(false);
        else if (isExportModalOpen) setIsExportModalOpen(false);
        else if (openInfoCourseId) setOpenInfoCourseId(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    selectedEvent,
    isRecheckModalOpen,
    isRuleModalOpen,
    isExportModalOpen,
    openInfoCourseId,
  ]);

  const syncRunIdRef = useRef<number>(0);
  const syncAbortRef = useRef<AbortController | null>(null);
  const syncPollTimerRef = useRef<any>(null);
  const pollOwner = useRef<object | null>(null);
  const hasInitialLoadedRef = useRef<boolean>(false);

  const stopSyncPolling = useCallback(() => {
    pollOwner.current = null;
    if (syncPollTimerRef.current) {
      clearInterval(syncPollTimerRef.current);
      syncPollTimerRef.current = null;
    }
  }, []);

  const startSyncPolling = useCallback(() => {
    stopSyncPolling();
    const owner = {}; pollOwner.current = owner;
    syncPollTimerRef.current = setInterval(async () => {
      try {
        const cal = await api.getCalendar();
        if (pollOwner.current !== owner) return;
        if (cal) {
          setCalendarData(cal);
          cache.setCachedCalendar('ALL', cal);
          setCacheTimestamp(Date.now());
          if (cal.sync_progress && cal.sync_progress.is_syncing) {
            setIsSyncing(true);
            setSyncProgress({
              current: cal.sync_progress.current,
              total: cal.sync_progress.total,
              title: cal.sync_progress.current_course_title || '',
            });
          } else {
            if (cal.sync_progress?.last_error) setErrorMsg(t('calendar.sync_failed'));
            setIsSyncing(false);
            setSyncProgress(null);
            stopSyncPolling();
          }
        }
      } catch {
        // Silently ignore background polling errors
      }
    }, 1500);
  }, [stopSyncPolling]);

  useEffect(() => {
    return () => {
      syncRunIdRef.current += 1;
      syncAbortRef.current?.abort();
      stopSyncPolling();
    };
  }, [stopSyncPolling]);

  // Progressive newest-to-oldest course sync that re-renders the calendar after each course
  const runProgressiveSync = useCallback(
    async (
      queue: { ref_id: string; title: string; semester?: string | null; item_type?: string }[],
      forceRefresh: boolean
    ) => {
      if (queue.length === 0) return;
      const runId = ++syncRunIdRef.current;
      syncAbortRef.current?.abort();
      const abortController = new AbortController();
      syncAbortRef.current = abortController;
      setIsSyncing(true);
      setErrorMsg(null);

      // Sort newest semester first, then alphabetically
      const sortedQueue = [...queue].sort((a, b) => {
        const diff = getSemesterOrderKey(b.semester || '') - getSemesterOrderKey(a.semester || '');
        if (diff !== 0) return diff;
        return a.title.localeCompare(b.title);
      });

      setSyncProgress({
        current: 1,
        total: sortedQueue.length,
        title: sortedQueue[0].title,
      });
      startSyncPolling();
      let observingJob = false;

      try {
        const synced = await api.syncCalendar({
          courses: sortedQueue.map((item) => ({
            ref_id: item.ref_id,
            title: item.title,
            semester: item.semester || undefined,
            item_type: item.item_type || 'crs',
          })),
          force_refresh: forceRefresh,
          signal: abortController.signal,
        });
        if (syncRunIdRef.current === runId) {
          setCalendarData(synced);
          cache.setCachedCalendar('ALL', synced);
          setCacheTimestamp(Date.now());
          if (synced.sync_progress?.is_syncing) {
            observingJob = true;
            setIsSyncing(true);
            setSyncProgress({ current: synced.sync_progress.current, total: synced.sync_progress.total,
              title: synced.sync_progress.current_course_title || '' });
            startSyncPolling();
          } else if (forceRefresh) {
            setStatusBanner(t('calendar.sync_completed'));
          }
        }
      } catch (err: any) {
        if (abortController.signal.aborted || err?.name === 'AbortError') {
          return;
        }
        if (syncRunIdRef.current === runId) {
          setErrorMsg(err?.message || t('calendar.sync_failed'));
        }
      } finally {
        if (syncRunIdRef.current === runId && !observingJob) {
          stopSyncPolling();
          setSyncProgress(null);
          setIsSyncing(false);
        }
      }
    },
    [startSyncPolling, stopSyncPolling]
  );

  useConnectionRetry(() => { void loadGlobalCalendar(); });

  // Load global calendar once on mount (independent of selectedSemester)
  const loadGlobalCalendar = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    const abortController = new AbortController();
    syncAbortRef.current = abortController;
    try {
      const [freshCal, discoveredCal, membershipsRes] = await Promise.all([
        api.getCalendar(),
        api.discoverCalendarCourses(abortController.signal).catch(() => null),
        api.getMyCourses().catch(() => null),
      ]);
      if (abortController.signal.aborted) return;

      const effectiveCal =
        discoveredCal && discoveredCal.courses.length >= freshCal.courses.length
          ? discoveredCal
          : freshCal;

      // Preserve existing cached calendar if the server returns an empty state
      // (e.g. during server restart, unauthenticated startup, or session transition)
      const existingCached = cache.getCachedCalendar('ALL') || cache.getCachedCalendar(selectedSemester);
      const incomingCoursesCount = effectiveCal?.courses?.length || 0;
      const incomingEventsCount = effectiveCal?.events?.length || 0;
      const cachedCoursesCount = existingCached?.courses?.length || 0;
      const cachedEventsCount = existingCached?.events?.length || 0;

      if (
        incomingCoursesCount === 0 &&
        incomingEventsCount === 0 &&
        (cachedCoursesCount > 0 || cachedEventsCount > 0)
      ) {
        console.warn('Preserving populated calendar cache because server returned an empty calendar');
        if (existingCached) {
          setCalendarData(existingCached);
        }
        return;
      }

      const localHidden = cache.getHiddenCalendarCourses('ALL');
      const serverHidden = Array.isArray(effectiveCal.hidden_course_ids)
        ? effectiveCal.hidden_course_ids
        : [];
      if (localHidden.length > 0 && serverHidden.length === 0) {
        effectiveCal.hidden_course_ids = localHidden;
        void api
          .updateHiddenCalendarCourses(localHidden)
          .then((updated) => {
            setCalendarData(updated);
            cache.setCachedCalendar('ALL', updated);
          })
          .catch(() => {});
      } else if (serverHidden.length > 0) {
        setHiddenCourses(serverHidden);
        cache.setHiddenCalendarCourses('ALL', serverHidden);
      }

      setCalendarData(effectiveCal);
      cache.setCachedCalendar('ALL', effectiveCal);
      setCacheTimestamp(Date.now());

      if (effectiveCal.semester_start_date && effectiveCal.semester_end_date) {
        const todayStr = formatYmd(new Date());
        if (todayStr < effectiveCal.semester_start_date || todayStr > effectiveCal.semester_end_date) {
          const semStart = parseYmd(effectiveCal.semester_start_date);
          setReferenceDate(semStart);
          setSelectedMonthDateStr(effectiveCal.semester_start_date);
        }
      }

      // If a sync is already actively running on the backend, connect to it and poll progress!
      if (effectiveCal.sync_progress?.is_syncing) {
        setIsSyncing(true);
        setSyncProgress({
          current: effectiveCal.sync_progress.current,
          total: effectiveCal.sync_progress.total,
          title: effectiveCal.sync_progress.current_course_title || '',
        });
        startSyncPolling();
        return;
      }

      const rawMemberships: CourseItem[] = Array.isArray(membershipsRes)
        ? membershipsRes
        : membershipsRes?.courses || [];

      let discovered: CourseItem[] = [];
      if (rawMemberships.length > 0) {
        discovered = rawMemberships;
        setAllMemberships(rawMemberships);
        cache.setCachedAllMemberships(rawMemberships);
        cache.setCachedMyCourses(rawMemberships);
      } else {
        discovered = cache.getCachedAllMemberships()?.courses || [];
      }

      // Combine all known courses from Agenda discovery, memberships, and current semester coursesList
      const courseMap = new Map<
        string,
        { ref_id: string; title: string; semester?: string | null; item_type: string }
      >();
      for (const c of effectiveCal.courses) {
        courseMap.set(c.course_ref_id, {
          ref_id: c.course_ref_id,
          title: cache.getDisplayName(c.course_ref_id, c.course_title),
          semester: c.semester || null,
          item_type: c.item_type || 'crs',
        });
      }
      for (const c of discovered) {
        if (!courseMap.has(c.ref_id)) {
          courseMap.set(c.ref_id, {
            ref_id: c.ref_id,
            title: cache.getDisplayName(c.ref_id, c.title),
            semester: c.semester || null,
            item_type: c.item_type || 'crs',
          });
        }
      }
      for (const c of coursesList) {
        if (!courseMap.has(c.ref_id)) {
          courseMap.set(c.ref_id, {
            ref_id: c.ref_id,
            title: cache.getDisplayName(c.ref_id, c.title),
            semester: c.semester || selectedSemester || null,
            item_type: c.item_type || 'crs',
          });
        }
      }

      const existingById = new Map<string, CourseCalendarInfo>(
        effectiveCal.courses.map((c) => [c.course_ref_id, c])
      );

      const toAutoSync = Array.from(courseMap.values()).filter((c) => {
        const existing = existingById.get(c.ref_id);
        return isCourseAutoSyncNeeded(existing, c.semester, currentSemesterId);
      });

      if (toAutoSync.length > 0) {
        void runProgressiveSync(toAutoSync, false);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.load_failed'));
    } finally {
      setIsLoading(false);
    }
  }, [coursesList, selectedSemester, currentSemesterId, runProgressiveSync, startSyncPolling]);

  useEffect(() => {
    if (!hasInitialLoadedRef.current) {
      hasInitialLoadedRef.current = true;
      loadGlobalCalendar();
    }
  }, [loadGlobalCalendar]);

  const resolveCoursePresetColor = useCallback(
    (courseRefId: string, backendColor?: string | null): string => {
      const userExplicit = lastCommittedColorRef.current[courseRefId];
      if (userExplicit && isUsableCourseColor(userExplicit, true)) {
        const norm = userExplicit.trim().toUpperCase();
        presetColorsRef.current[courseRefId] = norm;
        return norm;
      }
      if (isUsableCourseColor(backendColor, false)) {
        const norm = (backendColor as string).trim().toUpperCase();
        presetColorsRef.current[courseRefId] = norm;
        return norm;
      }
      const existingPreset = presetColorsRef.current[courseRefId];
      if (existingPreset && isUsableCourseColor(existingPreset, false)) {
        return existingPreset;
      }
      const picked = pickRandomCourseColor(presetColorsRef.current);
      presetColorsRef.current[courseRefId] = picked;
      return picked;
    },
    []
  );

  // Merge all courses across all semesters, sorted newest semester to oldest
  const mergedCourses: CourseCalendarInfo[] = useMemo(() => {
    const ignoredSet = new Set(ignoredCoursesLocal);
    const byId = new Map<string, CourseCalendarInfo>();

    for (const c of calendarData?.courses || []) {
      const isIgnored = Boolean(c.ignored_missing_schedule || ignoredSet.has(c.course_ref_id));
      const hasLecturesOrRules =
        (c.imported_lecture_count ?? 0) > 0 || (c.custom_rule_count ?? 0) > 0;
      const resolvedColor = resolveCoursePresetColor(c.course_ref_id, c.color);
      byId.set(c.course_ref_id, {
        ...c,
        color: resolvedColor,
        course_title: cache.getDisplayName(c.course_ref_id, c.course_title),
        item_type: c.item_type || 'crs',
        ignored_missing_schedule: isIgnored,
        needs_manual_schedule: !hasLecturesOrRules && !isIgnored,
      });
    }

    const combinedSources: CourseItem[] = [...allMemberships, ...coursesList];
    combinedSources.forEach((c) => {
      if (!byId.has(c.ref_id)) {
        const isIgnored = ignoredSet.has(c.ref_id);
        const resolvedColor = resolveCoursePresetColor(c.ref_id, undefined);
        byId.set(c.ref_id, {
          course_ref_id: c.ref_id,
          course_title: cache.getDisplayName(c.ref_id, c.title),
          semester: c.semester || null,
          item_type: c.item_type || 'crs',
          color: resolvedColor,
          status: 'not_imported',
          feed_status: 'not_checked',
          status_message: t('calendar.status.not_checked'),
          needs_manual_schedule: !isIgnored,
          ignored_missing_schedule: isIgnored,
          imported_event_count: 0,
          imported_lecture_count: 0,
          imported_deadline_count: 0,
          custom_rule_count: 0,
        });
      }
    });

    const existingUnisport = byId.get(UNISPORT_CALENDAR_COURSE_ID);
    byId.set(UNISPORT_CALENDAR_COURSE_ID, {
      ...(existingUnisport || {
        imported_event_count: 0,
        imported_lecture_count: 0,
        imported_deadline_count: 0,
        custom_rule_count: 0,
      }),
      course_ref_id: UNISPORT_CALENDAR_COURSE_ID,
      course_title: t('unisport.title'),
      semester: null,
      item_type: 'grp',
      color: resolveCoursePresetColor(UNISPORT_CALENDAR_COURSE_ID, existingUnisport?.color || '#0AACA5'),
      status: 'imported_with_lectures',
      feed_status: 'imported_with_lectures',
      status_message: '',
      needs_manual_schedule: false,
      ignored_missing_schedule: false,
    });

    return Array.from(byId.values()).sort((a, b) => {
      if (a.course_ref_id === UNISPORT_CALENDAR_COURSE_ID) return -1;
      if (b.course_ref_id === UNISPORT_CALENDAR_COURSE_ID) return 1;
      const semDiff =
        getSemesterOrderKey(b.semester || '') - getSemesterOrderKey(a.semester || '');
      if (semDiff !== 0) return semDiff;
      return a.course_title.localeCompare(b.course_title);
    });
  }, [
    calendarData,
    allMemberships,
    coursesList,
    ignoredCoursesLocal,
    language,
    resolveCoursePresetColor,
  ]);

  // Available semesters that contain courses in the calendar
  const availableCalendarSemesters = useMemo(() => {
    const sems = new Set<string>();
    for (const c of mergedCourses) {
      if (c.semester && c.semester !== 'ALL') {
        sems.add(c.semester);
      }
    }
    return Array.from(sems).sort((a, b) => getSemesterOrderKey(b) - getSemesterOrderKey(a));
  }, [mergedCourses]);

  // Filtered courses for the Courses & ILIAS Calendar Status panel
  const filteredPanelCourses = useMemo(() => {
    return mergedCourses.filter((c) => {
      if (c.course_ref_id === UNISPORT_CALENDAR_COURSE_ID) return true;
      const isGroupOrUndated = c.item_type === 'grp' || !c.semester;
      if (panelCategoryFilter === 'courses' && isGroupOrUndated) return false;
      if (panelCategoryFilter === 'groups' && !isGroupOrUndated) return false;
      if (panelSemesterFilter !== 'ALL' && c.semester !== panelSemesterFilter) return false;
      return true;
    });
  }, [mergedCourses, panelSemesterFilter, panelCategoryFilter]);

  const handleToggleIgnoreSchedule = async (courseRefId: string, nextIgnored: boolean) => {
    setIgnoredCoursesLocal((prev) => {
      const next = nextIgnored
        ? Array.from(new Set([...prev, courseRefId]))
        : prev.filter((id) => id !== courseRefId);
      cache.setIgnoredCalendarCourses(next);
      return next;
    });
    try {
      const updated = await api.updateCourseIgnoreSchedule(courseRefId, nextIgnored);
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.load_failed'));
    }
  };

  const handleRecheckCurrentSemester = () => {
    const targets = mergedCourses
      .filter(
        (c) =>
          c.course_ref_id !== UNISPORT_CALENDAR_COURSE_ID &&
          (!c.semester || c.semester === currentSemesterId || c.semester === selectedSemester)
      )
      .map((c) => ({
        ref_id: c.course_ref_id,
        title: c.course_title,
        semester: c.semester || null,
        item_type: c.item_type || 'crs',
      }));
    setIsRecheckModalOpen(false);
    void runProgressiveSync(targets, true);
  };

  const handleRecheckEverything = () => {
    const targets = mergedCourses
      .filter((c) => c.course_ref_id !== UNISPORT_CALENDAR_COURSE_ID)
      .map((c) => ({
      ref_id: c.course_ref_id,
      title: c.course_title,
      semester: c.semester || null,
      item_type: c.item_type || 'crs',
    }));
    setIsRecheckModalOpen(false);
    void runProgressiveSync(targets, true);
  };

  const handleRecheckSelectedCourses = () => {
    const selectedSet = new Set(selectedRecheckIds);
    const targets = mergedCourses
      .filter((c) => c.course_ref_id !== UNISPORT_CALENDAR_COURSE_ID && selectedSet.has(c.course_ref_id))
      .map((c) => ({
        ref_id: c.course_ref_id,
        title: c.course_title,
        semester: c.semester || null,
        item_type: c.item_type || 'crs',
      }));
    if (targets.length === 0) return;
    setIsRecheckModalOpen(false);
    void runProgressiveSync(targets, true);
  };

  const handleChangeViewMode = (mode: CalendarViewMode) => {
    setViewMode(mode);
    cache.setCalendarViewMode(mode);
  };

  const toggleCourseVisibility = (courseRefId: string) => {
    setHiddenCourses((prev) => {
      const next = prev.includes(courseRefId)
        ? prev.filter((id) => id !== courseRefId)
        : [...prev, courseRefId];
      cache.setHiddenCalendarCourses('ALL', next);
      void api
        .updateHiddenCalendarCourses(next)
        .then((updated) => {
          setCalendarData(updated);
          cache.setCachedCalendar('ALL', updated);
        })
        .catch(() => {});
      return next;
    });
  };

  const handleColorLivePreview = (courseRefId: string, color: string) => {
    // Zero React re-renders: dynamically update CSS custom properties on calendar root at native 120+ FPS
    const root = calendarContainerRef.current || document.querySelector<HTMLElement>('[data-calendar-root]');
    if (root) {
      root.style.setProperty(`--course-color-${courseRefId}`, color);
      root.style.setProperty(`--course-color-${courseRefId}-bg`, `${color}1F`);
    }
  };

  const commitColorChange = async (courseRefId: string, color: string) => {
    const normalizedUpper = normalizeHexColor(color).toUpperCase();
    const currentEffectiveColor =
      lastCommittedColorRef.current[courseRefId]?.toUpperCase() ||
      presetColorsRef.current[courseRefId]?.toUpperCase() ||
      calendarData?.courses?.find((c) => c.course_ref_id === courseRefId)?.color?.toUpperCase();

    if (currentEffectiveColor === normalizedUpper) {
      const root =
        calendarContainerRef.current ||
        document.querySelector<HTMLElement>('[data-calendar-root]');
      if (root) {
        root.style.removeProperty(`--course-color-${courseRefId}`);
        root.style.removeProperty(`--course-color-${courseRefId}-bg`);
      }
      return;
    }

    lastCommittedColorRef.current[courseRefId] = normalizedUpper;
    presetColorsRef.current[courseRefId] = normalizedUpper;
    setCalendarData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        courses: prev.courses.map((c) =>
          c.course_ref_id === courseRefId ? { ...c, color: normalizedUpper } : c
        ),
      };
    });

    try {
      const updated = await api.updateCourseColor(courseRefId, normalizedUpper);
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
      const root = calendarContainerRef.current || document.querySelector<HTMLElement>('[data-calendar-root]');
      if (root) {
        root.style.removeProperty(`--course-color-${courseRefId}`);
        root.style.removeProperty(`--course-color-${courseRefId}-bg`);
      }
    } catch (err: any) {
      delete lastCommittedColorRef.current[courseRefId];
      const root = calendarContainerRef.current || document.querySelector<HTMLElement>('[data-calendar-root]');
      if (root) {
        root.style.removeProperty(`--course-color-${courseRefId}`);
        root.style.removeProperty(`--course-color-${courseRefId}-bg`);
      }
      setErrorMsg(err?.message || t('calendar.load_failed'));
    }
  };

  // Semester half bounds helper
  const semesterBounds = useMemo(() => {
    const start = calendarData?.semester_start_date || '2026-09-14';
    const end = calendarData?.semester_end_date || '2026-12-18';
    const startDt = parseYmd(start);
    const endDt = parseYmd(end);
    const totalDays = Math.max(14, Math.round((endDt.getTime() - startDt.getTime()) / 86400000));
    const midDt = addDays(startDt, Math.floor(totalDays / 2));
    const secondHalfStartDt = addDays(midDt, 1);
    return {
      start,
      end,
      midEnd: formatYmd(midDt),
      secondHalfStart: formatYmd(secondHalfStartDt),
    };
  }, [calendarData]);

  // Open Rule Modal (restoring draft if present)
  const openRuleModal = (courseRefId?: string, ruleToEdit?: CourseScheduleRule) => {
    const defaultCourseId =
      courseRefId ||
      ruleToEdit?.course_ref_id ||
      mergedCourses[0]?.course_ref_id ||
      coursesList[0]?.ref_id ||
      '';

    setEditingRule(ruleToEdit || null);
    setRuleCourseId(defaultCourseId);

    const savedDraft = cache.getScheduleRuleDraft(defaultCourseId, ruleToEdit?.id || null);
    if (ruleToEdit) {
      setRuleTitle(savedDraft?.title ?? ruleToEdit.title ?? '');
      setRuleLocation(savedDraft?.location ?? ruleToEdit.location ?? '');
      setRuleWeekdays(savedDraft?.weekdays ?? ruleToEdit.weekdays ?? [0]);
      setRuleStartTime(savedDraft?.start_time ?? ruleToEdit.start_time ?? '10:15');
      setRuleEndTime(savedDraft?.end_time ?? ruleToEdit.end_time ?? '12:00');
      setRuleStartDate(savedDraft?.start_date ?? ruleToEdit.start_date ?? semesterBounds.start);
      setRuleEndDate(savedDraft?.end_date ?? ruleToEdit.end_date ?? semesterBounds.end);
      setRuleExceptions(savedDraft?.exceptions ?? ruleToEdit.exceptions ?? []);
    } else {
      setRuleTitle(savedDraft?.title ?? '');
      setRuleLocation(savedDraft?.location ?? '');
      setRuleWeekdays(savedDraft?.weekdays ?? [0]);
      setRuleStartTime(savedDraft?.start_time ?? '10:15');
      setRuleEndTime(savedDraft?.end_time ?? '12:00');
      setRuleStartDate(savedDraft?.start_date ?? semesterBounds.start);
      setRuleEndDate(savedDraft?.end_date ?? semesterBounds.end);
      setRuleExceptions(savedDraft?.exceptions ?? []);
    }
    setNewExceptionDate('');
    setIsRuleModalOpen(true);
  };

  // Persist draft on change while modal is open
  useEffect(() => {
    if (!isRuleModalOpen || !ruleCourseId) return;
    cache.setScheduleRuleDraft(ruleCourseId, editingRule?.id || null, {
      course_ref_id: ruleCourseId,
      title: ruleTitle,
      location: ruleLocation,
      weekdays: ruleWeekdays,
      start_time: ruleStartTime,
      end_time: ruleEndTime,
      start_date: ruleStartDate,
      end_date: ruleEndDate,
      exceptions: ruleExceptions,
    });
  }, [
    isRuleModalOpen,
    ruleCourseId,
    editingRule,
    ruleTitle,
    ruleLocation,
    ruleWeekdays,
    ruleStartTime,
    ruleEndTime,
    ruleStartDate,
    ruleEndDate,
    ruleExceptions,
  ]);

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleCourseId) return;
    if (ruleWeekdays.length === 0) {
      setErrorMsg(t('calendar.rule.error_weekdays'));
      return;
    }
    if (ruleStartTime >= ruleEndTime) {
      setErrorMsg(t('calendar.rule.error_time_order'));
      return;
    }
    if (ruleStartDate > ruleEndDate) {
      setErrorMsg(t('calendar.rule.error_date_order'));
      return;
    }

    const courseObj = mergedCourses.find((c) => c.course_ref_id === ruleCourseId);
    const courseTitle = courseObj ? courseObj.course_title : `Kurs ${ruleCourseId}`;
    const courseSem = courseObj?.semester || selectedSemester || currentSemesterId;

    const payload: CourseScheduleRuleInput = {
      course_ref_id: ruleCourseId,
      course_title: courseTitle,
      title: ruleTitle.trim() || null,
      location: ruleLocation.trim() || null,
      weekdays: [...ruleWeekdays].sort((a, b) => a - b),
      start_time: ruleStartTime,
      end_time: ruleEndTime,
      start_date: ruleStartDate,
      end_date: ruleEndDate,
      exceptions: ruleExceptions,
      semester: courseSem,
    };

    setIsSavingRule(true);
    setErrorMsg(null);
    try {
      const updated = editingRule
        ? await api.updateScheduleRule(editingRule.id, payload)
        : await api.createScheduleRule(payload);
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
      cache.clearScheduleRuleDraft(ruleCourseId, editingRule?.id || null);
      setIsRuleModalOpen(false);
      customizationSync.promptIfUnset();
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.rule.save_failed'));
    } finally {
      setIsSavingRule(false);
    }
  };

  const handleDuplicateRule = async (ruleId: string) => {
    try {
      const updated = await api.duplicateScheduleRule(ruleId);
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.rule.save_failed'));
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    try {
      const updated = await api.deleteScheduleRule(ruleId);
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.rule.delete_failed'));
    }
  };

  const handleRotateSubscription = async () => {
    try {
      await api.updateHiddenCalendarCourses(hiddenCourses).catch(() => {});
      const sub = await api.rotateCalendarSubscription();
      setSubscriptionInfo(sub);
      const updated = await api.getCalendar();
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.subscription.failed'));
    }
  };

  const handleRevokeSubscription = async () => {
    try {
      await api.revokeCalendarSubscription();
      setSubscriptionInfo(null);
      const updated = await api.getCalendar();
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.subscription.failed'));
    }
  };

  const handleImportIcsFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!icsImportCourseId || !icsImportText.trim()) return;
    const courseObj = mergedCourses.find((c) => c.course_ref_id === icsImportCourseId);
    const courseTitle = courseObj ? courseObj.course_title : `Kurs ${icsImportCourseId}`;

    setIsImportingIcs(true);
    setErrorMsg(null);
    try {
      await api.importCourseIcs({
        course_ref_id: icsImportCourseId,
        course_title: courseTitle,
        semester: courseObj?.semester || selectedSemester,
        ics_text: icsImportText,
      });
      const updated = await api.getCalendar();
      setCalendarData(updated);
      cache.setCachedCalendar('ALL', updated);
      setIcsImportText('');
      setStatusBanner(t('calendar.import_ics.success'));
    } catch (err: any) {
      setErrorMsg(err?.message || t('calendar.import_ics.failed'));
    } finally {
      setIsImportingIcs(false);
    }
  };

  const courseColorMap = useMemo(() => {
    const m = new Map<string, string>();
    mergedCourses.forEach((c, idx) => {
      m.set(c.course_ref_id, c.color || COURSE_COLOR_PALETTE[idx % COURSE_COLOR_PALETTE.length]);
    });
    return m;
  }, [mergedCourses]);

  const unisportCalendarEvents: CalendarEvent[] = useMemo(() => {
    const unisportTitle = t('unisport.title');
    return unisportEntries.map((entry) => {
      const startMs = entry.start;
      const endMs = Number.isFinite(entry.end) && entry.end > startMs ? entry.end : startMs + 30 * 60 * 1000;
      const startFmt = formatZurichDateTime(startMs);
      const endFmt = formatZurichDateTime(endMs);
      const dt = parseYmd(startFmt.date);
      const jsDay = dt.getDay();
      return {
        uid: `unisport:${entry.uid || entry.key}`,
        course_ref_id: UNISPORT_CALENDAR_COURSE_ID,
        course_title: unisportTitle,
        title: entry.title,
        location: entry.location || null,
        date: startFmt.date,
        end_date: endFmt.date,
        start_time: startFmt.time,
        end_time: endFmt.time,
        start_iso: new Date(startMs).toISOString(),
        end_iso: new Date(endMs).toISOString(),
        date_str: startFmt.date,
        start_time_str: startFmt.time,
        end_time_str: endFmt.time,
        weekday: jsDay === 0 ? 6 : jsDay - 1,
        all_day: false,
        source: 'custom_rule',
        kind: 'lecture',
        cancelled: false,
      };
    });
  }, [unisportEntries, language]);

  const allCalendarEvents = useMemo(
    () => [...(calendarData?.events || []), ...unisportCalendarEvents],
    [calendarData?.events, unisportCalendarEvents]
  );

  const visibleEvents = useMemo(() => {
    const hiddenSet = new Set(hiddenCourses);
    return allCalendarEvents
      .filter((ev) => !hiddenSet.has(ev.course_ref_id) && !ev.cancelled && !ev.is_cancelled)
      .map((ev) => {
        const dateStr = ev.date || ev.date_str || '';
        const dt = dateStr ? parseYmd(dateStr) : new Date();
        const jsDay = dt.getDay();
        const weekday = jsDay === 0 ? 6 : jsDay - 1;
        return {
          ...ev,
          date_str: dateStr,
          start_time_str: ev.start_time || ev.start_time_str || '00:00',
          end_time_str: ev.end_time || ev.end_time_str || '23:59',
          weekday,
          is_cancelled: Boolean(ev.cancelled || ev.is_cancelled),
          color: courseColorMap.get(ev.course_ref_id) || ev.color || '#0AACA5',
          course_title: cache.getDisplayName(ev.course_ref_id, ev.course_title),
        };
      });
  }, [allCalendarEvents, hiddenCourses, courseColorMap]);

  // Week Monday..Sunday for the current referenceDate
  const weekDays = useMemo(() => {
    const monday = getMondayOfWeek(referenceDate);
    return Array.from({ length: 7 }, (_, i) => {
      const dt = addDays(monday, i);
      return {
        weekday: i,
        date: dt,
        dateStr: formatYmd(dt),
      };
    });
  }, [referenceDate]);

  const weekEventsByDay = useMemo(() => {
    const map = new Map<number, CalendarEvent[]>();
    for (let i = 0; i < 7; i++) map.set(i, []);
    const dateToWeekday = new Map(weekDays.map((d) => [d.dateStr, d.weekday]));

    for (const ev of visibleEvents) {
      const wd = dateToWeekday.get(ev.date_str);
      if (wd !== undefined) {
        map.get(wd)!.push(ev);
      }
    }
    return map;
  }, [visibleEvents, weekDays]);

  // Dynamic time range for week/timetable grid (defaults 08:00 - 20:00, expanding dynamically up to 24:00)
  const { gridStartHour, gridEndHour, hoursList } = useMemo(() => {
    let minH = 8;
    let maxH = 20;
    for (let i = 0; i < 7; i++) {
      for (const ev of weekEventsByDay.get(i) || []) {
        if (ev.all_day) continue;
        const startMin = timeToMinutes(ev.start_time_str);
        const rawEndMin = ev.end_time_str ? timeToMinutes(ev.end_time_str) : 0;
        const endMin = rawEndMin > startMin ? rawEndMin : Math.min(1440, startMin + 45);

        const sh = Math.floor(startMin / 60);
        const eh = Math.ceil(endMin / 60);

        if (sh < minH) minH = Math.max(0, sh);
        if (sh >= maxH) maxH = Math.min(24, sh + 1);
        if (eh > maxH) maxH = Math.min(24, eh);
      }
    }
    const hrs: number[] = [];
    for (let h = minH; h < maxH; h++) hrs.push(h);
    return { gridStartHour: minH, gridEndHour: maxH, hoursList: hrs };
  }, [weekEventsByDay]);

  // Show Saturday/Sunday in timetable if weekend events exist, or always in 'week' view
  const displayedWeekdays = useMemo(() => {
    if (viewMode === 'week') return [0, 1, 2, 3, 4, 5, 6];
    const hasSat = (weekEventsByDay.get(5)?.length || 0) > 0;
    const hasSun = (weekEventsByDay.get(6)?.length || 0) > 0;
    if (hasSun) return [0, 1, 2, 3, 4, 5, 6];
    if (hasSat) return [0, 1, 2, 3, 4, 5];
    return [0, 1, 2, 3, 4];
  }, [viewMode, weekEventsByDay]);

  // Month grid cells
  const monthCells = useMemo(() => {
    const year = referenceDate.getFullYear();
    const month = referenceDate.getMonth();
    const firstOfMonth = new Date(year, month, 1, 12, 0, 0);
    const gridStart = getMondayOfWeek(firstOfMonth);
    const eventsByDate = new Map<string, CalendarEvent[]>();
    for (const ev of visibleEvents) {
      if (!eventsByDate.has(ev.date_str)) eventsByDate.set(ev.date_str, []);
      eventsByDate.get(ev.date_str)!.push(ev);
    }

    return Array.from({ length: 42 }, (_, idx) => {
      const dt = addDays(gridStart, idx);
      const dateStr = formatYmd(dt);
      return {
        date: dt,
        dateStr,
        inCurrentMonth: dt.getMonth() === month,
        events: eventsByDate.get(dateStr) || [],
      };
    });
  }, [referenceDate, visibleEvents]);

  // Agenda grouped events
  const agendaGroups = useMemo(() => {
    const todayStr = formatYmd(new Date());
    const filtered = visibleEvents.filter((ev) =>
      agendaFilter === 'upcoming' ? ev.date_str >= todayStr : true
    );
    const groups = new Map<string, CalendarEvent[]>();
    for (const ev of filtered) {
      if (!groups.has(ev.date_str)) groups.set(ev.date_str, []);
      groups.get(ev.date_str)!.push(ev);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [visibleEvents, agendaFilter]);

  const coursesNeedingScheduleCount = useMemo(
    () => mergedCourses.filter((c) => c.needs_manual_schedule).length,
    [mergedCourses]
  );

  // Total lecture sessions per course (computed across both ILIAS sessions and custom timetable rules)
  const courseSessionCountMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ev of allCalendarEvents) {
      if (ev.kind === 'lecture' && !ev.cancelled && !ev.is_cancelled) {
        counts.set(ev.course_ref_id, (counts.get(ev.course_ref_id) || 0) + 1);
      }
    }
    for (const c of mergedCourses) {
      const evCount = counts.get(c.course_ref_id) || 0;
      const importedCount = c.imported_lecture_count || 0;
      counts.set(c.course_ref_id, Math.max(evCount, importedCount));
    }
    return counts;
  }, [allCalendarEvents, mergedCourses]);

  const renderFeedStatusIcon = (
    status: CourseCalendarFeedStatus,
    hasLecturesOrRules: boolean,
    ignored: boolean
  ) => {
    const isSynced =
      status === 'imported_with_lectures' ||
      status === 'imported_deadlines_only' ||
      status === 'valid_empty';

    if (status === 'imported_with_lectures' || (isSynced && (hasLecturesOrRules || ignored))) {
      return (
        <span
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300"
          title={t('calendar.info.synced_from_ilias')}
          aria-label={t('calendar.info.synced_from_ilias')}
        >
          <Check className="h-3 w-3 stroke-[2.5]" />
        </span>
      );
    }
    if (status === 'session_expired' || status === 'failed') {
      return (
        <span
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300"
          title={
            status === 'session_expired'
              ? t('calendar.status.badge_expired')
              : t('calendar.status.badge_failed')
          }
        >
          <AlertTriangle className="h-3 w-3" />
        </span>
      );
    }
    if (isSynced && !hasLecturesOrRules && !ignored) {
      return (
        <span
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300"
          title={t('calendar.info.synced_from_ilias')}
        >
          <AlertTriangle className="h-3 w-3" />
        </span>
      );
    }
    return null;
  };

  const navigatePeriod = (direction: -1 | 0 | 1) => {
    if (direction === 0) {
      const now = new Date();
      setReferenceDate(now);
      setSelectedMonthDateStr(formatYmd(now));
      return;
    }
    if (viewMode === 'month') {
      const next = new Date(
        referenceDate.getFullYear(),
        referenceDate.getMonth() + direction,
        1,
        12,
        0,
        0
      );
      setReferenceDate(next);
      setSelectedMonthDateStr(formatYmd(next));
    } else {
      const next = addDays(referenceDate, direction * 7);
      setReferenceDate(next);
    }
  };

  const jumpToSemesterHalf = (half: 'first' | 'second') => {
    if (half === 'first') {
      const dt = addDays(parseYmd(semesterBounds.start), 7);
      setReferenceDate(dt);
    } else {
      const dt = addDays(parseYmd(semesterBounds.secondHalfStart), 7);
      setReferenceDate(dt);
    }
  };

  // Detect block-course weeks (courses that meet in only 1..5 distinct weeks of the semester,
  // e.g. a 3-block course on Thursday/Friday) so the Timetable header can show quick-jump pills
  const blockCourseWeeks = useMemo(() => {
    const courseWeeks = new Map<string, Map<string, { firstDateStr: string; title: string }>>();
    for (const ev of visibleEvents) {
      if (ev.kind !== 'lecture') continue;
      if (ev.date_str < semesterBounds.start || ev.date_str > semesterBounds.end) continue;
      const mondayStr = formatYmd(getMondayOfWeek(parseYmd(ev.date_str)));
      if (!courseWeeks.has(ev.course_ref_id)) {
        courseWeeks.set(ev.course_ref_id, new Map());
      }
      const wkMap = courseWeeks.get(ev.course_ref_id)!;
      const existing = wkMap.get(mondayStr);
      if (!existing || ev.date_str < existing.firstDateStr) {
        wkMap.set(mondayStr, { firstDateStr: ev.date_str, title: ev.course_title });
      }
    }

    const blockWeekMap = new Map<string, { mondayStr: string; firstDateStr: string; courses: string[] }>();
    for (const [, wkMap] of courseWeeks.entries()) {
      if (wkMap.size >= 1 && wkMap.size <= 5) {
        for (const [mondayStr, info] of wkMap.entries()) {
          const entry = blockWeekMap.get(mondayStr) || {
            mondayStr,
            firstDateStr: info.firstDateStr,
            courses: [],
          };
          if (info.firstDateStr < entry.firstDateStr) {
            entry.firstDateStr = info.firstDateStr;
          }
          if (!entry.courses.includes(info.title)) {
            entry.courses.push(info.title);
          }
          blockWeekMap.set(mondayStr, entry);
        }
      }
    }

    return Array.from(blockWeekMap.values()).sort((a, b) =>
      a.mondayStr.localeCompare(b.mondayStr)
    );
  }, [visibleEvents, semesterBounds.start, semesterBounds.end]);

  const activeSubscriptionUrl =
    subscriptionInfo?.subscription_url || calendarData?.subscription_url || null;

  const effectiveCacheAge = useMemo(
    () => formatTimestampAge(calendarData?.fetched_at || cacheTimestamp, language),
    [calendarData?.fetched_at, cacheTimestamp, language]
  );

  return (
    <div
      ref={calendarContainerRef}
      data-calendar-root="true"
      className="p-4 sm:p-5 lg:p-6 max-w-7xl mx-auto space-y-4 animate-in fade-in duration-200"
    >
      {/* Compact Single-Row Top Header & Primary Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-slate-100 tracking-tight flex items-center gap-2">
            <CalendarIcon className="h-5 w-5 sm:h-6 sm:w-6 shrink-0" style={{ color: 'var(--accent, #0AACA5)' }} />
            <span>{t('calendar.title')}</span>
          </h1>
          <SyncRefreshControl
            isSyncing={isLoading || isSyncing}
            onRefresh={handleRecheckCurrentSemester}
            title={t('calendar.recheck.button')}
          />
        </div>

        {/* Compact Action Toolbar: Last Save Info + Manual Recheck grouped together, plus Export */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl border border-slate-200 bg-white p-0.5 shadow-2xs dark:border-slate-700 dark:bg-slate-800">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
              <Clock className="h-3 w-3 shrink-0 text-slate-400" />
              {t('calendar.cache_age_label', { time: effectiveCacheAge })}
            </span>
            <button
              type="button"
              onClick={() => {
                setSelectedRecheckIds(
                  mergedCourses
                    .filter((c) => c.semester === currentSemesterId)
                    .map((c) => c.course_ref_id)
                );
                setIsRecheckModalOpen(true);
              }}
              className="min-h-10 sm:min-h-7 whitespace-nowrap inline-flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-100 dark:hover:bg-slate-600 transition cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" />
              <span>{t('calendar.recheck.button')}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              if (!icsImportCourseId && mergedCourses[0]) {
                setIcsImportCourseId(mergedCourses[0].course_ref_id);
              }
              setIsExportModalOpen(true);
            }}
            className="min-h-11 sm:min-h-8 whitespace-nowrap inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition cursor-pointer"
          >
            <Share2 className="h-3.5 w-3.5 shrink-0" />
            <span>{t('calendar.export_subscribe')}</span>
          </button>
        </div>
      </div>

      {/* Progressive Sync Live Status Banner */}
      {syncProgress && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-xl border border-[#0AACA5]/30 bg-[#0AACA5]/10 px-4 py-3 text-xs text-slate-800 dark:text-slate-100 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-bold truncate">
                {t('calendar.sync_progress', {
                  current: syncProgress.current,
                  total: syncProgress.total,
                  title: syncProgress.title,
                })}
              </span>
            </div>
            <span className="text-[11px] font-bold text-[#0AACA5] shrink-0">
              {Math.round((syncProgress.current / Math.max(1, syncProgress.total)) * 100)}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
            <div
              className="h-full bg-[#0AACA5] transition-all duration-200"
              style={{
                width: `${Math.min(100, Math.round((syncProgress.current / Math.max(1, syncProgress.total)) * 100))}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Notices & Error Banners */}
      {errorMsg && <ErrorNotice message={errorMsg} onDismiss={() => setErrorMsg(null)} />}

      {statusBanner && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-800 flex items-center justify-between gap-3 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
          <div className="flex items-center gap-2">
            <Check className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{statusBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label={t('Schliessen')}
            className="p-1 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-900/40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {coursesNeedingScheduleCount > 0 && !isScheduleWarningDismissed && (
        <div className="rounded-2xl border border-amber-200/90 bg-amber-50/80 px-4 py-3.5 text-xs text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <Sparkles className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
            <div className="min-w-0 flex-1">
              <p className="font-bold">
                {t('calendar.manual_schedule_hint_title', {
                  count: coursesNeedingScheduleCount,
                })}
              </p>
              <p className="text-amber-800/90 dark:text-amber-300/90 mt-0.5">
                {t('calendar.manual_schedule_hint_body')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
            <button
              type="button"
              onClick={() => {
                const firstNeeding = mergedCourses.find((c) => c.needs_manual_schedule);
                openRuleModal(firstNeeding?.course_ref_id);
              }}
              className="min-h-11 sm:min-h-9 shrink-0 rounded-xl bg-amber-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-700 transition cursor-pointer"
            >
              {t('calendar.add_schedule')}
            </button>
            <button
              type="button"
              onClick={handleDismissScheduleWarning}
              aria-label={t('Schliessen')}
              title={t('Schliessen')}
              className="min-h-11 min-w-11 sm:min-h-9 sm:min-w-9 flex items-center justify-center rounded-xl p-2 text-amber-800 hover:bg-amber-100 dark:text-amber-300 dark:hover:bg-amber-900/40 transition cursor-pointer shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* View Switcher & Date Navigation Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3 sm:p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 flex flex-col md:flex-row md:items-center justify-between gap-3">
        {/* 4 View Mode Tabs */}
        <div
          role="tablist"
          aria-label={t('calendar.views_label')}
          className="grid grid-cols-2 sm:flex items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800"
        >
          {(
            [
              { id: 'timetable', label: t('calendar.view.timetable') },
              { id: 'week', label: t('calendar.view.week') },
              { id: 'month', label: t('calendar.view.month') },
              { id: 'agenda', label: t('calendar.view.agenda') },
            ] as { id: CalendarViewMode; label: string }[]
          ).map((tab) => {
            const active = viewMode === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={active}
                type="button"
                onClick={() => handleChangeViewMode(tab.id)}
                className={`min-h-11 sm:min-h-8 rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Date / Semester Period Navigation */}
        {viewMode !== 'agenda' ? (
          <div className="flex flex-wrap items-center justify-between md:justify-end gap-2">
            {viewMode === 'timetable' && (
              <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800 text-[11px]">
                <button
                  type="button"
                  onClick={() => jumpToSemesterHalf('first')}
                  className="min-h-9 sm:min-h-7 whitespace-nowrap rounded-lg px-2.5 py-1 font-semibold text-slate-700 hover:bg-white dark:text-slate-300 dark:hover:bg-slate-700 transition cursor-pointer"
                >
                  {t('calendar.period.first_half')}
                </button>
                <button
                  type="button"
                  onClick={() => jumpToSemesterHalf('second')}
                  className="min-h-9 sm:min-h-7 whitespace-nowrap rounded-lg px-2.5 py-1 font-semibold text-slate-700 hover:bg-white dark:text-slate-300 dark:hover:bg-slate-700 transition cursor-pointer"
                >
                  {t('calendar.period.second_half')}
                </button>
                {blockCourseWeeks.map((bw, idx) => {
                  const dt = parseYmd(bw.firstDateStr);
                  const shortDate = `${dt.getDate()}.${dt.getMonth() + 1}.`;
                  const isCurrentWeek = weekDays[0]?.dateStr === bw.mondayStr;
                  return (
                    <button
                      key={bw.mondayStr}
                      type="button"
                      onClick={() => setReferenceDate(parseYmd(bw.mondayStr))}
                      title={bw.courses.join(', ')}
                      className={`min-h-9 sm:min-h-7 whitespace-nowrap rounded-lg px-2 py-1 font-semibold transition cursor-pointer ${
                        isCurrentWeek
                          ? 'bg-[#0AACA5] text-white shadow-2xs'
                          : 'text-[#0AACA5] hover:bg-white dark:hover:bg-slate-700'
                      }`}
                    >
                      {t('calendar.period.block_week', { index: idx + 1, date: shortDate })}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => navigatePeriod(-1)}
                aria-label={t('calendar.prev')}
                className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => navigatePeriod(0)}
                className="min-h-11 sm:min-h-8 rounded-xl border border-slate-200 bg-white px-3 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
              >
                {t('calendar.today')}
              </button>
              <button
                type="button"
                onClick={() => navigatePeriod(1)}
                aria-label={t('calendar.next')}
                className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <span className="text-xs font-bold text-slate-800 dark:text-slate-200 ml-1">
                {viewMode === 'month'
                  ? referenceDate.toLocaleDateString(language === 'en' ? 'en-GB' : 'de-CH', {
                      month: 'long',
                      year: 'numeric',
                    })
                  : `${weekDays[0].dateStr} – ${weekDays[displayedWeekdays.length - 1].dateStr}`}
              </span>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setAgendaFilter('upcoming')}
              className={`min-h-10 sm:min-h-8 rounded-lg px-3 py-1 text-xs font-bold transition cursor-pointer ${
                agendaFilter === 'upcoming'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t('calendar.agenda.upcoming')}
            </button>
            <button
              type="button"
              onClick={() => setAgendaFilter('all')}
              className={`min-h-10 sm:min-h-8 rounded-lg px-3 py-1 text-xs font-bold transition cursor-pointer ${
                agendaFilter === 'all'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {t('calendar.agenda.entire_semester')}
            </button>
          </div>
        )}
      </div>

      {/* Main Content Layout: Calendar Viewport + Collapsible & Scrollable Course Status Panel */}
      <div className="flex flex-col xl:flex-row gap-5 items-start">
        {/* Left/Center: Active Calendar or Timetable View (expands to full width when right panel is collapsed) */}
        <div className="w-full xl:flex-1 space-y-4 min-w-0">
          {/* TIMETABLE OR WEEK VIEW */}
          {(viewMode === 'timetable' || viewMode === 'week') && (
            <div className="rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-slate-900 overflow-hidden">
              {/* Mobile Day Selector Pill Bar */}
              {isMobile && (
                <div className="border-b border-slate-200 dark:border-slate-800 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-600 dark:text-slate-300">
                      {t('calendar.mobile.select_day')}
                    </span>
                    <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
                      <button
                        type="button"
                        onClick={() => setMobileWeekSubView('day')}
                        className={`min-h-9 rounded-md px-2.5 py-1 text-[11px] font-bold cursor-pointer ${
                          mobileWeekSubView === 'day'
                            ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-white'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {t('calendar.mobile.day_view')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMobileWeekSubView('grid')}
                        className={`min-h-9 rounded-md px-2.5 py-1 text-[11px] font-bold cursor-pointer ${
                          mobileWeekSubView === 'grid'
                            ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-white'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {t('calendar.mobile.week_grid')}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-7 gap-1">
                    {weekDays.map((wd) => {
                      const dayEvents = weekEventsByDay.get(wd.weekday) || [];
                      const isSelected = selectedWeekday === wd.weekday;
                      return (
                        <button
                          key={wd.dateStr}
                          type="button"
                          onClick={() => {
                            setSelectedWeekday(wd.weekday);
                            setMobileWeekSubView('day');
                          }}
                          className={`min-h-12 flex flex-col items-center justify-center rounded-xl py-1.5 px-1 text-xs font-bold transition cursor-pointer ${
                            isSelected
                              ? 'bg-[#0AACA5] text-white shadow-xs'
                              : 'bg-slate-50 text-slate-700 hover:bg-slate-100 dark:bg-slate-800/70 dark:text-slate-200'
                          }`}
                        >
                          <span className="text-[10px] opacity-80">
                            {t(WEEKDAY_SHORT_KEYS[wd.weekday])}
                          </span>
                          <span>{wd.date.getDate()}</span>
                          <div className="flex items-center gap-0.5 mt-0.5 h-1.5">
                            {dayEvents.slice(0, 3).map((ev) => (
                              <span
                                key={ev.uid}
                                className="h-1.5 w-1.5 rounded-full"
                                style={{
                                  backgroundColor: isSelected
                                    ? '#ffffff'
                                    : `var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})`,
                                }}
                              />
                            ))}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Mobile Single-Day Comfortable View */}
              {isMobile && mobileWeekSubView === 'day' ? (
                <div className="p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      {t(WEEKDAY_LONG_KEYS[selectedWeekday])} ({weekDays[selectedWeekday]?.dateStr})
                    </h3>
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {(weekEventsByDay.get(selectedWeekday) || []).length}{' '}
                      {t('calendar.events_count')}
                    </span>
                  </div>

                  {(weekEventsByDay.get(selectedWeekday) || []).length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      {t('calendar.no_events_on_day')}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {(weekEventsByDay.get(selectedWeekday) || []).map((ev) => (
                        <button
                          key={ev.uid}
                          type="button"
                          onClick={() => setSelectedEvent(ev)}
                          className="w-full text-left rounded-xl border border-slate-200/90 bg-slate-50/70 p-3.5 hover:bg-slate-100/80 dark:border-slate-800 dark:bg-slate-800/50 dark:hover:bg-slate-800 transition flex items-start gap-3 cursor-pointer"
                        >
                          <div
                            className="w-1.5 self-stretch rounded-full shrink-0"
                            style={{ backgroundColor: `var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})` }}
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                                {ev.title}
                              </span>
                              <span className="shrink-0 rounded-md bg-white px-2 py-0.5 text-[11px] font-bold text-slate-700 shadow-2xs dark:bg-slate-900 dark:text-slate-200">
                                {ev.all_day
                                  ? t('calendar.all_day')
                                  : `${ev.start_time_str}–${ev.end_time_str}`}
                              </span>
                            </div>
                            <p className="text-xs font-medium text-slate-600 dark:text-slate-300 truncate">
                              {ev.course_title}
                            </p>
                            {ev.location && (
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-1">
                                <MapPin className="h-3 w-3 shrink-0" />
                                <span className="truncate">{ev.location}</span>
                              </p>
                            )}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                /* Desktop / Tablet (or Mobile Grid Subview) Multi-Column Time Grid */
                <div
                  className="overflow-x-auto"
                  role="region"
                  aria-label={t('calendar.view.timetable')}
                  tabIndex={0}
                >
                  <div className="min-w-[680px]">
                    {/* Column Headers */}
                    <div
                      className="grid border-b border-slate-200 bg-slate-50/80 dark:border-slate-800 dark:bg-slate-800/50"
                      style={{
                        gridTemplateColumns: `64px repeat(${displayedWeekdays.length}, minmax(0, 1fr))`,
                      }}
                    >
                      <div className="py-1.5 px-2 text-center text-[10px] font-bold uppercase text-slate-400 flex items-center justify-center">
                        CET/CEST
                      </div>
                      {displayedWeekdays.map((wd) => {
                        const dayInfo = weekDays[wd];
                        const isToday = dayInfo.dateStr === formatYmd(new Date());
                        return (
                          <div
                            key={wd}
                            className={`border-l border-slate-200/80 py-1.5 px-2 text-center dark:border-slate-800 ${
                              isToday ? 'bg-[#0AACA5]/10' : ''
                            }`}
                          >
                            <div className="text-xs font-bold text-slate-800 dark:text-slate-100 leading-tight">
                              {t(WEEKDAY_SHORT_KEYS[wd])}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">
                              {dayInfo.date.getDate()}.{dayInfo.date.getMonth() + 1}.
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* All-Day / Deadlines Strip */}
                    {displayedWeekdays.some((wd) =>
                      (weekEventsByDay.get(wd) || []).some((e) => e.all_day)
                    ) && (
                      <div
                        className="grid border-b border-slate-200 bg-amber-50/30 dark:border-slate-800 dark:bg-amber-950/10"
                        style={{
                          gridTemplateColumns: `64px repeat(${displayedWeekdays.length}, minmax(0, 1fr))`,
                        }}
                      >
                        <div className="p-2 text-[10px] font-bold text-slate-500 dark:text-slate-400 flex items-center justify-center">
                          {t('calendar.all_day')}
                        </div>
                        {displayedWeekdays.map((wd) => {
                          const allDayEvs = (weekEventsByDay.get(wd) || []).filter(
                            (e) => e.all_day
                          );
                          return (
                            <div
                              key={wd}
                              className="border-l border-slate-200/80 p-1.5 space-y-1 dark:border-slate-800"
                            >
                              {allDayEvs.map((ev) => (
                                <button
                                  key={ev.uid}
                                  type="button"
                                  onClick={() => setSelectedEvent(ev)}
                                  style={{
                                    backgroundColor: `var(--course-color-${ev.course_ref_id}-bg, ${ev.color || '#0AACA5'}22)`,
                                    borderLeft: `3px solid var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})`,
                                  }}
                                  className="w-full text-left rounded px-1.5 py-1 text-[10px] font-bold text-slate-800 dark:text-slate-100 truncate block cursor-pointer hover:opacity-90"
                                  title={`${ev.title} (${ev.course_title})`}
                                >
                                  {ev.title}
                                </button>
                              ))}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Timed Grid Body */}
                    <div
                      className="grid relative"
                      style={{
                        gridTemplateColumns: `64px repeat(${displayedWeekdays.length}, minmax(0, 1fr))`,
                        height: `${hoursList.length * HOUR_HEIGHT_PX}px`,
                      }}
                    >
                      {/* Hour Labels Column */}
                      <div className="relative border-r border-slate-200 dark:border-slate-800 bg-slate-50/40 dark:bg-slate-900/40">
                        {hoursList.map((hr, idx) => (
                          <div
                            key={hr}
                            style={{ top: `${idx * HOUR_HEIGHT_PX}px`, height: `${HOUR_HEIGHT_PX}px` }}
                            className="absolute inset-x-0 border-b border-slate-100 dark:border-slate-800/70 pr-2 pt-0.5 text-right text-[11px] font-semibold text-slate-400"
                          >
                            {String(hr).padStart(2, '0')}:00
                          </div>
                        ))}
                      </div>

                      {/* Day Columns with Positioned Events */}
                      {displayedWeekdays.map((wd) => {
                        const dayEvs = weekEventsByDay.get(wd) || [];
                        const positioned = layoutDayEvents(
                          dayEvs,
                          gridStartHour * 60,
                          gridEndHour * 60
                        );
                        return (
                          <div
                            key={wd}
                            className="relative border-l border-slate-200/70 dark:border-slate-800"
                          >
                            {/* Horizontal hour lines */}
                            {hoursList.map((hr, idx) => (
                              <div
                                key={hr}
                                style={{ top: `${idx * HOUR_HEIGHT_PX}px`, height: `${HOUR_HEIGHT_PX}px` }}
                                className="absolute inset-x-0 border-b border-slate-100 dark:border-slate-800/60 pointer-events-none"
                              />
                            ))}

                            {/* Positioned Event Blocks */}
                            {positioned.map((pos) => {
                              const widthPct = 100 / pos.colCount;
                              const leftPct = pos.colIndex * widthPct;
                              const color = pos.event.color || '#0AACA5';
                              const isUltraShort = pos.durationMin < 45;
                              const isShortSession = pos.durationMin >= 45 && pos.durationMin <= 65;

                              return (
                                <button
                                  key={pos.event.uid}
                                  type="button"
                                  onClick={() => setSelectedEvent(pos.event)}
                                  style={{
                                    top: `${pos.topPct}%`,
                                    height: `${pos.heightPct}%`,
                                    left: `calc(${leftPct}% + 2px)`,
                                    width: `calc(${widthPct}% - 4px)`,
                                    backgroundColor: `var(--course-color-${pos.event.course_ref_id}-bg, ${color}1F)`,
                                    borderLeft: `4px solid var(--course-color-${pos.event.course_ref_id}, ${color})`,
                                  }}
                                  className={`absolute rounded-lg text-left overflow-hidden shadow-2xs hover:shadow-md transition cursor-pointer bg-white/90 dark:bg-slate-900/90 ${
                                    isUltraShort
                                      ? 'px-1.5 py-0 flex items-center gap-1.5'
                                      : isShortSession
                                        ? 'px-1.5 py-0.5 flex flex-col justify-center gap-0'
                                        : 'px-1.5 py-1 flex flex-col justify-between'
                                  }`}
                                  title={`${pos.event.start_time_str}–${pos.event.end_time_str} ${pos.event.title} (${pos.event.course_title})`}
                                >
                                  {isUltraShort ? (
                                    <>
                                      <span
                                        className="text-[10px] font-extrabold leading-none shrink-0"
                                        style={{ color }}
                                      >
                                        {pos.event.start_time_str}
                                      </span>
                                      <span className="text-[11px] font-bold text-slate-900 dark:text-slate-100 leading-none truncate">
                                        {pos.event.title}
                                      </span>
                                    </>
                                  ) : isShortSession ? (
                                    <>
                                      <div className="flex items-center justify-between gap-1 min-w-0 leading-none">
                                        <span
                                          className="text-[10px] font-extrabold leading-tight truncate shrink-0"
                                          style={{ color }}
                                        >
                                          {pos.event.start_time_str}–{pos.event.end_time_str}
                                        </span>
                                        {pos.event.location && (
                                          <span className="text-[9px] text-slate-500 dark:text-slate-400 truncate flex items-center gap-0.5 max-w-[55%]">
                                            <MapPin className="h-2.5 w-2.5 shrink-0" />
                                            <span className="truncate">{pos.event.location}</span>
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[11px] font-bold text-slate-900 dark:text-slate-100 leading-tight truncate">
                                        {pos.event.title}
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="min-w-0">
                                        <div
                                          className="text-[10px] font-extrabold leading-tight truncate"
                                          style={{ color }}
                                        >
                                          {pos.event.start_time_str}–{pos.event.end_time_str}
                                        </div>
                                        <div className="text-xs font-bold text-slate-900 dark:text-slate-100 leading-snug line-clamp-2">
                                          {pos.event.title}
                                        </div>
                                        {pos.event.title !== pos.event.course_title &&
                                          pos.durationMin >= 95 && (
                                            <div className="text-[10px] font-medium text-slate-600 dark:text-slate-300 truncate">
                                              {pos.event.course_title}
                                            </div>
                                          )}
                                      </div>
                                      {pos.event.location && (
                                        <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate flex items-center gap-0.5">
                                          <MapPin className="h-2.5 w-2.5 shrink-0" />
                                          <span className="truncate">{pos.event.location}</span>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* MONTH VIEW */}
          {viewMode === 'month' && (
            <div className="rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-slate-900 overflow-hidden">
              <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-800/50">
                {WEEKDAY_SHORT_KEYS.map((key) => (
                  <div
                    key={key}
                    className="py-2 text-center text-xs font-bold text-slate-600 dark:text-slate-300"
                  >
                    {t(key)}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-7">
                {monthCells.map((cell) => {
                  const isSelected = cell.dateStr === selectedMonthDateStr;
                  const isToday = cell.dateStr === formatYmd(new Date());
                  return (
                    <div
                      key={cell.dateStr}
                      onClick={() => setSelectedMonthDateStr(cell.dateStr)}
                      className={`min-h-16 sm:min-h-24 border-b border-r border-slate-100 p-1.5 sm:p-2 transition cursor-pointer dark:border-slate-800 ${
                        !cell.inCurrentMonth
                          ? 'bg-slate-50/50 text-slate-400 dark:bg-slate-950/40 dark:text-slate-600'
                          : 'bg-white dark:bg-slate-900'
                      } ${isSelected ? 'ring-2 ring-inset ring-[#0AACA5]' : ''}`}
                    >
                      <div className="flex items-center justify-between">
                        <span
                          className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${
                            isToday
                              ? 'bg-[#0AACA5] text-white'
                              : 'text-slate-700 dark:text-slate-200'
                          }`}
                        >
                          {cell.date.getDate()}
                        </span>
                        {cell.events.length > 0 && (
                          <span className="text-[10px] font-bold text-slate-400 sm:hidden">
                            {cell.events.length}
                          </span>
                        )}
                      </div>

                      {/* Desktop event pills */}
                      <div className="hidden sm:block mt-1 space-y-1">
                        {cell.events.slice(0, 3).map((ev) => (
                          <button
                            key={ev.uid}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedEvent(ev);
                            }}
                            style={{
                              backgroundColor: `var(--course-color-${ev.course_ref_id}-bg, ${ev.color || '#0AACA5'}20)`,
                              borderLeft: `3px solid var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})`,
                            }}
                            className="w-full text-left truncate rounded px-1.5 py-0.5 text-[10px] font-semibold text-slate-800 dark:text-slate-100 block cursor-pointer"
                          >
                            {!ev.all_day && `${ev.start_time_str} `}
                            {ev.title}
                          </button>
                        ))}
                        {cell.events.length > 3 && (
                          <div className="text-[10px] font-bold text-slate-500 pl-1">
                            +{cell.events.length - 3} {t('calendar.more')}
                          </div>
                        )}
                      </div>

                      {/* Mobile event dots */}
                      <div className="flex sm:hidden flex-wrap gap-1 mt-2">
                        {cell.events.slice(0, 4).map((ev) => (
                          <span
                            key={ev.uid}
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: `var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})` }}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Selected Day Event Details List below Month Grid */}
              <div className="border-t border-slate-200 p-4 dark:border-slate-800 space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {t('calendar.events_on_date', { date: selectedMonthDateStr })}
                </h3>
                {(() => {
                  const dayEvs =
                    monthCells.find((c) => c.dateStr === selectedMonthDateStr)?.events || [];
                  if (dayEvs.length === 0) {
                    return (
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {t('calendar.no_events_on_day')}
                      </p>
                    );
                  }
                  return (
                    <div className="space-y-2">
                      {dayEvs.map((ev) => (
                        <button
                          key={ev.uid}
                          type="button"
                          onClick={() => setSelectedEvent(ev)}
                          className="w-full text-left rounded-xl border border-slate-200 p-3 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/60 flex items-center justify-between gap-3 cursor-pointer"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span
                              className="h-3 w-3 rounded-full shrink-0"
                              style={{ backgroundColor: `var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})` }}
                            />
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                                {ev.title}
                              </p>
                              <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                                {ev.course_title}
                                {ev.location ? ` • ${ev.location}` : ''}
                              </p>
                            </div>
                          </div>
                          <span className="shrink-0 text-xs font-bold text-slate-700 dark:text-slate-200">
                            {ev.all_day
                              ? t('calendar.all_day')
                              : `${ev.start_time_str}–${ev.end_time_str}`}
                          </span>
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {/* AGENDA VIEW */}
          {viewMode === 'agenda' && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-6 shadow-xs dark:border-slate-800 dark:bg-slate-900 space-y-5">
              {agendaGroups.length === 0 ? (
                <div className="py-12 text-center space-y-3">
                  <CalendarIcon className="h-10 w-10 text-slate-300 dark:text-slate-700 mx-auto" />
                  <p className="text-sm font-bold text-slate-700 dark:text-slate-300">
                    {t('calendar.agenda.empty_title')}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                    {t('calendar.agenda.empty_body')}
                  </p>
                </div>
              ) : (
                agendaGroups.map(([dateStr, evs]) => {
                  const dt = parseYmd(dateStr);
                  return (
                    <div key={dateStr} className="space-y-2">
                      <div className="flex items-center gap-2 border-b border-slate-100 pb-1.5 dark:border-slate-800">
                        <span className="text-xs font-extrabold text-slate-900 dark:text-slate-100">
                          {dt.toLocaleDateString(language === 'en' ? 'en-GB' : 'de-CH', {
                            weekday: 'long',
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                          })}
                        </span>
                        <span className="text-[11px] text-slate-400">({dateStr})</span>
                      </div>
                      <div className="space-y-2">
                        {evs.map((ev) => (
                          <div
                            key={ev.uid}
                            onClick={() => setSelectedEvent(ev)}
                            className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-3 hover:bg-slate-100/70 transition flex flex-col sm:flex-row sm:items-center justify-between gap-2 cursor-pointer dark:border-slate-800 dark:bg-slate-800/40 dark:hover:bg-slate-800"
                          >
                            <div className="flex items-start gap-3 min-w-0">
                              <div
                                className="w-1.5 self-stretch rounded-full shrink-0"
                                style={{ backgroundColor: `var(--course-color-${ev.course_ref_id}, ${ev.color || '#0AACA5'})` }}
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                    {ev.title}
                                  </span>
                                  <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold bg-slate-200/70 text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                                    {ev.kind === 'deadline'
                                      ? t('calendar.kind.deadline')
                                      : ev.kind === 'lecture'
                                      ? t('calendar.kind.lecture')
                                      : t('calendar.kind.appointment')}
                                  </span>
                                </div>
                                <p className="text-xs text-slate-600 dark:text-slate-300 truncate mt-0.5">
                                  {ev.course_title}
                                  {ev.location ? ` • ${ev.location}` : ''}
                                </p>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                              <span className="rounded-lg bg-white px-2.5 py-1 text-xs font-bold text-slate-800 shadow-2xs dark:bg-slate-900 dark:text-slate-200">
                                {ev.all_day
                                  ? t('calendar.all_day')
                                  : `${ev.start_time_str}–${ev.end_time_str}`}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        {/* Right: Collapsible & Internally Scrollable Courses & ILIAS Calendar Status Panel */}
        {isCoursesPanelCollapsed ? (
          <div className="w-full xl:w-auto shrink-0 xl:sticky xl:top-4">
            <button
              type="button"
              onClick={() => toggleCoursesPanelCollapsed(false)}
              aria-label={t('calendar.courses_panel.expand')}
              title={t('calendar.courses_panel.expand')}
              className="w-full xl:w-12 min-h-11 xl:py-4 rounded-2xl border border-slate-200 bg-white px-3 xl:px-1.5 py-2.5 shadow-xs hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800/80 flex xl:flex-col items-center justify-between xl:justify-center gap-2.5 text-slate-700 dark:text-slate-200 transition cursor-pointer"
            >
              <ChevronLeft className="h-4 w-4 shrink-0 text-[#0AACA5]" />
              <span className="whitespace-nowrap shrink-0 rounded-full bg-[#0AACA5]/15 px-1.5 py-0.5 text-[11px] font-extrabold text-[#0AACA5] leading-none">
                {filteredPanelCourses.length}
              </span>
              <span className="text-xs font-bold xl:[writing-mode:vertical-rl] xl:rotate-180 whitespace-nowrap">
                {t('calendar.courses_panel.title')}
              </span>
            </button>
          </div>
        ) : (
          <div className="w-full xl:w-[380px] shrink-0 xl:sticky xl:top-4">
            <div className="max-h-[75vh] xl:max-h-[calc(100vh-6rem)] flex flex-col rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs dark:border-slate-800 dark:bg-slate-900 overflow-hidden">
              <div className="shrink-0 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-sm font-extrabold text-slate-900 dark:text-slate-100 truncate">
                    {t('calendar.courses_panel.title')}
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {t('calendar.courses_panel.subtitle')}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => openRuleModal()}
                    className="min-h-9 sm:min-h-7 shrink-0 whitespace-nowrap inline-flex items-center gap-1 rounded-xl bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 transition cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('calendar.rule.add_short')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleCoursesPanelCollapsed(true)}
                    aria-label={t('calendar.courses_panel.collapse')}
                    title={t('calendar.courses_panel.collapse')}
                    className="min-h-9 min-w-9 sm:min-h-7 sm:min-w-7 shrink-0 inline-flex items-center justify-center rounded-xl border border-slate-200/80 bg-white text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 transition cursor-pointer"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Semester & Category Filter Controls */}
              <div className="shrink-0 grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                <div className="space-y-1">
                  <label className="flex items-center gap-1 text-[11px] font-bold text-slate-600 dark:text-slate-300">
                    <Filter className="h-3 w-3 text-[#0AACA5]" />
                    <span>{t('calendar.filter.semester_label')}</span>
                  </label>
                  <select
                    value={panelSemesterFilter}
                    onChange={(e) => setPanelSemesterFilter(e.target.value)}
                    aria-label={t('calendar.filter.semester_label')}
                    className="min-h-11 sm:min-h-8 w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    <option value="ALL">{t('calendar.filter.all_semesters')}</option>
                    {availableCalendarSemesters.map((sem) => (
                      <option key={sem} value={sem}>
                        {sem}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="flex items-center gap-1 text-[11px] font-bold text-slate-600 dark:text-slate-300">
                    <Filter className="h-3 w-3 text-[#0AACA5]" />
                    <span>{t('calendar.filter.category_label')}</span>
                  </label>
                  <select
                    value={panelCategoryFilter}
                    onChange={(e) =>
                      setPanelCategoryFilter(e.target.value as 'all' | 'courses' | 'groups')
                    }
                    aria-label={t('calendar.filter.category_label')}
                    className="min-h-11 sm:min-h-8 w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  >
                    <option value="all">{t('calendar.filter.category_all')}</option>
                    <option value="courses">{t('calendar.filter.category_courses')}</option>
                    <option value="groups">{t('calendar.filter.category_groups')}</option>
                  </select>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto min-h-0 pr-1 pt-3 space-y-2.5">
              {filteredPanelCourses.map((course) => {
                const isHidden = hiddenCourses.includes(course.course_ref_id);
                const courseRules = (calendarData?.rules || []).filter(
                  (r) => r.course_ref_id === course.course_ref_id
                );
                const totalSessions = courseSessionCountMap.get(course.course_ref_id) || 0;
                const hasLecturesOrRules =
                  totalSessions > 0 || (course.custom_rule_count ?? 0) > 0;
                const canToggleIgnore = !hasLecturesOrRules || Boolean(course.ignored_missing_schedule);
                const statusVal = course.status || course.feed_status || 'not_imported';
                const isSyncedFromIlias =
                  statusVal === 'imported_with_lectures' ||
                  statusVal === 'imported_deadlines_only' ||
                  statusVal === 'valid_empty';
                const isInfoOpen = openInfoCourseId === course.course_ref_id;
                const lastCheckedText = course.last_imported_at
                  ? t('calendar.course_last_checked', {
                      time: formatTimestampAge(course.last_imported_at, language),
                    })
                  : t('calendar.course_never_checked');

                return (
                  <div
                    key={course.course_ref_id}
                    className={`rounded-xl border p-3 transition space-y-2 ${
                      isHidden
                        ? 'border-slate-200/60 bg-slate-50/40 opacity-60 dark:border-slate-800/60 dark:bg-slate-900/30'
                        : 'border-slate-200 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-800/40'
                    }`}
                  >
                    {/* Course Header Row */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <CourseColorPicker
                          courseRefId={course.course_ref_id}
                          courseTitle={course.course_title}
                          color={course.color}
                          onLivePreview={handleColorLivePreview}
                          onCommit={commitColorChange}
                        />
                        {course.course_ref_id === UNISPORT_CALENDAR_COURSE_ID ? (
                          onOpenUnisport ? (
                            <button
                              type="button"
                              onClick={onOpenUnisport}
                              className="text-left text-xs font-bold text-slate-900 hover:text-[#0AACA5] dark:text-slate-100 truncate block max-w-full cursor-pointer"
                              title={course.course_title}
                            >
                              {course.course_title}
                            </button>
                          ) : (
                            <span
                              className="text-left text-xs font-bold text-slate-900 dark:text-slate-100 truncate block max-w-full"
                              title={course.course_title}
                            >
                              {course.course_title}
                            </span>
                          )
                        ) : (
                          <button
                            type="button"
                            onClick={() => onSelectCourse(course.course_ref_id)}
                            className="text-left text-xs font-bold text-slate-900 hover:text-[#0AACA5] dark:text-slate-100 truncate block max-w-full cursor-pointer"
                            title={course.course_title}
                          >
                            {course.course_title}
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => toggleCourseVisibility(course.course_ref_id)}
                          aria-label={
                            isHidden ? t('calendar.show_course') : t('calendar.hide_course')
                          }
                          title={isHidden ? t('calendar.show_course') : t('calendar.hide_course')}
                          className="min-h-9 min-w-9 sm:min-h-7 sm:min-w-7 inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-700 cursor-pointer"
                        >
                          {isHidden ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => openRuleModal(course.course_ref_id)}
                          aria-label={t('calendar.add_schedule')}
                          title={t('calendar.add_schedule')}
                          className="min-h-9 min-w-9 sm:min-h-7 sm:min-w-7 shrink-0 inline-flex items-center justify-center rounded-lg bg-white text-slate-700 shadow-2xs hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5 shrink-0" />
                        </button>
                      </div>
                    </div>

                    {/* Single-Line Compact Metadata Row: Semester/Group + Green Checkmark + Info Button + Session Count */}
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                        <span className="whitespace-nowrap shrink-0 rounded-md bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-bold text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                          {course.course_ref_id === UNISPORT_CALENDAR_COURSE_ID
                            ? t('unisport.title')
                            : course.semester || t('calendar.badge_group_short')}
                        </span>

                        {renderFeedStatusIcon(
                          statusVal,
                          hasLecturesOrRules,
                          Boolean(course.ignored_missing_schedule)
                        )}

                        {totalSessions > 0 && (
                          <span className="whitespace-nowrap shrink-0 rounded-md bg-white/90 px-2 py-0.5 text-[11px] font-semibold text-slate-700 shadow-2xs dark:bg-slate-900/80 dark:text-slate-200">
                            {totalSessions === 1
                              ? t('calendar.course_sessions_count_one')
                              : t('calendar.course_sessions_count', { count: totalSessions })}
                          </span>
                        )}

                        {course.ignored_missing_schedule && (
                          <span className="whitespace-nowrap shrink-0 inline-flex items-center gap-1 rounded-full bg-slate-200/80 px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:bg-slate-700 dark:text-slate-200">
                            <BellOff className="h-2.5 w-2.5 shrink-0" />
                            {t('calendar.status.badge_ignored')}
                          </span>
                        )}

                        <button
                          type="button"
                          onClick={() =>
                            setOpenInfoCourseId(isInfoOpen ? null : course.course_ref_id)
                          }
                          aria-label={t('calendar.info.button_label')}
                          aria-expanded={isInfoOpen}
                          title={`${
                            isSyncedFromIlias
                              ? t('calendar.info.synced_from_ilias')
                              : t('calendar.status.not_checked')
                          } • ${lastCheckedText}`}
                          className={`min-h-8 min-w-8 sm:min-h-6 sm:min-w-6 inline-flex items-center justify-center rounded-full transition cursor-pointer ${
                            isInfoOpen
                              ? 'bg-[#0AACA5]/15 text-[#0AACA5]'
                              : 'text-slate-400 hover:bg-slate-200/70 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700 dark:hover:text-slate-300'
                          }`}
                        >
                          <Info className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {canToggleIgnore && (
                        <button
                          type="button"
                          onClick={() =>
                            handleToggleIgnoreSchedule(
                              course.course_ref_id,
                              !course.ignored_missing_schedule
                            )
                          }
                          className="min-h-8 sm:min-h-6 whitespace-nowrap shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-200/90 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          {course.ignored_missing_schedule ? (
                            <>
                              <Bell className="h-3 w-3 text-[#0AACA5] shrink-0" />
                              <span>{t('calendar.unignore_missing_schedule')}</span>
                            </>
                          ) : (
                            <>
                              <BellOff className="h-3 w-3 text-slate-400 shrink-0" />
                              <span>{t('calendar.ignore_missing_schedule')}</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {/* Expandable Sync & Last-Checked Info Popover */}
                    {isInfoOpen && (
                      <div data-escape-scope className="rounded-lg border border-slate-200/80 bg-white p-2.5 text-[11px] text-slate-600 shadow-2xs dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-300 space-y-1">
                        <div className="flex items-center justify-between gap-2 flex-wrap font-semibold text-slate-800 dark:text-slate-100">
                          <span className="inline-flex items-center gap-1">
                            {isSyncedFromIlias ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                <span>{t('calendar.info.synced_from_ilias')}</span>
                              </>
                            ) : (
                              <span>{t('calendar.status.not_checked')}</span>
                            )}
                          </span>
                          <span className="whitespace-nowrap text-[10px] font-medium text-slate-500 dark:text-slate-400">
                            {lastCheckedText}
                          </span>
                        </div>
                        {course.status_message && (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                            {course.status_message}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Custom Weekly Schedule Rules for this Course */}
                    {courseRules.length > 0 && (
                      <div className="pt-1.5 border-t border-slate-200/70 dark:border-slate-700/60 space-y-1.5">
                        {courseRules.map((rule) => (
                          <div
                            key={rule.id}
                            className="rounded-lg bg-white p-2 text-[11px] shadow-2xs dark:bg-slate-900 flex items-center justify-between gap-2"
                          >
                            <div className="min-w-0">
                              <div className="font-bold text-slate-800 dark:text-slate-200 truncate">
                                {rule.weekdays
                                  .map((wd) => t(WEEKDAY_SHORT_KEYS[wd]))
                                  .join(', ')}{' '}
                                • {rule.start_time}–{rule.end_time}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                                {rule.start_date} → {rule.end_date}
                                {rule.location ? ` • ${rule.location}` : ''}
                                {rule.exceptions.length > 0
                                  ? ` (${rule.exceptions.length} ${t('calendar.rule.exceptions_short')})`
                                  : ''}
                              </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => openRuleModal(course.course_ref_id, rule)}
                                title={t('calendar.rule.edit')}
                                aria-label={t('calendar.rule.edit')}
                                className="min-h-8 min-w-8 inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Edit3 className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDuplicateRule(rule.id)}
                                title={t('calendar.rule.duplicate')}
                                aria-label={t('calendar.rule.duplicate')}
                                className="min-h-8 min-w-8 inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteRule(rule.id)}
                                title={t('calendar.rule.delete')}
                                aria-label={t('calendar.rule.delete')}
                                className="min-h-8 min-w-8 inline-flex items-center justify-center rounded-md text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* MANUAL RECHECK MODAL (Specific courses checkbox list, Current Semester, or Everything) */}
      {isRecheckModalOpen && (
        <div
          className="app-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4 backdrop-blur-xs"
          onClick={() => setIsRecheckModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('calendar.recheck.modal_title')}
            style={{ colorScheme: 'light dark' }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900 space-y-5 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">
                {t('calendar.recheck.modal_title')}
              </h2>
              <button
                type="button"
                onClick={() => setIsRecheckModalOpen(false)}
                aria-label={t('Schliessen')}
                className="min-h-10 min-w-10 inline-flex items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {t('calendar.recheck.modal_desc')}
            </p>

            {/* Quick Recheck Buttons: Current Semester vs Everything */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={handleRecheckCurrentSemester}
                style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                className="min-h-11 rounded-xl px-3.5 py-2.5 text-xs font-bold text-white shadow-xs hover:opacity-90 transition flex items-center justify-center gap-2 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4 shrink-0" />
                <span>
                  {t('calendar.recheck.current_semester', { semester: currentSemesterId })}
                </span>
              </button>

              <button
                type="button"
                onClick={handleRecheckEverything}
                className="min-h-11 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-bold text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700 transition flex items-center justify-center gap-2 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4 shrink-0" />
                <span>{t('calendar.recheck.everything')}</span>
              </button>
            </div>

            {/* Specific Courses Checkbox List */}
            <div className="space-y-2.5 border-t border-slate-200 pt-4 dark:border-slate-800">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-slate-800 dark:text-slate-200">
                  {t('calendar.courses_panel.title')}
                </h3>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedRecheckIds(mergedCourses.map((c) => c.course_ref_id))
                    }
                    className="font-semibold text-[#0AACA5] hover:underline cursor-pointer"
                  >
                    {t('calendar.recheck.select_all')}
                  </button>
                  <span className="text-slate-300 dark:text-slate-600">•</span>
                  <button
                    type="button"
                    onClick={() => setSelectedRecheckIds([])}
                    className="font-semibold text-slate-500 hover:underline dark:text-slate-400 cursor-pointer"
                  >
                    {t('calendar.recheck.deselect_all')}
                  </button>
                </div>
              </div>

              <div className="max-h-60 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 dark:border-slate-800 dark:divide-slate-800/70">
                {mergedCourses.map((course) => {
                  const checked = selectedRecheckIds.includes(course.course_ref_id);
                  return (
                    <label
                      key={course.course_ref_id}
                      className="min-h-11 flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/60 cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const isChecked = e.target.checked;
                            setSelectedRecheckIds((prev) =>
                              isChecked
                                ? Array.from(new Set([...prev, course.course_ref_id]))
                                : prev.filter((id) => id !== course.course_ref_id)
                            );
                          }}
                          className="h-4 w-4 shrink-0 rounded accent-[#0AACA5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0AACA5]"
                        />
                        <span className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                          {course.course_title}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          {course.semester || t('my_courses.group')}
                        </span>
                        <span className="text-[10px] text-slate-400">
                          {course.last_imported_at
                            ? formatTimestampAge(course.last_imported_at, language)
                            : '—'}
                        </span>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsRecheckModalOpen(false)}
                  className="min-h-11 sm:min-h-9 rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  {t('Abbrechen')}
                </button>
                <button
                  type="button"
                  disabled={selectedRecheckIds.length === 0}
                  onClick={handleRecheckSelectedCourses}
                  style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                  className="min-h-11 sm:min-h-9 rounded-xl px-4 py-2 text-xs font-bold text-white shadow-xs hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                >
                  {t('calendar.recheck.selected', { count: selectedRecheckIds.length })}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SCHEDULE RULE EDITOR MODAL */}
      {isRuleModalOpen && (
        <div
          className="app-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4 backdrop-blur-xs"
          onClick={() => setIsRuleModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={
              editingRule ? t('calendar.rule.modal_edit_title') : t('calendar.rule.modal_add_title')
            }
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900 space-y-4 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">
                {editingRule
                  ? t('calendar.rule.modal_edit_title')
                  : t('calendar.rule.modal_add_title')}
              </h2>
              <button
                type="button"
                onClick={() => setIsRuleModalOpen(false)}
                aria-label={t('Schliessen')}
                className="min-h-10 min-w-10 inline-flex items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSaveRule} className="space-y-4">
              {/* Course Selection */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                  {t('calendar.rule.course_label')}
                </label>
                <select
                  value={ruleCourseId}
                  onChange={(e) => setRuleCourseId(e.target.value)}
                  className="min-h-12 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  {mergedCourses.map((c) => (
                    <option key={c.course_ref_id} value={c.course_ref_id}>
                      {c.course_title} {c.semester ? `(${c.semester})` : ''}
                    </option>
                  ))}
                </select>
              </div>

              {/* Weekdays Selection (supports multiple slots per week) */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                  {t('calendar.rule.weekdays_label')}
                </label>
                <div className="grid grid-cols-7 gap-1.5">
                  {WEEKDAY_SHORT_KEYS.map((key, wd) => {
                    const selected = ruleWeekdays.includes(wd);
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setRuleWeekdays((prev) =>
                            prev.includes(wd) ? prev.filter((d) => d !== wd) : [...prev, wd]
                          );
                        }}
                        className={`min-h-11 rounded-xl text-xs font-bold transition cursor-pointer ${
                          selected
                            ? 'bg-[#0AACA5] text-white shadow-xs'
                            : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {t(key)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Time Range + Quick Presets */}
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {t('calendar.rule.start_time')}
                    </label>
                    <input
                      type="time"
                      value={ruleStartTime}
                      onChange={(e) => setRuleStartTime(e.target.value)}
                      required
                      className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {t('calendar.rule.end_time')}
                    </label>
                    <input
                      type="time"
                      value={ruleEndTime}
                      onChange={(e) => setRuleEndTime(e.target.value)}
                      required
                      className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {TIME_SLOT_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setRuleStartTime(preset.start);
                        setRuleEndTime(preset.end);
                      }}
                      className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Date Range + Semester Half Presets (for mid-semester schedule changes) */}
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {t('calendar.rule.start_date')}
                    </label>
                    <input
                      type="date"
                      value={ruleStartDate}
                      onChange={(e) => setRuleStartDate(e.target.value)}
                      required
                      className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                      {t('calendar.rule.end_date')}
                    </label>
                    <input
                      type="date"
                      value={ruleEndDate}
                      onChange={(e) => setRuleEndDate(e.target.value)}
                      required
                      className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setRuleStartDate(semesterBounds.start);
                      setRuleEndDate(semesterBounds.end);
                    }}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
                  >
                    {t('calendar.period.full_semester')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRuleStartDate(semesterBounds.start);
                      setRuleEndDate(semesterBounds.midEnd);
                    }}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
                  >
                    {t('calendar.period.first_half')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRuleStartDate(semesterBounds.secondHalfStart);
                      setRuleEndDate(semesterBounds.end);
                    }}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 cursor-pointer"
                  >
                    {t('calendar.period.second_half')}
                  </button>
                </div>
              </div>

              {/* Optional Title & Location */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('calendar.rule.custom_title')}
                  </label>
                  <input
                    type="text"
                    value={ruleTitle}
                    onChange={(e) => setRuleTitle(e.target.value)}
                    placeholder={t('calendar.rule.custom_title_placeholder')}
                    className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                    {t('calendar.rule.location')}
                  </label>
                  <input
                    type="text"
                    value={ruleLocation}
                    onChange={(e) => setRuleLocation(e.target.value)}
                    placeholder={t('calendar.rule.location_placeholder')}
                    className="min-h-11 sm:min-h-10 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Exception / Cancelled Dates */}
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
                  {t('calendar.rule.exceptions_label')}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    value={newExceptionDate}
                    onChange={(e) => setNewExceptionDate(e.target.value)}
                    className="min-h-11 sm:min-h-9 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (newExceptionDate && !ruleExceptions.includes(newExceptionDate)) {
                        setRuleExceptions((prev) => [...prev, newExceptionDate].sort());
                        setNewExceptionDate('');
                      }
                    }}
                    className="min-h-11 sm:min-h-9 rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 cursor-pointer"
                  >
                    {t('calendar.rule.add_exception')}
                  </button>
                </div>
                {ruleExceptions.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {ruleExceptions.map((exDate) => (
                      <span
                        key={exDate}
                        className="inline-flex items-center gap-1 rounded-lg bg-rose-50 px-2 py-1 text-[11px] font-semibold text-rose-700 dark:bg-rose-950/50 dark:text-rose-300"
                      >
                        {exDate}
                        <button
                          type="button"
                          onClick={() =>
                            setRuleExceptions((prev) => prev.filter((d) => d !== exDate))
                          }
                          aria-label={t('Entfernen')}
                          className="inline-flex items-center justify-center min-h-11 min-w-11 sm:min-h-0 sm:min-w-0 p-2 sm:p-0.5 -m-2 sm:m-0 rounded-md hover:text-rose-900 cursor-pointer touch-manipulation"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsRuleModalOpen(false)}
                  className="min-h-11 sm:min-h-9 rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  {t('Abbrechen')}
                </button>
                <button
                  type="submit"
                  disabled={isSavingRule}
                  style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                  className="min-h-11 sm:min-h-9 rounded-xl px-5 py-2 text-xs font-bold text-white shadow-xs hover:opacity-90 transition cursor-pointer disabled:opacity-50"
                >
                  {isSavingRule ? t('Speichert...') : t('Speichern')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* EXPORT, SUBSCRIPTION & ICS IMPORT MODAL */}
      {isExportModalOpen && (
        <div
          className="app-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4 backdrop-blur-xs"
          onClick={() => setIsExportModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('calendar.export_modal.title')}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl max-h-[90dvh] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-2xl dark:border-slate-800 dark:bg-slate-900 space-y-5 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-extrabold text-slate-900 dark:text-slate-100">
                {t('calendar.export_modal.title')}
              </h2>
              <button
                type="button"
                onClick={() => setIsExportModalOpen(false)}
                aria-label={t('Schliessen')}
                className="min-h-11 min-w-11 inline-flex items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* 1. Private revocable subscription URL */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-[#0AACA5]" />
                  <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                    {t('calendar.export_modal.sub_title')}
                  </h3>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleRotateSubscription}
                    className="min-h-11 sm:min-h-8 rounded-lg bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 shadow-2xs hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-200 cursor-pointer flex items-center justify-center"
                  >
                    {activeSubscriptionUrl
                      ? t('calendar.export_modal.sub_rotate')
                      : t('calendar.export_modal.sub_generate')}
                  </button>
                  {activeSubscriptionUrl && (
                    <button
                      type="button"
                      onClick={handleRevokeSubscription}
                      className="min-h-11 sm:min-h-8 rounded-lg bg-rose-50 px-2.5 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-100 dark:bg-rose-950/50 dark:text-rose-300 cursor-pointer flex items-center justify-center"
                    >
                      {t('calendar.export_modal.sub_revoke')}
                    </button>
                  )}
                </div>
              </div>

              {activeSubscriptionUrl && (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={activeSubscriptionUrl}
                    className="min-h-10 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-mono text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(activeSubscriptionUrl);
                      setCopiedUrl(true);
                      setTimeout(() => setCopiedUrl(false), 2000);
                    }}
                    className="min-h-10 rounded-xl bg-[#0AACA5] px-3 py-1.5 text-xs font-bold text-white hover:opacity-90 cursor-pointer"
                  >
                    {copiedUrl ? t('Kopiert!') : t('Kopieren')}
                  </button>
                </div>
              )}
            </div>

            {/* 2. Download combined .ics file */}
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40 space-y-2.5">
              <div className="flex items-center gap-2">
                <Download className="h-4 w-4 text-[#0AACA5]" />
                <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  {t('calendar.export_modal.download_title')}
                </h3>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {t('calendar.export_modal.download_desc')}
              </p>
              <a
                href={api.getCalendarExportUrl('ALL')}
                download="betterilias-calendar.ics"
                style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                className="min-h-11 sm:min-h-9 inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-bold text-white shadow-xs hover:opacity-90 transition"
              >
                <Download className="h-4 w-4" />
                <span>{t('calendar.export_modal.download_button')}</span>
              </a>
            </div>

            {/* 3. Manual .ics File Import for a Course */}
            <form
              onSubmit={handleImportIcsFile}
              className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-800/40 space-y-3"
            >
              <div className="flex items-center gap-2">
                <Upload className="h-4 w-4 text-[#0AACA5]" />
                <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  {t('calendar.import_ics.title')}
                </h3>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {t('calendar.import_ics.desc')}
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <select
                  value={icsImportCourseId}
                  onChange={(e) => setIcsImportCourseId(e.target.value)}
                  aria-label={t('calendar.rule.course_label')}
                  className="min-h-10 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                >
                  {mergedCourses.map((c) => (
                    <option key={c.course_ref_id} value={c.course_ref_id}>
                      {c.course_title}
                    </option>
                  ))}
                </select>

                <label className="min-h-10 inline-flex items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 cursor-pointer">
                  <FileText className="h-3.5 w-3.5" />
                  <span>{t('calendar.import_ics.choose_file')}</span>
                  <input
                    type="file"
                    accept=".ics,text/calendar"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        const text = await file.text();
                        setIcsImportText(text);
                      }
                    }}
                  />
                </label>
              </div>

              {icsImportText && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold">
                    {t('calendar.import_ics.file_loaded', { length: icsImportText.length })}
                  </span>
                  <button
                    type="submit"
                    disabled={isImportingIcs}
                    style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                    className="min-h-9 rounded-xl px-4 py-1.5 text-xs font-bold text-white hover:opacity-90 cursor-pointer"
                  >
                    {isImportingIcs ? t('Importiert...') : t('calendar.import_ics.submit')}
                  </button>
                </div>
              )}
            </form>
          </div>
        </div>
      )}

      {/* EVENT DETAILS MODAL */}
      {selectedEvent && (
        <div
          className="app-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-4 backdrop-blur-xs"
          onClick={() => setSelectedEvent(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={selectedEvent.title}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-800 dark:bg-slate-900 space-y-4 animate-in fade-in zoom-in-95 duration-150"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <span
                  className="mt-1 h-3.5 w-3.5 rounded-full shrink-0"
                  style={{ backgroundColor: `var(--course-color-${selectedEvent.course_ref_id}, ${selectedEvent.color || '#0AACA5'})` }}
                />
                <div className="min-w-0">
                  <h3 className="text-base font-extrabold text-slate-900 dark:text-slate-100">
                    {selectedEvent.title}
                  </h3>
                  <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    {selectedEvent.course_title}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEvent(null)}
                aria-label={t('Schliessen')}
                className="min-h-9 min-w-9 inline-flex items-center justify-center rounded-xl text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-slate-400 shrink-0" />
                <span>
                  {selectedEvent.date_str} •{' '}
                  {selectedEvent.all_day
                    ? t('calendar.all_day')
                    : `${selectedEvent.start_time_str}–${selectedEvent.end_time_str}`}
                </span>
              </div>
              {selectedEvent.location && (
                <div className="flex items-center gap-2">
                  <MapPin className="h-4 w-4 text-slate-400 shrink-0" />
                  <span>{selectedEvent.location}</span>
                </div>
              )}
              {selectedEvent.description && (
                <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300 whitespace-pre-line">
                  {selectedEvent.description}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
              {selectedEvent.rule_id && (
                <button
                  type="button"
                  onClick={() => {
                    const rule = calendarData?.rules.find((r) => r.id === selectedEvent.rule_id);
                    setSelectedEvent(null);
                    if (rule) openRuleModal(rule.course_ref_id, rule);
                  }}
                  className="min-h-10 sm:min-h-9 inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  <Edit3 className="h-3.5 w-3.5" />
                  <span>{t('calendar.rule.edit')}</span>
                </button>
              )}
              {(selectedEvent.course_ref_id !== UNISPORT_CALENDAR_COURSE_ID || onOpenUnisport) && (
                <button
                  type="button"
                  onClick={() => {
                    const cid = selectedEvent.course_ref_id;
                    setSelectedEvent(null);
                    if (cid === UNISPORT_CALENDAR_COURSE_ID) {
                      onOpenUnisport?.();
                    } else {
                      onSelectCourse(cid);
                    }
                  }}
                  style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                  className="min-h-10 sm:min-h-9 inline-flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-bold text-white hover:opacity-90 cursor-pointer"
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  <span>
                    {selectedEvent.course_ref_id === UNISPORT_CALENDAR_COURSE_ID
                      ? t('unisport.title')
                      : t('calendar.open_course')}
                  </span>
                  <ExternalLink className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
