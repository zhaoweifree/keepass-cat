'use strict';

/*
 * 条目使用时间。
 *
 * 镜像裁剪需要知道“哪些条目最近真的用过”，否则只能乱删。这里记一张
 * `entryUsage = { entryId: lastUsedAt }` 的小表在 `storage.local`：
 *   - 只在自动填充、复制、保存更新时打时间戳，不读密码内容
 *   - 2 秒合并写一次，避免连续填充刷存储
 *   - 超过 90 天或超过 3000 条的记录在写入时顺手清掉
 */

export const ENTRY_USAGE_KEY = 'entryUsage';

export const ENTRY_USAGE_LIMIT = 3000;

export const ENTRY_USAGE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function pruneUsage(map, now, limit) {
  const source = map && typeof map === 'object' ? map : {};
  const max = Number(limit) || ENTRY_USAGE_LIMIT;
  const stamp = Number(now) || Date.now();
  const rows = Object.keys(source)
    .map(function (id) {
      return { id: id, at: Number(source[id]) || 0 };
    })
    .filter(function (row) {
      return row.at > 0 && stamp - row.at < ENTRY_USAGE_TTL_MS;
    })
    .sort(function (a, b) {
      return b.at - a.at;
    })
    .slice(0, max);
  const out = {};
  rows.forEach(function (row) {
    out[row.id] = row.at;
  });
  return out;
}

export function createUsageTracker(options) {
  const opts = options || {};
  const storage = opts.storage;
  const flushMs = Number(opts.flushMs) || 2000;
  const now = opts.now || function () { return Date.now(); };
  let pending = null;
  let timer = null;
  let writing = null;

  function touch(id) {
    if (!id || typeof id !== 'string' || !storage) return;
    if (!pending) pending = {};
    pending[id] = now();
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      flush();
    }, flushMs);
  }

  function flush() {
    if (!pending || !storage) return Promise.resolve();
    const add = pending;
    pending = null;
    // 上一次写还没回来就并进去，别丢时间戳。
    const merged = (writing || Promise.resolve()).then(function () {
      return new Promise(function (resolve) {
        try {
          storage.get(ENTRY_USAGE_KEY, function (items) {
            void (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
            const base = (items && items[ENTRY_USAGE_KEY]) || {};
            for (const id in add) base[id] = add[id];
            const value = {};
            value[ENTRY_USAGE_KEY] = pruneUsage(base, now());
            try {
              storage.set(value, function () {
                void (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
                resolve();
              });
            } catch (e) {
              resolve();
            }
          });
        } catch (e) {
          resolve();
        }
      });
    });
    writing = merged.catch(function () {});
    return writing;
  }

  function snapshot() {
    if (!storage) return Promise.resolve({});
    return new Promise(function (resolve) {
      try {
        storage.get(ENTRY_USAGE_KEY, function (items) {
          void (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError);
          resolve((items && items[ENTRY_USAGE_KEY]) || {});
        });
      } catch (e) {
        resolve({});
      }
    });
  }

  return { touch: touch, flush: flush, snapshot: snapshot };
}
