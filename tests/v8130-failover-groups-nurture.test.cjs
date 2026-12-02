'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {createBrowserService, isAccountSwitchableError, pickRandomFallbackAccount, TaskCanceled} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {createLogger} = require('../src/main/logger.cjs');
const {parseImport, templates} = require('../src/main/imports.cjs');
const {createDomain, defaultState, validateState, normalizeLegacyState} = require('../src/main/domain.cjs');
const {openStore} = require('../src/main/store.cjs');
const {
  DEFAULT_POST_WINDOWS,
  isInTimeWindows,
  normalizeNurtureState,
  parseNurturePostsImport,
  planNurtureBulkSchedule,
  pickRandomNurturePost,
  createNurtureScheduler,
} = require('../src/main/nurture.cjs');

test('V8.1.30: isAccountSwitchableError and pickRandomFallbackAccount select random healthy bound account', () => {
  assert.equal(isAccountSwitchableError(Object.assign(new Error('账号已被封禁'), {code: 'account_restricted'})), true);
  assert.equal(isAccountSwitchableError(new Error('无法切换到目标专页身份：未找到匹配项')), true);
  assert.equal(isAccountSwitchableError(new Error('编辑器身份未通过核对（composer-author-mismatch）')), true);
  assert.equal(isAccountSwitchableError(new Error('发布前检查未通过 (group): 未找到创建帖子入口')), true);
  assert.equal(isAccountSwitchableError(new Error('发布账号尚未验证，请先完成账号登录。')), true);
  assert.equal(isAccountSwitchableError(new Error('重复内容：该帖文近期已发布')), false);
  assert.equal(isAccountSwitchableError(new Error('帖文正文和素材均为空，已阻止发布。')), false);
  assert.equal(isAccountSwitchableError(new TaskCanceled()), false);

  const mockState = {
    accounts: [
      {id: 'a1', name: '号1', status: 'verified'},
      {id: 'a2', name: '号2', status: 'verified'},
      {id: 'a3', name: '号3', status: 'verified'},
      {id: 'a4', name: '封禁号', status: 'account_restricted'},
    ],
    bindings: [
      {page: 'p1', account: 'a1'},
      {page: 'p1', account: 'a2'},
      {page: 'p1', account: 'a3'},
      {page: 'p1', account: 'a4'},
    ],
  };

  // Skips tried (a1), restricted (a4), and picks randomly between a2 & a3
  const pickA = pickRandomFallbackAccount({pageId: 'p1', triedIds: ['a1'], state: mockState, rng: () => 0.1});
  const pickB = pickRandomFallbackAccount({pageId: 'p1', triedIds: ['a1'], state: mockState, rng: () => 0.9});
  assert.ok(['a2', 'a3'].includes(pickA.id));
  assert.ok(['a2', 'a3'].includes(pickB.id));
  assert.notEqual(pickA.id, pickB.id, 'different RNG values should select different verified accounts');

  // Skips busy account a2
  const pickBusy = pickRandomFallbackAccount({pageId: 'p1', triedIds: ['a1'], busyAccountIds: ['a2'], state: mockState, rng: () => 0.1});
  assert.equal(pickBusy.id, 'a3');

  // Returns null when all healthy bound accounts are tried
  const none = pickRandomFallbackAccount({pageId: 'p1', triedIds: ['a1', 'a2', 'a3'], state: mockState});
  assert.equal(none, null);
});

