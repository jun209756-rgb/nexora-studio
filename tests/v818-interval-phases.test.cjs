'use strict';
// V8.1.8 B 路: 同专页间隔从任务实际结束 (intervalBaseAt) 起算、四阶段
// (phase)、发布前/后检查、人工等待、诊断日志。只用 fake store / fake
// browser / 假时钟, 不登录、不发帖、不跑全套。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createScheduler, findPageIntervalBlocker, intervalReadyAtMs, isLegalTransition} = require('../src/main/scheduler.cjs');
const {createDomain, defaultState, normalizeLegacyState, validateState} = require('../src/main/domain.cjs');
const {createBrowserService} = require('../src/main/browser.cjs');
const {validateCompositeAsset, sniffImageMime, clampManualWaitMs, createManualWaiter, decidePostCheck, isLegalPhaseTransition, JOB_PHASES} = require('../src/main/browser-preflight.cjs');
const {createLogger, buildDiagnosis, DETAIL_FIELDS} = require('../src/main/logger.cjs');
const {findIntervalReadyAtMs, deriveSchedulerStatus} = require('../src/main/scheduler-panel.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

const timestamp = Date.parse('2026-11-27T12:00:00Z');
const postLink = 'https://www.facebook.com/111/posts/888/';

// ---------- 调度器夹具 (仿 v817) ----------

function makeScheduler(jobs = [], additions = {}) {
  let nowMs = timestamp;
  let state = {jobs, bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [], accounts: [{id: 'acct', name: '账号'}], settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}, ...additions};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [], tasks = [];
  // 仿真实 browser.prepare 的状态门: 只有 queued/paused/failed/armed/
  // awaiting_review 能进, waiting_interval 必须先由调度器置回 armed。
  const browser = {listTasks: () => tasks, prepare: (id, options) => {
    const live = store.read().jobs.find(j => j.id === id);
    if (!['queued', 'paused', 'failed', 'armed', 'awaiting_review'].includes(live.status)) throw new Error('此任务当前不能重新准备 (状态 ' + live.status + ')');
    calls.push({id, statusAtPrepare: live.status, ...options});
    store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; });
    tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']});
  }, cancel: () => {}};
  const logs = [];
  const logger = {info: (e, m) => logs.push({level: 'info', event: e, message: m}), warn: (e, m) => logs.push({level: 'warn', event: e, message: m}), error: (e, err) => logs.push({level: 'error', event: e, message: String(err?.message || err)}), logErrorDetailed: ctx => logs.push({level: 'error', event: ctx.event, jobId: ctx.jobId, detail: ctx})};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.8', ...(additions.schedulerOpts || {})});
  return {scheduler, store, browser, calls, tasks, logs, setNow: v => { nowMs = v; }, getNow: () => nowMs};
}
const sJob = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'armed', armedAt: new Date(timestamp).toISOString(), mode: 'automatic', time: new Date(timestamp - 1000).toISOString(), created: new Date(timestamp - 60000).toISOString(), ...patch});

// ---------- 1. 间隔从 intervalBaseAt (关闭完成) 起算, 不是 published ----------

test('V8.1.8: 间隔从 intervalBaseAt 起算, finishedAt/published 只是旧任务回落', () => {
  // 前一条 5 分钟前写完链接, 但 1 分钟前才关完浏览器: 按新口径仍拦。
  const finished = sJob({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), intervalBaseAt: new Date(timestamp - 1 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()});
  const blocked = findPageIntervalBlocker(sJob(), [finished, sJob()], timestamp, 15);
  assert.ok(blocked, '关闭完成才 1 分钟, 应拦');
  assert.equal(blocked.baseField, 'intervalBaseAt');
  assert.equal(blocked.readyAtMs, timestamp - 1 * 60000 + 15 * 60000);
  // 反例: 关闭完成已 20 分钟, 但链接写入才 5 分钟 —— 旧口径会拦, 新口径放行。
  const oldBase = sJob({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), intervalBaseAt: new Date(timestamp - 20 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()});
  assert.equal(findPageIntervalBlocker(sJob(), [oldBase, sJob()], timestamp, 15), null, '起算点是 intervalBaseAt, 不是 finishedAt');
  // 旧任务没有 intervalBaseAt: 回落到 finishedAt, 不丢间隔。
  const legacy = sJob({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()});
  const legacyBlocked = findPageIntervalBlocker(sJob(), [legacy, sJob()], timestamp, 15);
  assert.ok(legacyBlocked);
  assert.equal(legacyBlocked.baseField, 'finishedAt');
  assert.equal(intervalReadyAtMs(timestamp, 15), timestamp + 15 * 60000);
  assert.equal(intervalReadyAtMs(timestamp, 0), null);
});

