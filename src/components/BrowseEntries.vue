<script>
import { Otp, entryHasTotp } from '@/lib/otp.js';
import EntryRow from '@/components/EntryRow.vue';

// Going into the entry editor swaps the whole screen (the popup router unmounts
// this view), so the expanded groups and the list's scroll offset would reset on
// every "back". Keeping them outside the component makes the return trip restore
// exactly what the user was looking at; the popup is a single page, so this lives
// for one popup session and is naturally forgotten when it closes.
let browseViewState = null;

export default {
  components: {
    EntryRow,
  },
  props: {
    unlockedState: Object,
    keepassService: Object,
  },
  data() {
    return {
      searchTerm: '',
      expandedGroups: {},
      // Groups the user opened or closed by hand; the automatic expansion rules
      // leave those alone.
      userToggledGroups: {},
      savedExpandedGroups: null,
      renamingGroup: null,
      renameInput: '',
      showNewGroup: false,
      newGroupName: '',
      // Key of the group whose sub-group form is open; null when the form is closed.
      newGroupParentKey: null,
      // That group's UUID, which the service creates the sub-group in.
      newGroupParentUuid: null,
      busy: false,
      message: '',
      entriesVersion: 0,
      // entry.id -> seconds left on its OTP code, refreshed by the shared ticker.
      otpCountdowns: {},
      // Where the group list should scroll back to after returning from an entry,
      // and whether that has already been applied (it is retried once the groups
      // have rendered, or when the entry cache arrives late).
      restoreScrollTop: 0,
      scrollRestored: false,
      // The file's recycle bin. Its row shows under a *collapsed* parent, the
      // opposite of ordinary sub-groups, so it stays out of the way while browsing.
      recycleBin: null,
      recycleBinOpen: false,
      recycleBinLoading: false,
      recycleBinContents: { groups: [], entries: [] },
      // Deleted groups can be opened to look inside; the rows are read-only there.
      binGroupOpen: {},
      binGroupRows: {},
    };
  },
  created() {
    // entry.id -> OTP period (seconds). Deliberately plain/non-reactive: it is
    // resolved lazily on the first sight of each entry and never changes after.
    this.otpPeriods = {};
    if (browseViewState) {
      this.expandedGroups = { ...browseViewState.expandedGroups };
      this.userToggledGroups = browseViewState.userToggledGroups
        ? { ...browseViewState.userToggledGroups }
        : {};
      // The expansion map from before the search matters too: clearing the
      // restored search afterwards should go back to the user's own layout, not
      // to whatever the search auto-expanded.
      this.savedExpandedGroups = browseViewState.savedExpandedGroups
        ? { ...browseViewState.savedExpandedGroups }
        : null;
      this.searchTerm = browseViewState.searchTerm || '';
      this.restoreScrollTop = browseViewState.scrollTop || 0;
    }
  },
  watch: {
    // The group list is a computed over the cached entries plus the service, so it can
    // arrive *after* mount when the popup opens with an empty cache. Expanding in
    // mounted() alone then ran against an empty list and never fired again.
    groups(list) {
      this.expandLoneGroups();
      this.$nextTick(this.restoreGroupScroll);
    },
    searchTerm(val) {
      if (val.length > 0) {
        // Save current expansion state before modifying
        if (this.savedExpandedGroups === null) {
          this.savedExpandedGroups = { ...this.expandedGroups };
        }
        this.autoExpandGroups();
      } else {
        // Restore saved expansion state when search is cleared
        if (this.savedExpandedGroups !== null) {
          this.expandedGroups = this.savedExpandedGroups;
          this.savedExpandedGroups = null;
        }
      }
    },
  },
  mounted() {
    this.$nextTick(() => {
      this.expandLoneGroups();
      this.restoreGroupScroll();
    });
    this.loadRecycleBin();
    // One ticker for the whole list, not one per row: the browse view can hold
    // hundreds of entries, so per-row intervals (as in the match list) would be
    // far too costly here.
    this.tickOtp();
    this.otpTicker = setInterval(() => this.tickOtp(), 1000);
  },
  beforeUnmount() {
    clearInterval(this.otpTicker);
    // Runs while the DOM is still in place, so this is the last honest scroll
    // offset before the router removes the browse screen.
    const list = this.$refs.scrollArea;
    browseViewState = {
      expandedGroups: { ...this.expandedGroups },
      userToggledGroups: { ...this.userToggledGroups },
      savedExpandedGroups: this.savedExpandedGroups ? { ...this.savedExpandedGroups } : null,
      searchTerm: this.searchTerm,
      scrollTop: list ? list.scrollTop : 0,
    };
  },
  computed: {
    allEntries() {
      this.entriesVersion; // reactive dependency — bump after cache updates
      return this.unlockedState.cacheGet('allEntries') || [];
    },
    groups() {
      this.entriesVersion;
      // Key by UUID so same-named groups stay distinct. Legacy cached entries
      // (no groupUuid) and legacy group caches (uuid: null) fall back to names.
      const byUuid = {};
      const byName = {};
      const addGroup = function(uuid, name, parentUuid, path) {
        name = name || '';
        path = path || name;
        if (uuid) {
          if (!byUuid[uuid]) {
            byUuid[uuid] = { uuid: uuid, name: name, parentUuid: parentUuid || null, path: path };
          } else if (!byUuid[uuid].name && name) {
            byUuid[uuid].name = name;
            if (!byUuid[uuid].path) byUuid[uuid].path = path;
          }
        } else if (name && !byName[name]) {
          byName[name] = { uuid: null, name: name, parentUuid: parentUuid || null, path: path };
        }
      };
      (this.keepassService.getGroups() || []).forEach(function(g) {
        addGroup(g.uuid || null, g.name, g.parentUuid, g.path);
      });
      this.allEntries.forEach(function(e) {
        if (e.groupUuid) {
          // A group the cached group list does not know about (stale cache).
          addGroup(e.groupUuid, e.groupName, null, e.groupPath);
        } else if (e.groupName) {
          addGroup(null, e.groupName, null, e.groupPath);
        }
      });
      // Drop a legacy name-only row when a UUID row has the same name/path:
      // its entries are still shown by the UUID row (see getGroupEntries).
      const uuidNames = {};
      const uuidPaths = {};
      Object.keys(byUuid).forEach(function(uuid) {
        const g = byUuid[uuid];
        if (g.name) uuidNames[g.name] = true;
        if (g.path) uuidPaths[g.path] = true;
      });
      let result = Object.keys(byUuid).map(function(uuid) { return byUuid[uuid]; });
      Object.keys(byName).forEach(function(name) {
        const g = byName[name];
        if (!uuidNames[g.name] && !uuidPaths[g.path]) result.push(g);
      });
      result.sort(function(a, b) {
        return (a.path || a.name || '').localeCompare(b.path || b.name || '');
      });
      return result;
    },
    // The tree, flattened into the rows the template renders. Flattening (rather
    // than a recursive component) keeps the list a single v-for and means only the
    // visible rows are built, which matters for a database with many groups.
    //
    // Sub-groups come first and the group's own entries after them, the order
    // KeePass shows. Depth is capped for indentation only, so a very deep tree
    // stops walking off the right edge.
    groupRows() {
      this.entriesVersion;
      const keyOf = (group) => this.groupKey(group);
      const byUuid = {};
      this.groups.forEach((group) => {
        if (group.uuid) byUuid[group.uuid] = keyOf(group);
      });
      // Children keyed by their parent's key; '' holds the roots (a group whose
      // parent is not in the list - the skipped Root group - is a root too).
      const children = {};
      this.groups.forEach((group) => {
        const parentKey = (group.parentUuid && byUuid[group.parentUuid]) || '';
        if (!children[parentKey]) children[parentKey] = [];
        children[parentKey].push(group);
      });

      const rows = [];
      const walk = (parentKey, depth) => {
        const list = (children[parentKey] || []).slice().sort((a, b) => {
          return String(a.name || a.path || '').localeCompare(String(b.name || b.path || ''));
        });
        list.forEach((group) => {
          const key = keyOf(group);
          const subGroups = children[key] || [];
          const expanded = !!this.expandedGroups[key];
          const entries = this.getGroupEntries(group);
          rows.push({
            type: 'group',
            key: key,
            group: group,
            depth: depth,
            expanded: expanded,
            hasChildren: subGroups.length > 0,
            count: entries.length,
            // Always the name: nesting is shown by indentation all the way down.
            label: group.name || group.path || '',
            // The top level must keep at least one group; deeper rows are always
            // deletable because their parent survives.
            canDelete: !(depth === 0 && this.rootGroups.length <= 1),
          });
          // The recycle bin hangs under its parent group, but the opposite way round
          // from real sub-groups: it appears while that group is collapsed, so it
          // never crowds the tree while you are browsing the live groups.
          //
          // A search never looks inside the bin (deleted entries are not searchable),
          // so the row is hidden outright while a term is in the box - otherwise it
          // would sit there showing a count that has nothing to do with the search.
          if (!expanded && this.binParentKey === key && !this.searchActive) {
            rows.push({ type: 'recycle-bin', depth: depth + 1 });
            if (this.recycleBinOpen) {
              const binDepth = depth + 2;
              this.recycleBinContents.groups.forEach((binGroup) => {
                const open = !!this.binGroupOpen[binGroup.uuid];
                rows.push({
                  type: 'bin-group',
                  group: binGroup,
                  depth: binDepth,
                  canRestore: true,
                  expandable: true,
                  open: open,
                });
                if (!open) return;
                (this.binGroupRows[binGroup.uuid] || []).forEach((item) => {
                  const isGroup = item.type === 'group';
                  rows.push({
                    type: isGroup ? 'bin-group' : 'bin-entry',
                    group: isGroup ? item : null,
                    entry: isGroup ? null : item,
                    // A group sits one step in from the deleted group above it; an
                    // entry lines up with that group's name, exactly as in the live
                    // tree.
                    depth: binDepth + (isGroup ? 1 : 0) + item.depth,
                    // Entries keep their own restore / delete; a nested group is
                    // restored through the group that was deleted.
                    canRestore: !isGroup,
                    expandable: false,
                    open: false,
                  });
                });
              });
              this.recycleBinContents.entries.forEach((binEntry) => {
                rows.push({
                  type: 'bin-entry',
                  entry: binEntry,
                  // An entry lines up with the bin row's own name, the way entries
                  // line up with the group that holds them in the live tree.
                  depth: binDepth - 1,
                  canRestore: true,
                });
              });
            }
          }
          if (!expanded) return;
          // The sub-group form sits inside the group it will create in.
          if (this.showNewGroup && this.newGroupParentKey === key) {
            rows.push({ type: 'new-group', depth: depth + 1 });
          }
          walk(key, depth + 1);
          entries.forEach((entry) => {
            // Same depth as the group: an entry sits at its group's name column,
            // one step in from the sub-groups below it.
            rows.push({ type: 'entry', entry: entry, depth: depth });
          });
        });
      };
      walk('', 0);
      return rows;
    },
    // A search hides the recycle bin row: the bin is not searchable, so showing it
    // during a search says nothing about the term.
    searchActive() {
      return (this.searchTerm || '').trim().length > 0;
    },
    // No live entry matches the term, so the list is empty except for the groups
    // themselves. The bin never counts here, by design.
    searchEmpty() {
      if (!this.searchActive) return false;
      const term = this.searchTerm.trim().toLocaleLowerCase();
      return !(this.allEntries || []).some((entry) => {
        return (entry.filterKey || '').indexOf(term) > -1;
      });
    },
    // How wide the row area has to be. Up to five levels a name still fits in the
    // popup, so the list stays at its own width; deeper than that the rows are laid
    // out wider than the viewport and the list scrolls sideways, which is what gives
    // the deepest names room instead of squeezing them.
    treeWidth() {
      let maxDepth = 0;
      this.groupRows.forEach((row) => {
        if (row.depth > maxDepth) maxDepth = row.depth;
      });
      if (maxDepth <= 5) return '100%';
      // The deepest name column plus room for the name itself.
      return 58 + maxDepth * 14 + 260 + 'px';
    },
    // Top-level groups: the database's own Root is skipped by the service, so these
    // are Root's children. At least one of them has to survive: with none left the
    // tree is empty and there is no row carrying the new-group button.
    rootGroups() {
      const byUuid = {};
      this.groups.forEach((group) => {
        if (group.uuid) byUuid[group.uuid] = true;
      });
      return this.groups.filter((group) => !(group.parentUuid && byUuid[group.parentUuid]));
    },
    // Key of the group the recycle bin row hangs under. The bin's parent group is
    // the database's root group, which only gets a row when it holds entries of its
    // own - so when every entry lives in sub-groups, fall back to the first
    // top-level group instead of hiding the bin from the view entirely. Null hides
    // the row only when the switch is off or the file has no bin.
    binParentKey() {
      const bin = this.recycleBin;
      if (!bin || !bin.enabled || !bin.exists) return null;
      const keys = {};
      this.groups.forEach((group) => {
        keys[this.groupKey(group)] = true;
      });
      if (bin.parentUuid && keys[bin.parentUuid]) return bin.parentUuid;
      const first = this.rootGroups[0];
      return first ? this.groupKey(first) : null;
    },
    // Items inside the bin, for the row's count.
    binItemCount() {
      const bin = this.recycleBin;
      return bin ? bin.entryCount + bin.groupCount : 0;
    },
  },
  methods: {
    // Left edge of a row that carries its own caret. Indentation is unlimited: a
    // deep tree widens the list instead of stopping, and the list scrolls sideways.
    indentFor(depth) {
      return 16 + depth * 14 + 'px';
    },
    // An entry row keeps its full-width background and only its text moves in, so
    // this replaces EntryRow's own left padding outright: the caret, folder and
    // gaps (42px) plus the viewport padding put the text under the group's name.
    indentEntryFor(depth) {
      // 54, not 58: the caret slot, gap, icon (fa-fw = 1.2857em at the header's
      // font size) and gap add up to 38px in the real layout, so a name starts at
      // 16 + 38 + depth*14. Measured in the built popup; 58 left every entry 4px
      // to the right of the name above it.
      return 54 + depth * 14 + 'px';
    },
    // Stable expansion/rename key. UUID when available, name for legacy rows.
    groupKey(group) {
      return (group && (group.uuid || group.name)) || '';
    },
    // True when removing this group would leave the database with no top-level group.
    isLastRootGroup(group) {
      if (!group || this.rootGroups.length !== 1) return false;
      return this.groupKey(this.rootGroups[0]) === this.groupKey(group);
    },
    // The trash icon on a protected row explains itself instead of deleting.
    deleteGroupRow(row) {
      if (!row.canDelete) {
        this.message = this.$t('The last top-level group cannot be deleted.');
        setTimeout(() => this.message = '', 1800);
        return;
      }
      this.confirmDeleteGroup(row.group);
    },
    toggleGroup(group) {
      const key = this.groupKey(group);
      // Remembered so the automatic rules below (lone levels, arriving data) never
      // reopen a group the user closed on purpose.
      this.$set(this.userToggledGroups, key, true);
      this.$set(this.expandedGroups, key, !this.expandedGroups[key]);
    },
    // Expand a level that holds nothing but one group: a lone child is never
    // ambiguous, so the user should not have to open a chain of single-item levels
    // by hand. A level that also holds the parent's own entries is left alone - it
    // already shows something, and opening it would dump that group's rows on top
    // of them. Idempotent and only ever turns expansion on, so it is safe to call
    // whenever the list changes.
    expandLoneGroups() {
      const keyOf = (group) => this.groupKey(group);
      const byUuid = {};
      this.groups.forEach((group) => {
        if (group.uuid) byUuid[group.uuid] = keyOf(group);
      });
      const children = {};
      this.groups.forEach((group) => {
        const parentKey = (group.parentUuid && byUuid[group.parentUuid]) || '';
        if (!children[parentKey]) children[parentKey] = [];
        children[parentKey].push(group);
      });
      const expandKey = (key) => {
        // A group the user opened or closed by hand keeps that state: without this
        // every list refresh (a delete, a restore) reopened the collapsed root and
        // hid the recycle bin row again.
        if (!key || this.userToggledGroups[key]) return;
        if (!this.expandedGroups[key]) this.$set(this.expandedGroups, key, true);
      };
      // The root level counts as a level too (entries always belong to a group, so
      // a lone root group is the whole of that level).
      if ((children[''] || []).length === 1) expandKey(keyOf(children[''][0]));
      this.groups.forEach((group) => {
        const kids = children[keyOf(group)] || [];
        if (kids.length !== 1) return;
        if (this.getGroupEntries(group).length > 0) return;
        expandKey(keyOf(kids[0]));
      });
    },
    // Put the group list back where it was before the entry editor opened. The
    // container only has its full height after the groups render, so this runs
    // after nextTick and is retried if the entry cache lands later.
    restoreGroupScroll() {
      if (this.scrollRestored || !this.restoreScrollTop) return;
      const list = this.$refs.scrollArea;
      if (!list) return;
      list.scrollTop = this.restoreScrollTop;
      if (list.scrollTop > 0) this.scrollRestored = true;
    },
    // Searching shows only the groups that contain a match, and everything above
    // them: a match inside a sub-group is still invisible while its parent (the
    // top-level group in particular) is collapsed, which is what the user had to
    // open by hand.
    autoExpandGroups() {
      const keyOf = (group) => this.groupKey(group);
      const byUuid = {};
      this.groups.forEach((group) => {
        if (group.uuid) byUuid[group.uuid] = group;
      });
      const matchedKeys = [];
      this.groups.forEach((group) => {
        const hasMatches = this.getGroupEntries(group).length > 0;
        this.$set(this.expandedGroups, keyOf(group), hasMatches);
        if (hasMatches) matchedKeys.push(keyOf(group));
      });
      matchedKeys.forEach((key) => {
        let group = this.groups.filter((g) => keyOf(g) === key)[0];
        while (group) {
          this.$set(this.expandedGroups, keyOf(group), true);
          group = group.parentUuid ? byUuid[group.parentUuid] : null;
        }
      });
    },
    // Entries belonging to a UUID group, with a name path fallback for entries
    // restored from an older cache that predates groupUuid.
    getGroupEntries(group) {
      let uuid = null;
      let name = null;
      let path = null;
      if (group && typeof group === 'object') {
        uuid = group.uuid || null;
        name = group.name || null;
        path = group.path || name;
      } else if (group) {
        // Backwards-compatible call with a bare uuid or name. Resolve a known
        // UUID to its group so entries are matched by identity, not label.
        const known = this.groups.filter(function(g) { return g.uuid === group; })[0];
        if (known) {
          uuid = known.uuid;
          name = known.name;
          path = known.path || known.name;
        } else {
          name = group;
          path = group;
        }
      }
      let result = this.allEntries.filter(e => {
        if (uuid && e.groupUuid) return e.groupUuid === uuid;
        if (e.groupUuid) return false;
        // Legacy entry: only the first matching UUID group owns it, so it is
        // never duplicated across same-named groups.
        if (uuid) return this.legacyGroupUuid(e) === uuid;
        if (path && e.groupPath) return e.groupPath === path;
        return e.groupName === name;
      });
      if (this.searchTerm.length > 0) {
        let term = this.searchTerm.toLowerCase();
        result = result.filter(e => (e.filterKey || '').indexOf(term) > -1);
      }
      return result;
    },
    // Resolve the UUID a legacy (uuid-less) entry belongs to, by path then name.
    legacyGroupUuid(entry) {
      let byName = null;
      for (const g of this.groups) {
        if (!g.uuid) continue;
        if (entry.groupPath && g.path === entry.groupPath) return g.uuid;
        if (!entry.groupPath && entry.groupName && g.name === entry.groupName) {
          if (!byName) byName = g.uuid;
        }
      }
      if (byName) return byName;
      for (const g of this.groups) {
        if (g.uuid && entry.groupName && g.name === entry.groupName) return g.uuid;
      }
      return null;
    },
    // Resolve an entry's OTP period once, then reuse it. Never decrypt on a tick.
    totpPeriod(entry) {
      const cached = this.otpPeriods[entry.id];
      if (cached !== undefined) return cached;
      let period = 30;
      try {
        let url = this.unlockedState.getDecryptedAttribute(entry, 'otp');
        period = Otp.parseUrl(url).period || 30;
      } catch (e) {}
      this.otpPeriods[entry.id] = period;
      return period;
    },
    tickOtp() {
      const now = Date.now();
      this.allEntries.forEach(entry => {
        if (!entryHasTotp(entry)) return;
        const ms = this.totpPeriod(entry) * 1000;
        const left = Math.ceil((ms - (now % ms)) / 1000);
        if (this.otpCountdowns[entry.id] !== left) {
          this.$set(this.otpCountdowns, entry.id, left);
        }
      });
    },
    newEntry() {
      var title = this.unlockedState.title || '';
      var url = this.unlockedState.fullUrl || this.unlockedState.url || '';
      // Drop both the query string and the URL fragment: neither belongs in a
      // saved entry URL (`#...` alone would otherwise slip through).
      url = url.split(/[?#]/)[0];
      var params = 'title=' + encodeURIComponent(title) + '&url=' + encodeURIComponent(url);
      this.$router.route('/entry-edit/new?' + params);
    },
    // --- Group management ---
    startRename(group) {
      this.renamingGroup = this.groupKey(group);
      this.renameInput = group.name;
      this.$nextTick(() => {
        // The name input lives inside the row list, so the ref is an array.
        const el = this.$refs.renameInput;
        const input = Array.isArray(el) ? el[0] : el;
        if (input && input.focus) input.focus();
      });
    },
    async confirmRename(group) {
      let newName = this.renameInput.trim();
      if (!newName || newName === group.name) { this.renamingGroup = null; return; }
      this.busy = true;
      this.message = this.$t('Renaming...');
      try {
        // UUID first; legacy name-only rows still fall back to the name.
        let buf = await this.keepassService.renameGroup(group.uuid || group.name, newName);
        await this.keepassService.uploadDatabase(buf);
        let fresh = await this.keepassService.reparseLocal();
        this.unlockedState.cacheSet('allEntries', fresh);
        if (this.$parent?.secureCache) {
          this.$parent.secureCache.saveEntries(fresh);
          this.$parent.secureCache.saveEntries(fresh, 'local');
        }
        this.entriesVersion++;
        this.renamingGroup = null;
        this.message = this.$t('Renamed.');
        setTimeout(() => this.message = '', 1500);
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
      }
      this.busy = false;
    },
    cancelRename() {
      this.renamingGroup = null;
    },
    async confirmDeleteGroup(group) {
      // The database needs at least one top-level group: with none left the tree is
      // empty and there is no row to hang the new-group button on.
      if (this.isLastRootGroup(group)) {
        this.message = this.$t('The last top-level group cannot be deleted.');
        setTimeout(() => this.message = '', 1800);
        return;
      }
      const toBin = !!(this.recycleBin && this.recycleBin.enabled);
      let count = this.getGroupEntries(group).length;
      let label = group.path || group.name;
      let msg;
      if (count > 0) {
        msg = toBin
          ? this.$t('Move group "{0}" and its {1} entries to the recycle bin?', label, count)
          : this.$t('Delete group "{0}" and all {1} entries permanently?', label, count);
      } else {
        msg = toBin
          ? this.$t('Move the empty group "{0}" to the recycle bin?', label)
          : this.$t('Delete the empty group "{0}" permanently?', label);
      }
      if (!confirm(msg)) return;
      this.busy = true;
      this.message = this.$t('Deleting...');
      try {
        let buf = await this.keepassService.deleteGroup(group.uuid || group.name);
        await this.keepassService.uploadDatabase(buf);
        let fresh = await this.keepassService.reparseLocal();
        this.unlockedState.cacheSet('allEntries', fresh);
        if (this.$parent?.secureCache) {
          this.$parent.secureCache.saveEntries(fresh);
          this.$parent.secureCache.saveEntries(fresh, 'local');
        }
        this.entriesVersion++;
        // The group just moved into the bin: its row lives in this same screen, so
        // its count has to be re-read here instead of waiting for a re-entry.
        await this.refreshRecycleBin();
        this.message = this.$t('Deleted.');
        this.$forceUpdate();
        setTimeout(() => this.message = '', 1500);
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
      }
      this.busy = false;
    },
    // Opens the new-group form as a sub-group row inside the given group, which also
    // opens that group so the row is on screen. Groups are always created inside
    // another group, the way KeePass does it; there is no root-level form.
    startNewGroup(parentGroup) {
      if (!parentGroup) return;
      const key = this.groupKey(parentGroup);
      this.showNewGroup = true;
      this.newGroupName = '';
      this.newGroupParentKey = key;
      this.newGroupParentUuid = parentGroup.uuid || null;
      this.$set(this.expandedGroups, key, true);
      this.$nextTick(() => {
        // The sub-group input is inside a v-for, so the ref is an array there.
        const el = this.$refs.newGroupInput;
        const input = Array.isArray(el) ? el[0] : el;
        if (input && input.focus) input.focus();
      });
    },
    async confirmNewGroup() {
      let name = this.newGroupName.trim();
      if (!name) { this.showNewGroup = false; return; }
      this.busy = true;
      this.message = this.$t('Creating...');
      try {
        let buf = await this.keepassService.createGroup(name, this.newGroupParentUuid);
        await this.keepassService.uploadDatabase(buf);
        // Refresh cache from server (same as entry save)
        let fresh = await this.keepassService.reparseLocal();
        this.unlockedState.cacheSet('allEntries', fresh);
        if (this.$parent?.secureCache) {
          this.$parent.secureCache.saveEntries(fresh);
          this.$parent.secureCache.saveEntries(fresh, 'local');
        }
        this.entriesVersion++;
        this.showNewGroup = false;
        this.newGroupParentKey = null;
        this.newGroupParentUuid = null;
        this.$forceUpdate();
        this.message = this.$t('Created.');
        setTimeout(() => this.message = '', 1500);
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
      }
      this.busy = false;
    },
    cancelNewGroup() {
      this.showNewGroup = false;
      this.newGroupParentKey = null;
      this.newGroupParentUuid = null;
    },
    /* ------------------------------------------------------------ recycle bin */
    // Reads the switch and the bin's size. Creating the bin here covers the case
    // where it was switched on but the file has none yet, so the row is visible
    // before the first delete. It writes only in that one case.
    async loadRecycleBin() {
      if (!this.keepassService.getRecycleBinInfo) return;
      try {
        // Creating the bin is a real change, so it is uploaded right away instead of
        // waiting for some later save that may never happen.
        const created = await this.keepassService.ensureRecycleBin();
        if (created) await this.keepassService.uploadDatabase(created);
        this.recycleBin = await this.keepassService.getRecycleBinInfo();
      } catch (e) {
        console.warn('[recycle-bin] could not read the bin:', e && e.message);
        this.recycleBin = null;
      }
    },
    async loadRecycleBinContents() {
      try {
        this.recycleBinContents = await this.keepassService.getRecycleBinContents();
      } catch (e) {
        console.warn('[recycle-bin] could not read its contents:', e && e.message);
        this.recycleBinContents = { groups: [], entries: [] };
      }
    },
    // One refresh for both the row's count and, when it is open, its contents.
    async refreshRecycleBin() {
      await this.loadRecycleBin();
      if (this.recycleBinOpen) await this.loadRecycleBinContents();
    },
    toggleRecycleBin() {
      this.recycleBinOpen = !this.recycleBinOpen;
      if (this.recycleBinOpen) this.loadRecycleBinContents();
    },
    // Opens a deleted group so its contents can be inspected, and re-reads the rows
    // of one that is already open.
    async toggleBinGroup(uuid) {
      if (!uuid) return;
      const open = !this.binGroupOpen[uuid];
      this.$set(this.binGroupOpen, uuid, open);
      if (open && !this.binGroupRows[uuid]) await this.loadBinGroupRows(uuid);
    },
    async loadBinGroupRows(uuid) {
      try {
        const rows = await this.keepassService.getRecycleBinGroupContents(uuid);
        this.$set(this.binGroupRows, uuid, rows);
      } catch (e) {
        console.warn('[recycle-bin] could not read a deleted group:', e && e.message);
      }
    },
    // Uploads, rebuilds the cache and re-reads the bin: one tail for every bin
    // action (restore, permanent delete, empty).
    async persistBinChange(buffer, message) {
      try {
        await this.keepassService.uploadDatabase(buffer);
        let fresh = await this.keepassService.reparseLocal();
        this.unlockedState.cacheSet('allEntries', fresh);
        if (this.$parent?.secureCache) {
          this.$parent.secureCache.saveEntries(fresh);
          this.$parent.secureCache.saveEntries(fresh, 'local');
        }
        this.entriesVersion++;
        // The bin changed, so its rows are stale. A deleted group the user opened
        // stays open: only its rows are re-read, and only if it is still there.
        const openGroups = Object.keys(this.binGroupOpen).filter((id) => this.binGroupOpen[id]);
        this.binGroupRows = {};
        await this.refreshRecycleBin();
        if (this.recycleBinOpen) {
          const present = new Set((this.recycleBinContents.groups || []).map((g) => g.uuid));
          openGroups.forEach((id) => {
            if (present.has(id)) this.loadBinGroupRows(id);
            else this.$delete(this.binGroupOpen, id);
          });
        }
        this.message = message;
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
      }
      setTimeout(() => this.message = '', 1800);
    },
    async restoreBinItem(kind, id) {
      if (this.busy) return;
      this.busy = true;
      try {
        const buffer = await this.keepassService.restoreRecycleBinItem(kind, id);
        await this.persistBinChange(buffer, this.$t('Restored.'));
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
        setTimeout(() => this.message = '', 1800);
      }
      this.busy = false;
    },
    // Deleting from inside the bin is permanent: the service drops it instead of
    // moving it to the bin it is already in.
    async deleteBinItem(kind, id) {
      if (this.busy) return;
      const text = this.$t('Delete this item permanently? It cannot be recovered.');
      if (!confirm(text)) return;
      this.busy = true;
      try {
        const buffer =
          kind === 'group'
            ? await this.keepassService.deleteGroup(id)
            : await this.keepassService.deleteEntry(id);
        await this.persistBinChange(buffer, this.$t('Deleted permanently.'));
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
        setTimeout(() => this.message = '', 1800);
      }
      this.busy = false;
    },
    async emptyBin() {
      if (this.busy) return;
      const text = this.$t('Empty the recycle bin? Everything in it is deleted permanently.');
      if (!confirm(text)) return;
      this.busy = true;
      try {
        const buffer = await this.keepassService.emptyRecycleBin();
        await this.persistBinChange(buffer, this.$t('Recycle bin emptied.'));
      } catch (err) {
        this.message = this.$t('Error: ') + err.message;
        setTimeout(() => this.message = '', 1800);
      }
      this.busy = false;
    },
  },
};
</script>

<template>
  <div id="browse-panel">
    <div class="search">
      <i class="fa fa-search" />
      <input v-model="searchTerm" type="search" :placeholder="$t('search entire database...')" />
      <i class="fa fa-plus add-entry" @click="newEntry" :title="$t('New entry')" />
    </div>
    <div class="browse-groups" ref="scrollArea">
      <div class="tree-rows" :style="{ minWidth: treeWidth }">
        <template v-for="row in groupRows">
          <div
            v-if="row.type === 'group'"
            :key="'g:' + row.key"
            class="group-header"
            :style="{ paddingLeft: indentFor(row.depth) }"
            @click="toggleGroup(row.group)"
          >
            <!-- Every group gets its caret: a group with no sub-groups still has
                 entries, and the caret is what folds those away. -->
            <i :class="['fa', 'caret', row.expanded ? 'fa-caret-down' : 'fa-caret-right']" />
            <i :class="['fa', row.expanded ? 'fa-folder-open' : 'fa-folder', 'fa-fw']" />
            <span
              v-if="renamingGroup !== row.key"
              class="group-name"
              :title="row.group.path || row.group.name"
            >{{ row.label }}</span>
            <span v-else class="rename-field">
              <input
                ref="renameInput"
                v-model="renameInput"
                class="group-name-input"
                @click.stop
                @keyup.enter="confirmRename(row.group)"
                @keyup.escape="cancelRename"
              />
              <i class="fa fa-check confirm-icon" @click.stop="confirmRename(row.group)" :title="$t('Confirm')" />
              <i class="fa fa-times cancel-icon" @click.stop="cancelRename" :title="$t('Cancel')" />
            </span>
            <span class="action-icons" @click.stop>
              <i
                class="fa fa-plus group-add-icon"
                @click="startNewGroup(row.group)"
                :title="$t('New sub-group')"
              />
              <i class="fa fa-pencil group-edit-icon" @click="startRename(row.group)" :title="$t('Rename group')" />
              <i
                class="fa fa-trash group-delete-icon"
                :class="{ 'is-disabled': !row.canDelete }"
                @click="deleteGroupRow(row)"
                :title="row.canDelete ? $t('Delete group') : $t('The last top-level group cannot be deleted.')"
              />
            </span>
            <span class="group-count">{{ row.count }}</span>
          </div>
          <!-- The recycle bin row: appears under its parent only while that parent is
               collapsed, the reverse of how real sub-groups behave. -->
          <div
            v-else-if="row.type === 'recycle-bin'"
            :key="'bin'"
            class="group-header bin-row"
            :style="{ paddingLeft: indentFor(row.depth) }"
            @click="toggleRecycleBin"
          >
            <i :class="['fa', 'caret', recycleBinOpen ? 'fa-caret-down' : 'fa-caret-right']" />
            <i class="fa fa-trash-o fa-fw bin-icon" />
            <span class="group-name">{{ $t('Recycle Bin') }}</span>
            <span class="group-count">{{ binItemCount }}</span>
            <span class="action-icons" @click.stop>
              <i
                v-if="binItemCount > 0"
                class="fa fa-trash bin-empty-icon"
                @click="emptyBin"
                :title="$t('Empty the recycle bin')"
              />
            </span>
          </div>
          <!-- A group that was deleted, with the subtree it dragged along. Only the
               top-level item gets actions; its contents can be opened to look, but
               restoring the group brings all of it back. -->
          <div
            v-else-if="row.type === 'bin-group'"
            :key="'bg:' + row.group.uuid"
            class="group-header bin-item"
            :style="{ paddingLeft: indentFor(row.depth) }"
            @click="row.expandable && toggleBinGroup(row.group.uuid)"
          >
            <i
              :class="['fa', 'caret', row.expandable ? (row.open ? 'fa-caret-down' : 'fa-caret-right') : 'is-empty']"
            />
            <i :class="['fa', row.open ? 'fa-folder-open' : 'fa-folder', 'fa-fw']" />
            <span class="group-name">{{ row.group.name }}</span>
            <span class="group-count">{{ row.group.entryCount }}</span>
            <span v-if="row.canRestore" class="action-icons" @click.stop>
              <i
                class="fa fa-undo restore-icon"
                @click="restoreBinItem('group', row.group.uuid)"
                :title="$t('Restore')"
              />
              <i
                class="fa fa-trash bin-delete-icon"
                @click="deleteBinItem('group', row.group.uuid)"
                :title="$t('Delete permanently')"
              />
            </span>
          </div>
          <!-- A deleted entry: the normal row, with the bin's two actions instead of
               the autofill / copy / edit set. -->
          <entry-row
            v-else-if="row.type === 'bin-entry'"
            :key="'be:' + row.entry.id"
            :style="{ '--row-indent': indentEntryFor(row.depth) }"
            :entry="row.entry"
            :unlocked-state="unlockedState"
            recycle
            :recycle-actions="row.canRestore"
            @restore="restoreBinItem('entry', row.entry.id)"
            @remove="deleteBinItem('entry', row.entry.id)"
          />
          <div
            v-else-if="row.type === 'new-group'"
            :key="'n:' + row.depth"
            class="new-group-inline"
            :style="{ paddingLeft: indentFor(row.depth) }"
          >
            <input
              ref="newGroupInput"
              v-model="newGroupName"
              class="group-name-input"
              :placeholder="$t('Group name...')"
              @keyup.enter="confirmNewGroup"
              @keyup.escape="cancelNewGroup"
            />
            <i class="fa fa-check confirm-icon" @click="confirmNewGroup" :title="$t('Confirm')" />
            <i class="fa fa-times cancel-icon" @click="cancelNewGroup" :title="$t('Cancel')" />
          </div>
          <entry-row
            v-else
            :key="'e:' + row.entry.id"
            :style="{ '--row-indent': indentEntryFor(row.depth) }"
            :entry="row.entry"
            :unlocked-state="unlockedState"
            :otp-seconds="otpCountdowns[row.entry.id] || null"
            edit-query="?from=browse"
          />
        </template>
      </div>
    </div>
    <div v-if="searchEmpty" class="bar-hint is-floating list-hint">
      {{ $t('No matching entries.') }}
    </div>
    <transition name="toast">
      <div v-if="message" class="status-toast bar-hint is-floating">{{ message }}</div>
    </transition>
  </div>
</template>

<style lang="scss" scoped>
@import '../styles/settings.scss';

.search {
  padding: 8px $wall-padding;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  border-bottom: 2px solid $light-gray;
  input {
    float: right;
    width: 96%;
    border: 0px;
    padding: 2px 0px;
    padding-left: 10px;
    font-size: 18px;
    color: $text-color;
    background-color: $background-color;
    &:focus { outline: none; }
  }
  .fa {
    width: 4%;
    font-size: 15px;
  }
  .add-entry {
    width: auto;
    font-size: 18px;
    cursor: pointer;
    padding: 4px 6px;
    border-radius: 3px;
    &:hover { background: $light-background-color; }
  }
}

.browse-groups {
  height: 350px;
  // Both directions: the tree scrolls vertically as before, and a deep tree is laid
  // out wider than the popup (see treeWidth), which is what adds the sideways
  // scrollbar at the bottom of this list.
  overflow: auto;
  scrollbar-width: thin;
  border-bottom: 2px solid $light-gray;
}

.tree-rows {
  width: 100%;
}

.group-header {
  padding: 8px $wall-padding;
  border-bottom: 1px solid $light-gray;
  background: $light-background-color;
  display: flex; align-items: center; gap: 6px;
  cursor: pointer;
  // A tint rather than the old whole-row fade: the row now carries hover actions,
  // and fading the icons along with the label made them hard to hit.
  &:hover { background: var(--keepass-cat-bg-hover); }
  > .fa { flex: 0 0 auto; }
  // Fixed-width slot: it is on every row now, so the names always line up.
  .caret {
    width: 12px;
    text-align: center;
    font-size: 12px;
    color: var(--keepass-cat-icon-muted);
    // Read-only rows inside the bin keep the slot empty so their names still line up.
    &.is-empty { visibility: hidden; }
  }
  .group-name {
    font-weight: 600;
    font-size: 14px;
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: clip;
    // Dissolve the cut like the entry rows rather than truncating with dots.
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 1.5em), transparent);
    mask-image: linear-gradient(to right, #000 calc(100% - 1.5em), transparent);
  }
  .group-count {
    flex: 0 0 auto;
    font-size: 12px;
    color: var(--keepass-cat-text-muted);
  }
  .action-icons {
    display: flex; align-items: center; gap: 4px;
    margin-left: 8px;
    flex: 0 0 auto;
    opacity: 0;
    transition: opacity 0.15s;
  }
  &:hover .action-icons { opacity: 1; }
  .group-add-icon, .group-edit-icon, .group-delete-icon {
    font-size: 12px;
    padding: 3px 4px;
    border-radius: 2px;
    color: var(--keepass-cat-icon-muted);
  }
  .group-add-icon { color: $blue; }
  .group-add-icon:hover,
  .group-edit-icon:hover { color: var(--keepass-cat-text); background: $light-gray; }
  .group-delete-icon:hover { color: var(--keepass-cat-delete-hover); background: $light-gray; }
  // The last top-level group cannot go; the icon stays visible but inert.
  .group-delete-icon.is-disabled {
    opacity: 0.35;
    cursor: default;
    &:hover { color: var(--keepass-cat-icon-muted); background: transparent; }
  }
  .rename-field {
    display: flex; align-items: center; gap: 4px; flex: 1;
  }
  .group-name-input {
    font-weight: 600;
    font-size: 14px;
    border: 1px solid $blue;
    border-radius: 3px;
    padding: 2px 6px;
    width: 120px;
    &:focus { outline: none; }
  }
}

.confirm-icon {
  font-size: 13px;
  color: $green;
  cursor: pointer;
  flex-shrink: 0;
  &:hover { opacity: 0.7; }
}

.cancel-icon {
  font-size: 13px;
  color: var(--keepass-cat-icon-muted);
  cursor: pointer;
  flex-shrink: 0;
  &:hover { opacity: 0.7; }
}


// The sub-group form: an extra row inside the group it creates in, so the nesting
// is shown by position instead of by a separate dialog.
.new-group-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px $wall-padding;
  background: $light-background-color;
  border-bottom: 1px solid $light-gray;
  .group-name-input {
    flex: 1 1 auto;
    width: auto;
    min-width: 0;
    font-weight: 600;
    font-size: 13px;
    border: 1px solid $blue;
    border-radius: 3px;
    padding: 3px 6px;
    &:focus { outline: none; }
  }
}

// The recycle bin is a quiet corner of the view: a muted trash icon, and items that
// offer only the two actions that make sense (restore, drop for good).
.bin-row {
  .bin-icon { color: var(--keepass-cat-icon-muted); }
}

.bin-item { font-weight: 500; }

.bin-empty-icon,
.restore-icon,
.bin-delete-icon {
  font-size: 12px;
  padding: 3px 4px;
  border-radius: 2px;
  color: var(--keepass-cat-icon-muted);
}
.restore-icon:hover { color: var(--keepass-cat-text); background: var(--keepass-cat-bg-hover); }
.bin-empty-icon:hover,
.bin-delete-icon:hover { color: var(--keepass-cat-delete-hover); background: var(--keepass-cat-bg-hover); }

.status-toast {
  // Look and placement come from `.bar-hint`; the toast only sits above the
  // search-empty hint when both would be on screen at once.
  z-index: 10;
}

// Under the toast, but above the list's bottom border, which it covers.
.list-hint {
  z-index: 9;
}
.toast-enter-active, .toast-leave-active {
  transition: opacity 0.2s;
}
.toast-enter-from, .toast-leave-to {
  opacity: 0;
}

#browse-panel {
  position: relative;
}
</style>
