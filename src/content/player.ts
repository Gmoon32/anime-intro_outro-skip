import type { SkipSegment } from '../types/segment.ts';

export type PlayerMode = 'youtube' | 'generic';

export interface PlayerTarget {
  player: HTMLElement;
  video: HTMLVideoElement;
  mode: PlayerMode;
}

const KNOWN_PLAYER_SELECTORS =
  '.jwplayer, .video-js, .plyr, .art-video-player, .dplayer, .xgplayer, [data-player], media-controller, video-skin, .media-skin, .shaka-video-container';

const shadowVideos = new Set<HTMLVideoElement>();

// Document queries and mutation observers stop at each shadow boundary.
// Discover roots only in new subtrees, not on every timeupdate.
export function discoverPlayers(node: Element, observe: (root: ShadowRoot) => void, sizes: ResizeObserver): boolean {
  let found = false;
  const inspect = (el: Element) => {
    if (el instanceof HTMLVideoElement) {
      sizes.observe(el);
      if (el.getRootNode() instanceof ShadowRoot) {
        if (!shadowVideos.has(el)) found = true;
        shadowVideos.add(el);
      }
    }
    if (!el.shadowRoot || el.id === 'anime-skip-host') return;
    observe(el.shadowRoot);
    el.shadowRoot.querySelectorAll('*').forEach(inspect);
  };
  inspect(node);
  node.querySelectorAll('*').forEach(inspect);
  return found;
}

let lastTimeBeforeSkip: number | null = null;

export function isYouTubeHostname(hostname: string): boolean {
  return /(^|\.)youtube\.com$/i.test(hostname);
}

export function embeddedVideoId(pathname: string): string {
  return /^\/embed\/(?!videoseries\/?$)([\w-]{11})\/?$/.exec(pathname)?.[1] ?? '';
}

export function isPlayingAd(player: HTMLElement): boolean {
  return player.matches('.ad-showing, .ad-interrupting, .vjs-ad-playing, .jw-flag-ads, .plyr--ads-active, [data-ad-playing="true"]');
}

export function isSupportedPage(
  hostname: string = window.location.hostname,
  pathname: string = window.location.pathname,
): boolean {
  if (isYouTubeHostname(hostname)) {
    return pathname === '/watch' || !!embeddedVideoId(pathname);
  }
  return true;
}

function getVideoRect(video: HTMLVideoElement): { width: number; height: number } | null {
  if (typeof video.getBoundingClientRect !== 'function') {
    return null;
  }
  const rect = video.getBoundingClientRect();
  return { width: rect.width, height: rect.height };
}

function isVideoEligible(video: HTMLVideoElement): boolean {
  if (typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(video);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
  }

  const rect = getVideoRect(video);
  if (rect) {
    return rect.width >= 160 && rect.height >= 90;
  }

  return video.readyState >= 1;
}

function scoreVideo(video: HTMLVideoElement): number {
  const rect = getVideoRect(video);
  const area = rect ? rect.width * rect.height : 0;
  const fs = document.fullscreenElement;
  if (fs && (fs === video || fs.contains(video))) return 3_000_000_000 + area;
  // A decorative autoplay loop must not steal the shortcuts when the
  // actual player is paused. Keep it usable if it is the only video.
  const teaser = video.muted && (video.loop || (video.autoplay && video.duration < 90));
  const playingBonus = video.paused || teaser ? 0 : 1_000_000_000;
  const readyBonus = video.readyState >= 1 ? 10_000_000 : 0;
  return playingBonus + readyBonus + area - (teaser ? 100_000_000 : 0);
}

function resolveGenericContainer(video: HTMLVideoElement): HTMLElement | null {
  const fsElement = document.fullscreenElement;
  if (fsElement instanceof HTMLElement && fsElement !== video && fsElement.contains(video)) {
    return fsElement;
  }

  if (typeof video.closest === 'function') {
    const knownWrapper = video.closest<HTMLElement>(KNOWN_PLAYER_SELECTORS);
    if (knownWrapper) {
      return knownWrapper;
    }
  }

  let current = video.parentElement;
  if (typeof video.getRootNode === 'function') {
    const root = video.getRootNode();
    if (root instanceof ShadowRoot && root.host instanceof HTMLElement) {
      if (!current && root.host.clientWidth) return root.host;
      if (!current || current.localName === 'slot') {
        current = root.host.clientWidth ? root.host : root.host.parentElement;
        const skin = current?.closest<HTMLElement>(KNOWN_PLAYER_SELECTORS);
        if (skin) return skin;
      }
    }
  }
  const fallback = current;
  let depth = 0;

  while (current && current !== document.documentElement && depth < 3) {
    if (current === document.body) {
      return fallback ?? document.body;
    }
    if (typeof window.getComputedStyle === 'function') {
      const pos = window.getComputedStyle(current).position;
      if (pos !== 'static') {
        return current;
      }
    }
    current = current.parentElement;
    depth += 1;
  }

  return fallback ?? document.body ?? null;
}

