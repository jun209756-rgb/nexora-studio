'use strict';
// V8.1.7 托盘与调度器状态面板：纯逻辑，不依赖 Electron、Facebook、
// 浏览器。主进程（main.cjs 托盘 / 防休眠 / schedulerStatus 下发）与
// 渲染进程（Publishing.jsx 状态面板 / 未执行原因 / 旧任务激活预览）
// 共用同一份推导；渲染层经由 src/renderer/scheduler-panel.mjs
// re-export 本模块，单测同时加载两路并断言一致，防止两路漂移。
//
// 与调度器那一路的真实约定（已在树内实现，不再是假设）：
//   job.delayReason / job.delayUntil —— 调度器写未执行原因的字段，
//     delayReason 是中文自由文本，如“等待同专页前一条任务完成
//     (任务 …)。”“等待同专页发布间隔，…后可用。”“等待浏览器资源：
//     同时运行已达上限 (N 个)。”“已逾期超过补发窗口 (N 分钟)，
//     等待人工确认。”；本模块优先原样显示 delayReason，没有时才
//     按状态与时间本地推导。job.waitReason（枚举码）目前调度器
//     未写，留作兼容：若将来写了，按 WAIT_REASON_TEXT 映射。
//   scheduler.getStatus() —— 返回 {running（定时器是否存活）,
//     paused（closed || !enabled）, schedulerEnabled, intervalMs,
//     lastTickAt, nextTickAt（ISO）, lastScan, dueCount, runningCount,
//     queuedCount, overdueCount（到期且按逾期策略不直接派发的任务数）,
//     needsReviewCount, armedCount, draftCount, error,
//     consecutiveFailures, inFlightCount, overdueMaxMinutes,
//     overduePolicy}；本模块按此形状映射，缺失时本地推导。
//   scheduler.setEnabled(enabled) —— 总开关的实时开关，main.cjs 在
//     settings:save 后调用，使改动立即生效、不重启。
//   domain.previewActivation() / domain.activateLegacy({ids}) ——
//     旧 queued 任务激活预览与确认（判定在纯函数
//     classifyLegacyActivation 里）；本模块的 previewLegacyActivation
//     是同一判定的渲染侧复刻，返回形状与之一致
//     （{activatable, notActivatable, activatableCount,
//       notActivatableCount}），单测断言两者在同一批任务上一致。
//   “逾期”口径：调度器 overdueCount = 到期且不直接派发的任务数；
//     本地无 getStatus 时，用计划时间过去超过 overdueMaxMinutes
//     （默认 60 分钟，设置键 overdueMaxMinutes）仍未执行来估算。
//   状态集：draft（草稿）、queued（排队等待：已创建、尚未启动定时）、
//     armed（已启动）、waiting_interval（等待发布间隔）、running、
//     awaiting_review、needs_review、rechecking、posted、paused、
//     failed、canceled。新建排帖默认 armed（createJobs），只有明确
//     传 draft 才进 draft；旧版本遗留的 queued（无 armedAt）须经
//     激活确认才可派发。

// V8.1.7 状态集。
const JOB_STATUSES_V817 = new Set(['draft', 'queued', 'armed', 'waiting_interval', 'running', 'awaiting_review', 'needs_review', 'rechecking', 'posted', 'paused', 'failed', 'canceled']);
const STATUS_LABELS = {draft: '草稿', queued: '排队等待', armed: '等待定时', waiting_interval: '等待间隔', running: '执行中', awaiting_review: '待确认', needs_review: '待核查', rechecking: '重新核查中', posted: '已发布', paused: '已暂停', failed: '失败', canceled: '已取消'};
function statusLabel(status) { return STATUS_LABELS[status] || String(status || '未知状态'); }

