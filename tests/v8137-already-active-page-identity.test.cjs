'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');

const {
  createBrowserService,
  extractComposerIdentityName,
  detectActiveMenuHeader,
  activePageMatchesSurface,
} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

test('V8.1.44: extractComposerIdentityName extracts active Page/profile name across locales', () => {
  assert.equal(extractComposerIdentityName('Naša Demo Kuhinja，分享你的新鲜事吧！'), 'Naša Demo Kuhinja');
  assert.equal(extractComposerIdentityName('Naša Demo Kuhinja, 在想些什么？'), 'Naša Demo Kuhinja');
  assert.equal(extractComposerIdentityName("What's on your mind, Naša Demo Kuhinja?"), 'Naša Demo Kuhinja');
  assert.equal(extractComposerIdentityName('Šta vam je na umu, Naša Demo Kuhinja?'), 'Naša Demo Kuhinja');
  assert.equal(extractComposerIdentityName('退出登录'), '');
});

test('V8.1.44: detectActiveMenuHeader picks the active top row of classic dropdown and ignores switch/system rows', () => {
  const options = [
    {id: '', slug: '', text: 'Naša Demo Kuhinja', ariaLabel: ''},
    {id: '61500000000108', slug: '', text: 'Sme Mary', ariaLabel: '切换到Sme Mary'},
    {id: '', slug: '', text: '查看所有主页', ariaLabel: ''},
    {id: '', slug: '', text: '退出登录', ariaLabel: ''},
  ];
  const header = detectActiveMenuHeader(options);
  assert.ok(header);
  assert.equal(header.name, 'Naša Demo Kuhinja');

  // If only switch rows precede "查看所有主页", header is null.
  assert.equal(
    detectActiveMenuHeader([
      {id: '', slug: '', text: 'Sme Mary', ariaLabel: '切换到Sme Mary'},
      {id: '', slug: '', text: '查看所有主页', ariaLabel: ''},
    ]),
    null,
  );
});

test('V8.1.44: activePageMatchesSurface requires active non-personal i_user cookie and exact Page surface match', () => {
  const expected = {id: '1060111222', name: 'Naša Demo Kuhinja', altName: 'Naša Demo Kuhinja', slug: 'demokitchenpage', personal: false};

  // Matches via composer prompt when i_user != personalId
  assert.deepEqual(
    activePageMatchesSurface({iUser: '615999888777', personalId: '61500000000108', composerName: 'Naša Demo Kuhinja'}, expected),
    {matched: true, via: 'composer-prompt'},
  );

  // Matches via classic menu active header
  assert.deepEqual(
    activePageMatchesSurface({iUser: '615999888777', personalId: '61500000000108', menuActiveHeader: {name: 'Naša Demo Kuhinja', id: '', slug: ''}}, expected),
    {matched: true, via: 'menu-header-name'},
  );

  // Matches via left sidebar nav profile when Page management tools are present
  assert.deepEqual(
    activePageMatchesSurface({iUser: '615999888777', personalId: '61500000000108', navProfile: {name: 'Naša Demo Kuhinja', id: '', slug: ''}, hasPageTools: true}, expected),
    {matched: true, via: 'nav-profile-name'},
  );

  // Refuses when i_user is empty (personal session) or equals personalId
  assert.equal(
    activePageMatchesSurface({iUser: '', personalId: '61500000000108', composerName: 'Naša Demo Kuhinja'}, expected).matched,
    false,
  );
  assert.equal(
    activePageMatchesSurface({iUser: '61500000000108', personalId: '61500000000108', composerName: 'Naša Demo Kuhinja'}, expected).matched,
    false,
  );

  // Refuses when active surface is a DIFFERENT Page
  assert.equal(
    activePageMatchesSurface({iUser: '615999888777', personalId: '61500000000108', composerName: 'Another Page'}, expected).matched,
    false,
  );
});

const boolLoc = visible => ({count: async () => (visible ? 1 : 0), nth() { return this; }, first() { return this; }, isVisible: async () => Boolean(visible)});

function makeAlreadyActivePageWorld({withLiveSurface = true} = {}) {
  const state = {menuOpened: false, menuClicks: 0};
  const dropdownRows = [
    {text: 'Naša Demo Kuhinja', ariaLabel: '', href: 'https://www.facebook.com/profile.php?id=615999888777'},
    {text: 'Sme Mary', ariaLabel: '切换到Sme Mary', href: ''},
    {text: '查看所有主页', ariaLabel: '', href: ''},
    {text: '退出登录', ariaLabel: '', href: ''},
  ];
  const makeRow = r => ({
    isVisible: async () => true,
    innerText: async () => r.text,
    getAttribute: async attr => (attr === 'aria-label' ? r.ariaLabel : attr === 'href' ? r.href : ''),
    click: async () => {},
  });
  const dropdownContainer = {
    count: async () => (state.menuOpened ? 1 : 0),
    nth() { return this; },
    first() { return this; },
    isVisible: async () => state.menuOpened,
    innerText: async () => 'Naša Demo Kuhinja\nSme Mary\n查看所有主页\n退出登录',
    locator: () => ({
      count: async () => dropdownRows.length,
      nth: i => makeRow(dropdownRows[i]),
    }),
  };
  const menuButton = {
    isVisible: async () => true,
    click: async () => { state.menuClicks++; state.menuOpened = true; },
  };
  const page = {
    url: () => 'https://www.facebook.com/',
    bringToFront: async () => {},
    keyboard: {press: async () => { state.menuOpened = false; }},
    evaluate: withLiveSurface
      ? async () => ({
        composerCandidates: ['Naša Demo Kuhinja，分享你的新鲜事吧！'],
        navProfile: {name: 'Naša Demo Kuhinja', href: 'https://www.facebook.com/profile.php?id=615999888777'},
        hasPageTools: true,
      })
      : async () => null,
    locator: selector => {
      if (selector === 'body') return {innerText: async () => 'Naša Demo Kuhinja 商企面板 广告管理工具'};
      if (selector === SELECTORS.authenticated) return boolLoc(true);
      if (selector === '[role="navigation"],nav') return boolLoc(true);
      if (selector === '[role="main"],main,[role="feed"]') return boolLoc(true);
      if (selector.startsWith('a[href^="/groups/"]')) return boolLoc(true);
      if (selector === '[role="dialog"],[role="menu"]') return dropdownContainer;
      if (selector.startsWith(':text(')) return boolLoc(state.menuOpened);
      if (selector.includes('aria-label="Account"')) return {count: async () => 1, nth: () => menuButton, isVisible: async () => true};
      return boolLoc(false);
    },
  };
  const context = new EventEmitter();
  Object.assign(context, {
    pages: () => [page],
    newPage: async () => page,
    setDefaultTimeout: () => {},
    close: async () => { context.emit('close'); },
    cookies: async () => [
      {name: 'c_user', value: '61500000000108'},
      {name: 'i_user', value: '615999888777'},
    ],
  });
  return {state, page, context};
}

