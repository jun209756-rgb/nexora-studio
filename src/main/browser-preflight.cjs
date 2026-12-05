'use strict';
// 发布前检查 (V8.1.5, 任务 3): 分阶段 preflight, 发帖前逐项核对真实
// 环境, 任何一阶段失败都停在提交前, 绝不提交.
//
// 阶段 (按顺序, 前一阶段失败即停, 不跑后面的阶段):
//   0. asset      合成图素材 (V8.1.8 新增, 不需要浏览器: bgId 已指定但
//                  未生成合成图即停, 绝不用原图代替; 合成图须存在且
//                  文件头可解码。由 browser.cjs 在 resolveJobFile 之前
//                  先跑, 见 preparePost 开头)
//   1. page-load  页面加载完成 (官方 Facebook URL, domcontentloaded)
//   2. login      登录状态 (inspectLogin 须为 authenticated)
//   3. identity   实际专页身份核对 (会话 i_user 与目标专页/acting ID 比对;
//                  会话身份不是专页时只记警告, 由后面的编辑器身份核对
//                  (composer gate) 作最终裁决 —— 会话 cookie 与编辑器
//                  作者链接不一致时编辑器为准, 见 V8.0.2 的真实场景)
//   4. target     打开目标专页/小组 (须落在目标位置, 否则失败)
//   5. content    近期真实帖文 + 小组规则/发布权限 + 重复内容检查
//                  (失败条件只有两条: 同作者同正文的重复帖文,
//                  或页面提示帖文待审核 pending-approval; 未加载到帖文
//                  只记警告, 不拦发帖 —— 空信息流也可能是真实状态,
//                  且后面的编辑器核对仍会把关)
//
// 本模块不做任何虚假互动: 不点赞、不评论、不分享、不关注、不发消息,
// 不伪造浏览; 等待只发生在配置的两个等待时间内 (页面加载等待、
// 内容检查等待), 用于等真实页面加载, 不是无意义停留。
// 每个阶段记实际耗时与结果进日志 (调用方用 logger 现有机制,
// 含任务号、阶段名、耗时 ms、结果); 本模块的 runPreflightStages
// 只负责跑阶段并记日志, 阶段本身由调用方 (browser.cjs) 注入,
// 以便用假页面单测。

const {scanEvidenceSummary, samePost} = require('./browser-selectors.cjs');
const {pageAuthorMatches} = require('./browser-identity.cjs');
const {captionsMatchForPublished} = require('./caption.cjs');
const {assessColorBgCapability, assessColorBgDirectCapability, isColorBgJob, COLOR_BG_PUBLISH_METHOD, COLOR_BG_DIRECT_PUBLISH_METHOD, COLOR_BG_DIRECT_JOB_PUBLISH_METHOD, COLOR_BG_MANUAL_STATUS, COLOR_BG_MANUAL_STATUS_LABEL} = require('./color-bg-publish.cjs');

// V8.1.8 任务阶段 (job.phase): preflight 发布前检查 -> publishing
// 正式发布 -> postcheck 发布后检查 -> closing 资源释放 -> done 完成。
// 正常只前进 (同阶段重复写允许); 失败后重新 prepare 时可回到
// preflight (一次新的检查), done 是终态。A 路的阶段文案直接读 job.phase。
const JOB_PHASES = ['preflight', 'publishing', 'postcheck', 'closing', 'done'];
const PHASE_TRANSITIONS = {
  '': ['preflight'],
  preflight: ['preflight', 'publishing'],
  publishing: ['publishing', 'postcheck', 'preflight'],
  postcheck: ['postcheck', 'closing', 'preflight'],
  closing: ['closing', 'done', 'preflight'],
  done: [],
};
function isLegalPhaseTransition(from, to) {
  const f = from == null ? '' : String(from);
  return f === to || (PHASE_TRANSITIONS[f] || []).includes(to);
}

const PREFLIGHT_STAGES = ['asset', 'page-load', 'login', 'identity', 'target', 'content'];
const DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS = 15000;
const DEFAULT_PREFLIGHT_CONTENT_WAIT_MS = 5000;
const MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS = 120000;
const MAX_PREFLIGHT_CONTENT_WAIT_MS = 60000;
// V8.1.6: content check reviews at most this many already-loaded
// articles (the same 3 the old code sliced). There is no separate
// settings key for the count — the task adds only one new setting
// (settings.defaultPageIntervalMinutes) — so the count is a documented
// constant here, and the time cap is the existing
// preflightContentWaitMs setting (default 5 s).
const DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT = 3;
const MAX_PREFLIGHT_CONTENT_CHECK_COUNT = 20;
function clampPreflightContentCheckCount(value, fallback = DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_PREFLIGHT_CONTENT_CHECK_COUNT, Math.max(1, Math.trunc(n)));
}
// V8.1.6 集成补：内容检查数量是可配置设置（settings.preflightContentCheckCount，
// 默认 3 条，范围 1–20），不是写死常量。检查只看前 maxArticles 条已加载帖文。
const PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES = 3;
// Baseline feed scrolls: keep scrolling until the check count is
// reached, or this many scrolls / the content-wait time cap is hit.
const PREFLIGHT_MAX_BASELINE_SCROLLS = 6;

