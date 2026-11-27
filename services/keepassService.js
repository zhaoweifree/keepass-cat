'use strict';
/**
 * Service for opening keepass files
 */
import * as Base64 from 'base64-arraybuffer';
import * as Case from 'case';
// import pako from 'pako'
import * as kdbxweb from 'kdbxweb';
// Registers the Argon2 implementation on kdbxweb's CryptoEngine as a side effect.
// It lives in its own module because the settings page creates databases too.
import '@/lib/kdbx';
import { i18n } from '@/services/i18n';
// storage.session is used for the ETag/hash cache. The polyfill is kept on purpose:
// its promises are guaranteed across the Chrome versions we support (minimum 102) and
// on Firefox, while the raw chrome.* namespace is not promise-uniform there.
import browser from 'webextension-polyfill';


import { matchLevel } from '@/lib/matchLevel.js';

/*
 * KDBX stores its built-in entry fields under exact, capitalized keys:
 * `Title`, `UserName`, `Password`, `URL` and `Notes`. The extension's UI and
 * parsed entries use lowerCamelCase keys, so every write MUST translate them
 * before touching the kdbxweb fields Map. Writing `title` verbatim makes KeePass
 * treat it as a *custom* string field and leaves the built-in Title empty/stale.
 * `otp` is intentionally NOT capitalized: KeePass's built-in TOTP reads the
 * lowercase `otp` custom field. Unknown keys pass through unchanged so callers
 * can still write arbitrary custom fields.
 */
const KDBX_FIELD_NAMES = {
  title: 'Title',
  userName: 'UserName',
  password: 'Password',
  url: 'URL',
  notes: 'Notes',
  otp: 'otp',
};

/* KDBX field names whose values are stored as kdbxweb ProtectedValues. */
const KDBX_PROTECTED_FIELDS = ['Password', 'otp', 'tOTPSeed'];

/*
 * Legacy lowerCamel twins written by older buggy saves. Writing a built-in
 * field also removes its twin so that re-saving an already-polluted entry
 * repairs it. Only the five built-in fields are listed here; arbitrary custom
 * fields are never touched by this cleanup.
 */
const KDBX_LEGACY_FIELD_TWINS = {
  Title: 'title',
  UserName: 'userName',
  Password: 'password',
  URL: 'url',
  Notes: 'notes',
};

/*
 * The extension-owned custom string field: the OTP seed. It is never
 * user-editable - excluded from the custom-field list and impossible to write or
 * delete through the custom-field path, even if the UI asks.
 */
const KDBX_OWNED_FIELDS = ['otp'];

/*
 * The built-in KDBX field names and their legacy lowerCamel twins, derived from
 * the twin map so this guard can never drift from the repair logic. They are
 * managed only by setKdbxEntryField and must not surface through the
 * custom-field list. The five built-ins AND their twins are reserved: neither is
 * writable/deletable through the custom-field path, so a custom field named
 * `title` can never collide with (or be silently folded onto) the built-in on
 * the next parse.
 */
const KDBX_BUILTIN_FIELD_NAMES = Object.keys(KDBX_LEGACY_FIELD_TWINS);
const KDBX_BUILTIN_TWIN_NAMES = Object.values(KDBX_LEGACY_FIELD_TWINS);

function isOwnedKdbxField(name) {
  return KDBX_OWNED_FIELDS.indexOf(name) >= 0;
}

function isBuiltinKdbxField(name) {
  return KDBX_BUILTIN_FIELD_NAMES.indexOf(name) >= 0;
}

function isTwinKdbxField(name) {
  return KDBX_BUILTIN_TWIN_NAMES.indexOf(name) >= 0;
}

/* Names that must never appear in the custom-field list. */
function isHiddenCustomFieldName(name) {
  return isOwnedKdbxField(name) || isBuiltinKdbxField(name) || isTwinKdbxField(name);
}

/*
 * Names the custom-field path must never write or delete: the extension-owned
 * fields, the five KDBX built-ins and their legacy lowerCamel twins. The twins
 * are reserved alongside the built-ins because the parse-path repair
 * (migrateLegacyFieldTwins) folds any `title` field onto `Title`, so storing a
 * custom field under a twin name would corrupt the built-in on reload. Twin
 * names are written by the built-in path (setKdbxEntryField) only.
 */
function isBlockedCustomFieldName(name) {
  return isOwnedKdbxField(name) || isBuiltinKdbxField(name) || isTwinKdbxField(name);
}

function isProtectedKdbxValue(value) {
  return (
    value instanceof kdbxweb.ProtectedValue ||
    (!!value && typeof value === 'object' && typeof value.getText === 'function')
  );
}

/* Decrypts a live kdbxweb field value for the edit form (memory only). */
function readKdbxFieldValue(value) {
  if (isProtectedKdbxValue(value)) return value.getText();
  if (value === null || value === undefined) return '';
  return String(value);
}

/*
 * Writes a single field onto a kdbxweb entry, translating the extension's
 * lowerCamelCase key to KDBX's built-in name, applying protection for secret
 * fields, deleting on null/undefined or on an empty protected value, and
 * dropping any legacy lowerCamel twin of the built-in field just written.
 */
function setKdbxEntryField(kdbxEntry, key, value) {
  var mappedKey = KDBX_FIELD_NAMES[key] || key;
  // An empty protected value stores no secret, so treat it as "no field" rather
  // than writing a zero-length ProtectedValue into the database.
  if (value === '' && KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) value = null;
  if (value === null || value === undefined) {
    kdbxEntry.fields.delete(mappedKey);
  } else if (KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) {
    kdbxEntry.fields.set(mappedKey, kdbxweb.ProtectedValue.fromString(value));
  } else {
    kdbxEntry.fields.set(mappedKey, value);
  }
  var legacyTwin = KDBX_LEGACY_FIELD_TWINS[mappedKey];
  if (legacyTwin) kdbxEntry.fields.delete(legacyTwin);
}

/*
 * One-way repair of data written by the older buggy save path. A polluted
 * entry carries both a KDBX built-in field (e.g. `Title`) and a legacy
 * lowerCamel twin (e.g. `title`); the twin's value is what the extension has
 * been displaying, so move it onto the built-in key as-is (never re-wrapping a
 * ProtectedValue) and drop the twin. Only the five built-in fields are touched.
 * This mutates the in-memory entry only: it is persisted by the next
 * `_db.save()`, never by a save of its own. Idempotent — once the twins are
 * gone a second run is a no-op. Returns true if the entry was repaired.
 */
function migrateLegacyFieldTwins(db_entry) {
  var repaired = false;
  for (var builtIn in KDBX_LEGACY_FIELD_TWINS) {
    var twin = KDBX_LEGACY_FIELD_TWINS[builtIn];
    if (db_entry.fields.has(twin)) {
      db_entry.fields.set(builtIn, db_entry.fields.get(twin));
      db_entry.fields.delete(twin);
      repaired = true;
    }
  }
  return repaired;
}

