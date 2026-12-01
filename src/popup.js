'use strict';

import 'font-awesome/css/font-awesome.css';

// Vue Components
import { createApp } from 'vue';
import Popup from './Popup.vue';
import { router } from '@/lib/useRouter.js';
import { i18n } from '@/services/i18n';
import './styles/shared.scss';

document.documentElement.setAttribute('theme', 'light');

/*
 * Chromium 108 has no offscreen document, so the deferred unlock opens this
 * popup page as a standalone window. A fixed 430x660 window dwarfed the short
 * unlock form and still scrolled on longer ones; here the page sizes its own
 * window from the rendered content. The normal toolbar popup has no
 * `unlockWindow` flag and keeps the browser-controlled size.
 */
function setupUnlockWindowSizing() {
  if (new URLSearchParams(window.location.search).get('unlockWindow') !== '1') return;
  document.documentElement.classList.add('unlock-window');

  var applying = false;
  var lastWidth = 0;
  var lastHeight = 0;
  var scheduled = false;

  function apply() {
    if (applying || !chrome.windows || !chrome.windows.getCurrent || !chrome.windows.update) return;
    var doc = document.documentElement;
    var body = document.body;
    var contentWidth = Math.max(doc.scrollWidth, body.scrollWidth, 320) + 12;
    var contentHeight = Math.max(doc.scrollHeight, body.scrollHeight, 160) + 12;
    // windows.update() takes outer dimensions; innerWidth/Height exclude the
    // frame, so add back whatever chrome is taking for itself.
    var frameWidth = Math.max(0, window.outerWidth - window.innerWidth);
    var frameHeight = Math.max(0, window.outerHeight - window.innerHeight);
    var width = Math.min(Math.round(contentWidth + frameWidth), Math.max(320, screen.availWidth - 32));
    var height = Math.min(Math.round(contentHeight + frameHeight), Math.max(200, screen.availHeight - 32));
    if (Math.abs(width - lastWidth) < 4 && Math.abs(height - lastHeight) < 4) return;
    lastWidth = width;
    lastHeight = height;
    applying = true;
    chrome.windows.getCurrent(function (win) {
      applying = false;
      if (chrome.runtime.lastError || !win) return;
      chrome.windows.update(win.id, { width: width, height: height }, function () {
        void chrome.runtime.lastError;
      });
    });
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      apply();
    });
  }

  if (typeof ResizeObserver === 'function') {
    var observer = new ResizeObserver(schedule);
    observer.observe(document.body);
    var appRoot = document.getElementById('app');
    if (appRoot) observer.observe(appRoot);
  }
  window.addEventListener('load', schedule);
  schedule();
  setTimeout(schedule, 200);
  setTimeout(schedule, 700);
}

setupUnlockWindowSizing();

const app = createApp(Popup);
app.config.globalProperties.$router = router;
app.config.globalProperties.$t = i18n.t;
app.mount('#app');
