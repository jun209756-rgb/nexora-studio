const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const {
  VIDEO_PROCESSING_NOTICE_RE,
  parseRelativeAgeMinutes,
  isPostFreshForSubmit,
  articleLinkAgeMinutes,
  videoVerificationCandidates,
  publishedEvidence,
  cleanPublishedLink,
} = require('../src/main/browser-selectors.cjs');
const {
  VIDEO_FETCH_LINK_ATTEMPTS,
  VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS,
} = require('../src/main/browser.cjs');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, SETTINGS } = require('../src/main/domain.cjs');

test('V8.1.55: version and video processing timeout constants', () => {
  assert.equal(pkg.version, '8.1.55');
  assert.equal(VIDEO_FETCH_LINK_ATTEMPTS, 480);
  assert.equal(VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS, 900000);
});

test('V8.1.55: VIDEO_PROCESSING_NOTICE_RE detects Chinese/English/Serbian Facebook banners accurately', () => {
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('正在处理视频'));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('正在处理视频，处理完毕后，我们会给你发送通知，帖子即可查看。'));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('正在處理影片，處理完成後會通知你'));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test("Processing your video. We'll let you know when your video is ready to view."));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('Your video is still being processed'));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('Obrada videa u toku'));
  assert.ok(VIDEO_PROCESSING_NOTICE_RE.test('Обрада видеа'));
  assert.equal(VIDEO_PROCESSING_NOTICE_RE.test('今天拍了一段很有趣的视频分享给大家'), false);
  assert.equal(VIDEO_PROCESSING_NOTICE_RE.test('Hello group members'), false);
});

test('V8.1.55: parseRelativeAgeMinutes and isPostFreshForSubmit reject stale posts while allowing long-video delays', () => {
  assert.equal(parseRelativeAgeMinutes('刚刚'), 0);
  assert.equal(parseRelativeAgeMinutes('Just now'), 0);
  assert.equal(parseRelativeAgeMinutes('30秒'), 0);
  assert.equal(parseRelativeAgeMinutes('3分钟'), 3);
  assert.equal(parseRelativeAgeMinutes('37分钟'), 37);
  assert.equal(parseRelativeAgeMinutes('2小时'), 120);
  assert.equal(parseRelativeAgeMinutes('2h'), 120);
  assert.equal(parseRelativeAgeMinutes('昨天 14:20'), 1440);
  assert.equal(parseRelativeAgeMinutes('Yesterday at 10:00'), 1440);
  assert.equal(parseRelativeAgeMinutes('3天'), 4320);
  assert.equal(parseRelativeAgeMinutes('12月3日'), 1440);
  assert.equal(parseRelativeAgeMinutes(''), null);

  // Submitted 45s ago: 37m old post MUST be rejected, 1m post accepted
  assert.equal(isPostFreshForSubmit(37, 45000), false);
  assert.equal(isPostFreshForSubmit(120, 45000), false);
  assert.equal(isPostFreshForSubmit(1, 45000), true);
  assert.equal(isPostFreshForSubmit(0, 45000), true);

  // Long video submitted 10 minutes ago: 11m old post accepted (10 + 3 grace = 13m), 37m still rejected
  assert.equal(isPostFreshForSubmit(11, 10 * 60 * 1000), true);
  assert.equal(isPostFreshForSubmit(37, 10 * 60 * 1000), false);
});

