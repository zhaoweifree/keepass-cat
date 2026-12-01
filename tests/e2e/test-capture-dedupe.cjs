/*
 * Login capture on a hostile form shape, and the duplicate / update rules.
 *
 * The page mimics www.smzdm.com's login modal, which defeated both rules the
 * extension relied on:
 *   - the form lives in a same-site IFRAME (zhiyou.smzdm.com/.../window/), so
 *     the submit is never the top document's;
 *   - the real password input is marked autocomplete="new-password" and a
 *     32x2 decoy "current-password" input sits next to it, so the old
 *     "genuine current-password field exists" rule made the real field
 *     unfillable and uncapturable;
 *   - the submit control is <button type="button">登录</button> submitted by JS.
 *
 * Asserted here:
 *   1. a login in that shape is captured, and the entry is filed under the TOP
 *      page URL (not the widget URL);
 *   2. credentials that are already saved are NOT offered again — the site's
 *      own older entry matches by site, not by string;
 *   3. a changed password still prompts, as an update of the saved entry.
 *
 * Run `node make-vault.cjs` after changing the fixture entries or the port.
 */
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTENSION_DIR = path.resolve(__dirname, '..', '..', 'extension');
const VAULT = path.join(__dirname, 'fixtures', 'dedupe.kdbx');
const VAULT_PATH = '/vaults/dedupe.kdbx';
const MASTER = 'e2e-master-pass';
const PORT = Number(process.env.E2E_PORT || 8961);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const topPage = `<!doctype html><html><body>
<h3>Home</h3><p>No password field here: the login lives in a widget.</p>
<iframe src="/widget" width="420" height="360" style="border:0"></iframe>
</body></html>`;

/*
 * The widget: a decoy password input that is deliberately too small to use,
 * the real one marked new-password, and a JS-submitted <button type="button">.
 */
const widgetPage = `<!doctype html><html><body>
<form id="login" onsubmit="return false">
  <input id="user" type="text" autocomplete="username" placeholder="phone or e-mail">
  <input id="decoy" type="password" autocomplete="current-password"
         style="width:32px;height:2px;padding:0;border:0;position:absolute;opacity:1">
  <input id="pass" type="password" autocomplete="new-password" placeholder="password">
  <button id="go" type="button">登录</button>
</form>
<script>
  document.getElementById('go').addEventListener('click', function () {
    // Same shape as the real site: the widget asks the tab to continue.
    setTimeout(function () { top.location.href = '/welcome'; }, 30);
  });
</script>
</body></html>`;

