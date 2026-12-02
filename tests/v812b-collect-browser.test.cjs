'use strict';
// V8.1.12 Lane B: 采集只走已登录账号浏览器。
// 匿名 fetch 与 Python 子进程已删除；账号必选；浏览器会话已关闭时
// 自动重开并重试一次；失败保留旧数据、绝不写 0；单条测试复用同一
// 套单条逻辑且不写库。本机无真实账号、无真实 Facebook，全部用
// mock context/page（仿 browser-state.test.cjs 的 driver）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createBrowserService} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {extractPartialMetrics} = require('../src/main/background-collect.cjs');
const {createDomain, defaultState, SETTINGS, validateState} = require('../src/main/domain.cjs');

const ROOT = path.join(__dirname, '..');
const postLink = 'https://www.facebook.com/111/posts/888/';
const wait = () => new Promise(resolve => setImmediate(resolve));
const CLOSED_ERROR = 'page.goto: Target page, context or browser has been closed';

function storeFor(extra = {}) {
  let value = {accounts: [{id: 'acct', name: 'Account', email: 'test@example.invalid', fbid: '500'}], pages: [{id: '111', name: 'Test Page'}],
    groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}], bindings: [{page: '111', account: 'acct'}], pools: [], records: [], jobs: [], settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
const newRecord = (id, link = postLink) => ({id, page: '111', post: 'p1', target: '@page', link, published: '2026-01-01T00:00:00Z', likes: null, comments: null, shares: null, history: [], contentSnapshot: {caption: 'Original snapshot', known: true}});
const trioScan = {canonical: postLink, articles: [{links: [postLink], labels: ['All reactions: 12', '0 comments', '3 shares'], images: []}]};

