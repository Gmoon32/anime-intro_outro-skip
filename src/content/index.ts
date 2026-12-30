import { DEFAULT_CONFIG, type SkipConfig } from '../types/config.ts';
import type { SkipSegment } from '../types/segment.ts';
import { getConfig, onConfigChange } from '../utils/storage.ts';
import {
  fetchSponsorBlockSegments,
  findActiveSegment,
  getCurrentPageTitle,
  isChapterTrack,
  METADATA_SELECTOR,
  readPageChapters,
  readVideoCues,
  resolveSegments,
} from './detector.ts';
import { registerHotkeys } from './hotkeys.ts';
import { CHAPTER_ATTRIBUTES, readSiteChapters, siteTitle, SITE_METADATA } from './siteChapters.ts';
import type { PreviewRefiner } from './previews.ts';
import { checkPreviews, isSingleAnime } from './storyboards.ts';
import { isThumbnailTrack, matchThumbnails, playerThumbnails } from './thumbnailTrack.ts';
import {
  discoverPlayers,
  embeddedVideoId,
  getActivePlayerTarget,
  getActiveVideo,
  isSupportedPage,
  isPlayingAd,
  isYouTubeHostname,
  resetUndoState,
  skipSegmentOrBy,
} from './player.ts';
import {
  hasUI,
  isUIMountedIn,
  mountUI,
  showToast,
  unmountUI,
  updateUIState,
} from './ui.ts';

let currentConfig: SkipConfig = { ...DEFAULT_CONFIG };
let currentPageKey = '';
let lastObservedSrc = '';
let detectedSegments: SkipSegment[] = [];
let sponsorBlock: SkipSegment[] = [];
let sponsorRequest: { id: string; result: Promise<SkipSegment[]>; runId?: number } | null = null;
let sponsorPending = false;
let previewRun: { controller: AbortController; duration: number; track?: TextTrack; refine?: PreviewRefiner | null } | null = null;
let activeSegment: SkipSegment | null = null;
let detectionRunId = 0;
const dismissedHeuristicKeys = new Set<string>();
let lastDismissedHeuristicKey: string | null = null;

let boundVideo: HTMLVideoElement | null = null;
let cleanupVideoListeners: (() => void) | null = null;
let domObserver: MutationObserver | null = null;
let cleanupHotkeys: (() => void) | null = null;
let cleanupStorageListener: (() => void) | null = null;
let cleanupLifecycleListeners: (() => void) | null = null;
let syncScheduled = false;

function getYouTubeVideoId(): string {
  return embeddedVideoId(location.pathname) || new URLSearchParams(window.location.search).get('v') || '';
}

function getPageKey(): string {
  if (isYouTubeHostname(window.location.hostname)) {
    return getYouTubeVideoId();
  }
  return window.location.href;
}

function segmentsEqual(a: SkipSegment | null, b: SkipSegment | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.skipLimit === b.skipLimit &&
    a.type === b.type &&
    a.source === b.source
  );
}

function getSegmentKey(segment: SkipSegment): string {
  return `${segment.source}:${segment.type}:${segment.start}:${segment.end}`;
}

function clearDismissedSegments(): void {
  dismissedHeuristicKeys.clear();
  lastDismissedHeuristicKey = null;
}

function markSegmentSkipped(segment: SkipSegment | null): void {
  if (!segment || segment.source !== 'heuristic') {
    lastDismissedHeuristicKey = null;
    return;
  }

  const key = getSegmentKey(segment);
  dismissedHeuristicKeys.add(key);
  lastDismissedHeuristicKey = key;
}

function restoreLastSkippedSegment(): void {
  if (lastDismissedHeuristicKey !== null) {
    dismissedHeuristicKeys.delete(lastDismissedHeuristicKey);
    lastDismissedHeuristicKey = null;
  }
}

function evaluateActiveSegment(forceUIUpdate = false): void {
  const video = getActiveVideo();
  const candidate =
    video && video === boundVideo && currentConfig.autoDetect
      ? findActiveSegment(detectedSegments, video.currentTime)
      : null;
  const nextSegment =
    candidate &&
    candidate.source === 'heuristic' &&
    dismissedHeuristicKeys.has(getSegmentKey(candidate))
      ? null
      : candidate;

  if (forceUIUpdate || !segmentsEqual(activeSegment, nextSegment)) {
    activeSegment = nextSegment;
    updateUIState(currentConfig, activeSegment);
  }
}

