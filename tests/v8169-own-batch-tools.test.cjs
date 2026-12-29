'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, rankHealthyAccountsForPage } = require('../src/main/domain.cjs');
const { planOwnPostsBatch } = require('../src/main/batch-post.cjs');
const { listProfileExtensions, syncExtensions } = require('../src/main/extension-sync.cjs');
const { measureAccountBrowserCache, clearAccountBrowserCache } = require('../src/main/cache-manager.cjs');
const { createSheetAutomation } = require('../src/main/sheet-automation.cjs');
const { createFacebookPageInBrowser } = require('../src/main/browser-page-create.cjs');

function synth() {
  const accounts = [{ id: 'acc0', name: 'Acc 0', status: 'verified' }, { id: 'acc1', name: 'Acc 1', status: 'verified' }];
  const pages = [
    { id: '61500000000001', name: '正统之光' },
    { id: '61500000000002', name: '来自我们的厨房' },
    { id: '61500000000003', name: '无绑定专页' },
  ];
  const groups = [
    { id: 'g1', name: '祈祷小组 A', memberCount: 90000 },
    { id: 'g2', name: '祈祷小组 B', memberCount: 12000 },
    { id: 'g3', name: '别人的小组', memberCount: 500 },
  ];
  const mkPost = (i, group, extra = {}) => ({ id: 'p' + i, foreign: 'caption ' + i, drive: 'DRIVEID' + String(i).padStart(8, '0'), publishMode: 'reels', group, importedAt: new Date(2026, 11, 1, 0, i).toISOString(), ...extra });
  const posts = [
    ...[0, 1, 2, 3, 4, 5].map(i => mkPost(i, 'RS-正统之光')),
    ...[10, 11, 12].map(i => mkPost(i, 'RS-来自我们的厨房')),
  ];
  return {
    accounts, pages, groups, posts, media: [], jobs: [], records: [],
    bindings: [{ page: pages[0].id, account: 'acc0' }, { page: pages[0].id, account: 'acc1' }, { page: pages[1].id, account: 'acc1' }],
    pools: [
      { page: pages[0].id, group: 'g1', enabled: true }, { page: pages[0].id, group: 'g2', enabled: true },
      { page: pages[1].id, group: 'g3', enabled: true },
    ],
    settings: { timezone: 'Europe/Athens', defaultPageIntervalMinutes: 15, maxBrowsers: 3 },
  };
}

test('V8.1.72 own-posts batch: each page only uses its own group, only fresh posts, per-page positions (main + chosen groups)', () => {
  const st = synth();
  // p0 已发过，p1 已排过 -> 都不应再被选中
  st.records.push({ post: 'p0', page: st.pages[0].id, target: '@page', link: 'https://www.facebook.com/reel/1' });
  st.jobs.push({ id: 'j1', post: 'p1', page: st.pages[0].id, target: 'g1', status: 'armed' });
  const plan = planOwnPostsBatch(st, {
    items: [
      { pageId: st.pages[0].id, group: 'RS-正统之光', positions: ['@page', 'g1', 'g2'], perPosition: 1 },
      { pageId: st.pages[1].id, group: 'RS-来自我们的厨房', positions: ['@page', 'g3'], perPosition: 1 },
      { pageId: st.pages[2].id, group: 'RS-正统之光', positions: ['@page'] },
    ],
    startAtMs: Date.parse('2026-12-28T08:00:00Z'), random: false,
  });
  const postsById = new Map(st.posts.map(p => [p.id, p]));
  assert.equal(plan.entries.length, 5);
  // 页0：主页 + g1 + g2，各 1 条，用的是 p2 p3 p4（p0 已发、p1 已排）
  const p0e = plan.entries.filter(e => e.page === st.pages[0].id);
  assert.deepEqual(p0e.map(e => e.target).sort(), ['@page', 'g1', 'g2']);
  assert.deepEqual(p0e.map(e => e.post).sort(), ['p2', 'p3', 'p4']);
  for (const e of plan.entries) assert.equal(postsById.get(e.post).group, e.page === st.pages[0].id ? 'RS-正统之光' : 'RS-来自我们的厨房');
  // 页1：g3 在它的池子里
  assert.deepEqual(plan.entries.filter(e => e.page === st.pages[1].id).map(e => e.target).sort(), ['@page', 'g3']);
  // 页2 没绑定账号 -> 跳过并说明原因
  assert.ok(plan.skippedPages.some(s => s.id === st.pages[2].id && s.reason.includes('绑定账号')));
  // 帖子永不重复
  assert.equal(new Set(plan.entries.map(e => e.post)).size, plan.entries.length);
  // 行预览里带“发到哪里”
  const row0 = plan.rows.find(r => r.pageId === st.pages[0].id);
  assert.ok(row0.posts.some(p => p.targetName === '专页主页') && row0.posts.some(p => p.targetName === '祈祷小组 A'));
  // 同专页的任务按页间隔错开
  const t = p0e.map(e => Date.parse(e.time)).sort((a, b) => a - b);
  assert.ok(t[1] - t[0] >= 15 * 60000 && t[2] - t[1] >= 15 * 60000);
});