// Fake Playwright context/page. postGoto: 'once' = 第一次打开帖文链接时
// 抛已关闭错误（模拟任务 task_45f6811b 的现场），之后正常；'always' =
// 每次打开帖文都抛已关闭错误（反复打不开）。首页 goto 永远正常，
// 所以登录核查本身不受影响。
function driver({scan, scans, onGoto, identity, authenticated = true, cookie = '500', postGoto = null} = {}) {
  const context = new EventEmitter(); let url = 'about:blank', scanIndex = 0, closed = false, postGotos = 0;
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const dialog = one({evaluate: async () => identity || {authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']},
    locator: () => empty, getByRole: () => empty});
  const page = {
    url: () => url,
    isClosed: () => closed,
    goto: async next => {
      if (String(next).includes('/posts/')) {
        postGotos++;
        if (postGoto === 'always' || (postGoto === 'once' && postGotos === 1)) {
          closed = true;
          throw Error(CLOSED_ERROR);
        }
      }
      url = next; await onGoto?.(next);
    },
    reload: async () => {}, bringToFront: async () => {},
    locator: selector => selector === SELECTORS.authenticated && authenticated ? one({}) : empty,
    getByRole: () => empty,
    content: async () => '<html></html>',
    evaluate: async fn => { if (typeof fn === 'function' && fn.name === 'articleScan') return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : scan || {articles: [], confirmationLinks: []}); return undefined; },
  };
  Object.assign(context, {pages: () => { if (closed) throw Error(CLOSED_ERROR); return [page]; }, newPage: async () => page,
    cookies: async () => [{name: 'c_user', value: cookie}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, close: async () => { closed = true; context.emit('close'); }});
  return {context, page, stats: () => ({closed, postGotos})};
}
async function setup(t, {store = storeFor(), fake, launchContext, logger, media = {}} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-browser-test-')); let launches = 0;
  const service = createBrowserService({store, dataDir, logger, vault: {getAccount: async () => ({}), redact: x => x}, media: {pathFor: async () => '', saveRemoteThumbnail: async () => '', ...media},
    launchContext: async (...args) => { launches++; return launchContext ? launchContext(...args) : fake.context; }, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake, launches: () => launches};
}

// --- 1. 已删路径的 grep 式断言 ------------------------------------------
test('V8.1.12 B: 代码里已无 Python 子进程与匿名 fetch 采集路径引用', () => {
  const gone = ['python-collect', 'fb_public_collect', 'collectPostMetrics', 'collect:env-check', 'checkPythonEnv', 'collectViaPython', 'mergePythonResult', 'buildPythonFallbackNotice', 'normalizePythonDiagnostics', 'collectSingleViaPython'];
  for (const name of ['src/main/browser.cjs', 'src/main/background-collect.cjs', 'src/main/main.cjs', 'src/main/preload.cjs', 'src/renderer/Insights.jsx', 'src/renderer/Settings.jsx', 'src/renderer/ui.jsx']) {
    const src = fs.readFileSync(path.join(ROOT, name), 'utf8');
    for (const needle of gone) assert.ok(!src.includes(needle), `${name} 仍引用已删路径: ${needle}`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.build.files.includes('scripts/collect/fb_public_collect.py'), 'build.files 仍有 Python 脚本');
  assert.ok(!pkg.build.asarUnpack.includes('scripts/collect/fb_public_collect.py'), 'asarUnpack 仍有 Python 脚本');
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/main/python-collect.cjs')), 'python-collect.cjs 仍存在');
  assert.ok(!fs.existsSync(path.join(ROOT, 'scripts/collect/fb_public_collect.py')), 'fb_public_collect.py 仍存在');
  // 浏览器内页面解析保留（不是匿名采集），且仍被 browser.cjs 引用。
  assert.equal(typeof extractPartialMetrics, 'function');
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8').includes('extractPartialMetrics'), 'browser.cjs 丢了页面内解析补采');
});

test('V8.1.12 B: backgroundCollect 不再被读取；旧存量值仍被容忍', () => {
  for (const name of ['src/main/browser.cjs', 'src/main/main.cjs', 'src/renderer/Insights.jsx', 'src/renderer/Settings.jsx', 'src/renderer/ui.jsx']) {
    assert.ok(!fs.readFileSync(path.join(ROOT, name), 'utf8').includes('backgroundCollect'), `${name} 仍读 backgroundCollect`);
  }
  assert.equal('backgroundCollect' in defaultState().settings, false, '新库默认设置不应再带 backgroundCollect');
  assert.ok(SETTINGS.has('backgroundCollect'), '旧存量键应留在 SETTINGS 里容忍，不报错');
  const s = defaultState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  assert.doesNotThrow(() => domain.saveSettings({backgroundCollect: false}), '旧键保存不应报错');
  const legacy = defaultState();
  legacy.settings.backgroundCollect = true;
  assert.doesNotThrow(() => validateState(legacy), '带旧键的库加载不应报错');
  assert.equal(legacy.settings.backgroundCollect, true, '旧值应原样保留，不改写');
});

// --- 2. 账号必选 ----------------------------------------------------------
test('V8.1.12 B: 未选采集账号时明确提示，不静默跳过', async t => {
  const {service} = await setup(t, {fake: driver({scan: trioScan}), store: storeFor({records: [newRecord('r1')]})});
  assert.throws(() => service.collect('', ['r1']), /请先选择用于采集的 Facebook 账号/);
  assert.throws(() => service.collect(null, ['r1']), /请先选择用于采集的 Facebook 账号/);
  await assert.rejects(() => service.collectSingle('', postLink), /账号不存在/);
});

// --- 3. 浏览器关闭时自动重开（task_45f6811b 现场复现） --------------------
test('V8.1.12 B: 采集时浏览器已关闭，自动重开并继续，不再 elapsedMs 1 失败', async t => {
  const first = driver({scan: trioScan, postGoto: 'once'});
  const second = driver({scan: trioScan});
  const contexts = [first.context, second.context];
  const {service, store, launches} = await setup(t, {fake: first, store: storeFor({records: [newRecord('r1')]}), launchContext: () => contexts[Math.min(launches() - 1, 1)]});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'succeeded', JSON.stringify(task.results));
  assert.equal(launches(), 2, '会话死了应重新打开一次，而不是直接失败');
  assert.deepEqual([store.read().records[0].likes, store.read().records[0].comments, store.read().records[0].shares], [12, 0, 3]);
});

test('V8.1.12 B: 反复打不开时记失败、任务继续，不把整批任务拖垮', async t => {
  const r = newRecord('r1'); r.likes = 9; r.captured = '2026-01-01T00:00:00Z';
  // 每次重开都拿一个新的、同样打不开帖文的浏览器（模拟反复打不开）。
  const {service, store, launches} = await setup(t, {fake: driver({scan: trioScan, postGoto: 'always'}), store: storeFor({records: [r, newRecord('r2')]}), launchContext: () => driver({scan: trioScan, postGoto: 'always'}).context});
  const task = await service.waitForTask(service.collect('acct', ['r1', 'r2']).taskId);
  assert.equal(task.status, 'failed');
  assert.ok(launches() >= 2, `至少应重开一次，实际 ${launches()} 次`);
  assert.equal(task.results.length, 2, '两条记录都应有结果');
  assert.ok(task.results.every(x => x.status === 'failed'), '反复打不开时两条都记失败');
  assert.match(task.results[0].message, /账号浏览器已关闭/);
  const row = store.read().records[0];
  assert.equal(row.likes, 9, '失败保留上一次成功数据');
  assert.equal(row.comments, null, '失败绝不写 0');
  assert.equal(row.history.length, 0, '失败不写新历史');
});

// --- 4. 失败保留旧数据，缺失绝不写 0 ---------------------------------------
test('V8.1.12 B: 匹配不到目标帖文时失败、旧数据原样保留', async t => {
  const r = newRecord('r1'); r.likes = 9; r.captured = '2026-01-01T00:00:00Z';
  const fake = driver({scan: {articles: [{links: ['https://facebook.com/222/posts/999/'], labels: ['All reactions: 999', '99 comments', '100 shares'], images: []}]}});
  const {service, store} = await setup(t, {fake, store: storeFor({records: [r]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'failed');
  const row = store.read().records[0];
  assert.deepEqual([row.likes, row.comments, row.shares], [9, null, null]);
  assert.equal(row.history.length, 0);
});

test('V8.1.12 B: 部分可读时只写读到的字段，缺失保留未知', async t => {
  const r = newRecord('r1'); r.likes = 9; r.captured = '2026-01-01T00:00:00Z';
  const fake = driver({scan: {canonical: postLink, articles: [{links: [postLink], labels: ['All reactions: 12', '3 comments'], images: []}]}});
  const {service, store} = await setup(t, {fake, store: storeFor({records: [r]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'partial');
  const row = store.read().records[0];
  assert.deepEqual([row.likes, row.comments, row.shares], [12, 3, null]);
});

// --- 5. 登录失败 → needs_user，保留旧数据 ----------------------------------
test('V8.1.12 B: 账号未通过验证时任务进 needs_user，旧数据不动', async t => {
  const {service, store} = await setup(t, {fake: driver({cookie: 'different-account'}), store: storeFor({records: [newRecord('r1')]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'needs_user');
  assert.equal(store.read().records[0].history.length, 0);
  assert.equal(store.read().accounts[0].status, 'needs_user');
});

// --- 6. 单条测试走账号浏览器，不写库 ---------------------------------------
test('V8.1.12 B: 单条测试走账号浏览器，返回同样字段且不写库', async t => {
  const {service, store} = await setup(t, {fake: driver({scan: trioScan}), store: storeFor({records: [newRecord('r1')]})});
  const out = await service.collectSingle('acct', postLink);
  assert.equal(out.status, 'ok');
  assert.deepEqual([out.likes, out.comments, out.shares], [12, 0, 3]);
  assert.equal(out.url, postLink);
  assert.equal(out.finalUrl, postLink);
  assert.equal(out.module, 'browser/collect');
  assert.equal(out.diagnostics.module, 'browser/collect');
  assert.equal(typeof out.diagnostics.durationMs, 'number');
  assert.equal(out.accountId, 'acct');
  assert.equal(out.matchedId, true);
  assert.equal(out.postTime, '', '浏览器 DOM 扫描无可靠发布时间，返回空不编造');
  const row = store.read().records[0];
  assert.deepEqual([row.likes, row.comments, row.shares], [null, null, null]);
  assert.equal(row.history.length, 0, '单条测试不写库');
});

test('V8.1.12 B: 单条测试链接无效时返回失败，不抛错、不写库', async t => {
  const {service, store} = await setup(t, {fake: driver({scan: trioScan}), store: storeFor({records: [newRecord('r1')]})});
  const out = await service.collectSingle('acct', 'https://example.invalid/x');
  assert.equal(out.status, 'failed');
  assert.deepEqual([out.likes, out.comments, out.shares], [null, null, null]);
  assert.match(out.error, /Facebook/);
  assert.equal(store.read().records[0].history.length, 0);
});

// --- 7. currentUrl 不再是 "[object Object]" --------------------------------
test('V8.1.12 B: 采集失败的结构化错误里 currentUrl 是真实 URL 字符串', async t => {
  const seen = [];
  const logger = {info: () => {}, error: () => {}, clean: String, logErrorDetailed: payload => { seen.push(payload); }};
  const fake = driver({scan: {articles: [{links: ['https://facebook.com/222/posts/999/'], labels: ['All reactions: 999'], images: []}]}});
  const {service} = await setup(t, {fake, logger, store: storeFor({records: [newRecord('r1')]})});
  const task = await service.waitForTask(service.collect('acct', ['r1']).taskId);
  assert.equal(task.status, 'failed');
  assert.ok(seen.length >= 1, '应记一条结构化错误');
  for (const payload of seen) {
    assert.ok(payload.currentUrl === null || typeof payload.currentUrl === 'string', 'currentUrl 必须是字符串或 null');
    assert.doesNotMatch(JSON.stringify(payload), /\[object Object\]/, '日志里不应再有 [object Object]');
  }
  assert.equal(seen[0].currentUrl, postLink);
});
