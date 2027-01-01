'use strict';

const {clampMaxBrowsers, DEFAULT_MAX_BROWSERS} = require('./browser-queue.cjs');
const {
  resolveDefaultPageInterval,
  resolveJobPageInterval,
  resolveOverdueSettings,
  resolvePageMaxConcurrent,
  effectiveMaxBrowsersForState,
  resolveFailedJobRetrySettings,
  isRetryablePublishFailure,
  rankHealthyAccountsForPage,
  isAccountInCooldown,
} = require('./domain.cjs');
// V8.1.7 调度器重设计。根因 (A)(B)(C):
//   (A) 旧 createJobs 新建任务写死 status:'queued', 而 tick 只派发
//       status==='armed' 的任务, 唯一变 armed 的路径是用户手动点启动 ——
//       新建定时任务无人点启动就永远不自动执行。V8.1.7 新建默认 armed
//       (见 domain.cjs createJobs), tick 自动派发到期的 armed 任务。
//   (B) 旧重启恢复把 armed 改 paused, normalizeLegacyState 每次加载都把
//       非终态任务改 paused —— 重启后 armed 任务不会自己恢复。V8.1.7
//       两处都删掉: armed 重启后保持 armed, 迁移只做状态映射
//       (见 domain.cjs normalizeLegacyState)。
//   (C) 旧 main.cjs 用默认值 intervalMs=1000、异常被吞、无看门狗、无状态
//       暴露。V8.1.7 默认 5 秒扫描、可配置、per-job try/catch、看门狗
//       重建定时器、getStatus() 暴露状态。
//
// 状态机 (合法转移见 JOB_TRANSITIONS):
//   draft            草稿, 未启用, tick 永不派发。
//   armed            等待定时, 已启用; 到时间由 tick 自动派发。
//   queued           排队等待, 时间已到但在等浏览器资源 (账号忙/并发已满);
//                    只有携带 armedAt 的 queued 才可派发 —— 旧版本遗留的
//                    queued (无 armedAt) 须经 jobs:activate-legacy 一次性
//                    确认后才变 armed, 绝不静默批量激活。
//   waiting_interval 等待同专页发布间隔; 间隔到了由 tick 自动派发。
//   running          正在发布 (由 browser.prepare 置位, 不是调度器)。
//   posted / paused / needs_review / failed / canceled 语义不变。
//   awaiting_review / rechecking 由浏览器流程置位, 调度器只读不写。
//
// 领取 (claim) 说明 —— 为什么领取时把状态置为 armed:
//   browser.prepare 只接受 queued/paused/failed/armed/awaiting_review,
//   且自动提交时要求状态必须是 armed/running 并携带 armedAt
//   (src/main/browser.cjs prepare)。调度器若先把状态写成 running,
//   prepare 会直接抛“此任务当前不能重新准备”。所以领取 = 内存 in-flight
//   集合去重 + 状态置 armed (waiting_interval/queued -> armed 是合法
//   转移, armed 本身不动) + 写 startedAt (实际开始时间) + 补 armedAt,
//   再调 browser.prepare, 由 prepare 同步把状态置为 running。
//   V8.1.7 的旧领取只写 startedAt/armedAt、状态保持不动, 导致
//   waiting_interval 任务间隔到了也进不了 prepare (见 tick 内注释),
//   V8.1.8 在此修掉。
//   同一进程内 in-flight 保证不重复领取; 重启后以数据库状态为准
//   (armed/带 armedAt 的 queued 重新参与派发, 已提交过的任务有
//   submissionAttemptedAt 保护, 绝不重发)。
//
// 到期判定只用 Date.parse(job.time) 与 now() 的毫秒数比较, 数据库统一存
// UTC ISO 时间戳; 时区转换只发生在界面层 (src/renderer/time.mjs 与
// datetime.mjs), 主进程绝不用无时区字符串比较时间。

const SCHEDULER_INTERVAL_MS_DEFAULT = 5000;
const WATCHDOG_MAX_CONSECUTIVE_FAILURES = 3;
const IDLE_LOG_EVERY_SCANS = 12; // 空扫描每 12 次 (约 1 分钟) 记一条汇总
const SLEEP_GAP_MS = 60000; // 上次 tick 超过 60 秒即视为可能从休眠恢复
const DUE_STATUSES = new Set(['armed', 'queued', 'waiting_interval']);
// 合法转移 (from -> 允许的 to)。调度器与 domain.updateJob 只做其中
// 的转移; 浏览器流程 (running/awaiting_review/rechecking/posted) 的
// 置位不在此表约束之列, 由 browser.cjs / saveRecord 负责。
const JOB_TRANSITIONS = {
  draft: ['armed', 'canceled', 'awaiting_manual'],
  armed: ['queued', 'waiting_interval', 'running', 'paused', 'canceled', 'awaiting_manual'],
  queued: ['armed', 'waiting_interval', 'running', 'paused', 'canceled', 'failed'],
  waiting_interval: ['armed', 'queued', 'running', 'paused', 'canceled'],
  running: ['posted', 'paused', 'needs_review', 'awaiting_review', 'failed'],
  paused: ['armed', 'queued', 'canceled'],
  failed: ['armed', 'queued', 'waiting_interval', 'canceled'],
  needs_review: ['posted', 'rechecking', 'canceled'],
  awaiting_review: ['needs_review', 'posted', 'canceled'],
  rechecking: ['needs_review', 'posted'],
  posted: [],
  canceled: [],
  // V8.1.10: awaiting_manual (等待人工操作) —— 彩色背景人工插件辅助
  // 任务的创建态; 调度器永不派发 (不在 DUE_STATUSES 里), scheduler.start()
  // 也不接受它。只能由人工在插件里发完后登记真实链接 (saveRecord 标 posted)
  // 或取消; 改走直接适配须取消后重新排帖。
  awaiting_manual: ['posted', 'canceled', 'armed'],
};
function isLegalTransition(from, to) {
  return from === to || (JOB_TRANSITIONS[from] || []).includes(to);
}

