'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {officialFacebookURL, postIdentity, samePost, parseCount, extractMetrics, chooseArticle,
  selectThumbnail, composerIdentity, findPublishedLink} = require('../src/main/browser-selectors.cjs');

const groupLink = 'https://www.facebook.com/groups/999/posts/123456/';
const pageLink = 'https://www.facebook.com/111/posts/234567/';
const photo = 'https://scontent.example.fbcdn.net/v/t39.30808-6/post.jpg?token=example';

test('only official HTTPS URLs qualify; identity keeps group ownership and normalizes tracking', () => {
  assert.equal(officialFacebookURL('https://m.facebook.com/story.php?story_fbid=55&id=44'), true);
  for (const url of ['http://facebook.com/', 'https://facebook.com.example.org/', 'https://u:p@facebook.com/', 'https://facebook.com:8443/']) assert.equal(officialFacebookURL(url), false);
  assert.equal(officialFacebookURL('https://fb.watch/xyz/', true), true);
  assert.equal(samePost(groupLink, groupLink + '?mibextid=test'), true);
  assert.equal(samePost(groupLink, 'https://facebook.com/groups/other/posts/123456/'), false);
  assert.equal(samePost(groupLink, 'https://facebook.com/999/posts/123456/'), false);
  assert.equal(samePost(pageLink, 'https://facebook.com/permalink.php?story_fbid=234567&id=111'), true);
  assert.equal(postIdentity('https://facebook.com/share/p/opaque/'), null);
});

test('interaction counts preserve unknown values and distinguish exact from abbreviated counts', () => {
  for (const [text, n] of [['0', 0], ['1,234', 1234], ['1.234', 1234], ['1\u202f234', 1234], ['1.2K', 1200], ['1,2 k', 1200], ['2.5万', 25000]]) assert.equal(parseCount(text), n);
  for (const text of ['', null, 'Like', 'several', '1.23', '-1']) assert.equal(parseCount(text), null);
  const m = extractMetrics(['All reactions: 1.2K', '1,234 comments', '0 shares', 'View 99 more comments', '17 replies', '2 new comments']);
  assert.deepEqual([m.likes, m.comments, m.shares], [1200, 1234, 0]);
  assert.deepEqual(m.approximate, {likes: true});
  assert.deepEqual(extractMetrics(['Like', 'Comment', 'Share', 'There are 48 trees']).evidence, {});
  const conflict = extractMetrics(['12 comments', '13 comments', '全部心情：25']);
  assert.equal(conflict.comments, null);
  assert.equal(conflict.likes, 25);
  assert.deepEqual(conflict.conflicts, ['comments']);
});

test('collector matches the exact requested article and rejects ambiguous or feed fallbacks', () => {
  const exact = {links: [groupLink], labels: ['4 comments']}, recommendation = {links: [pageLink], labels: ['99 comments']};
  assert.equal(chooseArticle(groupLink, groupLink, {articles: [recommendation, exact], hasFeed: true}).article, exact);
  assert.throws(() => chooseArticle(groupLink, groupLink, {articles: [exact, exact]}), /多个/);
  assert.throws(() => chooseArticle(groupLink, pageLink, {articles: [recommendation]}), /其他帖文/);
  assert.throws(() => chooseArticle(groupLink, groupLink, {canonical: groupLink, hasFeed: true, articles: [recommendation]}), /未找到/);
  assert.equal(chooseArticle(groupLink, groupLink, {canonical: groupLink, articles: [{links: []}]}).matchMethod, 'canonical-single-article');
  assert.equal(chooseArticle('https://facebook.com/share/p/opaque/', pageLink, {articles: [recommendation]}).link, pageLink);
});

test('thumbnails require article media and never use a generic OG/profile image', () => {
  assert.equal(selectThumbnail({images: []}, {canonical: pageLink, ogImage: photo}, pageLink), '');
  assert.equal(selectThumbnail({images: ['https://example.org/image.jpg', photo]}, {canonical: pageLink, ogImage: 'https://scontent.example.fbcdn.net/avatar.jpg'}, pageLink), photo);
  const refreshed = photo.replace('token=example', 'token=refreshed');
  assert.equal(selectThumbnail({images: [photo]}, {canonical: pageLink, ogImage: refreshed}, pageLink), refreshed);
});

test('Page identity needs matching composer author evidence and rejects a selector menu or conflicting identity', () => {
  const page = {id: '111', name: 'Test Page'};
  assert.equal(composerIdentity({authorLinks: ['https://facebook.com/111/'], authorNames: ['Test Page']}, page).verified, true);
  assert.equal(composerIdentity({activePageId: '111', authorNames: ['Test Page']}, page).verified, true);
  assert.equal(composerIdentity({authorNames: ['Test Page']}, page).verified, false);
  assert.equal(composerIdentity({authorLinks: ['https://facebook.com/111/']}, page).verified, false);
  assert.equal(composerIdentity({activePageId: '222', authorLinks: ['https://facebook.com/111/'], authorNames: ['Test Page']}, page).method, 'composer-author-link-over-session-cookie');
  assert.equal(composerIdentity({activePageId: '222', authorLinks: ['https://facebook.com/333/'], authorNames: ['Test Page']}, page).verified, false);
  assert.equal(composerIdentity({activePageId: '111', authorNames: ['Test Page'], menuOpen: true}, page).verified, false);
});

