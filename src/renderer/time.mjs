const formatter = (zone, options = {}) => new Intl.DateTimeFormat('en-CA', {
  timeZone: zone || 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...options,
});
export function zonedInput(value, zone = 'Europe/Athens') {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = Object.fromEntries(formatter(zone).formatToParts(date).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
export function zonedISO(value, zone = 'Europe/Athens') {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value || '')) throw new Error('请选择完整的日期和时间。');
  const [y, mo, d, h, mi] = value.split(/[-T:]/).map(Number);
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  let candidate = naive;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(formatter(zone).formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
    const observed = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    candidate += naive - observed;
  }
  if (zonedInput(candidate, zone) !== value) throw new Error('此时间在所选时区不存在，请检查日期或夏令时切换。');
  if ([-7200000, -3600000, -1800000, 1800000, 3600000, 7200000].some(delta => zonedInput(candidate + delta, zone) === value)) {
    throw new Error('此时间位于夏令时回拨的重复时段，请选择一个没有歧义的时间。');
  }
  return new Date(candidate).toISOString();
}
export function displayDate(value, zone = 'Europe/Athens', options = {}) {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '—';
  try { return new Intl.DateTimeFormat('zh-CN', { timeZone: zone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...options }).format(new Date(value)); }
  catch { return new Date(value).toLocaleString('zh-CN'); }
}

// V8.1.5: full import timestamp as shown under a library card thumbnail:
// 'YYYY-MM-DD HH:MM:SS' in the workspace timezone. '—' when unknown —
// never invent a date for a post that has none.
export function displayDateTime(value, zone = 'Europe/Athens') {
  const date = value instanceof Date ? value : new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '—';
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  } catch { return '—'; }
}

// V8.1.5: calendar date ('YYYY-MM-DD') of a timestamp in the given zone,
// used by the library import-date filter. '' when the value is unusable.
export function zonedDate(value, zone = 'Europe/Athens') {
  const date = value instanceof Date ? value : new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '';
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return ''; }
}

// V8.1.5: expected publish time of each job in a batch: the first job at
// startISO, then one interval apart. This mirrors the main process
// (domain.cjs createJobs: first + i * intervalMinutes) so the modal
// preview shows exactly what createJobs will create; the main process
// remains the authority. Invalid input yields [] (no preview) instead of
// a guessed time.
// V8.1.8 配置中心时间设置与排帖倒计时（纯逻辑，可单测，不依赖 React / DOM）。
//
// 第 1 项真因（Settings.jsx，V8.1.5 遗留）：
//   (a) 单位切换丢值——waitDisplay 只在毫秒/秒之间选，切换单位时 value
//       原样保留：15 秒切到毫秒仍是 15（变成 15 毫秒），5 秒同理；
//   (b) 输入框窄——.input-action 里 input + select + “15 秒”快捷按钮
//       三件套挤在 form-grid 两列里，数字框被压到不足 3 位数宽；
//   (c) 唯一保存入口是表单提交按钮——改完不点“保存发布任务设置”
//       就不生效，且 loadWait / contentWait 只在挂载时读一次 settings；
//   (d) 非法值静默变 0——waitToMs 在无效输入时返回 null，domain 侧
//       clamp(Number(null)) 得到 0 毫秒，等于“不等”，用户无从察觉。
// 修法：界面只用秒 / 分钟（毫秒只作内部存储），单位切换按毫秒换算
// value；非法输入不保存（自动保存跳过、失焦时恢复已保存值）；改后
// onBlur 立即保存 + 输入防抖 500ms 自动保存，不再只靠提交按钮。
// 默认值只作 fallback 常量（见 PUBLISH_SETTINGS_DEFAULTS），不写死
// 在界面逻辑里；真正持久化走 store.settings（domain.saveSettings）。
export const DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS = 15000;
export const DEFAULT_PREFLIGHT_CONTENT_WAIT_MS = 5000;
export const DEFAULT_POST_PUBLISH_CHECK_WAIT_MS = 45000;
export const DEFAULT_MANUAL_WAIT_MS = 0;
export const MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS = 120000;
export const MAX_PREFLIGHT_CONTENT_WAIT_MS = 60000;
export const MAX_POST_PUBLISH_CHECK_WAIT_MS = 120000;
export const MAX_MANUAL_WAIT_MS = 600000;
export const DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT = 3;
export const MAX_PREFLIGHT_CONTENT_CHECK_COUNT = 20;
export const DEFAULT_PAGE_INTERVAL_MINUTES = 15;

