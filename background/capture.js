/*
 * Login capture: notice a REAL login submit, then wait for a success signal
 * before asking the background to save anything.
 *
 * Two rules keep this from firing on ordinary clicks (a privacy checkbox, the
 * username field itself, a "show password" toggle):
 *   1. Only an actual submit control counts. A form/login CONTAINER never does
 *      — walking up from a clicked checkbox to `<form class="login-form">`
 *      used to be enough to trigger a save prompt.
 *   2. The credentials are held locally until the page navigates away from the
 *      login URL, the login form disappears, or the background sees a
 *      navigation in that tab. An error message or a timeout drops them.
 *
 * The background owns the encrypted pending record, so a real navigation
 * (which destroys this content script) can still be confirmed there.
 */
import { isVisible } from '@/lib/utils.js';
import {
  collectFields,
  collectInputs,
  collectRoots,
  isDecoyPasswordField,
  isFillableField,
  isOffscreenField,
  isUsernameCandidate,
  qualifiesForUsernameOnly,
} from './fieldDetect.js';

var armed = false;

// One login commonly fires several triggers (Enter and the form submit event,
// or the button click and submit). Same values within this window are one try.
var DEDUPE_MS = 8000;
var lastSentAt = 0;
var lastSentUser = '';
var lastSentPassword = '';
var lastIdentifierAt = 0;
var lastIdentifier = '';

// Watch budget: a login that never navigates and never hides its form is not
// a successful login we can recognise. Dropping it is safer than a false
// prompt on every half-typed form.
var WATCH_MS = 30000;
var WATCH_TICK_MS = 400;

// A form that clears its password field on submit must not be read as a
// successful login in the same tick; wait for the page to settle first.
var SETTLE_MS = 1200;

var pending = null;
var watcher = null;

export function initCapture() {
  if (armed) return;
  armed = true;
  // Capture phase: see submits even when the page's own handler stops them.
  document.addEventListener('submit', onFormSubmit, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);
  // Best effort for a full navigation: the background's webNavigation
  // listener is the authoritative confirmation when this frame is destroyed.
  window.addEventListener('pagehide', onPageHide, true);
  // Chromium does not reliably fire pagehide/unload for window.close() on a
  // script-opened popup. beforeunload does, so use it as the popup-close hint.
  window.addEventListener('beforeunload', onBeforeUnload, true);
  announcePageReady();
}

/*
 * A document that carries no password field cannot be a login form: if this is
 * the page that loaded right after a submit in this tab, the login succeeded.
 * The background owns the decision (it holds the pending candidate), so this is
 * only a hint — and it is what makes same-URL logins work: a classic POST that
 * renders its result at the SAME url changes nothing the background can see,
 * and the content script that watched the form is gone with the old document.
 */
function announcePageReady() {
  try {
    if (window.top !== window) return;
    if (visiblePasswordInputs().length) return;
    send({ m: 'capturePageReady', url: shortUrl(location.href) });
  } catch (e) {}
}

