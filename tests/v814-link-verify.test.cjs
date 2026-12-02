'use strict';
// V8.1.4 link verification: relaxed pixel gates (Facebook WebP
// recompression), unified detail-page author check, baseline recent
// filtering, and a recheck-link flow that never republishes.
const test = require('node:test'), assert = require('node:assert/strict');
const {createDomain, validateState, defaultState} = require('../src/main/domain.cjs');
const {pageAuthorMatches} = require('../src/main/browser-identity.cjs');
const {pendingPostCandidates, mergeArticleScans} = require('../src/main/browser-selectors.cjs');
const {compareImagePixels} = require('../src/main/image-tools.cjs');
const {createBrowserService} = require('../src/main/browser.cjs');

const job = {target: '777', page: '111'};
const page = {id: '111', url: 'https://facebook.com/MyActualPage'};
const image = 'https://scontent.fbcdn.net/fixture.png';
const fresh = 'https://www.facebook.com/groups/777/posts/101/';
const staleA = 'https://www.facebook.com/groups/777/posts/100/';
const staleB = 'https://www.facebook.com/groups/777/posts/99/';
const article = (link, author, recent) => ({authorLinks: [author], postLinks: [link], links: [link], recentPostLinks: recent ? [link] : [], images: [image], body: ''});

// --- Pixel gates (image-tools.cjs) ---------------------------------------
// Same builder as tests/v809-media-review.test.cjs, plus a per-pixel patch.
function bitmap(seed = 0, offset = 0, {width = 640, height = 640, alpha = 255, flat = false} = {}, patch = null) {
  const b = Buffer.alloc(256 * 256 * 4);
  for (let i = 0; i < b.length; i += 4) {
    const pixel = i / 4;
    let v = flat ? 80 : ((pixel * 13 + seed) % 200) + 20;
    v = Math.max(0, Math.min(255, v + offset + (patch ? patch(pixel) : 0)));
    b[i] = v; b[i + 1] = v; b[i + 2] = v; b[i + 3] = alpha;
  }
  return {isEmpty: () => false, getSize: () => ({width, height}), resize: () => ({toBitmap: () => b})};
}

test('V8.1.4 pixels: the logged WebP case (meanDiff≈4.13, outlier≈0.09) passes tier 1', () => {
  // Base shift 4 plus a larger shift on every 11th pixel, mirroring the
  // 2026-11-28 runs: meanDiff≈4.13, outlierFraction≈0.06-0.09, maxTile≈8.7.
  // The old gate (meanDiff<=3.5, outlier<=0.05) rejected exactly this post.
  const result = compareImagePixels(bitmap(), bitmap(0, 4, {}, pixel => (pixel % 11 === 0 ? 20 : 0)));
  assert.equal(result.matched, true);
  assert.equal(result.matchTier, 'strict-pixel-match');
  assert.ok(result.meanDiff > 3.5, 'meanDiff ' + result.meanDiff + ' must exceed the old 3.5 gate');
  assert.ok(result.outlierFraction > 0.05, 'outlierFraction ' + result.outlierFraction + ' must exceed the old 0.05 gate');
  assert.equal(result.aspectDiff, 0);
});

test('V8.1.4 pixels: a near match (meanDiff 9) is flagged for tier-2 confirmation, not rejected outright', () => {
  const result = compareImagePixels(bitmap(), bitmap(0, 9));
  assert.equal(result.matched, false);
  assert.equal(result.nearMatch, true);
  assert.equal(result.matchTier, 'pixel-near-match');
  assert.equal(result.reason, 'pixel-near-match');
  assert.ok(result.meanDiff > 8 && result.meanDiff <= 10);
});

test('V8.1.4 pixels: meanDiff above 10 is still rejected', () => {
  for (const offset of [11, 73]) {
    const result = compareImagePixels(bitmap(), bitmap(0, offset));
    assert.equal(result.matched, false, 'offset ' + offset);
    assert.equal(result.nearMatch, false, 'offset ' + offset);
    assert.equal(result.reason, 'pixel-difference', 'offset ' + offset);
    assert.ok(result.meanDiff > 10, 'offset ' + offset + ': meanDiff ' + result.meanDiff);
  }
});

// --- Unified detail-page author check (browser-identity.cjs) -------------
const tumanePage = {id: '106030242480926', actingId: '100092016173950', url: 'https://www.facebook.com/Saintvasilije02', fbName: 'Манастир Тумане у мом срцу'};

test('V8.1.4 author: detail check accepts stored ID, acting ID, slug, and display name', () => {
  assert.equal(pageAuthorMatches({authorLinks: ['https://www.facebook.com/profile.php?id=106030242480926']}, tumanePage), true, 'stored Page ID');
  assert.equal(pageAuthorMatches({authorLinks: ['https://www.facebook.com/groups/836719512515487/user/100092016173950/']}, tumanePage), true, 'acting profile ID');
  assert.equal(pageAuthorMatches({authorLinks: ['https://www.facebook.com/Saintvasilije02']}, tumanePage), true, 'vanity slug');
  assert.equal(pageAuthorMatches({authorLinks: [], authorNames: ['Манастир Тумане у мом срцу']}, tumanePage), true, 'Facebook display name');
  assert.equal(pageAuthorMatches({authorLinks: ['https://www.facebook.com/groups/836719512515487/user/999/'], authorNames: ['Someone Else']}, tumanePage), false, 'unrelated author');
  assert.equal(pageAuthorMatches({authorLinks: [], authorNames: []}, tumanePage), false, 'no author evidence');
});

