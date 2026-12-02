'use strict';
// V8.1.4: sort comparators (numeric/date, missing values last) + logger
// redaction / warn / structured errors + avatar-warning dedup.
const test = require('node:test');
const {before} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createLogger, redactText} = require('../src/main/logger.cjs');
const {MediaService} = require('../src/main/media.cjs');

let sort;
before(async () => { sort = await import('../src/renderer/sort.mjs'); });

function loggerIn(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-logger-814-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return createLogger({directory: dir, version: '8.1.4'});
}

// --- Sorting: numbers compare numerically, never as strings -------------

test('records sort by likes numerically: 1000 above 900, unknown last both ways', () => {
  const rows = [
    {id: 'a', likes: 900, published: '2026-11-20T10:00:00.000Z'},
    {id: 'b', likes: 1000, published: '2026-11-21T10:00:00.000Z'},
    {id: 'c', likes: null, published: '2026-11-22T10:00:00.000Z'},
  ];
  // A string compare would order '900' before '1000' ('9' > '1').
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'likes-desc')).map(r => r.id), ['b', 'a', 'c']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'likes-asc')).map(r => r.id), ['a', 'b', 'c']);
  assert.deepEqual(rows.map(r => r.id), ['a', 'b', 'c'], 'sortRows must not mutate its input');
});

test('records sort by comments / shares numerically', () => {
  const rows = [
    {id: 'a', likes: 1, comments: 45, shares: 300},
    {id: 'b', likes: 1, comments: 120, shares: 25},
    {id: 'c', likes: 1, comments: null, shares: null},
  ];
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'comments-desc')).map(r => r.id), ['b', 'a', 'c']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'shares-asc')).map(r => r.id), ['b', 'a', 'c']);
});

test('records sort by total engagement; a record with no known field is unknown, not zero', () => {
  const rows = [
    {id: 'a', likes: 100, comments: 20, shares: 5},
    {id: 'b', likes: null, comments: 200, shares: null},
    {id: 'c', likes: null, comments: null, shares: null},
  ];
  assert.equal(sort.totalEngagement(rows[0]), 125);
  assert.equal(sort.totalEngagement(rows[1]), 200);
  assert.equal(sort.totalEngagement(rows[2]), null);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'total-desc')).map(r => r.id), ['b', 'a', 'c']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'total-asc')).map(r => r.id), ['a', 'b', 'c']);
});

test('records sort by publish time and by metrics-update time; missing dates last', () => {
  const rows = [
    {id: 'a', published: '2026-11-20T10:00:00.000Z', captured: '2026-11-28T09:00:00.000Z'},
    {id: 'b', published: '2026-11-25T10:00:00.000Z', captured: null},
    {id: 'c', published: null, captured: '2026-11-29T09:00:00.000Z'},
  ];
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'published-desc')).map(r => r.id), ['b', 'a', 'c']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'published-asc')).map(r => r.id), ['a', 'b', 'c']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'captured-desc')).map(r => r.id), ['c', 'a', 'b']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.compareRecords(x, y, 'captured-asc')).map(r => r.id), ['a', 'c', 'b']);
});

test('library sorts by imported date; posts without an import date go last', () => {
  const rows = [
    {id: 'p1', importedAt: '2026-11-20T10:00:00.000Z'},
    {id: 'p2', importedAt: '2026-11-28T10:00:00.000Z'},
    {id: 'p3'},
  ];
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'imported-desc')).map(r => r.id), ['p2', 'p1', 'p3']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'imported-asc')).map(r => r.id), ['p1', 'p2', 'p3']);
});

test('library sorts by published count and pending-job count', () => {
  const counts = {
    publishedCount: new Map([['p1', 3], ['p2', 1]]),
    pendingCount: new Map([['p2', 2], ['p3', 1]]),
    publishedAt: new Map([['p1', '2026-11-01T10:00:00.000Z'], ['p2', '2026-11-25T10:00:00.000Z']]),
  };
  const rows = [{id: 'p1'}, {id: 'p2'}, {id: 'p3'}];
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'publishedCount-desc', counts)).map(r => r.id), ['p1', 'p2', 'p3']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'publishedCount-asc', counts)).map(r => r.id), ['p3', 'p2', 'p1']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'pending-desc', counts)).map(r => r.id), ['p2', 'p3', 'p1']);
  assert.deepEqual(sort.sortRows(rows, (x, y) => sort.comparePosts(x, y, 'published-desc', counts)).map(r => r.id), ['p2', 'p1', 'p3']);
});

