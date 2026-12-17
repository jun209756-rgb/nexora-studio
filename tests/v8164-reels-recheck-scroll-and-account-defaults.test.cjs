'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');
const {
  createBrowserService,
  reelsTabURLOf,
  videosTabURLOf,
  verifyReelDetailEvidence,
} = require('../src/main/browser.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V8.1.65: version, videosTabURLOf, truncated Reel caption matching, and UI controls', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.65');

  assert.equal(
    videosTabURLOf({ id: '900000000000101', actingId: '61500000000201' }),
    'https://www.facebook.com/profile.php?id=61500000000201&sk=videos'
  );
  assert.equal(
    videosTabURLOf({ id: '900000000000102', url: 'https://www.facebook.com/SampleKitchenPage' }),
    'https://www.facebook.com/samplekitchenpage/videos/'
  );

  // Truncated 22-char Reel overlay caption should verify when author matches
  const pageEntity = {
    id: '900000000000114',
    actingId: '61500000000202',
    url: 'https://www.facebook.com/profile.php?id=61500000000202',
    name: 'Synthetic Page Name',
    fbName: 'Sample Page Display',
  };
  const fullCaption = 'Please pause for one moment and read this warm blessing for your home and family today.';
  const truncatedMatch = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000202'],
    mainText: 'Sample Page Display\nPlease pause for one moment... More',
    pageEntity,
    caption: fullCaption,
    isBrandNewId: true,
  });
  assert.equal(truncatedMatch.verified, true);
  assert.equal(truncatedMatch.authorOk, true);
  assert.equal(truncatedMatch.captionOk, true);

  // Unrelated caption on same Page must still be rejected
  const mismatch = verifyReelDetailEvidence({
    mainLinks: ['https://www.facebook.com/profile.php?id=61500000000202'],
    mainText: 'Sample Page Display\nCompletely different story about baking bread... More',
    pageEntity,
    caption: fullCaption,
    isBrandNewId: true,
  });
  assert.equal(mismatch.verified, false);
  assert.equal(mismatch.captionOk, false);

  // UI checks in Publishing.jsx
  const pubSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(pubSrc.includes('verifiedHealthyBound'), 'SchedulePostModal should default to all verified healthy accounts');
  assert.ok(pubSrc.includes('全选健康号'), 'SchedulePostModal should provide quick select all healthy accounts');
  assert.ok(pubSrc.includes('手动回填链接'), 'needs_review rows should show explicit manual backfill button');
  assert.ok(pubSrc.includes('<Button variant="small" onClick={()=>setReEnableChecked('), 'select-all-grayed button should have visible bordered button variant');

  // Menu scanning fix in browser.cjs for group AI label
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(browserSrc.includes("page.locator('[role=\"menu\"]').last()"), 'findOptionButton should inspect popover [role="menu"] overlays');
  assert.ok(browserSrc.includes('collectMainReelCards('), 'browser.cjs should collect Reel cards with preview text across scrolls');
});

