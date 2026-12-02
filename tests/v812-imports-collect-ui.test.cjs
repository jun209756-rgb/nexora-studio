'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const {parseImport} = require('../src/main/imports.cjs');
const {prepareEntity, createDomain} = require('../src/main/domain.cjs');
const {extractPartialMetrics, validatePostUrl, inCollectRange, postIdFromUrl, guessType} = require('../src/main/background-collect.cjs');

// --- V8.1.2: the user's group sheet header is 谷歌头像链接 (4th column).
// It used to be silently dropped; now it maps to the group's avatar.
test('V8.1.2 import: group sheet with 谷歌头像链接 maps the avatar', () => {
  const csv = '小组ID,小组名称,小组链接,谷歌头像链接\n900000000000103,Демо Страница Тест,https://www.facebook.com/groups/900000000000103,https://lh3.googleusercontent.com/d/ABC123\n';
  const {rows, errors} = parseImport('groups', csv);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, '900000000000103');
  assert.equal(rows[0].avatar, 'https://lh3.googleusercontent.com/d/ABC123');
});

// --- V8.1.2: accounts can be imported with a group label and a Google avatar link.
test('V8.1.2 import: accounts with 分组 and 头像链接 map group + avatarUrl', () => {
  const csv = '账号名称,登录邮箱或手机号,Facebook账号ID,分组,头像链接\nCarroll,demo.account@example.invalid,61500000000101,主号,https://lh3.googleusercontent.com/d/XYZ789\n';
  const {rows, errors} = parseImport('accounts', csv);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].group, '主号');
  assert.equal(rows[0].avatarUrl, 'https://lh3.googleusercontent.com/d/XYZ789');
});

// --- V8.1.2: the posts template header now reads 中文引导语（参考，不发布）
// and still maps to zh (normalized() strips the parenthetical).
test('V8.1.2 import: posts template header with （参考，不发布） still maps zh', () => {
  const csv = '引导语,中文引导语（参考，不发布）,引导语编号\nNemoj zatvarati ovaj video,不要关掉这个视频,XQ-01\n';
  const {rows, errors} = parseImport('posts', csv);
  assert.deepEqual(errors, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].foreign, 'Nemoj zatvarati ovaj video');
  assert.equal(rows[0].zh, '不要关掉这个视频');
});

// --- V8.1.2: account group + avatarUrl survive prepareEntity; bad URLs are rejected.
test('V8.1.2 domain: prepareEntity accounts accepts group + avatarUrl, rejects bad URLs', () => {
  const row = prepareEntity('accounts', {name: 'Carroll', email: 'demo.account@example.invalid', fbid: '61500000000101', group: '主号', avatarUrl: 'https://lh3.googleusercontent.com/d/XYZ789'});
  assert.equal(row.group, '主号');
  assert.equal(row.avatarUrl, 'https://lh3.googleusercontent.com/d/XYZ789');
  assert.throws(() => prepareEntity('accounts', {name: 'Bad', avatarUrl: 'not-a-url'}));
  const long = prepareEntity('accounts', {name: 'A', group: 'x'.repeat(100)});
  assert.equal(long.group.length, 40);
});

// --- V8.1.2: posts are stamped with importedAt on first save and keep it on edit.
test('V8.1.2 domain: posts get importedAt on create and keep it on edit', () => {
  const created = prepareEntity('posts', {foreign: 'Amin', zh: '阿门'});
  assert.ok(created.importedAt, 'new post should be stamped');
  assert.ok(Number.isFinite(Date.parse(created.importedAt)));
  const edited = prepareEntity('posts', {foreign: 'Amin 2'}, created);
  assert.equal(edited.importedAt, created.importedAt);
  const legacy = prepareEntity('posts', {foreign: 'Old'}, {id: 'post_old', foreign: 'Old'});
  assert.equal(legacy.importedAt, undefined);
});

// --- V8.1.2: one-click library cleanup deletes only posts with no job and no record.
test('V8.1.2 domain: cleanupPosts deletes only unreferenced posts', () => {
  const state = {
    posts: [{id: 'p1', foreign: 'used by job'}, {id: 'p2', foreign: 'used by record'}, {id: 'p3', foreign: 'free'}, {id: 'p4', foreign: 'free too'}],
    jobs: [{id: 'j1', post: 'p1'}],
    records: [{id: 'r1', post: 'p2'}],
  };
  const store = {update: (_label, fn) => fn(state)};
  const domain = createDomain(store);
  const result = domain.cleanupPosts();
  assert.equal(result.deleted, 2);
  assert.deepEqual(result.deletedIds.sort(), ['p3', 'p4']);
  assert.equal(result.kept, 2);
  assert.deepEqual(state.posts.map(p => p.id).sort(), ['p1', 'p2']);
});

