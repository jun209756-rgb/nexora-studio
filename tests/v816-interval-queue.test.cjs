'use strict';
// V8.1.6 主进程任务 1/3: 同专页发布间隔引擎、立即执行顺次排开、
// 并发 1-50、replan 预览/确认写。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState, planPageTimes, replanJobTimes, applyReplannedTimes, resolveDefaultPageInterval, clampDefaultPageIntervalMinutes} = require('../src/main/domain.cjs');
const {createScheduler, findPageBlocker, findPageIntervalBlocker, planStartNowTimes} = require('../src/main/scheduler.cjs');
const {createBrowserQueue, clampMaxBrowsers, MAX_BROWSERS} = require('../src/main/browser-queue.cjs');

function fullState() {
  const s = defaultState();
  s.pages = [
    {id: '111', name: '专页 A', url: 'https://www.facebook.com/PageA'},
    {id: '222', name: '专页 B', url: 'https://www.facebook.com/PageB'},
  ];
  s.groups = [{id: '777', name: '小组'}];
  s.accounts = [
    {id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'},
    {id: 'acct2', name: 'Miranda', fbid: '501', status: 'verified'},
  ];
  s.posts = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(id => ({id, foreign: 'Amin ' + id, zh: '阿门'}));
  s.pools = [{page: '111', group: '777', enabled: true}];
  s.bindings = [
    {page: '111', account: 'acct1'},
    {page: '111', account: 'acct2'},
    {page: '222', account: 'acct1'},
    {page: '222', account: 'acct2'},
  ];
  return s;
}
function domainFor(s) { return createDomain({read: () => s, update: (_label, fn) => fn(s)}); }
const entriesFor = (posts, page, accounts = ['acct1']) =>
  posts.map(post => ({post, page, target: '@page', accounts}));

// ---------- planPageTimes 新签名 ----------

test('任务 1: 新签名 5 条 08:00 起间隔 15 -> 08:00/08:15/08:30/08:45/09:00', () => {
  const planned = planPageTimes({startTime: '2026-12-19T08:00:00Z', intervalMinutes: 15, count: 5, existingTimes: [], page: '111'});
  assert.deepEqual(planned.map(p => p.time), [
    '2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z', '2026-12-19T08:30:00.000Z',
    '2026-12-19T08:45:00.000Z', '2026-12-19T09:00:00.000Z',
  ]);
  assert.ok(planned.every(p => p.autoDelayed === false));
});

test('任务 1: 旧签名仍可用 (createJobs 5 条同专页)', () => {
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: entriesFor(['p1', 'p2', 'p3', 'p4', 'p5'], '111'), startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), [
    '2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z', '2026-12-19T08:30:00.000Z',
    '2026-12-19T08:45:00.000Z', '2026-12-19T09:00:00.000Z',
  ]);
});

