'use strict';
// V8.1.11 C1 路: 小组人数解析 (P2-2/P2-3 数据层)。
// 零依赖纯函数, 主进程 (domain.cjs) 与渲染进程
// (src/renderer/member-count.mjs re-export) 共用同一份逻辑,
// 两端绝不各写一份。未记录人数一律返回 null, 绝不默认为 0;
// 界面层 (C2 路) 按 null 显示“未知”。

const MEMBER_COUNT_UNKNOWN_LABEL = '未知';

// 全角数字 -> 半角 (导入表里偶有全角输入)。
function toHalfWidth(value) {
  return String(value).replace(/[０-９．，]/g, ch => {
    if (ch === '．') return '.';
    if (ch === '，') return ',';
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  });
}

// 解析小组人数。接受:
//   数字 6898 / '6898' / '6,898' / '6,898 人' / '6.9k' / '6.9K'
//   '1.2万' / '1.2M' / '约 6,898 人' / '6898 members'
// 返回 >= 0 的整数; 空值 / 无法解析 / 负数一律返回 null
// (未知, 不是 0)。小数缩写按四舍五入取整 (6.9k -> 6900)。
function parseMemberCount(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.trunc(value);
  }
  if (typeof value !== 'string') return null;
  let s = toHalfWidth(value).trim();
  if (!s) return null;
  // 去掉常见前缀与后缀, 只留数字部分与单位。
  s = s.replace(/^(约|大约|大概|about|around|approx\.?)\s*/i, '');
  s = s.replace(/\s*(人|位|名|members?|users?|followers?|人數|人数)\s*$/i, '');
  s = s.replace(/[\s,，_]+/g, '');
  if (!s) return null;
  // 单位后缀: k/K = 千, 万 = 万, M/m = 百万。数字可带一位以上小数。
  const m = s.match(/^(\d+(?:\.\d+)?)([kKmM万]?)$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = m[2];
  const mult = unit === '万' ? 10000 : (unit === 'k' || unit === 'K') ? 1000 : (unit === 'm' || unit === 'M') ? 1000000 : 1;
  const out = Math.round(num * mult);
  return Number.isSafeInteger(out) && out >= 0 ? out : null;
}

function isKnownMemberCount(value) {
  return parseMemberCount(value) != null;
}

// 显示用: 有数显示千位分隔 (6,898), 未知显示“未知”。
function formatMemberCount(value) {
  const n = parseMemberCount(value);
  if (n == null) return MEMBER_COUNT_UNKNOWN_LABEL;
  return n.toLocaleString('en-US');
}

module.exports = {parseMemberCount, formatMemberCount, isKnownMemberCount, MEMBER_COUNT_UNKNOWN_LABEL};
