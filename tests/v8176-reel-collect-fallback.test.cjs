'use strict';
// V8.1.88: Facebook Reels（/reel/<id>）无 [role="article"] DOM 时的安全页面 JSON 回退采集，
// 同步修复「刷新改后数据」「一键采集」「独立采集测试」对 Reels 链接的读取，
// 同时严格阻断推荐帖文 / 异帖重定向 / 冲突 ID 串数。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const pkg = require('../package.json');
const { createBrowserService } = require('../src/main/browser.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');
const { extractPartialMetrics, postIdFromUrl } = require('../src/main/background-collect.cjs');
const { computeEditMetricsDelta } = require('../src/main/post-edit-summary.cjs');

const REEL_ID = '1108338042218931';
const REEL_LINK = `https://www.facebook.com/reel/${REEL_ID}/`;
const OTHER_REEL_ID = '999999999988888';
const OTHER_REEL_LINK = `https://www.facebook.com/reel/${OTHER_REEL_ID}/`;
const wait = () => new Promise(resolve => setImmediate(resolve));

function reelJsonBlock({ videoId, likes = 42, comments = 8, shares = 3, withVideoId = true, nestedContext = true } = {}) {
  const feedback = {
    total_comment_count: comments,
    share_count_reduced: String(shares),
  };
  const body = {
    ...(withVideoId && !nestedContext ? { video_id: videoId } : {}),
    creation_story: {
      id: 'UzpfSTgwNjc5ODEwMjUwNzI2NjoxMjIxOTk5OTk5OTk=',
      ...(withVideoId && nestedContext ? { short_form_video_context: { video: { id: videoId } } } : {}),
      feedback,
      fb_reel_react_button: {
        story: {
          feedback: {
            unified_reactors: { count: likes },
          },
        },
      },
    },
  };
  return `<script type="application/json">${JSON.stringify(body)}</script>`;
}

function storeFor(extra = {}) {
  let value = {
    accounts: [{ id: 'acct', name: 'Barthol Zacha', email: 'test@example.invalid', fbid: '500' }],
    pages: [{ id: '806798102507266', name: 'Test Page' }],
    groups: [],
    posts: [{ id: 'p1', foreign: 'Caption', drive: '' }],
    bindings: [{ page: '806798102507266', account: 'acct' }],
    pools: [],
    records: [],
    jobs: [],
    postEdits: [],
    settings: {},
    media: [],
    ...extra,
  };
  return {
    read: () => structuredClone(value),
    update: (_label, fn) => {
      const next = structuredClone(value);
      fn(next);
      value = next;
      return structuredClone(value);
    },
  };
}

function newReelRecord(id = 'rec_reel_1', extra = {}) {
  return {
    id,
    page: '806798102507266',
    post: 'p1',
    target: '@page',
    link: REEL_LINK,
    published: '2026-12-31T15:41:00.000Z',
    likes: 37,
    comments: 5,
    shares: 0,
    captured: '2026-12-31T17:11:00.000Z',
    history: [],
    contentSnapshot: { caption: 'Original caption', known: true },
    ...extra,
  };
}

function driver({ html = '<html></html>', scan = { articles: [], hasFeed: false, canonical: '' }, redirectTo = '', authenticated = true, cookie = '500' } = {}) {
  const context = new EventEmitter();
  let url = 'about:blank';
  let closed = false;
  let articleScanCalls = 0;
  const empty = { count: async () => 0, nth() { return this; }, isVisible: async () => false };
  const one = extras => ({ count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras });
  const page = {
    url: () => url,
    isClosed: () => closed,
    goto: async next => {
      if (redirectTo && String(next).includes('/reel/')) url = redirectTo;
      else url = next;
    },
    reload: async () => {},
    bringToFront: async () => {},
    locator: selector => selector === SELECTORS.authenticated && authenticated ? one({}) : empty,
    getByRole: () => empty,
    content: async () => html,
    evaluate: async fn => {
      if (typeof fn === 'function' && fn.name === 'articleScan') {
        articleScanCalls++;
        return structuredClone(scan);
      }
      return undefined;
    },
  };
  Object.assign(context, {
    pages: () => [page],
    newPage: async () => page,
    cookies: async () => [{ name: 'c_user', value: cookie }],
    setDefaultTimeout: () => {},
    close: async () => { closed = true; context.emit('close'); },
  });
  return { context, page, stats: () => ({ closed, articleScanCalls }) };
}

