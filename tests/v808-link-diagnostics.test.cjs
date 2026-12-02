'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {facebookURL,canonicalPostURL,createDomain,defaultState}=require('../src/main/domain.cjs');
const {diagnosticRoute,collectionScanSummary}=require('../src/main/browser-selectors.cjs');

test('V8.0.8 manually copied single group multi_permalinks is accepted and canonicalizes to posts route',()=>{
 const alias='https://www.facebook.com/groups/777/?multi_permalinks=999&ref=share';
 const direct='https://www.facebook.com/groups/777/posts/999/';
 assert.equal(facebookURL(alias,true),alias);assert.equal(canonicalPostURL(alias),canonicalPostURL(direct));
 for(const url of ['https://facebook.com/groups/777/','https://facebook.com/groups/777/?multi_permalinks=999,1000','https://facebook.com/groups/777/?multi_permalinks=999&multi_permalinks=1000']) assert.throws(()=>facebookURL(url,true),/实际帖文链接/);
 const state=defaultState();const store={update:(_label,fn)=>fn(state),read:()=>structuredClone(state)};const domain=createDomain(store);
 const page=domain.saveEntity('pages',{id:'111',name:'Page'}),group=domain.saveEntity('groups',{id:'777',name:'Group'}),post=domain.saveEntity('posts',{foreign:'Test'});
 assert.throws(()=>domain.saveRecord({page:page.id,post:post.id,target:group.id,link:'https://facebook.com/groups/555/posts/999'}),/目标：777；实际链接小组：555/);
 const row=domain.saveRecord({page:page.id,post:post.id,target:group.id,link:alias});assert.equal(row.link,alias);
 const second=domain.saveEntity('posts',{foreign:'Other'});assert.throws(()=>domain.saveRecord({page:page.id,post:second.id,target:group.id,link:direct}),/已登记/);
});

test('V8.0.8 route diagnostics expose only known identifiers and distinguish wrong destination',()=>{
 const requested='https://facebook.com/groups/777/posts/999?token=private-token';const final='https://facebook.com/groups/555/posts/123?ref=private-ref';
 assert.deepEqual(diagnosticRoute(requested),{kind:'post',ownerType:'group',owner:'777',id:'999',format:'path-or-media'});
 const summary=collectionScanSummary(requested,final,{canonical:final,articles:[{links:[final],postLinks:[final],body:'private-content',images:['private-image'],labels:['private-label']}]});
 assert.equal(summary.matchingArticleCount,0);assert.equal(summary.finalRouteArticleCount,1);assert.equal(summary.articles[0].matchingLinks,0);assert.doesNotMatch(JSON.stringify(summary),/private-/);
});
