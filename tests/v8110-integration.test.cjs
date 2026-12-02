'use strict';
// V8.1.10 集成测试: createJobs 彩色背景方式分流 (直接适配 / 人工辅助 /
// review 强制人工)、能力检查分流、validateCompositeAsset 按模式、
// awaiting_manual 状态机与调度器不派发。
// 只跑本文件: node --test tests/v8110-integration.test.cjs
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {openStore}=require('../src/main/store.cjs');
const {createDomain}=require('../src/main/domain.cjs');
const {validateCompositeAsset, assessColorBgPreflight}=require('../src/main/browser-preflight.cjs');
const {JOB_TRANSITIONS, isLegalTransition, DUE_STATUSES, isDispatchableJob}=require('../src/main/scheduler.cjs');
const {assessColorBgDirectCapability, buildColorBgTask}=require('../src/main/color-bg-publish.cjs');

async function workspace(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-v8110-int-'));
  const store=await openStore({dataDir:dir});
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {dir,store,domain:createDomain(store)};
}
function seed(domain){
  const page=domain.saveEntity('pages',{id:'123456789',name:'专页'});
  const group=domain.saveEntity('groups',{id:'987654321',name:'小组'});
  const account=domain.saveEntity('accounts',{name:'账号',email:'account@example.invalid'});
  domain.setBindings(page.id,[account.id]);domain.setPool(page.id,[group.id]);
  return {page,group,account};
}
function schedule(domain,e,postId,opts={}){
  return domain.createJobs({entries:[{page:e.page.id,target:e.group.id,account:e.account.id,post:postId}],startAt:'2026-12-05T12:00:00Z',intervalMinutes:15,mode:opts.mode||'automatic',colorBgPublishMethod:opts.colorBgPublishMethod})[0];
}
function bgPost(domain,foreign){
  const post=domain.saveEntity('posts',{foreign:foreign||'Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.',zh:'参考',bgId:'248623902401250'});
  domain.store.update('test media',s=>{const p=s.posts.find(p=>p.id===post.id);p.mediaId='a'.repeat(64);p.mediaMime='image/png';});
  return post;
}

function bgTextPost(domain,foreign){
  // V8.1.23: 背景图 ID＋文字（不带图片）＝ 3 彩帖；带图片的组合已归为 5 合成图。
  return domain.saveEntity('posts',{foreign:foreign||'Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.',zh:'参考',bgId:'248623902401250'});
}
test('V8.1.10: 彩色背景任务默认走直接适配 (armed, 自动派发), 快照四部分独立',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  const post=bgTextPost(domain);
  const job=schedule(domain,e,post.id);
  assert.equal(job.colorBg,true);
  assert.equal(job.publishMethod,'color-bg-direct');
  assert.equal(job.status,'armed');
  assert.ok(job.armedAt,'armed 任务须写 armedAt');
  assert.equal(job.publishMode,'bg_text');
  assert.equal(job.bgStyleId,'248623902401250');
  assert.equal(job.originalMediaId,'');
  assert.equal(job.assetMedia,'');
  assert.equal(job.assetComposite,'','彩色背景任务绝不带拼接图');
  assert.equal(job.caption,'Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.','正文逐字照发');
  assert.equal(job.legacyCompositeIgnored,false);
});

test('V8.1.10: 选人工插件辅助的彩色背景任务进 awaiting_manual, 调度器不派发',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  const post=bgTextPost(domain);
  const job=schedule(domain,e,post.id,{colorBgPublishMethod:'color-bg-manual'});
  assert.equal(job.colorBg,true);
  assert.equal(job.publishMethod,'color-bg-manual');
  assert.equal(job.status,'awaiting_manual');
  assert.equal(job.armedAt,'');
  // 调度器: awaiting_manual 不在 DUE_STATUSES 里, 永不派发
  assert.equal(DUE_STATUSES.has('awaiting_manual'),false);
  assert.equal(isDispatchableJob(job,Date.parse('2026-12-05T12:00:01Z')),false);
  assert.equal(isDispatchableJob({...job,status:'armed',armedAt:'2026-12-05T11:00:00Z'},Date.parse('2026-12-05T12:00:01Z')),true);
  // 人工任务可以取消 (updateJob 白名单含 canceled)
  const canceled=domain.updateJob(job.id,{status:'canceled'});
  assert.equal(canceled.status,'canceled');
});

test('V8.1.10: review 执行方式的彩色背景任务强制改走人工 (适配器没有准备草稿这一步)',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  const post=bgTextPost(domain);
  const job=schedule(domain,e,post.id,{mode:'review'});
  assert.equal(job.publishMethod,'color-bg-manual');
  assert.equal(job.status,'awaiting_manual');
});

