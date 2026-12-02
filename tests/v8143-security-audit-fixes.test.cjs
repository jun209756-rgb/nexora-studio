'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {pathToFileURL} = require('node:url');

const {validateBrowserExecutablePath, normalizeLegacyState} = require('../src/main/domain.cjs');
const {checkedName} = require('../src/main/backups.cjs');
const {decodePng} = require('../src/main/media.cjs');
const {toCSV} = require('../src/main/imports.cjs');
const {wrapImageFormula, buildRecordsCopyTSV} = require('../src/main/insights-engine.cjs');
const {redactText, createLogger} = require('../src/main/logger.cjs');
const {Vault} = require('../src/main/vault.cjs');
const {inspectPointSafety, diagnoseScreenWithAI, recordAiVisionRequest} = require('../src/main/browser-ai-vision.cjs');
const {normalizeNurturePost, normalizeNurtureJob, parseNurturePostsImport} = require('../src/main/nurture.cjs');
const {validatePostUrl, FacebookHTMLParser} = require('../src/main/background-collect.cjs');
const {validatePublishedLink} = require('../src/main/color-bg-publish.cjs');
const {groupSlugFromURL, onPublishTarget} = require('../src/main/browser-identity.cjs');
const {inferGroupSlugFromScan} = require('../src/main/browser-selectors.cjs');
const {assetPath} = require('../src/main/protocol.cjs');
const {warmUpBrowse} = require('../src/main/browser-warmup.cjs');
const {fetchDtsgToken, uploadPhoto, publishColorPost} = require('../src/main/color-post-adapter.cjs');

