'use strict';
// V8.1.8 A 路测试：配置中心时间换算 / 8 项设置 patch / 倒计时派生 /
// 调度器面板 13 项 / 统计卡片 5 项。不登录 Facebook、不真实发帖，
// 不碰 Electron / 浏览器；纯逻辑 + 主进程 CJS 模块 + 渲染层 ESM。
const test = require('node:test');
const assert = require('node:assert/strict');
const panel = require('../src/main/scheduler-panel.cjs');

let time;
test.before(async () => {
  time = await import('../src/renderer/time.mjs');
});

const NOW = Date.parse('2026-11-29T10:00:00Z');
const iso = ms => new Date(ms).toISOString();
function job(id, status, extra = {}) {
  return {id, status, page: '111', post: 'post-1', target: '@page', account: 'acc-1', time: iso(NOW + 3600000), created: iso(NOW - 3600000), mode: 'automatic', ...extra};
}

// --- 第 1 项：时间换算 round-trip（秒/分钟，毫秒只作内部存储）---
test('时间换算 round-trip：15000ms<->15秒、5分钟<->300000ms', () => {
  assert.deepEqual(time.durationToDisplay(15000, 15000), {value: 15, unit: 's'});
  assert.equal(time.durationToMs({value: 15, unit: 's'}), 15000);
  assert.deepEqual(time.durationToDisplay(300000, 15000), {value: 5, unit: 'min'});
  assert.equal(time.durationToMs({value: 5, unit: 'min'}), 300000);
  assert.deepEqual(time.durationToDisplay(5000, 5000), {value: 5, unit: 's'});
  assert.equal(time.durationToMs({value: 5, unit: 's'}), 5000);
  assert.deepEqual(time.durationToDisplay(60000, 15000), {value: 1, unit: 'min'});
  assert.deepEqual(time.durationToDisplay(0, 0), {value: 0, unit: 's'});
  assert.equal(time.durationToMs({value: 0, unit: 's'}), 0);
  // 非整秒不丢值：1500ms -> 1.5 秒 -> 1500ms。
  assert.deepEqual(time.durationToDisplay(1500, 15000), {value: 1.5, unit: 's'});
  assert.equal(time.durationToMs({value: 1.5, unit: 's'}), 1500);
});

test('单位切换按毫秒换算，不丢值（V8.1.5 的 15 秒切毫秒变 15 毫秒 bug）', () => {
  assert.deepEqual(time.durationConvert({value: 15, unit: 's'}, 'min'), {value: 0.25, unit: 'min'});
  assert.equal(time.durationToMs(time.durationConvert({value: 15, unit: 's'}, 'min')), 15000);
  assert.deepEqual(time.durationConvert({value: 5, unit: 'min'}, 's'), {value: 300, unit: 's'});
  assert.equal(time.durationToMs(time.durationConvert({value: 5, unit: 'min'}, 's')), 300000);
});

test('非法值不静默变 0：durationToMs 返回 null，换算用 fallback', () => {
  assert.equal(time.durationToMs({value: '', unit: 's'}), null);
  assert.equal(time.durationToMs({value: 'abc', unit: 's'}), null);
  assert.equal(time.durationToMs({value: -5, unit: 's'}), null);
  assert.equal(time.durationToMs(null), null);
  assert.deepEqual(time.durationToDisplay(undefined, 15000), {value: 15, unit: 's'});
  assert.deepEqual(time.durationToDisplay(-100, 5000), {value: 5, unit: 's'});
});

// --- 第 1 项：8 项设置默认值与保存 patch ---
test('新 setting 默认值：人工预览 0、发布后查看 0、发布后检查 45 秒', () => {
  const d = time.PUBLISH_SETTINGS_DEFAULTS;
  assert.equal(d.preflightPageLoadWaitMs, 15000);
  assert.equal(d.preflightContentWaitMs, 5000);
  assert.equal(d.preflightContentCheckCount, 3);
  assert.equal(d.preflightManualPreviewMs, 0);
  // 集成定案: 默认 45 秒 = 沿用 8.1.7 的 45 次 × 1 秒轮询; 15 秒会缩短
  // 链接确认等待, 慢帖可能进待核查。
  assert.equal(d.postPublishCheckWaitMs, 45000);
  assert.equal(d.postPublishManualViewMs, 0);
  assert.equal(d.defaultPageIntervalMinutes, 15);
  assert.equal(d.autoCloseBrowserAfterPost, true);
});

