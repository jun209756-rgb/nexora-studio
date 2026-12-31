'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {createBrowserService, pickIdentityLink} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {createLogger} = require('../src/main/logger.cjs');
const {createDomain, defaultState} = require('../src/main/domain.cjs');
const {openStore} = require('../src/main/store.cjs');
const {planBulkRandomSchedule} = require('../src/main/bulk-schedule.cjs');
const {
  NURTURE_POST_IMPORT_HEADERS,
  normalizeNurtureState,
  parseNurturePostsImport,
  planNurtureBulkSchedule,
  pickRandomNurturePost,
  createNurtureScheduler,
} = require('../src/main/nurture.cjs');

test('V8.1.31: pickIdentityLink matches ariaLabel quick-switch personal profile button ("切换到 Demo Operator")', () => {
  const options = [
    {index: 0, text: '查看所有主页', ariaLabel: '', href: ''},
    {index: 1, text: '', ariaLabel: '切换到 Demo Operator', href: ''},
    {index: 2, text: '正统之光', ariaLabel: '切换到 正统之光', href: 'https://www.facebook.com/900000000000112'},
  ];

  // Exact match by stripping "切换到 " prefix from ariaLabel
  const matched = pickIdentityLink(options, {personal: true, name: 'Demo Operator', id: '1000888999'});
  assert.equal(matched, 1, 'should find personal quick-switch button via ariaLabel');

  // English "Switch to <Name>" ariaLabel also matches
  const matchedEn = pickIdentityLink(
    [{index: 0, text: '', ariaLabel: 'Switch to Bertram Tomlinson', href: ''}],
    {personal: true, name: 'Bertram Tomlinson', id: '1000777'}
  );
  assert.equal(matchedEn, 0);
});

test('V8.1.31: ensureActivePersonalIdentity recovers from about:blank and falls back to clearing i_user cookie when Page is active', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8131-personal-id-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  let url = 'about:blank'; // reproduces Bertram Tomlinson non-Facebook page error
  let iUserCookie = '900000000000112'; // reproduces Demo Operator stuck in Page identity
  let clearCookiesCalls = 0;
  const visited = [];

  const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
  const one = extra => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extra});
  const page = {
    url: () => url,
    goto: async next => { url = next; visited.push(next); },
    goBack: async () => {},
    bringToFront: async () => {},
    mouse: {wheel: async () => {}, click: async () => {}},
    keyboard: {press: async () => {}},
    getByRole: () => empty,
    locator: sel => sel === 'body' ? one({innerText: async () => 'Facebook'})
      : sel === SELECTORS.authenticated ? one({})
      : empty,
    evaluate: async () => [],
  };
  const ctx = new EventEmitter();
  Object.assign(ctx, {
    pages: () => [page],
    newPage: async () => page,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => iUserCookie
      ? [{name: 'c_user', value: '5001'}, {name: 'i_user', value: iUserCookie}]
      : [{name: 'c_user', value: '5001'}],
    clearCookies: async filter => {
      clearCookiesCalls++;
      if (!filter || filter.name === 'i_user') iUserCookie = '';
    },
  });

  const data = defaultState();
  data.accounts.push({id: 'acc1', name: 'Demo Operator', fbid: '5001', status: 'verified'});
  data.groups.push({id: '777', name: '养号小组', url: 'https://www.facebook.com/groups/777/'});
  data.settings.showBrowserWindow = false;
  data.nurture = normalizeNurtureState({
    settings: {frequencyMode: 'rounds', rounds: 1, groupsPerRound: 1, actionMode: 'browse_only', personalIdentityOnly: true},
    accountPools: {acc1: ['777']},
  });

  const store = {read: () => structuredClone(data), update: (_l, fn) => fn(data)};
  const logger = createLogger({directory: path.join(dir, 'logs')});
  const service = createBrowserService({
    store,
    dataDir: dir,
    logger,
    vault: {getAccount: async () => ({}), redact: String},
    media: {},
    launchContext: async () => ctx,
    sleep: async () => {},
  });
  t.after(async () => { await service.close(); });

  const task = await service.waitForTask(service.nurtureAccount('acc1', {source: 'manual'}).taskId);
  assert.equal(task.status, 'succeeded', task.errorDetail || task.message);
  assert.ok(clearCookiesCalls >= 1, 'should clear i_user cookie as Tier-4 personal identity fallback');
  assert.equal(iUserCookie, '', 'i_user cookie must be cleared before browsing');
  assert.ok(visited.some(u => u.startsWith('https://www.facebook.com/')), 'should recover from about:blank onto official Facebook HTTPS URL');
  assert.ok(visited.some(u => u.includes('/groups/777')), 'should browse fixed group pool after switching to personal identity');
});