// 未执行原因枚举：键是 job.waitReason 的约定取值（调度器目前未写，
// 留作兼容），值是界面文案。delayReason 是自由文本，不走这张表。
const WAIT_REASON_TEXT = {
  scheduled: '等待计划发布时间',
  due_waiting: '时间已到，等待执行',
  not_started: '排队等待：尚未启动定时',
  page_queue: '等待同专页前一条任务完成',
  page_interval: '等待同专页发布间隔',
  account_busy: '等待账号释放',
  browser_busy: '等待浏览器资源',
  needs_login: '需要重新登录',
  scheduler_paused: '后台调度器已暂停',
  scheduler_disabled: '后台调度已关闭',
  review: '待核查：需先核对真实发布链接',
  paused: '已暂停',
  failed: '执行失败',
  draft: '草稿：尚未排入定时队列',
  running: '正在执行',
  overdue: '已逾期，等待人工确认',
};
const WAIT_REASON_CODES = new Set(Object.keys(WAIT_REASON_TEXT));
// 同一专页队列里排在前面的任务处于这些状态时，后面的任务不得启动
// （与 scheduler.cjs 的 PAGE_BLOCKING_STATUSES 同源）。
const PAGE_BLOCKING_STATUSES = new Set(['armed', 'running', 'awaiting_review', 'rechecking']);
// 防休眠只看这些状态：存在任一待执行任务时持有 blocker。
const PENDING_SLEEP_STATUSES = new Set(['armed', 'queued', 'waiting_interval', 'running']);
// 新设置键的默认值（与 domain.cjs defaultState 同源；schedulerEnabled
// 已在 domain.cjs 里，默认 true，这里只列本路新增的四个键）。
const SCHEDULER_DEFAULTS = {schedulerEnabled: true, minimizeToTray: true, closeToTray: false, openAtLogin: false, preventSleepWhenPending: false};
// 逾期窗口默认值（分钟），与 domain.cjs resolveOverdueSettings 同源。
const DEFAULT_OVERDUE_MAX_MINUTES = 60;

function timeMs(value) {
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}
function jobOrderKey(job) {
  const time = timeMs(job.time);
  const created = timeMs(job.created);
  return [time == null ? 0 : time, created == null ? 0 : created, String(job.id || '')];
}
function compareJobOrder(a, b) {
  const [ta, ca, ia] = jobOrderKey(a), [tb, cb, ib] = jobOrderKey(b);
  return ta - tb || ca - cb || (ia < ib ? -1 : ia > ib ? 1 : 0);
}
function requiresLinkCheck(job) {
  return !!job?.submissionAttemptedAt || job?.status === 'needs_review' || job?.status === 'awaiting_review';
}
// 把调度器写的 delayReason 自由文本归到原因码（只用于计数与面板
// 分类；界面显示始终用原文）。匹配不上记为 'custom'。
function codeForDelayReason(text) {
  const s = String(text || '');
  if (s.includes('浏览器资源')) return 'browser_busy';
  if (s.includes('发布间隔')) return 'page_interval';
  if (s.includes('前一条任务')) return 'page_queue';
  if (s.includes('逾期')) return 'overdue';
  if (s.includes('账号')) return 'account_busy';
  return 'custom';
}

