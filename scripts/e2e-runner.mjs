#!/usr/bin/env node
/*
 * Small runner for the scripts kept in .temp/e2e/.
 *
 *   npm run test:e2e                       # ci profile: browser smoke tests
 *   npm run test:e2e -- --profile=full     # all local test-*.cjs scripts
 *
 * The browser scripts need the built extension in extension/ and a local
 * Playwright browser channel (default: msedge). CI runs them under xvfb.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
// Tracked scripts live in tests/e2e/ so CI checks them out. Legacy probes and
// Windows-only scripts remain in .temp/e2e/ for the local `full` profile.
const e2eDir = path.join(root, 'tests', 'e2e');
const legacyE2eDir = path.join(root, '.temp', 'e2e');
const manifestPath = path.join(e2eDir, 'e2e.manifest.json');

const args = process.argv.slice(2);
const profileArg = args.find((a) => a.startsWith('--profile='));
const profile = profileArg ? profileArg.slice('--profile='.length) : process.env.E2E_PROFILE || 'ci';

if (!existsSync(manifestPath)) {
  console.error('[e2e] missing manifest: ' + manifestPath);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const scripts = manifest.profiles && manifest.profiles[profile];
if (!Array.isArray(scripts)) {
  console.error('[e2e] unknown profile "' + profile + '". Known: ' + Object.keys(manifest.profiles || {}).join(', '));
  process.exit(1);
}

if (!existsSync(path.join(root, 'extension', 'manifest.json'))) {
  console.error('[e2e] extension/manifest.json missing. Run `npm run build` first.');
  process.exit(1);
}
const playwrightInstalled =
  existsSync(path.join(e2eDir, 'node_modules', 'playwright-core')) ||
  existsSync(path.join(legacyE2eDir, 'node_modules', 'playwright-core'));
if (!playwrightInstalled) {
  console.error('[e2e] playwright-core missing. Run `npm run test:e2e:install` first.');
  process.exit(1);
}

console.log('[e2e] profile=' + profile + ' scripts=' + scripts.length);
for (const name of scripts) {
  const tracked = path.join(e2eDir, name);
  const legacy = path.join(legacyE2eDir, name);
  const script = existsSync(tracked) ? tracked : legacy;
  if (!existsSync(script)) {
    console.error('[e2e] missing script: ' + name + ' (looked in tests/e2e and .temp/e2e)');
    process.exit(1);
  }
  console.log('\n[e2e] === ' + name + ' (' + path.relative(root, script) + ') ===');
  const result = spawnSync(process.execPath, [script], {
    cwd: path.dirname(script),
    env: process.env,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error('[e2e] FAILED: ' + name + ' (exit ' + result.status + ')');
    process.exit(result.status || 1);
  }
}
console.log('\n[e2e] all ' + scripts.length + ' script(s) passed');
