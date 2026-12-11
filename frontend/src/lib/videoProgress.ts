import { emitCustomizationChanged } from './syncEvents';

type WatchedRange = [start: number, end: number];

export interface VideoProgress {
  position: number;
  duration: number | null;
  updatedAt: number;
  lastStartedAt: number | null;
  completed: boolean;
  watched: WatchedRange[];
}

export function mergeWatchedRanges(saved: WatchedRange[], played?: TimeRanges): WatchedRange[] {
  const ranges = [...saved];
  for (let index = 0; played && index < played.length; index++) {
    ranges.push([played.start(index), played.end(index)]);
  }
  ranges.sort((first, second) => first[0] - second[0]);
  const merged: WatchedRange[] = [];
  for (const [start, end] of ranges) {
    const previous = merged.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function watchedFraction(watched: WatchedRange[], duration: number | null): number {
  if (!duration || !Number.isFinite(duration) || duration < 0) return 0;
  return watched.reduce((seconds, [start, end]) => seconds + Math.max(0, Math.min(duration, end) - start), 0) / duration;
}

export const WATCHED_THRESHOLD = .98;

// Use native identifiers, never routing tokens or expiring CDN URLs.
export function videoProgressKey(sourceUrl: string, sessionId: string | null): string | null {
  try {
    const params = new URL(sourceUrl, 'https://ilias.unibe.ch').searchParams;
    const episode = params.get('eid');
    const series = params.get('ref_id');
    if (!episode || !series) return null;
    return `betterilias_video_progress_${encodeURIComponent(sessionId || 'local')}_${encodeURIComponent(series)}_${encodeURIComponent(episode)}`;
  } catch { return null; }
}

export function readVideoProgress(sourceUrl: string, sessionId: string | null): VideoProgress | null {
  const key = videoProgressKey(sourceUrl, sessionId);
  if (!key) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (!saved || typeof saved.position !== 'number' || !Number.isFinite(saved.position) || saved.position < 0) return null;
    const duration = typeof saved.duration === 'number' && Number.isFinite(saved.duration) && saved.duration > 0 ? saved.duration : null;
    // Older clients only stored the playback position. Use it as an estimate for those checkpoints.
    const watched = Array.isArray(saved.watched) ? mergeWatchedRanges(saved.watched.filter((range: unknown): range is WatchedRange =>
      Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] >= 0 && range[1] > range[0],
    )) : mergeWatchedRanges(saved.position > 0 ? [[0, saved.position]] : []);
    return {
      position: saved.position,
      duration,
      updatedAt: typeof saved.updatedAt === 'number' ? saved.updatedAt : 0,
      lastStartedAt: typeof saved.lastStartedAt === 'number' && Number.isFinite(saved.lastStartedAt) ? saved.lastStartedAt : null,
      completed: saved.completed === true || watchedFraction(watched, duration) >= WATCHED_THRESHOLD,
      watched,
    };
  } catch { return null; }
}

export function writeVideoProgress(sourceUrl: string, sessionId: string | null, value: VideoProgress) {
  const key = videoProgressKey(sourceUrl, sessionId);
  if (!key || !Number.isFinite(value.position) || value.position < 0) return;
  try {
    const serialized = JSON.stringify(value);
    localStorage.setItem(key, serialized);
    const params = new URL(sourceUrl, 'https://ilias.unibe.ch').searchParams;
    const episode = params.get('eid');
    const series = params.get('ref_id');
    if (episode && series) {
      emitCustomizationChanged(
        `betterilias_video_progress_sync_${encodeURIComponent(series)}_${encodeURIComponent(episode)}`,
        serialized,
      );
    }
  } catch { /* Playback still works when storage is unavailable. */ }
}
