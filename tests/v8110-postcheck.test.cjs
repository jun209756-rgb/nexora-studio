'use strict';
// V8.1.10 (C 路): 发布后检查作者误判修复 + 彩色背景发布详情日志。
//
// 背景: 2026-11-29 11:06:13 的 V8.1.9 诊断
// (task_3f6982c1-feee-44e0-afbf-d4e1b784f2ce,
// job_3a595f19-d3fe-4736-a1b3-d097f2c10f40, 专页 106030242480926,
// 小组 810326737386930, 链接
// https://www.facebook.com/groups/810326737386930/posts/1718169503269311/)
// 里, 详情页图片核对通过 (pixel-near-match, meanDiff 1.617),
// 但作者核对报“详情页作者不是目标专页”, 任务进 needs_review。
// 图片核对走 mediaVerificationCandidates, 它要求整篇扫描里至少一
// 篇文章通过 pageAuthorMatches (含 actingId 别名), 所以真正帖文
// 的作者信息当时是可读且匹配的, actingId 也没有丢 —— 旧
// runPostPublishCheck 只看 detail.articles[0], 而详情页第一篇未必
// 是刚发的帖文, 于是误判。本测试锁定新判定
// assessPostCheckAuthor (browser.cjs 导出, 纯函数):
//   1. 先按表头链接定位刚发的帖文, 再按作者匹配找文章, 最后才用
//      第一篇; 正文与图片都以同一篇选中的文章为准。
//   2. 区分“作者确实不匹配” (authorOk=false, authorUnknown=false)
//      与“作者信息暂时没读到” (authorUnknown=true): 后者调用方
//      (runPostPublishCheck) 重试重扫, 而不是直接判失败。
//   3. 身份核查不取消: 只有统一作者检查通过才算 authorOk; actingId
//      没带上时, 执行身份作者仍判不匹配 (不掩盖 actingId 丢失)。
// 另覆盖 buildPublishDetailLog (彩色背景发布详情的 13 个日志字段)
// 与 logger.cjs 的新 DETAIL_FIELDS (JSON / 布尔 / 数值三类字段
// 不串味)。runPostPublishCheck 本身需要真实浏览器页面, 不在
// 这里测; 其重试与 author-unreadable 改写逻辑见 browser.cjs。
const test = require('node:test');
const assert = require('node:assert/strict');
const {assessPostCheckAuthor, authorEvidenceOf, derivePublishMode, buildPublishDetailLog} = require('../src/main/browser.cjs');
const {pageAuthorMatches} = require('../src/main/browser-identity.cjs');
const {decidePostCheck} = require('../src/main/browser-preflight.cjs');
const {DETAIL_FIELDS, DETAIL_JSON_FIELDS, DETAIL_BOOLEAN_FIELDS, DETAIL_NUMERIC_FIELDS, buildDiagnosis} = require('../src/main/logger.cjs');

// 专页 106030242480926, 执行身份 (acting ID) 100092016173950
// (V8.1.0 起学习并保存的 i_user / 小组成员头身份)。
const PAGE = {id: '106030242480926', actingId: '100092016173950', url: 'https://www.facebook.com/Saintvasilije02', fbName: 'Манастир Тумане у мом срцу'};
const PAGE_NO_ACTING = {id: '106030242480926', url: 'https://www.facebook.com/Saintvasilije02', fbName: 'Манастир Тумане у мом срцу'};
const LINK = 'https://www.facebook.com/groups/810326737386930/posts/1718169503269311/';
const OTHER_LINK = 'https://www.facebook.com/groups/810326737386930/posts/1718169500000000/';
const ACTING_AUTHOR = 'https://www.facebook.com/groups/810326737386930/user/100092016173950/';
const OTHER_AUTHOR = 'https://www.facebook.com/groups/810326737386930/user/61579460845056/';

// 11:06:13 诊断的重建: 第一篇是别人的文章, 第二篇才是刚发的帖文
// (表头链接就是待核对链接, 作者是执行身份)。
function diagnosticScan() {
  return {canonical: LINK, articles: [
    {authorLinks: [OTHER_AUTHOR], authorNames: ['Someone Else'], postLinks: [OTHER_LINK], body: 'other post', images: []},
    {authorLinks: [ACTING_AUTHOR], authorNames: ['Манастир Тумане у мом срцу'], postLinks: [LINK], body: 'caption', images: ['https://scontent.fbcdn.net/image.jpg']},
  ]};
}

