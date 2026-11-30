import { useId, useState, type ReactNode } from 'react';
import { Bell, CalendarDays, CalendarPlus, Clock, ExternalLink, Heart, MapPin, Users } from 'lucide-react';
import { t, useLanguage } from '../lib/i18n';
import { cardOfferType, downloadSportCalendar, hasFreeOfferCost, instant, offerAvailability, registrationDate, registrationState, skillLevels, sportClock, type UnisportOffer } from '../lib/unisportOffers';
import { AnimatedStar } from './ui/AnimatedStar';
import { Badge } from './ui/Badge';
import { Button, IconButton } from './ui/Button';
import { FeedbackBanner } from './ui/FeedbackBanner';
import { UnisportBooking, type InlineBookingResult } from './UnisportBooking';
import { DialogShell } from './ui/DialogShell';
import { UnisportAutosignIn } from './UnisportAutosignIn';
import { ReminderBellIcon } from './ReminderBellIcon';
import './UnisportSession.css';

export type SportAccount = { credential: string; scope?: string | null; affiliation: string | null };
export type SessionActions = {
  account: SportAccount;
  now: number;
  favourite: boolean;
  registered: boolean;
  canCancel: boolean;
  personalStatus?: string;
  applicationPlaces?: unknown;
  reminded: boolean;
  toggleFavourite: () => void;
  toggleReminder: () => void;
  autoSignIn?: {
    active: boolean; weekly: boolean;
    status?: 'scheduled' | 'running' | 'confirmed' | 'waiting_list' | 'skipped' | 'auth_expired' | 'failed';
    toggle: () => void;
  };
  onBookingClosed?: () => void;
  onDialogOpenChange?: (open: boolean) => void;
};

const actionLink = 'inline-flex min-h-11 items-center gap-2 rounded-lg text-sm font-semibold text-teal-800 underline focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-teal-300';

export function OfficialSportLink({ url }: { url: string }) {
  return <a href={url} target="_blank" rel="noopener noreferrer" className={actionLink}>
    {t('unisport.official_offer')}<ExternalLink size={15} aria-hidden="true" />
  </a>;
}

export function SportExploreLink({ sport, onNavigate, className }: {
  sport: string; onNavigate: () => void; className: string;
}) {
  const params = new URLSearchParams({ view: 'unisport', sportView: 'explore', sport });
  const semester = new URLSearchParams(location.search).get('semester');
  if (semester) params.set('semester', semester);
  return <a href={`?${params}`} className={className} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate();
  }}><span className="block truncate">{sport}</span></a>;
}

