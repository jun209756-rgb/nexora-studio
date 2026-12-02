'use strict';
// V8.1.7 浏览器关闭: 按任务归属关闭标签页 + 已关闭对象守卫。
// 只用 fake/stub 的 page/context/browser 对象, 不启动真实浏览器。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {
  decideAutoCloseBrowser, decideClosePages, classifyPages, meaningfulPagesOf,
  createBrowserService, BrowserClosedError, isPageClosed, isContextClosed,
  firstVisible, countVisible, inspectLogin,
} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

const wait = () => new Promise(resolve => setImmediate(resolve));
const FB_PAGE = 'https://www.facebook.com/111/';
const FB_GROUP = 'https://www.facebook.com/groups/777/';
const FB_OTHER = 'https://www.facebook.com/222/';
// 有 url()/close()/isClosed() 的最小 fake page。
const fakePage = (url, {closed = false} = {}) => {
  let isClosed = closed, closeCalls = 0;
  return {
    url: () => url,
    isClosed: () => isClosed,
    close: async () => { closeCalls++; isClosed = true; },
    closeCalls: () => closeCalls,
    locator: () => { throw new Error('fake page has no locator'); },
  };
};
const closeBase = {settingEnabled: true, taskType: 'publish', taskStatus: 'succeeded', results: [{status: 'succeeded', link: 'https://www.facebook.com/111/posts/9'}], taskId: 't1', accountId: 'acct', runningTasks: [], otherDrafts: [], contextExists: true};

// ---------- decideAutoCloseBrowser 新语义 ----------

test('V8.1.7 决策: 只有本任务页 -> 关浏览器, closePages 只有本任务页', () => {
  const own = fakePage(FB_PAGE);
  assert.deepEqual(decideAutoCloseBrowser({...closeBase, ownPages: [own]}),
    {close: true, reason: 'ok', closePages: [own], keepReason: ''});
});

test('V8.1.7 决策: 其他任务页 -> 保留浏览器, 但仍关本任务页 (旧 extra-tabs 不再一票否决)', () => {
  const own = fakePage(FB_PAGE), other = fakePage(FB_GROUP);
  const d = decideAutoCloseBrowser({...closeBase, ownPages: [own], otherTaskPages: [other]});
  assert.equal(d.close, false);
  assert.equal(d.reason, 'other-task-pages');
  assert.deepEqual(d.closePages, [own]);
  assert.match(d.keepReason, /groups\/777/);
  assert.doesNotMatch(d.keepReason, /extra-tabs/);
});

test('V8.1.7 决策: 用户标签页绝不关闭 (不在 closePages 里, 浏览器保留)', () => {
  const own = fakePage(FB_PAGE), user = fakePage(FB_OTHER);
  const d = decideAutoCloseBrowser({...closeBase, ownPages: [own], userPages: [user]});
  assert.equal(d.close, false);
  assert.equal(d.reason, 'user-pages');
  assert.deepEqual(d.closePages, [own]);
  assert.ok(!d.closePages.includes(user), '用户页绝不能出现在 closePages 里');
  assert.match(d.keepReason, /222/);
});

test('V8.1.7 决策: 待核查页保留窗口, 本任务页仍关', () => {
  const own = fakePage(FB_PAGE), review = fakePage(FB_GROUP);
  const d = decideAutoCloseBrowser({...closeBase, ownPages: [own], reviewPages: [review]});
  assert.deepEqual([d.close, d.reason, d.closePages], [false, 'needs-review', [own]]);
});

test('V8.1.7 决策: 全部结束且无保留页 -> 关浏览器 (其他账号的运行任务不拦)', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({...closeBase, ownPages: [own],
    runningTasks: [{taskId: 't9', accountIds: ['other-acct']}]});
  assert.deepEqual(d, {close: true, reason: 'ok', closePages: [own], keepReason: ''});
});

test('V8.1.7 决策: 待核查任务保留窗口, 本任务页也不关 (needs_user, closePages 为空)', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({...closeBase, taskStatus: 'needs_user', ownPages: [own]});
  assert.deepEqual(d, {close: false, reason: 'needs-review', closePages: [], keepReason: '任务待核查，保留浏览器窗口供核查。'});
});

