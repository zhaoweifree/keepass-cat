<script>
import { entryTitleFromUrl } from '@/lib/utils.js';

/*
 * The standalone save window. The background opens
 * dist/popup.html?captureSave=<queue id> in a real popup window the moment a
 * login is submitted, so the page the user is on is never touched.
 *
 * States:
 *   loading   – find the queue item, try to unlock from the remembered key
 *   locked    – no cached key: ask for the master password right here
 *   ready     – editable form (URL/username locked in update mode)
 *   duplicate – URL+username+password are already saved: nothing to do
 *   saving / saved
 *
 * Save writes through the same service calls the popup uses (addEntry /
 * saveEntry + uploadDatabase), refreshes the entry caches and only then drops
 * the queue item, so "saved" in this window always means "saved in the file".
 */
export default {
  props: {
    keepassService: Object,
    secureCache: Object,
    unlockedState: Object,
    settings: Object,
  },
  data() {
    return {
      state: 'loading',
      item: null,
      form: { url: '', username: '', password: '' },
      isUpdate: false,
      entryId: '',
      updateTitle: '',
      updateGroup: '',
      groups: [],
      groupChoice: '',
      groupPathNew: '',
      masterPassword: '',
      unlocking: false,
      saving: false,
      reveal: false,
      error: '',
      savedMessage: '',
      // True only when the content is taller than the screen: then the window
      // stops at the screen edge and the panel scrolls. Otherwise the window
      // hugs the content and no scrollbar is ever rendered.
      capped: false,
      // Monotonic id for fitWindow(): stale measurements are dropped.
      fitToken: 0,
    };
  },
  computed: {
    title() {
      return this.isUpdate ? this.$t('Update saved password') : this.$t('Save password');
    },
  },
  mounted() {
    this.init();
    this.fitWindow();
  },
  watch: {
    // The window must hug its content: locked panel, form, and the compact
    // "already saved" card all have very different heights (and the group
    // picker toggles a row on and off).
    state() {
      this.fitWindow();
    },
    'form.url'() {
      this.fitWindow();
    },
    groupChoice() {
      this.fitWindow();
    },
    error() {
      this.fitWindow();
    },
  },
  methods: {
    captureId() {
      try {
        return new URLSearchParams(window.location.search).get('captureSave') || '';
      } catch (e) {
        return '';
      }
    },
    /* Direct queue lookup through the background (no cache port needed). */
    fetchItemFromBackground(id) {
      return new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({ m: 'captureGetItem', id: id }, (response) => {
            void chrome.runtime.lastError;
            resolve((response && response.item) || null);
          });
        } catch (e) {
          resolve(null);
        }
      });
    },
    async init() {
      const id = this.captureId();
      if (!id) {
        this.state = 'duplicate';
        return;
      }
      let queue = [];
      try {
        queue = (await this.secureCache.get('capture.queue')) || [];
      } catch (e) {}
      this.item = (Array.isArray(queue) ? queue : []).find((i) => i.id === id) || null;
      if (!this.item) {
        // The window's cache port may still be connecting on first paint; ask
        // the background for the item directly instead of guessing.
        this.item = await this.fetchItemFromBackground(id);
      }
      if (!this.item) {
        // Already handled in another window / expired.
        this.state = 'duplicate';
        this.autoClose(1200);
        return;
      }
      this.form = {
        url: this.item.url || '',
        username: this.item.username || '',
        password: this.item.password || '',
      };
      this.isUpdate = this.item.mode === 'update';
      this.entryId = this.item.entryId || '';
      const unlocked = await this.tryCachedUnlock();
      if (unlocked) {
        await this.prepare();
      } else {
        this.state = 'locked';
      }
    },
    /*
     * Resizes the popup window to the rendered content. Width and height both
     * follow the content (the window is created with a small loading size).
     *
     * The window frame (title bar, borders) is measured as outer - inner rather
     * than assumed: chrome.windows.update takes the OUTER size, so a content
     * height turned straight into a window height left the page ~30 px short and
     * produced a vertical scrollbar even though everything fit on screen. While
     * the content fits, the panel never scrolls; `capped` (content taller than
     * the screen) is the only case that does.
     */
    fitWindow() {
      // Every state change calls this; only the newest call may apply its
      // result, otherwise a measurement taken for the loading panel can land
      // after the ready form and leave the window capped for no reason.
      const token = (this.fitToken = (this.fitToken || 0) + 1);
      this.$nextTick(() => {
        setTimeout(() => {
          try {
            if (this.fitToken !== token) return;
            const availW = window.screen.availWidth || 1200;
            const availH = window.screen.availHeight || 800;
            const maxWidth = Math.max(320, availW - 48);
            const maxHeight = Math.max(240, availH - 96);
            // scrollHeight is the panel's natural content height even while a
            // max-height clips what is visible, so the cap never skews it.
            const panel = document.querySelector('.save-capture');
            const contentW = Math.ceil(
              panel ? panel.scrollWidth : document.documentElement.scrollWidth
            );
            const contentH = Math.ceil(
              panel ? panel.scrollHeight : document.documentElement.scrollHeight
            );
            if (typeof chrome === 'undefined' || !chrome.windows || !chrome.windows.getCurrent) {
              this.capped = false;
              return;
            }
            chrome.windows.getCurrent((w) => {
              void chrome.runtime.lastError;
              if (this.fitToken !== token) return;
              if (!w || typeof w.id !== 'number') return;
              const frameH = Math.max(0, (w.height || 0) - window.innerHeight);
              const frameW = Math.max(0, (w.width || 0) - window.innerWidth);
              const wantedW = contentW + frameW + 2;
              const wantedH = contentH + frameH + 2;
              const capped = wantedH > maxHeight;
              const width = Math.min(Math.max(wantedW, 380), maxWidth);
              const height = Math.min(wantedH, maxHeight);
              chrome.windows.update(w.id, { width: width, height: height }, () => {
                void chrome.runtime.lastError;
                if (this.fitToken !== token) return;
                // Applied after the resize so the measurement above was taken
                // without any scroll container in the way.
                this.capped = capped;
              });
            });
          } catch (e) {}
        }, 60);
      });
    },
    /* Silent unlock with the remembered key (same source the popup uses). */
    async tryCachedUnlock() {
      try {
        const key = await this.settings.getCurrentMasterPasswordCacheKey();
        if (!key) return false;
        let cached = await this.secureCache.get(key);
        if (!cached) {
          // "Never lock" keeps a local copy that survives browser restarts.
          cached = await this.secureCache.get(key, 'local');
        }
        if (!cached) return false;
        const bufferPromise = this.keepassService.getChosenDatabaseFile();
        const data = await this.keepassService.getDecryptedData(bufferPromise, cached);
        return !!data;
      } catch (e) {
        return false;
      }
    },
    async unlockAndPrepare() {
      if (this.unlocking) return;
      this.unlocking = true;
      this.error = '';
      try {
        const bufferPromise = this.keepassService.getChosenDatabaseFile();
        let keyFile;
        try {
          const usage = await this.settings.getCurrentDatabaseUsage();
          const keyFiles = (await this.settings.getKeyFiles()) || [];
          if (usage && usage.keyFileName) {
            keyFile = keyFiles.find((k) => k.name === usage.keyFileName);
          }
        } catch (e) {}
        const key = await this.keepassService.getMasterKey(bufferPromise, this.masterPassword, keyFile);
        const dec = await this.keepassService.getDecryptedData(bufferPromise, key);
        if (!dec) throw new Error(this.$t('invalid keyfile or KDBX file'));
        this.masterPassword = '';
        // Cache the key per the auto-lock setting (same source the unlock
        // screen writes), so other windows unlock silently until it expires.
        try {
          const period = await this.settings.getSetDefaultRememberPeriod();
          const forgetTime = period === -1 ? -1 : Date.now() + 60000 * period;
          await this.settings.cacheMasterPassword(key, { forgetTime: forgetTime });
        } catch (e) {}
        await this.prepare();
      } catch (e) {
        this.error = (e && e.message) || String(e);
      }
      this.unlocking = false;
    },
    /*
     * Decide against the freshly decrypted database: the background may have
     * opened this window without the entry mirror (nothing unlocked yet), so
     * the duplicate / update check has to run here too.
     */
    async prepare() {
      try {
        const match = await this.keepassService.findMatchingEntry(
          this.item.url,
          this.item.username,
          this.item.password
        );
        if (match && match.passwordMatches) {
          this.removeFromQueue();
          this.state = 'duplicate';
          this.autoClose(1600);
          return;
        }
        if (match) {
          this.isUpdate = true;
          this.entryId = match.id;
          this.updateTitle = match.title || '';
          this.updateGroup = match.groupPath || '';
        } else if (this.isUpdate) {
          /*
           * The queue item was built before the strict scope rule (or by an
           * older background worker) and claims an update. Nothing in this
           * database is in the same login scope, so writing here would replace
           * another system's password — save a new entry instead.
           */
          this.isUpdate = false;
          this.entryId = '';
          this.updateTitle = '';
          this.updateGroup = '';
        }
        if (!this.isUpdate) {
          this.groups = this.keepassService.getGroups() || [];
        }
        this.state = 'ready';
      } catch (e) {
        this.error = (e && e.message) || String(e);
        this.state = 'ready';
      }
    },
    async save() {
      if (this.saving) return;
      this.saving = true;
      this.error = '';
      try {
        let buffer;
        if (this.isUpdate && this.entryId) {
          buffer = await this.keepassService.saveEntry(
            this.entryId,
            { password: this.form.password },
            [],
            [],
            undefined,
            { pushHistory: true }
          );
        } else {
          let groupRef = null;
          if (this.groupChoice === '__new__') groupRef = this.groupPathNew.trim();
          else if (this.groupChoice) groupRef = this.groupChoice;
          // The address is the default title: two systems on one site share a
          // hostname, so "intranet.example.com" would name both entries the same.
          const title = entryTitleFromUrl(this.form.url);
          buffer = await this.keepassService.addEntry(groupRef, {
            title: title,
            userName: this.form.username || '',
            url: this.form.url || '',
            password: this.form.password || '',
            notes: '',
          });
        }
        await this.keepassService.uploadDatabase(buffer);
        try {
          const fresh = await this.keepassService.reparseLocal();
          if (this.unlockedState) this.unlockedState.cacheSet('allEntries', fresh);
          if (this.secureCache) {
            this.secureCache.saveEntries(fresh);
            this.secureCache.saveEntries(fresh, 'local');
          }
        } catch (e) {}
        this.removeFromQueue();
        this.savedMessage = this.isUpdate ? this.$t('Password updated') : this.$t('Saved!');
        this.state = 'saved';
        this.autoClose(1800);
      } catch (e) {
        this.error = (e && e.message) || String(e);
        this.state = 'ready';
      }
      this.saving = false;
    },
    cancel() {
      this.removeFromQueue();
      this.closeWindow();
    },
    removeFromQueue() {
      try {
        chrome.runtime.sendMessage(
          { m: 'captureRemove', id: this.item && this.item.id },
          function () {
            void chrome.runtime.lastError;
          }
        );
      } catch (e) {}
    },
    autoClose(ms) {
      setTimeout(() => this.closeWindow(), ms);
    },
    closeWindow() {
      try {
        window.close();
      } catch (e) {}
      try {
        if (typeof chrome !== 'undefined' && chrome.windows && chrome.windows.getCurrent) {
          chrome.windows.getCurrent(function (w) {
            if (w && typeof w.id === 'number') {
              chrome.windows.remove(w.id, function () {
                void chrome.runtime.lastError;
              });
            }
          });
        }
      } catch (e) {}
    },
    hostOf(url) {
      try {
        return new URL(url).hostname || url;
      } catch (e) {
        return url;
      }
    },
  },
};
</script>

