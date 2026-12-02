'use strict';
// V8.1.7 调度器重设计: 状态机 / 5 秒扫描 / 重启恢复 / 历史激活 /
// 时区 / 逾期 / 看门狗。只用 fake store + fake browser, 不登录、不发帖。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createScheduler, resolveOverdue, nextAvailableSlot, isLegalTransition, JOB_TRANSITIONS, SCHEDULER_INTERVAL_MS_DEFAULT} = require('../src/main/scheduler.cjs');
const {createDomain, defaultState, normalizeLegacyState, classifyLegacyActivation} = require('../src/main/domain.cjs');

const timestamp = Date.parse('2026-11-27T12:00:00Z');
function make(jobs = [], additions = {}) {
  let nowMs = timestamp;
  let state = {jobs, bindings: [{page: '111', account: 'acct'}, {page: '222', account: 'acct'}], pools: [{page: '111', group: '999', enabled: true}], records: [], accounts: [{id: 'acct', name: '账号'}], settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}, ...additions};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [], tasks = [];
  const browser = {listTasks: () => tasks, prepare: (id, options) => { calls.push({id, ...options}); store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; }); tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']}); }, cancel: () => {}};
  const logs = [];
  const logger = {info: (e, m) => logs.push({level: 'info', event: e, message: m}), warn: (e, m) => logs.push({level: 'warn', event: e, message: m}), error: (e, err) => logs.push({level: 'error', event: e, message: String(err?.message || err)}), logErrorDetailed: ctx => logs.push({level: 'error', event: ctx.event, jobId: ctx.jobId, detail: ctx})};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.7', ...(additions.schedulerOpts || {})});
  return {scheduler, store, browser, calls, tasks, logs, setNow: v => { nowMs = v; }, getNow: () => nowMs};
}
const job = patch => ({id: 'j1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'armed', armedAt: new Date(timestamp).toISOString(), mode: 'automatic', time: new Date(timestamp - 1000).toISOString(), created: new Date(timestamp - 60000).toISOString(), ...patch});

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
function domainFor(s) { return createDomain({read: () => s, update: (_label, fn) => fn(s)}); }

// ---------- 1. 新建默认 armed, 到时间自动派发 ----------

test('V8.1.7: 新建定时排帖默认 armed (带 armedAt), 到时间自动派发, 不用手动 start', async () => {
  const s = domainState();
  const domain = domainFor(s);
  const jobs = domain.createJobs({entries: [{post: 'p1', page: '111', target: '@page', accounts: ['acct']}], startAt: '2026-11-27T11:59:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.equal(jobs[0].status, 'armed');
  assert.ok(jobs[0].armedAt, 'armed 任务应带 armedAt, 否则 browser.prepare 会拒绝自动提交');
  assert.equal(jobs[0].time, '2026-11-27T11:59:00.000Z', '时间统一存 UTC ISO');
  const f = make(structuredClone(s.jobs));
  await f.scheduler.tick();
  assert.deepEqual(f.calls, [{id: jobs[0].id, submit: true}]);
  assert.equal(f.store.read().jobs[0].status, 'running');
  assert.ok(f.store.read().jobs[0].startedAt, '派发时写 startedAt (实际开始时间)');
  f.scheduler.close();
});

test('V8.1.7: 只有明确选“保存草稿”才进 draft; draft 不派发, start() 可启用', async () => {
  const s = domainState();
  const domain = domainFor(s);
  const [draft] = domain.createJobs({entries: [{post: 'p1', page: '111', target: '@page', accounts: ['acct']}], startAt: '2026-11-27T11:59:00Z', mode: 'automatic', draft: true});
  assert.equal(draft.status, 'draft');
  assert.equal(draft.armedAt, '');
  const f = make(structuredClone(s.jobs));
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0, 'draft 永不自动派发');
  assert.equal(f.store.read().jobs[0].status, 'draft');
  f.scheduler.start([draft.id]);
  assert.equal(f.store.read().jobs[0].status, 'armed');
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
  f.scheduler.close();
});

// ---------- 2. 重启后 armed 恢复 ----------

test('V8.1.7: 重启后 armed 恢复等待 (不再变 paused), running 才进待核查', async () => {
  const f = make([job({status: 'armed'}), job({id: 'j2', post: 'p2', status: 'running', submissionAttemptedAt: '2026-11-27T11:00:00.000Z'}), job({id: 'j3', post: 'p2', target: '999', status: 'paused'})]);
  // 构造在 make() 之后: createScheduler 已在 make 内跑过恢复逻辑。
  assert.equal(f.store.read().jobs.find(j => j.id === 'j1').status, 'armed');
  assert.equal(f.store.read().jobs.find(j => j.id === 'j2').status, 'needs_review');
  assert.equal(f.store.read().jobs.find(j => j.id === 'j3').status, 'paused');
  await f.scheduler.tick();
  assert.deepEqual(f.calls.map(c => c.id), ['j1'], '恢复的 armed 到时间即自动派发');
  f.scheduler.close();
});

test('V8.1.7: normalizeLegacyState 只做映射, 不一律改 paused', () => {
  const out = normalizeLegacyState({jobs: [
    {id: 'a', page: '111', post: 'p1', target: '@page', account: 'acct1', status: 'armed', time: '2026-12-19T08:00:00Z', mode: 'automatic', caption: ''},
    {id: 'b', page: '111', post: 'p2', target: '@page', account: 'acct1', status: 'queued', time: '2026-12-19T08:00:00Z', mode: 'automatic', caption: ''},
    {id: 'c', page: '111', post: 'p3', target: '@page', account: 'acct1', status: 'running', time: '2026-12-19T08:00:00Z', mode: 'automatic', caption: ''},
    {id: 'd', page: '111', post: 'p4', target: '@page', account: 'acct1', status: 'paused', time: '2026-12-19T08:00:00Z', mode: 'automatic', caption: ''},
  ], posts: [{id: 'p1', foreign: 'x', zh: ''}, {id: 'p2', foreign: 'x', zh: ''}, {id: 'p3', foreign: 'x', zh: ''}, {id: 'p4', foreign: 'x', zh: ''}], pages: [{id: '111', name: 'A'}], accounts: [{id: 'acct1', name: 'C'}]});
  const byId = new Map(out.jobs.map(j => [j.id, j.status]));
  assert.equal(byId.get('a'), 'armed');
  assert.equal(byId.get('b'), 'queued', '旧 queued 保持 queued 待确认激活, 不静默变 armed, 也不变 paused');
  assert.equal(byId.get('c'), 'needs_review');
  assert.equal(byId.get('d'), 'paused');
});

// ---------- 3. 历史 queued 迁移: preview/activate, 绝不激活待核查/已提交 ----------

test('V8.1.7: 历史激活 preview 只算不写; activate 须确认, 待核查/已提交/已发布绝不激活', () => {
  const s = domainState();
  s.jobs = [
    {id: 'q1', page: '111', post: 'p1', target: '@page', account: 'acct', status: 'queued', mode: 'automatic', time: '2026-12-19T08:00:00Z', created: '2026-11-01T00:00:00Z'},
    {id: 'q2', page: '111', post: 'p2', target: '@page', account: 'acct', status: 'queued', mode: 'automatic', time: '2026-12-19T08:00:00Z', created: '2026-11-01T00:00:00Z', submissionAttemptedAt: '2026-11-20T00:00:00Z'},
    {id: 'n1', page: '111', post: 'p1', target: '777', account: 'acct', status: 'needs_review', mode: 'automatic', time: '2026-12-19T08:00:00Z', created: '2026-11-01T00:00:00Z', submissionAttemptedAt: '2026-11-20T00:00:00Z'},
  ];
  s.records = [{id: 'r1', page: '111', post: 'p2', target: '@page', account: 'acct', link: 'https://www.facebook.com/111/posts/123', published: '2026-11-20T00:00:00Z', captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: {caption: '', zh: '', mediaId: '', thumbMedia: '', mime: '', drive: '', bgId: '', promo: '', source: 'manual', known: true, capturedAt: '2026-11-20T00:00:00Z'}}];
  const domain = domainFor(s);
  const preview = domain.previewActivation();
  assert.equal(preview.activatableCount, 1);
  assert.deepEqual(preview.activatable.map(a => a.id), ['q1']);
  assert.equal(preview.activatable[0].time, '2026-12-19T08:00:00.000Z');
  assert.equal(preview.notActivatableCount, 2);
  assert.match(preview.notActivatable.find(a => a.id === 'q2').reason, /提交/);
  assert.match(preview.notActivatable.find(a => a.id === 'n1').reason, /核查/);
  // preview 本身不写库。
  assert.equal(s.jobs.find(j => j.id === 'q1').status, 'queued');
  // classifyLegacyActivation 纯函数: 已发布位置的 queued 也不可激活。
  const classified = classifyLegacyActivation([
    {id: 'x', page: '111', post: 'p2', target: '@page', status: 'queued', time: '2026-12-19T08:00:00Z'},
  ], s.records);
  assert.equal(classified.activatableCount, 0);
  assert.match(classified.notActivatable[0].reason, /已有发布记录/);
  // 用户确认后才激活, 且只激活符合条件的。
  const result = domain.activateLegacy({});
  assert.deepEqual(result.activated, ['q1']);
  assert.equal(s.jobs.find(j => j.id === 'q1').status, 'armed');
  assert.ok(s.jobs.find(j => j.id === 'q1').armedAt);
  assert.equal(s.jobs.find(j => j.id === 'q2').status, 'queued');
  assert.equal(s.jobs.find(j => j.id === 'n1').status, 'needs_review');
  // 指定 ids 只激活其中指定的、符合条件的。
  const s2 = domainState();
  s2.jobs = structuredClone(s.jobs);
  s2.jobs.find(j => j.id === 'q1').status = 'queued';
  s2.jobs.find(j => j.id === 'q1').armedAt = '';
  const domain2 = domainFor(s2);
  const r2 = domain2.activateLegacy({ids: ['q2']});
  assert.deepEqual(r2.activated, []);
  assert.equal(s2.jobs.find(j => j.id === 'q1').status, 'queued');
});

// ---------- 4. 5 秒扫描 + 单任务异常不杀死调度器 ----------

test('V8.1.7: 默认扫描间隔 5 秒 (可配置); 单个任务 prepare 抛错只记失败, 其余任务照常派发', async () => {
  const f = make([job(), job({id: 'j2', page: '222', post: 'p2', created: new Date(timestamp - 30000).toISOString()})]);
  assert.equal(SCHEDULER_INTERVAL_MS_DEFAULT, 5000);
  assert.equal(f.scheduler.getStatus().intervalMs, 5000);
  f.browser.prepare = (id, options) => {
    if (id === 'j1') throw new Error('浏览器准备失败 (模拟)');
    f.calls.push({id, ...options});
    f.store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; });
    f.tasks.push({id: 'task-' + id, jobId: id, type: 'publish', status: 'running', accountIds: ['acct']});
  };
  await f.scheduler.tick();
  assert.equal(f.store.read().jobs.find(j => j.id === 'j1').status, 'failed');
  assert.match(f.store.read().jobs.find(j => j.id === 'j1').error, /浏览器准备失败/);
  assert.deepEqual(f.calls.map(c => c.id), ['j2'], 'j1 抛错不中断 j2');
  assert.equal(f.scheduler.getStatus().consecutiveFailures, 0, '单任务失败不计入 tick 级连续失败');
  assert.ok(f.logs.some(l => l.event === '排帖准备未完成' && l.jobId === 'j1'), '异常记结构化日志 (带任务 ID)');
  // 调度器还活着: 下一轮 tick 仍能扫描。
  await f.scheduler.tick();
  assert.ok(f.scheduler.getStatus().lastScan);
  f.scheduler.close();
});

test('V8.1.7: autoTick 定时器按配置间隔扫描 (短间隔验证), 关闭后停止', async () => {
  let nowMs = timestamp;
  let state = {jobs: [job()], bindings: [{page: '111', account: 'acct'}], pools: [], records: [], accounts: [{id: 'acct', name: '账号'}], settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}};
  const store = {read: () => structuredClone(state), update: (label, fn) => { const next = structuredClone(state); fn(next); state = next; return structuredClone(state); }};
  const calls = [];
  const browser = {listTasks: () => [], prepare: id => { calls.push(id); store.update('start', s => { s.jobs.find(j => j.id === id).status = 'running'; }); }, cancel: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, intervalMs: 25, autoTick: true});
  assert.equal(scheduler.getStatus().intervalMs, 25);
  assert.equal(scheduler.getStatus().running, true);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.ok(calls.length >= 1, '定时器自动 tick 并派发到期任务');
  assert.ok(scheduler.getStatus().lastTickAt);
  scheduler.close();
  assert.equal(scheduler.getStatus().running, false);
  const callsAfterClose = calls.length;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, callsAfterClose, '关闭后不再扫描');
});

