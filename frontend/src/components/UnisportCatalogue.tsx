import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowDownUp, CalendarDays, ChevronRight, Info, RefreshCw, Search } from 'lucide-react';
import { t, useLanguage } from '../lib/i18n';
import { API_BASE, sessionFetch } from '../lib/api';
import { unisportFetch } from '../lib/unisport';
import { CATALOGUE_TTL, OFFER_TTL, fresh, readPrivate, writePrivate } from '../lib/unisportCache';
import {
  applicationEnd, applicationStart, cardOfferType, cardOfferTypes, changeDay, hasActiveRegistration, instant, isWeeklyOffer, occurrenceKey, registrationState,
  sportCategories, sportCategory, sportClock, sportDay, sportDayLabel, unisportDate,
  type SportSelection, type SportView, type UnisportApplication, type UnisportCatalogue as Catalogue, type UnisportOffer,
} from '../lib/unisportOffers';
import { useUnisportPublic } from '../lib/useUnisportPublic';
import { useUnisportAutoSignIn } from '../lib/useUnisportAutoSignIn';
import { navigationGuard } from '../lib/navigationGuard';
import { Button, IconButton } from './ui/Button';
import { Badge } from './ui/Badge';
import { DialogShell } from './ui/DialogShell';
import { ErrorNotice } from './ErrorNotice';
import { UnisportInformation } from './UnisportInformation';
import { UnisportSchedule, SportSelect, sportControl } from './UnisportSchedule';
import { defaultExploreHours, exploreWeekdays, UnisportExploreTime } from './UnisportExploreTime';
import { UnisportPersonalTable } from './UnisportPersonalTable';
import { SyncRefreshControl } from './SyncRefreshControl';
import { OfficialSportLink, SportExploreLink, SportFavourite, SportSession, type SessionActions } from './UnisportSession';
import type { AutosignStatus } from './UnisportAutosignIn';

type AutosignRule = {
  id: string; offer_id: number; begin: string; mode: 'once' | 'series';
  opens_at: number | null; title: string; status: AutosignStatus; last_error: string;
};

type Saved = { id: number; title: string };
type Sport = { name: string; offers: UnisportOffer[] };
type Reminder = { id: number; title: string; opens: string };
type FavouriteSport = { name: string; offerIds: number[] };
type Preferences = { sports: FavouriteSport[]; offers: number[]; reminders: Reminder[]; autoSignIn: string[] };
const emptyPreferences: Preferences = { sports: [], offers: [], reminders: [], autoSignIn: [] };
const noOffers: UnisportOffer[] = [];
const explorePageSize = 24;
const ACTIVE_DAILY_POLL_MS = 120_000;
const ACTIVE_DAILY_MAX_AGE_SECONDS = 120;
const panel = 'min-w-0 space-y-2 rounded-xl border border-slate-200 p-3 dark:border-slate-700';
let preferencesRequestQueue: Promise<void> = Promise.resolve();

function queuePreferencesRequest<T>(request: () => Promise<T>): Promise<T> {
  const result = preferencesRequestQueue.then(request);
  preferencesRequestQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function preferencesFetch(method: 'GET' | 'PUT', body?: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(new DOMException('UniSport preferences request timed out', 'AbortError')), 5_000);
  try {
    return await sessionFetch(`${API_BASE}/user/unisport-preferences`, {
      method,
      ...(method === 'PUT' ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timeout);
  }
}

function normalizePreferences(value: Partial<Preferences> | null | undefined): Preferences {
  return {
    sports: Array.isArray(value?.sports) ? value.sports.filter(item => typeof item?.name === 'string' && Array.isArray(item.offerIds)) : [],
    offers: Array.isArray(value?.offers) ? value.offers.filter(id => Number.isInteger(id) && id > 0) : [],
    reminders: Array.isArray(value?.reminders) ? value.reminders.filter(item => Number.isInteger(item?.id) && typeof item?.title === 'string' && typeof item?.opens === 'string') : [],
    autoSignIn: Array.isArray(value?.autoSignIn) ? value.autoSignIn.filter(item => typeof item === 'string') : [],
  };
}

function readPreferences(key: string): Preferences {
  // The canonical key is the cross-browser source of truth. A scoped key is
  // retained only as a migration fallback for installations predating sync.
  for (const candidate of ['betterilias_unisport_preferences_sync', key]) {
    try {
      const data = JSON.parse(localStorage.getItem(candidate) || 'null');
      if (Array.isArray(data?.sports) && Array.isArray(data.offers) && Array.isArray(data.reminders)) {
        const parsed = normalizePreferences(data);
        if (candidate === 'betterilias_unisport_preferences_sync') return parsed;
        if (parsed.sports.length || parsed.offers.length || parsed.reminders.length || parsed.autoSignIn.length) {
          return parsed;
        }
      }
    } catch { /* Preferences can still be used in memory. */ }
  }
  return emptyPreferences;
}

function useSportPreferences(scope: string | null | undefined, affiliation: string | null) {
  const key = 'betterilias_unisport_preferences:' + JSON.stringify(scope && affiliation ? [scope, affiliation] : []);
  const [current, setCurrent] = useState(() => ({ key, data: readPreferences(key) }));
  const [error, setError] = useState(false);
  const [serverSynced, setServerSynced] = useState(false);
  const revision = useRef(0);
  const data = current.key === key ? current.data : readPreferences(key);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key === key) setCurrent({ key, data: readPreferences(key) });
    };
    setError(false);
    window.addEventListener('storage', changed);
    const startedAtRevision = revision.current;
    let cancelled = false;
    const loadFromServer = async (attempt = 0): Promise<{ preferences: Preferences; updatedAt: string | null } | null> => {
      try {
        return await queuePreferencesRequest(async () => {
          const response = await preferencesFetch('GET');
          if (!response.ok) {
            if ((response.status === 408 || response.status === 429 || response.status >= 500) && attempt < 3) {
              throw new Error('Temporary UniSport preference load failure');
            }
            if (response.status >= 500) setError(true);
            return null;
          }
          const stored = await response.json() as Partial<Preferences> & { updated_at?: string | null };
          if (!stored.updated_at) {
            const legacy = readPreferences(key);
            if (legacy.sports.length || legacy.offers.length || legacy.reminders.length || legacy.autoSignIn.length) {
              const migrated = await preferencesFetch('PUT', JSON.stringify(legacy));
              if (migrated.ok) return { preferences: legacy, updatedAt: new Date().toISOString() };
              if ((migrated.status === 408 || migrated.status === 429 || migrated.status >= 500) && attempt < 3) {
                throw new Error('Temporary UniSport preference migration failure');
              }
              if (migrated.status >= 500) setError(true);
              return { preferences: legacy, updatedAt: null };
            }
          }
          return { preferences: normalizePreferences(stored), updatedAt: stored.updated_at || null };
        });
      } catch {
        if (attempt < 3) {
          await new Promise(resolve => window.setTimeout(resolve, 500 * (2 ** attempt)));
          return loadFromServer(attempt + 1);
        }
        setError(true);
        return null;
      }
    };
    void loadFromServer().then(remote => {
      if (!remote || cancelled || revision.current !== startedAtRevision) return;
      const serialized = JSON.stringify(remote.preferences);
      try {
        localStorage.setItem(key, serialized);
        localStorage.setItem('betterilias_unisport_preferences_sync', serialized);
      } catch { /* Keep the server response in memory if local storage is unavailable. */ }
      setCurrent({ key, data: remote.preferences });
      setServerSynced(Boolean(remote.updatedAt));
      setError(false);
    }).catch(() => { /* Local preferences remain available when the server is offline. */ });
    return () => {
      cancelled = true;
      window.removeEventListener('storage', changed);
    };
  }, [key]);

  function update(change: (preferences: Preferences) => Preferences) {
    const next = change(data);
    revision.current += 1;
    setCurrent({ key, data: next });
    try {
      const serialized = JSON.stringify(next);
      localStorage.setItem(key, serialized);
      localStorage.setItem('betterilias_unisport_preferences_sync', serialized);
      setError(false);
    } catch { setError(true); }
    const payload = JSON.stringify(next);
    const updateRevision = revision.current;
    setServerSynced(false);
    const save = async (attempt = 0): Promise<void> => {
      try {
        const response = await queuePreferencesRequest(() => preferencesFetch('PUT', payload));
        if (response.ok) {
          if (revision.current === updateRevision) { setServerSynced(true); setError(false); }
          return;
        }
        if ((response.status === 408 || response.status === 429 || response.status >= 500) && attempt < 3) {
          if (revision.current !== updateRevision) return;
          await new Promise(resolve => window.setTimeout(resolve, 500 * (2 ** attempt)));
          return save(attempt + 1);
        }
        if (revision.current === updateRevision) {
          setServerSynced(false);
          setError(response.status !== 401 && response.status !== 409);
        }
      } catch {
        if (attempt < 3) {
          if (revision.current !== updateRevision) return;
          await new Promise(resolve => window.setTimeout(resolve, 500 * (2 ** attempt)));
          return save(attempt + 1);
        }
        if (revision.current === updateRevision) {
          setServerSynced(false);
          setError(true);
        }
      }
    };
    void save();
  }
  return { data, update, error, serverSynced };
}

