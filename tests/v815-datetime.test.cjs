'use strict';
// V8.1.5: 自定义 macOS 日期时间选择器。
// 逻辑在 src/renderer/datetime.mjs（纯模块，可单测）；组件在
// src/renderer/DateTimePicker.jsx，时间约定与 time.mjs 一致：
// value/onChange 用 UTC ISO，显示与解析按传入的 timezone。
const test = require('node:test');
const { before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let dt;
before(async () => { dt = await import('../src/renderer/datetime.mjs'); });

function read(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

// --- YYYY-MM-DD HH:mm 解析（24 小时制）---

test('V8.1.5 datetime: 解析 YYYY-MM-DD HH:mm，按时区转 UTC ISO', () => {
  assert.equal(dt.parseDateTimeText('2026-12-04 21:15', 'Europe/Athens'), '2026-12-04T19:15:00.000Z');
  assert.equal(dt.parseDateTimeText('2026-12-04T21:15', 'Europe/Athens'), '2026-12-04T19:15:00.000Z');
  assert.equal(dt.parseDateTimeText('2026-07-08 10:15', 'Asia/Kathmandu'), '2026-07-08T04:30:00.000Z');
  assert.equal(dt.parseDateTimeText('2026-12-04 9:5', 'UTC'), '2026-12-04T09:05:00.000Z');
});

test('V8.1.5 datetime: 24 小时边界 00:00 / 23:59 可解析，24:00 拒绝', () => {
  assert.equal(dt.parseDateTimeText('2026-12-04 00:00', 'UTC'), '2026-12-04T00:00:00.000Z');
  assert.equal(dt.parseDateTimeText('2026-12-04 23:59', 'UTC'), '2026-12-04T23:59:00.000Z');
  assert.throws(() => dt.parseDateTimeText('2026-12-04 24:00', 'UTC'), /00–23/);
  assert.throws(() => dt.parseDateTimeText('2026-12-04 23:60', 'UTC'), /00–59/);
});

test('V8.1.5 datetime: 无效输入拒绝，不静默归一化', () => {
  for (const bad of ['', 'not a date', '2026-12-04', '2026-12-04 10', '2026-02-30 10:30',
    '2026-13-01 10:00', '2026-00-10 10:00', '2026-12-32 10:00', '2026-12-04 25:00',
    '2026/12/04 10:00', '04-12-2026 10:00']) {
    assert.throws(() => dt.parseDateTimeText(bad, 'UTC'), Error, bad);
    assert.equal(dt.isValidDateTimeText(bad, 'UTC'), false, bad);
  }
  assert.equal(dt.isValidDateTimeText('2026-12-04 21:15', 'Europe/Athens'), true);
});

test('V8.1.5 datetime: 夏令时缺口与回拨二义时间拒绝', () => {
  assert.throws(() => dt.parseDateTimeText('2026-03-29 03:30', 'Europe/Athens'), /不存在/);
  assert.throws(() => dt.parseDateTimeText('2026-10-25 03:30', 'Europe/Athens'), /重复时段/);
  assert.equal(dt.parseDateTimeText('2026-03-29 04:30', 'Europe/Athens'), '2026-03-29T01:30:00.000Z');
});

// --- 格式化 / 分量往返 ---

test('V8.1.5 datetime: format 与 isoToZonedParts / zonedPartsToISO 往返一致', () => {
  assert.equal(dt.formatDateTimeText('2026-12-04T19:15:00.000Z', 'Europe/Athens'), '2026-12-04 21:15');
  assert.equal(dt.formatDateTimeText('', 'Europe/Athens'), '');
  assert.equal(dt.formatDateTimeText('not a date', 'Europe/Athens'), '');
  assert.deepEqual(dt.isoToZonedParts('2026-12-04T19:15:00.000Z', 'Europe/Athens'),
    { year: 2026, month: 12, day: 4, hour: 21, minute: 15 });
  assert.equal(dt.isoToZonedParts('', 'Europe/Athens'), null);
  assert.equal(
    dt.zonedPartsToISO({ year: 2026, month: 12, day: 4, hour: 21, minute: 15 }, 'Europe/Athens'),
    '2026-12-04T19:15:00.000Z');
  assert.throws(() => dt.zonedPartsToISO({ year: 2026, month: 2, day: 30, hour: 10, minute: 0 }, 'UTC'), /不存在/);
});

// --- 今天 / 明天 / 现在的相对计算 ---

test('V8.1.5 datetime: 今天/明天按传入时区的日历日计算', () => {
  const now = new Date('2026-12-04T10:30:00.000Z'); // 雅典时间 12:30
  assert.equal(dt.relativeISO('today', 'Europe/Athens', now), '2026-12-03T22:00:00.000Z');
  assert.equal(dt.relativeISO('tomorrow', 'Europe/Athens', now), '2026-12-04T22:00:00.000Z');
  assert.equal(dt.relativeISO('today', 'UTC', now), '2026-12-04T00:00:00.000Z');
  assert.equal(dt.relativeISO('tomorrow', 'UTC', now), '2026-12-05T00:00:00.000Z');
});

test('V8.1.5 datetime: 现在取当前时刻并截到分钟', () => {
  assert.equal(dt.relativeISO('now', 'UTC', new Date('2026-12-04T10:30:00.000Z')), '2026-12-04T10:30:00.000Z');
  assert.equal(dt.relativeISO('now', 'UTC', new Date('2026-12-04T10:30:45.123Z')), '2026-12-04T10:30:00.000Z');
  assert.throws(() => dt.relativeISO('yesterday', 'UTC'), /未知/);
});

// --- 时区标签透传 / 日历格 / 常量 ---

test('V8.1.5 datetime: 时区标签透传，缺省时用默认时区', () => {
  assert.equal(dt.timezoneLabel('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(dt.timezoneLabel('Europe/Athens'), 'Europe/Athens');
  assert.equal(dt.timezoneLabel(''), 'Europe/Athens');
  assert.equal(dt.timezoneLabel(undefined), 'Europe/Athens');
  assert.equal(dt.resolveTimezone('  America/New_York  '), 'America/New_York');
});

test('V8.1.5 datetime: 小时 0–23、分钟快捷格 0/5/10/15/30/45/59', () => {
  assert.deepEqual(dt.HOURS, Array.from({ length: 24 }, (_, i) => i));
  assert.deepEqual(dt.MINUTE_PRESETS, [0, 5, 10, 15, 30, 45, 59]);
  assert.deepEqual(dt.clampHourMinute(25, 70), { hour: 23, minute: 59 });
  assert.deepEqual(dt.clampHourMinute(-1, -5), { hour: 0, minute: 0 });
});

test('V8.1.5 datetime: 日历格周一开头，2026 年 12 月共 5 周 31 天', () => {
  const weeks = dt.calendarWeeks(2026, 12);
  assert.equal(weeks.length, 5);
  assert.equal(weeks.flat().length, 35);
  assert.equal(weeks.flat().filter(c => c.inMonth).length, 31);
  assert.deepEqual(weeks[0][0], { year: 2026, month: 11, day: 30, inMonth: false });
  assert.deepEqual(weeks[0][1], { year: 2026, month: 12, day: 1, inMonth: true });
  assert.deepEqual(dt.shiftMonth(2026, 12, 1), { year: 2027, month: 1 });
  assert.deepEqual(dt.shiftMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.equal(dt.daysInMonth(2026, 2), 28);
  assert.equal(dt.daysInMonth(2024, 2), 29);
});

// --- 接线：组件、导出、样式 ---

test('V8.1.5 picker: 组件 API 与约定一致，且不自己写 localStorage', () => {
  const jsx = read('src/renderer/DateTimePicker.jsx');
  assert.match(jsx, /export default function DateTimePicker/);
  assert.match(jsx, /value,\s*onChange,\s*timezone,\s*label,\s*showShortcuts\s*=\s*true,\s*allowClear\s*=\s*true/);
  assert.match(jsx, /from '\.\/datetime\.mjs'/);
  assert.match(jsx, /今天/);
  assert.match(jsx, /明天/);
  assert.match(jsx, /现在/);
  assert.match(jsx, /清除/);
  assert.match(jsx, /时区/);
  assert.match(jsx, /position:\s*fixed|fixed 定位/);
  assert.match(jsx, /YYYY-MM-DD HH:mm/);
  assert.ok(!jsx.includes('localStorage'), '组件不得自己写 localStorage');
  assert.ok(!/type\s*=\s*["']datetime-local["']/.test(jsx), '组件不得用原生 datetime-local 输入框');
});

test('V8.1.5 picker: ui.jsx 导出 DateTimePicker，样式层有 .mp-dtp- 与大号核心按钮', () => {
  const ui = read('src/renderer/ui.jsx');
  assert.match(ui, /export \{ default as DateTimePicker \} from '\.\/DateTimePicker\.jsx'/);
  const css = read('src/renderer/styles.css');
  assert.match(css, /V8\.1\.5/);
  assert.match(css, /\.mp-dtp-panel/);
  assert.match(css, /\.mp-dtp-day/);
  assert.match(css, /\.mp-dtp-selected/);
  assert.match(css, /\.mp-btn-lg/);
  // 视觉统一：蓝=核心操作、绿=已发布、橙=待发布/待核查、红=失败、灰=未安排。
  assert.match(css, /\.badge\.green/);
  assert.match(css, /\.badge\.orange/);
  assert.match(css, /\.badge\.red/);
  assert.match(css, /\.badge\.gray/);
});