test('published permalink must be new and match the exact caption, author and destination', () => {
  const page = {id: '111', name: 'Test Page'}, job = {page: '111', target: '@page'}, caption = 'Exact message';
  const matching = {authorLinks: ['https://facebook.com/111'], body: caption, links: [pageLink]};
  const args = {job, page, caption, beforeLinks: [], after: {articles: [matching]}};
  assert.equal(findPublishedLink(args), pageLink);
  assert.equal(findPublishedLink({...args, beforeLinks: [pageLink + '?foo=bar']}), '');
  assert.equal(findPublishedLink({...args, caption: 'Exact'}), '');
  assert.equal(findPublishedLink({...args, caption: ''}), '');
  assert.equal(findPublishedLink({...args, job: {...job, target: '999'}}), '');
  assert.equal(findPublishedLink({...args, after: {articles: [{...matching, authorLinks: ['https://facebook.com/222']}]}}), '');
  assert.equal(findPublishedLink({...args, caption: '', confirmationLinks: [pageLink, pageLink + '?tracking=1']}), pageLink);
  assert.equal(findPublishedLink({...args, confirmationLinks: [pageLink, 'https://facebook.com/111/posts/234568/']}), pageLink); // feed provides independent exact evidence
});


test('V8.0.6 alternate group permalink formats and precise diagnostics',()=>{
 const {publishedEvidence}=require('../src/main/browser-selectors.cjs');
 const page={id:'111',url:'https://facebook.com/RealPage'},job={page:'111',target:'999'},caption='Exact message';
 const alternate='https://facebook.com/groups/999/?multi_permalinks=123456&ref=share';
 assert.equal(samePost(groupLink,alternate),true);
 assert.equal(postIdentity('https://facebook.com/groups/999/?multi_permalinks=123456,42'),null);
 const base={job,page,caption,beforeLinks:[],after:{articles:[{authorLinks:['https://facebook.com/RealPage'],body:caption,links:[groupLink],postLinks:[alternate]}]}};
 assert.equal(publishedEvidence(base).link,alternate);
 assert.equal(publishedEvidence({...base,beforeLinks:[groupLink]}).method,'no-new-target-permalink');
 assert.equal(publishedEvidence({...base,after:{articles:[{...base.after.articles[0],postLinks:[]}]}}).method,'no-header-permalink');
 assert.equal(publishedEvidence({...base,caption:''}).method,'media-only-no-confirmed-link');
 assert.equal(publishedEvidence({...base,after:{...base.after,pendingApproval:true}}).method,'pending-approval');
 const vanity='https://facebook.com/RealPage/posts/123456';assert.equal(publishedEvidence({...base,job:{...job,target:'@page'},after:{articles:[{...base.after.articles[0],postLinks:[vanity]}]}}).link,vanity);
});


test('V8.0.7 media-only diagnostics count target links without treating them as proof',()=>{
  const {publishedEvidence,scanEvidenceSummary}=require('../src/main/browser-selectors.cjs');
  const job={page:'111',target:'999'},page={id:'111',url:'https://facebook.com/RealPage'},link='https://facebook.com/groups/999/posts/456';
  const scan={articles:[{authorLinks:['https://facebook.com/RealPage'],body:'private content',postLinks:[link],links:[link],images:['https://scontent.fbcdn.net/private?token=secret'],layout:{timestampControls:1,timestampWithHref:0}}]};
  const evidence=publishedEvidence({job,page,caption:'',beforeLinks:[],after:scan});
  assert.equal(evidence.link,'');assert.equal(evidence.counts.targetLinks,1);assert.equal(evidence.counts.matchingAuthor,1);
  const summary=scanEvidenceSummary({scan,job,page,caption:'',beforeLinks:[]});
  assert.equal(summary.currentRoute,'missing');assert.equal(summary.articleDetails[0].newTargetHeaders,1);assert.ok(summary.articleDetails[0].rejection.includes('media-only-no-caption-proof'));
  assert.doesNotMatch(JSON.stringify(summary),/private content|scontent|token=secret/);
});
test('V8.0.7 direct detail route needs explicit success, matching canonical, author and fresh target',()=>{
  const {publishedEvidence}=require('../src/main/browser-selectors.cjs');
  const job={page:'111',target:'999'},page={id:'111',url:'https://facebook.com/RealPage'},link='https://facebook.com/groups/999/posts/456';
  const after={successNotice:true,currentURL:link,canonical:link,hasFeed:false,articles:[{authorLinks:['https://facebook.com/RealPage'],postLinks:[],links:[]}]};
  const args={job,page,caption:'',beforeLinks:[],after};
  assert.equal(publishedEvidence(args).method,'success-notice-and-canonical-detail');assert.equal(publishedEvidence(args).link,link);
  for(const patch of [{successNotice:false},{hasFeed:true},{canonical:'https://facebook.com/groups/999/posts/789'},{pendingApproval:true},{articles:[{authorLinks:['https://facebook.com/OtherPage']}]}])assert.equal(publishedEvidence({...args,after:{...after,...patch}}).link,'');
  assert.equal(publishedEvidence({...args,beforeLinks:[link]}).link,'');
});
