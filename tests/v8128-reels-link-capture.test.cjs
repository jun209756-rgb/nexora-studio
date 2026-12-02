const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  extractCreatedReelLinkFromGraphql,
  reelsTabURLOf,
  verifyReelDetailEvidence,
} = require('../src/main/browser.cjs');

test('V8.1.28: extractCreatedReelLinkFromGraphql ONLY accepts create/publish mutations and rejects feed/grid queries', () => {
  const sampleBody = '{"data":{"fb_shorts_create":{"url":"https:\\/\\/www.facebook.com\\/reel\\/9988776655443322\\/"}}}';

  // Real create mutation -> accepted
  assert.equal(
    extractCreatedReelLinkFromGraphql('fb_api_req_friendly_name=FBShortsCreateMutation&doc_id=123', sampleBody, new Set()),
    'https://www.facebook.com/reel/9988776655443322/'
  );
  assert.equal(
    extractCreatedReelLinkFromGraphql('av=1&fb_api_req_friendly_name=ComposerStoryCreateMutation', sampleBody, new Set()),
    'https://www.facebook.com/reel/9988776655443322/'
  );

  // Already existing old Reel ID -> rejected!
  assert.equal(
    extractCreatedReelLinkFromGraphql('fb_api_req_friendly_name=FBShortsCreateMutation', sampleBody, new Set(['9988776655443322'])),
    ''
  );

  // Home feed / Reels tab / recommended feed queries (V8.1.27 bug!) -> MUST BE REJECTED!
  for (const queryName of [
    'CometHomeFeedReelsQuery',
    'FBShortsProfileGridQuery',
    'FBShortsFeedUnitPaginationQuery',
    'ReelsTabListQuery',
    'FBShortsViewerChainingQuery',
    'ProfileCometTimelineFeedRefetchQuery',
    '',
  ]) {
    assert.equal(
      extractCreatedReelLinkFromGraphql('fb_api_req_friendly_name=' + queryName, sampleBody, new Set()),
      '',
      `must reject read query "${queryName}"`
    );
  }
});

test('V8.1.28: reelsTabURLOf builds exact profile reels_tab or page reels URL', () => {
  assert.equal(
    reelsTabURLOf({ id: '900000000000114', actingId: '61500000000103', url: 'https://www.facebook.com/profile.php?id=61500000000103' }),
    'https://www.facebook.com/profile.php?id=61500000000103&sk=reels_tab'
  );
  assert.equal(
    reelsTabURLOf({ id: '900000000000112', url: 'https://www.facebook.com/profile.php?id=61500000000105' }),
    'https://www.facebook.com/profile.php?id=61500000000105&sk=reels_tab'
  );
  assert.equal(
    reelsTabURLOf({ id: '1234567890', url: 'https://www.facebook.com/MyBrandPage' }),
    'https://www.facebook.com/mybrandpage/reels/'
  );
});

test('V8.1.28: verifyReelDetailEvidence rejects stranger reels and old reels with wrong caption', () => {
  const pageEntity = {
    id: '900000000000114',
    actingId: '61500000000103',
    url: 'https://www.facebook.com/profile.php?id=61500000000103',
    name: '奥斯特罗格下方的寂静之光',
    fbName: 'Тиха светлост испод Острога',
  };
  const postedCaption = 'Kada stigneš dovde, zastani, pobožno se prekrsti i izgovori ove reči iz dubine srca za mir u domu.';

  // 1. Exact new Reel: same Page author + matching caption (even if truncated around 40 chars on player) -> VERIFIED!
  const good = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000103'],
    mainText: 'Тиха светлост испод Острога\nKada stigneš dovde, zastani, pobožno se prekrsti i izgovori...',
    pageEntity,
    caption: postedCaption,
    isBrandNewId: true,
  });
  assert.equal(good.verified, true);
  assert.equal(good.authorOk, true);
  assert.equal(good.captionOk, true);

  // 2. Old Reel from SAME Page with DIFFERENT caption (V8.1.27 Job 1 bug!) -> REJECTED!
  const oldSamePage = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000103'],
    mainText: 'Тиха светлост испод Острога\nSveta Petka moli se za nas svakog dana.',
    pageEntity,
    caption: postedCaption,
    isBrandNewId: false,
  });
  assert.equal(oldSamePage.verified, false);
  assert.equal(oldSamePage.authorOk, true);
  assert.equal(oldSamePage.captionOk, false);

  // 3. Stranger Reel from Home Feed (V8.1.27 Job 2 bug!) -> REJECTED!
  const stranger = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=99999999999999'],
    mainText: 'Some Other Page\nRandom unrelated video',
    pageEntity,
    caption: postedCaption,
    isBrandNewId: true,
  });
  assert.equal(stranger.verified, false);
  assert.equal(stranger.authorOk, false);
  assert.equal(stranger.captionOk, false);

  // 4. Captionless Reel requires BOTH authorOk AND brand-new ID (not in pre-publish baseline)
  const noCapOld = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000103'],
    mainText: 'Тиха светлост испод Острога',
    pageEntity,
    caption: '',
    isBrandNewId: false,
  });
  assert.equal(noCapOld.verified, false);
  const noCapNew = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000103'],
    mainText: 'Тиха светлост испод Острога',
    pageEntity,
    caption: '',
    isBrandNewId: true,
  });
  assert.equal(noCapNew.verified, true);
});

test('V8.1.28: browser.cjs collects pre-publish Reels baseline and verifies opened Reel before saving', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'browser.cjs'), 'utf8');
  assert.ok(src.includes('Reels 发布前已有链接基线'), 'must capture pre-publish Page Reels baseline');
  assert.ok(src.includes('extractCreatedReelLinkFromGraphql('), 'must filter GraphQL strictly to create mutations');
  assert.ok(src.includes('verifyCandidateReel('), 'must open and verify candidate Reel before saving');
  assert.ok(src.includes('expandReelCaptionIfTruncated('), 'must expand truncated Reel caption before verifying');
  assert.ok(src.includes('专页 Reels 列表'), 'Reels display check must inspect Page Reels tab');
});
