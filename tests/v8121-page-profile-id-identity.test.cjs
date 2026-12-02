'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { pageKnownIds, profileMatches, onPublishTarget, pageAuthorMatches } = require('../src/main/browser-identity.cjs');
const { composerIdentity } = require('../src/main/browser-selectors.cjs');
const { pickIdentityLink } = require('../src/main/browser.cjs');

test('V8.1.21: pageKnownIds & profileMatches recognize New Page Experience profile.php?id= from page.url', () => {
  const page1 = {
    id: '900000000000112',
    name: '正统之光',
    url: 'https://www.facebook.com/profile.php?id=61500000000105',
  };
  assert.deepEqual(pageKnownIds(page1), ['900000000000112', '61500000000105']);
  assert.equal(profileMatches('https://www.facebook.com/profile.php?id=61500000000105#', page1), true);
  assert.equal(profileMatches('https://www.facebook.com/profile.php?id=61500000000105&__tn__=%3C', page1), true);
  assert.equal(profileMatches('https://www.facebook.com/900000000000112', page1), true);
  assert.equal(profileMatches('https://www.facebook.com/profile.php?id=999999999999', page1), false);

  assert.equal(
    onPublishTarget('https://www.facebook.com/profile.php?id=61500000000105#', { target: '@page', page: page1.id }, page1),
    true
  );
  assert.equal(
    pageAuthorMatches({ authorLinks: ['https://www.facebook.com/profile.php?id=61500000000105&__tn__=%3C'] }, page1),
    true
  );
});

test('V8.1.21: composerIdentity verifies both production log scenarios with profile.php?id= Page URLs', () => {
  // Real log scenario 1: Group composer with profile.php?id=61500000000105 author link + activePageId
  const page1 = {
    id: '900000000000112',
    name: '正统之光',
    url: 'https://www.facebook.com/profile.php?id=61500000000105',
  };
  const r1 = composerIdentity({
    activePageId: '61500000000105',
    authorLinks: ['https://www.facebook.com/profile.php?id=61500000000105&__tn__=%3C'],
    authorNames: ['创建帖子', 'Светлост православља的时间线', 'Светлост православља', '公开小组'],
  }, page1);
  assert.equal(r1.verified, true);

  // Real log scenario 2: Page home composer with no authorLinks, activePageId matching URL's profile.php?id=,
  // and Serbian display name when stored remark is Chinese.
  const page2 = {
    id: '900000000000114',
    name: '奥斯特罗格下方的寂静之光',
    url: 'https://www.facebook.com/profile.php?id=61500000000103',
  };
  const r2 = composerIdentity({
    activePageId: '61500000000103',
    authorLinks: [],
    authorNames: ['发帖', 'Тиха светлост испод Острога', '公开', 'AI 标签：关'],
  }, page2);
  assert.equal(r2.verified, true);

  // Conflicting author link is STILL strictly rejected
  const rConflict = composerIdentity({
    activePageId: '61500000000103',
    authorLinks: ['https://www.facebook.com/profile.php?id=100000000000001'],
    authorNames: ['Other Person'],
  }, page2);
  assert.equal(rConflict.verified, false);
  assert.equal(rConflict.method, 'different-composer-author');
});

test('V8.1.21: pickIdentityLink matches menu entries by extraIds (NPE profile.php?id=)', () => {
  const items = [
    { id: '100011111111', text: 'Personal Account', slug: '' },
    { id: '61500000000103', text: 'Тиха светлост испод Острога', slug: '' },
  ];
  const idx = pickIdentityLink(items, {
    id: '900000000000114',
    extraIds: ['900000000000114', '61500000000103'],
    name: '奥斯特罗格下方的寂静之光',
    altName: '',
    slug: '',
  });
  assert.equal(idx, 1);
});