// V8.1.6: pure scroll decision for the pre-publish baseline scan.
// Keep scrolling while fewer than the check-count articles are loaded
// and neither the scroll budget nor the time cap is exhausted.
// Never scrolls for its own sake: once enough real articles are loaded
// it stops, and a time cap always wins over "one more scroll".
function shouldKeepScrolling({articleCount = 0, scrollsDone = 0, elapsedMs = 0, maxArticles = PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES, maxScrolls = PREFLIGHT_MAX_BASELINE_SCROLLS, timeLimitMs = DEFAULT_PREFLIGHT_CONTENT_WAIT_MS} = {}) {
  if (articleCount >= maxArticles) return false;
  if (scrollsDone >= maxScrolls) return false;
  if (Number.isFinite(timeLimitMs) && timeLimitMs >= 0 && elapsedMs >= timeLimitMs) return false;
  return true;
}
// V8.1.6: wait for a page to really finish loading — network idle
// first (no fixed sleep), falling back to domcontentloaded when the
// network never goes idle on a slow Facebook page. A fake page without
// waitForLoadState (unit tests) is skipped, not failed. Returns
// {ok, method, warning, durationMs}; method is 'networkidle',
// 'domcontentloaded' or 'skipped'.
async function waitForPageLoad(page, timeoutMs = DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS) {
  const started = Date.now();
  if (!page || typeof page.waitForLoadState !== 'function') return {ok: true, method: 'skipped', warning: '', durationMs: Date.now() - started};
  try {
    await page.waitForLoadState('networkidle', {timeout: timeoutMs});
    return {ok: true, method: 'networkidle', warning: '', durationMs: Date.now() - started};
  } catch {}
  try {
    await page.waitForLoadState('domcontentloaded', {timeout: Math.min(Math.max(timeoutMs, 0), 5000)});
    return {ok: true, method: 'domcontentloaded', warning: 'networkidle-timeout', durationMs: Date.now() - started};
  } catch {
    return {ok: false, method: '', warning: '', durationMs: Date.now() - started, error: `页面加载等待超时 (${timeoutMs} 毫秒), 未确认加载完成。`};
  }
}

function clampPreflightPageLoadWaitMs(value, fallback = DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS, Math.max(0, Math.trunc(n)));
}
function clampPreflightContentWaitMs(value, fallback = DEFAULT_PREFLIGHT_CONTENT_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_PREFLIGHT_CONTENT_WAIT_MS, Math.max(0, Math.trunc(n)));
}
// 配置中心允许填毫秒或秒, 存库统一为毫秒; 显示/换算用这两个换算。
function preflightWaitToDisplay(ms) {
  const value = clampPreflightPageLoadWaitMs(ms);
  if (value % 1000 === 0) return {value: value / 1000, unit: 's'};
  return {value, unit: 'ms'};
}
function preflightWaitFromInput(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return unit === 's' ? Math.trunc(n * 1000) : Math.trunc(n);
}

// 内容检查的纯判断: 输入一次真实扫描结果, 输出是否通过及原因。
// duplicate 只认“同作者 + 同正文”(正文为空的纯图片帖不算重复,
// captionMatched 在正文为空时恒为 false, 见 browser-selectors.cjs)。
// pendingApproval 来自页面本身的待审核提示, 即小组要求先审后发,
// 此时发帖也不会直接出现, 必须停下。
function checkPreflightContent({scan, job, page, caption, maxArticles = PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES}) {
  const summary = scanEvidenceSummary({scan: scan || {}, job, page, caption});
  const reviewed = summary.articleDetails.slice(0, clampPreflightContentCheckCount(maxArticles));
  const duplicate = reviewed.find(a => a.authorMatched && a.captionMatched);
  const detail = {
    articleCount: summary.articleCount,
    reviewedArticles: reviewed.length,
    hasFeed: summary.hasFeed,
    pendingApproval: summary.pendingApproval,
    duplicateCaptionCandidate: Boolean(duplicate),
    duplicateLink: duplicate ? (duplicate.newTargetRoutes || [])[0] || '' : '',
  };
  if (summary.pendingApproval) return {ok: false, detail, error: '目标小组提示帖文待审核 (pending-approval), 发帖不会直接出现, 已停止。'};
  if (duplicate) return {ok: false, detail, error: '近期帖文里已有同一专页发布的相同正文, 疑似重复发布, 已停止。'};
  if (!summary.articleCount) return {ok: true, warning: 'no-articles-loaded', detail, error: ''};
  return {ok: true, detail, error: ''};
}

// V8.1.8: 合成图素材检查 (纯判断, 不碰浏览器、不读文件)。
//   bgId 已指定但 assetComposite 为空 -> 失败, 必须停下, 绝不能悄悄
//   用原图代替 (原图兜底在 media.ensurePost 里, 见 browser.cjs 的
//   resolveJobFile; 本检查在 resolveJobFile 之前跑, 见 preparePost)。
//   assetComposite 有值但 compositeExists 为 false -> 失败 (文件丢失
//   或未登记, 请重新生成)。compositeDecodable 为 false -> 失败
//   (文件头不是图片, 无法解码)。三者全过才放行。调用方 (browser.cjs)
//   用 media.exists() / media.pathFor() + sniffImageMime() 算出后两个
//   输入; 这里只作判定, 便于单测。
function validateCompositeAsset({bgId = '', assetComposite = '', compositeExists = null, compositeDecodable = null, publishMode = ''} = {}) {
  const detail = {bgId: String(bgId || ''), hasComposite: Boolean(assetComposite), compositeExists, compositeDecodable};
  // V8.1.10: 彩色背景模式 ④⑤ 不使用拼接图 —— 正文＋背景样式 ID＋
  // 原始图片由 Facebook 直接渲染; 拼接图只属于模式 ⑦。bgId 有值
  // 但无拼接图在彩色背景模式下是正常情况, 绝不拦截。
  if (publishMode === 'bg_text' || publishMode === 'bg_text_image') return {ok: true, detail: {...detail, compositeChecked: false}, error: ''};
  if (publishMode === 'local_composite' && !assetComposite) return {ok: false, detail, error: '本地图片拼接（模式 ⑦）还没生成拼接图：请先在帖文库生成拼接图再排帖（不会静默改发原图）。'};
  if (bgId && !assetComposite) return {ok: false, detail, error: '已指定背景图ID但未生成合成图，任务已停止，不得用原图代替。请先生成合成图后再发布。'};
  if (!assetComposite) return {ok: true, detail, error: ''};
  if (compositeExists === false) return {ok: false, detail, error: '合成图文件不存在或未登记，请重新生成合成图后再发布。'};
  if (compositeDecodable === false) return {ok: false, detail, error: '合成图文件无法解码（文件头不是图片），请重新生成合成图后再发布。'};
  return {ok: true, detail, error: ''};
}