test('V8.1.30: preparePost randomly fails over to another bound account when primary lacks Page identity/permission (never fails job)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8130-failover-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const expected = {id: '111', name: '测试专页', fbName: 'TestPage', url: 'https://www.facebook.com/TestPage'};
  const launchedAccounts = [];
  let submits = 0;

  function makeMockContext(accountId) {
    let url = 'https://www.facebook.com/groups/777/';
    let caption = '';
    let published = false;
    const isBroken = accountId === 'acct1'; // acct1 has wrong Page identity / no permission
    const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
    const one = extra => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extra});
    const button = one({isEnabled: async () => true, click: async () => { submits++; published = true; }});
    const dialog = one({
      evaluate: async () => ({
        authorLinks: ['https://www.facebook.com/' + (isBroken ? 'WrongIdentityPage' : 'TestPage')],
        authorNames: [isBroken ? 'Other' : 'TestPage'],
      }),
      locator: () => empty,
      getByRole: () => button,
    });
    const editor = one({fill: async text => { caption = text; }, innerText: async () => caption, locator: () => dialog});
    const page = {
      url: () => url,
      goto: async next => { url = next; },
      bringToFront: async () => {},
      keyboard: {press: async () => {}},
      getByRole: (role, options) => options?.name === SELECTORS.createNames ? one({}) : empty,
      locator: sel => sel === 'body' ? one({innerText: async () => 'Facebook'})
        : sel === SELECTORS.authenticated ? one({})
        : sel === SELECTORS.editor ? editor
        : empty,
      evaluate: async () => ({
        articles: published ? [{authorLinks: ['https://facebook.com/TestPage'], body: caption, links: ['https://facebook.com/groups/777/posts/888001']}] : [],
      }),
    };
    const ctx = new EventEmitter();
    Object.assign(ctx, {
      pages: () => [page],
      newPage: async () => page,
      setDefaultTimeout: () => {},
      close: async () => {},
      cookies: async () => [{name: 'c_user', value: isBroken ? '501' : '502'}, {name: 'i_user', value: isBroken ? '999' : '111'}],
    });
    return ctx;
  }

  const data = {
    accounts: [
      {id: 'acct1', name: '异常号', fbid: '501', status: 'verified'},
      {id: 'acct2', name: '正常号A', fbid: '502', status: 'verified'},
      {id: 'acct3', name: '正常号B', fbid: '503', status: 'verified'},
    ],
    pages: [expected],
    groups: [{id: '777', name: '测试小组'}],
    posts: [{id: 'p1', foreign: 'V8.1.30 random failover test'}],
    jobs: [{id: 'job1', post: 'p1', page: '111', target: '777', account: 'acct1', caption: 'V8.1.30 random failover test', mode: 'automatic', status: 'armed', armedAt: new Date().toISOString()}],
    records: [],
    pools: [{page: '111', group: '777'}],
    bindings: [
      {page: '111', account: 'acct1'},
      {page: '111', account: 'acct2'},
      {page: '111', account: 'acct3'},
    ],
    settings: {showBrowserWindow: false, warmUpBeforePost: false},
  };
  const store = {read: () => structuredClone(data), update: (_l, fn) => fn(data)};
  const logger = createLogger({directory: path.join(dir, 'logs')});
  const service = createBrowserService({
    store,
    dataDir: dir,
    logger,
    vault: {getAccount: async () => ({}), redact: String},
    media: {},
    launchContext: async (_folder, _options, accountId) => { launchedAccounts.push(accountId); return makeMockContext(accountId); },
    sleep: async () => {},
    rng: () => 0.8, // deterministically selects acct3 from [acct2, acct3]
  });
  t.after(async () => { await service.close(); });

  const task = await service.waitForTask(service.prepare('job1', {submit: true}).taskId);
  assert.equal(task.status, 'succeeded', task.errorDetail || task.message);
  assert.equal(submits, 1);
  assert.equal(data.jobs[0].status, 'posted');
  assert.ok(['acct2', 'acct3'].includes(data.jobs[0].account), 'should switch from acct1 to another bound account');
  assert.equal(launchedAccounts[0], 'acct1');
  assert.ok(launchedAccounts.some(id => id === 'acct2' || id === 'acct3'));
});

