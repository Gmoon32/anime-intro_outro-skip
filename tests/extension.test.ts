import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type SkipConfig } from '../src/types/config.ts';
import type { SkipSegment } from '../src/types/segment.ts';
import {
  sanitizeConfig,
  getConfig,
  saveConfig,
  onConfigChange,
} from '../src/utils/storage.ts';
import {
  parseChapterTimestamp,
  mergeSegments,
  buildHeuristicSegments,
  findActiveSegment,
  detectSegments,
  resolveSegments,
  extractChaptersFromText,
  detectSegmentsFromChapters,
  extractEpisodeCountFromTitle,
} from '../src/content/detector.ts';
import {
  skipTo,
  skipBy,
  undo,
  resetUndoState,
  hasUndoState,
  isYouTubeHostname,
  isSupportedPage,
  getActivePlayerTarget,
} from '../src/content/player.ts';
import { registerHotkeys } from '../src/content/hotkeys.ts';
import { videoClips } from '../src/content/siteChapters.ts';
import { buildPreviewRefiner, compareSingle, matchInterleaved } from '../src/content/previews.ts';

type ChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

function setupChromeStorageMock(initial: Partial<SkipConfig> = {}) {
  let store: Record<string, unknown> = { ...initial };
  const listeners = new Set<ChangeListener>();

  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      sync: {
        async get(defaults: Record<string, unknown>) {
          return { ...defaults, ...store };
        },
        async set(items: Record<string, unknown>) {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [k, v] of Object.entries(items)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = v;
          }
          for (const listener of listeners) {
            listener(changes, 'sync');
          }
        },
      },
      onChanged: {
        addListener(fn: ChangeListener) {
          listeners.add(fn);
        },
        removeListener(fn: ChangeListener) {
          listeners.delete(fn);
        },
      },
    },
  };
}

interface MockVideo {
  readyState: number;
  duration: number;
  currentTime: number;
  paused?: boolean;
  parentElement?: unknown;
}

