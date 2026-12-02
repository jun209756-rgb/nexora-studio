'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {
  createDomain,
  defaultState,
  clampPageMaxConcurrentBrowsers,
  resolvePageMaxConcurrent,
  effectiveMaxBrowsersForState,
  validateState,
} = require('../src/main/domain.cjs');
const {
  createScheduler,
  findPageBlocker,
  findPageIntervalBlocker,
  planStartNowTimes,
} = require('../src/main/scheduler.cjs');
const {createBrowserService} = require('../src/main/browser.cjs');
const {cleanPublishedLink, postIdentity, targetMatches, SELECTORS} = require('../src/main/browser-selectors.cjs');
const {planBulkRandomSchedule, clampBulkCount} = require('../src/main/bulk-schedule.cjs');

function makeMemStore(initial) {
  let state = structuredClone(initial);
  return {
    read: () => structuredClone(state),
    update: (_label, fn) => {
      const next = structuredClone(state);
      fn(next);
      validateState(next);
      state = next;
    },
    raw: () => state,
  };
}

function makeBaseState() {
  const s = defaultState();
  s.pages = [
    {id: '111', name: '专页A', url: 'https://www.facebook.com/111', maxConcurrentBrowsers: 1},
    {id: '222', name: '专页B', url: 'https://www.facebook.com/222', maxConcurrentBrowsers: 1},
    {id: '333', name: '专页C', url: 'https://www.facebook.com/333', maxConcurrentBrowsers: 1},
  ];
  s.groups = [
    {id: 'g1', name: '小组1', url: 'https://www.facebook.com/groups/g1'},
    {id: 'g2', name: '小组2', url: 'https://www.facebook.com/groups/g2'},
    {id: 'g3', name: '小组3', url: 'https://www.facebook.com/groups/g3'},
    {id: 'g4', name: '小组4', url: 'https://www.facebook.com/groups/g4'},
    {id: 'g5', name: '小组5', url: 'https://www.facebook.com/groups/g5'},
  ];
  s.accounts = [
    {id: 'a1', name: '账号1', status: 'verified', fbid: '5001'},
    {id: 'a2', name: '账号2', status: 'verified', fbid: '5002'},
    {id: 'a3', name: '账号3', status: 'verified', fbid: '5003'},
    {id: 'a4', name: '账号4', status: 'verified', fbid: '5004'},
  ];
  s.bindings = [
    {page: '111', account: 'a1', identity: '专页A'},
    {page: '111', account: 'a2', identity: '专页A'},
    {page: '111', account: 'a3', identity: '专页A'},
    {page: '222', account: 'a2', identity: '专页B'},
    {page: '222', account: 'a4', identity: '专页B'},
    {page: '333', account: 'a3', identity: '专页C'},
  ];
  s.pools = [
    {page: '111', group: 'g1', enabled: true},
    {page: '111', group: 'g2', enabled: true},
    {page: '111', group: 'g3', enabled: true},
    {page: '111', group: 'g4', enabled: true},
    {page: '111', group: 'g5', enabled: true},
    {page: '222', group: 'g1', enabled: true},
    {page: '222', group: 'g2', enabled: true},
    {page: '333', group: 'g3', enabled: true},
  ];
  s.posts = [
    {id: 'p1', foreign: 'Post 1', zh: '', guideNo: '', promo: '', bgId: '', drive: '', publishMode: 'text', publishModeSource: 'auto', aiLabel: true},
    {id: 'p2', foreign: 'Post 2', zh: '', guideNo: '', promo: '', bgId: '', drive: '', publishMode: 'text', publishModeSource: 'auto', aiLabel: true},
    {id: 'p3', foreign: 'Post 3', zh: '', guideNo: '', promo: '', bgId: '', drive: '', publishMode: 'text', publishModeSource: 'auto', aiLabel: true},
  ];
  return s;
}

