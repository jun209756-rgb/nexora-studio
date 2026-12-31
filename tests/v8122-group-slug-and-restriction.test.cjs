'use strict';
// V8.1.22: 小组自定义短链接识别、专页受限检测、账号封禁识别、帖文库表头顺序、勾选模式。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {targetMatches, inferGroupSlugFromScan, publishedEvidence, scanEvidenceSummary, mediaVerificationCandidates} = require('../src/main/browser-selectors.cjs');
const {onPublishTarget, groupKnownOwners, groupSlugFromURL} = require('../src/main/browser-identity.cjs');
const {detectComposerRestriction, detectAccountRestriction} = require('../src/main/browser.cjs');
const {templates, parseImport} = require('../src/main/imports.cjs');

const GROUP_ID = '900000000000115';
const job = {id: 'job_7285dc64', page: '900000000000114', target: GROUP_ID, post: 'p1'};
const page = {id: '900000000000114', url: 'https://www.facebook.com/profile.php?id=61500000000105'};
const article = (owner, postId, extra = {}) => ({
  postLinks: [`https://www.facebook.com/groups/${owner}/posts/${postId}/`],
  links: [`https://www.facebook.com/groups/${owner}/posts/${postId}/`],
  authorLinks: [], authorNames: [], body: '', images: [], ...extra,
});

test('V8.1.22: 小组使用自定义短链接时，帖文链接仍被识别为目标小组', () => {
  const vanity = 'https://www.facebook.com/groups/svetapetka/posts/1234567890/';
  assert.equal(targetMatches(vanity, job, page), false, '没有别名时保持严格');
  assert.equal(targetMatches(vanity, {...job, targetAliases: ['svetapetka']}, page), true);
  assert.equal(targetMatches(vanity, job, page, {id: GROUP_ID, url: 'https://www.facebook.com/groups/SvetaPetka'}), true, '小组网址里的短名称也作为别名');
  assert.equal(targetMatches('https://www.facebook.com/groups/othergroup/posts/1/', {...job, targetAliases: ['svetapetka']}, page), false, '其他小组仍然拒绝');
  assert.equal(targetMatches(`https://www.facebook.com/groups/${GROUP_ID}/posts/1/`, job, page), true);
});

test('V8.1.22: 从小组页基线扫描推断自定义短链接（复现 job_7285dc64）', () => {
  const scan = {currentURL: `https://www.facebook.com/groups/${GROUP_ID}`, articles: [article('svetapetka', '1'), article('svetapetka', '2'), article('svetapetka', '3')]};
  assert.deepEqual(inferGroupSlugFromScan(scan, job), ['svetapetka']);
  // 已有目标数字 ID 的帖文时不推断。
  const mixed = {currentURL: scan.currentURL, articles: [article(GROUP_ID, '1'), article('svetapetka', '2')]};
  assert.deepEqual(inferGroupSlugFromScan(mixed, job), []);
  // 重定向后的网址直接给出短名称。
  assert.deepEqual(inferGroupSlugFromScan({currentURL: 'https://www.facebook.com/groups/svetapetka/', articles: []}, job), ['svetapetka']);
  // 专页任务不推断。
  assert.deepEqual(inferGroupSlugFromScan(scan, {...job, target: '@page'}), []);
});

test('V8.1.22: 别名接入后，提交后扫描的头部链接不再被判成 other-group-post', () => {
  const aliased = {...job, targetAliases: ['svetapetka']};
  const after = {articles: [article('svetapetka', '999', {authorLinks: ['https://www.facebook.com/profile.php?id=61500000000105'], images: ['https://scontent.xx.fbcdn.net/a.jpg'], recentPostLinks: ['https://www.facebook.com/groups/svetapetka/posts/999/']})]};
  const summary = scanEvidenceSummary({scan: after, job: aliased, page, caption: 'Hello'});
  assert.equal(summary.articleDetails[0].headerKinds['target-post'], 1);
  assert.ok(!summary.articleDetails[0].rejection.includes('header-not-target'));
  const ev = publishedEvidence({beforeLinks: [], after: {...after, articles: [{...after.articles[0], body: 'Hello'}]}, job: aliased, page, caption: 'Hello'});
  assert.equal(ev.link, 'https://www.facebook.com/groups/svetapetka/posts/999/');
  const media = mediaVerificationCandidates({scan: after, job: aliased, page, beforeLinks: [], expectedImageCount: 1});
  assert.equal(media.length, 1);
});

test('V8.1.22: onPublishTarget 接受小组短链接页面', () => {
  assert.equal(onPublishTarget('https://www.facebook.com/groups/svetapetka/', job, page), false);
  assert.equal(onPublishTarget('https://www.facebook.com/groups/svetapetka/', {...job, targetAliases: ['svetapetka']}, page), true);
  assert.equal(onPublishTarget(`https://www.facebook.com/groups/${GROUP_ID}`, job, page), true);
  assert.equal(groupSlugFromURL('https://www.facebook.com/groups/SvetaPetka/?ref=share'), 'svetapetka');
  assert.deepEqual(groupKnownOwners(job, {id: GROUP_ID, slug: 'svetapetka'}), [GROUP_ID, 'svetapetka']);
});