// ---------- 5. 不重复领取 ----------

test('V8.1.7: prepare 内重入 tick 不会重复领取同一任务; 领取后 in-flight 清空', async () => {
  const f = make([job()]);
  let prepareCalls = 0;
  const realPrepare = f.browser.prepare;
  f.browser.prepare = (id, options) => {
    prepareCalls += 1;
    void f.scheduler.tick(); // 重入: ticking 守卫 + in-flight 去重应挡住
    return realPrepare(id, options);
  };
  await f.scheduler.tick();
  assert.equal(prepareCalls, 1);
  assert.deepEqual(f.scheduler.inFlightIds(), []);
  assert.equal(f.calls.length, 1);
  f.scheduler.close();
});

// ---------- 6. 时区 ----------

test('V8.1.7: 时区转换复用 time.mjs/datetime.mjs: 雅典 08:00 = 06:00 UTC, 含夏令时边界', async () => {
  const {zonedISO, zonedInput} = await import('../src/renderer/time.mjs');
  const {parseDateTimeText, formatDateTimeText} = await import('../src/renderer/datetime.mjs');
  // 冬季 (EET, UTC+2): 雅典 08:00 = 06:00 UTC。
  assert.equal(zonedISO('2026-12-19T08:00', 'Europe/Athens'), '2026-12-19T06:00:00.000Z');
  assert.equal(zonedInput('2026-12-19T06:00:00.000Z', 'Europe/Athens'), '2026-12-19T08:00');
  // 夏季 (EEST, UTC+3): 雅典 08:00 = 05:00 UTC。
  assert.equal(zonedISO('2026-07-19T08:00', 'Europe/Athens'), '2026-07-19T05:00:00.000Z');
  // 夏令时边界: 春季 2026-03-29 03:30 不存在, 04:30 已是夏令时 (+3)。
  assert.throws(() => zonedISO('2026-03-29T03:30', 'Europe/Athens'), /不存在/);
  assert.equal(zonedISO('2026-03-29T04:30', 'Europe/Athens'), '2026-03-29T01:30:00.000Z');
  assert.equal(zonedISO('2026-03-29T02:30', 'Europe/Athens'), '2026-03-29T00:30:00.000Z');
  // datetime.mjs 文本解析走同一转换。
  assert.equal(parseDateTimeText('2026-12-19 08:00', 'Europe/Athens'), '2026-12-19T06:00:00.000Z');
  assert.equal(formatDateTimeText('2026-12-19T06:00:00.000Z', 'Europe/Athens'), '2026-12-19 08:00');
});

