'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { comparableCaption, captionsMatch, captionsMatchForPublished } = require('../src/main/caption.cjs');
const { publishedEvidence, videoVerificationCandidates, pendingPostCandidates } = require('../src/main/browser-selectors.cjs');
const {
  assessComposerUploadState,
  waitForComposerUploadState,
  VIDEO_UPLOAD_TIMEOUT_MS,
  VIDEO_SUBMIT_READY_TIMEOUT_MS,
  VIDEO_FETCH_LINK_ATTEMPTS,
} = require('../src/main/browser.cjs');

const ROOT = path.resolve(__dirname, '..');

test('V8.1.46: package version is 8.1.46 and bound to public GitHub release repo', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.53');
  assert.equal(pkg.nexoraUpdate?.repo, 'jun209756-rgb/nexora-studio-releases');
});

test('V8.1.46: video upload, submit-ready, and post-submit link timeouts are extended to 8 minutes', () => {
  assert.equal(VIDEO_UPLOAD_TIMEOUT_MS, 480000);
  assert.equal(VIDEO_SUBMIT_READY_TIMEOUT_MS, 480000);
  assert.equal(VIDEO_FETCH_LINK_ATTEMPTS, 480);
});

test('V8.1.46: captionsMatchForPublished matches Facebook feed-truncated long captions while rejecting unrelated or short text', () => {
  const fullCaption = 'Domaći recept koji miriše na detinjstvo: hrskava kora, mekano testo i bogati nadev koji svi u kući obožavaju! Pripremite ga za svega pola sata i podelite sa prijateljima koji vole tradicionalnu domaću kuhinju. Pogledajte ceo video i napišite u komentaru da li i vi pravite ovako svaki vikend!';
  assert.ok(comparableCaption(fullCaption).length > 250);

  // Exact match
  assert.equal(captionsMatch(fullCaption, fullCaption), true);
  assert.equal(captionsMatchForPublished(fullCaption, fullCaption), true);

  // Truncated in group feed with "... 查看更多", "... See more", "… Prikaži više", or bare 172-char prefix (replays job_a04c9e89)
  const prefix172 = fullCaption.slice(0, 172);
  assert.equal(captionsMatchForPublished(prefix172 + '… 查看更多', fullCaption), true);
  assert.equal(captionsMatchForPublished(prefix172 + '... See more', fullCaption), true);
  assert.equal(captionsMatchForPublished(prefix172 + '… Prikaži više', fullCaption), true);
  assert.equal(captionsMatchForPublished(prefix172, fullCaption), true);

  // Still rejects short prefixes (< 40 chars), modified text, or unrelated posts
  assert.equal(captionsMatchForPublished(fullCaption.slice(0, 25) + '... See more', fullCaption), false);
  assert.equal(captionsMatchForPublished('Different caption ' + fullCaption.slice(20, 172) + '... See more', fullCaption), false);
  assert.equal(captionsMatchForPublished('', fullCaption), false);
  assert.equal(captionsMatchForPublished(fullCaption, ''), false);
});

test('V8.1.46: publishedEvidence confirms group video post with truncated caption (replays job_a04c9e89)', () => {
  const fullCaption = 'Domaći recept koji miriše na detinjstvo: hrskava kora, mekano testo i bogati nadev koji svi u kući obožavaju! Pripremite ga za svega pola sata i podelite sa prijateljima koji vole tradicionalnu domaću kuhinju. Pogledajte ceo video i napišite u komentaru da li i vi pravite ovako svaki vikend!';
  const newLink = 'https://www.facebook.com/groups/900000000000117/posts/9000000000000116/';
  const oldLink = 'https://www.facebook.com/groups/900000000000117/posts/9000000000000117/';

  const job = { target: '900000000000117', targetAliases: ['900000000000117'] };
  const page = { id: '9000000000000118', actingId: '61500000000109', fbName: 'Naša Demo Kuhinja' };

  const after = {
    currentURL: 'https://www.facebook.com/groups/900000000000117/',
    hasFeed: true,
    pendingApproval: false,
    articles: [
      {
        index: 0,
        authorLinks: ['https://www.facebook.com/profile.php?id=61500000000109'],
        authorNames: ['Naša Demo Kuhinja'],
        postLinks: [newLink],
        recentPostLinks: [newLink],
        links: ['https://www.facebook.com/profile.php?id=61500000000109', newLink, 'https://www.facebook.com/watch/?v=12345'],
        body: fullCaption.slice(0, 172) + '… 查看更多',
        hasVideo: true,
        images: [],
      },
      {
        index: 1,
        authorLinks: ['https://www.facebook.com/profile.php?id=61500000000109'],
        authorNames: ['Naša Demo Kuhinja'],
        postLinks: [oldLink],
        recentPostLinks: [],
        links: [oldLink],
        body: '',
        hasVideo: false,
        images: ['https://scontent.fbcdn.net/v/old.jpg'],
      },
    ],
  };

  const ev = publishedEvidence({ beforeLinks: [oldLink], after, job, page, caption: fullCaption, confirmationLinks: [] });
  assert.equal(ev.link, newLink);
  assert.equal(ev.method, 'author-exact-caption-new-header-link');

  const cands = pendingPostCandidates({ scan: after, job, page, beforeLinks: [oldLink] });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].link, newLink);
  assert.equal(cands[0].hasVideo, true);
});

