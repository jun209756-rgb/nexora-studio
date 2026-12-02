'use strict';
// V8.1.11 A 路测试: 发布前后检查的纯判断 + 日志源码定位 (模拟)。
// 只调 browser-preflight.cjs 的纯函数与 logger.cjs 的
// sourceLocationFromStack, 不打开浏览器、不发帖、不碰网络。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  assessHomeCheck,
  assessPageHomeCheck,
  assessGroupCheck,
  assessPublishedDisplay,
  buildPostPublishCheckItems,
  clampPrePublishStageWaitMs,
  clampPostPublishDisplayWaitMs,
  DEFAULT_PRE_PUBLISH_STAGE_WAIT_MS,
  DEFAULT_POST_PUBLISH_DISPLAY_WAIT_MS,
} = require('../src/main/browser-preflight.cjs');
const {sourceLocationFromStack} = require('../src/main/logger.cjs');

const PAGE_ID = '106030242480926';
const LINK = 'https://www.facebook.com/106030242480926/posts/123456789012345';
const PAGE_URL = 'https://www.facebook.com/106030242480926';
const GROUP_URL = 'https://www.facebook.com/groups/1029726899849618';
const pageEntity = {id: PAGE_ID, name: 'Манастир Тумане у мом срцу', fbName: 'Манастир Тумане у мом срцу'};

function targetArticle(overrides = {}) {
  return {postLinks: [LINK], authorLinks: [PAGE_URL], authorNames: ['Манастир Тумане у мом срцу'], body: 'Амин', images: ['https://example.com/img.jpg'], ...overrides};
}

// ---------- 首页检查 ----------

test('模拟: assessHomeCheck —— 不在首页 / 未登录失败; 空信息流只警告不拦发帖', () => {
  const notHome = assessHomeCheck({url: GROUP_URL, loginState: 'authenticated', articleCount: 5, hasFeed: true});
  assert.equal(notHome.ok, false);
  assert.match(notHome.error, /不在 Facebook 首页/);

  const notLoggedIn = assessHomeCheck({url: 'https://www.facebook.com/', loginState: 'needs_login', articleCount: 5, hasFeed: true});
  assert.equal(notLoggedIn.ok, false);
  assert.match(notLoggedIn.error, /登录状态未确认/);

  const emptyFeed = assessHomeCheck({url: 'https://www.facebook.com/', loginState: 'authenticated', articleCount: 0, hasFeed: false});
  assert.equal(emptyFeed.ok, true);
  assert.equal(emptyFeed.warning, 'home-feed-empty');

  const good = assessHomeCheck({url: 'https://www.facebook.com/', loginState: 'authenticated', articleCount: 10, hasFeed: true});
  assert.equal(good.ok, true);
  assert.equal(good.warning, undefined);
});

// ---------- 专页检查 ----------

test('模拟: assessPageHomeCheck —— 不在专页首页 / 无创建入口失败; 会话身份不是专页只警告', () => {
  const notTarget = assessPageHomeCheck({onTarget: false, sessionIdentity: 'page', articleCount: 5, canCreatePost: true});
  assert.equal(notTarget.ok, false);
  assert.match(notTarget.error, /不在目标专页首页/);

  const noCreate = assessPageHomeCheck({onTarget: true, sessionIdentity: 'page', articleCount: 5, canCreatePost: false});
  assert.equal(noCreate.ok, false);
  assert.match(noCreate.error, /没有“创建帖子”入口/);

  // 页面一个帖文都没渲染出来时, 入口缺失可能是页面没加载完,
  // 结论不可靠, 只记警告, 由编辑器核对作最终裁决 (不误杀)。
  const unconfirmed = assessPageHomeCheck({onTarget: true, sessionIdentity: 'page', articleCount: 0, canCreatePost: false});
  assert.equal(unconfirmed.ok, true);
  assert.equal(unconfirmed.warning, 'page-create-entry-unconfirmed');

  // V8.0.2 真实场景: 会话 Cookie 是个人身份, 但编辑器作者链接能
  // 证明专页身份 —— 这里只警告, 最终裁决在编辑器身份核对。
  const sessionMismatch = assessPageHomeCheck({onTarget: true, sessionIdentity: 'personal-or-other', articleCount: 5, canCreatePost: true});
  assert.equal(sessionMismatch.ok, true);
  assert.equal(sessionMismatch.warning, 'session-cookie-mismatch');

  const emptyFeed = assessPageHomeCheck({onTarget: true, sessionIdentity: 'page', articleCount: 0, canCreatePost: true});
  assert.equal(emptyFeed.ok, true);
  assert.equal(emptyFeed.warning, 'page-feed-empty');

  const good = assessPageHomeCheck({onTarget: true, sessionIdentity: 'page', articleCount: 8, canCreatePost: true, pageName: 'Манастир Тумане у мом срцу'});
  assert.equal(good.ok, true);
  assert.equal(good.warning, undefined);
});

