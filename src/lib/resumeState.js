/*
 * Session continuity for the popup ("resume where I left off").
 *
 * Chrome destroys an extension popup the moment it loses focus, so nothing in
 * the document survives a close. This module keeps the small, non-sensitive
 * part of the screen state (the entry-edit route plus the Browse toggle) in
 * chrome.storage.session; the form draft itself — which contains typed
 * passwords — is intentionally NOT kept here: it goes through the encrypted
 * secure cache (see EntryEdit.vue).
 *
 * Everything expires after RESUME_TTL_MS so a draft that was forgotten days
 * ago never resurrects an old form. storage.session also dies with the
 * browser, which is the right lifetime for a working draft.
 *
 * The router and the edit form run in the same document, so the "this route
 * was resumed, apply the draft" hand-off is a plain in-memory flag.
 */

// Single source of truth shared with the background's draft sweep: see constants.js.
import { RESUME_TTL_MS } from '@/lib/constants.js';
export { RESUME_TTL_MS };

const KEY = 'popup.resume';

// chrome.storage.session exists on Chrome MV3 and is required by this
// extension's secure cache anyway; if it is missing the feature is a no-op.
function sessionArea() {
  try {
    return globalThis.chrome && chrome.storage && chrome.storage.session
      ? chrome.storage.session
      : null;
  } catch (e) {
    return null;
  }
}

function storageGet() {
  return new Promise(function (resolve) {
    var area = sessionArea();
    if (!area) {
      resolve(undefined);
      return;
    }
    area.get(KEY, function (items) {
      void chrome.runtime.lastError;
      resolve(items && items[KEY]);
    });
  });
}

function storageSet(value) {
  return new Promise(function (resolve) {
    var area = sessionArea();
    if (!area) {
      resolve();
      return;
    }
    area.set({ [KEY]: value }, function () {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function storageRemove() {
  return new Promise(function (resolve) {
    var area = sessionArea();
    if (!area) {
      resolve();
      return;
    }
    area.remove(KEY, function () {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function isFresh(state) {
  return !!state && typeof state.at === 'number' && Date.now() - state.at < RESUME_TTL_MS;
}

var memory = null; // in-memory copy; the popup document is the only writer
var loaded = false;

// Read-modify-write with the in-memory copy as the source of truth, so the
// route write and the quick Browse-toggle writes never clobber each other.
async function update(mutator) {
  if (!loaded) {
    var stored = await storageGet();
    memory = isFresh(stored) ? stored : null;
    loaded = true;
  }
  var next = Object.assign({}, memory || {});
  mutator(next);
  next.at = Date.now();
  memory = next;
  await storageSet(next);
}

/** The last entry-edit route the popup displayed, or null when stale/absent. */
export function loadFresh() {
  if (!loaded) {
    return storageGet().then(function (stored) {
      memory = isFresh(stored) ? stored : null;
      loaded = true;
      return isFresh(memory) ? memory : null;
    });
  }
  return Promise.resolve(isFresh(memory) ? memory : null);
}

export function saveRoute(route) {
  return update(function (state) {
    state.route = route;
  });
}

// Any other screen (the list, the lock screen) means the edit form is no
// longer what the user sees; it must not come back on the next open.
export function clearRoute() {
  return update(function (state) {
    delete state.route;
  });
}

export function setShowBrowse(value) {
  return update(function (state) {
    state.showBrowse = !!value;
  });
}

export function clearAll() {
  memory = null;
  loaded = true;
  return storageRemove();
}

/* In-memory hand-off: Unlock.vue announces the resumed route, EntryEdit.vue
   consumes the flag when it mounts. A stale flag never matches a route the
   user opened normally (by clicking an entry or the + button). */
var resumingPath = null;

export function beginResume(path) {
  resumingPath = path;
}

export function takeResume(path) {
  var match = resumingPath !== null && resumingPath === path;
  resumingPath = null;
  return match;
}
