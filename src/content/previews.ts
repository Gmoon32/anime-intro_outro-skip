import type { SkipSegment } from '../types/segment.ts';
import { estimateThemes } from './episodes.ts';

interface Match {
  score: number;
  start: number;
  end: number;
}

function similar(a: Uint8Array, b: Uint8Array, tolerance = 28): boolean {
  let distance = 0;
  const limit = a.length * tolerance;
  for (let i = 0; i < a.length; i++) {
    distance += Math.abs(a[i]! - b[i]!);
    if (distance > limit) return false;
  }
  return true;
}

interface Sample {
  time: number;
  tile: Uint8Array;
}

// The overview grid and the regular grid are sampled at different times.
// For missed songs, look for a consistent offset across both timelines.
export function matchInterleaved(left: readonly Sample[], right: readonly Sample[]) {
  let best: Match | null = null;
  for (const first of left) {
    for (const other of right) {
      if (!similar(first.tile, other.tile, 19)) continue;
      const delta = other.time - first.time;
      let previous = first;
      let lastRight = other.time;
      let hits = 1;
      let close = Number(similar(first.tile, other.tile, 12));
      for (const sample of left) {
        const span = sample.time - first.time;
        if (span > 85) break;
        if (sample.time - previous.time < 6 || similar(sample.tile, previous.tile, 18)) continue;
        const aligned = right.find(r => r.time - lastRight >= 6 &&
          Math.abs(r.time - sample.time - delta) <= 4 && similar(sample.tile, r.tile, 19));
        if (!aligned) continue;
        previous = sample;
        lastRight = aligned.time;
        hits++;
        if (similar(sample.tile, aligned.tile, 12)) close++;
        if (hits < 4 || close < 2 || span < 55) continue;
        const score = (hits + close) * 100 + span;
        if (!best || score > best.score) best = { score, start: first.time, end: sample.time + 5 };
      }
    }
  }
  return best && { start: best.start, end: best.end };
}

// Align consecutive samples, allowing occasional mismatches (e.g. credits).
// Matching black frames, static backgrounds or a single logo is insufficient.
function matchWindows(
  a: SkipSegment,
  b: Pick<SkipSegment, 'start' | 'end' | 'skipLimit'>,
  frames: readonly Uint8Array[],
  step: number,
  confirmed = false,
): [Match, Match] | null {
  const left = Math.ceil(a.start / step);
  const right = Math.ceil(b.start / step);
  const leftEnd = Math.min(frames.length, Math.ceil((a.skipLimit ?? a.end) / step));
  const rightEnd = Math.min(frames.length, Math.ceil((b.skipLimit ?? b.end) / step));
  const minimum = Math.ceil(60 / step);
  const maxSamples = Math.round(90 / step);
  let best: [Match, Match] | null = null;
  for (let delta = right - leftEnd + minimum; delta <= rightEnd - left - minimum; delta++) {
    const from = Math.max(left, right - delta);
    const to = Math.min(leftEnd, rightEnd - delta);
    const hits: { index: number; close: boolean }[] = [];
    for (let i = from; i < to; i++) {
      if (!similar(frames[i]!, frames[i + delta]!, confirmed ? 31 : 28)) continue;
      // A slow pan often yields adjacent, nearly identical tiles. Exclude
      // sustained stills, but retain pairs within a changing sequence.
      if ((i >= from + 2 && similar(frames[i]!, frames[i - 2]!, 5) && similar(frames[i]!, frames[i - 1]!, 5)) ||
          (i + 2 < to && similar(frames[i]!, frames[i + 2]!, 5) && similar(frames[i]!, frames[i + 1]!, 5))) continue;
      hits.push({ index: i, close: similar(frames[i]!, frames[i + delta]!, 19) });
    }
    // Slide instead of extending a match indefinitely through network
    // logos, next-episode cards or the next song at an episode boundary.
    for (const [position, hit] of hits.entries()) {
      const first = hit.index;
      let last = first;
      let changes = 0;
      let closeHits = Number(hit.close);
      for (let j = position + 1; j < hits.length; j++) {
        const { index, close } = hits[j]!;
        const span = index - first + 1;
        if (span > maxSamples || (!confirmed && (index - last) * step > 20)) break;
        if (!similar(frames[index]!, frames[last]!, 15) &&
            !similar(frames[index + delta]!, frames[last + delta]!, 15)) changes++;
        last = index;
        if (close) closeHits++;
        const count = j - position + 1;
        if (span < minimum) continue;
        if (confirmed) {
          if (count < Math.max(3, minimum / 2) || closeHits < 2 || changes < 2) continue;
        } else if (count < minimum || count < span * 0.7 || changes < 3) {
          continue;
        }
        const score = count * 3 - span + closeHits;
        if (best && best[0].score >= score) continue;
        const range = (shift: number) => ({
          score, start: (first + shift) * step, end: (last + shift + 0.5) * step,
        });
        best = [range(0), range(delta)];
      }
    }
  }
  return best;
}

