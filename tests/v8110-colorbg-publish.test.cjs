'use strict';
// V8.1.10 B 路测试: 彩色背景发布能力定案 + 人工插件辅助适配
// 模块 (src/main/color-bg-publish.cjs)、能力检查阶段
// (browser-preflight.cjs 的 assessColorBgPreflight) 与人工辅助
// UI (src/renderer/ColorBgAssist.jsx) 的静态挂接检查。
// 只测本路新增内容; 不登录、不发帖、不碰浏览器、不改库。
// 禁用实现扫描: 新模块与 UI 里不得出现插件那三处禁用的
// 实现痕迹 (内部会话令牌提取 / 请求头改写 / 内部接口调用)。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MAIN = path.join(__dirname, '..', 'src', 'main');
const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const colorBg = require(path.join(MAIN, 'color-bg-publish.cjs'));
const preflight = require(path.join(MAIN, 'browser-preflight.cjs'));

const {
  COLOR_BG_PUBLISH_METHOD,
  COLOR_BG_JOB_FLAG,
  COLOR_BG_JOB_PUBLISH_METHOD,
  COLOR_BG_MANUAL_STATUS,
  COLOR_BG_MANUAL_STATUS_LABEL,
  COLOR_BG_TEXT_LIMIT,
  isColorBgJob,
  validBgId,
  assessColorBgCapability,
  buildColorBgTask,
  extractPostIdFromLink,
  validatePublishedLink,
  guardAgainstRepost,
  buildLinkBackfill,
  capabilityNoticeText,
} = colorBg;

test('定案常量: 人工插件辅助方式与等待人工操作状态', () => {
  assert.equal(COLOR_BG_PUBLISH_METHOD, 'manual-plugin-assist');
  assert.equal(COLOR_BG_JOB_FLAG, 'colorBg');
  assert.equal(COLOR_BG_JOB_PUBLISH_METHOD, 'color-bg-manual');
  assert.equal(COLOR_BG_MANUAL_STATUS, 'awaiting_manual');
  assert.equal(COLOR_BG_MANUAL_STATUS_LABEL, '等待人工操作');
  assert.equal(COLOR_BG_TEXT_LIMIT, 130);
});

test('isColorBgJob: 只认 colorBg 标记或 color-bg-manual 方式', () => {
  assert.equal(isColorBgJob({colorBg: true}), true);
  assert.equal(isColorBgJob({publishMethod: 'color-bg-manual'}), true);
  assert.equal(isColorBgJob({publishMethod: 'automatic'}), false);
  assert.equal(isColorBgJob({}), false);
  assert.equal(isColorBgJob(null), false);
});

test('能力评估: 纯文字短帖可走人工辅助（降级 fallback）', () => {
  const r = assessColorBgCapability({caption: 'Амин', bgId: '123456789', hasMedia: false, target: '@page'});
  assert.equal(r.ok, true);
  assert.equal(r.autoPublishSupported, false);
  assert.equal(r.requiresManual, true);
  assert.equal(r.publishMethod, 'manual-plugin-assist');
  assert.equal(r.targetKind, 'page');
  assert.equal(r.presetMayDrop, false);
  assert.match(r.reason, /本次任务走人工插件辅助/);
});

test('能力评估: 背景 ID 无效即拦截, 不放行', () => {
  assert.equal(assessColorBgCapability({caption: 'x', bgId: '', hasMedia: false}).ok, false);
  assert.equal(assessColorBgCapability({caption: 'x', bgId: 'abc', hasMedia: false}).ok, false);
  assert.equal(assessColorBgCapability({caption: 'x', bgId: '1234', hasMedia: false}).ok, false);
  assert.equal(validBgId('123456789'), true);
  assert.equal(validBgId('1234'), false);
});

test('能力评估: 带图片时明确标注背景可能被去掉、未经核实', () => {
  const r = assessColorBgCapability({caption: 'Амин', bgId: '123456789', hasMedia: true, target: '@page'});
  assert.equal(r.ok, true);
  assert.equal(r.mediaPresetUnverified, true);
  assert.equal(r.presetMayDrop, true);
  assert.match(r.warnings.join('\n'), /未经核实/);
});