// ---------- 目标小组检查 ----------

test('模拟: assessGroupCheck —— 不在小组 / 待审核 / 无创建入口 / 重复内容失败; 空信息流只警告', () => {
  assert.equal(assessGroupCheck({onTarget: false}).ok, false);
  const pending = assessGroupCheck({onTarget: true, pendingApproval: true, canCreatePost: true});
  assert.equal(pending.ok, false);
  assert.match(pending.error, /待审核/);
  const noCreate = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: false, articleCount: 4});
  assert.equal(noCreate.ok, false);
  assert.match(noCreate.error, /没有“创建帖子”入口/);
  // 小组一篇帖文都没渲染出来时, 入口缺失同样只记警告。
  const unconfirmed = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: false, articleCount: 0});
  assert.equal(unconfirmed.ok, true);
  assert.equal(unconfirmed.warning, 'group-create-entry-unconfirmed');
  const duplicate = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: true, duplicate: true});
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /重复发布/);
  const emptyFeed = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: true, duplicate: false, articleCount: 0});
  assert.equal(emptyFeed.ok, true);
  assert.equal(emptyFeed.warning, 'group-feed-empty');
  const good = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: true, duplicate: false, articleCount: 6});
  assert.equal(good.ok, true);
});

// ---------- 发布后显示检查 ----------

test('模拟: assessPublishedDisplay —— 找不到只记警告 (同步延迟), 不推翻已确认的发布结果', () => {
  const notVisible = assessPublishedDisplay({articles: [], link: LINK, pageEntity, caption: 'Амин'});
  assert.equal(notVisible.ok, false);
  assert.equal(notVisible.found, false);
  assert.equal(notVisible.warning, 'display-not-visible-yet');
  assert.equal(notVisible.detail.articleIndex, -1);
});

test('模拟: assessPublishedDisplay —— 找到且作者/正文一致才通过; 作者不对是硬失败', () => {
  const good = assessPublishedDisplay({articles: [targetArticle()], link: LINK, pageEntity, caption: 'Амин'});
  assert.equal(good.ok, true);
  assert.equal(good.found, true);
  assert.equal(good.detail.authorOk, true);
  assert.equal(good.detail.captionOk, true);
  assert.equal(good.detail.imageCount, 1);

  const wrongAuthor = assessPublishedDisplay({
    articles: [targetArticle({authorLinks: ['https://www.facebook.com/61580026990078'], authorNames: ['Other Page']})],
    link: LINK, pageEntity, caption: 'Амин',
  });
  assert.equal(wrongAuthor.ok, false);
  assert.equal(wrongAuthor.found, true);
  assert.match(wrongAuthor.error, /作者不是目标专页/);

  const wrongCaption = assessPublishedDisplay({articles: [targetArticle({body: 'different text'})], link: LINK, pageEntity, caption: 'Амин'});
  assert.equal(wrongCaption.ok, false);
  assert.match(wrongCaption.error, /正文与待发布快照不一致/);
});

// ---------- 发布后检查逐项清单 ----------

