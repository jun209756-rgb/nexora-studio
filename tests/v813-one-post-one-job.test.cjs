'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const {createDomain, validateState, defaultState} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const {chooseArticle} = require('../src/main/browser-selectors.cjs');
const {extractPartialMetrics} = require('../src/main/background-collect.cjs');
const {avatarTokens} = require('../src/main/media.cjs');

// --- V8.1.3: one post = one job per (post, page, target). Accounts are a
// fallback chain for that single job, never one job each.
function fullState() {
  const s = defaultState();
  s.pages = [{id: '111', name: 'Манастир Тумане у мом срцу', url: 'https://www.facebook.com/MyActualPage'}];
  s.groups = [{id: '777', name: 'Ljubav prema Ostrogu'}];
  s.accounts = [
    {id: 'acct1', name: 'Carroll', fbid: '500', status: 'verified'},
    {id: 'acct2', name: 'Miranda', fbid: '501', status: 'verified'},
    {id: 'acct3', name: 'Bertram', fbid: '502', status: 'verified'},
  ];
  s.posts = [{id: 'p1', foreign: 'Amin', zh: '阿门'}];
  s.pools = [{page: '111', group: '777', enabled: true}];
  s.bindings = [
    {page: '111', account: 'acct1'},
    {page: '111', account: 'acct2'},
    {page: '111', account: 'acct3'},
  ];
  return s;
}
function job(id, account, status = 'queued', time = '2026-12-01T10:00:00.000Z') {
  return {id, post: 'p1', page: '111', target: '777', account, mode: 'automatic', status, time, caption: 'Amin'};
}
function record(id, account) {
  return {id, post: 'p1', page: '111', target: '777', account, link: 'https://www.facebook.com/groups/777/posts/1209090668358866', published: '2026-11-28T10:00:00.000Z', history: []};
}
function domainFor(s) {
  return createDomain({update: (_label, fn) => fn(s)});
}

test('V8.1.3 domain: one entry with three accounts creates exactly one job', () => {
  const s = fullState();
  const jobs = domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct1', 'acct2', 'acct3']}], startAt: '2026-12-01T10:00:00Z', intervalMinutes: 15, mode: 'automatic'});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].account, 'acct1');
  assert.deepEqual(jobs[0].accounts, ['acct1', 'acct2', 'acct3']);
  assert.equal(s.jobs.length, 1);
});

test('V8.1.3 domain: a second job for the same post/page/target throws, any account', () => {
  const s = fullState();
  s.jobs = [job('job1', 'acct1')];
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct2']}], startAt: '2026-12-01T10:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
});

test('V8.1.3 domain: a record blocks a new job for the same position under another account', () => {
  const s = fullState();
  s.records = [record('r1', 'acct1')];
  assert.throws(() => domainFor(s).createJobs({entries: [{post: 'p1', page: '111', target: '777', accounts: ['acct2', 'acct3']}], startAt: '2026-12-01T10:00:00Z', intervalMinutes: 15, mode: 'automatic'}), /已发布或已排帖/);
});

test('V8.1.3 domain: old database with three jobs for one post/page/target loads and merges', () => {
  const s = fullState();
  s.jobs = [job('job1', 'acct1'), job('job2', 'acct2'), job('job3', 'acct3')];
  const out = validateState(s);
  const live = out.jobs.filter(j => j.status !== 'canceled');
  assert.equal(live.length, 1);
  assert.deepEqual(live[0].accounts, ['acct1', 'acct2', 'acct3']);
  assert.equal(live[0].account, 'acct1');
  assert.equal(out.jobs.filter(j => j.status === 'canceled').length, 2);
  assert.match(out.jobs.find(j => j.id === 'job2').error, /合并为同一帖文的唯一排帖/);
  // Idempotent: validating again changes nothing.
  const again = validateState(out);
  assert.equal(again.jobs.filter(j => j.status !== 'canceled').length, 1);
});

