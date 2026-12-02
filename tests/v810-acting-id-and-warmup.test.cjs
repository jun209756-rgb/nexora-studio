'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const {chooseArticle} = require('../src/main/browser-selectors.cjs');
const {profileMatches} = require('../src/main/browser-identity.cjs');
const {warmUpBrowse} = require('../src/main/browser-warmup.cjs');
const {createDomain, defaultState} = require('../src/main/domain.cjs');

// --- V8.1.0: collect ambiguity. Replays the two logged 19:18-19:19 cases.
// A share of the requested post also contains its link, but the share's own
// header permalink comes first; the post itself has the requested link first.
const GROUP_A = '255386397062636', POST_A = '1209042981696968';
const REQ_A = `https://www.facebook.com/groups/${GROUP_A}/posts/${POST_A}`;
const SHARE_A = `https://www.facebook.com/groups/${GROUP_A}/posts/1208456801755586`;
const MULTI_A = `https://www.facebook.com/groups/${GROUP_A}/?multi_permalinks=${POST_A}`;
const GROUP_B = '949897689603595', POST_B = '1845582516701770';
const REQ_B = `https://www.facebook.com/groups/${GROUP_B}/posts/${POST_B}`;
const OTHER_B = 'https://www.facebook.com/groups/897893584918492/posts/1678956090145567';
const MULTI_B = `https://www.facebook.com/groups/${GROUP_B}/?multi_permalinks=${POST_B}`;

test('V8.1.0 collect: share of the post does not block the post itself (log record_29acab32)', () => {
  const scan = {articles: [
    {links: [SHARE_A, REQ_A], postLinks: [SHARE_A, REQ_A], authorLinks: [], body: '', labels: [], images: []},
    {links: [], postLinks: [], authorLinks: [], body: '', labels: [], images: []},
    {links: [], postLinks: [], authorLinks: [], body: '', labels: [], images: []},
    {links: [REQ_A, MULTI_A], postLinks: [REQ_A, MULTI_A], authorLinks: [], body: 'text', labels: [], images: []},
  ]};
  const out = chooseArticle(REQ_A, REQ_A, scan);
  assert.equal(out.matchMethod, 'article-own-header-permalink');
  assert.equal(out.article.body, 'text');
});

test('V8.1.0 collect: other-group post sharing the link does not block the post (log record_87acf9aa)', () => {
  const scan = {articles: [
    {links: [OTHER_B, REQ_B], postLinks: [OTHER_B, REQ_B], authorLinks: [], body: '', labels: [], images: []},
    {links: [], postLinks: [], authorLinks: [], body: '', labels: [], images: []},
    {links: [], postLinks: [], authorLinks: [], body: '', labels: [], images: []},
    {links: [MULTI_B], postLinks: [MULTI_B], authorLinks: [], body: 'own', labels: [], images: []},
  ]};
  const out = chooseArticle(REQ_B, REQ_B, scan);
  assert.equal(out.matchMethod, 'article-own-header-permalink');
  assert.equal(out.article.body, 'own');
});

// V8.1.3: the same post rendered twice (path-or-media + multi_permalinks,
// the 21:01 collect failure) is ONE post, not an ambiguity — the richer
// article wins instead of throwing. Genuinely different posts still throw
// (covered by the v813 selectors test).
test('V8.1.3 collect: two articles both headed by the requested post resolve to one', () => {
  const scan = {articles: [
    {links: [REQ_A], postLinks: [REQ_A], authorLinks: [], body: 'one', labels: [], images: []},
    {links: [REQ_A], postLinks: [REQ_A], authorLinks: [], body: 'two', labels: [], images: []},
  ]};
  const out = chooseArticle(REQ_A, REQ_A, scan);
  assert.equal(out.matchMethod, 'article-own-header-permalink');
  assert.equal(out.article.body, 'one');
});

test('V8.1.0 collect: a single matching article keeps the old method', () => {
  const scan = {articles: [{links: [REQ_A], postLinks: [REQ_A], authorLinks: [], body: 'only', labels: [], images: []}]};
  assert.equal(chooseArticle(REQ_A, REQ_A, scan).matchMethod, 'article-permalink');
});

