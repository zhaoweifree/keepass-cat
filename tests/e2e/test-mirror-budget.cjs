/*
 * 会话镜像预算与淘汰的纯函数测试（不需要浏览器）。
 *
 * 覆盖 services/mirrorBudget.js：
 *   - 配额换算成 JSON 字节预算
 *   - 未超预算时不改动
 *   - 超预算时的淘汰顺序：无 URL → 过期且不可搜索 → 无密码 → 最近最少使用
 *   - 二进制字段（Uint8Array）的体积按 base64 估算，不按 JSON 展开
 */
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

function makeEntry(id, extra) {
  const entry = {
    __slim: true,
    id: id,
    title: 'Entry ' + id,
    userName: 'user-' + id,
    url: 'https://example' + id + '.com/login',
    protectedData: {
      password: { value: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), salt: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
    },
  };
  return Object.assign(entry, extra || {});
}

(async () => {
  const mod = await import(pathToFileURL(path.resolve(__dirname, '..', '..', 'services', 'mirrorBudget.js')).href);
  const { fitMirror, mirrorBudget, sizeOfEntries, jsonToStoredBytes, storedToJsonBytes } = mod;

  // ---- 配额 → 预算 ------------------------------------------------------
  const oneMb = mirrorBudget(1024 * 1024);
  const tenMb = mirrorBudget(10 * 1024 * 1024);
  check('1 MB quota gives a ~55% budget', oneMb > 380000 && oneMb < 460000, String(oneMb));
  check('10 MB quota is capped at 4 MB stored (3 MB JSON)', tenMb === storedToJsonBytes(4 * 1024 * 1024), String(tenMb));
  check(
    'stored/json conversion round-trips',
    jsonToStoredBytes(storedToJsonBytes(1024 * 1024)) >= 1024 * 1024 - 3,
    jsonToStoredBytes(storedToJsonBytes(1048576)) + ''
  );

  // ---- 二进制字段按 base64 估算 ----------------------------------------
  const binary = makeEntry('bin', {
    protectedData: { password: { value: new Uint8Array(1024), salt: new Uint8Array(1024) } },
  });
  const binaryBytes = sizeOfEntries([binary]);
  check(
    'Uint8Array fields are sized as base64, not as expanded JSON',
    binaryBytes > 2000 && binaryBytes < 4000,
    binaryBytes + ' B'
  );

  // ---- 未超预算：原样返回 ----------------------------------------------
  const small = [makeEntry(1), makeEntry(2), makeEntry(3)];
  const untouched = fitMirror(small, { budgetBytes: 1024 * 1024 });
  check('a mirror inside the budget is left alone', untouched.mode === 'full' && untouched.entries.length === 3, untouched.mode);

  // ---- 超预算：先淘汰无用条目 ------------------------------------------
  const junk = [
    makeEntry('nourl', { url: '' }),
    makeEntry('expired', { searchable: false, is_expired: true }),
    makeEntry('nopass', { protectedData: {} }),
  ];
  const normal = [];
  for (let i = 0; i < 30; i++) normal.push(makeEntry('n' + i));
  const oneSize = sizeOfEntries([normal[0]]);
  const trimmed = fitMirror(junk.concat(normal), { budgetBytes: oneSize * 12 });

  check(
    'unreachable / expired / password-less entries are dropped first',
    trimmed.dropped.unreachable === 1 && trimmed.dropped.expired === 1 && trimmed.dropped.passwordless === 1,
    JSON.stringify(trimmed.dropped)
  );
  check(
    'nothing without a password survives',
    trimmed.entries.every((entry) => entry.protectedData && entry.protectedData.password),
    String(trimmed.entries.length)
  );
  check('the result fits the budget', trimmed.bytes <= oneSize * 12, trimmed.bytes + ' / ' + oneSize * 12);
  check('an aggressive trim is reported as compact mode', trimmed.mode === 'compact', trimmed.mode);

  // ---- 超预算：最近用过的条目优先保留 ----------------------------------
  const many = [];
  for (let i = 0; i < 40; i++) many.push(makeEntry('m' + i));
  const usage = {};
  // 最后 5 条标成“刚用过”，预算只装得下 10 条左右。
  for (let i = 35; i < 40; i++) usage['m' + i] = Date.now();
  const lru = fitMirror(many, { budgetBytes: sizeOfEntries(many.slice(0, 10)), usage: usage });
  const keptIds = lru.entries.map((entry) => entry.id);
  const recentKept = keptIds.filter((id) => Number(id.slice(1)) >= 35).length;
  check('recently used entries survive eviction', recentKept === 5, keptIds.join(','));
  check('evicted entries are counted', lru.dropped.leastUsed >= 25, JSON.stringify(lru.dropped));
  check('the trimmed mirror still fits', lru.bytes <= sizeOfEntries(many.slice(0, 10)), lru.bytes + '');

  // ---- 极端：预算装不下任何条目也不崩 ----------------------------------
  const impossible = fitMirror(many, { budgetBytes: 4 });
  check('an impossible budget yields an empty mirror', Array.isArray(impossible.entries) && impossible.entries.length === 0, String(impossible.entries.length));

  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('TEST ERROR:', err && err.stack ? err.stack : err);
  process.exit(1);
});
