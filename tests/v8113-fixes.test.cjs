'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const {assessPageHomeCheck} = require('../src/main/browser-preflight.cjs');
const {CREATE_ENTRY_TEXT, matchCreateEntryText, scanCreateEntry} = require('../src/main/browser-selectors.cjs');
const {
  parseActorIdFromMeHtml,
  fetchLiveActorId,
  parseUploadResponseText,
  parseStoryCreateResponseText,
  fetchDtsgToken,
} = require('../src/main/color-post-adapter.cjs');
const {MediaService, avatarTokens} = require('../src/main/media.cjs');
const {createDomain, defaultState} = require('../src/main/domain.cjs');
const {
  warmUpBrowse,
  clampWarmUpDurationMs,
  randomizeDuration,
  DEFAULT_WARMUP_DURATION_MS,
} = require('../src/main/browser-warmup.cjs');

// 1. Preflight & multilingual create-entry fixes (Saintvasilije02 group-post fix)
test('preflight: page-home allows group target with warning when session identity is page', () => {
  const res = assessPageHomeCheck({
    onTarget: true,
    sessionIdentity: 'page',
    articleCount: 3,
    canCreatePost: false,
    groupTarget: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.warning, 'page-home-entry-unconfirmed-group-target');

  // Publishing directly to @page still requires create-post entry when feed articles exist.
  const pageRes = assessPageHomeCheck({
    onTarget: true,
    sessionIdentity: 'page',
    articleCount: 3,
    canCreatePost: false,
    groupTarget: false,
  });
  assert.equal(pageRes.ok, false);
  assert.match(pageRes.error, /创建帖子/);
});

test('selectors: create-entry regex covers Serbian Latin/Cyrillic and Chinese variants', () => {
  for (const label of [
    'Write something...',
    "What's on your mind?",
    'Šta vam je na umu?',
    'Što vam je na umu',
    'O čemu razmišljate?',
    'Napišite nešto...',
    'Шта вам је на уму?',
    'Напишите нешто',
    '发布帖子',
    '你在想什么？',
  ]) {
    assert.equal(matchCreateEntryText(label), true, `should match: ${label}`);
  }
  assert.ok(scanCreateEntry.toString().includes(CREATE_ENTRY_TEXT.source));
});

// 2. Colored-background direct publishing (Extensions.7z V2.0.2 parity)
test('color-post-adapter: parses live actorId from /me HTML and supports fallback', async () => {
  const html = '...{"USER_ID":"61579","actorId":"100092016173950","name":"Page"}...';
  assert.equal(parseActorIdFromMeHtml(html), '100092016173950');

  const req = {
    get: async () => ({ok: () => true, status: () => 200, text: async () => html}),
  };
  const live = await fetchLiveActorId(req, {fallbackActorId: '106030242480926'});
  assert.equal(live.ok, true);
  assert.equal(live.actorId, '100092016173950');
  assert.equal(live.source, 'me-html');

  const failingReq = {
    get: async () => ({ok: () => false, status: () => 500, text: async () => ''}),
  };
  const fb = await fetchLiveActorId(failingReq, {fallbackActorId: '106030242480926'});
  assert.equal(fb.ok, true);
  assert.equal(fb.actorId, '106030242480926');
  assert.equal(fb.source, 'fallback');
});

test('color-post-adapter: handles anti-hijack prefix, fbid/photoID, NDJSON story URL, and DOM token fallback', async () => {
  assert.equal(parseUploadResponseText('for (;;);{"payload":{"photoID":"9876543210"}}').photoId, '9876543210');
  assert.equal(parseUploadResponseText('for (;;);{"payload":{"fbid":"1122334455"}}').photoId, '1122334455');

  const ndjson = 'for (;;);{"data":{"story_create":{"story":{"wwwURL":"https://www.facebook.com/groups/659134217284065/posts/999888777/"}}}}\n{"extensions":{}}';
  const parsed = parseStoryCreateResponseText(ndjson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url, 'https://www.facebook.com/groups/659134217284065/posts/999888777/');

  const failingReq = {
    get: async () => ({ok: () => false, status: () => 403, text: async () => ''}),
  };
  const domToken = await fetchDtsgToken(failingReq, {readDomToken: async () => 'NAfDomFallbackToken123:456'});
  assert.equal(domToken.ok, true);
  assert.equal(domToken.token, 'NAfDomFallbackToken123:456');
});

// 3. Account avatar fetch via Account ID + App Token (Google Sheets style)
test('media: syncAvatars for accounts falls back to App Token Graph picture URL', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8113-avatar-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const state = defaultState();
  state.accounts.push({id: 'acc_1', name: 'Miranda Hobson', fbid: '615794229298881'});
  const store = {read: () => structuredClone(state), update: (_label, fn) => fn(state)};
  const vault = {getKeys: () => ({appToken: '123456|secret_xyz'}), redact: String};
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
    0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
    0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
  ]);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    const auth = init.headers?.Authorization || init.headers?.authorization || '';
    calls.push({url: href, auth});
    // Public Graph reads fail (no token).
    if (href.includes('graph.facebook.com') && !auth && !href.includes('access_token=')) {
      return new Response('{"error":{"message":"OAuthException"}}', {status: 400, headers: {'content-type': 'application/json'}});
    }
    // Graph JSON metadata response with App Token.
    if (href.includes('graph.facebook.com') && href.includes('redirect=false')) {
      return new Response(JSON.stringify({data: {url: 'https://scontent.xx.fbcdn.net/v/t1/avatar.png', is_silhouette: false}}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    // Actual CDN image download.
    return new Response(pngBytes, {status: 200, headers: {'content-type': 'image/png'}});
  };

  assert.deepEqual(avatarTokens('accounts', '615794229298881', vault.getKeys()), ['123456|secret_xyz']);
  t.mock.method(globalThis, 'fetch', fetchImpl);
  const media = new MediaService({store, dataDir: dir, google: {}, vault, imageTools: {thumbnail: async () => pngBytes}, emit: () => {}, catalog: {items: []}});
  const res = await media.syncAvatars(['acc_1'], 'accounts');
  assert.equal(res.results[0].status, 'succeeded');
  assert.ok(state.accounts[0].avatarMedia, 'account avatarMedia should be cached');
  assert.ok(calls.some(c => c.auth.includes('123456|secret_xyz') || c.url.includes('access_token=')));
});

