'use strict';
/**
 * Service for opening and mutating KeePass databases.
 *
 * The large implementation is split into services/kdbx/* modules (field
 * mapping, parsing, history, recycle bin, CSV and dedupe). This file keeps the
 * factory, the live db/key state and the remaining orchestration methods; the
 * exported API is unchanged.
 */
import * as Base64 from 'base64-arraybuffer';
import kdbxweb from 'kdbxweb';
// Registers the Argon2 implementation on kdbxweb's CryptoEngine as a side effect.
import '@/lib/kdbx';
import { i18n } from '@/services/i18n';
import browser from 'webextension-polyfill';
import { matchLevel } from '@/lib/matchLevel.js';

import {
  applyEntryExpiry,
  deleteKdbxCustomField,
  entryWouldChange,
  isHiddenCustomFieldName,
  isProtectedKdbxValue,
  jsonCredentialsToKdbx,
  kdbxCredentialsToJson,
  readKdbxFieldValue,
  setKdbxCustomField,
  setKdbxEntryField,
} from './kdbx/fieldMapping.js';
import { convertArrayToUUID, parseKdbxDb, processReferences } from './kdbx/parsing.js';
import { createHistoryMethods, deleteHistoryAt, maybePushHistory } from './kdbx/history.js';
import {
  applyRecycleBinFlag,
  createRecycleBinMethods,
  isInRecycleBin,
  removePermanently,
  walkLiveGroups,
} from './kdbx/recycleBin.js';
import { createCsvMethods } from './kdbx/csv.js';
import { createDedupeMethods } from './kdbx/dedupe.js';

/*
 * What we know about the database file the cached entries were parsed from:
 * its SHA-256 and the server's ETag, kept in storage.session. refreshIfChanged()
 * uses them to skip the download (304 Not Modified) and, failing that, the
 * expensive, UI-blocking Kdbx.load (identical bytes).
 */
const LAST_DB_KEY = 'keepassService.lastDb';

function sha256Hex(buf) {
  return globalThis.crypto.subtle
    .digest('SHA-256', buf)
    .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join(''))
    .catch(() => null);
}

function getLastDb() {
  if (!browser.storage.session) return Promise.resolve({});
  return browser.storage.session
    .get(LAST_DB_KEY)
    .then((items) => items[LAST_DB_KEY] || {})
    .catch(() => ({}));
}

function setLastDb(state) {
  if (!browser.storage.session) return;
  browser.storage.session.set({ [LAST_DB_KEY]: state }).catch(() => {});
}