export function SportFavourite({ label, active, toggle }: { label: string; active: boolean; toggle: () => void }) {
  return <IconButton variant="ghost" label={t('unisport.favourite_named', { name: label })} aria-pressed={active} onClick={toggle}
    className={active ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500 dark:text-slate-400'}>
    <Heart size={18} fill={active ? 'currentColor' : 'none'} aria-hidden="true" />
  </IconButton>;
}

export function RegistrationAction({ offer, actions, cardAction = false, loginHintId, onInlineResult }: {
  offer: UnisportOffer; actions: SessionActions; cardAction?: boolean; loginHintId?: string;
  onInlineResult?: (result: InlineBookingResult | null) => void;
}) {
  const [reminderOpen, setReminderOpen] = useState(false);
  const language = useLanguage();
  const { account, registered, canCancel, now } = actions;
  const state = registrationState(offer, now);
  const start = instant(offer.begin);
  if (!registered && cardAction && state === 'drop_in') return null;
  if (!registered && state === 'drop_in' && Number.isFinite(start)) {
    return <Button onClick={() => downloadSportCalendar(offer.title, start, instant(offer.end), offer.location)}>
      <CalendarPlus size={16} aria-hidden="true" />{t('unisport.add_calendar')}
    </Button>;
  }
  if ((state === 'opening' || cardAction && reminderOpen) && !registered) {
    const opening = cardOfferType(offer) === 'daily'
      ? sportClock(instant(offer.opens))
      : registrationDate(offer.opens, language);
    if (cardAction) return <>
      <Button variant="ghost" disabled={offerAvailability(offer).kind === 'full'}
        className="unisport-register-button w-full !rounded-none !px-1 text-slate-600 dark:text-slate-300"
        aria-haspopup="dialog" onClick={() => { setReminderOpen(true); actions.onDialogOpenChange?.(true); }}>{t('unisport.card_register')}</Button>
      {reminderOpen && <DialogShell title={t('unisport.card_reminder_title')} size="small" dismissOnBackdrop
        onRequestClose={() => { setReminderOpen(false); actions.onDialogOpenChange?.(false); }}
        description={opening ? t('unisport.registration_opens', { time: opening }) : undefined}>
        <div className={actions.autoSignIn ? 'grid gap-2 sm:grid-cols-2' : 'flex justify-center'}>
          <ReminderBell active={actions.reminded} onToggle={actions.toggleReminder}
            inDialog disabled={!opening || instant(offer.opens) <= now} />
          {actions.autoSignIn && <UnisportAutosignIn {...actions.autoSignIn} inDialog />}
        </div>
        <p className="mt-2 text-sm">{t('unisport.card_reminder_local')}</p>
      </DialogShell>}
    </>;
    return <Button aria-pressed={actions.reminded} onClick={actions.toggleReminder}>
      <Bell size={16} fill={actions.reminded ? 'currentColor' : 'none'} aria-hidden="true" />
      {t(actions.reminded ? 'unisport.reminder_saved' : 'unisport.save_reminder')}
    </Button>;
  }
  const bookingAllowed = state !== 'cancelled' && (registered ? canCancel : state === 'available' || state === 'check');
  if (bookingAllowed && account.scope && account.affiliation && Number.isFinite(start)) {
    const kind = registered ? 'cancel' : state === 'available' ? 'apply' : 'auto';
    const quick = !registered && (state === 'available' || state === 'check') && (
      (cardOfferType(offer) === 'daily' && !offer.outage && (offer.quick_candidate ?? (offer.infos ? hasFreeOfferCost(offer.infos) : true))) ||
      (offer.offer_type === 'training' && offer.requires_confirmation === false && offer.quick_candidate !== false)
    );
    return <UnisportBooking key={JSON.stringify([account.scope, account.affiliation, offer.id, offer.begin, registered])}
      credential={account.credential} scope={account.scope} affiliation={account.affiliation}
      offer={offer} offerId={offer.id} begin={offer.begin} kind={kind} quick={quick} cardAction={cardAction}
      onBookingClosed={actions.onBookingClosed} onDialogOpenChange={actions.onDialogOpenChange} onInlineResult={onInlineResult} />;
  }
  if (bookingAllowed && (!account.scope || !account.affiliation)) {
    if (cardAction) return <Button variant="ghost" aria-disabled="true" aria-describedby={loginHintId}
      className="unisport-connect-required w-full !cursor-not-allowed !rounded-none !px-1 opacity-60">
      {t(registered ? 'unisport.card_cancel' : 'unisport.card_register')}</Button>;
    return <span className="text-sm text-slate-600 dark:text-slate-400">{t('unisport.booking_login')}</span>;
  }
  return cardAction && !registered
    ? <Button variant="ghost" disabled className="unisport-register-button w-full !rounded-none !px-1">{t('unisport.card_register')}</Button> : null;
}

const typeTone = {
  daily: 'border-[#65A30D] text-lime-800 dark:text-lime-300',
  date_range: 'border-[#EAB308] text-yellow-800 dark:text-yellow-300',
  training: 'border-[#0284C7] text-sky-800 dark:text-sky-300',
  dated: 'border-[#9333EA] text-purple-800 dark:text-purple-300',
};

function InfoRow({ icon: Icon, children }: { icon: typeof Clock; children: ReactNode }) {
  return <p className="flex min-w-0 items-start gap-1.5">
    <Icon size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
    <span className="min-w-0 break-words">{children}</span>
  </p>;
}

export function SportSession({ offer, actions, onDetails, onSport, conflict = false, hideSport = false, details = false, children }: {
  offer: UnisportOffer; actions: SessionActions; onDetails?: () => void; onSport?: () => void;
  conflict?: boolean; hideSport?: boolean; details?: boolean; children?: ReactNode;
}) {
  const language = useLanguage();
  const [bookingFeedback, setBookingFeedback] = useState<InlineBookingResult | null>(null);
  const tooltip = useId();
  const loginHintId = useId();
  const state = registrationState(offer, actions.now);
  const type = cardOfferType(offer);
  const levels = skillLevels(offer.level);
  const availability = offerAvailability(offer, actions.applicationPlaces);
  const start = instant(offer.begin), end = instant(offer.end);
  const weekday = Number.isFinite(start) ? new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', {
    weekday: 'short', timeZone: 'Europe/Zurich',
  }).format(start) : offer.schedule_day;
  const clock = Number.isFinite(start) ? [sportClock(start), end > start && sportClock(end)].filter(Boolean).join('–') : offer.schedule_time;
  const date = offer.date_range || (offer.offer_type !== 'training' && Number.isFinite(start) ? new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', {
    dateStyle: 'short', timeZone: 'Europe/Zurich',
  }).format(start) : '');
  const countLabel = availability.kind === 'places'
    ? t(availability.count === 1 ? 'unisport.card_one_place' : 'unisport.card_places', { count: availability.count })
    : t(`unisport.card_capacity_${availability.kind}`);
  const countTone = availability.kind === 'full' ? 'text-rose-700 dark:text-rose-300' : availability.kind === 'places'
    ? availability.count <= 3 ? 'text-amber-800 dark:text-amber-300' : 'text-green-800 dark:text-green-300'
    : 'text-slate-600 dark:text-slate-300';
  const showRegistration = actions.registered ? actions.canCancel && state !== 'cancelled' : state !== 'drop_in';
  const showAuto = actions.autoSignIn && state !== 'drop_in' && state !== 'cancelled';
  const location = offer.location || offer.address;
  const openingTime = Number.isFinite(instant(offer.opens));
  const closingTime = type !== 'daily' && Number.isFinite(instant(offer.closes));
  const hideRegistrationStatus = state === 'available' || type === 'daily' && state === 'opening';
  const status = state === 'cancelled' ? t('unisport.state_cancelled')
    : actions.registered ? actions.canCancel ? null
      : actions.personalStatus || t('unisport.on_registration_list')
    : hideRegistrationStatus ? null
    : state === 'check' ? t('unisport.card_unavailable')
    : state === 'opening' ? t('unisport.card_opening_later')
    : state === 'full' ? t('unisport.card_unavailable')
    : t(`unisport.state_${state}`);

  const actionTone = actions.registered ? 'registered' : state === 'available' ? 'open' : state === 'drop_in' ? 'neutral' : 'inactive';
  const badges = (offer.level || type) && <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-xs">
    {offer.level && <span className="flex min-w-0 items-center gap-1 break-words font-semibold">
      {levels.length > 0 && <span aria-hidden="true" className="flex shrink-0 -space-x-1">
        {levels.map(level => <span key={level} className="size-3 rounded-full border border-white dark:border-slate-900"
          style={{ backgroundColor: `var(--sport-level-${level})` }} />)}
      </span>}
      {offer.level}
    </span>}
    {type && <span className={`rounded-md border px-1.5 py-0.5 font-semibold ${typeTone[type]}`}>{t(`unisport.card_type_${type}`)}</span>}
  </div>;
  const logistics = <div className="min-w-0 space-y-1">
    {(weekday || clock) && <InfoRow icon={Clock}>{weekday}{weekday && clock && ' '}
      {clock && <span className={Number.isFinite(start) ? 'inline-block' : undefined}>{clock}</span>}
    </InfoRow>}
    {location && <InfoRow icon={MapPin}>{location}</InfoRow>}
    {details && offer.address && offer.address !== location && <p className="pl-5 text-xs text-slate-600 dark:text-slate-300">{offer.address}</p>}
    {date && <InfoRow icon={CalendarDays}>{date}</InfoRow>}
  </div>;
  const capacity = <div className={countTone}><InfoRow icon={Users}>{countLabel}</InfoRow></div>;
  const registration = <div className={`${details ? 'text-left' : 'mt-auto text-center'} text-xs text-slate-700 dark:text-slate-300 empty:hidden`} aria-live="polite">
    {status && <p className="font-semibold">{status}</p>}
    {state !== 'drop_in' && (openingTime || closingTime) && <div className={`flex flex-col gap-y-0.5 ${details ? '' : 'justify-center lg:flex-row lg:flex-wrap lg:gap-x-4'}`}>
      {openingTime && <p>{type === 'daily'
        ? t('unisport.card_previous_day', { time: sportClock(instant(offer.opens)) })
        : t('unisport.registration_opens', { time: registrationDate(offer.opens, language) })}</p>}
      {closingTime && <p>{t('unisport.registration_closes', { time: registrationDate(offer.closes, language) })}</p>}
    </div>}
    {showRegistration && (actions.registered || state === 'available' || state === 'check') &&
      (!actions.account.scope || !actions.account.affiliation) &&
      <p id={loginHintId} className="unisport-login-hint">{t('unisport.booking_login')}</p>}
  </div>;
  const showReminder = !actions.registered && state === 'opening' && instant(offer.opens) > actions.now;
  const actionBar = <div className={`relative z-10 flex min-w-0 divide-x divide-slate-200 border-t border-slate-200 [border-bottom-left-radius:inherit] [border-bottom-right-radius:inherit] dark:divide-slate-700 dark:border-slate-700 ${details ? 'mt-4! border-b' : ''}`}>
    <div className={showRegistration || showAuto || showReminder ? 'w-11 shrink-0' : 'min-w-11 flex-1'}>
      <Button variant="ghost" title={t('unisport.favourite_named', { name: offer.title })}
        aria-label={t('unisport.favourite_named', { name: offer.title })} aria-pressed={actions.favourite} onClick={actions.toggleFavourite}
        className={`w-full !rounded-none !px-1 transition-colors ${actions.favourite ? 'text-amber-700 dark:text-amber-300' : 'text-slate-600 hover:text-amber-700 focus-visible:text-amber-700 dark:text-slate-300 dark:hover:text-amber-300 dark:focus-visible:text-amber-300'}`}>
        <AnimatedStar active={actions.favourite} size={19} />
      </Button>
    </div>
    {showReminder && <div className="w-11 shrink-0"><ReminderBell active={actions.reminded} onToggle={actions.toggleReminder} /></div>}
    {showRegistration && <div className={`unisport-registration-action min-w-11 flex-1 ${details && actionTone === 'registered' ? 'bg-rose-50 dark:bg-rose-950/65' : ''}`}><RegistrationAction offer={offer} actions={actions} cardAction loginHintId={loginHintId} onInlineResult={setBookingFeedback} /></div>}
    {showAuto && actions.autoSignIn && <div className="unisport-auto-action min-w-0 flex-[1.25]"><UnisportAutosignIn {...actions.autoSignIn} /></div>}
  </div>;

  const feedbackBanner = bookingFeedback && (
    <FeedbackBanner tone={bookingFeedback.tone} message={bookingFeedback.message}
      actions={bookingFeedback.onCheck && (
        <Button variant="outline" onClick={bookingFeedback.onCheck} className="min-h-11">
          {t('unisport.check_booking')}
        </Button>
      )}
      onDismiss={() => setBookingFeedback(null)} className="unisport-banner-in mt-2 !rounded-xl !p-3" />
  );

  if (details) return <div data-registration={actionTone} className="unisport-session space-y-3">
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] items-start gap-x-4 text-sm">
      <div className="min-w-0 space-y-2">{logistics}{registration}</div>
      <div className="flex min-w-0 flex-col items-end gap-2 text-right">
        {badges}
        {capacity}
      </div>
    </div>
    {children}
    {actionBar}
    {feedbackBanner}
  </div>;

  const legend = 'unisport-offer-legend absolute -top-px left-2 z-20 max-w-[calc(100%-1rem)] -translate-y-1/2 px-1.5 text-xs font-semibold text-teal-800 dark:text-teal-300';
  return <div className="mt-5 flex w-full min-w-0 max-w-[28rem] flex-col">
    <article aria-labelledby={tooltip} data-registration={actionTone}
      className="unisport-session unisport-offer-card relative isolate flex w-full min-w-0 flex-1 flex-col rounded-xl border border-slate-300 dark:border-slate-700">
      {!hideSport && offer.sport && (onSport
        ? <SportExploreLink sport={offer.sport} onNavigate={onSport}
          className={`${legend} min-w-11 underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-teal-500 after:absolute after:-top-2.5 after:-bottom-0.5 after:inset-x-0`} />
        : <span className={`${legend} truncate`} title={offer.sport}>{offer.sport}</span>)}
      <div className="flex flex-1 flex-col gap-2 px-3 pb-2 pt-2">
        <header className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
          <h3 id={tooltip} className="min-w-0 flex-1 basis-32 break-words text-base font-bold leading-snug">{onDetails
            ? <button type="button" onClick={onDetails} aria-haspopup="dialog"
              className="-my-2 min-h-11 w-full cursor-pointer rounded py-2 text-left after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:outline-2 focus-visible:outline-teal-500">{offer.title}</button>
            : offer.title}</h3>
          {badges}
        </header>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)] items-start gap-2 text-sm">
          {logistics}
          <div className="justify-self-end">{capacity}</div>
        </div>
        {conflict && <div><Badge tone="warning">{t('unisport.timetable_conflict')}</Badge></div>}
        {!onDetails && offer.url && <div><OfficialSportLink url={offer.url} /></div>}
        {registration}
      </div>
      {actionBar}
    </article>
    {feedbackBanner}
  </div>;
}