test('V8.1.72 own-posts batch: groups outside the page pool are ignored with a warning; short posts warn; empty group skips the page', () => {
  const st = synth();
  const plan = planOwnPostsBatch(st, {
    items: [{ pageId: st.pages[1].id, group: 'RS-来自我们的厨房', positions: ['@page', 'g1', 'g3'], perPosition: 2 }],
    startAtMs: Date.now(),
  });
  assert.ok(plan.warnings.some(w => w.includes('不在它的小组池里')));
  assert.equal(plan.entries.length, 3); // 只有 3 条未发帖子，需要 2 个位置 × 2 条 = 4
  assert.ok(plan.warnings.some(w => w.includes('只剩 3 条')));
  const empty = planOwnPostsBatch(st, { items: [{ pageId: st.pages[0].id, group: '不存在的分组', positions: ['@page'] }], startAtMs: Date.now() });
  assert.equal(empty.entries.length, 0);
  assert.ok(empty.skippedPages[0].reason.includes('没有还没发过'));
  const none = planOwnPostsBatch(st, { items: [{ pageId: st.pages[0].id, group: 'RS-正统之光', positions: [] }].map(i => ({ ...i, positions: ['g3'] })), startAtMs: Date.now() });
  assert.equal(none.entries.length, 0);
});

