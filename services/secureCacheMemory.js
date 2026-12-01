'use strict';

import { slimEntries } from '@/lib/mirrorEntries.js';

/**
 * Storage in background page memory.
 */
function SecureCacheMemory(protectedMemory) {
  var exports = {};

  /*
   * Get requests are matched to responses by request id. A plain FIFO queue
   * used to pair them up, but the popup fires concurrent gets from several
   * components at mount time (the unlock flow reads the cached master key
   * while the save-prompt list reads the capture queue), and one out-of-order
   * response silently handed the other request's value to the wrong caller -
   * which made a random array show up as a "cached password".
   */
  var awaiting = new Map(); // reqId -> resolve
  var nextReqId = 1;
  var port = null;

  function settleReplies(value) {
    // Legacy (no reqId): resolve everything still waiting, oldest first.
    awaiting.forEach(function (fn) {
      fn(value);
    });
    awaiting.clear();
  }

  function onMessage(msg) {
    var value = msg && msg.value !== undefined ? msg.value : msg;
    var reqId = msg && msg.reqId;
    try {
      if (typeof value === 'string') {
        // Serialized form (the save path sends this); hydrate it back.
        value = protectedMemory.hydrate(value);
      } else if (msg && '__miss__' in msg) {
        // The port turns `postMessage(undefined)` into null; an explicit miss
        // marker travels instead so a legitimate null value stays distinct.
        value = undefined;
      } else if (value === null && msg && msg.reqId !== undefined) {
        value = undefined;
      }
      if (reqId !== undefined && awaiting.has(reqId)) {
        var fn = awaiting.get(reqId);
        awaiting.delete(reqId);
        fn(value);
        return;
      }
      settleReplies(value);
    } catch (e) {
      console.error('[secureCache] hydrate failed:', e);
      if (reqId !== undefined && awaiting.has(reqId)) {
        var bad = awaiting.get(reqId);
        awaiting.delete(reqId);
        bad(undefined);
        return;
      }
      settleReplies(undefined);
    }
  }

  // Open a fresh port to the background service worker.
  //
  // The port used to be named after the active tab, which works in the action
  // popup (the "current window" is then the browser window whose tab is active)
  // but not in an extension popup *window* (chrome.windows.create type:'popup'):
  // that window's only tab is the extension page itself and the tab query can
  // come back empty, so no port was ever opened and every cache access looked
  // like a miss. The background never reads port.name, so any connection works;
  // the tab-scoped name is kept only as a hint.
  var attached = false;

  function attach(p) {
    attached = true;
    port = p;
    p.onMessage.addListener(onMessage);
    p.onDisconnect.addListener(function () {
      // The port can be dropped when the MV3 service worker is recycled.
      // Flush pending gets (resolve as cache miss) and reconnect immediately.
      console.warn('[secureCache] port disconnected, reconnecting');
      port = null;
      attached = false;
      awaiting.forEach(function (fn) {
        fn(undefined);
      });
      awaiting.clear();
      connect();
    });
  }

  function connect() {
    var settled = false;
    // If the tab query never calls back (or returns nothing) in a popup
    // window, still open a port instead of leaving every read as a miss.
    // The wait is short: every cache read in the popup queues behind this, so a
    // long timeout used to add a visible delay to opening the popup.
    //
    // Offscreen documents have no chrome.tabs at all, so the query is skipped
    // entirely there and the plain fallback port is the connection.
    var fallback = setTimeout(function () {
      if (settled) return;
      settled = true;
      try {
        attach(chrome.runtime.connect({ name: 'secureCache' }));
      } catch (e) {}
    }, 60);
    if (typeof chrome === 'undefined' || !chrome.tabs || typeof chrome.tabs.query !== 'function') {
      // The fallback timer above opens the port.
      return;
    }
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      if (tabs === undefined || tabs.length === 0) {
        try {
          attach(chrome.runtime.connect({ name: 'secureCache' }));
        } catch (e) {}
        return;
      }
      attach(chrome.runtime.connect({ name: 'tab' + tabs[0].id }));
    });
  }

  // Resolve to a live port, reconnecting/waiting briefly if one is not ready yet.
  //
  // The poll interval is short because the popup's first paint waits on the very
  // first get(): a 100 ms tick turned a connection that lands 5 ms later into a
  // 105 ms stall, twice per open (inline unlock check + entry list).
  function getPort() {
    if (port) return Promise.resolve(port);
    return new Promise(function (resolve) {
      var tries = 0;
      var check = function () {
        if (port) { resolve(port); return; }
        if (++tries > 100) { resolve(null); return; } // ~2s bail
        setTimeout(check, 20);
      };
      check();
    });
  }

  connect();

  exports.ready = function () {
    return getPort().then(function () { return true; });
  };

  exports.get = function (key, storageType) {
    var reqId = nextReqId++;
    var result = new Promise(function (resolve) {
      awaiting.set(reqId, resolve);
    });
    getPort().then(function (p) {
      if (!p) {
        // No port became available — resolve as a cache miss.
        var fn = awaiting.get(reqId);
        awaiting.delete(reqId);
        if (fn) fn(undefined);
        return;
      }
      p.postMessage({
        action: 'get',
        key: key,
        storageType: storageType || 'session',
        reqId: reqId,
      });
    });
    return result;
  };

  exports.clear = function (key, storageType) {
    console.log('clearing key: ' + key);
    return getPort().then(function (p) {
      if (p) p.postMessage({ action: 'clear', key: key, storageType: storageType || 'session' });
    });
  };

  exports.save = function (key, value, storageType) {
    return getPort().then(function (p) {
      if (!p) return;
      var serializedValue = protectedMemory.serialize(value);
      p.postMessage({ action: 'save', key: key, value: serializedValue, storageType: storageType || 'session' });
    });
  };

  /*
   * The entry mirror, written in one place so the two copies cannot drift:
   *   session — slimmed (the quota there is 1 MB before Chromium 112)
   *   local   — complete, because the entry editor and the external API's
   *             get_entry need `notes` and custom fields
   * `storageType: 'local'` writes the complete list, so existing paired calls
   * keep working unchanged. See lib/mirrorEntries.js for what is dropped.
   */
  exports.saveEntries = function (entries, storageType) {
    if (storageType === 'local') return exports.save('secureCache.entries', entries, 'local');
    return exports.save('secureCache.entries', slimEntries(entries));
  };

  exports.forgetStuff = function () {
    return getPort().then(function (p) {
      if (p) p.postMessage({ action: 'forgetStuff' });
    });
  };

  return exports;
}

export { SecureCacheMemory };
