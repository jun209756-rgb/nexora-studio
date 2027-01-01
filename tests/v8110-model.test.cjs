'use strict';
// V8.1.10 A 路: 发布模式 / 背景样式 / 彩色背景快照 / 历史拼接停用。
// 只跑本文件: node --test tests/v8110-model.test.cjs
// 不登录 Facebook、不真实发帖、不联网 (目录用本地 assets 文件)。
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {openStore}=require('../src/main/store.cjs');
const {createDomain,resolvePublishMode,resolveJobPublishMode,isLegacyCompositePost,legacyCompositeNote,effectiveJobCaption,checkPostCompositeForScheduling,checkPostForScheduling,postSnapshot,jobSnapshot,normalizeBackgroundRow,normalizeLegacyState}=require('../src/main/domain.cjs');
const {MediaService,matchBackgroundById,enrichCatalogBackground,normalizeBackgroundImportRow}=require('../src/main/media.cjs');
const catalog=require('../assets/background_catalog.json');

const CRC_TABLE=(()=>{const t=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c>>>0;}return t;})();
function crc32(buf){let c=0xffffffff;for(const b of buf)c=CRC_TABLE[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
function chunk(type,data){const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const body=Buffer.concat([Buffer.from(type,'ascii'),data]);const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(body));return Buffer.concat([len,body,crc]);}
function encodePng(width,height,rgba){
  const raw=Buffer.alloc(height*(1+width*4));
  for(let y=0;y<height;y++){raw[y*(1+width*4)]=0;rgba.copy(raw,y*(1+width*4)+1,y*width*4,(y+1)*width*4);}
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}
function solidPng(width,height,[r,g,b,a=255]){
  const rgba=Buffer.alloc(width*height*4);
  for(let i=0;i<rgba.length;i+=4){rgba[i]=r;rgba[i+1]=g;rgba[i+2]=b;rgba[i+3]=a;}
  return encodePng(width,height,rgba);
}
const dataURL=bytes=>'data:image/png;base64,'+bytes.toString('base64');
const {decodePng}=require('../src/main/media.cjs');
function stubRenderComposite(media){
  return async ({bgMediaId,bottomMediaId,text})=>{
    const bg=decodePng(fs.readFileSync(media.pathFor(bgMediaId)));
    const bot=bottomMediaId?decodePng(fs.readFileSync(media.pathFor(bottomMediaId))):null;
    const W=1080,topH=Math.round(W*bg.height/bg.width),botH=bot?Math.round(W*bot.height/bot.width):0;
    const out=Buffer.alloc(W*(topH+botH)*4);
    const blit=(img,dy,dh)=>{
      for(let y=0;y<dh;y++){const sy=Math.min(img.height-1,Math.floor(y*img.height/dh));
        for(let x=0;x<W;x++){const sx=Math.min(img.width-1,Math.floor(x*img.width/W));
          const s=(sy*img.width+sx)*4,d=((dy+y)*W+x)*4;
          out[d]=img.data[s];out[d+1]=img.data[s+1];out[d+2]=img.data[s+2];out[d+3]=img.data[s+3];}}
    };
    blit(bg,0,topH);if(bot)blit(bot,topH,botH);
    return {dataURL:dataURL(encodePng(W,topH+botH,out)),width:W,height:topH+botH,topHeight:topH,bottomHeight:botH,fontSize:72,lines:[text],ink:'#ffffff',overflow:false};
  };
}
async function workspace(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-v8110-'));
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
function schedule(domain,e,postId){
  return domain.createJobs({entries:[{page:e.page.id,target:e.group.id,account:e.account.id,post:postId}],startAt:'2026-12-05T12:00:00Z',intervalMinutes:15,mode:'review'})[0];
}
async function mediaFixture(t){
  const {dir,store,domain}=await workspace(t);
  const e=seed(domain);
  const media=new MediaService({store,dataDir:dir,google:{download:async()=>{throw Error('test: no drive download');}},vault:{redact:x=>String(x??'')},imageTools:{thumbnail:async()=>solidPng(1,1,[200,200,200]),renderComposite:()=>{throw Error('stub replaced below');}},catalog});
  media.imageTools.renderComposite=stubRenderComposite(media);
  return {dir,store,domain,media,...e};
}
function seedBackground(media,bgPng,id='168094414044546'){
  const saved=media.saveBuffer(bgPng,'bg.png');
  media.store.update('test bg',s=>{s.backgrounds.push({id,name:'测试背景',url:'https://raz1ner.com/images/Background-Color/'+id+'-2x.png',mediaId:saved.id,source:'test'});});
  return saved;
}
const SERBIAN='Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.';

// ---- 1. 发布模式推导: 7 种 + 自动识别 ⑤ ----
test('模式推导: bgId+正文+图片自动识别为⑤; 其余按正文/素材/视频分流',()=>{
  // V8.1.95: 背景图 ID＋文字＋图片 ＝ Facebook 原生彩底图文（bg_text_image，非本地拼接）；视频即使误填背景图 ID 也是视频帖。
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'}),'bg_text_image');
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250',mediaId:'a'.repeat(64),mediaMime:'video/mp4'}),'video');
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250',publishMode:'bg_text_image',publishModeSource:'manual'}),'bg_text_image');
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250'}),'bg_text');
  assert.equal(resolvePublishMode({foreign:SERBIAN}),'text');
  assert.equal(resolvePublishMode({mediaId:'a'.repeat(64)}),'image');
  assert.equal(resolvePublishMode({foreign:SERBIAN,mediaId:'a'.repeat(64)}),'text_image');
  assert.equal(resolvePublishMode({foreign:'',mediaId:'a'.repeat(64),mediaMime:'video/mp4'}),'video');
  assert.equal(resolvePublishMode({foreign:SERBIAN,compositeMedia:'c'.repeat(64)}),'local_composite');
  // 手动模式优先于自动推导
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250',publishMode:'local_composite',publishModeSource:'manual'}),'local_composite');
  assert.equal(resolvePublishMode({foreign:SERBIAN,bgId:'248623902401250',publishMode:'text',publishModeSource:'manual'}),'text');
});

test('背景样式 ID 一律按字符串保存: 数字输入也被转成字符串, 不丢精度',async t=>{
  const {domain}=await workspace(t);
  const post=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:248623902401250,drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  assert.equal(typeof post.bgId,'string');
  assert.equal(post.bgId,'248623902401250');
  assert.equal(post.publishMode,'bg_text_image');
  assert.equal(post.publishModeSource,'auto');
  assert.throws(()=>domain.saveEntity('posts',{foreign:'x',bgId:'1234'}),/5–30 位数字字符串/);
  assert.throws(()=>domain.saveEntity('posts',{foreign:'x',bgId:'abc'}),/5–30 位数字字符串/);
});

// ---- 2. 背景样式行: 样式 ID 与本地文件 ID 明确区分 ----
test('背景样式行: id 是样式 ID, mediaId 是本地文件 ID, 预览只供展示',()=>{
  const row=normalizeBackgroundRow({id:'248623902401250',name:'3D',url:'https://raz1ner.com/images/Background-Color/248623902401250-2x.png',mediaId:'a'.repeat(64)});
  assert.equal(row.id,'248623902401250');
  assert.notEqual(row.id,row.mediaId);
  assert.equal(row.previewUrl,'https://raz1ner.com/images/Background-Color/248623902401250-2x.png');
  assert.equal(row.suggestedInk,'auto');
  assert.equal(row.isValid,null);
  assert.equal(row.lastVerifiedAt,'');
  assert.throws(()=>normalizeBackgroundRow({id:'1234'}),/5–30 位数字字符串/);
  assert.throws(()=>normalizeBackgroundRow({id:248623902401250,url:'http://example.com/x.png'}),/链接/);
});

// ---- 3. 背景精确匹配: 真实 1102 条目录 ----
test('背景精确匹配: 248623902401250 命中目录, 查不到返回 null/抛错, 绝不随机',()=>{
  assert.equal(catalog.count,1102);
  assert.equal(catalog.items.length,1102);
  const hit=matchBackgroundById('248623902401250',[],catalog.items);
  assert.equal(hit.found,true);
  assert.equal(hit.id,'248623902401250');
  assert.equal(hit.url,'https://raz1ner.com/images/Background-Color/248623902401250-2x.png');
  assert.equal(hit.watermark,true);
  assert.equal(hit.suggestedInk,'auto');
  assert.equal(hit.isValid,null);
  assert.equal(matchBackgroundById('999999999999999',[],catalog.items),null);
  assert.equal(matchBackgroundById('abc',[],catalog.items),null);
  assert.equal(matchBackgroundById(248623902401250,[],catalog.items).id,'248623902401250');
  // 已保存的行优先于目录
  const saved=matchBackgroundById('248623902401250',[{id:'248623902401250',name:'我的背景',url:'https://example.invalid/x.png',mediaId:'b'.repeat(64)}],catalog.items);
  assert.equal(saved.source,'saved');
  assert.equal(saved.mediaId,'b'.repeat(64));
});

test('Google 表格导入背景行归一化: ID/预览链接/分类/建议墨色',()=>{
  const row=normalizeBackgroundImportRow({id:'248623902401250',name:'黄底笑脸',previewUrl:'https://raz1ner.com/images/Background-Color/248623902401250-2x.png',category:'3D',suggestedInk:'#1d1d1f'});
  assert.equal(row.id,'248623902401250');
  assert.equal(row.previewUrl,'https://raz1ner.com/images/Background-Color/248623902401250-2x.png');
  assert.equal(row.category,'3D');
  assert.equal(row.suggestedInk,'#1d1d1f');
  assert.equal(row.source,'import');
  assert.throws(()=>normalizeBackgroundImportRow({id:'xyz'}),/背景样式 ID/);
});

// ---- 4. 历史拼接图标记: 文件保留, 不再用于发布 ----
test('历史拼接图: bgId+拼接图=停用标记; 手动模式⑦的拼接图不是历史错误',async t=>{
  const {domain,store}=await workspace(t);
  const e=seed(domain);
  const compId='c'.repeat(64);
  // V8.1.23: 彩帖（背景图 ID＋文字，无图片）上残留的旧拼接图仍是停用的历史资产。
  const post=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250'});
  store.update('test legacy',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1234});
    const p=s.posts.find(p=>p.id===post.id);p.compositeMedia=compId;p.compositeMeta={width:1080,height:1620};
  });
  const after=store.read().posts.find(p=>p.id===post.id);
  assert.equal(isLegacyCompositePost(after),true);
  assert.equal(after.compositeLegacy,true);
  assert.match(after.compositeLegacyNote||'',/历史拼接图已停用/);
  assert.match(legacyCompositeNote(after),/绝不会再用于发布|不再用于发布/);
  // 文件本身还在媒体索引里, 没有被删除
  assert.equal(store.read().media.some(m=>m.id===compId),true);
  // 手动模式 ⑦: 同样的组合不是历史错误
  const m7=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'168094414044546',publishMode:'local_composite',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  store.update('test m7',s=>{const p=s.posts.find(p=>p.id===m7.id);p.compositeMedia=compId;});
  const m7after=store.read().posts.find(p=>p.id===m7.id);
  assert.equal(isLegacyCompositePost(m7after),false);
  assert.equal(m7after.compositeLegacy,undefined);
});