test('能力评估: 正文超约 130 字符警告背景可能被去掉; 小组目标标明小组', () => {
  const long = assessColorBgCapability({caption: 'а'.repeat(131), bgId: '123456789', hasMedia: false});
  assert.equal(long.presetMayDrop, true);
  assert.equal(long.textLength, 131);
  const group = assessColorBgCapability({caption: 'Амин', bgId: '123456789', target: '555666'});
  assert.equal(group.targetKind, 'group');
  assert.match(group.warnings.join('\n'), /小组/);
});

test('buildColorBgTask: 输入输出结构完整, 不含自动发布字段', () => {
  const task = buildColorBgTask({
    jobId: 'job_1', postId: 'post_1', caption: 'Амин', bgId: '123456789',
    mediaIds: ['media_1'], pageId: '61580026990078', pageName: 'Тиха светлост испод Острога',
    target: '777888', groupName: '测试小组', accountIds: ['account_1'],
  });
  assert.equal(task.jobId, 'job_1');
  assert.equal(task.postId, 'post_1');
  assert.equal(task.textFormatPresetId, '123456789');
  assert.deepEqual(task.mediaAttachmentIds, ['media_1']);
  assert.deepEqual(task.page, {id: '61580026990078', name: 'Тиха светлост испод Острога'});
  assert.deepEqual(task.target, {kind: 'group', id: '777888', name: '测试小组'});
  assert.deepEqual(task.accountIds, ['account_1']);
  assert.equal(task.publishMethod, 'manual-plugin-assist');
  assert.equal(task.status, 'awaiting_manual');
  assert.equal(task.statusLabel, '等待人工操作');
  assert.equal(task.capability.autoPublishSupported, false);
  assert.equal(task.pluginPayload.text, 'Амин');
  assert.equal(task.pluginPayload.textFormatPresetId, '123456789');
  assert.equal(task.pluginPayload.attachmentCount, 1);
  assert.equal(task.linkRegistration.status, 'pending');
  assert.equal(task.linkRegistration.confirmationStatus, 'unconfirmed');
  assert.equal(task.steps.length, 6);
  assert.ok(task.createdAt);
});

test('buildColorBgTask: 纯文字任务无附件, 步骤与能力说明一致', () => {
  const task = buildColorBgTask({jobId: 'job_2', postId: 'post_2', caption: 'Амин', bgId: '123456789', pageId: '111', target: '@page'});
  assert.deepEqual(task.mediaAttachmentIds, []);
  assert.equal(task.target.kind, 'page');
  assert.equal(task.pluginPayload.attachmentCount, 0);
  assert.match(task.pluginPayload.attachmentNote, /纯文字帖/);
});

test('链接校验: 专页帖文 / 小组帖文 / 照片 / story 链接通过并取到帖文 ID', () => {
  const pagePost = validatePublishedLink('https://www.facebook.com/somepage/posts/123456789012345', {pageId: '61580026990078', groupId: '@page'});
  assert.equal(pagePost.ok, true);
  assert.equal(pagePost.postId, '123456789012345');
  assert.equal(pagePost.kind, 'post');
  const groupPost = validatePublishedLink('https://www.facebook.com/groups/777888/posts/123456789012345', {groupId: '777888'});
  assert.equal(groupPost.ok, true);
  assert.equal(groupPost.kind, 'group-post');
  const photo = validatePublishedLink('https://www.facebook.com/photo.php?fbid=987654321098765&set=a.123&type=3', {pageId: '61580026990078'});
  assert.equal(photo.ok, true);
  assert.equal(photo.postId, '987654321098765');
  assert.equal(photo.kind, 'photo');
  const story = validatePublishedLink('https://www.facebook.com/story.php?story_fbid=123456789012345&id=61580026990078', {pageId: '61580026990078'});
  assert.equal(story.ok, true);
  assert.equal(story.postId, '123456789012345');
});