function setupMockDom(options: {
  hostname?: string;
  pathname?: string;
  youtubePlayer?: boolean;
  video?: MockVideo | null;
  chapters?: Array<{ title: string; time: string }>;
}) {
  const video = options.video ?? null;
  const genericWrapper = { nodeType: 1, parentElement: null };
  if (video && !video.parentElement) {
    video.parentElement = genericWrapper;
  }

  const player =
    options.youtubePlayer !== false && video
      ? {
          querySelector(selector: string) {
            return selector === 'video' ? video : null;
          },
        }
      : null;

  const chapterElements = (options.chapters ?? []).map((ch) => ({
    querySelector(selector: string) {
      if (selector.includes('h4')) {
        return { textContent: ch.title };
      }
      if (selector.includes('#time')) {
        return { textContent: ch.time };
      }
      return null;
    },
  }));

  const listeners = new Map<string, Array<(e: unknown) => void>>();

  (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class MockHTMLElement {
    tagName = 'DIV';
    isContentEditable = false;
  };

  (globalThis as unknown as { document: unknown }).document = {
    body: genericWrapper,
    documentElement: { nodeType: 1 },
    fullscreenElement: null,
    querySelector(selector: string) {
      if (selector === '#movie_player.html5-video-player' || selector === '.html5-video-player') {
        return player;
      }
      if (selector === 'video') {
        return video;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'ytd-macro-markers-list-item-renderer') {
        return chapterElements;
      }
      if (selector === 'video') {
        return video ? [video] : [];
      }
      return [];
    },
  };

  (globalThis as unknown as { window: unknown }).window = {
    location: {
      hostname: options.hostname ?? 'www.youtube.com',
      pathname: options.pathname ?? '/watch',
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    dispatchKeyDown(event: Record<string, unknown>) {
      const list = listeners.get('keydown') ?? [];
      for (const fn of list) {
        fn(event);
      }
    },
  };
}

describe('storage & config', () => {
  beforeEach(() => {
    setupChromeStorageMock();
  });

  it('sanitizes skipSeconds, hotkey, enabled, and autoDetect safely', () => {
    assert.deepEqual(sanitizeConfig(undefined), DEFAULT_CONFIG);
    assert.deepEqual(
      sanitizeConfig({ skipSeconds: 999, hotkey: '  K ', enabled: false, autoDetect: false }),
      { skipSeconds: 300, hotkey: 'k', enabled: false, autoDetect: false },
    );
    assert.deepEqual(
      sanitizeConfig({ skipSeconds: 1, hotkey: '' }),
      { skipSeconds: 5, hotkey: 's', enabled: true, autoDetect: true },
    );
  });

  it('persists config and notifies onConfigChange listeners', async () => {
    const observed: SkipConfig[] = [];
    const unsubscribe = onConfigChange((cfg) => {
      observed.push(cfg);
    });

    const initial = await getConfig();
    assert.deepEqual(initial, DEFAULT_CONFIG);

    const saved = await saveConfig({ skipSeconds: 145, hotkey: 'N', autoDetect: false });
    assert.deepEqual(saved, {
      skipSeconds: 145,
      hotkey: 'n',
      enabled: true,
      autoDetect: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(observed.length, 1);
    assert.deepEqual(observed[0], saved);

    unsubscribe();
    await saveConfig({ enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(observed.length, 1);
  });
});

describe('3-tier detector', () => {
  it('uses only bounded Clip offsets of the active VideoObject and rejects unrelated structured data', () => {
    const video = {
      '@type': 'VideoObject', contentUrl: 'https://media.example/episode.mp4',
      hasPart: [
        { '@type': 'Clip', name: 'Opening', startOffset: '76.5', endOffset: 165 },
        { '@type': 'Clip', name: 'Ending', startOffset: 1301, endOffset: 1390 },
        { '@type': 'Clip', name: 'Intro', startOffset: 300, endOffset: 1120 },
        { '@type': 'Clip', name: 'Intro', startOffset: -5, endOffset: 52 },
      ],
    };
    const other = { ...video, contentUrl: 'https://media.example/other.mp4' };
    const data = JSON.stringify({ '@graph': [other, video] });
    assert.deepEqual(videoClips(data, video.contentUrl, 1420), [
      { title: 'Opening', start: 76.5, end: 165 },
      { title: 'Ending', start: 1301, end: 1390 },
    ]);
    assert.deepEqual(videoClips(data, 'https://media.example/another.mp4', 1420), []);
    assert.deepEqual(videoClips('{', video.contentUrl, 1420), []);
  });

  it('never treats the whole story between sparse OP and ED markers as a skippable chapter', () => {
    const segments = detectSegmentsFromChapters([
      { start: 45, title: 'OP' }, { start: 1320, title: 'ED' },
      { start: 1410, title: 'Preview' }, { start: 2000, title: 'Outro' },
    ], 1420);
    assert.deepEqual(segments, [
      { start: 45, end: 135, type: 'intro', source: 'heuristic' },
      { start: 1320, end: 1410, type: 'outro', source: 'chapters' },
    ]);
    assert.equal(findActiveSegment(segments, 500), null);
  });

  it('recognizes localized and numbered songs, preserving cold opens, post-credits scenes and previews', () => {
    for (const [intro, outro] of [
      ['Nhạc mở đầu', 'Bài hát kết thúc'], ['OP2', 'ED01'],
      ['オープニング', 'エンディング'], ['片头曲', '片尾曲'], ['Opening Credits', 'Closing Credits'],
    ] as const) {
      const segments = detectSegmentsFromChapters([
        { start: 0, title: 'Opening scene' },
        { start: 60, title: 'Tập 12' }, { start: 60, title: intro },
        { start: 150, title: 'End of Intro' },
        { start: 510, title: 'Ending explained' },
        { start: 1300, title: outro }, { start: 1390, title: 'Post-credits scene' },
      ], 1420);
      assert.deepEqual(segments, [
        { start: 60, end: 150, type: 'intro', source: 'chapters' },
        { start: 1300, end: 1390, type: 'outro', source: 'chapters' },
      ], intro);
    }
  });

  it('reads bracketed times, timestamp ranges, title-first lists and long minute counters', () => {
    const chapters = extractChaptersFromText([
      '📌 [00:00] Tập 01', '• 01:10 – 02:35 | OP', 'ED 1 (22:00 - 23:30)',
      'Tập 2: 23:45', '1:12:03 | Tập 4', '96:05 - Tập 5', '7:98 - invalid',
    ].join('\n'));
    assert.deepEqual(chapters, [
      { start: 0, title: 'Tập 01' }, { start: 70, end: 155, title: 'OP' },
      { start: 1320, end: 1410, title: 'ED 1' }, { start: 1425, title: 'Tập 2' },
      { start: 4323, title: 'Tập 4' }, { start: 5765, title: 'Tập 5' },
    ]);
    assert.equal(findActiveSegment(detectSegmentsFromChapters(chapters, 7200), 100)?.end, 155);
    assert.equal(parseChapterTimestamp('1:62:01'), null);
  });

  it('requires compilation evidence and respects title ranges without starting the next episode early', () => {
    for (const title of ['Tập 13 đến Tập 15', 'Episodes 01 — 03', 'Trọn bộ 7-9', '第1話～第3話', 'EP. 1 - 3']) {
      assert.equal(extractEpisodeCountFromTitle(title), 3, title);
      const segments = buildHeuristicSegments(4260, title);
      assert.equal(segments.length, 6, title);
      assert.equal(findActiveSegment(segments, 1418), null);
      assert.equal(findActiveSegment(segments, 1420)?.type, 'intro');
    }
    assert.equal(extractEpisodeCountFromTitle('Tập 12 - 1080p'), null);
    assert.deepEqual(buildHeuristicSegments(4260, 'Anime Movie'), []);
    assert.deepEqual(buildHeuristicSegments(4260, 'Review anime trọn bộ 3 tập'), []);
    assert.deepEqual(buildHeuristicSegments(1420, 'Podcast episode 8'), []);
    assert.equal(buildHeuristicSegments(780, 'Anime - Tập 03 [Việt Sub]').length, 2);
    assert.equal(buildHeuristicSegments(1560, 'Tập 01 - 02').length, 4);
  });

  it('anchors uneven episodes independently of scene chapters and fills missing markers between numbered episodes', () => {
    const segments = detectSegmentsFromChapters([
      { start: 0, title: 'Tập 01' },
      { start: 40, title: 'Opening' }, { start: 130, title: 'Cảnh A' },
      { start: 700, title: 'Cảnh B' },
      { start: 1370, title: 'Ep. 02' }, { start: 1610, title: 'Part A' },
      { start: 4160, title: 'ED', end: 4250 },
      { start: 4350, title: '第4話' },
    ], 5700);
    assert.deepEqual(segments.map(s => [s.start, s.type]), [
      [40, 'intro'], [1160, 'outro'], [1370, 'intro'], [2650, 'outro'],
      [2860, 'intro'], [4160, 'outro'], [4350, 'intro'], [5490, 'outro'],
    ]);
  });

  it('fills gaps per episode and per type, even when SponsorBlock only covers one late opening', async () => {
    setupMockDom({ chapters: [{ time: '45:00', title: 'Ending' }, { time: '46:30', title: 'Preview' }] });
    const original = globalThis.fetch;
    globalThis.fetch = async () => Response.json([
      { category: 'intro', segment: [290, 380] },
      { category: 'intro', segment: [290, 380] },
      { category: 'outro', segment: [470, 1300] },
      { category: 'outro', segment: [5000, 5060] },
    ]);
    try {
      const segments = await detectSegments('id', 4260, 'Trọn bộ Tập 1-3');
      assert.deepEqual(segments.map(s => [s.start, s.type, s.source]), [
        [290, 'intro', 'sponsorblock'], [1210, 'outro', 'heuristic'],
        [1420, 'intro', 'heuristic'], [2700, 'outro', 'chapters'],
        [2840, 'intro', 'heuristic'], [4050, 'outro', 'heuristic'],
      ]);
      setupMockDom({});
      const single = await detectSegments('ep', 1420, 'Tập 1');
      assert.deepEqual(single.map(s => s.start), [290, 1210]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('learns consistent opening offsets and ending distances within a compilation, ignoring an outlier', () => {
    const segments = detectSegmentsFromChapters([
      { title: 'Tập 1', start: 0 },
      { title: 'OP', start: 60, end: 150 }, { title: 'ED', start: 1280, end: 1370 },
      { title: 'Tập 2', start: 1400 },
      { title: 'OP', start: 1460, end: 1550 }, { title: 'ED', start: 2740, end: 2830 },
      { title: 'Tập 3', start: 2860 }, { title: 'OP', start: 3060, end: 3150 },
      { title: 'Tập 4', start: 4200 },
    ], 5640);
    assert.equal(findActiveSegment(segments, 4205), null);
    assert.equal(findActiveSegment(segments, 4285)?.type, 'intro');
    assert.equal(findActiveSegment(segments, 4285)?.source, 'heuristic');
    assert.equal(findActiveSegment(segments, 4400), null);
    assert.equal(findActiveSegment(segments, 5450), null);
    assert.equal(findActiveSegment(segments, 5530)?.type, 'outro');
    assert.equal(findActiveSegment(segments, 5620), null);
  });

  it('keeps the missing first and last episodes around partial chapter lists', () => {
    const markers = [{ start: 1430, title: 'Tập 02' }, { start: 2810, title: 'Tập 03' }];
    for (const [title, list] of [
      ['Tập 1-3', markers], ['Anime trọn bộ', [{ start: 0, title: 'Tập 01' }, markers[0]!]],
    ] as const) {
      const segments = resolveSegments(4260, title, list, []);
      const starts = segments.filter(s => s.type === 'intro').map(s => s.start);
      assert.deepEqual(starts, title === 'Tập 1-3' ? [0, 1430, 2810] : [0, 1430, 2845]);
    }
  });

  it('keeps story, preview and explicitly omitted themes outside the suggested skip', () => {
    const segments = resolveSegments(2840, 'Tập 1-2', [
      { start: 0, title: 'Tập 01 - Không có OP' },
      { start: 1350, title: 'Xem trước tập 2' },
      { start: 1420, title: 'Tập 02' },
      { start: 1505, title: 'Nội dung chính' },
      { start: 2750, title: 'No ED' },
    ], []);
    assert.deepEqual(segments.map(s => [s.start, s.end, s.type, s.skipLimit ?? s.end]), [
      [1210, 1350, 'outro', 1350], [1420, 1505, 'intro', 1505],
    ]);
    assert.deepEqual(resolveSegments(1420, 'Anime tập 7 [Đã cắt intro/outro]', [], []), []);
  });

  it('infers a compilation from repeated themes near episode boundaries, not arbitrary scenes', () => {
    const openings = [
      { title: 'Opening', start: 50, end: 140 },
      { title: 'OP 2', start: 1470, end: 1560 },
    ];
    const segments = detectSegmentsFromChapters(openings, 4260);
    assert.equal(segments.length, 6);
    assert.equal(findActiveSegment(segments, 2890)?.type, 'intro');
    assert.equal(findActiveSegment(segments, 2889), null);
    assert.equal(findActiveSegment(segments, 4130)?.type, 'outro');
    const scenes = [{ title: 'Scene A', start: 0 }, { title: 'Scene B', start: 1420 }];
    assert.deepEqual(detectSegmentsFromChapters(scenes, 2840), []);
    assert.equal(detectSegmentsFromChapters([...openings.slice(0, 1),
      { title: 'OP', start: 1680, end: 1770 }], 4260).length, 2);
  });

  it('distinguishes season and series numbers from episode counts, and supports episode-sized Part markers', () => {
    for (const title of ['Anime Phần 2 Tập 3', '[Anime] 86 Tập 1', 'Season 3 Episode 6']) {
      assert.equal(extractEpisodeCountFromTitle(title), null);
      assert.equal(buildHeuristicSegments(1420, title).length, 2);
    }
    assert.equal(extractEpisodeCountFromTitle('Anime S02E01 - S02E12'), 12);
    const parts = [{ start: 0, title: 'Part 1' }, { start: 1400, title: 'Phần 2' }];
    assert.equal(findActiveSegment(detectSegmentsFromChapters(parts, 2840), 1405)?.type, 'intro');
    assert.deepEqual(detectSegmentsFromChapters([{ title: 'Part 1', start: 0 }], 1420), []);
  });

  it('narrows fallback suggestions to sustained lyrics near the edges, ignoring dialogue and insert songs', () => {
    const song = (start: number) => Array.from({ length: 16 }, (_, i) => ({
      start: start + i * 5, end: start + i * 5 + 4, text: '♪ la la ♪',
    }));
    const cues = [
      { start: 5, end: 9, text: '[Music]' }, ...song(75), ...song(600),
      ...song(1305), ...song(1570), ...song(2600).map(c => ({ ...c, text: 'Ending' })),
    ];
    const segments = resolveSegments(2840, 'Tập 1-2', [], [], cues);
    assert.deepEqual(segments.map(s => [s.type, s.start, s.end, s.source]), [
      ['intro', 75, 154, 'heuristic'], ['outro', 1305, 1384, 'heuristic'],
      ['intro', 1570, 1649, 'heuristic'], ['outro', 2630, 2820, 'heuristic'],
    ]);
    const exact = resolveSegments(1420, 'Tập 1', [{ title: 'OP', start: 60, end: 150 }], [], cues);
    assert.equal(findActiveSegment(exact, 90)?.end, 150);
  });

  it('clips conflicting outro metadata at a real episode boundary and retains the next intro', () => {
    const segments = resolveSegments(2840, 'Tập 1-2', [
      { title: 'Tập 1', start: 0 },
      { title: 'Tập 2', start: 1425 },
      { title: 'OP', start: 1425, end: 1515 },
    ], [{ start: 1345, end: 1445, type: 'outro', source: 'sponsorblock' }]);
    assert.equal(findActiveSegment(segments, 1410)?.end, 1425);
    assert.equal(findActiveSegment(segments, 1425)?.source, 'chapters');
    assert.equal(findActiveSegment(segments, 1425)?.end, 1515);
  });

  it('recovers partially sampled openings only from confirmed sequences, not scattered logos', async () => {
    const base = buildHeuristicSegments(5680, 'Tập 1-4');
    const frames = Array.from({ length: 568 }, () => new Uint8Array([110, 110, 110]));
    for (let i = 0; i < 9; i++) {
      const frame = new Uint8Array([i * 27, 245 - 26 * i, (i % 2) * 190]);
      frames[4 + i] = frames[147 + i] = frame;
      if ([0, 2, 8].includes(i)) frames[290 + i] = frame;
      if ([0, 8].includes(i)) frames[430 + i] = frame;
    }
    const segments = (await buildPreviewRefiner(base, frames, 10))(base);
    assert.equal(findActiveSegment(segments, 2930)?.type, 'intro');
    assert.equal(findActiveSegment(segments, 3000), null);
    assert.equal(findActiveSegment(segments, 4340), null);
  });

  it('aligns uneven preview timestamps without counting duplicate frames or isolated cuts as a theme', () => {
    const tiles = [15, 80, 213, 116, 40].map(value => new Uint8Array([value, 235 - value, value]));
    const at = (times: number[]) => times.map((time, i) => ({ time, tile: tiles[i]! }));
    const left = at([110, 150, 157, 180, 190]);
    const right = at([200, 243, 250, 271, 280]);
    assert.deepEqual(matchInterleaved(left, right), { start: 110, end: 195 });
    assert.equal(matchInterleaved(left, at([200, 219, 230, 254, 280])), null);
    assert.equal(matchInterleaved(left, right.slice(0, 3)), null);
    assert.equal(matchInterleaved(left.map(s => ({ ...s, tile: tiles[0]! })),
      right.map(s => ({ ...s, tile: tiles[0]! }))), null);
  });

  it('withholds unverified guesses for singles while preserving stronger late evidence', () => {
    const base = buildHeuristicSegments(1420, 'Anime Tập 6');
    const episode = (color: number) => ({
      step: 10, duration: 1420, frames: Array.from({ length: 142 }, () => new Uint8Array([color])),
    });
    const current = episode(20);
    const other = episode(200);
    for (let i = 0; i < 9; i++) {
      current.frames[128 + i] = other.frames[133 + i] = new Uint8Array([i * 25]);
    }
    const refine = compareSingle(base, current, other);
    assert.equal(findActiveSegment(refine(base), 15), null);
    assert.equal(findActiveSegment(refine(base), 1320)?.end, 1365);
    assert.equal(findActiveSegment(refine(base), 1390), null);
    const late = resolveSegments(1420, 'Anime Tập 6', [{ title: 'Intro', start: 35, end: 125 }], []);
    assert.equal(findActiveSegment(refine(late), 90)?.source, 'chapters');
  });

  it('stops preview matching when the user leaves a compilation', async () => {
    const base = buildHeuristicSegments(4260, 'Anime Tập 1-3');
    const frames = Array.from({ length: 426 }, () => new Uint8Array([100]));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(async () => buildPreviewRefiner(base, frames, 10, controller.signal),
      { name: 'AbortError' });
  });

  it('corrects accumulated drift when a compilation has a longer final episode', async () => {
    const base = buildHeuristicSegments(36588, 'Anime trọn bộ');
    const frames = Array.from({ length: 3660 }, () => new Uint8Array([100, 100, 100]));
    for (let episode = 0; episode < 26; episode++) {
      for (let i = 0; i < 8; i++) {
        frames[episode * 140 + i] = new Uint8Array([i * 30, 250 - 25 * i, i % 2 * 180]);
        if (episode < 25) frames[episode * 140 + 131 + i] = new Uint8Array([230 - i * 31, i * 30, 90]);
      }
    }
    const refine = await buildPreviewRefiner(base, frames, 10);
    const segments = refine(base);
    assert.equal(findActiveSegment(segments, 35025)?.type, 'intro');
    assert.equal(findActiveSegment(segments, 35200), null);
    assert.equal(findActiveSegment(segments, 34950)?.type, 'outro');
    const late = { start: 34990, end: 35060, type: 'intro', source: 'chapters' } as const;
    const updated = refine([...base, late]);
    assert.equal(findActiveSegment(updated, 35025)?.source, 'chapters');
    assert.equal(updated.filter(s => s.start < 35060 && s.end > 34990).length, 1);
  });

  it('recognizes a slowly changing ending and excludes the next-episode card and repeated station logo', async () => {
    const base = buildHeuristicSegments(2840, 'Tập 7-8');
    const frames = Array.from({ length: 284 }, () => new Uint8Array([110, 110, 110]));
    for (const offset of [0, 142]) {
      for (const [i, color] of [20, 21, 155, 155, 72, 220, 219, 40, 39, 3, 250, 250].entries()) {
        frames[offset + 130 + i] = new Uint8Array([color, 255 - color, color]);
      }
    }
    const segments = (await buildPreviewRefiner(base, frames, 10))(base);
    assert.equal(findActiveSegment(segments, 1260), null);
    assert.equal(findActiveSegment(segments, 1310)?.type, 'outro');
    assert.equal(findActiveSegment(segments, 1380)?.end, 1385);
    assert.equal(findActiveSegment(segments, 1390), null);
  });

  it('labels the first episode’s closing use of a later opening as an outro and allows a long prologue', async () => {
    const base = buildHeuristicSegments(4260, 'Tập 1-3');
    const frames = Array.from({ length: 426 }, () => new Uint8Array([100, 100, 100]));
    for (const offset of [132, 164, 290]) {
      for (let i = 0; i < 9; i++) {
        frames[offset + i] = new Uint8Array([i * 27, 245 - 26 * i, (i % 2) * 190]);
      }
    }
    const segments = (await buildPreviewRefiner(base, frames, 10))(base);
    assert.equal(findActiveSegment(segments, 30), null);
    assert.equal(findActiveSegment(segments, 1240), null);
    assert.equal(findActiveSegment(segments, 1370)?.type, 'outro');
    assert.equal(findActiveSegment(segments, 1410), null);
    assert.equal(findActiveSegment(segments, 1440), null);
    assert.equal(findActiveSegment(segments, 1680)?.end, 1725);
    const late = resolveSegments(4260, 'Tập 1-3', [{ title: 'Nội dung chính', start: 1665 }], []);
    assert.equal(findActiveSegment((await buildPreviewRefiner(base, frames, 10))(late), 1680), null);
  });

  it('locates recurring themes despite cold opens and stops before a post-credit scene', async () => {
    const base = buildHeuristicSegments(4260, 'Tập 1-3');
    const frames = Array.from({ length: 426 }, () => new Uint8Array([120, 120, 120]));
    for (const start of [146, 291, 264, 414]) {
      for (let i = 0; i < 9; i++) {
        frames[start + i] = new Uint8Array([i * 28, 240 - 25 * i, 30 * i]);
      }
    }
    const segments = (await buildPreviewRefiner(base, frames, 10))(base);
    assert.equal(findActiveSegment(segments, 20), null);
    assert.equal(findActiveSegment(segments, 1430), null);
    assert.equal(findActiveSegment(segments, 1470)?.type, 'intro');
    assert.equal(findActiveSegment(segments, 1555), null);
    assert.equal(findActiveSegment(segments, 2690)?.type, 'outro');
    assert.equal(findActiveSegment(segments, 2740), null);
    assert.equal(findActiveSegment(segments, 2690)?.source, 'heuristic');
    const staticFrames = frames.map(() => frames[0]!);
    assert.deepEqual((await buildPreviewRefiner(base, staticFrames, 10))(base), base);
  });

  it('parses chapter timestamps and merges SponsorBlock over overlapping chapters', () => {
    assert.equal(parseChapterTimestamp('0:00'), 0);
    assert.equal(parseChapterTimestamp('1:25'), 85);
    assert.equal(parseChapterTimestamp('1:02:03'), 3723);
    assert.equal(parseChapterTimestamp('invalid'), null);

    const sb: SkipSegment[] = [
      { start: 10, end: 100, type: 'intro', source: 'sponsorblock' },
    ];
    const chapters: SkipSegment[] = [
      { start: 12, end: 95, type: 'intro', source: 'chapters' },
      { start: 1300, end: 1390, type: 'outro', source: 'chapters' },
    ];

    const merged = mergeSegments(sb, chapters);
    assert.deepEqual(merged, [
      { start: 10, end: 100, type: 'intro', source: 'sponsorblock' },
      { start: 1300, end: 1390, type: 'outro', source: 'chapters' },
    ]);

    assert.equal(findActiveSegment(merged, 50)?.source, 'sponsorblock');
    assert.equal(findActiveSegment(merged, 500), null);
    assert.equal(findActiveSegment(merged, 1350)?.type, 'outro');
  });

  it('uses SponsorBlock first, falls back to YouTube Chapters on 404, and uses heuristic only on 1100-1800s', async () => {
    setupMockDom({
      chapters: [
        { title: 'Prologue', time: '0:00' },
        { title: 'Opening Theme', time: '0:45' },
        { title: 'Episode Part A', time: '2:15' },
        { title: 'Ending Credits', time: '22:00' },
      ],
    });

    // Tier 1 returns 404 -> Tier 2 Chapters should be used
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(null, { status: 404 });

    try {
      const fromChapters = await detectSegments('vid404', 1420);
      assert.deepEqual(fromChapters, [
        { start: 45, end: 135, type: 'intro', source: 'chapters' },
        { start: 1320, end: 1410, type: 'outro', source: 'chapters' },
      ]);

      // No chapters + SponsorBlock network error -> Tier 3 heuristic on 1440s episode
      setupMockDom({ chapters: [] });
      globalThis.fetch = async () => {
        throw new Error('network down');
      };

      const heuristic = await detectSegments('vidNetErr', 1440);
      assert.deepEqual(heuristic, [
        { start: 0, end: 240, type: 'intro', source: 'heuristic' },
        { start: 1230, end: 1420, type: 'outro', source: 'heuristic', skipLimit: 1440 },
      ]);

      // Outside 1100-1800s range -> no heuristic segments
      assert.deepEqual(buildHeuristicSegments(600), []);
      assert.deepEqual(buildHeuristicSegments(2400), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('infers per-episode intro/outro windows for multi-episode compilation videos', () => {
    const parsed = extractChaptersFromText(
      [
        'Danh sách tập:',
        '0:00 Tập 1',
        '23:40 - Tập 2',
        '47:20 Tập 3',
      ].join('\n'),
    );

    assert.deepEqual(parsed, [
      { title: 'Tập 1', start: 0 },
      { title: 'Tập 2', start: 1420 },
      { title: 'Tập 3', start: 2840 },
    ]);

    const segments = detectSegmentsFromChapters(parsed, 4260);
    assert.deepEqual(segments, [
      { start: 0, end: 240, type: 'intro', source: 'heuristic' },
      { start: 1210, end: 1400, type: 'outro', source: 'heuristic', skipLimit: 1420 },
      { start: 1420, end: 1660, type: 'intro', source: 'heuristic' },
      { start: 2630, end: 2820, type: 'outro', source: 'heuristic', skipLimit: 2840 },
      { start: 2840, end: 3080, type: 'intro', source: 'heuristic' },
      { start: 4050, end: 4240, type: 'outro', source: 'heuristic', skipLimit: 4260 },
    ]);

    // 46:09 (2769s) is inside Ep 2's outro window [2630, 2820]
    assert.equal(findActiveSegment(segments, 2769)?.type, 'outro');
  });

  it('infers episode count from compilation title when chapters and SponsorBlock are absent', () => {
    assert.equal(
      extractEpisodeCountFromTitle('[Anime trọn bộ] NEW GAME S2 - Tập 01-12 [Việt sub]'),
      12,
    );
    assert.equal(extractEpisodeCountFromTitle('Full 24 tập anime'), 24);
    assert.equal(extractEpisodeCountFromTitle('Top 10 anime fights'), null);

    // 4:44:30 = 17070s across 12 episodes (~1422.5s each)
    const segments = buildHeuristicSegments(
      17070,
      '[Anime trọn bộ] NEW GAME S2 - Tập 01-12 [Việt sub]',
    );
    assert.equal(segments.length, 24);
    // Ep 2 middle (35:00 = 2100s) -> hidden (null)
    assert.equal(findActiveSegment(segments, 2100), null);
    // Ep 2 outro (46:09 = 2769s) -> outro!
    assert.equal(findActiveSegment(segments, 2769)?.type, 'outro');
  });

  it('infers 12 episodes for [Anime trọn bộ] compilation without explicit episode numbers (-RB9jOkYfws)', () => {
    // Real video: [Anime trọn bộ] Ma lực của Thánh Nữ là toàn năng S2 [Việt sub] (4:44:08 = 17048s)
    const segments = buildHeuristicSegments(
      17048,
      '[Anime trọn bộ] Ma lực của Thánh Nữ là toàn năng S2 [Việt sub]',
    );
    assert.equal(segments.length, 24);
    // 22:13 (1333s) -> Ep 1 Outro
    assert.equal(findActiveSegment(segments, 1333)?.type, 'outro');
    // t=1482s (24:42) -> Ep 2 Intro
    assert.equal(findActiveSegment(segments, 1482)?.type, 'intro');
    // 10:00 (600s) & 35:00 (2100s) -> hidden
    assert.equal(findActiveSegment(segments, 600), null);
    assert.equal(findActiveSegment(segments, 2100), null);
  });
});

describe('player & hotkeys', () => {
  beforeEach(() => {
    resetUndoState();
  });

  it('detects generic non-YouTube anime players and skips/undoes', () => {
    assert.equal(isYouTubeHostname('www.youtube.com'), true);
    assert.equal(isYouTubeHostname('animevietsub.zone'), false);
    assert.equal(isSupportedPage('www.youtube.com', '/shorts/abc'), false);
    assert.equal(isSupportedPage('www.youtube.com', '/embed/CWArjs737tc'), true);
    assert.equal(isSupportedPage('www.youtube.com', '/embed/videoseries'), false);
    assert.equal(isSupportedPage('animevietsub.zone', '/phim/test/xem-phim.html'), true);

    const video: MockVideo = { readyState: 4, duration: 1420, currentTime: 1350, paused: false };
    setupMockDom({
      hostname: 'animevietsub.zone',
      pathname: '/phim/test/xem-phim.html',
      youtubePlayer: false,
      video,
    });

    const target = getActivePlayerTarget();
    assert.ok(target);
    assert.equal(target.mode, 'generic');

    assert.equal(skipBy(85), true);
    assert.equal(video.currentTime, 1419.5);
    assert.equal(undo(), true);
    assert.equal(video.currentTime, 1350);
  });

  it('supports skipTo, skipBy, and undo clamped to duration - 0.5', () => {
    const video: MockVideo = { readyState: 4, duration: 200, currentTime: 20 };
    setupMockDom({ video });

    assert.equal(skipTo(105), true);
    assert.equal(video.currentTime, 105);
    assert.equal(hasUndoState(), true);

    assert.equal(skipBy(150), true);
    assert.equal(video.currentTime, 199.5);

    assert.equal(undo(), true);
    assert.equal(video.currentTime, 105);
    assert.equal(hasUndoState(), false);
    assert.equal(undo(), false);
  });

  it('uses exact segment skipTo for SponsorBlock/Chapters and skipBy fallback otherwise', () => {
    const video: MockVideo = { readyState: 4, duration: 1400, currentTime: 15 };
    setupMockDom({ pathname: '/watch', video });

    const toasts: string[] = [];
    let currentSegment: SkipSegment | null = {
      start: 10,
      end: 102,
      type: 'intro',
      source: 'sponsorblock',
    };

    const cleanup = registerHotkeys({
      getConfig: () => ({ ...DEFAULT_CONFIG }),
      getActiveSegment: () => currentSegment,
      onToast: (msg) => toasts.push(msg),
    });

    const win = (globalThis as unknown as {
      window: {
        location: { pathname: string };
        dispatchKeyDown: (e: Record<string, unknown>) => void;
      };
    }).window;

    win.dispatchKeyDown({
      key: 'S',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
    assert.equal(video.currentTime, 102);
    assert.equal(toasts[0], 'Skipped intro (Press Z to undo)');

    win.dispatchKeyDown({
      key: 'z',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
    assert.equal(video.currentTime, 15);
    assert.equal(toasts[1], 'Reverted to previous timestamp');

    // Heuristic or null falls back to skipBy(skipSeconds)
    currentSegment = { start: 0, end: 240, type: 'intro', source: 'heuristic' };
    win.dispatchKeyDown({
      key: 's',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      repeat: false,
      target: null,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
    assert.equal(video.currentTime, 100);
    assert.equal(toasts[2], 'Skipped +85s (Press Z to undo)');

    cleanup();
  });
});