test('任务 1: 新签名冲突自动顺延, 不覆盖已有任务时间', () => {
  const planned = planPageTimes({startTime: '2026-12-19T08:00:00Z', intervalMinutes: 15, count: 3, existingTimes: ['2026-12-19T08:15:00.000Z'], page: '111'});
  assert.deepEqual(planned.map(p => p.time), ['2026-12-19T08:00:00.000Z', '2026-12-19T08:30:00.000Z', '2026-12-19T08:45:00.000Z']);
  assert.equal(planned[1].autoDelayed, true);
  assert.match(planned[1].autoDelayReason, /顺延/);
  const s = fullState();
  s.jobs = [{id: 'old', post: 'p6', page: '111', target: '@page', account: 'acct1', mode: 'automatic', status: 'queued', time: '2026-12-19T08:15:00.000Z', caption: 'Amin p6'}];
  domainFor(s).createJobs({entries: entriesFor(['p1', 'p2'], '111'), startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.equal(s.jobs.find(j => j.id === 'old').time, '2026-12-19T08:15:00.000Z');
});

test('任务 1: 不同专页独立; 同专页换账号也共享间隔', () => {
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: [
    {post: 'p1', page: '111', target: '@page', accounts: ['acct1']},
    {post: 'p2', page: '111', target: '@page', accounts: ['acct2']},
    {post: 'p3', page: '222', target: '@page', accounts: ['acct1']},
  ], startAt: '2026-12-19T08:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), ['2026-12-19T08:00:00.000Z', '2026-12-19T08:15:00.000Z', '2026-12-19T08:00:00.000Z']);
});

// ---------- 新设置 defaultPageIntervalMinutes ----------

test('任务 1: 新设置默认 15; 改后立即用于后续任务, 不重启', () => {
  const s = fullState();
  assert.equal(s.settings.defaultPageIntervalMinutes, 15);
  assert.equal(resolveDefaultPageInterval(s.settings), 15);
  const domain = domainFor(s);
  const saved = domain.saveSettings({defaultPageIntervalMinutes: 30});
  assert.equal(saved.defaultPageIntervalMinutes, 30);
  // 旧键同步成同一个值, 新旧界面不再各写各的。
  assert.equal(saved.publishIntervalMinutes, 30);
  const jobs = domain.createJobs({entries: entriesFor(['p1', 'p2'], '111'), startAt: '2026-12-19T08:00:00Z', mode: 'automatic'});
  assert.deepEqual(jobs.map(j => j.time), ['2026-12-19T08:00:00.000Z', '2026-12-19T08:30:00.000Z']);
  // 只改旧键时新键跟着同步, 下一批同样生效。
  domain.saveSettings({publishIntervalMinutes: 60});
  assert.equal(s.settings.defaultPageIntervalMinutes, 60);
  assert.throws(() => domain.saveSettings({defaultPageIntervalMinutes: 1441}), /0 至 1440/);
  assert.throws(() => domain.saveSettings({defaultPageIntervalMinutes: -1}), /0 至 1440/);
  assert.equal(clampDefaultPageIntervalMinutes('x'), 15);
});

test('任务 1: 旧数据只有 publishIntervalMinutes=30 时新键沿用它, 不静默回 15', () => {
  const {normalizeLegacyState} = require('../src/main/domain.cjs');
  const s = normalizeLegacyState({settings: {publishIntervalMinutes: 30}, jobs: [], posts: []});
  assert.equal(s.settings.defaultPageIntervalMinutes, 30);
  assert.equal(resolveDefaultPageInterval(s.settings), 30);
});

// ---------- replan 只预览, 确认后才写 ----------

const replanJobs = () => [
  {id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct1', status: 'queued', time: '2026-12-19T08:00:00.000Z', created: '2026-11-01T00:00:00.000Z'},
  {id: 'j2', page: '111', post: 'p2', target: '@page', account: 'acct1', status: 'queued', time: '2026-12-19T08:15:00.000Z', created: '2026-11-01T00:01:00.000Z'},
  {id: 'j3', page: '222', post: 'p3', target: '@page', account: 'acct1', status: 'queued', time: '2026-12-19T08:00:00.000Z', created: '2026-11-01T00:02:00.000Z'},
];

test('任务 1: replan 只预览不覆盖原任务; apply 确认后才写', () => {
  const jobs = replanJobs();
  const preview = replanJobTimes(jobs, '111', 15, '2026-12-19T09:00:00Z');
  assert.deepEqual(preview.map(p => [p.jobId, p.time]), [['j1', '2026-12-19T09:00:00.000Z'], ['j2', '2026-12-19T09:15:00.000Z']]);
  assert.equal(preview[0].originalTime, '2026-12-19T08:00:00.000Z');
  // 预览没有改原任务, 另一专页也不在预览里。
  assert.equal(jobs[0].time, '2026-12-19T08:00:00.000Z');
  assert.equal(jobs[2].time, '2026-12-19T08:00:00.000Z');
  assert.equal(preview.some(p => p.jobId === 'j3'), false);
  const updated = applyReplannedTimes(jobs, preview);
  assert.deepEqual(updated, ['j1', 'j2']);
  assert.equal(jobs[0].time, '2026-12-19T09:00:00.000Z');
  assert.equal(jobs[1].time, '2026-12-19T09:15:00.000Z');
  assert.equal(jobs[2].time, '2026-12-19T08:00:00.000Z');
});

test('任务 1: domain previewReplan/applyReplan 两步分开走库', () => {
  const s = fullState();
  s.jobs = replanJobs();
  const domain = domainFor(s);
  const preview = domain.previewReplan({page: '111', intervalMinutes: 30, startTime: '2026-12-19T10:00:00Z'});
  assert.deepEqual(preview.map(p => p.time), ['2026-12-19T10:00:00.000Z', '2026-12-19T10:30:00.000Z']);
  assert.equal(s.jobs[0].time, '2026-12-19T08:00:00.000Z');
  const result = domain.applyReplan(preview);
  assert.deepEqual(result.updated, ['j1', 'j2']);
  assert.equal(s.jobs[0].time, '2026-12-19T10:00:00.000Z');
});

// ---------- 立即执行按专页顺次排开 ----------

const timestamp = Date.parse('2026-11-27T12:00:00Z');
function schedFixture(jobs, settings = {}) {
  let state = {jobs, bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}, {page: '222', account: 'acct2'}], pools: [{page: '111', group: '999', enabled: true}], records: [], accounts: [{id: 'acct', name: '账号'}, {id: 'acct2', name: '账号二'}], settings};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [], tasks = [];
  const browser = {listTasks: () => tasks, prepare: (id, options) => { calls.push({id, ...options}); store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; }); tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']}); }, cancel: () => {}};
  const scheduler = createScheduler({store, browser, now: () => timestamp, autoTick: false});
  return {scheduler, store, browser, calls, tasks};
}
const schedJob = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'queued', mode: 'automatic', time: new Date(timestamp - 1000).toISOString(), created: new Date(timestamp - 60000).toISOString(), ...patch});