// 每条任务的未执行原因。ctx：{nowMs, schedulerEnabled（默认 true）,
// schedulerPaused, pageBlocker（同专页前置阻塞任务或 null）,
// intervalReadyAtMs（同专页间隔放行时刻或 null）, accountBusy,
// browserBusy, needsLogin}。返回 {code, text}，已执行 / 已终结的
// 任务返回 null（running / posted / canceled 不需要原因）。
function deriveWaitReason(job, ctx = {}) {
  if (!job || typeof job !== 'object') return null;
  const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
  const schedulerEnabled = ctx.schedulerEnabled !== false;
  // 1. 调度器算出的原因优先：delayReason 是中文自由文本，原样显示。
  if (typeof job.delayReason === 'string' && job.delayReason.trim()) {
    return {code: codeForDelayReason(job.delayReason), text: job.delayReason.trim().slice(0, 280)};
  }
  // 1b. 兼容：将来调度器若写 waitReason 枚举码，按表映射。
  const raw = job.waitReason;
  if (typeof raw === 'string' && raw.trim()) {
    const code = raw.trim();
    if (WAIT_REASON_CODES.has(code)) {
      if (code === 'failed' && job.error) return {code, text: '执行失败：' + String(job.error).slice(0, 120)};
      return {code, text: WAIT_REASON_TEXT[code]};
    }
    return {code: 'custom', text: code.slice(0, 280)};
  }
  // 2. 终态 / 执行中：不需要原因。
  if (job.status === 'posted' || job.status === 'canceled' || job.status === 'running') return null;
  // 3. 进入过提交阶段：先核对真实链接，绝不自动重发。
  if (requiresLinkCheck(job) || job.status === 'rechecking') return {code: 'review', text: WAIT_REASON_TEXT.review};
  if (job.status === 'failed') return {code: 'failed', text: job.error ? '执行失败：' + String(job.error).slice(0, 120) : WAIT_REASON_TEXT.failed};
  if (job.status === 'paused') return {code: 'paused', text: WAIT_REASON_TEXT.paused};
  if (job.status === 'draft') return {code: 'draft', text: WAIT_REASON_TEXT.draft};
  if (!['queued', 'armed', 'waiting_interval'].includes(job.status)) return null;
  // 4. 总开关 / 调度器暂停先于一切等待原因。
  if (!schedulerEnabled) return {code: 'scheduler_disabled', text: WAIT_REASON_TEXT.scheduler_disabled};
  if (ctx.schedulerPaused) return {code: 'scheduler_paused', text: WAIT_REASON_TEXT.scheduler_paused};
  // 5. 同专页队列与间隔。
  if (ctx.pageBlocker) return {code: 'page_queue', text: WAIT_REASON_TEXT.page_queue};
  if (job.status === 'waiting_interval') return {code: 'page_interval', text: WAIT_REASON_TEXT.page_interval};
  if (Number.isFinite(ctx.intervalReadyAtMs) && ctx.intervalReadyAtMs > nowMs) return {code: 'page_interval', text: WAIT_REASON_TEXT.page_interval};
  if (ctx.needsLogin) return {code: 'needs_login', text: WAIT_REASON_TEXT.needs_login};
  if (ctx.accountBusy) return {code: 'account_busy', text: WAIT_REASON_TEXT.account_busy};
  if (ctx.browserBusy) return {code: 'browser_busy', text: WAIT_REASON_TEXT.browser_busy};
  // 6. 按状态与计划时间推导。
  if (job.status === 'queued') return {code: 'not_started', text: WAIT_REASON_TEXT.not_started};
  const t = timeMs(job.time);
  if (t != null && t <= nowMs) return {code: 'due_waiting', text: WAIT_REASON_TEXT.due_waiting};
  return {code: 'scheduled', text: WAIT_REASON_TEXT.scheduled};
}

