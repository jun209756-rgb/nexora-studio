'use strict';
// V8.1.5 主进程任务: 任务 2 (发布后自动关闭浏览器)、任务 3 (发布前检查)、
// 任务 9 (同一专页多条帖文发布间隔)。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState, planPageTimes, pageQueueKey} = require('../src/main/domain.cjs');
const {createScheduler, findPageBlocker} = require('../src/main/scheduler.cjs');
const {decideAutoCloseBrowser, meaningfulPagesOf} = require('../src/main/browser.cjs');
const {
  runPreflightStages, checkPreflightContent,
  clampPreflightPageLoadWaitMs, clampPreflightContentWaitMs,
  preflightWaitFromInput, preflightWaitToDisplay,
  DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS, DEFAULT_PREFLIGHT_CONTENT_WAIT_MS,
} = require('../src/main/browser-preflight.cjs');

// ---------- 任务 9: domain.createJobs 按专页排队 ----------

function fullState() {
  const s = defaultState();
  s.pages = [
    {id: '111', name: '专页 A', url: 'https://www.facebook.com/PageA'},
    {id: '222', name: '专页 B', url: 'https://www.facebook.com/PageB'},
  ];
  s.groups = [{id: '777', name: '小组'}, {id: '888', name: '小组二'}];
  s.accounts = [
    {id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'},
    {id: 'acct2', name: 'Miranda', fbid: '501', status: 'verified'},
  ];
  s.posts = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(id => ({id, foreign: 'Amin ' + id, zh: '阿门'}));
  s.pools = [
    {page: '111', group: '777', enabled: true},
    {page: '111', group: '888', enabled: true},
    {page: '222', group: '777', enabled: true},
  ];
  s.bindings = [
    {page: '111', account: 'acct1'},
    {page: '111', account: 'acct2'},
    {page: '222', account: 'acct1'},
    {page: '222', account: 'acct2'},
  ];
  return s;
}
function domainFor(s) { return createDomain({update: (_label, fn) => fn(s)}); }
const entriesFor = (posts, page, accounts = ['acct1']) =>
  posts.map(post => ({post, page, target: '@page', accounts}));

test('任务 9: 5 条同专页、08:00 起、间隔 15 分钟 -> 08:00/08:15/08:30/08:45/09:00', () => {
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: entriesFor(['p1', 'p2', 'p3', 'p4', 'p5'], '111'), startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), [
    '2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z', '2026-12-19T08:30:00.000Z',
    '2026-12-19T08:45:00.000Z', '2026-12-19T09:00:00.000Z',
  ]);
  assert.ok(jobs.every(j => j.autoDelayed === false && j.autoDelayReason === ''));
});

test('任务 9: 主页与小组共享同一专页队列 (键只有专页 ID, 没有账号/目标)', () => {
  assert.equal(pageQueueKey({page: '111', target: '@page'}), '111');
  assert.equal(pageQueueKey({page: '111', target: '777'}), '111');
  assert.equal(pageQueueKey({page: '111', target: '777', account: 'acct2'}), '111');
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: [
    {post: 'p1', page: '111', target: '@page', accounts: ['acct1']},
    {post: 'p2', page: '111', target: '777', accounts: ['acct1']},
    {post: 'p3', page: '111', target: '888', accounts: ['acct1']},
  ], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), ['2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z', '2026-12-19T08:30:00.000Z']);
});

test('任务 9: 不同账号操作同一专页也共享间隔; 不同专页各自独立', () => {
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: [
    {post: 'p1', page: '111', target: '@page', accounts: ['acct1']},
    {post: 'p2', page: '111', target: '@page', accounts: ['acct2']},
    {post: 'p3', page: '222', target: '@page', accounts: ['acct1']},
    {post: 'p4', page: '222', target: '@page', accounts: ['acct2']},
  ], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), [
    '2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z',
    '2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z',
  ]);
});

