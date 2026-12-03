'use strict';
/**
 * Expiry sweep extracted from background.js: clipboard, cached entries,
 * master password, capture candidate/queue and the popup edit draft.
 *
 * Alarm names (`forgetStuff`, `clearClipboard`) and every trigger are kept.
 */
import { RESUME_TTL_MS } from '@/lib/constants.js';
import { slimEntries } from '@/lib/mirrorEntries.js';

export function createForgetStuff(deps) {
  var protectedMemory = deps.protectedMemory;
  var localMemory = deps.localMemory;
  /*
   * 预算感知的会话镜像写入口（background.js 的 writeFittedMirror）：先瘦身、
   * 再按配额淘汰。没有它时回落到直接写瘦身副本（旧行为）。
   */
  var saveMirror = deps.saveMirror || null;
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

  /*
   * Locking is one action: the remembered master key, the persistent copy of
   * it and the decrypted entry mirror all go together. Clearing only the key
   * left the mirror behind, and clearing only the mirror (what the old
   * one-minute sweep did) left a vault that looked locked but unlocked itself
   * in silence forever.
   */
  function lockVault(key) {
    return settings
      .getCurrentMasterPasswordCacheKey()
      .then(function (current) {
        var sameDatabase = !current || current === key;
        var tasks = [protectedMemory.clearData(key), localMemory.clearData(key)];
        if (sameDatabase) tasks.push(protectedMemory.clearData('secureCache.entries'));
        return Promise.all(tasks).then(function () {
          if (sameDatabase) lockBadgeOnAllTabs();
        });
      })
      .catch(function () {});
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

    // Read the lock setting FIRST and chain everything behind it. The old
    // version fired the local restore and the forgetTimes sweep in parallel,
    // so a stale password deadline could clear the freshly restored key —
    // "Never lock" then locked on the next one-minute alarm.
    chrome.storage.local.get('rememberPeriod', function (items) {
      // -2 is the legacy "forever" value; -1 is the current "never lock".
      var neverLock = items.rememberPeriod === -2 || items.rememberPeriod === -1;

      function restoreNeverLock() {
        console.log('[forgetStuff] Never-lock mode, restoring cache from local');
        return localMemory
          .getData('secureCache.entries')
          .then(function (raw) {
            if (!raw) return;
            var entries = typeof raw === 'string' ? localMemory.deserialize(raw) : raw;
            if (!entries || !entries.length) return;
            // storage.session is capped at 1 MB before Chromium 112. The local
            // copy is complete (notes, custom fields); writing it straight to
            // session here used to fail the quota and leave the vault "locked".
            if (saveMirror) return saveMirror(entries);
            return protectedMemory.setData('secureCache.entries', slimEntries(entries));
          })
          .catch(function () {})
          .then(function () {
            return settings.getCurrentMasterPasswordCacheKey();
          })
          .then(function (key) {
            if (!key) return;
            return localMemory.getData(key).then(function (raw) {
              if (!raw) return;
              var pw = typeof raw === 'string' ? localMemory.deserialize(raw) : raw;
              return protectedMemory.setData(key, pw);
            });
          })
          .catch(function () {});
      }

      function lockTimedVault() {
        /*
         * A timed setting must NOT clear the entry mirror here.
         *
         * This runs on the one-minute alarm, and the mirror is what the badge,
         * autofill, the inline icon and login capture read. Wiping it on every
         * tick made "lock after 5 minutes / 1 hour / 8 hours" behave like
         * "lock after one minute" for everything outside the popup: the badge
         * went locked, capture thought the vault was closed, while the master
         * key was still cached for the full interval.
         *
         * The only thing a timed setting has to do on each tick is make sure
         * the cached key has a real deadline. Expiry itself is handled by the
         * sweep below, which locks key + mirror together.
         */
        var periodMinutes =
          typeof items.rememberPeriod === 'number' && items.rememberPeriod > 0
            ? items.rememberPeriod
            : 1;
        return settings
          .getCurrentMasterPasswordCacheKey()
          .then(function (key) {
            if (!key) return;
            return settings.getAllForgetTimes().then(function (allTimes) {
              var deadline = allTimes[key];
              // A future deadline is the normal case; a past one is the sweep's
              // job (this tick), so leave both alone to avoid re-arming a lock.
              if (typeof deadline === 'number' && deadline > 0) return;
              return protectedMemory.getData(key).then(function (pw) {
                if (pw === undefined || pw === null || pw === '') return;
                // -1/-2 ("never lock" left over from a previous setting) or no
                // deadline at all would keep the key forever. Start the clock
                // now, and drop the persistent copy so the deadline is real.
                return localMemory.clearData(key).then(function () {
                  return settings.setForgetTime(key, Date.now() + periodMinutes * 60000);
                });
              });
            });
          })
          .catch(function () {});
      }

      function sweepForgetTimes() {
        return settings
          .getAllForgetTimes()
          .then(function (allTimes) {
            var now = Date.now();
            var forgotten = [];
            for (var key in allTimes) {
              // A deadline left over from the previous timed setting must not
              // lock a vault that is now configured to never lock.
              if (neverLock && key.indexOf('password') >= 0) continue;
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
                        lockVault(key).then(function () {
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
          })
          .catch(function (e) {
            console.warn('[forgetStuff] failed:', e);
          });
      }

      (neverLock ? restoreNeverLock() : lockTimedVault())
        .then(sweepForgetTimes)
        .catch(function () {})
        .then(function () {
          forgetInFlight = false;
        });
    });
  }

  chrome.runtime.onStartup.addListener(forgetStuff);
  chrome.alarms.onAlarm.addListener(function (alarm) {
    // lockVaultAt is the one-shot the popup arms for the exact deadline; the
    // sweep below still decides whether anything has actually expired.
    if (alarm.name == 'forgetStuff' || alarm.name == 'clearClipboard' || alarm.name == 'lockVaultAt') {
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