test('V8.1.10: 11:06 诊断重建 —— 第一篇是别人、第二篇才是刚发帖文时作者应判通过', () => {
  const scan = diagnosticScan();
  // 旧路径 (只看 articles[0]) 确实会误判: 先证明误判存在过。
  assert.equal(pageAuthorMatches({authorLinks: scan.articles[0].authorLinks, authorNames: scan.articles[0].authorNames, canonical: scan.canonical}, PAGE), false);
  const out = assessPostCheckAuthor(scan, LINK, PAGE);
  assert.equal(out.authorOk, true);
  assert.equal(out.authorUnknown, false);
  assert.equal(out.articleIndex, 1);
  assert.equal(out.matchedVia, 'header-permalink');
  assert.equal(out.articleCount, 2);
  // 选中文章的作者证据可读 (执行身份 ID 在证据里)。
  assert.deepEqual(out.evidence.authorIds, ['100092016173950']);
  // 配上新判定后, decidePostCheck (B 路, 未改) 也能通过。
  const decided = decidePostCheck({linkOpened: true, authorOk: out.authorOk, captionOk: true, captionChecked: true, imageStatus: 'matched'});
  assert.equal(decided.passed, true);
});

test('V8.1.10: 作者确实不匹配 —— 每篇都有作者证据、没有一篇匹配时才判失败', () => {
  const scan = {canonical: LINK, articles: [
    {authorLinks: [OTHER_AUTHOR], authorNames: ['Someone Else'], postLinks: [OTHER_LINK], body: 'other', images: []},
    {authorLinks: [OTHER_AUTHOR], authorNames: ['Someone Else'], postLinks: [LINK], body: 'caption', images: []},
  ]};
  const out = assessPostCheckAuthor(scan, LINK, PAGE);
  assert.equal(out.authorOk, false);
  assert.equal(out.authorUnknown, false, '作者证据读到了, 不是“没读到”');
  assert.equal(out.articleIndex, 1, '表头定位到刚发帖文那篇, 再判它作者不匹配');
  assert.equal(out.matchedVia, 'header-permalink');
});

test('V8.1.10: 作者信息暂时没读到 —— 文章无作者链接也无作者名时标 authorUnknown', () => {
  const scan = {canonical: LINK, articles: [
    {authorLinks: [], authorNames: [], postLinks: [LINK], body: 'caption', images: []},
  ]};
  const out = assessPostCheckAuthor(scan, LINK, PAGE);
  assert.equal(out.authorOk, false);
  assert.equal(out.authorUnknown, true);
  const decided = decidePostCheck({linkOpened: true, authorOk: out.authorOk, captionOk: true, captionChecked: true, imageStatus: 'matched'});
  assert.equal(decided.passed, false, '没读到时仍不通过, 但调用方应重试/标 author-unreadable, 而不是写“作者不是目标专页”');
  assert.match(decided.error, /author/);
  // 详情页一篇都没扫到时同样是“没读到”, 不是“不匹配”。
  const empty = assessPostCheckAuthor({canonical: LINK, articles: []}, LINK, PAGE);
  assert.equal(empty.authorUnknown, true);
  assert.equal(empty.articleIndex, -1);
});

test('V8.1.10: actingId 没带上时执行身份作者仍判不匹配 (不掩盖 actingId 丢失)', () => {
  // 注意: fbName 显示名本身也是统一检查的合法别名, 所以要隔离
  // actingId 丢失, 实体里不能带 fbName; 否则作者仍可凭显示名匹配
  // (那是正确的, 不是 actingId 在起作用)。
  const pageNoActingNoName = {id: '106030242480926', url: 'https://www.facebook.com/Saintvasilije02'};
  const out = assessPostCheckAuthor(diagnosticScan(), LINK, pageNoActingNoName);
  assert.equal(out.authorOk, false);
  assert.equal(out.authorUnknown, false, '作者证据读到了, 只是没有 actingId 别名可认');
  assert.equal(out.matchedVia, 'header-permalink');
});

