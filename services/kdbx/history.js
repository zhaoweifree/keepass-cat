'use strict';
/**
 * Entry-history helpers and the three history-related public methods.
 * Extracted from keepassService.js with no behaviour changes.
 */
import kdbxweb from 'kdbxweb';
import { isHiddenCustomFieldName, isProtectedKdbxValue, readKdbxFieldValue } from './fieldMapping.js';

/* Names reported as changed when two history snapshots are compared. */
export const HISTORY_FIELDS = ['Title', 'UserName', 'Password', 'URL', 'Notes', 'otp'];

export function historyFieldText(version, name) {
  return readKdbxFieldValue(version.fields && version.fields.get(name));
}

export function historyExpiryValue(version) {
  var times = version.times || {};
  return times.expires ? (times.expiryTime ? new Date(times.expiryTime).getTime() : 0) : null;
}

/*
 * Which fields differ between two snapshots: built-ins first, then custom
 * fields present in either one, then expiry — the order the list shows them in.
 */
export function changedHistoryFields(older, newer) {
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
 * Every save that changes something snapshots the state it replaces. An
 * unchanged form is skipped, so pressing Save twice does not pile up identical
 * snapshots. An absent limit means KeePass's default; 0 means unlimited.
 */
export function maybePushHistory(kdbxEntry, db, changed) {
  if (!changed) return;
  kdbxEntry.pushHistory();
  var maxItems = db && db.meta && db.meta.historyMaxItems;
  if (maxItems === undefined || maxItems === null) maxItems = kdbxweb.Defaults.HistoryMaxItems;
  if (maxItems > 0 && kdbxEntry.history.length > maxItems) {
    kdbxEntry.history.splice(0, kdbxEntry.history.length - maxItems);
  }
}

/*
 * Dropping a history version travels with the same save as the form, so
 * anything typed after choosing Delete is written too instead of being
 * silently replaced by the version deletion.
 */
export function deleteHistoryAt(kdbxEntry, index, i18n) {
  if (index === undefined || index === null) return;
  if (!kdbxEntry.history || !kdbxEntry.history[index]) {
    throw new Error(i18n.t('History entry not found'));
  }
  kdbxEntry.history.splice(index, 1);
}

export function createHistoryMethods(ctx) {
  var my = {};

  my.getEntryHistory = function (entryId) {
    return ctx.ensureDbLoaded().then(function () {
      var entry = ctx.findKdbxEntryById(entryId);
      if (!entry) throw new Error(ctx.i18n.t('Entry not found in database'));
      var history = entry.history || [];
      return history.map(function (version, index) {
        var times = version.times || {};
        return {
          index: index,
          time: times.lastModTime ? times.lastModTime.toISOString() : null,
          changedFields: index > 0 ? changedHistoryFields(history[index - 1], version) : [],
        };
      });
    });
  };

  my.getEntryCreationTime = function (entryId) {
    return ctx.ensureDbLoaded().then(function () {
      var entry = ctx.findKdbxEntryById(entryId);
      if (!entry) throw new Error(ctx.i18n.t('Entry not found in database'));
      var time = entry.times && entry.times.creationTime;
      return time ? new Date(time).toISOString() : null;
    });
  };

  my.getHistoryVersion = function (entryId, index) {
    return ctx.ensureDbLoaded().then(function () {
      var entry = ctx.findKdbxEntryById(entryId);
      var version = entry && entry.history && entry.history[index];
      if (!version) throw new Error(ctx.i18n.t('History entry not found'));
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
        time:
          version.times && version.times.lastModTime
            ? version.times.lastModTime.toISOString()
            : null,
        title: readKdbxFieldValue(fields.get('Title')),
        userName: readKdbxFieldValue(fields.get('UserName')),
        url: readKdbxFieldValue(fields.get('URL')),
        notes: readKdbxFieldValue(fields.get('Notes')),
        password: readKdbxFieldValue(fields.get('Password')),
        otp: readKdbxFieldValue(fields.get('otp')),
        expires: !!(version.times && version.times.expires),
        expiry:
          version.times && version.times.expiryTime
            ? version.times.expiryTime.toISOString()
            : null,
        customFields: customFields,
      };
    });
  };

  return my;
}
