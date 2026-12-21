import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const targetUrl = process.argv[2] || 'https://www.youtube.com';

const buildResult = spawnSync(process.execPath, [path.join(__dirname, 'build.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anime-skip-chrome-'));

const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: false,
  viewport: null,
  args: [
    `--disable-extensions-except=${distDir}`,
    `--load-extension=${distDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

const page = context.pages()[0] ?? (await context.newPage());
await page.goto(targetUrl);

console.log(`Chromium launched with extension from: ${distDir}`);
console.log(`Opened: ${targetUrl}`);
console.log('Close the browser window or press Ctrl+C to exit.');

const cleanup = async () => {
  try {
    await context.close();
  } catch {
    // Browser already closed
  }
  fs.rmSync(userDataDir, { recursive: true, force: true });
};

context.on('close', () => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
  process.exit(0);
});

process.on('SIGINT', () => {
  void cleanup().then(() => process.exit(0));
});
process.on('SIGTERM', () => {
  void cleanup().then(() => process.exit(0));
});
