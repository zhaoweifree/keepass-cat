/*
 * Login capture: notice that the user just submitted a username/password pair,
 * and (once the login looks like it succeeded) offer to save it.
 *
 * Everything starts here in the page. The captured values travel to the
 * background once per attempt (captureSubmit), where they sit encrypted in
 * session storage for a few minutes. The background decides when the login
 * "succeeded":
 *   - a full-page navigation lands on a page without a login form, or
 *   - an SPA login: this frame's own timer notices the password fields are
 *     gone and reports captureSuccess.
 * The background then asks the top frame to render the save bar (showSaveBar).
 * Saving happens in the popup, not here: the bar only hands the candidate over
 * (captureOpen) and the background opens the popup at the new-entry form.
 *
 * This frame never persists anything and never talks to the network; only the
 * background holds the values, encrypted, until they are saved or expire.
 */
import { isVisible } from '@/lib/utils.js';
import {
  collectFields,
  isFillableField,
  isUsernameCandidate,
  hasVisibleFillablePasswordField,
} from './fieldDetect.js';

// Re-injections (every autofill drops a fresh copy of this bundle) must not
// stack duplicate listeners on the frame.
var armed = false;

// One login commonly fires several triggers (Enter in the password field AND
// the form's submit event, or the button click AND the submit event). Same
// values within this window count as one attempt.
var DEDUPE_MS = 8000;
var lastSentAt = 0;
var lastSentUser = '';
var lastSentPassword = '';

// SPA logins never navigate, so the background never sees a "complete" event.
// After a submit, wait briefly and look again: a login form that vanished
// means the sign-in went through, one that is still standing means it did not.
var SPA_CHECK_DELAY_MS = 2500;
var spaTimer = null;

export function initCapture() {
  if (armed) return;
  armed = true;
  // Capture phase: see submits even when the page's own handler stops them.
  document.addEventListener('submit', onFormSubmit, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);
}

function onFormSubmit(event) {
  var form = event && event.target;
  if (!form || !form.querySelectorAll) return;
  reportCredentials();
}

function onKeyDown(event) {
  if (!event || event.key !== 'Enter') return;
  var field = event.target;
  if (!field || field.tagName !== 'INPUT') return;
  if (!field.value) return;
  if ((field.getAttribute('type') || '').toLowerCase() !== 'password') return;
  if (!isFillableField(field, document) || !isVisible(field)) return;
  reportCredentials();
}

function onClick(event) {
  var node = event && event.target;
  if (!node || !node.closest) return;
  // Submit-ish controls only: type="button"/"reset" (show-password toggles,
  // clear buttons) and plain spans/links stay out. A button with no type
  // attribute defaults to submit, so it counts.
  var button = node.closest('button, input[type="submit"], input[type="button"]');
  if (!button) return;
  var type = (button.getAttribute('type') || '').toLowerCase();
  if (type === 'button' || type === 'reset') return;
  if (button.disabled) return;
  // A form that holds a filled password input makes this a login attempt;
  // without a form, any filled password field on the page does.
  reportCredentials();
}

