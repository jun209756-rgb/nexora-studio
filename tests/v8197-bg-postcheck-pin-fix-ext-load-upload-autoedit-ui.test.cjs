'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const lock = require('../package-lock.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { MediaService } = require('../src/main/media.cjs');
const { importLocalMediaFiles } = require('../src/main/local-import.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { normalizePostAutoEditPolicy, evaluateAutoEditDecision } = require('../src/main/auto-edit-rules.cjs');
const { listProfileExtensions, syncExtensions, readSyncedLoadExtensionDirs } = require('../src/main/extension-sync.cjs');
const { buildPersistentLaunchOptions } = require('../src/main/browser.cjs');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000020101005a7d6d160000000049454e44ae426082',
  'hex',
);

test('V8.1.97 版本号、CHANGELOG、卡片排版防裁切、上传自动改帖 UI、宽版头像插件同步列表与置顶上下文修复校验', () => {
  assert.equal(pkg.version, '8.1.98');
  assert.equal(lock.version, '8.1.98');
  assert.equal(lock.packages[''].version, '8.1.98');

  const changelog = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes('## v8.1.97'), 'CHANGELOG 应包含 v8.1.97 更新说明');

  // 1) 帖文卡片「已发 N 次」不裁切：row wrap post-status + CSS 换行与 margin-left:auto
  const publishing = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  assert.ok(publishing.includes('className="row wrap post-status"'), '帖文卡片状态栏必须支持自动换行，防止右侧裁切「已发 N 次」');
  assert.ok(publishing.includes('lib-auto-edit-box') && publishing.includes('只追加表情') && publishing.includes('完整改帖'), '本地上传弹窗应支持独立开关、只追加表情/完整改帖双模式与次数输入');
  assert.ok(publishing.includes('aria-label="上传帖文自动改帖次数"'), '本地上传弹窗应直接提供可输入的改帖次数框');

  const styles = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.ok(styles.includes('.post-status{flex-wrap:wrap'), 'styles.css 应给 .post-status 启用换行');
  assert.ok(styles.includes('.modal.ext-sync-modal{width:1100px'), '插件同步弹窗应加宽至 1100px');

  // 2) 插件同步弹窗：大尺寸列表模式 + 头像 + 去掉重复关闭按钮
  const accountTools = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'AccountTools.jsx'), 'utf8');
  assert.ok(accountTools.includes('className="ext-sync-modal"'), 'ExtensionSyncModal 应应用大尺寸样式类');
  assert.ok(accountTools.includes('<Avatar entity={r} size={34} />'), '目标账号列表每行应显示账号头像');
  assert.ok(accountTools.includes('ext-sync-table'), '目标账号应采用列表表格模式而非小药丸');
  assert.ok(!accountTools.includes('<Button onClick={onClose}>关闭</Button>'), 'footer 不应再渲染重复的「关闭」按钮');

  // 3) 浏览器核心修复：completePublishedPost 不再传未定义的 context；GraphQL 优先原生 XHR；小组彩底信息流复核
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');
  assert.ok(browserSrc.includes('const pinContext = (typeof page?.context === \'function\''), '发布后自动置顶留言必须解析真实 pinContext，避免 ReferenceError');
  assert.ok(browserSrc.includes('new XMLHttpRequest()'), '彩底发帖 GraphQL 请求应优先走页面原生 XMLHttpRequest，方便填表插件拦截');
  assert.ok(browserSrc.includes('promotedByDisplayCheck'), '小组彩底图文详情页漏读正文但信息流复核一致时，应恢复已发布并补执行置顶留言');

  // 4) browser-selectors 详情页/彩底卡片正文兜底
  const selectorsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser-selectors.cjs'), 'utf8');
  assert.ok(selectorsSrc.includes('isDetailRoute') && selectorsSrc.includes('hasColorBgCard'), 'articleScan 应在详情页与彩底卡片缺少 data-ad-preview 时回落读取可见正文');
});

