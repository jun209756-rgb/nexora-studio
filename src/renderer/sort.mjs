// V8.1.4: shared, testable sort comparators.
import {zonedDate} from './time.mjs';
//
// Rules (all of them, in one place — never inline a comparator in JSX):
// - Numbers compare numerically (Number), never as strings: likes 1000
//   sorts above 900, where a string compare would put '900' first.
// - Dates compare by timestamp (Date.parse), never with localeCompare.
// - A missing value (null / '' / unparseable) always sorts LAST, in both
//   directions: an unknown count or date is never presented as smallest
//   or largest, it is simply unknown.
// - sortRows() never mutates its input: it sorts a copy, so sorting can
//   never reorder the store's own arrays or get overwritten by a later
//   filter pass. Callers always filter/search first, then sortRows().

export function numValue(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function timeValue(value) {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

// Numeric compare, missing last in both directions. dir: 1 = ascending,
// -1 = descending.
export function compareNumbers(a, b, dir = 1) {
  const na = numValue(a), nb = numValue(b);
  if (na == null && nb == null) return 0;
  if (na == null) return 1;
  if (nb == null) return -1;
  return (na - nb) * dir;
}

// Date compare, missing/invalid last in both directions.
export function compareTimes(a, b, dir = 1) {
  const ta = timeValue(a), tb = timeValue(b);
  if (ta == null && tb == null) return 0;
  if (ta == null) return 1;
  if (tb == null) return -1;
  return (ta - tb) * dir;
}

// Log / terminal entries, newest first; entries without a usable time go
// last instead of floating to the top on a string compare.
export function compareTimeDesc(a, b) {
  return compareTimes(a, b, -1);
}
export function compareTimeAsc(a, b) {
  return compareTimes(a, b, 1);
}

// Non-mutating sort: returns a new array, the input order is untouched.
export function sortRows(rows, compare) {
  return [...(rows || [])].sort(compare);
}

// Known engagement of one record: the sum of the fields that are actually
// known. A record with no known field has total null (unknown), never 0.
export function totalEngagement(record) {
  let total = 0, knownFields = 0;
  for (const key of ['likes', 'comments', 'shares']) {
    const n = numValue(record?.[key]);
    if (n != null) { total += n; knownFields++; }
  }
  return knownFields ? total : null;
}

const PENDING_JOB_STATUSES = new Set(['queued', 'armed', 'paused', 'awaiting_review', 'needs_review', 'running']);
export function isPendingJob(job) {
  return PENDING_JOB_STATUSES.has(job?.status);
}

// Library (posts) sort keys. counts is built by the caller from state:
// {publishedCount: Map<postId, number>, pendingCount: Map<postId, number>,
//  publishedAt: Map<postId, ISO string of the latest publish time>}.
// A post with no publish record has no publish time and no counts, and
// sorts last on those keys.
export function comparePosts(a, b, sortKey = 'imported-desc', counts = {}) {
  const publishedCount = counts.publishedCount, pendingCount = counts.pendingCount, publishedAt = counts.publishedAt;
  const countOf = (map, id) => (map instanceof Map ? map.get(id) : map?.[id]) ?? 0;
  switch (sortKey) {
    case 'imported-asc': return compareTimes(a?.importedAt, b?.importedAt, 1);
    case 'imported-desc': return compareTimes(a?.importedAt, b?.importedAt, -1);
    case 'published-asc': return compareTimes(publishedAt instanceof Map ? publishedAt.get(a?.id) : publishedAt?.[a?.id], publishedAt instanceof Map ? publishedAt.get(b?.id) : publishedAt?.[b?.id], 1);
    case 'published-desc': return compareTimes(publishedAt instanceof Map ? publishedAt.get(a?.id) : publishedAt?.[a?.id], publishedAt instanceof Map ? publishedAt.get(b?.id) : publishedAt?.[b?.id], -1);
    case 'publishedCount-asc': return compareNumbers(countOf(publishedCount, a?.id), countOf(publishedCount, b?.id), 1);
    case 'publishedCount-desc': return compareNumbers(countOf(publishedCount, a?.id), countOf(publishedCount, b?.id), -1);
    case 'pending-asc': return compareNumbers(countOf(pendingCount, a?.id), countOf(pendingCount, b?.id), 1);
    case 'pending-desc': return compareNumbers(countOf(pendingCount, a?.id), countOf(pendingCount, b?.id), -1);
    default: return compareTimes(a?.importedAt, b?.importedAt, -1);
  }
}

// Build the counts comparePosts needs from the workspace state. Kept here
// so the LibraryView does not re-derive them with ad-hoc filters.
export function libraryCounts(state = {}) {
  const publishedCount = new Map(), pendingCount = new Map(), publishedAt = new Map();
  for (const r of state.records || []) {
    publishedCount.set(r.post, (publishedCount.get(r.post) || 0) + 1);
    const t = timeValue(r.published);
    if (t != null && (publishedAt.get(r.post) == null || t > timeValue(publishedAt.get(r.post)))) publishedAt.set(r.post, r.published);
  }
  for (const j of state.jobs || []) {
    if (isPendingJob(j)) pendingCount.set(j.post, (pendingCount.get(j.post) || 0) + 1);
  }
  return {publishedCount, pendingCount, publishedAt};
}

// V8.1.5: import-date range filter for the library. fromDate / toDate
// are 'YYYY-MM-DD' calendar dates in the workspace timezone (or '' for
// no bound); both bounds are inclusive. A post with no usable import date
// cannot be placed in any range, so it is excluded while a bound is set
// (it still shows with no bounds, and its card reads '未记录导入日期').
// Always call after the search/status filters and before sortRows().
export function filterByImportedDate(rows, fromDate, toDate, zone = 'Europe/Athens') {
  if (!fromDate && !toDate) return [...(rows || [])];
  return (rows || []).filter(row => {
    const day = zonedDate(row?.importedAt, zone);
    if (!day) return false;
    if (fromDate && day < fromDate) return false;
    if (toDate && day > toDate) return false;
    return true;
  });
}

// Records / collection sort keys. 'captured' is the last metrics-update
// time; a record never collected has no captured time and sorts last.
export function compareRecords(a, b, sortKey = 'published-desc') {
  switch (sortKey) {
    case 'likes-asc': return compareNumbers(a?.likes, b?.likes, 1);
    case 'likes-desc': return compareNumbers(a?.likes, b?.likes, -1);
    case 'comments-asc': return compareNumbers(a?.comments, b?.comments, 1);
    case 'comments-desc': return compareNumbers(a?.comments, b?.comments, -1);
    case 'shares-asc': return compareNumbers(a?.shares, b?.shares, 1);
    case 'shares-desc': return compareNumbers(a?.shares, b?.shares, -1);
    case 'total-asc': return compareNumbers(totalEngagement(a), totalEngagement(b), 1);
    case 'total-desc': return compareNumbers(totalEngagement(a), totalEngagement(b), -1);
    case 'published-asc': return compareTimes(a?.published, b?.published, 1);
    case 'published-desc': return compareTimes(a?.published, b?.published, -1);
    case 'captured-asc': return compareTimes(a?.captured, b?.captured, 1);
    case 'captured-desc': return compareTimes(a?.captured, b?.captured, -1);
    default: return compareTimes(a?.published, b?.published, -1);
  }
}
