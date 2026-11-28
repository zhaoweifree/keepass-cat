/*
 * The URLs a page's credentials may legitimately be matched against.
 *
 * A login form is sometimes embedded from another origin (email.163.com keeps its
 * form in a dl.reg.163.com frame), so matching only against the tab's URL loses
 * that entry. Matching every frame is just as wrong in the other direction: pages
 * embed third-party widgets everywhere (Cloudflare Turnstile, captchas, payment
 * frames), and a widget's origin would then offer its own saved login on a site
 * that merely uses it.
 *
 * So a frame counts only when its own content script reports fillable credential
 * fields. Frames without one - and frames whose content script cannot answer -
 * are ignored, which keeps both matching and the badge honest.
 */
function credentialFrameUrls(tabId, timeoutMs) {
  return new Promise(function (resolve) {
    if (
      typeof tabId !== 'number' ||
      !chrome.webNavigation ||
      typeof chrome.webNavigation.getAllFrames !== 'function' ||
      !chrome.tabs ||
      typeof chrome.tabs.sendMessage !== 'function'
    ) {
      resolve([]);
      return;
    }
    /*
     * Every frame is asked over tabs.sendMessage, and a frame that never answers
     * (crashed renderer, discarded tab, a service worker waking up) would leave
     * the promise pending forever. The popup awaits this before its first paint,
     * so a missing answer used to keep the whole window blank until the 2.5 s
     * watchdog. Answer late is fine; answer never is not.
     */
    var done = false;
    var urls = [];
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolve(urls.slice());
    }, typeof timeoutMs === 'number' ? timeoutMs : 700);
    function finish(urlsSoFar) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(urlsSoFar);
    }
    chrome.webNavigation.getAllFrames({ tabId: tabId }, function (frames) {
      if (done) return;
      if (chrome.runtime.lastError || !frames) {
        finish([]);
        return;
      }
      var candidates = frames.filter(function (frame) {
        return frame && frame.frameId !== 0 && /^https?:/i.test(frame.url || '');
      });
      if (!candidates.length) {
        finish([]);
        return;
      }
      var pending = candidates.length;
      candidates.forEach(function (frame) {
        var answered = false;
        var finishOne = function () {
          if (answered) return;
          answered = true;
          pending -= 1;
          if (pending === 0) finish(urls);
        };
        try {
          chrome.tabs.sendMessage(
            tabId,
            { m: 'hasCredentialFields' },
            { frameId: frame.frameId },
            function (response) {
              if (!chrome.runtime.lastError && response && response.has) {
                if (urls.indexOf(frame.url) < 0) urls.push(frame.url);
              }
              finishOne();
            }
          );
        } catch (e) {
          finishOne();
        }
      });
    });
  });
}

export { credentialFrameUrls };