test('链接校验: 专页/小组首页、非 Facebook、http、错小组一律拒绝', () => {
  assert.equal(validatePublishedLink('https://www.facebook.com/somepage', {pageId: '1'}).ok, false);
  assert.equal(validatePublishedLink('https://www.facebook.com/groups/777888', {groupId: '777888'}).ok, false);
  assert.equal(validatePublishedLink('https://example.com/posts/123', {}).ok, false);
  assert.equal(validatePublishedLink('http://www.facebook.com/x/posts/123', {}).ok, false);
  assert.equal(validatePublishedLink('', {}).ok, false);
  assert.equal(validatePublishedLink('not a url', {}).ok, false);
  const wrongGroup = validatePublishedLink('https://www.facebook.com/groups/999/posts/123', {groupId: '777888'});
  assert.equal(wrongGroup.ok, false);
  assert.match(wrongGroup.error, /其他小组/);
  const offGroup = validatePublishedLink('https://www.facebook.com/somepage/posts/123', {groupId: '777888'});
  assert.equal(offGroup.ok, false);
  assert.match(offGroup.error, /不在目标小组/);
});

test('extractPostIdFromLink: 各类帖文链接取 ID, 首页取不到', () => {
  assert.equal(extractPostIdFromLink('https://www.facebook.com/x/posts/12345'), '12345');
  assert.equal(extractPostIdFromLink('https://www.facebook.com/groups/1/permalink/67890/'), '67890');
  assert.equal(extractPostIdFromLink('https://www.facebook.com/story.php?story_fbid=111&id=222'), '111');
  assert.equal(extractPostIdFromLink('https://www.facebook.com/somepage'), '');
  assert.equal(extractPostIdFromLink(''), '');
});

test('防重发守卫: 已提交过 / 已发布 / 已有记录一律不许再发', () => {
  assert.equal(guardAgainstRepost({job: {submissionAttemptedAt: '2026-11-29T10:00:00.000Z'}}).allowed, false);
  assert.equal(guardAgainstRepost({job: {status: 'posted'}}).allowed, false);
  assert.equal(guardAgainstRepost({job: {status: 'armed'}, existingRecord: {id: 'rec_1'}}).allowed, false);
  assert.equal(guardAgainstRepost({job: {status: 'armed'}, existingLink: 'https://www.facebook.com/x/posts/1'}).allowed, false);
  assert.equal(guardAgainstRepost({job: {status: 'awaiting_manual'}}).allowed, true);
  assert.equal(guardAgainstRepost({}).allowed, true);
});

test('链接回填: 字段齐全, 未提供发布时间记 null 不编造', () => {
  const row = buildLinkBackfill({
    jobId: 'job_1', pageId: '61580026990078', target: '777888', postId: 'post_1',
    accountId: 'account_1', link: 'https://www.facebook.com/groups/777888/posts/123456789012345',
    photoAttachmentIds: ['111', '222', '111'],
  });
  assert.equal(row.jobId, 'job_1');
  assert.equal(row.page, '61580026990078');
  assert.equal(row.target, '777888');
  assert.equal(row.actualPostId, '123456789012345');
  assert.equal(row.actualPostLink, 'https://www.facebook.com/groups/777888/posts/123456789012345');
  assert.equal(row.linkKind, 'group-post');
  assert.deepEqual(row.photoAttachmentIds, ['111', '222']);
  assert.equal(row.publishedAt, null);
  assert.equal(row.confirmationStatus, 'manual-confirmed');
  assert.equal(row.publishMethod, 'manual-plugin-assist');
  assert.equal(row.source, 'manual-plugin-assist');
  assert.ok(row.confirmedAt);
});

test('链接回填: 提供的实际发布时间原样保存; 无效链接与缺失 ID 抛错', () => {
  const row = buildLinkBackfill({
    jobId: 'job_1', pageId: '61580026990078', target: '@page', postId: 'post_1',
    link: 'https://www.facebook.com/x/posts/123', publishedAt: '2026-11-29T12:00:00.000Z',
  });
  assert.equal(row.publishedAt, '2026-11-29T12:00:00.000Z');
  assert.throws(() => buildLinkBackfill({jobId: 'job_1', pageId: '1', target: '@page', postId: 'p', link: 'https://www.facebook.com/x'}), /帖文链接/);
  assert.throws(() => buildLinkBackfill({pageId: '1', target: '@page', postId: 'p', link: 'https://www.facebook.com/x/posts/1'}), /任务 ID/);
  assert.throws(() => buildLinkBackfill({jobId: 'j', pageId: '1', target: '@page', postId: 'p', link: 'https://www.facebook.com/x/posts/1', publishedAt: 'not-a-date'}), /发布时间格式无效/);
});

