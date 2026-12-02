'use strict';
// V8.1.8 Lane C: 背景图 ID / 合成图 / 发布引用 / 默认不发重复正文。
// 只跑本文件: node --test tests/v818-composite.test.cjs
// 渲染说明: Node 侧没有字体光栅化器, 真实 Chromium Canvas 渲染由
// image-tools.renderComposite (隐藏窗口, 见 /tmp/v818-laneC-notes.md)
// 承担; 本文件用一个确定性的纯 JS PNG 堆叠桩验证编排链路 (解析→
// 取图→保存→快照→门禁), 并用纯函数测版式/换行/墨色, 桩不冒充真渲染。
const test=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {execFileSync}=require('node:child_process');
const {openStore}=require('../src/main/store.cjs');
const {createDomain,effectiveJobCaption,checkPostCompositeForScheduling,postSnapshot,jobSnapshot}=require('../src/main/domain.cjs');
const {MediaService,imageDimensions,decodePng,averageColorFromPng,pickInkForBackground,wrapCompositeText,compositeLayout}=require('../src/main/media.cjs');
const {pickVerificationAsset}=require('../src/main/browser.cjs');

// ---- 测试用最小 PNG 编解码 (filter 0, 8 位 RGBA) ----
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
// 桩测量: CJK/Emoji 按 1.0 字宽, 拉丁/西里尔按 0.55 字宽 (确定性, 不冒充真字体度量)。
const measure=(text,size)=>[...String(text)].reduce((w,ch)=>w+((ch.codePointAt(0)>0x2E7F)?1:0.55)*size,0);

async function workspace(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'muse-v818-'));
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
// 桩渲染器: 按真实版式几何把背景 (上) 与原图 (下) 纵向堆叠 (最近邻缩放
// 到宽 1080), 不画文字 —— 只验证编排链路与几何, 不冒充 Chromium 渲染。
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
async function mediaFixture(t,{render=true}={}){
  const {dir,store,domain}=await workspace(t);
  const e=seed(domain);
  const catalog={label:'test',items:[{id:'168094414044546',name:'测试背景',url:'https://raz1ner.com/images/Background-Color/168094414044546-2x.png'}]};
  const media=new MediaService({store,dataDir:dir,google:{download:async()=>{throw Error('test: no drive download');}},vault:{redact:x=>String(x??'')},imageTools:{thumbnail:async()=>solidPng(1,1,[200,200,200]),...(render?{renderComposite:()=>{throw Error('stub replaced below');}}:{})},catalog});
  if(render)media.imageTools.renderComposite=stubRenderComposite(media);
  return {dir,store,domain,media,...e};
}
function seedBackground(media,bgPng){
  const saved=media.saveBuffer(bgPng,'bg.png');
  media.store.update('test bg',s=>{s.backgrounds.push({id:'168094414044546',name:'测试背景',url:'https://raz1ner.com/images/Background-Color/168094414044546-2x.png',mediaId:saved.id,source:'test'});});
  return saved;
}

test('bgId 精确匹配: 目录里有→对应背景, 没有→明确报错, 绝不随机选',async t=>{
  const f=await mediaFixture(t);
  assert.equal(f.media.backgroundLookup('168094414044546').source,'catalog');
  assert.throws(()=>f.media.backgroundLookup('999999999999999'),/未找到此 ID 对应的背景样式/);
  assert.throws(()=>f.media.backgroundLookup('abc'),/未找到此 ID 对应的背景样式/);
  assert.throws(()=>f.media.backgroundLookup('1234'),/未找到此 ID 对应的背景样式/);
  await assert.rejects(f.media.resolveBackground('abc'),/背景图 ID 应为数字/);
  const bg=seedBackground(f.media,solidPng(10,5,[10,20,30]));
  assert.equal(f.media.backgroundLookup('168094414044546').mediaId,bg.id);
  assert.equal((await f.media.resolveBackground('168094414044546')).mediaId,bg.id);
  await assert.rejects(f.media.resolveBackground('999999999999999'),/未找到此 ID 对应的背景样式/);
});