test('V8.1.7 决策: 开关关闭时不关 (disabled, 什么页都不关)', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({...closeBase, settingEnabled: false, ownPages: [own]});
  assert.deepEqual(d, {close: false, reason: 'disabled', closePages: [], keepReason: '已关闭“发布后自动关闭浏览器”设置。'});
});

test('V8.1.7 决策: 兼容旧调用 pageUrls——多标签页不再是 extra-tabs', () => {
  const d = decideAutoCloseBrowser({...closeBase, pageUrls: [FB_PAGE, FB_GROUP]});
  assert.equal(d.close, false);
  assert.equal(d.reason, 'other-task-pages');
  assert.deepEqual(d.closePages, [FB_PAGE]);
  assert.notEqual(d.reason, 'extra-tabs');
});

test('V8.1.7 决策: 失败任务 reason 为 failed; 非发布任务不关', () => {
  assert.equal(decideAutoCloseBrowser({...closeBase, taskStatus: 'failed'}).reason, 'failed');
  assert.equal(decideAutoCloseBrowser({...closeBase, taskType: 'login'}).reason, 'not-publish-task');
});

// ---------- classifyPages 归属分类 ----------

test('V8.1.7 归属分类: 本任务/其他任务/用户/待核查/空白/已关闭各归其位', () => {
  const own = fakePage(FB_PAGE), other = fakePage(FB_GROUP), user = fakePage(FB_OTHER);
  const review = fakePage('https://www.facebook.com/333/');
  const blank = fakePage('about:blank');
  const closed = fakePage('https://www.facebook.com/444/', {closed: true});
  const registry = new Map([
    [own, {page: own, taskId: 't1', jobId: 'j1', accountId: 'acct', kind: 'publish'}],
    [other, {page: other, taskId: 't2', jobId: 'j2', accountId: 'acct', kind: 'publish'}],
    [review, {page: review, taskId: 't3', jobId: 'j3', accountId: 'acct', kind: 'review'}],
  ]);
  const out = classifyPages([own, other, user, review, blank, closed],
    {taskId: 't1', jobId: 'j1', registry, draftPages: [], runningTaskIds: new Set(['t1', 't2', 't3'])});
  assert.deepEqual(out.ownPages, [own]);
  assert.deepEqual(out.otherTaskPages, [other]);
  assert.deepEqual(out.userPages, [user]);
  assert.deepEqual(out.reviewPages, [review]);
  assert.deepEqual(out.blankPages, [blank]);
  assert.equal(out.unreadable, false);
});

test('V8.1.7 归属分类: 他人草稿页优先于登记 (同页被本任务复用仍算待核查, 不关)', () => {
  const shared = fakePage(FB_PAGE);
  const registry = new Map([[shared, {page: shared, taskId: 't1', jobId: 'j1', accountId: 'acct', kind: 'publish'}]]);
  const drafts = new Map([['j2', {page: shared, accountId: 'acct'}]]);
  const out = classifyPages([shared], {taskId: 't1', jobId: 'j1', registry, draftPages: drafts, runningTaskIds: new Set(['t1'])});
  assert.deepEqual(out.reviewPages, [shared]);
  assert.deepEqual(out.ownPages, []);
});

test('V8.1.7 归属分类: 已终结任务的登记视为过期, 其页面按用户页保留 (绝不关闭)', () => {
  const stale = fakePage(FB_PAGE);
  const registry = new Map([[stale, {page: stale, taskId: 't-old', jobId: 'j-old', accountId: 'acct', kind: 'login'}]]);
  const out = classifyPages([stale], {taskId: 't1', jobId: 'j1', registry, draftPages: [], runningTaskIds: new Set(['t1'])});
  assert.deepEqual(out.userPages, [stale]);
  assert.deepEqual(out.ownPages, []);
});

test('V8.1.7 归属分类: 未登记的标签页一律视为用户页; 读不到页面时 unreadable', () => {
  const user = fakePage(FB_PAGE);
  const out = classifyPages([user], {taskId: 't1', jobId: 'j1', registry: [], draftPages: [], runningTaskIds: new Set(['t1'])});
  assert.deepEqual(out.userPages, [user]);
  assert.equal(classifyPages(null).unreadable, true);
  assert.equal(classifyPages(undefined).unreadable, true);
});