test('libraryCounts derives publish counts, pending counts and latest publish time from state', () => {
  const counts = sort.libraryCounts({
    records: [
      {post: 'p1', published: '2026-11-01T10:00:00.000Z'},
      {post: 'p1', published: '2026-11-20T10:00:00.000Z'},
      {post: 'p2', published: '2026-11-05T10:00:00.000Z'},
    ],
    jobs: [
      {post: 'p1', status: 'queued'},
      {post: 'p1', status: 'posted'},
      {post: 'p2', status: 'armed'},
    ],
  });
  assert.equal(counts.publishedCount.get('p1'), 2);
  assert.equal(counts.publishedCount.get('p2'), 1);
  assert.equal(counts.pendingCount.get('p1'), 1, 'posted jobs are not pending');
  assert.equal(counts.pendingCount.get('p2'), 1);
  assert.equal(counts.publishedAt.get('p1'), '2026-11-20T10:00:00.000Z', 'latest publish time wins');
});

test('log entries sort newest first by timestamp; invalid or missing times go last', () => {
  const rows = [
    {time: '2026-11-29T10:00:00.000Z'},
    {time: '2026-11-29T12:00:00.000Z'},
    {time: ''},
    {time: 'not-a-date'},
    {time: '2026-11-29T09:00:00.000Z'},
  ];
  assert.deepEqual(sort.sortRows(rows, (a, b) => sort.compareTimeDesc(a.time, b.time)).map(r => r.time),
    ['2026-11-29T12:00:00.000Z', '2026-11-29T10:00:00.000Z', '2026-11-29T09:00:00.000Z', '', 'not-a-date']);
});

// --- Logger: redaction ---------------------------------------------------

test('redaction masks password / token / cookie / appToken / secret / api key / Authorization, keeps normal text', () => {
  const cases = [
    'password=hunter2',
    'user password: mySecret!',
    '{"access_token":"tok-xyz-123"}',
    'appToken=tok123456',
    'cookie: abc=123; session=1',
    'Authorization: Bearer abc.def.ghi',
    'Authorization: Basic dXNlcjpwYXNz',
    'secret=topsecret',
    'api_key=key-123',
    'refresh_token=rt-999',
  ];
  for (const text of cases) {
    const cleaned = redactText(text);
    assert.ok(!/hunter2|mySecret|tok-xyz|tok123456|abc=123|abc\.def\.ghi|dXNlcjpwYXNz|topsecret|key-123|rt-999/.test(cleaned), 'secret leaked in: ' + cleaned);
    assert.match(cleaned, /已隐藏/);
  }
  assert.equal(redactText('小组尚未填写头像链接'), '小组尚未填写头像链接');
  assert.equal(redactText('头像同步：成功 55 个，失败 1 个'), '头像同步：成功 55 个，失败 1 个');
});

test('logger.clean masks secrets through the logger instance too', t => {
  const logger = loggerIn(t);
  const cleaned = logger.clean('login failed: password=abc123 token=def456');
  assert.ok(!cleaned.includes('abc123') && !cleaned.includes('def456'));
  assert.match(cleaned, /已隐藏/);
  assert.equal(logger.clean('后台采集失败，转浏览器补采'), '后台采集失败，转浏览器补采');
});

test('logger has a warn level', t => {
  const logger = loggerIn(t);
  logger.warn('头像同步汇总', '成功 55 个，未填写头像链接 1 个');
  const items = logger.recent();
  assert.equal(items.length, 1);
  assert.equal(items[0].level, 'warn');
  assert.equal(items[0].event, '头像同步汇总');
  assert.ok(items[0].time);
});

// --- Logger: identical repeats collapse to one entry ---------------------

test('the same error logged 30 times is stored once; different errors are kept', t => {
  const logger = loggerIn(t);
  for (let i = 0; i < 30; i++) logger.error('界面错误', '小组尚未填写头像链接');
  assert.equal(logger.recent().length, 1);
  assert.equal(logger.recent()[0].level, 'error');
  logger.error('界面错误', '另一个不同的错误');
  assert.equal(logger.recent().length, 2);
  logger.error('界面错误', '另一个不同的错误');
  assert.equal(logger.recent().length, 2, 'repeating the latest identical line still collapses');
  logger.error('界面错误', '小组尚未填写头像链接');
  assert.equal(logger.recent().length, 3, 'an earlier message repeated later is a new entry, not a flood');
});

// --- Logger: structured detailed errors ----------------------------------

