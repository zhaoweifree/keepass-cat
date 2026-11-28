'use strict';
/**
 * Recycle-bin helpers and public methods extracted from keepassService.js.
 * The bin is a normal KDBX group flagged by meta.recycleBinUuid, as used by
 * KeePass and KeePassXC.
 */
import * as Base64 from 'base64-arraybuffer';
import kdbxweb from 'kdbxweb';
import { DAY_MS, RECYCLE_BIN_PURGE_DEFAULT_DAYS } from '../../src/lib/constants.js';
import { convertArrayToUUID } from './parsing.js';
import { readKdbxFieldValue } from './fieldMapping.js';

export function recycleBinGroup(ctx) {
  var db = ctx.getDb();
  if (!db || !db.meta || !db.meta.recycleBinEnabled || !db.meta.recycleBinUuid) return null;
  return ctx.findGroupByUuid(String(db.meta.recycleBinUuid));
}

/* Whether a group sits in the recycle-bin subtree (the bin itself counts). */
export function groupInBin(group, binUuid, ctx) {
  var current = group;
  while (current) {
    if (ctx.groupUuidString(current) === binUuid) return true;
    current = current.parentGroup;
  }
  return false;
}

/* Whether an entry or group is already inside the recycle bin. */
export function isInRecycleBin(object, ctx) {
  var bin = recycleBinGroup(ctx);
  if (!bin || !object || !object.parentGroup) return false;
  return groupInBin(object.parentGroup, ctx.groupUuidString(bin), ctx);
}

/* Points the file's own flag at the setting before a delete. */
export function applyRecycleBinFlag(enabled, ctx) {
  var db = ctx.getDb();
  if (!db) return;
  if (enabled) db.createRecycleBin();
  else db.meta.recycleBinEnabled = false;
}

export function countEntriesDeep(group) {
  var total = group.entries.length;
  for (var i = 0; i < group.groups.length; i++) total += countEntriesDeep(group.groups[i]);
  return total;
}

export function countGroupsDeep(group) {
  var total = group.groups.length;
  for (var i = 0; i < group.groups.length; i++) total += countGroupsDeep(group.groups[i]);
  return total;
}

/* Removes an object from its parent without going through the recycle bin. */
export function removePermanently(object) {
  if (!object || !object.parentGroup) return false;
  var container =
    object instanceof kdbxweb.KdbxGroup ? object.parentGroup.groups : object.parentGroup.entries;
  var index = container.indexOf(object);
  if (index < 0) return false;
  container.splice(index, 1);
  return true;
}

