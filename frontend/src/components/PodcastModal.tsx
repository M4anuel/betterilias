import { useConnectionRetry } from '../lib/connection';
import { ErrorNotice } from './ErrorNotice';
import { getLocale, t, useLanguage } from '../lib/i18n';
import React, { useEffect, useId, useState } from 'react';
import {
  Play,
  Calendar,
  User,
  MapPin,
  RefreshCw,
  Radio,
  CheckCircle2,
  Clock,
  Search,
  ArrowDown,
  Columns2,
  List,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { PodcastEpisode, PodcastSeriesResponse } from '../types';
import { api } from '../lib/api';
import { cache } from '../lib/cache';
import { PodcastPlayer } from './PodcastPlayer';
import {
  readLastPodcast, readPodcastView, readRecordingSort, RecordingSort,
  writeLastPodcast, writePodcastView, writeRecordingSort,
} from '../lib/playerPreferences';
import { sortRecordings } from '../lib/recordingSort';
import { readVideoProgress } from '../lib/videoProgress';
import { CUSTOMIZATION_CHANGED_EVENT, CUSTOMIZATIONS_SYNCED_EVENT } from '../lib/syncEvents';
import { DialogShell } from './ui/DialogShell';
import { IconButton } from './ui/Button';

interface PodcastModalProps {
  refId: string;
  title: string;
  courseTitle: string;
  onClose: () => void;
  onNewPodcastFound?: (newEpisodesCount: number, firstEpisodeTitle: string) => void;
}

function podcastCardDetails(episode: PodcastEpisode, courseTitle: string) {
  const scheduled = /^(?:FS|HS)\d{4}:\s*(.+?)\s*[-\u2013]\s*(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/i.exec(episode.title);
  const date = scheduled ? new Date(`${scheduled[2]}T${scheduled[3]}:00Z`) : new Date(episode.recorded_at || '');
  const valid = Number.isFinite(date.getTime());
  const regular = Boolean(scheduled && valid && episode.status === 'available');
  const title = regular ? t('recordings.lecture', { course: courseTitle || scheduled?.[1] || episode.title }) : episode.title;
  if (!valid) return { title, date: episode.date };

  const formatter = new Intl.DateTimeFormat(getLocale(), {
    timeZone: scheduled ? 'UTC' : 'Europe/Zurich',
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  const month = parts.month.replace(/\.$/, '').replace(/^Sept$/, 'Sep');
  return { title, date: `${parts.day}. ${month} ${parts.year}, ${parts.hour}:${parts.minute}` };
}

export const PodcastModal: React.FC<PodcastModalProps> = ({
  refId,
  title,
  courseTitle,
  onClose,
  onNewPodcastFound,
}) => {
  useLanguage();
  const playerHeadingId = useId();
  const sidebarId = useId();
  const dateHintId = useId();
  const [scope] = useState(() => cache.getSessionId());
  const [view, setView] = useState(() => readPodcastView(scope));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [selectedId, setSelectedId] = useState(() => readLastPodcast(scope, refId));
  const [listEpisode, setListEpisode] = useState<PodcastEpisode | null>(null);
  const [, refreshProgress] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [series, setSeries] = useState<PodcastSeriesResponse | null>(null);
  const [filter, setFilter] = useState<'available' | 'scheduled' | 'all'>('available');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState(() => readRecordingSort(scope));
  const changeSort = (next: RecordingSort) => { setSort(next); writeRecordingSort(scope, next); };
  const split = view === 'split';
  const selectView = () => {
    const next = split ? 'list' : 'split';
    setView(next);
    if (next === 'split') setSidebarOpen(true);
    writePodcastView(scope, next);
  };

  const fetchPodcasts = async () => {
    // 1. Check cache for 0ms instant display
    const cached = cache.getCachedPodcasts(refId);
    if (cached) {
      setSeries(cached);
      setLoading(false);
      if (cached.recorded_count > 0) {
        setFilter('available');
      } else {
        setFilter('all');
      }
    } else {
      setLoading(true);
    }

    setError(null);
    const request = cache.getRequestScope();

    // 2. Background revalidation
    try {
      const freshData = await api.getPodcasts(refId);
      if (request.key !== cache.getRequestScope().key) return;

      // Change detection: compare cached vs fresh
      if (cached && onNewPodcastFound) {
        const cachedIds = new Set(cached.episodes.map((e: PodcastEpisode) => e.id));
        const newEpisodes = freshData.episodes.filter((e) => !cachedIds.has(e.id));
        if (newEpisodes.length > 0) {
          onNewPodcastFound(newEpisodes.length, newEpisodes[0].title);
        }
      }

      cache.setCachedPodcasts(refId, freshData);
      setSeries(freshData);
      if (!cached && !freshData.recorded_count) setFilter('all');
    } catch (err: any) {
      console.error('Failed to load podcasts:', err);
      if (!cached) {
        setError(err.message || t("Podcasts konnten nicht geladen werden."));
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPodcasts();
  }, [refId]);

  useEffect(() => {
    const update = () => refreshProgress(value => value + 1);
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<{ key: string }>).detail?.key.startsWith('betterilias_video_progress_sync_')) update();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key?.startsWith('betterilias_video_progress_')) update();
    };
    window.addEventListener(CUSTOMIZATION_CHANGED_EVENT, onChanged);
    window.addEventListener(CUSTOMIZATIONS_SYNCED_EVENT, update);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CUSTOMIZATION_CHANGED_EVENT, onChanged);
      window.removeEventListener(CUSTOMIZATIONS_SYNCED_EVENT, update);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const episodes = series?.episodes || [];
  const selected = episodes.find(ep => ep.id === selectedId && ep.status === 'available' && ep.stream_url);
  const selectedDetails = selected && podcastCardDetails(selected, courseTitle);
  const rememberPlayback = (id: string, playbackScope: string | null) => {
    writeLastPodcast(playbackScope, refId, id);
    setSelectedId(id);
  };
  const filteredEpisodes = sortRecordings(episodes.filter((ep) => {
    if (filter === 'available' && ep.status !== 'available') return false;
    if (filter === 'scheduled' && ep.status !== 'scheduled') return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      const matchTitle = ep.title.toLowerCase().includes(q);
      const matchPresenter = ep.presenter?.toLowerCase().includes(q);
      const matchLoc = ep.location?.toLowerCase().includes(q);
      const matchDate = ep.date?.toLowerCase().includes(q);
      return matchTitle || matchPresenter || matchLoc || matchDate;
    }
    return true;
  }), sort, getLocale());

  useConnectionRetry(() => { if (error) void fetchPodcasts(); });

  const sidebar = (
      <section id={sidebarId} hidden={split && !sidebarOpen} role="region" aria-label={t('Opencast Vorlesungsaufzeichnungen')}
        tabIndex={0} className="podcast-sidebar min-w-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)]">
        {/* Filter bar & Stats */}
        {series && (
          <div className={`border-b border-slate-100 bg-white p-3 dark:border-slate-800 dark:bg-slate-900 flex flex-col justify-between gap-2 ${split ? '' : 'sm:flex-row sm:items-center'}`}>
            <div className="flex max-w-full flex-wrap items-center gap-1.5 bg-slate-100/80 dark:bg-slate-800 p-1 rounded-xl self-start">
              <button
                onClick={() => setFilter('available')}
                className={`flex min-h-11 items-center gap-1.5 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  filter === 'available'
                    ? 'bg-white dark:bg-slate-700 text-emerald-700 dark:text-emerald-300 shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {!split && <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />}
                <span>{t("Aufnahmen (")}{series.recorded_count})</span>
              </button>

              <button
                onClick={() => setFilter('scheduled')}
                className={`flex min-h-11 items-center gap-1.5 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  filter === 'scheduled'
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {!split && <Clock className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />}
                <span>{t("Geplant (")}{series.scheduled_count})</span>
              </button>

              <button
                onClick={() => setFilter('all')}
                className={`flex min-h-11 items-center gap-1.5 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  filter === 'all'
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-2xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <span>{t("Alle (")}{series.total_episodes})</span>
              </button>
            </div>

            {/* Quick search input */}
            <div className={`relative w-full ${split ? '' : 'sm:w-56'}`}>
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-400 dark:text-slate-500" />
              <input
                type="text"
                aria-label={t("Episode suchen...")}
                placeholder={t("Episode suchen...")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="min-h-11 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800 pl-8 pr-3 py-1.5 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:bg-white dark:focus:bg-slate-800 focus:outline-hidden focus:ring-1 focus:ring-[var(--accent)] transition"
              />
            </div>
          </div>
        )}

        {series && <div role="group" aria-label={t('recordings.sort_by')} className="flex items-center justify-end gap-1.5 border-b border-slate-100 bg-white px-4 py-1 dark:border-slate-800 dark:bg-slate-900">
          <button type="button" role="switch" aria-label={t('recordings.sort_by')} aria-checked={sort.field === 'date'} aria-describedby={dateHintId}
            onClick={() => changeSort({ ...sort, field: sort.field === 'date' ? 'title' : 'date' })}
            className="flex min-h-11 items-center gap-2 rounded-lg px-1 text-xs text-slate-600 focus-visible:outline-2 focus-visible:outline-[var(--accent)] dark:text-slate-300">
            <span aria-hidden="true" className={sort.field === 'date' ? 'font-bold text-slate-900 dark:text-white' : undefined}>{t('recordings.upload_date')}</span>
            <span aria-hidden="true" className={`relative h-6 w-10 shrink-0 rounded-full ${sort.field === 'date' ? 'bg-[var(--accent)]' : 'bg-slate-500 dark:bg-slate-600'}`}>
              <span className={`absolute top-1 size-4 rounded-full bg-white shadow-sm transition-[left] motion-reduce:transition-none ${sort.field === 'date' ? 'left-1' : 'left-5'}`} />
            </span>
            <span aria-hidden="true" className={sort.field === 'title' ? 'font-bold text-slate-900 dark:text-white' : undefined}>{t('recordings.title')}</span>
          </button>
          <button type="button" aria-label={t('recordings.direction')} aria-pressed={sort.direction === 'asc'} title={t(sort.direction === 'asc' ? 'recordings.ascending' : 'recordings.descending')}
            onClick={() => changeSort({ ...sort, direction: sort.direction === 'asc' ? 'desc' : 'asc' })}
            className="flex h-11 w-11 items-center justify-center rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 focus-visible:outline-2 focus-visible:outline-[var(--accent)] dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700">
            <ArrowDown aria-hidden="true" className={`h-4 w-4 transition-transform motion-reduce:transition-none ${sort.direction === 'asc' ? 'rotate-180' : ''}`} />
            <span className="sr-only">{t(sort.direction === 'asc' ? 'recordings.ascending' : 'recordings.descending')}</span>
          </button>
          <span id={dateHintId} className="sr-only">{t('recordings.sort_switch_hint')} {t('recordings.date_hint')}</span>
        </div>}

        {/* Modal Body */}
        <div className={`space-y-2 bg-slate-50/50 p-3 dark:bg-slate-900/50 ${split ? '' : 'sm:p-5'}`}>
          {loading && (
            <div className="flex h-56 flex-col items-center justify-center gap-3 text-slate-400 dark:text-slate-500">
              <RefreshCw className="h-6 w-6 animate-spin text-sky-500" />
              <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                {t("Lade Aufnahmen und synchronisiere Seiten...")}
              </p>
            </div>
          )}

          {error && <ErrorNotice message={error} onRetry={fetchPodcasts} connectionInline />}

          {!loading && !error && filteredEpisodes.length === 0 && (
            <div className="flex h-44 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-center">
              <Radio className="h-6 w-6 text-slate-300 dark:text-slate-600 mb-1" />
              <p className="text-xs font-bold text-slate-700 dark:text-slate-300">{t("Keine Episoden in dieser Auswahl")}</p>
              <p className="text-[11px] text-slate-400 dark:text-slate-500">
                {filter === 'available'
                  ? t("Noch keine fertigen Aufnahmen vorhanden.")
                  : t("Keine passenden Termine gefunden.")}
              </p>
            </div>
          )}

          {!loading &&
            !error &&
            filteredEpisodes.map((ep) => {
              const isRecorded = ep.status === 'available';
              const playable = Boolean(isRecorded && ep.stream_url);
              const card = split ? podcastCardDetails(ep, courseTitle) : null;
              const progress = ep.stream_url ? readVideoProgress(ep.stream_url, scope) : null;
              const hasProgress = Boolean(progress && (progress.completed || (progress.duration && progress.duration > 0 && progress.position > 0)));
              const progressPercent = progress?.completed
                ? 100
                : (progress && progress.duration && progress.duration > 0)
                  ? Math.min(100, Math.max(0, Math.round((progress.position / progress.duration) * 100)))
                  : 0;

              return (
                <div
                  key={ep.id}
                  data-recording-id={ep.id}
                  className={`group relative flex gap-3 rounded-xl border bg-white p-3 shadow-2xs transition dark:bg-slate-900 ${
                    split ? 'items-start' : 'flex-col justify-between sm:flex-row sm:items-center'
                  } ${selected?.id === ep.id && split ? 'ring-1 ring-[var(--accent)]' : ''} ${
                    isRecorded
                      ? 'border-slate-200 dark:border-slate-800 hover:border-sky-300 dark:hover:border-sky-700'
                      : 'border-slate-200/80 dark:border-slate-800/80 bg-slate-50/40 dark:bg-slate-900/40 opacity-80 hover:opacity-100'
                  }`}
                >
                  {/* Left: Thumbnail preview with play button & progress bar */}
                  <div className={`relative aspect-video shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-800 dark:border-slate-700 ${split ? 'w-20' : 'w-full sm:w-44 md:w-48'}`}>
                    {ep.preview_image ? (
                      <img
                        src={ep.preview_image}
                        alt=""
                        loading="lazy"
                        className="w-full h-full object-cover transition group-hover:scale-105"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-slate-800 to-slate-900 text-slate-500">
                        <Radio className="h-8 w-8 opacity-40" />
                      </div>
                    )}

                    {split && progress?.completed && <CheckCircle2 aria-hidden="true" className="absolute right-1 top-1 size-4 rounded-full bg-slate-900 text-white" />}

                    {playable && split ? (
                      <span aria-hidden="true" className="pointer-events-none absolute inset-0 grid place-items-center bg-black/30 group-hover:bg-black/45">
                        <span className="grid size-8 place-items-center rounded-full bg-[var(--accent)] text-white shadow-sm">
                          <Play className="ml-0.5 size-4 fill-current" />
                        </span>
                      </span>
                    ) : playable ? (
                      <button
                        type="button"
                        onClick={() => setListEpisode(ep)}
                        aria-label={t('recordings.play')}
                        title={t('recordings.play')}
                        className="absolute inset-0 flex items-center justify-center bg-black/30 group-hover:bg-black/45 focus-visible:bg-black/50 transition cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      >
                        <span
                          style={{ backgroundColor: 'var(--accent, #0AACA5)' }}
                          className="flex h-11 w-11 items-center justify-center rounded-full text-white shadow-lg transform group-hover:scale-110 group-active:scale-95 transition"
                        >
                          <Play className="h-5 w-5 fill-white translate-x-0.5" />
                        </span>
                      </button>
                    ) : (
                      <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                        <span className="rounded-md bg-black/60 px-2 py-1 text-[10px] font-semibold text-white/90">
                          {t("Wird aufgezeichnet")}
                        </span>
                      </div>
                    )}

                    {/* Progress bar overlay at bottom of preview */}
                    {isRecorded && hasProgress && (
                      <div
                        role="progressbar"
                        aria-valuenow={progressPercent}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={progress?.completed ? t('recordings.watched') : t('recordings.progress', { percent: progressPercent })}
                        className="absolute bottom-0 inset-x-0 h-1.5 bg-black/60 overflow-hidden"
                      >
                        <div
                          className="h-full bg-[var(--accent)] transition-[width] duration-200 motion-reduce:transition-none"
                          style={{ width: `${progressPercent}%` }}
                        />
                      </div>
                    )}
                  </div>

                  {card ? (
                    <div className="min-w-0 flex-1 space-y-1">
                      <h3 className="break-words text-sm font-bold leading-snug">{card.title}</h3>
                      {ep.presenter && <p className="flex flex-wrap gap-x-2 text-xs text-slate-600 dark:text-slate-300">
                        {ep.presenter.split(/\s*[,;\n]\s*/).filter(Boolean).map((name, index) => (
                          <span key={index} className="max-w-full break-words">{name}</span>
                        ))}
                      </p>}
                      {card.date && <p className="text-xs tabular-nums text-slate-600 dark:text-slate-400">{card.date}</p>}
                      {playable && <button type="button"
                        aria-label={t('recordings.play_named', { title: [card.title, card.date].filter(Boolean).join(', ') })}
                        aria-current={selected?.id === ep.id || undefined}
                        onClick={() => setSelectedId(ep.id)}
                        className="absolute inset-0 cursor-pointer rounded-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)]" />}
                    </div>
                  ) : (
                  <div className="min-w-0 space-y-1.5 flex-1">
                    <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100 leading-snug">
                      {ep.title}
                    </h4>
                    <div className="flex items-center gap-2 flex-wrap">
                      {isRecorded ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          {t("Aufnahme bereit")}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                          <Clock className="h-3 w-3 text-slate-400" />
                          {t("Zukünftiger Termin")}
                        </span>
                      )}

                      {ep.date && (
                        <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 flex items-center gap-1">
                          <Calendar className="h-3 w-3 text-slate-400" />
                          {ep.date}
                        </span>
                      )}
                      {ep.uploaded_date && <span className="text-[11px] text-slate-500 dark:text-slate-400">{t('recordings.uploaded', { date: ep.uploaded_date })}</span>}
                      {isRecorded && hasProgress && (
                        <span
                          style={{ color: progress?.completed ? undefined : 'var(--accent, #0AACA5)' }}
                          className={`text-[11px] font-medium flex items-center gap-1 ${progress?.completed ? 'text-emerald-600 dark:text-emerald-400' : ''}`}
                        >
                          {progress?.completed ? t('recordings.watched') : t('recordings.progress', { percent: progressPercent })}
                        </span>
                      )}
                    </div>

                    {(ep.presenter || ep.location) && (
                      <div className="flex items-center gap-4 text-[11px] text-slate-500 dark:text-slate-400 flex-wrap">
                        {ep.presenter && (
                          <span className="flex items-center gap-1">
                            <User className="h-3 w-3 text-slate-400" />
                            {ep.presenter}
                          </span>
                        )}
                        {ep.location && (
                          <span className="flex items-center gap-1">
                            <MapPin className="h-3 w-3 text-slate-400" />
                            {ep.location}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  )}
                </div>
              );
            })}
        </div>

      </section>
  );

  return (
    <DialogShell title={series?.title || title} onRequestClose={onClose} dismissOnBackdrop size="large"
      className={`podcast-series-dialog ${split ? 'podcast-series-split' : 'podcast-series-list'}`}
      bodyClassName="podcast-series-body !p-0"
      headerActions={<div className="flex shrink-0 items-center gap-1">
        {split && <IconButton variant="ghost" label={t(sidebarOpen ? 'recordings.hide_sidebar' : 'recordings.show_sidebar')}
          aria-expanded={sidebarOpen} aria-controls={sidebarId} onClick={() => setSidebarOpen(open => !open)}>
          {sidebarOpen ? <PanelLeftClose size={20} aria-hidden="true" /> : <PanelLeftOpen size={20} aria-hidden="true" />}
        </IconButton>}
        <IconButton variant="ghost" label={t(split ? 'recordings.list_view' : 'recordings.split_view')} onClick={selectView}>
          {split ? <List size={20} aria-hidden="true" /> : <Columns2 size={20} aria-hidden="true" />}
        </IconButton>
      </div>}>
      {sidebar}
      {split && <section aria-labelledby={playerHeadingId} className="podcast-player-pane">
        <h3 id={playerHeadingId} className="mb-2 truncate text-sm font-semibold" title={selectedDetails?.title}>
          {selectedDetails?.title || t('recordings.player')}
        </h3>
        {selected?.stream_url ? (
          <PodcastPlayer key={selected.id} url={selected.stream_url} title={selected.title}
            onPlaybackStarted={playbackScope => rememberPlayback(selected.id, playbackScope)} />
        ) : (
          <div className="player-stage grid place-content-center justify-items-center gap-3 bg-slate-100 p-4 text-center dark:bg-slate-950">
            <Play aria-hidden="true" className="size-8 text-slate-500 dark:text-slate-400" />
            <p className="text-sm font-semibold">{t('recordings.no_selection')}</p>
          </div>
        )}
      </section>}
      {!split && listEpisode?.stream_url && (
        <PodcastPlayer key={listEpisode.id} url={listEpisode.stream_url} title={listEpisode.title}
          onClose={() => setListEpisode(null)} onPlaybackStarted={playbackScope => rememberPlayback(listEpisode.id, playbackScope)} />
      )}
    </DialogShell>
  );
}