test('V8.1.30: Groups import exact header + =IMAGE() formula unwrapping + pool copy round-trip', async () => {
  const {formatPoolGroupsForSheet, avatarFormulaForSheet, groupLinkOf} = await import('../src/renderer/groups-library.mjs');

  assert.deepEqual(templates.groups.headers, ['头像', '小组链接', '小组ID', '小组名称', '小组总人数', '导入日志']);

  const poolGroups = [
    {
      id: '1234567890',
      name: '正统信仰交流小组',
      url: 'https://www.facebook.com/groups/1234567890/',
      avatar: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view?usp=sharing',
      memberCount: 15800,
    },
    {
      id: '9876543210',
      name: '音乐艺术社',
      url: '',
      avatar: 'https://scontent.xx.fbcdn.net/v/group-pic.jpg',
      memberCount: null,
    },
  ];

  assert.equal(avatarFormulaForSheet(poolGroups[0]), '=IMAGE("https://lh3.googleusercontent.com/d/1AbCdEfGhIjKlMnOpQr")');
  assert.equal(groupLinkOf(poolGroups[1]), 'https://www.facebook.com/groups/9876543210');

  const tsv = formatPoolGroupsForSheet(poolGroups);
  const lines = tsv.split('\n');
  assert.equal(lines[0], '头像\t小组链接\t小组ID\t小组名称\t小组总人数');
  assert.ok(lines[1].startsWith('=IMAGE("https://lh3.googleusercontent.com/d/1AbCdEfGhIjKlMnOpQr")\thttps://www.facebook.com/groups/1234567890/\t1234567890\t正统信仰交流小组\t15800'));

  // Re-importing the copied TSV cleanly unwraps =IMAGE("...") back into the avatar URL!
  const parsed = parseImport('groups', tsv);
  assert.equal(parsed.errors.length, 0, JSON.stringify(parsed.errors));
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].avatar, 'https://lh3.googleusercontent.com/d/1AbCdEfGhIjKlMnOpQr');
  assert.equal(parsed.rows[0].url, 'https://www.facebook.com/groups/1234567890/');
  assert.equal(parsed.rows[0].id, '1234567890');
  assert.equal(parsed.rows[0].name, '正统信仰交流小组');
  assert.equal(parsed.rows[0].memberCount, 15800);
  assert.equal(parsed.rows[1].avatar, 'https://scontent.xx.fbcdn.net/v/group-pic.jpg');
});

