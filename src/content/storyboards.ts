import type { SkipSegment } from '../types/segment.ts';
import { normalizeTitle } from './episodes.ts';
import { buildPreviewRefiner, compareSingle, type EpisodeSamples, type PreviewRefiner } from './previews.ts';

const PLAYER_MARKER = 'var ytInitialPlayerResponse = ';
const VIDEO_ID = /^[\w-]{11}$/;

interface PlayerInfo {
  videoDetails?: { videoId?: string; title?: string; channelId?: string; lengthSeconds?: string };
  storyboards?: { playerStoryboardSpecRenderer?: { spec?: string } };
}

// Parse only the JSON value. Never execute scripts or load URLs from links.
function readPlayer(raw: string, id: string): PlayerInfo | null {
  const marker = raw.indexOf(PLAYER_MARKER);
  if (marker < 0) return null;
  const start = marker + PLAYER_MARKER.length;
  const end = raw.indexOf('};', start);
  if (end < start || end - start > 1_000_000) return null;
  try {
    const player = JSON.parse(raw.slice(start, end + 1)) as PlayerInfo;
    const spec = player.storyboards?.playerStoryboardSpecRenderer?.spec;
    if (player.videoDetails && player.videoDetails.videoId !== id) return null;
    return typeof spec === 'string' && spec.includes('/sb/' + id + '/') ? player : null;
  } catch {
    return null;
  }
}

