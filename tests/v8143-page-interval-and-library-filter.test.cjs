'use strict';
// V8.1.44:
// 1) 同专页发布间隔（分钟）端到端修复：
//    - 一键排帖 / 单帖排帖填写短间隔（如 2 分钟）时，不再被 2–5 分钟随机防碰撞或随机偏移拉长成 3–5 分钟；
//    - 创建/重排的任务行持久化保存 intervalMinutes，调度器 tick()、逾期顺延、立即执行 startNow()、
//      倒计时面板 deriveJobBlockers() 全部优先按任务自身 intervalMinutes 执行，不再被配置中心默认间隔（如 3/15 分钟）覆盖。
// 2) 帖文库一键过滤「未发布且未排帖」/「已发布 / 已排帖」/「仅已发布」/「排帖待发布」及实时计数。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  createDomain,
  defaultState,
  resolveJobPageInterval,
  replanJobTimes,
  applyReplannedTimes,
} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const panel = require('../src/main/scheduler-panel.cjs');

function makeState(settingsOverride = {}) {
  const s = defaultState();
  s.settings = {...s.settings, defaultPageIntervalMinutes: 3, publishIntervalMinutes: 3, ...settingsOverride};
  s.pages = [{id: 'page_1', name: '正统之光', url: 'https://www.facebook.com/page_1'}];
  s.groups = [
    {id: 'g1', name: '小组 1', url: 'https://www.facebook.com/groups/g1'},
    {id: 'g2', name: '小组 2', url: 'https://www.facebook.com/groups/g2'},
    {id: 'g3', name: '小组 3', url: 'https://www.facebook.com/groups/g3'},
    {id: 'g4', name: '小组 4', url: 'https://www.facebook.com/groups/g4'},
  ];
  s.accounts = [{id: 'acc_1', name: 'Myron Gibson', status: 'verified'}];
  s.bindings = [{page: 'page_1', account: 'acc_1'}];
  s.pools = s.groups.map(g => ({page: 'page_1', group: g.id, enabled: true}));
  s.posts = [
    {id: 'post_1', foreign: 'Caption 1', zh: ''},
    {id: 'post_2', foreign: 'Caption 2', zh: ''},
  ];
  return s;
}

function makeMemoryStore(initialState) {
  let state = structuredClone(initialState);
  return {
    read: () => structuredClone(state),
    update: (_label, fn) => {
      const next = structuredClone(state);
      const res = fn(next);
      state = next;
      return res;
    },
  };
}

test('V8.1.44: package version is 8.1.44', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.60');
});

test('V8.1.44: createJobs with intervalMinutes=2 and randomizeTimes=true spaces jobs by exact 2 minutes (not 3-5m) and persists intervalMinutes', () => {
  const store = makeMemoryStore(makeState({defaultPageIntervalMinutes: 3, publishIntervalMinutes: 3}));
  const domain = createDomain(store);
  const startAt = '2026-12-02T12:00:01.000Z';
  const entries = ['g1', 'g2', 'g3', 'g4'].map(target => ({
    post: 'post_1',
    page: 'page_1',
    target,
    accounts: ['acc_1'],
  }));

  // Run multiple times to prove randomGapMs / randomizeTimes never stretches 2 min to 3-5 min
  for (let round = 0; round < 10; round++) {
    const s = makeState({defaultPageIntervalMinutes: 3, publishIntervalMinutes: 3});
    const st = makeMemoryStore(s);
    const dom = createDomain(st);
    const jobs = dom.createJobs({entries, startAt, intervalMinutes: 2, mode: 'automatic', randomizeTimes: true});
    assert.equal(jobs.length, 4);
    assert.equal(jobs[0].time, startAt, 'first job respects exact startAt without random delay');
    for (let i = 0; i < jobs.length; i++) {
      assert.equal(jobs[i].intervalMinutes, 2, 'each job persists its batch intervalMinutes=2');
      if (i > 0) {
        const diffMs = Date.parse(jobs[i].time) - Date.parse(jobs[i - 1].time);
        assert.equal(diffMs, 2 * 60000, `round ${round} job ${i} gap should be exact 2 min, got ${diffMs / 60000} min`);
      }
    }
  }

  // Also check intervalMinutes=0 persists 0 and resolves 0
  const zeroJobs = domain.createJobs({
    entries: [{post: 'post_2', page: 'page_1', target: '@page', accounts: ['acc_1']}],
    startAt,
    intervalMinutes: 0,
    mode: 'automatic',
    randomizeTimes: true,
  });
  assert.equal(zeroJobs[0].intervalMinutes, 0);
  assert.equal(resolveJobPageInterval(zeroJobs[0], {defaultPageIntervalMinutes: 15}), 0);
  assert.equal(resolveJobPageInterval({id: 'legacy'}, {defaultPageIntervalMinutes: 12}), 12);
});