test('能力说明文案: 界面/详情/日志共用同一份方式与限制', () => {
  const notice = capabilityNoticeText(assessColorBgCapability({caption: 'Амин', bgId: '123456789', hasMedia: true}));
  assert.match(notice, /人工插件辅助发布/);
  assert.match(notice, /等待人工操作/);
  assert.match(notice, /本次任务走人工插件辅助/);
  assert.match(notice, /绝不悄悄退回拼接图片/);
  assert.match(notice, /背景可能被去掉/);
});

test('preflight 能力检查: 普通任务原样放行, 彩色背景任务拦自动发布', () => {
  const plain = preflight.assessColorBgPreflight({job: {status: 'armed', target: '@page', caption: 'x'}, caption: 'x'});
  assert.equal(plain.applies, false);
  assert.equal(plain.ok, true);
  assert.equal(plain.blockAuto, false);
  const manual = preflight.assessColorBgPreflight({
    job: {colorBg: true, publishMethod: 'color-bg-manual', bgId: '123456789', target: '@page', caption: 'Амин'},
    caption: 'Амин',
  });
  assert.equal(manual.applies, true);
  assert.equal(manual.ok, true);
  assert.equal(manual.requiresManual, true);
  assert.equal(manual.blockAuto, true);
  assert.equal(manual.method, 'manual-plugin-assist');
  assert.equal(manual.stage, 'color-bg-capability');
  assert.equal(manual.manualStatus, 'awaiting_manual');
  const bad = preflight.assessColorBgPreflight({job: {colorBg: true, bgId: 'abc', target: '@page'}, caption: 'x'});
  assert.equal(bad.applies, true);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /背景样式 ID 无效/);
});

test('preflight 仍导出原有检查函数, 未破坏现有阶段', () => {
  for (const name of ['validateCompositeAsset', 'checkPreflightContent', 'decidePostCheck', 'runPreflightStages', 'isLegalPhaseTransition']) {
    assert.equal(typeof preflight[name], 'function', name);
  }
  assert.equal(typeof preflight.assessColorBgPreflight, 'function');
});

test('ColorBgAssist.jsx: 只引用 ui.jsx 已导出的名字, 且含全部人工辅助入口', () => {
  const src = fs.readFileSync(path.join(RENDERER, 'ColorBgAssist.jsx'), 'utf8');
  const ui = fs.readFileSync(path.join(RENDERER, 'ui.jsx'), 'utf8');
  const imported = [...src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]\.\/ui\.jsx['"]/g)]
    .flatMap(m => m[1].split(',').map(s => s.trim()).filter(Boolean));
  assert.ok(imported.length > 0, '应从 ui.jsx 引入组件');
  for (const name of imported) {
    assert.ok(
      new RegExp(`export\\s+(?:function|const)\\s+${name}\\b`).test(ui) || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(ui),
      `ui.jsx 未导出 ${name}`,
    );
  }
  for (const needle of [
    '一键复制帖文文案', '一键复制背景 ID', '在浏览器中打开目标位置',
    '打开原始图片所在位置', '导出原图', '登记实际帖文链接',
    '人工插件辅助发布', '等待人工操作', 'records:save',
    'clipboard:copy', 'media:reveal', 'media:download', 'external:open',
  ]) assert.ok(src.includes(needle), `缺少入口: ${needle}`);
  assert.ok(src.includes('export function ColorBgAssist'), '应导出 ColorBgAssist 组件');
  assert.ok(src.includes('export function isColorBgJob'), '应导出 isColorBgJob');
});

test('禁用实现扫描: 新模块、UI 与 preflight 增量里没有任何禁用实现痕迹', () => {
  const forbidden = ['fb_dtsg', 'ComposerStoryCreateMutation', 'ajax/dtsg', 'modifyHeaders', 'doc_id'];
  for (const file of [
    path.join(MAIN, 'color-bg-publish.cjs'),
    path.join(RENDERER, 'ColorBgAssist.jsx'),
    path.join(MAIN, 'browser-preflight.cjs'),
  ]) {
    const src = fs.readFileSync(file, 'utf8');
    for (const token of forbidden) assert.ok(!src.includes(token), `${path.basename(file)} 不得包含 ${token}`);
  }
});