test('V8.1.31: Bulk schedule interleaves posts and domain createJobs supports randomizeTimes', async t => {
  // 1. Interleaving check on planBulkRandomSchedule
  const state = {
    pages: [{id: 'p1', name: '专页A'}],
    groups: [
      {id: 'g1', name: '组1'},
      {id: 'g2', name: '组2'},
      {id: 'g3', name: '组3'},
      {id: 'g4', name: '组4'},
      {id: 'g5', name: '组5'},
      {id: 'g6', name: '组6'},
    ],
    accounts: [{id: 'a1', name: '号1', status: 'verified'}],
    bindings: [{page: 'p1', account: 'a1'}],
    pools: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'].map(group => ({page: 'p1', group, enabled: true})),
    posts: [
      {id: 'post1', foreign: 'Post 1'},
      {id: 'post2', foreign: 'Post 2'},
      {id: 'post3', foreign: 'Post 3'},
    ],
    jobs: [],
    records: [],
  };

  let seed = 42;
  const rng = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const plan = planBulkRandomSchedule({
    posts: state.posts,
    countPerPost: 4,
    pageIds: ['p1'],
    includePageHome: false,
    selectedGroupIds: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'],
    selectedAccountIds: ['a1'],
    pools: state.pools,
    bindings: state.bindings,
    jobs: state.jobs,
    records: state.records,
    rng,
  });
  assert.equal(plan.entries.length, 12);
  // Posts should be interleaved instead of 4 consecutive post1 followed by 4 post2
  const firstFourPosts = new Set(plan.entries.slice(0, 4).map(e => e.post));
  assert.ok(firstFourPosts.size >= 2, 'entries should interleave different posts rather than clustering all targets of one post consecutively');

  // 2. createJobs with randomizeTimes: true creates valid monotonic ISO times
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8131-rand-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = await openStore({dataDir: dir});
  t.after(() => store.close());
  const domain = createDomain(store);
  domain.saveEntity('pages', {id: '100001', name: '专页A', url: 'https://www.facebook.com/100001'});
  domain.saveEntity('accounts', {id: 'a1', name: '号1'});
  domain.setBindings('100001', ['a1']);
  for (const gid of ['1001', '1002', '1003']) domain.saveEntity('groups', {id: gid, name: '组' + gid, url: 'https://www.facebook.com/groups/' + gid});
  domain.setPool('100001', ['1001', '1002', '1003']);
  domain.saveEntity('posts', {id: 'post1', foreign: 'Test post'});

  const jobs = domain.createJobs({
    entries: ['1001', '1002', '1003'].map(target => ({post: 'post1', page: '100001', target, accounts: ['a1']})),
    startAt: new Date(Date.now() + 600000).toISOString(),
    intervalMinutes: 15,
    mode: 'automatic',
    randomizeTimes: true,
  });
  assert.equal(jobs.length, 3);
  for (let i = 1; i < jobs.length; i++) {
    assert.ok(Date.parse(jobs[i].time) >= Date.parse(jobs[i - 1].time), 'randomized times remain non-decreasing');
  }
});