// V8.1.10 B 路 + B3: 彩色背景能力检查 (纯判断, 不碰浏览器)。
//   直接适配任务 (job.publishMethod === 'color-bg-direct'): 能力
//   校验通过即放行自动派发 (requiresManual:false, blockAuto:false,
//   method 'color-post-adapter'); 背景 ID 无效时 ok:false, 停在提交前。
//   人工辅助任务 (job.colorBg === true 或 publishMethod ===
//   'color-bg-manual'): 返回 requiresManual:true、blockAuto:true,
//   任务应进 'awaiting_manual' (等待人工操作), 调度器 / browser.cjs
//   不得自动派发或自动提交。普通任务返回 applies:false, 原样放行,
//   不影响现有 asset / page-load / login / identity / target /
//   content 六个阶段。彩色背景任务跳过 asset 阶段 (不要因“有 bgId
//   无合成图”拦截, 也绝不能因此悄悄用原图/合成图代替)。
//   bgId 本身无效时 ok:false, 停在提交前。
function assessColorBgPreflight({job = null, caption = '', hasMedia = false} = {}) {
  const base = {stage: 'color-bg-capability', applies: false, ok: true, requiresManual: false, blockAuto: false, method: '', detail: null, warnings: [], error: ''};
  if (!job || !isColorBgJob(job)) return base;
  const target = job.target || '@page';
  const isDirect = job.publishMethod === COLOR_BG_DIRECT_JOB_PUBLISH_METHOD;
  const capability = isDirect
    ? assessColorBgDirectCapability({caption: caption || job.caption || '', bgId: job.bgId || '', hasMedia: Boolean(hasMedia), target})
    : assessColorBgCapability({caption: caption || job.caption || '', bgId: job.bgId || '', hasMedia: Boolean(hasMedia), target});
  const method = isDirect ? COLOR_BG_DIRECT_PUBLISH_METHOD : COLOR_BG_PUBLISH_METHOD;
  if (!capability.ok) {
    return {...base, applies: true, ok: false, requiresManual: true, blockAuto: true, method, detail: capability, warnings: capability.warnings, error: capability.error};
  }
  if (isDirect) {
    return {...base, applies: true, ok: true, requiresManual: false, blockAuto: false, method, detail: capability, warnings: capability.warnings, error: ''};
  }
  return {...base, applies: true, ok: true, requiresManual: true, blockAuto: true, method, detail: capability, warnings: capability.warnings, error: '', manualStatus: COLOR_BG_MANUAL_STATUS, manualStatusLabel: COLOR_BG_MANUAL_STATUS_LABEL};
}

// V8.1.8: 只读文件头 (前 12 字节) 判图片格式, 与 media.cjs 的 sniff
// 同口径 (PNG / JPEG / WebP / GIF 才算可解码的图片; 其余返回 '')。
// 不读整个文件, 不解码像素 —— 像素比对仍走 media.verifyPublishedImage。
function sniffImageMime(bytes) {
  if (!bytes || typeof bytes.length !== 'number' || bytes.length < 4) return '';
  const b = bytes;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.subarray(0, 6).toString() === 'GIF87a' || b.subarray(0, 6).toString() === 'GIF89a') return 'image/gif';
  return '';
}

// V8.1.8: 人工预览 / 人工查看等待时长 (毫秒)。设置键由 A 路加
// (preflightManualPreviewMs / postPublishManualViewMs), 默认 0 = 不等;
// 非法值回落到 0; 上限 30 分钟, 再长也没有意义, 超时自动继续。
const MAX_MANUAL_WAIT_MS = 30 * 60 * 1000;
function clampManualWaitMs(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_MANUAL_WAIT_MS, Math.max(0, Math.trunc(n)));
}

// V8.1.8: 发布后结果检查时间上限 (毫秒)。设置键 postPublishCheckWaitMs,
// 默认 45000 = 沿用 8.1.7 的 45 次 × 1 秒轮询, 视频任务仍固定约 3 分钟
// (180 次) 不受此上限缩短; 非法值回落 45000; 上限 120000。
const DEFAULT_POST_PUBLISH_CHECK_WAIT_MS = 45000;
const MAX_POST_PUBLISH_CHECK_WAIT_MS = 120000;
function clampPostPublishCheckWaitMs(value, fallback = DEFAULT_POST_PUBLISH_CHECK_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_POST_PUBLISH_CHECK_WAIT_MS, Math.max(0, Math.trunc(n)));
}

