import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');
const isWatch = process.argv.includes('--watch');

function copyPublicAssets() {
  fs.mkdirSync(distDir, { recursive: true });
  fs.cpSync(publicDir, distDir, { recursive: true, force: true });
}

const buildOptions = {
  entryPoints: {
    content: path.join(rootDir, 'src', 'content', 'index.ts'),
    popup: path.join(rootDir, 'src', 'popup', 'index.ts'),
  },
  outdir: distDir,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  sourcemap: isWatch ? 'inline' : false,
  minify: !isWatch,
  logLevel: 'info',
};

async function run() {
  fs.rmSync(distDir, { recursive: true, force: true });
  copyPublicAssets();

  if (!isWatch) {
    await esbuild.build(buildOptions);
    console.log('Build complete: dist/ is ready.');
    return;
  }

  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();

  let copyTimer = null;
  const publicWatcher = fs.watch(publicDir, { recursive: true }, () => {
    if (copyTimer) {
      clearTimeout(copyTimer);
    }
    copyTimer = setTimeout(() => {
      copyPublicAssets();
      console.log('Copied updated public/ assets to dist/.');
    }, 80);
  });

  const shutdown = async () => {
    if (copyTimer) {
      clearTimeout(copyTimer);
    }
    publicWatcher.close();
    await ctx.dispose();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });

  console.log('Watching src/ and public/ for changes...');
}

run().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
