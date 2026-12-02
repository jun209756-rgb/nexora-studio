'use strict';
// V8.1.11 C1 路: P1-2 批量清理口径。只用纯函数与 fake store,
// 不登录、不发帖、不删数据库与发布历史。
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState, classifyJobCleanup, isPreSubmitFailure} = require('../src/main/domain.cjs');

function fullState() {
  const s = defaultState();
  s.pages = [{id: '111', name: '专页 A', url: 'https://www.facebook.com/PageA'}];
  s.groups = [{id: '777', name: '小组'}];
  s.accounts = [{id: 'acct', name: 'Carroll', status: 'verified'}];
  s.posts = [{id: 'p1', foreign: 'Amin p1', zh: '阿门'}, {id: 'p2', foreign: 'Amin p2', zh: '阿门'}];
  s.pools = [{page: '111', group: '777', enabled: true}];
  s.bindings = [{page: '111', account: 'acct'}];
  return s;
}
function domainFor(s) { return createDomain({read: () => s, update: (_label, fn) => fn(s)}); }
const job = (id, status, extra = {}) => ({id, post: 'p1', page: '111', target: '777', account: 'acct', mode: 'automatic', status, time: '2026-12-01T10:00:00.000Z', caption: 'Amin', ...extra});
const record = (id, extra = {}) => ({id, post: 'p1', page: '111', target: '777', account: 'acct', link: 'https://www.facebook.com/groups/777/posts/9000000000000101', published: '2026-11-28T10:00:00.000Z', history: [], ...extra});

// ---------- 口径: 提交前失败 ----------

