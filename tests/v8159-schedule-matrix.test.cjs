'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

async function loadMatrixModule() {
  const url = pathToFileURL(path.join(ROOT, 'src', 'renderer', 'schedule-matrix.mjs')).href;
  return import(url);
}

test('V8.1.62: package version is 8.1.62 and timeline panel is wired into App & UI', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.62');

  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'App.jsx'), 'utf8');
  assert.match(appSrc, /import\s*\{\s*ScheduleMatrixView\s*\}\s*from\s*'\.\/ScheduleMatrix\.jsx'/);
  assert.match(appSrc, /\['timeline','timeline','排帖时间表'\]/);
  assert.match(appSrc, /case\s*'timeline'\s*:\s*view\s*=\s*<ScheduleMatrixView/);

  const uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui.jsx'), 'utf8');
  assert.match(uiSrc, /timeline\s*:/);

  const matrixJsx = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ScheduleMatrix.jsx'), 'utf8');
  assert.match(matrixJsx, /专页帖/);
  assert.match(matrixJsx, /小组帖/);
  assert.match(matrixJsx, /00:00\s*–\s*24:00/);
});

test('V8.1.62: 24-hour matrix buckets Page vs Group posts across multiple pages', async () => {
  const { buildDayScheduleMatrix } = await loadMatrixModule();
  // Use UTC for deterministic clock assertions
  const state = {
    settings: { timezone: 'UTC' },
    pages: [
      { id: '1001', name: 'Page Alpha' },
      { id: '1002', name: 'Page Beta' },
      { id: '1003', name: 'Page Gamma' },
    ],
    groups: [
      { id: 'g1', name: 'Group One' },
      { id: 'g2', name: 'Group Two' },
    ],
    posts: [
      { id: 'p1', foreign: 'Post 1' },
      { id: 'p2', foreign: 'Post 2' },
      { id: 'p3', foreign: 'Post 3' },
      { id: 'p4', foreign: 'Post 4' },
    ],
    jobs: [
      { id: 'j1', page: '1001', post: 'p1', target: '@page', time: '2026-12-09T09:10:00.000Z', status: 'armed' },
      { id: 'j2', page: '1001', post: 'p2', target: 'g1', time: '2026-12-09T09:25:00.000Z', status: 'waiting_interval' },
      { id: 'j3', page: '1001', post: 'p3', target: 'g2', time: '2026-12-09T09:45:00.000Z', status: 'queued' },
      { id: 'j4', page: '1002', post: 'p4', target: '@page', time: '2026-12-09T14:05:00.000Z', status: 'draft' },
      // Canceled job must be ignored
      { id: 'j_cancel', page: '1003', post: 'p1', target: 'g1', time: '2026-12-09T09:30:00.000Z', status: 'canceled' },
    ],
    records: [],
  };

  const m = buildDayScheduleMatrix(state, '2026-12-09', {
    timezone: 'UTC',
    nowMs: Date.parse('2026-12-09T09:30:00.000Z'),
  });

  assert.equal(m.rows.length, 24);
  assert.equal(m.rows[0].range, '00:00–01:00');
  assert.equal(m.rows[23].range, '23:00–24:00');
  assert.equal(m.rows[9].isCurrentHour, true);
  assert.equal(m.rows[10].isCurrentHour, false);

  // Page Alpha at 09:00: 1 page post + 2 group posts scheduled
  assert.equal(m.rows[9].cellsByPage['1001'].page.scheduled, 1);
  assert.equal(m.rows[9].cellsByPage['1001'].page.published, 0);
  assert.equal(m.rows[9].cellsByPage['1001'].group.scheduled, 2);
  assert.equal(m.rows[9].cellsByPage['1001'].group.published, 0);

  // Page Beta at 14:00: 1 page post scheduled
  assert.equal(m.rows[14].cellsByPage['1002'].page.scheduled, 1);
  assert.equal(m.rows[14].cellsByPage['1002'].group.scheduled, 0);

  // Page Gamma: canceled job ignored -> total 0
  const gammaSum = m.pages.find(p => p.pageId === '1003');
  assert.equal(gammaSum.total, 0);

  assert.equal(m.daySummary.scheduled, 4);
  assert.equal(m.daySummary.pageScheduled, 2);
  assert.equal(m.daySummary.groupScheduled, 2);
  assert.equal(m.daySummary.published, 0);
  assert.equal(m.daySummary.activePageCount, 2);
  assert.equal(m.daySummary.totalPageCount, 3);
  assert.equal(m.daySummary.coveredHoursCount, 2);
});

