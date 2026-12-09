const test = require('node:test');
const assert = require('node:assert/strict');

const pkg = require('../package.json');
const {
  parseFacebookCookies,
  tryDecodeBase64CookiePayload,
  extractJsonObjectSequence,
} = require('../src/main/cookie-import.cjs');
const { parseImport } = require('../src/main/imports.cjs');

test('V8.1.60: version is 8.1.60', () => {
  assert.equal(pkg.version, '8.1.60');
});

test('V8.1.60: parseFacebookCookies decodes Base64 of semicolon-delimited JSON objects ({...};{...})', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const futureSec = nowSec + 86400 * 60;
  const objs = [
    { domain: '.facebook.com', expirationDate: futureSec + 0.25, hostOnly: false, httpOnly: true, name: 'datr', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: 'syntheticDatrVal12345' },
    { domain: '.facebook.com', expirationDate: futureSec + 0.5, hostOnly: false, httpOnly: true, name: 'sb', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: 'syntheticSbVal67890' },
    { domain: '.facebook.com', expirationDate: futureSec + 0.75, hostOnly: false, httpOnly: false, name: 'c_user', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: '61590000123456' },
    { domain: '.facebook.com', expirationDate: futureSec + 0.89, hostOnly: false, httpOnly: true, name: 'xs', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: '31%3AsyntheticXsTokenABCDEF%3A2%3A1790000000' },
    { domain: '.facebook.com', hostOnly: false, httpOnly: false, name: 'presence', path: '/', sameSite: 'unspecified', secure: true, session: true, storeId: '0', value: 'C%7B%22t3%22%3A%5B%5D%7D' },
  ];
  const semicolonJson = objs.map(o => JSON.stringify(o)).join(';');
  const b64Payload = Buffer.from(semicolonJson, 'utf8').toString('base64');

  // 1. Base64-encoded semicolon-delimited JSON
  assert.ok(tryDecodeBase64CookiePayload(b64Payload).startsWith('{"domain":'));
  const r1 = parseFacebookCookies(b64Payload, { nowSec });
  assert.equal(r1.format, 'base64-json-sequence');
  assert.equal(r1.cUser, '61590000123456');
  assert.equal(r1.cookies.length, 5);
  assert.equal(r1.cookies.find(c => c.name === 'xs').httpOnly, true);
  assert.equal(r1.cookies.find(c => c.name === 'xs').sameSite, 'None');
  assert.equal(r1.cookies.find(c => c.name === 'presence').expires, undefined);

  // 2. Raw unencoded semicolon-delimited JSON objects ({...};{...})
  const seq = extractJsonObjectSequence(semicolonJson);
  assert.equal(seq.length, 5);
  const r2 = parseFacebookCookies(semicolonJson, { nowSec });
  assert.equal(r2.format, 'json-sequence');
  assert.equal(r2.cUser, '61590000123456');

  // 3. Base64 of JSON array & Base64 of header string & optional base64: prefix
  const b64Array = 'base64:' + Buffer.from(JSON.stringify(objs), 'utf8').toString('base64');
  const r3 = parseFacebookCookies(b64Array, { nowSec });
  assert.equal(r3.format, 'base64-json-array');
  assert.equal(r3.cUser, '61590000123456');

  const b64Header = Buffer.from('c_user=61590000777777; xs=synthetic_b64_header_xs_token; datr=abc;', 'utf8').toString('base64');
  const r4 = parseFacebookCookies(b64Header, { nowSec });
  assert.equal(r4.format, 'base64-header-string');
  assert.equal(r4.cUser, '61590000777777');

  // 4. Works directly inside Google Sheets CSV / TSV Cookie column!
  const csv = [
    '账号名称,登录用户名,登录密码,二步验证,Facebook账号ID,Cookie,用途（可选）,导入日志',
    `Base64 Sheet Acc,b64@example.invalid,,,,${b64Payload},发布,`,
  ].join('\n');
  const sheetParsed = parseImport('accounts', csv);
  assert.equal(sheetParsed.errors.length, 0);
  assert.equal(sheetParsed.rows.length, 1);
  assert.equal(sheetParsed.rows[0].fbid, '61590000123456');
  assert.equal(sheetParsed.secretFlags[0].hasCookie, true);
  assert.equal(sheetParsed.accountSecrets[0].cookie, b64Payload);
});