test('文案渲染版式: 拉丁/西里尔/中文/Emoji 混排不溢出、自动换行居中量级、字号自动缩小',()=>{
  const text='Амин 🙏 Свети Николај, моли Бога за нас! 祈祷 Amin';
  const layout=compositeLayout({bgWidth:1080,bgHeight:1080,bottomWidth:1080,bottomHeight:720,text,measureText:measure});
  assert.equal(layout.width,1080);
  assert.equal(layout.topHeight,1080);
  assert.equal(layout.bottomHeight,720);
  assert.equal(layout.height,1800);
  assert.equal(layout.overflow,false);
  for(const line of layout.lines)assert.ok(measure(line,layout.fontSize)<=layout.maxTextWidth,'行超出背景宽度: '+line);
  assert.ok(layout.lines.length>=2,'混排长文案应自动换行');
  const long='Амин '.repeat(60)+'祈祷'.repeat(60);
  const small=compositeLayout({bgWidth:1080,bgHeight:120,bottomWidth:0,bottomHeight:0,text:long,measureText:measure});
  assert.equal(small.overflow,true);
  assert.match(small.reason,/缩短文案/);
  const lines=wrapCompositeText((s)=>measure(s,40),'Hello world 你好世界',100);
  assert.ok(lines.length>=2);
  for(const line of lines)assert.ok(measure(line,40)<=100);
});

test('墨色按背景亮度选: 亮底深字、暗底白字',()=>{
  assert.equal(pickInkForBackground({r:255,g:255,b:255}).ink,'#1d1d1f');
  assert.equal(pickInkForBackground({r:0,g:0,b:0}).ink,'#ffffff');
  assert.equal(pickInkForBackground({r:200,g:210,b:220}).ink,'#1d1d1f');
  assert.equal(pickInkForBackground({r:20,g:30,b:40}).ink,'#ffffff');
  assert.deepEqual(averageColorFromPng(solidPng(4,4,[12,34,56])),{r:12,g:34,b:56});
});

test('图片尺寸读取: PNG/JPEG/GIF/WebP, 坏数据明确报错',()=>{
  assert.deepEqual(imageDimensions(solidPng(12,7,[1,2,3])),{mime:'image/png',width:12,height:7});
  const jpeg=Buffer.from([0xFF,0xD8,0xFF,0xC0,0x00,0x11,0x08,0x00,0x64,0x00,0xC8,0x03,0x01,0x22,0x00,0x02,0x11,0x01,0x03,0x11,0x01,0xFF,0xD9]);
  assert.deepEqual(imageDimensions(jpeg),{mime:'image/jpeg',width:200,height:100});
  const gif=Buffer.from('GIF89a', 'ascii');
  const gifBuf=Buffer.concat([gif,Buffer.from([0x0A,0x00,0x05,0x00,0x00,0x00,0x00])]);
  assert.deepEqual(imageDimensions(gifBuf),{mime:'image/gif',width:10,height:5});
  const webp=Buffer.alloc(30);webp.write('RIFF',0);webp.writeUInt32LE(22,4);webp.write('WEBP',8);webp.write('VP8X',12);webp.writeUIntLE(99,24,3);webp.writeUIntLE(49,27,3);
  assert.deepEqual(imageDimensions(webp),{mime:'image/webp',width:100,height:50});
  assert.throws(()=>imageDimensions(Buffer.from('garbage-data-here!')),/无法读取图片尺寸/);
  const rt=decodePng(solidPng(3,2,[9,8,7]));
  assert.equal(rt.width,3);assert.equal(rt.height,2);
  assert.equal(rt.data[0],9);assert.equal(rt.data[1],8);assert.equal(rt.data[2],7);assert.equal(rt.data[3],255);
});

