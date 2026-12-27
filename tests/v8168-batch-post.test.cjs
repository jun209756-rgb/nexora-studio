'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, validateState, defaultState } = require('../src/main/domain.cjs');
const { planBatchPosts } = require('../src/main/batch-post.cjs');
const { summarizeBatch, buildReceiptRows, jobBucket } = require('../src/main/batch-summary.cjs');

function synthState({ pages = 6, accounts = 2, posts = 12, groupPerPage = false } = {}) {
  const accs = Array.from({ length: accounts }, (_, i) => ({ id: 'acc' + i, name: 'Acc ' + i, status: 'verified' }));
  const pgs = Array.from({ length: pages }, (_, i) => ({ id: String(61500000000000 + i), name: 'Page ' + i }));
  const bindings = pgs.map((p, i) => ({ page: p.id, account: accs[i % accounts].id }));
  const ps = Array.from({ length: posts }, (_, i) => ({
    id: 'post' + i, foreign: 'caption ' + i, zh: '', drive: 'DRIVEID' + String(i).padStart(8, '0'),
    publishMode: 'reels', group: groupPerPage ? 'Group ' + (i % pages) : (i % 2 ? 'B' : 'A'),
  }));
  return { posts: ps, pages: pgs, accounts: accs, bindings, jobs: [], records: [], media: [], settings: { timezone: 'Europe/Athens', defaultPageIntervalMinutes: 15, maxBrowsers: 3 } };
}

test('V8.1.68 round-robin: every post goes to exactly one page, pages never share a post, only their bound accounts are used', () => {
  const st = synthState({ pages: 6, posts: 12 });
  const plan = planBatchPosts(st, { rule: 'round-robin', perPage: 2, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.parse('2026-12-28T08:00:00Z') });
  assert.equal(plan.stats.total, 12);
  assert.equal(new Set(plan.entries.map(e => e.post)).size, 12);
  const perPage = new Map();
  for (const e of plan.entries) perPage.set(e.page, (perPage.get(e.page) || 0) + 1);
  assert.ok([...perPage.values()].every(n => n === 2));
  for (const e of plan.entries) {
    const bound = st.bindings.filter(b => b.page === e.page).map(b => b.account);
    assert.ok(bound.includes(e.account), 'primary account must be bound to the page');
    assert.ok(e.accounts.every(a => bound.includes(a)));
    assert.equal(e.target, '@page');
    assert.equal(e.allowRepeat, undefined);
  }
  // 同一专页的两条帖子至少隔一个“专页间隔”
  for (const [pid] of perPage) {
    const t = plan.entries.filter(e => e.page === pid).map(e => Date.parse(e.time)).sort((a, b) => a - b);
    assert.ok(t[1] - t[0] >= 15 * 60000);
  }
});

test('V8.1.68 by-group: each page only gets posts from the group it is mapped to (no cross-posting); unmatched pages are skipped with a reason', () => {
  const st = synthState({ pages: 4, posts: 12, groupPerPage: true });
  const mapping = { [st.pages[0].id]: 'Group 0', [st.pages[1].id]: 'Group 1', [st.pages[2].id]: 'Group 2' }; // 第 4 个专页没映射
  const plan = planBatchPosts(st, { rule: 'by-group', perPage: 2, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), mapping, startAtMs: Date.now() });
  assert.equal(plan.stats.pages, 3);
  const postsById = new Map(st.posts.map(p => [p.id, p]));
  for (const e of plan.entries) assert.equal(postsById.get(e.post).group, mapping[e.page]);
  assert.ok(plan.entries.filter(e => e.page === st.pages[0].id).length <= 2);
  const skipped = plan.skippedPages.find(s => s.id === st.pages[3].id);
  assert.ok(skipped && skipped.reason.includes('分组'));
  // 两个专页映射到同一分组：共用池子，帖子不会重复
  const plan2 = planBatchPosts(st, { rule: 'by-group', perPage: 3, pageIds: [st.pages[0].id, st.pages[1].id], postIds: st.posts.map(p => p.id), mapping: { [st.pages[0].id]: 'Group 0', [st.pages[1].id]: 'Group 0' }, startAtMs: Date.now() });
  assert.equal(new Set(plan2.entries.map(e => e.post)).size, plan2.entries.length);
});