const ACTIVE_CONCURRENT_STATUSES = new Set(['running', 'awaiting_review', 'rechecking']);
// 按 (计划时间, 创建时间, 任务 ID) 排在 job 前面、且仍会占用同专页
// 发布顺序的任务；没有返回 null。maxConcurrent > 1 时支持同专页并发。
function findPageBlocker(job, jobs, maxConcurrent = 1) {
  const limit = Math.max(1, Math.trunc(Number(maxConcurrent) || 1));
  const key = String(job?.page ?? '');
  if (limit <= 1) {
    let blocker = null;
    for (const other of jobs || []) {
      if (!other || other.id === job.id || String(other.page ?? '') !== key) continue;
      if (!PAGE_BLOCKING_STATUSES.has(other.status)) continue;
      if (compareJobOrder(other, job) >= 0) continue;
      if (!blocker || compareJobOrder(other, blocker) < 0) blocker = other;
    }
    return blocker;
  }
  const active = [];
  const earlierBlocking = [];
  for (const other of jobs || []) {
    if (!other || other.id === job.id || String(other.page ?? '') !== key) continue;
    if (ACTIVE_CONCURRENT_STATUSES.has(other.status)) active.push(other);
    if (PAGE_BLOCKING_STATUSES.has(other.status) && compareJobOrder(other, job) < 0) earlierBlocking.push(other);
  }
  if (active.length >= limit) { active.sort(compareJobOrder); return active[0]; }
  if (earlierBlocking.length >= limit) { earlierBlocking.sort(compareJobOrder); return earlierBlocking[0]; }
  return null;
}
// 同一专页最近一条已发布任务的完成时间 + 间隔 = 后一条可执行时刻；
// 未到时刻返回 readyAtMs，否则 null。没有完成时间记录的旧任务不拦。
// V8.1.8: 起算点优先用 intervalBaseAt (浏览器关闭+资源释放完成时刻),
// 旧任务没有 intervalBaseAt 时回落到 finishedAt/published —— 与
// scheduler.cjs 的 findPageIntervalBlocker 同口径, 两处须保持一致。
function findIntervalReadyAtMs(job, jobs, intervalMinutes, nowMs, maxConcurrent = 1) {
  const interval = Number(intervalMinutes);
  if (!Number.isFinite(interval) || interval <= 0) return null;
  const key = String(job?.page ?? '');
  const limit = Math.max(1, Math.trunc(Number(maxConcurrent) || 1));
  if (limit > 1) {
    const activeCount = (jobs || []).filter(o => o && o.id !== job.id && String(o.page ?? '') === key && ACTIVE_CONCURRENT_STATUSES.has(o.status)).length;
    if (activeCount < limit) return null;
  }
  let latestMs = -Infinity;
  for (const other of jobs || []) {
    if (!other || other.id === job.id || String(other.page ?? '') !== key) continue;
    if (other.status !== 'posted') continue;
    const doneMs = [timeMs(other.intervalBaseAt), timeMs(other.finishedAt), timeMs(other.published)].find(v => v != null) ?? -Infinity;
    if (!Number.isFinite(doneMs) || doneMs <= latestMs) continue;
    if (compareJobOrder(other, job) >= 0) continue;
    latestMs = doneMs;
  }
  if (!Number.isFinite(latestMs)) return null;
  const readyAtMs = latestMs + interval * 60000;
  return readyAtMs > nowMs ? readyAtMs : null;
}
// 为一批任务逐条算出 deriveWaitReason 的 ctx（同专页前置阻塞 +
// 间隔放行时刻 + 浏览器资源是否已满）。返回 Map<jobId, ctx>。
function deriveJobBlockers(jobs, {intervalMinutes = 15, nowMs = Date.now(), queue = null, pages = null, bindings = null} = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const browserBusy = !!(queue && Number(queue.maxBrowsers) > 0 && Number(queue.running) >= Number(queue.maxBrowsers));
  const concForPage = pageId => {
    if (!Array.isArray(pages) || !pages.length) return 1;
    const p = pages.find(x => String(x?.id ?? '') === String(pageId ?? ''));
    const raw = Number(p?.maxConcurrentBrowsers);
    if (!Number.isFinite(raw) || raw <= 1) return 1;
    if (Array.isArray(bindings)) {
      const boundCount = bindings.filter(b => String(b?.page ?? '') === String(pageId ?? '')).length;
      if (boundCount <= 0) return 1;
      return Math.min(boundCount, Math.trunc(raw));
    }
    return Math.trunc(raw);
  };
  const out = new Map();
  for (const job of list) {
    const maxC = concForPage(job?.page);
    const ownInterval = job && job.intervalMinutes !== undefined && job.intervalMinutes !== null && job.intervalMinutes !== ''
      ? Number(job.intervalMinutes)
      : NaN;
    const effectiveInterval = Number.isFinite(ownInterval) && ownInterval >= 0
      ? Math.min(1440, Math.trunc(ownInterval))
      : intervalMinutes;
    out.set(String(job?.id ?? ''), {
      pageBlocker: findPageBlocker(job, list, maxC),
      intervalReadyAtMs: findIntervalReadyAtMs(job, list, effectiveInterval, nowMs, maxC),
      browserBusy,
    });
  }
  return out;
}

// 倒计时文案：null/无效为 —；已到时间为“已到期”；否则 X天X小时 /
// X小时X分 / X分X秒 / X秒。
// 倒计时 HH:MM:SS（V8.1.8 第 5 项）：与 src/renderer/time.mjs 的
// formatCountdownHMS 同源（两路单测断言一致）；已到期 / 无效返回
// null，调用方改显示等待原因，绝不显示 00:00:00。
function formatCountdownHMS(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds % 3600 / 60))}:${pad(totalSeconds % 60)}`;
}
function formatCountdown(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms <= 0) return '已到期';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor(totalSeconds % 86400 / 3600);
  const minutes = Math.floor(totalSeconds % 3600 / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}天${hours}小时${minutes}分`;
  if (hours > 0) return `${hours}小时${minutes}分`;
  if (minutes > 0) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}
