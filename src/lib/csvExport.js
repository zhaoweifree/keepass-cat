/*
 * CSV export in Chrome's password-export format.
 *
 * The exact header Chrome uses is `name,url,username,password,note` — quoted
 * per RFC 4180 with CRLF line endings, which is what Chrome itself produces
 * and what its own import accepts back. The parser on the import side
 * (csvImport.js) recognises this header through the shared alias table, so a
 * file exported here can be re-imported round-trip.
 */

function csvCell(value) {
  var text = String(value == null ? '' : value);
  // Quote when the field carries a comma, a quote, a newline or a CR; Chrome
  // also quotes conservatively around leading/trailing spaces.
  if (/[",\r\n]/.test(text) || text !== text.trim()) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

/*
 * rows: [{ title, url, userName, password, notes }]
 * Returns the full CSV text (header included, CRLF, no BOM — Chrome does not
 * write one and Excel opens UTF-8 CSVs correctly without it either).
 */
export function buildChromeCsv(rows) {
  var lines = ['name,url,username,password,note'];
  (rows || []).forEach(function (row) {
    lines.push(
      [
        csvCell(row.title),
        csvCell(row.url),
        csvCell(row.userName),
        csvCell(row.password),
        csvCell(row.notes),
      ].join(',')
    );
  });
  return lines.join('\r\n') + '\r\n';
}
