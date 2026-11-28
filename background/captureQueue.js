'use strict';
/**
 * Login-capture queue extracted from background.js.
 *
 * Two encrypted session records: `captureCandidate` (brief, one submitted
 * pair per tab) and `capture.queue` (unhandled logins, the badge count).
 * Message names and storage keys are unchanged.
 */
import { CAPTURE_CANDIDATE_TTL_MS, CAPTURE_QUEUE_TTL_MS } from '@/lib/constants.js';

export const CAPTURE_CANDIDATE_KEY = 'captureCandidate';
export const CAPTURE_QUEUE_KEY = 'capture.queue';

function normalizeCaptureUrl(value) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  try {
    var parsed = new URL(raw);
    return (parsed.protocol + '//' + parsed.host + parsed.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch (e) {
    return raw.toLowerCase().replace(/\/+$/, '');
  }
}

export function createCaptureQueue(deps) {
  var protectedMemory = deps.protectedMemory;
  var settings = deps.settings;
  var openPopup = deps.openPopup;
  var pushNotification = deps.pushNotification;
  var decrypt = deps.decrypt;
  var updateBadge = deps.updateBadge;
  var i18n = deps.i18n;

  /* The stored queue without expired items; expired writes refresh the badge. */
  function fresh() {
    return protectedMemory
      .getData(CAPTURE_QUEUE_KEY)
      .then(function (queue) {
        var list = Array.isArray(queue) ? queue : [];
        var kept = list.filter(function (item) {
          return item && typeof item.at === 'number' && Date.now() - item.at < CAPTURE_QUEUE_TTL_MS;
        });
        if (kept.length !== list.length) {
          return protectedMemory.setData(CAPTURE_QUEUE_KEY, kept).then(function () {
            updateBadge();
            return kept;
          });
        }
        return kept;
      })
      .catch(function () {
        return [];
      });
  }

  /* Decrypted entry mirror used for page matching, or null while locked. */
  function entriesSnapshot() {
    return protectedMemory
      .getData('secureCache.entries')
      .then(function (entries) {
        if (typeof entries === 'string') entries = protectedMemory.deserialize(entries);
        return Array.isArray(entries) ? entries : null;
      })
      .catch(function () {
        return null;
      });
  }

  function openCaptureWindow(itemId) {
    try {
      chrome.windows.create(
        {
          url: chrome.runtime.getURL('dist/popup.html?captureSave=' + encodeURIComponent(itemId)),
          type: 'popup',
          width: 420,
          height: 300, // loading-state placeholder; the page resizes itself
          focused: true,
        },
        function () {
          void chrome.runtime.lastError;
        }
      );
    } catch (e) {}
  }

  function notifyCapturePending() {
    // 'clipboard' is the closest enabled-by-default category.
    pushNotification(i18n.t('Login confirmed. Open Keepass Cat to store it.'), 'clipboard', 8);
  }

  function openCapturePopup() {
    var result = null;
    try {
      result = openPopup();
    } catch (e) {
      result = null;
    }
    if (result && typeof result.catch === 'function') {
      result
        .then(function () {})
        .catch(function () {
          notifyCapturePending();
        });
      return;
    }
    if (result === undefined) notifyCapturePending();
  }

  /*
   * The content script noticed a submitted login. Store it encrypted, then
   * open the standalone save window immediately (no success detection).
   */
  function submit(message, sender) {
    return settings
      .getSetSavePromptEnabled()
      .then(function (enabled) {
        if (!enabled) return;
        var tab = sender && sender.tab;
        if (!tab || typeof tab.id !== 'number') return;
        var password = typeof message.p === 'string' ? message.p : '';
        if (!password) return;
        // The form's own URL is the origin the entry should match later.
        var url = ((sender.url || tab.url || '').split(/[?#]/))[0];
        if (!/^https?:/i.test(url)) return;
        var candidate = {
          tabId: tab.id,
          username: typeof message.u === 'string' ? message.u.slice(0, 512) : '',
          password: password.slice(0, 1024),
          url: url,
          at: Date.now(),
        };
        return protectedMemory
          .setData(CAPTURE_CANDIDATE_KEY, candidate)
          .then(function () {
            return promptNow(tab.id, candidate);
          })
          .catch(function () {});
      })
      .catch(function () {});
  }

  /*
   * Decide what to do with a just-submitted login and open the save window
   * unless the exact credentials are already saved.
   */
  function promptNow(tabId, cand) {
    return entriesSnapshot()
      .then(function (entries) {
        var targetUrl = normalizeCaptureUrl(cand.url);
        var targetUser = String(cand.username || '').trim();
        var sameAccount = null;
        if (entries) {
          for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            if (normalizeCaptureUrl(e.url) !== targetUrl) continue;
            if (String(e.userName || '').trim() !== targetUser) continue;
            if (decrypt(e, 'password') === cand.password) {
              return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY).then(function () {
                return 'duplicate';
              });
            }
            if (!sameAccount) sameAccount = e;
          }
        }
        return fresh().then(function (queue) {
          /*
           * One item per URL+username. Older versions could stack up, so the
           * whole queue is de-duplicated (newest wins), not just the target.
           */
          var kept = [];
          var seenAccounts = {};
          queue
            .slice()
            .sort(function (a, b) {
              return (a && a.at ? a.at : 0) - (b && b.at ? b.at : 0);
            })
            .forEach(function (item) {
              if (!item || !item.at) return;
              var key =
                normalizeCaptureUrl(item.url) + '\u0000' + String(item.username || '').trim();
              if (seenAccounts[key]) return;
              seenAccounts[key] = true;
              kept.push(item);
            });
          var item = {
            id: 'cap-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            url: cand.url,
            username: cand.username,
            password: cand.password,
            at: Date.now(),
            mode: sameAccount ? 'update' : 'save',
            entryId: (sameAccount && sameAccount.id) || '',
          };
          var itemKey = targetUrl + '\u0000' + targetUser;
          kept = kept.filter(function (pending) {
            return (
              normalizeCaptureUrl(pending.url) + '\u0000' + String(pending.username || '').trim()
            ) !== itemKey;
          });
          kept.push(item);
          return protectedMemory.setData(CAPTURE_QUEUE_KEY, kept).then(function () {
            updateBadge();
            return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY).then(function () {
              openCaptureWindow(item.id);
              return 'prompted';
            });
          });
        });
      })
      .catch(function () {});
  }

  function confirm(message) {
    var confirmId = message && message.id;
    return fresh()
      .then(function (queue) {
        var next = queue.map(function (item) {
          if (item.id !== confirmId) return item;
          var groupUuid = typeof message.groupUuid === 'string' ? message.groupUuid : '';
          var groupPath = typeof message.groupPath === 'string' ? message.groupPath : '';
          return {
            id: item.id,
            url: typeof message.url === 'string' ? message.url.slice(0, 2048) : item.url,
            username:
              typeof message.username === 'string' ? message.username.slice(0, 512) : item.username,
            password:
              typeof message.password === 'string' ? message.password.slice(0, 1024) : item.password,
            groupUuid: groupUuid,
            groupPath: groupPath,
            confirmed: true,
            at: Date.now(),
          };
        });
        return protectedMemory.setData(CAPTURE_QUEUE_KEY, next);
      })
      .then(function () {
        openCapturePopup();
      })
      .catch(function () {});
  }

  function drop(id) {
    return fresh()
      .then(function (queue) {
        var next = queue.filter(function (item) {
          return item.id !== id;
        });
        return protectedMemory.setData(CAPTURE_QUEUE_KEY, next).then(function () {
          updateBadge();
        });
      })
      .catch(function () {});
  }

  function getItem(message) {
    var wantId = message && message.id;
    return protectedMemory
      .getData(CAPTURE_QUEUE_KEY)
      .then(function (queue) {
        var list = Array.isArray(queue) ? queue : [];
        var hit =
          list.filter(function (item) {
            return item && item.id === wantId;
          })[0] || null;
        return { item: hit };
      })
      .catch(function () {
        return { item: null };
      });
  }

  /* A closed tab takes its candidate with it. */
  function onTabRemoved(tabId) {
    return protectedMemory
      .getData(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && cand.tabId === tabId) return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY);
      })
      .catch(function () {});
  }

  /* The candidate holds a plaintext password; expire it with the sweep. */
  function forgetCandidate() {
    return protectedMemory
      .getData(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && Date.now() - cand.at > CAPTURE_CANDIDATE_TTL_MS) {
          return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY);
        }
      })
      .catch(function () {});
  }

  return {
    fresh: fresh,
    submit: submit,
    confirm: confirm,
    cancel: function (message) {
      return drop(message && message.id);
    },
    remove: function (message) {
      return drop(message && message.id);
    },
    getItem: getItem,
    onTabRemoved: onTabRemoved,
    forgetCandidate: forgetCandidate,
    normalizeCaptureUrl: normalizeCaptureUrl,
  };
}
