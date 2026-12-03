'use strict';
/**
 * Login-capture queue extracted from background.js.
 *
 * Three encrypted records: `captureCandidate` (brief, one submitted pair per
 * tab), `capture.pendingUsername` (the account of a two-step login, waiting for
 * the password step) and `capture.queue` (unhandled logins, the badge count).
 * Message names and storage keys are unchanged.
 *
 * They live in `storage.local`, not `storage.session`: Chromium before 112 caps
 * session at 1 MB, and once the entry mirror filled it these writes failed
 * silently — a login was then never offered for saving at all.
 */
import {
  CAPTURE_CANDIDATE_TTL_MS,
  CAPTURE_PAGE_READY_TTL_MS,
  CAPTURE_POPUP_OPENER_TTL_MS,
  CAPTURE_QUEUE_TTL_MS,
  CAPTURE_USERNAME_TTL_MS,
} from '@/lib/constants.js';
import { loginScopeRank, loginUrlRank } from '@/lib/matchLevel.js';

export const CAPTURE_CANDIDATE_KEY = 'captureCandidate';
export const CAPTURE_QUEUE_KEY = 'capture.queue';
export const CAPTURE_USERNAME_KEY = 'capture.pendingUsername';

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
  /*
   * 待保存登录 / 候选 / 两步登录的账号，都改存 storage.local。
   *
   * 这三个记录加起来只有几 KB，却是“登录后弹保存提示”的唯一入口。放进
   * storage.session 时，Chrome 108（配额 1 MB）里镜像一满它们就写不进去，
   * 登录后什么都不发生。local 没有这个配额，加密方式不变。
   */
  var captureMemory = deps.captureMemory || protectedMemory;
  var resolveEntries = deps.resolveEntries || null;
  var onMemoryEvent = deps.onMemoryEvent || function () {};
  var settings = deps.settings;
  var openPopup = deps.openPopup;
  var pushNotification = deps.pushNotification;
  var decrypt = deps.decrypt;
  var updateBadge = deps.updateBadge;
  var i18n = deps.i18n;

  /*
   * Capture records: local first, session as a fallback. Both are read because
   * an upgrade can leave records behind in the old area, and clearing touches
   * both so a record can never come back from the other area.
   */
  function readRecord(key) {
    return captureMemory
      .getData(key)
      .then(function (value) {
        if (value !== undefined) return value;
        return protectedMemory.getData(key).catch(function () {
          return undefined;
        });
      })
      .catch(function () {
        return protectedMemory.getData(key).catch(function () {
          return undefined;
        });
      });
  }

  function writeRecord(key, value) {
    return captureMemory.setData(key, value).catch(function (e) {
      console.warn('[capture] local write failed for ' + key + ', using session:', e && e.message);
      onMemoryEvent('warn', 'Capture record "{0}" fell back to session storage ({1}).', [
        key,
        (e && e.message) || 'unknown error',
      ]);
      return protectedMemory.setData(key, value);
    });
  }

  function clearRecord(key) {
    return Promise.all([
      captureMemory.clearData(key).catch(function () {}),
      protectedMemory.clearData(key).catch(function () {}),
    ]);
  }

  /*
   * Items whose queue write did not land, keyed by id, so the save window can
   * still render them (see promptNow). Cleared when the item is handled.
   */
  var memoryItems = {};

  /*
   * An OAuth-style login popup submits on an identity-provider URL, closes
   * itself, and redirects its OPENER tab. No navigation happens in the popup,
   * so the ordinary confirm rule cannot see success. These watches bridge that
   * gap with two browser facts extensions do get: `window.opener` in the
   * content script and `sender.tab.openerTabId` in the background.
   */
  var popupWatchers = {};
  var openerWatchInstalled = false;

  function clearPopupWatch(tabId) {
    delete popupWatchers[tabId];
  }

  function installOpenerWatch() {
    if (openerWatchInstalled) return;
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.onUpdated) return;
    openerWatchInstalled = true;
    chrome.tabs.onUpdated.addListener(function (openerTabId, changeInfo) {
      if (!changeInfo || !changeInfo.url) return;
      var now = Date.now();
      Object.keys(popupWatchers).forEach(function (tabId) {
        var watch = popupWatchers[tabId];
        if (!watch || watch.openerTabId !== openerTabId) return;
        if (now > watch.expiresAt) {
          clearPopupWatch(tabId);
          return;
        }
        /*
         * Do not compare against the opener's pre-login URL: a successful OAuth
         * popup often reloads the SAME app page with a fresh session. A URL
         * update event on the opener after the popup closed is the signal; the
         * candidate's own URL guard below still rejects a refresh of the login
         * page itself.
         */
        clearPopupWatch(tabId);
        console.log('[capture] login popup redirected its opener: ' + openerTabId);
        confirmLogin(Number(tabId), changeInfo.url, 'popup-opener');
      });
    });
  }

  function armPopupWatch(cand) {
    if (!cand || cand.popup !== true || typeof cand.openerTabId !== 'number') return;
    installOpenerWatch();
    if (!openerWatchInstalled) return;
    popupWatchers[cand.tabId] = {
      openerTabId: cand.openerTabId,
      openerUrl: cand.openerUrl || '',
      expiresAt: Date.now() + CAPTURE_POPUP_OPENER_TTL_MS,
    };
  }

  /* Best effort: an opener tab may already be gone by the time we look. */
  function readOpenerUrl(openerTabId) {
    return new Promise(function (resolve) {
      if (
        typeof chrome === 'undefined' ||
        !chrome.tabs ||
        typeof chrome.tabs.get !== 'function' ||
        typeof openerTabId !== 'number'
      ) {
        resolve('');
        return;
      }
      try {
        chrome.tabs.get(openerTabId, function (opener) {
          if (chrome.runtime && chrome.runtime.lastError) void chrome.runtime.lastError;
          resolve((opener && opener.url) || '');
        });
      } catch (e) {
        resolve('');
      }
    });
  }

  /* The stored queue without expired items; expired writes refresh the badge. */
  function fresh() {
    return readRecord(CAPTURE_QUEUE_KEY)
      .then(function (queue) {
        var list = Array.isArray(queue) ? queue : [];
        var kept = list.filter(function (item) {
          return item && typeof item.at === 'number' && Date.now() - item.at < CAPTURE_QUEUE_TTL_MS;
        });
        if (kept.length !== list.length) {
          return writeRecord(CAPTURE_QUEUE_KEY, kept).then(function () {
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

  /*
   * Decrypted entries used for page matching, or null while locked.
   *
   * The background resolves them (session mirror, local copy as a fallback while
   * unlocked), so a mirror lost to the session quota no longer turns into "no
   * dedupe": that used to prompt for a password the vault already had.
   */
  function entriesSnapshot() {
    if (resolveEntries) {
      return Promise.resolve()
        .then(function () {
          return resolveEntries();
        })
        .then(function (entries) {
          return Array.isArray(entries) ? entries : null;
        })
        .catch(function () {
          return null;
        });
    }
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
   * The account step of a two-step login (Google asks for the address, then
   * renders the password step at a new URL with no visible account field).
   * Remembered per tab and site, consumed by the password step. Nothing is
   * queued or prompted here.
   */
  function setIdentifier(message, sender) {
    var tab = sender && sender.tab;
    if (!tab || typeof tab.id !== 'number') return Promise.resolve();
    var username = typeof message.u === 'string' ? message.u.trim().slice(0, 512) : '';
    if (!username) return Promise.resolve();
    var where = siteOfUrl(sender.url || tab.url || '');
    if (!where) return Promise.resolve();
    var record = { tabId: tab.id, site: where, username: username, at: Date.now() };
    console.log('[capture] account remembered for the next step: ' + where);
    return writeRecord(CAPTURE_USERNAME_KEY, record).catch(function (e) {
      console.warn('[capture] account write failed:', e);
    });
  }

  /* The remembered account for this tab+site. One password step consumes it. */
  function takeIdentifier(tabId, url) {
    var where = siteOfUrl(url);
    return readRecord(CAPTURE_USERNAME_KEY)
      .then(function (saved) {
        if (!saved || saved.tabId !== tabId || saved.site !== where) return '';
        if (Date.now() - (saved.at || 0) > CAPTURE_USERNAME_TTL_MS) {
          return clearRecord(CAPTURE_USERNAME_KEY).then(function () {
            return '';
          });
        }
        console.log('[capture] password step using remembered account');
        return clearRecord(CAPTURE_USERNAME_KEY).then(function () {
          return String(saved.username || '').trim();
        });
      })
      .catch(function () {
        return '';
      });
  }

  /*
   * The content script noticed a real login submit. Keep the pair encrypted
   * as a PENDING candidate — no save window until a success signal arrives
   * (navigation, SPA form gone, or an explicit content-script confirmation).
   */
  function submit(message, sender) {
    return settings
      .getSetSavePromptEnabled()
      .then(function (enabled) {
        if (!enabled) {
          console.log('[capture] submit ignored: save prompt is disabled');
          return;
        }
        var tab = sender && sender.tab;
        if (!tab || typeof tab.id !== 'number') return;
        var password = typeof message.p === 'string' ? message.p : '';
        if (!password) return;
        /*
         * The form's own URL is the origin the entry should match later — but a
         * login form often lives in a same-site iframe (smzdm.com's modal is at
         * zhiyou.smzdm.com/user/login/window/). Saving the widget URL would
         * never match the page the user actually visits, so the top-level page
         * wins whenever it belongs to the same site.
         */
        var frameUrl = ((sender.url || tab.url || '').split(/[?#]/))[0];
        var pageUrl = ((tab.url || '').split(/[?#]/))[0];
        var url = frameUrl;
        if (/^https?:/i.test(pageUrl) && (!frameUrl || sameSite(pageUrl, frameUrl))) {
          url = pageUrl;
        }
        if (!/^https?:/i.test(url)) return;
        var typedUser = typeof message.u === 'string' ? message.u.trim() : '';
        /*
         * Two-step logins submit the password alone. Fall back to the account
         * the identifier step remembered; without it the prompt would offer to
         * save a password with no username, which is useless in the vault.
         */
        return (typedUser ? Promise.resolve(typedUser) : takeIdentifier(tab.id, url)).then(
          function (rememberedUser) {
            return readOpenerUrl(tab.openerTabId).then(function (openerUrl) {
              var candidate = {
                tabId: tab.id,
                username: String(typedUser || rememberedUser || '').slice(0, 512),
                password: password.slice(0, 1024),
                url: url,
                // Whether the submitting document WAS the tab's document. A fresh
                // document announcing itself only proves a login when the submit
                // happened in the top frame; a widget's own reload proves nothing.
                fromTop: message.top !== false,
                popup: message.popup === true,
                openerTabId: typeof tab.openerTabId === 'number' ? tab.openerTabId : null,
                openerUrl: openerUrl,
                at: Date.now(),
              };
              console.log('[capture] submit stored for ' + url);
              return writeRecord(CAPTURE_CANDIDATE_KEY, candidate)
                .catch(function (e) {
                  console.warn('[capture] candidate write failed:', e);
                })
                .then(function () {
                  /*
                   * A script-opened popup may close without firing pagehide or
                   * unload at all. Start watching the opener as soon as the
                   * credentials are stored so the close signal is a hint, not
                   * the only way to detect a successful popup login.
                   */
                  if (candidate.popup) armPopupWatch(candidate);
                });
            });
          }
        );
      })
      .catch(function (e) {
        console.warn('[capture] submit failed:', e);
      });
  }

  /*
   * Login success. `url` (when present) must differ from the login URL so a
   * plain refresh or the pagehide of an abandoned form cannot confirm it.
   * `form-gone` is the SPA case: the form disappeared after an AJAX login and
   * the URL may legitimately stay put. `page-ready` is the fresh-document case
   * (a classic POST that renders its result at the SAME url): the content
   * script only sends it from a document with no password field at all.
   */
  function confirmLogin(tabId, url, reason, message) {
    return readRecord(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (!cand || cand.tabId !== tabId) return;
        if (Date.now() - cand.at > CAPTURE_CANDIDATE_TTL_MS) {
          console.log('[capture] candidate expired, dropped');
          clearPopupWatch(tabId);
          return clearRecord(CAPTURE_CANDIDATE_KEY);
        }
        /*
         * The popup itself never navigates: it closes and redirects its opener.
         * Do not treat the close as success by itself — a user can close an
         * unfinished login popup too. Keep the candidate and arm a short-lived
         * watch; only an opener URL change confirms it.
         */
        if (reason === 'popup-close') {
          if (cand.popup !== true || (message && message.popup === false)) return;
          armPopupWatch(cand);
          return;
        }
        // A page-ready hint is only trustworthy while a login redirect would
        // still be in flight; later on, browsing the same site would misfire.
        if (reason === 'page-ready') {
          if (Date.now() - cand.at > CAPTURE_PAGE_READY_TTL_MS) {
            console.log('[capture] page-ready too late, ignored');
            return;
          }
          // A fresh top document is the result of a top-frame POST. When the
          // form lived in an iframe, that document is somebody else's page
          // (smzdm's login page has no password field of its own), so it
          // cannot speak for the submit.
          if (!cand.fromTop) {
            console.log('[capture] page-ready from a widget submit, ignored');
            return;
          }
          /*
           * Only a document at the SAME url can be the result of a same-url
           * POST. A fresh document elsewhere is a navigation, which the
           * navigation path confirms (and guards) on its own — accepting it
           * here let the account step's own page-ready confirm a password that
           * had not been submitted yet.
           */
          if (url && normalizeCaptureUrl(url) !== normalizeCaptureUrl(cand.url)) {
            console.log('[capture] page-ready at another url, ignored');
            return;
          }
        }
        var usesUrl = reason !== 'form-gone' && reason !== 'page-ready';
        if (usesUrl && url) {
          // A same-URL navigation is a refresh, not a login. Sub-frame
          // navigations only count within the site that held the login form,
          // so an unrelated ad/network frame cannot confirm the prompt.
          if (normalizeCaptureUrl(url) === normalizeCaptureUrl(cand.url)) return;
        }
        if (url && reason !== 'form-gone') {
          /*
           * Same site (including a login iframe on a sibling subdomain) is
           * enough; an unrelated host cannot confirm the prompt.
           *
           * Federated logins are the exception: the submit happens on the
           * identity provider and the tab lands on the app itself
           * (accounts.google.com -> mail.google.com), which is the strongest
           * success signal there is. Only a top document that submitted a
           * password can use it, and only when the tab actually changed URL.
           */
          if (!sameSite(cand.url, url)) {
            var federated =
              (reason === 'navigation' || reason === 'popup-opener') && cand.fromTop;
            if (!federated) return;
            cand.federated = true;
            console.log('[capture] cross-site redirect accepted: ' + cand.url + ' -> ' + url);
          }
          /*
           * A same-site move to another authentication page is the NEXT step of
           * a two-step login (Google: /signin/identifier -> /signin/challenge/
           * pwd), not a finished login. Confirming there would offer to save a
           * password the server has not accepted yet, and an error page at such
           * a URL would offer to save a wrong one. Wait for the real landing.
           */
          if (
            !cand.federated &&
            (reason === 'navigation' || reason === 'popup-opener') &&
            authStepPath(url)
          ) {
            console.log('[capture] still an auth step, waiting: ' + url);
            return;
          }
        }
        console.log('[capture] confirmed via ' + reason + ' -> ' + (url || '(same url)'));
        clearPopupWatch(tabId);
        return clearRecord(CAPTURE_CANDIDATE_KEY).then(function () {
          return promptNow(tabId, cand);
        });
      })
      .catch(function (e) {
        console.warn('[capture] confirm failed:', e);
      });
  }

  function site(host) {
    var parts = String(host || '').toLowerCase().split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : parts.join('.');
  }

  function siteOfUrl(value) {
    try {
      return site(new URL(String(value || '')).hostname);
    } catch (e) {
      return '';
    }
  }

  /*
   * A URL that is an authentication step rather than a landing page. Matched on
   * whole path segments so /login-success or /account/passwords do not count.
   */
  function authStepPath(value) {
    var path = '';
    try {
      path = new URL(String(value || '')).pathname.toLowerCase();
    } catch (e) {
      return false;
    }
    return /\/(?:login|log-in|signin|sign-in|auth|authenticate|authorize|sso|challenge|identifier|password|passwd|verify|verification|mfa|2fa)(?:\/|$)/.test(
      path
    );
  }

  function sameSite(fromUrl, toUrl) {
    try {
      return site(new URL(fromUrl).hostname) === site(new URL(toUrl).hostname);
    } catch (e) {
      return false;
    }
  }

  /* A failed login (error message, timeout, closed tab) never reaches the queue. */
  function dropCandidate(tabId) {
    clearPopupWatch(tabId);
    return readRecord(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && cand.tabId === tabId) return clearRecord(CAPTURE_CANDIDATE_KEY);
      })
      .catch(function () {});
  }

  /*
   * The saved entry a just-submitted login belongs to, or null.
   *
   * Two different questions, deliberately answered by two different ranks:
   *
   *  - "is this password already in the vault for this site?" uses the loose
   *    site rank (loginUrlRank): a login saved for https://www.smzdm.com/ is
   *    the same credential as the form at https://zhiyou.smzdm.com/user/login/,
   *    and string equality used to offer an already-saved password again.
   *  - "may this login overwrite that entry?" uses the strict scope rank
   *    (loginScopeRank). One domain can host unrelated systems behind different
   *    paths (xc-dp.example.com/mcrp/ and mm.example.com/from) that share the
   *    username `admin`; matching those by site alone made the second system's
   *    password overwrite the first system's entry.
   *
   * A matching password therefore stays silent across the whole site, while a
   * changed password only becomes an update inside the same scope — otherwise
   * it is offered as a new entry.
   */
  function findSavedLogin(entries, cand) {
    var targetUser = String(cand.username || '').trim();
    var closest = null;
    var closestScope = 0;
    var saved = null;
    var savedRank = 0;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e || !e.url) continue;
      var rank = loginUrlRank(cand.url, e.url);
      if (!rank) continue;
      if (String(decrypt(e, 'userName') || '').trim() !== targetUser) continue;
      if (decrypt(e, 'password') === cand.password) {
        if (rank > savedRank) {
          saved = e;
          savedRank = rank;
        }
        continue;
      }
      var scope = loginScopeRank(cand.url, e.url);
      if (scope > closestScope) {
        closest = e;
        closestScope = scope;
      }
    }
    if (saved) return { entry: saved, passwordMatches: true };
    if (closest) return { entry: closest, passwordMatches: false, scope: closestScope };
    return null;
  }

  /*
   * Decide what to do with a just-submitted login and open the save window
   * unless the exact credentials are already saved.
   */
  function promptNow(tabId, cand) {
    /*
     * A federated login is submitted on an authentication URL whose path and
     * query are meaningless afterwards (Google: /v3/signin/challenge/pwd?TL=...).
     * Store the site itself so the entry can match the app the user lands on.
     * Ordinary same-site logins keep the page they were typed on.
     */
    if (cand.federated && authStepPath(cand.url)) {
      try {
        cand.url = new URL(cand.url).origin + '/';
      } catch (e) {}
    }
    return entriesSnapshot()
      .then(function (entries) {
        var targetUrl = normalizeCaptureUrl(cand.url);
        var targetUser = String(cand.username || '').trim();
        var match = entries ? findSavedLogin(entries, cand) : null;
        if (match && match.passwordMatches) {
          // Same site + username + password: nothing to write and nothing to
          // say. The pair is dropped silently — a login the user already has
          // must not produce a window or a notification.
          console.log('[capture] duplicate, nothing to save (silent)');
          return clearRecord(CAPTURE_CANDIDATE_KEY).then(function () {
            return 'duplicate';
          });
        }
        var sameAccount = match ? match.entry : null;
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
          // The window is opened from memory, so a failed queue write (session
          // storage quota, a storage hiccup) degrades to "prompt still shows,
          // item not listed in the popup" instead of "nothing happens at all".
          memoryItems[item.id] = item;
          return writeRecord(CAPTURE_QUEUE_KEY, kept)
            .then(function () {
              updateBadge();
            })
            .catch(function (e) {
              console.warn('[capture] queue write failed, prompt served from memory:', e);
            })
            .then(function () {
              return clearRecord(CAPTURE_CANDIDATE_KEY).catch(function () {});
            })
            .then(function () {
              console.log('[capture] prompting for ' + cand.url);
              openCaptureWindow(item.id);
              return 'prompted';
            });
        });
      })
      .catch(function (e) {
        console.warn('[capture] prompt failed:', e);
      });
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
        return writeRecord(CAPTURE_QUEUE_KEY, next);
      })
      .then(function () {
        openCapturePopup();
      })
      .catch(function () {});
  }

  function drop(id) {
    delete memoryItems[id];
    return fresh()
      .then(function (queue) {
        var next = queue.filter(function (item) {
          return item.id !== id;
        });
        return writeRecord(CAPTURE_QUEUE_KEY, next).then(function () {
          updateBadge();
        });
      })
      .catch(function () {});
  }

  function getItem(message) {
    var wantId = message && message.id;
    // The window is opened from memory first (see promptNow): check there too
    // so a queue that failed to persist still renders its item.
    if (wantId && memoryItems[wantId]) return Promise.resolve({ item: memoryItems[wantId] });
    return readRecord(CAPTURE_QUEUE_KEY)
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

  /*
   * A closed tab normally takes its candidate with it. A login popup is the
   * exception: it closes BEFORE its opener redirects, and that redirect is the
   * success signal. Keep its candidate (and its armed watch) for the short
   * opener window; the periodic sweep still expires it.
   */
  function onTabRemoved(tabId) {
    return readRecord(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (!cand || cand.tabId !== tabId) return;
        if (cand.popup === true && typeof cand.openerTabId === 'number') return;
        clearPopupWatch(tabId);
        return clearRecord(CAPTURE_CANDIDATE_KEY);
      })
      .catch(function () {});
  }

  /* The candidate holds a plaintext password; expire it with the sweep. */
  function forgetCandidate() {
    return readRecord(CAPTURE_CANDIDATE_KEY)
      .then(function (cand) {
        if (cand && Date.now() - cand.at > CAPTURE_CANDIDATE_TTL_MS) {
          clearPopupWatch(cand.tabId);
          return clearRecord(CAPTURE_CANDIDATE_KEY);
        }
      })
      .catch(function () {});
  }

  return {
    fresh: fresh,
    submit: submit,
    setIdentifier: setIdentifier,
    confirmLogin: confirmLogin,
    dropCandidate: dropCandidate,
    // 端口读通用记录用（见 background.js 的 readForPort）：local 优先、session 兜底。
    readRecord: readRecord,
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
