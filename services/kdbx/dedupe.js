'use strict';
/**
 * In-vault dedupe and saved-login matching. Both use the same URL
 * normalisation as the capture flow so identical logins compare equal.
 */
import * as Base64 from 'base64-arraybuffer';
import { loginScopeRank, loginUrlRank } from '../../src/lib/matchLevel.js';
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
   * Finds the saved entry a just-submitted login belongs to: same username on
   * the same SITE. URLs are ranked instead of compared as strings, so a login
   * saved for https://www.smzdm.com/ still matches the form at
   * https://zhiyou.smzdm.com/user/login/ — exact comparison used to offer an
   * already-saved password for saving again. The save window uses this to
   * choose between "already saved", "update the password" and "save as new".
   * Bin entries never match.
   *
   * Two ranks, for two questions: an already-stored password silences the
   * prompt anywhere on the site, but an UPDATE (changed password) requires the
   * strict scope rank, so two systems that share a domain and the username
   * `admin` never overwrite each other's entry.
   */
  my.findMatchingEntry = function (url, userName, password) {
    return ctx.ensureDbLoaded().then(function () {
      var targetUser = String(userName == null ? '' : userName).trim();
      var wantedPassword = String(password == null ? '' : password);
      if (!String(url == null ? '' : url).trim() && !targetUser) return null;
      var closest = null;
      var closestScope = 0;
      var saved = null;
      var savedRank = 0;
      function walk(group, path) {
        var name = (group && group.name) || '';
        var groupPath = path ? path + '/' + name : name;
        (group.entries || []).forEach(function (e) {
          if (!e.uuid || e.uuid.empty) return;
          if (ctx.isInRecycleBin(e)) return;
          var savedUrl = kdbxFieldText(e, 'URL');
          var rank = loginUrlRank(url, savedUrl);
          if (!rank) return;
          if (String(kdbxFieldText(e, 'UserName')).trim() !== targetUser) return;
          var found = {
            id: convertArrayToUUID(Base64.decode(e.uuid.id)),
            title: kdbxFieldText(e, 'Title'),
            groupPath: groupPath,
            passwordMatches: kdbxFieldText(e, 'Password') === wantedPassword,
          };
          // A matching password means the login is already saved, whatever
          // else the site holds.
          if (found.passwordMatches) {
            if (rank > savedRank) {
              saved = found;
              savedRank = rank;
            }
            return;
          }
          // Otherwise only an entry in the same login scope may be updated.
          var scope = loginScopeRank(url, savedUrl);
          if (scope > closestScope) {
            closest = found;
            closestScope = scope;
          }
        });
        (group.groups || []).forEach(function (sub) {
          walk(sub, groupPath);
        });
      }
      ctx.getDb().groups.forEach(function (g) {
        walk(g, '');
      });
      return saved || closest;
    });
  };

  return my;
}
