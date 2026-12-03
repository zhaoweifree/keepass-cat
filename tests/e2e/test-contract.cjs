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
  'showMessage', 'extAccessGroups', 'captureSubmit', 'captureSuccess',
  'captureFailure', 'captureConfirm', 'captureCancel', 'captureRemove',
  'captureGetItem', 'capturePageReady', 'consumePendingFill',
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

// Fixes for the four reported UI/capture issues.
const forget = read('background/forgetStuff.js');
check(
  'lock notification names the locked state',
  forget.includes("i18n.t('Keepass Cat is locked')") &&
    !forget.includes("i18n.t('Remember password expired')")
);
const zh = read('src/locales/zh-CN.ts');
check(
  'zh-CN locked notification text',
  zh.includes("'Keepass Cat is locked': 'Keepass Cat 已锁定'") &&
    zh.includes("'View': '查看'") &&
    zh.includes("'Save changes': '保存修改'")
);
const saveCapture = read('src/components/SaveCapture.vue');
check(
  'locked capture window button is Unlock only',
  /unlocking \? \$t\('Unlocking database\.\.\.'\) : \$t\('Unlock'\)/.test(saveCapture)
);
const savePrompts = read('src/components/SavePrompts.vue');
check(
  'queued logins use View/Cancel and an editable dialog',
  savePrompts.includes("@click=\"openEditor(item)\"") &&
    savePrompts.includes("$t('View')") &&
    ['editForm.url', 'editForm.username', 'editForm.password', 'editGroupChoice'].every((field) =>
      savePrompts.includes('v-model="' + field + '"')
    ) &&
    savePrompts.includes("@click=\"saveEditor\"")
);
const service = read('services/keepassService.js');
check(
  'new group paths are created on addEntry',
  /function ensureGroupPath\(/.test(service) &&
    /function resolveOrCreateGroup\(/.test(service) &&
    /resolveOrCreateGroup\(uuidOrGroupName\)/.test(service)
);
const capture = read('background/capture.js');
check(
  'capture only uses real submit controls',
  /function isSubmitControl\(/.test(capture) &&
    !/function isSubmitLike\(/.test(capture) &&
    /tag === 'form' \|\| tag === 'label'/.test(capture) &&
    /login_submit/.test(capture) &&
    /isPasswordToggle\(cur\)/.test(capture)
);
check(
  'capture waits for login success',
  /captureSuccess/.test(capture) &&
    /captureFailure/.test(capture) &&
    /pageSignalsSuccess\(/.test(capture) &&
    /pageSignalsFailure\(/.test(capture) &&
    /WATCH_MS/.test(capture)
);
const queue = read('background/captureQueue.js');
check(
  'pending candidate is not promoted until confirmed',
  /function confirmLogin\(/.test(queue) &&
    /function dropCandidate\(/.test(queue) &&
    !/setData\(CAPTURE_CANDIDATE_KEY, candidate\)\s*\.then\(function \(\) \{\s*return promptNow/.test(queue)
);
check(
  'navigation events confirm only same-site URL changes',
  backgroundSources.includes('webNavigation.onCommitted') &&
    /function site\(host\)/.test(queue)
);
/*
 * A federated login popup closes itself and redirects its opener tab. The
 * popup has no navigation of its own, so the old rule saw a refresh and never
 * prompted. The content script now names the close; the background watches
 * openerTabId for the real success signal.
 */
check(
  'a closing login popup is confirmed by its opener tab redirect',
  /function hasOpener\(\)/.test(capture) &&
    /finish\(pending\.popup \? 'popup-close' : 'navigation'/.test(capture) &&
    /popup: item\.popup === true/.test(capture) &&
    /CAPTURE_POPUP_OPENER_TTL_MS/.test(read('src/lib/constants.js')) &&
    /chrome\.tabs\.onUpdated\.addListener/.test(queue) &&
    /reason === 'popup-close'/.test(queue) &&
    /reason === 'popup-opener'/.test(queue) &&
    /confirmLogin\(successTab\.id, message\.url, message\.reason, message\)/.test(backgroundSources)
);
check(
  'the popup candidate survives its own close window',
  /cand\.popup === true && typeof cand\.openerTabId === 'number'/.test(queue) &&
    /armPopupWatch\(cand\)/.test(queue) &&
    /clearPopupWatch\(tabId\)/.test(queue) &&
    /openerTabId: typeof tab\.openerTabId === 'number'/.test(queue)
);
/*
 * Chromium may skip pagehide/unload for window.close() on a script-opened
 * popup. beforeunload still fires, and arming the opener watch at submit time
 * means the save prompt does not depend on any unload event at all.
 */
check(
  'popup close detection does not depend on pagehide firing',
  /addEventListener\('beforeunload', onBeforeUnload, true\)/.test(capture) &&
    /function onBeforeUnload\(\)/.test(capture) &&
    /pending = \{ creds: creds, url: shortUrl\(location\.href\), at: now, popup: hasOpener\(\) \}/.test(
      capture
    ) &&
    /if \(candidate\.popup\) armPopupWatch\(candidate\)/.test(queue)
);

// The in-page unlock agent is a separate classic-script bundle. Missing it was
// the reason a correct master password was reported as "Wrong master password".
const pkg = JSON.parse(read('package.json'));
const buildAll = read('scripts/build-all.js');
check(
  'offscreen unlock agent is built',
  /build:agent/.test(pkg.scripts.build) &&
    /build:agent/.test(pkg.scripts['build:ff']) &&
    typeof pkg.scripts['build:agent'] === 'string' &&
    /vite\.config\.agent\.mts/.test(buildAll)
);
check(
  'silent unlock restores the session mirror',
  /silent: true/.test(backgroundSources) &&
    /function silentUnlockAndFill\(/.test(backgroundSources) &&
    /function agentUnlock\(password, entryId, silent\)/.test(read('background/unlockAgent.js'))
);
const prompt = read('background/passwordPrompt.js');
check(
  'unlock failures are not all reported as a wrong password',
  /unlockNoDatabase/.test(prompt) &&
    /unlockGenericError/.test(prompt) &&
    /providerKey/.test(prompt) &&
    zh.includes("'No database is configured. Choose one in the extension first.'")
);
check(
  'the prompt can reveal the typed master password',
  /className = 'pw-eye'/.test(prompt) &&
    /data-keepass-cat-plain/.test(prompt) &&
    /input\.type = plainVisible \? 'text' : 'password'/.test(prompt) &&
    /applyVisibility\(!plainVisible\)/.test(prompt) &&
    /showPassword: i18n\.t\('Show password'\)/.test(backgroundSources) &&
    /hidePassword: i18n\.t\('Hide password'\)/.test(backgroundSources)
);
check(
  'a wrong master password asks the user to type it again',
  /unlockError/.test(prompt) && zh.includes("'Wrong master password.': '密码输入错误，请重新输入。'")
);

/* --- login capture: success detection must not require rare signals --- */
check(
  'a fresh page confirms a same-URL login (capturePageReady)',
  /capturePageReady/.test(capture) &&
    /reason === 'page-ready'/.test(queue) &&
    /CAPTURE_PAGE_READY_TTL_MS/.test(queue)
);
check(
  'form disappearance alone counts as success',
  /if \(!visible\.length\) return true;/.test(capture) &&
    !/No filled password left: either the form was replaced/.test(capture)
);
check(
  'a failed queue write still opens the save window',
  /memoryItems\[item\.id\] = item;/.test(queue) &&
    /memoryItems\[wantId\]/.test(queue) &&
    /queue write failed/.test(queue)
);
/*
 * The duplicate branch must be fully silent. Scope it by slicing from the
 * `passwordMatches` test up to `var sameAccount`, which ends that branch.
 */
const dupStart = queue.indexOf('match && match.passwordMatches');
const dupEnd = queue.indexOf('var sameAccount', dupStart);
const dupBranch = dupStart >= 0 && dupEnd > dupStart ? queue.slice(dupStart, dupEnd) : '';
check(
  'an already-saved login stays silent (no window, no toast)',
  dupBranch.length > 0 &&
    /return 'duplicate';/.test(dupBranch) &&
    !/pushNotification/.test(dupBranch) &&
    !/openCaptureWindow|openCapturePopup/.test(dupBranch)
);

/* --- login capture: duplicate / update decisions compare SITES --- */
const fieldDetect = read('background/fieldDetect.js');
const matchLevel = read('src/lib/matchLevel.js');
const dedupe = read('services/kdbx/dedupe.js');
check(
  'an already-saved login is matched by site, not by URL string',
  /export function loginUrlRank/.test(matchLevel) &&
    /loginUrlRank\(cand\.url, e\.url\)/.test(queue) &&
    /loginUrlRank\(url, savedUrl\)/.test(dedupe) &&
    !/normalizeCaptureUrl\(e\.url\) !== targetUrl/.test(queue)
);
check(
  'a changed password still prompts as an update',
  /passwordMatches/.test(queue) &&
    /mode: sameAccount \? 'update' : 'save'/.test(queue) &&
    /saved \|\| closest/.test(dedupe)
);
check(
  'placeholder-sized password inputs are ignored',
  /function isDecoyPasswordField/.test(fieldDetect) &&
    /isDecoyPasswordField\(field\)\) return true;/.test(fieldDetect) &&
    /isDecoyPasswordField\(field\)\) continue;/.test(fieldDetect)
);
/*
 * --- off-screen fields: Epic Games parks its password input at left:-9595 ---
 * Such an input has a size and opacity, so isVisible() alone calls it visible;
 * that made an e-mail-only step look like a password step and cost both the
 * remembered account and the inline icon.
 */
check(
  'off-screen password inputs are treated as decoys',
  /function isOffscreenField/.test(fieldDetect) &&
    /left \+ rect\.width <= 0/.test(fieldDetect) &&
    /return isOffscreenField\(field\);/.test(fieldDetect) &&
    /isVisible\(input\) && !isDecoyPasswordField\(input\)/.test(capture)
);
check(
  'the password step reuses the account the page prints back',
  /function pageIdentifier/.test(capture) &&
    /accountFromInputs/.test(capture) &&
    /pageIdentifier\(passwordField\)/.test(capture)
);
/*
 * --- web-component logins: the form lives in an open shadow root ----------
 * `document.getElementsByTagName` cannot see into a shadow root, `submit` is not
 * composed, and at the document boundary a click is retargeted to the host — so
 * detection has to read every root and follow composedPath().
 */
check(
  'open shadow roots are read, not just the document',
  /function collectRoots/.test(fieldDetect) &&
    /\.shadowRoot\b/.test(fieldDetect) &&
    /roots\[i\]\.querySelectorAll\('input'\)/.test(fieldDetect) &&
    /collectInputs\(document_\)/.test(fieldDetect)
);
check(
  'clicks and Enter inside a shadow root are followed',
  /event\.composedPath \? event\.composedPath\(\)/.test(capture) &&
    /event\.composedPath\(\)\[0\]/.test(capture)
);
/*
 * --- two-step logins: account on one page, password on the next -----------
 * accounts.google.com submits the identifier, navigates to
 * /signin/challenge/pwd, and that page renders no account field at all.
 */
check(
  'the account step remembers the account instead of prompting',
  /captureIdentifier/.test(capture) &&
    /function armIdentifier/.test(capture) &&
    /if \(!hasVisiblePassword\(\)\) \{/.test(capture) &&
    /setIdentifier: setIdentifier/.test(queue) &&
    /CAPTURE_USERNAME_TTL_MS/.test(queue)
);
check(
  'the password step is filed under that account',
  /takeIdentifier\(tab\.id, url\)/.test(queue) &&
    /String\(typedUser \|\| rememberedUser \|\| ''\)/.test(queue) &&
    /function takeIdentifier/.test(queue)
);
check(
  'a federated redirect confirms the login, a same-site auth step does not',
  /reason === 'navigation' \|\| reason === 'popup-opener'\) && cand\.fromTop/.test(queue) &&
    /authStepPath\(url\)/.test(queue) &&
    /function authStepPath/.test(queue) &&
    /page-ready at another url, ignored/.test(queue) &&
    /authStepPath\(cand\.url\)/.test(queue)
);
check(
  'advancing controls (Next / 下一步) arm the account step',
  /下一步/.test(capture) && /(continue\|next|next\|continue)/.test(capture)
);

check(
  'only the tab document can confirm a login',
  /window\.top !== window\) return;/.test(capture) &&
    /details\.frameId !== 0\) return;/.test(backgroundSources) &&
    /cand\.fromTop/.test(queue)
);

check(
  'the in-page unlock degrades to a popup window where offscreen is missing',
  /function offscreenSupported/.test(backgroundSources) &&
    /function openUnlockWindow/.test(backgroundSources) &&
    /chrome\.windows\.create\(/.test(backgroundSources) &&
    /if \(!offscreenSupported\(\)\) \{/.test(backgroundSources) &&
    /openUnlockWindow\(\)/.test(backgroundSources)
);

const popupJs = read('src/popup.js');
const popupHtml = read('src/popup.html');
check(
  'the unlock window sizes itself to its content without window scrollbars',
  /dist\/popup\.html\?unlockWindow=1/.test(backgroundSources) &&
    /URLSearchParams\(window\.location\.search\)/.test(popupJs) &&
    /classList\.add\('unlock-window'\)/.test(popupJs) &&
    /ResizeObserver/.test(popupJs) &&
    /chrome\.windows\.update\(/.test(popupJs) &&
    /html\.unlock-window/.test(popupHtml) &&
    /overflow: hidden !important/.test(popupHtml)
);

check(
  'the normal toolbar icon path is relative to the extension root',
  /String\(path\)\.replace\(\/\^\\\/\/, ''\)/.test(read('background/badge.js'))
);

/*
 * The entry mirror is written twice: storage.session is capped at 1 MB before
 * Chromium 112, so it holds a slimmed copy, while storage.local keeps the
 * complete entries the editor and the external API need.
 */
const mirrorLib = read('src/lib/mirrorEntries.js');
const cacheMemory = read('services/secureCacheMemory.js');
const mirrorWriters = all([
  'src/components/Unlock.vue',
  'src/components/EntryEdit.vue',
  'src/components/BrowseEntries.vue',
  'src/components/ManagePasswords.vue',
  'src/components/SaveCapture.vue',
  'src/components/SavePrompts.vue',
]);

check(
  'the session mirror drops notes and custom fields but keeps the fill data',
  /export function slimEntry/.test(mirrorLib) &&
    !/'notes',/.test(mirrorLib) &&
    /protectedData/.test(mirrorLib) &&
    /__slim/.test(mirrorLib)
);

check(
  'the entry mirror is written through saveEntries: slim to session, complete to local',
  /exports\.saveEntries = function/.test(cacheMemory) &&
    /slimEntries\(entries\)/.test(cacheMemory) &&
    /storageType === 'local'/.test(cacheMemory) &&
    !/secureCache\.save\('secureCache\.entries'/.test(mirrorWriters)
);

check(
  'never-lock restore keeps the session mirror slim and ignores stale deadlines',
  /slimEntries/.test(forget) &&
    /setData\('secureCache\.entries', slimEntries\(entries\)\)/.test(forget) &&
    /neverLock && key\.indexOf\('password'\) >= 0/.test(forget)
);

check(
  'a timed lock keeps the entry mirror until the master key deadline expires',
  // The one-minute sweep used to clear the mirror on every tick, which turned
  // "lock after 5 minutes / 1 hour / 8 hours" into "lock after one minute" for
  // the badge, autofill and login capture.
  !/lockTimedVault\(\)\s*\{[^}]*?clearData\('secureCache\.entries'\)/.test(forget) &&
    /var periodMinutes =/.test(forget) &&
    /settings\.setForgetTime\(key, Date\.now\(\) \+ periodMinutes \* 60000\)/.test(forget) &&
    /function lockVault\(key\)/.test(forget) &&
    /lockVault\(key\)\.then/.test(forget) &&
    /'lockVaultAt'/.test(forget)
);

check(
  'the popup arms an exact one-shot alarm for the auto-lock deadline',
  /chrome\.alarms\.create\('lockVaultAt', \{ when: forgetTime \}\)/.test(read('services/settings.js')) &&
    /chrome\.alarms\.clear\('lockVaultAt'\)/.test(read('services/settings.js'))
);

check(
  'changing the auto-lock setting re-arms the key that is already cached',
  /exports\.rearmAutoLock = function/.test(read('services/settings.js')) &&
    /rearmAutoLock\(this\.autoLockPeriod\)/.test(read('src/components/AdvancedSettings.vue'))
);

check(
  'the offscreen unlock agent writes the mirror through saveEntries too',
  /saveEntries\(fresh\)/.test(read('background/unlockAgent.js')) &&
    !/secureCache\.save\(/.test(read('background/unlockAgent.js'))
);

check(
  'a slim mirror is swapped for the complete local copy before it is cached',
  /isSlimMirror/.test(read('src/components/Unlock.vue')) &&
    /slim mirror → local entries=/.test(read('src/components/Unlock.vue'))
);

check(
  'the entry editor never saves a form seeded from a slim mirror',
  /entryHydrating/.test(read('src/components/EntryEdit.vue')) &&
    /this\.entry\.__slim/.test(read('src/components/EntryEdit.vue'))
);

check(
  'the external API answers from the complete local copy while unlocked',
  /getEntries: function \(\) \{/.test(backgroundSources) &&
    /return unlockedEntries\(\)\.then\(function \(sessionEntries\)/.test(backgroundSources) &&
    /localMemory\s*\.getData\('secureCache\.entries'\)/.test(backgroundSources)
);

/* ---- 会话配额：捕获记录走 local、镜像按预算裁剪、失败删键 ------------------ */
check(
  'capture records are written to local storage, not the 1 MB session quota',
  /captureMemory/.test(read('background/captureQueue.js')) &&
    /captureMemory\s*\.setData\(/.test(read('background/captureQueue.js')) &&
    /readRecord\(CAPTURE_QUEUE_KEY\)/.test(read('background/captureQueue.js')) &&
    /captureMemory: localMemory/.test(backgroundSources)
);

check(
  'a failed mirror write clears the session key instead of leaving stale data',
  /function onMirrorWriteFailed/.test(backgroundSources) &&
    /clearData\('secureCache\.entries'\)/.test(backgroundSources)
);

check(
  'the session mirror is fitted to a budget before it is written',
  /function writeFittedMirror/.test(backgroundSources) &&
    /fitMirror\(/.test(backgroundSources) &&
    /mirrorBudget\(sessionQuotaBytes\(\)\)/.test(backgroundSources)
);

check(
  'matching falls back to the local mirror only while the vault is unlocked',
  /function vaultUnlocked/.test(backgroundSources) &&
    /getCurrentMasterPasswordCacheKey\(\)/.test(backgroundSources) &&
    /function readMirrorEntries/.test(backgroundSources) &&
    /resolveEntries: readMirrorEntries/.test(backgroundSources) &&
    /resolveEntries/.test(read('background/captureQueue.js'))
);

check(
  'the settings page shows the memory management log',
  /memory\.log/.test(read('src/components/AdvancedSettings.vue')) &&
    /Memory management log/.test(read('src/components/AdvancedSettings.vue')) &&
    /MEMORY_LOG_KEY = 'memory\.log'/.test(read('services/memoryLog.js'))
);

check(
  'entry usage is recorded so eviction can keep recently used logins',
  /entryUsed/.test(backgroundSources) &&
    /noteUsage/.test(read('services/unlockedState.js')) &&
    /ENTRY_USAGE_KEY = 'entryUsage'/.test(read('services/entryUsage.js'))
);

/* ---- 登录作用域：不同系统不互相覆盖 ---------------------------------------- */
check(
  'an update requires the same login scope, not merely the same site',
  /export function loginScopeRank/.test(read('src/lib/matchLevel.js')) &&
    /loginScopeRank\(cand\.url, e\.url\)/.test(read('background/captureQueue.js')) &&
    /closestScope/.test(read('background/captureQueue.js'))
);

check(
  'the save window applies the same scope rule before updating an entry',
  /loginScopeRank\(url, savedUrl\)/.test(read('services/kdbx/dedupe.js')) &&
    /closestScope/.test(read('services/kdbx/dedupe.js'))
);

check(
  'a stale update item falls back to saving a new entry',
  /else if \(this\.isUpdate\) \{/.test(read('src/components/SaveCapture.vue')) &&
    /this\.entryId = ''/.test(read('src/components/SaveCapture.vue'))
);

check(
  'an already-saved password still silences the prompt across the whole site',
  /loginUrlRank\(cand\.url, e\.url\)/.test(read('background/captureQueue.js')) &&
    /passwordMatches: true/.test(read('background/captureQueue.js'))
);

/* ---- 填充候选与标题：多账号靠网址区分 -------------------------------------- */
check(
  'the fill list shows each account address when several accounts match',
  /showUrl: Boolean/.test(read('src/components/EntryRow.vue')) &&
    /class="entry-url"/.test(read('src/components/EntryRow.vue')) &&
    /showEntryUrl\(\)/.test(read('src/components/EntryList.vue')) &&
    /rows\.length > 1/.test(read('src/components/EntryList.vue')) &&
    /:show-url="showEntryUrl"/.test(read('src/components/EntryList.vue'))
);

check(
  'a captured login is titled with its address',
  /entryTitleFromUrl/.test(read('src/lib/utils.js')) &&
    /entryTitleFromUrl\(this\.form\.url\)/.test(read('src/components/SaveCapture.vue')) &&
    /entryTitleFromUrl\(item\.url\)/.test(read('src/components/SavePrompts.vue')) &&
    !/new URL\(this\.form\.url\)\.hostname/.test(read('src/components/SaveCapture.vue'))
);

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