test('任务 9: 撞上已有任务时间自动顺延到下一空闲槽, 标 autoDelayed 与原因, 不覆盖', () => {
  const s = fullState();
  s.jobs = [{id: 'old', post: 'p6', page: '111', target: '@page', account: 'acct1', mode: 'automatic', status: 'queued', time: '2026-12-19T08:15:00.000Z', caption: 'Amin p6'}];
  const jobs = domainFor(s).createJobs({entries: entriesFor(['p1', 'p2', 'p3'], '111'), startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  // V8.1.23: 与已有排帖（08:15）至少错开 2–5 分钟（随机整分钟），本批内仍按 15 分钟间隔。
  const ms = jobs.map(j => Date.parse(j.time)), old = Date.parse('2026-12-19T08:15:00.000Z');
  assert.equal(jobs[0].time, '2026-12-19T08:00:00.000Z');
  assert.ok(ms[1] - old >= 2 * 60000 && ms[1] - old <= 5 * 60000, 'second job is 2-5 min after the existing one');
  assert.equal((ms[1] - old) % 60000, 0);
  assert.ok(ms[2] - ms[1] >= 15 * 60000);
  assert.equal(jobs[0].autoDelayed, false);
  assert.equal(jobs[1].autoDelayed, true);
  assert.match(jobs[1].autoDelayReason, /顺延/);
  assert.equal(jobs[2].autoDelayed, false);
  // 旧任务的时间没有被改动。
  assert.equal(s.jobs.find(j => j.id === 'old').time, '2026-12-19T08:15:00.000Z');
});

test('任务 9: 不传 intervalMinutes 时取配置中心的默认排帖间隔', () => {
  const s = fullState();
  s.settings.publishIntervalMinutes = 30;
  const jobs = domainFor(s).createJobs({entries: entriesFor(['p1', 'p2'], '111'), startAt: '2026-12-19T08:00:00Z', mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), ['2026-12-19T08:00:00.000Z', '2026-12-19T08:30:00.000Z']);
});

test('任务 9: planPageTimes 纯函数, 间隔为 0 时冲突用 1 分钟步进找空闲槽', () => {
  const planned = planPageTimes({pages: ['111', '111'], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 0, existingTimesByPage: new Map([['111', new Set([Date.parse('2026-12-19T08:00:00Z')])]])});
  assert.equal(planned[0].time, '2026-12-19T08:01:00.000Z');
  assert.equal(planned[0].autoDelayed, true);
  assert.equal(planned[1].time, '2026-12-19T08:02:00.000Z');
});

test('任务 9: 一帖一任务与永不重发未弱化 (同一位置重复排帖仍抛错)', () => {
  const s = fullState();
  domainFor(s).createJobs({entries: entriesFor(['p1'], '111'), startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '@page', accounts: ['acct2']}], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
  s.jobs = [];
  s.records = [{id: 'r1', post: 'p1', page: '111', target: '@page', account: 'acct1', link: 'https://www.facebook.com/111/posts/1', published: '2026-12-19T08:00:00.000Z', history: []}];
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '@page', accounts: ['acct2']}], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
});

// ---------- 任务 9: scheduler 按专页队列串行放行 ----------

const timestamp = Date.parse('2026-11-27T12:00:00Z');
function schedFixture(jobs) {
  let state = {jobs, bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}, {page: '222', account: 'acct2'}], pools: [{page: '111', group: '999', enabled: true}], records: [], accounts: [{id: 'acct', name: '账号'}, {id: 'acct2', name: '账号二'}]};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [], tasks = [];
  const browser = {listTasks: () => tasks, prepare: (id, options) => { calls.push({id, ...options}); store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; }); tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']}); }, cancel: () => {}};
  const scheduler = createScheduler({store, browser, now: () => timestamp, autoTick: false});
  return {scheduler, store, browser, calls, tasks};
}
const schedJob = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'queued', mode: 'automatic', time: new Date(timestamp - 1000).toISOString(), created: new Date(timestamp - 60000).toISOString(), ...patch});

test('任务 9: 调度器同专页一次只放一条, 前一条 running 时后一条不提前', async () => {
  const f = schedFixture([schedJob(), schedJob({id: 'j2', post: 'p2', created: new Date(timestamp - 30000).toISOString()})]);
  f.scheduler.start(['j1', 'j2']);
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1']);
  // 前一条仍在跑, 再 tick 也不放后一条。
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1']);
  // 前一条已发布, 后一条才放行。
  f.store.update('finish', s => { s.jobs.find(j => j.id === 'j1').status = 'posted'; });
  f.tasks.find(t => t.jobId === 'j1').status = 'succeeded';
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1', 'j2']);
  f.scheduler.close();
});

