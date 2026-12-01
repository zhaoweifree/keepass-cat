'use strict';
/**
 * Toolbar icon and badge extracted from background.js.
 *
 * Global icon/badge = extension-wide state (locked padlock, pending-save
 * count), which a tab navigation cannot clear. Tab-scoped badge = per-site
 * match count only.
 */
import { setBadgeText, setBadgeBackgroundColor, setIcon } from '@/lib/browser.js';

export function createBadge(deps) {
  var captureQueueFresh = deps.captureQueueFresh;
  var unlockedEntries = deps.unlockedEntries;
  var entriesForPage = deps.entriesForPage;
  var pageUrlsForTab = deps.pageUrlsForTab;

  var baseIcon = null;
  var lockedIconCache = {};

  function defaultIconPath() {
    var manifest = chrome.runtime.getManifest();
    var action = manifest.action || manifest.browser_action || {};
    var path = action.default_icon || 'assets/38x38.png';
    // `default_icon` may be a size map, and it is written with a leading slash
    // in our manifest. action.setIcon() wants a path relative to the extension
    // root on every Chromium version we support; the leading slash is accepted
    // by newer ones and rejected by older ones, which left the padlock image
    // in place after an unlock.
    if (path && typeof path === 'object') {
      path = path['48'] || path['128'] || path['16'] || 'assets/38x38.png';
    }
    return String(path).replace(/^\//, '');
  }

  function makeCanvas(width, height) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function loadBaseIcon() {
    if (baseIcon) return Promise.resolve(baseIcon);
    return fetch(chrome.runtime.getURL('assets/38x38.png'))
      .then(function (res) {
        return res.blob();
      })
      .then(function (blob) {
        return createImageBitmap(blob);
      })
      .then(function (bitmap) {
        baseIcon = bitmap;
        return bitmap;
      })
      .catch(function () {
        return null;
      });
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* Padlock inside the plate: body at the bottom, shackle arc on top. */
  function strokeLock(ctx, plateX, plateY, plateSize, color) {
    var w = plateSize * 0.56;
    var h = plateSize * 0.42;
    var x = plateX + (plateSize - w) / 2;
    var y = plateY + plateSize - h - plateSize * 0.16;
    var r = Math.max(1.5, plateSize * 0.09);
    var shackleR = w * 0.32;
    var shackleStroke = Math.max(1.5, plateSize * 0.1);

    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineWidth = shackleStroke;
    ctx.beginPath();
    ctx.arc(x + w / 2, y, shackleR, Math.PI, 0);
    ctx.stroke();

    ctx.fillStyle = color;
    roundRectPath(ctx, x, y - shackleStroke / 2, w, h + shackleStroke / 2, r);
    ctx.fill();
  }

  function lockedIconData(size) {
    if (lockedIconCache[size]) return Promise.resolve(lockedIconCache[size]);
    return loadBaseIcon().then(function (bitmap) {
      var canvas = makeCanvas(size, size);
      var ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      if (bitmap) ctx.drawImage(bitmap, 0, 0, size, size);

      var inset = Math.round(size * 0.04);
      var plate = Math.round(size * 0.66);
      var px = size - plate - inset;
      var py = size - plate - inset;

      ctx.fillStyle = 'rgba(255,255,255,0.96)';
      roundRectPath(ctx, px, py, plate, plate, Math.max(2, plate * 0.28));
      ctx.fill();

      ctx.strokeStyle = 'rgba(0,0,0,0.18)';
      ctx.lineWidth = Math.max(1, size * 0.03);
      ctx.stroke();

      strokeLock(ctx, px, py, plate, '#3d4a5b');

      var data = ctx.getImageData(0, 0, size, size);
      lockedIconCache[size] = data;
      return data;
    });
  }

  function applyLockedIconGlobal() {
    Promise.all([lockedIconData(16), lockedIconData(32)])
      .then(function (images) {
        setIcon({ imageData: { 16: images[0], 32: images[1] } });
      })
      .catch(function () {});
  }

  function applyNormalIconGlobal() {
    var path = defaultIconPath();
    try {
      var res = setIcon({ path: path });
      if (res && typeof res.catch === 'function') {
        res.catch(function (err) {
          console.warn('[badge] setIcon(' + path + ') failed:', err && err.message);
        });
      }
    } catch (e) {
      console.warn('[badge] setIcon(' + path + ') threw:', e && e.message);
    }
  }

  var update = function () {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      var tab = tabs && tabs[0];
      var tabId = tab && typeof tab.id === 'number' ? tab.id : null;
      var isHttp = !!(tab && tab.url && tab.url.startsWith('http'));
      captureQueueFresh()
        .then(function (queue) {
          if (queue.length > 0) {
            applyNormalIconGlobal();
            setBadgeText({ text: String(queue.length) });
            setBadgeBackgroundColor({ color: '#f0a500' });
            if (isHttp) setBadgeText({ text: '', tabId: tabId });
            return;
          }
          // The popup ranks against the tab plus its credential frames, so the
          // badge must use the same list or the two disagree.
          return Promise.all([
            unlockedEntries(),
            isHttp ? pageUrlsForTab(tab) : Promise.resolve([]),
          ]).then(function (results) {
            var entries = results[0];
            if (!entries) {
              applyLockedIconGlobal();
              setBadgeText({ text: '' });
              if (isHttp) setBadgeText({ text: '', tabId: tabId });
              return;
            }
            applyNormalIconGlobal();
            setBadgeText({ text: '' });
            if (!isHttp) return;
            var pageUrls = results[1] || [tab.url];
            var count = entriesForPage(entries, pageUrls).length;
            if (count > 0) {
              setBadgeText({ text: String(count), tabId: tabId });
              setBadgeBackgroundColor({ color: '#4688F1', tabId: tabId });
            } else {
              setBadgeText({ text: '', tabId: tabId });
            }
          });
        })
        .catch(function () {});
    });
  };

  function lockOnTab(tabId) {
    // Still used by the lock sweep on any tab whose badge must be cleared.
    setBadgeText({ text: '', tabId: tabId });
    applyLockedIconGlobal();
  }

  /*
   * Locking affects every tab. Pending captures still win: the orange count
   * must survive the lock as the only hint that something awaits saving.
   */
  function lockOnAllTabs() {
    captureQueueFresh()
      .then(function (queue) {
        var pending = queue.length;
        if (pending > 0) {
          applyNormalIconGlobal();
          setBadgeText({ text: String(pending) });
          setBadgeBackgroundColor({ color: '#f0a500' });
        } else {
          applyLockedIconGlobal();
          setBadgeText({ text: '' });
        }
        chrome.tabs.query({}, function (tabs) {
          (tabs || []).forEach(function (tab) {
            if (tab.url && tab.url.startsWith('http')) {
              setBadgeText({ text: '', tabId: tab.id });
            }
          });
        });
      })
      .catch(function () {});
  }

  chrome.tabs.onActivated.addListener(update);
  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo) {
    if (changeInfo.status === 'complete') update();
  });

  return {
    update: update,
    lockOnTab: lockOnTab,
    lockOnAllTabs: lockOnAllTabs,
  };
}