test('P1-2: 提交前失败只认 failed 且从未提交 (与 A 路提交状态机对齐)', () => {
  assert.equal(isPreSubmitFailure(job('a', 'failed')), true);
  assert.equal(isPreSubmitFailure(job('b', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'})), false);
  assert.equal(isPreSubmitFailure(job('c', 'needs_review')), false);
  assert.equal(isPreSubmitFailure(job('d', 'queued')), false);
});

// ---------- 口径: classifyJobCleanup ----------

test('P1-2: 待核查无提交记录时不可删行 (任务行本身就是防重发标记)', () => {
  const v = classifyJobCleanup(job('a', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), []);
  assert.equal(v.action, 'skip');
  assert.match(v.reason, /回填/);
});

test('P1-2: 待核查已有发布记录时可删行 (记录接管防重发标记)', () => {
  const recs = [record('r1')];
  assert.equal(classifyJobCleanup(job('a', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), recs).action, 'delete');
  assert.equal(classifyJobCleanup(job('b', 'awaiting_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), recs).action, 'delete');
});

test('P1-2: 未提交过的待核查可直接删行 (从未进入提交阶段, 无重发风险)', () => {
  assert.equal(classifyJobCleanup(job('a', 'needs_review'), []).action, 'delete');
});

test('P1-2: 已提交的失败只能按待核查清理, 不能进提交前失败口径', () => {
  const v = classifyJobCleanup(job('a', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), []);
  assert.equal(v.action, 'skip');
  const withRecord = classifyJobCleanup(job('a', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), [record('r1')]);
  assert.equal(withRecord.action, 'delete');
});

test('P1-2: 已发布只可归档、执行中/重新核查中不可清理', () => {
  assert.equal(classifyJobCleanup(job('a', 'posted'), []).action, 'archive');
  assert.equal(classifyJobCleanup(job('b', 'running'), []).action, 'skip');
  assert.equal(classifyJobCleanup(job('c', 'rechecking'), []).action, 'skip');
});

test('P1-2: 待启动/已暂停/草稿/排队/等待间隔/已取消未提交时可删行', () => {
  for (const status of ['draft', 'queued', 'armed', 'waiting_interval', 'paused', 'canceled']) {
    assert.equal(classifyJobCleanup(job('x', status), []).action, 'delete', status);
  }
});

// ---------- domain.cleanupJobsByStatus ----------

test('P1-2: 一键清理全部待核查只删有记录的行, 记录/素材/专页小组绝不动', () => {
  const s = fullState();
  s.jobs = [
    job('j1', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}),
    job('j2', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z', post: 'p2'}),
    job('j3', 'needs_review'),
  ];
  s.records = [record('r1', {post: 'p2'})]; // 只有 j2 的位置有记录
  const before = {posts: s.posts.length, pages: s.pages.length, groups: s.groups.length, records: s.records.length, links: s.records.map(r => r.link)};
  const r = domainFor(s).cleanupJobsByStatus({statuses: ['needs_review']});
  assert.deepEqual(r.deletedIds.sort(), ['j2', 'j3'], '有记录的已提交待核查 + 从未提交的待核查可删行');
  assert.equal(r.deleted, 2);
  assert.equal(r.skipped.length, 1);
  assert.ok(r.skipped.some(x => x.id === 'j1' && /回填/.test(x.reason)), '无记录的已提交任务须跳过并说明原因');
  assert.deepEqual(s.jobs.map(j => j.id).sort(), ['j1']);
  assert.equal(s.posts.length, before.posts, '帖文库原始素材不动');
  assert.equal(s.pages.length, before.pages, '专页不动');
  assert.equal(s.groups.length, before.groups, '小组不动');
  assert.equal(s.records.length, before.records, '发布记录不动');
  assert.deepEqual(s.records.map(x => x.link), before.links, '真实帖文链接不动');
});

test('P1-2: 清理待核查后同一位置仍不可重排 (记录挡住重发)', () => {
  const s = fullState();
  s.jobs = [job('j2', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z', post: 'p2'})];
  s.records = [record('r1', {post: 'p2'})];
  domainFor(s).cleanupJobsByStatus({statuses: ['needs_review']});
  assert.equal(s.jobs.length, 0);
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p2', page: '111', target: '777', accounts: ['acct']}], startAt: '2026-12-01T10:00:00Z', mode: 'automatic'}), /已发布或已排帖/);
});

test('P1-2: 无记录的已提交任务清理后仍占位 (任务行未删, 不会重发)', () => {
  const s = fullState();
  s.jobs = [job('j1', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'})];
  const r = domainFor(s).cleanupJobsByStatus({statuses: ['needs_review']});
  assert.equal(r.deleted, 0);
  assert.equal(s.jobs.length, 1);
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct']}], startAt: '2026-12-01T10:00:00Z', mode: 'automatic'}), /已发布或已排帖/);
});

test('P1-2: 一键清理提交前失败只删未提交的 failed, 已提交的跳过', () => {
  const s = fullState();
  s.jobs = [job('j1', 'failed'), job('j2', 'failed', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}), job('j3', 'failed', {post: 'p2'})];
  const r = domainFor(s).cleanupJobsByStatus({statuses: ['failed']});
  assert.deepEqual(r.deletedIds.sort(), ['j1', 'j3']);
  assert.deepEqual(s.jobs.map(j => j.id), ['j2']);
});

test('P1-2: 一键清理待启动/已暂停按状态删行, 已发布/执行中永不删除', () => {
  const s = fullState();
  s.jobs = [job('j1', 'queued'), job('j2', 'draft'), job('j3', 'paused'), job('j4', 'posted'), job('j5', 'running')];
  const r = domainFor(s).cleanupJobsByStatus({statuses: ['queued', 'draft', 'paused', 'posted', 'running']});
  assert.deepEqual(r.deletedIds.sort(), ['j1', 'j2', 'j3']);
  assert.deepEqual(s.jobs.map(j => j.id).sort(), ['j4', 'j5']);
  assert.ok(r.skipped.some(x => x.id === 'j4'), '已发布须跳过 (仅可归档)');
  assert.ok(r.skipped.some(x => x.id === 'j5'), '执行中须跳过');
});

test('P1-2: 清理选中的非运行任务只按 id 删行, 未选中的不动', () => {
  const s = fullState();
  s.jobs = [job('j1', 'queued'), job('j2', 'paused'), job('j3', 'queued'), job('j4', 'running')];
  const r = domainFor(s).cleanupJobsByStatus({ids: ['j1', 'j2', 'j4']});
  assert.deepEqual(r.deletedIds.sort(), ['j1', 'j2']);
  assert.deepEqual(s.jobs.map(j => j.id).sort(), ['j3', 'j4']);
});

test('P1-2: 清理选中的待核查: 有记录的删、无记录的跳过并上报原因', () => {
  const s = fullState();
  s.jobs = [
    job('j1', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z'}),
    job('j2', 'needs_review', {submissionAttemptedAt: '2026-11-29T00:00:00.000Z', post: 'p2'}),
  ];
  s.records = [record('r1', {post: 'p2'})];
  const r = domainFor(s).cleanupJobsByStatus({ids: ['j1', 'j2']});
  assert.deepEqual(r.deletedIds, ['j2']);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].id, 'j1');
});