test('任务 9: 不同专页同一 tick 各放一条; 跨账号同专页仍排队', async () => {
  const f = schedFixture([
    schedJob(),
    schedJob({id: 'j2', page: '222', post: 'p2', account: 'acct2', accounts: ['acct2'], created: new Date(timestamp - 30000).toISOString()}),
    schedJob({id: 'j3', post: 'p3', account: 'acct2', accounts: ['acct2'], created: new Date(timestamp - 20000).toISOString()}),
  ]);
  // j3 与 j1 同专页 111, 只是换了账号: 仍要等 j1, j2 (专页 222) 不受影响。
  f.scheduler.start(['j1', 'j2', 'j3']);
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1', 'j2']);
  f.scheduler.close();
});

test('任务 9: findPageBlocker 只认执行中的前一条; queued/needs_review/paused 不拦', () => {
  const base = schedJob({id: 'j2', post: 'p2'});
  const earlier = patch => schedJob({id: 'j1', post: 'p1', created: new Date(timestamp - 60000).toISOString(), ...patch});
  assert.equal(findPageBlocker(base, [earlier({status: 'armed'}), base]).id, 'j1');
  assert.equal(findPageBlocker(base, [earlier({status: 'running'}), base]).id, 'j1');
  assert.equal(findPageBlocker(base, [earlier({status: 'awaiting_review'}), base]).id, 'j1');
  assert.equal(findPageBlocker(base, [earlier({status: 'rechecking'}), base]).id, 'j1');
  assert.equal(findPageBlocker(base, [earlier({status: 'queued'}), base]), null);
  assert.equal(findPageBlocker(base, [earlier({status: 'needs_review'}), base]), null);
  assert.equal(findPageBlocker(base, [earlier({status: 'paused'}), base]), null);
  assert.equal(findPageBlocker(base, [earlier({status: 'posted'}), base]), null);
  // 不同专页的前一条不拦。
  assert.equal(findPageBlocker(base, [earlier({status: 'running', page: '222'}), base]), null);
  // 排在后面的不拦前面的。
  assert.equal(findPageBlocker(earlier({status: 'armed'}), [earlier({status: 'armed'}), base]), null);
});

test('任务 9: 调度器放行仍受浏览器同账号互斥叠加 (两者都要满足)', async () => {
  const f = schedFixture([schedJob(), schedJob({id: 'j2', page: '222', post: 'p2', created: new Date(timestamp - 30000).toISOString()})]);
  f.scheduler.start(['j1', 'j2']);
  // 账号 acct 正被一个采集任务占用: j1 (acct) 与 j2 (acct) 都不动。
  f.tasks.push({id: 'task-collect', type: 'collect', status: 'running', accountIds: ['acct']});
  await f.scheduler.tick();
  assert.deepEqual(f.calls, []);
  f.scheduler.close();
});

// ---------- 任务 2: 自动关闭浏览器 ----------

test('任务 2: autoClose 默认开启, preflight 等待时间有合理默认值', () => {
  const s = defaultState();
  assert.equal(s.settings.autoCloseBrowserAfterPost, true);
  assert.equal(s.settings.preflightPageLoadWaitMs, DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS);
  assert.equal(s.settings.preflightContentWaitMs, DEFAULT_PREFLIGHT_CONTENT_WAIT_MS);
  assert.equal(DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS, 15000);
  assert.equal(DEFAULT_PREFLIGHT_CONTENT_WAIT_MS, 5000);
});

