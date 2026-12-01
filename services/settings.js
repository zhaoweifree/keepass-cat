import * as Base64 from 'base64-arraybuffer';
import { ChromePromiseApi } from '@/lib/chrome-api-promise.js';
import { toRaw } from 'vue';
const chromePromise = ChromePromiseApi();

function Settings(secureCache) {
  'use strict';

  var exports = {};

  // upgrade old settings.  Called on install.
  exports.upgrade = function () {
    // Patch https://subdavis.com/blog/jekyll/update/2017/01/02/ckp-security-flaw.html
    exports.getSetDatabaseUsages().then((usages) => {
      let keys = Object.keys(usages);
      keys.forEach((k) => {
        if (usages[k]['passwordKey'] !== undefined) chrome.storage.local.clear();
      });
    });
  };

  exports.getKeyFiles = function () {
    return chromePromise.storage.local.get(['keyFiles']).then(function (items) {
      return items.keyFiles || [];
    });
  };

  exports.deleteKeyFile = function (name) {
    return exports.getKeyFiles().then(function (keyFiles) {
      keyFiles.forEach(function (keyFile, index) {
        if (keyFile.name === name) {
          keyFiles.splice(index, 1);
        }
      });

      return chromePromise.storage.local.set({
        keyFiles: keyFiles,
      });
    });
  };

  exports.addKeyFile = function (name, key) {
    return exports.getKeyFiles().then(function (keyFiles) {
      var matches = keyFiles.filter(function (keyFile) {
        return keyFile.name === name;
      });

      var encodedKey = Base64.encode(key);
      if (matches.length) {
        //update
        matches[0].encodedKey = encodedKey;
      } else {
        //insert
        keyFiles.push({
          name: name,
          encodedKey: encodedKey,
        });
      }

      return chromePromise.storage.local.set({
        keyFiles: keyFiles,
      });
    });
  };

  exports.saveCurrentDatabaseChoice = function (passwordFile, provider) {
    let shallowCopy = function (obj) {
      let clone = {};
      clone.prototype = obj.prototype;
      Object.keys(obj).forEach((property) => {
        clone[property] = obj[property];
      });
      return clone;
    };
    let passwordFileClone = shallowCopy(passwordFile);
    passwordFileClone.data = undefined; //don't save the data with the choice

    return chromePromise.storage.local.set({
      selectedDatabase: {
        passwordFile: passwordFileClone,
        providerKey: provider.key,
      },
    });
  };

  exports.getCurrentDatabaseChoice = function () {
    return chromePromise.storage.local.get(['selectedDatabase']).then(function (items) {
      if (items.selectedDatabase) {
        return items.selectedDatabase;
      } else {
        return null;
      }
    });
  };

  /*
   * The identity a database's cached secrets are stored under.
   *
   * A provider may hand back a stable `cacheId` with the choice (the local-file
   * provider uses the handle id) so that renaming a file keeps its remembered
   * master password. Everything written by older builds has no cacheId and keeps
   * using the title, which is why the fallback must stay.
   */
  exports.getDatabaseCacheKey = function (choice) {
    if (!choice || !choice.passwordFile) return null;
    var passwordFile = choice.passwordFile;
    return (passwordFile.cacheId || passwordFile.title) + '__' + choice.providerKey;
  };

  /*
   * Drops every secret cached for one database: the remembered master password
   * (session and persistent), the decrypted entry cache and the "remember for"
   * timer. Used when a provider is switched off, and when the local-file provider
   * removes one of its files.
   */
  exports.forgetDatabaseSecrets = function (choice) {
    var key = exports.getDatabaseCacheKey(choice);
    if (!key) return Promise.resolve(false);
    key += '.password';
    return Promise.all([
      secureCache.clear(key),
      secureCache.clear(key, 'local'),
      secureCache.clear('secureCache.entries'),
      secureCache.clear('secureCache.entries', 'local'),
      exports.clearForgetTimes([key]),
    ]).then(
      function () {
        return true;
      },
      function () {
        return true;
      }
    );
  };

  exports.disableDatabaseProvider = function (provider) {
    return chromePromise.storage.local.get(['selectedDatabase']).then((items) => {
      const selected = items.selectedDatabase;
      if (!selected || selected.providerKey !== provider.key) return Promise.resolve(false);
      /*
       * Switching a provider off has to forget its secrets, not just the selection.
       * Leaving the cached master password (the "remember forever" entry in the local
       * store) and the cached entries behind meant that turning the provider back on
       * unlocked the database again without asking for the password. Same for WebDAV.
       */
      return exports
        .forgetDatabaseSecrets(selected)
        .then(() => chromePromise.storage.local.remove('selectedDatabase'))
        .then(() => true);
    });
  };

  exports.getCurrentMasterPasswordCacheKey = function () {
    return exports.getCurrentDatabaseChoice().then((info) => {
      if (info !== null) return exports.getDatabaseCacheKey(info) + '.password';
      return null;
    });
  };

  exports.cacheMasterPassword = function (pw, args) {
    return exports.getCurrentMasterPasswordCacheKey().then((key) => {
      let forgetTime = args['forgetTime'];
      let savePromise;
      if (forgetTime === -1) {
        // "Never lock": the key must survive a browser restart, so it lives in
        // local storage; the session copy lets every extension page read it
        // right away without waiting for the forgetStuff restore sweep.
        savePromise = secureCache
          .save(key, pw)
          .then(() => secureCache.save(key, pw, 'local'));
      } else {
        // Timed: clear any old forever password from local
        savePromise = secureCache.clear(key, 'local').then(() => {
          return secureCache.save(key, pw);
        });
      }
      return savePromise.then(() => {
        return exports.setForgetTime(key, forgetTime).then((result) => {
          /*
           * Lock exactly at the deadline. The periodic sweep only ticks once a
           * minute, so a one-minute setting could stay unlocked for nearly two
           * and an eight-hour one drifted as well. The sweep still runs (it is
           * what locks if this alarm is missed, e.g. the browser was closed),
           * this one-shot just removes the granularity.
           */
          if (typeof chrome === 'undefined' || !chrome.alarms) return result;
          try {
            if (forgetTime > 0) {
              chrome.alarms.create('lockVaultAt', { when: forgetTime });
            } else {
              chrome.alarms.clear('lockVaultAt');
            }
          } catch (e) {
            // An alarm failure must never fail the unlock itself.
            console.warn('[cacheMasterPassword] lock alarm failed:', e);
          }
          return result;
        });
      });
    });
  };

  /*
   * Applies a new auto-lock period to the key that is ALREADY cached.
   *
   * Changing the setting only rewrote the stored period, so a vault unlocked
   * with "8 hours" kept its 8-hour deadline after the user picked "5 minutes"
   * (and a "never lock" key kept -1 forever after switching to a timed value).
   * The new period has to take effect on the live key, not just the next unlock.
   */
  exports.rearmAutoLock = function (period) {
    if (!secureCache || typeof secureCache.get !== 'function') return Promise.resolve();
    return exports
      .getCurrentMasterPasswordCacheKey()
      .then((key) => {
        if (!key) return;
        return secureCache.get(key).then((pw) => {
          if (pw === undefined || pw === null) return;
          if (period === -1 || period === -2) {
            // Never lock: keep a persistent copy so a browser restart keeps it.
            return secureCache
              .save(key, pw, 'local')
              .then(() => exports.setForgetTime(key, -1))
              .then(() => {
                if (chrome.alarms) chrome.alarms.clear('lockVaultAt');
              });
          }
          const forgetTime = Date.now() + Math.max(1, period) * 60000;
          return secureCache
            .clear(key, 'local')
            .then(() => exports.setForgetTime(key, forgetTime))
            .then(() => {
              if (chrome.alarms) chrome.alarms.create('lockVaultAt', { when: forgetTime });
            });
        });
      })
      .catch((e) => {
        console.warn('[rearmAutoLock] failed:', e);
      });
  };

  /*
   * Sets a time to forget something
   */
  exports.setForgetTime = function (key, time) {
    var storageKey = 'forgetTimes';
    return chromePromise.storage.local.get(storageKey).then(function (items) {
      var forgetTimes = {};
      if (items[storageKey]) {
        forgetTimes = items[storageKey];
      }
      // only set if not exists...  This prevents us from resetting the clock every unlock...
      if (!(key in forgetTimes) || time !== forgetTimes[key]) forgetTimes[key] = time;

      return chromePromise.storage.local.set({
        forgetTimes: forgetTimes,
      });
    });
  };

  exports.getAllForgetTimes = function () {
    var storageKey = 'forgetTimes';
    return chromePromise.storage.local.get(storageKey).then(function (items) {
      var forgetTimes = {};
      if (items[storageKey]) {
        forgetTimes = items[storageKey];
      }

      return forgetTimes;
    });
  };

  exports.clearForgetTimes = function (keysArray) {
    var storageKey = 'forgetTimes';
    return chromePromise.storage.local.get(storageKey).then(function (items) {
      var forgetTimes = {};
      if (items[storageKey]) {
        forgetTimes = items[storageKey];
      }
      keysArray.forEach(function (key) {
        if (forgetTimes[key]) delete forgetTimes[key];
      });

      return chromePromise.storage.local.set({
        forgetTimes: forgetTimes,
      });
    });
  };

  /**
   * Saves information about how the database was opened, so we can optimize the
   * UI next time by hiding the irrelevant options and remembering the keyfile
   */
  exports.saveCurrentDatabaseUsage = function (usage) {
    return exports.getCurrentDatabaseChoice().then(function (info) {
      return exports.getSetDatabaseUsages().then(function (usages) {
        var key = exports.getDatabaseCacheKey(info);
        usages[key] = usage;

        return exports.getSetDatabaseUsages(usages);
      });
    });
  };

  /**
   * Retrieves information about how the database was opened, so we can optimize the
   * UI by hiding the irrelevant options and remembering the keyfile
   */
  exports.getCurrentDatabaseUsage = function () {
    return exports.getCurrentDatabaseChoice().then(function (info) {
      return exports.getSetDatabaseUsages().then(function (usages) {
        var key = exports.getDatabaseCacheKey(info);
        var usage = usages[key] || {};

        return secureCache.get(key + '.password').then(function (value) {
          if (value !== undefined) {
            usage['passwordKey'] = value;
            return usage;
          }
          // Try local storage for forever passwords
          return secureCache.get(key + '.password', 'local').then(function (localValue) {
            usage['passwordKey'] = localValue;
            return usage;
          });
        });
      });
    });
  };

  let keyGetSetter = function (key, val, defaultval, value_type) {
    let update_obj = {};
    update_obj[key] = toRaw(val);
    if (val !== undefined && (typeof val === value_type || val === null)) {
      console.info('Setting ' + key + ' to ', val);
      return chromePromise.storage.local.set(update_obj).then(() => val);
    } else
      return chromePromise.storage.local.get(key).then((oldval) => {
        if (oldval[key] !== undefined) if (typeof oldval[key] === value_type) return oldval[key];
        return defaultval;
      });
  };

  // Seconds: the options are 15 s / 30 s / 1 min / 3 min / 5 min / 10 min.
  const CLIPBOARD_EXPIRE_OPTIONS = [15, 30, 60, 180, 300, 600];
  const CLIPBOARD_EXPIRE_DEFAULT = 15;

  // A value the dropdown cannot show would leave it blank, so anything else is
  // pulled to the closest option (ties go to the shorter, safer interval).
  function snapClipboardInterval(seconds) {
    if (!(seconds > 0)) return CLIPBOARD_EXPIRE_DEFAULT;
    if (CLIPBOARD_EXPIRE_OPTIONS.indexOf(seconds) !== -1) return seconds;
    return CLIPBOARD_EXPIRE_OPTIONS.reduce((best, option) => {
      const distance = Math.abs(option - seconds);
      const bestDistance = Math.abs(best - seconds);
      if (distance < bestDistance) return option;
      return best;
    });
  }

  // Older builds stored the interval in minutes (1, 2, 3, 5, 8). A stored value
  // below the shortest option can only be such a value, so it is converted once
  // and written back; without this a stored "2" would mean two seconds.
  exports.getSetClipboardExpireInterval = function (interval) {
    if (interval !== undefined) {
      return keyGetSetter('expireInterval', snapClipboardInterval(interval), CLIPBOARD_EXPIRE_DEFAULT, 'number');
    }
    return keyGetSetter('expireInterval', undefined, CLIPBOARD_EXPIRE_DEFAULT, 'number').then((value) => {
      const seconds = value > 0 && value < 15 ? value * 60 : value;
      const snapped = snapClipboardInterval(seconds);
      if (snapped === value) return snapped;
      return keyGetSetter('expireInterval', snapped, CLIPBOARD_EXPIRE_DEFAULT, 'number').then(() => snapped);
    });
  };

  // Master switch for the clipboard expiry feature: when off, copying never
  // schedules a clear and never announces one.
  exports.getSetClipboardExpireEnabled = function (enabled) {
    return keyGetSetter('clipboardExpireEnabled', enabled, true, 'boolean');
  };

  exports.getSetDatabaseUsages = function (usages) {
    return keyGetSetter('databaseUsages', usages, {}, 'object');
  };

  exports.getSetDefaultRememberPeriod = function (rememberPeriod) {
    // The remembered period IS the auto-lock interval now: the key is kept for
    // this many minutes and the vault locks afterwards. Default: 1 minute.
    // -1 means "never lock" (key kept for the whole browser session, restored
    // from local storage across restarts).
    return keyGetSetter('rememberPeriod', rememberPeriod, 1, 'number');
  };

  exports.getSetWebdavServerList = function (serverList) {
    return keyGetSetter('webdavServerList', serverList, [], 'object');
  };

  exports.getSetWebdavDirectoryMap = function (dirMap) {
    return keyGetSetter('webdavDirectoryMap', dirMap, {}, 'object');
  };

  exports.getSetAutofillShortcut = function (enabled) {
    return keyGetSetter('autofillShortcut', enabled, true, 'boolean');
  };

  // The key button inside login fields. On by default: it is the feature, not an
  // extra, and the switch exists for anyone who finds it distracting.
  exports.getSetInlineIconEnabled = function (enabled) {
    return keyGetSetter('inlineIconEnabled', enabled, true, 'boolean');
  };

  // Filling without any click. Off by default: writing credentials into a form on
  // its own is a decision the user has to make.
  exports.getSetAutoFillOnLoad = function (enabled) {
    return keyGetSetter('autoFillOnLoad', enabled, false, 'boolean');
  };

  // Prompt to save a login after the sign-in on a webpage succeeded. On by
  // default: nothing is ever stored until the user clicks Save on the prompt.
  exports.getSetSavePromptEnabled = function (enabled) {
    return keyGetSetter('savePromptEnabled', enabled, true, 'boolean');
  };

  // Expired entries stay in the database but stop matching pages. On by default:
  // an expired entry is a password the user asked to retire.
  exports.getSetIgnoreExpired = function (enabled) {
    return keyGetSetter('ignoreExpired', enabled, true, 'boolean');
  };

  // Deletions move into the file's own recycle bin instead of disappearing. On by
  // default, which is what KeePass itself does; the flag is mirrored into the file
  // before each delete, so KeePass and this extension always agree.
  exports.getSetRecycleBinEnabled = function (enabled) {
    return keyGetSetter('recycleBinEnabled', enabled, true, 'boolean');
  };

  exports.getSetFillTotpEnabled = function (enabled) {
    return keyGetSetter('fillTotpEnabled', enabled, true, 'boolean');
  };

  exports.getSetCopyTotpOnAutofill = function (enabled) {
    return keyGetSetter('copyTotpOnAutofill', enabled, true, 'boolean');
  };

  exports.getSetNotificationsEnabled = function (enabledTypes) {
    return keyGetSetter(
      'notificationsEnabled',
      enabledTypes,
      ['expiration', 'clipboard'],
      'object'
    );
  };

  return exports;
}

export { Settings };
