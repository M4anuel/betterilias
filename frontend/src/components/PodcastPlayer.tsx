import { ErrorNotice } from './ErrorNotice';
import { useConnectionRetry } from '../lib/connection';
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Captions, LoaderCircle, Maximize, Minimize, Pause, Play, Settings2, X } from 'lucide-react';
import { api } from '../lib/api';
import { t, useLanguage } from '../lib/i18n';
import { VideoStreamInfo } from '../types';
import { cache } from '../lib/cache';
import { useMediaQuery } from '../lib/useMediaQuery';
import { mergeWatchedRanges, readVideoProgress, watchedFraction, WATCHED_THRESHOLD, writeVideoProgress } from '../lib/videoProgress';
import { PlayerPreferences, preferredRendition, readPlayerPreferences, writePlayerPreferences } from '../lib/playerPreferences';

const timestamp = (time: number) => {
  const seconds = Math.max(0, Math.floor(time));
  return `${Math.floor(seconds / 3600) ? `${Math.floor(seconds / 3600)}:` : ''}${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};
const buttonStyle = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-slate-800';
const overlayButton = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-white hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-white';
const playerLayouts = ['inset', 'split', 'slides'] as const;
const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
export const PODCAST_PHONE_QUERY = '(max-width: 767px), (orientation: landscape) and (max-height: 540px) and (pointer: coarse)';

function LayoutIcon({ mode }: { mode: 'inset' | 'split' | 'slides' }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-5 w-5" aria-hidden="true">
    {mode === 'split' ? <><rect x="2" y="5" width="9" height="14" rx="1" /><rect x="13" y="5" width="9" height="14" rx="1" /></>
      : <><rect x="3" y="5" width="18" height="14" rx="1.5" />{mode === 'inset' && <rect x="13" y="5" width="8" height="6" rx="1" fill="currentColor" />}</>}
  </svg>;
}

function SpeakerIcon({ volume, muted }: { volume: number; muted: boolean }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true">
    <path d="M11 5 6 9H3v6h3l5 4Z" />
    {muted ? <path data-volume-muted d="m16 9 6 6m0-6-6 6" /> : <>
      <path data-volume-wave="inner" opacity={volume > .15 ? 1 : .3} d="M15 8a5 5 0 0 1 0 8" />
      <path data-volume-wave="outer" opacity={volume > .5 ? 1 : .3} d="M18 5a9 9 0 0 1 0 14" />
    </>}
  </svg>;
}

function PlayerClock({ time = 0, duration = 0 }: { time?: number; duration?: number }) {
  return <span className="pointer-events-none absolute left-2 top-0 text-[10px] tabular-nums text-white">
    {timestamp(time)} / {duration > 0 && Number.isFinite(duration) ? timestamp(duration) : '--:--'}
  </span>;
}

function PlayerLoading({ media = false }: { media?: boolean }) {
  const [announce, setAnnounce] = useState(false);
  useEffect(() => { setAnnounce(true); }, []);
  return <>
    <div data-media-skeleton={media || undefined} aria-hidden="true" aria-busy="true"
      className="pointer-events-none absolute inset-0 z-10 grid place-items-center overflow-hidden rounded-xl bg-slate-200 pt-14 pb-28 dark:bg-slate-900">
      <div className="absolute inset-0 bg-white/50 motion-safe:animate-pulse dark:bg-slate-700/60" />
      <LoaderCircle className="relative size-8 text-slate-700 motion-safe:animate-spin dark:text-slate-200" />
    </div>
    <span role="status" className="sr-only">{announce ? t('player.loading') : ''}</span>
  </>;
}

function PlayerSkeleton({ phone, mini }: { phone: boolean; mini: boolean }) {
  const [preferences] = useState(() => readPlayerPreferences(cache.getSessionId()));
  return <div className="player-stage" data-player-skeleton data-phone={phone || undefined} data-mini-player={mini || undefined}>
    <PlayerLoading />
    <div className="player-top-controls" inert aria-hidden="true">
      {playerLayouts.map(mode => <span key={mode} className={`player-layout-control ${overlayButton} ${preferences.layout === mode ? 'bg-white/20' : ''}`}><LayoutIcon mode={mode} /></span>)}
      <span className={`player-layout-control ${overlayButton}`}><ArrowLeftRight className="size-5" /></span>
      <span className="flex-1" />
      <span className={overlayButton}><Captions className="size-5" /></span>
      <span className={overlayButton}><Settings2 className="size-5" /></span>
    </div>
    <div className="player-overlay" inert aria-hidden="true">
      <div className="player-timeline">
        <PlayerClock />
        <div className="player-timeline-track" />
        <input type="range" value={0} disabled className="player-seek" />
      </div>
      <div className="player-toolbar">
        <span className={overlayButton}><Play className="size-5" /></span>
        {!phone && <><span className={overlayButton}><SpeakerIcon volume={preferences.volume} muted={preferences.muted || preferences.volume === 0} /></span>
        <div className="player-volume">
          <span className="player-volume-bar bg-white/30" />
          <input type="range" min={0} max={1} step={0.05} value={preferences.muted ? 0 : preferences.volume} disabled className="player-volume-range" />
        </div></>}
        <select disabled value={preferences.rate} className="player-speed">
          {playbackRates.map(value => <option key={value} value={value}>{value}×</option>)}
        </select>
        <span className="player-toolbar-spacer" />
        <span className={overlayButton}><Maximize className="size-4" /></span>
      </div>
    </div>
  </div>;
}

type PodcastPlayerProps = { url: string; title: string; details?: React.ReactNode; miniPlayer?: boolean; onClose?: () => void; onPlaybackStarted?: (scope: string | null) => void };

export function PodcastPlayer({ url, title, details, miniPlayer = false, onClose, onPlaybackStarted }: PodcastPlayerProps) {
  useLanguage();
  const phone = useMediaQuery(PODCAST_PHONE_QUERY);
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<VideoStreamInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useConnectionRetry(() => { if (error) setRevision(value => value + 1); });
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => { element.close(); previous?.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => {
    let active = true;
    setData(null); setError(null);
    api.getVideoStream(url).then(result => {
      if (active) { if (result.streams?.length) setData(result); else setError(t('player.resolve_failed')); }
    }).catch(error => { if (active) setError(error.message || t('player.resolve_failed')); });
    return () => { active = false; };
  }, [url, revision]);
  const content = error ? <ErrorNotice message={error} onRetry={() => setRevision(value => value + 1)} connectionInline /> : !data ? <PlayerSkeleton phone={phone} mini={miniPlayer} />
    : <SynchronizedPlayer key={`${cache.getSessionId()}_${url}_${revision}`} data={data} sourceUrl={url} inline={!onClose}
      phone={phone} miniPlayer={miniPlayer} onPlaybackStarted={onPlaybackStarted} onRetry={() => setRevision(value => value + 1)} />;

  if (!onClose) return content;

  return <dialog ref={dialog} aria-label={title} className="podcast-player-dialog rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl backdrop:bg-slate-950/80 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
    onCancel={event => {
      event.preventDefault();
      event.stopPropagation();
      if (document.fullscreenElement) { void document.exitFullscreen(); } else onClose();
    }}
    onKeyDown={event => event.stopPropagation()}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="podcast-player-header sticky top-0 z-20 flex items-center justify-between gap-3 border-b border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-950">
      <h2 className="min-w-0 break-words text-base font-bold sm:text-lg" title={data?.title || title}>{data?.title || title}</h2>
      <button type="button" aria-label={t('Schliessen')} onClick={onClose} className={`${buttonStyle} w-11 shrink-0 !px-0`}><X className="h-5 w-5" /></button>
    </div>
    <div className="podcast-player-body space-y-4 p-3 sm:p-5">{content}{details}</div>
  </dialog>;
}

function SynchronizedPlayer({ data, sourceUrl, inline, phone, miniPlayer, onPlaybackStarted, onRetry }: {
  data: VideoStreamInfo; sourceUrl: string; inline: boolean; phone: boolean; miniPlayer: boolean;
  onPlaybackStarted?: (scope: string | null) => void; onRetry: () => void;
}) {
  const [progressScope] = useState(() => cache.getSessionId());
  const [savedPreferences] = useState(() => readPlayerPreferences(progressScope));
  const preferences = useRef(savedPreferences);
  const remember = (patch: Partial<PlayerPreferences>) => {
    preferences.current = { ...preferences.current, ...patch };
    writePlayerPreferences(progressScope, preferences.current);
  };
  const [savedProgress] = useState(() => readVideoProgress(sourceUrl, progressScope));
  const initialPosition = savedProgress?.completed ? 0 : savedProgress?.position || 0;
  const audioStream = data.streams.find(stream => stream.main_audio) || data.streams[0];
  const slidesStream = data.streams.find(stream => stream !== audioStream && stream.content === 'presentation')
    || data.streams.find(stream => stream !== audioStream);
  const [audioQuality, setAudioQuality] = useState(() => preferredRendition(audioStream.renditions, savedPreferences.audioHeight, Math.max(0, audioStream.renditions.findIndex(source => source.height === 720))));
  const [slidesQuality, setSlidesQuality] = useState(() => preferredRendition(slidesStream?.renditions || [], savedPreferences.slidesHeight, (slidesStream?.renditions.length || 1) - 1));
  const [layout, setLayout] = useState(savedPreferences.layout);
  const [swapped, setSwapped] = useState(savedPreferences.swapped);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [time, setTime] = useState(initialPosition);
  const [duration, setDuration] = useState(data.duration || 0);
  const [rate, setRate] = useState(savedPreferences.rate);
  const [volume, setVolume] = useState(savedPreferences.volume);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pointerInside, setPointerInside] = useState(false);
  const [muted, setMuted] = useState(savedPreferences.muted);
  const [captionsEnabled, setCaptionsEnabled] = useState(savedPreferences.captions);
  const [captionIndex, setCaptionIndex] = useState(() => Math.max(0, data.captions?.findIndex(item => item.language === savedPreferences.captionLanguage) ?? 0));
  const [captionText, setCaptionText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'play' | 'pause'; id: number } | null>(null);
  const feedbackId = useRef(0);
  const mutedRef = useRef(savedPreferences.muted);
  const lastVolume = useRef(savedPreferences.volume || 1);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const mini = miniPlayer && !fullscreen && !expanded;
  const [mediaReady, setMediaReady] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [controlsFocused, setControlsFocused] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [previewTime, setPreviewTime] = useState<number | null>(null);
  const activity = useRef(Date.now());
  const lastInput = useRef<'pointer' | 'keyboard'>('pointer');
  const dragging = useRef(false);
  const canvasPress = useRef<{ id: number; x: number; y: number } | null>(null);
  const ignoreCanvasClick = useRef(false);
  const audio = useRef<HTMLVideoElement>(null);
  const playerArea = useRef<HTMLDivElement>(null);
  const slides = useRef<HTMLVideoElement>(null);
  const wanted = useRef(false);
  const position = useRef(initialPosition);
  const metadataReady = useRef(false);
  const progressChanged = useRef(false);
  const knownDuration = useRef(data.duration);
  const lastSaved = useRef(0);
  const lastStartedAt = useRef(savedProgress?.lastStartedAt || null);
  const completed = useRef(savedProgress?.completed || false);
  const watched = useRef(savedProgress?.watched || []);
  const speed = useRef(savedPreferences.rate);
  const loudness = useRef(savedPreferences.volume);
  const controller = useRef<{ toggle: () => void; seek: (value: number) => void } | null>(null);
  const audioUrl = audioStream.renditions[audioQuality].url;
  const slidesUrl = slidesStream?.renditions[slidesQuality].url;
  const revealControls = () => { activity.current = Date.now(); setControlsVisible(true); };

  useEffect(() => {
    if (audio.current) {
      audio.current.volume = phone ? 1 : loudness.current;
      audio.current.muted = !phone && mutedRef.current;
    }
  }, [phone]);
  const saveProgress = (force = false, master = audio.current) => {
    if (!metadataReady.current || !progressChanged.current) return;
    const wasCompleted = completed.current;
    if (!wasCompleted) {
      watched.current = mergeWatchedRanges(watched.current, master?.played);
      completed.current = watchedFraction(watched.current, knownDuration.current) >= WATCHED_THRESHOLD;
    }
    if (!force && wasCompleted === completed.current && Date.now() - lastSaved.current < 5000) return;
    lastSaved.current = Date.now();
    writeVideoProgress(sourceUrl, progressScope, { position: completed.current ? 0 : position.current, duration: knownDuration.current,
      updatedAt: lastSaved.current, lastStartedAt: lastStartedAt.current, completed: completed.current, watched: watched.current });
  };

  useEffect(() => {
    const save = () => saveProgress(true);
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', save);
    return () => { window.removeEventListener('pagehide', save); document.removeEventListener('visibilitychange', save); save(); };
  }, []);

  function togglePlayback() {
    if (!controller.current) return;
    const next = !wanted.current;
    controller.current.toggle();
    setFeedback({ kind: next ? 'play' : 'pause', id: ++feedbackId.current });
    revealControls();
  }
  function toggleMute() {
    const next = !(mutedRef.current || loudness.current === 0);
    mutedRef.current = next; setMuted(next);
    if (!next && loudness.current === 0) { loudness.current = lastVolume.current; setVolume(lastVolume.current); }
    if (audio.current) { audio.current.muted = next; audio.current.volume = loudness.current; }
    remember({ muted: next, volume: loudness.current });
    revealControls();
  }
  function toggleFullscreen() {
    revealControls();
    if (expanded) {
      setExpanded(false);
    } else if (document.fullscreenElement === playerArea.current) {
      void document.exitFullscreen().catch(() => setNotice(t('player.fullscreen_failed')));
    } else if (playerArea.current?.requestFullscreen && document.fullscreenEnabled) {
      const area = playerArea.current;
      void area.requestFullscreen().catch(() => { if (area.isConnected) setExpanded(true); });
    } else setExpanded(true);
  }
  function toggleCaptions() {
    revealControls();
    if (!data.captions?.length) { setNotice(t('player.no_captions')); return; }
    const next = !captionsEnabled; setCaptionsEnabled(next); remember({ captions: next });
  }
  function closeSettings(restore = true) {
    setSettingsOpen(false); setControlsFocused(false); revealControls();
    if (restore) settingsButton.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(null), 850);
    return () => window.clearTimeout(timeout);
  }, [feedback]);
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(null), 3000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  useEffect(() => {
    if (settingsOpen) settingsPanel.current?.querySelector('select')?.focus();
  }, [settingsOpen]);
  useEffect(() => {
    setCaptionText('');
    const caption = data.captions?.[captionIndex];
    if (!captionsEnabled || !caption || !audio.current) return;
    let active = true;
    let track: HTMLTrackElement | null = null;
    let blobUrl: string | null = null;
    const abort = new AbortController();
    const update = () => {
      if (!active || !track) return;
      setCaptionText(Array.from(track.track.activeCues || []).map(cue => {
        const vtt = cue as VTTCue;
        return typeof vtt.getCueAsHTML === 'function' ? vtt.getCueAsHTML().textContent || '' : vtt.text;
      }).join('\n'));
    };
    api.getVideoCaptions(sourceUrl, captionIndex, abort.signal).then(text => {
      if (!active || !audio.current) return;
      blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
      track = document.createElement('track');
      track.kind = 'subtitles'; track.label = caption.label; track.srclang = caption.language; track.src = blobUrl;
      track.addEventListener('load', update);
      track.addEventListener('error', () => { if (active) { setNotice(t('player.captions_failed')); setCaptionsEnabled(false); } });
      audio.current.appendChild(track);
      track.track.mode = 'hidden';
      track.track.addEventListener('cuechange', update);
    }).catch(() => { if (active) { setNotice(t('player.captions_failed')); setCaptionsEnabled(false); } });
    return () => {
      active = false; abort.abort();
      if (track) { track.track.removeEventListener('cuechange', update); track.remove(); }
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [captionsEnabled, captionIndex, data.captions, sourceUrl]);

  useEffect(() => {
    const area = playerArea.current;
    if (!expanded || !area) return;
    const previous = document.activeElement;
    if (!area.contains(previous)) area.focus({ preventScroll: true });
    const siblings: HTMLElement[] = [];
    for (let element: HTMLElement = area; element.parentElement && !(element instanceof HTMLDialogElement); element = element.parentElement) {
      for (const sibling of element.parentElement.children) {
        if (sibling !== element && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true;
          siblings.push(sibling);
        }
      }
    }
    return () => {
      siblings.forEach(sibling => { sibling.inert = false; });
      if (previous instanceof HTMLElement && previous.isConnected && !area.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [expanded]);

  // Capture playback shortcuts while leaving the inline sidebar and native controls interactive.
  useEffect(() => {
    const ownsShortcut = (target: HTMLElement) => {
      const area = playerArea.current;
      const dialog = area?.closest('dialog');
      const topDialog = Array.from(document.querySelectorAll('dialog:modal')).at(-1);
      return Boolean(dialog && dialog === topDialog && (inline ? area?.contains(target) : dialog.contains(target) || target === document.body));
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      if (!ownsShortcut(target) || target.isContentEditable || target.matches('textarea, input:not([type=range])')) return;
      const key = event.key.toLowerCase();
      const space = event.code === 'Space' || key === ' ';
      if (key === 'escape' && (settingsOpen || expanded || document.fullscreenElement === playerArea.current)) {
        event.preventDefault(); event.stopPropagation();
        if (settingsOpen) closeSettings(); else toggleFullscreen();
        return;
      }
      if (inline && space && target.matches('button, select')) return;
      if (space || key === 'f' || key === 'c' || (key === 'm' && !phone)) {
        event.preventDefault(); event.stopPropagation();
        if (event.repeat) return;
        lastInput.current = 'keyboard';
        if (space) togglePlayback(); else if (key === 'f') toggleFullscreen(); else if (key === 'm') toggleMute(); else toggleCaptions();
        return;
      }
      if (target.matches('input, select, button')) return;
      if (key === 'arrowleft' || key === 'arrowright' || (!phone && (key === 'arrowup' || key === 'arrowdown'))) {
        event.preventDefault(); revealControls();
        if (key === 'arrowleft' || key === 'arrowright') controller.current?.seek(Math.max(0, Math.min(duration, position.current + (key === 'arrowleft' ? -5 : 5))));
        else {
          const value = Math.max(0, Math.min(1, loudness.current + (key === 'arrowup' ? .05 : -.05)));
          loudness.current = value; setVolume(value); if (audio.current) audio.current.volume = value;
          remember({ volume: value });
        }
      } else if (key === 'enter' && target === playerArea.current) { event.preventDefault(); togglePlayback(); }
    };
    const keyup = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (ownsShortcut(target) && (!inline || !target.matches('button, select')) &&
          (event.code === 'Space' || event.key === ' ')) { event.preventDefault(); event.stopPropagation(); }
    };
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('keyup', keyup, true);
    return () => { window.removeEventListener('keydown', keydown, true); window.removeEventListener('keyup', keyup, true); };
  });

  useEffect(() => {
    revealControls();
    if (mini || !mediaReady || controlsFocused || scrubbing || settingsOpen || error || buffering || (!playing && pointerInside)) return;
    const interval = window.setInterval(() => {
      if (Date.now() - activity.current >= 2500) { setControlsVisible(false); setPreviewTime(null); }
    }, 250);
    return () => window.clearInterval(interval);
  }, [mini, mediaReady, playing, controlsFocused, scrubbing, settingsOpen, pointerInside, error, buffering]);

  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === playerArea.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);

  useEffect(() => {
    if (!buffering) return;
    const timeout = window.setTimeout(() => {
      wanted.current = false;
      [audio.current, slides.current].forEach(video => video?.pause());
      setPlaying(false); setBuffering(false); setError(t('player.media_failed'));
    }, 20000);
    return () => window.clearTimeout(timeout);
  }, [buffering]);

  useEffect(() => {
    const master = audio.current!;
    const follower = slides.current;
    const videos = [master, ...(follower ? [follower] : [])];
    let active = true;
    let starting = false;
    metadataReady.current = false;
    setError(null);
    setPlaying(false); setBuffering(wanted.current); setMediaReady(false);
    const pause = () => { videos.forEach(video => video.pause()); setPlaying(false); saveProgress(true); };
    const resume = async () => {
      if (!active || !wanted.current || starting) return;
      if (!videos.every(video => video.readyState >= 3 && !video.seeking)) { setBuffering(true); return; }
      setBuffering(false);
      starting = true;
      try {
        await Promise.all(videos.map(video => video.play()));
        if (active && wanted.current) {
          setPlaying(true);
          onPlaybackStarted?.(progressScope);
        }
        else videos.forEach(video => video.pause());
      } catch {
        if (active && wanted.current) { wanted.current = false; pause(); setBuffering(false); setError(t('player.play_failed')); }
      } finally { starting = false; }
    };
    const seek = (value: number) => {
      progressChanged.current = true;
      position.current = Math.max(0, value);
      pause();
      for (const video of videos) if (video.readyState >= 1) video.currentTime = position.current;
      setTime(position.current);
      void resume();
    };
    controller.current = {
      toggle: () => {
        wanted.current = !wanted.current; setError(null);
        if (wanted.current) { progressChanged.current = true; lastStartedAt.current = Date.now(); saveProgress(true); void resume(); }
        else { if (metadataReady.current && !master.seeking) position.current = master.currentTime; pause(); setBuffering(false); saveProgress(true); }
      },
      seek,
    };
    const removers: (() => void)[] = [];
    const listen = (video: HTMLVideoElement, event: string, callback: () => void) => {
      video.addEventListener(event, callback); removers.push(() => video.removeEventListener(event, callback));
    };
    videos.forEach(video => {
      listen(video, 'loadedmetadata', () => {
        if (Number.isFinite(video.duration) && video === master) {
          knownDuration.current = video.duration;
          position.current = Math.min(position.current, Math.max(0, video.duration - .25));
          setDuration(video.duration); setTime(position.current);
          metadataReady.current = true;
        }
        video.currentTime = position.current;
        video.playbackRate = speed.current;
      });
      listen(video, 'canplay', () => { if (videos.every(item => item.readyState >= 2)) setMediaReady(true); void resume(); });
      listen(video, 'seeked', () => { void resume(); });
      listen(video, 'waiting', () => { if (wanted.current) { pause(); setBuffering(true); } });
      listen(video, 'error', () => { wanted.current = false; pause(); setBuffering(false); setError(t('player.media_failed')); });
    });
    listen(master, 'timeupdate', () => {
      if (!metadataReady.current || master.seeking) return;
      position.current = master.currentTime; setTime(master.currentTime);
      saveProgress();
      if (follower && follower.readyState >= 1 && Math.abs(follower.currentTime - master.currentTime) > 0.3) follower.currentTime = master.currentTime;
    });
    listen(master, 'ended', () => { wanted.current = false; pause(); setBuffering(false); });
    master.muted = !phone && mutedRef.current; master.volume = phone ? 1 : loudness.current; master.src = audioUrl;
    if (follower && slidesUrl) { follower.muted = true; follower.src = slidesUrl; }
    videos.forEach(video => video.load());
    return () => {
      if (metadataReady.current && !master.seeking) position.current = master.currentTime;
      saveProgress(true, master); metadataReady.current = false;
      active = false; controller.current = null; removers.forEach(remove => remove());
      videos.forEach(video => { video.pause(); video.removeAttribute('src'); video.load(); });
    };
  }, [audioUrl, slidesUrl]);

  const primaryAudio = swapped;
  const frameStyle = (isAudio: boolean) => !slidesStream ? 'relative h-full w-full' : layout === 'slides' ? (isAudio === primaryAudio ? 'relative h-full w-full' : 'hidden')
    : layout === 'split' ? 'relative min-h-0 min-w-0 flex-1' : isAudio === primaryAudio ? 'relative h-full w-full'
      : 'absolute top-2 right-2 z-10 aspect-video w-[30%] overflow-hidden rounded-lg border border-white/60 shadow-lg';
  const displayedTime = scrubbing && previewTime !== null ? previewTime : time;
  const previewChapterIndex = previewTime === null ? -1 : data.chapters.findLastIndex(chapter => chapter.time <= previewTime);
  const previewChapter = data.chapters[previewChapterIndex];
  const previewPercent = duration && previewTime !== null ? 100 * previewTime / duration : 0;
  const previewAtPointer = (event: React.PointerEvent<HTMLInputElement>) => {
    if (!duration) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    setPreviewTime(Math.max(0, Math.min(duration, (event.clientX - bounds.left - 8) / Math.max(1, bounds.width - 16) * duration)));
  };
  return <div>
    <div ref={playerArea} data-player-layout={layout} data-expanded={expanded || undefined} data-phone={phone || undefined}
      data-mini-player={mini || undefined} className="player-stage bg-black" tabIndex={0} role="group" aria-label={t('player.controls')}
      aria-keyshortcuts={phone ? 'Space f c ArrowLeft ArrowRight' : 'Space f m c ArrowLeft ArrowRight'} onClickCapture={event => {
        if (ignoreCanvasClick.current && (event.detail !== 0 || (event.nativeEvent as PointerEvent).pointerType)) { ignoreCanvasClick.current = false; event.preventDefault(); event.stopPropagation(); }
      }} onClick={event => {
        if ((event.target as Element).closest('.player-control-surface, .player-settings-popover')) return;
        if (settingsOpen) { closeSettings(); return; }
        togglePlayback();
      }}
      onPointerEnter={event => { if (event.pointerType === 'mouse') { setPointerInside(true); revealControls(); } }} onPointerLeave={() => setPointerInside(false)}
      onPointerMove={event => { if (event.pointerType === 'mouse' || dragging.current) revealControls(); }} onPointerDown={event => {
        if (!(event.target as Element).closest('.player-control-surface, .player-settings-popover') && event.button === 0) {
          canvasPress.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        revealControls();
      }} onPointerUp={event => {
        const press = canvasPress.current;
        canvasPress.current = null;
        if (!press || press.id !== event.pointerId) return;
        ignoreCanvasClick.current = true;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 12) {
          if (settingsOpen) closeSettings(); else togglePlayback();
        }
      }} onPointerCancel={() => { canvasPress.current = null; }}
      onPointerDownCapture={() => { ignoreCanvasClick.current = false; lastInput.current = 'pointer'; setControlsFocused(false); }} onFocus={revealControls}
      onKeyDown={event => { lastInput.current = 'keyboard'; revealControls(); }}>
      <div className={`absolute inset-0 overflow-hidden rounded-xl ${layout === 'split' ? 'flex flex-col gap-1 sm:flex-row' : ''}`}>
        <div className={frameStyle(true)} style={layout === 'split' ? { order: swapped ? 1 : 2 } : undefined}><video ref={audio} data-stream="audio" aria-label={t('player.camera')} playsInline preload="metadata" poster={data.preview_url || undefined} className="h-full w-full bg-black object-contain" /></div>
        {slidesStream && <div className={frameStyle(false)} style={layout === 'split' ? { order: swapped ? 2 : 1 } : undefined}><video ref={slides} data-stream="slides" aria-label={t('player.slides')} playsInline muted preload="metadata" className="h-full w-full bg-black object-contain" /></div>}
      </div>
      {feedback && <div key={feedback.id} className="player-feedback" data-feedback={feedback.kind} aria-hidden="true">
        {feedback.kind === 'pause' ? <Pause className="h-9 w-9 fill-white" /> : <Play className="h-9 w-9 fill-white" />}
      </div>}
      {captionsEnabled && captionText && <div className="player-caption-layer" data-controls-visible={controlsVisible}>{captionText}</div>}
      {notice && <p role="status" className="player-notice">{notice}</p>}
      <div className="player-top-controls player-control-surface" data-visible={controlsVisible} aria-hidden={!controlsVisible} inert={!controlsVisible}
        onFocusCapture={() => { if (lastInput.current === 'keyboard') setControlsFocused(true); }}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setControlsFocused(false); }}
        onKeyDownCapture={() => setControlsFocused(true)}>
        {slidesStream && <>
          <div role="group" aria-label={t('player.layout')} className="player-layout-control flex">
            {playerLayouts.map(mode => <button type="button" key={mode} aria-pressed={layout === mode}
              aria-label={t(mode === 'inset' ? 'player.inset' : mode === 'split' ? 'player.split' : 'player.single')}
              title={t(mode === 'inset' ? 'player.inset' : mode === 'split' ? 'player.split' : 'player.single')}
              className={`${overlayButton} ${layout === mode ? 'bg-white/20' : ''}`} onClick={() => { setLayout(mode); remember({ layout: mode }); closeSettings(false); }}><LayoutIcon mode={mode} /></button>)}
          </div>
          <button type="button" className={`player-layout-control ${overlayButton}`} aria-label={t('player.swap')} title={t('player.swap')} onClick={() => { setSwapped(!swapped); remember({ swapped: !swapped }); }}><ArrowLeftRight className="h-5 w-5" /></button>
        </>}
        <span className="flex-1" />
        <button type="button" className={overlayButton} aria-label={t('player.captions')} title={t(data.captions?.length ? 'player.captions' : 'player.no_captions')}
          aria-pressed={captionsEnabled && Boolean(data.captions?.length)} aria-keyshortcuts="c" onClick={toggleCaptions}><Captions className="h-5 w-5" /></button>
        <button ref={settingsButton} type="button" className={overlayButton} aria-label={t('player.settings')} title={t('player.settings')}
          aria-expanded={settingsOpen} aria-haspopup="dialog" aria-controls="player-settings-panel"
          onClick={() => { if (settingsOpen) closeSettings(); else { setSettingsOpen(true); revealControls(); } }}><Settings2 className="h-5 w-5" /></button>
      </div>
      {settingsOpen && <div ref={settingsPanel} id="player-settings-panel" role="dialog" aria-label={t('player.settings')} className="player-settings-popover player-control-surface">
        <div className="sticky -top-3 z-10 flex items-center justify-between gap-2 bg-slate-900 py-1">
          <h3 className="text-sm font-semibold">{t('player.settings')}</h3>
          <button type="button" className={overlayButton} aria-label={t('Schliessen')} onClick={() => closeSettings()}><X className="h-5 w-5" /></button>
        </div>
        <label className="block min-w-0 text-sm">{t('player.camera_quality')}<select value={audioQuality} className="player-menu-select" onChange={event => { const index = Number(event.target.value); setAudioQuality(index); remember({ audioHeight: audioStream.renditions[index].height }); }}>
          {audioStream.renditions.map((source, index) => <option key={index} value={index}>{source.height ? `${source.height}p` : t('player.original')}</option>)}</select></label>
        {slidesStream && <label className="mt-3 block min-w-0 text-sm">{t('player.slides_quality')}<select value={slidesQuality} className="player-menu-select" onChange={event => { const index = Number(event.target.value); setSlidesQuality(index); remember({ slidesHeight: slidesStream.renditions[index].height }); }}>
          {slidesStream.renditions.map((source, index) => <option key={index} value={index}>{source.height ? `${source.height}p` : t('player.original')}</option>)}</select></label>}
        {Boolean(data.captions?.length) && <label className="mt-3 block min-w-0 text-sm">{t('player.subtitle_language')}<select value={captionIndex} className="player-menu-select" onChange={event => { const index = Number(event.target.value); setCaptionIndex(index); remember({ captionLanguage: data.captions![index].language }); }}>
          {data.captions!.map((caption, index) => <option key={index} value={index}>{caption.label || caption.language}</option>)}</select></label>}
        <p className="mt-3 text-xs leading-relaxed text-slate-300">{t('player.shortcuts')}</p>
      </div>}
      <span id="player-shortcuts" className="sr-only">{t('player.shortcuts')}</span>
      {!mediaReady && !error && <PlayerLoading media />}
      {mediaReady && buffering && <p role="status" className="absolute left-3 top-3 z-10 rounded-lg bg-black/60 px-3 py-2 text-xs text-white">{t('player.buffering')}</p>}
      <div className="player-overlay player-control-surface" data-visible={controlsVisible} data-preview={previewTime !== null} data-scrubbing={scrubbing}
        aria-hidden={!controlsVisible} inert={!controlsVisible}
        onFocusCapture={event => { if (lastInput.current === 'keyboard' || event.target.tagName === 'SELECT') setControlsFocused(true); }}
        onKeyDownCapture={() => setControlsFocused(true)}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setControlsFocused(false); }}>
        <div className="player-timeline">
          {mediaReady ? <PlayerClock time={displayedTime} duration={duration} /> : <PlayerClock />}
          <div className="player-timeline-track" aria-hidden="true">
            <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${mediaReady && duration ? Math.min(100, displayedTime / duration * 100) : 0}%` }} />
            {mediaReady && duration > 0 && data.chapters.filter(chapter => chapter.time <= duration).map((chapter, index) =>
              <span key={index} data-chapter-time={chapter.time} className="player-chapter-marker" style={{ left: `${chapter.time / duration * 100}%` }} />)}
          </div>
          <input type="range" aria-label={t('player.seek')} aria-valuetext={timestamp(displayedTime)} min={0} max={duration || 1} step={0.1}
            value={mediaReady ? Math.min(displayedTime, duration || 1) : 0} disabled={!mediaReady || !duration} className="player-seek" aria-describedby="player-seek-help"
            onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); dragging.current = true; setScrubbing(true); previewAtPointer(event); }}
            onPointerMove={previewAtPointer}
            onPointerUp={event => { dragging.current = false; setScrubbing(false); controller.current?.seek(Number(event.currentTarget.value)); if (event.pointerType !== 'mouse') setPreviewTime(null); }}
            onPointerCancel={() => { dragging.current = false; setScrubbing(false); setPreviewTime(null); }}
            onPointerLeave={() => { if (!dragging.current) setPreviewTime(null); }}
            onFocus={() => setPreviewTime(time)} onBlur={() => setPreviewTime(null)}
            onKeyDown={event => {
              if (event.key !== 'PageUp' && event.key !== 'PageDown') return;
              event.preventDefault();
              const chapter = event.key === 'PageUp' ? data.chapters.find(item => item.time > time + 0.1)
                : data.chapters.findLast(item => item.time < time - 0.1);
              if (chapter) { setPreviewTime(chapter.time); controller.current?.seek(chapter.time); }
            }}
            onChange={event => { const value = Number(event.target.value); setPreviewTime(value); if (!dragging.current) controller.current?.seek(value); }} />
          <span id="player-seek-help" className="sr-only">{t('player.seek_help')}</span>
          {previewTime !== null && <div className="player-preview" data-preview-time={previewTime} style={{ left: `clamp(calc(var(--player-preview-half) + 4px), ${previewPercent}%, calc(100% - var(--player-preview-half) - 4px))` }}>
            {previewChapter && <img src={previewChapter.image} alt={t('player.chapter', { number: previewChapterIndex + 1, time: timestamp(previewChapter.time) })} className="aspect-video w-full rounded object-contain" />}
            <span className="block py-1 text-center text-[10px] tabular-nums text-white">{timestamp(previewTime)}</span>
          </div>}
        </div>
        <div className="player-toolbar">
          <button type="button" onClick={togglePlayback} aria-label={t(playing || buffering ? 'player.pause' : 'player.play')} aria-keyshortcuts="Space" className={overlayButton}>
            {playing || buffering ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}</button>
          {!phone && <><button type="button" aria-label={t(muted || volume === 0 ? 'player.unmute' : 'player.mute')} aria-pressed={muted || volume === 0} aria-keyshortcuts="m" className={overlayButton} onClick={toggleMute}>
            <SpeakerIcon volume={volume} muted={muted || volume === 0} /></button>
          <label className="player-volume" title={t('player.volume')}><span className="sr-only">{t('player.volume')}</span>
            <span className="player-volume-bar" aria-hidden="true" style={{ background: `linear-gradient(to right, var(--accent) ${(muted ? 0 : volume) * 100}%, rgb(255 255 255 / .3) ${(muted ? 0 : volume) * 100}%)` }} />
            <input type="range" min={0} max={1} step={0.05} value={volume} className="player-volume-range" aria-valuetext={t('player.volume_percent', { percent: Math.round(volume * 100) })} onChange={event => {
              const value = Number(event.target.value); setVolume(value); loudness.current = value;
              if (value > 0) { lastVolume.current = value; mutedRef.current = false; setMuted(false); }
              if (audio.current) { audio.current.volume = value; audio.current.muted = mutedRef.current; }
              remember({ volume: value, muted: mutedRef.current });
            }} /></label></>}
          <label className="min-w-0"><span className="sr-only">{t('player.speed')}</span><select value={rate} className="player-speed" onChange={event => {
            const value = Number(event.target.value); setRate(value); speed.current = value; remember({ rate: value });
            if (lastInput.current === 'pointer') setControlsFocused(false);
            [audio.current, slides.current].forEach(video => { if (video) video.playbackRate = value; });
          }}>{playbackRates.map(value => <option key={value} value={value}>{value}×</option>)}</select></label>
          <span aria-hidden="true" className="player-toolbar-spacer" />
          <button type="button" aria-label={t(fullscreen || expanded ? 'player.exit_fullscreen' : 'player.fullscreen')} className={overlayButton}
            aria-keyshortcuts="f" onClick={toggleFullscreen}>{fullscreen || expanded ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}</button>
        </div>
      </div>
    </div>
    {error && <ErrorNotice message={error} onRetry={onRetry} connectionInline />}
  </div>;
}