test('V8.1.7: 调度器到期判定只用毫秒数比较: 雅典 08:00 的任务在 06:00 UTC 到期, 05:59 不到期', async () => {
  const {zonedISO} = await import('../src/renderer/time.mjs');
  const athens0800 = zonedISO('2026-12-19T08:00', 'Europe/Athens');
  const f = make([job({time: athens0800, created: '2026-12-01T00:00:00Z'})]);
  f.setNow(Date.parse('2026-12-19T05:59:00Z'));
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.read().jobs[0].status, 'armed');
  f.setNow(Date.parse('2026-12-19T06:00:00Z'));
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1, '06:00 UTC (雅典 08:00) 准时派发');
  f.scheduler.close();
});

// ---------- 7. 逾期处理 ----------

test('V8.1.7: 逾期窗口内自动补发; 窗口外默认等人工确认 (paused); reschedule 顺延; skip 取消', async () => {
  // 窗口内: 逾期 30 分钟 (< 60) 自动派发。
  const within = make([job({time: new Date(timestamp - 30 * 60000).toISOString()})]);
  await within.scheduler.tick();
  assert.equal(within.calls.length, 1);
  assert.equal(within.store.read().jobs[0].status, 'running');
  within.scheduler.close();
  // 窗口外 + confirm: 逾期 61 分钟 -> paused + 等人工确认, 不派发。
  const confirm = make([job({time: new Date(timestamp - 61 * 60000).toISOString()})]);
  await confirm.scheduler.tick();
  assert.equal(confirm.calls.length, 0);
  assert.equal(confirm.store.read().jobs[0].status, 'paused');
  assert.match(confirm.store.read().jobs[0].error, /等待人工确认/);
  assert.equal(confirm.scheduler.getStatus().lastScan.overdueConfirm, 1);
  confirm.scheduler.close();
  // 窗口外 + reschedule: 按间隔顺延到下一个可用槽, 仍为 armed。
  // 当前时刻已被同专页另一条到期任务占用, 所以顺延到 +15 分钟, 本轮不派发。
  const resched = make([
    job({time: new Date(timestamp - 120 * 60000).toISOString()}),
    job({id: 'occ', post: 'p2', time: new Date(timestamp).toISOString(), created: new Date(timestamp - 30000).toISOString()}),
  ], {settings: {schedulerEnabled: true, overdueMaxMinutes: 60, overduePolicy: 'reschedule', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}});
  await resched.scheduler.tick();
  assert.ok(!resched.calls.some(c => c.id === 'j1'), '顺延后的任务本轮不派发');
  const moved = resched.store.read().jobs.find(j => j.id === 'j1');
  assert.equal(moved.status, 'armed');
  assert.equal(moved.time, new Date(timestamp + 15 * 60000).toISOString(), '当前槽被占用, 顺延到下一个间隔槽');
  assert.equal(moved.autoDelayed, true);
  resched.scheduler.close();
  // 窗口外 + skip: 取消。
  const skip = make([job({time: new Date(timestamp - 120 * 60000).toISOString()})], {settings: {schedulerEnabled: true, overdueMaxMinutes: 0, overduePolicy: 'skip', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}});
  await skip.scheduler.tick();
  assert.equal(skip.calls.length, 0);
  assert.equal(skip.store.read().jobs[0].status, 'canceled');
  assert.match(skip.store.read().jobs[0].error, /取消/);
  skip.scheduler.close();
});

