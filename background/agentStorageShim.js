'use strict';

/*
 * Storage shim for the offscreen unlock agent.
 *
 * Chrome offscreen documents run with a REDUCED chrome.* surface: no
 * chrome.storage and no chrome.tabs (verified: the whole classic script dies
 * on the first chrome.storage.local reference, which is why the agent's
 * listener never registered). The services the agent reuses (Settings,
 * ProtectedMemory, the file providers) all go through chrome.storage, so this
 * shim installs a message-backed replacement BEFORE they evaluate: every
 * get/set/remove/clear is forwarded to the service worker, which does have
 * the storage APIs, and answers over the same channel.
 *
 * Callback-style on purpose: webextension-polyfill and ChromePromiseApi wrap
 * the callbacks into promises themselves, so every existing consumer keeps
 * working unchanged.
 */

function installStorageShim() {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;
  if (chrome.storage) return;

  function call(area, op, args) {
    return new Promise(function (resolve) {
      var settled = false;
      var done = function (value) {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        var maybe = chrome.runtime.sendMessage(
          { m: '__storageOp', area: area, op: op, args: args },
          function (reply) {
            void chrome.runtime.lastError;
            done(reply && reply.v);
          }
        );
        // Chrome also accepts the promise form; guard both so a missing
        // callback never leaves the caller hanging forever.
        if (maybe && typeof maybe.then === 'function') {
          maybe.then(done).catch(function () {
            done(undefined);
          });
        }
      } catch (e) {
        done(undefined);
      }
    });
  }

  function makeArea(area) {
    return {
      get: function (keys, callback) {
        return call(area, 'get', [keys]).then(function (values) {
          var items = (values && values[0]) || {};
          if (typeof callback === 'function') callback(items);
          return items;
        });
      },
      set: function (items, callback) {
        return call(area, 'set', [items]).then(function () {
          if (typeof callback === 'function') callback();
        });
      },
      remove: function (keys, callback) {
        return call(area, 'remove', [keys]).then(function () {
          if (typeof callback === 'function') callback();
        });
      },
      clear: function (callback) {
        return call(area, 'clear', []).then(function () {
          if (typeof callback === 'function') callback();
        });
      },
      // Flat by area: the only listener any service registers watches one
      // storage area anyway; the agent never registers one.
      addListener: function () {},
      removeListener: function () {},
      getBytesInUse: function (keys, callback) {
        if (typeof callback === 'function') callback(0);
        return Promise.resolve(0);
      },
    };
  }

  chrome.storage = {
    local: makeArea('local'),
    session: makeArea('session'),
    sync: makeArea('sync'),
    onChanged: {
      addListener: function () {},
      removeListener: function () {},
      hasListener: function () {
        return false;
      },
    },
  };

  /*
   * The offscreen document exposes a NATIVE `browser` global — but one that
   * holds only the runtime namespace (the reduced offscreen API surface).
   * webextension-polyfill sees it, assumes it is the full Firefox-style API
   * and exports it as-is, with no storage — which is what killed the agent's
   * ProtectedMemory construction. Removing the sparse object makes the
   * polyfall wrap `chrome` instead, which the shim above has completed.
   */
  if (globalThis.browser && !globalThis.browser.storage) {
    try {
      delete globalThis.browser;
    } catch (e) {}
    if (globalThis.browser) {
      try {
        globalThis.browser = undefined;
      } catch (e) {}
    }
  }
}

installStorageShim();
