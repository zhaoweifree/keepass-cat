/*
 * Portable smoke test for the extracted login-capture queue.
 *
 * Submits a login on a local page and asserts the CURRENT v1.6.1 behaviour:
 * clicking the username field or a privacy checkbox never creates a capture;
 * the save window opens only AFTER the login navigates away; its fields carry
 * the captured values, no overlay is injected into the page, and the badge /
 * encrypted queue follow the same item. No vault, Python or fixed path.
 */
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTENSION_DIR = path.resolve(__dirname, '..', '..', 'extension');
const PORT = Number(process.env.E2E_PORT || 8951);
const USER = 'smoke-user@example.com';
const PASS = 'smoke-Secret-Passw0rd';

const loginPage = `<!doctype html><html><body><h3>Sign in</h3>
<form action="/welcome" method="get">
  <input id="u" type="text" name="username" autocomplete="username">
  <input id="p" type="password" name="password" autocomplete="current-password">
  <label><input id="agree" type="checkbox"> I agree to the privacy policy</label>
  <button id="go" type="submit">Log in</button>
</form></body></html>`;
const welcomePage = `<!doctype html><html><body><h3>Welcome</h3><p>No form.</p></body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(req.url.startsWith('/welcome') ? welcomePage : loginPage);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-smoke-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: process.env.E2E_BROWSER_CHANNEL || 'msedge',
    headless: process.env.E2E_HEADLESS === '1',
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...(process.env.E2E_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    ],
  });

  try {
    // The worker can start during launch, before the event listener is attached.
    let sw = context.serviceWorkers()[0] || null;
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
    check('extension service worker started', !!sw, sw ? sw.url() : 'none');
    await sw.evaluate(() => chrome.storage.local.set({ savePromptEnabled: true }));

    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/login`);
    // Content scripts run at document_idle; give the isolated world a moment
    // to arm its submit listener before the first form submission.
    await page.waitForTimeout(1200);
    await page.fill('#u', USER);
    await page.fill('#p', PASS);

    // Neither re-clicking the username nor ticking a privacy checkbox is a
    // submit. Both used to trigger a save prompt because the click walk
    // reached the `<form class="login-form">` container.
    await page.click('#u');
    await page.check('#agree');
    await page.waitForTimeout(1200);
    let premature = context.pages().find((p) => p.url().includes('captureSave')) || null;
    let earlyQueue = await sw.evaluate(
      () => new Promise((r) => chrome.storage.session.get('capture.queue', r))
    );
    check(
      'clicking username / privacy checkbox does not capture',
      !premature && !earlyQueue['capture.queue'],
      (premature ? 'window opened' : 'no window') + ', queue=' + typeof earlyQueue['capture.queue']
    );

    const started = Date.now();
    await page.click('#go');
    // Poll context.pages(): a popup window is a new target, but event timing
    // around the submit navigation is not fully deterministic across channels.
    let win = null;
    for (let i = 0; i < 40 && !win; i++) {
      win = context.pages().find((p) => p.url().includes('captureSave')) || null;
      if (!win) await page.waitForTimeout(250);
    }
    const openMs = Date.now() - started;
    if (!win) {
      const session = await sw.evaluate(
        () => new Promise((r) => chrome.storage.session.get('capture.queue', r))
      ).catch(() => ({}));
      console.log('[diag] pages=' + context.pages().map((p) => p.url()).join(' | '));
      console.log('[diag] queue=' + typeof session['capture.queue']);
    }
    check('save window opens after successful login', !!win, win ? win.url() : 'no captureSave page');
    check('success prompt is prompt (<5s after submit)', openMs < 5000, openMs + 'ms');
    if (!win) throw new Error('save window did not open');

    // Edge can close a newly opened popup-type window when focus changes.
    // Re-find it before reading its DOM so a stolen focus is not a test failure.
    async function liveSaveWindow() {
      for (let i = 0; i < 20; i++) {
        const found = context.pages().find((p) => p.url().includes('captureSave') && !p.isClosed());
        if (found) {
          try { await found.bringToFront(); } catch (e) {}
          return found;
        }
        await page.waitForTimeout(250);
      }
      return null;
    }
    win = (await liveSaveWindow()) || win;
    if (win.isClosed()) win = await liveSaveWindow();
    if (!win || win.isClosed()) throw new Error('save window closed before it could be inspected');

    // No vault is configured here, so the window stops at its locked card:
    // it still shows the captured site/username and asks for the master password.
    // Edge sometimes closes a popup-type window on focus changes; retry with a
    // freshly found window before reporting a product failure.
    let site = '';
    let user = '';
    let hasPw = false;
    let unlockLabel = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        if (!win || win.isClosed()) win = await liveSaveWindow();
        if (!win || win.isClosed()) throw new Error('save window closed');
        await win.bringToFront();
        await win.waitForSelector('.sc-site', { timeout: 5000 });
        site = (await win.textContent('.sc-site')) || '';
        user = (await win.textContent('.sc-user').catch(() => '')) || '';
        hasPw = !!(await win.$('input[type="password"]'));
        unlockLabel = ((await win.textContent('.sc-panel .sc-actions .sc-btn.is-primary')) || '').trim();
        if (site.includes('127.0.0.1')) break;
      } catch (e) {
        if (attempt === 4) console.log('[diag] save window inspect: ' + (e && e.message));
        await page.waitForTimeout(300);
        win = await liveSaveWindow();
      }
    }
    check('captured site shown in save window', site.includes('127.0.0.1'), site);
    check('captured username shown in save window', user.includes(USER), user);
    check('locked save window asks for master password', hasPw);
    check('locked button says Unlock, not Unlock and save', /^(解锁|Unlock)$/.test(unlockLabel), unlockLabel);

    const injected = await page.evaluate(() => ({
      dialog: !!document.getElementById('__keepass-cat-save-dialog'),
      fixedOverlays: Array.from(document.querySelectorAll('body > div')).filter((d) =>
        /position:\s*fixed/i.test(d.getAttribute('style') || '')
      ).length,
    }));
    check(
      'no overlay injected into the page',
      injected.dialog === false && injected.fixedOverlays === 0,
      JSON.stringify(injected)
    );

    const badge = await sw.evaluate(
      () => new Promise((r) => chrome.action.getBadgeText({}, (t) => r(t || '')))
    );
    check('badge shows one pending capture', badge === '1', JSON.stringify(badge));

    const session = await sw.evaluate(
      () => new Promise((r) => chrome.storage.session.get('capture.queue', r))
    );
    check('queue stored as encrypted session blob', typeof session['capture.queue'] === 'string');

    // Extension pages have chrome.runtime; a normal web page does not.
    try {
      if (!win || win.isClosed()) win = await liveSaveWindow();
      if (win && !win.isClosed()) {
        await win.evaluate(
          () => new Promise((r) => chrome.runtime.sendMessage({ m: 'refreshBadge' }, r))
        );
      }
    } catch (e) {}
    await win.waitForTimeout(300);
    const badgeAfter = await sw.evaluate(
      () => new Promise((r) => chrome.action.getBadgeText({}, (t) => r(t || '')))
    );
    check('refreshBadge keeps the pending count', badgeAfter === '1', JSON.stringify(badgeAfter));
  } finally {
    await context.close();
    server.close();
  }

  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('E2E ERROR:', err && err.message ? err.message : err);
  try { server.close(); } catch (e) {}
  process.exit(1);
});