test('任务 2: 成功 + 真实链接 + 单页 -> 关; 排队等待的同账号任务不再拦关闭', () => {
  const base = {settingEnabled: true, taskType: 'publish', taskStatus: 'succeeded', results: [{status: 'succeeded', link: 'https://www.facebook.com/111/posts/9'}], taskId: 't1', accountId: 'acct', runningTasks: [], otherDrafts: [], pageUrls: ['https://www.facebook.com/111/'], contextExists: true};
  assert.deepEqual(decideAutoCloseBrowser(base), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
  // V8.1.4 的断点之一: 等待中的同账号任务曾一票否决关闭; 现在只拦
  // 正在运行的同账号任务, 等待任务由队列释放后接上。
  assert.deepEqual(decideAutoCloseBrowser({...base, waitingTasks: [{taskId: 't2', accountIds: ['acct']}]}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
  assert.deepEqual(decideAutoCloseBrowser({...base, runningTasks: [{taskId: 't2', accountIds: ['acct']}]}), {close: false, reason: 'other-running-task', closePages: ['https://www.facebook.com/111/'], keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭本任务自己的标签页。'});
});

test('任务 2: 失败 / 无链接 / 设置关 / 无 context / 他人草稿都保留窗口; 多标签页只保留浏览器、仍关本任务页', () => {
  const base = {settingEnabled: true, taskType: 'publish', taskStatus: 'succeeded', results: [{status: 'succeeded', link: 'https://www.facebook.com/111/posts/9'}], taskId: 't1', accountId: 'acct', runningTasks: [], otherDrafts: [], pageUrls: ['https://www.facebook.com/111/'], contextExists: true};
  assert.deepEqual(decideAutoCloseBrowser({...base, taskStatus: 'needs_user'}), {close: false, reason: 'needs-review', closePages: [], keepReason: '任务待核查，保留浏览器窗口供核查。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, taskStatus: 'failed'}), {close: false, reason: 'failed', closePages: [], keepReason: '任务未成功（failed），保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, results: [{status: 'succeeded'}]}), {close: false, reason: 'no-saved-link', closePages: [], keepReason: '没有已保存的成功链接，保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, results: []}), {close: false, reason: 'no-saved-link', closePages: [], keepReason: '没有已保存的成功链接，保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, settingEnabled: false}), {close: false, reason: 'disabled', closePages: [], keepReason: '已关闭“发布后自动关闭浏览器”设置。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, contextExists: false}), {close: false, reason: 'no-context', closePages: [], keepReason: '账号浏览器已不存在。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, otherDrafts: ['job-x']}), {close: false, reason: 'other-draft', closePages: ['https://www.facebook.com/111/'], keepReason: '同账号还有其他任务的待核查草稿（job-x），保留浏览器；仅关闭本任务自己的标签页。'});
  // V8.1.7: 旧 'extra-tabs' 已取消 —— 多标签页不再一票否决关闭,
  // 只保留浏览器, 本任务自己的页 (第 1 个) 仍要关。
  assert.deepEqual(decideAutoCloseBrowser({...base, pageUrls: ['https://www.facebook.com/111/', 'https://www.facebook.com/groups/777/']}), {close: false, reason: 'other-task-pages', closePages: ['https://www.facebook.com/111/'], keepReason: '保留其他任务的标签页：https://www.facebook.com/groups/777/；仅关闭本任务自己的标签页。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, pageUrls: null}), {close: false, reason: 'pages-unreadable', closePages: [], keepReason: '无法读取浏览器标签页，保留浏览器窗口。'});
  assert.deepEqual(decideAutoCloseBrowser({...base, taskType: 'login'}), {close: false, reason: 'not-publish-task', closePages: [], keepReason: '非发布类任务，不自动关闭浏览器。'});
  // 重新核查 / 补录链接成功后同样可以关 (同样以写库收尾)。
  assert.deepEqual(decideAutoCloseBrowser({...base, taskType: 'recheck-link'}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
  assert.deepEqual(decideAutoCloseBrowser({...base, taskType: 'recover-link'}), {close: true, reason: 'ok', closePages: ['https://www.facebook.com/111/'], keepReason: ''});
});

test('任务 2: about:blank 空白页不算多余标签页; 已关闭的页不算', () => {
  const page = url => ({url: () => url, isClosed: () => false});
  const closedPage = url => ({url: () => url, isClosed: () => true});
  const context = {pages: () => [page('about:blank'), page('https://www.facebook.com/111/'), closedPage('https://www.facebook.com/groups/777/')]};
  assert.equal(meaningfulPagesOf(context).length, 1);
  assert.equal(meaningfulPagesOf({pages: () => { throw new Error('no pages'); }}), null);
});

// ---------- 任务 3: 发布前检查 ----------

test('任务 3: 各阶段记实际耗时与结果, 失败即停, 不跑后面阶段', async () => {
  const logged = [];
  const logger = {info: (event, message) => logged.push({event, ...JSON.parse(message)})};
  const ran = [];
  const result = await runPreflightStages([
    {name: 'page-load', run: async () => { ran.push('page-load'); await new Promise(r => setTimeout(r, 5)); return {ok: true, detail: {route: 'page'}}; }},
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
    assert.equal(entry.jobId, 'job-1');
    assert.equal(typeof entry.durationMs, 'number');
    assert.ok(entry.durationMs >= 0);
    assert.equal(typeof entry.ok, 'boolean');
  }
  assert.equal(logged[0].stage, 'page-load');
  assert.equal(logged[0].ok, true);
  assert.ok(logged[0].durationMs >= 5);
  assert.equal(logged[1].stage, 'login');
  assert.equal(logged[1].ok, false);
  assert.equal(logged[1].error, '登录状态未确认。');
});

test('任务 3: 全部阶段通过时 passed=true, 阶段顺序与名字完整', async () => {
  const logged = [];
  const logger = {info: (event, message) => logged.push(JSON.parse(message))};
  const result = await runPreflightStages([
    {name: 'page-load', run: async () => ({ok: true})},
    {name: 'login', run: async () => ({ok: true})},
    {name: 'identity', run: async () => ({ok: true, warning: 'session-cookie-mismatch'})},
    {name: 'target', run: async () => ({ok: true})},
    {name: 'content', run: async () => ({ok: true, warning: 'no-articles-loaded'})},
  ], {logger, taskId: 't', jobId: 'j'});
  assert.equal(result.passed, true);
  assert.equal(result.failedStage, '');
  assert.deepEqual(result.stages.map(s => s.name), ['page-load', 'login', 'identity', 'target', 'content']);
  assert.equal(logged.length, 5);
  assert.ok(result.stages.every(s => typeof s.durationMs === 'number'));
});

test('任务 3: 内容检查——同作者同正文判重复, 待审核判停, 其余放行', () => {
  const page = {id: '111', name: '专页', url: 'https://www.facebook.com/111'};
  const job = {page: '111', target: '777'};
  const caption = 'Amin';
  const article = (authorLinks, body) => ({authorLinks, body, links: ['https://www.facebook.com/groups/777/posts/1'], postLinks: ['https://www.facebook.com/groups/777/posts/1']});
  const dup = checkPreflightContent({scan: {articles: [article(['https://www.facebook.com/111/'], 'Amin')]}, job, page, caption});
  assert.equal(dup.ok, false);
  assert.match(dup.error, /重复/);
  assert.equal(dup.detail.duplicateCaptionCandidate, true);
  const pending = checkPreflightContent({scan: {articles: [], pendingApproval: true}, job, page, caption});
  assert.equal(pending.ok, false);
  assert.match(pending.error, /待审核/);
  const otherAuthor = checkPreflightContent({scan: {articles: [article(['https://www.facebook.com/999/'], 'Amin')]}, job, page, caption});
  assert.equal(otherAuthor.ok, true);
  // 纯图片帖 (正文为空) 不因同作者判重复: captionMatched 恒为 false。
  const mediaOnly = checkPreflightContent({scan: {articles: [article(['https://www.facebook.com/111/'], '')]}, job, page, caption: ''});
  assert.equal(mediaOnly.ok, true);
  const empty = checkPreflightContent({scan: {articles: []}, job, page, caption});
  assert.equal(empty.ok, true);
  assert.equal(empty.warning, 'no-articles-loaded');
});

test('任务 3: 等待时间钳制与毫秒/秒换算', () => {
  assert.equal(clampPreflightPageLoadWaitMs(undefined), 15000);
  assert.equal(clampPreflightPageLoadWaitMs('abc'), 15000);
  assert.equal(clampPreflightPageLoadWaitMs(999999), 120000);
  assert.equal(clampPreflightPageLoadWaitMs(-5), 0);
  assert.equal(clampPreflightContentWaitMs(undefined), 5000);
  assert.equal(clampPreflightContentWaitMs(999999), 60000);
  assert.equal(preflightWaitFromInput('15', 's'), 15000);
  assert.equal(preflightWaitFromInput('500', 'ms'), 500);
  assert.equal(preflightWaitFromInput('abc', 's'), null);
  assert.deepEqual(preflightWaitToDisplay(15000), {value: 15, unit: 's'});
  assert.deepEqual(preflightWaitToDisplay(2500), {value: 2500, unit: 'ms'});
});

test('任务 3: 配置中心保存等待时间 (非法值回落, 超限钳制)', () => {
  const s = defaultState();
  const domain = createDomain({update: (_label, fn) => fn(s)});
  const saved = domain.saveSettings({preflightPageLoadWaitMs: 30000, preflightContentWaitMs: 2000});
  assert.equal(saved.preflightPageLoadWaitMs, 30000);
  assert.equal(saved.preflightContentWaitMs, 2000);
  const clamped = domain.saveSettings({preflightPageLoadWaitMs: 999999, preflightContentWaitMs: -1});
  assert.equal(clamped.preflightPageLoadWaitMs, 120000);
  assert.equal(clamped.preflightContentWaitMs, 0);
});