// V8.1.8: 可提前完成的人工等待 (发布前预览 / 发布后人工查看共用)。
// 只等真实的人工检查, 不做无意义重复浏览、随机点击或模拟真人活动;
// 超时自动继续。wait() 返回 {skipped, waitedMs, finishedEarly,
// timedOut, canceled}: skipped = 未配置等待 (ms<=0); canceled = 等
// 待中任务被取消 (调用方据此抛 TaskCanceled)。sleep/clock 可注入,
// 单测用假时钟一次跑完 5 分钟等待, 不真等。finish(taskId) 由
// browser.cjs 的 finishManualWait / finishPreview (jobs:finish-preview
// IPC, 见 /tmp/v818-laneB-notes.md) 调用, 提前结束等待。
function createManualWaiter({sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), clock = Date.now, pollMs = 100} = {}) {
  const pending = new Map();
  async function wait(task, {kind = '', ms = 0, label = '', isCanceled = () => false} = {}) {
    const totalMs = clampManualWaitMs(ms);
    if (!Number.isFinite(totalMs) || totalMs <= 0) return {skipped: true, waitedMs: 0, finishedEarly: false, timedOut: false, canceled: false};
    const started = clock();
    const untilMs = started + totalMs;
    const entry = {kind, untilMs, finished: false};
    pending.set(String(task?.id || ''), entry);
    if (task) task.manualWait = {kind, untilMs: new Date(untilMs).toISOString(), label: String(label || '')};
    let canceled = false;
    try {
      while (clock() < untilMs) {
        if (entry.finished) break;
        if (isCanceled()) { canceled = true; break; }
        await sleep(Math.min(pollMs, Math.max(0, untilMs - clock())));
      }
    } finally {
      if (pending.get(String(task?.id || '')) === entry) pending.delete(String(task?.id || ''));
      if (task) delete task.manualWait;
    }
    return {skipped: false, waitedMs: clock() - started, finishedEarly: entry.finished, timedOut: !entry.finished && !canceled, canceled};
  }
  function finish(taskId) {
    const entry = pending.get(String(taskId || ''));
    if (!entry) return {finished: false, reason: 'no-manual-wait'};
    entry.finished = true;
    return {finished: true, kind: entry.kind};
  }
  return {wait, finish, pendingCount: () => pending.size};
}

// V8.1.12 A 路: 入口轮询探测。probe 是调用方注入的一次探测
// (() => Promise<{found, methods, checked}>, 见 browser.cjs 的
// probeCreateEntry: 先 page.evaluate(scanCreateEntry), 失败时退到
// visibleRole)。立即探一次, 之后每 pollMs 探一次, 直到找到或触到
// waitMs 上限 (该段自己的设置键, 绝不无限等)。返回 {found,
// methods, checked, waitedMs, attempts, waitMs}。
async function pollCreateEntry({probe, waitMs = 0, pollMs = 500, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), clock = Date.now} = {}) {
  const limit = Math.max(0, Number(waitMs) || 0);
  const interval = Math.max(50, Number(pollMs) || 500);
  const started = clock();
  let attempts = 0;
  let last = {found: false, methods: [], checked: [], supported: true};
  for (;;) {
    attempts++;
    try {
      const r = await probe();
      if (r && typeof r === 'object') last = {found: Boolean(r.found), methods: Array.isArray(r.methods) ? [...r.methods] : [], checked: Array.isArray(r.checked) ? [...r.checked] : [], supported: r.supported !== false};
    } catch {}
    if (last.found) break;
    // 探测本身跑不起来 (supported:false, 如假页面 evaluate 返回
    // undefined): 重复轮询同一结果没有意义, 只探一次就收, 调用方
    // 直接走编辑器实测。真浏览器上 evaluate 一定能跑, 不进此分支。
    if (last.supported === false) break;
    if (clock() - started >= limit) break;
    await sleep(Math.min(interval, Math.max(0, limit - (clock() - started))));
  }
  return {found: last.found, methods: last.methods, checked: last.checked, supported: last.supported !== false, waitedMs: clock() - started, attempts, waitMs: limit};
}

// V8.1.12 A 路: 入口找不到时硬拦报错的统一口径 —— 写清当时 URL、
// 查过的入口方法、等了多久、编辑器实测结果, 不再只写一句“没有入口”。
function describeEntryFailure({url = '', entryProbe = null, editorVerified = false, editorMethod = '', editorError = ''} = {}) {
  const checked = Array.isArray(entryProbe?.checked) && entryProbe.checked.length ? entryProbe.checked.join('、') : '未记录';
  const waitedMs = Number(entryProbe?.waitedMs) || 0;
  const editor = editorError
    || (editorVerified ? '编辑器已打开且身份核对通过' : (editorMethod ? '编辑器已打开，但身份核对未通过（' + editorMethod + '）' : '未实测编辑器'));
  return {
    url: String(url || ''),
    checked,
    waitedMs,
    editor,
    text: '当时地址：' + (String(url || '') || '未知') + '；已查入口：' + checked + '；等待 ' + waitedMs + ' 毫秒；编辑器实测：' + editor,
  };
}

