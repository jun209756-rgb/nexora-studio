'use strict';
// V8.1.6 主进程任务 4/5/9: 发布后自动关闭 (待核查保留 / 独占关 /
// 共享不关 / 关闭失败记日志)、待核查窗口、preflight 阶段记录、
// 资源采样、日志诊断结构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {decideAutoCloseBrowser, meaningfulPagesOf, createBrowserService, collectResourceSnapshot} = require('../src/main/browser.cjs');
const {runPreflightStages, checkPreflightContent, waitForPageLoad, shouldKeepScrolling, PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES, PREFLIGHT_MAX_BASELINE_SCROLLS} = require('../src/main/browser-preflight.cjs');
const {buildDiagnosis, logDiagnosis} = require('../src/main/logger.cjs');
const {diagnosticText, resourceSnapshotLines} = require('../src/main/diagnostics.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

const wait = () => new Promise(resolve => setImmediate(resolve));
async function until(fn, label, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for: ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// ---------- decideAutoCloseBrowser 决策 ----------

const closeBase = {settingEnabled: true, taskType: 'publish', taskStatus: 'succeeded', results: [{status: 'succeeded', link: 'https://www.facebook.com/111/posts/9'}], taskId: 't1', accountId: 'acct', runningTasks: [], otherDrafts: [], pageUrls: ['https://www.facebook.com/111/'], contextExists: true};

test('任务 4: 独占发布成功 + 真实链接 + 单页 -> 关', () => {
  assert.deepEqual(decideAutoCloseBrowser(closeBase), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, taskType: 'recheck-link'}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, taskType: 'recover-link'}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
});

test('任务 4: 待核查保留窗口 (未成功 / 无链接都不关)', () => {
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, taskStatus: 'needs_user'}), {close: false, reason: 'needs-review', closePages: [], keepReason: '任务待核查，保留浏览器窗口供核查。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, taskStatus: 'failed'}), {close: false, reason: 'failed', closePages: [], keepReason: '任务未成功（failed），保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, results: [{status: 'succeeded'}]}), {close: false, reason: 'no-saved-link', closePages: [], keepReason: '没有已保存的成功链接，保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, results: []}), {close: false, reason: 'no-saved-link', closePages: [], keepReason: '没有已保存的成功链接，保留浏览器窗口。'});
});

test('任务 4: 共享不关浏览器——他人草稿 / 多标签页 / 他人正在运行 / 设置关 / 无 context (多标签页时仍关本任务页)', () => {
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, otherDrafts: ['job-x']}), {close: false, reason: 'other-draft', closePages: ['https://www.facebook.com/111/'], keepReason: '同账号还有其他任务的待核查草稿（job-x），保留浏览器；仅关闭本任务自己的标签页。'});
  // V8.1.7: 旧 'extra-tabs' 已取消 —— 多标签页只保留浏览器,
  // 本任务自己的页 (第 1 个) 仍要关。
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, pageUrls: ['https://www.facebook.com/111/', 'https://www.facebook.com/groups/777/']}), {close: false, reason: 'other-task-pages', closePages: ['https://www.facebook.com/111/'], keepReason: '保留其他任务的标签页：https://www.facebook.com/groups/777/；仅关闭本任务自己的标签页。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, runningTasks: [{taskId: 't2', accountIds: ['acct']}]}), {close: false, reason: 'other-running-task', closePages: ['https://www.facebook.com/111/'], keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭本任务自己的标签页。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, settingEnabled: false}), {close: false, reason: 'disabled', closePages: [], keepReason: '已关闭“发布后自动关闭浏览器”设置。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, contextExists: false}), {close: false, reason: 'no-context', closePages: [], keepReason: '账号浏览器已不存在。'});
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, taskType: 'login'}), {close: false, reason: 'not-publish-task', closePages: [], keepReason: '非发布类任务，不自动关闭浏览器。'});
  // 排队等待的同账号任务不再拦关闭 (V8.1.4 回归)。
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, waitingTasks: [{taskId: 't2', accountIds: ['acct']}]}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
});

test('任务 4: about:blank 不计数; 已关闭的页不算', () => {
  const page = url => ({url: () => url, isClosed: () => false});
  const closedPage = url => ({url: () => url, isClosed: () => true});
  const context = {pages: () => [page('about:blank'), page('https://www.facebook.com/111/'), closedPage('https://www.facebook.com/groups/777/')]};
  assert.equal(meaningfulPagesOf(context).length, 1);
});

// ---------- 日志诊断结构 ----------