test('V8.1.62: job scheduled at 09:00 but published at 10:00 cancels 09:00 scheduled count and records at 10:00', async () => {
  const { buildDayScheduleMatrix } = await loadMatrixModule();
  const state = {
    settings: { timezone: 'UTC' },
    pages: [{ id: '2001', name: 'Page Shift' }],
    groups: [{ id: 'g10', name: 'Target Group' }],
    posts: [
      { id: 'post_shift', foreign: 'Delayed video post' },
      { id: 'post_still_9', foreign: 'Still waiting at 9' },
    ],
    jobs: [
      {
        id: 'job_9_to_10',
        page: '2001',
        post: 'post_shift',
        target: 'g10',
        time: '2026-12-09T09:15:00.000Z',
        status: 'posted',
        publishedAt: '2026-12-09T10:08:00.000Z',
        finishedAt: '2026-12-09T10:09:00.000Z',
      },
      {
        id: 'job_still_9',
        page: '2001',
        post: 'post_still_9',
        target: '@page',
        time: '2026-12-09T09:40:00.000Z',
        status: 'armed',
      },
    ],
    records: [
      {
        id: 'rec_1',
        page: '2001',
        post: 'post_shift',
        target: 'g10',
        published: '2026-12-09T10:08:00.000Z',
        link: 'https://www.facebook.com/groups/g10/posts/999/',
        contentSnapshot: { jobId: 'job_9_to_10', caption: 'Delayed video post' },
      },
    ],
  };

  const m = buildDayScheduleMatrix(state, '2026-12-09', { timezone: 'UTC' });

  // 09:00 group slot MUST be 0 (cancelled once published at 10:08!), while 09:00 page post stays 1
  assert.equal(m.rows[9].cellsByPage['2001'].group.scheduled, 0);
  assert.equal(m.rows[9].cellsByPage['2001'].group.published, 0);
  assert.equal(m.rows[9].cellsByPage['2001'].page.scheduled, 1);

  // 10:00 group slot MUST have exactly 1 published (no double counting of job + record!)
  const cell10 = m.rows[10].cellsByPage['2001'].group;
  assert.equal(cell10.published, 1);
  assert.equal(cell10.scheduled, 0);
  assert.equal(cell10.items.length, 1);
  assert.equal(cell10.items[0].shiftedFromSchedule, true);
  assert.equal(cell10.items[0].scheduledHm, '09:15');
  assert.equal(cell10.items[0].hm, '10:08');
  assert.equal(m.daySummary.published, 1);
  assert.equal(m.daySummary.scheduled, 1);
});

test('V8.1.62: cross-midnight publish moves slot to next day; archived jobs & nurture filtering & timezone work properly', async () => {
  const { buildDayScheduleMatrix } = await loadMatrixModule();
  // Timezone Asia/Shanghai (UTC+8):
  // 2026-12-09T15:50:00Z -> 2026-12-09 23:50 CST
  // 2026-12-09T16:05:00Z -> 2026-12-10 00:05 CST
  const state = {
    settings: { timezone: 'Asia/Shanghai' },
    pages: [{ id: '3001', name: 'Shanghai Page' }],
    groups: [{ id: 'g30', name: 'Group 30' }],
    posts: [
      { id: 'p_mid', foreign: 'Midnight shift' },
      { id: 'p_arch', foreign: 'Archived job record' },
      { id: 'p_fail', foreign: 'Failed post' },
    ],
    jobs: [
      {
        id: 'job_mid',
        page: '3001',
        post: 'p_mid',
        target: '@page',
        time: '2026-12-09T15:50:00.000Z',
        status: 'needs_review',
        submissionAttemptedAt: '2026-12-09T16:05:00.000Z',
      },
      {
        id: 'job_fail',
        page: '3001',
        post: 'p_fail',
        target: 'g30',
        time: '2026-12-09T02:30:00.000Z', // 10:30 CST
        status: 'failed',
        error: 'Network timeout',
      },
    ],
    records: [
      // Record reconciles job_mid even before job status became posted
      {
        id: 'rec_mid',
        page: '3001',
        post: 'p_mid',
        target: '@page',
        published: '2026-12-09T16:05:00.000Z', // 2026-12-10 00:05 CST
        link: 'https://www.facebook.com/3001/posts/111',
      },
      // Archived job: record exists without any job row
      {
        id: 'rec_arch',
        page: '3001',
        post: 'p_arch',
        target: 'g30',
        published: '2026-12-09T03:20:00.000Z', // 2026-12-09 11:20 CST
        link: 'https://www.facebook.com/groups/g30/posts/222',
      },
      // Personal nurture record MUST be excluded
      {
        id: 'rec_nurture',
        page: '3001',
        post: 'p_arch',
        target: '@profile',
        isNurture: true,
        identityType: 'personal',
        published: '2026-12-09T03:25:00.000Z',
        link: 'https://www.facebook.com/3001/posts/333',
      },
    ],
  };

  const day9 = buildDayScheduleMatrix(state, '2026-12-09', { timezone: 'Asia/Shanghai' });
  const day10 = buildDayScheduleMatrix(state, '2026-12-10', { timezone: 'Asia/Shanghai' });

  // 2026-12-09 23:00 slot cancelled (published next day at 00:05)
  assert.equal(day9.rows[23].cellsByPage['3001'].page.scheduled, 0);
  assert.equal(day9.rows[23].cellsByPage['3001'].page.published, 0);
  assert.equal(day9.rows[23].cellsByPage['3001'].page.review, 0);

  // 2026-12-09 11:00 group slot shows archived published record (11:20 CST), nurture excluded
  assert.equal(day9.rows[11].cellsByPage['3001'].group.published, 1);
  assert.equal(day9.daySummary.published, 1);
  assert.equal(day9.daySummary.scheduled, 0);
  assert.equal(day9.daySummary.failed, 1);

  // 2026-12-10 00:00 page slot has the midnight-shifted published post!
  assert.equal(day10.rows[0].cellsByPage['3001'].page.published, 1);
  assert.equal(day10.rows[0].cellsByPage['3001'].page.items[0].shiftedFromSchedule, true);
  assert.equal(day10.rows[0].cellsByPage['3001'].page.items[0].scheduledDateStr, '2026-12-09');
  assert.equal(day10.rows[0].cellsByPage['3001'].page.items[0].scheduledHm, '23:50');
  assert.equal(day10.rows[0].cellsByPage['3001'].page.items[0].hm, '00:05');
});
