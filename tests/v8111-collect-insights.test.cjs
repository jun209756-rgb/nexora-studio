'use strict';
// V8.1.11 Lane B (P2-5/P2-6): data-collection page (Insights.jsx) checks.
// The renderer cannot be clicked here (no display), so these are static
// source checks plus the shared sort comparators the page relies on.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {compareRecords} = require('../src/renderer/sort.mjs');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Insights.jsx'), 'utf8');

test('V8.1.11 insights: no "点赞 / 反应" label remains; the calibre is stated as all-reactions total', () => {
  assert.equal(SRC.includes('点赞 / 反应'), false, 'every likes label must read 点赞');
  assert.ok(SRC.includes('点赞 = 全部表情反应合计'), 'the page must state the likes calibre');
  assert.ok(SRC.includes('不是单独的 Like 数量'), 'the page must not present the total as a single Like count');
});

test('V8.1.11 insights: thumbnail size switch offers small 80 / medium 120 / large 160, default medium, choice remembered', () => {
  assert.ok(SRC.includes('small:80,medium:120,large:160'), 'three sizes must be 80/120/160');
  assert.ok(SRC.includes("localStorage.getItem('muse-publish-thumb-size')"), 'choice must be read back');
  assert.ok(SRC.includes("localStorage.setItem('muse-publish-thumb-size',thumbSize)"), 'choice must be saved');
  assert.ok(SRC.includes('缩略图尺寸'), 'a size switch control must be shown');
});

test('V8.1.11 insights: list keeps every required field as its own column', () => {
  for (const header of ['帖文', '发布专页', '发布位置', '发布时间', '点赞', '评论', '分享', '最近采集时间', '采集状态', '查看真实帖文', '操作']) {
    assert.ok(SRC.includes(`'${header}'`), `missing table header: ${header}`);
  }
  assert.ok(SRC.includes('Avatar entity={state.pages.find'), 'page avatar must be shown');
  assert.ok(SRC.includes('重新采集本条'), 'per-row re-collect must stay');
});

test('V8.1.11 insights: clicking a thumbnail opens the full original image / video via the real post', () => {
  assert.ok(SRC.includes('点击查看完整原始图片'), 'thumbnail must offer the full image');
  assert.ok(SRC.includes('打开实际帖子（查看原图 / 播放视频）'), 'detail must link the real post for full image / video');
});

test('V8.1.12 insights: single-post test uses the account browser, needs an account, shows module/status/time/trio', () => {
  assert.ok(SRC.includes("perform('collect:test-single'"), 'test button must call collect:test-single');
  assert.ok(SRC.includes("accountId:collector"), 'test must pass the selected account');
  assert.ok(!SRC.includes("perform('collect:env-check'"), 'env-check IPC is deleted');
  assert.ok(!SRC.includes('检测 Python 环境'), 'Python env detection button is deleted');
  assert.ok(!SRC.includes('Python 进程退出状态'), 'Python exit status must not be shown');
  for (const field of ['采集模块', 'HTTP 状态码', '最终页面', '重定向', '匹配方式', '实际采集耗时', '失败原因']) {
    assert.ok(SRC.includes(field), `test result panel must show: ${field}`);
  }
  assert.ok(SRC.includes('用上方①选择的采集账号的浏览器读取'), 'test must say it uses the account browser');
});

test('V8.1.12 insights: batch collect is account-browser only and the account is required', () => {
  assert.ok(SRC.includes('账号浏览器采集'), 'console must say account-browser collect');
  assert.ok(SRC.includes('请选择采集账号'), 'no-account option must prompt to pick an account');
  assert.ok(!SRC.includes('后台匿名'), 'no background-anonymous copy may remain');
  assert.ok(!SRC.includes('BACKGROUND FIRST'), 'no background-first eyebrow may remain');
  assert.ok(!SRC.includes('backgroundCollect'), 'Insights must not read backgroundCollect');
  assert.ok(SRC.includes("notify('请先选择用于采集的 Facebook 账号。'"), 'starting without an account must prompt');
  assert.ok(SRC.includes('浏览器已关闭时会自动重新打开并登录'), 'console must say a closed browser reopens');
});

test('V8.1.11 insights: batch collect and single-row collect are still wired', () => {
  assert.ok(SRC.includes("run('collect:start'"), 'batch collect must stay');
  assert.ok(SRC.includes('start([r.id])'), 'single-row collect must stay');
});

test('V8.1.11 insights: sorting supports likes, comments, shares, publish time and capture time (missing last)', () => {
  const a = {likes: 10, comments: 5, shares: 1, published: '2026-11-20T00:00:00Z', captured: '2026-11-28T00:00:00Z'};
  const b = {likes: 100, comments: 50, shares: 9, published: '2026-11-25T00:00:00Z', captured: '2026-11-29T00:00:00Z'};
  const unknown = {likes: null, comments: null, shares: null, published: '', captured: ''};
  for (const key of ['likes-desc', 'likes-asc', 'comments-desc', 'comments-asc', 'shares-desc', 'shares-asc', 'published-desc', 'published-asc', 'captured-desc', 'captured-asc']) {
    assert.notEqual(compareRecords(a, b, key), 0, `${key} must order a and b`);
    assert.equal(compareRecords(unknown, a, key), 1, `${key}: unknown must sort last`);
    assert.equal(compareRecords(a, unknown, key), -1, `${key}: unknown must sort last`);
  }
});
