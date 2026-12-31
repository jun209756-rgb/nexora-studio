'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { isComposerRoute, onPublishTarget, onPublishTargetOrComposer } = require('../src/main/browser-identity.cjs');
const { planOwnPostsBatch, postTypeKey, POST_TYPE_KEYS } = require('../src/main/batch-post.cjs');

test('V8.1.74 version bumped', () => {
  assert.equal(JSON.parse(read('package.json')).version, '8.1.74');
});

test('V8.1.74 Facebook /post/create composer route is accepted as the composer location (not "left the target")', () => {
  const page = { id: '106030242480926', url: 'https://www.facebook.com/Saintvasilije02' };
  const job = { target: '@page' };
  const url = 'https://www.facebook.com/post/create';
  assert.equal(onPublishTarget(url, job, page), false); // 旧逻辑会因此报“页面已离开此排帖的目标位置”
  assert.equal(isComposerRoute(url), true);
  assert.equal(onPublishTargetOrComposer(url, job, page), true);
  assert.equal(onPublishTargetOrComposer('https://www.facebook.com/composer/?x=1', job, page), true);
  // 仍然严格：别的站点 / 别的页面 / 带账号密码的伪装地址都不放行
  for (const bad of [
    'https://evil.example.com/post/create',
    'https://facebook.com.evil.example/post/create',
    'http://www.facebook.com/post/create',
    'https://user:pw@www.facebook.com/post/create',
    'https://www.facebook.com/marketplace',
    'https://www.facebook.com/some.other.page',
    'not a url',
  ]) assert.equal(onPublishTargetOrComposer(bad, job, page), false, bad);
  // 小组任务同样适用
  assert.equal(onPublishTargetOrComposer(url, { target: '966992681214176' }, page), true);
  assert.equal(onPublishTargetOrComposer('https://www.facebook.com/groups/123', { target: '966992681214176' }, page), false);
  const src = read('src/main/browser.cjs');
  assert.ok(src.includes("if(!onPublishTargetOrComposer(page.url(),jobMatch,pageEntity))throw new UserActionError('页面已离开此排帖的目标位置"));
  assert.ok(src.includes("if(!onPublishTargetOrComposer(page.url(),jobMatch,pageEntity))throw new UserActionError('提交前页面位置发生变化"));
});

function synth() {
  const accounts = [{ id: 'acc0', name: 'Mom', status: 'verified' }];
  const pages = [{ id: 'pg1', name: '专页一' }, { id: 'pg2', name: '专页二' }];
  const mk = (i, extra) => ({ id: 'p' + i, foreign: 'cap ' + i, group: 'RS-专页一', importedAt: new Date(2026, 11, 1, 0, i).toISOString(), ...extra });
  const posts = [
    mk(0, { drive: 'DRIVEID00000000', mediaMime: 'video/mp4', publishMode: 'reels', publishModeSource: 'manual' }),
    mk(1, { drive: 'DRIVEID00000001', mediaMime: 'video/mp4', publishMode: 'video', publishModeSource: 'manual' }),
    mk(2, { drive: 'DRIVEID00000002', mediaMime: 'video/mp4', publishMode: 'reels', publishModeSource: 'manual' }),
    mk(3, { foreign: 'only text' }),
  ];
  return {
    accounts, pages, groups: [], posts, media: [], jobs: [], records: [],
    bindings: [{ page: 'pg1', account: 'acc0' }, { page: 'pg2', account: 'acc0' }], pools: [],
    settings: { timezone: 'Europe/Athens', defaultPageIntervalMinutes: 15, maxBrowsers: 3 },
  };
}
const run = (postTypes, extra = {}) => planOwnPostsBatch(synth(), {
  items: [{ pageId: 'pg1', group: 'RS-专页一', positions: ['@page'], perPosition: 5 }],
  startAtMs: Date.parse('2026-12-28T08:00:00Z'), random: false, ...(postTypes ? { postTypes } : {}), ...extra,
});

test('V8.1.74 batch post type filter only draws posts of the chosen types', () => {
  assert.deepEqual(POST_TYPE_KEYS.sort(), ['bg_text', 'local_composite', 'reels', 'text', 'text_image', 'video']);
  const posts = synth().posts;
  assert.deepEqual(posts.map(postTypeKey), ['reels', 'video', 'reels', 'text']);
  assert.deepEqual(run().entries.map(e => e.post).sort(), ['p0', 'p1', 'p2', 'p3']);
  assert.deepEqual(run([]).entries.map(e => e.post).sort(), ['p0', 'p1', 'p2', 'p3']);
  assert.deepEqual(run(['reels']).entries.map(e => e.post).sort(), ['p0', 'p2']);
  assert.deepEqual(run(['video', 'text']).entries.map(e => e.post).sort(), ['p1', 'p3']);
  // 乱填的类型会被忽略（等于不限）
  assert.equal(run(['nonsense']).entries.length, 4);
  // 选了类型但没有可发的 -> 说明原因
  const none = run(['bg_text']);
  assert.equal(none.entries.length, 0);
  assert.ok(none.skippedPages[0].reason.includes('所选帖文类型'));
});

test('V8.1.74 wizard UI wiring: post-type chips + fixed time-mode layout', () => {
  const bp = read('src/renderer/BatchPost.jsx');
  for (const s of ['postTypes: typeSel', 'bp-types', '发什么类型的帖子', 'typeCounts']) assert.ok(bp.includes(s), s);
  const css = read('src/renderer/styles.css');
  assert.ok(css.includes('.bp-type{') && css.includes('.bp-timemode>input[type=radio]'));
});
