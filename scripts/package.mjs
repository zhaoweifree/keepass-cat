#!/usr/bin/env node
/*
 * One-command, cross-platform packager for both browsers.
 *
 * `node scripts/package.mjs` (or `npm run pack`) builds the shared bundles
 * once, then emits two store-ready packages:
 *   dist/keepass-cat-chrome.zip   (Chrome, MV3)
 *   dist/keepass-cat-firefox.zip  (Firefox, MV2)
 *
 * `--watch` (or `npm run pack:watch`) keeps running: every change under
 * src/ services/ background/ extension/ scripts/manifest.ts or package.json
 * triggers a full rebuild + repackage, so the two zips are always current.
 *
 * Why this exists: the npm scripts "build" / "pack:zip" use POSIX-only syntax
 * (rm -rf, NODE_ENV=..., `zip`) that fails on Windows cmd/PowerShell. This
 * script uses only Node APIs so it works everywhere, and it validates each
 * zip the way the CI does — manifest.json at the archive root, forward-slash
 * entry names — because a store upload is rejected otherwise.
 */
import { execSync, spawnSync } from 'node:child_process';
import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(root, 'dist');
const BUILD = path.join(root, 'build');
const EXTENSION = path.join(root, 'extension');
const BESTZIP_CLI = path.join(root, 'node_modules', 'bestzip', 'bin', 'cli.js');

const run = (cmd, env = {}) =>
  execSync(cmd, { stdio: 'inherit', cwd: root, env: { ...process.env, ...env } });

/*
 * Zip the *contents* of a folder (manifest.json ends up at the archive root).
 * bestzip runs from inside the folder on purpose: zipping the folder itself
 * would nest everything under "chrome/" and the stores reject that layout.
 */
