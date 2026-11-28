<script>
/*
 * The manage-passwords page: bulk maintenance over the current database.
 *
 * One table of every entry (group, title, username, URL) with search, a group
 * filter and multi-select checkboxes; the action bar then offers batch
 * delete, batch move-to-group, and a CSV export in Chrome's format
 * (name,url,username,password,note) covering the selected rows — or the
 * whole database when nothing is selected.
 *
 * The page runs in the options tab (not the popup) for the same reason as the
 * CSV import: a native save-file dialog instantly closes an extension popup,
 * while this tab survives it. The unlock step therefore also lives here: the
 * database is downloaded and opened with the master password exactly once,
 * before any batch operation, and stays in memory for the page's lifetime.
 */
import { buildChromeCsv } from '@/lib/csvExport.js';

const KEYFILES = [];

export default {
  props: {
    settings: Object,
    keepassService: Object,
    secureCache: Object,
    unlockedState: Object,
  },
  data() {
    return {
      database: null,
      unlocked: false,
      masterPassword: '',
      selectedKeyName: '',
      keyFiles: KEYFILES,
      unlockError: '',
      unlocking: false,
      entries: [],
      groups: [],
      searchTerm: '',
      groupFilter: '',
      checked: {},
      busy: false,
      message: '',
      messageKind: '',
      moveTarget: '',
      confirmDelete: false,
      confirmCount: 0,
      binView: false,
      binGroups: [],
      binEntries: [],
      binCount: 0,
      binBusy: false,
      emptyConfirm: false,
      binChecked: {},
      binDeleteConfirm: false,
      binDeleteCount: 0,
      confirmDeleteOne: '',
      dedupeBusy: false,
      dedupeConfirm: false,
    };
  },
  computed: {
    entryList() {
      let list = this.entries;
      if (this.groupFilter) {
        list = list.filter((e) => e.groupPath === this.groupFilter || e.groupUuid === this.groupFilter);
      }
      if (this.searchTerm) {
        const term = this.searchTerm.toLowerCase();
        list = list.filter((e) =>
          [e.title, e.userName, e.url, e.groupPath].some((v) =>
            String(v || '').toLowerCase().indexOf(term) > -1
          )
        );
      }
      return list;
    },
    groupOptions() {
      // Distinct group paths from the entries themselves, plus the service's
      // own group tree for empty groups the filter may still want to offer.
      const byPath = {};
      this.entries.forEach((e) => {
        if (e.groupPath) byPath[e.groupPath] = true;
      });
      (this.keepassService.getGroups ? this.keepassService.getGroups() : []).forEach((g) => {
        if (g.path) byPath[g.path] = true;
      });
      return Object.keys(byPath).sort((a, b) => a.localeCompare(b));
    },
    checkedIds() {
      return this.entryList.filter((e) => this.checked[e.id]).map((e) => e.id);
    },
    checkedCount() {
      return this.checkedIds.length;
    },
    allChecked() {
      return this.entryList.length > 0 && this.checkedCount === this.entryList.length;
    },
    binCheckedRefs() {
      const refs = [];
      this.binEntries.forEach((e) => {
        if (this.binChecked[this.binItemKey('entry', e.id)]) refs.push({ kind: 'entry', id: e.id });
      });
      this.binGroups.forEach((g) => {
        if (this.binChecked[this.binItemKey('group', g.uuid)])
          refs.push({ kind: 'group', id: g.uuid });
      });
      return refs;
    },
    binCheckedCount() {
      return this.binCheckedRefs.length;
    },
    allBinChecked() {
      const total = this.binEntries.length + this.binGroups.length;
      return total > 0 && this.binCheckedCount === total;
    },
  },
  mounted() {
    this.init();
  },
  methods: {
    async init() {
      try {
        const choice = await this.settings.getCurrentDatabaseChoice();
        if (choice && choice.passwordFile) {
          this.database = {
            title: choice.passwordFile.title || '',
            provider: choice.providerKey === 'localfile' ? this.$t('Local file') : choice.providerKey,
          };
        }
      } catch (e) {}
      try {
        this.keyFiles = (await this.settings.getKeyFiles()) || [];
      } catch (e) {
        this.keyFiles = [];
      }
    },
    async unlock() {
      if (this.unlocking) return;
      this.unlocking = true;
      this.unlockError = '';
      try {
        const bufferPromise = this.keepassService.getChosenDatabaseFile();
        const keyFile = this.selectedKeyName
          ? this.keyFiles.filter((k) => k.name === this.selectedKeyName)[0]
          : undefined;
        const key = await this.keepassService.getMasterKey(bufferPromise, this.masterPassword, keyFile);
        const decrypted = await this.keepassService.getDecryptedData(bufferPromise, key);
        this.entries = decrypted.entries || [];
        this.groups = this.keepassService.getGroups() || [];
        this.unlocked = true;
        this.masterPassword = '';
        // Recycle-bin housekeeping: entries older than 90 days leave for good
        // (silently; the vault is only written when something was purged).
        try {
          const purge = await this.keepassService.purgeExpiredRecycleBin(90);
          if (purge && purge.buffer) {
            await this.keepassService.uploadDatabase(purge.buffer);
            const fresh = await this.keepassService.reparseLocal();
            this.entries = fresh || [];
          }
        } catch (e) {}
      } catch (e) {
        this.unlockError = (e && e.message) || String(e);
      }
      this.unlocking = false;
    },
    toggleCheck(entry) {
      this.checked[entry.id] = !this.checked[entry.id];
    },
    toggleAll() {
      const target = !this.allChecked;
      this.entryList.forEach((e) => {
        this.checked[e.id] = target;
      });
    },
    clearChecked() {
      this.checked = {};
    },
    flash(kind, text) {
      this.messageKind = kind;
      this.message = text;
      setTimeout(() => {
        if (this.message === text) this.message = '';
      }, 3000);
    },
    async refreshEntries() {
      try {
        const fresh = await this.keepassService.reparseLocal();
        this.entries = fresh || [];
        this.groups = this.keepassService.getGroups() || [];
        return this.entries;
      } catch (e) {
        return null;
      }
    },
    async afterWrite() {
      const fresh = await this.refreshEntries();
      this.checked = {};
      if (this.secureCache) {
        if (Array.isArray(fresh) && fresh.length) {
          // Both entry mirrors follow the edited vault instead of being dropped:
          // the in-page fill icon and the locked account list used to lose the
          // entries after every batch operation until the next unlock rewrote
          // them.
          this.secureCache.save('secureCache.entries', fresh);
          this.secureCache.save('secureCache.entries', fresh, 'local');
        } else {
          this.secureCache.clear('secureCache.entries');
          this.secureCache.clear('secureCache.entries', 'local');
        }
      }
    },
    async runDelete() {
      if (!this.checkedCount || this.busy) return;
      if (!this.confirmDelete) {
        this.confirmDelete = true;
        this.confirmCount = this.checkedCount;
        setTimeout(() => {
          this.confirmDelete = false;
        }, 5000);
        return;
      }
      this.confirmDelete = false;
      this.busy = true;
      try {
        const out = await this.keepassService.deleteEntries(this.checkedIds);
        if (out.buffer) await this.keepassService.uploadDatabase(out.buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Deleted {0} entries.', out.acted));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      this.busy = false;
    },
    async runMove() {
      if (!this.checkedCount || !this.moveTarget || this.busy) return;
      this.busy = true;
      try {
        const out = await this.keepassService.moveEntriesToGroup(this.checkedIds, this.moveTarget);
        if (out.buffer) await this.keepassService.uploadDatabase(out.buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Moved {0} entries.', out.acted));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      this.busy = false;
    },
    /* ------------------------------------------------------ recycle bin */
    binItemKey(kind, id) {
      return kind + ':' + id;
    },
    toggleBinCheck(item) {
      const key = this.binItemKey('entry', item.id);
      this.binChecked[key] = !this.binChecked[key];
    },
    toggleBinGroupCheck(group) {
      const key = this.binItemKey('group', group.uuid);
      this.binChecked[key] = !this.binChecked[key];
    },
    toggleAllBin() {
      const target = !this.allBinChecked;
      this.binEntries.forEach((e) => {
        this.binChecked[this.binItemKey('entry', e.id)] = target;
      });
      this.binGroups.forEach((g) => {
        this.binChecked[this.binItemKey('group', g.uuid)] = target;
      });
    },
    clearBinChecked() {
      this.binChecked = {};
      this.binDeleteConfirm = false;
    },
    async openBin() {
      // Refresh the view in place: every bin operation ends here so the list
      // always reflects the file right after the click.
      this.binBusy = true;
      try {
        const info = await this.keepassService.getRecycleBinInfo();
        this.binCount = info ? (info.entryCount || 0) + (info.groupCount || 0) : 0;
        const contents = await this.keepassService.getRecycleBinContents();
        this.binGroups = contents.groups || [];
        this.binEntries = contents.entries || [];
        this.binView = true;
        this.clearBinChecked();
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
        this.binBusy = false;
        return;
      }
      this.binBusy = false;
    },
    async refreshBin() {
      return this.openBin();
    },
    backToList() {
      this.binView = false;
      this.emptyConfirm = false;
      this.clearBinChecked();
    },
    async restoreBinItem(kind, id) {
      if (this.busy || this.binBusy) return;
      await this.restoreBinItems([{ kind: kind, id: id }]);
    },
    /* One restore for any selection size: a single database write, then the
     * list refreshes immediately with what is left in the bin. */
    async restoreBinItems(refs) {
      if (!refs || !refs.length || this.busy || this.binBusy) return;
      this.binBusy = true;
      try {
        const buffer = await this.keepassService.restoreRecycleBinItems(refs);
        if (buffer) await this.keepassService.uploadDatabase(buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Restored {0} items.', refs.length));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      await this.refreshBin();
    },
    async runBinRestore() {
      await this.restoreBinItems(this.binCheckedRefs);
    },
    /* One permanent delete for any selection size: a single database write, then the
     * list refreshes immediately with what is left in the bin. */
    async runBinDelete() {
      if (!this.binCheckedCount || this.busy || this.binBusy) return;
      if (!this.binDeleteConfirm) {
        this.binDeleteConfirm = true;
        this.binDeleteCount = this.binCheckedCount;
        setTimeout(() => {
          this.binDeleteConfirm = false;
        }, 5000);
        return;
      }
      this.binDeleteConfirm = false;
      this.binBusy = true;
      try {
        const refs = this.binCheckedRefs;
        const buffer = await this.keepassService.deleteRecycleBinItems(refs);
        if (buffer) await this.keepassService.uploadDatabase(buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Deleted {0} items for good.', refs.length));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      await this.refreshBin();
    },
    /* Single row's permanent delete: routes through the same one-write path
     * with that item pre-selected. */
    async runOneBinDelete(kind, id) {
      if (this.busy || this.binBusy || !this.confirmDeleteOne) {
        this.confirmDeleteOne = kind + ':' + id;
        setTimeout(() => {
          if (this.confirmDeleteOne === kind + ':' + id) this.confirmDeleteOne = '';
        }, 5000);
        return;
      }
      this.confirmDeleteOne = '';
      this.binBusy = true;
      try {
        const buffer = await this.keepassService.deleteRecycleBinItems([{ kind: kind, id: id }]);
        if (buffer) await this.keepassService.uploadDatabase(buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Deleted 1 item for good.'));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      await this.refreshBin();
    },
    async emptyBin() {
      if (this.busy || this.binBusy) return;
      if (!this.emptyConfirm) {
        this.emptyConfirm = true;
        setTimeout(() => {
          this.emptyConfirm = false;
        }, 5000);
        return;
      }
      this.emptyConfirm = false;
      this.binBusy = true;
      try {
        const buffer = await this.keepassService.emptyRecycleBin();
        if (buffer) await this.keepassService.uploadDatabase(buffer);
        await this.afterWrite();
        this.flash('success', this.$t('Recycle bin emptied.'));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      // Always refresh, even after an error: the list must match the file.
      await this.refreshBin();
    },
    deletedAtText(entry) {
      if (!entry || !entry.deletedAt) return '';
      try {
        return new Date(entry.deletedAt).toLocaleDateString();
      } catch (e) {
        return '';
      }
    },
    /*
     * Collapses duplicate entries (same URL + username + password) in the
     * live database: the newest copy of each combination survives, the rest
     * move into the recycle bin. Two-step confirm, then the list reflects the
     * merged state immediately.
     */
    async runDedupe() {
      if (this.dedupeBusy) return;
      if (!this.dedupeConfirm) {
        this.dedupeConfirm = true;
        setTimeout(() => {
          this.dedupeConfirm = false;
        }, 5000);
        return;
      }
      this.dedupeConfirm = false;
      this.dedupeBusy = true;
      try {
        const out = await this.keepassService.dedupeEntries();
        if (out && out.buffer) {
          await this.keepassService.uploadDatabase(out.buffer);
          await this.afterWrite();
          this.flash(
            'success',
            out.duplicates
              ? this.$t('Removed {0} duplicate entries.', out.duplicates)
              : this.$t('No duplicate entries found.')
          );
        } else {
          this.flash('success', this.$t('No duplicate entries found.'));
        }
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      this.dedupeBusy = false;
    },
    async runExport() {
      if (this.busy) return;
      this.busy = true;
      try {
        // Selection when something is checked, the whole database otherwise.
        const ids = this.checkedCount ? this.checkedIds : null;
        const rows = await this.keepassService.exportEntries(ids);
        if (!rows.length) {
          this.flash('error', this.$t('Nothing to export.'));
          this.busy = false;
          return;
        }
        const csv = buildChromeCsv(rows);
        const stamp = new Date().toISOString().slice(0, 10);
        const blob = new Blob([csv], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'keepass-cat-export-' + stamp + '.csv';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        this.flash('success', this.$t('Exported {0} entries as CSV.', rows.length));
      } catch (e) {
        this.flash('error', this.$t('Error: ') + ((e && e.message) || String(e)));
      }
      this.busy = false;
    },
  },
};
</script>

<template>
  <div class="manage-passwords">
    <div class="box-bar roomy">
      <h4>{{ $t('Manage passwords') }}</h4>
      <p>
        {{
          $t(
            'Bulk maintenance for the selected database: search, select multiple entries, batch-delete, batch-move to a group, and export as a Chrome-format CSV.'
          )
        }}
      </p>
    </div>

    <!-- Unlock step -->
    <div v-if="!unlocked" class="box-bar roomy lighter">
      <p v-if="database" class="manage-db-line">
        <i class="fa fa-database" aria-hidden="true" />
        {{ $t('Database') }}: <strong>{{ database.title }}</strong>
        <span class="manage-db-provider">({{ database.provider }})</span>
      </p>
      <p v-else class="import-warning">{{ $t('No database selected. Choose one in Manage Databases first.') }}</p>
      <div class="field">
        <label for="manage-password">{{ $t('Master password') }}</label>
        <input
          id="manage-password"
          v-model="masterPassword"
          type="password"
          autocomplete="off"
          :disabled="unlocking"
          @keydown.enter="unlock"
        />
      </div>
      <div class="field">
        <label for="manage-keyfile">{{ $t('Key file') }}</label>
        <select id="manage-keyfile" v-model="selectedKeyName" :disabled="unlocking">
          <option value="">{{ $t('No key file') }}</option>
          <option v-for="keyFile in keyFiles" :key="keyFile.name" :value="keyFile.name">
            {{ keyFile.name }}
          </option>
        </select>
      </div>
      <p v-if="unlockError" class="import-error">{{ unlockError }}</p>
      <div class="settings-actions">
        <button type="button" class="btn import-primary" :disabled="unlocking || !database" @click="unlock">
          <i v-if="unlocking" class="fa fa-spinner fa-spin" aria-hidden="true" />
          {{ unlocking ? $t('Unlocking database...') : $t('Unlock') }}
        </button>
      </div>
    </div>

    <!-- Management step -->
    <template v-if="unlocked">
      <div class="box-bar roomy lighter manage-toolbar">
        <template v-if="!binView">
          <input
            v-model="searchTerm"
            type="text"
            class="manage-search"
            :placeholder="$t('Search title, username, URL or group')"
          />
          <select v-model="groupFilter" class="manage-group-filter">
            <option value="">{{ $t('All groups') }}</option>
            <option v-for="g in groupOptions" :key="g" :value="g">{{ g }}</option>
          </select>
          <span class="manage-count">{{ $t('{0} entries', entryList.length) }}</span>
        </template>
        <span v-else class="manage-count">{{ $t('{0} items in the recycle bin. Entries older than 90 days are deleted automatically.', binCount) }}</span>
        <span class="manage-actions-spacer" />
        <button
          type="button"
          class="manage-btn"
          :disabled="binBusy"
          @click="binView ? backToList() : openBin()"
        >
          <i class="fa fa-trash-o" aria-hidden="true" />
          {{ binView ? $t('Back to list') : (binCount > 0 ? $t('Recycle bin ({0})', binCount) : $t('Recycle bin')) }}
        </button>
      </div>

      <div v-if="!binView" class="box-bar roomy lighter manage-actions">
        <label class="manage-select-all">
          <input type="checkbox" :checked="allChecked" @change="toggleAll" />
          {{ $t('Select all') }}
        </label>
        <span class="manage-checked-count" v-if="checkedCount">{{ $t('{0} selected', checkedCount) }}</span>
        <span class="manage-actions-spacer" />
        <select v-model="moveTarget" class="manage-move-select" :disabled="busy || !checkedCount">
          <option value="">{{ $t('Move to group...') }}</option>
          <option v-for="g in groupOptions" :key="'m-' + g" :value="g">{{ g }}</option>
        </select>
        <button
          type="button"
          class="manage-btn"
          :disabled="busy || !checkedCount || !moveTarget"
          @click="runMove"
        >{{ $t('Move') }}</button>
        <button
          type="button"
          class="manage-btn is-danger"
          :disabled="busy || !checkedCount"
          @click="runDelete"
        >
          <template v-if="confirmDelete">{{ $t('Really delete {0}?', confirmCount) }}</template>
          <template v-else>{{ $t('Delete') }}</template>
        </button>
        <button type="button" class="manage-btn" :disabled="busy" @click="runExport">
          <i class="fa fa-download" aria-hidden="true" />
          {{ checkedCount ? $t('Export selection') : $t('Export all as CSV') }}
        </button>
        <button type="button" class="manage-btn" :disabled="busy || dedupeBusy" @click="runDedupe">
          <i class="fa fa-clone" aria-hidden="true" />
          <template v-if="dedupeConfirm">{{ $t('Really remove duplicates?') }}</template>
          <template v-else>{{ $t('Remove duplicates') }}</template>
        </button>
      </div>

      <p v-if="message" class="manage-message" :class="'is-' + messageKind">{{ message }}</p>

      <div v-if="!binView" class="box-bar roomy lighter manage-table-wrap">
        <table class="manage-table">
          <thead>
            <tr>
              <th class="manage-col-check"></th>
              <th class="manage-col-group">{{ $t('Group') }}</th>
              <th>{{ $t('Title') }}</th>
              <th>{{ $t('Username') }}</th>
              <th>{{ $t('URL') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in entryList" :key="entry.id" :class="{ 'is-checked': checked[entry.id] }">
              <td class="manage-col-check">
                <input type="checkbox" :checked="!!checked[entry.id]" @change="toggleCheck(entry)" />
              </td>
              <td class="manage-col-group">{{ entry.groupPath || entry.groupName || '' }}</td>
              <td>{{ entry.title }}</td>
              <td>{{ entry.userName }}</td>
              <td class="manage-col-url">{{ entry.url }}</td>
            </tr>
            <tr v-if="!entryList.length">
              <td colspan="5" class="manage-empty">{{ $t('No entries match the current filter.') }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Recycle-bin view: select items for batch restore or permanent
           delete; every action refreshes the list immediately. -->
      <template v-if="binView">
        <div class="box-bar roomy lighter manage-actions">
          <label class="manage-select-all">
            <input
              type="checkbox"
              :checked="allBinChecked"
              :disabled="binBusy || !binCount"
              @change="toggleAllBin"
            />
            {{ $t('Select all') }}
          </label>
          <span class="manage-checked-count" v-if="binCheckedCount">{{ $t('{0} selected', binCheckedCount) }}</span>
          <span class="manage-actions-spacer" />
          <button
            type="button"
            class="manage-btn"
            :disabled="binBusy || !binCheckedCount"
            @click="runBinRestore"
          >{{ $t('Restore') }}</button>
          <button
            type="button"
            class="manage-btn is-danger"
            :disabled="binBusy || !binCheckedCount"
            @click="runBinDelete"
          >
            <template v-if="binDeleteConfirm">{{ $t('Really delete {0}?', binDeleteCount) }}</template>
            <template v-else>{{ $t('Delete for good') }}</template>
          </button>
          <button
            type="button"
            class="manage-btn is-danger"
            :disabled="binBusy || !binCount"
            @click="emptyBin"
          >
            <template v-if="emptyConfirm">{{ $t('Really empty the recycle bin?') }}</template>
            <template v-else>{{ $t('Empty recycle bin') }}</template>
          </button>
        </div>
        <div class="box-bar roomy lighter manage-table-wrap">
          <table class="manage-table">
            <thead>
              <tr>
                <th class="manage-col-check"></th>
                <th class="manage-col-group">{{ $t('Type') }}</th>
                <th>{{ $t('Title') }}</th>
                <th>{{ $t('Username') }}</th>
                <th>{{ $t('Deleted') }}</th>
                <th></th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in binEntries" :key="'e-' + entry.id" :class="{ 'is-checked': binChecked[binItemKey('entry', entry.id)] }">
                <td class="manage-col-check">
                  <input
                    type="checkbox"
                    :checked="!!binChecked[binItemKey('entry', entry.id)]"
                    @change="toggleBinCheck(entry)"
                  />
                </td>
                <td class="manage-col-group">{{ $t('Password') }}</td>
                <td>{{ entry.title }}</td>
                <td>{{ entry.userName }}</td>
                <td>{{ deletedAtText(entry) }}</td>
                <td>
                  <button
                    type="button"
                    class="manage-btn"
                    :disabled="binBusy"
                    @click="restoreBinItem('entry', entry.id)"
                  >{{ $t('Restore') }}</button>
                </td>
                <td>
                  <button
                    type="button"
                    class="manage-btn is-danger"
                    :disabled="binBusy"
                    @click="runOneBinDelete('entry', entry.id)"
                  >{{ confirmDeleteOne === 'entry:' + entry.id ? $t('Confirm') : $t('Delete') }}</button>
                </td>
              </tr>
              <tr v-for="group in binGroups" :key="'g-' + group.uuid" :class="{ 'is-checked': binChecked[binItemKey('group', group.uuid)] }">
                <td class="manage-col-check">
                  <input
                    type="checkbox"
                    :checked="!!binChecked[binItemKey('group', group.uuid)]"
                    @change="toggleBinGroupCheck(group)"
                  />
                </td>
                <td class="manage-col-group">{{ $t('Group') }}</td>
                <td>{{ group.name }}</td>
                <td>{{ $t('{0} entries', group.entryCount) }}</td>
                <td></td>
                <td>
                  <button
                    type="button"
                    class="manage-btn"
                    :disabled="binBusy"
                    @click="restoreBinItem('group', group.uuid)"
                  >{{ $t('Restore') }}</button>
                </td>
                <td>
                  <button
                    type="button"
                    class="manage-btn is-danger"
                    :disabled="binBusy"
                    @click="runOneBinDelete('group', group.uuid)"
                  >{{ confirmDeleteOne === 'group:' + group.uuid ? $t('Confirm') : $t('Delete') }}</button>
                </td>
              </tr>
              <tr v-if="!binEntries.length && !binGroups.length">
                <td colspan="7" class="manage-empty">{{ $t('The recycle bin is empty.') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>
  </div>
</template>

<style lang="scss">
.manage-passwords {
  h4 {
    margin: 0 0 6px 0;
  }

  .manage-db-line {
    i {
      margin-right: 6px;
    }
  }

  .manage-db-provider {
    color: #78849a;
    margin-left: 4px;
  }

  .field {
    margin: 10px 0;

    label {
      display: block;
      margin-bottom: 4px;
    }

    input,
    select {
      width: 100%;
      padding: 6px 8px;
      box-sizing: border-box;
    }
  }

  .settings-actions {
    text-align: right;
    margin-top: 12px;
  }

  .manage-toolbar {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }

  .manage-search {
    flex: 1;
    min-width: 220px;
    padding: 6px 8px;
    box-sizing: border-box;
  }

  .manage-group-filter {
    padding: 6px 8px;
  }

  .manage-count {
    color: #78849a;
    white-space: nowrap;
  }

  .manage-actions {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }

  .manage-select-all {
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    cursor: pointer;
  }

  .manage-checked-count {
    color: #4688f1;
    font-weight: 600;
    white-space: nowrap;
  }

  .manage-actions-spacer {
    flex: 1;
  }

  .manage-move-select {
    max-width: 200px;
    padding: 6px 8px;
  }

  .manage-btn {
    border: 1px solid #cfd8e0;
    border-radius: 6px;
    background: #eef2f6;
    color: #3c4657;
    padding: 6px 12px;
    cursor: pointer;
    white-space: nowrap;

    &:disabled {
      opacity: 0.55;
      cursor: default;
    }

    &.is-danger {
      background: #d93025;
      border-color: #d93025;
      color: #ffffff;
      font-weight: 600;
    }
  }

  .manage-message {
    margin: 0;
    font-weight: 600;

    &.is-success {
      color: #18864b;
    }

    &.is-error {
      color: #d93025;
    }
  }

  .manage-table-wrap {
    padding: 0;
    overflow-x: auto;
  }

  .manage-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.92em;

    th,
    td {
      text-align: left;
      padding: 7px 10px;
      border-bottom: 1px solid rgba(0, 0, 0, 0.08);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 220px;
    }

    th {
      background: rgba(0, 0, 0, 0.03);
      font-weight: 600;
    }

    tbody tr.is-checked {
      background: rgba(70, 136, 241, 0.08);
    }

    tbody tr:hover {
      background: rgba(0, 0, 0, 0.03);
    }
  }

  .manage-col-check {
    width: 30px;
  }

  .manage-col-group {
    width: 140px;
    color: #55606e;
  }

  .manage-col-url {
    color: #78849a;
  }

  .manage-empty {
    text-align: center;
    color: #78849a;
    padding: 18px 10px;
  }

  .import-primary {
    background: #4688f1;
    color: #ffffff;

    &:disabled {
      opacity: 0.6;
      cursor: default;
    }
  }

  .import-warning {
    color: #b8860b;
    margin: 0;
  }

  .import-error {
    color: #d93025;
    margin: 0;
    word-break: break-word;
  }
}
</style>
