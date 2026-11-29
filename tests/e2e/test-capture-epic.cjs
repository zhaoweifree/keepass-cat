/*
 * Epic Games' login (www.epicgames.com/id/login) is a two-step flow with a
 * twist: the e-mail step already carries an `input[type=password]`
 * (autocomplete=current-password) parked at left:-9999px, the classic bait for
 * password managers. It has size and opacity, so the old visibility test called
 * it visible and the step looked like a password page:
 *   - the account was never remembered for the next step, and
 *   - the inline icon skipped the e-mail field because a "visible" password
 *     already existed.
 * The password step then renders the address back in a readonly input, so the
 * entry has to be filed under that account even though nothing can be typed.
 *
 * The pages here copy that shape:
 *   /id/login            e-mail + off-screen password bait, JS submit -> next URL
 *   /id/login/password   password only, no account field at all
 *   /id/login/held       password + readonly e-mail, as the real page renders it
 *
 * Asserted here:
 *   1. the e-mail step prompts nothing and remembers the account;
 *   2. the password step is captured under that remembered account;
 *   3. a readonly address on the page is used when nothing was remembered;
 *   4. the off-screen bait is never the password that gets saved.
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
const PORT = Number(process.env.E2E_PORT || 8965);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// A different registrable site on the same server: the store the identity
// provider hands the user over to (store.epicgames.com for www.epicgames.com).
const APP_ORIGIN = `http://localhost:${PORT}`;
const EMAIL = 'epic.user@example.com';
const HELD_EMAIL = 'held.user@example.com';

const emailStep = `<!doctype html><html><body>
<form id="f">
  <input id="email" type="email" name="email" autocomplete="username" placeholder="电子邮件地址">
  <input id="password" type="password" name="password" autocomplete="current-password"
         style="position:absolute;left:-9999px;top:0;width:40px;height:48px">
  <button id="continue" type="submit">继续</button>
</form>
<script>
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    setTimeout(function () { location.href = '/id/login/password?lang=zh-CN'; }, 30);
  });
</script>
</body></html>`;

const passwordStep = `<!doctype html><html><body>
<h3>登录 Epic Games</h3>
<p>密码</p>
<form id="f">
  <input id="password" type="password" name="password" autocomplete="current-password">
  <button id="continue" type="submit">登录</button>
</form>
<script>
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    setTimeout(function () { location.href = '${APP_ORIGIN}/app'; }, 30);
  });
</script>
</body></html>`;

const heldPasswordStep = passwordStep
  .replace(
    '<form id="f">',
    '<form id="f">\n  <input id="email" type="email" name="email" autocomplete="username" readonly value="' +
      HELD_EMAIL +
      '">'
  )
  .replace('/id/login/password', '/id/login/held');

const appPage = `<!doctype html><html><body><h3>Epic Games Store</h3><p>已登录。</p></body></html>`;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === VAULT_PATH) {
    const body = fs.readFileSync(VAULT);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': body.length,
    });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (url === '/id/login') return res.end(emailStep);
  if (url === '/id/login/password') return res.end(passwordStep);
  if (url === '/id/login/held') return res.end(heldPasswordStep);
  if (url === '/app') return res.end(appPage);
  return res.end('<html><body>home</body></html>');
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-epic-'));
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
    await sw.evaluate(
      (arg) => {
        chrome.storage.local.set({
          savePromptEnabled: true,
          webdavEnabled: true,
          webdavServerList: [
            {
              serverId: 'e2e-server',
              url: `http://127.0.0.1:${arg.port}`,
              username: 'e2e',
              password: 'e2e-pass',
            },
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
    await popup.waitForTimeout(600);
    await popup.close();
    check('vault unlocked (entry mirror present)', true);

    const saveWindow = () => context.pages().find((p) => p.url().includes('captureSave')) || null;
    async function waitForWindow(ms) {
      for (let i = 0; i < ms / 250; i++) {
        const win = saveWindow();
        if (win) return win;
        await new Promise((r) => setTimeout(r, 250));
      }
      return null;
    }
    async function closeSaveWindows() {
      for (const p of context.pages()) {
        if (p.url().includes('captureSave')) await p.close().catch(() => {});
      }
    }
    async function promptValues(win) {
      await win.waitForTimeout(1500);
      return win
        .evaluate(() => Array.from(document.querySelectorAll('input')).map((i) => i.value))
        .catch(() => []);
    }

    // --- 1 + 2 + 4: e-mail step with an off-screen password, then the password step
    await closeSaveWindows();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/id/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#email');
    await page.fill('#email', EMAIL);
    await page.waitForTimeout(300);
    await page.click('#continue');
    await page.waitForURL(/\/id\/login\/password/, { timeout: 15000 });
    await page.waitForTimeout(1200);

    check('the e-mail step prompts nothing', !saveWindow(), saveWindow() ? 'window opened' : 'no window');
    check(
      'the e-mail step remembers the account',
      logs.some((l) => l.includes('account remembered')),
      ''
    );

    await page.waitForSelector('#password');
    await page.fill('#password', 'epic-secret-pass');
    await page.waitForTimeout(300);
    await page.click('#continue');

    const win = await waitForWindow(20000);
    check('the password step is captured', !!win, win ? win.url() : 'no window');
    if (win) {
      const values = await promptValues(win);
      check(
        'the entry is filed under the remembered account',
        values.indexOf(EMAIL) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      check(
        'the typed password is the one saved (not the off-screen bait)',
        values.indexOf('epic-secret-pass') >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      check(
        'the auth-step URL is saved as the site',
        values.indexOf(`${ORIGIN}/`) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      await win.close().catch(() => {});
    }
    await page.close().catch(() => {});

    // --- 3: nothing remembered, the page prints a readonly address ----------
    await closeSaveWindows();
    const page2 = await context.newPage();
    await page2.goto(`${ORIGIN}/id/login/held`, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('#password');
    await page2.fill('#password', 'held-secret-pass');
    await page2.waitForTimeout(300);
    await page2.click('#continue');
    const win2 = await waitForWindow(20000);
    check('a direct password step is captured', !!win2, win2 ? win2.url() : 'no window');
    if (win2) {
      const values = await promptValues(win2);
      check(
        'the readonly address on the page becomes the username',
        values.indexOf(HELD_EMAIL) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      await win2.close().catch(() => {});
    }
    await page2.close().catch(() => {});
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
