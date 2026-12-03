// URL matching levels for entries, kept out of lib/utils.js on purpose: this is
// the only module that needs the Public Suffix List, and utils.js is also pulled
// into the content script, which must stay small.
import { getDomain } from 'tldts';
import { entryIsExpired } from './entryExpiry.js';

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

// Login-page paths of a site whose form usually lives on a separate host
// (zhiyou.smzdm.com/user/login/, accounts.google.com/signin). Used only when
// the two hosts are already on the same registrable domain and one of them is
// the site's canonical host; see loginScopeRank.
const LOGIN_PATH_RE =
  /(^|\/)(login|log-in|logon|signin|sign-in|signon|sign_on|auth|authorize|authenticate|sso|oauth2?|passport|accounts?|session|cas|saml|id)(\/|$|\?)/i;

const isSiteWidePath = (path) => path === '' || path === '/';

// A host that speaks for its whole site: example.com or www.example.com.
const isCanonicalHost = (host, domain) =>
  !!domain && (host === domain || host === 'www.' + domain);

/*
 * Whether a just-submitted login may REPLACE the password of a saved entry.
 *
 * `loginUrlRank` answers "same site?" — deliberately loose, because a password
 * that is already stored for a site must not be offered for saving again. That
 * looseness is wrong for an update: one domain often hosts several unrelated
 * systems behind different paths (xc-dp.example.com/mcrp/ and
 * mm.example.com/from) that share the administrative username `admin`, and
 * writing the second system's password into the first system's entry destroys
 * it. Paths are the only signal that separates them, so an update needs path
 * affinity, or a site-wide entry on a canonical host:
 *
 *   3 = same origin, same path (trailing slash ignored)
 *   2 = same origin with one path a prefix of the other or site-wide ("/");
 *       or, across hosts of one site, a site-wide entry on the canonical host
 *       and a login page on the other
 *   1 = across hosts of one site where both URLs are site-wide
 *   0 = unrelated — save as a new entry instead of updating
 */
export function loginScopeRank(a, b) {
  var pa = safeParse(String(a == null ? '' : a).trim());
  var pb = safeParse(String(b == null ? '' : b).trim());
  if (!pa || !pb) return 0;
  // The query string is ignored on purpose: a login form at /login?step=2 is
  // the same scope as the /login the entry was saved from, and treating query
  // noise as a different system would prompt again on every step.
  var ap = pa.pathname.replace(/\/+$/, '');
  var bp = pb.pathname.replace(/\/+$/, '');
  var aWide = isSiteWidePath(ap);
  var bWide = isSiteWidePath(bp);

  if (pa.origin === pb.origin) {
    if (ap === bp) return 3;
    if (aWide || bWide) return 2;
    var shorter = ap.length <= bp.length ? ap : bp;
    var longer = ap.length <= bp.length ? bp : ap;
    if (shorter && longer.indexOf(shorter) === 0 && longer.charAt(shorter.length) === '/') {
      return 2;
    }
    return 0;
  }

  if (!pb.domain || pb.domain !== pa.domain || pb.domain.indexOf('.') < 0) return 0;
  if (pb.port !== pa.port) return 0;
  if (!isCanonicalHost(pa.hostname, pa.domain) && !isCanonicalHost(pb.hostname, pb.domain)) {
    return 0;
  }
  if (aWide && bWide) return 1;
  // One side is the site's own page (www.example.com/), the other its login
  // page: the same account, stored once for the whole site.
  if (aWide || bWide) {
    var loginPath = aWide ? bp : ap;
    return LOGIN_PATH_RE.test(loginPath + '/') ? 2 : 0;
  }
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