test('V8.1.44: scheduler tick and scheduler-panel honor per-job intervalMinutes=2 even when global setting is 3 minutes', async () => {
  const baseMs = Date.parse('2026-12-02T12:00:00.000Z');
  let nowMs = baseMs + 90 * 1000; // 1m30s after job 1 finished

  const s = makeState({
    schedulerEnabled: true,
    overdueMaxMinutes: 60,
    overduePolicy: 'confirm',
    defaultPageIntervalMinutes: 3,
    publishIntervalMinutes: 3,
    maxBrowsers: 2,
  });
  s.jobs = [
    {
      id: 'job_1',
      page: 'page_1',
      post: 'post_1',
      target: 'g1',
      account: 'acc_1',
      accounts: ['acc_1'],
      mode: 'automatic',
      status: 'posted',
      intervalMinutes: 2,
      time: new Date(baseMs - 60000).toISOString(),
      created: new Date(baseMs - 120000).toISOString(),
      intervalBaseAt: new Date(baseMs).toISOString(),
      finishedAt: new Date(baseMs - 5000).toISOString(),
    },
    {
      id: 'job_2',
      page: 'page_1',
      post: 'post_1',
      target: 'g2',
      account: 'acc_1',
      accounts: ['acc_1'],
      mode: 'automatic',
      status: 'armed',
      armedAt: new Date(baseMs - 120000).toISOString(),
      intervalMinutes: 2,
      time: new Date(baseMs + 60000).toISOString(), // due already, gated by intervalBaseAt + 2 min
      created: new Date(baseMs - 110000).toISOString(),
    },
  ];

  // Panel blocker matches 2 min (baseMs + 2m), NOT settings 3 min (baseMs + 3m)
  const blockers = panel.deriveJobBlockers(s.jobs, {intervalMinutes: 3, nowMs, queue: null, pages: s.pages, bindings: s.bindings});
  assert.equal(blockers.get('job_2').intervalReadyAtMs, baseMs + 2 * 60000, 'UI blocker countdown must use job.intervalMinutes=2');

  const store = makeMemoryStore(s);
  const prepared = [];
  const browser = {
    listTasks: () => [],
    prepare: (id, opts) => { prepared.push({id, ...opts}); },
    cancel: () => {},
  };
  const logger = {info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false, logger, version: '8.1.44'});

  // At +1m30s: still blocked until +2m00s (NOT +3m00s)
  await scheduler.tick();
  assert.equal(prepared.length, 0);
  const rowWaiting = store.read().jobs.find(j => j.id === 'job_2');
  assert.equal(rowWaiting.status, 'waiting_interval');
  assert.equal(rowWaiting.delayUntil, new Date(baseMs + 2 * 60000).toISOString(), 'delayUntil must be +2 min, not +3 min');

  // At +2m01s: under old bug (3 min) this was STILL blocked; now it dispatches immediately!
  nowMs = baseMs + 121 * 1000;
  await scheduler.tick();
  assert.deepEqual(prepared.map(p => p.id), ['job_2'], 'job_2 dispatches right after 2 min interval');

  scheduler.close();
});

test('V8.1.44: startNow and replan preserve/update per-job intervalMinutes', () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  const s = makeState({defaultPageIntervalMinutes: 15, publishIntervalMinutes: 15});
  s.jobs = [
    {id: 'j1', page: 'page_1', post: 'post_1', target: 'g1', account: 'acc_1', accounts: ['acc_1'], mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 1000).toISOString(), intervalMinutes: 2, time: new Date(nowMs + 600000).toISOString(), created: new Date(nowMs - 20000).toISOString()},
    {id: 'j2', page: 'page_1', post: 'post_1', target: 'g2', account: 'acc_1', accounts: ['acc_1'], mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 1000).toISOString(), intervalMinutes: 2, time: new Date(nowMs + 720000).toISOString(), created: new Date(nowMs - 10000).toISOString()},
  ];
  const store = makeMemoryStore(s);
  const browser = {listTasks: () => [], prepare: () => {}, cancel: () => {}};
  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false});
  scheduler.startNow(['j1', 'j2']);
  const after = store.read().jobs;
  assert.equal(after.find(j => j.id === 'j1').time, new Date(nowMs).toISOString());
  assert.equal(after.find(j => j.id === 'j2').time, new Date(nowMs + 2 * 60000).toISOString(), 'startNow honors job.intervalMinutes=2 over default 15');
  scheduler.close();

  // Replan updates job.intervalMinutes too
  const preview = replanJobTimes(after, 'page_1', 4, new Date(nowMs + 300000).toISOString());
  assert.equal(preview[0].intervalMinutes, 4);
  applyReplannedTimes(after, preview);
  assert.equal(after[0].intervalMinutes, 4);
  assert.equal(after[1].intervalMinutes, 4);
});