test('V8.1.7: overdueMaxMinutes=0 表示不补发; 已提交过的任务绝不自动重发', async () => {
  // 0 窗口: 逾期 1 分钟也走 policy (confirm -> paused)。
  const zero = make([job({time: new Date(timestamp - 60000).toISOString()})], {settings: {schedulerEnabled: true, overdueMaxMinutes: 0, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}});
  await zero.scheduler.tick();
  assert.equal(zero.store.read().jobs[0].status, 'paused');
  zero.scheduler.close();
  // 已提交过: 即使逾期 2 小时、窗口内也不重发, 状态原样不动。
  const submitted = make([job({time: new Date(timestamp - 120 * 60000).toISOString(), submissionAttemptedAt: new Date(timestamp - 110 * 60000).toISOString()})]);
  await submitted.scheduler.tick();
  assert.equal(submitted.calls.length, 0);
  assert.equal(submitted.store.read().jobs[0].status, 'armed', '已提交任务不被逾期逻辑改状态, 等人工核查');
  assert.equal(submitted.scheduler.getStatus().lastScan.overdueNever, 1);
  submitted.scheduler.close();
  // resolveOverdue 纯函数: 已提交 -> never; 窗口内 -> dispatch。
  assert.equal(resolveOverdue(job({submissionAttemptedAt: '2026-11-27T10:00:00Z'}), timestamp, {overdueMaxMinutes: 60, overduePolicy: 'confirm'}).action, 'never');
  assert.equal(resolveOverdue(job({time: new Date(timestamp - 30 * 60000).toISOString()}), timestamp, {overdueMaxMinutes: 60, overduePolicy: 'confirm'}).action, 'dispatch');
  assert.equal(resolveOverdue(job({time: new Date(timestamp - 61 * 60000).toISOString()}), timestamp, {overdueMaxMinutes: 60, overduePolicy: 'confirm'}).action, 'confirm');
  // nextAvailableSlot 跳过已被占用的时刻。
  const slot = nextAvailableSlot(job({time: new Date(timestamp - 120 * 60000).toISOString()}), [job({id: 'other', post: 'p2', time: new Date(timestamp).toISOString(), status: 'armed'})], timestamp, 15);
  assert.equal(slot.timeMs, timestamp + 15 * 60000);
});