function formatShortTime(value, timezone = 'Europe/Athens') {
  const ms = timeMs(value);
  if (ms == null) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(new Date(ms));
  } catch { return new Date(ms).toISOString().slice(0, 16).replace('T', ' '); }
}
function formatDateTime(value, timezone = 'Europe/Athens') {
  const ms = timeMs(value);
  if (ms == null) return '—';
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'}).formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  } catch { return '—'; }
}

// 调度器实时状态面板的数据派生。scheduler 是 scheduler.getStatus()
// 的结果（可缺失）；缺失时按设置与任务列表本地推导，lastTickAt /
// nextTickAt 为 null（界面显示 —，不编造）。
// counts：pending 等待定时（armed+queued+waiting_interval）；
// overdue 已到期（getStatus 的 dueCount，缺失时本地算 armed/
// waiting_interval 且计划时间已到）；late 逾期（getStatus 的
// overdueCount，缺失时本地用“计划时间过去超过 overdueMaxMinutes
// （默认 60 分钟）仍未执行”估算）；running 正在执行；waitingBrowser
// 等待浏览器资源（原因推导为 browser_busy 的任务数）；needsReview
// 待核查（needs_review + awaiting_review；getStatus 只计
// needs_review 时再加上 awaiting_review）。
function deriveSchedulerStatus({jobs = [], settings = {}, queue = null, scheduler = null, nowMs = Date.now(), pages = null, bindings = null} = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const timezone = settings?.timezone || 'Europe/Athens';
  const enabled = scheduler && typeof scheduler.schedulerEnabled === 'boolean' ? scheduler.schedulerEnabled
    : scheduler && typeof scheduler.enabled === 'boolean' ? scheduler.enabled
    : settings?.schedulerEnabled !== false;
  const paused = scheduler && typeof scheduler.paused === 'boolean' ? scheduler.paused : !enabled;
  let state = 'running';
  if (scheduler && typeof scheduler.state === 'string' && ['running', 'paused', 'error'].includes(scheduler.state)) state = scheduler.state;
  else if (scheduler?.error) state = 'error';
  else if (paused) state = 'paused';
  const stateLabel = state === 'running' ? '运行中' : state === 'paused' ? '已暂停' : '异常';
  const blockers = deriveJobBlockers(list, {intervalMinutes: Number(settings?.defaultPageIntervalMinutes ?? settings?.publishIntervalMinutes ?? 15), nowMs, queue, pages, bindings});
  // V8.1.8: 下一条任务的倒计时按“实际可启动时刻”算 —— waiting_interval
  // 任务的计划时间已过, 但要等到 delayUntil (同专页间隔放行时刻) 才
  // 能启动, 倒计时须指到 delayUntil, 不能显示“已到期”。delayUntil
  // 由调度器写进 job 行并持久化, 重启后仍在。
  const upcoming = list.filter(j => ['armed', 'queued', 'waiting_interval'].includes(j?.status) && timeMs(j.time) != null)
    .map(j => {
      const plannedMs = timeMs(j.time);
      const readyMs = j.status === 'waiting_interval' && timeMs(j.delayUntil) != null ? Math.max(plannedMs, timeMs(j.delayUntil)) : plannedMs;
      return {job: j, plannedMs, readyMs};
    })
    .sort((a, b) => a.readyMs - b.readyMs || compareJobOrder(a.job, b.job));
  const nextJob = upcoming.length ? {id: upcoming[0].job.id, time: upcoming[0].job.time, timeMs: upcoming[0].plannedMs, readyAtMs: upcoming[0].readyMs, readyAt: new Date(upcoming[0].readyMs).toISOString(), page: upcoming[0].job.page, target: upcoming[0].job.target} : null;
  const countdownMs = nextJob ? nextJob.readyAtMs - nowMs : null;
  let waitingBrowser = 0;
  for (const job of list) {
    if (!['armed', 'waiting_interval', 'queued'].includes(job?.status)) continue;
    const reason = deriveWaitReason(job, {nowMs, schedulerEnabled: enabled, schedulerPaused: paused && enabled, ...blockers.get(String(job.id))});
    if (reason?.code === 'browser_busy') waitingBrowser++;
  }
  const overdueWindowMs = (Number.isFinite(Number(settings?.overdueMaxMinutes)) ? Number(settings.overdueMaxMinutes) : DEFAULT_OVERDUE_MAX_MINUTES) * 60000;
  const awaitingReviewCount = list.filter(j => j?.status === 'awaiting_review').length;
  const counts = {
    pending: list.filter(j => ['armed', 'queued', 'waiting_interval'].includes(j?.status)).length,
    overdue: Number.isFinite(Number(scheduler?.dueCount)) ? Number(scheduler.dueCount)
      : list.filter(j => ['armed', 'waiting_interval'].includes(j?.status) && timeMs(j.time) != null && timeMs(j.time) <= nowMs).length,
    late: Number.isFinite(Number(scheduler?.overdueCount)) ? Number(scheduler.overdueCount)
      : list.filter(j => ['armed', 'waiting_interval'].includes(j?.status) && timeMs(j.time) != null && timeMs(j.time) <= nowMs - overdueWindowMs).length,
    running: Number.isFinite(Number(scheduler?.runningCount)) ? Number(scheduler.runningCount) : list.filter(j => j?.status === 'running').length,
    waitingBrowser,
    needsReview: Number.isFinite(Number(scheduler?.needsReviewCount)) ? Number(scheduler.needsReviewCount) + awaitingReviewCount : list.filter(j => ['needs_review', 'awaiting_review'].includes(j?.status)).length,
    paused: list.filter(j => j?.status === 'paused').length,
    failed: list.filter(j => j?.status === 'failed').length,
    // V8.1.8：排帖页统计卡片第 5 项“已发布”用 posted（之前 counts
    // 里没有已发布数，统计卡片只能另算）。
    posted: list.filter(j => j?.status === 'posted').length,
    draft: Number.isFinite(Number(scheduler?.draftCount)) ? Number(scheduler.draftCount) : list.filter(j => j?.status === 'draft').length,
    total: list.length,
  };
  return {
    state, stateLabel, enabled, paused,
    timezone, nowMs, nowISO: new Date(nowMs).toISOString(),
    lastTickAt: scheduler?.lastTickAt != null && timeMs(scheduler.lastTickAt) != null ? new Date(timeMs(scheduler.lastTickAt)).toISOString() : null,
    nextTickAt: scheduler?.nextTickAt != null && timeMs(scheduler.nextTickAt) != null ? new Date(timeMs(scheduler.nextTickAt)).toISOString() : null,
    error: scheduler?.error ? String(scheduler.error).slice(0, 280) : '',
    nextJob, countdownMs, countdownText: formatCountdown(countdownMs),
    // V8.1.8：顶部摘要条的 HH:MM:SS 倒计时；下一条已到期 / 无下一条
    // 时为 null（界面改显示等待原因或 —，不显示 00:00:00）。
    countdownHMS: formatCountdownHMS(countdownMs),
    counts,
  };
}

