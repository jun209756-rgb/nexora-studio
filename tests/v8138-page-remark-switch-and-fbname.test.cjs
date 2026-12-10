'use strict';
// V8.1.44: 专页备注名（如“来自我们的厨房”）与 Facebook 真实显示名（如“Naša Demo Kuhinja”）不同时，
// 无需用户提供专页全称也能 100% 自动切换：
// 1) 过滤“Facebook / (8) Facebook / 管理 / 通知 / 首页”等壳层 h1，防止 fbName 被污染，并自动自愈已被污染的历史 fbName；
// 2) 跨账号复用同工作区已缓存的 availableIdentities / currentIdentity 中的真实 Facebook 名称；
// 3) 专页链接查名时等待 [role="main"] h1 水合，并兼容数字 ID 跳转到 vanity slug；
// 4) 菜单切换未命中时自动导航到目标专页主页，读取真实名称并点击官方“立即切换”横幅按钮（同时支持首次学习全新 actingId）或用新学到的真实名称重扫菜单。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const pkg = require('../package.json');
const {
  createBrowserService,
  sanitizeFacebookPageName,
  inferKnownPageFbName,
  pickBestPageTitleFromCandidates,
} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

test('V8.1.44: package version is 8.1.44', () => {
  assert.equal(pkg.version, '8.1.61');
});

test('V8.1.44: sanitizeFacebookPageName strips badge/Facebook suffix and rejects generic UI headings', () => {
  assert.equal(sanitizeFacebookPageName('Naša Demo Kuhinja'), 'Naša Demo Kuhinja');
  assert.equal(sanitizeFacebookPageName('(8) Naša Demo Kuhinja | Facebook'), 'Naša Demo Kuhinja');
  assert.equal(sanitizeFacebookPageName('(20+) Marija Marković - Home | Facebook'), 'Marija Marković');
  assert.equal(sanitizeFacebookPageName('Демо Страница Тест · Facebook'), 'Демо Страница Тест');
  assert.equal(sanitizeFacebookPageName('Naša Demo Kuhinja 已认证账号'), 'Naša Demo Kuhinja');
  assert.equal(sanitizeFacebookPageName('Naša Demo Kuhinja\n134 条通知'), 'Naša Demo Kuhinja');

  // Reject generic Facebook shell/UI headings that used to poison page.fbName
  for (const noise of [
    '',
    'Facebook',
    '(8) Facebook',
    '(20+) Facebook',
    '管理',
    '管理公共主页',
    '通知',
    '首页',
    '主页',
    '公共主页',
    'Manage',
    'Manage Page',
    'Home',
    'Notifications',
    'Meta Business Suite',
    '61500000000107',
  ]) {
    assert.equal(sanitizeFacebookPageName(noise), '', `expected generic noise "${noise}" to be rejected`);
  }
});

test('V8.1.44: pickBestPageTitleFromCandidates prefers [role="main"] h1 and skips shell h1 noise', () => {
  assert.equal(
    pickBestPageTitleFromCandidates({
      mainH1s: ['管理', 'Naša Demo Kuhinja'],
      ogTitle: 'Facebook',
      docTitle: '(8) Facebook',
      otherH1s: ['Facebook', '通知'],
    }),
    'Naša Demo Kuhinja'
  );
  assert.equal(
    pickBestPageTitleFromCandidates({
      mainH1s: [],
      ogTitle: 'Naša Demo Kuhinja | Facebook',
      docTitle: '(3) Facebook',
      otherH1s: ['Facebook', '管理'],
    }),
    'Naša Demo Kuhinja'
  );
  assert.equal(
    pickBestPageTitleFromCandidates({
      mainH1s: ['管理'],
      ogTitle: 'Facebook',
      docTitle: '(8) Facebook',
      otherH1s: ['Facebook', '通知'],
    }),
    ''
  );
});

