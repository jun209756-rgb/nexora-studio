'use strict';
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');const zlib=require('node:zlib');
const {fetchSafe,jsonRequest,IMAGES,GOOGLE}=require('./network.cjs');const {driveId}=require('./google.cjs');
const {resolvePublishMode,isBackgroundMode,normalizeBackgroundRow,isLegacyCompositePost,driveIds,splitDriveEntries}=require('./domain.cjs');
const now=()=>new Date().toISOString();
// ---- V8.1.10 本地拼接图 (仅模式 ⑦) 纯函数: 可单测, 不依赖 Electron ----
// V8.1.8 的错误已被纠正: 彩色背景模式 (④⑤) 绝不用本地拼接图。
// 彩色背景 = 正文 message.text + 背景样式 ID (text_format_preset_id)
// + 原始图片附件, 三部分独立发给 Facebook, 由 Facebook 渲染;
// 本文件里的 Canvas/版式/渲染逻辑只服务模式 ⑦ 本地图片拼接
// (用户明确选 ⑦ 才生成), 绝不能作为彩色背景模式的实现, 也绝不能
// 自动用之前已生成的错误拼接图替代原始素材 (见 generateComposite、
// saveComposite 与 _syncPost 里的模式门禁)。
// bgId 是 Facebook 彩色背景预设 ID (text_format_preset_id, 见插件参考
// inject.js: groupPost/timelinePost 里 text_format_preset_id 字段):
// 插件里没有任何图片拼接, 背景预览图只来自 raz1ner 网站, 且预览图
// 中央自带 "Raz1ner" 水印 (素材自带, 不是正文; 实测样式
// 248623902401250 的预览图 720×500 中央确有该字样)。
const BG_ID_RE=/^\d{5,30}$/;
const PNG_MAX_DIMENSION=16384,PNG_MAX_PIXELS=40e6;
function isGoogleDriveUrl(raw){
  try{
    const u=new URL(String(raw||'').trim());
    if(u.protocol!=='https:'||u.username||u.password||(u.port&&u.port!=='443'))return false;
    return u.hostname==='drive.google.com'||u.hostname==='docs.google.com'||u.hostname==='drive.usercontent.google.com';
  }catch{return false;}
}
const COMPOSITE_WIDTH=1080,COMPOSITE_MAX_FONT=72,COMPOSITE_MIN_FONT=20;
const FONT_STACKS={
  sans:'-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  serif:'Georgia, "Times New Roman", "Noto Serif CJK SC", "Microsoft YaHei", serif',
  yahei:'"Microsoft YaHei", "Noto Sans CJK SC", sans-serif'};
