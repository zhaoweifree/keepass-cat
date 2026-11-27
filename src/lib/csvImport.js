/*
 * Column detection and row mapping for imported password CSVs.
 *
 * Every mainstream exporter is covered by one alias table, matched
 * case/space-insensitively against the header row:
 *   Chrome / Edge (en): name, url, username, password, note
 *   Chrome / Edge (zh): 名称, 网址, 用户名, 密码, 备注
 *   Firefox:            url, username, password
 *   Safari / 1Password: Title, Url, Username, Password, OTP_Auth, Notes
 *   Bitwarden:          folder, name, notes, login_uri, login_username,
 *                       login_password, login_totp
 *   LastPass:            url, username, password, totp, extra, name, grouping
 *   KeePassXC:           Group, Title, Username, Password, URL, Notes, TOTP
 *
 * The first row is treated as a header only when it recognizes at least two of
 * these columns; a data row never spells out "username" and "password" for real
 * values, so this cannot mistake content for a header in practice.
 */
import { parseCsv } from './csv.js';

const COLUMN_ALIASES = {
  title: ['name', 'title', 'entry', 'label', '名称', '标题'],
  url: ['url', 'website', 'login_uri', 'site', 'web site', '网址', '地址'],
  username: [
    'username',
    'user name',
    'login_username',
    'login',
    'user',
    'email',
    'account',
    '用户名',
    '账号',
    '登录账号',
    '登录名',
  ],
  password: ['password', 'login_password', 'pass', '密码'],
  notes: ['notes', 'note', 'extra', 'comments', 'comment', '备注', '便笺'],
  group: ['group', 'folder', 'grouping', '分组', '组', '类别'],
  totp: ['totp', 'otp', 'login_totp', 'otp_auth', 'otpauth'],
};

function normalizeHeader(cell) {
  return String(cell == null ? '' : cell)
    .trim()
    .toLowerCase();
}

/*
 * Builds the field -> column-index mapping from a candidate header row.
 * Each field keeps the first matching column; extra recognized columns are
 * simply left unused.
 */
export function detectColumns(headerRow) {
  var mapping = {};
  var recognized = 0;
  (headerRow || []).forEach(function (cell, idx) {
    var header = normalizeHeader(cell);
    if (!header) return;
    Object.keys(COLUMN_ALIASES).forEach(function (field) {
      if (mapping[field] !== undefined) return;
      if (COLUMN_ALIASES[field].indexOf(header) >= 0) {
        mapping[field] = idx;
        recognized++;
      }
    });
  });
  return { mapping: mapping, recognized: recognized };
}

function titleFallback(url, username) {
  if (url) {
    try {
      var host = new URL(url).hostname;
      if (host) return host;
    } catch (e) {}
  }
  return username || 'Imported entry';
}

/*
 * A raw TOTP column may carry a full otpauth:// URI (KeePassXC, Bitwarden) or
 * just the base32 secret (LastPass). Only those two shapes are imported; the
 * stored value is always a normalized otpauth:// URI, which is what the OTP
 * reader in this extension expects.
 */
function normalizeOtp(raw) {
  var value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (/^otpauth:\/\//i.test(value)) return value;
  var secret = value.replace(/\s+/g, '');
  // Base32 (RFC 4648 alphabet, optional padding) with a plausible length.
  if (/^[A-Za-z2-7]+=*$/.test(secret) && secret.replace(/=/g, '').length >= 8) {
    return (
      'otpauth://totp/' + encodeURIComponent('Imported') + '?secret=' + encodeURIComponent(secret)
    );
  }
  return '';
}

/*
 * Parses the whole CSV into importable entries.
 * Returns:
 *   { ok: true, header, mapping, entries, count }
 *   { ok: false, reason: 'empty' | 'header' }
 * The reason 'header' carries the unrecognized first row so the UI can show
 * what was seen.
 */
export function parseCsvImport(text) {
  var rows = parseCsv(text);
  if (!rows.length) return { ok: false, reason: 'empty' };
  var detection = detectColumns(rows[0]);
  if (detection.recognized < 2) {
    return { ok: false, reason: 'header', header: rows[0] };
  }
  var mapping = detection.mapping;
  var entries = [];

  rows.slice(1).forEach(function (cells) {
    if (!cells || !cells.length) return;
    var blank = true;
    for (var c = 0; c < cells.length; c++) {
      if (String(cells[c] == null ? '' : cells[c]).trim() !== '') {
        blank = false;
        break;
      }
    }
    if (blank) return;
    function valueOf(field) {
      var idx = mapping[field];
      if (idx === undefined || idx >= cells.length) return '';
      return String(cells[idx] == null ? '' : cells[idx]).trim();
    }
    var username = valueOf('username');
    var password = valueOf('password');
    // A row without either half is not a credential (folder headers, notes
    // rows in some exports) and is skipped silently.
    if (!username && !password) return;
    var url = valueOf('url');
    entries.push({
      title: valueOf('title') || titleFallback(url, username),
      url: url,
      userName: username,
      password: password,
      notes: valueOf('notes'),
      group: valueOf('group'),
      otp: normalizeOtp(valueOf('totp')),
    });
  });

  return {
    ok: true,
    header: rows[0].map(function (cell) {
      return String(cell == null ? '' : cell).trim();
    }),
    mapping: mapping,
    entries: entries,
    count: entries.length,
  };
}