// ---- 5. 排帖快照: 彩色背景模式正文逐字、资产是原图、拼接图永不出现 ----
test('排帖快照⑤: 正文逐字照发, 资产是原始图片, 历史拼接图被忽略并标记',async t=>{
  const {domain,store}=await workspace(t);
  const e=seed(domain);
  const orig=store.read().media;
  const post=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  const compId='c'.repeat(64);
  const origId='a'.repeat(64);
  store.update('test media',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1234});
    s.media.push({id:origId,file:origId+'.png',name:'orig.png',mime:'image/png',size:1234});
    const p=s.posts.find(p=>p.id===post.id);p.compositeMedia=compId;p.mediaId=origId;p.mediaMime='image/png';p.origThumbMedia='t'.repeat(64);p.thumbMedia='u'.repeat(64);
  });
  // V8.1.95: 背景图 ID＋文字＋图片 ＝ Facebook 原生彩底图文（bg_text_image）：正文逐字照发，资产是原始图片，历史拼接图被忽略并标记。
  const job=schedule(domain,e,post.id);
  assert.equal(job.publishMode,'bg_text_image');
  assert.equal(job.colorBg,true);
  assert.equal(job.bgStyleId,'248623902401250');
  assert.equal(job.assetComposite,'');
  assert.equal(job.assetKind,'original');
  assert.equal(job.legacyCompositeIgnored,true);
  assert.equal(job.originalMediaId,origId);
  assert.equal(effectiveJobCaption(job),SERBIAN);
  const snap=jobSnapshot(job);
  assert.equal(snap.publishMode,'bg_text_image');
  assert.equal(snap.assetComposite,'');
});