function toggle<T>(values: T[], value: T) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}

function autoSignInPreference(offer: UnisportOffer, data: Preferences) {
  const once = occurrenceKey(offer.id, offer.begin);
  const series = String(offer.id);
  const weekly = isWeeklyOffer(offer) && data.offers.includes(offer.id);
  return { once, series, weekly, active: data.autoSignIn.includes(once) || data.autoSignIn.includes(series) };
}

function saveAutoSignIn(offer: UnisportOffer, data: Preferences, active: boolean) {
  const { once, series, weekly } = autoSignInPreference(offer, data);
  const keys = data.autoSignIn.filter(key => key !== once && key !== series);
  return active ? [...keys, weekly ? series : once] : keys;
}

function indexExploreOffers(offers: UnisportOffer[], language: string) {
  const normalize = (text: string) => text.toLocaleLowerCase(language).trim();
  const namedDays = exploreWeekdays.map(day => [
    normalize(t(`calendar.weekday.${day}`)).replace(/\.$/, ''), normalize(t(`calendar.weekday_full.${day}`)),
  ]);
  return offers.map(offer => {
    const start = instant(offer.begin);
    const time = sportClock(start) || offer.schedule_time?.trim();
    const clock = time?.match(/^(\d{1,2}):(\d{2})\b/);
    const dayName = normalize(offer.schedule_day ?? '').replace(/\.$/, '');
    return {
      offer,
      sport: offer.sport || offer.title,
      search: normalize([offer.sport, offer.title, offer.level, offer.location].join(' ')),
      day: Number.isFinite(start) ? (new Date(sportDay(start)).getUTCDay() + 6) % 7
        : namedDays.findIndex(names => names.includes(dayName)),
      minute: clock ? Number(clock[1]) * 60 + Number(clock[2]) : null,
    };
  });
}

function snapshotLabel(snapshot: { fetched_at: number; stale?: boolean }, language: string, ttl: number) {
  return t(fresh(snapshot, ttl) ? 'unisport.cached_at' : 'unisport.stale_at', {
    time: unisportDate(new Date(snapshot.fetched_at * 1000).toISOString(), language),
  });
}

function OpeningCountdown({ opens }: { opens: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((opens - now) / 1000));
  return <Badge tone="warning"><span role="timer">{t('unisport.opens_countdown', {
    time: Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'),
  })}</span></Badge>;
}

function OfferDetail({ offer, credential, actions, onSport, onClose, logged, catalogueFetchedAt }: {
  offer: UnisportOffer; credential: string; actions: (offer: UnisportOffer) => SessionActions;
  onSport: (sport: string) => void; onClose?: () => void; logged?: boolean; catalogueFetchedAt?: number;
}) {
  const language = useLanguage();
  const [subDialogOpen, setSubDialogOpen] = useState(false);
  const hadSubDialog = useRef(false);
  const handleSubDialogOpenChange = (open: boolean) => {
    if (open) {
      hadSubDialog.current = true;
      setSubDialogOpen(true);
    } else if (hadSubDialog.current) {
      hadSubDialog.current = false;
      setSubDialogOpen(false);
      onClose?.();
    }
  };
  const detail = useUnisportPublic<{ offer: UnisportOffer }>('offers/' + offer.id, credential, OFFER_TTL, data => data.offer?.id === offer.id);
  const fetched = detail.data?.offer;
  // The provider may advance to a new week while an earlier occurrence is
  // selected. Keep the occurrence and its booking actions tied to the card.
  const start = instant(offer.begin);
  const base = fetched && (!Number.isFinite(start) || instant(fetched.begin) === start) ? fetched : offer;
  const displayed = fetched && catalogueFetchedAt && detail.data && catalogueFetchedAt > detail.data.fetched_at
    ? { ...base, free_places: offer.free_places, registration_state: offer.registration_state, cancelled: offer.cancelled }
    : base;
  const information = fetched ?? offer;
  const sport = displayed.sport || offer.sport;
  const sportLink = t('unisport.about_sport');
  const meta = <div className="relative mt-1 flex min-w-0 items-center gap-1 text-sm">
    {sport && <SportExploreLink sport={sport} onNavigate={() => onSport(sport)}
      className="flex min-h-11 min-w-0 items-center rounded font-semibold text-teal-800 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-teal-300" />}
    {information.sport_url && <span className="group">
      <a href={information.sport_url} target="_blank" rel="noopener noreferrer" aria-label={sportLink}
        className="grid size-11 place-items-center rounded-lg text-teal-800 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-teal-300 dark:hover:bg-slate-800">
        <Info size={17} aria-hidden="true" />
      </a>
      <span aria-hidden="true" className="pointer-events-none absolute left-0 top-full z-20 hidden w-max max-w-44 rounded bg-slate-800 px-2 py-1 text-center text-xs text-white group-hover:block group-focus-within:block">
        {sportLink}
      </span>
    </span>}
  </div>;
  const sections = [
    ...(displayed.outage ? [{ title: t('unisport.state_cancelled'), content: displayed.outage, format: displayed.outage_format, notice: true }] : []),
    ...(information.important ? [{ title: t('unisport.offer_important'), content: information.important, format: information.important_format, notice: true }] : []),
    ...(information.special ? [{ title: t('unisport.offer_special'), content: information.special, format: information.special_format, notice: false }] : []),
    ...(information.infos ?? []).map(info => ({ ...info, notice: false })),
  ];
  const body = <div className="space-y-4">
    {detail.loading && <p role="status" className="text-sm">{t('unisport.loading_offer')}</p>}
    {detail.error && <ErrorNotice message={logged && !fetched ? t('unisport.logged_offer_fallback') : detail.error} connectionInline onRetry={detail.refresh} />}
    <SportSession offer={displayed} actions={{ ...actions(displayed), onDialogOpenChange: onClose ? handleSubDialogOpenChange : undefined }} details>
      {sections.filter(info => info.content.trim()).map((info, index) => <section key={index}
        className={info.notice ? 'rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/35' : undefined}>
        <h3 className="font-semibold [overflow-wrap:anywhere]">{info.title || t('unisport.more_information')}</h3>
        <UnisportInformation content={info.content} format={info.format} />
      </section>)}
    </SportSession>
    {(displayed.url || detail.data) && <footer className="mt-0! -mb-2 flex flex-wrap items-center justify-between gap-x-3">
      {displayed.url && <OfficialSportLink url={displayed.url} />}
      {detail.data && <p className="text-xs text-slate-500 dark:text-slate-400">{snapshotLabel(detail.data, language, OFFER_TTL)}</p>}
    </footer>}
  </div>;
  return onClose
    ? <DialogShell open={!subDialogOpen} title={offer.title} headerMeta={meta} dismissOnBackdrop onRequestClose={onClose}>{body}</DialogShell>
    : <section className={panel}><h3 className="break-words font-bold">{offer.title}</h3>{meta}{body}</section>;
}

