// V8.1.59: 专页 24 小时排帖时间表纯逻辑（可单测，不依赖 React / DOM）。
// 核心口径：
//   1. 按工作区时区将 00:00–24:00 拆分为 24 个整点时段（0..23）。
//   2. 每个专页拆为「专页帖（target === '@page'）」与「小组帖（target !== '@page'）」两列。
//   3. 已发布的帖文（以 records 实际发布记录为准，兜底 posted 任务）一律按“实际发出时间”
//      归入对应日期与小时的「已发」计数，并自动取消该任务在原排帖时间段的「已排」计数
//      （例如原排 09:00、实际 10:00 发出，则 09:00 已排归零、10:00 已发 +1）。
//   4. 绝不重复计数：同一 (page, post, target) 若已有发布记录，对应旧任务不再计入已排或二次计入已发。

export const HOURS_24 = Array.from({ length: 24 }, (_, h) => h);

export const SCHEDULED_JOB_STATUSES = new Set([
  'armed',
  'queued',
  'waiting_interval',
  'running',
  'draft',
  'paused',
  'awaiting_manual',
  'awaiting_review',
]);

export const REVIEW_JOB_STATUSES = new Set(['needs_review', 'rechecking']);

const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const formatterCache = new Map();
function getPartsFormatter(timezone) {
  const tz = timezone || 'Europe/Athens';
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'UTC',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
    }
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