test('模拟: buildPostPublishCheckItems —— 每一项都有检查项/期望/实际/通过失败; 显示项只在传入时出现', () => {
  const items = buildPostPublishCheckItems({
    linkOpened: true, authorOk: true, authorUnknown: false,
    captionOk: true, captionChecked: true, imageStatus: 'matched', pendingApproval: false,
  });
  const byName = Object.fromEntries(items.map(i => [i.name, i]));
  assert.equal(byName['link-opened'].ok, true);
  assert.equal(byName['link-opened'].expected, '刚发布的帖文详情能打开');
  assert.equal(byName.author.ok, true);
  assert.equal(byName['pending-approval'].ok, true);
  assert.equal(byName.caption.ok, true);
  assert.equal(byName.image.ok, true);
  assert.equal(byName.image.actual, 'matched');
  assert.ok(!('group-display' in byName));
  assert.ok(!('page-display' in byName));

  const withDisplay = buildPostPublishCheckItems({
    linkOpened: true, authorOk: true, authorUnknown: false,
    captionOk: false, captionChecked: false, imageStatus: 'skipped', pendingApproval: false,
    groupDisplay: {found: false, ok: false},
    pageDisplay: {found: true, ok: true},
  });
  const displayByName = Object.fromEntries(withDisplay.map(i => [i.name, i]));
  assert.equal(displayByName['group-display'].ok, false);
  assert.match(displayByName['group-display'].actual, /暂未看到/);
  assert.equal(displayByName['page-display'].ok, true);
  assert.ok(!('caption' in displayByName));
  assert.ok(!('image' in displayByName));

  const unreadable = buildPostPublishCheckItems({linkOpened: true, authorOk: false, authorUnknown: true, captionChecked: false, imageStatus: 'skipped', pendingApproval: false});
  assert.equal(Object.fromEntries(unreadable.map(i => [i.name, i])).author.actual, '未读到作者信息');
});

// ---------- 时间上限钳制 ----------

test('模拟: 检查时间上限钳制 —— 缺值回退默认, 超限截到 60000, 负数截到 0', () => {
  assert.equal(DEFAULT_PRE_PUBLISH_STAGE_WAIT_MS, 15000);
  assert.equal(DEFAULT_POST_PUBLISH_DISPLAY_WAIT_MS, 15000);
  assert.equal(clampPrePublishStageWaitMs(undefined), 15000);
  assert.equal(clampPrePublishStageWaitMs(5000), 5000);
  assert.equal(clampPrePublishStageWaitMs(999999), 60000);
  assert.equal(clampPrePublishStageWaitMs(-5), 0);
  assert.equal(clampPostPublishDisplayWaitMs(undefined), 15000);
  assert.equal(clampPostPublishDisplayWaitMs(999999), 60000);
  assert.equal(clampPostPublishDisplayWaitMs(-5), 0);
});

// ---------- sourceLocationFromStack ----------

test('模拟: sourceLocationFromStack —— 从堆栈取源码文件/行号/函数名, Windows 路径也能解析', () => {
  const stack = [
    'Error: boom',
    '    at runTask (C:\\Users\\test\\MusePublish\\src\\main\\browser.cjs:3318:10)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n');
  assert.deepEqual(sourceLocationFromStack(stack), {sourceFile: 'src/main/browser.cjs', sourceLine: 3318, sourceFunction: 'runTask'});

  const posix = 'Error: x\n    at publishColorPost (/home/u/app/src/main/color-post-adapter.cjs:512:3)';
  assert.deepEqual(sourceLocationFromStack(posix), {sourceFile: 'src/main/color-post-adapter.cjs', sourceLine: 512, sourceFunction: 'publishColorPost'});

  const anonymous = 'Error: x\n    at /home/u/app/src/main/browser.cjs:100:5';
  assert.deepEqual(sourceLocationFromStack(anonymous), {sourceFile: 'src/main/browser.cjs', sourceLine: 100, sourceFunction: null});

  // 读不到 src/main 帧时返回 null, 不编造。
  assert.deepEqual(sourceLocationFromStack('Error: x\n    at foo (node:internal/thing.js:1:1)'), {sourceFile: null, sourceLine: null, sourceFunction: null});
  assert.deepEqual(sourceLocationFromStack(''), {sourceFile: null, sourceLine: null, sourceFunction: null});
  assert.deepEqual(sourceLocationFromStack(null), {sourceFile: null, sourceLine: null, sourceFunction: null});
});
