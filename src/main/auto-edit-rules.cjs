'use strict';

// V8.1.77: 自动改帖规则引擎（纯函数，主进程与渲染层共用，零外部依赖）
// 支持：
// 1. 发帖后多选时间点定时改帖（例如 1h / 3h / 6h / 12h / 24h）
// 2. 自定义表情符号表格（Emoji Pool Table），达标前每次自动加减 3–5 个表情符号
// 3. 达到用户设定阈值（默认如 10,000 观看量，也支持点赞/评论/分享）后自动追加用户提供的带链接引导语

const THRESHOLD_METRICS = Object.freeze({
  views: '观看量',
  likes: '点赞数',
  comments: '评论数',
  shares: '分享数',
});

const PROMO_POSITIONS = Object.freeze({
  append: '追加到正文末尾',
  prepend: '放到正文开头',
  replace: '替换整条正文',
});

const PRESET_OFFSETS_MINUTES = Object.freeze([
  30, 60, 120, 180, 360, 720, 1440, 2880, 4320,
]);

const DEFAULT_EMOJI_TABLE = Object.freeze([
  { id: 'em_1', emoji: '✨', label: '闪耀吸睛', enabled: true },
  { id: 'em_2', emoji: '🔥', label: '热门引流', enabled: true },
  { id: 'em_3', emoji: '❤️', label: '红心共鸣', enabled: true },
  { id: 'em_4', emoji: '🙏', label: '感恩祈福', enabled: true },
  { id: 'em_5', emoji: '🌟', label: '精选推荐', enabled: true },
  { id: 'em_6', emoji: '💫', label: '流星亮点', enabled: true },
  { id: 'em_7', emoji: '🙌', label: '欢呼互动', enabled: true },
  { id: 'em_8', emoji: '💐', label: '祝福花束', enabled: true },
  { id: 'em_9', emoji: '🌈', label: '希望彩虹', enabled: true },
  { id: 'em_10', emoji: '🕊️', label: '和平白鸽', enabled: true },
  { id: 'em_11', emoji: '👏', label: '鼓掌认可', enabled: true },
  { id: 'em_12', emoji: '💖', label: '闪亮爱心', enabled: true },
  { id: 'em_13', emoji: '🎯', label: '精准焦点', enabled: true },
  { id: 'em_14', emoji: '⚡', label: '速看提示', enabled: true },
  { id: 'em_15', emoji: '👍', label: '好评点赞', enabled: true },
  { id: 'em_16', emoji: '🎉', label: '庆祝氛围', enabled: true },
  { id: 'em_17', emoji: '💪', label: '加油鼓励', enabled: true },
  { id: 'em_18', emoji: '💎', label: '干货精品', enabled: true },
]);

function splitGraphemes(str) {
  const s = String(str || '');
  if (!s) return [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return [...seg.segment(s)].map(x => x.segment);
  }
  return Array.from(s);
}