test('V8.1.7: 间隔阻塞进 waiting_interval, 间隔到了自动派发', async () => {
  const finished = job({id: 'j0', post: 'p0', status: 'posted', finishedAt: new Date(timestamp - 5 * 60000).toISOString(), published: new Date(timestamp - 5 * 60000).toISOString(), time: new Date(timestamp - 20 * 60000).toISOString(), created: new Date(timestamp - 25 * 60000).toISOString()});
  const f = make([finished, job({created: new Date(timestamp - 30000).toISOString()})]);
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
  const waiting = f.store.read().jobs.find(j => j.id === 'j1');
  assert.equal(waiting.status, 'waiting_interval');
  assert.match(waiting.delayReason, /等待同专页发布间隔/);
  assert.ok(waiting.delayUntil);
  // 间隔到了 (前一条完成 15 分钟后) 自动派发。
  f.setNow(timestamp + 10 * 60000 + 1000);
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
  f.scheduler.close();
});

// ---------- 8. 总开关与 getStatus ----------

test('V8.1.7: 调度器总开关关闭时跳过派发并报 paused; 开启后立即 tick 一次', async () => {
  const f = make([job()], {settings: {schedulerEnabled: false, overdueMaxMinutes: 60, overduePolicy: 'confirm', defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15, maxBrowsers: 2}});
  let status = f.scheduler.getStatus();
  assert.equal(status.paused, true);
  assert.equal(status.schedulerEnabled, false);
  assert.equal(status.dueCount, 1, '关闭时仍统计到期数, 只是不派发');
  await f.scheduler.tick();
  assert.equal(f.calls.length, 0);
  f.scheduler.setEnabled(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.calls.length, 1, '开启后立即 tick 派发');
  status = f.scheduler.getStatus();
  assert.equal(status.paused, false);
  assert.equal(status.runningCount, 1);
  assert.equal(status.lastScan.dispatched, 1);
  assert.ok('dueCount' in status && 'queuedCount' in status && 'overdueCount' in status && 'needsReviewCount' in status && 'consecutiveFailures' in status && 'lastTickAt' in status && 'nextTickAt' in status && 'error' in status);
  f.scheduler.close();
});