test('V8.1.7 关页决策 decideClosePages: 用户/其他任务/待核查各保留浏览器, 只关本任务页', () => {
  const own = fakePage(FB_PAGE), other = fakePage(FB_GROUP), user = fakePage(FB_OTHER);
  assert.deepEqual(decideClosePages({ownPages: [own]}), {close: true, reason: 'ok', closePages: [own], keepReason: ''});
  assert.equal(decideClosePages({ownPages: [own], otherTaskPages: [other]}).reason, 'other-task-pages');
  assert.equal(decideClosePages({ownPages: [own], userPages: [user]}).reason, 'user-pages');
  assert.equal(decideClosePages({ownPages: [own], reviewPages: [other]}).reason, 'needs-review');
});

// ---------- 已关闭对象守卫 ----------

test('V8.1.7 守卫: 已关闭的 fake page 调 firstVisible 抛明确错误, 不是 locator.count 报错', async () => {
  const closedPage = {isClosed: () => true, locator: () => { throw new Error('Target page, context or browser has been closed'); }};
  await assert.rejects(firstVisible(closedPage, 'div'), error => {
    assert.ok(error instanceof BrowserClosedError);
    assert.equal(error.code, 'browser-closed');
    assert.match(error.message, /浏览器页面已关闭/);
    assert.match(error.message, /Target page, context or browser has been closed/);
    assert.doesNotMatch(error.message, /locator\.count/);
    return true;
  });
});

test('V8.1.7 守卫: locator.count 抛 Target closed 时 firstVisible 包装成 BrowserClosedError', async () => {
  const page = {isClosed: () => false,
    locator: () => ({count: async () => { throw new Error('Target page, context or browser has been closed'); }, nth: () => ({isVisible: async () => false})})};
  await assert.rejects(firstVisible(page, 'div'), error => {
    assert.ok(error instanceof BrowserClosedError);
    assert.equal(error.code, 'browser-closed');
    return true;
  });
});

test('V8.1.7 守卫: inspectLogin 在已关闭页面上抛明确错误, 不继续读 body/locator', async () => {
  const closedPage = {isClosed: () => true, url: () => FB_PAGE,
    locator: () => { throw new Error('Target page, context or browser has been closed'); }};
  const context = {pages: () => [closedPage], cookies: async () => []};
  await assert.rejects(inspectLogin(closedPage, context, ''), error => {
    assert.ok(error instanceof BrowserClosedError);
    assert.match(error.message, /浏览器页面已关闭/);
    return true;
  });
});

test('V8.1.7 守卫: countVisible 在已关闭页面上抛 BrowserClosedError', async () => {
  const closedPage = {isClosed: () => true, locator: () => { throw new Error('closed'); }};
  await assert.rejects(countVisible(closedPage, 'div'), error => error instanceof BrowserClosedError);
});

test('V8.1.7 守卫: isPageClosed 对 isClosed() 抛错的 page 视为已关闭; isContextClosed 对 pages() 抛错视为已关闭', () => {
  assert.equal(isPageClosed(null), true);
  assert.equal(isPageClosed(undefined), true);
  assert.equal(isPageClosed({}), false);
  assert.equal(isPageClosed({isClosed: () => { throw new Error('Target page, context or browser has been closed'); }}), true);
  assert.equal(isPageClosed({isClosed: () => false}), false);
  assert.equal(isContextClosed(null), true);
  assert.equal(isContextClosed({pages: () => { throw new Error('Target page, context or browser has been closed'); }}), true);
  assert.equal(isContextClosed({pages: () => []}), false);
  assert.equal(isContextClosed({cookies: async () => []}), false, '没有 pages() 的 stub context 不当作已关闭');
});

// ---------- 服务级: fake 浏览器 ----------

const postLink = 'https://www.facebook.com/111/posts/888/';
function storeFor(extra = {}) {
  let value = {accounts: [{id: 'a1', name: 'Account 1', email: 'a1@example.invalid', fbid: '500'}, {id: 'a2', name: 'Account 2', email: 'a2@example.invalid', fbid: ''}],
    pages: [{id: '111', name: 'Test Page'}], groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}],
    bindings: [{page: '111', account: 'a1'}, {page: '111', account: 'a2'}], pools: [], records: [], jobs: [],
    settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
