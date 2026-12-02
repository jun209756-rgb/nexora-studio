'use strict';
// V8.1.11 C1 路: P1-5 同专页发布间隔与倒计时复核。纯函数与 fake
// 调度器, 不登录、不发帖。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduler, findPageIntervalBlocker, nextAvailableSlot} = require('../src/main/scheduler.cjs');
const panel = require('../src/main/scheduler-panel.cjs');

const NOW = Date.parse('2026-11-27T12:00:00Z');
const job = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'armed', armedAt: new Date(NOW - 60000).toISOString(), mode: 'automatic', time: new Date(NOW - 1000).toISOString(), created: new Date(NOW - 60000).toISOString(), ...patch});

test('P1-5: 间隔起算点优先 intervalBaseAt (完整任务结束时刻), 其次 finishedAt, 最后 published', () => {
  const done = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: new Date(NOW - 6 * 60000).toISOString(), published: new Date(NOW - 7 * 60000).toISOString(), time: new Date(NOW - 20 * 60000).toISOString(), created: new Date(NOW - 30 * 60000).toISOString()});
  const blocked = findPageIntervalBlocker(job(), [done, job()], NOW, 15);
  assert.ok(blocked, '5 分钟前完成、间隔 15 分钟应被拦');
  assert.equal(blocked.baseField, 'intervalBaseAt');
  assert.equal(blocked.readyAtMs, NOW - 5 * 60000 + 15 * 60000);
  const noBase = {...done, intervalBaseAt: ''};
  assert.equal(findPageIntervalBlocker(job(), [noBase, job()], NOW, 15).baseField, 'finishedAt');
  const onlyPublished = {...done, intervalBaseAt: '', finishedAt: ''};
  assert.equal(findPageIntervalBlocker(job(), [onlyPublished, job()], NOW, 15).baseField, 'published');
});

test('P1-5: 没有完成时间记录的旧任务不拦 (不卡住队列)', () => {
  const old = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: '', finishedAt: '', published: '', time: new Date(NOW - 20 * 60000).toISOString(), created: new Date(NOW - 30 * 60000).toISOString()});
  assert.equal(findPageIntervalBlocker(job(), [old, job()], NOW, 15), null);
});

test('P1-5: 间隔已过不拦; 不同专页互不干扰; 间隔为 0 不拦', () => {
  const done = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 20 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 40 * 60000).toISOString(), created: new Date(NOW - 50 * 60000).toISOString()});
  assert.equal(findPageIntervalBlocker(job(), [done, job()], NOW, 15), null, '20 分钟前完成、间隔 15 分钟已过');
  const otherPage = {...done, page: '222'};
  const fresh = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 20 * 60000).toISOString(), created: new Date(NOW - 30 * 60000).toISOString()});
  assert.equal(findPageIntervalBlocker(job(), [otherPage, job()], NOW, 15), null, '不同专页不拦');
  assert.equal(findPageIntervalBlocker(job(), [fresh, job()], NOW, 0), null, '间隔 0 不拦');
});

test('P1-5: 逾期顺延不跳过间隔 (顺延下限 = 上一条完成时间 + 间隔)', () => {
  const overdue = job({time: new Date(NOW - 2 * 3600e3).toISOString()});
  // 已发布任务须排在逾期任务前面 (计划时间更早), 才是它的“上一条”。
  const done = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 3 * 3600e3).toISOString(), created: new Date(NOW - 3 * 3600e3 - 60000).toISOString()});
  const slot = nextAvailableSlot(overdue, [done, overdue], NOW, 15);
  assert.ok(slot.timeMs >= NOW - 5 * 60000 + 15 * 60000, '顺延时刻不得早于完成时间 + 间隔, 否则仍会被 tick 拦下');
  assert.equal(slot.timeMs, NOW + 10 * 60000, '5 分钟前完成 + 15 分钟间隔 = 10 分钟后');
  const noPosted = nextAvailableSlot(overdue, [overdue], NOW, 15);
  assert.equal(noPosted.timeMs, NOW, '无已发布任务时顺延从现在起算');
});

