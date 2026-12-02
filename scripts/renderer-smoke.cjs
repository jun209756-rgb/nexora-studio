'use strict';

// Used only by the isolated desktop --muse-ui-check. No browser login,
// publication, collection, network request, credential or native dialog is run.
module.exports = async function runRendererChecks(win) {
  const checks=[];
  const js=source=>win.webContents.executeJavaScript(source,true);
  const ensure=async(source,label)=>{
    const result=await js(`(async()=>{const started=Date.now();while(Date.now()-started<10000){if(${source})return true;await new Promise(r=>setTimeout(r,30));}return false;})()`);
    if(!result){const snapshot=await js(`JSON.stringify({modal:!!document.querySelector('[role=dialog]'),terminal:document.querySelector('.terminal-output')?.textContent,errors:document.querySelector('.startup-panel')?.textContent,body:document.body.innerText.slice(-1400)})`);throw Error('Renderer check failed: '+label+'; '+snapshot);}
    checks.push(label);
    console.log('UI CHECK: '+label);
  };
  const call=async(method,payload={})=>{
    const result=await js(`window.muse.call(${JSON.stringify(method)},${JSON.stringify(payload)})`);
    if(!result?.ok)throw Error(method+': '+(result?.error||'no response'));
    return result.data;
  };
  const nav=async(name)=>{
    await js(`(()=>{const button=[...document.querySelectorAll('.side-nav button')].find(b=>b.title===${JSON.stringify(name)});if(!button)throw Error('Navigation missing');button.click();})()`);
    await ensure(`document.querySelector('h1')?.textContent===${JSON.stringify(name)}`,'view: '+name);
  };
  const click=label=>js(`(()=>{const button=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)});if(!button)throw Error('Button missing: '+${JSON.stringify(label)});button.click();})()`);
  const closeModal=async()=>{
    await js(`(()=>{const b=document.querySelector('[role=dialog] [aria-label="关闭"]');if(!b)throw Error('Modal close missing');b.click();})()`);
    await ensure(`!document.querySelector('[role=dialog]')`,'modal closes');
  };
  const setField=(name,value)=>js(`(()=>{const el=document.querySelector('[role=dialog] [name=${JSON.stringify(name)}]');if(!el)throw Error('Field missing');const prototype=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.focus();})()`);
  await ensure(`!!document.querySelector('.app-shell .side-nav')`,'desktop renderer ready');
  const expectedVersion=require('../package.json').version;
  await ensure(`document.querySelector('.version-badge')?.textContent===${JSON.stringify('V'+expectedVersion)}`,'version badge matches package');
  await ensure(`document.querySelector('.overview-hero .badge')?.textContent.includes(${JSON.stringify('V'+expectedVersion)})`,'overview version matches package');
  if(!win.getTitle().includes('V'+expectedVersion))throw Error('Window title is not the packaged version');
  await click('错误终端');
  await ensure(`!!document.querySelector('[role=dialog] .terminal-output')`,'error terminal opens');
  await js(`window.dispatchEvent(new ErrorEvent('error',{message:'桌面诊断自检 password=sample-secret'}))`);
  await ensure(`document.querySelector('[role=dialog] .terminal-output')?.textContent.includes('桌面诊断自检')`,'renderer errors reach persisted terminal');
  const clipboard=require('electron').clipboard,previousClipboard=await clipboard.readText();
  try{
    await call('diagnostics:copy');
    const copied=await clipboard.readText();
    if(!copied.includes('桌面诊断自检')||copied.includes('sample-secret'))throw Error('Copied diagnostic is missing or not redacted');
    checks.push('real clipboard diagnostic copy and redaction');
  }finally{await clipboard.writeText(previousClipboard);}
  const screenshotArg=process.argv.find(v=>v.startsWith('--muse-smoke-screenshot='));
  if(screenshotArg){await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))`);await new Promise(r=>setTimeout(r,400));const filename=screenshotArg.slice(screenshotArg.indexOf('=')+1).replace(/\.png$/,'-terminal.png');if(require('node:path').isAbsolute(filename)&&filename.endsWith('.png'))require('node:fs').writeFileSync(filename,(await win.webContents.capturePage()).toPNG());}
  await closeModal();
  // Lazy catalog thumbnails must remain hidden during the offline check.
  await js(`(()=>{const style=document.createElement('style');style.id='muse-offline-ui-check';style.textContent='img{display:none!important}';document.head.append(style);})()`);
  for(const name of ['工作区概览','发帖工作台','专页排帖','帖文库','专页管理','小组管理','专页小组池','账号管理','背景图库','发布记录','数据采集','数据分析','AI 内容洞察','配置中心','运行日志'])await nav(name);
  await nav('配置中心');
  for(const label of ['密钥与连接','导入与表头','备份与迁移','工作区设置']){
    await click(label);await ensure(`[...document.querySelectorAll('.settings-tabs button')].some(b=>b.textContent===${JSON.stringify(label)}&&b.classList.contains('active'))`,'settings: '+label);
  }
  await nav('帖文库');
  await click('新建帖文');
  await ensure(`!!document.querySelector('[role=dialog] [name="foreign"]')`,'post editor fields');
  await js(`new Promise(r=>setTimeout(r,80))`);
  await setField('zh','界面自检中文参考，不能自动作为发布正文');
  await setField('drive','1renderer_check_material_1234567890');
  await js(`document.querySelector('[role=dialog] [name="zh"]').focus()`);
  await js(`new Promise(r=>setTimeout(r,5300))`);
  await ensure(`document.activeElement?.name==='zh'&&document.querySelector('[role=dialog] [name="zh"]').value==='界面自检中文参考，不能自动作为发布正文'`,'unsaved form and focus survive polling');
  await js(`document.querySelector('[role=dialog] form').requestSubmit()`);
  await ensure(`!document.querySelector('[role=dialog]')`,'real post save through renderer IPC');
  let boot=await call('bootstrap');
  const mediaPost=boot.state.posts.find(p=>p.drive==='1renderer_check_material_1234567890');
  if(!mediaPost||mediaPost.foreign!=='')throw Error('Chinese caption was incorrectly used as actual caption');
  checks.push('empty actual caption stays empty');
  const pageId='990000000000101',groupId='990000000000102';
  await call('entity:save',{kind:'pages',entity:{id:pageId,name:'桌面自检 · 专页'}});
  await call('entity:save',{kind:'groups',entity:{id:groupId,name:'桌面自检 · 小组',tag:'自检本机资料'}});
  const account=await call('entity:save',{kind:'accounts',entity:{name:'桌面自检 · 无凭据账号',email:'',fbid:'',role:'发布 / 采集'}});
  const post=await call('entity:save',{kind:'posts',entity:{foreign:'Renderer check caption.',zh:'桌面自检文案',guideNo:'UI-CHECK',aiLabel:false}});
  await nav('发帖工作台');
  await js(`(()=>{const close=document.querySelector('[role=dialog] [aria-label="关闭"]');if(close)close.click()})()`);
  await ensure(`!document.querySelector('[role=dialog]')`,'post picker visible without modal');
  await ensure(`(()=>{const list=document.querySelector('.work-post-list');return !!list&&getComputedStyle(list).minHeight==='520px'&&list.getBoundingClientRect().width>350})()`,'enlarged post picker has usable space');
  if(screenshotArg){await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))`);await new Promise(r=>setTimeout(r,300));const filename=screenshotArg.slice(screenshotArg.indexOf('=')+1).replace(/\.png$/,'-post-picker.png');if(require('node:path').isAbsolute(filename)&&filename.endsWith('.png'))require('node:fs').writeFileSync(filename,(await win.webContents.capturePage()).toPNG());}
  await call('pool:set',{page:pageId,groupIds:[groupId]});
  await call('bindings:set',{page:pageId,accountIds:[account.id]});
  const entries=[{post:post.id,page:pageId,target:groupId,account:account.id}];
  const jobs=await call('jobs:create',{entries,startAt:new Date(Date.now()+86400000).toISOString(),intervalMinutes:15,mode:'review'});
  if(jobs[0]?.caption!=='Renderer check caption.')throw Error('Scheduled caption snapshot mismatch');
  const duplicate=await js(`window.muse.call('jobs:create',${JSON.stringify({entries,startAt:new Date(Date.now()+86400000).toISOString(),intervalMinutes:15,mode:'review'})})`);
  if(duplicate.ok)throw Error('Duplicate post/page/group was accepted');
  checks.push('relations, schedule snapshot and duplicate guard through real IPC');
  const record=await call('records:save',{record:{jobId:jobs[0].id,link:`https://www.facebook.com/groups/${groupId}/posts/990000000000103/`}});
  await call('records:metrics',{id:record.id,values:{likes:0,comments:null,shares:12}});
  boot=await call('bootstrap');
  if(boot.state.jobs.find(x=>x.id===jobs[0].id)?.status!=='posted')throw Error('Permalink save did not mark job posted');
  if(boot.state.records.find(x=>x.id===record.id)?.comments!==null)throw Error('Unknown metric became zero');
  checks.push('permalink changes actual job status; zero and unknown remain distinct');
  const compositePost=await call('entity:save',{kind:'posts',entity:{foreign:'Offline image check.',zh:'离线图片自检',aiLabel:false}});
  const png=await js(`(()=>{const canvas=document.createElement('canvas');canvas.width=160;canvas.height=240;const c=canvas.getContext('2d');c.fillStyle='#377CF6';c.fillRect(0,0,160,120);c.fillStyle='#E5E7EB';c.fillRect(0,120,160,120);return canvas.toDataURL('image/png');})()`);
  const composite=await call('media:save-composite',{postId:compositePost.id,dataURL:png,caption:'Offline image check.'});
  if(!composite.mediaId||!composite.thumbMedia)throw Error('Actual PNG or native thumbnail was not cached');
  checks.push('real composite PNG and native thumbnail persisted');
  const canvasRead=await js(`new Promise((resolve,reject)=>{const image=new Image();image.crossOrigin='anonymous';const timeout=setTimeout(()=>reject(Error('Media image loading timed out')),10000);image.onload=()=>{clearTimeout(timeout);try{const canvas=document.createElement('canvas');canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;const c=canvas.getContext('2d');c.drawImage(image,0,0);const top=[...c.getImageData(40,40,1,1).data],bottom=[...c.getImageData(40,180,1,1).data];resolve({width:canvas.width,height:canvas.height,top,bottom,exported:canvas.toDataURL('image/png').startsWith('data:image/png;base64,')});}catch(e){reject(e);}};image.onerror=()=>{clearTimeout(timeout);reject(Error('Media protocol image failed to load'));};image.src=window.muse.mediaURL(${JSON.stringify(composite.mediaId)});})`);
  if(!canvasRead.exported||canvasRead.width!==160||canvasRead.height!==240||canvasRead.top[2]!==246||canvasRead.bottom[0]!==229)throw Error('Local media CORS or composite pixels were incorrect');
  checks.push('local muse media decodes, canvas remains readable, top and bottom pixels match');
  await nav('专页管理');await click('添加专页');await ensure(`!!document.querySelector('[role=dialog] [name="id"]')`,'page editor');await closeModal();
  await nav('小组管理');await click('添加小组');await ensure(`!!document.querySelector('[role=dialog] [name="tag"]')`,'manual group tags');await closeModal();
  await nav('账号管理');await click('添加账号');await ensure(`document.querySelector('[role=dialog] [name="totp"]')?.type==='password'&&document.querySelector('[role=dialog] [name="password"]')?.type==='password'`,'password and TOTP masked');await closeModal();
  await nav('帖文库');await click('导入帖文');await ensure(`document.querySelector('[role=dialog] select')?.options.length===5`,'exactly five import categories');await closeModal();
  await nav('数据采集');await ensure(`!!document.querySelector('[aria-label="选择采集账号"]')&&[...document.querySelectorAll('button')].some(b=>b.textContent.includes('一键采集'))`,'prominent account and collection button');
  await nav('专页排帖');await ensure(`!!document.querySelector('.table-wrap')`,'schedule list renders real data');
  await nav('专页小组池');await ensure(`!!document.querySelector('.relations-layout')`,'page pool and binding controls');
  await nav('运行日志');await ensure(`document.querySelector('.log-message')?.textContent!=='工作区操作'`,'actual persisted log text');
  await nav('工作区概览');
  await js(`document.getElementById('muse-offline-ui-check')?.remove()`);
  await ensure(`!!document.querySelector('.app-shell')&&!document.querySelector('.startup-panel')`,'no render error boundary');
  await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))`);
  return checks;
};
