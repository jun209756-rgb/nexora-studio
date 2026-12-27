'use strict';

// V8.1.68: 批量发帖回执的纯函数（无任何依赖，主进程与渲染进程共用同一份实现）。
// 一条排帖任务（job）带 batchId 就属于某个“批次”；回执 = 按批次汇总每个专页、每条帖子的真实发布状态。

const BUCKET_LABELS = {
  posted: '已发布',
  waiting: '排队等待',
  running: '正在发布',
  review: '待核查链接',
  failed: '失败',
  paused: '已暂停',
  canceled: '已取消',
};

function jobBucket(job) {
  switch (job?.status) {
    case 'posted': return 'posted';
    case 'armed': case 'queued': case 'waiting_interval': return 'waiting';
    case 'running': case 'rechecking': return 'running';
    case 'needs_review': case 'awaiting_review': return 'review';
    case 'failed': return 'failed';
    case 'canceled': return 'canceled';
    default: return 'paused'; // paused / draft / awaiting_manual
  }
}

function summarizeBatch(jobs, batchId, {concurrency = 1} = {}) {
  const sum = {id: batchId, total: 0, posted: 0, waiting: 0, running: 0, review: 0, failed: 0, paused: 0, canceled: 0, active: 0, attention: 0, pct: 0, done: false, avgSeconds: 0, etaMinutes: 0, firstStartMs: 0, lastFinishMs: 0};
  const durations = [];
  for (const job of jobs || []) {
    if (!job || job.batchId !== batchId) continue;
    const bucket = jobBucket(job);
    sum.total += 1;
    sum[bucket] += 1;
    if (bucket === 'posted') {
      const a = Date.parse(job.startedAt || ''), b = Date.parse(job.finishedAt || job.publishedAt || '');
      if (Number.isFinite(a) && Number.isFinite(b) && b > a && b - a < 30 * 60000) durations.push((b - a) / 1000);
      if (Number.isFinite(b) && b > sum.lastFinishMs) sum.lastFinishMs = b;
    }
    const startMs = Date.parse(job.startedAt || '');
    if (Number.isFinite(startMs) && (!sum.firstStartMs || startMs < sum.firstStartMs)) sum.firstStartMs = startMs;
  }
  sum.active = sum.waiting + sum.running;
  sum.attention = sum.review + sum.failed + sum.paused;
  sum.pct = sum.total ? Math.round((sum.posted / sum.total) * 100) : 0;
  sum.done = sum.total > 0 && sum.active === 0;
  sum.avgSeconds = durations.length ? Math.round(durations.reduce((n, v) => n + v, 0) / durations.length) : 0;
  const per = sum.avgSeconds || 150;
  sum.etaMinutes = sum.active ? Math.ceil((sum.active * per) / Math.max(1, concurrency) / 60) : 0;
  return sum;
}

function postTitleOf(post) {
  if (!post) return '（帖子已删除）';
  return String(post.foreign || post.zh || '').trim().replace(/\s+/g, ' ').slice(0, 60) || post.guideNo || '（只发素材，无引导语）';
}

// 回执明细：每个 (专页, 帖子) 一行，带真实状态与帖文链接。
function buildReceiptRows(state, batchId) {
  const pages = new Map((state.pages || []).map(p => [p.id, p]));
  const posts = new Map((state.posts || []).map(p => [p.id, p]));
  const accounts = new Map((state.accounts || []).map(a => [a.id, a]));
  const recordsByJob = new Map();
  for (const r of state.records || []) {
    const jid = r?.contentSnapshot?.jobId;
    if (jid && r.link) recordsByJob.set(jid, r);
  }
  const rows = [];
  for (const job of state.jobs || []) {
    if (!job || job.batchId !== batchId) continue;
    const rec = recordsByJob.get(job.id) || null;
    const page = pages.get(job.page);
    const post = posts.get(job.post);
    const acc = accounts.get(job.account);
    const bucket = jobBucket(job);
    rows.push({
      jobId: job.id,
      bucket,
      status: job.status,
      pageId: job.page,
      pageName: page?.name || job.page,
      postId: job.post,
      postTitle: postTitleOf(post),
      postGroup: post?.group || '',
      accountName: acc ? (acc.name || acc.email || acc.id) : '',
      plannedAt: job.time || '',
      publishedAt: rec?.published || job.publishedAt || '',
      link: rec?.link || job.link || '',
      error: bucket === 'posted' ? '' : String(job.error || job.delayReason || '').slice(0, 240),
    });
  }
  rows.sort((a, b) => (a.pageName || '').localeCompare(b.pageName || '', 'zh-CN') || (Date.parse(a.plannedAt) || 0) - (Date.parse(b.plannedAt) || 0));
  return rows;
}

module.exports = {BUCKET_LABELS, jobBucket, summarizeBatch, buildReceiptRows, postTitleOf};