export type PreviewRefiner = (segments: readonly SkipSegment[]) => SkipSegment[];

function windowKey(segment: SkipSegment): string {
  return [segment.source, segment.type, segment.start, segment.end, segment.skipLimit].join(':');
}

// A long finale can move the last estimated cut by several minutes. Trust
// a different interval only if repeated imagery supports it across the run.
function alignCuts(segments: readonly SkipSegment[], frames: readonly Uint8Array[], step: number) {
  const count = segments.length / 2;
  const duration = segments.at(-1)?.skipLimit;
  if (!duration || count < 6 || !Number.isInteger(count)) return segments;
  const average = duration / count;
  const split = (period: number) => Array.from({ length: count }, (_, i) => ({
    start: Math.round(i * period),
    end: i + 1 === count ? duration : Math.round((i + 1) * period),
  })).flatMap(estimateThemes);
  const estimated = split(average);
  if (segments.some((s, i) => windowKey(s) !== windowKey(estimated[i]!))) return segments;

  for (const stride of [Math.floor(average / step), Math.ceil(average / step)]) {
    const drift = duration - stride * step * count;
    if (Math.abs(drift) < 30 || Math.abs(drift) > 300) continue;
    let votes = 0;
    for (let episode = 1; episode < count; episode++) {
      const cut = episode * stride;
      let hits = 0;
      let changes = 0;
      let previous: Uint8Array | undefined;
      for (let i = Math.max(stride, cut - Math.ceil(120 / step)); i < cut + Math.ceil(120 / step); i++) {
        const tile = frames[i];
        if (!tile || !similar(tile, frames[i - stride]!, 16)) continue;
        if (previous && !similar(tile, previous, 20)) changes++;
        previous = tile;
        hits++;
      }
      if (hits * step >= 50 && changes >= 3) votes++;
    }
    if (votes < (count - 1) * 0.65) continue;
    return split(stride * step);
  }
  return segments;
}

export async function buildPreviewRefiner(
  segments: readonly SkipSegment[],
  frames: readonly Uint8Array[],
  step: number,
  signal?: AbortSignal,
): Promise<PreviewRefiner> {
  signal?.throwIfAborted();
  // Yield between batches so playback and navigation remain responsive
  // while comparing hundreds of episode pairs on the main thread.
  let deadline = performance.now() + 8;
  const yieldToPlayer = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    deadline = performance.now() + 8;
  };
  const aligned = alignCuts(segments, frames, step);
  // Extend only the visual search. The suggested fallback must never grow.
  const search = aligned.map(s => s.type === 'intro' && s.source === 'heuristic' && !s.skipLimit && s.end - s.start === 240
    ? { ...s, end: s.start + 360 } : s);
  const result = new Map<string, SkipSegment | null>();
  const openings: Match[] = [];
  for (const type of ['intro', 'outro'] as const) {
    // Only adjust wide fallback windows. Explicit markers, captions and
    // narrow estimates from known chapter offsets take precedence.
    const windows = search.filter(s => s.source === 'heuristic' && s.type === type && s.end - s.start >= 160);
    const matches = new Map<SkipSegment, Match>();
    for (const [i, a] of windows.entries()) {
      for (const b of windows.slice(i + 1)) {
        if (performance.now() >= deadline) await yieldToPlayer();
        const pair = matchWindows(a, b, frames, step);
        if (!pair) continue;
        if ((matches.get(a)?.score ?? 0) < pair[0].score) matches.set(a, pair[0]);
        if ((matches.get(b)?.score ?? 0) < pair[1].score) matches.set(b, pair[1]);
      }
    }
    const confirmed = [...matches.values()];
    if (type === 'intro') openings.push(...confirmed);
    for (const window of windows) {
      if (performance.now() >= deadline) await yieldToPlayer();
      const key = windowKey(segments[search.indexOf(window)]!);
      let match = matches.get(window);
      if (!match) {
        for (const reference of confirmed) {
          const partial = matchWindows(window, reference, frames, step, true)?.[0];
          if (partial && partial.score > (match?.score ?? -Infinity)) match = partial;
        }
      }
      // An opening sometimes plays over the first episode's end credits.
      // Match only a full sequence at the end, never a few isolated frames.
      if (!match && type === 'outro') {
        for (const reference of openings) {
          const reprise = matchWindows(window, reference, frames, step, true)?.[0];
          if (reprise && reprise.score >= 10 && reprise.score > (match?.score ?? 0)) match = reprise;
        }
      }
      if (match) {
        const end = Math.min(match.end, window.skipLimit ?? window.end);
        result.set(key, { type, source: 'heuristic', start: match.start, end });
      } else if (matches.size >= windows.length / 2 || aligned !== segments) {
        result.set(key, null);
      }
    }
  }
  // When the same series provides positive evidence, avoid presenting
  // unverified multi-minute guesses for the remaining slots as songs.
  if ([...result.values()].filter(Boolean).length >= segments.length / 2) {
    for (const s of segments) {
      if (s.source === 'heuristic' && s.end - s.start >= 160 && !result.has(windowKey(s))) {
        result.set(windowKey(s), null);
      }
    }
  }
  return useMatches(result);
}