test('V8.1.44: inferKnownPageFbName reuses real Facebook display name across accounts without mistaking Chinese remark', () => {
  const entity = {id: '900000000000102', name: '来自我们的厨房', url: 'https://www.facebook.com/profile.php?id=900000000000102', fbName: 'Facebook'};
  const snapshot = {
    accounts: [
      {
        id: 'acc_old',
        currentIdentity: {type: 'page', id: '900000000000102', pageId: '900000000000102', name: '来自我们的厨房'},
        availableIdentities: [],
      },
      {
        id: 'acc_sme',
        currentIdentity: {type: 'page', id: '61500000000106', pageId: '900000000000102', name: 'Naša Demo Kuhinja'},
        availableIdentities: [
          {key: 'k1', id: '61500000000108', name: 'Sme Mary'},
          {key: 'k2', id: '61500000000106', pageId: '900000000000102', name: 'Naša Demo Kuhinja'},
        ],
      },
    ],
  };
  assert.equal(inferKnownPageFbName(snapshot, entity), 'Naša Demo Kuhinja');

  // If another account ONLY has Chinese remark in currentIdentity, do not return it as fbName
  const remarkOnly = {
    accounts: [
      {
        id: 'acc_only_remark',
        currentIdentity: {type: 'page', id: '900000000000102', pageId: '900000000000102', name: '来自我们的厨房'},
      },
    ],
  };
  assert.equal(inferKnownPageFbName(remarkOnly, entity), '');
});

function makeMemStore(data) {
  return {
    read: () => structuredClone(data),
    update: (_label, fn) => { fn(data); },
  };
}

const boolLoc = visible => ({
  count: async () => visible ? 1 : 0,
  nth() { return this; },
  first() { return this; },
  isVisible: async () => visible,
  locator() { return boolLoc(false); },
});

test('V8.1.44: Bor White self-heals poisoned fbName="Facebook" via Sme Mary availableIdentities and switches single-Page dropdown cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8138-heal-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const data = {
    accounts: [
      {
        id: 'acc_sme',
        email: 'sme@example.invalid',
        fbid: '61500000000108',
        name: 'Sme Mary',
        availableIdentities: [
          {key: 'k_sme', id: '61500000000108', name: 'Sme Mary'},
          {key: 'k_iz', id: '61598888777766', pageId: '900000000000102', name: 'Naša Demo Kuhinja', current: true},
        ],
      },
      {
        id: 'acc_bor',
        email: 'bor@example.invalid',
        fbid: '61500000000107',
        name: 'Bor White',
        availableIdentities: [],
      },
    ],
    pages: [
      {
        id: '900000000000102',
        name: '来自我们的厨房',
        url: 'https://www.facebook.com/profile.php?id=900000000000102',
        // Poisoned from an earlier shell h1 read
        fbName: 'Facebook',
      },
    ],
    groups: [],
    posts: [],
    jobs: [],
    records: [],
    bindings: [{page: '900000000000102', account: 'acc_bor'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };

  let iUser = '';
  let menuOpen = false;
  const rows = [
    {text: 'Bor White', ariaLabel: '', click: async () => { iUser = ''; menuOpen = false; }},
    {text: 'Naša Demo Kuhinja', ariaLabel: '切换到 Naša Demo Kuhinja', click: async () => { iUser = '61598888777766'; menuOpen = false; }},
    {text: '退出登录', ariaLabel: '', click: async () => {}},
  ];
  const makeRow = r => ({
    isVisible: async () => true,
    innerText: async () => r.text,
    getAttribute: async a => a === 'aria-label' ? r.ariaLabel : '',
    click: r.click,
  });
  const menuContainer = {
    count: async () => menuOpen ? 1 : 0,
    nth() { return this; },
    first() { return this; },
    isVisible: async () => menuOpen,
    innerText: async () => 'Bor White\nNaša Demo Kuhinja\n退出登录',
    locator: () => ({count: async () => rows.length, nth: i => makeRow(rows[i])}),
  };
  const menuBtn = {isVisible: async () => true, click: async () => { menuOpen = true; }};
  const fakePage = {
    url: () => 'https://www.facebook.com/',
    isClosed: () => false,
    bringToFront: async () => {},
    keyboard: {press: async () => { menuOpen = false; }},
    evaluate: async () => null,
    locator: sel => {
      if (sel === 'body') return {innerText: async () => 'Bor White\n快速访问列表\nNaša Demo Kuhinja'};
      if (sel === SELECTORS.authenticated || sel === '[role="navigation"],nav' || sel === '[role="main"],main,[role="feed"]' || sel.startsWith('a[href^="/groups/"]')) return boolLoc(true);
      if (sel === '[role="dialog"],[role="menu"]') return menuContainer;
      if (sel.startsWith(':text(')) return boolLoc(menuOpen);
      if (sel.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuBtn, isVisible: async () => true};
      return boolLoc(false);
    },
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => fakePage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '61500000000107'}, ...(iUser ? [{name: 'i_user', value: iUser}] : [])],
  });

  const service = createBrowserService({
    store: makeMemStore(data),
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    sleep: async () => {},
  });
  t.after(() => service.close());

  const res = await service.waitForTask(service.switchIdentity('acc_bor', '900000000000102').taskId);
  assert.equal(res.status, 'succeeded', res.errorDetail || res.message);
  assert.equal(iUser, '61598888777766');
  assert.equal(data.pages[0].fbName, 'Naša Demo Kuhinja', 'poisoned fbName was healed and persisted');
  assert.equal(data.pages[0].actingId, '61598888777766', 'actingId was learned and persisted');
});