test('V8.1.97 开发者模式插件重启不消失：保留原目录保持扩展 ID 与填表配置一致、不覆盖 Secure Preferences、Chrome 137+ 解锁加载', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8197-ext-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const profilePathFn = (root, id) => path.join(root, 'profiles', `acc-${id}`);

  // 模拟用户本机安装的「FB 发帖填表工具 V3」（开发者模式已解压目录）
  const unpackedSrc = path.join(tmp, 'FB发帖填表工具V3');
  fs.mkdirSync(unpackedSrc, { recursive: true });
  fs.writeFileSync(path.join(unpackedSrc, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'FB 发帖填表工具 V3 12-02',
    version: '3.0.18',
  }), 'utf8');

  const extId = 'kogheamddgiajlnopcjodgfojpekpmin';
  const srcProfile = profilePathFn(tmp, 'src');
  const srcDefault = path.join(srcProfile, 'Default');
  fs.mkdirSync(path.join(srcDefault, 'Local Extension Settings', extId), { recursive: true });
  fs.writeFileSync(path.join(srcDefault, 'Local Extension Settings', extId, 'CURRENT'), 'SHEET_CFG_OK', 'utf8');
  fs.writeFileSync(path.join(srcDefault, 'Secure Preferences'), JSON.stringify({
    protection: { macs: { extensions: { settings: { [extId]: 'SRC_PROFILE_MAC_HASH' } } } },
    extensions: {
      ui: { developer_mode: true },
      settings: {
        [extId]: { location: 4, path: unpackedSrc, state: 1, manifest: { name: 'FB 发帖填表工具 V3 12-02', version: '3.0.18' } },
      },
    },
  }), 'utf8');
  fs.writeFileSync(path.join(srcDefault, 'Preferences'), JSON.stringify({
    extensions: {
      ui: { developer_mode: true },
      settings: {
        [extId]: { location: 4, path: unpackedSrc, state: 1, manifest: { name: 'FB 发帖填表工具 V3 12-02', version: '3.0.18' } },
      },
    },
  }), 'utf8');

  // 1) 源账号自身重启时也能自动读出 unpacked 目录并通过 --load-extension 加载（源账号自己不再丢失插件！）
  const srcLoadDirs = readSyncedLoadExtensionDirs(srcProfile);
  assert.deepEqual(srcLoadDirs, [path.resolve(unpackedSrc)], '源账号自身启动浏览器时也应自动携带已解压插件目录');

  // 2) 目标账号已有自己的 Secure Preferences（含自己的保护 MAC），同步纯开发者模式插件后不能覆盖它的 Secure Preferences
  const tgtProfile = profilePathFn(tmp, 'tgt');
  const tgtDefault = path.join(tgtProfile, 'Default');
  fs.mkdirSync(tgtDefault, { recursive: true });
  fs.writeFileSync(path.join(tgtDefault, 'Secure Preferences'), '{"targetOwnSecurePrefs":true}', 'utf8');

  const synced = syncExtensions({ dataDir: tmp, sourceId: 'src', targetIds: ['tgt'], profilePathFn, copySettings: true });
  assert.equal(synced.okCount, 1);
  assert.equal(synced.failCount, 0);
  assert.equal(
    fs.readFileSync(path.join(tgtDefault, 'Secure Preferences'), 'utf8'),
    '{"targetOwnSecurePrefs":true}',
    '纯开发者模式插件同步不得用源账号的 Secure Preferences 覆盖目标账号（避免 Chrome MAC 校验失败清空插件）',
  );
  assert.equal(
    fs.readFileSync(path.join(tgtDefault, 'Local Extension Settings', extId, 'CURRENT'), 'utf8'),
    'SHEET_CFG_OK',
    '插件的填表配置数据应同步到目标账号',
  );

  // 3) 目标账号优先从原目录 sourceDir 加载（保证 32 位扩展 ID 与源账号完全一致，填表配置直接生效！）
  const tgtLoadDirs = readSyncedLoadExtensionDirs(tgtProfile);
  assert.deepEqual(tgtLoadDirs, [path.resolve(unpackedSrc)], '同机原目录存在时应优先用原目录加载，确保扩展 ID 与复制的插件配置匹配');

  // 4) 启动参数同时携带 Chrome 137+ 解锁开关与 --load-extension
  const launchOpts = buildPersistentLaunchOptions({ wantHeadless: false, loadExtensionDirs: tgtLoadDirs });
  assert.ok(launchOpts.args.includes('--disable-features=DisableLoadExtensionCommandLineSwitch'));
  assert.ok(launchOpts.args.some(a => a === `--load-extension=${path.resolve(unpackedSrc)}`));

  // 5) 如果原目录后来被移走/删除，自动无感回落到账号内置备份目录 .nexora-synced-extensions/<extId>
  fs.rmSync(unpackedSrc, { recursive: true, force: true });
  const fallbackDirs = readSyncedLoadExtensionDirs(tgtProfile);
  assert.equal(fallbackDirs.length, 1);
  assert.ok(fallbackDirs[0].endsWith(path.join('.nexora-synced-extensions', extId)));
  assert.ok(fs.existsSync(path.join(fallbackDirs[0], 'manifest.json')));
  assert.equal(listProfileExtensions(tgtProfile).length, 1);
});