test('V8.1.30: Nurture time windows, bulk schedule planner, random post picker, and import parser', () => {
  // Empty nurtureWindows -> 全时间养号模式
  const allTime = isInTimeWindows(Date.UTC(2026, 10, 30, 3, 0), [], 'UTC', {allowEmptyAsAllTime: true});
  assert.equal(allTime.active, true);
  assert.equal(allTime.allTime, true);

  // Configured windows (07:00-08:00, 12:00-13:00, 19:00-20:00)
  const inside = isInTimeWindows(Date.UTC(2026, 10, 30, 7, 30), DEFAULT_POST_WINDOWS, 'UTC', {allowEmptyAsAllTime: false});
  assert.equal(inside.active, true);
  assert.equal(inside.matchedWindow.start, '07:00');
  const outside = isInTimeWindows(Date.UTC(2026, 10, 30, 9, 30), DEFAULT_POST_WINDOWS, 'UTC', {allowEmptyAsAllTime: false});
  assert.equal(outside.active, false);

  // Overnight window 23:00 -> 01:00
  const overnight = isInTimeWindows(Date.UTC(2026, 10, 30, 0, 30), [{start: '23:00', end: '01:00'}], 'UTC', {allowEmptyAsAllTime: false});
  assert.equal(overnight.active, true);

  // Import parser
  const parsed = parseNurturePostsImport('引导语\t网盘链接\t中文参考\t分组\nHello world!\thttps://drive.google.com/file/d/1234567890ab/view\t你好世界\t日常\n纯文案养号贴\t\t中文\t问候');
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].foreign, 'Hello world!');
  assert.equal(parsed.rows[0].group, '日常');
  assert.equal(parsed.rows[1].foreign, '纯文案养号贴');

  // Bulk schedule planner (1-10 slider, multi-account, fixed pool + @profile, inside postWindows)
  const postsById = new Map([
    ['np1', {id: 'np1', foreign: 'Post 1', drive: ''}],
    ['np2', {id: 'np2', foreign: 'Post 2', drive: ''}],
    ['np3', {id: 'np3', foreign: 'Post 3', drive: ''}],
  ]);
  const planned = planNurtureBulkSchedule({
    postIds: ['np1', 'np2', 'np3'],
    accountIds: ['acc1', 'acc2'],
    targetGroupIds: ['g2'],
    includeProfile: true,
    useAccountFixedPools: true,
    accountPools: {acc1: ['g1'], acc2: ['g1', 'g3']},
    postsPerAccount: 2,
    scheduleStrategy: 'windows',
    postWindows: DEFAULT_POST_WINDOWS,
    timezone: 'UTC',
    nowMs: Date.UTC(2026, 10, 30, 6, 0),
    postsById,
    rng: () => 0.4,
  });
  assert.equal(planned.length, 4); // 2 accounts * 2 posts
  for (const item of planned) {
    const check = isInTimeWindows(Date.parse(item.time), DEFAULT_POST_WINDOWS, 'UTC', {allowEmptyAsAllTime: false});
    assert.equal(check.active, true, `scheduled time ${item.time} must fall inside postWindows`);
  }

  // Random post picker prefers unused posts & enforces daily limit
  const nurtureState = normalizeNurtureState({
    settings: {randomDailyLimitPerAccount: 2, randomIncludeGroups: true, randomIncludeProfile: false},
    accountPools: {acc1: ['g1']},
    posts: [
      {id: 'np1', foreign: 'Used 3 times', usedCount: 3},
      {id: 'np2', foreign: 'Fresh post', usedCount: 0},
    ],
    jobs: [],
  });
  const picked = pickRandomNurturePost({accountId: 'acc1', nurtureState, nowMs: Date.UTC(2026, 10, 30, 7, 15), timezone: 'UTC'});
  assert.ok(picked);
  assert.equal(picked.post.id, 'np2');
  assert.equal(picked.target, 'g1');

  // Daily limit reached -> returns null unless ignoreDailyLimit=true
  nurtureState.jobs.push(
    {id: 'nj1', account: 'acc1', post: 'np1', target: 'g1', status: 'posted', publishedAt: new Date(Date.UTC(2026, 10, 30, 7, 5)).toISOString()},
    {id: 'nj2', account: 'acc1', post: 'np2', target: 'g1', status: 'posted', publishedAt: new Date(Date.UTC(2026, 10, 30, 7, 10)).toISOString()},
  );
  assert.equal(pickRandomNurturePost({accountId: 'acc1', nurtureState, nowMs: Date.UTC(2026, 10, 30, 7, 20), timezone: 'UTC'}), null);
  assert.ok(pickRandomNurturePost({accountId: 'acc1', nurtureState, nowMs: Date.UTC(2026, 10, 30, 7, 20), timezone: 'UTC', ignoreDailyLimit: true}));
});

