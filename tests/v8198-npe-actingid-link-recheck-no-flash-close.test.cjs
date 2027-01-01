'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validatePublishedLink, buildLinkBackfill } = require('../src/main/color-bg-publish.cjs');
const { publishColorPost } = require('../src/main/color-post-adapter.cjs');
const { targetMatches, publishedEvidence, pendingPostCandidates } = require('../src/main/browser-selectors.cjs');
const { decideAutoCloseBrowser } = require('../src/main/browser.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('V8.1.98 版本号与 CHANGELOG 同步', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const changelog = read('CHANGELOG.md');
  assert.equal(pkg.version, '8.1.98');
  assert.equal(lock.version, '8.1.98');
  assert.equal(lock.packages[''].version, '8.1.98');
  assert.ok(changelog.includes('## v8.1.98'), 'CHANGELOG 应包含 ## v8.1.98 中文说明');
});

test('V8.1.98 新版公共主页（actingId != pageId）：彩贴回链校验与回填允许专页 actingId，仍拦截无关 ID', () => {
  const npePermalink = 'https://www.facebook.com/permalink.php?story_fbid=pfbid0329xtest123&id=61580026990078';
  const wrongOwnerLink = 'https://www.facebook.com/permalink.php?story_fbid=pfbid0329xtest123&id=999888777666';

  const okByActor = validatePublishedLink(npePermalink, {
    pageId: '806798102507266',
    actorId: '61580026990078',
    groupId: '@page',
  });
  assert.equal(okByActor.ok, true, '带 actingId 的新版专页 permalink 应校验通过');
  assert.equal(okByActor.postId, 'pfbid0329xtest123');

  const okByAllowed = validatePublishedLink(npePermalink, {
    pageId: '806798102507266',
    allowedPageIds: ['806798102507266', '61580026990078'],
    groupId: '@page',
  });
  assert.equal(okByAllowed.ok, true, '在 allowedPageIds 中的专页 actingId 应校验通过');

  const rejected = validatePublishedLink(wrongOwnerLink, {
    pageId: '806798102507266',
    actorId: '61580026990078',
    groupId: '@page',
  });
  assert.equal(rejected.ok, false, '无关专页/个人号 ID 仍必须严格拦截');
  assert.match(rejected.error, /999888777666/);

  const backfill = buildLinkBackfill({
    jobId: 'job_npe_1',
    pageId: '806798102507266',
    actorId: '61580026990078',
    allowedPageIds: ['806798102507266', '61580026990078'],
    target: '@page',
    postId: 'pfbid0329xtest123',
    accountId: 'acc_1',
    link: npePermalink,
    publishMethod: 'color-post-adapter',
    source: 'color-post-adapter',
  });
  assert.equal(backfill.link, npePermalink);
  assert.equal(backfill.actualPostId, 'pfbid0329xtest123');
});