function useMatches(result: Map<string, SkipSegment | null>): PreviewRefiner {
  // Late chapters can replace one window without invalidating every other
  // episode. Keep only the small map, not the decoded preview frames.
  return current => {
    const kept = current.filter(s => !result.has(windowKey(s)));
    for (const s of current) {
      const match = result.get(windowKey(s));
      if (match && !kept.some(k => k.start < match.end && (k.skipLimit ?? k.end) > match.start)) {
        kept.push(match);
      }
    }
    return kept.sort((a, b) => a.start - b.start);
  };
}

export interface EpisodeSamples {
  duration: number;
  step: number;
  frames: Uint8Array[];
  overview?: Uint8Array[];
}

function samples(episode: EpisodeSamples, window: Pick<SkipSegment, 'start' | 'end' | 'skipLimit'>): Sample[] {
  const { frames, step, overview = [], duration } = episode;
  return [
    ...frames.map((tile, i) => ({ time: i * step, tile })),
    ...overview.map((tile, i) => ({ time: Math.round(i * duration / overview.length), tile })),
  ].filter(s => s.time >= window.start && s.time < (window.skipLimit ?? window.end))
    .sort((a, b) => a.time - b.time);
}

export function compareSingle(
  segments: readonly SkipSegment[], episode: EpisodeSamples, ...references: EpisodeSamples[]
): PreviewRefiner {
  const offset = episode.frames.length * episode.step;
  const result = new Map<string, SkipSegment | null>();
  for (const segment of segments) {
    if (segment.source !== 'heuristic' || segment.end - segment.start < 160) continue;
    const intro = segment.type === 'intro';
    const window = intro && !segment.skipLimit && segment.end === 240 ? { ...segment, end: 360 } : segment;
    let best: Match | undefined;
    for (const other of references) {
      const reference = intro ? { start: 0, end: 360 } : { start: other.duration - 210, end: other.duration };
      const shifted = { start: offset + reference.start, end: offset + reference.end };
      const joined = [...episode.frames, ...other.frames];
      const match = matchWindows(window, shifted, joined, episode.step)?.[0];
      if (match && match.score > (best?.score ?? 0)) best = match;
      if (!best && episode.overview && other.overview) {
        const range = matchInterleaved(samples(episode, window), samples(other, reference));
        if (range) best = { ...range, score: 0 };
      }
    }
    // A completed comparison with no supporting frames should not expose
    // a four-minute Skip Intro prompt over the prologue.
    result.set(windowKey(segment), best ? {
      type: segment.type, source: 'heuristic', start: best.start,
      end: Math.min(best.end, window.skipLimit ?? window.end),
    } : null);
  }
  return useMatches(result);
}
