<script>
import { isFirefox } from '@/lib/utils'

export default {
  props: {
    settings: Object
  },
  data() {
    return {
      expireTime: 15,
      clipboardExpireEnabled: true,
      autofillShortcut: true,
      inlineIconEnabled: true,
      savePromptEnabled: true,
      autoFillOnLoad: false,
      ignoreExpired: true,
      recycleBinEnabled: true,
      fillTotpEnabled: true,
      copyTotpOnAutofill: true,
      notificationsEnabled: ['expiration', 'clipboard'],
      autoLockPeriod: 1,
      /*
       * Live session-storage gauge. Chromium before 112 gives storage.session a
       * 1 MB quota, and a full quota is silent: the capture candidate is not
       * written, so a login is never offered for saving. Showing the numbers
       * here is what turns "nothing happens" into an explainable state.
       */
      sessionUsage: {
        supported: true,
        used: 0,
        quota: 0,
        parts: [],
      },
      /*
       * 待保存登录 / 候选 / 两步账号现在存 storage.local（Chrome 108 的 session
       * 只有 1 MB），所以单独算一份，不占会话配额。
       */
      localUsage: {
        parts: [],
      },
      /*
       * 内存管理日志：后台写会话镜像时记录裁剪、失败回落和恢复，这里只负责显示。
       */
      memoryLog: [],
      memoryState: null,
      autoLockOptions: [
        { value: 1, label: 'Lock after 1 minute' },
        { value: 5, label: 'Lock after 5 minutes' },
        { value: 30, label: 'Lock after 30 minutes' },
        { value: 60, label: 'Lock after 1 hour' },
        { value: 480, label: 'Lock after 8 hours' },
        { value: -1, label: 'Never lock' },
      ],
    }
  },
  watch: {
    expireTime(newval, oldval) {
      this.settings.getSetClipboardExpireInterval(parseInt(newval))
    },
    clipboardExpireEnabled(newval) {
      this.settings.getSetClipboardExpireEnabled(newval)
      // Turning the feature off must not leave a pending clear behind — neither
      // the stored deadline nor the one-shot alarm that fires it.
      if (!newval) {
        this.settings.clearForgetTimes(['clearClipboard'])
        chrome.alarms.clear('clearClipboard')
      }
    },
    fillTotpEnabled(newval) {
      this.settings.getSetFillTotpEnabled(newval)
    },
    copyTotpOnAutofill(newval) {
      this.settings.getSetCopyTotpOnAutofill(newval)
    },
    recycleBinEnabled(newval) {
      this.settings.getSetRecycleBinEnabled(newval)
    },
    notificationsEnabled(newval) {
      this.settings.getSetNotificationsEnabled(newval)
    }
  },
  mounted() {
    this.init();
    this.refreshSessionUsage();
    this.refreshMemoryLog();
    // Every mirror / queue / candidate write fires here, so the gauge follows
    // an unlock, a save prompt or a lock without polling the storage API.
    this.sessionUsageTick = setInterval(() => this.refreshSessionUsage(), 2000);
    this.onStorageChanged = (changes, area) => {
      if (area === 'session') {
        this.refreshSessionUsage();
        return;
      }
      if (area !== 'local') return;
      // 日志与镜像状态在 local；其余的 local 写入不影响会话占用。
      if (changes['memory.log'] || changes['memory.state']) this.refreshMemoryLog();
      if (changes['capture.queue'] || changes['captureCandidate'] || changes['capture.pendingUsername']) {
        this.refreshSessionUsage();
      }
    };
    try {
      chrome.storage.onChanged.addListener(this.onStorageChanged);
    } catch (e) {}
  },
  beforeDestroy() {
    if (this.sessionUsageTick) clearInterval(this.sessionUsageTick);
    try {
      chrome.storage.onChanged.removeListener(this.onStorageChanged);
    } catch (e) {}
  },
  computed: {
    sessionUsagePercent() {
      if (!this.sessionUsage.quota) return 0;
      return Math.min(100, (this.sessionUsage.used / this.sessionUsage.quota) * 100);
    },
    sessionUsageLevel() {
      if (this.sessionUsagePercent >= 85) return 'is-critical';
      if (this.sessionUsagePercent >= 60) return 'is-warning';
      return '';
    },
    // Chromium before 112 caps storage.session at 1 MB; saying so explains why
    // a large vault can run out of room that a newer browser never shows.
    isSmallQuota() {
      return this.sessionUsage.quota > 0 && this.sessionUsage.quota < 2 * 1024 * 1024;
    },
    mirrorMode() {
      return (this.memoryState && this.memoryState.mode) || '';
    },
    mirrorModeLabel() {
      switch (this.mirrorMode) {
        case 'full':
          return this.$t('Full mirror');
        case 'trimmed':
          return this.$t('Trimmed mirror');
        case 'compact':
          return this.$t('Compact mode');
        case 'failed':
          return this.$t('Mirror write failed');
        case 'empty':
          return this.$t('Mirror empty');
        default:
          return this.$t('No mirror yet');
      }
    },
    mirrorModeClass() {
      if (this.mirrorMode === 'failed') return 'is-critical';
      if (this.mirrorMode === 'trimmed' || this.mirrorMode === 'compact') return 'is-warning';
      return '';
    },
    mirrorStateText() {
      const state = this.memoryState;
      if (!state || !state.mode) return '';
      if (state.mode === 'failed') {
        return this.$t('The last session mirror write failed ({0}). Reads fall back to the local copy.', state.reason || '');
      }
      if (
        (state.mode === 'trimmed' || state.mode === 'compact') &&
        typeof state.entries === 'number' &&
        typeof state.kept === 'number'
      ) {
        return this.$t('Kept {0} of {1} entries ({2} of {3}).', state.kept, state.entries, this.formatBytes(state.bytes), this.formatBytes(state.budget));
      }
      if (state.mode === 'full' && typeof state.bytes === 'number') {
        return this.$t('Session mirror holds {0} of the {1} budget.', this.formatBytes(state.bytes), this.formatBytes(state.budget));
      }
      return '';
    },
    localUsageTotal() {
      return (this.localUsage.parts || []).reduce((sum, part) => sum + part.bytes, 0);
    },
  },
  methods: {
    formatBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1024 / 1024).toFixed(2) + ' MB';
    },
    refreshSessionUsage() {
      const session = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session) || null;
      if (!session || typeof session.getBytesInUse !== 'function') {
        this.sessionUsage.supported = false;
        return;
      }
      const quota = Number(session.QUOTA_BYTES) || 0;
      const keys = [{ key: 'secureCache.entries', label: 'Entry mirror' }];
      const readKey = (key) =>
        new Promise((resolve) => {
          try {
            session.getBytesInUse(key, (bytes) => {
              void chrome.runtime.lastError;
              resolve(Number(bytes) || 0);
            });
          } catch (e) {
            resolve(0);
          }
        });
      Promise.all([
        new Promise((resolve) => {
          try {
            session.getBytesInUse(null, (bytes) => {
              void chrome.runtime.lastError;
              resolve(Number(bytes) || 0);
            });
          } catch (e) {
            resolve(0);
          }
        }),
        ...keys.map((k) => readKey(k.key)),
      ]).then(([used, ...sizes]) => {
        const parts = keys
          .map((k, i) => ({ key: k.key, label: k.label, bytes: sizes[i] }))
          .filter((p) => p.bytes > 0);
        const named = parts.reduce((sum, p) => sum + p.bytes, 0);
        if (used > named) parts.push({ key: '__other__', label: 'Other', bytes: used - named });
        this.sessionUsage = { supported: true, used, quota, parts };
      });
      this.refreshLocalUsage();
    },
    /* 捕获记录已经搬出 session，单独统计一份，避免看起来“凭空少了”。 */
    refreshLocalUsage() {
      const local = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
      if (!local || typeof local.getBytesInUse !== 'function') return;
      const keys = [
        { key: 'capture.queue', label: 'Pending logins' },
        { key: 'captureCandidate', label: 'Login candidate' },
        { key: 'capture.pendingUsername', label: 'Typed username' },
      ];
      const readKey = (key) =>
        new Promise((resolve) => {
          try {
            local.getBytesInUse(key, (bytes) => {
              void chrome.runtime.lastError;
              resolve(Number(bytes) || 0);
            });
          } catch (e) {
            resolve(0);
          }
        });
      Promise.all(keys.map((k) => readKey(k.key))).then((sizes) => {
        const parts = keys
          .map((k, i) => ({ key: k.key, label: k.label, bytes: sizes[i] }))
          .filter((p) => p.bytes > 0);
        this.localUsage = { parts };
      });
    },
    /* 后台写的结构化日志：{ at, level, code, data[] }，按界面语言渲染。 */
    refreshMemoryLog() {
      const local = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
      if (!local || typeof local.get !== 'function') return;
      try {
        local.get(['memory.log', 'memory.state'], (items) => {
          void chrome.runtime.lastError;
          const log = (items && items['memory.log']) || [];
          this.memoryLog = Array.isArray(log) ? log.slice().reverse() : [];
          this.memoryState = (items && items['memory.state']) || null;
        });
      } catch (e) {}
    },
    clearMemoryLog() {
      try {
        chrome.storage.local.set({ 'memory.log': [] });
      } catch (e) {}
      this.memoryLog = [];
    },
    logText(entry) {
      if (!entry) return '';
      const text = this.$t(entry.code, ...(entry.data || []));
      return entry.count > 1 ? `${text} ×${entry.count}` : text;
    },
    formatLogTime(at) {
      const date = new Date(Number(at) || 0);
      if (!Number(at)) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    },
    isFirefox: isFirefox,
    saveAutoLockPeriod() {
      // Persist first, then apply it to the key that is already cached: the
      // stored value alone only takes effect on the next unlock.
      this.settings.getSetDefaultRememberPeriod(this.autoLockPeriod).then(() => {
        this.settings.rearmAutoLock(this.autoLockPeriod);
      });
    },
    saveAutofillShortcut() {
      chrome.storage.local.set({ autofillShortcut: this.autofillShortcut });
    },
    saveInlineIconEnabled() {
      this.settings.getSetInlineIconEnabled(this.inlineIconEnabled);
    },
    saveSavePromptEnabled() {
      this.settings.getSetSavePromptEnabled(this.savePromptEnabled);
    },
    saveAutoFillOnLoad() {
      this.settings.getSetAutoFillOnLoad(this.autoFillOnLoad);
    },
    saveIgnoreExpired() {
      this.settings.getSetIgnoreExpired(this.ignoreExpired);
    },
    saveRecycleBinEnabled() {
      this.settings.getSetRecycleBinEnabled(this.recycleBinEnabled);
    },
    openShortcuts() {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    },
    init() {
      this.settings.getSetDefaultRememberPeriod().then((val) => {
        // Legacy values from the old remember slider map onto the current set.
        if (val === 0 || val === undefined) val = 1;
        if (val === -2) val = -1;
        this.autoLockPeriod = val;
      });
      this.settings.getSetClipboardExpireInterval().then(val => {
        this.expireTime = val
      })
      this.settings.getSetClipboardExpireEnabled().then(val => {
        this.clipboardExpireEnabled = val
      })
      this.settings.getSetAutofillShortcut().then(val => {
        this.autofillShortcut = val
      })
      this.settings.getSetInlineIconEnabled().then(val => {
        this.inlineIconEnabled = val
      })
      this.settings.getSetSavePromptEnabled().then(val => {
        this.savePromptEnabled = val
      })
      this.settings.getSetAutoFillOnLoad().then(val => {
        this.autoFillOnLoad = val
      })
      this.settings.getSetIgnoreExpired().then(val => {
        this.ignoreExpired = val
      })
      this.settings.getSetRecycleBinEnabled().then(val => {
        this.recycleBinEnabled = val
      })
      this.settings.getSetFillTotpEnabled().then(val => {
        this.fillTotpEnabled = val
      })
      this.settings.getSetCopyTotpOnAutofill().then(val => {
        this.copyTotpOnAutofill = val
      })
      this.settings.getSetNotificationsEnabled().then(val => {
        this.notificationsEnabled = val
      })
    }
  }
}
</script>

  <template>
    <div class="advanced-settings">
    <div class="box-bar roomy">
        <h4>{{ $t('Auto lock') }}</h4>
        <p>
          {{ $t('How long the unlocked database stays available without asking for the master password again. After the timeout, the vault locks and the master password is required.') }}
        </p>
      </div>
      <div class="box-bar roomy lighter">
        <div class="expire-row">
          <span class="expire-label">{{ $t('Lock the database after') }}</span>
          <select v-model="autoLockPeriod" @change="saveAutoLockPeriod" style="display: inline-block;">
            <option v-for="opt in autoLockOptions" :key="opt.value" :value="opt.value">
              {{ $t(opt.label) }}
            </option>
          </select>
        </div>
        <p class="totp-note">
          {{ $t('Applies from the next unlock on. "Never lock" keeps the master key cached on this device until the browser profile is cleared.') }}
        </p>
      </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Clipboard Expiration Time') }}</h4>
      <p>
        {{ $t('When you copy a password, Keepass Cat clears the clipboard again after the timeout you choose.') }}
      </p>
    </div>
    <div
      class="box-bar roomy lighter clipboard-expire-controls"
      :class="{ 'is-disabled': !clipboardExpireEnabled }"
    >
      <div class="switch">
        <label>
          <input
            v-model="clipboardExpireEnabled"
            type="checkbox"
            :aria-label="$t('Clipboard Expiration Time')"
          >
          <span class="lever" />
          <span class="switch-text">{{ $t('Enable clipboard expiration clearing') }}</span>
        </label>
      </div>
      <div class="expire-row">
        <span class="expire-label">{{ $t('Expiration time') }}</span>
        <select
          v-model="expireTime"
          :disabled="!clipboardExpireEnabled"
          style="display: inline-block;"
        >
        <option value="15">
          {{ $t('15 seconds') }}
        </option>
        <option value="30">
          {{ $t('30 seconds') }}
        </option>
        <option value="60">
          {{ $t('1 minute') }}
        </option>
        <option value="180">
          {{ $t('3 minutes') }}
        </option>
        <option value="300">
          {{ $t('5 minutes') }}
        </option>
        <option value="600">
          {{ $t('10 minutes') }}
        </option>
        </select>
      </div>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('In-page fill icon') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="inlineIconEnabled"
            type="checkbox"
            @change="saveInlineIconEnabled"
          >
          <span class="lever" />
          {{ $t('Show the fill icon on login fields') }}
        </label>
      </div>
      <p class="totp-note">
        {{ $t('Adds a small key button to the username field of login forms, so an entry can be filled without opening the extension.') }}
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Save login prompt') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="savePromptEnabled"
            type="checkbox"
            @change="saveSavePromptEnabled"
          >
          <span class="lever" />
          {{ $t('Prompt to save the password after a successful login') }}
        </label>
      </div>
      <p class="totp-note">
        {{
          $t(
            'When a webpage login succeeds, a confirmation dialog shows the URL, username, password and group, all editable. Confirm saves it into the database, Cancel drops it, and closing the dialog leaves it in the extension popup for later. Nothing is written until you confirm.'
          )
        }}
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Auto-fill on page load') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="autoFillOnLoad"
            type="checkbox"
            @change="saveAutoFillOnLoad"
          >
          <span class="lever" />
          {{ $t('Fill when exactly one entry matches') }}
        </label>
      </div>
      <p class="totp-note">
        {{ $t('A login page is filled as soon as it finishes loading, but only when one entry matches and the fields are still empty. Pages that match several entries are left alone.') }}
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Entry matching') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="ignoreExpired"
            type="checkbox"
            @change="saveIgnoreExpired"
          >
          <span class="lever" />
          {{ $t('Ignore expired entries') }}
        </label>
      </div>
      <p class="totp-note">
        {{ $t('Expired entries are never matched to a page and are never autofilled. They stay in the database, struck through and marked as expired, and remain editable.') }}
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Recycle Bin') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="recycleBinEnabled"
            type="checkbox"
            @change="saveRecycleBinEnabled"
          >
          <span class="lever" />
          {{ $t('Move deleted items to the recycle bin') }}
        </label>
      </div>
      <p class="totp-note">
        {{ $t('Deleted entries and groups go into the recycle bin inside the database file, where they can be restored. Switch this off to delete permanently. The bin row appears under a collapsed group.') }}
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Autofill Shortcut') }}</h4>
    </div>
    <div class="box-bar roomy lighter">
      <div class="switch">
        <label>
          <input
            v-model="autofillShortcut"
            type="checkbox"
            @change="saveAutofillShortcut"
          >
          <span class="lever" />
          {{ $t('Autofill Shortcut') }}
        </label>
      </div>
      <p class="totp-note">
        {{ $t('Default shortcut:') }} Ctrl + Shift + Space
      </p>
      <p class="shortcut-hint">
        <template v-if="isFirefox()">
          {{ $t('Customize shortcuts in Firefox: toolbar menu (top-right) → Add-ons and themes → gear icon (top-right) → Manage Extension Shortcuts.') }}
        </template>
        <template v-else>
          <a href="#" @click.prevent="openShortcuts">{{ $t('Open Chrome shortcut settings') }}</a>
        </template>
      </p>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('OTP Automation') }}</h4>
      <p>{{ $t('Choose how Keepass Cat automates one-time passwords (OTP).') }}</p>
    </div>
    <div class="box-bar roomy lighter">
      <div>
        <p class="totp-note">
          {{ $t('Copies the code and also fills it into the focused input field on the current page when you click the OTP button.') }}
        </p>
        <div class="switch">
          <label>
            <input
              v-model="fillTotpEnabled"
              type="checkbox"
            >
            <span class="lever" />
            {{ $t('Fill OTP at cursor') }}
          </label>
        </div>
        <p class="totp-note">
          {{ $t('Copies the code to the clipboard whenever you autofill an entry that has an OTP.') }}
        </p>
        <div class="switch">
          <label>
            <input
              v-model="copyTotpOnAutofill"
              type="checkbox"
            >
            <span class="lever" />
            {{ $t('Copy OTP on autofill') }}
          </label>
        </div>
      </div>
    </div>

    <div class="box-bar roomy">
      <h4>{{ $t('Notification') }}</h4>
      <p>{{ $t('Choose which type of notification do you want to receive from Keepass Cat.') }}</p>
    </div>
    <div class="box-bar roomy lighter">
      <div>
        <div class="switch">
          <label>
            <input
              v-model="notificationsEnabled"
              type="checkbox"
              value="expiration"
            >
            <span class="lever" />
            {{ $t('Password expiration') }}
          </label>
        </div>
        <div class="switch">
          <label>
            <input
              v-model="notificationsEnabled"
              type="checkbox"
              value="clipboard"
            >
            <span class="lever" />
            {{ $t('Clipboard events') }}
          </label>
        </div>
      </div>
    </div>
    <div class="box-bar roomy">
      <h4>{{ $t('Storage usage') }}</h4>
      <p>
        {{
          $t(
            'Space used by the unlocked entry mirror and pending logins. The mirror shares the session quota; pending logins live in local storage.'
          )
        }}
      </p>
    </div>
    <div class="box-bar roomy lighter storage-usage">
      <p v-if="!sessionUsage.supported" class="totp-note">
        {{ $t('This browser does not report session storage usage.') }}
      </p>
      <template v-else>
        <div class="usage-head">
          <span class="usage-value">
            {{ formatBytes(sessionUsage.used) }}
            <template v-if="sessionUsage.quota">
              / {{ formatBytes(sessionUsage.quota) }}
            </template>
          </span>
          <span class="usage-percent" :class="sessionUsageLevel">
            {{ sessionUsagePercent.toFixed(1) }}%
          </span>
        </div>
        <div class="usage-bar">
          <span
            class="usage-fill"
            :class="sessionUsageLevel"
            :style="{ width: sessionUsagePercent + '%' }"
          />
        </div>
        <ul class="usage-parts">
          <li v-for="part in sessionUsage.parts" :key="part.key">
            <span class="usage-part-label">{{ $t(part.label) }}</span>
            <span class="usage-part-bytes">{{ formatBytes(part.bytes) }}</span>
          </li>
        </ul>
        <p v-if="isSmallQuota" class="totp-note usage-warning">
          {{
            $t(
              'This browser gives session storage only 1 MB (Chromium before 112). When it is full, a login is no longer offered for saving — lock the vault or restart the browser to free it.'
            )
          }}
        </p>
        <p v-else-if="sessionUsagePercent >= 85" class="totp-note usage-warning">
          {{ $t('Session storage is nearly full, so saving a login can stop working.') }}
        </p>
        <p v-if="localUsageTotal > 0" class="totp-note usage-local">
          {{
            $t('Pending logins and login candidates are kept in local storage ({0}), so they no longer compete for this quota.', formatBytes(localUsageTotal))
          }}
        </p>
        <button type="button" class="usage-refresh" @click="refreshSessionUsage">
          {{ $t('Refresh') }}
        </button>
      </template>
    </div>

    <div class="box-bar roomy lighter mirror-log">
      <div class="mirror-log-head">
        <h4>{{ $t('Memory management log') }}</h4>
        <span class="mirror-mode" :class="mirrorModeClass">{{ mirrorModeLabel }}</span>
      </div>
      <p v-if="mirrorStateText" class="totp-note mirror-state">{{ mirrorStateText }}</p>
      <p class="totp-note">
        {{
          $t(
            'Before writing the unlocked entry mirror, the background trims it to fit the session quota: unreachable, expired and password-less entries go first, then the least recently used ones. Every decision is listed here.'
          )
        }}
      </p>
      <ul v-if="memoryLog.length" class="mirror-log-list">
        <li v-for="(entry, index) in memoryLog" :key="entry.at + '-' + index" :class="'is-' + entry.level">
          <span class="mirror-log-time">{{ formatLogTime(entry.at) }}</span>
          <span class="mirror-log-text">{{ logText(entry) }}</span>
        </li>
      </ul>
      <p v-else class="totp-note">
        {{ $t('No memory events recorded yet.') }}
      </p>
      <div class="mirror-log-actions">
        <button type="button" class="usage-refresh" @click="refreshMemoryLog">
          {{ $t('Refresh') }}
        </button>
        <button v-if="memoryLog.length" type="button" class="usage-refresh" @click="clearMemoryLog">
          {{ $t('Clear log') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style lang="scss">
// Materialize's h4 is 2.28rem (about 36px), which in a settings page reads as a
// page title rather than a section label. 20px puts it just above the body text
// without competing with the nav bar.
.advanced-settings h4 {
  font-size: 20px;
  line-height: 1.35;
  margin: 0 0 6px;
}

// The switch labels are the option names, not headings: one step down from the
// section title keeps the hierarchy readable (body text is 14px).
.advanced-settings .switch label {
  font-size: 14px;
}

// The interval label sits in the same row as a switch and is the same level of
// information, so it drops to that size too instead of inheriting .box-bar's 18px.
.advanced-settings .expire-label {
  font-size: 14px;
}

// The shortcut hint sits directly under the switch it explains.
.shortcut-hint {
  margin: 8px 0 0;
}

// The interval picker is meaningless while the feature is switched off.
.clipboard-expire-controls {
  transition: opacity 0.15s ease;

  // The master switch sits on its own line, directly above the interval picker.
  .switch {
    display: block;
    margin: 0 0 8px;
  }

  .switch-text {
    vertical-align: middle;
  }

  .expire-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .expire-label {
    flex-shrink: 0;
  }

  &.is-disabled {
    opacity: 0.5;

    select {
      pointer-events: none;
    }
  }
}

h4 {
	font-size: 24px;
}

.totp-note {
	margin: 0 0 4px;
	padding-left: 16px;
	font-size: 12px;
	line-height: 1.5;
	color: var(--keepass-cat-text-muted);
}

.switch + .totp-note {
	margin-top: 16px;
}

/* Session storage gauge: a number plus a bar, so "how full" is readable at a
   glance and the exact bytes are still there for a bug report. */
.storage-usage {
  .usage-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    font-size: 14px;
  }

  .usage-value {
    font-variant-numeric: tabular-nums;
  }

  .usage-percent {
    font-variant-numeric: tabular-nums;
    color: var(--keepass-cat-text-muted);

    &.is-warning {
      color: var(--keepass-cat-keyfile-active, #b8860b);
    }

    &.is-critical {
      color: var(--keepass-cat-red, #e74c3c);
    }
  }

  .usage-bar {
    height: 6px;
    margin: 8px 0;
    border-radius: 3px;
    background: var(--keepass-cat-border, #e7e8ea);
    overflow: hidden;
  }

  /* Opacity on the track would fade the fill too, so the two layers keep their
     own colours. */
  .usage-fill {
    display: block;
    height: 6px;
    border-radius: 3px;
    background: var(--keepass-cat-green, #4caf50);
    transition: width 0.2s ease;

    &.is-warning {
      background: var(--keepass-cat-warn-yellow, #f8dd6b);
    }

    &.is-critical {
      background: var(--keepass-cat-red, #e74c3c);
    }
  }

  .usage-parts {
    margin: 8px 0 0;
    padding: 0;
    list-style: none;
    font-size: 12px;
    line-height: 1.7;
    color: var(--keepass-cat-text-muted);

    li {
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }

    .usage-part-bytes {
      font-variant-numeric: tabular-nums;
    }
  }

  .usage-warning {
    margin-top: 8px;
    padding-left: 0;
    color: var(--keepass-cat-keyfile-active, #b8860b);
  }

  .usage-refresh {
    margin-top: 10px;
    padding: 4px 12px;
    border: 1px solid var(--keepass-cat-border, #ccc);
    border-radius: 3px;
    background: transparent;
    font-size: 12px;
    cursor: pointer;
  }

  .usage-local {
    margin-top: 6px;
    color: var(--keepass-cat-text-muted);
  }
}

/* 内存管理日志：和时间轴一样的读法，时间在前、原因在后。 */
.mirror-log {
  .mirror-log-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }

  .mirror-mode {
    flex: none;
    padding: 1px 8px;
    border: 1px solid var(--keepass-cat-border, #ccc);
    border-radius: 10px;
    font-size: 11px;
    line-height: 18px;
    white-space: nowrap;
    color: var(--keepass-cat-text-muted);

    &.is-warning {
      border-color: var(--keepass-cat-keyfile-active, #b8860b);
      color: var(--keepass-cat-keyfile-active, #b8860b);
    }

    &.is-critical {
      border-color: var(--keepass-cat-red, #e74c3c);
      color: var(--keepass-cat-red, #e74c3c);
    }
  }

  .mirror-state {
    margin-top: 6px;
    font-variant-numeric: tabular-nums;
  }

  .mirror-log-list {
    max-height: 210px;
    margin: 10px 0 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
    font-size: 12px;
    line-height: 1.6;

    li {
      display: flex;
      gap: 8px;
      padding: 3px 0;
      border-top: 1px solid var(--keepass-cat-border, #e7e8ea);
      color: var(--keepass-cat-text-muted);

      &:first-child {
        border-top: 0;
      }
    }

    .mirror-log-time {
      flex: none;
      font-variant-numeric: tabular-nums;
      opacity: 0.8;
    }

    .mirror-log-text {
      flex: 1;
      word-break: break-word;
    }

    li.is-warn .mirror-log-text {
      color: var(--keepass-cat-keyfile-active, #b8860b);
    }

    li.is-error .mirror-log-text {
      color: var(--keepass-cat-red, #e74c3c);
    }
  }

  .mirror-log-actions {
    display: flex;
    gap: 8px;
  }
}

</style>