function handleButtonSkip(): void {
  const target = getActivePlayerTarget();
  if (!currentConfig.enabled || !target || target.video !== boundVideo || isPlayingAd(target.player)) return;

  evaluateActiveSegment();
  const segment = activeSegment;
  if (currentConfig.autoDetect && !segment) return;
  const message = skipSegmentOrBy(segment, currentConfig.skipSeconds);
  if (message) {
    markSegmentSkipped(segment);
    evaluateActiveSegment(true);
    showToast(message);
  }
}

function detachVideoListeners(): void {
  previewRun?.controller.abort();
  previewRun = null;
  detectionRunId += 1;
  cleanupVideoListeners?.();
  cleanupVideoListeners = null;
  boundVideo = null;
  sponsorBlock = [];
  sponsorPending = false;
  detectedSegments = [];
  activeSegment = null;
  clearDismissedSegments();
  resetUndoState();
}

function applyPreviews(video: HTMLVideoElement, title: string): void {
  const duration = video.duration;
  const youtube = isYouTubeHostname(location.hostname);
  if (!currentConfig.enabled || !currentConfig.autoDetect) {
    previewRun?.controller.abort();
    previewRun = null;
    return;
  }
  if (previewRun && (Math.abs(previewRun.duration - duration) > 1 ||
      (previewRun.track && !Array.from(video.textTracks).includes(previewRun.track)))) {
    previewRun.controller.abort();
    previewRun = null;
  }
  const estimates = detectedSegments.filter(s => s.source === 'heuristic' && s.end - s.start >= 160);
  if (!estimates.length) return;
  if (previewRun && previewRun.refine !== undefined) {
    if (previewRun.refine) detectedSegments = previewRun.refine(detectedSegments);
    return;
  }
  const single = youtube && isSingleAnime(title, duration);
  if (estimates.length < (single ? 1 : 2) || estimates.length > 60 ||
      (!single && duration < 2000) || duration > 40000 || (youtube && !/^[\w-]{11}$/.test(currentPageKey))) return;
  const map = !youtube && !previewRun ? playerThumbnails(video) : null;
  if (!youtube && !previewRun && !map) return;
  // Never flash a broad guess over a cold open while checking for a
  // precise marker. Keep chapters, lyrics and confirmed segments active.
  detectedSegments = detectedSegments.filter(s => !estimates.includes(s));
  if (sponsorPending || previewRun) return;
  const controller = new AbortController();
  previewRun = { controller, duration, track: map?.track };
  const task = map ? matchThumbnails(map, estimates, controller.signal)
    : checkPreviews(currentPageKey, duration, estimates, controller.signal);
  void task.catch(() => {
    controller.abort();
    return null;
  }).then(refine => {
    if (previewRun?.controller !== controller || getPageKey() !== currentPageKey) return;
    previewRun.refine = refine;
    refreshDetection();
  });
}

function refreshDetection(): void {
  const video = boundVideo;
  if (!video || getPageKey() !== currentPageKey) return;
  if (currentConfig.enabled && currentConfig.autoDetect && isYouTubeHostname(location.hostname)) {
    loadSponsorBlock(currentPageKey);
  }
  if (video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0) {
    detectedSegments = [];
  } else {
    const { chapters, captions } = readVideoCues(video);
    let title = getCurrentPageTitle();
    if (isYouTubeHostname(window.location.hostname)) chapters.push(...readPageChapters());
    else {
      const target = getActivePlayerTarget();
      if (target?.video === video) chapters.push(...readSiteChapters(video, target.player));
      title = siteTitle(video, title);
    }
    detectedSegments = resolveSegments(video.duration, title, chapters, sponsorBlock, captions);
    applyPreviews(video, title);
  }
  evaluateActiveSegment(true);
}

function loadSponsorBlock(youtubeVideoId: string): void {
  const runId = detectionRunId;
  if (sponsorRequest?.id !== youtubeVideoId) {
    sponsorRequest = { id: youtubeVideoId, result: fetchSponsorBlockSegments(youtubeVideoId) };
  }
  // Reuse the lookup if YouTube replaces the player for the same video.
  if (sponsorRequest.runId === runId) return;
  sponsorRequest.runId = runId;
  sponsorPending = true;
  void sponsorRequest.result.then(segments => {
    if (runId !== detectionRunId || getPageKey() !== youtubeVideoId) return;
    sponsorBlock = segments;
    sponsorPending = false;
    refreshDetection();
  });
}

