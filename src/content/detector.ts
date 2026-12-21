import type { SegmentType, SkipSegment } from '../types/segment.ts';

import {
  anchoredEpisodes, episodesFromThemes, estimateEpisodes, estimateThemes, episodeNumber,
  lyricRuns, MUSIC_NOTE, normalizeTitle, recurringTheme, themeOmitted, type Caption, type TimeRange, type EpisodeMarker,
} from './episodes.ts';

export { buildHeuristicSegments, extractEpisodeCountFromTitle } from './episodes.ts';

const SPONSORBLOCK_ENDPOINT = 'https://sponsor.ajay.app/api/skipSegments';
const SPONSORBLOCK_TIMEOUT_MS = 4000;
const MAX_THEME_SECONDS = 180;
const DEFAULT_THEME_SECONDS = 90;
const PREVIEW = /\b(?:preview|next episode|xem truoc|tap tiep theo|gioi thieu tap|post[ -]?credits?|after[ -]?credits?)\b|次回予告/;
const MAIN_STORY = /\b(?:noi dung|phan chinh|main (?:story|episode)|part a|het intro|end of (?:intro|opening)|skip intro)\b/;
const INTRO_TITLE_REGEX = /\b(?:op\d*|opening\d*|intro\d*|(?:nhac|bai hat) (?:phim )?(?:dau(?: phim)?|mo dau|mo man|nen dau phim))\b|オープニング|片[头頭]曲/;
const OUTRO_TITLE_REGEX = /\b(?:ed\d*|ending\d*|outro\d*|(?:nhac|bai hat) (?:phim )?(?:cuoi(?: phim)?|ket(?: thuc)?|het phim))\b|エンディング|片尾曲/;
const NON_THEME_REGEX = /\b(?:(?:post|after|mid|before|pre)[ -]?(?:credits?|intro|op|ed|outro|opening|ending)|(?:end of|skip|no|without|het|sau|bo qua) (?:the )?(?:intro|outro|op|ed|opening|ending|credits?|nhac)|(?:intro|outro|opening|ending|op|ed) (?:scene|explained|analysis|reaction|review|ends?|discussion|animation breakdown)|(?:happy|bad|true|good|alternate|secret) ending)\b/;
const DESCRIPTION_TIME_REGEX =
  /(?<![\d:])(\d{1,5}:\d{2}(?::\d{2})?)(?:\s*[-–—~→]\s*(\d{1,5}:\d{2}(?::\d{2})?))?(?!\d)/;

interface RawSponsorBlockItem {
  category?: unknown;
  segment?: unknown;
}

export interface ParsedChapter {
  title: string;
  start: number;
  end?: number;
}

export function parseChapterTimestamp(raw: string): number | null {
  const cleaned = raw.trim();
  const match = cleaned.match(/^(?:(\d{1,5}):)?(\d{1,5}):([0-5]\d)$/);
  if (!match) {
    return null;
  }

  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (
    !Number.isFinite(hours) ||
    (match[1] !== undefined && minutes >= 60) ||
    !Number.isFinite(seconds)
  ) {
    return null;
  }

  return hours * 3600 + minutes * 60 + seconds;
}

function classifyChapterTitle(label: string): SegmentType | null {
  if (NON_THEME_REGEX.test(label) || themeOmitted(label, 'intro') || themeOmitted(label, 'outro')) return null;
  const intro = INTRO_TITLE_REGEX.test(label);
  const outro = OUTRO_TITLE_REGEX.test(label);
  if (intro && outro) return null;
  if (outro) return 'outro';
  if (intro) return 'intro';
  if (/\bcredits?\b/.test(label)) return 'outro';
  if (/\btheme ?song\b/.test(label)) return 'intro';
  return null;
}

function parseSponsorBlockPayload(payload: unknown): SkipSegment[] {
  if (!Array.isArray(payload)) {
    return [];
  }

  const results: SkipSegment[] = [];

  for (const item of payload) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }

    const record = item as RawSponsorBlockItem;
    if (record.category !== 'intro' && record.category !== 'outro') {
      continue;
    }

    if (!Array.isArray(record.segment) || record.segment.length < 2) {
      continue;
    }

    const start = record.segment[0];
    const end = record.segment[1];
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end <= start
    ) {
      continue;
    }

    results.push({
      start,
      end,
      type: record.category === 'intro' ? 'intro' : 'outro',
      source: 'sponsorblock',
    });
  }

  return results;
}

