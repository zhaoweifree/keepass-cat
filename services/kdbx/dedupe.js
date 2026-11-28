'use strict';
/**
 * In-vault dedupe and saved-login matching. Both use the same URL
 * normalisation as the capture flow so identical logins compare equal.
 */
import * as Base64 from 'base64-arraybuffer';
import { kdbxFieldText } from './fieldMapping.js';
import { convertArrayToUUID } from './parsing.js';

/*
 * Two login URLs match after the usual normalisation: scheme and host
 * lowercased, query/fragment dropped, trailing slashes ignored.
 */
export function normalizeLoginUrl(value) {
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

export function createDedupeMethods(ctx) {
  var my = {};

  /*
   * Several entries with exactly the same URL, username AND password (all
   * non-empty) keep only the most recently modified one; the rest move into
   * the recycle bin. Duplicates inside the bin are untouched.
   */
  my.dedupeEntries = function () {
    return ctx.ensureDbLoaded().then(function () {
      return ctx.settings.getSetRecycleBinEnabled().then(function (enabled) {
        ctx.applyRecycleBinFlag(enabled);
        var groups = [];
        ctx.getDb().groups.forEach(function (g) {
          ctx.walkLiveGroups(g, groups);
        });
        var byKey = {};
        var duplicates = 0;

        groups.forEach(function (group) {
          group.entries.slice().forEach(function (entry) {
            if (!entry.uuid || entry.uuid.empty || ctx.isInRecycleBin(entry)) return;
            var url = normalizeLoginUrl(kdbxFieldText(entry, 'URL'));
            var user = String(kdbxFieldText(entry, 'UserName')).trim();
            var password = kdbxFieldText(entry, 'Password');
            if (!url || !user || !password) return;
            var key = url + '\u0000' + user.toLowerCase() + '\u0000' + password;
            var modAt =
              entry.times && entry.times.lastModTime
                ? new Date(entry.times.lastModTime).getTime()
                : 0;
            var prev = byKey[key];
            if (!prev) {
              byKey[key] = { entry: entry, modAt: modAt };
              return;
            }
            if (modAt >= prev.modAt) {
              ctx.getDb().remove(prev.entry);
              byKey[key] = { entry: entry, modAt: modAt };
            } else {
              ctx.getDb().remove(entry);
            }
            duplicates++;
          });
        });
        if (!duplicates) return { duplicates: 0, buffer: null };
        return ctx.getDb().save().then(function (buffer) {
          return { duplicates: duplicates, buffer: buffer };
        });
      });
    });
  };

  /*
   * Finds the saved entry a just-submitted login belongs to: same normalised
   * URL and username. The save window uses this to choose between "already
   * saved", "update the password" and "save as new". Bin entries never match.
   */
  my.findMatchingEntry = function (url, userName, password) {
    return ctx.ensureDbLoaded().then(function () {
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
          if (ctx.isInRecycleBin(e)) return;
          if (normalizeLoginUrl(kdbxFieldText(e, 'URL')) !== targetUrl) return;
          if (String(kdbxFieldText(e, 'UserName')).trim() !== targetUser) return;
          found = {
            id: convertArrayToUUID(Base64.decode(e.uuid.id)),
            title: kdbxFieldText(e, 'Title'),
            groupPath: groupPath,
            passwordMatches:
              kdbxFieldText(e, 'Password') === String(password == null ? '' : password),
          };
        });
        (group.groups || []).forEach(function (sub) {
          walk(sub, groupPath);
        });
      }
      ctx.getDb().groups.forEach(function (g) {
        walk(g, '');
      });
      return found;
    });
  };

  return my;
}
