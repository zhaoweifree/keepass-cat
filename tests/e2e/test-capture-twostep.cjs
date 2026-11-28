/*
 * Two-step logins: the account and the password are submitted on two different
 * pages, which is how accounts.google.com works (identifier page, then
 * /signin/challenge/pwd). The password step renders no account field at all, so
 * a capture that only looks at the current document can never file an entry
 * under a username.
 *
 * The pages here copy the parts that matter:
 *   - no <form> at all, <button type="button">下一步</button> submitted by JS;
 *   - step 1 has a hidden password input (name=hiddenPassword) and no visible
 *     one, so the old "no password here" logic saw a plain page;
 *   - step 2 has a visible password and nothing else — no username input, no
 *     hidden identifier — so only the remembered account can supply it.
 *
 * Asserted here:
 *   1. the account step stores the account and prompts nothing;
 *   2. the password step is captured and filed under that account;
 *   3. a federated redirect (different site) confirms the login;
 *   4. a same-site move to another auth page does NOT confirm it early.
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
const PORT = Number(process.env.E2E_PORT || 8964);
const ORIGIN = `http://127.0.0.1:${PORT}`;
// A different registrable site on the same server: the "app" the identity
// provider hands the user over to.
const APP_ORIGIN = `http://localhost:${PORT}`;

const identifierPage = `<!doctype html><html><body>
<h3>登录</h3>
<p>使用您的 Google 账号</p>
<input id="identifier" type="text" name="identifier" autocomplete="username webauthn"
       placeholder="邮箱或电话号码">
<input type="password" name="hiddenPassword" autocomplete="" style="display:none">
<button id="next" type="button">下一步</button>
<script>
  document.getElementById('next').addEventListener('click', function () {
    setTimeout(function () { location.href = '/v3/signin/challenge/pwd'; }, 30);
  });
</script>
</body></html>`;

const passwordPage = `<!doctype html><html><body>
<h3>欢迎</h3>
<p><span id="who"></span></p>
<input id="password" type="password" autocomplete="current-password" placeholder="输入您的密码">
<button id="next" type="button">下一步</button>
<script>
  document.getElementById('next').addEventListener('click', function () {
    setTimeout(function () { location.href = '${APP_ORIGIN}/app'; }, 30);
  });
</script>
</body></html>`;

// Same-site auth step: the tab moves on to a second factor first.
const passwordPageWithTotp = `<!doctype html><html><body>
<h3>欢迎</h3>
<input id="password" type="password" autocomplete="current-password" placeholder="输入您的密码">
<button id="next" type="button">下一步</button>
<script>
  document.getElementById('next').addEventListener('click', function () {
    setTimeout(function () { location.href = '/v3/signin/challenge/totp'; }, 30);
  });
</script>
</body></html>`;

const totpPage = `<!doctype html><html><body>
<h3>2 步验证</h3>
<input id="code" type="tel" name="totp" placeholder="验证码">
<button id="next" type="button">下一步</button>
<script>
  document.getElementById('next').addEventListener('click', function () {
    setTimeout(function () { location.href = '/app'; }, 30);
  });
</script>
</body></html>`;

const appPage = `<!doctype html><html><body><h3>收件箱</h3><p>已登录。</p></body></html>`;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  // The extension reads a real vault over HTTP, so the save window renders its
  // fields instead of the inline unlock form.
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
  if (url === '/start') return res.end(identifierPage);
  if (url === '/start-totp') return res.end(identifierPage.replace('/v3/signin/challenge/pwd', '/v3/signin/challenge/pwd2'));
  if (url === '/v3/signin/challenge/pwd') return res.end(passwordPage);
  if (url === '/v3/signin/challenge/pwd2') return res.end(passwordPageWithTotp);
  if (url === '/v3/signin/challenge/totp') return res.end(totpPage);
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-twostep-'));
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

    // Unlock through the popup: the entry mirror only exists once unlocked, and
    // the save window needs it to show the group picker.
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

    async function saveWindow() {
      return context.pages().find((p) => p.url().includes('captureSave')) || null;
    }
    async function waitForWindow(ms) {
      for (let i = 0; i < ms / 250; i++) {
        const win = await saveWindow();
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

    // --- 1 + 2 + 3: account step, password step, federated redirect ----------
    await closeSaveWindows();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/start`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#identifier');
    await page.fill('#identifier', 'two.step@example.com');
    await page.waitForTimeout(400);
    await page.click('#next');
    await page.waitForURL(/challenge\/pwd/, { timeout: 15000 });
    await page.waitForTimeout(1200);

    check(
      'account step prompts nothing',
      !(await saveWindow()),
      (await saveWindow()) ? 'window opened' : 'no window'
    );
    check(
      'account step is remembered for the next page',
      logs.some((l) => l.includes('account remembered')),
      ''
    );

    await page.waitForSelector('#password');
    await page.fill('#password', 'two-step-pass');
    await page.waitForTimeout(400);
    await page.click('#next');

    const win = await waitForWindow(20000);
    check('password step is captured', !!win, win ? win.url() : 'no window');
    if (win) {
      check(
        'federated redirect confirms the login',
        logs.some((l) => l.includes('cross-site redirect accepted')),
        ''
      );
      const values = await promptValues(win);
      check(
        'entry carries the account from the previous page',
        values.indexOf('two.step@example.com') >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      check(
        'auth-step URL is saved as the site, not the one-time path',
        values.indexOf(`${ORIGIN}/`) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      await win.close().catch(() => {});
    }
    await page.close().catch(() => {});

    // --- 4: a same-site auth step must not confirm the login ---------------
    await closeSaveWindows();
    const page2 = await context.newPage();
    await page2.goto(`${ORIGIN}/start-totp`, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('#identifier');
    await page2.fill('#identifier', 'totp.user@example.com');
    await page2.waitForTimeout(400);
    await page2.click('#next');
    await page2.waitForURL(/challenge\/pwd2/, { timeout: 15000 });
    await page2.waitForSelector('#password');
    await page2.fill('#password', 'totp-pass');
    await page2.waitForTimeout(400);
    await page2.click('#next');
    await page2.waitForURL(/challenge\/totp/, { timeout: 15000 });
    await page2.waitForTimeout(1500);
    check(
      'an intermediate auth page does not confirm the login',
      !(await saveWindow()),
      (await saveWindow()) ? 'window opened too early' : 'no window'
    );
    check(
      'the auth step is recognised by its URL',
      logs.some((l) => l.includes('still an auth step')),
      ''
    );

    await page2.waitForSelector('#next');
    await page2.click('#next');
    const win2 = await waitForWindow(20000);
    check('the login is confirmed once the tab lands on the app', !!win2, win2 ? win2.url() : 'no window');
    if (win2) {
      const values = await promptValues(win2);
      check(
        'second-flow entry keeps its own account',
        values.indexOf('totp.user@example.com') >= 0,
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
