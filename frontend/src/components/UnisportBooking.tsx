import { useEffect, useId, useRef, useState } from 'react';
import { Clock, ExternalLink, MapPin } from 'lucide-react';
import { t, useLanguage } from '../lib/i18n';
import { UnisportHttpError, unisportFetch } from '../lib/unisport';
import { clearPrivate } from '../lib/unisportCache';
import { cardOfferType, hasFreeOfferCost, instant, sportClock, type UnisportOffer } from '../lib/unisportOffers';
import { useNavigationGuard } from '../lib/navigationGuard';
import { Button } from './ui/Button';
import { DialogShell } from './ui/DialogShell';
import { FeedbackBanner } from './ui/FeedbackBanner';
import { ErrorNotice } from './ErrorNotice';

type Field = {
  id: string; kind: string; title: string; required: boolean;
  choices: { id: string; title: string }[]; when: { id: string; value: string }[];
};
type Operation = {
  intent: string; phase: 'ready' | 'form' | 'confirmation' | 'dispatched' | 'uncertain' | 'confirmed' | 'rejected' | 'unsupported' | 'expired';
  kind: 'apply' | 'cancel'; offer: UnisportOffer; begin: string; fields: Field[];
  confirmation: string; provider_status: string; reason?: string; expires_at: number;
  cancellation_still_registered?: boolean;
};
export type InlineBookingResult = { tone: 'success' | 'warning' | 'error'; message: string; onCheck?: () => void };
type Props = {
  credential: string; scope: string; affiliation: string; offerId: number; begin: string;
  kind?: 'auto' | 'apply' | 'cancel'; quick?: boolean; onChanged?: () => void; onBookingClosed?: () => void;
  onDialogOpenChange?: (open: boolean) => void;
  onInlineResult?: (result: InlineBookingResult | null) => void;
  cardAction?: boolean;
  offer?: UnisportOffer;
};
const control = 'min-h-12 w-full rounded-xl border border-slate-400 bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-teal-500 dark:border-slate-500 dark:bg-slate-950';
const profileFields: Record<string, string> = {
  'first name': 'given-name', vorname: 'given-name',
  'last name': 'family-name', surname: 'family-name', nachname: 'family-name',
  'full name': 'name', 'vollständiger name': 'name',
  email: 'email', 'e-mail': 'email', 'e-mail-adresse': 'email',
  'phone number': 'tel', telefonnummer: 'tel', mobilnummer: 'tel',
};

const feeTitles = new Set(['cancellation costs', 'cancellation fee', 'cancellation fees',
  'annullationskosten', 'stornokosten', 'stornogebühr', 'abmeldekosten', 'abmeldegebühr']);
const noFeePattern = /^(?:none|no fees?|keine|keine gebühren|free|gratis|kostenlos|chf\s*0(?:[.,]00?)?|0(?:[.,]00?)?(?:\s*chf)?)[.!]?$/i;

function cancellationFees(offer: UnisportOffer) {
  return offer.infos?.filter(info => feeTitles.has(info.title.trim().toLowerCase())) ?? [];
}

function hasOnlyFreeCancellationTerms(offer: UnisportOffer) {
  const fees = cancellationFees(offer);
  return !offer.important && !offer.special && !offer.outage && fees.length === 1 &&
    noFeePattern.test(fees[0].content.trim());
}

function isInlineDailyCancel(offer: UnisportOffer) {
  if (cardOfferType(offer) !== 'daily' || offer.outage) return false;
  const fees = cancellationFees(offer);
  return (fees.length > 0 || hasFreeOfferCost(offer.infos)) && fees.every(info => noFeePattern.test(info.content.trim()));
}

function isInlineCancelEligible(offer: UnisportOffer) {
  return hasOnlyFreeCancellationTerms(offer) || isInlineDailyCancel(offer);
}

