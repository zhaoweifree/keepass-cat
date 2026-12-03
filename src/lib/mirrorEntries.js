'use strict';

/*
 * 精简镜像：写进 `storage.session` 的那份条目副本。
 *
 * 为什么要瘦：Chromium 112 之前的 `storage.session` 配额只有 1 MB（112 才提到
 * 10 MB），而条目镜像里最长的是 `notes` 和自定义字段，几百条就能把配额撑爆。
 * 写入超限后后台读不到镜像，于是「popup 显示已解锁、工具栏图标还是锁、每次都要
 * 重新输主密码」三件事同时发生。
 *
 * 瘦身只针对 session 这一份。local 里保留完整条目（见 SecureCacheMemory.saveEntries），
 * 需要 notes、自定义字段的调用方（条目编辑、外部 API 的 get_entry）去 local 取。
 *
 * 保留的字段 = 后台匹配/填充 + 列表渲染所需的全部内容：
 *   id / title / url            —— matchLevel、列表、去重
 *   userName                    —— 列表、去重、保存提示
 *   groupName/groupUuid/groupPath/groupIconId/iconId/tags —— 列表分组与图标
 *   expires/expiry/is_expired   —— 「忽略过期」开关
 *   searchable                  —— 与解析端保持一致
 *   protectedData               —— password / otp（填充与去重都要，体积很小）
 *
 * 丢弃：notes、自定义明文字段、keys（自定义字段的键列表，字段本身已丢弃，
 * 留着只会让搜索去查不存在的属性）。
 */

var KEPT_FIELDS = [
  'id',
  'title',
  'userName',
  'url',
  'groupName',
  'groupUuid',
  'groupPath',
  'groupIconId',
  'iconId',
  'tags',
  'expires',
  'expiry',
  'is_expired',
  'searchable',
  // 淘汰顺序用：最近用过的条目优先保留（见 services/mirrorBudget.js）。
  'lastUsedAt',
];

/* `__slim` 是标记，不是 KeePass 字段（KDBX 的字段名不会以双下划线开头）。 */
export function slimEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  var out = { __slim: true };
  for (var i = 0; i < KEPT_FIELDS.length; i++) {
    var key = KEPT_FIELDS[i];
    if (entry[key] !== undefined) out[key] = entry[key];
  }
  if (entry.protectedData && typeof entry.protectedData === 'object') {
    out.protectedData = entry.protectedData;
  }
  return out;
}

export function slimEntries(entries) {
  if (!Array.isArray(entries)) return entries;
  var out = new Array(entries.length);
  for (var i = 0; i < entries.length; i++) out[i] = slimEntry(entries[i]);
  return out;
}

/* 这份镜像是否被瘦过。空数组不算（空列表本来就没有内容可言）。 */
export function isSlimMirror(entries) {
  return Array.isArray(entries) && entries.length > 0 && entries[0] && entries[0].__slim === true;
}

/* 条目在精简时被去掉的字段，用于提示调用方去 local 取完整副本。 */
export function isSlimEntry(entry) {
  return !!(entry && typeof entry === 'object' && entry.__slim === true);
}
