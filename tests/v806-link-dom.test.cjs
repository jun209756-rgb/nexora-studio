'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {articleScan,publishedEvidence}=require('../src/main/browser-selectors.cjs');
// This optional test uses only a local HTML fixture, never Facebook.
const executable=process.env.MUSE_TEST_DOM_CHROMIUM;
test('V8.0.6 visible header links and plain author anchors in a Chromium DOM fixture',{skip:!executable,timeout:20000},t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse806-dom-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'fixture.html');
 const link='https://www.facebook.com/groups/777/?multi_permalinks=999';
 fs.writeFileSync(file,`<!doctype html><meta charset="utf-8"><div role="feed"><div data-pagelet="FeedUnit_example"><div role="article"><div><a href="https://www.facebook.com/MyActualPage">Страница</a><a href="${link}">刚刚</a></div><div data-ad-rendering-role="story_message">Exact caption <a href="https://www.facebook.com/groups/777/posts/888/">Related link</a></div><div role="article"><a href="https://www.facebook.com/groups/777/posts/666/">Nested comment</a></div></div></div></div><div role="status">Your post is awaiting approval <a href="https://www.facebook.com/groups/777/posts/123/">View</a></div><pre id="result"></pre><script>document.getElementById('result').textContent=encodeURIComponent(JSON.stringify((${articleScan.toString()})()));</script>`);
 const r=spawnSync(executable,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--user-data-dir='+path.join(dir,'profile'),'--dump-dom','file://'+file],{encoding:'utf8',timeout:15000,maxBuffer:2*1024*1024});
 assert.equal(r.status,0,r.stderr?.slice(-1000));const text=r.stdout.match(/<pre id="result">([^<]+)<\/pre>/)?.[1];assert.ok(text);const scan=JSON.parse(decodeURIComponent(text));
 assert.equal(scan.articles.length,1);const a=scan.articles[0];assert.deepEqual(a.authorLinks,['https://www.facebook.com/MyActualPage']);assert.deepEqual(a.postLinks,[link]);assert.ok(!a.links.some(x=>x.includes('/666/')));assert.deepEqual(scan.confirmationLinks,[]);assert.equal(scan.pendingApproval,true);
 const args={job:{page:'111',target:'777'},page:{id:'111',url:'https://facebook.com/MyActualPage'},caption:'Exact caption Related link',beforeLinks:[],after:{...scan,pendingApproval:false}};
 assert.equal(publishedEvidence(args).link,link);assert.equal(publishedEvidence({...args,after:scan}).method,'pending-approval');
});
