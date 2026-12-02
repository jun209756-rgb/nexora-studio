// V8.1.6: pure, testable derivations for the ScheduleView run-now count
// and the job cleanup / archive whitelist.
//
// The JSX renders exactly what these functions return, so a button label
// can never disagree with the ids actually sent to jobs:run-now,
// jobs:cleanup-by-status or jobs:archive.
//
// requiresLinkCheck lives here (single source of truth) and is
// re-exported by ui.jsx, so the modal, the table and these counters all
// share one definition: a job needs a link check when it has ever
// entered the submission stage (submissionAttemptedAt) or its status is
// needs_review / awaiting_review.

// Statuses that need a real Facebook link check before anything else.
export const REVIEW_STATUSES = new Set(['needs_review', 'awaiting_review']);
export function requiresLinkCheck(job) {
  return !!job?.submissionAttemptedAt || REVIEW_STATUSES.has(job?.status);
}

// A job can only be (re)started from these statuses.
// V8.1.7: draft (草稿) 也可启动; armed 已启用, 在列表里不重复启动。
export const STARTABLE_STATUSES = new Set(['draft', 'queued', 'paused', 'failed']);

// Only job rows may be deleted by cleanup. Records are never touched:
// a posted job is archived, never deleted; a running job can only be
// asked to stop; a review job is archived, never deleted.
export const CLEANABLE_STATUSES = new Set(['queued', 'canceled', 'failed']);
// Single-row delete (status table) is wider than bulk cleanup: an armed,
// paused, draft or waiting_interval row can be deleted one by one, but
// bulk buttons never touch them. Review / posted / running rows are never
// deletable either way.
export const ROW_DELETABLE_STATUSES = new Set(['draft', 'queued', 'armed', 'waiting_interval', 'paused', 'failed']);
export const ARCHIVABLE_STATUSES = new Set(['needs_review', 'awaiting_review', 'posted']);

const STATUS_LABEL = {draft: '草稿', queued: '排队等待', armed: '等待定时', waiting_interval: '等待间隔', running: '执行中', awaiting_review: '待确认', needs_review: '待核查', posted: '已发布', paused: '已暂停', canceled: '已取消', failed: '失败', rechecking: '重新核查中'};
function label(job) { return STATUS_LABEL[job?.status] || String(job?.status || '未知状态'); }
function inScope(jobs, selectedIds) {
  const list = Array.isArray(jobs) ? jobs : [];
  if (Array.isArray(selectedIds) && selectedIds.length) {
    const wanted = new Set(selectedIds.map(String));
    return list.filter(j => wanted.has(String(j?.id)));
  }
  return [...list];
}

// Which ids will actually be sent to jobs:run-now, and which in-scope
// jobs are skipped and why. The "立即执行 N 条" label uses plan.ids.length.
export function runNowPlan(jobs, selectedIds) {
  const scope = inScope(jobs, selectedIds);
  const ids = [], skipped = [];
  for (const job of scope) {
    if (requiresLinkCheck(job)) skipped.push({id: job.id, reason: '待核查：需先核对真实发布链接'});
    else if (!STARTABLE_STATUSES.has(job?.status)) skipped.push({id: job.id, reason: `当前状态不可启动（${label(job)}）`});
    else if (job?.mode !== 'automatic') skipped.push({id: job.id, reason: '人工确认模式：只做浏览器准备，不自动点击发布'});
    else ids.push(job.id);
  }
  return {ids, skipped, requested: scope.length};
}

// Same, for the "启动定时" button: review-mode jobs are included here,
// they only prepare the browser and never auto-submit.
export function startPlan(jobs, selectedIds) {
  const scope = inScope(jobs, selectedIds);
  const ids = [], skipped = [];
  for (const job of scope) {
    if (requiresLinkCheck(job)) skipped.push({id: job.id, reason: '待核查：需先核对真实发布链接'});
    else if (!STARTABLE_STATUSES.has(job?.status)) skipped.push({id: job.id, reason: `当前状态不可启动（${label(job)}）`});
    else ids.push(job.id);
  }
  return {ids, skipped, requested: scope.length};
}

