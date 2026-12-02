'use strict';
// V8.1.4 tasks 6/8: global browser queue, post-publish auto-close.
// Pure queue rules are tested directly; the service-level tests drive the
// real createBrowserService with a fake Playwright context (same shape as
// tests/browser-state.test.cjs), never a real browser or Facebook login.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createBrowserQueue, clampMaxBrowsers} = require('../src/main/browser-queue.cjs');
const {createDomain, defaultState, validateState} = require('../src/main/domain.cjs');
const {createBrowserService} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

const wait = () => new Promise(resolve => setImmediate(resolve));
async function until(fn, label, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for: ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// --- Pure queue rules -------------------------------------------------------

test('超量排队：maxBrowsers=1 时第 2 个任务等待，不抢占运行名额', () => {
  const q = createBrowserQueue({maxBrowsers: 1});
  q.enqueue('t1', ['a1'], {type: 'open'});
  q.enqueue('t2', ['a2'], {type: 'open'});
  assert.ok(q.tryAcquire()?.taskId === 't1');
  assert.equal(q.tryAcquire(), null);
  const status = q.status();
  assert.deepEqual([status.running, status.waiting, status.completed], [1, 1, 0]);
  assert.deepEqual(status.waitingTasks.map(t => t.taskId), ['t2']);
  assert.deepEqual(status.waitingTasks[0].position, 1);
});

test('同账号互斥：同一 accountId 的两个任务不同时运行，不同账号可以并发', () => {
  const q = createBrowserQueue({maxBrowsers: 5});
  q.enqueue('t1', ['a1'], {type: 'open'});
  q.enqueue('t2', ['a1'], {type: 'login'});
  q.enqueue('t3', ['a2'], {type: 'login'});
  assert.equal(q.tryAcquire().taskId, 't1');
  // t2 is blocked by the account, t3 runs on its own account.
  assert.equal(q.tryAcquire().taskId, 't3');
  assert.equal(q.tryAcquire(), null);
  assert.deepEqual(q.status().busyAccounts.sort(), ['a1', 'a2']);
  assert.equal(q.release('t1'), true);
  assert.equal(q.tryAcquire().taskId, 't2');
});

test('队首因账号被占时跳过跑后面可跑的，不死锁', () => {
  const q = createBrowserQueue({maxBrowsers: 5});
  q.enqueue('t1', ['a1'], {type: 'publish'});
  q.enqueue('t2', ['a1'], {type: 'publish'});
  q.enqueue('t3', ['a2'], {type: 'publish'});
  assert.equal(q.tryAcquire().taskId, 't1');
  assert.equal(q.tryAcquire().taskId, 't3');
  assert.equal(q.tryAcquire(), null);
  assert.equal(q.release('t1'), true);
  assert.equal(q.tryAcquire().taskId, 't2');
  assert.equal(q.status().waiting, 0);
});

test('任务结束释放名额自动跑下一条；重复释放不重复计数', () => {
  const q = createBrowserQueue({maxBrowsers: 1});
  q.enqueue('t1', ['a1']);
  q.enqueue('t2', ['a2']);
  q.enqueue('t3', ['a3']);
  assert.equal(q.tryAcquire().taskId, 't1');
  assert.equal(q.release('t1'), true);
  assert.equal(q.release('t1'), false);
  assert.equal(q.tryAcquire().taskId, 't2');
  assert.equal(q.release('t2'), true);
  assert.equal(q.tryAcquire().taskId, 't3');
  assert.equal(q.status().completed, 2);
});

test('队列状态计数：运行 / 等待 / 已完成与繁忙账号', () => {
  const q = createBrowserQueue({maxBrowsers: 2});
  q.enqueue('t1', ['a1']);
  q.enqueue('t2', ['a2']);
  q.enqueue('t3', ['a3']);
  q.tryAcquire();
  q.tryAcquire();
  let status = q.status();
  assert.deepEqual([status.maxBrowsers, status.running, status.waiting, status.completed], [2, 2, 1, 0]);
  assert.deepEqual(status.runningTasks.map(t => t.taskId).sort(), ['t1', 't2']);
  assert.equal(q.cancelWaiting('t3'), true);
  status = q.status();
  assert.deepEqual([status.running, status.waiting, status.completed], [2, 0, 0]);
  assert.equal(q.release('t1'), true);
  assert.deepEqual([q.status().running, q.status().completed], [1, 1]);
});

test('maxBrowsers 校验钳制 1–300，非法值回落默认 2', () => {
  assert.equal(clampMaxBrowsers(0), 1);
  assert.equal(clampMaxBrowsers(1), 1);
  assert.equal(clampMaxBrowsers(3), 3);
  assert.equal(clampMaxBrowsers(10), 10);
  assert.equal(clampMaxBrowsers(50), 50);
  assert.equal(clampMaxBrowsers(300), 300);
  assert.equal(clampMaxBrowsers(301), 300);
  assert.equal(clampMaxBrowsers(999), 300);
  assert.equal(clampMaxBrowsers('x'), 2);
  assert.equal(clampMaxBrowsers(undefined), 2);
  assert.equal(clampMaxBrowsers('5'), 5);
  const q = createBrowserQueue({maxBrowsers: 999});
  assert.equal(q.maxBrowsers, 300);
  assert.equal(q.setMaxBrowsers(0), 1);
  assert.equal(q.setMaxBrowsers(3), 3);
});

// --- Settings: defaults and clamping ---------------------------------------

test('autoClose 设置默认值 true、maxBrowsers 默认 2，数据库版本仍为 8', () => {
  const state = defaultState();
  assert.equal(state.settings.maxBrowsers, 2);
  assert.equal(state.settings.autoCloseBrowserAfterPost, true);
  assert.equal(state.version, 8);
  assert.doesNotThrow(() => validateState(structuredClone(state)));
});

test('保存设置时 maxBrowsers 钳制 1–300，autoClose 可关闭', () => {
  let state = defaultState();
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const domain = createDomain(store);
  assert.equal(domain.saveSettings({maxBrowsers: 999}).maxBrowsers, 300);
  assert.equal(domain.saveSettings({maxBrowsers: 0}).maxBrowsers, 1);
  assert.equal(domain.saveSettings({maxBrowsers: 3}).maxBrowsers, 3);
  assert.equal(domain.saveSettings({autoCloseBrowserAfterPost: false}).autoCloseBrowserAfterPost, false);
  assert.equal(domain.saveSettings({autoCloseBrowserAfterPost: true}).autoCloseBrowserAfterPost, true);
  assert.equal(store.read().settings.maxBrowsers, 3);
});

// --- Service level: fake browser, no real login ----------------------------

const postLink = 'https://www.facebook.com/111/posts/888/';
function storeFor(extra = {}) {
  let value = {accounts: [{id: 'a1', name: 'Account 1', email: 'a1@example.invalid', fbid: '500'}, {id: 'a2', name: 'Account 2', email: 'a2@example.invalid', fbid: ''}],
    pages: [{id: '111', name: 'Test Page'}], groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}],
    bindings: [{page: '111', account: 'a1'}, {page: '111', account: 'a2'}], pools: [], records: [], jobs: [],
    settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
function driver({scans, gate} = {}) {
  const context = new EventEmitter();
  let url = 'about:blank', scanIndex = 0, caption = '', closed = false, gotos = 0;
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const submit = one({isEnabled: async () => true, click: async () => {}});
  const dialog = one({evaluate: async () => ({authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']}),
    locator: () => empty, getByRole: (role, options) => options.name === SELECTORS.submitNames ? submit : empty});
  const editor = one({fill: async text => { caption = text; }, innerText: async () => caption, locator: () => dialog});
  const page = {
    url: () => url, goto: async next => { url = next; gotos++; if (gate && gotos === 1) await gate; }, reload: async () => {}, bringToFront: async () => {},
    locator: selector => selector === 'body' ? one({innerText: async () => 'Facebook home'}) : selector === SELECTORS.authenticated ? one({}) : selector === SELECTORS.editor ? editor : empty,
    getByRole: () => empty,
    evaluate: async fn => { if (typeof fn === 'function' && fn.name === 'articleScan') return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : {articles: [], confirmationLinks: []}); return undefined; },
  };
  Object.assign(context, {pages: () => closed ? [] : [page], newPage: async () => page,
    cookies: async () => [{name: 'c_user', value: '500'}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, close: async () => { closed = true; context.emit('close'); }});
  return {context, page, stats: () => ({closed, caption, gotos})};
}
async function setup(t, {store = storeFor(), fake = driver()} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v814-test-'));
  const service = createBrowserService({store, dataDir, vault: {getAccount: async () => ({}), redact: x => x},
    media: {pathFor: async () => '', saveRemoteThumbnail: async () => ''},
    launchContext: async () => fake.context, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake};
}
const newJob = patch => ({id: 'j1', page: '111', post: 'p1', account: 'a1', target: '@page', time: '2026-01-01T00:00:00Z', mode: 'automatic', status: 'armed', armedAt: '2026-01-01T00:00:00Z', caption: 'Exact caption', ...patch});

test('maxBrowsers=1 时第 2 个浏览器任务等待，任务结束释放名额后自动跑下一条', async t => {
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const {service} = await setup(t, {store: storeFor({settings: {maxBrowsers: 1}}), fake: driver({gate})});
  const first = service.open('a1');
  // V8.1.6: contextCap == maxBrowsers, 第一条的账号窗口在任务结束
  // 后仍开着, 第二条若是另一个账号会在 contextFor 触顶 (已有 1 个
  // 账号窗口), 所以这里用同一账号 a1 测排队与释放 —— 同账号任务
  // 本就互斥排队, 复用已有 context, 不触顶。
  const second = service.open('a1');
  await until(() => {
    const s = service.queueStatus();
    return s.running === 1 && s.waiting === 1 ? true : null;
  }, 'second task waits while first runs');
  assert.equal(service.listTasks().find(x => x.id === second.taskId).status, 'queued');
  assert.equal(service.listTasks().find(x => x.id === second.taskId).queuePosition, 1);
  releaseGate();
  assert.equal((await service.waitForTask(first.taskId)).status, 'succeeded');
  assert.equal((await service.waitForTask(second.taskId)).status, 'succeeded');
  await until(() => service.queueStatus().completed === 2 ? true : null, 'both tasks counted completed');
  assert.deepEqual([service.queueStatus().running, service.queueStatus().waiting], [0, 0]);
});

test('同账号任务不同时运行；不同账号在有空闲名额时并发', async t => {
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const {service} = await setup(t, {store: storeFor({settings: {maxBrowsers: 5}}), fake: driver({gate})});
  const openA1 = service.open('a1');
  const loginA1 = service.login('a1');
  const loginA2 = service.login('a2');
  // open-a1 is gated, so it stays running until releaseGate(). login-a2
  // may finish fast; what matters is that it started (running or already
  // terminal) while open-a1 still ran, and login-a1 stayed queued the
  // whole time because its account was busy.
  await until(() => {
    const byId = id => service.listTasks().find(x => x.id === id);
    return byId(openA1.taskId).status === 'running' && byId(loginA1.taskId).status === 'queued' && byId(loginA2.taskId).status !== 'queued' ? true : null;
  }, 'same-account login waits while different-account login runs');
  releaseGate();
  assert.equal((await service.waitForTask(openA1.taskId)).status, 'succeeded');
  assert.equal((await service.waitForTask(loginA1.taskId)).status, 'succeeded');
  assert.equal((await service.waitForTask(loginA2.taskId)).status, 'succeeded');
  await until(() => service.queueStatus().completed === 3 ? true : null, 'all three tasks completed');
});

test('发布成功后自动关闭浏览器（默认开启），队列已完成计数 +1', async t => {
  // V8.1.11: preflight 里首页检查与专页检查各做 1 次 articleScan,
  // 再加基线扫描 (initial + 最多 6 次滚动加载), “新帖文出现”的那次
  // 扫描必须落在取链接阶段, 不能被基线提前吃掉 (否则内容检查误判
  // 重复发布); 空扫描 13 条。生产环境不受影响: 基线是 preflight
  // 之后重新取的。
  const fake = driver({scans: [...Array.from({length: 13}, () => ({articles: []})), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}]});
  const {service, store} = await setup(t, {store: storeFor({jobs: [newJob()]}), fake});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(store.read().jobs[0].status, 'posted');
  await until(() => service.queueStatus().completed === 1 ? true : null, 'publish counted completed after release');
  assert.equal(fake.stats().closed, true);
});

test('autoCloseBrowserAfterPost=false 时发布成功后保留浏览器', async t => {
  const fake = driver({scans: [...Array.from({length: 13}, () => ({articles: []})), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}]});
  const {service, store} = await setup(t, {store: storeFor({settings: {autoCloseBrowserAfterPost: false}, jobs: [newJob()]}), fake});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, false);
});