test('V8.1.7: 休眠恢复 (上次 tick 超过 60 秒) 记一条日志并走正常逾期逻辑', async () => {
  const f = make([job({time: new Date(timestamp - 30 * 60000).toISOString()})]);
  await f.scheduler.tick();
  assert.equal(f.calls.length, 1);
  f.setNow(timestamp + 120000);
  // 再 tick: 间隔 120 秒 > 60 秒, 应记休眠恢复日志 (任务已跑, 本轮无到期)。
  await f.scheduler.tick();
  assert.ok(f.logs.some(l => l.event === '调度器可能从休眠恢复'), '应记休眠恢复日志');
  f.scheduler.close();
});

// ---------- 9. 状态机合法转移 ----------

test('V8.1.7: 状态机合法转移表', () => {
  assert.ok(isLegalTransition('draft', 'armed'));
  assert.ok(isLegalTransition('draft', 'canceled'));
  assert.ok(!isLegalTransition('draft', 'posted'));
  assert.ok(!isLegalTransition('draft', 'running'));
  assert.ok(isLegalTransition('armed', 'queued'));
  assert.ok(isLegalTransition('armed', 'waiting_interval'));
  assert.ok(isLegalTransition('armed', 'paused'));
  assert.ok(!isLegalTransition('armed', 'posted'));
  assert.ok(isLegalTransition('queued', 'running'));
  assert.ok(isLegalTransition('queued', 'failed'));
  assert.ok(isLegalTransition('waiting_interval', 'running'));
  assert.ok(isLegalTransition('waiting_interval', 'paused'));
  assert.ok(isLegalTransition('paused', 'armed'));
  assert.ok(isLegalTransition('failed', 'armed'));
  assert.ok(!isLegalTransition('needs_review', 'armed'), '待核查绝不能直接回 armed');
  assert.ok(!isLegalTransition('posted', 'armed'));
  assert.ok(!isLegalTransition('canceled', 'armed'));
  // V8.1.10: awaiting_manual (等待人工操作) —— 彩色背景人工任务的创建态;
  // 可由 draft/armed 进入, 只能由人工登记链接变 posted、取消, 或改回 armed 走直接适配。
  assert.ok(isLegalTransition('draft', 'awaiting_manual'));
  assert.ok(isLegalTransition('armed', 'awaiting_manual'));
  assert.ok(isLegalTransition('awaiting_manual', 'posted'));
  assert.ok(isLegalTransition('awaiting_manual', 'canceled'));
  assert.ok(isLegalTransition('awaiting_manual', 'armed'));
  assert.ok(!isLegalTransition('awaiting_manual', 'running'), '人工任务不能直接变执行中');
  assert.ok(!isLegalTransition('awaiting_manual', 'needs_review'));
  assert.deepEqual(Object.keys(JOB_TRANSITIONS).sort(), ['armed', 'awaiting_manual', 'awaiting_review', 'canceled', 'draft', 'failed', 'needs_review', 'paused', 'posted', 'queued', 'rechecking', 'running', 'waiting_interval']);
});