test('V8.1.29: per-Page maxConcurrentBrowsers cannot exceed bound accounts and auto-clamps on unbind', () => {
  const store = makeMemStore(makeBaseState());
  const domain = createDomain(store);

  // Page 111 has 3 bound accounts -> setting 3 succeeds, 4 throws
  const saved = domain.saveEntity('pages', {id: '111', name: '专页A', maxConcurrentBrowsers: 3});
  assert.equal(saved.maxConcurrentBrowsers, 3);
  assert.equal(resolvePageMaxConcurrent('111', store.read()), 3);

  assert.throws(
    () => domain.saveEntity('pages', {id: '111', name: '专页A', maxConcurrentBrowsers: 4}),
    /不能大于该专页已绑定的账号数量/
  );

  // Reducing bindings to 2 automatically clamps maxConcurrentBrowsers down to 2
  domain.setBindings('111', ['a1', 'a2']);
  assert.equal(store.read().pages.find(p => p.id === '111').maxConcurrentBrowsers, 2);
  assert.equal(resolvePageMaxConcurrent('111', store.read()), 2);

  // Page with 0 bound accounts cannot set > 1
  domain.setBindings('333', []);
  assert.throws(
    () => domain.saveEntity('pages', {id: '333', name: '专页C', maxConcurrentBrowsers: 2}),
    /尚未绑定账号/
  );
  assert.equal(clampPageMaxConcurrentBrowsers(5, 2), 2);
});

test('V8.1.29: scheduler dispatches concurrent same-Page jobs on distinct accounts up to maxConcurrentBrowsers and runs different Pages independently', async () => {
  const s = makeBaseState();
  s.pages.find(p => p.id === '111').maxConcurrentBrowsers = 2;
  const nowMs = Date.parse('2026-11-30T12:00:00.000Z');
  s.jobs = [
    {id: 'j1', page: '111', post: 'p1', target: 'g1', account: 'a1', accounts: ['a1', 'a2', 'a3'], time: new Date(nowMs - 30000).toISOString(), mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 60000).toISOString(), created: new Date(nowMs - 60000).toISOString(), caption: 'c1'},
    {id: 'j2', page: '111', post: 'p2', target: 'g2', account: 'a1', accounts: ['a1', 'a2', 'a3'], time: new Date(nowMs - 20000).toISOString(), mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 60000).toISOString(), created: new Date(nowMs - 50000).toISOString(), caption: 'c2'},
    {id: 'j3', page: '111', post: 'p3', target: 'g3', account: 'a1', accounts: ['a1', 'a2', 'a3'], time: new Date(nowMs - 10000).toISOString(), mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 60000).toISOString(), created: new Date(nowMs - 40000).toISOString(), caption: 'c3'},
    // Different Page 222 on account a4
    {id: 'j4', page: '222', post: 'p1', target: '@page', account: 'a4', accounts: ['a4'], time: new Date(nowMs - 5000).toISOString(), mode: 'automatic', status: 'armed', armedAt: new Date(nowMs - 60000).toISOString(), created: new Date(nowMs - 30000).toISOString(), caption: 'c4'},
  ];

  // Effective browser slots auto-scale across all bound Pages (2 + 1 + 1 = 4 >= default 2)
  assert.ok(effectiveMaxBrowsersForState(s) >= 4);

  const store = makeMemStore(s);
  const runningTasks = [];
  const calls = [];
  const browser = {
    listTasks: () => runningTasks,
    prepare: (id, opts) => {
      const job = store.read().jobs.find(j => j.id === id);
      const acc = opts.accountId || job.account;
      calls.push({id, acc, opts});
      runningTasks.push({id: 'task_' + id, jobId: id, type: 'publish', status: 'running', accountId: acc, accountIds: [acc]});
      store.update('running', st => { st.jobs.find(j => j.id === id).status = 'running'; });
    },
    cancel: () => {},
  };

  const scheduler = createScheduler({store, browser, now: () => nowMs, autoTick: false});
  await scheduler.tick();

  // j1 (Page 111 on a1), j2 (Page 111 on free backup a2!), and j4 (Page 222 on a4) ALL dispatched in parallel!
  // j3 (Page 111's 3rd job) waited because Page 111 maxConcurrentBrowsers = 2.
  assert.deepEqual(calls.map(c => c.id), ['j1', 'j2', 'j4']);
  assert.equal(calls[0].acc, 'a1');
  assert.equal(calls[1].acc, 'a2', 'j2 automatically selected idle backup account a2 while a1 was busy');
  assert.equal(calls[2].acc, 'a4', 'different Page 222 ran independently without waiting');
  assert.equal(store.read().jobs.find(j => j.id === 'j3').status, 'armed');

  // When j1 finishes (even right now, within interval!), j3 immediately dispatches because Page 111 concurrency = 2
  runningTasks.splice(0, 1);
  store.update('j1 done', st => {
    const j1 = st.jobs.find(j => j.id === 'j1');
    j1.status = 'posted';
    j1.intervalBaseAt = new Date(nowMs).toISOString();
  });
  await scheduler.tick();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].id, 'j3');
  assert.equal(calls[3].acc, 'a1');

  // Verify findPageBlocker & findPageIntervalBlocker backward compatibility when maxConcurrent = 1
  const jA = {id: 'a', page: '111', status: 'running', time: '2026-11-30T10:00:00.000Z', created: '2026-11-30T09:00:00.000Z'};
  const jB = {id: 'b', page: '111', status: 'armed', time: '2026-11-30T10:01:00.000Z', created: '2026-11-30T09:01:00.000Z'};
  assert.equal(findPageBlocker(jB, [jA, jB], 1).id, 'a');
  assert.equal(findPageBlocker(jB, [jA, jB], 2), null);
  const doneA = {id: 'a', page: '111', status: 'posted', intervalBaseAt: new Date(nowMs - 60000).toISOString(), time: '2026-11-30T10:00:00.000Z', created: '2026-11-30T09:00:00.000Z'};
  assert.ok(findPageIntervalBlocker(jB, [doneA, jB], nowMs, 15));
  assert.equal(findPageIntervalBlocker(jB, [doneA, jB], nowMs, 15, {maxConcurrent: 2}), null);

  // Verify planStartNowTimes waves with concurrencyByPage
  const startNowJobs = [
    {id: 's1', page: '111', time: '2026-11-30T10:00:00.000Z', created: '2026-11-30T09:00:00.000Z'},
    {id: 's2', page: '111', time: '2026-11-30T10:01:00.000Z', created: '2026-11-30T09:01:00.000Z'},
    {id: 's3', page: '111', time: '2026-11-30T10:02:00.000Z', created: '2026-11-30T09:02:00.000Z'},
  ];
  const waves = planStartNowTimes(startNowJobs, nowMs, 15, new Map([['111', 2]]));
  assert.equal(waves[0].timeMs, nowMs);
  assert.equal(waves[1].timeMs, nowMs);
  assert.equal(waves[2].timeMs, nowMs + 15 * 60000);
  scheduler.close();
});

