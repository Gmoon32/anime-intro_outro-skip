import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

function createSilentWavDataUri(durationSeconds: number): string {
  const sampleRate = 4000;
  const dataLen = sampleRate * durationSeconds;
  const buf = Buffer.alloc(44 + dataLen, 128);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  return `data:audio/wav;base64,${buf.toString('base64')}`;
}

describe('Anime Skip Chrome extension E2E', () => {
  let context: BrowserContext;
  let userDataDir: string;

  before(async () => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anime-skip-yt-e2e-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      args: [
        `--disable-extensions-except=${distDir}`,
        `--load-extension=${distDir}`,
      ],
    });
  });

  after(async () => {
    await context?.close();
    if (userDataDir) {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('auto-shows Skip Intro on SponsorBlock segment even with ytp-autohide, skips & undoes, and syncs popup', async () => {
    const mediaUri = createSilentWavDataUri(300);
    const lookups: string[] = [];

    await context.route('https://sponsor.ajay.app/api/skipSegments*', async (route) => {
      lookups.push(new URL(route.request().url()).searchParams.get('videoID') ?? '');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ category: 'intro', segment: [15, 102] }]),
      });
    });

    await context.route('https://www.youtube.com/watch*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /><title>YouTube Watch Mock</title></head>
  <body>
    <div id="movie_player" class="html5-video-player ytp-autohide" style="position:relative;width:800px;height:450px;">
      <video id="vid" src="${mediaUri}" preload="metadata"></video>
    </div>
    <input id="search-input" type="text" />
  </body>
</html>`,
      });
    });

    const page = await context.newPage();
    await page.goto('https://www.youtube.com/watch?v=anime123');
    await page.waitForFunction(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement | null;
      return Boolean(vid && vid.readyState >= 1);
    });

    const host = page.locator('#anime-skip-host');
    await host.waitFor({ state: 'attached', timeout: 5000 });

    // Outside SponsorBlock intro [15, 102] at t=0 -> button hidden
    const initialOpacity = await host.evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(initialOpacity, '0');

    // Seek into [15, 102] -> button appears even though ytp-autohide is present
    await page.evaluate(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement;
      vid.currentTime = 20;
      vid.dispatchEvent(new Event('timeupdate'));
    });

    const skipBtn = page.locator('#anime-skip-host #skip-btn');
    await page.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      return h && getComputedStyle(h).opacity === '1';
    });
    assert.equal(await skipBtn.textContent(), 'Skip Intro');

    // Click jumps to segment.end (102)
    await skipBtn.click();
    const afterClick = await page.evaluate(
      () => (document.getElementById('vid') as HTMLVideoElement).currentTime,
    );
    assert.equal(afterClick, 102);

    // Undo via Z returns to 20
    await page.keyboard.press('z');
    const afterUndo = await page.evaluate(
      () => (document.getElementById('vid') as HTMLVideoElement).currentTime,
    );
    assert.equal(afterUndo, 20);

    // Disable autoDetect via popup and confirm fallback button respects ytp-autohide
    const extPage = await context.newPage();
    await extPage.goto('chrome://extensions/');
    const extId = await extPage.evaluate(() => {
      const mgr = document.querySelector('extensions-manager');
      const list = mgr?.shadowRoot?.querySelector('extensions-item-list');
      const item = list?.shadowRoot?.querySelector('extensions-item');
      return item?.getAttribute('id') ?? null;
    });
    assert.ok(extId);

    await extPage.goto(`chrome-extension://${extId}/popup.html`);
    await extPage.locator('label[aria-label="Smart Auto-Detect"]').click();
    const durationInput = extPage.locator('#skip-seconds-input');
    assert.equal(await extPage.locator('.field:has(#skip-seconds-input) button').count(), 0);
    await durationInput.fill('123');
    await extPage.locator('#save-btn').click();
    await extPage.locator('#save-status.visible').waitFor({ timeout: 3000 });

    // The manually entered duration should reach the player.
    await page.evaluate(() => {
      document.getElementById('movie_player')?.classList.remove('ytp-autohide');
    });
    await page.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      const btn = h?.shadowRoot?.getElementById('skip-btn');
      return (
        h &&
        getComputedStyle(h).opacity === '1' &&
        btn?.textContent === 'Skip 123s'
      );
    });

    // Neither manual mode nor disabling the extension should disclose new video IDs.
    await page.goto('https://www.youtube.com/watch?v=manual123');
    await host.waitFor({ state: 'attached', timeout: 5000 });
    await extPage.evaluate(() => chrome.storage.sync.set({ enabled: false, autoDetect: true }));
    await page.goto('https://www.youtube.com/watch?v=disabled123');
    await host.waitFor({ state: 'attached', timeout: 5000 });
    assert.deepEqual(lookups, ['anime123']);

    // Restore defaults and resume detection without reloading the player.
    const resumed = page.waitForRequest('https://sponsor.ajay.app/api/skipSegments*', { timeout: 5000 });
    await extPage.locator('label[aria-label="Smart Auto-Detect"]').click();
    await durationInput.fill('85');
    await extPage.locator('#save-btn').click();
    await extPage.locator('#save-status.visible').waitFor({ timeout: 3000 });

    assert.equal(new URL((await resumed).url()).searchParams.get('videoID'), 'disabled123');
    await extPage.close();
    await page.close();
  });

  it('shows Skip Outro automatically at 22:30/23:40 on non-YouTube anime sites and inside iframes', async () => {
    const animeMediaUri = createSilentWavDataUri(1420);

    await context.route('https://anime-site.example/**', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/embed-player')) {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body style="margin:0;background:#000;">
    <div id="player" style="position:relative;width:800px;height:450px;">
      <video id="vid" src="${animeMediaUri}" preload="metadata" style="width:100%;height:100%;"></video>
    </div>
    <script>
      const vid = document.getElementById('vid');
      vid.addEventListener('loadedmetadata', () => { vid.currentTime = 1350; }, { once: true });
    </script>
  </body>
</html>`,
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body>
    <iframe id="embed" src="https://anime-site.example/embed-player" width="820" height="470"></iframe>
  </body>
</html>`,
      });
    });

    const page = await context.newPage();
    await page.goto('https://anime-site.example/watch');

    const frame = page.frameLocator('#embed');
    const skipBtn = frame.locator('#anime-skip-host #skip-btn');
    await skipBtn.waitFor({ state: 'attached', timeout: 5000 });

    const playerFrame = page.frames().find((f) => f.url().endsWith('/embed-player'));
    assert.ok(playerFrame);

    await playerFrame.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      return h && getComputedStyle(h).opacity === '1';
    });

    assert.equal(await skipBtn.textContent(), 'Skip Outro');
    assert.equal(await skipBtn.getAttribute('title'), 'Skip Outro (≤85s)');
    await skipBtn.click();

    const afterSkip = await playerFrame.evaluate(
      () => (document.getElementById('vid') as HTMLVideoElement).currentTime,
    );
    assert.equal(afterSkip, 1419.5);

    await page.close();
  });

  it('follows dynamically nested shadow players, ignores typing and rebinds after replacement', async () => {
    const page = await context.newPage();
    await page.route('https://webcomponent.example/**', route => route.fulfill({
      contentType: 'text/html', body: '<title>Anime Episode 3</title><div id="outer"></div>',
    }));
    await page.goto('https://webcomponent.example/');
    await page.evaluate(src => {
      const outer = document.querySelector('#outer')!.attachShadow({ mode: 'open' });
      const inner = document.createElement('media-player');
      inner.style.cssText = 'display:block;position:relative;width:640px;height:360px';
      outer.append(inner);
      const root = inner.attachShadow({ mode: 'open' });
      root.innerHTML = '<input><video preload="metadata" data-intro-start="30" data-intro-end="111"></video>';
      root.querySelector('video')!.src = src;
    }, createSilentWavDataUri(1420));
    const video = page.locator('video');
    const button = page.locator('#anime-skip-host #skip-btn.visible');
    await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 55; });
    await button.waitFor({ state: 'attached', timeout: 3500 });
    await page.locator('input').press('s');
    assert.equal(await video.evaluate((v: HTMLVideoElement) => v.currentTime), 55);
    await button.click();
    assert.equal(await video.evaluate((v: HTMLVideoElement) => v.currentTime), 111);
    await video.evaluate((v: HTMLVideoElement) => {
      const replacement = v.cloneNode(true) as HTMLVideoElement;
      replacement.dataset.introEnd = '124';
      replacement.currentTime = 60;
      v.replaceWith(replacement);
    });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    await page.keyboard.press('s');
    assert.equal(await video.evaluate((v: HTMLVideoElement) => v.currentTime), 124);
    await page.close();
  });

  it('uses parent episode counts in srcdoc and honours delayed metadata chapter cues in cross-origin frames', async () => {
    const page = await context.newPage();
    await page.route('https://anime.example/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<title>Anime trọn bộ Tập 1-3</title><iframe width="800" height="450" srcdoc="&lt;video preload=metadata src=/show.wav&gt;&lt;/video&gt;"></iframe>',
    }));
    const src = createSilentWavDataUri(4260);
    await page.route('**/show.wav', route => route.fulfill({ contentType: 'audio/wav',
      body: Buffer.from(src.split(',')[1]!, 'base64'), headers: { 'accept-ranges': 'bytes' } }));
    await page.goto('https://anime.example/watch');
    const frame = page.frameLocator('iframe');
    const button = frame.locator('#anime-skip-host #skip-btn.visible');
    await frame.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 1450; });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    assert.equal(await button.textContent(), 'Skip Intro');
    await page.route('https://embed.example/play', route => route.fulfill({
      contentType: 'text/html', body: `<video src="${src}" preload="metadata"></video>`,
    }));
    await page.evaluate(() => { document.querySelector('iframe')!.removeAttribute('srcdoc');
      document.querySelector('iframe')!.src = 'https://embed.example/play'; });
    await page.waitForFunction(() => document.querySelector('iframe')!.contentDocument === null);
    await frame.locator('#anime-skip-host').waitFor({ state: 'attached', timeout: 3000 });
    await frame.locator('video').evaluate((v: HTMLVideoElement) => {
      v.currentTime = 1490;
      const track = v.addTextTrack('metadata', 'Chapters');
      track.mode = 'hidden';
      setTimeout(() => track.addCue(new VTTCue(1465, 1545, 'Opening')), 200);
    });
    await button.click({ timeout: 3500 });
    assert.equal(await frame.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), 1545);
    await page.close();
  });

  it('aligns WebVTT thumbnail sprites in a non-YouTube compilation without seeking the player during analysis', async () => {
    const page = await context.newPage();
    const sheet = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 800;
      c.height = 480;
      const ctx = c.getContext('2d')!;
      for (let i = 0; i < 420; i++) {
        const k = i % 140;
        ctx.fillStyle = k >= 6 && k < 15 ? `rgb(${(k - 6) * 29},${255 - k * 16},${k % 2 * 215})` : '#555';
        ctx.fillRect(i % 20 * 40, Math.floor(i / 20) * 22, 40, 22);
      }
      return c.toDataURL('image/jpeg').split(',')[1]!;
    });
    await page.route('https://sprites.example/watch', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>Anime Tập 1-3</title><video src="${createSilentWavDataUri(4200)}" preload="metadata"></video>`,
    }));
    let requests = 0;
    await page.route('https://sprites.example/thumbs.jpg', route => {
      requests++;
      return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(sheet, 'base64') });
    });
    await page.goto('https://sprites.example/watch');
    const video = page.locator('video');
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 1415;
      const track = v.addTextTrack('metadata', 'Thumbnails');
      track.mode = 'hidden';
      for (let i = 0; i < 420; i++) {
        track.addCue(new VTTCue(i * 10, i * 10 + 10,
          '/thumbs.jpg#xywh=' + i % 20 * 40 + ',' + Math.floor(i / 20) * 22 + ',40,22'));
      }
    });
    const button = page.locator('#anime-skip-host #skip-btn.visible');
    assert.equal(await video.evaluate((v: HTMLVideoElement) => v.currentTime), 1415);
    await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 1490; });
    await button.click({ timeout: 3000 });
    assert.equal(await video.evaluate((v: HTMLVideoElement) => v.currentTime), 1545);
    assert.equal(requests, 1);
    await page.keyboard.press('z');
    await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 1415; });
    await button.waitFor({ state: 'detached', timeout: 2500 });
    await page.close();
  });

  it('finds a preloaded hidden player when the site reveals it without replacing the video', async () => {
    const page = await context.newPage();
    await page.route('https://lazy.example/**', route => route.fulfill({
      contentType: 'text/html', body: `<div hidden class="jwplayer">
        <video preload="metadata" data-intro-start="0" data-intro-end="82"
          src="${createSilentWavDataUri(300)}"></video></div>`,
    }));
    await page.goto('https://lazy.example/watch');
    await page.waitForFunction(() => document.querySelector('video')!.readyState > 0);
    assert.equal(await page.locator('#anime-skip-host').count(), 0);
    await page.locator('.jwplayer').evaluate((player: HTMLElement) => { player.hidden = false; });
    await page.locator('#anime-skip-host #skip-btn.visible').click({ timeout: 2500 });
    assert.equal(await page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime), 82);
    await page.close();
  });

  it('keeps controls on the main video when a muted teaser loops and suspends them during ads', async () => {
    const page = await context.newPage();
    await page.route('https://players.example/**', route => route.fulfill({
      contentType: 'text/html', body: `<title>Episode 6</title>
      <div class="video-js" style="position:relative;width:720px;height:405px">
        <video id="main" style="width:100%;height:100%" data-intro-start="10" data-intro-end="109"
          src="${createSilentWavDataUri(300)}" preload="metadata"></video>
      </div>
      <div class="plyr"><video muted loop autoplay style="width:240px;height:135px"
        src="${createSilentWavDataUri(30)}"></video></div>`,
    }));
    await page.goto('https://players.example/watch');
    await page.evaluate(async () => {
      const trailer = document.querySelector<HTMLVideoElement>('.plyr video')!;
      await trailer.play();
      document.querySelector<HTMLVideoElement>('#main')!.currentTime = 30;
    });
    const button = page.locator('.video-js #anime-skip-host #skip-btn.visible');
    await button.waitFor({ state: 'attached', timeout: 2000 });
    await page.evaluate(() => document.querySelector('.video-js')!.classList.add('vjs-ad-playing'));
    await button.waitFor({ state: 'detached', timeout: 2000 });
    await page.keyboard.press('s');
    const position = () => page.evaluate(() => document.querySelector<HTMLVideoElement>('#main')!.currentTime);
    assert.equal(await position(), 30);
    await page.evaluate(() => document.querySelector('.video-js')!.classList.remove('vjs-ad-playing'));
    await button.click({ timeout: 2000 });
    assert.equal(await position(), 109);
    await page.close();
  });

  it('uses player chapter markers and updated intro/outro times outside YouTube without reading comments', async () => {
    const page = await context.newPage();
    await page.route('https://chapters.example/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>Anime Tập 4</title>
        <div style="position:relative;width:960px;height:1800px">
          <video style="width:640px;height:360px" src="${createSilentWavDataUri(1420)}" preload="metadata"></video>
          <ol class="chapters"><li data-start="0">Cold open</li>
            <li data-start="62.5">Nhạc mở đầu</li>
            <li data-start="148">Nội dung chính</li></ol>
        </div><aside id="comments">00:15 OP<br>01:00 ED</aside>`,
    }));
    await page.goto('https://chapters.example/episode');
    const button = page.locator('#anime-skip-host #skip-btn.visible');
    await page.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 80; });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    const inVideo = () => button.evaluate(el => {
      const box = el.getBoundingClientRect();
      const video = document.querySelector('video')!.getBoundingClientRect();
      return box.left >= video.left && box.right <= video.right && box.top >= video.top && box.bottom <= video.bottom;
    });
    assert.ok(await inVideo(), 'the overlay must stay within the video, even inside a long page wrapper');
    await page.locator('video').evaluate((v: HTMLVideoElement) => { v.style.width = '400px'; });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')!.getBoundingClientRect().right <= 408,
      null, { timeout: 2000 });
    assert.ok(await inVideo());
    await page.locator('video').evaluate((v: HTMLVideoElement) => {
      v.parentElement!.style.cssText = 'position:relative; width:400px; height:230px; overflow:hidden';
    });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')!.getBoundingClientRect().bottom <= 238,
      null, { timeout: 1500 });
    await button.click({ timeout: 3000 });
    const position = () => page.evaluate(() => document.querySelector('video')!.currentTime);
    assert.equal(await position(), 148);
    await page.evaluate(() => {
      const video = document.querySelector('video')!;
      video.dataset.outroStart = '21:35';
      video.dataset.outroEnd = '23:01';
      video.currentTime = 1350;
    });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')?.shadowRoot
      ?.querySelector<HTMLButtonElement>('#skip-btn.visible')?.title === '', null, { timeout: 2500 });
    await page.keyboard.press('s');
    assert.equal(await position(), 1381);
    await page.keyboard.press('z');
    assert.equal(await position(), 1350);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 20; });
    await button.waitFor({ state: 'detached', timeout: 2000 });
    await page.close();
  });

  it('combines late description links with rendered chapters and SponsorBlock without a page reload', async () => {
    const mediaUri = createSilentWavDataUri(1420);
    await context.route('https://sponsor.ajay.app/api/skipSegments*', async route => {
      await route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify([{ category: 'outro', segment: [1301, 1391] }]) });
    });
    await context.route('https://www.youtube.com/watch*', async route => {
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <title>Anime - Tập 2</title>
        <div id="movie_player" class="html5-video-player" style="width:800px;height:450px">
          <video src="${mediaUri}" preload="metadata"></video>
        </div>
        <ytd-macro-markers-list-item-renderer><h4>Tập 02</h4><span id="time">0:00</span></ytd-macro-markers-list-item-renderer>
        <div id="description"></div>` });
    });
    const page = await context.newPage();
    await page.goto('https://www.youtube.com/watch?v=late');
    const button = page.locator('#anime-skip-host #skip-btn');
    await button.waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 1);
    await page.evaluate(() => {
      const video = document.querySelector('video')!;
      video.currentTime = 75;
      document.querySelector('#description')!.innerHTML = `
        <a href="/watch?v=late&t=0">0:00</a> Mở màn<br>
        <a href="/watch?v=late&t=1m5s">1:05</a> Nhạc mở đầu<br>
        <a href="/watch?v=unrelated&t=90">Unrelated</a><br>
        <a href="/watch?v=late&t=2m30s">Cảnh A</a><br>
        <a href="/watch?v=late&t=22m">Ending</a>`;
    });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')
      ?.shadowRoot?.getElementById('skip-btn')?.textContent === 'Skip Intro', null, { timeout: 3000 });
    await button.click();
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 150);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1330; });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')
      ?.shadowRoot?.getElementById('skip-btn')?.textContent === 'Skip Outro', null, { timeout: 3000 });
    await page.keyboard.press('s');
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 1391);
    await page.close();
  });

  it('uses late native chapter cues in an HTML5 player without interpreting subtitles as chapters', async () => {
    const mediaUri = createSilentWavDataUri(300);
    await context.route('https://player.example/**', async route => {
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <div data-player style="position:relative;width:800px;height:450px">
          <video src="${mediaUri}" preload="metadata" style="width:100%;height:100%"></video>
        </div>` });
    });
    const page = await context.newPage();
    await page.goto('https://player.example/watch');
    const button = page.locator('#anime-skip-host #skip-btn');
    await button.waitFor({ state: 'attached', timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 1);
    await page.evaluate(() => {
      const video = document.querySelector('video')!;
      video.currentTime = 35;
      const subs = video.addTextTrack('subtitles');
      subs.mode = 'hidden';
      subs.addCue(new VTTCue(30, 40, 'Ending'));
      const chapters = document.createElement('track');
      chapters.kind = 'chapters';
      chapters.src = 'data:text/vtt;charset=utf-8,' + encodeURIComponent(
        'WEBVTT\n\n00:00:20.000 --> 00:01:22.500\nNhạc mở đầu\n\n00:04:00.000 --> 00:04:40.000\nED\n',
      );
      video.append(chapters);
    });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')
      ?.shadowRoot?.getElementById('skip-btn')?.textContent === 'Skip Intro', null, { timeout: 3000 });
    await button.click();
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 82.5);
    await page.close();
  });

  it('hides episode prompts during ads and uses loaded lyrics when playback resumes', async () => {
    const mediaUri = createSilentWavDataUri(1420);
    await context.route('https://sponsor.ajay.app/api/skipSegments*', route =>
      route.fulfill({ status: 404, body: '' }));
    await context.route('https://www.youtube.com/watch*', route =>
      route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <title>Anime Tập 1</title>
        <div id="movie_player" class="html5-video-player" style="width:800px;height:450px">
          <video src="${mediaUri}" preload="metadata"></video>
        </div>` }));
    const page = await context.newPage();
    await page.goto('https://www.youtube.com/watch?v=lyrics');
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 1);
    const visibleButton = page.locator('#anime-skip-host #skip-btn.visible');
    await visibleButton.waitFor({ state: 'attached', timeout: 3000 });
    await page.evaluate(() => {
      const video = document.querySelector('video')!;
      video.currentTime = 65;
      const track = video.addTextTrack('captions');
      track.mode = 'hidden';
      for (let t = 60; t < 150; t += 5) track.addCue(new VTTCue(t, t + 5, '♪ Lyrics ♪'));
      document.getElementById('movie_player')!.classList.add('ad-showing');
    });
    await visibleButton.waitFor({ state: 'detached', timeout: 2000 });
    await page.evaluate(() => document.getElementById('movie_player')!.classList.remove('ad-showing'));
    await visibleButton.waitFor({ state: 'attached', timeout: 2000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 20; });
    await visibleButton.waitFor({ state: 'detached', timeout: 2000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 120; });
    await visibleButton.click({ timeout: 3000 });
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 150);
    await page.close();
  });

  it('matches repeating preview frames and protects a cold open on a chapterless YouTube compilation', async () => {
    const page = await context.newPage();
    const mediaUri = createSilentWavDataUri(4080);
    const sheets = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 450;
      const ctx = canvas.getContext('2d')!;
      return Array.from({ length: 5 }, (_, sheet) => {
        if (sheet === 4) {
          // Just eight tiles for the end of the last episode.
          canvas.width = 640;
          canvas.height = 45;
        }
        for (let i = 0; i < 100; i++) {
          const k = (sheet * 100 + i) % 136;
          ctx.fillStyle = k >= 4 && k < 13 ? `rgb(${(k - 4) * 29},${255 - k * 17},${k % 2 * 220})` : '#444';
          ctx.fillRect(i % 10 * 80, Math.floor(i / 10) * 45, 80, 45);
        }
        // YouTube can return WebP even when the grid URL ends with .jpg.
        const type = sheet % 2 ? 'image/jpeg' : 'image/webp';
        return { type, bytes: canvas.toDataURL(type).split(',')[1]! };
      });
    });
    const id = 'previewTest';
    const spec = 'https://i.ytimg.com/sb/' + id + '/storyboard3_L$L/$N.jpg|80#45#408#10#10#10000#M$M#test';
    await page.route('https://i.ytimg.com/sb/**', route => {
      const i = Number(route.request().url().match(/M(\d+)\.jpg/)?.[1]);
      return route.fulfill({ contentType: sheets[i]!.type, headers: { 'access-control-allow-origin': '*' },
        body: Buffer.from(sheets[i]!.bytes, 'base64') });
    });
    await page.route('https://sponsor.ajay.app/**', route => route.fulfill({ status: 404, body: '' }));
    await page.route('https://www.youtube.com/watch*', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>Anime Tập 01-03</title>
        <script>var ytInitialPlayerResponse = {"storyboards":{"playerStoryboardSpecRenderer":{"spec":"${spec}"}}};</script>
        <div id="movie_player" class="html5-video-player" style="width:800px;height:450px">
          <video src="${mediaUri}" preload="metadata"></video>
        </div>`,
    }));
    await page.goto('https://www.youtube.com/watch?v=' + id);
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 1);
    const button = page.locator('#anime-skip-host #skip-btn.visible');
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1420; });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1370; });
    await button.waitFor({ state: 'detached', timeout: 3000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1460; });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    assert.equal(await button.textContent(), 'Skip Intro');
    await button.click({ timeout: 3000 });
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 1485);
    // Late exact metadata for episode 1 must leave episode 3's cold open protected.
    await page.evaluate(() => {
      const description = document.createElement('div');
      description.id = 'description';
      description.textContent = '21:00 - 22:00 ED';
      document.body.append(description);
      document.querySelector('video')!.currentTime = 1280;
    });
    await page.waitForFunction(() => document.getElementById('anime-skip-host')
      ?.shadowRoot?.getElementById('skip-btn')?.textContent === 'Skip Outro', null, { timeout: 3000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 2730; });
    await button.waitFor({ state: 'detached', timeout: 2000 });

    // YouTube keeps the old inline player response on in-page navigation.
    await page.route('https://www.youtube.com/watch?v=nextPreview', route => route.fulfill({
      contentType: 'text/html',
      body: '<script>var ytInitialPlayerResponse = {"storyboards":{"playerStoryboardSpecRenderer":{"spec":"' +
        spec.replace(id, 'nextPreview') + '"}}};</script>',
    }));
    await page.evaluate(() => {
      document.getElementById('description')!.remove();
      history.pushState({}, '', '/watch?v=nextPreview');
      document.querySelector('video')!.currentTime = 1370;
      window.dispatchEvent(new Event('yt-navigate-finish'));
    });
    await button.waitFor({ state: 'detached', timeout: 3000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1420; });
    await button.waitFor({ state: 'attached', timeout: 2000 });
    await page.close();
  });

  it('compares single episodes on the same channel without skipping the prologue or post-credits scene', async () => {
    const page = await context.newPage();
    const media = createSilentWavDataUri(1420);
    const title = (ep: number) => 'NEW GAME S2 - Tập 0' + ep + ' [Việt sub]';
    const script = (id: string, ep: number, channelId = 'seriesChannel') => {
      const spec = 'https://i.ytimg.com/sb/' + id + '/storyboard3_L$L/$N.jpg|80#45#142#10#10#10000#M$M#test';
      const player = { videoDetails: { videoId: id, channelId, title: title(ep), lengthSeconds: '1420' },
        storyboards: { playerStoryboardSpecRenderer: { spec } } };
      return '<script>var ytInitialPlayerResponse = ' + JSON.stringify(player) + ';</script>';
    };
    const sheets = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 450;
      const ctx = canvas.getContext('2d')!;
      return [6, 12, 27].map(start => {
        ctx.fillStyle = '#444';
        ctx.fillRect(0, 0, 800, 450);
        for (let i = 0; i < 9; i++) {
          const pos = start + i;
          ctx.fillStyle = `rgb(${i * 28},${255 - i * 20},${i % 2 * 200})`;
          ctx.fillRect(pos % 10 * 80, Math.floor(pos / 10) * 45, 80, 45);
        }
        return canvas.toDataURL('image/jpeg').split(',')[1]!;
      });
    });
    const fetched: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route('https://i.ytimg.com/sb/**', route => {
      const url = route.request().url();
      const id = new URL(url).pathname.split('/')[2]!;
      fetched.push(id);
      const idx = url.includes('M1.jpg') ? 2 : id === 'singleEp008' ? 0 : 1;
      return route.fulfill({ contentType: 'image/jpeg', headers: { 'access-control-allow-origin': '*' },
        body: Buffer.from(sheets[idx]!, 'base64') });
    });
    await page.route('https://sponsor.ajay.app/**', route => route.fulfill({ status: 404, body: '' }));
    await page.route('https://www.youtube.com/watch*', async route => {
      const id = new URL(route.request().url()).searchParams.get('v');
      if (id !== 'singleEp008') await gate;
      const body = id === 'singleEp008' ? `<title>${title(8)}</title>${script(id, 8)}
        <div id="movie_player" class="html5-video-player"><video src="${media}" preload="metadata"></video></div>
        <div id="related"><a href="/watch?v=singleEp009">${title(9)}</a>
        <a href="/watch?v=singleEp007">${title(7)}</a>
        <a href="/watch?v=singleEp006">${title(6).replace('S2', 'S1')}</a></div>`
        : id === 'singleEp009' ? script(id, 9, 'wrongChannel') : script(id!, 7);
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    await page.goto('https://www.youtube.com/watch?v=singleEp008');
    const button = page.locator('#anime-skip-host #skip-btn.visible');
    await page.waitForFunction(() => document.querySelector('video')!.readyState >= 1);
    await page.locator('#anime-skip-host #skip-btn').waitFor({ state: 'attached' });
    const premature = await button.count();
    release();
    assert.equal(premature, 0, 'do not offer to skip the cold open while collecting evidence');
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 80; });
    await button.waitFor({ state: 'attached', timeout: 3000 });
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 20; });
    await button.waitFor({ state: 'detached', timeout: 4000 });
    assert.deepEqual([...new Set(fetched)].sort(), ['singleEp007', 'singleEp008']);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 80; });
    await button.click({ timeout: 3000 });
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 145);
    await page.evaluate(() => { document.querySelector('video')!.currentTime = 1320; });
    await page.keyboard.press('s');
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 1355);
    await page.keyboard.press('z');
    assert.equal(await page.evaluate(() => document.querySelector('video')!.currentTime), 1320);
    await page.close();
  });

  it('handles compilation title detection, dismisses after heuristic skip, and stays hidden outside segments', async () => {
    const longMediaUri = createSilentWavDataUri(4260);

    await context.route('https://sponsor.ajay.app/api/skipSegments*', async (route) => {
      await route.fulfill({ status: 404, body: '' });
    });

    await context.route('https://www.youtube.com/watch*', async (route) => {
      const url = route.request().url();
      const isCompilation = url.includes('comp_title');
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <title>${
      isCompilation
        ? '[Anime trọn bộ] Ma lực của Thánh Nữ là toàn năng S2 [Việt sub]'
        : 'Random Long Podcast Video'
    }</title>
  </head>
  <body>
    <div id="movie_player" class="html5-video-player" style="position:relative;width:800px;height:450px;">
      <video id="vid" src="${longMediaUri}" preload="metadata"></video>
    </div>
  </body>
</html>`,
      });
    });

    // Case 1: Compilation title "Tập 01-03" (4260s -> 1420s/ep)
    const page1 = await context.newPage();
    await page1.goto('https://www.youtube.com/watch?v=comp_title');
    await page1.waitForFunction(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement | null;
      return Boolean(vid && vid.readyState >= 1);
    });

    // At t=10s (Ep 1 Intro) -> visible
    await page1.evaluate(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement;
      vid.currentTime = 10;
      vid.dispatchEvent(new Event('timeupdate'));
    });
    await page1.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      const btn = h?.shadowRoot?.getElementById('skip-btn');
      return h && getComputedStyle(h).opacity === '1' && btn?.textContent === 'Skip Intro';
    });

    // Clicking Skip jumps to 95s and immediately hides the button (even though 95s < 210s)
    await page1.locator('#anime-skip-host #skip-btn').click();
    await page1.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      const btn = h?.shadowRoot?.getElementById('skip-btn');
      return btn && getComputedStyle(btn).opacity === '0' && h !== null;
    });

    // At Ep 2 middle (30:00 = 1800s) -> stays hidden even without ytp-autohide
    await page1.evaluate(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement;
      vid.currentTime = 1800;
      vid.dispatchEvent(new Event('timeupdate'));
    });
    await page1.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      return h && getComputedStyle(h).opacity === '0';
    });

    // At Ep 2 outro (46:09 = 2769s) -> indicates an upper limit on the skip
    await page1.evaluate(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement;
      vid.currentTime = 2769;
      vid.dispatchEvent(new Event('timeupdate'));
    });
    await page1.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      const btn = h?.shadowRoot?.getElementById('skip-btn');
      return h && getComputedStyle(h).opacity === '1' && btn?.textContent === 'Skip Outro';
    });

    // Verify fullscreen quick-actions pill does not overlap the skip button
    await page1.evaluate(() => {
      const player = document.getElementById('movie_player')!;
      const pill = document.createElement('div');
      pill.className = 'ytp-fullscreen-quick-actions';
      pill.style.cssText = 'position:absolute;right:20px;bottom:64px;width:280px;height:42px;';
      player.appendChild(pill);
      player.classList.add('ytp-big-mode');
    });
    await page1.waitForFunction(() => {
      const h = document.getElementById('anime-skip-host');
      const btn = h?.shadowRoot?.getElementById('skip-btn');
      const pill = document.querySelector('.ytp-fullscreen-quick-actions');
      if (!h || !btn || !pill) return false;
      return btn.getBoundingClientRect().bottom <= pill.getBoundingClientRect().top;
    });
    // Only 71 seconds remain in episode two. Both skip paths must stop at
    // episode three, and undo must restore the same outro suggestion.
    await page1.keyboard.press('s');
    assert.equal(await page1.evaluate(() => document.querySelector('video')!.currentTime), 2840);
    await page1.keyboard.press('z');
    assert.equal(await page1.evaluate(() => document.querySelector('video')!.currentTime), 2769);
    await page1.locator('#anime-skip-host #skip-btn').click();
    assert.equal(await page1.evaluate(() => document.querySelector('video')!.currentTime), 2840);
    await page1.close();

    // Case 2: Unindexed non-anime video with 0 segments -> stays hidden when autoDetect is ON
    const page2 = await context.newPage();
    await page2.goto('https://www.youtube.com/watch?v=comp_empty');
    await page2.waitForFunction(() => {
      const vid = document.getElementById('vid') as HTMLVideoElement | null;
      return Boolean(vid && vid.readyState >= 1);
    });
    await page2.waitForTimeout(300);
    const hiddenOpacity = await page2
      .locator('#anime-skip-host')
      .evaluate((el) => getComputedStyle(el).opacity);
    assert.equal(hiddenOpacity, '0');
    await page2.close();
  });
});