test('V8.1.44: Library one-click publish/schedule status filter classifies and counts all post states cleanly', async () => {
  const {
    LIBRARY_PUBLISH_FILTERS,
    libraryPublishFilterCounts,
    filterPostsByPublishStatus,
  } = await import('../src/renderer/groups-library.mjs');

  assert.deepEqual(
    LIBRARY_PUBLISH_FILTERS.map(f => f.id),
    ['all', 'unscheduled_unpublished', 'published_or_scheduled', 'published', 'scheduled_pending'],
  );

  const posts = [
    {id: 'p_clean', foreign: 'Never used'},
    {id: 'p_canceled_only', foreign: 'Had canceled job only'},
    {id: 'p_scheduled_armed', foreign: 'Scheduled armed'},
    {id: 'p_failed_only', foreign: 'Failed job still occupying slot'},
    {id: 'p_published_record', foreign: 'Published with record'},
    {id: 'p_both', foreign: 'Published once and scheduled again'},
  ];
  const jobs = [
    {id: 'jc', post: 'p_canceled_only', status: 'canceled'},
    {id: 'ja', post: 'p_scheduled_armed', status: 'armed'},
    {id: 'jf', post: 'p_failed_only', status: 'failed'},
    {id: 'jb', post: 'p_both', status: 'waiting_interval'},
  ];
  const records = [
    {id: 'r1', post: 'p_published_record', link: 'https://www.facebook.com/groups/g1/posts/1/'},
    {id: 'r2', post: 'p_both', link: 'https://www.facebook.com/groups/g2/posts/2/'},
  ];

  const counts = libraryPublishFilterCounts(posts, jobs, records);
  assert.equal(counts.all, 6);
  assert.equal(counts.unscheduled_unpublished, 2, 'clean + canceled-only = 2');
  assert.equal(counts.published_or_scheduled, 4, 'armed + failed + published + both = 4');
  assert.equal(counts.unscheduled_unpublished + counts.published_or_scheduled, counts.all, 'exact partition');
  assert.equal(counts.published, 2);
  assert.equal(counts.scheduled_pending, 2);

  assert.deepEqual(
    filterPostsByPublishStatus(posts, 'unscheduled_unpublished', jobs, records).map(p => p.id),
    ['p_clean', 'p_canceled_only'],
  );
  assert.deepEqual(
    filterPostsByPublishStatus(posts, 'published_or_scheduled', jobs, records).map(p => p.id),
    ['p_scheduled_armed', 'p_failed_only', 'p_published_record', 'p_both'],
  );
  assert.deepEqual(
    filterPostsByPublishStatus(posts, 'published', jobs, records).map(p => p.id),
    ['p_published_record', 'p_both'],
  );
  assert.deepEqual(
    filterPostsByPublishStatus(posts, 'scheduled_pending', jobs, records).map(p => p.id),
    ['p_scheduled_armed', 'p_both'],
  );
});

test('V8.1.44: static wiring checks for Publishing.jsx library status filter and Settings.jsx live interval save', () => {
  const pubSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Settings.jsx'), 'utf8');

  assert.ok(pubSrc.includes('LIBRARY_PUBLISH_FILTERS'), 'Publishing.jsx must render LIBRARY_PUBLISH_FILTERS');
  assert.ok(pubSrc.includes('library-status-filter') && pubSrc.includes('发布状态'), 'Publishing.jsx must show 发布状态 one-click filter bar');
  assert.ok(pubSrc.includes('intervalMinutes:safeInterval'), 'Publishing.jsx must send safeInterval on jobs:create');
  assert.ok(pubSrc.includes('同专页发布间隔：'), 'Publishing.jsx must display per-job interval details');
  assert.ok(settingsSrc.includes('autoSave({publishIntervalMinutes:n,defaultPageIntervalMinutes:n})'), 'Settings.jsx must auto-save interval immediately on change');
});