test('V8.1.29: recheckPublishedLink treats group pending-approval posts on my_pending_content as published success and returns link', async t => {
  const s = makeBaseState();
  const jobId = 'job_pending_test_1';
  s.jobs = [{
    id: jobId,
    page: '111',
    post: 'p1',
    target: 'g1',
    account: 'a1',
    accounts: ['a1', 'a2'],
    time: '2026-11-30T12:00:00.000Z',
    mode: 'automatic',
    status: 'needs_review',
    submissionAttemptedAt: '2026-11-30T12:00:05.000Z',
    caption: 'Pending test post',
    created: '2026-11-30T11:50:00.000Z',
  }];
  const store = makeMemStore(s);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8129-pending-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  let curUrl = 'https://www.facebook.com/';
  const visited = [];
  const emptyLoc = {count: async () => 0, nth() { return this; }, first() { return this; }, isVisible: async () => false, locator() { return emptyLoc; }};
  const oneLoc = (extra = {}) => ({count: async () => 1, nth() { return this; }, first() { return this; }, isVisible: async () => true, ...extra});
  const fakePage = {
    url: () => curUrl,
    isClosed: () => false,
    goto: async u => { curUrl = u; visited.push(u); },
    bringToFront: async () => {},
    close: async () => {},
    keyboard: {press: async () => {}},
    locator: sel => sel === 'body' ? oneLoc({innerText: async () => 'Facebook'}) : sel === SELECTORS.authenticated ? oneLoc() : emptyLoc,
    evaluate: async fn => {
      if (typeof fn === 'function' && fn.name === 'scanGroupPendingDom') {
        if (curUrl.includes('/my_pending_content')) {
          return {
            isPendingPage: true,
            emptyNotice: false,
            cardCount: 1,
            cards: [{
              postLinks: [],
              authorLinks: ['https://www.facebook.com/111'],
              authorNames: ['专页A'],
              body: 'Pending test post',
              recent: true,
            }],
          };
        }
        return {isPendingPage: false, emptyNotice: false, cardCount: 0, cards: []};
      }
      // Public group feed does NOT contain the pending post
      return {articles: [], hasFeed: true, pendingApproval: false, confirmationLinks: []};
    },
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '5001'}, {name: 'i_user', value: '111'}],
  });

  const service = createBrowserService({
    store,
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    sleep: async () => {},
  });
  t.after(() => service.close());

  const res = service.recheckLink(jobId);
  assert.equal(res.immediate, true, 'manual recheck runs in immediate fast-lane');
  const finished = await service.waitForTask(res.taskId);
  assert.equal(finished.status, 'succeeded', finished.message);
  const updatedJob = store.read().jobs.find(j => j.id === jobId);
  assert.equal(updatedJob.status, 'posted');
  assert.equal(updatedJob.link, `https://www.facebook.com/groups/g1/my_pending_content#pending_${jobId}`);
  assert.ok(visited.some(u => u.includes('/groups/g1/my_pending_content')), 'visited group my_pending_content');
  assert.equal(store.read().records.length, 1);
  assert.equal(store.read().records[0].link, updatedJob.link);

  // Also verify cleanPublishedLink preserves my_pending_content hash
  assert.equal(
    cleanPublishedLink(`https://www.facebook.com/groups/g1/my_pending_content#pending_${jobId}`),
    `https://www.facebook.com/groups/g1/my_pending_content#pending_${jobId}`
  );
  assert.equal(postIdentity(updatedJob.link).pendingApproval, true);
  assert.equal(targetMatches(updatedJob.link, updatedJob, s.pages[0]), true);
});

