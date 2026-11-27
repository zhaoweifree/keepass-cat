<script>
/*
 * CSV password import, run from the settings page.
 *
 * Why the settings page and not the popup: the file picker. Chrome closes an
 * extension popup the moment the native open-file dialog steals its focus, so
 * the <input type="file"> would be destroyed before a file could even be
 * chosen; the settings page is a real tab and survives the dialog.
 *
 * The flow reuses the service's own plumbing end to end: download the chosen
 * database, derive the key from the password (+ optional keyfile), load the
 * kdbx, then importEntries() creates groups/entries on the in-memory database
 * and saves once, and uploadDatabase() writes the result back through the
 * same provider path (local in-page write / WebDAV via the background).
 */
import { parseCsvImport } from '@/lib/csvImport.js';

export default {
  props: {
    settings: Object,
    keepassService: Object,
    secureCache: Object,
  },
  data() {
    return {
      database: null, // { title, provider } of the current database choice
      keyFiles: [],
      selectedKeyName: '',
      masterPassword: '',
      fileName: '',
      parsed: null, // result of parseCsvImport
      parseError: '',
      skipDuplicates: true,
      importGroup: '',
      busy: false,
      stage: '',
      error: '',
      result: null, // { imported, skipped }
    };
  },
  computed: {
    mappingRows() {
      if (!this.parsed) return [];
      var self = this;
      var fields = [
        ['title', 'Title'],
        ['url', 'URL'],
        ['username', 'Username'],
        ['password', 'Password'],
        ['notes', 'Notes'],
        ['group', 'Group'],
        ['totp', 'OTP'],
      ];
      return fields.map(function (pair) {
        var idx = self.parsed.mapping[pair[0]];
        return {
          label: self.$t(pair[1]),
          column: idx === undefined ? self.$t('(not mapped)') : self.parsed.header[idx] || '',
        };
      });
    },
    previewRows() {
      if (!this.parsed) return [];
      return this.parsed.entries.slice(0, 5);
    },
    stageText() {
      if (this.stage === 'unlocking') return this.$t('Unlocking database...');
      if (this.stage === 'importing')
        return this.$t('Importing {0} entries...', this.parsed ? this.parsed.count : 0);
      if (this.stage === 'saving') return this.$t('Saving database...');
      return '';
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
            provider:
              choice.providerKey === 'localfile' ? this.$t('Local file') : choice.providerKey,
          };
        }
      } catch (e) {}
      try {
        this.keyFiles = (await this.settings.getKeyFiles()) || [];
      } catch (e) {
        this.keyFiles = [];
      }
    },
    async onFileChange(event) {
      var file = event.target.files && event.target.files[0];
      this.parsed = null;
      this.parseError = '';
      this.result = null;
      this.error = '';
      if (!file) {
        this.fileName = '';
        return;
      }
      this.fileName = file.name;
      try {
        var text = await file.text();
        var parsed = parseCsvImport(text);
        if (!parsed.ok) {
          if (parsed.reason === 'empty') {
            this.parseError = this.$t('The selected file is empty.');
          } else {
            this.parseError = this.$t(
              'Unrecognized CSV header. The file needs columns such as name, url, username and password.'
            );
          }
          return;
        }
        if (!parsed.count) {
          this.parseError = this.$t('No importable credential rows were found in this file.');
          return;
        }
        this.parsed = parsed;
      } catch (e) {
        this.parseError = this.$t('Could not read the file: {0}', (e && e.message) || String(e));
      }
    },
    maskedPassword(entry) {
      var length = Math.min(String(entry.password || '').length, 16);
      return length ? new Array(length + 1).join('•') : '';
    },
    async runImport() {
      if (!this.parsed || !this.parsed.count || this.busy) return;
      this.busy = true;
      this.error = '';
      this.result = null;
      try {
        // Same sequence as the popup's unlock: one buffer promise shared by the
        // key derivation and the load, so the file is read exactly once.
        var bufferPromise = this.keepassService.getChosenDatabaseFile();
        var keyFile = this.selectedKeyName
          ? this.keyFiles.filter((k) => k.name === this.selectedKeyName)[0]
          : undefined;
        this.stage = 'unlocking';
        var passwordKey = await this.keepassService.getMasterKey(
          bufferPromise,
          this.masterPassword,
          keyFile
        );
        var decrypted = await this.keepassService.getDecryptedData(bufferPromise, passwordKey);

        // The optional target group prefixes every row's own group column.
        var prefix = String(this.importGroup || '').trim();
        var rows = this.parsed.entries.map(function (row) {
          var group = [prefix].concat(row.group ? String(row.group).split(/[\\/]/) : []).join('/');
          return Object.assign({}, row, { group: group });
        });

        this.stage = 'importing';
        var outcome = await this.keepassService.importEntries(rows, {
          skipDuplicates: this.skipDuplicates,
          existingEntries: decrypted.entries,
        });

        if (outcome.buffer) {
          this.stage = 'saving';
          await this.keepassService.uploadDatabase(outcome.buffer);
          // Refresh the known-groups cache (the popup reads it for group
          // pickers) and drop the entry caches so the next unlock re-reads the
          // file instead of showing the pre-import list.
          this.keepassService.getGroups();
          if (this.secureCache) {
            this.secureCache.clear('secureCache.entries');
            this.secureCache.clear('secureCache.entries', 'local');
          }
        }
        this.result = { imported: outcome.imported, skipped: outcome.skipped };
        this.masterPassword = '';
      } catch (e) {
        this.error = (e && e.message) || String(e);
      }
      this.busy = false;
      this.stage = '';
    },
  },
};
</script>