async function setup(t, { store = storeFor(), fake, logger } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8176-'));
  const service = createBrowserService({
    store,
    dataDir,
    logger,
    vault: { getAccount: async () => ({}), redact: x => x },
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    launchContext: async () => fake.context,
    sleep: wait,
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { service, store, fake };
}

test('V8.1.88: 版本号升级至 8.1.88', () => {
  assert.equal(pkg.version, '8.1.98');
});

test('V8.1.88: extractPartialMetrics 支持 Reels 嵌套 video.id 并优先目标帖文、拒绝异帖推荐', () => {
  assert.equal(postIdFromUrl(REEL_LINK), REEL_ID);
  assert.equal(postIdFromUrl(`https://www.facebook.com/reels/${REEL_ID}/`), REEL_ID);
  assert.equal(postIdFromUrl(`https://www.facebook.com/videos/MyPage/${REEL_ID}/`), REEL_ID);

  // 1) 目标 Reel + 预加载推荐 Reel 共存：只取目标 Reel
  const mixedHtml = `<html><body>${reelJsonBlock({ videoId: OTHER_REEL_ID, likes: 9999, comments: 888, shares: 777 })}${reelJsonBlock({ videoId: REEL_ID, likes: 42, comments: 8, shares: 3 })}</body></html>`;
  const mixed = extractPartialMetrics(mixedHtml, REEL_LINK);
  assert.equal(mixed.matchedId, true);
  assert.equal(mixed.conflictingId, false);
  assert.deepEqual([mixed.likes, mixed.comments, mixed.shares], [42, 8, 3]);

  // 2) 目标 Reel 部分字段 + 推荐 Reel 完整三项：绝不被推荐 Reel 抢占
  const partialTargetHtml = `<html><body>${reelJsonBlock({ videoId: OTHER_REEL_ID, likes: 9999, comments: 888, shares: 777 })}<script type="application/json">${JSON.stringify({ video_id: REEL_ID, reaction_count: { count: 45 } })}</script></body></html>`;
  const partialTarget = extractPartialMetrics(partialTargetHtml, REEL_LINK);
  assert.equal(partialTarget.matchedId, true);
  assert.deepEqual([partialTarget.likes, partialTarget.comments, partialTarget.shares], [45, null, null]);

  // 3) 页面仅有推荐 Reel（冲突 video.id）：拒绝写入
  const recOnlyHtml = `<html><body>${reelJsonBlock({ videoId: OTHER_REEL_ID, likes: 9999, comments: 888, shares: 777 })}</body></html>`;
  const recOnly = extractPartialMetrics(recOnlyHtml, REEL_LINK);
  assert.equal(recOnly.conflictingId, true);
  assert.deepEqual([recOnly.likes, recOnly.comments, recOnly.shares], [null, null, null]);

  // 4) 单 Reel 无 video.id 且含嵌套 unified_reactors：保持 unambiguous=true
  const singleAnonHtml = `<html><body>${reelJsonBlock({ withVideoId: false, likes: 37, comments: 5, shares: 0 })}</body></html>`;
  const singleAnon = extractPartialMetrics(singleAnonHtml, REEL_LINK);
  assert.equal(singleAnon.matchedId, false);
  assert.equal(singleAnon.conflictingId, false);
  assert.equal(singleAnon.unambiguous, true);
  assert.deepEqual([singleAnon.likes, singleAnon.comments, singleAnon.shares], [37, 5, 0]);
});

test('V8.1.88: Facebook Reels 页面 articleCount=0 时自动走安全 HTML 解析回退，成功写入并算出改帖增量', async t => {
  const html = `<html><body>${reelJsonBlock({ videoId: OTHER_REEL_ID, likes: 5000, comments: 400, shares: 300 })}${reelJsonBlock({ videoId: REEL_ID, likes: 42, comments: 8, shares: 3 })}</body></html>`;
  const fake = driver({ html, scan: { articles: [], hasFeed: false, canonical: '' } });
  const edit = {
    id: 'pedit_1',
    recordId: 'rec_reel_1',
    status: 'succeeded',
    executedAt: '2026-12-31T17:11:10.000Z',
    beforeMetrics: { likes: 37, comments: 5, shares: 0, capturedAt: '2026-12-31T17:11:00.000Z' },
  };
  const store = storeFor({ records: [newReelRecord('rec_reel_1')], postEdits: [edit] });
  const { service } = await setup(t, { fake, store });

  const task = await service.waitForTask(service.collect('acct', ['rec_reel_1']).taskId);
  assert.equal(task.status, 'succeeded', JSON.stringify(task.results));
  assert.ok(fake.stats().articleScanCalls <= 2, `Reels 三项齐全后应在第 2 次扫描即结束等待，实际扫描 ${fake.stats().articleScanCalls} 次`);

  const row = store.read().records[0];
  assert.deepEqual([row.likes, row.comments, row.shares], [42, 8, 3]);
  assert.equal(row.collectStatus, 'succeeded');

  const delta = computeEditMetricsDelta(edit, row);
  assert.deepEqual(delta.delta, { likes: 5, comments: 3, shares: 3, views: null });
  assert.equal(delta.needsRecollect, false);

  // 单条独立测试同样走 Reels 回退且不写库（独立浏览器会话）
  const storeSingle = storeFor({ records: [newReelRecord('rec_reel_single')] });
  const fakeSingle = driver({ html, scan: { articles: [], hasFeed: false, canonical: '' } });
  const { service: serviceSingle } = await setup(t, { fake: fakeSingle, store: storeSingle });
  const single = await serviceSingle.collectSingle('acct', REEL_LINK);
  assert.equal(single.status, 'ok', JSON.stringify(single));
  assert.deepEqual([single.likes, single.comments, single.shares], [42, 8, 3]);
  assert.match(single.matchMethod, /^reel-page-html:/);
  assert.deepEqual([storeSingle.read().records[0].likes, storeSingle.read().records[0].comments, storeSingle.read().records[0].shares], [37, 5, 0], '单条测试不得写库');
});

test('V8.1.88 安全护栏: Reels 页面只含推荐 Reel 或重定向到其他 Reel 时仍拒绝写入并保留旧数据', async t => {
  // 场景 A：URL 正确但 HTML 只有推荐 Reel 的数字
  const fakeWrongJson = driver({
    html: `<html><body>${reelJsonBlock({ videoId: OTHER_REEL_ID, likes: 9999, comments: 888, shares: 777 })}</body></html>`,
    scan: { articles: [], hasFeed: false, canonical: '' },
  });
  const storeA = storeFor({ records: [newReelRecord('rec_reel_a')] });
  const { service: serviceA } = await setup(t, { fake: fakeWrongJson, store: storeA });
  const taskA = await serviceA.waitForTask(serviceA.collect('acct', ['rec_reel_a']).taskId);
  assert.equal(taskA.status, 'failed');
  assert.deepEqual([storeA.read().records[0].likes, storeA.read().records[0].comments, storeA.read().records[0].shares], [37, 5, 0]);

  // 场景 B：浏览器被重定向到另一个 Reel URL，即使 HTML 里有目标 ID 也不得通过
  const fakeRedirect = driver({
    html: `<html><body>${reelJsonBlock({ videoId: REEL_ID, likes: 99, comments: 10, shares: 5 })}</body></html>`,
    scan: { articles: [], hasFeed: false, canonical: '' },
    redirectTo: OTHER_REEL_LINK,
  });
  const storeB = storeFor({ records: [newReelRecord('rec_reel_b')] });
  const { service: serviceB } = await setup(t, { fake: fakeRedirect, store: storeB });
  const taskB = await serviceB.waitForTask(serviceB.collect('acct', ['rec_reel_b']).taskId);
  assert.equal(taskB.status, 'failed');
  assert.deepEqual([storeB.read().records[0].likes, storeB.read().records[0].comments, storeB.read().records[0].shares], [37, 5, 0]);
});
