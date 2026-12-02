'use strict';
// V8.1.11 C1 路: P1-3 等待定时的帖文立即执行。只用 fake store +
// fake browser, 不登录、不发帖。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduler} = require('../src/main/scheduler.cjs');

const timestamp = Date.parse('2026-11-27T12:00:00Z');
function make(jobs = [], additions = {}) {
  let nowMs = timestamp;
  let state = {jobs, bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [], accounts: [{id: 'acct', name: '账号'}], settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}, ...additions};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [], tasks = [];
  const browser = {listTasks: () => tasks, prepare: (id, options) => { calls.push({id, ...options}); store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; }); tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']}); }, cancel: () => {}};
  const logs = [];
  const logger = {info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.11', ...(additions.schedulerOpts || {})});
  return {scheduler, store, browser, calls, tasks, logs, setNow: v => { nowMs = v; }, getNow: () => nowMs};
}
const job = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'queued', armedAt: '', mode: 'automatic', time: new Date(timestamp + 3600e3).toISOString(), created: new Date(timestamp - 60000).toISOString(), ...patch});

test('P1-3: 立即执行改现有任务的调度计划, 不创建重复任务', async () => {
  const f = make([job()]);
  const before = f.store.read().jobs.length;
  f.scheduler.startNow(['j1']);
  const after = f.store.read().jobs;
  assert.equal(after.length, before, '不得新建任务');
  assert.equal(after[0].id, 'j1');
  assert.equal(after[0].time, new Date(timestamp).toISOString(), '开始时间改到现在');
  assert.equal(after[0].status, 'armed');
  await f.scheduler.tick();
  assert.deepEqual(f.calls, [{id: 'j1', submit: true}]);
  f.scheduler.close();
});

test('P1-3: 同一任务二次立即执行被拦 (派发后状态为 running, 不可再启动)', async () => {
  const f = make([job()]);
  f.scheduler.startNow(['j1']);
  await f.scheduler.tick();
  assert.equal(f.store.read().jobs[0].status, 'running');
  assert.throws(() => f.scheduler.startNow(['j1']), /只能启动/);
  assert.equal(f.calls.length, 1, '只派发一次, 无重复执行');
  f.scheduler.close();
});

test('P1-3: needs_review 不可立即执行 (须先核查真实链接)', () => {
  const f = make([job({status: 'needs_review', submissionAttemptedAt: '2026-11-27T11:00:00.000Z'})]);
  assert.throws(() => f.scheduler.startNow(['j1']), /待核查|核查/);
  assert.equal(f.store.read().jobs[0].status, 'needs_review');
  f.scheduler.close();
});

test('P1-3: awaiting_manual 不可立即执行 (只能人工登记链接或取消)', () => {
  const f = make([job({status: 'awaiting_manual'})]);
  assert.throws(() => f.scheduler.startNow(['j1']), /人工操作/);
  assert.equal(f.store.read().jobs[0].status, 'awaiting_manual');
  f.scheduler.close();
});

test('P1-3: 已提交过 (submissionAttemptedAt) 的任务不可立即执行, 不重发', () => {
  const f = make([job({status: 'queued', submissionAttemptedAt: '2026-11-27T11:00:00.000Z'})]);
  assert.throws(() => f.scheduler.startNow(['j1']), /提交阶段|核查/);
  f.scheduler.close();
});

test('P1-3: 多条同专页任务: 第一条立即执行, 后续守间隔; 不同专页并行', async () => {
  const f = make([
    job(),
    job({id: 'j2', post: 'p2', created: new Date(timestamp - 30000).toISOString()}),
    job({id: 'j3', page: '222', post: 'p3', account: 'acct2', accounts: ['acct2'], created: new Date(timestamp - 20000).toISOString()}),
  ], {bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}, {page: '222', account: 'acct2'}], accounts: [{id: 'acct', name: '账号'}, {id: 'acct2', name: '账号二'}]});
  f.scheduler.startNow(['j1', 'j2', 'j3']);
  const rows = f.store.read().jobs;
  const byId = new Map(rows.map(j => [j.id, j.time]));
  assert.equal(byId.get('j1'), new Date(timestamp).toISOString(), '同专页第一条立即执行');
  assert.equal(byId.get('j2'), new Date(timestamp + 15 * 60000).toISOString(), '同专页第二条按间隔延后');
  assert.equal(byId.get('j3'), new Date(timestamp).toISOString(), '不同专页各自从现在起算');
  assert.equal(rows.length, 3, '不得新建任务');
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1', 'j3'], '首轮只派发已到期的两条');
  f.scheduler.close();
});

test('P1-3: 人工确认模式整批立即执行仍抛错 (旧行为锁定: 界面先过滤, 后端拦截)', () => {
  const f = make([job({mode: 'review'})]);
  assert.throws(() => f.scheduler.startNow(['j1']), /自动发布/);
  assert.equal(f.store.read().jobs[0].status, 'queued', '被拦的任务一行不动');
  f.scheduler.close();
});

test('P1-3: 已启用的等待定时任务可直接立即执行, 不用先取消重建', async () => {
  const f = make([job({status: 'armed', armedAt: new Date(timestamp - 60000).toISOString()})]);
  f.scheduler.startNow(['j1']);
  assert.equal(f.store.read().jobs[0].status, 'armed');
  assert.equal(f.store.read().jobs[0].time, new Date(timestamp).toISOString());
  await f.scheduler.tick();
  assert.deepEqual(f.calls, [{id: 'j1', submit: true}]);
  f.scheduler.close();
});
