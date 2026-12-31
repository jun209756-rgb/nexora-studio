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
const { clearAccountBrowserCache, ACCOUNT_BROWSER_CACHE_SUBPATHS } = require('../src/main/cache-manager.cjs');
const { createSheetAutomation, planFleet, pickAutoAccount } = require('../src/main/sheet-automation.cjs');

const FILES = Array.from({ length: 7 }, (_, i) => ({
  id: 'FILEID' + String(i + 1).padStart(10, '0'),
  name: `clip-${i + 1}.mp4`,
  mime: 'video/mp4',
  size: 1000 + i,
  url: `https://drive.google.com/file/d/FILEID${String(i + 1).padStart(10, '0')}/view`,
}));

test('V8.1.79 planFleet: split round-robins videos once; same repeats the first K for every page; staggers starts', () => {
  const targets = [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }, { key: 'c', name: 'C' }];
  const start = Date.parse('2026-12-28T10:00:00Z');
  const split = planFleet({ files: FILES, targets, perPage: 0, mode: 'split', startMs: start, staggerMinutes: 5 });
  assert.equal(split.total, 7);
  assert.deepEqual(split.plan.map(p => p.files.length), [3, 2, 2]);
  assert.equal(split.plan[1].startMs - split.plan[0].startMs, 5 * 60000);
  const all = split.plan.flatMap(p => p.files.map(f => f.id));
  assert.equal(new Set(all).size, 7); // 每个视频只发一次

  const capped = planFleet({ files: FILES, targets, perPage: 2, mode: 'split', startMs: start });
  assert.equal(capped.total, 6);
  assert.ok(capped.plan.every(p => p.files.length === 2));

  const short = planFleet({ files: FILES.slice(0, 4), targets, perPage: 3, mode: 'split', startMs: start });
  assert.ok(short.warnings.some(w => w.includes('视频不足')));

  const same = planFleet({ files: FILES, targets, perPage: 2, mode: 'same', startMs: start });
  assert.equal(same.total, 6);
  assert.deepEqual(same.plan.map(p => p.files.map(f => f.name)), [['clip-1.mp4', 'clip-2.mp4'], ['clip-1.mp4', 'clip-2.mp4'], ['clip-1.mp4', 'clip-2.mp4']]);

  assert.ok(planFleet({ files: [], targets, mode: 'split' }).warnings[0].includes('没有可用的视频'));
  assert.ok(planFleet({ files: FILES, targets: [], mode: 'split' }).warnings[0].includes('至少选择一个专页'));
});

test('V8.1.79 google.listFolderFiles reads a shared Drive folder (videos only, natural-sorted) and rejects bad links', async () => {
  const calls = [];
  const fakeVault = {
    getKeys: () => ({ googleOAuthToken: JSON.stringify({ access_token: 'tok_test_123456', expiry_date: Date.now() + 3600000 }) }),
    remember: () => {},
  };
  const google = new GoogleService(fakeVault, {
    jsonRequest: async url => {
      calls.push(url);
      return { files: [
        { id: 'IDCLIP10XXXXXXXX', name: 'clip-10.mp4', mimeType: 'video/mp4', size: '30' },
        { id: 'IDCLIP02XXXXXXXX', name: 'clip-2.mp4', mimeType: 'video/mp4', size: '20' },
      ] };
    },
  });
  const res = await google.listFolderFiles('https://drive.google.com/drive/folders/FOLDERID_1234567890?usp=sharing');
  assert.equal(res.folderId, 'FOLDERID_1234567890');
  assert.deepEqual(res.files.map(f => f.name), ['clip-2.mp4', 'clip-10.mp4']);
  assert.equal(res.files[0].url, 'https://drive.google.com/file/d/IDCLIP02XXXXXXXX/view');
  const q = decodeURIComponent(calls[0]);
  assert.ok(q.includes("'FOLDERID_1234567890' in parents"));
  assert.ok(q.includes("mimeType contains 'video/'"));
  await assert.rejects(() => google.listFolderFiles('https://evil.example.com/drive/folders/FOLDERID_1234567890'), /drive\.google\.com/);
  await assert.rejects(() => google.listFolderFiles('https://drive.google.com/drive/my-drive'), /无法识别文件夹/);
});

