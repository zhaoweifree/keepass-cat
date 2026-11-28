<script>
/*
 * The "logins waiting to be saved" list, shown inside the popup.
 *
 * The background keeps confirmed captures in an encrypted session queue (one
 * item per URL+username; several websites stack up). This component lists
 * every item with its site, username and password, and handles each one on
 * its own: Save writes it into the database right away, Cancel drops it.
 * The badge count on the extension icon follows the queue length.
 *
 * Reads go through the encrypted cache port; writes go through the
 * background ('captureRemove') so the queue and the badge can never drift
 * apart when the popup writes directly.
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
      items: [],
      // Per-item UI state, keyed by queue id.
      savingId: null,
      revealed: {},
      toast: '',
      toastKind: '',
      toastTimer: null,
      // The vault is locked: saving needs a master password first, and the
      // item the user asked to save shows the inline unlock field.
      unlockPromptId: null,
      unlockPassword: '',
      unlocking: false,
    };
  },
  computed: {
    /*
     * NOTE: intentionally NOT a computed property — keepassService.isDbLoaded()
     * is a plain method over non-reactive internal state, so a computed would
     * cache its first result forever and lock the save flow out after the
     * inline unlock. Call it as a method instead.
     */
  },
  mounted() {
    this.reload();
  },
  methods: {
    dbLoaded() {
      return !!(
        this.keepassService &&
        typeof this.keepassService.isDbLoaded === 'function' &&
        this.keepassService.isDbLoaded()
      );
    },
    reload() {
      if (!this.secureCache || !this.secureCache.get) return;
      this.secureCache
        .get('capture.queue')
        .then((queue) => {
          let list = Array.isArray(queue) ? queue : [];
          /*
           * One row per account, and the row is always the LAST login typed for
           * it: submitting the same username again means the earlier password
           * is stale. (Items are appended with a timestamp, so the newest one
           * wins by sorting ascending and overwriting.) Legacy duplicates from
           * older builds are collapsed by the same pass.
           */
          const byAccount = new Map();
          list
            .slice()
            .sort((a, b) => (a && a.at ? a.at : 0) - (b && b.at ? b.at : 0))
            .forEach((item) => {
              if (!item || !item.id) return;
              byAccount.set(this.accountKey(item), item);
            });
          this.items = Array.from(byAccount.values()).sort(
            (a, b) => (b && b.at ? b.at : 0) - (a && a.at ? a.at : 0)
          );
          this.autoSaveConfirmed();
        })
        .catch(() => {
          this.items = [];
        });
    },
    /*
     * The identity a queued login belongs to: URL without query/trailing slash,
     * plus the username. Must match the background's normalizeCaptureUrl so two
     * spellings of the same login cannot produce two rows.
     */
    accountKey(item) {
      let url = String(item.url || '').trim();
      try {
        const parsed = new URL(url);
        url = (parsed.protocol + '//' + parsed.host + parsed.pathname.replace(/\/+$/, '')).toLowerCase();
      } catch (e) {
        url = url.toLowerCase().replace(/\/+$/, '');
      }
      return url + '\u0000' + String(item.username || '').trim();
    },
    /*
     * Items the user already confirmed in the page dialog are written to the
     * database the moment the popup is open (the write path lives here, not
     * in the background). One at a time: each save re-loads the database, and
     * two parallel writes would clobber each other's group cache. While the
     * vault is locked the write cannot run; the items stay listed and the
     * user unlocks through the per-item field below.
     */
    async autoSaveConfirmed() {
      if (!this.dbLoaded()) return;
      for (const item of this.items.filter((i) => i.confirmed)) {
        await this.saveItem(item);
      }
    },
    hostOf(item) {
      try {
        return new URL(item.url).hostname || item.url;
      } catch (e) {
        return item.url;
      }
    },
    /* The group label shown in the list: the chosen path/uuid, or nothing
     * when the item goes to the default group. */
    groupLabel(item) {
      if (item.groupPath) return item.groupPath;
      if (!item.groupUuid) return '';
      const groups =
        this.keepassService && this.keepassService.getGroups ? this.keepassService.getGroups() : [];
      const hit = (groups || []).find((g) => String(g.uuid) === String(item.groupUuid));
      return hit ? hit.path || hit.name : item.groupUuid;
    },
    maskedPassword(item) {
      var length = Math.min(String(item.password || '').length, 16);
      return length ? new Array(length + 1).join('•') : '';
    },
    toggleReveal(id) {
      this.revealed[id] = !this.revealed[id];
    },
    showToast(kind, text) {
      if (this.toastTimer) clearTimeout(this.toastTimer);
      this.toastKind = kind;
      this.toast = text;
      this.toastTimer = setTimeout(
        () => {
          this.toast = '';
          this.toastKind = '';
        },
        kind === 'error' ? 5000 : 2000
      );
    },
    removeById(id) {
      try {
        chrome.runtime.sendMessage({ m: 'captureRemove', id: id }, () => {
          void chrome.runtime.lastError;
        });
      } catch (e) {}
      this.items = this.items.filter((item) => item.id !== id);
    },
    async saveItem(item) {
      if (this.savingId) return;
      // The vault may not be loaded in *this* page yet (the popup can render
      // from the entry cache without ever running a full unlock). While a
      // cached master key exists the vault is unlocked: load it silently —
      // an unlocked extension must never ask for the master password again.
      if (!this.dbLoaded()) {
        const ok = await this.unlockSilently();
        if (!ok) {
          // Truly locked: the item expands the master-password field.
          this.unlockPromptId = item.id;
          this.unlockPassword = '';
          return;
        }
      }
      this.savingId = item.id;
      try {
        let title = '';
        try {
          title = new URL(item.url).hostname;
        } catch (e) {
          title = item.url;
        }
        let buffer;
        /*
         * Decide against the database itself (the mirror may be stale or
         * absent): an entry with the same URL+username and the same password
         * means nothing to write; the same account with a different password
         * is an update, not a new entry - writing a fresh one here used to be
         * the source of duplicate library entries.
         */
        let match = null;
        try {
          match = await this.keepassService.findMatchingEntry(
            item.url,
            item.username,
            item.password
          );
        } catch (e) {}
        if (match && match.passwordMatches) {
          // identical combination already saved: drop the prompt only
          this.removeById(item.id);
          this.showToast('success', this.$t('Saved!'));
          this.savingId = null;
          return;
        }
        if (match) {
          buffer = await this.keepassService.saveEntry(
            match.id,
            { password: item.password },
            [],
            [],
            undefined,
            { pushHistory: true }
          );
        } else {
          let groupRef = null;
          if (item.groupUuid) {
            groupRef = item.groupUuid;
          } else if (item.groupPath) {
            groupRef = item.groupPath;
          }
          buffer = await this.keepassService.addEntry(groupRef, {
            title: title,
            userName: item.username || '',
            url: item.url || '',
            password: item.password || '',
            notes: '',
          });
        }
        await this.keepassService.uploadDatabase(buffer);
        try {
          const fresh = await this.keepassService.reparseLocal();
          this.unlockedState.cacheSet('allEntries', fresh);
          if (this.secureCache) {
            this.secureCache.save('secureCache.entries', fresh);
            this.secureCache.save('secureCache.entries', fresh, 'local');
          }
        } catch (e) {}
        this.removeById(item.id);
        this.showToast('success', this.$t('Saved!'));
      } catch (err) {
        this.showToast(
          'error',
          this.$t('Error: ') + (err && err.message ? err.message : String(err))
        );
      }
      this.savingId = null;
    },
    cancelItem(item) {
      this.removeById(item.id);
    },
    /*
     * Silent unlock with the cached key — the same source the save window
     * uses. Resolves true when the vault is now loaded in this page.
     */
    async unlockSilently() {
      try {
        const bufferPromise = this.keepassService.getChosenDatabaseFile();
        const usage = await this.settings.getCurrentDatabaseUsage();
        if (!usage || usage.passwordKey === undefined) return false;
        const dec = await this.keepassService.getDecryptedData(bufferPromise, usage.passwordKey);
        return !!dec;
      } catch (e) {
        return false;
      }
    },
    /*
     * Locked-vault save: unlock right here (with the chosen keyfile, same as
     * the unlock screen) and continue with the save in one step.
     */
    async unlockAndSave(item) {
      if (this.unlocking) return;
      this.unlocking = true;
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
        const key = await this.keepassService.getMasterKey(
          bufferPromise,
          this.unlockPassword,
          keyFile
        );
        const dec = await this.keepassService.getDecryptedData(bufferPromise, key);
        if (!dec) throw new Error(this.$t('invalid keyfile or KDBX file'));
        this.unlockPassword = '';
        this.unlockPromptId = null;
        // Cache the key per the auto-lock setting, same as the unlock screen.
        try {
          const period = await this.settings.getSetDefaultRememberPeriod();
          const forgetTime = period === -1 ? -1 : Date.now() + 60000 * period;
          await this.settings.cacheMasterPassword(key, { forgetTime: forgetTime });
        } catch (e) {}
        await this.saveItem(item);
      } catch (e) {
        this.showToast(
          'error',
          this.$t('Error: ') + (e && e.message ? e.message : String(e))
        );
      }
      this.unlocking = false;
    },
  },
};
</script>