test('保存 patch 包含全部 8 项（+旧键 publishIntervalMinutes 镜像）', () => {
  const patch = time.buildPublishSettingsPatch({
    preflightPageLoadWaitMs: 15000, preflightContentWaitMs: 5000, preflightContentCheckCount: 3,
    preflightManualPreviewMs: 0, postPublishCheckWaitMs: 15000, postPublishManualViewMs: 0,
    defaultPageIntervalMinutes: 15, autoCloseBrowserAfterPost: true,
  });
  for (const key of time.PUBLISH_SETTINGS_KEYS) assert.ok(Object.hasOwn(patch, key), 'patch 缺少 ' + key);
  assert.equal(patch.publishIntervalMinutes, 15);
  assert.equal(patch.preflightPageLoadWaitMs, 15000);
  assert.equal(patch.preflightManualPreviewMs, 0);
});

test('保存 patch 非法值回落默认值、超限钳制，不产 null/NaN', () => {
  const patch = time.buildPublishSettingsPatch({
    preflightPageLoadWaitMs: NaN, preflightContentWaitMs: -100, preflightContentCheckCount: 99,
    preflightManualPreviewMs: undefined, postPublishCheckWaitMs: 999999, postPublishManualViewMs: 'x',
    defaultPageIntervalMinutes: 0, autoCloseBrowserAfterPost: false,
  });
  assert.equal(patch.preflightPageLoadWaitMs, 15000);
  assert.equal(patch.preflightContentWaitMs, 5000);
  assert.equal(patch.preflightContentCheckCount, 20);
  assert.equal(patch.preflightManualPreviewMs, 0);
  assert.equal(patch.postPublishCheckWaitMs, 120000);
  assert.equal(patch.postPublishManualViewMs, 0);
  assert.equal(patch.defaultPageIntervalMinutes, 15);
  assert.equal(patch.publishIntervalMinutes, 15);
  assert.equal(patch.autoCloseBrowserAfterPost, false);
  for (const v of Object.values(patch)) assert.ok(v === false || (typeof v === 'number' && Number.isFinite(v)), 'patch 含非法值');
});

// --- 第 5 项：倒计时派生 ---
test('倒计时 HH:MM:SS：未来时间显示，永不出现 00:00:00', () => {
  assert.equal(time.formatCountdownHMS(23 * 3600000 + 45 * 60000), '23:45:00');
  assert.equal(time.formatCountdownHMS(1425000), '00:23:45');
  assert.equal(time.formatCountdownHMS(25 * 3600000), '25:00:00');
  assert.equal(time.formatCountdownHMS(0), null);
  assert.equal(time.formatCountdownHMS(-1000), null);
  assert.equal(time.formatCountdownHMS(null), null);
  assert.equal(time.formatCountdownHMS(NaN), null);
  // 两路同源：scheduler-panel.cjs 的格式与 time.mjs 一致。
  for (const ms of [1000, 61000, 3661000, 90061000]) assert.equal(panel.formatCountdownHMS(ms), time.formatCountdownHMS(ms));
});

test('等待任务显示“等待定时：HH:MM:SS”，从调度器下发时间派生', () => {
  const d = time.deriveJobCountdown(job('j1', 'armed', {time: iso(NOW + 1425000)}), {nowMs: NOW});
  assert.equal(d.kind, 'waiting');
  assert.equal(d.label, '等待定时');
  assert.equal(d.countdownHMS, '00:23:45');
  assert.equal(d.expectedStartMs, NOW + 1425000);
});

test('等待专页间隔显示“等待专页间隔：HH:MM:SS”', () => {
  const d = time.deriveJobCountdown(job('j2', 'waiting_interval', {time: iso(NOW + 3600000)}), {nowMs: NOW, intervalReadyAtMs: NOW + 155000});
  assert.equal(d.kind, 'interval');
  assert.equal(d.label, '等待专页间隔');
  assert.equal(d.countdownHMS, '00:02:35');
});

test('已到期任务显示等待原因，不显示 00:00:00', () => {
  const d = time.deriveJobCountdown(job('j3', 'armed', {time: iso(NOW - 60000)}), {nowMs: NOW, reasonText: '等待浏览器资源：同时运行已达上限 (2 个)。'});
  assert.equal(d.kind, 'due-blocked');
  assert.equal(d.countdownHMS, null);
  assert.equal(d.reason, '等待浏览器资源：同时运行已达上限 (2 个)。');
  const d2 = time.deriveJobCountdown(job('j4', 'armed', {time: iso(NOW - 1000)}), {nowMs: NOW});
  assert.equal(d2.kind, 'due-blocked');
  assert.equal(d2.countdownHMS, null);
  assert.match(d2.reason, /时间已到/);
});

