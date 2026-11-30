export type UnisportFormatNode = string | { kind: string; children: UnisportFormatNode[] };

export type UnisportOffer = {
  id: number; title: string; sport: string; begin: string; end: string;
  opens: string; closes: string; level: string; location: string; address: string;
  status: string; free_places: string; cancelled: boolean; url: string | null;
  registration_state?: number | null;
  requires_confirmation?: boolean | null;
  quick_candidate?: boolean;
  schedule_day?: string; schedule_time?: string; date_range?: string; sport_url?: string | null;
  offer_type?: SportOfferType | null;
  infos?: { title: string; content: string; format?: UnisportFormatNode[] }[];
  important?: string; special?: string; outage?: string;
  important_format?: UnisportFormatNode[]; special_format?: UnisportFormatNode[]; outage_format?: UnisportFormatNode[];
};
export type UnisportCatalogue = { items: UnisportOffer[]; sports: string[] };
export const sportOfferTypes = ['training', 'date_range', 'dated'] as const;
export type SportOfferType = (typeof sportOfferTypes)[number];
export const cardOfferTypes = ['daily', ...sportOfferTypes] as const;
// Discovery categories curated from the public English and German names.
// New sports remain discoverable under Other until categorised.
const categoryNames = {
  ball: ['badminton', 'basketball', 'beach tennis', 'beach volleyball', 'beachvolleyball', 'burner games®',
    'darts', 'flag football', 'floorball', 'fussball', 'futsal', 'handball', 'soccer', 'squash', 'table tennis',
    'tennis', 'tischtennis', 'ultimate frisbee', 'unihockey', 'volleyball'],
  fitness: ['35+', 'advice on training', 'antara', 'bodyforming', 'box-fitness', 'bungee workout', 'calisthenics',
    'cardio step', 'cardio workout', 'circuit', 'deepwork', 'fit ins weekend', 'fitboxe', 'hot iron', 'indoor cycling',
    'kondi', 'krafttraining', 'online-fitness', 'strength training', 'trainingsberatung'],
  dance: ['acrobatics', 'aerial lyra', 'aerial silk', 'afro dance', 'akrobatik', 'apparatus gymnastics', 'bachata',
    'ballet', 'ballett', 'bodymovement', 'breakdance', 'bungee dance', 'circus arts', 'contemporary dance',
    'dance', 'flamenco', 'flow arts', 'geräteturnen', 'handstand', 'hiphop', 'jazz dance', 'jazzdance',
    'lindy hop', 'manege', 'salsa', 'standard- und lateintänze', 'vertikaltuchakrobatik'],
  outdoor: ['archery', 'bogenschiessen', 'bouldering', 'bouldern', 'cross country skiing', 'curling', 'eishockey',
    'eiskunstlauf', 'figure skating', 'freestyle off-snow training', 'high-altitude mountain tours', 'hochtouren',
    'ice hockey', 'indoor climbing', 'indoorklettern', 'langlauf', 'laufsport', 'outdoor climbing', 'outdoorklettern',
    'racing bike', 'rennvelo', 'running', 'ski', 'ski/snowboard', 'ski-/snowboard tours', 'ski-/snowboardtouren',
    'skiing', 'slackline', 'snowboard', 'wandern/trekking'],
  water: ['hydro-gym', 'kajak', 'kayaking', 'sailing', 'schwimmen', 'scuba-diving', 'segeln', 'swimming',
    'underwater rugby', 'unterwasserrugby', 'wasserfitness'],
  combat: ['boxen', 'boxing', 'brazilian jiu-jitsu', 'capoeira', 'fechten', 'fencing', 'jodo', 'judo', 'karate',
    'kendo', 'kick boxing', 'kickboxen', 'krav maga', 'kungfu', 'taekwondo'],
  wellbeing: ['acro yoga', 'atem und bewegung', 'breathing and movement', 'feldenkrais', 'flying yoga',
    'forest bathing «shinrin yoku»', 'mental health', 'mentale gesundheit', 'pilates', 'self-hypnosis',
    'selbsthypnose', 'yoga'],
} satisfies Record<string, string[]>;

