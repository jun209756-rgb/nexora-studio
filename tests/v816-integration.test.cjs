'use strict';
// V8.1.6 集成测试：三路并行开发后的接线点。
// 覆盖：jobs:preview-times 的后端展开（planPageTimes 旧签名 + 已有排帖
// 避让）、jobs:run-now 的 intervalMinutes 直通调度器、内容检查数量
// 可配置（clamp + checkPreflightContent 的 maxArticles 参数）。
const test = require('node:test');
const assert = require('node:assert/strict');
const {planPageTimes} = require('../src/main/domain.cjs');
const {clampPreflightContentCheckCount, checkPreflightContent, shouldKeepScrolling, DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT} = require('../src/main/browser-preflight.cjs');
const {planStartNowTimes} = require('../src/main/scheduler.cjs');

test('preview-times：同一专页 5 条按间隔展开，撞已有排帖自动顺延', () => {
  const existing = new Map([['pageA', new Set([Date.parse('2026-11-29T08:15:00.000Z')])]]);
  const out = planPageTimes({pages: ['pageA', 'pageA', 'pageA', 'pageA', 'pageA'], startAt: '2026-11-29T08:00:00.000Z', intervalMinutes: 15, existingTimesByPage: existing});
  assert.equal(out.length, 5);
  assert.equal(out[0].time, '2026-11-29T08:00:00.000Z');
  assert.equal(out[1].autoDelayed, true); // 08:15 已被占用，顺延到 08:30
  assert.equal(out[1].time, '2026-11-29T08:30:00.000Z');
  assert.equal(out[4].time, '2026-11-29T09:15:00.000Z');
});

test('preview-times：不同专页各自从开始时间起算', () => {
  const out = planPageTimes({pages: ['pageA', 'pageB', 'pageA'], startAt: '2026-11-29T08:00:00.000Z', intervalMinutes: 15, existingTimesByPage: new Map()});
  assert.deepEqual(out.map(o => o.time), ['2026-11-29T08:00:00.000Z', '2026-11-29T08:00:00.000Z', '2026-11-29T08:15:00.000Z']);
});

test('run-now 间隔直通：planStartNowTimes 用传入的间隔而非默认值', () => {
  const jobs = [
    {id: 'j1', page: 'pageA', target: '@page', time: '2026-11-29T08:00:00.000Z'},
    {id: 'j2', page: 'pageA', target: 'g1', time: '2026-11-29T08:00:00.000Z'},
    {id: 'j3', page: 'pageB', target: '@page', time: '2026-11-29T08:00:00.000Z'},
  ];
  const nowMs = Date.parse('2026-11-29T08:00:00.000Z');
  const out = planStartNowTimes(jobs, nowMs, 30);
  const byId = new Map(out.map(o => [o.jobId, o.timeMs]));
  assert.equal(byId.get('j1'), nowMs);
  assert.equal(byId.get('j2'), nowMs + 30 * 60000);
  assert.equal(byId.get('j3'), nowMs); // 不同专页不受影响
});

test('内容检查数量可配置：clamp 边界', () => {
  assert.equal(DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT, 3);
  assert.equal(clampPreflightContentCheckCount(undefined), 3);
  assert.equal(clampPreflightContentCheckCount(0), 1);
  assert.equal(clampPreflightContentCheckCount(21), 20);
  assert.equal(clampPreflightContentCheckCount('abc'), 3);
  assert.equal(clampPreflightContentCheckCount(5), 5);
});

test('内容检查数量可配置：checkPreflightContent 只看前 maxArticles 条', () => {
  // 第 4 条是同作者同正文的重复帖：maxArticles=3 时看不到它，通过；
  // maxArticles=5 时看到它，判重复失败。
  const page = {id: '106030242480926', actingId: '100092016173950', url: 'https://www.facebook.com/Saintvasilije02'};
  const article = (authorLink, body) => ({authorLinks: [authorLink], body, postLinks: [], links: [], images: []});
  const other = 'https://www.facebook.com/profile.php?id=61590000000001';
  const mine = 'https://www.facebook.com/profile.php?id=100092016173950';
  const scan = {articles: [article(other, 'unrelated one'), article(other, 'unrelated two'), article(other, 'unrelated three'), article(mine, 'blessing text')], hasFeed: true, pendingApproval: false};
  const ok3 = checkPreflightContent({scan, job: {}, page, caption: 'blessing text', maxArticles: 3});
  assert.equal(ok3.ok, true);
  assert.equal(ok3.detail.reviewedArticles, 3);
  const ok5 = checkPreflightContent({scan, job: {}, page, caption: 'blessing text', maxArticles: 5});
  assert.equal(ok5.ok, false);
  assert.match(ok5.error, /重复/);
});

test('内容检查数量可配置：基线滚动按配置数量停', () => {
  assert.equal(shouldKeepScrolling({articleCount: 2, scrollsDone: 3, elapsedMs: 100, maxArticles: 5}), true);
  assert.equal(shouldKeepScrolling({articleCount: 5, scrollsDone: 3, elapsedMs: 100, maxArticles: 5}), false);
  assert.equal(shouldKeepScrolling({articleCount: 1, scrollsDone: 3, elapsedMs: 100, maxArticles: 1}), false);
});
