'use strict';
/**
 * KDBX -> parsed-entry conversion and reference resolution.
 *
 * Extracted from keepassService.js verbatim apart from turning the old closure
 * state (`_db`, `keepassReference`) into explicit dependencies.
 */
import * as Base64 from 'base64-arraybuffer';
import Case from 'case';
import kdbxweb from 'kdbxweb';
import { KDBX_LEGACY_FIELD_TWINS, migrateLegacyFieldTwins, protectedValueToJSON } from './fieldMapping.js';

export function convertArrayToUUID(arr) {
  var int8Arr = new Uint8Array(arr);
  var result = new Array(int8Arr.byteLength * 2);
  for (var i = 0; i < int8Arr.byteLength; i++) {
    var hexit = int8Arr[i].toString(16).toUpperCase();
    result[i * 2] = hexit.length == 2 ? hexit : '0' + hexit;
  }
  return result.join('');
}

function addParsedKdbxField(entry, key, field) {
  const camelKey = Case.camel(key);
  if (typeof field === 'object') {
    entry.protectedData[camelKey] = protectedValueToJSON(field);
  } else {
    entry.keys.push(camelKey);
    entry[camelKey] = field;
  }
}

/*
 * Takes a kdbxweb group tree and transforms it into the extension's parsed
 * entry list. `ctx` supplies the live db and the UUID-string helper that used
 * to be closure state inside KeepassService.
 */
export function parseKdbxDb(groups, ctx) {
  var repairCounter = { count: 0 };
  var parentPath = '';
  var db = ctx.getDb ? ctx.getDb() : null;
  // The default group is the tree root. It is skipped by the pickers, so its
  // name is not part of its children's paths.
  var rootGroup = db ? db.getDefaultGroup() : groups[0] || null;
  // Deleted items never reach the cache, even when the recycle-bin flag is off
  // but the group is still in the file.
  var binUuid =
    db && db.meta && db.meta.recycleBinUuid ? String(db.meta.recycleBinUuid) : null;

  var results = [];
  function walk(groupList, path, root) {
    for (var i = 0; i < groupList.length; i++) {
      var group = groupList[i];
      if (binUuid && ctx.groupUuidString(group) === binUuid) continue;

      var groupName = group.name || 'Root';
      var isRoot = group === root;
      var groupPath = isRoot ? groupName : path ? path + '/' + groupName : groupName;
      var childPath = isRoot ? '' : groupPath;

      if (group.groups.length > 0) walk(group.groups, childPath, root);

      for (var j = 0; j < group.entries.length; j++) {
        var db_entry = group.entries[j];
        var entry = {
          protectedData: {},
          keys: [],
        };

        entry.searchable = true;
        if (group.enableSearching === false) entry.searchable = false;
        entry.groupIconId = group.icon;
        entry.keys.push('groupName');
        entry.groupName = groupName;
        entry.groupUuid = ctx.groupUuidString(group);
        entry.groupPath = groupPath;
        if (entry.searchable) results.push(entry);

        if (db_entry.uuid && db_entry.uuid.empty == false) {
          entry.id = convertArrayToUUID(Base64.decode(db_entry.uuid.id));
        }
        if (db_entry.icon) entry.iconId = db_entry.icon;
        if (db_entry.tags.length > 0) {
          var tagstring = '';
          for (let k = 0; k < db_entry.tags.length; k++) tagstring += db_entry.tags[k] + ',';
          entry.tags = tagstring;
          entry.keys.push('tags');
        }

        if (db_entry.fields) {
          if (migrateLegacyFieldTwins(db_entry)) repairCounter.count++;
          /*
           * Case.camel collapses `Title` and its legacy twin `title` onto the
           * same key. Apply built-ins first, twins second, as a safety net;
           * migration above has already removed the twins.
           */
          const twinNames = Object.values(KDBX_LEGACY_FIELD_TWINS);
          for (const [key, field] of db_entry.fields) {
            if (twinNames.indexOf(key) >= 0) continue;
            addParsedKdbxField(entry, key, field);
          }
          for (const [key, field] of db_entry.fields) {
            if (twinNames.indexOf(key) < 0) continue;
            addParsedKdbxField(entry, key, field);
          }
        }

        if (db_entry.times) {
          entry.expires = !!db_entry.times.expires;
          if (db_entry.times.expires) {
            let expiry_date = Date.parse(db_entry.times.expiryTime);
            entry.expiry = db_entry.times.expiryTime.toString();
            entry.is_expired = Date.now() - expiry_date > 0;
            entry.keys.push('expiry');
          }
        }
      }
    }
  }

  walk(groups, parentPath, rootGroup);

  if (repairCounter.count > 0) {
    console.log(
      '[keepassService] repaired ' +
        repairCounter.count +
        ' polluted entries in memory (persisted on the next save)'
    );
  }
  return results;
}

/*
 * Resolves KeePass references inside parsed entries. `ctx.keepassReference`
 * is the only stateful dependency; everything else is imported.
 */
export function processReferences(entries, majorVersion, ctx) {
  entries.forEach(function (entry) {
    if (entry.keys) {
      entry.keys.forEach(function (key) {
        var fieldRefs = ctx.keepassReference.hasReferences(entry[key]);
        if (fieldRefs) {
          let value = ctx.keepassReference.processAllReferences(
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
