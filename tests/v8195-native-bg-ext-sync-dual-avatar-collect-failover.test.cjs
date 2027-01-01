'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { MediaService } = require('../src/main/media.cjs');
const { importLocalMediaFiles } = require('../src/main/local-import.cjs');
const { createScheduler } = require('../src/main/scheduler.cjs');
const { listProfileExtensions, syncExtensions, readSyncedLoadExtensionDirs } = require('../src/main/extension-sync.cjs');
const { createBrowserService, buildPersistentLaunchOptions, profilePath } = require('../src/main/browser.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');
const { probeExtensionPasteIdButton, applyExtensionPasteIdInComposer } = require('../src/main/browser-post-actions.cjs');

// 最小合法 1x1 PNG 字节
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020101005a7d6d160000000049454e44ae426082',
  'hex',
);

test('V8.1.95 版本号、CHANGELOG 与界面回归校验（原生背景ID多传、双头像、采集分组、单帖独立展开）', () => {
  assert.equal(pkg.version, '8.1.97');
  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## v8.1.95'), 'CHANGELOG 应包含 v8.1.95 中文更新说明');

  const publishing = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const localModalStart = publishing.indexOf('function LocalFilesImportModal');
  const localModalEnd = publishing.indexOf('export function Library', localModalStart);
  assert.ok(localModalStart > 0 && localModalEnd > localModalStart, '应能定位 LocalFilesImportModal 源码区间');
  const localModalSrc = publishing.slice(localModalStart, localModalEnd);
  assert.ok(!localModalSrc.includes('media:generate-composite'), '本地导入直发不得再对背景图 ID 执行本地拼图');
  assert.ok(localModalSrc.includes('bypassInterval:true'), '导入并立即发布必须携带 bypassInterval:true 立即弹出浏览器');
  assert.ok(localModalSrc.includes('lib-local-file-thumb'), '本地导入文件列表应展示原图缩略图');

  const management = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');
  assert.ok(management.includes('identity-dual-avatars'), '账号切换专页身份后必须同时显示账号头像与专页头像');

  const insights = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Insights.jsx'), 'utf8');
  assert.ok(insights.includes('collect-group-bar') && insights.includes('toggleCollectorGroup'), '采集面板必须支持按账号分组快选');
  assert.ok(insights.includes('globalHidden={hideAllEditHistory}') && insights.includes('globalHiddenSeq={hideAllEditSeq}'), '隐藏改帖卡片后应保留每帖下方独立展开条');

  const postEditModal = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'PostEditModal.jsx'), 'utf8');
  assert.ok(postEditModal.includes('pe-expand-one-btn') && postEditModal.includes('globalHiddenSeq'), 'RecordEditHistoryList 应支持全局隐藏后单帖独立展开');
});