test('V8.1.30: Domain nurture persistence & backward-compatible V8.1.29 workspace upgrade', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8130-domain-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // Simulate legacy V8.1.29 state without nurture property
  const legacy = defaultState();
  delete legacy.nurture;
  const upgraded = normalizeLegacyState(legacy);
  assert.equal(upgraded.version, 8);
  assert.ok(upgraded.nurture);
  assert.deepEqual(upgraded.nurture.settings.scheduleWindows, []);
  assert.deepEqual(upgraded.nurture.settings.nurtureWindows, []);

  // Full SQLite persistence round-trip
  let store = await openStore({dataDir: dir});
  const domain = createDomain(store);
  domain.saveEntity('accounts', {id: 'a1', name: '个人养号1', fbid: '10001'});
  domain.saveEntity('groups', {id: 'g1', name: '养号小组1', url: 'https://www.facebook.com/groups/g1/'});
  domain.saveNurtureSettings({frequencyMode: 'duration', durationMinutes: 12, maxConcurrentBrowsers: 5, allowLike: true, minLikeInteractions: 30});
  domain.setNurtureAccountPool('a1', ['g1']);
  const imported = domain.importNurturePosts([{foreign: '个人号日常帖文', zh: '测试', group: '生活'}]);
  assert.equal(imported.imported, 1);
  // Ensure Page posts library is completely untouched!
  assert.equal(store.read().posts.length, 0);
  const scheduled = domain.bulkScheduleNurtureJobs({
    postIds: [imported.posts[0].id],
    accountIds: ['a1'],
    useAccountFixedPools: true,
    includeProfile: true,
    postsPerAccount: 2,
  });
  assert.equal(scheduled.created, 2);
  assert.equal(store.read().jobs.length, 0); // Page jobs untouched!
  store.close();

  // Reopen SQLite and verify everything persisted cleanly
  store = await openStore({dataDir: dir});
  const reloaded = store.read();
  assert.equal(reloaded.nurture.settings.frequencyMode, 'duration');
  assert.equal(reloaded.nurture.settings.durationMinutes, 12);
  assert.equal(reloaded.nurture.settings.maxConcurrentBrowsers, 5);
  assert.deepEqual(reloaded.nurture.accountPools.a1, ['g1']);
  assert.equal(reloaded.nurture.posts.length, 1);
  assert.equal(reloaded.nurture.jobs.length, 2);
  store.close();
});

test('V8.1.30: Browser nurtureAccount & publishNurtureJob run in personal identity and nurtureScheduler dispatches due jobs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8130-browser-nurture-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const visited = [];
  let posted = 0;

  function makePersonalContext() {
    let url = 'https://www.facebook.com/';
    let caption = '';
    const empty = {count: async () => 0, nth() { return this; }, isVisible: async () => false};
    const one = extra => ({count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extra});
    const submitBtn = one({isEnabled: async () => true, click: async () => { posted++; }});
    const dialog = one({
      locator: () => empty,
      getByRole: () => submitBtn,
    });
    const editor = one({fill: async txt => { caption = txt; }, innerText: async () => caption, locator: () => dialog});
    const page = {
      url: () => url,
      goto: async next => { url = next; visited.push(next); },
      goBack: async () => {},
      bringToFront: async () => {},
      mouse: {wheel: async () => {}, click: async () => {}},
      keyboard: {press: async () => {}},
      getByRole: (role, opts) => opts?.name === SELECTORS.createNames ? one({}) : empty,
      locator: sel => sel === 'body' ? one({innerText: async () => 'Facebook'})
        : sel === SELECTORS.authenticated ? one({})
        : sel === SELECTORS.editor ? editor
        : empty,
      evaluate: async () => ({articles: [], confirmationLinks: ['https://www.facebook.com/groups/777/posts/555666']}),
    };
    const ctx = new EventEmitter();
    Object.assign(ctx, {
      pages: () => [page],
      newPage: async () => page,
      setDefaultTimeout: () => {},
      close: async () => {},
      // Personal identity active (no i_user Page override)
      cookies: async () => [{name: 'c_user', value: '5001'}],
    });
    return ctx;
  }

  const data = defaultState();
  data.accounts.push({id: 'acc1', name: '养号个人号', fbid: '5001', status: 'verified'});
  data.groups.push({id: '777', name: '固定养号小组', url: 'https://www.facebook.com/groups/777/'});
  data.settings.showBrowserWindow = false;
  data.nurture = normalizeNurtureState({
    settings: {frequencyMode: 'rounds', rounds: 1, groupsPerRound: 1, maxConcurrentBrowsers: 3, personalIdentityOnly: true},
    accountPools: {acc1: ['777']},
    posts: [{id: 'np1', foreign: '个人号养号原创日常文案', usedCount: 0}],
    jobs: [{id: 'nj1', account: 'acc1', post: 'np1', target: '777', caption: '个人号养号原创日常文案', time: new Date(Date.now() - 5000).toISOString(), status: 'armed', sourceMode: 'manual'}],
  });

  const store = {read: () => structuredClone(data), update: (_l, fn) => fn(data)};
  const domain = createDomain(store);
  const logger = createLogger({directory: path.join(dir, 'logs')});
  const service = createBrowserService({
    store,
    dataDir: dir,
    logger,
    vault: {getAccount: async () => ({}), redact: String},
    media: {},
    launchContext: async () => makePersonalContext(),
    sleep: async () => {},
  });
  t.after(async () => { await service.close(); });

  // 1. Run personal-identity nurture browsing
  const browseRes = service.nurtureAccount('acc1', {source: 'manual'});
  const browseTask = await service.waitForTask(browseRes.taskId);
  assert.equal(browseTask.status, 'succeeded', browseTask.errorDetail || browseTask.message);
  assert.ok(visited.some(u => u.includes('facebook.com/')), 'should browse Facebook Home feed');
  assert.ok(visited.some(u => u.includes('/groups/777')), 'should browse fixed nurture group pool');
  assert.equal(data.nurture.accountStats.acc1.sessions, 1);
  assert.equal(data.nurture.accountStats.acc1.groupsVisited, 1);

  // 2. Nurture scheduler dispatches due personal-identity job
  const sched = createNurtureScheduler({store, browser: service, domain, autoTick: false, logger});
  const tickRes = await sched.tick();
  assert.deepEqual(tickRes.dispatchedJobs, ['nj1']);
  const postTaskObj = service.listTasks().find(x => x.type === 'nurture-post' && x.nurtureJobId === 'nj1');
  assert.ok(postTaskObj);
  const postTask = await service.waitForTask(postTaskObj.id);
  assert.equal(postTask.status, 'succeeded', postTask.errorDetail || postTask.message);
  assert.equal(posted, 1);
  assert.equal(data.nurture.jobs[0].status, 'posted');
  assert.equal(data.nurture.jobs[0].link, 'https://www.facebook.com/groups/777/posts/555666');
  assert.equal(data.nurture.posts[0].usedCount, 1);
  assert.equal(data.nurture.accountStats.acc1.postsPublished, 1);
  sched.close();
});

