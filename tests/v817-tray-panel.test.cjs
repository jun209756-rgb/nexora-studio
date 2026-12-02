'use strict';
// V8.1.7 托盘与调度器状态面板：纯逻辑测试，不依赖 Electron Tray 真实
// 创建、不登录 Facebook、不真实发帖。主进程 CJS 模块与渲染层 ESM
// re-export 同时加载并断言一致；旧任务激活预览同时对照
// domain.classifyLegacyActivation（调度器那一路的判定）。
const test = require('node:test');
const assert = require('node:assert/strict');
const panel = require('../src/main/scheduler-panel.cjs');
const {createDomain, defaultState, SETTINGS, classifyLegacyActivation} = require('../src/main/domain.cjs');

let renderer;
test.before(async () => {
  renderer = await import('../src/renderer/scheduler-panel.mjs');
});

const NOW = Date.parse('2026-11-29T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
function job(id, status, extra = {}) {
  return {id, status, page: '111', post: 'post-1', target: '@page', account: 'acc-1', time: iso(NOW + 3600000), created: iso(NOW - 3600000), mode: 'automatic', ...extra};
}

test('renderer re-export 与主进程 CJS 是同一份逻辑', () => {
  for (const key of ['deriveWaitReason', 'deriveSchedulerStatus', 'buildTrayMenu', 'shouldPreventSleep', 'previewLegacyActivation', 'formatCountdown', 'statusLabel']) {
    assert.equal(typeof renderer[key], 'function', key + ' missing from renderer module');
    assert.equal(renderer[key], panel[key], key + ' diverged between renderer and main');
  }
  assert.equal(renderer.statusLabel('queued'), '排队等待');
  assert.equal(renderer.statusLabel('waiting_interval'), '等待间隔');
  assert.equal(renderer.statusLabel('draft'), '草稿');
  assert.equal(renderer.statusLabel('armed'), '等待定时');
});

test('设置键默认值与开关语义', async t => {
  // 默认值（与 domain.cjs defaultState 同源）。
  assert.deepEqual(panel.SCHEDULER_DEFAULTS, {schedulerEnabled: true, minimizeToTray: true, closeToTray: false, openAtLogin: false, preventSleepWhenPending: false});
  const defaults = defaultState().settings;
  assert.equal(defaults.schedulerEnabled, true);
  assert.equal(defaults.minimizeToTray, true);
  assert.equal(defaults.closeToTray, false);
  assert.equal(defaults.openAtLogin, false);
  assert.equal(defaults.preventSleepWhenPending, false);
  for (const key of Object.keys(panel.SCHEDULER_DEFAULTS)) assert.ok(SETTINGS.has(key), key + ' missing from domain SETTINGS');
  // 保存时归一化：缺省补默认，显式布尔保留，非布尔回落到默认（关）。
  // 用内存假 store（不依赖 sql.js 是否已安装），只测 domain 层。
  const {validateState} = require('../src/main/domain.cjs');
  let memState = defaultState();
  const memStore = {
    read() { return structuredClone(memState); },
    update(label, mutate) {
      const candidate = structuredClone(memState);
      const returned = mutate(candidate);
      candidate.revision = memState.revision + 1;
      validateState(candidate);
      memState = candidate;
      return structuredClone(memState);
    },
  };
  const domain = createDomain(memStore);
  const saved = domain.saveSettings({closeToTray: true, openAtLogin: false});
  assert.equal(saved.minimizeToTray, true);
  assert.equal(saved.closeToTray, true);
  assert.equal(saved.openAtLogin, false);
  assert.equal(saved.preventSleepWhenPending, false);
  assert.equal(saved.schedulerEnabled, true);
  const coerced = domain.saveSettings({closeToTray: 'yes', preventSleepWhenPending: 1});
  assert.equal(coerced.closeToTray, false, '非布尔值不应当成开启');
  assert.equal(coerced.preventSleepWhenPending, false);
});

test('托盘菜单文案随调度器状态变化', () => {
  const nextJob = {id: 'j1', time: iso(NOW + 3600000), timeMs: NOW + 3600000};
  const running = panel.buildTrayMenu({status: {state: 'running', stateLabel: '运行中', enabled: true}, nextJob, pendingCount: 3, timezone: 'Europe/Athens', nowMs: NOW});
  assert.ok(running.tooltip.includes('运行中'));
  assert.ok(running.tooltip.includes('等待 3 条'));
  assert.equal(running.items.find(i => i.key === 'toggle').label, '暂停调度');
  assert.equal(running.items.find(i => i.key === 'toggle').action, 'toggle-scheduler');
  assert.ok(running.items.find(i => i.key === 'next').label.includes('下一条：'));
  assert.deepEqual(running.items.map(i => i.action || (i.separator ? 'sep' : 'info')), ['info', 'info', 'info', 'sep', 'show', 'toggle-scheduler', 'sep', 'quit']);

  const paused = panel.buildTrayMenu({status: {state: 'paused', stateLabel: '已暂停', enabled: false}, nextJob: null, pendingCount: 0, timezone: 'Europe/Athens', nowMs: NOW});
  assert.ok(paused.tooltip.includes('已暂停'));
  assert.equal(paused.items.find(i => i.key === 'toggle').label, '恢复调度');
  assert.ok(paused.items.find(i => i.key === 'next').label.includes('暂无计划任务'));

  const errored = panel.buildTrayMenu({status: {state: 'error', stateLabel: '异常', enabled: true}, nextJob, pendingCount: 1, timezone: 'Europe/Athens', nowMs: NOW});
  assert.ok(errored.tooltip.includes('异常'));
  assert.ok(errored.items.find(i => i.key === 'status').label.includes('异常'));
});

test('状态面板数据派生：下一条任务、倒计时与各类计数', () => {
  const jobs = [
    job('early', 'armed', {time: iso(NOW + 600000)}),
    job('later', 'armed', {time: iso(NOW + 7200000)}),
    job('due', 'armed', {time: iso(NOW - 60000)}),
    job('queued-1', 'queued', {time: iso(NOW + 3600000)}),
    job('interval-1', 'waiting_interval', {time: iso(NOW - 30000)}),
    job('run-1', 'running', {time: iso(NOW - 3600000)}),
    job('review-1', 'needs_review', {time: iso(NOW - 3600000)}),
    job('review-2', 'awaiting_review', {time: iso(NOW - 3600000)}),
    job('done-1', 'posted', {time: iso(NOW - 7200000)}),
  ];
  const status = panel.deriveSchedulerStatus({jobs, settings: {timezone: 'Europe/Athens', schedulerEnabled: true}, queue: null, scheduler: null, nowMs: NOW});
  assert.equal(status.state, 'running');
  assert.equal(status.stateLabel, '运行中');
  assert.equal(status.timezone, 'Europe/Athens');
  assert.equal(status.nextJob.id, 'due', '下一条是计划时间最早的待执行任务');
  assert.equal(status.countdownText, '已到期');
  assert.equal(status.counts.pending, 5, 'armed 3 + queued 1 + waiting_interval 1');
  assert.equal(status.counts.overdue, 2, 'armed/waiting_interval 且时间已到：due + interval-1');
  assert.equal(status.counts.late, 0, '过去不到 60 分钟不算逾期');
  assert.equal(status.counts.running, 1);
  assert.equal(status.counts.needsReview, 2);
  assert.equal(status.lastTickAt, null, '无 getStatus 时不编造检查时间');
  assert.equal(status.nextTickAt, null);

  // 逾期：计划时间过去超过 overdueMaxMinutes（默认 60 分钟）仍未执行。
  const old = panel.deriveSchedulerStatus({jobs: [job('old', 'armed', {time: iso(NOW - 61 * 60000)})], settings: {}, queue: null, scheduler: null, nowMs: NOW});
  assert.equal(old.counts.late, 1);
  assert.equal(old.counts.overdue, 1);
});

test('状态面板优先采用 scheduler.getStatus() 的真实形状', () => {
  const jobs = [job('a', 'armed', {time: iso(NOW + 600000)}), job('r', 'needs_review')];
  const live = {
    running: true, paused: false, schedulerEnabled: true, intervalMs: 5000,
    lastTickAt: iso(NOW - 5000), nextTickAt: iso(NOW + 5000),
    dueCount: 2, overdueCount: 1, runningCount: 0, needsReviewCount: 1,
    armedCount: 1, draftCount: 0, error: null,
  };
  const status = panel.deriveSchedulerStatus({jobs, settings: {timezone: 'Europe/Athens'}, queue: null, scheduler: live, nowMs: NOW});
  assert.equal(status.state, 'running');
  assert.equal(status.lastTickAt, iso(NOW - 5000));
  assert.equal(status.nextTickAt, iso(NOW + 5000));
  assert.equal(status.counts.overdue, 2, '已到期取 getStatus 的 dueCount');
  assert.equal(status.counts.late, 1, '逾期取 getStatus 的 overdueCount');
  assert.equal(status.counts.needsReview, 1);

  const off = panel.deriveSchedulerStatus({jobs, settings: {}, queue: null, scheduler: {...live, paused: true, schedulerEnabled: false, error: null}, nowMs: NOW});
  assert.equal(off.state, 'paused');
  assert.equal(off.stateLabel, '已暂停');
  assert.equal(off.enabled, false);

  const broken = panel.deriveSchedulerStatus({jobs, settings: {}, queue: null, scheduler: {...live, error: 'tick 连续失败'}, nowMs: NOW});
  assert.equal(broken.state, 'error');
  assert.equal(broken.stateLabel, '异常');
  assert.equal(broken.error, 'tick 连续失败');
});

test('倒计时文案', () => {
  assert.equal(panel.formatCountdown(null), '—');
  assert.equal(panel.formatCountdown(0), '已到期');
  assert.equal(panel.formatCountdown(-1000), '已到期');
  assert.equal(panel.formatCountdown(45000), '45秒');
  assert.equal(panel.formatCountdown(125000), '2分5秒');
  assert.equal(panel.formatCountdown(3720000), '1小时2分');
  assert.equal(panel.formatCountdown(90000000), '1天1小时0分');
});

test('每条任务未执行原因的推导：各状态文案', () => {
  const ctx = {nowMs: NOW, schedulerEnabled: true, schedulerPaused: false};
  // 已执行 / 已终结：不需要原因。
  assert.equal(panel.deriveWaitReason(job('a', 'running'), ctx), null);
  assert.equal(panel.deriveWaitReason(job('a', 'posted'), ctx), null);
  assert.equal(panel.deriveWaitReason(job('a', 'canceled'), ctx), null);
  // 计划时间未到 / 已到。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'armed', {time: iso(NOW + 600000)}), ctx), {code: 'scheduled', text: '等待计划发布时间'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'armed', {time: iso(NOW - 60000)}), ctx), {code: 'due_waiting', text: '时间已到，等待执行'});
  // 排队等待：尚未启动定时。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'queued'), ctx), {code: 'not_started', text: '排队等待：尚未启动定时'});
  // 草稿 / 已暂停 / 待核查 / 失败（带 error）。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'draft'), ctx), {code: 'draft', text: '草稿：尚未排入定时队列'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'paused'), ctx), {code: 'paused', text: '已暂停'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'needs_review'), ctx), {code: 'review', text: '待核查：需先核对真实发布链接'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'awaiting_review'), ctx), {code: 'review', text: '待核查：需先核对真实发布链接'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'queued', {submissionAttemptedAt: iso(NOW - 1000)}), ctx), {code: 'review', text: '待核查：需先核对真实发布链接'});
  const failed = panel.deriveWaitReason(job('a', 'failed', {error: '账号未绑定专页'}), ctx);
  assert.equal(failed.code, 'failed');
  assert.ok(failed.text.includes('账号未绑定专页'), '失败原因显示 error');
  // 总开关关闭 / 调度器暂停先于一切等待原因。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'armed'), {...ctx, schedulerEnabled: false}), {code: 'scheduler_disabled', text: '后台调度已关闭'});
  assert.deepEqual(panel.deriveWaitReason(job('a', 'armed'), {...ctx, schedulerPaused: true}), {code: 'scheduler_paused', text: '后台调度器已暂停'});
  // 等待发布间隔：状态本身就是 waiting_interval。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'waiting_interval'), ctx), {code: 'page_interval', text: '等待同专页发布间隔'});
});

test('未执行原因优先显示调度器写的 delayReason 原文', () => {
  const ctx = {nowMs: NOW, schedulerEnabled: true};
  const interval = panel.deriveWaitReason(job('a', 'waiting_interval', {delayReason: '等待同专页发布间隔，2026-11-29T10:15:00.000Z 后可用。', delayUntil: '2026-11-29T10:15:00.000Z'}), ctx);
  assert.equal(interval.code, 'page_interval');
  assert.ok(interval.text.startsWith('等待同专页发布间隔'));
  const browser = panel.deriveWaitReason(job('a', 'armed', {time: iso(NOW - 60000), delayReason: '等待浏览器资源：同时运行已达上限 (2 个)。'}), ctx);
  assert.equal(browser.code, 'browser_busy');
  assert.ok(browser.text.includes('等待浏览器资源'));
  const queue = panel.deriveWaitReason(job('a', 'armed', {time: iso(NOW - 60000), delayReason: '等待同专页前一条任务完成 (任务 job-x，状态 running)。'}), ctx);
  assert.equal(queue.code, 'page_queue');
  const overdue = panel.deriveWaitReason(job('a', 'paused', {delayReason: '已逾期超过补发窗口 (60 分钟)，等待人工确认。'}), ctx);
  assert.equal(overdue.code, 'overdue');
  assert.ok(overdue.text.includes('已逾期'));
  // waitReason 枚举码兼容：调度器将来若写码，按表映射。
  assert.deepEqual(panel.deriveWaitReason(job('a', 'armed', {waitReason: 'needs_login'}), ctx), {code: 'needs_login', text: '需要重新登录'});
});

test('未执行原因：同专页前置阻塞与间隔放行时刻由任务列表算出', () => {
  const first = job('first', 'armed', {time: iso(NOW - 60000), created: iso(NOW - 7200000)});
  const second = job('second', 'armed', {time: iso(NOW - 30000), created: iso(NOW - 3600000)});
  const blockers = panel.deriveJobBlockers([first, second], {intervalMinutes: 15, nowMs: NOW, queue: null});
  assert.equal(blockers.get('second').pageBlocker.id, 'first');
  assert.equal(blockers.get('first').pageBlocker, null);
  const reason = panel.deriveWaitReason(second, {nowMs: NOW, schedulerEnabled: true, ...blockers.get('second')});
  assert.deepEqual(reason, {code: 'page_queue', text: '等待同专页前一条任务完成'});
  // 同专页最近一条已发布任务 5 分钟前完成、间隔 15 分钟：后一条等间隔。
  const posted = job('done', 'posted', {time: iso(NOW - 3600000), finishedAt: iso(NOW - 5 * 60000), published: iso(NOW - 5 * 60000)});
  const next = job('next', 'armed', {time: iso(NOW - 60000)});
  const blockers2 = panel.deriveJobBlockers([posted, next], {intervalMinutes: 15, nowMs: NOW, queue: null});
  assert.equal(blockers2.get('next').intervalReadyAtMs, NOW + 10 * 60000);
  assert.equal(panel.deriveWaitReason(next, {nowMs: NOW, schedulerEnabled: true, ...blockers2.get('next')}).code, 'page_interval');
  // 浏览器资源已满：到期的 armed 任务等浏览器。
  const full = panel.deriveJobBlockers([job('only', 'armed', {time: iso(NOW - 60000)})], {intervalMinutes: 15, nowMs: NOW, queue: {running: 2, maxBrowsers: 2}});
  assert.equal(full.get('only').browserBusy, true);
  assert.equal(panel.deriveWaitReason(job('only', 'armed', {time: iso(NOW - 60000)}), {nowMs: NOW, schedulerEnabled: true, ...full.get('only')}).code, 'browser_busy');
  const panelStatus = panel.deriveSchedulerStatus({jobs: [job('only', 'armed', {time: iso(NOW - 60000)})], settings: {}, queue: {running: 2, maxBrowsers: 2}, scheduler: null, nowMs: NOW});
  assert.equal(panelStatus.counts.waitingBrowser, 1);
});

test('旧排帖激活预览与 domain.classifyLegacyActivation 一致', () => {
  const records = [{post: 'post-1', page: '111', target: '@page'}];
  const jobs = [
    job('old-1', 'queued', {post: 'post-2', time: iso(NOW + 3600000)}),
    job('old-2', 'queued', {post: 'post-3', time: iso(NOW + 7200000)}),
    job('blocked-submit', 'queued', {post: 'post-4', submissionAttemptedAt: iso(NOW - 1000)}),
    job('blocked-time', 'queued', {post: 'post-5', time: 'not-a-date'}),
    job('blocked-posted', 'queued', {post: 'post-1', time: iso(NOW + 3600000)}),
    job('review-1', 'needs_review', {post: 'post-6'}),
    job('live-1', 'armed', {post: 'post-7'}),
    job('draft-1', 'draft', {post: 'post-8'}),
  ];
  const preview = panel.previewLegacyActivation(jobs, records);
  assert.equal(preview.activatableCount, 2);
  assert.deepEqual(preview.activatable.map(j => j.id), ['old-1', 'old-2'], '可激活按计划时间排序');
  assert.equal(preview.notActivatableCount, 4);
  assert.ok(preview.notActivatable.some(j => j.id === 'blocked-submit' && j.reason.includes('提交')));
  assert.ok(preview.notActivatable.some(j => j.id === 'blocked-time' && j.reason.includes('时间无效')));
  assert.ok(preview.notActivatable.some(j => j.id === 'blocked-posted' && j.reason.includes('发布记录')));
  assert.ok(preview.notActivatable.some(j => j.id === 'review-1' && j.reason.includes('待核查')));
  assert.equal(preview.total, 6, 'armed / draft 不属于历史遗留，不计入');
  // 与调度器那一路的判定逐条一致。
  const classified = classifyLegacyActivation(jobs, records);
  assert.deepEqual(preview.activatable.map(j => j.id), classified.activatable.map(j => j.id));
  assert.deepEqual(preview.notActivatable.map(j => j.id).sort(), classified.notActivatable.map(j => j.id).sort());
  assert.equal(preview.activatableCount, classified.activatableCount);
  assert.equal(preview.notActivatableCount, classified.notActivatableCount);
});

test('防休眠持有条件：开关 + 待执行任务', () => {
  const on = {preventSleepWhenPending: true};
  const off = {preventSleepWhenPending: false};
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: [job('a', 'armed')]}), true);
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: [job('a', 'queued')]}), true);
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: [job('a', 'waiting_interval')]}), true);
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: [job('a', 'running')]}), true);
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: [job('a', 'posted'), job('b', 'paused'), job('c', 'failed')]}), false, '只有已终结 / 已暂停 / 失败时不持有');
  assert.equal(panel.shouldPreventSleep({settings: on, jobs: []}), false);
  assert.equal(panel.shouldPreventSleep({settings: off, jobs: [job('a', 'armed')]}), false, '开关关闭时不持有');
  assert.equal(panel.shouldPreventSleep({settings: {}, jobs: [job('a', 'armed')]}), false, '开关默认关闭');
});

test('状态集：新状态名与旧 queued 语义', async () => {
  const counts = await import('../src/renderer/counts.mjs');
  assert.ok(counts.STARTABLE_STATUSES.has('draft'), '草稿可启动');
  assert.ok(!counts.STARTABLE_STATUSES.has('armed'), '已启用不重复启动');
  assert.ok(counts.ROW_DELETABLE_STATUSES.has('waiting_interval'), '等待间隔可单行删除');
  assert.ok(counts.ROW_DELETABLE_STATUSES.has('draft'), '草稿可单行删除');
  assert.deepEqual(counts.rowActions(job('a', 'waiting_interval')), ['delete', 'edit', 'pause']);
  assert.deepEqual(counts.rowActions(job('a', 'draft')), ['delete', 'edit', 'start']);
  // runNowPlan 不把 armed / waiting_interval 计入“立即执行 N 条”。
  const plan = counts.runNowPlan([job('a', 'armed'), job('b', 'waiting_interval'), job('c', 'queued')], []);
  assert.deepEqual(plan.ids, ['c']);
});