test('V8.1.3 domain: a pending job for an already-published position is canceled on load', () => {
  const s = fullState();
  s.jobs = [job('job1', 'acct2')];
  s.records = [record('r1', 'acct1')];
  const out = validateState(s);
  assert.equal(out.jobs[0].status, 'canceled');
  assert.match(out.jobs[0].error, /已在此位置发布/);
});

test('V8.1.3 domain: cleanupJobs deletes only posted/canceled/failed jobs', () => {
  const s = fullState();
  s.jobs = [job('j1', 'acct1', 'posted'), job('j2', 'acct1', 'canceled'), job('j3', 'acct1', 'failed'), job('j4', 'acct1', 'queued'), job('j5', 'acct1', 'paused')];
  const r = domainFor(s).cleanupJobs();
  assert.equal(r.deleted, 3);
  assert.deepEqual(r.deletedIds.sort(), ['j1', 'j2', 'j3']);
  assert.equal(r.kept, 2);
  assert.deepEqual(s.jobs.map(j => j.id).sort(), ['j4', 'j5']);
});

test('V8.1.3 domain: deletePosts deletes only selected posts with no job and no record', () => {
  const s = fullState();
  s.posts = [{id: 'p1', foreign: 'a'}, {id: 'p2', foreign: 'b'}, {id: 'p3', foreign: 'c'}];
  s.jobs = [job('j1', 'acct1')];
  s.records = [record('r1', 'acct1')];
  s.records[0].post = 'p2';
  const r = domainFor(s).deletePosts(['p1', 'p2', 'p3']);
  assert.equal(r.deleted, 1);
  assert.deepEqual(r.deletedIds, ['p3']);
  assert.equal(r.kept, 2);
  assert.deepEqual(r.keptIds.sort(), ['p1', 'p2']);
  assert.deepEqual(s.posts.map(p => p.id), ['p1', 'p2']);
});

test('V8.1.3 domain: updateJob moves the new primary account to the front of the fallback chain', () => {
  const s = fullState();
  const j = job('job1', 'acct1'); j.accounts = ['acct1', 'acct2'];
  s.jobs = [j];
  const out = domainFor(s).updateJob('job1', {account: 'acct2'});
  assert.equal(out.account, 'acct2');
  assert.deepEqual(out.accounts, ['acct2', 'acct1']);
});

test('V8.1.3 domain: saveSettings rejects malformed model names, accepts real ones', () => {
  const s = fullState();
  assert.throws(() => domainFor(s).saveSettings({geminiModel: 'bad model!'}), /模型名称格式无效/);
  const ok = domainFor(s).saveSettings({geminiModel: 'gemini-3.7-flash', groqModel: 'openai/gpt-oss-120b'});
  assert.equal(ok.geminiModel, 'gemini-3.7-flash');
  assert.equal(ok.groqModel, 'openai/gpt-oss-120b');
});

test('V8.1.3 scheduler: start accepts a job when any candidate account is bound, and blocks an already-published position', () => {
  const s = fullState();
  s.bindings = [{page: '111', account: 'acct2'}];
  const j = job('job1', 'acct1'); j.accounts = ['acct1', 'acct2'];
  s.jobs = [j];
  const store = {read: () => structuredClone(s), update: (_label, fn) => fn(s)};
  const browser = {listTasks: () => [], prepare: () => {}};
  const scheduler = createScheduler({store, browser, emit: () => {}, now: () => Date.now(), autoTick: false});
  const r = scheduler.start(['job1']);
  assert.equal(r.started, 1);
  assert.equal(s.jobs[0].status, 'armed');
  s.records = [record('r1', 'acct2')];
  s.jobs[0].status = 'queued';
  assert.throws(() => scheduler.start(['job1']), /已经发布/);
  scheduler.close();
});

// --- V8.1.3: partial HTML read for the browser collect fallback.
const POST_URL = 'https://www.facebook.com/groups/255386397062636/posts/1209090668358866/';
const POST_ID = '1209090668358866';
function fbHtml({likes = 950, comments = 560, shares = 128} = {}) {
  const body = {
    storyFBID: POST_ID, creation_story: {creation_time: 1795514400, id: POST_ID},
    comet_ufi_summary_and_actions_renderer: {feedback: {
      reaction_count: {count: likes},
      comment_rendering_instance: {comments: {total_count: comments}},
      share_count: {count: shares},
    }},
  };
  return `<html><head><title>Post</title></head><body><script type="application/json">${JSON.stringify(body)}</script></body></html>`;
}