test('validateBrowserExecutablePath allows only standard Chromium executables and rejects arbitrary/UNC binaries', () => {
  assert.equal(validateBrowserExecutablePath(''), '');
  assert.equal(
    validateBrowserExecutablePath('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'),
    path.resolve('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  );
  assert.throws(() => validateBrowserExecutablePath('C:\\Windows\\System32\\cmd.exe'), /Chromium/);
  assert.throws(() => validateBrowserExecutablePath('C:\\Windows\\System32\\calc.exe'), /Chromium/);
  assert.throws(() => validateBrowserExecutablePath('\\\\evil-host\\share\\chrome.exe'), /网络共享/);
  assert.throws(() => validateBrowserExecutablePath('C:\\Chrome\\chrome.exe\n--bad'), /控制字符/);
});

test('normalizeLegacyState strips browserPath from imported backups/JSON', () => {
  const normalized = normalizeLegacyState({
    settings: {browserPath: 'C:\\Windows\\System32\\calc.exe', timezone: 'Europe/Athens'},
    chrome: 'C:\\evil\\chrome.exe',
  });
  assert.equal(normalized.settings.browserPath, '');
});

test('backups checkedName allows media assets only with safe extensions and blocks executables/traversal', () => {
  assert.equal(checkedName('manifest.json'), 'manifest.json');
  assert.equal(checkedName('workspace.json'), 'workspace.json');
  assert.equal(checkedName('credentials.enc'), 'credentials.enc');
  const hash = 'a'.repeat(64);
  assert.equal(checkedName(`media/${hash}.png`), `media/${hash}.png`);
  assert.equal(checkedName(`media/${hash}.mp4`), `media/${hash}.mp4`);
  assert.throws(() => checkedName(`media/${hash}.exe`), /不支持/);
  assert.throws(() => checkedName(`media/${hash}.html`), /不支持/);
  assert.throws(() => checkedName(`media/${hash}.svg`), /不支持/);
  assert.throws(() => checkedName('../evil.png'), /不安全/);
});

test('decodePng rejects oversized dimensions and decompression bombs safely', () => {
  function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, t, data, crc]);
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  // 1) Huge declared dimensions (20000x20000)
  const ihdrHuge = Buffer.alloc(13);
  ihdrHuge.writeUInt32BE(20000, 0);
  ihdrHuge.writeUInt32BE(20000, 4);
  ihdrHuge[8] = 8; // bitDepth
  ihdrHuge[9] = 6; // RGBA
  const hugePng = Buffer.concat([sig, pngChunk('IHDR', ihdrHuge), pngChunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(hugePng), /超过安全上限/);

  // 2) Truncated chunk length
  const badLen = Buffer.alloc(12);
  badLen.writeUInt32BE(999999, 0);
  badLen.write('IHDR', 4, 'ascii');
  assert.throws(() => decodePng(Buffer.concat([sig, badLen])), /越界/);

  // 3) Zlib bomb exceeding expected decoded size for 2x2 RGBA (expectedRaw = 2 * (8 + 1) = 18 bytes)
  const ihdrSmall = Buffer.alloc(13);
  ihdrSmall.writeUInt32BE(2, 0);
  ihdrSmall.writeUInt32BE(2, 4);
  ihdrSmall[8] = 8;
  ihdrSmall[9] = 6;
  const bombIdat = zlib.deflateSync(Buffer.alloc(1024 * 64, 0));
  const bombPng = Buffer.concat([sig, pngChunk('IHDR', ihdrSmall), pngChunk('IDAT', bombIdat), pngChunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(bombPng));
});

test('CSV and TSV sheet exports neutralize formula injection including -1+... and leading spaces', async () => {
  const csv = toCSV([
    {a: '-1+cmd|\' /C calc\'!A0', b: ' =HYPERLINK("https://evil.test")', c: '-42', d: '3.14'},
  ], ['a', 'b', 'c', 'd']);
  assert.ok(csv.includes("'-1+cmd"));
  assert.ok(csv.includes("' =HYPERLINK"));
  assert.ok(csv.includes(',-42,3.14'));

  const recTsv = buildRecordsCopyTSV([{
    id: 'r1',
    page: 'p1',
    target: '@page',
    post: 'post1',
    link: 'https://www.facebook.com/p1/posts/1',
    published: '2026-12-01T10:00:00Z',
    contentSnapshot: {caption: '=IMPORTXML("https://evil.test","//a")', known: true},
  }], {
    pages: [{id: 'p1', name: '-1+2'}],
    posts: [{id: 'post1', foreign: 'ok'}],
    settings: {timezone: 'Europe/Athens'},
  });
  const recCols = recTsv.tsv.split('\n')[1].split('\t');
  assert.equal(recCols[1], "'=IMPORTXML(\"https://evil.test\",\"//a\")");
  assert.equal(recCols[3], "'-1+2");
  assert.equal(wrapImageFormula('https://evil.test/a.png")&HYPERLINK("x'), '');
  assert.equal(wrapImageFormula('https://user:pass@evil.test/a.png'), '');
  assert.equal(wrapImageFormula('https://scontent.example.com/a.jpg'), '=IMAGE("https://scontent.example.com/a.jpg")');

  const gl = await import(pathToFileURL(path.resolve(__dirname, '../src/renderer/groups-library.mjs')).href);
  const tsv = gl.formatPoolGroupsForSheet([{
    id: '123',
    name: '=cmd|\' /C calc\'!A0',
    url: 'https://www.facebook.com/groups/123',
    avatar: 'https://evil.test/img.jpg")&HYPERLINK("x',
    memberCount: '+1+1',
  }]);
  const line = tsv.split('\n')[1].split('\t');
  assert.equal(line[0], '');
  assert.equal(line[3], "'=cmd|' /C calc'!A0");
  assert.equal(line[4], "'+1+1");
});

test('logger and vault scrub Basic auth, Gemini/Groq/Meta keys, and fb_dtsg tokens', () => {
  const sample = JSON.stringify({
    authorization: 'Basic dXNlcjpwYXNzMTIzNDU=',
    gemini: 'AIzaSyFakeSecretKey12345678901234567890',
    groq: 'gsk_1234567890abcdefghij1234567890',
    meta: 'EAAGm0PX4ZCpsBAFakeToken123456789012345',
    dtsg: 'fb_dtsg=AQG1234567890:1700000000&other=1',
  });
  const scrubbed = redactText(sample);
  assert.ok(!scrubbed.includes('dXNlcjpwYXNzMTIzNDU='));
  assert.ok(!scrubbed.includes('AIzaSyFakeSecretKey'));
  assert.ok(!scrubbed.includes('gsk_1234567890'));
  assert.ok(!scrubbed.includes('EAAGm0PX4ZCpsBAFakeToken'));
  assert.ok(!scrubbed.includes('AQG1234567890'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-sec-vault-'));
  try {
    const logger = createLogger({directory: dir, version: '8.1.44'});
    logger.error('测试日志 authorization="Basic c2VjcmV0OnBhc3M="', 'AIzaSyFakeSecretKey12345678901234567890');
    const items = logger.recent(10);
    assert.ok(!JSON.stringify(items).includes('c2VjcmV0OnBhc3M='));
    assert.ok(!JSON.stringify(items).includes('AIzaSyFakeSecretKey'));

    const fakeSafe = {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from(String(s), 'utf8'),
      decryptString: b => Buffer.from(b).toString('utf8'),
    };
    const vault = new Vault({dataDir: dir, safeStorage: fakeSafe});
    assert.throws(() => vault.saveKeys({meta: {'../evil': 'token'}}), /专页 ID/);
    const vRedacted = vault.redact('gsk_secretvalue12345678901234567890');
    assert.ok(!vRedacted.includes('gsk_secretvalue'));
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('AI vision safety gate fails closed, validates dismiss points, and strips query strings from logs', async () => {
  // Fail closed when evaluate throws
  const brokenPage = {evaluate: async () => { throw new Error('detached'); }};
  const res = await inspectPointSafety(brokenPage, 100, 100);
  assert.equal(res.safe, false);
  assert.equal(res.reason, 'safety-check-failed');

  // diagnoseScreenWithAI refuses dismiss click on dangerous element (e.g. Log Out)
  const fakePage = {
    url: () => 'https://www.facebook.com/?access_token=secret123',
    screenshot: async () => Buffer.from([137, 80, 78, 71]),
    viewportSize: () => ({width: 1000, height: 1000}),
    evaluate: async () => ({vw: 1000, vh: 1000, text: '退出登录', aria: 'Log Out'}),
  };
  const fakeAi = {
    locateUIElement: async () => ({
      text: JSON.stringify({
        status: 'popup',
        reason: '弹窗遮挡',
        dismissBox: [100, 100, 200, 200],
      }),
      model: 'mock',
      provider: 'gemini',
    }),
  };
  const diag = await diagnoseScreenWithAI(fakePage, fakeAi, {contextNote: '发布'});
  assert.equal(diag.ok, true);
  assert.equal(diag.status, 'popup');
  assert.equal(diag.dismiss, null);

  // Query string scrubbed in recordAiVisionRequest
  const logs = [];
  const fakeStore = {update: (_label, fn) => fn({logs})};
  recordAiVisionRequest({
    store: fakeStore,
    record: {
      pageUrl: 'https://www.facebook.com/groups/123?fb_dtsg=SECRET&c_user=1#frag',
      outcome: 'ok',
    },
  });
  assert.equal(logs[0].meta.pageUrl, 'https://www.facebook.com/groups/123');
});

test('nurture normalizers strip dangerous URLs and enforce import size limits', () => {
  const post = normalizeNurturePost({
    foreign: 'hello',
    promo: 'javascript:alert(1)',
    cover: 'file:///C:/Windows/win.ini',
  });
  assert.equal(post.promo, '');
  assert.equal(post.cover, '');

  const validPost = normalizeNurturePost({
    foreign: 'hello',
    promo: 'https://example.com/offer',
    cover: '1AbCdEfGhIjKlMnOpQrStUvWx',
  });
  assert.equal(validPost.promo, 'https://example.com/offer');
  assert.equal(validPost.cover, '1AbCdEfGhIjKlMnOpQrStUvWx');

  const job = normalizeNurtureJob({
    account: 'acc1',
    link: 'https://evil.example.com/groups/1/posts/2',
  });
  assert.equal(job.link, '');

  assert.throws(() => parseNurturePostsImport('a\n'.repeat(60000)), /上限/);
});

test('URL parsers reject non-443 ports, credentials, and deep JSON nesting', () => {
  assert.equal(validatePostUrl('https://www.facebook.com:8443/groups/123/posts/456').ok, false);
  assert.equal(validatePublishedLink('https://user:pass@www.facebook.com/groups/123/posts/456').ok, false);
  assert.equal(validatePublishedLink('https://www.facebook.com:8443/groups/123/posts/456').ok, false);
  assert.equal(groupSlugFromURL('https://www.facebook.com:8443/groups/testslug'), '');
  assert.equal(onPublishTarget('https://user:pass@www.facebook.com/groups/123', {target: '123'}, {}), false);
  assert.deepEqual(inferGroupSlugFromScan({currentURL: 'https://user:pass@www.facebook.com/groups/abc'}, {target: '123'}), []);

  // Deeply nested JSON does not overflow call stack
  let deep = {val: 1};
  for (let i = 0; i < 300; i++) deep = {child: deep};
  const parser = new FacebookHTMLParser('https://www.facebook.com/groups/123/posts/456');
  assert.doesNotThrow(() => parser.walkJson(deep));
});

test('protocol assetPath rejects sibling prefix directory escapes', () => {
  const base = path.resolve(os.tmpdir(), 'muse-proto-test');
  assert.throws(() => assetPath({hostname: 'app', pathname: '/%2e%2e/renderer-evil/x.js'}, base), /无效的资源路径/);
  assert.throws(() => assetPath({hostname: 'app', pathname: '/assets/%2e%2e/secret.txt'}, base), /无效的资源路径/);
  assert.throws(() => assetPath(new URL('muse://app/assets/'), base), /无效的资源路径/);
});

test('warmUpBrowse refuses Facebook open-redirect /l.php and /logout links', async () => {
  const visited = [];
  const fakePage = {
    goto: async url => { visited.push(url); },
    goBack: async () => {},
    mouse: {wheel: async () => {}},
    evaluate: async () => 'https://www.facebook.com/l.php?u=https%3A%2F%2Fevil.example',
  };
  const r = await warmUpBrowse(fakePage, {sleep: async () => {}, full: true});
  assert.equal(r.openedPost, false);
  assert.ok(!visited.some(u => u.includes('/l.php')));
});

test('color-post-adapter redacts fb_dtsg tokens from network error messages', async () => {
  const fakeReq = {
    get: async () => { throw new Error('connect failed fb_dtsg=AQGSecretToken9876543210:1700000000'); },
    post: async () => { throw new Error('POST https://www.facebook.com/upload?fb_dtsg=AQGSecretToken9876543210:1700000000 failed'); },
  };
  const tokRes = await fetchDtsgToken(fakeReq, {cacheKey: 'k1'});
  assert.equal(tokRes.ok, false);
  assert.ok(!tokRes.error.includes('AQGSecretToken9876543210'));

  const upRes = await uploadPhoto(fakeReq, {
    actorId: '1234567890',
    token: 'AQGSecretToken9876543210:1700000000',
    file: {filename: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff])},
  });
  assert.equal(upRes.ok, false);
  assert.ok(!upRes.error.includes('AQGSecretToken9876543210'));

  const okTokenCache = new Map([['k2', {token: 'AQGSecretToken9876543210:1700000000', fetchedAt: Date.now()}]]);
  const pubRes = await publishColorPost({
    request: fakeReq,
    text: 'hello',
    bgId: '1234567890',
    actorId: '1234567890',
    pageId: '1234567890',
    cacheKey: 'k2',
    tokenCache: {get: k => okTokenCache.get(k)?.token || '', set: () => {}},
  });
  assert.equal(pubRes.ok, false);
  assert.ok(!pubRes.error.includes('AQGSecretToken9876543210'));
});

const {AIService} = require('../src/main/ai.cjs');
const {isSensitiveBrowserPage, locateTargetWithAI} = require('../src/main/browser-ai-vision.cjs');

test('AIService automatically round-robin rotates across healthy Gemini keys', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-sec-rot-'));
  try {
    const fakeSafe = {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from(String(s), 'utf8'),
      decryptString: b => Buffer.from(b).toString('utf8'),
    };
    const vault = new Vault({dataDir: dir, safeStorage: fakeSafe});
    vault.saveKeys({gemini: ['AIzaTestKeyRotationAlpha0001', 'AIzaTestKeyRotationBeta0002', 'AIzaTestKeyRotationGamma0003']});
    const usedKeys = [];
    t.mock.method(globalThis, 'fetch', async (_url, opts) => {
      usedKeys.push(opts.headers['x-goog-api-key']);
      return new Response(JSON.stringify({candidates: [{content: {parts: [{text: 'ok'}]}}]}), {status: 200, headers: {'content-type': 'application/json'}});
    });
    const store = {read: () => ({settings: {geminiModel: 'gemini-3.5-flash'}})};
    const ai = new AIService({store, vault});
    await ai.generate('gemini', 'ping 1');
    await ai.generate('gemini', 'ping 2');
    await ai.generate('gemini', 'ping 3');
    assert.deepEqual(usedKeys, ['AIzaTestKeyRotationAlpha0001', 'AIzaTestKeyRotationBeta0002', 'AIzaTestKeyRotationGamma0003']);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Vault tracks key aging, reports overdue rotation, supports atomic rotate and reencrypt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-sec-vrot-'));
  try {
    let encryptCalls = 0;
    const fakeSafe = {
      isEncryptionAvailable: () => true,
      encryptString: s => { encryptCalls++; return Buffer.from(String(s), 'utf8'); },
      decryptString: b => Buffer.from(b).toString('utf8'),
    };
    const vault = new Vault({dataDir: dir, safeStorage: fakeSafe});
    vault.saveKeys({gemini: ['AIzaOldKeyForRotation1111'], groq: ['gsk_OldGroqKeyForRotation2222']});
    // Backdate metadata to simulate an aged key (> 90 days)
    const raw = vault.readAll();
    const oldIso = new Date(Date.now() - 100 * 86400000).toISOString();
    raw.keys.keyMeta.gemini['1111'] = {addedAt: oldIso};
    vault.replaceAll(raw);
    const st1 = vault.status(90);
    assert.equal(st1.keys.geminiDetails[0].rotationDue, true);
    assert.equal(st1.keys.rotationSummary.dueCount, 1);

    // Atomic single-key rotation replaces old key, clears overdue status, records rotatedAt
    vault.saveKeys({rotateGemini: {oldLast4: '1111', newKey: 'AIzaBrandNewKeyRotated9999'}});
    const st2 = vault.status(90);
    assert.equal(st2.keys.gemini, 1);
    assert.equal(st2.keys.geminiDetails[0].last4, '9999');
    assert.equal(st2.keys.geminiDetails[0].rotationDue, false);
    assert.ok(st2.keys.geminiDetails[0].rotatedAt);

    const beforeReenc = encryptCalls;
    vault.reencrypt();
    assert.equal(encryptCalls, beforeReenc + 1);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('AI vision privacy guard blocks screenshots on login/password/sensitive pages and when disabled in settings', async () => {
  let aiCalled = false;
  let screenshotCalled = false;
  const loginPage = {
    url: () => 'https://www.facebook.com/login/?next=abc',
    screenshot: async () => { screenshotCalled = true; return Buffer.from([137, 80, 78, 71]); },
    evaluate: async () => ({sensitive: false}),
  };
  const fakeAi = {
    hasAssistKey: () => true,
    locateUIElement: async () => { aiCalled = true; return {text: '{"status":"normal"}'}; },
  };
  const sens = await isSensitiveBrowserPage(loginPage);
  assert.equal(sens.sensitive, true);
  assert.equal(sens.kind, 'login');

  const diag = await diagnoseScreenWithAI(loginPage, fakeAi, {settings: {aiVisionSendScreenshot: true, aiVisionBlockSensitivePages: true}});
  assert.equal(diag.ok, true);
  assert.equal(diag.status, 'login');
  assert.equal(diag.provider, 'local-privacy-guard');
  assert.equal(aiCalled, false);
  assert.equal(screenshotCalled, false);

  const normalPage = {
    url: () => 'https://www.facebook.com/groups/123',
    screenshot: async () => { screenshotCalled = true; return Buffer.from([137, 80, 78, 71]); },
    evaluate: async () => ({sensitive: false}),
  };
  const diagDisabled = await diagnoseScreenWithAI(normalPage, fakeAi, {settings: {aiVisionSendScreenshot: false, aiVisionBlockSensitivePages: true}});
  assert.equal(diagDisabled.ok, false);
  assert.equal(diagDisabled.status, 'disabled');
  assert.equal(screenshotCalled, false);

  const locBlocked = await locateTargetWithAI(loginPage, fakeAi, {goal: 'click', settings: {aiVisionSendScreenshot: true, aiVisionBlockSensitivePages: true}});
  assert.equal(locBlocked.ok, false);
  assert.equal(locBlocked.reason, 'sensitive-page-blocked');
});

test('background-preload does not expose main-world bridge and enforces event.isTrusted; main.cjs stages account imports & blocks proto keys', () => {
  const preloadSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/background-preload.cjs'), 'utf8');
  assert.ok(!preloadSrc.includes('exposeInMainWorld'));
  assert.ok(preloadSrc.includes('event.isTrusted'));

  const mainSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/main.cjs'), 'utf8');
  assert.ok(!mainSrc.includes('picker-observer.js'));
  assert.ok(mainSrc.includes('stagedAccountImports'));
  assert.ok(mainSrc.includes('hasUnsafeProtoKey'));
});

test('re-audit hardening: thumbnail CSP & media URL gate, dead picker-observer removed, groupLinkOf HTTPS Facebook only, CI persist-credentials false', async () => {
  const thumbHtml = fs.readFileSync(path.resolve(__dirname, '../assets/thumbnail.html'), 'utf8');
  assert.ok(thumbHtml.includes('Content-Security-Policy'));
  const thumbJs = fs.readFileSync(path.resolve(__dirname, '../assets/thumbnail.js'), 'utf8');
  assert.ok(thumbJs.includes('muse:\\/\\/media\\/[a-f0-9]{64}'));
  assert.equal(fs.existsSync(path.resolve(__dirname, '../assets/picker-observer.js')), false);

  const ciYml = fs.readFileSync(path.resolve(__dirname, '../.github/workflows/security-ci.yml'), 'utf8');
  assert.ok(ciYml.includes('persist-credentials: false'));

  const gl = await import(pathToFileURL(path.resolve(__dirname, '../src/renderer/groups-library.mjs')).href);
  assert.equal(gl.groupLinkOf({id: '12345', url: 'http://evil.example/groups/12345'}), 'https://www.facebook.com/groups/12345');
  assert.equal(gl.groupLinkOf({id: '12345', url: 'https://user:pass@www.facebook.com/groups/12345'}), 'https://www.facebook.com/groups/12345');
  assert.equal(gl.groupLinkOf({id: '12345', url: 'https://www.facebook.com/groups/12345'}), 'https://www.facebook.com/groups/12345');
});
