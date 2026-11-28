/*
 * The in-page master-password prompt only works if the offscreen unlock
 * agent's classic-script bundle is actually built and its message listener
 * registers. Before build:agent existed, unlockagent.html referenced a
 * missing file, every unlock timed out, and the page reported "Wrong master
 * password" even for a correct password.
 */
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXTENSION_DIR = path.resolve(__dirname, '..', '..', 'extension');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  check(
    'agent bundle exists',
    fs.existsSync(path.join(EXTENSION_DIR, 'dist', 'agent', 'index.global.js'))
  );
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-agent-'));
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

    await sw.evaluate(() =>
      chrome.offscreen
        .createDocument({
          url: 'unlockagent.html',
          reasons: ['DOM_PARSER', 'CLIPBOARD'],
          justification: 'Verify the unlock agent answers in-page unlocks',
        })
        .catch(() => {})
    );

    // A wrong password with no configured database still has to reach the
    // agent and produce a structured answer. An absent listener gives null.
    let response = null;
    for (let i = 0; i < 20 && !response; i++) {
      response = await sw
        .evaluate(
          () =>
            new Promise((resolve) => {
              chrome.runtime.sendMessage(
                { m: 'agentUnlock', password: 'definitely-wrong', entryId: 'none' },
                (reply) => {
                  void chrome.runtime.lastError;
                  resolve(reply || null);
                }
              );
            })
        )
        .catch(() => null);
      if (!response) await new Promise((r) => setTimeout(r, 300));
    }
    check(
      'offscreen unlock agent registered and answers',
      !!response && response.ok === false,
      JSON.stringify(response)
    );
    check(
      'unlock failure is reported, not a timeout',
      !!response && typeof response.error === 'string' && response.error.length > 0,
      response && response.error
    );
  } finally {
    await context.close();
  }
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('E2E ERROR:', err && err.message ? err.message : err);
  process.exit(1);
});
