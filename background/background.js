'use strict';

/*
  This page runs as an Background page, not an event

  Be careful using settings.
  Settings can call secureCacheMemory, which in turn can open new ports to this script.
*/

import { ProtectedMemory } from '$services/protectedMemory';
import { Settings } from '$services/settings.js';
import { i18n } from '@/services/i18n';
import { openPopup } from '@/lib/browser.js';
import {
  BADGE_INITIAL_PAINT_DELAY_MS,
  NOTIFICATION_DEFAULT_TTL_MS,
  OTP_COPY_DEDUPE_MS,
  PENDING_FILL_TTL_MS,
} from '@/lib/constants.js';
import {
  CAPTURE_CANDIDATE_KEY,
  CAPTURE_QUEUE_KEY,
  CAPTURE_USERNAME_KEY,
  createCaptureQueue,
} from './captureQueue.js';
import { createBadge } from './badge.js';
import { createForgetStuff } from './forgetStuff.js';
import { matchLevel } from '@/lib/matchLevel.js';
import { setIgnoreExpired } from '@/lib/matchLevel.js';
import { Otp } from '@/lib/otp.js';
import { credentialFrameUrls } from '@/lib/pageUrls.js';
import { ExtAccess } from '$services/extAccess.js';
import { startExtBridge } from './extBridge.js';
import { fitMirror, mirrorBudget } from '$services/mirrorBudget.js';
import {
  MEMORY_LOG_KEY,
  MEMORY_STATE_KEY,
  appendLogEntry,
} from '$services/memoryLog.js';
import { createUsageTracker } from '$services/entryUsage.js';
import { isSlimMirror, slimEntries } from '@/lib/mirrorEntries.js';

