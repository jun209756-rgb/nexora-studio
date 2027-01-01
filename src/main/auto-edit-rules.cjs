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

const ROUTE_PACES = Object.freeze({
  balanced: { label: '先快后慢（推荐：前期密集、后期拉长）', firstMin: 15, exponent: 2.2, defaultTotalHours: 24, mode: 'front_fast' },
  random: { label: '完全随机（跨度内无规律分布）', firstMin: 10, exponent: 1.0, defaultTotalHours: 24, mode: 'random' },
  even: { label: '均匀分布（稳定间隔 + 自然微抖动）', firstMin: 15, exponent: 1.0, defaultTotalHours: 24, mode: 'even' },
  back_fast: { label: '先慢后快（前期静养、尾段加密冲刺）', firstMin: 20, exponent: 0.55, defaultTotalHours: 24, mode: 'back_fast' },
  wave: { label: '波浪节奏（疏密交替、仿真实人工）', firstMin: 12, exponent: 1.35, defaultTotalHours: 24, mode: 'wave' },
  aggressive: { label: '极速先快后慢（前期更密）', firstMin: 10, exponent: 2.6, defaultTotalHours: 18, mode: 'front_fast' },
  gentle: { label: '温和长尾（跨度更松）', firstMin: 30, exponent: 2.0, defaultTotalHours: 48, mode: 'front_fast' },
});

const CAPTION_STRATEGIES = Object.freeze({
  smart: '智能组合（无正文→文案+表情；已有正文→保留正文并追加/微调表情）',
  emoji_only: '仅加减表情符号（不替换正文）',
  combo_always: '完整改帖（使用软件文案+表情随机组合）',
  rotate_combo: '每轮换新文案+表情组合（已有正文时仍优先保留原正文）',
});

// V8.1.97: 单条帖文（含合成图/本地上传帖文）独立自动改帖策略：
//   null             -> 未单独指定，跟随全局自动改帖配置；
//   { enabled:false } -> 本帖明确不自动改帖（即使全局自动改帖开启也跳过）；
//   { enabled:true, mode:'emoji_only'|'full', rounds:1..60 } -> 发布后按此模式与次数自动改帖。
function normalizePostAutoEditPolicy(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'object') return null;
  if (raw.enabled === false) return { enabled: false };
  if (raw.enabled === true) {
    const mode = (raw.mode === 'full' || raw.mode === 'combo_always') ? 'full' : 'emoji_only';
    const r = Math.round(Number(raw.rounds));
    const rounds = Number.isFinite(r) && r >= 1 ? Math.min(60, r) : 10;
    return { enabled: true, mode, rounds };
  }
  return null;
}

