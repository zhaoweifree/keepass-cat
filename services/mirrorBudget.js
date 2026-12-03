'use strict';

/*
 * 会话镜像的预算与淘汰。
 *
 * `storage.session` 在 Chromium 112 之前只有 1 MB 配额，镜像一旦超过就整份写不
 * 进去；写入失败时旧值还留在键里，读到的就是过期数据（去重因此静默）。所以在写
 * 之前先按预算裁剪，而不是等失败后再说。
 *
 * 预算是配额的 55%：镜像之外还要留出主密码、草稿和浏览器自己的余量。裁剪按“丢弃
 * 代价”从小到大进行，任何一步达标就停：
 *   1. 没有可匹配 URL 的条目（填不到任何页面）
 *   2. 已过期且 searchable=false（永远不参与匹配）
 *   3. 没有受保护密码的条目（纯笔记/引用）
 *   4. 按最近使用时间从旧到新淘汰，直到装进预算
 * 第 4 步之后剩下的条数不多时，界面标为“精简模式”。
 *
 * 体积一律用“条目 JSON 字节数”衡量；落盘是 base64，配额算的是 base64 后的长度，
 * 两者用 jsonToStoredBytes / storedToJsonBytes 换算。
 */

/* 镜像最多占配额的 55%，再多就把主密码和捕获记录挤出去了。 */
export const MIRROR_BUDGET_RATIO = 0.55;

/* 配额很大时（Chromium 112+ 是 10 MB）也没必要把整库塞进会话内存。 */
export const MIRROR_BUDGET_MAX_BYTES = 4 * 1024 * 1024;

/* 淘汰到只剩这么多条时，界面上标为“精简模式”。 */
export const MIRROR_COMPACT_KEEP = 200;

/* 最近用过的条目在淘汰时优先保留。 */
export const MIRROR_RECENT_MS = 30 * 24 * 60 * 60 * 1000;

const BYTES_PER_ENTRY_OVERHEAD = 1; // the comma between array items

/* base64 把 3 字节编成 4 个字符，配额算的是编码后的字符串长度。 */
export function jsonToStoredBytes(jsonBytes) {
  return Math.ceil((Number(jsonBytes) || 0) / 3) * 4;
}

export function storedToJsonBytes(storedBytes) {
  return Math.floor(((Number(storedBytes) || 0) * 3) / 4);
}

/* 镜像实际能用的字节数（JSON 字节）。quota 未知时给一个保守的 512 KB。 */
export function mirrorBudget(quotaBytes) {
  const quota = Number(quotaBytes) || 0;
  const stored = quota > 0 ? Math.min(quota * MIRROR_BUDGET_RATIO, MIRROR_BUDGET_MAX_BYTES) : 512 * 1024;
  return storedToJsonBytes(stored);
}

/*
 * 单条目的 JSON 体积。`protectedData` 里是 Uint8Array，直接 JSON.stringify 会把
 * 每个字节展开成 "0":123，得到几十倍的高估，所以先把二进制换成等长的 base64
 * 占位串再量。
 */
export function sizeOfEntry(entry) {
  try {
    const json = JSON.stringify(entry, function (key, value) {
      if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
        const length = value.byteLength || value.length || 0;
        return 'b64:' + 'A'.repeat(Math.ceil(length / 3) * 4);
      }
      if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
        return 'b64:' + 'A'.repeat(Math.ceil(value.data.length / 3) * 4);
      }
      return value;
    });
    return json ? json.length : 0;
  } catch (e) {
    return 0;
  }
}

export function sizeOfEntries(entries) {
  if (!Array.isArray(entries)) return 0;
  let total = 2; // [ ]
  for (let i = 0; i < entries.length; i++) total += sizeOfEntry(entries[i]) + BYTES_PER_ENTRY_OVERHEAD;
  return total;
}

function usableUrl(entry) {
  const url = entry && typeof entry.url === 'string' ? entry.url.trim() : '';
  return /^https?:/i.test(url);
}

function isExpired(entry) {
  if (!entry) return false;
  if (entry.is_expired === true) return true;
  const expiry = Number(entry.expiry);
  return expiry > 0 && expiry * 1000 < Date.now();
}

function hasPassword(entry) {
  const pd = entry && entry.protectedData;
  return !!(pd && pd.password && (pd.password.value || pd.password.value === ''));
}

function usedAt(entry, usage) {
  if (!entry) return 0;
  const id = entry.id;
  const fromUsage = id && usage ? Number(usage[id]) : 0;
  const own = Number(entry.lastUsedAt) || 0;
  return Math.max(fromUsage || 0, own);
}

