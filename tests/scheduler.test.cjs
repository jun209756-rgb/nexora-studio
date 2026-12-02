'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduler} = require('../src/main/scheduler.cjs');
const timestamp = Date.parse('2026-11-27T12:00:00Z');
function make(jobs = [], additions = {}) {
  let state = {jobs, bindings: [{page: '111', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [], ...additions};
  const store = {read: () => structuredClone(state), update: (label, fn) => {const next = structuredClone(state); fn(next); state = next; return structuredClone(state);}};
  const calls = [], tasks = [];
  const browser = {listTasks: () => tasks, prepare: (id, options) => {calls.push({id, ...options}); store.update('start', s => {s.jobs.find(j => j.id === id).status = 'running';}); tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running'});}, cancel: id => {const task = tasks.find(t => t.id === id); if(task)task.status = 'canceled';}};
  const scheduler = createScheduler({store, browser, now: () => timestamp, autoTick: false});
  return {scheduler, store, browser, calls, tasks};
}
const job = patch => ({id: 'j1', page: '111', post: 'p1', target: '999', account: 'acct', status: 'queued', mode: 'automatic', time: new Date(timestamp - 1000).toISOString(), ...patch});

test('V8.1.7: 重启后 armed 恢复等待 (不再变 paused), 执行中被打断的才进待核查', () => {
  const {scheduler, store} = make([job({status: 'armed'}), job({id: 'j2', status: 'running', submissionAttemptedAt: new Date(timestamp).toISOString()}), job({id: 'j3', post: 'p3', status: 'running'})]);
  // V8.1.23: 已提交的才进待核查；尚未提交（发布前准备中）的改为 failed，可直接重新执行。
  assert.deepEqual(store.read().jobs.map(j => j.status), ['armed', 'needs_review', 'failed']); scheduler.close();
});

test('V8.1.7: 到期的 armed 任务无需手动启动即自动派发; review 模式只做浏览器准备不自动提交', async () => {
  for (const mode of ['automatic', 'review']) {
    const {scheduler, store, calls} = make([job({mode, status: 'armed', armedAt: new Date(timestamp).toISOString()})]);
    await scheduler.tick();
    assert.deepEqual(calls, [{id: 'j1', submit: mode === 'automatic'}]); assert.ok(store.read().jobs[0].armedAt); scheduler.close();
  }
});

test('V8.1.7: 旧版遗留的 queued (无 armedAt、从未启用) 不会被 tick 静默派发', async () => {
  const {scheduler, calls} = make([job({status: 'queued'})]);
  await scheduler.tick(); assert.equal(calls.length, 0); scheduler.close();
});

test('future schedules remain armed without publishing early', async () => {
  const {scheduler, store, calls} = make([job({time: new Date(timestamp + 60000).toISOString()})]); scheduler.start(['j1']); await scheduler.tick();
  assert.equal(store.read().jobs[0].status, 'armed'); assert.equal(calls.length, 0); scheduler.close();
});

test('uncertain submissions and all earlier submission attempts cannot be restarted', () => {
  for (const j of [job({status: 'needs_review'}), job({status: 'failed', submissionAttemptedAt: new Date(timestamp).toISOString()})]) {
    const {scheduler, calls} = make([j]); assert.throws(() => scheduler.start(['j1']), /核查/); assert.equal(calls.length, 0); scheduler.close();
  }
});

test('binding, group pool and already-published checks reject the failing job without arming it', () => {
  for (const extras of [{bindings: []}, {pools: []}, {records: [{page: '111', post: 'p1', target: '999'}]}]) {
    const {scheduler, store} = make([job()], extras); assert.throws(() => scheduler.start(['j1'])); assert.equal(store.read().jobs[0].status, 'queued'); scheduler.close();
  }
});

test('starting a batch arms the valid jobs and reports the invalid ones instead of dropping everything', () => {
  const {scheduler, store} = make([job(), job({id: 'j2', post: 'p2', status: 'needs_review'})]);
  const result = scheduler.start(['j1', 'j2']);
  assert.equal(result.started, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].id, 'j2');
  assert.equal(store.read().jobs.find(j => j.id === 'j1').status, 'armed');
  assert.equal(store.read().jobs.find(j => j.id === 'j2').status, 'needs_review');
  assert.match(store.read().jobs.find(j => j.id === 'j2').error, /核查/);
  scheduler.close();
});

test('多账号排帖与数据库保持一致：任何账号的记录都阻止重复，旧记录仍阻止重复',()=>{
  for(const account of ['other-account','acct','']){const fixture=make([job()],{records:[{page:'111',post:'p1',target:'999',account}]});assert.throws(()=>fixture.scheduler.start(['j1']),/已经发布/);fixture.scheduler.close();}
});

test('active browser work prevents overlap, but another post under review does not starve distinct jobs', async () => {
  const a = make([job()]); a.tasks.push({status: 'running', type: 'collect'}); a.scheduler.start(['j1']); await a.scheduler.tick(); assert.equal(a.calls.length, 0); a.scheduler.close();
  const b = make([job(), job({id: 'j2', post: 'p2', status: 'awaiting_review'})]); b.scheduler.start(['j1']); await b.scheduler.tick(); assert.deepEqual(b.calls, [{id:'j1',submit:true}]); b.scheduler.close();
});

test('a busy account blocks only its own jobs; another account dispatches', async () => {
  const busy = make([job()]); busy.tasks.push({status: 'running', type: 'collect', accountId: 'acct'}); busy.scheduler.start(['j1']); await busy.scheduler.tick(); assert.equal(busy.calls.length, 0); busy.scheduler.close();
  const free = make([job()]); free.tasks.push({status: 'running', type: 'collect', accountId: 'other'}); free.scheduler.start(['j1']); await free.scheduler.tick(); assert.deepEqual(free.calls, [{id: 'j1', submit: true}]); free.scheduler.close();
});

test('pause cancels active work, and closing prevents any new dispatch', async () => {
  const {scheduler, store, calls, tasks} = make([job()]); scheduler.start(['j1']); await scheduler.tick(); scheduler.pause(['j1']);
  assert.equal(tasks[0].status, 'canceled'); assert.equal(store.read().jobs[0].status, 'paused');
  scheduler.close(); await scheduler.tick(); assert.equal(calls.length, 1); assert.throws(() => scheduler.start(['j1']), /关闭/);
});


test('explicit run-now changes due time atomically and dispatches an automatic task', async () => {
  const future = new Date(timestamp + 3600e3).toISOString();
  const {scheduler, store, calls} = make([job({time: future})]);
  scheduler.startNow(['j1']); await scheduler.tick();
  assert.deepEqual(calls,[{id:'j1',submit:true}]);
  assert.equal(store.read().jobs[0].time,new Date(timestamp).toISOString());
  scheduler.close();
});

test('run-now rejects legacy manual-review tasks without changing them', () => {
  const {scheduler, store} = make([job({mode:'review'})]);
  assert.throws(()=>scheduler.startNow(['j1']),/自动发布/);
  assert.equal(store.read().jobs[0].status,'queued');
  scheduler.close();
});