// 8 项发布任务时间设置（第 8 项是布尔开关，其余按毫秒内部存储）。
// 新键 preflightManualPreviewMs（发布前人工预览，0=不预览，B 路实现
// 预览等待逻辑）/ postPublishCheckWaitMs（发布后结果检查时间上限）/
// postPublishManualViewMs（发布后人工查看，0=不查看）的 domain.cjs
// 白名单 SETTINGS 与 defaultState 默认值由总协调集成（精确文本见
// /tmp/v818-laneA-notes.md）；未集成前 settings:save 会拒收这三个键，
// buildPublishSettingsPatch 仍照常产出完整 patch，单测以 patch 形状为准。
export const PUBLISH_SETTINGS_KEYS = [
  'preflightPageLoadWaitMs',
  'preflightContentWaitMs',
  'preflightContentCheckCount',
  'preflightManualPreviewMs',
  'postPublishCheckWaitMs',
  'postPublishManualViewMs',
  'defaultPageIntervalMinutes',
  'autoCloseBrowserAfterPost',
];
export const PUBLISH_SETTINGS_DEFAULTS = {
  preflightPageLoadWaitMs: DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS,
  preflightContentWaitMs: DEFAULT_PREFLIGHT_CONTENT_WAIT_MS,
  preflightContentCheckCount: DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT,
  preflightManualPreviewMs: DEFAULT_MANUAL_WAIT_MS,
  postPublishCheckWaitMs: DEFAULT_POST_PUBLISH_CHECK_WAIT_MS,
  postPublishManualViewMs: DEFAULT_MANUAL_WAIT_MS,
  defaultPageIntervalMinutes: DEFAULT_PAGE_INTERVAL_MINUTES,
  autoCloseBrowserAfterPost: true,
};

