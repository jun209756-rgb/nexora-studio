'use strict';
// V8.1.6: run-now counting + cleanup / archive whitelist (pure logic).
// No Facebook, no browser, no real posting.
const test = require('node:test');
const assert = require('node:assert/strict');

let counts;
test.before(async () => {
  counts = await import('../src/renderer/counts.mjs');
});

function job(id, status, extra = {}) {
  return {id, status, mode: 'automatic', ...extra};
}

test('requiresLinkCheck: needs_review / awaiting_review / submissionAttemptedAt are all excluded', () => {
  const {requiresLinkCheck} = counts;
  assert.equal(requiresLinkCheck(job('a', 'needs_review')), true);
  assert.equal(requiresLinkCheck(job('b', 'awaiting_review')), true);
  // A queued job that already entered submission is also blocked.
  assert.equal(requiresLinkCheck(job('c', 'queued', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'})), true);
  assert.equal(requiresLinkCheck(job('d', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'})), true);
  assert.equal(requiresLinkCheck(job('e', 'queued')), false);
  assert.equal(requiresLinkCheck(job('f', 'paused')), false);
  assert.equal(requiresLinkCheck(job('g', 'failed')), false);
});

test('runNowPlan: 10 jobs with 9 pending review count as 1 startable', () => {
  const {runNowPlan} = counts;
  const jobs = [
    job('ok-1', 'queued'),
    job('r-1', 'needs_review'),
    job('r-2', 'needs_review'),
    job('r-3', 'needs_review'),
    job('r-4', 'needs_review'),
    job('r-5', 'needs_review'),
    job('r-6', 'needs_review'),
    job('r-7', 'needs_review'),
    job('r-8', 'needs_review'),
    job('r-9', 'awaiting_review'),
  ];
  const plan = runNowPlan(jobs, []);
  assert.deepEqual(plan.ids, ['ok-1']);
  assert.equal(plan.skipped.length, 9);
  assert.equal(plan.requested, 10);
  assert.ok(plan.skipped.every(s => s.reason.includes('待核查')));
});

test('runNowPlan: review-mode jobs and non-startable statuses are skipped, not counted', () => {
  const {runNowPlan} = counts;
  const jobs = [
    job('auto', 'queued'),
    job('manual', 'queued', {mode: 'review'}),
    job('armed', 'armed'),
    job('posted', 'posted'),
    job('running', 'running'),
  ];
  const plan = runNowPlan(jobs, []);
  assert.deepEqual(plan.ids, ['auto']);
  assert.equal(plan.skipped.length, 4);
  assert.ok(plan.skipped.some(s => s.id === 'manual' && s.reason.includes('人工确认')));
});

test('runNowPlan: selection narrows the scope; empty selection means the whole list', () => {
  const {runNowPlan} = counts;
  const jobs = [job('a', 'queued'), job('b', 'queued'), job('c', 'needs_review')];
  assert.deepEqual(runNowPlan(jobs, ['b', 'c']).ids, ['b']);
  assert.deepEqual(runNowPlan(jobs, []).ids, ['a', 'b']);
});

test('startPlan: review-mode jobs are included for scheduled start', () => {
  const {startPlan} = counts;
  const jobs = [job('auto', 'queued'), job('manual', 'queued', {mode: 'review'}), job('r', 'needs_review')];
  const plan = startPlan(jobs, []);
  assert.deepEqual(plan.ids, ['auto', 'manual']);
  assert.equal(plan.skipped.length, 1);
});

test('cleanupPlan: only queued / canceled / failed are deleted; posted, review and running are never deleted', () => {
  const {cleanupPlan} = counts;
  const jobs = [
    job('q', 'queued'), job('c', 'canceled'), job('f', 'failed'),
    job('p', 'posted'), job('r', 'needs_review'), job('w', 'awaiting_review'),
    job('run', 'running'), job('a', 'armed'), job('pa', 'paused'),
  ];
  const plan = cleanupPlan(jobs, [], ['queued', 'canceled', 'failed', 'posted', 'needs_review', 'awaiting_review', 'running', 'armed', 'paused']);
  assert.deepEqual(plan.ids.sort(), ['c', 'f', 'q']);
  assert.ok(!plan.ids.includes('p'), 'posted must never be deleted, only archived');
  assert.ok(!plan.ids.includes('r') && !plan.ids.includes('w'), 'review jobs must never be deleted');
  assert.ok(!plan.ids.includes('run'), 'running jobs must never be deleted');
  assert.ok(plan.skipped.some(s => s.id === 'p' && s.reason.includes('仅可归档')));
  assert.ok(plan.skipped.some(s => s.id === 'r' && s.reason.includes('仅可归档')));
  assert.ok(plan.skipped.some(s => s.id === 'run' && s.reason.includes('请求停止')));
});

test('cleanupSelectedPlan: 清理已选 only cleans selected cleanable jobs and reports the rest as skipped', () => {
  const {cleanupSelectedPlan} = counts;
  const jobs = [job('q', 'queued'), job('p', 'posted'), job('r', 'needs_review'), job('c', 'canceled')];
  const plan = cleanupSelectedPlan(jobs, ['q', 'p', 'r']);
  assert.deepEqual(plan.ids, ['q']);
  assert.equal(plan.skipped.length, 2);
  assert.ok(plan.skipped.some(s => s.id === 'p' && s.reason.includes('仅可归档')));
  assert.ok(plan.skipped.some(s => s.id === 'r' && s.reason.includes('仅可归档')));
  assert.ok(!plan.ids.includes('c'), 'unselected jobs are out of scope');
});

test('cleanupPlan: single-row delete allows armed / paused, bulk cleanup never does', () => {
  const {cleanupPlan, ROW_DELETABLE_STATUSES} = counts;
  const jobs = [job('a', 'armed'), job('p', 'paused'), job('q', 'queued')];
  const bulk = cleanupPlan(jobs, [], ['armed', 'paused', 'queued']);
  assert.deepEqual(bulk.ids, ['q']);
  const row = cleanupPlan(jobs, [], ['armed', 'paused'], ROW_DELETABLE_STATUSES);
  assert.deepEqual(row.ids.sort(), ['a', 'p']);
});
test('archivePlan: review and posted are archivable; records are kept by contract (never in a cleanup plan)', () => {
  const {archivePlan, cleanupPlan} = counts;
  const jobs = [job('r', 'needs_review'), job('w', 'awaiting_review'), job('p', 'posted'), job('q', 'queued'), job('run', 'running')];
  const archived = archivePlan(jobs, []);
  assert.deepEqual(archived.ids.sort(), ['p', 'r', 'w']);
  assert.ok(archived.skipped.some(s => s.id === 'run' && s.reason.includes('请求停止')));
  const reviewOnly = archivePlan(jobs, [], ['needs_review', 'awaiting_review']);
  assert.deepEqual(reviewOnly.ids.sort(), ['r', 'w']);
  assert.ok(!reviewOnly.ids.includes('p'), 'review-only bulk archive must not touch posted jobs');
  // The same jobs must never appear in a cleanup (delete) plan.
  const cleaned = cleanupPlan(jobs, [], ['needs_review', 'awaiting_review', 'posted']);
  assert.deepEqual(cleaned.ids, []);
});

test('rowActions: per-status action table', () => {
  const {rowActions} = counts;
  assert.deepEqual(rowActions(job('a', 'queued')), ['delete', 'edit', 'start']);
  assert.deepEqual(rowActions(job('a', 'armed')), ['delete', 'edit', 'pause']);
  assert.deepEqual(rowActions(job('a', 'paused')), ['delete', 'resume', 'edit']);
  assert.deepEqual(rowActions(job('a', 'failed')), ['delete', 'rerun']);
  assert.deepEqual(rowActions(job('a', 'needs_review')), ['recheck', 'refill', 'cancel', 'archive']);
  assert.deepEqual(rowActions(job('a', 'awaiting_review')), ['recheck', 'refill', 'cancel', 'archive']);
  assert.deepEqual(rowActions(job('a', 'canceled')), ['cleanup']);
  assert.deepEqual(rowActions(job('a', 'posted')), ['view-link', 'archive']);
  assert.deepEqual(rowActions(job('a', 'running')), ['stop']);
  // A failed job that already entered submission is a review job, not a rerun.
  assert.deepEqual(rowActions(job('a', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'})), ['recheck', 'refill', 'cancel', 'archive']);
});

test('summarizeStartResult: accepts the current {started: count, failed: []} shape and the future {started: [ids], skipped: []} shape', () => {
  const {summarizeStartResult} = counts;
  const local = [{id: 'r-1', reason: '待核查：需先核对真实发布链接'}];
  const current = summarizeStartResult({started: 1, failed: [{id: 'x', error: '账号未绑定'}]}, ['a', 'r-1'], local);
  assert.equal(current.requested, 2);
  assert.equal(current.started, 1);
  assert.equal(current.startedIds, null);
  assert.equal(current.failed.length, 1);
  assert.deepEqual(current.skipped, local);
  const future = summarizeStartResult({started: ['a'], skipped: [{id: 'r-1', reason: '待核查'}]}, ['a', 'r-1'], local);
  assert.equal(future.started, 1);
  assert.deepEqual(future.startedIds, ['a']);
  assert.equal(future.skipped.length, 1);
  assert.equal(future.skipped[0].reason, '待核查');
});