function bindVideoListeners(video: HTMLVideoElement, youtubeVideoId: string): void {
  detachVideoListeners();
  boundVideo = video;

  const onTimeUpdate = (): void => {
    evaluateActiveSegment(false);
  };

  const onSeeked = (): void => {
    evaluateActiveSegment(true);
  };

  // Disabled WebVTT chapters are not loaded until activated. Hidden mode
  // exposes their cues without displaying any text or changing subtitles.
  const enabledTracks = new Set<TextTrack>();
  const watchedTracks = new Set<TextTrack>();
  const onCueChange = (event: Event) => {
    if (!previewRun || isChapterTrack(event.target as TextTrack)) scheduleSync();
  };
  const loadChapters = (): void => {
    for (const track of video.textTracks) {
      const chapter = isChapterTrack(track);
      if (!chapter && (youtubeVideoId || !isThumbnailTrack(track))) continue;
      if (!watchedTracks.has(track)) {
        watchedTracks.add(track);
        track.addEventListener('cuechange', onCueChange);
      }
      if (chapter && track.mode === 'disabled') {
        enabledTracks.add(track);
        track.mode = 'hidden';
      }
    }
    scheduleSync();
  };
  video.textTracks.addEventListener('addtrack', loadChapters);
  video.textTracks.addEventListener('change', scheduleSync);
  video.textTracks.addEventListener('removetrack', scheduleSync);
  video.addEventListener('load', scheduleSync, true);
  video.addEventListener('loadedmetadata', scheduleSync);
  video.addEventListener('durationchange', scheduleSync);
  video.addEventListener('timeupdate', onTimeUpdate);
  video.addEventListener('seeked', onSeeked);
  cleanupVideoListeners = () => {
    video.textTracks.removeEventListener('addtrack', loadChapters);
    video.textTracks.removeEventListener('change', scheduleSync);
    video.textTracks.removeEventListener('removetrack', scheduleSync);
    video.removeEventListener('load', scheduleSync, true);
    for (const track of watchedTracks) track.removeEventListener('cuechange', onCueChange);
    for (const track of enabledTracks) {
      if (track.mode === 'hidden') track.mode = 'disabled';
    }
    video.removeEventListener('loadedmetadata', scheduleSync);
    video.removeEventListener('durationchange', scheduleSync);
    video.removeEventListener('timeupdate', onTimeUpdate);
    video.removeEventListener('seeked', onSeeked);
  };
  if (video.textTracks.length) loadChapters();
}

function syncExtensionState(): void {
  if (!isSupportedPage()) {
    sponsorRequest = null;
    currentPageKey = '';
    lastObservedSrc = '';
    detachVideoListeners();
    unmountUI();
    return;
  }

  const pageKey = getPageKey();
  if (pageKey !== currentPageKey) {
    sponsorRequest = null;
    currentPageKey = pageKey;
    lastObservedSrc = '';
    detachVideoListeners();
  }

  const target = getActivePlayerTarget();
  if (!target) {
    if (boundVideo) detachVideoListeners();
    unmountUI();
    return;
  }

  const videoSrc = target.video.currentSrc || target.video.src || '';
  const srcChanged = Boolean(videoSrc && lastObservedSrc && videoSrc !== lastObservedSrc);
  if (videoSrc) {
    lastObservedSrc = videoSrc;
  }

  if ((srcChanged || target.video !== boundVideo) && pageKey) {
    bindVideoListeners(target.video, target.mode === 'youtube' ? pageKey : '');
  }
  refreshDetection();

  if (!isUIMountedIn(target)) {
    mountUI(target, currentConfig, activeSegment, handleButtonSkip);
  }
}

function scheduleSync(): void {
  if (syncScheduled) {
    return;
  }

  syncScheduled = true;
  window.requestAnimationFrame(() => {
    syncScheduled = false;
    syncExtensionState();
  });
}

function teardown(): void {
  if (domObserver) {
    domObserver.disconnect();
    domObserver = null;
  }

  if (cleanupHotkeys) {
    cleanupHotkeys();
    cleanupHotkeys = null;
  }

  if (cleanupStorageListener) {
    cleanupStorageListener();
    cleanupStorageListener = null;
  }

  if (cleanupLifecycleListeners) {
    cleanupLifecycleListeners();
    cleanupLifecycleListeners = null;
  }

  detachVideoListeners();
  unmountUI();
}