export function UnisportCatalogue({ credential, scope, affiliation, onOffersLoaded, view = 'explore', onNavigate,
  applications, registrations, onBookingClosed, focused, onSelectSport }: {
  credential: string; scope?: string | null; affiliation: string | null;
  onOffersLoaded?: (offers: UnisportOffer[]) => void; view?: SportView; onNavigate?: (view: SportView) => void;
  applications?: UnisportApplication[] | null;
  registrations?: (onOpen: (offer: UnisportOffer, logged?: boolean) => void) => React.ReactNode;
  onBookingClosed?: () => void;
  focused?: SportSelection; onSelectSport?: (selection?: SportSelection) => void;
}) {
  const language = useLanguage();
  const id = useId();
  const account = { credential, scope, affiliation };
  const catalogue = useUnisportPublic<Catalogue>('catalogue', credential, CATALOGUE_TTL, data => Array.isArray(data.items) && Array.isArray(data.sports));
  const [dailySpaces, setDailySpaces] = useState<Record<number, { fetched_at: number; free_places: string; registration_state?: UnisportOffer['registration_state']; cancelled: boolean }>>({});
  const offers = useMemo(() => {
    const base = catalogue.data?.items ?? noOffers;
    const baseFetched = catalogue.data?.fetched_at ?? 0;
    return base.map(item => {
      const patch = dailySpaces[item.id];
      return patch && patch.fetched_at >= baseFetched
        ? { ...item, free_places: patch.free_places, registration_state: patch.registration_state, cancelled: patch.cancelled }
        : item;
    });
  }, [catalogue.data?.items, catalogue.data?.fetched_at, dailySpaces]);
  const { data: preferences, update, error: preferencesError, serverSynced: preferencesSynced } = useSportPreferences(scope, affiliation);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [offerType, setOfferType] = useState('');
  const [openRegistration, setOpenRegistration] = useState(false);
  const [noRegistration, setNoRegistration] = useState(false);
  const [reverse, setReverse] = useState(false);
  const [days, setDays] = useState<number[]>([]);
  const [hours, setHours] = useState(defaultExploreHours);
  const [openingDate, setOpeningDate] = useState('');
  const [openingsFavouritesOnly, setOpeningsFavouritesOnly] = useState(false);
  const [openingsListMode, setOpeningsListMode] = useState(false);
  const openingsScroll = useRef<HTMLDivElement>(null);
  const openingDays = useRef<HTMLDivElement>(null);
  const openingSlide = useRef<Animation | null>(null);
  const [offerLimit, setOfferLimit] = useState(explorePageSize);
  const [localSelection, setLocalSelection] = useState<SportSelection>();
  const [detailOffer, setDetailOffer] = useState<{ offer: UnisportOffer; logged: boolean } | null>(null);
  const selectionState = onSelectSport ? focused : localSelection;
  const selectedOffer = selectionState?.offerId;
  const selectedFromOffer = offers.find(offer => offer.id === selectedOffer);
  const selected = selectedFromOffer ? selectedFromOffer.sport || selectedFromOffer.title : selectionState?.sport;
  const setSelection = onSelectSport ?? setLocalSelection;
  const [now, setNow] = useState(Date.now);
  const activeReminders = preferences.reminders.filter(reminder => instant(reminder.opens) > now);
  useEffect(() => {
    if (activeReminders.length !== preferences.reminders.length) {
      update(data => ({ ...data, reminders: data.reminders.filter(reminder => instant(reminder.opens) > now) }));
    }
  }, [now, preferences.reminders]);
  const [scheduleVisited, setScheduleVisited] = useState(view === 'schedule');
  const previousFocus = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const bookmarksKey = JSON.stringify([scope, affiliation, language]);
  const [bookmarks, setBookmarks] = useState<{ key: string; items: Saved[] }>();
  const [bookmarksError, setBookmarksError] = useState('');
  const [bookmarksLoading, setBookmarksLoading] = useState(false);
  const [bookmarksRefresh, setBookmarksRefresh] = useState(0);
  const currentBookmarks = bookmarks?.key === bookmarksKey ? bookmarks.items : null;

  useEffect(() => onOffersLoaded?.(offers), [offers, onOffersLoaded]);
  const activeDailyKey = useMemo(
    () => [...new Set(
      (catalogue.data?.items ?? noOffers)
        .filter(item => {
          if (cardOfferType(item) !== 'daily') return false;
          const state = registrationState(item, now);
          return state === 'available' || state === 'full';
        })
        .map(item => item.id),
    )].join(','),
    [catalogue.data?.items, now],
  );
  const lastDailyCheck = useRef(0);
  useEffect(() => {
    if (!catalogue.data || catalogue.loading || !activeDailyKey) return;
    let disposed = false;
    let controller: AbortController | null = null;
    let timer: number | undefined;
    const schedule = (delayMs: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!disposed && document.visibilityState !== 'hidden') void check();
      }, delayMs);
    };
    const check = async () => {
      lastDailyCheck.current = Date.now();
      controller?.abort();
      const active = new AbortController();
      controller = active;
      const queue = activeDailyKey.split(',').map(Number);
      const worker = async () => {
        while (queue.length && !active.signal.aborted && !disposed) {
          const offerId = queue.shift();
          if (offerId === undefined) return;
          try {
            const result = await unisportFetch<{ offer: UnisportOffer; fetched_at: number }>(
              `/offers/${offerId}?max_age=${ACTIVE_DAILY_MAX_AGE_SECONDS}`, credential, 'GET', undefined, active.signal,
            );
            if (active.signal.aborted || disposed || !result?.offer) continue;
            setDailySpaces(prev => ({
              ...prev,
              [offerId]: {
                fetched_at: result.fetched_at,
                free_places: result.offer.free_places,
                registration_state: result.offer.registration_state,
                cancelled: result.offer.cancelled,
              },
            }));
          } catch {
            // Keep existing offer availability when an individual refresh fails.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
      if (!disposed && !active.signal.aborted) schedule(ACTIVE_DAILY_POLL_MS);
    };
    const lastChecked = Math.max(catalogue.data.fetched_at * 1000, lastDailyCheck.current);
    const age = Date.now() - lastChecked;
    if (age >= ACTIVE_DAILY_POLL_MS && document.visibilityState !== 'hidden') {
      void check();
    } else {
      schedule(Math.max(5_000, ACTIVE_DAILY_POLL_MS - Math.max(0, age)));
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - Math.max(catalogue.data?.fetched_at ? catalogue.data.fetched_at * 1000 : 0, lastDailyCheck.current) >= ACTIVE_DAILY_POLL_MS) {
        void check();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [activeDailyKey, catalogue.data, catalogue.loading, credential, language]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let nextWake = Infinity;
    for (const offer of offers) {
      const opens = instant(offer.opens);
      if (Number.isFinite(opens) && opens - 500 > now && opens - 500 < nextWake) {
        nextWake = opens - 500;
      }
    }
    const delay = nextWake - now;
    if (!Number.isFinite(delay) || delay <= 0 || delay > 86_400_000) return;
    const timer = window.setTimeout(() => setNow(Date.now()), delay + 10);
    return () => window.clearTimeout(timer);
  }, [offers, now]);
  useEffect(() => {
    if (view === 'explore' && selected) heading.current?.focus();
    if (view === 'schedule') setScheduleVisited(true);
  }, [view, selected, selectedOffer, catalogue.data !== null]);

  useEffect(() => {
    if (!scope || !affiliation || view !== 'my_sport') return;
    const controller = new AbortController();
    setBookmarksError('');
    const cached = bookmarksRefresh === 0 ? readPrivate<Saved[]>(scope, affiliation, 'bookmarks', language) : null;
    if (cached && Array.isArray(cached.data)) {
      setBookmarks({ key: bookmarksKey, items: cached.data });
      setBookmarksLoading(false);
      return;
    }
    setBookmarksLoading(true);
    void unisportFetch<{ items: Saved[] }>('/bookmarks', credential, 'GET', undefined, controller.signal, scope, affiliation)
      .then(result => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.items)) throw new Error(t('unisport.read_failed'));
        setBookmarks({ key: bookmarksKey, items: result.items });
        writePrivate(scope, affiliation, 'bookmarks', language, result.items);
      }).catch(failure => {
        if (!controller.signal.aborted) setBookmarksError(failure instanceof Error ? failure.message : t('unisport.read_failed'));
      }).finally(() => { if (!controller.signal.aborted) setBookmarksLoading(false); });
    return () => controller.abort();
  }, [bookmarksKey, view, credential, bookmarksRefresh]);

  const sports = useMemo(() => {
    const grouped = new Map<string, Sport>();
    for (const offer of offers) {
      const sport = offer.sport || offer.title;
      const entry = grouped.get(sport);
      if (entry) entry.offers.push(offer);
      else grouped.set(sport, { name: sport, offers: [offer] });
    }
    return grouped;
  }, [offers]);
  const autoSignInEnabled = useUnisportAutoSignIn();
  const [autosignRules, setAutosignRules] = useState<AutosignRule[] | null>(null);
  const autosignGen = useRef(0);
  useEffect(() => {
    if (!autoSignInEnabled || !credential || !scope || !affiliation) {
      setAutosignRules(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      const gen = autosignGen.current;
      void unisportFetch<{ items: AutosignRule[] }>('/autosign', credential, 'GET', undefined, undefined, scope, affiliation)
        .then(result => {
          if (!cancelled && gen === autosignGen.current && Array.isArray(result.items)) {
            setAutosignRules(result.items);
          }
        })
        .catch(() => { /* Keep local state if offline or temporarily unavailable. */ });
    };
    load();
    window.addEventListener('unisport-booking-changed', load);
    return () => { cancelled = true; window.removeEventListener('unisport-booking-changed', load); };
  }, [autoSignInEnabled, credential, scope, affiliation]);
  const byId = useMemo(() => new Map(offers.map(offer => [offer.id, offer])), [offers]);
  const resolvedFavourites = preferences.sports.map(saved => ({
    saved,
    name: saved.offerIds.map(id => byId.get(id)).find(offer => offer)?.sport || saved.name,
  }));
  const favouriteNames = new Set(resolvedFavourites.map(item => item.name));
  const registered = useMemo(() => new Map((applications ?? []).flatMap(item => {
    const begin = applicationStart(item);
    return item.id && item.status !== 4 && Number.isFinite(instant(begin))
      ? [[occurrenceKey(item.id, begin), item] as const] : [];
  })), [applications]);
  const personal = (offer: UnisportOffer) => registered.get(occurrenceKey(offer.id, offer.begin));
  const isFavourite = (offer: UnisportOffer) =>
    preferences.offers.includes(offer.id) || favouriteNames.has(offer.sport || offer.title);
  const toggleSport = (name: string) => update(data => {
    const existing = resolvedFavourites.filter(item => item.name === name);
    return {
      ...data,
      sports: existing.length
        ? data.sports.filter(saved => !existing.some(item => item.saved === saved))
        : [...data.sports, { name, offerIds: sports.get(name)?.offers.map(offer => offer.id) ?? [] }],
    };
  });
  // Older previews saved training preferences by offer ID even when the offer
  // was not a favourite. Move those to the first known occurrence.
  useEffect(() => {
    const legacy = offers.filter(offer => !preferences.offers.includes(offer.id) &&
      preferences.autoSignIn.includes(String(offer.id)) && Number.isFinite(instant(offer.begin)));
    if (legacy.length) update(data => legacy.reduce((current, offer) => ({
      ...current, autoSignIn: saveAutoSignIn(offer, current, true),
    }), data));
  }, [offers, preferences]);
  const toggleOffer = (offer: UnisportOffer) => update(data => {
    const next = { ...data, offers: toggle(data.offers, offer.id) };
    if (autoSignInPreference(offer, data).active) next.autoSignIn = saveAutoSignIn(offer, next, true);
    return next;
  });
  const reminderMatches = (reminder: Reminder, offer: UnisportOffer) => reminder.id === offer.id && reminder.opens === offer.opens;
  const toggleReminder = (offer: UnisportOffer) => update(data => ({
    ...data, reminders: data.reminders.some(reminder => reminderMatches(reminder, offer))
      ? data.reminders.filter(reminder => !reminderMatches(reminder, offer))
      : [...data.reminders, { id: offer.id, title: offer.title, opens: offer.opens }],
  }));
  const actions = (offer: UnisportOffer): SessionActions => {
    const application = personal(offer);
    const preview = autoSignInPreference(offer, preferences);
    const matchedRule = autosignRules?.find(item =>
      item.offer_id === offer.id && (item.mode === 'series' || instant(item.begin) === instant(offer.begin)));
    const activeAuto = matchedRule ? true : autosignRules === null ? preview.active : false;
    const hasRegistration = application || Number.isFinite(instant(offer.opens)) ||
      [1, 2, 3, 6].includes(offer.registration_state ?? 0);
    return {
      now, account, favourite: preferences.offers.includes(offer.id), registered: Boolean(application),
      canCancel: application?.status === 8 && !application.archived && instant(applicationEnd(application)) > now,
      personalStatus: application?.registration || (application?.archived ? t('unisport.on_registration_list') : undefined),
      applicationPlaces: application?.freePlaces,
      reminded: preferences.reminders.some(reminder => reminderMatches(reminder, offer)),
      toggleFavourite: () => toggleOffer(offer), toggleReminder: () => toggleReminder(offer), onBookingClosed,
      autoSignIn: autoSignInEnabled && scope && affiliation && hasRegistration && Number.isFinite(instant(offer.begin)) ? {
        active: activeAuto, weekly: preview.weekly,
        status: matchedRule?.status,
        toggle: () => {
          autosignGen.current += 1;
          const nextActive = !activeAuto;
          const mode: 'once' | 'series' = preview.weekly ? 'series' : 'once';
          update(data => ({ ...data, autoSignIn: saveAutoSignIn(offer, data, nextActive) }));
          if (nextActive) {
            setAutosignRules(prev => {
              const rest = (prev ?? []).filter(item =>
                !(item.offer_id === offer.id && (item.mode === 'series' || instant(item.begin) === instant(offer.begin))));
              return [{
                id: 'pending', offer_id: offer.id, begin: mode === 'once' ? offer.begin : '',
                mode, opens_at: null, title: offer.title, status: 'scheduled', last_error: '',
              }, ...rest];
            });
            void unisportFetch<{ rule: AutosignRule }>('/autosign', credential, 'POST', {
              offer_id: offer.id, begin: mode === 'once' ? offer.begin : '', mode,
              opens: offer.opens || null, title: offer.title,
            }, undefined, scope, affiliation).then(result => {
              if (!result?.rule) return;
              setAutosignRules(prev => {
                const rest = (prev ?? []).filter(item => item.id !== result.rule.id &&
                  !(item.offer_id === offer.id && (item.mode === 'series' || instant(item.begin) === instant(offer.begin))));
                return [result.rule, ...rest];
              });
            }).catch(() => { /* Keep optimistic local preference on transient error. */ });
          } else {
            setAutosignRules(prev => (prev ?? []).filter(item =>
              !(item.offer_id === offer.id && (item.mode === 'series' || instant(item.begin) === instant(offer.begin)))));
            const params = new URLSearchParams({
              offer_id: String(offer.id),
              begin: matchedRule?.mode === 'once' ? matchedRule.begin : offer.begin,
              mode: matchedRule?.mode ?? mode,
            });
            void unisportFetch<{ deleted: number }>(`/autosign?${params}`, credential, 'DELETE', undefined, undefined, scope, affiliation)
              .then(() => {
                setAutosignRules(prev => (prev ?? []).filter(item =>
                  !(item.offer_id === offer.id && (item.mode === 'series' || instant(item.begin) === instant(offer.begin)))));
              }).catch(() => { /* Keep optimistic local preference on transient error. */ });
          }
        },
      } : undefined,
    };
  };
  const exploreIndex = useMemo(() => indexExploreOffers(offers, language), [offers, language]);
  const matchingExploreOffers = useMemo(() => {
    const words = query.trim().toLocaleLowerCase(language).split(/\s+/).filter(Boolean);
    const [start, end] = hours;
    const defaultHours = start === defaultExploreHours[0] && end === defaultExploreHours[1];
    return exploreIndex.filter(item => words.every(word => item.search.includes(word)) &&
      (!openRegistration && !noRegistration ||
        (openRegistration && registrationState(item.offer, now) === 'available') ||
        (noRegistration && registrationState(item.offer, now) === 'drop_in')) &&
      (!category || sportCategory(item.sport) === category) &&
      (!offerType || cardOfferType(item.offer) === offerType) &&
      (!days.length || days.includes(item.day)) &&
      (item.minute === null ? defaultHours : item.minute >= start * 60 && item.minute <= end * 60));
  }, [exploreIndex, query, language, category, offerType, days, hours, openRegistration, noRegistration, now]);
  const matchingSports = [...matchingExploreOffers.reduce((counts, item) =>
    counts.set(item.sport, (counts.get(item.sport) ?? 0) + 1), new Map<string, number>())]
    .sort(([a], [b]) => Number(favouriteNames.has(b)) - Number(favouriteNames.has(a))
      || a.localeCompare(b, language) * (reverse ? -1 : 1));
  const selection = selected ? sports.get(selected) : undefined;
  const exploreResults = matchingExploreOffers.filter(item => !selection || item.sport === selection.name);
  const visibleExploreOffers = exploreResults.filter(item => item.offer.id !== selectedOffer).slice(0, offerLimit);
  const canShowMore = exploreResults.length > visibleExploreOffers.length +
    Number(exploreResults.some(item => item.offer.id === selectedOffer));
  function changeExploreFilter<T>(setFilter: (value: T) => void, value: T) {
    setFilter(value);
    setOfferLimit(explorePageSize);
  }
  const openSport = (name: string, offerId?: number) => {
    const opener = document.activeElement;
    void navigationGuard.confirmNavigation().then(allowed => {
      if (!allowed) return;
      if (!selected || selected !== name || view !== 'explore') {
        previousFocus.current = opener instanceof HTMLElement ? opener : null;
      }
      if (!onSelectSport && view !== 'explore') onNavigate?.('explore');
      setDetailOffer(null);
      setOfferLimit(explorePageSize);
      setSelection({ sport: name, offerId });
    });
  };
  const openOffer = (offer: UnisportOffer, logged = false) => setDetailOffer({ offer, logged });
  const leaveSport = () => void navigationGuard.confirmNavigation().then(allowed => {
    if (!allowed) return;
    setOfferLimit(explorePageSize);
    setSelection(undefined);
    requestAnimationFrame(() => previousFocus.current?.focus());
  });
  const renderSession = (offer: UnisportOffer) => <SportSession key={occurrenceKey(offer.id, offer.begin)}
    offer={offer} actions={actions(offer)} onDetails={() => openOffer(offer)} onSport={() => openSport(offer.sport)} />;

  const scheduled = [...byId.values()];
  for (const item of registered.values()) {
    if (item.archived) continue;
    const begin = applicationStart(item);
    const source = item.id ? byId.get(item.id) : undefined;
    if (source && instant(source.begin) === instant(begin)) continue;
    scheduled.push({
      id: item.id!, title: item.title || source?.title || t('unisport.offer'), sport: source?.sport || '',
      begin, end: item.end || item.offerNextDate?.end || '', opens: '', closes: '', level: source?.level || '',
      location: source?.location || '', address: source?.address || '',
      offer_type: source?.offer_type, schedule_day: source?.schedule_day,
      status: '', free_places: '', cancelled: false, url: source?.url ?? null,
    });
  }
  const upcoming = scheduled.filter(offer => personal(offer) && instant(offer.begin) >= now)
    .sort((a, b) => instant(a.begin) - instant(b.begin));
  const available = offers.filter(offer => !personal(offer) && instant(offer.begin) > now
    && ['available', 'drop_in'].includes(registrationState(offer, now)))
    .sort((a, b) => Number(isFavourite(b)) - Number(isFavourite(a)) || instant(a.begin) - instant(b.begin));
  const openingOffers = offers
    .filter(offer => !personal(offer) && registrationState(offer, now) === 'opening' && (!openingsFavouritesOnly || isFavourite(offer)))
    .sort((a, b) => instant(a.opens) - instant(b.opens) || Number(isFavourite(b)) - Number(isFavourite(a)));
  const openings = new Map<string, Map<number, UnisportOffer[]>>();
  for (const offer of openingOffers) {
    const time = instant(offer.opens);
    const date = sportDay(time);
    const times = openings.get(date) ?? new Map<number, UnisportOffer[]>();
    const group = times.get(time) ?? [];
    group.push(offer);
    times.set(time, group);
    openings.set(date, times);
  }

  function favouriteSports() {
    return favouriteNames.size ? <ul className="flex flex-wrap gap-2">
      {[...favouriteNames].map(name => <li key={name} className="flex max-w-full items-center rounded-xl border border-slate-200 dark:border-slate-700">
        <Button variant="ghost" className="min-w-0 !shrink break-words" disabled={!sports.has(name)} onClick={() => openSport(name)}>
          <span className="min-w-0">{name}</span>
        </Button>
        <SportFavourite label={name} active toggle={() => toggleSport(name)} />
      </li>)}
    </ul> : <p className="text-sm text-slate-600 dark:text-slate-300">{t('unisport.no_favourites')}</p>;
  }

  function registrationOpenings() {
    const today = sportDay(now);
    const selectedDate = openingDate || today;
    const days = Array.from({ length: 5 }, (_, index) => changeDay(selectedDate, index - 2));
    const times = [...(openings.get(selectedDate) ?? [])];
    const weekday = new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', { weekday: 'short', timeZone: 'UTC' });
    const month = new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', { month: 'short', timeZone: 'UTC' });
    const selectDate = (date: string, dayOffset = 0) => {
      if (date === selectedDate) return;
      setOpeningDate(date);
      openingsScroll.current?.scrollTo(0, 0);
      const track = openingDays.current;
      if (track && dayOffset && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
        openingSlide.current?.cancel();
        openingSlide.current = track.animate([
          { transform: `translateX(${dayOffset * 20}%)` },
          { transform: 'translateX(0)' },
        ], { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      }
    };
    const listDays = new Map<string, Map<number, UnisportOffer[]>>();
    if (openingsListMode) {
      for (const offer of openingOffers.slice(0, 20)) {
        const time = instant(offer.opens);
        const date = sportDay(time);
        const dayTimes = listDays.get(date) ?? new Map<number, UnisportOffer[]>();
        const group = dayTimes.get(time) ?? [];
        group.push(offer);
        dayTimes.set(time, group);
        listDays.set(date, dayTimes);
      }
    }
    const listEntries = [...listDays.entries()];
    return <section className={panel} aria-labelledby={id + '-openings'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id + '-openings'} className="font-bold">{t('unisport.openings')}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant={openingsFavouritesOnly ? 'primary' : 'outline'} aria-pressed={openingsFavouritesOnly}
            onClick={() => setOpeningsFavouritesOnly(v => !v)} className="!min-h-9 !px-2.5 !text-xs">
            {t('unisport.openings_favourites_only')}
          </Button>
          <Button variant={openingsListMode ? 'primary' : 'outline'} aria-pressed={openingsListMode}
            onClick={() => { setOpeningsListMode(v => !v); openingsScroll.current?.scrollTo(0, 0); }} className="!min-h-9 !px-2.5 !text-xs">
            {t('unisport.openings_list_mode')}
          </Button>
        </div>
      </div>
      <div className="mx-auto w-full max-w-[31.25rem] space-y-2">
        {!openingsListMode && <div className="rounded-xl bg-slate-50 p-1 dark:bg-slate-900">
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1 overflow-hidden p-0.5">
              <div ref={openingDays} className="grid grid-cols-5 gap-0.5">
            {days.map((date, index) => {
              const calendarDay = new Date(date + 'T12:00:00Z');
              const count = [...(openings.get(date)?.values() ?? [])].reduce((total, items) => total + items.length, 0);
              return <button type="button" key={index} aria-pressed={date === selectedDate}
                aria-label={sportDayLabel(date, language) + ' · ' + t(date < today
                  ? 'unisport.openings_past_day' : count === 1 ? 'unisport.one_offer' : 'unisport.result_count', { count })}
                onClick={() => selectDate(date, index - 2)}
                className="min-h-12 min-w-0 cursor-pointer rounded-lg py-1 text-center text-[11px] leading-tight hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-500 aria-pressed:bg-teal-100 aria-pressed:font-bold dark:hover:bg-slate-800 dark:aria-pressed:bg-teal-950">
                <time dateTime={date}>{weekday.format(calendarDay)}, <wbr />{calendarDay.getUTCDate()}. {month.format(calendarDay)}</time>
                <span className="mt-0.5 block break-words tabular-nums">{date < today ? t('unisport.openings_past_day') : count}</span>
              </button>;
            })}
              </div>
            </div>
            <label className="relative grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg hover:bg-slate-200 focus-within:outline-2 focus-within:outline-teal-500 dark:hover:bg-slate-800">
              <CalendarDays size={17} aria-hidden="true" />
              <input type="date" aria-label={t('unisport.date')} value={selectedDate}
                className="unisport-opening-picker absolute inset-0 size-full cursor-pointer opacity-0"
                onClick={event => {
                  try { event.currentTarget.showPicker?.(); } catch { /* Use native input activation. */ }
                }}
                onChange={event => {
                  const date = event.currentTarget.value;
                  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))) selectDate(date);
                }} />
            </label>
          </div>
        </div>}
      <div ref={openingsScroll} className="max-h-[36rem] overflow-y-auto overscroll-contain">
        {openingsListMode ? (
          <div className="space-y-4 pb-2">
            {!listEntries.length && <p className="text-center text-sm">{t('unisport.no_openings')}</p>}
            {listEntries.map(([date, dayTimes], dayIndex) => (
              <div key={date} className={`space-y-3 ${dayIndex > 0 ? 'border-t border-slate-200 pt-3 dark:border-slate-700' : ''}`}>
                <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {sportDayLabel(date, language)}
                </h3>
                {[...dayTimes.entries()].map(([time, items]) => (
                  <div key={time} className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-sm font-semibold"><time dateTime={items[0].opens}>{sportClock(time)}</time></h4>
                      {time - now <= 900_000 && <OpeningCountdown opens={time} />}
                    </div>
                    {items.map(renderSession)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : (
        <div key={selectedDate} className="unisport-openings-day space-y-3 pb-2">
          {!times.length && <p className="text-center text-sm">{t(selectedDate < today ? 'unisport.openings_past_day' : 'unisport.no_openings_on_day')}</p>}
          {times.map(([time, items], index) => <div key={time} className={`space-y-2 ${
            index > 0 && sportClock(times[index - 1][0]).slice(0, 2) !== sportClock(time).slice(0, 2)
              ? 'border-t border-slate-200 pt-3 dark:border-slate-700' : ''}`}>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold"><time dateTime={items[0].opens}>{sportClock(time)}</time></h3>
              {time - now <= 900_000 && <OpeningCountdown opens={time} />}
            </div>
            {items.map(renderSession)}
          </div>)}
        </div>
        )}
      </div>
      </div>
    </section>;
  }

  return <div className="@container min-w-0 space-y-4">
    <div className="flex items-center justify-end gap-2">
      <SyncRefreshControl
        isSyncing={catalogue.loading}
        onRefresh={catalogue.refresh}
        label={catalogue.data ? snapshotLabel(catalogue.data, language, CATALOGUE_TTL) : t('unisport.loading_catalogue')}
        ariaLabel={t('unisport.refresh')}
        title={t('unisport.refresh')}
      />
    </div>
    {catalogue.error && <ErrorNotice connectionInline message={catalogue.error} onRetry={catalogue.refresh} />}
    {preferencesError && <p role="alert" className="text-sm">{t('unisport.preference_write_failure')}</p>}
    {view === 'overview' && <div className="grid min-w-0 gap-4 @4xl:grid-cols-2">
      <section className={panel}>
        <h2 className="font-bold">{t('unisport.upcoming_sessions')}</h2>
        {upcoming.length ? upcoming.slice(0, 4).map(renderSession) : <p className="text-sm">{t(affiliation ? 'unisport.no_upcoming' : 'unisport.booking_login')}</p>}
        {onNavigate && <Button variant="ghost" onClick={() => onNavigate('my_sport')}>{t('unisport.my_sport')}<ChevronRight size={16} aria-hidden="true" /></Button>}
      </section>
      {registrationOpenings()}
      <section className={panel}><h2 className="font-bold">{t('unisport.favourite_sports')}</h2>{favouriteSports()}</section>
      <section className={panel}>
        <h2 className="font-bold">{t('unisport.suggested_offers')}</h2>
        {available.length ? available.slice(0, 4).map(renderSession) : <p className="text-sm">{t('unisport.no_offers')}</p>}
      </section>
    </div>}
    {view === 'explore' && <div className="grid min-w-0 items-start gap-4 @4xl:grid-cols-[minmax(15rem,19rem)_minmax(0,1fr)]">
      <section className={panel} aria-labelledby={id + '-sports'}>
        <h2 id={id + '-sports'} className="font-bold">{t('unisport.catalogue')}</h2>
        <search className="flex items-end gap-2">
          <label className="min-w-0 flex-1 space-y-1 text-sm font-medium">
            <span>{t('unisport.search_sports')}</span>
            <span className="relative block"><Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" size={17} aria-hidden="true" />
              <input type="search" value={query} onChange={event => changeExploreFilter(setQuery, event.target.value)} className={sportControl + ' pl-9'} /></span>
          </label>
          <IconButton label={t(reverse ? 'unisport.sort_az' : 'unisport.sort_za')} onClick={() => setReverse(!reverse)} className="mb-0.5"><ArrowDownUp size={17} aria-hidden="true" /></IconButton>
        </search>
        <SportSelect label={t('unisport.sport_category')} value={category} onChange={value => changeExploreFilter(setCategory, value)}
          options={sportCategories.map(value => [value, t(`unisport.category_${value}`)])} />
        <SportSelect label={t('unisport.offer_type')} value={offerType} onChange={value => changeExploreFilter(setOfferType, value)}
          options={cardOfferTypes.map(value => [value, t(`unisport.card_type_${value}`)])} />
        <div className="flex flex-wrap gap-x-4">
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={openRegistration} className="size-4 shrink-0 accent-teal-600"
              onChange={event => changeExploreFilter(setOpenRegistration, event.currentTarget.checked)} />
            {t('unisport.state_available')}
          </label>
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={noRegistration} className="size-4 shrink-0 accent-teal-600"
              onChange={event => changeExploreFilter(setNoRegistration, event.currentTarget.checked)} />
            {t('unisport.state_drop_in')}
          </label>
        </div>
        <UnisportExploreTime days={days} hours={hours} onDay={day => changeExploreFilter(setDays, toggle(days, day))}
          onHours={value => changeExploreFilter(setHours, value)} />
        <div className={selection ? 'hidden @4xl:block' : undefined}>
          <p role="status" className="mb-1 text-xs text-slate-600 dark:text-slate-400">{t(
            matchingSports.length === 1 ? 'unisport.one_sport' : 'unisport.sport_count', { count: matchingSports.length },
          )}</p>
          <div role="region" aria-label={t('unisport.all_sports')} tabIndex={0}
            className="max-h-40 overflow-y-auto rounded [scrollbar-gutter:stable] focus-visible:outline-2 focus-visible:outline-teal-500 @4xl:max-h-96">
            <ul className="divide-y divide-slate-200 dark:divide-slate-700">
              {matchingSports.flatMap(([name, count], index) => {
                const favourite = favouriteNames.has(name);
                const startsGroup = favourite && index === 0 || !favourite && index > 0 && favouriteNames.has(matchingSports[index - 1][0]);
                const row = <li key={name} className="flex min-w-0 items-center gap-1">
                  <Button variant="ghost" aria-label={name} aria-current={selection?.name === name ? 'true' : undefined} onClick={() => openSport(name)}
                    className={`min-w-0 flex-1 !shrink !justify-start py-1 text-left ${selection?.name === name ? 'bg-teal-50 dark:bg-teal-950' : ''}`}>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{name}<span className="block text-xs font-normal text-slate-600 dark:text-slate-400">
                      {t(count === 1 ? 'unisport.one_offer' : 'unisport.result_count', { count })}</span></span>
                  </Button>
                  <SportFavourite label={name} active={favourite} toggle={() => toggleSport(name)} />
                </li>;
                return startsGroup ? [
                  <li key={favourite ? 'favourite-heading' : 'other-heading'} role="presentation" className="py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-400">
                    {t(favourite ? 'unisport.favourite_sports' : 'unisport.other_sports')}
                  </li>, row,
                ] : [row];
              })}
            </ul>
          </div>
          {!matchingSports.length && !catalogue.loading && <p className="text-sm">{t('unisport.no_sports')}</p>}
        </div>
      </section>
      <section className="min-w-0 space-y-3" aria-labelledby={id + '-explore-results'}>
        {selection && <Button variant="ghost" onClick={leaveSport}><ArrowLeft size={16} aria-hidden="true" />{t('unisport.back_to_sports')}</Button>}
        <div className="flex items-center justify-between gap-2">
          <h2 id={id + '-explore-results'} ref={heading} tabIndex={-1} className="min-w-0 break-words text-2xl font-bold focus:outline-none">
            {selection?.name ?? t('unisport.explore_results')}
          </h2>
          {selection && <SportFavourite label={selection.name} active={favouriteNames.has(selection.name)} toggle={() => toggleSport(selection.name)} />}
        </div>
        {catalogue.data && <p role="status" className="text-xs text-slate-600 dark:text-slate-400">
          {t(exploreResults.length === 1 ? 'unisport.one_offer' : 'unisport.result_count', { count: exploreResults.length })}
        </p>}
        {selectedFromOffer && <OfferDetail key={selectedFromOffer.id} offer={selectedFromOffer} credential={credential} actions={actions} onSport={openSport} />}
        <div className="grid gap-3 @6xl:grid-cols-2">
          {visibleExploreOffers.map(({ offer }) => <SportSession key={offer.id} offer={offer} actions={actions(offer)}
            hideSport={Boolean(selection)} onDetails={() => openOffer(offer)} onSport={() => openSport(offer.sport)} />)}
        </div>
        {canShowMore && <Button onClick={() => setOfferLimit(limit => limit + explorePageSize)}>{t('unisport.show_more')}</Button>}
        {!exploreResults.length && catalogue.data && <p className="text-sm">{t('unisport.no_offers')}</p>}
      </section>
    </div>}
    {(view === 'schedule' || scheduleVisited) && <div hidden={view !== 'schedule'}>
      <UnisportSchedule offers={scheduled} now={now} isFavourite={isFavourite}
        isRegistered={offer => Boolean(personal(offer))} getActions={actions} openOffer={openOffer} openSport={openSport} />
    </div>}
    {view === 'my_sport' && <div className="min-w-0 space-y-4">
      {registrations?.(openOffer)}
      <section className={panel}>
        <h2 className="font-bold">{t('unisport.favourites')}</h2>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          {t(preferencesSynced ? 'unisport.synced_preferences' : 'unisport.local_preferences')}
        </p>
        {(favouriteNames.size > 0 || preferences.offers.length === 0) && favouriteSports()}
        {(() => {
          const resolved: UnisportOffer[] = [];
          const missing: number[] = [];
          for (const offerId of preferences.offers) {
            const offer = byId.get(offerId);
            if (offer) resolved.push(offer);
            else missing.push(offerId);
          }
          const byDay = new Map<string, UnisportOffer[]>();
          for (const offer of resolved) {
            const start = instant(offer.begin);
            const day = Number.isFinite(start) ? sportDay(start) : '';
            const bucket = byDay.get(day);
            if (bucket) bucket.push(offer);
            else byDay.set(day, [offer]);
          }
          const dayGroups = [...byDay.entries()]
            .sort(([a], [b]) => (!a ? 1 : !b ? -1 : a.localeCompare(b)))
            .map(([day, items]) => [
              day,
              items.sort((a, b) => (instant(a.begin) || 0) - (instant(b.begin) || 0) || a.title.localeCompare(b.title, language)),
            ] as const);

          return (
            <div className="space-y-4">
              {dayGroups.map(([day, items]) => (
                <div key={day || 'undated'} className="space-y-2">
                  {day && (
                    <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                      {sportDayLabel(day, language)}
                    </h3>
                  )}
                  <div className="grid min-w-0 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">
                    {items.map(renderSession)}
                  </div>
                </div>
              ))}
              {missing.map(offerId => (
                <div key={offerId} className="flex items-center gap-2">
                  <span>{t('unisport.missing_offer')}</span>
                  <Button onClick={() => update(data => ({ ...data, offers: toggle(data.offers, offerId) }))}>{t('unisport.remove')}</Button>
                </div>
              ))}
            </div>
          );
        })()}
      </section>
      <section className={panel}>
        <h2 className="font-bold">{t('unisport.reminders')}</h2>
        <p className="text-sm text-slate-600 dark:text-slate-400">{t('unisport.reminder_hint')}</p>
        {!activeReminders.length ? <p className="text-sm">{t('unisport.no_reminders')}</p> :
          <UnisportPersonalTable label={t('unisport.reminders')} dateLabel={t('unisport.table_opening')} syncSource="reminders"
            rows={activeReminders.sort((a, b) => instant(a.opens) - instant(b.opens)).map(reminder => {
              const start = instant(reminder.opens);
              const source = byId.get(reminder.id);
              const offer = source && instant(source.opens) === start ? source : {
                id: reminder.id, title: reminder.title, opens: reminder.opens, closes: '', begin: '', end: '',
                sport: source?.sport ?? '', level: '', location: '', address: '', status: '', free_places: '', cancelled: false, url: null,
              };
              return {
                key: occurrenceKey(reminder.id, reminder.opens), name: reminder.title, date: unisportDate(reminder.opens, language),
                calendar: { title: t('unisport.opening_calendar_title', { name: reminder.title }), start, end: NaN,
                  reminder: true, uid: `sport-reminder-${reminder.id}-${start}` },
                onOpen: () => openOffer(offer, true),
                actions: <Button variant="ghost" onClick={() => update(data => ({
                  ...data, reminders: data.reminders.filter(item => item.id !== reminder.id || item.opens !== reminder.opens),
                }))}>{t('unisport.remove')}</Button>,
              };
            })} />}
      </section>
      {scope && affiliation && <section className={panel}>
        <h2 className="font-bold">{t('unisport.provider_bookmarks')}</h2>
        <Button loading={bookmarksLoading} onClick={() => setBookmarksRefresh(value => value + 1)}>{t('unisport.refresh_saved')}</Button>
        {bookmarksError && <p role="alert" className="text-sm">{bookmarksError}</p>}
        {currentBookmarks?.length === 0 && <p className="text-sm">{t('unisport.no_saved')}</p>}
        {currentBookmarks?.map(item => {
          const offer = byId.get(item.id);
          return offer ? renderSession(offer) : <p key={item.id} className="break-words text-sm">{item.title || t('unisport.offer')}</p>;
        })}
      </section>}
    </div>}
    {detailOffer && <OfferDetail offer={scheduled.find(offer => offer.id === detailOffer.offer.id && offer.begin === detailOffer.offer.begin) ?? detailOffer.offer}
      logged={detailOffer.logged} credential={credential} actions={actions} onSport={openSport}
      catalogueFetchedAt={catalogue.data?.fetched_at} onClose={() => {
        if (!navigationGuard.hasPendingOperations()) setDetailOffer(null);
      }} />}
  </div>;
}