test('V8.1.55: videoVerificationCandidates rejects captioned posts when requireCaptionless=true and rejects stale timestamps', () => {
  const page = { id: '900000000000101', name: 'Synthetic Page Alpha', url: 'https://www.facebook.com/900000000000101' };
  const job = { target: '900000000000202', targetAliases: [] };

  const staleLink = 'https://www.facebook.com/groups/900000000000202/posts/900000000000301/';
  const captionedLink = 'https://www.facebook.com/groups/900000000000202/posts/900000000000302/';
  const freshVideoLink = 'https://www.facebook.com/groups/900000000000202/posts/900000000000303/';

  const scan = {
    articles: [
      {
        authorLinks: ['https://www.facebook.com/900000000000101'],
        authorNames: ['Synthetic Page Alpha'],
        links: [staleLink],
        postLinks: [staleLink],
        postLinkAges: [{ link: staleLink, ageMinutes: 37 }],
        recent: true,
        hasVideo: true,
        body: '',
      },
      {
        authorLinks: ['https://www.facebook.com/900000000000101'],
        authorNames: ['Synthetic Page Alpha'],
        links: [captionedLink],
        postLinks: [captionedLink],
        postLinkAges: [{ link: captionedLink, ageMinutes: 1 }],
        recent: true,
        hasVideo: true,
        body: 'This is a completely different post with a long caption that should never be picked for a captionless video.',
      },
      {
        authorLinks: ['https://www.facebook.com/900000000000101'],
        authorNames: ['Synthetic Page Alpha'],
        links: [freshVideoLink],
        postLinks: [freshVideoLink],
        postLinkAges: [{ link: freshVideoLink, ageMinutes: 9 }],
        recent: true,
        hasVideo: true,
        body: '',
      },
    ],
  };

  assert.equal(articleLinkAgeMinutes(scan.articles[0], staleLink), 37);
  assert.equal(articleLinkAgeMinutes(scan.articles[2], freshVideoLink), 9);

  // With maxAgeMinutes=5: 9m video is too old (still waiting / wrong post)
  const tooStrict = videoVerificationCandidates({ scan, job, page, beforeLinks: [], maxAgeMinutes: 5, requireCaptionless: true });
  assert.equal(tooStrict.length, 0);

  // With maxAgeMinutes=13 (e.g. after 10m transcoding): ONLY freshVideoLink matches; staleLink (37m) & captionedLink (long body) rejected!
  const matched = videoVerificationCandidates({ scan, job, page, beforeLinks: [], maxAgeMinutes: 13, requireCaptionless: true });
  assert.equal(matched.length, 1);
  assert.equal(matched[0].link, freshVideoLink);
});

test('V8.1.55: publishedEvidence enforces maxAgeMinutes freshness filter and surfaces videoProcessing flag', () => {
  const page = { id: '900000000000101', name: 'Synthetic Page Alpha', url: 'https://www.facebook.com/900000000000101' };
  const job = { target: '900000000000202', targetAliases: [] };
  const caption = 'Unique video caption for V8.1.55 freshness test';
  const oldLink = 'https://www.facebook.com/groups/900000000000202/posts/900000000000401/?__cft__[0]=abc&__tn__=xyz';
  const newLink = 'https://www.facebook.com/groups/900000000000202/posts/900000000000402/';

  const staleScan = {
    videoProcessing: true,
    videoProcessingText: '正在处理视频',
    articles: [
      {
        authorLinks: ['https://www.facebook.com/900000000000101'],
        authorNames: ['Synthetic Page Alpha'],
        links: [oldLink],
        postLinks: [oldLink],
        postLinkAges: [{ link: oldLink, ageMinutes: 180 }],
        recent: false,
        hasVideo: true,
        body: caption,
      },
    ],
  };

  const evStale = publishedEvidence({ beforeLinks: [], after: staleScan, job, page, caption, confirmationLinks: [], maxAgeMinutes: 5 });
  assert.equal(evStale.link, '');
  assert.equal(evStale.counts.staleLinks, 1);
  assert.equal(evStale.counts.videoProcessing, true);

  const freshScan = {
    videoProcessing: false,
    articles: [
      {
        authorLinks: ['https://www.facebook.com/900000000000101'],
        authorNames: ['Synthetic Page Alpha'],
        links: [newLink],
        postLinks: [newLink],
        postLinkAges: [{ link: newLink, ageMinutes: 2 }],
        recent: true,
        hasVideo: true,
        body: caption,
      },
    ],
  };

  const evFresh = publishedEvidence({ beforeLinks: [oldLink], after: freshScan, job, page, caption, confirmationLinks: [], maxAgeMinutes: 5 });
  assert.equal(cleanPublishedLink(evFresh.link), newLink);
});