export async function fetchSponsorBlockSegments(videoId: string): Promise<SkipSegment[]> {
  if (!videoId.trim()) {
    return [];
  }

  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => {
    controller.abort();
  }, SPONSORBLOCK_TIMEOUT_MS);

  try {
    const url = `${SPONSORBLOCK_ENDPOINT}?videoID=${encodeURIComponent(videoId)}&categories=["intro","outro"]`;
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });

    if (!response.ok) {
      return [];
    }

    const payload: unknown = await response.json();
    return parseSponsorBlockPayload(payload);
  } catch {
    return [];
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

function extractChaptersFromRenderers(): ParsedChapter[] {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return [];
  }

  const renderers = document.querySelectorAll<HTMLElement>(
    'ytd-macro-markers-list-item-renderer',
  );
  const chapters: ParsedChapter[] = [];

  renderers.forEach((renderer) => {
    const titleEl = renderer.querySelector<HTMLElement>('h4, #details h4');
    const timeEl = renderer.querySelector<HTMLElement>('#time, .time');
    const title = titleEl?.textContent?.trim() ?? '';
    const timeText = timeEl?.textContent?.trim() ?? '';
    const start = parseChapterTimestamp(timeText);

    if (title && start !== null) {
      chapters.push({ title, start });
    }
  });

  return chapters;
}

function linkSeconds(raw: string): number | null {
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i.exec(raw);
  if (!parts || !raw) return null;
  const seconds = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

// Preserve each line, including <br> and links whose visible label is the
// chapter title. Reading parent.textContent for every link repeats line one.
function descriptionText(container: HTMLElement): string {
  const copy = container.cloneNode(true) as HTMLElement;
  const videoId = new URLSearchParams(window.location.search).get('v');
  copy.querySelectorAll('br, div, p, li').forEach(el => el.after('\n'));
  copy.querySelectorAll('a[href]').forEach(link => {
    let url: URL;
    try {
      url = new URL(link.getAttribute('href')!, window.location.href);
    } catch {
      return;
    }
    const raw = url.searchParams.get('t') ?? url.searchParams.get('start');
    if (raw === null) return;
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v');
    if (id && id !== videoId) {
      link.remove();
      return;
    }
    const seconds = linkSeconds(raw);
    const label = link.textContent?.trim() ?? '';
    if (seconds === null || parseChapterTimestamp(label) !== null) return;
    const timestamp = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    link.replaceWith('\n' + timestamp + ' ' + label + '\n');
  });
  return copy.textContent ?? '';
}

function trimSeparators(text: string): string {
  return text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
}

export function extractChaptersFromText(text: string): ParsedChapter[] {
  const chapters: ParsedChapter[] = [];
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    const match = DESCRIPTION_TIME_REGEX.exec(line);
    if (!match?.[1]) continue;
    const before = trimSeparators(line.slice(0, match.index));
    const after = trimSeparators(line.slice(match.index + match[0].length));
    if (before && after && !/^\d+$/.test(before)) continue;
    const title = after || before;
    const start = parseChapterTimestamp(match[1]);
    if (start === null || !title) continue;
    const end = match[2] ? parseChapterTimestamp(match[2]) : null;
    if (match[2] && (end === null || end <= start)) continue;
    chapters.push(end === null ? { title, start } : { title, start, end });
  }

  return chapters;
}

const DESCRIPTION_SELECTOR = '#description, #description-inline-expander, #description-inner, ytd-structured-description-content-renderer';
export const METADATA_SELECTOR = DESCRIPTION_SELECTOR +
  ', ytd-macro-markers-list-item-renderer, ytd-watch-metadata h1, h1.ytd-watch-metadata, #title h1, title';

function extractChaptersFromDescriptionText(): ParsedChapter[] {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];
  const chapters: ParsedChapter[] = [];
  document.querySelectorAll<HTMLElement>(DESCRIPTION_SELECTOR).forEach(container => {
    if (container.parentElement?.closest(DESCRIPTION_SELECTOR)) return;
    chapters.push(...extractChaptersFromText(descriptionText(container)));
  });
  return chapters;
}

function intervalsOverlap(a: SkipSegment, b: SkipSegment): boolean {
  return a.start < b.end && b.start < a.end;
}

interface ChapterLabel {
  start: number;
  label: string;
}

