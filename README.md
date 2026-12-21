# Anime Skip Intro/Outro

![Yozakura logo with a cherry blossom nestled inside a crescent moon](public/icon48.png)

A Chrome extension (Manifest V3) that helps you skip anime intros and outros on YouTube and sites with compatible HTML5 video players. The Yozakura theme pairs a cream background with ink blue and soft pink accents.

## Install from source

You'll need Chrome, Node.js 24 or later, and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the generated `dist/` folder.
3. Reload any video pages you had open before installing the extension.

## How to use

- With **Auto-detect** enabled, **Skip Intro** or **Skip Outro** appears when playback reaches a detected segment. The extension uses SponsorBlock data on YouTube and available cues such as chapters or preview thumbnails. Detection depends on the data available for each video.
- Press **S** to skip or **Z** to return to where you were before your most recent skip.
- Turn off **Auto-detect** to use a button that skips forward by a fixed amount. The default is 85 seconds, and you can set it to anywhere from 5 to 300 seconds in the popup.
- Use the popup to turn the extension on or off, change the skip shortcut, and save your settings.

## Permissions and data

The extension runs on HTTP and HTTPS pages to find HTML5 video players. Chrome stores settings through `chrome.storage.sync`. When the extension queries SponsorBlock, it sends the YouTube video ID to retrieve community-submitted intro and outro timestamps.

## Development

```sh
pnpm run typecheck
pnpm test
pnpm exec playwright install chromium
pnpm run test:e2e
```

The end-to-end tests rebuild `dist/` and load the extension in Chromium. Run `pnpm run dev:chrome` to open Chromium with the extension loaded.