test('V8.1.97 上传/合成图独立自动改帖策略：可关闭、只追加表情（保留原正文）、完整改帖（软件随机组合）与自定义次数', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8197-autoedit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);
  const media = new MediaService({ store, dataDir: dir });

  const imgPath = path.join(dir, 'saint.png');
  fs.writeFileSync(imgPath, TINY_PNG);

  assert.equal(normalizePostAutoEditPolicy(null), null);
  assert.deepEqual(normalizePostAutoEditPolicy({ enabled: false }), { enabled: false });
  assert.deepEqual(normalizePostAutoEditPolicy({ enabled: true, mode: 'emoji_only', rounds: 7 }), { enabled: true, mode: 'emoji_only', rounds: 7 });
  assert.deepEqual(normalizePostAutoEditPolicy({ enabled: true, mode: 'full', rounds: 120 }), { enabled: true, mode: 'full', rounds: 60 });

  // 配置基础账号/专页与全局文案表（先开着全局自动改帖，用于测试「关闭改帖」确实能跳过！）
  store.update('seed page account & captionTable', s => {
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.accounts.push({ id: 'acc_1', name: '账号1', fbid: '10001', status: 'verified' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1' });
    s.autoEditConfig = {
      ...s.autoEditConfig,
      enabled: true,
      routeRounds: 6,
      routeTotalMinutes: 1440,
      captionTable: [
        { id: 'c1', text: 'Gospode pomiluj i blagoslovi dom nas.', zh: '主啊怜悯并祝福我们的家', enabled: true },
        { id: 'c2', text: 'Neka mir Boziji bude sa svima vama danas.', zh: '愿神的平安今日与你们同在', enabled: true },
      ],
    };
  });

  // 场景 A：合成图上传时「不勾选自动改帖」（enabled: false）-> 即使全局开启自动改帖，发布后也必须跳过！
  const impOff = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    foreign: 'Original synthetic post caption A.',
    bgId: '9626416297412031',
    mediaRepeatCount: 2,
    autoEditPolicy: { enabled: false },
  });
  const postOff = store.read().posts.find(p => p.id === impOff.ids[0]);
  assert.deepEqual(postOff.autoEditPolicy, { enabled: false });

  // 场景 B：合成图上传时勾选「只追加表情」× 7 次 -> 即使全局关闭自动改帖，也按 7 轮排程且只追加表情保留原正文！
  const impEmoji = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    foreign: 'Original synthetic post caption B.',
    bgId: '9626416297412031',
    mediaRepeatCount: 2,
    autoEditPolicy: { enabled: true, mode: 'emoji_only', rounds: 7 },
  });
  const postEmoji = store.read().posts.find(p => p.id === impEmoji.ids[0]);
  assert.deepEqual(postEmoji.autoEditPolicy, { enabled: true, mode: 'emoji_only', rounds: 7 });

  // 场景 C：合成图上传时勾选「完整改帖（软件随机组合）」× 4 次 -> 按 4 轮排程且使用软件随机文案+表情组合！
  const impFull = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    foreign: 'Original synthetic post caption C.',
    bgId: '9626416297412031',
    autoEditPolicy: { enabled: true, mode: 'full', rounds: 4 },
  });
  const postFull = store.read().posts.find(p => p.id === impFull.ids[0]);
  assert.deepEqual(postFull.autoEditPolicy, { enabled: true, mode: 'full', rounds: 4 });

  const nowMs = Date.parse('2027-01-01T12:00:00.000Z');
  const nowIso = new Date(nowMs).toISOString();
  store.update('seed published records', s => {
    s.records.push(
      { id: 'rec_off', page: '806798102507266', post: postOff.id, target: '@page', account: 'acc_1', link: 'https://www.facebook.com/806798102507266/posts/1001/', published: nowIso, captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: { caption: postOff.foreign, autoEditPolicy: postOff.autoEditPolicy } },
      { id: 'rec_emoji', page: '806798102507266', post: postEmoji.id, target: '@page', account: 'acc_1', link: 'https://www.facebook.com/806798102507266/posts/1002/', published: nowIso, captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: { caption: postEmoji.foreign, autoEditPolicy: postEmoji.autoEditPolicy } },
      { id: 'rec_full', page: '806798102507266', post: postFull.id, target: '@page', account: 'acc_1', link: 'https://www.facebook.com/806798102507266/posts/1003/', published: nowIso, captured: '', likes: null, comments: null, shares: null, history: [], contentSnapshot: { caption: postFull.foreign, autoEditPolicy: postFull.autoEditPolicy } },
    );
  });

  const scheduler = createPostEditScheduler({
    store,
    browser: {},
    autoTick: false,
    clock: () => nowMs,
  });
  t.after(() => scheduler.close());

  // 1) 全局开启时，明确设为不自动改帖的合成图必须跳过
  const resOff = scheduler.autoEnrollPublishedRecord('rec_off');
  assert.equal(resOff.enrolled, 0);
  assert.equal(resOff.skippedReason, 'post_auto_edit_disabled');

  // 2) 把全局自动改帖总开关关掉，但单帖开启了独立改帖 -> 依然必须按单帖设定的模式与次数自动排程！
  store.update('disable global autoEdit', s => { s.autoEditConfig.enabled = false; });

  const resEmoji = scheduler.autoEnrollPublishedRecord('rec_emoji');
  assert.equal(resEmoji.enrolled, 7, '只追加表情模式应精准排满用户输入的 7 轮');
  const emojiEdits = store.read().postEdits.filter(e => e.recordId === 'rec_emoji');
  assert.equal(emojiEdits.length, 7);
  assert.equal(emojiEdits[0].ruleSnapshot.captionStrategy, 'emoji_only');

  const emojiDecision = evaluateAutoEditDecision({
    rule: emojiEdits[0].ruleSnapshot,
    baseCaption: postEmoji.foreign,
    currentCaption: postEmoji.foreign,
    rng: () => 0.42,
  });
  assert.ok(emojiDecision.nextCaption.startsWith('Original synthetic post caption B.'), '只追加表情模式必须保留原正文不动，只在后面追加/调整表情');

  const resFull = scheduler.autoEnrollPublishedRecord('rec_full');
  assert.equal(resFull.enrolled, 4, '完整改帖模式应精准排满用户输入的 4 轮');
  const fullEdits = store.read().postEdits.filter(e => e.recordId === 'rec_full');
  assert.equal(fullEdits.length, 4);
  assert.equal(fullEdits[0].ruleSnapshot.captionStrategy, 'combo_always');

  const fullDecision = evaluateAutoEditDecision({
    rule: fullEdits[0].ruleSnapshot,
    baseCaption: postFull.foreign,
    currentCaption: postFull.foreign,
    rng: () => 0.25,
  });
  assert.ok(
    fullDecision.nextCaption.includes('Gospode pomiluj') || fullDecision.nextCaption.includes('Neka mir Boziji'),
    '完整改帖模式即使原帖已有正文，也应使用软件文案表 + 表情随机组合改帖',
  );
});