test('V8.1.95 背景图 ID + 原图多传 = Facebook 原生 bg_text_image（非本地拼接）+ 立即发布跳过旧间隔直弹浏览器', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8195-bg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);
  const media = new MediaService({ store, dataDir: dir });

  const imgPath = path.join(dir, 'icon.png');
  fs.writeFileSync(imgPath, TINY_PNG);

  const imported = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    group: 'RS-测试组',
    foreign: 'Neka te Bog blagoslovi! 🙏',
    bgId: '248623902401250',
    mediaRepeatCount: 3,
    fbAiLabel: true,
    whatsappButton: true,
  });

  assert.equal(imported.count, 1);
  const post = store.read().posts.find(p => p.id === imported.ids[0]);
  assert.equal(post.publishMode, 'bg_text_image', '背景图 ID + 原图必须为 Facebook 原生 bg_text_image，而非 local_composite');
  assert.equal(post.mediaRepeatCount, 3, '选择背景图 ID 时也必须保留自定义单帖图片上传次数');
  assert.ok(post.thumbMedia, '导入后必须立即可见原图缩略图');
  assert.ok(!post.compositeMedia, '绝不能生成本地拼接图 compositeMedia');

  // 写入专页/账号/绑定，以及 1 分钟前刚完成的一条历史排帖（正常会被 15 分钟同专页间隔挡住）
  const nowMs = Date.parse('2027-01-01T10:00:00.000Z');
  store.update('seed page and recent posted job', s => {
    s.settings.schedulerEnabled = false; // 即使后台调度总开关关了，「立即发布」也应立刻派发所选任务
    s.settings.defaultPageIntervalMinutes = 15;
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.accounts.push({ id: 'acc_1', name: '主账号', fbid: '10001', status: 'verified' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1' });
    s.jobs.push({
      id: 'job_prev',
      page: '806798102507266',
      post: post.id,
      target: '@page',
      account: 'acc_1',
      accounts: ['acc_1'],
      time: new Date(nowMs - 60_000).toISOString(),
      finishedAt: new Date(nowMs - 60_000).toISOString(),
      intervalBaseAt: new Date(nowMs - 60_000).toISOString(),
      mode: 'automatic',
      status: 'posted',
      allowRepeat: true,
    });
  });

  const [job] = domain.createJobs({
    entries: [{ post: post.id, page: '806798102507266', target: '@page', accounts: ['acc_1'], allowRepeat: true }],
    startAt: new Date(nowMs).toISOString(),
    intervalMinutes: 0,
    mode: 'automatic',
    draft: false,
    colorBgPublishMethod: 'color-bg-direct',
  });
  assert.equal(job.publishMode, 'bg_text_image');
  assert.equal(job.colorBg, true);
  assert.equal(job.publishMethod, 'color-bg-direct');
  assert.equal(job.assetComposite, '');
  assert.equal(job.assetMediaRepeatCount, 3);

  const prepared = [];
  const scheduler = createScheduler({
    store,
    browser: {
      listTasks: () => [],
      prepare: (jid, opts) => { prepared.push({ jid, opts }); return { taskId: 't_now' }; },
    },
    now: () => nowMs,
    autoTick: false,
  });
  t.after(() => scheduler.close());

  scheduler.startNow([job.id], 0, { bypassInterval: true });
  await new Promise(r => setImmediate(r));
  assert.equal(prepared.length, 1, '点击「导入并立即发布」必须立刻跳过旧 15 分钟间隔与暂停总开关，立即弹出浏览器派发');
  assert.equal(prepared[0].jid, job.id);
  assert.equal(prepared[0].opts.submit, true);
});

test('V8.1.95 浏览器插件「粘贴ID」按钮探测与剪贴板点击兜底', async () => {
  const clipboardWrites = [];
  const granted = [];
  let clickedId = '';
  const fakePage = {
    evaluate: async (fn, arg) => {
      const s = String(fn);
      if (s.includes('/*PROBE_EXTENSION_PASTE_ID*/')) {
        return { found: true, text: '粘贴ID', bx: 480, by: 620 };
      }
      if (s.includes('/*CLICK_EXTENSION_PASTE_ID*/')) {
        clickedId = arg.id;
        return { clicked: true, text: '粘贴ID' };
      }
      return {};
    },
  };
  const fakeContext = {
    grantPermissions: async (perms, opts) => { granted.push({ perms, opts }); },
  };
  const probe = await probeExtensionPasteIdButton(fakePage);
  assert.equal(probe.found, true);
  assert.equal(probe.text, '粘贴ID');

  const applied = await applyExtensionPasteIdInComposer(fakePage, '248623902401250', {
    context: fakeContext,
    writeClipboard: txt => clipboardWrites.push(txt),
    sleep: async () => {},
  });
  assert.equal(applied.ok, true);
  assert.equal(clickedId, '248623902401250');
  assert.deepEqual(clipboardWrites, ['248623902401250']);
  assert.equal(granted.length, 1);
  assert.deepEqual(granted[0].perms, ['clipboard-read', 'clipboard-write']);
});