test('V8.1.29: manual recoverLink and recheckLink run immediately without waiting behind full publish queue', async t => {
  const s = makeBaseState();
  s.settings.maxBrowsers = 1;
  s.jobs = [
    {
      id: 'job_blocking_publish',
      page: '111',
      post: 'p1',
      target: 'g1',
      account: 'a1',
      accounts: ['a1'],
      time: '2026-11-30T12:00:00.000Z',
      mode: 'automatic',
      status: 'armed',
      armedAt: '2026-11-30T11:55:00.000Z',
      caption: 'Slow publish',
      created: '2026-11-30T11:50:00.000Z',
    },
    {
      id: 'job_manual_recover',
      page: '222',
      post: 'p2',
      target: 'g2',
      account: 'a4',
      accounts: ['a4'],
      time: '2026-11-30T11:30:00.000Z',
      mode: 'automatic',
      status: 'needs_review',
      submissionAttemptedAt: '2026-11-30T11:30:10.000Z',
      caption: 'Recover me immediately',
      created: '2026-11-30T11:20:00.000Z',
    },
  ];
  const store = makeMemStore(s);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8129-fastlane-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  let releaseSlowPublish;
  const slowPublishReady = new Promise(resolve => { releaseSlowPublish = resolve; });
  const launchedAccounts = [];

  const service = createBrowserService({
    store,
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async (_folder, _opts, accId) => {
      launchedAccounts.push(accId);
      const ctx = new EventEmitter();
      let tabUrl = accId === 'a4' ? 'https://www.facebook.com/groups/g2/posts/888888/' : 'https://www.facebook.com/groups/g1/';
      const page = {
        url: () => tabUrl,
        isClosed: () => false,
        goto: async u => {
          if (accId === 'a1') await slowPublishReady;
          tabUrl = u;
        },
        bringToFront: async () => {},
        close: async () => {},
        keyboard: {press: async () => {}},
        locator: () => ({count: async () => 0, nth() { return this; }, isVisible: async () => false}),
        evaluate: async () => ({articles: [], hasFeed: true}),
      };
      Object.assign(ctx, {
        pages: () => [page],
        newPage: async () => page,
        setDefaultTimeout: () => {},
        close: async () => {},
        cookies: async () => [{name: 'c_user', value: accId === 'a1' ? '5001' : '5004'}, {name: 'i_user', value: accId === 'a1' ? '111' : '222'}],
      });
      return ctx;
    },
    sleep: async () => {},
  });
  t.after(async () => {
    releaseSlowPublish?.();
    await service.close();
  });

  // Start slow publish task occupying the only browser slot (maxBrowsers = 1)
  const pub = service.prepare('job_blocking_publish', {submit: true});
  await new Promise(r => setTimeout(r, 30));

  // Manual recoverLink on another job MUST finish immediately while slow publish is STILL blocked!
  const rec = service.recoverLink('job_manual_recover');
  assert.equal(rec.immediate, true);
  const recDone = await service.waitForTask(rec.taskId);
  assert.equal(recDone.status, 'needs_user', 'opened browser window immediately without waiting for slow publish');
  assert.ok(launchedAccounts.includes('a4'), 'a4 browser launched immediately even though maxBrowsers=1 was occupied by a1');

  // Unblock and clean up slow publish
  releaseSlowPublish();
  service.cancel(pub.taskId);
  await service.waitForTask(pub.taskId);
});

