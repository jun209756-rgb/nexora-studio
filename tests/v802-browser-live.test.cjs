'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createBrowserService,discoverBrowser}=require('../src/main/browser.cjs');
const executable=process.env.MUSE_TEST_BROWSER;
test('真实 Edge：预填登录框和重复填写编辑器不会追加旧内容', {skip:!executable,timeout:20000},async t=>{
  const {chromium}=require('playwright-core');
  const {visualFill}=require('../src/main/browser-visual.cjs');
  const browser=await chromium.launch({...discoverBrowser(executable),headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<input id="login" value="old@example.invalid"><div id="editor" role="textbox" contenteditable="true">旧正文</div>');
  const options={settings:{showBrowserWindow:false,operationPaceMs:150}};
  await visualFill(page,page.locator('#login'),'new@example.invalid',options);
  assert.equal(await page.locator('#login').inputValue(),'new@example.invalid');
  for(let i=0;i<2;i++)await visualFill(page,page.locator('#editor'),'新正文 abc',options);
  assert.equal(await page.locator('#editor').innerText(),'新正文 abc');
});
test('真实 Edge 本地页面：备注不同、无 i_user、已在小组时发布一次，并读取未绑定身份列表', {skip:!executable,timeout:45000},async t=>{
  const {chromium}=require('playwright-core');
  const browser=await chromium.launch({...discoverBrowser(executable),headless:true});
  const context=await browser.newContext();
  await context.addCookies([{name:'c_user',value:'500',domain:'.facebook.com',path:'/'},{name:'i_user',value:'222',domain:'.facebook.com',path:'/'}]);
  const groupURL='https://www.facebook.com/groups/777/';
  const html=`<!doctype html><html lang="zh"><meta charset="utf-8"><style>body{font:18px sans-serif;padding:30px}button,a{padding:10px;display:inline-block}[role=dialog]{padding:30px;background:#eef4ff;width:600px}[contenteditable]{min-height:80px;background:white;padding:12px}</style><body>
    <nav role="navigation"><a href="/groups/777/">小组</a><button aria-label="Account" onclick="window.menuClicks++;document.getElementById('identities').hidden=false">账号</button></nav>
    <main role="main"><h1>本地小组测试</h1><button id="create" onclick="document.getElementById('composer').hidden=false">写点什么...</button></main>
    <div role="dialog" id="composer" hidden><h2>创建帖子</h2><a href="https://www.facebook.com/MyActualPage">Страница · 真实 Facebook 名称</a><button aria-expanded="true">公开</button><div role="textbox" contenteditable="true"></div><input type="file" accept="video/mp4" onchange="window.uploads++"><button id="submit">发布</button></div>
    <div role="dialog" id="identities" hidden><h2>Your profile and Pages</h2><input type="search" aria-label="搜索身份"><a href="https://www.facebook.com/profile.php?id=500">实际个人账号</a><a href="https://www.facebook.com/MyActualPage">Страница · 真实 Facebook 名称</a><a href="https://www.facebook.com/222">未绑定但可切换的专页</a></div>
    <div role="status" id="result"></div><script>window.menuClicks=0;window.submits=0;window.uploads=0;document.getElementById('submit').onclick=()=>{window.submits++;document.getElementById('composer').hidden=true;document.getElementById('result').innerHTML='Your post was published <a href="https://www.facebook.com/groups/777/posts/999/">查看帖子</a>'};document.addEventListener('keydown',e=>{if(e.key==='Escape')for(const d of document.querySelectorAll('[role=dialog]'))d.hidden=true;});</script></body></html>`;
  let navigationCount=0;
  await context.route('**/*',route=>{if(route.request().isNavigationRequest())navigationCount++;return route.fulfill({status:200,contentType:'text/html',body:html});});
  const page=await context.newPage();await page.goto(groupURL);
  const data={accounts:[{id:'a',name:'账号备注',fbid:'500'}],pages:[{id:'111',name:'任意中文备注',url:'https://www.facebook.com/MyActualPage'}],groups:[{id:'777',name:'小组备注'}],posts:[{id:'p'}],jobs:[{id:'job',page:'111',target:'777',account:'a',post:'p',mode:'automatic',status:'armed',armedAt:new Date().toISOString(),caption:'Video caption. '.repeat(25).trim(),assetMedia:'video-id',assetMime:'video/mp4'}],records:[],bindings:[{page:'111',account:'a'}],pools:[{page:'111',group:'777'}],settings:{showBrowserWindow:false,showClickIndicator:false,operationPaceMs:280}};
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-real-dom-'));
  const video=path.join(dir,'sample.mp4');fs.writeFileSync(video,Buffer.from('local test video fixture'));
  const service=createBrowserService({store:{read:()=>structuredClone(data),update:(_l,fn)=>fn(data)},vault:{getAccount:async()=>({}),redact:String},dataDir:dir,media:{pathFor:async()=>video},launchContext:async()=>context,sleep:ms=>new Promise(resolve=>setTimeout(resolve,Math.min(ms,50)))});
  t.after(async()=>{await service.close();await browser.close();fs.rmSync(dir,{recursive:true,force:true});});
  const result=await service.waitForTask(service.prepare('job',{submit:true}).taskId);
  assert.equal(result.status,'succeeded',result.errorDetail||result.message);
  assert.equal(navigationCount,1);assert.equal(await page.evaluate(()=>window.menuClicks),0);assert.equal(await page.evaluate(()=>window.uploads),1);assert.equal(await page.evaluate(()=>window.submits),1);
  await context.clearCookies({name:'i_user'});
  await page.evaluate(()=>{
    const input=document.querySelector('#identities input');
    input.addEventListener('input',()=>{for(const a of document.querySelectorAll('#identities a'))a.style.display=a.textContent.includes(input.value)?'inline-block':'none';});
    input.value='未绑定';input.dispatchEvent(new Event('input'));
  });
  const identities=await service.waitForTask(service.refreshIdentities('a').taskId);
  assert.equal(identities.status,'succeeded',identities.errorDetail||identities.message);
  assert.equal(data.accounts[0].availableIdentities.length,3);
  assert.ok(data.accounts[0].availableIdentities.some(x=>x.id==='222'));
  assert.equal(data.accounts[0].identitiesComplete,true);
  assert.equal(data.accounts[0].currentIdentity.id,'500');
  await page.evaluate(()=>{
    document.querySelector('#identities a[href$="/222"]').onclick=e=>{e.preventDefault();document.cookie='i_user=222;path=/';document.getElementById('identities').hidden=true;};
    document.querySelector('#identities a[href$="id=500"]').onclick=e=>{e.preventDefault();document.cookie='i_user=;path=/;max-age=0';document.getElementById('identities').hidden=true;};
  });
  const available=data.accounts[0].availableIdentities;
  const switched=await service.waitForTask(service.switchAvailableIdentity('a',available.find(x=>x.id==='222').key).taskId);
  assert.equal(switched.status,'succeeded',switched.errorDetail||switched.message);
  assert.equal(data.accounts[0].currentIdentity.id,'222');
  const personal=await service.waitForTask(service.switchAvailableIdentity('a',available.find(x=>x.id==='500').key).taskId);
  assert.equal(personal.status,'succeeded',personal.errorDetail||personal.message);
  assert.equal(data.accounts[0].currentIdentity.type,'personal');
});
