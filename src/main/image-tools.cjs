'use strict';
const path=require('node:path');
const {imageDimensions}=require('./media.cjs');
const JS_EXEC_TIMEOUT_MS=30000;
function withTimeout(promise,ms,label){
  let timer=null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label||'操作超时')),ms);if(timer.unref)timer.unref();}),
  ]).finally(()=>{if(timer)clearTimeout(timer);});
}
// Strict pixel verification: no perceptual hash alone. Reject crops, low-information
// images and translucent images, and use both mean and outlier channel differences.
// Facebook recompresses uploads to WebP, so the old strict gate (meanDiff<=3.5,
// outlier<=0.05) rejected the Page's own post: the 2026-11-28 runs logged
// meanDiff≈4.13, outlier≈0.06-0.09, maxTile≈8.3-8.7 for the correct post.
// Tier 1 is a relaxed strict pass (meanDiff<=8, outlier<=0.20, aspectDiff=0).
// Tier 2 ("near match", meanDiff<=10) is NOT a pass on its own: the caller may
// only accept it when author + target + recency + media count are all proven
// by the feed/detail scan (see browser.cjs), never from pixels alone.
const PIXEL_TIER1 = Object.freeze({meanDiff: 8, outlierFraction: 0.20});
const PIXEL_NEAR = Object.freeze({meanDiff: 10});
function compareImagePixels(left,right){
  if(!left||!right||left.isEmpty()||right.isEmpty())return {matched:false,reason:'image-decode-failed'};
  const a=left.getSize(),b=right.getSize();
  if(a.width<128||a.height<128||b.width<128||b.height<128||a.width*a.height>80e6||b.width*b.height>80e6)return {matched:false,reason:'image-size-out-of-range'};
  const aspectDiff=Math.abs(Math.log((a.width/a.height)/(b.width/b.height)));
  if(aspectDiff>0.02)return {matched:false,reason:'aspect-ratio-mismatch',aspectDiff};
  const size=256,tile=16,tiles=size/tile,tileDiff=new Float64Array(tiles*tiles),x=left.resize({width:size,height:size,quality:'best'}).toBitmap(),y=right.resize({width:size,height:size,quality:'best'}).toBitmap();
  if(x.length!==size*size*4||y.length!==x.length)return {matched:false,reason:'bitmap-size-mismatch'};
  let sum=0,sq=0,diff=0,outliers=0;
  for(let i=0;i<x.length;i+=4){
    if(x[i+3]!==255||y[i+3]!==255)return {matched:false,reason:'non-opaque-image'};
    const l=(x[i]+x[i+1]+x[i+2])/3;sum+=l;sq+=l*l;
    const pixel=i/4,tx=Math.floor((pixel%size)/tile),ty=Math.floor(pixel/size/tile);
    for(let j=0;j<3;j++){const d=Math.abs(x[i+j]-y[i+j]);diff+=d;tileDiff[ty*tiles+tx]+=d;if(d>12)outliers++;}
  }
  const n=size*size,variance=sq/n-(sum/n)**2,meanDiff=diff/(n*3),outlierFraction=outliers/(n*3);
  const maxTileMean=Math.max(...tileDiff)/(tile*tile*3);
  const tier1=variance>=100&&meanDiff<=PIXEL_TIER1.meanDiff&&outlierFraction<=PIXEL_TIER1.outlierFraction&&aspectDiff===0;
  const nearMatch=!tier1&&variance>=100&&meanDiff<=PIXEL_NEAR.meanDiff;
  const matchTier=tier1?'strict-pixel-match':nearMatch?'pixel-near-match':null;
  return {matched:tier1,nearMatch,matchTier,reason:variance<100?'low-image-variance':tier1?'strict-pixel-match':nearMatch?'pixel-near-match':'pixel-difference',meanDiff,outlierFraction,maxTileMean,variance,aspectDiff};
}
function createImageTools({BrowserWindow,nativeImage,logger}){
  const windows=new Set();
  return{
    async comparePublishedImage(local,remote){
      if(!Buffer.isBuffer(local)||!Buffer.isBuffer(remote)||local.length>40*1024*1024||remote.length>20*1024*1024)return {matched:false,reason:'image-byte-limit'};
      try{const a=nativeImage.createFromBuffer(local),b=nativeImage.createFromBuffer(remote);if(!a.isEmpty()&&!b.isEmpty())return {...compareImagePixels(a,b),decoder:'electron-native-image'};}catch{}
      // Chromium can decode WebP even when Electron nativeImage cannot. The
      // sandboxed blank renderer receives only in-memory image bytes and draws
      // both images onto a small canvas; it performs no network request.
      const mime=bytes=>bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':bytes.subarray(1,4).toString()==='PNG'?'image/png':bytes[0]===255&&bytes[1]===216?'image/jpeg':'';
      const urls=[local,remote].map(bytes=>mime(bytes)?'data:'+mime(bytes)+';base64,'+bytes.toString('base64'):'');
      if(urls.some(x=>!x)||local.length>12*1024*1024||remote.length>12*1024*1024)return {matched:false,reason:'fallback-image-format-or-size'};
      const hardenWin=w=>{
        try{
          w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
          w.webContents.on('will-navigate',(ev,url)=>{if(url!=='about:blank'&&!String(url||'').startsWith('muse://app/'))ev.preventDefault();});
          w.webContents.on('will-redirect',ev=>ev.preventDefault());
        }catch{}
        return w;
      };
      const win=hardenWin(new BrowserWindow({show:false,width:320,height:320,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,webSecurity:true}}));windows.add(win);
      try{
        await win.loadURL('about:blank');
        const decode=async urls=>Promise.all(urls.map(async url=>{const im=new Image();im.src=url;await im.decode();if(im.naturalWidth*im.naturalHeight>80e6||im.naturalWidth<128||im.naturalHeight<128)throw Error('image-size');const canvas=document.createElement('canvas');canvas.width=256;canvas.height=256;const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.imageSmoothingQuality='high';ctx.drawImage(im,0,0,256,256);const data=ctx.getImageData(0,0,256,256).data;let text='';for(let i=0;i<data.length;i+=8192)text+=String.fromCharCode(...data.subarray(i,i+8192));return {width:im.naturalWidth,height:im.naturalHeight,bitmap:btoa(text)};}));
        const decoded=await withTimeout(win.webContents.executeJavaScript('('+decode.toString()+')('+JSON.stringify(urls)+')'),JS_EXEC_TIMEOUT_MS,'图片解码超时');
        const wrap=x=>({isEmpty:()=>false,getSize:()=>({width:x.width,height:x.height}),resize:()=>({toBitmap:()=>Buffer.from(x.bitmap,'base64')})});
        return {...compareImagePixels(wrap(decoded[0]),wrap(decoded[1])),decoder:'chromium-canvas'};
      }catch{return {matched:false,reason:'chromium-image-decode-failed'};}
      finally{windows.delete(win);if(!win.isDestroyed())win.destroy();}
    },
    thumbnail(bytes){
      if(!Buffer.isBuffer(bytes)||bytes.length>40*1024*1024)throw Error('图片超过可生成预览的大小');
      let dims=null;try{dims=imageDimensions(bytes);}catch{}
      if(dims&&(dims.width>16384||dims.height>16384||dims.width*dims.height>80e6))throw Error('图片像素过大，请压缩后导入');
      const image=nativeImage.createFromBuffer(bytes);if(image.isEmpty())throw Error('无法解码图片');
      const size=image.getSize();if(size.width>16384||size.height>16384||size.width*size.height>80e6)throw Error('图片像素过大，请压缩后导入');
      const scale=Math.min(1,900/size.width,900/size.height),small=image.resize({width:Math.max(1,Math.round(size.width*scale)),height:Math.max(1,Math.round(size.height*scale)),quality:'good'});
      return small.toJPEG(85);
    },
    async videoThumbnail(id){
      if(!/^[a-f0-9]{64}$/.test(String(id)))throw Error('视频编号无效');
      const win=new BrowserWindow({show:false,width:900,height:700,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,webSecurity:true}});
      try{win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',(ev,url)=>{if(url!=='about:blank'&&!String(url||'').startsWith('muse://app/'))ev.preventDefault();});win.webContents.on('will-redirect',ev=>ev.preventDefault());}catch{}
      windows.add(win);
      try{await win.loadURL('muse://app/assets/thumbnail.html');const result=await withTimeout(win.webContents.executeJavaScript('window.makeVideoThumbnail('+JSON.stringify('muse://media/'+id)+')'),JS_EXEC_TIMEOUT_MS,'视频预览生成超时');if(typeof result!=='string'||!result.startsWith('data:image/jpeg;base64,')||result.length>20*1024*1024)throw Error('视频预览生成失败');return Buffer.from(result.slice(result.indexOf(',')+1),'base64');}
      finally{windows.delete(win);if(!win.isDestroyed())win.destroy();}
    },
    async renderComposite({bgMediaId,bottomMediaId,text,ink,fontFamily='sans',fontWeight=600,maxFontSize=72,lineHeight=1.45,paddingX=72,paddingTop=50,paddingBottom=50,bgHeight=0,width=1080}){
      // V8.1.8: 本地渲染上下合成图 (定案第 2 种: Electron 隐藏窗口开本地
      // 空白页, 页面 Canvas 画好导出 PNG)。不依赖“彩色背景帖子”插件,
      // 不把插件塞进发帖浏览器; 插件不产出图片文件, 与“上传文件”接不上。
      const safeBgId=String(bgMediaId||'');
      if(!/^[a-f0-9]{64}$/.test(safeBgId))throw Error('背景图片编号无效');
      const safeBottomId=bottomMediaId?String(bottomMediaId):'';
      if(safeBottomId&&!/^[a-f0-9]{64}$/.test(safeBottomId))throw Error('素材图片编号无效');
      const safeWidth=Math.min(4096,Math.max(100,Math.round(Number(width)||1080)));
      const safeBgHeight=Math.min(4096,Math.max(0,Math.round(Number(bgHeight)||0)));
      const safeInk=/^#[0-9a-fA-F]{3,8}$/.test(String(ink||''))?String(ink):'auto';
      const FONT_STACKS={
        sans:'-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
        serif:'Georgia, "Times New Roman", "Noto Serif CJK SC", "Microsoft YaHei", serif',
        yahei:'"Microsoft YaHei", "Noto Sans CJK SC", sans-serif'};
      const stack=FONT_STACKS[fontFamily]||FONT_STACKS.sans;
      const win=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,webSecurity:true}});
      try{win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',(ev,url)=>{if(url!=='about:blank'&&!String(url||'').startsWith('muse://app/'))ev.preventDefault();});win.webContents.on('will-redirect',ev=>ev.preventDefault());}catch{}
      windows.add(win);
      try{
        await win.loadURL('about:blank');
        const render=async p=>{
          const load=src=>new Promise((resolve,reject)=>{const im=new Image();im.onload=()=>resolve(im);im.onerror=()=>reject(new Error('图片读取失败'));im.src=src;});
          const top=await load('muse://media/'+p.bgMediaId);
          const bottom=p.bottomMediaId?await load('muse://media/'+p.bottomMediaId):null;
          const W=p.width,topH=p.bgHeight?Math.round(p.bgHeight):Math.round(W*top.naturalHeight/top.naturalWidth);
          const botH=bottom?Math.round(W*bottom.naturalHeight/bottom.naturalWidth):0;
          if(!topH||topH<100||topH+botH>9000)throw new Error('图片比例不适合上下合成，请选用更常规的图片比例。');
          const canvas=document.createElement('canvas');canvas.width=W;canvas.height=topH+botH;
          const ctx=canvas.getContext('2d');
          if(p.bgHeight){const s=Math.max(W/top.naturalWidth,topH/top.naturalHeight),dw=top.naturalWidth*s,dh=top.naturalHeight*s;ctx.drawImage(top,(W-dw)/2,(topH-dh)/2,dw,dh);}
          else ctx.drawImage(top,0,0,W,topH);
          if(bottom)ctx.drawImage(bottom,0,topH,W,botH);
          const wrap=(c,t,w)=>{const lines=[];for(const para of String(t??'').split('\n')){let line='';for(const ch of para){if(line&&c.measureText(line+ch).width>w){lines.push(line);line=ch;}else line+=ch;}lines.push(line);}return lines;};
          const missing=[];{const seen=new Set();for(const ch of String(p.text||'')){if(seen.has(ch)||ch==='\n'||ch===' '||ch==='\t')continue;seen.add(ch);try{if(!document.fonts.check(p.fontWeight+' '+p.maxFontSize+'px '+p.stack,ch))missing.push(ch);}catch{}}}
          if(missing.length)throw new Error('以下字符在当前系统字体中无法显示：'+missing.join(' ')+'。请删改这些字符或更换字体。');
          let size=Math.min(120,Math.max(20,p.maxFontSize)),lines=[];
          const maxW=W-p.paddingX*2,usable=topH-p.paddingTop-p.paddingBottom;
          while(size>=20){ctx.font=p.fontWeight+' '+size+'px '+p.stack;lines=wrap(ctx,p.text,maxW);if(lines.length*size*p.lineHeight<=usable)break;size-=2;}
          const overflow=lines.length*size*p.lineHeight>usable;
          if(overflow)throw new Error('引导语过长，当前背景放不下，请缩短文案或调小字号');
          let effInk=p.ink;
          if(effInk==='auto'||!effInk){const c=document.createElement('canvas');c.width=32;c.height=32;const x=c.getContext('2d',{willReadFrequently:true});x.drawImage(top,0,0,32,32);const d=x.getImageData(0,0,32,32).data;let r=0,g=0,b=0,n=0;for(let i=0;i<d.length;i+=4){if(d[i+3]<128)continue;r+=d[i];g+=d[i+1];b+=d[i+2];n++;}effInk=!n||(0.2126*r+0.7152*g+0.0722*b)/n<128?'#ffffff':'#1d1d1f';}
          ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle=effInk;
          ctx.shadowColor=effInk==='#ffffff'?'rgba(0,0,0,.45)':'rgba(255,255,255,.45)';ctx.shadowBlur=12;
          const lh=size*p.lineHeight,first=topH/2-(lines.length-1)*lh/2;
          lines.forEach((line,i)=>ctx.fillText(line,W/2,first+i*lh));
          return {dataURL:canvas.toDataURL('image/png'),width:W,height:topH+botH,topHeight:topH,bottomHeight:botH,fontSize:size,lines,ink:effInk,overflow:false};
        };
        return await withTimeout(win.webContents.executeJavaScript('('+render.toString()+')('+JSON.stringify({bgMediaId:safeBgId,bottomMediaId:safeBottomId,text,ink:safeInk,fontFamily,fontWeight,maxFontSize,lineHeight,paddingX,paddingTop,paddingBottom,bgHeight:safeBgHeight,width:safeWidth,stack})+')'),JS_EXEC_TIMEOUT_MS,'合成图渲染超时');
      }finally{windows.delete(win);if(!win.isDestroyed())win.destroy();}
    },
    close(){for(const win of windows)if(!win.isDestroyed())win.destroy();windows.clear();}
  };
}
module.exports={createImageTools,compareImagePixels,PIXEL_TIER1,PIXEL_NEAR};
