'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {EventEmitter}=require('node:events');
const {createBrowserService}=require('../src/main/browser.cjs');
const {SELECTORS,composerIdentity}=require('../src/main/browser-selectors.cjs');
const {profileKey,onPublishTarget}=require('../src/main/browser-identity.cjs');
const {createLogger}=require('../src/main/logger.cjs');
const {diagnosticText}=require('../src/main/diagnostics.cjs');
const expected={id:'111',name:'我的中文备注',fbName:'Страница',url:'https://www.facebook.com/MyActualPage'};

test('专页链接与 ID 核对不要求 Facebook 名称等于本地备注',()=>{
  for(const link of ['https://facebook.com/111/','https://www.facebook.com/profile.php?id=111','https://facebook.com/MyActualPage?ref=bookmarks'])assert.equal(composerIdentity({authorLinks:[link],authorNames:['真实名称']},expected).verified,true);
  assert.equal(composerIdentity({authorLinks:[],authorNames:['Страница'],activePageId:'111'},expected).verified,true);
  assert.equal(composerIdentity({authorLinks:['https://facebook.com/222'],authorNames:[expected.name],activePageId:'111'},expected).verified,false);
  assert.equal(composerIdentity({authorLinks:['https://facebook.com/111'],activePageId:'222'},expected).verified,false);
  assert.equal(composerIdentity({authorLinks:['https://facebook.com/MyActualPage?__tn__=%3C'],authorNames:['Страница'],activePageId:'222'},expected).method,'composer-author-link-over-session-cookie');
  assert.equal(composerIdentity({authorLinks:['https://facebook.com/AnotherPage'],authorNames:[expected.name],activePageId:'111'},expected).verified,false);
  assert.equal(composerIdentity({authorLinks:[],authorNames:[expected.name]},expected).verified,false);
  assert.equal(profileKey('https://evil.invalid/MyActualPage'),null);
  assert.equal(onPublishTarget('https://facebook.com/groups/777/?ref=share',{target:'777'},expected),true);
  assert.equal(onPublishTarget('https://facebook.com/groups/777/posts/9',{target:'777'},expected),false);
});