test('logErrorDetailed carries every listed field; provided values are kept', t => {
  const logger = loggerIn(t);
  const item = logger.logErrorDetailed({
    event: '浏览器任务失败', errorId: 'error_1', taskId: 't1', jobId: 'j1', phase: 'submit',
    accountId: 'a1', pageId: '111', groupId: '777', currentUrl: 'https://www.facebook.com/groups/777',
    linkType: 'post', browserState: 'authenticated', expected: '发布成功', actual: '提交失败',
    sourceFile: 'src/main/browser.cjs', sourceLine: 123, stack: 'Error: x\n at foo',
    screenshot: '/tmp/shot.png', submitted: true, linkSaved: false, writtenToDb: true,
    message: '提交失败',
  });
  assert.equal(item.level, 'error');
  assert.equal(item.detail.version, '8.1.4');
  assert.equal(item.detail.errorId, 'error_1');
  assert.equal(item.detail.taskId, 't1');
  assert.equal(item.detail.jobId, 'j1');
  assert.equal(item.detail.phase, 'submit');
  assert.equal(item.detail.accountId, 'a1');
  assert.equal(item.detail.pageId, '111');
  assert.equal(item.detail.groupId, '777');
  assert.equal(item.detail.currentUrl, 'https://www.facebook.com/groups/777');
  assert.equal(item.detail.linkType, 'post');
  assert.equal(item.detail.browserState, 'authenticated');
  assert.equal(item.detail.expected, '发布成功');
  assert.equal(item.detail.actual, '提交失败');
  assert.equal(item.detail.sourceFile, 'src/main/browser.cjs');
  assert.equal(item.detail.sourceLine, 123);
  assert.match(item.detail.stack, /Error: x/);
  assert.equal(item.detail.screenshot, '/tmp/shot.png');
  assert.equal(item.detail.submitted, true);
  assert.equal(item.detail.linkSaved, false);
  assert.equal(item.detail.writtenToDb, true);
  assert.equal(item.detail.message, '提交失败');
  assert.match(item.message, /error_1/);
});

test('logErrorDetailed records unknown fields as null, never invents them', t => {
  const logger = loggerIn(t);
  const item = logger.logErrorDetailed({event: '测试错误', message: 'oops'});
  for (const field of ['errorId', 'taskId', 'jobId', 'phase', 'accountId', 'pageId', 'groupId', 'currentUrl', 'linkType', 'browserState', 'expected', 'actual', 'sourceFile', 'sourceLine', 'stack', 'screenshot', 'submitted', 'linkSaved', 'writtenToDb']) {
    assert.equal(item.detail[field], null, field + ' should be null when unknown');
  }
  assert.equal(item.detail.message, 'oops');
});

test('logErrorDetailed redacts secrets inside the stack', t => {
  const logger = loggerIn(t);
  const item = logger.logErrorDetailed({event: '测试错误', stack: 'Error: fail\n token=abc123\n at foo'});
  assert.ok(!item.detail.stack.includes('abc123'));
  assert.ok(!item.message.includes('abc123'));
});

// --- Avatar sync: missing group link is a warning summary, not errors ----

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKioAAAAASUVORK5CYII=', 'base64');
function makeMedia(t, groups) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-avatar-814-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let state = {pages: [], groups, accounts: [], settings: {graphVersion: 'v27.0'}, media: []};
  const store = {read: () => structuredClone(state), update: (_label, mutate) => {const next = structuredClone(state); mutate(next); state = next; return structuredClone(state);}};
  const media = new MediaService({store, dataDir: dir, google: {}, vault: {getKeys: () => ({}), redact: v => String(v ?? '')}, imageTools: {thumbnail: async () => PNG}, emit: () => {}, catalog: {items: []}});
  return {media, store};
}

test('groups without an avatar link report no_avatar (not failed) with a counted summary', async t => {
  const {media} = makeMedia(t, [
    {id: 'g1', name: '小组一'},
    {id: 'g2', name: '小组二'},
    {id: 'g3', name: '小组三'},
  ]);
  const result = await media.syncAvatars(['g1', 'g2', 'g3'], 'groups');
  assert.deepEqual(result.results.map(r => r.status), ['no_avatar', 'no_avatar', 'no_avatar']);
  assert.equal(result.results[0].message, '小组尚未填写头像链接');
  assert.deepEqual(result.summary, {total: 3, succeeded: 0, noAvatar: 3, failed: 0, byMessage: {'小组尚未填写头像链接': 3}});
});

test('avatar sync summary counts successes and missing links once each (55-success / 1-missing shape)', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(PNG, {status: 200, headers: {'content-type': 'image/png'}}));
  const {media, store} = makeMedia(t, [
    {id: 'g1', name: '小组一', avatar: 'https://scontent.fbcdn.net/pic1.jpg'},
    {id: 'g2', name: '小组二', avatar: 'https://scontent.fbcdn.net/pic2.jpg'},
    {id: 'g3', name: '小组三', avatar: 'https://scontent.fbcdn.net/pic3.jpg'},
    {id: 'g4', name: '小组四'},
  ]);
  const result = await media.syncAvatars(['g1', 'g2', 'g3', 'g4'], 'groups');
  assert.deepEqual(result.results.map(r => r.status), ['succeeded', 'succeeded', 'succeeded', 'no_avatar']);
  assert.deepEqual(result.summary, {total: 4, succeeded: 3, noAvatar: 1, failed: 0, byMessage: {'小组尚未填写头像链接': 1}});
  assert.equal(store.read().groups.find(g => g.id === 'g4').avatarError, '小组尚未填写头像链接');
});
