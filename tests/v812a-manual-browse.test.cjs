'use strict';
// V8.1.12 A 路测试: 发前人工预览 / 发后人工查看 (runManualBrowse +
// createManualWaiter finish-preview 接线)。
// 只调纯编排函数与假 goto/wait, 不打开浏览器、不发帖、不碰网络;
// 唯一用真实计时器的是 finish-preview 那两组 (毫秒级)。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runManualBrowse,
  createManualWaiter,
} = require('../src/main/browser-preflight.cjs');

const PAGE_ID = '900000000000102';
const GROUP_ID = '9000000000000104';
const GROUP_URL = 'https://www.facebook.com/groups/' + GROUP_ID;
const PAGE_URL = 'https://www.facebook.com/' + PAGE_ID;
const STOPS = [
  {kind: 'group', label: '目标小组', url: GROUP_URL},
  {kind: 'page', label: '专页主页', url: PAGE_URL},
];

function fakeWait(log) {
  return async ms => {
    log.push(ms);
    return {waitedMs: ms, finishedEarly: false, timedOut: true, canceled: false};
  };
}

// ---------- runManualBrowse ----------

test('模拟: 发前预览按顺序打开目标小组、再打开专页 (URL 序列断言), 时长在两站平分', async () => {
  const visited = [];
  const shares = [];
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 60000,
    goto: async url => { visited.push(url); },
    wait: fakeWait(shares),
    isCanceled: () => false,
  });
  assert.deepEqual(visited, [GROUP_URL, PAGE_URL]);
  assert.deepEqual(r.visitedUrls, [GROUP_URL, PAGE_URL]);
  assert.deepEqual(shares, [30000, 30000]);
  assert.equal(r.waitedMs, 60000);
  assert.equal(r.skipped, false);
  assert.equal(r.finishedEarly, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.canceled, false);
});

test('模拟: 发后查看同样按顺序打开小组与专页; 专页任务只有专页一站', async () => {
  const visited = [];
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 10000,
    goto: async url => { visited.push(url); },
    wait: fakeWait([]),
    isCanceled: () => false,
  });
  assert.deepEqual(visited, [GROUP_URL, PAGE_URL]);
  const pageOnly = await runManualBrowse({
    stops: [STOPS[1]],
    totalMs: 10000,
    goto: async url => { visited.push(url); },
    wait: fakeWait([]),
    isCanceled: () => false,
  });
  assert.deepEqual(pageOnly.visitedUrls, [PAGE_URL]);
  assert.equal(pageOnly.waitedMs, 10000);
});

test('模拟: 预览时长 0 跳过, goto 一次也不调', async () => {
  let gotoCalls = 0;
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 0,
    goto: async () => { gotoCalls++; },
    wait: async () => { throw new Error('0 时长不应等待'); },
    isCanceled: () => false,
  });
  assert.equal(r.skipped, true);
  assert.equal(gotoCalls, 0);
  assert.deepEqual(r.visitedUrls, []);
});

test('模拟: 提前结束只在第一站生效, 第二站不再打开', async () => {
  const visited = [];
  let waits = 0;
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 60000,
    goto: async url => { visited.push(url); },
    wait: async ms => {
      waits++;
      if (waits === 1) return {waitedMs: 100, finishedEarly: true, timedOut: false, canceled: false};
      return {waitedMs: ms, finishedEarly: false, timedOut: true, canceled: false};
    },
    isCanceled: () => false,
  });
  assert.deepEqual(visited, [GROUP_URL]);
  assert.equal(r.finishedEarly, true);
  assert.equal(r.timedOut, false);
  assert.equal(waits, 1);
});

test('模拟: 取消信号使浏览停下并报 canceled', async () => {
  const visited = [];
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 60000,
    goto: async url => { visited.push(url); },
    wait: async () => ({waitedMs: 0, finishedEarly: false, timedOut: false, canceled: true}),
    isCanceled: () => false,
  });
  assert.deepEqual(visited, [GROUP_URL]);
  assert.equal(r.canceled, true);
});

test('模拟: 单站导航失败只记进结果, 不中断下一站与等待', async () => {
  const visited = [];
  const r = await runManualBrowse({
    stops: STOPS,
    totalMs: 10000,
    goto: async url => {
      visited.push(url);
      if (url === GROUP_URL) throw new Error('net::ERR_NAME_NOT_RESOLVED');
    },
    wait: fakeWait([]),
    isCanceled: () => false,
  });
  assert.deepEqual(visited, [GROUP_URL, PAGE_URL]);
  assert.equal(r.stops[0].ok, false);
  assert.match(r.stops[0].error, /ERR_NAME_NOT_RESOLVED/);
  assert.equal(r.stops[1].ok, true);
  assert.equal(r.skipped, false);
});

// ---------- createManualWaiter + finish-preview 接线 ----------

test('模拟: finish-preview 能提前结束等待 (真实计时器, 毫秒级)', async () => {
  const waiter = createManualWaiter({});
  const task = {id: 'task-preview-finish'};
  const promise = waiter.wait(task, {kind: 'preflight-preview', ms: 10000, label: '发布前人工预览'});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(waiter.finish('task-preview-finish'), {finished: true, kind: 'preflight-preview'});
  const r = await promise;
  assert.equal(r.skipped, false);
  assert.equal(r.finishedEarly, true);
  assert.equal(r.timedOut, false);
  assert.ok(r.waitedMs < 5000, '应远早于 10 秒超时结束, 实际 ' + r.waitedMs + ' 毫秒');
});

test('模拟: runManualBrowse + 真实 waiter —— finish-preview 在第一站提前结束, 第二站不再打开', async () => {
  const waiter = createManualWaiter({});
  const task = {id: 'task-browse-finish'};
  const visited = [];
  const promise = runManualBrowse({
    stops: STOPS,
    totalMs: 4000,
    goto: async url => { visited.push(url); },
    wait: ms => waiter.wait(task, {kind: 'preflight-preview', ms, label: '发布前人工预览'}),
    isCanceled: () => false,
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  waiter.finish('task-browse-finish');
  const r = await promise;
  assert.deepEqual(visited, [GROUP_URL]);
  assert.equal(r.finishedEarly, true);
});

test('模拟: 无等待中的任务时 finish 返回 no-manual-wait; 时长 0 的等待直接跳过', async () => {
  const waiter = createManualWaiter({});
  assert.deepEqual(waiter.finish('no-such-task'), {finished: false, reason: 'no-manual-wait'});
  const r = await waiter.wait({id: 'task-zero'}, {kind: 'preflight-preview', ms: 0});
  assert.equal(r.skipped, true);
  assert.equal(r.waitedMs, 0);
});