// 从用户输入/粘贴的一段文本或表格行里拆出独立表情符号，保留复合 emoji（如 🕊️ / ❤️ / 👨‍👩‍👧）
function parseEmojiPaste(input) {
  const raw = String(input || '').trim();
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const part of raw.split(/[\r\n,，;；\t ]+/)) {
    const tok = part.trim();
    if (!tok) continue;
    for (const g of splitGraphemes(tok)) {
      const clean = g.trim();
      if (!clean) continue;
      // 排除纯 ASCII 字母数字与普通标点（允许带 Emoji 特征或非 ASCII 符号）
      if (/^[\x20-\x7e]+$/.test(clean)) continue;
      if (seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeEmojiRow(row, index = 0) {
  if (typeof row === 'string') {
    const emoji = row.trim().slice(0, 16);
    if (!emoji) return null;
    return { id: `em_${index + 1}`, emoji, label: '', enabled: true };
  }
  if (!row || typeof row !== 'object') return null;
  const emoji = String(row.emoji || '').trim().slice(0, 16);
  if (!emoji) return null;
  return {
    id: String(row.id || `em_${index + 1}`).trim().slice(0, 64),
    emoji,
    label: String(row.label || '').trim().slice(0, 40),
    enabled: row.enabled !== false,
  };
}

function normalizeOffsetsMinutes(raw) {
  const arr = Array.isArray(raw) ? raw : [];
  const nums = [];
  for (const item of arr) {
    const n = Math.round(Number(item));
    if (!Number.isFinite(n) || n < 1 || n > 43200) continue; // 1 分钟 ~ 30 天
    nums.push(n);
  }
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  return unique.length ? unique.slice(0, 24) : [60, 180, 360];
}

function defaultAutoEditConfig() {
  return {
    enabled: false,
    applyToPages: [],
    applyToTargets: 'all', // 'all' | 'page_only' | 'group_only'
    offsetsMinutes: [60, 180, 360, 720],
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '',
    promoCtaPosition: 'append',
    stopAfterThreshold: true,
    emojiMinCount: 3,
    emojiMaxCount: 5,
    emojiTable: DEFAULT_EMOJI_TABLE.map(x => ({ ...x })),
  };
}

function normalizeAutoEditConfig(raw = {}) {
  const base = defaultAutoEditConfig();
  if (!raw || typeof raw !== 'object') return base;
  const metric = Object.hasOwn(THRESHOLD_METRICS, raw.thresholdMetric) ? raw.thresholdMetric : base.thresholdMetric;
  const position = Object.hasOwn(PROMO_POSITIONS, raw.promoCtaPosition) ? raw.promoCtaPosition : base.promoCtaPosition;
  const rawThreshold = Number(raw.thresholdValue);
  const thresholdValue = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? Math.min(1e9, Math.round(rawThreshold)) : base.thresholdValue;
  const rawMin = Number(raw.emojiMinCount);
  const rawMax = Number(raw.emojiMaxCount);
  let emojiMinCount = Number.isFinite(rawMin) ? Math.min(15, Math.max(1, Math.round(rawMin))) : base.emojiMinCount;
  let emojiMaxCount = Number.isFinite(rawMax) ? Math.min(15, Math.max(1, Math.round(rawMax))) : base.emojiMaxCount;
  if (emojiMaxCount < emojiMinCount) [emojiMinCount, emojiMaxCount] = [emojiMaxCount, emojiMinCount];

  let emojiTable = base.emojiTable;
  if (Array.isArray(raw.emojiTable)) {
    const seen = new Set();
    const cleaned = [];
    raw.emojiTable.forEach((item, idx) => {
      const norm = normalizeEmojiRow(item, idx);
      if (!norm || seen.has(norm.emoji)) return;
      seen.add(norm.emoji);
      cleaned.push(norm);
    });
    emojiTable = cleaned.length ? cleaned.slice(0, 200) : base.emojiTable;
  }

  const applyToPages = Array.isArray(raw.applyToPages)
    ? [...new Set(raw.applyToPages.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 500)
    : [];
  const applyToTargets = ['all', 'page_only', 'group_only'].includes(raw.applyToTargets) ? raw.applyToTargets : 'all';

  return {
    enabled: raw.enabled === true,
    applyToPages,
    applyToTargets,
    offsetsMinutes: normalizeOffsetsMinutes(raw.offsetsMinutes),
    thresholdMetric: metric,
    thresholdValue,
    promoCtaText: String(raw.promoCtaText || '').slice(0, 4000),
    promoCtaPosition: position,
    stopAfterThreshold: raw.stopAfterThreshold !== false,
    emojiMinCount,
    emojiMaxCount,
    emojiTable,
  };
}

function formatOffsetLabel(minutes) {
  const m = Math.round(Number(minutes) || 0);
  if (m <= 0) return '立即';
  if (m < 60) return `${m} 分钟后`;
  if (m % 1440 === 0) return `${m / 1440} 天后`;
  if (m % 60 === 0) return `${m / 60} 小时后`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return `${h} 小时 ${rem} 分钟后`;
}

function ruleMatchesRecord(config, record) {
  if (!config || !config.enabled || !record) return false;
  if (Array.isArray(config.applyToPages) && config.applyToPages.length > 0) {
    if (!config.applyToPages.includes(String(record.page || ''))) return false;
  }
  const isPageHome = !record.target || record.target === '@page';
  if (config.applyToTargets === 'page_only' && !isPageHome) return false;
  if (config.applyToTargets === 'group_only' && isPageHome) return false;
  return true;
}

// 解析当前正文尾部的表情符号串（仅提取属于表情表中的表情），避免破坏原正文。
function extractTrailingPoolEmojis(currentCaption, baseCaption, poolEmojis) {
  const cur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const base = String(baseCaption || '').replace(/\r\n/g, '\n').trim();
  const poolSet = new Set(poolEmojis);
  if (!cur) return { core: base, tail: [] };

  // 如果当前文案以 base 开头，直接分离后面附加的部分
  if (base && cur.startsWith(base)) {
    const suffix = cur.slice(base.length).trim();
    const gs = splitGraphemes(suffix).filter(g => g.trim());
    if (gs.length && gs.every(g => poolSet.has(g))) {
      return { core: base, tail: gs };
    }
  }

  // 通用分离：从末尾扫描连续属于表情池的表情符号
  const gs = splitGraphemes(cur);
  let i = gs.length - 1;
  const tailRev = [];
  while (i >= 0) {
    const g = gs[i];
    if (!g.trim()) { i--; continue; }
    if (poolSet.has(g)) { tailRev.push(g); i--; continue; }
    break;
  }
  if (!tailRev.length) return { core: cur, tail: [] };
  const core = gs.slice(0, i + 1).join('').trimEnd();
  return { core: core || base, tail: tailRev.reverse() };
}

function pickRandomDistinct(pool, count, avoid = new Set(), rng = Math.random) {
  const preferred = pool.filter(e => !avoid.has(e));
  const result = [];
  const takeFrom = src => {
    const copy = src.slice();
    while (copy.length && result.length < count) {
      const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * copy.length);
      result.push(copy.splice(idx, 1)[0]);
    }
  };
  takeFrom(preferred);
  if (result.length < count) takeFrom(pool.filter(e => !result.includes(e)));
  // 如果表情池本身个数少于 count，允许重复补足
  while (result.length < count && pool.length) {
    const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * pool.length);
    result.push(pool[idx]);
  }
  return result;
}

// 达标前：在原正文基础上自动「加或减」minCount~maxCount（默认 3~5）个表情符号
function buildEmojiAdjustedCaption({
  baseCaption = '',
  currentCaption = '',
  emojiTable = DEFAULT_EMOJI_TABLE,
  minCount = 3,
  maxCount = 5,
  rng = Math.random,
} = {}) {
  const enabledPool = (Array.isArray(emojiTable) ? emojiTable : DEFAULT_EMOJI_TABLE)
    .filter(x => x && x.enabled !== false && String(x.emoji || '').trim())
    .map(x => String(x.emoji).trim());
  const pool = enabledPool.length ? enabledPool : DEFAULT_EMOJI_TABLE.map(x => x.emoji);

  const lo = Math.max(1, Math.min(15, Math.round(Number(minCount) || 3)));
  const hi = Math.max(lo, Math.min(15, Math.round(Number(maxCount) || 5)));
  const stepCount = lo + Math.floor(Math.max(0, Math.min(0.999999, rng())) * (hi - lo + 1));

  const cleanBase = String(baseCaption || '').replace(/\r\n/g, '\n').trim();
  const cleanCur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const { core, tail } = extractTrailingPoolEmojis(cleanCur || cleanBase, cleanBase, pool);

  // 决定加还是减：
  // - 当前尾部表情不足 lo（或为 0）时：加 3~5 个
  // - 当前尾部表情已达到 hi + 2（>=7）时：减 3~5 个（防止无限堆叠）
  // - 中间态：50% 加 3~5 个，50% 减 3~5 个（若减完为空且正文也为空，则改为重新抽一组 3~5 个）
  let direction = 'add';
  const canRemove = tail.length >= lo && (core.length > 0 || tail.length > lo);
  if (tail.length >= hi + 2 && canRemove) direction = 'remove';
  else if (canRemove && rng() < 0.5) direction = 'remove';

  let nextTail = [];
  let deltaCount = stepCount;
  let changedEmojis = [];

  if (direction === 'remove') {
    const maxRemovable = core.length > 0 ? tail.length : Math.max(1, tail.length - 1);
    const actualRemove = Math.min(stepCount, maxRemovable);
    deltaCount = actualRemove;
    changedEmojis = tail.slice(tail.length - actualRemove);
    nextTail = tail.slice(0, tail.length - actualRemove);
  } else {
    const added = pickRandomDistinct(pool, stepCount, new Set(tail), rng);
    deltaCount = added.length;
    changedEmojis = added;
    nextTail = [...tail, ...added];
  }

  const tailStr = nextTail.join('');
  const joiner = core && tailStr ? (core.includes('\n') ? '\n' : ' ') : '';
  let nextCaption = (core + joiner + tailStr).trim();

  // 兜底：若恰好与当前文案相同，强制换一组新的表情
  if (!nextCaption || nextCaption === cleanCur) {
    const fresh = pickRandomDistinct(pool, stepCount, new Set(tail), rng);
    direction = 'add';
    deltaCount = fresh.length;
    changedEmojis = fresh;
    nextTail = fresh;
    const j2 = core ? (core.includes('\n') ? '\n' : ' ') : '';
    nextCaption = (core + j2 + fresh.join('')).trim();
  }

  return {
    nextCaption,
    direction,
    deltaCount,
    emojiDelta: direction === 'add' ? deltaCount : -deltaCount,
    changedEmojis,
    activeEmojis: nextTail,
    summary: direction === 'add'
      ? `增加 ${deltaCount} 个表情（${changedEmojis.join('')}）`
      : `减少 ${deltaCount} 个表情（移除 ${changedEmojis.join('')}）`,
  };
}

// 达标后：把用户提供的带链接引导语加到帖文文案里（不重复叠加）
function buildThresholdPromoCaption({
  baseCaption = '',
  currentCaption = '',
  promoCtaText = '',
  position = 'append',
  emojiTable = DEFAULT_EMOJI_TABLE,
} = {}) {
  const cta = String(promoCtaText || '').replace(/\r\n/g, '\n').trim();
  const cleanCur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const cleanBase = String(baseCaption || '').replace(/\r\n/g, '\n').trim();
  if (!cta) return { nextCaption: cleanCur || cleanBase, alreadyHasCta: false };
  if (cleanCur.includes(cta)) {
    return { nextCaption: cleanCur, alreadyHasCta: true };
  }
  const pool = (Array.isArray(emojiTable) ? emojiTable : DEFAULT_EMOJI_TABLE).map(x => String(x?.emoji || '').trim()).filter(Boolean);
  const { core } = extractTrailingPoolEmojis(cleanCur || cleanBase, cleanBase, pool);
  const body = (core || cleanBase).trim();

  if (position === 'replace' || !body) {
    return { nextCaption: cta, alreadyHasCta: false };
  }
  if (position === 'prepend') {
    return { nextCaption: `${cta}\n\n${body}`, alreadyHasCta: false };
  }
  return { nextCaption: `${body}\n\n${cta}`, alreadyHasCta: false };
}

function metricNum(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

// 自动改帖实时决策：根据现场采集到的观看量/点赞/评论/分享，决定「加减 3-5 表情」还是「达标加带链接引导语」
function evaluateAutoEditDecision({
  rule = {},
  liveMetrics = null,
  baseCaption = '',
  currentCaption = '',
  rng = Math.random,
} = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  const metricKey = cfg.thresholdMetric;
  const metricLabel = THRESHOLD_METRICS[metricKey] || metricKey;
  const thresholdValue = cfg.thresholdValue;
  const liveVal = metricNum(liveMetrics?.[metricKey]);
  const hasPromo = Boolean(cfg.promoCtaText.trim());
  const reached = Boolean(hasPromo && thresholdValue > 0 && liveVal != null && liveVal >= thresholdValue);

  if (reached) {
    const promo = buildThresholdPromoCaption({
      baseCaption,
      currentCaption,
      promoCtaText: cfg.promoCtaText,
      position: cfg.promoCtaPosition,
      emojiTable: cfg.emojiTable,
    });
    return {
      action: 'promo_cta',
      reachedThreshold: true,
      metricKey,
      metricLabel,
      metricValue: liveVal,
      thresholdValue,
      emojiDelta: 0,
      nextCaption: promo.nextCaption,
      alreadyHasCta: promo.alreadyHasCta,
      stopRemaining: cfg.stopAfterThreshold !== false,
      summary: promo.alreadyHasCta
        ? `已达标（${metricLabel} ${liveVal.toLocaleString('en-US')} ≥ ${thresholdValue.toLocaleString('en-US')}），文案已含引导语`
        : `已达标（${metricLabel} ${liveVal.toLocaleString('en-US')} ≥ ${thresholdValue.toLocaleString('en-US')}），自动添加带链接引导语`,
    };
  }

  const adj = buildEmojiAdjustedCaption({
    baseCaption,
    currentCaption,
    emojiTable: cfg.emojiTable,
    minCount: cfg.emojiMinCount,
    maxCount: cfg.emojiMaxCount,
    rng,
  });
  const valText = liveVal != null ? `${liveVal.toLocaleString('en-US')} / ${thresholdValue.toLocaleString('en-US')}` : `暂未读到 / 目标 ${thresholdValue.toLocaleString('en-US')}`;
  return {
    action: 'emoji_adjust',
    reachedThreshold: false,
    metricKey,
    metricLabel,
    metricValue: liveVal,
    thresholdValue,
    emojiDelta: adj.emojiDelta,
    changedEmojis: adj.changedEmojis,
    nextCaption: adj.nextCaption,
    stopRemaining: false,
    summary: `未达标（${metricLabel} ${valText}），${adj.summary}`,
  };
}

// 供前端预览：模拟多轮表情加减 + 最后一轮达标挂链接的效果
function previewAutoEditSequence({ rule = {}, sampleCaption = '愿今天的祝福带给你平安与好运', rounds = 3 } = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  let cur = String(sampleCaption || '').trim();
  const base = cur;
  const steps = [];
  const count = Math.max(1, Math.min(6, Math.round(Number(rounds) || 3)));
  for (let i = 0; i < count; i++) {
    const res = evaluateAutoEditDecision({
      rule: cfg,
      liveMetrics: { [cfg.thresholdMetric]: Math.max(0, Math.round(cfg.thresholdValue * ((i + 1) / (count + 2)))) },
      baseCaption: base,
      currentCaption: cur,
    });
    steps.push({ round: i + 1, ...res });
    cur = res.nextCaption;
  }
  if (cfg.promoCtaText.trim()) {
    const hit = evaluateAutoEditDecision({
      rule: cfg,
      liveMetrics: { [cfg.thresholdMetric]: Math.max(cfg.thresholdValue, 1) },
      baseCaption: base,
      currentCaption: cur,
    });
    steps.push({ round: count + 1, isThresholdDemo: true, ...hit });
  }
  return steps;
}

module.exports = {
  THRESHOLD_METRICS,
  PROMO_POSITIONS,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  splitGraphemes,
  parseEmojiPaste,
  normalizeEmojiRow,
  normalizeOffsetsMinutes,
  defaultAutoEditConfig,
  normalizeAutoEditConfig,
  formatOffsetLabel,
  ruleMatchesRecord,
  buildEmojiAdjustedCaption,
  buildThresholdPromoCaption,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
};