function analyzeChapters(chapters: readonly ParsedChapter[], duration: number) {
  const sorted = chapters
    .filter(ch => Number.isFinite(ch.start) && ch.start >= 0 && ch.start < duration)
    .sort((a, b) => a.start - b.start);
  const markers: EpisodeMarker[] = [];
  const parts: EpisodeMarker[] = [];
  const labels: ChapterLabel[] = [];
  const timeline: { start: number; end?: number; type: SegmentType | null }[] = [];

  for (const { title, start, end } of sorted) {
    const label = normalizeTitle(title);
    labels.push({ start, label });
    const type = classifyChapterTitle(label);
    const number = episodeNumber(label);
    if (!type && !PREVIEW.test(label)) {
      if (number !== null && markers.at(-1)?.start !== start) {
        markers.push({ start, number });
      } else if (number === null && parts.at(-1)?.start !== start) {
        const part = /^(?:part|phan)\s*#?(\d+)\b/.exec(label);
        if (part) parts.push({ start, number: Number(part[1]) });
      }
    }

    // A timestamp may mark both an episode and its song. Preserve both
    // and prefer a named chapter with an explicit range over a bare marker.
    const last = timeline.at(-1);
    if (last?.start !== start) {
      timeline.push({ start, end, type });
    } else if (type && (!last.type || (end !== undefined && last.end === undefined))) {
      last.type = type;
      last.end = end;
    }
  }

  const explicitSegments: SkipSegment[] = [];
  for (const [i, current] of timeline.entries()) {
    const { start, type } = current;
    if (!type) continue;
    // A missing story chapter can put the next marker an entire episode away.
    const next = timeline[i + 1];
    const limit = Math.min(current.end ?? duration, next?.start ?? duration, duration);
    const sparse = limit - start > MAX_THEME_SECONDS;
    const end = (next || current.end !== undefined) && !sparse
      ? limit : Math.min(duration, start + DEFAULT_THEME_SECONDS);
    if (end > start) {
      explicitSegments.push({ start, end, type, source: sparse ? 'heuristic' : 'chapters' });
    }
  }

  const useParts = !markers.length && parts.length >= 2 && duration / parts.length >= 1100;
  return { boundaries: useParts ? parts : markers, labels, explicitSegments };
}

function refineEstimate(
  candidate: SkipSegment,
  episode: TimeRange,
  songs: readonly TimeRange[],
  pattern: TimeRange | null,
  labels: readonly ChapterLabel[],
): SkipSegment {
  const intro = candidate.type === 'intro';
  const matches = songs.filter(song => song.start >= episode.start && song.end <= episode.end &&
    (intro ? song.start < candidate.end : song.end > candidate.start));
  const anchor = intro ? episode.start : episode.end;
  const inferred = matches.length === 1 ? matches[0] : pattern && {
    start: anchor + pattern.start, end: anchor + pattern.end,
  };
  const result: SkipSegment = inferred
    ? { ...inferred, type: candidate.type, source: 'heuristic' } : candidate;

  const protectedScene = intro ? MAIN_STORY : PREVIEW;
  const boundary = labels.find(ch => protectedScene.test(ch.label) &&
    (intro || ch.start >= episode.end - 300));
  if (boundary && boundary.start < (result.skipLimit ?? result.end)) {
    result.end = Math.min(boundary.start, result.end);
    delete result.skipLimit;
  } else if (intro && boundary && !inferred) {
    // A late story marker can sit beyond the default prompt, but inside
    // the wider visual search. Pin the estimate so it cannot be expanded.
    result.skipLimit = result.end;
  }
  return result;
}

export function detectSegmentsFromChapters(
  rawChapters: readonly ParsedChapter[],
  duration: number,
): SkipSegment[] {
  return resolveSegments(duration, undefined, rawChapters, []);
}