function driver({scans, closeThrows = false, browserCloseThrows = false, armCloseOnce = false} = {}) {
  const context = new EventEmitter();
  let scanIndex = 0, caption = '', closed = false, armConsumed = false;
  const browserObj = {closed: false, closeThrows: browserCloseThrows,
    isConnected() { return !this.closed; },
    async close() { if (this.closeThrows) throw new Error('浏览器拒绝关闭'); this.closed = true; }};
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const submit = one({isEnabled: async () => true, click: async () => {}});
  const dialog = one({evaluate: async () => ({authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']}),
    locator: () => empty, getByRole: (role, options) => options.name === SELECTORS.submitNames ? submit : empty});
  const editor = one({fill: async text => { caption = text; }, innerText: async () => caption, locator: () => dialog});
  const makePage = initialUrl => {
    let url = initialUrl, pageClosed = false;
    return {
      url: () => url, goto: async next => { url = next; }, reload: async () => {}, bringToFront: async () => {},
      close: async () => { pageClosed = true; }, isClosed: () => pageClosed,
      locator: selector => {
        if (selector === 'body') return one({innerText: async () => { if (armCloseOnce && !armConsumed) { armConsumed = true; pageClosed = true; } return 'Facebook home'; }});
        return selector === SELECTORS.authenticated ? one({}) : selector === SELECTORS.editor ? editor : empty;
      },
      getByRole: () => empty,
      evaluate: async fn => { if (typeof fn === 'function' && fn.name === 'articleScan') return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : {articles: [], confirmationLinks: []}); return undefined; },
    };
  };
  const pagesList = [makePage('about:blank')];
  Object.assign(context, {pages: () => [...pagesList],
    newPage: async () => { const p = makePage('about:blank'); pagesList.push(p); return p; },
    cookies: async () => [{name: 'c_user', value: '500'}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, browser: () => browserObj,
    close: async () => { if (closeThrows) throw new Error('浏览器拒绝关闭'); closed = true; context.emit('close'); }});
  return {context, page: pagesList[0], pagesList, browser: browserObj, stats: () => ({closed, caption, browserClosed: browserObj.closed})};
}
const emptyScans = n => Array.from({length: n}, () => ({articles: []}));
// V8.1.11: 每个发布任务在 preflight 里多做 2 次 articleScan
// (首页检查 1 次 + 专页检查 1 次), 双任务场景下基线/取链接
// 阶段的扫描序号整体后移; 空扫描从 14 条加到 20 条, 让“已发布
// 帖文出现”的那次扫描仍落在取链接阶段, 而不是被基线扫描提前
// 吃掉 (否则内容检查会把基线里的它误判为重复发布)。
// 生产环境不受影响: 基线是 preflight 之后重新取的, preflight
// 的扫描不会污染基线。
const successScans = () => [...emptyScans(20), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}];
async function setup(t, {store = storeFor(), fake = driver({scans: successScans()})} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v817-test-'));
  const logs = {info: [], warn: [], error: [], detailed: []};
  const service = createBrowserService({store, dataDir, vault: {getAccount: async () => ({}), redact: x => x},
    media: {pathFor: async () => '', saveRemoteThumbnail: async () => ''},
    logger: {info: (e, m) => logs.info.push({e, m}), warn: (e, m) => logs.warn.push({e, m}), error: (e, m) => logs.error.push({e, m}), logErrorDetailed: ctx => { logs.detailed.push(ctx); return {event: ctx.event}; }, clean: v => String(v)},
    launchContext: async () => fake.context, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake, logs};
}
const newJob = patch => ({id: 'j1', page: '111', post: 'p1', account: 'a1', target: '@page', time: '2026-01-01T00:00:00Z', mode: 'automatic', status: 'armed', armedAt: '2026-01-01T00:00:00Z', caption: 'Exact caption', ...patch});

test('V8.1.7 服务: 独占发布成功后关浏览器 + 关底层 browser, 登记清空, 队列已释放', async t => {
  const {service, store, fake, logs} = await setup(t, {store: storeFor({jobs: [newJob()]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, true, 'context 应关闭');
  assert.equal(fake.stats().browserClosed, true, 'context.close() 后仍连接的 browser 应再关一次');
  assert.equal(task.autoClosedBrowser, true);
  assert.equal(task.autoCloseDecision.close, true);
  assert.equal(task.autoCloseDecision.reason, 'ok');
  assert.deepEqual(service.pageOwnership(), [], '关闭后归属登记应清空, 不留悬空引用');
  assert.equal(service.browserSnapshot().contexts, 0);
  assert.deepEqual([service.queueStatus().running, service.queueStatus().waiting], [0, 0]);
  assert.ok(logs.info.some(l => l.e === '发布后自动关闭浏览器'), '应记一条关闭成功日志');
});

test('V8.1.7 服务: 他人草稿在时保留浏览器, 但关掉本任务自己的新标签页', async t => {
  const draftJob = newJob({id: 'j2', post: 'p1', target: '@page', status: 'queued', armedAt: ''});
  const {service, store, fake} = await setup(t, {store: storeFor({jobs: [newJob(), draftJob]})});
  const draftTask = await service.waitForTask(service.prepare('j2', {submit: false}).taskId);
  assert.equal(draftTask.status, 'needs_user');
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, false, '他人草稿在时浏览器应保留');
  // pagesList[0] 是 j2 的草稿页 (待核查, 不关); j1 的发帖页是新开的
  // 独立标签页, 发布成功后应已关掉, 不留无用标签页。
  const publishPage = fake.pagesList[fake.pagesList.length - 1];
  assert.equal(publishPage.isClosed(), true, '本任务自己的标签页应已关闭');
  assert.equal(fake.pagesList[0].isClosed(), false, '他人草稿页绝不能关');
  assert.ok(task.reviewWindow, '保留时应登记待核查窗口');
  assert.deepEqual([service.queueStatus().running, service.queueStatus().waiting], [0, 0]);
  const closed = await service.closeReviewWindow('j1');
  assert.deepEqual(closed, {closed: true, reason: 'ok'});
  assert.equal(fake.stats().closed, true);
});

test('V8.1.7 服务: browser.close() 抛错时记残留, 发布结果不受影响', async t => {
  const {service, store, fake} = await setup(t, {store: storeFor({jobs: [newJob()]}), fake: driver({scans: successScans(), browserCloseThrows: true})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  assert.equal(store.read().records[0]?.link, postLink);
  assert.equal(fake.stats().closed, true, 'context 本身应已关闭');
  assert.equal(task.autoClosedBrowser, true);
  assert.ok(service.browserSnapshot().residuals.some(r => /仍连接/.test(r)), 'browser 仍连接应记入残留');
});

test('V8.1.7 服务: 登录中页面关闭后重建一次并成功, 不报 locator.count 错误', async t => {
  const {service, fake, logs} = await setup(t, {fake: driver({armCloseOnce: true})});
  const task = await service.waitForTask(service.login('a1').taskId);
  assert.equal(task.status, 'succeeded');
  assert.ok(logs.info.some(l => l.e === '登录页面已关闭后重建'), '应记一条页面重建日志');
  assert.equal(fake.pagesList[0].isClosed(), true, '被关掉的旧页不再使用');
  assert.equal(fake.pagesList[fake.pagesList.length - 1].isClosed(), false, '重建的新页应是打开的');
});

test('V8.1.7 服务: open 任务登记标签页归属, closeAccount 后登记清空', async t => {
  const {service} = await setup(t);
  const task = await service.waitForTask(service.open('a1').taskId);
  assert.equal(task.status, 'succeeded');
  const ownership = service.pageOwnership();
  assert.equal(ownership.length, 1);
  assert.equal(ownership[0].accountId, 'a1');
  assert.equal(ownership[0].kind, 'open');
  assert.ok(ownership[0].url.startsWith('https://www.facebook.com/'));
  await service.closeAccount('a1');
  assert.deepEqual(service.pageOwnership(), [], 'closeAccount 后登记应清空');
  assert.equal(service.browserSnapshot().contexts, 0);
});