test('media: public silhouette does not poison App Token direct redirect fallback', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8113-avatar-sil-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const state = defaultState();
  state.accounts.push({id: 'acc_2', name: 'Test User', fbid: '615794229298882'});
  const store = {read: () => structuredClone(state), update: (_label, fn) => fn(state)};
  const vault = {getKeys: () => ({appToken: '2712477385668128|fixture_secret'}), redact: String};
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=', 'base64');

  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    const auth = init.headers?.Authorization || init.headers?.authorization || '';
    // Public no-token redirect=false returns silhouette.
    if (href.includes('graph.facebook.com') && href.includes('redirect=false') && !auth && !href.includes('access_token=')) {
      return new Response(JSON.stringify({data: {url: 'https://scontent.xx.fbcdn.net/sil.png', is_silhouette: true}}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    // Token redirect=false fails (simulates endpoint mismatch), forcing direct ?width=200&height=200&access_token=... fallback.
    if (href.includes('graph.facebook.com') && href.includes('redirect=false')) {
      return new Response('{"error":{"message":"unsupported"}}', {status: 400, headers: {'content-type': 'application/json'}});
    }
    // Direct Google-Sheets-style ?width=200&height=200&access_token=... returns image bytes.
    if (href.includes('access_token=')) {
      return new Response(pngBytes, {status: 200, headers: {'content-type': 'image/png'}});
    }
    return new Response('{"error":{"message":"denied"}}', {status: 400, headers: {'content-type': 'application/json'}});
  };

  t.mock.method(globalThis, 'fetch', fetchImpl);
  const media = new MediaService({store, dataDir: dir, google: {}, vault, imageTools: {thumbnail: async () => pngBytes}, emit: () => {}, catalog: {items: []}});
  const res = await media.syncAvatars(['acc_2'], 'accounts');
  assert.equal(res.results[0].status, 'succeeded');
  assert.ok(state.accounts[0].avatarMedia);
});

// 4. Active identity avatar resolution on Account cards
test('binding: activeIdentityAvatarEntity shows Page avatar when switched to Page and personal avatar when personal', async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'binding.mjs')).href);
  const page = {id: '106030242480926', actingId: '100092016173950', name: 'Манастир Тумане у мом срцу', avatarMedia: 'sha_page_avatar'};
  const account = {
    id: 'acc_1',
    name: 'Miranda Hobson',
    fbid: '615794229298881',
    avatarMedia: 'sha_personal_avatar',
    currentIdentity: {type: 'page', id: '100092016173950', name: 'Манастир Тумане у мом срцу'},
  };
  const activePage = mod.activeIdentityAvatarEntity(account, [page]);
  assert.equal(activePage.avatarMedia, 'sha_page_avatar');
  assert.equal(activePage.name, 'Манастир Тумане у мом срцу');

  const personalAccount = {...account, currentIdentity: {type: 'personal', id: '615794229298881', name: 'Miranda Hobson'}};
  const activePersonal = mod.activeIdentityAvatarEntity(personalAccount, [page]);
  assert.equal(activePersonal.avatarMedia, 'sha_personal_avatar');
  assert.equal(activePersonal.name, 'Miranda Hobson');
});

