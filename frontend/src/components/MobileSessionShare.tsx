import { ErrorNotice } from './ErrorNotice';
import { t, useLanguage } from '../lib/i18n';
import React, { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Copy, Smartphone } from 'lucide-react';
import { api } from '../lib/api';
import { mobileAppUrl, mobileSessionUrl } from '../lib/mobileSession';

const ADDRESS_KEY = 'betterilias_mobile_app_address';

export const MobileSessionShare: React.FC<{ isAuthenticated: boolean }> = ({ isAuthenticated }) => {
  useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const [address, setAddress] = useState(() => {
    try { return localStorage.getItem(ADDRESS_KEY) || `${window.location.origin}${window.location.pathname}`; }
    catch { return `${window.location.origin}${window.location.pathname}`; }
  });
  useEffect(() => {
    if (!sessionId) return;
    const timer = window.setTimeout(() => { setSessionId(null); setExpanded(false); }, 60_000);
    return () => window.clearTimeout(timer);
  }, [sessionId]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!isAuthenticated) { setSessionId(null); setExpanded(false); }
  }, [isAuthenticated]);
  let addressError: string | null = null;
  let shareUrl: string | null = null;
  try {
    mobileAppUrl(address);
    if (sessionId) shareUrl = mobileSessionUrl(address, sessionId);
  } catch (err: any) { addressError = err.message; }
  const showCode = async () => {
    setExpanded(true);
    setLoading(true);
    setError(null);
    try {
      const result = await api.prepareMobileSession();
      if (mounted.current) {
        setSessionId(result.handoff_token);
      }
    } catch (err: any) { if (mounted.current) setError(err.message); }
    finally { if (mounted.current) setLoading(false); }
  };
  const rememberAddress = () => {
    try { localStorage.setItem(ADDRESS_KEY, mobileAppUrl(address).toString()); }
    catch { /* Invalid addresses are explained inline; no credentials are stored here. */ }
  };
  return <section className="space-y-3" aria-label={t("Handy verbinden")}>
    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
      <div className="space-y-0.5 min-w-0">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-slate-100">
          <Smartphone className="h-4 w-4 text-[#0AACA5] shrink-0" aria-hidden="true" />
          <span>{t("Handy verbinden")}</span>
        </div>
        {!isAuthenticated && (
          <p className="text-xs text-slate-500 dark:text-slate-400">{t("Synchronisiere zuerst deine ILIAS-Sitzung am Desktop.")}</p>
        )}
      </div>
      {isAuthenticated && !expanded && (
        <button
          type="button"
          onClick={showCode}
          className="min-h-11 w-full sm:w-auto shrink-0 rounded-xl bg-teal-50 dark:bg-teal-950/40 px-4 py-2 text-xs font-semibold text-teal-800 hover:bg-teal-100 dark:text-teal-200 dark:hover:bg-teal-950/60 transition cursor-pointer"
        >
          {t("QR-Code anzeigen")}
        </button>
      )}
    </div>
    {isAuthenticated && expanded && (
      <div className="space-y-2.5 pt-1">
        <label className="block text-xs font-medium text-slate-700 dark:text-slate-300" htmlFor="mobile-app-address">{t("BetterIlias-Adresse für das Handy")}</label>
        <input id="mobile-app-address" type="url" autoComplete="off" value={address}
          placeholder={t("http://192.168.1.20:5173")} onBlur={rememberAddress}
          onChange={(event) => { setAddress(event.target.value); setCopyState('idle'); }}
          aria-invalid={Boolean(addressError)} aria-describedby="mobile-address-help"
          className="min-h-11 w-full sm:max-w-md rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-base md:text-xs text-slate-900 dark:text-slate-100" />
        <p id="mobile-address-help" className="text-[11px] text-slate-500 dark:text-slate-400">{t("Beide Geräte müssen dieselbe BetterIlias-Installation erreichen. Bei lokaler Nutzung: Desktop im selben WLAN erreichbar halten.")}</p>
        {addressError && <p role="status" className="text-xs text-amber-700 dark:text-amber-300">{addressError}</p>}
        {loading && <p role="status" className="text-xs">{t("Verbindung wird vorbereitet…")}</p>}
        {error && <ErrorNotice message={error} onRetry={showCode} retryDisabled={loading} connectionInline />}
        {shareUrl && <>
          <div className="flex justify-center rounded-xl bg-white p-3 w-fit mx-auto border border-slate-200 dark:border-slate-700">
            <QRCodeSVG value={shareUrl} size={200} level="M" marginSize={2} title={t("QR-Code zum Verbinden mit BetterIlias")} role="img" />
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">{t("auth.handoff_hint")}</p>
          <p className="text-xs text-slate-600 dark:text-slate-300">{t("Mit der Handykamera scannen und den Link öffnen. Eine Erweiterung auf dem Handy ist nicht nötig.")}</p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">{t("Der Code gewährt Zugriff auf deine aktuelle ILIAS-Sitzung. Nur selbst scannen. Beide Geräte teilen dieselbe Sitzung; nach deren Ablauf am Desktop erneut synchronisieren.")}</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={async () => {
              try { await navigator.clipboard.writeText(shareUrl); rememberAddress(); setCopyState('copied'); }
              catch { setCopyState('error'); }
            }} className="min-h-11 inline-flex items-center justify-center gap-2 w-full sm:w-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-700 transition cursor-pointer"><Copy className="h-3.5 w-3.5" />{t("Verbindungslink kopieren")}</button>
            <span role="status" className="text-[11px] text-slate-500">{copyState === 'copied' ? t("Link kopiert.") : copyState === 'error' ? t("Kopieren ist hier nicht verfügbar. Scanne stattdessen den QR-Code.") : ''}</span>
          </div>
        </>}
      </div>
    )}
  </section>;
};