/*
 * Pick the credentials the user is signing in with. The password comes from
 * the fill paths' own pairing (focused pair first, then any pair with a value,
 * then a lonely password), so capture agrees with what autofill would fill.
 * The username falls back to a page-wide scan because two-step logins keep the
 * username input hidden-but-filled by the time the password step submits.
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
  if (!username) {
    var inputs = Array.from(document.getElementsByTagName('INPUT'));
    for (var m = 0; m < inputs.length; m++) {
      var field = inputs[m];
      if (!field.value) continue;
      var type = (field.getAttribute('type') || '').toLowerCase();
      if (type === 'password' || type === 'hidden') continue;
      // Excluded fields (search boxes, newsletter forms, captchas) are not
      // usernames even when their name matches the username-ish patterns.
      if (!isFillableField(field, document)) continue;
      if (isUsernameCandidate(field)) {
        username = field.value;
        break;
      }
    }
  }

  return {
    u: String(username || '').slice(0, 512),
    p: String(passwordField.value).slice(0, 1024),
  };
}

function reportCredentials() {
  var creds = collectCapturedCredentials();
  if (!creds || !creds.p) return;

  var now = Date.now();
  if (now - lastSentAt < DEDUPE_MS && creds.u === lastSentUser && creds.p === lastSentPassword) {
    return;
  }
  lastSentAt = now;
  lastSentUser = creds.u;
  lastSentPassword = creds.p;

  try {
    chrome.runtime.sendMessage({ m: 'captureSubmit', u: creds.u, p: creds.p });
  } catch (e) {}

  if (spaTimer) clearTimeout(spaTimer);
  spaTimer = setTimeout(function () {
    spaTimer = null;
    // The login form is gone: the SPA login succeeded. A form that is still
    // standing (wrong password, server refused) stays silent and lets the
    // background's candidate expire on its own.
    if (!hasVisibleFillablePasswordField()) {
      try {
        chrome.runtime.sendMessage({ m: 'captureSuccess' });
      } catch (e) {}
    }
  }, SPA_CHECK_DELAY_MS);
}

/*
 * The prompt itself. The background sends it to the top frame only, with the
 * localized labels attached (this frame has no i18n).
 */
var BAR_ID = '__keepass-cat-save-bar';
var AUTO_HIDE_MS = 30000;
var barHideTimer = null;

export function showSaveBar(labels) {
  if (!document.body) return;
  dismissSaveBar();

  var labels_ = labels || {};
  var bar = document.createElement('div');
  bar.id = BAR_ID;
  bar.style.cssText = [
    'position:fixed',
    'right:16px',
    'bottom:16px',
    'z-index:2147483647',
    'max-width:340px',
    'box-sizing:border-box',
    'background:#ffffff',
    'color:#1f2933',
    'border:1px solid #d3dbe2',
    'border-radius:10px',
    'box-shadow:0 6px 24px rgba(15,30,45,0.25)',
    'padding:12px 14px',
    'font:13px/1.45 -apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif',
  ].join(';');

  var title = document.createElement('div');
  title.style.cssText = 'font-weight:600;margin-bottom:2px;';
  title.textContent =
    (labels_.app ? labels_.app + ' · ' : '') +
    (labels_.prompt || 'Save this login to Keepass Cat?');
  bar.appendChild(title);

  var actions = document.createElement('div');
  actions.style.cssText = 'margin-top:8px;display:flex;gap:8px;';

  var saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.style.cssText =
    'flex:1;padding:6px 10px;border:none;border-radius:6px;background:#4688F1;color:#ffffff;font:inherit;font-weight:600;cursor:pointer;';
  saveBtn.textContent = labels_.save || 'Save';
  saveBtn.addEventListener('click', function () {
    dismissSaveBar();
    try {
      chrome.runtime.sendMessage({ m: 'captureOpen' });
    } catch (e) {}
  });

  var ignoreBtn = document.createElement('button');
  ignoreBtn.type = 'button';
  ignoreBtn.style.cssText =
    'flex:1;padding:6px 10px;border:1px solid #cfd8e0;border-radius:6px;background:#eef2f6;color:#1f2933;font:inherit;cursor:pointer;';
  ignoreBtn.textContent = labels_.ignore || 'Ignore';
  ignoreBtn.addEventListener('click', function () {
    dismissSaveBar();
    try {
      chrome.runtime.sendMessage({ m: 'captureIgnore' });
    } catch (e) {}
  });

  actions.appendChild(saveBtn);
  actions.appendChild(ignoreBtn);
  bar.appendChild(actions);
  document.body.appendChild(bar);

  barHideTimer = setTimeout(dismissSaveBar, AUTO_HIDE_MS);
}

function dismissSaveBar() {
  if (barHideTimer) {
    clearTimeout(barHideTimer);
    barHideTimer = null;
  }
  var existing = document.getElementById(BAR_ID);
  if (existing) existing.remove();
}