// V8.1.12 A 路: 人工浏览编排 (发布前预览 / 发布后人工查看共用)。
// stops 是 [{kind, label, url}] (调用方按“目标小组 → 专页主页”
// 的顺序给, 专页任务只有专页一项); totalMs 是用户设置的预览/查看
// 总时长, 在各站之间平分, 最后一站拿余数; goto 是调用方注入的
// 实际打开页面的操作 (page.goto + bringToFront, 只打开、不互动);
// wait 是调用方注入的一站等待 (manualWaiter.wait, 提前完成走
// jobs:finish-preview, 时间到自动继续)。每站 goto 失败只记进结果,
// 不中断后面的站与等待 (预览本身不是发布门控, 导航失败不应拦发帖)。
// totalMs<=0 或无站时 skipped:true, goto 一次也不调。
// 返回 {skipped, visitedUrls, stops, waitedMs, finishedEarly,
// timedOut, canceled}: visitedUrls 是实际打开过的 URL 序列。
async function runManualBrowse({stops = [], totalMs = 0, goto, wait, onVisit, isCanceled} = {}) {
  const total = clampManualWaitMs(totalMs);
  const list = (Array.isArray(stops) ? stops : []).filter(s => s && s.url);
  if (!total || !list.length) return {skipped: true, visitedUrls: [], stops: [], waitedMs: 0, finishedEarly: false, timedOut: false, canceled: false};
  const visitedUrls = [];
  const visited = [];
  let waitedMs = 0, finishedEarly = false, canceled = false;
  const perStop = Math.floor(total / list.length);
  for (let i = 0; i < list.length; i++) {
    const stop = list[i];
    const shareMs = i === list.length - 1 ? total - perStop * (list.length - 1) : perStop;
    let ok = true, error = '';
    try { await goto(stop.url, stop); } catch (e) { ok = false; error = String(e?.message || e).slice(0, 200); }
    visitedUrls.push(stop.url);
    const record = {kind: stop.kind || '', label: stop.label || '', url: stop.url, ok, error};
    visited.push(record);
    try { if (typeof onVisit === 'function') await onVisit({...record}); } catch {}
    if (typeof isCanceled === 'function' && isCanceled()) { canceled = true; break; }
    const r = await wait(shareMs);
    waitedMs += Number(r?.waitedMs) || 0;
    if (r?.canceled) { canceled = true; break; }
    if (r?.finishedEarly) { finishedEarly = true; break; }
  }
  return {skipped: false, visitedUrls, stops: visited, waitedMs, finishedEarly, timedOut: !finishedEarly && !canceled, canceled};
}

// V8.1.8: 发布后检查的纯判定 (不碰浏览器)。输入由 browser.cjs 的
// runPostPublishCheck 在打开刚发布的帖文详情后算出:
//   linkOpened      帖文详情页能打开且链接与刚保存的链接是同一帖文
//   authorOk        详情页首篇文章的作者是目标专页
//   captionOk       正文与待发布快照一致 (captionChecked=false 时不判)
//   captionChecked  是否判了正文 (无正文的纯图片帖不判正文)
//   imageStatus     'matched' 图片与上传素材像素比对通过 / 'missing'
//                   详情页帖文里没有图片 / 'mismatch' 图片不一致 /
//                   'unconfirmed' 无法唯一确认图片 (仅无正文帖才拦;
//                   有正文帖只记警告, 不拦) / 'skipped' 非图片任务
//   pendingApproval 详情页提示帖文待审核
// 任一硬失败即不通过; 通过才放行关闭浏览器, 不通过走 needs_review
// (绝不重发, 见 browser.cjs)。
function decidePostCheck({linkOpened = false, authorOk = false, captionOk = false, captionChecked = false, imageStatus = 'skipped', pendingApproval = false} = {}) {
  const checks = [
    {name: 'link-opened', ok: linkOpened === true, detail: linkOpened ? '刚发布的帖文详情已打开' : '无法打开刚发布的帖文详情'},
    {name: 'author', ok: authorOk === true, detail: authorOk ? '发布身份是目标专页' : '详情页作者不是目标专页'},
  ];
  if (captionChecked) checks.push({name: 'caption', ok: captionOk === true, detail: captionOk ? '正文与待发布快照一致' : '详情页正文与待发布快照不一致'});
  if (imageStatus !== 'skipped') {
    if (imageStatus === 'matched') checks.push({name: 'image', ok: true, detail: '图片与上传素材比对通过'});
    else if (imageStatus === 'unconfirmed' && !captionChecked) checks.push({name: 'image', ok: false, detail: '无法唯一确认已发布图片'});
    else if (imageStatus === 'unconfirmed') checks.push({name: 'image', ok: true, warning: 'image-unconfirmed', detail: '无法唯一确认已发布图片（正文与身份已确认，仅作提醒）'});
    else checks.push({name: 'image', ok: false, detail: imageStatus === 'missing' ? '已发布帖文中没有图片' : '已发布图片与上传素材不一致'});
  }
  if (pendingApproval) checks.push({name: 'pending-approval', ok: false, detail: '帖文处于等待小组审核状态'});
  const failed = checks.find(c => !c.ok);
  return {passed: !failed && !pendingApproval, checks, pendingApproval: Boolean(pendingApproval), error: failed ? '发布后检查未通过 (' + failed.name + '): ' + failed.detail + '。已发布成功，不会重发，请人工核对。' : ''};
}