/* Finds a raw entry by its extension id inside one group subtree. */
export function findEntryInGroupTree(group, id) {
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
export function walkLiveGroups(group, out, ctx) {
  if (!group || isInRecycleBin(group, ctx)) return;
  out.push(group);
  (group.groups || []).forEach(function (sub) {
    walkLiveGroups(sub, out, ctx);
  });
}

export function createRecycleBinMethods(ctx) {
  var my = {};

  my.getRecycleBinInfo = function () {
    return ctx.ensureDbLoaded().then(function () {
      return ctx.settings.getSetRecycleBinEnabled().then(function (enabled) {
        var bin = recycleBinGroup(ctx);
        return {
          enabled: !!enabled,
          exists: !!bin,
          name: bin ? bin.name || '' : '',
          parentUuid: bin ? ctx.groupUuidString(bin.parentGroup) : null,
          entryCount: bin ? countEntriesDeep(bin) : 0,
          groupCount: bin ? countGroupsDeep(bin) : 0,
        };
      });
    });
  };

  my.ensureRecycleBin = function () {
    return ctx.ensureDbLoaded().then(function () {
      return ctx.settings.getSetRecycleBinEnabled().then(function (enabled) {
        var db = ctx.getDb();
        if (!enabled || recycleBinGroup(ctx)) return null;
        db.createRecycleBin();
        return db.save();
      });
    });
  };

  my.getRecycleBinContents = function () {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) return { groups: [], entries: [] };
      var groups = bin.groups.map(function (group) {
        return {
          uuid: ctx.groupUuidString(group),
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
          url: readKdbxFieldValue(entry.fields.get('URL')),
          deletedAt:
            entry.times && entry.times.deletedTime
              ? new Date(entry.times.deletedTime).toISOString()
              : null,
        };
      });
      return { groups: groups, entries: entries };
    });
  };

  my.getRecycleBinGroupContents = function (uuid) {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) throw new Error(ctx.i18n.t('Recycle bin not found'));
      var group = ctx.findGroupByUuidIn(bin.groups, uuid);
      if (!group) throw new Error(ctx.i18n.t('Item not found in the recycle bin'));
      var rows = [];
      function walk(current, depth) {
        current.groups.forEach(function (child) {
          rows.push({
            type: 'group',
            uuid: ctx.groupUuidString(child),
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
   * Moves one item out of the bin. KDBX records the previous parent, so it
   * goes back there when that group still exists outside the bin; entries
   * deleted with their group inherit the nearest ancestor's origin.
   */
  function restoreTarget(item, bin) {
    function outsideBin(group) {
      return group && !isInRecycleBin(group, ctx) ? group : null;
    }
    function originOf(object) {
      return object && object.previousParentGroup
        ? ctx.findGroupByUuid(String(object.previousParentGroup))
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
    return target || ctx.getDb().getDefaultGroup();
  }

  my.restoreRecycleBinItem = function (kind, id) {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) throw new Error(ctx.i18n.t('Recycle bin not found'));
      var item =
        kind === 'group' ? ctx.findGroupByUuidIn(bin.groups, id) : findEntryInGroupTree(bin, id);
      if (!item) throw new Error(ctx.i18n.t('Item not found in the recycle bin'));
      ctx.getDb().move(item, restoreTarget(item, bin));
      return ctx.getDb().save();
    });
  };

  my.emptyRecycleBin = function () {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) throw new Error(ctx.i18n.t('Recycle bin not found'));
      bin.entries.splice(0, bin.entries.length);
      bin.groups.splice(0, bin.groups.length);
      return ctx.getDb().save();
    });
  };

  my.restoreRecycleBinItems = function (items) {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) throw new Error(ctx.i18n.t('Recycle bin not found'));
      var acted = 0;
      (items || []).forEach(function (ref) {
        if (!ref) return;
        var item =
          ref.kind === 'group'
            ? ctx.findGroupByUuidIn(bin.groups, ref.id)
            : findEntryInGroupTree(bin, ref.id);
        if (!item) return;
        ctx.getDb().move(item, restoreTarget(item, bin));
        acted++;
      });
      if (!acted) return null;
      return ctx.getDb().save();
    });
  };

  my.deleteRecycleBinItems = function (items) {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) throw new Error(ctx.i18n.t('Recycle bin not found'));
      var acted = 0;
      (items || []).forEach(function (ref) {
        if (!ref) return;
        var item =
          ref.kind === 'group'
            ? ctx.findGroupByUuidIn(bin.groups, ref.id)
            : findEntryInGroupTree(bin, ref.id);
        if (!item) return;
        removePermanently(item);
        acted++;
      });
      if (!acted) return null;
      return ctx.getDb().save();
    });
  };

  /*
   * Drops recycle-bin entries older than `days`. KDBX stamps every entry moved
   * into the bin with a deletedTime; entries without one are left alone.
   * Resolves the number purged plus a save buffer when anything changed.
   */
  my.purgeExpiredRecycleBin = function (days) {
    return ctx.ensureDbLoaded().then(function () {
      var bin = recycleBinGroup(ctx);
      if (!bin) return { deleted: 0 };
      var cutoff = Date.now() - (days || RECYCLE_BIN_PURGE_DEFAULT_DAYS) * DAY_MS;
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
      return ctx.getDb().save().then(function (buffer) {
        return { deleted: deleted, buffer: buffer };
      });
    });
  };

  return my;
}