<template>
  <div class="save-capture" :class="{ 'is-capped': capped }">
    <div v-if="state === 'loading'" class="sc-center">
      <i class="fa fa-spinner fa-spin" aria-hidden="true" />
    </div>

    <div v-else-if="state === 'duplicate'" class="sc-center">
      <div class="sc-icon is-ok"><i class="fa fa-check" aria-hidden="true" /></div>
      <h4>{{ $t('This password is already saved.') }}</h4>
      <button type="button" class="sc-btn is-primary" @click="closeWindow">{{ $t('Close') }}</button>
    </div>

    <div v-else-if="state === 'locked'" class="sc-panel">
      <div class="sc-head">
        <h4>{{ title }}</h4>
        <p class="sc-sub">{{ $t('Unlock your database to save this login.') }}</p>
      </div>
      <div class="sc-site-line">
        <i class="fa fa-globe" aria-hidden="true" />
        <span class="sc-site">{{ hostOf(form.url) }}</span>
        <span v-if="form.username" class="sc-user"> · {{ form.username }}</span>
      </div>
      <div class="sc-field">
        <label>{{ $t('Master password') }}</label>
        <input
          v-model="masterPassword"
          type="password"
          autocomplete="off"
          @keydown.enter="unlockAndPrepare"
        />
      </div>
      <p v-if="error" class="sc-error">{{ error }}</p>
      <div class="sc-actions">
        <button
          type="button"
          class="sc-btn is-primary"
          :disabled="unlocking"
          @click="unlockAndPrepare"
        >
          <i v-if="unlocking" class="fa fa-spinner fa-spin" aria-hidden="true" />
          {{ unlocking ? $t('Unlocking database...') : $t('Unlock') }}
        </button>
        <button type="button" class="sc-btn" :disabled="unlocking" @click="cancel">
          {{ $t('Cancel') }}
        </button>
      </div>
    </div>

    <div v-else-if="state === 'ready'" class="sc-panel">
      <div class="sc-head">
        <h4>{{ title }}</h4>
        <p v-if="isUpdate" class="sc-sub">
          {{ $t('Entry') }}: {{ updateTitle || form.username }}<span v-if="updateGroup"> · {{ updateGroup }}</span>
        </p>
        <p v-else class="sc-sub">
          <i class="fa fa-globe" aria-hidden="true" /> {{ hostOf(form.url) }}
        </p>
      </div>
      <div class="sc-field">
        <label>{{ $t('URL') }}</label>
        <input v-model="form.url" :readonly="isUpdate" spellcheck="false" />
      </div>
      <div class="sc-field">
        <label>{{ $t('Username') }}</label>
        <input v-model="form.username" :readonly="isUpdate" spellcheck="false" />
      </div>
      <div class="sc-field">
        <label>{{ $t('Password') }}</label>
        <div class="sc-pass">
          <input
            v-model="form.password"
            :type="reveal ? 'text' : 'password'"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter="save"
          />
          <button
            type="button"
            class="sc-eye"
            :aria-label="reveal ? $t('Hide password') : $t('Show password')"
            @click="reveal = !reveal"
          >
            <i :class="['fa', reveal ? 'fa-eye-slash' : 'fa-eye']" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div v-if="!isUpdate" class="sc-field">
        <label>{{ $t('Group') }}</label>
        <select v-model="groupChoice">
          <option value="">{{ $t('Default group') }}</option>
          <option v-for="g in groups" :key="g.uuid" :value="g.uuid">{{ g.path }}</option>
          <option value="__new__">{{ $t('New group...') }}</option>
        </select>
        <input
          v-if="groupChoice === '__new__'"
          v-model="groupPathNew"
          :placeholder="$t('e.g. Social/Mail — levels separated by /')"
          spellcheck="false"
        />
      </div>
      <p v-if="error" class="sc-error">{{ error }}</p>
      <div class="sc-actions">
        <button type="button" class="sc-btn is-primary" :disabled="saving" @click="save">
          <i v-if="saving" class="fa fa-spinner fa-spin" aria-hidden="true" />
          {{ isUpdate ? $t('Update password') : $t('Save') }}
        </button>
        <button type="button" class="sc-btn" :disabled="saving" @click="cancel">
          {{ $t('Cancel') }}
        </button>
      </div>
    </div>

    <div v-else-if="state === 'saved'" class="sc-center">
      <div class="sc-icon is-ok"><i class="fa fa-check" aria-hidden="true" /></div>
      <h4>{{ savedMessage }}</h4>
      <p v-if="isUpdate && updateGroup" class="sc-sub">{{ updateTitle }} · {{ updateGroup }}</p>
      <button type="button" class="sc-btn is-primary" @click="closeWindow">{{ $t('Close') }}</button>
    </div>
  </div>
