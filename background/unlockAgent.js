'use strict';

/*
 * Offscreen unlock agent (a CLASSIC-script bundle: module scripts do not
 * execute inside Chrome offscreen documents 鈥?verified; the legacy clipboard
 * page is a classic script and answers fine).
 *
 * The MV3 service worker cannot parse a KDBX file (no DOMParser, no
 * kdbxweb/argon2 stack), so when the user types the master password into the
 * IN-PAGE dialog the background forwards the unlock to this page.
 *
 * Offscreen documents also have NO chrome.storage and NO chrome.tabs (part of
 * the reduced offscreen API surface 鈥?the first chrome.storage reference used
 * to kill this whole script). The storage shim imported first below installs
 * a message-backed replacement, so the services keep working unchanged.
 *
 * On { m: 'agentUnlock' } this page opens the chosen database with the
 * supplied password, caches the key for the configured auto-lock interval
 * (so every other extension page unlocks silently from then on), writes the
 * entry mirror, and answers with the entry's decrypted username and password.
 * A wrong password answers with { ok: false } so the dialog can stay up and
 * let the user retry.
 *
 * It also serves the clipboard clears (an offscreen page with a document is
 * exactly what the legacy clipboard offscreen.html did): only ONE offscreen
 * document may exist, so one page has to wear both hats.
 */

// MUST come first: it installs the storage shim before any service below
// evaluates (they all read settings through chrome.storage).
import './agentStorageShim.js';
import { Settings } from '$services/settings.js';
import { ProtectedMemory } from '$services/protectedMemory';
import { SecureCacheMemory } from '$services/secureCacheMemory.js';
import { KeepassHeader } from '$services/keepassHeader.js';
import { KeepassReference } from '$services/keepassReference.js';
import { KeepassService } from '$services/keepassService.js';
import { PasswordFileStoreRegistry } from '$services/passwordFileStore.js';
import { WebdavFileManager } from '$services/webdavFileManager.js';
import { LocalFileManager } from '$services/localFileManager.js';

(function () {
  var protectedMemory = new ProtectedMemory();
  var secureCache = new SecureCacheMemory(protectedMemory);
  var settings = new Settings(secureCache);
  var keepassHeader = new KeepassHeader(settings);
  var keepassReference = new KeepassReference();
  var webdavFileManager = new WebdavFileManager(settings);
  var localFileManager = new LocalFileManager(settings);
  var passwordFileStoreRegistry = new PasswordFileStoreRegistry(webdavFileManager, localFileManager);
  var keepassService = new KeepassService(keepassHeader, settings, passwordFileStoreRegistry, keepassReference);

  function decryptField(entries, entryId, field) {
    for (var i = 0; entries && i < entries.length; i++) {
      if (String(entries[i].id) !== String(entryId)) continue;
      try {
        return keepassReference.getFieldValue(entries[i], field, entries) || '';
      } catch (e) {
        return '';
      }
    }
    return '';
  }

  /*
   * `silent` uses the already-remembered master key instead of a typed one.
   * It is the offscreen equivalent of the popup's unlockSilently(): after a
   * service-worker restart the session entry mirror is gone even though the
   * vault is still unlocked, and an inline fill must not ask for a password
   * the user has already given.
   */
  function agentUnlock(password, entryId, silent) {
    var rememberedKey = null;
    return settings
      .getCurrentDatabaseUsage()
      .catch(function () {
        return null;
      })
      .then(function (usage) {
        if (silent) {
          rememberedKey = usage && usage.passwordKey;
          if (!rememberedKey) throw new Error('no-cached-key');
        }
        var keyFile = null;
        if (usage && usage.keyFileName) {
          return settings
            .getKeyFiles()
            .catch(function () {
              return [];
            })
            .then(function (keyFiles) {
              var list = keyFiles || [];
              for (var i = 0; i < list.length; i++) {
                if (list[i].name === usage.keyFileName) {
                  keyFile = list[i];
                  break;
                }
              }
              return keyFile;
            });
        }
        return keyFile;
      })
      .then(function (keyFile) {
        var bufferPromise = keepassService.getChosenDatabaseFile();
        var keyPromise = rememberedKey
          ? Promise.resolve(rememberedKey)
          : keepassService.getMasterKey(bufferPromise, password, keyFile);
        return keyPromise.then(function (key) {
          return keepassService.getDecryptedData(bufferPromise, key).then(function (dec) {
            if (!dec) throw new Error('invalid');
            return { key: key, entries: (dec && dec.entries) || [] };
          });
        });
      })
      .then(function (result) {
        // Cache the key per the auto-lock setting 鈥?the same write the save
        // window does 鈥?so other pages unlock silently until it expires. The
        // setting is only READ here: an unlock must never write the auto-lock
        // setting back (that is what made the advanced setting revert).
        return settings
          .getSetDefaultRememberPeriod()
          .catch(function () {
            return 1;
          })
          .then(function (period) {
            var forever = period === -1 || period === -2;
            var forgetTime = forever ? -1 : Date.now() + 60000 * period;
            return settings
              .cacheMasterPassword(result.key, { forgetTime: forgetTime })
              .catch(function () {})
              .then(function () {
                return { period: period, entries: result.entries };
              });
          });
      })
      .then(function (state) {
        // The entry mirror makes every extension page see the unlocked vault
        // (the in-page icon, the popup, the save window), and it is what
        // flips the toolbar icon off the padlock.
        var fresh = state.entries;
        // saveEntries keeps the session copy slim for Chromium 108's 1 MB
        // quota; the local copy stays complete for the editor and external API.
        return secureCache
          .saveEntries(fresh)
          .catch(function () {})
          .then(function () {
            if (state.period === -1 || state.period === -2) {
              return secureCache.saveEntries(fresh, 'local').catch(function () {});
            }
          })
          .then(function () {
            return {
              username: decryptField(fresh, entryId, 'userName'),
              password: decryptField(fresh, entryId, 'password'),
            };
          });
      });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message) return;

    if (message.m === 'agentUnlock') {
      agentUnlock(String(message.password || ''), message.entryId, !!message.silent)
        .then(function (fields) {
          sendResponse({ ok: true, username: fields.username, password: fields.password });
        })
        .catch(function (err) {
          sendResponse({ ok: false, error: String((err && err.message) || err) });
        });
      return true; // async response
    }

    if (message.m === 'clearClipboard') {
      // Same trick the legacy clipboard page used: an unfocused document
      // cannot use the async Clipboard API, so the deprecated execCommand path
      // writes a single space (an empty selection would be a no-op).
      try {
        var textarea = document.createElement('textarea');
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
      } catch (e) {}
      sendResponse({ ok: true });
      return;
    }
  });

})();