'use strict';
// V8.1.11 C1 路: P1-4 快捷排帖时间与默认延迟。纯函数, 不登录、不发帖。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  QUICK_SCHEDULE_OPTIONS, quickScheduleDelayMs, computeQuickStartTime,
  zonedWallTimeToISO, resolveDefaultScheduleDelayMs, resolveDefaultPageInterval,
  DEFAULT_SCHEDULE_DELAY_MS,
} = require('../src/main/domain.cjs');

const NOW = Date.parse('2026-11-29T12:00:00Z'); // Europe/Athens 当地 14:00

test('P1-4: 快捷选项齐全: 立即/3/5/10/15/20/30/45/60分/2h/3h/今天/明天/自定义', () => {
  const ids = QUICK_SCHEDULE_OPTIONS.map(o => o.id);
  for (const id of ['now', '3', '5', '10', '15', '20', '30', '45', '60', '120', '180', 'today', 'tomorrow', 'custom']) {
    assert.ok(ids.includes(id), '缺选项 ' + id);
  }
  assert.equal(QUICK_SCHEDULE_OPTIONS.find(o => o.id === '60').label, '1小时后');
  assert.equal(QUICK_SCHEDULE_OPTIONS.find(o => o.id === '120').label, '2小时后');
  assert.equal(QUICK_SCHEDULE_OPTIONS.find(o => o.id === '180').label, '3小时后');
});

test('P1-4: 各分钟快捷选项算出的 startTime 正确 (默认 3 分钟)', () => {
  assert.equal(computeQuickStartTime({option: 'now', nowMs: NOW}).time, '2026-11-29T12:00:00.000Z');
  assert.equal(computeQuickStartTime({option: '3', nowMs: NOW}).time, '2026-11-29T12:03:00.000Z');
  assert.equal(computeQuickStartTime({option: '5', nowMs: NOW}).time, '2026-11-29T12:05:00.000Z');
  assert.equal(computeQuickStartTime({option: '10', nowMs: NOW}).time, '2026-11-29T12:10:00.000Z');
  assert.equal(computeQuickStartTime({option: '15', nowMs: NOW}).time, '2026-11-29T12:15:00.000Z');
  assert.equal(computeQuickStartTime({option: '20', nowMs: NOW}).time, '2026-11-29T12:20:00.000Z');
  assert.equal(computeQuickStartTime({option: '30', nowMs: NOW}).time, '2026-11-29T12:30:00.000Z');
  assert.equal(computeQuickStartTime({option: '45', nowMs: NOW}).time, '2026-11-29T12:45:00.000Z');
  assert.equal(computeQuickStartTime({option: '60', nowMs: NOW}).time, '2026-11-29T13:00:00.000Z');
  assert.equal(computeQuickStartTime({option: '120', nowMs: NOW}).time, '2026-11-29T14:00:00.000Z');
  assert.equal(computeQuickStartTime({option: '180', nowMs: NOW}).time, '2026-11-29T15:00:00.000Z');
  assert.equal(quickScheduleDelayMs('3'), 180000);
  assert.equal(quickScheduleDelayMs('now'), 0);
  assert.equal(quickScheduleDelayMs('today'), null);
});

test('P1-4: 今天指定时间按配置时区墙钟算; 已过则顺延明天并标记', () => {
  // 当地 14:00, 今天 20:00 = UTC 18:00。
  const r = computeQuickStartTime({option: 'today', nowMs: NOW, timeOfDay: '20:00', timezone: 'Europe/Athens'});
  assert.equal(r.time, '2026-11-29T18:00:00.000Z');
  assert.equal(r.rolledOver, false);
  // 今天 10:00 已过 -> 明天 10:00 (UTC 08:00), 标记顺延。
  const past = computeQuickStartTime({option: 'today', nowMs: NOW, timeOfDay: '10:00', timezone: 'Europe/Athens'});
  assert.equal(past.time, '2026-11-30T08:00:00.000Z');
  assert.equal(past.rolledOver, true);
});

test('P1-4: 明天指定时间算到明天同一墙钟时间, 不标记顺延', () => {
  const r = computeQuickStartTime({option: 'tomorrow', nowMs: NOW, timeOfDay: '10:00', timezone: 'Europe/Athens'});
  assert.equal(r.time, '2026-11-30T08:00:00.000Z');
  assert.equal(r.rolledOver, false);
});

