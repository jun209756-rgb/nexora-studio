const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { assessPublishedDisplay } = require('../src/main/browser-preflight.cjs');

function makeStubContext(onClose) {
  let closed = false;
  let currentUrl = 'https://www.facebook.com/';
  let frontCount = 0;
  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    goto: async (u) => { currentUrl = u; },
    bringToFront: async () => { frontCount++; },
    evaluate: async () => ({}),
    locator: () => ({
      count: async () => 0,
      first: () => ({ isVisible: async () => false }),
      innerText: async () => '',
    }),
    close: async () => {},
  };
  const listeners = new Map();
  return {
    pages: () => (closed ? [] : [page]),
    newPage: async () => page,
    setDefaultTimeout: () => {},
    addInitScript: async () => {},
    cookies: async () => [],
    on: (ev, fn) => listeners.set(ev, fn),
    close: async () => {
      if (closed) return;
      closed = true;
      onClose?.();
      listeners.get('close')?.();
    },
    isClosed: () => closed,
    getFrontCount: () => frontCount,
  };
}

test('V8.1.55: version is 8.1.55', () => {
  assert.equal(pkg.version, '8.1.55');
});

test('V8.1.55: switching showBrowserWindow OFF -> ON closes leftover headless context and relaunches visible window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8153-vis-'));
  let store = null;
  let browser = null;
  try {
    store = await openStore({ dataDir: dir });
    const domain = createDomain(store);
    const acc = domain.saveEntity('accounts', { name: 'Synthetic Acc', email: 'acc@example.invalid', fbid: '100000000000001' });

    const launches = [];
    let closedHeadlessCount = 0;
    const vault = { getAccountSecret: () => ({}), redact: s => String(s) };
    const media = {};

    browser = createBrowserService({
      store,
      vault,
      dataDir: dir,
      media,
      sleep: async () => {},
      launchContext: async (_folder, options) => {
        const ctx = makeStubContext(() => { if (options.headless) closedHeadlessCount++; });
        launches.push({ headless: options.headless, ctx });
        return ctx;
      },
    });

    // 1) User turns showBrowserWindow OFF -> opens browser -> launched headless: true
    domain.saveSettings({ showBrowserWindow: false });
    const t1 = browser.open(acc.id, 'https://www.facebook.com/');
    await browser.waitForTask(t1.taskId);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].headless, true);
    assert.equal(launches[0].ctx.isClosed(), false);

    // 2) User turns showBrowserWindow BACK ON -> calling focus() or next task auto-closes old headless context and relaunches visible!
    domain.saveSettings({ showBrowserWindow: true });
    const focusRes = await browser.focus(acc.id);
    assert.equal(focusRes.focused, true);
    assert.equal(focusRes.relaunchedVisible, true);
    assert.equal(closedHeadlessCount, 1);
    assert.equal(launches.length, 2);
    assert.equal(launches[1].headless, false);
    assert.equal(launches[1].ctx.isClosed(), false);

    // 3) Switching showBrowserWindow OFF again and calling syncBrowserVisibility(false) immediately closes the idle visible window
    domain.saveSettings({ showBrowserWindow: false });
    const syncRes = await browser.syncBrowserVisibility(false);
    assert.equal(syncRes.wantHeadless, true);
    assert.deepEqual(syncRes.closedAccounts, [acc.id]);
    assert.equal(launches[1].ctx.isClosed(), true);

    // 4) Next open launches fresh headless: true, then turning showBrowserWindow ON + opening again launches headless: false automatically
    const t2 = browser.open(acc.id, 'https://www.facebook.com/');
    await browser.waitForTask(t2.taskId);
    assert.equal(launches.length, 3);
    assert.equal(launches[2].headless, true);

    domain.saveSettings({ showBrowserWindow: true });
    const t3 = browser.open(acc.id, 'https://www.facebook.com/');
    await browser.waitForTask(t3.taskId);
    assert.equal(launches.length, 4);
    assert.equal(launches[2].ctx.isClosed(), true);
    assert.equal(launches[3].headless, false);
  } finally {
    try { await browser?.close?.(); } catch {}
    try { store?.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V8.1.55: assessPublishedDisplay accepts truncated long captions and whitespace normalization', () => {
  const pageEntity = { id: '900000000000101', name: 'Synthetic Page Alpha', url: 'https://www.facebook.com/900000000000101' };
  const link = 'https://www.facebook.com/groups/900000000000202/posts/900000000000501/';
  const fullCaption = 'First paragraph of a 258-character synthetic post caption with rich details.\n\nSecond paragraph explaining the recipe steps clearly so that Facebook truncates it in the group feed with a See more toggle at the end of the preview text.';
  const truncatedBody = fullCaption.slice(0, 140) + '… 查看更多';

  const result = assessPublishedDisplay({
    articles: [{
      postLinks: [link],
      authorLinks: ['https://www.facebook.com/900000000000101'],
      authorNames: ['Synthetic Page Alpha'],
      body: truncatedBody,
      images: [],
    }],
    link,
    pageEntity,
    caption: fullCaption,
  });

  assert.equal(result.ok, true);
  assert.equal(result.found, true);
  assert.equal(result.detail.authorOk, true);
  assert.equal(result.detail.captionOk, true);
});

test('V8.1.55: Settings Tab 2 auto-saves showBrowserWindow, main.cjs syncs visibility, and inspectOpenedReelPage reads dialogs', () => {
  const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Settings.jsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.cjs'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');

  assert.ok(settingsSrc.includes('autoSave({showBrowserWindow:e.target.checked},{immediate:true})'));
  assert.ok(mainSrc.includes('browser.syncBrowserVisibility(saved.showBrowserWindow!==false)'));
  assert.ok(browserSrc.includes('contextHeadless'));
  assert.ok(browserSrc.includes("querySelectorAll('[role=\"dialog\"]')"));
});