test('排帖门禁: 彩色背景模式不需要拼接图; 只有模式⑦才要求拼接图',async t=>{
  const {domain}=await workspace(t);
  const e=seed(domain);
  // 3 彩帖（背景图 ID＋文字）: 没有拼接图也能排
  const bgPost=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250'});
  assert.equal(checkPostCompositeForScheduling(bgPost,[]),'');
  assert.equal(checkPostForScheduling(bgPost,[]),'');
  const job=schedule(domain,e,bgPost.id);
  assert.equal(job.assetComposite,'');
  assert.equal(job.caption,SERBIAN);
  // ⑦: 没有拼接图就拦截
  const m7=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'168094414044546',publishMode:'local_composite',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  assert.match(checkPostCompositeForScheduling(m7,[]),/模式 ⑦/);
  assert.match(checkPostForScheduling(m7,[]),/模式 ⑦/);
  assert.throws(()=>schedule(domain,e,m7.id),/模式 ⑦/);
  // ⑦: 有拼接图才能排, 正文默认不重复发
  const compId='d'.repeat(64);
  domain.store.update('test m7 comp',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1});
    const p=s.posts.find(p=>p.id===m7.id);p.compositeMedia=compId;p.compositeMeta={width:1080,height:1080};
  });
  const job7=schedule(domain,e,m7.id);
  assert.equal(job7.publishMode,'local_composite');
  assert.equal(job7.assetComposite,compId);
  assert.equal(job7.assetKind,'composite');
  assert.equal(job7.caption,'');
  assert.equal(effectiveJobCaption(job7),'');
});