const PRESET_OFFSETS_MINUTES = Object.freeze([
  15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320,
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

function normalizeCaptionRow(row, index = 0) {
  if (typeof row === 'string') {
    const text = row.replace(/\r\n/g, '\n').trim().slice(0, 2000);
    if (!text) return null;
    return { id: `cap_${index + 1}`, text, zh: '', label: '', enabled: true };
  }
  if (!row || typeof row !== 'object') return null;
  const text = String(row.text ?? row.caption ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  if (!text) return null;
  const zh = String(row.zh ?? row.translation ?? row.cn ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  return {
    id: String(row.id || `cap_${index + 1}`).trim().slice(0, 64),
    text,
    zh,
    label: String(row.label || '').trim().slice(0, 40),
    enabled: row.enabled !== false,
  };
}

// 批量解析用户粘贴的多条改帖文案（每行一条，支持「外文 || 中文对照」或 Tab 两列粘贴，自动去重）
function parseCaptionEntries(input) {
  const raw = String(input || '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let text = trimmed;
    let zh = '';
    if (trimmed.includes('||')) {
      const idx = trimmed.indexOf('||');
      text = trimmed.slice(0, idx).trim();
      zh = trimmed.slice(idx + 2).trim();
    } else if (trimmed.includes('\t')) {
      const idx = trimmed.indexOf('\t');
      text = trimmed.slice(0, idx).trim();
      zh = trimmed.slice(idx + 1).trim();
    }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push({ text: text.slice(0, 2000), zh: zh.slice(0, 2000) });
  }
  return out;
}

// 批量解析用户粘贴的多条改帖文案（每行一条，自动去重；兼容纯字符串调用）
function parseCaptionLines(input) {
  return parseCaptionEntries(input).map(item => item.text);
}

// 先密后疏（指数衰减）随机改帖路线生成器：
// 一开始改帖更频繁，随后间隔逐步拉长，并附带轻微自然抖动避免机械规律。
// V8.1.81: 支持 1~60 次路线，并严格保证生成次数与所选次数一致（不因去重丢轮次）。
function generateFrontLoadedRoute({
  rounds = 10,
  pace = 'balanced',
  totalMinutes = null,
  totalHours = null,
  jitter = true,
  rng = Math.random,
} = {}) {
  const r = resolveRng(rng);
  const count = Math.max(1, Math.min(60, Math.round(Number(rounds) || 10)));
  const preset = ROUTE_PACES[pace] || ROUTE_PACES.balanced;
  const mode = preset.mode || 'front_fast';
  const minsRaw = Number(totalMinutes);
  const hoursRaw = Number(totalHours);
  const requestedMin = Number.isFinite(minsRaw) && minsRaw >= 5
    ? Math.min(43200, Math.max(5, Math.round(minsRaw)))
    : (Number.isFinite(hoursRaw) && hoursRaw >= 0.1
      ? Math.min(43200, Math.max(5, Math.round(hoursRaw * 60)))
      : Math.round(preset.defaultTotalHours * 60));
  const avgStep = Math.floor(requestedMin / Math.max(1, count));
  const defaultMinStep = count >= 30 ? 5 : (count >= 15 ? 8 : 10);
  const minStep = Math.max(1, Math.min(defaultMinStep, Math.floor(avgStep * 0.65) || 1));
  const firstMin = Math.max(1, Math.min(preset.firstMin, Math.max(minStep, Math.floor(requestedMin / Math.max(2, count * 1.6)))));
  const totalMin = Math.min(43200, Math.max(requestedMin, firstMin + (count - 1) * minStep));
  if (count === 1) {
    const j = jitter ? Math.round((r() * 0.3 - 0.15) * firstMin) : 0;
    return [Math.max(1, Math.min(43200, firstMin + j))];
  }

  // 模式 1：完全随机（在 [firstMin, totalMin] 之间无规律采样再排序）
  if (mode === 'random') {
    const span = Math.max(count, totalMin - firstMin);
    const picked = new Set();
    let guard = 0;
    while (picked.size < count && guard < count * 40) {
      guard++;
      const v = firstMin + Math.floor(Math.max(0, Math.min(0.999999, r())) * (span + 1));
      picked.add(Math.max(1, Math.min(43200, v)));
    }
    const sorted = [...picked].sort((a, b) => a - b);
    // 保证相邻步长至少 minStep，且长度严格等于 count
    const out = [sorted[0] || firstMin];
    for (let i = 1; i < count; i++) {
      const remaining = count - 1 - i;
      const maxAllowed = 43200 - remaining;
      const base = sorted[i] != null ? sorted[i] : out[i - 1] + minStep;
      const floorVal = out[i - 1] + Math.max(1, Math.min(minStep, maxAllowed - out[i - 1]));
      out.push(Math.min(maxAllowed, Math.max(base, floorVal)));
    }
    return out;
  }

  const raw = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    let curvedT = t;
    if (mode === 'front_fast') {
      curvedT = Math.pow(t, preset.exponent);
    } else if (mode === 'even') {
      curvedT = t;
    } else if (mode === 'back_fast') {
      // 前慢后快（1 - (1-t)^2.1）
      curvedT = 1 - Math.pow(1 - t, 2.1);
    } else if (mode === 'wave') {
      // 波浪节奏：主趋势 + 正弦疏密波动
      curvedT = Math.max(0, Math.min(1, t + 0.09 * Math.sin(t * Math.PI * 3.5)));
    }
    const ideal = firstMin + (totalMin - firstMin) * curvedT;
    const jitterFactor = jitter && i > 0 && i < count - 1 ? (1 + (r() * 0.32 - 0.16)) : 1;
    let m = Math.round(ideal * jitterFactor);
    if (m >= 180 && count <= 20 && mode !== 'wave') m = Math.round(m / 5) * 5;
    raw.push(Math.max(1, Math.min(43200, m)));
  }
  raw.sort((a, b) => a - b);

  // 严格保证递增且精准保留 count 个唯一时间点
  const out = [raw[0]];
  for (let i = 1; i < count; i++) {
    const remainingSlots = count - 1 - i;
    const maxAllowed = 43200 - remainingSlots;
    const prev = out[i - 1];
    const desiredStep = mode === 'front_fast'
      ? (i === 1 ? minStep : Math.max(minStep, Math.min(Math.round((out[i - 1] - (out[i - 2] ?? 0)) * 0.85), Math.floor((maxAllowed - prev) / Math.max(1, remainingSlots + 1)))))
      : minStep;
    const floorVal = prev + Math.max(1, Math.min(desiredStep, maxAllowed - prev));
    const val = Math.min(maxAllowed, Math.max(raw[i], floorVal));
    out.push(val);
  }
  return out;
}

function normalizeCustomRouteSteps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const off = Math.round(Number(item.offsetMinutes));
    if (!Number.isFinite(off) || off < 1 || off > 43200) continue;
    out.push({
      offsetMinutes: off,
      caption: String(item.caption || '').replace(/\r\n/g, '\n').slice(0, 4000),
      locked: item.locked === true || Boolean(String(item.caption || '').trim()),
    });
  }
  return out.sort((a, b) => a.offsetMinutes - b.offsetMinutes).slice(0, 60);
}

// V8.1.83: 为单条帖文生成实际排程步骤：
// - 若用户在「改帖路线预览」里手动编辑/锁定了步骤，严格按用户编辑后的路线与文案执行；
// - 否则若开启「每条帖文独立随机浮动次数与时间」，每条帖文独立上下浮动次数（默认 ±20%）并重新随机生成时间点，彻底避免所有帖文同规律！
function buildRouteStepsForPost(rule = {}, { rng = Math.random, honorPerPostRandomize = true } = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  const custom = Array.isArray(cfg.customRouteSteps) ? cfg.customRouteSteps : [];
  if (custom.length > 0 && custom.some(s => s.locked)) {
    return custom.map(s => ({
      offsetMinutes: s.offsetMinutes,
      caption: s.locked && s.caption.trim() ? s.caption : '',
      locked: s.locked === true,
    }));
  }
  if (!honorPerPostRandomize || cfg.perPostRandomize !== true) {
    return cfg.offsetsMinutes.map(m => ({ offsetMinutes: m, caption: '', locked: false }));
  }
  const r = resolveRng(rng);
  const baseRounds = Math.max(1, Math.min(60, cfg.routeRounds || cfg.offsetsMinutes.length || 6));
  const jitterPct = Math.max(0, Math.min(50, Number(cfg.roundsJitterPct) || 20)) / 100;
  const maxDelta = baseRounds >= 3 ? Math.max(1, Math.round(baseRounds * jitterPct)) : 0;
  const delta = maxDelta > 0 ? Math.round((r() * 2 - 1) * maxDelta) : 0;
  const variedRounds = Math.max(1, Math.min(60, baseRounds + delta));
  const baseSpan = Math.max(5, Number(cfg.routeTotalMinutes) || (cfg.routeTotalHours || 24) * 60);
  const spanFactor = 0.85 + r() * 0.3; // 总跨度同步 ±15% 浮动
  const variedSpan = Math.max(5, Math.min(43200, Math.round(baseSpan * spanFactor)));
  const offsets = generateFrontLoadedRoute({
    rounds: variedRounds,
    pace: cfg.routePace || 'balanced',
    totalMinutes: variedSpan,
    jitter: true,
    rng: r,
  });
  return offsets.map(m => ({ offsetMinutes: m, caption: '', locked: false }));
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
  return unique.length ? unique.slice(0, 60) : [60, 180, 360];
}

function defaultAutoEditConfig() {
  return {
    enabled: false,
    applyToPages: [],
    applyToTargets: 'all', // 'all' | 'page_only' | 'group_only'
    offsetsMinutes: [15, 55, 180, 480, 960, 1440],
    routePace: 'balanced',
    routeRounds: 6,
    routeTotalMinutes: 1440,
    routeTotalHours: 24,
    perPostRandomize: true,
    roundsJitterPct: 20,
    customRouteSteps: [],
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '',
    promoCtaPosition: 'append',
    stopAfterThreshold: false,
    // V8.1.81 / V8.1.83: 改前采数增长推迟（距上次改帖 N 分钟内增量 >= 设定值，本次先不改并往后推迟 M 分钟）
    deferOnGrowthEnabled: false,
    deferWindowMinutes: 60,
    deferGrowthMetric: 'likes',
    deferGrowthDelta: 20,
    deferDelayMinutes: 60,
    hotGuardEnabled: false,
    hotGuardWindowHours: 1,
    hotGuardMetric: 'likes',
    hotGuardThreshold: 50,
    hotGuardCheckRate: true,
    // V8.1.89: 严格按本机时间执行——关机/离线超过设定分钟数错过计划时间则自动跳过不补改（0 = 不跳过，开机补改）
    overdueSkipMinutes: 15,
    // V8.1.92: 全局「② 改前采数判定」最后保存时间（保存后全局生效，覆盖旧快照）
    globalRuleUpdatedAt: '',
    captionStrategy: 'smart',
    emojiMinCount: 3,
    emojiMaxCount: 5,
    captionTable: [],
    emojiTable: DEFAULT_EMOJI_TABLE.map(x => ({ ...x })),
  };
}

function normalizeAutoEditConfig(raw = {}) {
  const base = defaultAutoEditConfig();
  if (!raw || typeof raw !== 'object') return base;
  const metric = Object.hasOwn(THRESHOLD_METRICS, raw.thresholdMetric) ? raw.thresholdMetric : base.thresholdMetric;
  const position = Object.hasOwn(PROMO_POSITIONS, raw.promoCtaPosition) ? raw.promoCtaPosition : base.promoCtaPosition;
  const routePace = Object.hasOwn(ROUTE_PACES, raw.routePace) ? raw.routePace : base.routePace;
  const captionStrategy = Object.hasOwn(CAPTION_STRATEGIES, raw.captionStrategy) ? raw.captionStrategy : base.captionStrategy;
  const deferGrowthMetric = Object.hasOwn(THRESHOLD_METRICS, raw.deferGrowthMetric) ? raw.deferGrowthMetric : base.deferGrowthMetric;
  const rawDeferWin = Number(raw.deferWindowMinutes);
  const deferWindowMinutes = Number.isFinite(rawDeferWin) && rawDeferWin >= 1 ? Math.min(10080, Math.round(rawDeferWin)) : base.deferWindowMinutes;
  const rawDeferDelta = Number(raw.deferGrowthDelta);
  const deferGrowthDelta = Number.isFinite(rawDeferDelta) && rawDeferDelta >= 1 ? Math.min(1e9, Math.round(rawDeferDelta)) : base.deferGrowthDelta;
  const rawDeferDelay = Number(raw.deferDelayMinutes);
  const deferDelayMinutes = Number.isFinite(rawDeferDelay) && rawDeferDelay >= 5 ? Math.min(10080, Math.round(rawDeferDelay)) : base.deferDelayMinutes;
  const rawJitterPct = Number(raw.roundsJitterPct);
  const roundsJitterPct = Number.isFinite(rawJitterPct) && rawJitterPct >= 0 ? Math.min(50, Math.round(rawJitterPct)) : base.roundsJitterPct;
  const customRouteSteps = normalizeCustomRouteSteps(raw.customRouteSteps);
  const hotGuardMetric = Object.hasOwn(THRESHOLD_METRICS, raw.hotGuardMetric) ? raw.hotGuardMetric : base.hotGuardMetric;
  const rawHotWin = Number(raw.hotGuardWindowHours);
  const hotGuardWindowHours = Number.isFinite(rawHotWin) && rawHotWin >= 0.25 ? Math.min(72, Math.round(rawHotWin * 4) / 4) : base.hotGuardWindowHours;
  const rawHotThresh = Number(raw.hotGuardThreshold);
  const hotGuardThreshold = Number.isFinite(rawHotThresh) && rawHotThresh >= 0 ? Math.min(1e9, Math.round(rawHotThresh)) : base.hotGuardThreshold;
  const rawOverdueSkip = raw.overdueSkipMinutes;
  const parsedOverdueSkip = (rawOverdueSkip === '' || rawOverdueSkip === null || rawOverdueSkip === undefined) ? NaN : Number(rawOverdueSkip);
  const overdueSkipMinutes = Number.isFinite(parsedOverdueSkip)
    ? (parsedOverdueSkip <= 0 ? 0 : Math.min(1440, Math.round(parsedOverdueSkip)))
    : base.overdueSkipMinutes;
  const rawRounds = Number(raw.routeRounds);
  const routeRounds = Number.isFinite(rawRounds) && rawRounds >= 1 ? Math.min(60, Math.round(rawRounds)) : base.routeRounds;
  const rawTotalMins = Number(raw.routeTotalMinutes);
  const rawHours = Number(raw.routeTotalHours);
  const routeTotalMinutes = Number.isFinite(rawTotalMins) && rawTotalMins >= 5
    ? Math.min(43200, Math.round(rawTotalMins))
    : (Number.isFinite(rawHours) && rawHours >= 0.1
      ? Math.min(43200, Math.max(5, Math.round(rawHours * 60)))
      : base.routeTotalMinutes);
  const routeTotalHours = Math.max(1, Math.min(720, Math.round(routeTotalMinutes / 60)));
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

  let captionTable = [];
  if (Array.isArray(raw.captionTable)) {
    const seenCap = new Set();
    raw.captionTable.forEach((item, idx) => {
      const norm = normalizeCaptionRow(item, idx);
      if (!norm || seenCap.has(norm.text)) return;
      seenCap.add(norm.text);
      captionTable.push(norm);
    });
    captionTable = captionTable.slice(0, 300);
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
    routePace,
    routeRounds,
    routeTotalMinutes,
    routeTotalHours,
    perPostRandomize: raw.perPostRandomize !== false,
    roundsJitterPct,
    customRouteSteps,
    thresholdMetric: metric,
    thresholdValue,
    promoCtaText: String(raw.promoCtaText || '').slice(0, 4000),
    promoCtaPosition: position,
    stopAfterThreshold: raw.stopAfterThreshold === true,
    deferOnGrowthEnabled: raw.deferOnGrowthEnabled === true,
    deferWindowMinutes,
    deferGrowthMetric,
    deferGrowthDelta,
    deferDelayMinutes,
    hotGuardEnabled: raw.hotGuardEnabled === true,
    hotGuardWindowHours,
    hotGuardMetric,
    hotGuardThreshold,
    hotGuardCheckRate: raw.hotGuardCheckRate !== false,
    overdueSkipMinutes,
    globalRuleUpdatedAt: String(raw.globalRuleUpdatedAt || '').trim().slice(0, 64),
    captionStrategy,
    emojiMinCount,
    emojiMaxCount,
    captionTable,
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

function fisherYatesShuffle(arr, rng = Math.random) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.max(0, Math.min(0.999999, rng())) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// 生产环境默认使用真随机源（Node crypto / Web Crypto），测试传入自定义 rng 时保持完全确定性
function resolveRng(rng) {
  if (typeof rng === 'function' && rng !== Math.random) return rng;
  return () => {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        globalThis.crypto.getRandomValues(buf);
        return buf[0] / 0x100000000;
      }
    } catch {}
    try {
      const nodeCrypto = require('node:crypto');
      return nodeCrypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
    } catch {}
    return Math.random();
  };
}

function pickRandomDistinct(pool, count, avoid = new Set(), rng = Math.random) {
  const r = resolveRng(rng);
  const preferred = fisherYatesShuffle(pool.filter(e => !avoid.has(e)), r);
  const result = preferred.slice(0, count);
  if (result.length < count) {
    const rest = fisherYatesShuffle(pool.filter(e => !result.includes(e)), r);
    for (const item of rest) {
      if (result.length >= count) break;
      result.push(item);
    }
  }
  while (result.length < count && pool.length) {
    const idx = Math.floor(Math.max(0, Math.min(0.999999, r())) * pool.length);
    result.push(pool[idx]);
  }
  return fisherYatesShuffle(result, r);
}

// 随机排版表情串（无固定机械格式：偶尔在表情间自然分组留空或紧邻排列）
function formatRandomEmojiTail(emojis, rng) {
  if (!emojis.length) return '';
  if (emojis.length >= 3 && rng() < 0.32) {
    const splitAt = 1 + Math.floor(Math.max(0, Math.min(0.999999, rng())) * (emojis.length - 1));
    return `${emojis.slice(0, splitAt).join('')} ${emojis.slice(splitAt).join('')}`;
  }
  return emojis.join('');
}

// 达标前：在原正文基础上无规律真随机「加 / 减 / 整批换新并打乱顺序」minCount~maxCount（默认 3~5）个表情符号
function buildEmojiAdjustedCaption({
  baseCaption = '',
  currentCaption = '',
  emojiTable = DEFAULT_EMOJI_TABLE,
  minCount = 3,
  maxCount = 5,
  rng = Math.random,
} = {}) {
  const r = resolveRng(rng);
  const enabledPool = (Array.isArray(emojiTable) ? emojiTable : DEFAULT_EMOJI_TABLE)
    .filter(x => x && x.enabled !== false && String(x.emoji || '').trim())
    .map(x => String(x.emoji).trim());
  const pool = enabledPool.length ? enabledPool : DEFAULT_EMOJI_TABLE.map(x => x.emoji);

  const lo = Math.max(1, Math.min(15, Math.round(Number(minCount) || 3)));
  const hi = Math.max(lo, Math.min(15, Math.round(Number(maxCount) || 5)));
  const stepCount = lo + Math.floor(Math.max(0, Math.min(0.999999, r())) * (hi - lo + 1));

  const cleanBase = String(baseCaption || '').replace(/\r\n/g, '\n').trim();
  const cleanCur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const { core, tail } = extractTrailingPoolEmojis(cleanCur || cleanBase, cleanBase, pool);

  // V8.1.82: 打破机械“只加尾部/只删尾部”规律：
  // - 尾部表情过多（>= hi + 2）：随机抽取若干位置移除并打乱剩余顺序
  // - 中间态：在「整批换新表情」「随机抽删打乱」「随机新增并打乱混合」三种方式之间真随机切换
  let direction = 'add';
  const canRemove = tail.length >= lo && (core.length > 0 || tail.length > lo);
  if (tail.length >= hi + 2 && canRemove) {
    direction = 'remove';
  } else if (tail.length >= lo) {
    const roll = r();
    if (canRemove && roll < 0.34) direction = 'remove';
    else if (roll < 0.68) direction = 'replace';
    else direction = 'add';
  }

  let nextTail = [];
  let deltaCount = stepCount;
  let changedEmojis = [];

  if (direction === 'remove') {
    const maxRemovable = core.length > 0 ? tail.length : Math.max(1, tail.length - 1);
    const actualRemove = Math.min(stepCount, maxRemovable);
    deltaCount = actualRemove;
    const indices = fisherYatesShuffle(tail.map((_, idx) => idx), r);
    const removeSet = new Set(indices.slice(0, actualRemove));
    changedEmojis = tail.filter((_, idx) => removeSet.has(idx));
    nextTail = fisherYatesShuffle(tail.filter((_, idx) => !removeSet.has(idx)), r);
  } else if (direction === 'replace') {
    const fresh = pickRandomDistinct(pool, stepCount, new Set(tail), r);
    deltaCount = fresh.length;
    changedEmojis = fresh;
    nextTail = fresh;
  } else {
    const added = pickRandomDistinct(pool, stepCount, new Set(tail), r);
    deltaCount = added.length;
    changedEmojis = added;
    nextTail = fisherYatesShuffle([...tail, ...added], r);
  }

  const tailStr = formatRandomEmojiTail(nextTail, r);
  const joiner = core && tailStr ? (core.includes('\n') || r() < 0.25 ? '\n' : ' ') : '';
  let nextCaption = (core + joiner + tailStr).trim();

  // 兜底：若恰好与当前文案相同，强制换一组全新随机表情
  if (!nextCaption || nextCaption === cleanCur) {
    const fresh = pickRandomDistinct(pool, stepCount, new Set(tail), r);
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
    emojiDelta: direction === 'remove' ? -deltaCount : deltaCount,
    changedEmojis,
    activeEmojis: nextTail,
    summary: direction === 'remove'
      ? `随机减少 ${deltaCount} 个表情（移除 ${changedEmojis.join('')}）`
      : direction === 'replace'
        ? `随机换新 ${deltaCount} 个表情（${changedEmojis.join('')}）`
        : `随机增加并打乱 ${deltaCount} 个表情（${changedEmojis.join('')}）`,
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

// 判断一段正文是否包含真正的文字内容（排除纯表情符号与空白）
function hasSubstantiveText(text, poolEmojis = []) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return false;
  const poolSet = new Set(poolEmojis);
  const rest = splitGraphemes(clean).filter(g => g.trim() && !poolSet.has(g)).join('').trim();
  return /[\p{L}\p{N}]/u.test(rest);
}

function lookupCaptionZh(captionTable, text, poolEmojis = []) {
  const rows = Array.isArray(captionTable) ? captionTable : [];
  if (!rows.length) return '';
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  const { core } = extractTrailingPoolEmojis(clean, '', poolEmojis);
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rt = String(row.text || '').replace(/\r\n/g, '\n').trim();
    const zh = String(row.zh || '').trim();
    if (!rt || !zh) continue;
    if (rt === clean || (core && rt === core) || clean.startsWith(rt)) return zh;
  }
  return '';
}

// 组合「文案表 + 表情表」随机改帖：
// 1) 如果当前帖文已有自己专属的正文文案（且不是从文案表抽出来的），基于当前正文保留原内容并随机加减/换新 3–5 个表情符号（绝不回退到旧 baseCaption！）；
// 2) 如果原帖无正文（如空白文案 Reels/视频）或当前正文来自文案表，且文案表不为空：
//    自动从文案表随机挑一条与本帖/其他帖近期不同的文案 + 从表情表随机挑 3–5 个表情符号组成「文案 + 符号组合」！
function normalizeCaptionCompareKey(s) {
  return String(s || '')
    .replace(/\r\n/g, '\n')
    .replace(/[„“”"«»'’‘]/g, '"')
    .replace(/(?:[\p{Extended_Pictographic}\uFE0F\u200D\u20E3\u{1F3FB}-\u{1F3FF}]+\s*)+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function buildSmartRandomCaption({
  baseCaption = '',
  currentCaption = '',
  captionTable = [],
  emojiTable = DEFAULT_EMOJI_TABLE,
  captionStrategy = 'smart',
  minCount = 3,
  maxCount = 5,
  recentCaptions = [],
  rng = Math.random,
} = {}) {
  const enabledPool = (Array.isArray(emojiTable) ? emojiTable : DEFAULT_EMOJI_TABLE)
    .filter(x => x && x.enabled !== false && String(x.emoji || '').trim())
    .map(x => String(x.emoji).trim());
  const pool = enabledPool.length ? enabledPool : DEFAULT_EMOJI_TABLE.map(x => x.emoji);
  const enabledCaptionRows = (Array.isArray(captionTable) ? captionTable : [])
    .filter(x => x && x.enabled !== false && String(x.text || '').trim())
    .map(x => ({ text: String(x.text).trim(), zh: String(x.zh || '').trim(), label: String(x.label || '').trim() }));
  const enabledCaptions = enabledCaptionRows.map(x => x.text);
  const captionZhMap = new Map(enabledCaptionRows.map(x => [x.text, x.zh]));
  const captionKeySet = new Set(enabledCaptions.map(normalizeCaptionCompareKey));

  const cleanBase = String(baseCaption || '').replace(/\r\n/g, '\n').trim();
  const cleanCur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const effectiveSource = cleanCur || cleanBase;
  const { core: curCore } = extractTrailingPoolEmojis(effectiveSource, cleanCur ? cleanCur : cleanBase, pool);
  const curKey = normalizeCaptionCompareKey(curCore);
  const curIsFromPool = Boolean(curKey && captionKeySet.has(curKey));
  const curHasOwnText = hasSubstantiveText(curCore, pool) && !curIsFromPool;
  const alreadyHasOwnCaption = captionStrategy !== 'combo_always' && curHasOwnText;

  // 规则核心：如果当前已有自己专属正文 -> 基于当前正文保留原内容，仅随机加减/换新 3-5 个表情符号！
  if (captionStrategy === 'emoji_only' || !enabledCaptions.length || alreadyHasOwnCaption) {
    const adj = buildEmojiAdjustedCaption({
      baseCaption: cleanCur ? curCore : cleanBase,
      currentCaption: effectiveSource,
      emojiTable,
      minCount,
      maxCount,
      rng,
    });
    const matchedZh = lookupCaptionZh(captionTable, curCore || cleanBase, pool);
    return {
      ...adj,
      action: 'emoji_adjust',
      usedCaptionFromPool: false,
      chosenCaptionZh: matchedZh,
      summary: alreadyHasOwnCaption ? `已有正文，保留原内容并${adj.summary}` : adj.summary,
    };
  }

  // 原帖无正文（或当前正文来自文案池，或用户选择 combo_always）：真随机打乱抽取「文案 + 表情符号组合」，并避开近期同帖/他帖刚用过的文案！
  const r = resolveRng(rng);
  const lo = Math.max(1, Math.min(15, Math.round(Number(minCount) || 3)));
  const hi = Math.max(lo, Math.min(15, Math.round(Number(maxCount) || 5)));
  const emojiCount = lo + Math.floor(Math.max(0, Math.min(0.999999, r())) * (hi - lo + 1));

  // 若已有文案池文案，偶发（18%）保留当前文案只换全新表情，绝大多数（82%）随机打乱换新文案+全新随机表情
  if (captionStrategy === 'smart' && curCore && curIsFromPool && enabledCaptions.length > 1 && r() < 0.18) {
    const adj = buildEmojiAdjustedCaption({ baseCaption: curCore, currentCaption: effectiveSource, emojiTable, minCount, maxCount, rng: r });
    return {
      ...adj,
      action: 'emoji_adjust',
      usedCaptionFromPool: false,
      chosenCaption: curCore,
      chosenCaptionZh: captionZhMap.get(curCore) || lookupCaptionZh(captionTable, curCore, pool),
      summary: `随机保留当前文案并${adj.summary}`,
    };
  }

  const recentKeys = new Set(
    (Array.isArray(recentCaptions) ? recentCaptions : [])
      .map(c => normalizeCaptionCompareKey(extractTrailingPoolEmojis(String(c || ''), '', pool).core))
      .filter(Boolean)
  );
  if (curKey) recentKeys.add(curKey);
  const freshCaptions = enabledCaptions.filter(c => !recentKeys.has(normalizeCaptionCompareKey(c)));
  const otherCaptions = enabledCaptions.filter(c => normalizeCaptionCompareKey(c) !== curKey);
  const candidatePool = freshCaptions.length ? freshCaptions : (otherCaptions.length ? otherCaptions : enabledCaptions);
  const shuffledCaptions = fisherYatesShuffle(candidatePool, r);
  const chosenCaption = shuffledCaptions[0];
  const chosenCaptionZh = captionZhMap.get(chosenCaption) || '';
  const emojis = pickRandomDistinct(pool, emojiCount, new Set(), r);
  const tailStr = formatRandomEmojiTail(emojis, r);
  const joiner = chosenCaption.includes('\n') || r() < 0.3 ? '\n' : ' ';
  const nextCaption = `${chosenCaption}${joiner}${tailStr}`.trim();

  return {
    nextCaption,
    action: 'caption_emoji_combo',
    direction: 'add',
    deltaCount: emojis.length,
    emojiDelta: emojis.length,
    changedEmojis: emojis,
    activeEmojis: emojis,
    usedCaptionFromPool: true,
    chosenCaption,
    chosenCaptionZh,
    summary: `随机文案 + ${emojis.length} 个随机表情（${emojis.join('')}）`,
  };
}

// V8.1.85: 为「手动改帖」弹窗生成可直接一键填入/复制的随机改帖推荐组合（附中文对照）
function generateManualEditRecommendations({
  rule = {},
  currentCaption = '',
  count = 4,
  rng = Math.random,
} = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  const r = resolveRng(rng);
  const total = Math.max(1, Math.min(8, Math.round(Number(count) || 4)));
  const enabledPool = (cfg.emojiTable || DEFAULT_EMOJI_TABLE)
    .filter(x => x && x.enabled !== false && String(x.emoji || '').trim())
    .map(x => String(x.emoji).trim());
  const pool = enabledPool.length ? enabledPool : DEFAULT_EMOJI_TABLE.map(x => x.emoji);
  const enabledCaptions = (cfg.captionTable || [])
    .filter(x => x && x.enabled !== false && String(x.text || '').trim())
    .map(x => ({ text: String(x.text).trim(), zh: String(x.zh || '').trim(), label: String(x.label || '').trim() }));

  const lo = Math.max(1, Math.min(15, cfg.emojiMinCount || 3));
  const hi = Math.max(lo, Math.min(15, cfg.emojiMaxCount || 5));
  const pickEmojiCount = () => lo + Math.floor(Math.max(0, Math.min(0.999999, r())) * (hi - lo + 1));

  const recs = [];
  const seen = new Set();
  const pushRec = (rec) => {
    const cap = String(rec.caption || '').trim();
    if (!cap || seen.has(cap)) return false;
    seen.add(cap);
    recs.push({ id: `rec_${recs.length + 1}`, ...rec, caption: cap });
    return true;
  };

  const cleanCur = String(currentCaption || '').replace(/\r\n/g, '\n').trim();
  const { core: curCore } = extractTrailingPoolEmojis(cleanCur, '', pool);
  const hasOwn = hasSubstantiveText(curCore, pool);

  // 1) 若原帖已有正文，先给 1 组「保留原正文 + 随机表情」方便直接微调
  if (hasOwn && recs.length < total) {
    const emojis = pickRandomDistinct(pool, pickEmojiCount(), new Set(), r);
    const tailStr = formatRandomEmojiTail(emojis, r);
    const joiner = curCore.includes('\n') ? '\n' : ' ';
    pushRec({
      tag: '原文 + 表情',
      caption: `${curCore}${joiner}${tailStr}`,
      zh: lookupCaptionZh(cfg.captionTable, curCore, pool),
      emojis,
      sourceCaption: curCore,
    });
  }

  // 2) 从文案库真随机抽取不同文案 + 随机表情组合（附带中文对照）
  const shuffledCaps = fisherYatesShuffle(enabledCaptions, r);
  const capQuota = Math.max(0, total - recs.length - 1);
  for (let i = 0; i < shuffledCaps.length && recs.length < (hasOwn ? 1 : 0) + capQuota; i++) {
    const item = shuffledCaps[i];
    const emojis = pickRandomDistinct(pool, pickEmojiCount(), new Set(), r);
    const tailStr = formatRandomEmojiTail(emojis, r);
    const joiner = item.text.includes('\n') || r() < 0.25 ? '\n' : ' ';
    pushRec({
      tag: item.label ? `文案+表情 · ${item.label}` : '文案 + 表情',
      caption: `${item.text}${joiner}${tailStr}`,
      zh: item.zh || '',
      emojis,
      sourceCaption: item.text,
    });
  }

  // 3) 若还有名额且文案库还有未用条目，留 1 个名额给纯表情，其余补文案+表情或纯表情
  let guard = 0;
  while (recs.length < total && guard < 20) {
    guard++;
    const emojis = pickRandomDistinct(pool, pickEmojiCount(), new Set(), r);
    const tailStr = formatRandomEmojiTail(emojis, r);
    pushRec({
      tag: '纯表情组合',
      caption: tailStr,
      zh: '',
      emojis,
      sourceCaption: '',
    });
  }

  return recs;
}

// V8.1.79: 爆款跑量保护判断 —— 如果帖文发布后短时间内（如 1 小时内）点赞/观看/互动已经快速起量，
// 或最近每小时增速达到设定阈值，说明算法正在猛推，本轮暂不改帖，保护自然流量。
function checkHotPostVelocity(rule = {}, { liveMetrics = null, publishedAt = '', nowMs = Date.now(), prevMetrics = null } = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  if (!cfg.hotGuardEnabled || cfg.hotGuardThreshold <= 0) {
    return { isHot: false, reason: '' };
  }
  const key = cfg.hotGuardMetric;
  const label = THRESHOLD_METRICS[key] || key;
  const liveVal = metricNum(liveMetrics?.[key]);
  if (liveVal == null) return { isHot: false, reason: '' };

  const pubMs = Date.parse(String(publishedAt || ''));
  const ageHours = Number.isFinite(pubMs) && nowMs >= pubMs ? (nowMs - pubMs) / 3600000 : null;
  if (ageHours != null && ageHours <= cfg.hotGuardWindowHours && liveVal >= cfg.hotGuardThreshold) {
    const minsText = ageHours < 1 ? `${Math.max(1, Math.round(ageHours * 60))} 分钟内` : `${cfg.hotGuardWindowHours} 小时内`;
    return {
      isHot: true,
      mode: 'early_window',
      metricKey: key,
      metricLabel: label,
      value: liveVal,
      threshold: cfg.hotGuardThreshold,
      windowHours: cfg.hotGuardWindowHours,
      reason: `🔥 跑量保护：发布 ${minsText}${label}已达 ${liveVal.toLocaleString('en-US')}（≥ ${cfg.hotGuardThreshold.toLocaleString('en-US')}），帖文正在起量，本轮暂不改帖以保护自然流量`,
    };
  }

  if (cfg.hotGuardCheckRate && prevMetrics && typeof prevMetrics === 'object') {
    const prevVal = metricNum(prevMetrics[key]);
    const prevMs = Date.parse(String(prevMetrics.capturedAt || prevMetrics.time || ''));
    if (prevVal != null && Number.isFinite(prevMs) && nowMs > prevMs) {
      const deltaHours = (nowMs - prevMs) / 3600000;
      const delta = liveVal - prevVal;
      if (deltaHours >= 0.08 && deltaHours <= 24 && delta > 0) {
        const ratePerWindow = (delta / deltaHours) * cfg.hotGuardWindowHours;
        if (ratePerWindow >= cfg.hotGuardThreshold) {
          return {
            isHot: true,
            mode: 'velocity_rate',
            metricKey: key,
            metricLabel: label,
            value: liveVal,
            ratePerWindow: Math.round(ratePerWindow),
            threshold: cfg.hotGuardThreshold,
            windowHours: cfg.hotGuardWindowHours,
            reason: `🔥 跑量保护：近期增速约 ${Math.round(ratePerWindow).toLocaleString('en-US')} ${label}/${cfg.hotGuardWindowHours}小时（≥ ${cfg.hotGuardThreshold.toLocaleString('en-US')}），正在快速起量，本轮暂不改帖`,
          };
        }
      }
    }
  }

  return { isHot: false, reason: '' };
}

// V8.1.81 / V8.1.83: 改前采数增量推迟判定（支持「距离上次改帖多长时间内 + 点赞/互动增量阈值」）：
// - 若距上次改帖/检查在 deferWindowMinutes 分钟以内，且新增 >= deferGrowthDelta -> 推迟；
// - 若距上次超过 deferWindowMinutes，按每 deferWindowMinutes 分钟折算增速 >= deferGrowthDelta -> 推迟；
// - 若未传时间基线，则直接比较新增 >= deferGrowthDelta。
function checkGrowthDefer(cfg, { liveMetrics = null, lastBaselineMetrics = null, lastBaselineAt = '', nowMs = Date.now() } = {}) {
  if (!cfg || cfg.deferOnGrowthEnabled !== true || !cfg.deferGrowthDelta || cfg.deferGrowthDelta <= 0) {
    return { shouldDefer: false, reason: '' };
  }
  const key = cfg.deferGrowthMetric || 'likes';
  const label = THRESHOLD_METRICS[key] || key;
  const liveVal = metricNum(liveMetrics?.[key]);
  if (liveVal == null) return { shouldDefer: false, reason: '' };
  const baseVal = metricNum(lastBaselineMetrics?.[key]) ?? 0;
  const delta = liveVal - baseVal;
  if (delta <= 0) return { shouldDefer: false, delta, liveVal, baseVal, reason: '' };

  const winMin = Math.max(1, Math.min(10080, Math.round(Number(cfg.deferWindowMinutes) || 60)));
  const baseAtMs = Date.parse(String(lastBaselineAt || lastBaselineMetrics?.capturedAt || ''));
  const hasElapsed = Number.isFinite(baseAtMs) && Number.isFinite(nowMs) && nowMs > baseAtMs;
  const elapsedMin = hasElapsed ? Math.max(1, (nowMs - baseAtMs) / 60000) : null;

  let triggered = false;
  let effectiveCount = delta;
  if (elapsedMin == null || elapsedMin <= winMin) {
    triggered = delta >= cfg.deferGrowthDelta;
  } else {
    effectiveCount = Math.round((delta / elapsedMin) * winMin);
    triggered = effectiveCount >= cfg.deferGrowthDelta;
  }

  if (triggered) {
    const delayMinutes = Math.max(5, Number(cfg.deferDelayMinutes) || 60);
    const timeDesc = elapsedMin != null
      ? `距上次 ${formatOffsetLabel(Math.round(elapsedMin)).replace(/后$/, '')}`
      : '距上次';
    const rateNote = elapsedMin != null && elapsedMin > winMin
      ? `（折合每 ${formatOffsetLabel(winMin).replace(/后$/, '')} +${effectiveCount.toLocaleString('en-US')} ≥ ${cfg.deferGrowthDelta.toLocaleString('en-US')}）`
      : `（${formatOffsetLabel(winMin).replace(/后$/, '')}内 ≥ ${cfg.deferGrowthDelta.toLocaleString('en-US')}）`;
    return {
      shouldDefer: true,
      metricKey: key,
      metricLabel: label,
      liveVal,
      baseVal,
      delta,
      elapsedMin: elapsedMin != null ? Math.round(elapsedMin) : null,
      windowMinutes: winMin,
      threshold: cfg.deferGrowthDelta,
      delayMinutes,
      reason: `⏩ ${timeDesc}新增 +${delta.toLocaleString('en-US')} ${label}${rateNote}，本次先不改，自动往后推迟 ${formatOffsetLabel(delayMinutes).replace(/后$/, '')}`,
    };
  }
  return { shouldDefer: false, delta, liveVal, baseVal, elapsedMin: elapsedMin != null ? Math.round(elapsedMin) : null, reason: '' };
}

// 自动改帖实时决策：
// 1. 若已达引流阈值（如点赞 >= 500 或观看量 >= 10,000）：首次达标立刻加带链接引导语；若已含引导语且允许达标后继续表情改帖，则保留正文与引导语并继续微调 3-5 个表情！
// 2. 若开启「增长达标自动推迟」且距上次改帖/检查的新增量 >= 设定值：本次先不改，自动往后推迟用户设定的时长并刷新基线！
// 3. 若未达引流阈值但触发旧版「爆款跑量保护」：本轮跳过不改帖！
// 4. 否则正常按路线执行「文案+表情组合 / 已有文案追加表情」。
function evaluateAutoEditDecision({
  rule = {},
  liveMetrics = null,
  baseCaption = '',
  currentCaption = '',
  publishedAt = '',
  nowMs = Date.now(),
  prevMetrics = null,
  lastBaselineMetrics = null,
  lastBaselineAt = '',
  fixedCaption = '',
  recentCaptions = [],
  rng = Math.random,
} = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  const metricKey = cfg.thresholdMetric;
  const metricLabel = THRESHOLD_METRICS[metricKey] || metricKey;
  const thresholdValue = cfg.thresholdValue;
  const liveVal = metricNum(liveMetrics?.[metricKey]);
  const hasPromo = Boolean(cfg.promoCtaText.trim());
  const reached = Boolean(hasPromo && thresholdValue > 0 && liveVal != null && liveVal >= thresholdValue);

  const enabledEmojiStrs = (cfg.emojiTable || DEFAULT_EMOJI_TABLE)
    .filter(x => x && x.enabled !== false && String(x.emoji || '').trim())
    .map(x => String(x.emoji).trim());

  if (reached) {
    const promo = buildThresholdPromoCaption({
      baseCaption,
      currentCaption,
      promoCtaText: cfg.promoCtaText,
      position: cfg.promoCtaPosition,
      emojiTable: cfg.emojiTable,
    });
    const promoCaptionZh = lookupCaptionZh(cfg.captionTable, currentCaption || baseCaption, enabledEmojiStrs);
    if (promo.alreadyHasCta && !cfg.stopAfterThreshold) {
      // V8.1.79: 达标加完引导语后，依然保留引导语并继续追加/微调表情符号改帖！
      const adj = buildEmojiAdjustedCaption({
        baseCaption: promo.nextCaption,
        currentCaption: currentCaption || promo.nextCaption,
        emojiTable: cfg.emojiTable,
        minCount: cfg.emojiMinCount,
        maxCount: cfg.emojiMaxCount,
        rng,
      });
      return {
        action: 'promo_emoji_adjust',
        reachedThreshold: true,
        alreadyHasCta: true,
        metricKey,
        metricLabel,
        metricValue: liveVal,
        thresholdValue,
        emojiDelta: adj.emojiDelta,
        changedEmojis: adj.changedEmojis,
        nextCaption: adj.nextCaption,
        captionZh: promoCaptionZh,
        stopRemaining: false,
        summary: `已达标且已含引导语（${metricLabel} ${liveVal.toLocaleString('en-US')}），保留引导语并继续${adj.summary}`,
      };
    }
    return {
      action: 'promo_cta',
      reachedThreshold: true,
      metricKey,
      metricLabel,
      metricValue: liveVal,
      thresholdValue,
      emojiDelta: 0,
      nextCaption: promo.nextCaption,
      captionZh: promoCaptionZh,
      alreadyHasCta: promo.alreadyHasCta,
      stopRemaining: cfg.stopAfterThreshold === true,
      summary: promo.alreadyHasCta
        ? `已达标（${metricLabel} ${liveVal.toLocaleString('en-US')} ≥ ${thresholdValue.toLocaleString('en-US')}），文案已含引导语`
        : `已达标（${metricLabel} ${liveVal.toLocaleString('en-US')} ≥ ${thresholdValue.toLocaleString('en-US')}），自动添加带链接引导语${cfg.stopAfterThreshold ? '' : '（后续轮次仍可继续表情改帖）'}`,
    };
  }

  // V8.1.81 / V8.1.83: 距上次改帖/检查时间窗口内新增互动达标 -> 本次不改，自动往后推迟用户设定的时长
  const defer = checkGrowthDefer(cfg, { liveMetrics, lastBaselineMetrics: lastBaselineMetrics || prevMetrics, lastBaselineAt, nowMs });
  if (defer.shouldDefer) {
    return {
      action: 'growth_defer',
      skipEdit: true,
      deferEdit: true,
      deferDelayMinutes: defer.delayMinutes,
      reachedThreshold: false,
      metricKey: defer.metricKey,
      metricLabel: defer.metricLabel,
      metricValue: defer.liveVal,
      baseValue: defer.baseVal,
      growthDelta: defer.delta,
      thresholdValue: defer.threshold,
      emojiDelta: 0,
      nextCaption: '',
      stopRemaining: false,
      summary: defer.reason,
    };
  }

  // V8.1.83: 若用户在「改帖路线预览」里手动编辑了本轮文案，按用户编辑的固定文案执行！
  const manualStepText = String(fixedCaption || '').replace(/\r\n/g, '\n').trim();
  if (manualStepText) {
    return {
      action: 'custom_route_caption',
      reachedThreshold: false,
      metricKey,
      metricLabel,
      metricValue: liveVal,
      thresholdValue,
      emojiDelta: 0,
      nextCaption: manualStepText,
      captionZh: lookupCaptionZh(cfg.captionTable, manualStepText, enabledEmojiStrs),
      stopRemaining: false,
      summary: '按你在「改帖路线预览」中手动编辑的文案执行',
    };
  }

  // V8.1.92: 兼容旧版爆款跑量保护检查 —— 只推迟不跳过！始终附带 deferEdit: true 与 deferDelayMinutes
  const hot = checkHotPostVelocity(cfg, { liveMetrics, publishedAt, nowMs, prevMetrics });
  if (hot.isHot) {
    const delayMinutes = Math.max(5, Math.min(10080, Math.round(Number(cfg.deferDelayMinutes) || 60)));
    return {
      action: 'hot_skip',
      skipEdit: true,
      deferEdit: true,
      deferDelayMinutes: delayMinutes,
      reachedThreshold: false,
      hotVelocity: hot,
      metricKey: hot.metricKey,
      metricLabel: hot.metricLabel,
      metricValue: hot.value,
      thresholdValue: hot.threshold,
      emojiDelta: 0,
      nextCaption: '',
      stopRemaining: false,
      summary: `${hot.reason}，已自动往后推迟 ${formatOffsetLabel(delayMinutes).replace(/后$/, '')}`,
    };
  }

  const adj = buildSmartRandomCaption({
    baseCaption,
    currentCaption,
    captionTable: cfg.captionTable,
    emojiTable: cfg.emojiTable,
    captionStrategy: cfg.captionStrategy,
    minCount: cfg.emojiMinCount,
    maxCount: cfg.emojiMaxCount,
    recentCaptions,
    rng,
  });
  const valText = liveVal != null ? `${liveVal.toLocaleString('en-US')} / ${thresholdValue.toLocaleString('en-US')}` : `暂未读到 / 目标 ${thresholdValue.toLocaleString('en-US')}`;
  return {
    action: adj.action,
    reachedThreshold: false,
    metricKey,
    metricLabel,
    metricValue: liveVal,
    thresholdValue,
    emojiDelta: adj.emojiDelta,
    changedEmojis: adj.changedEmojis,
    nextCaption: adj.nextCaption,
    chosenCaption: adj.chosenCaption || '',
    captionZh: adj.chosenCaptionZh || '',
    stopRemaining: false,
    summary: `未达标（${metricLabel} ${valText}），${adj.summary}`,
  };
}

// 供前端预览：模拟整条改帖路线（支持最高 60 轮 + 手动编辑步骤回显 + 中文对照 + 达标挂链接效果预览）
function previewAutoEditSequence({ rule = {}, sampleCaption = '', rounds = null } = {}) {
  const cfg = normalizeAutoEditConfig(rule);
  let cur = String(sampleCaption ?? '').trim();
  const base = cur;
  const steps = [];
  const customSteps = Array.isArray(cfg.customRouteSteps) ? cfg.customRouteSteps : [];
  const defaultRounds = customSteps.length
    ? customSteps.length
    : (Array.isArray(cfg.offsetsMinutes) && cfg.offsetsMinutes.length ? cfg.offsetsMinutes.length : 6);
  const count = Math.max(1, Math.min(60, Math.round(Number(rounds ?? defaultRounds) || defaultRounds)));
  for (let i = 0; i < count; i++) {
    const customStep = customSteps[i] || null;
    const offsetMinutes = customStep?.offsetMinutes || cfg.offsetsMinutes[i] || 60;
    const res = evaluateAutoEditDecision({
      rule: { ...cfg, hotGuardEnabled: false, deferOnGrowthEnabled: false },
      liveMetrics: { [cfg.thresholdMetric]: Math.max(0, Math.round(cfg.thresholdValue * ((i + 1) / (count + 2)))) },
      baseCaption: base,
      currentCaption: cur,
      fixedCaption: customStep?.locked && customStep?.caption?.trim() ? customStep.caption : '',
    });
    steps.push({ round: i + 1, offsetMinutes, isCustomEdited: Boolean(customStep?.locked), ...res });
    cur = res.nextCaption;
  }
  if (cfg.promoCtaText.trim()) {
    const hit = evaluateAutoEditDecision({
      rule: { ...cfg, deferOnGrowthEnabled: false },
      liveMetrics: { [cfg.thresholdMetric]: Math.max(cfg.thresholdValue, 1) },
      baseCaption: base,
      currentCaption: cur,
    });
    steps.push({ round: count + 1, isThresholdDemo: true, ...hit });
    cur = hit.nextCaption;
    if (!cfg.stopAfterThreshold) {
      const afterHit = evaluateAutoEditDecision({
        rule: { ...cfg, deferOnGrowthEnabled: false },
        liveMetrics: { [cfg.thresholdMetric]: Math.max(cfg.thresholdValue, 1) + 2500 },
        baseCaption: base,
        currentCaption: cur,
      });
      steps.push({ round: count + 2, isPostThresholdEmojiDemo: true, ...afterHit });
    }
  }
  return steps;
}

// V8.1.92: 将「② 改前采数判定（增长好先推迟 · 达标自动加引导语）」全局配置合并到单轮 ruleSnapshot 上：
// 一旦用户保存或配置了全局改前采数判定，全局参数立即覆盖旧快照，并清除历史残留的 hotGuardEnabled，确保只推迟不跳过。
function mergeGlobalDecisionRule(ruleSnapshot = null, globalConfig = null) {
  const snap = normalizeAutoEditConfig(ruleSnapshot || globalConfig || {});
  if (!globalConfig || typeof globalConfig !== 'object') return snap;
  const glob = normalizeAutoEditConfig(globalConfig);
  const globalConfigured = Boolean(
    String(globalConfig.globalRuleUpdatedAt || '').trim()
    || globalConfig.deferOnGrowthEnabled === true
    || Boolean(String(globalConfig.promoCtaText || '').trim())
  );
  if (!globalConfigured) return snap;
  return normalizeAutoEditConfig({
    ...snap,
    deferOnGrowthEnabled: glob.deferOnGrowthEnabled,
    deferWindowMinutes: glob.deferWindowMinutes,
    deferGrowthMetric: glob.deferGrowthMetric,
    deferGrowthDelta: glob.deferGrowthDelta,
    deferDelayMinutes: glob.deferDelayMinutes,
    thresholdMetric: glob.thresholdMetric,
    thresholdValue: glob.thresholdValue,
    promoCtaText: glob.promoCtaText,
    promoCtaPosition: glob.promoCtaPosition,
    stopAfterThreshold: glob.stopAfterThreshold,
    overdueSkipMinutes: glob.overdueSkipMinutes,
    hotGuardEnabled: glob.hotGuardEnabled === true,
    hotGuardWindowHours: glob.hotGuardWindowHours,
    hotGuardMetric: glob.hotGuardMetric,
    hotGuardThreshold: glob.hotGuardThreshold,
    hotGuardCheckRate: glob.hotGuardCheckRate,
    globalRuleUpdatedAt: glob.globalRuleUpdatedAt,
  });
}

module.exports = {
  THRESHOLD_METRICS,
  PROMO_POSITIONS,
  ROUTE_PACES,
  CAPTION_STRATEGIES,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  splitGraphemes,
  parseEmojiPaste,
  parseCaptionLines,
  parseCaptionEntries,
  normalizeEmojiRow,
  normalizeCaptionRow,
  normalizeOffsetsMinutes,
  normalizeCustomRouteSteps,
  generateFrontLoadedRoute,
  buildRouteStepsForPost,
  defaultAutoEditConfig,
  normalizeAutoEditConfig,
  normalizePostAutoEditPolicy,
  mergeGlobalDecisionRule,
  formatOffsetLabel,
  ruleMatchesRecord,
  buildEmojiAdjustedCaption,
  buildSmartRandomCaption,
  generateManualEditRecommendations,
  buildThresholdPromoCaption,
  checkGrowthDefer,
  checkHotPostVelocity,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
};