test('V8.1.30: Static UI, sidebar placement below 账号管理, and preload IPC whitelist verification', () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.jsx'), 'utf8');
  const nurtureSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'NurtureStudio.jsx'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.cjs'), 'utf8');

  // 个人号养号中心 sits directly after 账号管理 in sidebar
  const acctIdx = appSrc.indexOf("['accounts','account','账号管理']");
  const nurtureIdx = appSrc.indexOf("['nurture','spark','个人号养号中心']");
  assert.ok(acctIdx > 0 && nurtureIdx > acctIdx && nurtureIdx - acctIdx < 80, '个人号养号中心 must appear right below 账号管理');

  // All 4 sub-sections + unified schedule controls present in NurtureStudio.jsx
  for (const marker of [
    '养号控制台',
    '养号专属帖文库',
    '养号排帖队列',
    '时间段与策略设置',
    '养号与发帖时间段设置',
    '全时间养号模式',
    '养号频率设置',
    '浏览器最大运行数量限制',
    '只使用个人身份养号与发帖',
    '一键批量排帖',
    '恢复默认值',
  ]) {
    assert.ok(nurtureSrc.includes(marker), `NurtureStudio.jsx should include "${marker}"`);
  }

  // Groups link + pool copy present in Management.jsx
  assert.ok(mgmtSrc.includes('一键复制已选小组'));
  assert.ok(mgmtSrc.includes('groupLinkOf'));
  assert.ok(mgmtSrc.includes('formatPoolGroupsForSheet'));

  // Every nurture:* call in NurtureStudio.jsx is whitelisted in preload.cjs
  const calledMethods = [...nurtureSrc.matchAll(/['"](nurture:[a-z:-]+)['"]/g)].map(m => m[1]);
  assert.ok(calledMethods.length >= 8);
  for (const method of new Set(calledMethods)) {
    assert.ok(preloadSrc.includes(`'${method}'`), `preload.cjs must whitelist ${method}`);
  }
});
