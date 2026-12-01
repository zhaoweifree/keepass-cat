<script>
import { setIgnoreExpired } from '@/lib/matchLevel.js';
import { isSlimMirror } from '@/lib/mirrorEntries.js';
import { setBadgeText, setBadgeBackgroundColor } from '@/lib/browser.js';
import { AUTOFILL_REFRESH_THROTTLE_MS } from '@/lib/constants.js';
import * as resumeState from '@/lib/resumeState.js';

import EntryList from '@/components/EntryList.vue';
import BrowseEntries from '@/components/BrowseEntries.vue';
import SavePrompts from '@/components/SavePrompts.vue';
import Spinner from 'vue-simple-spinner';
import Messenger from '@/components/Messenger.vue';
import { defineComponent } from 'vue';

/*
 * Open-time diagnostics.
 *
 * The popup occasionally takes a noticeable moment to appear and it only happens
 * now and then, so the timings are left in place: every line is prefixed with the
 * milliseconds since this bundle started, which makes a slow open readable from a
 * pasted console dump. About ten lines per popup open — cheap enough to keep.
 */
const OPEN_T0 = typeof performance !== 'undefined' ? performance.now() : 0;
function perfLog(step, extra) {
  if (typeof console === 'undefined' || typeof performance === 'undefined') return;
  const ms = Math.round(performance.now() - OPEN_T0);
  console.log('[perf] ' + step + ' @' + ms + 'ms' + (extra === undefined ? '' : ' ' + extra));
}