/*
 * Writes a user-defined custom string field under the EXACT name the user gave.
 * Deliberately does no key mapping and no legacy-twin deletion: it only ever
 * touches a genuinely user-owned name. Extension-owned names, the five KDBX
 * built-ins and their legacy lowerCamel twins are reserved, so a write under
 * any of them is ignored silently (never written, and never folded onto a
 * built-in by the next parse). The caller's isProtected flag is the single
 * source of truth: a truthy flag stores the value as a ProtectedValue, a falsy
 * flag stores it as plain text. The flag therefore wins over the field's prior
 * state, so the user can un-protect an existing protected field by unticking
 * the checkbox. Returns true if it acted.
 */
function setKdbxCustomField(kdbxEntry, name, value, isProtected) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (isBlockedCustomFieldName(name)) return false;
  if (value === null || value === undefined) {
    kdbxEntry.fields.delete(name);
    return true;
  }
  // Normalize to text, even if a caller hands us a live ProtectedValue, so the
  // caller's isProtected flag alone decides the stored representation.
  var text = isProtectedKdbxValue(value) ? value.getText() : String(value);
  var stored = isProtected ? kdbxweb.ProtectedValue.fromString(text) : text;
  kdbxEntry.fields.set(name, stored);
  return true;
}

/*
 * Deletes a user-defined custom field by its exact name. Extension-owned names,
 * the five built-ins and their legacy lowerCamel twins are ignored silently so
 * the custom-field path can never clobber the fields the extension (or KDBX
 * itself) owns.
 */