/*
 * 在候选集合里取“按 keepScore 从高到低的前 k 条，且总体积不超过 budget”的最大 k。
 * 体积对条数是单调的，所以可以二分，不用逐条试。
 */
function trimToBudget(items, sizes, budget, keepScore) {
  const order = items.map(function (_, index) {
    return index;
  });
  order.sort(function (a, b) {
    return keepScore(items[b]) - keepScore(items[a]);
  });
  let low = 0;
  let high = order.length;
  let bestCount = 0;
  let bestBytes = 2;
  while (low <= high) {
    const mid = (low + high) >> 1;
    let bytes = 2;
    for (let i = 0; i < mid; i++) bytes += sizes[order[i]];
    if (bytes <= budget) {
      bestCount = mid;
      bestBytes = bytes;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const kept = new Array(bestCount);
  for (let i = 0; i < bestCount; i++) kept[i] = items[order[i]];
  return { entries: kept, bytes: bestBytes, keptCount: bestCount };
}

/**
 * 把镜像裁剪到预算内。
 *
 * @param {Array} entries 已经瘦身过的条目
 * @param {{budgetBytes?: number, usage?: Object, now?: number}} options
 * @returns {{entries: Array, mode: string, bytes: number, originalBytes: number,
 *            originalCount: number, keptCount: number, dropped: Object}}
 *   mode: 'full' 未裁剪 / 'trimmed' 只淘汰了无用条目或少量条目 / 'compact' 精简模式
 */
export function fitMirror(entries, options) {
  const opts = options || {};
  const budget = Number(opts.budgetBytes) || 0;
  const usage = opts.usage || null;
  const now = Number(opts.now) || Date.now();
  const list = Array.isArray(entries) ? entries : [];

  const sizes = list.map(function (entry) {
    return sizeOfEntry(entry) + BYTES_PER_ENTRY_OVERHEAD;
  });
  let bytes = 2;
  for (let i = 0; i < sizes.length; i++) bytes += sizes[i];

  const result = {
    entries: list,
    mode: 'full',
    bytes: bytes,
    originalBytes: bytes,
    originalCount: list.length,
    keptCount: list.length,
    budgetBytes: budget,
    dropped: { unreachable: 0, expired: 0, passwordless: 0, leastUsed: 0 },
  };
  if (!budget || bytes <= budget) return result;

  const steps = [
    {
      key: 'unreachable',
      keep: function (entry) {
        return usableUrl(entry);
      },
    },
    {
      key: 'expired',
      keep: function (entry) {
        return !(entry && entry.searchable === false && isExpired(entry));
      },
    },
    {
      key: 'passwordless',
      keep: function (entry) {
        return hasPassword(entry);
      },
    },
  ];

  let kept = list;
  let keptSizes = sizes;
  for (let s = 0; s < steps.length; s++) {
    const step = steps[s];
    const next = [];
    const nextSizes = [];
    let nextBytes = 2;
    for (let i = 0; i < kept.length; i++) {
      if (step.keep(kept[i])) {
        next.push(kept[i]);
        nextSizes.push(keptSizes[i]);
        nextBytes += keptSizes[i];
      } else {
        result.dropped[step.key] += 1;
      }
    }
    kept = next;
    keptSizes = nextSizes;
    bytes = nextBytes;
    if (bytes <= budget) {
      return finish(result, kept, bytes);
    }
  }

  /* 还超预算：按最近使用时间淘汰。 */
  const trimmed = trimToBudget(kept, keptSizes, budget, function (entry) {
    return usedAt(entry, usage) || recentlyUsedScore(entry, now);
  });
  result.dropped.leastUsed = kept.length - trimmed.keptCount;
  return finish(result, trimmed.entries, trimmed.bytes);
}

/* 从没用过的条目：靠 id 里的时间戳（没有就按 0）兜底，保证淘汰顺序稳定。 */
function recentlyUsedScore(entry, now) {
  if (!entry) return 0;
  const stamp = Number(entry.lastUsedAt) || 0;
  if (stamp) return stamp;
  const expiry = Number(entry.expiry) || 0;
  if (expiry > 0 && expiry * 1000 > now) return MIRROR_RECENT_MS; // 未过期：优先保留
  return 0;
}

function finish(result, entries, bytes) {
  result.entries = entries;
  result.bytes = bytes;
  result.keptCount = entries.length;
  result.mode = entries.length <= MIRROR_COMPACT_KEEP ? 'compact' : 'trimmed';
  return result;
}