test('V8.1.10: 普通帖文不写彩色背景标记',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  const post=domain.saveEntity('posts',{foreign:'Амин',zh:'参考'});
  const job=schedule(domain,e,post.id);
  assert.equal(job.colorBg,false);
  assert.equal(job.publishMethod,'');
  assert.equal(job.status,'armed');
});

test('V8.1.10: 能力检查分流 —— 直接放行自动派发, 人工拦截自动派发, 无效 bgId 拦截',()=>{
  const direct=assessColorBgPreflight({job:{colorBg:true,publishMethod:'color-bg-direct',bgId:'248623902401250',caption:'Амин',target:'987654321'},hasMedia:true});
  assert.equal(direct.applies,true);
  assert.equal(direct.ok,true);
  assert.equal(direct.requiresManual,false);
  assert.equal(direct.blockAuto,false);
  assert.equal(direct.method,'color-post-adapter');
  const manual=assessColorBgPreflight({job:{colorBg:true,publishMethod:'color-bg-manual',bgId:'248623902401250',caption:'Амин',target:'987654321'},hasMedia:true});
  assert.equal(manual.applies,true);
  assert.equal(manual.ok,true);
  assert.equal(manual.requiresManual,true);
  assert.equal(manual.blockAuto,true);
  assert.equal(manual.method,'manual-plugin-assist');
  assert.equal(manual.manualStatus,'awaiting_manual');
  const bad=assessColorBgPreflight({job:{colorBg:true,publishMethod:'color-bg-direct',bgId:'abc',caption:'Амин',target:'987654321'}});
  assert.equal(bad.ok,false);
  assert.equal(bad.blockAuto,true);
  const plain=assessColorBgPreflight({job:{colorBg:false,publishMethod:'',bgId:'',caption:'hi',target:'@page'}});
  assert.equal(plain.applies,false);
});

test('V8.1.10: validateCompositeAsset 按模式 —— 彩色背景不验拼接图, 模式 ⑦ 才验',()=>{
  assert.equal(validateCompositeAsset({bgId:'248623902401250',assetComposite:'',publishMode:'bg_text_image'}).ok,true);
  assert.equal(validateCompositeAsset({bgId:'248623902401250',assetComposite:'',publishMode:'bg_text'}).ok,true);
  const blocked=validateCompositeAsset({bgId:'',assetComposite:'',publishMode:'local_composite'});
  assert.equal(blocked.ok,false);
  assert.equal(validateCompositeAsset({bgId:'',assetComposite:'x'.repeat(64),compositeExists:true,compositeDecodable:true,publishMode:'local_composite'}).ok,true);
});

test('V8.1.10: awaiting_manual 状态机转移',()=>{
  assert.ok(JOB_TRANSITIONS.awaiting_manual,'JOB_TRANSITIONS 须有 awaiting_manual');
  assert.equal(isLegalTransition('draft','awaiting_manual'),true);
  assert.equal(isLegalTransition('armed','awaiting_manual'),true);
  assert.equal(isLegalTransition('awaiting_manual','posted'),true);
  assert.equal(isLegalTransition('awaiting_manual','canceled'),true);
  assert.equal(isLegalTransition('awaiting_manual','armed'),true);
  assert.equal(isLegalTransition('awaiting_manual','running'),false,'人工任务不能直接变执行中');
  assert.equal(isLegalTransition('awaiting_manual','needs_review'),false);
});

test('V8.1.10: 直接适配能力评估与任务结构',()=>{
  const cap=assessColorBgDirectCapability({caption:'Амин',bgId:'248623902401250',hasMedia:true,target:'987654321'});
  assert.equal(cap.ok,true);
  assert.equal(cap.publishMethod,'color-post-adapter');
  assert.equal(cap.autoPublishSupported,true);
  assert.equal(cap.requiresManual,false);
  assert.equal(cap.fallbackMethod,'manual-plugin-assist');
  assert.ok(String(cap.riskNotice||'').length>0,'风险说明须随能力评估一起出');
  const directTask=buildColorBgTask({jobId:'job_x',postId:'post_x',caption:'Амин',bgId:'248623902401250',pageId:'123456789',target:'987654321',direct:true});
  assert.equal(directTask.publishMethod,'color-bg-direct');
  assert.equal(directTask.status,'armed');
  const manualTask=buildColorBgTask({jobId:'job_y',postId:'post_y',caption:'Амин',bgId:'248623902401250',pageId:'123456789',target:'987654321'});
  assert.equal(manualTask.publishMethod,'manual-plugin-assist');
  assert.equal(manualTask.status,'awaiting_manual');
});