test('V8.1.7: start() 接受 draft/paused/failed/queued, 拒绝待核查与已提交', () => {
  for (const status of ['draft', 'paused', 'failed', 'queued']) {
    const f = make([job({status})]);
    const result = f.scheduler.start(['j1']);
    assert.equal(result.started, 1, status + ' 应可启动');
    assert.equal(f.store.read().jobs[0].status, 'armed');
    f.scheduler.close();
  }
  const f = make([job({status: 'needs_review', submissionAttemptedAt: new Date(timestamp).toISOString()})]);
  assert.throws(() => f.scheduler.start(['j1']), /核查/);
  f.scheduler.close();
});

test('V8.1.7: 默认设置含调度器开关与逾期策略; 非法逾期设置被拒绝', () => {
  const s = defaultState();
  assert.equal(s.settings.schedulerEnabled, true);
  assert.equal(s.settings.overdueMaxMinutes, 60);
  assert.equal(s.settings.overduePolicy, 'confirm');
  // 每组非法值用全新状态测: 测试用的 store mock 没有真实 store 的
  // 写前克隆 + 失败回滚, 同一 state 连续抛错会互相污染。
  assert.throws(() => domainFor(defaultState()).saveSettings({overdueMaxMinutes: -1}), /0 至 1440/);
  assert.throws(() => domainFor(defaultState()).saveSettings({overdueMaxMinutes: 1441}), /0 至 1440/);
  assert.throws(() => domainFor(defaultState()).saveSettings({overduePolicy: 'later'}), /逾期策略/);
  const saved = domainFor(s).saveSettings({schedulerEnabled: false, overdueMaxMinutes: 0, overduePolicy: 'skip'});
  assert.equal(saved.schedulerEnabled, false);
  assert.equal(saved.overdueMaxMinutes, 0);
  assert.equal(saved.overduePolicy, 'skip');
});
