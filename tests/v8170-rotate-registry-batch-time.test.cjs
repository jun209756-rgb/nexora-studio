'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, rankHealthyAccountsForPage } = require('../src/main/domain.cjs');
const { GoogleService } = require('../src/main/google.cjs');
const { classifyPageCreateFailureText } = require('../src/main/browser-page-create.cjs');
const { createSheetAutomation } = require('../src/main/sheet-automation.cjs');
const { planOwnPostsBatch } = require('../src/main/batch-post.cjs');

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = () => new Promise(r => setImmediate(r));

test('V8.1.73 version bumped', () => {
  assert.equal(JSON.parse(read('package.json')).version, '8.1.73');
});

test('V8.1.73 "Can\'t Create Page" toast is classified as a rate limit', () => {
  for (const t of [
    "Can't Create Page: You can't create new pages at this time.",
    "You can't create new pages at this time.",
    '无法创建公共主页，目前无法创建新的公共主页',
  ]) {
    const r = classifyPageCreateFailureText(t, 'https://www.facebook.com/pages/creation/');
    assert.equal(r?.code, 'too-many-pages', t);
    assert.equal(r?.rateLimited, true, t);
  }
});

async function setup(accountCount, settingsPatch = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8170-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);
  const accs = [];
  for (let i = 1; i <= accountCount; i++) accs.push(domain.saveEntity('accounts', { name: 'Mom ' + i, email: `mom${i}@example.com`, fbid: '10000001000' + i }));
  store.update('verify', s => { for (const a of s.accounts) a.status = 'verified'; });
  const launched = [];
  const appended = [];
  const google = {
    appendSheetRows: async (url, payload) => { appended.push({ url, payload }); return { ok: true }; },
    writeSheetColumns: async () => ({ ok: true }),
  };
  const automation = createSheetAutomation({
    store, domain, google, media: {}, scheduler: { tick: async () => {} }, rankHealthyAccountsForPage,
    browser: { listTasks: () => [], createFacebookPage: (accountId, spec) => { launched.push({ accountId, spec }); return { taskId: 'task_' + launched.length }; } },
    clock: () => Date.parse('2026-12-28T10:00:00Z'), autoTick: false,
  });
  if (Object.keys(settingsPatch).length) automation.saveSettings(settingsPatch);
  return { tmp, store, domain, accs, launched, appended, automation };
}

const limited = { ok: false, code: 'too-many-pages', rateLimited: true, message: "Can't Create Page" };

