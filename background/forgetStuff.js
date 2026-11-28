'use strict';
/**
 * Expiry sweep extracted from background.js: clipboard, cached entries,
 * master password, capture candidate/queue and the popup edit draft.
 *
 * Alarm names (`forgetStuff`, `clearClipboard`) and every trigger are kept.
 */
import { RESUME_TTL_MS } from '@/lib/constants.js';

export function createForgetStuff(deps) {
  var protectedMemory = deps.protectedMemory;
  var localMemory = deps.localMemory;
  var settings = deps.settings;
  var captureQueue = deps.captureQueue;
  var lockBadgeOnAllTabs = deps.lockBadgeOnAllTabs;
  var pushNotification = deps.pushNotification;
  var updateBadge = deps.updateBadge;
  var isUnlockAgentCreated = deps.isUnlockAgentCreated;
  var i18n = deps.i18n;

  // Four triggers overlap (startup, alarm, top-level wake-up, port message).
  // Without this guard one expiry could fire several notifications.
  var forgetInFlight = false;

  function emptyClipboardWithDom() {
    try {
      var textarea = document.createElement('textarea');
      // An empty selection makes copy a no-op, so copy a single space.
      textarea.value = ' ';
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      textarea.style.top = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch (e) {
      console.warn('[clearClipboard] Could not clear clipboard:', e);
    }
  }

  function clearClipboardOffscreen() {
    // The unlock agent doubles as the clipboard page; Chrome allows one
    // offscreen document at a time.
    if (isUnlockAgentCreated()) {
      return chrome.runtime
        .sendMessage({ m: 'clearClipboard' })
        .catch(function (e) {
          console.warn('[clearClipboard] Offscreen clear failed:', e);
        });
    }
    var created = false;

    function close() {
      if (!created) return Promise.resolve();
      try {
        return chrome.offscreen.closeDocument().catch(function () {});
      } catch (e) {
        return Promise.resolve();
      }
    }

    function ensureDocument() {
      if (typeof chrome.offscreen.hasDocument === 'function') {
        return chrome.offscreen.hasDocument().then(function (exists) {
          return exists;
        });
      }
      // hasDocument() is unavailable before Chrome 116; just try to create it.
      return Promise.resolve(false);
    }

    function sendClearMessage(attempt) {
      return chrome.runtime.sendMessage({ m: 'clearClipboard' }).catch(function (e) {
        if (attempt >= 3) throw e;
        return new Promise(function (resolve) {
          setTimeout(resolve, 150);
        }).then(function () {
          return sendClearMessage(attempt + 1);
        });
      });
    }

    return ensureDocument()
      .then(function (exists) {
        if (exists) return;
        return chrome.offscreen
          .createDocument({
            url: 'offscreen.html',
            reasons: ['CLIPBOARD'],
            justification: 'Clear the clipboard after the configured expiry interval',
          })
          .then(function () {
            created = true;
          })
          .catch(function () {
            // "Only a single offscreen document may be created" is fine here.
          });
      })
      .then(function () {
        return sendClearMessage(0);
      })
      .catch(function (e) {
        console.warn('[clearClipboard] Offscreen clear failed:', e);
      })
      .then(close, close);
  }

  function clearClipboard() {
    console.info('Clearing clipboard');
    if (chrome.offscreen && typeof chrome.offscreen.createDocument === 'function') {
      return clearClipboardOffscreen();
    }
    // Firefox MV2: the background is a page, so clear it directly.
    emptyClipboardWithDom();
  }

  function forgetPassword() {
    // The cache key belongs to settings: a database is stored under its
    // cacheId, not just its title, so composing the key here would drift.
    return settings.getCurrentMasterPasswordCacheKey().then(protectedMemory.clearData);
  }

  function forgetStuff() {
    if (forgetInFlight) return;
    forgetInFlight = true;
    console.log('Alarm Handler -- Check if we should clear Cache --', new Date());

    captureQueue.forgetCandidate();
    captureQueue.fresh().catch(function () {});

    // The popup's resumed-edit draft holds a typed password in encrypted
    // session storage; expire it here (the popup also checks the timestamp).
    protectedMemory
      .getData('resume.draft')
      .then(function (draft) {
        if (draft && typeof draft.at === 'number' && Date.now() - draft.at > RESUME_TTL_MS) {
          return protectedMemory.clearData('resume.draft');
        }
      })
      .catch(function () {});

    chrome.storage.local.get('rememberPeriod', function (items) {
      // -2 is the legacy "forever" value; -1 is the current "never lock".
      if (items.rememberPeriod === -2 || items.rememberPeriod === -1) {
        console.log('[forgetStuff] Never-lock mode, restoring cache from local');
        localMemory.getData('secureCache.entries').then(function (raw) {
          if (raw) {
            var entries = localMemory.deserialize(raw);
            if (entries && entries.length > 0) {
              protectedMemory.setData('secureCache.entries', entries);
            }
          }
        }).catch(function () {});
        settings.getCurrentMasterPasswordCacheKey().then(function (key) {
          if (!key) return;
          return localMemory.getData(key).then(function (raw) {
            if (raw) {
              protectedMemory.setData(key, localMemory.deserialize(raw));
            }
          }).catch(function () {});
        }).catch(function () {});
      } else {
        protectedMemory
          .clearData('secureCache.entries')
          .then(function () {
            lockBadgeOnAllTabs();
          })
          .catch(function () {});
      }
    });

    settings.getAllForgetTimes().then(function (allTimes) {
      var now = Date.now();
      var forgotten = [];
      for (var key in allTimes) {
        if (allTimes[key] < now && allTimes[key] > 0) forgotten.push(key);
      }
      if (!forgotten.length) return;

      // Claim the expired keys before acting: clearForgetTimes is a
      // read-modify-write, so a second run in the same tick must not repeat.
      return settings
        .clearForgetTimes(forgotten)
        .catch(function () {})
        .then(function () {
          forgotten.forEach(function (key) {
            switch (key) {
              case 'clearClipboard':
                clearClipboard();
                pushNotification(i18n.t('Clipboard cleared'), 'clipboard', 5);
                break;
              default:
                if (key.indexOf('password') >= 0) {
                  forgetPassword().then(function () {
                    // The user sees the vault lock, not the cached-key expiry
                    // that caused it. Name the state they must act on.
                    pushNotification(i18n.t('Keepass Cat is locked'), 'expiration');
                  });
                } else {
                  console.error("I don't know what to do with key", key);
                }
            }
          });
        });
    }).catch(function (e) {
      console.warn('[forgetStuff] failed:', e);
    }).then(function () {
      forgetInFlight = false;
    });
  }

  chrome.runtime.onStartup.addListener(forgetStuff);
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name == 'forgetStuff' || alarm.name == 'clearClipboard') {
      forgetStuff();
      updateBadge();
      return;
    }
  });

  return {
    forgetStuff: forgetStuff,
    clearClipboard: clearClipboard,
  };
}