test('V8.1.44: when no fbName is known and menu fails, navigates directly to Page URL, learns fbName & actingId, and clicks banner Switch button', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8138-banner-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const data = {
    accounts: [
      {id: 'acc_bor', email: 'bor@example.invalid', fbid: '61500000000107', name: 'Bor White', availableIdentities: []},
    ],
    pages: [
      {
        id: '900000000000102',
        name: '来自我们的厨房',
        url: 'https://www.facebook.com/profile.php?id=900000000000102',
      },
    ],
    groups: [],
    posts: [],
    jobs: [],
    records: [],
    bindings: [{page: '900000000000102', account: 'acc_bor'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };

  let curUrl = 'https://www.facebook.com/';
  let iUser = '';
  let menuOpen = false;
  let bannerClicked = false;
  let lookupEvalCalls = 0;

  // Lookup tab simulates Facebook returning empty/unavailable so we specifically test
  // the switchIdentityInMenu direct-navigation + banner Switch fallback!
  const lookupPage = {
    url: () => 'https://www.facebook.com/demokitchenpage/',
    isClosed: () => false,
    goto: async () => {},
    close: async () => {},
    evaluate: async () => {
      lookupEvalCalls++;
      // Return only shell noise during lookup so resolveExpectedPage yields ''
      return {mainH1s: [], ogTitle: 'Facebook', docTitle: '(8) Facebook', otherH1s: ['Facebook', '管理'], bodyHead: ''};
    },
  };

  const switchBannerBtn = {
    count: async () => 1,
    nth() { return this; },
    first() { return this; },
    isVisible: async () => curUrl.includes('demokitchenpage'),
    innerText: async () => '立即切换',
    getAttribute: async () => '',
    boundingBox: async () => ({x: 320, y: 240, width: 110, height: 36}),
    scrollIntoViewIfNeeded: async () => {},
    click: async () => { bannerClicked = true; iUser = '61598888777766'; },
  };
  const mainScope = {
    count: async () => curUrl.includes('demokitchenpage') ? 1 : 0,
    first() { return this; },
    locator: sel => sel.includes('button') ? switchBannerBtn : boolLoc(false),
  };
  const menuRows = [
    {text: 'Bor White', ariaLabel: ''},
    {text: 'Naša Demo Kuhinja', ariaLabel: '切换到 Naša Demo Kuhinja'},
    {text: '退出登录', ariaLabel: ''},
  ];
  const makeRow = r => ({
    isVisible: async () => true,
    innerText: async () => r.text,
    getAttribute: async a => a === 'aria-label' ? r.ariaLabel : '',
    click: async () => {},
  });
  const menuContainer = {
    count: async () => menuOpen ? 1 : 0,
    nth() { return this; },
    first() { return this; },
    isVisible: async () => menuOpen,
    innerText: async () => 'Bor White\nNaša Demo Kuhinja\n退出登录',
    locator: () => ({count: async () => menuRows.length, nth: i => makeRow(menuRows[i])}),
  };
  const menuBtn = {isVisible: async () => true, click: async () => { menuOpen = true; }};
  const visited = [];
  const fakePage = {
    url: () => curUrl,
    isClosed: () => false,
    goto: async u => {
      visited.push(u);
      // Simulate Facebook redirecting numeric profile URL -> vanity slug URL!
      curUrl = u.includes('900000000000102') ? 'https://www.facebook.com/demokitchenpage/' : u;
    },
    bringToFront: async () => {},
    close: async () => {},
    keyboard: {press: async () => { menuOpen = false; }},
    evaluate: async () => {
      if (curUrl.includes('demokitchenpage')) {
        return {mainH1s: ['Naša Demo Kuhinja'], ogTitle: 'Naša Demo Kuhinja | Facebook', docTitle: '(2) Naša Demo Kuhinja | Facebook', otherH1s: ['Facebook', '管理'], bodyHead: 'Naša Demo Kuhinja'};
      }
      return null;
    },
    locator: sel => {
      if (sel === '[role="main"]') return mainScope;
      if (sel === 'body') return {innerText: async () => 'Bor White'};
      if (sel === SELECTORS.authenticated || sel === '[role="navigation"],nav' || sel === '[role="main"],main,[role="feed"]' || sel.startsWith('a[href^="/groups/"]')) return boolLoc(true);
      if (sel === '[role="dialog"],[role="menu"]') return menuContainer;
      if (sel.startsWith(':text(')) return boolLoc(menuOpen);
      if (sel.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuBtn, isVisible: async () => true};
      return boolLoc(false);
    },
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => lookupPage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '61500000000107'}, ...(iUser ? [{name: 'i_user', value: iUser}] : [])],
  });

  let nowMs = 100000;
  const service = createBrowserService({
    store: makeMemStore(data),
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    allowLiveNavFallback: true,
    clock: () => { nowMs += 600; return nowMs; },
    sleep: async () => {},
  });
  t.after(() => service.close());

  const res = await service.waitForTask(service.switchIdentity('acc_bor', '900000000000102').taskId);
  assert.equal(res.status, 'succeeded', res.errorDetail || res.message);
  assert.ok(lookupEvalCalls >= 1, 'lookup tab polled Page title');
  assert.ok(visited.some(u => u.includes('900000000000102')), 'navigated directly to Page URL on fallback');
  assert.equal(bannerClicked, true, 'clicked official Page banner 立即切换 button');
  assert.equal(iUser, '61598888777766', 'switched to brand-new Page actingId');
  assert.equal(data.pages[0].fbName, 'Naša Demo Kuhinja', 'learned and saved real Facebook Page name');
  assert.equal(data.pages[0].actingId, '61598888777766', 'learned and saved new actingId');
});

