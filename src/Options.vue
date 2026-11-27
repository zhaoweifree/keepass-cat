<template>
  <div id="popup-view">
    <svg-defs />
    <options-navbar :routes="routes" :initial-tab="initialTab" />
    <!-- Router View -->
    <div id="overflowbox">
      <div id="contentbox">
        <options-startup
          v-if="show.startup.visible"
          id="/"
          :local-file-manager="services.localFileManager"
        />
        <manage-databases
          v-if="show.manageDatabases.visible"
          id="/manage/databases"
          :webdav-manager="services.webdavFileManager"
          :local-file-manager="services.localFileManager"
          :settings="services.settings"
        />
        <manage-keyfiles
          v-if="show.manageKeyfiles.visible"
          id="/manage/keyfiles"
          :settings="services.settings"
          :key-file-parser="services.keyFileParser"
        />
        <advanced-settings
          v-if="show.advanced.visible"
          id="/advanced"
          :settings="services.settings"
        />
        <external-access
          v-if="show.externalAccess.visible"
          id="/external-access"
          :ext-access="services.extAccess"
          :secure-cache="services.secureCacheMemory"
        />
        <import-passwords
          v-if="show.importPasswords.visible"
          id="/import"
          :settings="services.settings"
          :keepass-service="services.keepassService"
          :secure-cache="services.secureCacheMemory"
        />
        <manage-passwords
          v-if="show.managePasswords.visible"
          id="/manage/passwords"
          :settings="services.settings"
          :keepass-service="services.keepassService"
          :secure-cache="services.secureCacheMemory"
          :unlocked-state="services.unlockedState"
        />
      </div>
    </div>
  </div>
</template>

<script>
/* beautify preserve:start */
// Singletons
import { Settings } from '$services/settings.js';
import { ProtectedMemory } from '$services/protectedMemory';
import { SecureCacheMemory } from '$services/secureCacheMemory.js';
import { PasswordFileStoreRegistry } from '$services/passwordFileStore.js';
import { KeyFileParser } from '$services/keyFileParser.js';
import { KeepassHeader } from '$services/keepassHeader.js';
import { KeepassReference } from '$services/keepassReference.js';
import { KeepassService } from '$services/keepassService.js';
import { UnlockedState } from '$services/unlockedState.js';
import { Notifications } from '$services/notifications.js';
// File Managers
import { WebdavFileManager } from '$services/webdavFileManager.js';
import { LocalFileManager } from '$services/localFileManager.js';
// Components
import OptionsNavbar from '@/components/Navbar.vue';
import OptionsStartup from '@/components/OptionsStartup.vue';
import ManageDatabases from '@/components/ManageDatabases.vue';
import ManageKeyfiles from '@/components/ManageKeyfiles.vue';
import AdvancedSettings from '@/components/AdvancedSettings.vue';
import ExternalAccess from '@/components/ExternalAccess.vue';
import ImportPasswords from '@/components/ImportPasswords.vue';
import ManagePasswords from '@/components/ManagePasswords.vue';
import SvgDefs from '@/components/SvgDefs.vue';
import { ExtAccess } from '$services/extAccess.js';

const protectedMemory = new ProtectedMemory();
const secureCacheMemory = new SecureCacheMemory(protectedMemory);
const settings = new Settings(secureCacheMemory);
const keyFileParser = new KeyFileParser();
const keepassHeader = new KeepassHeader(settings);
const keepassReference = new KeepassReference();

// File Managers
const webdavFileManager = new WebdavFileManager(settings);
const localFileManager = new LocalFileManager(settings);

const passwordFileStoreRegistry = new PasswordFileStoreRegistry(
  webdavFileManager,
  localFileManager
);

const keepassService = new KeepassService(
  keepassHeader,
  settings,
  passwordFileStoreRegistry,
  keepassReference
);
const notifications = new Notifications(settings);
const unlockedState = new UnlockedState(keepassReference, settings, notifications);

/* beautify preserve:end */

export default {
  name: 'App',
  components: {
    OptionsNavbar,
    OptionsStartup,
    ManageDatabases,
    ManageKeyfiles,
    AdvancedSettings,
    ExternalAccess,
    ImportPasswords,
    ManagePasswords,
    SvgDefs,
  },
  data() {
    return {
      routes: [],
      initialTab: '/', // The tab to start on.
      services: {
        settings,
        keyFileParser,
        secureCacheMemory,
        webdavFileManager,
        localFileManager,
        passwordFileStoreRegistry,
        keepassService,
        unlockedState,
        extAccess: new ExtAccess(),
      },
      show: {
        startup: {
          visible: false,
        },
        manageDatabases: {
          visible: false,
        },
        manageKeyfiles: {
          visible: false,
        },
        advanced: {
          visble: false,
        },
        externalAccess: {
          visible: false,
        },
        importPasswords: {
          visible: false,
        },
        managePasswords: {
          visible: false,
        },
      },
    };
  },
  mounted: function () {
    // Relies on the content of this.show
    this.$router.registerRoutes([
      {
        route: '/',
        name: 'Getting Started',
        var: this.show.startup,
      },
      {
        route: '/manage/databases',
        name: 'Manage Databases',
        var: this.show.manageDatabases,
      },
      {
        route: '/manage/keyfiles',
        name: 'Manage Keyfiles',
        var: this.show.manageKeyfiles,
      },
      {
        route: '/advanced',
        name: 'Advanced',
        var: this.show.advanced,
      },
      {
        route: '/external-access',
        name: 'External Access',
        var: this.show.externalAccess,
      },
      {
        route: '/import',
        name: 'Import Passwords',
        var: this.show.importPasswords,
      },
      {
        route: '/manage/passwords',
        name: 'Manage Passwords',
        var: this.show.managePasswords,
      },
    ]);
    this.routes = this.$router.routes; // HACK since Vue doesn't notice changes in
    let hashroute = this.$router.processHash(window.location.hash);
    if (hashroute) this.$router.route(hashroute);
    else this.$router.route(this.initialTab);
  },
};
</script>

<style lang="scss">
@import './styles/options.scss';

body {
  background-color: $background-color;
  /* The settings page is where users copy URLs, paths and state, so text stays
     selectable here. The popup (Popup.vue) is the one that disables selection. */
  user-select: text;
}

#overflowbox {
  overflow-y: auto;
  margin-top: 60px;
}

#contentbox {
  margin: 0px auto;
  width: $options-width;
  /* height: 490px; */
}
</style>