export default defineComponent({
  components: {
    EntryList,
    BrowseEntries,
    SavePrompts,
    Spinner,
    Messenger,
  },
  props: {
    /* Service dependeicies */
    unlockedState: Object,
    secureCache: Object,
    settings: Object,
    keepassService: Object,
    links: Object,
    passwordFileStoreRegistry: Object,
  },
  data() {
    return {
      /* UI state data */
      unlockedMessages: {
        warn: '',
        error: '',
      },
      busy: false,
      // The database row opens a list in place, the same way the keyfile row does.
      databasePicker: false,
      databases: [],
      // True from mount until we know whether to show the unlock form or jump
      // straight to the entries. The template keeps the layout but hides it, so
      // the form never flashes for a remembered password.
      initializing: true,
      // True when Chrome wants a fresh gesture before the local file can be read.
      // Set when the background refresh could not read a local-file database because
      // Chrome needs a user gesture; the first click retries it.
      autoSyncPending: false,
      // Local-file database: show the small floating sync button.
      isLocalFile: false,
      // Bumped whenever the cached entries change, so the list remounts and re-reads
      // the (non-reactive) unlockedState cache.
      listVersion: 0,
      syncing: false,
      syncToast: '',
      isUnlocked: false,
      masterPassword: '',
      // Saved accounts for the current page while the vault is locked (title +
      // username only). Choosing one is a request to fill it once unlocked.
      siteAccounts: [],
      selectedAccountId: '',
      // Resolves once the tab URL and its credential frames are known; the
      // unlock form never waits for it.
      tabDetailsPromise: null,
      isMasterPasswordInputVisible: false,
      keyFiles: [], // list of all available
      selectedKeyFile: undefined, // chosen keyfile object
      rememberPeriod: 1, // minutes the key stays cached; -1 = never lock
      rememberPeriodText: '',
      databaseFileName: '',
      keyFilePicker: false,
      showBrowse: false,
      slider_options: [
        {
          time: 1,
          text: 'Lock after 1 minute',
          short: '1m',
        },
        {
          time: 5,
          text: 'Lock after 5 minutes',
          short: '5m',
        },
        {
          time: 30,
          text: 'Lock after 30 minutes',
          short: '30m',
        },
        {
          time: 60,
          text: 'Lock after 1 hour',
          short: '1h',
        },
        {
          time: 480,
          text: 'Lock after 8 hours',
          short: '8h',
        },
        {
          time: -1,
          text: 'Never lock',
          short: 'never',
        },
      ],
      slider_int: 0,
    };
  },
  computed: {
    selectedKeyFileName: function () {
      if (this.selectedKeyFile !== undefined) return this.selectedKeyFile.name;
      return this.$t('No keyfile selected. (click to change)');
    },
  },
  watch: {
    unlockedMessages: {
      handler(newval) {
        this.unlockedState.cacheSet('unlockedMessages', newval);
      },
      deep: true,
    },
    // The unlock form is re-mounted several times while the popup opens (the
    // startup veil, the silent-unlock attempt), and every re-mount drops the
    // focus that the previous one had. Put the caret back in the password field
    // whenever the form is on screen — but only if the user has not already
    // reached another control.
    busy(value) {
      if (!value && !this.isUnlocked) this.focusMasterPassword();
    },
    isUnlocked(value) {
      if (!value) this.focusMasterPassword();
      else if (this.$refs.savePrompts) this.$refs.savePrompts.reload();
    },
    // The form exists during initialisation but is `visibility: hidden` until the
    // veil lifts, and a hidden element cannot take focus. This is the flip that
    // actually makes the caret land in the field on open.
    initializing(value) {
      if (!value) this.focusMasterPassword();
    },
  },
  async mounted() {    perfLog('mount');
    // The popup matches entries with the same rule as the background; this switch
    // decides whether expired entries are candidates at all.
    this.settings.getSetIgnoreExpired().then(setIgnoreExpired).catch(() => {});
    // Prime the group names from the last snapshot: the entries may come from the
    // cache without the database being loaded, and a group with no entries must
    // still appear in the group pickers.
    this.keepassService.loadCachedGroups();
    // Key files are needed by the form even when the database opens straight from the
    // cache (no silent unlock runs then, and the picker used to be empty).
    this.loadKeyFiles();
    // Same for the remember-period label and the field visibility rules.
    this.loadDatabaseUsage();
    // Same for the remember-period label: without this the slider read "(slide to
    // choose)" with no value until a silent unlock happened to run.
    this.settings
      .getSetDefaultRememberPeriod()
      .then((period) => this.setRememberPeriod(period))
      .catch(() => this.setRememberPeriod(0));
    // Safety net: the auto-unlock chain can stall (e.g. a stuck file read), and the
    // initial veil would then leave the popup permanently blank. Reveal the form
    // instead; whatever stalled is reported in the console.
    setTimeout(() => {
      if (this.initializing) {
        console.warn('[unlock-mount] init did not settle; showing the form');
        this.initializing = false;
      }
    }, 2500);
    // A local-file read needs a user gesture, and the popup opens without one, so the
    // open-time refresh cannot read the file. Retry on the first click anywhere.
    this.firstClickHandler = () => {
      if (!this.autoSyncPending) return;
      this.autoSyncPending = false;
      this.silentRefresh(this.unlockedState.cacheGet('allEntries') || []);
    };
    document.addEventListener('click', this.firstClickHandler, { once: true });

    this.settings.getCurrentDatabaseChoice().then((choice) => {
      this.isLocalFile = !!choice && choice.providerKey === 'localfile';
    }).catch(() => {});

    // Restore browse state
    if (this.unlockedState.cacheGet('showBrowse')) this.showBrowse = true;
    /*
     * Tab details drive entry ranking and filling; they are NOT needed to draw
     * the unlock form. They used to be awaited here before anything else, which
     * is why opening the popup on a page with a slow iframe stayed blank until
     * the 2.5 s watchdog below. Now they load in parallel and only the paths
     * that rank or fill entries wait for them (see awaitTabDetails()).
     */
    this.tabDetailsPromise = Promise.resolve()
      .then(() => this.unlockedState.getTabDetails())
      .then(() => perfLog('tab-details'))
      .catch((err) => {
        console.warn('[unlock-mount] tab details failed:', err && err.message);
      });

    if (!this.isUnlocked) {

      // Firefox's popup panel takes keyboard focus asynchronously (Bug 1324255):
      // until the document actually has focus, element.focus() only sets
      // activeElement and typed keys go nowhere. Poll until the document is
      // focused instead of betting on a single focus event that may have fired
      // before this component mounted, or may never fire at all.
      let focus = () => {
        let doFocus = () => {
          this.focusMasterPassword();
        };
        let attempt = 0;
        const focusWhenReady = () => {
          if (document.hasFocus() || attempt >= 20) {
            doFocus();
            return;
          }
          attempt += 1;
          setTimeout(focusWhenReady, 50);
        };
        focusWhenReady();
      };

      console.log('[unlock-mount] starting, session get...');
      try {
        /*
         * The cached entry list may exist while the vault is LOCKED (the local
         * copy feeds the in-page icon). Cached entries are only shown as the
         * unlocked list when a cached master key exists; without one the user
         * gets the real unlock screen instead of a read-only lookalike that
         * cannot save or fill.
         *
         * Both reads start together, and the lock state decides the first paint:
         * reading the entries is useless while locked, and the entries can be
         * rendered without waiting for them to land.
         */
        const usagePromise = this.settings.getCurrentDatabaseUsage().catch(() => null);
        const entriesPromise = this.secureCache.get('secureCache.entries').catch(() => undefined);
        // A stuck storage/port answer falls back to "locked": the unlock form is
        // always safe to show, a blank window is not.
        const usage = await Promise.race([
          usagePromise,
          new Promise((resolve) => setTimeout(() => resolve(null), 700)),
        ]);
        const hasCachedKey = !!(usage && usage.passwordKey !== undefined);
        perfLog('lock-state', 'cachedKey=' + hasCachedKey);

        if (!hasCachedKey) {
          console.log('[unlock-mount] no cached key: locked, showing the unlock form');
          perfLog('first-paint', 'source=locked-form');
          this.busy = false;
          this.initializing = false;
          // This site's saved accounts (usernames only), so one can be chosen
          // before the master password is typed.
          this.loadSiteAccounts();
          // Still runs for keyfile-only vaults: they can open with no password.
          this.autoUnlock();
        } else {
          perfLog('cache-read-start', 'session');
          let entries = await Promise.race([
            entriesPromise,
            new Promise((resolve) => setTimeout(() => resolve(undefined), 700)),
          ]);
          perfLog('cache-read', 'session entries=' + ((entries && entries.length) || 0));
          /*
           * The session copy is slimmed (its quota is 1 MB before Chromium 112)
           * and therefore carries no notes or custom fields. Everything below
           * this point — allEntries, and the entry editor that fills its form
           * from allEntries — needs the complete entry, so swap in the local
           * copy the moment the mirror turns out to be slim. Without this the
           * first save from the editor would write the emptied fields back.
           */
          if (isSlimMirror(entries)) {
            try {
              const full = await this.secureCache.get('secureCache.entries', 'local');
              entries = Array.isArray(full) && full.length ? full : null;
            } catch (e) {
              entries = null;
            }
            perfLog('cache-read', 'slim mirror → local entries=' + ((entries && entries.length) || 0));
          }
          if (!entries || !entries.length) {
            // Session empty — try the local copy for instant display.
            try {
              entries = await this.secureCache.get('secureCache.entries', 'local');
            } catch (e) {
              entries = undefined;
            }
            perfLog('cache-read', 'local entries=' + ((entries && entries.length) || 0));
          }
          if (entries && entries.length) {
            await this.awaitTabDetails();
            this.showResults(entries, true);
            perfLog('first-paint', 'source=cache entries=' + entries.length);
            this.silentRefresh(entries);
          } else {
            perfLog('first-paint', 'source=auto-unlock');
            this.autoUnlock();
          }
        }
      } catch (err) {
        console.error('[unlock-mount] session get crashed:', err);
        this.initializing = false;
        this.busy = false;
        this.autoUnlock();
      }
      console.log('[unlock-mount] done, busy:', this.busy);
      perfLog('mounted-done', 'unlocked=' + this.isUnlocked);
      this.busy = false;
      focus();
    }
    //set knowlege from the URL
    this.databaseFileName = decodeURIComponent(this.$router.getRoute().title);

    // A popup can receive keyboard focus after this component mounted (the
    // Firefox panel does, and so does a popup opened while the browser window was
    // in the background). Re-arm the caret whenever the document gains focus.
    this.onWindowFocus = () => {
      if (!this.isUnlocked) this.focusMasterPassword();
    };
    window.addEventListener('focus', this.onWindowFocus);
  },
  beforeUnmount() {
    if (this.onWindowFocus) window.removeEventListener('focus', this.onWindowFocus);
  },
  methods: {
    /*
     * Wait for the tab's URL and credential-bearing frames, but never longer
     * than it takes for them to time out on their own. Ranking an entry list
     * without the tab URL would offer the wrong matches, so the callers that
     * rank or fill do wait — the unlock form itself does not.
     */
    async awaitTabDetails() {
      const cap = (p, ms) =>
        Promise.race([
          Promise.resolve(p).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, ms)),
        ]);
      await cap(this.tabDetailsPromise, 1200);
      if (this.unlockedState && this.unlockedState.framesReady) {
        await cap(this.unlockedState.framesReady, 1200);
      }
    },
    /*
     * While locked, list the accounts saved for the current page so the user can
     * pick one before typing the master password. The background computes the
     * match from its own (still encrypted) entry mirror, so this works before
     * any unlock and needs no tab details in the popup.
     */
    loadSiteAccounts() {
      const ask = (tabId) => {
        try {
          const message = { m: 'lockedSiteMatches' };
          // The tab the popup was opened from; without it the background falls
          // back to the active tab of the current window.
          if (typeof tabId === 'number') message.tabId = tabId;
          chrome.runtime.sendMessage(message, (resp) => {
            void chrome.runtime.lastError;
            if (this.isUnlocked) return;
            if (resp && Array.isArray(resp.entries)) {
              this.siteAccounts = resp.entries.slice(0, 12);
              console.log('[unlock-mount] site accounts:', this.siteAccounts.length);
            }
          });
        } catch (e) {}
      };
      // Wait for the tab id, but never hold the list hostage to it.
      Promise.race([
        Promise.resolve(this.tabDetailsPromise).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]).then(() => {
        if (this.isUnlocked) return;
        const tabId = this.unlockedState && this.unlockedState.tabId;
        ask(typeof tabId === 'number' ? tabId : undefined);
      });
    },
    /*
     * After a database switch the silent unlock may or may not open the new
     * file; if the form stays up, this page's accounts for the NEW file have to
     * be listed (the previous file's list was dropped). The reply is discarded
     * when an unlock lands first (see loadSiteAccounts), and showResults clears
     * the list anyway.
     */
    showSiteAccountsSoon() {
      setTimeout(() => {
        if (!this.isUnlocked) this.loadSiteAccounts();
      }, 400);
    },
    pickAccount(account) {
      if (!account) return;
      this.selectedAccountId = this.selectedAccountId === account.id ? '' : account.id;
      if (this.selectedAccountId) this.focusMasterPassword();
    },
    /*
     * Finish a pick made on the locked screen: the vault is open now, so the
     * password can be decrypted and filled. autofill() closes the popup, which
     * is what the user expects after choosing an account here.
     */
    fillSelectedAccount() {
      if (!this.selectedAccountId) return;
      const id = this.selectedAccountId;
      this.selectedAccountId = '';
      const entries = this.unlockedState.cacheGet('allEntries') || [];
      const entry = entries.filter((e) => String(e.id) === String(id))[0];
      if (!entry) return;
      // autofill() posts into the tab recorded by getTabDetails() and then closes
      // this window. Without a tab id (tab lookup failed) the fill would go
      // nowhere and the popup would close silently, so leave the entry list on
      // screen instead.
      if (typeof this.unlockedState.tabId !== 'number') {
        console.warn('[unlock] no tab to fill; keeping the popup open');
        return;
      }
      try {
        this.unlockedState.autofill(entry);
      } catch (e) {
        console.warn('[unlock] autofill after unlock failed:', e && e.message);
      }
    },
    /**
     * Put the caret in the master password field.
     *
     * Called whenever the form (re)appears: while the popup initialises, `busy`
     * flips and the whole form is unmounted, which silently drops focus, so the
     * user had to click the field before typing. It deliberately refuses to steal
     * focus from any control the user already reached.
     */
    focusMasterPassword() {
      this.$nextTick(() => {
        const input = this.$refs.masterPassword;
        if (!input || this.busy || this.isUnlocked || this.initializing) return;
        const active = document.activeElement;
        // Never steal focus from a control the user already reached.
        if (active && active !== document.body && active !== document.documentElement && active !== input) {
          return;
        }
        input.focus();
        // Some platforms hand the popup its keyboard focus after the first
        // focus() lands; retrying once on the next frame costs nothing and makes
        // typed characters arrive in the field.
        if (document.activeElement !== input) {
          requestAnimationFrame(() => {
            if (!this.isUnlocked && !this.initializing) input.focus();
          });
        }
      });
    },
    setRememberPeriod(time_int) {
      /* Args: optional time_int
       * if time_int is given, derive slider_int
       * else assume slider_int is alread set.
       */
      // Legacy values from the old "remember" slider: "do not remember" (0)
      // becomes the 1-minute default, "forever" (-2) becomes never lock (-1).
      if (time_int === 0) time_int = 1;
      if (time_int === -2) time_int = -1;
      let slider_option_index;
      if (time_int !== undefined) {
        slider_option_index = ((t) => {
          for (let i = 0; i < this.slider_options.length; i++) {
            if (this.slider_options[i].time === t) return i;
          }
          return 0;
        })(time_int);
      } else {
        slider_option_index = parseInt(this.slider_int, 10);
      }
      // Never leave the label blank: an invalid index (NaN from an unset slider, or a
      // value outside the options) falls back to the first option.
      if (
        !Number.isInteger(slider_option_index) ||
        slider_option_index < 0 ||
        slider_option_index >= this.slider_options.length
      ) {
        slider_option_index = 0;
      }
      this.slider_int = slider_option_index;
      this.rememberPeriod = this.slider_options[slider_option_index].time;
      this.rememberPeriodText = this.slider_options[slider_option_index].text;
    },
    closeWindow(event) {
      window.close();
    },
    /*
     * Recycle-bin housekeeping that runs once per unlock: entries older than
     * 90 days leave the bin for good. Only a real purge writes the vault.
     */
    purgeExpiredRecycleBin() {
      this.keepassService
        .purgeExpiredRecycleBin(90)
        .then((out) => {
          if (out && out.buffer) return this.keepassService.uploadDatabase(out.buffer);
        })
        .catch(() => {});
    },
    /*
     * The inline icon fills only the username while the vault is locked and
     * opens this popup. Now that the vault is unlocked, finish that fill with
     * the password.
     */
    consumePendingFill() {
      try {
        chrome.runtime.sendMessage({ m: 'consumePendingFill' }, (resp) => {
          void chrome.runtime.lastError;
          if (
            !resp ||
            !resp.pending ||
            typeof resp.pending.tabId !== 'number' ||
            resp.pending.tabId < 0
          ) {
            return;
          }
          // The record only names the entry; the entries decrypted by this
          // unlock are right here, so no second read of the background mirror
          // (which may not have been written yet) is needed.
          const entries = this.unlockedState.cacheGet('allEntries') || [];
          const entry = entries.filter((e) => String(e.id) === String(resp.pending.entryId))[0];
          if (!entry) return;
          let username = '';
          let password = '';
          try {
            username = this.unlockedState.getDecryptedAttribute(entry, 'userName') || '';
            password = this.unlockedState.getDecryptedAttribute(entry, 'password') || '';
          } catch (e) {
            return;
          }
          if (!username && !password) return;
          /*
           * The page tab may be reloading its content script right after the
           * unlock (the popup opening can pause it, and a re-inject races this
           * message). One retry covers that window; a page that never had the
           * script answers with an error both times and is simply left alone.
           */
          const sendFill = (attempt) => {
            try {
              chrome.tabs.sendMessage(
                resp.pending.tabId,
                {
                  m: 'fillPassword',
                  u: username,
                  p: password,
                  o: resp.pending.url,
                  force: true,
                },
                () => {
                  const err = chrome.runtime.lastError;
                  if (!err) return;
                  /*
                   * "The message port closed before a response was received" is
                   * the NORMAL outcome: the content script fills and never calls
                   * sendResponse. Only a missing receiving end (the frame is
                   * reloading and has no content script yet) is worth a retry.
                   */
                  const noReceiver = /Receiving end does not exist|Could not establish connection/i.test(
                    err.message || ''
                  );
                  if (noReceiver && attempt < 2) {
                    setTimeout(() => sendFill(attempt + 1), 300);
                    return;
                  }
                  if (noReceiver) console.warn('[pendingFill] fill not delivered:', err.message);
                }
              );
            } catch (e) {}
          };
          sendFill(0);
        });
      } catch (e) {}
    },
    chooseKeyFile(index) {
      if (index !== undefined)
        if (index >= 0) this.selectedKeyFile = this.keyFiles[index];
        else this.selectedKeyFile = undefined;
      this.keyFilePicker = false;
    },
    // The database row opens its list in place, like the keyfile row below it.
    toggleDatabasePicker() {
      this.databasePicker = !this.databasePicker;
      if (this.databasePicker) this.loadDatabases();
    },
    loadDatabases() {
      if (!this.passwordFileStoreRegistry) return;
      this.databases = [];
      this.passwordFileStoreRegistry.listFileManagers('listDatabases').forEach((provider) => {
        provider
          .listDatabases()
          .then((databases) => {
            if (!databases || !databases.length) return;
            databases.forEach((database) => {
              database.provider = provider;
            });
            this.databases = this.databases.concat(databases);
          })
          .catch((err) => {
            // A provider that is offline must not hide the databases the other
            // providers returned.
            console.warn('[databases] listDatabases failed for ' + provider.key + ':', err && err.message);
          });
      });
    },
    isCurrentDatabase(db) {
      const route = this.$router.getRoute() || {};
      return !!db && !!db.provider && db.title === this.databaseFileName && db.provider.key === route.provider;
    },
    chooseDatabase(db) {
      if (!db || !db.provider) return;
      if (this.isCurrentDatabase(db)) {
        this.databasePicker = false;
        return;
      }
      const provider = db.provider;
      const info = provider.getDatabaseChoiceData(db);
      this.databasePicker = false;
      this.settings
        .saveCurrentDatabaseChoice(info, provider)
        .then(() => {
          /*
           * This screen stays mounted (the virtual router only toggles visibility),
           * so everything derived from the previous choice is reset here instead of
           * reloading the popup — a reload flashes the whole window.
           */
          this.keepassService.resetForDatabaseSwitch();
          this.unlockedState.cacheSet('allEntries', []);
          this.unlockedState.cacheSet('priorityEntries', []);
          this.secureCache.clear('secureCache.entries');
          this.secureCache.clear('secureCache.entries', 'local');
          // The remembered screen belongs to the previous database.
          resumeState.clearAll();
          if (this.secureCache && this.secureCache.clear) {
            this.secureCache.clear('resume.draft');
          }
          this.databaseFileName = db.title;
          this.isUnlocked = false;
          this.showBrowse = false;
          this.selectedKeyFile = undefined;
          this.masterPassword = '';
          this.unlockedMessages.error = '';
          this.unlockedMessages.warn = '';
          // Form flags belong to the old database; loadDatabaseUsage() sets them
          // again for the new one (and leaves them untouched when it has no usage).
          this.hidePassword = undefined;
          this.hideKeyFile = undefined;
          this.rememberedPassword = false;
          // The account list belongs to the previous file: drop it now and let
          // the silent-unlock chain reload it for the new one.
          this.siteAccounts = [];
          this.selectedAccountId = '';
          this.listVersion += 1;
          this.$router.route('/unlock/' + provider.key + '/' + encodeURIComponent(db.title));
          this.loadKeyFiles();
          return this.loadDatabaseUsage();
        })
        .then(() => {
          // Honour a remembered password for the newly chosen file, if any.
          this.autoUnlock();
          // autoUnlock can still leave the form up (no credentials for the new
          // file); the locked screen then needs the new file's account list.
          this.showSiteAccountsSoon();
        })
        .catch((err) => {
          this.unlockedMessages.error = (err && err.message) || String(err);
        });
    },
    toggleBrowse() {
      this.showBrowse = !this.showBrowse;
      this.unlockedState.cacheSet('showBrowse', this.showBrowse);
      // Survive a popup close: reopening lands on the same list/browse view.
      resumeState.setShowBrowse(this.showBrowse);
    },
    forgetPassword() {
      this.showBrowse = false;
      this.unlockedState.cacheSet('showBrowse', false);
      // An intentional lock drops the session restore too: a typed-but-unsaved
      // draft must not come back after the next unlock.
      resumeState.clearAll();
      if (this.secureCache && this.secureCache.clear) {
        this.secureCache.clear('resume.draft');
      }
      this.settings.getCurrentMasterPasswordCacheKey().then((key) => {
        if (key !== null) {
          this.secureCache.clear(key);
          this.secureCache.clear(key, 'local');
        }
        // Only the SESSION entry mirror goes. The encrypted local mirror stays so
        // the in-page fill icon keeps offering this site's accounts (username
        // only; passwords stay protected) exactly as it does after an auto-lock —
        // manual lock used to wipe it, which made the icon vanish from every
        // login page until the next unlock. The database switch path above still
        // drops the local copy: it belongs to the previous file.
        this.secureCache.clear('secureCache.entries');
        this.unlockedState.clearClipboardState();
        this.unlockedState.clearCache(); // new
        this.isUnlocked = false;
        // Freshly locked: offer this page's accounts again, exactly like a popup
        // opened while locked (the list is only ever built on that path).
        this.siteAccounts = [];
        this.selectedAccountId = '';
        this.loadSiteAccounts();
        // The icon must fall back to the locked state — and to the pending-save
        // count when logins are waiting, which is why this is not just "clear".
        try {
          chrome.runtime.sendMessage({ m: 'refreshBadge' }, () => void chrome.runtime.lastError);
        } catch (e) {}
        setBadgeText({ text: '' });
      });
    },
    // Every URL whose login form this tab can show: the top document plus any
    // frames. A page may embed its login form from another origin
    // (email.163.com -> dl.reg.163.com), and entries are saved for that origin.
    siteUrls() {
      const top = this.unlockedState.fullUrl || this.unlockedState.url;
      const urls = top ? [top] : [];
      (this.unlockedState.frameUrls || []).forEach((url) => {
        if (url && urls.indexOf(url) < 0) urls.push(url);
      });
      return urls;
    },
    showResults(entries, fromCache) {
      // Results are on screen: the initial veil (which keeps the unlock form from
      // flashing for users whose password is remembered) can go.
      this.initializing = false;
      // The locked account list belongs to the locked screen; once the vault is
      // open it must not be left behind for a later re-lock. The *selection* is
      // kept: fillSelectedAccount() runs right after this and needs it.
      this.siteAccounts = [];
      // A successful read means the file grant is actually in place, whatever
      // queryPermission() claimed; drop any stale "grant needed" prompt.
      // The cache below is a plain object, not reactive: bump the key so the list
      // remounts and re-reads it instead of waiting for a navigation.
      this.listVersion += 1;
      console.log('[showResults] entries:', entries ? entries.length : 0, 'fromCache:', fromCache);
      this.unlockedMessages.warn = '';
      this.unlockedMessages.error = '';
      this.keepassService.rankEntries(entries, this.siteUrls()); // in-place

      let allEntries = entries;
      // Cascade: show highest matching level first
      let priorityEntries = entries.filter((e) => e.matchRank === 100);
      if (priorityEntries.length === 0) priorityEntries = entries.filter((e) => e.matchRank === 75);
      if (priorityEntries.length === 0) priorityEntries = entries.filter((e) => e.matchRank === 50);
      if (priorityEntries.length === 0) priorityEntries = entries.filter((e) => e.matchRank === 25);
      priorityEntries.sort((a, b) => b.matchRank - a.matchRank);

      if (priorityEntries.length == 0) {
        this.unlockedMessages.warn = this.$t('No matches found for this site.');
      }

      // Cache in memory
      this.unlockedState.cacheSet('allEntries', allEntries);
      this.unlockedState.cacheSet('priorityEntries', priorityEntries);

      //save longer term (in encrypted storage): the session copy feeds every
      // extension page while unlocked; the local copy lets the in-page icon
      // still offer *accounts* while locked (passwords stay locked), and it
      // backs the never-lock restore across restarts.
      if (!fromCache) {
        this.secureCache.saveEntries(entries);
        this.secureCache.saveEntries(entries, 'local');
      }
      this.busy = false;
      this.isUnlocked = true;

      // Badge: show matched count on extension icon
      let badgeCount = priorityEntries.length;
      if (badgeCount > 0) {
        setBadgeText({ text: String(badgeCount) });
          setBadgeBackgroundColor({ color: '#0089ec' });
      } else {
        setBadgeText({ text: '' });
      }

      // A login was captured on a webpage and the user asked to save it, or
      // the popup had an edit form open when it was last closed. The vault is
      // unlocked now, so jump to the right screen.
      this.routeAfterUnlock();
    },
    // What to show right after a successful unlock. The screen the user last
    // had open is restored (session continuity), provided it still makes sense.
    // Captured logins are NOT routed anywhere: the SavePrompts list sits on top
    // of the entry list, so the user can handle them without losing their place.
    async routeAfterUnlock() {
      let state = null;
      try {
        state = await resumeState.loadFresh();
      } catch (e) {
        state = null;
      }
      if (!state) return;
      if (state.showBrowse) this.showBrowse = true;
      const route = state.route || '';
      if (route.indexOf('/entry-edit/') !== 0) return;
      // An existing entry may have been deleted meanwhile; 'new' always works.
      const entryId = route.substring('/entry-edit/'.length).split('?')[0];
      const entries = this.unlockedState.cacheGet('allEntries') || [];
      const stillThere =
        entryId === 'new' ||
        entries.some(function (entry) {
          return String(entry.id) === entryId;
        });
      if (!stillThere) {
        resumeState.clearAll();
        return;
      }
      resumeState.beginResume(route);
      this.$router.route(route);
    },
    silentRefresh(cachedEntries) {
      // Auto-sync: after showing cached entries, quietly re-fetch from the backend
      // and refresh the UI/cache if the database changed on another device.
      var self = this;
      var __refreshT0 = performance.now();
      chrome.storage.local.get('lastSync', function (items) {
        var now = Date.now();
        var last = items.lastSync || 0;
        // Throttle only when this page already has the database in memory. A popup that
        // reopened after a restart has nothing loaded, and skipping the check left the
        // cached list stale until some other action happened to load the database.
        if (now - last < AUTOFILL_REFRESH_THROTTLE_MS && self.keepassService.isDbLoaded()) return; // at most once per 30s
        self.keepassService
          .refreshIfChanged()
          .then(function (fresh) {
            perfLog(
              'silent-refresh',
              (fresh === null ? 'unchanged' : 'reloaded') +
                ' in ' +
                Math.round(performance.now() - __refreshT0) +
                'ms'
            );
            if (fresh === null) return chrome.storage.local.set({ lastSync: Date.now() }); // file unchanged
            self.keepassService.rankEntries(fresh, self.siteUrls());
            if (!self.entriesEqual(fresh, cachedEntries)) {
              // Update cache in place WITHOUT re-running showResults, which would
              // steal a pending fill from a fresh shortcut popup.
              self.unlockedState.cacheSet('allEntries', fresh);
              var priority = fresh.filter(function (e) { return e.matchRank === 100; });
              if (!priority.length) priority = fresh.filter(function (e) { return e.matchRank === 75; });
              if (!priority.length) priority = fresh.filter(function (e) { return e.matchRank === 50; });
              if (!priority.length) priority = fresh.filter(function (e) { return e.matchRank === 25; });
              self.unlockedState.cacheSet('priorityEntries', priority);
              // The cache is a plain object, so the list would not repaint on its own;
              // bumping the key remounts it (WebDAV had the same stale-list bug).
              self.listVersion += 1;
              self.secureCache.saveEntries(fresh);
              self.settings.getSetDefaultRememberPeriod().then(function (period) {
                // -1 is the current "never lock", -2 the legacy value it replaced.
                // The local mirror must follow every refresh in that mode, or a
                // browser restart restores an older copy of the vault.
                if (period === -1 || period === -2) {
                  self.secureCache.saveEntries(fresh, 'local');
                }
              });
            }
            chrome.storage.local.set({ lastSync: Date.now() });
          })
          .catch(function (err) {
            perfLog('silent-refresh', 'failed in ' + Math.round(performance.now() - __refreshT0) + 'ms: ' + (err && err.message));
            // offline / session expired / auth error → keep cached data, stay silent
            console.warn('[silentRefresh] skipped:', err && err.message);
            if (err && err.code === 'localfile-permission-required') {
              // Reading a local file needs a user gesture; the first click retries.
              self.autoSyncPending = true;
            }
          });
      });
    },
    entriesEqual(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
      if (a.length !== b.length) return false;
      // strip transient UI-derived fields before comparing
      var canon = function (arr) {
        return arr
          .map(function (e) {
            var c = {};
            for (var k in e) {
              if (k === 'matchRank' || k === 'filterKey' || k === 'view_is_active') continue;
              c[k] = e[k];
            }
            return c;
          })
          .sort(function (x, y) {
            var xk = x.id || x.title || x.userName || x.url || '';
            var yk = y.id || y.title || y.userName || y.url || '';
            return xk < yk ? -1 : xk > yk ? 1 : 0;
          });
      };
      return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
    },
    // Silent unlock using only the cached credentials. Never prompts and never decrypts
    // with an empty password: this used to be called from the grant path, which
    // decrypted with '' and reported "invalid key" right after the grant succeeded.
    autoUnlock() {
      perfLog('auto-unlock-start');

      this.loadKeyFiles()
        .then(() => this.settings.getSetDefaultRememberPeriod())
        .then((rememberPeriod) => {
          this.setRememberPeriod(rememberPeriod);
          return this.settings.getCurrentDatabaseUsage();
        })
        .then((usage) => {
          this.hidePassword = usage.requiresPassword === false;
          this.hideKeyFile = usage.requiresKeyfile === false;
          this.rememberedPassword = usage.passwordKey !== undefined;
          // usage.rememberPeriod is deliberately NOT applied: it is a record of
          // what a PREVIOUS unlock used, and applying it here let the last-used
          // value overwrite the "Auto lock" setting the user chose in the
          // advanced settings (the setting reverted the moment a popup opened).

          if (usage.passwordKey !== undefined && usage.requiresKeyfile === false) {
            perfLog('auto-unlock', 'path=cached-password');
            this.unlock(usage.passwordKey, true);
          } else if (usage.keyFileName !== undefined) {
            let matches = this.keyFiles.filter((kf) => kf.name === usage.keyFileName);
            if (matches.length > 0) {
              this.selectedKeyFile = matches[0];
              if (this.hidePassword === true || usage.passwordKey !== undefined) {
                this.unlock(usage.passwordKey, true);
                // unlock() clears the veil on success or failure; nothing else to do.
                return;
              }
            }
            // Stored keyfile could not be used for a silent unlock: fall through and
            // show the form. Without this the veil stayed up forever and the popup
            // was blank until the watchdog fired.
            perfLog('auto-unlock', 'path=no-usable-keyfile');
            this.busy = false;
            this.initializing = false;
          } else {
            // No cached credentials — show unlock UI
            perfLog('auto-unlock', 'path=no-credentials');
            this.busy = false;
            this.initializing = false;
          }
        })
        .catch((err) => {
          console.error('[autounlock] failed:', err);
          if (err && err.code === 'localfile-permission-required') {
          }
          this.busy = false;
          this.initializing = false;
        });
    },
    clickUnlock(event) {
      event.preventDefault();
      this.unlock();
    },
    // Opening the picker must not deselect the current keyfile, and it must always
    // have the list: keyFiles used to be loaded only by the silent unlock path, so a
    // popup that opened from the entry cache showed an empty picker.
    toggleKeyFilePicker() {
      this.keyFilePicker = !this.keyFilePicker;
      if (this.keyFilePicker) this.loadKeyFiles();
    },
    // Load the key files and keep the stored choice selected even when the silent
    // unlock path never ran (entries served from the cache).
    loadKeyFiles() {
      return this.settings
        .getKeyFiles()
        .then((keyFiles) => {
          this.keyFiles = keyFiles || [];
          if (this.selectedKeyFile !== undefined) return;
          return this.settings.getCurrentDatabaseUsage().then((usage) => {
            if (!usage || !usage.keyFileName) return;
            const match = this.keyFiles.filter((kf) => kf.name === usage.keyFileName)[0];
            if (match) this.selectedKeyFile = match;
          });
        })
        .catch((err) => {
          console.warn('[unlock] could not load key files:', err && err.message);
        });
    },
    // The saved usage decides which fields the form shows (password-only/keyfile-only)
    // and whether the password is remembered. It used to be read only by the silent
    // unlock path, so a popup opened from the cache showed both fields regardless.
    loadDatabaseUsage() {
      return this.settings
        .getCurrentDatabaseUsage()
        .then((usage) => {
          if (!usage) return;
          this.hidePassword = usage.requiresPassword === false;
          this.hideKeyFile = usage.requiresKeyfile === false;
          this.rememberedPassword = usage.passwordKey !== undefined;
          // The auto-lock interval comes from the advanced settings only (see
          // autoUnlock): the recorded per-database value is stale by design.
        })
        .catch((err) => {
          console.warn('[unlock] could not read the database usage:', err && err.message);
        });
    },
    // Manual sync: the click supplies the gesture the background check lacks. Reports
    // what changed so the user knows the click did something.
    async syncNow() {
      if (this.syncing) return;
      this.autoSyncPending = false;
      this.syncing = true;
      try {
        const before = this.unlockedState.cacheGet('allEntries') || [];
        const fresh = await this.keepassService.refreshIfChanged();
        if (fresh === null) {
          this.showSyncToast(this.$t('No changes'));
          return;
        }
        this.keepassService.rankEntries(fresh, this.siteUrls());
        const changed = this.countEntryChanges(before, fresh);
        this.unlockedState.cacheSet('allEntries', fresh);
        let priority = fresh.filter((e) => e.matchRank === 100);
        if (!priority.length) priority = fresh.filter((e) => e.matchRank === 75);
        if (!priority.length) priority = fresh.filter((e) => e.matchRank === 50);
        if (!priority.length) priority = fresh.filter((e) => e.matchRank === 25);
        this.unlockedState.cacheSet('priorityEntries', priority);
        this.secureCache.saveEntries(fresh);
        this.settings.getSetDefaultRememberPeriod().then((period) => {
          // See silentRefresh(): -1 is "never lock" today, -2 is the legacy value.
          if (period === -1 || period === -2) this.secureCache.saveEntries(fresh, 'local');
        });
        chrome.storage.local.set({ lastSync: Date.now() });
        this.showResults(fresh);
        this.showSyncToast(
          changed ? this.$t('Synced {0} entries', changed) : this.$t('No changes')
        );
      } catch (err) {
        console.warn('[sync] failed:', err && err.message);
        if (err && err.code === 'localfile-permission-required') {
        }
        this.showSyncToast(this.$t('Sync failed. Try again.'));
      } finally {
        this.syncing = false;
      }
    },
    // Entries added, removed or edited compared with the cached list. OTP and password
    // are compared decrypted: an OTP-only edit used to report "no changes" even though
    // the list had been refreshed.
    countEntryChanges(before, after) {
      const decrypted = (entry, field) => {
        try {
          return this.unlockedState.getDecryptedAttribute(entry, field) || '';
        } catch (err) {
          return '';
        }
      };
      const fingerprint = (e) =>
        [
          e.id,
          e.title,
          e.userName,
          e.url,
          e.notes,
          e.groupPath,
          decrypted(e, 'otp'),
          decrypted(e, 'password'),
        ].join('\u0000');
      const previous = new Map((before || []).map((e) => [e.id, fingerprint(e)]));
      let changed = 0;
      (after || []).forEach((e) => {
        const prev = previous.get(e.id);
        if (prev === undefined || prev !== fingerprint(e)) changed += 1;
        previous.delete(e.id);
      });
      return changed + previous.size;
    },
    showSyncToast(text) {
      this.syncToast = text;
      if (this.syncToastTimer) clearTimeout(this.syncToastTimer);
      this.syncToastTimer = setTimeout(() => {
        this.syncToast = '';
      }, 2500);
    },
    unlock(passwordKey, quiet) {
      // `quiet` is used by the silent auto-unlock on open: the form stays on screen
      // (and the popup keeps its size) instead of swapping to the "Unlocking ..."
      // spinner for a fraction of a second.
      if (!quiet) this.busy = true;
      this.unlockedMessages.error = '';
      let passwordKeyPromise;
      let bufferPromise = this.keepassService.getChosenDatabaseFile();
      if (passwordKey === undefined)
        passwordKeyPromise = this.keepassService.getMasterKey(
          bufferPromise,
          this.masterPassword,
          this.selectedKeyFile
        );
      else passwordKeyPromise = Promise.resolve(passwordKey);

      let keyFileName = this.selectedKeyFile !== undefined ? this.selectedKeyFile.name : undefined;
      passwordKeyPromise
        .then((passwordKey) => {
          return this.keepassService
            .getDecryptedData(bufferPromise, passwordKey)
            .then(async (decryptedData) => {
              let entries = decryptedData.entries;
              let version = decryptedData.version;
              let dbUsage = {
                requiresPassword: passwordKey.passwordHash === null ? false : true,
                requiresKeyfile: passwordKey.keyFileHash === null ? false : true,
                passwordKey: undefined,
                version: version,
                keyFileName: keyFileName,
                rememberPeriod: this.rememberPeriod,
              };
              // Auto lock: the key stays in the encrypted session for the
              // chosen interval, so the save window and every other extension
              // page can unlock silently until then. -1 = never lock.
              if (this.rememberPeriod === -1) {
                this.settings.cacheMasterPassword(passwordKey, {
                  forgetTime: -1,
                });
              } else {
                let check_time = 60000 * this.rememberPeriod; // milliseconds / min
                this.settings.cacheMasterPassword(passwordKey, {
                  forgetTime: check_time > 0 ? Date.now() + check_time : check_time,
                });
              }
              this.settings.saveCurrentDatabaseUsage(dbUsage);
              // The auto-lock SETTING is read-only from here on: writing the
              // runtime value back here is what made the advanced settings
              // revert to the old interval after every unlock.
              // The list is ranked against the tab URL, so make sure it is known
              // before the entries hit the screen.
              await this.awaitTabDetails();
              this.showResults(entries);
              if (!quiet) this.busy = false;
              this.masterPassword = '';
              // Housekeeping that needs an unlocked vault (silent, best effort).
              this.purgeExpiredRecycleBin();
              this.consumePendingFill();
              // An account picked on the locked screen: fill it now and close.
              this.fillSelectedAccount();
            });
        })
        .catch((err) => {
          console.error(err);
          var msg = err.message || '';
          // Try full message, then try without "Error " prefix
          var translated = this.$t(msg);
          if (translated === msg && msg.indexOf('Error ') === 0) {
            translated = this.$t(msg.slice(6));
          }
          // A late failure (e.g. a silent attempt racing a manual unlock) must not
          // paint an error over a database that is already open.
          if (!this.isUnlocked) {
            this.unlockedMessages['error'] = translated || this.$t('invalid keyfile or KDBX file');
          }
          if (err && err.code === 'localfile-permission-required') {
          }
          this.busy = false;
          this.initializing = false;
          throw err;        });
    },
  },
});
</script>