test('V8.1.55: domain supports global defaultFbAiLabel / defaultWhatsappButton and setPostFlags({ all: true })', async () => {
  assert.ok(SETTINGS.has('defaultFbAiLabel'));
  assert.ok(SETTINGS.has('defaultWhatsappButton'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8152-'));
  let store = null;
  try {
    store = await openStore({ dataDir: dir });
    const domain = createDomain(store);

    // Defaults start off
    assert.equal(store.read().settings.defaultFbAiLabel, false);
    assert.equal(store.read().settings.defaultWhatsappButton, false);

    // Existing post created before global toggle
    const p1 = domain.saveEntity('posts', { foreign: 'Post One Caption' });
    assert.equal(p1.fbAiLabel, false);
    assert.equal(p1.whatsappButton, false);

    // One-click global settings ON
    const savedSettings = domain.saveSettings({ defaultFbAiLabel: true, defaultWhatsappButton: true });
    assert.equal(savedSettings.defaultFbAiLabel, true);
    assert.equal(savedSettings.defaultWhatsappButton, true);

    // New post automatically inherits global defaults
    const p2 = domain.saveEntity('posts', { foreign: 'Post Two Caption' });
    assert.equal(p2.fbAiLabel, true);
    assert.equal(p2.whatsappButton, true);

    // Explicit false override is still respected
    const p3 = domain.saveEntity('posts', { foreign: 'Post Three Caption', fbAiLabel: false, whatsappButton: false });
    assert.equal(p3.fbAiLabel, false);
    assert.equal(p3.whatsappButton, false);

    // All-library one-click batch flag update flips all 3 posts
    const allRes = domain.setPostFlags({ all: true, patch: { fbAiLabel: true, whatsappButton: true } });
    assert.equal(allRes.all, true);
    assert.equal(allRes.updatedCount, 3);
    assert.ok(store.read().posts.every(p => p.fbAiLabel === true && p.whatsappButton === true));

    // One-click batch OFF flips all 3 posts off
    const offRes = domain.setPostFlags({ all: true, patch: { fbAiLabel: false, whatsappButton: false } });
    assert.equal(offRes.updatedCount, 3);
    assert.ok(store.read().posts.every(p => p.fbAiLabel === false && p.whatsappButton === false));

    // Legacy contract preserved: ids=[] without all:true still throws
    assert.throws(() => domain.setPostFlags({ ids: [], patch: { fbAiLabel: true } }), /请先选择帖文/);
  } finally {
    try { store?.close?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V8.1.55: browser.cjs fixes probeGroupVideoSources ReferenceError, hardens recheckPublishedLink, AI label & group WhatsApp ignore', () => {
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');

  // 1) probeGroupVideoSources accepts learnGroupAliases parameter and guards before calling
  assert.ok(browserSrc.includes('learnGroupAliases = null, maxAgeMinutes = 15, videoProcessingObserved = false'));
  assert.ok(browserSrc.includes("if (typeof learnGroupAliases === 'function') learnGroupAliases(probeScan);"));
  // Ensure no unguarded `learnGroupAliases(probeScan)` remains
  assert.equal(/\n\s+learnGroupAliases\(probeScan\);/.test(browserSrc), false);

  // 2) Notifications read-only probe is wired for video processing completion
  assert.ok(browserSrc.includes('async function probeNotificationsForPublishedPost'));
  assert.ok(browserSrc.includes('https://www.facebook.com/notifications/'));
  assert.ok(browserSrc.includes('VIDEO_PROCESSING_EXTENDED_TIMEOUT_MS'));

  // 3) preSubmitBaselineLinks persisted before submit and excluded in recheckPublishedLink
  assert.ok(browserSrc.includes('preSubmitBaselineLinks'));
  assert.ok(browserSrc.includes('recheckExcludeLinks'));
  assert.ok(browserSrc.includes('recheckMaxAgeMinutes'));
  // Ensure recheckPublishedLink normalizes via cleanPublishedLink
  assert.ok(browserSrc.includes('link=cleanPublishedLink(evidence.link)'));

  // 4) AI label & WhatsApp group-ignore wiring + editor restore safety net
  assert.ok(browserSrc.includes('restoreComposerEditor'));
  assert.ok(browserSrc.includes("isGroup ? 'ignored-group'"));
  assert.ok(browserSrc.includes('liveSettings.defaultFbAiLabel === true'));
  assert.ok(browserSrc.includes('liveSettings.defaultWhatsappButton === true'));
  assert.ok(browserSrc.includes('关闭浏览器超时 (20 秒)。'));

  // 5) V8.1.55: Library selection batch buttons are kept; top GlobalPublishFlagsBar is removed; group WhatsApp ignore is silent
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const setSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Settings.jsx'), 'utf8');
  assert.equal(pubSrc.includes('GlobalPublishFlagsBar'), false);
  assert.equal(pubSrc.includes('一键发布开关'), false);
  assert.equal(pubSrc.includes('小组帖文无 WhatsApp 按钮时自动忽略'), false);
  assert.ok(pubSrc.includes('所选开启 AI 标签'));
  assert.ok(pubSrc.includes('所选开启 WhatsApp'));
  assert.ok(browserSrc.includes("out.whatsapp !== 'ignored-group' && out.whatsapp !== 'not-available-skipped'"));
  assert.ok(setSrc.includes('defaultFbAiLabel'));
  assert.ok(setSrc.includes('defaultWhatsappButton'));
});