test('V8.1.44: switch-identity immediately confirms when browser is ALREADY acting as target Page (surface check, 0 menu clicks) and learns actingId', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-8137-surface-'));
  const {state, context} = makeAlreadyActivePageWorld({withLiveSurface: true});
  const data = {
    accounts: [{
      id: 'acc_sme',
      email: 'sme@example.invalid',
      fbid: '61500000000108',
      name: 'Sme Mary',
      currentIdentity: {type: 'personal', id: '61500000000108', name: 'Sme Mary'},
      availableIdentities: [
        {key: 'key_personal', id: '61500000000108', name: 'Sme Mary', current: true},
        {key: 'key_iz', id: '', pageId: '1060111222', name: 'Naša Demo Kuhinja', current: false},
      ],
    }],
    pages: [{id: '1060111222', name: 'RS-来自我们的厨房', fbName: 'Naša Demo Kuhinja', url: 'https://www.facebook.com/1060111222'}],
    groups: [], posts: [], jobs: [], records: [],
    bindings: [{page: '1060111222', account: 'acc_sme'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };
  const store = {read: () => structuredClone(data), update: (_l, fn) => fn(data)};
  const service = createBrowserService({store, vault: {getAccount: async () => ({}), redact: s => s}, dataDir: folder, media: {}, launchContext: async () => context, sleep: async () => {}});
  t.after(async () => { await service.close(); fs.rmSync(folder, {recursive: true, force: true}); });

  const task = service.switchAvailableIdentity('acc_sme', 'key_iz');
  const done = await service.waitForTask(task.taskId);
  assert.equal(done.status, 'succeeded', done.message);
  assert.equal(state.menuClicks, 0, 'should confirm active Page from live surface without opening menu');
  assert.equal(data.pages[0].actingId, '615999888777', 'should learn actingId for future instant cookie hits');
  assert.equal(data.accounts[0].currentIdentity.type, 'page');
  assert.equal(data.accounts[0].currentIdentity.name, 'Naša Demo Kuhinja');
  assert.equal(data.accounts[0].availableIdentities.find(x => x.key === 'key_iz').current, true);
  assert.equal(data.accounts[0].availableIdentities.find(x => x.key === 'key_personal').current, false);
});

test('V8.1.44: switch-identity confirms already-active Page via classic dropdown Row 1 header when composer surface is absent', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-8137-header-'));
  const {state, context} = makeAlreadyActivePageWorld({withLiveSurface: false});
  const data = {
    accounts: [{
      id: 'acc_sme',
      email: 'sme@example.invalid',
      fbid: '61500000000108',
      name: 'Sme Mary',
      availableIdentities: [
        {key: 'key_iz', id: '', pageId: '1060111222', name: 'Naša Demo Kuhinja', current: false},
      ],
    }],
    pages: [{id: '1060111222', name: 'Naša Demo Kuhinja', url: 'https://www.facebook.com/1060111222'}],
    groups: [], posts: [], jobs: [], records: [],
    bindings: [{page: '1060111222', account: 'acc_sme'}],
    pools: [],
    settings: {showBrowserWindow: true, autoSelectPageIdentity: true, autoLoginOnTask: true},
  };
  const store = {read: () => structuredClone(data), update: (_l, fn) => fn(data)};
  const service = createBrowserService({store, vault: {getAccount: async () => ({}), redact: s => s}, dataDir: folder, media: {}, launchContext: async () => context, sleep: async () => {}});
  t.after(async () => { await service.close(); fs.rmSync(folder, {recursive: true, force: true}); });

  const task = service.switchAvailableIdentity('acc_sme', 'key_iz');
  const done = await service.waitForTask(task.taskId);
  assert.equal(done.status, 'succeeded', done.message);
  assert.equal(state.menuClicks, 1);
  assert.equal(data.pages[0].actingId, '615999888777');
  assert.equal(data.accounts[0].currentIdentity.type, 'page');
  assert.equal(data.accounts[0].currentIdentity.name, 'Naša Demo Kuhinja');
});

test('V8.1.44: package version is 8.1.44', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.62');
});