test('V8.1.8: 被间隔拦住的任务进 waiting_interval, tick 不改 time, 到了自动派发', async () => {
  const finished = sJob({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), intervalBaseAt: new Date(timestamp - 5 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()});
  const next = sJob({created: new Date(timestamp - 30000).toISOString()});
  const f = makeScheduler([finished, next]);
  const timeBefore = next.time;
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
  const waiting = f.store.read().jobs.find(j => j.id === 'j1');
  assert.equal(waiting.status, 'waiting_interval');
  assert.equal(waiting.time, timeBefore, '被拦住不得改 time');
  assert.ok(waiting.delayUntil, '放行时刻须持久化到 job 行');
  assert.equal(waiting.delayUntil, new Date(timestamp - 5 * 60000 + 15 * 60000).toISOString());
  assert.ok(f.logs.some(l => l.event === '到期任务等待发布间隔' && JSON.parse(l.message).intervalBaseAt), '间隔日志须带 intervalBaseAt');
  // readyAt 到了: 自动派发, 且领取时状态已是 armed (真实 prepare 才接受)。
  f.setNow(timestamp + 10 * 60000 + 1000);
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].statusAtPrepare, 'armed', '领取须先把 waiting_interval 置回 armed, 否则真实 prepare 拒绝');
  assert.equal(f.store.read().jobs.find(j => j.id === 'j1').status, 'running');
  f.scheduler.close();
});

test('V8.1.8: waiting_interval 状态转移合法 (调度器领取路径)', () => {
  assert.ok(isLegalTransition('waiting_interval', 'armed'));
  assert.ok(isLegalTransition('waiting_interval', 'running'));
  assert.ok(isLegalTransition('armed', 'waiting_interval'));
  assert.ok(!isLegalTransition('waiting_interval', 'posted'));
  assert.ok(!isLegalTransition('waiting_interval', 'needs_review'));
});

// ---------- 2. domain: 新字段与发布后检查异常的豁免 ----------

function domainState() {
  const s = defaultState();
  s.pages = [{id: '111', name: '专页 A', url: 'https://www.facebook.com/PageA'}];
  s.groups = [{id: '777', name: '小组'}];
  s.accounts = [{id: 'acct', name: 'Carroll', status: 'verified'}];
  s.posts = [{id: 'p1', foreign: 'Amin p1', zh: '阿门'}, {id: 'p2', foreign: 'Amin p2', zh: '阿门'}];
  s.pools = [{page: '111', group: '777', enabled: true}];
  s.bindings = [{page: '111', account: 'acct'}];
  return s;
}

