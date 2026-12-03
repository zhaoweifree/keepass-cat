'use strict';

/*
 * 内存管理日志。
 *
 * 后台决定镜像怎么裁剪、为什么写失败，这些都发生在 service worker 里，用户在设置
 * 页面看不到。日志以结构化条目落 `storage.local`（不含任何凭据，只有数字和原
 * 因码），设置页按 i18n 模板渲染，所以中英文都能跟着界面语言走。
 *
 * 条目形状：{ at: number, level: 'info' | 'warn' | 'error', code: string, data: string[] }
 */

export const MEMORY_LOG_KEY = 'memory.log';

/* 最近一次镜像决策的概况，设置页顶部直接显示模式与占用量。 */
export const MEMORY_STATE_KEY = 'memory.state';

export const MEMORY_LOG_LIMIT = 40;

/* 同一件事在窗口期内重复只记一条，避免解锁时连续写镜像刷屏。 */
export const MEMORY_LOG_DEDUPE_MS = 60 * 1000;

export function appendLogEntry(list, entry, options) {
  const opts = options || {};
  const limit = Number(opts.limit) || MEMORY_LOG_LIMIT;
  const dedupeMs = opts.dedupeMs === undefined ? MEMORY_LOG_DEDUPE_MS : opts.dedupeMs;
  const items = Array.isArray(list) ? list.slice() : [];
  const code = entry && entry.code;
  if (!code) return items;

  for (let i = items.length - 1; i >= 0; i--) {
    const previous = items[i];
    if (!previous || previous.code !== code) continue;
    const sameData = JSON.stringify(previous.data || []) === JSON.stringify(entry.data || []);
    if (sameData && entry.at - (previous.at || 0) < dedupeMs) {
      // 同一事件：刷新时间戳，不新增条目。
      items[i] = { ...previous, at: entry.at, count: (previous.count || 1) + 1 };
      return items;
    }
    break;
  }

  items.push(entry);
  return items.length > limit ? items.slice(items.length - limit) : items;
}
