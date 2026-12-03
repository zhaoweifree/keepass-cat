const urlencode = function (str) {
  // https://stackoverflow.com/questions/10896807/javascript-encodeuricomponent-doesnt-encode-single-quotes?foo=%27%27
  return encodeURIComponent(str).replace(/[!'()*]/g, escape);
};

/**
 * parseUrl creates an anchor element from a url string
 * @param {String} url
 * @returns {HTMLHyperlinkElementUtils}
 */
const parseUrl = (url) => {
  // Default to http, unencrypted if not specified.
  if (!url) {
    return null;
  }
  if (url && !url.indexOf('http') == 0) {
    url = 'http://' + url;
  }
  // from https://gist.github.com/jlong/2428561
  var parser = document.createElement('a');
  parser.href = url;

  /**
   * parser.protocol; // => "http:"
   * parser.hostname; // => "example.com"
   * parser.port;     // => "3000"
   * parser.pathname; // => "/pathname/"
   * parser.search;   // => "?search=test"
   * parser.hash;     // => "#hash"
   * parser.host;     // => "example.com:3000"
   * parser.origin    // => "http://example.com:3000"
   */

  return parser;
};

const guid = () => {
  function s4() {
    return Math.floor((1 + Math.random()) * 0x10000)
      .toString(16)
      .substring(1);
  }
  return s4() + s4() + '-' + s4() + '-' + s4() + '-' + s4() + '-' + s4() + s4() + s4();
};

/**
 * function to tell if the element can be seen by a human.
 * @param el DOM element
 * @returns booleans
 */
const isVisible = (el) => {
  return (
    el.offsetWidth > 0 &&
    el.offsetHeight > 0 &&
    parseFloat(window.getComputedStyle(el).getPropertyValue('opacity')) > 0.1
  );
};

const isFirefox = () => {
  return navigator.userAgent.includes('Firefox');
};

/**
 * Default title for an entry created from a captured login: the address itself,
 * without the scheme, the query string, the fragment or a trailing slash.
 *
 * The hostname alone is not a title when one site hosts several systems — every
 * entry then reads "intranet.example.com" and the fill list shows identical
 * rows. The address is what actually tells them apart; the scheme is dropped
 * because it is the same for every entry and only eats title width.
 */
const entryTitleFromUrl = (url) => {
  const raw = String(url == null ? '' : url).trim();
  if (!raw) return '';
  const path = raw.split(/[?#]/)[0].replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  return path || raw;
};

export { parseUrl, urlencode, guid, isVisible, isFirefox, entryTitleFromUrl };