function zipFolder(folder, zipPath) {
  const res = spawnSync(process.execPath, [BESTZIP_CLI, zipPath, '*'], {
    cwd: folder,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error('bestzip failed: ' + (res.stderr || res.stdout || 'unknown error'));
  }
}

/*
 * Store-readiness checks, same rules as the CI:
 * - manifest.json must sit at the archive root
 * - entry names must use forward slashes (backslashes get rejected as
 *   "Invalid file name in archive")
 */
function validateZip(zipPath, label) {
  const buf = fs.readFileSync(zipPath);
  const names = [];
  let i = 0;
  while ((i = buf.indexOf(Buffer.from('PK\x03\x04'), i)) !== -1) {
    const nameLen = buf.readUInt16LE(i + 26);
    names.push(buf.slice(i + 30, i + 30 + nameLen).toString('utf8'));
    i += 30 + nameLen;
  }
  const files = names.filter((n) => !n.endsWith('/'));
  if (!files.includes('manifest.json')) {
    throw new Error(label + ': manifest.json is not at the zip root');
  }
  const backslashes = names.filter((n) => n.includes('\\'));
  if (backslashes.length) {
    throw new Error(label + ': backslash entry names: ' + backslashes.slice(0, 3).join(', '));
  }
  return files.length;
}

function packageAll() {
  const t0 = Date.now();
  const version = fs.readJsonSync(path.join(root, 'package.json')).version;

  // Clean every output of the previous run, including the zips: hashed asset
  // files from an older build must not linger in extension/dist and sneak into
  // the next package.
  fs.removeSync(path.join(EXTENSION, 'dist'));
  fs.removeSync(path.join(EXTENSION, 'manifest.json'));
  fs.removeSync(BUILD);
  fs.ensureDirSync(DIST);

  console.log('[pack] building shared bundles (background / content / agent / web)...');
  // NODE_ENV=production makes the vite config emit minified bundles without
  // inline source maps. Without it the packager shipped development builds:
  // unminified code plus the entire source tree embedded as a source map, which
  // the popup had to parse before it could paint anything.
  const buildEnv = { NODE_ENV: 'production' };
  run('npx vite build --config vite.config.background.mts', buildEnv);
  run('npx vite build --config vite.config.content.mts', buildEnv);
  run('npx vite build --config vite.config.agent.mts', buildEnv);
  run('npx vite build', buildEnv);

  const targets = [
    { name: 'chrome', env: {}, zip: 'keepass-cat-chrome.zip' },
    { name: 'firefox', env: { TARGET: 'firefox' }, zip: 'keepass-cat-firefox.zip' },
  ];
  const results = [];
  for (const t of targets) {
    console.log('[pack] ' + t.name + ': writing manifest + copying extension...');
    run('npx esno scripts/manifest.ts', t.env);
    const dir = path.join(BUILD, t.name);
    fs.copySync(EXTENSION, dir);
    const zipPath = path.join(DIST, t.zip);
    fs.removeSync(zipPath);
    console.log('[pack] ' + t.name + ': creating ' + t.zip + '...');
    zipFolder(dir, zipPath);
    results.push({
      name: t.name,
      zip: zipPath,
      files: validateZip(zipPath, t.name),
      bytes: fs.statSync(zipPath).size,
    });
  }

  // The loop above ends with the *Firefox* manifest in extension/, because each
  // target writes its own manifest into the shared folder before copying it.
  // The copies in build/<target> are correct, but extension/ is the folder the
  // browser's "load unpacked" points at — and a Chrome pointing at an MV2
  // manifest gets a dead background page and no feature at all. Leave the dev
  // folder as Chrome; use build/firefox for Firefox testing.
  run('npx esno scripts/manifest.ts');

  for (const r of results) {
    console.log(
      '[pack] ' +
        r.name +
        ': ' +
        path.relative(root, r.zip) +
        ' (' +
        r.files +
        ' files, ' +
        (r.bytes / 1048576).toFixed(1) +
        ' MB)'
    );
  }
  console.log('PACKAGE DONE v' + version + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
}

/* ------- watch mode: repackage automatically after every source change ------- */

let running = false;
let queued = false;
let timer = null;

function runOne() {
  if (running) {
    queued = true; // a change landed mid-build: re-run when it finishes
    return;
  }
  running = true;
  try {
    packageAll();
  } catch (err) {
    console.error('[pack] build failed:', err && err.message ? err.message : err);
  } finally {
    running = false;
    if (queued) {
      queued = false;
      trigger();
    }
  }
}

function trigger() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    runOne();
  }, 400); // debounce: a save often fires several watcher events at once
}

async function watchMode() {
  const { default: chokidar } = await import('chokidar');
  console.log('[pack] watch mode: initial package run...');
  runOne();

  // chokidar v4+ dropped glob matching, so ignored must be a function. Both
  // relative and absolute paths are handled because chokidar may report
  // either depending on version/platform.
  const isIgnored = (p) => {
    const n = String(p).replace(/\\/g, '/');
    if (n === 'dist' || n.endsWith('/dist') || n.includes('/dist/')) return true; // build output
    if (n.endsWith('extension/manifest.json')) return true; // generated, not a source
    return false;
  };

  const watcher = chokidar.watch(
    ['src', 'services', 'background', 'extension', 'scripts/manifest.ts', 'package.json'],
    {
      cwd: root,
      ignoreInitial: true,
      ignored: isIgnored,
      // Wait for a file to stop changing before emitting add/change: a save
      // still being written is what once threw EBUSY on the stat read.
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
    }
  );
  // A transient watcher error (EBUSY, file deleted mid-stat) must never kill
  // the watch process; the next event just carries on.
  watcher.on('error', (err) => {
    console.error('[pack] watcher error (ignored):', err && err.message ? err.message : err);
  });
  console.log('[pack] watching src/ services/ background/ extension/ scripts/manifest.ts package.json');
  watcher.on('all', trigger);
}

if (process.argv.includes('--watch')) {
  watchMode().catch((err) => {
    console.error('[pack] watch mode unavailable:', err && err.message ? err.message : err);
    process.exit(1);
  });
} else {
  try {
    packageAll();
  } catch (err) {
    console.error('[pack] failed:', err && err.message ? err.message : err);
    process.exit(1);
  }
}
