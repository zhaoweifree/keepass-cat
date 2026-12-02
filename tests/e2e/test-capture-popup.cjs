/*
 * A script-opened login popup that submits and closes immediately still has
 * to produce a save prompt once its opener tab navigates.
 *
 * The test page opens a same-origin /popup-login window with window.open(),
 * fills a real username/password form, posts a success message to the opener,
 * and closes. Chromium fires beforeunload but may skip pagehide/unload for
 * window.close(), so this also guards the popup-close detection path.
 */
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTENSION_DIR = process.env.E2E_EXTENSION_DIR || path.resolve(__dirname, '..', '..', 'extension');
const PORT = Number(process.env.E2E_PORT || 8958);
const USER = 'popup-user@example.com';
const PASS = 'popup-Secret-2026';
const CLOSE_MS = Number(process.env.E2E_POPUP_CLOSE_MS || 0);

const parentHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Parent app</title></head><body>
<h2>Parent app</h2>
<button id="open">Open login popup</button>
<script>
document.getElementById('open').addEventListener('click', function () {
  window.open('/popup-login', 'kcLogin', 'width=520,height=560');
});
window.addEventListener('message', function (e) {
  if (e.data && e.data.kcPopupLogin) {
    setTimeout(function () { location.href = '/signed-in?from=popup'; }, 600);
  }
});
</script></body></html>`;

const loginHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Popup sign in</title></head><body>
<h3>Sign in (popup)</h3>
<form id="f" action="/signed-in" method="get">
  <input id="u" type="text" name="username" autocomplete="username">
  <input id="p" type="password" name="password" autocomplete="current-password">
  <button id="go" type="submit">Sign in</button>
</form>
<script>
document.getElementById('f').addEventListener('submit', function (e) {
  e.preventDefault();
  try { window.opener.postMessage({ kcPopupLogin: true }, '*'); } catch (err) {}
  setTimeout(function () { window.close(); }, ${CLOSE_MS});
});
</script></body></html>`;

const doneHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Signed in</title></head><body>
<h2>Signed in</h2><p>The parent tab navigated after the login popup closed.</p></body></html>`;

const server = http.createServer((req, res) => {
  const url = (req.url || '').split('?')[0];
  const body = url === '/popup-login' ? loginHtml : url === '/signed-in' ? doneHtml : parentHtml;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}
function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-capture-popup-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: process.env.E2E_BROWSER_CHANNEL || 'msedge',
    headless: process.env.E2E_HEADLESS === '1',
    args: [
      '--disable-extensions-except=' + EXTENSION_DIR,
      '--load-extension=' + EXTENSION_DIR,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
    ],
  });

  try {
    let sw = context.serviceWorkers()[0] || null;
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
    check('extension service worker started', !!sw, sw ? sw.url() : 'none');
    await sw.evaluate(() => chrome.storage.local.set({ savePromptEnabled: true }));

    const parent = await context.newPage();
    await parent.goto('http://127.0.0.1:' + PORT + '/parent');
    await parent.waitForTimeout(1000);
    check('parent page loaded', (await parent.locator('h2').textContent()).includes('Parent'));

    const opened = context.waitForEvent('page', { timeout: 10000 });
    await parent.click('#open');
    const popup = await opened;
    await popup.waitForLoadState('domcontentloaded');
    await popup.waitForTimeout(1200);
    check('login popup opened with window.opener', await popup.evaluate(() => !!window.opener));
    check('popup has a real password field', !!(await popup.$('input[type="password"]')));

    await popup.fill('#u', USER);
    await popup.fill('#p', PASS);
    const started = Date.now();
    await popup.click('#go');
    for (let i = 0; i < 60 && !popup.isClosed(); i++) await delay(100);
    check('login popup closed itself', popup.isClosed(), Date.now() - started + 'ms');

    let win = null;
    for (let i = 0; i < 80 && !win; i++) {
      win = context.pages().find((p) => p.url().includes('captureSave') && !p.isClosed()) || null;
      if (!win) await delay(100);
    }
    const promptMs = Date.now() - started;
    if (!win) console.log('[diag] pages=' + context.pages().map((p) => p.url()).join(' | '));
    check('save window opened after opener redirected', !!win, win ? win.url() : 'none');
    check('save prompt arrived promptly', !!win && promptMs < 8000, promptMs + 'ms');
    check('opener tab navigated', parent.url().includes('/signed-in'), parent.url());

    if (win) {
      let site = '';
      let user = '';
      let hasPassword = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          if (win.isClosed()) {
            win = context.pages().find((p) => p.url().includes('captureSave') && !p.isClosed());
          }
          if (!win) break;
          await win.bringToFront();
          await win.waitForSelector('.sc-site', { timeout: 4000 });
          site = (await win.textContent('.sc-site')) || '';
          user = (await win.textContent('.sc-user').catch(() => '')) || '';
          hasPassword = !!(await win.$('input[type="password"]'));
          if (site.includes('127.0.0.1')) break;
        } catch (e) {
          await delay(300);
        }
      }
      check('captured site shown', site.includes('127.0.0.1'), site);
      check('captured username shown', user.includes(USER), user);
      check('save window waits for master password', hasPassword);
    }

    const badge = await sw.evaluate(
      () => new Promise((r) => chrome.action.getBadgeText({}, (t) => r(t || '')))
    );
    check('badge shows one pending capture', badge === '1', JSON.stringify(badge));
  } finally {
    await context.close();
    server.close();
  }

  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('E2E ERROR:', err && err.stack ? err.stack : err);
  try { server.close(); } catch (e) {}
  process.exit(1);
});
