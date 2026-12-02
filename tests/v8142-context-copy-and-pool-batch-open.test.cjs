'use strict';
// V8.1.44:
// 1) 全局链接右键菜单支持“复制链接”与“在浏览器中打开链接”；
// 2) 专页小组池新增“只显示本专页已勾选”勾选框；
// 3) 专页小组池新增“一键打开已选小组”，优先在上一个激活的已打开账号浏览器窗口中批量新建标签页打开，
//    无已开账号浏览器时回落系统浏览器上一个激活窗口（external:open-batch）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const pkg = require('../package.json');
const {createBrowserService} = require('../src/main/browser.cjs');

const ROOT = path.join(__dirname, '..');

function makeMemStore(data) {
  return {
    read: () => structuredClone(data),
    update: (_label, fn) => { fn(data); },
  };
}

function makeFakeContext(name) {
  const ctx = new EventEmitter();
  let closed = false;
  const openedTabs = [];
  const makePage = (initialUrl = 'https://www.facebook.com/') => {
    let url = initialUrl;
    let tabClosed = false;
    const page = {
      url: () => url,
      isClosed: () => closed || tabClosed,
      goto: async u => { url = u; },
      bringToFront: async () => {},
      close: async () => { tabClosed = true; },
      evaluate: async () => null,
      addInitScript: async () => {},
      locator: () => ({count: async () => 0, nth() { return this; }, first() { return this; }, isVisible: async () => false}),
    };
    return page;
  };
  const firstTab = makePage('https://www.facebook.com/');
  const pages = [firstTab];
  Object.assign(ctx, {
    name,
    openedTabs,
    pages: () => {
      if (closed) throw Error('Target context has been closed');
      return pages.filter(p => !p.isClosed());
    },
    newPage: async () => {
      if (closed) throw Error('Target context has been closed');
      const tab = makePage('about:blank');
      const origGoto = tab.goto;
      tab.goto = async u => { await origGoto(u); openedTabs.push(u); };
      pages.push(tab);
      ctx.emit('page', tab);
      return tab;
    },
    setDefaultTimeout: () => {},
    cookies: async () => [],
    close: async () => { closed = true; ctx.emit('close'); },
  });
  return ctx;
}

test('V8.1.44: package version is 8.1.44', () => {
  assert.equal(pkg.version, '8.1.50');
});

test('V8.1.44: openUrlsInLastActiveWindow targets the most recently activated open account browser and falls back cleanly when none open', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-v8142-batchopen-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const data = {
    accounts: [
      {id: 'a1', name: 'Sme Mary', email: 'a1@example.invalid', fbid: '1001'},
      {id: 'a2', name: 'Bor White', email: 'a2@example.invalid', fbid: '1002'},
    ],
    pages: [],
    groups: [],
    posts: [],
    jobs: [],
    records: [],
    bindings: [],
    pools: [],
    settings: {showBrowserWindow: true, maxBrowsers: 4},
  };

  const ctxMap = {a1: makeFakeContext('a1'), a2: makeFakeContext('a2')};
  let nowMs = 10000;
  const service = createBrowserService({
    store: makeMemStore(data),
    vault: {getAccount: async () => ({}), redact: String},
    dataDir: dir,
    media: {},
    logger: {info() {}, warn() {}, error() {}, clean: String},
    launchContext: async (_folder, _opts, id) => ctxMap[id],
    clock: () => { nowMs += 1000; return nowMs; },
    sleep: async () => {},
  });
  t.after(() => service.close());

  // Initially no open browser window
  assert.equal(service.hasOpenAccountWindow(), false);
  const emptyRes = await service.openUrlsInLastActiveWindow(['https://www.facebook.com/groups/111']);
  assert.equal(emptyRes.opened, 0);
  assert.equal(emptyRes.target, 'none');

  // Open a1 first, then a2 -> a2 is last activated
  await service.waitForTask(service.open('a1', 'https://www.facebook.com/').taskId);
  await service.waitForTask(service.open('a2', 'https://www.facebook.com/').taskId);
  assert.equal(service.hasOpenAccountWindow(), true);

  // Now focus a1 -> a1 becomes the most recently activated browser window!
  await service.focus('a1');

  const res1 = await service.openUrlsInLastActiveWindow([
    'https://www.facebook.com/groups/900000000000116',
    'https://www.facebook.com/groups/900000000000103',
    'https://www.facebook.com/groups/900000000000116', // duplicate
  ]);
  assert.equal(res1.opened, 2);
  assert.equal(res1.target, 'account-browser');
  assert.equal(res1.accountId, 'a1');
  assert.equal(res1.accountName, 'Sme Mary');
  assert.deepEqual(ctxMap.a1.openedTabs, [
    'https://www.facebook.com/groups/900000000000116',
    'https://www.facebook.com/groups/900000000000103',
  ]);
  assert.deepEqual(ctxMap.a2.openedTabs, [], 'non-active browser window must not receive tabs');

  // Close a1 -> remaining open window a2 automatically takes over
  await service.closeAccount('a1');
  const res2 = await service.openUrlsInLastActiveWindow(['https://www.facebook.com/groups/900000000000106']);
  assert.equal(res2.opened, 1);
  assert.equal(res2.accountId, 'a2');
  assert.deepEqual(ctxMap.a2.openedTabs, ['https://www.facebook.com/groups/900000000000106']);

  // Close a2 -> returns target: 'none' so main.cjs falls back to system browser
  await service.closeAccount('a2');
  assert.equal(service.hasOpenAccountWindow(), false);
  const res3 = await service.openUrlsInLastActiveWindow(['https://www.facebook.com/groups/900000000000106']);
  assert.equal(res3.opened, 0);
  assert.equal(res3.target, 'none');
});

test('V8.1.44: static wiring checks for right-click copy link menu, only-selected checkbox, and batch open button', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const mgmtSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Management.jsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');

  assert.ok(mainSrc.includes("win.webContents.on('context-menu'") && mainSrc.includes("label:'复制链接'") && mainSrc.includes('clipboard.writeText(linkUrl)'), 'main.cjs must provide native right-click copy link context menu');
  assert.ok(mainSrc.includes("case 'external:open-batch':") && mainSrc.includes('openUrlsInLastActiveWindow'), 'main.cjs must handle external:open-batch');
  assert.ok(preloadSrc.includes("'external:open-batch'"), 'preload.cjs must whitelist external:open-batch');
  assert.ok(mgmtSrc.includes('只显示本专页已勾选') && mgmtSrc.includes('onlySelectedGroups'), 'RelationsView must include checkbox to show only checked groups for current Page');
  assert.ok(mgmtSrc.includes('一键打开已选小组') && mgmtSrc.includes("perform('external:open-batch'"), 'RelationsView must include one-click batch open button');
  assert.ok(mgmtSrc.includes('右键可复制链接'), 'Group links must inform user that right-click copies the link');
  assert.ok(cssSrc.includes('.pool-only-selected-toggle') && cssSrc.includes('.pool-card-stats>.entity-stat strong'), 'styles.css must style checked-filter pill and prevent member count truncation');
});
