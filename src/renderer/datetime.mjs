// V8.1.5: DateTimePicker 的纯逻辑（可单测，不依赖 React / DOM）。
// 时间约定（与 time.mjs / 现有 job.time 一致）：
// - value / onChange 用 UTC ISO 字符串，例如 '2026-12-04T19:15:00.000Z'。
// - 显示与解析一律按传入的 timezone 做：zonedInput 把 UTC ISO 转成该时区
//   的本地 'YYYY-MM-DDTHH:mm'，zonedISO 把该时区本地时间转回 UTC ISO。
// - 文本输入格式为 'YYYY-MM-DD HH:mm'（24 小时制），也接受 'T' 分隔。
// - 组件本身是受控组件：值由调用方存在 state/settings 里持久化，
//   这里不读写浏览器本地存储。
import { zonedISO, zonedInput } from './time.mjs';

export const DEFAULT_TIMEZONE = 'Europe/Athens';
export const HOURS = Array.from({ length: 24 }, (_, i) => i);
export const MINUTE_PRESETS = [0, 5, 10, 15, 30, 45, 59];

export function resolveTimezone(timezone) {
  return typeof timezone === 'string' && timezone.trim() ? timezone.trim() : DEFAULT_TIMEZONE;
}

// 时区标签直接透传调用方传入的值（缺省时用默认时区），不在这里改写或猜测。
export function timezoneLabel(timezone) {
  return resolveTimezone(timezone);
}

const pad2 = n => String(n).padStart(2, '0');

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function shiftMonth(year, month, delta) {
  const total = (year * 12 + (month - 1)) + delta;
  return { year: Math.floor(total / 12), month: (total % 12) + 1 };
}

export function clampHourMinute(hour, minute) {
  const h = Number.isFinite(Number(hour)) ? Math.min(23, Math.max(0, Math.trunc(Number(hour)))) : 0;
  const m = Number.isFinite(Number(minute)) ? Math.min(59, Math.max(0, Math.trunc(Number(minute)))) : 0;
  return { hour: h, minute: m };
}

// 'YYYY-MM-DD HH:mm'（24 小时制）-> UTC ISO 字符串。
// 无效输入（不存在的日期、24:00、25:00、60 分、缺时间、夏令时缺口/
// 回拨二义时间）一律抛错，由调用方显示错误，绝不静默归一化。
export function parseDateTimeText(text, timezone) {
  const zone = resolveTimezone(timezone);
  const raw = String(text || '').trim();
  const m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})$/);
  if (!m) throw new Error('请输入 YYYY-MM-DD HH:mm 格式的日期和时间。');
  const [, y, mo, d, h, mi] = m.map(Number);
  if (mo < 1 || mo > 12) throw new Error('月份应在 1–12 之间。');
  if (d < 1 || d > daysInMonth(y, mo)) throw new Error('该日期不存在，请检查年、月、日。');
  if (h < 0 || h > 23) throw new Error('小时应在 00–23 之间（24 小时制）。');
  if (mi < 0 || mi > 59) throw new Error('分钟应在 00–59 之间。');
  return zonedISO(`${y}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}`, zone);
}

export function isValidDateTimeText(text, timezone) {
  try { parseDateTimeText(text, timezone); return true; } catch { return false; }
}

// UTC ISO -> 该时区的 'YYYY-MM-DD HH:mm'；空值或非法 ISO 返回 ''。
export function formatDateTimeText(iso, timezone) {
  if (!iso) return '';
  const local = zonedInput(iso, resolveTimezone(timezone));
  return local ? local.replace('T', ' ') : '';
}

// UTC ISO -> 该时区的年月日时分；空值或非法 ISO 返回 null。
export function isoToZonedParts(iso, timezone) {
  if (!iso) return null;
  const local = zonedInput(iso, resolveTimezone(timezone));
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return null;
  const [year, month, day, hour, minute] = local.split(/[-T:]/).map(Number);
  return { year, month, day, hour, minute };
}

// 该时区的年月日时分 -> UTC ISO；非法值抛错（与 parseDateTimeText 同规则）。
export function zonedPartsToISO(parts, timezone) {
  const { year, month, day, hour, minute } = parts || {};
  if (![year, month, day, hour, minute].every(v => Number.isInteger(v))) {
    throw new Error('请输入完整的日期和时间。');
  }
  if (month < 1 || month > 12) throw new Error('月份应在 1–12 之间。');
  if (day < 1 || day > daysInMonth(year, month)) throw new Error('该日期不存在，请检查年、月、日。');
  if (hour < 0 || hour > 23) throw new Error('小时应在 00–23 之间（24 小时制）。');
  if (minute < 0 || minute > 59) throw new Error('分钟应在 00–59 之间。');
  return zonedISO(
    `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`,
    resolveTimezone(timezone),
  );
}

// 日历格：周一为一周的第一天。返回若干周，每周 7 格，
// 每格 {year, month, day, inMonth}，含前后月的补位格。
export function calendarWeeks(year, month) {
  const firstWeekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7; // Mon=0..Sun=6
  const total = daysInMonth(year, month);
  const cells = [];
  for (let i = 0; i < firstWeekday; i++) {
    const prev = shiftMonth(year, month, -1);
    cells.push({ year: prev.year, month: prev.month, day: daysInMonth(prev.year, prev.month) - firstWeekday + 1 + i, inMonth: false });
  }
  for (let d = 1; d <= total; d++) cells.push({ year, month, day: d, inMonth: true });
  while (cells.length % 7 !== 0) {
    const next = shiftMonth(year, month, 1);
    cells.push({ year: next.year, month: next.month, day: cells.length - firstWeekday - total + 1, inMonth: false });
  }
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

// 相对时间（按传入时区的日历日计算，now 可注入以便测试）：
// - 'today'：今天 00:00；'tomorrow'：明天 00:00；'now'：当前时刻（截到分钟）。
export function relativeISO(kind, timezone, now = new Date()) {
  const zone = resolveTimezone(timezone);
  const current = now instanceof Date ? now : new Date(now);
  if (kind === 'now') {
    const t = new Date(current.getTime());
    t.setSeconds(0, 0);
    if (!Number.isFinite(t.getTime())) throw new Error('当前时间无效。');
    return t.toISOString();
  }
  if (kind !== 'today' && kind !== 'tomorrow') throw new Error('未知的相对时间类型。');
  const parts = isoToZonedParts(current.toISOString(), zone);
  if (!parts) throw new Error('当前时间无效。');
  const base = Date.UTC(parts.year, parts.month - 1, parts.day) + (kind === 'tomorrow' ? 86400000 : 0);
  const d = new Date(base);
  return zonedPartsToISO(
    { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: 0, minute: 0 },
    zone,
  );
}