function deleteKdbxCustomField(kdbxEntry, name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (isBlockedCustomFieldName(name)) return false;
  kdbxEntry.fields.delete(name);
  return true;
}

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
  // storage.session is in-memory and cleared with the browser session, which is
  // exactly the lifetime we want. Available in Chrome MV3 and Firefox 115+; without
  // it we simply always do the full download.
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

  /*
   * A group's stable identity is its UUID. kdbxweb stringifies a KdbxUuid via
   * `toString()` / `String(uuid)`; that value is opaque (not a display name) and
   * is used everywhere groups need to be told apart, including same-named ones.
   * `entry.groupName` remains for backwards compatibility only.
   */
  function groupUuidString(group) {
    return group && group.uuid ? String(group.uuid) : null;
  }

  /* Shared helper: recursively find a group by name (legacy fallback only) */
  function findGroup(groups, name) {
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].name === name) return groups[i];
      var found = findGroup(groups[i].groups, name);
      if (found) return found;
    }
    return null;
  }

  /* Recursive search for a group by its UUID string. */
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

  /* Find a group in the loaded database by its UUID string. */
  function findGroupByUuid(uuidHex) {
    if (!_db || !uuidHex) return null;
    return findGroupByUuidIn(_db.groups, uuidHex);
  }

  /*
   * Resolves a group reference from the UI. New callers pass a UUID; older
   * cached entries / callers may still pass a name. A UUID match always wins,
   * and the name lookup is kept solely as a fallback for those legacy values.
   */
  function resolveGroup(uuidOrName) {
    if (uuidOrName === null || uuidOrName === undefined || !_db) return null;
    var byUuid = findGroupByUuid(String(uuidOrName));
    if (byUuid) return byUuid;
    return findGroup(_db.groups, String(uuidOrName));
  }

  /*
   * Shared helper: find the RAW kdbxweb entry by the extension's UUID string
   * (same lookup saveEntry has always used). Used instead of the parsed entry so
   * protected values are only ever decrypted on demand, never stored in the
   * parsed/cached shape.
   */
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

  /* ---------------------------------------------------------------- recycle bin */

  /*
   * The recycle bin is an ordinary group under the database's root, marked in the
   * file by meta.recycleBinUuid; KeePass and KeePassXC use the same flag. Null means
   * there is none, either because it was never created or because the uuid points at
   * a group that no longer exists.
   */
  function recycleBinGroup() {
    if (!_db || !_db.meta || !_db.meta.recycleBinEnabled || !_db.meta.recycleBinUuid) return null;
    return findGroupByUuid(String(_db.meta.recycleBinUuid));
  }

  /* Whether a group sits in the recycle bin subtree (the bin itself counts). */
  function groupInBin(group, binUuid) {
    var current = group;
    while (current) {
      if (groupUuidString(current) === binUuid) return true;
      current = current.parentGroup;
    }
    return false;
  }

  /* Whether an entry or group is already inside the recycle bin. */
  function isInRecycleBin(object) {
    var bin = recycleBinGroup();
    if (!bin || !object || !object.parentGroup) return false;
    return groupInBin(object.parentGroup, groupUuidString(bin));
  }

  /*
   * Points the file's own flag at the setting before a delete, creating the bin when
   * it is on (KeePass does the same). It rides along with the save that follows, so
   * the file and our behaviour never disagree.
   */
  function applyRecycleBinFlag(enabled) {
    if (!_db) return;
    if (enabled) _db.createRecycleBin();
    else _db.meta.recycleBinEnabled = false;
  }

  function countEntriesDeep(group) {
    var total = group.entries.length;
    for (var i = 0; i < group.groups.length; i++) total += countEntriesDeep(group.groups[i]);
    return total;
  }

  function countGroupsDeep(group) {
    var total = group.groups.length;
    for (var i = 0; i < group.groups.length; i++) total += countGroupsDeep(group.groups[i]);
    return total;
  }

  /* Removes an object from its parent without going through the recycle bin. */
  function removePermanently(object) {
    if (!object || !object.parentGroup) return false;
    var container =
      object instanceof kdbxweb.KdbxGroup ? object.parentGroup.groups : object.parentGroup.entries;
    var index = container.indexOf(object);
    if (index < 0) return false;
    container.splice(index, 1);
    return true;
  }

  /* Finds a raw entry by its extension id inside one group subtree. */
  function findEntryInGroupTree(group, id) {
    for (var i = 0; i < group.entries.length; i++) {
      var entry = group.entries[i];
      if (entry.uuid && !entry.uuid.empty) {
        if (convertArrayToUUID(Base64.decode(entry.uuid.id)) === id) return entry;
      }
    }
    for (var j = 0; j < group.groups.length; j++) {
      var found = findEntryInGroupTree(group.groups[j], id);
      if (found) return found;
    }
    return null;
  }

  /* Collects every group outside the recycle bin into `out`. */
  function walkLiveGroups(group, out) {
    if (!group || isInRecycleBin(group)) return;
    out.push(group);
    (group.groups || []).forEach(function (sub) {
      walkLiveGroups(sub, out);
    });
  }

  /**
   * return Promise(arrayBufer)
   */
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
    /**
     * Validate that one of the following is true:
     * (password isn't empty OR keyfile isn't empty)
     * ELSE
     * (assume password is the empty string)
     */
    let protectedMasterPassword;
    if (masterPassword === undefined && keyFileInfo === undefined) {
      // Neither keyfile nor password provided.  Assume empty string password.
      protectedMasterPassword = kdbxweb.ProtectedValue.fromString('');
    } else if (masterPassword === '' && keyFileInfo !== undefined) {
      // Keyfile but empty password provided.  Assume password is unused.
      // This extension does not support the combo empty string + keyfile.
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
          // KDBX - use kdbxweb library
          _masterKey = masterKey; // store for save operations
          var kdbxCreds = jsonCredentialsToKdbx(masterKey);
          var hashPromise = sha256Hex(buf); // digest copies the bytes up front
          return kdbxweb.Kdbx.load(buf, kdbxCreds).then((db) => {
            _db = db; // store for save operations
            hashPromise.then((hash) => setLastDb({ hash: hash, etag: null }));
            var entries = parseKdbxDb(db.groups);
            majorVersion = db.header.versionMajor;
            return processReferences(entries, majorVersion);
          });
        } else {
          // KDB - we don't support this anymore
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
        var level = matchLevel(href, entry) * 25; // 100, 75, 50, 25 for levels 4, 3, 2, 1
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

  function processReferences(entries, majorVersion) {
    // In order to fully implement references, majorVersion will need to be known
    // as there are more capabilities for references in v2+
    entries.forEach(function (entry) {
      if (entry.keys) {
        entry.keys.forEach(function (key) {
          var fieldRefs = keepassReference.hasReferences(entry[key]);
          if (fieldRefs) {
            let value = keepassReference.processAllReferences(
              majorVersion,
              entry[key],
              entry,
              entries
            );
            if (['password', 'otp'].indexOf(key) >= 0) {
              let newProtectedVal = kdbxweb.ProtectedValue.fromString(value);
              entry.protectedData[Case.camel(key)] = protectedValueToJSON(newProtectedVal);
              delete entry[key];
            } else {
              entry[key] = value;
            }
          }
        });
      }
    });
    return entries;
  }

  /*
   * Applies a single kdbxweb entry field onto the parsed entry object,
   * camel-casing the key exactly as before. Protected values go to
   * entry.protectedData, plain values to entry keys.
   */
  function addParsedKdbxField(entry, key, field) {
    const camelKey = Case.camel(key);
    if (typeof field === 'object') {
      // type = object ? protected value
      entry.protectedData[camelKey] = protectedValueToJSON(field);
    } else {
      entry.keys.push(camelKey);
      entry[camelKey] = field;
    }
  }

  /*
   * Takes a kdbxweb group object and transforms it into a list of entries.
   **/
  function parseKdbxDb(groups, repairCounter, parentPath, rootGroup, binUuid) {
    var isTopLevel = repairCounter === undefined;
    if (isTopLevel) {
      repairCounter = { count: 0 };
      parentPath = '';
      // The default group is the tree root. It is itself skipped from the group
      // pickers, so its name is not part of its children's paths.
      rootGroup = _db ? _db.getDefaultGroup() : groups[0] || null;
      // Deleted items live under the recycle bin; they must never reach the cache,
      // or they would keep matching pages and showing up in search. The uuid is used
      // whether or not the feature is on, because the group (and its contents) may
      // still be there from KeePass.
      binUuid = _db && _db.meta && _db.meta.recycleBinUuid ? String(_db.meta.recycleBinUuid) : null;
    }
    var results = [];
    for (var i = 0; i < groups.length; i++) {
      var group = groups[i];
      // Skip the bin and its whole subtree.
      if (binUuid && groupUuidString(group) === binUuid) continue;
      var groupName = group.name || 'Root';
      var isRoot = group === rootGroup;
      // Entries directly in the root group still need a visible label; use the
      // root's own name for them, but keep it out of descendants' paths.
      var groupPath = isRoot
        ? groupName
        : parentPath
          ? parentPath + '/' + groupName
          : groupName;
      var childPath = isRoot ? '' : groupPath;
      if (group.groups.length > 0) {
        // recursive case for subgroups.
        results = results.concat(
          parseKdbxDb(group.groups, repairCounter, childPath, rootGroup, binUuid)
        );
      }
      for (var j = 0; j < group.entries.length; j++) {
        var db_entry = group.entries[j];
        var entry = {
          protectedData: {},
          keys: [],
        };
        // Entry properties defined by the parent group
        entry.searchable = true;
        if (group.enableSearching === false) entry.searchable = false;
        entry.groupIconId = group.icon;
        entry.keys.push('groupName');
        entry.groupName = groupName;
        // Stable group identity + display path, alongside the legacy name.
        entry.groupUuid = groupUuidString(group);
        entry.groupPath = groupPath;
        if (entry.searchable) results.push(entry);
        // Entry properties defined by the entry
        if (db_entry.uuid) {
          if (db_entry.uuid.empty == false)
            entry.id = convertArrayToUUID(Base64.decode(db_entry.uuid.id));
        }
        if (db_entry.icon) entry.iconId = db_entry.icon;
        if (db_entry.tags.length > 0) {
          //verify
          var tagstring = '';
          for (let k = 0; k < db_entry.tags.length; k++) {
            tagstring += db_entry.tags[k] + ',';
          }
          entry.tags = tagstring;
          entry.keys.push('tags');
        }
        if (db_entry.fields) {
          /*
           * One-way repair of entries polluted by the older buggy save path.
           * Runs before parsing so the migrated (twin) value is what gets read.
           * Only mutates memory; the next `_db.save()` persists it.
           */
          if (migrateLegacyFieldTwins(db_entry)) repairCounter.count++;
          /*
           * `Case.camel` collapses `Title` and its legacy lowerCamel twin
           * `title` onto the same output key. Older buggy saves wrote the twin
           * (e.g. `title`) as a custom field, and that twin's value is what the
           * extension has always displayed, so it must keep winning. Resolve
           * this explicitly: apply the built-in keys first, then the legacy
           * twins, instead of relying on Map insertion order. Normalization
           * above removes the twins, so this is now only a safety net.
           */
          const legacyTwinNames = Object.values(KDBX_LEGACY_FIELD_TWINS);
          for (const [key, field] of db_entry.fields) {
            if (legacyTwinNames.indexOf(key) >= 0) continue;
            addParsedKdbxField(entry, key, field);
          }
          for (const [key, field] of db_entry.fields) {
            if (legacyTwinNames.indexOf(key) < 0) continue;
            addParsedKdbxField(entry, key, field);
          }
        }
        if (db_entry.times) {
          // `expires` is the on/off switch (KeePass keeps expiryTime even when it
          // is off), `expiry` is the timestamp the UI shows. The editor needs both
          // to tell "never expires" from "expires at ...".
          entry.expires = !!db_entry.times.expires;
          if (db_entry.times.expires) {
            let expiry_date = Date.parse(db_entry.times.expiryTime);
            entry.expiry = db_entry.times.expiryTime.toString();
            entry.is_expired = Date.now() - expiry_date > 0; // Both measured in milliseconds
            entry.keys.push('expiry');
          }
        }
      }
    }
    if (isTopLevel && repairCounter.count > 0) {
      console.log(
        '[keepassService] repaired ' +
          repairCounter.count +
          ' polluted entries in memory (persisted on the next save)'
      );
    }
    return results;
  }

  function convertArrayToUUID(arr) {
    var int8Arr = new Uint8Array(arr);
    var result = new Array(int8Arr.byteLength * 2);
    for (var i = 0; i < int8Arr.byteLength; i++) {
      var hexit = int8Arr[i].toString(16).toUpperCase();
      result[i * 2] = hexit.length == 2 ? hexit : '0' + hexit;
    }
    return result.join('');
  }

  /*
   * The following 3 methods are utilities for the KeeWeb protectedValue class.
   * Because it uses uint8 arrays that are not JSON serializable, we must transform them
   * in and out of JSON serializable formats for use.
   */

  function protectedValueToJSON(pv) {
    return {
      salt: Array.from(pv.salt),
      value: Array.from(pv.value),
    };
  }

  function kdbxCredentialsToJson(creds) {
    var jsonRet = {
      passwordHash: null,
      keyFileHash: null,
    };
    for (var key in jsonRet) if (creds[key]) jsonRet[key] = protectedValueToJSON(creds[key]);
    return jsonRet;
  }

  function jsonCredentialsToKdbx(jsonCreds) {
    var creds = new kdbxweb.Credentials(null, null);
    for (var key in jsonCreds)
      if (jsonCreds[key])
        creds[key] = new kdbxweb.ProtectedValue(jsonCreds[key].value, jsonCreds[key].salt);
    return creds;
  }

  my.ensureDbLoaded = function (preloadedBuf) {
    if (_db) return Promise.resolve();
    console.log('[keepassService] _db is null, re-loading...');
    // Try to get masterKey from cached password first
    var keyPromise = _masterKey ? Promise.resolve(_masterKey) : 
      settings.getCurrentDatabaseUsage().then(function(usage) {
        if (usage.passwordKey) {
          _masterKey = usage.passwordKey;
        }
        return _masterKey;
      });
    return keyPromise.then(function(mk) {
        if (!mk) throw new Error(i18n.t('Session expired. Please re-unlock the database.'));
      return (preloadedBuf ? Promise.resolve(preloadedBuf) : my.getChosenDatabaseFile()).then(function (buf) {
        var kdbxCreds = jsonCredentialsToKdbx(mk);
        var tDecrypt = performance.now();
        return kdbxweb.Kdbx.load(buf, kdbxCreds).then((db) => {
          _db = db;
          console.log('[keepassService] db re-loaded');
          console.log('[perf] db-decrypt ' + Math.round(performance.now() - tDecrypt) + 'ms');
        });
      });
    });
  };

  /*
   * Returns the user's custom string fields for an entry, reading the RAW
   * kdbxweb entry so protected values are decrypted only into this in-memory
   * result (never into the parsed/cached entry shape). Names are returned
   * exactly as stored. Extension-owned fields, the five built-ins and their
   * lowerCamel twins are excluded. Rejects when the entry is missing.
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

  // Expiry is not a field: it lives on the entry's times. `undefined` leaves it
  // alone, so only a caller that actually shows the control can change it.
  function applyEntryExpiry(kdbxEntry, expiry) {
    if (!expiry) return;
    kdbxEntry.times.expires = !!expiry.expires;
    if (expiry.expires && expiry.time) {
      kdbxEntry.times.expiryTime = new Date(expiry.time);
    }
  }

  /*
   * Whether a save would actually change the entry, compared against the live
   * kdbxweb entry before anything is written. A history snapshot is only taken
   * for a real change: pressing Save on an untouched form (or saving the same
   * values twice) must not fill the history list with identical copies.
   */
  function entryWouldChange(kdbxEntry, updatedFields, customFields, removedFieldNames, expiry) {
    for (var key in updatedFields) {
      var mappedKey = KDBX_FIELD_NAMES[key] || key;
      var incoming = updatedFields[key];
      // setKdbxEntryField stores '' as "no field" for the protected fields.
      if (incoming === '' && KDBX_PROTECTED_FIELDS.indexOf(mappedKey) >= 0) incoming = null;
      var stored = kdbxEntry.fields.get(mappedKey);
      if (incoming === null || incoming === undefined) {
        if (stored !== undefined) return true;
      } else if (readKdbxFieldValue(stored) !== String(incoming)) {
        return true;
      }
    }

    for (var i = 0; i < customFields.length; i++) {
      var field = customFields[i];
      if (!field || isBlockedCustomFieldName(field.name)) continue;
      var current = kdbxEntry.fields.get(field.name);
      if (field.value === null || field.value === undefined) {
        if (current !== undefined) return true;
      } else if (readKdbxFieldValue(current) !== String(field.value)) {
        return true;
      }
    }

    for (var j = 0; j < removedFieldNames.length; j++) {
      var removedName = removedFieldNames[j];
      if (!isBlockedCustomFieldName(removedName) && kdbxEntry.fields.has(removedName)) return true;
    }

    if (expiry) {
      if (!!kdbxEntry.times.expires !== !!expiry.expires) return true;
      if (expiry.expires && expiry.time) {
        var expiresAt = kdbxEntry.times.expiryTime ? new Date(kdbxEntry.times.expiryTime).getTime() : 0;
        if (expiresAt !== new Date(expiry.time).getTime()) return true;
      }
    }

    return false;
  }

  my.saveEntry = function (entryId, updatedFields, customFields, removedFieldNames, expiry, options) {
    console.log('[keepassService] saveEntry called, _db:', !!_db, '_masterKey:', !!_masterKey);
    customFields = customFields || [];
    removedFieldNames = removedFieldNames || [];
    return my.ensureDbLoaded().then(() => {
      let kdbxEntry = findKdbxEntryById(entryId);
      if (!kdbxEntry) throw new Error(i18n.t('Entry not found in database'));

      /*
       * Every save that changes something snapshots the state it replaces, the way
       * KeePass does, so an ordinary edit can be undone from the history list
       * (not just a restore). An unchanged form is skipped, so pressing Save
       * twice does not pile up identical snapshots.
       */
      if (
        options &&
        options.pushHistory &&
        entryWouldChange(kdbxEntry, updatedFields, customFields, removedFieldNames, expiry)
      ) {
        kdbxEntry.pushHistory();
        // An absent limit means KeePass's default; 0 means unlimited.
        var maxItems = _db.meta && _db.meta.historyMaxItems;
        if (maxItems === undefined || maxItems === null) maxItems = kdbxweb.Defaults.HistoryMaxItems;
        if (maxItems > 0 && kdbxEntry.history.length > maxItems) {
          kdbxEntry.history.splice(0, kdbxEntry.history.length - maxItems);
        }
      }

      /*
       * Dropping a history version travels with the same save as the form, so
       * anything the user typed after choosing Delete is written too instead of
       * being silently replaced by the version deletion.
       */
      if (options && options.deleteHistoryIndex !== undefined && options.deleteHistoryIndex !== null) {
        if (!kdbxEntry.history || !kdbxEntry.history[options.deleteHistoryIndex]) {
          throw new Error(i18n.t('History entry not found'));
        }
        kdbxEntry.history.splice(options.deleteHistoryIndex, 1);
      }

      /*
       * Removals first, then writes, so a rename (old name in
       * removedFieldNames, new name in customFields) can never delete the
       * freshly written field. Custom removals are blocked from ever touching
       * the extension-owned or built-in fields.
       */
      for (let i = 0; i < removedFieldNames.length; i++) {
        deleteKdbxCustomField(kdbxEntry, removedFieldNames[i]);
      }

      // Update fields on the kdbx entry (fields is a Map in kdbxweb).
      // setKdbxEntryField maps the extension's lowerCamel keys onto KDBX's
      // built-in field names (and repairs legacy twins) for both the set and
      // the null/undefined delete paths.
      for (let key in updatedFields) {
        setKdbxEntryField(kdbxEntry, key, updatedFields[key]);
      }

      /*
       * Custom fields are written by their EXACT name, with no key mapping and
       * no twin cleanup, honouring the caller's isProtected flag.
       */
      for (let i = 0; i < customFields.length; i++) {
        var customField = customFields[i];
        if (!customField) continue;
        setKdbxCustomField(
          kdbxEntry,
          customField.name,
          customField.value,
          customField.isProtected
        );
      }

      applyEntryExpiry(kdbxEntry, expiry);
      // A save is a modification: KeePass orders and merges entries by this stamp.
      kdbxEntry.times.lastModTime = new Date();

      return _db.save().then(function(saved) {
        console.log('[keepassService] save result type:', typeof saved, 'constructor:', saved && saved.constructor && saved.constructor.name);
        return saved;
      });
    });
  };

  /* Names reported as changed when two history snapshots are compared. */
  var HISTORY_FIELDS = ['Title', 'UserName', 'Password', 'URL', 'Notes', 'otp'];

  function historyFieldText(version, name) {
    return readKdbxFieldValue(version.fields && version.fields.get(name));
  }

  function historyExpiryValue(version) {
    var times = version.times || {};
    return times.expires ? (times.expiryTime ? new Date(times.expiryTime).getTime() : 0) : null;
  }

  /*
   * Which fields differ between two snapshots. Built-ins first, then custom
   * fields present in either one, then expiry - the order the list shows them in.
   */
  function changedHistoryFields(older, newer) {
    var changed = [];
    HISTORY_FIELDS.forEach(function (name) {
      if (historyFieldText(older, name) !== historyFieldText(newer, name)) changed.push(name);
    });
    var names = [];
    [older, newer].forEach(function (version) {
      if (!version.fields) return;
      version.fields.forEach(function (value, name) {
        if (!isHiddenCustomFieldName(name) && names.indexOf(name) < 0) names.push(name);
      });
    });
    names.forEach(function (name) {
      if (historyFieldText(older, name) !== historyFieldText(newer, name)) changed.push(name);
    });
    if (historyExpiryValue(older) !== historyExpiryValue(newer)) changed.push('expiry');
    return changed;
  }

  /*
   * Entry history lives inside the .kdbx: each <Entry> may carry a <History> list
   * of full snapshots, written by whichever client last edited it. Listing returns
   * only what the menu shows - the values are decrypted just far enough to work
   * out which fields each snapshot changed, and the full version is read when the
   * user opens it.
   */
  my.getEntryHistory = function (entryId) {
    return my.ensureDbLoaded().then(function () {
      var entry = findKdbxEntryById(entryId);
      if (!entry) throw new Error(i18n.t('Entry not found in database'));
      var history = entry.history || [];
      return history.map(function (version, index) {
        var times = version.times || {};
        return {
          index: index,
          time: times.lastModTime ? times.lastModTime.toISOString() : null,
          // What the edit that produced this snapshot touched, worked out against
          // the snapshot before it. The oldest one has no predecessor to compare
          // with, so it carries no list.
          changedFields: index > 0 ? changedHistoryFields(history[index - 1], version) : [],
        };
      });
    });
  };

  /*
   * The live entry's creation time. The history menu shows it beside "Current
   * version" only when the entry has no snapshots at all; with snapshots the
   * newest one is already the previous modification time, so a second stamp
   * would be redundant.
   */
  my.getEntryCreationTime = function (entryId) {
    return my.ensureDbLoaded().then(function () {
      var entry = findKdbxEntryById(entryId);
      if (!entry) throw new Error(i18n.t('Entry not found in database'));
      var time = entry.times && entry.times.creationTime;
      return time ? new Date(time).toISOString() : null;
    });
  };

  my.getHistoryVersion = function (entryId, index) {
    return my.ensureDbLoaded().then(function () {
      var entry = findKdbxEntryById(entryId);
      var version = entry && entry.history && entry.history[index];
      if (!version) throw new Error(i18n.t('History entry not found'));
      var fields = version.fields || new Map();
      var customFields = [];
      fields.forEach(function (value, name) {
        if (isHiddenCustomFieldName(name)) return;
        customFields.push({
          name: name,
          value: readKdbxFieldValue(value),
          isProtected: isProtectedKdbxValue(value),
        });
      });
      return {
        time: version.times && version.times.lastModTime
          ? version.times.lastModTime.toISOString()
          : null,
        title: readKdbxFieldValue(fields.get('Title')),
        userName: readKdbxFieldValue(fields.get('UserName')),
        url: readKdbxFieldValue(fields.get('URL')),
        notes: readKdbxFieldValue(fields.get('Notes')),
        password: readKdbxFieldValue(fields.get('Password')),
        otp: readKdbxFieldValue(fields.get('otp')),
        expires: !!(version.times && version.times.expires),
        expiry: version.times && version.times.expiryTime
          ? version.times.expiryTime.toISOString()
          : null,
        customFields: customFields,
      };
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

  /*
   * Rebuild the entry/group view from the database already in memory.
   *
   * After a save the in-memory _db is authoritative. Re-downloading instead used to
   * race WebDAV's eventual consistency: an upload can take a moment to become
   * visible to the next GET, so the refresh brought back the *previous* revision and
   * a freshly created group (or rename/delete) vanished until the popup was reopened.
   */
  /* True when the parsed database is in memory for this page. */
  my.isDbLoaded = function () {
    return !!_db;
  };

  /*
   * Switching the selected database inside the popup keeps this singleton alive,
   * so the decrypted database and the master key of the *previous* file would
   * otherwise carry over into saves for the new one. Drop both; the next unlock
   * loads the new file from scratch.
   */
  my.resetForDatabaseSwitch = function () {
    _db = null;
    _masterKey = null;
    // The recorded ETag/hash belong to the database that was open. With several
    // databases the next download must not be compared against the previous one.
    setLastDb({});
  };

  my.reparseLocal = function () {
    if (!_db) return Promise.resolve([]);
    return Promise.resolve(
      processReferences(parseKdbxDb(_db.groups), _db.header.versionMajor)
    );
  };

  /*
   * File System Access permissions must be granted to the document that uses them,
   * and a popup is a fresh document on every open. Chrome therefore needs one click
   * before the local database file can be read again; the unlock screen shows a
   * button that calls this.
   */
  my.grantLocalFilePermission = function () {
    var manager = passwordFileStoreRegistry.listFileManagers().filter(function (fileManager) {
      return fileManager.key === 'localfile';
    })[0];
    if (!manager || typeof manager.requestPermission !== 'function') {
      return Promise.reject(new Error(i18n.t('Local file provider is unavailable.')));
    }
    // Ask for the database that is actually selected, not for "the" local file.
    return settings.getCurrentDatabaseChoice().then(function (choice) {
      return manager.requestPermission(choice ? choice.passwordFile : undefined);
    });
  };

  my.refreshFromServer = function () {
    _db = null;
    return my.ensureDbLoaded().then(function () {
      var entries = parseKdbxDb(_db.groups);
      return processReferences(entries, _db.header.versionMajor);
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

  /*
   * Like refreshFromServer(), but resolves to null (keep the cached entries)
   * when the server answers 304 Not Modified, or when the downloaded bytes are
   * identical to the file the cached entries came from.
   */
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
          _db = null;
          return my.ensureDbLoaded(res.data).then(function () {
            setLastDb(state);
            return processReferences(parseKdbxDb(_db.groups), _db.header.versionMajor);
          });
        });
      });
    });
  };

  // Groups mirrored to storage.local. The popup usually opens with the database
  // not loaded (entries come from the cache), and getGroups() would then be empty:
  // a group with no entries exists in the file but never shows up in the pickers.
  // Objects (not names) are stored so UUID identity survives a popup reopen.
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
        // Upgrade path: older installs stored a flat array of names. Keep those
        // as nameless-UUID rows so the pickers still work until the DB is loaded.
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
    if (!_db) {
      // Preserve UUIDs captured from the last live parse; only legacy caches
      // have uuid: null, which callers treat as the name-based fallback.
      return _knownGroups.map(cachedGroup);
    }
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
      // Skip Root and the recycle bin (with everything inside it: deleted items are
      // not groups the pickers or the tree may offer), but still traverse Root.
      if (isRecycleBin(group)) return;
      if (!isRoot) {
        result.push({
          uuid: groupUuidString(group),
          name: name,
          parentUuid: parentUuid,
          path: path,
        });
      }
      // The root's own name is not part of its descendants' paths.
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

  /* ---------------------------------------------------- recycle bin public API */

  /* What the database view needs to draw the recycle bin: the switch and its size. */
  my.getRecycleBinInfo = function () {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        var bin = recycleBinGroup();
        return {
          enabled: !!enabled,
          exists: !!bin,
          name: bin ? bin.name || '' : '',
          // Where the bin lives, so the view can place its row under that group.
          parentUuid: bin ? groupUuidString(bin.parentGroup) : null,
          entryCount: bin ? countEntriesDeep(bin) : 0,
          groupCount: bin ? countGroupsDeep(bin) : 0,
        };
      });
    });
  };

  /*
   * Creates the bin when the setting is on and the file has none yet, so the row is
   * there before the first delete. Writes only in that case.
   */
  my.ensureRecycleBin = function () {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        if (!enabled || recycleBinGroup()) return null;
        _db.createRecycleBin();
        return _db.save();
      });
    });
  };

  /* The bin's own items: deleted groups (with the subtree they dragged along) and
     deleted entries. */
  my.getRecycleBinContents = function () {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) return { groups: [], entries: [] };
      var groups = bin.groups.map(function (group) {
        return {
          uuid: groupUuidString(group),
          name: group.name || '',
          entryCount: countEntriesDeep(group),
          groupCount: countGroupsDeep(group),
        };
      });
      var entries = bin.entries.map(function (entry) {
        return {
          id:
            entry.uuid && !entry.uuid.empty
              ? convertArrayToUUID(Base64.decode(entry.uuid.id))
              : null,
          title: readKdbxFieldValue(entry.fields.get('Title')),
          userName: readKdbxFieldValue(entry.fields.get('UserName')),
          // The row falls back to the URL when a deleted entry has no title.
          url: readKdbxFieldValue(entry.fields.get('URL')),
          // When the 90-day purge will take it away, so the bin view can show it.
          deletedAt:
            entry.times && entry.times.deletedTime
              ? new Date(entry.times.deletedTime).toISOString()
              : null,
        };
      });
      return { groups: groups, entries: entries };
    });
  };

  /*
   * What a deleted group still holds, flattened for the bin view: its sub-groups and
   * entries, with a depth so the rows can be indented. Reading them is all the bin
   * offers - restoring the deleted group brings the whole subtree back at once.
   */
  my.getRecycleBinGroupContents = function (uuid) {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) throw new Error(i18n.t('Recycle bin not found'));
      var group = findGroupByUuidIn(bin.groups, uuid);
      if (!group) throw new Error(i18n.t('Item not found in the recycle bin'));
      var rows = [];
      function walk(current, depth) {
        current.groups.forEach(function (child) {
          rows.push({
            type: 'group',
            uuid: groupUuidString(child),
            name: child.name || '',
            depth: depth,
            entryCount: countEntriesDeep(child),
            groupCount: countGroupsDeep(child),
          });
          walk(child, depth + 1);
        });
        current.entries.forEach(function (entry) {
          rows.push({
            type: 'entry',
            id:
              entry.uuid && !entry.uuid.empty
                ? convertArrayToUUID(Base64.decode(entry.uuid.id))
                : null,
            title: readKdbxFieldValue(entry.fields.get('Title')),
            userName: readKdbxFieldValue(entry.fields.get('UserName')),
            url: readKdbxFieldValue(entry.fields.get('URL')),
            depth: depth,
          });
        });
      }
      walk(group, 0);
      return rows;
    });
  };

  /*
   * Moves one item out of the bin. KDBX records where it came from (the
   * previousParentGroup field), so it goes back there when that group still exists
   * and is not itself in the bin.
   *
   * An entry that went into the bin together with its group has no record of its
   * own - only the deleted group does - so the nearest ancestor inside the bin is
   * asked where it came from. Without that, restoring a single entry would drop it
   * in the default group instead of beside the group it used to live in.
   */
  my.restoreRecycleBinItem = function (kind, id) {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) throw new Error(i18n.t('Recycle bin not found'));
      var item =
        kind === 'group' ? findGroupByUuidIn(bin.groups, id) : findEntryInGroupTree(bin, id);
      if (!item) throw new Error(i18n.t('Item not found in the recycle bin'));

      function outsideBin(group) {
        return group && !isInRecycleBin(group) ? group : null;
      }
      function originOf(object) {
        return object && object.previousParentGroup
          ? findGroupByUuid(String(object.previousParentGroup))
          : null;
      }

      var target = outsideBin(originOf(item));
      if (!target) {
        for (var ancestor = item.parentGroup; ancestor && ancestor !== bin; ancestor = ancestor.parentGroup) {
          target = outsideBin(originOf(ancestor));
          if (target) break;
        }
      }
      if (!target) target = _db.getDefaultGroup();

      _db.move(item, target);
      return _db.save();
    });
  };

  /* Empties the bin for good. */
  my.emptyRecycleBin = function () {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) throw new Error(i18n.t('Recycle bin not found'));
      bin.entries.splice(0, bin.entries.length);
      bin.groups.splice(0, bin.groups.length);
      return _db.save();
    });
  };

  /*
   * Batch operations for the bin view. Both take [{kind: 'entry'|'group', id}]
   * and act on every item in one database save, so restoring ten entries does
   * not write the vault ten times.
   */
  my.restoreRecycleBinItems = function (items) {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) throw new Error(i18n.t('Recycle bin not found'));
      var acted = 0;
      (items || []).forEach(function (ref) {
        if (!ref) return;
        var item =
          ref.kind === 'group'
            ? findGroupByUuidIn(bin.groups, ref.id)
            : findEntryInGroupTree(bin, ref.id);
        if (!item) return;

        function outsideBin(group) {
          return group && !isInRecycleBin(group) ? group : null;
        }
        function originOf(object) {
          return object && object.previousParentGroup
            ? findGroupByUuid(String(object.previousParentGroup))
            : null;
        }

        var target = outsideBin(originOf(item));
        if (!target) {
          for (
            var ancestor = item.parentGroup;
            ancestor && ancestor !== bin;
            ancestor = ancestor.parentGroup
          ) {
            target = outsideBin(originOf(ancestor));
            if (target) break;
          }
        }
        if (!target) target = _db.getDefaultGroup();
        _db.move(item, target);
        acted++;
      });
      if (!acted) return null;
      return _db.save();
    });
  };

  /* Permanently removes the given bin items (no second recycle-bin hop). */
  my.deleteRecycleBinItems = function (items) {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) throw new Error(i18n.t('Recycle bin not found'));
      var acted = 0;
      (items || []).forEach(function (ref) {
        if (!ref) return;
        var item =
          ref.kind === 'group'
            ? findGroupByUuidIn(bin.groups, ref.id)
            : findEntryInGroupTree(bin, ref.id);
        if (!item) return;
        removePermanently(item);
        acted++;
      });
      if (!acted) return null;
      return _db.save();
    });
  };

  /*
   * Collapses duplicate combinations in the live database: several entries
   * with exactly the same URL, username AND password (every part non-empty,
   * compared with the same normalisation as the save flow) keep only the most
   * recently modified one; the rest move into the recycle bin. Duplicates
   * inside the bin are untouched.
   */
  my.dedupeEntries = function () {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        applyRecycleBinFlag(enabled);
        var groups = [];
        _db.groups.forEach(function (g) {
          walkLiveGroups(g, groups);
        });
        var byKey = {};
        var duplicates = 0;
        groups.forEach(function (group) {
          group.entries.slice().forEach(function (entry) {
            if (!entry.uuid || entry.uuid.empty || isInRecycleBin(entry)) return;
            var url = normalizeLoginUrl(kdbxFieldText(entry, 'URL'));
            var user = String(kdbxFieldText(entry, 'UserName')).trim();
            var password = kdbxFieldText(entry, 'Password');
            if (!url || !user || !password) return;
            var key = url + '\u0000' + user.toLowerCase() + '\u0000' + password;
            var modAt = entry.times && entry.times.lastModTime
              ? new Date(entry.times.lastModTime).getTime()
              : 0;
            var prev = byKey[key];
            if (!prev) {
              byKey[key] = { entry: entry, modAt: modAt };
              return;
            }
            // Keep the newer one; the older twin goes to the bin.
            if (modAt >= prev.modAt) {
              _db.remove(prev.entry);
              byKey[key] = { entry: entry, modAt: modAt };
            } else {
              _db.remove(entry);
            }
            duplicates++;
          });
        });
        if (!duplicates) return { duplicates: 0, buffer: null };
        return _db.save().then(function (buffer) {
          return { duplicates: duplicates, buffer: buffer };
        });
      });
    });
  };

  /*
   * Drops recycle-bin entries older than `days` (90 by default). KDBX stamps
   * every entry moved into the bin with a deletedTime; entries without one are
   * left alone. Resolves to the number purged plus a save buffer when anything
   * changed, so callers write the vault only when needed.
   */
  my.purgeExpiredRecycleBin = function (days) {
    return my.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup();
      if (!bin) return { deleted: 0 };
      var cutoff = Date.now() - (days || 90) * 86400000;
      var deleted = 0;
      bin.entries.slice().forEach(function (entry) {
        var deletedAt =
          entry.times && entry.times.deletedTime
            ? new Date(entry.times.deletedTime).getTime()
            : null;
        if (deletedAt !== null && !isNaN(deletedAt) && deletedAt <= cutoff) {
          removePermanently(entry);
          deleted++;
        }
      });
      if (!deleted) return { deleted: 0 };
      return _db.save().then(function (buffer) {
        return { deleted: deleted, buffer: buffer };
      });
    });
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
   * Same rule as deleteEntry: a group (with everything inside it) moves into the
   * recycle bin while the feature is on, and a group that is already in the bin is
   * removed for good.
   */
  my.deleteGroup = function (uuidOrName) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        applyRecycleBinFlag(enabled);
        var group = resolveGroup(uuidOrName);
        if (!group) throw new Error(i18n.t('Group not found'));
        if (isInRecycleBin(group)) removePermanently(group);
        else _db.remove(group);
        return _db.save();
      });
    });
  };

  my.addEntry = function (uuidOrGroupName, fields, customFields, expiry) {
    customFields = customFields || [];
    return my.ensureDbLoaded().then(function () {
      // UUID first (new callers), then the legacy name fallback.
      var group = resolveGroup(uuidOrGroupName) || _db.getDefaultGroup();
      var entry = _db.createEntry(group);
      // Reuse the shared KDBX mapping so add and save cannot drift again.
      // Only non-empty values are written (createEntry already seeds the
      // built-in fields), matching the previous hand-written if-chain.
      for (var key in fields) {
        if (!fields[key]) continue;
        setKdbxEntryField(entry, key, fields[key]);
      }
      // User-defined custom fields are written by their exact name on the new
      // entry, honouring the caller-provided isProtected flag.
      for (var c = 0; c < customFields.length; c++) {
        var customField = customFields[c];
        if (!customField) continue;
        setKdbxCustomField(
          entry,
          customField.name,
          customField.value,
          customField.isProtected
        );
      }
      applyEntryExpiry(entry, expiry);
      return _db.save();
    });
  };

  /*
   * Duplicate key for the CSV import: same saved URL *and* username means "this
   * login is already there". A URL without scheme would never match its saved
   * twin written with one, so the comparison runs on trimmed, lowercased
   * values. Both halves empty cannot identify anything, so it never counts.
   */
  function importDuplicateKey(url, userName) {
    var u = String(url == null ? '' : url).trim().toLowerCase();
    var n = String(userName == null ? '' : userName).trim();
    if (!u && !n) return null;
    return u + '\n' + n;
  }

  /*
   * Resolves a slash-separated group path ("Internet/Email") from the import
   * root down, creating any missing level. Group creation is in-memory only —
   * one _db.save() at the end persists the whole import. The cache keeps a
   * hundred rows with the same folder from walking the tree a hundred times.
   */
  var importGroupCache = {};
  function resolveImportGroup(pathText) {
    var segments = String(pathText == null ? '' : pathText)
      .split(/[\\/]/)
      .map(function (segment) {
        return segment.trim();
      })
      .filter(Boolean);
    var current = _db.getDefaultGroup();
    if (!segments.length) return current;
    var cacheKey = segments.join('/');
    if (importGroupCache[cacheKey]) return importGroupCache[cacheKey];
    segments.forEach(function (segment) {
      var child = null;
      for (var i = 0; i < current.groups.length; i++) {
        if (current.groups[i].name === segment) {
          child = current.groups[i];
          break;
        }
      }
      current = child || _db.createGroup(current, segment);
    });
    importGroupCache[cacheKey] = current;
    return current;
  }

  /*
   * Batch import used by the settings page's CSV import. Rows come from
   * lib/csvImport.js; entries already present in the database (the parsed
   * list the caller holds) and rows imported earlier in this same batch both
   * count as duplicates when skipDuplicates is on. All entries are created on
   * the in-memory database and persisted by a single save.
   *
   * Resolves { buffer, imported, skipped }; buffer is null when nothing was
   * imported, so the caller can skip the write-back entirely.
   */
  my.importEntries = function (rows, options) {
    return my.ensureDbLoaded().then(function () {
      var opts = options || {};
      var seen = {};
      (opts.existingEntries || []).forEach(function (existing) {
        var key = importDuplicateKey(existing.url, existing.userName);
        if (key) seen[key] = true;
      });
      importGroupCache = {};
      var imported = 0;
      var skipped = 0;
      (rows || []).forEach(function (row) {
        var userName = String(row.userName || '').slice(0, 512);
        var password = String(row.password || '').slice(0, 1024);
        if (!userName && !password) return;
        var key = importDuplicateKey(row.url, userName);
        if (opts.skipDuplicates && key && seen[key]) {
          skipped++;
          return;
        }
        var group = resolveImportGroup(row.group);
        var entry = _db.createEntry(group);
        // Same write path as addEntry: non-empty values only, protection and
        // the built-in name mapping handled by setKdbxEntryField.
        if (row.title) setKdbxEntryField(entry, 'title', String(row.title).slice(0, 512));
        if (userName) setKdbxEntryField(entry, 'userName', userName);
        if (password) setKdbxEntryField(entry, 'password', password);
        if (row.url) setKdbxEntryField(entry, 'url', String(row.url).slice(0, 2048));
        if (row.notes) setKdbxEntryField(entry, 'notes', String(row.notes).slice(0, 4096));
        if (row.otp) setKdbxEntryField(entry, 'otp', String(row.otp).slice(0, 2048));
        if (key) seen[key] = true;
        imported++;
      });
      if (!imported) {
        return { buffer: null, imported: imported, skipped: skipped };
      }
      return _db.save().then(function (buffer) {
        return { buffer: buffer, imported: imported, skipped: skipped };
      });
    });
  };

  /*
   * Deleting goes through the file's own recycle bin when the feature is on, and
   * removes the entry for good when it is off - the same rule KeePass applies. An
   * entry that is already in the bin has nowhere further to go, so a second delete
   * is permanent.
   */
  my.deleteEntry = function (entryId) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        applyRecycleBinFlag(enabled);
        var entry = findKdbxEntryById(entryId);
        if (!entry) throw new Error(i18n.t('Entry not found in database'));
        if (isInRecycleBin(entry)) removePermanently(entry);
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
   * Batch operations for the manage-passwords page. All of them mutate the
   * in-memory database once and save once, so a hundred selected entries cost
   * one write, not a hundred. Entries that vanished since the list was read
   * are skipped silently; the caller gets the number that actually acted.
   */
  my.deleteEntries = function (entryIds) {
    return my.ensureDbLoaded().then(function () {
      return settings.getSetRecycleBinEnabled().then(function (enabled) {
        applyRecycleBinFlag(enabled);
        var acted = 0;
        (entryIds || []).forEach(function (id) {
          var entry = findKdbxEntryById(id);
          if (!entry) return;
          if (isInRecycleBin(entry)) removePermanently(entry);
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
        // mutation (remove, history, ...), so the back-reference must follow
        // the new container or the next delete silently does nothing.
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

  /*
   * The entries the export needs, with protected values decrypted: the caller
   * (the manage page) formats them into CSV. The decrypted rows never persist
   * anywhere — they live in this call's return value only.
   */
  my.exportEntries = function (entryIds) {
    return my.ensureDbLoaded().then(function () {
      var wanted = {};
      var all = entryIds && entryIds.length;
      (entryIds || []).forEach(function (id) {
        wanted[id] = true;
      });
      var rows = [];
      function walk(group, path) {
        var name = (group && group.name) || '';
        var groupPath = path ? path + '/' + name : name;
        (group.entries || []).forEach(function (e) {
          if (e.uuid && !e.uuid.empty) {
            var id = convertArrayToUUID(Base64.decode(e.uuid.id));
            if (all && !wanted[id]) return;
            var get = function (field) {
              var value = e.fields.get(field);
              if (value === undefined) return '';
              if (value && typeof value.getText === 'function') return value.getText();
              return String(value);
            };
            rows.push({
              group: groupPath,
              title: get('Title'),
              userName: get('UserName'),
              password: get('Password'),
              url: get('URL'),
              notes: get('Notes'),
            });
          }
        });
        (group.groups || []).forEach(function (sub) {
          walk(sub, groupPath);
        });
      }
      _db.groups.forEach(function (g) {
        walk(g, '');
      });
      return rows;
    });
  };

  /* Two login URLs match after the usual normalisation: scheme and host
   * lowercased, query/fragment dropped, trailing slashes ignored. Chrome's own
   * password manager compares sites the same way. */
  function normalizeLoginUrl(value) {
    var raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    try {
      var parsed = new URL(raw);
      var path = parsed.pathname.replace(/\/+$/, '');
      return (parsed.protocol + '//' + parsed.host + path).toLowerCase();
    } catch (e) {
      return raw.toLowerCase().replace(/\/+$/, '');
    }
  }

  function kdbxFieldText(entry, name) {
    var value = entry.fields.get(name);
    if (value === undefined) return '';
    if (value && typeof value.getText === 'function') return value.getText();
    return String(value);
  }

  /*
   * Finds the saved entry a just-submitted login belongs to: same normalised
   * URL and the same username. The save window uses this to choose between
   * "already saved" (password matches too), "update the password" and "save as
   * new". Entries in the recycle bin never match.
   */
  my.findMatchingEntry = function (url, userName, password) {
    return my.ensureDbLoaded().then(function () {
      var targetUrl = normalizeLoginUrl(url);
      var targetUser = String(userName == null ? '' : userName).trim();
      if (!targetUrl && !targetUser) return null;
      var found = null;
      function walk(group, path) {
        if (found) return;
        var name = (group && group.name) || '';
        var groupPath = path ? path + '/' + name : name;
        (group.entries || []).forEach(function (e) {
          if (found || !e.uuid || e.uuid.empty) return;
          if (isInRecycleBin(e)) return;
          if (normalizeLoginUrl(kdbxFieldText(e, 'URL')) !== targetUrl) return;
          if (String(kdbxFieldText(e, 'UserName')).trim() !== targetUser) return;
          found = {
            id: convertArrayToUUID(Base64.decode(e.uuid.id)),
            title: kdbxFieldText(e, 'Title'),
            groupPath: groupPath,
            passwordMatches: kdbxFieldText(e, 'Password') === String(password == null ? '' : password),
          };
        });
        (group.groups || []).forEach(function (sub) {
          walk(sub, groupPath);
        });
      }
      _db.groups.forEach(function (g) {
        walk(g, '');
      });
      return found;
    });
  };

  return my;
}

export { KeepassService };