function fontStack(key){return FONT_STACKS[key]||FONT_STACKS.sans;}
function sha256Hex(bytes){return crypto.createHash('sha256').update(bytes).digest('hex');}
function imageDimensions(bytes){
  if(!Buffer.isBuffer(bytes))bytes=Buffer.from(bytes||[]);
  if(bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return {mime:'image/png',width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20)};
  if(bytes.length>=10&&bytes.subarray(0,6).toString().startsWith('GIF8'))return {mime:'image/gif',width:bytes.readUInt16LE(6),height:bytes.readUInt16LE(8)};
  if(bytes.length>=30&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'){
    if(bytes.subarray(12,16).toString()==='VP8X')return {mime:'image/webp',width:(bytes.readUIntLE(24,3))+1,height:(bytes.readUIntLE(27,3))+1};
    if(bytes.subarray(12,16).toString()==='VP8L'){const v=bytes.readUInt32LE(21);return {mime:'image/webp',width:(v&0x3fff)+1,height:((v>>14)&0x3fff)+1};}
    if(bytes.subarray(12,16).toString()==='VP8 ')return {mime:'image/webp',width:bytes.readUInt16LE(26)&0x3fff,height:bytes.readUInt16LE(28)&0x3fff};
    throw Error('无法读取 WebP 图片尺寸');
  }
  if(bytes.length>=4&&bytes[0]===255&&bytes[1]===216){
    let i=2;while(i+9<bytes.length){if(bytes[i]!==255){i++;continue;}const marker=bytes[i+1];if(marker===0xd8||marker===0x01||(marker>=0xd0&&marker<=0xd7)){i+=2;continue;}if(marker===0xd9)break;const len=bytes.readUInt16BE(i+2);if(len<2)throw Error('无法读取 JPEG 图片尺寸');if(marker===0xc0||marker===0xc2)return {mime:'image/jpeg',width:bytes.readUInt16BE(i+7),height:bytes.readUInt16BE(i+5)};i+=2+len;}
    throw Error('无法读取 JPEG 图片尺寸');
  }
  throw Error('无法读取图片尺寸：不是受支持的 PNG / JPEG / GIF / WebP');
}
// 最小 PNG 解码器 (8 位, 非隔行): 供背景平均色采样与测试校验,
// 不依赖 Electron。隔行 / 16 位 PNG 明确报错, 不静默错解。
function decodePng(bytes){
  if(!Buffer.isBuffer(bytes))bytes=Buffer.from(bytes||[]);
  if(bytes.length<8||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw Error('不是 PNG 图片');
  let off=8,width=0,height=0,bitDepth=0,colorType=0,interlace=0;const idat=[],palette=[];
  while(off+8<=bytes.length){
    const len=bytes.readUInt32BE(off);
    if(off+12+len>bytes.length)throw Error('PNG 数据块长度越界');
    const type=bytes.subarray(off+4,off+8).toString('ascii'),data=bytes.subarray(off+8,off+8+len);
    if(type==='IHDR'){
      if(data.length<13)throw Error('PNG IHDR 数据不完整');
      width=data.readUInt32BE(0);height=data.readUInt32BE(4);bitDepth=data[8];colorType=data[9];interlace=data[12];
    }
    else if(type==='PLTE'){for(let i=0;i+2<data.length;i+=3)palette.push([data[i],data[i+1],data[i+2]]);}
    else if(type==='IDAT')idat.push(data);
    else if(type==='IEND')break;
    off+=12+len;
  }
  if(!width||!height)throw Error('PNG 缺少 IHDR');
  if(width>PNG_MAX_DIMENSION||height>PNG_MAX_DIMENSION||width*height>PNG_MAX_PIXELS)throw Error('PNG 尺寸超过安全上限');
  if(bitDepth!==8)throw Error('只支持 8 位 PNG（当前 '+bitDepth+' 位）');
  if(interlace!==0)throw Error('不支持隔行 PNG，请先转存为非隔行 PNG');
  if(![0,2,3,4,6].includes(colorType))throw Error('不支持的 PNG 颜色类型 '+colorType);
  const channels={0:1,2:3,3:1,4:2,6:4}[colorType];
  const stride=width*channels,expectedRaw=height*(stride+1);
  const raw=zlib.inflateSync(Buffer.concat(idat),{maxOutputLength:expectedRaw});
  if(raw.length<expectedRaw)throw Error('PNG 像素数据不完整');
  const out=Buffer.alloc(width*height*4);
  let prev=Buffer.alloc(stride);
  for(let y=0;y<height;y++){
    const filter=raw[y*(stride+1)],line=Buffer.from(raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)));
    for(let i=0;i<stride;i++){const a=i>=channels?line[i-channels]:0,b=prev[i],c=i>=channels?prev[i-channels]:0;
      if(filter===1)line[i]=(line[i]+a)&255;else if(filter===2)line[i]=(line[i]+b)&255;else if(filter===3)line[i]=(line[i]+((a+b)>>1))&255;else if(filter===4){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);line[i]=(line[i]+(pa<=pb&&pa<=pc?a:pb<=pc?b:c))&255;}else if(filter!==0)throw Error('不支持的 PNG 行滤镜 '+filter);}
    for(let x=0;x<width;x++){const s=x*channels,d=(y*width+x)*4;
      if(colorType===6){out[d]=line[s];out[d+1]=line[s+1];out[d+2]=line[s+2];out[d+3]=line[s+3];}
      else if(colorType===2){out[d]=line[s];out[d+1]=line[s+1];out[d+2]=line[s+2];out[d+3]=255;}
      else if(colorType===0){out[d]=out[d+1]=out[d+2]=line[s];out[d+3]=255;}
      else if(colorType===4){out[d]=out[d+1]=out[d+2]=line[s];out[d+3]=line[s+1];}
      else{const px=palette[line[s]]||[0,0,0];out[d]=px[0];out[d+1]=px[1];out[d+2]=px[2];out[d+3]=255;}}
    prev=line;
  }
  return {width,height,data:out};
}
function averageColorFromPng(bytes){
  const img=decodePng(bytes);let r=0,g=0,b=0,n=0;const step=Math.max(1,Math.floor(Math.sqrt(img.width*img.height/4096)));
  for(let y=0;y<img.height;y+=step)for(let x=0;x<img.width;x+=step){const i=(y*img.width+x)*4;if(img.data[i+3]<128)continue;r+=img.data[i];g+=img.data[i+1];b+=img.data[i+2];n++;}
  if(!n)return null;return {r:Math.round(r/n),g:Math.round(g/n),b:Math.round(b/n)};
}
// 按背景平均亮度选墨色: 亮底深字, 暗底白字。显式指定墨色时调用方优先。
function pickInkForBackground({r=255,g=255,b=255}={}){
  const luminance=0.2126*r+0.7152*g+0.0722*b;
  return {ink:luminance>=128?'#1d1d1f':'#ffffff',luminance:Math.round(luminance)};
}
// 按字符换行 (中日韩按字、拉丁按字, 与编辑器 Canvas 行为一致);
// measureText(text,size) 由调用方注入 (渲染器用 ctx.measureText)。
function wrapCompositeText(measureText,text,maxWidth){
  const lines=[];
  for(const paragraph of String(text??'').split('\n')){
    let line='';
    for(const ch of paragraph){
      if(line&&measureText(line+ch,0)>maxWidth){lines.push(line);line=ch;}else line+=ch;
    }
    lines.push(line);
  }
  return lines;
}
// 纵向合成版式 (纯函数): 上下同宽, 下图保持原始宽高比, 不裁剪不拉伸;
// 字号从上限自动缩小到下限, 仍放不下就 overflow=true 并给原因, 不溢出。
function compositeLayout({bgWidth,bgHeight,bottomWidth,bottomHeight:bottomH,text,measureText,options={}}={}){
  if(!bgWidth||!bgHeight)throw Error('背景图片尺寸无效');
  if(typeof measureText!=='function')throw Error('缺少文字宽度测量函数');
  const width=options.width||COMPOSITE_WIDTH;
  const padX=options.paddingX??72,padTop=options.paddingTop??50,padBottom=options.paddingBottom??50;
  const lineHeightFactor=options.lineHeight??1.45;
  const maxFont=options.maxFontSize??COMPOSITE_MAX_FONT,minFont=options.minFontSize??COMPOSITE_MIN_FONT;
  const topHeight=options.bgHeight?Math.round(Number(options.bgHeight)):Math.round(width*bgHeight/bgWidth);
  const bottomHeight=bottomWidth&&bottomH?Math.round(width*bottomH/bottomWidth):0;
  const maxTextWidth=width-padX*2,usable=topHeight-padTop-padBottom;
  let size=maxFont,lines=wrapCompositeText((t)=>measureText(t,size),String(text??''),maxTextWidth);
  while(size>minFont&&lines.length*size*lineHeightFactor>usable){size-=2;lines=wrapCompositeText((t)=>measureText(t,size),String(text??''),maxTextWidth);}
  const blockHeight=lines.length*size*lineHeightFactor;
  const overflow=blockHeight>usable;
  return {width,topHeight,bottomHeight,height:topHeight+bottomHeight,fontSize:size,lines,lineHeight:size*lineHeightFactor,overflow,reason:overflow?('引导语过长：最小字号 '+minFont+'px 下仍需 '+Math.ceil(blockHeight)+'px，背景区可用 '+usable+'px，请缩短文案或调小字号'):'' ,maxTextWidth,usableHeight:usable};
}
function sniff(bytes){
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return {mime:'image/png',ext:'png'};
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return {mime:'image/jpeg',ext:'jpg'};
  if(bytes.subarray(0,6).toString().startsWith('GIF8'))return {mime:'image/gif',ext:'gif'};
  if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return {mime:'image/webp',ext:'webp'};
  if(bytes.subarray(4,8).toString()==='ftyp')return {mime:'video/mp4',ext:'mp4'};
  if(bytes.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])))return {mime:'video/webm',ext:'webm'};
  throw Error('文件不是受支持的图片或视频；请检查 Google 权限及文件格式。');
}
// A public page (and many public profiles) expose their picture by ID alone.
// Try that first, with no token at all; only fall back to a saved token when
// the public read fails, so a token is never a precondition for avatars.
async function graphPicture(id, version, token) {
  const headers = token ? {Authorization: 'Bearer ' + token} : {};
  try {
    const data = await jsonRequest('https://graph.facebook.com/' + version + '/' + id + '/picture?redirect=false&width=200&height=200', {hosts: ['graph.facebook.com'], headers});
    if (data?.data?.url) return data.data;
  } catch {}
  // 仅对 AppID|AppSecret 形式的 App Token 兼容查询串回退；标准 OAuth Token 只走 Bearer 请求头。
  if (token && String(token).includes('|')) {
    try {
      const data = await jsonRequest('https://graph.facebook.com/' + id + '/picture?width=200&height=200&redirect=false&access_token=' + encodeURIComponent(token), {hosts: ['graph.facebook.com']});
      if (data?.data?.url) return data.data;
    } catch {}
  }
  return null;
}
// Tokens tried after the no-token public read, in order.
// 恢复 App Token 支持（与用户 Google 表格公式 =IMAGE("https://graph.facebook.com/ID/picture?type=large&access_token=...") 一致）：
// 公开读取失败后依次尝试 App Token、User Token、专页头像 Token。
function avatarTokens(kind, id, keys) {
  if (kind === 'pages') return [keys.meta?.[id], keys.pagePicture, keys.appToken].filter(Boolean);
  if (kind === 'accounts') return [keys.appToken, keys.userToken, keys.pagePicture].filter(Boolean);
  return [];
}
// ---- V8.1.10 背景样式纯函数 (可单测, 不依赖 Electron) ----
// 公开目录条目富化: 保留原字段 (id/name/url/category), 补预览链接、
// 建议墨色 (目录不提供, 只能是 'auto' + 按背景亮度现算, 不编造)、
// 有效性 (null=未验证)、最近验证时间 (目录映射核对时间)、水印标注。
function enrichCatalogBackground(item){
  const x=item||{};
  return {...x,id:String(x.id??''),name:x.name||String(x.id??''),category:x.category||'',url:x.url||'',previewUrl:x.url||'',suggestedInk:'auto',isValid:null,lastVerifiedAt:x.mappingVerifiedAt||'',source:'catalog',sourceLabel:x.sourceLabel||'备用公开目录 · Raz1ner',watermark:true,watermarkNote:'预览图含 Raz1ner 水印（素材自带，仅供软件内展示；发布时 Facebook 按样式 ID 渲染，不带水印，也不上传该图）。',mediaId:''};
}
// 精确匹配背景样式 (纯函数): id 先转字符串再比对, 已保存的优先于
// 公开目录; 找不到返回 null, 绝不返回其他样式。返回体里 id (样式 ID)
// 与 mediaId (本地缓存预览图文件 ID) 分开, 绝不混用。
function matchBackgroundById(id,savedRows=[],catalogItems=[]){
  if(!BG_ID_RE.test(String(id??'').trim()))return null;
  const key=String(id).trim();
  const saved=(savedRows||[]).find(b=>String(b?.id??'')===key);
  if(saved){
    let row;
    try{row=normalizeBackgroundRow(saved);}catch{row={...saved,id:key,name:saved.name||key,category:saved.category||'',previewUrl:saved.previewUrl||saved.url||'',url:saved.url||'',mediaId:saved.mediaId||'',suggestedInk:'auto',isValid:null,lastVerifiedAt:'',watermark:null};}
    return {found:true,source:'saved',id:key,name:row.name||key,category:row.category||'',url:row.previewUrl||row.url||'',previewUrl:row.previewUrl||row.url||'',mediaId:row.mediaId||'',suggestedInk:row.suggestedInk||'auto',isValid:row.isValid??null,lastVerifiedAt:row.lastVerifiedAt||'',watermark:row.watermark??null};
  }
  const item=(catalogItems||[]).find(x=>String(x?.id??'')===key);
  if(item?.url)return {found:true,...enrichCatalogBackground(item)};
  return null;
}
// Google 表格 / CSV 导入背景行归一化 (纯函数, 供导入方调用):
// 列: 背景样式 ID | 背景名称 | 预览图链接 | 背景分类 | 建议文字颜色。
// ID 非数字字符串直接抛错 (带行号上下文由调用方拼); 预览图只供展示。
function normalizeBackgroundImportRow(row){
  const r=row||{};
  const id=String(r.id??r.backgroundId??r.bgId??'').trim();
  if(!BG_ID_RE.test(id))throw new Error('背景样式 ID 应为 5–30 位数字字符串，当前值：'+id.slice(0,40));
  const ink=String(r.suggestedInk??r.ink??'auto').trim();
  return normalizeBackgroundRow({id,name:String(r.name??'').trim()||id,url:String(r.previewUrl??r.url??'').trim(),previewUrl:String(r.previewUrl??r.url??'').trim(),category:String(r.category??'').trim().slice(0,40),suggestedInk:['auto','#ffffff','#1d1d1f'].includes(ink)?ink:'auto',source:'import',watermark:r.watermark===undefined?null:r.watermark===true});
}
class MediaService{
  constructor({store,dataDir,google,vault,imageTools,emit=()=>{},catalog}){Object.assign(this,{store,dataDir,google,vault,imageTools,emit,catalog});this.directory=path.join(dataDir,'media');fs.mkdirSync(this.directory,{recursive:true});this.inflight=new Map();this.tasks=[];this._pageNames=new Map();}
  // The Facebook display name of a Page (e.g. "Демо Страница Тест"),
  // which is what the identity menu shows — the name stored in the app is
  // the user's own label and often differs. Public pages answer without a
  // token; a saved user token covers the rest. Cached per app run.
  async pageDisplayName(id) {
    if (!/^\d{1,30}$/.test(String(id || ''))) return '';
    if (this._pageNames.has(id)) return this._pageNames.get(id);
    const version = /^v\d+\.\d+$/.test(this.store.read().settings.graphVersion) ? this.store.read().settings.graphVersion : 'v27.0';
    const keys = this.vault.getKeys();
    let name = '';
    for (const token of ['', keys.userToken, keys.pagePicture].filter((v, i, a) => a.indexOf(v) === i)) {
      try {
        const data = await jsonRequest('https://graph.facebook.com/' + version + '/' + id + '?fields=name', {hosts: ['graph.facebook.com'], headers: token ? {Authorization: 'Bearer ' + token} : {}});
        if (data?.name) { name = String(data.name); break; }
      } catch {}
    }
    this._pageNames.set(id, name);
    return name;
  }
  pathFor(id){if(!/^[a-f0-9]{64}$/.test(String(id)))throw Error('素材 ID 无效');const row=this.store.read().media.find(m=>m.id===id);if(!row||!/^[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(row.file)||!row.file.startsWith(id+'.'))throw Error('素材未登记');const p=path.join(this.directory,row.file);if(!fs.existsSync(p)||!fs.statSync(p).isFile())throw Error('素材文件已丢失，请重新同步');return p;}
  exists(id){try{this.pathFor(id);return true;}catch{return false;}}
  saveBuffer(bytes,name='image',mimeHint=''){
    if(!Buffer.isBuffer(bytes))bytes=Buffer.from(bytes);if(!bytes.length||bytes.length>512*1024*1024)throw Error('素材大小无效或超过 512 MB');
    const type=sniff(bytes),id=crypto.createHash('sha256').update(bytes).digest('hex'),file=id+'.'+type.ext,dest=path.join(this.directory,file);
    if(!fs.existsSync(dest)){const tmp=dest+'.'+crypto.randomUUID()+'.tmp';let fd;try{fd=fs.openSync(tmp,'wx',0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,dest);}finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}}
    if(!this.store.read().media.some(m=>m.id===id))this.store.update('缓存素材',s=>s.media.push({id,file,name:path.basename(String(name)).replace(/[\x00-\x1f]/g,'').slice(0,200),mime:type.mime,size:bytes.length,created:now()}));
    return {id,mediaId:id,mime:type.mime,name:String(name),file};
  }
  async thumbnail(id,remote='',token=''){
    const row=this.store.read().media.find(m=>m.id===id);if(!row)throw Error('原素材不存在');
    if(row.mime.startsWith('image/')){const bytes=fs.readFileSync(this.pathFor(id));const small=await this.imageTools.thumbnail(bytes);return this.saveBuffer(small,'thumbnail.jpg','image/jpeg').id;}
    let warning='';
    if(remote)try{const r=await fetchSafe(remote,{hosts:GOOGLE,headers:token?{Authorization:'Bearer '+token}:{},maxBytes:20*1024*1024});const t=sniff(r.bytes);if(!t.mime.startsWith('image/'))throw Error('远程缩略图格式无效');return this.saveBuffer(await this.imageTools.thumbnail(r.bytes),'thumbnail.jpg').id;}catch(e){warning=e.message;}
    try{const bytes=await this.imageTools.videoThumbnail(id);return this.saveBuffer(bytes,'video-thumbnail.jpg').id;}catch(e){throw Error('视频已缓存，但暂时无法生成缩略图：'+(warning||e.message));}
  }
  async ensureCover(source, existingMediaId = '') {
    const raw = String(source || '').trim();
    if (existingMediaId && this.exists(existingMediaId)) return existingMediaId;
    if (!raw) return '';
    const isDrive = /^[A-Za-z0-9_-]{10,200}$/.test(raw) || isGoogleDriveUrl(raw);
    const r = isDrive ? await this.google.download(raw) : await fetchSafe(raw, {hosts: IMAGES, maxBytes: 20 * 1024 * 1024});
    const t = sniff(r.bytes);
    if (!t.mime.startsWith('image/')) throw Error('封面素材必须是图片文件');
    const saved = this.saveBuffer(r.bytes, r.name || 'reel-cover.jpg', t.mime);
    return saved.id;
  }
  async ensureRemoteImage(source, { existingMediaId = '', label = '图片' } = {}) {
    let raw = String(source || '').trim();
    if (existingMediaId && this.exists(existingMediaId)) {
      return { mediaId: existingMediaId, filePath: this.pathFor(existingMediaId) };
    }
    if (!raw) return null;
    if (/^\s*=?\s*IMAGE\s*\(/i.test(raw)) {
      const m = raw.match(/IMAGE\s*\(\s*["']([^"']+)["']/i);
      raw = m ? m[1].trim() : '';
      if (!raw) return null;
    }
    const isDrive = /^[A-Za-z0-9_-]{10,200}$/.test(raw) || isGoogleDriveUrl(raw);
    const r = isDrive ? await this.google.download(raw) : await fetchSafe(raw, {hosts: IMAGES, maxBytes: 20 * 1024 * 1024});
    const t = sniff(r.bytes);
    if (!t.mime.startsWith('image/')) throw Error(label + '素材必须是图片文件');
    const saved = this.saveBuffer(r.bytes, r.name || 'remote-image.jpg', t.mime);
    return { mediaId: saved.id, filePath: this.pathFor(saved.id), mime: t.mime };
  }
  async ensurePost(id){if(this.inflight.has(id))return this.inflight.get(id);const promise=this._syncPost(id).finally(()=>this.inflight.delete(id));this.inflight.set(id,promise);return promise;}
  async _syncPost(id){
    const original=this.store.read().posts.find(p=>p.id===id);if(!original)throw Error('帖文不存在');let mid=original.compositeMedia||original.mediaId,remote='',token='',name='';
    const source=original.drive||'',composite=original.compositeMedia||'',coverSource=original.cover||'';
    const sources=source?splitDriveEntries(source):[];
    let syncedIds=Array.isArray(original.mediaIds)&&original.mediaIds.length?original.mediaIds.filter(x=>this.exists(x)):(mid&&this.exists(mid)?[mid]:[]);
    let syncedMimes=Array.isArray(original.mediaMimes)&&original.mediaMimes.length===syncedIds.length?original.mediaMimes:[];
    let coverMid=original.coverMedia&&this.exists(original.coverMedia)?original.coverMedia:'';
    try{
      if(!composite && sources.length>1){
        // V8.1.15: 单元格包含 2 个或更多 Google Drive 链接时，逐一下载并缓存全部图片
        if(syncedIds.length!==sources.length){
          syncedIds=[];syncedMimes=[];
          for(let i=0;i<sources.length;i++){
            const r=await this.google.download(sources[i]);
            const m=this.saveBuffer(r.bytes,r.name,r.mime);
            syncedIds.push(m.id);syncedMimes.push(m.mime);
            if(i===0){remote=r.thumbnail;token=r.thumbnailToken;name=r.name;}
          }
        }
        mid=syncedIds[0];
      }else if(!this.exists(mid)){
        if(composite)throw Error('合成图原件丢失，请重新制作，不能自动换成原图');
        if(!source){if(String(original.foreign||'').trim())return original;throw Error('请填写引导语或 Google Drive 素材');}
        const singleSource=sources[0]||source;
        const r=await this.google.download(singleSource);const m=this.saveBuffer(r.bytes,r.name,r.mime);mid=m.id;remote=r.thumbnail;token=r.thumbnailToken;name=r.name;
        syncedIds=[mid];syncedMimes=[m.mime];
      }else if(!composite && !syncedIds.length && mid){
        syncedIds=[mid];
      }
      let warning='';
      if(coverSource && !this.exists(coverMid)){
        try{coverMid=await this.ensureCover(coverSource,coverMid);}catch(e){warning=this.vault.redact('封面缓存失败：'+e.message);}
      }
      // V8.1.62: 帖文库缩略图始终取帖文实际素材（mid），绝不再用 Reels 自定义封面（coverMid）顶替缩略图。
      // 若旧版本同步过的帖文有 coverMid 且尚未标记 thumbSource===mid，强制按实际素材重新生成缩略图。
      const reuseThumb=mid===(original.compositeMedia||original.mediaId)&&(!coverMid||original.thumbSource===mid);
      let thumb=reuseThumb?original.thumbMedia:'';
      if(!this.exists(thumb))try{thumb=await this.thumbnail(mid,remote,token);}catch(e){warning=(warning?warning+'；':'')+this.vault.redact(e.message);}
      const m=this.store.read().media.find(m=>m.id===mid);
      if(!syncedMimes.length&&syncedIds.length){syncedMimes=syncedIds.map(x=>this.store.read().media.find(r=>r.id===x)?.mime||m?.mime||'');}
      this.store.update('同步素材与缩略图',s=>{
        const p=s.posts.find(p=>p.id===id);if(!p)throw Error('帖文在同步期间已被删除');if((p.drive||'')!==source||(p.compositeMedia||'')!==composite||(p.cover||'')!==coverSource)throw Error('帖文素材在同步期间发生变化，请重新同步');
        if(!composite){p.mediaId=mid;p.mediaIds=syncedIds;p.mediaMimes=syncedMimes;}p.coverMedia=coverMid||'';p.thumbMedia=thumb||'';p.thumbSource=thumb?mid:'';p.mediaMime=m.mime;p.mediaSyncStatus=warning?'partial':'ready';p.mediaSyncError=warning;p.mediaSyncedAt=now();if(name)p.mediaName=name;
        for(const j of s.jobs.filter(j=>j.post===id&&['queued','paused','armed'].includes(j.status))){let matches=false;try{matches=composite?j.assetComposite===composite:!j.assetComposite&&source&&j.assetDrive&&driveIds(source).join(',')===driveIds(j.assetDrive).join(',');}catch{}
          if(matches){if(!j.assetMedia)j.assetMedia=mid;if(!composite&&syncedIds.length){j.assetMediaIds=syncedIds;j.originalMediaIds=syncedIds;}if(coverMid){j.assetCover=coverMid;j.assetCoverSource=coverSource;}if(j.assetMedia===mid){j.assetThumbMedia=thumb||'';j.assetMime=m.mime;}}}
      });
      // V8.1.10: 同步后只在模式 ⑦ 才自动生成拼接图。彩色背景模式
      // (④⑤) 不生成、不需要拼接图; 若帖文带有 V8.1.8 的历史拼接图,
      // 只打停用标记 (文件与引用保留), 绝不再用它发布。
      try{
        const fresh=this.store.read().posts.find(p=>p.id===id);
        if(fresh&&isLegacyCompositePost(fresh)&&!fresh.compositeLegacy){
          this.store.update('标记历史拼接图已停用',s=>{const p=s.posts.find(p=>p.id===id);if(p&&p.compositeMedia&&p.bgId){p.compositeLegacy=true;p.compositeLegacyNote='历史拼接图已停用：V8.1.8 生成的上下拼接图不再用于发布；彩色背景模式只发原始正文＋背景样式 ID＋原始图片。';}});
        }
        if(resolvePublishMode(fresh)==='local_composite')await this._autoGenerateComposite(id);
      }catch{}
      return this.store.read().posts.find(p=>p.id===id);
    }catch(e){const error=this.vault.redact(e.message);this.store.update('素材同步失败',s=>{const p=s.posts.find(p=>p.id===id);if(p&&(p.drive||'')===source&&(p.compositeMedia||'')===composite){p.mediaSyncStatus='failed';p.mediaSyncError=error;}});throw Error(error);}
  }
  // V8.1.62: 自动静默修复旧版本里用 Reels 封面（coverMedia）生成的帖文缩略图：
  // 直接从本地已缓存的视频/图片文件提取真实缩略图，不重新下载网络素材、不改动 coverMedia。
  async repairCoverThumbs(){
    if(this._repairingCoverThumbs)return {repaired:0,skipped:true};
    this._repairingCoverThumbs=true;
    let repaired=0;
    try{
      const candidates=(this.store.read().posts||[]).filter(p=>{
        const mid=p?.compositeMedia||p?.mediaId||'';
        return Boolean(p?.coverMedia&&mid&&p.thumbSource!==mid&&this.exists(mid));
      });
      for(const post of candidates){
        const mid=post.compositeMedia||post.mediaId;
        if(!mid||!this.exists(mid))continue;
        try{
          const thumb=await this.thumbnail(mid);
          if(!thumb)continue;
          this.store.update('更新帖文真实缩略图',s=>{
            const p=s.posts.find(x=>x.id===post.id);
            if(!p||(p.compositeMedia||p.mediaId)!==mid)return;
            p.thumbMedia=thumb;
            p.thumbSource=mid;
            for(const j of s.jobs.filter(x=>x.post===post.id&&['queued','paused','armed'].includes(x.status)&&x.assetMedia===mid)){
              j.assetThumbMedia=thumb;
            }
          });
          repaired++;
          this.emit();
        }catch{}
      }
      return {repaired};
    }finally{
      this._repairingCoverThumbs=false;
    }
  }
  sync(ids){
    const existing=this.tasks.find(t=>['queued','running'].includes(t.status)&&t.type==='media');if(existing)throw Error('已有素材同步任务正在运行');
    ids=[...new Set(ids?.length?ids:this.store.read().posts.filter(p=>p.drive||p.compositeMedia||p.mediaId||p.cover).map(p=>p.id))];
    const task={id:crypto.randomUUID(),type:'media',status:'queued',completed:0,total:ids.length,results:[],message:'等待同步'};task.taskId=task.id;this.tasks.unshift(task);this.tasks=this.tasks.slice(0,50);
    setImmediate(async()=>{task.status='running';this.emit();for(const id of ids){if(task.cancel)break;try{const p=await this.ensurePost(id);task.results.push({id,status:p.mediaSyncStatus==='partial'?'partial':'succeeded',message:p.mediaSyncError||''});}catch(e){task.results.push({id,status:'failed',message:this.vault.redact(e.message)});}task.completed++;task.message='素材 '+task.completed+' / '+task.total;this.emit();}task.status=task.cancel?'canceled':task.results.some(r=>r.status==='failed'||r.status==='partial')?'partial':'succeeded';task.message=task.cancel?'素材同步已停止':'素材同步结束';this.emit();});return {taskId:task.id};
  }
  async ensureNurturePost(id){
    const key='nurture:'+id;
    if(this.inflight.has(key))return this.inflight.get(key);
    const promise=this._syncNurturePost(id).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,promise);
    return promise;
  }
  async _syncNurturePost(id){
    const s0=this.store.read();
    const original=(s0.nurture?.posts||[]).find(p=>p.id===id);
    if(!original)throw Error('养号帖文不存在');
    const source=original.drive||'';
    const sources=source?splitDriveEntries(source):[];
    let mid=original.mediaId||'';
    let syncedIds=Array.isArray(original.mediaIds)&&original.mediaIds.length?original.mediaIds.filter(x=>this.exists(x)):(mid&&this.exists(mid)?[mid]:[]);
    let syncedMimes=Array.isArray(original.mediaMimes)&&original.mediaMimes.length===syncedIds.length?original.mediaMimes:[];
    let remote='',token='',name='';
    try{
      if(sources.length>1){
        if(syncedIds.length!==sources.length){
          syncedIds=[];syncedMimes=[];
          for(let i=0;i<sources.length;i++){
            const r=await this.google.download(sources[i]);
            const m=this.saveBuffer(r.bytes,r.name,r.mime);
            syncedIds.push(m.id);syncedMimes.push(m.mime);
            if(i===0){remote=r.thumbnail;token=r.thumbnailToken;name=r.name;}
          }
        }
        mid=syncedIds[0];
      }else if(!this.exists(mid)){
        if(!source){if(String(original.foreign||'').trim())return original;throw Error('请填写养号正文或 Google Drive 素材');}
        const r=await this.google.download(sources[0]||source);
        const m=this.saveBuffer(r.bytes,r.name,r.mime);
        mid=m.id;remote=r.thumbnail;token=r.thumbnailToken;name=r.name;
        syncedIds=[mid];syncedMimes=[m.mime];
      }else if(!syncedIds.length&&mid){
        syncedIds=[mid];
      }
      let warning='';
      let thumb=mid===original.mediaId?original.thumbMedia:'';
      if(!this.exists(thumb))try{thumb=await this.thumbnail(mid,remote,token);}catch(e){warning=this.vault.redact(e.message);}
      const m=this.store.read().media.find(x=>x.id===mid);
      if(!syncedMimes.length&&syncedIds.length)syncedMimes=syncedIds.map(x=>this.store.read().media.find(r=>r.id===x)?.mime||m?.mime||'');
      this.store.update('同步养号帖文素材',s=>{
        const p=(s.nurture?.posts||[]).find(x=>x.id===id);
        if(!p)throw Error('养号帖文在同步期间已被删除');
        if((p.drive||'')!==source)throw Error('养号帖文素材链接已变化，请重新同步');
        p.mediaId=mid;p.mediaIds=syncedIds;p.mediaMimes=syncedMimes;p.thumbMedia=thumb||'';p.mediaMime=m?.mime||'';p.mediaSyncStatus=warning?'partial':'ready';p.mediaSyncError=warning;p.mediaSyncedAt=now();if(name)p.mediaName=name;
        for(const j of (s.nurture?.jobs||[]).filter(j=>j.post===id&&['armed','paused'].includes(j.status))){
          if(!j.assetMedia)j.assetMedia=mid;
          if(syncedIds.length)j.assetMediaIds=syncedIds;
          if(!j.assetThumbMedia)j.assetThumbMedia=thumb||'';
          if(!j.assetMime)j.assetMime=m?.mime||'';
        }
      });
      return (this.store.read().nurture?.posts||[]).find(p=>p.id===id);
    }catch(e){
      const error=this.vault.redact(e.message);
      this.store.update('养号素材同步失败',s=>{
        const p=(s.nurture?.posts||[]).find(x=>x.id===id);
        if(p&&(p.drive||'')===source){p.mediaSyncStatus='failed';p.mediaSyncError=error;}
      });
      throw Error(error);
    }
  }
  syncNurturePosts(ids){
    const existing=this.tasks.find(t=>['queued','running'].includes(t.status)&&t.type==='nurture-media');if(existing)throw Error('已有养号素材同步任务正在运行');
    const posts=this.store.read().nurture?.posts||[];
    ids=[...new Set(ids?.length?ids:posts.filter(p=>p.drive||p.mediaId).map(p=>p.id))];
    const task={id:crypto.randomUUID(),type:'nurture-media',status:'queued',completed:0,total:ids.length,results:[],message:'等待同步养号素材'};task.taskId=task.id;this.tasks.unshift(task);this.tasks=this.tasks.slice(0,50);
    setImmediate(async()=>{task.status='running';this.emit();for(const id of ids){if(task.cancel)break;try{const p=await this.ensureNurturePost(id);task.results.push({id,status:p?.mediaSyncStatus==='partial'?'partial':'succeeded',message:p?.mediaSyncError||''});}catch(e){task.results.push({id,status:'failed',message:this.vault.redact(e.message)});}task.completed++;task.message='养号素材 '+task.completed+' / '+task.total;this.emit();}task.status=task.cancel?'canceled':task.results.some(r=>r.status==='failed'||r.status==='partial')?'partial':'succeeded';task.message=task.cancel?'养号素材同步已停止':'养号素材同步结束';this.emit();});return {taskId:task.id};
  }
  listTasks(){return JSON.parse(JSON.stringify(this.tasks));}
  cancel(id){const task=this.tasks.find(t=>t.id===id);if(task)task.cancel=true;return Boolean(task);}
  async verifyPublishedImage(file,url){
    const stat=fs.statSync(file);if(!stat.isFile()||stat.size>40*1024*1024)return {matched:false,reason:'local-image-byte-limit'};
    const local=fs.readFileSync(file);if(!sniff(local).mime.startsWith('image/'))return {matched:false,reason:'local-not-image'};
    // Read only the displayed image of a matched own post; never send credentials
    // or store/download unrelated media to the workspace.
    // V8.1.21: fbcdn.net 经代理下载常超过 5 秒，提高到 15 秒并做一次瞬态重试，避免误判 image-read-error。
    let r;
    try{r=await fetchSafe(url,{hosts:['fbcdn.net','fbsbx.com'],maxBytes:20*1024*1024,timeout:15000});}
    catch{await new Promise(res=>setTimeout(res,600));r=await fetchSafe(url,{hosts:['fbcdn.net','fbsbx.com'],maxBytes:20*1024*1024,timeout:15000});}
    if(!sniff(r.bytes).mime.startsWith('image/'))return {matched:false,reason:'remote-not-image'};
    if(local.equals(r.bytes))return {matched:true,reason:'exact-image-bytes'};
    return this.imageTools.comparePublishedImage(local,r.bytes);
  }
  async saveRemoteThumbnail(url){const r=await fetchSafe(url,{hosts:IMAGES,maxBytes:20*1024*1024});if(!sniff(r.bytes).mime.startsWith('image/'))throw Error('缩略图不是图片');const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),'facebook-thumbnail.jpg');
    const folder=this.store.read().settings.driveFolder;if(folder)try{const uploaded=await this.google.uploadThumbnail(fs.readFileSync(this.pathFor(m.id)),m.id+'.jpg','image/jpeg',folder);this.store.update('缩略图上传网盘',s=>{const row=s.media.find(x=>x.id===m.id);if(row){row.googleFileId=uploaded.id;row.driveUrl=uploaded.webViewLink||'https://drive.google.com/file/d/'+uploaded.id+'/view';}});}catch(e){this.store.update('网盘缩略图上传失败',s=>{s.logs.unshift({time:now(),text:this.vault.redact(e.message)});s.logs=s.logs.slice(0,300);});}return m.id;
  }
  // Download an avatar image URL, thumbnail it and cache it locally.
  // Shared by the Graph sync path and the logged-in-browser capture path.
  async cacheAvatarImage(kind,id,url,headers={}){
    const r=await fetchSafe(url,{hosts:IMAGES,maxBytes:10*1024*1024,headers});if(!sniff(r.bytes).mime.startsWith('image/'))throw Error('头像资源不是图片');const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),id+'-avatar.jpg');
    this.store.update('头像缓存',s=>{const x=s[kind].find(x=>x.id===id);if(x){x.avatarMedia=m.id;x.avatarError='';x.avatarSyncedAt=now();}});
    return m.id;
  }
  async syncAvatars(ids,kind='pages',{allowAccountTokens=true}={}){
    if(!['pages','groups','accounts'].includes(kind))throw Error('头像类型无效');const results=[];
    for(const id of ids?.length?ids:this.store.read()[kind].map(x=>x.id))try{
      const state=this.store.read(),entity=state[kind].find(x=>x.id===id);if(!entity)throw Error('对象不存在');let url=entity.avatar,headers={};
      if(kind==='pages'){if(!/^\d+$/.test(id))throw Error('专页 ID 必须为数字');const version=/^v\d+\.\d+$/.test(state.settings.graphVersion)?state.settings.graphVersion:'v27.0';
        // V8.1.91: 多源同步专页头像 —— 依次尝试 Graph API（主 ID + 新专页 actingId + 令牌）、公开头像跳转、浏览器身份列表缓存头像及自定义备用链接，解决部分专页头像缺失！
        const candidateIds=[id,...(entity.actingId&&/^\d+$/.test(String(entity.actingId))&&String(entity.actingId)!==id?[String(entity.actingId)]:[])];
        let data=null;
        for(const pid of candidateIds){try{data=await graphPicture(pid,version,'');}catch{}if(data?.url&&!data.is_silhouette)break;}
        let usedToken=false;
        if(!data?.url||data.is_silhouette){
          const keys=this.vault.getKeys();
          for(const pid of candidateIds){
            for(const token of avatarTokens('pages',pid,keys)){usedToken=true;try{const td=await graphPicture(pid,version,token);if(td?.url&&!td.is_silhouette){data=td;break;}}catch{}}
            if(data?.url&&!data.is_silhouette)break;
          }
        }
        if(data?.url&&!data.is_silhouette){url=data.url;}
        else {
          // 优先尝试从账号已读取的 Facebook 身份列表里取同专页真实头像 URL
          let browserAvatar='';
          for(const acc of (state.accounts||[])){
            const hit=(acc.availableIdentities||[]).find(it=>it&&it.avatar&&/^https:\/\//i.test(it.avatar)&&(String(it.pageId)===id||candidateIds.includes(String(it.id||''))));
            if(hit){browserAvatar=hit.avatar;break;}
          }
          if(browserAvatar){url=browserAvatar;}
          else if(url&&isGoogleDriveUrl(url)){const r=await this.google.download(url);const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),id+'-avatar.jpg');this.store.update('专页备用头像缓存',s=>{const x=s.pages.find(x=>x.id===id);if(x){x.avatarMedia=m.id;x.avatarError='';x.avatarSyncedAt=now();}});results.push({id,status:'succeeded'});continue;}
          else if(url&&/^https:\/\//i.test(url)){/* 使用用户填写或浏览器捕获的备用头像链接 */}
          else if(data?.is_silhouette){this.store.update('专页无自定义头像',s=>{const x=s[kind].find(x=>x.id===id);if(x){x.avatarError='';x.avatarSyncedAt=now();}});results.push({id,status:'no_avatar',message:'该专页未设置自定义头像'});continue;}
          else throw Error(usedToken?'接口未返回有效专页头像，请检查访问权限（或在账号管理刷新一次可切换身份即可自动抓取头像）':'公开专页头像无法读取；请在账号管理刷新一次可切换身份自动抓取，或在配置中心保存专页头像 Token 后重试');
        }
      }else if(kind==='accounts'){
        const fbid=String(entity.fbid||'');if(!/^\d{1,30}$/.test(fbid))throw Error('请先填写 Facebook 账号 ID，再刷新账号头像');
        // A custom avatar link (e.g. a Google Drive / lh3 link pasted in
        // account management) wins over every Facebook endpoint: download
        // it directly and cache it.
        if (entity.avatarUrl) {
          let customUrl = String(entity.avatarUrl);
          if (isGoogleDriveUrl(customUrl)) {
            const r = await this.google.download(customUrl);
            const m = this.saveBuffer(await this.imageTools.thumbnail(r.bytes), id + '-avatar.jpg');
            this.store.update('账号自定义头像缓存', s => { const x = s.accounts.find(x => x.id === id); if (x) { x.avatarMedia = m.id; x.avatarError = ''; x.avatarSyncedAt = now(); } });
          } else {
            await this.cacheAvatarImage(kind, id, customUrl);
          }
          results.push({id, status: 'succeeded'}); continue;
        }
        const version=/^v\d+\.\d+$/.test(state.settings.graphVersion)?state.settings.graphVersion:'v27.0';
        let data=null;try{data=await graphPicture(fbid,version,'');}catch{}
        if(data?.url && !data.is_silhouette){url=data.url;}
        else {
          // 1) 无 Token 公开跳转读取
          let cachedDirect = false;
          try {
            const r=await fetchSafe('https://graph.facebook.com/'+fbid+'/picture?type=large',{hosts:['graph.facebook.com','fbcdn.net','fbsbx.com'],maxBytes:10*1024*1024,timeout:15000});
            if(!sniff(r.bytes).mime.startsWith('image/'))throw Error('头像不是图片');
            if(data?.is_silhouette)throw Error('公开接口仅返回默认图');
            const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),id+'-avatar.jpg');
            this.store.update('账号公开头像缓存',s=>{const x=s.accounts.find(x=>x.id===id);if(x){x.avatarMedia=m.id;x.avatarError='';x.avatarSyncedAt=now();}});
            results.push({id,status:'succeeded'});cachedDirect=true;
          }catch{}
          if(cachedDirect)continue;
          // 2) 使用已保存的 App Token / User Token / 专页头像 Token 按账号 ID 读取（同 Google 表格公式）
          if(allowAccountTokens){
            const keys=this.vault.getKeys();
            for(const token of avatarTokens('accounts',fbid,keys)){
              let tokenData=null;
              try{tokenData=await graphPicture(fbid,version,token);}catch{}
              if(tokenData?.url&&!tokenData.is_silhouette){data=tokenData;break;}
              // 优先用 Authorization Bearer 头取头像（不把令牌放进 URL 查询串）；仅在 Bearer 失败且令牌为 AppID|AppSecret 形式时兜底查询串。
              const tryFetchPic = async (useHeader) => {
                const picUrl = useHeader
                  ? ('https://graph.facebook.com/'+fbid+'/picture?width=200&height=200')
                  : ('https://graph.facebook.com/'+fbid+'/picture?width=200&height=200&access_token='+encodeURIComponent(token));
                const picHeaders = useHeader ? {Authorization: 'Bearer ' + token} : {};
                return fetchSafe(picUrl,{hosts:['graph.facebook.com','fbcdn.net','fbsbx.com'],headers:picHeaders,maxBytes:10*1024*1024,timeout:15000});
              };
              try {
                let r = null;
                try { r = await tryFetchPic(true); } catch {}
                if ((!r || !sniff(r.bytes).mime.startsWith('image/')) && String(token).includes('|')) {
                  try { r = await tryFetchPic(false); } catch {}
                }
                if(r && sniff(r.bytes).mime.startsWith('image/') && !tokenData?.is_silhouette){
                  const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),id+'-avatar.jpg');
                  this.store.update('账号 Token 头像缓存',s=>{const x=s.accounts.find(x=>x.id===id);if(x){x.avatarMedia=m.id;x.avatarError='';x.avatarSyncedAt=now();}});
                  results.push({id,status:'succeeded'});cachedDirect=true;break;
                }
              }catch{}
            }
          }
          if(cachedDirect)continue;
          if(!data?.url||data.is_silhouette)throw Error('公开接口未返回可确认的账号头像；可在配置中心填写 App Token（同谷歌表格公式）或等待已登录的本人主页自动补读，无需 Token 时将尝试浏览器读取');
          url=data.url;
        }
      }else{
        // V8.1.4: a group with no avatar link is "nothing configured",
        // not a failure. It used to come back failed per group, and the
        // UI turned every one into an [error] 界面错误 line — dozens of
        // identical errors for one sync. Report it as no_avatar (same
        // status a page without a custom picture gets); the reason stays
        // on the entity card and in the sync summary.
        if(!url){this.store.update('小组头像未填写',s=>{const x=s[kind].find(x=>x.id===id);if(x)x.avatarError='小组尚未填写头像链接';});results.push({id,status:'no_avatar',message:'小组尚未填写头像链接'});continue;}
        if(isGoogleDriveUrl(url)){const r=await this.google.download(url);const m=this.saveBuffer(await this.imageTools.thumbnail(r.bytes),id+'-avatar.jpg');this.store.update('小组头像缓存',s=>{const x=s[kind].find(x=>x.id===id);if(x){x.avatarMedia=m.id;x.avatarError='';x.avatarSyncedAt=now();}});results.push({id,status:'succeeded'});continue;}}
      await this.cacheAvatarImage(kind,id,url,headers);results.push({id,status:'succeeded'});
    }catch(e){const message=this.vault.redact(e.message);this.store.update('头像更新失败',s=>{const x=s[kind].find(x=>x.id===id);if(x)x.avatarError=message;});results.push({id,status:'failed',message});}
    // One summary per sync: identical failure reasons are counted, not
    // repeated, so the caller can log / toast a single line.
    const summary={total:results.length,succeeded:0,noAvatar:0,failed:0,byMessage:{}};
    for(const r of results){if(r.status==='succeeded')summary.succeeded++;else if(r.status==='no_avatar')summary.noAvatar++;else if(r.status==='failed')summary.failed++;if(r.status!=='succeeded'&&r.message)summary.byMessage[r.message]=(summary.byMessage[r.message]||0)+1;}
    return {results,summary};
  }
  // V8.1.10 背景图库: 不仅存图片, 还管理 Facebook 彩色背景样式。
  // 每条 = 样式 ID (字符串, text_format_preset_id) + 预览图链接 +
  // 名称/分类 + 建议文字颜色 + 是否有效 + 最近验证时间。预览图只供
  // 软件内展示, 实际发布时不需要上传该图 (Facebook 按样式 ID 渲染)。
  // raz1ner 公开目录的预览图中央自带 "Raz1ner" 水印 (素材自带, 不
  // 是正文, 发布时不会出现), 每条都带 watermark:true 标注。
  backgroundCatalog({query='',offset=0,limit=60}={}){const items=(this.catalog.items||[]).filter(x=>(x.id+' '+x.name+' '+(x.category||'')).toLowerCase().includes(String(query).toLowerCase())).map(x=>enrichCatalogBackground(x));return {items:items.slice(Math.max(0,offset),Math.max(0,offset)+Math.min(100,Math.max(1,limit))),total:items.length,source:this.catalog.label};}
  // 背景样式精确匹配 (纯查, 不下载, 不随机): 先找已缓存的背景
  // (backgrounds, 有 mediaId), 再找公开目录 (assets/background_catalog.json,
  // 来源 raz1ner color.json, 1102 条)。找不到就抛错, 绝不返回别的背景。
  // 输入背景 ID 后自动匹配对应背景预览, 绝不随机用其他背景。
  backgroundLookup(id){
    const found=matchBackgroundById(id,this.store.read().backgrounds,this.catalog?.items||[]);
    if(!found)throw Error('未找到此 ID 对应的背景样式，请在背景图库添加该样式与预览图链接，或从背景网站选择（不会随机改用其他背景）');
    return found;
  }
  async resolveBackground(id){
    if(!BG_ID_RE.test(String(id)))throw Error('背景图 ID 应为数字');
    const found=this.backgroundLookup(id);
    if(found.mediaId)return this.store.read().backgrounds.find(b=>b.id===id);
    const r=await fetchSafe(found.url,{hosts:IMAGES,maxBytes:20*1024*1024});if(!sniff(r.bytes).mime.startsWith('image/'))throw Error('背景图不是有效图片');const m=this.saveBuffer(r.bytes,id+'-background');const bg={id,name:found.name||id,url:found.url,previewUrl:found.previewUrl||found.url,category:found.category||'',suggestedInk:found.suggestedInk||'auto',isValid:true,lastVerifiedAt:now(),source:found.source==='catalog'?'catalog':'manual',watermark:found.source==='catalog'?true:(found.watermark??null),mediaId:m.id};
    this.store.update('缓存背景图',s=>{const at=s.backgrounds.findIndex(b=>b.id===id);if(at<0)s.backgrounds.push(bg);else s.backgrounds[at]={...normalizeBackgroundRow(s.backgrounds[at]),...bg};});return bg;
  }
  // 同步后自动生成 (仅模式 ⑦): 渲染器未就绪时只记 compositeError
  // 并跳过, 不联网、不失败同步; 视频原图无法拼入时同样只记错,
  // 不静默发原图。彩色背景模式绝不走到这里 (_syncPost 已按模式分流)。
  async _autoGenerateComposite(id){
    const post=this.store.read().posts.find(p=>p.id===id);if(!post||post.compositeMedia)return;
    if(resolvePublishMode(post)!=='local_composite')return;
    if(typeof this.imageTools?.renderComposite!=='function'){
      this.store.update('合成图自动生成未就绪',s=>{const p=s.posts.find(p=>p.id===id);if(p)p.compositeError='合成图本地渲染器未就绪（image-tools 未提供 renderComposite），请在帖文库手动打开“本地拼接”编辑器生成；不会改发原图。';});
      return;
    }
    try{
      const bottomId=post.mediaId||'';
      if(bottomId){const row=this.store.read().media.find(m=>m.id===bottomId);if(row&&row.mime&&!row.mime.startsWith('image/')){this.store.update('合成图自动生成跳过',s=>{const p=s.posts.find(p=>p.id===id);if(p)p.compositeError='原始素材是 '+row.mime+'，无法拼入合成图；请改用图片，或去掉背景图 ID。';});return;}}
      await this.generateComposite({postId:id});
    }catch(e){
      const message=this.vault.redact(e.message);
      this.store.update('合成图自动生成失败',s=>{const p=s.posts.find(p=>p.id===id);if(p)p.compositeError=message;});
    }
  }
  // 全链路自动生成 (仅模式 ⑦): bgId 在此只作本地取图依据 (到背景
  // 图库找顶部图案), 不发给 Facebook。彩色背景模式 (④⑤) 调到这里
  // 直接抛错 —— 彩色背景绝不拼图, 请改选模式 ④/⑤ 发布, 或把帖文
  // 改为模式 ⑦ 再拼。任一步失败都抛具体原因, 不用原图顶替。
  // 渲染本身由本地 hidden-window Canvas 完成 (image-tools.renderComposite,
  // 见 /tmp/v818-laneC-notes.md); 未集成时明确报错, 不伪造图片。
  async generateComposite({postId,options={}}={}){
    const startedAt=new Date().toISOString();
    const diag={postId,bgId:'',bgMatched:null,bgLoaded:null,inkAuto:null,render:null,originalSize:null,compositeSize:null,saved:null,error:null,startedAt,sourceFile:'src/main/media.cjs:generateComposite'};
    try{
      const post=this.store.read().posts.find(p=>p.id===postId);if(!post)throw Error('帖文不存在');
      const mode=options.publishMode||resolvePublishMode(post);
      if(mode!=='local_composite')throw Error('彩色背景模式（④⑤）不使用本地拼接图：正文＋背景样式 ID＋原始图片由 Facebook 直接渲染，不会拼成一张图。如需本地拼图，请先把这条帖文的发布模式改为 ⑦ 本地图片拼接。');
      const bgId=String(options.bgId||post.bgId||'');diag.bgId=bgId;
      if(!bgId)throw Error('请先填写背景图 ID，再生成合成图');
      const caption=options.caption!==undefined?String(options.caption):String(post.foreign||'');
      let bg;try{bg=await this.resolveBackground(bgId);diag.bgMatched={id:bg.id,source:bg.source||'',name:bg.name||''};diag.bgLoaded={mediaId:bg.mediaId,ok:true};}
      catch(e){diag.bgMatched={id:bgId,found:false,error:this.vault.redact(e.message)};throw e;}
      let bottomId=options.bottomMediaId||post.mediaId||'';
      if(bottomId&&!this.exists(bottomId)){
        if(post.compositeMedia)throw Error('原始图片缓存已丢失，请先重新同步素材（不会用合成图当下图）');
        if(post.drive){await this.ensurePost(postId);const fresh=this.store.read().posts.find(p=>p.id===postId);bottomId=fresh.mediaId||'';}
        if(bottomId&&!this.exists(bottomId))throw Error('原始图片缓存已丢失，请先重新同步素材');
      }
      let bottomDim=null,bottomMime='';
      if(bottomId){
        const row=this.store.read().media.find(m=>m.id===bottomId);bottomMime=row?.mime||post.mediaMime||'';
        if(bottomMime&&!bottomMime.startsWith('image/'))throw Error('原始素材是 '+bottomMime+'，无法拼入合成图；请改用图片，或去掉背景图 ID');
        bottomDim=imageDimensions(fs.readFileSync(this.pathFor(bottomId)));
        diag.originalSize={mediaId:bottomId,...bottomDim,mime:bottomMime};
      }
      const bgBytes=fs.readFileSync(this.pathFor(bg.mediaId)),bgDim=imageDimensions(bgBytes);
      let ink=options.ink||'';
      if(ink==='auto'||!ink){try{const avg=averageColorFromPng(bgBytes);ink=avg?pickInkForBackground(avg).ink:'#ffffff';}catch{ink='#ffffff';}diag.inkAuto=ink;}
      if(typeof this.imageTools?.renderComposite!=='function')throw Error('合成图本地渲染器未就绪（image-tools 未提供 renderComposite）：请先在帖文库手动打开“合成图”编辑器生成，或等待渲染器集成。自动生成已停止，没有改发原图。');
      const rendered=await this.imageTools.renderComposite({bgMediaId:bg.mediaId,bottomMediaId:bottomId||null,text:caption,ink,fontFamily:options.fontFamily||'sans',fontWeight:options.fontWeight??600,maxFontSize:options.maxFontSize??COMPOSITE_MAX_FONT,lineHeight:options.lineHeight??1.45,paddingX:options.paddingX??72,paddingTop:options.paddingTop??50,paddingBottom:options.paddingBottom??50,bgHeight:options.bgHeight||0,width:COMPOSITE_WIDTH});
      if(!rendered||typeof rendered.dataURL!=='string'||!rendered.dataURL.startsWith('data:image/png;base64,'))throw Error('合成图渲染器未返回有效的 PNG 预览');
      if(rendered.overflow)throw Error(rendered.reason||'引导语过长，当前背景放不下，请缩短文案或调小字号');
      diag.render={width:rendered.width,height:rendered.height,topHeight:rendered.topHeight,bottomHeight:rendered.bottomHeight,fontSize:rendered.fontSize,lines:(rendered.lines||[]).length,ink:rendered.ink||ink,bgWidth:bgDim.width,bgHeight:bgDim.height};
      const bytes=Buffer.from(rendered.dataURL.split(',')[1],'base64');
      const saved=await this._storeCompositeBytes(postId,bytes,{bgId,caption,publishCaptionWithComposite:options.publishCaptionWithComposite,render:{...diag.render,fontFamily:options.fontFamily||'sans',fontWeight:options.fontWeight??600,lineHeight:options.lineHeight??1.45}});
      diag.compositeSize={mediaId:saved.mediaId,width:saved.width,height:saved.height,sha256:saved.sha256,size:saved.size};diag.saved={mediaId:saved.mediaId,thumbMedia:saved.thumbMedia};
      return {...saved,topHeight:rendered.topHeight,bottomHeight:rendered.bottomHeight,fontSize:rendered.fontSize,lines:rendered.lines||[],ink:rendered.ink||ink,diagnostics:diag};
    }catch(e){
      diag.error=this.vault.redact(e.message);diag.stack=this.vault.redact(String(e.stack||'')).slice(0,2000);
      try{this.store.update('合成图生成失败',s=>{const p=s.posts.find(p=>p.id===postId);if(p)p.compositeError=this.vault.redact(e.message);});}catch{}
      throw Object.assign(new Error(this.vault.redact(e.message)),{diagnostics:diag});
    }
  }
  // 保存合成图字节 (compositeMedia 与 mediaId 分开存, 原始素材不动)。
  // 保存前先把原缩略图记到 origThumbMedia, 恢复原图时能还原。
  async _storeCompositeBytes(postId,bytes,{bgId,caption,publishCaptionWithComposite,render}={}){
    if(!Buffer.isBuffer(bytes)||bytes.length<24||sniff(bytes).mime!=='image/png')throw Error('合成图格式错误');
    const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
    if(!width||!height||width*height>40e6)throw Error('合成图尺寸过大');
    const m=this.saveBuffer(bytes,'composite-'+postId+'.png'),thumb=await this.thumbnail(m.id);
    this.store.update('保存上下合成图',s=>{const p=s.posts.find(p=>p.id===postId);if(!p)throw Error('帖文不存在');
      if(!p.origThumbMedia&&p.thumbMedia)p.origThumbMedia=p.thumbMedia;
      p.compositeMedia=m.id;p.thumbMedia=thumb;p.thumbSource=m.id;p.bgId=String(bgId||p.bgId||'');
      // 模式 ⑦ 的正常拼接图: 历史停用标记清掉 (是新生成的, 不是旧错图)。
      delete p.compositeLegacy;delete p.compositeLegacyNote;
      if(caption!==undefined)p.foreign=String(caption);
      if(publishCaptionWithComposite!==undefined)p.publishCaptionWithComposite=publishCaptionWithComposite===true;
      p.compositeMeta={width,height,size:bytes.length,sha256:m.id,bgId:String(bgId||p.bgId||''),renderedAt:now(),...(render||{})};
      delete p.compositeError;p.mediaMime='image/png';p.mediaSyncStatus='ready';p.mediaSyncedAt=now();});
    return {mediaId:m.id,thumbMedia:thumb,width,height,sha256:m.id,size:bytes.length};
  }
  async saveComposite({postId,dataURL,bgId,caption,publishCaptionWithComposite,render}){
    // 保存拼接图 (仅模式 ⑦): 彩色背景模式调到这里直接拒绝, 绝不
    // 让一张拼接图混进彩色背景帖文的资产里。
    const post=this.store.read().posts.find(p=>p.id===postId);if(!post)throw Error('帖文不存在');
    if(resolvePublishMode(post)!=='local_composite')throw Error('彩色背景模式（④⑤）不保存本地拼接图：请先把这条帖文的发布模式改为 ⑦ 本地图片拼接，或直接按彩色背景模式排帖（不需要拼接图）。');
    if(typeof dataURL!=='string'||!dataURL.startsWith('data:image/png;base64,')||dataURL.length>55*1024*1024)throw Error('需要 40 MB 以内的 PNG 合成图');const bytes=Buffer.from(dataURL.split(',')[1],'base64');
    return this._storeCompositeBytes(postId,bytes,{bgId,caption,publishCaptionWithComposite,render});
  }
  // 恢复原图: 只清合成图字段, 原始 mediaId / 原缩略图 (origThumbMedia)
  // 不动; 已排帖的任务快照不受影响 (任务只认自己保存的 asset)。
  async clearComposite(postId){
    const post=this.store.read().posts.find(p=>p.id===postId);if(!post)throw Error('帖文不存在');
    if(!post.compositeMedia)return {cleared:false,reason:'没有已保存的合成图'};
    this.store.update('恢复原图',s=>{const p=s.posts.find(p=>p.id===postId);if(!p)return;
      delete p.compositeMedia;delete p.compositeMeta;delete p.compositeError;delete p.compositeLegacy;delete p.compositeLegacyNote;
      if(p.origThumbMedia){p.thumbMedia=p.origThumbMedia;p.thumbSource=p.mediaId||'';delete p.origThumbMedia;}else{delete p.thumbSource;}
      const orig=s.media.find(m=>m.id===p.mediaId);if(orig?.mime)p.mediaMime=orig.mime;else if(p.mediaId)delete p.mediaMime;});
    return {cleared:true};
  }
  // 发布前检查 (供 B 路 preflight / 排帖门禁调用, 不写库):
  // 彩色背景模式 ④⑤: 直接通过 —— 正文按背景样式 ID 由 Facebook
  // 渲染, 原始图片作附件; 不需要拼接图, 也不检查拼接图。历史拼接图
  // (若有) 只在返回里标记 legacyCompositeIgnored, 绝不拿它当资产。
  // 模式 ⑦: 仍按旧规则验拼接图文件 (存在/可解码/校验和一致)。
  // 有任务时以任务快照为准 (绝不因帖文后来改动换素材); 无任务时查帖文。
  // 返回 {ok, code, reason, ...} , ok=false 时调用方必须停任务并报 reason。
  checkCompositeReady({postId,job}={}){
    const s=this.store.read();
    const post=postId?s.posts.find(p=>p.id===postId):(job?s.posts.find(p=>p.id===job.post):null);
    const base={postId:post?.id||postId||'',jobId:job?.id||'',bgId:post?.bgId||job?.bgId||'',checkedAt:now(),sourceFile:'src/main/media.cjs:checkCompositeReady'};
    const fail=(code,reason,extra={})=>({ok:false,code,reason,...base,...extra});
    const mode=job?.publishMode||(post?resolvePublishMode(post):'');
    if(isBackgroundMode(mode))return {ok:true,code:'OK_BACKGROUND_MODE',...base,publishMode:mode,assetKind:'background',legacyCompositeIgnored:!!(post?.compositeMedia||job?.assetComposite),note:'彩色背景模式：正文按背景样式 ID 由 Facebook 渲染，原始图片作附件；不使用本地拼接图'+((post?.compositeMedia||job?.assetComposite)?'（历史拼接图已标记停用，不会用于发布）':'')};
    const verifyFile=(mediaId)=>{
      if(!this.exists(mediaId))return fail('COMPOSITE_FILE_MISSING','合成图文件已丢失，请重新制作合成图（不会改用原图）',{assetKind:'composite',assetMediaId:mediaId});
      try{const bytes=fs.readFileSync(this.pathFor(mediaId));const dim=imageDimensions(bytes);
        if(sha256Hex(bytes)!==mediaId)return fail('COMPOSITE_SNAPSHOT_MISMATCH','合成图文件校验和与记录不一致，已停止（不会改用原图）',{assetKind:'composite',assetMediaId:mediaId});
        return {ok:true,code:'OK',...base,assetKind:'composite',assetMediaId:mediaId,compositeSize:{...dim,sha256:mediaId,size:bytes.length}};
      }catch(e){if(e.message.includes('校验和'))throw e;return fail('COMPOSITE_UNDECODABLE','合成图无法解码：'+this.vault.redact(e.message),{assetKind:'composite',assetMediaId:mediaId});}
    };
    if(job?.assetComposite)return verifyFile(job.assetComposite);
    if(!post)return fail('POST_NOT_FOUND','帖文不存在');
    if(!post.bgId)return {ok:true,code:'OK_NO_BACKGROUND',...base,assetKind:post.mediaId?'original':'text',note:'未填背景图 ID，无需合成图'};
    if(!post.compositeMedia)return fail('BG_NO_COMPOSITE','本地图片拼接（模式 ⑦）还没生成拼接图：请先在帖文库生成拼接图再排帖（不会静默改发原图）',{bgId:post.bgId});
    return verifyFile(post.compositeMedia);
  }
  // 第 10 项合成图诊断 (结构化, 无凭据): 帖文/任务/背景匹配/加载/
  // 渲染/原始尺寸/合成尺寸/保存/任务引用素材/上传类型/核对结果。
  // V8.1.10: 增加发布模式、背景样式 ID、原始素材 ID、历史拼接标记;
  // uploadAssetType 在彩色背景模式下是 background(+original), 绝不
  // 是 composite —— 诊断里看到 composite 即说明走了错误路径。
  compositeDiagnostics({postId,jobId}={}){
    const s=this.store.read();
    const post=postId?s.posts.find(p=>p.id===postId):null;
    const job=jobId?s.jobs.find(j=>j.id===jobId):null;
    const ready=this.checkCompositeReady({postId:post?.id||job?.post,job:job||undefined});
    const bgRow=post?.bgId?s.backgrounds.find(b=>b.id===post.bgId):null;
    let bgLoaded=null;
    if(bgRow?.mediaId){try{const bytes=fs.readFileSync(this.pathFor(bgRow.mediaId));bgLoaded={ok:true,mediaId:bgRow.mediaId,...imageDimensions(bytes)};}catch(e){bgLoaded={ok:false,error:this.vault.redact(e.message)};}}
    let originalSize=null;
    if(post?.mediaId){try{const bytes=fs.readFileSync(this.pathFor(post.mediaId));originalSize={mediaId:post.mediaId,...imageDimensions(bytes)};}catch(e){originalSize={mediaId:post.mediaId,error:this.vault.redact(e.message)};}}
    const mode=job?.publishMode||(post?resolvePublishMode(post):'');
    const uploadAssetType=job?(mode==='local_composite'?'composite':isBackgroundMode(mode)?(job.assetMedia||job.originalMediaId?'background+original':'background'):(job.assetMedia?'original':'none')):(mode==='local_composite'?'composite':isBackgroundMode(mode)?(post?.mediaId?'background+original':'background'):(post?.mediaId?'original':'none'));
    return {at:now(),postId:post?.id||'',jobId:job?.id||'',bgId:post?.bgId||job?.bgId||'',bgStyleId:post?.bgId||job?.bgId||'',publishMode:mode||'',originalMediaId:post?.mediaId||job?.originalMediaId||'',
      legacyComposite:!!(post?.compositeLegacy||job?.legacyComposite),legacyCompositeNote:post?.compositeLegacyNote||job?.legacyCompositeNote||'',legacyCompositeMedia:post?.compositeMedia||'',
      bgMatched:bgRow?{id:bgRow.id,name:bgRow.name||'',category:bgRow.category||'',hasUrl:!!(bgRow.previewUrl||bgRow.url),previewUrl:bgRow.previewUrl||bgRow.url||'',suggestedInk:bgRow.suggestedInk||'auto',isValid:bgRow.isValid??null,lastVerifiedAt:bgRow.lastVerifiedAt||'',mediaId:bgRow.mediaId||''}:{found:false},
      bgLoaded,render:mode==='local_composite'?(post?.compositeMeta||null):null,originalSize,
      compositeSize:ready.compositeSize||null,saved:post?.compositeMedia?{mediaId:post.compositeMedia,thumbMedia:post.thumbMedia||''}:null,
      jobAsset:job?{assetKind:job.assetComposite&&mode==='local_composite'?'composite':(job.assetMedia?'original':'text'),assetComposite:job.assetComposite||'',assetMedia:job.assetMedia||'',assetCompositeSha256:job.assetCompositeSha256||'',publishCaptionWithComposite:job.publishCaptionWithComposite,publishMode:job.publishMode||'',bgStyleId:job.bgId||'',originalMediaId:job.originalMediaId||'',legacyComposite:!!job.legacyComposite,legacyCompositeIgnored:!!job.legacyCompositeIgnored}:null,
      uploadAssetType,
      check:ready,compositeError:post?.compositeError||'',sourceFile:'src/main/media.cjs:compositeDiagnostics'};
  }
}
module.exports={MediaService,sniff,avatarTokens,imageDimensions,decodePng,averageColorFromPng,pickInkForBackground,wrapCompositeText,compositeLayout,fontStack,FONT_STACKS,COMPOSITE_WIDTH,COMPOSITE_MAX_FONT,COMPOSITE_MIN_FONT,BG_ID_RE,enrichCatalogBackground,matchBackgroundById,normalizeBackgroundImportRow};
