'use strict';

const crypto = require('node:crypto');
const {captionsMatch, comparableCaption, captionsMatchForPublished} = require('./caption.cjs');
const {installClickMarker, showVisualStep, visualClick, visualFill, clearField, operationPace} = require('./browser-visual.cjs');
const {scanTopLayerTargets, pickBestLocalTarget, locateTargetWithAI, diagnoseScreenWithAI, clickCoordinatesVisibly} = require('./browser-ai-vision.cjs');
const {CREATE_POST_LABELS, SUBMIT_LABELS, findControlByText, dismissInterruptions, withRecovery, describePageState, saveDiagnosticScreenshot} = require('./browser-operator.cjs');
const fs = require('node:fs');
const os = require('node:os');
const {createBrowserQueue, clampMaxBrowsers} = require('./browser-queue.cjs');
const {parseFacebookCookies} = require('./cookie-import.cjs');
const path = require('node:path');
const {profileKey, pageKnownIds, profileMatches, pageAuthorMatches, groupSlugFromURL, groupKnownOwners, onPublishTarget, onPublishTargetOrComposer, scanComposer} = require('./browser-identity.cjs');
const {createFacebookPageInBrowser} = require('./browser-page-create.cjs');
const {commentAndPinOnPostInBrowser, editFacebookPostInBrowser, dismissFacebookObstructions, probeExtensionPasteIdButton, applyExtensionPasteIdInComposer, randomPostSaveLingerMs, randomPinCommentLingerMs} = require('./browser-post-actions.cjs');
const {normalizeMetricsSnapshot} = require('./post-edit-summary.cjs');
const {evaluateAutoEditDecision, mergeGlobalDecisionRule} = require('./auto-edit-rules.cjs');
const {warmUpBrowse, nurtureAccountBrowse, clampWarmUpDurationMs, DEFAULT_WARMUP_DURATION_MS} = require('./browser-warmup.cjs');
const {normalizeNurtureState, isInTimeWindows} = require('./nurture.cjs');
const {runPreflightStages, checkPreflightContent, clampPreflightPageLoadWaitMs, clampPreflightContentWaitMs, clampPreflightContentCheckCount, clampPostPublishCheckWaitMs, DEFAULT_POST_PUBLISH_CHECK_WAIT_MS, waitForPageLoad, shouldKeepScrolling, PREFLIGHT_CONTENT_CHECK_MAX_ARTICLES, PREFLIGHT_MAX_BASELINE_SCROLLS, validateCompositeAsset, sniffImageMime, clampManualWaitMs, createManualWaiter, decidePostCheck, isLegalPhaseTransition, assessColorBgPreflight, FACEBOOK_HOME_URL, clampPrePublishStageWaitMs, clampPostPublishDisplayWaitMs, assessHomeCheck, assessPageHomeCheck, assessGroupCheck, assessPublishedDisplay, buildPostPublishCheckItems, pollCreateEntry, runManualBrowse} = require('./browser-preflight.cjs');
const {publishColorPost, fetchLiveActorId, formatAdapterLog, ADAPTER_RISK_NOTICE, validateImageFile, clearTokenCache, redactToken} = require('./color-post-adapter.cjs');
const {buildLinkBackfill} = require('./color-bg-publish.cjs');
const {listProfileExtensions, readSyncedLoadExtensionDirs} = require('./extension-sync.cjs');
const {intervalReadyAtMs} = require('./scheduler.cjs');
const {
  validateBrowserExecutablePath,
  resolveDefaultPageInterval,
  resolveJobPageInterval,
  effectiveMaxBrowsersForState,
  resolveFailedJobRetrySettings,
  isRetryablePublishFailure,
  rankHealthyAccountsForPage,
  isPagePublishRecord,
  canonicalPostURL,
  appendRecordPinnedComment,
} = require('./domain.cjs');
const {logDiagnosis} = require('./logger.cjs');
// V8.1.12 B 路：匿名 fetch 与 Python 子进程已删除。background-collect
// 只留账号浏览器内的页面 HTML 解析（extractPartialMetrics）+ 链接
// 校验 / 时间范围；采集只走已登录账号浏览器。
const {extractPartialMetrics, sanitizePlausibleViews, inCollectRange, validatePostUrl, guessType} = require('./background-collect.cjs');
const {
  SELECTORS, officialFacebookURL, articleScan, scanCreateEntry, chooseArticle, extractMetrics,
  selectThumbnail, composerIdentity, publishedEvidence, targetMatches, inferGroupSlugFromScan, cleanPublishedLink, samePost, postIdentity, scanEvidenceSummary, diagnosticRoute, collectionScanSummary,pendingPostCandidates,mediaVerificationCandidates,videoVerificationCandidates,mergeArticleScans,VIDEO_PROCESSING_NOTICE_RE,parseRelativeAgeMinutes,isPostFreshForSubmit,articleLinkAgeMinutes,
} = require('./browser-selectors.cjs');

const TERMINAL = new Set(['succeeded', 'partial', 'needs_user', 'failed', 'canceled']);
const RUNNING = new Set(['queued', 'running']);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => structuredClone(value);
const nowISO = () => new Date().toISOString();

class UserActionError extends Error { constructor(message, code = 'needs_user') { super(message); this.code = code; } }
class TaskCanceled extends Error { constructor() { super('任务已停止'); this.code = 'canceled'; } }
class AbortCollect extends Error { constructor(message = '采集已停止') { super(message); this.code = 'aborted'; } }

// V8.1.30: 提交前账号异常判定 —— 账号封禁/受限、登录失效、无法切换专页身份、
// 无专页或小组发帖权限时，绝不直接判发布失败，而是自动随机切换同专页其他绑定账号继续发帖。
const ACCOUNT_SWITCHABLE_RE = /账号受限|受限冷却|已被封禁|已被停用|已被锁定|账号被|临时受限|功能受限|特定操作已被限制|某些操作已被限制|异常活动|在你的移动设备上打开\s*Facebook|在你的手機上開啟\s*Facebook|verify your identity on your mobile|open facebook on your mobile device|unusual activity|certain actions.*restricted|account suspended|account has been disabled|account locked|checkpoint|无法切换到目标专页身份|无法确认目标专页身份|编辑器身份未通过核对|专页身份|无专页权限|没有专页权限|未找到创建帖子入口|无法创建帖子|发布账号尚未验证|请先完成账号登录|登录已过期|身份未通过|switch-not-confirmed|identity-option-not-unique|not-a-member|cannot post|you can't post|暂不能发帖|被限制发布|未能找到账号菜单|找不到 Facebook 账号菜单/i;
const ACCOUNT_NON_SWITCHABLE_RE = /重复内容|重复帖文|duplicate|正文和素材均为空|背景样式无效|本地文件|素材不存在|原件丢失|已离开此排帖|快照不一致|编辑器已有内容|彩色背景任务需人工/i;

function isAccountSwitchableError(error) {
  if (!error) return false;
  if (error instanceof TaskCanceled) return false;
  if (error.code === 'account_restricted') return true;
  const msg = String(error.message || error || '');
  if (!msg || ACCOUNT_NON_SWITCHABLE_RE.test(msg)) return false;
  return ACCOUNT_SWITCHABLE_RE.test(msg);
}

function pickRandomFallbackAccount({pageId, triedIds = [], state, busyAccountIds = [], rng = Math.random} = {}) {
  if (!pageId || !state) return null;
  const tried = new Set(triedIds);
  const busy = new Set(busyAccountIds);
  const bound = (state.bindings || [])
    .filter(b => b.page === pageId && b.account && !tried.has(b.account) && !busy.has(b.account))
    .map(b => (state.accounts || []).find(x => x.id === b.account))
    .filter(Boolean)
    .filter(a => a.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(a.status || '')));
  if (!bound.length) return null;
  const ordered = shuffleWithRng(bound, rng).sort((x, y) => (y.status === 'verified' ? 1 : 0) - (x.status === 'verified' ? 1 : 0));
  return ordered[0] || null;
}

function shuffleWithRng(items, rng = Math.random) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const r = typeof rng === 'function' ? Number(rng()) : Math.random();
    const unit = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0;
    const j = Math.floor(unit * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// V8.1.11: 发布阶段机 —— 普通图文与彩色背景图文是两条分开的
// 阶段序列, 不共用一个含糊的“正在发布”:
//   普通图文: open-editor → fill-caption → upload-media →
//     verify-submit-ready → submit-publish → fetch-link →
//     postcheck → close-browser
//   彩色背景直接适配: adapter-publish (内含取令牌→传图→发帖→
//     读链接, 适配器内部另有 stage) → postcheck → close-browser
// 每个阶段进出都记日志 (阶段名、时间、耗时、结果); 阶段只写在
// 任务对象 (task.publishStage / task.publishStageLog, 纯数据,
// 可 structuredClone) 上, 不动 job.phase 的四阶段状态机。
// 阶段超时用 withStageTimeout 强制, 绝不无限卡住。
const PUBLISH_STAGES_WEB = ['open-editor', 'fill-caption', 'upload-media', 'verify-submit-ready', 'submit-publish', 'fetch-link', 'postcheck', 'close-browser'];
const PUBLISH_STAGES_COLOR_BG = ['adapter-publish', 'postcheck', 'close-browser'];
const PUBLISH_STAGE_LABELS = {
  'open-editor': '正在打开编辑器', 'fill-caption': '正在填写正文', 'upload-media': '正在上传图片',
  'verify-submit-ready': '正在核对提交条件', 'submit-publish': '正在提交发布', 'fetch-link': '正在获取帖文链接',
  'adapter-publish': '彩色背景直接适配发布', 'postcheck': '正在进行发布后检查', 'close-browser': '正在关闭浏览器',
};
const PUBLISH_STAGE_TIMEOUTS_MS = {
  'open-editor': 60000, 'fill-caption': 45000, 'upload-media': 120000,
  'verify-submit-ready': 120000, 'submit-publish': 60000, 'fetch-link': 200000,
  'adapter-publish': 180000, 'postcheck': 200000, 'close-browser': 30000,
};
// V8.1.46/V8.1.52: 视频上传与提交后转码处理比图片慢得多；基础等待 8 分钟，
// 若检测到 Facebook「正在处理视频」横幅则自动延长至最长 15 分钟等待转码完毕。
const VIDEO_UPLOAD_TIMEOUT_MS = 480000;
const VIDEO_SUBMIT_READY_TIMEOUT_MS = 480000;
const VIDEO_FETCH_LINK_ATTEMPTS = 480;
const VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS = 900000;
class StageTimeoutError extends UserActionError {
  constructor(stage, timeoutMs) {
    super(`阶段“${PUBLISH_STAGE_LABELS[stage] || stage}”超时（${timeoutMs} 毫秒），任务已停止，未提交。`, 'failed');
    this.name = 'StageTimeoutError';
    this.stage = stage;
    this.timeoutMs = timeoutMs;
  }
}
function withStageTimeout(promise, timeoutMs, stage, {setTimer = setTimeout, clearTimer = clearTimeout} = {}) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimer(() => reject(new StageTimeoutError(stage, timeoutMs)), timeoutMs); timer.unref?.(); });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimer(timer));
}
function createPublishStageTracker({task, jobId = '', logger, clock = Date.now} = {}) {
  function enter(stage, detail = null) {
    const startedAt = new Date(clock()).toISOString();
    task.publishStage = {current: stage, startedAt, startedMs: clock()};
    if (!Array.isArray(task.publishStageLog)) task.publishStageLog = [];
    try { logger?.info('发布阶段开始', JSON.stringify({taskId: task.id || null, jobId: jobId || task.jobId || null, stage, label: PUBLISH_STAGE_LABELS[stage] || stage, startedAt, sourceFile: 'src/main/browser.cjs', sourceFunction: 'createPublishStageTracker'})); } catch {}
    return startedAt;
  }
  function exit(stage, ok = true, detail = null) {
    const endedMs = clock();
    const startedMs = task.publishStage?.current === stage ? task.publishStage.startedMs : endedMs;
    const record = {stage, label: PUBLISH_STAGE_LABELS[stage] || stage, startedAt: task.publishStage?.startedAt || new Date(endedMs).toISOString(), endedAt: new Date(endedMs).toISOString(), durationMs: Math.max(0, endedMs - (Number(startedMs) || endedMs)), ok: ok !== false, detail: detail || null};
    if (!Array.isArray(task.publishStageLog)) task.publishStageLog = [];
    task.publishStageLog.push(record);
    task.publishStage = {current: '', startedAt: '', startedMs: 0};
    try { logger?.info('发布阶段结束', JSON.stringify({taskId: task.id || null, jobId: jobId || task.jobId || null, stage, label: record.label, durationMs: record.durationMs, ok: record.ok, detail: record.detail || undefined, sourceFile: 'src/main/browser.cjs', sourceFunction: 'createPublishStageTracker'})); } catch {}
    return record;
  }
  function current() { return task.publishStage?.current || ''; }
  return {enter, exit, current};
}
// 提交状态三态 (V8.1.11, P0-2/P0-3 的根因修复): 只有真正执行过
// 提交动作才算 submitted。task.publishSubmission 由提交边界写下
// (网页: 点发布按钮后; 适配器: GraphQL 成功返回后); 旧任务行只有
// submissionAttemptedAt 时按“已提交”保守处理 (V8.1.10 及以前的
// 标记本来就是提交前写的, 只能保守, 不能反推为未提交)。
function resolveSubmissionState({task = null, job = null} = {}) {
  const s = task?.publishSubmission;
  if (s && typeof s.state === 'string') return {state: s.state, confirmed: s.state === 'submitted' || s.state === 'yes' || s.state === 'submitted-unknown' || s.confirmed === true, method: s.method || ''};
  if (job?.submissionAttemptedAt || task?.submissionAttempted) return {state: 'submitted', confirmed: true, method: ''};
  return {state: 'not-submitted', confirmed: false, method: ''};
}
// V8.1.11: “保存诊断信息后自动关闭浏览器”设置 (默认开)。
// 设置键 autoCloseBrowserAfterDiagnostics 已在 domain.cjs 与
// 设置界面里 (默认 true, 见 Settings.jsx “保存诊断信息后自动
// 关闭浏览器”); 这里读不到键时按默认开处理, 键存在且显式关掉
// 时才保留浏览器。
function shouldCloseBrowserAfterDiagnosis(settings = {}) {
  return settings?.autoCloseBrowserAfterDiagnostics !== false;
}
// maybeAutoClosePostBrowser / applyCloseDecision 写下的最终浏览器
// 释放结果, 供 finalizePublishTaskEnd 与 runTask 复用同一口径。
function deriveCloseResult(task) {
  const recordedRelease = task.autoCloseDecision?.browserReleaseResult;
  if (recordedRelease && recordedRelease !== 'closing') return recordedRelease;
  if (task.autoClosedBrowser === true) return 'closed';
  if (task.autoCloseDecision?.close) return 'failed';
  return 'kept:' + String(task.autoCloseDecision?.reason || 'unknown');
}
// 编辑器上传状态的纯判断 (V8.1.11, P0-1): 输入一次轮询读到的
// 编辑器状态, 输出上传是在进行、已就绪、已失败还是超时。
// 只认明确信号: 有失败提示文本即失败; 有图片且无进度条即就绪;
// 否则仍在上传; 超过时间上限即超时。
const DEFAULT_DELAYED_CLOSE_MIN_MS = 30000;
const DEFAULT_DELAYED_CLOSE_MAX_MS = 60000;
const COMPOSER_UPLOAD_ERROR_PATTERN = /上传失败|无法上传|上传出错|上传失败，请重试|Something went wrong|failed to upload|upload failed|couldn'?t upload/i;
function assessComposerUploadState({imageCount = 0, minImages = 1, hasProgress = false, hasError = false, errorText = '', elapsedMs = 0, timeoutMs = 120000, isVideo = false, videoCount = null, mediaPreviewCount = null, baselineVideoCount = null, baselinePreviewCount = null, minVideoSettleMs = 2000} = {}) {
  const required = Math.max(1, Number(minImages) || 1);
  const mediaLabel = isVideo ? '视频' : '图片';
  if (hasError) return {state: 'failed', ok: false, error: `编辑器里${mediaLabel}上传失败` + (errorText ? '：' + String(errorText).slice(0, 200) : '。')};
  if (!hasProgress) {
    if (isVideo) {
      const hasVideoProbe = Number.isFinite(videoCount) && Number.isFinite(baselineVideoCount);
      const hasPreviewProbe = Number.isFinite(mediaPreviewCount) && Number.isFinite(baselinePreviewCount);
      const videoAdded = hasVideoProbe && videoCount > baselineVideoCount;
      const previewAdded = hasPreviewProbe && mediaPreviewCount > baselinePreviewCount;
      // Wait past a short settle window so Facebook has time to mount the video preview & progressbar;
      // never treat the composer's existing 5 avatar/toolbar <img> icons as a finished video upload in 120ms.
      if (Number(elapsedMs) >= Number(minVideoSettleMs)) {
        if (hasVideoProbe || hasPreviewProbe) {
          if (videoAdded || previewAdded || Number(elapsedMs) >= 6000) return {state: 'ready', ok: true, error: ''};
        } else if (Number(imageCount) >= required) {
          return {state: 'ready', ok: true, error: ''};
        }
      }
    } else if (Number(imageCount) >= required) {
      return {state: 'ready', ok: true, error: ''};
    }
  }
  if (Number(elapsedMs) >= Number(timeoutMs)) {
    const secs = Math.round(Number(timeoutMs) / 1000);
    return {state: 'timeout', ok: false, error: isVideo ? `编辑器里视频上传超时（${secs} 秒内未确认上传完成），任务已停止，未提交。` : `编辑器里图片上传超时（${timeoutMs} 毫秒内未确认上传完成），任务已停止，未提交。`};
  }
  return {state: 'uploading', ok: true, error: ''};
}
// 轮询编辑器里的上传状态, 直到就绪/失败/超时。只读编辑器内
// 的图片数、进度条与失败提示文本, 不点任何按钮。dialog 需有
// evaluate(fn) (Playwright 对话框定位器与测试 fake 均满足)。
// 上传状态探针 (具名函数, 供 dialog.evaluate 调用): 读编辑器里
// 的图片数、进度条与失败提示文本。具名是为了测试替身能按
// fn.name 区分它与身份核对等其他 evaluate 调用 (与 articleScan
// 同款做法, 见 v802-publishing / v811-photo-and-acting 的 fake
// dialog.evaluate)。
function composerUploadProbe(el) {
  const visible = n => {
    try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return true; }
  };
  const videos = [...el.querySelectorAll('video')];
  const imgs = [...el.querySelectorAll('img')];
  const mediaPreviewCount = imgs.filter(im => {
    const src = String(im.currentSrc || im.src || '');
    const box = typeof im.getBoundingClientRect === 'function' ? im.getBoundingClientRect() : {width: 0, height: 0};
    const large = (box.width >= 96 && box.height >= 64) || (Number(im.naturalWidth || 0) >= 96 && Number(im.naturalHeight || 0) >= 64);
    return visible(im) && (src.startsWith('blob:') || src.startsWith('data:image/') || large);
  }).length + videos.length;
  let uiText = '';
  try {
    const clone = typeof el.cloneNode === 'function' ? el.cloneNode(true) : null;
    if (clone && typeof clone.querySelectorAll === 'function') {
      clone.querySelectorAll('[contenteditable="true"]').forEach(n => n.remove());
    }
    uiText = String((clone ? (clone.innerText || clone.textContent) : el.innerText) || '').slice(0, 600);
  } catch {
    uiText = String(el.innerText || '').slice(0, 600);
  }
  const hasProgress = Boolean(
    el.querySelector('[role="progressbar"]') ||
    /(?:\buploading\b|正在上传|正在上傳|上传中|上傳中|处理视频|處理影片|processing\s+video|video\s+is\s+processing)/i.test(uiText)
  );
  return {
    imageCount: imgs.length + videos.length,
    videoCount: videos.length,
    mediaPreviewCount,
    hasProgress,
    text: String(el.innerText || '').slice(0, 500),
  };
}
async function waitForComposerUploadState(dialog, {timeoutMs = 120000, pollMs = 500, minImages = 1, isVideo = false, baselineVideoCount = null, baselinePreviewCount = null, minVideoSettleMs = 2000, sleep = delay, clock = Date.now, shouldCancel = null, onProgress = null} = {}) {
  const started = clock();
  let lastProgressReportAt = 0;
  for (;;) {
    if (typeof shouldCancel === 'function' && shouldCancel()) throw new TaskCanceled();
    const elapsedMs = clock() - started;
    let snapshot = {imageCount: 0, hasProgress: false, text: ''};
    try {
      snapshot = await dialog.evaluate(composerUploadProbe);
    } catch (error) {
      return {state: 'failed', ok: false, error: '读取编辑器上传状态失败：' + String(error?.message || error).slice(0, 200), elapsedMs: clock() - started};
    }
    const errorMatch = String(snapshot.text || '').match(COMPOSER_UPLOAD_ERROR_PATTERN);
    const assessed = assessComposerUploadState({
      imageCount: snapshot.imageCount || 0,
      minImages,
      hasProgress: Boolean(snapshot.hasProgress),
      hasError: Boolean(errorMatch),
      errorText: errorMatch ? errorMatch[0] : '',
      elapsedMs,
      timeoutMs,
      isVideo,
      videoCount: Number.isFinite(snapshot.videoCount) ? snapshot.videoCount : null,
      mediaPreviewCount: Number.isFinite(snapshot.mediaPreviewCount) ? snapshot.mediaPreviewCount : null,
      baselineVideoCount,
      baselinePreviewCount,
      minVideoSettleMs,
    });
    if (assessed.state !== 'uploading') return {...assessed, imageCount: snapshot.imageCount || 0, videoCount: snapshot.videoCount ?? 0, elapsedMs: clock() - started};
    if (typeof onProgress === 'function' && elapsedMs - lastProgressReportAt >= 15000) {
      lastProgressReportAt = elapsedMs;
      try { await onProgress(elapsedMs, timeoutMs); } catch {}
    }
    await sleep(Math.min(pollMs, Math.max(0, timeoutMs - elapsedMs)));
  }
}

async function expandSeeMoreInPage(page) {
  if (!page || typeof page.evaluate !== 'function') return 0;
  try {
    return await page.evaluate(() => {
      const visible = el => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const re = /^(?:\.{1,3}|…)?\s*(?:See\s+more|Show\s+more|Read\s+more|查看更多|展開|展开|顯示更多|显示更多|閱讀更多|阅读更多|Prikaži\s+više|Прикажи\s+више|Види\s+више|Vidi\s+više|Вижте\s+още)$/i;
      const root = document.querySelector('[role="main"]') || document.querySelector('[role="dialog"]') || document.body;
      if (!root) return 0;
      const btns = [...root.querySelectorAll('div[role="button"],span[role="button"],button,a[role="button"]')].filter(el => {
        if (!visible(el)) return false;
        if (el.closest('[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"],form')) return false;
        const txt = String(el.innerText || '').trim();
        return re.test(txt);
      });
      let clicked = 0;
      for (const btn of btns.slice(0, 6)) {
        try { btn.click(); clicked++; } catch {}
      }
      return clicked;
    });
  } catch { return 0; }
}
// V8.1.65: Facebook 小组信息流与成员发帖页 (/groups/<id>/user/<memberId>/) 的时间戳链接（如“8分钟”“刚刚”）
// 初始常为 href="#"，直到鼠标悬停/聚焦才由 React 水合出真实的 /groups/<id>/posts/<postId>/ 永久链接。
// 本辅助函数只读触发悬停/聚焦，绝不点击发布或互动按钮。
async function hydrateArticleTimestampLinks(page, maxArticles = 6) {
  if (!page || typeof page.evaluate !== 'function') return 0;
  try {
    const targets = await page.evaluate((limit) => {
      const visible = el => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const timeRe = /^(?:just now|a moment ago|\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?:\s+ago)?|刚刚|剛剛|\d+\s*(?:秒|分钟|分鐘|小时|小時|天)前?|управо сада|upravo sada|пре\s+\d+.*|pre\s+\d+.*)$/i;
      const postHrefRe = /\/(?:posts|permalink)\/[^/?#]+|[?&](?:story_fbid|multi_permalinks)=/i;
      const root = document.querySelector('[role="main"]') || document.body;
      if (!root) return [];
      const articles = [...root.querySelectorAll('[role="article"],article,[data-pagelet^="FeedUnit_"]')]
        .filter(el => visible(el) && !el.parentElement?.closest('[role="article"],article'))
        .slice(0, limit);
      const boxes = [];
      for (const art of articles) {
        const links = [...art.querySelectorAll('a,[role="link"]')].filter(n => visible(n) && !n.closest('[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"]'));
        for (const n of links) {
          const href = String(n.getAttribute('href') || '');
          if (postHrefRe.test(href)) continue;
          const txt = [n.innerText, n.getAttribute('aria-label'), n.getAttribute('title')]
            .map(v => String(v || '').replace(/\s+/g, ' ').trim())
            .find(v => v && timeRe.test(v));
          if (!txt) continue;
          try {
            n.dispatchEvent(new MouseEvent('pointerover', {bubbles: true}));
            n.dispatchEvent(new MouseEvent('mouseenter', {bubbles: false}));
            n.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
            n.focus?.({preventScroll: true});
          } catch {}
          const r = n.getBoundingClientRect();
          boxes.push({x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)});
          break;
        }
      }
      return boxes;
    }, maxArticles);
    if (Array.isArray(targets) && targets.length && page.mouse && typeof page.mouse.move === 'function') {
      for (const pt of targets.slice(0, 4)) {
        if (pt.x > 0 && pt.y > 0) {
          try { await page.mouse.move(pt.x, pt.y); } catch {}
        }
      }
    }
    return Array.isArray(targets) ? targets.length : 0;
  } catch { return 0; }
}
// V8.1.65: 当只读探针页上目标专页的新视频帖时间戳仍为懒加载 href="#" 时，点击该条帖文自身的时间戳打开详情页获取真实 URL。
async function clickArticleTimestampToOpenDetail(page, articleIndex = 0) {
  if (!page || typeof page.evaluate !== 'function') return false;
  try {
    const pt = await page.evaluate((idx) => {
      const visible = el => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const timeRe = /^(?:just now|a moment ago|\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?:\s+ago)?|刚刚|剛剛|\d+\s*(?:秒|分钟|分鐘|小时|小時|天)前?|управо сада|upravo sada|пре\s+\d+.*|pre\s+\d+.*)$/i;
      const root = document.querySelector('[role="main"]') || document.body;
      if (!root) return null;
      const articles = [...root.querySelectorAll('[role="article"],article,[data-pagelet^="FeedUnit_"]')]
        .filter(el => visible(el) && !el.parentElement?.closest('[role="article"],article'));
      const art = articles[idx];
      if (!art) return null;
      const links = [...art.querySelectorAll('a,[role="link"]')].filter(n => visible(n) && !n.closest('[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"]'));
      const hit = links.find(n => [n.innerText, n.getAttribute('aria-label'), n.getAttribute('title')].some(v => timeRe.test(String(v || '').replace(/\s+/g, ' ').trim())));
      if (!hit) return null;
      hit.scrollIntoView?.({block: 'center'});
      const r = hit.getBoundingClientRect();
      return {x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};
    }, articleIndex);
    if (!pt || pt.x <= 0 || pt.y <= 0) return false;
    if (page.mouse && typeof page.mouse.click === 'function') {
      await page.mouse.click(pt.x, pt.y);
      return true;
    }
    return false;
  } catch { return false; }
}
// 本地上传文件的纯判断 (V8.1.11, P0-1): 调用方读磁盘后传入
// exists/sizeBytes/sniffedMime, 这里只作判定。图片必须文件头可
// 解码 (sniffImageMime 非空); 视频只验存在且非空 (不解码视频);
// 文件不存在/为空/图片头非法都在上传前拦截, 并写明原因。
function assessLocalUploadFile({exists = false, sizeBytes = 0, mime = '', sniffedMime = ''} = {}) {
  const size = Number(sizeBytes) || 0;
  if (!exists) return {ok: false, sizeBytes: size, mime: String(mime || ''), error: '排帖保存的素材文件不存在，上传前已拦截，未提交。'};
  if (size <= 0) return {ok: false, sizeBytes: size, mime: String(mime || ''), error: '排帖保存的素材文件为空（0 字节），上传前已拦截，未提交。'};
  if (String(mime || '').startsWith('image/') && !String(sniffedMime || '').startsWith('image/')) return {ok: false, sizeBytes: size, mime: String(mime || ''), error: '排帖保存的图片文件头不是图片格式，上传前已拦截，未提交。'};
  return {ok: true, sizeBytes: size, mime: String(mime || ''), error: ''};
}
// 读磁盘版: 存在性 + 大小 + 文件头嗅探, 再调上面的纯判断。
// 只读前 12 字节, 不读整个文件、不解码像素。
function inspectLocalUploadFile(file, job = {}) {
  const mime = String(job.assetMime || '');
  if (!file || !fs.existsSync(file)) return assessLocalUploadFile({exists: false, sizeBytes: 0, mime});
  let sizeBytes = 0, sniffedMime = '';
  try {
    sizeBytes = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(12); const read = fs.readSync(fd, buf, 0, 12, 0); sniffedMime = read >= 4 ? sniffImageMime(buf.subarray(0, read)) : ''; }
    finally { fs.closeSync(fd); }
  } catch { return assessLocalUploadFile({exists: true, sizeBytes: 0, mime}); }
  return assessLocalUploadFile({exists: true, sizeBytes, mime, sniffedMime});
}

// V8.1.5 任务 2: 发布后自动关闭浏览器的“关不关”纯决策, 可单测。
// 只在同时满足时关: 任务是发布类 (publish / recheck-link /
// recover-link, 三者都以 savePublishedResult 写库收尾)、任务已
// succeeded、结果里有带真实链接的成功项 (即链接已保存、已写库)、
// 设置开启、该账号的浏览器 context 还在、无其他正在运行的同账号
// 任务、无其他任务的待核查草稿、该 context 里没有除本任务外的
// 有意义标签页。排队等待中的任务不再拦关闭 (V8.1.4 改动点,
// 见 UPGRADE_V8_1_4_TO_V8_1_5_DRAFT_MAIN.md): 关掉后队列唯一
// 释放出口 (pump 的 finally) 会立即释放并发名额并跑下一条,
// 下一条会按需重新打开自己的浏览器 (持久化 profile 还在)。
// 有意义标签页 = 未关闭且 URL 不是 about:blank 的页: 持久化
// context 启动时自带的 about:blank 空白页不算“用户另开了页面”。
const AUTO_CLOSE_TYPES = new Set(['publish', 'recheck-link', 'recover-link']);
// V8.1.6: 轻量资源采样 (纯函数, 可单测, 供 IPC 调用)。
// 用实测值, 不编造数字: process.memoryUsage() 的 RSS/堆、
// os.freemem()/totalmem() 的可用内存、队列状态、当前 context 数
// (每个持久化 context 对应一个浏览器)。内存不足的警告条件是
// 可用内存 < 15% 或 < 512MB (以本次实测采样为准)。
// 调用方 (浏览器服务) 每 5 秒缓存一次, 不要高频采样。
const RESOURCE_WARNING_FREE_FRACTION = 0.15;
const RESOURCE_WARNING_FREE_BYTES = 512 * 1024 * 1024;
function collectResourceSnapshot({queueStatus = null, contextCount = 0, memoryUsage = process.memoryUsage, freeMem = os.freemem, totalMem = os.totalmem, sampledAt = new Date().toISOString()} = {}) {
  const mem = typeof memoryUsage === 'function' ? memoryUsage() : memoryUsage || {};
  const free = typeof freeMem === 'function' ? freeMem() : freeMem;
  const total = typeof totalMem === 'function' ? totalMem() : totalMem;
  const freeFraction = Number.isFinite(free) && Number.isFinite(total) && total > 0 ? free / total : null;
  const warning = (freeFraction !== null && freeFraction < RESOURCE_WARNING_FREE_FRACTION) || (Number.isFinite(free) && free < RESOURCE_WARNING_FREE_BYTES);
  const running = queueStatus?.running ?? 0, waiting = queueStatus?.waiting ?? 0, maxBrowsers = queueStatus?.maxBrowsers ?? 0;
  return {
    sampledAt,
    memory: {rss: mem.rss ?? null, heapUsed: mem.heapUsed ?? null, heapTotal: mem.heapTotal ?? null, external: mem.external ?? null, freeMem: free ?? null, totalMem: total ?? null, freePercent: freeFraction === null ? null : Math.round(freeFraction * 1000) / 10},
    queue: {running, waiting, maxBrowsers, availableSlots: Math.max(0, maxBrowsers - running)},
    browsers: {contexts: contextCount, browsers: contextCount},
    warning,
    warningReason: warning ? (freeFraction !== null && freeFraction < RESOURCE_WARNING_FREE_FRACTION ? `可用内存仅剩 ${Math.round(freeFraction * 1000) / 10}%, 低于 15%${Number.isFinite(free) && free < RESOURCE_WARNING_FREE_BYTES ? '，且低于 512MB' : ''}。` : '可用内存低于 512MB。') : '',
  };
}
// V8.1.7: 已关闭对象守卫 —— Playwright 的 "Target page, context or
// browser has been closed" 报错来自对已关闭对象调 locator.count /
// click / fill。所有操作 page/context/browser 的入口先过这组守卫:
// page.isClosed() 本身也可能抛错, 一律 try/catch 包住, 抛错即视
// 为已关闭。已关闭时抛 BrowserClosedError (code 'browser-closed'),
// 调用方走重建/失败处理, 绝不继续操作已关闭对象。
class BrowserClosedError extends Error {
  constructor(where = 'browser') {
    super(`浏览器页面已关闭（Target page, context or browser has been closed），将重建浏览器后重试/或按任务失败处理 [${where}]`);
    this.name = 'BrowserClosedError';
    this.code = 'browser-closed';
    this.where = where;
  }
}
const TARGET_CLOSED_PATTERN = /target page, context or browser has been closed|browser has been closed|page has been closed|context has been closed|target closed|Target\.createTarget|Failed to open a new tab/i;
function isTargetClosedError(error) { return !!error && TARGET_CLOSED_PATTERN.test(String(error?.message || error || '')); }
function isPageClosed(page) {
  if (!page) return true;
  try { return page.isClosed?.() === true; } catch { return true; }
}
function isContextClosed(context) {
  if (!context) return true;
  // 没有 pages() 方法的不是 Playwright context (如测试 stub),
  // 无法判定为已关闭, 不当作已关闭处理; 只有 pages() 存在且调用
  // 抛错时才视为已关闭。
  if (typeof context.pages !== 'function') return false;
  try { context.pages(); return false; } catch { return true; }
}
function assertPageOpen(page, where = 'browser') { if (isPageClosed(page)) throw new BrowserClosedError(where); return page; }
function assertContextOpen(context, where = 'browser') { if (isContextClosed(context)) throw new BrowserClosedError(where); return context; }
// 把底层抛出的已关闭错误统一成 BrowserClosedError, 其他错误原样透传。
function wrapClosedError(error, where = 'browser') {
  if (error instanceof BrowserClosedError) return error;
  if (isTargetClosedError(error)) { const wrapped = new BrowserClosedError(where); wrapped.cause = error; return wrapped; }
  return error;
}
function pageUrlOf(page) {
  if (typeof page === 'string') return page;
  try { return String(page?.url?.() || ''); } catch { return ''; }
}
// V8.1.7: 标签页归属分类 (纯函数, 可单测)。
// pages: context.pages() 的原始数组; registry: Map 或数组, 每项
// {page, taskId, jobId, accountId, kind}; draftPages: Map 或数组,
// 每项 {jobId, page, accountId}; runningTaskIds: 仍在运行的任务 id
// 集合 —— 已终结任务名下的登记视为过期, 其页面按“用户在使用”
// 处理 (绝不关闭, 例如登录任务结束后留下的账号窗口)。
// 优先级: 已关闭跳过 → about:blank → 他人草稿 (待核查) → 待核查
// 登记 (kind 'review') → 本任务 → 其他运行中任务 → 未登记 (用户)。
// 未登记的标签页一律视为用户自己打开的, 绝不关闭。
function classifyPages(pages, {taskId = '', jobId = '', registry = [], draftPages = [], runningTaskIds = new Set()} = {}) {
  const out = {ownPages: [], otherTaskPages: [], userPages: [], reviewPages: [], blankPages: [], unreadable: false};
  if (!Array.isArray(pages)) return {...out, unreadable: true};
  const registryEntries = registry instanceof Map ? [...registry.values()] : [...(registry || [])];
  const drafts = draftPages instanceof Map ? [...draftPages.entries()].map(([id, d]) => ({jobId: id, ...d})) : [...(draftPages || [])];
  const ownerOf = page => registryEntries.find(e => e.page === page) || null;
  for (const page of pages) {
    if (isPageClosed(page)) continue;
    const url = pageUrlOf(page);
    if (!url || url === 'about:blank') { out.blankPages.push(page); continue; }
    const draft = drafts.find(d => d.page === page && String(d.jobId || '') !== String(jobId || ''));
    if (draft) { out.reviewPages.push(page); continue; }
    const owner = ownerOf(page);
    if (owner && owner.kind === 'review') { out.reviewPages.push(page); continue; }
    if (owner && String(owner.taskId || '') === String(taskId || '')) { out.ownPages.push(page); continue; }
    if (owner && runningTaskIds.has(String(owner.taskId || ''))) { out.otherTaskPages.push(page); continue; }
    out.userPages.push(page);
  }
  return out;
}
// V8.1.7: 只看归属的关页决策 (纯函数, 可单测): 关本任务自己的
// 标签页, 其他任务/用户/待核查的页面一律保留, 浏览器也保留。
function decideClosePages({ownPages = [], otherTaskPages = [], userPages = [], reviewPages = []} = {}) {
  const own = [...ownPages], other = [...otherTaskPages], user = [...userPages], review = [...reviewPages];
  const urls = list => list.map(pageUrlOf).filter(Boolean);
  if (user.length) return {close: false, reason: 'user-pages', closePages: own, keepReason: `保留用户打开的标签页：${urls(user).join('、')}；仅关闭本任务自己的标签页。`};
  if (other.length) return {close: false, reason: 'other-task-pages', closePages: own, keepReason: `保留其他任务的标签页：${urls(other).join('、')}；仅关闭本任务自己的标签页。`};
  if (review.length) return {close: false, reason: 'needs-review', closePages: own, keepReason: `保留待核查窗口的标签页：${urls(review).join('、')}；仅关闭本任务自己的标签页。`};
  return {close: true, reason: 'ok', closePages: own, keepReason: ''};
}
function meaningfulPagesOf(context) {
  let pages;
  try { pages = context.pages(); } catch { return null; }
  return pages.filter(p => { try { return !p.isClosed?.() && p.url() && p.url() !== 'about:blank'; } catch { return false; } });
}
// V8.1.7: 按任务归属决策的纯函数, 可单测。
// 输入改为归属数组: ownPages (本任务登记的 page 对象或 URL)、
// otherTaskPages (其他任务的)、userPages (未登记, 视为用户在用)、
// reviewPages (待核查窗口的)。旧调用仍可传 pageUrls (无归属信息
// 时默认第 1 个是本任务页, 其余按其他任务页处理, 保持兼容)。
// 输出 {close, reason, closePages, keepReason}: close=true 才是
// “连浏览器一起关”; close=false 时 closePages 仍列出要关掉的
// 本任务自己的标签页 —— 绝不能因为多标签页就永久跳过关闭。
// reason: 'ok' / 'not-publish-task' / 'needs-review' / 'failed' /
// 'not-succeeded' / 'no-saved-link' / 'disabled' / 'no-context' /
// 'other-running-task' / 'other-draft' / 'pages-unreadable' /
// 'other-task-pages' / 'user-pages'。旧的 'extra-tabs' 已取消:
// 多标签页不再一票否决, 只在“本任务之外还有其他任务的标签页”
// 时保留浏览器, 但仍关闭本任务自己的标签页; 'setting-off' 改
// 名为 'disabled'。
function decideAutoCloseBrowser({settingEnabled = true, taskType = '', taskStatus = '', results = [], taskId = '', accountId = '', runningTasks = [], otherDrafts = [], ownPages = [], otherTaskPages = [], userPages = [], reviewPages = [], pageUrls, contextExists = true, closeFailedPreSubmit = false, closeNeedsReviewAfterDiagnosis = false, submitted = false} = {}) {
  let own = [...(ownPages || [])], other = [...(otherTaskPages || [])], user = [...(userPages || [])], review = [...(reviewPages || [])];
  const ownershipGiven = own.length || other.length || user.length || review.length;
  if (!ownershipGiven && Array.isArray(pageUrls)) { own = pageUrls.slice(0, 1); other = pageUrls.slice(1); }
  const noPages = (reason, keepReason) => ({close: false, reason, closePages: [], keepReason});
  // V8.1.11: 诊断后关闭 —— 任务已结束、诊断信息 (候选链接/核查
  // 记录/错误详情) 已保存, 不再永久占用浏览器。“保存诊断信息后
  // 自动关闭浏览器”设置默认开 (见 shouldCloseBrowserAfterDiagnosis)。
  // 只在两种情况下走这条路: 提交前失败 (taskStatus 'failed', 确认
  // 未提交) 与已提交待核查 (taskStatus 'needs_user' 且 submitted
  // 为真, 即链接/候选已保存)。草稿任务 (awaiting_review, 未提交)
  // 不走这条路 (submitted 为假, 仍保留浏览器); 其他任务页/用户页/
  // 待核查页/同账号运行任务仍按原规则保留浏览器, 只关本任务页。
  // 默认两个开关都是 false, 旧调用与旧测试的行为一个字都不变。
  // V8.1.98: 「诊断后自动关闭」仅适用于 publish（自动排帖）任务。
  // 人工触发的「重新核查链接 (recheck-link)」与「读取已打开帖文链接 (recover-link)」在
  // 未找到链接或刚为你打开浏览器（needs_user / failed）时必须保留浏览器窗口供人工核对，
  // 绝不能刚弹出来就闪退关窗；仅在确认回填成功（succeeded）后按设置自动关闭。
  const isPublishTask = taskType === 'publish';
  const closingAfterDiagnosis = isPublishTask && (
    (taskStatus === 'failed' && closeFailedPreSubmit === true)
    || (taskStatus === 'needs_user' && closeNeedsReviewAfterDiagnosis === true && submitted === true)
  );
  if (!AUTO_CLOSE_TYPES.has(taskType)) return noPages('not-publish-task', '非发布类任务，不自动关闭浏览器。');
  if (taskStatus === 'needs_user' && !closingAfterDiagnosis) return noPages('needs-review', '任务待核查，保留浏览器窗口供核查。');
  if (taskStatus !== 'succeeded' && !closingAfterDiagnosis) return noPages(taskStatus === 'failed' || taskStatus === 'canceled' ? 'failed' : 'not-succeeded', `任务未成功（${taskStatus}），保留浏览器窗口。`);
  if (!closingAfterDiagnosis && !(results || []).some(r => r && r.status === 'succeeded' && r.link)) return noPages('no-saved-link', '没有已保存的成功链接，保留浏览器窗口。');
  if (settingEnabled === false) return noPages('disabled', '已关闭“发布后自动关闭浏览器”设置。');
  if (!contextExists) return noPages('no-context', '账号浏览器已不存在。');
  if ((runningTasks || []).some(t => t.taskId !== taskId && (t.accountIds || []).includes(accountId))) return {close: false, reason: 'other-running-task', closePages: own, keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭本任务自己的标签页。'};
  if ((otherDrafts || []).length) return {close: false, reason: 'other-draft', closePages: own, keepReason: `同账号还有其他任务的待核查草稿（${[...otherDrafts].join('、')}），保留浏览器；仅关闭本任务自己的标签页。`};
  if (pageUrls === null && !ownershipGiven) return noPages('pages-unreadable', '无法读取浏览器标签页，保留浏览器窗口。');
  return decideClosePages({ownPages: own, otherTaskPages: other, userPages: user, reviewPages: review});
}

// V8.1.34: 真人化会话保活与单号随机 2–5 帖（常见 3–4 帖）自然轮换策略（纯函数，可单测）。
// 记住：真实运营人员不会发一条就秒关浏览器、也不会死板地每 3 条精准一刀切——
// 如果同专页下一条排帖很快就要发，浏览器自然保持打开继续用；发满随机 2–5 帖（或偶发提前收手）
// 后自然关闭浏览器，并通知调度器轮换同专页其他健康绑定账号。
const HUMAN_SESSION_UPCOMING_WINDOW_MS = 35 * 60 * 1000;
function pickHumanSessionBurstTarget(rng = Math.random) {
  const r = typeof rng === 'function' ? Number(rng()) : Math.random();
  const u = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0.5;
  if (u < 0.15) return 2;
  if (u < 0.50) return 3;
  if (u < 0.85) return 4;
  return 5;
}
function decideHumanSessionKeepAlive({
  humanLikeSession = true,
  postsInSession = 1,
  targetBurst = 3,
  hasUpcomingSoon = false,
  nextJobInMs = null,
  hasOtherHealthyAccounts = false,
  rng = Math.random,
} = {}) {
  const count = Math.max(0, Math.trunc(Number(postsInSession) || 0));
  const limit = Math.max(1, Math.trunc(Number(targetBurst) || 3));
  if (!humanLikeSession) {
    return {keepOpen: false, rotateAccount: false, reason: 'human-session-disabled', postsInSession: count, targetBurst: limit};
  }
  if (!hasUpcomingSoon) {
    return {
      keepOpen: false,
      rotateAccount: count >= limit && hasOtherHealthyAccounts,
      reason: 'no-upcoming-soon',
      postsInSession: count,
      targetBurst: limit,
    };
  }
  if (count >= limit) {
    return {
      keepOpen: false,
      rotateAccount: hasOtherHealthyAccounts,
      reason: 'burst-complete-rotate',
      postsInSession: count,
      targetBurst: limit,
    };
  }
  // 像真人一样保留偶发自然收手概率（约 14%）：绝不机械雷同
  const r1 = typeof rng === 'function' ? Number(rng()) : Math.random();
  const u1 = Number.isFinite(r1) ? Math.min(0.999999, Math.max(0, r1)) : 0.5;
  if (u1 < 0.14) {
    const r2 = typeof rng === 'function' ? Number(rng()) : Math.random();
    const u2 = Number.isFinite(r2) ? Math.min(0.999999, Math.max(0, r2)) : 0.5;
    return {
      keepOpen: false,
      rotateAccount: hasOtherHealthyAccounts && u2 < 0.55,
      reason: 'spontaneous-close',
      postsInSession: count,
      targetBurst: limit,
    };
  }
  return {
    keepOpen: true,
    rotateAccount: false,
    reason: 'human-session-keepalive',
    postsInSession: count,
    targetBurst: limit,
    nextJobInMs,
  };
}

function normalizeTotp(secret) {
  const normalized = String(secret || '').replace(/\s/g, '').toUpperCase().replace(/=+$/, '');
  if (!normalized || normalized.length < 16 || normalized.length > 512 || !/^[A-Z2-7]+$/.test(normalized)) throw new UserActionError('二步验证需要有效的 Base32 验证器密钥，不是六位临时验证码。');
  return normalized;
}
function totpCode(secret, {timestamp = Date.now() / 1000, digits = 6} = {}) {
  if (![6, 8].includes(digits) || !Number.isFinite(timestamp) || timestamp < 0) throw new UserActionError('验证码参数或电脑时间无效。');
  const seed = normalizeTotp(secret), alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let accumulator = 0, bits = 0; const bytes = [];
  for (const character of seed) {
    accumulator = (accumulator << 5) | alphabet.indexOf(character); bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((accumulator >>> bits) & 255); accumulator &= (1 << bits) - 1; }
  }
  if (bytes.length < 10) throw new UserActionError('二步验证密钥过短。');
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(timestamp / 30)));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

// The state machine is shared by the real driver and regression tests. Password
// and OTP submissions are each attempted at most once, except that a wrong
// authenticator code is retried once with a fresh code. A checkpoint that only
// a human can clear (CAPTCHA, device approval, SMS code) does not end the
// task: the window stays open and the loop waits for the user to finish, then
// picks the login back up on its own.
async function loginSequence({inspect, submitPassword, submitOtp, credentials, username, wait = delay, canceled = () => false, maxPolls = 120, maxHumanPolls = 1600, clock = Date.now, progress = async () => {}}) {
  let passwordSent = false, otpAttempts = 0, afterPassword = 0, afterOtp = 0, humanWaits = 0, humanNotified = false;
  for (let n = 0; n < maxPolls + humanWaits; n++) {
    if (canceled()) throw new TaskCanceled();
    const state = await inspect();
    if (n === 0 || (n > 0 && n % 12 === 0)) await progress(state.state, state.message || '');
    if (state.state === 'authenticated') return {status: 'succeeded', verified: true, identityMatched: state.identityMatched ?? null, message: state.message || '账号已验证'};
    if (state.state === 'needs_user' && state.waitable) {
      if (!humanNotified) { humanNotified = true; await progress('waiting_human', state.message || 'Facebook 需要你处理验证，窗口已保留。'); }
      if (++humanWaits > maxHumanPolls) return {status: 'needs_user', verified: false, message: (state.message || 'Facebook 验证等待超时。') + '请在账号窗口完成验证后，重新点击启动登录。'};
      await wait(750); continue;
    }
    if (state.state === 'account_restricted') return {status: 'account_restricted', verified: false, restricted: true, message: state.message};
    if (['needs_user', 'wrong_account'].includes(state.state)) return {status: 'needs_user', verified: false, message: state.message};
    if (state.state === 'login' && !passwordSent) {
      if (!username || !credentials.password) return {status: 'needs_user', verified: false, message: '请先保存登录账号和密码，或在账号窗口中完成登录。'};
      passwordSent = true;
      if (!await submitPassword(username, credentials.password, state)) return {status: 'needs_user', verified: false, message: '登录按钮无法可靠识别，请在账号窗口继续。'};
    } else if (state.state === 'otp' && otpAttempts < 2 && (!otpAttempts || state.otpWrong)) {
      if (!credentials.totp) return {status: 'needs_user', verified: false, message: '需要验证器代码：请在账号管理里保存二步验证器密钥（验证器应用里的长期密钥，不是六位验证码），或在账号窗口中输入。'};
      const remaining = 30000 - clock() % 30000;
      if (remaining < 5000) await wait(remaining + 100);
      if (canceled()) throw new TaskCanceled();
      otpAttempts++;
      if (!await submitOtp(totpCode(credentials.totp, {timestamp: clock() / 1000}), state)) return {status: 'needs_user', verified: false, message: '验证码已填入，请在账号窗口确认。'};
    } else if (state.state === 'login' && passwordSent && ++afterPassword >= 40) {
      return {status: 'needs_user', verified: false, message: '提交后仍停留在登录页面，请检查密码或 Facebook 提示。'};
    } else if (state.state === 'otp' && otpAttempts && ++afterOtp >= 40) {
      return {status: 'needs_user', verified: false, message: otpAttempts >= 2 ? '验证码已重填一次仍未通过，请检查电脑时间、验证器密钥，或在账号窗口手动输入。' : '二步验证尚未通过，请检查电脑时间、密钥和账号窗口。'};
    }
    await wait(750);
  }
  return {status: 'needs_user', verified: false, message: '登录检查超过等待时间，未可靠确认 Facebook 账号主页；请打开可见浏览器核对是否已登录及账号 ID。'};
}

// A Page or group view cannot confirm the personal login as reliably as
// the home feed, so login verification goes home first — except when a
// login/OTP/checkpoint form is already open, which must never be reloaded.
function loginHomeNeeded(value) {
  if (!officialFacebookURL(value)) return true;
  let path = '/'; try { path = new URL(String(value)).pathname; } catch { return true; }
  return path !== '/' && !/login|checkpoint|two_step_verification|recover|confirmemail/i.test(path);
}
function identityMethodText(method) {
  return {'disabled': '已关闭自动切换专页身份', 'menu-unavailable': '找不到右上角的账号菜单', 'identity-dialog-missing': '身份选择对话框没有出现', 'identity-option-not-unique': '身份菜单里找不到唯一的目标专页（已在对话框里按专页名搜索过）', 'personal-option-not-found': '身份菜单里找不到这个个人账号', 'switched-acting-id': '已切换，但登录状态用的是专页的另一个身份编号（已记录，下次直接识别）', 'direct-page-banner-switch': '已通过目标专页主页一键切换并确认身份', 'switch-not-confirmed': '点了切换，但登录状态仍未变成该专页'}[method] || String(method || '未知原因');
}
// The single path segment of a Page's vanity URL, e.g. "DemoPageAlpha"
// from https://www.facebook.com/DemoPageAlpha. Menu items often link by
// slug instead of the numeric ID, so the slug is a third match key.
function pageSlugFromURL(value) {
  try { const u = new URL(String(value || '')); const seg = u.pathname.split('/').filter(Boolean); return seg.length === 1 && !/^(profile\.php|groups|pages|watch|reels?)$/i.test(seg[0]) ? decodeURIComponent(seg[0]).toLowerCase() : ''; } catch { return ''; }
}
// Pure menu picking, shared by the Page and personal switches. items carry
// the numeric ID the link points to ('' when the link has none), the row's
// visible text, and its vanity slug. expected.name is the name stored in
// the app; expected.altName is the Facebook display name the menu actually
// shows (often different — the stored name may be the user's own label).
// Priority: unique numeric ID, then an ID narrowed by name, then a unique
// slug, then a unique name. Never guess on a tie: -1 means "no unique option".
const IDENTITY_SWITCH_PREFIX_RE = /^(?:切换到|切換至|切换至|切换为|切換為|switch to|switch back to|switch into|prebaci se na|пребаци се на|переключиться на)\s*/i;
function cleanIdentityMatchLabel(raw) {
  return String(raw || '').trim().toLowerCase().replace(IDENTITY_SWITCH_PREFIX_RE, '').trim();
}
function pickIdentityLink(items, expected) {
  const byId = [], byName = [], bySlug = [], byExplicitSwitch = [], byPersonalSwitch = [];
  const wantedIds = [...new Set([expected.id, expected.actingId, ...(Array.isArray(expected.extraIds) ? expected.extraIds : [])].map(v => String(v || '').trim()).filter(Boolean))];
  const wantedNames = [expected.name, expected.altName].map(v => cleanIdentityMatchLabel(v)).filter(Boolean);
  const wantedSlug = String(expected.slug || '').toLowerCase();
  for (let i = 0; i < items.length; i++) {
    if (String(items[i].id || '') && wantedIds.includes(String(items[i].id))) byId.push(i);
    const rawText = String(items[i].text || '').trim().toLowerCase();
    const rawAria = String(items[i].ariaLabel || '').trim().toLowerCase();
    const cleanedText = cleanIdentityMatchLabel(rawText);
    const cleanedAria = cleanIdentityMatchLabel(rawAria);
    const hasSwitchPrefix = IDENTITY_SWITCH_PREFIX_RE.test(rawAria) || IDENTITY_SWITCH_PREFIX_RE.test(rawText);
    if (wantedNames.length) {
      const matchedName = wantedNames.some(n =>
        rawText === n || rawText.startsWith(n + '\n') ||
        cleanedText === n || cleanedText.startsWith(n + '\n') ||
        (cleanedAria && (cleanedAria === n || cleanedAria.startsWith(n + '\n')))
      );
      if (matchedName) {
        byName.push(i);
        if (hasSwitchPrefix) byExplicitSwitch.push(i);
      }
    }
    if (expected.personal && hasSwitchPrefix) {
      // Facebook 专页状态下，右上角菜单顶部紧邻专页名称的圆形快捷切回按钮，aria-label 往往是 "切换到 <个人名>" / "Switch to <Name>"
      if (!wantedNames.length || wantedNames.some(n => cleanedAria.includes(n) || cleanedText.includes(n))) {
        byPersonalSwitch.push(i);
      }
    }
    if (wantedSlug && String(items[i].slug || '').toLowerCase() === wantedSlug) bySlug.push(i);
  }
  const unique = list => list.length === 1 ? list[0] : -1;
  let pick = unique(byId);
  if (pick < 0 && byId.length > 1) { const narrowed = byId.filter(i => byName.includes(i)); if (narrowed.length === 1) pick = narrowed[0]; }
  if (pick < 0 && byId.length > 1) { const narrowedSwitch = byId.filter(i => byExplicitSwitch.includes(i)); if (narrowedSwitch.length === 1) pick = narrowedSwitch[0]; }
  if (pick < 0) pick = unique(bySlug);
  if (pick < 0) pick = unique(byName);
  if (pick < 0 && byExplicitSwitch.length === 1) {
    // V8.1.36: Facebook 经典菜单中同一专页/个人号常同时渲染“名称行”与带
    // aria-label="切换到<名称>" 的快捷切换按钮；若候选中不存在互相冲突的
    // 不同数字 ID，优先点选那个唯一的显式切换按钮，避免误报找不到唯一身份。
    const nameIds = new Set(byName.map(i => String(items[i].id || '').trim()).filter(Boolean));
    if (nameIds.size <= 1) pick = byExplicitSwitch[0];
  }
  if (pick < 0 && expected.personal) pick = unique(byPersonalSwitch);
  return pick;
}
// V8.1.37: 从 Facebook 首页发帖框提示语里提取当前生效的身份名称，例如：
// “Naša Demo Kuhinja，分享你的新鲜事吧！” / “What's on your mind, Naša Demo Kuhinja?”
function extractComposerIdentityName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length < 4 || s.length > 160) return '';
  let m = s.match(/^(.{1,100}?)[,，]\s*(?:分享你的新鲜事|分享新鮮事|在想些什么|在想什麼|你在想什么|你在想什麼|有什么新鲜事|有什麼新鮮事|说点什么|說點什麼)/i);
  if (m && m[1]) return m[1].trim();
  m = s.match(/^(?:what['’]?s on your mind|šta vam je na umu|što vam je na umu|o čemu razmišljate|шта вам је на уму)[,，]?\s+(.{1,100}?)[?？!]?\s*$/i);
  if (m && m[1]) return m[1].trim();
  return '';
}
const MENU_SYSTEM_ROW_RE = /^(?:搜索|search|返回|back|关闭|close|创建|create|设置|settings|隐私|privacy|帮助|help|显示|display|反馈|feedback|意见|报告问题|report|退出|log out|meta business|business suite|广告|ads|подешавања|помоћ|приказ|повратне|одјави се|podešavanja|pomoć|prikaz|povratne|odjavi se|настройки|справка|выйти)/i;
const MENU_SEE_ALL_ROW_RE = /^(?:查看所有|查看全部|所有个人主页|所有公共主页|全部主页|see all|all profiles|prikaži sve|vidi sve|svi profili|прикажи све|види све|сви профили|посмотреть все|voir tous)/i;
// V8.1.37: 在 Facebook 经典账号下拉菜单里，位于最顶部（在“切换到…”与“查看所有主页”之前）
// 且本身不带“切换到”前缀的第一行就是当前已激活的身份。
function detectActiveMenuHeader(options = []) {
  for (const item of Array.isArray(options) ? options : []) {
    const firstLine = String(item?.text || '').trim().split('\n')[0].trim();
    const aria = String(item?.ariaLabel || '').trim();
    if (!firstLine) continue;
    if (MENU_SEE_ALL_ROW_RE.test(firstLine)) break;
    if (MENU_SYSTEM_ROW_RE.test(firstLine)) continue;
    if (IDENTITY_SWITCH_PREFIX_RE.test(firstLine) || IDENTITY_SWITCH_PREFIX_RE.test(aria)) continue;
    return {
      id: String(item.id || '').trim(),
      slug: String(item.slug || '').trim().toLowerCase(),
      name: firstLine,
      ariaLabel: aria,
    };
  }
  return null;
}
// V8.1.37: 当浏览器会话 Cookie i_user 已处于某个专页身份（非个人号 c_user）时，
// 结合页面实时证据（下拉菜单首行 / 首页发帖框提示 / 左侧栏专页入口）确认是否
// 已经是目标专页，避免明明已在目标专页却反复重切、卡在“找不到唯一目标专页”。
function activePageMatchesSurface(surface = {}, expected = {}) {
  if (!surface || !expected || expected.personal) return {matched: false, via: ''};
  const iUser = String(surface.iUser || '').trim();
  const personalId = String(surface.personalId || '').trim();
  if (!iUser || (personalId && iUser === personalId)) return {matched: false, via: ''};
  const wantedIds = [...new Set([expected.id, expected.actingId, ...(Array.isArray(expected.extraIds) ? expected.extraIds : [])].map(v => String(v || '').trim()).filter(Boolean))];
  const wantedNames = [...new Set([expected.name, expected.altName].map(v => cleanIdentityMatchLabel(v)).filter(Boolean))];
  const wantedSlug = String(expected.slug || '').trim().toLowerCase();
  const nameMatches = raw => {
    const clean = cleanIdentityMatchLabel(raw);
    return Boolean(clean && wantedNames.some(n => clean === n));
  };
  const header = surface.menuActiveHeader;
  if (header) {
    if (header.id && wantedIds.includes(String(header.id))) return {matched: true, via: 'menu-header-id'};
    if (header.slug && wantedSlug && String(header.slug).toLowerCase() === wantedSlug) return {matched: true, via: 'menu-header-slug'};
    if (nameMatches(header.name) || nameMatches(header.ariaLabel)) return {matched: true, via: 'menu-header-name'};
  }
  if (surface.composerName && nameMatches(surface.composerName)) {
    return {matched: true, via: 'composer-prompt'};
  }
  const nav = surface.navProfile;
  if (nav) {
    if (nav.id && wantedIds.includes(String(nav.id))) return {matched: true, via: 'nav-profile-id'};
    if (nav.slug && wantedSlug && String(nav.slug).toLowerCase() === wantedSlug) return {matched: true, via: 'nav-profile-slug'};
    if (surface.hasPageTools && nameMatches(nav.name)) return {matched: true, via: 'nav-profile-name'};
  }
  return {matched: false, via: ''};
}
// V8.1.38: 清洗并校验从 Facebook 页面读取到的专页真实显示名。
// 防止 Facebook 新版 DOM 首屏尚未渲染出专页标题时把顶栏/侧边栏的
// “Facebook / (8) Facebook / 管理 / 通知 / 首页”等通用 UI 词误存为 fbName，
// 避免永久污染后续的身份切换与作者核对。
const GENERIC_FB_UI_NAME_RE = /^(?:facebook|meta|meta\s+business(?:\s+suite)?|business\s+suite|管理|管理公共主页|管理主頁|管理主页|公共主页|公共主頁|主页|主頁|个人主页|個人主頁|首页|首頁|通知|消息|信息|聊天|菜单|菜單|目录|目錄|搜索|搜尋|发现|發現|动态|動態|视频|影片|小组|社團|好友|朋友|活动|活動|回忆|回顧|已收藏|创建帖子|建立貼文|新建帖子|发帖|登录|登入|注册|註冊|设置|設定|隐私|隱私|帮助|說明|支持|广告|廣告|商企面板|专业仪表板|專業儀表板|快捷方式|快速访问列表|home|manage|manage\s+page|page|pages|profile|profiles|notifications?|messages?|messenger|menu|search|watch|groups?|friends|events|memories|saved|feeds?|create\s+post|log\s*in|sign\s*up|settings|privacy|help|support|ads|professional\s+dashboard|shortcuts?|your\s+shortcuts|управљање|почетна|обавештења|upravljanje|početna|obaveštenja)$/i;
function sanitizeFacebookPageName(raw) {
  let s = String(raw || '').replace(/\r?\n.*$/s, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(/^(?:\(\s*\d+\+?\s*\)|\[\s*\d+\+?\s*\])\s*/, '').trim();
  s = s.replace(/\s*(?:[-–—]\s*(?:Home|首页|首頁|Posts|帖子|About|简介)\s*)?[|·\-–—]\s*Facebook.*$/i, '').trim();
  s = s.replace(/\s+(?:已认证账号|已認證帳號|Verified account)$/i, '').trim();
  if (!s || s.length > 120) return '';
  if (/^\d+$/.test(s)) return '';
  if (GENERIC_FB_UI_NAME_RE.test(s)) return '';
  return s;
}
// V8.1.38: 跨账号复用已知的专页真实 Facebook 名称。
// 用户在软件里写的备注（如“来自我们的厨房”）与 Facebook 真实外文名（如“Naša Demo Kuhinja”）
// 往往不同；只要同工作区任一账号的 availableIdentities 或 currentIdentity 已关联过该专页，
// 即可直接复用其真实 Facebook 显示名，无需用户手动补充专页全称。
function inferKnownPageFbName(snapshot, entity) {
  if (!snapshot || !entity) return '';
  const knownIds = pageKnownIds(entity);
  const entitySlug = pageSlugFromURL(entity.url || '');
  const entityRemarkLow = cleanIdentityMatchLabel(entity.name || '');
  const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
  const matchesEntity = item => {
    if (!item || typeof item !== 'object') return false;
    if (item.pageId && String(item.pageId) === String(entity.id)) return true;
    if (item.id && knownIds.includes(String(item.id))) return true;
    const itemSlug = String(item.slug || pageSlugFromURL(item.url || '') || '').toLowerCase();
    if (itemSlug && entitySlug && itemSlug === entitySlug) return true;
    return false;
  };
  let remarkFallback = '';
  for (const acc of accounts) {
    const list = Array.isArray(acc?.availableIdentities) ? acc.availableIdentities : [];
    for (const item of list) {
      if (!matchesEntity(item)) continue;
      const clean = sanitizeFacebookPageName(item.name);
      if (!clean) continue;
      if (!entityRemarkLow || cleanIdentityMatchLabel(clean) !== entityRemarkLow) return clean;
      if (!remarkFallback) remarkFallback = clean;
    }
  }
  for (const acc of accounts) {
    const ci = acc?.currentIdentity;
    if (!ci || ci.type === 'personal') continue;
    if (!matchesEntity(ci)) continue;
    const clean = sanitizeFacebookPageName(ci.fbName || ci.name);
    if (!clean) continue;
    if (!entityRemarkLow || cleanIdentityMatchLabel(clean) !== entityRemarkLow) return clean;
  }
  return remarkFallback;
}
// V8.1.38: 从专页 DOM 候选中按优先级选出有效真实名称：
// [role="main"] 可见 h1 > og:title > document.title > 其他可见 h1。
function pickBestPageTitleFromCandidates(raw = {}) {
  const ordered = [
    ...(Array.isArray(raw.mainH1s) ? raw.mainH1s : []),
    raw.ogTitle || '',
    raw.docTitle || '',
    ...(Array.isArray(raw.otherH1s) ? raw.otherH1s : []),
  ];
  for (const cand of ordered) {
    const clean = sanitizeFacebookPageName(cand);
    if (clean) return clean;
  }
  return '';
}
function profilePath(dataDir, id) {
  if (typeof id !== 'string' || !id || id.length > 200) throw new UserActionError('账号编号无效。');
  return path.join(path.resolve(dataDir), 'profiles', 'account-' + crypto.createHash('sha256').update(id).digest('hex').slice(0, 32));
}

function findChromeExecutable(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      const candidate = path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return '';
  }
  if (platform === 'darwin') {
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return fs.existsSync(mac) ? mac : '';
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

function discoverBrowser(configured, platform = process.platform, env = process.env, { preferChrome = false } = {}) {
  const validateConfigured = (targetPath) => {
    let safePath;
    try { safePath = validateBrowserExecutablePath(targetPath); }
    catch (err) { throw new UserActionError(err.message); }
    const resolved = path.resolve(safePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new UserActionError('配置的浏览器程序不存在，请在配置中心选择 Chrome / Edge。');
    try {
      const real = fs.realpathSync(resolved);
      validateBrowserExecutablePath(real);
      const tmp = path.resolve(os.tmpdir());
      if (real.toLowerCase().startsWith(tmp.toLowerCase() + path.sep)) {
        throw new UserActionError('浏览器程序不能位于临时目录中，请选择正式安装的 Chrome / Edge。');
      }
      return {executablePath: real};
    } catch (err) {
      if (err instanceof UserActionError) throw err;
      throw new UserActionError('配置的浏览器路径无效，请重新选择 Chrome / Edge。');
    }
  };
  if (preferChrome) {
    if (configured && /chrome/i.test(path.basename(String(configured)))) return validateConfigured(configured);
    const localChrome = findChromeExecutable(platform, env);
    if (localChrome) return {executablePath: localChrome};
  }
  if (configured) return validateConfigured(configured);
  if (platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    // V8.1.57: 默认优先使用本机已安装的 Google Chrome（与用户日常登录环境一致），未安装 Chrome 时再回落 Edge。
    for (const relative of [['Google', 'Chrome', 'Application', 'chrome.exe'], ['Microsoft', 'Edge', 'Application', 'msedge.exe']]) {
      for (const root of roots) { const candidate = path.join(root, ...relative); if (fs.existsSync(candidate)) return {executablePath: candidate}; }
    }
  } else if (platform === 'darwin') {
    for (const candidate of ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']) {
      if (fs.existsSync(candidate)) return {executablePath: candidate};
    }
  } else {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge', '/usr/bin/chromium', '/usr/bin/chromium-browser']) if (fs.existsSync(candidate)) return {executablePath: candidate};
  }
  throw new UserActionError('未找到已安装的 Google Chrome 或 Microsoft Edge。请安装其中之一，或在配置中心填写浏览器程序路径。');
}

// V8.1.57: 贴近本机真实桌面 Chrome 的启动参数：
// 1. 可见窗口使用 viewport: null + 真实窗口尺寸（不启用 CDP 虚拟视口覆盖）；
// 2. 去掉测试框架专用的 --enable-automation / --enable-unsafe-swiftshader / --use-mock-keychain / --password-store=basic，
//    让 GPU 渲染、凭据存储与浏览器环境更贴近本机日常 Chrome，减少 Facebook 登录反复跳回密码页的问题。
function buildPersistentLaunchOptions({ wantHeadless = false, chromiumSandbox = true, loadExtensionDirs = [] } = {}) {
  if (wantHeadless) {
    return {
      headless: true,
      chromiumSandbox,
      viewport: {width: 1280, height: 900},
      acceptDownloads: false,
      timeout: 30000,
      ignoreDefaultArgs: ['--enable-automation'],
    };
  }
  const extraExtDirs = Array.isArray(loadExtensionDirs)
    ? loadExtensionDirs.map(d => String(d || '').trim()).filter(Boolean)
    : [];
  const args = [
    '--window-size=1360,920',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (extraExtDirs.length) {
    // V8.1.97: Chrome 137+ 默认在正式版 Chrome 禁用了 --load-extension，必须同时附带
    // --disable-features=DisableLoadExtensionCommandLineSwitch，否则已安装/已同步的开发者模式插件重启后会消失！
    args.push('--disable-features=DisableLoadExtensionCommandLineSwitch');
    args.push(`--load-extension=${extraExtDirs.join(',')}`);
  }
  return {
    headless: false,
    chromiumSandbox,
    viewport: null,
    acceptDownloads: false,
    timeout: 30000,
    ignoreDefaultArgs: [
      '--enable-automation',
      '--enable-unsafe-swiftshader',
      '--use-mock-keychain',
      '--password-store=basic',
      // V8.1.67: 允许在每个账号的独立浏览器里安装并使用 Chrome 插件（Playwright 默认会带 --disable-extensions）。
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
    ],
    args,
  };
}

async function firstVisible(page, selector) {
  assertPageOpen(page, 'firstVisible');
  try {
    const found = page.locator(selector), count = Math.min(await found.count(), 20);
    for (let i = 0; i < count; i++) { const item = found.nth(i); if (await item.isVisible().catch(() => false)) return item; }
  } catch (error) { throw wrapClosedError(error, 'firstVisible'); }
  return null;
}
async function visibleRole(root, role, name) {
  if (isPageClosed(root)) throw new BrowserClosedError('visibleRole');
  try {
    const found = root.getByRole(role, {name}), candidates = [];
    for (let i = 0; i < Math.min(await found.count(), 20); i++) if (await found.nth(i).isVisible().catch(() => false)) candidates.push(found.nth(i));
    return candidates.length === 1 ? candidates[0] : null;
  } catch (error) { throw wrapClosedError(error, 'visibleRole'); }
}
function ensureOfficial(page) {
  assertPageOpen(page, 'ensureOfficial');
  let url;
  try { url = page.url(); } catch (error) { throw wrapClosedError(error, 'ensureOfficial'); }
  if (!officialFacebookURL(url)) throw new UserActionError('当前不是 Facebook 官方 HTTPS 页面，已停止填写与提交。');
}

async function countVisible(page, selector) {
  assertPageOpen(page, 'countVisible');
  try {
    const found = page.locator(selector); let total = 0;
    for (let i = 0; i < Math.min(await found.count(), 20); i++) if (await found.nth(i).isVisible().catch(() => false)) total++;
    return total;
  } catch (error) { throw wrapClosedError(error, 'countVisible'); }
}
async function visibleBoxes(page) {
  assertPageOpen(page, 'visibleBoxes');
  try {
    const found = page.locator(SELECTORS.otpBoxes), out = [];
    for (let i = 0; i < Math.min(await found.count(), 12); i++) { const item = found.nth(i); if (await item.isVisible().catch(() => false)) out.push(item); }
    return out;
  } catch (error) { throw wrapClosedError(error, 'visibleBoxes'); }
}
const COMPOSER_RESTRICTION_PATTERNS = [
  /为让社群免受垃圾信息打扰|為了讓社群免受垃圾訊息打擾|限制了你在固定时间内发帖|限制了你在固定時間內發帖|限制了你.{0,16}发帖.{0,16}频率|限制了你.{0,16}發帖.{0,16}頻率/i,
  /你暂时无法在.{0,16}小组.{0,8}发帖|你暫時無法在.{0,16}社團.{0,8}發帖|你暂时被禁止|你暫時被禁止|此公共主页暂时无法|此粉絲專頁暫時無法|发帖频率受限|操作过于频繁.{0,20}稍后再试/i,
  /在你的移动设备上打开\s*Facebook\s*以验证你的身份|在你的(?:手機|行動裝置)上開啟\s*Facebook\s*以驗證你的身分|由于出现异常活动[，,\s]*特定操作已被限制|由於出現異常活動[，,\s]*特定操作已被限制|特定操作已被限制|某些操作已被限制|部分操作已被限制/i,
  /open facebook on your mobile device to verify your identity|verify your identity on your mobile|(?:because of|due to) unusual activity.*certain actions (?:have been|are) restricted|unusual activity.*restricted/i,
  /to protect the community from spam|we restrict how often you can post|limit how often you can post|you(?:'|’)?re temporarily blocked|you are temporarily blocked|temporarily restricted from posting|action blocked|you can(?:'|’)?t post right now/i,
  /ograničili smo koliko često|ограничили смо колико често|privremeno (?:ste )?blokiran|привремено (?:сте )?блокиран/i,
];
function detectComposerRestriction(text = '') {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return {restricted: false, matched: ''};
  for (const re of COMPOSER_RESTRICTION_PATTERNS) {
    const m = clean.match(re);
    if (m) return {restricted: true, matched: m[0]};
  }
  return {restricted: false, matched: ''};
}
const ACCOUNT_RESTRICTION_URL_RE = /\/checkpoint\/(?:disabled|suspended|locked|1501092823525282)|\/account_status\/|\/disabled(?:\/|$)/i;
const ACCOUNT_RESTRICTION_BODY_RE = /your account has been disabled|we suspended your account|your account has been suspended|account suspended|we(?:'|’)?ve locked your account|your account is locked|your account is restricted|you can(?:'|’)?t use facebook right now|open facebook on your mobile device to verify your identity|verify your identity on your mobile|(?:because of|due to) unusual activity.*certain actions (?:have been|are) restricted|在你的移动设备上打开\s*facebook\s*以验证你的身份|在你的(?:手機|行動裝置)上開啟\s*facebook\s*以驗證你的身分|由于出现异常活动[，,\s]*特定操作已被限制|由於出現異常活動[，,\s]*特定操作已被限制|特定操作已被限制|某些操作已被限制|你的账号已被停用|你的账户已被停用|你的帳號已被停用|账号已被停用|账号已被封禁|账号已封禁|账号已被锁定|账号已锁定|你的账号已被锁定|账户已停用|我們已停用你的帳號|我们已停用你的账号|我们暂时停用了你的账号|你的账号受限|账号受限|账号暂时受限|ваша налог је онемогућен|vaš nalog je onemogućen|vaš nalog je suspendovan/i;
function detectAccountRestriction(url = '', body = '') {
  const u = String(url || '').toLowerCase();
  const b = String(body || '').toLowerCase();
  const urlMatch = u.match(ACCOUNT_RESTRICTION_URL_RE);
  if (urlMatch) return {restricted: true, reason: 'url', matched: urlMatch[0]};
  const bodyMatch = b.match(ACCOUNT_RESTRICTION_BODY_RE);
  if (bodyMatch) return {restricted: true, reason: 'body', matched: bodyMatch[0]};
  return {restricted: false, reason: '', matched: ''};
}
// V8.1.25: Facebook 新版 Reels 创建页在刚选入视频（正在上传 0%）时“下一页”就已可点，
// 不能仅凭“下一页可点”就认为上传完成。这里综合 DOM 进度文本、网络 rupload 活跃度与完成信号判定。
const REEL_UPLOADING_RE = /(?:正在上传(?:\s*\d{1,3}\s*%)?|正在上傳(?:\s*\d{1,3}\s*%)?|上传中(?:\s*\d{1,3}\s*%)?|上傳中(?:\s*\d{1,3}\s*%)?|Uploading(?:\s*\d{1,3}\s*%)?|正在处理|正在處理|处理中|處理中|Processing\b|正在检查|正在檢查|Checking\b|Отпремање|Otpremanje|Обрада|Obrada)/i;
const REEL_READY_TEXT_RE = /(?:可以安全发布|可以安全發佈|safe to publish|ready to share|ready to publish|no (?:copyright )?issues|未发现(?:版权)?问题|未發現(?:版權)?問題|上传完成|上傳完成|upload complete)/i;
const REEL_UPLOAD_FAIL_RE = /(?:上传失败|上傳失敗|无法上传|無法上傳|upload failed|couldn['’]t upload|video too long|视频过长|影片過長|格式不支持|格式不支援|unsupported format)/i;
function classifyReelUploadState({
  text = '', visibleProgress = false, hasCoverBtn = false, hasPlayPause = false, hasCanvasOrVideo = false,
  inFlightUploads = 0, nextOrShareEnabled = false, elapsedMs = 0, sinceLastNetworkMs = Infinity, sawNetworkUpload = false,
} = {}) {
  const body = String(text || '');
  const failMatch = body.match(REEL_UPLOAD_FAIL_RE);
  if (failMatch) return {state: 'failed', strong: true, detail: failMatch[0]};
  const uploadingMatch = body.match(REEL_UPLOADING_RE);
  if (uploadingMatch) return {state: 'uploading', strong: false, detail: uploadingMatch[0].trim()};
  if (Number(inFlightUploads) > 0) return {state: 'uploading', strong: false, detail: '正在上传视频数据'};
  if (sawNetworkUpload && Number(sinceLastNetworkMs) < 2000) return {state: 'uploading', strong: false, detail: '等待视频上传分片确认'};
  if (!nextOrShareEnabled) return {state: 'uploading', strong: false, detail: '等待视频处理就绪'};
  const readyMatch = body.match(REEL_READY_TEXT_RE);
  if (readyMatch) return {state: 'ready', strong: true, detail: readyMatch[0].trim()};
  if (visibleProgress) return {state: 'uploading', strong: false, detail: '正在上传视频数据'};
  if (Number(elapsedMs) < 4000) return {state: 'waiting_grace', strong: false, detail: '确认视频上传状态'};
  if (hasCoverBtn || hasPlayPause || hasCanvasOrVideo) return {state: 'ready', strong: false, detail: 'preview-ready'};
  if (Number(elapsedMs) >= 15000) return {state: 'ready', strong: false, detail: 'button-enabled-stable'};
  return {state: 'uploading', strong: false, detail: '等待视频预览加载'};
}
// V8.1.26: 严禁把“速推帖子 / Boost post”误判为“AI 标签”或“WhatsApp”开关。
const BOOST_POST_EXCLUDE_RE = /速推|boost\s*post|推广帖子|推廣貼文|promote\s*post|广告推广|廣告推廣|sponsor/i;
function selectOptionSwitchCandidate(candidates, nameRe, excludeRe = BOOST_POST_EXCLUDE_RE) {
  if (!Array.isArray(candidates) || !candidates.length || !nameRe) return null;
  let best = null;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i] || {};
    const own = String(c.ownLabel || '').trim();
    const row = String(c.rowText || '').trim();
    const container = String(c.containerText || '').trim();
    if (excludeRe && (excludeRe.test(own) || excludeRe.test(row))) continue;
    let score = 0;
    if (own && nameRe.test(own)) score = 3;
    else if (row && nameRe.test(row)) score = 2;
    else if (c.containerSingleSwitch && container && nameRe.test(container) && !(excludeRe && excludeRe.test(container))) score = 1;
    if (!score) continue;
    const len = (row || own || container).length;
    if (!best || score > best.score || (score === best.score && len < best.len)) {
      best = {index: i, candidate: c, score, len};
    }
  }
  return best;
}
function matchReelCoverControl(candidates, matchRe, excludeRe = null, {preferEnabled = true} = {}) {
  if (!Array.isArray(candidates) || !candidates.length || !matchRe) return null;
  let best = null;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i] || {};
    const aria = String(c.ariaLabel || '').trim();
    const txt = String(c.text || '').trim();
    if (!aria && !txt) continue;
    if (excludeRe && ((aria && excludeRe.test(aria)) || (txt && excludeRe.test(txt)))) continue;
    const ariaHit = Boolean(aria && matchRe.test(aria));
    const txtHit = Boolean(txt && txt.length <= 60 && matchRe.test(txt));
    if (!ariaHit && !txtHit) continue;
    let score = 0;
    if (preferEnabled && c.enabled) score += 10;
    if (txtHit && txt.length <= 12) score += 4;
    else if (txtHit) score += 2;
    if (ariaHit) score += 2;
    const len = (txt || aria).length;
    if (!best || score > best.score || (score === best.score && len < best.len)) {
      best = {index: i, candidate: c, score, len};
    }
  }
  return best ? best.candidate : null;
}
// V8.1.28: 严格区分 Reels「创建/发布 Mutation」与「信息流/列表 Query」，
// 绝不把点击发布后首页或 Reels 列表加载出来的推荐/历史 Reel 误抓为刚发的链接。
const REEL_CREATE_MUTATION_RE = /(?:(?:Create|Publish|Submit)[A-Za-z0-9_]*Mutation|Mutation[A-Za-z0-9_]*(?:Create|Publish|Submit)|ComposerStoryCreate|FBShortsCreate|VideoStoryCreate|Reels?Create|ShortsCreate)/i;
const REEL_READ_QUERY_RE = /(?:Query|Feed|Grid|Tab|List|Suggest|Recommend|Preload|Pagination|Notification|Inbox|Badge|Jewel|Viewer|Sidebar|Tray|Chaining|Discovery|Profile|Timeline|Units)/i;
function extractCreatedReelLinkFromGraphql(postData, responseBody, existingIds = new Set()) {
  const rawPost = String(postData || '');
  let friendlyName = '';
  const fnMatch = rawPost.match(/(?:^|&)fb_api_req_friendly_name=([^&]+)/i);
  if (fnMatch) {
    try { friendlyName = decodeURIComponent(fnMatch[1].replace(/\+/g, ' ')); } catch { friendlyName = fnMatch[1]; }
  }
  if (!friendlyName) return '';
  if (REEL_READ_QUERY_RE.test(friendlyName)) return '';
  if (!REEL_CREATE_MUTATION_RE.test(friendlyName)) return '';
  const body = String(responseBody || '');
  if (!body || body.length > 2_000_000) return '';
  const m = body.match(/https?:\\\/\\\/(?:www\.)?facebook\.com\\\/reel\\\/(\d{8,})/i)
    || body.match(/https?:\/\/(?:www\.)?facebook\.com\/reel\/(\d{8,})/i);
  if (!m) return '';
  const id = m[1];
  if (existingIds && typeof existingIds.has === 'function' && existingIds.has(id)) return '';
  return 'https://www.facebook.com/reel/' + id + '/';
}
function reelsTabURLOf(pageEntity = {}) {
  const configured = profileKey(pageEntity.url || '');
  const numericOwner = String(pageEntity.actingId || configured?.id || '').trim();
  if (/^\d+$/.test(numericOwner)) return 'https://www.facebook.com/profile.php?id=' + encodeURIComponent(numericOwner) + '&sk=reels_tab';
  if (configured?.slug) return 'https://www.facebook.com/' + encodeURIComponent(configured.slug) + '/reels/';
  const pid = String(pageEntity.id || '').trim();
  return pid ? ('https://www.facebook.com/' + encodeURIComponent(pid) + '/reels/') : 'https://www.facebook.com/';
}
function videosTabURLOf(pageEntity = {}) {
  const configured = profileKey(pageEntity.url || '');
  const numericOwner = String(pageEntity.actingId || configured?.id || '').trim();
  if (/^\d+$/.test(numericOwner)) return 'https://www.facebook.com/profile.php?id=' + encodeURIComponent(numericOwner) + '&sk=videos';
  if (configured?.slug) return 'https://www.facebook.com/' + encodeURIComponent(configured.slug) + '/videos/';
  const pid = String(pageEntity.id || '').trim();
  return pid ? ('https://www.facebook.com/' + encodeURIComponent(pid) + '/videos/') : 'https://www.facebook.com/';
}
function verifyReelDetailEvidence({mainLinks = [], mainText = '', pageEntity = {}, caption = '', isBrandNewId = false} = {}) {
  const text = String(mainText || '');
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 60);
  const authorOk = pageAuthorMatches({authorLinks: mainLinks || [], authorNames: lines, canonical: ''}, pageEntity || {});
  const wantCap = comparableCaption(caption || '');
  let captionOk = true;
  if (wantCap) {
    const gotCap = comparableCaption(text);
    const prefixLen = Math.min(36, wantCap.length);
    const shortPrefixLen = wantCap.length >= 16 ? Math.min(20, wantCap.length) : 0;
    captionOk = Boolean(
      gotCap && (
        gotCap.includes(wantCap)
        || captionsMatchForPublished(text, caption)
        || (prefixLen >= 10 && gotCap.includes(wantCap.slice(0, prefixLen)))
        || (shortPrefixLen >= 16 && gotCap.includes(wantCap.slice(0, shortPrefixLen)))
      )
    );
  }
  const verified = Boolean(authorOk && captionOk && (wantCap ? true : isBrandNewId));
  return {verified, authorOk, captionOk};
}
async function inspectLogin(page, context, expected = '') {
  assertPageOpen(page, 'inspectLogin');
  if (context) assertContextOpen(context, 'inspectLogin');
  ensureOfficial(page);
  let url;
  try { url = page.url().toLowerCase(); } catch (error) { throw wrapClosedError(error, 'inspectLogin'); }
  let body = ''; try { body = (await page.locator('body').innerText({timeout: 3000})).slice(0, 18000).toLowerCase(); } catch {}
  const acctRestrict = detectAccountRestriction(url, body);
  // 正文命中时需确认当前不是信息流页面（避免小组帖文内容里的同样字词误判为封号）。
  const acctRestrictTrusted = acctRestrict.restricted && (acctRestrict.reason === 'url' || !(await firstVisible(page, '[role="feed"]')));
  if (acctRestrictTrusted) return {state: 'account_restricted', waitable: false, message: '当前账号受限或已被封禁（' + acctRestrict.matched + '），需要自动切换其他账号浏览器。'};
  if (await firstVisible(page, SELECTORS.captcha)) return {state: 'needs_user', waitable: true, message: 'Facebook 要求人机验证，请在账号窗口中处理，处理完后软件会自动继续。'};
  // V8.1.36: 新版 Facebook 登录页左侧带有扫码登录提示（包含“用手机相机扫描二维码，然后输入此验证码”），
  // 必须先检测账号/密码登录表单，绝不能在登录表单存在时把“验证码”字样误判为二步验证并往邮箱框里填 6 位码。
  let usernameField = await firstVisible(page, SELECTORS.username);
  const passwordField = await firstVisible(page, SELECTORS.password);
  if (!usernameField && passwordField) {
    if (typeof page.getByLabel === 'function') {
      try {
        const byLabel = page.getByLabel(/邮箱|郵箱|手机号|手機號|电子邮箱|電子郵件|email|mobile number|phone number|e-pošt|имејл/i);
        const count = Math.min(await byLabel.count().catch(() => 0), 10);
        for (let i = 0; i < count; i++) {
          const item = byLabel.nth(i);
          if (await item.isVisible().catch(() => false)) { usernameField = item; break; }
        }
      } catch {}
    }
    if (!usernameField && SELECTORS.loginUsernameFallback) {
      usernameField = await firstVisible(page, SELECTORS.loginUsernameFallback);
    }
  }
  if (usernameField || passwordField) return {state: 'login', usernameField, passwordField};
  const isTwoStepOrCheckpointUrl = /\/two_step_verification|\/two.factor|\/checkpoint/.test(url);
  const isQrOrLoginSurface = !isTwoStepOrCheckpointUrl && /(?:已在手机上登录|已在手機上登入|already logged in on your phone|扫描二维码|掃描二維碼|scan (?:the )?qr code|登录\s*facebook|登入\s*facebook|log in(?:to)?\s*facebook|忘记密码|忘記密碼|forgot(?:ten)? password|创建新账户|建立新帳號|create new account)/i.test(body);
  let otp = await firstVisible(page, SELECTORS.otp);
  const twoFactor = !isQrOrLoginSurface && /two.factor|authentication code|security code|verification code|验证码|驗證碼|两步验证|双重验证|雙重驗證|двофактор|dvofaktor|код за/i.test(body);
  if (!otp && twoFactor) otp = await firstVisible(page, SELECTORS.genericOtp);
  const otpWrong = /验证码不正确|验证码错误|验证码无效|不正确|code (?:is )?incorrect|incorrect code|wrong code|invalid code|неверный код|неправилан код/i.test(body);
  if (!otp && twoFactor) {
    // Facebook's current two-factor page sometimes renders the code field
    // without any of the attributes above, or as six single-digit boxes.
    if (await countVisible(page, SELECTORS.otpBoxes) >= 2) return {state: 'otp', field: await firstVisible(page, SELECTORS.otpBoxes), otpBoxes: true, otpWrong};
    if (/\/two_step_verification|\/two.factor/.test(url)) {
      // On the two-factor page the only text input is the code field.
      const fallback = await firstVisible(page, 'input:not([type="hidden"]):not([type="checkbox"]):not([type="submit"]):not([type="button"]):not([type="password"])');
      if (fallback) return {state: 'otp', field: fallback, otpWrong};
    }
  }
  if (otp) {
    const app = /authenticator|authentication app|code generator|验证器|驗證器|身份验证应用|驗證應用|代码生成器|代碼產生器/i.test(body);
    if (!app && /text message|\bsms\b|code (?:was )?sent to|sent (?:you )?an email|短信|简讯|簡訊|发送到邮箱|發送到電子郵件/i.test(body)) return {state: 'needs_user', waitable: true, message: '当前需要短信或邮箱验证码，请在账号窗口输入，输入后软件会自动继续。'};
    return {state: 'otp', field: otp, otpBoxes: await countVisible(page, SELECTORS.otpBoxes) >= 2, otpWrong};
  }
  if (/\/checkpoint|\/two_step_verification|\/recover|\/confirmemail/.test(url) || (!isQrOrLoginSurface && /confirm (?:it.s|your) identity|upload (?:an? )?id|approve (?:this|your) login|check (?:your )?notifications|确认你的身份|確認你的身分|上传身份证|在另一台设备|在另一部裝置/i.test(body))) return {state: 'needs_user', waitable: true, message: 'Facebook 要求设备确认或身份检查，请在账号窗口处理，处理完后软件会自动继续。'};
  let cookies = [];
  try { cookies = await context.cookies('https://www.facebook.com/'); } catch (error) { throw wrapClosedError(error, 'inspectLogin'); }
  const id = cookies.find(c => c.name === 'c_user')?.value || '';
  // Session verification must work across Facebook interface languages.
  // A c_user cookie alone can be stale; require independent UI evidence.
  let loggedInSurface = false;
  if (id && !/\/login|\/checkpoint|\/two_step_verification/.test(url)) {
    const nav = await firstVisible(page, '[role="navigation"],nav');
    const main = await firstVisible(page, '[role="main"],main,[role="feed"]');
    const destination = await firstVisible(page,
      'a[href^="/groups/"],a[href^="/friends/"],a[href^="/watch/"],a[href^="/marketplace/"],a[href*="facebook.com/groups/"],a[href*="facebook.com/friends/"]');
    loggedInSurface = !!(nav && main && destination);
    // A Page management view has no personal-feed navigation, so the check
    // above fails there even while logged in. The management sidebar only
    // renders for a logged-in manager, never for a logged-out visitor, so
    // it counts as evidence alongside the login cookie.
    if (!loggedInSurface && main && /管理公共主页|manage page|创作者面板|creator dashboard|meta business suite/i.test(body)) loggedInSurface = true;
    // V8.1.90: 静默采集或改帖直达 Reels / 视频 / 单帖 / 小组帖详情页时，Facebook 剧场页会隐藏首页导航链接（无 /groups/ /friends/ /watch/），
    // 在已持有有效 c_user Cookie 且无任何登录引导表单的前提下，识别已登录顶部栏（通知/Messenger/账号/菜单）、评论输入框或创作者操作按钮作为已登录界面证明。
    if (!loggedInSurface && !isQrOrLoginSurface && /\/(?:reel|reels|videos?|watch|posts|permalink|groups|photo)\b/i.test(url)) {
      const hasLoginCta = await firstVisible(page, 'a[href*="/login"],button[name="login"],input[name="email"]');
      if (!hasLoginCta) {
        const loggedInUi = await firstVisible(page, [
          '[role="banner"] [aria-label*="通知"]',
          '[role="banner"] [aria-label*="Notifications"]',
          '[role="banner"] [aria-label*="Messenger"]',
          '[role="banner"] [aria-label*="菜单"]',
          '[role="banner"] [aria-label*="選單"]',
          '[role="banner"] [aria-label*="Menu"]',
          '[role="banner"] [aria-label*="账号"]',
          '[role="banner"] [aria-label*="帳號"]',
          '[role="banner"] [aria-label*="个人主页"]',
          '[role="banner"] [aria-label*="個人檔案"]',
          '[role="banner"] [aria-label*="Your profile"]',
          '[role="banner"] [aria-label*="Account"]',
          '[role="textbox"][contenteditable="true"][aria-label*="评论"]',
          '[role="textbox"][contenteditable="true"][aria-label*="留言"]',
          '[role="textbox"][contenteditable="true"][aria-label*="comment"]',
          'a[aria-label="查看成效分析"],[role="button"][aria-label="查看成效分析"]',
          'a[aria-label="See insights"],[role="button"][aria-label="See insights"]',
        ].join(','));
        if (loggedInUi || /(?:查看成效分析|查看洞察報告|速推\s*Reels|速推帖子|see insights|view insights|boost reel|boost post)/i.test(body)) {
          loggedInSurface = true;
        }
      }
    }
  }
  if (id && (loggedInSurface || await firstVisible(page, SELECTORS.authenticated)) && !/\/login|\/checkpoint/.test(url)) {
    if (expected && id !== String(expected)) return {state: 'wrong_account', message: '浏览器登录账号与配置的 Facebook 账号 ID 不一致，请切换正确账号。'};
    return {state: 'authenticated', identityMatched: expected ? true : null, message: expected ? '登录成功，账号 ID 已核对' : '已检测到登录后界面；未配置账号 ID，未核对具体身份'};
  }
  return {state: 'unknown', message: id ? '检测到 Facebook 登录 Cookie，但无法确认页面已进入账号主页；请在真实浏览器查看当前页。' : '尚未检测到有效的 Facebook 登录会话。'};
}

// Pixel numbers recorded on every image check, so a rejected candidate stays
// reviewable by hand instead of disappearing into "pixel-difference".
function pixelSummary(proof) {
  if (!proof || typeof proof !== 'object') return null;
  const out = {};
  for (const k of ['meanDiff','outlierFraction','maxTileMean','aspectDiff','decoder','reason','matchTier']) if (proof[k] !== undefined) out[k] = proof[k];
  return out;
}
function imageProofFor(imageChecks, link) {
  for (const [key, proof] of imageChecks) if (key.startsWith(String(link) + '|')) return proof;
  return null;
}
// Tier-2 pixel confirmation: the caller must already have proven author +
// target + recency + media count for this candidate (mediaVerificationCandidates
// V8.1.8: 发布结果图片核对只用实际上传的那张图。V8.1.10 新模型:
// 模式 ⑦ (local_composite) 才用拼接图 (assetComposite); 彩色背景
// 模式 ④⑤ 用原始图片 (originalMediaId, 其次 assetMedia), 历史
// 拼接图是停用的旧资产, 绝不用; 无原图时 kind 为 'background'
// (纯背景文字, 没有图片可核对)。没有 publishMode 的旧任务行:
// 有 bgId 的按彩色背景处理 (拼接图一律视为历史错误, 用原图),
// 无 bgId 有拼接图的按模式 ⑦ 处理。
function pickVerificationAsset(job){
  if(!job||typeof job!=='object')return {mediaId:'',kind:'none'};
  const mode = job.publishMode || '';
  if(mode==='local_composite')return job.assetComposite?{mediaId:job.assetComposite,kind:'composite'}:{mediaId:'',kind:'none'};
  if(mode==='bg_text'||mode==='bg_text_image'){
    const mid=job.originalMediaId||job.assetMedia||'';
    return mid?{mediaId:mid,kind:'original'}:{mediaId:'',kind:'background'};
  }
  if(job.bgId){
    const mid=job.originalMediaId||job.assetMedia||'';
    return mid?{mediaId:mid,kind:'original'}:{mediaId:'',kind:'background'};
  }
  if(job.assetComposite)return {mediaId:job.assetComposite,kind:'composite'};
  if(job.assetMedia)return {mediaId:job.assetMedia,kind:'original'};
  return {mediaId:'',kind:'none'};
}
// does); pixels alone never confirm a post.
function pixelConfirms(proof) { return !!proof && (proof.matched === true || proof.nearMatch === true); }

// V8.1.10: 发布后作者核对 (postcheck) 的文章选择与作者证据判定,
// 纯函数, 可单测。背景: 2026-11-29 11:06:13 的 V8.1.9 诊断
// (task_3f6982c1-feee-44e0-afbf-d4e1b784f2ce,
// job_3a595f19-d3fe-4736-a1b3-d097f2c10f40) 里, 详情页图片核对
// 通过 (pixel-near-match), 但作者核对报 "详情页作者不是目标专页"。
// 图片核对走 mediaVerificationCandidates, 它要求整篇扫描里至少一篇
// 文章通过 pageAuthorMatches (含 actingId 别名), 所以真正帖文的
// 作者信息当时是可读且匹配的, actingId 也没有丢 (提交前同一份
// pageEntity 已通过作者核对确认了链接)。旧 runPostPublishCheck
// 只看 detail.articles[0], 而详情页第一篇未必是刚发的帖文 (分享、
// 重复渲染或其他帖文区域会排在前面), 于是把别人的文章当成待核
// 对的帖文判了误判。修复: 按表头链接先定位刚发的帖文本身, 找不
// 到再取第一篇作者匹配的文章, 最后才用第一篇; 同时区分“作者确实
// 不匹配”与“作者信息暂时没读到” (文章里既无作者链接也无作者名):
// 后者是 authorUnknown, 调用方重试重扫, 而不是直接判失败。
// 身份核查本身不取消: 只有统一作者检查通过才算 authorOk。
// V8.1.11 核实与加固 (见 pasted-text-9.txt 全文复核):
//   1) 日志里 3 起作者失败 (11:06:13、11:39、11:53) 的结构化
//      错误全是 version 8.1.9, V8.1.10 没有任何一次走到 postcheck
//      的作者失败记录 (唯一一单 V8.1.10 发布 12:22 在传图阶段就
//      失败了, postcheckDurationMs=0)。所以 V8.1.10 的修复在真实
//      浏览器上是“未验证”, 不是“已证伪”; 截图 1 的 12 条待核查
//      里 6 起以上是 11-28 的 media-only-no-confirmed-link, 不是
//      作者误判。不要把这 12 条都算到作者修复头上。
//   2) 仍有两处残留风险, 本版修掉: (a) pageAuthorMatches 里
//      canonical (帖文本身的 URL) 也能匹配专页 —— 详情页 canonical
//      一旦是专页主页 URL 就会在零作者证据时判 authorOk 通过,
//      与 authorEvidenceOf “canonical 不是作者证据” 的口径矛盾,
//      这里改传 canonical:'' (只用文章自身的作者链接/名);
//      (b) 作者匹配兜底 (第 2 步) 原来扫全部文章 —— 详情页下方
//      的相关推荐里同专页的旧帖文也会被选中, 正文/图片就按错文章
//      核对, 本版只扫前 3 篇, 并返回 fallbackArticle /
//      articleConfirmed 供调用方与日志区分“表头定位”与“作者兜底”。
function authorEvidenceOf(article, canonical) {
  const links = Array.isArray(article?.authorLinks) ? article.authorLinks : [];
  const names = Array.isArray(article?.authorNames) ? article.authorNames : [];
  const ids = [...new Set(links.map(l => { try { return profileKey(l)?.id || ''; } catch { return ''; } }).filter(Boolean))].slice(0, 6);
  // 只有文章自身的作者链接/作者名才算作者证据; 页面级 canonical
  // 标识的是帖文本身, 不是作者, 不能用来证明“读到了作者”。
  return {authorLinkCount: links.length, authorNameCount: names.length, hasCanonical: Boolean(canonical), authorIds: ids, hasEvidence: links.length > 0 || names.length > 0};
}
function assessPostCheckAuthor(detail, link, pageEntity) {
  const articles = Array.isArray(detail?.articles) ? detail.articles : [];
  const canonical = detail?.canonical || '';
  let chosenIndex = -1, matchedVia = 'none';
  // 1) 表头链接就是要核对的帖文的那篇 (与 chooseArticle 的
  // own-header-permalink 同口径, 只读, 不改判定标准)。
  for (let i = 0; i < articles.length; i++) {
    const headers = articles[i]?.postLinks || [];
    if (headers.some(h => { try { return samePost(h, link); } catch { return false; } })) { chosenIndex = i; matchedVia = 'header-permalink'; break; }
  }
  // 2) 找不到表头定位时, 取前 3 篇里第一篇统一作者检查通过的文章。
  // 只看前 3 篇: 详情页下方相关推荐里的同专页旧帖文不能算数。
  // 注意这里传 canonical:'' —— canonical 是帖文本身的 URL,
  // 不是作者证据 (见 authorEvidenceOf), 不能让它单独判 authorOk。
  if (chosenIndex < 0) for (let i = 0; i < Math.min(articles.length, 3); i++) {
    if (pageAuthorMatches({authorLinks: articles[i]?.authorLinks || [], authorNames: articles[i]?.authorNames || [], canonical: ''}, pageEntity)) { chosenIndex = i; matchedVia = 'author-match'; break; }
  }
  // 3) 仍找不到时用第一篇, 以便给出“确实不匹配”的结论。
  if (chosenIndex < 0 && articles.length) { chosenIndex = 0; matchedVia = 'first-article'; }
  const article = chosenIndex >= 0 ? articles[chosenIndex] : null;
  const evidence = authorEvidenceOf(article, canonical);
  const authorOk = article ? pageAuthorMatches({authorLinks: article.authorLinks || [], authorNames: article.authorNames || [], canonical: ''}, pageEntity) : false;
  const authorUnknown = !authorOk && !evidence.hasEvidence;
  return {authorOk, authorUnknown, article, articleIndex: chosenIndex, articleCount: articles.length, matchedVia, evidence, fallbackArticle: matchedVia === 'author-match', articleConfirmed: matchedVia === 'header-permalink'};
}

// V8.1.10: 彩色背景帖文的发布模式, 由 job 行字段推导, 不读其他
// 模块的状态。优先用任务快照里的 publishMode (A 路 7 种模式:
// text / image / text_image / bg_text / bg_text_image / video /
// local_composite); 旧任务行没有快照时按字段推导: 有 bgId + 原图
// → bg_text_image, 有 bgId 无原图 → bg_text, 无 bgId 有拼接图 →
// local_composite (模式 ⑦)。V8.1.8 的 'background-composite' /
// 'background-text-only' / 'composite-image' 已废弃, 不再返回。
function derivePublishMode(job) {
  if (!job || typeof job !== 'object') return 'unknown';
  if (typeof job.publishMode === 'string' && job.publishMode) return job.publishMode;
  if (job.bgId) return (job.originalMediaId || job.assetMedia) ? 'bg_text_image' : 'bg_text';
  const mime = String(job.assetMime || '');
  if (mime.startsWith('video/')) return 'video';
  if (job.assetComposite) return 'local_composite';
  if (job.assetMedia) return 'image';
  return 'text-only';
}

// V8.1.10: 每个彩色背景帖文任务的详细日志 (纯函数, 可单测)。
// 一次性给出任务要求的全部 13 项: 发布模式 (derivePublishMode,
// A 路 7 种模式)、背景样式 ID、背景样式匹配结果 (asset 预检的
// validateCompositeAsset 明细, 没有预检记录时当场按同一口径重算,
// 不编造 exists/decodable)、原始媒体 ID (只取 originalMediaId,
// 空即为空, 不拿 assetMedia 顶 —— 旧任务行里 assetMedia 可能是
// 拼接图)、实际上传的素材类型与媒体 ID (只走 pickVerificationAsset,
// 彩色背景模式用原图, 模式 ⑦ 才用拼接图)、是否错误使用本地拼接图
// (模式 ⑦ 以外用了拼接图, 或模式 ⑦ 没用拼接图)、正文是否独立发布
// (彩色背景模式正文本就是帖文正文, 恒为 Boolean(job.caption);
// 模式 ⑦ 看 publishCaptionWithComposite)、发布能力检查结果
// (preflight 明细)、发布结果及真实链接、数据库写入结果 (链接已保存
// 且 job 已写库)、发布后核查结果、浏览器资源释放结果。字段名见
// logger.cjs 的 DETAIL_FIELDS (V8.1.10 新增段)。不含任何账号密码、
// Cookie、会话令牌: 只有 ID、模式与结果。
function buildPublishDetailLog({task = {}, job = {}, link = '', postcheck = null, closeResult = null, submissionState = ''} = {}) {
  const asset = pickVerificationAsset(job);
  const assetStage = (task.preflight?.stages || []).find(s => s.name === 'asset');
  let bgMatchResult;
  if (assetStage?.detail) bgMatchResult = {...assetStage.detail, ok: assetStage.ok !== false};
  else {
    const checked = validateCompositeAsset({bgId: job.bgId || '', assetComposite: job.assetComposite || '', publishMode: job.publishMode || ''});
    bgMatchResult = {...checked.detail, ok: checked.ok, error: checked.error || ''};
  }
  const publishedLink = String(link || job.link || '');
  const dbWritten = Boolean(publishedLink) && (job.status === 'posted' || job.status === 'needs_review');
  const derivedMode = derivePublishMode(job);
  // V8.1.11: publishResult 按提交状态三态写, 不再“无链接即已提交”。
  // 调用方传 submissionState ('not-submitted' / 'submitted' /
  // 'submitted-unknown'); 没传时按 task.publishSubmission / 旧标记
  // 推导。传图失败、取令牌失败等提交前失败一律是 'not-submitted',
  // 绝不能写 submitted-link-unconfirmed (这就是 2026-11-29 12:22
  // 那单 job_5f906f2c 的错误标签: 传图无 photoID, 根本没发帖)。
  const state = String(submissionState || task?.publishSubmission?.state || (job.submissionAttemptedAt ? 'submitted' : 'not-submitted'));
  const publishResult = publishedLink ? 'published-link-saved'
    : state === 'submitted-unknown' ? 'submitted-unknown'
    : state === 'submitted' ? 'submitted-link-unconfirmed'
    : 'not-submitted';
  const lastStage = Array.isArray(task.publishStageLog) && task.publishStageLog.length ? task.publishStageLog[task.publishStageLog.length - 1].stage : '';
  return {
    taskId: task.id || '', jobId: job.id || '',
    publishMode: derivedMode,
    bgId: String(job.bgId || ''),
    bgMatchResult,
    originalMediaId: String(job.originalMediaId || ''),
    uploadedAssetKind: asset.kind,
    uploadedAssetMediaId: String(asset.mediaId || ''),
    compositeMisused: Boolean((derivedMode !== 'local_composite' && asset.kind === 'composite') || (derivedMode === 'local_composite' && asset.kind !== 'composite')),
    captionPostedSeparately: (derivedMode === 'bg_text' || derivedMode === 'bg_text_image') ? Boolean(job.caption) : Boolean(job.caption) && (!job.assetComposite || job.publishCaptionWithComposite === true),
    capabilityCheckResult: {passed: task.preflight?.passed ?? null, failedStage: task.preflight?.failedStage || ''},
    publishResult,
    submissionState: state,
    publishStage: String(task.publishStage?.current || lastStage || ''),
    publishedLink,
    dbWriteResult: dbWritten ? 'written' : (publishedLink ? 'unknown' : 'not-written'),
    postcheckResult: postcheck ? {passed: postcheck.passed === true, authorUnknown: postcheck.authorUnknown === true, error: String(postcheck.error || '')} : null,
    browserReleaseResult: closeResult === null || closeResult === undefined ? null : String(closeResult),
  };
}

// V8.1.91: 支持单帖重复上传同一张图片 N 次（如 1 张图发 2 次呈现并排双图网格效果）。
// 通过在临时目录复制出不同文件名与不同 mtime 的独立副本，防止 Chromium/Facebook 前端按路径或文件名去重。
function expandRepeatedImageFiles(files, repeatCount = 1, { jobId = '', dataDir = '' } = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const repeat = Math.min(10, Math.max(1, Math.trunc(Number(repeatCount) || 1)));
  if (!list.length || repeat <= 1) return { files: list, repeatCount: 1, tempDir: '', cleanup: () => {} };
  const hasVideo = list.some(f => /\.(?:mp4|mov|m4v|webm|avi|mkv)$/i.test(String(f || '')));
  if (hasVideo) return { files: list, repeatCount: 1, tempDir: '', cleanup: () => {} };
  const baseRoot = dataDir ? path.join(dataDir, 'tmp-upload') : path.join(os.tmpdir(), 'nexora-tmp-upload');
  const safeJob = String(jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'job';
  const tempDir = path.join(baseRoot, `${safeJob}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(tempDir, { recursive: true });
  const expanded = [];
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    for (let r = 1; r <= repeat; r++) {
      for (let i = 0; i < list.length; i++) {
        if (expanded.length >= 20) break;
        const srcPath = list[i];
        const ext = path.extname(srcPath) || '.jpg';
        const stem = path.basename(srcPath, ext).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'img';
        const destPath = path.join(tempDir, `r${r}_${i + 1}_${stem}${ext}`);
        fs.copyFileSync(srcPath, destPath);
        try {
          const ts = new Date((nowSec - (repeat - r) * 3 - i) * 1000);
          fs.utimesSync(destPath, ts, ts);
        } catch {}
        expanded.push(destPath);
      }
      if (expanded.length >= 20) break;
    }
  } catch (err) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
  return {
    files: expanded,
    repeatCount: repeat,
    tempDir,
    cleanup: () => { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} },
  };
}

function createBrowserService({store, vault, dataDir, media, emit = () => {}, logger, ai = null, onTaskDone = null, writeClipboard = null, launchContext, allowLiveNavFallback = !launchContext, sleep = delay, clock = Date.now, delayedCloseRangeMs = [DEFAULT_DELAYED_CLOSE_MIN_MS, DEFAULT_DELAYED_CLOSE_MAX_MS], rng = Math.random}) {
  const tasks = new Map(), contexts = new Map(), contextHeadless = new Map(), generations = new Map(), activePages = new Map(), draftPages = new Map(), accountActivatedAt = new Map();
  let activationSeq = 0;
  function touchAccountWindow(accountId) {
    const key = String(accountId || '').trim();
    if (!key) return;
    activationSeq += 1;
    accountActivatedAt.set(key, {ts: clock(), seq: activationSeq});
  }
  function listOpenAccountWindows() {
    const open = [];
    for (const [id, ctx] of contexts.entries()) {
      if (!ctx || isContextClosed(ctx)) continue;
      let pages = [];
      try { pages = ctx.pages().filter(p => !isPageClosed(p)); } catch { continue; }
      if (!pages.length) continue;
      const act = accountActivatedAt.get(id) || {ts: 0, seq: 0};
      open.push({id, ctx, pages, ts: act.ts, seq: act.seq});
    }
    open.sort((a, b) => (b.ts - a.ts) || (b.seq - a.seq));
    return open;
  }
  // V8.1.19: 账号登录 / 刷新身份列表 / 切换身份 / 抓头像等操作成功后，
  // 温和等待 30–60 秒再自动关闭浏览器，避免瞬间关窗显得机械，同时防止空闲浏览器堆积。
  // 期间若有同账号新任务、手动打开/聚焦或待核查草稿，会立刻取消倒计时。
  const delayedCloseTimers = new Map();
  function resolveDelayedCloseMs() {
    const minRaw = Array.isArray(delayedCloseRangeMs) ? Number(delayedCloseRangeMs[0]) : Number(delayedCloseRangeMs);
    const maxRaw = Array.isArray(delayedCloseRangeMs) ? Number(delayedCloseRangeMs[1]) : minRaw;
    const minMs = Number.isFinite(minRaw) && minRaw >= 0 ? minRaw : DEFAULT_DELAYED_CLOSE_MIN_MS;
    const maxMs = Number.isFinite(maxRaw) && maxRaw >= minMs ? maxRaw : Math.max(minMs, DEFAULT_DELAYED_CLOSE_MAX_MS);
    const u = typeof rng === 'function' ? Math.min(1, Math.max(0, Number(rng()) || 0)) : Math.random();
    return Math.round(minMs + u * (maxMs - minMs));
  }
  function cancelDelayedAutoClose(accountId, why = '') {
    const key = String(accountId || '');
    const entry = delayedCloseTimers.get(key);
    if (!entry) return false;
    clearTimeout(entry.timer);
    delayedCloseTimers.delete(key);
    if (why) logger?.info('取消账号浏览器延迟自动关闭', JSON.stringify({accountId: key, why, previousReason: entry.reason, sourceFile: 'src/main/browser.cjs', sourceFunction: 'cancelDelayedAutoClose'}));
    return true;
  }
  function cancelAllDelayedAutoCloses() {
    for (const entry of delayedCloseTimers.values()) clearTimeout(entry.timer);
    delayedCloseTimers.clear();
  }
  function hasReviewWindowForAccount(accountId) {
    for (const info of reviewWindows.values()) if (String(info?.accountId || '') === String(accountId || '')) return true;
    return false;
  }
  function isAccountBusyInQueue(accountId) {
    const q = queue.status();
    return [...(q.runningTasks || []), ...(q.waitingTasks || [])].some(t => {
      const live = t.taskId ? tasks.get(t.taskId) : null;
      if (live && !RUNNING.has(live.status)) return false;
      return (t.accountIds || []).includes(accountId);
    });
  }
  function scheduleDelayedAutoClose(accountId, {reason = 'auto-close', taskId = '', minMs = null, maxMs = null} = {}) {
    const key = String(accountId || '');
    if (!key || stopped) return null;
    cancelDelayedAutoClose(key);
    const existing = contexts.get(key);
    if (!existing || isContextClosed(existing)) return null;
    if (hasDraft(key) || hasReviewWindowForAccount(key)) return null;
    const delayMs = (Number.isFinite(Number(minMs)) && Number(minMs) > 0)
      ? Math.round(Number(minMs) + Math.random() * Math.max(0, (Number(maxMs) || Number(minMs)) - Number(minMs)))
      : resolveDelayedCloseMs();
    const delaySeconds = Math.max(1, Math.round(delayMs / 1000));
    const timer = setTimeout(async () => {
      delayedCloseTimers.delete(key);
      if (stopped) return;
      const ctx = contexts.get(key);
      if (!ctx || isContextClosed(ctx)) { if (ctx) { contexts.delete(key); purgeRegistryForAccount(key); } return; }
      if (hasDraft(key) || hasReviewWindowForAccount(key) || isAccountBusyInQueue(key)) {
        logger?.info('延迟自动关闭跳过（账号仍在被使用或有待核查）', JSON.stringify({accountId: key, taskId, reason, sourceFile: 'src/main/browser.cjs', sourceFunction: 'scheduleDelayedAutoClose'}));
        return;
      }
      let livePages = [];
      try { livePages = ctx.pages().filter(p => !isPageClosed(p) && pageUrlOf(p) && pageUrlOf(p) !== 'about:blank'); } catch { livePages = []; }
      const runningIds = new Set((queue.status().runningTasks || []).map(t => String(t.taskId || '')));
      const hasProtectedPage = livePages.some(p => {
        if ([...draftPages.values()].some(d => d.page === p)) return true;
        const owner = pageRegistry.get(p);
        if (!owner) return true;
        if (owner.kind === 'review' || owner.kind === 'open') return true;
        if (owner.taskId && runningIds.has(String(owner.taskId))) return true;
        return false;
      });
      if (hasProtectedPage) {
        logger?.info('延迟自动关闭跳过（保留用户或其他任务标签页）', JSON.stringify({accountId: key, taskId, reason, livePages: livePages.length, sourceFile: 'src/main/browser.cjs', sourceFunction: 'scheduleDelayedAutoClose'}));
        return;
      }
      try {
        await closeContextAndBrowser(ctx, {task: null, accountId: key, phase: 'delayed-auto-close'});
      } catch (error) {
        logger?.warn('延迟自动关闭浏览器异常', JSON.stringify({accountId: key, taskId, reason, error: safeError(error).slice(0, 300), sourceFile: 'src/main/browser.cjs', sourceFunction: 'scheduleDelayedAutoClose'}));
      } finally {
        if (contexts.get(key) === ctx) { contexts.delete(key); contextHeadless.delete(key); }
        activePages.delete(key);
        purgeRegistryForAccount(key);
      }
      logger?.info('账号浏览器已延迟自动关闭', JSON.stringify({accountId: key, taskId, reason, delayMs, sourceFile: 'src/main/browser.cjs', sourceFunction: 'scheduleDelayedAutoClose'}));
    }, delayMs);
    timer.unref?.();
    delayedCloseTimers.set(key, {timer, reason, taskId, delayMs, scheduledAt: nowISO()});
    logger?.info('已计划延迟自动关闭账号浏览器', JSON.stringify({accountId: key, taskId, reason, delayMs, delaySeconds, sourceFile: 'src/main/browser.cjs', sourceFunction: 'scheduleDelayedAutoClose'}));
    return {delayMs, delaySeconds};
  }
  async function reclaimIdleDelayedContext(excludingId = '') {
    for (const [otherId] of delayedCloseTimers) {
      if (otherId === String(excludingId || '')) continue;
      if (hasDraft(otherId) || hasReviewWindowForAccount(otherId) || isAccountBusyInQueue(otherId)) continue;
      const ctx = contexts.get(otherId);
      if (!ctx) { cancelDelayedAutoClose(otherId); continue; }
      cancelDelayedAutoClose(otherId, 'reclaimed-for-slot');
      await closeContextOnly(otherId);
      return true;
    }
    // V8.1.88: 若存在闲置的后台无头/静默浏览器（例如静默定时采集遇到 loginState=unknown 提前中止后残留），立刻回收释放并发名额
    for (const [otherId, ctx] of [...contexts.entries()]) {
      if (otherId === String(excludingId || '')) continue;
      if (contextHeadless.get(otherId) !== true) continue;
      if (hasDraft(otherId) || hasReviewWindowForAccount(otherId) || isAccountBusyInQueue(otherId)) continue;
      if (!ctx || isContextClosed(ctx)) {
        contexts.delete(otherId);
        contextHeadless.delete(otherId);
        purgeRegistryForAccount(otherId);
        continue;
      }
      cancelDelayedAutoClose(otherId, 'reclaimed-idle-headless');
      await closeContextOnly(otherId);
      return true;
    }
    return false;
  }
  // Global browser queue (V8.1.4 task 6): at most maxBrowsers tasks run
  // at once, one exclusive task per account, FIFO with skipping. The
  // effective limit is re-read from settings on every pump/submit, so a
  // change in the config center applies without restarting.
  const queue = createBrowserQueue();
  const refreshQueueLimit = () => {
    try {
      const s = state();
      const baseMax = effectiveMaxBrowsersForState(s);
      const hasNurture = [...tasks.values()].some(t => RUNNING.has(t.status) && (t.type === 'nurture-browse' || t.type === 'nurture-post'));
      const nurtureMax = hasNurture ? Math.max(1, Math.min(30, Math.trunc(Number(s?.nurture?.settings?.maxConcurrentBrowsers) || 3))) : 1;
      queue.setMaxBrowsers(Math.max(baseMax, nurtureMax));
    } catch {}
  };
  // Last full pre-post warm-up per account (ms since epoch). A full browse
  // recurs after 30 minutes; shorter browses in between do not reset it.
  const warmUpAt = new Map();
  // V8.1.34: 账号会话连发计数 & 专页刚轮换出去的账号记录（供真人化会话保活与 3–4 帖自然轮换使用）
  const accountSessionState = new Map(); // accountId -> {postsInSession, targetBurst, pageId, lastPostAt}
  const pageRotatedAccounts = new Map(); // pageId -> {accountId, rotatedAt, remainingTurns}
  let stopped = false;
  // V8.1.6: 待核查窗口登记 (jobId -> {contextId, browserId, url,
  // accountId, registeredAt})。待核查任务的浏览器已从独占队列释放
  // (不占并发名额、不堵队列), 窗口只作为“待核查窗口”单独登记在
  // 任务上 (task.reviewWindow), 由 closeReviewWindow(jobId) 后续关闭。
  const reviewWindows = new Map();
  // V8.1.6: 关闭后核对出的残留 (context 关了但 map 里还在、或
  // contexts.size 未归零), 只记日志与诊断快照, 不杀用户其他程序
  // 的浏览器。
  const closeResiduals = [];
  // V8.1.7: 标签页归属登记 (page 对象 -> {taskId, jobId, accountId,
  // kind, registeredAt})。kind: 任务 type ('publish'|'collect'|
  // 'login'|...) 或 'review' (待核查窗口保留的页) / 'lookup' (临时
  // 查名页)。创建/复用标签页时登记, 关闭时注销, context 关闭时
  // 按账号整批清除, 不留悬空引用。未登记的标签页一律视为用户自
  // 己打开的, 关闭决策绝不关闭它们。
  const pageRegistry = new Map();
  function registerPage(page, {taskId = '', jobId = '', accountId = '', kind = ''} = {}) {
    if (!page || typeof page !== 'object') return null;
    const entry = {page, taskId: String(taskId || ''), jobId: String(jobId || ''), accountId: String(accountId || ''), kind: String(kind || ''), registeredAt: nowISO()};
    pageRegistry.set(page, entry);
    return entry;
  }
  function unregisterPage(page) { if (page) pageRegistry.delete(page); }
  function purgeRegistryForAccount(accountId) {
    for (const [page, entry] of pageRegistry) if (String(entry.accountId || '') === String(accountId || '')) pageRegistry.delete(page);
  }
  function markPagesAsReview(pages, jobId) {
    for (const page of pages || []) { const entry = pageRegistry.get(page); if (entry) entry.kind = 'review'; else registerPage(page, {jobId, kind: 'review'}); }
  }
  // 对一个 context 的全部标签页按归属分类; context 已关闭或读不
  // 到页面时返回 null。顺手清理已关闭页面的过期登记。
  function classifyContextPages(context, task) {
    let pages;
    try { pages = context.pages(); } catch { return null; }
    for (const [page] of pageRegistry) if (isPageClosed(page)) pageRegistry.delete(page);
    const runningTaskIds = new Set([...tasks.values()].filter(t => RUNNING.has(t.status)).map(t => String(t.id)));
    runningTaskIds.add(String(task?.id || ''));
    const classified = classifyPages(pages, {taskId: task?.id || '', jobId: task?.jobId || '', registry: pageRegistry, draftPages, runningTaskIds});
    // V8.1.67: 任务结束时顺手清掉“没人认领的残留 Facebook / 空白标签页”（例如发布后人工查看打开的首页），
    // 否则它们会被当作用户页，导致浏览器永远关不掉。插件页、其他网站标签页仍保留。可在配置中心关闭。
    try {
      if (classified && state().settings.autoCloseSweepStrayTabs !== false && classified.userPages?.length) {
        const strayRe = /^(?:about:blank|chrome:\/\/newtab\/?|https:\/\/(?:www\.|m\.|web\.|mbasic\.)?facebook\.com(?:[\/?#].*)?)$/i;
        const keep = [], sweep = [];
        for (const p of classified.userPages) (strayRe.test(String(pageUrlOf(p) || '')) ? sweep : keep).push(p);
        classified.userPages = keep;
        classified.ownPages = [...classified.ownPages, ...sweep];
      }
    } catch {}
    return classified;
  }
  function pageOwnershipSnapshot() {
    return [...pageRegistry.values()].map(e => ({taskId: e.taskId, jobId: e.jobId, accountId: e.accountId, kind: e.kind, url: pageUrlOf(e.page), closed: isPageClosed(e.page), registeredAt: e.registeredAt}));
  }
  // V8.1.6: 资源采样缓存 (5 秒一次, 不要高频采样)。
  let resourceCache = {at: 0, snapshot: null};
  // 只关这一个账号的 context, 不动任务、不取消其他任务。登录-all
  // 串行复用就靠它: 验证完一个账号就关掉它的窗口再开下一个。
  async function closeContextOnly(id) {
    accountSessionState.delete(id);
    try { clearTokenCache(); } catch {}
    const context = contexts.get(id);
    if (!context) return false;
    activePages.delete(id);
    generations.set(id, (generations.get(id) || 0) + 1);
    try { await closeContextAndBrowser(context, {accountId: id, phase: 'close-context-only'}); } catch (error) {
      logger?.warn('关闭账号浏览器窗口失败', JSON.stringify({accountId: id, error: String(error?.message || error).slice(0, 300), sourceFile: 'src/main/browser.cjs', sourceFunction: 'closeContextOnly'}));
    }
    contexts.delete(id);
    contextHeadless.delete(id);
    purgeRegistryForAccount(id);
    if (contexts.has(id)) closeResiduals.push(`账号 ${id} 的 context 关闭后仍在 contexts 里`);
    return true;
  }
  function registerReviewWindow(jobId, {accountId = '', url = ''} = {}) {
    if (!jobId) return null;
    const info = {contextId: String(accountId || ''), browserId: String(accountId || ''), url: String(url || ''), accountId: String(accountId || ''), registeredAt: nowISO()};
    reviewWindows.set(String(jobId), info);
    for (const task of tasks.values()) if (task.jobId === jobId) task.reviewWindow = {...info};
    return info;
  }
  // Promises of tasks currently running, so close() can wait for them.
  const inFlightTasks = new Set();
  const inFlightFast = new Set();
  const stamp = () => new Date(clock()).toISOString();
  const state = () => store.read();
  const redact = value => typeof vault.redact === 'function' ? vault.redact(String(value)) : String(value);
  const notify = task => { try { emit({type: 'browser-task', taskId: task?.id}); } catch {} };
  const account = id => { const a = state().accounts.find(a => a.id === id); if (!a) throw new UserActionError('账号不存在。'); return a; };
  const checkCanceled = task => { if (stopped || task.cancelRequested) throw new TaskCanceled(); };
  const change = (task, patch) => { Object.assign(task, patch, {updated: stamp()}); notify(task); };
  async function step(task, page, message) {
    const entry = {at: stamp(), label: String(message).slice(0, 130)};
    if (page && task?.accountId) activePages.set(task.accountId, page);
    task.steps = [...(task.steps || []).slice(-39), entry];
    change(task, {message: entry.label, currentStep: entry.label});
    logger?.info('浏览器步骤', JSON.stringify({taskId:task.id,jobId:task.jobId,accountId:task.accountId,step:entry.label}));
    // V8.1.88: 将发帖/改帖/建专页的每一秒关键浏览器动作同步写入「Muse AI 调用与浏览器操控日志」时间轴（自动去重避免与 Muse 代理点击日志重复）
    try {
      const tType = String(task?.type || '');
      if (
        ai?.musePool
        && typeof ai.musePool.recordCallLog === 'function'
        && ['publish', 'edit-post', 'create-page', 'nurture-post', 'recover-link'].includes(tType)
        && !/^(?:🤖\s*Muse|🔌\s*Muse\s*MCP|🔌\s*已切换至\s*Muse\s*MCP)/i.test(entry.label)
        && state()?.musePool?.enabled === true
      ) {
        const metaMap = {
          publish: { action: 'publish_step', purpose: '自动发帖步骤', engine: '发帖浏览器' },
          'edit-post': { action: 'edit_step', purpose: '自动改帖步骤', engine: '改帖浏览器' },
          'create-page': { action: 'page_create_step', purpose: '自动建专页步骤', engine: '建专页浏览器' },
          'nurture-post': { action: 'publish_step', purpose: '养号发帖步骤', engine: '养号浏览器' },
          'recover-link': { action: 'browser_step', purpose: '核查帖文链接', engine: '核查浏览器' },
        };
        const m = metaMap[tType] || { action: 'browser_step', purpose: '浏览器操作', engine: '浏览器引擎' };
        const fbAcc = task?.accountId ? (state().accounts || []).find(x => x.id === task.accountId) : null;
        ai.musePool.recordCallLog({
          at: entry.at,
          accountId: task?.accountId || '',
          accountName: m.engine,
          provider: 'browser-step',
          purpose: m.purpose,
          action: m.action,
          summary: entry.label,
          targetAccount: fbAcc?.name || task?.accountId || '',
          pageUrl: page && !isPageClosed(page) ? pageUrlOf(page) : '',
          ok: true,
          code: 'ok',
          latencyMs: 0,
        });
      }
    } catch {}
    // V8.1.7: 页面已关闭时跳过可视化步骤 (只记步骤, 不对已关闭
    // 对象调 evaluate), 步骤本身照常记录。
    if (page && !isPageClosed(page)) {
      try { await showVisualStep(page, entry.label, state().settings); }
      catch (error) { if (!isTargetClosedError(error)) throw error; }
    }
  }
  const click = async (page, target, label) => { assertPageOpen(page, 'click'); try { return await visualClick(page, target, {settings: state().settings, label, sleep}); } catch (error) { throw wrapClosedError(error, 'click'); } };
  const fill = async (page, target, value, label) => { assertPageOpen(page, 'fill'); try { return await visualFill(page, target, value, {settings: state().settings, label, sleep}); } catch (error) { throw wrapClosedError(error, 'fill'); } };
  // One retry after clearing popups, with a visible note. Cancellation is
  // never retried; any other failure rethrows its original error.
  const recover = (task, page, label, fn, extra = {}) => withRecovery(page, task, label, fn, {
    retries: 1,
    dismiss: pg => dismissInterruptions(pg, {onStep: msg => step(task, pg, msg)}),
    onStep: msg => step(task, page, msg),
    ...extra,
  });
  const clearPopups = (task, page) => dismissInterruptions(page, {onStep: msg => step(task, page, msg)});
  const safeError = err => {
    if (err instanceof TaskCanceled) return err.message;
    // V8.1.7: 已关闭对象 (BrowserClosedError) 直接说明要重开窗口,
    // 不落到通用文案里。
    if (err instanceof BrowserClosedError || err?.code === 'browser-closed') return '账号浏览器已关闭，请重新打开账号窗口。';
    if (err instanceof UserActionError) return redact(err.message).slice(0, 400);
    const text = redact(err?.message || '').toLowerCase();
    if (/executable|browser.*not found|playwright install|cannot find module/.test(text)) return '无法启动浏览器组件，请检查已安装的 Chrome / Edge 和浏览器路径。';
    if (/singleton|user data directory.*in use/.test(text)) return '账号浏览器资料正被占用，请关闭这个账号的旧浏览器后重试。';
    if (/timeout/.test(text)) return '浏览器等待超时，请检查网络或账号窗口中的提示。';
    if (/closed/.test(text)) return '账号浏览器已关闭，请重新打开账号窗口。';
    return '浏览器操作未完成，可能是页面布局变化或本地保存失败。请检查账号窗口并导出诊断。';
  };
  function updateAccount(id, result) {
    store.update('账号登录状态', s => {
      const row = s.accounts.find(a => a.id === id);
      if (!row) return;
      if (result.status === 'account_restricted') {
        row.status = 'account_restricted';
        row.verified = false;
        row.cooldown = true;
        row.restrictedAt = row.restrictedAt || stamp();
        row.restrictedReason = redact(result.message || '账号受限或需验证身份').slice(0, 220);
      } else if (result.verified) {
        row.status = 'verified';
        row.verified = true;
        row.cooldown = false;
        row.restrictedAt = '';
        row.restrictedReason = '';
      } else {
        row.status = result.status === 'failed' ? 'error' : 'needs_user';
      }
      row.loginMessage = redact(result.message || '');
      row.lastChecked = stamp();
      if (result.verified) row.lastVerified = stamp();
      row.identityMatched = result.identityMatched ?? null;
    });
  }
  // V8.1.32: 账号触发受限/异常活动/移动端验证身份弹窗时，立即进入受限冷却期（等待人工恢复），
  // 停止继续使用该账号发帖，并自动将该账号下其他待发排帖转移给同专页的健康绑定账号。
  async function enterAccountCooldown(id, {reason = '账号受限或需在移动设备上验证身份', taskId = '', jobId = ''} = {}) {
    const cleanReason = redact(reason || '账号受限或需在移动设备上验证身份').slice(0, 220);
    let transferredCount = 0, pausedCount = 0, acctName = id;
    try {
      store.update('账号受限进入冷却期并转移排帖', s => {
        const row = (s.accounts || []).find(x => x.id === id);
        if (!row) return;
        acctName = row.name || id;
        row.status = 'account_restricted';
        row.verified = false;
        row.cooldown = true;
        row.restrictedAt = stamp();
        row.restrictedReason = cleanReason;
        row.loginMessage = `受限冷却中（待人工恢复）：${cleanReason}`;
        row.message = row.loginMessage;
        row.lastChecked = stamp();

        const rrCursorByPage = new Map();
        const TRANSFERABLE = new Set(['armed', 'queued', 'waiting_interval', 'draft']);
        for (const j of s.jobs || []) {
          if (!j || j.id === jobId || j.submissionAttemptedAt || !TRANSFERABLE.has(j.status)) continue;
          const jobAccounts = Array.isArray(j.accounts) && j.accounts.length ? j.accounts : [j.account];
          if (j.account !== id && !jobAccounts.includes(id)) continue;
          const healthyBound = (s.bindings || [])
            .filter(b => b.page === j.page && b.account && b.account !== id)
            .map(b => (s.accounts || []).find(x => x.id === b.account))
            .filter(x => x && x.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(x.status || '')))
            .sort((x, y) => (y.status === 'verified' ? 1 : 0) - (x.status === 'verified' ? 1 : 0));
          if (healthyBound.length) {
            const idx = (rrCursorByPage.get(j.page) || 0) % healthyBound.length;
            rrCursorByPage.set(j.page, idx + 1);
            const rotated = [...healthyBound.slice(idx), ...healthyBound.slice(0, idx)].map(x => x.id);
            j.account = rotated[0];
            j.accounts = rotated;
            if (j.delayReason && j.delayReason.includes(id)) j.delayReason = '';
            transferredCount++;
          } else {
            j.accounts = jobAccounts.filter(x => x !== id);
            j.status = 'paused';
            j.delayReason = '';
            j.delayUntil = '';
            j.error = `账号“${acctName}”已受限进入冷却期，且该专页暂无其他可用正常账号；请恢复账号或绑定新账号后继续。`;
            pausedCount++;
          }
        }
        if (!Array.isArray(s.logs)) s.logs = [];
        s.logs.unshift({
          id: 'log_' + crypto.randomUUID(),
          time: stamp(),
          level: 'warn',
          category: 'account-cooldown',
          text: `账号“${acctName}”触发受限进入冷却期（${cleanReason}），已停止使用该账号发帖并等待人工恢复`
            + (transferredCount ? `；已将 ${transferredCount} 条待发排帖自动转移给同专页其他正常账号` : '')
            + (pausedCount ? `；另有 ${pausedCount} 条因同专页无其他正常账号已暂停` : '') + '。',
        });
        s.logs = s.logs.slice(0, 500);
      });
    } catch {}
    logger?.warn('账号受限进入冷却期并转移排帖', JSON.stringify({taskId, jobId, accountId: id, accountName: acctName, reason: cleanReason, transferredCount, pausedCount, sourceFile: 'src/main/browser.cjs', sourceFunction: 'enterAccountCooldown'}));
    if (!hasDraft(id) && !runningOtherAccountIds().includes(id)) {
      try { await closeContextOnly(id); } catch {}
    }
    return {transferredCount, pausedCount};
  }
  // V8.1.32: 快速检查当前页面是否弹出账号受限/异常活动/移动端验证弹窗；
  // 若 DOM 文本未覆盖但发生了点击被拦截或卡顿，自动请求 AI 视觉诊断画面。
  async function probePageAccountRestriction(page, {task = null, accountId = '', allowAI = false, contextNote = ''} = {}) {
    if (!page || isPageClosed(page)) return {restricted: false, matched: '', source: ''};
    let textBundle = '';
    try {
      const dialogLoc = typeof page.locator === 'function' ? page.locator('[role="dialog"],[aria-modal="true"]') : null;
      if (dialogLoc) {
        const cnt = Math.min(await dialogLoc.count().catch(() => 0), 8);
        for (let i = 0; i < cnt; i++) {
          const item = dialogLoc.nth(i);
          if (await item.isVisible().catch(() => false)) {
            const t = await item.innerText({timeout: 1200}).catch(() => '');
            if (t) textBundle += '\n' + t;
          }
        }
      }
      if (!textBundle && typeof page.locator === 'function') {
        textBundle = await page.locator('body').innerText({timeout: 1500}).catch(() => '');
      }
    } catch {}
    const urlNow = pageUrlOf(page);
    const accHit = detectAccountRestriction(urlNow, textBundle);
    if (accHit.restricted) return {restricted: true, matched: accHit.matched || '账号受限或需验证身份', source: 'dom-account'};
    const compHit = detectComposerRestriction(textBundle);
    if (compHit.restricted) return {restricted: true, matched: compHit.matched || '特定操作已被限制', source: 'dom-composer'};

    if (allowAI && ai && !launchContext) {
      const acctObj = accountId ? (state().accounts || []).find(x => x.id === accountId) : null;
      if (task) await step(task, page, '界面出现遮挡或卡顿，正在请求 AI 视觉诊断当前画面…');
      const diag = await diagnoseScreenWithAI(page, ai, {
        contextNote: contextNote || 'Facebook 页面点击被拦截或操作卡住',
        purpose: '诊断页面受限或遮挡弹窗',
        logger,
        store,
        jobId: task?.jobId || '',
        accountId: accountId || task?.accountId || '',
        accountName: acctObj?.name || '',
      });
      if (diag.ok && diag.status === 'restricted') {
        return {restricted: true, matched: diag.reason || 'AI 识别到账号受限或验证弹窗', source: 'ai-vision'};
      }
      if (diag.ok && diag.status === 'popup' && diag.dismiss) {
        await clickCoordinatesVisibly(page, diag.dismiss.cx, diag.dismiss.cy, {settings: state().settings, label: 'AI 视觉关闭遮挡提示窗', sleep, showVisualStep});
        await sleep(700);
        return {restricted: false, dismissedPopup: true, source: 'ai-vision'};
      }
    }
    return {restricted: false, matched: '', source: ''};
  }
  // Remember which identity the account's browser is currently using, so
  // the account list and the scheduling screen can show it without opening
  // the browser. Verified by the i_user cookie at switch time, never by
  // guessing from a stored name.
  function saveIdentity(id, identity) {
    store.update('切换发帖身份', s => {
      const row = s.accounts.find(a => a.id === id);
      if (!row) return;
      const next = {...identity, updatedAt: nowISO()};
      const targetId = String(next.id || '');
      if (next.type === 'personal') {
        if (!next.avatarMedia && row.avatarMedia) next.avatarMedia = row.avatarMedia;
        if (!next.avatar && row.avatar) next.avatar = row.avatar;
      } else {
        const matchedPage = s.pages.find(p => targetId && pageKnownIds(p).includes(targetId));
        const matchedAvail = (row.availableIdentities || []).find(x => (targetId && String(x.id) === targetId) || (next.name && x.name === next.name));
        if (matchedPage) {
          next.pageId = matchedPage.id;
          if (!next.avatarMedia && matchedPage.avatarMedia) next.avatarMedia = matchedPage.avatarMedia;
          if (!next.avatar && matchedPage.avatar) next.avatar = matchedPage.avatar;
        }
        if (matchedAvail) {
          if (!next.avatarMedia && matchedAvail.avatarMedia) next.avatarMedia = matchedAvail.avatarMedia;
          if (!next.avatar && matchedAvail.avatar) next.avatar = matchedAvail.avatar;
        }
      }
      row.currentIdentity = next;
    });
  }
  function hasDraft(id, excluding = '') {
    for(const [jobId,draft] of draftPages){if(draft.page.isClosed?.()){draftPages.delete(jobId);continue;}if(draft.accountId===id&&jobId!==excluding)return true;}
    return state().jobs.some(j => j.account === id && j.id !== excluding && ['awaiting_review', 'needs_review'].includes(j.status));
  }
  async function ensureVaultCookiesInjected(id, context) {
    if (!context || typeof context.addCookies !== 'function') return false;
    let creds;
    try { creds = await vault.getAccount(id); } catch { return false; }
    const rawCookies = String(creds?.cookies || '').trim();
    if (!rawCookies) return false;
    const acc = (state().accounts || []).find(a => a.id === id);
    const seedHash = acc?.sessionSeedHash || crypto.createHash('sha256').update(rawCookies).digest('hex').slice(0, 32);
    let hasLiveSession = false;
    if (typeof context.cookies === 'function') {
      try {
        const live = await context.cookies('https://www.facebook.com/');
        hasLiveSession = live.some(c => c.name === 'c_user' && /^\d{5,30}$/.test(String(c.value || '')));
      } catch {}
    }
    // 若浏览器内已有登录态且表格里的 Cookie 没有更新过，则沿用浏览器自身刷新后的会话不覆盖。
    if (hasLiveSession && acc?.appliedSessionHash === seedHash) return false;
    try {
      const parsed = parseFacebookCookies(rawCookies);
      if (typeof context.clearCookies === 'function') {
        try { await context.clearCookies({domain: 'facebook.com'}); } catch {}
      }
      await context.addCookies(parsed.cookies);
      store.update('自动注入表格 Cookie 会话', s => {
        const row = s.accounts.find(a => a.id === id);
        if (!row) return;
        row.appliedSessionHash = seedHash;
        row.sessionSeedHash = seedHash;
        if (!row.sessionImportedAt) row.sessionImportedAt = stamp();
        if (!row.fbid && parsed.cUser) row.fbid = parsed.cUser;
      });
      logger?.info('已自动写入表格导入的 Facebook Cookie 到独立账号目录', JSON.stringify({accountId: id, cookieCount: parsed.cookies.length, format: parsed.format, sourceFile: 'src/main/browser.cjs', sourceFunction: 'ensureVaultCookiesInjected'}));
      return true;
    } catch (err) {
      logger?.warn('自动写入表格 Cookie 失败', JSON.stringify({accountId: id, error: String(err?.message || err).slice(0, 200), sourceFile: 'src/main/browser.cjs', sourceFunction: 'ensureVaultCookiesInjected'}));
      return false;
    }
  }
  async function contextFor(id, {allowDraft = false, excludingJob = '', bypassCap = false, headlessOverride = null} = {}) {
    checkCanceled({}); const acc = account(id);
    cancelDelayedAutoClose(id, 'context-reused');
    const generation = generations.get(id) || 0;
    if (!allowDraft && hasDraft(id, excludingJob)) throw new UserActionError('这个账号有待确认的发布任务。请先回填链接、核查或取消任务，避免覆盖正在编辑的草稿。');
    const wantHeadless = typeof headlessOverride === 'boolean' ? headlessOverride : (state().settings.showBrowserWindow === false);
    const existing = contexts.get(id);
    if (existing) {
      let alive = false;
      try { existing.pages(); alive = !isContextClosed(existing); } catch { alive = false; }
      const existingHeadless = contextHeadless.get(id);
      // 静默采集（headlessOverride === true）若遇到账号已打开的可见窗口，复用该窗口但不抢焦点、绝不关闭用户窗口；
      // 其余模式切换（例如需要可见窗口但现存是无头窗口，或全局设置切换）才重启切换模式。
      const keepVisibleForSilent = headlessOverride === true && existingHeadless === false;
      if (alive && !keepVisibleForSilent && existingHeadless !== undefined && existingHeadless !== wantHeadless) {
        // V8.1.53: 浏览器“显示/隐藏窗口”设置已切换（如之前后台无头启动、现已重新开启可见窗口），
        // 无法把已启动的无头 Chromium 直接变可见，必须先关闭旧模式窗口再按新模式重新启动！
        logger?.info('浏览器显示模式已切换，正在关闭旧模式窗口并按新模式重新启动', JSON.stringify({accountId: id, previousHeadless: existingHeadless, wantHeadless, sourceFile: 'src/main/browser.cjs', sourceFunction: 'contextFor'}));
        activePages.delete(id);
        try { await closeContextAndBrowser(existing, {accountId: id, phase: 'switch-visibility-mode'}); } catch {}
        if (contexts.get(id) === existing) contexts.delete(id);
        contextHeadless.delete(id);
        accountSessionState.delete(id);
        accountActivatedAt.delete(String(id));
        purgeRegistryForAccount(id);
      } else if (alive) {
        touchAccountWindow(id);
        return existing;
      } else {
        contexts.delete(id);
        contextHeadless.delete(id);
        accountActivatedAt.delete(String(id));
      }
    }
    // V8.1.6 contextCap 的最终语义: contextCap == queue.maxBrowsers,
    // 只限制同时存在的 context 数 (每个 context 对应一个持久化浏览
    // 器), 不再用 Math.max(5, …) 绕过上限。若其他账号已完成任务正
    // 处于 30–60 秒空闲延迟关窗等待中，则先回收该空闲窗口再开新窗口。
    // V8.1.29: 手动点击的“读取已打开帖文链接 / 重新核查链接”走 bypassCap=true，
    // 直接打开独立浏览器，无需排队等待。
    refreshQueueLimit();
    const contextCap = queue.maxBrowsers;
    if (!bypassCap) {
      while (contexts.size >= contextCap) {
        const reclaimed = await reclaimIdleDelayedContext(id);
        if (!reclaimed) break;
      }
      if (contexts.size >= contextCap) throw new UserActionError(`已有 ${contextCap} 个账号窗口，请先关闭空闲账号窗口。`);
    }
    const folder = profilePath(dataDir, id); fs.mkdirSync(folder, {recursive: true, mode: 0o700});
    const preferChrome = acc?.browserEngine === 'chrome';
    const syncedExtDirs = !wantHeadless ? readSyncedLoadExtensionDirs(folder) : [];
    const options = buildPersistentLaunchOptions({
      wantHeadless,
      chromiumSandbox: process.env.MUSE_DISABLE_CHROMIUM_SANDBOX === '1' ? false : true,
      loadExtensionDirs: syncedExtDirs,
    });
    let context;
    if (launchContext) context = await launchContext(folder, options, id);
    else {
      Object.assign(options, discoverBrowser(state().settings.browserPath, process.platform, process.env, { preferChrome }));
      const {chromium} = require('playwright-core');
      context = await chromium.launchPersistentContext(folder, options);
    }
    if (stopped || (generations.get(id) || 0) !== generation) { await context.close(); throw new TaskCanceled(); }
    context.setDefaultTimeout(7000);
    // V8.1.57: 若该账号通过表格导入了加密保存的 Facebook Cookie，在首次启动（或表格更新了新 Cookie / 浏览器尚未登录）
    // 时自动写入本账号独立隔离目录，无需重新输入密码、二步验证或反复处理人机验证！
    await ensureVaultCookiesInjected(id, context);
    await installClickMarker(context, context.pages()[0], state().settings);
    context.on('close', () => { cancelDelayedAutoClose(id); accountActivatedAt.delete(String(id)); if (contexts.get(id) === context) { contexts.delete(id); contextHeadless.delete(id); } });
    if (typeof context.on === 'function') {
      try { context.on('page', () => touchAccountWindow(id)); } catch {}
    }
    contexts.set(id, context); contextHeadless.set(id, wantHeadless); touchAccountWindow(id);
    if (!wantHeadless) { try { await context.pages()[0]?.bringToFront?.(); } catch {} }
    return context;
  }
  async function openAccountPage(accountId, {allowDraft = true, fresh = false, taskId = '', jobId = '', kind = '', silent = false} = {}) {
    cancelDelayedAutoClose(accountId, 'open-account-page');
    const headlessOverride = silent ? true : null;
    try {
      const context = await contextFor(accountId, {allowDraft, headlessOverride});
      const page = await getPage(context, {fresh, taskId, jobId, accountId, kind, silent});
      return {context, page};
    } catch (error) {
      if (error instanceof BrowserClosedError || isTargetClosedError(error)) {
        try { contexts.delete(accountId); purgeRegistryForAccount(accountId); } catch {}
        const context = await contextFor(accountId, {allowDraft, headlessOverride});
        const page = await getPage(context, {fresh: true, taskId, jobId, accountId, kind, silent});
        return {context, page};
      }
      throw error;
    }
  }
  async function getPage(context, {fresh = false, taskId = '', jobId = '', accountId = '', kind = '', silent = false} = {}) {
    assertContextOpen(context, 'getPage');
    // Playwright persistent contexts often start with an about:blank tab.
    // Do not keep working in that tab when Facebook is already open elsewhere.
    let pages;
    try { pages = context.pages().filter(p => !p.isClosed?.()); } catch (error) { throw wrapClosedError(error, 'getPage'); }
    let page;
    try {
      page = fresh ? await context.newPage() :
        pages.slice().reverse().find(p => officialFacebookURL(p.url())) ||
        pages.slice().reverse().find(p => p.url() !== 'about:blank') ||
        pages[0] || await context.newPage();
    } catch (error) { throw wrapClosedError(error, 'getPage'); }
    assertPageOpen(page, 'getPage');
    // V8.1.7: 复用/新建的标签页登记归属, 关闭决策只关登记在本
    // 任务名下的页; 未登记的页 (用户自己打开的) 永远不会出现在这里。
    if (taskId || accountId) registerPage(page, {taskId, jobId, accountId, kind: kind || 'publish'});
    if (!silent && state().settings.showBrowserWindow !== false) {
      try { await page.bringToFront(); } catch (error) { throw wrapClosedError(error, 'getPage'); }
    }
    return page;
  }
  async function clickLoginAction(page, selectors, expression, label = '点击登录按钮') {
    ensureOfficial(page);
    for (const selector of selectors) { const item = await firstVisible(page, selector); if (item) { await click(page, item, label); return true; } }
    const button = await visibleRole(page, 'button', expression); if (button) { await click(page, button, label); return true; }
    // Several buttons can share the same label (for example a header action
    // plus the form submit). Take the first visible one instead of giving up.
    try {
      const any = page.getByRole('button', {name: expression});
      for (let i = 0; i < Math.min(await any.count(), 20); i++) { const item = any.nth(i); if (await item.isVisible().catch(() => false)) { await click(page, item, label); return true; } }
    } catch {}
    return false;
  }
  async function loginOne(task, id) {
    checkCanceled(task); const a = account(id);
    const credentials = await vault.getAccount(id);
    const preserveDraft = hasDraft(id);
    // V8.1.82: 静默开关严格隔离：静默采集仅对 collect 生效，静默改帖仅对 edit-post 生效，发帖始终沿用原有显示设置
    const silentMode = task?.type === 'collect'
      ? (task?.collectOptions?.silent === true)
      : (task?.type === 'edit-post' ? (task?.editSilent === true) : false);
    let context = await contextFor(id, {allowDraft: true, bypassCap: task?.immediate === true, headlessOverride: silentMode ? true : null});
    let page = await getPage(context, {fresh: preserveDraft, taskId: task.id, jobId: task.jobId, accountId: id, kind: 'login', silent: silentMode});
    // V8.1.7: 页面在登录过程中被关闭时重建一次 (只重建核查用的页
    // 面, 不重放任何提交): 同一 context 还活着就在它上面开新页,
    // 否则删掉过期登记后重建 context。重建仍失败时抛
    // BrowserClosedError, 由 runTask 按任务失败处理, 绝不继续操
    // 作已关闭对象。
    let rebuiltOnce = false;
    async function rebuildPage(forceNewContext = false) {
      if (stopped || task.cancelRequested || rebuiltOnce) return false;
      rebuiltOnce = true;
      const launchFreshContext = async () => {
        contexts.delete(id);
        purgeRegistryForAccount(id);
        context = await contextFor(id, {allowDraft: true, headlessOverride: silentMode ? true : null});
        page = await getPage(context, {fresh: true, taskId: task.id, jobId: task.jobId, accountId: id, kind: 'login', silent: silentMode});
      };
      try {
        unregisterPage(page);
        if (!forceNewContext && !isContextClosed(context)) {
          try {
            page = await getPage(context, {fresh: true, taskId: task.id, jobId: task.jobId, accountId: id, kind: 'login', silent: silentMode});
          } catch (innerError) {
            if (!isTargetClosedError(innerError)) throw innerError;
            await launchFreshContext();
          }
        } else {
          await launchFreshContext();
        }
        // 重建出的新页是 about:blank, 先回首页再核查, 否则
        // ensureOfficial 会直接报“不是 Facebook 官方页面”。
        if (!officialFacebookURL(page.url())) {
          try {
            await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
          } catch (navError) {
            if (!isTargetClosedError(navError)) throw navError;
            await launchFreshContext();
            await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
          }
        }
        logger?.info('登录页面已关闭后重建', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId: id, sourceFile: 'src/main/browser.cjs', sourceFunction: 'loginOne'}));
        return true;
      } catch (error) {
        logger?.warn('登录页面重建失败', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId: id, error: String(error?.message || error).slice(0, 300), sourceFile: 'src/main/browser.cjs', sourceFunction: 'loginOne'}));
        return false;
      }
    }
    if (!silentMode && state().settings.showBrowserWindow !== false) await page.bringToFront().catch(() => {});
    await step(task, page, silentMode ? '后台静默核对 Facebook 登录状态' : '打开可见浏览器，检查 Facebook 登录状态');
    let atHome = false;
    try { atHome = officialFacebookURL(page.url()); } catch (error) {
      checkCanceled(task);
      if (isTargetClosedError(error) && await rebuildPage()) atHome = officialFacebookURL(page.url());
      else throw wrapClosedError(error, 'loginOne');
    }
    if (!atHome) {
      await step(task, page, '回到 Facebook 首页，核对登录状态');
      try {
        await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
      } catch (error) {
        checkCanceled(task);
        if (isTargetClosedError(error) && await rebuildPage()) {
          await step(task, page, '登录页面已重建，回到 Facebook 首页再核对');
          if (!officialFacebookURL(page.url())) {
            await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
          }
        } else throw wrapClosedError(error, 'loginOne.goto');
      }
    }
    // If login verification stays "unknown" for ~30s on a non-home page,
    // go home once and check again instead of waiting out the whole loop.
    // A login/OTP/checkpoint form that is already open is never reloaded.
    let unknownStreak = 0, homedOnce = false;
    // V8.1.7: 统一的已关闭对象守卫 —— inspectLogin 本身先守卫,
    // 这里再兜一层: 页面在核查中被关闭时重建一次再核查, 重建失
    // 败则抛 BrowserClosedError, 绝不对已关闭对象继续 locator 操作。
    const dismissLoginInterstitials = async () => {
      try {
        if (!page || isPageClosed(page) || !officialFacebookURL(page.url())) return false;
        // V8.1.57: 绝不点击“拒绝可选 Cookie”或“暂不/跳过”（在“信任此设备/保存登录信息”弹窗里点暂不或拒绝 Cookie
        // 容易导致设备信任 Cookie 丢失并被踢回登录页）；只点正向允许 Cookie 与信任设备按钮。
        const safeTrustRe = /^(?:Allow all cookies|允许所有 Cookie|允許所有 Cookie|Trust this device|信任此设备|信任此裝置|Always confirm it's me|Save browser|保存浏览器|儲存瀏覽器|Trust|信任)$/i;
        const btn = await visibleRole(page, 'button', safeTrustRe);
        if (btn) {
          await btn.click({timeout: 3000}).catch(() => {});
          await sleep(800);
          return true;
        }
      } catch {}
      return false;
    };
    const guardedInspect = async () => {
      let state;
      try {
        state = await inspectLogin(page, context, a.fbid || '');
      } catch (error) {
        checkCanceled(task);
        if ((error instanceof BrowserClosedError || isTargetClosedError(error)) && await rebuildPage()) {
          state = await inspectLogin(page, context, a.fbid || '');
        } else throw wrapClosedError(error, 'loginOne.guardedInspect');
      }
      if (state.state === 'unknown') {
        if (unknownStreak === 3 || unknownStreak === 15) {
          if (await dismissLoginInterstitials()) {
            try { state = await inspectLogin(page, context, a.fbid || ''); } catch {}
          }
        }
        if (state.state === 'unknown' && ++unknownStreak >= 40 && !homedOnce && loginHomeNeeded(page.url())) {
          homedOnce = true; unknownStreak = 0;
          try {
            await step(task, page, '登录状态长时间未确认，自动回首页再核对');
            await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
            return await inspectLogin(page, context, a.fbid || '');
          } catch (error) {
            if ((error instanceof BrowserClosedError || isTargetClosedError(error)) && await rebuildPage()) {
              try { return await inspectLogin(page, context, a.fbid || ''); } catch { return state; }
            }
            return state;
          }
        }
      } else unknownStreak = 0;
      return state;
    };
    // An existing official login/OTP form must not be reloaded here.
    const result = await loginSequence({credentials, username: a.email || credentials.username || '', clock, wait: sleep,
      canceled: () => stopped || task.cancelRequested,
      inspect: guardedInspect,
      progress: async (kind, message) => {
        if (kind === 'unknown') await step(task, page, message || '正在等待 Facebook 登录页面确认');
        if (kind === 'waiting_human') await step(task, page, message || 'Facebook 需要你处理验证，窗口已保留，处理完后自动继续');
      },
      submitPassword: async (username, password, view) => {
        ensureOfficial(page);
        // V8.1.57: 全新隔离目录首次打开 Facebook 登录页时，等待页面 load 及初始 datr Cookie / 表单脚本就绪后再填密提交，
        // 避免在 lsd / encpass / datr 尚未初始化前过早点击登录导致密码正确也被踢回空登录页。
        if (typeof page.waitForLoadState === 'function') {
          try { await page.waitForLoadState('load', {timeout: 3500}); } catch {}
        }
        if (typeof context?.cookies === 'function') {
          for (let w = 0; w < 5; w++) {
            try {
              const ck = await context.cookies('https://www.facebook.com/');
              if (ck.some(c => c.name === 'datr' || c.name === 'fr')) break;
            } catch { break; }
            await sleep(250);
          }
        }
        if (view.usernameField) {
          await step(task, page, '正在填写登录账号');
          await clearField(page, view.usernameField);
          await fill(page, view.usernameField, username, '填写登录账号');
        }
        if (!view.passwordField) return false;
        ensureOfficial(page);
        await step(task, page, '正在填写已加密保存的密码');
        await clearField(page, view.passwordField);
        await fill(page, view.passwordField, password, '填写密码（内容隐藏）');
        await step(task, page, '点击登录，等待 Facebook 响应');
        if (await clickLoginAction(page, ['button[name="login"]', 'input[name="login"]'], SELECTORS.loginNames, '点击登录')) return true;
        return clickLoginAction(page, ['button[type="submit"]', 'input[type="submit"]'], SELECTORS.loginNames, '点击登录');
      },
      submitOtp: async (code, view) => {
        ensureOfficial(page); await step(task, page, '填写验证器六位验证码');
        if (view.otpBoxes) {
          // Six single-digit boxes: one digit per box, left to right.
          const boxes = await visibleBoxes(page);
          if (!boxes.length) return false;
          for (const box of boxes) await clearField(page, box);
          for (let i = 0; i < Math.min(code.length, boxes.length); i++) await fill(page, boxes[i], code[i], '填写验证码（内容隐藏）');
        } else {
          // Clear first so a retry never appends to a stale code.
          await clearField(page, view.field);
          await fill(page, view.field, code, '填写验证码（内容隐藏）');
        }
        await step(task, page, '点击继续进行验证');
        return clickLoginAction(page, ['button#checkpointSubmitButton', 'button[name="submit[Continue]"]', 'button[type="submit"]'], SELECTORS.confirmNames, '点击继续');
      },
    });
    await step(task, page, result.verified ? '登录验证完成' : '登录需要你处理 Facebook 的提示');
    if (result.verified && !silentMode && state().settings.showBrowserWindow !== false) {
      // An already-logged-in account used to finish here with no visible
      // action at all. Bring the window forward and say so explicitly.
      await page.bringToFront().catch(() => {});
      await showVisualStep(page, result.identityMatched ? '已登录：账号 ID 已核对' : '已登录：会话有效，无需重新输入密码', state().settings);
    }
    updateAccount(id, result);
    if (preserveDraft && result.verified && typeof page.close === 'function') { await page.close().catch(() => {}); unregisterPage(page); }
    return result;
  }

  // Write one record's collected metrics, shared by the account-browser
  // path. Never writes a missing field as 0.
  function saveCollected(id, original, metrics, extra = {}) {
    const complete = ['likes', 'comments', 'shares'].every(k => metrics[k] != null), captured = stamp();
    // V8.1.94: 观看量物理底线校验（绝不允许写入观看量 < 点赞数的失真数字；同时自动清理历史遗留的失真观看量）
    const rawViewsVal = metrics.views != null && Number.isFinite(Number(metrics.views)) ? Math.trunc(Number(metrics.views)) : null;
    const viewsVal = sanitizePlausibleViews(rawViewsVal, {likes: metrics.likes, shares: metrics.shares});
    const result = {recordId: id, status: complete ? 'succeeded' : 'partial', likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, views: viewsVal, captured, message: complete ? '三项互动已更新' : '已更新可读取的数据，未显示的字段保留未知', source: extra.source || 'Facebook 可见页面'};
    let written = false;
    store.update('采集互动数据', s => { const row = s.records.find(r => r.id === id && r.link === original.link); if (!row) return;
      if (row.captured && !row.history?.length) row.history = [{time: row.captured, likes: row.likes ?? null, comments: row.comments ?? null, shares: row.shares ?? null, views: row.views ?? null, source: row.source || '原记录'}];
      const existingPlausibleViews = sanitizePlausibleViews(row.views, {likes: metrics.likes, shares: metrics.shares});
      const finalRowViews = viewsVal != null ? viewsVal : existingPlausibleViews;
      const snapshot = {time: captured, likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, views: finalRowViews, source: extra.source || 'Facebook 可见页面', approximate: metrics.approximate, evidence: metrics.evidence, matchMethod: extra.matchMethod};
      row.history = [...(row.history || []), snapshot];
      Object.assign(row, {likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, ...(viewsVal != null ? {views: viewsVal} : (row.views != null && existingPlausibleViews == null ? {views: null} : {})), captured, source: snapshot.source, metricApproximate: metrics.approximate, collectionMessage: result.message, collectStatus: result.status});
      if (extra.thumbMedia) row.thumbMedia = extra.thumbMedia;
      if (extra.auto && s.settings) s.settings.autoCollectLastCompletedAt = captured;
      written = true;
    });
    if (!written) throw new UserActionError('记录已被修改或删除，未将旧链接数据写入新的记录。', 'failed');
    return {result, complete};
  }

  // V8.1.12 B 路：账号浏览器是唯一的采集路径（匿名 fetch 与 Python
  // 子进程已删除）。ensure/collect 不再嵌在 collectRecords 里，单条
  // 测试（collect:test-single）复用同一套单条逻辑，只是不写库。
  function createCollectSession() { return {browser: null, loginFailed: false}; }

  // V8.1.12 B 路根因修复（任务 task_45f6811b，13:56:43–45，5 条记录
  // 在 page.goto 以 elapsedMs 1 连续失败）：
  // collectRecords 曾把第一次打开的 {context, page} 缓存在局部变量
  // 里，后续记录直接复用、从不校验；窗口一旦在两条记录之间被关掉
  // （用户关窗 / 其他任务收尾），每条记录都在 goto 第一毫秒失败，
  // 界面只剩“账号浏览器已关闭，请重新打开账号窗口”。
  // 现在每次复用前都校验 context/page 是否还活着：context 活着但
  // 页死了就只换一页；context 死了就删掉过期登记、按 lazy login
  // 逻辑重新打开并自动登录；只有登录失败 / 反复打不开时才提示人工。
  async function ensureCollectBrowser(task, a, session) {
    if (session.browser) {
      const cached = session.browser;
      const contextAlive = !isContextClosed(cached.context);
      const pageAlive = contextAlive && !isPageClosed(cached.page);
      if (contextAlive && pageAlive) return cached;
      if (contextAlive) {
        try {
          const fresh = await getPage(cached.context, {fresh: hasDraft(a.id), taskId: task.id, jobId: task.jobId, accountId: a.id, kind: 'collect', silent: task?.collectOptions?.silent === true});
          session.browser = {...cached, page: fresh};
          return session.browser;
        } catch { /* 页换不出来，掉到下面整体重开 */ }
      }
      session.browser = null;
      try { if (contexts.get(a.id) && isContextClosed(contexts.get(a.id))) { contexts.delete(a.id); purgeRegistryForAccount(a.id); } } catch {}
      logger?.info('采集浏览器会话已关闭，重新打开账号浏览器', JSON.stringify({taskId: task.id, accountId: a.id, sourceFile: 'src/main/browser.cjs', sourceFunction: 'ensureCollectBrowser'}));
    }
    let verifiedPersonalAccount = false;
    if (state().settings.autoLoginOnTask !== false) {
      change(task, {message: '正在核对采集账号登录状态'});
      const result = await loginOne(task, a.id);
      if (!result.verified) {
        session.loginFailed = true;
        throw new AbortCollect(result.message || '请先验证采集账号');
      }
      verifiedPersonalAccount = true;
    }
    // contextFor/getPage 在已关闭的 context 上可能直接抛已关闭错误：
    // 删掉过期登记后重建一次；重建仍失败就如实抛给调用方。
    // V8.1.82: 静默开关严格隔离：静默采集仅对 collect 生效，静默改帖仅对 edit-post 生效，发帖始终沿用原有显示设置
    const silentMode = task?.type === 'collect'
      ? (task?.collectOptions?.silent === true)
      : (task?.type === 'edit-post' ? (task?.editSilent === true) : false);
    let context, page;
    try {
      context = await contextFor(a.id, {allowDraft: true, headlessOverride: silentMode ? true : null});
      page = await getPage(context, {fresh: hasDraft(a.id), taskId: task.id, jobId: task.jobId, accountId: a.id, kind: 'collect', silent: silentMode});
    } catch (e) {
      if (e instanceof BrowserClosedError || isTargetClosedError(e)) {
        try { contexts.delete(a.id); purgeRegistryForAccount(a.id); } catch {}
        context = await contextFor(a.id, {allowDraft: true, headlessOverride: silentMode ? true : null});
        page = await getPage(context, {fresh: hasDraft(a.id), taskId: task.id, jobId: task.jobId, accountId: a.id, kind: 'collect', silent: silentMode});
      } else throw e;
    }
    session.browser = {context, page, verifiedPersonalAccount};
    // V8.1.6: 记下采集实际用了哪个账号的独占浏览器，任务结束后
    // maybeCloseCollectBrowser 用它关浏览器。
    task.collectBrowserAccountId = a.id;
    return session.browser;
  }

  // 单条采集的一次尝试。dryRun=true 时只读不写：不调 saveCollected，
  // 不写记录的 collectionMessage/collectStatus，不缓存缩略图。
  // 已关闭错误（BrowserClosedError / Target closed）直接抛给外层
  // collectViaBrowser，由它重开浏览器重试一次；failClosed=true
  // （最后一次重试）时才转为失败结果。
  async function collectViaBrowserAttempt(task, a, session, id, original, {dryRun = false, failClosed = false} = {}) {
    // V8.1.12 B 路：ensureBrowser 在 try 块内 —— 打开/重开浏览器时抛
    // 已关闭错误也走同一条失败收口（最后一次重试记单条失败、任务
    // 继续下一条），而不是抛穿整个任务。
    let context, page, verifiedPersonalAccount;
    const readStarted = Date.now();
    let result, phase = 'navigation', scan = null, selection = null, metrics = null, scanAttempts = 0, authState = '', navigationStatus = null, scanError = '';
    const testBase = () => ({url: original.link, finalUrl: pageUrlOf(page), likes: null, comments: null, shares: null, postTime: '', post_time: '', timeSource: '未取到', time_source: '未取到', source: '', kind: guessType(original.link), matchedId: false, matched_id: false, status: 'failed', error: '', capturedAt: '', accountId: a.id, module: 'browser/collect', diagnostics: {module: 'browser/collect', httpStatus: navigationStatus, contentType: null, requestedUrl: original.link, finalUrl: pageUrlOf(page), redirected: !!pageUrlOf(page) && pageUrlOf(page) !== original.link, durationMs: Date.now() - readStarted}});
    try {
      ({context, page, verifiedPersonalAccount} = await ensureCollectBrowser(task, a, session));
      await step(task, page, `打开帖文并读取互动数据 ${task.completed + 1}/${task.total}`);
      const response = await page.goto(original.link, {waitUntil: 'domcontentloaded', timeout: 45000});
      navigationStatus = response?.status?.() ?? null;
      phase = 'login-check';
      checkCanceled(task); await sleep(1200);
      let authenticated = await inspectLogin(page, context, verifiedPersonalAccount ? '' : (a.fbid || ''));
      for (let n = 0; authenticated.state === 'unknown' && n < 3; n++) {
        checkCanceled(task); await sleep(900); authenticated = await inspectLogin(page, context, verifiedPersonalAccount ? '' : (a.fbid || ''));
      }
      authState = authenticated.state;
      logger?.info('互动采集页面状态', JSON.stringify({taskId: task.id, recordId: id, accountId: a.id, requested: diagnosticRoute(original.link), final: diagnosticRoute(page.url()), httpStatus: navigationStatus, loginState: authState}));
      if (authenticated.state !== 'authenticated') {
        const message = authenticated.message || '账号会话尚未通过验证，请先在账号管理中登录验证。';
        if (dryRun) return {...testBase(), status: 'failed', error: message, loginState: authState};
        updateAccount(a.id, {status: 'needs_user', message, verified: false});
        store.update('采集等待登录', s => { const row = s.records.find(r => r.id === id && r.link === original.link); if (row) { row.collectionMessage = message; row.collectStatus = 'needs_user'; } });
        logger?.error('互动采集等待登录', JSON.stringify({taskId: task.id, recordId: id, accountId: a.id, phase, loginState: authState, requested: diagnosticRoute(original.link), final: diagnosticRoute(page.url()), message}));
        throw new AbortCollect(message);
      }
      phase = 'article-match';
      await dismissFacebookObstructions(page, { logger, sleep }).catch(() => {});
      let thumbnail = '', lastError = null, usedHtmlFallback = false;
      // V8.1.76: Facebook Reels（/reel/<id>）与部分视频详情页不渲染 [role="article"] DOM，
      // 导致 articleScan 拿到 articleCount=0 并直接失败。这里复用已登录账号浏览器页面内的
      // extractPartialMetrics 做安全回退：先严格核对 finalUrl 与目标帖文 ID 一致，再只采信
      // matchedId===true 或「无 DOM 帖文且单候选无冲突 ID」的解析结果，绝不写入推荐帖文数字。
      const tryInPageHtmlFallback = async () => {
        const finalUrl = pageUrlOf(page);
        if (!officialFacebookURL(finalUrl)) return null;
        const reqId = postIdentity(original.link);
        const finId = postIdentity(finalUrl);
        let resolvedLink = original.link;
        if (reqId) {
          if (!finId || !samePost(original.link, finalUrl)) return null;
        } else {
          try {
            const u = new URL(original.link);
            if (!(u.hostname === 'fb.watch' || /\/share\//.test(u.pathname)) || !finId) return null;
            resolvedLink = finalUrl;
          } catch { return null; }
        }
        const html = await page.content();
        const extra = extractPartialMetrics(html, resolvedLink);
        const hasAny = ['likes', 'comments', 'shares', 'views'].some(k => extra[k] != null);
        if (!hasAny) return null;
        const isReelOrVideo = finId.type === 'video' || /\/(?:reel|reels|videos)\//i.test(finalUrl);
        const noDomArticles = !(scan?.articles?.length) && !scan?.hasFeed;
        const trusted = extra.matchedId === true
          || (isReelOrVideo && noDomArticles && extra.unambiguous === true && !extra.conflictingId);
        if (!trusted) return null;
        let viewsVal = sanitizePlausibleViews(extra.views, {likes: extra.likes, shares: extra.shares});
        if (viewsVal == null && isReelOrVideo) {
          viewsVal = sanitizePlausibleViews(await readReelViewsFromDom(page, {minViews: extra.likes || 0}), {likes: extra.likes, shares: extra.shares});
        }
        return {
          selection: {link: resolvedLink, matchMethod: (isReelOrVideo ? 'reel-page-html:' : 'page-html:') + (extra.source || 'json')},
          metrics: {
            likes: extra.likes ?? null,
            comments: extra.comments ?? null,
            shares: extra.shares ?? null,
            views: viewsVal,
            approximate: {},
            evidence: {htmlSource: [extra.source || 'page-html']},
            conflicts: [],
          },
          extra,
        };
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        checkCanceled(task); if (attempt) await sleep(1000); scanAttempts++;
        try {
          scan = await page.evaluate(articleScan);
          selection = chooseArticle(original.link, page.url(), scan);
          metrics = extractMetrics(selection.article.labels);
          thumbnail = selectThumbnail(selection.article, scan, selection.link);
          if (!['likes', 'comments', 'shares'].some(k => metrics[k] != null) && !thumbnail) throw new Error('已匹配目标帖文，但没有可可靠读取的互动数或图片。');
          lastError = null; break;
        } catch (e) {
          if (e instanceof TaskCanceled) throw e;
          lastError = e; scanError = (logger?.clean || redact)(e?.stack || e?.message || String(e)).slice(0, 3500);
          const {articles: ignored, ...overview} = collectionScanSummary(original.link, pageUrlOf(page), scan || {});
          logger?.info('互动采集扫描诊断', JSON.stringify({taskId: task.id, recordId: id, attempt: scanAttempts, reason: (logger?.clean || redact)(e.message || String(e)).slice(0, 350), ...overview}));
          if (/其他帖文|官方 HTTPS|多个帖文区域/.test(e.message || '')) break;
          // Reels 页面本身没有 [role="article"]：第 2 次扫描起即可尝试页面 JSON 解析，三项齐全立即结束等待。
          if (attempt >= 1 && !(scan?.articles?.length) && guessType(pageUrlOf(page) || original.link) === 'REELS') {
            try {
              const fb = await tryInPageHtmlFallback();
              if (fb && ['likes', 'comments', 'shares'].every(k => fb.metrics[k] != null)) {
                selection = fb.selection; metrics = fb.metrics; lastError = null; usedHtmlFallback = true;
                logger?.info('互动采集页面解析回退成功', JSON.stringify({taskId: task.id, recordId: id, scanAttempts, matchMethod: selection.matchMethod, likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, matchedId: !!fb.extra.matchedId, source: fb.extra.source || '', candidateCount: fb.extra.candidateCount || 0}));
                break;
              }
            } catch {}
          }
        }
      }
      if (lastError && !/其他帖文|官方 HTTPS|多个帖文区域/.test(lastError.message || '')) {
        try {
          const fb = await tryInPageHtmlFallback();
          if (fb) {
            selection = fb.selection; metrics = fb.metrics; lastError = null; usedHtmlFallback = true;
            logger?.info('互动采集页面解析回退成功', JSON.stringify({taskId: task.id, recordId: id, scanAttempts, matchMethod: selection.matchMethod, likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, matchedId: !!fb.extra.matchedId, source: fb.extra.source || '', candidateCount: fb.extra.candidateCount || 0}));
          }
        } catch (e) {
          logger?.info('互动采集页面解析回退失败', JSON.stringify({taskId: task.id, recordId: id, error: (logger?.clean || redact)(e?.message || String(e)).slice(0, 200)}));
        }
      }
      if (lastError) throw new UserActionError(lastError.message || '帖文数据识别失败。', 'failed');
      // The DOM labels on group post pages often miss reaction/share
      // counts (all 12 browser reads in the 21:29 run had likes/shares
      // null). The page is already loaded and authenticated, so parse
      // its own HTML with the in-page parser and fill in whatever
      // the DOM missed — never overwriting a value the DOM did read.
      // V8.1.12: 这是账号浏览器内的页面解析，不是匿名采集，保留。
      if (!usedHtmlFallback && ['likes', 'comments', 'shares', 'views'].some(k => metrics[k] == null)) {
        try {
          const targetLink = selection?.link || original.link;
          const curUrl = pageUrlOf(page);
          if (samePost(targetLink, curUrl)) {
            const html = await page.content();
            const extra = extractPartialMetrics(html, targetLink);
            // V8.1.91: 严格校验页面 HTML 解析命中当前目标帖文 ID（或无冲突单候选），绝不把推荐帖/信息流其他帖文的数据合并错写到本帖！
            const htmlTrusted = extra.matchedId === true || (extra.unambiguous === true && !extra.conflictingId);
            if (htmlTrusted) {
              const merged = {};
              for (const k of ['likes', 'comments', 'shares', 'views']) if (metrics[k] == null && extra[k] != null) merged[k] = extra[k];
              if (Object.keys(merged).length) {
                metrics = {...metrics, ...merged};
                logger?.info('互动采集页面解析补采', JSON.stringify({taskId: task.id, recordId: id, merged, matchedId: extra.matchedId || '', source: extra.source || ''}));
              }
            }
          }
        } catch (e) {
          logger?.info('互动采集页面解析补采失败', JSON.stringify({taskId: task.id, recordId: id, error: (logger?.clean || redact)(e?.message || String(e)).slice(0, 200)}));
        }
      }
      // V8.1.89 / V8.1.91 / V8.1.94: 先剔除不合理的观看量（< 点赞数），仅当当前页 URL 仍与目标帖文一致时，补扫可见 DOM 观看量
      if (metrics && metrics.views != null) {
        const cleanViews = sanitizePlausibleViews(metrics.views, {likes: metrics.likes, shares: metrics.shares});
        if (cleanViews !== metrics.views) metrics = {...metrics, views: cleanViews};
      }
      if (metrics && metrics.views == null && samePost(original.link, pageUrlOf(page)) && /\/(?:reel|reels|videos?)\/|\/watch\b|[?&]v=\d/i.test(`${original.link || ''} ${pageUrlOf(page) || ''}`)) {
        const domViews = sanitizePlausibleViews(await readReelViewsFromDom(page, {minViews: metrics.likes || 0}), {likes: metrics.likes, shares: metrics.shares});
        if (domViews != null) {
          metrics = {...metrics, views: domViews};
          logger?.info('互动采集 DOM 补采观看量', JSON.stringify({taskId: task.id, recordId: id, views: domViews}));
        }
      }
      logger?.info('互动采集匹配结果', JSON.stringify({taskId: task.id, recordId: id, scanAttempts, matchMethod: selection.matchMethod, likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, views: metrics.views ?? null, conflicts: metrics.conflicts, thumbnailFound: !!thumbnail}));
      const complete = ['likes', 'comments', 'shares'].every(k => metrics[k] != null);
      if (dryRun) {
        // 发布时间：账号浏览器 DOM 扫描没有可靠的发布时间提取，
        // 返回空（未取到），不编造。
        return {...testBase(), likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, views: metrics.views ?? null, source: '账号浏览器采集', status: complete ? 'ok' : 'partial', matchedId: true, matched_id: true, matchMethod: selection.matchMethod, approximate: metrics.approximate, evidence: metrics.evidence, capturedAt: stamp(), error: complete ? '' : '三项互动未全部读到，已返回可读取的数据；缺失字段保留未知，未写成 0。'};
      }
      phase = 'thumbnail-cache'; let thumbMedia = '';
      if (thumbnail) { try { const saved = await media.saveRemoteThumbnail(thumbnail); thumbMedia = typeof saved === 'string' ? saved : saved?.mediaId || saved?.id || ''; } catch (e) { logger?.error('互动采集缩略图保存失败', JSON.stringify({taskId: task.id, recordId: id, phase, error: (logger?.clean || redact)(e?.stack || e?.message || String(e)).slice(0, 2500)})); } }
      phase = 'save-record';
      checkCanceled(task);
      return saveCollected(id, original, metrics, {source: 'Facebook 可见页面', matchMethod: selection.matchMethod, approximate: metrics.approximate, evidence: metrics.evidence, thumbMedia, auto: Boolean(task?.collectOptions?.auto)}).result;
    } catch (err) {
      if (err instanceof TaskCanceled || err instanceof AbortCollect) throw err;
      const closed = err instanceof BrowserClosedError || isTargetClosedError(err);
      if (closed) {
        // 会话已死：丢掉缓存，外层重开后重试一次；最后一次重试
        // 仍死时才记失败（保留旧数据、不写 0），不把整个任务拖垮。
        session.browser = null;
        if (!failClosed) throw err;
      }
      const errorId = 'error_' + crypto.randomUUID();
      // V8.1.12 B 路修正：currentUrl 必须是真实 URL 字符串。旧代码
      // 在 logErrorDetailed 里直接传 overview.final，而它是
      // diagnosticRoute() 返回的对象，日志里写成了 "[object Object]"。
      // 这里一律用 pageUrlOf(page)（已关闭的页返回 ''，不抛错）。
      const currentUrl = pageUrlOf(page);
      const shot = authState === 'authenticated' ? await saveDiagnosticScreenshot(page, dataDir, 'collect-failed').catch(() => '') : '';
      const reason = (logger?.clean || redact)(err?.stack || err?.message || String(err)).slice(0, 3500);
      const {articles: articleDetails, ...overview} = collectionScanSummary(original.link, currentUrl, scan || {});
      const detail = {errorId, taskId: task.id, recordId: id, accountId: a.id, phase, elapsedMs: Date.now() - readStarted, httpStatus: navigationStatus, loginState: authState, scanAttempts, matchMethod: selection?.matchMethod || '', metricConflicts: metrics?.conflicts || [], screenshot: shot || 'not-saved', ...overview, error: reason.slice(0, 2200), scanError: scanError.slice(0, 2200)};
      // V8.1.4: structured error record when the real logger is present
      // (fields the task lists: error id, task, phase, account, page,
      // group, current page, link type, browser state, expected/actual,
      // source file, stack, screenshot, whether the metrics were written).
      // Test doubles without logErrorDetailed keep the old JSON line.
      if (logger?.logErrorDetailed) logger.logErrorDetailed({event:'互动采集失败',errorId,taskId:task.id,phase,accountId:a.id,pageId:original.page||null,groupId:original.target&&original.target!=='@page'?original.target:null,currentUrl:currentUrl||null,linkType:'post',browserState:authState||null,expected:'三项互动可读并写入记录',actual:reason.slice(0,1200),sourceFile:'src/main/browser.cjs',stack:reason,screenshot:shot||null,writtenToDb:false,message:detail.error||reason.slice(0,300)});
      else logger?.error('互动采集失败 ' + errorId, JSON.stringify(detail));
      for (const article of articleDetails) logger?.info('互动采集候选结构', JSON.stringify({errorId, recordId: id, ...article}));
      if (dryRun) return {...testBase(), status: 'failed', error: safeError(err) + '（' + errorId + '）', errorId, errorDetail: JSON.stringify(detail), loginState: authState, diagnostics: {...testBase().diagnostics, finalUrl: currentUrl}};
      const failedResult = {recordId: id, status: 'failed', message: safeError(err) + '（' + errorId + '）', errorId, errorDetail: JSON.stringify(detail), at: stamp()};
      store.update('采集未完成', s => { const row = s.records.find(r => r.id === id && r.link === original.link); if (row) { row.collectionMessage = failedResult.message; row.collectStatus = 'failed'; } });
      return failedResult;
    }
  }

  // 已关闭会话重试一次：第一次尝试抛已关闭错误时丢掉缓存、重开
  // 浏览器再读一次；第二次仍打不开才记失败（保留旧数据），任务
  // 继续下一条，绝不把一条记录的浏览器问题升级成整个任务失败。
  async function collectViaBrowser(task, a, session, id, original, opts = {}) {
    const dryRun = !!opts.dryRun;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await collectViaBrowserAttempt(task, a, session, id, original, {dryRun, failClosed: attempt === 1});
      } catch (err) {
        if (err instanceof TaskCanceled || err instanceof AbortCollect) throw err;
        if ((err instanceof BrowserClosedError || isTargetClosedError(err)) && attempt === 0) {
          logger?.info('采集时浏览器会话已关闭，重新打开后重试', JSON.stringify({taskId: task.id, recordId: id, accountId: a.id, sourceFile: 'src/main/browser.cjs', sourceFunction: 'collectViaBrowser'}));
          continue;
        }
        throw err;
      }
    }
    throw new BrowserClosedError('collect-retry');
  }

  // 单条采集测试（collect:test-single）：复用 collectViaBrowser 的
  // 单条逻辑，dryRun 只读不写库。账号必选；链接先过 validatePostUrl。
  async function collectSingleViaAccount(accountId, url) {
    const startedAt = Date.now();
    const fail = (error, checkedUrl = '') => ({url: String(url || ''), finalUrl: '', likes: null, comments: null, shares: null, postTime: '', post_time: '', timeSource: '未取到', time_source: '未取到', source: '', kind: '', matchedId: false, matched_id: false, status: 'failed', error, capturedAt: '', accountId: accountId || '', module: 'browser/collect', diagnostics: {module: 'browser/collect', httpStatus: null, contentType: null, requestedUrl: checkedUrl || String(url || ''), finalUrl: '', redirected: false, durationMs: Date.now() - startedAt}});
    const a = account(accountId);
    const checked = validatePostUrl(String(url || '').trim());
    if (!checked.ok) return fail(checked.error);
    // V8.1.33: 「发布记录与采集」仅采集专页发帖，不采集个人账号养号发帖
    try {
      const sNow = state();
      const nurtureJobs = Array.isArray(sNow?.nurture?.jobs) ? sNow.nurture.jobs : [];
      if (nurtureJobs.length) {
        const targetKey = (() => { try { return canonicalPostURL(checked.url); } catch { return checked.url; } })();
        const isNurtureLink = nurtureJobs.some(nj => nj?.link && (() => { try { return canonicalPostURL(nj.link) === targetKey; } catch { return String(nj.link).trim() === targetKey; } })());
        const isKnownPageRecord = (sNow.records || []).some(r => r?.link && isPagePublishRecord(r, sNow) && (() => { try { return canonicalPostURL(r.link) === targetKey; } catch { return String(r.link).trim() === targetKey; } })());
        if (isNurtureLink && !isKnownPageRecord) {
          return fail('该链接属于个人账号养号发帖；“发布记录与采集”仅采集专页发帖，不采集个人养号发帖。', checked.url);
        }
      }
    } catch {}
    const task = {id: 'collect-test-' + crypto.randomUUID(), taskId: '', type: 'collect-test', accountId: a.id, jobId: '', status: 'running', completed: 0, total: 1, results: [], steps: [], message: '正在测试单条采集', currentStep: '', cancelRequested: false};
    task.taskId = task.id;
    const session = createCollectSession();
    const original = {id: 'test-single', link: checked.url, page: '', target: '@page', published: '', likes: null, comments: null, shares: null};
    let res;
    try {
      res = await collectViaBrowser(task, a, session, 'test-single', original, {dryRun: true});
      if (res?.status === 'ok') scheduleDelayedAutoClose(a.id, {reason: 'collect-single-test', taskId: task.id});
      return res;
    } catch (err) {
      if (err instanceof TaskCanceled) throw err;
      if (err instanceof AbortCollect) return fail(err.message || task.message || '账号未通过验证，请先在账号管理中登录验证。', checked.url);
      return fail(safeError(err), checked.url);
    }
  }

  async function collectRecords(task, ids, options = {}) {
    const opts = {...(task.collectOptions || {}), ...(options || {})};
    const range = opts.range || 'all';
    const timezone = state().settings.timezone || 'Europe/Athens';
    const initialAcc = task.accountId ? account(task.accountId) : null;
    // V8.1.12 B 路：账号浏览器是唯一采集路径，账号必选。未选账号
    // 时任务进 needs_user 并明确提示，不静默跳过、不写 0、不动旧数据。
    if (!initialAcc) {
      change(task, {status: 'needs_user', message: '请先选择用于采集的 Facebook 账号。'});
      return;
    }
    let currentAccount = initialAcc;
    let session = createCollectSession();
    const failedAccountIds = new Set();
    const retriedRecords = new Set();
    const switchedHistory = [];
    let consecutiveFailures = 0;

    const isCollectorEligible = acc => Boolean(
      acc
      && !failedAccountIds.has(acc.id)
      && acc.cooldown !== true
      && !['account_restricted', 'disabled', 'banned', 'needs_user'].includes(String(acc.status || ''))
    );

    const pickNextBackupCollector = () => {
      if (opts.autoFailover === false) return null;
      const sNow = state();
      const all = Array.isArray(sNow.accounts) ? sNow.accounts : [];
      const byId = new Map(all.map(x => [x.id, x]));
      const sortVerifiedFirst = list => [...list].sort((x, y) => {
        const vx = x.status === 'verified' ? 0 : 1;
        const vy = y.status === 'verified' ? 0 : 1;
        return vx - vy;
      });
      // 优先级 1：用户本次同时勾选的其他采集账号
      const explicitPool = (Array.isArray(opts.fallbackAccountIds) ? opts.fallbackAccountIds : [])
        .map(fid => byId.get(String(fid || '').trim()))
        .filter(isCollectorEligible);
      if (explicitPool.length) return sortVerifiedFirst(explicitPool)[0];
      // 优先级 2：同一账号分组下的其他正常账号
      const curGroup = String(currentAccount?.group || '').trim();
      if (curGroup) {
        const sameGroupPool = all.filter(x => x.id !== currentAccount.id && String(x.group || '').trim() === curGroup && isCollectorEligible(x));
        if (sameGroupPool.length) return sortVerifiedFirst(sameGroupPool)[0];
      }
      // 优先级 3：工作区中其他已验证或正常可用账号
      const workspacePool = all.filter(x => x.id !== currentAccount.id && isCollectorEligible(x));
      if (workspacePool.length) return sortVerifiedFirst(workspacePool)[0];
      return null;
    };

    const switchToBackupCollector = async (reasonText = '账号登出或异常') => {
      const prev = currentAccount;
      failedAccountIds.add(prev.id);
      session = createCollectSession();
      if (!hasDraft(prev.id)) {
        try { await closeContextOnly(prev.id); } catch {}
      }
      const nextAcc = pickNextBackupCollector();
      if (!nextAcc) return null;
      currentAccount = nextAcc;
      consecutiveFailures = 0;
      task.accountId = nextAcc.id;
      task.collectBrowserAccountId = nextAcc.id;
      switchedHistory.push({from: prev.id, fromName: prev.name || prev.id, to: nextAcc.id, toName: nextAcc.name || nextAcc.id, reason: reasonText});
      logger?.info('互动采集账号异常自动切换', JSON.stringify({taskId: task.id, fromAccountId: prev.id, fromAccountName: prev.name || prev.id, toAccountId: nextAcc.id, toAccountName: nextAcc.name || nextAcc.id, reason: reasonText, sourceFile: 'src/main/browser.cjs', sourceFunction: 'collectRecords'}));
      change(task, {status: 'running', message: `采集账号「${prev.name || prev.id}」${reasonText}，已自动切换至「${nextAcc.name || nextAcc.id}」继续采集…`});
      return nextAcc;
    };

    let good = 0, partial = 0, failed = 0, skipped = 0, browserOk = 0;
    for (let idx = 0; idx < ids.length; idx++) {
      const id = ids[idx];
      checkCanceled(task);
      const curState = state();
      const original = curState.records.find(r => r.id === id);
      if (!original) {
        failed++; task.results.push({recordId: id, status: 'failed', message: '记录已删除，已跳过，未恢复旧数据。'});
        change(task, {completed: task.completed + 1}); continue;
      }
      if (!isPagePublishRecord(original, curState)) {
        skipped++; task.results.push({recordId: id, status: 'skipped', message: '个人账号养号发帖不纳入专页发布记录采集，已跳过。'});
        change(task, {completed: task.completed + 1}); continue;
      }
      if (!inCollectRange(original.published, range, timezone)) {
        skipped++; task.results.push({recordId: id, status: 'skipped', message: '不在所选采集时间范围内，已跳过。'});
        change(task, {completed: task.completed + 1}); continue;
      }
      change(task, {message: `正在更新 ${task.completed + 1} / ${task.total} 条帖文（${currentAccount.name || currentAccount.id}）`});
      let result;
      try {
        result = await collectViaBrowser(task, currentAccount, session, id, original);
        if (result.status === 'succeeded') { good++; browserOk++; consecutiveFailures = 0; }
        else if (result.status === 'partial') { partial++; browserOk++; consecutiveFailures = 0; }
        else {
          consecutiveFailures++;
          const msgStr = String(result.message || '');
          const looksAccountBroken = /账号受限|已被封禁|已被停用|登录|checkpoint|验证身份|浏览器已关闭|Target closed|无法打开|会话已关闭/i.test(msgStr);
          if ((looksAccountBroken || consecutiveFailures >= 3) && !retriedRecords.has(id)) {
            const switched = await switchToBackupCollector(looksAccountBroken ? '状态异常' : '连续采集失败');
            if (switched) {
              retriedRecords.add(id);
              idx--;
              continue;
            }
          }
          failed++;
        }
      } catch (e) {
        if (e instanceof AbortCollect) {
          const abortMsg = (e.message && e.message !== '采集已停止') ? e.message : (task.message || '账号登出或验证未通过');
          const switched = await switchToBackupCollector('登录已失效/需验证');
          if (switched) {
            store.update('切换备用采集账号重试', s => {
              const row = s.records.find(r => r.id === id && r.link === original.link);
              if (row && row.collectStatus === 'needs_user') { row.collectStatus = ''; row.collectionMessage = ''; }
            });
            idx--;
            continue;
          }
          change(task, {status: 'needs_user', message: abortMsg});
          return;
        }
        throw e;
      }
      task.results.push(result); change(task, {completed: task.completed + 1});
      if (task.completed < task.total) await sleep(500);
    }
    const switchNote = switchedHistory.length ? ` · 已自动切换账号 ${switchedHistory.length} 次` : '';
    change(task, {status: failed || partial ? good || partial ? 'partial' : 'failed' : 'succeeded', message: `更新结束：账号浏览器采集 ${browserOk} 条 · 三项完整 ${good} · 部分可读 ${partial} · 失败 ${failed}${skipped ? ` · 超出时间范围 ${skipped}` : ''}${switchNote}`});
  }

  function jobResources(id) {
    const s = state(), job = s.jobs.find(j => j.id === id);
    if (!job) throw new UserActionError('排帖任务不存在。', 'failed');
    const page = s.pages.find(p => p.id === job.page), group = s.groups.find(g => g.id === job.target);
    if (!page || (job.target !== '@page' && !group)) throw new UserActionError('排帖的专页或小组不存在。', 'failed');
    // One job may list several accounts: the first checked account posts
    // first, the rest are fallbacks. The primary account may have been
    // removed since scheduling; the first surviving candidate leads.
    const candidateIds = (Array.isArray(job.accounts) && job.accounts.length ? job.accounts : [job.account]).filter(Boolean);
    const candidates = candidateIds.map(cid => s.accounts.find(x => x.id === cid)).filter(Boolean);
    if (!candidates.length) throw new UserActionError('排帖的账号不存在。', 'failed');
    if (!candidates.some(a => s.bindings.some(b => b.page === page.id && b.account === a.id))) throw new UserActionError('该专页尚未绑定其中任何一个账号。', 'failed');
    if (group && !s.pools.some(p => p.page === page.id && p.group === group.id && p.enabled !== false)) throw new UserActionError('目标小组不在此专页启用的小组池中。', 'failed');
    // V8.1.63: 显式允许多次发布 / 重新启用的排帖 (allowRepeat===true) 只阻止本条任务自身重复登记；
    // 普通单次排帖仍保持严格去重保护。
    if (job.allowRepeat === true) {
      if (s.records.some(r => r.contentSnapshot?.jobId === job.id)) throw new UserActionError('此排帖任务已登记发布链接，已阻止重复提交。', 'failed');
    } else {
      // Any record for this position blocks a re-post, whoever posted it.
      if (s.records.some(r => r.page === job.page && r.post === job.post && r.target === job.target)) throw new UserActionError('此帖文已登记在该专页和目标位置发布，已阻止重复提交。', 'failed');
      // V8.1.24: 同一帖文同一发布位置只发一次（不论哪个专页身份）：小组只发一次；专页主页也只发一次（A 发了 B 就不能发）。
      if (s.records.some(r => r.post === job.post && r.target === job.target)) throw new UserActionError(job.target === '@page' ? '此帖文已由其他专页发过专页主页，每个帖文只能由一个专页发布，已阻止提交。' : '此帖文已由其他专页身份发到这个小组，为避免重复已阻止提交。', 'failed');
    }
    return {s, job, page, a: candidates[0], group, accounts: candidates};
  }
  function setJob(id, patch, label) { store.update(label || '发布任务状态', s => { const j = s.jobs.find(j => j.id === id); if (j) Object.assign(j, patch, {updated: stamp()}); }); }
  function jobWithGroupAliases(j, grp = null) {
    if (!j || j.target === '@page') return j;
    const g = grp || state().groups.find(x => x.id === j.target) || null;
    const aliases = groupKnownOwners(j, g).filter(x => x !== String(j.target || '').trim().toLowerCase());
    return aliases.length ? {...j, targetAliases: aliases} : j;
  }
  function persistGroupAlias(groupId, aliases) {
    if (!groupId || !Array.isArray(aliases) || !aliases.length) return;
    const slug = String(aliases[0] || '').trim().toLowerCase();
    if (!slug || slug === String(groupId).trim().toLowerCase()) return;
    const existing = state().groups.find(g => g.id === groupId);
    if (!existing || String(existing.slug || '').trim().toLowerCase() === slug) return;
    try {
      store.update('记录小组短链接别名', s => {
        const row = s.groups.find(g => g.id === groupId);
        if (row) row.slug = slug;
      });
    } catch {}
  }
  // V8.1.8: 人工等待 (发布前预览 / 发布后人工查看共用同一个 waiter)。
  // 超时自动继续, 提前完成走 service.finishManualWait / finishPreview
  // (jobs:finish-preview IPC, 见 /tmp/v818-laneB-notes.md)。
  const manualWaiter = createManualWaiter({sleep, clock});
  // V8.1.8: 写 job.phase (四阶段), 非法转移直接抛错, 不静默改状态。
  function setJobPhase(id, phase) {
    const live = state().jobs.find(j => j.id === id);
    if (!live) throw new UserActionError('排帖不存在。');
    if (!isLegalPhaseTransition(live.phase || '', phase)) throw new UserActionError('任务阶段流转非法: ' + String(live.phase || '(空)') + ' -> ' + phase + '。');
    if ((live.phase || '') === phase) return;
    setJob(id, {phase}, '任务阶段: ' + phase);
  }
  // V8.1.8: 合成图素材预检 (asset 阶段, 不需要浏览器)。必须在
  // resolveJobFile 之前跑: resolveJobFile 会在素材缺失时调
  // media.ensurePost, 而 bgId 已指定、合成图未生成时 ensurePost 可能
  // 用原图兜底 —— 本检查先拦住, 绝不悄悄用原图代替。compositeExists
  // 用 media.exists() (登记 + 文件在), compositeDecodable 读文件头
  // 12 字节判图片格式 (sniffImageMime)。
  // V8.1.10: 只对模式 ⑦ (local_composite) 验拼接图; 彩色背景模式
  // ④⑤ 不使用拼接图, 直接放行 (compositeChecked:false)。
  async function checkAssetPreflight(task, job) {
    const result = await runPreflightStages([
      {name: 'asset', run: async () => {
        if (job.publishMode === 'bg_text' || job.publishMode === 'bg_text_image') return {ok: true, detail: {compositeChecked: false, note: '彩色背景模式不使用拼接图'}};
        if (!job.bgId && !job.assetComposite) return {ok: true, detail: {compositeChecked: false}};
        let compositeExists = null, compositeDecodable = null;
        if (job.assetComposite) {
          try { compositeExists = typeof media.exists === 'function' ? media.exists(job.assetComposite) : null; } catch { compositeExists = false; }
          if (compositeExists) {
            try {
              const resolved = await media.pathFor(job.assetComposite);
              const file = typeof resolved === 'string' ? resolved : resolved?.path || '';
              const fd = fs.openSync(file, 'r');
              try { const buf = Buffer.alloc(12); const read = fs.readSync(fd, buf, 0, 12, 0); compositeDecodable = read >= 4 && sniffImageMime(buf.subarray(0, read)).startsWith('image/'); }
              finally { fs.closeSync(fd); }
            } catch { compositeDecodable = false; }
          }
        }
        const checked = validateCompositeAsset({bgId: job.bgId || '', assetComposite: job.assetComposite || '', compositeExists, compositeDecodable, publishMode: job.publishMode || ''});
        if (!checked.ok) return {ok: false, detail: checked.detail, error: checked.error};
        return {ok: true, detail: checked.detail};
      }},
    ], {logger, taskId: task.id, jobId: job.id});
    task.preflight = {...(task.preflight || {passed: true, stages: []}), stages: [...(task.preflight?.stages || []), ...result.stages], passed: result.passed, failedStage: result.failedStage};
    if (!result.passed) {
      const failed = result.stages.find(s => !s.ok);
      throw new UserActionError(`发布前检查未通过 (asset): ${failed?.error || '检查未通过'}; 未提交。`, 'failed');
    }
    return result;
  }
  async function verifyCandidateImageMatch(localFiles, candidate, imageChecks) {
    const locals = (Array.isArray(localFiles) ? localFiles : [localFiles]).filter(Boolean);
    const remotes = (Array.isArray(candidate?.images) && candidate.images.length ? candidate.images : [candidate?.image]).filter(Boolean);
    let lastProof = {matched: false};
    for (const localFile of locals.slice(0, 4)) {
      for (const remoteImg of remotes.slice(0, 4)) {
        const key = (candidate?.link || '') + '|' + remoteImg + '|' + path.basename(localFile);
        let proof = imageChecks?.get(key);
        if (!proof && (!imageChecks || imageChecks.size < 8)) {
          try { proof = await media.verifyPublishedImage(localFile, remoteImg); }
          catch (error) { proof = {matched: false, reason: 'image-read-error', errorClass: error?.name || 'Error', httpStatus: error?.status ?? null, errorCode: typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : ''}; }
          if (imageChecks) imageChecks.set(key, proof);
        }
        if (proof) lastProof = proof;
        if (pixelConfirms(proof)) return proof;
      }
    }
    return lastProof;
  }
  // V8.1.8: 发布后检查 (postcheck 阶段)。在链接确认成功后、关闭浏览
  // 器前执行: 打开刚发布的实际帖文详情, 检查发布身份、正文及图片
  // 是否完整、真实链接能否打开、是否存在等待小组审核的情况。图片比
  // 对复用现有像素匹配 (media.verifyPublishedImage + pixelConfirms),
  // 不新发明匹配算法。检查结果写入运行日志与 job 行
  // (postcheckDurationMs / postcheckPassed / postcheckError)。
  // 返回 {passed, durationMs, checks, pendingApproval, error}。
  async function readDetailFallbackCaption(page, { targetIdx = -1, preferColorBg = false } = {}) {
    if (!page || typeof page.evaluate !== 'function') return '';
    return await page.evaluate(({ targetIdx: idx, preferColorBg: colorBg }) => {
      const visible = n => {
        if (!n || typeof n.getBoundingClientRect !== 'function') return false;
        const r = n.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const isCommentNode = n => Boolean(n.closest('form,[contenteditable="true"],[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"],[aria-label*="Komentar" i],[data-testid*="comment" i]'));
      const roots = [...document.querySelectorAll('[role="article"],article')].filter(el => visible(el) && !el.parentElement?.closest('[role="article"],article'));
      const scope = (Number.isInteger(idx) && idx >= 0 && roots[idx])
        || roots[0]
        || document.querySelector('[role="main"]')
        || document.body;
      if (!scope) return '';
      const parts = [];
      const seen = new Set();
      const pushText = raw => {
        const t = String(raw || '').trim();
        if (!t || t.length < 3 || seen.has(t)) return;
        seen.add(t);
        parts.push(t);
      };
      // 优先收集彩色背景文字卡 / data-ad-preview / dir="auto" 可见块
      const selectors = colorBg
        ? '[style*="background-image"] [dir="auto"],[style*="background-image"],[style*="background-color"] [dir="auto"],[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"],div[dir="auto"],span[dir="auto"]'
        : '[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"],div[dir="auto"]';
      const collectFrom = rootEl => {
        if (!rootEl) return;
        for (const node of rootEl.querySelectorAll(selectors)) {
          if (!visible(node) || isCommentNode(node)) continue;
          const isBgCard = colorBg && Boolean(node.closest('[style*="background-image"],[style*="background-color"]'));
          if (node.closest('h1,h2,h3,h4,[role="toolbar"],nav')) continue;
          if (!isBgCard && node.closest('button,[role="button"]')) continue;
          const outerArt = node.closest('[role="article"],article');
          if (outerArt && outerArt !== rootEl && rootEl.matches && rootEl.matches('[role="article"],article')) continue;
          pushText(node.innerText || node.textContent || '');
          if (parts.length >= 24) break;
        }
      };
      collectFrom(scope);
      if (colorBg && parts.length < 4) {
        const mainEl = document.querySelector('[role="main"]');
        if (mainEl && mainEl !== scope) collectFrom(mainEl);
      }
      return parts.join('\n').slice(0, 8000);
    }, { targetIdx, preferColorBg }).catch(() => '');
  }

  async function runPostPublishCheck(task, {page, job, link, file, files = [], pageEntity, caption}) {
    const started = clock();
    // 待管理员审核的小组帖文（my_pending_content / pending_posts）已提交成功并按已发布处理，
    // 无需因尚未出现在公开详情页而降级为待核查。
    if (/\/(?:my_pending_content|pending_posts)(?:[\/?#]|$)/i.test(String(link || ''))) {
      const checks = [{name: 'pending-approval', ok: true, detail: '帖文已提交并进入小组待管理员审核列表，按已发布处理'}];
      const checkItems = [{name: 'pending-approval', expected: '帖文已提交到小组', actual: '待管理员批准（已发出）', ok: true}];
      const durationMs = clock() - started;
      const result = {passed: true, durationMs, checks, checkItems, pendingApproval: true, error: '', authorUnknown: false, articleIndex: -1, matchedVia: 'pending-approval', fallbackArticle: false, articleConfirmed: true};
      task.postcheck = result;
      setJob(job.id, {postcheckDurationMs: durationMs, postcheckPassed: true, postcheckError: ''}, '发布后检查结果（待审核已发布）');
      logger?.info('发布后检查完成', JSON.stringify({taskId: task.id, jobId: job.id, link, durationMs, passed: true, pendingApproval: true, checks, checkItems, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runPostPublishCheck'}));
      return result;
    }
    let linkOpened = false, authorOk = false, captionOk = false, imageStatus = 'skipped', pendingApproval = false, detail = null;
    let authorUnknown = false, articleIndex = -1, matchedVia = 'none', assessment = null, attempts = 0;
    const isImage = Boolean(file && String(job.assetMime || '').startsWith('image/'));
    if (isImage) imageStatus = 'unconfirmed';
    // V8.1.8: 像素核对门控只看去掉 promo 后的正文 (见 runTask 处同名变量)。
    const captionWithoutPromo = job.caption || '';
    // V8.1.10: 作者信息暂时没读到时重试重扫, 而不是直接判失败。
    // 只重试“页面打开了、扫描成功了, 但选中的文章里没有作者信息”
    // 的情况 (authorUnknown); 打开页面或扫描本身抛错时保持旧行为
    // (记一次异常后按现有结果判定), 避免 45 秒 goto 超时反复叠加。
    // 最多扫 3 次; 3 次都读不到作者才按 author-unreadable 进待核查。
    for (attempts = 1; attempts <= 3; attempts++) {
      try {
        await step(task, page, '发布后检查：正在打开刚发布的帖文详情…');
        await page.goto(link, {waitUntil: 'domcontentloaded', timeout: 45000});
        await sleep(1200);
        checkCanceled(task);
        ensureOfficial(page);
        if (await expandSeeMoreInPage(page)) await sleep(300);
        detail = await page.evaluate(articleScan);
        detail.currentURL = page.url();
        pendingApproval = Boolean(detail.pendingApproval);
        linkOpened = samePost(page.url(), link) || samePost(detail.canonical || '', link);
        // V8.1.10/V8.1.46: 按表头链接定位刚发的帖文, 再按作者匹配找文章;
        // 长文案被 Facebook 折叠时用 captionsMatchForPublished 核对。
        assessment = assessPostCheckAuthor(detail, link, pageEntity);
        authorOk = assessment.authorOk;
        authorUnknown = assessment.authorUnknown;
        articleIndex = assessment.articleIndex;
        matchedVia = assessment.matchedVia;
        const first = assessment.article;
        if (first) {
          if (comparableCaption(caption)) captionOk = captionsMatchForPublished(first.body || '', caption);
          // V8.1.97: 小组彩底图文（bg_text / bg_text_image）详情页常把彩底文案渲染在 styled 背景卡片或非标准节点内，
          // 若常规 articleScan 未完整读出正文，在已打开的真实详情页内补充读取主帖可见文本（严格排除评论区与表单），避免误报「待核查」。
          if (!captionOk && comparableCaption(caption) && linkOpened && typeof page.evaluate === 'function') {
            const isColorBgPost = job.publishMode === 'bg_text' || job.publishMode === 'bg_text_image' || Boolean(job.bgId);
            const fallbackBody = await readDetailFallbackCaption(page, { targetIdx: articleIndex, preferColorBg: isColorBgPost });
            if (fallbackBody && captionsMatchForPublished(fallbackBody, caption)) {
              captionOk = true;
            }
          }
          if (isImage) {
            const images = first.images || [];
            const localFiles = files.length ? files : (file ? [file] : []);
            const expectedImageCount = Math.max(1, localFiles.length, Array.isArray(job.assetMedias) ? job.assetMedias.length : 1);
            if (!images.length) imageStatus = 'missing';
            else {
              const candidates = mediaVerificationCandidates({scan: detail, job: jobWithGroupAliases(job), page: pageEntity, beforeLinks: [], expectedImageCount});
              if (candidates.length === 1 && typeof media.verifyPublishedImage === 'function') {
                const proof = await verifyCandidateImageMatch(localFiles, candidates[0]);
                imageStatus = pixelConfirms(proof) ? 'matched' : 'mismatch';
                logger?.info('发布后图片核对', JSON.stringify({taskId: task.id, jobId: job.id, link, expectedImageCount, ...pixelSummary(proof)}));
              } else if (candidates.length !== 1) imageStatus = 'unconfirmed';
            }
          }
        }
        // V8.1.24/V8.1.28/V8.1.46: Reels 与小组视频详情页常以视频播放器/剧场布局呈现，
        // 若常规 articleScan 未完整读出作者或正文，展开“更多/展开”后改用视频详情页核对。
        const isVideoPostCheck = job.publishMode === 'reels' || job.publishMode === 'video' || String(job.assetMime || '').startsWith('video/') || /\/(?:reels?|videos)\/\d+/i.test(String(link || ''));
        if ((authorUnknown || !authorOk || !captionOk) && isVideoPostCheck) {
          await expandReelCaptionIfTruncated(page);
          const reelEv = await inspectOpenedReelPage(page, pageEntity, caption, {isBrandNewId: true});
          if (reelEv.authorOk) {
            authorOk = true;
            authorUnknown = false;
            matchedVia = 'reel-page-author';
          }
          if (reelEv.captionOk) captionOk = true;
        }
      } catch (error) {
        if (error instanceof TaskCanceled) throw error;
        logger?.error('发布后检查异常', JSON.stringify({taskId: task.id, jobId: job.id, link, error: safeError(error).slice(0, 500)}));
        break;
      }
      if (!authorUnknown) break;
      if (attempts < 3) {
        logger?.info('发布后检查作者未读到，重新打开详情再核查', JSON.stringify({taskId: task.id, jobId: job.id, link, attempt: attempts, articleCount: assessment.articleCount, authorLinkCount: assessment.evidence.authorLinkCount, authorNameCount: assessment.evidence.authorNameCount, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runPostPublishCheck'}));
        checkCanceled(task);
      }
    }
    // V8.1.14: 若详情页已成功打开且上传图片像素严格匹配，但 Facebook 详情页首篇作者链接
    // 混入了群成员/评论链接导致误报 authorOk=false（如日志 17:39:15 案例），核对全页作者或沿用
    // 已通过的身份+像素严格匹配结论，避免把真正发成功的帖子打回待核查。
    if (linkOpened && imageStatus === 'matched' && !authorOk && !authorUnknown && Array.isArray(detail?.articles)) {
      const anyAuthorMatch = detail.articles.some(art => pageAuthorMatches({authorLinks: art?.authorLinks || [], authorNames: art?.authorNames || [], canonical: ''}, pageEntity));
      if (anyAuthorMatch || (job.link && samePost(job.link, link))) {
        authorOk = true;
      }
    }
    // V8.1.14: 用户明确要求小组“待管理员批准”的帖子也按已发布处理，不因待审核降级为待核查。
    const effectivePending = Boolean(pendingApproval) && !(job.target && job.target !== '@page');
    const decided = decidePostCheck({linkOpened, authorOk, captionOk, captionChecked: Boolean(comparableCaption(caption)), imageStatus, pendingApproval: effectivePending});
    // V8.1.10: decidePostCheck 在 browser-preflight.cjs (B 路), 这里
    // 不改它; 作者信息读不到时在这里把它的 "作者不是目标专页"
    // 改写为 author-unreadable, 否则人工核对会被误导成“发错了身份”。
    // 两种情况都不重发 (已提交且链接已保存); 只有文案不同。
    let checks = decided.checks, error = decided.error;
    if (authorUnknown) {
      const retryText = '详情页未读到作者信息（已重试 ' + attempts + ' 次），无法确认发布身份';
      checks = decided.checks.map(c => c.name === 'author' ? {...c, ok: false, detail: retryText} : c);
      error = '发布后检查未通过 (author-unreadable): ' + retryText + '。已发布成功，不会重发，请人工核对。';
    }
    const durationMs = clock() - started;
    // V8.1.11: 逐项清单 (检查项、期望、实际、通过/失败, 见
    // buildPostPublishCheckItems), 随结果一起记日志与任务对象。
    const checkItems = buildPostPublishCheckItems({linkOpened, authorOk, authorUnknown, captionOk, captionChecked: Boolean(comparableCaption(caption)), imageStatus, pendingApproval});
    const result = {passed: decided.passed, durationMs, checks, checkItems, pendingApproval: decided.pendingApproval, error, authorUnknown, articleIndex, matchedVia, fallbackArticle: assessment?.fallbackArticle === true, articleConfirmed: assessment?.articleConfirmed === true};
    task.postcheck = result;
    setJob(job.id, {postcheckDurationMs: durationMs, postcheckPassed: decided.passed, postcheckError: decided.passed ? '' : String(error || '').slice(0, 280)}, '发布后检查结果');
    logger?.info('发布后检查完成', JSON.stringify({taskId: task.id, jobId: job.id, link, durationMs, passed: decided.passed, pendingApproval: decided.pendingApproval, error: error || undefined, checks, checkItems, authorUnknown, articleIndex, matchedVia, fallbackArticle: assessment?.fallbackArticle === true, articleConfirmed: assessment?.articleConfirmed === true, authorEvidence: assessment?.evidence || null, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runPostPublishCheck'}));
    return result;
  }

  // V8.1.11 (P1-1): 发布后专页/小组显示检查 —— 打开目标小组首页
  // 与专页首页, 在信息流里找刚发的帖文 (按表头链接定位), 核对
  // 作者与正文。只做显示核对: 找不到只说明信息流暂未同步
  // (display-not-visible-yet 警告), 找到了但作者/正文不匹配也
  // 只记一条提示; 显示检查绝不推翻已确认的发布结果、不改任务
  // 终态、不重发。结果存在 task.postcheck.displayChecks。
  async function runPostPublishDisplayChecks(task, {page, job, link, pageEntity, caption}) {
    const waitMs = clampPostPublishDisplayWaitMs(state().settings?.postPublishDisplayCheckWaitMs);
    const results = {};
    const targets = [];
    if (job.target && job.target !== '@page') {
      // 发到小组的帖子只检查目标小组显示，不再反复跳转专页自己的首页（小组帖本就不显示在专页首页）。
      targets.push({kind: 'group', label: '目标小组', url: 'https://www.facebook.com/groups/' + encodeURIComponent(job.target)});
    } else if (job.publishMode === 'reels') {
      targets.push({kind: 'page', label: '专页 Reels 列表', url: reelsTabURLOf(pageEntity), isReelsTab: true});
    } else {
      targets.push({kind: 'page', label: '专页首页', url: 'https://www.facebook.com/' + encodeURIComponent(pageEntity.id)});
    }
    for (const target of targets) {
      try {
        await step(task, page, '发布后显示检查：正在打开' + target.label + '…');
        await page.goto(target.url, {waitUntil: 'domcontentloaded', timeout: waitMs});
        await sleep(1200);
        checkCanceled(task);
        ensureOfficial(page);
        if (target.isReelsTab) {
          const targetReelId = ((String(link || '').match(/\/(?:reels?|videos)\/(\d+)/i) || [])[1] || '');
          const tabLinks = await collectMainReelLinks(page);
          const found = Boolean(targetReelId && tabLinks.some(href => ((href.match(/\/(?:reels?|videos)\/(\d+)/i) || [])[1] || '') === targetReelId));
          const judgement = {
            ok: found,
            found,
            warning: found ? '' : 'display-not-visible-yet',
            error: found ? '' : '专页 Reels 列表里暂未刷出刚发布的 Reel（可能还在同步），已核验的链接不受影响。',
            detail: {link: String(link || ''), articleCount: tabLinks.length, articleIndex: found ? 0 : -1, found, authorOk: found, captionOk: found, imageCount: 0},
          };
          results[target.kind] = {url: target.url, ...judgement};
          logger?.info('发布后' + target.label + '显示检查', JSON.stringify({taskId: task.id, jobId: job.id, link, target: target.kind, ok: judgement.ok, found: judgement.found, warning: judgement.warning || undefined, error: judgement.error || undefined, detail: judgement.detail, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runPostPublishDisplayChecks'}));
          continue;
        }
        if (await expandSeeMoreInPage(page)) await sleep(300);
        const scan = await page.evaluate(articleScan);
        scan.currentURL = page.url();
        const judgement = assessPublishedDisplay({articles: Array.isArray(scan?.articles) ? scan.articles : [], link, pageEntity, caption});
        results[target.kind] = {url: target.url, ...judgement};
        logger?.info('发布后' + target.label + '显示检查', JSON.stringify({taskId: task.id, jobId: job.id, link, target: target.kind, ok: judgement.ok, found: judgement.found, warning: judgement.warning || undefined, error: judgement.error || undefined, detail: judgement.detail, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runPostPublishDisplayChecks'}));
      } catch (error) {
        if (error instanceof TaskCanceled) throw error;
        results[target.kind] = {url: target.url, ok: false, found: false, detail: {link: String(link || ''), articleCount: 0, articleIndex: -1, found: false, authorOk: false, captionOk: false, imageCount: 0}, error: '显示检查异常：' + safeError(error).slice(0, 200)};
        logger?.error('发布后显示检查异常', JSON.stringify({taskId: task.id, jobId: job.id, link, target: target.kind, error: safeError(error).slice(0, 500)}));
      }
    }
    return results;
  }
  // V8.1.8: 任务实际结束收尾 (发布类任务在 maybeAutoClosePostBrowser
  // 之后调)。intervalBaseAt = 浏览器关闭步骤完成的那一刻 (关了 / 保留
  // / 关闭失败都算任务结束, 否则浏览器被合法保留时下一条会永远等不到
  // 间隔起算点); 下一条预计启动时间 nextReadyAt = intervalBaseAt +
  // 配置间隔。finishedAt 仍是链接写入时间 (只作显示与旧任务回落)。
  // 只写一次: 之后的重核查 (recheck-link) 不移动间隔起算点。
  function finalizePublishTaskEnd(task, closeResult) {
    const live = task.jobId ? state().jobs.find(j => j.id === task.jobId) : null;
    if (!live || !live.submissionAttemptedAt) return null;
    const baseMs = clock();
    const baseAt = new Date(baseMs).toISOString();
    const curState = state();
    const nextPendingSamePage = (curState.jobs || [])
      .filter(j => j && j.id !== live.id && String(j.page || '') === String(live.page || '') && ['armed', 'queued', 'waiting_interval'].includes(j.status))
      .sort((a, b) => (Date.parse(a.time || '') || Infinity) - (Date.parse(b.time || '') || Infinity))[0] || null;
    const intervalMinutes = resolveJobPageInterval(nextPendingSamePage || live, curState.settings || {});
    const nextReadyMs = intervalReadyAtMs(baseMs, intervalMinutes);
    const nextReadyAt = nextReadyMs == null ? '' : new Date(nextReadyMs).toISOString();
    const patch = {browserCloseResult: String(closeResult || ''), intervalBaseAt: live.intervalBaseAt || baseAt};
    if (live.status === 'posted') patch.phase = 'done';
    setJob(task.jobId, patch, '任务实际结束');
    const done = state().jobs.find(j => j.id === task.jobId) || live;
    // V8.1.11: 没跑过发布后检查时 postcheckDurationMs 记 null,
    // 不记 0 (0 会被误读成“检查 0 毫秒通过”; 12:22 那单传图失败
    // 的任务就是 postcheckDurationMs=0 配 kept:needs-review)。
    const postcheckDurationMs = task.postcheck ? (done.postcheckDurationMs ?? null) : null;
    logger?.info('任务实际结束', JSON.stringify({taskId: task.id, jobId: task.jobId, finishedAt: done.finishedAt || '', intervalBaseAt: done.intervalBaseAt || '', nextReadyAt, browserCloseResult: patch.browserCloseResult, browserReleaseResult: patch.browserCloseResult, preflightDurationMs: done.preflightDurationMs ?? null, postcheckDurationMs, postcheckPassed: done.postcheckPassed ?? null, postcheckAuthorUnknown: task.postcheck?.authorUnknown ?? null, submissionState: resolveSubmissionState({task, job: done}).state, sourceFile: 'src/main/browser.cjs', sourceFunction: 'finalizePublishTaskEnd'}));
    // V8.1.10: 彩色背景帖文任务在这里记一次完整详情 (此时发布结果、
    // 写库结果、发布后核查结果与浏览器释放结果都已确定, 见
    // buildPublishDetailLog)。非彩色背景任务不记这一条。
    if (done.bgId || done.assetComposite) {
      try { logger?.info('彩色背景发布详情', JSON.stringify(buildPublishDetailLog({task, job: done, link: done.link || '', postcheck: task.postcheck || null, closeResult: patch.browserCloseResult, submissionState: resolveSubmissionState({task, job: done}).state}))); } catch {}
    }
    return {intervalBaseAt: done.intervalBaseAt || '', nextReadyAt, browserCloseResult: patch.browserCloseResult};
  }
  async function resolveJobFile(job) {
    // V8.1.8: 取图只走 pickVerificationAsset —— 有合成图必用合成图,
    // 没有才用原图; 合成图已记录但文件丢失时直接抛错, 不回退原图。
    let mid = pickVerificationAsset(job).mediaId;
    let file = ''; if (mid) { try { const resolved = await media.pathFor(mid); file = typeof resolved === 'string' ? resolved : resolved?.path || ''; } catch {} }
    if (!file && job.assetDrive && !job.assetComposite) {
      const post = state().posts.find(p => p.id === job.post);
      let sameSource = post?.drive === job.assetDrive;
      if (post && !sameSource) { try { const {driveId} = require('./domain.cjs'); sameSource = driveId(post.drive) === driveId(job.assetDrive); } catch {} }
      if (post && sameSource && !post.compositeMedia) {
        await media.ensurePost(post.id);
        const freshState = state(), freshPost = freshState.posts.find(p => p.id === post.id);
        const refreshed = freshState.jobs.find(j => j.id === job.id) || job; mid = refreshed.publishMode === 'local_composite' ? (refreshed.assetComposite || '') : (refreshed.originalMediaId || refreshed.assetMedia || '');
        if (!mid && freshPost && freshPost.drive === post.drive && !freshPost.compositeMedia && freshPost.mediaId) {
          mid = freshPost.mediaId;
          store.update('补齐待提交素材快照', s => { const row = s.jobs.find(j => j.id === job.id); if (row && row.status === 'running' && !row.assetMedia && !row.assetComposite && row.assetDrive === job.assetDrive && !row.submissionAttemptedAt) {
            row.assetMedia = freshPost.mediaId; row.assetThumbMedia = freshPost.thumbMedia || ''; row.assetMime = freshPost.mediaMime || '';
          } });
        }
        if (mid) { try { const resolved = await media.pathFor(mid); file = typeof resolved === 'string' ? resolved : resolved?.path || ''; } catch {} }
      }
    }
    if ((job.assetDrive || job.assetComposite || job.assetMedia) && (!file || !fs.existsSync(file))) throw new UserActionError(job.assetComposite ? '排帖保存的合成图文件缺失（已记录合成图，未改用原图），请重新制作合成图并重新排帖。' : '排帖保存的素材文件缺失，请先同步对应素材；合成图或已更换来源的旧任务需要重新制作和排帖。');
    try{logger?.info('排帖引用素材',JSON.stringify({jobId:job.id,postId:job.post,bgId:job.bgId||'',assetKind:pickVerificationAsset(job).kind,mediaId:mid||'',filePresent:!!file,publishCaptionWithComposite:job.publishCaptionWithComposite===true}));}catch{}
    return file;
  }
  async function resolveJobFiles(job) {
    const primary = await resolveJobFile(job);
    if (!primary) return [];
    if (job.publishMode === 'local_composite' || job.assetComposite) return [primary];
    const {splitDriveEntries} = require('./domain.cjs');
    const expectedCount = job.assetDrive ? splitDriveEntries(job.assetDrive).length : 0;
    let latestJob = state().jobs.find(j => j.id === job.id) || job;
    let ids = Array.isArray(latestJob.assetMediaIds) && latestJob.assetMediaIds.length
      ? latestJob.assetMediaIds.filter(Boolean)
      : (Array.isArray(latestJob.originalMediaIds) && latestJob.originalMediaIds.length ? latestJob.originalMediaIds.filter(Boolean) : []);
    if (expectedCount > 1 && ids.length < expectedCount) {
      const post = state().posts.find(p => p.id === job.post);
      if (post && !post.compositeMedia && typeof media.ensurePost === 'function') {
        try { await media.ensurePost(post.id); } catch {}
        const freshPost = state().posts.find(p => p.id === job.post);
        if (freshPost && Array.isArray(freshPost.mediaIds) && freshPost.mediaIds.length > ids.length) {
          ids = freshPost.mediaIds.filter(Boolean);
          try {
            store.update('补齐多图素材快照', s => {
              const row = s.jobs.find(j => j.id === job.id);
              if (row && row.status === 'running' && !row.submissionAttemptedAt) {
                row.assetMediaIds = ids;
                row.originalMediaIds = ids;
              }
            });
          } catch {}
        }
      }
    }
    const files = [];
    for (const mid of ids) {
      try {
        const resolved = await media.pathFor(mid);
        const fp = typeof resolved === 'string' ? resolved : resolved?.path || '';
        if (fp && fs.existsSync(fp) && !files.includes(fp)) files.push(fp);
      } catch {}
    }
    if (!files.length) files.push(primary);
    return files;
  }
  async function resolveJobCoverFile(job) {
    const latestJob = state().jobs.find(j => j.id === job.id) || job;
    const post = state().posts.find(p => p.id === job.post) || null;
    let coverMid = latestJob.assetCover || post?.coverMedia || '';
    const coverSource = latestJob.assetCoverSource || post?.cover || '';
    const resolvePath = async mid => {
      if (!mid) return '';
      try {
        const resolved = await media.pathFor(mid);
        const fp = typeof resolved === 'string' ? resolved : resolved?.path || '';
        return fp && fs.existsSync(fp) ? fp : '';
      } catch { return ''; }
    };
    let coverFile = await resolvePath(coverMid);
    if (!coverFile && coverSource && typeof media.ensureCover === 'function') {
      try {
        coverMid = await media.ensureCover(coverSource, coverMid);
        coverFile = await resolvePath(coverMid);
        if (coverMid && coverFile) {
          store.update('补齐 Reels 封面快照', s => {
            const row = s.jobs.find(j => j.id === job.id);
            if (row && !row.submissionAttemptedAt) { row.assetCover = coverMid; row.assetCoverSource = coverSource; }
            const p = s.posts.find(x => x.id === job.post);
            if (p && (p.cover || '') === coverSource) p.coverMedia = coverMid;
          });
        }
      } catch (e) {
        logger?.info('Reels 封面同步失败', JSON.stringify({jobId: job.id, error: safeError(e).slice(0, 240)}));
      }
    }
    if (coverSource && (!coverFile || !fs.existsSync(coverFile))) {
      throw new UserActionError('Reels 封面图片未缓存或下载失败，请先在帖文库同步该帖文素材后重试。', 'failed');
    }
    return coverFile;
  }
  // V8.1.24/V8.1.25: Reels 创建页存在多个按钮时 visibleRole(要求严格唯一) 会返回 null；
  // 支持限定容器 root，且可按 excludeRe 排除背景专页上的同名按钮（例如“编辑封面照片”）。
  async function findReelButton(rootOrPage, nameRe, role = 'button', {excludeRe = null, preferFirst = false} = {}) {
    const pickFrom = async (root) => {
      if (!root || typeof root.getByRole !== 'function') return null;
      const found = root.getByRole(role, {name: nameRe});
      const count = Math.min(await found.count().catch(() => 0), 20);
      const visible = [];
      for (let i = 0; i < count; i++) {
        const item = found.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        if (excludeRe) {
          const lbl = await controlLabel(item);
          if (excludeRe.test(lbl)) continue;
        }
        visible.push(item);
      }
      if (!visible.length) return null;
      const ordered = preferFirst ? visible : [...visible].reverse();
      for (const item of ordered) {
        if (await item.isEnabled().catch(() => false)) return item;
      }
      return ordered[0];
    };
    if (!excludeRe && !preferFirst) {
      const exact = await visibleRole(rootOrPage, role, nameRe);
      if (exact) return exact;
    }
    const roots = [];
    if (typeof rootOrPage.locator === 'function' && typeof rootOrPage.goto === 'function') {
      for (const sel of ['[role="form"][aria-label="帖子"]', '[role="form"]', '[role="main"]']) {
        const sc = rootOrPage.locator(sel).first();
        if (await sc.count().catch(() => 0) > 0 && typeof sc.getByRole === 'function') roots.push(sc);
      }
    }
    roots.push(rootOrPage);
    for (const root of roots) {
      const match = await pickFrom(root);
      if (match) return match;
    }
    return null;
  }
  async function collectDialogControls(scope) {
    if (!scope || typeof scope.locator !== 'function') return [];
    const items = scope.locator('[role="button"], button, [role="tab"], label');
    const n = Math.min(await items.count().catch(() => 0), 36);
    const out = [];
    for (let i = 0; i < n; i++) {
      const el = items.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const meta = await el.evaluate(node => ({
        ariaLabel: String(node.getAttribute('aria-label') || '').trim(),
        text: String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim(),
        ariaDisabled: String(node.getAttribute('aria-disabled') || ''),
        disabled: Boolean(node.disabled),
        tag: String(node.tagName || '').toLowerCase(),
      })).catch(() => null);
      if (!meta) continue;
      const enabled = meta.ariaDisabled !== 'true' && !meta.disabled && await el.isEnabled().catch(() => false);
      out.push({el, ...meta, enabled});
    }
    return out;
  }
  async function findDialogControl(scope, {matchRe, excludeRe = null, preferEnabled = true} = {}) {
    const list = await collectDialogControls(scope);
    const picked = matchReelCoverControl(list, matchRe, excludeRe, {preferEnabled});
    return picked ? picked.el : null;
  }
  async function findReelCoverDialog(page) {
    if (typeof page.locator !== 'function') return null;
    const titleRe = /选择缩略图|選擇縮圖|Select\s*thumbnail|Choose\s*thumbnail|Choose\s*cover|Select\s*cover|Edit\s*thumbnail|选择封面|更換封面/i;
    const uploadAndSaveRe = /(?:上传|上傳|Upload)[\s\S]{0,120}(?:保存|儲存|Save)|(?:保存|儲存|Save)[\s\S]{0,120}(?:上传|上傳|Upload)/i;
    const dialogs = page.locator('[role="dialog"], [aria-modal="true"]');
    const n = Math.min(await dialogs.count().catch(() => 0), 14);
    for (let i = n - 1; i >= 0; i--) {
      const d = dialogs.nth(i);
      if (!(await d.isVisible().catch(() => false))) continue;
      const txt = await d.innerText({timeout: 1500}).catch(() => '');
      if (/Reels\s*创建步骤|Reels\s*建立步驟/i.test(txt)) continue;
      if (titleRe.test(txt) || uploadAndSaveRe.test(txt)) return d;
    }
    // 兜底：若 Facebook 未给“选择缩略图”浮层挂 role="dialog"，沿标题向上找含“保存/上传”的最小弹层容器
    const heading = page.locator('text=/^(?:选择缩略图|選擇縮圖|Select\\s*thumbnail|Choose\\s*thumbnail|Choose\\s*cover|Select\\s*cover|Edit\\s*thumbnail)$/i').last();
    if (await heading.isVisible().catch(() => false)) {
      for (let depth = 1; depth <= 14; depth++) {
        const box = heading.locator(`xpath=ancestor::div[${depth}]`);
        if (!(await box.isVisible().catch(() => false))) continue;
        const txt = await box.innerText({timeout: 1200}).catch(() => '');
        if (/Reels\s*创建步骤|Reels\s*建立步驟/i.test(txt)) break;
        if (/(?:保存|儲存|Save)/i.test(txt) && /(?:上传|上傳|Upload)/i.test(txt)) return box;
      }
    }
    return null;
  }
  async function dismissReelCoverDialog(page, dialog) {
    if (!dialog || !(await dialog.isVisible().catch(() => false))) return;
    try {
      const closeBtn = await findDialogControl(dialog, {
        matchRe: /(?:关闭|關閉|Close|取消|Cancel|Затвори)/i,
        excludeRe: /(?:保存|儲存|Save|上传|上傳|Upload)/i,
      }) || await findReelButton(dialog, /^(?:关闭|關閉|Close|取消|Cancel|Затвори)$/i, 'button', {preferFirst: true});
      if (closeBtn) { await click(page, closeBtn, '关闭封面选择弹窗'); await sleep(500); }
    } catch {}
    if (await dialog.isVisible().catch(() => false)) {
      try { await page.keyboard?.press('Escape'); await sleep(500); } catch {}
    }
  }
  async function tryUploadReelCover(page, coverFile, task, jobId) {
    if (!coverFile || !fs.existsSync(coverFile)) return false;
    const modalTitleRe = /选择缩略图|選擇縮圖|Select\s*thumbnail|Choose\s*thumbnail|Choose\s*cover|Select\s*cover|Edit\s*thumbnail|关闭编辑工具对话框|Close\s*editing\s*tools/i;
    const saveBtnRe = /(?:保存|儲存|完成|确定|確定|应用|套用|Save|Done|Apply|Confirm|Сачувај|Готово)/i;
    const saveExcludeRe = /(?:上传|上傳|Upload|取消|Cancel|关闭|關閉|Close|删除|刪除|Delete|速推|Boost)/i;
    const uploadBtnRe = /(?:上传|上傳|Upload|选择图片|選擇圖片|从设备|從裝置|本地上传|自定义封面|自訂封面|自定义缩略图|Отпреми)/i;
    const uploadExcludeRe = /(?:保存|儲存|Save|关闭|關閉|Close|取消|Cancel|删除|刪除|Delete|移除|Remove|选择缩略图|選擇縮圖|Select\s*thumbnail|已上传|已上傳|影音|视频|影片|video|编辑封面照片|edit\s*cover\s*photo|速推|Boost)/i;
    const coverTriggerRe = /(?:选择封面|選擇封面|^封面$|Edit\s*thumbnail|Change\s*cover|Edit\s*cover|Select\s*thumbnail|Select\s*cover|Choose\s*cover|Choose\s*frame|Thumbnail|编辑封面|更换封面|设置封面|自定义封面|自訂封面|选择缩略图|更改缩略图|编辑缩略图|缩略图|縮圖|选择画帧|Измени\s*сличицу)/i;
    const excludePageCoverRe = /编辑封面照片|查看主页封面照片|編輯封面相片|edit\s*cover\s*photo|view\s*cover\s*photo|速推|Boost/i;
    const allFrames = () => (typeof page.frames === 'function' ? page.frames() : [page]).filter(f => f && !(typeof f.isDetached === 'function' && f.isDetached()));
    const findImageInputIn = async (scope) => {
      if (!scope || typeof scope.locator !== 'function') return null;
      const inputs = scope.locator('input[type="file"]');
      const n = await inputs.count().catch(() => 0);
      let blank = null;
      for (let i = 0; i < n; i++) {
        const accept = String(await inputs.nth(i).getAttribute('accept').catch(() => '') || '').toLowerCase();
        if (accept.includes('image') && !accept.includes('video')) return inputs.nth(i);
        if (!accept && !blank) blank = inputs.nth(i);
      }
      return blank;
    };
    const markExistingFileInputs = async () => {
      for (const f of allFrames()) {
        if (typeof f.evaluate !== 'function') continue;
        await f.evaluate(() => {
          const walk = (root) => {
            if (!root?.querySelectorAll) return;
            for (const el of root.querySelectorAll('input[type="file"]')) el.__nexoraPrevFileInput = true;
            for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
          };
          walk(document.body || document.documentElement);
        }).catch(() => {});
      }
    };
    const findNewlyMountedImageInput = async () => {
      for (const f of allFrames()) {
        if (typeof f.locator !== 'function') continue;
        const inputs = f.locator('input[type="file"]');
        const n = Math.min(await inputs.count().catch(() => 0), 20);
        for (let i = n - 1; i >= 0; i--) {
          const inp = inputs.nth(i);
          const meta = await inp.evaluate(el => ({
            isNew: !el.__nexoraPrevFileInput,
            accept: String(el.getAttribute('accept') || '').toLowerCase(),
          })).catch(() => null);
          if (!meta || !meta.isNew) continue;
          if (!meta.accept || (meta.accept.includes('image') && !meta.accept.includes('video'))) return inp;
        }
      }
      return null;
    };
    const findModalScopedImageInput = async (modalRect) => {
      if (!modalRect) return null;
      for (const f of allFrames()) {
        if (typeof f.locator !== 'function') continue;
        const inputs = f.locator('input[type="file"]');
        const n = Math.min(await inputs.count().catch(() => 0), 20);
        for (let i = n - 1; i >= 0; i--) {
          const inp = inputs.nth(i);
          const ok = await inp.evaluate((el, box) => {
            const accept = String(el.getAttribute('accept') || '').toLowerCase();
            if (accept && (!accept.includes('image') || accept.includes('video'))) return false;
            const aria = String(el.getAttribute('aria-label') || '') + ' ' + String(el.parentElement?.innerText || '');
            if (/编辑封面照片|查看主页封面照片|edit\s*cover\s*photo/i.test(aria)) return false;
            let cur = el.parentElement;
            for (let d = 0; d < 6 && cur; d++, cur = cur.parentElement) {
              const r = cur.getBoundingClientRect();
              if (r.width > 10 && r.height > 10) {
                return r.right >= box.left - 30 && r.left <= box.right + 30 && r.bottom >= box.top - 30 && r.top <= box.bottom + 30;
              }
            }
            return false;
          }, modalRect).catch(() => false);
          if (ok) return inp;
        }
      }
      return null;
    };
    const isButtonReallyEnabled = async (btn) => {
      if (!btn || !(await btn.isVisible().catch(() => false))) return false;
      const ariaDis = await btn.getAttribute('aria-disabled').catch(() => null);
      if (ariaDis === 'true') return false;
      const propDis = await btn.evaluate(n => Boolean(n.disabled)).catch(() => false);
      if (propDis) return false;
      return await btn.isEnabled().catch(() => false);
    };
    const modalStillOpen = async () => {
      const dlg = await findReelCoverDialog(page);
      if (dlg && await dlg.isVisible().catch(() => false)) return true;
      const sc = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: /(?:上传|上傳|Upload|保存|儲存|Save)/i});
      return Boolean(sc.modalDetected);
    };
    const waitAndSaveCoverModal = async (dialog, {waitMs = 30000, saveBefore = null} = {}) => {
      await sleep(800);
      const startedAt = clock(), saveDeadline = startedAt + waitMs;
      let clickedSave = false, triedAiSave = false;
      while (clock() < saveDeadline) {
        checkCanceled(task);
        const stillOpen = dialog ? await dialog.isVisible().catch(() => false) : await modalStillOpen();
        if (!stillOpen && !(await modalStillOpen())) return true;
        // 引擎 1：4 层全量扫描 + 传统弹窗扫描双路定位「保存」
        const sc = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: saveBtnRe});
        const saveCand = pickBestLocalTarget(sc.candidates, saveBtnRe, saveExcludeRe, {preferEnabled: true, preferInModal: sc.modalDetected});
        const dlgTxt = dialog ? await dialog.innerText({timeout: 1200}).catch(() => '') : '';
        const textUploading = REEL_UPLOADING_RE.test(dlgTxt);
        const bgChanged = Boolean(saveBefore && saveCand && saveCand.bg && saveBefore.bg && saveCand.bg !== saveBefore.bg && saveCand.ariaDisabled !== 'true');
        if (!textUploading && saveCand && (saveCand.enabled || bgChanged)) {
          await step(task, page, 'Reels 封面已上传，点击保存封面');
          await clickCoordinatesVisibly(page, saveCand.cx, saveCand.cy, {settings: state().settings, label: '保存 Reels 封面', sleep, showVisualStep});
          clickedSave = true;
          break;
        }
        if (dialog && !textUploading) {
          const saveBtn = await findDialogControl(dialog, {matchRe: saveBtnRe, excludeRe: saveExcludeRe, preferEnabled: true})
            || await findReelButton(dialog, saveBtnRe, 'button', {excludeRe: saveExcludeRe});
          if (await isButtonReallyEnabled(saveBtn)) {
            await step(task, page, 'Reels 封面已上传，点击保存封面');
            await click(page, saveBtn, '保存 Reels 封面');
            clickedSave = true;
            break;
          }
        }
        // 引擎 2：超过 6 秒本地仍未找到可用「保存」按钮时，唤醒 Gemini/Groq AI 视觉看图定位
        if (!triedAiSave && clock() - startedAt >= 6000 && ai) {
          triedAiSave = true;
          const aiSave = await locateTargetWithAI(page, ai, {
            purpose: 'reels-cover-save',
            goal: '当前在 Facebook Reels「选择缩略图」弹窗中，自定义封面图已上传，请找出底部右侧已变为可点击状态（非灰色禁用）的「保存 / Save」按钮。若保存按钮仍是灰色禁用状态请返回 found:false。',
            forbidNote: '关闭(×)按钮、取消按钮、上传按钮、速推帖子',
            forbidRe: saveExcludeRe,
            modalTitleRe,
            targetTextRe: saveBtnRe,
            requireEnabled: true,
            preScanned: sc,
            logger,
            store,
            jobId,
            accountId: task?.accountId || '',
          });
          if (aiSave.ok) {
            await step(task, page, 'AI 视觉已定位「保存」按钮，正在保存封面');
            await clickCoordinatesVisibly(page, aiSave.cx, aiSave.cy, {settings: state().settings, label: 'AI 定位保存 Reels 封面', sleep, showVisualStep});
            clickedSave = true;
            break;
          }
        }
        await sleep(500);
      }
      if (!clickedSave) {
        const scDump = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: saveBtnRe});
        logger?.info('Reels 封面保存按钮未变为可用', JSON.stringify({
          jobId,
          modalDetected: scDump.modalDetected,
          candidates: scDump.candidates.slice(0, 12).map(c => ({id: c.id, t: c.text.slice(0, 20), a: c.aria.slice(0, 24), en: c.enabled, m: c.inModal, top: c.topHit})),
        }));
        return false;
      }
      // 等待“选择缩略图”弹窗完全关闭；若 3.5 秒仍在，补点一次保存以防首次点击仅聚焦
      const closeStart = clock(), closeDeadline = closeStart + 15000;
      let retriedSaveClick = false;
      while (clock() < closeDeadline) {
        checkCanceled(task);
        if (!(await modalStillOpen())) return true;
        if (!retriedSaveClick && clock() - closeStart >= 3500) {
          retriedSaveClick = true;
          const sc2 = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: saveBtnRe});
          const saveAgain = pickBestLocalTarget(sc2.candidates, saveBtnRe, saveExcludeRe, {preferEnabled: true, preferInModal: sc2.modalDetected});
          if (saveAgain && saveAgain.enabled) {
            await clickCoordinatesVisibly(page, saveAgain.cx, saveAgain.cy, {settings: state().settings, label: '再次确认保存 Reels 封面', sleep, showVisualStep});
          }
        }
        await sleep(450);
      }
      return !(await modalStillOpen());
    };

    // 1. 引擎 1 + 引擎 2 查找并点击「选择封面 / 封面」入口按钮
    let trigger = null, triggerAiHit = null;
    const triggerDeadline = clock() + 5000;
    while (clock() < triggerDeadline) {
      checkCanceled(task);
      trigger = await findReelButton(page, coverTriggerRe, 'button', {excludeRe: excludePageCoverRe})
        || await findReelButton(page, coverTriggerRe, 'tab', {excludeRe: excludePageCoverRe})
        || await findDialogControl(page.locator('[role="form"], [role="main"]').first(), {matchRe: coverTriggerRe, excludeRe: excludePageCoverRe});
      if (trigger) break;
      await sleep(400);
    }
    if (!trigger && ai) {
      const aiTrig = await locateTargetWithAI(page, ai, {
        purpose: 'reels-cover-trigger',
        goal: '在 Facebook 创建 Reels 左侧编辑区中，找到已上传视频缩略图上的「封面 / 选择封面 / Thumbnail」设置按钮。',
        forbidNote: '下一页、替换影音内容、背景专页的编辑封面照片、关闭、速推帖子',
        forbidRe: /下一页|下一頁|Next|替换|编辑封面照片|edit\s*cover\s*photo|关闭|Close|速推|Boost/i,
        targetTextRe: coverTriggerRe,
        requireEnabled: true,
        logger,
        store,
        jobId,
        accountId: task?.accountId || '',
      });
      if (aiTrig.ok) triggerAiHit = aiTrig;
    }
    if (!trigger && !triggerAiHit) {
      logger?.info('Reels 未找到封面入口按钮', JSON.stringify({jobId}));
      return false;
    }
    await step(task, page, '打开 Reels 封面设置并上传自定义封面');
    const chooserPromise = typeof page.waitForEvent === 'function'
      ? page.waitForEvent('filechooser', {timeout: 1800}).catch(() => null)
      : Promise.resolve(null);
    if (trigger) await click(page, trigger, '打开封面设置');
    else await clickCoordinatesVisibly(page, triggerAiHit.cx, triggerAiHit.cy, {settings: state().settings, label: 'AI 定位打开封面设置', sleep, showVisualStep});
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(coverFile);
      const modalAfter = await findReelCoverDialog(page);
      const ok = await waitAndSaveCoverModal(modalAfter);
      if (ok) { logger?.info('Reels 封面已上传', JSON.stringify({jobId, via: 'trigger-filechooser'})); return true; }
      await dismissReelCoverDialog(page, modalAfter);
      return false;
    }

    // 2. 等待「选择缩略图」弹窗真正渲染完整（最多 10 秒，绝不在 30ms 内误判未渲染好的壳子！）
    let coverDialog = null, scan = null, bestUpload = null, saveBefore = null;
    const waitModalStart = clock(), waitModalDeadline = waitModalStart + 10000;
    while (clock() < waitModalDeadline) {
      checkCanceled(task);
      coverDialog = coverDialog || await findReelCoverDialog(page);
      scan = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: /(?:上传|上傳|Upload|保存|儲存|Save|选择图片|选择封面|Отпреми)/i});
      bestUpload = pickBestLocalTarget(scan.candidates, uploadBtnRe, uploadExcludeRe, {preferEnabled: true, preferInModal: scan.modalDetected});
      saveBefore = pickBestLocalTarget(scan.candidates, saveBtnRe, saveExcludeRe, {preferEnabled: false, preferInModal: scan.modalDetected});
      if (bestUpload) break;
      // 弹窗已出现且已等待满 3.5 秒仍无本地命中时，尽早交由引擎 2（AI 视觉 Set-of-Marks）接管
      if ((scan.modalDetected || coverDialog) && clock() - waitModalStart >= 3500) break;
      await sleep(350);
    }

    let saved = false;
    const attemptUploadAtPoint = async (cx, cy, viaTag, fallbackLocator = null) => {
      await markExistingFileInputs();
      const chooser2Promise = typeof page.waitForEvent === 'function'
        ? page.waitForEvent('filechooser', {timeout: 8000}).catch(() => null)
        : Promise.resolve(null);
      if (typeof page.mouse?.click === 'function' && Number.isFinite(cx) && Number.isFinite(cy)) {
        await clickCoordinatesVisibly(page, cx, cy, {settings: state().settings, label: '点击上传封面图片', sleep, showVisualStep});
      } else if (fallbackLocator) {
        await click(page, fallbackLocator, '点击上传封面图片');
      } else {
        return false;
      }
      const chooser2 = await chooser2Promise;
      if (chooser2) {
        await chooser2.setFiles(coverFile);
        const ok = await waitAndSaveCoverModal(coverDialog, {waitMs: 30000, saveBefore});
        if (ok) { logger?.info('Reels 封面已上传', JSON.stringify({jobId, via: viaTag + ':filechooser'})); return true; }
        return false;
      }
      await sleep(700);
      const newInput = await findNewlyMountedImageInput();
      if (newInput) {
        await newInput.setInputFiles(coverFile);
        const ok = await waitAndSaveCoverModal(coverDialog, {waitMs: 25000, saveBefore});
        if (ok) { logger?.info('Reels 封面已上传', JSON.stringify({jobId, via: viaTag + ':new-input'})); return true; }
        return false;
      }
      return false;
    };

    try {
      // 3. 引擎 1（本地 4 层全量扫描 + 顶层命中坐标点击「上传」）
      if (bestUpload) {
        logger?.info('Reels 封面本地扫描命中上传按钮', JSON.stringify({
          jobId, text: bestUpload.text.slice(0, 24), aria: bestUpload.aria.slice(0, 24),
          tag: bestUpload.tag, role: bestUpload.role, cx: bestUpload.cx, cy: bestUpload.cy,
          inModal: bestUpload.inModal, topHit: bestUpload.topHit, frameIndex: bestUpload.frameIndex,
        }));
        await step(task, page, '在封面弹窗点击“上传”并选择自定义封面图');
        saved = await attemptUploadAtPoint(bestUpload.cx, bestUpload.cy, 'engine1-scan');
        if (saved) return true;
      }

      // 4. 引擎 2（AI 视觉 Set-of-Marks：调用你配置的 Gemini / Groq Key 看图精准定位「上传」）
      if (!saved && ai && await modalStillOpen()) {
        await step(task, page, '启动 AI 视觉扫描「选择缩略图」弹窗，定位上传按钮…');
        const freshScan = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: /(?:上传|上傳|Upload|保存|儲存|Save)/i});
        const aiUp = await locateTargetWithAI(page, ai, {
          purpose: 'reels-cover-upload',
          goal: '当前浏览器打开了 Facebook Reels「选择缩略图」弹窗，请找出用于从电脑上传自定义封面图的按钮（通常在弹窗底部左侧，文字为「上传 / Upload」）。',
          forbidNote: '右上角关闭(×)按钮、底部右侧保存按钮、取消按钮、速推帖子',
          forbidRe: uploadExcludeRe,
          modalTitleRe,
          targetTextRe: uploadBtnRe,
          requireEnabled: true,
          preScanned: freshScan,
          logger,
          store,
          jobId,
          accountId: task?.accountId || '',
        });
        if (aiUp.ok) {
          await step(task, page, `AI 视觉（${aiUp.provider || 'AI'}）已定位「上传」按钮，正在上传封面…`);
          saved = await attemptUploadAtPoint(aiUp.cx, aiUp.cy, 'engine2-ai-' + (aiUp.provider || 'vision'));
          if (saved) return true;
        }
      }

      // 5. 兜底路径：直接查找弹窗坐标范围内的隐藏图片 input[type="file"]（绝不触碰背景专页封面 input）
      if (!saved && await modalStillOpen()) {
        const modalInp = (coverDialog ? await findImageInputIn(coverDialog) : null)
          || await findModalScopedImageInput(scan?.modalRect);
        if (modalInp) {
          await modalInp.setInputFiles(coverFile);
          saved = await waitAndSaveCoverModal(coverDialog, {waitMs: 25000, saveBefore});
          if (saved) { logger?.info('Reels 封面已上传', JSON.stringify({jobId, via: 'modal-direct-input'})); return true; }
        }
      }

      if (!saved) {
        const dump = await scanTopLayerTargets(page, {modalTitleRe, targetTextRe: /(?:上传|上傳|Upload|保存|儲存|Save)/i});
        logger?.info('Reels 封面自动上传未完成', JSON.stringify({
          jobId,
          hasDialog: Boolean(coverDialog),
          modalDetected: dump.modalDetected,
          modalRect: dump.modalRect,
          frameCount: dump.frameCount,
          fileInputCount: dump.fileInputCount,
          foundUploadBtn: Boolean(bestUpload),
          candidates: dump.candidates.slice(0, 14).map(c => ({id: c.id, t: c.text.slice(0, 20), a: c.aria.slice(0, 24), tag: c.tag, role: c.role, en: c.enabled, m: c.inModal, top: c.topHit})),
        }));
      }
      return false;
    } finally {
      // 无论封面是否上传成功，如果弹窗还开着必须先关掉，绝不让遮罩层拦住后续按钮
      if (!saved) {
        const openDlg = coverDialog || await findReelCoverDialog(page);
        if (openDlg) await dismissReelCoverDialog(page, openDlg);
        else if (await modalStillOpen()) { try { await page.keyboard?.press('Escape'); await sleep(400); } catch {} }
      }
    }
  }
  // V8.1.24: Reels 创建页没有首页那种导航/信息流，inspectLogin 常返回 unknown（V8.1.23 因此
  // 误判“登录状态未确认”）。这里只在出现真正的登录/验证/封号页面时才停止；否则在官方
  // /reels/create 页面上，只要 c_user 会话存在（且与配置的账号 ID 一致）即视为已登录。
  const REEL_DESC_SELECTOR = '[role="form"] [contenteditable="true"][role="textbox"],[role="main"] [contenteditable="true"][role="textbox"],[contenteditable="true"][role="textbox"],textarea';
  async function confirmReelsSession(task, page, context, a, label) {
    let last = null;
    for (let i = 0; i < 10; i++) {
      checkCanceled(task);
      last = await inspectLogin(page, context, a?.fbid || '');
      if (last.state === 'authenticated') return last;
      if (['login', 'otp', 'needs_user', 'account_restricted', 'wrong_account'].includes(last.state)) {
        throw new UserActionError((label || 'Reels 页面') + '需要重新登录或验证：' + (last.message || last.state) + '，已停止发布。', last.state === 'account_restricted' ? 'account_restricted' : 'needs_user');
      }
      const cookies = await context.cookies('https://www.facebook.com/').catch(() => []);
      const cUser = cookies.find(c => c.name === 'c_user')?.value || '';
      const url = pageUrlOf(page);
      const onCreator = /facebook\.com\/reels?\/create/i.test(url);
      const fbidOk = !a?.fbid || String(a.fbid) === cUser;
      if (cUser && onCreator && fbidOk && await firstVisible(page, '[role="main"],[contenteditable="true"],[role="button"],input[type="file"]')) {
        logger?.info('Reels 创建页会话确认', JSON.stringify({taskId: task.id, accountId: a?.id, method: 'reels-creator-session', attempts: i + 1}));
        return {state: 'authenticated', method: 'reels-creator-session'};
      }
      await sleep(1500);
    }
    throw new UserActionError((label || '打开 Reels 创建页时') + '登录状态未确认（' + (last?.message || 'unknown') + '），已停止发布。');
  }
  async function expandReelCaptionIfTruncated(page) {
    if (!page || typeof page.locator !== 'function') return;
    try {
      const moreRe = /^(?:\.{1,3}|…)?\s*(?:展开|展開|更多|查看更多|See more|More|Prikaži više|Прикажи више)$/i;
      const scopes = [page.locator('[role="dialog"]').last(), page.locator('[role="main"]').first(), page];
      for (const target of scopes) {
        if (target !== page && (await target.count().catch(() => 0)) <= 0) continue;
        const btn = await findReelButton(target, moreRe, 'button', {preferFirst: true});
        if (btn && await btn.isVisible().catch(() => false)) {
          await btn.click({timeout: 2500}).catch(() => {});
          await sleep(400);
          return;
        }
      }
    } catch {}
  }
  async function collectMainReelCards(page, {includeVideos = false} = {}) {
    return await page.evaluate(({incVid}) => {
      const root = document.querySelector('[role="main"]') || document.body;
      if (!root) return [];
      const selector = incVid
        ? 'a[href*="/reel/"], a[href*="/reels/"], a[href*="/videos/"]'
        : 'a[href*="/reel/"], a[href*="/reels/"]';
      const seen = new Set(), out = [];
      for (const a of root.querySelectorAll(selector)) {
        if (a.closest('[role="banner"], [role="navigation"], [role="complementary"]')) continue;
        const href = String(a.href || '');
        let rid = '', clean = '';
        const rm = href.match(/\/reels?\/(\d{6,})/i);
        if (rm) {
          rid = rm[1];
          clean = 'https://www.facebook.com/reel/' + rid + '/';
        } else if (incVid) {
          const vm = href.match(/\/videos\/(?:[^/?#]+\/)?(\d{6,})/i);
          if (vm) {
            rid = vm[1];
            clean = 'https://www.facebook.com/watch/?v=' + rid;
          }
        }
        if (!rid || seen.has(rid)) continue;
        seen.add(rid);
        const cardRoot = a.closest('[role="article"], [data-pagelet], div') || a;
        const rawText = [
          a.getAttribute('aria-label') || '',
          a.innerText || '',
          cardRoot && cardRoot !== root ? String(cardRoot.innerText || '').slice(0, 260) : '',
        ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 320);
        out.push({id: rid, url: clean, text: rawText});
      }
      return out;
    }, {incVid: Boolean(includeVideos)}).catch(() => []);
  }
  async function collectMainReelLinks(page) {
    const cards = await collectMainReelCards(page, {includeVideos: false});
    return cards.map(c => c.url);
  }
  async function inspectOpenedReelPage(page, pageEntity, caption, {isBrandNewId = false} = {}) {
    const snap = await page.evaluate(() => {
      const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
      const main = document.querySelector('[role="main"]') || document.body;
      const roots = [...dialogs, ...(main ? [main] : [])];
      if (!roots.length) return {mainLinks: [], mainText: ''};
      const mainLinks = [];
      const seenLinks = new Set();
      const textParts = [];
      for (const root of roots) {
        for (const a of root.querySelectorAll('a[href]')) {
          if (a.closest('[role="banner"], [role="navigation"]')) continue;
          const h = String(a.href || '').trim();
          if (h && !seenLinks.has(h)) { seenLinks.add(h); mainLinks.push(h); }
          if (mainLinks.length >= 160) break;
        }
        const t = String(root.innerText || '').trim();
        if (t) textParts.push(t.slice(0, 6000));
      }
      return {mainLinks, mainText: textParts.join('\n').slice(0, 12000)};
    }).catch(() => ({mainLinks: [], mainText: ''}));
    return verifyReelDetailEvidence({mainLinks: snap.mainLinks, mainText: snap.mainText, pageEntity, caption, isBrandNewId});
  }
  async function publishReelPost(task, id, {page, context, job, pageEntity, file, files, caption, submit, a, stages, identity}) {
    if (!file || !fs.existsSync(file)) throw new UserActionError('Reels 模式需要已缓存到本地的视频文件，请先同步素材。', 'failed');
    const inspected = inspectLocalUploadFile(file, job);
    if (!inspected.ok) throw new UserActionError(inspected.error, 'failed');
    const coverFile = await resolveJobCoverFile(job);
    const reelIdOf = href => ((String(href || '').match(/\/(?:reels?|videos)\/(\d+)/i) || [])[1] || '');
    // V8.1.28: 发布 Reels 前先记录本专页 Reels 列表里已有的历史 Reel ID 基线，
    // 防止发布后把该专页以前的旧 Reel（或首页推荐的陌生人 Reel）误抓成本次发布链接！
    const existingPageReelIds = new Set();
    const myReelsTabUrl = reelsTabURLOf(pageEntity);
    try {
      await step(task, page, '记录本专页已有 Reels 基线，防止抓到旧链接');
      await page.goto(myReelsTabUrl, {waitUntil: 'domcontentloaded', timeout: 25000});
      await sleep(1600);
      ensureOfficial(page); checkCanceled(task);
      const beforeLinks = await collectMainReelLinks(page);
      for (const href of beforeLinks) { const rid = reelIdOf(href); if (rid) existingPageReelIds.add(rid); }
      logger?.info('Reels 发布前已有链接基线', JSON.stringify({taskId: task.id, jobId: id, reelsTab: myReelsTabUrl, existingCount: existingPageReelIds.size}));
    } catch (err) {
      if (err instanceof TaskCanceled) throw err;
      logger?.info('Reels 发布前基线采集跳过', JSON.stringify({taskId: task.id, jobId: id, error: safeError(err).slice(0, 180)}));
    }
    await step(task, page, '以专页身份打开 Facebook Reels 创建页面');
    await page.goto('https://www.facebook.com/reels/create/', {waitUntil: 'domcontentloaded', timeout: 45000});
    await sleep(1200);
    ensureOfficial(page); checkCanceled(task);
    await confirmReelsSession(task, page, context, a, '打开 Reels 创建页时');
    draftPages.set(id, {accountId: a.id, page});
    stages.enter('upload-media');
    // V8.1.25: 追踪 rupload 视频分片上传网络请求，结合界面“正在上传 X% / 你的 Reels 可以安全发布了！”
    // 确保视频 100% 上传并处理完成之后，才去上传封面或点“下一页”。
    const inFlightUploads = new Set();
    let sawNetworkUpload = false, lastUploadActivityAt = 0;
    const isVideoUploadReq = (req) => /rupload\.facebook\.com|upload\.facebook\.com|\/video_upload/i.test(String(req?.url?.() || ''));
    const onUploadReq = (req) => { if (isVideoUploadReq(req)) { inFlightUploads.add(req); sawNetworkUpload = true; lastUploadActivityAt = clock(); } };
    const onUploadDone = (req) => { if (inFlightUploads.delete(req)) { lastUploadActivityAt = clock(); } };
    if (typeof page.on === 'function') {
      page.on('request', onUploadReq);
      page.on('requestfinished', onUploadDone);
      page.on('requestfailed', onUploadDone);
    }
    const nextRe = /^(?:Next|Next page|Continue|下一步|下一页|下一頁|继续|繼續|Даље|Dalje|Sledeće|Следеће)$/i;
    const shareRe = /^(?:Share|Publish|Post|Share to Reels|Share now|Publish now|Post now|Publish Reel|Post Reel|Share Reel|分享|立即分享|发布|發佈|发帖|發帖|发贴|發貼|立即发布|立即發佈|发布帖子|发布 Reels|發佈 Reels|发布到 Reels|發佈到 Reels|分享 Reels|分享到 Reels|Подели|Објави)$/i;
    const shareExcludeRe = /分享到小组|分享到快拍|帖子分享对象|分享对象|Share to group|Share to story|Audience|速推|Boost/i;
    const probeReelUploadDOM = () => page.evaluate(() => {
      const formNodes = [...document.querySelectorAll('[role="form"][aria-label="帖子"], [role="form"]')];
      const previewNodes = [...document.querySelectorAll('[role="complementary"][aria-label="帖子预览"], [role="complementary"]')];
      const scopes = previewNodes.length ? [...new Set([...formNodes, ...previewNodes])] : [...new Set([...formNodes, ...document.querySelectorAll('[role="main"]')])];
      const text = scopes.length
        ? scopes.map(n => String(n.innerText || '')).join('\n')
        : String(document.querySelector('[role="main"]')?.innerText || document.body?.innerText || '').slice(0, 6000);
      const visibleProgress = [...document.querySelectorAll('[role="form"] [role="progressbar"], [role="complementary"] [role="progressbar"]')].some(el => {
        const lbl = String(el.getAttribute('aria-label') || '').toLowerCase();
        if (/volume|seek|scrubber|timeline|音量|播放进度/.test(lbl)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 12 && r.height > 4;
      });
      const hasCoverBtn = !!document.querySelector('[aria-label="选择封面"], [aria-label="選擇封面"], [aria-label="Choose cover"], [aria-label="Select cover"], [aria-label="Edit thumbnail"]');
      const hasPlayPause = !!document.querySelector('[role="complementary"] [aria-label="暂停"], [role="complementary"] [aria-label="播放"], [role="complementary"] [aria-label="Pause"], [role="complementary"] [aria-label="Play"], [aria-label="暂停视频"], [aria-label="播放视频"]');
      const hasCanvasOrVideo = !!document.querySelector('[role="complementary"] canvas, [role="complementary"] video, [role="main"] video');
      return {text: text.slice(0, 8000), visibleProgress, hasCoverBtn, hasPlayPause, hasCanvasOrVideo};
    }).catch(() => ({text: '', visibleProgress: false, hasCoverBtn: false, hasPlayPause: false, hasCanvasOrVideo: false}));
    try {
      // Wait up to 20s for video upload input in Reels Creator; prefer [role="form"]/[role="main"]
      // so we never touch background Page cover or extension file inputs.
      const addVideoRe = /(?:Add\s*video|Upload\s*video|添加视频|添加影片|新增影片|上传视频|上傳影片|Додај\s*видео|Dodaj\s*video)/i;
      const pickVideoInput = async () => {
        const selectors = ['[role="form"] input[type="file"]', '[role="main"] input[type="file"]', 'input[type="file"]'];
        for (const sel of selectors) {
          const allInputs = page.locator(sel);
          const n = await allInputs.count().catch(() => 0);
          let videoOnly = null, videoMixed = null, blank = null;
          for (let i = 0; i < n; i++) {
            const accept = String(await allInputs.nth(i).getAttribute('accept').catch(() => '') || '').toLowerCase();
            if (accept.includes('video') && !accept.includes('image')) { videoOnly = allInputs.nth(i); break; }
            if (accept.includes('video') && !videoMixed) videoMixed = allInputs.nth(i);
            if (!accept && !blank) blank = allInputs.nth(i);
          }
          if (videoOnly) return videoOnly;
          if (videoMixed) return videoMixed;
          if (blank) return blank;
        }
        return null;
      };
      let videoInput = null, uploadedViaChooser = false, clickedDropzone = false;
      const inputStartedAt = clock(), inputDeadline = inputStartedAt + 20000;
      while (clock() < inputDeadline) {
        checkCanceled(task);
        videoInput = await pickVideoInput();
        if (videoInput) break;
        if (!clickedDropzone && clock() - inputStartedAt >= 4000) {
          clickedDropzone = true;
          const dropBtn = await findReelButton(page, addVideoRe, 'button')
            || (typeof page.locator === 'function' ? await firstVisible(page, 'text=/^(?:添加视频|添加影片|Add video)$/i') : null);
          if (dropBtn) {
            await step(task, page, '点击“添加视频”并选择 Reels 视频素材…');
            const chooserPromise = typeof page.waitForEvent === 'function'
              ? page.waitForEvent('filechooser', {timeout: 4500}).catch(() => null)
              : Promise.resolve(null);
            try { await click(page, dropBtn, '点击添加视频'); } catch {}
            const chooser = await chooserPromise;
            if (chooser) {
              await chooser.setFiles(file);
              uploadedViaChooser = true;
              break;
            }
          }
        }
        await sleep(500);
      }
      if (!videoInput && !uploadedViaChooser) {
        stages.exit('upload-media', false, {error: 'reels-video-input-not-found'});
        throw new UserActionError('在 Reels 创建页面未找到视频上传控件，请确认该专页已开通 Reels 发布权限。', 'failed');
      }
      if (!uploadedViaChooser) {
        await step(task, page, '正在上传 Reels 视频素材…');
        await videoInput.setInputFiles(file);
      }
      const uploadStartedAt = clock(), uploadDeadline = uploadStartedAt + 300000;
      await sleep(1500);
      let uploadTicks = 0, readyBtn = null, stableReadyTicks = 0, lastProgressMsg = '', sawUploadingText = false;
      while (clock() < uploadDeadline) {
        checkCanceled(task);
        const nextBtn = await findReelButton(page, nextRe);
        const nextReady = Boolean(nextBtn && await nextBtn.isEnabled().catch(() => false));
        const shareBtn = nextReady ? null : await findReelButton(page, shareRe);
        const shareReady = Boolean(shareBtn && await shareBtn.isEnabled().catch(() => false));
        const probe = await probeReelUploadDOM();
        const nowMs = clock();
        const assessed = classifyReelUploadState({
          ...probe,
          inFlightUploads: inFlightUploads.size,
          nextOrShareEnabled: nextReady || shareReady,
          elapsedMs: nowMs - uploadStartedAt,
          sinceLastNetworkMs: lastUploadActivityAt ? (nowMs - lastUploadActivityAt) : Infinity,
          sawNetworkUpload,
        });
        if (assessed.state === 'failed') {
          stages.exit('upload-media', false, {error: 'reels-video-upload-failed', detail: assessed.detail});
          throw new UserActionError('Reels 视频上传失败（' + assessed.detail + '），已停止，未提交。', 'failed');
        }
        if (assessed.state === 'ready') {
          stableReadyTicks++;
          if (assessed.strong || stableReadyTicks >= 3) {
            readyBtn = nextReady ? nextBtn : shareBtn;
            logger?.info('Reels 视频上传完成', JSON.stringify({taskId: task.id, jobId: id, elapsedMs: nowMs - uploadStartedAt, sawUploadingText, sawNetworkUpload, strong: assessed.strong, detail: assessed.detail}));
            break;
          }
        } else {
          stableReadyTicks = 0;
          if (assessed.state === 'uploading' && REEL_UPLOADING_RE.test(assessed.detail || '')) sawUploadingText = true;
          const progressNote = assessed.detail ? `正在上传并处理 Reels 视频（${assessed.detail}）…` : '正在上传并处理 Reels 视频，请稍候…';
          if (progressNote !== lastProgressMsg && (uploadTicks === 0 || uploadTicks % 3 === 0 || /%/.test(assessed.detail || ''))) {
            lastProgressMsg = progressNote;
            await step(task, page, progressNote);
          }
        }
        await sleep(800);
        uploadTicks++;
      }
      if (!readyBtn) {
        stages.exit('upload-media', false, {error: 'reels-video-upload-timeout'});
        throw new UserActionError('Reels 视频在 300 秒内未完成上传处理，已停止，未提交。', 'failed');
      }
      await step(task, page, 'Reels 视频已上传完成');
      stages.exit('upload-media', true, {reels: true});
    } finally {
      if (typeof page.off === 'function') {
        page.off('request', onUploadReq);
        page.off('requestfinished', onUploadDone);
        page.off('requestfailed', onUploadDone);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('request', onUploadReq);
        page.removeListener('requestfinished', onUploadDone);
        page.removeListener('requestfailed', onUploadDone);
      }
    }
    // V8.1.24: 新版 Reels 创建页的文案框在第一页（视频上方），点“下一页”后可能就没有了 —— 先在第一页填好；
    // 若 Lexical 编辑器忽略 .fill()，自动回退为点击聚焦 + keyboard.insertText。
    let reelCaptionFilled = false;
    const fillReelCaption = async () => {
      if (reelCaptionFilled || !caption.trim()) return reelCaptionFilled;
      const box = await firstVisible(page, REEL_DESC_SELECTOR);
      if (!box) return false;
      await step(task, page, '填写 Reels 文案');
      try {
        await withStageTimeout(box.fill(caption, {timeout: 30000}), PUBLISH_STAGE_TIMEOUTS_MS['fill-caption'], 'fill-caption');
      } catch (error) {
        if (error instanceof TaskCanceled) throw error;
      }
      await sleep(450);
      let typed = await box.evaluate(n => (typeof n.value === 'string' ? n.value : n.innerText) || '').catch(() => '');
      if (!comparableCaption(typed) && typeof page.keyboard?.insertText === 'function') {
        try {
          await click(page, box, '聚焦 Reels 文案输入框');
          await sleep(250);
          await page.keyboard.insertText(caption);
          await sleep(450);
          typed = await box.evaluate(n => (typeof n.value === 'string' ? n.value : n.innerText) || '').catch(() => '');
        } catch (error) {
          if (error instanceof TaskCanceled) throw error;
        }
      }
      reelCaptionFilled = comparableCaption(typed).length > 0;
      logger?.info('Reels 文案填写', JSON.stringify({taskId: task.id, jobId: id, filled: reelCaptionFilled, matched: captionsMatch(typed, caption)}));
      return reelCaptionFilled;
    };
    await fillReelCaption();
    // Advance through Reels Creator steps (typically 1–2 Next clicks) and upload cover whenever available
    let coverUploaded = false;
    for (let wizardStep = 0; wizardStep < 4; wizardStep++) {
      checkCanceled(task);
      if (coverFile && !coverUploaded) {
        for (let coverTry = 0; coverTry < 2 && !coverUploaded; coverTry++) {
          if (coverTry > 0) await sleep(1800);
          try { coverUploaded = await tryUploadReelCover(page, coverFile, task, id); }
          catch (err) {
            if (err instanceof TaskCanceled) throw err;
            logger?.info('Reels 封面上传步骤异常', JSON.stringify({taskId: task.id, jobId: id, attempt: coverTry + 1, error: safeError(err).slice(0, 240)}));
          }
          // 确保任何残余的封面弹窗已关闭，避免遮罩拦截“下一页”
          const leftoverDlg = await findReelCoverDialog(page);
          if (leftoverDlg) await dismissReelCoverDialog(page, leftoverDlg);
        }
        if (coverUploaded) {
          // 封面刚保存后，等待 0.9s 并确认无瞬时上传状态再点“下一页”
          await sleep(900);
          const settleUntil = clock() + 15000;
          while (clock() < settleUntil) {
            checkCanceled(task);
            const pAfterCover = await probeReelUploadDOM();
            if (!REEL_UPLOADING_RE.test(pAfterCover.text || '')) break;
            await sleep(500);
          }
        }
      }
      if (!reelCaptionFilled && caption.trim()) {
        await fillReelCaption();
      }
      const shareBtn = await findReelButton(page, shareRe, 'button', {excludeRe: shareExcludeRe});
      const descBox = await firstVisible(page, REEL_DESC_SELECTOR);
      if (shareBtn && (descBox || reelCaptionFilled || !caption.trim())) break;
      const nextBtn = await findReelButton(page, nextRe);
      if (!nextBtn) break;
      const stepDeadline = clock() + 30000;
      while (!(await nextBtn.isEnabled().catch(() => false)) && clock() < stepDeadline) {
        checkCanceled(task);
        await sleep(500);
      }
      if (await nextBtn.isEnabled().catch(() => false)) {
        await step(task, page, `Reels 进入下一步（${wizardStep + 1}）`);
        try {
          await click(page, nextBtn, 'Reels 下一步');
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
          // 若短暂弹窗遮挡，清理后再试一次
          const stray = await findReelCoverDialog(page);
          if (stray) await dismissReelCoverDialog(page, stray);
          else await sleep(800);
          await click(page, nextBtn, 'Reels 下一步');
        }
        await sleep(1400);
      } else break;
    }
    // Final cover upload attempt on the Reels settings step
    if (coverFile && !coverUploaded) {
      try { coverUploaded = await tryUploadReelCover(page, coverFile, task, id); } catch {}
    }
    // Fill caption verbatim (if it was not already filled on an earlier step)
    stages.enter('fill-caption');
    if (caption.trim() && !reelCaptionFilled) {
      if (!(await fillReelCaption())) {
        stages.exit('fill-caption', false, {error: 'reels-caption-box-not-found'});
        throw new UserActionError('在 Reels 发布页未找到文案输入框，已保留浏览器窗口供你核对。');
      }
    }
    stages.exit('fill-caption', true, {captionLength: caption.length, coverUploaded});
    // Best-effort AI label toggle if enabled for this Reels post
    // V8.1.26: 严格限定匹配“添加 AI 标签”所在单行开关并排除“速推帖子”，绝不误开速推！
    {
      const livePost = state().posts.find(p => p.id === job.post) || null;
      if ((livePost ? livePost.fbAiLabel : job.fbAiLabel) === true || state().settings?.defaultFbAiLabel === true) {
        try {
          let aiSw = null;
          const aiWaitUntil = clock() + 3500;
          while (clock() < aiWaitUntil) {
            checkCanceled(task);
            aiSw = await findOptionSwitch(page, AI_LABEL_BUTTON_RE, {excludeRe: BOOST_POST_EXCLUDE_RE});
            if (aiSw) break;
            await sleep(350);
          }
          if (aiSw) {
            const before = await optionSwitchOn(aiSw);
            if (!before) {
              await step(task, page, '开启 Reels「添加 AI 标签」');
              await click(page, aiSw, '开启 Reels AI 标签');
              await sleep(600);
            }
            const after = await optionSwitchOn(aiSw);
            logger?.info('Reels AI 标签设置', JSON.stringify({taskId: task.id, jobId: id, before, after}));
          } else if (ai) {
            // 引擎 2：若 Facebook 改版导致本地找不到 AI 标签开关，用 AI 视觉定位（硬禁止速推帖子！）
            const aiSwitchHit = await locateTargetWithAI(page, ai, {
              purpose: 'reels-ai-label-switch',
              goal: '在 Facebook Reels 设置页面中，找出「添加 AI 标签 / Add AI label」这一行右侧的滑动开关（如果当前处于关闭状态）。',
              forbidNote: '速推帖子开关、分享到小组、分享到快拍、合拍和使用原声、帖子分享对象',
              forbidRe: new RegExp(BOOST_POST_EXCLUDE_RE.source + '|分享到小组|分享到快拍|合拍|分享对象', 'i'),
              targetTextRe: AI_LABEL_BUTTON_RE,
              logger,
              store,
              jobId: id,
              accountId: a?.id || '',
              accountName: a?.name || '',
            });
            if (aiSwitchHit.ok) {
              await step(task, page, `AI 视觉（${aiSwitchHit.provider || 'AI'}）开启 Reels「添加 AI 标签」`);
              await clickCoordinatesVisibly(page, aiSwitchHit.cx, aiSwitchHit.cy, {settings: state().settings, label: 'AI 定位开启 Reels AI 标签', sleep, showVisualStep});
              await sleep(600);
            }
          } else {
            logger?.info('Reels AI 标签设置', JSON.stringify({taskId: task.id, jobId: id, result: 'switch-not-found'}));
          }
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
          logger?.info('Reels AI 标签设置异常', JSON.stringify({taskId: task.id, jobId: id, error: safeError(err).slice(0, 180)}));
        }
      }
    }
    // If user explicitly configured a cover but we could not locate Facebook's cover uploader,
    // keep the browser open for manual cover upload instead of silently publishing without a cover.
    if (coverFile && !coverUploaded) {
      await step(task, page, 'Reels 视频与文案已填好，请手动上传封面后点击发布');
      setJob(id, {status: 'awaiting_review', error: 'Reels 视频与文案已就绪，但未自动定位到封面上传控件；请在打开的浏览器窗口上传封面并发布，然后回填链接。', identityEvidence: identity.method}, 'Reels 待人工补传封面');
      registerReviewWindow(id, {accountId: a.id, url: (() => { try { return page.url(); } catch { return ''; } })()});
      change(task, {status: 'needs_user', completed: 1, message: 'Reels 视频与文案已填入，请在账号窗口上传封面并点击发布。'});
      return;
    }
    if (!submit) {
      await step(task, page, 'Reels 草稿已准备好，等待人工确认发布');
      setJob(id, {status: 'awaiting_review', error: '', identityEvidence: identity.method}, 'Reels 草稿已准备');
      registerReviewWindow(id, {accountId: a.id, url: (() => { try { return page.url(); } catch { return ''; } })()});
      change(task, {status: 'needs_user', completed: 1, message: 'Reels 草稿已准备完成（' + (coverUploaded ? '已上传封面' : '无自定义封面') + '），请在账号窗口检查并发布。'});
      return;
    }
    stages.enter('verify-submit-ready');
    let shareBtn = await findReelButton(page, shareRe, 'button', {excludeRe: shareExcludeRe});
    let shareCoords = null;
    if (!shareBtn) {
      const scanSubmit = await scanTopLayerTargets(page, {targetTextRe: shareRe});
      const localShare = pickBestLocalTarget(scanSubmit.candidates, shareRe, shareExcludeRe, {preferEnabled: true, preferInModal: false});
      if (localShare && localShare.enabled) {
        shareCoords = {cx: localShare.cx, cy: localShare.cy, via: 'engine1-scan'};
      } else if (ai) {
        const aiShare = await locateTargetWithAI(page, ai, {
          purpose: 'reels-submit-button',
          goal: '在 Facebook Reels 设置页面中，找出最终提交发布这条 Reels 的蓝色主按钮（通常文字为「发帖」「发布」「分享」「Post」「Publish」「Share」）。',
          forbidNote: '速推帖子、分享到小组、分享到快拍、返回、上一步、放弃、关闭、取消',
          forbidRe: /速推|Boost|分享到小组|分享到快拍|帖子分享对象|返回|上一步|放弃|取消|关闭/i,
          targetTextRe: shareRe,
          requireEnabled: true,
          preScanned: scanSubmit,
          logger,
          store,
          jobId: id,
          accountId: a?.id || '',
          accountName: a?.name || '',
        });
        if (aiShare.ok) shareCoords = {cx: aiShare.cx, cy: aiShare.cy, via: 'engine2-ai-' + (aiShare.provider || 'vision')};
      }
    }
    if (!shareBtn && !shareCoords) {
      stages.exit('verify-submit-ready', false, {error: 'reels-share-button-not-found'});
      throw new UserActionError('在 Reels 页面未找到“发布/发帖/分享”按钮，已保留浏览器窗口供你核对。');
    }
    const shareDeadline = clock() + 90000;
    while (true) {
      checkCanceled(task);
      const btnEnabled = shareBtn ? await shareBtn.isEnabled().catch(() => false) : true;
      const probeNow = await probeReelUploadDOM();
      const stillUploading = REEL_UPLOADING_RE.test(probeNow.text || '');
      if (btnEnabled && !stillUploading) break;
      if (clock() > shareDeadline) {
        stages.exit('verify-submit-ready', false, {error: stillUploading ? 'reels-still-uploading-before-submit' : 'reels-share-button-disabled'});
        throw new UserActionError(stillUploading ? 'Reels 视频仍在上传或处理中，发布前等待超时，已停止，未提交。' : 'Reels 发布按钮在 90 秒内不可用，已停止，未提交。');
      }
      await sleep(700);
    }
    await confirmReelsSession(task, page, context, a, '提交 Reels 前');
    stages.exit('verify-submit-ready', true, {reels: true, coverUploaded});
    checkCanceled(task);
    task.submissionAttempted = true;
    task.publishSubmission = {state: 'submitted', confirmed: true, method: 'reels-creator', at: stamp()};
    setJob(id, {status: 'needs_review', submissionAttemptedAt: stamp(), error: '已提交 Reels 发布，正在确认链接与核查结果。'}, 'Reels 发布提交前标记');
    const reelIdsBefore = new Set(existingPageReelIds);
    for (const rid of await page.evaluate(() => [...document.querySelectorAll('a[href*="/reel/"],a[href*="/reels/"]')].map(a => ((a.href || '').match(/\/reels?\/(\d+)/i) || [])[1]).filter(Boolean)).catch(() => [])) {
      reelIdsBefore.add(rid);
    }
    const preSubmitReelBaselineLinks = [...reelIdsBefore].slice(0, 120).map(rid => 'https://www.facebook.com/reel/' + rid + '/');
    setJob(id, {preSubmitBaselineLinks: preSubmitReelBaselineLinks}, 'Reels 记录发布前基线');
    let reelTabCandidates = [];
    // V8.1.28: 严格只监听创建/发布类 GraphQL Mutation（彻底屏蔽首页/列表 Query 里的推荐和历史 Reel），
    // 且无论来自 Mutation 还是专页 Reels 列表，都必须点进该条 Reel 详情页核对“本专页作者 + 本条文案”后才保存！
    let capturedMutationLink = '';
    const onReelResponse = async (res) => {
      if (capturedMutationLink) return;
      try {
        const resUrl = String(res.url?.() || '');
        if (!/facebook\.com\/api\/graphql/i.test(resUrl) || Number(res.status?.()) !== 200) return;
        const postData = String(res.request?.()?.postData?.() || '');
        const body = await res.text().catch(() => '');
        const created = extractCreatedReelLinkFromGraphql(postData, body, reelIdsBefore);
        if (created) {
          capturedMutationLink = created;
          logger?.info('Reels 发布接口捕获候选链接', JSON.stringify({taskId: task.id, jobId: id, link: created}));
        }
      } catch {}
    };
    if (typeof page.on === 'function') page.on('response', onReelResponse);
    const verifyCandidateReel = async (candidateUrl, source, {retries = 2} = {}) => {
      const rid = reelIdOf(candidateUrl);
      if (!rid) return null;
      const cleanUrl = 'https://www.facebook.com/reel/' + rid + '/';
      const isBrandNewId = !reelIdsBefore.has(rid);
      for (let attempt = 1; attempt <= retries; attempt++) {
        checkCanceled(task);
        try {
          if (reelIdOf(pageUrlOf(page)) !== rid) {
            await step(task, page, '点进刚发布的 Reels 帖文核对并采集链接…');
            await page.goto(cleanUrl, {waitUntil: 'domcontentloaded', timeout: 30000});
          }
          await sleep(1600);
          ensureOfficial(page);
          await expandReelCaptionIfTruncated(page);
          const ev = await inspectOpenedReelPage(page, pageEntity, caption, {isBrandNewId});
          logger?.info('Reels 候选链接核验', JSON.stringify({taskId: task.id, jobId: id, source, attempt, link: cleanUrl, isBrandNewId, authorOk: ev.authorOk, captionOk: ev.captionOk, verified: ev.verified}));
          if (ev.verified) return cleanUrl;
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
        }
        if (attempt < retries) await sleep(2000);
      }
      return null;
    };
    let reelLink = '';
    try {
      await step(task, page, '点击发布 Reels');
      if (shareBtn) await click(page, shareBtn, '发布 Reels');
      else await clickCoordinatesVisibly(page, shareCoords.cx, shareCoords.cy, {settings: state().settings, label: '发布 Reels', sleep, showVisualStep});
      // 阶段 1：等待最多 12 秒看创建 Mutation 或页面直接跳转到新发布的 /reel/<newId>/（绝不抓首页推荐链接！）
      let directRedirectLink = '';
      const submitStartedAt = clock(), waitMutationUntil = submitStartedAt + 12000;
      while (clock() < waitMutationUntil) {
        checkCanceled(task);
        await sleep(1000);
        if (capturedMutationLink) break;
        const curUrl = pageUrlOf(page);
        const curRid = reelIdOf(curUrl);
        if (curRid && !reelIdsBefore.has(curRid)) {
          directRedirectLink = 'https://www.facebook.com/reel/' + curRid + '/';
          break;
        }
        if (!/\/reels?\/create/i.test(curUrl) && clock() - submitStartedAt >= 4000) break;
      }
      // 阶段 2：若捕获到创建 Mutation 或直跳链接，点进去核对作者+正文
      const immediateCandidates = [...new Set([capturedMutationLink, directRedirectLink].filter(Boolean))];
      for (const cand of immediateCandidates) {
        const verified = await verifyCandidateReel(cand, cand === capturedMutationLink ? 'create-mutation' : 'direct-redirect', {retries: 2});
        if (verified) { reelLink = verified; break; }
      }
      // 阶段 3：直接回到本专页自己的 Reels 列表（绝不乱点首页），找到刚发出的新 Reel 点进去核对并采集链接
      // V8.1.63: 延长 Reels 转码等待上限至 3 分钟（180s），并在等待超过 45 秒后穿插查询 /notifications/，大幅减少误落待核查。
      if (!reelLink) {
        const pollStartedAt = clock();
        const pollDeadline = pollStartedAt + 180000;
        const triedIds = new Set(immediateCandidates.map(reelIdOf).filter(Boolean));
        let round = 0;
        let lastNotifProbeAt = 0;
        while (clock() < pollDeadline && !reelLink) {
          checkCanceled(task);
          round++;
          const waitedSec = Math.round((clock() - submitStartedAt) / 1000);
          try {
            await step(task, page, `前往本专页 Reels 列表查找刚发布的帖文（第 ${round} 次，已等待 ${waitedSec} 秒）…`);
            await page.goto(myReelsTabUrl, {waitUntil: 'domcontentloaded', timeout: 30000});
            await sleep(2200);
            ensureOfficial(page);
            if (capturedMutationLink && !triedIds.has(reelIdOf(capturedMutationLink))) {
              triedIds.add(reelIdOf(capturedMutationLink));
              const verified = await verifyCandidateReel(capturedMutationLink, 'create-mutation-late', {retries: 2});
              if (verified) { reelLink = verified; break; }
            }
            const gridLinks = await collectMainReelLinks(page);
            const brandNewLinks = gridLinks.filter(href => !reelIdsBefore.has(reelIdOf(href)));
            if (brandNewLinks.length) reelTabCandidates = brandNewLinks.slice(0, 3);
            // 若发布前拿到了历史基线，只核验新增的 Reel；若基线为空且有文案，最多只核验本专页顶部最新 2 条（且必须作者+文案双匹配）
            const toInspect = brandNewLinks.length
              ? brandNewLinks.slice(0, 3)
              : (reelIdsBefore.size === 0 && comparableCaption(caption) ? gridLinks.slice(0, 2) : []);
            for (const href of toInspect) {
              const rid = reelIdOf(href);
              if (!rid || triedIds.has(rid)) continue;
              triedIds.add(rid);
              const verified = await verifyCandidateReel(href, brandNewLinks.length ? 'page-reels-tab-new' : 'page-reels-tab-top', {retries: 2});
              if (verified) { reelLink = verified; break; }
            }
            if (!reelLink && clock() - submitStartedAt >= 45000 && clock() - lastNotifProbeAt >= 30000) {
              lastNotifProbeAt = clock();
              const notifHit = await probePageVideoNotification(task, {
                context, jobMatch: job, pageEntity, beforeLinks: preSubmitReelBaselineLinks, caption, captionWithoutPromo: job.caption || '', maxAgeMinutes: 20,
              }).catch(() => null);
              if (notifHit?.link) {
                const verified = await verifyCandidateReel(notifHit.link, 'notifications-reel', {retries: 2});
                if (verified) { reelLink = verified; break; }
              }
            }
          } catch (err) {
            if (err instanceof TaskCanceled) throw err;
          }
          if (!reelLink && clock() < pollDeadline) await sleep(round <= 6 ? 5000 : 8000);
        }
      }
    } finally {
      if (typeof page.off === 'function') page.off('response', onReelResponse);
      else if (typeof page.removeListener === 'function') page.removeListener('response', onReelResponse);
    }
    if (!reelLink) {
      setJob(id, {status: 'needs_review', error: 'Reels 已提交发布（Facebook 正在后台转码），暂未在本专页 Reels 列表核验到匹配文案的新链接（已拒绝写入无关或旧链接）；请稍后点“重新核查链接”，不会重复发布。', reviewCandidates: reelTabCandidates.map(link => ({link, source: 'reels-tab-newest', recent: false, authorMatched: false, mediaCount: 0}))}, 'Reels 已提交待核查链接');
      registerReviewWindow(id, {accountId: a.id, url: myReelsTabUrl});
      change(task, {status: 'needs_user', completed: 1, message: 'Reels 已提交发布，Facebook 正在后台转码，未保存无关链接，请稍后核查链接（不会重发）。'});
      return;
    }
    await completePublishedPost(task, id, {page, link: reelLink, method: 'reels-creator', pageEntity, caption, file, files, accountId: a.id});
  }
  async function getComposer(page, task) {
    const activeAccId = task?.postingAccountId || task?.accountId || '';
    const activeAccName = activeAccId ? ((state().accounts || []).find(x => x.id === activeAccId)?.name || '') : '';
    const preRestrict = await probePageAccountRestriction(page, {task, accountId: activeAccId, allowAI: false});
    if (preRestrict.restricted) {
      throw new UserActionError('账号受限已进入冷却期：' + preRestrict.matched, 'account_restricted');
    }
    let editor = await firstVisible(page, SELECTORS.editor);
    if (!editor) {
      let open = await visibleRole(page, 'button', SELECTORS.createNames);
      // Prefer searching inside [role="main"] first so nav/sidebar buttons do not crowd out the composer prompt.
      if (!open && typeof page.locator === 'function') {
        const mainRegion = page.locator('[role="main"]').first();
        if (await mainRegion.count().catch(() => 0) > 0) {
          open = await findControlByText(page, {roles: ['button', 'textbox'], labels: CREATE_POST_LABELS, scope: mainRegion, allowTie: true});
        }
      }
      // The role+name lookup is the fast path; when Facebook renames the
      // button, fall back to matching its visible wording instead.
      if (!open) open = await findControlByText(page, {roles: ['button', 'textbox'], labels: CREATE_POST_LABELS, allowTie: true});
      if (!open && ai && !launchContext) {
        const stuckCheck = await probePageAccountRestriction(page, {task, accountId: activeAccId, allowAI: true, contextNote: '找不到创建帖文按钮'});
        if (stuckCheck.restricted) throw new UserActionError('账号受限已进入冷却期：' + stuckCheck.matched, 'account_restricted');
        if (task) await step(task, page, '常规方式未找到发帖入口，启动 AI 视觉定位创建帖文按钮…');
        const aiOpen = await locateTargetWithAI(page, ai, {
          purpose: '定位创建帖文输入框',
          goal: '当前在 Facebook 专页或小组页面，请找出用于创建新帖子的输入框按钮（通常写着「写点什么」「分享新鲜事」「你在想什么」「Write something」「Create a public post」）。',
          forbidNote: '搜索栏、评论框、直播、速推帖子、退出登录、关闭',
          forbidRe: /搜索|Search|评论|Comment|直播|Live|速推|Boost|退出登录|Log\s*out/i,
          logger,
          store,
          jobId: task?.jobId || '',
          accountId: activeAccId,
          accountName: activeAccName,
        });
        if (aiOpen?.ok) {
          await clickCoordinatesVisibly(page, aiOpen.cx, aiOpen.cy, {settings: state().settings, label: 'AI 视觉点击创建帖文', sleep, showVisualStep});
          for (let i = 0; i < 24; i++) { checkCanceled(task || {}); editor = await firstVisible(page, SELECTORS.editor); if (editor) break; await sleep(250); }
        }
      }
      if (!editor) {
        if (!open) throw new UserActionError('无法找到发帖编辑器，请在账号窗口中确认专页身份并打开“创建帖子”。');
        if (task) await step(task, page, '点击创建帖文');
        try {
          await click(page, open, '点击创建帖文');
        } catch (clickErr) {
          if (clickErr instanceof TaskCanceled) throw clickErr;
          // V8.1.32: 点击被弹窗遮挡或超时时（例如弹出「在你的移动设备上打开 Facebook 以验证你的身份」），
          // 立即检测是否触发账号受限弹窗；若只是普通遮挡弹窗则借助 AI 关闭并重试。
          const postClickCheck = await probePageAccountRestriction(page, {task, accountId: activeAccId, allowAI: true, contextNote: '点击创建帖文超时或被弹窗遮挡：' + String(clickErr?.message || '').slice(0, 120)});
          if (postClickCheck.restricted) {
            throw new UserActionError('账号受限已进入冷却期：' + postClickCheck.matched, 'account_restricted');
          }
          if (postClickCheck.dismissedPopup) {
            await click(page, open, '关闭遮挡后重试点击创建帖文');
          } else if (ai && !launchContext) {
            if (task) await step(task, page, '常规点击创建帖文受阻，请求 AI 视觉辅助点击…');
            const aiRetry = await locateTargetWithAI(page, ai, {
              purpose: '点击创建帖文（卡顿兜底）',
              goal: '请找出页面上用于创建/发布新帖子的输入框按钮（如「写点什么」「分享新鲜事」「Write something」）。',
              forbidNote: '搜索栏、评论框、直播、速推帖子、退出登录',
              forbidRe: /搜索|Search|评论|Comment|直播|Live|速推|Boost|退出登录|Log\s*out/i,
              logger,
              store,
              jobId: task?.jobId || '',
              accountId: activeAccId,
              accountName: activeAccName,
            });
            if (aiRetry?.ok) {
              await clickCoordinatesVisibly(page, aiRetry.cx, aiRetry.cy, {settings: state().settings, label: 'AI 视觉兜底点击创建帖文', sleep, showVisualStep});
            } else {
              throw clickErr;
            }
          } else {
            throw clickErr;
          }
        }
        for (let i=0;i<24;i++) { checkCanceled(task || {}); editor=await firstVisible(page,SELECTORS.editor); if(editor)break; await sleep(250); }
      }
    }
    if (!editor) {
      const afterOpenCheck = await probePageAccountRestriction(page, {task, accountId: activeAccId, allowAI: true, contextNote: '点击创建帖文后编辑器仍未打开'});
      if (afterOpenCheck.restricted) {
        throw new UserActionError('账号受限已进入冷却期：' + afterOpenCheck.matched, 'account_restricted');
      }
      throw new UserActionError('发帖编辑器尚未打开，请在账号窗口继续操作。');
    }
    const dialog = editor.locator('xpath=ancestor::*[@role="dialog"][1]');
    if (await dialog.count() !== 1) throw new UserActionError('无法唯一确认发布对话框。');
    return {editor, dialog};
  }
  // V8.1.23/V8.1.24/V8.1.52: Facebook 编辑器里的「AI 标签」（标记你的内容）与专页「WhatsApp 按钮」。
  // 尽力而为：找不到控件自动还原主编辑器并继续发布；小组帖文自动忽略 WhatsApp；绝不点击“发布”。
  const AI_LABEL_BUTTON_RE = /AI\s*(?:标签|標籤|label|info|信息|資訊|oznak|ознак)|添加\s*AI\s*(?:标签|標籤|label|info)|标记你的内容|標記你的內容|Label\s*your\s*content|Add\s*AI\s*label|Označi\s*svoj\s*sadržaj/i;
  const AI_LABEL_ON_RE = /[:：]\s*(?:开|開|on|已开启|已開啟|uključeno|укључено)\s*$/i;
  const OPTION_DONE_RE = /^(?:知道了|完成|保存|储存|儲存|确定|確定|Done|Got it|Save|OK|Apply|应用|套用|Gotovo|Готово|Sačuvaj|Сачувај|Primeni|Примени)$/i;
  const OPTION_BACK_RE = /^(?:返回|Back|Go\s*back|返回创建帖子|返回發佈|返回发帖|Nazad|Назад)$/i;
  const OPTION_CLOSE_SUBPANEL_RE = /返回|Back|Go\s*back|关闭|關閉|Close|Nazad|Назад/i;
  const MORE_OPTIONS_RE = /^(?:更多|更多选项|更多選項|更多操作|更多功能|发帖设置|發帖設置|帖子设置|帖子設置|贴文设置|貼文設置|视频选项|影片選項|添加到你的帖子|添加内容到帖子|其他|More|More options|More actions|Post settings|Video options|Add to your post|Other|Više|Još|Још|Više opcija|Још опција)$/i;
  async function controlLabel(loc) { try { return String((await loc.getAttribute('aria-label')) || (await loc.innerText({timeout: 1500})) || '').trim(); } catch { return ''; } }
  // V8.1.26/V8.1.52: 按开关自身标签或仅包含这一个开关的“单行容器”匹配，绝不再用整个 [role="main"] 文本
  // 匹配多个开关（避免把“速推帖子”误判为“添加 AI 标签”）；兼容 switch/checkbox/menuitemcheckbox。
  async function findOptionSwitch(page, nameRe, {excludeRe = BOOST_POST_EXCLUDE_RE} = {}) {
    const found = page.locator('[role="dialog"] [role="switch"], [role="dialog"] input[type="checkbox"], [role="dialog"] [role="checkbox"], [role="dialog"] [role="menuitemcheckbox"], [role="main"] [role="switch"], [role="main"] input[type="checkbox"], [role="main"] [role="checkbox"]');
    const n = Math.min(await found.count().catch(() => 0), 30);
    const items = [];
    for (let i = 0; i < n; i++) {
      const el = found.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const info = await el.evaluate(node => {
        const readIds = attr => String(node.getAttribute(attr) || '').split(/\s+/).filter(Boolean)
          .map(id => String(document.getElementById(id)?.innerText || '').trim()).filter(Boolean).join(' ');
        const lblEl = node.closest('label');
        const lblText = lblEl && lblEl.querySelectorAll('[role="switch"],input[type="checkbox"],[role="checkbox"],[role="menuitemcheckbox"]').length === 1
          ? String(lblEl.innerText || '').trim() : '';
        const ownLabel = [node.getAttribute('aria-label') || '', readIds('aria-labelledby'), readIds('aria-describedby'), lblText].filter(Boolean).join(' ').trim();
        const panel = node.closest('[role="dialog"],[role="main"]');
        const panelSwitches = panel ? panel.querySelectorAll('[role="switch"],input[type="checkbox"],[role="checkbox"],[role="menuitemcheckbox"]').length : 0;
        let rowText = '';
        let cur = node.parentElement;
        for (let depth = 0; depth < 8 && cur && cur !== panel && cur !== document.body; depth++) {
          const cnt = cur.querySelectorAll('[role="switch"],input[type="checkbox"],[role="checkbox"],[role="menuitemcheckbox"]').length;
          if (cnt !== 1) break;
          const t = String(cur.innerText || '').replace(/\s+/g, ' ').trim();
          if (t && t.length <= 280) rowText = t;
          cur = cur.parentElement;
        }
        const containerText = panel ? String(panel.innerText || '').slice(0, 800) : '';
        return {ownLabel, rowText, containerText, containerSingleSwitch: panelSwitches === 1};
      }).catch(() => null);
      if (!info) continue;
      items.push({el, ...info});
    }
    const picked = selectOptionSwitchCandidate(items, nameRe, excludeRe);
    return picked ? picked.candidate.el : null;
  }
  async function optionSwitchOn(el) { return el.evaluate(n => n.getAttribute('aria-checked') === 'true' || n.checked === true || n.getAttribute('aria-pressed') === 'true').catch(() => false); }
  async function toggleOptionSwitchOn(page, sw, label) {
    if (await optionSwitchOn(sw)) return true;
    await click(page, sw, label);
    await sleep(500);
    if (await optionSwitchOn(sw)) return true;
    // 部分 Facebook 布局中 click 绑定在父级 label / 行容器或 checkbox 输入框上，尝试二次安全切换。
    try {
      const parentLabel = sw.locator('xpath=ancestor::label[1]');
      if (await parentLabel.count().catch(() => 0) === 1 && await parentLabel.isVisible().catch(() => false)) {
        await click(page, parentLabel, label + '（点击标签行）');
        await sleep(450);
        if (await optionSwitchOn(sw)) return true;
      }
    } catch {}
    try {
      await sw.focus?.();
      await page.keyboard?.press('Space');
      await sleep(450);
      if (await optionSwitchOn(sw)) return true;
    } catch {}
    return await optionSwitchOn(sw);
  }
  async function closeOptionPanel(page, composer = null) {
    const topDialog = page.locator('[role="dialog"]').last();
    const roots = [topDialog, page];
    for (const root of roots) {
      const done = await visibleRole(root, 'button', OPTION_DONE_RE);
      if (done) { await click(page, done, '确认发布选项'); await sleep(650); return true; }
    }
    for (const root of roots) {
      const back = await visibleRole(root, 'button', OPTION_BACK_RE);
      if (back) { await click(page, back, '返回发帖编辑器'); await sleep(650); return true; }
    }
    // 兜底：若子面板只提供带 aria-label 的返回/关闭按钮，绝不点击主编辑器对话框自带的关闭按钮。
    try {
      const dialogCount = await page.locator('[role="dialog"]').count().catch(() => 0);
      const btn = await scanOptionControl(topDialog, OPTION_CLOSE_SUBPANEL_RE);
      if (btn) {
        const lbl = await controlLabel(btn);
        const isOnlyMainClose = dialogCount <= 1 && /^(?:关闭|關閉|Close)$/i.test(lbl);
        if (!isOnlyMainClose) {
          await click(page, btn, '退出发帖选项子面板');
          await sleep(650);
          return true;
        }
      }
      if (dialogCount > 1 && composer && !(await composer.editor.isVisible().catch(() => false))) {
        await page.keyboard?.press('Escape');
        await sleep(500);
        return true;
      }
    } catch {}
    return false;
  }
  async function restoreComposerEditor(page, composer, maxSteps = 3) {
    for (let i = 0; i < maxSteps; i++) {
      if (await composer.editor.isVisible().catch(() => false)) return true;
      const closed = await closeOptionPanel(page, composer);
      if (!closed) break;
    }
    return await composer.editor.isVisible().catch(() => false);
  }
  async function scanOptionControl(root, nameRe) {
    for (const role of ['button', 'menuitem', 'listitem']) {
      const exact = await visibleRole(root, role, nameRe);
      if (exact) return exact;
    }
    if (typeof root.locator !== 'function') return null;
    const items = root.locator('[role="button"],button,[role="menuitem"],[role="listitem"]');
    const n = Math.min(await items.count().catch(() => 0), 96);
    for (let i = 0; i < n; i++) {
      const el = items.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      const label = await controlLabel(el);
      if (!label || label.length > 90 || SELECTORS.submitNames.test(label)) continue;
      if (nameRe.test(label)) return el;
    }
    return null;
  }
  async function findOptionButton(page, composer, nameRe, label) {
    let btn = await scanOptionControl(composer.dialog, nameRe);
    if (btn) return {btn, openedMore: false};
    const more = await scanOptionControl(composer.dialog, MORE_OPTIONS_RE);
    if (!more) return {btn: null, openedMore: false};
    await click(page, more, '展开更多发帖选项（' + label + '）');
    await sleep(850);
    const findInOverlays = async () => {
      const topMenu = page.locator('[role="menu"]').last();
      if ((await topMenu.count().catch(() => 0)) > 0) {
        const hit = await scanOptionControl(topMenu, nameRe);
        if (hit) return hit;
      }
      const topDialog = page.locator('[role="dialog"]').last();
      return (await scanOptionControl(topDialog, nameRe)) || (await scanOptionControl(page, nameRe));
    };
    const topDialog = page.locator('[role="dialog"]').last();
    btn = await findInOverlays();
    if (!btn) {
      // 部分小组编辑器里「AI 标签」位于「添加到你的帖子」列表下方，尝试在子面板内部温和滚动一次。
      await topDialog.evaluate(d => {
        const scroller = [...d.querySelectorAll('div')].find(el => el.scrollHeight > el.clientHeight + 40 && getComputedStyle(el).overflowY !== 'visible') || d;
        scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + 420);
      }).catch(() => {});
      await sleep(350);
      btn = await findInOverlays();
    }
    if (!btn) {
      // 关键：在「更多」子面板中未找到该选项时，必须先退回主编辑器，绝不能把编辑器留在子面板里导致发布中断！
      await restoreComposerEditor(page, composer, 2);
      return {btn: null, openedMore: false};
    }
    return {btn, openedMore: true};
  }
  async function enableComposerAiLabel(task, page, composer) {
    const AI_SW_RE = /AI|标记你的内容|標記你的內容|label\s*your\s*content/i;
    // 情况 0：部分布局里编辑器已经直接渲染了 AI 标签开关，直接打开即可。
    const directSw = await findOptionSwitch(page, AI_SW_RE);
    if (directSw) {
      await step(task, page, '开启 Facebook「AI 标签」');
      const ok = await toggleOptionSwitchOn(page, directSw, '打开 AI 标签开关');
      return ok ? 'on' : 'switch-not-toggled';
    }
    const found = await findOptionButton(page, composer, AI_LABEL_BUTTON_RE, 'AI 标签');
    const btn = found?.btn || null;
    if (!btn) return 'button-not-found';
    const beforeLabel = await controlLabel(btn);
    if (AI_LABEL_ON_RE.test(beforeLabel)) {
      if (found.openedMore) await restoreComposerEditor(page, composer, 2);
      return 'already-on';
    }
    await step(task, page, '开启 Facebook「AI 标签」');
    await click(page, btn, '打开 AI 标签设置');
    await sleep(500);
    // 情况 1：部分小组编辑器直接点击「AI 标签：关」胶囊即可就地切换为「AI 标签：开」
    if (await composer.editor.isVisible().catch(() => false)) {
      const pillAfter = await scanOptionControl(composer.dialog, AI_LABEL_BUTTON_RE);
      if (pillAfter && AI_LABEL_ON_RE.test(await controlLabel(pillAfter))) return 'on';
    }
    // 情况 2：打开了「AI 标签」设置子面板/弹窗 —— 轮询最多 3.6 秒等待开关渲染，防止重视频上传后动画延迟漏检
    let sw = null;
    const waitUntil = clock() + 3600;
    while (clock() < waitUntil) {
      checkCanceled(task);
      sw = await findOptionSwitch(page, AI_SW_RE);
      if (sw) break;
      await sleep(300);
    }
    let result = 'switch-not-found';
    if (sw) {
      const turnedOn = await toggleOptionSwitchOn(page, sw, '打开 AI 标签开关');
      result = turnedOn ? 'on' : 'switch-not-toggled';
    }
    await restoreComposerEditor(page, composer, 3);
    // 回到主编辑器后，二次确认小组编辑器顶部的「AI 标签：开」胶囊状态
    if (result !== 'on' && await composer.editor.isVisible().catch(() => false)) {
      const pillFinal = await scanOptionControl(composer.dialog, AI_LABEL_BUTTON_RE);
      if (pillFinal && AI_LABEL_ON_RE.test(await controlLabel(pillFinal))) result = 'on';
    }
    return result;
  }
  async function enableComposerWhatsapp(task, page, composer) {
    const WA = /WhatsApp/i;
    const found = await findOptionButton(page, composer, WA, 'WhatsApp');
    const btn = found?.btn || null;
    if (!btn) return 'not-available-skipped';
    await step(task, page, '添加 WhatsApp 按钮');
    await click(page, btn, '添加 WhatsApp 按钮');
    await sleep(700);
    let sw = null;
    const waitUntil = clock() + 2400;
    while (clock() < waitUntil) {
      checkCanceled(task);
      sw = await findOptionSwitch(page, WA);
      if (sw) break;
      if (await composer.editor.isVisible().catch(() => false)) break;
      await sleep(300);
    }
    if (sw) await toggleOptionSwitchOn(page, sw, '打开 WhatsApp 按钮开关');
    await restoreComposerEditor(page, composer, 3);
    const text = await composer.dialog.innerText({timeout: 2000}).catch(() => '');
    return WA.test(text) ? 'added' : 'clicked-unverified';
  }
  async function applyComposerPublishOptions(task, page, composer, {aiLabel = false, whatsapp = false, isGroup = false} = {}) {
    const out = {aiLabel: aiLabel ? 'pending' : 'off', whatsapp: whatsapp ? (isGroup ? 'ignored-group' : 'pending') : 'off'};
    if (aiLabel) { try { out.aiLabel = await enableComposerAiLabel(task, page, composer); } catch (error) { if (error instanceof TaskCanceled) throw error; out.aiLabel = 'error:' + safeError(error).slice(0, 160); await restoreComposerEditor(page, composer, 2).catch(() => {}); } }
    if (whatsapp && !isGroup) { try { out.whatsapp = await enableComposerWhatsapp(task, page, composer); } catch (error) { if (error instanceof TaskCanceled) throw error; out.whatsapp = 'error:' + safeError(error).slice(0, 160); await restoreComposerEditor(page, composer, 2).catch(() => {}); } }
    const note = [
      aiLabel ? 'AI 标签：' + ({on: '已开启', 'already-on': '已开启'}[out.aiLabel] || '未能自动开启（' + out.aiLabel + '）') : '',
      (whatsapp && out.whatsapp !== 'ignored-group' && out.whatsapp !== 'not-available-skipped')
        ? 'WhatsApp 按钮：' + ({added: '已添加'}[out.whatsapp] || '未能确认（' + out.whatsapp + '）')
        : '',
    ].filter(Boolean).join('；');
    if (note) await step(task, page, note);
    return out;
  }
  async function verifyComposer(dialog, context, expectedPage) {
    const evidence = await dialog.evaluate(scanComposer);
    const cookies = await context.cookies('https://www.facebook.com/'); evidence.activePageId = cookies.find(c => c.name === 'i_user')?.value || '';
    const result=composerIdentity(evidence, expectedPage);
    logger?.info('发帖身份核对',JSON.stringify({expectedId:expectedPage.id,expectedURL:expectedPage.url||'',activePageId:evidence.activePageId,authorLinks:(evidence.authorLinks||[]).slice(0,12),authorNames:(evidence.authorNames||[]).slice(0,12),method:result.method,verified:result.verified}));
    return result;
  }
  const ACCOUNT_MENU_SELECTOR = '[aria-label="Account"],[aria-label="Your account"],[aria-label="Your profile"],[aria-label="你的账号"],[aria-label="你的帳號"],[aria-label="你的个人主页"],[aria-label="你的个人资料"],[aria-label="你的個人檔案"],[aria-label="账户"],[aria-label="账号"],[aria-label="帳號"],[aria-label="Налог"],[aria-label="Ваш налог"],[aria-label="Профил"],[aria-label="Твој профил"],[aria-label="Профил и означавање"],[aria-label="Nalog"],[aria-label="Vaš nalog"],[aria-label="Profil"],[aria-label="Tvoj profil"],[aria-label="Vaš profil"],[aria-label="Profil i označavanje"]';
  async function openAccountMenu(page, task) {
    async function locateMenu() {
      const labelled = page.locator(ACCOUNT_MENU_SELECTOR);
      const candidates = [];
      for (let i = 0; i < Math.min(await labelled.count(), 20); i++) {
        const item = labelled.nth(i);
        if (!await item.isVisible().catch(() => false)) continue;
        // The aria-label may belong to an SVG inside the clickable button.
        if (typeof item.evaluate === 'function' && typeof item.locator === 'function') {
          const isControl = await item.evaluate(el => !!el.matches('button,[role="button"],a[href]')).catch(() => false);
          if (!isControl) {
            const parent = item.locator('xpath=ancestor::*[self::button or @role="button" or self::a[@href]][1]');
            if (await parent.count() === 1 && await parent.isVisible().catch(() => false)) candidates.push(parent);
            continue;
          }
        }
        candidates.push(item);
      }
      // Trial clicks verify hit testing without actually clicking or bypassing overlays.
      for (const candidate of candidates) {
        if (typeof candidate.evaluate !== 'function') return candidate;
        try { await candidate.click({trial: true, timeout: 1500}); return candidate; } catch {}
      }
      return null;
    }
    let menu = await locateMenu();
    if (!menu && task) { await clearPopups(task, page); menu = await locateMenu(); }
    return menu;
  }
  // Click the account avatar button. A popup can slide over it after the
  // trial click in openAccountMenu, so a blocked click is cleared once and
  // retried; if the menu is already open the retry is skipped, or the
  // click would toggle it shut.
  async function clickAccountMenuButton(page, task, menu, label) {
    try { await click(page, menu, label); return; }
    catch (error) {
      if (error instanceof TaskCanceled) throw error;
      await clearPopups(task, page);
      if (await isClassicMenuOpen(page) || await waitForIdentityDialog(page, 500)) return;
      await click(page, menu, label);
    }
  }
  // The i_user cookie is the session's current identity: a Page ID while
  // acting as a Page, the personal account ID otherwise.
  async function identityCookieId(context) {
    const cookies = await context.cookies('https://www.facebook.com/');
    return cookies.find(c => c.name === 'i_user')?.value || '';
  }
  async function personalIdentityId(context) {
    const cookies=await context.cookies('https://www.facebook.com/');
    return cookies.find(c=>c.name==='c_user')?.value || '';
  }
  async function waitForIdentityCookie(context, id, timeoutMs) {
    const attempts = Math.max(1, Math.ceil(timeoutMs / 500));
    for (let i = 0; i < attempts; i++) {
      if (await identityCookieId(context) === String(id)) return true;
      if (i < attempts - 1) await sleep(500);
    }
    return false;
  }
  // The identity switcher is a modal dialog ("你的个人主页和公共主页" /
  // "Your profile and Pages") rendered as a portal at the end of the DOM.
  // Reading links across the whole page never reaches it: a Facebook page
  // has hundreds of links before the dialog, and the dialog's rows are
  // often not links at all. Scope every read to the dialog itself.
  const IDENTITY_DIALOG_SELECTOR = '[role="dialog"]:has-text("你的个人主页和公共主页"),[role="dialog"]:has-text("你的個人主頁和公共主頁"),[role="dialog"]:has-text("所有个人主页"),[role="dialog"]:has-text("所有公共主页"),[role="dialog"]:has-text("所有主页"),[role="dialog"]:has-text("所有主頁"),[role="dialog"]:has-text("选择个人主页"),[role="dialog"]:has-text("选择主页"),[role="dialog"]:has-text("Your profile and Pages"),[role="dialog"]:has-text("All profiles"),[role="dialog"]:has-text("Select profile"),[role="dialog"]:has-text("Твој профил и странице"),[role="dialog"]:has-text("Изабери профил"),[role="dialog"]:has-text("Сви профили"),[role="dialog"]:has-text("Tvoj profil i stranice"),[role="dialog"]:has-text("Vaš profil i stranice"),[role="dialog"]:has-text("Izaberi profil"),[role="dialog"]:has-text("Svi profili"),[role="dialog"]:has-text("Твой профиль и Страницы"),[role="dialog"]:has-text("切换身份"),[role="dialog"]:has-text("Switch profile")';
  async function waitForIdentityDialog(page, timeoutMs, {stopOnClassicMenu = false} = {}) {
    const attempts = Math.max(1, Math.ceil(timeoutMs / 250));
    let classicSeen = 0;
    for (let i = 0; i < attempts; i++) {
      try {
        const dialog = page.locator(IDENTITY_DIALOG_SELECTOR);
        const count=await dialog.count().catch(() => 0);
        const start = Math.max(0, count - 12);
        for(let n=count-1;n>=start;n--) {
          const candidate=typeof dialog.nth==='function'?dialog.nth(n):typeof dialog.first==='function'?dialog.first():dialog;
          if(await candidate.isVisible().catch(()=>false))return candidate;
        }
      } catch {}
      if (stopOnClassicMenu && i >= 2) {
        try {
          if (await isClassicMenuOpen(page) && ++classicSeen >= 1) return null;
        } catch {}
      }
      if (i < attempts - 1) await sleep(250);
    }
    return null;
  }
  async function findFallbackIdentityDialog(page) {
    if (!page || typeof page.locator !== 'function') return null;
    try {
      const dialogs = page.locator('[role="dialog"]');
      const total = await dialogs.count().catch(() => 0);
      const start = Math.max(0, total - 24);
      for (let i = total - 1; i >= start; i--) {
        const cand = typeof dialogs.nth === 'function' ? dialogs.nth(i) : dialogs.first?.() || dialogs;
        if (!await cand.isVisible().catch(() => false)) continue;
        const hasInput = await cand.locator?.('input')?.count().catch(() => 0) || 0;
        const hasImgs = await cand.locator?.('img,svg image')?.count().catch(() => 0) || 0;
        if (hasInput > 0 || hasImgs >= 2) return cand;
      }
    } catch {}
    return null;
  }
  async function readActiveSurfaceIdentity(page) {
    if (!page || typeof page.evaluate !== 'function') return null;
    try {
      const {facebookProfileId} = require('./browser-selectors.cjs');
      const raw = await page.evaluate(() => {
        if (typeof document === 'undefined' || !document.body) return null;
        const isVis = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) return false;
          const st = getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        };
        const composerCandidates = [];
        const mainNodes = document.querySelectorAll('[role="main"] [role="button"], [role="main"] [role="textbox"]');
        for (let i = 0; i < Math.min(mainNodes.length, 40); i++) {
          const el = mainNodes[i];
          if (!isVis(el)) continue;
          const txt = String(el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (txt.length >= 4 && txt.length <= 160) composerCandidates.push(txt);
        }
        let navProfile = null;
        let hasPageTools = false;
        const navTextParts = [];
        const navLinks = document.querySelectorAll('[role="navigation"] a[href], nav a[href]');
        const skipPathRe = /^\/(?:groups|friends|watch|marketplace|notifications|messages|bookmarks|ads|ad_center|business|professional_dashboard|pages|gaming|events|memories|saved|feeds|reels|stories|settings|help|privacy|search|login|checkpoint)(?:\/|$)/i;
        for (let i = 0; i < Math.min(navLinks.length, 60); i++) {
          const a = navLinks[i];
          if (!isVis(a)) continue;
          const r = a.getBoundingClientRect();
          if (r.left > 380 || r.top < 36) continue;
          const txt = String(a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().split('\n')[0].trim();
          if (txt) navTextParts.push(txt);
          if (!navProfile && r.top <= 260 && txt && txt.length <= 120) {
            const href = a.getAttribute('href') || '';
            let pathName = '';
            try { pathName = new URL(href, location.origin).pathname; } catch {}
            if (href && !skipPathRe.test(pathName) && (pathName === '/profile.php' || /^\/[^/]+\/?$/.test(pathName))) {
              navProfile = {name: txt, href: new URL(href, location.origin).href};
            }
          }
        }
        const navJoined = navTextParts.join('\n');
        if (/商企面板|专业仪表板|專業儀表板|管理公共主页|广告管理工具|廣告管理員|广告中心|廣告中心|professional dashboard|meta business suite|ad center|ads manager|manage page/i.test(navJoined)) {
          hasPageTools = true;
        }
        return {composerCandidates, navProfile, hasPageTools};
      });
      if (!raw || typeof raw !== 'object') return null;
      let composerName = '';
      for (const txt of Array.isArray(raw.composerCandidates) ? raw.composerCandidates : []) {
        const extracted = extractComposerIdentityName(txt);
        if (extracted) { composerName = extracted; break; }
      }
      let navProfile = null;
      if (raw.navProfile && raw.navProfile.name) {
        const href = String(raw.navProfile.href || '');
        navProfile = {
          name: String(raw.navProfile.name || '').trim(),
          id: href ? facebookProfileId(href) : '',
          slug: href ? pageSlugFromURL(href) : '',
        };
      }
      if (!composerName && !navProfile) return null;
      return {composerName, navProfile, hasPageTools: Boolean(raw.hasPageTools)};
    } catch {
      return null;
    }
  }
  async function firstVisibleIn(root, selector) {
    if (isPageClosed(root)) throw new BrowserClosedError('firstVisibleIn');
    try {
      const found = root.locator(selector), count = Math.min(await found.count().catch(() => 0), 20);
      for (let i = 0; i < count; i++) { const item = found.nth(i); if (await item.isVisible().catch(() => false)) return item; }
    } catch (error) { throw wrapClosedError(error, 'firstVisibleIn'); }
    return null;
  }
  // Read every clickable row of the identity dialog as
  // {element, id, text, slug, selected}, in DOM order. Rows are anchor
  // links in the classic menu and plain divs in the new modal, so both are
  // collected; rows whose text repeats an earlier row (a nested button
  // inside a row) are dropped. fromEnd reads the LAST matches first: the
  // classic menu is a portal at the end of the DOM, so on a long page the
  // first N links are all feed/navigation and never reach the menu.
  async function readIdentityOptions(root, limit = 120, fromEnd = false) {
    const {facebookProfileId} = require('./browser-selectors.cjs');
    const rows = root.locator('a[href],[role="button"],[role="menuitem"],[role="option"],button');
    const total = await rows.count().catch(() => 0);
    const take = Math.min(total, limit), items = [], seen = new Set();
    for (let i = 0; i < take; i++) {
      const element = rows.nth(fromEnd ? total - 1 - i : i);
      if (!await element.isVisible().catch(() => false)) continue;
      const innerText = (await element.innerText().catch(() => '') || '').trim();
      const ariaLabel = (await element.getAttribute('aria-label').catch(() => '') || '').trim();
      const text = innerText || ariaLabel;
      if (!text || text.length>300) continue;
      let href = await element.getAttribute('href').catch(() => '') || '';
      if (!href && typeof element.evaluate==='function') href=await element.evaluate(el=>el.querySelector('a[href]')?.getAttribute('href') || '').catch(()=>'');
      let absolute = href; try { absolute = new URL(href, 'https://www.facebook.com').href; } catch {}
      const id = href ? facebookProfileId(absolute) : '';
      const slug = href ? pageSlugFromURL(absolute) : '';
      const firstLine = text.split('\n')[0].trim().toLowerCase();
      const key = firstLine + '\0' + ariaLabel.toLowerCase() + '\0' + id + '\0' + slug;
      if (seen.has(key)) continue;
      seen.add(key);
      const selected = await element.getAttribute('aria-checked').catch(() => '') === 'true' || await element.getAttribute('aria-selected').catch(() => '') === 'true';
      let avatar = '';
      if (typeof element.evaluate === 'function') {
        avatar = await element.evaluate(el => {
          const nodes = [...el.querySelectorAll('img[src], svg image')];
          for (const n of nodes) {
            const raw = n.getAttribute('src') || n.getAttribute('xlink:href') || n.getAttribute('href') || '';
            if (!/^https:\/\//i.test(raw)) continue;
            if (/rsrc\.php|emoji\.php|images\/emoji/i.test(raw)) continue;
            return raw;
          }
          return '';
        }).catch(() => '');
      }
      items.push({element, id, text, ariaLabel, slug, selected, avatar, url:href && profileKey(absolute) ? absolute : ''});
    }
    // A from-end scan collects in reverse DOM order; restore DOM order so
    // the picker's first-match rule behaves the same as a forward scan.
    if (fromEnd) items.reverse();
    return items;
  }
  // Is the classic account dropdown already open? It always contains the
  // log-out row, so its text is the tell. Used before clicking the avatar
  // button: clicking again would toggle an already-open menu shut.
  const CLASSIC_MENU_OPEN_SELECTOR = ':text("退出登录"),:text("Log out"),:text("Одјави се"),:text("Odjavi se"),:text("Выйти"),:text("Déconnexion")';
  async function isClassicMenuOpen(page) {
    try {
      const found = page.locator(CLASSIC_MENU_OPEN_SELECTOR);
      const count = Math.min(await found.count().catch(() => 0), 5);
      for (let i = 0; i < count; i++) { if (await found.nth(i).isVisible().catch(() => false)) return true; }
    } catch {}
    return false;
  }
  // The classic menu's "see all profiles" row opens the modal dialog,
  // which has a search box. Matches by the row's first line.
  const SEE_ALL_IDENTITIES = /^(?:查看所有|查看全部|所有个人主页|所有公共主页|全部主页|see all|all profiles|prikaži sve|vidi sve|svi profili|прикажи све|види све|сви профили|посмотреть все|voir tous)/i;
  function findSeeAllRow(options) {
    return options.find(o => SEE_ALL_IDENTITIES.test(String(o.text || '').trim().toLowerCase().split('\n')[0]));
  }
  // The dialog's list is long and virtualised: type the Facebook display
  // name into its search box so the wanted row is the one rendered.
  async function searchIdentityDialog(page, dialog, query) {
    const input = await firstVisibleIn(dialog, 'input');
    if (!input) return false;
    await fill(page, input, query, '在身份菜单中搜索');
    await sleep(1200);
    return true;
  }
  const SWITCH_CONFIRM_BUTTON_RE = /^(?:切换|立即切换|切换身份|确认|继续|switch|switch now|confirm|continue|пребаци се|пребаци се одмах|prebaci se|prebaci se odmah)$/i;
  const DIRECT_PAGE_SWITCH_RE = /^(?:立即切换|立即切換|切换|切換|切换身份|切換身分|切换至该主页|切换到此主页|切换到该主页|切换到公共主页|切换至公共主页|switch now|switch|switch into page|switch to page|switch into this page|пребаци се одмах|пребаци се|пребаци|prebaci se odmah|prebaci se|prebaci)$/i;
  async function findClassicMenuContainer(page) {
    if (!page || typeof page.locator !== 'function') return null;
    try {
      const containers = page.locator('[role="dialog"],[role="menu"]');
      const total = await containers.count().catch(() => 0);
      const start = Math.max(0, total - 24);
      for (let i = total - 1; i >= start; i--) {
        const cand = typeof containers.nth === 'function' ? containers.nth(i) : containers.first?.() || containers;
        if (!await cand.isVisible().catch(() => false)) continue;
        const txt = String(await cand.innerText?.({timeout: 1000}).catch(() => '') || '');
        if (/(?:退出登录|Log out|Одјави се|Odjavi se|Выйти|Déconnexion|查看所有|查看全部|所有个人主页|所有公共主页|所有主页|See all profiles|All profiles|Prikaži sve|Прикажи све)/i.test(txt)) {
          return cand;
        }
      }
    } catch {}
    return null;
  }
  async function confirmIdentitySwitchDialog(page, task) {
    if (!page || typeof page.locator !== 'function') return false;
    try {
      const dialogs = page.locator('[role="dialog"],[aria-modal="true"]');
      const total = await dialogs.count().catch(() => 0);
      const start = Math.max(0, total - 16);
      for (let i = total - 1; i >= start; i--) {
        const d = typeof dialogs.nth === 'function' ? dialogs.nth(i) : dialogs.first?.() || dialogs;
        if (!await d.isVisible().catch(() => false)) continue;
        const dText = String(await d.innerText?.({timeout: 1000}).catch(() => '') || '');
        // 跳过“全部个人主页和公共主页”列表弹窗本身，只点切换确认弹窗
        if (/(?:你的个人主页和公共主页|你的個人主頁和公共主頁|Your profile and Pages|All profiles|Select profile|所有个人主页|所有公共主页|所有主页)/i.test(dText)) continue;
        if (!/(?:切换|切換|switch|пребаци|prebaci|公共主页|专页|page|profile)/i.test(dText)) continue;
        const btns = d.locator('button,[role="button"]');
        const bc = Math.min(await btns.count().catch(() => 0), 16);
        for (let b = 0; b < bc; b++) {
          const btn = btns.nth(b);
          if (!await btn.isVisible().catch(() => false)) continue;
          const label = String(await btn.innerText().catch(() => '') || await btn.getAttribute('aria-label').catch(() => '') || '').trim();
          if (SWITCH_CONFIRM_BUTTON_RE.test(label)) {
            if (task) await step(task, page, '确认切换到目标专页身份');
            await click(page, btn, '确认切换专页身份');
            return true;
          }
        }
      }
    } catch {}
    return false;
  }
  async function tryDirectPageBannerSwitch(page, context, expected, task, waitForKnownCookie, {allowRedirectedProfile = false, originalIdentity = '', personalId = ''} = {}) {
    if (!page || expected.personal || typeof page.locator !== 'function') return '';
    try {
      const targetEntity = {id: String(expected.id || ''), url: expected.url || '', actingId: expected.actingId || '', slug: expected.slug || ''};
      const curUrl = page.url();
      const curKey = profileKey(curUrl);
      const urlOk = profileMatches(curUrl, targetEntity) || Boolean(allowRedirectedProfile && curKey && (!personalId || curKey.id !== personalId));
      if (!urlOk) return '';
      const cleanAlt = cleanIdentityMatchLabel(expected.altName || '');
      const scopes = [];
      const mainScope = page.locator('[role="main"]').first();
      if ((await mainScope.count().catch(() => 0)) > 0) scopes.push(mainScope);
      const navScope = page.locator('[role="navigation"]').first();
      if ((await navScope.count().catch(() => 0)) > 0) scopes.push(navScope);
      scopes.push(page);
      for (const scope of scopes) {
        const btns = scope.locator('button,[role="button"]');
        const n = Math.min(await btns.count().catch(() => 0), 60);
        for (let i = 0; i < n; i++) {
          const btn = btns.nth(i);
          if (!await btn.isVisible().catch(() => false)) continue;
          const label = String(await btn.innerText().catch(() => '') || await btn.getAttribute('aria-label').catch(() => '') || '').replace(/\s+/g, ' ').trim();
          if (!label || label.length > 80) continue;
          const isExplicitAltSwitch = Boolean(cleanAlt && IDENTITY_SWITCH_PREFIX_RE.test(label) && cleanIdentityMatchLabel(label) === cleanAlt);
          if (!DIRECT_PAGE_SWITCH_RE.test(label) && !isExplicitAltSwitch) continue;
          if (typeof btn.boundingBox === 'function') {
            const box = await btn.boundingBox().catch(() => null);
            if (box && box.y < 52) continue;
          }
          if (typeof btn.evaluate === 'function') {
            const insideFeed = await btn.evaluate(el => Boolean(el.closest('[role="article"],article,[role="feed"]'))).catch(() => false);
            if (insideFeed) continue;
          }
          if (task) await step(task, page, '点击专页横幅“切换”按钮切换到目标专页身份');
          await click(page, btn, '点击专页横幅切换按钮');
          await sleep(1000);
          await confirmIdentitySwitchDialog(page, task);
          const matched = await waitForKnownCookie(8500);
          if (matched) return matched;
          // V8.1.38: 首次切换新版体验专页时，Facebook 下发的 i_user 可能是尚未登记过的
          // actingId（与专页主 ID 不同）。既然此刻就在目标专页主页且刚点击官方“立即切换”，
          // 若 i_user 稳定切换到新的非个人身份，直接确认并保存 actingId。
          const curCookie = await identityCookieId(context);
          const curPersonal = personalId || await personalIdentityId(context);
          if (curCookie && curCookie !== originalIdentity && curCookie !== curPersonal) {
            await sleep(1000);
            if (await identityCookieId(context) === curCookie) {
              if (expected.id && curCookie !== String(expected.id)) savePageActingId(expected.id, curCookie);
              return curCookie;
            }
          }
          return '';
        }
      }
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
    }
    return '';
  }
  // Shared core for switching to a Page or back to the personal account.
  // expected: {id, name, altName, slug, actingId, url}. Verifies with the i_user
  // cookie, never with the menu's checkmark alone. A Page's acting profile
  // ID can differ from its canonical Page ID: when the row was identified
  // by the Page's own link slug or Facebook name and the session identity
  // changes to a stable new value, that value is this Page's acting ID and
  // is saved for future checks.
  async function switchIdentityInMenu(page, context, expected, task, labels) {
    if (!expected.personal && expected.altName) {
      const cleanedAlt = sanitizeFacebookPageName(expected.altName);
      if (cleanedAlt !== expected.altName) expected = {...expected, altName: cleanedAlt};
    }
    const targetId = String(expected.id || '');
    const actingId = String(expected.actingId || '');
    const knownIds = [...new Set([targetId, actingId, ...(Array.isArray(expected.extraIds) ? expected.extraIds : [])].map(v => String(v || '').trim()).filter(Boolean))];
    const matchesKnownCookie = id => Boolean(id) && knownIds.includes(String(id));
    const waitForKnownCookie = async (ms) => {
      for (const kid of knownIds) {
        if (await identityCookieId(context) === kid) return kid;
      }
      const end = clock() + ms;
      let confirmedOnce = false;
      const startedMs = clock();
      while (clock() < end) {
        checkCanceled(task || {});
        const cur = await identityCookieId(context);
        if (matchesKnownCookie(cur)) return cur;
        if (!confirmedOnce && clock() - startedMs >= 1100) {
          confirmedOnce = true;
          await confirmIdentitySwitchDialog(page, task).catch(() => false);
        }
        await sleep(350);
      }
      const cur = await identityCookieId(context);
      return matchesKnownCookie(cur) ? cur : '';
    };
    const personalId = await personalIdentityId(context);
    const originalIdentity = await identityCookieId(context) || personalId;
    const initialCookie = await identityCookieId(context);
    if (matchesKnownCookie(initialCookie)) {
      if (!expected.personal && targetId && initialCookie !== targetId) savePageActingId(targetId, initialCookie);
      return {verified: true, method: 'active-page-cookie', id: initialCookie, ...(initialCookie !== targetId ? {actingId: initialCookie} : {})};
    }
    if (expected.personal && !initialCookie && targetId === personalId) return {verified:true,method:'personal-session-cookie',id:personalId};
    // V8.1.37: 浏览器当前 Cookie i_user 已处于专页身份（非个人号）时，先核对页面实时身份
    // （如首页发帖框“Naša Demo Kuhinja，分享你的新鲜事吧！”或左侧栏专页入口），若已处于目标专页
    // 立即确认并学习 actingId，不再反复打开菜单重切导致卡死。
    const expectedSummary = {id: targetId, actingId, extraIds: knownIds, name: expected.name || '', altName: expected.altName || '', slug: expected.slug || '', personal: !!expected.personal};
    if (!expected.personal && initialCookie && initialCookie !== personalId) {
      const liveSurface = await readActiveSurfaceIdentity(page);
      const surfaceMatch = liveSurface ? activePageMatchesSurface({...liveSurface, iUser: initialCookie, personalId}, expectedSummary) : {matched: false, via: ''};
      if (surfaceMatch.matched) {
        if (targetId && initialCookie !== targetId) savePageActingId(targetId, initialCookie);
        logger?.info('当前浏览器已处于目标专页身份', JSON.stringify({accountId: task?.accountId || '', targetId, actingId: initialCookie, via: surfaceMatch.via, sourceFile: 'src/main/browser.cjs', sourceFunction: 'switchIdentityInMenu'}));
        return {verified: true, method: 'active-page-verified-surface', id: initialCookie, actingId: initialCookie};
      }
    }
    if (state().settings.autoSelectPageIdentity === false) return {verified: false, method: 'disabled'};
    // V8.1.29: 若当前已在目标专页主页上，优先点 Facebook 专页顶部横幅的
    // “立即切换 / 切换 / Switch”按钮（最直接，避免在全页扫描时误点专页头像链接）。
    if (!expected.personal) {
      const bannerMatched = await tryDirectPageBannerSwitch(page, context, expected, task, waitForKnownCookie, {originalIdentity, personalId});
      if (bannerMatched) {
        if (targetId && bannerMatched !== targetId) savePageActingId(targetId, bannerMatched);
        return {verified: true, method: 'switched-and-verified-cookie', id: bannerMatched, ...(bannerMatched !== targetId ? {actingId: bannerMatched} : {})};
      }
    }
    async function attempt() {
    ensureOfficial(page);
    // A previous attempt may have left the dialog open; do not click the
    // avatar button again or it toggles the dialog shut. The same holds
    // for the classic dropdown: if it is already open (a previous attempt,
    // or the user opened it while watching), clicking the avatar closes it.
    let dialog = await waitForIdentityDialog(page, 800);
    if (!dialog) {
      if (!await isClassicMenuOpen(page)) {
        // The menu button may not have rendered yet (slow page load after
        // login). Wait and retry once, then once more from the home page —
        // the 21:26 log showed the menu missing right after a verified
        // login, while a later task on the same account switched fine.
        let menu = await openAccountMenu(page, task);
        if (!menu) { await sleep(1500); menu = await openAccountMenu(page, task); }
        if (!menu && !/^https:\/\/(www\.)?facebook\.com\/?(#.*)?$/.test(page.url())) {
          try { await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 20000}); await sleep(800); } catch {}
          menu = await openAccountMenu(page, task);
        }
        if (!menu) return {verified: false, method: 'menu-unavailable'};
        if (task) await step(task, page, '打开 Facebook 身份选择菜单');
        await clickAccountMenuButton(page, task, menu, '打开身份菜单');
      }
      dialog = await waitForIdentityDialog(page, 5000, {stopOnClassicMenu: true});
    }
    ensureOfficial(page);
    // V8.1.29: 经典下拉菜单不是模态框，直接全页从头扫会误点目标专页自己
    // 的标题链接 (profile.php?id=...) 而不是切换菜单项。先定位菜单容器；
    // 找不到容器时优先从 DOM 末尾 (portal 位置) 倒扫。
    const classicContainer = !dialog ? await findClassicMenuContainer(page) : null;
    let root = dialog || classicContainer || page;
    const want = {id: targetId, actingId, extraIds: knownIds, name: expected.name || '', altName: expected.altName || '', slug: expected.slug || '', personal: !!expected.personal};
    let options = [];
    let pick = -1;
    let classicOptions = [];
    if (dialog || classicContainer) {
      options = await readIdentityOptions(root);
      classicOptions = options;
      // V8.1.37: 经典下拉菜单首行就是当前已生效的身份；若 Cookie i_user 已在专页状态且
      // 菜单首行唯一匹配目标专页，直接确认并学习 actingId，不再点开子列表或卡住。
      if (classicContainer && !expected.personal) {
        const curCookie = await identityCookieId(context);
        const curPersonal = await personalIdentityId(context);
        if (curCookie && curCookie !== curPersonal) {
          const header = detectActiveMenuHeader(options);
          const headerMatch = header ? activePageMatchesSurface({iUser: curCookie, personalId: curPersonal, menuActiveHeader: header}, want) : {matched: false, via: ''};
          if (headerMatch.matched) {
            try { await page.keyboard?.press('Escape'); } catch {}
            if (targetId && curCookie !== targetId) savePageActingId(targetId, curCookie);
            return {verified: true, method: 'active-page-menu-header', id: curCookie, actingId: curCookie};
          }
        }
      }
      pick = pickIdentityLink(options, want);
    } else {
      // 无独立容器时先从 DOM 末尾（下拉菜单 portal 所在位置）扫描，避开专页顶部自有链接
      options = await readIdentityOptions(root, 120, true);
      classicOptions = options;
      pick = pickIdentityLink(options, want);
      if (pick < 0) {
        options = await readIdentityOptions(root);
        pick = pickIdentityLink(options, want);
      }
      if (pick < 0) {
        options = await readIdentityOptions(root, 500);
        pick = pickIdentityLink(options, want);
      }
    }
    if (pick < 0 && !dialog) {
      // The classic menu's "see all profiles" row opens the modal dialog,
      // which has a search box; go through the dialog instead of the menu.
      const seeAll = findSeeAllRow(classicOptions) || findSeeAllRow(options);
      if (seeAll) {
        if (task) await step(task, page, '打开全部身份列表');
        await click(page, seeAll.element, '打开全部身份列表');
        dialog = await waitForIdentityDialog(page, 5000) || await findFallbackIdentityDialog(page);
        if (dialog) {
          root = dialog;
          options = await readIdentityOptions(root);
          pick = pickIdentityLink(options, want);
        }
      }
    }
    if (pick < 0) {
      const query = expected.altName || expected.name || '';
      if (query && dialog && await searchIdentityDialog(page, dialog, query)) {
        options = await readIdentityOptions(root);
        pick = pickIdentityLink(options, {id: targetId, actingId, extraIds: knownIds, name: query, altName: expected.name || '', slug: expected.slug || ''});
      }
    }
    if (pick < 0) {
      logger?.info('身份菜单扫描未命中', JSON.stringify({
        accountId: task?.accountId || '',
        taskId: task?.id || '',
        wantId: targetId,
        wantActingId: actingId,
        wantHasSlug: Boolean(want.slug),
        wantHasAltName: Boolean(want.altName),
        wantPersonal: Boolean(expected.personal),
        hasDialog: Boolean(dialog),
        hasClassicContainer: Boolean(classicContainer),
        optionCount: options.length,
        classicCount: classicOptions.length,
        seeAllFound: Boolean(findSeeAllRow(classicOptions) || findSeeAllRow(options)),
        optionSummary: options.slice(0, 12).map(o => ({
          hasId: Boolean(o.id),
          hasSlug: Boolean(o.slug),
          selected: Boolean(o.selected),
          hasSwitchPrefix: IDENTITY_SWITCH_PREFIX_RE.test(String(o.ariaLabel || o.text || '')),
          firstLineLen: String(o.text || '').split('\n')[0].trim().length,
        })),
        sourceFile: 'src/main/browser.cjs',
        sourceFunction: 'switchIdentityInMenu',
      }));
      try { await page.keyboard?.press('Escape'); } catch {}
      return {verified: false, method: labels.notFound};
    }
    const chosen = options[pick];
    // Was this row identified by the Page's own link or Facebook name
    // (rather than by its numeric ID)? Only then may a changed session
    // identity be learned as this Page's acting ID.
    const chosenCleanText = cleanIdentityMatchLabel(chosen.text || '');
    const chosenCleanAria = cleanIdentityMatchLabel(chosen.ariaLabel || '');
    const wantAltClean = cleanIdentityMatchLabel(want.altName || '');
    const wantNameClean = cleanIdentityMatchLabel(want.name || '');
    const rowByLink = (!!want.slug && String(chosen.slug || '').toLowerCase() === want.slug.toLowerCase()) ||
      (!!wantAltClean && (chosenCleanText.startsWith(wantAltClean) || chosenCleanAria.startsWith(wantAltClean))) ||
      (!!wantNameClean && (chosenCleanText.startsWith(wantNameClean) || chosenCleanAria.startsWith(wantNameClean)));
    // Learn an acting ID only after the session identity actually changed
    // to a stable new value. Returns the observed ID, or ''.
    const learnActingId = async () => {
      if (expected.personal || !rowByLink) return '';
      const observed = await identityCookieId(context);
      if (!observed || observed === originalIdentity || observed === targetId) return '';
      await sleep(1000);
      if (await identityCookieId(context) !== observed) return '';
      savePageActingId(targetId, observed);
      return observed;
    };
    if (chosen.selected) {
      // The menu already shows this identity as current; the cookie may
      // just lag behind it. Close the dialog and re-read the cookie.
      try { await page.keyboard?.press('Escape'); } catch {}
      const matched = await waitForKnownCookie(3000);
      if (matched) {
        if (!expected.personal && targetId && matched !== targetId) savePageActingId(targetId, matched);
        return {verified: true, method: 'active-page-cookie', id: matched, ...(matched !== targetId ? {actingId: matched} : {})};
      }
      if (expected.personal && !await identityCookieId(context) && targetId === await personalIdentityId(context)) return {verified: true, method: 'active-page-cookie', id: targetId};
      const learned = await learnActingId();
      if (learned) return {verified: true, method: 'switched-acting-id', id: learned, actingId: learned};
      // The menu already shows this Page as the current identity, but the
      // session was acting as it before this call, so no identity change
      // was ever observed to "learn" from. If the cookie is a stable
      // profile ID that is not the personal account, it IS this Page's
      // acting ID — the row was identified by the Page's own link or name.
      if (!expected.personal && rowByLink) {
        const current = await identityCookieId(context);
        const personal = await personalIdentityId(context);
        if (current && current !== personal && current !== targetId) {
          await sleep(1000);
          if (await identityCookieId(context) === current) {
            savePageActingId(targetId, current);
            return {verified: true, method: 'switched-acting-id', id: current, actingId: current};
          }
        }
      }
      return {verified: false, method: 'switch-not-confirmed'};
    }
    if (task) await step(task, page, labels.switchStep);
    try { await click(page, chosen.element, labels.switchStep); }
    catch (error) {
      if (error instanceof TaskCanceled) throw error;
      // A popup can cover the row after it was read. Clear it and check
      // whether the first click already switched the identity before
      // clicking again; a second click on a selected row is harmless but
      // a second click after the menu closed would do nothing useful.
      await clearPopups(task, page);
      if (!await waitForKnownCookie(1000)) {
        await click(page, chosen.element, labels.switchStep);
      }
    }
    ensureOfficial(page);
    if(!targetId){
      for(let i=0;i<12;i++){
        checkCanceled(task || {});
        const active=await identityCookieId(context) || await personalIdentityId(context);
        if(active && active!==originalIdentity)return {verified:true,method:'selected-menu-row-and-session-change',id:active,actingId:active};
        await sleep(500);
      }
      if (!expected.personal && rowByLink) {
        const cur = await identityCookieId(context);
        const personalNow = await personalIdentityId(context);
        if (cur && cur !== personalNow) {
          const liveAfter = await readActiveSurfaceIdentity(page);
          if (liveAfter && activePageMatchesSurface({...liveAfter, iUser: cur, personalId: personalNow}, want).matched) {
            return {verified: true, method: 'active-page-confirmed', id: cur, actingId: cur};
          }
        }
      }
      return {verified:false,method:'switch-not-confirmed'};
    }
    const matched = await waitForKnownCookie(10000);
    if (matched) {
      if (!expected.personal && targetId && matched !== targetId) savePageActingId(targetId, matched);
      return {verified: true, method: 'switched-and-verified-cookie', id: matched, ...(matched !== targetId ? {actingId: matched} : {})};
    }
    if (expected.personal && !await identityCookieId(context) && targetId === await personalIdentityId(context)) return {verified: true, method: 'switched-and-verified-cookie', id: targetId};
    const learned = await learnActingId();
    if (learned) return {verified: true, method: 'switched-acting-id', id: learned, actingId: learned};
    if (!expected.personal && rowByLink) {
      const cur = await identityCookieId(context);
      const personalNow = await personalIdentityId(context);
      if (cur && cur !== personalNow) {
        const liveAfter = await readActiveSurfaceIdentity(page);
        if (liveAfter && activePageMatchesSurface({...liveAfter, iUser: cur, personalId: personalNow}, want).matched) {
          if (targetId && cur !== targetId) savePageActingId(targetId, cur);
          return {verified: true, method: 'active-page-confirmed', id: cur, actingId: cur};
        }
      }
    }
    return {verified: false, method: 'switch-not-confirmed'};
    }
    // A click can land while the cookie still lags, or be swallowed by a
    // re-render. Re-check the cookie first, then try the whole switch
    // once more from scratch (and if still on a subpage, retry from home).
    let result = await attempt();
    if (!result.verified && result.method === 'switch-not-confirmed') {
      const retryCookie = await identityCookieId(context);
      if (matchesKnownCookie(retryCookie)) {
        if (!expected.personal && targetId && retryCookie !== targetId) savePageActingId(targetId, retryCookie);
        return {verified: true, method: 'active-page-cookie', ...(retryCookie !== targetId ? {actingId: retryCookie} : {})};
      }
      if (!expected.personal && allowLiveNavFallback) {
        const bannerRetry = await tryDirectPageBannerSwitch(page, context, expected, task, waitForKnownCookie, {originalIdentity, personalId});
        if (bannerRetry) {
          if (targetId && bannerRetry !== targetId) savePageActingId(targetId, bannerRetry);
          return {verified: true, method: 'switched-and-verified-cookie', id: bannerRetry, ...(bannerRetry !== targetId ? {actingId: bannerRetry} : {})};
        }
      }
      await sleep(1000);
      result = await attempt();
    }
    // V8.1.38: 菜单未能直接定位目标专页时（例如备注名与专页真实外文名不同、或单专页账号
    // 下拉菜单无“查看所有主页”入口且尚未学到 fbName），直接导航到目标专页主页：
    // 1) 从专页 [role="main"] h1 读取并补存真实 Facebook 名称；
    // 2) 直接点击 Facebook 专页官方“立即切换 / 切换 / Switch”横幅按钮完成切换并学习 actingId；
    // 3) 若该专页布局无横幅切换按钮但新学到了真实名称或 slug，则立刻用真实名称重扫一次菜单。
    let learnedFbName = sanitizeFacebookPageName(expected.altName);
    if (!result.verified && !expected.personal && allowLiveNavFallback) {
      const directUrl = pageDirectUrlFor({id: targetId, actingId, url: expected.url || ''});
      if (directUrl && typeof page.goto === 'function') {
        try {
          const alreadyOnPage = profileMatches(page.url(), {id: targetId, actingId, url: directUrl, slug: expected.slug || ''});
          if (!alreadyOnPage) {
            if (task) await step(task, page, '菜单未直接匹配，正在打开目标专页主页自动切换身份…');
            await page.goto(directUrl, {waitUntil: 'domcontentloaded', timeout: 20000});
            ensureOfficial(page);
            await sleep(1200);
          }
          const discoveredName = await extractPageDisplayNameFromPage(page, {maxWaitMs: 3000});
          const redirectedSlug = pageSlugFromURL(page.url());
          const learnedSomethingNew = Boolean(
            (discoveredName && cleanIdentityMatchLabel(discoveredName) !== cleanIdentityMatchLabel(expected.altName || '')) ||
            (redirectedSlug && !expected.slug)
          );
          if (discoveredName) {
            learnedFbName = discoveredName;
            expected = {...expected, altName: discoveredName};
            if (targetId) savePageFbName(targetId, discoveredName);
          }
          if (redirectedSlug && !expected.slug) {
            expected = {...expected, slug: redirectedSlug};
          }
          const directBanner = await tryDirectPageBannerSwitch(page, context, expected, task, waitForKnownCookie, {allowRedirectedProfile: true, originalIdentity, personalId});
          if (directBanner) {
            if (targetId && directBanner !== targetId) savePageActingId(targetId, directBanner);
            return {verified: true, method: 'direct-page-banner-switch', id: directBanner, ...(directBanner !== targetId ? {actingId: directBanner} : {}), ...(learnedFbName ? {fbName: learnedFbName} : {})};
          }
          if (learnedSomethingNew) {
            result = await attempt();
            if (result.verified) {
              return {...result, ...(learnedFbName ? {fbName: learnedFbName} : {})};
            }
          }
        } catch (navErr) {
          if (navErr instanceof TaskCanceled) throw navErr;
          logger?.info('专页主页直达切换跳过', JSON.stringify({taskId: task?.id || '', targetId, error: safeError(navErr)}));
        }
      }
    }
    // V8.1.32: 专页身份切换卡壳时自动请求 AI 视觉（Gemini / Groq）定位右上角头像菜单、
    // 「查看所有主页」以及目标专页行，并完整记录每一次 AI 视觉调用日志。
    if (!result.verified && !expected.personal && ai && !launchContext) {
      const activeAccId = task?.postingAccountId || task?.accountId || '';
      const activeAccName = activeAccId ? ((state().accounts || []).find(x => x.id === activeAccId)?.name || '') : '';
      const restCheck = await probePageAccountRestriction(page, {task, accountId: activeAccId, allowAI: false});
      if (restCheck.restricted) {
        throw new UserActionError('账号受限已进入冷却期：' + restCheck.matched, 'account_restricted');
      }
      try {
        const cleanAlt = sanitizeFacebookPageName(expected.altName);
        const displayName = expected.name || cleanAlt || targetId;
        if (task) await step(task, page, `常规身份切换受阻，请求 AI 视觉辅助切换至专页「${displayName}」…`);
        if (!await isClassicMenuOpen(page) && !await waitForIdentityDialog(page, 400)) {
          const domMenu = await openAccountMenu(page, task);
          if (domMenu) {
            await clickAccountMenuButton(page, task, domMenu, '打开身份菜单供 AI 定位专页');
            await sleep(1100);
          } else {
            const aiMenu = await locateTargetWithAI(page, ai, {
              purpose: '打开 Facebook 右上角头像菜单',
              goal: '请找出 Facebook 页面最右上角的当前账号圆形头像按钮（点击后可打开身份切换菜单）。',
              forbidNote: '消息、通知、菜单九宫格、退出登录',
              forbidRe: /通知|Notification|消息|Messenger|退出登录|Log\s*out/i,
              logger,
              store,
              jobId: task?.jobId || '',
              accountId: activeAccId,
              accountName: activeAccName,
            });
            if (aiMenu?.ok) {
              await clickCoordinatesVisibly(page, aiMenu.cx, aiMenu.cy, {settings: state().settings, label: 'AI 视觉打开右上角身份菜单', sleep, showVisualStep});
              await sleep(1200);
            }
          }
        }
        const aiPick = await locateTargetWithAI(page, ai, {
          purpose: `切换专页身份：${displayName}`,
          goal: `当前 Facebook 身份菜单已打开，需要切换到公共主页/专页「${expected.name || ''}」${cleanAlt && cleanAlt !== expected.name ? `（Facebook 名称「${cleanAlt}」）` : ''}（ID ${targetId || '未知'}）。请直接选出该专页的切换按钮或所在行；如果当前菜单里没有显示该专页，请先选出「查看所有主页 / See all profiles / 查看所有个人主页」按钮。`,
          forbidNote: '退出登录、Log out、设置与隐私、帮助与支持、创建新公共主页、广告管理',
          forbidRe: /退出登录|Log\s*out|设置|Settings|帮助|Help|隐私|Privacy|反馈|Feedback|广告|Ads|Meta\s*Business/i,
          logger,
          store,
          jobId: task?.jobId || '',
          accountId: activeAccId,
          accountName: activeAccName,
        });
        if (aiPick?.ok) {
          await clickCoordinatesVisibly(page, aiPick.cx, aiPick.cy, {settings: state().settings, label: `AI 视觉切换至专页 ${displayName}`, sleep, showVisualStep});
          await sleep(1400);
          await confirmIdentitySwitchDialog(page, task).catch(() => false);
          let matched = await waitForKnownCookie(4500);
          if (!matched) {
            const curAfterFirst = await identityCookieId(context);
            const personalNow = await personalIdentityId(context);
            const changedToNewPage = Boolean(curAfterFirst && curAfterFirst !== originalIdentity && curAfterFirst !== personalNow);
            if (changedToNewPage) {
              await sleep(800);
              if (await identityCookieId(context) === curAfterFirst) {
                if (targetId && curAfterFirst !== targetId) savePageActingId(targetId, curAfterFirst);
                return {verified: true, method: 'ai-vision-page-switched', ...(curAfterFirst !== targetId ? {actingId: curAfterFirst} : {})};
              }
            }
            // 若第一次点击的是「查看所有主页」，让 AI 在展开的全部列表里点出目标专页
            const aiPick2 = await locateTargetWithAI(page, ai, {
              purpose: `在全部主页列表选择专页：${displayName}`,
              goal: `当前打开了 Facebook 全部主页身份列表，请精准选出目标专页「${expected.name || ''}」${cleanAlt && cleanAlt !== expected.name ? `（Facebook 名称「${cleanAlt}」）` : ''}所在行以切换身份（不要点击关闭、不要点击搜索框、不要点击退出登录）。`,
              forbidNote: '退出登录、Log out、关闭、取消、设置、创建',
              forbidRe: /退出登录|Log\s*out|关闭|Close|取消|Cancel|设置|Settings|创建|Create/i,
              logger,
              store,
              jobId: task?.jobId || '',
              accountId: activeAccId,
              accountName: activeAccName,
            });
            if (aiPick2?.ok) {
              await clickCoordinatesVisibly(page, aiPick2.cx, aiPick2.cy, {settings: state().settings, label: `AI 视觉确认专页 ${displayName}`, sleep, showVisualStep});
              await sleep(1600);
              await confirmIdentitySwitchDialog(page, task).catch(() => false);
              matched = await waitForKnownCookie(6000);
              if (!matched) {
                const cur2 = await identityCookieId(context);
                if (cur2 && cur2 !== originalIdentity && cur2 !== personalNow) {
                  await sleep(800);
                  if (await identityCookieId(context) === cur2) {
                    if (targetId && cur2 !== targetId) savePageActingId(targetId, cur2);
                    return {verified: true, method: 'ai-vision-page-switched', ...(cur2 !== targetId ? {actingId: cur2} : {})};
                  }
                }
              }
            }
          }
          if (matched) {
            if (targetId && matched !== targetId) savePageActingId(targetId, matched);
            return {verified: true, method: 'ai-vision-page-switched', ...(matched !== targetId ? {actingId: matched} : {})};
          }
        }
      } catch (aiErr) {
        if (aiErr instanceof TaskCanceled) throw aiErr;
        logger?.info('AI 视觉切换专页跳过', JSON.stringify({taskId: task?.id || '', jobId: task?.jobId || '', error: safeError(aiErr)}));
      }
    }
    return result;
  }
  async function ensurePageIdentity(page, context, expected, task) {
    return switchIdentityInMenu(page, context, {id: String(expected.id), name: expected.name || '', altName: sanitizeFacebookPageName(expected.fbName || ''), slug: expected.slug || pageSlugFromURL(expected.url || ''), url: expected.url || '', actingId: expected.actingId || '', extraIds: pageKnownIds(expected)}, task, {notFound: 'identity-option-not-unique', switchStep: '切换到目标专页身份'});
  }
  // Switch the browser back to the personal account identity: the same
  // menu, but the entry is the personal profile (numeric account ID or the
  // account's own name). Verifies with the i_user cookie like the Page path.
  async function ensurePersonalIdentity(page, context, a, task) {
    const cUser = String(await personalIdentityId(context).catch(() => '') || '').trim();
    const targetId = String(a.fbid || cUser).trim();
    const extraIds = [...new Set([cUser, String(a.fbid || '').trim()].filter(Boolean))];
    const cachedPersonal = Array.isArray(a.availableIdentities)
      ? a.availableIdentities.find(x => (targetId && String(x?.id || '') === targetId) || (cUser && String(x?.id || '') === cUser) || x?.type === 'personal')
      : null;
    const altName = String(cachedPersonal?.name || '').trim();
    return switchIdentityInMenu(page, context, {id: targetId, extraIds, name: a.name || '', altName, slug: '', personal: true}, task, {notFound: 'personal-option-not-found', switchStep: '切回个人账号身份'});
  }
  // The Facebook display name of a Page, for menu matching and searching.
  // Returns '' when Graph cannot answer; callers must not fail on that.
  async function resolvePageFbName(id) {
    try { return sanitizeFacebookPageName(await media.pageDisplayName?.(id) || ''); } catch { return ''; }
  }
  function pageDirectUrlFor(entity) {
    if (!entity || typeof entity !== 'object') return '';
    if (entity.url && profileKey(entity.url)) return String(entity.url);
    const id = String(entity.actingId || entity.id || '').trim();
    if (/^\d{5,30}$/.test(id)) return 'https://www.facebook.com/' + id;
    return '';
  }
  async function extractPageDisplayNameFromPage(targetPage, {maxWaitMs = 4500, pollMs = 350} = {}) {
    if (!targetPage || typeof targetPage.evaluate !== 'function') return '';
    const deadline = clock() + Math.max(0, maxWaitMs);
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const raw = await targetPage.evaluate(() => {
          if (typeof document === 'undefined') return null;
          const isVis = el => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) return false;
            const st = getComputedStyle(el);
            return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
          };
          const mainH1s = [...document.querySelectorAll('[role="main"] h1')].filter(isVis).map(el => String(el.innerText || '').trim()).filter(Boolean).slice(0, 8);
          const otherH1s = [...document.querySelectorAll('h1')].filter(el => isVis(el) && !el.closest('[role="main"]')).map(el => String(el.innerText || '').trim()).filter(Boolean).slice(0, 8);
          const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
          const docTitle = document.title || '';
          const bodyHead = String(document.body?.innerText || '').slice(0, 600);
          return {mainH1s, ogTitle, docTitle, otherH1s, bodyHead};
        });
        if (raw && typeof raw === 'object') {
          if (/此内容目前不可用|目前无法查看此内容|this content isn['’]t available|page isn['’]t available|content isn['’]t available right now/i.test(String(raw.bodyHead || ''))) {
            return '';
          }
          const picked = pickBestPageTitleFromCandidates(raw);
          if (picked) return picked;
        }
      } catch {}
      if (clock() >= deadline) break;
      await sleep(pollMs);
    }
    return '';
  }
  async function resolveExpectedPage(context, entity, task) {
    const existingClean = sanitizeFacebookPageName(entity.fbName);
    if (existingClean) {
      if (existingClean !== entity.fbName) savePageFbName(entity.id, existingClean);
      return {...entity, fbName: existingClean};
    }
    // V8.1.38: 先从同工作区其他账号缓存的 availableIdentities / currentIdentity
    // 复用已知的专页真实 Facebook 显示名（0 耗时，自动修正此前被污染的 fbName）。
    let fbName = inferKnownPageFbName(state(), entity);
    let discoveredSlug = '';
    const lookupUrl = pageDirectUrlFor(entity);
    if (!fbName && lookupUrl && allowLiveNavFallback) {
      let lookup;
      try {
        if (task) await step(task, null, '通过已保存的专页链接核对 Facebook 名称');
        const personalId = await personalIdentityId(context).catch(() => '');
        lookup = await context.newPage();
        registerPage(lookup, {taskId: task?.id || '', jobId: task?.jobId || '', accountId: '', kind: 'lookup'});
        await lookup.goto(lookupUrl, {waitUntil: 'domcontentloaded', timeout: 20000});
        ensureOfficial(lookup);
        const finalUrl = lookup.url();
        const finalKey = profileKey(finalUrl);
        const requestedKey = profileKey(lookupUrl);
        const redirectedToVanity = Boolean(
          finalKey && finalKey.slug && !finalKey.id &&
          requestedKey && requestedKey.id &&
          (!personalId || finalKey.id !== personalId)
        );
        if (profileMatches(finalUrl, entity) || redirectedToVanity) {
          fbName = await extractPageDisplayNameFromPage(lookup, {maxWaitMs: 4500});
          if (redirectedToVanity && finalKey.slug) discoveredSlug = finalKey.slug;
        }
      } catch (error) { logger?.error('读取专页真实名称', error); }
      finally { unregisterPage(lookup); await lookup?.close().catch(() => {}); }
    }
    if (!fbName) fbName = await resolvePageFbName(entity.id);
    if (fbName) savePageFbName(entity.id, fbName);
    return {...entity, fbName: fbName || '', ...(discoveredSlug && !pageSlugFromURL(entity.url || '') ? {slug: discoveredSlug} : {})};
  }
  function savePageFbName(id, rawFbName) {
    const fbName = sanitizeFacebookPageName(rawFbName);
    if (!id || !fbName) return '';
    try { store.update('专页 Facebook 显示名', s => { const p = s.pages.find(p => p.id === String(id)); if (p && p.fbName !== fbName) p.fbName = fbName; }); } catch {}
    return fbName;
  }
  // Persists the acting profile ID Facebook uses for this Page. The stored
  // Page ID is the canonical one; the acting ID is what i_user and group
  // member headers actually carry, so it is accepted as an alias of the
  // Page wherever the canonical ID is checked.
  function savePageActingId(id, actingId) {
    if (!id || !actingId || String(actingId) === String(id)) return;
    try { store.update('专页执行身份编号', s => { const p = s.pages.find(p => p.id === String(id)); if (p && p.actingId !== String(actingId)) p.actingId = String(actingId); }); } catch {}
  }
  function learnPageActingIdFromUrl(pageObj, landedUrl) {
    if (!pageObj || !pageObj.id || !landedUrl) return pageObj;
    const pk = profileKey(landedUrl);
    const landedId = String(pk?.id || '').trim();
    if (!/^\d+$/.test(landedId) || landedId === String(pageObj.id)) return pageObj;
    const s = state();
    const isPersonalAccount = (s.accounts || []).some(acc => String(acc?.fbid || '').trim() === landedId);
    const isOtherPage = (s.pages || []).some(p => String(p.id) !== String(pageObj.id) && String(p.id) === landedId);
    if (isPersonalAccount || isOtherPage) return pageObj;
    if (String(pageObj.actingId || '') !== landedId) {
      savePageActingId(pageObj.id, landedId);
    }
    return {...pageObj, actingId: landedId};
  }
  async function listIdentities(task) {
    const result=await loginOne(task,task.accountId);
    if(!result.verified)throw new UserActionError(result.message);
    if(hasDraft(task.accountId))throw new UserActionError('请先处理待确认草稿，再刷新身份列表，避免切换影响草稿。');
    const {context,page}=await openAccountPage(task.accountId,{allowDraft:true,taskId:task.id,jobId:task.jobId,kind:'login'});
    const liveSurfaceBeforeMenu = await readActiveSurfaceIdentity(page);
    let dialog=await waitForIdentityDialog(page,250);
    if(!dialog && !await isClassicMenuOpen(page)) {
      const menu=await openAccountMenu(page,task);
      if(!menu)throw new UserActionError('找不到 Facebook 账号菜单，请在浏览器中打开右上角头像。');
      await clickAccountMenuButton(page,task,menu,'读取账号可切换身份');
    }
    dialog=dialog || await waitForIdentityDialog(page,1000);
    const classicBox = !dialog ? await findClassicMenuContainer(page) : null;
    let options=await readIdentityOptions(dialog || classicBox || page,200,!dialog && !classicBox);
    const classicHeader = classicBox ? detectActiveMenuHeader(options) : null;
    const seeAll=findSeeAllRow(options);
    let classicMode=false;
    if(!dialog && seeAll){
      await click(page,seeAll.element,'查看所有个人主页和公共主页');
      dialog=await waitForIdentityDialog(page,5000) || await findFallbackIdentityDialog(page);
    }
    if(!dialog && await isClassicMenuOpen(page)){
      // 账号可切换主页较少时，Facebook 直接在下拉菜单内列出全部身份，没有“查看所有主页”入口。
      classicMode=true;
      dialog = classicBox || await findClassicMenuContainer(page) || await findFallbackIdentityDialog(page);
    }
    if(!dialog && !classicMode)throw new UserActionError('Facebook 未打开全部身份列表，请手动点“查看所有主页”后重试。原缓存列表已保留。');
    const search=dialog?await firstVisibleIn(dialog,'input'):null;
    if(search){await fill(page,search,'','清除身份搜索，读取全部身份');await sleep(800);}
    const skipRowRe=/^(?:搜索|search|返回|back|关闭|close|创建|create|设置|settings|隐私|privacy|帮助|help|显示|display|反馈|feedback|意见|退出|log out|meta business|business suite|广告|ads|подешавања|помоћ|приказ|повратне|одјави се|podešavanja|pomoć|prikaz|povratne|odjavi se|настройки|справка|выйти)/i;
    const all=new Map();let stable=0,atEnd=false;
    const scanTarget=dialog || page;
    for(let pass=0;pass<60;pass++){
      checkCanceled(task);
      options=await readIdentityOptions(scanTarget,250,!dialog);
      const beforeSize=all.size;
      for(const item of options){
        const firstLine=item.text.split('\n')[0].trim();
        if(!firstLine || findSeeAllRow([item]) || skipRowRe.test(firstLine))continue;
        if(!item.id && !item.slug && !item.avatar && !await item.element.locator?.('img,image,svg image')?.count().catch(()=>0))continue;
        const key=crypto.createHash('sha256').update([item.id,item.slug,firstLine].join('\0')).digest('hex').slice(0,24);
        const prev=all.get(key);
        all.set(key,{
          key,
          id:item.id || prev?.id || '',
          slug:item.slug || prev?.slug || '',
          url:item.url || prev?.url || '',
          name:firstLine,
          avatar:item.avatar || prev?.avatar || '',
          selected:Boolean(item.selected || prev?.selected),
        });
      }
      stable=all.size===beforeSize?stable+1:0;
      if(!dialog || typeof dialog.evaluate!=='function'){atEnd=true;break;}
      atEnd=await dialog.evaluate(el=>{
        const list=[el,...el.querySelectorAll('*')].filter(n=>n.scrollHeight>n.clientHeight+8 && n.clientHeight>60 && /auto|scroll/.test(getComputedStyle(n).overflowY));
        const scroller=list.sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
        if(!scroller)return true;
        if(scroller.scrollTop+scroller.clientHeight>=scroller.scrollHeight-4)return true;
        scroller.scrollTop+=Math.max(100,scroller.clientHeight*0.8);return false;
      });
      if(atEnd && stable>=2)break;
      await sleep(300);
    }
    if(!all.size)throw new UserActionError('全部身份列表已打开，但未能可靠读取身份行，请导出诊断。');
    const iUserId=await identityCookieId(context);
    const personalId=await personalIdentityId(context);
    const activeId=iUserId || personalId;
    const snapshot=state();
    const acctRow=snapshot.accounts.find(a=>a.id===task.accountId);
    const matchPageForIdentity=(item)=>snapshot.pages.find(p=>{
      if(item.id && pageKnownIds(p).includes(String(item.id)))return true;
      const pSlug=pageSlugFromURL(p.url||'');
      if(item.slug && pSlug && pSlug.toLowerCase()===item.slug.toLowerCase())return true;
      const low=item.name.toLowerCase();
      const cleanStoredFb = sanitizeFacebookPageName(p.fbName);
      if(cleanStoredFb && cleanStoredFb.toLowerCase()===low)return true;
      if(p.name && p.name.trim().toLowerCase()===low)return true;
      return false;
    });
    const identities=[...all.values()].map(item=>{
      const matchedPage=matchPageForIdentity(item);
      const isPersonal=(item.id && (item.id===personalId || (acctRow?.fbid && item.id===String(acctRow.fbid)))) || (!matchedPage && acctRow?.name && item.name.toLowerCase()===acctRow.name.trim().toLowerCase());
      const resolvedId=item.id || (isPersonal ? (personalId || acctRow?.fbid || '') : (matchedPage?.id || ''));
      const surfaceCurrent = !isPersonal && iUserId && iUserId !== personalId
        && activePageMatchesSurface({...(liveSurfaceBeforeMenu || {}), menuActiveHeader: classicHeader, iUser: iUserId, personalId}, {id: resolvedId, actingId: matchedPage?.actingId || '', extraIds: matchedPage ? pageKnownIds(matchedPage) : [], name: item.name, altName: sanitizeFacebookPageName(matchedPage?.fbName) || matchedPage?.name || '', slug: item.slug || pageSlugFromURL(matchedPage?.url || ''), personal: false}).matched;
      if (surfaceCurrent && matchedPage && iUserId !== matchedPage.id) savePageActingId(matchedPage.id, iUserId);
      const isCurrent=(!!activeId && (resolvedId===activeId || (matchedPage && pageKnownIds(matchedPage).includes(activeId)))) || Boolean(item.selected) || Boolean(surfaceCurrent);
      return {
        key:item.key,
        id:resolvedId || (surfaceCurrent ? iUserId : ''),
        pageId:matchedPage?.id || '',
        url:item.url || matchedPage?.url || '',
        name:item.name,
        avatar:item.avatar || (isPersonal ? acctRow?.avatar : matchedPage?.avatar) || '',
        avatarMedia:(isPersonal ? acctRow?.avatarMedia : matchedPage?.avatarMedia) || '',
        selected:item.selected,
        current:isCurrent,
      };
    });
    const complete=classicMode ? true : (atEnd && stable>=2);
    store.update('刷新 Facebook 可切换身份',s=>{
      const a=s.accounts.find(a=>a.id===task.accountId);
      if(!a)return;
      a.availableIdentities=identities;
      a.identitiesCheckedAt=stamp();
      a.identitiesComplete=complete;
      for (const item of identities) {
        if (!item.pageId) continue;
        const p = s.pages.find(x => x.id === item.pageId);
        const cleanFb = sanitizeFacebookPageName(item.name);
        if (p && cleanFb && !sanitizeFacebookPageName(p.fbName)) p.fbName = cleanFb;
        if (p && item.avatar && /^https:\/\//i.test(item.avatar) && !p.avatar) {
          p.avatar = item.avatar;
        }
      }
      const current=identities.find(x=>x.current);
      if(current){
        const matchedPage=s.pages.find(p=>p.id===current.pageId || (current.id && pageKnownIds(p).includes(String(current.id))));
        const isPersonal=(current.id && (current.id===personalId || (a.fbid && current.id===String(a.fbid))));
        a.currentIdentity={
          id:current.id || activeId,
          pageId:matchedPage?.id || '',
          name:current.name,
          type:isPersonal?'personal':matchedPage?'page':'profile',
          avatar:current.avatar || (isPersonal ? a.avatar : matchedPage?.avatar) || '',
          avatarMedia:current.avatarMedia || (isPersonal ? a.avatarMedia : matchedPage?.avatarMedia) || '',
          updatedAt:stamp(),
        };
      }
    });
    // V8.1.91: 自动把从 Facebook 身份列表读到的专页头像缓存在本地（避免部分专页长期显示首字母无头像）
    if (typeof media?.cacheAvatarImage === 'function') {
      const missingAvatarPages = identities.filter(item => item.pageId && item.avatar && /^https:\/\//i.test(item.avatar) && !item.avatarMedia).slice(0, 12);
      if (missingAvatarPages.length) {
        setImmediate(async () => {
          for (const item of missingAvatarPages) {
            try { await media.cacheAvatarImage('pages', item.pageId, item.avatar); } catch {}
          }
        });
      }
    }
    await page.keyboard?.press('Escape');
    const scheduled=scheduleDelayedAutoClose(task.accountId,{reason:'identities-refreshed',taskId:task.id});
    change(task,{status:'succeeded',completed:1,message:'已读取 '+identities.length+' 个 Facebook 身份'+(complete?'':'（列表可能未加载完，可再次刷新）')+(scheduled?`（浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭）`:'')});
  }

  // V8.1.5 任务 3: 发布前检查 (preflight)。分阶段、只读核对真实环境,
  // 顺序: 页面加载完成 -> 登录状态 -> 实际专页身份核对 -> 打开目标
  // 专页/小组 -> (调用方在基线扫描后补跑) 近期真实帖文 + 小组规则/
  // 发布权限 + 重复内容检查。任一阶段失败即抛错、停在发帖前、不提交。
  // 身份阶段只认会话 cookie: 与目标专页一致才算通过; 会话是个人
  // 身份或其他身份时只记警告, 由后面的编辑器身份核对 (composer
  // gate) 作最终裁决 —— 会话 cookie 与编辑器作者链接不一致时
  // 编辑器为准 (V8.0.2 的真实场景: i_user 与专页 ID 不同, 但编辑器
  // 作者链接唯一匹配专页时仍可发帖)。
  async function runBrowserPreflight(task, {page, context, job, pageEntity, caption, targetURL, account}) {
    const settings = state().settings;
    const pageLoadWaitMs = clampPreflightPageLoadWaitMs(settings.preflightPageLoadWaitMs);
    const contentWaitMs = clampPreflightContentWaitMs(settings.preflightContentWaitMs);
    // V8.1.11: 首页/专页/小组三段各用自己的时间上限 (设置键已在
    // domain.cjs, 默认 5000 毫秒, 界面支持秒/分钟输入; 读不到时
    // clamp 回退到 15000 毫秒)。每段 goto 都有上限, 绝不无限等。
    const homeWaitMs = clampPrePublishStageWaitMs(settings.preflightHomeCheckWaitMs);
    const pageWaitMs = clampPrePublishStageWaitMs(settings.preflightPageCheckWaitMs);
    const groupWaitMs = clampPrePublishStageWaitMs(settings.preflightGroupCheckWaitMs);
    // V8.1.21: 真实浏览器环境下海外代理加载 Facebook 首页/专页/小组的 domcontentloaded
    // 常需 6–15 秒，5 秒容易误触发 Timeout 5000ms exceeded；导航超时保证至少 20 秒
    //（模拟测试 launchContext 仍沿用 stageWaitMs 以免拖慢超时单测）。
    const navTimeout = stageWaitMs => launchContext ? stageWaitMs : Math.max(stageWaitMs, pageLoadWaitMs, 20000);
    const pageUrl = 'https://www.facebook.com/' + encodeURIComponent(pageEntity.id);
    const pageIdMatches = sid => Boolean(sid) && pageKnownIds(pageEntity).includes(String(sid));
    const groupTarget = job.target && job.target !== '@page';
    // V8.1.12 A 路: “创建帖子”入口一次探测 (多角色, 见
    // browser-selectors.cjs 的 scanCreateEntry: button 角色 /
    // textbox 占位符 / div[role=button] / aria-label)。先在页面里
    // 直接扫 DOM; 页面不支持 evaluate (单测假页面: evaluate 对
    // 未知函数返回 undefined) 时退到旧的 visibleRole(button)
    // 判定, 并标记 supported:false —— 这种页面上重复轮询同一
    // 个跑不起来的探测没有意义, pollCreateEntry 见到该标记只探
    // 一次就收, 直接走编辑器实测。真浏览器上 evaluate 一定能跑
    // 这段扫描, 不会进这条分支。返回 {found, methods, checked,
    // supported}。
    const probeCreateEntry = async (pg) => {
      let supported = true;
      try {
        const scanned = await pg.evaluate(scanCreateEntry);
        if (scanned && typeof scanned === 'object' && typeof scanned.found === 'boolean') return {found: scanned.found, methods: Array.isArray(scanned.methods) ? scanned.methods : [], checked: Array.isArray(scanned.checked) ? scanned.checked : [], supported: true};
        supported = false;
      } catch { supported = false; }
      try { const found = await visibleRole(pg, 'button', SELECTORS.createNames); return {found: Boolean(found), methods: found ? ['button-role'] : [], checked: ['button-role'], supported}; } catch { return {found: false, methods: [], checked: ['button-role'], supported}; }
    };
    // V8.1.12 A 路: 入口轮询仍找不到时的降级实测 —— 直接尝试打开
    // 创建帖文编辑器并核对身份。编辑器能打开且身份通过, 说明发布
    // 权限真实存在 (只是首页没渲染出入口), 调用方放行并记警告;
    // 编辑器打不开 / 身份不通过, 才算权限不足的实在证据。打开的
    // 空编辑器随手关掉 (preparePost 稍后会重新打开); 取消信号原样
    // 抛出, 不吞成探测失败。
    const verifyEditorFallback = async (pg) => {
      let editorVerified = false, editorMethod = '', editorError = '';
      try {
        const composer = await getComposer(pg, task);
        const identity = await verifyComposer(composer.dialog, context, pageEntity);
        editorVerified = identity.verified === true;
        editorMethod = String(identity.method || '');
        if (!editorVerified) editorError = '编辑器已打开，但身份核对未通过（' + (editorMethod || 'unconfirmed') + '）。';
        else { try { await pg.keyboard?.press('Escape'); } catch {} }
      } catch (error) {
        if (error instanceof TaskCanceled) throw error;
        editorError = '编辑器实测失败：' + safeError(error).slice(0, 200);
      }
      return {editorVerified, editorMethod, editorError};
    };
    // V8.1.11 (P1-1): 发布前检查改为 打开浏览器 → 登录检查 →
    // 首页检查 → 专页检查 → 目标小组检查 → 正式发布。每段都有
    // 实际检查目的与结果 (检查项、期望、实际、通过/失败, 见
    // browser-preflight.cjs 的 assess*Check), 不靠计时或虚假互动。
    // 旧的 page-load / login / identity / target 四段保留 (是同一
    // 批核对的基础), 新增 home / page-home / group 三段, 顺序如上;
    // content 段仍在基线扫描后单独跑 (runPreflightContentCheck)。
    // 每段 goto 都有时间上限 (首页/专页/小组各用自己的设置键,
    // 默认 5000 毫秒), 绝不无限等。
    const stages = [
      {name: 'page-load', run: async () => {
        // V8.1.6: 等真实加载完成 —— 先等网络空闲 networkidle, 网络
        // 一直不空闲时退到 domcontentloaded; 超时用配置的页面加载
        // 等待 (默认 15 秒), 不是固定 sleep。假页面没有
        // waitForLoadState 时跳过此步, 只验 URL。
        const loaded = await waitForPageLoad(page, pageLoadWaitMs);
        if (!loaded.ok) return {ok: false, error: loaded.error || '页面加载等待超时, 未确认加载完成。'};
        if (!officialFacebookURL(page.url())) return {ok: false, error: '当前不是 Facebook 官方 HTTPS 页面。'};
        return {ok: true, warning: loaded.warning || '', detail: {route: diagnosticRoute(page.url()), loadMethod: loaded.method, loadMs: loaded.durationMs}};
      }},
      {name: 'login', run: async () => {
        const checked = await inspectLogin(page, context, account?.fbid || '');
        if (checked.state !== 'authenticated') return {ok: false, error: checked.message || '登录状态未确认。'};
        return {ok: true, detail: {state: 'authenticated'}};
      }},
      {name: 'home', run: async () => {
        // 首页检查: 打开 Facebook 首页, 核对登录状态与页面正常。
        await page.goto(FACEBOOK_HOME_URL, {waitUntil: 'domcontentloaded', timeout: navTimeout(homeWaitMs)});
        await sleep(1000); checkCanceled(task); ensureOfficial(page);
        const checked = await inspectLogin(page, context, account?.fbid || '');
        let articleCount = 0, hasFeed = false;
        try { const scan = await page.evaluate(articleScan); articleCount = Array.isArray(scan?.articles) ? scan.articles.length : 0; hasFeed = Boolean(scan?.hasFeed); } catch {}
        const assessed = assessHomeCheck({url: page.url(), loginState: checked.state, articleCount, hasFeed});
        if (!assessed.ok) return {ok: false, detail: assessed.detail, error: assessed.error};
        return {ok: true, warning: assessed.warning || '', detail: assessed.detail};
      }},
      {name: 'identity', run: async () => {
        const sessionId = await identityCookieId(context).catch(() => '');
        const personalId = await personalIdentityId(context).catch(() => '');
        if (pageIdMatches(sessionId)) return {ok: true, detail: {sessionIdentity: 'page'}};
        if (sessionId || personalId) return {ok: true, warning: 'session-cookie-mismatch', detail: {sessionIdentity: 'personal-or-other'}};
        return {ok: false, error: '没有有效的 Facebook 会话身份 (无 i_user/c_user), 无法核对专页身份。'};
      }},
      {name: 'page-home', run: async () => {
        // V8.1.14/V8.1.21: 真实浏览器发布目标是小组且会话已确认专页身份时，不再每次发帖都反复跳回专页首页，
        // 减少机械跳转；发到专页主页（@page）或会话未确认时仍正常检查专页首页。
        const preSessionId = await identityCookieId(context).catch(() => '');
        const preSessionIdentity = pageIdMatches(preSessionId) ? 'page' : (preSessionId ? 'personal-or-other' : '');
        if (groupTarget && !launchContext && preSessionIdentity === 'page') {
          return {ok: true, detail: {skippedForGroupTarget: true, sessionIdentity: 'page', groupTarget: true, pageName: pageEntity.name || ''}};
        }
        await page.goto(pageUrl, {waitUntil: 'domcontentloaded', timeout: navTimeout(pageWaitMs)});
        checkCanceled(task); ensureOfficial(page);
        const sessionId = await identityCookieId(context).catch(() => '');
        const sessionIdentity = pageIdMatches(sessionId) ? 'page' : (sessionId ? 'personal-or-other' : '');
        let articleCount = 0;
        try { const scan = await page.evaluate(articleScan); articleCount = Array.isArray(scan?.articles) ? scan.articles.length : 0; } catch {}
        let entryProbe = await pollCreateEntry({probe: () => probeCreateEntry(page), waitMs: Math.min(pageWaitMs, 2500), sleep});
        if (!entryProbe.found) {
          // 新版专页顶部封面+管理栏较长，发帖输入框常在首屏下方；向下轻滚一次后再探测。
          try { await page.evaluate(() => window.scrollBy(0, 380)); await sleep(400); } catch {}
          const remaining = Math.max(500, pageWaitMs - (entryProbe.waitedMs || 0));
          const retryProbe = await pollCreateEntry({probe: () => probeCreateEntry(page), waitMs: remaining, sleep});
          entryProbe = {
            ...retryProbe,
            waitedMs: (entryProbe.waitedMs || 0) + (retryProbe.waitedMs || 0),
            attempts: (entryProbe.attempts || 0) + (retryProbe.attempts || 0),
          };
        }
        let canCreatePost = entryProbe.found;
        let editorVerified = false, editorMethod = '', editorError = '';
        if (!canCreatePost && !(groupTarget && sessionIdentity === 'page')) ({editorVerified, editorMethod, editorError} = await verifyEditorFallback(page));
        const assessed = assessPageHomeCheck({onTarget: onPublishTarget(page.url(), {...job, target: '@page'}, pageEntity), sessionIdentity, articleCount, canCreatePost, pageName: pageEntity.name || '', url: page.url(), entryProbe, editorVerified, editorMethod, editorError, groupTarget});
        if (!assessed.ok) return {ok: false, detail: assessed.detail, error: assessed.error};
        return {ok: true, warning: assessed.warning || '', detail: assessed.detail};
      }},
      {name: 'target', run: async () => {
        if (onPublishTarget(page.url(), jobWithGroupAliases(job), pageEntity)) return {ok: true, detail: {route: diagnosticRoute(page.url())}};
        // 目标是小组时, 这次打开就是小组检查的导航, 用小组检查
        // 时间上限; 目标是专页时沿用页面加载等待。
        await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: groupTarget ? navTimeout(groupWaitMs) : navTimeout(pageLoadWaitMs)});
        await sleep(1000); checkCanceled(task);
        if (groupTarget) {
          const redirectedSlug = groupSlugFromURL(page.url());
          if (redirectedSlug && redirectedSlug !== String(job.target).toLowerCase() && /^\/groups\/[^/]+\/?$/i.test((() => { try { return new URL(page.url()).pathname; } catch { return ''; } })())) {
            persistGroupAlias(job.target, [redirectedSlug]);
          }
        }
        if (onPublishTarget(page.url(), jobWithGroupAliases(job), pageEntity)) return {ok: true, detail: {route: diagnosticRoute(page.url())}};
        return {ok: false, error: '打开目标专页/小组后仍不在目标位置。'};
      }},
    ];
    if (groupTarget) {
      stages.push({name: 'group', run: async () => {
        // 目标小组检查: 已在目标小组, 核对小组规则 (待审核提示)、
        // 创建帖子入口 (发布权限) 与重复内容 (同作者同正文)。
        // V8.1.12 A 路: 与 page-home 同口径 —— 多角色轮询探测
        // (preflightGroupCheckWaitMs 为上限), 仍找不到时降级去
        // 编辑器实测; 待审核与重复内容仍是独立硬拦, 优先于实测放行。
        let scan = null;
        try { scan = await page.evaluate(articleScan); } catch {}
        const entryProbe = await pollCreateEntry({probe: () => probeCreateEntry(page), waitMs: groupWaitMs, sleep});
        let canCreatePost = entryProbe.found;
        let editorVerified = false, editorMethod = '', editorError = '';
        if (!canCreatePost) ({editorVerified, editorMethod, editorError} = await verifyEditorFallback(page));
        const jobAliased = jobWithGroupAliases(job);
        const content = scan ? checkPreflightContent({scan: {...scan, pendingApproval: false}, job: jobAliased, page: pageEntity, caption, maxArticles: clampPreflightContentCheckCount(settings.preflightContentCheckCount)}) : {detail: {duplicateCaptionCandidate: false}};
        const assessed = assessGroupCheck({onTarget: onPublishTarget(page.url(), jobAliased, pageEntity), pendingApproval: false, canCreatePost, duplicate: Boolean(content.detail?.duplicateCaptionCandidate), articleCount: Array.isArray(scan?.articles) ? scan.articles.length : 0, url: page.url(), entryProbe, editorVerified, editorMethod, editorError});
        if (!assessed.ok) return {ok: false, detail: assessed.detail, error: assessed.error};
        return {ok: true, warning: assessed.warning || '', detail: {...assessed.detail, groupHasPendingBanner: Boolean(scan?.pendingApproval)}};
      }});
    }
    const result = await runPreflightStages(stages, {logger, taskId: task.id, jobId: job.id});
    task.preflight = result;
    if (!result.passed) {
      const failed = result.stages.find(s => !s.ok);
      throw new UserActionError(`发布前检查未通过 (${failed?.name || 'preflight'}): ${failed?.error || '检查未通过'}; 未提交。`, 'failed');
    }
    // 内容检查等待: 在基线扫描前等真实信息流加载, 不是无意义停留。
    // 基线滚动本身也会再等; 这里只等配置的时长, 0 表示不等。
    if (contentWaitMs > 0) {
      await step(task, page, `发布前检查: 等待目标页面内容加载 (${contentWaitMs} 毫秒)…`);
      await sleep(contentWaitMs);
      checkCanceled(task);
    }
    await step(task, page, '发布前检查通过: 页面、登录、专页身份与目标位置均已核对');
    return result;
  }
  // Preflight 的内容阶段: 用调用方刚取到的真实基线扫描作判断
  // (不另起一次扫描, 避免重复读页), 只认两条失败: 同作者同正文
  // 的重复帖文, 或页面提示帖文待审核。未加载到帖文只记警告。
  async function runPreflightContentCheck(task, {scan, job, pageEntity, caption}) {
    const checkCount = clampPreflightContentCheckCount(state().settings.preflightContentCheckCount);
    const effectiveScan = (job.target && job.target !== '@page' && scan) ? {...scan, pendingApproval: false} : scan;
    const result = await runPreflightStages([
      {name: 'content', run: async () => {
        const checked = checkPreflightContent({scan: effectiveScan, job, page: pageEntity, caption, maxArticles: checkCount});
        if (!checked.ok) return {ok: false, detail: checked.detail, error: checked.error};
        return {ok: true, warning: checked.warning || '', detail: checked.detail};
      }},
    ], {logger, taskId: task.id, jobId: job.id});
    task.preflight = {...(task.preflight || {passed: true, stages: []}), stages: [...(task.preflight?.stages || []), ...result.stages], passed: result.passed, failedStage: result.failedStage};
    if (!result.passed) {
      const failed = result.stages.find(s => !s.ok);
      throw new UserActionError(`发布前检查未通过 (content): ${failed?.error || '检查未通过'}; 未提交。`, 'failed');
    }
    return result;
  }

  async function preparePost(task, id, submit) {
    let resources = jobResources(id), {job, page: pageEntity, a, group, accounts: candidateAccounts} = resources;
    if (['posted', 'canceled', 'needs_review'].includes(job.status) || job.submissionAttemptedAt) throw new UserActionError('此任务已发布、已取消或需要人工核查，不能直接重新发送。');
    if (submit && (job.mode !== 'automatic' || !job.armedAt || !['armed', 'running'].includes(job.status))) throw new UserActionError('自动提交必须先在排帖计划中明确启动此任务。');
    if (!submit && !['queued', 'paused', 'failed', 'armed', 'waiting_interval', 'running', 'awaiting_review'].includes(job.status)) throw new UserActionError('此任务当前不能准备发布。');
    // V8.1.8: 四阶段之一起点。asset 检查必须在 resolveJobFile 之前:
    // 模式 ⑦ 拼接图未生成时, resolveJobFile 的 ensurePost 兜底会用
    // 原图代替 —— 这里先拦住 (见 checkAssetPreflight)。彩色背景
    // 模式 ④⑤ 不使用拼接图, asset 阶段直接放行。
    setJobPhase(id, 'preflight');
    // V8.1.10: 彩色背景能力检查 (跑在 asset 之前): 直接适配任务
    // (publishMethod 'color-bg-direct') 校验通过即放行自动派发;
    // 人工辅助任务 (blockAuto) 进 awaiting_manual, 调度器不再派发,
    // 只能由人工在插件里发完后登记链接或取消; 背景 ID 无效时停在
    // 提交前。普通任务 applies:false, 原样放行。
    {
      const colorBgAssessment = assessColorBgPreflight({job, caption: job.caption || '', hasMedia: Boolean(job.assetMedia)});
      if (colorBgAssessment.applies) {
        task.preflight = {...(task.preflight || {passed: true, stages: []}), stages: [...(task.preflight?.stages || []), {name: 'color-bg-capability', ok: colorBgAssessment.ok, detail: colorBgAssessment.detail, error: colorBgAssessment.error || ''}], passed: colorBgAssessment.ok, failedStage: colorBgAssessment.ok ? '' : 'color-bg-capability'};
        if (!colorBgAssessment.ok) throw new UserActionError(`发布前检查未通过 (color-bg-capability): ${colorBgAssessment.error || '背景样式无效'}; 未提交。`, 'failed');
        if (colorBgAssessment.blockAuto) {
          setJob(id, {status: 'awaiting_manual', error: '彩色背景任务需人工在插件中完成发布：' + (colorBgAssessment.detail?.reason || '请按任务详情的人工步骤操作。')}, '彩色背景任务等待人工操作');
          change(task, {status: 'needs_user', completed: 1, message: '彩色背景任务需人工完成发布，已进入等待人工操作状态，不会自动发帖。'});
          return;
        }
      }
    }
    await checkAssetPreflight(task, job);
    await step(task, null, '核对排帖内容和本地素材');
    const rawFiles = await resolveJobFiles(job); checkCanceled(task);
    const livePostForRepeat = state().posts.find(p => p.id === job.post) || null;
    const desiredRepeat = Math.min(10, Math.max(1, Math.trunc(Number(livePostForRepeat?.mediaRepeatCount ?? job.assetMediaRepeatCount) || 1)));
    const isVideoAsset = String(job.assetMime || '').startsWith('video/') || job.publishMode === 'video' || job.publishMode === 'reels';
    const expandedMedia = (!isVideoAsset && desiredRepeat > 1 && rawFiles.length > 0)
      ? expandRepeatedImageFiles(rawFiles, desiredRepeat, { jobId: id, dataDir })
      : { files: rawFiles, repeatCount: 1, cleanup: () => {} };
    const files = expandedMedia.files;
    const file = files[0] || '';
    if (expandedMedia.repeatCount > 1) {
      logger?.info('图片重复上传展开', JSON.stringify({ taskId: task.id, jobId: id, sourceCount: rawFiles.length, repeatCount: expandedMedia.repeatCount, uploadCount: files.length }));
    }
    try {
    job = jobResources(id).job;
    const caption = (job.caption || '') + (job.promo ? '\n' + job.promo : '');
    // V8.1.8: 像素核对的门控只看去掉 promo 后的正文。合成图任务即使
    // caption 为空、只要填了 promo, caption 也非空, 旧门控会跳过像素
    // 核对; 去 promo 后为空才算“无正文”, 像素核对正常跑。
    const captionWithoutPromo = job.caption || '';
    if (!caption.trim() && !file) throw new UserActionError('帖文正文和素材均为空，已阻止发布。', 'failed');
    // IDs, rather than an editable display URL, determine where a job publishes.
    const targetURL = group ? 'https://www.facebook.com/groups/' + encodeURIComponent(group.id) : 'https://www.facebook.com/' + encodeURIComponent(pageEntity.id);
    if (!officialFacebookURL(targetURL)) throw new UserActionError('专页或小组网址无效。', 'failed');
    // One job, several accounts: try them in order until one can post as
    // this Page. The order is fixed — switch to the Page identity FIRST,
    // then browse (warm-up), then post — never the other way round.
    const existingDraft = draftPages.get(id)?.page;
    const draftAccountId = draftPages.get(id)?.accountId || '';
    const runningOtherAccountIds = () => (queue.status().runningTasks || [])
      .filter(t => t.taskId !== task.id)
      .flatMap(t => t.accountIds || []);
    const isCooldownAccount = acc => Boolean(acc && (acc.cooldown === true || acc.status === 'account_restricted' || acc.status === 'disabled' || acc.status === 'banned'));
    let candidates = [...candidateAccounts].filter(x => !isCooldownAccount(x));
    // V8.1.32/V8.1.33: 若排帖原指定账号均已进入受限冷却期，自动按“近期可正常发帖成功账号优先”
    // 从同专页其他正常绑定账号接手，绝不再拉起冷却中的账号。
    if (!candidates.length && !existingDraft) {
      candidates = rankHealthyAccountsForPage(pageEntity.id, state());
    }
    // V8.1.29: 调度器多浏览器并发时若为本任务选定了空闲账号 preferredAccountId，
    // 将其置为首位候选，避免与同专页其他并行浏览器撞号。
    if (task.preferredAccountId && !existingDraft) {
      const prefIdx = candidates.findIndex(x => x.id === task.preferredAccountId);
      if (prefIdx > 0) candidates = [candidates[prefIdx], ...candidates.slice(0, prefIdx), ...candidates.slice(prefIdx + 1)];
    }
    // V8.1.30: 除首位执行账号外，其余备用候选按随机顺序排列，避免异常切换总撞到同一个备用号。
    if (candidates.length > 2 && !existingDraft) {
      candidates = [candidates[0], ...shuffleWithRng(candidates.slice(1), rng)];
    }
    // A draft prepared earlier is tied to the account that made it; only
    // that account may resume it.
    if (existingDraft && draftAccountId) candidates = candidateAccounts.filter(x => x.id === draftAccountId);
    if (!candidates.length) {
      if (isCooldownAccount(a)) {
        throw new UserActionError(`该专页绑定的账号均处于受限冷却期，已暂停发帖等待你手动恢复或为专页绑定其他正常账号。`, 'failed');
      }
      candidates = [a];
    }
    const triedAccountIds = new Set();
    const failoverHistory = [];
    let verifiedPersonalAccount = false, context, page, startedOnTarget = false;
    let jobMatch, learnGroupAliases, before, beforeLinks = [];
    let isColorBgDirect = false, isPageReels = false, skipFeedComposer = false;
    let composer, identity = {verified: false, method: 'composer-unavailable'}, openError;

    // V8.1.30: 提交前全链路自动随机切号 —— 只要尚未真正点击发布（submissionAttempted 为假），
    // 无论是封号/受限、登录失效、无法切换专页身份、发布前检查无专页/小组权限，还是编辑器身份未通过核对，
    // 都会自动关闭异常号浏览器，随机挑选同专页其他已绑定空闲账号继续发帖，不轻判失败。
    while (true) {
    checkCanceled(task);
    verifiedPersonalAccount = false; context = undefined; page = undefined; startedOnTarget = false;
    composer = undefined; identity = {verified: false, method: 'composer-unavailable'}; openError = undefined;
    const failures = [];
    let fallback = null;
    for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx++) {
      const candidate = candidates[candidateIdx];
      checkCanceled(task);
      // V8.1.29: 备用账号正在被其他并发任务使用时跳过，避免抢占同一账号浏览器
      if (candidateIdx > 0 && runningOtherAccountIds().includes(candidate.id)) {
        failures.push((candidate.name || candidate.id) + '：账号浏览器正在执行其他任务');
        continue;
      }
      triedAccountIds.add(candidate.id);
      try {
        let candidateVerified = false;
        if (state().settings.autoLoginOnTask !== false) {
          change(task, {message: '发帖前核对登录账号和二步验证（' + (candidate.name || candidate.id) + '）'});
          const result = await loginOne(task, candidate.id);
          if (!result.verified) {
            throw new UserActionError(result.message || '发布账号尚未验证。', result.restricted ? 'account_restricted' : 'needs_user');
          }
          candidateVerified = true;
        }
        // An unrelated pending review cannot silently starve every later job.
        // Preserve its draft in its own tab, and use another tab for this job.
        const keepOtherDraft = hasDraft(candidate.id, id);
        const candidateContext = await contextFor(candidate.id, {allowDraft: true, excludingJob: id});
        const candidatePage = existingDraft && candidateContext.pages().includes(existingDraft) && !existingDraft.isClosed?.() ? existingDraft : await getPage(candidateContext, {fresh: keepOtherDraft, taskId: task.id, jobId: task.jobId, accountId: candidate.id, kind: 'publish'});
        registerPage(candidatePage, {taskId: task.id, jobId: task.jobId, accountId: candidate.id, kind: 'publish'});
        if (state().settings.showBrowserWindow !== false) await candidatePage.bringToFront();
        if (keepOtherDraft) await step(task, candidatePage, '另有帖文待核查：已打开独立标签页，不会覆盖旧草稿');
        if (candidatePage !== existingDraft) {
          // Switch to the Page identity BEFORE browsing or posting.
          const wasOnTarget = onPublishTarget(candidatePage.url(), jobWithGroupAliases(job, group), pageEntity);
          if (!wasOnTarget) {
            await step(task, candidatePage, group ? '打开目标小组，准备切换身份' : '打开目标专页，准备切换身份');
            await recover(task, candidatePage, '打开目标页面', async () => {
              await candidatePage.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}); await sleep(1000); checkCanceled(task);
            });
          }
          startedOnTarget = wasOnTarget;
          let authenticated = await inspectLogin(candidatePage, candidateContext, candidateVerified ? '' : (candidate.fbid || ''));
          // V8.1.21: 导航到目标页后 Facebook SPA 顶部栏可能需要 2–6 秒完成水合；
          // 若已检测到登录 Cookie 但页面仍在渲染，短暂重试最多 3 次，避免误报未进入主页。
          for (let authRetry = 0; authRetry < 3 && authenticated.state === 'unknown'; authRetry++) {
            await sleep(2000); checkCanceled(task);
            authenticated = await inspectLogin(candidatePage, candidateContext, candidateVerified ? '' : (candidate.fbid || ''));
          }
          if (authenticated.state === 'account_restricted') {
            throw new UserActionError(authenticated.message || '当前账号受限或已被封禁，正在切换其他账号浏览器。', 'account_restricted');
          }
          if (authenticated.state !== 'authenticated') throw new UserActionError(authenticated.message || '发布账号尚未验证，请先完成账号登录。');
          if (!fallback) fallback = {candidate, context: candidateContext, page: candidatePage, verified: candidateVerified};
          if (state().settings.autoSelectPageIdentity !== false) {
            pageEntity = await resolveExpectedPage(candidateContext, pageEntity, task);
            // Smart switch: only switch when the identity is actually wrong.
            // The session cookie proves it when it already matches any known
            // numeric ID of the Page (canonical ID, actingId, or profile.php?id=
            // configured in page.url).
            const sessionId = await identityCookieId(candidateContext);
            const alreadyPage = !!sessionId && pageKnownIds(pageEntity).includes(String(sessionId));
            if (!alreadyPage) {
              let preComposer = null, preIdentity = {verified: false, method: 'composer-unavailable'};
              try {
                preComposer = await getComposer(candidatePage, task);
                preIdentity = await verifyComposer(preComposer.dialog, candidateContext, pageEntity);
              } catch (error) { if (error instanceof TaskCanceled || error?.code === 'account_restricted') throw error; }
              if (preIdentity.verified) {
                // Already the Page: close the empty composer and continue.
                // The warm-up runs next, then the normal composer gate.
                try { await candidatePage.keyboard?.press('Escape'); } catch {}
              } else {
                if (preComposer && (await preComposer.editor.innerText()).trim()) throw new UserActionError('编辑器已有内容但身份尚未核对，已保留草稿。请先确认当前身份与专页链接。');
                try { await candidatePage.keyboard?.press('Escape'); } catch {}
                const switched = await ensurePageIdentity(candidatePage, candidateContext, pageEntity, task);
                if (!switched.verified) throw new UserActionError('无法切换到目标专页身份：' + identityMethodText(switched.method) + '。');
                if (switched.actingId) pageEntity = {...pageEntity, actingId: switched.actingId};
              }
            }
          }
        }
        // This account can post as the Page. Keep it and stop trying others.
        a = candidate; context = candidateContext; page = candidatePage; verifiedPersonalAccount = candidateVerified;
        // V8.1.5 任务 2: 记住实际发帖的账号。任务创建时的 job.account
        // 只是首选, 备用账号接手后发帖浏览器属于备用账号; 自动关闭
        // 必须按这个账号找 context, 不能按原账号关错窗口。
        task.postingAccountId = candidate.id;
        break;
      } catch (error) {
        if (error instanceof TaskCanceled) throw error;
        const errMsg = safeError(error);
        const isRestricted = error?.code === 'account_restricted' || /账号受限|受限冷却|已被封禁|已被停用|已被锁定|特定操作已被限制|某些操作已被限制|异常活动|在你的移动设备上打开\s*Facebook|open facebook on your mobile device|account suspended|account has been disabled/i.test(errMsg);
        const switchable = isAccountSwitchableError(error);
        failures.push((candidate.name || candidate.id) + '：' + errMsg);
        logger?.info('发帖账号备用切换', JSON.stringify({taskId: task.id, jobId: id, accountId: candidate.id, restricted: isRestricted, switchable, error: errMsg}));
        if (isRestricted) {
          if (fallback?.candidate?.id === candidate.id) fallback = null;
          await closeContextOnly(candidate.id).catch(() => {});
          await enterAccountCooldown(candidate.id, {reason: errMsg, taskId: task.id, jobId: id});
        }
        if (switchable && !existingDraft) {
          // V8.1.30: 自动随机挑选同专页其他已绑定空闲账号加入候选，不限定于初始备用列表。
          const queuedIds = new Set([...triedAccountIds, ...candidates.map(x => x.id)]);
          const randomNext = pickRandomFallbackAccount({pageId: job.page, triedIds: [...queuedIds], state: state(), busyAccountIds: runningOtherAccountIds(), rng});
          if (randomNext) {
            candidates.push(randomNext);
          }
          if (candidateIdx + 1 < candidates.length) {
            const nextAcct = candidates[candidateIdx + 1];
            change(task, {message: `账号 ${candidate.name || candidate.id} ${isRestricted ? '受限进入冷却期' : '身份或专页权限异常'}，已自动转移至 ${nextAcct.name || nextAcct.id}`});
            logger?.info('账号异常自动切换浏览器', JSON.stringify({taskId: task.id, jobId: id, reason: isRestricted ? 'account_restricted' : 'account_switchable_error', fromAccountId: candidate.id, toAccountId: nextAcct.id}));
          }
        }
      }
    }
    if (!page && fallback) {
      // No account switched early, but one is logged in on the target and
      // the composer gate below can still prove the identity. Use it; the
      // gate remains authoritative and stops the post if the identity is
      // wrong.
      a = fallback.candidate; context = fallback.context; page = fallback.page; verifiedPersonalAccount = fallback.verified;
      task.postingAccountId = a.id;
      logger?.info('发帖账号备用切换', JSON.stringify({taskId: task.id, jobId: id, accountId: a.id, error: 'early-switch-failed; composer gate decides', failures}));
    }
    if (!page) {
      const randomNext = !existingDraft ? pickRandomFallbackAccount({pageId: job.page, triedIds: [...triedAccountIds], state: state(), busyAccountIds: runningOtherAccountIds(), rng}) : null;
      if (randomNext) {
        candidates = [randomNext];
        change(task, {message: `当前账号无法发帖，已自动随机切换至 ${randomNext.name || randomNext.id}`});
        continue;
      }
      throw new UserActionError('所有账号都无法以目标专页身份发帖：' + [...failoverHistory, ...failures].join('；'), 'failed');
    }
    // V8.1.23: 没被选中的备用账号浏览器及时关闭，避免占满浏览器名额、挡住后续备用切换。
    for (const loser of candidates) {
      if (!loser || loser.id === a.id || !contexts.has(loser.id) || hasDraft(loser.id)) continue;
      if (runningOtherAccountIds().includes(loser.id)) continue;
      try { await closeContextOnly(loser.id); logger?.info('关闭未使用的备用账号浏览器', JSON.stringify({taskId: task.id, jobId: id, accountId: loser.id})); } catch {}
    }
    // The winning account posts this job. Persist it so the submit-time
    // snapshot check and the scheduler agree on which account is in use.
    if (a.id !== job.account) {
      setJob(id, {account: a.id}, '发帖账号切换为备用账号');
      job = {...job, account: a.id};
    }
    if (task.accountIds && !task.accountIds.includes(a.id)) change(task, {accountIds: [...task.accountIds, a.id]});
    try {
    // Pre-post warm-up: browse like a normal person before posting. Skipped
    // when this job's own draft tab is being reused (navigating away would
    // lose the draft), and when the setting is off. Already on the target:
    // browse the target feed in place instead of jumping home first.
    // Browsing only — never likes, comments or shares — and a failed
    // browse never fails the post.
    // V8.1.34: 记录进入本条任务前浏览器是否本就已保持开启（真人化会话保活）
    const wasAlreadyWarm = Boolean(contexts.has(a.id) && !isContextClosed(contexts.get(a.id)));
    if (state().settings.warmUpBeforePost !== false && page !== existingDraft) {
      const humanMode = state().settings.humanLikeSession !== false;
      const lastFull = warmUpAt.get(a.id) || 0;
      const warmUpDurationMs = clampWarmUpDurationMs(state().settings.warmUpDurationMs, DEFAULT_WARMUP_DURATION_MS);
      // 真人化随机养号节奏：如果浏览器本来就开着刚发完上一帖，不会每次都机械地回首页重刷一遍，
      // 而是随机选择：轻度在当前/目标页浏览片刻（~60%）、偶尔回首页随便刷几下（~25%）、或像真人顺手直接发帖（~15%）。
      let skipWarmup = false;
      let full = !(launchContext && startedOnTarget) && clock() - lastFull > 30 * 60 * 1000;
      let effectiveDurationMs = warmUpDurationMs;
      let effectiveJitter = humanMode ? 0.38 : 0.25;
      if (humanMode && wasAlreadyWarm && !launchContext && warmUpDurationMs > 0) {
        const mood = typeof rng === 'function' ? rng() : Math.random();
        if (mood < 0.15) {
          skipWarmup = true;
          await step(task, page, '浏览器会话已热启动：本次直接进入发帖流程（真人化随机节奏）');
        } else if (mood < 0.75) {
          full = false;
          effectiveDurationMs = Math.max(3000, Math.round(warmUpDurationMs * (0.25 + (typeof rng === 'function' ? rng() : Math.random()) * 0.30)));
        } else {
          full = true;
          effectiveDurationMs = Math.max(5000, Math.round(warmUpDurationMs * (0.45 + (typeof rng === 'function' ? rng() : Math.random()) * 0.35)));
        }
      }
      if (!skipWarmup) {
        const warmed = await warmUpBrowse(page, {
          sleep,
          step: msg => step(task, page, msg),
          full,
          groupUrl: group ? targetURL : '',
          targetDurationMs: effectiveDurationMs,
          jitterRatio: effectiveJitter,
          isCanceled: () => stopped || task.cancelRequested,
        });
        if (full) warmUpAt.set(a.id, clock());
        logger?.info('发帖前浏览养号', JSON.stringify({taskId: task.id, jobId: id, accountId: a.id, full, wasAlreadyWarm, openedPost: warmed.openedPost, openedCount: warmed.openedCount || 0, stages: warmed.stages, presetMs: warmUpDurationMs, targetMs: warmed.targetMs ?? null, actualMs: warmed.actualMs ?? null}));
      }
      checkCanceled(task);
    }
    jobMatch = jobWithGroupAliases(job, group);
    learnGroupAliases = scan => {
      if (!group || !scan) return;
      const inferred = inferGroupSlugFromScan(scan, jobMatch, group);
      if (!inferred.length) return;
      const merged = [...new Set([...(jobMatch.targetAliases || []), ...inferred])];
      if (merged.length !== (jobMatch.targetAliases || []).length) {
        jobMatch = {...job, targetAliases: merged};
        persistGroupAlias(group.id, inferred);
        logger?.info('识别小组自定义短链接', JSON.stringify({taskId: task.id, jobId: id, groupId: group.id, aliases: merged}));
      }
    };
    if (!onPublishTarget(page.url(),jobMatch,pageEntity)) {
      await step(task, page, group ? '打开目标小组，准备发布' : '打开目标专页，准备发布');
      await recover(task, page, '打开目标页面', async () => {
        await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}); await sleep(1000); checkCanceled(task);
      });
    } else await step(task,page,'已在目标页面，直接检查发帖编辑器');
    if (await isClassicMenuOpen(page)) await page.keyboard?.press('Escape');
    const authenticated = await inspectLogin(page, context, verifiedPersonalAccount ? '' : (a.fbid || ''));
    if (authenticated.state === 'account_restricted') {
      throw new UserActionError(authenticated.message || '当前账号受限或已被封禁，正在切换其他账号浏览器。', 'account_restricted');
    }
    if (authenticated.state !== 'authenticated') throw new UserActionError(authenticated.message || '发布账号尚未验证，请先完成账号登录。');
    // V8.1.5 任务 3: 发帖前分阶段检查 (页面加载 -> 登录 -> 专页身份 ->
    // 目标位置), 失败即停在发帖前; 内容阶段在基线扫描后补跑。
    await runBrowserPreflight(task, {page, context, job, pageEntity, caption, targetURL, account: a});
    if (state().settings.previewBeforePublish !== false) await step(task,page,'发布前内容预检：检查当前页面已加载的近期帖文及重复内容');
    before = await page.evaluate(articleScan); before.currentURL=page.url();
    // The feed lazy-loads: the 2026-11-28 run took its baseline after only 3
    // articles (5 links), so posts that already existed looked "new" after
    // submit. V8.1.6: 至少滚 2 次, 然后继续滚直到已加载帖文达到内容
    // 检查数量 (3 条) 或触到滚动上限 (6 次) / 内容检查时间上限
    // (preflightContentWaitMs, 默认 5 秒) —— 不是固定次数, 也不是
    // 无意义停留, 每次滚动都在等真实信息流加载。
    let baselineScrolls = 0;
    const baselineStarted = Date.now();
    const contentTimeLimitMs = clampPreflightContentWaitMs(state().settings.preflightContentWaitMs);
    const checkCount = clampPreflightContentCheckCount(state().settings.preflightContentCheckCount);
    for (let n = 0; n < PREFLIGHT_MAX_BASELINE_SCROLLS; n++) {
      if (n >= 2 && !shouldKeepScrolling({articleCount: before.articles?.length || 0, scrollsDone: baselineScrolls, elapsedMs: Date.now() - baselineStarted, maxArticles: checkCount, maxScrolls: PREFLIGHT_MAX_BASELINE_SCROLLS, timeLimitMs: contentTimeLimitMs})) break;
      checkCanceled(task);
      try {
        await page.evaluate(() => { const feed = document.querySelector('[role="feed"]'); if (feed) feed.scrollTop = feed.scrollHeight; window.scrollTo(0, document.body.scrollHeight); });
        await sleep(1200);
        const more = await page.evaluate(articleScan); more.currentURL = page.url();
        before = mergeArticleScans(before, more);
        baselineScrolls++;
      } catch (error) { logger?.info('发布前基线滚动加载失败', JSON.stringify({taskId: task.id, jobId: id, scroll: n + 1, error: safeError(error).slice(0, 200)})); break; }
    }
    learnGroupAliases(before);
    // V8.1.52: 基线同时合并当前信息流链接 + 本目标已保存的历史发布记录/任务链接，
    // 防止小组信息流按“最相关”懒加载导致已存在的旧帖被误当成“刚发布的新帖”。
    const knownTargetLinks = [
      ...(state().records || []).map(r => r?.link).filter(l => l && targetMatches(l, jobMatch, pageEntity)),
      ...(state().jobs || []).filter(j => j && j.id !== id && j.link).map(j => j.link).filter(l => targetMatches(l, jobMatch, pageEntity)),
    ];
    beforeLinks = [];
    for (const l of [...before.articles.flatMap(a => a.links||[]), ...(before.confirmationLinks || []), ...knownTargetLinks]) {
      if (l && !beforeLinks.some(x => samePost(x, l))) beforeLinks.push(l);
    }
    // V8.1.5 任务 3: 内容阶段 (近期真实帖文 + 小组规则/发布权限 +
    // 重复内容检查), 用刚取到的基线扫描判断; 重复或待审核即停,
    // 未提交。旧的“发布前内容预检”日志保留在下面, 只作参考。
    await runPreflightContentCheck(task, {scan: before, job: jobMatch, pageEntity, caption});
    // V8.1.8: 发布前检查实际耗时 (各阶段 durationMs 之和) 记进 job 行
    // 与日志 (任务 10 诊断); 然后进入 publishing 阶段。
    const preflightDurationMs = (task.preflight?.stages || []).reduce((sum, s) => sum + (Number(s.durationMs) || 0), 0);
    setJob(id, {preflightDurationMs}, '发布前检查完成');
    logger?.info('发布前检查完成', JSON.stringify({taskId: task.id, jobId: id, durationMs: preflightDurationMs, preflightDurationMs, stages: (task.preflight?.stages || []).map(s => ({name: s.name, durationMs: s.durationMs, ok: s.ok})), sourceFile: 'src/main/browser.cjs', sourceFunction: 'preparePost'}));
    if ((state().jobs.find(j => j.id === id)?.phase || '') !== 'publishing') setJobPhase(id, 'publishing');
    // V8.1.12 A 路: 人工预览 (设置键 preflightManualPreviewMs,
    // 默认 0 = 不预览)。检查全部通过后, 按顺序实际打开【目标小组页】
    // 再打开【专页主页】, 在用户设置的预览时长内停在浏览器里等人工
    // 自由查看; 时长 0 跳过。预览期间只打开页面, 不做点赞/评论/
    // 任何互动; 提前完成走 jobs:finish-preview (finishManualWait),
    // 时间到自动继续。实际浏览过的 URL 序列记进日志与任务记录
    // (task.manualPreview)。导航单站失败只记进结果, 不拦发帖。
    const previewStops = [];
    if (group) previewStops.push({kind: 'group', label: '目标小组', url: 'https://www.facebook.com/groups/' + encodeURIComponent(group.id)});
    else previewStops.push({kind: 'page', label: '专页主页', url: 'https://www.facebook.com/' + encodeURIComponent(pageEntity.id)});
    previewStops.push({kind: 'home', label: 'Facebook 首页', url: FACEBOOK_HOME_URL});
    const previewWait = await runManualBrowse({
      stops: previewStops,
      totalMs: state().settings.preflightManualPreviewMs,
      goto: async (url, stop) => {
        await step(task, page, '发布前人工预览：正在打开' + stop.label + '…');
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30000});
        if (state().settings.showBrowserWindow !== false) await page.bringToFront().catch(() => {});
      },
      wait: ms => manualWaiter.wait(task, {kind: 'preflight-preview', ms, label: '发布前人工预览', isCanceled: () => stopped || task.cancelRequested}),
      isCanceled: () => stopped || task.cancelRequested,
    });
    if (previewWait.canceled) throw new TaskCanceled();
    task.manualPreview = {visitedUrls: previewWait.visitedUrls, stops: previewWait.stops, waitedMs: previewWait.waitedMs, finishedEarly: previewWait.finishedEarly};
    if (!previewWait.skipped) {
      logger?.info('发布前人工预览结束', JSON.stringify({taskId: task.id, jobId: id, waitedMs: previewWait.waitedMs, finishedEarly: previewWait.finishedEarly, timedOut: previewWait.timedOut, visitedUrls: previewWait.visitedUrls, sourceFile: 'src/main/browser.cjs', sourceFunction: 'preparePost'}));
      if (!onPublishTarget(page.url(), jobMatch, pageEntity)) {
        await step(task, page, group ? '人工预览结束，回到目标小组准备发布' : '人工预览结束，回到目标专页准备发布');
        await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000});
        await sleep(800);
        checkCanceled(task);
      }
    }
    if (state().settings.previewBeforePublish !== false) {
      const review=scanEvidenceSummary({scan:before,job:jobMatch,page:pageEntity,caption});
      const reviewed=Math.min(3,review.articleCount);
      const duplicate=review.articleDetails.slice(0,reviewed).some(a=>a.authorMatched&&a.captionMatched);
      logger?.info('发布前内容预检',JSON.stringify({taskId:task.id,jobId:id,accountId:a.id,target:job.target,loadedArticles:review.articleCount,reviewedArticles:reviewed,hasFeed:review.hasFeed,duplicateCaptionCandidate:duplicate,mediaOnly:!comparableCaption(caption),reviewScope:'already-loaded-visible-content',checked:review.articleDetails.slice(0,reviewed)}));
      await step(task,page,reviewed?'预检已检查 '+reviewed+' 条已加载帖文'+(duplicate?'；发现相同正文，请留意重复发布':''):'预检未发现已加载帖文，不能确认小组内容；未模拟浏览');
      checkCanceled(task);
    }
    const {articleDetails:baselineDetails,...baselineOverview}=scanEvidenceSummary({scan:before,job:jobMatch,page:pageEntity,caption,beforeLinks});
    logger?.info('发布前链接基线',JSON.stringify({taskId:task.id,jobId:id,target:job.target,mediaOnly:!comparableCaption(caption),captionLength:comparableCaption(caption).length,assetPresent:!!file,assetMime:job.assetMime||'',baselineScrolls,baseline:baselineOverview}));
    for(const item of baselineDetails)logger?.info('发布前候选结构',JSON.stringify({taskId:task.id,jobId:id,...item}));
    isColorBgDirect = job.colorBg === true && job.publishMethod === 'color-bg-direct';
    isPageReels = job.publishMode === 'reels' && job.target === '@page';
    skipFeedComposer = isColorBgDirect || isPageReels;
    if (job.publishMode === 'reels' && job.target !== '@page') {
      logger?.info('Reels 目标为小组，改走小组视频发布', JSON.stringify({taskId: task.id, jobId: id, target: job.target}));
      await step(task, page, 'Reels 仅支持专页主页，小组任务自动按视频帖发布');
    }
    await step(task, page, '检查是否以正确专页身份创建帖文');
    composer = undefined; identity = {verified:false,method:'composer-unavailable'}; openError = undefined;
    const preCookieSessionId = await identityCookieId(context).catch(() => '');
    const cookieMatchesPage = Boolean(preCookieSessionId && pageKnownIds(pageEntity).includes(String(preCookieSessionId)));
    if (skipFeedComposer && cookieMatchesPage) {
      identity = {verified: true, method: 'active-page-cookie'};
    } else {
      if (!skipFeedComposer) {
        try { composer=await getComposer(page,task); identity=await verifyComposer(composer.dialog,context,pageEntity); }
        catch(error) { if(error instanceof TaskCanceled || error?.code === 'account_restricted')throw error; openError=error; }
      }
      if (!identity.verified) {
        pageEntity=await resolveExpectedPage(context,pageEntity,task);
        if (composer) identity=await verifyComposer(composer.dialog,context,pageEntity);
      }
      if (!identity.verified && state().settings.autoSelectPageIdentity !== false) {
        if (composer) {
          if ((await composer.editor.innerText()).trim()) throw new UserActionError('编辑器已有内容但身份尚未核对，已保留草稿。请先确认当前身份与专页链接。');
          await page.keyboard?.press('Escape');
        }
        checkCanceled(task);
        const switched=await ensurePageIdentity(page,context,pageEntity,task);
        if (!switched.verified) throw new UserActionError('无法确认目标专页身份：'+identityMethodText(switched.method)+'。目标 ID：'+pageEntity.id+'；链接：'+(pageEntity.url||targetURL)+'。备注名称不要求与 Facebook 名称相同。');
        if (switched.actingId) pageEntity = {...pageEntity, actingId: switched.actingId};
        if (!isPageReels && !onPublishTarget(page.url(),jobMatch,pageEntity)) { await page.goto(targetURL,{waitUntil:'domcontentloaded',timeout:45000}); await sleep(450); }
        if (skipFeedComposer) {
          identity = {verified: true, method: switched.method || 'switched-and-verified-cookie'};
        } else {
          composer=await getComposer(page,task);
          identity=await verifyComposer(composer.dialog,context,pageEntity);
        }
      }
    }
    if (!identity.verified) throw new UserActionError('编辑器身份未通过核对（'+identity.method+'）。目标专页 ID：'+pageEntity.id+'；链接：'+(pageEntity.url||targetURL)+(openError?'；'+safeError(openError):'')+'。未填写或提交帖子，请查看错误终端。');
    break;
    } catch (preSubmitErr) {
      if (preSubmitErr instanceof TaskCanceled) throw preSubmitErr;
      if (task.submissionAttempted || existingDraft || !isAccountSwitchableError(preSubmitErr)) throw preSubmitErr;
      const errMsg = safeError(preSubmitErr);
      const isRestricted = preSubmitErr?.code === 'account_restricted' || /账号受限|受限冷却|已被封禁|已被停用|已被锁定|特定操作已被限制|某些操作已被限制|异常活动|在你的移动设备上打开\s*Facebook|open facebook on your mobile device|account suspended|account has been disabled/i.test(errMsg);
      failoverHistory.push((a?.name || a?.id || '当前账号') + '：' + errMsg);
      if (a?.id) {
        triedAccountIds.add(a.id);
        if (isRestricted) {
          await enterAccountCooldown(a.id, {reason: errMsg, taskId: task.id, jobId: id});
        } else if (!hasDraft(a.id) && !runningOtherAccountIds().includes(a.id)) {
          try { await closeContextOnly(a.id); } catch {}
        }
      }
      const nextAcct = pickRandomFallbackAccount({pageId: job.page, triedIds: [...triedAccountIds], state: state(), busyAccountIds: runningOtherAccountIds(), rng});
      if (!nextAcct) throw preSubmitErr;
      logger?.info('发帖账号异常随机切换备用号', JSON.stringify({taskId: task.id, jobId: id, fromAccountId: a?.id || '', toAccountId: nextAcct.id, restricted: isRestricted, error: errMsg, sourceFile: 'src/main/browser.cjs', sourceFunction: 'preparePost'}));
      change(task, {message: `账号 ${a?.name || a?.id || ''} ${isRestricted ? '已受限进入冷却期' : '身份/专页权限不足'}，已自动将任务转移至 ${nextAcct.name || nextAcct.id} 继续发帖`});
      setJob(id, {account: nextAcct.id}, '提交前账号异常自动随机切换备用号');
      job = {...job, account: nextAcct.id};
      candidates = [nextAcct];
      continue;
    }
    }
    saveIdentity(a.id,{type:'page',id:pageEntity.id,name:pageEntity.name,method:identity.method});
    // Learn the acting profile ID: the composer is verified as this Page,
    // but the session may be acting under a different numeric profile ID
    // than the stored Page ID (that is what i_user and group member
    // headers carry). Record it so future author checks and identity
    // switches recognise the Page's own posts.
    if (identity.verified) {
      const acting = await identityCookieId(context);
      if (acting && acting !== String(pageEntity.id) && acting !== String(pageEntity.actingId || '')) {
        savePageActingId(pageEntity.id, acting);
        // The store now has it, but this job's local copy of the Page is a
        // snapshot from before the save. Update it here, or the submit
        // verification below keeps matching authors against the old ID and
        // fails to recognise this Page's own post — exactly what happened
        // in the 20:03 V8.1.0 run (composer verified, author still unmatched).
        pageEntity = {...pageEntity, actingId: acting};
      }
    }
    // V8.1.11: 发布阶段机 (见文件顶部 PUBLISH_STAGES_*): 普通图文
    // 与彩色背景直接适配是两条分开的阶段序列, 阶段进出都记日志。
    const stages = createPublishStageTracker({task, jobId: id, logger});
    // V8.1.20: 专页 Reels 短视频发布主路径（支持自定义封面上传）。
    if (isPageReels) {
      await publishReelPost(task, id, {page, context, job, pageEntity, file, files, caption, submit, a, stages, identity});
      return;
    }
    // V8.1.10: 彩色背景直接适配主路径 (job.colorBg 且 publishMethod
    // 'color-bg-direct')。专页身份已核对、acting ID 已学到, 不再走
    // 网页编辑器填写/提交 (网页编辑器加图即去背景, 且没有背景选项),
    // 直接复现插件的发布数据流 (见 color-post-adapter.cjs: 取令牌 →
    // 逐张传原图 → GraphQL 发帖 → 读 story.url)。正文逐字转发
    // (含 promo, 与网页路径的 caption 口径一致); 图片只用原始图片
    // (file 由 resolveJobFile 按 publishMode 取到, 绝不用拼接图)。
    // 成功后走同一条发布完成尾巴 (completePublishedPost): 保存记录、
    // 发布后检查、人工查看、终态。失败立即停下进 needs_review, 绝不
    // 重发、绝不退回拼接图。'review' 执行方式 (submit=false) 不走
    // 直接适配 —— 需人工确认的任务应在创建时选人工插件辅助。
    let pendingExtensionPasteBgId = '';
    if (job.colorBg === true && job.publishMethod === 'color-bg-direct') {
      if (!submit) {
        setJob(id, {status: 'awaiting_manual', error: '彩色背景直接适配只支持自动提交；“浏览器准备”模式请改走人工插件辅助（取消后重新排帖时选人工方式）。'}, '彩色背景任务等待人工操作');
        change(task, {status: 'needs_user', completed: 1, message: '彩色背景直接适配只支持自动提交，已进入等待人工操作状态，不会自动发帖。'});
        return;
      }
      // 关掉已打开的空编辑器, 保持浏览器干净; 失败也不影响发布。
      try { await page.keyboard?.press('Escape'); } catch {}
      setJobPhase(id, 'publishing');
      stages.enter('adapter-publish');
      const imageFiles = [];
      for (const localFile of files) {
        const inspected = inspectLocalUploadFile(localFile, job);
        if (!inspected.ok) {
          stages.exit('adapter-publish', false, {error: inspected.error});
          throw new UserActionError(inspected.error, 'failed');
        }
        const buffer = await fs.promises.readFile(localFile);
        const sniffed = sniffImageMime(buffer.subarray(0, 12)) || '';
        const checked = validateImageFile({buffer, filename: path.basename(localFile), mimeType: sniffed || (String(job.assetMime || '').startsWith('image/') ? String(job.assetMime) : 'image/jpeg')});
        if (!checked.ok) {
          stages.exit('adapter-publish', false, {error: checked.error});
          throw new UserActionError(checked.error, 'failed');
        }
        imageFiles.push({buffer, filename: path.basename(localFile), mimeType: checked.mimeType || 'image/jpeg'});
        logger?.info('彩色背景传图文件已校验', JSON.stringify({taskId: task.id, jobId: id, fileName: path.basename(localFile), sizeBytes: checked.sizeBytes, mimeType: checked.mimeType, index: imageFiles.length, total: files.length, sourceFile: 'src/main/browser.cjs', sourceFunction: 'preparePost'}));
      }
      // 在已登录的 Facebook 页面上下文里直接发起同源 fetch（与插件
      // background.js + rules.json 完全一致：自带浏览器完整 Cookie、
      // Origin: https://www.facebook.com、Referer 与 Chromium FormData/Blob）。
      // 单测假页面不支持 evaluate fetch 时自动回退到 context.request。
      const createPageFetchRequest = (pg, fallbackReq) => {
        const canPageFetch = pg && typeof pg.evaluate === 'function' && officialFacebookURL(pageUrlOf(pg));
        if (!canPageFetch) return fallbackReq;
        const wrap = (r) => ({
          status: () => Number(r?.status) || 0,
          text: async () => String(r?.body || ''),
          json: async () => JSON.parse(String(r?.body || '')),
          headers: () => ({'content-type': String(r?.contentType || '')}),
        });
        return {
          async get(url, opts = {}) {
            if (!officialFacebookURL(pageUrlOf(pg))) return fallbackReq ? fallbackReq.get(url, opts) : wrap({status: 0, body: ''});
            try {
              const res = await pg.evaluate(async ({url: u, timeout}) => {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), timeout);
                try {
                  const r = await fetch(u, {method: 'GET', credentials: 'include', signal: ctrl.signal});
                  const body = await r.text();
                  return {supported: true, ok: true, status: r.status, contentType: r.headers.get('content-type') || '', body};
                } catch (err) {
                  return {supported: true, ok: false, error: String(err?.message || err)};
                } finally { clearTimeout(timer); }
              }, {url, timeout: Number(opts.timeout) || 30000});
              if (!res || res.supported !== true) return fallbackReq ? fallbackReq.get(url, opts) : wrap({status: 0, body: ''});
              if (!res.ok) throw new Error(res.error || 'browser fetch failed');
              return wrap(res);
            } catch (err) {
              if (fallbackReq && /not a function|cannot read|undefined/i.test(String(err?.message || ''))) return fallbackReq.get(url, opts);
              throw err;
            }
          },
          async post(url, opts = {}) {
            if (!officialFacebookURL(pageUrlOf(pg))) return fallbackReq ? fallbackReq.post(url, opts) : wrap({status: 0, body: ''});
            const parts = [];
            for (const [k, v] of Object.entries(opts.multipart || {})) {
              if (v && typeof v === 'object' && v.buffer) {
                parts.push({key: k, isFile: true, name: String(v.name || 'image.jpg'), mimeType: String(v.mimeType || 'image/jpeg'), base64: Buffer.from(v.buffer).toString('base64')});
              } else {
                parts.push({key: k, isFile: false, value: v == null ? '' : String(v)});
              }
            }
            try {
              const res = await pg.evaluate(async ({url: u, parts: fields, timeout}) => {
                const body = new FormData();
                for (const item of fields) {
                  if (item.isFile) {
                    const bin = atob(item.base64);
                    const bytes = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                    const blob = new Blob([bytes], {type: item.mimeType || 'image/jpeg'});
                    body.append(item.key, blob, item.name || 'image.jpg');
                  } else {
                    body.append(item.key, item.value);
                  }
                }
                // V8.1.97: 对 Facebook /api/graphql/ 发帖请求优先走浏览器原生 XMLHttpRequest（与 Facebook Comet 原生发帖传输完全一致），
                // 让「FB 发帖填表工具 V3」等监听 XHR / webRequest 的浏览器插件能像正常浏览器发帖一样直接识别并自动填表！
                if (/\/api\/graphql/i.test(String(u || '')) && typeof XMLHttpRequest === 'function') {
                  return await new Promise(resolve => {
                    try {
                      const xhr = new XMLHttpRequest();
                      xhr.open('POST', u, true);
                      xhr.withCredentials = true;
                      xhr.timeout = timeout;
                      xhr.onload = () => resolve({
                        supported: true,
                        ok: true,
                        status: xhr.status,
                        contentType: xhr.getResponseHeader('content-type') || '',
                        body: xhr.responseText || '',
                      });
                      xhr.onerror = () => resolve({supported: true, ok: false, error: 'browser xhr post network error'});
                      xhr.ontimeout = () => resolve({supported: true, ok: false, error: 'browser xhr post timeout'});
                      xhr.onabort = () => resolve({supported: true, ok: false, error: 'browser xhr post aborted'});
                      xhr.send(body);
                    } catch (err) {
                      resolve({supported: true, ok: false, error: String(err?.message || err)});
                    }
                  });
                }
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), timeout);
                try {
                  const r = await fetch(u, {method: 'POST', body, credentials: 'include', signal: ctrl.signal});
                  const text = await r.text();
                  return {supported: true, ok: true, status: r.status, contentType: r.headers.get('content-type') || '', body: text};
                } catch (err) {
                  return {supported: true, ok: false, error: String(err?.message || err)};
                } finally { clearTimeout(timer); }
              }, {url, parts, timeout: Number(opts.timeout) || 30000});
              if (!res || res.supported !== true) return fallbackReq ? fallbackReq.post(url, opts) : wrap({status: 0, body: ''});
              if (!res.ok) throw new Error(res.error || 'browser fetch post failed');
              return wrap(res);
            } catch (err) {
              if (fallbackReq && /not a function|cannot read|undefined/i.test(String(err?.message || ''))) return fallbackReq.post(url, opts);
              throw err;
            }
          },
        };
      };
      const readPageDtsgToken = async () => {
        try {
          if (!officialFacebookURL(pageUrlOf(page))) return '';
          const tok = await page.evaluate(() => {
            try { const d = typeof require === 'function' ? require('DTSGInitialData') : null; if (d && typeof d.token === 'string' && d.token) return d.token; } catch {}
            const inp = document.querySelector('input[name="fb_dtsg"]');
            if (inp && inp.value) return inp.value;
            const m = document.documentElement.innerHTML.match(/"DTSGInitialData",\[\],\{"token":"([^"]+)"/);
            return m ? m[1] : '';
          });
          return typeof tok === 'string' ? tok : '';
        } catch { return ''; }
      };
      const adapterRequest = createPageFetchRequest(page, context.request);
      // 实时核对当前活跃会话的 actorId（与插件 background.js userID() 一致：
      // 优先 i_user cookie，其次 /me 返回的 actorId，避免新专页体验下误传旧 pageId
      // 导致传图接口返回空 payload 无 photoID）。
      const cookieActorId = await identityCookieId(context).catch(() => '');
      let actorId = String(cookieActorId || pageEntity.actingId || pageEntity.id || '');
      let actorSource = cookieActorId ? 'i_user-cookie' : (pageEntity.actingId ? 'page-actingId' : 'page-id');
      if (cookieActorId && /^\d+$/.test(cookieActorId) && cookieActorId !== String(pageEntity.id) && cookieActorId !== String(pageEntity.actingId || '') && cookieActorId !== String(a?.fbid || '')) {
        savePageActingId(pageEntity.id, cookieActorId);
        pageEntity = {...pageEntity, actingId: cookieActorId};
      }
      if (!cookieActorId) {
        const liveActor = await fetchLiveActorId(adapterRequest, {fallbackActorId: actorId});
        if (liveActor.ok && liveActor.actorId && liveActor.source === 'me-html') {
          actorId = liveActor.actorId;
          actorSource = 'me-html';
          if (actorId !== String(pageEntity.id) && actorId !== String(pageEntity.actingId || '')) {
            savePageActingId(pageEntity.id, actorId);
            pageEntity = {...pageEntity, actingId: actorId};
          }
        }
      }
      logger?.info('彩色背景发布身份已确认', JSON.stringify({taskId: task.id, jobId: id, pageId: String(pageEntity.id || ''), actorId, actorSource, bgId: String(job.bgId || ''), target: group ? String(group.id || '') : '@page', hasImage: imageFiles.length > 0}));
      let adapterResult;
      try {
        adapterResult = await withStageTimeout(publishColorPost({
          request: adapterRequest, jobId: id, text: caption, bgId: String(job.bgId || ''),
          actorId, pageId: String(pageEntity.id || ''), allowedPageIds: pageKnownIds(pageEntity),
          targetKind: group ? 'group' : 'page',
          groupId: group ? String(group.id || '') : '', imageFiles,
          cacheKey: String(task.postingAccountId || task.accountId || '') + ':' + actorId,
          readDomToken: readPageDtsgToken,
        }), PUBLISH_STAGE_TIMEOUTS_MS['adapter-publish'], 'adapter-publish');
      } catch (error) {
        // 适配器调用本身超时或异常中断: 发帖请求是否发出无法确认,
        // 按 submitted='unknown' 保守处理 (写标记防重发, 不自动重发)。
        stages.exit('adapter-publish', false, {error: redact(redactToken(String(error?.message || error))).slice(0, 200)});
        task.publishSubmission = {state: 'submitted-unknown', confirmed: true, method: 'color-post-adapter', at: stamp()};
        task.submissionAttempted = true;
        const unknownDetail = '直接适配发布异常中断，结果无法确认（请求可能已发出）：' + redact(redactToken(String(error?.message || error))).slice(0, 200) + '；' + ADAPTER_RISK_NOTICE;
        setJob(id, {status: 'needs_review', submissionAttemptedAt: stamp(), error: unknownDetail.slice(0, 280)}, '彩色背景直接适配结果未确认待核查');
        registerReviewWindow(id, {accountId: a.id, url: ''});
        change(task, {status: 'needs_user', completed: 1, message: unknownDetail});
        return;
      }
      stages.exit('adapter-publish', adapterResult.ok, {stage: adapterResult.stage || '', kind: adapterResult.kind || '', submitted: adapterResult.submitted || 'no'});
      logger?.info('彩色背景直接适配结果', JSON.stringify(formatAdapterLog({jobId: id, stage: adapterResult.stage || 'done', ok: adapterResult.ok, kind: adapterResult.kind || '', detail: adapterResult.ok ? '已取得真实链接' : redact(redactToken(adapterResult.error))})));
      if (!adapterResult.ok) {
        // V8.1.95: 若直连在提交前明确未发出（submitted === 'no'），且浏览器已安装背景图「粘贴ID」插件，
        // 自动打开网页发帖窗口，填文案+传原图+点「粘贴ID」后正常发布（绝不本地拼接、绝不重复提交）！
        let switchedToExtensionPaste = false;
        if (adapterResult.submitted === 'no' && /^\d{5,30}$/.test(String(job.bgId || '').trim())) {
          try {
            if (!onPublishTarget(page.url(), jobMatch, pageEntity)) {
              await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}).catch(() => {});
              await sleep(700);
            }
            composer = await getComposer(page, task);
            const verifiedComp = await verifyComposer(composer.dialog, context, pageEntity);
            if (verifiedComp.verified) {
              const pasteProbe = await probeExtensionPasteIdButton(page);
              if (pasteProbe?.found) {
                pendingExtensionPasteBgId = String(job.bgId).trim();
                switchedToExtensionPaste = true;
                logger?.info('彩色背景直连未通过，已检测到浏览器「粘贴ID」插件并自动接力', JSON.stringify({taskId: task.id, jobId: id, bgId: pendingExtensionPasteBgId, buttonText: pasteProbe.text || '粘贴ID'}));
                await step(task, page, `直连通道未通过，已检测到浏览器插件「${pasteProbe.text || '粘贴ID'}」，自动切换插件粘贴背景 ID 发布…`);
              } else {
                try { await page.keyboard?.press('Escape'); } catch {}
              }
            }
          } catch {}
        }
        if (!switchedToExtensionPaste) {
          const detail = redact(redactToken(String(adapterResult.error || '直接适配发布失败'))) + '；' + ADAPTER_RISK_NOTICE;
          if (adapterResult.submitted === 'unknown') {
            task.publishSubmission = {state: 'submitted-unknown', confirmed: true, method: 'color-post-adapter', at: stamp()};
            task.submissionAttempted = true;
            setJob(id, {status: 'needs_review', submissionAttemptedAt: stamp(), error: detail.slice(0, 280)}, '彩色背景直接适配结果未确认待核查');
            registerReviewWindow(id, {accountId: a.id, url: ''});
            change(task, {status: 'needs_user', completed: 1, message: detail});
          } else {
            const pluginTip = '（若已在账号浏览器安装「选择背景图 / 粘贴ID」插件，软件将自动点击「粘贴ID」兜底发布。）';
            task.publishSubmission = {state: 'not-submitted', confirmed: false, method: 'color-post-adapter', at: stamp()};
            setJob(id, {status: 'failed', error: ('提交前失败，未提交：' + detail + pluginTip).slice(0, 320)}, '彩色背景直接适配提交前失败');
            change(task, {status: 'failed', completed: 1, message: '提交前失败，未提交：' + detail + pluginTip});
          }
          return;
        }
      }
      if (!pendingExtensionPasteBgId) {
        // 只有确认已提交并取到真实链接后, 才写提交标记 (供
        // savePublishedResult 的防重写入校验)。
        task.publishSubmission = {state: 'submitted', confirmed: true, method: 'color-post-adapter', at: stamp()};
        task.submissionAttempted = true;
        setJob(id, {status: 'needs_review', submissionAttemptedAt: stamp(), error: '已提交发布，正在确认链接与核查结果。'}, '发布提交标记');
        const backfill = buildLinkBackfill({jobId: id, pageId: String(pageEntity.id || ''), actorId, allowedPageIds: pageKnownIds(pageEntity), target: group ? String(group.id || '') : '@page', postId: adapterResult.postId, accountId: String(task.postingAccountId || task.accountId || ''), link: adapterResult.url, photoAttachmentIds: adapterResult.photoIds, publishMethod: 'color-post-adapter', source: 'color-post-adapter'});
        logger?.info('彩色背景直接适配链接回填', JSON.stringify({jobId: id, pendingApproval: !!adapterResult.pendingApproval, warnings: adapterResult.warnings || undefined, ...backfill}));
        // V8.1.97: 若该账号浏览器安装了第三方扩展（如「FB 发帖填表工具 V3」），在页面跳转核查前停留 2.5 秒，
        // 给插件内容脚本与后台服务线程留足捕获 ComposerStoryCreateMutation 响应并触发填表的时间。
        if (!launchContext && a?.id) {
          try {
            if (listProfileExtensions(profilePath(dataDir, a.id)).length > 0) {
              await step(task, page, '发帖已提交，等待浏览器插件识别已发布帖文…');
              await sleep(2500);
            }
          } catch {}
        }
        await completePublishedPost(task, id, {page, link: adapterResult.url, method: adapterResult.pendingApproval ? 'pending-approval-published' : 'color-post-adapter', pageEntity, caption, file, files, accountId: a.id});
        return;
      }
    }
    await step(task,page,'当前发帖身份已正确，直接填写正文（'+identity.method+'）');
    ensureOfficial(page); checkCanceled(task);
    if(!onPublishTargetOrComposer(page.url(),jobMatch,pageEntity))throw new UserActionError('页面已离开此排帖的目标位置，已停止填写。');
    draftPages.set(id,{accountId:a.id,page});
    // V8.1.11 (P0-1): 编辑器是否真实打开且可操作 —— 先验编辑器
    // 可见且可编辑, 再填正文; 填完逐字核对; 每步都有超时, 绝不
    // 无限卡住。截图 2 的“停在创建帖子窗口”就是编辑器阶段无
    // 进展也无失败信号的旧表现, 现在每步都记阶段日志。
    stages.enter('open-editor');
    // 真实 Playwright 定位器一定有 isVisible/isEditable; 假定位器
    // (测试替身) 缺方法时按“未知即通过”处理, 不把测试替身误判
    // 成编辑器打不开 —— 旧代码本来也不验这一项。
    let editorState = {visible: true, editable: true};
    try {
      if (typeof composer.editor.isVisible === 'function') editorState.visible = await composer.editor.isVisible().catch(() => false);
      if (typeof composer.editor.isEditable === 'function') editorState.editable = await composer.editor.isEditable().catch(() => false);
    } catch {}
    if (!editorState.visible || !editorState.editable) {
      stages.exit('open-editor', false, {visible: editorState.visible, editable: editorState.editable});
      throw new UserActionError('发帖编辑器打不开或不可编辑（可见：' + (editorState.visible ? '是' : '否') + '，可编辑：' + (editorState.editable ? '是' : '否') + '），已停止，未上传或提交。请在账号窗口确认编辑器已打开。', 'failed');
    }
    stages.exit('open-editor', true, {visible: true, editable: true});
    stages.enter('fill-caption');
    await step(task, page, '自动填写引导语与正文');
    // Use the native editor input event rather than slow character-by-character
    // typing. Long multilingual captions and emoji can exceed a 7s timeout.
    await withStageTimeout(composer.editor.fill(caption, {timeout: 30000}), PUBLISH_STAGE_TIMEOUTS_MS['fill-caption'], 'fill-caption');
    let matched = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      checkCanceled(task);
      if (captionsMatch(await composer.editor.innerText(), caption)) { matched = true; break; }
      await sleep(250);
    }
    if (!matched) {
      stages.exit('fill-caption', false, {error: 'caption-mismatch-after-fill'});
      throw new UserActionError('填写后的编辑器正文与保存快照不一致，已停止，未上传或提交。请核对浏览器中的正文。');
    }
    stages.exit('fill-caption', true, {captionLength: caption.length});
    const isVideoJob = String(job.assetMime || '').startsWith('video/') || job.publishMode === 'video' || job.publishMode === 'reels' || /\.(?:mp4|mov|m4v|webm|avi|mkv)$/i.test(String(file || ''));
    if (files.length) {
      // V8.1.11/V8.1.15/V8.1.46: 上传前逐一校验本地文件（支持单图、多图与视频）
      for (const localFile of files) {
        const inspected = inspectLocalUploadFile(localFile, job);
        if (!inspected.ok) throw new UserActionError(inspected.error, 'failed');
      }
      stages.enter('upload-media');
      const baselineUploadProbe = isVideoJob ? await composer.dialog.evaluate(composerUploadProbe).catch(() => null) : null;
      await recover(task, page, isVideoJob ? '上传视频' : '上传图片或视频', async () => {
      let input = composer.dialog.locator('input[type="file"]');
      if (await input.count() !== 1) {
        const add = await visibleRole(composer.dialog, 'button', /^(?:Photo\/video|Photo\/Video|Add photos\/videos|照片\/视频|相片\/影片|照片／视频|相片／影片|Fotografija\/video|Фото\/видео)$/i);
        if (add) await click(page, add, '选择照片或视频');
        input = composer.dialog.locator('input[type="file"]');
      }
      const inputs = [], count = await input.count();
      for (let i = 0; i < count; i++) { const accept = await input.nth(i).getAttribute('accept') || ''; if (!accept || /image|video/.test(accept)) inputs.push(input.nth(i)); }
      if (inputs.length !== 1) throw new UserActionError('无法唯一确认附件上传控件，请在账号窗口添加已同步的素材。');
      await step(task, page, isVideoJob ? '上传已同步到本地的视频（大视频上传可能需要数分钟，最多等待 8 分钟）' : (files.length > 1 ? `上传已同步到本地的 ${files.length} 张图片` : '上传已同步到本地的图片或视频'));
      await inputs[0].setInputFiles(files.length > 1 ? files : file);
      });
      if (files.length > 1) await sleep(1000);
      const uploadTimeoutMs = isVideoJob ? VIDEO_UPLOAD_TIMEOUT_MS : PUBLISH_STAGE_TIMEOUTS_MS['upload-media'];
      const uploadWait = await waitForComposerUploadState(composer.dialog, {
        timeoutMs: uploadTimeoutMs,
        minImages: files.length > 1 ? files.length : 1,
        isVideo: isVideoJob,
        baselineVideoCount: Number.isFinite(baselineUploadProbe?.videoCount) ? baselineUploadProbe.videoCount : null,
        baselinePreviewCount: Number.isFinite(baselineUploadProbe?.mediaPreviewCount) ? baselineUploadProbe.mediaPreviewCount : null,
        sleep,
        shouldCancel: () => stopped || task.cancelRequested,
        onProgress: async (elapsedMs, limitMs) => {
          if (isVideoJob) await step(task, page, `正在上传视频并等待处理完成（已等待 ${Math.round(elapsedMs / 1000)} 秒，最多等 ${Math.round(limitMs / 60000)} 分钟）…`);
        },
      });
      logger?.info('编辑器上传状态', JSON.stringify({taskId: task.id, jobId: id, isVideo: isVideoJob, state: uploadWait.state, imageCount: uploadWait.imageCount || 0, videoCount: uploadWait.videoCount || 0, elapsedMs: uploadWait.elapsedMs || 0, error: uploadWait.error || undefined, sourceFile: 'src/main/browser.cjs', sourceFunction: 'preparePost'}));
      if (!uploadWait.ok) {
        stages.exit('upload-media', false, {state: uploadWait.state, error: uploadWait.error});
        throw new UserActionError(uploadWait.error || (isVideoJob ? '编辑器里视频上传未确认，已停止，未提交。' : '编辑器里图片上传未确认，已停止，未提交。'), 'failed');
      }
      stages.exit('upload-media', true, {state: uploadWait.state, imageCount: uploadWait.imageCount || 0, videoCount: uploadWait.videoCount || 0});
    }
    checkCanceled(task);
    // V8.1.23/V8.1.52: 帖文库开关 + 全局一键默认开关 —— 发布时开启 Facebook「AI 标签」/ 专页主页「WhatsApp 按钮」；
    // 小组帖文不支持 WhatsApp 按钮时自动忽略，绝不阻断发布。
    {
      const livePost = state().posts.find(p => p.id === job.post) || null;
      const liveSettings = state().settings || {};
      const wantAiLabel = (livePost ? livePost.fbAiLabel : job.fbAiLabel) === true || liveSettings.defaultFbAiLabel === true;
      const postWhatsappOn = job.target === '@page' && (livePost ? livePost.whatsappButton : job.whatsappButton) === true;
      const wantWhatsapp = postWhatsappOn || (job.target === '@page' && liveSettings.defaultWhatsappButton === true);
      const ignoredGroupWhatsapp = Boolean(group) && ((livePost ? livePost.whatsappButton : job.whatsappButton) === true || liveSettings.defaultWhatsappButton === true);
      if (wantAiLabel || wantWhatsapp || ignoredGroupWhatsapp) {
        const options = await applyComposerPublishOptions(task, page, composer, {aiLabel: wantAiLabel, whatsapp: wantWhatsapp || ignoredGroupWhatsapp, isGroup: Boolean(group)});
        logger?.info('发布选项开关', JSON.stringify({taskId: task.id, jobId: id, isGroup: Boolean(group), ...options, sourceFile: 'src/main/browser.cjs', sourceFunction: 'applyComposerPublishOptions'}));
        if (!(await composer.editor.isVisible().catch(() => false))) await restoreComposerEditor(page, composer, 3);
        if (!(await composer.editor.isVisible().catch(() => false))) throw new UserActionError('设置 AI 标签 / WhatsApp 按钮后发帖编辑器未恢复，已停止，未提交。', 'failed');
      }
    }
    if (!submit) {
      await step(task, page, '草稿准备完成，等待人工确认发布');
      setJob(id, {status: 'awaiting_review', error: '', identityEvidence: identity.method}, '发布草稿已准备');
      // V8.1.6: 草稿窗口登记为待核查窗口 (浏览器已从独占队列释放,
      // 不占并发名额), 由 closeReviewWindow(jobId) 后续关闭。
      registerReviewWindow(id, {accountId: a.id, url: (() => { try { return page.url(); } catch { return ''; } })()});
      change(task, {status: 'needs_user', completed: 1, message: '草稿已填入，请在账号窗口检查并点击发布；完成后回填实际帖文链接。'}); return;
    }
    // V8.1.11: 提交条件核对阶段 —— 发布按钮可用 + 正文仍一致 +
    // 身份仍是目标专页, 三项都过才进提交; 按钮 120 秒不可用即停。
    stages.enter('verify-submit-ready');
    const liveJob = jobResources(id).job;
    if (!['running', 'armed'].includes(liveJob.status)) throw new TaskCanceled();
    if (!(await verifyComposer(composer.dialog, context, pageEntity)).verified) throw new UserActionError('提交前专页身份发生变化，任务已停止。');
    let postButton = await visibleRole(composer.dialog, 'button', SELECTORS.submitNames);
    // Same text fallback as the composer opener: match the button wording
    // when Facebook renames it.
    if (!postButton) postButton = await findControlByText(page, {roles: ['button'], labels: SUBMIT_LABELS, scope: composer.dialog});
    if (!postButton) {
      stages.exit('verify-submit-ready', false, {error: 'submit-button-not-found'});
      throw new UserActionError('无法唯一确认“发布”按钮，请在账号窗口完成。');
    }
    // Files can take time to upload. Wait for a visible, enabled submit control;
    // never remove disabled attributes or click forcefully. Videos get 8 minutes.
    const submitReadyLimitMs = isVideoJob ? VIDEO_SUBMIT_READY_TIMEOUT_MS : 120000;
    const submitWaitStarted = clock();
    const deadline = submitWaitStarted + submitReadyLimitMs;
    let uploadWaits = 0;
    while (!await postButton.isEnabled()) {
      checkCanceled(task);
      if (clock() > deadline) {
        const secs = Math.round(submitReadyLimitMs / 1000);
        throw new UserActionError(`发布按钮在 ${secs} 秒内一直不可用（附件可能未上传完成，或发布条件未就绪），已停止，未提交。请检查账号窗口里的上传进度与失败提示。`);
      }
      await sleep(500);
      if (++uploadWaits % (isVideoJob ? 30 : 10) === 0) {
        const waitedSec = Math.round((clock() - submitWaitStarted) / 1000);
        await step(task, page, isVideoJob ? `正在等待视频上传完成与发布按钮就绪（已等待 ${waitedSec} 秒，最多等 ${Math.round(submitReadyLimitMs / 60000)} 分钟）…` : '正在上传图片/视频，请稍候…');
      }
    }
    checkCanceled(task); ensureOfficial(page);
    if (!(await verifyComposer(composer.dialog, context, pageEntity)).verified) throw new UserActionError('附件准备期间专页身份发生变化，任务已停止。');
    // Attachment uploads can re-render the composer. Reacquire the editor
    // and wait briefly for the UI to settle; compare only display whitespace.
    let finalCaption = '', captionVerified = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      checkCanceled(task);
      finalCaption = await composer.editor.innerText();
      if (captionsMatch(finalCaption, caption)) { captionVerified = true; break; }
      await sleep(250);
    }
    if (!captionVerified) {
      // Never include private post content in diagnostic logs.
      logger?.info('正文校验差异', JSON.stringify({jobId:id,expectedLength:caption.length,actualLength:finalCaption.length,expectedComparableLength:comparableCaption(caption).length,actualComparableLength:comparableCaption(finalCaption).length}));
      stages.exit('verify-submit-ready', false, {error: 'caption-mismatch-before-submit'});
      throw new UserActionError('编辑器正文与此排帖的保存快照不同（已排除显示换行差异），未提交，请核对草稿。');
    }
    await step(task, page, '正文与保存快照核对通过');
    checkCanceled(task); ensureOfficial(page);
    const beforeSubmit = jobResources(id).job;
    if (!['armed', 'running'].includes(beforeSubmit.status) || beforeSubmit.mode !== 'automatic' || !beforeSubmit.armedAt || beforeSubmit.submissionAttemptedAt) throw new TaskCanceled();
    if(!onPublishTargetOrComposer(page.url(),jobMatch,pageEntity))throw new UserActionError('提交前页面位置发生变化，已停止发布。');
    const latestCaption = (beforeSubmit.caption || '') + (beforeSubmit.promo ? '\n' + beforeSubmit.promo : '');
    if (latestCaption !== caption || beforeSubmit.account !== job.account || beforeSubmit.page !== job.page || beforeSubmit.target !== job.target || (beforeSubmit.assetComposite || beforeSubmit.assetMedia || '') !== (job.assetComposite || job.assetMedia || '')) throw new UserActionError('排帖快照在准备期间已改变，请重新核对。');
    await step(task, page, '身份和正文核对通过，准备提交发布');
    if ((await inspectLogin(page, context, a.fbid || '')).state !== 'authenticated') throw new UserActionError('提交前登录状态无法确认，已停止。');
    if (!(await verifyComposer(composer.dialog, context, pageEntity)).verified || !captionsMatch(await composer.editor.innerText(), caption)) throw new UserActionError('提交前身份或正文发生变化，已停止。');
    if (!await postButton.isEnabled()) {
      stages.exit('verify-submit-ready', false, {error: 'submit-button-disabled'});
      throw new UserActionError('发布按钮当前不可用，已停止。');
    }
    if (pendingExtensionPasteBgId) {
      await step(task, page, `正在写入背景图 ID（${pendingExtensionPasteBgId}）并点击插件「粘贴ID」按钮…`);
      const pasteRes = await applyExtensionPasteIdInComposer(page, pendingExtensionPasteBgId, { context, writeClipboard, sleep, logger });
      if (!pasteRes.ok) {
        throw new UserActionError(`点击浏览器插件「粘贴ID」失败：${pasteRes.error || '未找到按钮'}`, 'failed');
      }
    }
    stages.exit('verify-submit-ready', true, {captionVerified: true, buttonEnabled: true});
    checkCanceled(task);
    // V8.1.11: 网页路径的提交标记仍在点发布按钮之前写 (点按本身
    // 就是提交动作, 点按中途崩溃也要靠它防重发); 但真正的“已提交”
    // 状态机信号是 task.publishSubmission, 点按成功后才算提交完成
    // 的一部分 —— 链接核对仍在后面, 标记 + 信号两者缺一不可。
    task.submissionAttempted = true;
    task.publishSubmission = {state: 'submitted', confirmed: true, method: pendingExtensionPasteBgId ? 'extension-paste-id' : 'web-composer', at: stamp()};
    const preSubmitBaselineLinks = [...new Set(beforeLinks.map(l => cleanPublishedLink(l)).filter(Boolean))].slice(0, 120);
    setJob(id, {status: 'needs_review', submissionAttemptedAt: stamp(), preSubmitBaselineLinks, error: '已进入提交阶段，结果未确认前不会自动重发。'}, '发布提交前标记');
    // Never dismiss or navigate the verified composer at the submit boundary.
    // A blocked click is left for review rather than retried or forced.
    stages.enter('submit-publish');
    await step(task, page, '点击 Facebook 发布按钮');
    checkCanceled(task);ensureOfficial(page);
    // 若插件的「粘贴ID」按钮本身已直接触发提交并关闭发帖框，则直接进入链接核对，绝不重复点按
    const postBtnStillVisible = pendingExtensionPasteBgId
      ? await postButton.isVisible?.().catch(() => false)
      : true;
    if (postBtnStillVisible) {
      await withStageTimeout(click(page, postButton, '发布帖文'), PUBLISH_STAGE_TIMEOUTS_MS['submit-publish'], 'submit-publish');
    }
    stages.exit('submit-publish', true, {method: pendingExtensionPasteBgId ? 'extension-paste-id' : 'web-composer'});
    // V8.1.46/V8.1.52: 视频上传与后台转码处理耗时较长；默认 8 分钟（480 次），若检测到 Facebook
    // “正在处理视频，处理完毕后我们会给你发送通知”横幅则自动延长至 15 分钟；期间定期通过只读探针页
    // 检查按时间排序小组流、本专页小组发帖页、通知列表与待审核列表，并在“正在处理视频”消失后立即探测。
    stages.enter('fetch-link');
    let link = '', evidence = {method:'not-yet-scanned',counts:{}},lastScan=null,lastScanError='',attempts=0,scanFailures=0;
    const verifyStarted=Date.now(), imageChecks=new Map(), reviewCandidates=new Map();let pendingObserved=false;
    let videoProcessingObserved = false, wasVideoProcessing = false, lastProbeAt = 0;
    const postCheckWaitMs = clampPostPublishCheckWaitMs(state().settings?.postPublishCheckWaitMs, DEFAULT_POST_PUBLISH_CHECK_WAIT_MS);
    const maxAttempts = isVideoJob ? VIDEO_FETCH_LINK_ATTEMPTS : Math.max(1, Math.ceil(postCheckWaitMs / 1000));
    const baseLimitMs = isVideoJob ? VIDEO_FETCH_LINK_ATTEMPTS * 1000 : Math.max(1000, postCheckWaitMs);
    const effectiveLimitMs = () => (isVideoJob && videoProcessingObserved) ? Math.max(baseLimitMs, VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS) : baseLimitMs;
    const maxLoopAttempts = () => (isVideoJob && videoProcessingObserved) ? Math.max(maxAttempts, Math.ceil(VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS / 1000)) : maxAttempts;
    const logAttempts = isVideoJob ? [0,4,14,29,44,89,134,179,239,299,359,419,479,599,719,839,899] : [0,4,14,29,44];
    await step(task,page,'已提交一次，正在核对发布结果和帖文链接'+(isVideoJob?`（视频处理较慢，最多等约 ${Math.round(maxAttempts / 60)} 分钟；如出现“正在处理视频”将自动延长至 ${Math.round(VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS / 60000)} 分钟）`:''));
    for (let attempt = 0; attempt < maxLoopAttempts(); attempt++) {
      if (attempt) {
        if (Date.now() - verifyStarted >= effectiveLimitMs()) break;
        await sleep(1000);
      }
      if (stopped || task.cancelRequested) break;
      ensureOfficial(page);attempts++;
      const elapsedMs = Math.max(0, Date.now() - verifyStarted);
      const freshMaxAgeMinutes = Math.max(2, Math.ceil(elapsedMs / 60000) + 3);
      let processingNow = false, processingJustFinished = false;
      try {
        const after = await page.evaluate(articleScan);after.currentURL=page.url();lastScan=after;
        // V8.1.23: 发布前就已存在的“待管理员批准”横幅不能当成本次已发布的证据。
        if (after.pendingApproval && before?.pendingApproval) after.pendingApproval = false;
        if (group && !link) learnGroupAliases(after);
        processingNow = Boolean(isVideoJob && after.videoProcessing);
        if (processingNow && !videoProcessingObserved) {
          videoProcessingObserved = true;
          logger?.info('检测到视频正在处理提示，延长链接核对等待上限', JSON.stringify({taskId: task.id, jobId: id, target: job.target, attempt: attempt + 1, elapsedMs, notice: after.videoProcessingText || '', extendedTimeoutMs: VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS}));
          await step(task, page, `Facebook 提示“正在处理视频”，将持续等待转码完成后自动取回帖文链接（最长约 ${Math.round(VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS / 60000)} 分钟）…`);
        }
        processingJustFinished = Boolean(isVideoJob && wasVideoProcessing && !processingNow);
        wasVideoProcessing = processingNow;
        evidence = publishedEvidence({beforeLinks,after,job:jobMatch,page:pageEntity,caption,confirmationLinks:after.confirmationLinks||[],maxAgeMinutes:freshMaxAgeMinutes});
        link = evidence.link ? (/\?/.test(evidence.link) ? cleanPublishedLink(evidence.link) : evidence.link) : '';
        if (link) evidence = {...evidence, link};
        for(const candidate of pendingPostCandidates({scan:after,job:jobMatch,page:pageEntity,beforeLinks})){
          const art = (after.articles || []).find(a => (a.links || []).some(l => samePost(l, candidate.link)));
          const candAge = art ? articleLinkAgeMinutes(art, candidate.link) : null;
          if (Number.isFinite(candAge) && candAge > freshMaxAgeMinutes) continue;
          if(reviewCandidates.size<12||reviewCandidates.has(candidate.link))reviewCandidates.set(candidate.link,{...candidate,source:'post-submit-new'});
        }
        // V8.1.46/V8.1.52: 纯视频无正文帖文 —— 提交后出现唯一一条本专页刚发布的含视频且无长正文新帖即可确认。
        if(!link&&!pendingObserved&&!after.pendingApproval&&isVideoJob&&!comparableCaption(captionWithoutPromo)){
          const videoCands=videoVerificationCandidates({scan:after,job:jobMatch,page:pageEntity,beforeLinks,maxAgeMinutes:freshMaxAgeMinutes,requireCaptionless:true});
          if(videoCands.length===1){
            link=cleanPublishedLink(videoCands[0].link);
            evidence={...evidence,link,method:'verified-author-recent-new-video'};
          }
        }
        // V8.1.22: 检测 Facebook 发帖弹窗内的频率/垃圾信息受限提示（如“为让社群免受垃圾信息打扰，
        // 我们限制了你在固定时间内发帖…”）。确认受限后直接返回“专页受限”，保留排帖但不自动
        // 重跑（设为暂停 + restrictedReason），并立即自动关闭浏览器。
        if (!link && !pendingObserved && !after.pendingApproval && (attempt < 15 || attempt % 5 === 0)) {
          const probe = await page.evaluate(() => {
            const visible = n => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
            const nodes = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="alert"]')].filter(visible);
            let composerOpen = false; const parts = [];
            for (const n of nodes) {
              const editor = n.querySelector('[contenteditable="true"]');
              if (editor && visible(editor)) composerOpen = true;
              // 去掉编辑器本身（用户正文），只看 Facebook 自己的提示文字。
              const clone = n.cloneNode(true);
              clone.querySelectorAll('[contenteditable="true"]').forEach(e => e.remove());
              parts.push(clone.textContent || '');
            }
            return {text: parts.join('\n').slice(0, 6000), composerOpen};
          }).catch(() => ({text: '', composerOpen: false}));
          const restriction = detectComposerRestriction(probe.text);
          if (restriction.restricted) {
            // Facebook 拒绝发帖时编辑器仍停在弹窗里 → 确定未发出；编辑器已关闭 → 无法确定，按待核查处理，绝不清除防重发标记。
            const notPublished = probe.composerOpen === true;
            logger?.warn('专页发帖受限，停止任务并关闭浏览器', JSON.stringify({taskId: task.id, jobId: id, accountId: a.id, pageId: pageEntity.id, target: job.target, matched: restriction.matched, attempt: attempt + 1, composerOpen: notPublished}));
            await step(task, page, '检测到专页受限提示，已停止任务并关闭浏览器');
            stages.exit('fetch-link', false, {error: 'page-restricted', matched: restriction.matched, composerOpen: notPublished});
            task.forceCloseOnRestriction = true;
            if (notPublished) {
              task.submissionAttempted = false;
              task.publishSubmission = null;
              setJob(id, {
                status: 'paused',
                submissionAttemptedAt: '',
                restrictedReason: 'page_restricted',
                error: '专页受限，已关闭（任务已停止，除非下次手动开启）',
                reviewCandidates: [],
              }, '专页发帖受限，已暂停任务');
              change(task, {status: 'failed', completed: 1, message: '专页受限，已关闭浏览器（排帖已保留并停止，除非下次手动开启）'});
            } else {
              setJob(id, {
                status: 'needs_review',
                restrictedReason: 'page_restricted',
                error: '提交后出现专页受限提示，但编辑器已关闭，无法确定是否已发出：请到 Facebook 核对后回填链接，不会自动重发。',
                reviewCandidates: [...reviewCandidates.values()],
              }, '专页发帖受限，待核查');
              change(task, {status: 'needs_user', completed: 1, message: '专页受限：已关闭浏览器，请核对是否已发出（不会重发）'});
            }
            return;
          }
        }
        if(after.pendingApproval){
          // V8.1.14: 小组开启管理员审核时，提交后出现“待管理员批准”说明帖文已真实发出，
          // 正常返回链接（优先已捕获的具体帖文链接，否则返回本小组待审核帖文入口）并记为已发布。
          if (group) {
            const pendingUrl = link || ('https://www.facebook.com/groups/' + encodeURIComponent(group.id) + '/my_pending_content#pending_' + encodeURIComponent(id));
            link = pendingUrl;
            evidence = {...evidence, link: pendingUrl, method: 'pending-approval-published'};
            logger?.info('小组帖文已进入管理员审核，按已发布保存链接', JSON.stringify({taskId: task.id, jobId: id, groupId: group.id, link: pendingUrl}));
            break;
          }
          pendingObserved=true;reviewCandidates.clear();
        }
        if(pendingObserved){link='';reviewCandidates.clear();evidence={...evidence,link:'',method:'pending-approval'};}
        // For media-only jobs, verify the exact local image against a newly visible
        // post with a matching author and recent timestamp. Never use the first
        // new link alone, and never retry the submission.
        if(!link&&!pendingObserved&&!after.pendingApproval&&!comparableCaption(captionWithoutPromo)&&file&&String(job.assetMime||'').startsWith('image/')&&typeof media.verifyPublishedImage==='function'){
          const expectedImageCount=Math.max(1,files.length);
          const candidates=mediaVerificationCandidates({scan:after,job:jobMatch,page:pageEntity,beforeLinks,expectedImageCount});
          if(candidates.length===1){
            const candidate=candidates[0];
            const proof=await verifyCandidateImageMatch(files.length?files:[file],candidate,imageChecks);
            logger?.info('纯图片发布内容核对',JSON.stringify({taskId:task.id,jobId:id,link:candidate.link,expectedImageCount,...proof}));
            // The candidate already proves author + target + recency + matching
            // image count (mediaVerificationCandidates); pixels are the last check.
            // Tier 1 is a strict pass; tier 2 (near match) also confirms here
            // because Facebook recompresses the upload to WebP.
            if(pixelConfirms(proof)){checkCanceled(task);link=candidate.link;evidence={...evidence,link,method:proof.matched?'verified-author-recent-new-image-match':'verified-author-recent-new-image-near-match'};}
          }
        }
      } catch (error) {
        if(error instanceof TaskCanceled)throw error;
        scanFailures++;lastScanError=(logger?.clean||redact)(error?.stack||error?.message||String(error)).slice(0,3500);
        evidence={method:'visible-page-scan-error',counts:{}};
        if(attempt===0 || attempt===maxAttempts-1)logger?.error('发布链接扫描异常',JSON.stringify({taskId:task.id,jobId:id,attempt:attempt+1,phase:'page.evaluate(articleScan)',error:lastScanError}));
      }
      if (link || logAttempts.includes(attempt)) logger?.info('发布链接识别诊断',JSON.stringify({taskId:task.id,jobId:id,attempt:attempt+1,elapsedMs:Date.now()-verifyStarted,method:evidence.method,scanFailures,...evidence.counts}));
      if(link)break;
      // V8.1.46/V8.1.52/V8.1.65: 小组视频转码完成后 Facebook 往往不把新帖自动插入旧页面 DOM，
      // 且旧页面上的“正在处理视频”横幅常在视频已发完数分钟后仍长期残留、小组默认又按“最相关”排序。
      // 在不刷新原提交标签页（避免中断后台上传）的前提下，用临时只读探针页检查：
      // 1) 本专页在该小组的发帖列表 (/groups/<id>/user/<actingId>/) —— 优先，零噪音
      // 2) 小组按时间排序信息流 (?sorting_setting=CHRONOLOGICAL)
      // 3) 若帖文正文被折行截断（如“Snažna molitva... 展开”）或时间戳懒加载 href="#"，当场在只读探针页点进详情核对完整正文
      // 4) Facebook 通知列表 (/notifications/) 与小组待审核列表 (/my_pending_content)
      // 横幅刚消失时立即探测；否则自第 12 秒起每 20 秒探测一次，视频一就绪立即取回链接，绝不傻等 8–15 分钟。
      const shouldProbeGroupVideo = isVideoJob && group && !link && !pendingObserved && (
        processingJustFinished ||
        (attempt >= 12 && ((Date.now() - lastProbeAt >= 20000) || attempt === 12))
      );
      if (shouldProbeGroupVideo) {
        if (processingJustFinished) {
          logger?.info('视频正在处理横幅已消失，立即探测最新帖文链接', JSON.stringify({taskId: task.id, jobId: id, groupId: group.id, attempt: attempt + 1, elapsedMs}));
          await sleep(2200);
        }
        lastProbeAt = Date.now();
        const waitedSec = Math.round((Date.now() - verifyStarted) / 1000);
        const limitMin = Math.round(effectiveLimitMs() / 60000);
        await step(task, page, (processingJustFinished ? '视频处理已完成，正在立即取回小组视频帖文链接' : (processingNow ? 'Facebook 正在处理视频，正在通过只读页面与通知检查是否已可查看' : '视频处理中，正在通过只读页面核对最新小组视频链接')) + `（已等待 ${waitedSec} 秒，最多等约 ${limitMin} 分钟）…`);
        const probed = await probeGroupVideoSources(task, {
          context, submitPage: page, group, jobMatch, pageEntity, beforeLinks, caption, captionWithoutPromo, reviewCandidates,
          learnGroupAliases, maxAgeMinutes: freshMaxAgeMinutes, videoProcessingObserved: videoProcessingObserved || processingNow, elapsedSinceSubmitMs: Date.now() - verifyStarted,
        });
        if (probed?.link) {
          link = cleanPublishedLink(probed.link);
          evidence = {...evidence, link, method: probed.method || 'group-video-probe-verified'};
          logger?.info('小组视频只读探针确认发布链接', JSON.stringify({taskId: task.id, jobId: id, groupId: group.id, attempt: attempt + 1, elapsedMs: Date.now() - verifyStarted, link, method: evidence.method}));
          break;
        }
      } else if (isVideoJob && !group && !link && !pendingObserved && (processingJustFinished || (videoProcessingObserved && attempt >= 45 && (Date.now() - lastProbeAt >= 50000)))) {
        if (processingJustFinished) await sleep(2200);
        lastProbeAt = Date.now();
        const probed = await probePageVideoNotification(task, {
          context, jobMatch, pageEntity, beforeLinks, caption, captionWithoutPromo, maxAgeMinutes: freshMaxAgeMinutes,
        });
        if (probed?.link) {
          link = cleanPublishedLink(probed.link);
          evidence = {...evidence, link, method: probed.method || 'notifications-video-ready-verified'};
          logger?.info('专页视频通知探针确认发布链接', JSON.stringify({taskId: task.id, jobId: id, attempt: attempt + 1, elapsedMs: Date.now() - verifyStarted, link, method: evidence.method}));
          break;
        }
      } else if (isVideoJob && !link && attempt > 0 && attempt % 30 === 0) {
        const waitedSec = Math.round((Date.now() - verifyStarted) / 1000);
        const limitMin = Math.round(effectiveLimitMs() / 60000);
        await step(task, page, (processingNow ? 'Facebook 正在处理视频，等待处理完毕后自动取回链接' : '视频处理中，持续核对帖文链接') + `（已等待 ${waitedSec} 秒，最多等约 ${limitMin} 分钟）…`);
      }
    }
    // The feed scan never saw the post (video still processing, or the feed
    // did not surface it): open the newest candidates and read the header
    // permalink from the post's own page instead. The submission is never
    // retried; this only reads what Facebook already published.
    if (!link && !pendingObserved && reviewCandidates.size) {
      const detailMaxAgeMinutes = Math.max(3, Math.ceil((Date.now() - verifyStarted) / 60000) + 4);
      const candidates = [...reviewCandidates.values()]
        .filter(c => c?.link && !beforeLinks.some(b => samePost(b, c.link)))
        .sort((x, y) => (Number(Boolean(y.recent)) - Number(Boolean(x.recent))) || (Number(Boolean(y.hasVideo)) - Number(Boolean(x.hasVideo))) || (Number(Boolean(y.authorMatched)) - Number(Boolean(x.authorMatched))))
        .slice(0, 5);
      await step(task, page, '信息流里暂未看到新帖文，正在打开候选帖文取表头链接…');
      for (const candidate of candidates) {
        if (link) break;
        checkCanceled(task);
        try {
          await page.goto(candidate.link, {waitUntil: 'domcontentloaded', timeout: 45000});
          await sleep(isVideoJob ? 1800 : 1200);
          if (await expandSeeMoreInPage(page)) await sleep(350);
          const detail = await page.evaluate(articleScan);
          detail.currentURL = page.url();
          // V8.1.10/V8.1.46/V8.1.52: 按表头链接 / 作者匹配选文章，同时校验发布时间新鲜度，
          // 防止打开信息流里原本就存在的旧帖文并误保存为本次发布链接。
          const assessment = assessPostCheckAuthor(detail, candidate.link, pageEntity);
          const first = assessment.article;
          if (!first) continue;
          const detailAge = articleLinkAgeMinutes(first, candidate.link);
          const detailTooOld = Number.isFinite(detailAge) && detailAge > detailMaxAgeMinutes;
          const hasCaption = !!comparableCaption(caption);
          let authorOk = assessment.authorOk || (candidate.authorMatched === true && assessment.authorUnknown === true);
          let captionOk = !hasCaption || captionsMatchForPublished(first.body || '', caption);
          if (isVideoJob && (!authorOk || !captionOk)) {
            await expandReelCaptionIfTruncated(page).catch(() => {});
            const videoEv = await inspectOpenedReelPage(page, pageEntity, caption, {isBrandNewId: true}).catch(() => null);
            if (videoEv?.authorOk) authorOk = true;
            if (videoEv?.captionOk) captionOk = true;
          }
          const headerLink = (first.postLinks || []).find(l => samePost(l, candidate.link)) || detail.canonical || candidate.link;
          if (!detailTooOld && hasCaption && authorOk && captionOk && samePost(headerLink, candidate.link) && !beforeLinks.some(b => samePost(b, headerLink))) {
            link = cleanPublishedLink(headerLink);
            evidence = {...evidence, link, method: 'opened-post-header-link'};
            logger?.info('点进帖文取到表头链接', JSON.stringify({taskId: task.id, jobId: id, link}));
            break;
          }
          const bodyLen = comparableCaption(first.body || '').length;
          if (!detailTooOld && isVideoJob && !comparableCaption(captionWithoutPromo) && bodyLen < 25 && authorOk && (first.hasVideo || candidate.hasVideo) && samePost(headerLink, candidate.link) && !beforeLinks.some(b => samePost(b, headerLink))) {
            link = cleanPublishedLink(headerLink);
            evidence = {...evidence, link, method: 'opened-video-post-header-link'};
            logger?.info('点进视频帖文取到表头链接', JSON.stringify({taskId: task.id, jobId: id, link}));
            break;
          }
          // Media-only image job: the detail page's single article can
          // still prove the post by strict image comparison.
          if (!detailTooOld && !comparableCaption(captionWithoutPromo) && file && String(job.assetMime || '').startsWith('image/') && typeof media.verifyPublishedImage === 'function') {
            const single = mediaVerificationCandidates({scan: detail, job: jobMatch, page: pageEntity, beforeLinks: [], expectedImageCount: Math.max(1, files.length)});
            if (single.length === 1) {
              const proof = await verifyCandidateImageMatch(files.length ? files : [file], single[0], imageChecks);
              if (authorOk && pixelConfirms(proof)) { link = cleanPublishedLink(single[0].link); evidence = {...evidence, link, method: proof.matched ? 'opened-post-image-match' : 'opened-post-image-near-match'}; break; }
            }
          }
          logger?.info('候选帖文点进后未通过核对', JSON.stringify({taskId: task.id, jobId: id, candidate: candidate.link, authorOk, authorUnknown: assessment.authorUnknown, articleIndex: assessment.articleIndex, matchedVia: assessment.matchedVia, captionOk, detailAgeMinutes: detailAge, detailTooOld, bodyLength: bodyLen, hasVideo: Boolean(first.hasVideo), pixel: pixelSummary(imageProofFor(imageChecks, candidate.link))}));
        } catch (error) {
          if (error instanceof TaskCanceled) throw error;
          logger?.error('点进候选帖文失败', JSON.stringify({taskId: task.id, jobId: id, candidate: candidate.link, error: safeError(error).slice(0, 500)}));
        }
      }
      // Return to the target feed so the browser ends where the user expects.
      try { await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
    }
    // V8.1.29: 小组帖文进入管理员待审核（my_pending_content）时，公开信息流里
    // 不会出现该帖文；在判待核查之前主动查一次本小组的 my_pending_content，
    // 只要确认帖文已进入待审核即按发布成功返回链接，不再误判待核查。
    if (!link && group) {
      const pendingHit = await detectGroupPendingContent(task, {page, job: jobMatch, pageEntity, groupId: group.id, caption, isRecheck: false});
      if (pendingHit?.found && pendingHit.link) {
        link = pendingHit.link;
        evidence = {...evidence, link, method: pendingHit.method || 'pending-approval-published'};
        logger?.info('小组帖文在待审核列表中确认，按已发布保存链接', JSON.stringify({taskId: task.id, jobId: id, groupId: group.id, link, method: evidence.method}));
      } else {
        try { await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
      }
    }
    if (!link) {
      const shot = await saveDiagnosticScreenshot(page,dataDir,'publish-unconfirmed');
      // Keep the pixel numbers on each candidate so the manual review in
      // the task detail can tell a WebP-recompressed own post (meanDiff≈4,
      // near match) from an unrelated image, instead of only "pixel-difference".
      const pending=[...reviewCandidates.values()].map(c => {
        const pixel = pixelSummary(imageProofFor(imageChecks, c.link));
        return pixel ? {...c, pixel} : c;
      });
      const detail = '已尝试提交一次，未可靠确认链接；原因：'+evidence.method+'。'+(pending.length?'已保留 '+pending.length+' 个待核查链接，请打开任务详情逐个核对并回填。':'请打开实际帖文详情后使用“读取已打开帖文链接”。')+'不会自动重发。'+(shot?'诊断截图：'+shot:'');
      task.errorId='error_'+crypto.randomUUID();
      const contextDetails={errorId:task.errorId,taskId:task.id,jobId:id,accountId:a.id,target:job.target,expectedPageId:pageEntity.id,phase:'post-submit-verification',submissionAttempted:true,attempts,elapsedMs:Date.now()-verifyStarted,method:evidence.method,scanFailures,reviewCandidates:pending,imageVerificationCount:imageChecks.size,screenshot:shot||'not-saved',...evidence.counts};
      logger?.error('发布链接未确认',JSON.stringify(contextDetails));
      if(lastScan){
        const summary=scanEvidenceSummary({scan:lastScan,job:jobMatch,page:pageEntity,caption,beforeLinks});
        const {articleDetails,...overview}=summary;
        logger?.error('发布链接结构诊断',JSON.stringify({errorId:task.errorId,jobId:id,...overview}));
        // Individual bounded events avoid truncating a long JSON record.
        for(const item of articleDetails)logger?.error('帖文候选排除原因',JSON.stringify({errorId:task.errorId,jobId:id,...item}));
      }
      if(lastScanError)logger?.error('最后一次扫描异常堆栈',JSON.stringify({errorId:task.errorId,jobId:id,error:lastScanError}));
      task.errorDetail=JSON.stringify(contextDetails);
      await step(task,page,'发布结果无法确认，已暂停等待核查');
      stages.exit('fetch-link', false, {error: 'link-not-found-after-submit', method: evidence.method});
      setJob(id,{status:'needs_review',error:detail,reviewCandidates:pending});
      change(task,{status:'needs_user',completed:1,message:detail});return;
    }
    stages.exit('fetch-link', true, {hasLink: true, method: evidence.method});
    await completePublishedPost(task, id, {page, link, method: evidence.method, pageEntity, caption, file, files, accountId: a.id});
    } finally {
      expandedMedia.cleanup();
    }
  }

  // V8.1.10: 发布完成尾巴 (链接已确认之后共用): 保存记录 → 发布后检查
  // → 人工查看 → 终态。网页提交路径与彩色背景直接适配路径共用同一条
  // 尾巴, 保证两种发布方式的核查、记录与终态完全一致。调用前调用方
  // 必须已把 job 置为 needs_review 并写好 submissionAttemptedAt
  // (提交前标记), 否则 savePublishedResult 会拒绝写入。
  async function completePublishedPost(task, id, {page, link, method, pageEntity, caption, file, files = [], accountId}) {
    const stages = createPublishStageTracker({task, jobId: id, logger});
    await savePublishedResult(task,id,page,link,method);
    // V8.1.8: savePublishedResult 会把任务标为 succeeded, 但发布流程
    // 还没完 (发布后检查 + 人工查看 + 关闭浏览器都在后面): 先改回
    // running, 否则 waitForTask / 界面会以为任务已结束, 而检查还在
    // 后台跑; 检查通过后再标回 succeeded (见本函数末尾)。
    change(task, {status: 'running', message: '发布成功，已保存实际帖文链接，正在做发布后检查…'});
    // V8.1.8: 发布后检查 (postcheck 阶段, 在链接确认成功后、关闭浏览
    // 器前执行)。异常不抛错、不重发: 任务改 needs_review 供人工核对,
    // 浏览器按 needs_user 保留 (见 decideAutoCloseBrowser)。
    setJobPhase(id, 'postcheck');
    // 注意: 这里不能调 jobResources(id) —— 记录已保存, 它会因“该位置
    // 已登记”抛错。直接读 state() 里的最新 job 行。
    const postedJob = state().jobs.find(j => j.id === id);
    if (!postedJob) throw new UserActionError('发布任务已被删除，请人工保存链接。');
    stages.enter('postcheck');
    const postcheck = await runPostPublishCheck(task, {page, job: postedJob, link, file, files, pageEntity, caption});
    stages.exit('postcheck', postcheck.passed, {durationMs: postcheck.durationMs, authorUnknown: postcheck.authorUnknown === true});
    if (!postcheck.passed) {
      setJob(id, {status: 'needs_review', error: String(postcheck.error || '发布后检查未通过，请人工核对实际帖文。').slice(0, 280)}, '发布后检查异常待核查');
      // V8.1.10: 结构化错误里补上彩色背景发布详情 (见
      // buildPublishDetailLog; 字段定义在 logger.cjs DETAIL_FIELDS)。
      // 已提交且链接已保存的任务绝不重发, 这里只记日志与待核查。
      const publishDetail = buildPublishDetailLog({task, job: postedJob, link, postcheck, closeResult: null, submissionState: 'submitted'});
      if (logger?.logErrorDetailed) logger.logErrorDetailed({event: '发布后检查异常', error: postcheck.error, taskId: task.id, jobId: id, phase: 'postcheck', accountId: accountId || '', pageId: pageEntity.id, groupId: postedJob.target && postedJob.target !== '@page' ? postedJob.target : null, currentUrl: link, linkType: 'post', browserState: 'post-publish', expected: '发布身份、正文及图片与待发布内容一致, 链接可打开, 无待审核', actual: String(postcheck.error || '').slice(0, 1200), sourceFile: 'src/main/browser.cjs', sourceFunction: 'completePublishedPost', submissionState: 'submitted', publishStage: 'postcheck', stack: '', submitted: true, linkSaved: true, writtenToDb: true, preflightDurationMs: postedJob.preflightDurationMs ?? null, postcheckDurationMs: postcheck.durationMs, finishedAt: postedJob.finishedAt || null, message: postcheck.error, authorUnknown: postcheck.authorUnknown === true, articleIndex: postcheck.articleIndex ?? null, matchedVia: postcheck.matchedVia || '', ...publishDetail});
      registerReviewWindow(id, {accountId: accountId || '', url: link});
      // 不在这里改任务状态: 后面还有人工查看等待, 改早了 waitForTask
      // 会提前返回, 而关闭与 intervalBaseAt 还没写。终态在函数末尾统一写。
    }
    // V8.1.73: 帖文库填了「置顶留言」时，发布成功确认后间隔片刻自动发表留言并置顶。
    // 绝不影响已经保存的发布结果：留评/置顶异常只记录状态与提示，不推翻已发布状态、不重发帖文。
    {
      const livePostRow = state().posts.find(p => p.id === postedJob.post) || null;
      const pinnedComment = String((livePostRow && livePostRow.pinnedComment !== undefined ? livePostRow.pinnedComment : postedJob.pinnedComment) || '').trim();
      if (pinnedComment) {
        const updatePinnedMeta = (meta, { appendHistory = false } = {}) => {
          try {
            store.update('更新自动置顶留言状态', s => {
              const jr = s.jobs.find(j => j.id === id);
              if (jr) Object.assign(jr, meta);
              const rr = s.records.find(r => r.contentSnapshot?.jobId === id || r.link === link);
              if (rr) {
                if (appendHistory) {
                  const accId = postedJob.account || task.accountId || '';
                  const accObj = (s.accounts || []).find(x => x.id === accId);
                  appendRecordPinnedComment(rr, {
                    text: meta.pinnedCommentText || '',
                    status: meta.pinnedCommentStatus || 'done',
                    error: meta.pinnedCommentError || '',
                    at: meta.pinnedCommentAt || stamp(),
                    accountId: accId,
                    accountName: accObj?.name || accObj?.email || '',
                    source: 'auto_publish',
                  });
                } else {
                  Object.assign(rr, meta);
                }
              }
            });
          } catch {}
        };
        if (!postcheck.passed) {
          updatePinnedMeta({pinnedCommentText: pinnedComment, pinnedCommentStatus: 'skipped', pinnedCommentError: '发布后检查待核查，已跳过自动置顶留言。', pinnedCommentAt: stamp()});
        } else if (postcheck.pendingApproval || method === 'pending-approval-published') {
          updatePinnedMeta({pinnedCommentText: pinnedComment, pinnedCommentStatus: 'skipped_pending_approval', pinnedCommentError: '帖文正在等待小组管理员审核，暂无法自动置顶留言。', pinnedCommentAt: stamp()});
        } else {
          try {
            const pinContext = (typeof page?.context === 'function' ? page.context() : null) || contexts.get(accountId) || null;
            const pinRes = await commentAndPinOnPostInBrowser({
              page,
              context: pinContext,
              link,
              commentText: pinnedComment,
              pageEntity,
              ensurePageIdentity,
              isGroup: Boolean(postedJob.target && postedJob.target !== '@page'),
              initialDelayMs: launchContext ? 0 : 4500,
              ai,
              store,
              settings: state().settings,
              task,
              step,
              logger,
              sleep,
            });
            const status = !pinRes?.ok ? 'failed' : pinRes.pinned ? 'done' : 'commented_not_pinned';
            updatePinnedMeta({
              pinnedCommentText: pinnedComment,
              pinnedCommentStatus: status,
              pinnedCommentError: status === 'done' ? '' : String(pinRes?.error || pinRes?.message || ''),
              pinnedCommentAt: stamp(),
            }, { appendHistory: status === 'done' || status === 'commented_not_pinned' });
            logger?.info('发布后自动置顶留言结果', JSON.stringify({taskId: task.id, jobId: id, link, status, pinned: !!pinRes?.pinned, commented: !!pinRes?.commented, message: pinRes?.message || pinRes?.error || ''}));
          } catch (pinErr) {
            if (pinErr instanceof TaskCanceled) throw pinErr;
            const errMsg = safeError(pinErr).slice(0, 260);
            updatePinnedMeta({pinnedCommentText: pinnedComment, pinnedCommentStatus: 'failed', pinnedCommentError: errMsg, pinnedCommentAt: stamp()});
            logger?.warn('发布后自动置顶留言失败（不影响已发布帖文）', JSON.stringify({taskId: task.id, jobId: id, link, error: errMsg}));
          }
        }
      }
    }
    // V8.1.11 (P1-1): 发布后专页/小组显示检查 —— 在目标小组与专页
    // 首页里找刚发的帖文。显示检查只记警告/提示, 绝不推翻上面的
    // postcheck 结论、不改任务终态。结果并入逐项清单 (见
    // buildPostPublishCheckItems 的 groupDisplay/pageDisplay 项)。
    let displayChecks = null;
    try {
      displayChecks = await runPostPublishDisplayChecks(task, {page, job: postedJob, link, pageEntity, caption});
      if (task.postcheck) {
        task.postcheck.displayChecks = displayChecks;
        // 只追加专页/小组显示两项; 已有的链接/作者/正文/图片项
        // 是 runPostPublishCheck 的真实结果, 绝不重建或改写。
        const extraItems = buildPostPublishCheckItems({groupDisplay: displayChecks.group || null, pageDisplay: displayChecks.page || null});
        task.postcheck.checkItems = [...(task.postcheck.checkItems || []), ...extraItems.filter(i => i.name === 'group-display' || i.name === 'page-display')];
      }
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
      logger?.error('发布后显示检查跳过', JSON.stringify({taskId: task.id, jobId: id, error: safeError(error).slice(0, 300)}));
    }
    // 显示检查未通过只在成功消息里补一句提示, 不改终态。
    let displayNote = '';
    if (displayChecks) {
      for (const kind of ['group', 'page']) {
        const d = displayChecks[kind];
        if (d && !d.ok) displayNote += (kind === 'group' ? '目标小组显示检查：' : '专页首页显示检查：') + (d.error || '暂未看到刚发布的帖文，请人工核对。') + ' ';
      }
    }
    // V8.1.12 A 路: 发布后人工查看 (设置键 postPublishManualViewMs,
    // 默认 0 = 不查看)。检查完成后, 按顺序实际打开【目标小组】(刚发
    // 的帖文所在位置) 再打开【专页主页】, 在用户设置的查看时长内停在
    // 浏览器里等人工查看; 时长 0 跳过。只打开页面, 不做点赞/评论/
    // 任何互动; 提前完成走 jobs:finish-preview (finishManualWait),
    // 时间到自动继续收尾 (关浏览器等)。实际浏览过的 URL 序列记进
    // 日志与任务记录 (task.manualPostView)。查看完再按设置关闭浏览
    // 器 (关闭在 runTask 的 maybeAutoClosePostBrowser 里)。
    const postViewStops = [];
    if (postedJob.target && postedJob.target !== '@page') postViewStops.push({kind: 'group', label: '目标小组', url: 'https://www.facebook.com/groups/' + encodeURIComponent(postedJob.target)});
    else postViewStops.push({kind: 'page', label: '专页主页', url: 'https://www.facebook.com/' + encodeURIComponent(pageEntity.id)});
    postViewStops.push({kind: 'home', label: 'Facebook 首页', url: FACEBOOK_HOME_URL});
    const postViewWait = await runManualBrowse({
      stops: postViewStops,
      totalMs: state().settings.postPublishManualViewMs,
      goto: async (url, stop) => {
        await step(task, page, '发布后人工查看：正在打开' + stop.label + '…');
        await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30000});
        if (state().settings.showBrowserWindow !== false) await page.bringToFront().catch(() => {});
      },
      wait: ms => manualWaiter.wait(task, {kind: 'postcheck-view', ms, label: '发布后人工查看', isCanceled: () => stopped || task.cancelRequested}),
      isCanceled: () => stopped || task.cancelRequested,
    });
    if (postViewWait.canceled) throw new TaskCanceled();
    task.manualPostView = {visitedUrls: postViewWait.visitedUrls, stops: postViewWait.stops, waitedMs: postViewWait.waitedMs, finishedEarly: postViewWait.finishedEarly};
    if (!postViewWait.skipped) logger?.info('发布后人工查看结束', JSON.stringify({taskId: task.id, jobId: id, waitedMs: postViewWait.waitedMs, finishedEarly: postViewWait.finishedEarly, timedOut: postViewWait.timedOut, visitedUrls: postViewWait.visitedUrls, sourceFile: 'src/main/browser.cjs', sourceFunction: 'completePublishedPost'}));
    // V8.1.97: 若小组/专页彩底图文（bg_text / bg_text_image）详情页仅因 Facebook 特殊布局未读出正文（其余链接、身份、图片全部核验通过），
    // 且刚刚在目标小组/专页真实信息流显示检查中已准确核验到同一帖文的链接+作者+正文完全一致，则恢复为「已发布」，避免误打「待核查」，并补跑自动置顶留言！
    let promotedByDisplayCheck = false;
    if (!postcheck.passed && (postedJob.bgId || postedJob.publishMode === 'bg_text' || postedJob.publishMode === 'bg_text_image')) {
      const onlyCaptionFailed = Array.isArray(postcheck.checks) && postcheck.checks.length > 0
        && postcheck.checks.some(c => c.name === 'caption' && !c.ok)
        && postcheck.checks.every(c => c.name === 'caption' || c.ok);
      const dispMatch = (postedJob.target && postedJob.target !== '@page') ? displayChecks?.group : displayChecks?.page;
      if (onlyCaptionFailed && dispMatch?.ok && dispMatch?.found && dispMatch?.detail?.authorOk && dispMatch?.detail?.captionOk) {
        promotedByDisplayCheck = true;
        postcheck.passed = true;
        postcheck.error = '';
        postcheck.checks = postcheck.checks.map(c => c.name === 'caption' ? {...c, ok: true, detail: '信息流实时展示已核对彩底正文一致'} : c);
        if (task.postcheck) {
          task.postcheck.passed = true;
          task.postcheck.error = '';
          task.postcheck.checks = postcheck.checks;
          task.postcheck.checkItems = (task.postcheck.checkItems || []).map(i => i.name === 'caption' ? {...i, ok: true, actual: '已在信息流核对彩底正文一致'} : i);
        }
        setJob(id, {status: 'posted', postcheckPassed: true, postcheckError: '', error: ''}, '信息流复核通过彩底正文，恢复已发布状态');
        logger?.info('彩底图文信息流复核正文通过', JSON.stringify({taskId: task.id, jobId: id, link, target: postedJob.target || '@page'}));
        // 若此前因待核查跳过了自动置顶留言，立即补执行
        const livePostRow2 = state().posts.find(p => p.id === postedJob.post) || null;
        const pinnedAfterPromote = String((livePostRow2 && livePostRow2.pinnedComment !== undefined ? livePostRow2.pinnedComment : postedJob.pinnedComment) || '').trim();
        if (pinnedAfterPromote && !postcheck.pendingApproval && method !== 'pending-approval-published') {
          try {
            const pinContext2 = (typeof page?.context === 'function' ? page.context() : null) || contexts.get(accountId) || null;
            const pinRes2 = await commentAndPinOnPostInBrowser({
              page,
              context: pinContext2,
              link,
              commentText: pinnedAfterPromote,
              pageEntity,
              ensurePageIdentity,
              isGroup: Boolean(postedJob.target && postedJob.target !== '@page'),
              initialDelayMs: launchContext ? 0 : 3000,
              ai,
              store,
              settings: state().settings,
              task,
              step,
              logger,
              sleep,
            });
            const status2 = !pinRes2?.ok ? 'failed' : pinRes2.pinned ? 'done' : 'commented_not_pinned';
            store.update('更新自动置顶留言状态（复核后补发）', s => {
              const jr = s.jobs.find(j => j.id === id);
              const meta = {pinnedCommentText: pinnedAfterPromote, pinnedCommentStatus: status2, pinnedCommentError: status2 === 'done' ? '' : String(pinRes2?.error || pinRes2?.message || ''), pinnedCommentAt: stamp()};
              if (jr) Object.assign(jr, meta);
              const rr = s.records.find(r => r.contentSnapshot?.jobId === id || r.link === link);
              if (rr) {
                if (status2 === 'done' || status2 === 'commented_not_pinned') {
                  const accId = postedJob.account || task.accountId || '';
                  const accObj = (s.accounts || []).find(x => x.id === accId);
                  appendRecordPinnedComment(rr, {text: pinnedAfterPromote, status: status2, error: meta.pinnedCommentError, at: meta.pinnedCommentAt, accountId: accId, accountName: accObj?.name || accObj?.email || '', source: 'auto_publish'});
                } else Object.assign(rr, meta);
              }
            });
            logger?.info('发布后自动置顶留言结果', JSON.stringify({taskId: task.id, jobId: id, link, status: status2, pinned: !!pinRes2?.pinned, commented: !!pinRes2?.commented, promotedByDisplayCheck}));
          } catch (pinErr2) {
            if (pinErr2 instanceof TaskCanceled) throw pinErr2;
            logger?.warn('发布后自动置顶留言失败（不影响已发布帖文）', JSON.stringify({taskId: task.id, jobId: id, link, error: safeError(pinErr2).slice(0, 260)}));
          }
        }
      }
    }
    // V8.1.97: 发布成功且账号装有浏览器插件（如「FB 发帖填表工具 V3」）时，在关窗前缓留 4 秒让插件后台完成自动填表请求
    if (!launchContext && postViewWait.skipped && accountId && (state().jobs.find(j => j.id === id)?.status === 'posted')) {
      try {
        if (listProfileExtensions(profilePath(dataDir, accountId)).length > 0) {
          await step(task, page, '发布完成，等待浏览器插件完成收尾（如自动填表）…');
          await sleep(4000);
        }
      } catch {}
    }
    // V8.1.8: 任务终态在这里统一写 (检查通过才算正式发布成功, 供后面
    // 的自动关闭决策读; 检查异常进 needs_user, 浏览器按待核查保留)。
    const finalJob = state().jobs.find(j => j.id === id);
    if (finalJob?.status === 'posted') {
      const savedRec = state().records.find(r => r.contentSnapshot?.jobId === id || r.link === link) || null;
      if (savedRec?.id) task.publishedRecordId = savedRec.id;
      const baseMsg = postcheck?.pendingApproval || method === 'pending-approval-published'
        ? '发布完成（待管理员审核），链接已保存'
        : '发布完成，实际帖文链接已保存';
      change(task, {status: 'succeeded', completed: 1, message: baseMsg + (displayNote ? '（' + displayNote.trim() + '）' : '')});
      setJobPhase(id, 'closing');
    } else if (finalJob?.status === 'needs_review') {
      change(task, {status: 'needs_user', completed: 1, message: String(postcheck.error || '发布后检查未通过，请人工核对实际帖文。') + '链接已保存，不会重发。'});
    }
  }

  async function savePublishedResult(task, id, page, link, method, { deferSucceeded = false } = {}) {
    const original = state().jobs.find(j=>j.id===id);
    if(!original || !['needs_review','rechecking'].includes(original.status) || !original.submissionAttemptedAt) throw new UserActionError('任务已不处于提交待核查状态，未写入。');
    if(!targetMatches(link, jobWithGroupAliases(original), state().pages.find(p=>p.id===original.page))) throw new UserActionError('链接不属于目标发布位置，未写入。');
    const identity=postIdentity(link);
    if(identity?.ownerType==='group' && new URL(link).searchParams.has('multi_permalinks')) link=cleanPublishedLink(link);
    store.update('保存已确认发布结果', s => {
      const row = s.jobs.find(j => j.id === id); if (!row) throw new UserActionError('发布任务已被删除，请人工保存链接。');
      const byJobId = s.records.find(r => r.contentSnapshot?.jobId === row.id);
      const duplicate = byJobId || (row.allowRepeat === true
        ? null
        : s.records.find(r => (!r.contentSnapshot?.jobId || r.contentSnapshot.jobId === row.id) && r.page === row.page && r.post === row.post && r.target === row.target && ((r.account || '') === row.account || !(r.account || ''))));
      if (s.records.some(r=>r!==duplicate && samePost(r.link,link))) throw new UserActionError('此真实链接已用于其他发布记录，未重复写入。');
      const isRepeatRec = row.allowRepeat === true || s.records.some(r => r !== duplicate && r.page === row.page && r.post === row.post && r.target === row.target);
      if (!duplicate) s.records.push({id: 'rec_' + crypto.randomUUID(), page: row.page, post: row.post, target: row.target, account: task.postingAccountId || row.account, identityType: 'page', link, ...(isRepeatRec ? {allowRepeat: true} : {}),
        published: row.submissionAttemptedAt || stamp(), captured: '', likes: null, comments: null, shares: null, history: [], source: method==='user-confirmed-open-post'?'用户核对浏览器实际帖文链接':'Facebook 浏览器提交与链接核对',
        contentSnapshot: {caption: row.caption || '', zh: row.assetZh || '', mediaId: row.assetComposite || row.assetMedia || '', thumbMedia: row.assetThumbMedia || '', mime: row.assetMime || '', drive: row.assetComposite ? '' : (row.assetDrive || ''), bgId: row.bgId || '', promo: row.promo || '', source: 'job', known: true, jobId: row.id, ...(isRepeatRec ? {allowRepeat: true} : {}), publishMode: row.publishMode || '', bgStyleId: row.bgStyleId || row.bgId || '', originalMediaId: row.originalMediaId || '', ...(row.autoEditPolicy ? {autoEditPolicy: clone(row.autoEditPolicy)} : {})},
      });
      else if (!samePost(duplicate.link, link)) throw new UserActionError('已有不同发布链接，请在发布记录中核查，未覆盖旧记录。');
      const postedAccountId = task.postingAccountId || row.account;
      const postedAccount = s.accounts.find(x => x.id === postedAccountId);
      if (postedAccount) {
        postedAccount.lastPublishedAt = stamp();
        postedAccount.publishSuccessCount = (Number(postedAccount.publishSuccessCount) || 0) + 1;
      }
      Object.assign(row, {status: 'posted', account: postedAccountId, link, reviewCandidates:[], published: row.submissionAttemptedAt || stamp(), finishedAt:stamp(), publishedAt: row.submissionAttemptedAt || stamp(), retryPending: false, retryAt: '', delayReason: '', delayUntil: '', error: ''});
    });
    draftPages.delete(id);
    // V8.1.34: 更新本账号在当前浏览器会话中已连续发布的帖文数（用于随机 2–5 帖保活与自然轮换）
    try {
      const postedAccountId = task.postingAccountId || original.account || task.accountId;
      if (postedAccountId) {
        const prev = accountSessionState.get(postedAccountId);
        const targetBurst = prev?.targetBurst || pickHumanSessionBurstTarget(rng);
        accountSessionState.set(postedAccountId, {
          postsInSession: (prev?.postsInSession || 0) + 1,
          targetBurst,
          pageId: original.page,
          lastPostAt: clock(),
        });
        const rot = pageRotatedAccounts.get(original.page);
        if (rot && rot.accountId !== postedAccountId) {
          rot.remainingTurns = Math.max(0, (rot.remainingTurns || 1) - 1);
          if (rot.remainingTurns <= 0) pageRotatedAccounts.delete(original.page);
        }
      }
    } catch {}
    logger?.info('发布链接写入成功',JSON.stringify({jobId:id,taskId:task.id,method,link}));
    await step(task, page, '发布成功，已保存实际帖文链接');
    if (deferSucceeded) {
      change(task, {status: 'running', message: '实际帖文链接已保存，正在自动补发置顶留言…', results: [{status: 'succeeded', jobId: id, link}]});
    } else {
      change(task, {status: 'succeeded', completed: 1, message: '发布完成，实际帖文链接已保存', results: [{status: 'succeeded', jobId: id, link}]});
    }
  }

  function resolvePendingPinnedCommentForJob(jobId, link, method = '') {
    if (!jobId || !link) return '';
    if (String(method || '').includes('pending-approval') || /\/(?:my_pending_content|pending_posts)(?:[\/?#]|$)/i.test(String(link))) return '';
    const s = state();
    const jobRow = (s.jobs || []).find(j => j.id === jobId);
    if (!jobRow) return '';
    if (['done', 'commented_not_pinned'].includes(String(jobRow.pinnedCommentStatus || ''))) return '';
    const postRow = (s.posts || []).find(p => p.id === jobRow.post) || null;
    return String((postRow && postRow.pinnedComment !== undefined ? postRow.pinnedComment : jobRow.pinnedComment) || '').trim();
  }

  async function runRecoveredPinnedComment(task, { jobId, page, link, pageEntity, accountId, method = '' }) {
    const pinnedComment = resolvePendingPinnedCommentForJob(jobId, link, method);
    if (!pinnedComment) return;
    const jobRow = (state().jobs || []).find(j => j.id === jobId) || null;
    const updateMeta = (meta, { appendHistory = false } = {}) => {
      try {
        store.update('核查恢复后更新自动置顶留言状态', s => {
          const jr = s.jobs.find(j => j.id === jobId);
          if (jr) Object.assign(jr, meta);
          const rr = s.records.find(r => r.contentSnapshot?.jobId === jobId || r.link === link);
          if (rr) {
            if (appendHistory) {
              const accId = accountId || jobRow?.account || task.accountId || '';
              const accObj = (s.accounts || []).find(x => x.id === accId);
              appendRecordPinnedComment(rr, {
                text: meta.pinnedCommentText || '',
                status: meta.pinnedCommentStatus || 'done',
                error: meta.pinnedCommentError || '',
                at: meta.pinnedCommentAt || stamp(),
                accountId: accId,
                accountName: accObj?.name || accObj?.email || '',
                source: 'auto_publish',
              });
            } else {
              Object.assign(rr, meta);
            }
          }
        });
      } catch {}
    };
    try {
      const pinContext = (typeof page?.context === 'function' ? page.context() : null) || contexts.get(accountId) || null;
      const pinRes = await commentAndPinOnPostInBrowser({
        page,
        context: pinContext,
        link,
        commentText: pinnedComment,
        pageEntity,
        ensurePageIdentity,
        isGroup: Boolean(jobRow?.target && jobRow.target !== '@page'),
        initialDelayMs: launchContext ? 0 : 2500,
        ai,
        store,
        settings: state().settings,
        task,
        step,
        logger,
        sleep,
      });
      const status = !pinRes?.ok ? 'failed' : pinRes.pinned ? 'done' : 'commented_not_pinned';
      updateMeta({
        pinnedCommentText: pinnedComment,
        pinnedCommentStatus: status,
        pinnedCommentError: status === 'done' ? '' : String(pinRes?.error || pinRes?.message || ''),
        pinnedCommentAt: stamp(),
      }, { appendHistory: status === 'done' || status === 'commented_not_pinned' });
      logger?.info('核查回填后自动置顶留言结果', JSON.stringify({taskId: task.id, jobId, link, status, pinned: !!pinRes?.pinned, commented: !!pinRes?.commented, message: pinRes?.message || pinRes?.error || ''}));
    } catch (pinErr) {
      if (pinErr instanceof TaskCanceled) throw pinErr;
      const errMsg = safeError(pinErr).slice(0, 260);
      updateMeta({pinnedCommentText: pinnedComment, pinnedCommentStatus: 'failed', pinnedCommentError: errMsg, pinnedCommentAt: stamp()});
      logger?.warn('核查回填后自动置顶留言失败（不影响已保存链接）', JSON.stringify({taskId: task.id, jobId, link, error: errMsg}));
    }
  }

  // V8.1.29: 扫描小组“我的待审核内容”页面 (/groups/<id>/my_pending_content)。
  // 小组开启管理员审核后，帖文发布成功不会出现在公开信息流中，而是进入待审核列表。
  // 只有页面明确是待审核页且存在真实待审核卡片（非空列表）时才确认，绝不对空页或普通页误判。
  function scanGroupPendingDom() {
    const pathname = String(location?.pathname || '');
    const isPendingPage = /\/groups\/[^/]+\/(?:my_pending_content|pending_posts)(?:\/|$)/i.test(pathname);
    if (!isPendingPage) return {isPendingPage: false, emptyNotice: false, cardCount: 0, cards: []};
    const visible = el => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const mainRoot = document.querySelector('[role="main"]') || document.body;
    const mainText = String(mainRoot?.innerText || '');
    const emptyNotice = /(?:no\s+pending\s+posts|you\s+don['’]t\s+have\s+any\s+pending|nothing\s+to\s+review|没有待审核|暂无待审核|沒有待審核|暫無待審核|您在此小组中没有待审核|你在此小组中没有待审核|нема\s+објава\s+на\s+чекању|nema\s+objava\s+na\s+čekanju)/i.test(mainText);
    if (emptyNotice) return {isPendingPage: true, emptyNotice: true, cardCount: 0, cards: []};
    const postLikeHref = href => {
      try {
        const u = new URL(href);
        return /\/groups\/[^/]+\/(?:posts|permalink)\/[^/]+/i.test(u.pathname) || /^\d+$/.test(u.searchParams.get('multi_permalinks') || '');
      } catch { return false; }
    };
    const recentTimeRe = /^(?:just now|a moment ago|\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes)(?:\s+ago)?|刚刚|剛剛|\d+\s*(?:秒|分钟|分鐘)前?|управо сада|upravo sada|(?:pre|пре)\s+\d+\s*(?:sekundi|sekunde|minuta|minutu|секунди|секунде|минута|минуту))$/i;
    const rawArticles = [...(mainRoot || document).querySelectorAll('[role="article"],article')].filter(el => visible(el) && !el.parentElement?.closest('[role="article"],article'));
    const cards = [];
    for (const el of rawArticles.slice(0, 15)) {
      const anchors = [...el.querySelectorAll('a[href]')].filter(visible);
      const postLinks = [...new Set(anchors.map(a => a.href).filter(postLikeHref))];
      const authorLinks = [...new Set([...el.querySelectorAll('h2 a[href],h3 a[href],h4 a[href],strong a[href],a[href*="/user/"],a[href*="profile.php"]')].filter(visible).map(a => a.href))].slice(0, 10);
      const authorNames = [...new Set([...el.querySelectorAll('h2,h3,h4,strong')].filter(visible).map(n => String(n.innerText || '').trim()).filter(t => t && t.length < 140))].slice(0, 10);
      const body = String(el.innerText || '').slice(0, 2000);
      const recent = [...el.querySelectorAll('a,span,time,abbr')].some(n => visible(n) && recentTimeRe.test(String(n.innerText || n.getAttribute('aria-label') || '').trim()));
      cards.push({postLinks, authorLinks, authorNames, body, recent});
    }
    // 兜底：部分 Facebook 待审核页不用 role="article"，而是列有“删除帖子 / 取消 / Delete post”操作按钮的待审核卡片
    if (!cards.length && mainRoot) {
      const actionBtns = [...mainRoot.querySelectorAll('button,[role="button"]')].filter(visible).filter(b => /^(?:删除|刪除|取消|编辑|編輯|delete|remove|cancel|edit|обриши|obriši)/i.test(String(b.innerText || b.getAttribute('aria-label') || '').trim()));
      if (actionBtns.length > 0 && /(?:待审核|待審核|等待批准|等待审核|pending|awaiting|одобрењ|odobrenj|чекањ|čekanj)/i.test(mainText)) {
        const postLinks = [...new Set([...mainRoot.querySelectorAll('a[href]')].filter(visible).map(a => a.href).filter(postLikeHref))];
        cards.push({postLinks, authorLinks: [], authorNames: [], body: mainText.slice(0, 2000), recent: true, fallbackCard: true});
      }
    }
    return {isPendingPage: true, emptyNotice: false, cardCount: cards.length, cards};
  }
  async function detectGroupPendingContent(task, {page, job, pageEntity, groupId, caption = '', isRecheck = false} = {}) {
    if (!groupId || !page || typeof page.goto !== 'function' || typeof page.evaluate !== 'function') return null;
    const pendingURL = 'https://www.facebook.com/groups/' + encodeURIComponent(groupId) + '/my_pending_content';
    try {
      await step(task, page, '检查小组“待审核帖子”列表…');
      await page.goto(pendingURL, {waitUntil: 'domcontentloaded', timeout: 35000});
      await sleep(1400);
      checkCanceled(task || {});
      const probe = await page.evaluate(scanGroupPendingDom).catch(() => null);
      if (!probe || probe.isPendingPage !== true || probe.emptyNotice === true || !probe.cardCount) return null;
      const cards = Array.isArray(probe.cards) ? probe.cards : [];
      const wantedCaption = comparableCaption(caption || '');
      const cardMatchesAuthor = c => pageAuthorMatches({authorLinks: c.authorLinks || [], authorNames: c.authorNames || []}, pageEntity);
      const cardMatchesCaption = c => {
        if (!wantedCaption) return false;
        const body = comparableCaption(c.body || '');
        if (!body) return false;
        return body.includes(wantedCaption) || captionsMatchForPublished(body, caption) || (wantedCaption.length >= 40 && body.includes(wantedCaption.slice(0, 40)));
      };
      let chosen = null;
      if (wantedCaption) chosen = cards.find(c => cardMatchesCaption(c)) || null;
      if (!chosen) chosen = cards.find(c => cardMatchesAuthor(c) && c.recent) || cards.find(c => cardMatchesAuthor(c)) || cards.find(c => c.recent) || (isRecheck ? cards[0] : (cards.length > 0 ? cards[0] : null));
      if (!chosen) return null;
      const jobMatch = jobWithGroupAliases(job);
      const concrete = (chosen.postLinks || []).find(l => postIdentity(l)?.type === 'post' && targetMatches(l, jobMatch, pageEntity));
      if (concrete) {
        return {found: true, link: cleanPublishedLink(concrete), method: 'pending-approval-permalink'};
      }
      return {
        found: true,
        link: pendingURL + '#pending_' + encodeURIComponent(job.id),
        method: 'pending-approval-published',
      };
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
      logger?.info('检查小组待审核列表跳过', JSON.stringify({taskId: task?.id || null, jobId: job?.id || null, groupId, error: safeError(error).slice(0, 200)}));
      return null;
    }
  }
  // V8.1.52: Facebook 在视频后台转码完成后会发一条“视频已处理完毕，帖子即可查看”通知。
  // 在临时只读探针页打开 /notifications/ 提取目标小组/专页的新帖链接并点进核对作者、正文/视频与时间新鲜度。
  async function probeNotificationsForPublishedPost(task, {probePage, jobMatch, pageEntity, beforeLinks = [], caption = '', captionWithoutPromo = '', isVideoJob = true, maxAgeMinutes = 15} = {}) {
    if (!probePage || typeof probePage.goto !== 'function') return null;
    try {
      await probePage.goto('https://www.facebook.com/notifications/', {waitUntil: 'domcontentloaded', timeout: 30000});
      await sleep(1600);
      ensureOfficial(probePage);
      checkCanceled(task || {});
      const rows = await probePage.evaluate(() => {
        const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
        const root = document.querySelector('[role="main"]') || document.body;
        const links = [...root.querySelectorAll('a[href]')].filter(visible);
        const out = [];
        const seen = new Set();
        for (const a of links) {
          const href = a.href || '';
          if (!href || !href.startsWith('https://www.facebook.com/') || seen.has(href)) continue;
          seen.add(href);
          const text = String(a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          out.push({href, text: text.slice(0, 400)});
          if (out.length >= 45) break;
        }
        return out;
      }).catch(() => []);
      const videoHintRe = /视频|影片|video|处理完毕|處理完畢|可以查看|可以观看|ready\s+to\s+view|is\s+ready|finished\s+processing|发布了|發佈了|posted/i;
      const staleHintRe = /(?:小时|小時|天前|周前|个月|年前|昨天|yesterday|\b\d+\s*(?:h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)\b)/i;
      const candidates = [];
      const seenClean = new Set();
      for (const row of rows) {
        const idInfo = postIdentity(row.href);
        if (!idInfo || idInfo.type !== 'post') continue;
        if (!targetMatches(row.href, jobMatch, pageEntity)) continue;
        const clean = cleanPublishedLink(row.href);
        if (!clean || seenClean.has(clean) || beforeLinks.some(b => samePost(b, clean))) continue;
        if (maxAgeMinutes < 55 && staleHintRe.test(row.text)) continue;
        seenClean.add(clean);
        candidates.push({href: clean, priority: videoHintRe.test(row.text) ? 1 : 0});
      }
      candidates.sort((x, y) => y.priority - x.priority);
      const hasCaption = !!comparableCaption(caption);
      for (const cand of candidates.slice(0, 3)) {
        checkCanceled(task || {});
        try {
          await probePage.goto(cand.href, {waitUntil: 'domcontentloaded', timeout: 35000});
          await sleep(1600);
          ensureOfficial(probePage);
          if (await expandSeeMoreInPage(probePage)) await sleep(300);
          const detail = await probePage.evaluate(articleScan);
          detail.currentURL = probePage.url();
          const assessment = assessPostCheckAuthor(detail, cand.href, pageEntity);
          const first = assessment.article;
          if (!first) continue;
          const age = articleLinkAgeMinutes(first, cand.href);
          if (Number.isFinite(age) && age > maxAgeMinutes) continue;
          let authorOk = assessment.authorOk;
          let captionOk = !hasCaption || captionsMatchForPublished(first.body || '', caption);
          if (isVideoJob && (!authorOk || !captionOk)) {
            await expandReelCaptionIfTruncated(probePage).catch(() => {});
            const videoEv = await inspectOpenedReelPage(probePage, pageEntity, caption, {isBrandNewId: true}).catch(() => null);
            if (videoEv?.authorOk) authorOk = true;
            if (videoEv?.captionOk) captionOk = true;
          }
          const headerLink = (first.postLinks || []).find(l => samePost(l, cand.href)) || detail.canonical || cand.href;
          if (!samePost(headerLink, cand.href) || beforeLinks.some(b => samePost(b, headerLink))) continue;
          if (hasCaption && authorOk && captionOk) {
            return {link: cleanPublishedLink(headerLink), method: 'notifications-video-ready-verified'};
          }
          if (isVideoJob && !comparableCaption(captionWithoutPromo) && authorOk && first.hasVideo && comparableCaption(first.body || '').length < 25) {
            return {link: cleanPublishedLink(headerLink), method: 'notifications-video-ready-verified'};
          }
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
        }
      }
      return null;
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
      logger?.info('通知列表视频探针跳过', JSON.stringify({taskId: task?.id || null, jobId: jobMatch?.id || null, detail: (logger?.clean || redact)(String(error?.message || error)).slice(0, 200)}));
      return null;
    }
  }
  async function probePageVideoNotification(task, {context, jobMatch, pageEntity, beforeLinks = [], caption = '', captionWithoutPromo = '', maxAgeMinutes = 15} = {}) {
    if (!context || typeof context.newPage !== 'function') return null;
    let probePage = null;
    try {
      probePage = await context.newPage();
      return await probeNotificationsForPublishedPost(task, {probePage, jobMatch, pageEntity, beforeLinks, caption, captionWithoutPromo, isVideoJob: true, maxAgeMinutes});
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
      return null;
    } finally {
      if (probePage && !isPageClosed(probePage)) {
        try { await probePage.close(); } catch {}
      }
    }
  }
  // V8.1.46/V8.1.52/V8.1.65: 小组视频提交后的非侵入式只读探针 —— 不刷新原提交标签页（避免中断视频上传），
  // 另开临时只读标签页优先检查本专页在该小组的发帖列表 (/groups/<id>/user/<actingId>/)、小组最新排序流、
  // 对正文折行截断（如“Snažna molitva... 展开”）或懒加载时间戳 (#) 的新视频帖当场在探针页点进详情核验完整正文，
  // 并在必要时检查 Facebook 通知与待审核列表。
  async function probeGroupVideoSources(task, {context, submitPage, group, jobMatch, pageEntity, beforeLinks = [], caption = '', captionWithoutPromo = '', reviewCandidates = new Map(), learnGroupAliases = null, maxAgeMinutes = 15, videoProcessingObserved = false, elapsedSinceSubmitMs = 0} = {}) {
    if (!group?.id || !context || typeof context.newPage !== 'function') return null;
    // 若原提交弹窗仍在且正在显示上传进度条，不干扰、等待下一轮
    try {
      const stillUploading = await submitPage?.evaluate?.(() => {
        const visible = n => { try { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
        const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible);
        return dialogs.some(d => Boolean(d.querySelector('[contenteditable="true"]') && d.querySelector('[role="progressbar"]')));
      }).catch(() => false);
      if (stillUploading) return null;
    } catch {}

    let probePage = null;
    try {
      probePage = await context.newPage();
      const probeUrls = [];
      const memberId = String(pageEntity?.actingId || profileKey(pageEntity?.url || '')?.id || pageEntity?.id || '').trim();
      if (/^\d+$/.test(memberId)) {
        // V8.1.65: 优先查本专页在该小组的发帖列表——零其他成员噪音，新发视频永远排在第 1 条！
        probeUrls.push({kind: 'group-member-activity', url: `https://www.facebook.com/groups/${encodeURIComponent(group.id)}/user/${encodeURIComponent(memberId)}/`});
      }
      probeUrls.push({kind: 'group-chronological', url: `https://www.facebook.com/groups/${encodeURIComponent(group.id)}/?sorting_setting=CHRONOLOGICAL`});

      const expectedCapNorm = comparableCaption(caption || '');
      const hasCaption = Boolean(expectedCapNorm);
      const shortPrefixMatchesCaption = rawBody => {
        if (!hasCaption) return true;
        const bodyNorm = comparableCaption(rawBody || '');
        if (!bodyNorm) return true; // 视频卡片在列表视图可能暂未展开正文，允许点进详情页核验
        if (captionsMatchForPublished(rawBody || '', caption)) return true;
        const cleaned = bodyNorm.replace(/(?:\.\.\.|…)?\s*(?:展开|展開|查看更多|显示更多|顯示更多|see\s*more|show\s*more|read\s*more|prikaži\s*više|прикажи\s*више)$/i, '').replace(/[.…]+$/g, '').trim();
        if (cleaned.length >= 6 && expectedCapNorm.startsWith(cleaned)) return true;
        if (cleaned.length >= 10 && expectedCapNorm.includes(cleaned)) return true;
        return false;
      };

      const verifyOpenedGroupDetail = async (kind, candidateUrl = '') => {
        if (candidateUrl) {
          await probePage.goto(candidateUrl, {waitUntil: 'domcontentloaded', timeout: 35000});
          await sleep(1200);
        }
        ensureOfficial(probePage);
        checkCanceled(task || {});
        if (await expandSeeMoreInPage(probePage)) await sleep(400);
        await expandReelCaptionIfTruncated(probePage).catch(() => {});
        const detail = await probePage.evaluate(articleScan);
        detail.currentURL = probePage.url();
        if (typeof learnGroupAliases === 'function') learnGroupAliases(detail);
        const targetLink = [
          candidateUrl,
          detail.currentURL,
          detail.canonical,
          ...(detail.articles || []).flatMap(a => a.postLinks || []),
        ].find(u => u && postIdentity(u)?.type === 'post' && targetMatches(u, jobMatch, pageEntity));
        if (!targetLink || beforeLinks.some(b => samePost(b, targetLink))) return null;
        const assessment = assessPostCheckAuthor(detail, targetLink, pageEntity);
        const first = assessment.article;
        if (!first) {
          // 部分小组视频详情页会以视频剧场模式打开（无 [role="article"] 容器），改用只读主区/弹窗核验作者与完整正文。
          const theaterEv = await inspectOpenedReelPage(probePage, pageEntity, caption, {isBrandNewId: true}).catch(() => null);
          if (hasCaption && theaterEv?.verified) {
            return {link: cleanPublishedLink(targetLink), method: `${kind}:verified-detail-theater`};
          }
          return null;
        }
        const detailAge = articleLinkAgeMinutes(first, targetLink);
        const detailTooOld = Number.isFinite(detailAge) && detailAge > maxAgeMinutes;
        if (detailTooOld) return null;
        let authorOk = assessment.authorOk || pageAuthorMatches(first, pageEntity);
        let captionOk = !hasCaption || captionsMatchForPublished(first.body || '', caption);
        if (!authorOk || !captionOk) {
          const videoEv = await inspectOpenedReelPage(probePage, pageEntity, caption, {isBrandNewId: true}).catch(() => null);
          if (videoEv?.authorOk) authorOk = true;
          if (videoEv?.captionOk) captionOk = true;
        }
        const headerLink = (first.postLinks || []).find(l => samePost(l, targetLink)) || targetLink;
        if (!headerLink || beforeLinks.some(b => samePost(b, headerLink))) return null;
        if (hasCaption && authorOk && captionOk) {
          return {link: cleanPublishedLink(headerLink), method: `${kind}:verified-detail-post`};
        }
        const bodyLen = comparableCaption(first.body || '').length;
        if (!hasCaption && authorOk && bodyLen < 25 && first.hasVideo) {
          return {link: cleanPublishedLink(headerLink), method: `${kind}:verified-detail-video`};
        }
        return null;
      };

      for (const target of probeUrls) {
        checkCanceled(task || {});
        try {
          await probePage.goto(target.url, {waitUntil: 'domcontentloaded', timeout: 35000});
          // 等待首屏帖文卡片挂载（最多 3.5 秒），避免成员页尚未渲染完就急着扫描。
          const waitArtUntil = Date.now() + 3500;
          while (Date.now() < waitArtUntil) {
            checkCanceled(task || {});
            const ready = await probePage.evaluate(() => {
              const arts = document.querySelectorAll('[role="article"],article,[data-pagelet^="FeedUnit_"]');
              return arts.length > 0;
            }).catch(() => true);
            if (ready) break;
            await sleep(350);
          }
          await sleep(600);
          ensureOfficial(probePage);
          if (await expandSeeMoreInPage(probePage)) {
            await sleep(450);
            if (await expandSeeMoreInPage(probePage)) await sleep(300);
          }
          const hydrated = await hydrateArticleTimestampLinks(probePage, 6);
          if (hydrated > 0) await sleep(300);
          const probeScan = await probePage.evaluate(articleScan);
          probeScan.currentURL = probePage.url();
          if (typeof learnGroupAliases === 'function') learnGroupAliases(probeScan);
          for (const cand of pendingPostCandidates({scan: probeScan, job: jobMatch, page: pageEntity, beforeLinks})) {
            const art = (probeScan.articles || []).find(a => (a.links || []).some(l => samePost(l, cand.link)));
            const candAge = art ? articleLinkAgeMinutes(art, cand.link) : null;
            if (Number.isFinite(candAge) && candAge > maxAgeMinutes) continue;
            if (reviewCandidates.size < 12 || reviewCandidates.has(cand.link)) {
              reviewCandidates.set(cand.link, {...cand, source: target.kind});
            }
          }
          const ev = publishedEvidence({beforeLinks, after: probeScan, job: jobMatch, page: pageEntity, caption, confirmationLinks: probeScan.confirmationLinks || [], maxAgeMinutes});
          if (ev.link) {
            return {link: cleanPublishedLink(ev.link), method: `${target.kind}:${ev.method}`};
          }
          if (!comparableCaption(captionWithoutPromo)) {
            const videoCands = videoVerificationCandidates({scan: probeScan, job: jobMatch, page: pageEntity, beforeLinks, maxAgeMinutes, requireCaptionless: true});
            if (videoCands.length === 1) {
              return {link: cleanPublishedLink(videoCands[0].link), method: `${target.kind}:verified-author-recent-new-video`};
            }
          }

          // V8.1.65: 当列表卡片里已出现本专页新视频帖，但正文被折行截断（如“Snažna molitva... 展开”短于 40 字）
          // 或时间戳 href 仍是懒加载 "#" 时，当场在只读探针页点进该帖详情核验完整正文并取回真实链接，绝不傻等 15 分钟！
          const strongArticles = [];
          for (const art of (probeScan.articles || []).slice(0, 6)) {
            const authorMatched = pageAuthorMatches(art, pageEntity);
            if (!authorMatched) continue;
            const artHasVideo = Boolean(art.hasVideo || (art.links || []).some(l => /\/(?:videos?|watch|reels?)(?:[/?]|$)/i.test(String(l || ''))));
            if (!artHasVideo) continue;
            if (!shortPrefixMatchesCaption(art.body || '')) continue;
            const newTargetLinks = (art.postLinks || []).filter(l => {
              if (postIdentity(l)?.type !== 'post' || !targetMatches(l, jobMatch, pageEntity)) return false;
              if (beforeLinks.some(b => samePost(b, l))) return false;
              const age = articleLinkAgeMinutes(art, l);
              return age === null || age <= maxAgeMinutes;
            });
            if (newTargetLinks.length) {
              strongArticles.push({art, link: newTargetLinks[0]});
            } else if (target.kind === 'group-member-activity' && (art.index ?? 0) <= 2 && !(art.postLinks || []).some(l => beforeLinks.some(b => samePost(b, l)))) {
              strongArticles.push({art, link: ''});
            }
          }
          for (const item of strongArticles.slice(0, 2)) {
            checkCanceled(task || {});
            try {
              if (item.link) {
                const hit = await verifyOpenedGroupDetail(target.kind, item.link);
                if (hit) return hit;
              } else {
                const beforeClickUrl = probePage.url();
                const clicked = await clickArticleTimestampToOpenDetail(probePage, item.art.index ?? 0);
                if (clicked) {
                  const navUntil = Date.now() + 3500;
                  while (Date.now() < navUntil) {
                    checkCanceled(task || {});
                    const cur = probePage.url();
                    if (cur !== beforeClickUrl && postIdentity(cur)?.type === 'post') break;
                    await sleep(250);
                  }
                  if (postIdentity(probePage.url())?.type === 'post') {
                    const hit = await verifyOpenedGroupDetail(target.kind, '');
                    if (hit) return hit;
                  }
                }
              }
            } catch (detailErr) {
              if (detailErr instanceof TaskCanceled) throw detailErr;
              logger?.info('小组视频探针详情核验跳过', JSON.stringify({taskId: task?.id || null, jobId: jobMatch?.id || null, kind: target.kind, error: safeError(detailErr).slice(0, 200)}));
            }
          }
          logger?.info('小组视频只读探针扫描汇总', JSON.stringify({
            taskId: task?.id || null,
            jobId: jobMatch?.id || null,
            kind: target.kind,
            articles: (probeScan.articles || []).length,
            hydratedTimestamps: hydrated,
            strongVideoCandidates: strongArticles.length,
            evidenceMethod: ev.method,
            ...(ev.counts || {}),
          }));
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
          logger?.info('小组视频只读探针单项跳过', JSON.stringify({taskId: task?.id || null, jobId: jobMatch?.id || null, kind: target.kind, error: safeError(err).slice(0, 200), detail: (logger?.clean || redact)(String(err?.message || err)).slice(0, 200)}));
        }
      }

      // V8.1.52: 当观察到“正在处理视频”横幅或等待超过 45 秒时，只读查询 /notifications/ 检查处理完毕通知
      if (videoProcessingObserved || elapsedSinceSubmitMs >= 45000) {
        const notifHit = await probeNotificationsForPublishedPost(task, {
          probePage, jobMatch, pageEntity, beforeLinks, caption, captionWithoutPromo, isVideoJob: true, maxAgeMinutes,
        });
        if (notifHit?.link) return notifHit;
      }

      // 同时检查一次小组待审核列表，视频进审时不必白等
      const pendingHit = await detectGroupPendingContent(task, {page: probePage, job: jobMatch, pageEntity, groupId: group.id, caption, isRecheck: false});
      if (pendingHit?.found && pendingHit.link) {
        return {link: pendingHit.link, method: pendingHit.method || 'pending-approval-published'};
      }
      return null;
    } catch (error) {
      if (error instanceof TaskCanceled) throw error;
      return null;
    } finally {
      if (probePage && !isPageClosed(probePage)) {
        try { await probePage.close(); } catch {}
      }
    }
  }
  function pickFastAccountForJob(job, preferOpen = true) {
    const s = state();
    const candidates = [
      ...(Array.isArray(job?.accounts) ? job.accounts : []),
      job?.account,
      ...(s.bindings || []).filter(b => String(b.page) === String(job?.page || '')).map(b => b.account),
    ].filter(Boolean);
    const unique = [...new Set(candidates)].filter(id => s.accounts.some(a => a.id === id));
    if (!unique.length) return job?.account || '';
    if (preferOpen) {
      const openOwned = unique.find(id => { const c = contexts.get(id); return c && !isContextClosed(c); });
      if (openOwned) return openOwned;
    }
    const idleVerified = unique.find(id => !isAccountBusyInQueue(id) && s.accounts.find(a => a.id === id)?.status === 'verified');
    if (idleVerified) return idleVerified;
    const idleAny = unique.find(id => !isAccountBusyInQueue(id));
    if (idleAny) return idleAny;
    return unique[0];
  }
  async function recoverOpenedLink(task) {
    const job=state().jobs.find(j=>j.id===task.jobId), entity=state().pages.find(p=>p.id===job?.page);
    if(!job||job.status!=='needs_review'||!job.submissionAttemptedAt||!entity)throw new UserActionError('仅已提交且待核查的任务可以读取已有链接。');
    const jobForMatch = jobWithGroupAliases(job);
    // V8.1.29: 检查本任务账号及同专页所有已打开的绑定账号浏览器标签页，
    // 任意已打开的目标帖文详情页（或小组待审核页）均可直接读取。
    const sNow = state();
    const postRow = (sNow.posts || []).find(p => p.id === job.post) || null;
    const isPageVideoJob = job.target === '@page' && (
      ['reels', 'video'].includes(String(job.publishMode || postRow?.publishMode || ''))
      || String(job.assetMime || postRow?.mediaMime || '').startsWith('video/')
    );
    const boundAccountIds = [...new Set([
      job.account,
      ...(Array.isArray(job.accounts) ? job.accounts : []),
      ...(sNow.bindings || []).filter(b => String(b.page) === String(job.page)).map(b => b.account),
    ].filter(Boolean))];
    const openContexts = boundAccountIds
      .map(accId => ({accId, ctx: contexts.get(accId)}))
      .filter(x => x.ctx && !isContextClosed(x.ctx));
    const targetURL = job.target === '@page'
      ? (isPageVideoJob ? reelsTabURLOf(entity) : ('https://www.facebook.com/' + encodeURIComponent(entity.id)))
      : 'https://www.facebook.com/groups/' + encodeURIComponent(job.target);
    if (!openContexts.length) {
      // V8.1.14/V8.1.29/V8.1.98: 立即打开该专页可用账号的新浏览器窗口（不排队、不受并发上限阻塞）；
      // 若新版专页自动跳转到 profile.php?id=<actingId>，同步学习并保存 actingId，且任务结束后保持窗口打开不闪退。
      const openAccId = task.accountId || pickFastAccountForJob(job, false) || job.account;
      task.postingAccountId = openAccId;
      try {
        const openedCtx = await contextFor(openAccId, {allowDraft: true, bypassCap: true});
        const openPage = await getPage(openedCtx, {fresh: true, taskId: task.id, jobId: job.id, accountId: openAccId, kind: 'recover-link'});
        await openPage.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}).catch(() => {});
        if (job.target === '@page') learnPageActingIdFromUrl(entity, openPage.url());
        await openPage.bringToFront().catch(() => {});
        const msg = '已立即为你打开账号浏览器及目标页面（无需排队）。请点进刚发布的帖文详情页，再点“读取已打开帖文链接”即可回填（不会重发）。';
        change(task, {status: 'needs_user', completed: 1, message: msg});
        return;
      } catch (openErr) {
        logger?.error('补录链接失败',JSON.stringify({taskId:task.id,jobId:job.id,accountId:openAccId,target:job.target,reason:'account-browser-not-open',expectedPageId:job.page,error:safeError(openErr).slice(0,200)}));
        throw new UserActionError('请先在对应账号浏览器打开并核对实际帖文详情。当前软件没有该账号的浏览器会话。');
      }
    }
    await step(task,null,'正在读取你已打开并确认的帖文地址（不会发布）');
    const pages = openContexts.flatMap(x => x.ctx.pages().filter(p => !p.isClosed?.()));
    const candidates=pages.filter(p=>{
      const link=p.url(), identity=postIdentity(link);
      if (!identity || !targetMatches(link, jobForMatch, entity)) return false;
      if (identity.type === 'post') return true;
      // V8.1.63: 专页 Reels / 视频帖的永久链接是 /reel/<id>/ 或 /videos/<id>/，允许“读取已打开帖文链接”直接识别。
      if (isPageVideoJob && identity.type === 'video') return true;
      return false;
    });
    const distinct=candidates.filter((p,i)=>!candidates.slice(0,i).some(q=>samePost(p.url(),q.url())));
    logger?.info('手动核对链接读取',JSON.stringify({taskId:task.id,jobId:job.id,accountId:task.accountId||job.account,target:job.target,expectedPageId:job.page,openTabs:pages.length,matchingPostTabs:distinct.length,tabs:pages.slice(0,20).map(p=>({route:diagnosticRoute(p.url()),matchesTarget:candidates.includes(p),reason:candidates.includes(p)?'matched':postIdentity(p.url())?'wrong-target-or-media-only':'not-post-detail'}))}));
    if(distinct.length===0){
      // 若浏览器里正在跑其他发布任务、且尚未打开本任务的目标页，直接在当前浏览器加一个新标签页打开目标页！
      const primaryBusy = openContexts.some(x => isAccountBusyInQueue(x.accId));
      const hasTargetOrOtherPostTab = pages.some(p => {
        try { return onPublishTarget(p.url(), jobForMatch, entity) || postIdentity(p.url())?.type === 'post'; } catch { return false; }
      });
      if (primaryBusy && !hasTargetOrOtherPostTab) {
        const chosen = openContexts[0];
        task.postingAccountId = chosen.accId;
        const newTab = await getPage(chosen.ctx, {fresh: true, taskId: task.id, jobId: job.id, accountId: chosen.accId, kind: 'recover-link'});
        await newTab.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000}).catch(() => {});
        if (job.target === '@page') learnPageActingIdFromUrl(entity, newTab.url());
        await newTab.bringToFront().catch(() => {});
        change(task, {status: 'needs_user', completed: 1, message: '已在当前浏览器新建标签页打开目标页面（无需等待其他任务）。请点进刚发布的帖文详情页，再点“读取已打开帖文链接”。'});
        return;
      }
      // Older jobs did not persist their pre-submit baseline. A read-only scan
      // of a user-opened target feed can provide review links, but never proves
      // that any of them is the submitted post. No navigation or submission.
      const feeds=pages.filter(p=>onPublishTarget(p.url(),jobForMatch,entity));
      const found=new Map((job.reviewCandidates||[]).filter(x=>{const t=postIdentity(x.link)?.type;return (t==='post'||(isPageVideoJob&&t==='video'))&&targetMatches(x.link,jobForMatch,entity);}).map(x=>[x.link,x]));
      for(const feed of feeds.slice(0,3)){
        checkCanceled(task);ensureOfficial(feed);
        try{const scan=await feed.evaluate(articleScan);if(scan.pendingApproval)continue;
          for(const candidate of pendingPostCandidates({scan,job:jobForMatch,page:entity}))if(found.size<12&&!found.has(candidate.link))found.set(candidate.link,{...candidate,source:'visible-feed-review'});
        }catch(error){logger?.error('已有帖文候选扫描异常',JSON.stringify({taskId:task.id,jobId:job.id,route:diagnosticRoute(feed.url()),errorClass:error?.name||'Error',detail:(logger?.clean||redact)(error?.stack||String(error)).slice(0,1800)}));}
      }
      if(found.size){
        const reviewCandidates=[...found.values()];
        const message='已从当前目标页面保留 '+reviewCandidates.length+' 个待人工核对的帖文链接。旧任务缺少发布前基线，不能自动认定，请到任务详情核对后回填，不会重发。';
        setJob(job.id,{reviewCandidates,error:message},'保存已有帖文待核查候选');
        logger?.info('已有帖文候选扫描',JSON.stringify({taskId:task.id,jobId:job.id,target:job.target,reviewCandidates,confirmed:false}));
        change(task,{status:'needs_user',completed:1,message});return;
      }
      const onTargetHome = pages.some(p => { try { return onPublishTarget(p.url(), jobForMatch, entity); } catch { return false; } });
      if (onTargetHome) throw new UserActionError('请先点进帖文详情页再点此按钮：当前打开的是目标小组/专页首页，不是帖文详情页。请在页面里点进你要核对的那条帖文，等详情页打开后再点“读取已打开帖文链接”。');
      throw new UserActionError('当前没有目标帖文详情链接或可供核对的候选，请先在对应账号打开目标小组或实际帖文详情，再读取。');
    }
    if(distinct.length!==1)throw new UserActionError('打开了多个符合目标的不同帖文，请只保留你确认的那条详情页，再点击读取。');
    const page=distinct[0];
    const ownerOpenCtx = openContexts.find(x => x.ctx.pages().includes(page));
    if (ownerOpenCtx?.accId) task.postingAccountId = ownerOpenCtx.accId;
    let link=page.url();
    const linkId = postIdentity(link);
    if (linkId?.pendingApproval && !/#/.test(link)) {
      link = cleanPublishedLink(link) + '#pending_' + encodeURIComponent(job.id);
    }
    ensureOfficial(page); checkCanceled(task);
    const pendingPin = resolvePendingPinnedCommentForJob(job.id, link, 'user-confirmed-open-post');
    await savePublishedResult(task, job.id, page, link, 'user-confirmed-open-post', { deferSucceeded: Boolean(pendingPin) });
    if (pendingPin) {
      await runRecoveredPinnedComment(task, { jobId: job.id, page, link, pageEntity: entity, accountId: task.postingAccountId || task.accountId || job.account, method: 'user-confirmed-open-post' });
      change(task, {status: 'succeeded', completed: 1, message: '发布完成，实际帖文链接已保存', results: [{status: 'succeeded', jobId: job.id, link}]});
    }
  }

  // Re-verify the link of a submitted-but-unconfirmed job (V8.1.4). This
  // reuses the post-submit verification flow — feed scan, detail-page check,
  // pixel proof, AND group my_pending_content check (V8.1.29) — but never
  // touches the composer and never submits anything.
  async function recheckPublishedLink(task) {
    const job=state().jobs.find(j=>j.id===task.jobId), entity=state().pages.find(p=>p.id===job?.page);
    if(!job||!entity||!job.submissionAttemptedAt||!['needs_review','rechecking'].includes(job.status))throw new UserActionError('仅已提交待核查的任务可以重新核查链接，不会重发。');
    const recheckAccId = task.accountId || pickFastAccountForJob(job, true) || job.account;
    task.postingAccountId = recheckAccId;
    let context=contexts.get(recheckAccId);
    if(!context || isContextClosed(context)){
      const loginRes=await loginOne(task,recheckAccId);
      if(!loginRes.verified)throw new UserActionError(loginRes.message||'重新核查需要先验证账号登录，不会重发。');
      context=await contextFor(recheckAccId,{allowDraft:true,bypassCap:true});
    }
    // The display name is the Facebook-side author alias; resolve it best
    // effort so the unified author check can use it. A failure here must
    // not fail the recheck: ID/slug aliases still apply.
    let pageEntity=await resolveExpectedPage(context,{...entity},task).catch(()=>({...entity}));
    const targetURL=job.target==='@page'?'https://www.facebook.com/'+encodeURIComponent(entity.id):'https://www.facebook.com/groups/'+encodeURIComponent(job.target);
    const caption=(job.caption||'')+(job.promo?'\n'+job.promo:'');
    // V8.1.8: 像素核对门控只看去掉 promo 后的正文 (见 runTask 处同名变量)。
    const captionWithoutPromo=job.caption||'';
    let files=[]; try{files=await resolveJobFiles(job);}catch{}
    const file=files[0]||'';
    await step(task,null,'正在重新核查已提交帖文的链接（只读取，不会重发）');
    const page=await getPage(context,{fresh:true, taskId: task.id, jobId: task.jobId, accountId: recheckAccId, kind: 'recheck-link'});
    await page.goto(targetURL,{waitUntil:'domcontentloaded',timeout:45000});
    await sleep(1200); ensureOfficial(page); checkCanceled(task);
    // V8.1.98: 访问专页主页时若 Facebook 重定向到新版专页 profile.php?id=<actingId>，立即学习并保存 actingId，
    // 随后主动水合信息流中的懒加载时间戳链接（href="#"），确保新版专页刚发的帖文链接完整可见且能被 targetMatches 命中。
    if (job.target === '@page') pageEntity = learnPageActingIdFromUrl(pageEntity, page.url());
    if (await expandSeeMoreInPage(page)) await sleep(300);
    if (await hydrateArticleTimestampLinks(page, 6)) await sleep(300);
    let scan=await page.evaluate(articleScan); scan.currentURL=page.url();
    for(let n=0;n<2;n++){
      checkCanceled(task);
      try{
        await page.evaluate(()=>{const feed=document.querySelector('[role="feed"]');if(feed)feed.scrollTop=feed.scrollHeight;window.scrollTo(0,document.body.scrollHeight);});
        await sleep(1200);
        if (await expandSeeMoreInPage(page)) await sleep(250);
        if (await hydrateArticleTimestampLinks(page, 6)) await sleep(250);
        const more=await page.evaluate(articleScan); more.currentURL=page.url();
        scan=mergeArticleScans(scan,more);
      }catch(error){logger?.info('重新核查滚动加载失败',JSON.stringify({taskId:task.id,jobId:job.id,scroll:n+1,error:safeError(error).slice(0,200)}));break;}
    }
    // V8.1.46/V8.1.65: 小组帖文（尤其是视频帖）在默认“最相关”排序下可能沉底；
    // 优先扫描本专页小组发帖列表 (/groups/<id>/user/<actingId>/)，再扫描按时间最新排序 (?sorting_setting=CHRONOLOGICAL)，
    // 并主动水合懒加载时间戳链接与展开折行正文。
    if (job.target && job.target !== '@page') {
      const extraUrls = [];
      const memberId = String(pageEntity?.actingId || profileKey(pageEntity?.url || '')?.id || pageEntity?.id || '').trim();
      if (/^\d+$/.test(memberId)) extraUrls.push(`https://www.facebook.com/groups/${encodeURIComponent(job.target)}/user/${encodeURIComponent(memberId)}/`);
      extraUrls.push(`https://www.facebook.com/groups/${encodeURIComponent(job.target)}/?sorting_setting=CHRONOLOGICAL`);
      for (const extraUrl of extraUrls) {
        checkCanceled(task);
        try {
          await page.goto(extraUrl, {waitUntil: 'domcontentloaded', timeout: 35000});
          await sleep(1400); ensureOfficial(page);
          if (await expandSeeMoreInPage(page)) await sleep(400);
          if (await hydrateArticleTimestampLinks(page, 6)) await sleep(300);
          const extraScan = await page.evaluate(articleScan); extraScan.currentURL = page.url();
          scan = mergeArticleScans(scan, extraScan);
        } catch (err) {
          if (err instanceof TaskCanceled) throw err;
          logger?.info('重新核查补充视图跳过', JSON.stringify({taskId: task.id, jobId: job.id, error: safeError(err).slice(0, 200)}));
        }
      }
    }
    let jobRecheck = jobWithGroupAliases(job);
    if (job.target && job.target !== '@page') {
      const inferred = inferGroupSlugFromScan(scan, jobRecheck, state().groups.find(g => g.id === job.target) || null);
      if (inferred.length) {
        persistGroupAlias(job.target, inferred);
        jobRecheck = {...job, targetAliases: [...new Set([...(jobRecheck.targetAliases || []), ...inferred])]};
      }
    }
    let link='';
    let method='recheck-link-verified';
    const postRow = (state().posts || []).find(p => p.id === job.post) || null;
    const isVideoRecheck = String(job.assetMime || postRow?.mediaMime || '').startsWith('video/')
      || ['video', 'reels'].includes(String(job.publishMode || postRow?.publishMode || ''));
    const submittedMs = Date.parse(job.submissionAttemptedAt || '');
    const elapsedSinceSubmitMs = Number.isFinite(submittedMs) ? Math.max(0, Date.now() - submittedMs) : null;
    const withinRecheckHour = elapsedSinceSubmitMs !== null && elapsedSinceSubmitMs <= 60 * 60 * 1000;
    const recheckMaxAgeMinutes = elapsedSinceSubmitMs !== null
      ? Math.max(5, Math.ceil(elapsedSinceSubmitMs / 60000) + 5)
      : 60;
    // V8.1.52: 合并发布前基线链接 + 历史记录链接 + 其他任务已保存链接，绝不把提交前已存在的旧帖误判为本次新帖！
    const recordedLinks = (state().records || []).map(r => r.link).filter(Boolean);
    const otherJobLinks = (state().jobs || []).filter(j => j && j.id !== job.id && j.link).map(j => j.link);
    const preSubmitBaseline = Array.isArray(job.preSubmitBaselineLinks) ? job.preSubmitBaselineLinks : [];
    const recheckExcludeLinks = [];
    for (const l of [...preSubmitBaseline, ...recordedLinks, ...otherJobLinks]) {
      if (l && !recheckExcludeLinks.some(x => samePost(x, l))) recheckExcludeLinks.push(l);
    }
    // 1) Caption jobs: feed evidence (author + caption, including truncated feed caption) counts when
    // the matched link is NOT in pre-submit baseline/records AND matches submit freshness window.
    // V8.1.64: 对数天前（超过 1 小时）的待核查任务，只要正文+作者已在发布窗口内精确匹配且不在排除列表中，也应直接确认，
    // 不再被 withinRecheckHour / recentCandidates.recent 误拦截！
    const evidence=publishedEvidence({beforeLinks:recheckExcludeLinks,after:scan,job:jobRecheck,page:pageEntity,caption,confirmationLinks:scan.confirmationLinks||[],maxAgeMinutes:recheckMaxAgeMinutes});
    const recentCandidates=pendingPostCandidates({scan,job:jobRecheck,page:pageEntity,beforeLinks:recheckExcludeLinks});
    const hasComparableCaption = Boolean(comparableCaption(caption));
    const evidenceExcluded = Boolean(evidence.link && recheckExcludeLinks.some(r => samePost(r, evidence.link)));
    if(evidence.link && !evidenceExcluded && (hasComparableCaption || withinRecheckHour || recentCandidates.some(c=>c.recent&&samePost(c.link,evidence.link))))link=cleanPublishedLink(evidence.link);
    // 1b) Captionless video jobs: single recent captionless video post by this Page in the target group
    if(!link&&isVideoRecheck&&!comparableCaption(captionWithoutPromo)){
      const videoCands=videoVerificationCandidates({scan,job:jobRecheck,page:pageEntity,beforeLinks:recheckExcludeLinks,maxAgeMinutes:recheckMaxAgeMinutes,requireCaptionless:true});
      if(videoCands.length===1)link=cleanPublishedLink(videoCands[0].link);
    }
    // 2) Media-only jobs: pixel proof on a feed candidate that already
    // proves author + target + recency + single image. Tier 1 is a strict
    // pass; tier 2 (near match) also confirms: Facebook recompresses to WebP.
    if(!link&&!comparableCaption(captionWithoutPromo)&&file&&String(job.assetMime||'').startsWith('image/')&&typeof media.verifyPublishedImage==='function'){
      const expectedImageCount=Math.max(1,files.length);
      for(const candidate of mediaVerificationCandidates({scan,job:jobRecheck,page:pageEntity,beforeLinks:recheckExcludeLinks,expectedImageCount})){
        checkCanceled(task);
        const proof=await verifyCandidateImageMatch(files,candidate);
        logger?.info('重新核查图片核对',JSON.stringify({taskId:task.id,jobId:job.id,link:candidate.link,expectedImageCount,...pixelSummary(proof)}));
        if(pixelConfirms(proof)){link=cleanPublishedLink(candidate.link);break;}
      }
    }
    // 3) V8.1.63 / V8.1.64: 专页 Reels / 视频帖重新核查：
    //    - 滚动加载本专页 Reels 列表 (sk=reels_tab) 最多 8 轮（若仍未找到再查 sk=videos），解决几天前的旧待核查 Reels 沉底被 .slice(0, 8) 截断的问题；
    //    - 先排除已登记/基线链接，再按卡片文案匹配度优先排序，最多核验 16 条未登记候选。
    const isPageVideoRecheck = job.target === '@page' && isVideoRecheck;
    if (!link && isPageVideoRecheck) {
      try {
        const reelIdOf = href => {
          const s = String(href || '');
          const m = s.match(/\/(?:reels?|videos)\/(?:[^/?#]+\/)?(\d{6,})/i) || s.match(/[?&]v=(\d{6,})/i);
          return m ? m[1] : '';
        };
        const canonicalVideoUrl = (href, rid) => {
          if (/\/reels?\//i.test(String(href || ''))) return 'https://www.facebook.com/reel/' + rid + '/';
          if (/\/videos\/|[?&]v=/i.test(String(href || ''))) return cleanPublishedLink(href) || ('https://www.facebook.com/watch/?v=' + rid);
          return 'https://www.facebook.com/reel/' + rid + '/';
        };
        const excludedReelIds = new Set(recheckExcludeLinks.map(reelIdOf).filter(Boolean));
        const wantCap = comparableCaption(caption || '');
        const wantShortPrefix = wantCap.length >= 16 ? wantCap.slice(0, 20) : wantCap;
        const cardCaptionHits = txt => {
          if (!wantCap || !txt) return false;
          const got = comparableCaption(txt);
          return Boolean(got && (got.includes(wantCap) || captionsMatchForPublished(txt, caption) || (wantShortPrefix.length >= 12 && got.includes(wantShortPrefix))));
        };
        const candidateMap = new Map();
        const pushReelCand = (href, {cardText = '', priority = 1} = {}) => {
          const rid = reelIdOf(href);
          if (!rid || excludedReelIds.has(rid)) return;
          const url = canonicalVideoUrl(href, rid);
          const capHit = cardCaptionHits(cardText);
          const score = capHit ? 0 : priority;
          const prev = candidateMap.get(rid);
          if (!prev || score < prev.score) {
            candidateMap.set(rid, {rid, url, score, capHit, rawHref: String(href || '')});
          }
        };
        for (const c of (job.reviewCandidates || [])) pushReelCand(c?.link, {priority: 1});
        for (const art of (scan?.articles || [])) {
          const artText = String(art?.body || '');
          for (const h of [...(art?.postLinks || []), ...(art?.links || [])]) {
            if (/\/(?:reels?|videos)\/|[?&]v=\d/i.test(String(h || ''))) pushReelCand(h, {cardText: artText, priority: 1});
          }
        }
        const tabQueue = [
          {label: 'Reels 列表', url: reelsTabURLOf(pageEntity), maxScrolls: 8, includeVideos: true},
          {label: '视频列表', url: videosTabURLOf(pageEntity), maxScrolls: 5, includeVideos: true},
        ];
        let totalSeenOnTabs = 0;
        let totalScrollsDone = 0;
        const inspectedIds = new Set();
        for (const tab of tabQueue) {
          if (link) break;
          checkCanceled(task);
          await step(task, page, `正在前往本专页 ${tab.label} 重新核查链接…`);
          await page.goto(tab.url, {waitUntil: 'domcontentloaded', timeout: 35000});
          await sleep(1600);
          ensureOfficial(page);
          const seenOnThisTab = new Set();
          let staleScrolls = 0;
          for (let scrollIdx = 0; scrollIdx <= tab.maxScrolls; scrollIdx++) {
            checkCanceled(task);
            const cards = await collectMainReelCards(page, {includeVideos: tab.includeVideos}).catch(() => []);
            let addedThisRound = 0;
            for (const card of cards) {
              if (!seenOnThisTab.has(card.id)) {
                seenOnThisTab.add(card.id);
                addedThisRound++;
                totalSeenOnTabs++;
              }
              pushReelCand(card.url, {cardText: card.text, priority: 2});
            }
            const hasCapPriorityHit = [...candidateMap.values()].some(x => x.capHit && !inspectedIds.has(x.rid));
            const uninspectedCount = [...candidateMap.values()].filter(x => !inspectedIds.has(x.rid)).length;
            if (hasCapPriorityHit || uninspectedCount >= 18) break;
            if (scrollIdx > 0) {
              if (addedThisRound === 0) staleScrolls++;
              else staleScrolls = 0;
              if (staleScrolls >= 2) break;
            }
            if (scrollIdx < tab.maxScrolls) {
              totalScrollsDone++;
              await page.evaluate(() => {
                window.scrollTo(0, document.body.scrollHeight);
                const main = document.querySelector('[role="main"]');
                if (main && main.scrollHeight > main.clientHeight) main.scrollTop = main.scrollHeight;
              }).catch(() => {});
              await sleep(1300);
            }
          }
          const orderedCands = [...candidateMap.values()]
            .filter(x => !inspectedIds.has(x.rid))
            .sort((a, b) => a.score - b.score);
          logger?.info('Reels 列表重新核查扫描汇总', JSON.stringify({
            taskId: task.id,
            jobId: job.id,
            tab: tab.label,
            tabSeen: seenOnThisTab.size,
            totalSeenOnTabs,
            unrecordedCandidates: orderedCands.length,
            captionPriorityHits: orderedCands.filter(x => x.capHit).length,
            scrollsDone: totalScrollsDone,
          }));
          for (const cand of orderedCands.slice(0, 16)) {
            checkCanceled(task);
            inspectedIds.add(cand.rid);
            try {
              await page.goto(cand.url, {waitUntil: 'domcontentloaded', timeout: 35000});
              await sleep(1500);
              ensureOfficial(page);
              await expandReelCaptionIfTruncated(page).catch(() => {});
              const isBrandNewId = !excludedReelIds.has(cand.rid);
              const ev = await inspectOpenedReelPage(page, pageEntity, caption, {isBrandNewId});
              logger?.info('Reels 重新核查候选核验', JSON.stringify({taskId: task.id, jobId: job.id, link: cand.url, capHit: cand.capHit, isBrandNewId, authorOk: ev.authorOk, captionOk: ev.captionOk, verified: ev.verified}));
              if (ev.verified) {
                link = cand.url;
                method = 'recheck-reels-tab-verified';
                break;
              }
            } catch (err) {
              if (err instanceof TaskCanceled) throw err;
            }
          }
        }
      } catch (err) {
        if (err instanceof TaskCanceled) throw err;
        logger?.info('Reels 列表重新核查跳过', JSON.stringify({taskId: task.id, jobId: job.id, error: safeError(err).slice(0, 200)}));
      }
    }
    // 3b) Open each saved review candidate (plus fresh scan candidates) and verify on its own page:
    // unified author check + freshness + caption (including truncated feed caption) or video/pixel proof.
    if(!link){
      const mergedCandidates = [];
      const seenCand = new Set();
      for (const c of [...(job.reviewCandidates || []), ...recentCandidates]) {
        const cid = c?.link ? postIdentity(c.link) : null;
        const typeAllowed = cid && (cid.type === 'post' || (isPageVideoRecheck && cid.type === 'video'));
        if (!typeAllowed || !targetMatches(c.link, jobRecheck, pageEntity)) continue;
        const clean = cleanPublishedLink(c.link);
        if (!clean || seenCand.has(clean) || recheckExcludeLinks.some(x => samePost(x, clean))) continue;
        seenCand.add(clean);
        mergedCandidates.push({...c, link: clean});
      }
      for(const candidate of mergedCandidates.slice(0,5)){
        if(link)break;
        checkCanceled(task);
        try{
          await page.goto(candidate.link,{waitUntil:'domcontentloaded',timeout:45000});
          await sleep(isVideoRecheck?1800:1200);
          if (await expandSeeMoreInPage(page)) await sleep(350);
          const detail=await page.evaluate(articleScan); detail.currentURL=page.url();
          const assessment=assessPostCheckAuthor(detail,candidate.link,pageEntity);
          const first=assessment.article;
          if(!first)continue;
          const detailAge=articleLinkAgeMinutes(first,candidate.link);
          const detailTooOld=Number.isFinite(detailAge)&&detailAge>recheckMaxAgeMinutes;
          let authorOk=assessment.authorOk||(candidate.authorMatched===true&&assessment.authorUnknown===true);
          let captionOk=!comparableCaption(caption)||captionsMatchForPublished(first.body||'',caption);
          if(!captionOk&&comparableCaption(caption)&&typeof page.evaluate==='function'){
            const isColorBgRecheck=job.publishMode==='bg_text'||job.publishMode==='bg_text_image'||Boolean(job.bgId);
            const fallbackBody=await readDetailFallbackCaption(page,{targetIdx:assessment.articleIndex,preferColorBg:isColorBgRecheck});
            if(fallbackBody&&captionsMatchForPublished(fallbackBody,caption))captionOk=true;
          }
          if(isVideoRecheck&&(!authorOk||!captionOk)){
            await expandReelCaptionIfTruncated(page).catch(()=>{});
            const videoEv=await inspectOpenedReelPage(page,pageEntity,caption,{isBrandNewId:true}).catch(()=>null);
            if(videoEv?.authorOk)authorOk=true;
            if(videoEv?.captionOk)captionOk=true;
          }
          const headerLink=(first.postLinks||[]).find(l=>samePost(l,candidate.link))||detail.canonical||candidate.link;
          const bodyLen=comparableCaption(first.body||'').length;
          if(!detailTooOld&&comparableCaption(caption)&&authorOk&&captionOk&&samePost(headerLink,candidate.link)&&!recheckExcludeLinks.some(x=>samePost(x,headerLink))){link=cleanPublishedLink(headerLink);break;}
          if(!detailTooOld&&isVideoRecheck&&!comparableCaption(captionWithoutPromo)&&bodyLen<25&&authorOk&&(first.hasVideo||candidate.hasVideo)&&samePost(headerLink,candidate.link)&&!recheckExcludeLinks.some(x=>samePost(x,headerLink))){link=cleanPublishedLink(headerLink);break;}
          if(!detailTooOld&&!comparableCaption(caption)&&authorOk&&file&&String(job.assetMime||'').startsWith('image/')&&typeof media.verifyPublishedImage==='function'){
            const single=mediaVerificationCandidates({scan:detail,job:jobRecheck,page:pageEntity,beforeLinks:[],expectedImageCount:Math.max(1,files.length)});
            if(single.length===1){
              const proof=await verifyCandidateImageMatch(files,single[0]);
              if(pixelConfirms(proof)){link=cleanPublishedLink(single[0].link);break;}
            }
          }
          logger?.info('重新核查候选未通过',JSON.stringify({taskId:task.id,jobId:job.id,candidate:candidate.link,authorOk,authorUnknown:assessment.authorUnknown,articleIndex:assessment.articleIndex,matchedVia:assessment.matchedVia,captionOk,detailAgeMinutes:detailAge,detailTooOld,bodyLength:bodyLen,hasVideo:Boolean(first.hasVideo)}));
        }catch(error){
          if(error instanceof TaskCanceled)throw error;
          logger?.info('重新核查候选打开失败',JSON.stringify({taskId:task.id,jobId:job.id,candidate:candidate.link,error:safeError(error).slice(0,200)}));
        }
      }
      if(!link&&isVideoRecheck){
        const notifHit=await probeNotificationsForPublishedPost(task,{probePage:page,jobMatch:jobRecheck,pageEntity,beforeLinks:recheckExcludeLinks,caption,captionWithoutPromo,isVideoJob:true,maxAgeMinutes:recheckMaxAgeMinutes});
        if(notifHit?.link){link=cleanPublishedLink(notifHit.link);method=notifHit.method||'notifications-video-ready-verified';}
      }
      try{await page.goto(targetURL,{waitUntil:'domcontentloaded',timeout:45000});}catch{}
    }
    // 4) V8.1.29: 小组帖文进入管理员“待审核”列表时，公开信息流找不到；
    // 检查本小组 /my_pending_content（及首页待审核横幅），确认存在即按发布成功保存链接！
    if (!link && job.target && job.target !== '@page') {
      const pendingHit = await detectGroupPendingContent(task, {page, job: jobRecheck, pageEntity, groupId: job.target, caption, isRecheck: true});
      if (pendingHit?.found && pendingHit.link) {
        link = pendingHit.link;
        method = pendingHit.method || 'pending-approval-published';
        logger?.info('重新核查确认小组待审核帖文，按发布成功保存链接', JSON.stringify({taskId: task.id, jobId: job.id, groupId: job.target, link, method}));
      } else if (scan?.pendingApproval) {
        link = 'https://www.facebook.com/groups/' + encodeURIComponent(job.target) + '/my_pending_content#pending_' + encodeURIComponent(job.id);
        method = 'pending-approval-published';
        logger?.info('重新核查检测到小组待审核提示，按发布成功保存链接', JSON.stringify({taskId: task.id, jobId: job.id, groupId: job.target, link}));
      }
    }
    if (!link) {
      await page.bringToFront().catch(() => {});
      throw new UserActionError('重新核查未找到可确认的帖文链接，已保留待核查状态，不会重发。请打开实际帖文详情核对后手动回填。');
    }
    const pendingPin = resolvePendingPinnedCommentForJob(job.id, link, method);
    await savePublishedResult(task, job.id, page, link, method, { deferSucceeded: Boolean(pendingPin) });
    if (pendingPin) {
      await runRecoveredPinnedComment(task, { jobId: job.id, page, link, pageEntity, accountId: recheckAccId, method });
      change(task, {status: 'succeeded', completed: 1, message: '发布完成，实际帖文链接已保存', results: [{status: 'succeeded', jobId: job.id, link}]});
    }
  }

  async function captureAvatar(task) {
    const id = task.accountId, a = account(id), fbid = String(a.fbid || '').trim();
    if (!/^\d{1,30}$/.test(fbid)) throw new UserActionError('请先填写 Facebook 账号 ID，再刷新头像。');
    const result = await loginOne(task, id);
    if (!result.verified) throw new UserActionError(result.message || '请先完成账号登录。');
    const {context, page} = await openAccountPage(id, {allowDraft:true, fresh:true, taskId: task.id, jobId: task.jobId, kind: 'capture-avatar'});
    try {
      await step(task,page,'使用已登录账号读取本人主页头像');
      await page.goto('https://www.facebook.com/profile.php?id=' + fbid, {waitUntil:'domcontentloaded',timeout:45000});
      // The profile page loads its identity late; domcontentloaded alone can
      // leave the login check stuck on 'unknown' for a page that is actually
      // logged in. Give the full load a chance before polling.
      try { await page.waitForLoadState('load', {timeout: 15000}); } catch {}
      ensureOfficial(page); checkCanceled(task);
      let authenticated=await inspectLogin(page,context,fbid);
      for(let n=0;authenticated.state==='unknown'&&n<8;n++){checkCanceled(task);await sleep(900);authenticated=await inspectLogin(page,context,fbid);}
      const profileEvidence = profileMatches(page.url(),{id:fbid,url:'https://www.facebook.com/profile.php?id='+fbid});
      logger?.info('本人主页头像诊断',JSON.stringify({taskId:task.id,accountId:id,loginState:authenticated.state,identityMatched:authenticated.identityMatched??null,profileIdMatched:profileEvidence,route:diagnosticRoute(page.url())}));
      // Fallback: inspectLogin can stay 'unknown' on a slow profile page
      // even though the session cookie proves this account is logged in.
      // The profile URL itself matching the account ID, plus a usable
      // avatar image below, is enough evidence to proceed.
      const loginByCookie = authenticated.state !== 'authenticated' && (await identityCookieId(context)) === fbid;
      if (authenticated.state !== 'authenticated' && !loginByCookie) throw new UserActionError('无法确认账号登录状态，头像未更新。状态：'+authenticated.state+'；'+(authenticated.message||'')+'。若已登录仍失败，可在账号管理里编辑该账号并粘贴 Google 图片链接作为头像。');
      if (loginByCookie) logger?.info('本人主页头像诊断（登录状态由 Cookie 确认）',JSON.stringify({taskId:task.id,accountId:id}));
      // Only the authorized account's profile page, not arbitrary private profiles.
      const profile = profileKey(page.url());
      const evidence = await page.evaluate(() => ({canonical:document.querySelector('link[rel="canonical"]')?.href || document.querySelector('meta[property="og:url"]')?.content || '',url:document.querySelector('meta[property="og:image"]')?.content || document.querySelector('meta[name="twitter:image"]')?.content || ''}));
      const canonical = profileKey(evidence.canonical);
      const expected = {id:fbid,url:'https://www.facebook.com/profile.php?id='+fbid};
      if (!profile || !(profileMatches(page.url(),expected) || (canonical && profileMatches(evidence.canonical,expected)))) throw new UserActionError('未能确认本人主页 ID，保留旧头像。');
      let avatarUrl = evidence.url && evidence.url.startsWith('https://') ? evidence.url : '';
      if (!avatarUrl) {
        // og:image / twitter:image can come back empty on a profile page
        // even when the avatar is visibly rendered (the 21:09 failures).
        // Fall back to the rendered profile picture: a square fbcdn image
        // whose alt names the profile, else the first square fbcdn image
        // in the header area.
        try {
          const found = await page.evaluate((name) => {
            const lower = String(name || '').toLowerCase();
            const imgs = [...document.querySelectorAll('img')];
            const square = img => {
              const src = img.currentSrc || img.src || '';
              if (!src.startsWith('https://') || !src.includes('fbcdn.net')) return '';
              const w = img.naturalWidth || 0, h = img.naturalHeight || 0;
              if (!w || !h) return '';
              const ratio = w / h;
              if (ratio < 0.8 || ratio > 1.25 || w < 100 || w > 500) return '';
              return src;
            };
            for (const img of imgs) {
              const src = square(img);
              if (!src) continue;
              const alt = (img.alt || '').toLowerCase();
              if (alt.includes('profile picture') || alt.includes('profile photo') || (lower && alt.includes(lower))) return src;
            }
            for (const img of imgs) { const src = square(img); if (src) return src; }
            return '';
          }, a.name);
          // The page may answer with something else entirely; only a
          // real HTTPS string counts as an avatar URL.
          if (typeof found === 'string' && found.startsWith('https://')) avatarUrl = found;
          if (avatarUrl) logger?.info('本人主页头像诊断（页面图片兜底）', JSON.stringify({taskId: task.id, accountId: id}));
        } catch {}
      }
      if (!avatarUrl) throw new UserActionError('本人主页未返回可用头像。');
      await media.cacheAvatarImage('accounts', id, avatarUrl);
      const scheduled = scheduleDelayedAutoClose(id, {reason: 'avatar-captured', taskId: task.id});
      change(task,{status:'succeeded',completed:1,message:'已读取本人主页头像并缓存'+(scheduled?`（浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭）`:''),results:[{id,status:'succeeded'}]});
    } finally { unregisterPage(page); if (typeof page.close === 'function') await page.close().catch(()=>{}); }
  }

  // Task 8 (V8.1.4) / 任务 2 (V8.1.5) / V8.1.6 任务 4: close the posting
  // browser after a successful publish — and only then. The gate is
  // decideAutoCloseBrowser above. The queue slot is released by the
  // pump's single finally exit, not here, so closing can never leak or
  // double-free a slot; the pump re-pumps immediately after release,
  // so the next due job starts at once.
  // Closing must never fail the already-successful publish, but a close
  // failure is now recorded with task/job/account and source location
  // (V8.1.4 只写了一条无上下文的 logger.error, 导致用户日志里看不到
  // 失败原因)。
  // V8.1.6 正确流程: 执行 -> 确认结果 -> 保存链接 -> 写库 ->
  // 更新任务状态 -> 关闭任务独占浏览器 -> 释放并发资源 -> 执行下一条。
  // 关的顺序是先关 context 再关 browser: 持久化 context 关掉时底
  // 层浏览器随之关闭; browser 上没有其他 context 时才算关完, 关完
  // 后立即核对 contexts 里的残留 (只读核对, 不杀用户其他程序的
  // 浏览器)。保留窗口时 (待核查 / 多标签页 / 他人草稿), 浏览器已
  // 从独占队列释放, 窗口只作为待核查窗口登记在任务上
  // (task.reviewWindow + reviewWindows), 由 closeReviewWindow 关闭。
  // V8.1.7: 按归属关闭本任务的标签页, 再按决策决定关不关浏览器。
  // closePages 里是本任务登记的 page 对象 (fake/stub 也可能没有
  // close 方法, 没有就只注销登记)。每页关闭成功/失败都记日志,
  // 失败不影响其他页与已成功的发布; 关闭后立即注销登记, 不留悬空引用。
  async function closeTaskPages(pages, {task = null, accountId = '', phase = 'close-task-pages'} = {}) {
    const closed = [], failed = [];
    for (const page of pages || []) {
      const url = pageUrlOf(page);
      try {
        if (typeof page?.close === 'function') await page.close();
        closed.push(url);
      } catch (error) {
        failed.push({url, error: String(error?.message || error).slice(0, 300)});
      } finally { unregisterPage(page); }
    }
    if (closed.length || failed.length) logger?.info('关闭任务独占标签页', JSON.stringify({taskId: task?.id || null, jobId: task?.jobId || null, accountId, phase, closed, failed, sourceFile: 'src/main/browser.cjs', sourceFunction: 'closeTaskPages'}));
    return {closed, failed};
  }
  // 关掉本任务页后, 若 context 里只剩 about:blank 空白页 (持久化
  // context 启动时自带的), 顺手关掉, 不留无用标签页。有其他有意义
  // 页面时不动。
  async function closeBlankPagesIfOnlyBlanks(context, {task = null, accountId = '', phase = 'close-blank-pages'} = {}) {
    let pages;
    try { pages = context.pages(); } catch { return {closed: [], skipped: true}; }
    const meaningful = meaningfulPagesOf(context);
    if (meaningful === null || meaningful.length) return {closed: [], skipped: true};
    const closed = [];
    for (const page of pages) {
      if (isPageClosed(page)) { unregisterPage(page); continue; }
      try { if (typeof page?.close === 'function') await page.close(); closed.push(pageUrlOf(page) || 'about:blank'); } catch {}
      finally { unregisterPage(page); }
    }
    if (closed.length) logger?.info('关闭残留空白标签页', JSON.stringify({taskId: task?.id || null, jobId: task?.jobId || null, accountId, phase, closed, sourceFile: 'src/main/browser.cjs', sourceFunction: 'closeBlankPagesIfOnlyBlanks'}));
    return {closed, skipped: false};
  }
  // 关一个 context 及其底层浏览器 (持久化 context 关掉时底层浏览
  // 器通常随之关闭; 若 browser 句柄还在且仍连接, 再显式关一次)。
  // 只关本账号的 context, 不碰其他账号与用户自己的浏览器。返回
  // browserClosed: true/false/null (无浏览器句柄, 如测试 stub)。
  async function closeContextAndBrowser(context, {task = null, accountId = '', phase = 'close-context'} = {}) {
    let browser = null;
    try { browser = typeof context.browser === 'function' ? context.browser() : null; } catch {}
    await context.close();
    if (!browser || typeof browser.close !== 'function') return {browserClosed: null, residual: false};
    let residual = false, browserClosed = false;
    try {
      if (browser.isConnected?.() !== false) { await browser.close(); browserClosed = true; }
      else browserClosed = true; // context.close() 已连带关掉底层浏览器
      if (browser.isConnected?.() === true) residual = true;
    } catch (error) {
      residual = true;
      logger?.warn('浏览器进程关闭后仍连接', JSON.stringify({taskId: task?.id || null, jobId: task?.jobId || null, accountId, phase, error: String(error?.message || error).slice(0, 300), sourceFile: 'src/main/browser.cjs', sourceFunction: 'closeContextAndBrowser'}));
    }
    if (residual) closeResiduals.push(`账号 ${accountId} 的浏览器关闭后进程仍连接 (任务 ${task?.id || ''})`);
    return {browserClosed, residual};
  }
  // 执行一条关闭决策: 先关本任务自己的标签页, 再按 decision.close
  // 决定关不关浏览器。浏览器关闭失败只记结构化诊断 (任务号、阶
  // 段、源码位置、原始异常堆栈), 不改任务结果。
  async function applyCloseDecision(task, accountId, context, decision, {phase = 'auto-close-browser', overrides = {}, failureEvent = '发布后关闭浏览器失败'} = {}) {
    const pagesResult = await closeTaskPages(decision.closePages || [], {task, accountId, phase});
    await closeBlankPagesIfOnlyBlanks(context, {task, accountId, phase});
    if (!decision.close) {
      // V8.1.10: 浏览器资源释放结果 (保留也是结果, 见
      // buildPublishDetailLog 的 browserReleaseResult)。
      if (task.autoCloseDecision) task.autoCloseDecision.browserReleaseResult = 'kept:' + String(decision.reason || 'unknown');
      logger?.info('发布后保留浏览器', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId, reason: decision.reason, keepReason: decision.keepReason, browserReleaseResult: 'kept:' + String(decision.reason || 'unknown'), closedOwnPages: pagesResult.closed, sourceFile: 'src/main/browser.cjs', sourceFunction: 'applyCloseDecision'}));
      task.autoClosedBrowser = false;
      return false;
    }
    try {
      activePages.delete(accountId);
      generations.set(accountId, (generations.get(accountId) || 0) + 1);
      // V8.1.52: 含视频页面关浏览器偶尔超过 10 秒，放宽至 20 秒并在后台收尾后自动清理句柄，不卡队列。
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('关闭浏览器超时 (20 秒)。')), 20000); timer.unref?.(); });
      let browserResult = {browserClosed: null, residual: false};
      const closeStep = overrides.closeContext ? (async () => { await overrides.closeContext(); return {browserClosed: null, residual: false}; })() : closeContextAndBrowser(context, {task, accountId, phase});
      closeStep.then(() => {
        if (contexts.get(accountId) === context) {
          contexts.delete(accountId);
          contextHeadless.delete(accountId);
          accountSessionState.delete(accountId);
          purgeRegistryForAccount(accountId);
        }
      }).catch(() => {});
      try {
        browserResult = await Promise.race([closeStep, timeout]);
      } finally { clearTimeout(timer); }
      contexts.delete(accountId);
      contextHeadless.delete(accountId);
      accountSessionState.delete(accountId);
      purgeRegistryForAccount(accountId);
      // V8.1.6: 关闭后核对残留 —— context 关了但 map 里还在, 或
      // contexts 数量未归零, 记 warn 并进诊断快照 (只读列进程信息,
      // 不杀用户其他程序的浏览器)。
      if (contexts.has(accountId)) {
        const residual = `账号 ${accountId} 的浏览器关闭后仍在 contexts 里 (任务 ${task.id})`;
        closeResiduals.push(residual);
        logger?.warn('浏览器关闭后残留未释放', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId, residual, contextsAlive: contexts.size, sourceFile: 'src/main/browser.cjs', sourceFunction: 'applyCloseDecision'}));
      }
      task.autoClosedBrowser = true;
      if (task.autoCloseDecision) task.autoCloseDecision.browserReleaseResult = 'closed';
      logger?.info('发布后自动关闭浏览器', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId, closedOwnPages: pagesResult.closed, browserClosed: browserResult.browserClosed, browserResidual: browserResult.residual, browserReleaseResult: 'closed', contextsAlive: contexts.size, sourceFile: 'src/main/browser.cjs', sourceFunction: 'applyCloseDecision'}));
      // 并发名额的唯一释放出口仍是 pump 的 finally (见 pump):
      // 这里只记日志说明释放将由 pump 完成, 绝不在此调
      // queue.release() —— 那会造成双重释放 / 下一任务提前启动。
      logger?.info('浏览器关闭后释放并发名额', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId, releaseBy: 'pump-finally', running: queue.status().running, waiting: queue.status().waiting, sourceFile: 'src/main/browser.cjs', sourceFunction: 'applyCloseDecision'}));
      return true;
    } catch (error) {
      if (isContextClosed(context) && contexts.get(accountId) === context) {
        contexts.delete(accountId);
        contextHeadless.delete(accountId);
        accountSessionState.delete(accountId);
        purgeRegistryForAccount(accountId);
      }
      task.autoClosedBrowser = false;
      if (task.autoCloseDecision) task.autoCloseDecision.browserReleaseResult = 'failed';
      const reason = String(error?.message || error || '关闭浏览器失败').slice(0, 400);
      const live = task.jobId ? state().jobs.find(j => j.id === task.jobId) : null;
      const isCollect = failureEvent === '采集后关闭浏览器失败';
      // V8.1.11: 关闭失败日志里的提交/链接/写库三项必须是真实值,
      // 不能硬编码 true —— 提交前失败的任务也可能走到这里关浏览
      // 器, 硬编码会把它写成“已提交且链接已保存”。
      const submission = resolveSubmissionState({task, job: live});
      const linkSaved = live?.status === 'posted' || Boolean(live?.link);
      const writtenToDb = live?.status === 'posted';
      logDiagnosis(logger, {event: failureEvent, errorId: 'error_' + crypto.randomUUID(), taskId: task.id, jobId: task.jobId || null, phase, status: task.status, reason, accountId, pageId: live?.page || null, groupId: live?.target && live.target !== '@page' ? live.target : null, currentUrl: null, linkType: 'post', browserState: 'post-publish', expected: isCollect ? '采集结束后关闭独占浏览器' : (submission.confirmed ? '发布成功且链接已保存后关闭独占浏览器' : '任务结束（未提交）后关闭独占浏览器'), actual: reason, sourceFile: 'src/main/browser.cjs', sourceLine: null, stack: String(error?.stack || error || '').slice(0, 3500), screenshot: null, submitted: submission.confirmed, submissionState: submission.state, linkSaved, writtenToDb, browserReleaseResult: 'failed', message: (isCollect ? '采集后关闭浏览器失败 (采集结果已保存): ' : (submission.confirmed ? '发布后关闭浏览器失败 (发布本身已成功, 链接已保存): ' : '任务结束关闭浏览器失败 (本次未提交): ')) + reason + '。来源: src/main/browser.cjs applyCloseDecision。'});
      return false;
    }
  }
  function findUpcomingNearJobForPageOrAccount(pageId, accountId, excludeJobId, nowMs) {
    const sNow = state();
    let bestMs = Infinity;
    let bestJobId = '';
    for (const j of sNow.jobs || []) {
      if (!j || j.id === excludeJobId || j.submissionAttemptedAt) continue;
      if (!['armed', 'queued', 'waiting_interval'].includes(j.status)) continue;
      const samePage = pageId && String(j.page || '') === String(pageId);
      const sameAcc = accountId && (String(j.account || '') === String(accountId) || (Array.isArray(j.accounts) && j.accounts.includes(accountId)));
      if (!samePage && !sameAcc) continue;
      const candidates = [Date.parse(j.retryAt || ''), Date.parse(j.delayUntil || ''), Date.parse(j.time || '')].filter(Number.isFinite);
      if (!candidates.length) continue;
      const targetMs = candidates[0];
      const delta = targetMs - nowMs;
      if (delta <= HUMAN_SESSION_UPCOMING_WINDOW_MS && delta < bestMs) {
        bestMs = delta;
        bestJobId = j.id;
      }
    }
    return bestJobId
      ? {hasUpcomingSoon: true, nextJobInMs: Math.max(0, bestMs), nextJobId: bestJobId}
      : {hasUpcomingSoon: false, nextJobInMs: null, nextJobId: ''};
  }

  async function maybeAutoClosePostBrowser(task, overrides = {}) {
    // V8.1.5: 按实际发帖的账号找 context。首选账号失败、备用账号接手
    // 发帖时, task.accountId 仍是首选账号; 按它找会关错窗口
    // (或找不到 context 而静默返回)。postingAccountId 由 preparePost
    // 在定下发帖账号时写下; recheck/recover 沿用 job.account。
    const accountId = task.postingAccountId || task.accountId;
    const snapshot = queue.status();
    const context = contexts.get(accountId);
    // context 已不存在 / 已关闭: 没有可关的浏览器, 不记保留日志。
    if (!context || isContextClosed(context)) {
      if (context) { contexts.delete(accountId); accountSessionState.delete(accountId); purgeRegistryForAccount(accountId); }
      task.autoClosedBrowser = false;
      task.autoCloseDecision = {close: false, reason: 'no-context', closePages: [], keepReason: '账号浏览器已不存在。', browserReleaseResult: 'no-context'};
      return false;
    }
    const classification = classifyContextPages(context, task);
    const meaningful = meaningfulPagesOf(context);
    // V8.1.11 (P0-4): 待核查任务不再永久占浏览器 —— 保存诊断信息
    // (候选链接与核查记录已在发布/核查流程里写好) 后按新设置
    // closeBrowserAfterDiagnosis (设置键 autoCloseBrowserAfterDiagnostics,
    // 默认开) 关闭; 提交前失败的任务
    // 同样按此设置关闭。提交状态取真实状态机, 不再按任务状态猜。
    const liveJobForClose = task.jobId ? state().jobs.find(j => j.id === task.jobId) : null;
    const closeAfterDiagnosis = shouldCloseBrowserAfterDiagnosis(state().settings);
    let decision = decideAutoCloseBrowser({
      settingEnabled: task.forceCloseOnRestriction ? true : state().settings.autoCloseBrowserAfterPost !== false,
      taskType: task.type, taskStatus: task.status, results: task.results, taskId: task.id, accountId,
      runningTasks: snapshot.runningTasks,
      otherDrafts: [...draftPages].filter(([jobId, draft]) => draft.accountId === accountId && jobId !== task.jobId).map(([jobId]) => jobId),
      ownPages: classification?.ownPages || [],
      otherTaskPages: classification?.otherTaskPages || [],
      userPages: classification?.userPages || [],
      reviewPages: classification?.reviewPages || [],
      pageUrls: meaningful === null ? null : meaningful.map(p => pageUrlOf(p)),
      contextExists: true,
      closeFailedPreSubmit: closeAfterDiagnosis || !!task.forceCloseOnRestriction,
      closeNeedsReviewAfterDiagnosis: closeAfterDiagnosis || !!task.forceCloseOnRestriction,
      submitted: resolveSubmissionState({task, job: liveJobForClose}).confirmed,
    });

    // V8.1.34: 真人化会话保活 & 单号随机 2–5 帖（常见 3–4 帖）自然轮换。
    // 仅在发布成功、未触发受限强关、且存在即将到来的同专页/同账号排帖时生效；
    // 单条独立排帖或批次最后一条仍按原策略干净关闭，绝不残留僵尸浏览器。
    if (decision.close && task.type === 'publish' && task.status === 'succeeded' && !task.forceCloseOnRestriction) {
      const sNow = state();
      const humanEnabled = sNow.settings?.humanLikeSession !== false;
      const pageId = liveJobForClose?.page || '';
      const sessionInfo = accountSessionState.get(accountId) || {postsInSession: 1, targetBurst: pickHumanSessionBurstTarget(rng), pageId};
      const upcoming = findUpcomingNearJobForPageOrAccount(pageId, accountId, task.jobId, clock());
      const otherHealthy = pageId ? rankHealthyAccountsForPage(pageId, sNow, {excludeAccountIds: [accountId]}) : [];
      const humanDecision = decideHumanSessionKeepAlive({
        humanLikeSession: humanEnabled,
        postsInSession: sessionInfo.postsInSession,
        targetBurst: sessionInfo.targetBurst,
        hasUpcomingSoon: upcoming.hasUpcomingSoon,
        nextJobInMs: upcoming.nextJobInMs,
        hasOtherHealthyAccounts: otherHealthy.length > 0,
        rng,
      });

      // 真人发完帖偶尔顺手小停留/轻滚一下再决定去留（仅真实浏览器、非测试桩）
      if (humanEnabled && !launchContext && operationPace(sNow.settings?.operationPaceMs) > 0 && classification?.ownPages?.[0] && !isPageClosed(classification.ownPages[0])) {
        try {
          const p = classification.ownPages[0];
          const lingerMood = typeof rng === 'function' ? rng() : Math.random();
          if (lingerMood < 0.45) {
            await p.mouse?.wheel?.(0, Math.round(180 + (typeof rng === 'function' ? rng() : Math.random()) * 260)).catch(() => {});
            await sleep(Math.round(1200 + (typeof rng === 'function' ? rng() : Math.random()) * 2200));
          } else if (lingerMood < 0.72) {
            await sleep(Math.round(800 + (typeof rng === 'function' ? rng() : Math.random()) * 1600));
          }
        } catch {}
      }

      if (humanDecision.keepOpen) {
        // 保留 1 个干净标签页，关掉多余标签页，并偶尔顺手切回首页等待下一条排帖
        const livePages = (classification?.ownPages || []).filter(p => !isPageClosed(p));
        const extraOwnPages = livePages.length > 1 ? livePages.slice(1) : [];
        const keepMainPage = livePages[0] || null;
        if (keepMainPage && !launchContext && (typeof rng === 'function' ? rng() : Math.random()) < 0.45) {
          try { await keepMainPage.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 20000}); } catch {}
        }
        const nextMin = Math.max(1, Math.round((upcoming.nextJobInMs || 0) / 60000));
        decision = {
          close: false,
          reason: 'human-session-keepalive',
          closePages: extraOwnPages,
          keepReason: `真人化会话保活：同专页约 ${nextMin} 分钟内还有下一条排帖，当前账号本轮已发 ${humanDecision.postsInSession}/${humanDecision.targetBurst} 帖，保持浏览器开启续发，避免反复开关。`,
        };
        // 兜底空闲自动关闭（18–28 分钟随机）：防止用户后续临时暂停/取消全部剩余排帖导致窗口一直空开
        scheduleDelayedAutoClose(accountId, {
          reason: 'human-session-idle-safety',
          taskId: task.id,
          minMs: 18 * 60 * 1000,
          maxMs: 28 * 60 * 1000,
        });
        logger?.info('真人化会话保活：保留浏览器等待下一条排帖', JSON.stringify({
          taskId: task.id, jobId: task.jobId, accountId, pageId,
          postsInSession: humanDecision.postsInSession, targetBurst: humanDecision.targetBurst,
          nextJobId: upcoming.nextJobId, nextJobInMs: upcoming.nextJobInMs,
          sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeAutoClosePostBrowser',
        }));
      } else if (humanDecision.rotateAccount && pageId) {
        pageRotatedAccounts.set(pageId, {accountId, rotatedAt: clock(), remainingTurns: 2});
        accountSessionState.delete(accountId);
        logger?.info('真人化账号轮换：本轮连发已达随机上限，关闭浏览器并轮换其他健康账号', JSON.stringify({
          taskId: task.id, jobId: task.jobId, accountId, pageId,
          reason: humanDecision.reason, postsInSession: humanDecision.postsInSession, targetBurst: humanDecision.targetBurst,
          nextCandidates: otherHealthy.map(x => x.id),
          sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeAutoClosePostBrowser',
        }));
      } else if (humanDecision.reason === 'spontaneous-close') {
        accountSessionState.delete(accountId);
        logger?.info('真人化随机收手：主动关闭当前浏览器以打破固定发帖节奏', JSON.stringify({
          taskId: task.id, jobId: task.jobId, accountId, pageId,
          postsInSession: humanDecision.postsInSession, targetBurst: humanDecision.targetBurst,
          sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeAutoClosePostBrowser',
        }));
      }
    }
    // 任务上只存可克隆的决策摘要 (URL, 不是 page 对象): waitForTask /
    // listTasks 会 structuredClone 任务, page 对象含函数、克隆会炸。
    // V8.1.10: browserReleaseResult 在这里先记 provisional 值
    // (决定关 -> 'closing', 保留 -> 'kept:<原因>'), applyCloseDecision
    // 跑完后改写为最终值 ('closed' / 'failed' / 'kept:<原因>')。
    task.autoCloseDecision = {close: decision.close, reason: decision.reason, closePages: (decision.closePages || []).map(pageUrlOf), keepReason: decision.keepReason, browserReleaseResult: decision.close ? 'closing' : 'kept:' + String(decision.reason || 'unknown')};
    // 未走到关门判断的早退 (非发布任务 / 未成功 / 无链接) 不记日志,
    // 与 V8.1.4 一致, 避免每次准备草稿都刷一条保留记录。
    if (!decision.close) {
      if (!['not-publish-task', 'not-succeeded', 'no-saved-link', 'failed'].includes(decision.reason)) logger?.info('发布后保留浏览器', JSON.stringify({taskId: task.id, jobId: task.jobId, accountId, reason: decision.reason, keepReason: decision.keepReason, browserReleaseResult: 'kept:' + String(decision.reason || 'unknown'), sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeAutoClosePostBrowser'}));
      task.autoClosedBrowser = false;
      // V8.1.6: 保留窗口 = 待核查窗口: 浏览器已从独占队列释放
      // (队列名额由 pump 的 finally 释放, 不在这里占着), 窗口只
      // 单独登记, 不永久堵队列。
      if (['other-draft', 'other-task-pages', 'user-pages', 'needs-review', 'other-running-task'].includes(decision.reason) || task.status === 'needs_user') {
        const kept = classification?.reviewPages?.[0] || classification?.otherTaskPages?.[0] || classification?.userPages?.[0] || classification?.ownPages?.[0];
        registerReviewWindow(task.jobId, {accountId, url: kept ? pageUrlOf(kept) : ''});
        // 待核查时本任务页被保留 (closePages 为空), 改登记为
        // review, 避免它被当成过期登记误判; 其他原因保留时本任务
        // 页下面会直接关掉, 不改登记。
        if (!decision.closePages?.length && classification?.ownPages?.length) markPagesAsReview(classification.ownPages, task.jobId);
      }
      // 即使不关浏览器, 本任务自己的标签页也要关 (绝不能因为多
      // 标签页就永久跳过关闭); 只有待核查时才保留本任务页
      // (此时 closePages 为空)。
      if (decision.closePages?.length) await closeTaskPages(decision.closePages, {task, accountId, phase: 'auto-close-browser'});
      return false;
    }
    return applyCloseDecision(task, accountId, context, decision, {phase: 'auto-close-browser', overrides, failureEvent: '发布后关闭浏览器失败'});
  }
  // V8.1.7: 数据采集任务全部结束后, 也关它独占的浏览器 (只有关闭
  // 条件满足时: 该账号没有待核查草稿、没有其他正在运行的同账号任
  // 务、context 里没有其他任务/用户/待核查的标签页)。V8.1.12 B 路:
  // 采集只走账号浏览器, 浏览器一定开过; 没开过时什么都不做。浏览器
  // 保留时仍关掉本任务自己的采集页, 并登记待核查窗口。关闭失败只记
  // 日志, 不改已完成的采集结果。
  async function maybeCloseCollectBrowser(task) {
    const accountId = task.collectBrowserAccountId || task.accountId;
    if (!accountId) return false;
    const context = contexts.get(accountId);
    if (!context || isContextClosed(context)) {
      if (context) { contexts.delete(accountId); purgeRegistryForAccount(accountId); }
      return false;
    }
    const classification = classifyContextPages(context, task);
    if (!classification) { registerReviewWindow(task.jobId || task.id, {accountId, url: ''}); return false; }
    let decision;
    if (hasDraft(accountId)) decision = {close: false, reason: 'needs-review', closePages: [...classification.ownPages], keepReason: '同账号有待核查草稿，保留浏览器；仅关闭本任务自己的标签页。'};
    else if (queue.status().runningTasks.some(t => t.taskId !== task.id && (t.accountIds || []).includes(accountId))) decision = {close: false, reason: 'other-running-task', closePages: [...classification.ownPages], keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭本任务自己的标签页。'};
    else decision = decideClosePages(classification);
    if (!decision.close) {
      if (decision.closePages.length) await closeTaskPages(decision.closePages, {task, accountId, phase: 'auto-close-collect-browser'});
      const kept = classification.reviewPages[0] || classification.otherTaskPages[0] || classification.userPages[0];
      registerReviewWindow(task.jobId || task.id, {accountId, url: kept ? pageUrlOf(kept) : ''});
      logger?.info('采集后保留浏览器', JSON.stringify({taskId: task.id, accountId, reason: decision.reason, keepReason: decision.keepReason, sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeCloseCollectBrowser'}));
      return false;
    }
    const ok = await applyCloseDecision(task, accountId, context, decision, {phase: 'auto-close-collect-browser', failureEvent: '采集后关闭浏览器失败'});
    if (ok) logger?.info('采集完成后关闭浏览器', JSON.stringify({taskId: task.id, accountId}));
    return ok;
  }

  // V8.1.72: 建专页任务结束后的专用自动关闭浏览器逻辑（之前误调 maybeAutoClosePostBrowser，因 taskType 不是 publish 直接跳过导致建完专页浏览器永远不关）。
  async function maybeCloseCreatePageBrowser(task) {
    const accountId = task.accountId;
    if (!accountId) return false;
    const context = contexts.get(accountId);
    if (!context || isContextClosed(context)) {
      if (context) { contexts.delete(accountId); accountSessionState.delete(accountId); purgeRegistryForAccount(accountId); }
      task.autoClosedBrowser = false;
      task.autoCloseDecision = {close: false, reason: 'no-context', closePages: [], keepReason: '账号浏览器已不存在。', browserReleaseResult: 'no-context'};
      return false;
    }
    const classification = classifyContextPages(context, task);
    if (!classification) return false;
    let decision;
    if (hasDraft(accountId)) decision = {close: false, reason: 'needs-review', closePages: [...classification.ownPages], keepReason: '同账号有待核查草稿，保留浏览器；仅关闭建专页标签页。'};
    else if (queue.status().runningTasks.some(t => t.taskId !== task.id && (t.accountIds || []).includes(accountId))) decision = {close: false, reason: 'other-running-task', closePages: [...classification.ownPages], keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭建专页标签页。'};
    else decision = decideClosePages(classification);
    task.autoCloseDecision = {close: decision.close, reason: decision.reason, closePages: (decision.closePages || []).map(pageUrlOf), keepReason: decision.keepReason, browserReleaseResult: decision.close ? 'closing' : 'kept:' + String(decision.reason || 'unknown')};
    if (!decision.close) {
      if (decision.closePages.length) await closeTaskPages(decision.closePages, {task, accountId, phase: 'auto-close-create-page-browser'});
      task.autoClosedBrowser = false;
      logger?.info('建专页后保留浏览器', JSON.stringify({taskId: task.id, accountId, reason: decision.reason, keepReason: decision.keepReason, sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeCloseCreatePageBrowser'}));
      return false;
    }
    const ok = await applyCloseDecision(task, accountId, context, decision, {phase: 'auto-close-create-page-browser', failureEvent: '建专页后关闭浏览器失败'});
    if (ok) logger?.info('建专页完成后自动关闭浏览器', JSON.stringify({taskId: task.id, accountId}));
    return ok;
  }

  // V8.1.73: 改帖任务结束后的专用自动关闭浏览器逻辑（同账号有草稿/其他任务/非FB用户页时只关本任务标签页）。
  async function maybeClosePostEditBrowser(task) {
    const accountId = task.accountId;
    if (!accountId) return false;
    const context = contexts.get(accountId);
    if (!context || isContextClosed(context)) {
      if (context) { contexts.delete(accountId); accountSessionState.delete(accountId); purgeRegistryForAccount(accountId); }
      task.autoClosedBrowser = false;
      task.autoCloseDecision = {close: false, reason: 'no-context', closePages: [], keepReason: '账号浏览器已不存在。', browserReleaseResult: 'no-context'};
      return false;
    }
    const classification = classifyContextPages(context, task);
    if (!classification) return false;
    let decision;
    if (hasDraft(accountId)) decision = {close: false, reason: 'needs-review', closePages: [...classification.ownPages], keepReason: '同账号有待核查草稿，保留浏览器；仅关闭改帖标签页。'};
    else if (queue.status().runningTasks.some(t => t.taskId !== task.id && (t.accountIds || []).includes(accountId))) decision = {close: false, reason: 'other-running-task', closePages: [...classification.ownPages], keepReason: '同账号还有其他正在运行的任务，保留浏览器；仅关闭改帖标签页。'};
    else decision = decideClosePages(classification);
    task.autoCloseDecision = {close: decision.close, reason: decision.reason, closePages: (decision.closePages || []).map(pageUrlOf), keepReason: decision.keepReason, browserReleaseResult: decision.close ? 'closing' : 'kept:' + String(decision.reason || 'unknown')};
    if (!decision.close) {
      if (decision.closePages.length) await closeTaskPages(decision.closePages, {task, accountId, phase: 'auto-close-edit-post-browser'});
      task.autoClosedBrowser = false;
      logger?.info('改帖后保留浏览器', JSON.stringify({taskId: task.id, accountId, editId: task.editId, reason: decision.reason, keepReason: decision.keepReason, sourceFile: 'src/main/browser.cjs', sourceFunction: 'maybeClosePostEditBrowser'}));
      return false;
    }
    const ok = await applyCloseDecision(task, accountId, context, decision, {phase: 'auto-close-edit-post-browser', failureEvent: '改帖后关闭浏览器失败'});
    if (ok) logger?.info('改帖完成后自动关闭浏览器', JSON.stringify({taskId: task.id, accountId, editId: task.editId}));
    return ok;
  }

  // V8.1.79 / V8.1.91 / V8.1.94: 兜底从当前 Reels/视频可见主视图 DOM 提取播放/观看量（严格剔除 < minViews 的推荐/小图标数字）
  async function readReelViewsFromDom(page, { minViews = 0 } = {}) {
    if (!page || typeof page.evaluate !== 'function') return null;
    try {
      const labels = await page.evaluate(() => {
        /*READ_REEL_VIEWS_DOM*/
        const out = [];
        const vh = window.innerHeight || 900;
        const vw = window.innerWidth || 1400;
        const nodes = [...document.querySelectorAll('span, div, a, [aria-label]')];
        for (let i = 0; i < nodes.length && out.length < 40; i++) {
          const el = nodes[i];
          if (el.closest?.('[role="banner"], [role="navigation"], [role="complementary"]')) continue;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (r && (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw)) continue;
          const aria = String(el.getAttribute?.('aria-label') || '').trim();
          if (aria && aria.length <= 56 && /(?:views?|plays?|播放|观看|觀看|浏览量|瀏覽量|次播放|次观看|просмотр|pregled|reproduccion|vues|aufrufe|visualiza|lượt xem|回視聴|조회)/i.test(aria)) out.push(aria);
          if (el.childElementCount === 0) {
            const txt = String(el.textContent || '').trim();
            if (txt && txt.length <= 42 && /(?:views?|plays?|播放|观看|觀看|浏览量|瀏覽量|次播放|次观看|просмотр|pregled|reproduccion|vues|aufrufe|visualiza|lượt xem|回視聴|조회)/i.test(txt)) out.push(txt);
          }
        }
        return out;
      }).catch(() => []);
      if (!Array.isArray(labels) || !labels.length) return null;
      const floor = Math.max(0, Number(minViews) || 0);
      const valid = [];
      for (const lbl of labels) {
        const m = extractMetrics([lbl]);
        if (m.views != null && m.views >= floor) valid.push(m.views);
      }
      if (valid.length) return Math.max(...valid);
      const all = extractMetrics(labels);
      return (all.views != null && all.views >= floor) ? all.views : null;
    } catch {
      return null;
    }
  }

  // V8.1.73 / V8.1.77 / V8.1.91 / V8.1.94: 改帖前现场读取当前帖文页的观看量/点赞/评论/分享快照（严格核对 URL、帖文 ID 及 views >= likes 物理底线）。
  async function readPostMetricsOnCurrentPage(page, link) {
    const curUrl = pageUrlOf(page);
    if (!samePost(link, curUrl)) return null;
    let metrics = null;
    try {
      const scan = await page.evaluate(articleScan);
      const selection = chooseArticle(link, curUrl, scan);
      metrics = extractMetrics(selection.article.labels);
    } catch {}
    if (!metrics || ['likes', 'comments', 'shares', 'views'].some(k => metrics[k] == null)) {
      try {
        const html = await page.content();
        const extra = extractPartialMetrics(html, link);
        const htmlTrusted = extra.matchedId === true || (extra.unambiguous === true && !extra.conflictingId);
        if (htmlTrusted) {
          const base = metrics || {likes: null, comments: null, shares: null, views: null};
          for (const k of ['likes', 'comments', 'shares', 'views']) if (base[k] == null && extra[k] != null) base[k] = extra[k];
          metrics = base;
        }
      } catch {}
    }
    if (metrics && metrics.views != null) {
      metrics.views = sanitizePlausibleViews(metrics.views, {likes: metrics.likes, shares: metrics.shares});
    }
    if (metrics && metrics.views == null && /\/(?:reels?|videos?)\//i.test(String(link || '') + ' ' + curUrl)) {
      const domViews = sanitizePlausibleViews(await readReelViewsFromDom(page, {minViews: metrics.likes || 0}), {likes: metrics.likes, shares: metrics.shares});
      if (domViews != null) metrics.views = domViews;
    }
    if (!metrics) return null;
    const snap = normalizeMetricsSnapshot({likes: metrics.likes, comments: metrics.comments, shares: metrics.shares, views: metrics.views, capturedAt: stamp(), source: '改帖前现场采集'});
    return (snap.likes != null || snap.comments != null || snap.shares != null || snap.views != null) ? snap : null;
  }

  // ---- V8.1.30: 个人号养号中心浏览器执行引擎（浏览养号 + 个人身份发帖） ----
  function updateNurtureStat(accountId, delta = {}) {
    if (!accountId) return;
    try {
      store.update('更新个人号养号统计', s => {
        s.nurture = normalizeNurtureState(s.nurture, {accountIds: (s.accounts || []).map(x => x.id), groupIds: (s.groups || []).map(x => x.id)});
        const cur = s.nurture.accountStats[accountId] || {sessions: 0, totalMinutes: 0, postsPublished: 0, groupsVisited: 0, likesGiven: 0, lastNurturedAt: '', lastPostedAt: '', lastStatus: ''};
        cur.sessions += Math.max(0, Math.trunc(Number(delta.sessions) || 0));
        cur.totalMinutes += Math.max(0, Math.trunc(Number(delta.totalMinutes) || 0));
        cur.postsPublished += Math.max(0, Math.trunc(Number(delta.postsPublished) || 0));
        cur.groupsVisited += Math.max(0, Math.trunc(Number(delta.groupsVisited) || 0));
        cur.likesGiven += Math.max(0, Math.trunc(Number(delta.likesGiven) || 0));
        if (delta.lastNurturedAt) cur.lastNurturedAt = String(delta.lastNurturedAt);
        if (delta.lastPostedAt) cur.lastPostedAt = String(delta.lastPostedAt);
        if (delta.lastStatus !== undefined) cur.lastStatus = String(delta.lastStatus).slice(0, 120);
        s.nurture.accountStats[accountId] = cur;
      });
    } catch {}
  }

  function updateNurtureJobRow(jobId, patch = {}) {
    if (!jobId) return;
    try {
      store.update('更新养号排帖状态', s => {
        s.nurture = normalizeNurtureState(s.nurture, {accountIds: (s.accounts || []).map(x => x.id), groupIds: (s.groups || []).map(x => x.id)});
        const row = s.nurture.jobs.find(j => j.id === jobId);
        if (row) Object.assign(row, patch);
      });
    } catch {}
  }

  async function ensureActivePersonalIdentity(page, context, a, task) {
    // 0. 保证当前标签页位于官方 Facebook 页面（避免 about:blank 或重定向导致 ensureOfficial 报错）
    if (!officialFacebookURL(pageUrlOf(page), true)) {
      await step(task, page, '正在打开 Facebook 首页以核对个人账号身份…');
      await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
      await sleep(1200);
      checkCanceled(task);
    }
    if (!officialFacebookURL(pageUrlOf(page), true)) {
      throw new UserActionError('浏览器未能停留在 Facebook 官方页面（当前地址：' + String(pageUrlOf(page) || '空白页').slice(0, 80) + '），请先在账号窗口检查登录或人机验证。');
    }

    const isPersonalNow = async () => {
      const c = String(await personalIdentityId(context).catch(() => '') || '').trim();
      const i = String(await identityCookieId(context).catch(() => '') || '').trim();
      return {ok: !i || (Boolean(c) && i === c), cUser: c, iUser: i};
    };

    const initial = await isPersonalNow();
    if (initial.ok) {
      saveIdentity(a.id, {type: 'personal', id: initial.cUser || a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''});
      return {verified: true, method: 'already-personal-cookie'};
    }

    // 第 1 级：升级版 DOM 身份菜单切回（支持 aria-label="切换到 <名称>"、查看所有主页、个人名缓存）
    await step(task, page, '当前为专页身份，正在自动切回个人账号身份…');
    let switched = {verified: false, method: 'personal-option-not-found'};
    try {
      switched = await ensurePersonalIdentity(page, context, a, task);
    } catch (err) {
      if (err instanceof TaskCanceled) throw err;
      logger?.info('个人号菜单切回首次异常', JSON.stringify({taskId: task.id, accountId: a.id, error: safeError(err)}));
    }
    if (switched.verified || (await isPersonalNow()).ok) {
      const cur = await isPersonalNow();
      saveIdentity(a.id, {type: 'personal', id: cur.cUser || a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''});
      return {verified: true, method: switched.method || 'personal-menu-switched'};
    }

    // 第 2 级：直达个人主页 profile.php?id=<c_user>，尝试点击 Facebook 顶部横幅「切换 / 立即切换」按钮
    const cId = initial.cUser || String(a.fbid || '').trim();
    if (/^\d{5,30}$/.test(cId) && !launchContext) {
      try {
        await step(task, page, '尝试从个人主页横幅自动切回个人账号身份…');
        await page.goto(`https://www.facebook.com/profile.php?id=${encodeURIComponent(cId)}`, {waitUntil: 'domcontentloaded', timeout: 30000});
        await sleep(1400);
        checkCanceled(task);
        const btns = page.locator('button,[role="button"]');
        const cnt = Math.min(await btns.count().catch(() => 0), 50);
        for (let idx = 0; idx < cnt; idx++) {
          const btn = btns.nth(idx);
          if (!await btn.isVisible().catch(() => false)) continue;
          const lbl = String(await btn.innerText().catch(() => '') || await btn.getAttribute('aria-label').catch(() => '') || '').trim();
          if (DIRECT_PAGE_SWITCH_RE.test(lbl) || /^(?:切换回个人主页|切回个人账号|switch to profile|switch back)/i.test(lbl)) {
            await click(page, btn, '点击个人主页横幅切回个人身份');
            await sleep(1200);
            await confirmIdentitySwitchDialog(page, task).catch(() => false);
            for (let w = 0; w < 12; w++) {
              if ((await isPersonalNow()).ok) break;
              await sleep(500);
            }
            break;
          }
        }
      } catch (err) {
        if (err instanceof TaskCanceled) throw err;
      }
      if ((await isPersonalNow()).ok) {
        const cur = await isPersonalNow();
        saveIdentity(a.id, {type: 'personal', id: cur.cUser || a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''});
        return {verified: true, method: 'personal-profile-banner-switched'};
      }
    }

    // 第 3 级：AI 视觉双引擎（Gemini / Groq）定位个人账号切回按钮
    if (ai && !launchContext) {
      try {
        await step(task, page, '启动 AI 视觉扫描 Facebook 账号菜单，自动定位个人号切回按钮…');
        await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
        await sleep(1000);
        if (!await isClassicMenuOpen(page)) {
          const menu = await openAccountMenu(page, task);
          if (menu) {
            await clickAccountMenuButton(page, task, menu, '打开身份菜单供 AI 定位个人账号');
            await sleep(1200);
          }
        }
        const aiHit = await locateTargetWithAI(page, ai, {
          purpose: `切回个人账号身份：${a.name || a.id}`,
          goal: `当前 Facebook 右上角账号菜单已打开，当前正处于公共主页/专页身份，需要切回个人账号「${a.name || ''}」（账号 ID ${cId || '未知'}）。请优先找出能直接切回个人账号的圆形切换头像按钮或个人账号行；如果个人账号不在当前菜单中，请先找出「查看所有主页 / See all profiles」按钮。`,
          forbidNote: '退出登录、Log out、设置与隐私、帮助与支持、显示与辅助功能、创建公共主页、广告管理',
          forbidRe: /退出登录|Log\s*out|设置|Settings|帮助|Help|隐私|Privacy|反馈|Feedback|广告|Ads|Meta\s*Business/i,
          logger,
          store,
          jobId: task?.jobId || '',
          accountId: a.id,
          accountName: a.name || '',
        });
        if (aiHit?.ok) {
          await clickCoordinatesVisibly(page, aiHit.cx, aiHit.cy, {settings: state().settings, label: 'AI 视觉点击切回个人身份', sleep, showVisualStep});
          await sleep(1500);
          await confirmIdentitySwitchDialog(page, task).catch(() => false);
          if (!(await isPersonalNow()).ok) {
            // 若第一次点的是“查看所有主页”，再让 AI 点出具体个人账号
            const aiHit2 = await locateTargetWithAI(page, ai, {
              purpose: `在全部主页列表选择个人账号：${a.name || a.id}`,
              goal: `当前打开了 Facebook 全部主页身份列表，请点击个人账号「${a.name || ''}」行切回个人身份（不要点击公共主页/专页、不要点击关闭或搜索框）。`,
              forbidNote: '关闭、取消、创建、退出登录、设置',
              forbidRe: /退出登录|Log\s*out|关闭|Close|取消|Cancel|设置|Settings/i,
              logger,
              store,
              jobId: task?.jobId || '',
              accountId: a.id,
              accountName: a.name || '',
            });
            if (aiHit2?.ok) {
              await clickCoordinatesVisibly(page, aiHit2.cx, aiHit2.cy, {settings: state().settings, label: 'AI 视觉选择个人账号', sleep, showVisualStep});
              await sleep(1800);
              await confirmIdentitySwitchDialog(page, task).catch(() => false);
            }
          }
          for (let w = 0; w < 10; w++) {
            if ((await isPersonalNow()).ok) break;
            await sleep(500);
          }
        }
      } catch (err) {
        if (err instanceof TaskCanceled) throw err;
        logger?.info('AI 切回个人身份跳过', JSON.stringify({taskId: task.id, accountId: a.id, error: safeError(err)}));
      }
      if ((await isPersonalNow()).ok) {
        const cur = await isPersonalNow();
        saveIdentity(a.id, {type: 'personal', id: cur.cUser || a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''});
        return {verified: true, method: 'ai-vision-personal-switched'};
      }
    }

    // 第 4 级：清除专页执行会话 Cookie (i_user) 并重载 Facebook 首页二次核验
    if (typeof context.clearCookies === 'function') {
      try {
        await step(task, page, '正在通过重置专页会话 Cookie 切回个人账号身份…');
        await context.clearCookies({name: 'i_user'});
        await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 30000});
        await sleep(2200);
        checkCanceled(task);
        const afterCookie = await isPersonalNow();
        if (afterCookie.ok) {
          const authAfter = await inspectLogin(page, context, afterCookie.cUser || a.fbid || '');
          if (authAfter.state === 'authenticated') {
            logger?.info('个人号通过清除 i_user Cookie 成功切回', JSON.stringify({taskId: task.id, accountId: a.id, cUser: afterCookie.cUser}));
            saveIdentity(a.id, {type: 'personal', id: afterCookie.cUser || a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''});
            return {verified: true, method: 'cookie-reset-personal-verified'};
          }
        }
      } catch (err) {
        if (err instanceof TaskCanceled) throw err;
        logger?.info('Cookie 重置切回个人身份失败', JSON.stringify({taskId: task.id, accountId: a.id, error: safeError(err)}));
      }
    }

    throw new UserActionError('未能切回个人账号身份（' + identityMethodText(switched.method) + '），已停止本次个人号操作，不会以专页身份执行。');
  }

  async function nurtureBrowseOne(task) {
    const a = account(task.accountId);
    const s = state();
    const nurture = normalizeNurtureState(s.nurture, {accountIds: (s.accounts || []).map(x => x.id), groupIds: (s.groups || []).map(x => x.id)});
    const cfg = {...nurture.settings, ...(task.nurtureOptions || {})};
    // V8.1.32: 启动养号即清除旧的异常残留提示，避免正常养号后界面仍显示过时的“养号异常”。
    updateNurtureStat(a.id, {lastStatus: '正在启动养号…'});
    if (s.settings?.autoLoginOnTask !== false) {
      change(task, {message: `养号前核对登录账号（${a.name || a.id}）`});
      const loginRes = await loginOne(task, a.id);
      if (!loginRes.verified) {
        if (loginRes.restricted) await enterAccountCooldown(a.id, {reason: loginRes.message || '账号受限或封禁', taskId: task.id});
        throw new UserActionError(loginRes.message || '账号尚未验证，请先登录。', loginRes.restricted ? 'account_restricted' : 'needs_user');
      }
    }
    checkCanceled(task);
    const {context, page} = await openAccountPage(a.id, {allowDraft: true, fresh: hasDraft(a.id), taskId: task.id, kind: 'nurture'});
    if (s.settings?.showBrowserWindow !== false) await page.bringToFront().catch(() => {});
    if (!officialFacebookURL(pageUrlOf(page), true)) {
      await page.goto('https://www.facebook.com/', {waitUntil: 'domcontentloaded', timeout: 45000});
      await sleep(1000);
    }
    checkCanceled(task);
    const preNurtureRestrict = await probePageAccountRestriction(page, {task, accountId: a.id, allowAI: false});
    if (preNurtureRestrict.restricted) {
      await enterAccountCooldown(a.id, {reason: preNurtureRestrict.matched, taskId: task.id});
      throw new UserActionError('账号受限已进入冷却期：' + preNurtureRestrict.matched, 'account_restricted');
    }
    if (cfg.personalIdentityOnly !== false) {
      await ensureActivePersonalIdentity(page, context, a, task);
    }
    // 个人身份已核对并进入正常养号浏览，立即更新状态为运行中（彻底清除历史异常文案）
    updateNurtureStat(a.id, {lastStatus: '正在正常养号浏览中…'});
    const poolIds = Array.isArray(task.nurtureOptions?.groupIds) && task.nurtureOptions.groupIds.length
      ? task.nurtureOptions.groupIds
      : (nurture.accountPools?.[a.id] || []);
    const groupUrls = poolIds.map(gid => {
      const g = (s.groups || []).find(x => x.id === gid);
      return g?.url && officialFacebookURL(g.url, true) ? g.url : ('https://www.facebook.com/groups/' + encodeURIComponent(gid) + '/');
    });
    const ignoreWindow = task.nurtureOptions?.source === 'manual' || task.nurtureOptions?.ignoreWindow === true;
    const effectiveAllowLike = cfg.actionMode ? (cfg.actionMode === 'browse_like' || cfg.actionMode === 'browse_like_post') : (cfg.allowLike === true);
    const result = await nurtureAccountBrowse(page, {
      sleep,
      step: msg => step(task, page, msg),
      onProgress: progress => change(task, {nurtureProgress: progress}),
      frequencyMode: cfg.frequencyMode,
      rounds: cfg.rounds,
      durationMinutes: cfg.durationMinutes,
      groupUrls,
      groupsPerRound: cfg.groupsPerRound,
      browseHomeFeed: cfg.browseHomeFeed !== false,
      browseGroupPool: cfg.browseGroupPool !== false,
      openPostsToRead: cfg.openPostsToRead !== false,
      allowLike: effectiveAllowLike,
      minLikeInteractions: cfg.minLikeInteractions,
      rng,
      isCanceled: () => stopped || task.cancelRequested,
      shouldContinue: () => ignoreWindow ? true : isInTimeWindows(clock(), state().nurture?.settings?.scheduleWindows || state().nurture?.settings?.nurtureWindows || [], state().settings?.timezone || 'Europe/Athens', {allowEmptyAsAllTime: true}).active,
    });
    const mins = Math.max(1, Math.round((Number(result.actualMs) || 0) / 60000));
    const summary = `养号完成：${result.roundsCompleted} 轮 · 浏览 ${result.groupsVisited} 个小组 · 阅读 ${result.openedCount} 篇帖文` + (result.likesGiven ? ` · 点赞 ${result.likesGiven} 次` : '');
    updateNurtureStat(a.id, {
      sessions: 1,
      totalMinutes: mins,
      groupsVisited: result.groupsVisited || 0,
      likesGiven: result.likesGiven || 0,
      lastNurturedAt: stamp(),
      lastStatus: result.canceled ? '养号已手动停止' : summary,
    });
    logger?.info('个人号养号完成', JSON.stringify({taskId: task.id, accountId: a.id, ...result, sourceFile: 'src/main/browser.cjs', sourceFunction: 'nurtureBrowseOne'}));
    if (result.canceled) throw new TaskCanceled();
    change(task, {status: 'succeeded', completed: 1, message: summary, results: [result]});
  }

  async function publishNurtureOne(task) {
    const jobId = task.nurtureJobId;
    const s0 = state();
    const nurture0 = normalizeNurtureState(s0.nurture, {accountIds: (s0.accounts || []).map(x => x.id), groupIds: (s0.groups || []).map(x => x.id)});
    const job = nurture0.jobs.find(j => j.id === jobId);
    if (!job) throw new UserActionError('养号排帖任务不存在。', 'failed');
    if (['posted', 'canceled'].includes(job.status) || job.submissionAttemptedAt) {
      throw new UserActionError('该养号排帖已发布、已取消或已提交，不会重复发送。', 'failed');
    }
    const a = account(job.account);
    updateNurtureJobRow(jobId, {status: 'running', error: ''});

    // 解析养号帖文本地素材（如有网盘链接则自动下载缓存）
    const files = [];
    const mediaIds = Array.isArray(job.assetMediaIds) && job.assetMediaIds.length
      ? job.assetMediaIds
      : (job.assetMedia ? [job.assetMedia] : []);
    for (const mid of mediaIds) {
      try { if (mid && media?.pathFor) files.push(await media.pathFor(mid)); } catch {}
    }
    if (!files.length && job.drive && job.post && typeof media?.ensureNurturePost === 'function') {
      await step(task, null, '正在同步养号帖文素材到本地…');
      const synced = await media.ensureNurturePost(job.post);
      const syncedIds = Array.isArray(synced?.mediaIds) && synced.mediaIds.length ? synced.mediaIds : (synced?.mediaId ? [synced.mediaId] : []);
      for (const mid of syncedIds) {
        try { if (mid && media?.pathFor) files.push(await media.pathFor(mid)); } catch {}
      }
      if (syncedIds.length) updateNurtureJobRow(jobId, {assetMedia: syncedIds[0], assetMediaIds: syncedIds, assetThumbMedia: synced?.thumbMedia || '', assetMime: synced?.mediaMime || ''});
    }
    const rawCaption = String(job.caption || '');
    const caption = rawCaption + (job.promo ? (rawCaption.trim() ? '\n' : '') + String(job.promo).trim() : '');
    if (!caption.trim() && !files.length) throw new UserActionError('养号帖文正文与素材均为空，已停止发帖。', 'failed');

    if (s0.settings?.autoLoginOnTask !== false) {
      change(task, {message: `个人号发帖前核对登录账号（${a.name || a.id}）`});
      const loginRes = await loginOne(task, a.id);
      if (!loginRes.verified) {
        if (loginRes.restricted) updateAccount(a.id, {verified: false, status: 'account_restricted', message: loginRes.message || '账号受限或封禁'});
        throw new UserActionError(loginRes.message || '个人账号尚未验证，请先登录。', loginRes.restricted ? 'account_restricted' : 'needs_user');
      }
    }
    checkCanceled(task);
    const {context, page} = await openAccountPage(a.id, {allowDraft: true, fresh: hasDraft(a.id), taskId: task.id, kind: 'nurture-post'});
    if (s0.settings?.showBrowserWindow !== false) await page.bringToFront().catch(() => {});

    const targetGroup = job.target && job.target !== '@profile' ? (s0.groups || []).find(g => g.id === job.target) : null;
    const targetURL = targetGroup
      ? 'https://www.facebook.com/groups/' + encodeURIComponent(targetGroup.id) + '/'
      : 'https://www.facebook.com/';
    if (!officialFacebookURL(targetURL, true)) throw new UserActionError('目标小组或个人主页链接无效。', 'failed');

    await step(task, page, targetGroup ? `个人号发帖：打开小组 ${targetGroup.name || targetGroup.id}` : '个人号发帖：打开个人主页信息流');
    await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000});
    await sleep(1000); checkCanceled(task);

    const auth = await inspectLogin(page, context, a.fbid || '');
    if (auth.state === 'account_restricted') {
      await enterAccountCooldown(a.id, {reason: auth.message || '账号受限或封禁', taskId: task.id});
      throw new UserActionError(auth.message || '该个人账号受限或已封禁。', 'account_restricted');
    }
    if (auth.state !== 'authenticated') throw new UserActionError(auth.message || '个人账号登录状态未确认。');

    // 强制切回个人身份（4 级自动切回，含 AI 视觉定位），绝不用专页身份替个人号养号发帖
    if (nurture0.settings.personalIdentityOnly !== false) {
      await ensureActivePersonalIdentity(page, context, a, task);
      if (!pageUrlOf(page).includes(targetGroup ? '/groups/' : 'facebook.com')) {
        await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000});
        await sleep(800); checkCanceled(task);
      } else if (targetGroup && !pageUrlOf(page).includes(encodeURIComponent(targetGroup.id))) {
        await page.goto(targetURL, {waitUntil: 'domcontentloaded', timeout: 45000});
        await sleep(800); checkCanceled(task);
      }
    }

    // 优先常规打开编辑器，若 Facebook 页面改版则自动借助 AI 视觉定位「发帖/你在想什么」入口
    let composer = null;
    try {
      composer = await getComposer(page, task);
    } catch (openErr) {
      if (openErr instanceof TaskCanceled) throw openErr;
      if (openErr?.code === 'account_restricted') {
        await enterAccountCooldown(a.id, {reason: safeError(openErr), taskId: task.id});
        throw openErr;
      }
      if (ai && !launchContext) {
        await step(task, page, 'AI 视觉辅助：正在定位个人号发帖入口…');
        const aiOpen = await locateTargetWithAI(page, ai, {
          purpose: '个人号定位发帖入口',
          goal: targetGroup
            ? '当前在 Facebook 小组页面，请找出顶部用于创建/发布新帖子的输入框或按钮（通常写着「写点什么」「分享新鲜事」「Write something」「Create a public post」）。'
            : '当前在 Facebook 个人首页，请找出顶部用于发帖的输入框按钮（通常写着「你在想什么」「分享新鲜事」「What\'s on your mind」）。',
          forbidNote: '搜索栏、评论框、直播、速推帖子、退出登录、关闭',
          forbidRe: /搜索|Search|评论|Comment|直播|Live|速推|Boost|退出登录|Log\s*out/i,
          logger,
          store,
          accountId: a.id,
          accountName: a.name || '',
        });
        if (aiOpen?.ok) {
          await clickCoordinatesVisibly(page, aiOpen.cx, aiOpen.cy, {settings: state().settings, label: 'AI 定位打开发帖编辑器', sleep, showVisualStep});
          await sleep(1200);
          composer = await getComposer(page, task);
        } else {
          throw openErr;
        }
      } else {
        throw openErr;
      }
    }

    if (caption.trim()) {
      await step(task, page, '个人号发帖：填写养号正文');
      await withStageTimeout(composer.editor.fill(caption, {timeout: 30000}), PUBLISH_STAGE_TIMEOUTS_MS['fill-caption'], 'fill-caption');
      await sleep(300);
    }
    if (files.length) {
      await step(task, page, files.length > 1 ? `个人号发帖：上传 ${files.length} 张素材` : '个人号发帖：上传素材');
      let input = composer.dialog.locator('input[type="file"]');
      if (await input.count() !== 1) {
        const add = await visibleRole(composer.dialog, 'button', /^(?:Photo\/video|Photo\/Video|Add photos\/videos|照片\/视频|相片\/影片|照片／视频|相片／影片|Fotografija\/video|Фото\/видео)$/i);
        if (add) await click(page, add, '选择照片或视频');
        input = composer.dialog.locator('input[type="file"]');
      }
      const inputs = [], cnt = await input.count();
      for (let i = 0; i < cnt; i++) {
        const accept = await input.nth(i).getAttribute('accept') || '';
        if (!accept || /image|video/.test(accept)) inputs.push(input.nth(i));
      }
      if (!inputs.length) throw new UserActionError('个人号发帖未找到素材上传控件。', 'failed');
      const isNurtureVideo = String(job.assetMime || '').startsWith('video/') || files.some(f => /\.(?:mp4|mov|m4v|webm|avi|mkv)$/i.test(String(f || '')));
      const nurtureBaselineProbe = isNurtureVideo ? await composer.dialog.evaluate(composerUploadProbe).catch(() => null) : null;
      await inputs[0].setInputFiles(files.length > 1 ? files : files[0]);
      const uploadWait = await waitForComposerUploadState(composer.dialog, {
        timeoutMs: isNurtureVideo ? VIDEO_UPLOAD_TIMEOUT_MS : PUBLISH_STAGE_TIMEOUTS_MS['upload-media'],
        minImages: files.length > 1 ? files.length : 1,
        isVideo: isNurtureVideo,
        baselineVideoCount: Number.isFinite(nurtureBaselineProbe?.videoCount) ? nurtureBaselineProbe.videoCount : null,
        baselinePreviewCount: Number.isFinite(nurtureBaselineProbe?.mediaPreviewCount) ? nurtureBaselineProbe.mediaPreviewCount : null,
        sleep,
        shouldCancel: () => stopped || task.cancelRequested,
      });
      if (!uploadWait.ok) throw new UserActionError(uploadWait.error || '个人号发帖素材上传未确认。', 'failed');
    }
    checkCanceled(task);

    // 若养号帖文开启了 AI 标签，也在编辑器里同步开启
    if (job.fbAiLabel === true) {
      try { await applyComposerPublishOptions(task, page, composer, {aiLabel: true, whatsapp: false}); } catch {}
    }

    let postButton = await visibleRole(composer.dialog, 'button', SELECTORS.submitNames);
    if (!postButton) postButton = await findControlByText(page, {roles: ['button'], labels: SUBMIT_LABELS, scope: composer.dialog});
    let aiSubmitCoords = null;
    if (!postButton && ai && !launchContext) {
      await step(task, page, 'AI 视觉辅助：正在定位个人号发帖弹窗底部「发布」按钮…');
      const aiBtn = await locateTargetWithAI(page, ai, {
        purpose: '个人号定位底部发布按钮',
        goal: '当前在 Facebook 创建帖子弹窗中，请找出底部最终提交发帖的主按钮（文字通常为「发布」「发帖」「Post」「Publish」）。',
        forbidNote: '关闭、取消、速推帖子、添加照片、排期',
        forbidRe: /关闭|Close|取消|Cancel|速推|Boost|排期|Schedule/i,
        requireEnabled: true,
        logger,
        store,
        accountId: a.id,
        accountName: a.name || '',
      });
      if (aiBtn?.ok) aiSubmitCoords = {cx: aiBtn.cx, cy: aiBtn.cy};
    }
    if (!postButton && !aiSubmitCoords) throw new UserActionError('未找到个人号发布按钮，已停止。', 'failed');

    await step(task, page, '个人号发帖：正在提交发布…');
    task.submissionAttempted = true;
    const submittedAt = stamp();
    updateNurtureJobRow(jobId, {submissionAttemptedAt: submittedAt});
    if (postButton) await click(page, postButton, '点击个人号发布按钮');
    else await clickCoordinatesVisibly(page, aiSubmitCoords.cx, aiSubmitCoords.cy, {settings: state().settings, label: 'AI 视觉点击个人号发布按钮', sleep, showVisualStep});
    await sleep(2500);

    // 轻读取确认链接（若是小组开启待审核，同样按发布成功处理）
    let confirmedLink = '';
    try {
      const scan = await page.evaluate(articleScan);
      const pendingUrl = targetGroup && scan?.pendingApproval
        ? `https://www.facebook.com/groups/${encodeURIComponent(targetGroup.id)}/my_pending_content`
        : '';
      const conf = (scan?.confirmationLinks || []).find(u => officialFacebookURL(u, true));
      confirmedLink = conf || pendingUrl || targetURL;
    } catch {
      confirmedLink = targetURL;
    }

    const doneAt = stamp();
    store.update('记录养号个人号发帖成功', s => {
      s.nurture = normalizeNurtureState(s.nurture, {accountIds: (s.accounts || []).map(x => x.id), groupIds: (s.groups || []).map(x => x.id)});
      const row = s.nurture.jobs.find(j => j.id === jobId);
      if (row) {
        row.status = 'posted';
        row.publishedAt = doneAt;
        row.link = confirmedLink;
        row.error = '';
      }
      if (job.post) {
        const np = s.nurture.posts.find(p => p.id === job.post);
        if (np) {
          np.usedCount = (Number(np.usedCount) || 0) + 1;
          np.lastUsedAt = doneAt;
        }
      }
    });
    updateNurtureStat(a.id, {postsPublished: 1, lastPostedAt: doneAt, lastStatus: targetGroup ? `已发帖至小组 ${targetGroup.name || targetGroup.id}` : '已发帖至个人主页'});
    logger?.info('个人号养号发帖成功', JSON.stringify({taskId: task.id, nurtureJobId: jobId, accountId: a.id, target: job.target, link: confirmedLink, sourceFile: 'src/main/browser.cjs', sourceFunction: 'publishNurtureOne'}));
    change(task, {status: 'succeeded', completed: 1, message: '个人号养号发帖成功：' + confirmedLink, results: [{link: confirmedLink}]});
  }

  async function maybeCloseNurtureBrowser(task) {
    const accountId = task.accountId;
    if (!accountId || !contexts.has(accountId)) return false;
    if (hasDraft(accountId) || hasReviewWindowForAccount(accountId)) return false;
    if ((queue.status().runningTasks || []).some(t => t.taskId !== task.id && (t.accountIds || []).includes(accountId))) return false;
    try { await closeContextOnly(accountId); return true; } catch { return false; }
  }

  async function runTask(task) {
    checkCanceled(task);
    for (const accId of (task.accountIds || [task.accountId]).filter(Boolean)) cancelDelayedAutoClose(accId, 'new-task:' + task.type);
    change(task, {status: 'running', message: '正在打开账号浏览器'});
    // Heartbeat: a long browser task used to look frozen. Every 10s the
    // task says what it is still doing and for how long, until it ends.
    const startedAt = Date.now();
    const heartbeat = setInterval(() => {
      try { if (task.status === 'running') change(task, {message: '仍在执行：' + (task.currentStep || '正在操作') + '（已用 ' + Math.max(1, Math.round((Date.now() - startedAt) / 1000)) + ' 秒）'}); } catch {}
    }, 10000);
    heartbeat.unref?.();
    try {
    try {
      if (task.type === 'login') {
        const result = await loginOne(task, task.accountId);
        let msg = result.message;
        if (result.verified) {
          const scheduled = scheduleDelayedAutoClose(task.accountId, {reason: 'login-verified', taskId: task.id});
          if (scheduled) msg = (msg || '账号已验证') + `（浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭）`;
        }
        change(task, {...result, message: msg, completed: 1, results: [result]});
      } else if (task.type === 'login-all') {
        let verifiedCount = 0, needsCount = 0, lastVerifiedId = '';
        for (const id of task.accountIds) {
          checkCanceled(task); change(task, {accountId: id, message: '正在逐个登录验证账号'});
          // Keep a pre-existing draft and its browser open during verification.
          let result;
          try { result = await loginOne(task, id); }
          catch (error) { if (error instanceof TaskCanceled) throw error; result = {status: 'needs_user', verified: false, message: safeError(error)};updateAccount(id, result); }
          task.results.push({accountId: id, ...result});
          if (result.verified) { verifiedCount++; lastVerifiedId = id; } else needsCount++;
          change(task, {completed: task.completed + 1});
          // V8.1.6/V8.1.19: 批量逐个验证时，前 N-1 个账号验证完即释放窗口，
          // 最后一个验证通过的账号温和等待 30–60 秒后自动关闭浏览器。
          if (task.completed < task.total) await closeContextOnly(id);
        }
        let closeNote = '';
        if (lastVerifiedId && contexts.has(lastVerifiedId)) {
          const scheduled = scheduleDelayedAutoClose(lastVerifiedId, {reason: 'login-all-verified', taskId: task.id});
          if (scheduled) closeNote = `（浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭）`;
        }
        change(task, {status: needsCount ? 'partial' : 'succeeded', message: `逐个检查完成：${verifiedCount} 个已验证，${needsCount} 个需要处理。${closeNote}`});
      } else if (task.type === 'open') {
        // A pending review draft must never be discarded by opening the
        // account. Use another tab instead of navigating the draft away.
        const preserveDraft = hasDraft(task.accountId);
        const {page} = await openAccountPage(task.accountId, {allowDraft: true, fresh: preserveDraft, taskId: task.id, jobId: task.jobId, kind: 'open'});
        if (state().settings.showBrowserWindow !== false) await page.bringToFront();
        await page.goto(task.url, {waitUntil: 'domcontentloaded', timeout: 45000}); ensureOfficial(page);
        change(task, {status: 'succeeded', completed: 1, message: preserveDraft ? '已打开新的账号标签页，原待核查草稿保持不变' : '账号窗口已打开；未执行发布'});
      } else if (task.type === 'switch-identity') {
        const result = await loginOne(task, task.accountId);
        if (!result.verified) throw new UserActionError(result.message || '发布账号尚未验证。');
        const a = account(task.accountId);
        const {context, page} = await openAccountPage(task.accountId, {allowDraft: true, fresh: hasDraft(task.accountId), taskId: task.id, jobId: task.jobId, kind: 'switch-identity'});
        if(task.identityKey){
          const chosen=a.availableIdentities?.find(x=>x.key===task.identityKey);
          if(!chosen)throw new UserActionError('身份列表已更新，请刷新后重新选择。');
          const personalId = await personalIdentityId(context);
          const chosenSlug = pageSlugFromURL(chosen.url || '');
          const chosenLow = String(chosen.name || '').trim().toLowerCase();
          const preMatchedPage = (state().pages || []).find(p =>
            (chosen.pageId && p.id === chosen.pageId)
            || (chosen.id && pageKnownIds(p).includes(String(chosen.id)))
            || (chosenSlug && pageSlugFromURL(p.url || '') === chosenSlug)
            || (chosenLow && ((sanitizeFacebookPageName(p.fbName).toLowerCase() === chosenLow) || (p.name && p.name.trim().toLowerCase() === chosenLow)))
          );
          const personal = (!!chosen.id && chosen.id === personalId)
            || (!preMatchedPage && !!a.name && chosenLow === a.name.trim().toLowerCase());
          const targetExpected = {
            id: chosen.id || preMatchedPage?.id || '',
            actingId: preMatchedPage?.actingId || '',
            extraIds: preMatchedPage ? pageKnownIds(preMatchedPage) : [],
            name: chosen.name,
            altName: sanitizeFacebookPageName(preMatchedPage?.fbName) || preMatchedPage?.name || chosen.name,
            slug: chosenSlug || pageSlugFromURL(preMatchedPage?.url || ''),
            url: chosen.url || preMatchedPage?.url || '',
            personal,
          };
          const result=await switchIdentityInMenu(page,context,targetExpected,task,{notFound:'identity-option-not-unique',switchStep:'切换到所选 Facebook 身份'});
          if(!result.verified)throw new UserActionError('所选身份未确认：'+identityMethodText(result.method));
          const resolvedId=chosen.id || preMatchedPage?.id || result.actingId || result.id || '';
          const matchedPage=preMatchedPage || state().pages.find(p=>p.id===chosen.pageId || (resolvedId && pageKnownIds(p).includes(String(resolvedId))));
          if (!personal && matchedPage && result.actingId && result.actingId !== matchedPage.id) {
            savePageActingId(matchedPage.id, result.actingId);
          }
          if (!personal && matchedPage && !sanitizeFacebookPageName(matchedPage.fbName)) {
            savePageFbName(matchedPage.id, result.fbName || chosen.name);
          }
          const identity={id:resolvedId,pageId:matchedPage?.id || '',name:chosen.name,type:personal?'personal':matchedPage?'page':'profile',avatar:chosen.avatar || (personal ? a.avatar : matchedPage?.avatar) || '',avatarMedia:chosen.avatarMedia || (personal ? a.avatarMedia : matchedPage?.avatarMedia) || ''};
          saveIdentity(task.accountId,identity);
          try {
            store.update('同步当前身份标记', s => {
              const row = s.accounts.find(x => x.id === task.accountId);
              if (row && Array.isArray(row.availableIdentities)) {
                row.availableIdentities = row.availableIdentities.map(item => ({
                  ...item,
                  current: item.key === chosen.key,
                  ...(item.key === chosen.key && !item.id && resolvedId ? {id: resolvedId} : {}),
                }));
              }
            });
          } catch {}
          const scheduled=scheduleDelayedAutoClose(task.accountId,{reason:'identity-switched',taskId:task.id});
          if(scheduled)await step(task,page,`身份切换完成，浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭`);
          change(task,{status:'succeeded',completed:1,message:'当前 Facebook 身份：'+chosen.name});
        } else if (task.pageId) {
          const pageEntity = state().pages.find(p => p.id === task.pageId);
          if (!pageEntity) throw new UserActionError('要切换的专页不存在。');
          if (!state().bindings.some(b => b.page === pageEntity.id && b.account === a.id)) throw new UserActionError('该账号尚未绑定此专页，请先在小组池中绑定。');
          const resolved = await resolveExpectedPage(context,pageEntity,task);
          const switched = await ensurePageIdentity(page, context, resolved, task);
          if (!switched.verified) throw new UserActionError('无法切换到专页“' + String(pageEntity.name).slice(0, 80) + '”的身份（' + identityMethodText(switched.method) + '）。请在账号窗口点右上角头像，手动切换到该专页。');
          const fbName = savePageFbName(pageEntity.id, switched.fbName || resolved.fbName) || sanitizeFacebookPageName(switched.fbName || resolved.fbName);
          if (switched.actingId && switched.actingId !== pageEntity.id) savePageActingId(pageEntity.id, switched.actingId);
          const identity = {type: 'page', id: pageEntity.id, pageId: pageEntity.id, name: pageEntity.name, ...(fbName ? {fbName} : {}), avatar: pageEntity.avatar || '', avatarMedia: pageEntity.avatarMedia || ''};
          saveIdentity(task.accountId, identity);
          try {
            const knownPageIds = pageKnownIds({...pageEntity, ...(switched.actingId ? {actingId: switched.actingId} : {})});
            const fbLow = String(fbName || '').trim().toLowerCase();
            store.update('同步专页当前身份标记', s => {
              const row = s.accounts.find(x => x.id === task.accountId);
              if (row && Array.isArray(row.availableIdentities)) {
                row.availableIdentities = row.availableIdentities.map(item => {
                  const isMatch = item.pageId === pageEntity.id
                    || (item.id && knownPageIds.includes(String(item.id)))
                    || (fbLow && String(item.name || '').trim().toLowerCase() === fbLow);
                  return {
                    ...item,
                    current: Boolean(isMatch),
                    ...(isMatch && !item.pageId ? {pageId: pageEntity.id} : {}),
                  };
                });
              }
            });
          } catch {}
          const scheduled = scheduleDelayedAutoClose(task.accountId, {reason: 'identity-switched', taskId: task.id});
          if (scheduled) await step(task, page, `身份切换完成，浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭`);
          change(task, {status: 'succeeded', completed: 1, message: '当前身份：专页 · ' + pageEntity.name, results: [{status: 'succeeded', identity}]});
        } else {
          const switched = await ensurePersonalIdentity(page, context, a, task);
          if (!switched.verified) throw new UserActionError('切回个人账号失败（' + identityMethodText(switched.method) + '）。请在账号窗口点右上角头像，手动切回个人账号。');
          const identity = {type: 'personal', id: a.fbid || '', name: a.name, avatar: a.avatar || '', avatarMedia: a.avatarMedia || ''};
          saveIdentity(task.accountId, identity);
          const scheduled = scheduleDelayedAutoClose(task.accountId, {reason: 'identity-switched', taskId: task.id});
          if (scheduled) await step(task, page, `身份切换完成，浏览器将在约 ${scheduled.delaySeconds} 秒后自动关闭`);
          change(task, {status: 'succeeded', completed: 1, message: '当前身份：个人账号 · ' + a.name, results: [{status: 'succeeded', identity}]});
        }
      } else if (task.type === 'list-identities') {
        await listIdentities(task);
      } else if (task.type === 'capture-avatar') {
        await captureAvatar(task);
      } else if (task.type === 'collect') {
        try { await collectRecords(task, task.recordIds, task.collectOptions || {}); }
        finally {
          // V8.1.88: 后台静默无头采集无论成功、失败还是 needs_user 都必须立即释放无头上下文，防止占满 2 个窗口上限导致后续账号采集全部失败！
          if (task.status !== 'needs_user' || task.collectOptions?.silent === true) {
            await maybeCloseCollectBrowser(task).catch(() => {});
          }
        }
      }
      else if (task.type === 'recover-link') { await recoverOpenedLink(task); await maybeAutoClosePostBrowser(task); }
      else if (task.type === 'recheck-link') { await recheckPublishedLink(task); await maybeAutoClosePostBrowser(task); }
      else if (task.type === 'nurture-browse') {
        try { await nurtureBrowseOne(task); }
        finally { await maybeCloseNurtureBrowser(task).catch(() => {}); }
      }
      else if (task.type === 'nurture-post') {
        try { await publishNurtureOne(task); }
        finally { await maybeCloseNurtureBrowser(task).catch(() => {}); }
      }
      else if (task.type === 'create-page') {
        const loginRes = await loginOne(task, task.accountId);
        if (!loginRes.verified) {
          task.pageCreateResult = { ok: false, code: 'account-not-verified', needsManual: true, message: loginRes.message || '账号尚未验证登录，无法创建专页。' };
          change(task, { status: 'needs_user', completed: 1, message: task.pageCreateResult.message, results: [task.pageCreateResult] });
        } else {
          const a = account(task.accountId);
          const spec = task.pageSpec || {};
          let avatarFilePath = '', avatarMediaId = '', coverFilePath = '';
          if (spec.avatarUrl && typeof media?.ensureRemoteImage === 'function') {
            try {
              await step(task, null, '正在下载专页头像图片…');
              const img = await media.ensureRemoteImage(spec.avatarUrl, { label: '头像' });
              if (img?.filePath) { avatarFilePath = img.filePath; avatarMediaId = img.mediaId || ''; }
            } catch (imgErr) {
              logger?.warn?.('建专页头像下载失败，继续创建专页', JSON.stringify({ createJobId: task.createJobId || '', error: safeError(imgErr) }));
            }
          }
          if (spec.coverUrl && typeof media?.ensureRemoteImage === 'function') {
            try {
              await step(task, null, '正在下载专页封面图片…');
              const img = await media.ensureRemoteImage(spec.coverUrl, { label: '封面图' });
              if (img?.filePath) coverFilePath = img.filePath;
            } catch (imgErr) {
              logger?.warn?.('建专页封面下载失败，继续创建专页', JSON.stringify({ createJobId: task.createJobId || '', error: safeError(imgErr) }));
            }
          }
          const {context, page} = await openAccountPage(task.accountId, { allowDraft: true, fresh: hasDraft(task.accountId), taskId: task.id, kind: 'create-page' });
          let res;
          try {
            res = await createFacebookPageInBrowser({
              page, context, account: a, task,
              spec: { ...spec, avatarFilePath, coverFilePath },
              ensurePersonalIdentity,
              identityCookieId,
              personalIdentityId,
              step,
              logger,
            });
          } finally {
            if (!res?.needsManual) {
              await step(task, page, res?.ok ? '专页创建完成，正在自动关闭浏览器…' : '建页结束，正在自动关闭浏览器…').catch(() => {});
              await maybeCloseCreatePageBrowser(task).catch(() => {});
            }
          }
          task.pageCreateResult = { ...(res || { ok: false, code: 'unknown', message: '建页未返回结果' }), avatarMediaId };
          if (task.pageCreateResult.ok) {
            change(task, { status: 'succeeded', completed: 1, message: `已创建专页：${task.pageCreateResult.fbName || spec.name}（ID：${task.pageCreateResult.pageId}）`, results: [task.pageCreateResult] });
          } else {
            change(task, { status: task.pageCreateResult.needsManual ? 'needs_user' : 'failed', completed: 1, message: task.pageCreateResult.message || '创建专页失败', results: [task.pageCreateResult] });
          }
        }
      }
      else if (task.type === 'edit-post') {
        const s0 = state();
        const editRow = (s0.postEdits || []).find(e => e.id === task.editId);
        if (!editRow) throw new UserActionError('找不到对应的改帖任务。', 'failed');
        const rec = (s0.records || []).find(r => r.id === editRow.recordId);
        if (!rec || !rec.link) throw new UserActionError('原发布记录不存在或缺少链接。', 'failed');
        const pageEntity = (s0.pages || []).find(p => p.id === editRow.pageId) || { id: editRow.pageId, name: editRow.pageId };
        const loginRes = await loginOne(task, task.accountId);
        if (!loginRes.verified) {
          const msg = loginRes.message || '账号尚未验证登录，无法改帖。';
          store.update('改帖等待登录', s => {
            const row = (s.postEdits || []).find(e => e.id === editRow.id);
            if (row) { row.status = 'failed'; row.error = msg; }
          });
          change(task, { status: 'needs_user', completed: 1, message: msg });
        } else {
          const a = account(task.accountId);
          const { context, page } = await openAccountPage(task.accountId, { allowDraft: true, fresh: hasDraft(task.accountId), taskId: task.id, kind: 'edit-post', silent: task.editSilent === true });
          let editOk = false;
          // V8.1.91: 若用户在编辑框明确填写了文案（manual 或已锁定 fixedCaption），严格一字不差按框中内容修改，绝不交由随机规则篡改！
          const strictUserCaption = String(editRow.fixedCaption || (editRow.editKind !== 'auto_rule' ? editRow.newCaption : '') || '');
          const isAutoRule = editRow.editKind === 'auto_rule' && !strictUserCaption.trim();
          const resolveCaption = isAutoRule ? ({ liveMetrics, liveEditorText }) => {
            const latestState = state();
            const liveRec = (latestState.records || []).find(r => r.id === editRow.recordId) || rec;
            // V8.1.92: 「② 改前采数判定（增长好先推迟 · 达标自动加引导语）」全局生效，优先于历史旧快照
            const rule = mergeGlobalDecisionRule(editRow.ruleSnapshot, latestState.autoEditConfig);
            const baseCaption = editRow.baseCaption || (liveRec.contentSnapshot?.known !== false ? (liveRec.contentSnapshot?.caption || '') : '');
            const currentCaption = typeof liveEditorText === 'string'
              ? liveEditorText
              : (typeof liveRec.currentCaption === 'string' && liveRec.currentCaption ? liveRec.currentCaption : baseCaption);
            const mergedMetrics = {
              likes: liveMetrics?.likes ?? liveRec.likes ?? null,
              comments: liveMetrics?.comments ?? liveRec.comments ?? null,
              shares: liveMetrics?.shares ?? liveRec.shares ?? null,
              views: liveMetrics?.views ?? liveRec.views ?? null,
            };
            const prevHistory = Array.isArray(liveRec.history) && liveRec.history.length ? liveRec.history[liveRec.history.length - 1] : null;
            const prevMetrics = prevHistory
              ? { likes: prevHistory.likes ?? null, comments: prevHistory.comments ?? null, shares: prevHistory.shares ?? null, views: prevHistory.views ?? null, capturedAt: prevHistory.time || prevHistory.captured || '' }
              : (liveRec.captured ? { likes: liveRec.likes ?? null, comments: liveRec.comments ?? null, shares: liveRec.shares ?? null, views: liveRec.views ?? null, capturedAt: liveRec.captured } : null);
            const liveRow = (latestState.postEdits || []).find(e => e.id === editRow.id) || editRow;
            let lastBaselineMetrics = null;
            let lastBaselineAt = '';
            if (liveRow?.lastCheckMetrics && (liveRow.lastCheckMetrics.likes != null || liveRow.lastCheckMetrics.views != null || liveRow.lastCheckMetrics.comments != null || liveRow.lastCheckMetrics.shares != null)) {
              lastBaselineMetrics = liveRow.lastCheckMetrics;
              lastBaselineAt = liveRow.lastCheckMetrics.capturedAt || '';
            } else {
              const priorEdits = (latestState.postEdits || [])
                .filter(e => e && e.id !== editRow.id && e.recordId === editRow.recordId && (e.status === 'succeeded' || e.lastCheckMetrics))
                .sort((x, y) => (Date.parse(y.executedAt || y.lastCheckMetrics?.capturedAt || '') || 0) - (Date.parse(x.executedAt || x.lastCheckMetrics?.capturedAt || '') || 0));
              const latestPrior = priorEdits[0] || null;
              if (latestPrior?.lastCheckMetrics && (latestPrior.lastCheckMetrics.likes != null || latestPrior.lastCheckMetrics.views != null)) {
                lastBaselineMetrics = latestPrior.lastCheckMetrics;
                lastBaselineAt = latestPrior.executedAt || latestPrior.lastCheckMetrics.capturedAt || '';
              } else if (latestPrior?.beforeMetrics && (latestPrior.beforeMetrics.likes != null || latestPrior.beforeMetrics.views != null)) {
                lastBaselineMetrics = latestPrior.beforeMetrics;
                lastBaselineAt = latestPrior.executedAt || latestPrior.beforeMetrics.capturedAt || '';
              } else {
                lastBaselineMetrics = { likes: 0, comments: 0, shares: 0, views: 0 };
                lastBaselineAt = liveRec.published || '';
              }
            }
            // V8.1.91: 收集本帖与近期其他帖文已用过的改帖文案，确保不同帖文与不同轮次不撞文案
            const recentCaptions = (latestState.postEdits || [])
              .filter(e => e && e.status === 'succeeded' && e.newCaption && (e.recordId === editRow.recordId || (Date.now() - (Date.parse(e.executedAt || '') || 0) < 24 * 3600000)))
              .slice(-24)
              .map(e => String(e.newCaption || '').trim())
              .filter(Boolean);
            const decision = evaluateAutoEditDecision({
              rule,
              liveMetrics: mergedMetrics,
              baseCaption,
              currentCaption,
              publishedAt: liveRec.published || '',
              nowMs: clock(),
              prevMetrics,
              lastBaselineMetrics,
              lastBaselineAt,
              fixedCaption: liveRow?.fixedCaption || '',
              recentCaptions,
            });
            return { nextCaption: decision.nextCaption, decision };
          } : null;
          let editFinalPatch = null;
          try {
            const res = await editFacebookPostInBrowser({
              page,
              context,
              link: rec.link,
              newCaption: strictUserCaption || editRow.newCaption,
              resolveCaption,
              pageEntity,
              account: a,
              ensurePageIdentity,
              identityCookieId,
              readLiveMetrics: readPostMetricsOnCurrentPage,
              captionsMatch,
              ai,
              store,
              settings: state().settings,
              locateTargetWithAI,
              clickCoordinatesVisibly,
              task,
              step,
              logger,
              sleep,
            });
            editOk = true;
            const executedAt = res.executedAt || stamp();
            const finalCaption = typeof res.resolvedCaption === 'string' && res.resolvedCaption.trim() ? res.resolvedCaption : editRow.newCaption;
            const decision = res.autoDecision || null;
            store.update('记录改帖成功与改前数据快照', s => {
              const row = (s.postEdits || []).find(e => e.id === editRow.id);
              const targetRec = (s.records || []).find(r => r.id === editRow.recordId);
              const fallbackSnap = normalizeMetricsSnapshot({
                likes: targetRec?.likes ?? row?.beforeMetrics?.likes,
                comments: targetRec?.comments ?? row?.beforeMetrics?.comments,
                shares: targetRec?.shares ?? row?.beforeMetrics?.shares,
                views: targetRec?.views ?? row?.beforeMetrics?.views,
                capturedAt: targetRec?.captured || row?.beforeMetrics?.capturedAt || '',
                source: targetRec?.captured ? '改前已有采集' : '',
              });
              const live = res.beforeMetrics || null;
              const mergedBefore = normalizeMetricsSnapshot({
                likes: live?.likes ?? fallbackSnap.likes,
                comments: live?.comments ?? fallbackSnap.comments,
                shares: live?.shares ?? fallbackSnap.shares,
                views: live?.views ?? fallbackSnap.views,
                capturedAt: live?.capturedAt || fallbackSnap.capturedAt || executedAt,
                source: live ? '改帖前现场采集' : fallbackSnap.source,
              });
              if (row) {
                if (decision?.deferEdit || decision?.action === 'hot_skip') {
                  // V8.1.92: 改前采数增长良好 / 跑量保护命中 -> 只推迟绝不跳过！保持 scheduled 状态按全局推迟时长往后推迟，更新基线并顺延碰撞的后续轮次
                  const globalCfg = s.autoEditConfig || null;
                  const globalDelayRaw = Number(globalCfg?.deferDelayMinutes);
                  const decisionDelayRaw = Number(decision?.deferDelayMinutes);
                  const delayMin = Math.max(5, Math.min(10080, Math.round(
                    (globalCfg?.globalRuleUpdatedAt && Number.isFinite(globalDelayRaw) && globalDelayRaw >= 5)
                      ? globalDelayRaw
                      : (Number.isFinite(decisionDelayRaw) && decisionDelayRaw >= 5
                        ? decisionDelayRaw
                        : (Number.isFinite(globalDelayRaw) && globalDelayRaw >= 5 ? globalDelayRaw : 60))
                  )));
                  const delayMs = delayMin * 60000;
                  const nextScheduledMs = clock() + delayMs;
                  const nextScheduledIso = new Date(nextScheduledMs).toISOString();
                  row.status = 'scheduled';
                  row.mode = 'scheduled';
                  row.scheduledAt = nextScheduledIso;
                  row.deferCount = (Number(row.deferCount) || 0) + 1;
                  row.lastCheckMetrics = mergedBefore;
                  row.beforeMetrics = mergedBefore;
                  row.error = '';
                  row.accountId = a.id;
                  row.accountName = a.name || a.email || a.id;
                  row.triggeredAction = 'growth_defer';
                  row.triggerSummary = `${decision.summary || `增长良好，已自动推迟 ${delayMin} 分钟`}（累计推迟 ${row.deferCount} 次）`;
                  // 顺延同帖文后续尚未执行的自动改帖轮次，避免与刚推迟的本轮重叠撞车
                  const laterPending = (s.postEdits || [])
                    .filter(other => other && other.id !== editRow.id && other.recordId === editRow.recordId && other.editKind === 'auto_rule' && other.status === 'scheduled')
                    .sort((x, y) => (Date.parse(x.scheduledAt || '') || 0) - (Date.parse(y.scheduledAt || '') || 0));
                  let minNextMs = nextScheduledMs + 5 * 60000;
                  for (const other of laterPending) {
                    const origMs = Date.parse(other.scheduledAt || '') || 0;
                    const shiftedMs = Math.max(origMs + delayMs, minNextMs);
                    other.scheduledAt = new Date(shiftedMs).toISOString();
                    minNextMs = shiftedMs + 5 * 60000;
                  }
                } else {
                  row.status = res.skipped ? 'skipped' : 'succeeded';
                  row.executedAt = executedAt;
                  if (!res.skipped) row.newCaption = finalCaption;
                  row.beforeMetrics = mergedBefore;
                  row.lastCheckMetrics = mergedBefore;
                  row.error = '';
                  row.accountId = a.id;
                  row.accountName = a.name || a.email || a.id;
                  if (decision) {
                    row.triggeredAction = decision.action || '';
                    row.triggerSummary = decision.summary || row.triggerSummary || '';
                    row.emojiDelta = Number.isFinite(Number(decision.emojiDelta)) ? Math.trunc(Number(decision.emojiDelta)) : 0;
                  }
                }
              }
              if (decision?.reachedThreshold && decision?.stopRemaining) {
                for (const other of s.postEdits || []) {
                  if (other && other.id !== editRow.id && other.recordId === editRow.recordId && other.editKind === 'auto_rule' && ['scheduled', 'queued'].includes(other.status)) {
                    other.status = 'canceled';
                    other.triggerSummary = '前序轮次已达标并添加带链接引导语，本轮自动停止';
                  }
                }
              }
              if (targetRec) {
                if (!res.skipped) {
                  targetRec.currentCaption = finalCaption;
                  targetRec.lastEditedAt = executedAt;
                }
                if (live && (live.likes != null || live.comments != null || live.shares != null || live.views != null)) {
                  const nextLikes = live.likes ?? targetRec.likes ?? null;
                  const nextComments = live.comments ?? targetRec.comments ?? null;
                  const nextShares = live.shares ?? targetRec.shares ?? null;
                  const freshViews = sanitizePlausibleViews(live.views, { likes: nextLikes, shares: nextShares });
                  const prevValidViews = sanitizePlausibleViews(targetRec.views, { likes: nextLikes, shares: nextShares });
                  const nextViews = freshViews != null ? freshViews : prevValidViews;
                  const snapEntry = {
                    captured: live.capturedAt || executedAt,
                    source: '改帖前现场采集',
                    likes: nextLikes,
                    comments: nextComments,
                    shares: nextShares,
                    views: nextViews,
                  };
                  if (!Array.isArray(targetRec.history)) targetRec.history = [];
                  targetRec.history.push(snapEntry);
                  targetRec.history = targetRec.history.slice(-1000);
                  targetRec.likes = snapEntry.likes;
                  targetRec.comments = snapEntry.comments;
                  targetRec.shares = snapEntry.shares;
                  if (freshViews != null) targetRec.views = freshViews;
                  else if (targetRec.views != null && prevValidViews == null) targetRec.views = null;
                  targetRec.captured = snapEntry.captured;
                }
              }
            });
            task.postEditResult = res;
            // V8.1.96: 改帖完成关闭浏览器前再缓停几秒（即使走了兜底/跳过分支也不立刻秒关窗口，动作更像真人）
            const extraCloseLingerMs = (Number(res?.lingerMs) >= 4000)
              ? (2500 + Math.floor(Math.random() * 2500))
              : randomPostSaveLingerMs();
            await step(task, page, `改帖已处理完成，缓停 ${Math.max(1, Math.round(extraCloseLingerMs / 1000))} 秒后再关闭浏览器…`);
            await sleep(extraCloseLingerMs);
            editFinalPatch = { status: 'succeeded', completed: 1, message: res.message || (res.unchanged ? '文案与原帖一致，已确认无需改动' : '改帖成功，已保存改前数据与改帖记录'), results: [{ editId: editRow.id, status: 'succeeded', link: rec.link, autoAction: decision?.action || '' }] };
          } catch (editErr) {
            if (editErr instanceof TaskCanceled) {
              store.update('取消改帖任务', s => {
                const row = (s.postEdits || []).find(e => e.id === editRow.id);
                if (row && row.status === 'running') { row.status = 'canceled'; row.error = '已手动取消。'; }
              });
              throw editErr;
            }
            const errMsg = (editErr && editErr.userMessage ? String(editErr.userMessage) : safeError(editErr)).slice(0, 300);
            logger?.warn?.('改帖失败详情', JSON.stringify({ taskId: task.id, editId: editRow.id, link: rec.link, message: errMsg, rawError: String(editErr?.message || editErr || '').slice(0, 300) }));
            store.update('记录改帖失败', s => {
              const row = (s.postEdits || []).find(e => e.id === editRow.id);
              if (row) { row.status = 'failed'; row.error = errMsg; }
            });
            editFinalPatch = { status: 'failed', completed: 1, message: '改帖失败：' + errMsg };
          } finally {
            await step(task, page, editOk ? '改帖完成，正在自动关闭浏览器…' : '改帖结束，正在自动关闭浏览器…').catch(() => {});
            await maybeClosePostEditBrowser(task).catch(() => {});
            if (editFinalPatch) change(task, editFinalPatch);
          }
        }
      }
      else if (task.type === 'pin-comment') {
        const s0 = state();
        const rec = (s0.records || []).find(r => r.id === task.recordId);
        if (!rec || !rec.link) throw new UserActionError('发布记录不存在或缺少真实帖文链接。', 'failed');
        const pageEntity = (s0.pages || []).find(p => p.id === rec.page) || { id: rec.page, name: rec.page };
        const loginRes = await loginOne(task, task.accountId);
        if (!loginRes.verified) {
          const msg = loginRes.message || '账号尚未验证登录，无法自动置顶留言。';
          store.update('置顶留言等待登录', s => {
            const row = (s.records || []).find(r => r.id === rec.id);
            if (row) { row.pinnedCommentText = task.commentText; row.pinnedCommentStatus = 'failed'; row.pinnedCommentError = msg; row.pinnedCommentAt = stamp(); }
          });
          change(task, { status: 'needs_user', completed: 1, message: msg });
        } else {
          const { context, page } = await openAccountPage(task.accountId, { allowDraft: true, fresh: hasDraft(task.accountId), taskId: task.id, kind: 'pin-comment' });
          let pinOk = false;
          let pinFinalPatch = null;
          try {
            const pinRes = await commentAndPinOnPostInBrowser({
              page,
              context,
              link: rec.link,
              commentText: task.commentText,
              pageEntity,
              ensurePageIdentity,
              isGroup: Boolean(rec.target && rec.target !== '@page'),
              initialDelayMs: 0,
              ai,
              store,
              settings: state().settings,
              task,
              step,
              logger,
              sleep,
            });
            const status = pinRes.pinned ? 'done' : (pinRes.commented ? 'commented_not_pinned' : 'failed');
            pinOk = Boolean(pinRes.pinned || pinRes.commented);
            const pinStamp = stamp();
            store.update('更新帖文置顶留言结果', s => {
              const row = (s.records || []).find(r => r.id === rec.id);
              if (row) {
                const accObj = (s.accounts || []).find(x => x.id === task.accountId);
                appendRecordPinnedComment(row, {
                  text: task.commentText,
                  status,
                  error: pinRes.pinned ? '' : (pinRes.error || pinRes.message || ''),
                  at: pinStamp,
                  accountId: task.accountId || '',
                  accountName: accObj?.name || accObj?.email || '',
                  source: 'manual_pin',
                });
              }
            });
            if (pinOk) {
              // V8.1.96: 置顶留言完成后自然缓停数秒再关闭浏览器，避免立刻关窗显得不自然
              const lingerMs = (Number(pinRes?.lingerMs) >= 4000)
                ? (2500 + Math.floor(Math.random() * 2500))
                : randomPinCommentLingerMs();
              await step(task, page, `置顶留言已生效，缓停 ${Math.max(1, Math.round(lingerMs / 1000))} 秒后再关闭浏览器…`);
              await sleep(lingerMs);
              pinFinalPatch = { status: 'succeeded', completed: 1, message: pinRes.message || '已自动发表并置顶留言' };
            } else {
              pinFinalPatch = { status: 'failed', completed: 1, message: pinRes.error || '自动置顶留言失败' };
            }
          } catch (pinErr) {
            if (pinErr instanceof TaskCanceled) throw pinErr;
            const errMsg = (pinErr && pinErr.userMessage ? String(pinErr.userMessage) : safeError(pinErr)).slice(0, 300);
            store.update('记录置顶留言失败', s => {
              const row = (s.records || []).find(r => r.id === rec.id);
              if (row) { row.pinnedCommentText = task.commentText; row.pinnedCommentStatus = 'failed'; row.pinnedCommentError = errMsg; row.pinnedCommentAt = stamp(); }
            });
            pinFinalPatch = { status: 'failed', completed: 1, message: '置顶留言失败：' + errMsg };
          } finally {
            await step(task, page, pinOk ? '置顶留言完成，正在自动关闭浏览器…' : '置顶留言结束，正在自动关闭浏览器…').catch(() => {});
            await maybeClosePostEditBrowser(task).catch(() => {});
            if (pinFinalPatch) change(task, pinFinalPatch);
          }
        }
      }
      else if (task.type === 'publish') {
        await preparePost(task, task.jobId, task.submit);
        // V8.1.11 (P0-3/P0-4): 关闭浏览器也是一个记账阶段, 与
        // 发布阶段序列同一口径; 关闭结果取 deriveCloseResult
        // (最终值优先, 'closing' 是未完成的临时值, 不能当结果)。
        const stages = createPublishStageTracker({task, jobId: task.jobId, logger});
        stages.enter('close-browser');
        await maybeAutoClosePostBrowser(task);
        const closeResult = deriveCloseResult(task);
        stages.exit('close-browser', closeResult !== 'failed', {closeResult});
        // V8.1.8: 关闭步骤完成后才算任务实际结束 —— intervalBaseAt
        // (同专页间隔起算点) 在这里写, 不是链接写入时。关闭结果:
        // closed / kept:<原因> / failed (决定关但没关掉) / no-context。
        finalizePublishTaskEnd(task, closeResult);
      }
      if (!TERMINAL.has(task.status)) change(task, {status: 'succeeded', completed: task.total});
    } catch (err) {
      const status = err instanceof TaskCanceled ? 'canceled' : err instanceof UserActionError && err.code === 'needs_user' ? 'needs_user' : 'failed';
      const message = safeError(err);
      task.errorId='error_'+crypto.randomUUID();
      task.errorDetail=(logger?.clean || redact)(err?.stack || err?.message || String(err)).slice(0,8000);
      const live = task.jobId ? state().jobs.find(j => j.id === task.jobId) : null;
      // V8.1.11 (P0-3): 用真实提交状态机判定是否提交过, 不再只看
      // submissionAttempted 标记; 当前未正常退出的阶段记一条失败
      // 记录进阶段日志, 供诊断 (阶段名、时间、失败原因)。
      const submission = task.type === 'publish' ? resolveSubmissionState({task, job: live}) : {state: 'not-submitted', confirmed: false};
      // task.publishStage 是 tracker 写下的对象 {current, startedAt,
      // startedMs}; 异常中断时 current 就是卡住的阶段名。
      const failedStage = task.publishStage?.current || null;
      if (failedStage) {
        (task.publishStageLog = task.publishStageLog || []).push({stage: failedStage, ok: false, at: stamp(), error: message.slice(0, 200)});
        task.publishStage = {current: '', startedAt: '', startedMs: 0};
      }
      if (logger?.logErrorDetailed) logger.logErrorDetailed({event:'浏览器任务失败',errorId:task.errorId,taskId:task.id,jobId:task.jobId||null,phase:task.currentStep||null,accountId:task.accountId||null,pageId:live?.page||null,groupId:live?.target&&live.target!=='@page'?live.target:null,currentUrl:null,linkType:task.type==='publish'?'post':null,browserState:null,expected:task.type==='publish'?'按计划发布并确认链接':'任务按步骤完成',actual:message,sourceFile:'src/main/browser.cjs',sourceFunction:'runTask',submissionState:submission.state,publishStage:failedStage,stack:task.errorDetail,screenshot:null,submitted:submission.confirmed,linkSaved:live?.status==='posted'||null,writtenToDb:live?.status==='posted'||null,message:message});
      else logger?.error('浏览器任务失败 '+task.errorId,JSON.stringify({taskId:task.id,jobId:task.jobId,accountId:task.accountId,type:task.type,step:task.currentStep,errorClass:err?.name||'Error',errorCode:err?.code||'',submissionAttempted:!!(task.submissionAttempted||live?.submissionAttemptedAt),jobStatus:live?.status||'',detail:task.errorDetail.slice(0,6500)}));
      if (task.type === 'publish' && live && live.status !== 'posted') {
        if(submission.confirmed) { setJob(task.jobId,{status:'needs_review',error:'提交结果或保存状态待核查；不会自动重发。错误编号：'+task.errorId+'；'+message}); registerReviewWindow(task.jobId, {accountId: task.postingAccountId || task.accountId, url: ''}); }
        // V8.1.11 (P0-3): 确认尚未提交的失败记 failed + 明确原因,
        // 可重新安排 —— 旧的 paused 会让任务看起来“只是暂停了”,
        // 与“提交前失败”口径不一致。用户主动取消 (TaskCanceled)
        // 不是失败, 仍记 paused (旧口径, 可恢复/重排); awaiting_review
        // / needs_review 的任务 (草稿已备好待人工) 不动, 仍由人工处理。
        else if(!['awaiting_review','needs_review'].includes(live.status)) {
          // V8.1.33: 提交前失败（且非人工取消）时，若配置开启了失败换号重试且同专页存在
          // 其他可正常发帖的健康绑定账号，自动排入倒计时并切换至成功发帖账号重试，不搁置不管。
          const sCur = state();
          const retryCfg = resolveFailedJobRetrySettings(sCur.settings || {});
          const failedAccId = task.postingAccountId || task.accountId || live.account || '';
          const prevFailed = Array.isArray(live.failedAccounts) ? live.failedAccounts : [];
          const excludeIds = [...new Set([...prevFailed, failedAccId].filter(Boolean))];
          const canScheduleRetry = !(err instanceof TaskCanceled)
            && retryCfg.enabled
            && (Number(live.retryCount) || 0) < retryCfg.maxRetries
            && isRetryablePublishFailure(live, message);
          const healthyAlternatives = canScheduleRetry
            ? rankHealthyAccountsForPage(live.page, sCur, {excludeAccountIds: excludeIds})
            : [];
          if (healthyAlternatives.length) {
            const chosen = healthyAlternatives[0];
            const oldAccName = (sCur.accounts || []).find(x => x.id === failedAccId)?.name || failedAccId || '原账号';
            const nowMs = clock();
            const nowIso = new Date(nowMs).toISOString();
            const retryAt = new Date(nowMs + retryCfg.delayMinutes * 60000).toISOString();
            setJob(task.jobId, {
              status: 'waiting_interval',
              retryPending: true,
              retryAt,
              delayUntil: retryAt,
              armedAt: live.armedAt || nowIso,
              overdueAckAt: nowIso,
              retryCount: (Number(live.retryCount) || 0) + 1,
              failedAccounts: excludeIds,
              account: chosen.id,
              accounts: healthyAlternatives.map(x => x.id),
              lastFailureError: message.slice(0, 220),
              delayReason: `失败换号重试倒计时：原账号「${oldAccName}」发帖失败，${retryAt} 后自动换用可正常发帖账号「${chosen.name || chosen.id}」继续发帖`,
              error: '',
            }, '失败排帖进入换号重试倒计时');
            logger?.info('失败排帖已进入换号重试倒计时', JSON.stringify({taskId: task.id, jobId: task.jobId, fromAccount: failedAccId, toAccount: chosen.id, toAccountName: chosen.name || chosen.id, retryAt, retryDelayMinutes: retryCfg.delayMinutes, retryCount: (Number(live.retryCount) || 0) + 1, sourceFile: 'src/main/browser.cjs', sourceFunction: 'runTask'}));
          } else {
            setJob(task.jobId,{status: err instanceof TaskCanceled ? 'paused' : 'failed', retryPending: false, retryAt: '', failedAccounts: excludeIds, error:message+'；错误编号：'+task.errorId});
          }
        }
      }
      // A failed or canceled recheck never republishes and never invents a
      // link: the job goes back to needs_review for manual review, exactly
      // as domain.failRecheck does on the dispatch path.
      if (task.type === 'recheck-link' && live && live.status === 'rechecking') setJob(task.jobId,{status:'needs_review',error:'重新核查未找到可确认的帖文链接，已保留待核查状态，不会重发。错误编号：'+task.errorId+'；'+message});
      if (task.type === 'nurture-post' && task.nurtureJobId) {
        updateNurtureJobRow(task.nurtureJobId, {status: err instanceof TaskCanceled ? 'paused' : 'failed', error: message.slice(0, 350)});
        updateNurtureStat(task.accountId, {lastStatus: '发帖异常：' + message.slice(0, 80)});
      }
      if (task.type === 'nurture-browse' && task.accountId) {
        updateNurtureStat(task.accountId, {lastStatus: err instanceof TaskCanceled ? '养号已手动停止' : ('养号异常：' + message.slice(0, 80))});
      }
      if (task.type === 'login' || task.type === 'login-all') { try { if (task.accountId) updateAccount(task.accountId, {status, message, verified: false}); } catch {} }
      change(task, {status: submission.confirmed ? 'needs_user' : status, message});
      // V8.1.11 (P0-4): 发布任务即使抛错也要走完收尾 —— 已提交的
      // 任务写 intervalBaseAt (下一条同专页任务从它起算); 未提交
      // 的任务也按诊断设置关浏览器, 不永久占资源。例外: 本任务
      // 已在编辑器里填好草稿 (draftPages 有登记) 时不关 —— 草稿
      // 是未保存的人工可续操作, 关掉就丢了, 留给用户在窗口里手
      // 动提交或丢弃; 这时也不写 intervalBaseAt (什么都没提交)。
      if (task.type === 'publish') {
        const liveNow = task.jobId ? state().jobs.find(j => j.id === task.jobId) : null;
        if (liveNow?.status !== 'awaiting_review') draftPages.delete(task.jobId);
        try { if (!draftPages.has(task.jobId)) await maybeAutoClosePostBrowser(task); } catch {}
        if (submission.confirmed) finalizePublishTaskEnd(task, deriveCloseResult(task));
      }
      // V8.1.23: 重新核查链接失败也要关闭它打开的标签页 / 浏览器。
      if (task.type === 'recheck-link') { try { await maybeAutoClosePostBrowser(task); } catch {} }
    }
    } finally { clearInterval(heartbeat); }
  }
  // The pump is the only place tasks leave the queue. It spawns up to
  // maxBrowsers concurrent runners; each runner releases its slot in a
  // `finally` (the single release exit) and re-pumps. tryAcquire() is
  // synchronous, so two pumps can never start the same task, and a
  // blocked head never stalls runnable tasks behind it.
  function pump() {
    if (stopped) return;
    refreshQueueLimit();
    while (inFlightTasks.size < queue.maxBrowsers) {
      const entry = queue.tryAcquire();
      if (!entry) return;
      const task = tasks.get(entry.taskId);
      if (!task || task.status !== 'queued') { queue.discard(entry.taskId); continue; }
      const flight = runTask(task).catch(e => { change(task, {status: 'failed', message: safeError(e)}); })
        .finally(() => {
          inFlightTasks.delete(flight);
          const released = queue.release(entry.taskId);
          logger?.info('浏览器任务释放并发名额', JSON.stringify({taskId: entry.taskId, released, running: queue.status().running, waiting: queue.status().waiting, sourceFile: 'src/main/browser.cjs', sourceFunction: 'pump'}));
          pump();
          if (['publish', 'nurture-browse', 'nurture-post', 'create-page', 'edit-post', 'recheck-link'].includes(task.type) && typeof onTaskDone === 'function') {
            try { onTaskDone(task); } catch {}
          }
        });
      inFlightTasks.add(flight);
    }
  }
  function startFastTask(task) {
    if (stopped || !task || task.status !== 'queued') return;
    const flight = runTask(task).catch(e => { change(task, {status: 'failed', message: safeError(e)}); })
      .finally(() => { inFlightFast.delete(flight); });
    inFlightFast.add(flight);
  }
  function startWorker() { pump(); }
  function submit(type, accountId, details = {}) {
    if (stopped) throw new UserActionError('浏览器服务已关闭。');
    const accountIds = (details.accountIds || [accountId]).filter(Boolean);
    // V8.1.12 B 路：采集不再有“无账号后台匿名”路径，账号必选。
    if (!accountIds.length) throw new UserActionError('请先选择账号。');
    for (const id of accountIds) account(id);
    const duplicate = [...tasks.values()].find(t => RUNNING.has(t.status) && t.type === type && (
      (['publish','recover-link','recheck-link'].includes(type) && t.jobId === details.jobId) ||
      (type === 'create-page' && details.createJobId && t.createJobId === details.createJobId) ||
      (type === 'edit-post' && details.editId && t.editId === details.editId) ||
      (type === 'nurture-post' && t.nurtureJobId === details.nurtureJobId) ||
      (['login','capture-avatar','list-identities','nurture-browse'].includes(type) && t.accountId === accountId)));
    if (duplicate) return {taskId: duplicate.id, alreadyQueued: true};
    const isImmediate = details.immediate === true;
    const waitingCap = Math.max(500, queue.maxBrowsers * 3);
    if (!isImmediate && queue.waitingCount() >= waitingCap) throw new UserActionError('浏览器任务队列已满，请等待已有任务完成。');
    // V8.1.29: publish 任务只锁定当前选定的主执行账号 [accountId]，不再把整条
    // 备用账号链全部锁死，避免同专页多浏览器并发或不同专页共享备用账号时互相卡死。
    let exclusiveIds = accountIds;
    if (type === 'publish') exclusiveIds = [accountId].filter(Boolean);
    const id = 'task_' + crypto.randomUUID(), task = {id, taskId: id, type, accountId, ...details, accountIds: exclusiveIds, status: 'queued', created: stamp(), updated: stamp(), completed: 0,
      total: details.recordIds?.length || details.accountIds?.length || 1, results: [], steps: [], message: isImmediate ? '正在立即打开浏览器处理…' : '任务已排队', cancelRequested: false};
    tasks.set(id, task);
    const completed = [...tasks.values()].filter(t => TERMINAL.has(t.status)); while (tasks.size > 200 && completed.length) tasks.delete(completed.shift().id);
    if (isImmediate) {
      logger?.info('浏览器极速任务启动', JSON.stringify({taskId: id, type, accountId, jobId: details.jobId, immediate: true}));
      notify(task);
      queueMicrotask(() => startFastTask(task));
      return {taskId: id, immediate: true};
    }
    const enqueued = queue.enqueue(id, exclusiveIds, {type});
    logger?.info('浏览器任务排队', JSON.stringify({taskId:id,type,accountId,jobId:details.jobId,position:enqueued.position}));
    notify(task); queueMicrotask(startWorker); return {taskId: id};
  }
  const service = {
    login(id) { return submit('login', id); },
    loginAll(ids) { ids = [...new Set(ids || state().accounts.map(a => a.id))]; return submit('login-all', ids[0] || '', {accountIds: ids}); },
    open(id, url = 'https://www.facebook.com/') { if (!officialFacebookURL(url, true)) throw new UserActionError('只能打开 Facebook 官方 HTTPS 页面。'); return submit('open', id, {url}); },
    switchIdentity(id, pageId = '') { account(id); if (pageId && !state().pages.some(p => p.id === pageId)) throw new UserActionError('要切换的专页不存在。'); return submit('switch-identity', id, {pageId: pageId || ''}); },
    refreshIdentities(id){account(id);return submit('list-identities',id);},
    switchAvailableIdentity(id,identityKey){const a=account(id);if(!a.availableIdentities?.some(x=>x.key===identityKey))throw new UserActionError('请先刷新该账号的 Facebook 身份列表。');return submit('switch-identity',id,{identityKey});},
    captureAccountAvatar(id) { return submit('capture-avatar', id); },
    createFacebookPage(id, spec = {}) {
      const a = account(id);
      if (a.cooldown === true || a.status === 'account_restricted' || a.status === 'disabled' || a.status === 'banned') {
        throw new UserActionError(`账号“${a.name || a.id}”处于受限冷却期，不会自动建专页；请先人工确认后再恢复账号。`);
      }
      const createJobId = String(spec?.createJobId || '').trim() || ('pgcreate_' + crypto.randomUUID());
      return submit('create-page', id, { createJobId, pageSpec: { name: String(spec?.name || '').trim(), category: String(spec?.category || '').trim(), bio: String(spec?.bio || '').trim(), avatarUrl: String(spec?.avatarUrl || '').trim(), coverUrl: String(spec?.coverUrl || '').trim() } });
    },
    editPost(editId, { accountId = '', silent = undefined } = {}) {
      const s = state();
      const row = (s.postEdits || []).find(e => e.id === editId);
      if (!row) throw new UserActionError('改帖记录不存在。');
      const aid = String(accountId || row.accountId || '').trim();
      const a = account(aid);
      if (a.cooldown === true || a.status === 'account_restricted' || a.status === 'disabled' || a.status === 'banned') {
        throw new UserActionError(`账号“${a.name || a.id}”处于受限冷却期，不会自动改帖；请先恢复账号或改选其他账号。`);
      }
      const editSilent = typeof silent === 'boolean' ? silent : (s.settings?.editPostSilent === true);
      return submit('edit-post', aid, { editId: row.id, recordId: row.recordId, pageId: row.pageId, link: row.link, editSilent });
    },
    // V8.1.94: 从「发布记录与采集」一键立即为已发帖文补发置顶留言（无倒计时，直走手机端模拟发表并置顶）
    pinCommentOnRecord(recordId, { commentText = '', accountId = '' } = {}) {
      const s = state();
      const rec = (s.records || []).find(r => r.id === String(recordId || '').trim());
      if (!rec || !rec.link) throw new UserActionError('发布记录不存在或缺少真实帖文链接。');
      const cleanComment = String(commentText || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
      if (!cleanComment) throw new UserActionError('请输入要置顶的留言内容。');
      const isHealthy = a => a && a.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(a.status || ''));
      let chosenId = String(accountId || '').trim();
      if (!chosenId) {
        const origAcc = rec.account ? (s.accounts || []).find(a => a.id === rec.account) : null;
        if (isHealthy(origAcc)) chosenId = origAcc.id;
      }
      if (!chosenId) {
        const ranked = rankHealthyAccountsForPage(rec.page, s);
        const healthyRanked = ranked.find(isHealthy);
        if (healthyRanked) chosenId = healthyRanked.id;
      }
      if (!chosenId) throw new UserActionError('该专页暂无可用的健康绑定账号，请先检查账号状态或在「专页与账号绑定」中添加账号。');
      const a = account(chosenId);
      if (!isHealthy(a)) {
        throw new UserActionError(`账号“${a.name || a.id}”处于受限冷却期，无法执行置顶留言；请恢复账号或改选其他账号。`);
      }
      return submit('pin-comment', chosenId, { recordId: rec.id, pageId: rec.page, link: rec.link, commentText: cleanComment });
    },
    // V8.1.30 / V8.1.32: 个人号养号中心专用浏览器任务入口（自动跳过受限冷却期账号）
    nurtureAccount(id, options = {}) {
      const a = account(id);
      if (a.cooldown === true || a.status === 'account_restricted' || a.status === 'disabled' || a.status === 'banned') {
        throw new UserActionError(`账号“${a.name || a.id}”处于受限冷却期，已暂停发帖与养号；请先人工确认后再点击“恢复账号”。`);
      }
      return submit('nurture-browse', id, {nurtureOptions: {...options}});
    },
    nurtureAccounts(ids = [], options = {}) {
      const clean = [...new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '').trim()).filter(Boolean))];
      if (!clean.length) throw new UserActionError('请先勾选至少一个账号再开始养号。');
      const s = state();
      const started = [], skippedCooldown = [];
      for (const id of clean) {
        const a = (s.accounts || []).find(x => x.id === id);
        if (a && (a.cooldown === true || a.status === 'account_restricted' || a.status === 'disabled' || a.status === 'banned')) {
          skippedCooldown.push(id);
          continue;
        }
        started.push({accountId: id, ...submit('nurture-browse', id, {nurtureOptions: {source: 'manual', ignoreWindow: true, ...options}})});
      }
      if (!started.length && skippedCooldown.length) {
        throw new UserActionError('所选账号均处于受限冷却期，不会自动启动；请先在账号管理或养号控制台点击“恢复账号”。');
      }
      return {started, count: started.length, skippedCooldown: skippedCooldown.length};
    },
    publishNurtureJob(nurtureJobId) {
      const jid = String(nurtureJobId || '').trim();
      const s = state();
      const job = (s.nurture?.jobs || []).find(j => j.id === jid);
      if (!job) throw new UserActionError('养号排帖任务不存在。');
      if (['posted', 'canceled'].includes(job.status) || job.submissionAttemptedAt) throw new UserActionError('该养号排帖已发布或已提交，不会重发。');
      const acc = (s.accounts || []).find(x => x.id === job.account);
      if (acc && (acc.cooldown === true || acc.status === 'account_restricted' || acc.status === 'disabled' || acc.status === 'banned')) {
        throw new UserActionError(`账号“${acc.name || acc.id}”处于受限冷却期，不会启动发帖；请先手动恢复账号或更换其他账号。`);
      }
      return submit('nurture-post', job.account, {nurtureJobId: jid});
    },
    stopAllNurture() {
      const stoppedIds = [];
      for (const task of tasks.values()) {
        if (RUNNING.has(task.status) && (task.type === 'nurture-browse' || task.type === 'nurture-post')) {
          try { service.cancel(task.id, {force: true}); stoppedIds.push(task.id); } catch {}
        }
      }
      return {stopped: stoppedIds.length, taskIds: stoppedIds};
    },
    async syncBrowserVisibility(showBrowserWindow) {
      const wantHeadless = showBrowserWindow === false;
      const closedAccounts = [];
      for (const [accId, ctx] of [...contexts.entries()]) {
        if (contextHeadless.get(accId) === wantHeadless) continue;
        // 只立即关闭当前空闲（未在跑任务）的旧模式账号窗口；正在跑任务的账号会在下一次 contextFor 时自动按新模式重建。
        if (isAccountBusyInQueue(accId)) continue;
        cancelDelayedAutoClose(accId, 'visibility-mode-changed');
        activePages.delete(accId);
        try { await closeContextAndBrowser(ctx, {accountId: accId, phase: 'switch-visibility-mode'}); } catch {}
        if (contexts.get(accId) === ctx) contexts.delete(accId);
        contextHeadless.delete(accId);
        accountSessionState.delete(accId);
        accountActivatedAt.delete(String(accId));
        purgeRegistryForAccount(accId);
        closedAccounts.push(accId);
      }
      if (closedAccounts.length) {
        logger?.info('已按最新显示设置关闭旧模式空闲浏览器窗口', JSON.stringify({wantHeadless, closedAccounts, sourceFile: 'src/main/browser.cjs', sourceFunction: 'syncBrowserVisibility'}));
      }
      return {wantHeadless, closedAccounts};
    },
    async focus(id) {
      account(id); cancelDelayedAutoClose(id, 'user-focused'); let context = contexts.get(id);
      if (!context) throw new UserActionError('该账号没有正在运行的浏览器，请先点击“启动登录 / 验证”。');
      if (state().settings.showBrowserWindow === false) throw new UserActionError('浏览器目前是后台模式；请在配置中心开启“显示真实 Edge / Chrome 浏览器操作窗口”后再查看。');
      if (contextHeadless.get(id) === true) {
        if (isAccountBusyInQueue(id)) {
          throw new UserActionError('该账号当前任务启动时处于隐藏模式，正在执行中无法直接弹出；等待本条任务完成后，下一条任务将自动显示浏览器窗口。');
        }
        const prevUrl = (() => {
          try {
            const ps = context.pages().filter(p => !p.isClosed?.());
            const fb = ps.slice().reverse().find(p => officialFacebookURL(p.url()));
            return fb ? fb.url() : FACEBOOK_HOME_URL;
          } catch { return FACEBOOK_HOME_URL; }
        })();
        context = await contextFor(id, {allowDraft: true});
        const newPage = await getPage(context, {fresh: false, accountId: id, kind: 'open'});
        try { if (!officialFacebookURL(newPage.url())) await newPage.goto(prevUrl, {waitUntil: 'domcontentloaded', timeout: 30000}); } catch {}
        touchAccountWindow(id);
        await newPage.bringToFront();
        await showVisualStep(newPage, '已切换为可见浏览器窗口并置于最前面', state().settings);
        return {focused: true, relaunchedVisible: true};
      }
      const pages = context.pages().filter(p => !p.isClosed?.());
      const current = activePages.get(id);
      const page = pages.includes(current) ? current : pages[pages.length - 1];
      if (!page) throw new UserActionError('账号浏览器窗口已关闭，请重新启动登录。');
      touchAccountWindow(id);
      await page.bringToFront();
      await showVisualStep(page, '浏览器操作窗口已置于最前面', state().settings);
      return {focused: true};
    },
    hasOpenAccountWindow() {
      return listOpenAccountWindows().length > 0;
    },
    // V8.1.42: 将一批目标链接（如专页小组池勾选的全部小组）在上一个激活的已打开账号浏览器窗口中
    // 逐个新建标签页打开，并取消该窗口的空闲自动关闭倒计时，避免查看中途被关闭。
    async openUrlsInLastActiveWindow(urls = [], {accountId = ''} = {}) {
      const cleanUrls = [...new Set((Array.isArray(urls) ? urls : []).map(u => String(u || '').trim()).filter(u => u && officialFacebookURL(u, true)))].slice(0, 50);
      if (!cleanUrls.length) throw new UserActionError('没有可打开的有效 Facebook 链接。');
      const openList = listOpenAccountWindows();
      if (!openList.length) return {opened: 0, target: 'none'};
      const chosen = (accountId && openList.find(x => x.id === String(accountId))) || openList[0];
      cancelDelayedAutoClose(chosen.id, 'user-open-batch-urls');
      touchAccountWindow(chosen.id);
      const acc = (state().accounts || []).find(a => a.id === chosen.id);
      let opened = 0;
      let lastTab = null;
      for (let i = 0; i < cleanUrls.length; i++) {
        const url = cleanUrls[i];
        try {
          const tab = await chosen.ctx.newPage();
          opened += 1;
          lastTab = tab;
          if (i === 0) { try { await tab.bringToFront?.(); } catch {} }
          tab.goto(url, {waitUntil: 'domcontentloaded', timeout: 30000}).catch(() => {});
          if (i < cleanUrls.length - 1) await sleep(120);
        } catch (err) {
          logger?.error('批量打开小组标签页失败', err);
          if (isTargetClosedError(err)) break;
        }
      }
      if (lastTab) { try { await lastTab.bringToFront?.(); } catch {} }
      return {opened, target: 'account-browser', accountId: chosen.id, accountName: acc?.name || chosen.id};
    },
    collect(idOrIds, recordIds, options = {}) {
      // V8.1.12 B 路：采集账号必选，未选时明确提示，不静默跳过。
      // V8.1.33：发布记录与采集仅采集专页发帖，自动排除个人账号养号发帖。
      // V8.1.79：支持多选账号轮询分摊采集 + 后台静默采集（不弹浏览器窗口）。
      const accountIds = Array.isArray(idOrIds)
        ? [...new Set(idOrIds.map(x => String(x || '').trim()).filter(Boolean))]
        : (idOrIds ? [String(idOrIds).trim()] : []);
      if (!accountIds.length) throw new UserActionError('请先选择用于采集的 Facebook 账号。');
      const ids = [...new Set(recordIds || [])]; if (!ids.length || ids.length > 5000) throw new UserActionError('每次请选择 1–5000 条发布记录。');
      const sNow = state();
      const records = sNow.records || [];
      const pageOnlyIds = [];
      let skippedPersonal = 0;
      for (const key of ids) {
        const r = records.find(x => x.id === key);
        if (!r || !officialFacebookURL(r.link, true)) throw new UserActionError('所选记录缺少有效的 Facebook 帖文链接。');
        if (!isPagePublishRecord(r, sNow)) { skippedPersonal++; continue; }
        pageOnlyIds.push(key);
      }
      if (!pageOnlyIds.length) {
        throw new UserActionError('所选记录均为个人账号养号发帖；“发布记录与采集”仅采集专页发帖，不采集个人养号发帖。');
      }
      if (skippedPersonal > 0) {
        logger?.info('互动采集已跳过个人养号帖文', JSON.stringify({skippedPersonal, keptPageRecords: pageOnlyIds.length, sourceFile: 'src/main/browser.cjs', sourceFunction: 'collect'}));
      }
      const collectOptions = {
        range: options.range || 'all',
        silent: options.silent === true,
        auto: options.auto === true,
        autoFailover: options.autoFailover !== false,
      };
      if (accountIds.length === 1) {
        return submit('collect', accountIds[0], {recordIds: pageOnlyIds, collectOptions: {...collectOptions, fallbackAccountIds: []}});
      }
      const buckets = accountIds.map(() => []);
      pageOnlyIds.forEach((recId, idx) => buckets[idx % accountIds.length].push(recId));
      const submitted = [];
      accountIds.forEach((accId, idx) => {
        if (!buckets[idx].length) return;
        submitted.push(submit('collect', accId, {recordIds: buckets[idx], collectOptions: {...collectOptions, fallbackAccountIds: accountIds.filter(x => x !== accId)}}));
      });
      return {
        ...submitted[0],
        taskIds: submitted.map(x => x.taskId),
        accountCount: submitted.length,
        totalRecords: pageOnlyIds.length,
      };
    },
    // V8.1.12 B 路：单条采集测试（collect:test-single），复用账号
    // 浏览器单条逻辑，dryRun 只读不写库。
    async collectSingle(accountId, url) { return collectSingleViaAccount(accountId, url); },
    recoverLink(id) {
      const job=state().jobs.find(j=>j.id===id);
      if(!job||job.status!=='needs_review'||!job.submissionAttemptedAt)throw new UserActionError('仅已提交待核查任务可读取链接，不能用于启动发帖。');
      const accId = pickFastAccountForJob(job, true) || job.account;
      return submit('recover-link', accId, {jobId: id, immediate: true});
    },
    // Re-verify a submitted-but-unconfirmed job's link. Read-only: runs in the
    // immediate fast-lane (never waits behind publish queue) and never calls
    // prepare/submit, so the post cannot be published twice.
    recheckLink(id) {
      const job=state().jobs.find(j=>j.id===id);
      if(!job||!['needs_review','rechecking'].includes(job.status)||!job.submissionAttemptedAt)throw new UserActionError('仅已提交待核查的任务可以重新核查链接，不会重发。');
      const flipped=job.status==='needs_review';
      if(flipped)setJob(id,{status:'rechecking',error:'正在重新核查已提交帖文的链接，不会重发。'},'重新核查链接');
      const accId = pickFastAccountForJob(job, true) || job.account;
      try{return submit('recheck-link', accId, {jobId: id, immediate: true});}
      catch(e){if(flipped)setJob(id,{status:'needs_review',error:'重新核查未能启动，未重发。'},'重新核查排队失败');throw e;}
    },
    prepare(id, {submit: shouldSubmit = false, accountId: preferredAccountId = ''} = {}) {
      const {job, accounts} = jobResources(id);
      if (['posted', 'canceled', 'needs_review'].includes(job.status) || job.submissionAttemptedAt) throw new UserActionError('此任务已发布、已取消或已进入提交阶段，请核查实际结果，不能直接重发。');
      // V8.1.8: waiting_interval 也可手动准备 (非提交路径; 提交仍要求
      // armed/running, 见下一行, 调度器领取时会先置回 armed)。
      if (!['queued', 'paused', 'failed', 'armed', 'waiting_interval', 'awaiting_review'].includes(job.status)) throw new UserActionError('此任务当前不能重新准备。');
      if (shouldSubmit && (job.mode !== 'automatic' || !job.armedAt || !['armed', 'running'].includes(job.status))) throw new UserActionError('自动发布任务必须先明确启动。');
      const isCool = x => Boolean(x && (x.cooldown === true || x.status === 'account_restricted' || x.status === 'disabled' || x.status === 'banned'));
      const healthyJobAccounts = accounts.filter(x => !isCool(x));
      let chosenAccount = (preferredAccountId && healthyJobAccounts.some(x => x.id === preferredAccountId))
        ? preferredAccountId
        : (healthyJobAccounts[0]?.id || '');
      if (!chosenAccount) {
        const sCur = state();
        const pageHealthy = rankHealthyAccountsForPage(job.page, sCur);
        if (pageHealthy.length) {
          chosenAccount = pageHealthy[0].id;
          setJob(id, {account: chosenAccount, accounts: pageHealthy.map(x => x.id)}, '原账号受限冷却，自动转由同专页可正常发帖账号');
        } else {
          throw new UserActionError('该专页绑定的所有账号均处于受限冷却期，不会启动发帖；请先手动恢复账号或绑定其他正常账号。');
        }
      }
      const result = submit('publish', chosenAccount, {jobId: id, submit: !!shouldSubmit, preferredAccountId: chosenAccount});
      try { setJob(id, {status: 'running', error: ''}, '发布任务开始'); } catch (e) { service.cancel(result.taskId); throw e; }
      return result;
    },
    listTasks() { const pending = queue.status().waitingTasks.map(t => t.taskId); return [...tasks.values()].reverse().map(t => { const copy = clone(t); delete copy.url; delete copy.recordIds; delete copy.submit; if (t.status === 'queued') { if (t.immediate) { copy.queuePosition = 0; copy.message = '正在立即打开浏览器处理…'; } else { copy.queuePosition = pending.indexOf(t.id)+1; copy.message = '排队等待 · 第 ' + copy.queuePosition + ' 位'; } } return copy; }); },
    // V8.1.34: 向调度器暴露专页级“已热保活账号”和“刚满 3–4 帖需轮换账号”提示，
    // 实现紧挨排帖复用已开浏览器、满随机 2–5 帖自然切换同专页其他正常账号。
    getSessionHints(pageId) {
      const pid = String(pageId || '').trim();
      const warmAccountIds = [];
      for (const [accId, info] of accountSessionState.entries()) {
        if (pid && info.pageId && String(info.pageId) !== pid) continue;
        const ctx = contexts.get(accId);
        if (!ctx || isContextClosed(ctx)) continue;
        if ((info.postsInSession || 0) < (info.targetBurst || 3)) {
          warmAccountIds.push(accId);
        }
      }
      const rot = pid ? pageRotatedAccounts.get(pid) : null;
      const rotatedOutAccountIds = (rot && rot.remainingTurns > 0 && (clock() - (rot.rotatedAt || 0) < 4 * 3600 * 1000))
        ? [rot.accountId]
        : [];
      return {warmAccountIds, rotatedOutAccountIds};
    },
    queueStatus() { refreshQueueLimit(); return queue.status(); },
    // V8.1.6: 轻量资源采样, 供 IPC (diagnostics / 资源监控) 调用。
    // 实测值 (process.memoryUsage + os.freemem/totalmem + 队列状态
    // + 当前 context 数), 5 秒缓存一次, 不要高频采样。内存不足时
    // (可用 < 15% 或 < 512MB) 返回 warning, 不编造精确数字以外的
    // 内容 —— 所有数字都来自本次采样。
    resourceSnapshot() {
      const nowMs = clock();
      if (resourceCache.snapshot && nowMs - resourceCache.at < 5000) return resourceCache.snapshot;
      refreshQueueLimit();
      const snapshot = collectResourceSnapshot({queueStatus: queue.status(), contextCount: contexts.size});
      snapshot.residuals = [...closeResiduals];
      resourceCache = {at: nowMs, snapshot};
      return snapshot;
    },
    // V8.1.6: 浏览器存活快照 (只读列进程信息): 存活 context 数、
    // 账号列表、队列状态、关闭残留、待核查窗口登记。诊断快照用它
    // 核对“窗口关了但后台进程仍在跑”; 不杀用户其他程序的浏览器。
    browserSnapshot() {
      refreshQueueLimit();
      return {contexts: contexts.size, contextIds: [...contexts.keys()], browsers: contexts.size, queue: queue.status(), residuals: [...closeResiduals], reviewWindows: [...reviewWindows.entries()].map(([jobId, info]) => ({jobId, ...info})), pageOwnership: pageOwnershipSnapshot(), delayedCloseCount: delayedCloseTimers.size, delayedCloseAccounts: [...delayedCloseTimers.keys()]};
    },
    // V8.1.7: 标签页归属登记快照 (诊断用): 每项 {taskId, jobId,
    // accountId, kind, url, closed, registeredAt}。
    pageOwnership() { return pageOwnershipSnapshot(); },
    // V8.1.6: 待核查窗口的后续关闭钩子, 供 IPC 调用
    // (main.cjs 同事接线: browser:close-review-window)。
    // 只关登记在该任务上的独占浏览器: 有其他正在运行的同账号任务
    // 时不关 (返回 kept), 关完清除登记并立即释放账号锁与并发名额
    // (队列名额本来就已释放, 这里只清 context)。关闭失败记结构化
    // 诊断 (任务号、源码位置、原始异常), 不抛错改任务状态。
    async closeReviewWindow(jobId) {
      const info = reviewWindows.get(String(jobId || ''));
      if (!info) return {closed: false, reason: 'no-review-window'};
      const running = queue.status().runningTasks.some(t => (t.accountIds || []).includes(info.accountId));
      if (running) return {closed: false, reason: 'account-busy'};
      try {
        // V8.1.7: 先关登记为 review 的本任务标签页, 再关整个
        // context (V8.1.6 行为: 只关登记在该任务上的独占浏览器)。
        // 队列名额在任务结束时已由 pump 的 finally 释放, 这里只
        // 清 context 与登记, 并记日志说明不再占并发名额。
        const context = contexts.get(info.accountId);
        if (context && !isContextClosed(context)) {
          const reviewPages = [...pageRegistry.values()].filter(e => e.kind === 'review' && e.accountId === info.accountId).map(e => e.page);
          await closeTaskPages(reviewPages, {task: null, accountId: info.accountId, phase: 'close-review-window'});
        }
        await closeContextOnly(info.accountId);
        reviewWindows.delete(String(jobId));
        for (const task of tasks.values()) if (task.jobId === jobId) delete task.reviewWindow;
        logger?.info('待核查窗口已关闭', JSON.stringify({jobId, accountId: info.accountId, url: info.url, queueReleasedAlready: true, queue: queue.status(), sourceFile: 'src/main/browser.cjs', sourceFunction: 'closeReviewWindow'}));
        return {closed: true, reason: 'ok'};
      } catch (error) {
        logDiagnosis(logger, {event: '关闭待核查窗口失败', taskId: null, jobId, phase: 'close-review-window', reason: String(error?.message || error).slice(0, 400), accountId: info.accountId, expected: '关闭待核查窗口并释放浏览器', actual: String(error?.message || error).slice(0, 400), sourceFile: 'src/main/browser.cjs', stack: String(error?.stack || error || '').slice(0, 3500), message: '关闭待核查窗口失败: ' + String(error?.message || error).slice(0, 200)});
        return {closed: false, reason: 'close-failed'};
      }
    },
    // V8.1.6: 登记待核查窗口 (IPC/测试用; 任务流程内部直接调
    // registerReviewWindow)。返回登记信息或 null。
    registerReviewWindow(jobId, info = {}) { return registerReviewWindow(jobId, info); },
    // V8.1.8: 提前完成人工等待 (发布前预览 / 发布后人工查看共用)。
    // 任务详情 / 任务中心的“完成预览”按钮走 jobs:finish-preview IPC
    // (main.cjs + preload.cjs 接线见 /tmp/v818-laneB-notes.md, 由总
    // 协调集成)。无等待中的任务返回 {finished:false, reason:'no-manual-wait'}。
    finishManualWait(taskId) {
      const result = manualWaiter.finish(taskId);
      if (result.finished) logger?.info('人工等待提前完成', JSON.stringify({taskId: String(taskId || ''), kind: result.kind, sourceFile: 'src/main/browser.cjs', sourceFunction: 'finishManualWait'}));
      return {taskId: String(taskId || ''), ...result};
    },
    finishPreview(taskId) { return service.finishManualWait(taskId); },
    cancel(id, {force = false} = {}) {
      const task = tasks.get(id); if (!task) throw new UserActionError('任务不存在。');
      if (!RUNNING.has(task.status)) return {taskId: id, status: task.status};
      task.cancelRequested = true;
      if (task.status === 'queued') { queue.cancelWaiting(id); change(task, {status: 'canceled', message: '任务已取消'}); if (task.type === 'publish') setJob(task.jobId, {status: 'paused', error: '启动前取消'}); if (task.type === 'recheck-link') setJob(task.jobId, {status: 'needs_review', error: '重新核查已取消，未重发。'}); }
      else {
        change(task, {message: task.submissionAttempted ? '正在停止；已提交的帖文需要核查，不能撤回' : (force || task.type === 'collect' ? '已强制暂停，正在中断当前页面操作…' : '正在停止当前任务')});
        // V8.1.15: 采集任务或用户点强制暂停（且未进入发布提交边界）时，立即关闭该任务持有的非草稿标签页，
        // 立刻打断挂起的登录/跳转等待，不等 45–60 秒超时。
        if (!task.submissionAttempted && (force || task.type === 'collect')) {
          const owned = [...pageRegistry.values()].filter(e => e.taskId === id && e.page && !isPageClosed(e.page) && ![...draftPages.values()].some(d => d.page === e.page));
          for (const entry of owned) {
            try { entry.page.close().catch(() => {}); } catch {}
          }
          if (!owned.length && task.accountId) {
            const active = activePages.get(task.accountId);
            if (active && !isPageClosed(active) && ![...draftPages.values()].some(d => d.page === active)) {
              try { active.close().catch(() => {}); } catch {}
            }
          }
        }
      }
      return {taskId: id, status: task.status};
    },
    isAccountBusy(id) { return isAccountBusyInQueue(id); },
    // V8.1.56: 通过 Playwright 官方 context.addCookies() 将用户从 Chrome 导出的
    // Facebook Cookie 直接写入软件独立账号目录（profiles/account-<hash>）并落地持久化。
    // 彻底绕开新版 Windows Chrome (127/136+) 默认目录 App-Bound Encryption (v20) 限制，
    // 无需重输密码或二步验证，导入后 FB 直接在线且永久保存在软件自己的账号目录中。
    async importCookies(id, rawInput, {openAfter = true, verify = true} = {}) {
      const acc = account(id);
      if (isAccountBusyInQueue(id)) {
        throw new UserActionError('该账号当前正在执行浏览器任务，请等待任务结束或先暂停后再导入 Cookie。');
      }
      const parsed = parseFacebookCookies(rawInput);
      const context = await contextFor(id, {allowDraft: true, bypassCap: true});
      if (typeof context.clearCookies === 'function') {
        try { await context.clearCookies({domain: 'facebook.com'}); } catch {}
      }
      await context.addCookies(parsed.cookies);
      let verified = false;
      let status = 'verified';
      let message = `已成功写入 ${parsed.cookies.length} 条 Facebook Cookie 到软件独立账号目录。`;
      let identityMatched = null;
      if (verify !== false) {
        const page = await getPage(context, {fresh: false, accountId: id, kind: 'open'});
        try {
          await page.goto(FACEBOOK_HOME_URL, {waitUntil: 'domcontentloaded', timeout: 45000});
          await sleep(1200);
          const inspected = await inspectLogin(page, acc.fbid || parsed.cUser).catch(() => null);
          const liveCookies = await context.cookies('https://www.facebook.com').catch(() => []);
          const liveCUser = String(liveCookies.find(c => c.name === 'c_user')?.value || '').trim();
          const curUrl = pageUrlOf(page);
          const onLoginOrCheckpoint = /\/(?:login|checkpoint|recover)(?:\/|$|\?)/i.test(curUrl);
          if (inspected?.state === 'account_restricted') {
            verified = false;
            status = 'account_restricted';
            message = inspected.message || 'Facebook 提示该账号受限或需要身份确认，请在打开的浏览器窗口中查看。';
          } else if (inspected?.state === 'logged_in' || (liveCUser && !onLoginOrCheckpoint && inspected?.state !== 'login' && inspected?.state !== 'checkpoint')) {
            verified = true;
            status = 'verified';
            identityMatched = Boolean(liveCUser && (!acc.fbid || liveCUser === String(acc.fbid)));
            message = `Cookie 导入成功并验证在线（FB ID: ${liveCUser || parsed.cUser}），以后打开无需重新登录。`;
          } else {
            verified = false;
            status = 'needs_user';
            message = inspected?.message || 'Cookie 已写入软件独立目录，但 Facebook 显示需要重新登录或安全验证（可能该 Cookie 已失效或被退出登录）。';
          }
          if (openAfter && state().settings.showBrowserWindow !== false) {
            touchAccountWindow(id);
            await page.bringToFront().catch(() => {});
            await showVisualStep(page, verified ? 'Cookie 导入成功：Facebook 已在线，无需重新登录' : 'Cookie 已写入：请查看当前 Facebook 页面提示', state().settings);
          }
        } catch (err) {
          if (isTargetClosedError(err)) {
            verified = false;
            status = 'needs_user';
            message = 'Cookie 已写入软件独立目录，但验证过程中浏览器窗口被关闭。';
          } else {
            throw err;
          }
        }
      } else {
        verified = true;
        status = 'verified';
        identityMatched = !acc.fbid || String(acc.fbid) === parsed.cUser;
      }
      store.update('导入 Facebook 登录会话', s => {
        const row = s.accounts.find(a => a.id === id);
        if (!row) return;
        if (!row.fbid && parsed.cUser) row.fbid = parsed.cUser;
        row.sessionImportedAt = stamp();
      });
      updateAccount(id, {verified, status, message, identityMatched});
      if (!openAfter) {
        try {
          activePages.delete(id);
          await closeContextAndBrowser(context, {accountId: id, phase: 'cookie-import-close'});
          if (contexts.get(id) === context) contexts.delete(id);
          contextHeadless.delete(id);
          purgeRegistryForAccount(id);
        } catch {}
      }
      logger?.info('导入 Facebook Cookie 完成', JSON.stringify({
        accountId: id,
        format: parsed.format,
        cookieCount: parsed.cookies.length,
        skippedNonFacebook: parsed.skippedNonFacebook,
        skippedExpired: parsed.skippedExpired,
        verified,
        openAfter: Boolean(openAfter),
        sourceFile: 'src/main/browser.cjs',
        sourceFunction: 'importCookies',
      }));
      return {
        imported: true,
        accountId: id,
        fbid: parsed.cUser,
        cookieCount: parsed.cookies.length,
        format: parsed.format,
        skippedNonFacebook: parsed.skippedNonFacebook,
        skippedExpired: parsed.skippedExpired,
        verified,
        status,
        message,
        profileDir: profilePath(dataDir, id),
      };
    },
    // V8.1.87: 安全 MCP 浏览器控制桥接（仅供本地 Muse MCP Server 调用，严格限定 Facebook 官方域名，严禁访问本地文件与 Cookie 明文）
    async openMcpBrowserSession(id, startUrl = FACEBOOK_HOME_URL) {
      const acc = account(id);
      const { context, page } = await openAccountPage(id, { allowDraft: true, fresh: false, kind: 'mcp' });
      const targetUrl = String(startUrl || FACEBOOK_HOME_URL).trim();
      if (targetUrl) {
        const cur = pageUrlOf(page);
        if (!cur || cur === 'about:blank' || (targetUrl !== FACEBOOK_HOME_URL && cur !== targetUrl)) {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleep(1200);
        }
      }
      const cUser = await identityCookieId(context).catch(() => '');
      return { accountId: acc.id, accountName: acc.name || acc.id, context, page, url: pageUrlOf(page), actingId: cUser };
    },
    async getMcpActingIdentity(id) {
      const ctx = contexts.get(id);
      if (!ctx || isContextClosed(ctx)) return { open: false, actingId: '', actingName: '' };
      const iUser = await identityCookieId(ctx).catch(() => '');
      const sNow = state();
      const matchedPage = (sNow.pages || []).find(p => String(p.id) === String(iUser));
      return { open: true, actingId: iUser || '', actingName: matchedPage?.name || '', isPage: Boolean(matchedPage) };
    },
    async switchMcpPageIdentity(id, pageId) {
      const acc = account(id);
      const sNow = state();
      const pageEntity = (sNow.pages || []).find(p => String(p.id) === String(pageId)) || { id: String(pageId || ''), name: String(pageId || '') };
      const { context, page } = await openAccountPage(id, { allowDraft: true, fresh: false, kind: 'mcp' });
      const sw = await ensurePageIdentity(page, context, pageEntity, { id: 'mcp-switch', accountId: acc.id, type: 'mcp' });
      const actingId = await identityCookieId(context).catch(() => '');
      return { ok: Boolean(sw?.verified), verified: Boolean(sw?.verified), pageId: pageEntity.id, pageName: pageEntity.name, actingId, message: sw?.message || '' };
    },
    async editPostViaMcp({ accountId: id, postUrl, newCaption, pageId = '' }) {
      const acc = account(id);
      const sNow = state();
      const rec = (sNow.records || []).find(r => r && r.link && String(r.link).replace(/\/+$/, '') === String(postUrl || '').trim().replace(/\/+$/, '')) || null;
      const targetPageId = String(pageId || rec?.page || '').trim();
      const pageEntity = targetPageId ? ((sNow.pages || []).find(p => String(p.id) === targetPageId) || { id: targetPageId, name: targetPageId }) : null;
      const { context, page } = await openAccountPage(id, { allowDraft: true, fresh: false, kind: 'mcp' });
      const dummyTask = { id: 'mcp_edit_' + crypto.randomUUID().slice(0, 8), accountId: acc.id, type: 'edit-post' };
      const res = await editFacebookPostInBrowser({
        page,
        context,
        link: postUrl,
        newCaption,
        pageEntity,
        account: acc,
        ensurePageIdentity,
        identityCookieId,
        readLiveMetrics: readPostMetricsOnCurrentPage,
        captionsMatch,
        ai: null, // 由 MCP 外部 Muse 自己接手，不递归回呼网页 Muse！
        store,
        settings: sNow.settings,
        locateTargetWithAI,
        clickCoordinatesVisibly,
        task: dummyTask,
        step: async () => {},
        logger,
        sleep,
      });
      if (res?.ok && rec?.id) {
        const executedAt = res.executedAt || stamp();
        store.update('记录 MCP 改帖成功', s => {
          const targetRec = (s.records || []).find(r => r.id === rec.id);
          if (targetRec) {
            targetRec.currentCaption = newCaption;
            targetRec.lastEditedAt = executedAt;
          }
        });
      }
      return { ...res, currentUrl: pageUrlOf(page) };
    },
    async collectMetricsViaMcp({ accountId: id, postUrl }) {
      const { page } = await openAccountPage(id, { allowDraft: true, fresh: false, kind: 'mcp' });
      if (pageUrlOf(page) !== postUrl) {
        await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(2200);
      }
      const live = await readPostMetricsOnCurrentPage(page).catch(() => null);
      return { ok: Boolean(live), url: pageUrlOf(page), metrics: live || { likes: null, comments: null, shares: null, views: null } };
    },
    async closeAccount(id) {
      account(id); try { clearTokenCache(); } catch {} cancelDelayedAutoClose(id, 'manual-close-account'); activePages.delete(id); for(const [jobId,draft] of draftPages)if(draft.accountId===id)draftPages.delete(jobId); for(const [jobId,info] of reviewWindows)if(info.accountId===id)reviewWindows.delete(jobId); generations.set(id, (generations.get(id) || 0) + 1);
      for (const task of tasks.values()) if (RUNNING.has(task.status) && (task.accountIds || [task.accountId]).includes(id)) service.cancel(task.id);
      const context = contexts.get(id); if (context) { await closeContextAndBrowser(context, {accountId: id, phase: 'close-account'}); contexts.delete(id); contextHeadless.delete(id); }
      purgeRegistryForAccount(id);
      return {closed: true};
    },
    async close() {
      stopped = true; try { clearTokenCache(); } catch {} cancelAllDelayedAutoCloses(); for (const task of tasks.values()) if (RUNNING.has(task.status)) task.cancelRequested = true;
      for (const entry of queue.drainWaiting()) { const task = tasks.get(entry.taskId); if (task) { change(task, {status: 'canceled', message: '软件已退出，任务未执行'}); if (task.type === 'publish') setJob(task.jobId, {status: 'paused', error: '软件退出前未执行'}); if (task.type === 'recheck-link') setJob(task.jobId, {status: 'needs_review', error: '软件退出前重新核查未执行，不会重发。'}); } }
      await Promise.allSettled([...contexts.values()].map(context => context.close())); contexts.clear(); contextHeadless.clear(); activePages.clear(); draftPages.clear(); pageRegistry.clear(); reviewWindows.clear();
      if (inFlightTasks.size || inFlightFast.size) await Promise.race([Promise.allSettled([...inFlightTasks, ...inFlightFast]), delay(5000)]);
    },
    // Exposed for focused integration tests, not through the renderer bridge.
    async waitForTask(id) { if (!tasks.has(id)) throw new UserActionError('任务不存在。'); while (!TERMINAL.has(tasks.get(id)?.status)) await sleep(10); return clone(tasks.get(id)); },
  };
  return service;
}

module.exports = {createBrowserService, expandRepeatedImageFiles, isAccountSwitchableError, pickRandomFallbackAccount, pickHumanSessionBurstTarget, decideHumanSessionKeepAlive, HUMAN_SESSION_UPCOMING_WINDOW_MS, DEFAULT_DELAYED_CLOSE_MIN_MS, DEFAULT_DELAYED_CLOSE_MAX_MS, VIDEO_UPLOAD_TIMEOUT_MS, VIDEO_SUBMIT_READY_TIMEOUT_MS, VIDEO_FETCH_LINK_ATTEMPTS, VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS, expandSeeMoreInPage, hydrateArticleTimestampLinks, clickArticleTimestampToOpenDetail, pickVerificationAsset, assessPostCheckAuthor, authorEvidenceOf, derivePublishMode, buildPublishDetailLog, UserActionError, TaskCanceled, BrowserClosedError, normalizeTotp, totpCode, loginSequence, loginHomeNeeded, profilePath, findChromeExecutable, discoverBrowser, buildPersistentLaunchOptions, inspectLogin, detectComposerRestriction, detectAccountRestriction, classifyReelUploadState, selectOptionSwitchCandidate, matchReelCoverControl, BOOST_POST_EXCLUDE_RE, extractCreatedReelLinkFromGraphql, reelsTabURLOf, videosTabURLOf, verifyReelDetailEvidence, firstVisible, countVisible, pickIdentityLink, extractComposerIdentityName, detectActiveMenuHeader, activePageMatchesSurface, sanitizeFacebookPageName, inferKnownPageFbName, pickBestPageTitleFromCandidates, pageSlugFromURL, decideAutoCloseBrowser, decideClosePages, classifyPages, meaningfulPagesOf, isPageClosed, isContextClosed, isTargetClosedError, assertPageOpen, assertContextOpen, wrapClosedError, pageUrlOf, collectResourceSnapshot, RESOURCE_WARNING_FREE_FRACTION, RESOURCE_WARNING_FREE_BYTES, AUTO_CLOSE_TYPES, createPublishStageTracker, withStageTimeout, StageTimeoutError, assessComposerUploadState, assessLocalUploadFile, inspectLocalUploadFile, waitForComposerUploadState, composerUploadProbe, shouldCloseBrowserAfterDiagnosis, resolveSubmissionState, deriveCloseResult, PUBLISH_STAGES_WEB, PUBLISH_STAGES_COLOR_BG, PUBLISH_STAGE_LABELS, PUBLISH_STAGE_TIMEOUTS_MS};