function ReminderBell({ active, onToggle, inDialog = false, disabled = false }: {
  active: boolean; onToggle: () => void; inDialog?: boolean; disabled?: boolean;
}) {
  const [swing, setSwing] = useState(false);
  const label = inDialog
    ? t(active ? 'unisport.card_reminder_set' : 'unisport.card_remind_instead')
    : t('unisport.save_reminder');
  const appearance = inDialog
    ? 'relative w-full !max-w-60 !px-10 disabled:!cursor-not-allowed'
    : `!rounded-none ${active ? 'text-teal-800 dark:text-teal-300' : 'text-slate-600 dark:text-slate-300'}`;
  return <Button variant={inDialog ? 'primary' : 'ghost'} size={inDialog ? 'default' : 'icon'}
    aria-label={label} title={inDialog ? undefined : t(active ? 'unisport.reminder_saved' : 'unisport.save_reminder')}
    aria-pressed={active} disabled={disabled} className={`unisport-reminder-bell ${appearance}`}
    onClick={() => {
      setSwing(!active);
      onToggle();
    }}>
    <span className={inDialog ? 'absolute inset-y-0 left-3 flex items-center' : undefined}>
      <ReminderBellIcon active={active} swing={swing} />
    </span>
    {inDialog && <span>{label}</span>}
  </Button>;
}