type SportCategory = keyof typeof categoryNames | 'other';
const categoryBySport = new Map<string, SportCategory>();
for (const category of Object.keys(categoryNames) as (keyof typeof categoryNames)[]) {
  for (const name of categoryNames[category]) categoryBySport.set(name, category);
}
export const sportCategories = [...Object.keys(categoryNames) as (keyof typeof categoryNames)[], 'other'] as const;
export function sportCategory(name: string): SportCategory {
  return categoryBySport.get(name.trim().toLowerCase()) ?? 'other';
}

export type SportView = 'overview' | 'explore' | 'schedule' | 'my_sport';
export type SportSelection = { sport: string; offerId?: number };
export type SportRoute = { view: SportView; selection?: SportSelection; showLogin?: boolean };

export function readSportRoute(params: URLSearchParams): SportRoute {
  const view = params.get('sportView');
  const showLogin = params.has('legacy-unisport-login');
  if (view !== 'explore') return { view: view === 'schedule' || view === 'my_sport' ? view : 'overview', showLogin };
  const sport = params.get('sport');
  const offer = Number(params.get('offer'));
  return {
    view,
    showLogin,
    ...(sport && sport.length <= 512 ? {
      selection: { sport, ...(Number.isSafeInteger(offer) && offer > 0 ? { offerId: offer } : {}) },
    } : {}),
  };
}

export type UnisportApplication = {
  id?: number; title?: string; status?: number; registration?: string; begin?: string;
  end?: string; freePlaces?: unknown; archived?: boolean; offerNextDate?: { begin?: string; end?: string };
};

const zone = 'Europe/Zurich';
const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' });
const clockFormat = new Intl.DateTimeFormat('de-CH', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function instant(value?: string): number {
  return value && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

export function sportDay(time: number): string {
  return Number.isFinite(time) ? dayFormat.format(time) : '';
}

export function sportClock(time: number): string {
  return Number.isFinite(time) ? clockFormat.format(time) : '';
}

export function registrationDate(value: string, language: string): string {
  const time = instant(value);
  if (!Number.isFinite(time)) return '';
  const [year, month, day] = sportDay(time).split('-');
  return `${[day, month, year].join(language === 'de' ? '.' : '/')}, ${sportClock(time)}`;
}

export function changeDay(day: string, delta: number): string {
  const time = Date.parse(day);
  return Number.isFinite(time) ? new Date(time + delta * 86_400_000).toISOString().slice(0, 10) : day;
}

export function sportDayLabel(day: string, language: string, weekday: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', {
    timeZone: 'UTC', weekday, month: 'short', day: 'numeric',
  }).format(new Date(day + 'T12:00:00Z'));
}

export function applicationStart(item: UnisportApplication): string {
  return item.begin || item.offerNextDate?.begin || '';
}

export function applicationEnd(item: UnisportApplication): string {
  return item.end || item.offerNextDate?.end || applicationStart(item);
}

export function occurrenceKey(id: number | undefined, begin: string): string {
  return JSON.stringify([id, instant(begin)]);
}

// ZSSw Tennis court slots are booked individually the day before. The
// catalogue drops registrationTimeSlot once they open or fill up.
function isTennisCourt(offer: UnisportOffer) {
  return offer.sport.trim().toLowerCase() === 'tennis' &&
    /^tennis (?:freies spiel|individual game)$/i.test(offer.title.trim());
}

export function isWeeklyOffer(offer: UnisportOffer) {
  return offer.offer_type === 'training' || isTennisCourt(offer) ||
    cardOfferType(offer) === 'daily' && Boolean(offer.schedule_day && /\d\s*[-–]\s*\d/.test(offer.date_range ?? ''));
}

const freeCostPattern = /^(?:none|no fees?|keine|keine gebühren|free|gratis|kostenlos|chf\s*0(?:[.,]00?)?|0(?:[.,]00?)?(?:\s*chf)?)[.!]?$/i;

export function hasFreeOfferCost(infos?: { title: string; content: string }[]) {
  const costs = infos?.filter(info => ['costs', 'cost', 'kosten'].includes(info.title.trim().toLowerCase())) ?? [];
  return costs.length === 1 && freeCostPattern.test(costs[0].content.trim());
}