function fixture(t,{noIdentityCookie=false,activeCookieId='111',wrongAuthor=false,failClick=false,captionValue='仅本地测试',readCaption=x=>x,withFile=false,scanAfter=null,scanBefore=null,verifyImage=null,assetMime=''}={}){
  let url='https://www.facebook.com/groups/777/',caption='',published=false;
  const stats={navigations:[],menuClicks:0,submits:0,fills:0,uploads:0};
  const empty={count:async()=>0,nth(){return this;},isVisible:async()=>false};
  const one=extra=>({count:async()=>1,nth(){return this;},isVisible:async()=>true,...extra});
  const button=one({isEnabled:async()=>true,click:async()=>{stats.submits++;if(failClick)throw Error('Timeout: publish response lost');published=true;}});
  const input=one({getAttribute:async()=> 'image/png',setInputFiles:async file=>{assert.ok(fs.existsSync(file));stats.uploads++;}});
  const dialog=one({evaluate:async fn=>{ // V8.1.11: 上传状态探针按 fn.name 分发 (与 articleScan 同款): 探针要编辑器里的图片数/进度条/失败提示; 其他 evaluate 调用 (身份核对) 仍返回作者链接。
    if(typeof fn==='function'&&fn.name==='composerUploadProbe')return {imageCount:1,hasProgress:false,text:''};
    return {authorLinks:['https://www.facebook.com/'+(wrongAuthor?'AnotherPage':'MyActualPage')],authorNames:['Страница']};},locator:sel=>withFile&&sel==='input[type="file"]'?input:empty,getByRole:()=>button});
  const editor=one({fill:async text=>{stats.fills++;caption=text;},innerText:async()=>readCaption(caption,stats),locator:()=>dialog});
  const page={url:()=>url,goto:async next=>{stats.navigations.push(next);url=next;},bringToFront:async()=>{},keyboard:{press:async()=>{}},getByRole:(role,options)=>options?.name===SELECTORS.createNames?one({}):empty,
    locator:sel=>sel==='body'?one({innerText:async()=> 'Facebook'}):sel===SELECTORS.authenticated?one({}):sel===SELECTORS.editor?editor:sel.includes('aria-label="Account"')?one({click:async()=>{stats.menuClicks++;}}):empty,
    evaluate:async()=>published&&scanAfter?scanAfter(caption):!published&&scanBefore?scanBefore():({articles:published?[{authorLinks:['https://facebook.com/MyActualPage'],body:caption,links:['https://facebook.com/groups/777/posts/999']}]:[]})};
  const context=new EventEmitter();Object.assign(context,{pages:()=>[page],newPage:async()=>page,setDefaultTimeout:()=>{},close:async()=>{},cookies:async()=>[{name:'c_user',value:'500'},...(!noIdentityCookie?[{name:'i_user',value:activeCookieId}]:[])]});
  const data={accounts:[{id:'acct',name:'账号备注',fbid:'500'}],pages:[expected],groups:[{id:'777',name:'小组'}],posts:[{id:'p',foreign:'仅本地测试'}],jobs:[{id:'job',post:'p',page:'111',target:'777',account:'acct',caption:captionValue,mode:'automatic',status:'armed',armedAt:new Date().toISOString()}],records:[],pools:[{page:'111',group:'777'}],bindings:[{page:'111',account:'acct'}],settings:{showBrowserWindow:false}};
  const store={read:()=>structuredClone(data),update:(_label,fn)=>fn(data)},dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-802-'));
  const logger=createLogger({directory:path.join(dir,'logs')});
  const file=path.join(dir,'fixture.png');if(withFile){fs.writeFileSync(file,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64'));data.jobs[0].assetMedia='image-fixture';data.jobs[0].assetMime=assetMime;}
  const service=createBrowserService({store,dataDir:dir,logger,vault:{getAccount:async()=>({}),redact:String},media:{pathFor:async()=>file,...(verifyImage?{verifyPublishedImage:verifyImage}:{})},launchContext:async()=>context,sleep:async()=>{}});
  t.after(async()=>{await service.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {service,data,stats,logger,setURL:value=>{url=value;}};
}
for(const noIdentityCookie of [false,true])test('V8.1.11 发布前检查：已在小组仍按顺序检查首页→专页→小组，不切换身份；i_user 缺失='+noIdentityCookie,async t=>{
  const {service,data,stats}=fixture(t,{noIdentityCookie});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'succeeded',result.message);
  // V8.1.11 (P1-1): 发布前检查改为首页→专页→小组依次打开核对,
  // 不再是旧流程的“已在小组就不动”。只断言前 3 次导航 (都在提交
  // 前, 确定性); 提交后的详情/显示导航由 waitForTask 的 transient
  // succeeded 竞态决定, 不在此断言。
  assert.deepEqual(stats.navigations.slice(0,3),['https://www.facebook.com/','https://www.facebook.com/111','https://www.facebook.com/groups/777']);assert.equal(stats.menuClicks,0);assert.equal(stats.submits,1);assert.equal(stats.fills,1);assert.equal(data.jobs[0].status,'posted');
});
test('V8.1.11 真实日志场景：会话身份 ID 不同，但编辑器作者链接唯一匹配专页时直接发帖（发布前先检查首页→专页→小组）',async t=>{
  const {service,data,stats}=fixture(t,{activeCookieId:'222'});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'succeeded',result.errorDetail||result.message);
  assert.deepEqual(stats.navigations.slice(0,3),['https://www.facebook.com/','https://www.facebook.com/111','https://www.facebook.com/groups/777']);assert.equal(stats.menuClicks,0);assert.equal(stats.submits,1);assert.equal(data.jobs[0].status,'posted');
});
test('编辑器是其他身份时不填写、不提交，留下可复制的原始错误',async t=>{
  const {service,data,stats,logger}=fixture(t,{wrongAuthor:true});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user');assert.equal(stats.fills,0);assert.equal(stats.submits,0);assert.ok(result.errorId);assert.match(result.errorDetail,/编辑器身份/);assert.equal(data.records.length,0);assert.ok(logger.recent().some(e=>e.level==='error'));
});
test('点击发布后响应丢失只点击一次，保留待核查并禁止重发',async t=>{
  const {service,data,stats}=fixture(t,{failClick:true});
  await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(stats.submits,1);assert.equal(data.jobs[0].status,'needs_review');assert.throws(()=>service.prepare('job',{submit:true}),/核查/);
});
test('错误终端跨重启保留日志，复制任务步骤、错误堆栈并隐藏敏感值',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-logger-802-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const logger=createLogger({directory:dir});logger.error('测试异常',Error('password=sample-password access_token=sample-token test@example.invalid'));
  const reopened=createLogger({directory:dir});assert.equal(reopened.recent().length,1);
  const text=diagnosticText({version:'8.0.2',events:reopened.recent(),tasks:[{id:'task-1',status:'failed',type:'publish',jobId:'job-1',errorId:'error-1',errorDetail:'原始堆栈',steps:[{at:'now',label:'正在定位编辑器'}]}]},reopened.clean);
  assert.match(text,/task-1/);assert.match(text,/job-1/);assert.match(text,/原始堆栈/);assert.match(text,/正在定位编辑器/);assert.doesNotMatch(text,/sample-password|sample-token|test@example.invalid/);
});


test('V8.0.5 whitespace-only caption display changes do not prevent a verified single submission', async t=>{
  const original='Прва реченица.\n\nДруга реченица. 🙏';
  const {service,data,stats}=fixture(t,{withFile:true,captionValue:original,readCaption:(x,stats)=>stats.uploads?x.replace(/\n/g,'\r\n').replace('Друга реченица','Друга\u00a0реченица')+'\n':x});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'succeeded',result.errorDetail||result.message);assert.equal(stats.submits,1);assert.equal(stats.uploads,1);
  assert.equal(data.jobs[0].status,'posted');assert.equal(data.records[0].link,'https://facebook.com/groups/777/posts/999');assert.equal(data.records[0].contentSnapshot.caption,original);
});
test('V8.0.5 meaningful editor differences are blocked before submission', async t=>{
  const {service,data,stats}=fixture(t,{readCaption:x=>x+'额外内容'});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user');assert.match(result.message,/快照不一致/);assert.equal(stats.submits,0);assert.equal(data.records.length,0);
});
test('V8.0.5 diagnostics sort events, job and task steps newest first with timestamps',()=>{
  const text=diagnosticText({version:'8.0.5',events:[{time:'2026-11-28T10:00:00Z',level:'info',event:'old',message:'old message'},{time:'2026-11-28T12:00:00Z',level:'error',event:'new',message:'new message'}],tasks:[{id:'test-task',updated:'2026-11-28T11:00:00Z',type:'login',status:'failed',steps:[{at:'2026-11-28T11:00:00Z',label:'step'}]}]});
  assert.ok(text.indexOf('[2026-11-28T12:00:00Z]')<text.indexOf('[2026-11-28T11:00:00Z]'));
  assert.ok(text.indexOf('[2026-11-28T11:00:00Z]')<text.indexOf('[2026-11-28T10:00:00Z]'));
});

 test('V8.0.5 editor changed during attachment upload stops without submitting',async t=>{
  const {service,data,stats}=fixture(t,{withFile:true,readCaption:(x,stats)=>stats.uploads?x+'实际新增文字':x});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user',result.errorDetail||result.message);assert.equal(stats.uploads,1);assert.equal(stats.submits,0);assert.equal(data.records.length,0);
 });


