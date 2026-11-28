/*
 * In-page master-password prompt.
 *
 * When the vault is locked and the user picks an account on the page (the
 * inline fill icon), the username fills immediately and this dialog asks for
 * the master password right there — no extension popup, no leaving the page.
 * Typing the password (or pressing Enter) asks the background to unlock the
 * vault and fill the entry's password; a wrong password is reported inline
 * and can be retried.
 *
 * Layout contract, matching the standalone save window: the card sizes itself
 * to its content (no scroll container, no scrollbars in either axis), and the
 * whole thing is marked translate="no" so the browser's page translator
 * never offers to rewrite it.
 */

var DIALOG_ATTR = 'data-keepass-cat-prompt';
var Z = '2147483647';

function send(message) {
  return new Promise(function (resolve) {
    var settled = false;
    var done = function (value) {
      if (settled) return;
      settled = true;
      resolve(value || null);
    };
    try {
      var maybe = chrome.runtime.sendMessage(message, done);
      if (maybe && typeof maybe.then === 'function') {
        maybe.then(done).catch(function () {
          done(null);
        });
      }
    } catch (e) {
      done(null);
    }
  });
}

function closeExisting() {
  var nodes = document.querySelectorAll('[' + DIALOG_ATTR + ']');
  for (var i = 0; i < nodes.length; i++) nodes[i].remove();
}

/*
 * Shows the prompt for one entry. `labels` carries the translated texts (the
 * background resolves the locale); `entry` identifies the fill target only
 * for display. Resolves when the dialog is closed either way.
 */