test('V8.1.44: lookup tab waits past shell h1 noise ("Facebook" / "管理") until [role="main"] h1 hydrates real name', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8138-hydrate-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const data = {
    accounts: [
      {id: 'acc_bor', email: 'bor@example.invalid', fbid: '61500000000107', name: 'Bor White', availableIdentities: []},
    ],
    pages: [
      {id: '900000000000102', name: '来自我们的厨房', url: 'https://www.facebook.com/profile.php?id=900000000000102'},
    ],
    groups: [],
    posts: [],
    jobs: [],
    records: [],
    bindings: [{page: '900000000000102', account: 'acc_bor'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };

  let pollNum = 0;
  const lookupPage = {
    url: () => 'https://www.facebook.com/profile.php?id=900000000000102',
    isClosed: () => false,
    goto: async () => {},
    close: async () => {},
    evaluate: async () => {
      pollNum++;
      if (pollNum <= 2) {
        return {mainH1s: [], ogTitle: 'Facebook', docTitle: '(8) Facebook', otherH1s: ['Facebook', '管理', '通知'], bodyHead: ''};
      }
      return {mainH1s: ['Naša Demo Kuhinja'], ogTitle: 'Naša Demo Kuhinja | Facebook', docTitle: '(8) Naša Demo Kuhinja | Facebook', otherH1s: ['Facebook', '管理'], bodyHead: 'Naša Demo Kuhinja'};
    },
  };

  let iUser = '';
  let menuOpen = false;
  const rows = [
    {text: 'Bor White', ariaLabel: '', click: async () => {}},
    {text: 'Naša Demo Kuhinja', ariaLabel: '切换到 Naša Demo Kuhinja', click: async () => { iUser = '61598888777766'; menuOpen = false; }},
    {text: '退出登录', ariaLabel: '', click: async () => {}},
  ];
  const makeRow = r => ({
    isVisible: async () => true,
    innerText: async () => r.text,
    getAttribute: async a => a === 'aria-label' ? r.ariaLabel : '',
    click: r.click,
  });
  const menuContainer = {
    count: async () => menuOpen ? 1 : 0,
    nth() { return this; },
    first() { return this; },
    isVisible: async () => menuOpen,
    innerText: async () => 'Bor White\nNaša Demo Kuhinja\n退出登录',
    locator: () => ({count: async () => rows.length, nth: i => makeRow(rows[i])}),
  };
  const menuBtn = {isVisible: async () => true, click: async () => { menuOpen = true; }};
  const fakePage = {
    url: () => 'https://www.facebook.com/',
    isClosed: () => false,
    bringToFront: async () => {},
    keyboard: {press: async () => { menuOpen = false; }},
    evaluate: async () => null,
    locator: sel => {
      if (sel === 'body') return {innerText: async () => 'Bor White'};
      if (sel === SELECTORS.authenticated || sel === '[role="navigation"],nav' || sel === '[role="main"],main,[role="feed"]' || sel.startsWith('a[href^="/groups/"]')) return boolLoc(true);
      if (sel === '[role="dialog"],[role="menu"]') return menuContainer;
      if (sel.startsWith(':text(')) return boolLoc(menuOpen);
      if (sel.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuBtn, isVisible: async () => true};
      return boolLoc(false);
    },
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => lookupPage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '61500000000107'}, ...(iUser ? [{name: 'i_user', value: iUser}] : [])],
  });

  let nowMs = 100000;
  const service = createBrowserService({
    store: makeMemStore(data),
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    allowLiveNavFallback: true,
    clock: () => { nowMs += 350; return nowMs; },
    sleep: async () => {},
  });
  t.after(() => service.close());

  const res = await service.waitForTask(service.switchIdentity('acc_bor', '900000000000102').taskId);
  assert.equal(res.status, 'succeeded', res.errorDetail || res.message);
  assert.equal(pollNum, 3, 'waited past 2 shell-noise polls until [role="main"] h1 hydrated');
  assert.equal(data.pages[0].fbName, 'Naša Demo Kuhinja');
  assert.equal(iUser, '61598888777766');
});

