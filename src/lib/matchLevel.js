// URL matching levels for entries, kept out of lib/utils.js on purpose: this is
// the only module that needs the Public Suffix List, and utils.js is also pulled
// into the content script, which must stay small.
import { getDomain } from 'tldts';
import { entryIsExpired } from '@/lib/entryExpiry.js';

// The registrable domain (eTLD+1) of a hostname, e.g.
//   webvpn.fjut.edu.cn -> fjut.edu.cn   (edu.cn is a public suffix)
//   mhsc.bnu.edu.cn    -> bnu.edu.cn
//   a.b.example.com    -> example.com
// Private suffixes count too, so user1.github.io and user2.github.io are treated
// as different sites: a password manager must never merge unrelated subdomains
// that happen to share a hosting suffix. IPs and single-label hosts (localhost)
// have no registrable domain and fall back to the hostname itself.
const registrableDomain = (hostname) => {
  try {
    return getDomain(hostname, { allowPrivateDomains: true }) || hostname;
  } catch (e) {
    return hostname;
  }
};

/**
 * Whether expired entries take part in matching. On by default and kept in step
 * with the setting: the extension watches the storage key and updates this flag,
 * so the rule lives here instead of at every call site.
 */
let ignoreExpired = true;

export function setIgnoreExpired(value) {
  ignoreExpired = !!value;
}

// Reads the entry's own expiry rather than the is_expired snapshot taken when the
// database was unlocked, which goes stale if an entry expires while it stays open.

function safeParse(raw) {
  try {
    if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
    var u = new URL(raw);
    return {
      href: u.href,
      origin: u.origin,
      hostname: u.hostname,
      domain: registrableDomain(u.hostname),
      pathname: u.pathname,
      search: u.search,
      port: u.port,
    };
  } catch (e) {
    return null;
  }
}

/**
 * Whether two login URLs describe the same account, ignoring the path:
 *   3 = identical URL (after dropping trailing slashes)
 *   2 = same origin, different path
 *   1 = same registrable domain and port (a site's own login subdomain)
 *   0 = unrelated
 *
 * Capture uses this instead of string equality. A login saved for
 * https://www.smzdm.com/ is the same credential as the form at
 * https://zhiyou.smzdm.com/user/login/, and the old exact comparison is why an
 * already-saved password was offered for saving again. Levels keep "update the
 * right entry" sane: the closest match wins.
 */
export function loginUrlRank(a, b) {
  var left = String(a == null ? '' : a).trim();
  var right = String(b == null ? '' : b).trim();
  if (!left || !right) return 0;
  var pa = safeParse(left);
  var pb = safeParse(right);
  if (!pa || !pb) return left.toLowerCase() === right.toLowerCase() ? 3 : 0;
  if (pa.origin === pb.origin) {
    var ap = (pa.pathname + pa.search).replace(/\/+$/, '');
    var bp = (pb.pathname + pb.search).replace(/\/+$/, '');
    return ap === bp ? 3 : 2;
  }
  if (pb.domain === pa.domain && pb.domain.indexOf('.') > -1 && pb.port === pa.port) return 1;
  return 0;
}

/**
 * Unified URL matching: returns match level 4-1, or 0 for no match.
 * @param {string} pageUrl - current page URL
 * @param {object} entry - entry with .url, optional .matchRegex
 * @returns {number} 4=origin & path prefix, 3=origin exact, 2=same registrable
 *                   domain & port, 1=regex, 0=none
 */
const matchLevel = (pageUrl, entry) => {
  if (!pageUrl || !entry || !entry.url) return 0;
  if (ignoreExpired && entryIsExpired(entry)) return 0;

  // Level 1 source: "regex:" URLs are patterns rather than real URLs, so parse
  // them separately and only consider them after all URL-based levels fail.
  var regexSource = entry.url.startsWith('regex:') ? entry.url.slice(6) : null;

  var page = safeParse(pageUrl);
  var e = regexSource === null ? safeParse(entry.url) : null;

  if (page && e) {
    // Level 4: same origin, and the page's path+search starts with the entry's
    // with a boundary check (so /admin doesn't match /administrator). A trailing
    // "/" (including the root "/") is always a valid prefix boundary.
    if (page.origin === e.origin) {
      var ep = e.pathname + e.search;
      var pp = page.pathname + page.search;
      if (
        pp.startsWith(ep) &&
        (ep.length === pp.length ||
          ep.charAt(ep.length - 1) === '/' ||
          '/?#'.indexOf(pp.charAt(ep.length)) > -1)
      ) {
        return 4;
      }
      return 3;
    }
    // Level 2: same registrable domain and same port (protocol ignored). The
    // dot check rejects single-label hosts like "localhost".
    if (
      page.domain === e.domain &&
      page.domain.indexOf('.') > -1 &&
      page.port === e.port
    ) {
      return 2;
    }
  }

  // Level 1: regex fallback ("regex:" URL, then the legacy matchRegex field).
  if (regexSource !== null) {
    try {
      if (new RegExp(regexSource).test(pageUrl)) return 1;
    } catch (ex) {}
    return 0;
  }
  if (entry.matchRegex) {
    try {
      if (new RegExp(entry.matchRegex).test(pageUrl)) return 1;
    } catch (ex) {}
  }
  return 0;
};

export { matchLevel, registrableDomain };