async function init(): Promise<void> {
  currentConfig = await getConfig();

  cleanupStorageListener = onConfigChange((nextConfig) => {
    currentConfig = nextConfig;
    refreshDetection();
    evaluateActiveSegment(true);
  });

  cleanupHotkeys = registerHotkeys({
    getConfig: () => currentConfig,
    getActiveSegment: () => {
      evaluateActiveSegment();
      return activeSegment;
    },
    isActive: () => {
      const target = getActivePlayerTarget();
      return !!target && target.video === boundVideo && !isPlayingAd(target.player);
    },
    onAfterSkip: (segment) => {
      markSegmentSkipped(segment);
      evaluateActiveSegment(true);
    },
    onAfterUndo: () => {
      restoreLastSkippedSegment();
      evaluateActiveSegment(true);
    },
    onToast: (message) => {
      showToast(message);
    },
  });

  const handleStateRefresh = (): void => {
    syncExtensionState();
  };

  const handlePageHide = (event: PageTransitionEvent): void => {
    if (!event.persisted) teardown();
  };

  const generic = !isYouTubeHostname(location.hostname);
  const options: MutationObserverInit = {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: generic ? ['src', ...CHAPTER_ATTRIBUTES] : ['src'],
  };
  const observed = new WeakSet<ShadowRoot>();
  const rootEvents = new AbortController();
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (!entry.target.isConnected) sizes.unobserve(entry.target);
    }
    scheduleSync();
  });
  const observeRoot = (root: ShadowRoot) => {
    if (observed.has(root)) return;
    observed.add(root);
    domObserver?.observe(root, options);
    const listener = { capture: true, signal: rootEvents.signal };
    root.addEventListener('play', scheduleSync, listener);
    root.addEventListener('loadedmetadata', scheduleSync, listener);
  };
  const scan = () => {
    if (generic && discoverPlayers(document.documentElement, observeRoot, sizes)) scheduleSync();
  };
  const scanTarget = (event: Event) => {
    if (event.target instanceof Element && event.target.shadowRoot &&
        !observed.has(event.target.shadowRoot) && discoverPlayers(event.target, observeRoot, sizes)) scheduleSync();
  };
  // attachShadow on an already connected node creates no document mutation.
  const lateScan = generic ? window.setTimeout(scan, 1000) : null;
  if (generic) {
    document.addEventListener('play', scheduleSync, true);
    document.addEventListener('loadedmetadata', scheduleSync, true);
    document.addEventListener('pointerdown', scanTarget, true);
  }
  window.addEventListener('pageshow', scheduleSync);
  window.addEventListener('yt-navigate-finish', handleStateRefresh);
  window.addEventListener('yt-page-data-updated', scheduleSync);
  window.addEventListener('popstate', handleStateRefresh);
  document.addEventListener('fullscreenchange', handleStateRefresh);
  window.addEventListener('pagehide', handlePageHide);

  cleanupLifecycleListeners = () => {
    rootEvents.abort();
    sizes.disconnect();
    if (lateScan !== null) window.clearTimeout(lateScan);
    window.removeEventListener('pageshow', scheduleSync);
    document.removeEventListener('play', scheduleSync, true);
    document.removeEventListener('loadedmetadata', scheduleSync, true);
    document.removeEventListener('pointerdown', scanTarget, true);
    window.removeEventListener('yt-navigate-finish', handleStateRefresh);
    window.removeEventListener('yt-page-data-updated', scheduleSync);
    window.removeEventListener('popstate', handleStateRefresh);
    document.removeEventListener('fullscreenchange', handleStateRefresh);
    window.removeEventListener('pagehide', handlePageHide);
  };

  domObserver = new MutationObserver((mutations) => {
    if (generic) {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof Element && discoverPlayers(node, observeRoot, sizes)) scheduleSync();
        }
      }
    }
    if (syncScheduled) return;
    // Avoid measuring every video on pages that constantly update counters,
    // caption text or image sources.
    if (!mutations.some(m => m.type === 'childList' || isMetadataChange(m))) return;
    if (!isSupportedPage()) {
      if (hasUI()) {
        syncExtensionState();
      }
      return;
    }

    const target = getActivePlayerTarget();
    if (target && (!isUIMountedIn(target) || target.video !== boundVideo)) {
      scheduleSync();
    } else if (!target && hasUI()) {
      scheduleSync();
    } else if (target && (getPageKey() !== currentPageKey || mutations.some(isMetadataChange))) {
      scheduleSync();
    }
  });

  domObserver.observe(document.documentElement, options);
  scan();

  syncExtensionState();
}

function isMetadataChange(mutation: MutationRecord): boolean {
  if (mutation.type === 'attributes') return mutation.target === boundVideo ||
    CHAPTER_ATTRIBUTES.includes(mutation.attributeName ?? '');
  const selector = isYouTubeHostname(window.location.hostname) ? METADATA_SELECTOR : SITE_METADATA;
  const element = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
  if (element?.closest(selector)) return true;
  if (mutation.type !== 'childList') return false;
  const containsMetadata = (node: Node): boolean =>
    node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
  return [...mutation.addedNodes, ...mutation.removedNodes].some(containsMetadata);
}

void init();