test('V8.1.72 own-posts jobs can be created (main page + pool groups) in one atomic call and keep their planned times', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8169-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);
  try {
    const acc = domain.saveEntity('accounts', { name: 'Mom', email: 'mom@example.com', fbid: '100000010001' });
    const [page] = domain.importEntities('pages', [{ id: '61500000000201', name: '真实专页', url: 'https://www.facebook.com/profile.php?id=61500000000201' }]);
    const groups = domain.importEntities('groups', [1, 2].map(i => ({ id: '77700000000' + i, name: '小组' + i, url: 'https://www.facebook.com/groups/77700000000' + i })));
    store.update('setup', s => {
      s.bindings.push({ page: page.id, account: acc.id, identity: page.name });
      for (const g of groups) s.pools.push({ page: page.id, group: g.id, enabled: true });
      for (const a of s.accounts) a.status = 'verified';
    });
    const posts = domain.importEntities('posts', [1, 2, 3].map(i => ({ foreign: 'caption ' + i, drive: 'VIDEOID' + String(i).padStart(9, '0'), publishMode: 'reels', group: 'RS-真实专页' })));
    const plan = planOwnPostsBatch(store.read(), { items: [{ pageId: page.id, group: 'RS-真实专页', positions: ['@page', groups[0].id, groups[1].id], perPosition: 1 }], startAtMs: Date.parse('2030-01-01T10:00:00Z') });
    assert.equal(plan.entries.length, 3);
    const jobs = domain.createJobs({ entries: plan.entries, startAt: plan.stats.startAt, mode: 'automatic', batch: { id: 'batch_own1', label: '自己的帖子', rule: plan.rule } });
    assert.equal(jobs.length, 3);
    assert.deepEqual(jobs.map(j => j.target).sort(), ['@page', groups[0].id, groups[1].id].sort());
    for (const j of jobs) assert.equal(j.time, plan.entries.find(e => e.target === j.target).time);
    // 再规划一次：这些帖子已排过，不会重复
    const again = planOwnPostsBatch(store.read(), { items: [{ pageId: page.id, group: 'RS-真实专页', positions: ['@page'] }], startAtMs: Date.now() });
    assert.equal(again.entries.length, 0);
    assert.equal(posts.length, 3);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V8.1.72 extension sync copies extensions + settings + registry to other accounts, never touches cookies/login, backs up old registry', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8169-ext-'));
  try {
    const profilePathFn = (dir, id) => path.join(dir, 'profiles', 'account-' + id);
    const write = (id, rel, content) => { const p = path.join(profilePathFn(tmp, id), ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
    const extId = 'abcdefghijklmnopabcdefghijklmnop';
    write('src', `Default/Extensions/${extId}/1.2.3_0/manifest.json`, JSON.stringify({ name: '__MSG_appName__', version: '1.2.3', default_locale: 'en' }));
    write('src', `Default/Extensions/${extId}/1.2.3_0/_locales/en/messages.json`, JSON.stringify({ appName: { message: 'Super Helper' } }));
    write('src', `Default/Local Extension Settings/${extId}/000003.log`, 'SETTINGS-FROM-SRC');
    write('src', `Default/IndexedDB/chrome-extension_${extId}_0.indexeddb.leveldb/CURRENT`, 'IDB');
    write('src', 'Default/IndexedDB/https_www.facebook.com_0.indexeddb.leveldb/CURRENT', 'SITE-SRC');
    write('src', 'Default/Secure Preferences', '{"extensions":"SRC"}');
    write('src', 'Default/Preferences', '{"p":"SRC"}');
    write('src', 'Default/Network/Cookies', 'SRC-COOKIES');
    write('t1', 'Default/Network/Cookies', 'T1-COOKIES-KEEP');
    write('t1', 'Default/Secure Preferences', '{"extensions":"OLD"}');
    write('t1', 'Default/Local Storage/leveldb/000003.log', 'T1-LS');
    write('t1', 'Default/IndexedDB/https_www.facebook.com_0.indexeddb.leveldb/CURRENT', 'SITE-T1');
    write('t2', 'Default/Network/Cookies', 'T2-COOKIES-KEEP');

    const list = listProfileExtensions(profilePathFn(tmp, 'src'));
    assert.deepEqual(list.map(x => [x.id, x.name, x.version]), [[extId, 'Super Helper', '1.2.3']]);

    const res = syncExtensions({ dataDir: tmp, sourceId: 'src', targetIds: ['t1', 't2', 'src'], profilePathFn, copySettings: true });
    assert.equal(res.okCount, 2);
    assert.equal(res.failCount, 0);
    for (const id of ['t1', 't2']) {
      const root = profilePathFn(tmp, id);
      assert.equal(listProfileExtensions(root).length, 1);
      assert.equal(fs.readFileSync(path.join(root, 'Default', 'Local Extension Settings', extId, '000003.log'), 'utf8'), 'SETTINGS-FROM-SRC');
      assert.equal(fs.readFileSync(path.join(root, 'Default', 'Secure Preferences'), 'utf8'), '{"extensions":"SRC"}');
      assert.ok(fs.existsSync(path.join(root, 'Default', 'IndexedDB', `chrome-extension_${extId}_0.indexeddb.leveldb`, 'CURRENT')));
    }
    // 登录/站点数据完全没动
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 't1'), 'Default', 'Network', 'Cookies'), 'utf8'), 'T1-COOKIES-KEEP');
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 't2'), 'Default', 'Network', 'Cookies'), 'utf8'), 'T2-COOKIES-KEEP');
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 't1'), 'Default', 'Local Storage', 'leveldb', '000003.log'), 'utf8'), 'T1-LS');
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 't1'), 'Default', 'IndexedDB', 'https_www.facebook.com_0.indexeddb.leveldb', 'CURRENT'), 'utf8'), 'SITE-T1');
    // 源账号自己没被改
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 'src'), 'Default', 'Network', 'Cookies'), 'utf8'), 'SRC-COOKIES');
    // 旧登记文件有备份
    const backups = fs.readdirSync(path.join(profilePathFn(tmp, 't1'), '.nexora-ext-backup'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(profilePathFn(tmp, 't1'), '.nexora-ext-backup', backups[0], 'Secure Preferences'), 'utf8'), '{"extensions":"OLD"}');
    // 源没有插件时给出明确提示
    assert.throws(() => syncExtensions({ dataDir: tmp, sourceId: 'empty', targetIds: ['t1'], profilePathFn }), /还没有装任何插件/);
    // 不复制设置时不碰插件数据
    const res2 = syncExtensions({ dataDir: tmp, sourceId: 'src', targetIds: ['t2'], profilePathFn, copySettings: false });
    assert.ok(!res2.results[0].copied.includes('Local Extension Settings'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V8.1.72 account cache sizes are measured and clearing several accounts frees exactly the cache', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8169-cache-'));
  try {
    const pf = (dir, id) => path.join(dir, 'profiles', 'account-' + id);
    for (const id of ['a', 'b']) {
      const root = pf(tmp, id);
      fs.mkdirSync(path.join(root, 'Default', 'Cache'), { recursive: true });
      fs.writeFileSync(path.join(root, 'Default', 'Cache', 'x'), 'x'.repeat(id === 'a' ? 3000 : 1000));
      fs.mkdirSync(path.join(root, 'Default', 'Network'), { recursive: true });
      fs.writeFileSync(path.join(root, 'Default', 'Network', 'Cookies'), 'KEEP');
    }
    assert.equal(measureAccountBrowserCache({ dataDir: tmp, accountId: 'a', profilePathFn: pf }).bytes, 3000);
    assert.equal(measureAccountBrowserCache({ dataDir: tmp, accountId: 'b', profilePathFn: pf }).bytes, 1000);
    assert.equal(clearAccountBrowserCache({ dataDir: tmp, accountId: 'a', profilePathFn: pf }).freedBytes, 3000);
    assert.equal(measureAccountBrowserCache({ dataDir: tmp, accountId: 'a', profilePathFn: pf }).bytes, 0);
    assert.equal(fs.readFileSync(path.join(pf(tmp, 'a'), 'Default', 'Network', 'Cookies'), 'utf8'), 'KEEP');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V8.1.72 page-creation: category failures auto-retry (max 2) without marking failed; manual retry resets; already-existing same-name page is adopted instead of re-created', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8169-pf-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);
  let automation;
  try {
    const acc = domain.saveEntity('accounts', { name: 'Mom', email: 'mom@example.com', fbid: '100000010001' });
    store.update('v', s => { for (const a of s.accounts) a.status = 'verified'; });
    const launched = [];
    automation = createSheetAutomation({
      store, domain, google: {}, media: {}, scheduler: { tick: async () => {} }, rankHealthyAccountsForPage,
      browser: { listTasks: () => [], createFacebookPage: (accountId, spec) => { launched.push({ accountId, spec }); return { taskId: 'task_' + launched.length }; } },
      clock: () => Date.parse('2026-12-28T10:00:00Z'), autoTick: false,
    });
    automation.quickCreatePages({ names: 'Retry Page' });
    await new Promise(r => setImmediate(r));
    assert.equal(launched.length, 1);
    const jobId = launched[0].spec.createJobId;
    const fail = { ok: false, code: 'category-not-selected', message: '类别没选上' };
    await automation.onBrowserTaskDone({ id: 'task_1', type: 'create-page', accountId: acc.id, createJobId: jobId, status: 'failed', pageCreateResult: fail });
    let job = store.read().sheetAutomation.pageCreateJobs[0];
    assert.equal(job.status, 'queued');
    assert.equal(job.attempts, 1);
    assert.ok(job.retryAfter && Date.parse(job.retryAfter) > Date.parse('2026-12-28T10:00:00Z'));
    assert.ok(job.error.includes('自动安排第 1 次重试'));
    // 3 分钟内不会立刻重跑
    automation.dispatchDuePageCreateJobs();
    assert.equal(launched.length, 1);
    await automation.onBrowserTaskDone({ id: 'task_1', type: 'create-page', accountId: acc.id, createJobId: jobId, status: 'failed', pageCreateResult: fail });
    await automation.onBrowserTaskDone({ id: 'task_1', type: 'create-page', accountId: acc.id, createJobId: jobId, status: 'failed', pageCreateResult: fail });
    job = store.read().sheetAutomation.pageCreateJobs[0];
    assert.equal(job.status, 'failed'); // 用完 2 次自动重试后才标失败
    assert.equal(job.attempts, 2);
    automation.retryItem({ kind: 'pageCreate', id: jobId });
    job = store.read().sheetAutomation.pageCreateJobs[0];
    assert.equal(job.attempts, 0);
    assert.equal(job.retryAfter, '');
    assert.equal(job.status, 'queued');
  } finally {
    automation?.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 认领已有同名专页：不再点“创建”
  let createClicked = false;
  const page = {
    url: () => 'https://www.facebook.com/pages/?category=your_pages',
    goto: async () => {},
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: { press: async () => {} },
    locator: () => ({ count: async () => 0, nth: () => ({}) }),
    evaluate: async (fn, arg) => {
      const src = fn.toString();
      if (src.includes('exact')) return { href: 'https://www.facebook.com/profile.php?id=61500000009999', text: arg.wanted };
      if (src.includes('patternSources')) { createClicked = true; return { clicked: true, text: 'x' }; }
      return null;
    },
  };
  const res = await createFacebookPageInBrowser({
    page, context: {}, account: { id: 'a', fbid: '1000' }, task: { id: 't' }, spec: { name: 'Same Name' },
    ensurePersonalIdentity: async () => ({ verified: true }), identityCookieId: async () => '1000', personalIdentityId: async () => '1000',
  });
  assert.equal(res.ok, true);
  assert.equal(res.adopted, true);
  assert.equal(res.pageId, '61500000009999');
  assert.equal(createClicked, false);
});