test('V8.1.65: recheckPublishedLink scrolls sk=reels_tab past >8 recorded Reels and recovers a 5-day-old Reel by caption', async () => {
  const dir = makeTempDir('nexora-v8164-recheck-');
  const store = await openStore({ dataDir: dir });
  let service = null;
  try {
    const domain = createDomain(store);
    domain.saveEntity('accounts', { id: 'acc_1', name: 'Synthetic Account', fbid: '61500000000999', status: 'verified' });
    domain.saveEntity('pages', {
      id: '900000000000301',
      actingId: '61500000000301',
      name: 'Synthetic Page',
      fbName: 'Synthetic Page FB',
      url: 'https://www.facebook.com/profile.php?id=61500000000301',
    });
    domain.setBindings('900000000000301', ['acc_1']);

    const targetCaption = 'Warm morning blessing for everyone reading this message right now.';
    const post = domain.saveEntity('posts', {
      foreign: targetCaption,
      drive: 'https://drive.google.com/file/d/1synthetic_reel_video_test_123456/view',
      publishMode: 'reels',
      mediaMime: 'video/mp4',
    });

    // Seed 10 newer already-recorded Reels so the target Reel sits at #11 (requires scrolling past top 8!)
    const olderTime = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const [job] = domain.createJobs({
      entries: [{ post: post.id, page: '900000000000301', target: '@page', account: 'acc_1' }],
      startAt: olderTime,
      intervalMinutes: 15,
    });

    const recordedReelIds = Array.from({ length: 10 }, (_, i) => String(777000000001 + i));
    const targetReelId = '777000000099';
    const otherPosts = recordedReelIds.map(rid => domain.saveEntity('posts', {
      foreign: `Other recorded reel ${rid}`,
      drive: `https://drive.google.com/file/d/1synthetic_other_${rid}/view`,
      publishMode: 'reels',
      mediaMime: 'video/mp4',
    }));
    for (let idx = 0; idx < recordedReelIds.length; idx++) {
      const rid = recordedReelIds[idx];
      domain.saveRecord({
        post: otherPosts[idx].id,
        page: '900000000000301',
        target: '@page',
        link: `https://www.facebook.com/reel/${rid}/`,
        manual: true,
      });
    }
    store.update('seed 5-day-old needs_review reels job', s => {
      const row = s.jobs.find(j => j.id === job.id);
      row.status = 'needs_review';
      row.submissionAttemptedAt = olderTime;
      row.publishMode = 'reels';
      row.assetMime = 'video/mp4';
    });

    // Fake Playwright context/page simulating:
    // - Timeline has no direct match
    // - sk=reels_tab shows 6 recorded Reels before scroll, then reveals 4 more recorded + targetReelId after scroll!
    // - /reel/777000000099/ shows matching Page author + truncated caption preview
    const fakePages = [];
    let reelsScrollCount = 0;
    const emptyLoc = { count: async () => 0, nth() { return this; }, first() { return this; }, last() { return this; }, isVisible: async () => false, locator() { return emptyLoc; } };
    const oneLoc = (extra = {}) => ({ count: async () => 1, nth() { return this; }, first() { return this; }, last() { return this; }, isVisible: async () => true, locator() { return emptyLoc; }, ...extra });
    const makeFakePage = () => {
      let currentUrl = 'https://www.facebook.com/';
      const pageObj = {
        url: () => currentUrl,
        isClosed: () => false,
        goto: async (url) => {
          currentUrl = url;
          if (url.includes('sk=reels_tab')) reelsScrollCount = 0;
        },
        bringToFront: async () => {},
        close: async () => {},
        keyboard: { press: async () => {} },
        locator: sel => sel === 'body' ? oneLoc({ innerText: async () => 'Synthetic Page FB' }) : sel === SELECTORS.authenticated ? oneLoc() : emptyLoc,
        evaluate: async (fn) => {
          const src = String(fn || '');
          // Scroll simulation on sk=reels_tab
          if (src.includes('window.scrollTo')) {
            if (currentUrl.includes('sk=reels_tab')) reelsScrollCount++;
            return;
          }
          // collectMainReelCards simulation
          if (src.includes('a[href*="/reel/"]')) {
            if (!currentUrl.includes('sk=reels_tab')) return [];
            const batch1 = recordedReelIds.slice(0, 6).map(id => ({
              id,
              url: `https://www.facebook.com/reel/${id}/`,
              text: `Old recorded reel ${id}`,
            }));
            if (reelsScrollCount === 0) return batch1;
            const batch2 = [
              ...batch1,
              ...recordedReelIds.slice(6).map(id => ({
                id,
                url: `https://www.facebook.com/reel/${id}/`,
                text: `Old recorded reel ${id}`,
              })),
              {
                id: targetReelId,
                url: `https://www.facebook.com/reel/${targetReelId}/`,
                text: 'Warm morning blessing for everyone...',
              },
            ];
            return batch2;
          }
          // inspectOpenedReelPage simulation
          if (src.includes('textParts.join')) {
            if (currentUrl.includes(targetReelId)) {
              return {
                mainLinks: ['https://www.facebook.com/profile.php?id=61500000000301'],
                mainText: 'Synthetic Page FB\nWarm morning blessing for everyone... More',
              };
            }
            return { mainLinks: [], mainText: '' };
          }
          // articleScan / feed scan simulation
          return {
            articles: [],
            hasFeed: true,
            confirmationLinks: [],
            pendingApproval: false,
            canonical: '',
            currentURL: currentUrl,
          };
        },
      };
      fakePages.push(pageObj);
      return pageObj;
    };

    const fakeContext = {
      pages: () => fakePages,
      newPage: async () => makeFakePage(),
      setDefaultTimeout: () => {},
      cookies: async () => [
        { name: 'c_user', value: '61500000000999' },
        { name: 'i_user', value: '61500000000301' },
      ],
      close: async () => {},
      on: () => {},
    };

    service = createBrowserService({
      store,
      domain,
      vault: { getAccount: async () => ({}), redact: String },
      media: {},
      logger: { info() {}, warn() {}, error() {}, clean: String },
      dataDir: dir,
      sleep: async () => {},
      launchContext: async () => fakeContext,
    });

    const queued = service.recheckLink(job.id);
    const done = await service.waitForTask(queued.taskId);
    assert.equal(done.status, 'succeeded', `Expected recheck to succeed, got: ${done.status} (${done.message})`);
    assert.ok(reelsScrollCount >= 1, 'Should have scrolled sk=reels_tab to discover older unrecorded Reel');

    const updatedJob = store.read().jobs.find(j => j.id === job.id);
    assert.equal(updatedJob.status, 'posted');
    assert.equal(updatedJob.link, `https://www.facebook.com/reel/${targetReelId}/`);
    assert.ok(
      store.read().records.some(r => r.link === `https://www.facebook.com/reel/${targetReelId}/`),
      'Verified Reel link must be persisted into records'
    );
  } finally {
    if (service) await service.close().catch(() => {});
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