<template>
  <div :class="{ 'is-initializing': initializing }">
    <!-- Busy Spinner -->
    <div v-if="busy" class="spinner">
      <spinner size="medium" :message="$t('Unlocking ') + databaseFileName" />
    </div>

    <!-- Captured logins are shown only once the vault is open. On the locked
         screen the pending count lives on the toolbar badge instead, and the
         list appears the moment the master password is accepted. -->
    <SavePrompts
      v-if="!busy && isUnlocked"
      ref="savePrompts"
      :keepass-service="keepassService"
      :secure-cache="secureCache"
      :unlocked-state="unlockedState"
      :settings="settings"
    />

    <!-- Local-file sync: a small floating button above the footer. The popup opens
         without a user gesture, so the background check cannot read the file; this
         click supplies the gesture and reports what changed. -->
    <button
      v-if="isLocalFile && isUnlocked"
      type="button"
      class="sync-fab selectable"
      :disabled="syncing"
      :title="$t('Sync now')"
      :aria-label="$t('Sync now')"
      @click="syncNow"
    >
      <i class="fa fa-refresh" :class="{ 'fa-spin': syncing }" aria-hidden="true" />
    </button>
    <div v-if="syncToast" class="sync-toast">{{ syncToast }}</div>

    <!-- (One single SavePrompts mount lives above; earlier edits had stacked
         three copies, which rendered every pending login three times.) -->

    <!-- Entry List -->
    <EntryList
      v-if="!busy && isUnlocked && !showBrowse"
      :key="listVersion"
      :messages="unlockedMessages"
      :unlocked-state="unlockedState"
    />

    <!-- Browse All Entries -->
    <BrowseEntries
      v-if="!busy && isUnlocked && showBrowse"
      :key="listVersion"
      :unlocked-state="unlockedState"
      :keepass-service="keepassService"
    />

    <!-- Unlock input group -->
    <div v-if="!busy && !isUnlocked" id="masterPasswordGroup">
      <messenger v-show="unlockedMessages.error" :messages="unlockedMessages" />
      <div class="unlockLogo stack-item">
        <img src="@/assets/icons/exported/logo.png" width="256px" height="256px" />
          <span>{{ $t('Keepass Cat') }}</span>
      </div>

      <!-- Saved accounts for this page (usernames only while locked). Picking
           one is a request to fill it: type the master password and the
           password field of the page is filled right after the unlock. -->
      <div v-if="siteAccounts.length" class="site-accounts">
        <div class="site-accounts-head">
          <i class="fa fa-user" aria-hidden="true" />
          <span>{{ $t('Accounts saved for this site') }}</span>
        </div>
        <span
          v-for="account in siteAccounts"
          :key="account.id"
          class="site-account selectable"
          :class="{ selected: selectedAccountId === account.id }"
          :title="account.userName || account.title"
          @click="pickAccount(account)"
        >
          <i class="fa fa-user-circle-o" aria-hidden="true" />
          <span class="site-account-name">{{ account.userName || account.title }}</span>
          <i
            v-if="selectedAccountId === account.id"
            class="fa fa-check site-account-check"
            aria-hidden="true"
          />
        </span>
        <p v-if="selectedAccountId" class="site-account-hint">
          {{ $t('Enter the master password to fill this account.') }}
        </p>
      </div>

      <form @submit="clickUnlock">
        <div
          id="select-database"
          class="selectable"
          :class="{ open: databasePicker }"
          @click="toggleDatabasePicker"
        >
          <i class="fa fa-database" aria-hidden="true" />
          <span class="keyfile-name">{{ databaseFileName }}</span>
          <i class="fa fa-angle-down keyfile-caret" aria-hidden="true" />
        </div>

        <div v-if="databasePicker" class="stack-item keyfile-picker">
          <transition name="keyfile-picker">
            <div>
              <span
                v-for="(db, db_index) in databases"
                :key="db_index"
                class="selectable keyfile-option"
                :class="{ selected: isCurrentDatabase(db) }"
                @click="chooseDatabase(db)"
              >
                <i class="fa fa-database fa-fw" aria-hidden="true" />
                <span class="keyfile-name">{{ db.title }}</span>
                <span class="keyfile-provider">{{ db.provider.title }}</span>
                <i v-if="isCurrentDatabase(db)" class="fa fa-check keyfile-check" aria-hidden="true" />
              </span>
              <span class="selectable keyfile-manage" @click="links.openOptionsDatabases">
                <i class="fa fa-wrench fa-fw" aria-hidden="true" />
                <span class="keyfile-name">{{ $t('Manage Database Files') }}</span>
              </span>
            </div>
          </transition>
        </div>

        <div class="stack-item masterPasswordInput">
          <input
            id="masterPassword"
            ref="masterPassword"
            v-model="masterPassword"
            :type="isMasterPasswordInputVisible ? 'text' : 'password'"
            :placeholder="$t('Master password')"
            autocomplete="off"
          />
          <i
            :class="['fa', isMasterPasswordInputVisible ? 'fa-eye-slash' : 'fa-eye', 'fa-fw']"
            aria-hidden="true"
            @click="isMasterPasswordInputVisible = !isMasterPasswordInputVisible"
          />
        </div>

        <div class="stack-item">
          <div
            id="select-keyfile"
            class="selectable"
            :class="{ open: keyFilePicker, 'has-keyfile': !!selectedKeyFile }"
            @click="toggleKeyFilePicker"
          >
            <i class="fa fa-key" aria-hidden="true" />
            <span class="keyfile-name">{{ selectedKeyFileName }}</span>
            <i class="fa fa-angle-down keyfile-caret" aria-hidden="true" />
          </div>
        </div>

        <div v-if="keyFilePicker" class="stack-item keyfile-picker">
          <transition name="keyfile-picker">
            <div>
              <!-- Without this row a chosen keyfile could not be dropped again:
                   the list only offered the files themselves. Negative index =
                   "no keyfile", which chooseKeyFile() already understood. -->
              <span
                class="selectable keyfile-option keyfile-none"
                :class="{ selected: selectedKeyFile === undefined }"
                @click="chooseKeyFile(-1)"
              >
                <i class="fa fa-ban fa-fw" aria-hidden="true" />
                <span class="keyfile-name">{{ $t('No keyfile') }}</span>
                <i v-if="selectedKeyFile === undefined" class="fa fa-check keyfile-check" aria-hidden="true" />
              </span>
              <span
                v-for="(kf, kf_index) in keyFiles"
                :key="kf_index"
                class="selectable keyfile-option"
                :class="{ selected: selectedKeyFile !== undefined && kf.name === selectedKeyFile.name }"
                :keyfile-index="kf_index"
                @click="chooseKeyFile(kf_index)"
              >
                <i class="fa fa-file fa-fw" aria-hidden="true" />
                <span class="keyfile-name">{{ kf.name }}</span>
                <i
                  v-if="selectedKeyFile !== undefined && kf.name === selectedKeyFile.name"
                  class="fa fa-check keyfile-check"
                  aria-hidden="true"
                />
              </span>
              <span class="selectable keyfile-manage" @click="links.openOptionsKeyfiles">
                <i class="fa fa-wrench fa-fw" aria-hidden="true" />
                <span class="keyfile-name">{{ $t('Manage Keyfiles') }}</span>
              </span>
            </div>
          </transition>
        </div>

        <!-- The auto-lock interval moved to Advanced Settings. The unlock form
             deliberately shows nothing about it: this screen is about getting
             in, and the stored setting already decides how long the key stays
             cached. -->

        <div class="stack-item">
          <button class="action-button selectable" @click="clickUnlock">{{ $t('Unlock Database') }}</button>
        </div>
      </form>
    </div>

    <!-- Footer -->
    <div v-show="!busy" class="box-bar medium footer">
      <span class="selectable" @click="links.openOptions">
        <i class="fa fa-cog" aria-hidden="true" /> {{ $t('Settings') }}</span
      >
      <span v-if="isUnlocked" class="selectable browse-btn" @click="toggleBrowse" :class="{ active: showBrowse }">
        <i :class="['fa', showBrowse ? 'fa-folder-open' : 'fa-folder']" aria-hidden="true" /> {{ $t('Database') }}</span
      >
      <span v-if="isUnlocked" class="selectable lock-btn" @click="forgetPassword">
        <i class="fa fa-lock" aria-hidden="true" /> {{ $t('Lock') }}</span
      >
      <span v-else class="selectable lock-btn" @click="closeWindow">
        <i class="fa fa-times-circle" aria-hidden="true" /> {{ $t('Close Window') }}</span
      >
    </div>
  </div>