</template>

<style lang="scss">
.save-capture {
  box-sizing: border-box;
  padding: 14px;
  max-width: 100vw;
  // The window is sized to the content (see fitWindow), so no scroll container
  // is needed and none is rendered: a scrollbar appearing under a window that
  // already fits is the bug this replaces. Only content taller than the screen
  // switches the panel into a scroller.
  overflow: visible;

  &.is-capped {
    max-height: calc(100vh - 2px);
    overflow-x: hidden;
    overflow-y: auto;
  }

  .sc-panel,
  .sc-center {
    display: flex;
    flex-direction: column;
  }

  .sc-center {
    align-items: center;
    text-align: center;
    padding: 26px 12px;
    gap: 10px;

    h4 {
      margin: 0;
      font-size: 15px;
    }
  }

  .sc-icon {
    width: 44px;
    height: 44px;
    line-height: 44px;
    border-radius: 50%;
    font-size: 20px;

    &.is-ok {
      background: #e6f4ec;
      color: #18864b;
    }
  }

  .sc-head {
    margin-bottom: 12px;

    h4 {
      margin: 0 0 4px 0;
      font-size: 15px;
    }
  }

  .sc-sub {
    margin: 0;
    font-size: 0.9em;
    color: #78849a;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .sc-site-line {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 12px 0;
    font-size: 0.92em;
    color: #3c4657;

    .fa-globe {
      color: #78849a;
    }

    .sc-user {
      color: #55606e;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .sc-field {
    margin-bottom: 10px;

    label {
      display: block;
      font-size: 12px;
      color: #55606e;
      margin-bottom: 3px;
    }

    input,
    select {
      width: 100%;
      box-sizing: border-box;
      padding: 7px 9px;
      border: 1px solid #cfd8e0;
      border-radius: 7px;
      font: inherit;
      color: #1f2933;
      background: #ffffff;
      outline: none;
    }

    input[readonly] {
      background: #f2f5f8;
      color: #55606e;
    }
  }

  .sc-pass {
    position: relative;

    input {
      padding-right: 34px;
    }
  }

  .sc-eye {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    border: none;
    background: none;
    color: #78849a;
    cursor: pointer;
    font-size: 13px;
    padding: 4px;
  }

  .sc-error {
    margin: 2px 0 8px 0;
    color: #d93025;
    font-size: 0.9em;
    word-break: break-word;
  }

  .sc-actions {
    display: flex;
    gap: 10px;
    margin-top: 12px;
  }

  .sc-btn {
    flex: 1;
    padding: 8px 10px;
    border: 1px solid #cfd8e0;
    border-radius: 8px;
    background: #eef2f6;
    color: #1f2933;
    font: inherit;
    cursor: pointer;

    &.is-primary {
      background: #4688f1;
      border-color: #4688f1;
      color: #ffffff;
      font-weight: 600;
    }

    &:disabled {
      opacity: 0.6;
      cursor: default;
    }
  }
}
</style>