test('正文规则: 模式⑦开关开时照发正文; 彩色背景任务永远照发',()=>{
  assert.equal(effectiveJobCaption({publishMode:'bg_text_image',bgId:'248623902401250',caption:SERBIAN,publishCaptionWithComposite:false}),SERBIAN);
  assert.equal(effectiveJobCaption({publishMode:'local_composite',assetComposite:'x'.repeat(64),caption:'',publishCaptionWithComposite:false}),'');
  assert.equal(effectiveJobCaption({publishMode:'local_composite',assetComposite:'x'.repeat(64),caption:SERBIAN,publishCaptionWithComposite:true}),SERBIAN);
  // 旧任务 (无 publishMode, 有合成图又有 bgId) 按彩色背景处理: 正文照发
  assert.equal(effectiveJobCaption({assetComposite:'x'.repeat(64),bgId:'248623902401250',caption:SERBIAN}),SERBIAN);
});

// ---- 6. 发布前检查与拼接生成门禁 ----
test('发布前检查: 彩色背景模式直接通过 (不验拼接图); 模式⑦仍验文件',async t=>{
  const f=await mediaFixture(t);
  const post=f.domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250'});
  const check=f.media.checkCompositeReady({postId:post.id});
  assert.equal(check.ok,true);
  assert.equal(check.code,'OK_BACKGROUND_MODE');
  assert.equal(check.assetKind,'background');
  const diag=f.media.compositeDiagnostics({postId:post.id});
  assert.equal(diag.publishMode,'bg_text');
  assert.equal(diag.bgStyleId,'248623902401250');
  assert.equal(diag.uploadAssetType,'background');
  // 模式 ⑦ 无拼接图时拦截
  const m7=f.domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'168094414044546',publishMode:'local_composite',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  const check7=f.media.checkCompositeReady({postId:m7.id});
  assert.equal(check7.ok,false);
  assert.equal(check7.code,'BG_NO_COMPOSITE');
});

