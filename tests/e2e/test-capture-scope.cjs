/*
 * Two systems on one site must not share one entry.
 *
 * Reported: an entry saved for xc-dp.cat.com/mcrp/ (admin / 12345) was
 * overwritten when admin / 222111 was saved from mm.cat.com/from — different
 * host, different path, same registrable domain and the same username.
 *
 * The same shape is reproduced here on one host, because hosts cannot be faked
 * locally: an entry at /mcrp/ and a login at /from are unrelated paths, which is
 * exactly the signal loginScopeRank uses.
 *
 * Asserted:
 *   1. the submitted login is offered as a NEW entry ("Save", URL editable),
 *      not as an update of the /mcrp/ entry;
 *   2. after saving, the /mcrp/ entry still holds its original password;
 *   3. the new entry exists with the submitted password, so nothing was lost.
 *
 * The vault is built at start-up and served over HTTP; the upload is parsed
 * back with kdbxweb, so the assertions read the database the extension wrote.
 */
const { chromium } = require('playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kdbxweb = require(path.resolve(__dirname, '..', '..', 'node_modules', 'kdbxweb', 'dist', 'kdbxweb.js'));

const EXTENSION_DIR = process.env.E2E_EXTENSION_DIR || path.resolve(__dirname, '..', '..', 'extension');
const VAULT_PATH = '/vaults/scope.kdbx';
const MASTER = 'e2e-scope-nzim';
const PORT = Number(process.env.E2E_PORT || 8974);
const ORIGIN = `http://127.0.0.1:${PORT}`;

let vaultBuffer = null;

async function buildVault() {
  const cred = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(MASTER));
  const db = kdbxweb.Kdbx.create(cred, 'E2E scope');
  const group = db.createGroup(db.getDefaultGroup(), 'Web');
  const entry = db.createEntry(group);
  entry.fields.set('Title', 'Intranet MCRP');
  entry.fields.set('UserName', 'admin');
  entry.fields.set('Password', kdbxweb.ProtectedValue.fromString('12345'));
  entry.fields.set('URL', `${ORIGIN}/mcrp/`);
  db.setKdf(kdbxweb.Consts.KdfId.Aes);
  return Buffer.from(await db.save());
}

async function readVault(buffer) {
  const cred = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString(MASTER));
  const db = await kdbxweb.Kdbx.load(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
    cred
  );
  const out = [];
  const walk = (group) => {
    (group.entries || []).forEach((e) => {
      const text = (f) => {
        const v = e.fields.get(f);
        return v == null ? '' : v.getText ? v.getText() : String(v);
      };
      out.push({ title: text('Title'), user: text('UserName'), pass: text('Password'), url: text('URL') });
    });
    (group.groups || []).forEach(walk);
  };
  db.groups.forEach(walk);
  return out;
}

const intranetPage = `<!doctype html><html><body><h3>MCRP</h3><p>Intranet console.</p></body></html>`;

const fromPage = `<!doctype html><html><body>
<h3>System B</h3>
<form id="login" onsubmit="return false">
  <input id="user" type="text" autocomplete="username">
  <input id="pass" type="password" autocomplete="current-password">
  <button id="go" type="submit">登录</button>
</form>
<script>
  document.getElementById('go').addEventListener('click', function () {
    setTimeout(function () { location.href = '/portal'; }, 400);
  });
</script>
</body></html>`;

const portalPage = `<!doctype html><html><body><h3>System B</h3><p>Signed in.</p></body></html>`;

const server = http.createServer((req, res) => {
  const pathname = req.url.split('?')[0];
  if (pathname === VAULT_PATH) {
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        vaultBuffer = Buffer.concat(chunks);
        res.writeHead(201, { 'content-type': 'application/octet-stream' });
        res.end('');
      });
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': vaultBuffer.length,
    });
    res.end(vaultBuffer);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (pathname.startsWith('/from')) return res.end(fromPage);
  if (pathname.startsWith('/portal')) return res.end(portalPage);
  if (pathname.startsWith('/mcrp')) return res.end(intranetPage);
  return res.end(intranetPage);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  vaultBuffer = await buildVault();
  const originalBytes = vaultBuffer.length;
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-scope-'));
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
            { serverId: 'e2e-server', url: `http://127.0.0.1:${arg.port}`, username: 'e2e', password: 'e2e-pass' },
          ],
          selectedDatabase: {
            providerKey: 'webdav',
            passwordFile: { serverId: 'e2e-server', title: 'scope.kdbx', path: arg.path },
          },
          // 8 hours: the vault must stay unlocked across the whole test.
          rememberPeriod: 480,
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

    // --- the reported flow: another system on the same site, same username ---
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/from`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#user');
    await page.fill('#user', 'admin');
    await page.fill('#pass', '222111');
    await page.waitForTimeout(600);
    await page.click('#go');

    let win = null;
    for (let i = 0; i < 40 && !win; i++) {
      win = context.pages().find((p) => p.url().includes('captureSave')) || null;
      if (!win) await page.waitForTimeout(250);
    }
    check('login on the second system prompts to save', !!win, win ? win.url() : 'no window');

    if (win) {
      await win.waitForSelector('.save-capture .sc-btn.is-primary', { timeout: 20000 });
      const ui = await win.evaluate(() => {
        const btn = document.querySelector('.save-capture .sc-btn.is-primary');
        const inputs = Array.from(document.querySelectorAll('.save-capture input'));
        return {
          button: btn ? btn.textContent.trim() : '',
          url: inputs[0] ? inputs[0].value : '',
          urlReadonly: inputs[0] ? !!inputs[0].readOnly : null,
        };
      });
      check(
        'prompt is a NEW entry, not an update of the other system',
        !/update|更新/i.test(ui.button),
        JSON.stringify(ui)
      );
      check('URL field is editable for a new entry', ui.urlReadonly === false, JSON.stringify(ui));
      check('entry URL is the page the login was typed on', ui.url.includes('/from'), ui.url);

      await win.click('.save-capture .sc-btn.is-primary');
      await win
        .waitForFunction(
          () => /saved|已保存|已更新/i.test(document.body.innerText),
          undefined,
          { timeout: 30000 }
        )
        .catch(() => {});
      await win.waitForTimeout(1200);
    }

    // The upload is what the database now holds: read it back.
    let saved = [];
    for (let i = 0; i < 20; i++) {
      if (vaultBuffer.length !== originalBytes) {
        try {
          saved = await readVault(vaultBuffer);
          if (saved.length >= 2) break;
        } catch (e) {
          saved = [];
        }
      }
      await page.waitForTimeout(500);
    }
    check('database was written with two entries', saved.length === 2, JSON.stringify(saved));

    const intranet = saved.find((e) => e.url.includes('/mcrp/'));
    const second = saved.find((e) => e.url.includes('/from'));
    check(
      'the other system keeps its own password',
      !!intranet && intranet.pass === '12345',
      intranet ? JSON.stringify(intranet) : 'entry missing'
    );
    check(
      'the new login is stored with the submitted password',
      !!second && second.pass === '222111',
      second ? JSON.stringify(second) : 'entry missing'
    );
    check(
      'a captured login is titled with its address, not the bare hostname',
      !!second && second.title === `${ORIGIN.replace(/^https?:\/\//, '')}/from`,
      second ? second.title : 'entry missing'
    );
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