test('V8.1.10: authorEvidenceOf —— 只有文章自身的作者链接/名才算证据', () => {
  assert.deepEqual(authorEvidenceOf(null, LINK).hasEvidence, false);
  assert.deepEqual(authorEvidenceOf({authorLinks: [], authorNames: []}, LINK).hasEvidence, false, 'canonical 标识帖文, 不是作者, 不能算读到作者');
  assert.equal(authorEvidenceOf({authorLinks: [ACTING_AUTHOR], authorNames: []}, '').hasEvidence, true);
  assert.equal(authorEvidenceOf({authorLinks: [], authorNames: ['Манастир Тумане у мом срцу']}, '').hasEvidence, true);
});

test('V8.1.10: 彩色背景发布详情 —— 模式 ⑦ 合成图任务 13 项齐全且正确', () => {
  const job = {id: 'job_1', post: 'post_1', caption: '', publishMode: 'local_composite', publishCaptionWithComposite: false, bgId: '123456789', assetComposite: 'media_composite', assetMedia: 'media_composite', originalMediaId: 'media_original', assetMime: 'image/png', status: 'posted', link: LINK};
  const task = {id: 'task_1', preflight: {passed: true, failedStage: '', stages: [{name: 'asset', ok: true, detail: {bgId: '123456789', hasComposite: true, compositeExists: true, compositeDecodable: true}}]}};
  const out = buildPublishDetailLog({task, job, link: LINK, postcheck: {passed: true, authorUnknown: false, error: ''}, closeResult: 'closed'});
  assert.equal(out.publishMode, 'local_composite');
  assert.equal(out.bgId, '123456789');
  assert.equal(out.bgMatchResult.ok, true);
  assert.equal(out.bgMatchResult.compositeExists, true);
  assert.equal(out.originalMediaId, 'media_original');
  assert.equal(out.uploadedAssetKind, 'composite');
  assert.equal(out.uploadedAssetMediaId, 'media_composite');
  assert.equal(out.compositeMisused, false);
  assert.equal(out.captionPostedSeparately, false, '正文只在合成图里, publishCaptionWithComposite=false 时不独立发布');
  assert.deepEqual(out.capabilityCheckResult, {passed: true, failedStage: ''});
  assert.equal(out.publishResult, 'published-link-saved');
  assert.equal(out.publishedLink, LINK);
  assert.equal(out.dbWriteResult, 'written');
  assert.deepEqual(out.postcheckResult, {passed: true, authorUnknown: false, error: ''});
  assert.equal(out.browserReleaseResult, 'closed');
});