export function getActivePlayerTarget(): PlayerTarget | null {
  const hostname = window.location.hostname;
  const pathname = window.location.pathname;

  if (isYouTubeHostname(hostname)) {
    if (!isSupportedPage(hostname, pathname)) {
      return null;
    }

    const player =
      document.querySelector<HTMLElement>('#movie_player.html5-video-player') ??
      document.querySelector<HTMLElement>('.html5-video-player');
    if (!player) {
      return null;
    }

    const video = player.querySelector<HTMLVideoElement>('video');
    if (!video) {
      return null;
    }

    return { player, video, mode: 'youtube' };
  }

  const videos =
    typeof document.querySelectorAll === 'function'
      ? Array.from(document.querySelectorAll<HTMLVideoElement>('video'))
      : [];
  for (const video of shadowVideos) {
    if (video.isConnected && video.getRootNode() instanceof ShadowRoot) videos.push(video);
    else shadowVideos.delete(video);
  }

  let bestVideo: HTMLVideoElement | null = null;
  let bestScore = -Infinity;

  for (const video of videos) {
    if (!isVideoEligible(video)) {
      continue;
    }
    const score = scoreVideo(video);
    if (score > bestScore) {
      bestScore = score;
      bestVideo = video;
    }
  }

  if (!bestVideo) {
    return null;
  }

  const container = resolveGenericContainer(bestVideo);
  if (!container) {
    return null;
  }

  return { player: container, video: bestVideo, mode: 'generic' };
}

export function getActivePlayerElement(): HTMLElement | null {
  return getActivePlayerTarget()?.player ?? null;
}

export function getActiveVideo(): HTMLVideoElement | null {
  return getActivePlayerTarget()?.video ?? null;
}

export function resetUndoState(): void {
  lastTimeBeforeSkip = null;
}

export function hasUndoState(): boolean {
  return lastTimeBeforeSkip !== null;
}

function getSeekableVideo(): HTMLVideoElement | null {
  const video = getActiveVideo();
  if (
    !video ||
    video.readyState < 1 ||
    Number.isNaN(video.duration) ||
    !Number.isFinite(video.duration)
  ) {
    return null;
  }
  return video;
}

export function skipTo(targetTime: number): boolean {
  const video = getSeekableVideo();
  if (!video || !Number.isFinite(targetTime)) {
    return false;
  }

  lastTimeBeforeSkip = video.currentTime;
  const maxTime = Math.max(0, video.duration - 0.5);
  video.currentTime = Math.max(0, Math.min(maxTime, targetTime));
  return true;
}

export function skipBy(seconds: number): boolean {
  const video = getSeekableVideo();
  if (!video || !Number.isFinite(seconds)) {
    return false;
  }

  lastTimeBeforeSkip = video.currentTime;
  const maxTime = Math.max(0, video.duration - 0.5);
  video.currentTime = Math.max(0, Math.min(maxTime, video.currentTime + seconds));
  return true;
}

export function skipSegmentOrBy(segment: SkipSegment | null, seconds: number): string | null {
  const video = getSeekableVideo();
  if (!video) return null;
  const now = video.currentTime;
  if (segment && now >= segment.start && now < segment.end) {
    const limit = segment.skipLimit ?? segment.end;
    if (segment.source !== 'heuristic' || now + seconds >= limit) {
      return skipTo(limit) ? `Skipped ${segment.type} (Press Z to undo)` : null;
    }
  }
  return skipBy(seconds) ? `Skipped +${seconds}s (Press Z to undo)` : null;
}

export function undo(): boolean {
  if (lastTimeBeforeSkip === null) {
    return false;
  }

  const video = getActiveVideo();
  if (!video || video.readyState < 1) {
    return false;
  }

  video.currentTime = lastTimeBeforeSkip;
  lastTimeBeforeSkip = null;
  return true;
}