// 毫秒 -> 界面显示：>=60 秒且整分钟按分钟显示，其余按秒显示（可带
// 小数，如 1500ms -> 1.5 秒，保证 round-trip 不丢值）；非法值用 fallback。
export function durationToDisplay(ms, fallbackMs) {
  const fallback = Number.isFinite(Number(fallbackMs)) && Number(fallbackMs) >= 0 ? Number(fallbackMs) : 0;
  const v = Number.isFinite(Number(ms)) && Number(ms) >= 0 ? Number(ms) : fallback;
  if (v >= 60000 && v % 60000 === 0) return {value: v / 60000, unit: 'min'};
  return {value: v % 1000 === 0 ? v / 1000 : v / 1000, unit: 's'};
}
// 界面显示 -> 毫秒：非法（空、非数字、负数）返回 null，由调用方决定
// 是跳过保存还是回落默认值，绝不静默写 0。兼容旧 'ms' 单位读入。
// 注意 Number('') === 0，所以空串要先拦下，不能当成 0 毫秒。
export function durationToMs(display) {
  const raw = display?.value;
  if (raw === '' || raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  if (display?.unit === 'min') return Math.trunc(n * 60000);
  if (display?.unit === 'ms') return Math.trunc(n);
  return Math.trunc(n * 1000);
}
// 单位切换：按毫秒换算 value，修掉 V8.1.5 “15 秒切毫秒仍是 15”的丢值 bug。
export function durationConvert(display, newUnit) {
  const ms = durationToMs(display);
  if (ms == null) return {value: display?.value ?? '', unit: newUnit};
  if (newUnit === 'min') return {value: ms / 60000, unit: 'min'};
  if (newUnit === 'ms') return {value: ms, unit: 'ms'};
  return {value: ms / 1000, unit: 's'};
}
export function clampDurationMs(ms, {min = 0, max = MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS, fallback = 0} = {}) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, Math.trunc(n));
}
function clampCount(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_PREFLIGHT_CONTENT_CHECK_COUNT, Math.max(1, Math.trunc(n)));
}
function clampIntervalMinutes(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(1440, Math.trunc(n));
}
// 8 项发布任务设置的保存 patch（毫秒内部值 + 数量 + 分钟 + 开关）。
// 任一非法值回落到 PUBLISH_SETTINGS_DEFAULTS，不产 null / NaN；
// defaultPageIntervalMinutes 同时镜像到旧键 publishIntervalMinutes
//（domain.saveSettings 保存任一键都会同步另一键，两键同值最稳妥）。
export function buildPublishSettingsPatch(input = {}) {
  const interval = clampIntervalMinutes(input.defaultPageIntervalMinutes ?? input.publishIntervalMinutes, PUBLISH_SETTINGS_DEFAULTS.defaultPageIntervalMinutes);
  return {
    preflightPageLoadWaitMs: clampDurationMs(input.preflightPageLoadWaitMs, {max: MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS, fallback: PUBLISH_SETTINGS_DEFAULTS.preflightPageLoadWaitMs}),
    preflightContentWaitMs: clampDurationMs(input.preflightContentWaitMs, {max: MAX_PREFLIGHT_CONTENT_WAIT_MS, fallback: PUBLISH_SETTINGS_DEFAULTS.preflightContentWaitMs}),
    preflightContentCheckCount: clampCount(input.preflightContentCheckCount, PUBLISH_SETTINGS_DEFAULTS.preflightContentCheckCount),
    preflightManualPreviewMs: clampDurationMs(input.preflightManualPreviewMs, {max: MAX_MANUAL_WAIT_MS, fallback: PUBLISH_SETTINGS_DEFAULTS.preflightManualPreviewMs}),
    postPublishCheckWaitMs: clampDurationMs(input.postPublishCheckWaitMs, {max: MAX_POST_PUBLISH_CHECK_WAIT_MS, fallback: PUBLISH_SETTINGS_DEFAULTS.postPublishCheckWaitMs}),
    postPublishManualViewMs: clampDurationMs(input.postPublishManualViewMs, {max: MAX_MANUAL_WAIT_MS, fallback: PUBLISH_SETTINGS_DEFAULTS.postPublishManualViewMs}),
    defaultPageIntervalMinutes: interval,
    publishIntervalMinutes: interval,
    autoCloseBrowserAfterPost: input.autoCloseBrowserAfterPost !== false,
  };
}

// 倒计时 HH:MM:SS（V8.1.8 第 5 项）：已到期 / 无效返回 null——调用方
// 此时改显示等待原因，绝不显示 00:00:00。小时可超过 24（25:00:00）。
export function formatCountdownHMS(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds % 3600 / 60);
  const seconds = totalSeconds % 60;
  const pad = n => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

// 执行阶段文案（V8.1.8 第 5 项）：B 路在任务执行时写 job.phase，
// 取值约定见 /tmp/v818-laneA-notes.md；phase 缺失时按 status 显示。
export const JOB_PHASE_TEXT = {
  preflight: '正在进行发布前检查',
  'pre-publish-check': '正在进行发布前检查',
  uploading: '正在上传素材',
  upload: '正在上传素材',
  publishing: '正在发布',
  publish: '正在发布',
  submitting: '正在发布',
  'link-check': '正在获取帖文链接',
  'verifying-link': '正在获取帖文链接',
  'fetch-link': '正在获取帖文链接',
  'post-check': '正在进行发布后检查',
  'post-publish-check': '正在进行发布后检查',
  'closing-browser': '正在关闭浏览器',
  closing: '正在关闭浏览器',
  posted: '已发布',
};
export function jobPhaseText(job) {
  const phase = typeof job?.phase === 'string' ? job.phase.trim().toLowerCase() : '';
  if (phase && JOB_PHASE_TEXT[phase]) return JOB_PHASE_TEXT[phase];
  if (job?.status === 'running') return '正在执行';
  if (job?.status === 'posted') return '已发布';
  return '';
}