test('P1-5: 逾期按间隔顺延进 tick: 顺延后的时间仍守间隔, 不派发', async () => {
  let nowMs = NOW;
  let state = {
    jobs: [
      job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 3 * 3600e3).toISOString(), created: new Date(NOW - 3 * 3600e3 - 60000).toISOString()}),
      job({id: 'j1', time: new Date(NOW - 2 * 3600e3).toISOString()}),
    ],
    bindings: [{page: '111', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [],
    accounts: [{id: 'acct', name: '账号'}],
    settings: {schedulerEnabled: true, overdueMaxMinutes: 0, overduePolicy: 'reschedule', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2},
  };
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [];
  const browser = {listTasks: () => [], prepare: (id, options) => { calls.push({id, ...options}); }, cancel: () => {}};
  const logger = {info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.11'});
  await scheduler.tick();
  const row = store.read().jobs.find(j => j.id === 'j1');
  assert.equal(row.status, 'armed');
  assert.ok(Date.parse(row.time) >= NOW + 10 * 60000, '顺延到间隔放行时刻之后, 不是现在');
  assert.equal(calls.length, 0, '未到间隔不派发');
  scheduler.close();
});

test('P1-5: 倒计时与调度器真实时间一致: 两路间隔放行时刻相同', () => {
  const done = job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 20 * 60000).toISOString(), created: new Date(NOW - 30 * 60000).toISOString()});
  const jobs = [done, job()];
  const fromScheduler = findPageIntervalBlocker(job(), jobs, NOW, 15);
  const fromPanel = panel.findIntervalReadyAtMs(job(), jobs, 15, NOW);
  assert.ok(fromScheduler && fromPanel != null);
  assert.equal(fromPanel, fromScheduler.readyAtMs, '调度器与面板算出的放行时刻必须一致, 倒计时才不撒谎');
});

test('P1-5: 倒计时: 等待间隔显示放行倒计时, 已到期绝不显示 00:00:00', async () => {
  const {deriveJobCountdown} = await import('../src/renderer/time.mjs');
  const waiting = job({status: 'waiting_interval', delayUntil: new Date(NOW + 10 * 60000).toISOString()});
  const d = deriveJobCountdown(waiting, {nowMs: NOW, intervalReadyAtMs: NOW + 10 * 60000});
  assert.equal(d.kind, 'interval');
  assert.equal(d.countdownHMS, '00:10:00');
  const due = job({status: 'armed', time: new Date(NOW - 1000).toISOString()});
  const d2 = deriveJobCountdown(due, {nowMs: NOW, reasonText: '时间已到，等待执行'});
  assert.equal(d2.kind, 'due-blocked');
  assert.equal(d2.countdownHMS, null, '已到期不显示 00:00:00, 改显示等待原因');
  assert.equal(d2.reason, '时间已到，等待执行');
  const future = job({status: 'armed', time: new Date(NOW + 3 * 60000).toISOString()});
  const d3 = deriveJobCountdown(future, {nowMs: NOW});
  assert.equal(d3.kind, 'waiting');
  assert.equal(d3.countdownHMS, '00:03:00');
});

test('P1-5: 阻塞原因具体显示: 间隔阻塞写明放行时刻, 不写笼统等待', async () => {
  let nowMs = NOW;
  let state = {
    jobs: [
      job({id: 'j0', post: 'p0', status: 'posted', intervalBaseAt: new Date(NOW - 5 * 60000).toISOString(), finishedAt: '', published: '', time: new Date(NOW - 20 * 60000).toISOString(), created: new Date(NOW - 30 * 60000).toISOString()}),
      job({id: 'j1'}),
    ],
    bindings: [{page: '111', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [],
    accounts: [{id: 'acct', name: '账号'}],
    settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2},
  };
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const browser = {listTasks: () => [], prepare: () => { throw new Error('不应派发'); }, cancel: () => {}};
  const logger = {info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.11'});
  await scheduler.tick();
  const row = store.read().jobs.find(j => j.id === 'j1');
  assert.equal(row.status, 'waiting_interval');
  assert.match(row.delayReason, /等待同专页发布间隔/);
  assert.match(row.delayReason, /2026-11-27T12:10:00/, '原因里写明放行时刻 (完成 11:55 + 15 分钟 = 12:10)');
  assert.equal(row.delayUntil, new Date(NOW + 10 * 60000).toISOString(), '放行时刻持久化到任务行, 重启后继续等');
  scheduler.close();
});