<template>
  <div v-if="items.length || toast" class="save-prompts">
    <div v-if="items.length" class="save-prompts-head">
      <i class="fa fa-floppy-o" aria-hidden="true" />
      <span>{{ $t('Save these logins to your database?') }}</span>
      <span class="save-prompts-count">{{ items.length }}</span>
    </div>
    <div v-for="item in items" :key="item.id" class="save-prompt-item">
      <div class="save-prompt-row save-prompt-site">
        <i class="fa fa-globe" aria-hidden="true" />
        <span class="save-prompt-url" :title="item.url">{{ hostOf(item) }}</span>
      </div>
      <div class="save-prompt-row save-prompt-account">
        <i class="fa fa-user" aria-hidden="true" />
        <span class="save-prompt-user" :title="item.username">{{ item.username }}</span>
      </div>
      <div v-if="groupLabel(item)" class="save-prompt-row save-prompt-group">
        <i class="fa fa-folder" aria-hidden="true" />
        <span class="save-prompt-group-name" :title="groupLabel(item)">{{ groupLabel(item) }}</span>
      </div>
      <div class="save-prompt-row save-prompt-password">
        <span class="save-prompt-pass">{{
          revealed[item.id] ? item.password : maskedPassword(item)
        }}</span>
        <button
          type="button"
          class="save-prompt-eye selectable"
          :aria-label="revealed[item.id] ? $t('Hide password') : $t('Show password')"
          @click="toggleReveal(item.id)"
        >
          <i :class="['fa', revealed[item.id] ? 'fa-eye-slash' : 'fa-eye']" aria-hidden="true" />
        </button>
      </div>
      <div class="save-prompt-actions">
        <button
          type="button"
          class="save-prompt-btn is-save"
          :disabled="!!savingId"
          @click="saveItem(item)"
        >
          <i v-if="savingId === item.id" class="fa fa-spinner fa-spin" aria-hidden="true" />
          {{ $t('Save') }}
        </button>
        <button
          type="button"
          class="save-prompt-btn is-cancel"
          :disabled="!!savingId"
          @click="cancelItem(item)"
        >
          {{ $t('Cancel') }}
        </button>
      </div>
      <!-- Locked vault: the save continues after the inline unlock. -->
      <div v-if="unlockPromptId === item.id" class="save-prompt-unlock">
        <input
          v-model="unlockPassword"
          type="password"
          :placeholder="$t('Master password')"
          autocomplete="off"
          @keydown.enter="unlockAndSave(item)"
        />
        <button
          type="button"
          class="save-prompt-btn is-save"
          :disabled="unlocking"
          @click="unlockAndSave(item)"
        >
          <i v-if="unlocking" class="fa fa-spinner fa-spin" aria-hidden="true" />
          {{ unlocking ? $t('Unlocking database...') : $t('Unlock and save') }}
        </button>
      </div>
    </div>
    <div v-if="toast" class="save-prompt-toast" :class="'is-' + toastKind">{{ toast }}</div>
  </div>
