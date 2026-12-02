'use strict';
const GOOGLE=['googleapis.com','googleusercontent.com','drive.google.com','drive.usercontent.google.com','docs.google.com','oauth2.googleapis.com'];
const IMAGES=['fbcdn.net','fbsbx.com','googleusercontent.com','drive.google.com','drive.usercontent.google.com','proproller-5-post-background-picker.pages.dev','raz1ner.com'];
function allowedURL(value,hosts){
  let u;try{u=new URL(String(value));}catch{throw Error('链接格式无效');}
  if(u.protocol!=='https:'||u.username||u.password||(u.port&&u.port!=='443')||!hosts.some(h=>u.hostname===h||u.hostname.endsWith('.'+h)))throw Error('不允许访问此链接的域名或协议');
  return u;
}
function resolveSystemFetch(){
  if(process.versions&&process.versions.electron){
    try{
      const electron=require('electron');
      if(electron?.app?.isReady?.()&&typeof electron?.net?.fetch==='function'){
        return (u,init)=>electron.net.fetch(typeof u==='string'?u:u.href,init);
      }
    }catch{}
  }
  return null;
}
function isTransientNetworkError(error){
  if(!error)return false;
  if(error.name==='AbortError')return false;
  const text=String(error.message||'')+' '+String(error.cause?.code||'')+' '+String(error.cause?.message||'')+' '+String(error.code||'');
  return /fetch failed|Redirect was cancelled|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ERR_CONNECTION|ERR_TIMED_OUT|ERR_NETWORK|ERR_PROXY|ERR_TUNNEL|socket hang up|UND_ERR/i.test(text);
}
function formatNetworkError(error){
  const detail=String(error?.cause?.code||error?.cause?.message||error?.code||error?.message||error||'network error').slice(0,180);
  const wrapped=Error('无法连接远程服务（'+detail+'），请检查网络或系统代理是否已开启。');
  wrapped.code=error?.cause?.code||error?.code||'NETWORK_ERROR';
  wrapped.cause=error;
  return wrapped;
}
async function fetchOnce(impl,url,options){
  return impl(url,options);
}
async function readResponseBytes(response,maxBytes){
  const size=Number(response.headers.get('content-length')||0);
  if(size>maxBytes){await response.body?.cancel?.().catch(()=>{});throw Error('远程文件超过大小上限');}
  if(response.body&&typeof response.body[Symbol.asyncIterator]==='function'){
    const chunks=[];let count=0;
    for await(const part of response.body){
      count+=part.length;
      if(count>maxBytes){await response.body?.cancel?.().catch(()=>{});throw Error('远程文件超过大小上限');}
      chunks.push(Buffer.from(part));
    }
    return Buffer.concat(chunks);
  }
  const buf=Buffer.from(await response.arrayBuffer());
  if(buf.length>maxBytes)throw Error('远程文件超过大小上限');
  return buf;
}
async function fetchSafe(value,{hosts,headers={},method='GET',body,timeout=30000,signal,redirects=4,maxBytes=64*1024*1024,fetchImpl}={}){
  if(!hosts?.length)throw Error('网络请求缺少明确的目标域名');
  const systemFetch=fetchImpl?null:resolveSystemFetch();
  const primaryFetch=fetchImpl||systemFetch||fetch;
  const fallbackFetch=fetchImpl?null:(systemFetch?fetch:null);
  let url=allowedURL(value,hosts),h=Object.fromEntries(new Headers(headers).entries());const original=url.origin;
  const deadline=AbortSignal.timeout(timeout);const combined=signal?AbortSignal.any([signal,deadline]):deadline;
  for(let i=0;i<=redirects;i++){
    const requestInit={method,headers:h,body,redirect:'manual',signal:combined};
    let response;
    try{
      response=await fetchOnce(primaryFetch,url,requestInit);
    }catch(firstError){
      if(signal?.aborted||deadline.aborted||!isTransientNetworkError(firstError))throw firstError;
      const canRetry=['GET','HEAD'].includes(String(method||'GET').toUpperCase());
      if(!canRetry)throw formatNetworkError(firstError);
      try{
        await new Promise(r=>setTimeout(r,450));
        response=await fetchOnce(fallbackFetch||primaryFetch,url,requestInit);
      }catch(secondError){
        if(signal?.aborted||deadline.aborted)throw secondError;
        throw formatNetworkError(secondError);
      }
    }
    if([301,302,303,307,308].includes(response.status)){
      await response.body?.cancel?.().catch(()=>{});
      if(i===redirects)throw Error('重定向次数过多');
      const location=response.headers.get('location');if(!location)throw Error('重定向缺少目标地址');
      const next=allowedURL(new URL(location,url).href,hosts);
      if(response.status===303&&method!=='HEAD'||[301,302].includes(response.status)&&method==='POST'){method='GET';body=undefined;delete h['content-type'];delete h['content-length'];}
      if(next.origin!==original){
        for(const key of Object.keys(h))if(/^(?:authorization|proxy-authorization|cookie|x-goog-api-key|x-api-key|api-key)$/i.test(key))delete h[key];
        if(body!==undefined&&body!==null&&!['GET','HEAD'].includes(method))throw Error('已阻止向其他域名重定向请求正文，请检查服务地址。');
      }
      url=next;continue;
    }
    const bytes=await readResponseBytes(response,maxBytes);
    if(!response.ok){const e=Error('远程服务返回 HTTP '+response.status+'：'+bytes.toString('utf8',0,500).replace(/<[^>]*>/g,' ').slice(0,220));e.status=response.status;e.retryAfter=response.headers.get('retry-after');e.bodyText=bytes.toString('utf8').slice(0,8192);throw e;}
    return {bytes,headers:response.headers,url:url.href,status:response.status};
  }
}
async function jsonRequest(url,options){const r=await fetchSafe(url,{maxBytes:8*1024*1024,...options});try{return JSON.parse(r.bytes.toString('utf8'));}catch{throw Error('远程服务未返回有效 JSON');}}
module.exports={GOOGLE,IMAGES,allowedURL,fetchSafe,jsonRequest};
