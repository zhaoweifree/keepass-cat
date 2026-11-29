/*
 * Web-component logins: the form lives inside an open shadow root.
 *
 * `document.getElementsByTagName('INPUT')` never reaches into a shadow root, and
 * a `submit` event is not composed, so a document-level listener never sees it.
 * Clicks and Enter ARE composed, but at the document boundary `event.target` is
 * retargeted to the shadow host — walking `parentElement` from there finds no
 * login button at all. That combination kept every Lit/Polymer/Salesforce-style
 * login invisible to both the icon and the capture path.
 *
 * The pages here copy that shape and assert both submit routes:
 *   1. clicking the button inside the shadow root;
 *   2. pressing Enter in the shadow password field.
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
const PORT = Number(process.env.E2E_PORT || 8966);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const shadowLogin = (mode) => `<!doctype html><html><body>
<h3>Web component login</h3>
<div id="host"></div>
<script>
  var root = document.getElementById('host').attachShadow({ mode: 'open' });
  root.innerHTML =
    '<form id="f">' +
    '<input id="email" type="email" name="email" autocomplete="username">' +
    '<input id="password" type="password" name="password" autocomplete="current-password">' +
    '<button id="go" type="submit">登录</button>' +
    '</form>';
  root.querySelector('#f').addEventListener('submit', function (e) {
    e.preventDefault();
    setTimeout(function () { location.href = '/app'; }, 30);
  });
  if ('${mode}' === 'enter') {
    root.querySelector('#password').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') root.querySelector('#f').requestSubmit();
    });
  }
</script>
</body></html>`;

const plainLogin = `<!doctype html><html><body>
<form id="f">
  <input id="email" type="email" name="email" autocomplete="username">
  <input id="password" type="password" name="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>
<script>
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    setTimeout(function () { location.href = '/app'; }, 30);
  });
</script>
</body></html>`;

const appPage = `<!doctype html><html><body><h3>控制台</h3><p>已登录。</p></body></html>`;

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
  if (url === '/login') return res.end(shadowLogin('click'));
  if (url === '/plain') return res.end(plainLogin);
  if (url === '/login-enter') return res.end(shadowLogin('enter'));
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-shadow-'));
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

    // --- 0: control, a plain login form on the same server -------------------
    await closeSaveWindows();
    const control = await context.newPage();
    await control.goto(`${ORIGIN}/plain`, { waitUntil: 'domcontentloaded' });
    await control.fill('#email', 'plain.user@example.com');
    await control.fill('#password', 'plain-pass');
    await control.waitForTimeout(300);
    await control.click('#go');
    const win0 = await waitForWindow(20000);
    check('control: a plain login is captured', !!win0, win0 ? win0.url() : 'no window');
    if (win0) await win0.close().catch(() => {});
    await control.close().catch(() => {});

    // --- 1: click the submit button inside the shadow root -------------------
    await closeSaveWindows();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      const root = document.getElementById('host').shadowRoot;
      root.querySelector('#email').value = 'shadow.user@example.com';
      root.querySelector('#password').value = 'shadow-pass-one';
    });
    await page.waitForTimeout(400);
    // Playwright cannot click inside a shadow root by CSS selector, so the click
    // is dispatched on the real button node.
    await page.evaluate(() => {
      document.getElementById('host').shadowRoot.querySelector('#go').click();
    });
    const win = await waitForWindow(20000);
    check('a shadow-root login is captured on click', !!win, win ? win.url() : 'no window');
    if (win) {
      const values = await promptValues(win);
      check(
        'the shadow form credentials are saved',
        values.indexOf('shadow.user@example.com') >= 0 && values.indexOf('shadow-pass-one') >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      check(
        'the entry is filed under the page URL',
        values.indexOf(`${ORIGIN}/login`) >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      await win.close().catch(() => {});
    }
    await page.close().catch(() => {});

    // --- 2: Enter inside the shadow password field --------------------------
    await closeSaveWindows();
    const page2 = await context.newPage();
    await page2.goto(`${ORIGIN}/login-enter`, { waitUntil: 'domcontentloaded' });
    await page2.evaluate(() => {
      const root = document.getElementById('host').shadowRoot;
      root.querySelector('#email').value = 'shadow.enter@example.com';
      root.querySelector('#password').value = 'shadow-pass-two';
    });
    await page2.waitForTimeout(400);
    await page2.evaluate(() => {
      const input = document.getElementById('host').shadowRoot.querySelector('#password');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
    });
    const win2 = await waitForWindow(20000);
    check('a shadow-root login is captured on Enter', !!win2, win2 ? win2.url() : 'no window');
    if (win2) {
      const values = await promptValues(win2);
      check(
        'the Enter path keeps its own account',
        values.indexOf('shadow.enter@example.com') >= 0,
        JSON.stringify(values.slice(0, 4))
      );
      await win2.close().catch(() => {});
    }
    await page2.close().catch(() => {});
  } finally {
    if (failures || process.env.E2E_VERBOSE === '1') {
      console.log('\n--- page / worker log ---');
      logs.forEach((l) => console.log('  ' + l));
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
