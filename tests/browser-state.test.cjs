'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createBrowserService, normalizeTotp, totpCode, loginSequence, profilePath} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const PUBLIC_RFC_SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const postLink = 'https://www.facebook.com/111/posts/888/';
const wait = () => new Promise(resolve => setImmediate(resolve));

function storeFor(extra = {}) {
  let value = {accounts: [{id: 'acct', name: 'Account', email: 'test@example.invalid', fbid: '500'}], pages: [{id: '111', name: 'Test Page'}],
    groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}], bindings: [{page: '111', account: 'acct'}], pools: [], records: [], jobs: [], settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
const newJob = patch => ({id: 'j1', page: '111', post: 'p1', account: 'acct', target: '@page', time: '2026-01-01T00:00:00Z', mode: 'automatic', status: 'armed', armedAt: '2026-01-01T00:00:00Z', caption: 'Exact caption', ...patch});
const newRecord = (id, link = postLink) => ({id, page: '111', post: 'p1', target: '@page', link, published: '2026-01-01T00:00:00Z', likes: null, comments: null, shares: null, history: [], contentSnapshot: {caption: 'Original snapshot', known: true}});

function driver({scan, scans, onGoto, onClick, onReadCaption, identity, authenticated = true, cookie = '500'} = {}) {
  const context = new EventEmitter(); let url = 'about:blank', scanIndex = 0, caption = '', clicks = 0, fills = 0, closed = false;
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const submit = one({isEnabled: async () => true, click: async () => { clicks++; await onClick?.(); }});
  const dialog = one({evaluate: async () => identity || {authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']},
    locator: () => empty, getByRole: (role, options) => options.name === SELECTORS.submitNames ? submit : empty});
  const editor = one({fill: async text => {caption = text; fills++;}, innerText: async () => {await onReadCaption?.();return caption;}, locator: () => dialog});
  const page = {
    url: () => url, goto: async next => { url = next; await onGoto?.(next); }, reload: async () => {}, bringToFront: async () => {},
    locator: selector => selector === 'body' ? one({innerText: async () => 'Facebook home'}) : selector === SELECTORS.authenticated && authenticated ? one({}) : selector === SELECTORS.editor ? editor : empty,
    getByRole: () => empty,
    // Only the feed scan consumes the canned scan queue. Other in-page
    // evaluation (e.g. the pre-post warm-up scrolling or looking for a post
    // link) runs like real page JS and returns nothing here.
    evaluate: async fn => { if (typeof fn === 'function' && fn.name === 'articleScan') return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : scan || {articles: [], confirmationLinks: []}); return undefined; },
  };
  Object.assign(context, {pages: () => closed ? [] : [page], newPage: async () => page, cookies: async () => [{name: 'c_user', value: cookie}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, close: async () => { closed = true; context.emit('close'); }});
  return {context, page, stats: () => ({clicks, fills, closed, caption})};
}
async function setup(t, {store = storeFor(), fake = driver(), media = {}, launchContext, logger} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-browser-test-')); let launches = 0;
  const service = createBrowserService({store, dataDir, logger, vault: {getAccount: async () => ({}), redact: x => x}, media: {pathFor: async () => '', saveRemoteThumbnail: async () => '', ...media},
    launchContext: async (...args) => { launches++; return launchContext ? launchContext(...args) : fake.context; }, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake, launches: () => launches};
}

test('TOTP matches the public RFC 6238 SHA1 vector and normalizes spaced Base32', () => {
  assert.equal(totpCode(PUBLIC_RFC_SEED, {timestamp: 59, digits: 8}), '94287082');
  assert.equal(totpCode(PUBLIC_RFC_SEED, {timestamp: 59}), '287082');
  assert.equal(normalizeTotp('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), PUBLIC_RFC_SEED);
  assert.throws(() => normalizeTotp('not-a-valid-secret'), /Base32/);
});

test('login submits password and authenticator code once and stops at a checkpoint', async () => {
  const states = ['login', 'otp', 'authenticated']; let passwords = 0, otps = 0;
  const result = await loginSequence({inspect: async () => ({state: states.shift()}), credentials: {password: 'test-only-password', totp: PUBLIC_RFC_SEED}, username: 'test@example.invalid',
    submitPassword: async () => { passwords++; return true; }, submitOtp: async code => { otps++; assert.match(code, /^\d{6}$/); return true; }, clock: () => 60000, wait});
  assert.equal(result.status, 'succeeded'); assert.equal(passwords, 1); assert.equal(otps, 1);
  const checkpoint = await loginSequence({inspect: async () => ({state: 'needs_user', message: 'checkpoint'}), credentials: {password: 'test-only-password'}, username: 'test', submitPassword: async () => { throw Error('must not submit'); }, wait});
  assert.equal(checkpoint.status, 'needs_user');
  let attempts = 0;
  const rejected = await loginSequence({inspect: async () => ({state: 'login'}), credentials: {password: 'test-only-password'}, username: 'test', submitPassword: async () => {attempts++; return true;}, wait});
  assert.equal(rejected.status, 'needs_user'); assert.equal(attempts, 1);
});

test('persistent profile paths are isolated and cannot traverse outside the data directory', () => {
  const root = path.join(os.tmpdir(), 'muse-profiles');
  const a = profilePath(root, '../../other-user'), b = profilePath(root, 'normal');
  assert.equal(path.dirname(a), path.join(root, 'profiles')); assert.notEqual(a, b); assert.equal(a, profilePath(root, '../../other-user'));
});

test('collection persists partial observations, null unknown counts, history, thumbnail, and original content snapshot', async t => {
  const r = newRecord('r1'); r.likes = 9; r.captured = '2026-01-01T00:00:00Z';
  const image = 'https://scontent.example.fbcdn.net/post.jpg';
  const fake = driver({scan: {canonical: postLink, articles: [{links: [postLink], labels: ['All reactions: 12', '3 comments'], images: [image]}]}});
  const {service, store} = await setup(t, {fake, store: storeFor({records: [r]}), media: {saveRemoteThumbnail: async url => {assert.equal(url, image); return 'cached-thumbnail';}}});
  const {taskId} = service.collect('acct', ['r1']); const task = await service.waitForTask(taskId), row = store.read().records[0];
  assert.equal(task.status, 'partial'); assert.equal(task.completed, 1);
  assert.deepEqual([row.likes, row.comments, row.shares], [12, 3, null]);
  assert.equal(row.history.length, 2); assert.equal(row.history[0].likes, 9); assert.equal(row.history[1].likes, 12);
  assert.equal(row.thumbMedia, 'cached-thumbnail'); assert.equal(row.contentSnapshot.caption, 'Original snapshot');
});

test('recommendation metrics are not written to a different target post', async t => {
  const fake = driver({scan: {articles: [{links: ['https://facebook.com/222/posts/999/'], labels: ['All reactions: 999', '99 comments', '100 shares'], images: []}]}});
  const {service, store} = await setup(t, {fake, store: storeFor({records: [newRecord('r1')]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'failed'); assert.equal(store.read().records[0].likes, null); assert.equal(store.read().records[0].history.length, 0);
});

test('a record removed while collecting is never resurrected', async t => {
  const store = storeFor({records: [newRecord('r1')]});
  const fake = driver({onGoto: () => store.update('delete', s => {s.records = [];}), scan: {articles: [{links: [postLink], labels: ['All reactions: 1', '0 comments', '0 shares'], images: []}]}});
  const {service} = await setup(t, {fake, store});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'failed'); assert.deepEqual(store.read().records, []);
});

test('wrong logged-in account pauses collection and records the reason', async t => {
  const {service, store} = await setup(t, {fake: driver({cookie: 'different-account'}), store: storeFor({records: [newRecord('r1')]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'needs_user'); assert.equal(store.read().records[0].history.length, 0);
  assert.equal(store.read().accounts[0].status, 'needs_user');
});

test('automatic publication requires explicit arming; uncertain or canceled jobs cannot be reset by Prepare', async t => {
  for (const patch of [{status: 'queued', armedAt: ''}, {status: 'canceled'}, {status: 'needs_review'}, {status: 'paused', submissionAttemptedAt: '2026-01-01T00:00:00Z'}]) {
    const {service, launches, store} = await setup(t, {store: storeFor({jobs: [newJob(patch)]})});
    assert.throws(() => service.prepare('j1', {submit: true}));
    if (patch.status !== 'queued') assert.throws(() => service.prepare('j1', {submit: false}));
    assert.equal(launches(), 0); assert.equal(store.read().jobs[0].status, patch.status);
  }
});

test('missing pinned media prevents a caption-only fallback before a browser opens', async t => {
  const {service, store, launches} = await setup(t, {store: storeFor({jobs: [newJob({assetMedia: 'missing'})]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'needs_user'); assert.equal(launches(), 0); assert.notEqual(store.read().jobs[0].status, 'posted');
});

test('a review-mode draft fills the exact body and does not click Publish', async t => {
  const fake = driver(); const {service, store} = await setup(t, {fake, store: storeFor({jobs: [newJob({mode: 'review', status: 'queued', caption: ' exact\nbody ', promo: 'https://example.invalid/p'})]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: false}).taskId);
  assert.equal(task.status, 'needs_user'); assert.equal(store.read().jobs[0].status, 'awaiting_review');
  assert.equal(fake.stats().caption, ' exact\nbody \nhttps://example.invalid/p'); assert.equal(fake.stats().clicks, 0);
});

test('a different composer Page prevents both filling and submitting', async t => {
  const fake = driver({identity: {authorNames: ['Other Page'], authorLinks: ['https://facebook.com/222/']}});
  const {service, store} = await setup(t, {fake, store: storeFor({jobs: [newJob()]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'needs_user'); assert.equal(fake.stats().clicks, 0); assert.equal(fake.stats().fills, 0); assert.equal(store.read().records.length, 0);
});

test('submission is marked uncertain before clicking and cannot retry after a lost response', async t => {
  const store = storeFor({jobs: [newJob()]});
  const fake = driver({onClick: () => { assert.equal(store.read().jobs[0].status, 'needs_review'); assert.ok(store.read().jobs[0].submissionAttemptedAt); throw Error('Timeout after submit'); }});
  const {service} = await setup(t, {store, fake}); const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'needs_user'); assert.equal(fake.stats().clicks, 1); assert.equal(store.read().jobs[0].status, 'needs_review'); assert.equal(store.read().records.length, 0);
  assert.throws(() => service.prepare('j1', {submit: true}), /核查/); assert.throws(() => service.prepare('j1', {submit: false}), /核查/);
});

test('canceling during the last asynchronous composer check still prevents Publish', async t => {
  let service, taskId;
  const fake=driver({onReadCaption:()=>service.cancel(taskId)}),fixture=await setup(t,{fake,store:storeFor({jobs:[newJob()]})});
  service=fixture.service;taskId=service.prepare('j1',{submit:true}).taskId;
  const task=await service.waitForTask(taskId);assert.equal(task.status,'canceled');assert.equal(fake.stats().clicks,0);
  assert.equal(fixture.store.read().jobs[0].status,'paused');assert.equal(fixture.store.read().jobs[0].submissionAttemptedAt,undefined);
});

test('reliably captured new permalink saves actual publication and immutable snapshot once', async t => {
  const fake = driver({scans: [...Array.from({length: 13}, () => ({articles: []})), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}]});
  const {service, store} = await setup(t, {fake, store: storeFor({jobs: [newJob()]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded'); assert.equal(fake.stats().clicks, 1); assert.equal(store.read().jobs[0].status, 'posted');
  const r = store.read().records[0]; assert.equal(r.link, postLink); assert.equal(r.contentSnapshot.caption, 'Exact caption'); assert.equal(r.likes, null);
  assert.throws(() => service.prepare('j1', {submit: true}), /重复/);
});

test('same-account tasks enter FIFO and canceling queued tasks performs no browser action', async t => {
  const {service, launches} = await setup(t);
  const {taskId} = service.open('acct'); const login = service.login('acct');
  assert.notEqual(login.taskId,taskId); assert.equal(service.login('acct').taskId,login.taskId);
  assert.equal(service.listTasks().find(t=>t.id===login.taskId).queuePosition,2);
  service.cancel(taskId); service.cancel(login.taskId);
  const task = await service.waitForTask(taskId); await wait();
  assert.equal(task.status, 'canceled'); assert.equal(launches(), 0);
});
test('same-account open and login run sequentially, not in parallel', async t => {
  const order=[];let release;
  const gate=new Promise(r=>{release=r});
  const fake=driver({onGoto:async()=>{order.push('open');await gate;order.push('opened');}});
  const {service}=await setup(t,{fake});
  const open=service.open('acct');const login=service.login('acct');await wait();await wait();
  assert.equal(service.listTasks().find(t=>t.id===login.taskId).status,'queued');
  release();assert.equal((await service.waitForTask(open.taskId)).status,'succeeded');
  assert.equal((await service.waitForTask(login.taskId)).status,'succeeded');
  assert.deepEqual(order,['open','opened']);
});

test('closing an account during launch closes the late browser instead of leaking it', async t => {
  let release; const launch = new Promise(resolve => {release = resolve;}); const fake = driver();
  const {service} = await setup(t, {fake, launchContext: () => launch});
  const {taskId} = service.open('acct'); await wait(); await service.closeAccount('acct'); release(fake.context);
  const task = await service.waitForTask(taskId); assert.equal(task.status, 'canceled'); assert.equal(fake.stats().closed, true);
});

test('visible publishing task reports each real action without exposing its content', async t => {
  const fake = driver({scans: [...Array.from({length: 13}, () => ({articles: []})), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}]});
  const {service} = await setup(t,{fake,store:storeFor({jobs:[newJob()]})});
  const task = await service.waitForTask(service.prepare('j1',{submit:true}).taskId);
  assert.equal(task.status,'succeeded');
  const labels = task.steps.map(entry=>entry.label);
  assert.ok(labels.some(x=>x.includes('打开目标专页')),labels.join('|'));
  assert.ok(labels.some(x=>x.includes('填写引导语')),labels.join('|'));
  assert.ok(labels.some(x=>x.includes('点击 Facebook 发布')),labels.join('|'));
  assert.ok(labels.some(x=>x.includes('发布成功')),labels.join('|'));
  assert.equal(labels.some(x=>x.includes('Exact caption')),false);
});

test('an already opened account browser can be brought to front without navigating its draft', async t => {
  const fake=driver();const {service}=await setup(t,{fake});
  const task=await service.waitForTask(service.open('acct').taskId);
  assert.equal(task.status,'succeeded');
  const result=await service.focus('acct');
  assert.deepEqual(result,{focused:true});
});

test('a separate new tab is requested for another post while an earlier draft awaits review', async t => {
  const fake = driver(); let opened = 0;
  const originalNewPage = fake.context.newPage;
  fake.context.newPage = async () => { opened++; return originalNewPage(); };
  const old = newJob({id: 'old-review', post: 'other-post', status: 'awaiting_review', mode: 'review'});
  const {service, store} = await setup(t, {fake, store: storeFor({jobs: [newJob(), old]})});
  await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.ok(opened >= 2, `expected isolated login and compose tabs; got ${opened}`);
  assert.equal(store.read().jobs.find(j => j.id === 'old-review').status, 'awaiting_review');
});

test('V8.0.8 collector retries a delayed article on the same URL and saves only exact metrics', async t => {
  const fake=driver({scans:[{articles:[]},{articles:[{links:[postLink],labels:['All reactions: 12','0 comments','3 shares'],images:[]}]}]});
  const {service,store}=await setup(t,{fake,store:storeFor({records:[newRecord('r1')]})});
  const task=await service.waitForTask(service.collect('acct',['r1']).taskId);
  assert.equal(task.status,'succeeded');assert.deepEqual([store.read().records[0].likes,store.read().records[0].comments,store.read().records[0].shares],[12,0,3]);
});

test('V8.0.8 per-record collection error retains reason and bounded structural diagnostics without content', async t => {
  const events=[], logger={info:(event,message)=>events.push({event,message}),error:(event,message)=>events.push({event,message}),clean:String};
  const fake=driver({scan:{articles:[{links:['https://facebook.com/222/posts/999/?token=private-token'],postLinks:['https://facebook.com/222/posts/999/?token=private-token'],labels:['All reactions: 999'],body:'private-caption',images:['https://scontent.fbcdn.net/private-image']}]}});
  const {service,store}=await setup(t,{fake,logger,store:storeFor({records:[newRecord('r1')]})});
  const task=await service.waitForTask(service.collect('acct',['r1']).taskId);
  assert.equal(task.status,'failed');assert.ok(task.results[0].errorId);const detail=JSON.parse(task.results[0].errorDetail);
  assert.equal(detail.phase,'article-match');assert.equal(detail.scanAttempts,5);assert.equal(detail.articleCount,1);assert.equal(detail.matchingArticleCount,0);assert.match(detail.error,/未找到与链接一致/);
  assert.equal(store.read().records[0].history.length,0);assert.ok(events.some(e=>e.event.startsWith('互动采集失败')));assert.ok(events.some(e=>e.event==='互动采集候选结构'));
  assert.doesNotMatch(JSON.stringify(events),/private-token|private-caption|private-image/);
  const report=require('../src/main/diagnostics.cjs').diagnosticText({version:'8.0.8',tasks:[task]});assert.match(report,/单条记录 r1/);assert.match(report,/未找到与链接一致/);
});