test('V8.1.8: 新建任务带 phase/intervalBaseAt/检查耗时字段, 默认空', () => {
  const s = domainState();
  const domain = createDomain({read: () => s, update: (_label, fn) => fn(s)});
  const [job] = domain.createJobs({entries: [{post: 'p1', page: '111', target: '@page', accounts: ['acct']}], startAt: '2026-11-27T11:59:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.equal(job.phase, '');
  assert.equal(job.intervalBaseAt, '');
  assert.equal(job.browserCloseResult, '');
  assert.equal(job.preflightDurationMs, null);
  assert.equal(job.postcheckDurationMs, null);
  assert.equal(job.postcheckPassed, null);
  assert.equal(job.postcheckError, '');
});

test('V8.1.8: 发布后检查异常的 needs_review + 已有记录, 数据库仍可加载且不被取消', () => {
  const s = domainState();
  s.jobs = [{id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'needs_review', mode: 'automatic', time: '2026-11-27T11:00:00Z', created: '2026-11-27T10:00:00Z', caption: 'Amin p1', submissionAttemptedAt: '2026-11-27T11:00:00Z', error: '发布后检查未通过'}];
  s.records = [{id: 'r1', page: '111', post: 'p1', target: '@page', account: 'acct', link: 'https://www.facebook.com/111/posts/123', published: '2026-11-27T11:00:00Z', captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: {caption: 'Amin p1', zh: '', mediaId: '', thumbMedia: '', mime: '', drive: '', bgId: '', promo: '', source: 'job', known: true}}];
  const out = validateState(s);
  assert.equal(out.jobs[0].status, 'needs_review', '已提交的待核查任务不因已有记录被取消');
  assert.equal(out.jobs[0].phase, '');
  assert.equal(out.jobs[0].intervalBaseAt, '');
});

test('V8.1.8: normalizeLegacyState 给旧任务补新字段默认值', () => {
  const out = normalizeLegacyState({jobs: [{id: 'a', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'armed', time: '2026-12-19T08:00:00Z', mode: 'automatic', caption: ''}], posts: [{id: 'p1', foreign: 'x', zh: ''}], pages: [{id: '111', name: 'A'}], accounts: [{id: 'acct', name: 'C'}]});
  assert.equal(out.jobs[0].phase, '');
  assert.equal(out.jobs[0].intervalBaseAt, '');
  assert.equal(out.jobs[0].postcheckPassed, null);
});

// ---------- 3. preflight 合成图拦截 (纯函数) ----------

test('V8.1.8: preflight 拦截“有 bgId 无合成图”, 不得用原图代替', () => {
  const blocked = validateCompositeAsset({bgId: '12345', assetComposite: ''});
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /已指定背景图ID但未生成合成图/);
  assert.match(blocked.error, /不得用原图代替/);
  assert.equal(validateCompositeAsset({bgId: '', assetComposite: ''}).ok, true, '无背景图、无合成图不拦');
  assert.equal(validateCompositeAsset({bgId: '12345', assetComposite: 'a'.repeat(64), compositeExists: false}).ok, false, '合成图不存在要拦');
  assert.match(validateCompositeAsset({bgId: '12345', assetComposite: 'a'.repeat(64), compositeExists: false}).error, /合成图文件不存在/);
  assert.equal(validateCompositeAsset({bgId: '12345', assetComposite: 'a'.repeat(64), compositeExists: true, compositeDecodable: false}).ok, false, '合成图无法解码要拦');
  assert.equal(validateCompositeAsset({bgId: '12345', assetComposite: 'a'.repeat(64), compositeExists: true, compositeDecodable: true}).ok, true);
});

test('V8.1.8: sniffImageMime 只认 PNG/JPEG/WebP/GIF 文件头', () => {
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), 'image/png');
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from('RIFFxxxxWEBP', 'latin1')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('GIF89a', 'latin1')), 'image/gif');
  assert.equal(sniffImageMime(Buffer.from('not-an-image-file', 'latin1')), '');
  assert.equal(sniffImageMime(Buffer.alloc(0)), '');
});

// ---------- 4. 发布后检查判定 (纯函数) ----------

test('V8.1.8: decidePostCheck 覆盖身份/正文/图片/待审核', () => {
  const pass = decidePostCheck({linkOpened: true, authorOk: true, captionOk: true, captionChecked: true, imageStatus: 'matched'});
  assert.equal(pass.passed, true);
  assert.equal(decidePostCheck({linkOpened: false, authorOk: true, captionOk: true, captionChecked: true, imageStatus: 'skipped'}).passed, false, '链接打不开要拦');
  assert.equal(decidePostCheck({linkOpened: true, authorOk: false, captionOk: true, captionChecked: true, imageStatus: 'skipped'}).passed, false, '作者不对要拦');
  assert.equal(decidePostCheck({linkOpened: true, authorOk: true, captionOk: false, captionChecked: true, imageStatus: 'skipped'}).passed, false, '正文不对要拦');
  assert.equal(decidePostCheck({linkOpened: true, authorOk: true, captionOk: true, captionChecked: true, imageStatus: 'skipped', pendingApproval: true}).passed, false, '待审核要拦');
  assert.equal(decidePostCheck({linkOpened: true, authorOk: true, captionOk: true, captionChecked: false, imageStatus: 'missing'}).passed, false, '纯图片帖没图要拦');
  assert.equal(decidePostCheck({linkOpened: true, authorOk: true, captionOk: true, captionChecked: false, imageStatus: 'mismatch'}).passed, false, '图片不一致要拦');
  const warn = decidePostCheck({linkOpened: true, authorOk: true, captionOk: true, captionChecked: true, imageStatus: 'unconfirmed'});
  assert.equal(warn.passed, true, '有正文帖图片无法唯一确认只记警告, 不拦');
  assert.equal(warn.checks.find(c => c.name === 'image').warning, 'image-unconfirmed');
});