test('任务 9: 结构化诊断含任务号、阶段、状态、原因、源码位置与堆栈, 未知项为 null', () => {
  const detail = buildDiagnosis({taskId: 'task-1', jobId: 'job-1', phase: 'auto-close-browser', status: 'succeeded', reason: '关闭浏览器超时 (10 秒)。', accountId: 'acct', pageId: '111', sourceFile: 'src/main/browser.cjs', sourceLine: null, stack: 'Error: timeout\n    at close', message: '发布后关闭浏览器失败'});
  assert.equal(detail.taskId, 'task-1');
  assert.equal(detail.jobId, 'job-1');
  assert.equal(detail.phase, 'auto-close-browser');
  assert.equal(detail.status, 'succeeded');
  assert.equal(detail.reason, '关闭浏览器超时 (10 秒)。');
  assert.equal(detail.sourceFile, 'src/main/browser.cjs');
  assert.equal(detail.groupId, null);
  assert.equal(detail.submitted, null);
  assert.match(detail.stack, /timeout/);
  // logDiagnosis 走 logErrorDetailed 时带全字段; 没有它时退到 error 行。
  const written = [];
  const logger = {logErrorDetailed: ctx => { written.push(ctx); return {event: ctx.event}; }};
  logDiagnosis(logger, {event: '浏览器无法关闭', taskId: 'task-1', jobId: 'job-1', phase: 'auto-close-browser', status: 'succeeded', reason: 'close failed', sourceFile: 'src/main/browser.cjs', stack: 'Error: boom'});
  assert.equal(written[0].event, '浏览器无法关闭');
  assert.equal(written[0].taskId, 'task-1');
  const fallback = [];
  logDiagnosis({error: (event, message) => fallback.push({event, message})}, {event: '并发超限', taskId: 'task-2', reason: 'account-busy', phase: 'scheduler-tick'});
  assert.equal(fallback.length, 1);
  assert.match(fallback[0].message, /task-2/);
});

test('任务 9: 诊断文本含资源快照与残留行 (只读, 不杀浏览器)', () => {
  const snapshot = collectResourceSnapshot({queueStatus: {running: 1, waiting: 2, maxBrowsers: 5}, contextCount: 1, memoryUsage: () => ({rss: 1000, heapUsed: 500, heapTotal: 800, external: 10}), freeMem: () => 100 * 1024 * 1024, totalMem: () => 1000 * 1024 * 1024});
  assert.equal(snapshot.warning, true);
  assert.match(snapshot.warningReason, /低于 15%/);
  const lines = resourceSnapshotLines(snapshot);
  assert.ok(lines.some(l => /运行中 1/.test(l)));
  assert.ok(lines.some(l => /存活 context 1/.test(l)));
  const text = diagnosticText({version: '8.1.6', jobs: [], resourceSnapshot: snapshot, browserResiduals: ['账号 acct 的浏览器关闭后仍在 contexts 里']});
  assert.match(text, /资源快照/);
  assert.match(text, /残留未释放/);
});

// ---------- 资源采样 ----------

test('任务 3: 资源采样用实测值; 可用内存 <15% 或 <512MB 才 warning', () => {
  const base = {queueStatus: {running: 2, waiting: 1, maxBrowsers: 5}, contextCount: 2, memoryUsage: () => ({rss: 200000000, heapUsed: 100000000, heapTotal: 150000000, external: 5000000}), totalMem: () => 8 * 1024 * 1024 * 1024};
  const plenty = collectResourceSnapshot({...base, freeMem: () => 4 * 1024 * 1024 * 1024});
  assert.equal(plenty.warning, false);
  assert.equal(plenty.queue.availableSlots, 3);
  assert.equal(plenty.browsers.contexts, 2);
  assert.equal(plenty.memory.freePercent, 50);
  const lowFraction = collectResourceSnapshot({...base, freeMem: () => 800 * 1024 * 1024});
  assert.equal(lowFraction.warning, true);
  assert.match(lowFraction.warningReason, /低于 15%/);
  const lowBytes = collectResourceSnapshot({...base, freeMem: () => 400 * 1024 * 1024, totalMem: () => 16 * 1024 * 1024 * 1024});
  assert.equal(lowBytes.warning, true);
  assert.match(lowBytes.warningReason, /512MB/);
});

// ---------- preflight: 等待与滚动 ----------

