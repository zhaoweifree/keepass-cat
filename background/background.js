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
      chrome.webNavigation.getAllFrames({tabId: tabId}, function(frames) {
        if (!frames) return;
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
      });
    };
    // Resolves once the content script has been injected, so callers that need to
    // send it another message (e.g. the OTP clipboard copy) can wait for it.
    return new Promise(function (resolve) {
      chrome.scripting.executeScript(
        {
          target: { tabId: tabId, allFrames: true },
          files: ['/dist/contentScripts/index.global.js'],
        },
        function () {
          console.log('Autofill script injected.');
          fillAllFrames();
          resolve();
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
     * locked (username only). After the unlock the popup consumes this: the
     * entry's password is decrypted now and filled into the original tab.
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
            return unlockedEntries().then(function (entries) {
              var entry = null;
              for (var i = 0; entries && i < entries.length; i++) {
                if (entries[i].id === pending.entryId) {
                  entry = entries[i];
                  break;
                }
              }
              if (!entry) {
                sendResponse({ pending: null });
                return;
              }
              sendResponse({
                pending: {
                  tabId: pending.tabId,
                  url: pending.url,
                  username: decryptProtectedField(entry, 'userName'),
                  password: decryptProtectedField(entry, 'password'),
                },
              });
            });
          });
        })
        .catch(function () {
          sendResponse({ pending: null });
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
        // Locked: only the username fills. Filling the password needs an
        // unlock, so the popup opens on the unlock screen and finishes the
        // fill there once the user typed the master password.
        protectedMemory
          .setData('pendingFill', {
            tabId: tab.id,
            entryId: entry.id,
            url: pageUrls[0] || '',
            at: Date.now(),
          })
          .catch(function () {});
        try {
          openPopup();
        } catch (e) {}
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
  setTimeout(updateBadgeForTab, 200); // brief delay for storage to be ready

  // Chrome ignores an alpha-0 badge background and paints its own, so "a bare red
  // cross" cannot be a badge: the box always shows up. The locked state is drawn
  // into the action icon instead - the logo with a thick red X in the corner and
  // no badge at all.
  var baseIcon = null;
  var lockedIconCache = {};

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
      });
  }

  function strokeCross(ctx, left, top, right, bottom) {
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(right, bottom);
    ctx.moveTo(right, top);
    ctx.lineTo(left, bottom);
    ctx.stroke();
  }

  function lockedIconData(size) {
    if (lockedIconCache[size]) return Promise.resolve(lockedIconCache[size]);
    return loadBaseIcon().then(function (bitmap) {
      var canvas = makeCanvas(size, size);
      var ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bitmap, 0, 0, size, size);

      // Bottom-right quadrant. A light halo under the red keeps the cross legible
      // on both a light and a dark toolbar.
      var inset = Math.round(size * 0.06);
      var box = Math.round(size * 0.62);
      var left = size - box + inset;
      var top = size - box + inset;
      var right = size - inset;
      var bottom = size - inset;

      ctx.lineCap = 'butt';
      ctx.lineJoin = 'miter';

      ctx.lineWidth = Math.max(4, Math.round(size * 0.3));
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      strokeCross(ctx, left, top, right, bottom);

      ctx.lineWidth = Math.max(3, Math.round(size * 0.22));
      ctx.strokeStyle = '#e60012';
      strokeCross(ctx, left, top, right, bottom);

      var data = ctx.getImageData(0, 0, size, size);
      lockedIconCache[size] = data;
      return data;
    });
  }

  function applyLockedIcon(tabId) {
    Promise.all([lockedIconData(16), lockedIconData(32)])
      .then(function (images) {
        setIcon({ tabId: tabId, imageData: { 16: images[0], 32: images[1] } });
      })
      .catch(function () {});
  }

  function applyNormalIcon(tabId) {
    var manifest = chrome.runtime.getManifest();
    var action = manifest.action || manifest.browser_action || {};
    setIcon({ tabId: tabId, path: action.default_icon || 'assets/38x38.png' });
  }

  // The badge answers one question at a glance: can this tab be filled, and with
  // how many entries. A locked vault is a red cross on the icon - it is the state
  // the user has to act on, so it must not look like "no matches" (an empty badge).
  // Unhandled captured logins outrank everything: the orange count says "there
  // are N passwords waiting to be saved", and stays on every tab until handled.
  var updateBadgeForTab = function() {
    chrome.tabs.query({active: true, currentWindow: true}, function(tabs) {
      if (!tabs || tabs.length === 0) return;
      var tab = tabs[0];
      if (!tab || !tab.url || !tab.url.startsWith('http')) {
        if (tab) {
          applyNormalIcon(tab.id);
          setBadgeText({ text: '', tabId: tab.id });
        }
        return;
      }
      captureQueueFresh().then(function (queue) {
        if (queue.length > 0) {
          applyNormalIcon(tab.id);
          setBadgeText({ text: String(queue.length), tabId: tab.id });
          setBadgeBackgroundColor({ color: '#f0a500', tabId: tab.id });
          return;
        }
        // The popup ranks against the tab plus its credential-bearing frames, so the
        // badge has to use the same list or the two disagree (a login form inside an
        // iframe used to show a match in the popup with a blank badge).
        return Promise.all([unlockedEntries(), pageUrlsForTab(tab)]).then(function(results) {
          var entries = results[0];
          var pageUrls = results[1] || [tab.url];
          if (!entries) {
            lockBadgeOnTab(tab.id);
            return;
          }
          var count = entriesForPage(entries, pageUrls).length;
          if (count > 0) {
            applyNormalIcon(tab.id);
            setBadgeText({ text: String(count), tabId: tab.id });
            // No text colour: Chrome picks the one with the better contrast against
            // the blue, which is what it did before this badge work existed.
            setBadgeBackgroundColor({ color: '#4688F1', tabId: tab.id });
          } else {
            applyNormalIcon(tab.id);
            setBadgeText({ text: '', tabId: tab.id });
          }
        });
      }).catch(function() {});
    });
  };

  function lockBadgeOnTab(tabId) {
    setBadgeText({ text: '', tabId: tabId });
    applyLockedIcon(tabId);
  }

  // Locking affects every tab at once, so stamp the cross on all of them instead
  // of waiting for each one to be activated.
  function lockBadgeOnAllTabs() {
    chrome.tabs.query({}, function(tabs) {
      (tabs || []).forEach(function(tab) {
        if (tab.url && tab.url.startsWith('http')) lockBadgeOnTab(tab.id);
      });
    });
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
        // The vault is locked now: stamp the cross instead of leaving the last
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