function shortUrl(url) {
  return String(url || '').split(/[?#]/)[0];
}

/*
 * `window.opener` is a cross-origin WindowProxy, but reading the property and
 * testing it against null is allowed. That is all the background needs to
 * know this tab was opened by another page (the classic OAuth popup shape).
 */
function hasOpener() {
  try {
    return !!window.opener;
  } catch (e) {
    return false;
  }
}

function onPageHide() {
  if (!pending) return;
  // Only the top document speaks for the tab. A login WIDGET that reloads
  // itself (smzdm's modal does this to run a captcha) unloads too, and that
  // was being read as a successful login; the tab-level navigation is what
  // confirms a login, and the background sees it on its own.
  if (window.top !== window) return;
  // A federated login popup closes itself and redirects its OPENER tab. There
  // is no navigation in this tab to confirm, so name the event for the
  // background: it watches openerTabId instead of this tab's URL.
  finish(pending.popup ? 'popup-close' : 'navigation', shortUrl(location.href));
}

/*
 * `window.close()` on a script-opened popup fires beforeunload, but Chromium
 * may skip pagehide/unload entirely. Only speak for a popup here: an ordinary
 * tab's beforeunload is not a successful login.
 */
function onBeforeUnload() {
  if (!pending || !pending.popup) return;
  finish('popup-close', shortUrl(location.href));
}

function onFormSubmit(event) {
  var form = event && event.target;
  if (!form || !form.querySelectorAll) return;
  // A login form has a password field and something to sign in with. A
  // newsletter or search form never produces a save prompt.
  var passwordInputs = form.querySelectorAll('input[type="password"]');
  if (!passwordInputs.length) return;
  var hasUser = false;
  var inputs = form.querySelectorAll('input');
  for (var i = 0; i < inputs.length; i++) {
    if (inputs[i].type === 'password') continue;
    if (isFillableField(inputs[i], document) && isUsernameCandidate(inputs[i])) {
      hasUser = true;
      break;
    }
  }
  if (!hasUser && passwordInputs.length !== 1) return;
  armCandidate();
}

function onKeyDown(event) {
  if (!event || event.key !== 'Enter') return;
  // Same retargeting problem as onClick: inside a shadow root the document sees
  // the host as the target, so the real input comes from the composed path.
  var field = (event.composedPath && event.composedPath()[0]) || event.target;
  if (!field || field.tagName !== 'INPUT') return;
  if (!field.value) return;
  var type = (field.getAttribute('type') || '').toLowerCase();
  if (type !== 'password') {
    // Enter in the account field of a two-step login (Google's identifier page
    // has no password input at all). Remember the account; nothing is prompted.
    if (!hasVisiblePassword()) armIdentifier();
    return;
  }
  if (!isFillableField(field, document) || !isVisible(field)) return;
  armCandidate();
}

/* Identity attributes only: `class` is far too broad (a whole login page can
 * carry "login" in a wrapper's class) and was the source of false prompts. */
function strongHints(node) {
  if (!node || node.nodeType !== 1) return '';
  return [
    node.id,
    node.getAttribute('name'),
    node.getAttribute('data-testid'),
    node.getAttribute('aria-label'),
    node.getAttribute('title'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function isPasswordToggle(node) {
  return /show.?password|hide.?password|password.?toggle|password.?eye|\beye\b|显示密码|隐藏密码|可见/.test(
    [strongHints(node), node.getAttribute && node.getAttribute('class')].filter(Boolean).join(' ')
  );
}

/*
 * Captions that advance a sign-in flow. "Next"/"Continue" are here for the
 * two-step shape (Google's identifier page: `<button type=button>下一步</button>`
 * with no form and no password field), where the first click is what tells us
 * which account is being signed in with.
 */
var LOGIN_TEXT =
  /^(登录|登入|登\s*录|立即登录|确认登录|下一步|下\s*步|继续|确认|log\s*in|sign\s*in|submit|continue|next)$/i;

var SUBMIT_HINT =
  /login_submit|login-submit|signin_submit|sign-in-submit|btn_login|btn-login|login_btn|submit_login|submit-login/;

/*
 * Only a control that IS the login action. Container elements are excluded by
 * the caller as soon as the walk reaches a FORM or LABEL.
 *
 * Every kind of control is judged by what it says about itself, because the
 * shape alone is unreliable: UI kits emit `<button type="button">登录</button>`
 * and submit through JS (smzdm.com's login modal does exactly that), while
 * `<a>`/`<div id="login_submit">` does the same on other pages. A control whose
 * own caption is "登录/Log in" is the login action whatever its tag — a field
 * or a container never carries that caption.
 */
function isSubmitControl(node) {
  if (!node || node.nodeType !== 1) return false;
  var tag = node.tagName.toLowerCase();
  var type = (node.getAttribute('type') || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return false;
  if (tag === 'input' && type !== 'submit' && type !== 'image' && type !== 'button') {
    return false;
  }
  if (type === 'reset') return false;
  // A native submit control needs no further evidence.
  if (type === 'submit' || type === 'image') return true;
  var strong = strongHints(node);
  var text = ((tag === 'input' ? node.value : node.textContent) || '').trim().toLowerCase();
  if (SUBMIT_HINT.test(strong)) return true;
  if (LOGIN_TEXT.test(text)) return true;
  if (node.getAttribute('role') === 'button' && LOGIN_TEXT.test(strong)) return true;
  return false;
}

function onClick(event) {
  /*
   * composedPath(), not the DOM parent chain: a click inside an open shadow root
   * is retargeted at the boundary, so `event.target` is the host element and
   * walking parentElement never reaches the login button. `submit` is not a
   * composed event, but the click or Enter that causes it is — this is what
   * makes web-component logins capturable without a per-shadow-root listener.
   */
  var path = event && event.composedPath ? event.composedPath() : null;
  if (!path || !path.length) {
    path = [];
    for (var n = event && event.target; n; n = n.parentElement) path.push(n);
  }
  for (var i = 0; i < path.length; i++) {
    var cur = path[i];
    if (!cur || cur.nodeType !== 1) continue;
    var tag = cur.tagName.toLowerCase();
    // Stop at the container: a `<form class="login-form">` or a label is not
    // a submit button, whatever its class name says.
    if (tag === 'form' || tag === 'label') return;
    if (cur.disabled) return;
    if (isPasswordToggle(cur)) return;
    if (isSubmitControl(cur)) {
      armCandidate();
      return;
    }
  }
}

/*
 * Pick the credentials the user is signing in with. The password comes from
 * the fill paths' own pairing (focused pair first, then any pair with a value,
 * then a lonely password), so capture agrees with what autofill would fill.
 */
function collectCapturedCredentials() {
  var fields = collectFields(document, window);
  var passwordField = null;

  if (fields.priorityPair && fields.priorityPair.p && fields.priorityPair.p.value) {
    passwordField = fields.priorityPair.p;
  }
  if (!passwordField) {
    for (var i = 0; i < fields.userPasswordPairs.length; i++) {
      var pair = fields.userPasswordPairs[i];
      if (pair.p && pair.p.value) {
        passwordField = pair.p;
        break;
      }
    }
  }
  if (!passwordField) {
    for (var j = 0; j < fields.lonelyPasswords.length; j++) {
      if (fields.lonelyPasswords[j].value) {
        passwordField = fields.lonelyPasswords[j];
        break;
      }
    }
  }
  if (!passwordField || !passwordField.value) return null;

  var username = '';
  if (fields.priorityPair && fields.priorityPair.u && fields.priorityPair.u.value) {
    username = fields.priorityPair.u.value;
  }
  if (!username) {
    for (var k = 0; k < fields.userPasswordPairs.length; k++) {
      var pair2 = fields.userPasswordPairs[k];
      if (pair2.p === passwordField && pair2.u && pair2.u.value) {
        username = pair2.u.value;
        break;
      }
    }
  }
  if (!username) username = pageIdentifier(passwordField);
  // Password step of a two-step login: the account is only posted, never shown.
  // The background falls back to the account remembered from the previous step
  // when even this is empty.
  if (!username) username = hiddenIdentifier();

  return {
    u: String(username || '').slice(0, 512),
    p: String(passwordField.value).slice(0, 1024),
  };
}

function send(message) {
  try {
    chrome.runtime.sendMessage(message);
  } catch (e) {}
}

function hasVisiblePassword() {
  return visiblePasswordInputs().length > 0;
}

/*
 * The account being signed in with, on a page that has no password field yet.
 * Two-step logins (Google's identifier page) ask for the account first, then
 * render the password step at a new URL: that second document has no visible
 * account field, so the value has to be remembered across the navigation.
 */
function collectIdentifier() {
  var fields = collectFields(document, window);
  var candidates = fields.usernameCandidates || [];
  for (var i = 0; i < candidates.length; i++) {
    var field = candidates[i];
    if (!field.value) continue;
    if (!isVisible(field) || !isFillableField(field, document)) continue;
    if (!qualifiesForUsernameOnly(field)) continue;
    return String(field.value).trim().slice(0, 512);
  }
  return '';
}

/*
 * The account a page keeps in a hidden field. Google's password step does not
 * re-render the identifier as a visible input, and some sites only post it.
 * Only an email-shaped value qualifies: a hidden "user id"/"login" field
 * usually carries an opaque token, which must never become a username.
 */
function hiddenIdentifier() {
  var inputs = collectInputs(document);
  for (var i = 0; i < inputs.length; i++) {
    var field = inputs[i];
    if ((field.getAttribute('type') || '').toLowerCase() !== 'hidden') continue;
    var value = String(field.value || '').trim();
    if (value.indexOf('@') < 0 || value.length > 254) continue;
    var nameId = ((field.getAttribute('name') || '') + ' ' + (field.id || '')).toLowerCase();
    if (!/identifier|email|username|account|login|user/.test(nameId)) continue;
    if (!/^[^\s@]+@[^\s@]+$/.test(value)) continue;
    return value.slice(0, 512);
  }
  return '';
}

/*
 * The account the page prints back, even when it cannot be edited. A password
 * step usually shows the address it is signing in with and marks the input
 * readonly (Epic Games renders it that way). Readonly/disabled fields are
 * excluded from *filling*, but reading them is what a browser password manager
 * does — and without it the entry is filed with an empty username.
 *
 * The password field's own form is searched first so an unrelated newsletter or
 * search box elsewhere on the page can never supply the account.
 */
function pageIdentifier(passwordField) {
  var form = passwordField && passwordField.form ? passwordField.form : null;
  if (form) {
    var scoped = accountFromInputs(form.getElementsByTagName('INPUT'));
    if (scoped) return scoped;
  }
  return accountFromInputs(collectInputs(document));
}

function accountFromInputs(inputs) {
  var readonlyMatch = '';
  for (var i = 0; i < inputs.length; i++) {
    var field = inputs[i];
    if (!field.value) continue;
    var type = (field.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden' || type === 'search') continue;
    if (!isVisible(field) || isOffscreenField(field)) continue;
    if (!isUsernameCandidate(field)) continue;
    var value = String(field.value).trim().slice(0, 512);
    if (!value) continue;
    // An editable field is what the user actually typed; a readonly one is the
    // page echoing it back for the second step.
    if (isFillableField(field, document)) return value;
    if (!readonlyMatch) readonlyMatch = value;
  }
  return readonlyMatch;
}

/* Remember which account is being signed in with; never prompts anything. */
function armIdentifier() {
  var user = collectIdentifier();
  if (!user) return;
  var now = Date.now();
  if (now - lastIdentifierAt < DEDUPE_MS && user === lastIdentifier) return;
  lastIdentifierAt = now;
  lastIdentifier = user;
  send({ m: 'captureIdentifier', u: user, top: window.top === window });
}

/*
 * The password field a human could actually type into. Off-screen inputs (the
 * `left:-9999px` bait password managers are fed) and placeholder-sized decoys
 * are excluded: counting them made a page that only asks for an e-mail look
 * like a password step, which is exactly how Epic Games' login lost its account.
 */
function visiblePasswordInputs() {
  var roots = collectRoots(document);
  var inputs = [];
  for (var i = 0; i < roots.length; i++) {
    var list = roots[i].querySelectorAll('input[type="password"]');
    for (var j = 0; j < list.length; j++) inputs.push(list[j]);
  }
  return inputs.filter(function (input) {
    return isVisible(input) && !isDecoyPasswordField(input);
  });
}

function hasSignedInMarker() {
  var body = (document.body && document.body.innerText) || '';
  return /退出登录|退出帐号|退出账号|登出|个人中心|我的账户|我的帐号|sign\s*out|log\s*out|my\s*account|dashboard/i.test(
    body.slice(0, 20000)
  );
}

function pageSignalsSuccess() {
  // Give the page a moment: forms that clear the field on submit would other-
  // wise look "logged in" before the server has answered.
  if (!pending || Date.now() - pending.at < SETTLE_MS) return false;
  var visible = visiblePasswordInputs();
  // The login form is gone from the page: that is the success signal on its
  // own (SPA swap, modal close, in-page navigation). Requiring a "sign out"
  // word on top of it made every site without a literal marker time out.
  if (!visible.length) return true;
  // Field still on screen but emptied: only a signed-in marker makes that a
  // success, because some sites clear before validating.
  var filled = visible.filter(function (input) {
    return !!input.value;
  });
  if (filled.length) return false;
  return hasSignedInMarker();
}

function pageSignalsFailure() {
  var body = (document.body && document.body.innerText) || '';
  // Only meaningful while the login form is still on screen.
  if (!visiblePasswordInputs().length) return false;
  return /密码错误|密码不正确|密码有误|账号或密码错误|用户名或密码错误|登录失败|验证失败|incorrect password|wrong password|invalid (?:username|password|credentials)|login failed/i.test(
    body.slice(0, 20000)
  );
}

function stopWatcher() {
  if (watcher !== null) {
    clearInterval(watcher);
    watcher = null;
  }
}

function finish(reason, url) {
  if (!pending) return;
  var item = pending;
  pending = null;
  stopWatcher();
  send({
    m: 'captureSuccess',
    reason: reason,
    url: url || shortUrl(location.href),
    // The opener may already be null by the time an unload event fires. Use
    // the identity recorded when the credentials were actually submitted.
    popup: item.popup === true,
  });
  void item;
}

function abandon(reason) {
  if (!pending) return;
  pending = null;
  stopWatcher();
  send({ m: 'captureFailure', reason: reason });
}

function watchForSuccess() {
  stopWatcher();
  watcher = setInterval(function () {
    if (!pending) return stopWatcher();
    if (shortUrl(location.href) !== pending.url) {
      // A frame that navigates is not proof: a login widget moves between its
      // own steps all the time. The tab's own navigation confirms instead.
      if (window.top !== window) return;
      finish('navigation', shortUrl(location.href));
      return;
    }
    if (pageSignalsFailure()) {
      abandon('login-error');
      return;
    }
    if (pageSignalsSuccess()) {
      finish('form-gone');
      return;
    }
    if (Date.now() - pending.at > WATCH_MS) abandon('timeout');
  }, WATCH_TICK_MS);
}

function armCandidate() {
  // No password on this page: it is the account step of a two-step login, so
  // remember the account and wait for the password page. Nothing is prompted.
  if (!hasVisiblePassword()) {
    armIdentifier();
    return;
  }
  var creds = collectCapturedCredentials();
  if (!creds || !creds.p) return;

  var now = Date.now();
  if (now - lastSentAt < DEDUPE_MS && creds.u === lastSentUser && creds.p === lastSentPassword) {
    return;
  }
  lastSentAt = now;
  lastSentUser = creds.u;
  lastSentPassword = creds.p;

  pending = { creds: creds, url: shortUrl(location.href), at: now, popup: hasOpener() };
  // Only hands the background an encrypted PENDING candidate. No save window
  // opens until a success signal arrives. `top` tells the background whether
  // this document speaks for the tab (see the page-ready rule there).
  send({
    m: 'captureSubmit',
    u: creds.u,
    p: creds.p,
    formUrl: pending.url,
    top: window.top === window,
    popup: hasOpener(),
  });
  watchForSuccess();
}