// ---------- 5. 阶段机 ----------

test('V8.1.8: phase 流转 preflight→publishing→postcheck→closing→done, 不许跳阶段', () => {
  assert.deepEqual(JOB_PHASES, ['preflight', 'publishing', 'postcheck', 'closing', 'done']);
  assert.ok(isLegalPhaseTransition('', 'preflight'));
  assert.ok(isLegalPhaseTransition('preflight', 'publishing'));
  assert.ok(isLegalPhaseTransition('publishing', 'postcheck'));
  assert.ok(isLegalPhaseTransition('postcheck', 'closing'));
  assert.ok(isLegalPhaseTransition('closing', 'done'));
  assert.ok(!isLegalPhaseTransition('', 'publishing'), '不能跳过 preflight');
  assert.ok(!isLegalPhaseTransition('preflight', 'done'), '不能跳过中间阶段');
  assert.ok(!isLegalPhaseTransition('publishing', 'done'), '不能跳过 postcheck/closing');
  assert.ok(!isLegalPhaseTransition('done', 'preflight'), 'done 是终态');
  assert.ok(isLegalPhaseTransition('publishing', 'preflight'), '失败重试可回 preflight 再查一遍');
});

// ---------- 6. 人工等待 ----------

test('V8.1.8: clampManualWaitMs 默认 0, 上限 30 分钟', () => {
  assert.equal(clampManualWaitMs(undefined), 0);
  assert.equal(clampManualWaitMs(-5), 0);
  assert.equal(clampManualWaitMs(60000), 60000);
  assert.equal(clampManualWaitMs(999999999), 30 * 60 * 1000);
});

test('V8.1.8: 人工预览超时自动继续 (假时钟一次跑完 5 分钟, 不真等)', async () => {
  let nowMs = 1000000;
  const waiter = createManualWaiter({clock: () => nowMs, sleep: async ms => { nowMs += ms; }, pollMs: 1000});
  const task = {id: 't1'};
  const result = await waiter.wait(task, {kind: 'preflight-preview', ms: 5 * 60 * 1000, isCanceled: () => false});
  assert.equal(result.skipped, false);
  assert.equal(result.timedOut, true, '超时自动继续');
  assert.equal(result.finishedEarly, false);
  assert.equal(result.waitedMs, 5 * 60 * 1000);
  assert.equal(waiter.pendingCount(), 0);
  assert.equal(task.manualWait, undefined, '等待结束清除任务上的等待标记');
});

test('V8.1.8: 人工等待可提前完成, 取消返回 canceled', async () => {
  const waiter = createManualWaiter({pollMs: 10});
  const task = {id: 't2'};
  const waiting = waiter.wait(task, {kind: 'postcheck-view', ms: 60000});
  assert.equal(task.manualWait.kind, 'postcheck-view', '等待中任务须带 manualWait, 供界面显示“完成预览”');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(waiter.finish('t2'), {finished: true, kind: 'postcheck-view'});
  const done = await waiting;
  assert.equal(done.finishedEarly, true);
  assert.equal(done.timedOut, false);
  assert.ok(done.waitedMs < 5000, '提前完成不等满 60 秒');
  assert.deepEqual(waiter.finish('no-such-task'), {finished: false, reason: 'no-manual-wait'});
  let polls = 0;
  const canceled = await waiter.wait({id: 't3'}, {kind: 'preflight-preview', ms: 60000, isCanceled: () => ++polls > 2});
  assert.equal(canceled.canceled, true);
});

// ---------- 7. 诊断日志新字段 ----------

