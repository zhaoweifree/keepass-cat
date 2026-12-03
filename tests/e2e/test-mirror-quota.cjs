/*
 * 会话配额耗尽时的内存管理行为（Chromium 108 的 1 MB 场景）。
 *
 * 以前的失败方式是静默的：
 *   - 会话镜像写不进去，旧值还留在键里 → 去重读到过期数据 → 登录不再提示保存
 *   - 登录候选和队列也挤在 session → 写失败后登录“什么都不发生”
 *
 * 现在期望：
 *   1. 镜像写入失败会删掉会话键，并记一条内存管理日志（设置页可见）
 *   2. 匹配/去重回落到 local 的完整副本，已保存的密码仍然不重复提示
 *   3. 新登录仍然弹保存窗口（候选存 local，不受会话配额影响）
 *
 * 不需要 Python：夹具是仓库里的 fixtures/dedupe.kdbx，通过 HTTP 提供。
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
// 夹具里的条目 URL 用的是 8961（见 make-vault.cjs），登录页必须在同一端口
// 才会被 loginUrlRank 视为同一站点。
const PORT = Number(process.env.E2E_PORT || 8961);
const ORIGIN = `http://127.0.0.1:${PORT}`;

const loginPage = `<!doctype html><html><body><h3>Sign in</h3>
<form action="/welcome" method="get">
  <input id="u" type="text" name="username" autocomplete="username">
  <input id="p" type="password" name="password" autocomplete="current-password">
  <button id="go" type="submit">Log in</button>
</form></body></html>`;
const welcomePage = `<!doctype html><html><body><h3>Welcome</h3><p>No form.</p></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === VAULT_PATH) {
    const body = fs.readFileSync(VAULT);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url.startsWith('/welcome') ? welcomePage : loginPage);
});

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-quota-'));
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
            passwordFile: { serverId: 'e2e-server', title: 'dedupe.kdbx', path: arg.path },
          },
          // 8 小时：测试中途不能触发自动锁定
          rememberPeriod: 480,
        });
      },
      { port: PORT, path: VAULT_PATH }
    );

    // ---- 解锁，让完整条目副本进入 local --------------------------------
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/dist/popup.html`);
    await popup.waitForSelector('#masterPassword', { timeout: 30000 });
    await popup.fill('#masterPassword', MASTER);
    await popup.click('button.action-button');
    await popup.waitForFunction(() => !!document.querySelector('.entries, .search'), undefined, {
      timeout: 60000,
    });
    await popup.waitForTimeout(600);
    check('vault unlocked', true);
    await popup.close();

    // ---- 把 storage.session 灌到几乎满（模拟 Chrome 108 的 1 MB） ------
    const fill = await sw.evaluate(async () => {
      const quota = chrome.storage.session.QUOTA_BYTES;
      const used = () => new Promise((r) => chrome.storage.session.getBytesInUse(null, r));
      let lo = 0;
      let hi = quota;
      let best = 0;
      for (let i = 0; i < 26 && lo <= hi; i++) {
        const mid = Math.floor((lo + hi) / 2);
        try {
          await chrome.storage.session.set({ __quota_pad__: 'x'.repeat(mid) });
          best = mid;
          lo = mid + 1;
        } catch (e) {
          hi = mid - 1;
        }
      }
      await chrome.storage.session.set({ __quota_pad__: 'x'.repeat(Math.max(0, best)) }).catch(() => {});
      return { quota, used: await used(), best };
    });
    const free = fill.quota - fill.used;
    check('session storage is nearly full', free > 0 && free < 8000, `free=${free}B of ${fill.quota}B`);

    // ---- 触发一次注定失败的镜像写入 ------------------------------------
    // 走真实端口协议：background 会按预算判断、写入失败、删键并记日志。
    const mirrorPayload = 'x'.repeat(240000);
    const writer = await context.newPage();
    await writer.goto(`chrome-extension://${extId}/dist/popup.html`);
    await writer.evaluate(
      (payload) =>
        new Promise((resolve) => {
          const port = chrome.runtime.connect({ name: 'e2e-quota' });
          port.postMessage({ action: 'save', key: 'secureCache.entries', value: payload, storageType: 'session' });
          setTimeout(() => {
            try { port.disconnect(); } catch (e) {}
            resolve();
          }, 2500);
        }),
      mirrorPayload
    );
    await writer.close();
    await new Promise((r) => setTimeout(r, 1500));

    const memory = await sw.evaluate(
      () =>
        new Promise((r) => {
          chrome.storage.local.get(['memory.log', 'memory.state'], (items) => r(items || {}));
        })
    );
    const log = Array.isArray(memory['memory.log']) ? memory['memory.log'] : [];
    const failureEntry = log.find((entry) => entry && entry.level === 'error' && /write failed/i.test(entry.code || ''));
    check('failed mirror write is recorded in the memory log', !!failureEntry, JSON.stringify(log.slice(-3)));
    check(
      'mirror state reports the failure',
      !!memory['memory.state'] &&
        ['failed', 'full', 'trimmed', 'compact', 'empty'].indexOf(memory['memory.state'].mode) >= 0,
      JSON.stringify(memory['memory.state'])
    );

    // ---- 已保存的密码仍然不重复提示（去重回落到 local） ----------------
    async function login(username, password) {
      for (const p of context.pages()) {
        if (p.url().includes('captureSave')) await p.close().catch(() => {});
      }
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1000);
      await page.fill('#u', username);
      await page.fill('#p', password);
      await page.click('#go');
      let win = null;
      for (let i = 0; i < 40 && !win; i++) {
        win = context.pages().find((p) => p.url().includes('captureSave')) || null;
        if (!win) await page.waitForTimeout(250);
      }
      await page.waitForTimeout(800);
      return { page, win };
    }

    const duplicate = await login('dup-user', 'dup-pass');
    check('already saved login stays silent while the quota is full', !duplicate.win);
    await duplicate.page.close().catch(() => {});

    // ---- 新登录仍然弹保存窗口（候选写 local） --------------------------
    const fresh = await login('quota-user', 'quota-Secret-9');
    check('a new login is still offered for saving', !!fresh.win, fresh.win ? fresh.win.url() : 'no window');

    const queue = await sw.evaluate(
      () =>
        new Promise((r) => {
          chrome.storage.local.get('capture.queue', (items) => r(items || {}));
        })
    );
    check('capture queue is stored in local storage', typeof queue['capture.queue'] === 'string');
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
