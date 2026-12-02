'use strict';
// V7.2.6: pre-switch identity in account management, multi-account
// scheduling, and account avatars captured from the logged-in browser.
// The user's exact case: a Page whose menu links by vanity slug
// (Saintvasilije02) instead of its numeric ID, so the ID/name lookups
// alone cannot find it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {pickIdentityLink, pageSlugFromURL, createBrowserService, inspectLogin} = require('../src/main/browser.cjs');
const {avatarTokens} = require('../src/main/media.cjs');
const {Vault} = require('../src/main/vault.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {openStore} = require('../src/main/store.cjs');
const {createDomain} = require('../src/main/domain.cjs');

test('pageSlugFromURL reads the vanity slug and ignores numeric profile links', () => {
  assert.equal(pageSlugFromURL('https://www.facebook.com/Saintvasilije02'), 'saintvasilije02');
  assert.equal(pageSlugFromURL('https://www.facebook.com/Saintvasilije02/'), 'saintvasilije02');
  assert.equal(pageSlugFromURL('https://www.facebook.com/profile.php?id=106030242480926'), '');
  assert.equal(pageSlugFromURL('https://www.facebook.com/groups/123456'), '');
  assert.equal(pageSlugFromURL('not a url'), '');
});

test('pickIdentityLink finds a Page by slug when its menu has no numeric ID link', () => {
  const items = [
    {id: '', text: 'Манастир Тумане у мом срцу', slug: 'saintvasilije02'},
    {id: '615794229298881', text: 'Carroll Rosemary', slug: ''},
  ];
  // The stored Page name is Chinese; Facebook shows the Serbian name, so
  // the name lookup cannot match either. Only the slug can.
  assert.equal(pickIdentityLink(items, {id: '106030242480926', name: '我心中的图景与影像', slug: 'saintvasilije02'}), 0);
});

test('pickIdentityLink prefers a unique numeric ID, then a slug, then a name, and never guesses a tie', () => {
  const items = [
    {id: '106030242480926', text: 'Манастир Тумане у мом срцу', slug: 'saintvasilije02'},
    {id: '', text: 'Other Page', slug: 'saintvasilije02'},
  ];
  assert.equal(pickIdentityLink(items, {id: '106030242480926', name: '我心中的图景与影像', slug: 'saintvasilije02'}), 0);
  const tied = [
    {id: '', text: 'Page A', slug: 'same-slug'},
    {id: '', text: 'Page B', slug: 'same-slug'},
  ];
  assert.equal(pickIdentityLink(tied, {id: '111', name: 'Nope', slug: 'same-slug'}), -1);
  const named = [
    {id: '', text: '正乾之光', slug: ''},
    {id: '', text: 'Other', slug: ''},
  ];
  assert.equal(pickIdentityLink(named, {id: '222', name: '正乾之光', slug: ''}), 0);
  const doubled = [
    {id: '333', text: 'Same Page', slug: ''},
    {id: '333', text: 'Same Page', slug: ''},
  ];
  assert.equal(pickIdentityLink(doubled, {id: '333', name: 'Same Page', slug: ''}), -1);
});

async function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-726-'));
  const store = await openStore({dataDir: dir});
  t.after(() => { store.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  return {dir, store, domain: createDomain(store)};
}
function seed(domain) {
  const page = domain.saveEntity('pages', {id: '106030242480926', name: '我心中的图景与影像', url: 'https://www.facebook.com/Saintvasilije02'});
  const a1 = domain.saveEntity('accounts', {name: 'Carroll Rosemary', email: 'carroll@example.invalid', fbid: '615794229298881'});
  const a2 = domain.saveEntity('accounts', {name: 'Miranda Hobson', email: 'miranda@example.invalid', fbid: '61592683508215'});
  const post = domain.saveEntity('posts', {foreign: 'Svako ko dotakne ovu svetu ikonu i napiše „Amin“', zh: '中文参考'});
  domain.setBindings(page.id, [a1.id, a2.id]);
  return {page, a1, a2, post};
}

// --- V8.1.3: one post = one job per (post, page, target). Several accounts
// are the same job's fallback chain, never one job each. ---
test('V8.1.3: the same post is one job per Page+target no matter how many accounts are picked', async t => {
  const {domain} = await workspace(t);
  const e = seed(domain);
  const jobs = domain.createJobs({entries: [{page: e.page.id, post: e.post.id, target: '@page', accounts: [e.a1.id, e.a2.id]}], startAt: '2026-12-05T12:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].accounts, [e.a1.id, e.a2.id]);
  assert.throws(() => domain.createJobs({entries: [{page: e.page.id, post: e.post.id, target: '@page', account: e.a2.id}], startAt: '2026-12-05T13:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
  assert.throws(() => domain.createJobs({entries: [{page: e.page.id, post: e.post.id, target: '@page', account: e.a1.id}, {page: e.page.id, post: e.post.id, target: '@page', account: e.a2.id}], startAt: '2026-12-05T13:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
});

test('a legacy record without an account still blocks every account, and saveRecord adopts its account from the job', async t => {
  const {domain, store} = await workspace(t);
  const e = seed(domain);
  store.update('legacy record', s => { s.records.push({id: 'rec_legacy', page: e.page.id, post: e.post.id, target: '@page', link: 'https://www.facebook.com/106030242480926/posts/111111111', published: '2026-11-20T00:00:00.000Z', captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: {caption: '', zh: '', mediaId: '', thumbMedia: '', mime: '', drive: '', bgId: '', promo: '', source: 'legacy', known: false}}); });
  assert.throws(() => domain.createJobs({entries: [{page: e.page.id, post: e.post.id, target: '@page', account: e.a2.id}], startAt: '2026-12-05T12:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
  const post2 = domain.saveEntity('posts', {foreign: 'Second post', zh: '第二条'});
  const job = domain.createJobs({entries: [{page: e.page.id, post: post2.id, target: '@page', account: e.a1.id}], startAt: '2026-12-05T12:00:00Z', intervalMinutes: 15, mode: 'automatic'})[0];
  const record = domain.saveRecord({jobId: job.id, link: 'https://www.facebook.com/106030242480926/posts/222222222'});
  assert.equal(record.account, e.a1.id);
  assert.equal(store.read().jobs.find(j => j.id === job.id).status, 'posted');
  assert.throws(() => domain.createJobs({entries: [{page: e.page.id, post: post2.id, target: '@page', account: e.a1.id}], startAt: '2026-12-05T13:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
  // V8.1.3: the same position can never be scheduled again, even through
  // a different account — the record blocks every account.
  assert.throws(() => domain.createJobs({entries: [{page: e.page.id, post: post2.id, target: '@page', account: e.a2.id}], startAt: '2026-12-05T13:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
});

// --- Browser service: identity switching and avatar capture, mocked ---

const locator = visible => ({count: async () => visible ? 1 : 0, nth() { return this; }, isVisible: async () => visible});
function loginPage() {
  return {
    url: () => 'https://www.facebook.com/',
    bringToFront: async () => {},
    locator: selector => selector === 'body'
      ? {innerText: async () => 'Манастир Тумане у мом срцу · Најновије објаве'}
      : selector === SELECTORS.authenticated ? locator(true)
      : selector === '[role="navigation"],nav' ? locator(true)
      : selector === '[role="main"],main,[role="feed"]' ? locator(true)
      : selector.startsWith('a[href^="/groups/"]') ? locator(true)
      : locator(false),
  };
}
function menuItem(href, text, onClick) {
  return {isVisible: async () => true, getAttribute: async () => href, innerText: async () => text, click: async () => { await onClick(); }};
}

test('switchIdentity finds the Page by its vanity slug and records the current identity', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-726-browser-'));
  let identity = '615794229298881';
  let menuOpened = false;
  const page = loginPage();
  const items = [
    menuItem('https://www.facebook.com/Saintvasilije02', 'Манастир Тумане у мом срцу', async () => { identity = '106030242480926'; }),
    menuItem('https://www.facebook.com/profile.php?id=615794229298881', 'Carroll Rosemary', async () => { identity = '615794229298881'; }),
  ];
  const menuButton = {isVisible: async () => true, click: async () => { menuOpened = true; }};
  const dialog = {
    count: async () => menuOpened ? 1 : 0,
    first() { return this; },
    isVisible: async () => menuOpened,
    locator: selector => selector === 'input'
      ? {count: async () => 1, nth: () => ({isVisible: async () => true, fill: async () => {}, click: async () => {}})}
      : {count: async () => items.length, nth: i => items[i]},
  };
  page.locator = selector => {
    if (selector === 'body') return {innerText: async () => 'Манастир Тумане у мом срцу · Најновије објаве'};
    if (selector === SELECTORS.authenticated) return locator(true);
    if (selector === '[role="navigation"],nav') return locator(true);
    if (selector === '[role="main"],main,[role="feed"]') return locator(true);
    if (selector.startsWith('a[href^="/groups/"]')) return locator(true);
    if (selector.startsWith('[role="dialog"]')) return dialog;
    if (selector.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuButton, isVisible: async () => true};
    if (selector === 'a[href]') return {count: async () => items.length, nth: i => items[i]};
    return locator(false);
  };
  const context = new EventEmitter();
  Object.assign(context, {
    pages: () => [page],
    newPage: async () => page,
    setDefaultTimeout: () => {},
    close: async () => { context.emit('close'); },
    cookies: async () => [{name: 'c_user', value: '615794229298881'}, {name: 'i_user', value: identity}],
  });
  let data = {accounts: [{id: 'a', email: 'carroll@example.invalid', fbid: '615794229298881', name: 'Carroll Rosemary'}],
    pages: [{id: '106030242480926', name: '我心中的图景与影像', url: 'https://www.facebook.com/Saintvasilije02'}],
    groups: [], posts: [], jobs: [], records: [],
    bindings: [{page: '106030242480926', account: 'a'}], pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true}};
  const store = {read: () => structuredClone(data), update: (_label, fn) => { fn(data); }};
  const service = createBrowserService({store, vault: {getAccount: async () => ({}), redact: s => s}, dataDir: folder, media: {}, launchContext: async () => context, sleep: async () => {}});
  t.after(async () => { await service.close(); fs.rmSync(folder, {recursive: true, force: true}); });
  const switched = await service.waitForTask(service.switchIdentity('a', '106030242480926').taskId);
  assert.equal(switched.status, 'succeeded');
  assert.equal(switched.message, '当前身份：专页 · 我心中的图景与影像');
  assert.equal(data.accounts[0].currentIdentity.type, 'page');
  assert.equal(data.accounts[0].currentIdentity.id, '106030242480926');
  const back = await service.waitForTask(service.switchIdentity('a', '').taskId);
  assert.equal(back.status, 'succeeded');
  assert.equal(back.message, '当前身份：个人账号 · Carroll Rosemary');
  assert.equal(data.accounts[0].currentIdentity.type, 'personal');
});

test('captureAccountAvatar queues an authorized profile lookup and caches the image', async t => {
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'muse-805-avatar-'));
  const image='https://scontent.example.fbcdn.net/avatar.jpg';
  let current='https://www.facebook.com/',cacheCalls=0,hasImage=true;
  const page=loginPage();
  Object.assign(page,{url:()=>current,goto:async url=>{current=url;},evaluate:async()=>({canonical:'https://www.facebook.com/profile.php?id=615794229298881',url:hasImage?image:''}),isClosed:()=>false});
  const context=new EventEmitter();
  Object.assign(context,{pages:()=>[page],newPage:async()=>page,setDefaultTimeout:()=>{},close:async()=>context.emit('close'),cookies:async()=>[{name:'c_user',value:'615794229298881'}]});
  const data={accounts:[{id:'a',email:'account@example.invalid',fbid:'615794229298881',name:'Account'}],pages:[],groups:[],posts:[],jobs:[],records:[],bindings:[],pools:[],settings:{showBrowserWindow:true}};
  const store={read:()=>structuredClone(data),update:(_l,fn)=>fn(data)};
  const service=createBrowserService({store,vault:{getAccount:async()=>({}),redact:String},dataDir:folder,media:{cacheAvatarImage:async(kind,id,url)=>{assert.deepEqual([kind,id,url],['accounts','a',image]);cacheCalls++;}},launchContext:async()=>context,sleep:async()=>{}});
  t.after(async()=>{await service.close();fs.rmSync(folder,{recursive:true,force:true});});
  const queued=service.captureAccountAvatar('a');
  assert.equal(service.listTasks().find(t=>t.id===queued.taskId).status,'queued');
  const result=await service.waitForTask(queued.taskId);
  assert.equal(result.status,'succeeded',result.errorDetail||result.message);
  assert.equal(cacheCalls,1);assert.equal(current,'https://www.facebook.com/profile.php?id=615794229298881');
  hasImage=false;
  const failed=await service.waitForTask(service.captureAccountAvatar('a').taskId);
  assert.equal(failed.status,'needs_user');assert.match(failed.message,/头像/);assert.equal(cacheCalls,1);
});

// --- V8.1.12+: App Token is restored for Account ID / Page ID avatar reads
// (matching Google Sheets =IMAGE("https://graph.facebook.com/" & ID & "/picture?type=large&access_token=" & token)). ---
test('V8.1.12+: avatarTokens includes the app token for accounts and pages', () => {
  assert.deepEqual(avatarTokens('accounts', '615794229298881', {userToken: 'user-token', appToken: '123456789|fixture-app-secret', pagePicture: 'page-token'}), ['123456789|fixture-app-secret', 'user-token', 'page-token']);
  assert.deepEqual(avatarTokens('accounts', '615794229298881', {appToken: '123456789|fixture-app-secret'}), ['123456789|fixture-app-secret']);
  assert.deepEqual(avatarTokens('pages', '106030242480926', {meta: {'106030242480926': 'meta-token'}, appToken: '123456789|fixture-app-secret', pagePicture: 'picture-token'}), ['meta-token', 'picture-token', '123456789|fixture-app-secret']);
  assert.deepEqual(avatarTokens('pages', '106030242480926', {appToken: '123456789|fixture-app-secret'}), ['123456789|fixture-app-secret']);
  assert.deepEqual(avatarTokens('accounts', '615794229298881', {}), []);
});

function secureStorageFixture() {
  const key = crypto.randomBytes(32);
  return {isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test_encrypted_backend',
    encryptString: value => { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv); return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]); },
    decryptString: bytes => { const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(-16)); return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'); }};
}

test('the vault saves, reports and clears an app token, and it survives reopening', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-727-vault-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const safe = secureStorageFixture();
  const vault = new Vault({dataDir: dir, safeStorage: safe});
  vault.saveKeys({appToken: '123456789|fixture-app-secret'});
  assert.equal(vault.getKeys().appToken, '123456789|fixture-app-secret');
  assert.equal(vault.status().keys.appToken, true);
  const reopened = new Vault({dataDir: dir, safeStorage: safe});
  assert.equal(reopened.getKeys().appToken, '123456789|fixture-app-secret');
  reopened.saveKeys({clear: ['appToken']});
  assert.equal(reopened.getKeys().appToken, '');
  assert.equal(reopened.status().keys.appToken, false);
});
