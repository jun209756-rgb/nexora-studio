'use strict';
const test = require('node:test'), assert = require('node:assert/strict');

// V8.1.4: the bound-account derivation used to be an inline strict `===`
// filter in the scheduling modal (`b.page === pageId`). A binding row whose
// page/account differed only by type (number vs string) or stray whitespace
// silently vanished from the list, so a page with bound accounts showed
// "这个专页还没有绑定账号" and no account checkboxes — while its group pool
// (a different table) kept working. The derivation now lives in the pure
// resolver in src/renderer/binding.mjs; these tests pin its behaviour.
async function binding() {
  return import('../src/renderer/binding.mjs');
}

const accounts = [
  {id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'},
  {id: 'acct2', name: 'Miranda', fbid: '501', status: 'verified'},
  {id: 'acct3', name: 'Bertram', fbid: '502', status: 'not_verified'},
];
const pages = [
  {id: '111', name: '正统之光'},
  {id: '222', name: '正乾之光'},
];

test('多账号绑定同一专页时全部列出，保持绑定顺序（首选在前）', async () => {
  const {resolveBoundAccounts} = await binding();
  const bindings = [
    {page: '111', account: 'acct2'},
    {page: '111', account: 'acct1'},
    {page: '111', account: 'acct3'},
    {page: '222', account: 'acct1'},
  ];
  const found = resolveBoundAccounts('111', bindings, accounts);
  assert.deepEqual(found.map(a => a.id), ['acct2', 'acct1', 'acct3']);
  assert.deepEqual(resolveBoundAccounts('222', bindings, accounts).map(a => a.id), ['acct1']);
});

test('真未绑定返回空数组', async () => {
  const {resolveBoundAccounts} = await binding();
  assert.deepEqual(resolveBoundAccounts('111', [], accounts), []);
  assert.deepEqual(resolveBoundAccounts('111', [{page: '222', account: 'acct1'}], accounts), []);
  assert.deepEqual(resolveBoundAccounts('', [{page: '111', account: 'acct1'}], accounts), []);
  assert.deepEqual(resolveBoundAccounts('111', null, accounts), []);
});

test('ID 类型不一致（数字 vs 字符串）仍能匹配', async () => {
  const {resolveBoundAccounts} = await binding();
  const bindings = [
    {page: 111, account: 'acct1'},
    {page: '111', account: 'acct2'},
    {page: ' 111 ', account: 'acct3'},
  ];
  assert.deepEqual(resolveBoundAccounts('111', bindings, accounts).map(a => a.id), ['acct1', 'acct2', 'acct3']);
  // The other direction too: a numeric page id from the caller.
  assert.deepEqual(resolveBoundAccounts(111, [{page: '111', account: 'acct1'}], accounts).map(a => a.id), ['acct1']);
});

test('悬空引用被丢弃不崩溃，重复绑定行去重', async () => {
  const {resolveBoundAccounts} = await binding();
  const bindings = [
    {page: '111', account: 'acct-gone'},
    {page: '111', account: 'acct1'},
    {page: '111', account: 'acct1'},
    {page: '111', account: ''},
    null,
  ];
  assert.deepEqual(resolveBoundAccounts('111', bindings, accounts).map(a => a.id), ['acct1']);
});

test('反向推导：账号绑定的专页', async () => {
  const {resolveBoundPages} = await binding();
  const bindings = [
    {page: '111', account: 'acct1'},
    {page: '222', account: 'acct1'},
    {page: '111', account: 'acct2'},
  ];
  assert.deepEqual(resolveBoundPages('acct1', bindings, pages).map(p => p.id), ['111', '222']);
  assert.deepEqual(resolveBoundPages('acct2', bindings, pages).map(p => p.id), ['111']);
  assert.deepEqual(resolveBoundPages('acct3', bindings, pages), []);
  // Numeric page id in the row still matches.
  assert.deepEqual(resolveBoundPages('acct1', [{page: 222, account: 'acct1'}], pages).map(p => p.id), ['222']);
});

test('当前发布身份只认已核对的 currentIdentity，不认名字', async () => {
  const {isCurrentPageIdentity} = await binding();
  const page = {id: '111', name: '正统之光'};
  assert.equal(isCurrentPageIdentity({currentIdentity: {type: 'page', id: '111', name: '正统之光'}}, page), true);
  assert.equal(isCurrentPageIdentity({currentIdentity: {type: 'page', id: '999', name: '正统之光'}}, page), false);
  assert.equal(isCurrentPageIdentity({currentIdentity: {type: 'personal', id: '500', name: 'Carroll'}}, page), false);
  assert.equal(isCurrentPageIdentity({}, page), false);
  // Acting profile id learned from i_user counts as the same Page.
  assert.equal(isCurrentPageIdentity(
    {currentIdentity: {type: 'page', id: '61500000000103', name: '正统之光'}},
    {id: '111', name: '正统之光', actingId: '61500000000103'}), true);
  assert.equal(isCurrentPageIdentity(
    {currentIdentity: {type: 'page', id: '61500000000103', name: '正统之光'}},
    {id: '111', name: '正统之光', actingId: '000'}), false);
});

test('发布位置状态：已发布 > 排帖中 > 空闲；已取消不占位', async () => {
  const {positionStatus} = await binding();
  const jobs = [
    {post: 'p1', page: '111', target: '777', status: 'queued', time: '2026-12-01T10:00:00.000Z'},
    {post: 'p1', page: '111', target: '888', status: 'needs_review', time: '2026-12-01T11:00:00.000Z'},
    {post: 'p1', page: '111', target: '999', status: 'canceled', time: '2026-12-01T12:00:00.000Z'},
    {post: 'p1', page: '111', target: '@page', status: 'armed', time: '2026-12-01T09:00:00.000Z'},
  ];
  const records = [{post: 'p1', page: '111', target: '777', link: 'https://www.facebook.com/111/posts/1'}];
  assert.equal(positionStatus('p1', '111', '777', jobs, records).kind, 'published');
  assert.equal(positionStatus('p1', '111', '777', jobs, records).record.link, 'https://www.facebook.com/111/posts/1');
  assert.equal(positionStatus('p1', '111', '888', jobs, records).kind, 'review');
  assert.equal(positionStatus('p1', '111', '999', jobs, records).kind, 'free');
  assert.equal(positionStatus('p1', '111', '@page', jobs, records).kind, 'running');
  assert.equal(positionStatus('p1', '111', '000', jobs, records).kind, 'free');
  // A posted job without a record yet still counts as published.
  assert.equal(positionStatus('p1', '111', '@page', [{post: 'p1', page: '111', target: '@page', status: 'posted', time: '2026-12-01T09:00:00.000Z'}], []).kind, 'published');
  // A failed job is shown as failed, not silently free.
  assert.equal(positionStatus('p1', '111', '555', [{post: 'p1', page: '111', target: '555', status: 'failed', time: '2026-12-01T09:00:00.000Z', error: '登录失败'}], []).kind, 'failed');
  // Numeric ids in stored rows still match.
  assert.equal(positionStatus('p1', 111, 777, [{post: 'p1', page: 111, target: 777, status: 'queued', time: '2026-12-01T10:00:00.000Z'}], []).kind, 'scheduled');
});