test('V8.1.29: bulk random one-click schedule respects 1-10 slider, @page max once per post, cross-page dedup, and account rotation', () => {
  assert.equal(clampBulkCount(0), 1);
  assert.equal(clampBulkCount(15), 10);
  assert.equal(clampBulkCount(4), 4);

  const s = makeBaseState();
  // p1 was ALREADY posted to @page by Page 222 and scheduled in g1
  s.records.push({
    id: 'rec1',
    page: '222',
    post: 'p1',
    target: '@page',
    account: 'a4',
    link: 'https://www.facebook.com/222/posts/10001',
    published: '2026-11-30T10:00:00.000Z',
    history: [],
  });
  s.jobs.push({
    id: 'existing_j1',
    page: '222',
    post: 'p1',
    target: 'g1',
    account: 'a4',
    mode: 'automatic',
    status: 'armed',
    time: '2026-11-30T15:00:00.000Z',
  });

  // Deterministic RNG
  let seed = 42;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  const plan = planBulkRandomSchedule({
    posts: s.posts,
    countPerPost: 4,
    pageIds: ['111', '222'],
    includePageHome: true,
    selectedGroupIds: ['g1', 'g2', 'g3', 'g4', 'g5'],
    selectedAccountIds: ['a1', 'a2', 'a3', 'a4'],
    pools: s.pools,
    bindings: s.bindings,
    jobs: s.jobs,
    records: s.records,
    rng,
  });

  // Every post planned up to 4 entries (p1 has 4 available groups g2..g5 since @page & g1 are reserved; p2 & p3 have 6 available targets -> picked 4 each)
  assert.equal(plan.totalPosts, 3);
  assert.equal(plan.totalPlanned, 12);

  // p1 must NEVER get @page or g1 again (cross-Page dedup!)
  const p1Entries = plan.entries.filter(e => e.post === 'p1');
  assert.equal(p1Entries.length, 4);
  assert.equal(p1Entries.some(e => e.target === '@page'), false);
  assert.equal(p1Entries.some(e => e.target === 'g1'), false);

  // For EVERY post, @page appears AT MOST ONCE even though 2 Pages were selected
  for (const post of s.posts) {
    const mine = plan.entries.filter(e => e.post === post.id);
    const pageHomeCount = mine.filter(e => e.target === '@page').length;
    assert.ok(pageHomeCount <= 1, `post ${post.id} got ${pageHomeCount} @page jobs`);
    // All targets for the same post must be distinct
    assert.equal(new Set(mine.map(e => e.target)).size, mine.length);
  }

  // Primary accounts rotate across jobs on Page 111 so concurrent browsers pick different accounts
  const p111Primary = plan.entries.filter(e => e.page === '111').map(e => e.accounts[0]);
  assert.ok(new Set(p111Primary).size > 1, 'primary account rotates across jobs for concurrent execution');

  // Verify createDomain().createJobs accepts the generated entries cleanly without errors!
  const store = makeMemStore(s);
  const domain = createDomain(store);
  const created = domain.createJobs({
    entries: plan.entries,
    startAt: '2026-12-01T10:00:00.000Z',
    intervalMinutes: 10,
    mode: 'automatic',
  });
  assert.equal(created.length, 12);
});

test('V8.1.29: group filter persistence helper remembers selected group across tab switches', async () => {
  const mod = await import('../src/renderer/groups-library.mjs');
  const map = new Map();
  const fakeStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
  assert.equal(mod.readSavedGroupFilter('posts', fakeStorage), '__all__');
  mod.saveGroupFilter('posts', 'RS-多多测试专页', fakeStorage);
  mod.saveGroupFilter('groups', '东欧活跃小组', fakeStorage);
  mod.saveGroupFilter('accounts', '主力发帖号', fakeStorage);

  assert.equal(mod.readSavedGroupFilter('posts', fakeStorage), 'RS-多多测试专页');
  assert.equal(mod.readSavedGroupFilter('groups', fakeStorage), '东欧活跃小组');
  assert.equal(mod.readSavedGroupFilter('accounts', fakeStorage), '主力发帖号');

  // Existing group stays selected; deleted group falls back to __all__
  assert.equal(mod.resolveEffectiveGroupFilter('RS-多多测试专页', ['RS-多多测试专页', '其他']), 'RS-多多测试专页');
  assert.equal(mod.resolveEffectiveGroupFilter('已删除分组', ['RS-多多测试专页']), '__all__');
  assert.equal(mod.resolveEffectiveGroupFilter('__ungrouped__', []), '__ungrouped__');
});

