'use strict';

// V8.1.73: 改帖记录纯函数（主进程与渲染层共用，零外部依赖）。

const EDIT_STATUS_LABELS = {
  scheduled: '待定时改帖',
  queued: '排队改帖中',
  running: '正在改帖',
  succeeded: '已改帖',
  skipped: '跑量暂不改',
  failed: '改帖失败',
  canceled: '已取消',
};

const EDIT_STATUSES = Object.keys(EDIT_STATUS_LABELS);

function metricNum(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function normalizeMetricsSnapshot(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    likes: metricNum(r.likes),
    comments: metricNum(r.comments),
    shares: metricNum(r.shares),
    views: metricNum(r.views),
    capturedAt: typeof r.capturedAt === 'string' ? r.capturedAt : '',
    source: typeof r.source === 'string' ? r.source : '',
  };
}

function normalizePostEdit(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const status = EDIT_STATUSES.includes(r.status) ? r.status : 'scheduled';
  const editKind = r.editKind === 'auto_rule' ? 'auto_rule' : 'manual';
  const triggeredAction = ['emoji_adjust', 'caption_emoji_combo', 'promo_cta', 'promo_emoji_adjust', 'hot_skip', 'growth_defer', 'custom_route_caption'].includes(r.triggeredAction) ? r.triggeredAction : '';
  const rawRound = Number(r.roundIndex);
  const rawTotal = Number(r.totalRounds);
  const rawOffset = Number(r.offsetMinutes);
  const rawEmojiDelta = Number(r.emojiDelta);
  const rawDeferCount = Number(r.deferCount);
  return {
    id: String(r.id || '').trim(),
    recordId: String(r.recordId || '').trim(),
    pageId: String(r.pageId || '').trim(),
    target: String(r.target || '@page').trim() || '@page',
    link: String(r.link || '').trim(),
    accountId: String(r.accountId || '').trim(),
    accountName: String(r.accountName || '').trim(),
    mode: r.mode === 'scheduled' ? 'scheduled' : 'now',
    editKind,
    scheduledAt: typeof r.scheduledAt === 'string' ? r.scheduledAt : '',
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
    executedAt: typeof r.executedAt === 'string' ? r.executedAt : '',
    status,
    baseCaption: typeof r.baseCaption === 'string' ? r.baseCaption : '',
    previousCaption: typeof r.previousCaption === 'string' ? r.previousCaption : '',
    newCaption: typeof r.newCaption === 'string' ? r.newCaption : '',
    fixedCaption: typeof r.fixedCaption === 'string' ? r.fixedCaption : '',
    beforeMetrics: normalizeMetricsSnapshot(r.beforeMetrics),
    ruleSnapshot: r.ruleSnapshot && typeof r.ruleSnapshot === 'object' && !Array.isArray(r.ruleSnapshot) ? r.ruleSnapshot : null,
    roundIndex: Number.isFinite(rawRound) && rawRound >= 1 ? Math.trunc(rawRound) : 0,
    totalRounds: Number.isFinite(rawTotal) && rawTotal >= 1 ? Math.trunc(rawTotal) : 0,
    offsetMinutes: Number.isFinite(rawOffset) && rawOffset >= 1 ? Math.trunc(rawOffset) : 0,
    triggeredAction,
    triggerSummary: typeof r.triggerSummary === 'string' ? r.triggerSummary : '',
    emojiDelta: Number.isFinite(rawEmojiDelta) ? Math.trunc(rawEmojiDelta) : 0,
    deferCount: Number.isFinite(rawDeferCount) && rawDeferCount >= 0 ? Math.trunc(rawDeferCount) : 0,
    lastCheckMetrics: r.lastCheckMetrics && typeof r.lastCheckMetrics === 'object' ? normalizeMetricsSnapshot(r.lastCheckMetrics) : null,
    error: typeof r.error === 'string' ? r.error : '',
    batchId: typeof r.batchId === 'string' ? r.batchId : '',
  };
}

