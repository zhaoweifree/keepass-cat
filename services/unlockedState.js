'use strict';

import { ChromePromiseApi } from '@/lib/chrome-api-promise.js';
import { parseUrl } from '@/lib/utils.js';
import { buildEntryFilters } from '@/lib/entryFilters.js';
import { credentialFrameUrls } from '@/lib/pageUrls.js';
import { Otp } from '@/lib/otp.js';
import { ref } from 'vue';
import { i18n } from '@/services/i18n';
import { clipboardDurationLabel } from '@/lib/clipboardDuration';
import { OTP_COPY_DEDUPE_MS } from '@/lib/constants.js';

const chromePromise = ChromePromiseApi();

/**
 * Shared state and methods for an unlocked password file.
 */
function UnlockedState(keepassReference, settings, notifications) {
  var my = {
    tabId: '', //tab id of current tab
    url: '', //url of current tab
    title: '', //window title of current tab
    origin: '', //url of current tab without path or querystring
    sitePermission: false, //true if the extension already has rights to autofill the password
    cache: {}, // a secure cache that refreshes when values are set or fetched
    clipboardStatus: '', //status message about clipboard, used when copying password to the clipboard
    unlocked: ref(false),
  };
  var copyEntry;
  var copyPart;
  var cacheTimeoutId;

  //determine current url:
  my.getTabDetails = function () {
    return new Promise(function (resolve, reject) {
      chrome.tabs.query(
        {
          active: true,
          currentWindow: true,
        },
        function (tabs) {
          if (tabs && tabs.length) {
            my.tabId = tabs[0].id;
            // if (!tabs[0].url) {
            // 	resolve();
            // 	return;
            // }
            // my.url keeps no query string and no fragment (used as the fallback
            // for pre-filling a new entry); my.fullUrl keeps both for matching.
            var url = tabs[0].url.split(/[?#]/);
            my.url = url[0];
            my.fullUrl = tabs[0].url; // keep query params for matching
            my.title = tabs[0].title;

            var parsedUrl = parseUrl(tabs[0].url);
            my.origin = parsedUrl.protocol + '//' + parsedUrl.hostname + '/';

            // Login forms are often embedded from another origin (email.163.com
            // -> dl.reg.163.com), but third-party widget frames are embedded just as
            // often. credentialFrameUrls only returns the frames that actually hold
            // a login form, so the popup matches the form's site without offering
            // the widget's owner's login on every page that uses it.
            //
            // Frames are NOT awaited here: every frame has to answer over
            // tabs.sendMessage, and one slow frame used to keep the popup blank
            // until the 2.5 s watchdog. `framesReady` lets the entry list wait for
            // them (bounded by credentialFrameUrls' own timeout) instead of the
            // unlock form.
            my.frameUrls = [];
            my.framesReady = credentialFrameUrls(my.tabId).then(
              function (urls) {
                my.frameUrls = urls || [];
                return my.frameUrls;
              },
              function () {
                return my.frameUrls;
              }
            );

            var permissionCheck = new Promise(function (done) {
              // A permissions answer is a nicety (it hides an unnecessary grant
              // prompt), never a reason to keep the popup closed.
              var settled = false;
              var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                done();
              }, 400);
              chromePromise.permissions
                .contains({
                  origins: [my.origin],
                })
                .then(function () {
                  my.sitePermission = true;
                })
                .catch(function (err) {
                  my.sitePermission = false;
                })
                .then(function () {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  done();
                });
            });

            permissionCheck.then(function () {
              resolve();
            });
          } else {
            reject(new Error(i18n.t('Unable to determine tab details')));
          }
        }
      );
    });
  };

  my.clearCache = function () {
    console.log('Clearing cache');
    // Destroys an object in memory.
    function destroy(obj) {
      for (var prop in obj) {
        var property = obj[prop];
        if (property != null && typeof property == 'object') {
          destroy(property);
        } else {
          obj[prop] = null;
        }
      }
    }
    destroy(my.cache);
    my.unlocked.value = false;
    my.cache = {};
    console.log('locked', my.unlocked.value);
  };

  my.cacheSet = function (key, value) {
    // Derived UI index: whenever allEntries enters the cache it must already carry
    // filterKey, because the browse page has no mount hook of its own to rebuild it.
    if (key === 'allEntries') buildEntryFilters(value);
    // Refresh cache
    clearTimeout(cacheTimeoutId);
    cacheTimeoutId = setTimeout(function () {
      my.clearCache();
      window.close();
    }, 120000);
    console.log('Setting cache for ' + key);
    my.cache[key] = value;
    my.unlocked.value = true;
  };

  my.cacheGet = function (key) {
    // Refresh cache
    clearTimeout(cacheTimeoutId);
    cacheTimeoutId = setTimeout(function () {
      my.clearCache();
      window.close();
    }, 120000);
    return my.cache[key];
  };

  my.clearClipboardState = function () {
    my.clipboardStatus = '';
  };
  setTimeout(my.clearClipboardState, 60000); //clear backgroundstate after 1 minutes live - we should never be alive that long

  my.autofill = function (entry) {
    noteUsage(entry);
    chrome.runtime.sendMessage({
      m: 'requestPermission',
      perms: {
        origins: [my.origin],
      },
      then: {
        m: 'autofill',
        tabId: my.tabId,
        u: entry.userName,
        p: getAttribute(entry, 'password'),
        o: my.origin,
      },
    });

    // Optionally auto-copy the entry's OTP code to the clipboard
    settings.getSetCopyTotpOnAutofill().then(function (enabled) {
      var otpUrl = enabled ? my.getDecryptedAttribute(entry, 'otp') : '';
      if (otpUrl) {
        my.copyTotpUrl(otpUrl, false);
      } else {
        window.close(); //close the popup
      }
    });
  };

  //get clear-text password from entry
  function getAttribute(entry, attr = 'password') {
    return my.getDecryptedAttribute(entry, attr);
  }

  // A two-step login fires autofill once per step, and each pass would copy the
  // same OTP again: two clipboard writes and two notifications. Remember the last
  // copied code in storage (the popup closes between passes, so in-memory state is
  // useless) and skip a repeat of the same code inside this window.
  const OTP_COPY_KEY = 'lastOtpCopy';

  function fillTotpAtCursor(code) {
    settings.getSetFillTotpEnabled().then(function (enabled) {
      if (enabled) chrome.runtime.sendMessage({ m: 'fillTotp', tabId: my.tabId, code: code });
    });
  }

  /*
   * Only an explicitly copied password schedules the clipboard clear. Everything
   * else that reaches the clipboard (username, OTP) cancels a pending clear
   * instead, so a password timer can never wipe whatever the user copied next.
   */
  function cancelClipboardClear() {
    settings.clearForgetTimes(['clearClipboard']).catch(function () {});
    if (chrome.alarms && typeof chrome.alarms.clear === 'function') {
      chrome.alarms.clear('clearClipboard');
    }
  }

  function copyTotpCode(code, alsoFill) {
    chrome.storage.local.get(OTP_COPY_KEY, function (items) {
      var last = items[OTP_COPY_KEY];
      var now = Date.now();
      if (last && last.code === code && now - last.at < OTP_COPY_DEDUPE_MS) {
        // Repeat trigger for the same entry: the code is already on the clipboard,
        // so only keep the (idempotent) fill-at-cursor behaviour.
        if (alsoFill) fillTotpAtCursor(code);
        window.close();
        return;
      }
      var stamp = {};
      stamp[OTP_COPY_KEY] = { code: code, at: now };
      chrome.storage.local.set(stamp);

      var finish = function () {
        // An OTP is not a stored password: copying one must not start the clear
        // timer, and it replaces whatever was on the clipboard, so a pending
        // password timer is cancelled rather than firing on the OTP.
        cancelClipboardClear();
        notifications
          .push({
            text: i18n.t('OTP') + i18n.t(' copied to clipboard.'),
            type: 'clipboard',
          })
          .then(function () {
            settings.getSetFillTotpEnabled().then(function (enabled) {
              if (alsoFill && enabled) {
                chrome.runtime.sendMessage({ m: 'fillTotp', tabId: my.tabId, code: code });
              }
              window.close();
            });
          });
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(finish).catch(function () {});
      } else {
        var ta = document.createElement('textarea');
        ta.value = code;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        finish();
      }
    });
  }

  my.copyPassword = function (entry) {
    noteUsage(entry);
    copyPart = 'password';
    copyEntry = entry;
    document.execCommand('copy');
  };
  my.copyUsername = function (entry) {
    noteUsage(entry);
    copyPart = 'userName';
    copyEntry = entry;
    document.execCommand('copy');
  };
  my.copyTotpUrl = function (url, alsoFill) {
    try {
      Otp.parseUrl(url).next(function (_, code) {
        if (!code) { window.close(); return; }
        copyTotpCode(code, alsoFill);
      });
    } catch (err) {
      console.warn('[copyTotp] failed:', err);
      window.close();
    }
  };
  my.copyTotp = function (entry) {
    var url = my.getDecryptedAttribute(entry, 'otp');
    if (!url) return;
    noteUsage(entry);
    my.copyTotpUrl(url, true);
  };

  /*
   * Remember which entries are actually used, so the session mirror can drop the
   * least recently used ones first when it has to shrink (Chromium 108 gives
   * storage.session only 1 MB). Fire-and-forget: usage is a hint, never a
   * reason to delay filling or copying.
   */
  function noteUsage(entry) {
    if (!entry || !entry.id) return;
    try {
      chrome.runtime.sendMessage({ m: 'entryUsed', id: entry.id });
    } catch (e) {}
  }

  my.getDecryptedAttribute = function (entry, attributeName) {
    return keepassReference.getFieldValue(entry, attributeName, my.cache.allEntries);
  };

  //listens for the copy event and does the copy
  document.addEventListener('copy', function (e) {
    if (!copyEntry && !copyPart) {
      return; //listener can get registered multiple times
    }

    var textToPutOnClipboard = getAttribute(copyEntry, copyPart);
    // `copyPart` is the entry's field name ("userName"), but the notice needs the
    // UI label ("Username"): capitalising the field name produced "UserName",
    // which is not a translation key, so the username notice stayed English.
    var fieldLabels = { userName: 'Username', password: 'Password' };
    var fieldName = fieldLabels[copyPart] || copyPart.charAt(0).toUpperCase() + copyPart.slice(1);
    var isPassword = copyPart === 'password';
    copyEntry = null;
    copyPart = null;
    e.clipboardData.setData('text/plain', textToPutOnClipboard);
    e.preventDefault();

    settings.getSetClipboardExpireEnabled().then((clearEnabled) => {
      // Only a password the user copied with the copy button arms the timer. A
      // username copy — or the feature switched off — cancels a pending clear
      // instead, so it cannot wipe what was just put on the clipboard.
      if (!isPassword || !clearEnabled) {
        cancelClipboardClear();
        notifications
          .push({
            text: i18n.t(fieldName) + i18n.t(' copied to clipboard.'),
            type: 'clipboard',
          })
          .then(() => window.close());
        return;
      }
      settings.getSetClipboardExpireInterval().then((interval) => {
        const when = Date.now() + interval * 1000;
        settings.setForgetTime('clearClipboard', when);
        // The periodic sweep only runs every two minutes, which would turn a
        // 15-second timeout into "up to two minutes". One-shot alarm for the
        // exact moment; re-creating it with the same name extends it.
        chrome.alarms.create('clearClipboard', { when: when });
        notifications
          .push({
            text:
              i18n.t(fieldName) +
              i18n.t(' copied to clipboard. Clipboard will clear in {0}.', clipboardDurationLabel(interval)),
            type: 'clipboard',
          })
          .then(() => window.close());
      });
    });
  });

  return my;
}

export { UnlockedState };
