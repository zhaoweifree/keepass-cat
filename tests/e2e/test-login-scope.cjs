/*
 * Login-scope rules, as pure functions.
 *
 * loginUrlRank answers "same site?" and is used to stay silent when the password
 * is already stored. loginScopeRank answers "may this overwrite that entry?" and
 * is deliberately stricter: one domain can host several systems behind different
 * paths that share the username `admin`, and matching those by site alone made
 * one system's password replace another's.
 *
 *   node tests/e2e/test-login-scope.cjs
 */
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' | ' + detail : ''));
  if (!ok) failures++;
}

(async () => {
  const { loginScopeRank, loginUrlRank } = await import(
    pathToFileURL(path.resolve(__dirname, '..', '..', 'src', 'lib', 'matchLevel.js')).href
  );

  // The reported case: two systems, one domain, same username.
  check(
    'different systems on one domain are out of scope (subdomain + path)',
    loginScopeRank('https://mm.cat.com/from', 'https://xc-dp.cat.com/mcrp/') === 0
  );
  check(
    'sibling paths on one host are out of scope',
    loginScopeRank('https://mm.cat.com/from/', 'https://mm.cat.com/to/') === 0
  );
  check(
    'a site-wide entry on a non-canonical host does not cover another host',
    loginScopeRank('https://xc-dp.cat.com/', 'https://mm.cat.com/from') === 0
  );

  // The same account as the extension must still recognise it.
  check(
    'the login page of a saved path is in scope',
    loginScopeRank('https://xc-dp.cat.com/mcrp/login', 'https://xc-dp.cat.com/mcrp/') === 2
  );
  check(
    'a site-wide entry covers every path of its host',
    loginScopeRank('https://xc-dp.cat.com/mcrp/', 'https://xc-dp.cat.com/') === 2
  );
  check(
    'query noise does not create a new scope',
    loginScopeRank('https://www.smzdm.com/login', 'https://www.smzdm.com/login?step=2') === 3
  );
  check(
    'trailing slash does not create a new scope',
    loginScopeRank('https://www.smzdm.com/login/', 'https://www.smzdm.com/login') === 3
  );

  // Sites that keep the form on a login subdomain: still one account.
  check(
    'canonical site entry covers its login subdomain',
    loginScopeRank('https://zhiyou.smzdm.com/user/login/', 'https://www.smzdm.com/') === 2
  );
  check(
    'a non-login page on a subdomain is not covered',
    loginScopeRank('https://zhiyou.smzdm.com/dashboard', 'https://www.smzdm.com/') === 0
  );
  check(
    'two site-wide URLs on one site share the entry',
    loginScopeRank('https://www.cat.com/', 'https://mm.cat.com/') === 1
  );

  // Guard rails around the old behaviour.
  check(
    'localhost fixtures keep working',
    loginScopeRank('http://127.0.0.1:8961/login', 'http://127.0.0.1:8961/') === 2
  );
  check('unrelated domains never match', loginScopeRank('https://a.example/', 'https://b.test/') === 0);
  check('empty input is not a scope', loginScopeRank('', 'https://a.example/') === 0);

  // The loose rank still reports one site, which is what silence uses.
  check(
    'site rank stays loose for the duplicate check',
    loginUrlRank('https://mm.cat.com/from', 'https://xc-dp.cat.com/mcrp/') === 1
  );

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('FAILED: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