// 计算某次改帖「改前互动」与当前记录最新互动的对比增量（含观看量）。
function computeEditMetricsDelta(edit, record) {
  const before = normalizeMetricsSnapshot(edit?.beforeMetrics);
  const current = {
    likes: metricNum(record?.likes),
    comments: metricNum(record?.comments),
    shares: metricNum(record?.shares),
    views: metricNum(record?.views),
    capturedAt: typeof record?.captured === 'string' ? record.captured : '',
  };
  const delta = { likes: null, comments: null, shares: null, views: null };
  for (const k of ['likes', 'comments', 'shares', 'views']) {
    if (before[k] != null && current[k] != null) delta[k] = current[k] - before[k];
  }
  const executedMs = Date.parse(edit?.executedAt || '');
  const capturedMs = Date.parse(current.capturedAt || '');
  const needsRecollect = Boolean(
    edit?.status === 'succeeded' && Number.isFinite(executedMs) && (!Number.isFinite(capturedMs) || capturedMs <= executedMs + 2000)
  );
  return {
    before,
    current,
    delta,
    hasAnyBefore: before.likes != null || before.comments != null || before.shares != null || before.views != null,
    hasAnyCurrent: current.likes != null || current.comments != null || current.shares != null || current.views != null,
    hasAnyDelta: delta.likes != null || delta.comments != null || delta.shares != null || delta.views != null,
    needsRecollect,
  };
}

function editsForRecord(postEdits, recordId) {
  const rid = String(recordId || '').trim();
  if (!rid || !Array.isArray(postEdits)) return [];
  return postEdits
    .filter(e => e && String(e.recordId) === rid)
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.executedAt || a.scheduledAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.executedAt || b.scheduledAt || b.createdAt || '') || 0;
      return tb - ta;
    });
}

function formatDeltaSigned(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Math.trunc(Number(n));
  return v > 0 ? `+${v}` : String(v);
}

// V8.1.82: 汇总单条帖文「首次改前基线 → 当前最新数据」的累计改后增长与状态，供「改帖总览」页面使用。
function summarizeRecordEditGrowth(record, edits = []) {
  const list = Array.isArray(edits) ? edits.filter(Boolean) : [];
  const succeeded = list
    .filter(e => e.status === 'succeeded')
    .sort((a, b) => (Date.parse(a.executedAt || a.createdAt || '') || 0) - (Date.parse(b.executedAt || b.createdAt || '') || 0));
  const scheduled = list
    .filter(e => e.status === 'scheduled' && e.scheduledAt)
    .sort((a, b) => (Date.parse(a.scheduledAt || '') || 0) - (Date.parse(b.scheduledAt || '') || 0));
  const failedCount = list.filter(e => e.status === 'failed').length;
  const runningCount = list.filter(e => ['running', 'queued'].includes(e.status)).length;
  const deferTotalCount = list.reduce((sum, e) => sum + (Number(e.deferCount) || 0), 0);

  const firstSucceeded = succeeded[0] || null;
  const latestSucceeded = succeeded[succeeded.length - 1] || null;
  const fallbackFirst = list.slice().sort((a, b) => (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0))[0] || null;
  const baselineEdit = firstSucceeded || fallbackFirst;

  const firstBefore = normalizeMetricsSnapshot(baselineEdit?.beforeMetrics);
  const current = {
    likes: metricNum(record?.likes),
    comments: metricNum(record?.comments),
    shares: metricNum(record?.shares),
    views: metricNum(record?.views),
    capturedAt: typeof record?.captured === 'string' ? record.captured : '',
  };
  const totalDelta = { likes: null, comments: null, shares: null, views: null };
  for (const k of ['likes', 'comments', 'shares', 'views']) {
    if (firstBefore[k] != null && current[k] != null) totalDelta[k] = current[k] - firstBefore[k];
  }
  const latestDiff = latestSucceeded ? computeEditMetricsDelta(latestSucceeded, record) : null;
  const lastExecutedAt = latestSucceeded?.executedAt || '';
  const capturedMs = Date.parse(current.capturedAt || '');
  const lastExecMs = Date.parse(lastExecutedAt || '');
  const needsRecollect = Boolean(
    latestSucceeded && Number.isFinite(lastExecMs) && (!Number.isFinite(capturedMs) || capturedMs <= lastExecMs + 2000)
  );
  const hasPositiveGrowth = ['views', 'likes', 'comments', 'shares'].some(k => totalDelta[k] != null && totalDelta[k] > 0);

  return {
    totalEdits: list.length,
    succeededCount: succeeded.length,
    scheduledCount: scheduled.length,
    failedCount,
    runningCount,
    deferTotalCount,
    nextScheduledAt: scheduled[0]?.scheduledAt || '',
    lastExecutedAt,
    firstBefore,
    current,
    totalDelta,
    latestDelta: latestDiff?.delta || { likes: null, comments: null, shares: null, views: null },
    needsRecollect,
    hasPositiveGrowth,
  };
}

module.exports = {
  EDIT_STATUS_LABELS,
  EDIT_STATUSES,
  metricNum,
  normalizeMetricsSnapshot,
  normalizePostEdit,
  computeEditMetricsDelta,
  summarizeRecordEditGrowth,
  editsForRecord,
  formatDeltaSigned,
};