test('V8.1.8: 诊断日志带两段耗时/结束时间/间隔起算/下一条预计启动/关闭结果', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v818-log-'));
  try {
    const logger = createLogger({directory: dir, version: '8.1.8'});
    const item = logger.logErrorDetailed({event: '发布后检查异常', error: new Error('作者不对'), taskId: 't1', jobId: 'j1', phase: 'postcheck', preflightDurationMs: 1234, postcheckDurationMs: 567, finishedAt: '2026-11-27T12:00:00.000Z', intervalBaseAt: '2026-11-27T12:01:00.000Z', nextReadyAt: '2026-11-27T12:16:00.000Z', browserCloseResult: 'closed', sourceFile: 'src/main/browser.cjs'});
    assert.equal(item.detail.preflightDurationMs, 1234);
    assert.equal(typeof item.detail.preflightDurationMs, 'number');
    assert.equal(item.detail.postcheckDurationMs, 567);
    assert.equal(item.detail.finishedAt, '2026-11-27T12:00:00.000Z');
    assert.equal(item.detail.intervalBaseAt, '2026-11-27T12:01:00.000Z');
    assert.equal(item.detail.nextReadyAt, '2026-11-27T12:16:00.000Z');
    assert.equal(item.detail.browserCloseResult, 'closed');
    assert.equal(item.detail.phase, 'postcheck');
    assert.ok(item.detail.stack, '错误须保留堆栈');
    const d = buildDiagnosis({event: 'x', preflightDurationMs: 10, intervalBaseAt: '2026-11-27T12:01:00.000Z', browserCloseResult: 'kept:needs-review'});
    assert.equal(d.preflightDurationMs, 10);
    assert.equal(d.browserCloseResult, 'kept:needs-review');
    assert.ok(DETAIL_FIELDS.includes('intervalBaseAt') && DETAIL_FIELDS.includes('nextReadyAt'));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// ---------- 8. 面板倒计时按间隔放行时刻算 ----------

test('V8.1.8: 面板间隔按 intervalBaseAt 算, 下一条倒计时指到 delayUntil', () => {
  const jobs = [
    sJob({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), intervalBaseAt: new Date(timestamp - 1 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()}),
    sJob({status: 'waiting_interval', delayUntil: new Date(timestamp + 14 * 60000).toISOString(), created: new Date(timestamp - 30000).toISOString()}),
  ];
  assert.equal(findIntervalReadyAtMs(jobs[1], jobs, 15, timestamp), timestamp - 1 * 60000 + 15 * 60000);
  const status = deriveSchedulerStatus({jobs, settings: {defaultPageIntervalMinutes: 15, timezone: 'Europe/Athens'}, nowMs: timestamp});
  assert.equal(status.nextJob.id, 'j1');
  assert.equal(status.nextJob.readyAtMs, timestamp + 14 * 60000, '倒计时按 delayUntil, 不是已过的计划时间');
  assert.equal(status.countdownMs, 14 * 60000);
  assert.notEqual(status.countdownText, '已到期');
});

// ---------- 9. 浏览器服务: 完整发布流程 (假浏览器, 仿 browser-state) ----------

const wait = () => new Promise(resolve => setImmediate(resolve));
function storeFor(extra = {}) {
  let value = {accounts: [{id: 'acct', name: 'Account', email: 'test@example.invalid', fbid: '500'}], pages: [{id: '111', name: 'Test Page'}],
    groups: [], posts: [{id: 'p1', foreign: 'Exact caption', drive: ''}], bindings: [{page: '111', account: 'acct'}], pools: [], records: [], jobs: [], settings: {}, media: [], ...extra};
  return {read: () => structuredClone(value), update: (label, f) => { const next = structuredClone(value); f(next); value = next; return structuredClone(value); }};
}
const newJob = patch => ({id: 'j1', page: '111', post: 'p1', account: 'acct', target: '@page', time: '2026-01-01T00:00:00Z', mode: 'automatic', status: 'armed', armedAt: '2026-01-01T00:00:00Z', caption: 'Exact caption', ...patch});
function driver({scans, detailScan, onClick} = {}) {
  const context = new EventEmitter(); let url = 'about:blank', scanIndex = 0, caption = '', clicks = 0, fills = 0, closed = false;
  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extras => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras});
  const submit = one({isEnabled: async () => true, click: async () => { clicks++; await onClick?.(); }});
  const dialog = one({evaluate: async () => ({authorLinks: ['https://www.facebook.com/111/'], authorNames: ['Test Page']}),
    locator: () => empty, getByRole: (role, options) => options.name === SELECTORS.submitNames ? submit : empty});
  const editor = one({fill: async text => {caption = text; fills++;}, innerText: async () => caption, locator: () => dialog});
  const page = {
    url: () => url, goto: async next => { url = next; }, reload: async () => {}, bringToFront: async () => {},
    locator: selector => selector === 'body' ? one({innerText: async () => 'Facebook home'}) : selector === SELECTORS.authenticated ? one({}) : selector === SELECTORS.editor ? editor : empty,
    getByRole: () => empty,
    evaluate: async fn => {
      if (typeof fn === 'function' && fn.name === 'articleScan') {
        // 帖文详情页 (发布后检查) 走 detailScan, 信息流走 scans 队列。
        // 链接尾斜杠可能被 cleanPublishedLink 归一化, 比对时去掉。
        if (detailScan && url.replace(/\/$/, '') === postLink.replace(/\/$/, '')) return structuredClone(detailScan);
        return structuredClone(scans ? scans[Math.min(scanIndex++, scans.length - 1)] : {articles: [], confirmationLinks: []});
      }
      return undefined;
    },
  };
  Object.assign(context, {pages: () => closed ? [] : [page], newPage: async () => page, cookies: async () => [{name: 'c_user', value: '500'}, {name: 'i_user', value: '111'}],
    setDefaultTimeout: () => {}, close: async () => { closed = true; context.emit('close'); }});
  return {context, page, stats: () => ({clicks, fills, closed, caption})};
}
async function setup(t, {store = storeFor(), fake = driver(), media = {}, logger} = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v818-browser-')); let launches = 0;
  const service = createBrowserService({store, dataDir, logger, vault: {getAccount: async () => ({}), redact: x => x}, media: {pathFor: async () => '', saveRemoteThumbnail: async () => '', exists: () => false, ...media},
    launchContext: async (...args) => { launches++; return fake.context; }, sleep: wait});
  t.after(async () => { await service.close(); fs.rmSync(dataDir, {recursive: true, force: true}); });
  return {service, store, fake, launches: () => launches};
}
const feedScans = [...Array.from({length: 13}, () => ({articles: []})), {articles: [{authorLinks: ['https://facebook.com/111/'], links: [postLink], body: 'Exact caption'}]}];
// V8.1.11: preflight 里首页检查与专页检查各做 1 次 articleScan,
// 再加基线扫描 (initial + 最多 6 次滚动加载), “新帖文出现”的那次
// 扫描必须落在取链接阶段, 不能被基线提前吃掉 (否则内容检查误判
// 重复发布); 空扫描从 7 条加到 13 条。生产环境不受影响: 基线是
// preflight 之后重新取的。
const goodDetail = {canonical: postLink, articles: [{authorLinks: ['https://facebook.com/111/'], authorNames: ['Test Page'], links: [postLink], body: 'Exact caption', images: []}]};
const badDetail = {canonical: postLink, articles: [{authorLinks: ['https://facebook.com/222/'], authorNames: ['Other Page'], links: [postLink], body: 'Different body', images: []}]};