test('P1-4: 自定义日期和时间直接透传已校验的 ISO, 无效抛错', () => {
  const r = computeQuickStartTime({option: 'custom', nowMs: NOW, customISO: '2026-12-19T08:00:00.000Z'});
  assert.equal(r.time, '2026-12-19T08:00:00.000Z');
  assert.throws(() => computeQuickStartTime({option: 'custom', nowMs: NOW, customISO: 'not-a-time'}), /有效/);
  assert.throws(() => computeQuickStartTime({option: 'today', nowMs: NOW, timeOfDay: ''}), /HH:MM/);
  assert.throws(() => computeQuickStartTime({option: 'nope', nowMs: NOW}), /未知/);
});

test('P1-4: 墙钟换算与渲染侧 zonedISO 同口径 (Europe/Athens, UTC+2)', () => {
  assert.equal(zonedWallTimeToISO('2026-11-29', '20:00', 'Europe/Athens'), '2026-11-29T18:00:00.000Z');
  assert.equal(zonedWallTimeToISO('2026-11-29', '00:30', 'Europe/Athens'), '2026-11-28T22:30:00.000Z');
});

test('P1-4: 默认排帖延迟时间默认 3 分钟, 与同专页发布间隔相互独立', () => {
  assert.equal(DEFAULT_SCHEDULE_DELAY_MS, 180000);
  assert.equal(resolveDefaultScheduleDelayMs({}), 180000);
  assert.equal(resolveDefaultScheduleDelayMs({defaultScheduleDelayMs: 300000}), 300000);
  assert.equal(resolveDefaultScheduleDelayMs({defaultScheduleDelayMs: -5}), 180000, '非法值回落默认, 不写 0');
  assert.equal(resolveDefaultScheduleDelayMs({defaultScheduleDelayMs: 0}), 0, '0 = 立即执行是合法值');
  // 两者各改各的, 互不干扰。
  const settings = {defaultScheduleDelayMs: 600000, defaultPageIntervalMinutes: 30, publishIntervalMinutes: 30};
  assert.equal(resolveDefaultScheduleDelayMs(settings), 600000);
  assert.equal(resolveDefaultPageInterval(settings), 30);
  const settings2 = {defaultScheduleDelayMs: 180000, defaultPageIntervalMinutes: 3, publishIntervalMinutes: 3};
  assert.equal(resolveDefaultScheduleDelayMs(settings2), 180000);
  assert.equal(resolveDefaultPageInterval(settings2), 3);
});

// ---------- P1-1 合并补项: postPublishDisplayCheckWaitMs (A 路 needs 文档 §2) ----------
test('P1-1 合并: postPublishDisplayCheckWaitMs 默认 15 秒, 钳制 0–60 秒, 与三段检查上限同款写法', () => {
  const {createDomain, defaultState, clampTargetCheckWaitMs, DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS} = require('../src/main/domain.cjs');
  assert.equal(DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS, 15000);
  const s = defaultState();
  assert.equal(s.settings.postPublishDisplayCheckWaitMs, 15000);
  assert.equal(clampTargetCheckWaitMs(undefined, DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS), 15000, '缺值回落默认');
  assert.equal(clampTargetCheckWaitMs(999999, DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS), 60000, '超限钳到 60 秒');
  assert.equal(clampTargetCheckWaitMs(0, DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS), 0);
  const domain = createDomain({read: () => s, update: (_l, fn) => fn(s)});
  domain.saveSettings({postPublishDisplayCheckWaitMs: 20000});
  assert.equal(s.settings.postPublishDisplayCheckWaitMs, 20000, '保存后可改');
  domain.saveSettings({postPublishDisplayCheckWaitMs: 999999});
  assert.equal(s.settings.postPublishDisplayCheckWaitMs, 60000, '保存超限值被钳制');
  assert.throws(() => domain.saveSettings({postPublishDisplayCheckWaitMsTypo: 1}), /不支持的设置项/, '拼写错误的键名须被拒绝, 不静默落库');
});