test('纵向合成: 上下同宽 1080、原图像素不变、无拉伸裁剪',async t=>{
  const f=await mediaFixture(t);
  const bg=seedBackground(f.media,solidPng(540,270,[200,30,30]));
  const orig=f.media.saveBuffer(solidPng(800,400,[30,30,200]),'orig.png');
  const post=f.domain.saveEntity('posts',{foreign:'Амин 🙏 Свети Николај',zh:'参考',bgId:'168094414044546',publishMode:'local_composite'});
  f.store.update('test orig',s=>{const p=s.posts.find(p=>p.id===post.id);p.mediaId=orig.id;p.mediaMime='image/png';});
  const before=fs.readFileSync(f.media.pathFor(orig.id));
  const result=await f.media.generateComposite({postId:post.id});
  assert.equal(result.width,1080);
  assert.equal(result.topHeight,540); // 540x270 背景按比例: 1080x540
  assert.equal(result.bottomHeight,540); // 800x400 原图按比例: 1080x540, 不裁剪不拉伸
  assert.equal(result.height,1080);
  assert.equal(result.sha256,result.mediaId);
  const saved=f.store.read().posts.find(p=>p.id===post.id);
  assert.equal(saved.compositeMedia,result.mediaId);
  assert.notEqual(saved.compositeMedia,orig.id);
  assert.equal(saved.mediaId,orig.id); // 原始素材保留
  assert.deepEqual(fs.readFileSync(f.media.pathFor(orig.id)),before); // 原图文件未被改动
  const img=decodePng(fs.readFileSync(f.media.pathFor(result.mediaId)));
  assert.equal(img.width,1080);assert.equal(img.height,1080);
  assert.deepEqual([img.data[0],img.data[1],img.data[2]],[200,30,30]); // 上半是背景色
  const bottomPx=((540+10)*1080+10)*4;
  assert.deepEqual([img.data[bottomPx],img.data[bottomPx+1],img.data[bottomPx+2]],[30,30,200]); // 下半是原图色
  assert.equal(saved.compositeMeta.width,1080);
  assert.equal(saved.compositeMeta.sha256,result.mediaId);
  assert.equal(saved.compositeMeta.bgId,'168094414044546');
  assert.equal(result.diagnostics.bgMatched.id,'168094414044546');
  assert.equal(result.diagnostics.originalSize.width,800);
  assert.equal(result.diagnostics.compositeSize.width,1080);
});

test('渲染器未集成时自动生成明确报错、不伪造图片、不静默发原图',async t=>{
  const f=await mediaFixture(t,{render:false});
  seedBackground(f.media,solidPng(10,5,[10,20,30]));
  const post=f.domain.saveEntity('posts',{foreign:'Амин',bgId:'168094414044546',publishMode:'local_composite'});
  await assert.rejects(f.media.generateComposite({postId:post.id}),/渲染器未就绪/);
  assert.equal(f.store.read().posts.find(p=>p.id===post.id).compositeMedia,undefined);
});

test('保存合成图与原始素材分开存、恢复原图还原缩略图',async t=>{
  const f=await mediaFixture(t);
  const orig=f.media.saveBuffer(solidPng(8,8,[30,30,200]),'orig.png');
  const post=f.domain.saveEntity('posts',{foreign:'Амин 🙏',zh:'参考',publishMode:'local_composite'});
  f.store.update('test orig',s=>{const p=s.posts.find(p=>p.id===post.id);p.mediaId=orig.id;p.mediaMime='image/png';p.thumbMedia='t'.repeat(64);});
  const compPng=solidPng(6,6,[200,30,30]);
  const saved=await f.media.saveComposite({postId:post.id,dataURL:dataURL(compPng),bgId:'168094414044546',caption:'Амин 🙏'});
  const after=f.store.read().posts.find(p=>p.id===post.id);
  assert.equal(after.compositeMedia,saved.mediaId);
  assert.equal(after.mediaId,orig.id);
  assert.equal(after.origThumbMedia,'t'.repeat(64)); // 原缩略图被保留
  assert.equal(after.thumbMedia,saved.thumbMedia);
  assert.equal(after.mediaMime,'image/png');
  const cleared=await f.media.clearComposite(post.id);
  assert.equal(cleared.cleared,true);
  const restored=f.store.read().posts.find(p=>p.id===post.id);
  assert.equal(restored.compositeMedia,undefined);
  assert.equal(restored.thumbMedia,'t'.repeat(64)); // 缩略图还原
  assert.equal(restored.mediaId,orig.id);
});