// Bulk cleanup plan: only jobs whose status is both requested and in
// the cleanup whitelist are deleted (job rows only, records untouched).
// Anything else in the requested statuses is reported as skipped.
// `allowed` overrides the whitelist (single-row delete passes
// ROW_DELETABLE_STATUSES); bulk buttons always use CLEANABLE_STATUSES.
function cleanupReason(job, allowed) {
  if (allowed.has(job?.status)) return null;
  if (job?.status === 'posted') return '已发布：仅可归档，保留发布历史';
  if (job?.status === 'needs_review' || job?.status === 'awaiting_review') return '待核查：仅可归档，不会删除提交记录';
  if (job?.status === 'running') return '执行中：仅可请求停止';
  return `当前状态不在本次清理范围（${label(job)}）`;
}
export function cleanupPlan(jobs, selectedIds, statuses, allowed = CLEANABLE_STATUSES) {
  const wanted = new Set((statuses || []).map(String));
  const scope = inScope(jobs, selectedIds).filter(j => wanted.has(String(j?.status)));
  const ids = [], skipped = [];
  for (const job of scope) {
    const reason = cleanupReason(job, allowed);
    if (!reason) ids.push(job.id);
    else skipped.push({id: job.id, reason});
  }
  return {ids, skipped, requested: scope.length};
}

// "清理已选": only selected jobs in the cleanup whitelist are deleted;
// every other selected job is reported as skipped with its reason.
export function cleanupSelectedPlan(jobs, selectedIds) {
  const scope = inScope(jobs, selectedIds);
  const ids = [], skipped = [];
  for (const job of scope) {
    const reason = cleanupReason(job, CLEANABLE_STATUSES);
    if (!reason) ids.push(job.id);
    else skipped.push({id: job.id, reason});
  }
  return {ids, skipped, requested: scope.length};
}

// Archive plan: review / posted jobs leave the list but keep their
// records and never-repost markers. Nothing else is archivable.
// `statuses` optionally narrows the plan (e.g. review-only bulk archive).
export function archivePlan(jobs, selectedIds, statuses) {
  const wanted = statuses ? new Set(statuses.map(String)) : null;
  const scope = inScope(jobs, selectedIds).filter(j => !wanted || wanted.has(String(j?.status)));
  const ids = [], skipped = [];
  for (const job of scope) {
    if (ARCHIVABLE_STATUSES.has(job?.status)) ids.push(job.id);
    else if (job?.status === 'running') skipped.push({id: job.id, reason: '执行中：仅可请求停止'});
    else skipped.push({id: job.id, reason: `当前状态不可归档（${label(job)}）`});
  }
  return {ids, skipped, requested: scope.length};
}

// Per-row action keys, by status (V8.1.6 status table).
export function rowActions(job) {
  if (requiresLinkCheck(job)) return ['recheck', 'refill', 'cancel', 'archive'];
  switch (job?.status) {
    case 'draft': return ['delete', 'edit', 'start'];
    case 'queued': return ['delete', 'edit', 'start'];
    case 'armed': return ['delete', 'edit', 'pause'];
    case 'waiting_interval': return ['delete', 'edit', 'pause'];
    case 'paused': return ['delete', 'resume', 'edit'];
    case 'failed': return ['delete', 'rerun'];
    case 'canceled': return ['cleanup'];
    case 'posted': return ['view-link', 'archive'];
    case 'running': return ['stop'];
    default: return ['view'];
  }
}
export const canDeleteJob = job => rowActions(job).includes('delete');
export const canArchiveJob = job => ARCHIVABLE_STATUSES.has(job?.status);
export const canStopJob = job => ['running', 'armed', 'queued', 'waiting_interval'].includes(job?.status);

// Parse a jobs:run / jobs:run-now result. The current main process
// returns {started: <count>, failed: [{id, error}]}; a future shape may
// return {started: [ids], skipped: [{id, reason}]}. Both are accepted,
// and the locally computed skip list is used when the backend sends none.
export function summarizeStartResult(result, requestedIds, skippedBefore = []) {
  const failed = Array.isArray(result?.failed) ? result.failed : [];
  const startedIds = Array.isArray(result?.started) ? result.started.map(String) : null;
  const started = startedIds ? startedIds.length : (Number(result?.started) || 0);
  const skipped = Array.isArray(result?.skipped) && result.skipped.length ? result.skipped : skippedBefore;
  const requested = Array.isArray(requestedIds) ? requestedIds.length : 0;
  return {requested, started, startedIds, failed, skipped};
}