test('V8.1.22: 识别 Facebook 发帖频率受限提示（截图 2 原文）', () => {
  const zh = '发布\n为让社群免受垃圾信息打扰，我们限制了你在固定时间内发帖、评论或执行其他操作的频率。你可以稍后再试。详细了解';
  assert.equal(detectComposerRestriction(zh).restricted, true);
  assert.equal(detectComposerRestriction('To protect the community from spam, we limit how often you can post, comment or do other things.').restricted, true);
  assert.equal(detectComposerRestriction("You're temporarily blocked").restricted, true);
  assert.equal(detectComposerRestriction('创建帖子 添加更多内容 发布').restricted, false);
  assert.equal(detectComposerRestriction('').restricted, false);
});

test('V8.1.22: 识别账号受限 / 封禁页面', () => {
  assert.equal(detectAccountRestriction('https://www.facebook.com/checkpoint/disabled/', '').restricted, true);
  assert.equal(detectAccountRestriction('https://www.facebook.com/', 'we suspended your account').restricted, true);
  assert.equal(detectAccountRestriction('https://www.facebook.com/', '你的账号已被停用').restricted, true);
  assert.equal(detectAccountRestriction('https://www.facebook.com/', '首页 动态 小组').restricted, false);
  assert.equal(detectAccountRestriction('https://www.facebook.com/checkpoint/?next=1', '确认你的身份').restricted, false, '普通身份确认仍由人工处理，不当成封号');
  assert.equal(detectAccountRestriction('https://www.facebook.com/checkpoint/block/', '确认你的身份').restricted, false, '可人工解除的检查点不当成封号');
});

test('V8.1.22: 帖文库模板表头顺序与表格一致，且可任意拖动列顺序（J 置顶留言 / K 备注 / L 导入日志）', () => {
  assert.deepEqual(templates.posts.headers, ['分组（可选）','引导语','中文引导语（参考，不发布）','引导语编号','推广链接','背景图ID','封面（Reels/视频可选）','Google Drive 素材链接','帖文类型（可选）','置顶留言（可选）','备注（可选）','导入日志']);
  const forms = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Forms.jsx'), 'utf8');
  assert.ok(forms.includes("posts:['分组（可选）','引导语','中文引导语（参考，不发布）','引导语编号','推广链接','背景图ID','封面（Reels/视频可选）','Google Drive 素材链接','帖文类型（可选）','置顶留言（可选）','备注（可选）','导入日志']"));
  const inOrder = templates.posts.headers.join(',') + '\n' + ['分组A','Hello world','你好','G1','','','','','文字贴','','备注1',''].join(',');
  const shuffled = ['备注（可选）','帖文类型（可选）','引导语','分组（可选）'].join(',') + '\n' + ['备注1','文字贴','Hello world','分组A'].join(',');
  for (const csv of [inOrder, shuffled]) {
    const r = parseImport('posts', csv);
    assert.deepEqual(r.errors, []);
    assert.equal(r.rows[0].foreign, 'Hello world');
    assert.equal(r.rows[0].group, '分组A');
    assert.equal(r.rows[0].note, '备注1');
    assert.equal(r.rows[0].publishMode, 'text');
  }
});

test('V8.1.22: 小组与账号卡片默认不显示勾选框，开启“批量勾选”后点卡片任意位置可选中', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Management.jsx'), 'utf8');
  assert.ok(src.includes("useState(false)"));
  assert.ok(src.includes('批量勾选') && src.includes('退出勾选'));
  assert.ok(src.includes('toggleOnCardClick'));
  assert.ok(src.includes('{cardSelectable&&<label className="card-checkbox"'));
  assert.ok(src.includes('{selectMode&&<label className="check"><input type="checkbox" aria-label={`勾选账号'));
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.ok(/\.entity-stats>\.entity-stat strong\{[^}]*white-space:nowrap/.test(css), '人数不换行');
});

test('V8.1.22: 专页受限任务显示“专页受限 · 已关闭”，且受限后自动关闭浏览器', () => {
  const pub = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  assert.ok(pub.includes('专页受限 · 已关闭'));
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');
  assert.ok(browserSrc.includes("restrictedReason: 'page_restricted'"));
  assert.ok(browserSrc.includes("submissionAttemptedAt: ''"));
  assert.ok(browserSrc.includes('task.forceCloseOnRestriction'));
  assert.ok(browserSrc.includes('closeContextOnly(candidate.id)'), '账号受限时关闭该账号浏览器并切换');
});
