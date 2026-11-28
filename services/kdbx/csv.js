'use strict';
/**
 * CSV import/export paths extracted from keepassService.js. One in-memory
 * mutation, one save at the end — a batch import or export does not write the
 * vault once per row.
 */
import * as Base64 from 'base64-arraybuffer';
import { setKdbxEntryField } from './fieldMapping.js';
import { convertArrayToUUID } from './parsing.js';

/*
 * Same saved URL *and* username means "this login is already there". Both
 * halves empty cannot identify anything, so it never counts.
 */
function importDuplicateKey(url, userName) {
  var u = String(url == null ? '' : url).trim().toLowerCase();
  var n = String(userName == null ? '' : userName).trim();
  if (!u && !n) return null;
  return u + '\n' + n;
}

/*
 * Resolves a slash-separated group path from the import root down, creating
 * missing levels in memory. One save at the end persists the whole import.
 */
function createImportGroupResolver(db) {
  var cache = {};
  return function resolveImportGroup(pathText) {
    var segments = String(pathText == null ? '' : pathText)
      .split(/[\\/]/)
      .map(function (segment) {
        return segment.trim();
      })
      .filter(Boolean);
    var current = db.getDefaultGroup();
    if (!segments.length) return current;
    var cacheKey = segments.join('/');
    if (cache[cacheKey]) return cache[cacheKey];
    segments.forEach(function (segment) {
      var child = null;
      for (var i = 0; i < current.groups.length; i++) {
        if (current.groups[i].name === segment) {
          child = current.groups[i];
          break;
        }
      }
      current = child || db.createGroup(current, segment);
    });
    cache[cacheKey] = current;
    return current;
  };
}

export function createCsvMethods(ctx) {
  var my = {};

  my.importEntries = function (rows, options) {
    return ctx.ensureDbLoaded().then(function () {
      var db = ctx.getDb();
      var opts = options || {};
      var seen = {};
      (opts.existingEntries || []).forEach(function (existing) {
        var key = importDuplicateKey(existing.url, existing.userName);
        if (key) seen[key] = true;
      });
      var resolveImportGroup = createImportGroupResolver(db);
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
        var entry = db.createEntry(group);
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
      return db.save().then(function (buffer) {
        return { buffer: buffer, imported: imported, skipped: skipped };
      });
    });
  };

  /*
   * The entries the export needs, with protected values decrypted. The caller
   * formats them into CSV; decrypted rows never persist anywhere.
   */
  my.exportEntries = function (entryIds) {
    return ctx.ensureDbLoaded().then(function () {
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
      ctx.getDb().groups.forEach(function (g) {
        walk(g, '');
      });
      return rows;
    });
  };

  return my;
}