test('V8.1.44: when direct Page view has no banner Switch button, newly learned fbName retries menu and switches cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8138-reattempt-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const data = {
    accounts: [
      {id: 'acc_bor', email: 'bor@example.invalid', fbid: '61500000000107', name: 'Bor White', availableIdentities: []},
    ],
    pages: [
      {id: '900000000000102', name: '来自我们的厨房', url: 'https://www.facebook.com/profile.php?id=900000000000102'},
    ],
    groups: [],
    posts: [],
    jobs: [],
    records: [],
    bindings: [{page: '900000000000102', account: 'acc_bor'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };

  let curUrl = 'https://www.facebook.com/';
  let iUser = '';
  let menuOpen = false;
  const lookupPage = {
    url: () => 'https://www.facebook.com/profile.php?id=900000000000102',
    isClosed: () => false,
    goto: async () => {},
    close: async () => {},
    evaluate: async () => ({mainH1s: [], ogTitle: 'Facebook', docTitle: '(8) Facebook', otherH1s: ['Facebook'], bodyHead: ''}),
  };
  const menuRows = [
    {text: 'Bor White', ariaLabel: '', click: async () => {}},
    {text: 'Naša Demo Kuhinja', ariaLabel: '切换到 Naša Demo Kuhinja', click: async () => { iUser = '61598888777766'; menuOpen = false; }},
    {text: '退出登录', ariaLabel: '', click: async () => {}},
  ];
  const makeRow = r => ({
    isVisible: async () => true,
    innerText: async () => r.text,
    getAttribute: async a => a === 'aria-label' ? r.ariaLabel : '',
    click: r.click,
  });
  const menuContainer = {
    count: async () => menuOpen ? 1 : 0,
    nth() { return this; },
    first() { return this; },
    isVisible: async () => menuOpen,
    innerText: async () => 'Bor White\nNaša Demo Kuhinja\n退出登录',
    locator: () => ({count: async () => menuRows.length, nth: i => makeRow(menuRows[i])}),
  };
  const menuBtn = {isVisible: async () => true, click: async () => { menuOpen = true; }};
  const fakePage = {
    url: () => curUrl,
    isClosed: () => false,
    goto: async u => { curUrl = u; },
    bringToFront: async () => {},
    close: async () => {},
    keyboard: {press: async () => { menuOpen = false; }},
    evaluate: async () => curUrl.includes('900000000000102')
      ? {mainH1s: ['Naša Demo Kuhinja'], ogTitle: 'Naša Demo Kuhinja | Facebook', docTitle: 'Naša Demo Kuhinja | Facebook', otherH1s: [], bodyHead: 'Naša Demo Kuhinja'}
      : null,
    locator: sel => {
      if (sel === '[role="main"]') return boolLoc(false); // No banner switch button on Page
      if (sel === 'body') return {innerText: async () => 'Bor White'};
      if (sel === SELECTORS.authenticated || sel === '[role="navigation"],nav' || sel === '[role="main"],main,[role="feed"]' || sel.startsWith('a[href^="/groups/"]')) return boolLoc(true);
      if (sel === '[role="dialog"],[role="menu"]') return menuContainer;
      if (sel.startsWith(':text(')) return boolLoc(menuOpen);
      if (sel.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuBtn, isVisible: async () => true};
      return boolLoc(false);
    },
  };
  const fakeCtx = new EventEmitter();
  Object.assign(fakeCtx, {
    pages: () => [fakePage],
    newPage: async () => lookupPage,
    setDefaultTimeout: () => {},
    close: async () => {},
    cookies: async () => [{name: 'c_user', value: '61500000000107'}, ...(iUser ? [{name: 'i_user', value: iUser}] : [])],
  });

  let nowMs = 100000;
  const service = createBrowserService({
    store: makeMemStore(data),
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async () => fakeCtx,
    allowLiveNavFallback: true,
    clock: () => { nowMs += 600; return nowMs; },
    sleep: async () => {},
  });
  t.after(() => service.close());

  const res = await service.waitForTask(service.switchIdentity('acc_bor', '900000000000102').taskId);
  assert.equal(res.status, 'succeeded', res.errorDetail || res.message);
  assert.equal(data.pages[0].fbName, 'Naša Demo Kuhinja');
  assert.equal(iUser, '61598888777766');
});