test('任务 5: waitForPageLoad 先等 networkidle, 不空闲退 domcontentloaded, 无方法跳过', async () => {
  const ok = await waitForPageLoad({waitForLoadState: async (state) => { assert.equal(state, 'networkidle'); }}, 15000);
  assert.equal(ok.ok, true);
  assert.equal(ok.method, 'networkidle');
  const fallback = await waitForPageLoad({waitForLoadState: async (state) => { if (state === 'networkidle') throw new Error('timeout'); }}, 15000);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.method, 'domcontentloaded');
  assert.equal(fallback.warning, 'networkidle-timeout');
  const skipped = await waitForPageLoad({}, 15000);
  assert.deepEqual([skipped.ok, skipped.method], [true, 'skipped']);
  const failed = await waitForPageLoad({waitForLoadState: async () => { throw new Error('timeout'); }}, 1000);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /超时/);
});

test('任务 5: shouldKeepScrolling——够数停、滚满停、到时间上限停', () => {
  assert.equal(shouldKeepScrolling({articleCount: 3, scrollsDone: 0, elapsedMs: 0}), false);
  assert.equal(shouldKeepScrolling({articleCount: 1, scrollsDone: 0, elapsedMs: 0}), true);
  assert.equal(shouldKeepScrolling({articleCount: 1, scrollsDone: PREFLIGHT_MAX_BASELINE_SCROLLS, elapsedMs: 0}), false);
  assert.equal(shouldKeepScrolling({articleCount: 1, scrollsDone: 0, elapsedMs: 5000, timeLimitMs: 5000}), false);
  assert.equal(PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES, 3);
  assert.equal(PREFLIGHT_MAX_BASELINE_SCROLLS, 6);
});

test('任务 5: preflight 阶段记录含开始/结束时间、耗时与结果, 失败即停', async () => {
  const logged = [];
  const logger = {info: (event, message) => logged.push({event, ...JSON.parse(message)})};
  const ran = [];
  const result = await runPreflightStages([
    {name: 'page-load', run: async () => { ran.push('page-load'); await new Promise(r => setTimeout(r, 5)); return {ok: true, detail: {route: 'page', loadMethod: 'networkidle'}}; }},
    {name: 'login', run: async () => { ran.push('login'); return {ok: false, error: '登录状态未确认。'}; }},
    {name: 'identity', run: async () => { ran.push('identity'); return {ok: true}; }},
  ], {logger, taskId: 'task-1', jobId: 'job-1'});
  assert.equal(result.passed, false);
  assert.equal(result.failedStage, 'login');
  assert.deepEqual(ran, ['page-load', 'login']);
  assert.equal(logged.length, 2);
  for (const entry of logged) {
    assert.equal(entry.event, '发布前检查');
    assert.equal(entry.taskId, 'task-1');
    assert.equal(typeof entry.durationMs, 'number');
    assert.ok(entry.durationMs >= 0);
  }
  assert.ok(result.stages[0].startedAt);
  assert.ok(result.stages[0].endedAt);
  assert.ok(result.stages[0].durationMs >= 5);
  assert.equal(result.stages[0].detail.loadMethod, 'networkidle');
  assert.equal(logged[1].stage, 'login');
  assert.equal(logged[1].error, '登录状态未确认。');
});

test('任务 5: 内容检查配置沿用已有键 (页面加载 15s、内容检查 5s), 无虚假互动', () => {
  const {DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS, DEFAULT_PREFLIGHT_CONTENT_WAIT_MS} = require('../src/main/browser-preflight.cjs');
  assert.equal(DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS, 15000);
  assert.equal(DEFAULT_PREFLIGHT_CONTENT_WAIT_MS, 5000);
  const page = {id: '111', name: '专页', url: 'https://www.facebook.com/111'};
  const dup = checkPreflightContent({scan: {articles: [{authorLinks: ['https://www.facebook.com/111/'], body: 'Amin', links: ['https://www.facebook.com/groups/777/posts/1'], postLinks: ['https://www.facebook.com/groups/777/posts/1']}]}, job: {page: '111', target: '777'}, page, caption: 'Amin'});
  assert.equal(dup.ok, false);
  assert.match(dup.error, /重复/);
});

// ---------- 服务级: 自动关闭 / 待核查窗口 ----------

const postLink = 'https://www.facebook.com/111/posts/888/';
function storeFor(extra = {}) {
  let value = {accounts: [{id: 'a1', name: 'Account 1', email: 'a1@example.invalid', fbid: '500'}, {id: 'a2', name: 'Account 2', email: 'a2@example.invalid', fbid: ''}],
    pages: [{id: '111', name: 'Test Page'}], groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}],
    bindings: [{page: '111', account: 'a1'}, {page: '111', account: 'a2'}], pools: [], records: [], jobs: [],
    settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