// --- V8.1.0: acting ID. The Tumane Page's stored ID is 106030242480926;
// Facebook acts as 100092016173950 in i_user and group member headers.
test('V8.1.0 identity: group member route under the acting ID matches the Page', () => {
  const page = {id: '106030242480926', actingId: '100092016173950', url: 'https://www.facebook.com/Saintvasilije02'};
  assert.equal(profileMatches('https://www.facebook.com/groups/255386397062636/user/100092016173950/', page), true);
  assert.equal(profileMatches('https://www.facebook.com/groups/255386397062636/user/106030242480926/', page), true);
  assert.equal(profileMatches('https://www.facebook.com/groups/255386397062636/user/100092016173950/', {id: '106030242480926', url: page.url}), false);
  assert.equal(profileMatches('https://www.facebook.com/groups/255386397062636/user/999999999999999/', page), false);
});

// --- V8.1.0: warm-up browsing. Fake page records navigation and scrolling.
function fakePage({postLink = 'https://www.facebook.com/groups/111/posts/222', gotoThrows = false} = {}) {
  const calls = {goto: [], wheel: 0, goBack: 0, evaluate: 0};
  const page = {
    calls,
    goto: async url => { calls.goto.push(url); if (gotoThrows) throw new Error('nav failed'); },
    goBack: async () => { calls.goBack++; },
    mouse: {wheel: async () => { calls.wheel++; }},
    evaluate: async () => { calls.evaluate++; return postLink; },
  };
  return page;
}

test('V8.1.0 warm-up: full browse scrolls home, opens one post, reads it, returns', async () => {
  const page = fakePage(), steps = [];
  const out = await warmUpBrowse(page, {sleep: async () => {}, step: async msg => { steps.push(msg); }, full: true});
  assert.equal(out.openedPost, true);
  assert.equal(out.stages, 7);
  assert.deepEqual(page.calls.goto, ['https://www.facebook.com/', 'https://www.facebook.com/groups/111/posts/222']);
  assert.equal(page.calls.goBack, 1);
  assert.equal(page.calls.wheel, 7);
  assert.match(steps.join(' '), /浏览养号/);
});

test('V8.1.0 warm-up: no post link found still scrolls, never throws', async () => {
  const page = fakePage({postLink: ''});
  const out = await warmUpBrowse(page, {sleep: async () => {}, full: true});
  assert.equal(out.openedPost, false);
  assert.equal(out.stages, 5);
  assert.deepEqual(page.calls.goto, ['https://www.facebook.com/']);
});

test('V8.1.0 warm-up: short browse only scrolls the current page', async () => {
  const page = fakePage();
  const out = await warmUpBrowse(page, {sleep: async () => {}, full: false});
  assert.equal(out.openedPost, false);
  assert.equal(out.stages, 3);
  assert.deepEqual(page.calls.goto, []);
  assert.equal(page.calls.wheel, 3);
});

test('V8.1.0 warm-up: a failed navigation never throws', async () => {
  const page = fakePage({gotoThrows: true});
  const out = await warmUpBrowse(page, {sleep: async () => {}, full: true});
  assert.equal(out.stages, 5);
  assert.equal(out.openedPost, false);
});

// --- V8.1.0: delete guard names the blocking jobs and records.
test('V8.1.0 delete: blocked delete names the jobs and records that use the entity', () => {
  const state = defaultState();
  const store = {update: (_label, fn) => fn(state), read: () => structuredClone(state)};
  const domain = createDomain(store);
  const page = domain.saveEntity('pages', {id: '106030242480926', name: 'Page'});
  const post = domain.saveEntity('posts', {foreign: 'Test'});
  state.jobs.push({id: 'job_aaa', page: page.id, post: post.id, target: 'g1', account: 'a1'});
  state.jobs.push({id: 'job_bbb', page: page.id, post: post.id, target: 'g1', account: 'a1'});
  state.records.push({id: 'rec_ccc', page: page.id, post: post.id, target: 'g1'});
  assert.throws(() => domain.deleteEntity('pages', page.id), /排帖 2 条（job_aaa、job_bbb）/);
  assert.throws(() => domain.deleteEntity('pages', page.id), /发布记录 1 条（rec_ccc）/);
  state.jobs.length = 0; state.records.length = 0;
  assert.doesNotThrow(() => domain.deleteEntity('pages', page.id));
});

// --- V8.1.0: the warm-up setting is a real, saveable setting.
test('V8.1.0 settings: warmUpBeforePost defaults on and can be turned off', () => {
  const state = defaultState();
  const store = {update: (_label, fn) => fn(state), read: () => structuredClone(state)};
  const domain = createDomain(store);
  assert.equal(state.settings.warmUpBeforePost, true);
  domain.saveSettings({warmUpBeforePost: false});
  assert.equal(state.settings.warmUpBeforePost, false);
});