// 最新预计开始时间（V8.1.8 第 5 项）：B 路提供的 job.readyAt 优先，
// 其次调度器写的 job.delayUntil（间隔阻塞 / 逾期顺延时写），
// 最后是原计划 job.time；三者都没有返回 null，不编造时间。
export function expectedStartMs(job) {
  if (!job || typeof job !== 'object') return null;
  for (const key of ['retryAt', 'readyAt', 'delayUntil']) {
    const t = Date.parse(job[key]);
    if (Number.isFinite(t)) return t;
  }
  const t = Date.parse(job.time);
  return Number.isFinite(t) ? t : null;
}

// 单条任务的倒计时派生（V8.1.8 第 5 项 / V8.1.33 失败换号重试倒计时）：显示值一律从调度器下发的
// 真实时间算（job.retryAt / job.time / job.delayUntil / job.readyAt /
// intervalReadyAtMs），本地 1 秒 tick 只负责重渲染，不自起计时器。
// reasonText 由调用方用 deriveWaitReason（scheduler-panel）算好传入。
// 返回 {kind, label, targetMs, expectedStartMs, countdownMs,
// countdownHMS, reason, phaseText}；kind:
//   waiting 等待定时 / interval 等待专页间隔或换号重试 / due-blocked 已到期
//   （countdownHMS 为 null，改显示 reason，绝不显示 00:00:00）/
//   running 执行中（phaseText）/ posted / failed / paused / draft 等
//   其余状态（无倒计时）。
export function deriveJobCountdown(job, {nowMs = Date.now(), reasonText = '', intervalReadyAtMs = null} = {}) {
  const status = job?.status;
  const expected = expectedStartMs(job);
  if (status === 'running') return {kind: 'running', label: '执行中', targetMs: null, expectedStartMs: expected, countdownMs: null, countdownHMS: null, reason: '', phaseText: jobPhaseText(job) || '正在执行'};
  if (status === 'posted') return {kind: 'posted', label: '已发布', targetMs: null, expectedStartMs: expected, countdownMs: null, countdownHMS: null, reason: '', phaseText: '已发布'};
  if (!['armed', 'queued', 'waiting_interval'].includes(status)) {
    return {kind: String(status || 'unknown'), label: '', targetMs: null, expectedStartMs: expected, countdownMs: null, countdownHMS: null, reason: '', phaseText: jobPhaseText(job)};
  }
  const retryTargetMs = job?.retryPending && job?.retryAt ? Date.parse(job.retryAt) : NaN;
  const isRetryCountdown = job?.retryPending === true && Number.isFinite(retryTargetMs);
  const intervalMs = Number.isFinite(Number(intervalReadyAtMs)) ? Number(intervalReadyAtMs) : null;
  const isInterval = isRetryCountdown || status === 'waiting_interval' || (intervalMs != null && intervalMs > nowMs);
  const targetMs = isRetryCountdown ? retryTargetMs : (isInterval ? (intervalMs ?? expected) : expected);
  const label = isRetryCountdown ? '失败换号重试倒计时' : (isInterval ? '等待专页间隔' : '等待定时');
  if (targetMs == null) return {kind: isInterval ? 'interval' : 'waiting', label, targetMs: null, expectedStartMs: expected, countdownMs: null, countdownHMS: null, reason: String(reasonText || '等待计划发布时间'), phaseText: ''};
  const countdownMs = targetMs - nowMs;
  if (countdownMs <= 0) return {kind: 'due-blocked', label, targetMs, expectedStartMs: expected, countdownMs, countdownHMS: null, reason: String(reasonText || '时间已到，等待执行'), phaseText: ''};
  return {kind: isInterval ? 'interval' : 'waiting', label, targetMs, expectedStartMs: expected, countdownMs, countdownHMS: formatCountdownHMS(countdownMs), reason: '', phaseText: ''};
}
export function expandSchedule(startISO, intervalMinutes, count) {
  const start = new Date(startISO);
  const interval = Number(intervalMinutes);
  const n = Math.floor(Number(count));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(interval) || interval < 0 || !(n > 0)) return [];
  const out = [];
  for (let i = 0; i < n; i++) out.push(new Date(start.getTime() + i * interval * 60000).toISOString());
  return out;
}