test('彩色背景排帖不引合成图; 模式 ⑦ 排帖引用合成图: 快照含校验和尺寸、默认正文为空',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  // V8.1.10 新模型: ④⑤ 有 bgId 无合成图, 直接排, 正文逐字照发,
  // 资产是原图 (无原图则为空), 拼接图字段为空, 历史标记为 false。
  const post=domain.saveEntity('posts',{foreign:'Амин Свети Николај',zh:'参考',bgId:'168094414044546'});
  const jobBg=schedule(domain,e,post.id);
  assert.equal(jobBg.publishMode,'bg_text');
  assert.equal(jobBg.assetComposite,'');
  assert.equal(jobBg.assetMedia,'');
  assert.equal(jobBg.caption,'Амин Свети Николај');
  assert.equal(jobBg.publishCaptionWithComposite,true);
  assert.equal(jobBg.bgId,'168094414044546');
  assert.equal(jobBg.legacyCompositeIgnored,false);
  // ⑦: 模拟已生成的合成图 (媒体索引里有记录, 尺寸快照在 compositeMeta)
  const post7=domain.saveEntity('posts',{foreign:'Амин Свети Николај',zh:'参考',publishMode:'local_composite'});
  const compId='c'.repeat(64);
  const store=domain.store;
  store.update('test composite',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1234});
    const p=s.posts.find(p=>p.id===post7.id);p.compositeMedia=compId;p.compositeMeta={width:1080,height:1620,size:1234,sha256:compId,bgId:'168094414044546',renderedAt:'2026-11-29T00:00:00.000Z'};
  });
  const job=schedule(domain,e,post7.id);
  assert.equal(job.publishMode,'local_composite');
  assert.equal(job.assetComposite,compId);
  assert.equal(job.assetMedia,compId); // 模式 ⑦ 的资产就是拼接图
  assert.equal(job.assetCompositeSha256,compId);
  assert.equal(job.assetCompositeWidth,1080);
  assert.equal(job.assetCompositeHeight,1620);
  assert.equal(job.assetKind,'composite');
  assert.equal(job.caption,''); // 默认不发重复正文
  assert.equal(job.publishCaptionWithComposite,false);
  assert.equal(job.bgId,'');
  const snap=jobSnapshot(job);
  assert.equal(snap.mediaId,compId);
  assert.equal(snap.assetCompositeSha256,compId);
  assert.equal(snap.publishCaptionWithComposite,false);
  const postSnap=postSnapshot(store.read().posts.find(p=>p.id===post7.id));
  assert.equal(postSnap.compositeMedia,compId);
  assert.equal(postSnap.compositeMeta.width,1080);
});

test('开关只对模式 ⑦ 生效; 彩色背景正文永远照发; 老任务 (无开关) 保持原样',async t=>{
  const {domain}=await workspace(t);const e=seed(domain);
  const post=domain.saveEntity('posts',{foreign:'Амин',zh:'参考',publishMode:'local_composite',publishCaptionWithComposite:true});
  assert.equal(post.publishCaptionWithComposite,true);
  const compId='d'.repeat(64);
  domain.store.update('test composite',s=>{
    s.media.push({id:compId,file:compId+'.png',name:'composite.png',mime:'image/png',size:1});
    const p=s.posts.find(p=>p.id===post.id);p.compositeMedia=compId;p.compositeMeta={width:1080,height:1080};
  });
  const job=schedule(domain,e,post.id);
  assert.equal(job.caption,'Амин');
  assert.equal(job.publishCaptionWithComposite,true);
  assert.equal(effectiveJobCaption(job),'Амин');
  // 彩色背景帖文: 开关与否, 正文永远照发
  const bgPost=domain.saveEntity('posts',{foreign:'Амин',zh:'参考',bgId:'168094414044546'});
  const bgJob=schedule(domain,e,bgPost.id);
  assert.equal(bgJob.caption,'Амин');
  assert.equal(effectiveJobCaption(bgJob),'Амин');
  // 老任务: 有合成图但没写过开关 → 按原 job.caption, 不自动改
  assert.equal(effectiveJobCaption({assetComposite:'x'.repeat(64),caption:'旧文案'}),'旧文案');
  // 新任务: 模式 ⑦ 开关明确关 → 正文为空
  assert.equal(effectiveJobCaption({publishMode:'local_composite',assetComposite:'x'.repeat(64),caption:'',publishCaptionWithComposite:false}),'');
  assert.equal(effectiveJobCaption({assetComposite:'',caption:'普通文案',publishCaptionWithComposite:false}),'普通文案');
  // 门禁只对模式 ⑦ 生效: 彩色背景帖文无合成图也不拦截
  assert.equal(checkPostCompositeForScheduling({bgId:'168094414044546',compositeMedia:''},[]),'');
  assert.equal(checkPostCompositeForScheduling({bgId:'',compositeMedia:''},[]),'');
  assert.match(checkPostCompositeForScheduling({publishMode:'local_composite',publishModeSource:'manual',compositeMedia:compId},[]),/缓存缺失/);
  assert.equal(checkPostCompositeForScheduling({publishMode:'local_composite',publishModeSource:'manual',compositeMedia:compId},[compId]),'');
  assert.match(checkPostCompositeForScheduling({publishMode:'local_composite',publishModeSource:'manual',compositeMedia:''},[compId]),/需要先生成拼接图/);
});