test('V8.1.46: videoVerificationCandidates matches unique new recent group video post for captionless video', () => {
  const newLink = 'https://www.facebook.com/groups/900000000000108/posts/1999000111222333/';
  const oldLink = 'https://www.facebook.com/groups/900000000000108/posts/9000000000000119/';
  const job = { target: '900000000000108', targetAliases: ['900000000000108'] };
  const page = { id: '9000000000000118', actingId: '61500000000109', fbName: 'Naša Demo Kuhinja' };

  const scan = {
    pendingApproval: false,
    articles: [
      {
        authorLinks: ['https://www.facebook.com/groups/900000000000108/user/61500000000109/'],
        authorNames: ['Naša Demo Kuhinja'],
        postLinks: [newLink],
        recentPostLinks: [newLink],
        links: [newLink, 'https://www.facebook.com/reel/999888777'],
        hasVideo: true,
      },
      {
        authorLinks: ['https://www.facebook.com/groups/900000000000108/user/61500000000109/'],
        authorNames: ['Naša Demo Kuhinja'],
        postLinks: [oldLink],
        recentPostLinks: [oldLink],
        links: [oldLink],
        hasVideo: true,
      },
      {
        authorLinks: ['https://www.facebook.com/profile.php?id=999999999'],
        authorNames: ['Other User'],
        postLinks: ['https://www.facebook.com/groups/900000000000108/posts/1999000111222999/'],
        recentPostLinks: ['https://www.facebook.com/groups/900000000000108/posts/1999000111222999/'],
        links: ['https://www.facebook.com/watch/?v=1'],
        hasVideo: true,
      },
    ],
  };

  const cands = videoVerificationCandidates({ scan, job, page, beforeLinks: [oldLink] });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].link, newLink);
});

test('V8.1.46: video upload wait does NOT false-ready in 122ms on existing composer icons and waits for video preview + progress end', async () => {
  // Replays the exact 122ms false-ready bug: 5 composer icons already present, videoCount=0, mediaPreviewCount=0
  const early = assessComposerUploadState({
    imageCount: 5,
    minImages: 1,
    hasProgress: false,
    elapsedMs: 122,
    timeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
    isVideo: true,
    videoCount: 0,
    mediaPreviewCount: 0,
    baselineVideoCount: 0,
    baselinePreviewCount: 0,
  });
  assert.equal(early.state, 'uploading');

  // Video preview mounted, but still uploading (hasProgress=true) -> uploading
  const uploading = assessComposerUploadState({
    imageCount: 6,
    minImages: 1,
    hasProgress: true,
    elapsedMs: 45000,
    timeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
    isVideo: true,
    videoCount: 1,
    mediaPreviewCount: 1,
    baselineVideoCount: 0,
    baselinePreviewCount: 0,
  });
  assert.equal(uploading.state, 'uploading');

  // Video preview mounted and progress ended after settle window -> ready
  const ready = assessComposerUploadState({
    imageCount: 6,
    minImages: 1,
    hasProgress: false,
    elapsedMs: 46000,
    timeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
    isVideo: true,
    videoCount: 1,
    mediaPreviewCount: 1,
    baselineVideoCount: 0,
    baselinePreviewCount: 0,
  });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.ok, true);

  // Full polling simulation with fake clock across 3 steps
  let step = 0;
  let now = 0;
  const fakeDialog = {
    async evaluate() {
      step++;
      if (step === 1) return { imageCount: 5, videoCount: 0, mediaPreviewCount: 0, hasProgress: false, text: '' };
      if (step === 2) return { imageCount: 6, videoCount: 1, mediaPreviewCount: 1, hasProgress: true, text: '正在上传视频 55%' };
      return { imageCount: 6, videoCount: 1, mediaPreviewCount: 1, hasProgress: false, text: '' };
    },
  };
  const res = await waitForComposerUploadState(fakeDialog, {
    timeoutMs: VIDEO_UPLOAD_TIMEOUT_MS,
    isVideo: true,
    baselineVideoCount: 0,
    baselinePreviewCount: 0,
    pollMs: 1000,
    sleep: async ms => { now += ms; },
    clock: () => now,
  });
  assert.equal(res.state, 'ready');
  assert.equal(res.ok, true);
  assert.equal(step, 3);
  assert.ok(now >= 2000);
});

test('V8.1.46: browser.cjs wires non-destructive group video probe, chronological & member-activity views, and expandSeeMoreInPage', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(src.includes('VIDEO_UPLOAD_TIMEOUT_MS'));
  assert.ok(src.includes('VIDEO_SUBMIT_READY_TIMEOUT_MS'));
  assert.ok(src.includes('VIDEO_FETCH_LINK_ATTEMPTS'));
  assert.ok(src.includes('probeGroupVideoSources'));
  assert.ok(src.includes('sorting_setting=CHRONOLOGICAL'));
  assert.ok(src.includes('expandSeeMoreInPage'));
  assert.ok(src.includes('captionsMatchForPublished'));
});
