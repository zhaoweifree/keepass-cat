/*
 * Platform-independent contract check for the refactor. No browser needed.
 * Catches accidental loss of public API names, message names, alarm names and
 * reintroduced duplicated timing constants.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const all = (rels) => rels.map(read).join('\n');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

const serviceSources = all([
  'services/keepassService.js',
  'services/kdbx/fieldMapping.js',
  'services/kdbx/parsing.js',
  'services/kdbx/history.js',
  'services/kdbx/recycleBin.js',
  'services/kdbx/csv.js',
  'services/kdbx/dedupe.js',
]);
const api = [
  'getChosenDatabaseFile', 'getMasterKey', 'getDecryptedData', 'rankEntries',
  'ensureDbLoaded', 'getEntryCustomFields', 'saveEntry', 'getEntryHistory',
  'getEntryCreationTime', 'getHistoryVersion', 'uploadDatabase', 'isDbLoaded',
  'resetForDatabaseSwitch', 'reparseLocal', 'grantLocalFilePermission',
  'refreshFromServer', 'refreshIfChanged', 'loadCachedGroups', 'getGroups',
  'getRecycleBinInfo', 'ensureRecycleBin', 'getRecycleBinContents',
  'getRecycleBinGroupContents', 'restoreRecycleBinItem', 'emptyRecycleBin',
  'restoreRecycleBinItems', 'deleteRecycleBinItems', 'dedupeEntries',
  'purgeExpiredRecycleBin', 'createGroup', 'renameGroup', 'deleteGroup',
  'addEntry', 'importEntries', 'deleteEntry', 'moveEntryToGroup',
  'deleteEntries', 'moveEntriesToGroup', 'exportEntries', 'findMatchingEntry',
];
const missingApi = api.filter((name) => !new RegExp('my\\.' + name + '\\s*=\\s*(function|\\()').test(serviceSources));
check('KeepassService public API intact (' + api.length + ' methods)', missingApi.length === 0, missingApi.join(','));

const backgroundSources = all([
  'background/background.js',
  'background/captureQueue.js',
  'background/badge.js',
  'background/forgetStuff.js',
]);
const messages = [
  'showMessage', 'extAccessGroups', 'captureSubmit', 'captureConfirm',
  'captureCancel', 'captureRemove', 'captureGetItem', 'consumePendingFill',
  'lockedSiteMatches', '__storageOp', 'refreshBadge', 'pageUnlockFill',
  'requestPermission', 'inlineMatches', 'inlineFill', 'autofill',
  'fillTotp', 'uploadDatabase',
];
const missingMessages = messages.filter((name) => !backgroundSources.includes("'" + name + "'"));
check('background message names intact (' + messages.length + ')', missingMessages.length === 0, missingMessages.join(','));
check(
  'alarm names unchanged',
  backgroundSources.includes("'forgetStuff'") && backgroundSources.includes("'clearClipboard'")
);

const constants = read('src/lib/constants.js');
check(
  'shared timing constants defined once',
  ['CAPTURE_CANDIDATE_TTL_MS', 'CAPTURE_QUEUE_TTL_MS', 'RESUME_TTL_MS',
    'PENDING_FILL_TTL_MS', 'OTP_COPY_DEDUPE_MS', 'BADGE_INITIAL_PAINT_DELAY_MS',
    'RECYCLE_BIN_PURGE_DEFAULT_DAYS', 'AUTOFILL_REFRESH_THROTTLE_MS']
    .every((name) => new RegExp('export const ' + name + '\\s*=').test(constants))
);

const duplicated = [
  ['background/background.js', /30\s*\*\s*60\s*\*\s*1000|90000|[^_]30000/],
  ['background/captureQueue.js', /30\s*\*\s*60\s*\*\s*1000|5\s*\*\s*60\s*\*\s*1000/],
  ['background/forgetStuff.js', /30\s*\*\s*60\s*\*\s*1000/],
  ['services/unlockedState.js', /OTP_COPY_DEDUPE_MS\s*=\s*30000/],
  ['src/lib/resumeState.js', /RESUME_TTL_MS\s*=\s*30\s*\*\s*60\s*\*\s*1000/],
  ['src/components/Unlock.vue', /now\s*-\s*last\s*<\s*30000/],
  ['services/kdbx/recycleBin.js', /\(days\s*\|\|\s*90\)\s*\*\s*86400000/],
];
const leaked = duplicated
  .filter(([rel, re]) => re.test(read(rel)))
  .map(([rel]) => rel);
check('no reintroduced magic timing values', leaked.length === 0, leaked.join(','));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
