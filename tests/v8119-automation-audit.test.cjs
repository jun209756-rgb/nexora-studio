'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createBrowserService,
  DEFAULT_DELAYED_CLOSE_MIN_MS,
  DEFAULT_DELAYED_CLOSE_MAX_MS,
  assessComposerUploadState,
  waitForComposerUploadState,
} = require('../src/main/browser.cjs');
const {defaultState, validateState} = require('../src/main/domain.cjs');

function makeStore(extra = {}) {
  let state = validateState({
    ...defaultState(),
    accounts: [
      {id: 'a1', name: 'Account One', email: 'one@example.com', fbid: '100001', role: '', status: 'not_verified'},
      {id: 'a2', name: 'Account Two', email: 'two@example.com', fbid: '100002', role: '', status: 'not_verified'},
    ],
    ...extra,
  });
  return {
    read: () => state,
    update: (_label, fn) => {
      const next = structuredClone(state);
      const out = fn(next);
      state = validateState(next);
      return out;
    },
  };
}

function makeFakeContext(accountId, {loggedIn = true, identityItems = []} = {}) {
  let closed = false;
  let closeHandler = () => {};
  const fbid = accountId === 'a1' ? '100001' : '100002';

  function makeLocator(matches = []) {
    const asNode = item => ({
      count: async () => (item ? 1 : 0),
      nth: () => asNode(item),
      first: () => asNode(item),
      isVisible: async () => Boolean(item),
      innerText: async () => (item?.text ?? 'Home Feed'),
      getAttribute: async attr => item?.attrs?.[attr] ?? null,
      click: async () => {},
      fill: async () => {},
      locator: () => makeLocator([]),
    });
    return {
      count: async () => matches.length,
      nth: i => asNode(matches[i]),
      first: () => asNode(matches[0]),
      isVisible: async () => matches.length > 0,
      innerText: async () => (matches[0]?.text ?? 'Home Feed'),
      getAttribute: async attr => matches[0]?.attrs?.[attr] ?? null,
      click: async () => {},
      fill: async () => {},
      locator: () => makeLocator([]),
    };
  }

  const page = {
    _url: 'https://www.facebook.com/',
    _closed: false,
    url() { return this._url; },
    isClosed() { return this._closed || closed; },
    async goto(u) { this._url = String(u); return {status: () => 200}; },
    async bringToFront() {},
    async evaluate(fn) {
      if (typeof fn === 'function') {
        const src = String(fn);
        if (src.includes('scrollHeight')) return true;
      }
      return {};
    },
    locator(sel) {
      if (sel === 'body') return makeLocator([{text: loggedIn ? 'Home Feed' : 'Log in'}]);
      if (sel.includes('[role="dialog"]') && identityItems.length) {
        return {
          count: async () => 1,
          nth: () => ({
            isVisible: async () => true,
            innerText: async () => 'Select profile\n' + identityItems.map(x => x.name).join('\n'),
            evaluate: async () => true,
            locator: sub => {
              if (sub.includes('img')) return {count: async () => identityItems.length};
              if (sub === 'input') return makeLocator([]);
              if (sub.includes('[role="button"]') || sub.includes('a[href]') || sub.includes('[role="menuitem"]') || sub.includes('[role="listitem"]') || sub.includes('[role="radio"]')) {
                const items = identityItems.map(item => ({
                  isVisible: async () => true,
                  innerText: async () => item.name,
                  getAttribute: async attr => (attr === 'href' ? item.url : null),
                  evaluate: async () => item.avatar || '',
                  click: async () => {},
                  locator: () => ({count: async () => 1, first: () => ({getAttribute: async () => item.avatar || ''})}),
                }));
                return {count: async () => items.length, nth: i => items[i]};
              }
              return makeLocator([]);
            },
          }),
        };
      }
      if (sel.includes('Your profile') || sel.includes('Messenger')) {
        return makeLocator(loggedIn ? [{text: 'Your profile', attrs: {'aria-label': 'Your profile'}}] : []);
      }
      return makeLocator([]);
    },
    getByRole(_role, opts) {
      const nameRe = opts?.name;
      if (loggedIn && nameRe && (nameRe.test('Your profile') || nameRe.test('Account'))) {
        return makeLocator([{text: 'Your profile', attrs: {'aria-label': 'Your profile'}}]);
      }
      return makeLocator([]);
    },
    async close() { this._closed = true; },
  };

  const context = {
    _closed: false,
    pages() { if (closed) throw new Error('Target page, context or browser has been closed'); return [page]; },
    async newPage() { return page; },
    setDefaultTimeout() {},
    async addInitScript() {},
    async cookies() { return loggedIn ? [{name: 'c_user', value: fbid}] : []; },
    on(evt, fn) { if (evt === 'close') closeHandler = fn; },
    browser() { return {contexts: () => (closed ? [] : [context]), close: async () => { closed = true; }}; },
    async close() { closed = true; this._closed = true; closeHandler(); },
  };
  return {context, page, isClosed: () => closed};
}

test('V8.1.19: default delayed auto-close range is 30–60 seconds', () => {
  assert.equal(DEFAULT_DELAYED_CLOSE_MIN_MS, 30000);
  assert.equal(DEFAULT_DELAYED_CLOSE_MAX_MS, 60000);
});