test('拼接生成门禁: 彩色背景帖文拒绝生成/保存拼接图; 模式⑦可以生成',async t=>{
  const f=await mediaFixture(t);
  seedBackground(f.media,solidPng(10,5,[10,20,30]));
  const bgPost=f.domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250'});
  await assert.rejects(f.media.generateComposite({postId:bgPost.id}),/彩色背景模式/);
  await assert.rejects(f.media.saveComposite({postId:bgPost.id,dataURL:dataURL(solidPng(2,2,[1,2,3])),bgId:'248623902401250'}),/彩色背景模式/);
  // 模式 ⑦: 同一条链路可以生成 (桩渲染, 不冒充真 Chromium 渲染)
  const orig=f.media.saveBuffer(solidPng(8,8,[30,30,200]),'orig.png');
  const m7=f.domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'168094414044546',publishMode:'local_composite',drive:'https://drive.google.com/file/d/ABCDEFGHIJ1234567890/view'});
  f.store.update('test orig',s=>{const p=s.posts.find(p=>p.id===m7.id);p.mediaId=orig.id;p.mediaMime='image/png';});
  const saved=await f.media.generateComposite({postId:m7.id});
  assert.equal(saved.width,1080);
  const after=f.store.read().posts.find(p=>p.id===m7.id);
  assert.equal(after.compositeMedia,saved.mediaId);
  assert.equal(after.mediaId,orig.id);
});

// ---- 7. 旧数据迁移: 读库即补模式与历史标记 ----
test('旧库迁移: 无 publishMode 的旧帖文/旧任务读入即补模式, 历史拼接任务打标记',async t=>{
  const {domain,store}=await workspace(t);
  const e=seed(domain);
  const compId='e'.repeat(64);
  const post=domain.saveEntity('posts',{foreign:SERBIAN,zh:'参考',bgId:'248623902401250'});
  store.update('test legacy rows',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1});
    const p=s.posts.find(p=>p.id===post.id);p.compositeMedia=compId;delete p.publishMode;delete p.publishModeSource;
    s.jobs.push({id:'job_legacy',page:e.page.id,post:post.id,target:e.group.id,account:e.account.id,accounts:[e.account.id],time:'2026-12-05T12:00:00.000Z',mode:'review',status:'armed',armedAt:'2026-11-29T00:00:00.000Z',caption:'',assetDrive:'',assetMedia:compId,assetThumbMedia:'',assetMime:'image/png',assetComposite:compId,assetCompositeSha256:compId,bgId:'248623902401250',promo:'',error:'',created:'2026-11-29T00:00:00.000Z'});
  });
  const pAfter=store.read().posts.find(p=>p.id===post.id);
  // 该旧帖文只有 bgId、无原始素材, 所以补为 ④ (有素材才是 ⑤)。
  assert.equal(pAfter.publishMode,'bg_text');
  assert.equal(pAfter.compositeLegacy,true);
  const jAfter=store.read().jobs.find(j=>j.id==='job_legacy');
  assert.equal(jAfter.publishMode,'bg_text');
  assert.equal(jAfter.legacyComposite,true);
  assert.match(jAfter.legacyCompositeNote||'',/历史拼接图/);
  // normalizeLegacyState 同口径
  const legacy=normalizeLegacyState(store.read());
  assert.equal(legacy.posts.find(p=>p.id===post.id).compositeLegacy,true);
  assert.equal(legacy.jobs.find(j=>j.id==='job_legacy').publishMode,'bg_text');
});

test('旧任务快照推导: 有拼接图无 bgId 的旧任务是模式⑦, 有 bgId 的是彩色背景',()=>{
  assert.equal(resolveJobPublishMode({assetComposite:'x'.repeat(64),caption:'',publishCaptionWithComposite:false}),'local_composite');
  assert.equal(resolveJobPublishMode({assetComposite:'x'.repeat(64),bgId:'248623902401250',assetMedia:'x'.repeat(64),caption:SERBIAN}),'bg_text');
  assert.equal(resolveJobPublishMode({bgId:'248623902401250',assetMedia:'a'.repeat(64),caption:SERBIAN}),'bg_text_image');
  assert.equal(resolveJobPublishMode({assetMedia:'a'.repeat(64),assetMime:'video/mp4',caption:''}),'video');
  assert.equal(resolveJobPublishMode({caption:SERBIAN}),'text');
});