export function resolveSegments(
  duration: number,
  title: string | undefined,
  rawChapters: readonly ParsedChapter[],
  sponsorBlock: readonly SkipSegment[],
  captions: readonly Caption[] = [],
): SkipSegment[] {
  if (!Number.isFinite(duration) || duration <= 0) {
    return [];
  }

  const { boundaries, labels, explicitSegments } = analyzeChapters(rawChapters, duration);
  let episodes = anchoredEpisodes(boundaries, duration, title ?? '');
  if (!episodes.length && title !== undefined) episodes = estimateEpisodes(duration, title);

  const validSponsor = sponsorBlock
    .filter(s => s.start >= 0 && s.start < duration && s.end > s.start && s.end - s.start <= MAX_THEME_SECONDS)
    .map(s => {
      const next = boundaries.find(marker => marker.start > s.start);
      return { ...s, end: Math.min(s.end, next?.start ?? duration) };
    });
  const known = mergeSegments(validSponsor, explicitSegments);
  if (!episodes.length) episodes = episodesFromThemes(duration, title ?? '', known);
  const patterns = {
    intro: recurringTheme('intro', episodes, known),
    outro: recurringTheme('outro', episodes, known),
  };
  const segments = [...known];
  const songs = lyricRuns(captions);
  const pageLabel = normalizeTitle(title ?? '');
  for (const episode of episodes) {
    const local = known.filter(s => s.start >= episode.start && s.start < episode.end);
    const localLabels = labels.filter(ch => ch.start >= episode.start && ch.start < episode.end);
    for (const candidate of estimateThemes(episode)) {
      const type = candidate.type;
      if (local.some(s => s.type === type) || themeOmitted(pageLabel, type)) continue;
      if (localLabels.some(ch => themeOmitted(ch.label, type))) continue;

      const refined = refineEstimate(candidate, episode, songs, patterns[type], localLabels);
      if (refined.end > refined.start && !segments.some(s => intervalsOverlap(s, refined))) {
        segments.push(refined);
      }
    }
  }
  return segments.sort((a, b) => a.start - b.start);
}

export function isChapterTrack(track: TextTrack): boolean {
  return track.kind === 'chapters' ||
    (track.kind === 'metadata' && /^(?:chapters?|video chapters?|chuong|muc luc)$/.test(normalizeTitle(track.label)));
}

export function readVideoCues(video: HTMLVideoElement): { chapters: ParsedChapter[]; captions: Caption[] } {
  const chapters: ParsedChapter[] = [];
  const captions: Caption[] = [];
  for (const track of video.textTracks) {
    const isCaption = track.kind === 'subtitles' || track.kind === 'captions';
    if (!track.cues || (!isChapterTrack(track) && !isCaption)) continue;
    for (const cue of track.cues) {
      if (cue instanceof VTTCue && cue.text.trim() && cue.endTime > cue.startTime) {
        if (isCaption && !MUSIC_NOTE.test(cue.text)) continue;
        const range = { start: cue.startTime, end: cue.endTime };
        if (isCaption) captions.push({ ...range, text: cue.text });
        else chapters.push({ ...range, title: cue.text.trim() });
      }
    }
  }
  return { chapters, captions: captions.sort((a, b) => a.start - b.start) };
}

export function readPageChapters(): ParsedChapter[] {
  return [...extractChaptersFromRenderers(), ...extractChaptersFromDescriptionText()];
}

export function detectChapterSegments(duration: number): SkipSegment[] {
  return detectSegmentsFromChapters(readPageChapters(), duration);
}

export function mergeSegments(
  sponsorBlockSegments: readonly SkipSegment[],
  chapterSegments: readonly SkipSegment[],
): SkipSegment[] {
  const merged: SkipSegment[] = [];
  for (const segment of [...sponsorBlockSegments, ...chapterSegments]) {
    if (!merged.some(other => intervalsOverlap(other, segment))) merged.push(segment);
  }
  return merged.sort((a, b) => a.start - b.start);
}

export function getCurrentPageTitle(): string {
  if (typeof document === 'undefined') {
    return '';
  }

  if (typeof document.querySelector === 'function') {
    const heading = document.querySelector<HTMLElement>(
      'ytd-watch-metadata h1, h1.ytd-watch-metadata, #title h1',
    );
    const headingText = heading?.textContent?.trim();
    if (headingText) {
      return headingText;
    }
  }

  return document.title ?? '';
}

export function findActiveSegment(
  segments: readonly SkipSegment[],
  currentTime: number,
): SkipSegment | null {
  if (!Number.isFinite(currentTime)) {
    return null;
  }

  for (const segment of segments) {
    if (currentTime >= segment.start && currentTime < segment.end) {
      return segment;
    }
  }

  return null;
}

export async function detectSegments(
  videoId: string,
  duration: number,
  title: string = getCurrentPageTitle(),
): Promise<SkipSegment[]> {
  const sponsorBlock = await fetchSponsorBlockSegments(videoId);
  return resolveSegments(duration, title, readPageChapters(), sponsorBlock);
}