function KeepassService(keepassHeader, settings, passwordFileStoreRegistry, keepassReference) {
  var my = {};
  var _db = null; // raw kdbx db reference for save operations
  var _masterKey = null; // master key for save operations

  function getDb() {
    return _db;
  }
  function setDb(db) {
    _db = db;
  }
  function getMasterKeyState() {
    return _masterKey;
  }
  function setMasterKeyState(key) {
    _masterKey = key;
  }

  /*
   * A group's stable identity is its UUID. kdbxweb stringifies a KdbxUuid via
   * `toString()` / `String(uuid)`; that opaque value is used everywhere groups
   * need to be told apart, including same-named ones. `entry.groupName` is
   * kept for backwards compatibility only.
   */
  function groupUuidString(group) {
    return group && group.uuid ? String(group.uuid) : null;
  }

  /* Shared helper: recursively find a group by name (legacy fallback only). */
  function findGroup(groups, name) {
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].name === name) return groups[i];
      var found = findGroup(groups[i].groups, name);
      if (found) return found;
    }
    return null;
  }

  function findGroupByUuidIn(groups, uuidHex) {
    if (!uuidHex) return null;
    var target = String(uuidHex);
    for (var i = 0; i < groups.length; i++) {
      if (groupUuidString(groups[i]) === target) return groups[i];
      var found = findGroupByUuidIn(groups[i].groups, uuidHex);
      if (found) return found;
    }
    return null;
  }

  function findGroupByUuid(uuidHex) {
    if (!_db || !uuidHex) return null;
    return findGroupByUuidIn(_db.groups, uuidHex);
  }

  /*
   * Resolves a group reference from the UI: UUID first, legacy name fallback.
   */
  function resolveGroup(uuidOrName) {
    if (uuidOrName === null || uuidOrName === undefined || !_db) return null;
    var byUuid = findGroupByUuid(String(uuidOrName));
    if (byUuid) return byUuid;
    return findGroup(_db.groups, String(uuidOrName));
  }

  /*
   * Group UUIDs stringify as base64 (e.g. "AAAAAAAAAAAAAAAAAAAAAA=="). A stale
   * UUID from the editor must never be turned into a literal group named after
   * that base64 blob when the group has since been deleted.
   */
  function looksLikeGroupUuid(value) {
    return /^[A-Za-z0-9+/]{20,}={0,2}$/.test(String(value)) && String(value).length >= 22;
  }

  /*
   * Resolve a slash-separated group path and create any missing level. The
   * save-capture window offers "New group..." as `Social/Mail`; addEntry used
   * to hand that string to the legacy name lookup, find nothing and silently
   * write into the default group.
   */
  function ensureGroupPath(path) {
    var segments = String(path)
      .split('/')
      .map(function (part) {
        return part.trim();
      })
      .filter(Boolean);
    if (!segments.length) return null;
    var parent = _db.getDefaultGroup();
    var group = null;
    segments.forEach(function (segment) {
      var children = parent.groups || [];
      group = children.filter(function (child) {
        return child.name === segment;
      })[0] || _db.createGroup(parent, segment);
      parent = group;
    });
    return group;
  }

  /* UI group reference: UUID, legacy name, or a slash path to create. */
  function resolveOrCreateGroup(reference) {
    if (reference === null || reference === undefined) return _db.getDefaultGroup();
    var value = String(reference).trim();
    if (!value) return _db.getDefaultGroup();
    var byUuid = findGroupByUuid(value);
    if (byUuid) return byUuid;
    var byName = findGroup(_db.groups, value);
    if (byName) return byName;
    if (looksLikeGroupUuid(value)) return _db.getDefaultGroup();
    return ensureGroupPath(value) || _db.getDefaultGroup();
  }

  /* Raw kdbxweb entry by the extension's UUID string. */
  function findKdbxEntryById(id) {
    function findInGroup(group) {
      for (let e of group.entries) {
        if (e.uuid && !e.uuid.empty) {
          let eid = convertArrayToUUID(Base64.decode(e.uuid.id));
          if (eid === id) return e;
        }
      }
      for (let sub of group.groups) {
        let found = findInGroup(sub);
        if (found) return found;
      }
      return null;
    }
    if (!_db) return null;
    for (let g of _db.groups) {
      let found = findInGroup(g);
      if (found) return found;
    }
    return null;
  }

  /* Parse the in-memory db and resolve its KeePass references. */
  function parsedEntries(db) {
    var entries = parseKdbxDb(db.groups, {
      getDb: getDb,
      groupUuidString: groupUuidString,
    });
    return processReferences(entries, db.header.versionMajor, {
      keepassReference: keepassReference,
    });
  }

  /*
   * Shared context for the extracted kdbx/* method groups. Every dependency
   * is late-bound through `my` or a wrapper, so the order the groups are
   * attached in cannot change behaviour.
   */
  var ctx = {
    getDb: getDb,
    setDb: setDb,
    settings: settings,
    i18n: i18n,
    keepassReference: keepassReference,
    groupUuidString: groupUuidString,
    findGroupByUuid: findGroupByUuid,
    findGroupByUuidIn: findGroupByUuidIn,
    findKdbxEntryById: findKdbxEntryById,
    ensureDbLoaded: function () {
      return my.ensureDbLoaded();
    },
    applyRecycleBinFlag: function (enabled) {
      return applyRecycleBinFlag(enabled, ctx);
    },
    isInRecycleBin: function (object) {
      return isInRecycleBin(object, ctx);
    },
    walkLiveGroups: function (group, out) {
      return walkLiveGroups(group, out, ctx);
    },
  };

  my.getChosenDatabaseFile = function () {
    var t0 = performance.now();
    return passwordFileStoreRegistry.getChosenDatabaseFile(settings).then(
      function (data) {
        console.log(
          '[perf] db-download ' + Math.round(performance.now() - t0) + 'ms ' + ((data && data.byteLength) || 0) + 'B'
        );
        return data;
      },
      function (err) {
        console.log(
          '[perf] db-download failed in ' + Math.round(performance.now() - t0) + 'ms: ' + (err && err.message)
        );
        throw err;
      }
    );
  };

  my.getMasterKey = function (bufferPromise, masterPassword, keyFileInfo) {
    /*
     * Validate that one of the following is true:
     * (password isn't empty OR keyfile isn't empty)
     * ELSE (assume password is the empty string)
     */
    let protectedMasterPassword;
    if (masterPassword === undefined && keyFileInfo === undefined) {
      protectedMasterPassword = kdbxweb.ProtectedValue.fromString('');
    } else if (masterPassword === '' && keyFileInfo !== undefined) {
      // Keyfile but empty password: this extension does not support the combo.
      protectedMasterPassword = null;
    } else {
      protectedMasterPassword = kdbxweb.ProtectedValue.fromString(masterPassword);
    }
    var fileKey = keyFileInfo ? Base64.decode(keyFileInfo.encodedKey) : null;
    return bufferPromise.then(function (buf) {
      var h = keepassHeader.readHeader(buf);
      return getKey(h.kdbx, protectedMasterPassword, fileKey);
    });
  };

  my.getDecryptedData = function (bufferPromise, masterKey) {
    var majorVersion;
    return bufferPromise
      .then(function (buf) {
        var h = keepassHeader.readHeader(buf);
        if (!h) throw new Error(i18n.t('Failed to read file header'));

        if (h.kdbx) {
          setMasterKeyState(masterKey); // store for save operations
          var kdbxCreds = jsonCredentialsToKdbx(masterKey);
          var hashPromise = sha256Hex(buf); // digest copies the bytes up front
          return kdbxweb.Kdbx.load(buf, kdbxCreds).then((db) => {
            setDb(db); // store for save operations
            hashPromise.then((hash) => setLastDb({ hash: hash, etag: null }));
            var entries = parseKdbxDb(db.groups, {
              getDb: getDb,
              groupUuidString: groupUuidString,
            });
            majorVersion = db.header.versionMajor;
            return processReferences(entries, majorVersion, {
              keepassReference: keepassReference,
            });
          });
        } else {
          throw 'Unsupported Database Version';
        }
      })
      .then(function (entries) {
        return {
          entries: entries,
          version: majorVersion,
        };
      });
  };

  my.rankEntries = (entries, siteUrls) => {
    // A page's login form can live in an iframe from another origin, so ranking
    // accepts the top URL plus any frame URLs and keeps the best level.
    var urls = Array.isArray(siteUrls) ? siteUrls : [siteUrls];
    entries.forEach(function (entry) {
      var best = 0;
      urls.forEach(function (url) {
        var href = url && (typeof url === 'string' ? url : url.href);
        if (!href) return;
        var level = matchLevel(href, entry) * 25; // 100, 75, 50, 25
        if (level > best) best = level;
      });
      entry.matchRank = best;
    });
  };

  function getKey(isKdbx, protectedMasterPassword, fileKey) {
    var creds = new kdbxweb.Credentials(protectedMasterPassword, fileKey);
    return creds.ready.then(() => {
      return kdbxCredentialsToJson(creds);
    });
  }

  my.ensureDbLoaded = function (preloadedBuf) {
    if (_db) return Promise.resolve();
    console.log('[keepassService] _db is null, re-loading...');
    var keyPromise = getMasterKeyState()
      ? Promise.resolve(getMasterKeyState())
      : settings.getCurrentDatabaseUsage().then(function (usage) {
          if (usage.passwordKey) setMasterKeyState(usage.passwordKey);
          return getMasterKeyState();
        });
    return keyPromise.then(function (mk) {
      if (!mk) throw new Error(i18n.t('Session expired. Please re-unlock the database.'));
      return (preloadedBuf ? Promise.resolve(preloadedBuf) : my.getChosenDatabaseFile()).then(function (buf) {
        var kdbxCreds = jsonCredentialsToKdbx(mk);
        var tDecrypt = performance.now();
        return kdbxweb.Kdbx.load(buf, kdbxCreds).then((db) => {
          setDb(db);
          console.log('[keepassService] db re-loaded');
          console.log('[perf] db-decrypt ' + Math.round(performance.now() - tDecrypt) + 'ms');
        });
      });
    });
  };

  /*
   * Returns the user's custom string fields for an entry, reading the RAW
   * kdbxweb entry so protected values are decrypted only into this in-memory
   * result (never into the parsed/cached entry shape).
   */
  my.getEntryCustomFields = function (entryId) {
    return my.ensureDbLoaded().then(function () {
      var kdbxEntry = findKdbxEntryById(entryId);
      if (!kdbxEntry) throw new Error(i18n.t('Entry not found in database'));
      var customFields = [];
      if (!kdbxEntry.fields) return customFields;
      for (const [name, value] of kdbxEntry.fields) {
        if (isHiddenCustomFieldName(name)) continue;
        customFields.push({
          name: name,
          value: readKdbxFieldValue(value),
          isProtected: isProtectedKdbxValue(value),
        });
      }
      return customFields;
    });
  };

  my.saveEntry = function (entryId, updatedFields, customFields, removedFieldNames, expiry, options) {
    console.log('[keepassService] saveEntry called, _db:', !!_db, '_masterKey:', !!_masterKey);
    customFields = customFields || [];
    removedFieldNames = removedFieldNames || [];
    return my.ensureDbLoaded().then(() => {
      let kdbxEntry = findKdbxEntryById(entryId);
      if (!kdbxEntry) throw new Error(i18n.t('Entry not found in database'));

      maybePushHistory(
        kdbxEntry,
        _db,
        !!(
          options &&
          options.pushHistory &&
          entryWouldChange(kdbxEntry, updatedFields, customFields, removedFieldNames, expiry)
        )
      );

      deleteHistoryAt(kdbxEntry, options && options.deleteHistoryIndex, i18n);

      // Removals first, then writes, so a rename cannot delete the new field.
      for (let i = 0; i < removedFieldNames.length; i++) {
        deleteKdbxCustomField(kdbxEntry, removedFieldNames[i]);
      }
      for (let key in updatedFields) {
        setKdbxEntryField(kdbxEntry, key, updatedFields[key]);
      }
      for (let i = 0; i < customFields.length; i++) {
        var customField = customFields[i];
        if (!customField) continue;
        setKdbxCustomField(kdbxEntry, customField.name, customField.value, customField.isProtected);
      }

      applyEntryExpiry(kdbxEntry, expiry);
      kdbxEntry.times.lastModTime = new Date();

      return _db.save().then(function (saved) {
        console.log('[keepassService] save result type:', typeof saved, 'constructor:', saved && saved.constructor && saved.constructor.name);
        return saved;
      });
    });
  };

  /* WebDAV still uploads through the background service worker. */
  function uploadViaBackground(arrayBuffer) {
    console.log('[keepassService] uploadDatabase size:', arrayBuffer && arrayBuffer.byteLength);
    var bytes = new Uint8Array(arrayBuffer);
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    var base64 = btoa(binary);
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          m: 'uploadDatabase',
          data: base64,
        },
        (response) => {
          if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
          else if (response && response.error) reject(new Error(response.error));
          else resolve(response);
        }
      );
    });
  }

  my.uploadDatabase = function (arrayBuffer) {
    return settings.getCurrentDatabaseChoice().then(function (choice) {
      /*
       * The File System Access API does not exist in the MV3 background worker,
       * so a local-file database must be written by this page. Keep WebDAV (and
       * every other provider) on the original background-message path.
       */
      if (choice && choice.providerKey === 'localfile') {
        var localFileManager = passwordFileStoreRegistry
          .listFileManagers()
          .filter(function (fileManager) {
            return fileManager.key === 'localfile';
          })[0];
        if (!localFileManager || typeof localFileManager.writeDatabase !== 'function') {
          throw new Error(i18n.t('Local file provider is unavailable.'));
        }
        return localFileManager.writeDatabase(arrayBuffer, choice.passwordFile);
      }
      return uploadViaBackground(arrayBuffer);
    });
  };

  my.isDbLoaded = function () {
    return !!_db;
  };

  my.resetForDatabaseSwitch = function () {
    setDb(null);
    setMasterKeyState(null);
    // The recorded ETag/hash belong to the database that was open.
    setLastDb({});
  };

  my.reparseLocal = function () {
    if (!_db) return Promise.resolve([]);
    return Promise.resolve(parsedEntries(_db));
  };

  my.grantLocalFilePermission = function () {
    var manager = passwordFileStoreRegistry.listFileManagers().filter(function (fileManager) {
      return fileManager.key === 'localfile';
    })[0];
    if (!manager || typeof manager.requestPermission !== 'function') {
      return Promise.reject(new Error(i18n.t('Local file provider is unavailable.')));
    }
    return settings.getCurrentDatabaseChoice().then(function (choice) {
      return manager.requestPermission(choice ? choice.passwordFile : undefined);
    });
  };

  my.refreshFromServer = function () {
    setDb(null);
    return my.ensureDbLoaded().then(function () {
      return parsedEntries(_db);
    });
  };

  /* Conditional download where the file manager supports it, else a plain one. */
  function downloadIfChanged(etag) {
    return settings.getCurrentDatabaseChoice().then(function (choice) {
      var fm = passwordFileStoreRegistry.listFileManagers().filter(function (f) {
        return f.key == choice.providerKey && f.getChosenDatabaseFileIfChanged;
      })[0];
      if (!fm) return my.getChosenDatabaseFile().then((data) => ({ data: data, etag: null }));
      return fm.getChosenDatabaseFileIfChanged(choice.passwordFile, etag);
    });
  }

  my.refreshIfChanged = function () {
    var tRefresh = performance.now();
    return getLastDb().then(function (last) {
      return downloadIfChanged(last.etag).then(function (res) {
        console.log(
          '[perf] refresh-download ' +
            Math.round(performance.now() - tRefresh) +
            'ms ' +
            (res.data === null ? '304/unchanged' : 'full ' + res.data.byteLength + 'B')
        );
        if (res.data === null) return null; // 304: unchanged, nothing downloaded
        return sha256Hex(res.data).then(function (hash) {
          console.log(
            '[perf] refresh-hash ' + Math.round(performance.now() - tRefresh) + 'ms ' + (hash === last.hash ? 'same' : 'changed')
          );
          var state = { hash: hash, etag: res.etag };
          if (hash !== null && hash === last.hash) {
            setLastDb(state); // same file; remember its ETag for next time
            return null;
          }
          setDb(null);
          return my.ensureDbLoaded(res.data).then(function () {
            setLastDb(state);
            return parsedEntries(_db);
          });
        });
      });
    });
  };

  // Groups mirrored to storage.local so empty groups survive a popup reopen.
  const KNOWN_GROUPS_KEY = 'keepassService.groups';
  const LEGACY_KNOWN_GROUPS_KEY = 'keepassService.groupNames';
  var _knownGroups = [];

  function cachedGroup(group) {
    return {
      uuid: group.uuid || null,
      name: group.name || '',
      parentUuid: group.parentUuid || null,
      path: group.path || group.name || '',
    };
  }

  function rememberGroups(groups) {
    var same = JSON.stringify(groups) === JSON.stringify(_knownGroups);
    if (same) return;
    _knownGroups = groups;
    var payload = {};
    payload[KNOWN_GROUPS_KEY] = groups;
    browser.storage.local.set(payload).catch(function () {});
  }

  my.loadCachedGroups = function () {
    return browser.storage.local
      .get([KNOWN_GROUPS_KEY, LEGACY_KNOWN_GROUPS_KEY])
      .then(function (items) {
        var cached = items[KNOWN_GROUPS_KEY];
        if (Array.isArray(cached) && (cached.length === 0 || typeof cached[0] === 'object')) {
          _knownGroups = cached.map(cachedGroup);
          return;
        }
        var legacyNames = items[LEGACY_KNOWN_GROUPS_KEY];
        if (Array.isArray(legacyNames)) {
          _knownGroups = legacyNames.map(function (name) {
            return { uuid: null, name: name, parentUuid: null, path: name };
          });
        }
      })
      .catch(function () {});
  };

  my.getGroups = function () {
    if (!_db) return _knownGroups.map(cachedGroup);
    var result = [];
    var defaultGroup = _db.getDefaultGroup();
    var recycleUuid = _db.meta.recycleBinUuid;
    function isRecycleBin(group) {
      return !!(recycleUuid && group.uuid && group.uuid.equals(recycleUuid));
    }
    function collect(group, parentUuid, parentPath) {
      var name = group.name || 'Root';
      var isRoot = group === defaultGroup;
      var path = parentPath ? parentPath + '/' + name : name;
      if (isRecycleBin(group)) return;
      if (!isRoot) {
        result.push({
          uuid: groupUuidString(group),
          name: name,
          parentUuid: parentUuid,
          path: path,
        });
      }
      var childPath = isRoot ? '' : path;
      var childParentUuid = groupUuidString(group);
      if (group.groups) {
        group.groups.forEach(function (child) {
          collect(child, childParentUuid, childPath);
        });
      }
    }
    _db.groups.forEach(function (group) {
      collect(group, null, '');
    });
    rememberGroups(result);
    return result;
  };

  my.createGroup = function (groupName, parentUuid) {
    return my.ensureDbLoaded().then(function () {
      var parent = parentUuid ? findGroupByUuid(String(parentUuid)) : null;
      if (!parent) parent = _db.getDefaultGroup();
      _db.createGroup(parent, groupName);
      return _db.save();
    });
  };

  my.renameGroup = function (uuidOrName, newName) {
    return my.ensureDbLoaded().then(function () {
      var group = resolveGroup(uuidOrName);
      if (!group) return Promise.reject(new Error(i18n.t('Group not found')));
      group.name = newName;
      return _db.save();
    });
  };

  /*
   * Same rule as deleteEntry: a group goes into the bin while the feature is
   * on, and a group already in the bin is removed for good.
   */
  my.deleteGroup = function (uuidOrName) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        ctx.applyRecycleBinFlag(enabled);
        var group = resolveGroup(uuidOrName);
        if (!group) throw new Error(i18n.t('Group not found'));
        if (ctx.isInRecycleBin(group)) removePermanently(group);
        else _db.remove(group);
        return _db.save();
      });
    });
  };

  my.addEntry = function (uuidOrGroupName, fields, customFields, expiry) {
    customFields = customFields || [];
    return my.ensureDbLoaded().then(function () {
      // UUID first (new callers), then the legacy name / slash-path fallback.
      var group = resolveOrCreateGroup(uuidOrGroupName);
      var entry = _db.createEntry(group);
      for (var key in fields) {
        if (!fields[key]) continue;
        setKdbxEntryField(entry, key, fields[key]);
      }
      for (var c = 0; c < customFields.length; c++) {
        var customField = customFields[c];
        if (!customField) continue;
        setKdbxCustomField(entry, customField.name, customField.value, customField.isProtected);
      }
      applyEntryExpiry(entry, expiry);
      return _db.save();
    });
  };

  /*
   * Deleting goes through the file's own recycle bin when the feature is on,
   * and removes the entry for good when it is off. A second delete is permanent.
   */
  my.deleteEntry = function (entryId) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        ctx.applyRecycleBinFlag(enabled);
        var entry = findKdbxEntryById(entryId);
        if (!entry) throw new Error(i18n.t('Entry not found in database'));
        if (ctx.isInRecycleBin(entry)) removePermanently(entry);
        else _db.remove(entry);
        return _db.save();
      });
    });
  };

  my.moveEntryToGroup = function (entryId, uuidOrGroupName) {
    return my.ensureDbLoaded().then(function () {
      function findAndRemoveEntry(groups, id) {
        for (var i = 0; i < groups.length; i++) {
          for (var j = 0; j < groups[i].entries.length; j++) {
            var e = groups[i].entries[j];
            if (e.uuid && !e.uuid.empty) {
              if (convertArrayToUUID(Base64.decode(e.uuid.id)) === id)
                return groups[i].entries.splice(j, 1)[0];
            }
          }
          var found = findAndRemoveEntry(groups[i].groups, id);
          if (found) return found;
        }
        return null;
      }
      // Resolve the destination before detaching the entry, so an unknown group
      // cannot leave the in-memory database missing it on a later save.
      var target = resolveGroup(uuidOrGroupName);
      if (!target) return Promise.reject(new Error('Group not found'));
      var entry = findAndRemoveEntry(_db.groups, entryId);
      if (!entry) return Promise.reject(new Error('Entry not found'));
      target.entries.push(entry);
      return _db.save();
    });
  };

  /*
   * Batch operations for the manage-passwords page: one mutation and one save
   * per call, regardless of how many entries the user selected.
   */
  my.deleteEntries = function (entryIds) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        ctx.applyRecycleBinFlag(enabled);
        var acted = 0;
        (entryIds || []).forEach(function (id) {
          var entry = findKdbxEntryById(id);
          if (!entry) return;
          if (ctx.isInRecycleBin(entry)) removePermanently(entry);
          else _db.remove(entry);
          acted++;
        });
        if (!acted) return { buffer: null, acted: 0 };
        return _db.save().then(function (buffer) {
          return { buffer: buffer, acted: acted };
        });
      });
    });
  };

  my.moveEntriesToGroup = function (entryIds, uuidOrGroupName) {
    return my.ensureDbLoaded().then(function () {
      var target = resolveGroup(uuidOrGroupName);
      if (!target) return Promise.reject(new Error(i18n.t('Group not found')));
      var acted = 0;
      (entryIds || []).forEach(function (id) {
        var entry = findKdbxEntryById(id);
        if (!entry || entry.parentGroup === target) return;
        var container = entry.parentGroup.entries;
        var index = container.indexOf(entry);
        if (index >= 0) container.splice(index, 1);
        // kdbxweb locates an entry through entry.parentGroup on every later
        // mutation, so the back-reference must follow the new container.
        entry.parentGroup = target;
        target.entries.push(entry);
        acted++;
      });
      if (!acted) return { buffer: null, acted: 0 };
      return _db.save().then(function (buffer) {
        return { buffer: buffer, acted: acted };
      });
    });
  };

  /* Attached last: the method groups call back into `my` at runtime. */
  Object.assign(
    my,
    createHistoryMethods(ctx),
    createRecycleBinMethods(ctx),
    createCsvMethods(ctx),
    createDedupeMethods(ctx)
  );

  return my;
}

export { KeepassService };