test('V8.1.95 浏览器插件识别与同步：支持开发者模式「已解压扩展程序」与非 Default 目录，启动自动 --load-extension', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8195-ext-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profilePathFn = (root, id) => path.join(root, 'profiles', `acc-${id}`);

  // 1) 在外部目录放一个模拟「选择背景图 / 粘贴ID」开发者模式解压插件
  const unpackedSrc = path.join(tmp, 'my-fb-bg-helper');
  fs.mkdirSync(unpackedSrc, { recursive: true });
  fs.writeFileSync(path.join(unpackedSrc, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Facebook 合成图粘贴ID助手',
    version: '2.1.0',
  }), 'utf8');
  fs.writeFileSync(path.join(unpackedSrc, 'content.js'), '// paste id helper', 'utf8');

  // 2) 源账号只有 Preferences 里的开发者模式登记（location: 4），Default/Extensions 目录为空（重现截图 5！）
  const extId = 'ijmlipdibfcfpcnkkkfgkjmajdilgpja';
  const srcProfile = profilePathFn(tmp, 'src');
  const srcSub = path.join(srcProfile, 'Profile 1');
  fs.mkdirSync(srcSub, { recursive: true });
  fs.writeFileSync(path.join(srcProfile, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 1' } }), 'utf8');
  fs.writeFileSync(path.join(srcSub, 'Preferences'), JSON.stringify({
    extensions: {
      ui: { developer_mode: true },
      settings: {
        [extId]: {
          location: 4,
          path: unpackedSrc,
          state: 1,
          manifest: { name: 'Facebook 合成图粘贴ID助手', version: '2.1.0' },
        },
        // Chrome 内置组件扩展不应被误算进去
        ahfgeienlihckogmohjhadlkjgocpleb: {
          location: 5,
          state: 1,
          manifest: { name: 'Chrome Web Store', version: '0.2' },
        },
      },
    },
  }), 'utf8');

  const detected = listProfileExtensions(srcProfile);
  assert.equal(detected.length, 1, '应准确识别开发者模式已解压插件并过滤内置组件');
  assert.equal(detected[0].id, extId);
  assert.equal(detected[0].name, 'Facebook 合成图粘贴ID助手');
  assert.equal(detected[0].unpacked, true);

  // 3) 同步到目标账号（目标账号已有 Cookies，不能被破坏）
  const tgtProfile = profilePathFn(tmp, 'tgt');
  fs.mkdirSync(path.join(tgtProfile, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(tgtProfile, 'Default', 'Cookies'), 'KEEP_LOGIN_COOKIES', 'utf8');

  const synced = syncExtensions({ dataDir: tmp, sourceId: 'src', targetIds: ['tgt'], profilePathFn, copySettings: true });
  assert.equal(synced.okCount, 1);
  assert.equal(synced.failCount, 0);
  assert.equal(fs.readFileSync(path.join(tgtProfile, 'Default', 'Cookies'), 'utf8'), 'KEEP_LOGIN_COOKIES', '同步插件不得破坏目标账号登录 Cookies');

  const tgtExts = listProfileExtensions(tgtProfile);
  assert.equal(tgtExts.length, 1);
  assert.equal(tgtExts[0].name, 'Facebook 合成图粘贴ID助手');

  const loadDirs = readSyncedLoadExtensionDirs(tgtProfile);
  assert.equal(loadDirs.length, 1, '同步后的已解压插件应写入自动加载清单');
  assert.ok(fs.existsSync(path.join(loadDirs[0], 'manifest.json')));

  const launchOpts = buildPersistentLaunchOptions({ wantHeadless: false, loadExtensionDirs: loadDirs });
  assert.ok(launchOpts.args.includes('--disable-features=DisableLoadExtensionCommandLineSwitch'), 'Chrome 137+ 启动时应解锁 --load-extension 参数');
  assert.ok(launchOpts.args.some(a => a.startsWith('--load-extension=') && (a.includes(extId) || a.includes('my-fb-bg-helper'))), '启动目标浏览器时应自动附加 --load-extension 参数');
});

test('V8.1.95 互动采集账号异常自动切换：账号 A 登出后无缝切换同分组健康账号 B 重试并完成全部采集', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8195-collect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  const postLink = 'https://www.facebook.com/806798102507266/posts/9988776655/';
  store.update('seed two accounts in same group and record', s => {
    s.settings.autoLoginOnTask = false;
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.posts.push({ id: 'post_c1', foreign: '采集测试帖文', zh: '' });
    s.accounts.push(
      { id: 'acc_bad', name: '掉线账号A', fbid: '10001', group: '采集组1', status: 'verified' },
      { id: 'acc_good', name: '健康账号B', fbid: '10002', group: '采集组1', status: 'verified' },
    );
    s.records.push({
      id: 'rec_c1',
      page: '806798102507266',
      post: 'post_c1',
      target: '@page',
      link: postLink,
      published: '2027-01-01T08:00:00.000Z',
      likes: null,
      comments: null,
      shares: null,
      history: [],
    });
  });

  const visitedAccounts = [];
  const oneLoc = (extras = {}) => ({ count: async () => 1, nth() { return this; }, first() { return this; }, isVisible: async () => true, ...extras });
  const emptyLoc = { count: async () => 0, nth() { return this; }, first() { return this; }, isVisible: async () => false };
  const makePage = (cUser, loggedIn) => ({
    isClosed: () => false,
    url: () => postLink,
    goto: async () => ({ status: () => 200 }),
    content: async () => '<html><body>ok</body></html>',
    locator: sel => {
      if (sel === 'body') return oneLoc({ innerText: async () => 'Facebook home' });
      if (sel === SELECTORS.authenticated && loggedIn) return oneLoc();
      return emptyLoc;
    },
    getByRole: () => emptyLoc,
    evaluate: async fn => {
      if (typeof fn === 'function' && fn.name === 'articleScan') {
        return {
          canonical: postLink,
          articles: [{ links: [postLink], labels: ['All reactions: 256', '18 comments', '9 shares'], images: [] }],
        };
      }
      return undefined;
    },
    close: async () => {},
    bringToFront: async () => {},
  });

  const makeCtx = (accountId) => {
    const isGood = accountId === 'acc_good';
    const pg = makePage(isGood ? '10002' : '', isGood);
    return {
      pages: () => [pg],
      newPage: async () => pg,
      cookies: async () => (isGood ? [{ name: 'c_user', value: '10002' }, { name: 'xs', value: 'ok' }] : []),
      addCookies: async () => {},
      setDefaultTimeout: () => {},
      on: () => {},
      close: async () => {},
    };
  };

  const browser = createBrowserService({
    store,
    vault: { getAccountSecrets: () => ({}), getKeys: () => ({}) },
    dataDir: dir,
    media: { saveRemoteThumbnail: async () => '' },
    sleep: async () => {},
    launchContext: async (_folder, _opts, accountId) => {
      visitedAccounts.push(accountId);
      return makeCtx(accountId);
    },
  });
  t.after(() => browser.close());

  const { taskId } = browser.collect('acc_bad', ['rec_c1'], { silent: true });
  const done = await browser.waitForTask(taskId);
  assert.equal(done.status, 'succeeded', `掉线后自动切到健康号应完成采集，实际：${JSON.stringify(done)}`);
  assert.deepEqual(visitedAccounts, ['acc_bad', 'acc_good'], '应先尝试账号A，登出后自动切到同组健康账号B');

  const rec = store.read().records.find(r => r.id === 'rec_c1');
  assert.equal(rec.likes, 256);
  assert.equal(rec.comments, 18);
  assert.equal(rec.shares, 9);
  assert.equal(rec.collectStatus, 'succeeded');
});