test('V8.1.19: login success schedules delayed auto-close and closes browser automatically', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8119-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const launched = [];
  const service = createBrowserService({
    store: makeStore(),
    vault: {getAccount: async () => ({password: '', totp: ''})},
    dataDir: tmpDir,
    media: {},
    sleep: async () => {},
    delayedCloseRangeMs: [60, 80],
    rng: () => 0.5,
    launchContext: async (_dir, _opts, id) => {
      const f = makeFakeContext(id, {loggedIn: true});
      launched.push(f);
      return f.context;
    },
  });
  t.after(() => service.close());

  const {taskId} = service.login('a1');
  const done = await service.waitForTask(taskId);
  assert.equal(done.status, 'succeeded');
  assert.match(done.message, /自动关闭/);
  assert.equal(service.browserSnapshot().contexts, 1);
  assert.equal(service.browserSnapshot().delayedCloseCount, 1);

  await new Promise(r => setTimeout(r, 140));
  assert.equal(service.browserSnapshot().contexts, 0);
  assert.equal(service.browserSnapshot().delayedCloseCount, 0);
  assert.equal(launched[0].isClosed(), true);
});

test('V8.1.19: manual open/focus cancels pending delayed auto-close so user browser stays open', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8119-cancel-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const launched = [];
  const service = createBrowserService({
    store: makeStore(),
    vault: {getAccount: async () => ({password: '', totp: ''})},
    dataDir: tmpDir,
    media: {},
    sleep: async () => {},
    delayedCloseRangeMs: [120, 120],
    launchContext: async (_dir, _opts, id) => {
      const f = makeFakeContext(id, {loggedIn: true});
      launched.push(f);
      return f.context;
    },
  });
  t.after(() => service.close());

  const {taskId} = service.login('a1');
  await service.waitForTask(taskId);
  assert.equal(service.browserSnapshot().delayedCloseCount, 1);

  await service.focus('a1');
  assert.equal(service.browserSnapshot().delayedCloseCount, 0);
  await new Promise(r => setTimeout(r, 170));
  assert.equal(service.browserSnapshot().contexts, 1);
  assert.equal(launched[0].isClosed(), false);
});

test('V8.1.19: idle delayed-close browser slot is automatically reclaimed when maxBrowsers=1 needs a new account', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8119-reclaim-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const launched = new Map();
  const service = createBrowserService({
    store: makeStore({settings: {...defaultState().settings, maxBrowsers: 1}}),
    vault: {getAccount: async () => ({password: '', totp: ''})},
    dataDir: tmpDir,
    media: {},
    sleep: async () => {},
    delayedCloseRangeMs: [5000, 5000],
    launchContext: async (_dir, _opts, id) => {
      const f = makeFakeContext(id, {loggedIn: true});
      launched.set(id, f);
      return f.context;
    },
  });
  t.after(() => service.close());

  const t1 = await service.waitForTask(service.login('a1').taskId);
  assert.equal(t1.status, 'succeeded');
  assert.equal(service.browserSnapshot().contexts, 1);

  // Opening/logging in a2 should reclaim idle delayed-close a1 cleanly instead of failing with cap error
  const t2 = await service.waitForTask(service.login('a2').taskId);
  assert.equal(t2.status, 'succeeded');
  assert.equal(launched.get('a1').isClosed(), true);
  assert.equal(service.browserSnapshot().contexts, 1);
});

test('V8.1.19: refreshIdentities (刷新身份列表) also schedules delayed auto-close and closes browser automatically', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8119-ident-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const launched = [];
  const service = createBrowserService({
    store: makeStore(),
    vault: {getAccount: async () => ({password: '', totp: ''})},
    dataDir: tmpDir,
    media: {},
    sleep: async () => {},
    delayedCloseRangeMs: [60, 80],
    rng: () => 0.5,
    launchContext: async (_dir, _opts, id) => {
      const f = makeFakeContext(id, {
        loggedIn: true,
        identityItems: [
          {name: 'Account One', url: 'https://www.facebook.com/profile.php?id=100001', avatar: 'https://scontent.xx.fbcdn.net/a1.jpg'},
          {name: 'My Page', url: 'https://www.facebook.com/200001', avatar: 'https://scontent.xx.fbcdn.net/p1.jpg'},
        ],
      });
      launched.push(f);
      return f.context;
    },
  });
  t.after(() => service.close());

  const {taskId} = service.refreshIdentities('a1');
  const done = await service.waitForTask(taskId);
  assert.equal(done.status, 'succeeded', done.message);
  assert.match(done.message, /自动关闭/);
  assert.equal(service.browserSnapshot().delayedCloseCount, 1);

  await new Promise(r => setTimeout(r, 140));
  assert.equal(service.browserSnapshot().contexts, 0);
  assert.equal(launched[0].isClosed(), true);
});

test('V8.1.19: multi-image composer upload readiness waits until all minImages are rendered', async () => {
  assert.equal(assessComposerUploadState({imageCount: 1, minImages: 2, hasProgress: false}).state, 'uploading');
  assert.equal(assessComposerUploadState({imageCount: 2, minImages: 2, hasProgress: false}).state, 'ready');
  assert.equal(assessComposerUploadState({imageCount: 2, minImages: 2, hasProgress: true}).state, 'uploading');

  let polls = 0;
  const dialog = {
    evaluate: async () => {
      polls++;
      return {imageCount: polls >= 3 ? 2 : 1, hasProgress: false, text: ''};
    },
  };
  const res = await waitForComposerUploadState(dialog, {timeoutMs: 5000, pollMs: 1, minImages: 2, sleep: async () => {}});
  assert.equal(res.state, 'ready');
  assert.equal(res.ok, true);
  assert.equal(polls, 3);
});