function Background(protectedMemory, localMemory, settings) {
  console.log('Background worker registered.');
  var extAccess = new ExtAccess();
  // Assigned below, after the shared helpers exist. Listeners registered here
  // fire later, so their callbacks can use the modules safely.
  var captureQueue = null;
  var badge = null;
  var forgetStuffApi = null;

  // The matching rule reads its switch once at startup and follows later changes,
  // so the badge, the in-page icon, autofill and the shortcut all agree on whether
  // an expired entry is a candidate.
  settings.getSetIgnoreExpired().then(setIgnoreExpired).catch(function () {});
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'local' && changes.ignoreExpired) {
      setIgnoreExpired(changes.ignoreExpired.newValue);
      badge.update();
    }
    /*
     * The session entry mirror and the capture queue are the two facts the
     * toolbar icon shows. Watching them makes the icon follow unlocks, locks
     * and handled captures immediately, no matter which page did the write
     * (popup, save window, unlock agent) — with the global icon/badge this is
     * also what keeps the state correct through a page refresh.
     *
     * The capture queue lives in `storage.local` (it must survive the 1 MB
     * session quota of Chromium 108), so both areas are watched.
     */
    if (
      (area === 'session' || area === 'local') &&
      (changes['secureCache.entries'] || changes[CAPTURE_QUEUE_KEY])
    ) {
      // The local copy is the fallback every matcher reads; drop the memoized
      // list so a lock, an edit or a re-unlock is never served stale.
      if (area === 'local' && changes['secureCache.entries']) fullMirrorCache = null;
      // The session mirror disappearing means locked (or a failed write already
      // recorded as such) — keep the settings gauge honest.
      const mirrorChange = changes['secureCache.entries'];
      if (area === 'session' && mirrorChange && !mirrorChange.newValue && sessionMirrorMode !== 'failed') {
        writeMirrorState({ mode: 'empty', at: Date.now(), bytes: 0, quota: sessionQuotaBytes() });
      }
      badge.update();
    }
  });
  chrome.runtime.onInstalled.addListener(settings.upgrade);

  /*
   * ---- 内存管理（会话镜像预算 / 淘汰 / 日志） --------------------------
   *
   * Chromium 112 之前 storage.session 只有 1 MB。镜像写不进去时旧值还留在键
   * 里，读到的是过期数据；现在改成：写之前按预算裁，写失败就删键回落到
   * storage.local 的完整副本，并把每次决策记到内存管理日志里（设置页可见）。
   */
  const usageTracker = createUsageTracker({ storage: chrome.storage.local });

  let memoryLogChain = Promise.resolve();

  /*
   * 上一次写会话镜像时的模式：
   *   full     —— 整份镜像都在 session 里，匹配直接用它
   *   trimmed  —— 只留了装得下的部分，匹配改读 local 的完整副本
   *   compact  —— 精简模式（条目很多或配额很小）
   *   failed   —— 写失败、已删键，读 local
   */
  let sessionMirrorMode = 'unknown';

  /* local 完整副本的内存缓存：精简/回落时匹配要读它，避免每次更新徽章都解密整库。 */
  let fullMirrorCache = null;

  // SW 重启后策略从 local 恢复，否则第一屏会拿裁剪过的镜像去匹配。
  try {
    chrome.storage.local.get(MEMORY_STATE_KEY, function (items) {
      const state = items && items[MEMORY_STATE_KEY];
      if (state && state.mode) sessionMirrorMode = state.mode;
    });
  } catch (e) {}

  function sessionQuotaBytes() {
    try {
      const session = chrome.storage && chrome.storage.session;
      return Number(session && session.QUOTA_BYTES) || 0;
    } catch (e) {
      return 0;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  /*
   * 日志与状态都写 storage.local：不含凭据，设置页直接读，service worker
   * 回收后仍然在。写入串行化，避免并发读改写丢条目。
   */
  function logMemory(level, code, data) {
    const entry = { at: Date.now(), level: level, code: code, data: data || [] };
    memoryLogChain = memoryLogChain
      .then(function () {
        return new Promise(function (resolve) {
          chrome.storage.local.get(MEMORY_LOG_KEY, function (items) {
            void chrome.runtime.lastError;
            const list = appendLogEntry((items && items[MEMORY_LOG_KEY]) || [], entry);
            const value = {};
            value[MEMORY_LOG_KEY] = list;
            chrome.storage.local.set(value, function () {
              void chrome.runtime.lastError;
              resolve();
            });
          });
        });
      })
      .catch(function () {});
    return memoryLogChain;
  }

  function writeMirrorState(state) {
    if (state && state.mode) sessionMirrorMode = state.mode;
    const value = {};
    value[MEMORY_STATE_KEY] = state;
    try {
      chrome.storage.local.set(value);
    } catch (e) {}
  }

  function readLocalEntries() {
    if (fullMirrorCache) return Promise.resolve(fullMirrorCache);
    return localMemory
      .getData('secureCache.entries')
      .then(function (raw) {
        const entries = typeof raw === 'string' ? localMemory.deserialize(raw) : raw;
        if (Array.isArray(entries) && entries.length) {
          fullMirrorCache = entries;
          return entries;
        }
        return null;
      })
      .catch(function () {
        return null;
      });
  }

  function readSessionEntries() {
    return protectedMemory
      .getData('secureCache.entries')
      .then(function (raw) {
        const entries = typeof raw === 'string' ? protectedMemory.deserialize(raw) : raw;
        return Array.isArray(entries) && entries.length ? entries : null;
      })
      .catch(function () {
        return null;
      });
  }

  /*
   * 是否处于解锁状态。镜像可能因为配额写不进去，所以不能拿“镜像存在”当唯一
   * 依据：缓存的主密码在（session，或「永不锁定」时的 local）就是解锁。反过来，
   * local 里的镜像在锁定时也留着（给页面内账号列表用），只看 local 会把锁定
   * 误判成解锁。
   */
  function vaultUnlocked() {
    return settings
      .getCurrentMasterPasswordCacheKey()
      .then(function (key) {
        if (!key) return false;
        return protectedMemory.getData(key).then(function (pw) {
          if (pw !== undefined && pw !== null) return true;
          return localMemory.getData(key).then(function (localPw) {
            return localPw !== undefined && localPw !== null;
          });
        });
      })
      .catch(function () {
        return false;
      });
  }

  /*
   * 按预算写会话镜像：先瘦身（notes / 自定义字段不参与匹配），再淘汰，最后落盘。
   * 三条路径共用：端口写入（saveSessionMirror）、缺失重填、「永不锁定」启动恢复。
   */
  function writeFittedMirror(entries, options) {
    const opts = options || {};
    const slim = isSlimMirror(entries) ? entries : slimEntries(entries);
    return usageTracker.snapshot().then(function (usage) {
      const fitted = fitMirror(slim, {
        budgetBytes: mirrorBudget(sessionQuotaBytes()),
        usage: usage,
      });
      return protectedMemory.setData('secureCache.entries', fitted.entries).then(function () {
        writeMirrorState({
          mode: fitted.mode,
          at: Date.now(),
          entries: fitted.originalCount,
          kept: fitted.keptCount,
          bytes: fitted.bytes,
          budget: fitted.budgetBytes,
          quota: sessionQuotaBytes(),
          recovered: opts.recovered === true,
        });
        if (opts.silent === true) {
          // 调用方自己记日志（需要写完之后才知道的条数）。
        } else if (fitted.mode !== 'full') {
          logMemory(
            fitted.mode === 'compact'
              ? 'Session mirror is in compact mode: {0} of {1} entries kept ({2} of {3}).'
              : 'Session mirror trimmed to fit: {0} of {1} entries kept ({2} of {3}).',
            [
              String(fitted.keptCount),
              String(fitted.originalCount),
              formatBytes(fitted.bytes),
              formatBytes(fitted.budgetBytes),
            ]
          );
        }
        badge.update();
        return fitted;
      });
    });
  }

  /* 会话镜像缺失时，从 local 的完整副本重填一份（按预算裁剪过）。 */
  let refillInFlight = false;
  let lastRefillAt = 0;

  function refillSessionMirror(entries) {
    const now = Date.now();
    /*
     * 重填失败会删键，删键又触发一次“镜像缺失” → 重填，没有闸门就是死循环。
     * 一分钟内只重填一次：配额真的不够时，读 local 一样能工作，只是慢一点。
     */
    if (refillInFlight || now - lastRefillAt < 60 * 1000) return Promise.resolve();
    refillInFlight = true;
    lastRefillAt = now;
    return writeFittedMirror(entries, { recovered: true, silent: true })
      .then(function (fitted) {
        if (!fitted) return;
        logMemory('info', 'Session mirror restored from the local copy ({0} of {1} entries).', [
          String(fitted.keptCount),
          String(fitted.originalCount),
        ]);
      })
      .catch(function (e) {
        const reason = (e && e.message) || 'unknown error';
        console.warn('[mirror] refill failed:', reason);
        writeMirrorState({
          mode: 'failed',
          at: Date.now(),
          bytes: 0,
          budget: mirrorBudget(sessionQuotaBytes()),
          quota: sessionQuotaBytes(),
          reason: reason,
          previousMode: 'refill',
        });
        logMemory('warn', 'Session mirror could not be rebuilt ({0}); matching reads the local copy.', [reason]);
      })
      .then(function () {
        refillInFlight = false;
      });
  }

  /*
   * 匹配用的条目：会话镜像优先；缺失时（配额失败 / 浏览器重启 / 正在重写）
   * 回落到 local，但只在真正解锁时回落。
   *
   * 镜像被裁剪过时也读 local：会话里少了谁就填不出谁，而 local 一直是完整的。
   */
  function readMirrorEntries() {
    const trimmed = sessionMirrorMode === 'trimmed' || sessionMirrorMode === 'compact';
    return readSessionEntries().then(function (entries) {
      if (entries && !trimmed) return entries;
      if (entries && trimmed) {
        return readLocalEntries().then(function (full) {
          return full || entries;
        });
      }
      return vaultUnlocked().then(function (unlocked) {
        if (!unlocked) return null;
        return readLocalEntries().then(function (local) {
          if (!local) return null;
          refillSessionMirror(local);
          return local;
        });
      });
    });
  }

  /*
   * 会话镜像的唯一写入口。value 是已序列化的 base64（端口上传来的原样数据），
   * 所以能用它的长度直接判断是否超预算；只有超了才反序列化去裁剪。
   */
  function saveSessionMirror(serializedValue) {
    const quota = sessionQuotaBytes();
    const budget = mirrorBudget(quota);
    const storedBytes = typeof serializedValue === 'string' ? serializedValue.length : 0;
    const jsonBytes = Math.floor((storedBytes * 3) / 4);

    if (storedBytes && jsonBytes <= budget) {
      return protectedMemory
        .setData('secureCache.entries', serializedValue === undefined ? [] : serializedValue)
        .then(function () {
          writeMirrorState({
            mode: 'full',
            at: Date.now(),
            entries: null,
            kept: null,
            bytes: jsonBytes,
            budget: budget,
            quota: quota,
          });
          badge.update();
        })
        .catch(function (err) {
          onMirrorWriteFailed(err, storedBytes, budget, quota, 'full');
        });
    }

    let entries = null;
    try {
      entries = protectedMemory.deserialize(serializedValue);
    } catch (e) {
      entries = null;
    }
    if (!Array.isArray(entries)) {
      // 解不开就按原样写，交给下面的失败处理。
      return protectedMemory.setData('secureCache.entries', serializedValue).catch(function (err) {
        onMirrorWriteFailed(err, storedBytes, budget, quota, 'unknown');
      });
    }

    return writeFittedMirror(entries).catch(function (err) {
      onMirrorWriteFailed(err, storedBytes, budget, quota, 'trimmed');
    });
  }

  /*
   * 写失败（配额被别的东西占满、浏览器限制等）。必须删掉会话里的旧值：留着
   * 的话读到的是一份“看起来最新其实过期”的镜像，去重会据此静默。
   */
  function onMirrorWriteFailed(err, storedBytes, budget, quota, mode) {
    const reason = (err && err.message) || 'unknown error';
    console.warn('[mirror] session write failed:', reason);
    // 先记为 failed 再删键：删键会触发 onChanged，那里会把“键没了”理解成锁定，
    // 顺序反了就会把失败写成 empty。
    writeMirrorState({
      mode: 'failed',
      at: Date.now(),
      entries: null,
      kept: 0,
      bytes: storedBytes,
      budget: budget,
      quota: quota,
      reason: reason,
      previousMode: mode,
    });
    logMemory('error', 'Session mirror write failed ({0}); cleared the session copy and switched reads to the local mirror.', [
      reason,
    ]);
    return protectedMemory
      .clearData('secureCache.entries')
      .catch(function () {})
      .then(function () {
        badge.update();
      });
  }


  /*
   * 端口上的通用读。捕获记录现在主要存在 storage.local（Chrome 108 的 session
   * 只有 1 MB），但升级前可能还留在 session，所以这类键两边都查；保存窗口和
   * 待保存列表不需要知道记录落在哪个域。
   */
  function readForPort(msg) {
    if (msg.storageType === 'local') return localMemory.getData(msg.key);
    if (
      captureQueue &&
      (msg.key === CAPTURE_CANDIDATE_KEY ||
        msg.key === CAPTURE_QUEUE_KEY ||
        msg.key === CAPTURE_USERNAME_KEY)
    ) {
      return captureQueue.readRecord(msg.key);
    }
    return protectedMemory.getData(msg.key);
  }

  //keep saved state for the popup for as long as we are alive (not long):
  chrome.runtime.onConnect.addListener(function (port) {
    //communicate state on this pipe.  each named port gets its own state.
    port.onMessage.addListener(function (msg) {
      if (!msg) return;
      switch (msg.action) {
        case 'clear':
          var cleared = (msg.storageType === 'local' ? localMemory : protectedMemory).clearData(msg.key);
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            writeMirrorState({ mode: 'empty', at: Date.now(), bytes: 0, quota: sessionQuotaBytes() });
            Promise.resolve(cleared).then(function () { badge.update(); }).catch(function () {});
          }
          break;
        case 'save':
          if (msg.key === 'secureCache.entries' && msg.storageType !== 'local') {
            // 会话镜像走预算/淘汰/失败回落，见 saveSessionMirror()。
            saveSessionMirror(msg.value);
            break;
          }
          (msg.storageType === 'local' ? localMemory : protectedMemory).setData(msg.key, msg.value);
          break;
        case 'get':
          readForPort(msg).then(function (value) {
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
          forgetStuffApi.forgetStuff();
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
              if (last && last.code === code && now - last.at < OTP_COPY_DEDUPE_MS) return;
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
    const expire = typeof expireSeconds !== 'undefined' ? expireSeconds * 1000 : NOTIFICATION_DEFAULT_TTL_MS;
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
     * Login capture. The queue module owns the encrypted records, the prompt
     * window and all five message names; this is only the router.
     */
    /*
     * A fresh document reported itself with no password field on it. That is
     * the confirmation for logins that render their result at the SAME url
     * (classic POST): the background cannot tell those from a refresh by URL,
     * and the content script that watched the form died with the old document.
     */
    if (message.m == 'capturePageReady') {
      var readyTab = sender && sender.tab;
      if (readyTab) {
        // Remember it: the captureSubmit of the page that just died can still
        // be in flight, and the candidate would otherwise be stranded.
        recentPageReady[readyTab.id] = { url: message.url, at: Date.now() };
        captureQueue.confirmLogin(readyTab.id, message.url, 'page-ready');
      }
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureIdentifier') {
      // Account step of a two-step login: remembered, never prompted.
      if (sender && sender.tab) captureQueue.setIdentifier(message, sender);
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureSubmit') {
      captureQueue.submit(message, sender).then(function () {
        // The form navigation can commit before this message is handled.
        // Replay the recent navigation so the candidate is not stranded.
        var tabId = sender && sender.tab && sender.tab.id;
        var nav = recentLoginNavigation[tabId];
        if (nav && Date.now() - nav.at < 3000) {
          captureQueue.confirmLogin(tabId, nav.url, 'navigation');
        }
        var ready = recentPageReady[tabId];
        if (ready && Date.now() - ready.at < 3000) {
          captureQueue.confirmLogin(tabId, ready.url, 'page-ready');
        }
      });
      sendResponse({ ok: true });
      return;
    }
    // The page confirms a login only after it has really succeeded: URL change,
    // SPA form gone, or a pagehide on a navigation the background can verify.
    if (message.m == 'captureSuccess') {
      var successTab = sender && sender.tab;
      if (successTab) {
        captureQueue.confirmLogin(successTab.id, message.url, message.reason, message);
      }
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureFailure') {
      var failedTab = sender && sender.tab;
      if (failedTab) captureQueue.dropCandidate(failedTab.id);
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureConfirm') {
      captureQueue.confirm(message);
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureCancel') {
      captureQueue.cancel(message);
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureRemove') {
      captureQueue.remove(message);
      sendResponse({ ok: true });
      return;
    }
    if (message.m == 'captureGetItem') {
      captureQueue.getItem(message).then(function (result) {
        sendResponse(result);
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
            if (!pending || !pending.entryId || Date.now() - pending.at > PENDING_FILL_TTL_MS) {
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
      badge.lockOnAllTabs();
      badge.update();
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
            /*
             * No offscreen documents here (Firefox MV2, Chromium < 109). The
             * popup window carries the unlock instead: it holds the deferred
             * fill record, so typing the master password there finishes the
             * job. action.openPopup() is the modern equivalent but only
             * exists from Chromium 127, which is why it is the second try.
             */
            openUnlockWindow()
              .catch(function () {
                try {
                  openPopup();
                } catch (e) {}
              })
              .then(function () {
                sendResponse({ ok: false, error: reason });
              });
            return;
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
          // getData() already decrypts and deserializes; running deserialize
          // again on the array returned undefined, so the locked account list
          // was always empty. Accept the array, keep the string fallback.
          var entries = Array.isArray(raw) ? raw : raw ? localMemory.deserialize(raw) : null;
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
              showPassword: i18n.t('Show password'),
              hidePassword: i18n.t('Hide password'),
              unlockNoDatabase: i18n.t('No database is configured. Choose one in the extension first.'),
              unlockGenericError: i18n.t('Could not unlock here. Try again from the extension popup.'),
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
        /*
         * No offscreen document means the in-page dialog can never finish the
         * unlock (Chromium < 109, Firefox MV2). Asking for the master password
         * in the page and then failing is what made this look like a broken
         * fill on those browsers, so go straight to the popup window: it
         * unlocks with the same master password and fills from there.
         */
        if (!offscreenSupported()) {
          return protectedMemory
            .setData('pendingFill', {
              tabId: tab.id,
              entryId: entry.id,
              url: pageUrls[0] || '',
              at: Date.now(),
            })
            .catch(function () {})
            .then(function () {
              return performAutofill(tab.id, userName, '', true);
            })
            .then(function () {
              return openUnlockWindow().catch(function () {
                try {
                  openPopup();
                } catch (e) {}
              });
            })
            .then(function () {
              sendResponse({ ok: true });
            });
        }
        /*
         * The session mirror can be gone while the vault is still unlocked
         * (service-worker restart, tab wake-up after a long idle). Before
         * asking for a password the user already gave, try the remembered
         * key — the same silent unlock the popup uses. The offscreen agent
         * owns that path; no password ever crosses the content-script boundary.
         */
        return settings
          .getCurrentDatabaseUsage()
          .then(function (usage) {
            return usage && usage.passwordKey ? silentUnlockAndFill(tab, entry, userName) : false;
          })
          .catch(function () {
            return false;
          })
          .then(function (unlocked) {
            if (unlocked) {
              sendResponse({ ok: true });
              return;
            }
            // Truly locked: the username fills right away, the password waits
            // for the master password asked for by the in-page dialog.
            return protectedMemory
              .setData('pendingFill', {
                tabId: tab.id,
                entryId: entry.id,
                url: pageUrls[0] || '',
                at: Date.now(),
              })
              .catch(function () {})
              .then(function () {
                return performAutofill(tab.id, userName, '', true);
              })
              .then(function () {
                sendResponse({ ok: true, lockedOnly: true });
              });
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

  /*
   * Restore the unlocked state from the remembered master key and fill in one
   * step. Returns false whenever the key is absent or the agent cannot help,
   * so the caller can fall back to the in-page password prompt.
   */
  function silentUnlockAndFill(tab, entry, fallbackUser) {
    return ensureUnlockAgent()
      .then(function () {
        return chrome.runtime.sendMessage({ m: 'agentUnlock', silent: true, entryId: entry.id });
      })
      .then(function (res) {
        if (!res || !res.ok) return false;
        protectedMemory.clearData('pendingFill').catch(function () {});
        return performAutofill(
          tab.id,
          res.username || fallbackUser || '',
          res.password || '',
          true
        ).then(function () {
          return true;
        });
      })
      .catch(function () {
        return false;
      });
  }

  if (message.m == 'autofill') {
      // 用过的条目在镜像淘汰时优先保留（services/mirrorBudget.js）。
      usageTracker.touch(message.id);
      performAutofill(message.tabId, message.u, message.p);
    }
  if (message.m == 'entryUsed') {
      usageTracker.touch(message.id);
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

  // Extracted subsystems. Function declarations below are hoisted, so the
  // callbacks they receive are available even though they appear later.
  captureQueue = createCaptureQueue({
    protectedMemory: protectedMemory,
    // 待保存登录改存 storage.local：Chrome 108 的 session 只有 1 MB，写满后
    // 候选写不进去，登录就再也不会弹保存提示。
    captureMemory: localMemory,
    resolveEntries: readMirrorEntries,
    onMemoryEvent: logMemory,
    settings: settings,
    openPopup: openPopup,
    pushNotification: pushNotification,
    decrypt: decryptProtectedField,
    updateBadge: function () {
      badge.update();
    },
    i18n: i18n,
  });
  badge = createBadge({
    captureQueueFresh: captureQueue.fresh,
    unlockedEntries: unlockedEntries,
    entriesForPage: entriesForPage,
    pageUrlsForTab: pageUrlsForTab,
  });
  forgetStuffApi = createForgetStuff({
    protectedMemory: protectedMemory,
    localMemory: localMemory,
    // 「永不锁定」启动时要把 local 的完整副本写回 session；走同一个预算入口，
    // 否则 1 MB 配额下这步会整份失败。
    saveMirror: writeFittedMirror,
    settings: settings,
    captureQueue: captureQueue,
    lockBadgeOnAllTabs: badge.lockOnAllTabs,
    pushNotification: pushNotification,
    updateBadge: badge.update,
    isUnlockAgentCreated: function () {
      return unlockAgentCreated;
    },
    i18n: i18n,
  });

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
  //
  // The session copy can be missing for reasons that are NOT a lock (Chromium
  // 108's 1 MB quota, a browser restart with "never lock"); readMirrorEntries
  // checks the cached master key before falling back to the local copy.
  function unlockedEntries() {
    return readMirrorEntries();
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

  // Trigger immediately on service worker wake-up.
  forgetStuffApi.forgetStuff();
  // Brief delay for storage to be ready before the first badge paint.
  setTimeout(function () {
    badge.update();
  }, BADGE_INITIAL_PAINT_DELAY_MS);

  // A closed tab takes its candidate with it, so another tab's navigation can
  // never resurrect a prompt for a page that no longer exists.
  chrome.tabs.onRemoved.addListener(function (tabId) {
    captureQueue.onTabRemoved(tabId);
  });

  /*
   * A full navigation destroys the content script before it can report
   * success. The browser's own navigation events are the authoritative
   * confirmation: a candidate is only promoted when the tab actually leaves
   * the login URL. Same-URL navigations (a refresh, a POST back to /login)
   * are ignored; the SPA case is confirmed by the page itself.
   */
  var recentLoginNavigation = {};
  /*
   * Same replay idea for the fresh-document hint: the new page can announce
   * itself before the submitting page's captureSubmit has been stored.
   */
  var recentPageReady = {};
  function onLoginNavigation(details) {
    if (!details || typeof details.tabId !== 'number') return;
    // Only the tab's own document confirms a login. A login widget reloading
    // its own iframe (smzdm.com's modal re-runs a captcha this way) is not a
    // success, and it used to open a save window for a login that failed.
    if (typeof details.frameId === 'number' && details.frameId !== 0) return;
    recentLoginNavigation[details.tabId] = { url: details.url, at: Date.now() };
    captureQueue.confirmLogin(details.tabId, details.url, 'navigation');
  }
  if (chrome.webNavigation && chrome.webNavigation.onCommitted) {
    chrome.webNavigation.onCommitted.addListener(onLoginNavigation);
  }
  if (chrome.webNavigation && chrome.webNavigation.onHistoryStateUpdated) {
    chrome.webNavigation.onHistoryStateUpdated.addListener(onLoginNavigation);
  }

  /*
   * The offscreen unlock agent: a real extension page that can parse kdbx
   * (DOM + wasm), which the service worker cannot. Created on the first
   * in-page unlock request and kept alive afterwards; it also serves the
   * clipboard clears (see forgetStuff.js).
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

  // Offscreen documents arrived in Chromium 109 (Firefox MV2 has none either),
  // so this is a capability test, not a browser test.
  function offscreenSupported() {
    return !!(typeof chrome === 'object' && chrome.offscreen && chrome.offscreen.createDocument);
  }

  /*
   * Browsers built on Chromium 102-108 have no offscreen document AND no
   * action.openPopup() (127+), so the old fallback opened nothing: the in-page
   * dialog closed and the fill disappeared without a trace. The popup page
   * parses kdbx on its own and finishes the deferred fill (consumePendingFill),
   * so opening it as a real window works where both of those are missing.
   */
  function openUnlockWindow() {
    if (!chrome.windows || typeof chrome.windows.create !== 'function') {
      return Promise.reject(new Error('unlock-window-unsupported'));
    }
    return new Promise(function (resolve, reject) {
      chrome.windows.create(
        {
          // The page detects this flag and resizes its own window to the
          // rendered content. A fixed 430x660 window looked oversized on the
          // short unlock form and still grew scrollbars on longer forms.
          url: chrome.runtime.getURL('dist/popup.html?unlockWindow=1'),
          type: 'popup',
          width: 430,
          height: 660,
        },
        function (win) {
          var err = chrome.runtime.lastError;
          if (err || !win) {
            reject(new Error((err && err.message) || 'unlock-window-failed'));
            return;
          }
          resolve(win);
        }
      );
    });
  }

  function ensureUnlockAgent() {
    if (!offscreenSupported()) {
      // Firefox (MV2) and Chromium before 109: the in-page dialog falls back to
      // opening the extension UI for the unlock.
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

  // The local-AI bridge: the extension dials out to the MCP bridge's loopback
  // WebSocket and serves the read-only protocol on it. Off unless the user
  // switches it on in the External Access settings.
  startExtBridge({
    extAccess: extAccess,
    getEntries: function () {
      /*
       * The session mirror is slimmed (1 MB quota before Chromium 112), so
       * `notes` and custom fields only exist in the local copy. Unlocking is
       * still decided by the session hit alone: local holds entries precisely
       * while the vault is LOCKED (it feeds the in-page account list), so
       * reading it unconditionally would report a locked vault as unlocked.
       */
      return unlockedEntries().then(function (sessionEntries) {
        if (!sessionEntries) return null;
        return localMemory
          .getData('secureCache.entries')
          .then(function (raw) {
            var full = Array.isArray(raw) ? raw : raw ? localMemory.deserialize(raw) : null;
            return Array.isArray(full) && full.length ? full : sessionEntries;
          })
          .catch(function () {
            return sessionEntries;
          });
      });
    },
    decrypt: decryptProtectedField,
    version: chrome.runtime.getManifest().version,
  });
}

const settings = new Settings();
const protectedMemory = new ProtectedMemory('session');
const localMemory = new ProtectedMemory('local');

Background(protectedMemory, localMemory, settings);
