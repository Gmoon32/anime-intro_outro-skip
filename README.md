# Anime Skip Intro/Outro

![Yozakura logo with a cherry blossom nestled inside a crescent moon](public/icon48.png)

A Chrome extension (Manifest V3) that shows a skip button during anime openings and endings on YouTube and compatible HTML5 players. You decide when to skip.

## Install from a release

1. Open the [latest release](https://github.com/Gmoon32/anime-intro_outro-skip/releases/latest) and download the ZIP named `anime-skip-extension-v<version>.zip` under **Assets**. GitHub's **Source code** archives require a build.
2. Extract the ZIP to a folder you can keep on your computer.
3. Open `chrome://extensions` and turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Reload any video pages you had open before installing the extension.

## Install from source

You'll need Chrome, Node.js 24 or later, and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm run build
```

Follow steps 3–5 above, selecting the generated `dist/` folder.

## How to use

- With **Auto-detect** enabled, **Skip Intro** or **Skip Outro** appears when playback reaches a detected segment. The extension uses SponsorBlock data on YouTube and available cues such as chapters or preview thumbnails. Detection depends on the data available for each video.
- Press **S** to skip and **Z** to undo the last skip. With precise timestamps, **S** jumps to the end of the segment. When timing is uncertain or no segment is active, it can jump forward by the configured duration.
- Turn off **Auto-detect** to use a button that skips forward by a fixed amount. The default is 85 seconds, and you can set it to anywhere from 5 to 300 seconds in the popup.
- Use the popup to turn the extension on or off or change the skip shortcut. Leave **Z** free for undo and click **Save settings** to apply changes.

## Permissions and data

- The extension runs on HTTP and HTTPS pages, including embedded frames, to find video players. It can read titles, chapters and available captions to estimate segment boundaries. Estimates can be inaccurate, especially when a video lacks chapter markers.
- Chrome stores your preferences in `chrome.storage.sync`.
- On YouTube, the extension sends the video ID to [SponsorBlock](https://sponsor.ajay.app/) to look up community-submitted intro and outro timestamps. Turning off the extension or **Auto-detect** in the popup stops new lookups once you save.
- Auto-detection can also fetch YouTube watch pages and preview images for the current episode and up to two related episodes. On other sites, it can load preview images from the player's own origin. It compares previews locally.

## Development

```sh
pnpm run typecheck
pnpm test
pnpm exec playwright install chromium
pnpm run test:e2e
```

The end-to-end tests rebuild `dist/` and load the extension in Chromium. Run `pnpm run dev:chrome` to open Chromium with the extension loaded.