test('V8.1.8: 完整发布走 preflight→publishing→postcheck→closing→done, 间隔从关闭完成起算', async t => {
  const phases = [];
  const store = storeFor({jobs: [newJob()]});
  const rawUpdate = store.update;
  store.update = (label, fn) => { const out = rawUpdate(label, fn); const phase = store.read().jobs[0]?.phase; if (phase && phases[phases.length - 1] !== phase) phases.push(phase); return out; };
  const fake = driver({scans: feedScans, detailScan: goodDetail});
  const {service} = await setup(t, {fake, store});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded');
  const job = store.read().jobs[0];
  assert.equal(job.status, 'posted');
  assert.deepEqual(phases, ['preflight', 'publishing', 'postcheck', 'closing', 'done'], '阶段须按顺序流转, 实际写库顺序: ' + phases.join('>'));
  assert.equal(job.phase, 'done');
  assert.equal(job.postcheckPassed, true);
  assert.equal(typeof job.preflightDurationMs, 'number');
  assert.equal(typeof job.postcheckDurationMs, 'number');
  assert.ok(job.finishedAt, '链接写入时间');
  assert.ok(job.intervalBaseAt, '间隔起算时间须在关闭完成后写');
  assert.ok(job.intervalBaseAt >= job.finishedAt, '间隔起算 (关闭完成) 不早于链接写入: ' + job.intervalBaseAt + ' vs ' + job.finishedAt);
  assert.equal(job.browserCloseResult, 'closed');
  assert.equal(store.read().records.length, 1);
  assert.equal(store.read().records[0].link, postLink);
});

