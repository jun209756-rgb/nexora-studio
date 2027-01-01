'use strict';

// V8.1.73: 改帖记录纯函数（主进程与渲染层共用，零外部依赖）。

const EDIT_STATUS_LABELS = {
  scheduled: '待定时改帖',
  queued: '排队改帖中',
  running: '正在改帖',
  succeeded: '已改帖',
  skipped: '已跳过',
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
  const triggeredAction = ['emoji_adjust', 'caption_emoji_combo', 'promo_cta', 'promo_emoji_adjust', 'hot_skip', 'growth_defer', 'overdue_skip', 'custom_route_caption'].includes(r.triggeredAction) ? r.triggeredAction : '';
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

// V8.1.89: 人类易读的间隔时长（如「35 分钟」「1 小时 20 分」「2 天 3 小时」），供「逐轮改帖间隔与增长」使用。
function formatIntervalDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  const totalMin = Math.round(n / 60000);
  if (totalMin < 1) return '不到 1 分钟';
  if (totalMin < 60) return `${totalMin} 分钟`;
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }
  return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
}

function formatIntervalCompact(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  const totalMin = Math.round(n / 60000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

// V8.1.89: 逐轮改帖时间轴与分段净增长计算（清晰呈现：第1次距发帖间隔 + 第1次→第2次间隔与阶段净增 + 第k次→当前最新净增）。
function computeEditRoundTimeline(record, edits = []) {
  const list = Array.isArray(edits) ? edits.filter(Boolean) : [];
  const succeeded = list
    .filter(e => e.status === 'succeeded')
    .sort((a, b) => (Date.parse(a.executedAt || a.createdAt || '') || 0) - (Date.parse(b.executedAt || b.createdAt || '') || 0));
  if (!succeeded.length) return [];

  const current = {
    likes: metricNum(record?.likes),
    comments: metricNum(record?.comments),
    shares: metricNum(record?.shares),
    views: metricNum(record?.views),
    capturedAt: typeof record?.captured === 'string' ? record.captured : '',
  };
  const pubMs = Date.parse(record?.published || '');
  const curCapMs = Date.parse(current.capturedAt || '');

  return succeeded.map((edit, idx) => {
    const seq = idx + 1;
    const execAt = edit.executedAt || edit.createdAt || '';
    const execMs = Date.parse(execAt);
    const prevAt = idx === 0 ? (record?.published || '') : (succeeded[idx - 1].executedAt || succeeded[idx - 1].createdAt || '');
    const prevMs = idx === 0 ? pubMs : Date.parse(prevAt);
    const intervalFromPrevMs = (Number.isFinite(execMs) && Number.isFinite(prevMs) && execMs >= prevMs) ? (execMs - prevMs) : null;
    const intervalLabel = idx === 0
      ? (intervalFromPrevMs != null ? `距发帖 ${formatIntervalDuration(intervalFromPrevMs)}` : '首次改帖')
      : (intervalFromPrevMs != null ? `距第 ${idx} 次间隔 ${formatIntervalDuration(intervalFromPrevMs)}` : `第 ${seq} 次改帖`);
    const intervalShort = idx === 0
      ? (intervalFromPrevMs != null ? `发后${formatIntervalCompact(intervalFromPrevMs)}` : '首改')
      : (intervalFromPrevMs != null ? `隔${formatIntervalCompact(intervalFromPrevMs)}` : `第${seq}次`);

    const startMetrics = normalizeMetricsSnapshot(edit.beforeMetrics);
    const nextEdit = succeeded[idx + 1] || null;
    const endMetrics = nextEdit ? normalizeMetricsSnapshot(nextEdit.beforeMetrics) : current;
    const endLabel = nextEdit ? `第 ${seq + 1} 次改前` : '当前最新';
    const endAt = nextEdit ? (nextEdit.executedAt || nextEdit.beforeMetrics?.capturedAt || '') : current.capturedAt;
    const endMs = nextEdit ? Date.parse(endAt) : curCapMs;
    const windowMs = (Number.isFinite(endMs) && Number.isFinite(execMs) && endMs >= execMs) ? (endMs - execMs) : null;
    const windowLabel = windowMs != null ? formatIntervalDuration(windowMs) : '';

    const stageDelta = { likes: null, comments: null, shares: null, views: null };
    const cumDeltaToNow = { likes: null, comments: null, shares: null, views: null };
    for (const k of ['likes', 'comments', 'shares', 'views']) {
      if (startMetrics[k] != null && endMetrics[k] != null) stageDelta[k] = endMetrics[k] - startMetrics[k];
      if (startMetrics[k] != null && current[k] != null) cumDeltaToNow[k] = current[k] - startMetrics[k];
    }
    const hasStageDelta = ['views', 'likes', 'comments', 'shares'].some(k => stageDelta[k] != null);

    return {
      editId: edit.id,
      seq,
      totalSucceeded: succeeded.length,
      executedAt: execAt,
      intervalFromPrevMs,
      intervalLabel,
      intervalShort,
      startMetrics,
      endMetrics,
      endLabel,
      endAt,
      windowMs,
      windowLabel,
      stageDelta,
      cumDeltaToNow,
      hasStageDelta,
      isLatest: !nextEdit,
      triggeredAction: edit.triggeredAction || '',
      newCaption: edit.newCaption || '',
    };
  });
}

// V8.1.82 / V8.1.89: 汇总单条帖文「首次改前基线 → 当前最新数据」的累计改后增长与逐轮分段增长时间轴，供「改帖总览」页面使用。
function summarizeRecordEditGrowth(record, edits = []) {
  const list = Array.isArray(edits) ? edits.filter(Boolean) : [];
  const succeeded = list
    .filter(e => e.status === 'succeeded')
    .sort((a, b) => (Date.parse(a.executedAt || a.createdAt || '') || 0) - (Date.parse(b.executedAt || b.createdAt || '') || 0));
  const scheduled = list
    .filter(e => e.status === 'scheduled' && e.scheduledAt)
    .sort((a, b) => (Date.parse(a.scheduledAt || '') || 0) - (Date.parse(b.scheduledAt || '') || 0));
  const failedCount = list.filter(e => e.status === 'failed').length;
  const skippedCount = list.filter(e => e.status === 'skipped').length;
  const overdueSkippedCount = list.filter(e => e.status === 'skipped' && e.triggeredAction === 'overdue_skip').length;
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
  const roundTimeline = computeEditRoundTimeline(record, list);

  return {
    totalEdits: list.length,
    succeededCount: succeeded.length,
    scheduledCount: scheduled.length,
    skippedCount,
    overdueSkippedCount,
    failedCount,
    runningCount,
    deferTotalCount,
    nextScheduledAt: scheduled[0]?.scheduledAt || '',
    lastExecutedAt,
    firstBefore,
    current,
    totalDelta,
    latestDelta: latestDiff?.delta || { likes: null, comments: null, shares: null, views: null },
    roundTimeline,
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
  computeEditRoundTimeline,
  summarizeRecordEditGrowth,
  editsForRecord,
  formatDeltaSigned,
  formatIntervalDuration,
  formatIntervalCompact,
};