// 5. Realistic randomized warm-up browsing of Facebook Home feed
test('warmup: randomizeDuration varies within preset ±25% and warmUpBrowse browses Home feed posts', async () => {
  assert.equal(clampWarmUpDurationMs(undefined), DEFAULT_WARMUP_DURATION_MS);
  assert.equal(clampWarmUpDurationMs(60000), 60000);
  assert.equal(clampWarmUpDurationMs(99999999), 30 * 60 * 1000);

  const low = randomizeDuration(40000, {jitterRatio: 0.25, rng: () => 0});
  const mid = randomizeDuration(40000, {jitterRatio: 0.25, rng: () => 0.5});
  const high = randomizeDuration(40000, {jitterRatio: 0.25, rng: () => 1});
  assert.equal(low, 30000);
  assert.equal(mid, 40000);
  assert.equal(high, 50000);

  const visited = [];
  let wheelCount = 0, goBackCount = 0;
  const page = {
    goto: async url => { visited.push(url); },
    goBack: async () => { goBackCount++; },
    mouse: {wheel: async () => { wheelCount++; }},
    evaluate: async () => [
      'https://www.facebook.com/groups/659134217284065/posts/111111/',
      'https://www.facebook.com/page/posts/222222/',
    ],
  };
  const out = await warmUpBrowse(page, {
    sleep: async () => {},
    step: async () => {},
    full: true,
    targetDurationMs: 30000,
    jitterRatio: 0.25,
    rng: () => 0.5,
  });
  assert.equal(out.targetMs, 30000);
  assert.equal(out.actualMs, 30000);
  assert.equal(out.openedPost, true);
  assert.ok(out.openedCount >= 1);
  assert.equal(visited[0], 'https://www.facebook.com/');
  assert.ok(visited.includes('https://www.facebook.com/groups/659134217284065/posts/111111/'));
  assert.ok(wheelCount >= 6);
  assert.ok(goBackCount >= 1);

  // Domain saves warmUpDurationMs properly.
  const s = defaultState();
  const domain = createDomain({read: () => structuredClone(s), update: (_l, fn) => fn(s)});
  domain.saveSettings({warmUpDurationMs: 90000});
  assert.equal(s.settings.warmUpDurationMs, 90000);
});

// 6. Settings Center horizontal tabs + App Token + warmUpDurationMs UI
test('settings UI: horizontal tab bar, App Token card, and warmUpDurationMs control are wired', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Settings.jsx'), 'utf8');
  assert.ok(src.includes('settings-tab-bar'));
  assert.ok(src.includes('role="tablist"'));
  assert.ok(src.includes("saveSecrets(e,['appToken'])"));
  assert.ok(src.includes('warmUpDurationMs'));
});