const cancelFeeMention = /\b(?:fee|fees|cost|costs|charge|charges|penalty|kosten|gebühr|gebühren|stornokosten|stornogebühr|annullationskosten|abmeldekosten|abmeldegebühr|chf|fr\.?)\b/i;

function isGenericCancelConfirmation(text: string) {
  const cleanText = text.trim();
  if (!cleanText || cleanText.length > 240 || cancelFeeMention.test(cleanText)) return false;
  return /(?:abmelden|stornieren|zurückziehen|cancel|unregister|unsubscribe|withdraw)/i.test(cleanText);
}

/** One mounted instance owns its form draft and exact account/occurrence receipt. */
export function UnisportBooking({ credential, scope, affiliation, offerId, begin, kind = 'auto', quick = false, onChanged, onBookingClosed, onDialogOpenChange, onInlineResult, cardAction, offer }: Props) {
  const language = useLanguage();
  const prefix = useId();
  const [operation, setOperation] = useState<Operation | null>(null);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [filenames, setFilenames] = useState<Record<string, string>>({});
  const [accepted, setAccepted] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [errorTone, setErrorTone] = useState<'error' | 'warning'>('error');
  const [needsCheck, setNeedsCheck] = useState(false);
  const [inlineCancel, setInlineCancel] = useState<'waiting' | 'armed' | null>(null);
  const armDelay = useRef(500);
  const pending = useRef(false), alive = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const applyKey = 'betterilias_unisport_booking:' + JSON.stringify([scope, affiliation, offerId, begin]);
  const cancelKey = 'betterilias_unisport_booking:' + JSON.stringify([scope, affiliation, offerId, begin, 'cancel']);
  const key = kind === 'cancel' ? cancelKey : applyKey;
  const [receipt, setReceipt] = useState(() => {
    try { return sessionStorage.getItem(key); } catch { return null; }
  });
  const request = (path: string, method = 'GET', body?: unknown) =>
    unisportFetch<Operation>(path, credential, method, body, undefined, scope, affiliation);
  useNavigationGuard({ isDirty: Object.keys(answers).length > 0 && operation?.phase === 'form', isPending: busy });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (inlineCancel === 'waiting') {
      const timer = window.setTimeout(() => setInlineCancel('armed'), armDelay.current);
      return () => window.clearTimeout(timer);
    }
    if (inlineCancel === 'armed') {
      const timer = window.setTimeout(() => {
        setInlineCancel(null);
        setOperation(null);
        setReceipt(null);
        try { sessionStorage.removeItem(key); } catch { /* ignore */ }
      }, 5000);
      return () => window.clearTimeout(timer);
    }
  }, [inlineCancel, key]);
  const prevOpen = useRef(false);
  useEffect(() => {
    if (prevOpen.current !== open) {
      prevOpen.current = open;
      onDialogOpenChange?.(open);
    }
  }, [open, onDialogOpenChange]);
  useEffect(() => {
    if (!open || !operation) return;
    const heading = dialog.current?.querySelector('h2');
    if (heading) { heading.tabIndex = -1; heading.focus(); }
  }, [operation?.phase, open]);

  function receive(next: Operation) {
    setOperation(next); setReceipt(next.intent); setNeedsCheck(false);
    try {
      sessionStorage.setItem(key, next.intent);
      if (next.phase === 'confirmed') {
        sessionStorage.removeItem(next.kind === 'cancel' ? applyKey : cancelKey);
      }
    } catch { /* The server receipt still prevents replay. */ }
    if (next.phase !== 'ready') {
      clearPrivate();
      window.dispatchEvent(new CustomEvent('unisport-booking-changed', { detail: { scope, affiliation } }));
      onChanged?.();
    }
  }
  async function run(action: () => Promise<Operation>, showWhilePending = true, keepInline?: (next: Operation) => boolean) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(''); setErrorTone('error'); onInlineResult?.(null);
    if (showWhilePending) setOpen(true);
    let showResult = true;
    try {
      const next = await action();
      if (alive.current) {
        receive(next);
        showResult = !keepInline?.(next);
      }
    } catch (failure) {
      if (alive.current) {
        const isConflict = failure instanceof UnisportHttpError && failure.status === 409;
        const message = failure instanceof Error ? failure.message : t('unisport.read_failed');
        const tone = isConflict ? 'warning' : 'error';
        setError(message);
        setErrorTone(tone);
        setNeedsCheck(true);
        if (!showWhilePending && onInlineResult) {
          showResult = false;
          onInlineResult({
            tone,
            message,
            onCheck: isConflict ? () => {
              if (operation?.intent || receipt) checkInline();
              else start();
            } : undefined,
          });
        }
      }
    } finally {
      pending.current = false;
      if (alive.current) { setBusy(false); setOpen(showResult); }
    }
  }
  const check = () => void run(() => request(`/bookings/${operation?.intent || receipt}`));
  const checkInline = () => void run(
    () => request(`/bookings/${operation?.intent || receipt}`),
    false,
    next => {
      if (!onInlineResult) return false;
      if (next.phase === 'confirmed') {
        onInlineResult({
          tone: 'success',
          message: next.kind === 'cancel'
            ? t('unisport.cancellation_confirmed')
            : next.provider_status
              ? `${t('unisport.registration_confirmed')} (${next.provider_status})`
              : t('unisport.registration_confirmed'),
        });
        onBookingClosed?.();
        return true;
      }
      if (next.phase === 'rejected') {
        onInlineResult({
          tone: 'error',
          message: next.cancellation_still_registered
            ? t('unisport.cancellation_still_registered')
            : next.reason || t('unisport.booking_rejected'),
        });
        return true;
      }
      if (next.phase === 'uncertain' || next.phase === 'dispatched') {
        onInlineResult({ tone: 'warning', message: t('unisport.booking_uncertain'), onCheck: checkInline });
        return true;
      }
      return false;
    },
  );
  const start = () => {
    if (pending.current || inlineCancel === 'waiting') return;
    if (inlineCancel === 'armed' && operation) {
      const inlineEligible = isInlineCancelEligible(operation.offer);
      setInlineCancel(null);
      void run(async () => {
        const started = await request(`/bookings/${operation.intent}`, 'POST', { step: 'start' });
        if (!alive.current || started.phase !== 'confirmation' ||
            !(inlineEligible || isInlineCancelEligible(started.offer)) ||
            !isGenericCancelConfirmation(started.confirmation)) {
          return started;
        }
        receive(started);
        return request(`/bookings/${started.intent}`, 'POST', { step: 'confirm' });
      }, false, next => {
        if (next.phase === 'confirmed') {
          const message = t('unisport.cancellation_confirmed_named', { title: offer?.title || next.offer.title });
          window.dispatchEvent(new CustomEvent('unisport-cancel-notice', { detail: { message } }));
          onBookingClosed?.();
          return true;
        }
        if (onInlineResult && (next.phase === 'uncertain' || next.phase === 'dispatched')) {
          onInlineResult({ tone: 'warning', message: t('unisport.booking_uncertain'), onCheck: checkInline });
          return true;
        }
        return false;
      });
      return;
    }
    if (operation) {
      if (operation.kind === 'cancel' && ['confirmed', 'dispatched', 'uncertain'].includes(operation.phase)) check();
      else setOpen(true);
      return;
    }
    if (receipt) { check(); return; }
    const startedAt = Date.now();
    void run(async () => {
      const prepared = await request(`/offers/${offerId}/booking`, 'POST', { kind, begin });
      if (!quick || !alive.current || prepared.phase !== 'ready') return prepared;
      // Save the receipt before dispatch so a lost response can be checked
      // without entering another write path.
      receive(prepared);
      return request(`/bookings/${prepared.intent}`, 'POST', { step: 'quick' });
    }, !quick && kind !== 'cancel', next => {
      if (quick && onInlineResult && next.kind === 'apply') {
        if (next.phase === 'confirmed') {
          onInlineResult({
            tone: 'success',
            message: next.provider_status
              ? `${t('unisport.registration_confirmed')} (${next.provider_status})`
              : t('unisport.registration_confirmed'),
          });
          onBookingClosed?.();
          return true;
        }
        if (next.phase === 'rejected') {
          onInlineResult({ tone: 'error', message: next.reason || t('unisport.booking_rejected') });
          return true;
        }
        if (next.phase === 'expired') {
          onInlineResult({ tone: 'warning', message: t('unisport.intent_expired') });
          return true;
        }
        if (next.phase === 'uncertain' || next.phase === 'dispatched') {
          onInlineResult({ tone: 'warning', message: t('unisport.booking_uncertain'), onCheck: checkInline });
          return true;
        }
      }
      if (kind !== 'cancel' || next.kind !== 'cancel' || next.phase !== 'ready' ||
          !isInlineCancelEligible(next.offer)) return false;
      const remaining = Math.max(0, 500 - (Date.now() - startedAt));
      if (remaining === 0) {
        setInlineCancel('armed');
      } else {
        armDelay.current = remaining;
        setInlineCancel('waiting');
      }
      return true;
    });
  };
  const phase = operation?.phase;
  const displayed = operation?.offer ?? offer;
  const title = t((operation?.kind ?? kind) === 'cancel' ? 'unisport.cancel_registration' : 'unisport.registration_title');
  const sport = displayed?.sport || offer?.sport;
  const sportParams = new URLSearchParams({ view: 'unisport', sportView: 'explore', sport: sport ?? '' });
  const semester = new URLSearchParams(location.search).get('semester');
  if (semester) sportParams.set('semester', semester);
  const startTime = instant(operation?.begin ?? begin);
  const endTime = instant(displayed?.end);
  const date = Number.isFinite(startTime) ? new Intl.DateTimeFormat(language === 'de' ? 'de-CH' : 'en-GB', {
    timeZone: 'Europe/Zurich', weekday: 'long', year: 'numeric', month: 'short', day: 'numeric',
  }).format(startTime) : '';
  const time = [sportClock(startTime), endTime > startTime ? sportClock(endTime) : ''].filter(Boolean).join('–');
  const venue = displayed?.location || displayed?.address;
  const officialUrl = displayed?.url || offer?.url;
  const canSubmit = operation && ['ready', 'form', 'confirmation'].includes(operation.phase) && !needsCheck;
  const active = (field: Field): boolean => field.when.every(rule => {
    const parent = operation?.fields.find(item => item.id === rule.id);
    return parent !== undefined && active(parent) && (answers[rule.id] || []).includes(rule.value);
  });
  const set = (id: string, values: string[]) => setAnswers(previous => ({ ...previous, [id]: values }));
  async function file(field: Field, input: HTMLInputElement) {
    const selected = input.files?.[0];
    input.setCustomValidity('');
    setFilenames(previous => ({ ...previous, [field.id]: selected?.name || '' }));
    if (!selected) { set(field.id, []); return; }
    if (selected.size > 1_000_000) { input.setCustomValidity(t('unisport.file_limit')); setError(t('unisport.file_limit')); set(field.id, []); return; }
    setBusy(true); pending.current = true;
    try {
      const bytes = new Uint8Array(await selected.arrayBuffer());
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      if (alive.current) { set(field.id, [btoa(binary)]); setError(''); }
    } catch { input.value = ''; if (alive.current) { set(field.id, []); setError(t('unisport.file_failed')); } }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  function fieldControl(field: Field) {
    const id = prefix + field.id;
    const selected = answers[field.id] || [];
    const title = <>{field.title || t('unisport.additional_field')}{field.required && <span> ({t('unisport.required')})</span>}</>;
    if (field.kind === 'checkBox' || field.kind === 'radioType') return <fieldset key={field.id} className="space-y-1">
      <legend className="text-sm font-semibold">{title}</legend>
      {field.choices.map((choice, index) => <label key={choice.id} className="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg px-1 text-sm">
        <input type={field.kind === 'checkBox' ? 'checkbox' : 'radio'} name={id} value={choice.id}
          className="h-5 w-5 shrink-0 accent-teal-700 focus-visible:outline-2 focus-visible:outline-teal-500"
          required={field.required && (field.kind === 'radioType' || index === 0 && selected.length === 0)}
          checked={selected.includes(choice.id)} onChange={event => set(field.id, field.kind === 'radioType' ? [choice.id]
            : event.target.checked ? [...selected, choice.id] : selected.filter(value => value !== choice.id))} />
        <span className="min-w-0 break-words">{choice.title || choice.id}</span>
      </label>)}
    </fieldset>;
    return <div key={field.id} className="space-y-1">
      <label htmlFor={id} className="block break-words text-sm font-semibold">{title}</label>
      {field.kind === 'dropDown' ? <select id={id} name={id} className={control} value={selected[0] || ''} required={field.required}
        onChange={event => set(field.id, event.target.value ? [event.target.value] : [])}>
        <option value="">{t('unisport.choose_answer')}</option>
        {field.choices.map(choice => <option key={choice.id} value={choice.id}>{choice.title || choice.id}</option>)}
      </select> : field.kind === 'textArea' ? <textarea id={id} name={id} className={control + ' min-h-28 py-3'} rows={4}
        maxLength={8000} required={field.required} value={selected[0] || ''} onChange={event => set(field.id, [event.target.value])} />
        : field.kind === 'fileType' ? <>
          <input id={id} name={id} type="file" className={control + ' py-3'} required={field.required && !selected.length}
            aria-describedby={id + '-hint'} onChange={event => void file(field, event.currentTarget)} />
          <p id={id + '-hint'} className="text-xs text-slate-600 dark:text-slate-400">{t('unisport.file_limit')}</p>
          {selected.length > 0 && <p className="break-words text-sm">{t('unisport.selected_file', { name: filenames[field.id] || '' })}</p>}
        </> : <input id={id} name={id} type={field.kind === 'dateType' ? 'date' : 'text'} className={control}
          autoComplete={field.kind === 'textField' ? profileFields[field.title.trim().toLowerCase()] : undefined}
          maxLength={8000} required={field.required} value={selected[0] || ''} onChange={event => set(field.id, [event.target.value])} />}
    </div>;
  }

  const quickBusy = quick && busy && !open;
  const cancelPreparing = kind === 'cancel' && !operation && busy && !open;
  const inlineConfirming = Boolean(inlineCancel) || cancelPreparing;
  const quickConfirmed = quick && operation?.kind === 'apply' && operation.phase === 'confirmed';
  const actionLabel = quickBusy ? (
    <span className="inline-flex items-baseline whitespace-nowrap">
      {t('unisport.registering')}
      <span className="unisport-registering-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
    </span>
  ) : quickConfirmed ? t('unisport.registered')
    : t(inlineConfirming ? 'unisport.confirm_cancellation' : cardAction ? kind === 'cancel' ? 'unisport.card_cancel' : 'unisport.card_register'
      : kind === 'cancel' ? 'unisport.cancel_registration' : quick ? 'unisport.register_now' : 'unisport.manage_registration');

  const actionButton = (
    <Button variant={inlineConfirming ? 'danger' : cardAction ? 'ghost' : quick ? 'primary' : 'outline'}
      disabled={inlineCancel === 'waiting' || quickBusy || cancelPreparing} aria-busy={quickBusy || cancelPreparing || undefined}
      loading={busy && !open && !quick && !cancelPreparing} onClick={start}
      className={`${cardAction ? 'unisport-register-button w-full !rounded-none' : ''}
        ${kind === 'cancel' ? 'transition-[background-color,border-color,color] duration-200 motion-reduce:transition-none' : ''}
        ${inlineConfirming ? 'relative overflow-hidden whitespace-nowrap !px-2 disabled:!cursor-not-allowed disabled:!opacity-100'
          : kind === 'cancel' ? 'relative !px-7 [&>svg]:absolute [&>svg]:start-1.5'
          : cardAction ? '!px-1' : ''}
        ${quickBusy ? 'disabled:!opacity-100' : ''}
        ${!inlineConfirming && cardAction ? (kind === 'cancel' ? 'text-rose-800 dark:text-rose-300' : 'text-teal-800 dark:text-teal-300') : ''}`}>
      {inlineConfirming && (
        <span aria-hidden="true"
          className="unisport-cancel-progress pointer-events-none absolute inset-0 origin-left bg-rose-900/60 dark:bg-rose-900/65" />
      )}
      <span key={kind === 'cancel' ? (inlineConfirming ? 'confirm' : 'cancel') : undefined}
        className={kind === 'cancel' ? 'unisport-cancel-label relative z-10' : undefined}>{actionLabel}</span>
    </Button>
  );

  return <>
    {actionButton}
    {open && <DialogShell ref={dialog} title={displayed?.title ? `${title} – ${displayed.title}` : title}
      headerMeta={sport && <a href={`?${sportParams}`} className="inline-flex min-h-11 items-center text-sm font-semibold text-teal-800 underline dark:text-teal-300">{sport}</a>}
      footer={(canSubmit || officialUrl) && <div className={`grid items-center gap-2 ${canSubmit && officialUrl ? 'grid-cols-2' : ''}`}>
        {canSubmit && <Button type="submit" form={prefix + '-booking-form'} loading={busy}
          variant={operation.kind === 'cancel' ? 'danger' : 'primary'} className="min-h-12 justify-self-start !px-2 sm:!px-3">
          {t(phase === 'form' ? 'unisport.submit_registration' : operation.kind === 'cancel' ? 'unisport.confirm_cancellation' : 'unisport.register_now')}
        </Button>}
        {officialUrl && <a href={officialUrl} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center justify-self-end gap-1.5 rounded-lg text-right text-sm font-semibold text-teal-800 underline focus-visible:outline-2 focus-visible:outline-teal-500 dark:text-teal-300">
          <span>{t('unisport.official_offer')}</span><ExternalLink size={15} className="shrink-0" aria-hidden="true" />
        </a>}
      </div>}
      closeDisabled={busy} onRequestClose={() => {
        setOpen(false);
        if (operation?.phase === 'confirmed') onBookingClosed?.();
      }} className="unisport-booking-dialog">
      <div className="space-y-4">
        {(date || venue) && <div className="space-y-1 text-sm">
          {date && <p className="flex items-start gap-2 font-semibold"><Clock size={16} className="mt-0.5 shrink-0" aria-hidden="true" /><span>{date}{time && `, ${time}`}</span></p>}
          {venue && <p className="flex items-start gap-2"><MapPin size={16} className="mt-0.5 shrink-0" aria-hidden="true" /><span>{venue}</span></p>}
        </div>}
        {busy && <p role="status">{t('unisport.booking_pending')}</p>}
        {error && (errorTone === 'warning'
          ? <FeedbackBanner tone="warning" message={error} />
          : <ErrorNotice message={error} connectionInline />)}
        {operation && <>
          {phase === 'ready' && <>
            <FeedbackBanner tone="warning" message={t(operation.kind === 'apply' ? 'unisport.booking_terms' : 'unisport.cancel_terms')} />
            {operation.offer.status && <p className="whitespace-pre-wrap text-sm">{operation.offer.status}</p>}
            {operation.offer.infos?.map((info, index) => <div key={index} className="space-y-1 break-words">
              <h3 className="text-sm font-semibold">{info.title}</h3><p className="whitespace-pre-wrap text-sm">{info.content}</p>
            </div>)}
            {operation.offer.important && <p className="whitespace-pre-wrap text-sm">{operation.offer.important}</p>}
            {operation.offer.special && <p className="whitespace-pre-wrap text-sm">{operation.offer.special}</p>}
          </>}
          {phase === 'confirmation' && <FeedbackBanner tone="warning" message={operation.confirmation} />}
          {phase === 'confirmed' && <FeedbackBanner tone="success" message={t(operation.kind === 'apply' ? 'unisport.registration_confirmed' : 'unisport.cancellation_confirmed')} />}
          {operation.provider_status && <p role="status" className="whitespace-pre-wrap text-sm font-semibold">{operation.provider_status}</p>}
          {phase === 'rejected' && <FeedbackBanner tone="error" message={operation.cancellation_still_registered
            ? t('unisport.cancellation_still_registered') : operation.reason || t('unisport.booking_rejected')} />}
          {phase === 'unsupported' && <FeedbackBanner tone="warning" message={t('unisport.unsupported_form')} />}
          {phase === 'expired' && <FeedbackBanner tone="warning" message={t('unisport.intent_expired')} />}
          {(phase === 'uncertain' || phase === 'dispatched' || needsCheck) && <FeedbackBanner tone="warning" message={t('unisport.booking_uncertain')} />}
          {canSubmit && <form id={prefix + '-booking-form'} action={`/api/unisport/bookings/${operation.intent}`} method="post" aria-labelledby={prefix + '-form-title'}
            className="space-y-4" onSubmit={event => {
              event.preventDefault();
              void run(async () => {
                const step = phase === 'form' ? 'answers' : phase === 'confirmation' ? 'confirm' : 'start';
                const next = await request(`/bookings/${operation.intent}`, 'POST', {
                  step,
                  answers: Object.fromEntries(operation.fields.filter(active).map(field => [field.id, answers[field.id] || []])),
                });
                if (step === 'start' && operation.kind === 'cancel' && alive.current &&
                    next.phase === 'confirmation' && isGenericCancelConfirmation(next.confirmation)) {
                  receive(next);
                  return request(`/bookings/${next.intent}`, 'POST', { step: 'confirm' });
                }
                return next;
              });
            }}>
            <h3 id={prefix + '-form-title'} className="font-semibold">{t(phase === 'form' ? 'unisport.additional_details' : 'unisport.confirm_action')}</h3>
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <legend className="sr-only">{t('unisport.additional_details')}</legend>
              {phase === 'form' && operation.fields.filter(active).map(fieldControl)}
              {phase === 'ready' && operation.kind === 'apply' && <label className="flex min-h-12 cursor-pointer items-center gap-3 text-sm">
                <input type="checkbox" name="accept" required checked={accepted} onChange={event => setAccepted(event.target.checked)} className="h-5 w-5 shrink-0 accent-teal-700" />
                <span>{t('unisport.accept_terms')}</span>
              </label>}
            </fieldset>
          </form>}
          {['uncertain', 'dispatched'].includes(operation.phase) || needsCheck ? <Button loading={busy} onClick={check}>{t('unisport.check_booking')}</Button> : null}
          {['rejected', 'expired'].includes(operation.phase) && <Button loading={busy} onClick={() => {
            setAnswers({}); setFilenames({}); setAccepted(false);
            void run(() => request(`/offers/${offerId}/booking`, 'POST', { kind, begin }));
          }}>{t(operation.kind === 'cancel' ? 'unisport.retry_cancellation' : 'unisport.manage_registration')}</Button>}
        </>}
        {!operation && !busy && <Button onClick={() => { if (receipt) check(); else { setNeedsCheck(false); start(); } }}>{t(receipt ? 'unisport.check_booking' : 'Erneut versuchen')}</Button>}
      </div>
    </DialogShell>}
  </>;
}