export function cardOfferType(offer: UnisportOffer) {
  const day = sportDay(instant(offer.begin));
  if (offer.registration_state !== 7) {
    const dayBefore = day && sportDay(instant(offer.opens)) === changeDay(day, -1);
    const publishedRule = /\b(?:am vortag|the (?:day before|previous day))\b/i.test(offer.status);
    if (isTennisCourt(offer) || publishedRule || offer.offer_type !== 'date_range' && dayBefore) return 'daily';
  }
  return offer.offer_type ?? null;
}

export function skillLevels(level: string): number[] {
  const range = /^N(10|[1-9])\s*[-–—]\s*N?(10|[1-9])$/i.exec(level.trim());
  if (range && Number(range[2]) >= Number(range[1])) {
    return Array.from({ length: Number(range[2]) - Number(range[1]) + 1 }, (_, i) => Number(range[1]) + i);
  }
  return [...new Set([...level.matchAll(/\bN(10|[1-9])\b/gi)].map(match => Number(match[1])))].sort((a, b) => a - b);
}

function readAvailability(raw: unknown) {
  const value = (typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '').trim().toLowerCase();
  if (/^(?:unbeschränkt|unbegrenzt|unlimited|unrestricted)$/.test(value)) return { kind: 'unrestricted' } as const;
  const count = /^(\d{1,6})(?:\s+(?:freie plätze|freier? platz|plätze|platz|(?:free |available )?(?:places?|spaces?|spots?)|places? (?:free|available)))?$/.exec(value);
  if (/^(?:ausgebucht|fully booked|sold out)$/.test(value) || count && Number(count[1]) === 0) {
    return { kind: 'full' } as const;
  }
  if (count) return { kind: 'places', count: Number(count[1]) } as const;
  return null;
}

export function offerAvailability(offer: UnisportOffer, applicationPlaces?: unknown) {
  const capacity = readAvailability(offer.free_places);
  if (capacity) return capacity;
  if (offer.registration_state === 6) return { kind: 'full' } as const;
  return readAvailability(applicationPlaces) ?? { kind: 'unknown' } as const;
}

export function registrationState(offer: UnisportOffer, now: number) {
  const opens = instant(offer.opens), closes = instant(offer.closes);
  if (offer.cancelled) return 'cancelled';
  if (offer.registration_state === 7) return 'drop_in';
  if (closes <= now || instant(offer.begin) <= now || offer.registration_state === 3) return 'closed';
  if (opens - 500 > now) return 'opening';
  if (offer.registration_state === 6 || offerAvailability(offer).kind === 'full') return 'full';
  if (offer.registration_state === 1) return 'available';
  return 'check';
}

export function hasActiveRegistration(offer: UnisportOffer, now: number): boolean {
  const state = registrationState(offer, now);
  return state === 'available' || state === 'full' || (state === 'check' && Number.isFinite(instant(offer.opens)));
}

export type SportCalendarEntry = { title: string; start: number; end: number; location?: string; reminder?: boolean; uid?: string };
export type SyncedSportCalendarEntry = SportCalendarEntry & { key: string };
export const UNISPORT_CALENDAR_COURSE_ID = 'unisport';

const CAL_SOURCES_KEY = 'betterilias_unisport_calendar_sources';
const CAL_EXCLUDED_KEY = 'betterilias_unisport_calendar_excluded';
const CAL_DISABLED_KEY = 'betterilias_unisport_calendar_sync_disabled';

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* ignore */ }
}

function notifyUnisportCalendarUpdated() {
  window.dispatchEvent(new Event('unisport-calendar-updated'));
}

export function getUnisportCalendarExcluded(): Set<string> {
  const list = readJson<unknown>(CAL_EXCLUDED_KEY, []);
  return new Set(Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []);
}

export function setUnisportCalendarExcluded(keys: Set<string>) {
  writeJson(CAL_EXCLUDED_KEY, [...keys]);
  notifyUnisportCalendarUpdated();
}

export function isUnisportCalendarSyncEnabled(source: string): boolean {
  const disabled = readJson<unknown>(CAL_DISABLED_KEY, []);
  return !(Array.isArray(disabled) && disabled.includes(source));
}

export function setUnisportCalendarSyncEnabled(source: string, enabled: boolean) {
  const current = readJson<unknown>(CAL_DISABLED_KEY, []);
  const next = new Set(Array.isArray(current) ? current.filter((item): item is string => typeof item === 'string') : []);
  if (enabled) next.delete(source);
  else next.add(source);
  writeJson(CAL_DISABLED_KEY, [...next]);
  notifyUnisportCalendarUpdated();
}

