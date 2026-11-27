/*
 * Minimal RFC 4180 CSV parser for the import feature.
 *
 * Handles quoted fields (embedded commas, escaped double quotes), newlines
 * inside quoted fields, CRLF and LF line endings, and a UTF-8 BOM. Browser
 * password exports (Chrome, Edge, Firefox, Safari/1Password, Bitwarden,
 * LastPass, KeePassXC) all stay inside this subset; the only thing this
 * parser deliberately does not support is alternate delimiters (semicolons
 * etc.) — no password manager produces those.
 */
function parseCsv(text) {
  if (typeof text !== 'string' || !text.length) return [];
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  var rows = [];
  var row = [];
  var field = '';
  var inQuotes = false;
  var quotedField = false;

  function endField() {
    row.push(field);
    field = '';
    quotedField = false;
  }

  function endRow() {
    endField();
    // A completely blank line parses as [''] — drop it, but keep any row that
    // carries real (possibly empty) columns.
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  }

  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        // A doubled quote inside a quoted field is one literal quote.
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    // An opening quote at the start of a field begins a quoted field; a quote
    // in the middle of an unquoted field is kept literally (lenient, per most
    // CSV readers).
    if (ch === '"' && field === '' && !quotedField) {
      inQuotes = true;
      quotedField = true;
      continue;
    }
    if (ch === ',') {
      endField();
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text.charAt(i + 1) === '\n') i++;
      endRow();
      continue;
    }
    field += ch;
  }
  // The last row: only when the text did not end on a line break.
  if (field !== '' || row.length) endRow();
  return rows;
}

export { parseCsv };