test('V8.1.68 same-content mode repeats the posts on every page (allowRepeat) but skips pairs already published; used posts are skipped in other modes', () => {
  const st = synthState({ pages: 3, posts: 4 });
  st.records.push({ post: 'post0', page: st.pages[0].id, target: '@page', link: 'https://www.facebook.com/x/posts/1' });
  const same = planBatchPosts(st, { rule: 'same', perPage: 2, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.now() });
  assert.equal(same.entries.length, 5); // 3 页 × 2 条，扣掉 页0+post0
  assert.ok(same.entries.every(e => e.allowRepeat === true));
  assert.ok(!same.entries.some(e => e.page === st.pages[0].id && e.post === 'post0'));
  const rr = planBatchPosts(st, { rule: 'round-robin', perPage: 0, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.now() });
  assert.ok(!rr.entries.some(e => e.post === 'post0'));
  assert.equal(rr.stats.skippedUsed, 1);
});

test('V8.1.68 pages without a usable account are skipped with a clear reason; account load is balanced; heavy load warns', () => {
  const st = synthState({ pages: 3, posts: 3 });
  st.bindings = st.bindings.filter(b => b.page !== st.pages[2].id); // 页2 没绑定
  st.accounts[1].cooldown = true; // 账号1 受限 -> 页1 也没得用
  const plan = planBatchPosts(st, { rule: 'round-robin', perPage: 1, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.now() });
  assert.deepEqual(plan.rows.map(r => r.pageId), [st.pages[0].id]);
  assert.equal(plan.skippedPages.length, 2);
  assert.ok(plan.skippedPages.some(s => s.reason.includes('绑定账号')));
  assert.ok(plan.skippedPages.some(s => s.reason.includes('受限')));

  const big = synthState({ pages: 40, accounts: 1, posts: 40 });
  const bigPlan = planBatchPosts(big, { rule: 'round-robin', perPage: 1, pageIds: big.pages.map(p => p.id), postIds: big.posts.map(p => p.id), startAtMs: Date.now() });
  assert.ok(bigPlan.warnings.some(w => w.includes('偏多')));
});

test('V8.1.68 hundreds of pages: plan is fast, times are spread over a window, accounts interleaved, ETA reflects concurrency', () => {
  const st = synthState({ pages: 300, accounts: 10, posts: 300 });
  const t0 = Date.now();
  const plan = planBatchPosts(st, { rule: 'round-robin', perPage: 1, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.parse('2026-12-28T06:00:00Z'), spreadMode: 'window', windowHours: 10 });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(plan.stats.total, 300);
  assert.equal(plan.stats.pages, 300);
  const times = plan.entries.map(e => Date.parse(e.time));
  assert.ok(Math.max(...times) - Math.min(...times) <= 10 * 3600000);
  // 相邻任务尽量不同账号（交错）
  let sameAdj = 0;
  for (let i = 1; i < plan.entries.length; i++) if (plan.entries[i].account === plan.entries[i - 1].account) sameAdj++;
  assert.ok(sameAdj < 5);
  const auto = planBatchPosts(st, { rule: 'round-robin', perPage: 1, pageIds: st.pages.map(p => p.id), postIds: st.posts.map(p => p.id), startAtMs: Date.now(), perPostMinutes: 3 });
  assert.equal(auto.stats.concurrency, 3);
  assert.equal(auto.stats.etaMinutes, 300); // 300 条 × 3 分钟 / 3 个浏览器
  assert.equal(auto.stats.spacingSeconds, 60);
});

