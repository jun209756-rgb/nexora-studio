'use strict';

// V8.1.73: 改帖记录纯函数（主进程与渲染层共用，零外部依赖）。

const EDIT_STATUS_LABELS = {
  scheduled: '待定时改帖',
  queued: '排队改帖中',
  running: '正在改帖',
  succeeded: '已改帖',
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
    capturedAt: typeof r.capturedAt === 'string' ? r.capturedAt : '',
    source: typeof r.source === 'string' ? r.source : '',
  };
}

function normalizePostEdit(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const status = EDIT_STATUSES.includes(r.status) ? r.status : 'scheduled';
  return {
    id: String(r.id || '').trim(),
    recordId: String(r.recordId || '').trim(),
    pageId: String(r.pageId || '').trim(),
    target: String(r.target || '@page').trim() || '@page',
    link: String(r.link || '').trim(),
    accountId: String(r.accountId || '').trim(),
    accountName: String(r.accountName || '').trim(),
    mode: r.mode === 'scheduled' ? 'scheduled' : 'now',
    scheduledAt: typeof r.scheduledAt === 'string' ? r.scheduledAt : '',
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
    executedAt: typeof r.executedAt === 'string' ? r.executedAt : '',
    status,
    previousCaption: typeof r.previousCaption === 'string' ? r.previousCaption : '',
    newCaption: typeof r.newCaption === 'string' ? r.newCaption : '',
    beforeMetrics: normalizeMetricsSnapshot(r.beforeMetrics),
    error: typeof r.error === 'string' ? r.error : '',
    batchId: typeof r.batchId === 'string' ? r.batchId : '',
  };
}

// 计算某次改帖「改前互动」与当前记录最新互动的对比增量。
function computeEditMetricsDelta(edit, record) {
  const before = normalizeMetricsSnapshot(edit?.beforeMetrics);
  const current = {
    likes: metricNum(record?.likes),
    comments: metricNum(record?.comments),
    shares: metricNum(record?.shares),
    capturedAt: typeof record?.captured === 'string' ? record.captured : '',
  };
  const delta = { likes: null, comments: null, shares: null };
  for (const k of ['likes', 'comments', 'shares']) {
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
    hasAnyBefore: before.likes != null || before.comments != null || before.shares != null,
    hasAnyCurrent: current.likes != null || current.comments != null || current.shares != null,
    hasAnyDelta: delta.likes != null || delta.comments != null || delta.shares != null,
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

module.exports = {
  EDIT_STATUS_LABELS,
  EDIT_STATUSES,
  metricNum,
  normalizeMetricsSnapshot,
  normalizePostEdit,
  computeEditMetricsDelta,
  editsForRecord,
  formatDeltaSigned,
};