export function showPasswordPrompt(options) {
  var entry = options.entry || {};
  var labels = options.labels || {};
  var onDone = typeof options.onDone === 'function' ? options.onDone : null;

  closeExisting();

  var host = document.createElement('div');
  host.setAttribute(DIALOG_ATTR, '');
  host.setAttribute('translate', 'no');
  host.setAttribute('class', 'notranslate');
  // role/aria-label describe the dialog for assistive tech (and are the only
  // parts visible from outside the closed shadow root, by design: the page
  // must not be able to reach the password input).
  host.setAttribute('role', 'dialog');
  host.setAttribute('aria-label', labels.unlockTitle || 'Unlock Keepass Cat');
  host.setAttribute('data-keepass-cat-error', '');
  host.style.cssText =
    'all: initial !important; position: fixed !important; display: block !important;' +
    ' top: 0 !important; left: 0 !important; width: 100vw !important; height: 100vh !important;' +
    ' z-index: ' + Z + ' !important;';

  var shadow = host.attachShadow({ mode: 'closed' });

  var WRAP_STYLE =
    ':host{all:initial}' +
    '.wrap{all:unset;display:flex;box-sizing:border-box;align-items:flex-start;justify-content:center;' +
    'position:fixed;left:0;right:0;top:14vh;width:100%;padding:0 16px;}' +
    '.card{all:unset;display:block;box-sizing:border-box;width:340px;max-width:100%;' +
    'background:#fff;color:#2c3e50;border-radius:10px;padding:16px 18px;' +
    'border:1px solid rgba(0,0,0,.08);box-shadow:0 12px 40px rgba(0,0,0,.28);' +
    'font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}' +
    '.head{display:flex;align-items:center;gap:9px;margin:0 0 4px}' +
    '.head svg{width:20px;height:20px;display:block;flex-shrink:0}' +
    '.head b{font-size:15px;font-weight:600}' +
    '.site{margin:0 0 12px;color:#6b7280;font-size:12.5px;white-space:nowrap;' +
    'overflow:hidden;text-overflow:ellipsis}' +
    '.pw{all:unset;display:block;box-sizing:border-box;width:100%;' +
    'height:38px;padding:0 10px;border-radius:6px;font-size:14px;' +
    'border:1px solid #cfd6e0;background:#fff;color:#2c3e50}' +
    '.pw:focus{border-color:#4688f1;outline:none;box-shadow:0 0 0 3px rgba(70,136,241,.18)}' +
    '.err{margin:8px 0 0;color:#c0392b;font-size:12.5px;min-height:16px;word-break:break-word}' +
    '.busy{margin:8px 0 0;color:#6b7280;font-size:12.5px;min-height:16px}' +
    '.row{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}' +
    'button{all:unset;box-sizing:border-box;display:inline-flex;align-items:center;' +
    'justify-content:center;height:32px;padding:0 14px;border-radius:6px;cursor:pointer;' +
    'font-size:13.5px;font-weight:500}' +
    '.btn-cancel{color:#6b7280;border:1px solid #d5dbe3;background:#fff}' +
    '.btn-cancel:hover{background:#f2f4f6}' +
    '.btn-go{color:#fff;background:#4688f1;border:1px solid #4688f1}' +
    '.btn-go:hover{background:#3b78e0}' +
    '.btn-go[disabled]{opacity:.55;cursor:default}' +
    '@media (prefers-color-scheme: dark){' +
    '.card{background:#2d2d2d;color:#e0e0e0;border-color:#404040;' +
    'box-shadow:0 12px 40px rgba(0,0,0,.55)}' +
    '.site{color:#9aa0a6}' +
    '.pw{background:#1f1f1f;border-color:#555;color:#e0e0e0}' +
    '.err{color:#ff8a80}' +
    '.busy{color:#9aa0a6}' +
    '.btn-cancel{color:#9aa0a6;border-color:#4a4a4a;background:transparent}' +
    '.btn-cancel:hover{background:#383838}}';

  var style = document.createElement('style');
  style.textContent = WRAP_STYLE;
  shadow.appendChild(style);

  var wrap = document.createElement('div');
  wrap.className = 'wrap';
  var card = document.createElement('div');
  card.className = 'card notranslate';
  card.setAttribute('translate', 'no');
  wrap.appendChild(card);
  shadow.appendChild(wrap);

  var head = document.createElement('div');
  head.className = 'head';
  var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', '#4688f1');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML =
    '<rect x="5" y="11" width="14" height="9" rx="2"/>' +
    '<path d="M8 11V7a4 4 0 0 1 8 0v4"/>';
  var title = document.createElement('b');
  title.textContent = labels.unlockTitle || 'Unlock Keepass Cat';
  head.appendChild(svg);
  head.appendChild(title);
  card.appendChild(head);

  if (entry.userName || entry.title) {
    var site = document.createElement('div');
    site.className = 'site';
    var shown = entry.userName || entry.title || '';
    site.textContent =
      (labels.unlockFor || 'Master password for {0}').replace('{0}', shown) +
      (entry.userName && entry.title ? ' · ' + entry.title : '');
    site.setAttribute('translate', 'no');
    card.appendChild(site);
  }

  var hint = document.createElement('div');
  hint.className = 'site';
  hint.textContent = labels.unlockHint || '';
  hint.setAttribute('translate', 'no');
  card.appendChild(hint);

  var input = document.createElement('input');
  input.className = 'pw';
  input.type = 'password';
  input.autocomplete = 'off';
  input.setAttribute('translate', 'no');
  card.appendChild(input);

  var err = document.createElement('div');
  err.className = 'err';
  card.appendChild(err);

  var busy = document.createElement('div');
  busy.className = 'busy';
  busy.style.display = 'none';
  card.appendChild(busy);

  var row = document.createElement('div');
  row.className = 'row';
  var cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn-cancel';
  cancel.textContent = labels.cancelButton || 'Cancel';
  var go = document.createElement('button');
  go.type = 'button';
  go.className = 'btn-go';
  go.textContent = labels.unlockButton || 'Unlock and fill';
  row.appendChild(cancel);
  row.appendChild(go);
  card.appendChild(row);

  document.documentElement.appendChild(host);

  var closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    host.remove();
    if (onDone) onDone();
  }

  function setBusy(on) {
    busy.style.display = on ? 'block' : 'none';
    err.textContent = '';
    host.setAttribute('data-keepass-cat-error', '');
    input.disabled = on;
    go.disabled = on;
    cancel.disabled = on;
    if (!on) input.focus();
  }

  function submit() {
    var value = input.value;
    if (!value) {
      input.focus();
      return;
    }
    setBusy(true);
    busy.textContent = labels.unlocking || '';
    send({ m: 'pageUnlockFill', password: value, entryId: entry.id }).then(function (res) {
      if (closed) return;
      if (res && res.ok) {
        // Filled by the background; the dialog has nothing left to say.
        close();
        return;
      }
      // Unsupported platform (Firefox: no offscreen documents): the
      // extension popup has taken over the unlock — the deferred fill
      // completes there. This dialog has nothing more to ask for.
      if (/offscreen-unsupported/i.test(String((res && res.error) || ''))) {
        close();
        return;
      }
      setBusy(false);
      // A missing unlock-agent bundle, an unconfigured database or a failed
      // file read are NOT a wrong password. Show the real reason so the user
      // does not keep retyping a correct master password.
      var reason = String((res && res.error) || '');
      var message =
        /providerKey|No database|no-cached-key|file manager|database file/i.test(reason)
          ? labels.unlockNoDatabase || 'No database is configured. Choose one in the extension first.'
          : /invalid|password|kdbx|keyfile|decrypt/i.test(reason)
            ? labels.unlockError || 'Wrong master password.'
            : labels.unlockGenericError || 'Could not unlock here. Try again from the extension popup.';
      err.textContent = message;
      // Mirrored on the host (outside the closed shadow root) so automated
      // tests can observe the state without a page-side handle to the input.
      host.setAttribute('data-keepass-cat-error', err.textContent);
      input.select();
    });
  }

  function onKey(event) {
    // Only keystrokes aimed at the dialog are ours: a capture listener on the
    // document would otherwise swallow Enter typed into the page's own form.
    var path = event.composedPath ? event.composedPath() : [];
    if (path.indexOf(host) < 0) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  }

  go.addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    submit();
  });
  cancel.addEventListener('click', function (event) {
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  // The page must not see the keystrokes typed into the dialog's input.
  input.addEventListener('keydown', function (event) {
    event.stopPropagation();
  });
  input.addEventListener('keyup', function (event) {
    event.stopPropagation();
  });
  document.addEventListener('keydown', onKey, true);
  input.focus();

  // The username fill that precedes the dialog (and some pages' own focus
  // management) can steal focus right after the dialog appears. Inside a
  // closed shadow root document.activeElement reports the HOST, so a mismatch
  // means the focus is elsewhere: take it back for the first moments, then
  // leave the caret wherever the user put it.
  var focusDeadline = Date.now() + 2500;
  (function keepFocus() {
    if (closed || Date.now() > focusDeadline) return;
    if (document.activeElement !== host) input.focus();
    setTimeout(keepFocus, 200);
  })();
}