test('V8.1.10: 彩色背景发布详情 —— bgId＋原图无拼接图是正常模式 ⑤, 模式 ⑦ 不用拼接图是误用', () => {
  // 填了 bgId、记录了原图、没有合成图: 新模型下这就是正确的模式 ⑤,
  // 不是误用; 预检也不拦截 (validateCompositeAsset 按 publishMode 放行)。
  const correct = buildPublishDetailLog({task: {}, job: {id: 'job_2', caption: 'text', publishMode: 'bg_text_image', bgId: '123456789', assetComposite: '', assetMedia: 'media_original', originalMediaId: 'media_original', assetMime: 'image/png', status: 'posted', link: LINK}, link: LINK, postcheck: {passed: false, authorUnknown: true, error: 'x'}, closeResult: 'kept:needs-review'});
  assert.equal(correct.publishMode, 'bg_text_image');
  assert.equal(correct.compositeMisused, false);
  assert.equal(correct.uploadedAssetKind, 'original');
  assert.equal(correct.uploadedAssetMediaId, 'media_original');
  assert.equal(correct.originalMediaId, 'media_original');
  assert.equal(correct.captionPostedSeparately, true, '彩色背景模式正文永远独立发布');
  assert.equal(correct.bgMatchResult.ok, true, '无预检记录时按 validateCompositeAsset 同口径重算: 彩色背景模式不验拼接图');
  assert.equal(correct.browserReleaseResult, 'kept:needs-review');
  assert.equal(correct.postcheckResult.authorUnknown, true);
  // 模式 ⑦ 没用拼接图: 误用 (该用拼接图却用了原图/无图)。
  const misused7 = buildPublishDetailLog({task: {}, job: {id: 'job_2b', caption: 'text', publishMode: 'local_composite', assetComposite: '', assetMedia: 'media_original', originalMediaId: 'media_original', assetMime: 'image/png', status: 'posted', link: LINK}, link: LINK, postcheck: null, closeResult: null});
  assert.equal(misused7.publishMode, 'local_composite');
  assert.equal(misused7.compositeMisused, true);
  assert.equal(misused7.uploadedAssetKind, 'none');
  // 合成图任务且明确要求正文再发一遍: 正文独立发布。
  const separate = buildPublishDetailLog({task: {}, job: {id: 'job_3', caption: 'text', publishMode: 'local_composite', publishCaptionWithComposite: true, bgId: '123', assetComposite: 'media_c', assetMedia: 'media_o', originalMediaId: 'media_o', assetMime: 'image/png', status: 'posted', link: LINK}, link: LINK, postcheck: null, closeResult: null});
  assert.equal(separate.captionPostedSeparately, true);
  assert.equal(separate.compositeMisused, false);
  assert.equal(separate.dbWriteResult, 'written');
  assert.equal(separate.postcheckResult, null);
  assert.equal(separate.browserReleaseResult, null);
  // 非彩色背景任务: 模式与误用判定不受 bg 字段干扰。
  assert.equal(derivePublishMode({assetMedia: 'm', assetMime: 'image/jpeg'}), 'image');
  assert.equal(derivePublishMode({assetMedia: 'm', assetMime: 'video/mp4'}), 'video');
  assert.equal(derivePublishMode({}), 'text-only');
  const plain = buildPublishDetailLog({task: {}, job: {id: 'job_4', caption: 'hi', assetMedia: 'm', assetMime: 'image/jpeg', status: 'posted', link: LINK}, link: LINK, postcheck: null, closeResult: 'closed'});
  assert.equal(plain.compositeMisused, false);
  assert.equal(plain.captionPostedSeparately, true);
});

test('V8.1.10: logger 新字段 —— JSON / 布尔 / 数值三类不串味', () => {
  for (const f of ['publishMode', 'bgId', 'bgMatchResult', 'originalMediaId', 'uploadedAssetKind', 'uploadedAssetMediaId', 'compositeMisused', 'captionPostedSeparately', 'capabilityCheckResult', 'publishResult', 'publishedLink', 'dbWriteResult', 'postcheckResult', 'browserReleaseResult', 'authorUnknown', 'articleIndex', 'matchedVia']) {
    assert.ok(DETAIL_FIELDS.includes(f), `DETAIL_FIELDS 缺少 ${f}`);
  }
  assert.ok(DETAIL_JSON_FIELDS.includes('bgMatchResult'));
  assert.ok(DETAIL_BOOLEAN_FIELDS.includes('compositeMisused'));
  assert.ok(DETAIL_NUMERIC_FIELDS.includes('articleIndex'));
  const d = buildDiagnosis({taskId: 't', jobId: 'j', publishMode: 'bg_text_image', bgId: '123', bgMatchResult: {bgId: '123', hasComposite: true, compositeExists: true, compositeDecodable: true, ok: true}, compositeMisused: false, captionPostedSeparately: true, articleIndex: 1, matchedVia: 'header-permalink', authorUnknown: false, browserReleaseResult: 'closed', message: 'x'});
  assert.equal(d.publishMode, 'bg_text_image');
  assert.equal(d.compositeMisused, false);
  assert.equal(d.articleIndex, 1, '数值字段按数字写');
  assert.equal(typeof d.articleIndex, 'number');
  assert.equal(d.matchedVia, 'header-permalink');
  assert.doesNotMatch(String(d.bgMatchResult), /\[object Object\]/);
  assert.match(String(d.bgMatchResult), /bg_text_image|hasComposite/);
  const parsed = JSON.parse(d.bgMatchResult);
  assert.equal(parsed.ok, true);
});