// V8.1.5 任务 9: 同一专页的排帖按专页队列串行放行。
// 队列键就是专页 ID (主页发帖与“以该专页身份发到小组”共享同一
// 队列; 不同账号操作同一专页也进同一队列)。本门的放行条件与
// browser-queue 的同账号互斥是叠加关系: 两者都要满足才能启动。
// 顺序靠 (计划时间, 创建时间, 任务 ID) —— 时间与创建时间都存在
// job.time / job.created 里, 重启后顺序不变, 不依赖内存。
// 前一条任务处于以下状态时, 后一条不得提前或同时启动:
//   armed / running / awaiting_review / rechecking
// 不阻塞的状态: queued (V8.1.7 新语义是“时间已到、等浏览器资源”,
// 仍不算“前一条执行序列”; 只拦已启动的执行序列)、paused / failed
// (等用户处理, 不卡住整条队列)、needs_review (已进入提交阶段、等人工
// 核查链接; 下一条用独立标签页发帖, 不会覆盖它的草稿, 且它本身永不
// 自动重提交)、posted / canceled (已终结)、draft / waiting_interval
// (未启用 / 只等间隔, 不占执行序列)。
// 未确认的任务 (needs_review / submissionAttemptedAt) 在任何情况
// 下都不自动重提交 —— 这条仍由 start() / tick / activate 的核查拦截保证,
// 本门的放行与否不改变它。
function pageQueueKey(jobOrPage) { return String(typeof jobOrPage === 'string' ? jobOrPage : jobOrPage?.page ?? ''); }
const PAGE_BLOCKING_STATUSES = new Set(['armed', 'running', 'awaiting_review', 'rechecking']);
const ACTIVE_CONCURRENT_STATUSES = new Set(['running', 'awaiting_review', 'rechecking']);
function formatReadyAtLocal(ms, timezone = 'Europe/Athens') {
  if (!Number.isFinite(Number(ms))) return '';
  try {
    return new Intl.DateTimeFormat('zh-CN', {timeZone: timezone || 'Europe/Athens', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}
function jobOrderKey(job) {
  const time = Date.parse(job.time || '');
  const created = Date.parse(job.created || '');
  return [Number.isFinite(time) ? time : 0, Number.isFinite(created) ? created : 0, String(job.id || '')];
}
function compareJobOrder(a, b) {
  const [ta, ca, ia] = jobOrderKey(a), [tb, cb, ib] = jobOrderKey(b);
  return ta - tb || ca - cb || (ia < ib ? -1 : ia > ib ? 1 : 0);
}
// V8.1.6: 立即执行的排队时间 (纯函数)。同一专页的任务从 nowMs 起
// 按间隔顺次排开 —— 首条立即执行, 后续按间隔延后 (改它们的
// time/arming), 而不是同时启动; 不同专页各自从 nowMs 起算, 可并行。
// V8.1.29: 支持专页级同时运行浏览器数 concurrencyByPage (>1 时每波并行 conc 条)。
function planStartNowTimes(jobs, nowMs, intervalMinutes, concurrencyByPage = null, options = {}) {
  const hasExplicit = intervalMinutes !== undefined && intervalMinutes !== null && Number.isFinite(Number(intervalMinutes));
  const explicitInterval = hasExplicit ? Number(intervalMinutes) : null;
  const fallbackInterval = Number.isFinite(Number(options?.fallbackIntervalMinutes)) ? Number(options.fallbackIntervalMinutes) : 0;
  const countByPage = new Map();
  const nextWaveTimeByPage = new Map();
  const sorted = [...(jobs || [])].sort(compareJobOrder);
  return sorted.map(job => {
    const key = pageQueueKey(job);
    const idx = countByPage.get(key) || 0;
    countByPage.set(key, idx + 1);
    const conc = Math.max(1, Math.trunc(Number(concurrencyByPage instanceof Map ? concurrencyByPage.get(key) : concurrencyByPage?.[key]) || 1));
    const wave = Math.floor(idx / conc);
    let timeMs = nowMs;
    if (wave > 0) {
      const own = job && job.intervalMinutes !== undefined && job.intervalMinutes !== null && job.intervalMinutes !== ''
        ? Number(job.intervalMinutes)
        : NaN;
      const eff = explicitInterval !== null ? explicitInterval : (Number.isFinite(own) && own >= 0 ? own : fallbackInterval);
      const stepMs = Number.isFinite(eff) && eff > 0 ? eff * 60000 : 0;
      const prevWaveMs = nextWaveTimeByPage.get(key) ?? nowMs;
      timeMs = idx % conc === 0 ? prevWaveMs + stepMs : prevWaveMs;
    }
    if (idx % conc === 0) nextWaveTimeByPage.set(key, timeMs);
    return {jobId: job.id, time: new Date(timeMs).toISOString(), timeMs};
  });
}
// V8.1.8: 同专页间隔从上一条完整任务的实际结束时间起算。
// intervalBaseAt = 发布完成 + 链接写入 + 发布后检查完成 + 浏览器
// 关闭并释放资源完成的那一刻 (browser.cjs finalizePublishTaskEnd 写,
// 任务实际结束时)。finishedAt 写在链接写入时 (browser.cjs 约 2004
// 行 savePublishedResult, 在关闭浏览器之前), 所以 finishedAt /
// published 只作旧任务 (没有 intervalBaseAt) 的回落, 不能作新任务
// 的起算点 —— 否则间隔会从“链接写入”起算, 比要求早几秒到几十秒
// (浏览器关闭耗时)。没有完成时间记录的旧任务不拦, 以免重启后的
// 旧数据卡住队列。返回 {blockedBy, readyAtMs, baseAtMs, baseField}。
function intervalReadyAtMs(baseMs, intervalMinutes) {
  const base = Number(baseMs), interval = Number(intervalMinutes);
  if (!Number.isFinite(base) || !Number.isFinite(interval) || interval <= 0) return null;
  return base + interval * 60000;
}
function findPageIntervalBlocker(job, jobs, nowMs, intervalMinutes, options = {}) {
  const interval = Number(intervalMinutes);
  if (!Number.isFinite(interval) || interval <= 0) return null;
  const key = pageQueueKey(job);
  const maxConcurrent = Math.max(1, Math.trunc(Number(options?.maxConcurrent) || 1));
  if (maxConcurrent > 1) {
    // V8.1.29: 专页配置了多浏览器并发 (>1) 时，只要当前同专页正在运行的
    // 浏览器数未达上限，到点即可直接用空闲账号启动下一个浏览器，不再被
    // 上一条其他账号的发布间隔拦住。
    const activeCount = (jobs || []).filter(o => o && o.id !== job.id && pageQueueKey(o) === key && ACTIVE_CONCURRENT_STATUSES.has(o.status)).length;
    if (activeCount < maxConcurrent) return null;
  }
  let latest = null, latestMs = -Infinity, latestField = '';
  for (const other of jobs || []) {
    if (other.id === job.id || pageQueueKey(other) !== key) continue;
    // V8.1.23: 已提交但链接待核查的任务也算“上一条已发出”，同专页间隔从它起算。
    if (other.status !== 'posted' && !(other.submissionAttemptedAt && ['needs_review', 'rechecking'].includes(other.status))) continue;
    // 起算点优先级: intervalBaseAt (关闭完成) > finishedAt (链接写入)
    // > published (提交时刻)。三者都没有的旧任务不参与。
    const candidates = [
      ['intervalBaseAt', Date.parse(other.intervalBaseAt || '')],
      ['finishedAt', Date.parse(other.finishedAt || '')],
      ['published', Date.parse(other.published || '')],
    ];
    let doneMs = -Infinity, field = '';
    for (const [name, ms] of candidates) if (Number.isFinite(ms)) { doneMs = ms; field = name; break; }
    if (!Number.isFinite(doneMs) || doneMs <= latestMs) continue;
    if (compareJobOrder(other, job) >= 0) continue;
    latest = other; latestMs = doneMs; latestField = field;
  }
  if (!latest) return null;
  const readyAtMs = latestMs + interval * 60000;
  return nowMs < readyAtMs ? {blockedBy: latest, readyAtMs, baseAtMs: latestMs, baseField: latestField} : null;
}
// 同一专页队列里排在 job 前面、且仍会占用该专页发布顺序的任务;
// 没有返回 null。maxConcurrent > 1 时允许同专页同时运行多达 maxConcurrent 个浏览器。
function findPageBlocker(job, jobs, maxConcurrent = 1) {
  const limit = Math.max(1, Math.trunc(Number(maxConcurrent) || 1));
  const key = pageQueueKey(job);
  if (limit <= 1) {
    let blocker = null;
    for (const other of jobs || []) {
      if (other.id === job.id || pageQueueKey(other) !== key) continue;
      if (!PAGE_BLOCKING_STATUSES.has(other.status)) continue;
      if (compareJobOrder(other, job) >= 0) continue;
      if (!blocker || compareJobOrder(other, blocker) < 0) blocker = other;
    }
    return blocker;
  }
  const active = [];
  const earlierBlocking = [];
  for (const other of jobs || []) {
    if (other.id === job.id || pageQueueKey(other) !== key) continue;
    if (ACTIVE_CONCURRENT_STATUSES.has(other.status)) active.push(other);
    if (PAGE_BLOCKING_STATUSES.has(other.status) && compareJobOrder(other, job) < 0) earlierBlocking.push(other);
  }
  if (active.length >= limit) {
    active.sort(compareJobOrder);
    return active[0];
  }
  if (earlierBlocking.length >= limit) {
    earlierBlocking.sort(compareJobOrder);
    return earlierBlocking[0];
  }
  return null;
}
// V8.1.7: 逾期判定 (纯函数)。返回 {action, overdueMs, windowMs}:
//   dispatch   未逾期, 或在补发窗口内 (含 overdueMaxMinutes===0 以外
//              的窗口) —— 按正常队列执行。
//   confirm    超过窗口且 policy==='confirm' —— 改 paused 等人工确认。
//   reschedule 超过窗口且 policy==='reschedule' —— 按间隔顺延。
//   skip       超过窗口且 policy==='skip' —— 取消。
//   never      已提交过 (submissionAttemptedAt) —— 绝不自动重发, tick
//              与 start/activate 的所有自动领取路径都先查这一项。
// overdueMaxMinutes===0 表示不补发: 任何已逾期的任务都走 policy。
function resolveOverdue(job, nowMs, settings = {}) {
  const {overdueMaxMinutes, overduePolicy} = resolveOverdueSettings(settings);
  const timeMs = Date.parse(job?.time || '');
  if (!Number.isFinite(timeMs)) return {action: 'never', reason: '排帖时间无效。', overdueMs: 0, windowMs: 0};
  if (job?.submissionAttemptedAt) return {action: 'never', reason: '已进入发布提交阶段, 请先核查真实链接, 不能自动重发。', overdueMs: nowMs - timeMs, windowMs: overdueMaxMinutes * 60000};
  const overdueMs = nowMs - timeMs;
  const windowMs = overdueMaxMinutes * 60000;
  if (overdueMs <= 0) return {action: 'dispatch', overdueMs, windowMs};
  if (overdueMs <= windowMs) return {action: 'dispatch', overdueMs, windowMs};
  return {action: overduePolicy, overdueMs, windowMs};
}
// V8.1.7: 逾期顺延的下一个可用槽 (纯函数)。从 nowMs 起, 按间隔步进找
// 该专页未被其他未完成任务占用的时刻; 间隔为 0 时用 1 分钟步进。
// V8.1.11 C1 路 (P1-5 补齐): 顺延下限不得早于同专页上一条已发布
// 任务的完成时间 + 间隔 —— 起算点与 findPageIntervalBlocker 同
// 口径 (intervalBaseAt > finishedAt > published), 否则顺延后的
// 时间仍会被 tick 的间隔阻塞拦下 (显示时间与实际开始时间脱节)。
// 返回 {time, timeMs} (UTC ISO)。调用方写回 job.time 并标 autoDelayed。
function nextAvailableSlot(job, jobs, nowMs, intervalMinutes) {
  const interval = Number(intervalMinutes);
  const stepMs = Number.isFinite(interval) && interval > 0 ? interval * 60000 : 60000;
  const intervalMs = Number.isFinite(interval) && interval > 0 ? interval * 60000 : 0;
  const key = pageQueueKey(job);
  const occupied = new Set();
  let floorMs = Number(nowMs);
  for (const other of jobs || []) {
    if (other.id === job.id || pageQueueKey(other) !== key) continue;
    if (['canceled', 'posted'].includes(other.status)) {
      // 已发布任务的完成时间是间隔下限 (只看排在 job 前面的任务)。
      if (other.status === 'posted' && compareJobOrder(other, job) < 0) {
        const doneMs = [Date.parse(other.intervalBaseAt || ''), Date.parse(other.finishedAt || ''), Date.parse(other.published || '')].find(ms => Number.isFinite(ms));
        if (Number.isFinite(doneMs)) floorMs = Math.max(floorMs, doneMs + intervalMs);
      }
      continue;
    }
    const ms = Date.parse(other.time || '');
    if (Number.isFinite(ms)) occupied.add(ms);
  }
  let candidate = floorMs, guard = 0;
  while (occupied.has(candidate) && guard++ < 100000) candidate += stepMs;
  return {time: new Date(candidate).toISOString(), timeMs: candidate};
}
// 任务是否可被 tick 派发: 状态在 DUE_STATUSES、时间已到、从未提交过、
// 且 (armed 本身即已启用; queued/waiting_interval 须携带 armedAt ——
// 旧版遗留的 queued 无 armedAt, 须经 activate-legacy 确认, 见文件头)。
function isDispatchableJob(job, nowMs) {
  if (!job || !DUE_STATUSES.has(job.status)) return false;
  if (job.submissionAttemptedAt) return false;
  const timeMs = Date.parse(job.time || '');
  if (!Number.isFinite(timeMs)) return false;
  const retryMs = job.retryPending && job.retryAt ? Date.parse(job.retryAt) : NaN;
  const effectiveMs = Number.isFinite(retryMs) ? Math.min(timeMs, retryMs) : timeMs;
  if (effectiveMs > nowMs) return false;
  if (job.status !== 'armed' && !job.armedAt) return false;
  return true;
}

function createScheduler({store, browser, emit = () => {}, now = Date.now, intervalMs = SCHEDULER_INTERVAL_MS_DEFAULT, autoTick = true, logger = null, version = '', watchdogThreshold = WATCHDOG_MAX_CONSECUTIVE_FAILURES, idleLogEvery = IDLE_LOG_EVERY_SCANS}) {
  let closed = false, ticking = false;
  let timer = null;
  let tickCount = 0;
  let lastTickAtMs = null, lastTickStartedMs = null;
  let lastTickAt = null, nextTickAt = null, lastScan = null, lastError = null;
  let consecutiveFailures = 0;
  let enabledOverride = null; // null = 跟随 settings.schedulerEnabled
  let disabledLogged = false;
  let lastEmittedWaiting = '';
  const overdueNeverLogged = new Set(); // 已提交任务每 job 只警告一次, 不每 5 秒刷屏
  const inFlight = new Set();
  // V8.1.23: 调度器自己排队延后的任务（同专页间隔、账号忙等）不算“逾期”，
  // 只有软件关闭 / 电脑休眠造成的延误才走逾期策略。
  const seenDue = new Set();
  const log = {
    info(event, message) { try { logger?.info?.(event, message); } catch {} },
    warn(event, message) { try { logger?.warn?.(event, message); } catch {} },
    error(event, error) { try { logger?.error?.(event, error); } catch {} },
    detailed(ctx) {
      try {
        if (logger?.logErrorDetailed) logger.logErrorDetailed({version: version || undefined, sourceFile: 'src/main/scheduler.cjs', ...ctx});
        else if (logger?.error) logger.error(ctx.event || '调度器错误', ctx.error || ctx.message || '');
      } catch {}
    },
  };
  function effectiveEnabled(settings) {
    if (enabledOverride !== null) return enabledOverride;
    return (settings || {}).schedulerEnabled !== false;
  }
  function rebuildTimer(reason) {
    if (closed || !autoTick) return;
    try { if (timer) clearInterval(timer); } catch {}
    timer = setInterval(() => { scheduler.tick().catch(err => { consecutiveFailures += 1; log.detailed({event: '调度器定时器异常', error: err, message: String(err?.message || err)}); }); }, intervalMs);
    timer?.unref?.();
    nextTickAt = new Date(now() + intervalMs).toISOString();
    log.warn('调度器定时器已重建', JSON.stringify({reason: String(reason || ''), intervalMs, consecutiveFailures}));
  }
  // V8.1.7: 重启恢复只处理“执行中被打断”的任务, 不再把 armed 改 paused。
  // running / rechecking -> needs_review (须核查真实页面, 不能自动重发);
  // armed 保持 armed, 下一次 tick 到时间即自动派发; queued / paused /
  // failed / draft 保持原样。
  const bootState = store.read();
  const interrupted = bootState.jobs.filter(j => ['running', 'rechecking'].includes(j.status));
  const restoredArmed = bootState.jobs.filter(j => j.status === 'armed').length;
  if (interrupted.length) store.update('重启后核查中断的排帖', s => { for (const j of s.jobs) {
    if (j.status === 'running' && j.submissionAttemptedAt) { j.status = 'needs_review'; j.error = '软件重启前任务正在执行，请核查实际页面后回填链接，不能自动重发。'; }
    else if (j.status === 'running') { j.status = 'failed'; j.error = '软件重启前任务正在发布前准备（尚未提交），可直接重新执行。'; }
    else if (j.status === 'rechecking') { j.status = 'needs_review'; j.error = '软件重启前正在重新核查链接，请重新核查或手动回填，不会重发。'; }
  } });
  log.info('调度器初始化成功', JSON.stringify({version: version || '', intervalMs, autoTick, restoredArmed, interrupted: interrupted.length, jobId: interrupted.map(j => j.id).join(',') || undefined}));

  const scheduler = {
    start(ids, {immediate = false, intervalMinutes = undefined, bypassInterval = false} = {}) {
      if (closed) throw Error('排帖调度器已关闭。');
      const wanted = [...new Set(ids || [])]; if (!wanted.length) throw Error('请选择要启动的排帖。');
      const s = store.read(), selected = wanted.map(id => s.jobs.find(j => j.id === id));
      if (selected.some(j => !j)) throw Error('所选排帖不存在。');
      // Validate each job on its own: one bad job must not silently cancel
      // the whole batch. Invalid jobs keep their reason on the job row.
      // V8.1.7: start() 是手动提前启用 / 重新启用入口, 接受 draft /
      // paused / failed / queued / waiting_interval / armed (armed 本已
      // 启用, 幂等通过); running/posted/canceled/needs_review/
      // awaiting_review/rechecking 不接受。submissionAttemptedAt 在所有
      // 自动领取路径上都拦截, 这里也不例外。
      const failed = [], armed = [];
      for (const j of selected) {
        let reason = '';
        if (j.submissionAttemptedAt) reason = '这个任务曾进入发布提交阶段，请先核查真实链接，不允许直接重试。';
        // V8.1.11 C1 路: 拒绝原因按状态区分 (旧测试只锁定待核查文案
        // 含“待核查/核查”、review 模式整批抛错, 文案细化不破锁):
        // awaiting_manual (等待人工操作) 只能人工登记链接或取消,
        // 绝不能由调度器/立即执行派发; needs_review 等待核查同理。
        else if (j.status === 'awaiting_manual') reason = '等待人工操作的任务不能启动：请先在插件里发完并登记真实链接，或取消后重新安排。';
        else if (['needs_review', 'awaiting_review', 'rechecking'].includes(j.status)) reason = '待核查的任务需要先确认实际发布结果，不能直接启动。';
        else if (!['draft', 'queued', 'paused', 'failed', 'waiting_interval', 'armed'].includes(j.status)) reason = '只能启动草稿、排队等待、暂停、失败、等待间隔或已启用的任务；待核查的任务需要先确认实际发布结果。';
        else if (!Number.isFinite(Date.parse(j.time))) reason = '排帖时间无效。';
        else if (!((Array.isArray(j.accounts) && j.accounts.length ? j.accounts : [j.account]).some(id => s.bindings.some(b => b.page === j.page && b.account === id)))) reason = '请先完成专页与账号绑定。';
        else if (j.target !== '@page' && !s.pools.some(p => p.page === j.page && p.group === j.target && p.enabled !== false)) reason = '目标小组不在专页启用的小组池中。';
        else if (j.allowRepeat !== true && s.records.some(r => r.post === j.post && r.target === j.target)) reason = !s.records.some(r => r.page === j.page && r.post === j.post && r.target === j.target) ? (j.target === '@page' ? '这条帖文已由其他专页发过专页主页（每个帖文只能由一个专页发布），不再发布。' : '这条帖文已由其他专页发到这个小组，为避免重复不再发布。') : '所选排帖中包含已经发布的组合。';
        else if (j.allowRepeat === true && s.records.some(r => r.contentSnapshot?.jobId === j.id)) reason = '这条重复排帖任务已发布并登记链接。';
        if (reason) failed.push({id: j.id, error: reason}); else armed.push(j.id);
      }
      if (armed.length) store.update('启动排帖', state => {
        for (const j of state.jobs) {
          if (!armed.includes(j.id)) continue;
          j.status = 'armed';
          j.armedAt = j.armedAt || new Date(now()).toISOString();
          j.error = '';
          j.delayReason = '';
          j.delayUntil = '';
          j.restrictedReason = '';
          j.retryPending = false;
          j.retryAt = '';
          j.autoRetryCanceled = false;
          j.overdueAckAt = new Date(now()).toISOString();
          const curAcc = (state.accounts || []).find(a => a.id === j.account);
          if (curAcc && isAccountInCooldown(curAcc)) {
            const healthy = rankHealthyAccountsForPage(j.page, state);
            if (healthy.length) {
              j.account = healthy[0].id;
              j.accounts = healthy.map(a => a.id);
            }
          }
        }
      });
      // V8.1.6: 立即执行按专页顺次排开 (修 V8.1.5 压平时间的遗留)。
      // 同专页首条取现在, 后续按默认专页间隔延后; 不同专页各自从
      // 现在起算。非立即启动 (定时启动) 不改时间。
      if (immediate && armed.length) {
        // V8.1.6/V8.1.43/V8.1.95: 界面显式传入 intervalMinutes 时优先使用；未传时优先尊重每条
        // 任务自带的 intervalMinutes，再回落配置中心默认值。若为立即发布且要求 bypassInterval，
        // 为首波立即任务打上一次性跳过历史间隔标记，确保点击「立即发布」立刻弹浏览器执行。
        const snap = store.read();
        const hasExplicit = intervalMinutes !== undefined && intervalMinutes !== null && Number.isFinite(Number(intervalMinutes));
        const fallbackInterval = resolveDefaultPageInterval(snap.settings || {});
        const concMap = new Map();
        for (const p of snap.pages || []) concMap.set(String(p.id), resolvePageMaxConcurrent(p.id, snap));
        const startNowMs = now();
        const planned = planStartNowTimes(snap.jobs.filter(j => armed.includes(j.id)), startNowMs, hasExplicit ? Number(intervalMinutes) : null, concMap, {fallbackIntervalMinutes: fallbackInterval});
        const byId = new Map(planned.map(p => [p.jobId, p]));
        store.update('立即执行按专页间隔排开', state => {
          for (const j of state.jobs) {
            const p = byId.get(j.id);
            if (!p) continue;
            j.time = p.time;
            if (bypassInterval && p.timeMs <= startNowMs + 1000) {
              j.bypassPageIntervalOnce = true;
            }
          }
        });
      }
      if (failed.length) store.update('排帖启动未通过', state => { for (const f of failed) { const row = state.jobs.find(j => j.id === f.id); if (row) row.error = f.error; } });
      log.info('排帖已启动', JSON.stringify({jobIds: armed, failed: failed.map(f => f.id), bypassInterval: Boolean(bypassInterval)}));
      emit({type: 'scheduler'}); queueMicrotask(() => scheduler.tick(bypassInterval ? {forceImmediateIds: armed} : undefined));
      if (!armed.length) throw Error(failed[0]?.error || '所选排帖无法启动。');
      return {started: armed.length, failed};
    },
    startNow(ids, intervalMinutes, opts = {}) {
      const all = store.read().jobs.filter(j => (ids || []).includes(j.id));
      if (all.some(j => j.mode !== 'automatic')) throw Error('立即执行只适用于自动发布任务；请先明确修改旧人工确认任务。');
      return scheduler.start(ids, {immediate: true, intervalMinutes, bypassInterval: Boolean(opts && opts.bypassInterval)});
    },
    pause(ids) {
      const wanted = new Set(ids || []);
      for (const task of browser.listTasks()) if (task.type === 'publish' && wanted.has(task.jobId) && ['queued', 'running'].includes(task.status)) browser.cancel(task.id || task.taskId);
      store.update('暂停排帖', s => { for (const j of s.jobs) if (wanted.has(j.id) && ['queued', 'armed', 'waiting_interval', 'running'].includes(j.status)) {
        j.status = j.submissionAttemptedAt ? 'needs_review' : 'paused'; j.error = j.submissionAttemptedAt ? '已经进入提交阶段，需要核查实际发布结果。' : '任务已暂停'; j.delayReason = ''; j.delayUntil = ''; j.retryPending = false; j.retryAt = '';
      } });
      emit({type: 'scheduler'}); return {paused: wanted.size};
    },
    // 调度器总开关 (设置键 schedulerEnabled, 默认 true)。关闭时 tick
    // 跳过派发并在 getStatus 里报 paused; 开启后立即 tick 一次。
    // 改设置立即生效, 不重启: main.cjs 在 settings:save 后调 setEnabled。
    setEnabled(enabled) {
      const next = enabled !== false;
      enabledOverride = next;
      disabledLogged = false;
      log.info('调度器总开关', JSON.stringify({schedulerEnabled: next}));
      if (next && !closed) queueMicrotask(() => scheduler.tick());
      emit({type: 'scheduler'});
      return {schedulerEnabled: next};
    },
    getStatus() {
      const s = store.read();
      const settings = s.settings || {};
      const enabled = effectiveEnabled(settings);
      const nowMs = now();
      const overdue = resolveOverdueSettings(settings);
      const dueJobs = s.jobs.filter(j => isDispatchableJob(j, nowMs));
      const overdueCount = dueJobs.filter(j => {
        const r = resolveOverdue(j, nowMs, settings);
        return r.action !== 'dispatch';
      }).length;
      return {
        running: !closed && autoTick && !!timer,
        paused: closed || !enabled,
        schedulerEnabled: enabled,
        intervalMs,
        lastTickAt,
        nextTickAt,
        lastScan: lastScan ? structuredClone(lastScan) : null,
        dueCount: dueJobs.length,
        runningCount: s.jobs.filter(j => j.status === 'running').length,
        queuedCount: s.jobs.filter(j => j.status === 'queued').length,
        overdueCount,
        needsReviewCount: s.jobs.filter(j => j.status === 'needs_review').length,
        armedCount: s.jobs.filter(j => j.status === 'armed').length,
        draftCount: s.jobs.filter(j => j.status === 'draft').length,
        error: lastError,
        consecutiveFailures,
        inFlightCount: inFlight.size,
        overdueMaxMinutes: overdue.overdueMaxMinutes,
        overduePolicy: overdue.overduePolicy,
      };
    },
    // 仅供测试 / 诊断: 暴露内存 in-flight 集合大小 (不暴露任务 ID 列表
    // 以外的状态; getStatus 已有 inFlightCount)。
    inFlightIds() { return [...inFlight]; },
    async tick(tickOpts = {}) {
      if (closed || ticking) return;
      ticking = true;
      const forceImmediateSet = Array.isArray(tickOpts?.forceImmediateIds) && tickOpts.forceImmediateIds.length
        ? new Set(tickOpts.forceImmediateIds.map(String))
        : null;
      const tickStartedMs = now();
      tickCount += 1;
      try {
        // 休眠恢复: 上次 tick 距今远大于扫描间隔, 记一条日志并走正常
        // 逾期逻辑 (下面的 resolveOverdue 会处理积压任务)。
        const sleptSinceLastTick = lastTickStartedMs !== null && tickStartedMs - lastTickStartedMs > SLEEP_GAP_MS;
        if (sleptSinceLastTick) {
          log.warn('调度器可能从休眠恢复', JSON.stringify({gapMs: tickStartedMs - lastTickStartedMs, intervalMs, sourceFile: 'src/main/scheduler.cjs'}));
        }
        lastTickStartedMs = tickStartedMs;
        lastTickAtMs = tickStartedMs;
        const s = store.read();
        const settings = s.settings || {};
        const scan = {at: new Date(tickStartedMs).toISOString(), due: 0, dispatched: 0, failed: 0, blockedPage: 0, blockedInterval: 0, blockedAccount: 0, blockedSlots: 0, overdueConfirm: 0, overdueReschedule: 0, overdueSkip: 0, overdueNever: 0, skipped: 0, disabled: false};
        const schedulerDisabled = !effectiveEnabled(settings);
        if (schedulerDisabled && !forceImmediateSet) {
          scan.disabled = true;
          lastScan = scan;
          lastTickAt = scan.at;
          nextTickAt = new Date(tickStartedMs + intervalMs).toISOString();
          if (!disabledLogged) { disabledLogged = true; log.info('调度器已暂停 (总开关关闭)', JSON.stringify({intervalMs})); }
          return;
        }
        if (!schedulerDisabled) disabledLogged = false;
        const nowMs = tickStartedMs;
        const overdueSettings = resolveOverdueSettings(settings);
        // --- 逾期处理 (先于派发; 已提交过的任务绝不自动重发) ---
        const candidates = s.jobs.filter(j => DUE_STATUSES.has(j.status) && !j.retryPending && Number.isFinite(Date.parse(j.time || '')) && Date.parse(j.time) <= nowMs).sort(compareJobOrder);
        scan.due = candidates.length;
        for (const job of candidates) {
          if (seenDue.has(job.id) && !sleptSinceLastTick) continue;
          // 用户手动启动 / 恢复过的任务已确认要发，不再因计划时间已过而被逾期策略暂停或取消。
          if (job.overdueAckAt && Date.parse(job.overdueAckAt) >= Date.parse(job.time || '')) continue;
          const decision = resolveOverdue(job, nowMs, settings);
          if (decision.action === 'dispatch') continue;
          if (decision.action === 'never') { scan.overdueNever += 1; if (!overdueNeverLogged.has(job.id)) { overdueNeverLogged.add(job.id); log.warn('逾期任务不自动重发', JSON.stringify({jobId: job.id, reason: decision.reason})); } continue; }
          const pageInterval = resolveJobPageInterval(job, settings);
          if (decision.action === 'confirm') {
            scan.overdueConfirm += 1;
            setJobFields(job.id, {status: 'paused', error: '已逾期，等待人工确认', delayReason: '已逾期超过补发窗口 (' + overdueSettings.overdueMaxMinutes + ' 分钟)，等待人工确认。'});
            log.warn('逾期任务等人工确认', JSON.stringify({jobId: job.id, overdueMs: decision.overdueMs, windowMs: decision.windowMs}));
          } else if (decision.action === 'reschedule') {
            scan.overdueReschedule += 1;
            const slot = nextAvailableSlot(job, store.read().jobs, nowMs, pageInterval);
            setJobFields(job.id, {status: 'armed', time: slot.time, autoDelayed: true, autoDelayReason: '已逾期，按间隔顺延至 ' + slot.time + '。', delayReason: '已逾期，按间隔顺延至 ' + slot.time + '。', delayUntil: slot.time, error: ''});
            log.info('逾期任务已顺延', JSON.stringify({jobId: job.id, time: slot.time}));
          } else if (decision.action === 'skip') {
            scan.overdueSkip += 1;
            setJobFields(job.id, {status: 'canceled', error: '已逾期未补发，已取消', delayReason: '已逾期超过补发窗口，按 skip 策略取消。'});
            log.warn('逾期任务已取消', JSON.stringify({jobId: job.id, overdueMs: decision.overdueMs}));
          }
        }
        for (const j of candidates) seenDue.add(j.id);
        // V8.1.23: 浏览器任务已经结束、但排帖仍停在“执行中”的任务（异常退出）及时纠正，
        // 否则同专页后面的任务会一直被它挡住直到重启。已提交过的进待核查，绝不重发。
        try {
          const liveJobIds = new Set((typeof browser.listTasks === 'function' ? browser.listTasks() : []).filter(t => t && t.jobId && ['queued', 'running'].includes(t.status)).map(t => t.jobId));
          for (const j of store.read().jobs) {
            if (j.status !== 'running' || liveJobIds.has(j.id) || inFlight.has(j.id)) continue;
            const since = Date.parse(j.updated || j.startedAt || '');
            if (!Number.isFinite(since) || nowMs - since < 120000) continue;
            setJobFields(j.id, j.submissionAttemptedAt ? {status: 'needs_review', error: '浏览器任务已结束但状态未落定，请核查实际发布结果，不会重发。'} : {status: 'failed', error: '浏览器任务异常结束，未提交，可重新执行。'});
            log.warn('纠正卡住的执行中任务', JSON.stringify({jobId: j.id, submitted: !!j.submissionAttemptedAt}));
          }
        } catch (error) { log.warn('执行中任务核对失败', String(error?.message || error)); }
        // V8.1.33: 失败排帖自动进入换号重试倒计时 —— 提交前失败且未触达最大重试次数时，
        // 若同专页存在其他可正常发帖的健康绑定账号，自动排入配置中心设定的重试倒计时，
        // 倒计时结束后优先由近期发送成功的正常账号接手继续发布，不再将失败帖文搁置不管。
        try {
          const retryCfg = resolveFailedJobRetrySettings(settings);
          if (retryCfg.enabled) {
            const curState = store.read();
            const recoverableFailed = (curState.jobs || []).filter(j =>
              j && j.status === 'failed'
              && !j.submissionAttemptedAt
              && (Number(j.retryCount) || 0) < retryCfg.maxRetries
              && isRetryablePublishFailure(j, j.error)
            );
            for (const fj of recoverableFailed) {
              const prevFailed = Array.isArray(fj.failedAccounts) ? fj.failedAccounts : [];
              const excludeIds = [...new Set([...prevFailed, fj.account].filter(Boolean))];
              const healthyAlternatives = rankHealthyAccountsForPage(fj.page, curState, {excludeAccountIds: excludeIds});
              if (!healthyAlternatives.length) continue;
              const chosen = healthyAlternatives[0];
              const oldAccName = (curState.accounts || []).find(a => a.id === fj.account)?.name || fj.account || '原账号';
              const retryAt = new Date(nowMs + retryCfg.delayMinutes * 60000).toISOString();
              const nowIso = new Date(nowMs).toISOString();
              setJobFields(fj.id, {
                status: 'waiting_interval',
                retryPending: true,
                retryAt,
                delayUntil: retryAt,
                armedAt: fj.armedAt || nowIso,
                overdueAckAt: nowIso,
                retryCount: (Number(fj.retryCount) || 0) + 1,
                failedAccounts: excludeIds,
                account: chosen.id,
                accounts: healthyAlternatives.map(a => a.id),
                lastFailureError: String(fj.error || '').slice(0, 220),
                delayReason: `失败换号重试倒计时：原账号「${oldAccName}」发帖失败，${retryAt} 后自动换用可正常发帖账号「${chosen.name || chosen.id}」继续发帖`,
                error: '',
              });
              log.info('失败排帖已进入换号重试倒计时', JSON.stringify({
                jobId: fj.id,
                page: fj.page,
                fromAccount: fj.account,
                toAccount: chosen.id,
                toAccountName: chosen.name || chosen.id,
                retryAt,
                retryDelayMinutes: retryCfg.delayMinutes,
                retryCount: (Number(fj.retryCount) || 0) + 1,
                sourceFile: 'src/main/scheduler.cjs',
              }));
            }
          }
        } catch (error) { log.warn('失败排帖重试倒计时检查异常', String(error?.message || error)); }
        // --- 派发: 到期、已启用、从未提交过的任务 ---
        const due = store.read().jobs.filter(j => isDispatchableJob(j, nowMs) && (!schedulerDisabled || (forceImmediateSet && forceImmediateSet.has(String(j.id))))).sort(compareJobOrder);
        scan.due = due.length;
        // Block only the account that is actually busy. A login or publish
        // task on one account must never starve a different account's jobs,
        // and a waiting job must say so instead of going silently quiet.
        // One tick dispatches EVERY due job that has a free candidate
        // account; the browser queue underneath caps real concurrency at
        // maxBrowsers and holds the rest in FIFO order, so dispatching
        // here never starts more browsers than configured.
        const candidatesFor = j => (Array.isArray(j.accounts) && j.accounts.length ? j.accounts : [j.account]);
        // V8.1.6: 放行以 queue.maxBrowsers 为准 (与 browser-queue 同一
        // 上限, 配置改动立即生效)。browser.listTasks 里正在跑的任务
        // 占名额; 本轮已派发的也计入, 超量只排队, 不超发。
        const maxBrowsers = effectiveMaxBrowsersForState(s);
        let dispatched = 0;
        const pageBlocked = [];
        const intervalBlocked = [];
        for (const job of due) {
          // 同一任务不重复领取: 内存 in-flight 去重 (同一进程内 tick
          // 重入 / 定时器重叠时同一任务只领一次)。
          if (inFlight.has(job.id)) { scan.skipped += 1; continue; }
          // V8.1.33: 失败换号重试倒计时尚未到期，继续等待倒计时结束，不提前派发
          if (job.retryPending && job.retryAt) {
            const retryAtMs = Date.parse(job.retryAt);
            if (Number.isFinite(retryAtMs) && nowMs < retryAtMs) {
              scan.blockedInterval += 1;
              intervalBlocked.push({id: job.id, page: job.page, blockedBy: 'failed-retry', readyAt: job.retryAt});
              continue;
            }
          }
          const liveState = store.read();
          const pageMaxConcurrent = resolvePageMaxConcurrent(job.page, liveState);
          const jobPageInterval = resolveJobPageInterval(job, liveState.settings || s.settings || {});
          // V8.1.29: 同专页并发控制。pageMaxConcurrent === 1 时保持串行队列与间隔；
          // pageMaxConcurrent > 1 时，只要该专页当前运行数未达上限且有空闲账号，即可并行启动。
          const blocker = findPageBlocker(job, liveState.jobs, pageMaxConcurrent);
          if (blocker) {
            scan.blockedPage += 1;
            pageBlocked.push({id: job.id, page: job.page, blockedBy: blocker.id, blockedByStatus: blocker.status});
            setJobFields(job.id, {delayReason: pageMaxConcurrent > 1 ? `等待同专页并发名额（当前同时运行上限 ${pageMaxConcurrent} 个浏览器，前一条完成后自动继续）。` : '等待同专页前一条任务完成 (任务 ' + blocker.id + '，状态 ' + blocker.status + '，完成后自动继续)。'});
            log.info('到期任务等待同专页队列', JSON.stringify({jobId: job.id, blockedBy: blocker.id, blockedByStatus: blocker.status, pageMaxConcurrent}));
            continue;
          }
          const intervalBlocker = job.bypassPageIntervalOnce === true
            ? null
            : findPageIntervalBlocker(job, liveState.jobs, nowMs, jobPageInterval, {maxConcurrent: pageMaxConcurrent});
          if (intervalBlocker) {
            scan.blockedInterval += 1;
            intervalBlocked.push({id: job.id, page: job.page, blockedBy: intervalBlocker.blockedBy.id, readyAt: new Date(intervalBlocker.readyAtMs).toISOString()});
            // V8.1.8/V8.1.29/V8.1.43: 被间隔拦住原地等 readyAt，到了由 tick 自动派发；
            // 间隔优先使用任务自身保存的 intervalMinutes，再回落配置中心默认间隔。
            setJobFields(job.id, {status: 'waiting_interval', retryPending: false, retryAt: '', delayReason: '等待同专页发布间隔，' + new Date(intervalBlocker.readyAtMs).toISOString() + ' 后自动继续发布。', delayUntil: new Date(intervalBlocker.readyAtMs).toISOString()});
            log.info('到期任务等待发布间隔', JSON.stringify({jobId: job.id, blockedBy: intervalBlocker.blockedBy.id, intervalMinutes: jobPageInterval, intervalBaseAt: new Date(intervalBlocker.baseAtMs).toISOString(), baseField: intervalBlocker.baseField, readyAt: new Date(intervalBlocker.readyAtMs).toISOString(), nextReadyAt: new Date(intervalBlocker.readyAtMs).toISOString()}));
            continue;
          }
          // 并发上限: 正在跑的浏览器任务数已满时, 剩余到期任务排队（手动极速读链/重核查不占发布名额）。
          const running = browser.listTasks().filter(t => ['queued', 'running'].includes(t.status) && !['recover-link', 'recheck-link'].includes(t.type));
          const runningNow = running.length;
          if (runningNow >= maxBrowsers) {
            scan.blockedSlots += 1;
            setJobFields(job.id, {status: 'queued', retryPending: false, retryAt: '', delayReason: '等待浏览器资源：同时运行已达上限 (' + maxBrowsers + ' 个)。'});
            break;
          }
          const busyAccounts = new Set(running.flatMap(t => t.accountIds || [t.accountId]).filter(Boolean));
          // A running task that names no account is treated as blocking every
          // account: it is safer to wait than to drive two browsers at once.
          const unknownBusy = running.some(t => !(t.accountIds || [t.accountId]).some(Boolean));
          const isHealthyAccount = id => {
            const acc = (liveState.accounts || []).find(a => a.id === id);
            if (!acc) return true; // 兼容精简测试夹具（未列 accounts 时按原样放行）
            return acc.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(acc.status || ''));
          };
          const rawCandidateList = candidatesFor(job).filter(Boolean);
          let candidateList = rawCandidateList.filter(isHealthyAccount);
          // V8.1.32/V8.1.33: 若排帖原定账号已进入受限冷却期，自动按“可正常发帖成功账号优先”
          // 从同专页其他健康绑定账号中接棒发送，绝不再唤醒受限冷却中的账号。
          if (!candidateList.length && rawCandidateList.length) {
            const rankedHealthy = rankHealthyAccountsForPage(job.page, liveState);
            const uniqueHealthy = rankedHealthy.map(a => a.id);
            if (uniqueHealthy.length) {
              candidateList = uniqueHealthy;
              setJobFields(job.id, {account: uniqueHealthy[0], accounts: uniqueHealthy});
              log.info('受限冷却账号排帖自动转移至同专页正常账号', JSON.stringify({jobId: job.id, page: job.page, fromAccounts: rawCandidateList, toAccounts: uniqueHealthy}));
            } else {
              scan.blockedAccount += 1;
              setJobFields(job.id, {status: 'paused', retryPending: false, retryAt: '', delayReason: '', delayUntil: '', error: '该专页所有绑定账号均处于受限冷却期（待人工恢复），已停止自动派发。'});
              log.warn('专页全部绑定账号处于受限冷却期', JSON.stringify({jobId: job.id, page: job.page, restrictedAccounts: rawCandidateList}));
              continue;
            }
          }
          let freeAccount = candidateList.find(id => !busyAccounts.has(id)) || '';
          // V8.1.34: 真人化会话保活与单号 3–4 帖（随机 2–5 帖）自然轮换：
          // 1）若同专页已有打开且未满随机连发上限的健康账号（warmAccountIds），紧挨排帖直接复用该已热浏览器，不反复开关；
          // 2）若原定账号刚完成本轮随机连发（rotatedOutAccountIds）且同专页存在其他空闲健康账号，自动自然轮换到其他正常账号。
          if (!unknownBusy && settings.humanLikeSession !== false && typeof browser.getSessionHints === 'function') {
            try {
              const hints = browser.getSessionHints(job.page) || {};
              const pageHealthyAll = rankHealthyAccountsForPage(job.page, liveState).map(a => a.id);
              const freeHealthyPool = pageHealthyAll.filter(id => !busyAccounts.has(id));
              const warmFree = (hints.warmAccountIds || []).find(id => freeHealthyPool.includes(id));
              if (warmFree && warmFree !== freeAccount) {
                freeAccount = warmFree;
                const nextChain = [warmFree, ...freeHealthyPool.filter(id => id !== warmFree)];
                setJobFields(job.id, {account: warmFree, accounts: nextChain});
                log.info('真人化会话保活：紧挨排帖复用已打开的健康账号浏览器', JSON.stringify({jobId: job.id, page: job.page, warmAccount: warmFree}));
              } else if (freeAccount && (hints.rotatedOutAccountIds || []).includes(freeAccount)) {
                const freshAlternatives = freeHealthyPool.filter(id => id !== freeAccount && !(hints.rotatedOutAccountIds || []).includes(id));
                if (freshAlternatives.length) {
                  // 在前 3 个健康账号里随机抽一个，避免固定 A→B→A 机械循环
                  const topSlice = freshAlternatives.slice(0, Math.min(3, freshAlternatives.length));
                  const rotatedTo = topSlice[Math.floor(Math.random() * topSlice.length)];
                  freeAccount = rotatedTo;
                  const nextChain = [rotatedTo, ...freeHealthyPool.filter(id => id !== rotatedTo)];
                  setJobFields(job.id, {account: rotatedTo, accounts: nextChain});
                  log.info('真人化账号轮换：上一账号本轮连发结束，自动换用同专页其他正常账号', JSON.stringify({jobId: job.id, page: job.page, toAccount: rotatedTo}));
                }
              }
            } catch {}
          }
          if (unknownBusy || !freeAccount) {
            scan.blockedAccount += 1;
            setJobFields(job.id, {status: 'queued', retryPending: false, retryAt: '', delayReason: '等待浏览器资源：账号 ' + candidateList.join('、') + ' 的浏览器任务仍在运行。'});
            log.info('到期任务等待浏览器资源', JSON.stringify({jobId: job.id, accounts: candidateList}));
            continue;
          }
          inFlight.add(job.id);
          try {
            setJobFields(job.id, {status: 'armed', startedAt: new Date(now()).toISOString(), armedAt: job.armedAt || new Date(now()).toISOString(), retryPending: false, retryAt: '', delayReason: '', delayUntil: '', bypassPageIntervalOnce: false});
            const prepareOpts = {submit: job.mode === 'automatic'};
            if (freeAccount && freeAccount !== job.account) prepareOpts.accountId = freeAccount;
            browser.prepare(job.id, prepareOpts);
            dispatched += 1;
            scan.dispatched += 1;
            log.info('到期任务已派发', JSON.stringify({jobId: job.id, page: job.page, target: job.target, account: freeAccount, mode: job.mode, submit: job.mode === 'automatic'}));
          } catch (err) {
            scan.failed += 1;
            log.detailed({event: '排帖准备未完成', error: err, jobId: job.id, phase: 'tick-dispatch', accountId: job.account || null, pageId: job.page || null, groupId: job.target && job.target !== '@page' ? job.target : null, expected: '到期任务进入浏览器准备', actual: String(err?.message || err).slice(0, 280), stack: err?.stack || null, message: String(err?.message || '任务未能启动，请检查账号、素材和绑定')});
            try {
              const live = store.read().jobs.find(j => j.id === job.id);
              if (live && !live.submissionAttemptedAt && ['armed', 'queued', 'waiting_interval'].includes(live.status)) {
                setJobFields(job.id, {status: 'failed', error: String(err?.message || '任务未能启动，请检查账号、素材和绑定').slice(0, 280), delayReason: ''});
              }
            } catch {}
            emit({type: 'scheduler', error: '任务启动失败：' + String(err?.message || '请查看运行日志').slice(0, 160)});
          } finally {
            inFlight.delete(job.id);
          }
        }
        if (!dispatched && due.length) {
          let waitingText = '';
          if (pageBlocked.length) {
            const pages = [...new Set(pageBlocked.map(b => b.page))].join('、');
            waitingText = `专页 ${pages} 的排帖按队列顺序等待，前一条任务尚未完成，后一条不会提前启动。`;
          } else if (intervalBlocked.length) {
            const pages = [...new Set(intervalBlocked.map(b => b.page))].join('、');
            waitingText = `专页 ${pages} 的排帖按实际完成时间顺延，前一条刚完成不久，未到下一条的间隔时间。`;
          } else if (scan.blockedSlots) {
            waitingText = `浏览器并发已满，到期排帖已排队等待。`;
          } else {
            const names = [...new Set(due.flatMap(j => candidatesFor(j)))].map(id => (s.accounts || []).find(a => a.id === id)?.name || id).join('、');
            waitingText = `账号 ${names} 的浏览器任务仍在运行，到期排帖已排队等待。`;
          }
          // 同一条等待提示只发一次, 变了才再发, 避免每 5 秒刷屏写库。
          if (waitingText && waitingText !== lastEmittedWaiting) { lastEmittedWaiting = waitingText; emit({type: 'scheduler', waiting: waitingText}); }
        } else if (dispatched) {
          lastEmittedWaiting = '';
        }
        // 扫描汇总日志: 有到期/派发/阻塞/逾期/失败时记详情; 空扫描每
        // IDLE_LOG_EVERY_SCANS 次 (约 1 分钟) 记一条汇总, 不每 5 秒刷屏。
        const busy = scan.due > 0 || scan.dispatched > 0 || scan.failed > 0 || scan.blockedPage > 0 || scan.blockedInterval > 0 || scan.blockedAccount > 0 || scan.blockedSlots > 0 || scan.overdueConfirm > 0 || scan.overdueReschedule > 0 || scan.overdueSkip > 0 || scan.overdueNever > 0;
        if (busy) log.info('调度器扫描汇总', JSON.stringify(scan));
        else if (tickCount % idleLogEvery === 0) log.info('调度器空扫描汇总', JSON.stringify(scan));
        lastScan = scan;
        lastTickAt = scan.at;
        nextTickAt = new Date(tickStartedMs + intervalMs).toISOString();
        lastError = null;
        consecutiveFailures = 0;
      } catch (err) {
        // tick 级异常: 记结构化日志, 连续失败达阈值重建定时器, 定时器
        // 本身继续 (setInterval 不会因一次回调抛错而停, 但重建可修复
        // 定时器丢失 / 漂移的情况)。
        consecutiveFailures += 1;
        lastError = String(err?.message || err);
        log.detailed({event: '调度器扫描失败', error: err, phase: 'tick', expected: '完成一次到期扫描', actual: lastError, stack: err?.stack || null, message: lastError});
        if (consecutiveFailures >= watchdogThreshold) {
          log.warn('调度器连续失败达阈值, 重建定时器', JSON.stringify({consecutiveFailures, threshold: watchdogThreshold}));
          consecutiveFailures = 0;
          rebuildTimer('consecutive-failures');
        }
      } finally {
        ticking = false;
      }
    },
    close() { closed = true; if (timer) clearInterval(timer); timer = null; },
  };
  // 只在 store.update 里写真正变了的字段: 避免 tick 每 5 秒为同一条
  // delayReason 反复写库 (每次写库都会 bump revision 并追加日志行)。
  function setJobFields(id, patch) {
    const live = store.read().jobs.find(j => j.id === id);
    if (!live) return;
    const changed = Object.entries(patch).some(([k, v]) => live[k] !== v);
    if (!changed) return;
    store.update('调度器更新排帖', state => { const row = state.jobs.find(j => j.id === id); if (row) Object.assign(row, patch); });
  }
  if (autoTick) {
    timer = setInterval(() => { scheduler.tick().catch(err => { consecutiveFailures += 1; log.detailed({event: '调度器定时器异常', error: err, message: String(err?.message || err)}); if (consecutiveFailures >= watchdogThreshold) { consecutiveFailures = 0; rebuildTimer('timer-callback-failures'); } }); }, intervalMs);
    timer?.unref?.();
    nextTickAt = new Date(now() + intervalMs).toISOString();
  }
  return scheduler;
}

module.exports = {createScheduler, pageQueueKey, findPageBlocker, findPageIntervalBlocker, intervalReadyAtMs, planStartNowTimes, compareJobOrder, PAGE_BLOCKING_STATUSES, JOB_TRANSITIONS, isLegalTransition, DUE_STATUSES, isDispatchableJob, resolveOverdue, nextAvailableSlot, SCHEDULER_INTERVAL_MS_DEFAULT, WATCHDOG_MAX_CONSECUTIVE_FAILURES, IDLE_LOG_EVERY_SCANS, SLEEP_GAP_MS};