</template>

<style lang="scss">
.save-prompts {
  padding: 8px 10px 10px 10px;
  margin: 0 0 8px 0;
  border: 1px solid rgba(70, 136, 241, 0.55);
  border-radius: 8px;
  background: #eef4fd;
}

.save-prompts-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  font-size: 0.95em;
  margin-bottom: 8px;

  .fa-floppy-o {
    color: #4688f1;
  }
}

.save-prompts-count {
  margin-left: auto;
  min-width: 18px;
  height: 18px;
  line-height: 18px;
  text-align: center;
  border-radius: 9px;
  background: #f0a500;
  color: #ffffff;
  font-size: 0.82em;
  font-weight: 700;
  padding: 0 5px;
}

.save-prompt-item {
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  padding: 7px 0 8px 0;

  &:first-of-type {
    border-top: none;
  }
}

.save-prompt-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 0;
  font-size: 0.92em;
  min-width: 0;

  .fa-globe,
  .fa-user,
  .fa-folder {
    color: #78849a;
    width: 14px;
    text-align: center;
    flex: none;
  }
}

.save-prompt-url {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.save-prompt-user,
.save-prompt-pass,
.save-prompt-group-name {
  color: #3c4657;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.save-prompt-password {
  .save-prompt-pass {
    font-family: monospace;
  }
}

.save-prompt-eye {
  margin-left: auto;
  flex: none;
  background: none;
  border: none;
  color: #78849a;
  cursor: pointer;
  padding: 2px;

  &:hover {
    color: #4688f1;
  }
}

.save-prompt-actions {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}

.save-prompt-btn {
  flex: 1;
  border: none;
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 0.9em;
  cursor: pointer;

  &.is-save {
    background: #4688f1;
    color: #ffffff;
    font-weight: 600;
  }

  &.is-cancel {
    background: #eef2f6;
    color: #3c4657;
    border: 1px solid #cfd8e0;
  }

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}

.save-prompt-toast {
  margin-top: 8px;
  font-size: 0.9em;
  text-align: center;

  &.is-success {
    color: #18864b;
  }

  &.is-error {
    color: #d93025;
  }
}

.save-prompt-unlock {
  display: flex;
  gap: 8px;
  margin-top: 6px;

  input {
    flex: 1;
    min-width: 0;
    padding: 5px 8px;
    border: 1px solid #cfd8e0;
    border-radius: 6px;
    font: inherit;
    box-sizing: border-box;
  }

  .save-prompt-btn {
    flex: none;
  }
}
</style>
