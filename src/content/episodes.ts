import type { SegmentType, SkipSegment } from '../types/segment.ts';

export function normalizeTitle(title: string): string {
  return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .toLowerCase().replace(/đ/g, 'd').replace(/[\s_]+/g, ' ').trim();
}

const EPISODE_NUMBER = /(?:\b(?:tap|eps?|episode|e)\.?\s*#?|\bs\d+\s*e|第)\s*(\d{1,4})\b/;
const RANGE = /(?:\b(?:tap|eps?|episodes?)\.?\s*#?|第)\s*(\d{1,4})話?\s*(?:[-–—~→>]|den|toi|to)\s*(?:(?:tap|ep|episode)\.?\s*#?|第)?\s*(\d{1,4})\b/;
const COUNT = /\b(\d{1,3})\s*(?:tap|episodes?|eps)\b/;
const SEASON_RANGE = /\bs(\d+)\s*e(\d{1,4})\s*[-–—~→]\s*(?:s\1\s*)?e?(\d{1,4})\b/;
const COMPILATION = /\b(?:tron bo|tong hop|full (?:bo|season|series|anime)|all episodes|complete (?:season|series)|compilation)\b|一挙放送|全話/;
const NON_EPISODE = /\b(?:review|reaction|podcast|tom tat|explained|trailer|highlights?|soundtrack|playlist|movie|livestream|tutorial|gameplay|ranking)\b/;
const STANDARD_EPISODE_SECONDS = 1420;
const MIN_EPISODE_SECONDS = 600;
const MAX_EPISODE_SECONDS = 2100;

export function episodeNumber(label: string): number | null {
  const match = EPISODE_NUMBER.exec(label);
  return match ? Number(match[1]) : null;
}

export function extractEpisodeCountFromTitle(title: string): number | null {
  const label = normalizeTitle(title);
  const season = SEASON_RANGE.exec(label);
  const range = season?.slice(1) ?? RANGE.exec(label) ?? (COMPILATION.test(label)
    ? /\b(\d{1,4})\s*[-–—~→]\s*(\d{1,4})\b/.exec(label)
    : null);
  if (!range && EPISODE_NUMBER.test(label)) return null;
  const count = range ? Number(range[2]) - Number(range[1]) + 1 : Number(COUNT.exec(label)?.[1]);
  return count >= 2 && count <= 100 ? count : null;
}

export interface TimeRange {
  start: number;
  end: number;
}

export interface EpisodeMarker {
  start: number;
  number: number;
}

export interface Caption extends TimeRange {
  text: string;
}

// Isolated music effects, widely spaced lines and long concert footage
// don't establish a theme. Only use sustained, explicitly marked lyrics.
export const MUSIC_NOTE = /[♪♫♬🎵🎶]/u;

export function lyricRuns(cues: readonly Caption[]): TimeRange[] {
  const runs: TimeRange[] = [];
  let start = 0;
  let end = 0;
  let lines = 0;
  let covered = 0;
  const finish = () => {
    const length = end - start;
    if (lines >= 4 && length >= 40 && length <= 150 && covered >= length * 0.5) {
      runs.push({ start, end });
    }
  };
  for (const cue of cues) {
    if (!MUSIC_NOTE.test(cue.text) || cue.end <= cue.start) continue;
    if (!lines || cue.start > end + 6) {
      finish();
      start = cue.start;
      end = start;
      lines = covered = 0;
    }
    covered += Math.max(0, cue.end - Math.max(end, cue.start));
    end = Math.max(end, cue.end);
    lines++;
  }
  finish();
  return runs;
}

function splitEpisodes(start: number, end: number, count: number): TimeRange[] {
  const length = (end - start) / count;
  if (length < MIN_EPISODE_SECONDS || length > MAX_EPISODE_SECONDS || count < 1 || count > 100) {
    return [];
  }
  return Array.from({ length: count }, (_, i) => ({
    start: i === 0 ? start : Math.round(start + i * length),
    end: i + 1 === count ? end : Math.round(start + (i + 1) * length),
  }));
}

export function estimateEpisodes(duration: number, title: string): TimeRange[] {
  const label = normalizeTitle(title);
  if (!Number.isFinite(duration) || NON_EPISODE.test(label)) return [];
  const count = extractEpisodeCountFromTitle(label);
  if (count !== null) return splitEpisodes(0, duration, count);

  if ((duration >= 1100 && duration <= 1800) || (episodeNumber(label) !== null && duration < 1100)) {
    return splitEpisodes(0, duration, 1);
  }
  if (!COMPILATION.test(label)) return [];
  const inferred = Math.round(duration / STANDARD_EPISODE_SECONDS);
  const average = duration / inferred;
  return inferred >= 2 && average >= 1340 && average <= 1500
    ? splitEpisodes(0, duration, inferred)
    : [];
}

// Only numbered episode markers partition the timeline. OP, ED and scene
// markers inside the episode must never change its length.
export function anchoredEpisodes(
  markers: readonly EpisodeMarker[],
  duration: number,
  title: string,
): TimeRange[] {
  const first = markers[0];
  if (!first || NON_EPISODE.test(normalizeTitle(title))) return [];
  // Use the title to recover missing slots, never to move a real marker.
  const count = estimateEpisodes(duration, title).length;
  const prefix = Math.round(first.start * count / duration);
  const episodes = prefix > 0 ? splitEpisodes(0, first.start, prefix) : [];
  for (const [i, current] of markers.entries()) {
    const next = markers[i + 1];
    const end = next?.start ?? duration;
    const gap = next ? next.number - current.number : count - episodes.length;
    const parts = splitEpisodes(current.start, end, gap);
    // A numbering reset (another season) is still a usable boundary.
    episodes.push(...(parts.length ? parts : splitEpisodes(current.start, end, 1)));
  }
  return episodes;
}

// Use one vote per episode. A cold open shifts the OP from the start,
// whereas a preview shifts the ED back from the end.
export function recurringTheme(
  type: SegmentType,
  episodes: readonly TimeRange[],
  segments: readonly SkipSegment[],
): TimeRange | null {
  const offsets: TimeRange[] = [];
  for (const episode of episodes) {
    const theme = segments.find(s => s.type === type && s.source !== 'heuristic' &&
      s.start >= episode.start && s.end <= episode.end && s.end - s.start >= 30);
    if (!theme) continue;
    const anchor = type === 'intro' ? episode.start : episode.end;
    offsets.push({ start: theme.start - anchor, end: theme.end - anchor });
  }
  if (offsets.length < 2) return null;
  const median = (values: number[]): number => {
    const sorted = values.sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
  };
  const start = median(offsets.map(s => s.start));
  const end = median(offsets.map(s => s.end));
  const votes = offsets.filter(s => Math.abs(s.start - start) <= 8 && Math.abs(s.end - end) <= 8);
  if (votes.length <= offsets.length / 2 || start < -300 || end > 360) return null;
  return { start, end };
}

export function episodesFromThemes(
  duration: number,
  title: string,
  known: readonly SkipSegment[],
): TimeRange[] {
  if (known.length < 2 || NON_EPISODE.test(normalizeTitle(title))) return [];
  const count = Math.round(duration / STANDARD_EPISODE_SECONDS);
  if (count < 2 || duration / count < 1250 || duration / count > 1600) return [];
  const episodes = splitEpisodes(0, duration, count);
  return recurringTheme('intro', episodes, known) || recurringTheme('outro', episodes, known)
    ? episodes : [];
}

export function estimateThemes(episode: TimeRange): SkipSegment[] {
  const { start, end } = episode;
  const scale = Math.min(1, (end - start) / 1100);
  return [
    { start, end: start + Math.round(240 * scale), type: 'intro', source: 'heuristic' },
    { start: end - Math.round(210 * scale), end: end - 20, type: 'outro', source: 'heuristic', skipLimit: end },
  ];
}

export function themeOmitted(label: string, type: SegmentType): boolean {
  const omission = /\b(?:no|without|khong(?: co)?|(?:da )?cat|da bo) (?:nhac )?(op|ed|intro|outro|opening|ending|mo dau|ket thuc)\b(?:\s*[/&+]\s*(op|ed|intro|outro|opening|ending)\b)?/.exec(label);
  if (!omission) return false;
  const terms = type === 'intro' ? ['intro', 'opening', 'op', 'mo dau'] : ['outro', 'ending', 'ed', 'ket thuc'];
  return omission.slice(1).some(term => terms.includes(term));
}

export function buildHeuristicSegments(duration: number, title = ''): SkipSegment[] {
  const label = normalizeTitle(title);
  return estimateEpisodes(duration, title).flatMap(estimateThemes)
    .filter(s => !themeOmitted(label, s.type));
}
