'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { MediaService } = require('../src/main/media.cjs');
const { importLocalMediaFiles } = require('../src/main/local-import.cjs');
const {
  formatLiveElapsedDuration,
  computeEditRoundTimeline,
  computeUnifiedEditCards,
} = require('../src/main/post-edit-summary.cjs');

// 最小 1×1 合法 PNG 字节（供本地导入单测写入临时文件）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082',
  'hex',
);

test('V8.1.93 版本号、CHANGELOG 与源码回归校验', () => {
  assert.equal(pkg.version, '8.1.95');
  assert.equal(lock.version, '8.1.95');
  assert.equal(lock.packages[''].version, '8.1.95');

  const changelog = read('CHANGELOG.md');
  assert.match(changelog, /^## v8\.1\.93\b/m);
  assert.match(changelog, /可视化背景图 ID/);
  assert.match(changelog, /实时按秒走动/);

  const pubSrc = read('src/renderer/Publishing.jsx');
  assert.match(pubSrc, /开启 AI 标签/);
  assert.match(pubSrc, /开启 WhatsApp 按钮/);
  assert.match(pubSrc, /选择背景图 \/ 填入 ID/);
  assert.match(pubSrc, /填入背景图 ID/);
  assert.match(pubSrc, /仅导入到帖文分组/);
  assert.match(pubSrc, /导入并选择专页直接发布/);
  assert.match(pubSrc, /QuickCountdownPicker/);
  assert.match(pubSrc, /jobs:run-now/);
  assert.match(pubSrc, /resolveBoundAccounts\(pageId,state\.bindings,state\.accounts\)/);

  const editModalSrc = read('src/renderer/PostEditModal.jsx');
  assert.match(editModalSrc, /pe-live-elapsed/);
  assert.match(editModalSrc, /windowLiveLabel/);
});

test('V8.1.93 formatLiveElapsedDuration 与最新改帖轮次每秒实时推进（历史轮次锁定不变）', () => {
  assert.equal(formatLiveElapsedDuration(0), '0 秒');
  assert.equal(formatLiveElapsedDuration(42 * 1000), '42 秒');
  assert.equal(formatLiveElapsedDuration((53 * 60 + 8) * 1000), '53 分 08 秒');
  assert.equal(formatLiveElapsedDuration((3600 + 12 * 60 + 9) * 1000), '1 小时 12 分 09 秒');
  assert.equal(formatLiveElapsedDuration((86400 + 2 * 3600 + 15 * 60 + 33) * 1000), '1 天 2 小时 15 分 33 秒');

  const record = {
    id: 'rec_live_1',
    published: '2027-01-01T10:00:00.000Z',
    likes: 120,
    comments: 18,
    shares: 4,
    views: 1500,
    captured: '2027-01-01T11:10:00.000Z',
  };
  const edits = [
    {
      id: 'ed_1',
      recordId: 'rec_live_1',
      status: 'succeeded',
      executedAt: '2027-01-01T10:20:00.000Z',
      beforeMetrics: { likes: 10, comments: 1, shares: 0, views: 200 },
    },
    {
      id: 'ed_2',
      recordId: 'rec_live_1',
      status: 'succeeded',
      executedAt: '2027-01-01T11:00:00.000Z',
      beforeMetrics: { likes: 80, comments: 10, shares: 2, views: 1000 },
    },
  ];

  const t1 = Date.parse('2027-01-01T11:53:01.000Z');
  const t2 = Date.parse('2027-01-01T11:53:02.000Z');
  const tl1 = computeEditRoundTimeline(record, edits, t1);
  const tl2 = computeEditRoundTimeline(record, edits, t2);

  // 第 1 次改帖已被第 2 次锁定，不随当前秒数变化
  assert.equal(tl1[0].isLatest, false);
  assert.equal(tl1[0].windowLabel, '40 分钟');
  assert.equal(tl2[0].windowLabel, '40 分钟');

  // 第 2 次（最新已改）精确每秒往前走 1 秒：53 分 01 秒 -> 53 分 02 秒
  assert.equal(tl1[1].isLatest, true);
  assert.equal(tl1[1].windowLiveLabel, '53 分 01 秒');
  assert.equal(tl2[1].windowLiveLabel, '53 分 02 秒');

  const unified = computeUnifiedEditCards(record, edits, {}, t2);
  const card2 = unified.cards.find(c => c.editId === 'ed_2');
  assert.equal(card2?.rt?.windowLiveLabel, '53 分 02 秒');
});

test('V8.1.93 本地导入支持 AI 标签、WhatsApp 按钮、背景图 ID（合成图 / 纯彩帖）及选择专页直接排帖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8193-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);
  const media = new MediaService({
    store,
    dataDir: dir,
    vault: { redact: s => String(s || '') },
  });

  // 准备一个专页与绑定账号
  store.update('seed page and account', s => {
    s.pages.push({ id: '806798102507266', name: '测试直发专页' });
    s.accounts.push({ id: 'acc_1', name: '主账号', fbid: '10001' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1', identity: '测试直发专页' });
  });

  const imgPath = path.join(dir, 'sample.png');
  fs.writeFileSync(imgPath, TINY_PNG);

  // 1) 本地图片 + AI 标签开 + WhatsApp 开 + 置顶留言 + 重复上传 2 次
  const r1 = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    group: 'RS-测试组',
    foreign: 'Hello world',
    zh: '你好世界',
    pinnedComment: '置顶引导链接 https://example.com',
    mediaRepeatCount: 2,
    fbAiLabel: true,
    whatsappButton: true,
  });
  assert.equal(r1.count, 1);
  assert.equal(r1.posts.length, 1);
  const post1 = store.read().posts.find(p => p.id === r1.ids[0]);
  assert.equal(post1.fbAiLabel, true);
  assert.equal(post1.whatsappButton, true);
  assert.equal(post1.pinnedComment, '置顶引导链接 https://example.com');
  assert.equal(post1.mediaRepeatCount, 2);
  assert.equal(post1.publishMode, 'text_image');

  // 2) 本地图片 + 背景图 ID -> 自动归为 Facebook 原生彩底图文（bg_text_image，非本地拼接）并保存 bgId 与原图缩略图
  const r2 = await importLocalMediaFiles({
    filePaths: [imgPath],
    domain,
    media,
    group: 'RS-测试组',
    foreign: '带背景图合成帖',
    bgId: '168094414044546',
    mediaRepeatCount: 2,
    fbAiLabel: false,
    whatsappButton: false,
  });
  assert.equal(r2.count, 1);
  assert.equal(r2.bgId, '168094414044546');
  const post2 = store.read().posts.find(p => p.id === r2.ids[0]);
  assert.equal(post2.bgId, '168094414044546');
  assert.equal(post2.publishMode, 'bg_text_image');
  assert.equal(post2.mediaRepeatCount, 2);
  assert.ok(post2.thumbMedia);
  assert.equal(post2.fbAiLabel, false);
  assert.equal(post2.whatsappButton, false);

  // 3) 无本地文件但填了「背景图 ID + 引导语」-> 直接创建 3 彩帖（bg_text）
  const r3 = await importLocalMediaFiles({
    filePaths: [],
    domain,
    media,
    group: 'RS-测试组',
    foreign: '纯彩字祝福帖',
    pinnedComment: '彩帖置顶留言',
    bgId: '248623902401250',
    fbAiLabel: true,
    whatsappButton: true,
  });
  assert.equal(r3.count, 1);
  const post3 = store.read().posts.find(p => p.id === r3.ids[0]);
  assert.equal(post3.publishMode, 'bg_text');
  assert.equal(post3.bgId, '248623902401250');
  assert.equal(post3.fbAiLabel, true);
  assert.equal(post3.whatsappButton, true);
  assert.equal(post3.pinnedComment, '彩帖置顶留言');

  // 4) 非法背景图 ID 必须拦截
  await assert.rejects(
    () => importLocalMediaFiles({ filePaths: [imgPath], domain, media, bgId: 'not-digits' }),
    /背景图 ID 格式无效/,
  );

  // 5) 直接选择专页发布：为导入的 post1 与 post3 创建定时/倒计时排帖，AI 标签 / WhatsApp / 置顶留言 / 背景样式完整透传到 job
  const targetTime = '2027-01-01T16:30:00.000Z';
  const jobs = domain.createJobs({
    entries: [
      { post: post1.id, page: '806798102507266', target: '@page', accounts: ['acc_1'] },
      { post: post3.id, page: '806798102507266', target: '@page', accounts: ['acc_1'] },
    ],
    startAt: targetTime,
    intervalMinutes: 10,
    mode: 'automatic',
    draft: false,
    colorBgPublishMethod: 'color-bg-direct',
  });
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].fbAiLabel, true);
  assert.equal(jobs[0].whatsappButton, true);
  assert.equal(jobs[0].pinnedComment, '置顶引导链接 https://example.com');
  assert.equal(jobs[0].assetMediaRepeatCount, 2);
  assert.equal(jobs[1].colorBg, true);
  assert.equal(jobs[1].bgStyleId, '248623902401250');
  assert.equal(jobs[1].fbAiLabel, true);
  assert.equal(jobs[1].whatsappButton, true);
});
