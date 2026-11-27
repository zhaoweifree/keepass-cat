/*
 * Login capture: notice that the user just submitted a username/password pair
 * and hand it to the background immediately. The background opens the
 * standalone save window (a real extension popup window, not an overlay in
 * this page) as soon as the submit happens — it no longer waits to decide
 * whether the login "succeeded".
 *
 * Everything starts here in the page. The captured values never persist here
 * and never go to the network; only the background holds them, encrypted in
 * session storage, until the save window writes or drops them.
 */
import { isVisible } from '@/lib/utils.js';
import {
  collectFields,
  isFillableField,
  isUsernameCandidate,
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
}

