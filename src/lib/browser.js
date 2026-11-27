/**
 * Cross-browser API compatibility shim.
 * Maps Chrome MV3 APIs to Firefox MV2 equivalents.
 */
var isFirefox = navigator.userAgent.includes('Firefox');
var actionApi = (typeof chrome !== 'undefined' && (chrome.action || chrome.browserAction)) || {};

export function openPopup() {
  // Returns whatever the browser API returns (a Promise in Chrome MV3) so the
  // caller can detect a refused open (no valid user gesture, Firefox) and fall
  // back to a notification.
  try {
    return actionApi.openPopup?.();
  } catch (e) {
    return undefined;
  }
}

export function setBadgeText(details) {
  actionApi.setBadgeText?.(details);
}

export function setBadgeBackgroundColor(details) {
  actionApi.setBadgeBackgroundColor?.(details);
}

export function setIcon(details) {
  actionApi.setIcon?.(details);
}

export { isFirefox };