test('V8.1.68 createJobs keeps the planned per-job times, tags every job with its batch, saves batch meta; receipts show per-page status and links', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8168-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);
  try {
    const acc = domain.saveEntity('accounts', { name: 'Mom', email: 'mom@example.com', fbid: '100000010001' });
    const pages = domain.importEntities('pages', [1, 2, 3].map(i => ({ id: String(61500000000100 + i), name: 'Real Page ' + i, url: 'https://www.facebook.com/profile.php?id=' + (61500000000100 + i) })));
    store.update('bind', s => { for (const p of pages) s.bindings.push({ page: p.id, account: acc.id, identity: p.name }); for (const a of s.accounts) a.status = 'verified'; });
    const posts = domain.importEntities('posts', [1, 2, 3].map(i => ({ foreign: 'caption ' + i, drive: 'VIDEOID' + String(i).padStart(9, '0'), publishMode: 'reels', group: 'Real Page ' + i })));
    const st = store.read();
    const plan = planBatchPosts(st, { rule: 'by-group', perPage: 1, pageIds: pages.map(p => p.id), postIds: posts.map(p => p.id), mapping: Object.fromEntries(pages.map((p, i) => [p.id, 'Real Page ' + (i + 1)])), startAtMs: Date.parse('2030-01-01T10:00:00Z') });
    assert.equal(plan.entries.length, 3);
    const jobs = domain.createJobs({ entries: plan.entries, startAt: plan.stats.startAt, mode: 'automatic', batch: { id: 'batch_test1', label: '测试批次', rule: plan.rule } });
    assert.equal(jobs.length, 3);
    for (const j of jobs) {
      const e = plan.entries.find(x => x.page === j.page && x.post === j.post);
      assert.ok(e, 'job matches a planned (page, post) pair');
      assert.equal(j.time, e.time);
      assert.equal(j.batchId, 'batch_test1');
      assert.equal(j.status, 'armed');
    }
    const after = store.read();
    assert.equal(after.batches.length, 1);
    assert.equal(after.batches[0].total, 3);
    assert.equal(after.batches[0].pages, 3);
    // 每个专页拿到的就是自己分组的帖子
    for (const j of after.jobs) assert.equal(after.posts.find(p => p.id === j.post).group, after.pages.find(p => p.id === j.page).name);

    let sum = summarizeBatch(after.jobs, 'batch_test1');
    assert.equal(sum.total, 3);
    assert.equal(sum.waiting, 3);
    assert.equal(sum.done, false);

    // 发布一条并登记链接 -> 回执里出现已发布 + 链接
    const first = jobs[0];
    domain.saveRecord({ jobId: first.id, link: 'https://www.facebook.com/reel/998877665544', manual: true });
    const s2 = store.read();
    sum = summarizeBatch(s2.jobs, 'batch_test1');
    assert.equal(sum.posted, 1);
    assert.equal(sum.waiting, 2);
    const rows = buildReceiptRows(s2, 'batch_test1');
    assert.equal(rows.length, 3);
    const posted = rows.find(r => r.jobId === first.id);
    assert.equal(posted.bucket, 'posted');
    assert.ok(posted.link.includes('998877665544'));
    assert.equal(posted.pageName.startsWith('Real Page'), true);
    assert.equal(rows.filter(r => r.bucket === 'waiting').length, 2);

    // 其余全部取消/失败 -> 批次“跑完”，需处理数正确
    store.update('finish', s => { const others = s.jobs.filter(j => j.id !== first.id); others[0].status = 'failed'; others[0].error = 'boom'; others[1].status = 'needs_review'; });
    sum = summarizeBatch(store.read().jobs, 'batch_test1');
    assert.equal(sum.done, true);
    assert.equal(sum.attention, 2);
    assert.equal(jobBucket({ status: 'rechecking' }), 'running');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V8.1.68 old workspaces without a batches list load cleanly (lossless migration)', () => {
  const old = defaultState();
  delete old.batches;
  const migrated = validateState(old);
  assert.deepEqual(migrated.batches, []);
  assert.ok(defaultState().batches && Array.isArray(defaultState().batches));
});

test('V8.1.68 wiring: library batch button/banner/modal, receipt + page-factory boards, IPC, completion notification, sheet page no longer hosts fleet/quick-create', () => {
  const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const pub = read('src/renderer/Publishing.jsx');
  assert.ok(pub.includes('BatchPostModal') && pub.includes('BatchBanner') && pub.includes('批量发帖（多专页）'));
  const app = read('src/renderer/App.jsx');
  assert.ok(app.includes("['batch-report','records','批量发帖回执']") && app.includes("['page-factory','plus','批量建专页']"));
  assert.ok(app.includes('BatchReportView') && app.includes('PageFactoryView'));
  const sheet = read('src/renderer/SheetAutomation.jsx');
  assert.ok(!sheet.includes('FleetCard') && !sheet.includes('QuickCreateCard'));
  const factory = read('src/renderer/PageFactory.jsx');
  assert.ok(factory.includes("'sheet-auto:quick-create'"));
  const preload = read('src/main/preload.cjs');
  for (const ch of ['batch:preview', 'batch:launch', 'batch:retry', 'batch:stop', 'batch:export-csv', 'posts:import-folder']) assert.ok(preload.includes(`'${ch}'`), ch);
  const main = read('src/main/main.cjs');
  for (const ch of ['batch:preview', 'batch:launch', 'batch:retry', 'batch:stop', 'batch:export-csv', 'posts:import-folder']) assert.ok(main.includes(`case '${ch}'`), ch);
  assert.ok(main.includes('new Notification(') && main.includes('checkBatchCompletion'));
});