test('V8.1.79 clearAccountBrowserCache removes only cache folders and keeps login, cookies and extensions', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8167-cache-'));
  try {
    const profileDir = path.join(tmp, 'profiles', 'account-' + 'a'.repeat(32));
    const mk = (rel, content = 'x'.repeat(100)) => { const p = path.join(profileDir, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
    mk('Default/Cache/data_0');
    mk('Default/Code Cache/js/index');
    mk('Default/GPUCache/data_1');
    mk('Default/Service Worker/CacheStorage/x/y');
    mk('GrShaderCache/z');
    mk('Default/Network/Cookies', 'COOKIE-DB');
    mk('Default/Local Storage/leveldb/000003.log', 'LS');
    mk('Default/Extensions/abcdef/1.0/manifest.json', '{}');
    mk('Default/Preferences', '{}');
    const res = clearAccountBrowserCache({ dataDir: tmp, accountId: 'acc1', profilePathFn: () => profileDir });
    assert.ok(res.removed.includes('Default/Cache'));
    assert.ok(res.removed.includes('Default/Service Worker/CacheStorage'));
    assert.ok(res.freedBytes >= 500);
    assert.equal(fs.existsSync(path.join(profileDir, 'Default', 'Cache')), false);
    assert.equal(fs.existsSync(path.join(profileDir, 'GrShaderCache')), false);
    assert.equal(fs.readFileSync(path.join(profileDir, 'Default', 'Network', 'Cookies'), 'utf8'), 'COOKIE-DB');
    assert.ok(fs.existsSync(path.join(profileDir, 'Default', 'Local Storage', 'leveldb', '000003.log')));
    assert.ok(fs.existsSync(path.join(profileDir, 'Default', 'Extensions', 'abcdef', '1.0', 'manifest.json')));
    assert.ok(fs.existsSync(path.join(profileDir, 'Default', 'Preferences')));
    assert.ok(!ACCOUNT_BROWSER_CACHE_SUBPATHS.some(p => /Cookies|Local Storage|Extensions|Preferences|IndexedDB/i.test(p)));
    assert.throws(() => clearAccountBrowserCache({ dataDir: tmp, accountId: 'acc1', profilePathFn: () => path.join(os.tmpdir(), 'outside-dir') }), /不在数据目录内/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V8.1.79 browser source: extensions enabled, stray-tab sweep, 20-minute verification wait, new IPC and settings wired', () => {
  const browser = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(browser.includes("'--disable-extensions'"));
  assert.ok(/ignoreDefaultArgs:\s*\[[^\]]*'--disable-extensions'/s.test(browser));
  assert.ok(browser.includes('autoCloseSweepStrayTabs'));
  assert.ok(browser.includes('maxHumanPolls = 1600'));
  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  for (const ch of ['sheet-auto:quick-create', 'sheet-auto:fleet-preview', 'sheet-auto:fleet-launch', 'accounts:clear-browser-cache']) assert.ok(preload.includes(`'${ch}'`), ch);
  const main = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  for (const ch of ['sheet-auto:quick-create', 'sheet-auto:fleet-preview', 'sheet-auto:fleet-launch', 'accounts:clear-browser-cache']) assert.ok(main.includes(`case '${ch}'`), ch);
  const domain = fs.readFileSync(path.join(ROOT, 'src/main/domain.cjs'), 'utf8');
  assert.ok(domain.includes("'autoCloseSweepStrayTabs'"));
  const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/PageFactory.jsx'), 'utf8');
  assert.ok(ui.includes("'sheet-auto:quick-create'") && ui.includes('批量建专页'));
});

test('V8.1.79 end-to-end: quick-create many pages -> fleet from a Drive folder (incl. pages still being created) -> auto bind -> jobs scheduled; same-mode repeats allowed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8167-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);
  let automation;
  try {
    const acc1 = domain.saveEntity('accounts', { name: 'Mom One', email: 'one@example.com', fbid: '100000010001' });
    const acc2 = domain.saveEntity('accounts', { name: 'Mom Two', email: 'two@example.com', fbid: '100000020002' });
    store.update('verify', s => { for (const a of s.accounts) a.status = 'verified'; });
    // 已有一个现成专页并已绑定 Mom One
    domain.saveEntity('pages', { id: '61500000000001', name: 'Existing Page', url: 'https://www.facebook.com/profile.php?id=61500000000001' });
    domain.setBindings('61500000000001', [acc1.id]);

    const launched = [];
    const fakeBrowser = {
      listTasks: () => [],
      createFacebookPage: (accountId, spec) => { const taskId = 'task_' + (launched.length + 1); launched.push({ taskId, accountId, spec }); return { taskId }; },
    };
    const folderCalls = [];
    const fakeGoogle = {
      listFolderFiles: async url => { folderCalls.push(url); return { folderId: 'FOLDER', files: FILES.map(f => ({ ...f })) }; },
      sheetCSVWithMeta: async () => { throw new Error('not used'); },
      writeSheetColumns: async () => ({ ok: true }),
    };
    const nowMs = Date.parse('2026-12-28T09:00:00.000Z');
    automation = createSheetAutomation({
      store, domain, google: fakeGoogle, media: { ensurePost: async () => { throw new Error('fleet must not pre-download'); } },
      browser: fakeBrowser, scheduler: { tick: async () => {} }, rankHealthyAccountsForPage,
      clock: () => nowMs, autoTick: false,
    });
    automation.saveSettings({ pageCreateDailyLimitPerAccount: 2, pageCreateIntervalMinutes: 30 });

    // ① 一步批量建专页：4 个名字 + 1 个与现有专页同名（应跳过）
    const qc = automation.quickCreatePages({ names: 'Alpha Hub\nBeta Hub\nGamma Hub\nDelta Hub\nExisting Page\nalpha hub', batchTag: 'Dec Test' });
    assert.equal(qc.added, 4);
    assert.equal(qc.skipped.length, 2);
    assert.deepEqual(qc.perAccount.map(p => p.count).sort(), [2, 2]); // 平均分给两个母号
    assert.equal(qc.estimateDays, 1);
    // 派发：每个母号同一时间只开一个建页任务（派发走 setImmediate）
    await new Promise(r => setImmediate(r));
    assert.equal(launched.length, 2);
    assert.notEqual(launched[0].accountId, launched[1].accountId);
    const jobs0 = store.read().sheetAutomation.pageCreateJobs;
    assert.ok(jobs0.every(j => j.sheetUrl === '' && j.batchTag === 'Dec Test' && j.source === 'quick'));

    // ② 批量铺帖：现有专页 + 还在建的专页 Alpha Hub / Beta Hub，split 轮流分配
    const targets = [{ pageId: '61500000000001' }, { pendingName: 'Alpha Hub' }, { pendingName: 'Beta Hub' }];
    const prev = await automation.previewFleet({ folderUrl: 'https://drive.google.com/drive/folders/FOLDER_1234567890', targets, perPage: 0, mode: 'split', staggerMinutes: 4, startDelayMinutes: 5 });
    assert.equal(prev.total, 7);
    assert.equal(prev.pages.length, 3);
    assert.equal(prev.pages[0].pending, false);
    assert.equal(prev.pages[1].pending, true);
    assert.equal(prev.pages[0].accountName, 'Mom One');
    assert.equal(store.read().sheetAutomation.autoPostItems.length, 0); // 预览不写任何数据

    const launch = await automation.launchFleet({ folderUrl: 'https://drive.google.com/drive/folders/FOLDER_1234567890', targets, perPage: 0, mode: 'split', staggerMinutes: 4, startDelayMinutes: 5, caption: 'Hello', publishMode: 'reels', fbAiLabel: true, label: 'Fleet A' });
    assert.equal(launch.created, 7);
    // 重复提交同一批会被拦截
    await assert.rejects(() => automation.launchFleet({ folderUrl: 'https://drive.google.com/drive/folders/FOLDER_1234567890', targets, mode: 'split' }), /都已经排过帖/);

    await automation.tick();
    let st = store.read();
    const items = st.sheetAutomation.autoPostItems;
    assert.equal(items.length, 7);
    const existingItems = items.filter(i => i.pageId === '61500000000001');
    assert.ok(existingItems.length >= 2);
    assert.ok(existingItems.every(i => i.status === 'scheduled' && i.jobId && i.accountId === acc1.id));
    const waiting = items.filter(i => i.pageId === '' );
    assert.ok(waiting.length >= 4 && waiting.every(i => i.status === 'waiting_page'));
    assert.ok(items.every(i => i.sheetUrl === '' && i.fleetId === launch.fleetId));
    assert.equal(automation.getStatus().counts.pendingWritebacks, 0); // 没有表格就不会有“待回填”

    // Alpha Hub 建好 -> 自动入库 + 绑定母号 -> 等待中的铺帖立刻接着排
    const alphaJob = st.sheetAutomation.pageCreateJobs.find(j => j.name === 'Alpha Hub');
    const alphaLaunch = launched.find(l => l.spec.createJobId === alphaJob.id);
    await automation.onBrowserTaskDone({
      id: alphaLaunch.taskId, type: 'create-page', accountId: alphaJob.accountId, createJobId: alphaJob.id, status: 'succeeded',
      pageCreateResult: { ok: true, pageId: '61577700000011', actingId: '61577700000011', pageUrl: 'https://www.facebook.com/profile.php?id=61577700000011', fbName: 'Alpha Hub' },
    });
    st = store.read();
    const alphaPage = st.pages.find(p => p.id === '61577700000011');
    assert.ok(alphaPage);
    assert.equal(alphaPage.batchTag, 'Dec Test');
    assert.ok(st.bindings.some(b => b.page === '61577700000011' && b.account === alphaJob.accountId));
    const alphaItems = st.sheetAutomation.autoPostItems.filter(i => i.targetPageQuery === 'Alpha Hub');
    assert.ok(alphaItems.length >= 2 && alphaItems.every(i => i.status === 'scheduled' && i.pageId === '61577700000011'));
    // 同一专页多条视频被自动排开（不是同一时刻）
    const alphaJobRows = alphaItems.map(i => st.jobs.find(j => j.id === i.jobId));
    assert.equal(new Set(alphaJobRows.map(j => j.time)).size, alphaJobRows.length);
    assert.ok(alphaJobRows.every(j => j.publishMode === 'reels' && j.fbAiLabel === true && j.target === '@page'));

    // same 模式：同样的前 2 个视频发给两个专页（允许重复发布，用于对比效果）
    const sameLaunch = await automation.launchFleet({ folderUrl: 'https://drive.google.com/drive/folders/FOLDER_1234567890', targets: [{ pageId: '61500000000001' }, { pageId: '61577700000011' }], perPage: 2, mode: 'same', staggerMinutes: 2, skipUsed: false });
    assert.equal(sameLaunch.created, 0 + 4 - sameLaunch.duplicates);
    await automation.tick();
    st = store.read();
    const sameItems = st.sheetAutomation.autoPostItems.filter(i => i.fleetId === sameLaunch.fleetId);
    assert.ok(sameItems.every(i => i.allowRepeat === true));
    assert.ok(sameItems.every(i => ['scheduled', 'failed'].includes(i.status)));
    const okSame = sameItems.filter(i => i.status === 'scheduled');
    assert.ok(okSame.length >= 1);

    // pickAutoAccount 平均分配 + 跳过暂停账号
    const full = store.read();
    const auto = { ...full.sheetAutomation, pausedAccounts: { [acc1.id]: { reason: 'x' } } };
    assert.equal(pickAutoAccount(full, auto).id, acc2.id);
  } finally {
    automation?.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