<template>
  <div class="import-passwords">
    <div class="box-bar roomy">
      <h4>{{ $t('Import passwords from a CSV file') }}</h4>
      <p>
        {{
          $t(
            'Browsers export saved passwords as a CSV file (Chrome/Edge: password manager settings, Firefox: logins and passwords). This page imports such a file into the currently selected database.'
          )
        }}
      </p>
    </div>

    <div class="box-bar roomy lighter">
      <p v-if="database" class="import-db-line">
        <i class="fa fa-database" aria-hidden="true" />
        {{ $t('Import into database') }}:
        <strong>{{ database.title }}</strong>
        <span class="import-db-provider">({{ database.provider }})</span>
      </p>
      <p v-else class="import-warning">
        {{ $t('No database selected. Choose one in Manage Databases first.') }}
      </p>
    </div>

    <div class="box-bar roomy lighter">
      <input type="file" accept=".csv,text/csv" :disabled="busy" @change="onFileChange" />
      <p v-if="fileName && !parseError" class="import-file-name">{{ fileName }}</p>
      <p v-if="parseError" class="import-error">{{ parseError }}</p>

      <template v-if="parsed">
        <h5>{{ $t('Detected columns') }}</h5>
        <table class="import-mapping">
          <tbody>
            <tr v-for="row in mappingRows" :key="row.label">
              <td class="import-mapping-field">{{ row.label }}</td>
              <td class="import-mapping-column">{{ row.column }}</td>
            </tr>
          </tbody>
        </table>
        <p class="import-count">{{ $t('Total rows to import: {0}', parsed.count) }}</p>

        <h5>{{ $t('Preview (first 5 rows)') }}</h5>
        <table class="import-preview">
          <thead>
            <tr>
              <th>{{ $t('Title') }}</th>
              <th>{{ $t('Username') }}</th>
              <th>{{ $t('Password') }}</th>
              <th>{{ $t('URL') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in previewRows" :key="index">
              <td>{{ row.title }}</td>
              <td>{{ row.userName }}</td>
              <td>{{ maskedPassword(row) }}</td>
              <td>{{ row.url }}</td>
            </tr>
          </tbody>
        </table>
      </template>
    </div>

    <template v-if="parsed">
      <div class="box-bar roomy lighter">
        <div class="switch">
          <label>
            <input v-model="skipDuplicates" type="checkbox" :disabled="busy" />
            <span class="lever" />
            {{ $t('Skip entries that already exist (same URL and username)') }}
          </label>
        </div>
        <p class="totp-note">
          {{
            $t(
              'A row is considered a duplicate when both its URL and username already exist in the database.'
            )
          }}
        </p>
        <div class="field import-group-field">
          <label for="import-group">{{ $t('Import into group (optional)') }}</label>
          <input
            id="import-group"
            v-model="importGroup"
            type="text"
            :disabled="busy"
            :placeholder="$t('Default group; subgroups use a / path, e.g. Import/Chrome')"
          />
        </div>
        <p class="totp-note">
          {{
            $t(
              'Leave empty for the default group. A group column inside the CSV (folder/grouping) is always honoured; this prefix lands above it.'
            )
          }}
        </p>
      </div>

      <div class="box-bar roomy lighter">
        <div class="field">
          <label for="import-password">{{ $t('Master password') }}</label>
          <input
            id="import-password"
            v-model="masterPassword"
            type="password"
            autocomplete="off"
            :disabled="busy"
            @keydown.enter="runImport"
          />
        </div>
        <div class="field">
          <label for="import-keyfile">{{ $t('Key file') }}</label>
          <select id="import-keyfile" v-model="selectedKeyName" :disabled="busy">
            <option value="">{{ $t('No key file') }}</option>
            <option v-for="keyFile in keyFiles" :key="keyFile.name" :value="keyFile.name">
              {{ keyFile.name }}
            </option>
          </select>
        </div>
        <div class="settings-actions import-actions">
          <button
            type="button"
            class="btn import-primary"
            :disabled="busy || !database"
            @click="runImport"
          >
            <i v-if="busy" class="fa fa-spinner fa-spin" aria-hidden="true" />
            {{ busy ? $t('Importing...') : $t('Import') }}
          </button>
        </div>
      </div>
    </template>

    <div v-if="busy" class="box-bar roomy lighter">
      <p class="import-stage">{{ stageText }}</p>
    </div>
    <div v-if="error" class="box-bar roomy lighter">
      <p class="import-error">{{ $t('Import failed: {0}', error) }}</p>
    </div>
    <div v-if="result" class="box-bar roomy lighter">
      <p v-if="result.imported > 0" class="import-success">
        {{ $t('Imported {0} entries. Skipped {1} duplicates.', result.imported, result.skipped) }}
      </p>
      <p v-else class="import-warning">
        {{ $t('Nothing was imported: every entry was already present.') }}
      </p>
      <p class="totp-note">{{ $t('Reopen the extension popup to see the new entries.') }}</p>
    </div>
  </div>
</template>

<style lang="scss">
.import-passwords {
  h5 {
    margin: 14px 0 6px 0;
  }

  input[type='file'] {
    width: 100%;
    padding: 6px;
    box-sizing: border-box;
  }

  .import-db-line {
    margin: 0;

    i {
      margin-right: 6px;
    }
  }

  .import-db-provider {
    color: #78849a;
    margin-left: 4px;
  }

  .import-file-name {
    margin: 8px 0 0 0;
  }

  .import-mapping {
    width: 100%;
    border-collapse: collapse;
    margin: 4px 0 8px 0;

    td {
      padding: 4px 8px 4px 0;
      border-bottom: 1px solid rgba(0, 0, 0, 0.08);
      word-break: break-all;
    }
  }

  .import-mapping-field {
    white-space: nowrap;
    width: 90px;
  }

  .import-mapping-column {
    color: #55606e;
  }

  .import-count {
    margin: 4px 0 8px 0;
    font-weight: 600;
  }

  .import-preview {
    width: 100%;
    border-collapse: collapse;
    margin: 4px 0 0 0;
    font-size: 0.92em;

    th,
    td {
      padding: 4px 8px 4px 0;
      border-bottom: 1px solid rgba(0, 0, 0, 0.08);
      text-align: left;
      max-width: 160px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    td {
      word-break: break-all;
    }
  }

  .import-group-field,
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

  .import-actions {
    margin-top: 12px;
    text-align: right;
  }

  .import-primary {
    background: #4688f1;
    color: #ffffff;

    &:disabled {
      opacity: 0.6;
      cursor: default;
    }
  }

  .import-stage {
    margin: 0;
  }

  .import-error {
    color: #d93025;
    margin: 0;
    word-break: break-word;
  }

  .import-warning {
    color: #b8860b;
    margin: 0;
  }

  .import-success {
    color: #18864b;
    margin: 0;
    font-weight: 600;
  }
}
</style>
