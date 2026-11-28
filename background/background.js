'use strict';

/*
  This page runs as an Background page, not an event

  Be careful using settings.
  Settings can call secureCacheMemory, which in turn can open new ports to this script.
*/

import { ProtectedMemory } from '$services/protectedMemory';
import { Settings } from '$services/settings.js';
import { i18n } from '@/services/i18n';
import {
  openPopup,
  setBadgeText,
  setBadgeBackgroundColor,
  setIcon,
} from '@/lib/browser.js';
import { matchLevel } from '@/lib/matchLevel.js';
import { setIgnoreExpired } from '@/lib/matchLevel.js';
import { Otp } from '@/lib/otp.js';
import { credentialFrameUrls } from '@/lib/pageUrls.js';
import { ExtAccess } from '$services/extAccess.js';
import { startExtBridge } from './extBridge.js';

/*
 * Save-login capture (the content script's capture.js produces the candidate).
 *
 * Two records, both encrypted in session storage and never on disk:
 * - `captureCandidate`: the submitted pair of one tab, held only until the
 *   background can tell whether the login succeeded (navigation probe or the
 *   SPA form-disappearance report). A failed login never gets further.
 * - `capture.queue`: logins the user has not yet handled. Every confirmed
 *   login is *appended* (several websites stack up); the same URL+username
 *   only refreshes its own entry. The queue length is the badge count on the
 *   extension icon, and the popup lists each item with Save / Cancel.
 */
var CAPTURE_CANDIDATE_KEY = 'captureCandidate';
var CAPTURE_QUEUE_KEY = 'capture.queue';
var CAPTURE_CANDIDATE_TTL = 5 * 60 * 1000;
var CAPTURE_QUEUE_TTL = 30 * 60 * 1000;
// Must match RESUME_TTL_MS in src/lib/resumeState.js: the edit draft and the
// resumed route expire together.
var RESUME_DRAFT_TTL = 30 * 60 * 1000;