const welcomePage = `<!doctype html><html><body><h3>Welcome</h3><p>Signed in.</p></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === VAULT_PATH) {
    const body = fs.readFileSync(VAULT);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (req.url.startsWith('/welcome')) return res.end(welcomePage);
  if (req.url.startsWith('/widget')) return res.end(widgetPage);
  return res.end(topPage);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-dedupe-'));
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

  const logs = [];
  context.on('console', (m) => logs.push(m.text()));

  try {
    let sw = context.serviceWorkers()[0] || null;
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
    sw.on('console', (m) => logs.push('[sw] ' + m.text()));
    check('extension service worker started', !!sw, sw ? sw.url() : 'none');
    const extId = new URL(sw.url()).host;

    // Point the extension at a vault served over HTTP, then unlock it through
    // the popup so the entry mirror exists (dedupe needs decrypted entries).
    await sw.evaluate(
      (arg) => {
        chrome.storage.local.set({
          savePromptEnabled: true,
          webdavEnabled: true,
          webdavServerList: [
            { serverId: 'e2e-server', url: `http://127.0.0.1:${arg.port}`, username: 'e2e', password: 'e2e-pass' },
          ],
          selectedDatabase: {
            providerKey: 'webdav',
            passwordFile: { serverId: 'e2e-server', title: 'dedupe.kdbx', path: arg.path },
          },
          rememberPeriod: 1,
        });
      },
      { port: PORT, path: VAULT_PATH }
    );

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/dist/popup.html`);
    await popup.waitForSelector('#masterPassword', { timeout: 30000 });
    await popup.fill('#masterPassword', MASTER);
    await popup.click('button.action-button');
    await popup.waitForFunction(() => !!document.querySelector('.entries, .search'), undefined, {
      timeout: 60000,
    });
    await popup.waitForTimeout(800);
    await popup.close();
    check('vault unlocked (entry mirror present)', true);

    /*
     * storage.session is capped at 1 MB before Chromium 112, so the entry
     * mirror written there is slimmed while storage.local keeps the complete
     * entries. The fixture's first entry carries ~6 KB of notes, so the two
     * copies differ by far more than bookkeeping overhead.
     */
    const mirrorBytes = await sw.evaluate(() => {
      const used = (area, key) =>
        new Promise((r) => (area === 'local' ? chrome.storage.local : chrome.storage.session).getBytesInUse(key, r));
      return Promise.all([used('session', 'secureCache.entries'), used('local', 'secureCache.entries')]).then(
        ([session, local]) => ({ session, local })
      );
    });
    check(
      'session mirror is present and smaller than the complete local copy',
      mirrorBytes.session > 0 && mirrorBytes.session < mirrorBytes.local - 2000,
      JSON.stringify(mirrorBytes)
    );

    async function closeSaveWindows() {
      for (const p of context.pages()) {
        if (p.url().includes('captureSave')) await p.close().catch(() => {});
      }
    }

    async function login(username, password) {
      // Nothing from a previous case may answer for this one.
      await closeSaveWindows();
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
      let frame = null;
      for (let i = 0; i < 25 && !frame; i++) {
        frame = page.frames().find((f) => f.url().includes('/widget')) || null;
        if (!frame) await page.waitForTimeout(200);
      }
      if (!frame) {
        throw new Error('login widget frame missing; frames=' + page.frames().map((f) => f.url()).join('|'));
      }
      await frame.waitForSelector('#user');
      await frame.fill('#user', username);
      await frame.fill('#pass', password);
      // Let the content script arm itself before the submitting click.
      await page.waitForTimeout(600);
      const before = context.pages().length;
      await frame.evaluate(() => document.getElementById('go').click());

      let win = null;
      for (let i = 0; i < 40 && !win; i++) {
        win = context.pages().find((p) => p.url().includes('captureSave')) || null;
        if (!win) await page.waitForTimeout(250);
      }
      // A duplicate is silent: no window, no notification.
      await page.waitForTimeout(1200);
      return { page, win, before };
    }

    // 1 + 2: already saved (same site, different path, same credentials).
    const dup = await login('dup-user', 'dup-pass');
    check(
      'saved login is not offered again',
      !dup.win,
      dup.win ? 'window opened: ' + dup.win.url() : 'no window'
    );
    check(
      'duplicate detected by site, not by URL string',
      logs.some((l) => l.includes('duplicate, nothing to save')),
      ''
    );
    check(
      'duplicate leaves no capture window behind',
      !context.pages().some((p) => p.url().includes('captureSave')),
      context.pages().map((p) => p.url().slice(0, 60)).join(' | ')
    );
    if (dup.page) await dup.page.close();

    // 3: same site and username, different password → still a prompt, as update.
    const upd = await login('upd-user', 'new-pass');
    check('changed password still prompts', !!upd.win, upd.win ? upd.win.url() : 'no window');
    if (upd.win) {
      const win = upd.win;
      await win.waitForTimeout(1500);
      const text = await win.evaluate(() => document.body.innerText).catch(() => '');
      check(
        'prompt offers an update of the saved entry',
        /update/i.test(text),
        text.replace(/\s+/g, ' ').slice(0, 160)
      );
    }

    // 1: a brand-new login in the hostile widget shape is captured, filed
    // under the top page rather than the widget URL.
    const fresh = await login('fresh-user', 'fresh-pass');
    check('hostile widget login is captured', !!fresh.win, fresh.win ? fresh.win.url() : 'no window');
    if (fresh.win) {
      const win = fresh.win;
      await win.waitForTimeout(1500);
      const values = await win
        .evaluate(() => Array.from(document.querySelectorAll('input')).map((i) => i.value))
        .catch(() => []);
      check(
        'entry URL is the page, not the widget',
        values.indexOf(`${ORIGIN}/login`) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      check(
        'captured username is the one typed in the widget',
        values.indexOf('fresh-user') >= 0,
        JSON.stringify(values.slice(0, 4))
      );
    }
  } finally {
    if (failures) {
      console.log('\n--- capture log ---');
      logs.filter((l) => l.includes('[capture]')).forEach((l) => console.log('  ' + l));
    }
    await context.close();
    server.close();
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAILED: ' + (e && e.stack ? e.stack : e));
  server.close();
  process.exit(1);
});