test('V8.1.73 rate-limited account is paused and the job moves to another account (never back); pool is honoured', async () => {
  const ctx = await setup(3);
  const { store, accs, launched, automation } = ctx;
  try {
    // 只在前两个账号里建；第 3 个账号不在池里，绝不能被用到
    automation.quickCreatePages({ names: 'Rotate Page', accountIds: [accs[0].id, accs[1].id] });
    await tick();
    assert.equal(launched.length, 1);
    const firstAcc = launched[0].accountId;
    const jobId = launched[0].spec.createJobId;
    await automation.onBrowserTaskDone({ id: 'task_1', type: 'create-page', accountId: firstAcc, createJobId: jobId, status: 'failed', pageCreateResult: limited });
    await tick();
    let job = store.read().sheetAutomation.pageCreateJobs[0];
    assert.notEqual(job.accountId, firstAcc);
    assert.ok([accs[0].id, accs[1].id].includes(job.accountId));
    assert.deepEqual(job.failedAccounts, [firstAcc]);
    assert.ok(store.read().sheetAutomation.pausedAccounts[firstAcc]);
    assert.equal(launched.length, 2);
    assert.equal(launched[1].accountId, job.accountId);

    // 第二个账号也被限制：没有可换的账号了 -> 暂停，不会回到第一个账号，也不会用池外的第 3 个
    await automation.onBrowserTaskDone({ id: 'task_2', type: 'create-page', accountId: job.accountId, createJobId: jobId, status: 'failed', pageCreateResult: limited });
    await tick();
    job = store.read().sheetAutomation.pageCreateJobs[0];
    assert.equal(job.status, 'paused');
    assert.ok(!launched.some(l => l.accountId === accs[2].id));
    assert.equal(launched.length, 2);
  } finally {
    automation.close(); store.close(); fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('V8.1.73 created page is registered (page + permitted account + account link) to the registry sheet', async () => {
  const registry = 'https://docs.google.com/spreadsheets/d/REGISTRY_SYNTH_01/edit#gid=0';
  const ctx = await setup(1, { registrySheetUrl: registry });
  const { store, accs, launched, appended, automation } = ctx;
  try {
    automation.quickCreatePages({ names: 'Registered Page' });
    await tick();
    const jobId = launched[0].spec.createJobId;
    await automation.onBrowserTaskDone({
      id: 'task_1', type: 'create-page', accountId: accs[0].id, createJobId: jobId, status: 'succeeded',
      pageCreateResult: { ok: true, pageId: '61577788800001', actingId: '61577788800001', pageUrl: 'https://www.facebook.com/profile.php?id=61577788800001', fbName: 'Registered Page' },
    });
    await automation.flushPendingWritebacks();
    assert.equal(appended.length, 1);
    assert.equal(appended[0].url, registry);
    const row = appended[0].payload.rows[0];
    assert.equal(row.pageName, 'Registered Page');
    assert.equal(row.pageId, '61577788800001');
    assert.equal(row.accountName, 'Mom 1');
    assert.equal(row.accountUrl, 'https://www.facebook.com/profile.php?id=100000010001');
    assert.equal(row.accountLogin, 'mom1@example.com');
    assert.equal(store.read().sheetAutomation.pageCreateJobs[0].registryStatus, 'done');
    // 再刷新不会重复登记
    await automation.flushPendingWritebacks();
    assert.equal(appended.length, 1);
  } finally {
    automation.close(); store.close(); fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('V8.1.73 setting the registry sheet later back-fills pages that were already created', async () => {
  const ctx = await setup(1);
  const { store, accs, launched, appended, automation } = ctx;
  try {
    automation.quickCreatePages({ names: 'Old Page' });
    await tick();
    await automation.onBrowserTaskDone({
      id: 'task_1', type: 'create-page', accountId: accs[0].id, createJobId: launched[0].spec.createJobId, status: 'succeeded',
      pageCreateResult: { ok: true, pageId: '61577788800002', actingId: '61577788800002', pageUrl: 'https://www.facebook.com/profile.php?id=61577788800002', fbName: 'Old Page' },
    });
    assert.notEqual(store.read().sheetAutomation.pageCreateJobs[0].registryStatus, 'done');
    automation.saveSettings({ registrySheetUrl: 'https://docs.google.com/spreadsheets/d/REGISTRY_SYNTH_02/edit#gid=0' });
    assert.equal(store.read().sheetAutomation.pageCreateJobs[0].registryStatus, 'pending');
    await automation.flushPendingWritebacks();
    assert.equal(appended.length, 1);
    assert.equal(appended[0].payload.rows[0].pageName, 'Old Page');
  } finally {
    automation.close(); store.close(); fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('V8.1.73 google.appendSheetRows maps by header, adds missing headers, appends rows, rejects published links', async () => {
  const requests = [];
  const google = new GoogleService({
    getKeys: () => ({ googleOAuthToken: JSON.stringify({ access_token: 'tok_test_123456', expiry_date: Date.now() + 3600000 }) }),
    remember: () => {},
  }, {
    jsonRequest: async (url, opts = {}) => {
      requests.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url.includes('?fields=sheets')) return { sheets: [{ properties: { sheetId: 0, title: '登记' } }] };
      if (url.includes(':append')) return { updates: { updatedRows: 2 } };
      if (url.includes('/values/')) return { values: [['专页名称', '权限账号']] };
      if (url.includes('values:batchUpdate')) return {};
      throw new Error('unexpected ' + url);
    },
  });
  const bad = await google.appendSheetRows('https://docs.google.com/spreadsheets/d/e/2PACX-x/pubhtml', { columns: [{ key: 'a', header: 'A' }], rows: [{ a: '1' }] });
  assert.equal(bad.ok, false);
  const columns = [
    { key: 'pageName', header: '专页名称' },
    { key: 'accountName', header: '权限账号（可发帖）', aliases: ['权限账号'] },
    { key: 'accountUrl', header: '账号链接' },
  ];
  const res = await google.appendSheetRows('https://docs.google.com/spreadsheets/d/SHEET_SYNTH_REG/edit#gid=0', {
    columns,
    rows: [{ pageName: 'P1', accountName: 'Mom 1', accountUrl: 'https://www.facebook.com/profile.php?id=1' }, { pageName: 'P2', accountName: 'Mom 2', accountUrl: '' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.appendedRows, 2);
  const hdr = requests.find(r => r.url.includes('values:batchUpdate'));
  assert.equal(hdr.body.data.length, 1);
  assert.equal(hdr.body.data[0].values[0][0], '账号链接'); // 第 3 列自动补建
  const app = requests.find(r => r.url.includes(':append'));
  assert.ok(app.url.includes('insertDataOption=INSERT_ROWS'));
  assert.deepEqual(app.body.values, [['P1', 'Mom 1', 'https://www.facebook.com/profile.php?id=1'], ['P2', 'Mom 2', '']]);
});

function synthState() {
  const pages = [{ id: 'pg1', name: '专页一' }];
  const accounts = [{ id: 'acc0', name: 'Mom', status: 'verified' }];
  const mk = i => ({ id: 'p' + i, foreign: 'caption ' + i, drive: 'DRIVEID' + String(i).padStart(8, '0'), publishMode: 'reels', group: 'RS-专页一', importedAt: new Date(2026, 11, 1, 0, i).toISOString() });
  return {
    accounts, pages, groups: [], posts: Array.from({ length: 30 }, (_, i) => mk(i)), media: [], jobs: [], records: [],
    bindings: [{ page: 'pg1', account: 'acc0' }], pools: [],
    settings: { timezone: 'Europe/Athens', defaultPageIntervalMinutes: 15, maxBrowsers: 3 },
  };
}
const pickOf = (seed, random) => planOwnPostsBatch(synthState(), {
  items: [{ pageId: 'pg1', group: 'RS-专页一', positions: ['@page'], perPosition: 3 }], startAtMs: Date.parse('2026-12-28T08:00:00Z'),
  ...(seed !== undefined ? { seed } : {}), ...(random === false ? { random: false } : {}),
}).entries.map(e => e.post);

test('V8.1.73 random pick: same seed is stable, different seed differs, random:false keeps import order', () => {
  assert.deepEqual(pickOf('abc'), pickOf('abc'));
  assert.notDeepEqual(pickOf('abc'), pickOf('xyz'));
  assert.deepEqual(pickOf('abc', false).sort(), ['p0', 'p1', 'p2']);
  assert.deepEqual(pickOf(undefined, false), ['p0', 'p1', 'p2']);
  assert.equal(new Set(pickOf('abc')).size, 3);
});

test('V8.1.73 UI + main wiring: select-all, stepper, specified time, random pick, registry card', () => {
  const bp = read('src/renderer/BatchPost.jsx');
  for (const s of ['DateTimePicker', 'startAtISO', 'seed', 'bp-stepper', 'toggleAllShown', '全选全部专页', '指定时间', '多久后开始', '重新随机抽取', '<details className="bp-adv">']) assert.ok(bp.includes(s), s);
  const main = read('src/main/main.cjs');
  assert.ok(main.includes('startAtISO'));
  const pf = read('src/renderer/PageFactory.jsx');
  for (const s of ['registrySheetUrl', '复制表头', '已登记']) assert.ok(pf.includes(s), s);
  const css = read('src/renderer/styles.css');
  assert.ok(css.includes('.bp-stepper'));
});