// V8.1.11 (P1-1): 发布前后检查的新流程 (逻辑部分; 界面设置键由
// 总协调加, 见 docs-for-integration/lane-a-needs.md)。
//   打开浏览器 → 登录检查 → 首页检查 → 专页检查 → 目标小组检查 →
//   正式发布 → 获取链接 → 发布结果检查 → 专页及小组预览 → 关闭
//   浏览器 → 任务结束。
// 下面是各检查阶段的纯判断 (不碰浏览器): 调用方 (browser.cjs)
// 用真实页面状态 (URL、登录检查结果、articleScan 扫描、创建帖子
// 入口是否存在) 算出输入, 这里只作判定并输出“检查项、期望、
// 实际、通过/失败”。每个检查都有实际目的与结果, 不靠计时、
// 随机点击或虚假互动。未加载到帖文只记警告、不拦发帖 (空信息流
// 也可能是真实状态, 且后面的编辑器核对仍会把关); 但“没有创建
// 帖子入口”是硬失败 —— 没有入口就无法确认发布权限。
// V8.1.12 A 路修正: 入口探测先多角色轮询 (scanCreateEntry /
// pollCreateEntry), 仍找不到时去编辑器实测 (getComposer +
// verifyComposer) —— 编辑器能打开且身份通过即放行并记警告,
// 只有编辑器也打不开 / 身份不通过才硬拦。
const FACEBOOK_HOME_URL = 'https://www.facebook.com/';
const DEFAULT_PRE_PUBLISH_STAGE_WAIT_MS = 15000;
const MAX_PRE_PUBLISH_STAGE_WAIT_MS = 60000;
const DEFAULT_POST_PUBLISH_DISPLAY_WAIT_MS = 15000;
const MAX_POST_PUBLISH_DISPLAY_WAIT_MS = 60000;
const PRE_PUBLISH_CHECK_STAGE_NAMES = ['page-load', 'login', 'home', 'identity', 'page-home', 'target', 'group', 'content'];
function clampPrePublishStageWaitMs(value, fallback = DEFAULT_PRE_PUBLISH_STAGE_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_PRE_PUBLISH_STAGE_WAIT_MS, Math.max(0, Math.trunc(n)));
}
function clampPostPublishDisplayWaitMs(value, fallback = DEFAULT_POST_PUBLISH_DISPLAY_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_POST_PUBLISH_DISPLAY_WAIT_MS, Math.max(0, Math.trunc(n)));
}

// 首页检查: 当前在 Facebook 首页、登录已确认、页面正常加载。
// articleCount/hasFeed 只作记录: 首页信息流为空记警告, 不拦发帖。
function assessHomeCheck({url = '', loginState = '', articleCount = 0, hasFeed = false} = {}) {
  let path = '';
  try { path = new URL(String(url || '')).pathname; } catch {}
  const isHome = String(url || '').startsWith('https://www.facebook.com/') && (path === '/' || path === '/home.php');
  const detail = {url: String(url || ''), isHome, loginState: String(loginState || ''), articleCount: Number(articleCount) || 0, hasFeed: Boolean(hasFeed)};
  if (!isHome) return {ok: false, detail, error: '当前不在 Facebook 首页（' + (String(url || '') || '未知地址') + '），无法确认首页状态。'};
  if (loginState !== 'authenticated') return {ok: false, detail, error: '首页登录状态未确认（' + (loginState || '未知') + '），无法继续发布。'};
  if (!articleCount && !hasFeed) return {ok: true, warning: 'home-feed-empty', detail, error: ''};
  return {ok: true, detail, error: ''};
}

// 专页检查: 已在目标专页首页、能看到近期帖文 (为空只警告)、
// 有创建帖子入口 (发布权限的可见证据)。会话身份不是专页时只
// 记警告 (V8.0.2 真实场景: 会话 Cookie 是个人身份, 但编辑器
// 作者链接能证明专页身份, 最终裁决在编辑器身份核对, 这里不硬拦)。
// V8.1.12 A 路: 入口缺失不再只凭一次 button 探测就硬拦 ——
// 入口探测是多角色轮询 (见 scanCreateEntry / pollCreateEntry),
// 仍找不到时调用方会去编辑器实测 (getComposer + verifyComposer):
// 编辑器能打开且身份核对通过, 说明发布权限真实存在、只是首页没
// 渲染出入口, 放行并记警告 'entry-unconfirmed-editor-verified';
// 编辑器也打不开 / 身份不通过, 才是权限不足的实在证据, 硬拦,
// 报错写清当时 URL、查过的入口、等了多久、编辑器实测结果
// (describeEntryFailure)。旧调用 (不传 editorVerified) 保持原口径:
// 有帖文无入口仍硬拦。
function assessPageHomeCheck({onTarget = false, sessionIdentity = '', articleCount = 0, canCreatePost = false, pageName = '', url = '', entryProbe = null, editorVerified = false, editorMethod = '', editorError = '', groupTarget = false} = {}) {
  const detail = {onTarget: Boolean(onTarget), sessionIdentity: String(sessionIdentity || ''), articleCount: Number(articleCount) || 0, canCreatePost: Boolean(canCreatePost), pageName: String(pageName || ''), url: String(url || ''), groupTarget: Boolean(groupTarget), entryMethods: Array.isArray(entryProbe?.methods) ? [...entryProbe.methods] : [], entryChecked: Array.isArray(entryProbe?.checked) ? [...entryProbe.checked] : [], entryWaitedMs: Number(entryProbe?.waitedMs) || 0, editorVerified: Boolean(editorVerified), editorMethod: String(editorMethod || ''), editorError: String(editorError || '')};
  if (!onTarget) return {ok: false, detail, error: '当前不在目标专页首页，无法核对专页身份与近期帖文。'};
  if (!canCreatePost && editorVerified) return {ok: true, warning: 'entry-unconfirmed-editor-verified', detail, error: ''};
  // 发布目标是小组而非专页主页时，专页身份已由会话确认，实际发布权限与编辑器核对在目标小组阶段完成，
  // 不因专页主页布局折叠/未暴露“创建帖子”按钮而提前硬拦。
  if (!canCreatePost && groupTarget && sessionIdentity === 'page') return {ok: true, warning: 'page-home-entry-unconfirmed-group-target', detail, error: ''};
  if (!canCreatePost && (Number(articleCount) || 0) > 0) return {ok: false, detail, error: '专页首页没有“创建帖子”入口，无法确认发布权限，已停止。（' + describeEntryFailure({url, entryProbe, editorVerified, editorMethod, editorError}).text + '）'};
  if (!canCreatePost) return {ok: true, warning: 'page-create-entry-unconfirmed', detail, error: ''};
  if (sessionIdentity && sessionIdentity !== 'page') return {ok: true, warning: 'session-cookie-mismatch', detail, error: ''};
  if (!articleCount) return {ok: true, warning: 'page-feed-empty', detail, error: ''};
  return {ok: true, detail, error: ''};
}