test('彩色背景无合成图直接放行; 模式 ⑦ 合成图丢失/损坏时拦截, 不回退原图',async t=>{
  const f=await mediaFixture(t);
  seedBackground(f.media,solidPng(10,5,[10,20,30]));
  const orig=f.media.saveBuffer(solidPng(8,8,[30,30,200]),'orig.png');
  // ④⑤: 有 bgId 无合成图是正常情况, 直接放行, 不拦截
  // V8.1.23: 背景图 ID＋文字（无图片）＝ 3 彩帖，无需合成图。
  const post=f.domain.saveEntity('posts',{foreign:'Амин',bgId:'168094414044546'});
  let check=f.media.checkCompositeReady({postId:post.id});
  assert.equal(check.ok,true);assert.equal(check.code,'OK_BACKGROUND_MODE');
  // ⑦: 拼接图未生成时拦截; 生成后丢失/损坏时拦截, 不回退原图
  const post7=f.domain.saveEntity('posts',{foreign:'Амин',bgId:'168094414044546',publishMode:'local_composite'});
  f.store.update('test orig7',s=>{const p=s.posts.find(p=>p.id===post7.id);p.mediaId=orig.id;p.mediaMime='image/png';});
  check=f.media.checkCompositeReady({postId:post7.id});
  assert.equal(check.ok,false);assert.equal(check.code,'BG_NO_COMPOSITE');assert.match(check.reason,/还没生成拼接图/);
  await f.media.generateComposite({postId:post7.id});
  check=f.media.checkCompositeReady({postId:post7.id});
  assert.equal(check.ok,true);assert.equal(check.assetKind,'composite');
  assert.equal(check.compositeSize.sha256,check.assetMediaId);
  const compId=f.store.read().posts.find(p=>p.id===post7.id).compositeMedia;
  const jobCheck=f.media.checkCompositeReady({job:{id:'job_x',post:post7.id,assetComposite:compId}});
  assert.equal(jobCheck.ok,true);
  assert.equal(f.media.checkCompositeReady({job:{id:'job_x',post:post7.id,assetComposite:'f'.repeat(64)}}).code,'COMPOSITE_FILE_MISSING');
  fs.unlinkSync(f.media.pathFor(compId));
  assert.equal(f.media.checkCompositeReady({postId:post7.id}).code,'COMPOSITE_FILE_MISSING');
  // 损坏文件: 重新生成后写坏字节 → 无法解码
  await f.media.generateComposite({postId:post7.id});
  const compId2=f.store.read().posts.find(p=>p.id===post7.id).compositeMedia;
  fs.writeFileSync(f.media.pathFor(compId2),Buffer.from('not-an-image-at-all'));
  assert.equal(f.media.checkCompositeReady({postId:post7.id}).code,'COMPOSITE_UNDECODABLE');
  const diag=f.media.compositeDiagnostics({postId:post7.id});
  assert.equal(diag.bgId,'168094414044546');
  assert.equal(diag.bgMatched.id,'168094414044546');
  assert.equal(diag.uploadAssetType,'composite');
  assert.equal(diag.check.ok,false);
});

test('图片匹配取图: 有合成图用合成图, 否则用原图, 都没有则无图可核',()=>{
  assert.deepEqual(pickVerificationAsset({assetComposite:'c'.repeat(64),assetMedia:'a'.repeat(64)}),{mediaId:'c'.repeat(64),kind:'composite'});
  assert.deepEqual(pickVerificationAsset({assetComposite:'',assetMedia:'a'.repeat(64)}),{mediaId:'a'.repeat(64),kind:'original'});
  assert.deepEqual(pickVerificationAsset({assetComposite:'',assetMedia:''}),{mediaId:'',kind:'none'});
  assert.deepEqual(pickVerificationAsset(null),{mediaId:'',kind:'none'});
});

test('本地字体覆盖: 拉丁/西里尔/中文/Emoji 字体在本机存在 (缺失则如实失败)',t=>{
  let out;
  try{out=execFileSync('fc-list',[':lang=zh','family'],{encoding:'utf8',timeout:15000});}
  catch{ t.skip('本机没有 fc-list，无法验证字体覆盖（渲染测试仍用桩，不伪造通过）'); return; }
  const emoji=execFileSync('fc-list',{encoding:'utf8',timeout:15000});
  assert.ok(out.trim().length>0,'缺少中文字体：中文文案画不出来');
  assert.match(emoji,/Emoji/i,'缺少 Emoji 字体：表情符号画不出来');
  const cyr=execFileSync('fc-list',[':lang=sr','family'],{encoding:'utf8',timeout:15000});
  assert.ok(cyr.trim().length>0,'缺少西里尔字母字体');
});