test('V8.1.72 wiring: new wizard, account tools, IPC and no old allocation/time questions in the main flow', () => {
  const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const bp = read('src/renderer/BatchPost.jsx');
  assert.ok(bp.includes('每个专页发自己的帖子') && bp.includes('发布位置') && bp.includes('未发帖子'));
  assert.ok(!bp.includes('一批帖子轮流分给各专页') && !bp.includes('RULE_CARDS'));
  assert.ok(bp.includes('<details className="bp-adv">'));
  const mgmt = read('src/renderer/Management.jsx');
  assert.ok(mgmt.includes('清理账号缓存') && mgmt.includes('同步浏览器插件') && mgmt.includes('AccountCacheModal'));
  const preload = read('src/main/preload.cjs');
  for (const ch of ['accounts:cache-sizes', 'extensions:overview', 'extensions:sync']) assert.ok(preload.includes(`'${ch}'`), ch);
  const main = read('src/main/main.cjs');
  for (const ch of ['accounts:cache-sizes', 'extensions:overview', 'extensions:sync']) assert.ok(main.includes(`case '${ch}'`), ch);
  assert.ok(main.includes('planOwnPostsBatch'));
  const pc = read('src/main/browser-page-create.cjs');
  assert.ok(pc.includes('READ_CATEGORY_OPTIONS') && pc.includes('page.mouse.click(opt.cx, opt.cy)'));
});