export function publishUnisportCalendarSource(source: string, entries: SyncedSportCalendarEntry[]) {
  const current = readJson<Record<string, SyncedSportCalendarEntry[]>>(CAL_SOURCES_KEY, {});
  const next = { ...(current && typeof current === 'object' ? current : {}), [source]: entries };
  if (JSON.stringify(current?.[source] ?? null) === JSON.stringify(entries)) return;
  writeJson(CAL_SOURCES_KEY, next);
  notifyUnisportCalendarUpdated();
}

export function getSyncedUnisportCalendarEntries(): SyncedSportCalendarEntry[] {
  const sources = readJson<Record<string, SyncedSportCalendarEntry[]>>(CAL_SOURCES_KEY, {});
  if (!sources || typeof sources !== 'object') return [];
  const excluded = getUnisportCalendarExcluded();
  const disabled = readJson<unknown>(CAL_DISABLED_KEY, []);
  const disabledSet = new Set(Array.isArray(disabled) ? disabled.filter((item): item is string => typeof item === 'string') : []);
  const result: SyncedSportCalendarEntry[] = [];
  for (const [source, entries] of Object.entries(sources)) {
    if (disabledSet.has(source) || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry && typeof entry.key === 'string' && Number.isFinite(entry.start) && !excluded.has(entry.key)) {
        result.push(entry);
      }
    }
  }
  result.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SyncedSportCalendarEntry[] = [];
  for (const entry of result) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.title === entry.title &&
      (prev.location || '') === (entry.location || '') &&
      Number.isFinite(prev.end) && prev.end > prev.start &&
      Number.isFinite(entry.end) && entry.end > entry.start &&
      entry.start >= prev.start && entry.start <= prev.end
    ) {
      prev.end = Math.max(prev.end, entry.end);
    } else {
      merged.push({ ...entry });
    }
  }
  return merged;
}

export function downloadSportCalendarEntries(entries: SportCalendarEntry[]) {
  const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r?\n|\r/g, '\\n').replace(/[;,]/g, '\\$&');
  const format = (time: number) => new Date(time).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BetterIlias//Unisport//EN',
    ...entries.filter(entry => Number.isFinite(entry.start)).flatMap(({ title, start, end, location = '', reminder, uid }) => [
      'BEGIN:VEVENT', `UID:${escape(uid ?? crypto.randomUUID())}@betterilias`, `DTSTAMP:${format(Date.now())}`, `DTSTART:${format(start)}`,
      ...(end > start ? [`DTEND:${format(end)}`] : []), `SUMMARY:${escape(title)}`, `LOCATION:${escape(location)}`,
      ...(reminder ? ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT5M', `DESCRIPTION:${escape(title)}`, 'END:VALARM'] : []),
      'END:VEVENT',
    ]),
    'END:VCALENDAR', '',
  ];
  const url = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'unisport.ics';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadSportCalendar(title: string, start: number, end: number, location: string, reminder = false) {
  downloadSportCalendarEntries([{ title, start, end, location, reminder }]);
}
/** Website course IDs differ from UniApp IDs; derive only from known ZSSW offers. */
export function unisportParticipantsUrl(offerUrl?: string | null): string | null {
  if (!offerUrl || /[\\\x00-\x20\x7f]/.test(offerUrl)) return null;
  try {
    const parsed = new URL(offerUrl);
    if (parsed.origin !== 'https://www.zssw.unibe.ch' || parsed.username || parsed.password) return null;
    const course = /^\/usp\/zms\/(?:angebot|program|offre)\/([1-9]\d*)\/index_(?:ger|eng|fra)\.html$/.exec(parsed.pathname);
    return course ? `https://www.zssw.unibe.ch/usp/zms/aii/anmeldeliste/${course[1]}/index_ger.html` : null;
  } catch { return null; }
}

/** UniSport dates refer to Bern; preserve unknown formats instead of guessing. */
export function unisportDate(value: string, language: string): string {
  if (!value) return '';
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', {
    timeZone: 'Europe/Zurich', dateStyle: 'medium', timeStyle: 'short',
  }).format(date);
}