test('任务 1: planStartNowTimes 同专页顺次排开, 不同专页各自从现在起算', () => {
  const jobs = [schedJob(), schedJob({id: 'j2', post: 'p2', created: new Date(timestamp - 30000).toISOString()}), schedJob({id: 'j3', page: '222', post: 'p3', created: new Date(timestamp - 20000).toISOString()})];
  const planned = planStartNowTimes(jobs, timestamp, 15);
  const byId = new Map(planned.map(p => [p.jobId, p.timeMs]));
  assert.equal(byId.get('j1'), timestamp);
  assert.equal(byId.get('j2'), timestamp + 15 * 60000);
  assert.equal(byId.get('j3'), timestamp);
});

test('任务 1: 批量立即执行 (startNow) 按专页顺次排开, 不再压平成现在', () => {
  const f = schedFixture([schedJob(), schedJob({id: 'j2', post: 'p2', created: new Date(timestamp - 30000).toISOString()}), schedJob({id: 'j3', page: '222', post: 'p3', account: 'acct2', accounts: ['acct2'], created: new Date(timestamp - 20000).toISOString()})], {defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15});
  f.scheduler.startNow(['j1', 'j2', 'j3']);
  const rows = f.store.read().jobs;
  const byId = new Map(rows.map(j => [j.id, j.time]));
  assert.equal(byId.get('j1'), new Date(timestamp).toISOString());
  assert.equal(byId.get('j2'), new Date(timestamp + 15 * 60000).toISOString());
  assert.equal(byId.get('j3'), new Date(timestamp).toISOString());
  // 首条立即跑, 同专页第二条要等到间隔时间才到期, 不同专页可并行。
  f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1', 'j3']);
  f.scheduler.close();
});

test('任务 1: 立即执行仍守一帖一任务与永不重发 (待核查任务不自动重提交)', () => {
  const f = schedFixture([schedJob({status: 'needs_review', submissionAttemptedAt: '2026-11-27T11:00:00.000Z'})]);
  assert.throws(() => f.scheduler.startNow(['j1']), /待核查|核查/);
  f.scheduler.close();
});

// ---------- 调度器: 延迟阻塞 + 实际完成时间顺延 ----------

test('任务 1: 延迟阻塞——前一条 running 时后一条不启动, 完成后才放行', async () => {
  const f = schedFixture([schedJob(), schedJob({id: 'j2', post: 'p2', created: new Date(timestamp - 30000).toISOString()})]);
  f.scheduler.start(['j1', 'j2']);
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1']);
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1']);
  f.store.update('finish', s => { s.jobs.find(j => j.id === 'j1').status = 'posted'; });
  f.tasks.find(t => t.jobId === 'j1').status = 'succeeded';
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1', 'j2']);
  f.scheduler.close();
});