</template>

<style lang="scss">
@import '../styles/settings.scss';

/* Hidden rather than removed: the layout keeps its size while the auto-unlock
   decision is pending, so the popup opens at the right size and the unlock form
   never flashes for users whose password is remembered. */
.is-initializing {
  visibility: hidden;
}

/* Manual sync for local-file databases only (see v-if="isLocalFile"). Sits above the
   footer so it stays reachable without covering the entry list. */
.sync-fab {
  position: fixed;
  right: 12px;
  bottom: 56px;
  z-index: 20;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 50%;
  background: $light-background-color;
  color: $blue;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
  font-size: 14px;
  cursor: pointer;

  &:hover {
    background: var(--keepass-cat-bg-hover, #eef0f2);
  }

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}

.sync-toast {
  position: fixed;
  right: 12px;
  bottom: 96px;
  z-index: 21;
  max-width: 260px;
  padding: 6px 10px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.78);
  color: #fff;
  font-size: 12px;
  line-height: 1.4;
  pointer-events: none;
}

#masterPasswordGroup {
  /* Accounts saved for this page, offered before the master password is typed. */
  .site-accounts {
    margin: 0 0 10px 0;
    padding: 6px 0;
    border-top: 1px solid $light-gray;
    border-bottom: 1px solid $light-gray;
  }

  .site-accounts-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: #78849a;
    padding: 0 2px 4px 2px;

    .fa-user {
      width: 14px;
      text-align: center;
    }
  }

  .site-account {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    padding: 6px 8px;
    border-radius: 6px;
    font-size: 13px;
    cursor: pointer;

    &:hover {
      background-color: $light-background-color;
    }

    &.selected {
      background-color: rgba(70, 136, 241, 0.12);
      color: $blue;
      font-weight: 600;
    }

    .fa-user-circle-o {
      color: #78849a;
      width: 14px;
      text-align: center;
    }

    .site-account-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .site-account-check {
      margin-left: auto;
      color: $blue;
    }
  }

  .site-account-hint {
    margin: 4px 2px 0 2px;
    font-size: 12px;
    color: #78849a;
  }
  .keyfile-picker {
    background-color: $light-background-color;
    box-sizing: border-box;
    // Only the open/close animation needs a transition; ll also animated
    // every hover repaint inside the list.
    transition: max-height 0.2s linear, opacity 0.2s linear;
    max-height: 168px; // keeps the popup well under 600px; longer lists scroll
    overflow-y: auto;
    scrollbar-width: thin;
    opacity: 1;
    border-top: 1px solid $light-gray;
    border-bottom: 1px solid $light-gray;
    padding: 4px 0px;
    margin: 5px 0px;

    &.keyfile-picker-enter,
    &.keyfile-picker-leave-to {
      max-height: 0px;
      opacity: 0;
    }

    // One row shape for the files and for the "Manage Keyfiles" action: 32px
    // tall at 13px, which keeps every row a comfortable target without
    // competing with the 18px password field above.
    .keyfile-option,
    .keyfile-manage {
      display: flex;
      align-items: center;
      gap: 8px;
      box-sizing: border-box;
      min-height: 32px;
      padding: 0px $wall-padding;
      font-size: 13px;
      line-height: 1.3;
      color: var(--keepass-cat-text, #2c3e50);

      i {
        flex: none;
        font-size: 13px;
        color: var(--keepass-cat-icon-muted, #888);
      }

      .keyfile-name {
        flex: 1 1 auto;
        min-width: 0px;
        // Wrap instead of truncating: a keyfile name has to stay readable, and an
        // ellipsis hides which file is selected.
        overflow-wrap: anywhere;
        white-space: normal;
      }

      &:hover {
        background-color: var(--keepass-cat-bg-hover, #eef0f2);
      }
    }

    // Tinted row plus a check: the current keyfile has to be obvious at a
    // glance when the list opens.
    .keyfile-option.selected {
      background-color: var(--keepass-cat-bg-hover, #eef0f2);
      background-color: color-mix(
        in srgb,
        var(--keepass-cat-blue) 12%,
        var(--keepass-cat-bg-light, #fff)
      );

      .keyfile-check {
        color: $blue;
        font-size: 13px;
      }

      // Two databases can share a name (a local file and a server copy); the
      // provider is what tells them apart.
      .keyfile-provider {
        flex: none;
        margin-left: 8px;
        font-size: 11px;
        color: var(--keepass-cat-text-muted, #999);
      }
    }

    // "Manage Keyfiles" is an action, not an entry: rule above it, muted text.
    .keyfile-manage {
      margin-top: 4px;
      border-top: 1px solid $light-gray;
      color: var(--keepass-cat-text-subtle, #666);
    }
  }

  // The database glyph keeps the brand blue: it is the identity of what is being
  // unlocked. Only the key glyph changes with its state (grey → gold).
  #select-database .fa-database {
    color: var(--keepass-cat-blue, #0089ec);
  }

  #select-keyfile,
  #select-database {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    // min-height, not height: a long file name wraps onto a second line instead of
    // being truncated (no "…" anywhere in this UI).
    min-height: 36px;
    padding: 4px $wall-padding;
    background-color: $light-background-color;
    border-bottom: 1px solid $light-gray;
    color: var(--keepass-cat-text-subtle, #666);
    font-size: 13px;
    line-height: 1.3;

    i {
      flex: none;
      font-size: 14px;
      color: var(--keepass-cat-icon-muted, #888);
    }

    // A chosen keyfile turns the key gold: it is the one part of this row that
    // says "a key is in use". Without a keyfile the icon stays muted grey.
    &.has-keyfile .fa-key {
      color: var(--keepass-cat-keyfile-active, #b8860b);
    }

    .keyfile-name {
      flex: 1 1 auto;
      min-width: 0px;
      // Wrap, never truncate: the panel row has to show the whole file name.
      overflow-wrap: anywhere;
      white-space: normal;
    }

    // "No keyfile" is a choice, not a file: keep it a notch quieter than the list.
    .keyfile-none {
      color: var(--keepass-cat-text-muted, #999);
    }

    // A tint, not an opacity fade: fading the text reads as "disabled".
    &:hover {
      background-color: var(--keepass-cat-bg-hover, #eef0f2);
      color: var(--keepass-cat-text, #2c3e50);
    }

    // Disclosure caret turns over while the list is open.
    .keyfile-caret {
      transition: transform 0.15s ease;
    }

    &.open .keyfile-caret {
      transform: rotate(180deg);
    }
  }

  .masterPasswordInput {
    border-top: 1px solid $light-gray;
    position: relative;

    i {
      position: absolute;
      font-size: 14px;
      top: calc(50% - 0.5em);
      right: 10px;
      cursor: pointer;
    }

    // The generic rule below leaves a 1em strip on the right, which showed the
    // row background as a mismatched patch next to the eye icon. Fill the row
    // and pad for the icon instead.
    input[type='text'],
    input[type='password'] {
      width: 100%;
      padding-right: 36px;
    }
  }

  input[type='text'],
  input[type='password'] {
    width: calc(100% - 1em);
    box-sizing: border-box;
    font-size: 18px;
    color: $text-color;
    background: $light-background-color;
    border-width: 0px 0px;
    padding: 5px $wall-padding;

    &:focus {
      outline: none;
    }
  }

  .remember-period-picker {
    margin: 4px 0px;

    // Caption and value are separate spans: the colon keeps its own spacing, and
    // the value gets a little weight so the eye lands on it first.
    .remember-period {
      margin-left: 4px;
      font-weight: 600;
    }

    // Label on its own line, slider full width underneath. A side-by-side row
    // would leave the slider about 140px at popup width, and the slider's width
    // must never come from the engine's default range width (129px in Chrome,
    // 144px in Firefox for the same markup).
    > span {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    // Geometry shared by the slider, its ticks, its labels and the value
    // bubble. Everything is derived from these values, so no engine's default
    // range width or thumb metric can move any part of the control.
    .remember-scale {
      --track-height: 6px;
      --thumb-size: 14px;
      --bubble-height: 18px;
      --bubble-width: 52px;
      --bubble-inset: 26px; // --bubble-width / 2, keeps the bubble inside the row
      --bubble-lift: calc(var(--bubble-height) + 5px);
      // Thumb centre for the current value, measured from the left end of the
      // track (see the tick note below for why it is not a plain 0–100 %).
      --slider-fill: calc(
        var(--thumb-size) / 2 + (100% - var(--thumb-size)) * var(--slider-progress, 0) / 100
      );

      position: relative;
      display: block;
      padding: var(--bubble-lift) 0px 10px;
    }

    // Ticks and labels sit in the row's coordinate system, so they line up with
    // the thumb travel and never take part in the input's hit area.
    .scale-stops {
      position: absolute;
      top: var(--bubble-lift);
      right: 0px;
      bottom: 0px;
      left: 0px;
      pointer-events: none;
    }

    .scale-stop {
      // No box of its own: both of its parts are positioned against the row.
      position: static;

      // Tick dot, just under the track. The `left` is the thumb's centre for
      // this stop: the thumb travels between half its own width and
      // (width - half its width), so a plain 0–100 % position would run ahead
      // of it near the ends. `var(--stop)` has to stay here rather than in a
      // wrapper custom property, or it would be resolved before the stop sets it.
      &::before {
        content: '';
        position: absolute;
        top: 16px;
        left: calc(var(--thumb-size) / 2 + (100% - var(--thumb-size)) * var(--stop, 0) / 100);
        width: 3px;
        height: 3px;
        border-radius: 50%;
        transform: translateX(-50%);
        background: var(--keepass-cat-text-muted, #999);
      }

      // Tick label.
      &::after {
        content: attr(data-label);
        position: absolute;
        top: 21px;
        left: calc(var(--thumb-size) / 2 + (100% - var(--thumb-size)) * var(--stop, 0) / 100);
        transform: translateX(-50%);
        color: var(--keepass-cat-text-subtle, #666);
        font-size: 10px;
        line-height: 12px;
        white-space: nowrap;
      }

      // The end labels hang from the row's edges, so they stay over the track.
      &:first-child::after {
        left: 0px;
        transform: none;
      }

      &:last-child::after {
        right: 0px;
        left: auto;
        transform: none;
      }

      &.is-current::after {
        color: var(--keepass-cat-text, #2c3e50);
      }

      // The current stop's dot turns into the value bubble: the thumb already
      // marks that spot on the track. The clamp keeps the pill inside the row,
      // and since it is half a pill wider than the thumb's travel on both ends,
      // the thumb always stays under the pill.
      &.is-current::before {
        content: attr(data-label);
        display: flex;
        align-items: center;
        justify-content: center;
        top: calc(-1 * var(--bubble-lift));
        left: clamp(var(--bubble-inset), var(--slider-fill), calc(100% - var(--bubble-inset)));
        width: var(--bubble-width);
        height: var(--bubble-height);
        border-radius: calc(var(--bubble-height) / 2);
        transform: translateX(-50%);
        background: var(--keepass-cat-bg-hover, #eef0f2);
        background: color-mix(in srgb, var(--keepass-cat-blue) 22%, var(--keepass-cat-bg-light, #fff));
        color: var(--keepass-cat-text, #2c3e50);
        font-size: 11px;
        line-height: 1;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
      }
    }

    // Tail pointing from the bubble down at the thumb. It is a sibling of the
    // bubble so it can stay on the thumb while the bubble is clamped.
    .scale-tail {
      position: absolute;
      top: var(--bubble-height);
      left: clamp(5px, var(--slider-fill), calc(100% - 5px));
      width: 0px;
      height: 0px;
      transform: translateX(-50%);
      border-right: 3.5px solid transparent;
      border-left: 3.5px solid transparent;
      border-top: calc(var(--bubble-lift) - var(--bubble-height)) solid var(--keepass-cat-bg-hover, #eef0f2);
      border-top-color: color-mix(
        in srgb,
        var(--keepass-cat-blue) 22%,
        var(--keepass-cat-bg-light, #fff)
      );
    }

    // One geometry shared by both engines: WebKit and Gecko must agree on the
    // track, the thumb and where the thumb sits, otherwise the slider reads as
    // two different controls depending on the browser.
    input[type='range'] {
      -webkit-appearance: none;
      -moz-appearance: none;
      appearance: none;

      display: block;
      box-sizing: border-box;
      width: 100%; // of the row, in both engines: never a shrink-to-fit default
      height: 24px; // hit area; the 6px track is centred inside it
      margin: 0px;
      padding: 0px;
      border: 0px;
      background: transparent;
      cursor: pointer;

      &:focus {
        outline: none;
      }

      // ---- WebKit / Blink ----
      &::-webkit-slider-runnable-track {
        height: var(--track-height);
        border: 0px;
        border-radius: 999px;
        background: linear-gradient(
          to right,
          $blue 0,
          $blue var(--slider-fill),
          var(--keepass-cat-bg-dark, #d1d3d5) var(--slider-fill),
          var(--keepass-cat-bg-dark, #d1d3d5) 100%
        );
      }

      &::-webkit-slider-thumb {
        -webkit-appearance: none;
        box-sizing: border-box;
        width: var(--thumb-size);
        height: var(--thumb-size);
        margin-top: calc((var(--track-height) - var(--thumb-size)) / 2);
        border: 2px solid $blue;
        border-radius: 50%;
        // White in both themes: the knob has to read as a handle, and a
        // theme-coloured knob turns into a hole in the dark track.
        background: #fff;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
      }

      // ---- Gecko ----
      // Kept in separate rules: an unknown pseudo-element invalidates the whole
      // selector list, so WebKit and Gecko styles can never be grouped.
      &::-moz-range-track {
        height: var(--track-height);
        border: 0px;
        border-radius: 999px;
        background: var(--keepass-cat-bg-dark, #d1d3d5);
      }

      &::-moz-range-progress {
        height: var(--track-height);
        border-radius: 999px;
        background: $blue;
      }

      &::-moz-range-thumb {
        box-sizing: border-box;
        width: var(--thumb-size);
        height: var(--thumb-size);
        border: 2px solid $blue;
        border-radius: 50%;
        background: #fff; // white in both themes, see above
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
      }

      // ---- Focus ----
      // The thumb gets the ring rather than the whole 80 × 24 hit box: a ring
      // around the hit box reads as a second, invisible control. The inner
      // ring is the page colour, so the blue ring stays legible on the track.
      &:focus-visible::-webkit-slider-thumb {
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18), 0 0 0 2px var(--keepass-cat-bg, #f7f9fa),
          0 0 0 4px rgba(0, 137, 236, 0.75);
      }

      &:focus-visible::-moz-range-thumb {
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18), 0 0 0 2px var(--keepass-cat-bg, #f7f9fa),
          0 0 0 4px rgba(0, 137, 236, 0.75);
      }
    }
  }
}

.spinner {
  padding: $wall-padding;
}

.footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

// The footer is the last bar in the popup, so its bottom border has nothing to
// separate: it only draws a thin line along the window's bottom edge. Specificity
// has to beat `.box-bar.medium`, which is where the bar gets its border from.
.box-bar.medium.footer {
  border-bottom: 0;
}

.browse-btn {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
}

.lock-btn {
  margin-left: auto;
}

.footer span {
  padding: 2px 4px;
  border-radius: 3px;

  &:hover {
    background-color: $dark-background-color;
  }
  &.active {
    background-color: $blue;
    color: var(--keepass-cat-svg-fill);
  }
}

</style>