async function fetchPlayer(id: string, signal: AbortSignal): Promise<PlayerInfo | null> {
  if (!VIDEO_ID.test(id) || location.protocol !== 'https:' ||
      !['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(location.hostname)) return null;
  const response = await fetch('/watch?v=' + id, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html') ||
      Number(response.headers.get('content-length')) > 5_000_000) return null;
  const page = await response.text();
  return page.length <= 5_000_000 ? readPlayer(page, id) : null;
}

async function currentPlayer(id: string, signal: AbortSignal): Promise<PlayerInfo | null> {
  for (const script of document.scripts) {
    const player = readPlayer(script.textContent ?? '', id);
    if (player) return player;
  }
  // In-page navigation leaves the original inline script in the document.
  return fetchPlayer(id, signal);
}

function previewGrid(player: PlayerInfo, videoId: string, duration: number) {
  const spec = player.storyboards?.playerStoryboardSpecRenderer?.spec;
  if (!spec || spec.length > 8192 || !Number.isFinite(duration)) return null;
  const [base, ...levels] = spec.split('|');
  if (!base) return null;
  const url = new URL(base);
  if (url.origin !== 'https://i.ytimg.com' || url.username || url.password ||
      !url.pathname.startsWith('/sb/' + videoId + '/') ||
      !/\/storyboard\d+_L\$L\/\$N\.jpg$/.test(url.pathname)) return null;
  const sheetUrl = (level: number, name: string, signature: string) => {
    const sheet = new URL(url.href);
    sheet.searchParams.set('sigh', signature);
    return sheet.href.replace('$L', String(level)).replace('$N', name);
  };
  let overview: string | undefined;
  for (const [level, description] of levels.entries()) {
    const [width, height, count, cols, rows, ms, pattern, signature] = description.split('#');
    if (description.startsWith('48#27#100#10#10#0#') && pattern === 'default' && signature) {
      overview = sheetUrl(level, pattern, signature);
    }
    const step = Number(ms) / 1000;
    const size = Number(count);
    if (width !== '80' || height !== '45' || cols !== '10' || rows !== '10' ||
        pattern !== 'M$M' || !signature || !Number.isInteger(size) || size < 1 || size > 4000 ||
        !(step >= 5 && step <= 10) || Math.abs(size * step - duration) > 3 * step) continue;
    return { step, size, overview, sheet: (i: number) => sheetUrl(level, 'M' + i, signature) };
  }
  return null;
}

async function sampleSheet(url: string, count: number, signal: AbortSignal, width = 80, height = 45): Promise<Uint8Array[]> {
  const response = await fetch(url, {
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
  });
  // The CDN can negotiate WebP for the same .jpg grid.
  const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (!response.ok || (type !== 'image/jpeg' && type !== 'image/webp')) {
    throw new Error('No preview');
  }
  const blob = await response.blob();
  if (blob.size > 200_000) throw new Error('Unexpected preview size');
  const image = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(200, 120);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  try {
    // The last sheet can be a partial row. Preserve its tile scale.
    if (!ctx || image.width % width || image.height % height ||
        image.width > 10 * width || image.width < Math.min(count, 10) * width ||
        image.height > 10 * height || image.height < Math.ceil(count / 10) * height) {
      throw new Error('Invalid grid');
    }
    // Reduce in two passes so thin credits and line art don't dominate
    // individual pixels of the 10 x 6 comparison grid.
    ctx.drawImage(image, 0, 0, image.width * 20 / width, image.height * 12 / height);
    ctx.drawImage(canvas, 0, 0, 100, 60);
  } finally {
    image.close();
  }
  return Array.from({ length: count }, (_, i) => {
    const rgba = ctx.getImageData((i % 10) * 10, Math.floor(i / 10) * 6, 10, 6).data;
    return Uint8Array.from(rgba.filter((_, j) => j % 4 !== 3));
  });
}

async function sampleGrid(grid: NonNullable<ReturnType<typeof previewGrid>>, signal: AbortSignal) {
  const frames: Uint8Array[] = [];
  const sheets = Math.ceil(grid.size / 100);
  for (let i = 0; i < sheets; i += 3) {
    const batch = Array.from({ length: Math.min(3, sheets - i) },
      (_, j) => sampleSheet(grid.sheet(i + j), Math.min(100, grid.size - (i + j) * 100), signal));
    for (const sheet of await Promise.all(batch)) frames.push(...sheet);
  }
  signal.throwIfAborted();
  return frames;
}

function seriesEpisode(title: string) {
  const label = normalizeTitle(title);
  const episode = /\b(?:tap|episode|ep)\.?\s*#?(\d{1,4})\b/.exec(label);
  if (!episode || !/\b(?:anime|viet sub|viet dub|long tieng)\b/.test(label) ||
      /\b(?:khoanh khac|trailer|pv|review|tong hop|tron bo)\b/.test(label)) return null;
  const series = label.replace(episode[0], '#');
  return { series, number: Number(episode[1]) };
}

export function isSingleAnime(title: string, duration: number): boolean {
  return duration >= 1000 && duration <= 1800 && seriesEpisode(title) !== null;
}

async function relatedEpisodes(videoId: string, series: string, number: number, signal: AbortSignal) {
  // Recommendations can render a few seconds after the player. Never
  // follow arbitrary hrefs, including external links in descriptions.
  const candidates = new Map<string, number>();
  for (let attempt = 0; attempt < 12; attempt++) {
    signal.throwIfAborted();
    const links = document.querySelectorAll<HTMLAnchorElement>(
      '#related a[href*="/watch?"], #secondary a[href*="/watch?"], ytd-playlist-panel-renderer a[href*="/watch?"]',
    );
    for (const link of links) {
      const title = link.title || link.textContent?.trim();
      if (!title || title.length > 200) continue;
      const episode = seriesEpisode(title);
      if (!episode || episode.series !== series) continue;
      const distance = Math.abs(episode.number - number);
      if (!distance || distance > 5) continue;
      const url = new URL(link.href);
      const id = url.searchParams.get('v');
      if (url.origin === location.origin && url.pathname === '/watch' && id && id !== videoId && VIDEO_ID.test(id)) {
        candidates.set(id, episode.number);
      }
    }
    if (candidates.size >= 2 || (candidates.size && attempt >= 4)) break;
    await new Promise(resolve => setTimeout(resolve, 450));
  }
  return [...candidates].sort((a, b) => Math.abs(a[1] - number) - Math.abs(b[1] - number)).slice(0, 2);
}

async function compareEpisodes(
  player: PlayerInfo, grid: NonNullable<ReturnType<typeof previewGrid>>,
  segments: readonly SkipSegment[], signal: AbortSignal,
): Promise<PreviewRefiner | null> {
  const details = player.videoDetails;
  if (!details?.videoId || !details.title || !details.channelId) return null;
  const episode = seriesEpisode(details.title);
  if (!episode) return null;
  const nearby = await relatedEpisodes(details.videoId, episode.series, episode.number, signal);
  let current: EpisodeSamples | undefined;
  const references: EpisodeSamples[] = [];
  let refine: PreviewRefiner | null = null;
  for (const [id, number] of nearby) {
    try {
      const other = await fetchPlayer(id, signal);
      const info = other?.videoDetails;
      if (!other || !info?.title || info.channelId !== details.channelId) continue;
      const reference = seriesEpisode(info.title);
      const duration = Number(info.lengthSeconds);
      if (reference?.series !== episode.series || reference.number !== number ||
          duration < 1000 || duration > 1800 || Math.abs(duration - Number(details.lengthSeconds)) > 120) continue;
      const otherGrid = previewGrid(other, id, duration);
      if (!otherGrid || otherGrid.step !== grid.step) continue;
      current ??= { duration: Number(details.lengthSeconds), step: grid.step,
        frames: await sampleGrid(grid, signal) };
      const comparison: EpisodeSamples = { duration, step: grid.step, frames: await sampleGrid(otherGrid, signal) };
      references.push(comparison);
      refine = compareSingle(segments, current, ...references);
      if (refine(segments).length === segments.length) break;
      if (grid.overview && otherGrid.overview) {
        current.overview ??= await sampleSheet(grid.overview, 100, signal, 48, 27);
        comparison.overview = await sampleSheet(otherGrid.overview, 100, signal, 48, 27);
        refine = compareSingle(segments, current, ...references);
        if (refine(segments).length === segments.length) break;
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  return refine;
}

export async function checkPreviews(
  videoId: string, duration: number, segments: readonly SkipSegment[], signal: AbortSignal,
): Promise<PreviewRefiner | null> {
  if (!VIDEO_ID.test(videoId)) return null;
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const player = await currentPlayer(videoId, requestSignal);
  const grid = player && previewGrid(player, videoId, duration);
  if (!grid || !player) return null;
  if (duration < 2000) return compareEpisodes(player, grid, segments, requestSignal);
  const frames = await sampleGrid(grid, requestSignal);
  return buildPreviewRefiner(segments, frames, grid.step, requestSignal);
}