// --- Baseline recent filtering (browser-selectors.cjs) -------------------
test('V8.1.4 baseline: non-recent author-mismatched posts are not review candidates', () => {
  const scan = {articles: [
    article(staleA, 'https://facebook.com/groups/777/user/222/', false),
    article(staleB, 'https://facebook.com/groups/777/user/333/', false),
    article(fresh, 'https://facebook.com/groups/777/user/111/', true),
  ]};
  const candidates = pendingPostCandidates({scan, job, page, beforeLinks: []});
  assert.deepEqual(candidates, [{link: fresh, authorMatched: true, mediaCount: 1, recent: true}]);
});

test('V8.1.4 baseline: a stale post whose author matches is still listed for review', () => {
  const scan = {articles: [article(staleA, 'https://facebook.com/groups/777/user/111/', false)]};
  const candidates = pendingPostCandidates({scan, job, page, beforeLinks: []});
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].recent, false);
  assert.equal(candidates[0].authorMatched, true);
});

test('V8.1.4 baseline: mergeArticleScans unions two scrolled scans without duplicating links', () => {
  const first = {hasFeed: true, articles: [{postLinks: [staleA], links: [staleA]}]};
  const second = {hasFeed: true, articles: [{postLinks: [fresh], links: [fresh]}, {postLinks: [staleA], links: [staleA]}]};
  const merged = mergeArticleScans(first, second);
  assert.equal(merged.articles.length, 2);
  assert.deepEqual(merged.articles.map(a => a.postLinks[0]).sort(), [fresh, staleA].sort());
});

// --- Recheck-link state flow (domain.cjs) --------------------------------
function fullState() {
  const s = defaultState();
  s.pages = [{id: '111', name: 'Page', url: 'https://www.facebook.com/111'}];
  s.groups = [{id: '777', name: 'Group'}];
  s.accounts = [{id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'}];
  s.posts = [{id: 'p1', foreign: 'Amin', zh: '阿门'}];
  s.pools = [{page: '111', group: '777', enabled: true}];
  s.bindings = [{page: '111', account: 'acct1'}];
  return s;
}
function submittedJob(s) {
  const domain = createDomain({update: (_label, fn) => fn(s)});
  const [created] = domain.createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct1']}], startAt: '2026-12-01T10:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  s.jobs.find(j => j.id === created.id).status = 'needs_review';
  s.jobs.find(j => j.id === created.id).submissionAttemptedAt = '2026-11-28T22:00:00.000Z';
  return created.id;
}

test('V8.1.4 domain: recheck moves needs_review -> rechecking -> needs_review on failure', () => {
  const s = fullState();
  const id = submittedJob(s);
  const domain = createDomain({update: (_label, fn) => fn(s)});
  const started = domain.beginRecheck(id);
  assert.equal(started.status, 'rechecking');
  assert.throws(() => domain.beginRecheck(id), /仅已提交待核查的任务可以重新核查链接/);
  const failed = domain.failRecheck(id);
  assert.equal(failed.status, 'needs_review');
  assert.match(failed.error, /不会重发/, 'the default failRecheck message says the job will not be reposted');
  validateState(s);
});

test('V8.1.4 domain: beginRecheck refuses jobs that never submitted', () => {
  const s = fullState();
  const domain = createDomain({update: (_label, fn) => fn(s)});
  const [created] = domain.createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct1']}], startAt: '2026-12-01T10:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.throws(() => domain.beginRecheck(created.id), /仅已提交待核查的任务可以重新核查链接/);
  const rechecking = {...s.jobs[0], status: 'rechecking'};
  const s2 = {...s, jobs: [rechecking]};
  assert.doesNotThrow(() => validateState(structuredClone(s2)));
});

// --- Recheck never republishes (browser.cjs) ------------------------------
test('V8.1.4 browser: recheckLink queues only a recheck-link task and never a publish task', async () => {
  const s = fullState();
  const id = submittedJob(s);
  const store = {read: () => structuredClone(s), update: (_label, fn) => { fn(s); }};
  const service = createBrowserService({store, vault: {redact: v => String(v)}, dataDir: '/tmp/muse-publish-v814-test', media: {}, logger: {info() {}, warn() {}, error() {}, clean: v => String(v)}, emit: () => {}});
  let prepareCalls = 0;
  const originalPrepare = service.prepare;
  service.prepare = (...args) => { prepareCalls++; return originalPrepare.apply(service, args); };
  const first = service.recheckLink(id);
  assert.ok(first.taskId, 'recheck returns a task id');
  assert.equal(s.jobs.find(j => j.id === id).status, 'rechecking');
  const second = service.recheckLink(id);
  assert.equal(second.alreadyQueued, true, 'a second recheck while one is queued dedupes instead of queueing again');
  const tasks = service.listTasks();
  assert.equal(tasks.filter(t => t.type === 'publish').length, 0, 'no publish task was created');
  assert.equal(tasks.filter(t => t.type === 'recheck-link').length, 1);
  assert.equal(prepareCalls, 0, 'the publish entry point was never called');
  // No browser context exists in this test, so the recheck fails fast and
  // the job must return to needs_review — never posted, never republished.
  const finished = await service.waitForTask(first.taskId);
  assert.ok(['failed', 'needs_user'].includes(finished.status), 'recheck task ends terminal: ' + finished.status);
  const after = s.jobs.find(j => j.id === id);
  assert.equal(after.status, 'needs_review');
  assert.equal(s.records.length, 0, 'no record (and no link) was invented');
  assert.equal(prepareCalls, 0);
  await service.close();
});
