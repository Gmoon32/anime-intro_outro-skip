import type { SkipSegment } from '../types/segment.ts';
import { buildPreviewRefiner } from './previews.ts';

interface Tile {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isThumbnailTrack(track: TextTrack): boolean {
  return track.kind === 'metadata' && /^(?:thumbnails?|previews?|storyboards?)$/i.test(track.label.trim());
}

// Use the player's existing VTT sprite map. Ignore incomplete timelines,
// external assets, non-image URLs and playlists with one request per frame.
export function thumbnailMap(cues: TextTrackCueList, duration: number, base: string) {
  if (cues.length < 2 || cues.length > 10000 || cues[0]!.startTime > 0.1 ||
      Math.abs(cues[cues.length - 1]!.endTime - duration) > 10) return null;
  const step = duration > 20000 || duration / cues.length > 5 ? 10 : 5;
  const sheets = new Map<string, Tile[]>();
  let cursor = 0;
  for (let index = 0; index * step < duration; index++) {
    const time = index * step;
    while (cursor < cues.length && cues[cursor]!.endTime <= time) cursor++;
    const cue = cues[cursor];
    if (!(cue instanceof VTTCue) || cue.startTime > time + 0.1 || cue.endTime - cue.startTime > 11) return null;
    const match = /^(.{1,2048})#xywh=(?:pixel:)?(\d{1,4}),(\d{1,4}),(\d{1,3}),(\d{1,3})$/.exec(cue.text.trim());
    if (!match) return null;
    let url: URL;
    try {
      url = new URL(match[1]!, base);
    } catch {
      return null;
    }
    if (url.origin !== location.origin || !/^https?:$/.test(url.protocol) || url.username ||
        url.password || url.hash || !/\.(?:jpe?g|webp|png)$/i.test(url.pathname)) return null;
    const width = Number(match[4]);
    const height = Number(match[5]);
    if (width < 10 || height < 6 || width > 640 || height > 360) return null;
    const tiles = sheets.get(url.href) ?? [];
    tiles.push({ index, x: Number(match[2]), y: Number(match[3]), width, height });
    sheets.set(url.href, tiles);
    if (sheets.size > 32) return null;
  }
  return { step, sheets };
}

export function playerThumbnails(video: HTMLVideoElement) {
  for (const track of video.textTracks) {
    if (!isThumbnailTrack(track) || !track.cues?.length) continue;
    const element = Array.from(video.querySelectorAll('track')).find(el => el.track === track);
    const map = thumbnailMap(track.cues, video.duration, element?.src || video.baseURI);
    if (map) return { ...map, track };
  }
  return null;
}

export async function matchThumbnails(
  map: NonNullable<ReturnType<typeof playerThumbnails>>, estimates: SkipSegment[], signal: AbortSignal,
) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  const canvas = new OffscreenCanvas(10, 6);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const frames: Uint8Array[] = [];
  let total = 0;
  for (const [url, tiles] of map.sheets) {
    const response = await fetch(url, {
      credentials: 'omit', mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer', signal: request,
    });
    if (!response.ok || !/^image\/(?:jpeg|png|webp)\b/i.test(response.headers.get('content-type') ?? '') ||
        Number(response.headers.get('content-length')) > 2_000_000) return null;
    const blob = await response.blob();
    total += blob.size;
    if (blob.size > 2_000_000 || total > 8_000_000) return null;
    const image = await createImageBitmap(blob);
    try {
      if (image.width * image.height > 12_000_000) return null;
      for (const { index, x, y, width, height } of tiles) {
        if (x + width > image.width || y + height > image.height) return null;
        ctx.drawImage(image, x, y, width, height, 0, 0, 10, 6);
        const data = ctx.getImageData(0, 0, 10, 6).data;
        frames[index] = Uint8Array.from(data.filter((_, i) => i % 4 !== 3));
        if ((index + 1) % 100 === 0) {
          await new Promise(resolve => setTimeout(resolve, 0));
          request.throwIfAborted();
        }
      }
    } finally {
      image.close();
    }
  }
  return buildPreviewRefiner(estimates, frames, map.step, request);
}
