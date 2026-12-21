import { extractChaptersFromText, parseChapterTimestamp, type ParsedChapter } from './detector.ts';
import { estimateEpisodes } from './episodes.ts';

const LISTS = '[data-chapters], .chapters, #chapters, .video-chapters, .chapter-list, [aria-label="Chapters" i]';
const MARKERS = '[data-start], [data-time], [data-start-time], [data-chapter-start]';
const STRUCTURED = 'script[type="application/ld+json"]';
const ranges = ['intro', 'outro', 'opening', 'ending'];
export const CHAPTER_ATTRIBUTES = [
  'data-start', 'data-end', 'data-time', 'data-start-time', 'data-end-time',
  'data-chapter-start', 'data-chapter-end', 'data-title', 'data-chapter', 'data-chapters',
  ...ranges.flatMap(name => ['data-' + name + '-start', 'data-' + name + '-end']),
];
export const SITE_METADATA = ['title', 'h1', LISTS, STRUCTURED, '[data-chapter-start]', '[data-chapter]'].join(', ');

export function siteTitle(video: HTMLVideoElement, fallback: string): string {
  // frameElement is null across origins. Do not transfer page data to an embed.
  const frame = window.frameElement;
  const owner = frame?.ownerDocument;
  const parent = owner && owner.querySelectorAll('iframe, video').length === 1 ? owner.title : '';
  const titles = [video.title, fallback, document.querySelector('h1')?.textContent, frame?.getAttribute('title'), parent];
  return titles.find(title => title && estimateEpisodes(video.duration, title).length > 1) ||
    video.title || fallback || parent;
}

function seconds(value: string | null): number | null {
  if (!value?.trim()) return null;
  const raw = value.trim();
  if (/^\d{1,6}(?:\.\d+)?$/.test(raw)) return Number(raw);
  return parseChapterTimestamp(raw);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function videoClips(json: string, src: string, duration: number): ParsedChapter[] {
  if (!src || json.length > 256000) return [];
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  const entries: unknown[] = Array.isArray(data) ? data :
    record(data) && Array.isArray(data['@graph']) ? data['@graph'] : [data];
  const chapters: ParsedChapter[] = [];
  for (const item of entries) {
    if (!record(item) || item['@type'] !== 'VideoObject' || item.contentUrl !== src) continue;
    for (const clip of Array.isArray(item.hasPart) ? item.hasPart : [item.hasPart]) {
      if (!record(clip) || clip['@type'] !== 'Clip' || typeof clip.name !== 'string' || clip.name.length > 200) continue;
      if (!['number', 'string'].includes(typeof clip.startOffset) || !['number', 'string'].includes(typeof clip.endOffset)) continue;
      const start = seconds(String(clip.startOffset));
      const end = seconds(String(clip.endOffset));
      if (start !== null && end !== null && end <= duration && end > start && end - start <= 180) {
        chapters.push({ title: clip.name, start, end });
      }
    }
  }
  return chapters;
}

function readRanges(el: Element, chapters: ParsedChapter[], duration: number): void {
  for (const title of ranges) {
    const start = seconds(el.getAttribute('data-' + title + '-start'));
    const end = seconds(el.getAttribute('data-' + title + '-end'));
    if (start !== null && end !== null && end <= duration + 1 && end > start && end - start <= 180) {
      chapters.push({ title, start, end: Math.min(end, duration) });
    }
  }
}

function readList(list: Element, chapters: ParsedChapter[]): void {
  const markers = list.querySelectorAll(MARKERS);
  if (markers.length) {
    for (const el of markers) {
      const start = seconds(el.getAttribute('data-chapter-start') ?? el.getAttribute('data-start') ??
        el.getAttribute('data-start-time') ?? el.getAttribute('data-time'));
      const rawEnd = el.getAttribute('data-chapter-end') ?? el.getAttribute('data-end') ?? el.getAttribute('data-end-time');
      const end = seconds(rawEnd);
      const title = (el.getAttribute('data-chapter') || el.getAttribute('data-title') || el.textContent)?.trim();
      if (!title || title.length > 200 || start === null || (rawEnd !== null && (end === null || end <= start))) continue;
      chapters.push(end === null ? { title, start } : { title, start, end });
    }
    return;
  }
  const rows = list.querySelectorAll('li, [role="listitem"]');
  const text = rows.length ? Array.from(rows, row => row.textContent).join('\n') :
    list instanceof HTMLElement ? list.innerText : list.textContent;
  if (text && text.length <= 32000) chapters.push(...extractChaptersFromText(text));
}

// Only accept markers associated with the active player. Never scan
// arbitrary page text, comments or recommendations for timestamps.
export function readSiteChapters(video: HTMLVideoElement, player: HTMLElement): ParsedChapter[] {
  const chapters: ParsedChapter[] = [];
  readRanges(video, chapters, video.duration);
  readRanges(player, chapters, video.duration);
  if (/^https?:/.test(video.currentSrc)) {
    for (const script of document.querySelectorAll(STRUCTURED)) {
      chapters.push(...videoClips(script.textContent ?? '', video.currentSrc, video.duration));
    }
  }
  const root = video.getRootNode() as Document | ShadowRoot;
  const scope = root.querySelectorAll('video').length === 1 ? root : player;
  if (scope.querySelectorAll('video').length !== 1) return chapters;
  for (const list of scope.querySelectorAll(LISTS)) {
    if (!list.parentElement?.closest(LISTS)) readList(list, chapters);
  }
  return chapters;
}