// --- V8.1.12 B 路：匿名读取已删除。background-collect 只剩页面内解析
// （extractPartialMetrics）：解析已登录浏览器里已加载页面的 HTML，
// 补 DOM 漏掉的数字。以下用同一份 canned Facebook HTML（application/json
// + comet UFI renderer）验证解析规则本身，绝不发网络请求。
const POST_URL = 'https://www.facebook.com/groups/900000000000103/posts/9000000000000101/';
const POST_ID = '9000000000000101';
function fbHtml({likes = 950, comments = 560, shares = 128, withId = true, time = 1795514400} = {}) {
  const body = {
    ...(withId ? {storyFBID: POST_ID, creation_story: {creation_time: time, id: POST_ID}} : {}),
    comet_ufi_summary_and_actions_renderer: {feedback: {
      reaction_count: {count: likes},
      comment_rendering_instance: {comments: {total_count: comments}},
      share_count: {count: shares},
    }},
  };
  return `<html><head><title>Post</title></head><body><script type="application/json">${JSON.stringify(body)}</script></body></html>`;
}
test('V8.1.12 in-page parse: canned post page returns all three counts + matched id', () => {
  const result = extractPartialMetrics(fbHtml(), POST_URL);
  assert.equal(result.likes, 950);
  assert.equal(result.comments, 560);
  assert.equal(result.shares, 128);
  assert.equal(result.matchedId, true);
  assert.equal(result.source, 'comet_ufi_json');
  assert.equal(postIdFromUrl(POST_URL), POST_ID);
  assert.equal(guessType(POST_URL), 'GROUP');
});

test('V8.1.12 in-page parse: login-wall HTML yields no numbers instead of fake data', () => {
  const html = '<html><head><title>Log into Facebook</title></head><body><form id="login_form"></form></body></html>';
  const result = extractPartialMetrics(html, POST_URL);
  assert.deepEqual([result.likes, result.comments, result.shares], [null, null, null]);
});

test('V8.1.12 in-page parse: two conflicting complete candidates with no id match yield nothing (never guess)', () => {
  const feedUrl = 'https://www.facebook.com/groups/900000000000103/';
  const html = '<html><body>'
    + `<script type="application/json">${JSON.stringify({comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 10}, comment_rendering_instance: {comments: {total_count: 20}}, share_count: {count: 30}}}})}</script>`
    + `<script type="application/json">${JSON.stringify({comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 11}, comment_rendering_instance: {comments: {total_count: 21}}, share_count: {count: 31}}}})}</script>`
    + '</body></html>';
  const result = extractPartialMetrics(html, feedUrl);
  assert.deepEqual([result.likes, result.comments, result.shares], [null, null, null]);
});

test('V8.1.12 in-page parse: incomplete metrics return only the present number, never zeros', () => {
  const body = {storyFBID: POST_ID, comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 5}}}};
  const html = `<html><body><script type="application/json">${JSON.stringify(body)}</script></body></html>`;
  const result = extractPartialMetrics(html, POST_URL);
  assert.equal(result.likes, 5);
  assert.equal(result.comments, null);
  assert.equal(result.shares, null);
});

test('V8.1.12 collect: validatePostUrl still guards test-single links', () => {
  assert.equal(validatePostUrl(POST_URL).ok, true);
  assert.equal(validatePostUrl('https://example.invalid/x').ok, false);
  assert.equal(validatePostUrl('http://www.facebook.com/111/posts/888/').ok, false);
  assert.equal(validatePostUrl('').ok, false);
});

// --- V8.1.2: collection range selector (today / 7 / 15 days / all).
test('V8.1.2 inCollectRange: today is the calendar day in the workspace timezone', () => {
  // 2026-11-28 20:00 UTC = 22:00 in Europe/Athens.
  const now = Date.UTC(2026, 10, 28, 20, 0, 0);
  assert.equal(inCollectRange('2026-11-28T21:30:00+02:00', 'today', 'Europe/Athens', now), true);
  assert.equal(inCollectRange('2026-11-28T18:00:00Z', 'today', 'Europe/Athens', now), true);
  assert.equal(inCollectRange('2026-11-27T23:30:00+02:00', 'today', 'Europe/Athens', now), false);
  assert.equal(inCollectRange('2026-11-27T23:30:00+02:00', '7', 'Europe/Athens', now), true);
  assert.equal(inCollectRange('2026-11-14T12:00:00Z', '15', 'Europe/Athens', now), true);
  assert.equal(inCollectRange('2026-11-13T12:00:00Z', '15', 'Europe/Athens', now), false);
  assert.equal(inCollectRange('2026-11-13T12:00:00Z', '7', 'Europe/Athens', now), false);
  assert.equal(inCollectRange('', '7', 'Europe/Athens', now), false);
  assert.equal(inCollectRange('', 'all', 'Europe/Athens', now), true);
  assert.equal(inCollectRange('2020-01-01T00:00:00Z', 'all', 'Europe/Athens', now), true);
});