test('V8.1.98 publishColorPost：新版公共主页接口返回 actingId 链接时直接确认已发布，不再降级待核查', async () => {
  const npePermalink = 'https://www.facebook.com/permalink.php?story_fbid=pfbid0npecolor001&id=61580026990078';
  const fakeReq = {
    get: async () => ({ status: () => 200, text: async () => '<html>{"DTSGInitialData",[],{"token":"NAcTestToken1234567890"}}</html>', headers: () => ({ 'content-type': 'text/html' }) }),
    post: async () => ({
      status: () => 200,
      headers: () => ({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        data: {
          story_create: {
            story: {
              id: 'pfbid0npecolor001',
              url: npePermalink,
            },
          },
        },
      }),
    }),
  };

  const res = await publishColorPost({
    request: fakeReq,
    jobId: 'job_npe_direct_1',
    text: 'Ne propusti! Prinesi cvet Presvetoj Bogorodici!',
    bgId: '9626416297412031',
    actorId: '61580026990078',
    pageId: '806798102507266',
    allowedPageIds: ['806798102507266', '61580026990078'],
    targetKind: 'page',
    imageFiles: [],
    readDomToken: async () => 'NAcTestToken1234567890',
  });
  assert.equal(res.ok, true, '新版专页彩贴直连返回 actingId 链接应直接成功');
  assert.equal(res.submitted, 'yes');
  assert.equal(res.jobStatus, 'posted');
  assert.equal(res.url, npePermalink);

  // 返回无关作者 ID 仍拒绝
  const badReq = {
    ...fakeReq,
    post: async () => ({
      status: () => 200,
      headers: () => ({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        data: {
          story_create: {
            story: {
              id: 'pfbid0wrong999',
              url: 'https://www.facebook.com/permalink.php?story_fbid=pfbid0wrong999&id=999888777666',
            },
          },
        },
      }),
    }),
  };
  const badRes = await publishColorPost({
    request: badReq,
    jobId: 'job_npe_direct_2',
    text: 'Ne propusti!',
    bgId: '9626416297412031',
    actorId: '61580026990078',
    pageId: '806798102507266',
    targetKind: 'page',
    imageFiles: [],
    readDomToken: async () => 'NAcTestToken1234567890',
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.stage, 'verify-link');
});

test('V8.1.98 targetMatches / publishedEvidence / pendingPostCandidates 正确识别新版专页 owner=actingId 链接', () => {
  const npePermalink = 'https://www.facebook.com/permalink.php?story_fbid=pfbid0npefeed001&id=61580026990078';
  const otherPermalink = 'https://www.facebook.com/permalink.php?story_fbid=pfbid0npefeed001&id=111222333444';
  const job = { page: '806798102507266', target: '@page' };
  const pageWithActing = { id: '806798102507266', actingId: '61580026990078', fbName: 'Тишина под Острогом' };
  const pageWithProfileUrl = { id: '806798102507266', url: 'https://www.facebook.com/profile.php?id=61580026990078' };

  assert.equal(targetMatches(npePermalink, job, pageWithActing), true, '带 actingId 的 permalink 应命中目标专页');
  assert.equal(targetMatches(npePermalink, job, pageWithProfileUrl), true, 'page.url 中的 profile.php?id 也应命中目标专页');
  assert.equal(targetMatches(otherPermalink, job, pageWithActing), false, '其他无关 owner ID 仍必须拒绝');

  const scan = {
    currentURL: 'https://www.facebook.com/profile.php?id=61580026990078',
    articles: [
      {
        postLinks: [npePermalink],
        links: [npePermalink],
        authorLinks: ['https://www.facebook.com/profile.php?id=61580026990078'],
        authorNames: ['Тишина под Острогом'],
        body: 'Ne propusti! Prinesi cvet Presvetoj Bogorodici!',
        recent: true,
        linkAges: [{ link: npePermalink, ageMinutes: 1 }],
      },
    ],
  };

  const ev = publishedEvidence({
    beforeLinks: [],
    after: scan,
    job,
    page: pageWithActing,
    caption: 'Ne propusti! Prinesi cvet Presvetoj Bogorodici!',
    maxAgeMinutes: 30,
  });
  assert.equal(ev.link, npePermalink, 'publishedEvidence 应在 NPE 专页信息流识别到刚发的 permalink');

  const cands = pendingPostCandidates({ scan, job, page: pageWithActing, beforeLinks: [] });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].link, npePermalink);
});