test('V8.1.3 background collect: extractPartialMetrics returns the full trio when present', () => {
  const r = extractPartialMetrics(fbHtml(), POST_URL);
  assert.equal(r.likes, 950);
  assert.equal(r.comments, 560);
  assert.equal(r.shares, 128);
  assert.equal(r.matchedId, true);
});

test('V8.1.3 background collect: extractPartialMetrics returns a partial trio without throwing', () => {
  const body = {storyFBID: POST_ID, comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 5}}}};
  const html = `<html><body><script type="application/json">${JSON.stringify(body)}</script></body></html>`;
  const r = extractPartialMetrics(html, POST_URL);
  assert.equal(r.likes, 5);
  assert.equal(r.comments, null);
  assert.equal(r.shares, null);
  assert.equal(r.matchedId, true);
});

test('V8.1.3 background collect: extractPartialMetrics refuses to guess across several unmatched posts', () => {
  const feedUrl = 'https://www.facebook.com/groups/255386397062636/';
  const html = '<html><body>'
    + `<script type="application/json">${JSON.stringify({comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 10}, comment_rendering_instance: {comments: {total_count: 20}}, share_count: {count: 30}}}})}</script>`
    + `<script type="application/json">${JSON.stringify({comet_ufi_summary_and_actions_renderer: {feedback: {reaction_count: {count: 11}, comment_rendering_instance: {comments: {total_count: 21}}, share_count: {count: 31}}}})}</script>`
    + '</body></html>';
  const r = extractPartialMetrics(html, feedUrl);
  assert.equal(r.likes, null);
  assert.equal(r.comments, null);
  assert.equal(r.shares, null);
});

// --- V8.1.3: same post rendered twice on one page (path-or-media + the
// multi_permalinks article from the 21:01 collect run) is one post, not
// an ambiguity error.
test('V8.1.3 selectors: two article regions for the same post resolve to the richer one', () => {
  const scan = {hasFeed: true, canonical: POST_URL, articles: [
    {format: 'path-or-media', links: [POST_URL], postLinks: [POST_URL], labels: ['赞 950', '评论 560'], images: []},
    {format: 'multi_permalinks', links: [POST_URL], postLinks: [POST_URL], labels: ['赞 950'], images: []},
  ]};
  const out = chooseArticle(POST_URL, POST_URL, scan);
  assert.equal(out.matchMethod, 'article-own-header-permalink');
  assert.equal(out.article.labels.length, 2);
});

test('V8.1.3 selectors: genuinely ambiguous regions still throw', () => {
  const other1 = 'https://www.facebook.com/groups/255386397062636/posts/1111111111111111/';
  const other2 = 'https://www.facebook.com/groups/255386397062636/posts/2222222222222222/';
  const scan = {hasFeed: true, canonical: POST_URL, articles: [
    {links: [POST_URL], postLinks: [other1, POST_URL], labels: ['1'], images: []},
    {links: [POST_URL], postLinks: [other2, POST_URL], labels: ['1'], images: []},
  ]};
  assert.throws(() => chooseArticle(POST_URL, POST_URL, scan), /多个帖文区域/);
});

// --- V8.1.12+: the app token is restored for Account ID / Page ID avatar reads.
test('V8.1.12+ media: avatarTokens includes the app token', () => {
  const keys = {meta: {'111': 'page-token'}, appToken: 'app-id|app-secret', userToken: 'user-token', pagePicture: 'picture-token'};
  assert.deepEqual(avatarTokens('pages', '111', keys), ['page-token', 'picture-token', 'app-id|app-secret']);
  assert.deepEqual(avatarTokens('accounts', 'acct1', keys), ['app-id|app-secret', 'user-token', 'picture-token']);
  assert.ok(avatarTokens('accounts', 'acct1', keys).includes('app-id|app-secret'));
});