test('V8.1.8: 发布后检查异常 → needs_review, 绝不重发, 间隔仍从任务结束起算', async t => {
  const fake = driver({scans: feedScans, detailScan: badDetail});
  const {service, store} = await setup(t, {fake, store: storeFor({jobs: [newJob()]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'needs_user', '检查异常的任务等人工核对');
  const job = store.read().jobs[0];
  assert.equal(job.status, 'needs_review');
  assert.equal(job.postcheckPassed, false);
  assert.match(job.postcheckError, /发布后检查未通过/);
  assert.equal(job.phase, 'postcheck', '异常停在 postcheck, 不进 done');
  assert.equal(store.read().records.length, 1, '链接已保存, 记录仍在');
  assert.ok(job.submissionAttemptedAt, '提交标记是防重发的锁');
  assert.ok(job.intervalBaseAt, '异常任务的间隔也从本次任务结束起算');
  // 拒绝重发: 已有记录的任务先撞上 jobResources 的“已登记”拦截,
  // 无记录的待核查任务撞上 prepare 的“核查”拦截, 两道都拦, 文案不同。
  assert.throws(() => service.prepare('j1', {submit: true}), /核查|已登记/, '提交过的 job 绝不能再进 prepare');
  assert.throws(() => service.prepare('j1', {submit: false}), /核查|已登记/);
});

test('V8.1.8: preflight 拦截“有 bgId 无合成图”, 浏览器不开、帖子不发', async t => {
  const {service, store, launches} = await setup(t, {store: storeFor({jobs: [newJob({bgId: '12345', assetComposite: ''})]})});
  const task = await service.waitForTask(service.prepare('j1', {submit: true}).taskId);
  assert.equal(task.status, 'failed');
  assert.match(task.message, /已指定背景图ID但未生成合成图/);
  assert.match(task.message, /不得用原图代替/);
  assert.equal(launches(), 0, '拦截在开浏览器之前');
  assert.equal(store.read().records.length, 0);
  assert.notEqual(store.read().jobs[0].status, 'posted');
});

test('V8.1.8: 发布前人工预览可提前完成, 不等满设置时长', async t => {
  const fake = driver({scans: feedScans, detailScan: goodDetail});
  const store = storeFor({jobs: [newJob()], settings: {preflightManualPreviewMs: 60000}});
  const {service} = await setup(t, {fake, store});
  const {taskId} = service.prepare('j1', {submit: true});
  // 等任务进入人工预览, 再点“完成预览”。
  const deadline = Date.now() + 8000;
  let sawWait = false;
  for (;;) {
    const live = service.listTasks().find(x => x.id === taskId);
    if (live?.manualWait?.kind === 'preflight-preview') { sawWait = true; break; }
    if (live && ['succeeded', 'failed', 'needs_user', 'canceled'].includes(live.status)) break;
    if (Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(sawWait, '应进入发布前人工预览等待');
  assert.deepEqual(service.finishPreview(taskId), {taskId, finished: true, kind: 'preflight-preview'});
  const task = await service.waitForTask(taskId);
  assert.equal(task.status, 'succeeded', '提前完成后自动继续发布');
  assert.equal(store.read().jobs[0].phase, 'done');
});

test('V8.1.8: 无等待中的任务时 finishManualWait 返回 no-manual-wait', async t => {
  const {service} = await setup(t, {});
  assert.deepEqual(service.finishManualWait('no-such-task'), {taskId: 'no-such-task', finished: false, reason: 'no-manual-wait'});
});
