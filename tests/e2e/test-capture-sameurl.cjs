/*
 * Regression test for the two login shapes that used to vanish silently:
 *
 *  1. classic POST that renders its result at the SAME url — the old
 *     confirmation ignored "same url" navigations, so the candidate timed out
 *     after 30s and no save prompt ever appeared;
 *  2. AJAX login that removes the form without touching the url or printing a
 *     "sign out" marker — the old success check required that marker.
 *
 * Both must now open the save window. No vault, Python or fixed path.
 */
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTENSION_DIR = path.resolve(__dirname, '..', '..', 'extension');
const PORT = Number(process.env.E2E_PORT_SAMEURL || 8953);
const USER_SAME = 'same-url-user@example.com';
const USER_SPA = 'spa-user@example.com';
const PASS = 'same-url-Secret-Passw0rd';

const formPage = `<!doctype html><html><body><h3>Sign in</h3>
<form id="f" action="/login" method="post">
  <input id="u" type="text" name="username" autocomplete="username">
  <input id="p" type="password" name="password" autocomplete="current-password">
  <button id="go" type="submit">Log in</button>
</form></body></html>`;

/* Same url, no password field: exactly what a server-rendered login returns. */
const signedInSameUrl = `<!doctype html><html><body><h3>You are signed in</h3>
<p>Welcome back.</p></body></html>`;

/* SPA: form removed in place, url untouched, no "sign out" words anywhere. */
const spaPage = `<!doctype html><html><body><h3>Sign in</h3>
<form id="f" action="/spa" method="get">
  <input id="u" type="text" name="username" autocomplete="username">
  <input id="p" type="password" name="password" autocomplete="current-password">
  <button id="go" type="submit">Log in</button>
</form>
<div id="done"></div>
<script>
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    setTimeout(function () {
      var f = document.getElementById('f');
      if (f) f.remove();
      document.getElementById('done').textContent = 'Welcome back.';
    }, 200);
  });
</script></body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.method === 'POST' && req.url.startsWith('/login')) {
    res.end(signedInSameUrl);
    return;
  }
  if (req.url.startsWith('/spa')) {
    res.end(spaPage);
    return;
  }
  res.end(formPage);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

async function waitForNewSaveWindow(context, known, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = context
      .pages()
      .find((p) => p.url().includes('captureSave') && !known.has(p.url()) && !p.isClosed());
    if (found) return found;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

/*
 * The popup reads the pending capture out of extension storage after it opens,
 * so its body can be empty on the first paint. On a fast local machine that
 * round-trip often finishes before the test reads it; on a CI runner it does
 * not. Both login shapes must poll for the account before asserting on it.
 */
async function promptText(win, needle) {
  let text = '';
  for (let i = 0; i < 20 && !text.includes(needle); i++) {
    text = ((await win.textContent('body').catch(() => '')) || '').replace(/\s+/g, ' ');
    if (!text.includes(needle)) await new Promise((r) => setTimeout(r, 250));
  }
  return text;
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-sameurl-'));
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
    let sw = context.serviceWorkers()[0] || null;
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
    check('extension service worker started', !!sw, sw ? sw.url() : 'none');
    await sw.evaluate(() => chrome.storage.local.set({ savePromptEnabled: true }));

    /* --- 1) POST to the same url ------------------------------------- */
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/login`);
    await page.waitForTimeout(1200);
    await page.fill('#u', USER_SAME);
    await page.fill('#p', PASS);
    const seen = new Set(context.pages().map((p) => p.url()));
    await page.click('#go');
    const win = await waitForNewSaveWindow(context, seen, 10000);
    check('same-URL POST login opens the save prompt', !!win, win ? win.url() : 'no window');
    if (win) {
      const text = await promptText(win, USER_SAME);
      check('prompt carries the captured account', text.includes(USER_SAME), text.slice(0, 160));
      check('main page stayed at the login url', page.url() === `http://127.0.0.1:${PORT}/login`, page.url());
    }

    /* --- 2) AJAX login, form removed in place ------------------------- */
    const page2 = await context.newPage();
    await page2.goto(`http://127.0.0.1:${PORT}/spa`);
    await page2.waitForTimeout(1200);
    await page2.fill('#u', USER_SPA);
    await page2.fill('#p', PASS);
    const seen2 = new Set(context.pages().map((p) => p.url()));
    await page2.click('#go');
    const win2 = await waitForNewSaveWindow(context, seen2, 10000);
    check('in-place AJAX login opens the save prompt', !!win2, win2 ? win2.url() : 'no window');
    if (win2) {
      const text = await promptText(win2, USER_SPA);
      check('spa prompt carries the captured account', text.includes(USER_SPA), text.slice(0, 160));
    }
  } finally {
    await context.close();
    server.close();
  }

  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('E2E ERROR:', err && err.message ? err.message : err);
  try {
    server.close();
  } catch (e) {}
  process.exit(1);
});