test('V8.0.6 records an explicit success permalink in alternate group format even for media-only content',async t=>{
  const {service,data,stats}=fixture(t,{captionValue:'',withFile:true,scanAfter:()=>({articles:[],confirmationLinks:['https://www.facebook.com/groups/777/?multi_permalinks=999&ref=notifications']})});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'succeeded',result.errorDetail||result.message);assert.equal(stats.submits,1);assert.equal(data.jobs[0].link,'https://www.facebook.com/groups/777/posts/999/');assert.equal(data.records[0].link,data.jobs[0].link);
});
test('V8.0.6 media-only uncertainty is logged and explicit read-only recovery never reposts',async t=>{
  const {service,data,stats,logger,setURL}=fixture(t,{captionValue:'',withFile:true});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user');assert.equal(stats.submits,1);assert.equal(data.jobs[0].status,'needs_review');assert.equal(data.records.length,0);
  assert.ok(logger.recent().some(e=>e.level==='error'&&e.message.includes('media-only-no-confirmed-link')));
  // V8.1.11 (P0-4): 待核查任务在保存诊断信息后已自动关闭浏览器,
  // 核查前须先重新打开账号浏览器, 再点“读取已打开帖文链接”。
  await service.waitForTask(service.open('acct').taskId);
  setURL('https://facebook.com/groups/888/posts/999/');
  const wrong=await service.waitForTask(service.recoverLink('job').taskId);assert.equal(wrong.status,'needs_user');assert.equal(data.records.length,0);
  setURL('https://facebook.com/groups/777/permalink/999/');
  const correct=await service.waitForTask(service.recoverLink('job').taskId);assert.equal(correct.status,'succeeded',correct.errorDetail||correct.message);assert.equal(stats.submits,1);assert.equal(data.records.length,1);assert.equal(data.jobs[0].link,data.records[0].link);assert.equal(data.jobs[0].status,'posted');assert.throws(()=>service.recoverLink('job'),/待核查/);
});