// 目标小组检查: 已在目标小组、页面无待审核提示、有创建帖子入口、
// 无同作者同正文的重复帖文 (duplicate 由 checkPreflightContent
// 的结果传入)。articleCount 为空只警告。创建入口缺失与专页检查
// 同口径 (V8.1.12 A 路): 多角色轮询仍找不到时去编辑器实测,
// 编辑器能打开且身份通过则放行并记警告
// 'entry-unconfirmed-editor-verified'; 编辑器也打不开 / 身份不
// 通过才硬拦, 报错写清 URL、查过的入口、等待时长、编辑器实测结果。
// 待审核与重复内容是独立硬拦, 优先级高于编辑器实测放行。
function assessGroupCheck({onTarget = false, pendingApproval = false, canCreatePost = false, duplicate = false, articleCount = 0, url = '', entryProbe = null, editorVerified = false, editorMethod = '', editorError = ''} = {}) {
  const detail = {onTarget: Boolean(onTarget), pendingApproval: Boolean(pendingApproval), canCreatePost: Boolean(canCreatePost), duplicate: Boolean(duplicate), articleCount: Number(articleCount) || 0, url: String(url || ''), entryMethods: Array.isArray(entryProbe?.methods) ? [...entryProbe.methods] : [], entryChecked: Array.isArray(entryProbe?.checked) ? [...entryProbe.checked] : [], entryWaitedMs: Number(entryProbe?.waitedMs) || 0, editorVerified: Boolean(editorVerified), editorMethod: String(editorMethod || ''), editorError: String(editorError || '')};
  if (!onTarget) return {ok: false, detail, error: '当前不在目标小组，无法核对小组规则与发布权限。'};
  if (pendingApproval) return {ok: false, detail, error: '目标小组提示帖文待审核 (pending-approval)，发帖不会直接出现，已停止。'};
  if (duplicate) return {ok: false, detail, error: '近期帖文里已有同一专页发布的相同正文，疑似重复发布，已停止。'};
  if (!canCreatePost && editorVerified) return {ok: true, warning: 'entry-unconfirmed-editor-verified', detail, error: ''};
  if (!canCreatePost && (Number(articleCount) || 0) > 0) return {ok: false, detail, error: '目标小组没有“创建帖子”入口，无法确认发布权限，已停止。（' + describeEntryFailure({url, entryProbe, editorVerified, editorMethod, editorError}).text + '）'};
  if (!canCreatePost) return {ok: true, warning: 'group-create-entry-unconfirmed', detail, error: ''};
  if (!articleCount) return {ok: true, warning: 'group-feed-empty', detail, error: ''};
  return {ok: true, detail, error: ''};
}

// 发布后显示检查 (纯判断): 在刚打开的小组/专页信息流扫描里,
// 按表头链接找刚发布的帖文, 再核对作者与正文。找不到只说明
// “信息流里暂未看到” (新帖文同步有延迟, 只记警告、不推翻已确认
// 的发布结果); 找到了但作者不匹配才是硬失败。imageCount 只作记录。
function assessPublishedDisplay({articles = [], link = '', pageEntity = null, caption = ''} = {}) {
  const list = Array.isArray(articles) ? articles : [];
  let chosenIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const headers = list[i]?.postLinks || [];
    if (headers.some(h => { try { return samePost(h, link); } catch { return false; } })) { chosenIndex = i; break; }
  }
  const detail = {link: String(link || ''), articleCount: list.length, articleIndex: chosenIndex, found: chosenIndex >= 0, authorOk: false, captionOk: false, imageCount: 0};
  if (chosenIndex < 0) return {ok: false, found: false, detail, warning: 'display-not-visible-yet', error: '信息流里暂未看到刚发布的帖文（可能还在同步），请人工核对；已确认的发布结果不受影响。'};
  const article = list[chosenIndex];
  const authorOk = pageEntity ? pageAuthorMatches({authorLinks: article.authorLinks || [], authorNames: article.authorNames || [], canonical: ''}, pageEntity) : false;
  const captionOk = caption ? captionsMatchForPublished(article.body || '', caption) : true;
  detail.authorOk = authorOk;
  detail.captionOk = captionOk;
  detail.imageCount = Array.isArray(article.images) ? article.images.length : 0;
  if (!authorOk) return {ok: false, found: true, detail, error: '信息流里刚发布帖文的作者不是目标专页，请人工核对。'};
  if (!captionOk) return {ok: false, found: true, detail, error: '信息流里刚发布帖文的正文与待发布快照不一致，请人工核对。'};
  return {ok: true, found: true, detail, error: ''};
}