export function firstValidIso(...values) {
  for (const val of values) {
    if (!val) continue;
    const ms = typeof val === 'number' ? val : Date.parse(String(val));
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return '';
}

export function zonedParts(value, timezone = 'Europe/Athens') {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : (value instanceof Date ? value.getTime() : Date.parse(String(value)));
  if (!Number.isFinite(ms)) return null;
  const parts = Object.fromEntries(getPartsFormatter(timezone).formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  const rawHour = Number(parts.hour);
  const hour = Number.isFinite(rawHour) ? ((rawHour % 24) + 24) % 24 : 0;
  const rawMin = Number(parts.minute);
  const minute = Number.isFinite(rawMin) ? Math.max(0, Math.min(59, rawMin)) : 0;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    hour,
    minute,
    hm: `${hh}:${mm}`,
    ms,
  };
}

export function formatHourSlot(hour) {
  const h = Math.max(0, Math.min(23, Math.trunc(Number(hour) || 0)));
  const start = `${String(h).padStart(2, '0')}:00`;
  const end = `${String(h + 1).padStart(2, '0')}:00`;
  return { hour: h, start, end, range: `${start}–${end}` };
}

export function shiftCalendarDate(dateStr, deltaDays) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(Number(deltaDays) || 0)));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function describeCalendarDate(dateStr, todayStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
    return { dateStr: '', md: '', weekday: '', relLabel: '' };
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAY_ZH[dt.getUTCDay()] || '';
  const md = `${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
  let relLabel = '';
  if (todayStr && /^\d{4}-\d{2}-\d{2}$/.test(todayStr)) {
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const diff = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86400000);
    if (diff === -1) relLabel = '昨天';
    else if (diff === 0) relLabel = '今天';
    else if (diff === 1) relLabel = '明天';
    else if (diff === 2) relLabel = '后天';
  }
  return { dateStr, md, weekday, relLabel };
}

export function isPageMatrixRecord(record, state = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.isNurture === true || record.identityType === 'personal' || record.target === '@profile') return false;
  const src = String(record.source || '').toLowerCase();
  const snapSrc = String(record.contentSnapshot?.source || '').toLowerCase();
  if (src === 'nurture' || src.includes('养号') || src.includes('个人号') || snapSrc === 'nurture') return false;
  const pid = String(record.page || '').trim();
  if (!pid || pid === '@profile' || pid === 'personal') return false;
  const pages = Array.isArray(state?.pages) ? state.pages : [];
  if (pages.length && !pages.some(p => String(p?.id || '') === pid)) {
    const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
    if (accounts.some(a => String(a?.id || '') === pid || (a?.fbid && String(a.fbid) === pid))) return false;
  }
  return true;
}

function positionTuple(row) {
  return `${String(row?.page || '')}\0${String(row?.post || '')}\0${String(row?.target || '')}`;
}

function jobMatchPriority(job) {
  if (!job) return 99;
  if (job.status === 'posted') return 0;
  if (job.submissionAttemptedAt) return 1;
  if (job.status === 'needs_review' || job.status === 'rechecking') return 2;
  if (job.status !== 'canceled') return 3;
  return 10;
}

export function normalizeScheduleItems(state = {}, timezone = 'Europe/Athens') {
  const jobs = Array.isArray(state?.jobs) ? state.jobs : [];
  const records = Array.isArray(state?.records) ? state.records : [];

  const jobById = new Map();
  const jobsByTuple = new Map();
  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const id = String(job.id || '');
    if (id) jobById.set(id, job);
    const key = positionTuple(job);
    if (!jobsByTuple.has(key)) jobsByTuple.set(key, []);
    jobsByTuple.get(key).push(job);
  }
  for (const list of jobsByTuple.values()) {
    list.sort((a, b) => jobMatchPriority(a) - jobMatchPriority(b));
  }

  const consumedJobIds = new Set();
  const publishedTuples = new Set();
  const items = [];

  // Pass 1: 真实发布记录（records）为「已发布」最高权威，按实际发出时间归档，并取消对应排帖在原时段的占位
  for (const rec of records) {
    if (!isPageMatrixRecord(rec, state)) continue;
    const key = positionTuple(rec);
    const snapJobId = String(rec.contentSnapshot?.jobId || '').trim();
    let matchedJob = null;
    if (snapJobId && jobById.has(snapJobId) && !consumedJobIds.has(snapJobId)) {
      matchedJob = jobById.get(snapJobId);
    } else {
      const candidates = jobsByTuple.get(key) || [];
      matchedJob = candidates.find(j => !consumedJobIds.has(String(j.id || ''))) || null;
    }
    if (matchedJob && matchedJob.id) consumedJobIds.add(String(matchedJob.id));
    publishedTuples.add(key);

    const actualTime = firstValidIso(
      rec.published,
      matchedJob?.publishedAt,
      matchedJob?.finishedAt,
      matchedJob?.submissionAttemptedAt,
      rec.created,
      matchedJob?.time,
    );
    const actualParts = zonedParts(actualTime, timezone);
    if (!actualParts) continue;

    const scheduledTime = firstValidIso(matchedJob?.time);
    const scheduledParts = scheduledTime ? zonedParts(scheduledTime, timezone) : null;
    const shiftedFromSchedule = Boolean(
      scheduledParts &&
      (scheduledParts.dateStr !== actualParts.dateStr || scheduledParts.hour !== actualParts.hour),
    );

    items.push({
      id: `rec:${rec.id || key}`,
      category: 'published',
      pageId: String(rec.page || ''),
      kind: rec.target === '@page' ? 'page' : 'group',
      target: String(rec.target || '@page'),
      postId: String(rec.post || ''),
      dateStr: actualParts.dateStr,
      hour: actualParts.hour,
      minute: actualParts.minute,
      hm: actualParts.hm,
      sortMs: actualParts.ms,
      effectiveTime: actualTime,
      scheduledTime,
      scheduledDateStr: scheduledParts?.dateStr || '',
      scheduledHour: scheduledParts ? scheduledParts.hour : null,
      scheduledHm: scheduledParts?.hm || '',
      shiftedFromSchedule,
      delayedTime: '',
      delayedHm: '',
      status: 'posted',
      link: rec.link || matchedJob?.link || '',
      record: rec,
      job: matchedJob,
    });
  }

  // Pass 2: 尚未被发布记录消费的任务（jobs）
  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const jid = String(job.id || '');
    if (jid && consumedJobIds.has(jid)) continue;
    if (job.status === 'canceled') continue;

    const key = positionTuple(job);
    const pageId = String(job.page || '').trim();
    if (!pageId) continue;

    // 兜底：若任务本身状态已是 posted（例如旧数据无对应 record 行），同样按实际发布时间计入已发，不再留在原排帖槽
    if (job.status === 'posted') {
      if (publishedTuples.has(key)) continue;
      publishedTuples.add(key);
      const actualTime = firstValidIso(job.publishedAt, job.finishedAt, job.submissionAttemptedAt, job.time);
      const actualParts = zonedParts(actualTime, timezone);
      if (!actualParts) continue;
      const scheduledTime = firstValidIso(job.time);
      const scheduledParts = scheduledTime ? zonedParts(scheduledTime, timezone) : null;
      const shiftedFromSchedule = Boolean(
        scheduledParts &&
        (scheduledParts.dateStr !== actualParts.dateStr || scheduledParts.hour !== actualParts.hour),
      );
      items.push({
        id: `job-posted:${jid || key}`,
        category: 'published',
        pageId,
        kind: job.target === '@page' ? 'page' : 'group',
        target: String(job.target || '@page'),
        postId: String(job.post || ''),
        dateStr: actualParts.dateStr,
        hour: actualParts.hour,
        minute: actualParts.minute,
        hm: actualParts.hm,
        sortMs: actualParts.ms,
        effectiveTime: actualTime,
        scheduledTime,
        scheduledDateStr: scheduledParts?.dateStr || '',
        scheduledHour: scheduledParts ? scheduledParts.hour : null,
        scheduledHm: scheduledParts?.hm || '',
        shiftedFromSchedule,
        delayedTime: '',
        delayedHm: '',
        status: 'posted',
        link: job.link || '',
        record: null,
        job,
      });
      continue;
    }

    // 该位置已经发出（已有 record），则旧排帖任务在原时间段的计数彻底取消
    if (publishedTuples.has(key)) continue;

    let category = '';
    let baseTime = '';
    if (REVIEW_JOB_STATUSES.has(job.status)) {
      category = 'review';
      baseTime = firstValidIso(job.submissionAttemptedAt, job.time);
    } else if (SCHEDULED_JOB_STATUSES.has(job.status)) {
      category = 'scheduled';
      baseTime = firstValidIso(job.time);
    } else if (job.status === 'failed') {
      category = 'failed';
      baseTime = firstValidIso(job.time);
    } else {
      continue;
    }

    const parts = zonedParts(baseTime, timezone);
    if (!parts) continue;

    const delayedIso = firstValidIso(job.retryAt, job.readyAt, job.delayUntil);
    const delayedParts = delayedIso && delayedIso !== baseTime ? zonedParts(delayedIso, timezone) : null;

    items.push({
      id: `job:${jid || key}`,
      category,
      pageId,
      kind: job.target === '@page' ? 'page' : 'group',
      target: String(job.target || '@page'),
      postId: String(job.post || ''),
      dateStr: parts.dateStr,
      hour: parts.hour,
      minute: parts.minute,
      hm: parts.hm,
      sortMs: parts.ms,
      effectiveTime: baseTime,
      scheduledTime: baseTime,
      scheduledDateStr: parts.dateStr,
      scheduledHour: parts.hour,
      scheduledHm: parts.hm,
      shiftedFromSchedule: false,
      delayedTime: delayedParts ? delayedIso : '',
      delayedHm: delayedParts ? (delayedParts.dateStr === parts.dateStr ? delayedParts.hm : `${delayedParts.dateStr.slice(5)} ${delayedParts.hm}`) : '',
      status: job.status,
      link: job.link || '',
      record: null,
      job,
    });
  }

  items.sort((a, b) => a.sortMs - b.sortMs || a.id.localeCompare(b.id));
  return items;
}

function emptyBucket() {
  return { scheduled: 0, published: 0, review: 0, items: [] };
}

export function buildDayScheduleMatrix(state = {}, selectedDate = '', { timezone = 'Europe/Athens', nowMs = Date.now() } = {}) {
  const tz = timezone || state?.settings?.timezone || 'Europe/Athens';
  const nowParts = zonedParts(nowMs, tz) || { dateStr: new Date(nowMs).toISOString().slice(0, 10), hour: 0, minute: 0, hm: '00:00', ms: nowMs };
  const todayStr = nowParts.dateStr;
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(selectedDate || '')) ? String(selectedDate) : todayStr;

  const rawPages = Array.isArray(state?.pages) ? state.pages : [];
  const validPageIds = new Set(rawPages.map(p => String(p?.id || '')).filter(Boolean));
  const allItems = normalizeScheduleItems(state, tz);

  // 全日期聚合（驱动顶部日期快捷条与有排帖日期导航）
  const dateTotals = new Map();
  for (const item of allItems) {
    if (!validPageIds.has(item.pageId)) continue;
    let entry = dateTotals.get(item.dateStr);
    if (!entry) {
      entry = { dateStr: item.dateStr, scheduled: 0, published: 0, review: 0, failed: 0, total: 0 };
      dateTotals.set(item.dateStr, entry);
    }
    if (item.category === 'scheduled') { entry.scheduled++; entry.total++; }
    else if (item.category === 'published') { entry.published++; entry.total++; }
    else if (item.category === 'review') { entry.review++; entry.total++; }
    else if (item.category === 'failed') { entry.failed++; }
  }

  // 初始化每个专页当日汇总
  const pageSummaries = new Map();
  for (const p of rawPages) {
    const pid = String(p.id);
    pageSummaries.set(pid, {
      page: p,
      pageId: pid,
      scheduled: 0,
      published: 0,
      review: 0,
      failed: 0,
      pageScheduled: 0,
      pagePublished: 0,
      pageReview: 0,
      groupScheduled: 0,
      groupPublished: 0,
      groupReview: 0,
      total: 0,
    });
  }

  // 初始化 00:00–24:00 共 24 行矩阵
  const rows = HOURS_24.map(hour => {
    const slot = formatHourSlot(hour);
    const cellsByPage = {};
    for (const p of rawPages) {
      cellsByPage[String(p.id)] = {
        page: emptyBucket(),
        group: emptyBucket(),
      };
    }
    return {
      ...slot,
      isCurrentHour: targetDate === todayStr && nowParts.hour === hour,
      rowScheduled: 0,
      rowPublished: 0,
      rowReview: 0,
      rowTotal: 0,
      cellsByPage,
    };
  });

  const daySummary = {
    dateStr: targetDate,
    todayStr,
    timezone: tz,
    scheduled: 0,
    published: 0,
    review: 0,
    failed: 0,
    pageScheduled: 0,
    pagePublished: 0,
    groupScheduled: 0,
    groupPublished: 0,
    activePageCount: 0,
    totalPageCount: rawPages.length,
    coveredHoursCount: 0,
    failedItems: [],
  };

  for (const item of allItems) {
    if (item.dateStr !== targetDate) continue;
    const pSum = pageSummaries.get(item.pageId);
    if (!pSum) continue;

    if (item.category === 'failed') {
      pSum.failed++;
      daySummary.failed++;
      daySummary.failedItems.push(item);
      continue;
    }

    const row = rows[item.hour];
    if (!row) continue;
    const cell = row.cellsByPage[item.pageId]?.[item.kind];
    if (!cell) continue;

    cell.items.push(item);
    if (item.category === 'scheduled') {
      cell.scheduled++;
      row.rowScheduled++;
      row.rowTotal++;
      pSum.scheduled++;
      pSum.total++;
      daySummary.scheduled++;
      if (item.kind === 'page') { pSum.pageScheduled++; daySummary.pageScheduled++; }
      else { pSum.groupScheduled++; daySummary.groupScheduled++; }
    } else if (item.category === 'published') {
      cell.published++;
      row.rowPublished++;
      row.rowTotal++;
      pSum.published++;
      pSum.total++;
      daySummary.published++;
      if (item.kind === 'page') { pSum.pagePublished++; daySummary.pagePublished++; }
      else { pSum.groupPublished++; daySummary.groupPublished++; }
    } else if (item.category === 'review') {
      cell.review++;
      row.rowReview++;
      row.rowTotal++;
      pSum.review++;
      pSum.total++;
      daySummary.review++;
      if (item.kind === 'page') pSum.pageReview++;
      else pSum.groupReview++;
    }
  }

  for (const pSum of pageSummaries.values()) {
    if (pSum.total > 0) daySummary.activePageCount++;
  }
  for (const row of rows) {
    if (row.rowTotal > 0) daySummary.coveredHoursCount++;
  }

  // 7 天快捷日期条（昨天 ~ 未来 5 天），同时保留所有有安排的其他日期供快速跳转
  const quickDates = [];
  for (let delta = -1; delta <= 5; delta++) {
    const dStr = shiftCalendarDate(todayStr, delta);
    const info = describeCalendarDate(dStr, todayStr);
    const stat = dateTotals.get(dStr) || { scheduled: 0, published: 0, review: 0, failed: 0, total: 0 };
    quickDates.push({
      ...info,
      scheduled: stat.scheduled,
      published: stat.published,
      review: stat.review,
      total: stat.total,
      isSelected: dStr === targetDate,
      isToday: dStr === todayStr,
    });
  }

  const activeDates = [...dateTotals.values()]
    .filter(d => d.total > 0)
    .sort((a, b) => a.dateStr.localeCompare(b.dateStr));

  return {
    dateStr: targetDate,
    todayStr,
    currentHour: nowParts.hour,
    timezone: tz,
    pages: rawPages.map(p => pageSummaries.get(String(p.id))),
    rows,
    daySummary,
    quickDates,
    activeDates,
    dateTotals,
  };
}