test('顺延后预计开始取 delayUntil（B 路 readyAt 优先于 delayUntil）', () => {
  const j = job('j5', 'armed', {time: iso(NOW + 3600000), delayUntil: iso(NOW + 7200000)});
  assert.equal(time.expectedStartMs(j), NOW + 7200000);
  const d = time.deriveJobCountdown(j, {nowMs: NOW});
  assert.equal(d.expectedStartMs, NOW + 7200000);
  assert.equal(d.countdownHMS, '02:00:00');
  const j2 = job('j6', 'armed', {time: iso(NOW + 3600000), delayUntil: iso(NOW + 7200000), readyAt: iso(NOW + 5400000)});
  assert.equal(time.expectedStartMs(j2), NOW + 5400000);
  // delayUntil 为空字符串时回落到原计划时间，不编造。
  assert.equal(time.expectedStartMs(job('j7', 'armed', {delayUntil: ''})), NOW + 3600000);
  assert.equal(time.expectedStartMs({status: 'armed'}), null);
});

test('阶段文案：job.phase 映射，缺失时按 status 显示', () => {
  const running = (phase) => time.deriveJobCountdown(job('r', 'running', phase ? {phase} : {}), {nowMs: NOW});
  assert.equal(running('preflight').phaseText, '正在进行发布前检查');
  assert.equal(running('uploading').phaseText, '正在上传素材');
  assert.equal(running('publishing').phaseText, '正在发布');
  assert.equal(running('link-check').phaseText, '正在获取帖文链接');
  assert.equal(running('post-check').phaseText, '正在进行发布后检查');
  assert.equal(running('closing-browser').phaseText, '正在关闭浏览器');
  assert.equal(running(undefined).phaseText, '正在执行');
  assert.equal(running('unknown-phase-xyz').phaseText, '正在执行');
  assert.equal(time.deriveJobCountdown(job('p', 'posted'), {nowMs: NOW}).phaseText, '已发布');
  assert.equal(time.jobPhaseText({status: 'running', phase: '  Publishing '}), '正在发布');
});

// --- 第 2 项：调度器面板 13 项在折叠后仍可取到、统计卡片 5 项 ---
test('调度器面板 13 项数据齐全（折叠只是不渲染，数据仍在 panel 里）', () => {
  const jobs = [
    job('a', 'armed', {time: iso(NOW + 3600000)}),
    job('b', 'running'),
    job('c', 'needs_review'),
    job('d', 'posted'),
    job('e', 'failed'),
  ];
  const status = panel.deriveSchedulerStatus({jobs, settings: {timezone: 'Europe/Athens', defaultPageIntervalMinutes: 15}, queue: null, scheduler: null, nowMs: NOW});
  // 13 项：状态、当前时间、时区、最近/下一次检查、下一条任务、
  // 距离下一条、等待/已到期/执行中/等浏览器/逾期/待核查 6 个计数。
  assert.equal(status.state, 'running');
  assert.equal(status.stateLabel, '运行中');
  assert.equal(status.timezone, 'Europe/Athens');
  assert.equal(status.nowMs, NOW);
  assert.equal(status.lastTickAt, null);
  assert.equal(status.nextTickAt, null);
  assert.equal(status.nextJob.id, 'a');
  assert.equal(status.countdownMs, 3600000);
  assert.equal(status.countdownText, '1小时0分');
  assert.equal(status.countdownHMS, '01:00:00');
  assert.equal(status.counts.pending, 1);
  assert.equal(status.counts.overdue, 0);
  assert.equal(status.counts.running, 1);
  assert.equal(status.counts.waitingBrowser, 0);
  assert.equal(status.counts.late, 0);
  assert.equal(status.counts.needsReview, 1);
  assert.equal(status.error, '');
  // “折叠后仍可取到”：派生不依赖 UI 折叠状态，两次调用形状一致。
  const again = panel.deriveSchedulerStatus({jobs, settings: {timezone: 'Europe/Athens'}, queue: null, scheduler: null, nowMs: NOW});
  assert.deepEqual(Object.keys(status).sort(), Object.keys(again).sort());
});

test('统计卡片 5 项计数正确（等待定时/正在执行/待核查/已发布/发布失败）', () => {
  const jobs = [
    job('1', 'armed'), job('2', 'queued'), job('3', 'waiting_interval'),
    job('4', 'running'), job('5', 'awaiting_review'), job('6', 'needs_review'),
    job('7', 'posted'), job('8', 'posted'), job('9', 'failed'), job('10', 'paused'),
  ];
  const status = panel.deriveSchedulerStatus({jobs, settings: {}, queue: null, scheduler: null, nowMs: NOW});
  assert.equal(status.counts.pending, 3); // 等待定时 = armed + queued + waiting_interval
  assert.equal(status.counts.running, 1);
  assert.equal(status.counts.needsReview, 2); // needs_review + awaiting_review
  assert.equal(status.counts.posted, 2);
  assert.equal(status.counts.failed, 1);
});
