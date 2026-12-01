/*
 * Builds the fixture vault used by test-capture-dedupe.cjs.
 *
 * The bare kdbxweb dist has no Argon2 implementation, so the file uses AES-KDF
 * — a KDBX4 KDF the extension reads natively. Re-run this only when the fixture
 * entries or the port change; the generated file is committed.
 *
 *   node tests/e2e/make-vault.cjs [out.kdbx] [port]
 */
const fs = require('fs');
const path = require('path');
const kdbxweb = require(path.resolve(__dirname, '..', '..', 'node_modules', 'kdbxweb', 'dist', 'kdbxweb.js'));

const OUT = process.argv[2] || path.resolve(__dirname, 'fixtures', 'dedupe.kdbx');
const PORT = process.argv[3] || 8961;

const entries = [
  // Saved with the bare root URL: a login at /login must still count as the
  // same account (site-level match, not string equality).
  {
    title: 'Local dup', user: 'dup-user', pass: 'dup-pass', url: `http://127.0.0.1:${PORT}/`,
    // Long enough that dropping it from the session mirror is measurable: the
    // slim/full split is what test-capture-dedupe.cjs asserts after unlocking.
    notes: 'mirror slim note. '.repeat(400),
  },
  // Same account, older password: a login with a new password must prompt as
  // an UPDATE, not as a duplicate and not as a brand-new entry.
  { title: 'Local update', user: 'upd-user', pass: 'old-pass', url: `http://127.0.0.1:${PORT}/` },
];

(async () => {
  const cred = new kdbxweb.Credentials(kdbxweb.ProtectedValue.fromString('e2e-master-pass'));
  const db = kdbxweb.Kdbx.create(cred, 'E2E');
  const group = db.createGroup(db.getDefaultGroup(), 'Web');
  for (const e of entries) {
    const entry = db.createEntry(group);
    entry.fields.set('Title', e.title);
    entry.fields.set('UserName', e.user);
    entry.fields.set('Password', kdbxweb.ProtectedValue.fromString(e.pass));
    entry.fields.set('URL', e.url);
    if (e.notes) entry.fields.set('Notes', e.notes);
  }
  db.setKdf(kdbxweb.Consts.KdfId.Aes);
  const buf = await db.save();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(buf));
  console.log('wrote ' + OUT + ' (' + fs.statSync(OUT).size + ' bytes)');
})();