test('V8.1.31: Independent nurture account groups, 9-column nurture post import headers, and strict dual caps (manual & random)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8131-nurture-caps-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // 1. Exact 12-column import header unified with Page posts (templates.posts.headers)
  assert.deepEqual(NURTURE_POST_IMPORT_HEADERS, [
    '分组（可选）',
    '引导语',
    '中文引导语（参考，不发布）',
    '引导语编号',
    '推广链接',
    '背景图ID',
    '封面（Reels/视频可选）',
    'Google Drive 素材链接',
    '帖文类型（可选）',
    '置顶留言（可选）',
    '备注（可选）',
    '导入日志',
  ]);

  const tsv = [
    NURTURE_POST_IMPORT_HEADERS.join('\t'),
    '早安问候\tGood morning friends!\t大家早安\tG01\thttps://example.com/p1\t2742379619184665\t\t\t3 彩帖\t\t测试彩帖\tOK',
    '日常风景\tPeaceful lake view.\t宁静湖景\tG02\t\t\t\thttps://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view\t2 图文帖\t\t带图\t',
  ].join('\n');
  const parsed = parseNurturePostsImport(tsv);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].group, '早安问候');
  assert.equal(parsed.rows[0].promo, 'https://example.com/p1');
  assert.equal(parsed.rows[0].bgId, '2742379619184665');
  assert.equal(parsed.rows[0].publishMode, 'bg_text');
  assert.equal(parsed.rows[0].note, '测试彩帖');
  assert.equal(parsed.rows[1].publishMode, 'text_image');

  // 2. Domain persistence: independent nurture account groups NEVER mutate accounts[].group
  const store = await openStore({dataDir: dir});
  t.after(() => store.close());
  const domain = createDomain(store);
  domain.saveEntity('accounts', {id: 'a1', name: '个人号A', group: '专页业务组1'});
  domain.saveEntity('accounts', {id: 'a2', name: '个人号B', group: '专页业务组1'});
  domain.saveEntity('groups', {id: 'g1', name: '养号小组1', url: 'https://www.facebook.com/groups/g1/'});
  domain.saveEntity('groups', {id: 'g2', name: '养号小组2', url: 'https://www.facebook.com/groups/g2/'});

  domain.manageNurtureAccountGroup({action: 'add', name: '新号养号期'});
  domain.assignNurtureAccountGroup({accountIds: ['a1'], group: '新号养号期'});
  assert.equal(store.read().nurture.accountGroups.a1, '新号养号期');
  assert.equal(store.read().accounts.find(a => a.id === 'a1').group, '专页业务组1', '账号管理的原有分组必须保持完全不受影响');

  domain.manageNurtureAccountGroup({action: 'rename', name: '新号养号期', newName: '稳定养号组'});
  assert.equal(store.read().nurture.accountGroups.a1, '稳定养号组');
  domain.manageNurtureAccountGroup({action: 'delete', name: '稳定养号组'});
  assert.equal(store.read().nurture.accountGroups.a1, undefined);

  // 3. Dual caps enforced on BOTH manual scheduling AND random post picking
  domain.saveNurtureSettings({
    scheduleWindows: [],
    runMode: 'random_post',
    actionMode: 'browse_like_post',
    maxPostsPerAccount: 2,
    maxUsesPerPost: 2,
    randomIncludeGroups: true,
    randomIncludeProfile: true,
  });
  domain.setNurtureAccountPool('a1', ['g1', 'g2']);
  domain.setNurtureAccountPool('a2', ['g1', 'g2']);
  const imp = domain.importNurturePosts([{foreign: '限量养号贴1', group: '测试'}]);
  const pid = imp.posts[0].id;

  // Bulk schedule requests 2 per account across 2 accounts (=4), but maxUsesPerPost=2 caps total uses of pid at 2!
  const bulk = domain.bulkScheduleNurtureJobs({
    postIds: [pid],
    accountIds: ['a1', 'a2'],
    useAccountFixedPools: true,
    includeProfile: true,
    postsPerAccount: 2,
  });
  assert.equal(bulk.created, 2, 'manual bulk schedule must strictly respect maxUsesPerPost=2');

  // Attempting to manually create a 3rd job for the same post must throw
  assert.throws(() => {
    domain.createNurtureJobs([{account: 'a2', post: pid, target: '@profile', time: new Date().toISOString()}]);
  }, /单条帖文最大发布次数上限/);

  // Random picker must also refuse pid since it reached maxUsesPerPost=2
  const picked = pickRandomNurturePost({accountId: 'a2', nurtureState: store.read().nurture, timezone: 'UTC'});
  assert.equal(picked, null, 'random picker must strictly respect maxUsesPerPost=2');

  // Add a 2nd fresh post; a1 already hit or approaches maxPostsPerAccount=2 when given 2 jobs on same day
  const imp2 = domain.importNurturePosts([{foreign: '限量养号贴2', group: '测试'}]);
  const pid2 = imp2.posts[0].id;
  domain.saveNurtureSettings({maxPostsPerAccount: 1, maxUsesPerPost: 5});
  const nowIso = new Date().toISOString();
  domain.createNurtureJobs([{account: 'a2', post: pid2, target: 'g1', time: nowIso}], {ignoreDailyLimit: true});
  assert.throws(() => {
    domain.createNurtureJobs([{account: 'a2', post: pid2, target: 'g2', time: nowIso}]);
  }, /单账号每日发帖上限/);
});

test('V8.1.31: Static UI checks — sidebar accordion, cross-page checkbox removal, prominent publish counts, unified schedule & no native date/time', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.jsx'), 'utf8');
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'ui.jsx'), 'utf8');
  const nurtureSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'NurtureStudio.jsx'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.cjs'), 'utf8');

  // Sidebar accordion for 个人号养号中心 with 4 sub-routes
  assert.ok(appSrc.includes('nav-accordion'));
  assert.ok(appSrc.includes('nurture-console'));
  assert.ok(appSrc.includes('nurture-library'));
  assert.ok(appSrc.includes('nurture-queue'));
  assert.ok(appSrc.includes('nurture-settings'));

  // Cross-page dedup in ui.jsx & checkbox removal (lock icon) in Publishing.jsx
  assert.ok(uiSrc.includes("row.post === post && String(row.target ?? '') === String(target ?? '')"));
  assert.ok(pubSrc.includes('target-locked-icon'));
  assert.ok(pubSrc.includes('post-published-count'));
  assert.ok(pubSrc.includes('post-count-highlight'));

  // NurtureStudio unified settings, visual mode cards, independent account groups, no native time/date inputs
  assert.ok(nurtureSrc.includes('养号与发帖时间段设置'));
  assert.ok(nurtureSrc.includes('nurture:account-groups:manage'));
  assert.ok(nurtureSrc.includes('nurture:account-groups:assign'));
  assert.ok(nurtureSrc.includes('nurture:post-groups:manage'));
  assert.ok(nurtureSrc.includes('nurture-mode-card'));
  assert.ok(nurtureSrc.includes('单个账号每日发帖上限'));
  assert.ok(nurtureSrc.includes('单条帖文最大发布次数上限'));
  assert.ok(!/type=["'](?:time|date)["']/i.test(nurtureSrc), 'NurtureStudio.jsx must not use native date/time inputs');

  // Preload whitelists all new IPC channels
  for (const ch of ['nurture:account-groups:manage', 'nurture:account-groups:assign', 'nurture:post-groups:manage']) {
    assert.ok(preloadSrc.includes(`'${ch}'`), `preload.cjs must whitelist ${ch}`);
  }
});