test('V8.1.98 彻底修复「重新核查链接 / 读取已打开帖文链接」弹框后闪退，同时保留自动排帖诊断关窗与成功后关窗', () => {
  const own = { url: () => 'https://www.facebook.com/profile.php?id=61580026990078', isClosed: () => false };
  const base = {
    settingEnabled: true,
    taskId: 't_recheck_1',
    accountId: 'acc_1',
    runningTasks: [],
    otherDrafts: [],
    ownPages: [own],
    contextExists: true,
    closeFailedPreSubmit: true,
    closeNeedsReviewAfterDiagnosis: true,
    submitted: true,
  };

  // 1. 点击「读取已打开帖文链接」刚为你打开浏览器（needs_user）：绝不能关窗闪退！
  const recoverOpened = decideAutoCloseBrowser({
    ...base,
    taskType: 'recover-link',
    taskStatus: 'needs_user',
    results: [],
  });
  assert.equal(recoverOpened.close, false, 'recover-link 在 needs_user 下必须保留浏览器窗口供用户点进帖文');
  assert.equal(recoverOpened.reason, 'needs-review');
  assert.deepEqual(recoverOpened.closePages, []);

  // 2. 点击「重新核查链接」未找到可确认链接（needs_user）：绝不能关窗闪退！
  const recheckNotFound = decideAutoCloseBrowser({
    ...base,
    taskType: 'recheck-link',
    taskStatus: 'needs_user',
    results: [],
  });
  assert.equal(recheckNotFound.close, false, 'recheck-link 未找到链接时必须保留浏览器供人工查看/手动回填');
  assert.equal(recheckNotFound.reason, 'needs-review');
  assert.deepEqual(recheckNotFound.closePages, []);

  // 3. recheck-link 失败（failed）同样不闪退
  const recheckFailed = decideAutoCloseBrowser({
    ...base,
    taskType: 'recheck-link',
    taskStatus: 'failed',
    results: [],
  });
  assert.equal(recheckFailed.close, false);
  assert.equal(recheckFailed.reason, 'failed');

  // 4. recover-link / recheck-link 成功回填到真实链接（succeeded）后仍按设置自动关闭
  const recoverOk = decideAutoCloseBrowser({
    ...base,
    taskType: 'recover-link',
    taskStatus: 'succeeded',
    results: [{ status: 'succeeded', link: 'https://www.facebook.com/permalink.php?story_fbid=pfbid01&id=61580026990078' }],
  });
  assert.equal(recoverOk.close, true);
  assert.equal(recoverOk.reason, 'ok');

  const recheckOk = decideAutoCloseBrowser({
    ...base,
    taskType: 'recheck-link',
    taskStatus: 'succeeded',
    results: [{ status: 'succeeded', link: 'https://www.facebook.com/permalink.php?story_fbid=pfbid01&id=61580026990078' }],
  });
  assert.equal(recheckOk.close, true);
  assert.equal(recheckOk.reason, 'ok');

  // 5. 自动排帖 publish 任务在诊断后关闭开关开启时仍保持 V8.1.11 原行为
  const publishNeedsReview = decideAutoCloseBrowser({
    ...base,
    taskType: 'publish',
    taskStatus: 'needs_user',
    results: [],
  });
  assert.equal(publishNeedsReview.close, true);
  assert.equal(publishNeedsReview.reason, 'ok');
});

test('V8.1.98 browser.cjs 结构防回归：学习 actingId、水合专页时间戳、彩底正文兜底、窗口前置与补发置顶留言', () => {
  const src = read('src/main/browser.cjs');
  assert.ok(src.includes('function learnPageActingIdFromUrl('), '应具备 learnPageActingIdFromUrl 辅助函数');
  assert.ok(src.includes('function readDetailFallbackCaption('), '应具备复用的 readDetailFallbackCaption 辅助函数');
  assert.ok(src.includes('async function runRecoveredPinnedComment('), '应具备核查回填后补发置顶留言的辅助函数');
  assert.ok(src.includes('const isPublishTask = taskType === \'publish\';'), 'decideAutoCloseBrowser 应限定诊断后关窗仅作用于 publish 任务');
  assert.match(src, /await page\.bringToFront\(\)\.catch\(\(\) => \{\}\);\r?\n\s+throw new UserActionError\('重新核查未找到可确认的帖文链接/, '重新核查未找到链接时应把浏览器窗口置前且不关闭');
});