function Background(protectedMemory, localMemory, settings) {
  console.log('Background worker registered.');
  var extAccess = new ExtAccess();

  // The matching rule reads its switch once at startup and follows later changes,
  // so the badge, the in-page icon, autofill and the shortcut all agree on whether
  // an expired entry is a candidate.
  settings.getSetIgnoreExpired().then(setIgnoreExpired).catch(function () {});
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && changes.ignoreExpired) {
      setIgnoreExpired(changes.ignoreExpired.newValue);
      updateBadgeForTab();
    }
    /*
     * The session entry mirror and the capture queue are the two facts the
     * toolbar icon shows. Watching them makes the icon follow unlocks, locks
     * and handled captures immediately, no matter which page did the write
     * (popup, save window, unlock agent) — with the global icon/badge this is
     * also what keeps the state correct through a page refresh.
     */
    if (area === 'session' && (changes['secureCache.entries'] || changes[CAPTURE_QUEUE_KEY])) {
      updateBadgeForTab();
    }
  });
  chrome.runtime.onInstalled.addListener(settings.upgrade);
  chrome.runtime.onStartup.addListener(forgetStuff);

  //keep saved state for the popup for as long as we are alive (not long):
  chrome.runtime.onConnect.addListener(function (port) {
    //communicate state on this pipe.  each named port gets its own state.
    port.onMessage.addListener(function (msg) {
      if (!msg) return;
      switch (msg.action) {
        case 'clear':
          var cleared = (msg.storageType === 'local' ? localMemory : protectedMemory).clearData(msg.key);
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            Promise.resolve(cleared).then(updateBadgeForTab).catch(function () {});
          }
          break;
        case 'save':
          var saved = (msg.storageType === 'local' ? localMemory : protectedMemory).setData(msg.key, msg.value);
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            Promise.resolve(saved).then(updateBadgeForTab).catch(function () {});
          }
          break;
        case 'get':
          (msg.storageType === 'local' ? localMemory : protectedMemory).getData(msg.key).then(function (value) {
            // Replies carry the request id so concurrent gets can never be
            // handed each other's value; an explicit marker travels for `miss`
            // because postMessage(undefined) arrives as null.
            if (msg.reqId !== undefined) {
              port.postMessage(
                value === undefined ? { reqId: msg.reqId, __miss__: true } : { reqId: msg.reqId, value: value }
              );
              return;
            }
            port.postMessage(value);
          }).catch(function () {
            if (msg.reqId !== undefined) {
              port.postMessage({ reqId: msg.reqId, __miss__: true });
              return;
            }
            port.postMessage(undefined);
          });
          break;
        case 'forgetStuff':
          forgetStuff();
          break;
        default:
          throw new Error('unrecognized action ' + msg.action);
      }
    });

    port.onDisconnect.addListener(function () {
      //uncomment below to forget the state when the popup closes
      //protectedMemory.clearData();
    });
  });

  // Inject the content script into all frames of the tab and ask each frame to
  // fill the given credentials. Shared by the popup autofill message and the
  // background-only shortcut path.
  function performAutofill(tabId, userName, password, force) {
    var fillAllFrames = function() {
      return new Promise(function (resolve) {
        chrome.webNavigation.getAllFrames({tabId: tabId}, function(frames) {
          if (!frames) { resolve(); return; }
          frames.forEach(function(f) {
            var url = new URL(f.url);
            var frameOrigin = url.protocol + '//' + url.hostname + '/';
            chrome.tabs.sendMessage(tabId, {
              m: 'fillPassword',
              u: userName,
              p: password,
              o: frameOrigin,
              force: !!force,
            }, {frameId: f.frameId});
          });
          resolve();
        });
      });
    };
    // Resolves once the content script has been injected, so callers that need to
    // send it another message (e.g. the OTP clipboard copy) can wait for it.
    // The promise also waits for the frame messages to be dispatched: a fill's
    // field.focus() used to land AFTER whatever the caller did on resolve
    // (opening the in-page password dialog), stealing its focus.
    return new Promise(function (resolve) {
      chrome.scripting.executeScript(
        {
          target: { tabId: tabId, allFrames: true },
          files: ['/dist/contentScripts/index.global.js'],
        },
        function () {
          console.log('Autofill script injected.');
          fillAllFrames().then(resolve);
        }
      );
    });
  }

  // Mirror the popup autofill path for the shortcut flow: when "copy OTP on
  // autofill" is enabled, compute the entry's OTP and have the content script
  // copy it to the clipboard (a service worker has no document/clipboard access).
  // Every failure here is silent and never affects the password fill itself.
  function copyTotpForShortcut(tabId, entry) {
    settings
      .getSetCopyTotpOnAutofill()
      .then(function (enabled) {
        if (!enabled) return;
        var otpUrl = decryptProtectedField(entry, 'otp');
        if (!otpUrl) return;
        try {
          Otp.parseUrl(otpUrl).next(function (err, code) {
            if (err || !code) return;
            // Two-step logins run this twice for the same entry; the second pass
            // must not copy or notify again (same rule as the popup path, shared
            // through the same storage key).
            chrome.storage.local.get('lastOtpCopy', function (items) {
              var last = items.lastOtpCopy;
              var now = Date.now();
              if (last && last.code === code && now - last.at < 30000) return;
              chrome.storage.local.set({ lastOtpCopy: { code: code, at: now } });

              chrome.tabs.sendMessage(tabId, { m: 'copyToClipboard', code: code, label: 'OTP' });
              // An OTP is not a stored password: it never arms the clear timer, and
              // it replaces whatever was on the clipboard, so any pending password
              // clear is cancelled instead of firing on the OTP.
              settings.clearForgetTimes(['clearClipboard']).catch(function () {});
              chrome.alarms.clear('clearClipboard');
              pushNotification(i18n.t('OTP') + i18n.t(' copied to clipboard.'), 'clipboard');
            });
          });
        } catch (e) {
          console.warn('[shortcut] OTP failed:', e);
        }
      })
      .catch(function (e) {
        console.warn('[shortcut] OTP setting lookup failed:', e);
      });
  }

  function showSystemNotification(text, expireSeconds) {
    const expire = typeof expireSeconds !== 'undefined' ? expireSeconds * 1000 : 60000;
    // Firefox rejects a null notification id (Chrome tolerates it), so always
    // pass a real one.
    const notificationId =
      'keepasscat-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    try {
      chrome.notifications.create(
        notificationId,
        {
          type: 'basic',
          iconUrl: '/assets/48x48.png',
          title: 'Keepass Cat',
          message: text,
        },
        function () {
          if (chrome.runtime.lastError) {
            console.warn('[notify] create failed:', chrome.runtime.lastError.message);
            return;
          }
          setTimeout(() => chrome.notifications.clear(notificationId), expire);
        }
      );
    } catch (e) {
      console.warn('[notify] create threw:', e);
    }
  }

  // Notifications raised *inside* the background must not go through
  // Notifications.push(): that helper uses chrome.runtime.sendMessage, and a
  // runtime message is never delivered back to the context that sent it, so the
  // background's own onMessage listener would never fire and nothing would be
  // shown. Same gating as Notifications.push, applied locally.
  function pushNotification(text, type, expireSeconds) {
    return settings
      .getSetNotificationsEnabled()
      .then(function (enabled) {
        if (!enabled || enabled.indexOf(type) === -1) return;
        showSystemNotification(text, expireSeconds);
      })
      .catch(function () {});
  }

  function handleMessage(message, sender, sendResponse) {
    if (!message || !message.m) return; //message format unrecognized

    if (message.m == 'showMessage') {
      showSystemNotification(message.text, message.expire);
    }

    /*
     * The group list for the External Access page. It is asked of the background
     * rather than read through the popup's secure cache: that cache is only
     * reachable over a port the requesting page has to open, which fails quietly
     * when the page is not the active tab, and this answer has to be right the
     * first time. The background holds the one authoritative copy of the
     * unlocked entries, so "locked" here means the vault really is locked (or its
     * cache lapsed) and not that a port was missed.
     */
    if (message.m == 'extAccessGroups') {
      unlockedEntries()
        .then(function (entries) {
          if (!entries) {
            sendResponse({ locked: true, groups: [] });
            return;
          }
          var seen = {};
          var groups = [];
          entries.forEach(function (entry) {
            if (!entry.groupUuid || seen[entry.groupUuid]) return;
            seen[entry.groupUuid] = true;
            groups.push({
              uuid: entry.groupUuid,
              name: entry.groupName || '',
              path: entry.groupPath || entry.groupName || '',
            });
          });
          groups.sort(function (a, b) {
            return a.path.localeCompare(b.path);
          });
          sendResponse({ locked: false, groups: groups });
        })
        .catch(function () {
          sendResponse({ locked: true, groups: [] });
        });
      return true; // async response
    }

    /*
     * Login capture: the content script noticed a submitted username/password
     * pair. The values are gated here on the setting and stored encrypted in
     * session storage, then the standalone save window opens right away. The
     * old flow waited for a "successful login" detection (navigation without a
     * form / SPA form gone), which made the prompt feel slow and missed logins
     * whose form stayed in the DOM.
     */
    if (message.m == 'captureSubmit') {
      settings
        .getSetSavePromptEnabled()
        .then(function (enabled) {
          if (!enabled) return;
          var tab = sender && sender.tab;
          if (!tab || typeof tab.id !== 'number') return;
          var password = typeof message.p === 'string' ? message.p : '';
          if (!password) return;
          // Save the form's own URL when the login lives in an iframe; that is
          // the origin the entry should match later.
          var url = ((sender.url || tab.url || '').split(/[?#]/))[0];
          if (!/^https?:/i.test(url)) return;
          var candidate = {
            tabId: tab.id,
            username: typeof message.u === 'string' ? message.u.slice(0, 512) : '',
            password: password.slice(0, 1024),
            url: url,
            at: Date.now(),
          };
          protectedMemory
            .setData(CAPTURE_CANDIDATE_KEY, candidate)
            .then(function () {
              return promptCaptureNow(tab.id, candidate);
            })
            .catch(function () {});
        })
        .catch(function () {});
      sendResponse({ ok: true });
      return;
    }

    // The user clicked Confirm on the in-page dialog. The edited values replace
    // the captured ones and the item is marked confirmed; opening the popup
    // then writes it into the database right away (the kdbx write path lives
    // in the popup). When the popup cannot be opened (gesture rules), the item
    // stays confirmed in the queue: the next popup open saves it automatically,
    // with the orange badge pointing at it.
    if (message.m == 'captureConfirm') {
      var confirmId = message && message.id;
      captureQueueFresh()
        .then(function (queue) {
          var next = queue.map(function (item) {
            if (item.id !== confirmId) return item;
            // The group the user chose in the dialog: an existing group's UUID,
            // or a slash path of groups to create (empty = the default group).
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
        .then(openCapturePopup)
        .catch(function () {});
      sendResponse({ ok: true });
      return;
    }

    // Cancel on the in-page dialog: the item is dropped for good.
    if (message.m == 'captureCancel') {
      var cancelId = message && message.id;
      captureQueueFresh()
        .then(function (queue) {
          var next = queue.filter(function (item) {
            return item.id !== cancelId;
          });
          return protectedMemory.setData(CAPTURE_QUEUE_KEY, next).then(function () {
            updateBadgeForTab();
          });
        })
        .catch(function () {});
      sendResponse({ ok: true });
      return;
    }

    // The popup/save window handles an item (saves or cancels it): one writer
    // for the queue keeps the stored list and the badge count from drifting
    // apart.
    if (message.m == 'captureRemove') {
      var removeId = message && message.id;
      captureQueueFresh()
        .then(function (queue) {
          var next = queue.filter(function (item) {
            return item.id !== removeId;
          });
          return protectedMemory.setData(CAPTURE_QUEUE_KEY, next).then(function () {
            updateBadgeForTab();
          });
        })
        .catch(function () {});
      sendResponse({ ok: true });
      return;
    }

    /*
     * The standalone save window asks for its queue item directly. The window
     * is a fresh extension page whose cache port may not be ready at first
     * paint, and this path has no such dependency.
     */
    if (message.m == 'captureGetItem') {
      var wantId = message && message.id;
      protectedMemory
        .getData(CAPTURE_QUEUE_KEY)
        .then(function (queue) {
          var list = Array.isArray(queue) ? queue : [];
          var hit = list.filter(function (item) {
            return item && item.id === wantId;
          })[0] || null;
          sendResponse({ item: hit });
        })
        .catch(function () {
          sendResponse({ item: null });
        });
      return true; // async response
    }

    /*
     * The popup asks for a fill the inline icon deferred while the vault was
     * locked (username only). Only the record is handed over: the popup holds
     * the freshly decrypted entries, so it can fill directly. Decrypting here
     * depended on the session mirror being written already, which raced the
     * popup's own cache write and sometimes dropped the fill.
     */
    if (message.m == 'consumePendingFill') {
      protectedMemory
        .getData('pendingFill')
        .then(function (pending) {
          return protectedMemory.clearData('pendingFill').then(function () {
            if (!pending || !pending.entryId || Date.now() - pending.at > 90000) {
              sendResponse({ pending: null });
              return;
            }
            sendResponse({
              pending: {
                tabId: pending.tabId,
                entryId: pending.entryId,
                url: pending.url,
              },
            });
          });
        })
        .catch(function () {
          sendResponse({ pending: null });
        });
      return true; // async response
    }

    /*
     * The popup's locked screen asks which saved accounts belong to the current
     * page, so the user can pick one and unlock straight into a fill. Answered
     * from the (still encrypted) local mirror, so it works with no unlock; only
     * usernames and titles are returned, never a password.
     */
    if (message.m == 'lockedSiteMatches') {
      // The caller may name the tab explicitly (the popup knows the tab it was
      // opened from); otherwise the active tab of the current window is the page
      // the user clicked the icon on.
      var withTab = function (tab) {
        if (!tab || !tab.url || !/^https?:/i.test(tab.url)) {
          sendResponse({ locked: true, entries: [] });
          return;
        }
        entriesSnapshotForInline()
          .then(function (snapshot) {
            if (!snapshot.entries || !snapshot.entries.length) {
              sendResponse({ locked: snapshot.locked, entries: [] });
              return;
            }
            return pageUrlsForTab(tab).then(function (urls) {
              var matched = entriesForPage(snapshot.entries, urls && urls.length ? urls : [tab.url]);
              sendResponse({
                locked: snapshot.locked,
                entries: matched
                  .filter(function (e) {
                    return typeof e.id === 'string' && e.id;
                  })
                  .map(function (e) {
                    return {
                      id: e.id,
                      title: e.title || '',
                      userName: decryptProtectedField(e, 'userName'),
                      url: e.url || '',
                    };
                  }),
              });
            });
          })
          .catch(function () {
            sendResponse({ locked: true, entries: [] });
          });
      };
      if (typeof message.tabId === 'number') {
        chrome.tabs.get(message.tabId, function (tab) {
          void chrome.runtime.lastError;
          withTab(tab);
        });
      } else {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          withTab(tabs && tabs[0]);
        });
      }
      return true; // async response
    }

/*
     * The offscreen unlock agent runs with no chrome.storage of its own (the
     * offscreen API surface is reduced), so its storage shim forwards every
     * get/set/remove/clear here. The sender is the agent page; nobody else
     * sends this message.
     */
    if (message.m == '__storageOp') {
      var areaName = message.area === 'session' ? chrome.storage.session : chrome.storage.local;
      var op = areaName && areaName[message.op];
      if (typeof op !== 'function') {
        sendResponse({ v: [] });
        return;
      }
      var args = Array.isArray(message.args) ? message.args.slice() : [];
      args.push(function () {
        // The callback's arguments travel back verbatim (get -> items, the
        // rest -> nothing).
        sendResponse({ v: Array.prototype.slice.call(arguments) });
      });
      try {
        op.apply(areaName, args);
      } catch (e) {
        sendResponse({ v: [] });
      }
      return true; // async response
    }

    // Locking from the popup, or any other state change: recompute everything
    // (the generic sweep reads the queue and the entry mirror, so it lands on
    // the padlock, the count, or the match badge — whichever is right).
    if (message.m == 'refreshBadge') {
      lockBadgeOnAllTabs();
      updateBadgeForTab();
      sendResponse({ ok: true });
      return;
    }

/*
     * The in-page master-password dialog answers here. The vault is opened by
     * the offscreen unlock agent (the service worker has no DOM/kdbx parser),
     * which also caches the key and writes the entry mirror, so the popup and
     * every other page see the unlocked state right away. Only then is the
     * password filled into the original tab — the very tab that asked.
     */
    if (message.m == 'pageUnlockFill') {
      var fillTab = sender && sender.tab;
      if (!fillTab || typeof fillTab.id !== 'number' || !message.password || !message.entryId) {
        sendResponse({ ok: false, error: 'bad-request' });
        return;
      }
      // The agent page may not have registered its listener the instant
      // createDocument() resolves, so retry briefly before giving up.
      function askAgent(attempt) {
        return chrome.runtime.sendMessage({
          m: 'agentUnlock',
          password: message.password,
          entryId: message.entryId,
        }).catch(function (err) {
          if (attempt >= 2) throw err;
          return new Promise(function (resolve) {
            setTimeout(resolve, 200);
          }).then(function () {
            return askAgent(attempt + 1);
          });
        });
      }
      ensureUnlockAgent()
        .then(function () {
          return askAgent(0);
        })
        .then(function (res) {
          if (!res || !res.ok) {
            sendResponse({ ok: false, error: (res && res.error) || 'failed' });
            return;
          }
          // The deferred-fill record is obsolete: the fill happens right here.
          protectedMemory.clearData('pendingFill').catch(function () {});
          return performAutofill(fillTab.id, res.username, res.password, true).then(function () {
            sendResponse({ ok: true });
          });
        })
        .catch(function (err) {
          var reason = String((err && err.message) || err);
          if (/offscreen-unsupported/i.test(reason)) {
            // No offscreen documents here (Firefox): fall back to the old flow
            // — the extension popup opens on the unlock screen and finishes
            // the deferred fill once the master password is typed there.
            try {
              openPopup();
            } catch (e) {}
          }
          sendResponse({ ok: false, error: reason });
        });
      return true; // async response
    }

    if (message.m == 'requestPermission') {
      //better to do the request here on the background, because on some platforms
      //the popup may close prematurely when requesting access
      chrome.permissions.contains(message.perms, function (alreadyGranted) {
        if (chrome.runtime.lastError || (alreadyGranted && message.then)) {
          handleMessage(message.then, sender, sendResponse);
        } else {
          //request
          chrome.permissions.request(message.perms, function (granted) {
            if (granted && message.then) {
              handleMessage(message.then, sender, sendResponse);
            }
          });
        }
      });
  }

  // The inline icon on password fields. The content script asks which entries
  // match the page it is on (titles and usernames only) and later asks for one of
  // them to be filled by id; the password itself never leaves the background.
  if (message.m == 'inlineMatches' || message.m == 'inlineFill') {
    var pageTab = sender && sender.tab;
    // The frame that holds the form and the page it belongs to both count: a login
    // form embedded from another origin (email.163.com -> dl.reg.163.com) may have
    // its entry saved under either URL.
    var pageUrls = [];
    [sender && sender.url, pageTab && pageTab.url].forEach(function (url) {
      if (url && /^https?:/i.test(url) && pageUrls.indexOf(url) < 0) pageUrls.push(url);
    });
    if (!pageTab || !pageUrls.length) {
      sendResponse(message.m == 'inlineFill' ? { ok: false } : { matches: [] });
      return;
    }
    // The in-page icon can be switched off in the advanced settings; with it off
    // there is no button to click, so nothing is offered to the content script.
    var gate =
      message.m == 'inlineMatches' ? settings.getSetInlineIconEnabled() : Promise.resolve(true);
    gate
      .then(function (enabled) {
        if (!enabled) {
          sendResponse({ matches: [] });
          return;
        }
        return respondToInline(message, pageTab, pageUrls, sendResponse);
      })
      .catch(function () {
        sendResponse(message.m == 'inlineFill' ? { ok: false } : { matches: [] });
      });
    return true; // async response
  }

  // Body of the two inline messages, once the tab and the switch have been checked.
  /*
   * While the vault is locked the session entry mirror is gone, but the local
   * mirror still holds the entries (with their still-protected fields), so the
   * in-page icon can keep offering accounts. Passwords stay locked: filling
   * one needs an unlock first.
   */
  function entriesSnapshotForInline() {
    return unlockedEntries().then(function (entries) {
      if (entries) return { entries: entries, locked: false };
      return localMemory
        .getData('secureCache.entries')
        .then(function (raw) {
          var entries = raw ? localMemory.deserialize(raw) : null;
          return { entries: Array.isArray(entries) && entries.length ? entries : null, locked: true };
        })
        .catch(function () {
          return { entries: null, locked: true };
        });
    });
  }

  function respondToInline(message, tab, pageUrls, sendResponse) {
    return entriesSnapshotForInline().then(function (snapshot) {
      var entries = snapshot.entries;
      if (message.m == 'inlineMatches') {
        var matched = entries ? entriesForPage(entries, pageUrls) : [];
        return settings.getSetAutoFillOnLoad().then(function (autoFill) {
          sendResponse({
            matches: matched
              .filter(function (e) {
                // Entries without a UUID cannot be identified in a later fill message.
                return typeof e.id === 'string' && e.id;
              })
              .map(function (e) {
                return {
                  id: e.id,
                  title: e.title || '',
                  userName: decryptProtectedField(e, 'userName'),
                  // Only shown while the "ignore expired" switch is off, since an
                  // expired entry is not in the list otherwise.
                  expired: !!(e.expiry && Date.parse(e.expiry) < Date.now()),
                };
              }),
            labels: {
              autofill: i18n.t('Autofill from Keepass Cat'),
              expired: i18n.t('Expired'),
              // The in-page master-password dialog (shown after a fill request
              // while locked) carries its own texts so the content script never
              // hardcodes them.
              unlockTitle: i18n.t('Unlock Keepass Cat'),
              unlockFor: i18n.t('Master password for {0}'),
              unlockHint: i18n.t('Enter the master password to fill the password field.'),
              unlockButton: i18n.t('Unlock and fill'),
              cancelButton: i18n.t('Cancel'),
              unlocking: i18n.t('Unlocking database...'),
              unlockError: i18n.t('Wrong master password.'),
            },
            // A locked vault never auto-fills: the password stays locked.
            autoFill: !!autoFill && !snapshot.locked,
            locked: snapshot.locked,
          });
        });
      }

      var entry = null;
      for (var i = 0; entries && i < entries.length; i++) {
        if (entries[i].id === message.id) {
          entry = entries[i];
          break;
        }
      }
      if (!entry) {
        sendResponse({ ok: false });
        return;
      }
      var userName = decryptProtectedField(entry, 'userName');

      if (snapshot.locked) {
        // Locked: the username fills right away. The password waits for the
        // master password, which the page asks for itself (the in-page dialog)
        // — opening the extension popup here was both slower and took the
        // user out of the page they were working on.
        protectedMemory
          .setData('pendingFill', {
            tabId: tab.id,
            entryId: entry.id,
            url: pageUrls[0] || '',
            at: Date.now(),
          })
          .catch(function () {});
        return performAutofill(tab.id, userName, '', true).then(function () {
          sendResponse({ ok: true, lockedOnly: true });
        });
      }

      var password = decryptProtectedField(entry, 'password');
      // An entry may legitimately hold only one of the two. Choosing an entry means
      // "make the form match this entry", so a missing half is filled as an empty
      // string - which clears whatever the previous entry left in that field - and
      // only an entry with neither field is rejected.
      if (!password && !userName) {
        sendResponse({ ok: false });
        return;
      }
      return performAutofill(tab.id, userName, password, true).then(
        function () {
          copyTotpForShortcut(tab.id, entry);
          sendResponse({ ok: true });
        }
      );
    });
  }

  if (message.m == 'autofill') {
      performAutofill(message.tabId, message.u, message.p);
    }
    if (message.m == 'fillTotp') {
      chrome.scripting.executeScript(
        {
          target: { tabId: message.tabId, allFrames: true },
          files: ['/dist/contentScripts/index.global.js'],
        },
        function () {
          chrome.webNavigation.getAllFrames({ tabId: message.tabId }, function (frames) {
            if (!frames) return;
            frames.forEach(function (f) {
              chrome.tabs.sendMessage(message.tabId, { m: 'fillTotpAtCursor', code: message.code }, { frameId: f.frameId });
            });
          });
        }
      );
    }

    if (message.m == 'uploadDatabase') {
      var binary = atob(message.data);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      var arrayBuffer = bytes.buffer;
      import('$services/webdavFileManager.js').then(({ WebdavFileManager }) => {
        return new WebdavFileManager(settings).uploadCurrentDatabase(arrayBuffer);
      }).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ error: err.message });
      });
      return true; // keep channel open for async response
    }
  }

  //listen for "autofill" message:
  chrome.runtime.onMessage.addListener(handleMessage);

  // Decrypt a cached protected field (XOR of value and salt) without kdbxweb.
  // protectedData[field] may be absent when the field is not protected, in which
  // case we fall back to the plain-text field on the entry (mirrors
  // keepassReference.keewebGetDecryptedFieldValue).
  function decryptProtectedField(entry, field) {
    var pd = entry && entry.protectedData && entry.protectedData[field];
    if (!pd || !pd.value || !pd.salt) {
      return (entry && entry[field]) || '';
    }
    var value = new Uint8Array(pd.value);
    var salt = new Uint8Array(pd.salt);
    var out = new Uint8Array(value.length);
    for (var i = 0; i < value.length; i++) out[i] = value[i] ^ salt[i];
    try { return new TextDecoder().decode(out); } catch (e) { return ''; }
  }

  // Best-effort fallback: open the popup. openPopup() must be called within a
  // user gesture; after our async reads the gesture may already have expired
  // (Chrome usually still allows it, Firefox may not), so this is wrapped and
  // must never throw.
  function fallbackToPopup() {
    try { openPopup(); } catch (e) { console.warn('[shortcut] openPopup failed:', e); }
  }

  // Entries of the unlocked database, or null while it is locked. Mirrors the
  // shortcut path: the decrypted list lives in protected memory for the life of
  // the service worker and is simply gone once the vault is locked.
  function unlockedEntries() {
    return protectedMemory
      .getData('secureCache.entries')
      .then(function (entries) {
        if (typeof entries === 'string') entries = protectedMemory.deserialize(entries);
        return Array.isArray(entries) && entries.length ? entries : null;
      })
      .catch(function () {
        return null;
      });
  }

  /*
   * The stored queue without expired items; when something did expire it is
   * written back and the badge is refreshed, so a silently dropped item never
   * leaves a stale count on the icon.
   */
  function captureQueueFresh() {
    return protectedMemory
      .getData(CAPTURE_QUEUE_KEY)
      .then(function (queue) {
        var list = Array.isArray(queue) ? queue : [];
        var fresh = list.filter(function (item) {
          return item && typeof item.at === 'number' && Date.now() - item.at < CAPTURE_QUEUE_TTL;
        });
        if (fresh.length !== list.length) {
          return protectedMemory.setData(CAPTURE_QUEUE_KEY, fresh).then(function () {
            updateBadgeForTab();
            return fresh;
          });
        }
        return fresh;
      })
      .catch(function () {
        return [];
      });
  }

  /*
   * Decides what to do with a just-submitted login and (unless it is already
   * saved verbatim) opens the standalone save window right away.
   *
   * The decision uses the decrypted entry mirror the service keeps for page
   * matching. With no mirror (nothing unlocked since the browser started) the
   * window itself makes the same decision after unlocking.
   */
  function promptCaptureNow(tabId, cand) {
    return captureEntriesSnapshot()
      .then(function (entries) {
        var targetUrl = normalizeCaptureUrl(cand.url);
        var targetUser = String(cand.username || '').trim();
        var sameAccount = null;
        if (entries) {
          for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            if (normalizeCaptureUrl(e.url) !== targetUrl) continue;
            if (String(e.userName || '').trim() !== targetUser) continue;
            if (decryptProtectedField(e, 'password') === cand.password) {
              // Identical URL + username + password: nothing to save and no
              // reason to interrupt the user (the transient candidate is
              // dropped too).
              return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY).then(function () {
                return 'duplicate';
              });
            }
            if (!sameAccount) sameAccount = e;
          }
        }
        return captureQueueFresh().then(function (queue) {
          /*
           * The queue holds one item per URL+username. Older writes already
           * replaced same-account items, but entries written by earlier
           * versions (or lost refreshes) could still stack up — so the whole
           * queue is de-duplicated here, not just the target account: keep the
           * newest item of every URL+username group.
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
            updateBadgeForTab();
            return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY).then(function () {
              openCaptureWindow(item.id);
              return 'prompted';
            });
          });
        });
      })
      .catch(function () {});
  }

  /* The decrypted entry mirror used for page matching, or null when the
   * service has not mirrored any entries yet (e.g. still locked). */
  function captureEntriesSnapshot() {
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

  /* Same URL normalisation as keepassService.findMatchingEntry. */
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

  /*
   * The standalone save window: a real extension popup window (not an overlay
   * injected into the page), so the page the user is on is never touched.
   */
  function openCaptureWindow(itemId) {
    try {
      chrome.windows.create(
        {
          url: chrome.runtime.getURL('dist/popup.html?captureSave=' + encodeURIComponent(itemId)),
          type: 'popup',
          width: 420,
          // The window fits its content right after first paint (the page
          // resizes itself), so this is only the loading-state placeholder.
          height: 300,
          focused: true,
        },
        function () {
          void chrome.runtime.lastError;
        }
      );
    } catch (e) {}
  }
  /*
   * Best-effort popup open for a confirmed login. In Chrome the click on the
   * page dialog's Confirm button may not count as a user gesture here, so the
   * open can be refused; the confirmed item then waits in the queue (orange
   * badge) and the next popup open writes it automatically. A short
   * notification says where it went either way.
   */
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

  function notifyCapturePending() {
    // 'clipboard' is the closest enabled-by-default category: a short-lived,
    // actionable notice rather than a password-expiration event.
    pushNotification(i18n.t('Login confirmed. Open Keepass Cat to store it.'), 'clipboard', 8);
  }

  // Same cascade as the badge and the shortcut: the highest matching level wins,
  // and nothing below the first level that has entries is offered.
  //
  // `pageUrls` is the tab's URL plus the frames that actually hold a login form
  // (see lib/pageUrls.js); an entry takes its best level across all of them, which
  // is how a form embedded from another origin still finds its entry without every
  // widget frame offering its own.
  function entriesForPage(entries, pageUrls) {
    var urls = Array.isArray(pageUrls) ? pageUrls : [pageUrls];
    function levelFor(entry) {
      var best = 0;
      for (var i = 0; i < urls.length; i++) {
        if (!urls[i]) continue;
        var level = matchLevel(urls[i], entry);
        if (level > best) best = level;
      }
      return best;
    }
    for (var level = 4; level >= 1; level--) {
      var matched = entries.filter(function (e) {
        return levelFor(e) === level;
      });
      if (matched.length) return matched;
    }
    return [];
  }

  // The URLs a tab's credentials may match: its own plus the credential-bearing
  // frames. Resolves to just the tab URL when frames cannot be inspected.
  function pageUrlsForTab(tab) {
    if (!tab || !tab.url) return Promise.resolve([]);
    return credentialFrameUrls(tab.id)
      .then(function (frames) {
        return [tab.url].concat(frames || []);
      })
      .catch(function () {
        return [tab.url];
      });
  }

  // Shortcut autofill (Firefox has no default key; user assigns one manually)
  chrome.commands.onCommand.addListener(function(cmd, tab) {
    if (cmd !== 'autofill_best_match') return;
    console.log('[shortcut] triggered:', cmd, 'tab:', tab?.url);
    chrome.storage.local.get('autofillShortcut', function(items) {
      if (items.autofillShortcut === false) { console.log('[shortcut] disabled'); return; }
      Promise.all([
        protectedMemory.getData('secureCache.entries'),
        pageUrlsForTab(tab),
      ]).then(function (results) {
        var entries = results[0];
        var pageUrls = results[1] || [];
        if (typeof entries === 'string') entries = protectedMemory.deserialize(entries);
        if (!entries || !Array.isArray(entries) || !entries.length) { fallbackToPopup(); return; }
        var bestMatch = null, bestRank = 0, bestCount = 0;
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (!e.url) continue;
          var level = 0;
          for (var u = 0; u < pageUrls.length; u++) {
            var candidate = matchLevel(pageUrls[u], e);
            if (candidate > level) level = candidate;
          }
          var rank = level * 25; // level 4..1 -> 100/75/50/25
          if (rank > bestRank) { bestRank = rank; bestMatch = e; bestCount = 1; }
          else if (rank === bestRank && rank > 0) { bestCount++; }
        }
        // autofill_best_match: require exactly 1 match
        if (!bestMatch || bestCount > 1) { fallbackToPopup(); return; }
        // Unique match: fill entirely in the background, without opening a popup.
        var password = decryptProtectedField(bestMatch, 'password');
        var userName = decryptProtectedField(bestMatch, 'userName');
        if (!password) { console.warn('[shortcut] no password to fill; falling back to popup'); fallbackToPopup(); return; }
        console.log('[shortcut] unique match, autofilling in background:', bestMatch.title);
        performAutofill(tab.id, userName, password).then(function () {
          copyTotpForShortcut(tab.id, bestMatch);
        });
      }).catch(function (err) {
        console.warn('[shortcut] lookup failed; falling back to popup:', err);
        fallbackToPopup();
      });
    });
  });

  chrome.alarms.create('forgetStuff', {
    delayInMinutes: 1,
    periodInMinutes: 1,
  });

  // Trigger immediately on service worker wake-up
  forgetStuff();
  // Deferred through a closure on purpose: updateBadgeForTab is assigned further
  // down as `var ... = function`, so passing the identifier here (as this used
  // to) handed setTimeout `undefined` and the first badge paint never happened
  // until a tab switch.
  setTimeout(function () {
    updateBadgeForTab();
  }, 200); // brief delay for storage to be ready

  /*
   * Toolbar icon and badge.
   *
   * Chrome clears a TAB-SCOPED icon and badge whenever that tab navigates, so
   * drawing the locked state or the pending-save count per tab made a page
   * refresh blank both of them until some later event repainted them — the
   * user saw the lock flip to the plain logo and the count disappear. The two
   * facts the user actually watches belong to the extension as a whole, so they
   * are drawn on the GLOBAL icon/badge, which navigation cannot touch:
   *
   *   global icon   locked -> padlock | unlocked -> normal logo
   *   global badge  queue  -> orange count | otherwise -> empty
   *
   * Only the per-site match count stays tab-scoped: it is per-tab by nature
   * and is repainted on activation/navigation like before.
   */
  var baseIcon = null;
  var lockedIconCache = {};

  function defaultIconPath() {
    var manifest = chrome.runtime.getManifest();
    var action = manifest.action || manifest.browser_action || {};
    return action.default_icon || 'assets/38x38.png';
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

  // Padlock inside the plate: body at the bottom, shackle arc on top.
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

      // Bottom-right plate: a small white square with a dark padlock, offset so
      // the logo underneath still reads.
      var inset = Math.round(size * 0.04);
      var plate = Math.round(size * 0.66);
      var px = size - plate - inset;
      var py = size - plate - inset;

      ctx.fillStyle = 'rgba(255,255,255,0.96)';
      roundRectPath(ctx, px, py, plate, plate, Math.max(2, plate * 0.28));
      ctx.fill();

      // A thin border keeps the plate from melting into a white toolbar.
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
    setIcon({ path: defaultIconPath() });
  }

  // The badge answers one question at a glance: can this tab be filled, and with
  // how many entries. A locked vault is a padlock on the icon - it is the state
  // the user has to act on, so it must not look like "no matches" (an empty badge).
  // Unhandled captured logins outrank everything: the orange count says "there
  // are N passwords waiting to be saved", and stays on every tab until handled.
  //
  // The global icon/badge is the refresh-safe channel; the tab-scoped badge only
  // ever carries the per-site match count (and is cleared whenever the global
  // state must show instead).
  var updateBadgeForTab = function() {
    chrome.tabs.query({active: true, currentWindow: true}, function(tabs) {
      var tab = tabs && tabs[0];
      var tabId = tab && typeof tab.id === 'number' ? tab.id : null;
      var isHttp = !!(tab && tab.url && tab.url.startsWith('http'));
      captureQueueFresh().then(function (queue) {
        if (queue.length > 0) {
          applyNormalIconGlobal();
          setBadgeText({ text: String(queue.length) });
          setBadgeBackgroundColor({ color: '#f0a500' });
          if (isHttp) setBadgeText({ text: '', tabId: tabId });
          return;
        }
        // The popup ranks against the tab plus its credential-bearing frames, so the
        // badge has to use the same list or the two disagree (a login form inside an
        // iframe used to show a match in the popup with a blank badge).
        return Promise.all([
          unlockedEntries(),
          isHttp ? pageUrlsForTab(tab) : Promise.resolve([]),
        ]).then(function(results) {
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
            // No text colour: Chrome picks the one with the better contrast against
            // the blue, which is what it did before this badge work existed.
            setBadgeText({ text: String(count), tabId: tabId });
            setBadgeBackgroundColor({ color: '#4688F1', tabId: tabId });
          } else {
            setBadgeText({ text: '', tabId: tabId });
          }
        });
      }).catch(function() {});
    });
  };

  function lockBadgeOnTab(tabId) {
    // Still used by the lock sweep on any tab whose badge must be cleared.
    setBadgeText({ text: '', tabId: tabId });
    applyLockedIconGlobal();
  }

  // Locking affects every tab at once, so repaint the global state directly
  // instead of waiting for each tab to be activated, and clear the per-tab match
  // badges everywhere (they would otherwise override the global state on their
  // tabs). Pending captures still win: the orange count must survive the lock —
  // it is the only visible hint that something waits to be saved.
  function lockBadgeOnAllTabs() {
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

  chrome.tabs.onActivated.addListener(updateBadgeForTab);
  chrome.tabs.onUpdated.addListener(function(tabId, changeInfo) {
    if (changeInfo.status === 'complete') {
      updateBadgeForTab();
    }
  });

  // A closed tab takes its candidate with it, so another tab's navigation can
  // never resurrect a prompt for a page that no longer exists.
  chrome.tabs.onRemoved.addListener(function(tabId) {
    protectedMemory
      .getData(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && cand.tabId === tabId) {
          return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY);
        }
      })
      .catch(function () {});
  });

  chrome.alarms.onAlarm.addListener(function (alarm) {
    // 'clearClipboard' is the one-shot alarm scheduled with each clipboard copy;
    // it runs the same sweep so the expiry is applied at the moment the user
    // chose instead of at the next two-minute tick.
    if (alarm.name == 'forgetStuff' || alarm.name == 'clearClipboard') {
        forgetStuff();
        updateBadgeForTab();
        return;
    }
  });

  // forgetStuff has four triggers (the top-level call on service-worker start, the
  // alarm, onStartup and a port message) and they overlap: waking the worker for
  // the alarm also runs the top-level call. Without this guard each concurrent run
  // re-read the same expired key before clearForgetTimes had landed, so one expiry
  // fired one "Clipboard cleared" notification per run.
  var forgetInFlight = false;

  function forgetStuff() {
    if (forgetInFlight) return;
    forgetInFlight = true;
    console.log('Alarm Handler -- Check if we should clear Cache --', new Date());
    // The capture candidate holds a plaintext password; expire it with the
    // same sweep instead of waiting for its next read.
    protectedMemory
      .getData(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && Date.now() - cand.at > CAPTURE_CANDIDATE_TTL) {
          return protectedMemory.clearData(CAPTURE_CANDIDATE_KEY);
        }
      })
      .catch(function () {});
    // The capture queue holds plaintext passwords waiting for the user's
    // decision; expired items drop out here (and in captureQueueFresh, which
    // also refreshes the badge count when it does the pruning).
    captureQueueFresh().catch(function () {});
    // The popup's resumed-edit draft holds a typed password in encrypted
    // session storage; expire it with the same sweep (the popup also checks the
    // timestamp before ever restoring it).
    protectedMemory
      .getData('resume.draft')
      .then(function (draft) {
        if (draft && typeof draft.at === 'number' && Date.now() - draft.at > RESUME_DRAFT_TTL) {
          return protectedMemory.clearData('resume.draft');
        }
      })
      .catch(function () {});
    chrome.storage.local.get('rememberPeriod', function(items) {
      // -2 is the legacy "forever" value; -1 is the current "never lock". Both
      // restore the cached entries (and the master key) from local storage so
      // the vault stays unlocked across browser restarts.
      if (items.rememberPeriod === -2 || items.rememberPeriod === -1) {
        console.log('[forgetStuff] Never-lock mode, restoring cache from local');
        localMemory.getData('secureCache.entries').then(function(raw) {
          if (raw) {
            var entries = localMemory.deserialize(raw);
            if (entries && entries.length > 0) {
              protectedMemory.setData('secureCache.entries', entries);
            }
          }
        }).catch(function() {});
        // Also restore the master key so save windows can unlock silently.
        settings.getCurrentMasterPasswordCacheKey().then(function(key) {
          if (!key) return;
          return localMemory.getData(key).then(function(raw) {
            if (raw) {
              protectedMemory.setData(key, localMemory.deserialize(raw));
            }
          }).catch(function () {});
        }).catch(function () {});
      } else {
        // The vault is locked now: stamp the padlock instead of leaving the last
        // match count (or a blank badge) behind on every tab.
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
        // If the time has passed but is still positive...
        if (allTimes[key] < now && allTimes[key] > 0) {
          forgotten.push(key);
        }
      }
      if (!forgotten.length) return;

      // Claim the expired keys *before* acting. clearForgetTimes is a read-modify-
      // write on storage, so a second run starting in the same tick would still see
      // them and repeat every action below.
      return settings
        .clearForgetTimes(forgotten)
        .catch(function () {})
        .then(function () {
          forgotten.forEach(function (key) {
            switch (key) {
              case 'clearClipboard':
                clearClipboard();
                // "Clipboard cleared" is a clipboard event, not a password
                // expiration: gating it on 'expiration' hid it from anyone who
                // left the password-expiration toggle off.
                pushNotification(i18n.t('Clipboard cleared'), 'clipboard', 5);
                break;
              default:
                if (key.indexOf('password') >= 0) {
                  forgetPassword().then(() => {
                    pushNotification(i18n.t('Remember password expired'), 'expiration');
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

  function clearClipboard() {
    // Best-effort only: every failure below is swallowed so the expiry timer
    // and its notifications are never affected.
    console.info('Clearing clipboard');

    // Chrome MV3: the service worker has no DOM, so delegate to an offscreen
    // document. https://developer.chrome.com/docs/extensions/reference/api/offscreen
    if (chrome.offscreen && typeof chrome.offscreen.createDocument === 'function') {
      return clearClipboardOffscreen();
    }

    // Firefox MV2: the background is a page, so clear it directly.
    emptyClipboardWithDom();
  }

  function emptyClipboardWithDom() {
    try {
      var textarea = document.createElement('textarea');
      // Same as the offscreen path: an empty selection makes the copy command a
      // no-op, so copy a single space to actually replace the clipboard.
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
    // The unlock agent doubles as the clipboard page (it is a full extension
    // page with a document), so the clear goes there whenever it is alive —
    // Chrome allows exactly ONE offscreen document at a time.
    if (unlockAgentCreated) {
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

    var ensureDocument = function () {
      if (typeof chrome.offscreen.hasDocument === 'function') {
        return chrome.offscreen.hasDocument().then(function (exists) {
          return exists;
        });
      }
      // hasDocument() is unavailable before Chrome 116; just try to create it.
      return Promise.resolve(false);
    };

    // The offscreen document may not have registered its onMessage listener the
    // instant createDocument() resolves, so retry a few times before giving up.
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
            // "Only a single offscreen document may be created" means one
            // already exists, which is fine for our purposes.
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

  /*
   * The offscreen unlock agent: a real extension page that can parse kdbx
   * (DOM + wasm), which the service worker cannot. Created on the first
   * in-page unlock request and kept alive afterwards; it also serves the
   * clipboard clears (see clearClipboardOffscreen).
   */
  var unlockAgentCreated = false;

  function createUnlockAgent() {
    return chrome.offscreen.createDocument({
      // A classic-script page: module scripts do not execute inside offscreen
      // documents (the listener never registers — verified against the legacy
      // clipboard page, which is a classic script and answers fine).
      url: 'unlockagent.html',
      reasons: ['DOM_PARSER', 'CLIPBOARD'],
      justification:
        'Parse the KDBX database (XML) for the in-page master-password unlock, and clear the clipboard after the configured expiry',
    });
  }

  function ensureUnlockAgent() {
    if (typeof chrome !== 'object' || !chrome.offscreen || !chrome.offscreen.createDocument) {
      // Firefox (MV2) has no offscreen documents: the in-page dialog falls back
      // to opening the extension popup for the unlock.
      return Promise.reject(new Error('offscreen-unsupported'));
    }
    if (unlockAgentCreated) return Promise.resolve();
    var attempt = function (retry) {
      return createUnlockAgent().then(
        function () {
          unlockAgentCreated = true;
        },
        function (err) {
          if (!retry) {
            // "Only a single offscreen document may be created": the legacy
            // clipboard page (or a stale agent) is alive. Close it and retry;
            // a clipboard clear racing this loses its document, the next clear
            // recreates one.
            return chrome.offscreen.closeDocument().then(
              function () {
                return attempt(true);
              },
              function () {
                throw err;
              }
            );
          }
          throw err;
        }
      );
    };
    return attempt(false);
  }

  function forgetPassword() {
    // The cache key belongs to settings: a database is stored under its cacheId,
    // not just its title, so composing the key here would drift.
    return settings.getCurrentMasterPasswordCacheKey().then(protectedMemory.clearData);
  }

  // The local-AI bridge: the extension dials out to the MCP bridge's loopback
  // WebSocket and serves the read-only protocol on it. Off unless the user
  // switches it on in the External Access settings.
  startExtBridge({
    extAccess: extAccess,
    getEntries: unlockedEntries,
    decrypt: decryptProtectedField,
    version: chrome.runtime.getManifest().version,
  });
}

const settings = new Settings();
const protectedMemory = new ProtectedMemory('session');
const localMemory = new ProtectedMemory('local');

Background(protectedMemory, localMemory, settings);