test('V8.1.29: UI wiring checks — Posts stays on library, blue 一键排帖 button, Page concurrency stepper, group filter persistence', () => {
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');

  // LibraryView has blue primary 一键排帖 button & BulkScheduleModal
  assert.match(pubSrc, /variant="primary small"[\s\S]{0,160}>一键排帖/);
  assert.match(pubSrc, /export function BulkScheduleModal/);
  assert.match(pubSrc, /type="range"[\s\S]{0,140}min="1"[\s\S]{0,40}max="10"/);

  // Neither SchedulePostModal nor BulkScheduleModal redirects to 'schedule' after creating jobs!
  const modalSection = pubSrc.slice(pubSrc.indexOf('export function SchedulePostModal'), pubSrc.indexOf('function ScheduleTime'));
  assert.doesNotMatch(modalSection, /navigate\(['"]schedule['"]\)/, 'scheduling from library must stay on library');

  // Group filter persistence wired in Posts, Groups, Accounts
  assert.match(pubSrc, /readSavedGroupFilter\('posts'\)/);
  assert.match(pubSrc, /saveGroupFilter\('posts'/);
  assert.match(mgmtSrc, /readSavedGroupFilter\('groups'\)/);
  assert.match(mgmtSrc, /saveGroupFilter\('groups'/);
  assert.match(mgmtSrc, /readSavedGroupFilter\('accounts'\)/);
  assert.match(mgmtSrc, /saveGroupFilter\('accounts'/);

  // Page card has concurrent browser stepper
  assert.match(mgmtSrc, /同时运行浏览器/);
  assert.match(mgmtSrc, /maxConcurrentBrowsers/);
});

test('V8.1.29: switchIdentityInMenu clicks Page banner Switch button and handles classic dropdown portal without clicking Page header link', async t => {
  const s = makeBaseState();
  s.pages.push({id: '1284494961411034', name: 'Marija Marković', url: 'https://www.facebook.com/profile.php?id=61593248805021', maxConcurrentBrowsers: 1});
  s.bindings.push({page: '1284494961411034', account: 'a1', identity: 'Marija Marković'});
  const store = makeMemStore(s);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8129-idswitch-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  let activeCookie = '';
  let bannerClicked = false;
  let pageUrl = 'https://www.facebook.com/profile.php?id=61593248805021';
  const emptyLoc = {count: async () => 0, nth() { return this; }, first() { return this; }, isVisible: async () => false, locator() { return emptyLoc; }};
  const oneLoc = (extra = {}) => ({count: async () => 1, nth() { return this; }, first() { return this; }, isVisible: async () => true, ...extra});
  const switchBtn = {
    count: async () => 1,
    nth() { return switchBtn; },
    first() { return switchBtn; },
    isVisible: async () => true,
    innerText: async () => '立即切换',
    getAttribute: async () => '',
    boundingBox: async () => ({x: 100, y: 100, width: 80, height: 32}),
    scrollIntoViewIfNeeded: async () => {},
    click: async () => { bannerClicked = true; activeCookie = '61593248805021'; },
  };
  const mainLoc = {
    count: async () => 1,
    first() { return mainLoc; },
    locator: sel => (sel.includes('button') ? switchBtn : emptyLoc),
  };
  const fakePage = {
    url: () => pageUrl,
    isClosed: () => false,
    goto: async u => { if (u && u.includes('profile.php')) pageUrl = u; },
    bringToFront: async () => {},
    close: async () => {},
    keyboard: {press: async () => {}},
    locator: sel => (sel === '[role="main"]' ? mainLoc : sel === 'body' ? oneLoc({innerText: async () => 'Facebook'}) : sel === SELECTORS.authenticated ? oneLoc() : emptyLoc),
    evaluate: async () => null,
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '5001'}, ...(activeCookie ? [{name: 'i_user', value: activeCookie}] : [])],
  });

  const service = createBrowserService({
    store,
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    sleep: async () => {},
  });
  t.after(() => service.close());

  // Switch identity on a1 -> 1284494961411034 (profile.php?id=61593248805021)
  const sw = service.switchIdentity('a1', '1284494961411034');
  const done = await service.waitForTask(sw.taskId);
  assert.equal(done.status, 'succeeded', done.errorDetail || done.message);
  assert.equal(bannerClicked, true, 'direct Page banner 立即切换 button was clicked');
  assert.equal(activeCookie, '61593248805021');
});