test('任务 1: 按实际完成时间顺延——前一条刚完成不久, 后一条未到间隔不启动', () => {
  const nowMs = timestamp;
  const finished = schedJob({id: 'j1', post: 'p1', status: 'posted', finishedAt: new Date(nowMs - 5 * 60000).toISOString(), published: new Date(nowMs - 5 * 60000).toISOString(), time: new Date(nowMs - 20 * 60000).toISOString()});
  const next = schedJob({id: 'j2', post: 'p2', status: 'armed', time: new Date(nowMs - 1000).toISOString(), created: new Date(nowMs - 30000).toISOString()});
  const blocker = findPageIntervalBlocker(next, [finished, next], nowMs, 15);
  assert.ok(blocker);
  assert.equal(blocker.blockedBy.id, 'j1');
  assert.equal(blocker.readyAtMs, nowMs + 10 * 60000);
  // 前一条 20 分钟前完成 (已过间隔) 就不拦; 没有完成时间记录也不拦。
  const old = {...finished, finishedAt: new Date(nowMs - 20 * 60000).toISOString(), published: new Date(nowMs - 20 * 60000).toISOString()};
  assert.equal(findPageIntervalBlocker(next, [old, next], nowMs, 15), null);
  const noTime = {...finished}; delete noTime.finishedAt; delete noTime.published;
  assert.equal(findPageIntervalBlocker(next, [noTime, next], nowMs, 15), null);
  // 不同专页不拦; 间隔为 0 不拦。
  assert.equal(findPageIntervalBlocker(next, [{...finished, page: '222'}, next], nowMs, 15), null);
  assert.equal(findPageIntervalBlocker(next, [finished, next], nowMs, 0), null);
});

test('任务 1: findPageBlocker 仍只认执行中的前一条', () => {
  const base = schedJob({id: 'j2', post: 'p2'});
  const earlier = patch => schedJob({id: 'j1', post: 'p1', created: new Date(timestamp - 60000).toISOString(), ...patch});
  assert.equal(findPageBlocker(base, [earlier({status: 'running'}), base]).id, 'j1');
  assert.equal(findPageBlocker(base, [earlier({status: 'queued'}), base]), null);
  assert.equal(findPageBlocker(base, [earlier({status: 'needs_review'}), base]), null);
});

// ---------- 并发 1-300 ----------

test('任务 3: clamp 1-300 与边界 (0->1、301->300、非数字->默认)', () => {
  assert.equal(MAX_BROWSERS, 300);
  assert.equal(clampMaxBrowsers(0), 1);
  assert.equal(clampMaxBrowsers(1), 1);
  assert.equal(clampMaxBrowsers(50), 50);
  assert.equal(clampMaxBrowsers(300), 300);
  assert.equal(clampMaxBrowsers(301), 300);
  assert.equal(clampMaxBrowsers(999), 300);
  assert.equal(clampMaxBrowsers('x'), 2);
  assert.equal(clampMaxBrowsers(undefined), 2);
  assert.equal(clampMaxBrowsers('25'), 25);
  assert.equal(clampMaxBrowsers('180'), 180);
  const q = createBrowserQueue({maxBrowsers: 999});
  assert.equal(q.maxBrowsers, 300);
});

test('任务 3: 降低上限不中断正在执行的任务, 只影响后续放行', () => {
  const q = createBrowserQueue({maxBrowsers: 50});
  q.enqueue('t1', ['a1']);
  q.enqueue('t2', ['a2']);
  q.enqueue('t3', ['a3']);
  assert.equal(q.tryAcquire().taskId, 't1');
  assert.equal(q.tryAcquire().taskId, 't2');
  assert.equal(q.setMaxBrowsers(1), 1);
  // 正在跑的 t1/t2 不受影响, 仍在 running 里; 后续放行被新上限拦住。
  assert.equal(q.runningCount(), 2);
  assert.equal(q.tryAcquire(), null);
  assert.equal(q.release('t1'), true);
  // 仍有 1 个在跑, 达到新上限 1, t3 继续等。
  assert.equal(q.tryAcquire(), null);
  assert.equal(q.release('t2'), true);
  assert.equal(q.tryAcquire().taskId, 't3');
});

test('任务 3: 调度器放行以 queue.maxBrowsers 为准, 超量排队', async () => {
  const f = schedFixture([
    schedJob(),
    schedJob({id: 'j2', page: '222', post: 'p2', account: 'acct2', accounts: ['acct2'], created: new Date(timestamp - 30000).toISOString()}),
  ], {maxBrowsers: 1});
  f.scheduler.start(['j1', 'j2']);
  await f.scheduler.tick();
  // 上限 1: 只放一条, 另一条排队等下一轮。
  assert.equal(f.calls.length, 1);
  f.scheduler.close();
});

test('任务 3: 调度器放行仍受同账号互斥叠加', async () => {
  const f = schedFixture([schedJob(), schedJob({id: 'j2', page: '222', post: 'p2', created: new Date(timestamp - 30000).toISOString()})]);
  f.scheduler.start(['j1', 'j2']);
  f.tasks.push({id: 'task-collect', type: 'collect', status: 'running', accountIds: ['acct']});
  await f.scheduler.tick();
  assert.deepEqual(f.calls, []);
  f.scheduler.close();
});
