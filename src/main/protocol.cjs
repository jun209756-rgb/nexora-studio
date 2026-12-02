'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {Readable}=require('node:stream');
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.ico':'image/x-icon','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml','.mp4':'video/mp4','.webm':'video/webm'};
const CSP="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' muse: data: blob: https://*.fbcdn.net https://fbcdn.net https://*.fbsbx.com https://fbsbx.com https://*.googleusercontent.com https://googleusercontent.com https://drive.google.com https://drive.usercontent.google.com https://raz1ner.com https://*.raz1ner.com https://proproller-5-post-background-picker.pages.dev; media-src muse: blob:; connect-src 'self' muse:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
function assetPath(url,appPath){
  if(url.hostname!=='app')throw Error('无效的资源来源');
  let requested;try{requested=decodeURIComponent(url.pathname);}catch{throw Error('无效的资源地址');}
  if(requested.includes('\0')||requested.includes('\\')||requested.split('/').includes('..'))throw Error('无效的资源路径');
  const root=path.resolve(requested.startsWith('/assets/')?path.join(appPath,'assets'):path.join(appPath,'dist','renderer'));
  const relative=requested.startsWith('/assets/')?requested.slice(8):requested==='/'?'index.html':requested.slice(1);
  const resolved=path.resolve(root,relative);
  const rel=path.relative(root,resolved);
  if(!rel||rel.startsWith('..')||path.isAbsolute(rel))throw Error('无效的资源路径');
  return resolved;
}
function rangeFor(header,size){
  if(!header)return null;
  const m=/^bytes=(\d*)-(\d*)$/.exec(header);if(!m||(!m[1]&&!m[2])||size<1)throw Error('range');
  let start=m[1]?Number(m[1]):Math.max(0,size-Number(m[2])),end=m[1]?(m[2]?Math.min(Number(m[2]),size-1):size-1):size-1;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=size||end<start||(!m[1]&&Number(m[2])===0))throw Error('range');
  return{start,end};
}
function registerProtocol({protocol,appPath,media}){
  protocol.handle('muse',async request=>{
    try{
      const u=new URL(request.url);if(u.protocol!=='muse:'||u.username||u.password||u.port||!['GET','HEAD','OPTIONS'].includes(request.method))return new Response('Forbidden',{status:403});
      const isMedia=u.hostname==='media';let filename;
      if(isMedia){const id=u.pathname.slice(1);if(!/^[a-f0-9]{64}$/.test(id))return new Response('Not found',{status:404});filename=media.pathFor(id);}
      else filename=assetPath(u,appPath);
      const st=fs.statSync(filename);if(!st.isFile())return new Response('Not found',{status:404});
      const headers={'Content-Type':MIME[path.extname(filename).toLowerCase()]||'application/octet-stream','X-Content-Type-Options':'nosniff','Cache-Control':isMedia?'private,max-age=86400':'no-cache','Content-Security-Policy':CSP,'Access-Control-Allow-Origin':'muse://app','Access-Control-Allow-Methods':'GET, HEAD, OPTIONS','Access-Control-Allow-Headers':'Range','Cross-Origin-Resource-Policy':'cross-origin','Accept-Ranges':'bytes'};
      if(request.method==='OPTIONS')return new Response(null,{status:204,headers});
      let range;try{range=rangeFor(request.headers.get('range'),st.size);}catch{return new Response(null,{status:416,headers:{...headers,'Content-Range':'bytes */'+st.size}});}
      if(range)headers['Content-Range']='bytes '+range.start+'-'+range.end+'/'+st.size;
      headers['Content-Length']=String(range?range.end-range.start+1:st.size);
      const status=range?206:200;if(request.method==='HEAD')return new Response(null,{status,headers});
      return new Response(Readable.toWeb(fs.createReadStream(filename,range||{})),{status,headers});
    }catch{return new Response('Not found',{status:404});}
  });
}
module.exports={registerProtocol,assetPath,rangeFor,CSP};