test('V8.0.7 preflight examines three loaded articles and logs privacy-safe diagnostics',async t=>{
  const entries=Array.from({length:3},(_,i)=>({authorLinks:['https://facebook.com/SomeoneElse'],body:'private-caption-'+i,links:['https://facebook.com/groups/777/posts/'+(123+i)],postLinks:['https://facebook.com/groups/777/posts/'+(123+i)],images:['https://scontent.fbcdn.net/private-image?token=secret']}));
  const {service,data,stats,logger}=fixture(t,{captionValue:'',withFile:true,scanBefore:()=>({articles:entries,hasFeed:true}),scanAfter:()=>({articles:[...entries,{authorLinks:[],body:'',postLinks:['https://facebook.com/groups/777/posts/999'],links:['https://facebook.com/groups/777/posts/999'],images:['https://scontent.fbcdn.net/private-new-image?token=secret']}],hasFeed:true})});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user');assert.equal(stats.submits,1);assert.equal(data.jobs[0].status,'needs_review');assert.equal(data.records.length,0);assert.ok(result.errorId);
  const events=logger.recent();const review=JSON.parse(events.find(e=>e.event==='发布前内容预检').message);
  assert.equal(review.reviewedArticles,3);assert.equal(review.checked.length,3);assert.equal(review.loadedArticles,3);
  const failure=JSON.parse(events.find(e=>e.event==='发布链接未确认').message);
  assert.equal(failure.attempts,45);assert.equal(failure.targetLinks,4);assert.equal(failure.oldLinks,3);assert.equal(failure.uniqueCandidates,0);
  assert.equal(events.filter(e=>e.event==='帖文候选排除原因').length,4);
  assert.doesNotMatch(JSON.stringify(events),/private-caption|private-image|private-new-image|token=secret/);
});
test('V8.0.7 scanner exception preserves original stack and does not submit twice',async t=>{
  const {service,data,stats,logger}=fixture(t,{captionValue:'',withFile:true,scanAfter:()=>{throw Error('fixture scan crashed at articleScan');}});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'needs_user');assert.equal(data.jobs[0].status,'needs_review');assert.equal(stats.submits,1);
  assert.match(logger.recent().find(e=>e.event==='最后一次扫描异常堆栈').message,/fixture scan crashed at articleScan/);
  assert.throws(()=>service.prepare('job',{submit:true}),/核查/);
});


test('V8.0.9 exact author, new recent permalink and image proof save once',async t=>{
 const link='https://www.facebook.com/groups/777/posts/999/',img='https://scontent.fbcdn.net/test-image.jpg';let proofs=0;
 const {service,data,stats}=fixture(t,{captionValue:'',withFile:true,assetMime:'image/webp',verifyImage:async(file,url)=>{proofs++;assert.ok(fs.existsSync(file));assert.equal(url,img);return {matched:true,reason:'strict-pixel-match'};},scanAfter:()=>({articles:[{authorLinks:['https://facebook.com/groups/777/user/111/'],body:'',postLinks:[link],links:[link],recentPostLinks:[link],images:[img]}]})});
 const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
 assert.equal(result.status,'succeeded',result.errorDetail||result.message);assert.equal(stats.submits,1);assert.equal(proofs,1);assert.equal(data.jobs[0].link,link);assert.equal(data.records[0].link,link);
});
test('V8.0.9 image proof failure retains link as an unconfirmed candidate, without re-upload or resubmit',async t=>{
 const link='https://www.facebook.com/groups/777/posts/999/',img='https://scontent.fbcdn.net/test-image.jpg';let proofs=0;
 const {service,data,stats,logger}=fixture(t,{captionValue:'',withFile:true,assetMime:'image/webp',verifyImage:async()=>{proofs++;return {matched:false,reason:'pixel-difference'};},scanAfter:()=>({articles:[{authorLinks:['https://facebook.com/groups/777/user/111/'],body:'',postLinks:[link],links:[link],recentPostLinks:[link],images:[img]}]})});
 const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
 assert.equal(result.status,'needs_user');assert.equal(stats.submits,1);assert.equal(proofs,1);assert.equal(data.records.length,0);assert.equal(data.jobs[0].reviewCandidates[0].link,link);assert.equal(data.jobs[0].reviewCandidates[0].source,'post-submit-new');assert.ok(logger.recent().some(e=>e.event==='纯图片发布内容核对'&&e.message.includes('pixel-difference')));
 // Simulate an old task without persisted review candidates. A feed scan is read-only.
 data.jobs[0].reviewCandidates=[];
 // V8.1.11 (P0-4): 待核查任务在保存诊断信息后已自动关闭浏览器,
 // 核查前须先重新打开账号浏览器 (直接打开目标小组信息流, 供
 // recover 扫描候选), 再点“读取已打开帖文链接”。
 await service.waitForTask(service.open('acct', 'https://www.facebook.com/groups/777').taskId);
 const recover=await service.waitForTask(service.recoverLink('job').taskId);
 assert.equal(recover.status,'needs_user');assert.equal(data.jobs[0].reviewCandidates[0].link,link);assert.equal(data.jobs[0].reviewCandidates[0].source,'visible-feed-review');assert.equal(data.records.length,0);assert.equal(stats.submits,1);
});