// 托盘菜单的纯数据描述（主进程再映射为 Electron Menu；单测覆盖文案）。
// 返回 {tooltip, items:[{key,label,enabled,separator,action}]}。
function buildTrayMenu({status, nextJob = null, pendingCount = 0, timezone = 'Europe/Athens', nowMs = Date.now()} = {}) {
  const stateLabel = status?.stateLabel || (status?.state === 'paused' ? '已暂停' : status?.state === 'error' ? '异常' : '运行中');
  const enabled = status?.enabled !== false;
  const nextText = nextJob ? formatShortTime(nextJob.time ?? nextJob.timeMs, timezone) : '暂无计划任务';
  const countdown = nextJob && Number.isFinite(nextJob.timeMs) ? formatCountdown(nextJob.timeMs - nowMs) : '';
  const tooltip = `Nexora Studio — ${stateLabel} · 下一条 ${nextText}${countdown && countdown !== '—' ? '（' + countdown + '）' : ''} · 等待 ${pendingCount} 条`;
  return {
    tooltip,
    items: [
      {key: 'status', label: `Nexora Studio · 调度器${stateLabel}`, enabled: false},
      {key: 'next', label: `下一条：${nextText}${countdown && countdown !== '—' ? '（' + countdown + '）' : ''}`, enabled: false},
      {key: 'pending', label: `等待定时任务：${pendingCount} 条`, enabled: false},
      {key: 'sep1', separator: true},
      {key: 'show', label: '打开主界面', action: 'show', enabled: true},
      {key: 'toggle', label: enabled ? '暂停调度' : '恢复调度', action: 'toggle-scheduler', enabled: true},
      {key: 'sep2', separator: true},
      {key: 'quit', label: '彻底退出', action: 'quit', enabled: true},
    ],
  };
}