function driver({scans, extraPages = [], closeThrows = false} = {}) {
  const context = new EventEmitter();
  let scanIndex = 0, caption = '', closed = false;
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const submit = one({isEnabled: async () => true, click: async () => {}});
  const dialog = one({evaluate: async () => ({authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']}),
    locator: () => empty, getByRole: (role, options) => options.name === SELECTORS.submitNames ? submit : empty});
  const editor = one({fill: async text => { caption = text; }, innerText: async () => caption, locator: () => dialog});
  const makePage = initialUrl => {
    let url = initialUrl;
    return {
      url: () => url, goto: async next => { url = next; }, reload: async () => {}, bringToFront: async () => {},
      locator: selector => selector === 'body' ? one({innerText: async () => 'Facebook home'}) : selector === SELECTORS.authenticated ? one({}) : selector === SELECTORS.editor ? editor : empty,
      getByRole: () => empty,
      evaluate: async fn => { if (typeof fn === 'function' && fn.name === 'articleScan') return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : {articles: [], confirmationLinks: []}); return undefined; },
    };
  };
  const page = makePage('about:blank');
  // 额外标签页也是完整页面对象 (有自己的 URL 状态与 goto): getPage
  // 会按 URL 选页, 一个只有 url() 的裸对象会在后续流程里炸掉。
  const extra = extraPages.map(u => makePage(u));
  Object.assign(context, {pages: () => closed ? [] : [...extra, page], newPage: async () => page,
    cookies: async () => [{name: 'c_user', value: '500'}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, close: async () => { if (closeThrows) throw new Error('浏览器拒绝关闭'); closed = true; context.emit('close'); }});
  return {context, page, stats: () => ({closed, caption})};
}
const emptyScans = n => Array.from({length: n}, () => ({articles: []}));
// V8.1.11 (P1-1): 每次 prepare 现在多耗 2 次 preflight 扫描
// (首页 + 专页首页各 1 次 articleScan), 加上基线最多 7 次, 单次
// prepare 最多 9 次; 两次 prepare (草稿 + 发布) = 18 次, 第 21 次
// 才是发帖后出现的新帖。空扫描不够时会把新帖扫进基线, 内容检查
// 误判重复, 发布直接失败。
const successScans = () => [...emptyScans(20), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}];
async function setup(t, {store = storeFor(), fake = driver({scans: successScans()}), logger = null} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v816-test-'));
  const logs = {info: [], warn: [], error: [], detailed: []};
  const service = createBrowserService({store, dataDir, vault: {getAccount: async () => ({}), redact: x => x},
    media: {pathFor: async () => '', saveRemoteThumbnail: async () => ''},
    logger: logger || {info: (e, m) => logs.info.push({e, m}), warn: (e, m) => logs.warn.push({e, m}), error: (e, m) => logs.error.push({e, m}), logErrorDetailed: ctx => { logs.detailed.push(ctx); return {event: ctx.event}; }, clean: v => String(v)},
    launchContext: async () => fake.context, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake, logs};
}
const newJob = patch => ({id: 'j1', page: '111', post: 'p1', account: 'a1', target: '@page', time: '2026-01-01T00:00:00Z', mode: 'automatic', status: 'armed', armedAt: '2026-01-01T00:00:00Z', caption: 'Exact caption', ...patch});

test('任务 4: 独占发布成功后关浏览器, 任务上无待核查窗口', async t => {
  const {service, store, fake} = await setup(t, {store: storeFor({jobs: [newJob()]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, true);
  assert.equal(task.reviewWindow, undefined);
  assert.deepEqual(service.browserSnapshot().reviewWindows, []);
});

test('任务 4: 关闭失败记结构化日志 (任务号、源码位置、原始异常), 发布本身仍成功', async t => {
  const {service, store, fake, logs} = await setup(t, {store: storeFor({jobs: [newJob()]}), fake: driver({scans: successScans(), closeThrows: true})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(store.read().jobs[0].status, 'posted');
  assert.equal(task.autoClosedBrowser, false);
  assert.equal(fake.stats().closed, false);
  const entry = logs.detailed.find(d => d.event === '发布后关闭浏览器失败');
  assert.ok(entry, '应有一条结构化关闭失败诊断');
  assert.equal(entry.taskId, task.id);
  assert.equal(entry.jobId, 'j1');
  assert.equal(entry.phase, 'auto-close-browser');
  assert.equal(entry.sourceFile, 'src/main/browser.cjs');
  assert.equal(entry.linkSaved, true);
  assert.equal(entry.writtenToDb, true);
  assert.match(entry.stack || entry.message || '', /拒绝关闭/);
});

test('任务 4: 共享不关——他人草稿在时保留窗口并登记待核查窗口, 后续可关闭', async t => {
  // 先给 j2 备一份草稿 (awaiting_review, 草稿页仍在该账号浏览器里),
  // 再发 j1: 发布成功后因他人草稿保留窗口, 登记为 j1 的待核查窗口。
  const draftJob = newJob({id: 'j2', post: 'p1', target: '@page', status: 'queued', armedAt: ''});
  const {service, store, fake} = await setup(t, {store: storeFor({jobs: [newJob(), draftJob]})});
  const draftTask = await service.waitForTask(service.prepare('j2', {submit: false}).taskId);
  assert.equal(draftTask.status, 'needs_user');
  assert.equal(store.read().jobs.find(j => j.id === 'j2').status, 'awaiting_review');
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, false);
  assert.ok(task.reviewWindow, '他人草稿保留时应登记待核查窗口');
  assert.equal(task.reviewWindow.contextId, 'a1');
  assert.equal(service.browserSnapshot().reviewWindows.some(w => w.jobId === 'j1'), true);
  // 队列名额已释放 (不永久堵队列), 窗口只是单独登记。
  assert.deepEqual([service.queueStatus().running, service.queueStatus().waiting], [0, 0]);
  const closed = await service.closeReviewWindow('j1');
  assert.deepEqual(closed, {closed: true, reason: 'ok'});
  assert.equal(fake.stats().closed, true);
  assert.deepEqual(await service.closeReviewWindow('j1'), {closed: false, reason: 'no-review-window'});
});

test('V8.1.11 待核查关闭——链接未确认时保存诊断后自动关闭浏览器, 任务不重发', async t => {
  const {service, store, fake} = await setup(t, {store: storeFor({jobs: [newJob()]}), fake: driver({scans: emptyScans(12)})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'needs_user');
  assert.equal(store.read().jobs[0].status, 'needs_review');
  assert.equal(store.read().records.length, 0);
  // V8.1.11 (P0-4): 已提交但链接未确认的任务, 保存候选链接及核查
  // 记录后按“保存诊断信息后自动关闭浏览器”(默认开) 关闭, 不再
  // 永久保留窗口; 因此没有待核查窗口可关, 人工核查时从任务详情
  // 重新打开 (见 v802 的 recover 重开用例)。
  assert.equal(fake.stats().closed, true);
  assert.equal(task.reviewWindow, undefined);
  assert.equal(service.browserSnapshot().reviewWindows.length, 0);
  const closed = await service.closeReviewWindow('j1');
  assert.deepEqual(closed, {closed: false, reason: 'no-review-window'});
});

test('任务 4: 资源快照 5 秒缓存, 浏览器快照含 context 数与残留', async t => {
  const {service} = await setup(t);
  const first = service.resourceSnapshot();
  const second = service.resourceSnapshot();
  assert.equal(first, second, '5 秒内应返回同一缓存快照');
  assert.equal(typeof first.memory.rss, 'number');
  assert.equal(first.browsers.contexts, 0);
  // warning 取决于本机实测可用内存, 不在这里断言真假 (本机内存紧张时
  // warning=true 是正确的实测结果)。
  assert.equal(typeof first.warning, 'boolean');
  const snap = service.browserSnapshot();
  assert.deepEqual([snap.contexts, snap.browsers], [0, 0]);
  assert.deepEqual(snap.residuals, []);
});

test('任务 3: contextCap == maxBrowsers——第 2 个账号窗口触顶, 关掉第 1 个后才能开', async t => {
  const {service} = await setup(t, {store: storeFor({settings: {maxBrowsers: 1}})});
  const first = service.open('a1');
  assert.equal((await service.waitForTask(first.taskId)).status, 'succeeded');
  assert.equal(service.browserSnapshot().contexts, 1);
  const second = service.open('a2');
  const done = await service.waitForTask(second.taskId);
  assert.equal(done.status, 'needs_user');
  assert.match(done.message, /已有 1 个账号窗口/);
  await service.closeAccount('a1');
  assert.equal(service.browserSnapshot().contexts, 0);
  const third = service.open('a2');
  assert.equal((await service.waitForTask(third.taskId)).status, 'succeeded');
});