// 发布后检查的逐项清单 (供日志与任务详情展示): 每一项都有
// 检查项、期望、实际、通过/失败, 不只写一句总结论。groupDisplay
// / pageDisplay 为 null 时该项记为“未检查” (不判失败)。
function buildPostPublishCheckItems({linkOpened = false, authorOk = false, authorUnknown = false, captionOk = false, captionChecked = false, imageStatus = 'skipped', pendingApproval = false, groupDisplay = null, pageDisplay = null} = {}) {
  const items = [
    {name: 'link-opened', expected: '刚发布的帖文详情能打开', actual: linkOpened ? '已打开' : '未打开', ok: linkOpened === true},
    {name: 'author', expected: '详情页作者是目标专页', actual: authorUnknown ? '未读到作者信息' : (authorOk ? '是目标专页' : '不是目标专页'), ok: authorOk === true},
    {name: 'pending-approval', expected: '帖文不在等待审核状态', actual: pendingApproval ? '等待小组审核' : '无待审核提示', ok: pendingApproval !== true},
  ];
  if (captionChecked) items.push({name: 'caption', expected: '正文与待发布快照一致', actual: captionOk ? '一致' : '不一致', ok: captionOk === true});
  if (imageStatus !== 'skipped') items.push({name: 'image', expected: '图片与上传素材一致', actual: imageStatus, ok: imageStatus === 'matched'});
  if (groupDisplay) items.push({name: 'group-display', expected: '目标小组信息流里能看到刚发布的帖文', actual: groupDisplay.found ? (groupDisplay.ok ? '已看到，作者与正文一致' : '已看到，但核对未通过') : '暂未看到（可能同步延迟）', ok: groupDisplay.ok === true});
  if (pageDisplay) items.push({name: 'page-display', expected: '专页首页信息流里能看到相关发布记录', actual: pageDisplay.found ? (pageDisplay.ok ? '已看到，作者与正文一致' : '已看到，但核对未通过') : '暂未看到（可能同步延迟）', ok: pageDisplay.ok === true});
  return items;
}

// 顺序跑一组阶段, 每阶段记实际耗时与结果。stages 是
// [{name, run: async () => ({ok, detail?, error?, warning?})}]。
// 任一阶段失败即停, 返回 {passed:false, stages, failedStage}。
// run() 抛错按该阶段失败处理, 错误文本记入结果, 不继续跑。
async function runPreflightStages(stages, {logger, taskId, jobId} = {}) {
  const results = [];
  for (const stage of stages) {
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    let outcome;
    try {
      outcome = await stage.run();
    } catch (error) {
      outcome = {ok: false, error: String(error?.message || error || '检查异常').slice(0, 280)};
    }
    const durationMs = Date.now() - started;
    const ok = outcome.ok !== false;
    const record = {
      name: stage.name,
      ok,
      durationMs,
      startedAt,
      endedAt: new Date(started + durationMs).toISOString(),
      detail: outcome.detail || null,
      warning: outcome.warning || '',
      error: ok ? '' : String(outcome.error || '检查未通过').slice(0, 280),
    };
    results.push(record);
    try {
      logger?.info('发布前检查', JSON.stringify({taskId: taskId || null, jobId: jobId || null, stage: record.name, startedAt: record.startedAt, durationMs: record.durationMs, ok: record.ok, warning: record.warning || undefined, error: record.error || undefined, detail: record.detail || undefined}));
    } catch {}
    if (!record.ok) return {passed: false, stages: results, failedStage: record.name};
  }
  return {passed: true, stages: results, failedStage: ''};
}

module.exports = {
  PREFLIGHT_STAGES,
  JOB_PHASES,
  PHASE_TRANSITIONS,
  isLegalPhaseTransition,
  validateCompositeAsset,
  assessColorBgPreflight,
  sniffImageMime,
  FACEBOOK_HOME_URL,
  PRE_PUBLISH_CHECK_STAGE_NAMES,
  DEFAULT_PRE_PUBLISH_STAGE_WAIT_MS,
  MAX_PRE_PUBLISH_STAGE_WAIT_MS,
  DEFAULT_POST_PUBLISH_DISPLAY_WAIT_MS,
  MAX_POST_PUBLISH_DISPLAY_WAIT_MS,
  clampPrePublishStageWaitMs,
  clampPostPublishDisplayWaitMs,
  assessHomeCheck,
  assessPageHomeCheck,
  assessGroupCheck,
  assessPublishedDisplay,
  buildPostPublishCheckItems,
  pollCreateEntry,
  describeEntryFailure,
  runManualBrowse,
  MAX_MANUAL_WAIT_MS,
  clampManualWaitMs,
  clampPostPublishCheckWaitMs,
  DEFAULT_POST_PUBLISH_CHECK_WAIT_MS,
  MAX_POST_PUBLISH_CHECK_WAIT_MS,
  createManualWaiter,
  decidePostCheck,
  DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS,
  DEFAULT_PREFLIGHT_CONTENT_WAIT_MS,
  DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT,
  MAX_PREFLIGHT_CONTENT_CHECK_COUNT,
  MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS,
  MAX_PREFLIGHT_CONTENT_WAIT_MS,
  PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES,
  PREFLIGHT_MAX_BASELINE_SCROLLS,
  clampPreflightPageLoadWaitMs,
  clampPreflightContentWaitMs,
  clampPreflightContentCheckCount,
  preflightWaitToDisplay,
  preflightWaitFromInput,
  checkPreflightContent,
  runPreflightStages,
  waitForPageLoad,
  shouldKeepScrolling,
};