// 是否持有防休眠 blocker：开关开启，且存在待执行任务
//（armed / queued / waiting_interval / running）时持有。
function shouldPreventSleep({settings = {}, jobs = []} = {}) {
  if (settings?.preventSleepWhenPending !== true) return false;
  return (Array.isArray(jobs) ? jobs : []).some(j => PENDING_SLEEP_STATUSES.has(j?.status));
}

// 旧排帖激活预览（与 domain.cjs classifyLegacyActivation 同判定，
// 渲染侧复刻；主进程 jobs:preview-activation 直接调 domain 版）。
// 可激活：queued、未进入提交阶段、计划时间有效、该位置无发布记录；
// 不可激活：上述任一条件不满足的 queued，以及 needs_review /
// awaiting_review / rechecking（待核查）。其余状态不属于历史遗留，
// 不计入任一列表。确认前不改任何任务。
// 返回 {activatable, notActivatable, activatableCount,
// notActivatableCount, total}。
function previewLegacyActivation(jobs = [], records = []) {
  const list = Array.isArray(jobs) ? jobs : [];
  const postedKeys = new Set((Array.isArray(records) ? records : []).map(r => [r.post, r.page, r.target].join('\0')));
  const activatable = [], notActivatable = [];
  for (const job of list) {
    if (!job || typeof job !== 'object') continue;
    if (job.status === 'queued') {
      const row = {id: job.id, time: job.time || '', timeMs: timeMs(job.time), page: job.page, target: job.target, post: job.post};
      if (job.submissionAttemptedAt) notActivatable.push({...row, reason: '已进入发布提交阶段，请先核查真实链接，不能直接激活重发。'});
      else if (row.timeMs == null) notActivatable.push({...row, reason: '排帖时间无效，请先修正时间再激活。'});
      else if (postedKeys.has([job.post, job.page, job.target].join('\0'))) notActivatable.push({...row, reason: '该位置已有发布记录，不会重复发布。'});
      else activatable.push({id: job.id, page: job.page, post: job.post, target: job.target, time: new Date(row.timeMs).toISOString(), timeMs: row.timeMs});
    } else if (['needs_review', 'awaiting_review', 'rechecking'].includes(job.status)) {
      notActivatable.push({id: job.id, time: job.time || '', timeMs: timeMs(job.time), page: job.page, target: job.target, post: job.post, reason: '待核查：请先到 Facebook 核对实际发布结果并回填链接，不能直接激活。'});
    }
  }
  activatable.sort((a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0) || String(a.id).localeCompare(String(b.id)));
  return {activatable, notActivatable, activatableCount: activatable.length, notActivatableCount: notActivatable.length, total: activatable.length + notActivatable.length};
}

module.exports = {
  JOB_STATUSES_V817, STATUS_LABELS, statusLabel,
  WAIT_REASON_TEXT, WAIT_REASON_CODES, PAGE_BLOCKING_STATUSES, PENDING_SLEEP_STATUSES,
  SCHEDULER_DEFAULTS, DEFAULT_OVERDUE_MAX_MINUTES,
  deriveWaitReason, codeForDelayReason, findPageBlocker, findIntervalReadyAtMs, deriveJobBlockers,
  formatCountdown, formatShortTime, formatDateTime, formatCountdownHMS,
  deriveSchedulerStatus, buildTrayMenu, shouldPreventSleep, previewLegacyActivation,
  requiresLinkCheck, compareJobOrder,
};
