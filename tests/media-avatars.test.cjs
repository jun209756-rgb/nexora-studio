'use strict';
// Avatar sync coverage added in V7.2.3: accounts never had a sync path at
// all, and a page without a custom picture used to fail instead of reporting
// "no custom picture".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {MediaService} = require('../src/main/media.cjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=', 'base64');
const json = value => new Response(JSON.stringify(value), {status: 200, headers: {'content-type': 'application/json'}});
const plainStore = initial => {let state = structuredClone(initial); return {read: () => structuredClone(state), update: (label, mutate) => {const next = structuredClone(state); mutate(next); state = next; return structuredClone(state);}};};

function makeMedia(t, {keys, accounts = [], pages = []} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-avatar-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const savedKeys = [];
  const vault = {
    getKeys: () => structuredClone(keys),
    saveKeys: patch => {savedKeys.push(patch); for (const [k, v] of Object.entries(patch.meta || {})) keys.meta[k] = v;},
    redact: v => String(v ?? ''),
  };
  const store = plainStore({pages, groups: [], accounts, settings: {graphVersion: 'v27.0'}, media: []});
  const media = new MediaService({store, dataDir: dir, google: {}, vault, imageTools: {thumbnail: async () => PNG}, emit: () => {}, catalog: {items: []}});
  return {media, store, vault, savedKeys};
}

test('account avatars sync without a token and cache locally', async t => {
  const {media, store} = makeMedia(t, {keys: {userToken: 'user-token', meta: {}, pagePicture: ''}, accounts: [{id: 'acc1', name: '工作账号', fbid: '100000000000001', avatarError: '旧报错'}]});
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('graph.facebook.com')) return json({data: {url: 'https://scontent.fbcdn.net/pic.jpg', is_silhouette: false}});
    return new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  });
  const result = await media.syncAvatars(['acc1'], 'accounts');
  assert.deepEqual(result.results.map(r => r.status), ['succeeded']);
  const row = store.read().accounts[0];
  assert.match(row.avatarMedia, /^[a-f0-9]{64}$/);
  assert.equal(row.avatarError, '');
  assert.ok(row.avatarSyncedAt);
});

test('account avatar sync explains a missing Facebook ID or unavailable public picture instead of failing silently', async t => {
  // No mock would hit the real Graph API here; pin the restricted answer.
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('graph.facebook.com')) return new Response(JSON.stringify({error: {message: 'OAuthException', code: 190}}), {status: 400, headers: {'content-type': 'application/json'}});
    return new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  });
  const noId = makeMedia(t, {keys: {userToken: 'user-token', meta: {}, pagePicture: ''}, accounts: [{id: 'acc1', name: '无 ID 账号'}]});
  const r1 = await noId.media.syncAvatars(['acc1'], 'accounts');
  assert.equal(r1.results[0].status, 'failed');
  assert.match(r1.results[0].message, /Facebook 账号 ID/);
  const noToken = makeMedia(t, {keys: {userToken: '', meta: {}, pagePicture: ''}, accounts: [{id: 'acc1', name: '无 Token 账号', fbid: '100000000000001'}]});
  const r2 = await noToken.media.syncAvatars(['acc1'], 'accounts');
  assert.equal(r2.results[0].status, 'failed');
  assert.match(r2.results[0].message, /无需 Token/);
});

test('a page without a custom picture reports no_avatar and clears the old error', async t => {
  const {media, store} = makeMedia(t, {keys: {userToken: '', meta: {'111': 'page-token'}, pagePicture: ''}, pages: [{id: '111', name: '测试专页', avatarError: '旧报错'}]});
  t.mock.method(globalThis, 'fetch', async () => json({data: {url: 'https://scontent.fbcdn.net/pic.jpg', is_silhouette: true}}));
  const result = await media.syncAvatars(['111'], 'pages');
  assert.deepEqual(result.results.map(r => r.status), ['no_avatar']);
  assert.equal(store.read().pages[0].avatarError, '');
  assert.ok(store.read().pages[0].avatarSyncedAt);
});


// V8.1.3: fetchPageTokens was removed with the per-page token card —
// there is no UI left to set or auto-fetch per-page tokens.

// V7.2.4: a public page exposes its picture by ID alone. The token is only
// a fallback for restricted pages, never a precondition.
test('a public page avatar syncs by ID with no token saved at all', async t => {
  const {media, store} = makeMedia(t, {keys: {userToken: '', meta: {}, pagePicture: ''}, pages: [{id: '100000000000111', name: '公开专页'}]});
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const href = String(url); seen.push({href, authorization: options?.headers?.authorization || ''});
    if (href.includes('graph.facebook.com')) return json({data: {url: 'https://scontent.fbcdn.net/pic.jpg', is_silhouette: false}});
    return new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  });
  const result = await media.syncAvatars(['100000000000111'], 'pages');
  assert.deepEqual(result.results.map(r => r.status), ['succeeded']);
  assert.ok(store.read().pages[0].avatarMedia);
  assert.equal(seen.filter(s => s.href.includes('graph.facebook.com') && s.authorization).length, 0);
});

test('a restricted page falls back to the saved token when the public read fails', async t => {
  const {media, store} = makeMedia(t, {keys: {userToken: '', meta: {'100000000000111': 'page-token'}, pagePicture: ''}, pages: [{id: '100000000000111', name: '受限专页'}]});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const href = String(url);
    if (href.includes('graph.facebook.com')) {
      if (options?.headers?.authorization) return json({data: {url: 'https://scontent.fbcdn.net/pic.jpg', is_silhouette: false}});
      return new Response(JSON.stringify({error: {message: 'OAuthException', code: 190}}), {status: 400, headers: {'content-type': 'application/json'}});
    }
    return new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  });
  const result = await media.syncAvatars(['100000000000111'], 'pages');
  assert.deepEqual(result.results.map(r => r.status), ['succeeded']);
  assert.ok(store.read().pages[0].avatarMedia);
});

test('an account avatar that needs authorisation says so instead of failing silently', async t => {
  const {media} = makeMedia(t, {keys: {userToken: '', meta: {}, pagePicture: ''}, accounts: [{id: 'acc1', name: '受限账号', fbid: '100000000000001'}]});
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('graph.facebook.com')) return new Response(JSON.stringify({error: {message: 'OAuthException', code: 190}}), {status: 400, headers: {'content-type': 'application/json'}});
    return new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}});
  });
  const result = await media.syncAvatars(['acc1'], 'accounts');
  assert.equal(result.results[0].status, 'failed');
  assert.match(result.results[0].message, /无需 Token/);
});


test('account picture redirect works without sending saved tokens and caches image bytes', async t=>{
  const {media,store}=makeMedia(t,{keys:{userToken:'unused-token',appToken:'unused-app-token',meta:{}},accounts:[{id:'acc1',name:'account',fbid:'100000000000001'}]});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const href=String(url);calls.push({href,authorization:options.headers.authorization});
    if(href.includes('redirect=false'))return new Response('{}',{status:400});
    if(href.includes('graph.facebook.com'))return new Response(null,{status:302,headers:{location:'https://scontent.fbcdn.net/avatar.jpg'}});
    return new Response(PNG,{status:200});
  });
  const result=await media.syncAvatars(['acc1'],'accounts');
  assert.equal(result.results[0].status,'succeeded');assert.ok(store.read().accounts[0].avatarMedia);
  assert.ok(calls.every(x=>!x.authorization));
});
