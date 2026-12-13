'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
// Redaction patterns, shared by the logger and by anything that formats a
// diagnostic message. Covers password / cookie / token / secret / appToken
// keys (JSON, query string and `key: value` forms), Authorization headers
// (Bearer or any other scheme) and e-mail addresses. Values are replaced,
// never logged. Normal text passes through unchanged.
const SECRET_PATTERNS=[
  // Authorization first, before the generic key pattern: handle both quoted
  // JSON values ("Bearer xxx" / "Basic xxx") and bare header values so the
  // second token is never left exposed.
  [/(authorization["']?\s*[=:]\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|(?:[A-Za-z]+\s+)?[^\s,;&}]+)/gi,'$1"[已隐藏]"'],
  [/(Bearer\s+|Basic\s+)[^\s"']+/gi,'$1[已隐藏]'],
  // V8.1.6: 服务账号私钥（PEM 块与 JSON private_key 字段）与 OAuth
  // token 字段单独遮蔽——通用 token 规则不覆盖 private_key，且 PEM
  // 块是多行文本，必须先按块整体替换，不能只遮第一行。
  [/-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g,'[私钥已隐藏]'],
  [/((?:private_key|private-key)["']?\s*[=:]\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s,;&}]+)/gi,'$1"[已隐藏]"'],
  [/((?:password|passwd|totp|access_token|refresh_token|client_secret|x-goog-api-key|api[_-]?key|app[_-]?token|session[_-]?id|set-cookie|fb_dtsg|jazoest|lsd|secret|token|cookie|authorization)["']?\s*[=:]\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s,;&}]+)/gi,'$1"[已隐藏]"'],
  [/\b((?:xs|c_user|datr|fr|sb)\s*=\s*)[^;\s"'&]+/gi,'$1[已隐藏]'],
  [/\b(?:AIza[0-9A-Za-z\-_]{20,}|gsk_[0-9A-Za-z]{20,}|EAA[A-Za-z0-9]{20,})\b/g,'[密钥已隐藏]'],
  [/((?:fill|type|pressSequentially|insertText)\s*\(\s*)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*')/gi,'$1"[输入内容已隐藏]"'],
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[邮箱已隐藏]'],
  [/([?&](?:key|token|access_token|auth|sig|signature|fb_dtsg|lsd)=)[^\s&#]+/gi,'$1[已隐藏]'],
];
function redactText(value){
  let text=String(value??'');
  for(const [pattern,replacement] of SECRET_PATTERNS)text=text.replace(pattern,replacement);
  return text.slice(0,8000);
}
// V8.1.11: 从原始异常堆栈里解析真实源码位置 (文件/行号/函数名)。
// 解决 buildDiagnosis/sourceLine 长期为 null 的老问题: 调用方不传
// sourceFile/sourceLine 时, 这里从堆栈第一帧 src/main/*.cjs 处取,
// 而不是留 null。只认本应用源码帧 (src/main/ 下), 不认 node 内部
// 或第三方帧; 解析不到返回全 null, 绝不编造。Windows 反斜杠路径
// 也归一化为 src/main/... 的正斜杠形式。
function sourceLocationFromStack(stack) {
  const text = String(stack || '');
  const frames = text.split('\n');
  for (const frame of frames) {
    const m = frame.match(/at\s+(?:async\s+)?(?:([A-Za-z_$][\w$.<>]*)\s+)?\(?([^\s()]*src[\\/]main[\\/][^():\s]+):(\d+):\d+\)?/);
    if (!m) continue;
    const file = String(m[2] || '').replace(/\\/g, '/');
    const atSrc = file.indexOf('src/main/');
    if (atSrc < 0) continue;
    const line = Number(m[3]);
    return {sourceFile: file.slice(atSrc), sourceLine: Number.isFinite(line) ? line : null, sourceFunction: m[1] || null};
  }
  return {sourceFile: null, sourceLine: null, sourceFunction: null};
}
// V8.1.6 脱敏辅助：界面与日志只允许显示 token 尾部 4 位。
// 短于 4 位或空值不返回任何原文字符；绝不用于还原完整 token。
function maskTokenTail(value){
  const s=String(value||'');
  if(!s)return '';
  if(s.length<4)return '****';
  return '****'+s.slice(-4);
}
// Structured error detail fields (V8.1.4). Every field is present in the
// logged object; anything the caller does not know is null, never invented.
// V8.1.10 (C 路, 彩色背景发布详情): publishMode / bgId /
// bgMatchResult / originalMediaId / uploadedAssetKind /
// uploadedAssetMediaId / compositeMisused / captionPostedSeparately /
// capabilityCheckResult / publishResult / publishedLink / dbWriteResult /
// postcheckResult / browserReleaseResult —— 每个彩色背景帖文任务在
// finalizePublishTaskEnd 的“彩色背景发布详情”日志里一次记全, 发布后
// 检查异常时也经 logErrorDetailed 流出; authorUnknown / articleIndex /
// matchedVia 记录 postcheck 作者判定的区分 (确实不匹配 vs 没读到)。
// bgMatchResult / capabilityCheckResult / postcheckResult 是 JSON
// 对象, 在 logErrorDetailed / buildDiagnosis 里按 JSON 字符串存,
// 不经过 String() 变成 "[object Object]"。
// V8.1.11: sourceFunction (函数名, 与 sourceFile/sourceLine 同源,
// 堆栈解析补齐)、submissionState (提交状态三态: not-submitted /
// submitted / submitted-unknown, 见 browser.cjs
// resolveSubmissionState; 绝不把未提交写成已提交)、publishStage
// (当前发布阶段, 见 browser.cjs 发布阶段机)。
const DETAIL_FIELDS=['version','errorId','taskId','jobId','phase','accountId','pageId','groupId','currentUrl','linkType','browserState','expected','actual','sourceFile','sourceLine','sourceFunction','stack','screenshot','submitted','submissionState','publishStage','linkSaved','writtenToDb','preflightDurationMs','postcheckDurationMs','finishedAt','intervalBaseAt','nextReadyAt','browserCloseResult','publishMode','bgId','bgMatchResult','originalMediaId','uploadedAssetKind','uploadedAssetMediaId','compositeMisused','captionPostedSeparately','capabilityCheckResult','publishResult','publishedLink','dbWriteResult','postcheckResult','browserReleaseResult','authorUnknown','articleIndex','matchedVia'];
const DETAIL_JSON_FIELDS=['bgMatchResult','capabilityCheckResult','postcheckResult'];
// 数值型诊断字段: 按数字写, 不经过字符串脱敏 (毫秒数与文章序号不是凭据)。
const DETAIL_NUMERIC_FIELDS=['preflightDurationMs','postcheckDurationMs','articleIndex'];
// 布尔型诊断字段: 按布尔写。
const DETAIL_BOOLEAN_FIELDS=['submitted','linkSaved','writtenToDb','compositeMisused','captionPostedSeparately','authorUnknown'];
function createLogger({directory,redact=value=>String(value),version=''}){
  fs.mkdirSync(directory,{recursive:true});
  const filename=path.join(directory,'startup.log'),recent=[];
  function clean(value){
    let text=redact(String(value??''));
    for(const prefix of [directory,os.homedir()])if(prefix&&prefix.length>3)text=text.split(prefix).join('[本地目录]');
    return redactText(text);
  }
  function write(level,event,error,detail){
    const cleanedEvent=clean(event).slice(0,120),cleanedMessage=clean(error?.stack||error?.message||error||'');
    // Noise guard: an identical entry immediately after the same one adds
    // no information (the avatar-sync and repeated UI-error floods were
    // dozens of copies of one line). Keep a single entry instead of
    // appending the same line again. Entries that differ — a different
    // task, error id or message — are still written.
    const last=recent[recent.length-1];
    if(last&&last.level===level&&last.event===cleanedEvent&&last.message===cleanedMessage)return last;
    const item={time:new Date().toISOString(),level,event:cleanedEvent,message:cleanedMessage};
    if(detail)item.detail=detail;
    recent.push(item);if(recent.length>400)recent.shift();
    try{if(fs.existsSync(filename)&&fs.statSync(filename).size>2*1024*1024){const previous=filename+'.previous';if(fs.existsSync(previous))fs.unlinkSync(previous);fs.renameSync(filename,previous);}fs.appendFileSync(filename,JSON.stringify(item)+'\n',{mode:0o600});}catch{}
    return item;
  }
  for(const file of [filename+'.previous',filename]) {
    let fd;
    try {
      const size=fs.statSync(file).size,length=Math.min(size,2*1024*1024),buffer=Buffer.alloc(length);
      fd=fs.openSync(file,'r');fs.readSync(fd,buffer,0,length,size-length);
      for(const line of buffer.toString('utf8').split(/\r?\n/).slice(-400))try{const item=JSON.parse(line);if(item.time&&item.level)recent.push({time:item.time,level:item.level,event:clean(item.event),message:clean(item.message),...(item.detail?{detail:item.detail}:{})});}catch{}
    } catch {} finally {if(fd!==undefined)fs.closeSync(fd);}
  }
  if(recent.length>400)recent.splice(0,recent.length-400);
  // Structured error record: one log line carrying the full diagnosis
  // context. Callers pass what they know; every field the task lists is
  // present, unknown ones are null. `error` may be an Error (its stack is
  // kept, redacted) or a plain message string.
  function logErrorDetailed(ctx={}){
    const error=ctx.error||null;
    const detail={};
    for(const field of DETAIL_FIELDS)detail[field]=null;
    detail.version=ctx.version||version||null;
    for(const field of ['errorId','taskId','jobId','phase','accountId','pageId','groupId','currentUrl','linkType','browserState','expected','actual','sourceFile','sourceLine','sourceFunction','screenshot','publishMode','bgId','originalMediaId','uploadedAssetKind','uploadedAssetMediaId','publishResult','publishedLink','dbWriteResult','browserReleaseResult','matchedVia','submissionState','publishStage'])if(ctx[field]!==undefined&&ctx[field]!==null&&ctx[field]!=='')detail[field]=clean(ctx[field]).slice(0,1200);
    for(const field of DETAIL_BOOLEAN_FIELDS)if(ctx[field]!==undefined&&ctx[field]!==null)detail[field]=Boolean(ctx[field]);
    // V8.1.10: JSON 对象字段按 JSON 字符串存 (不 String() 化)。
    for(const field of DETAIL_JSON_FIELDS)if(ctx[field]!==undefined&&ctx[field]!==null){const text=typeof ctx[field]==='string'?ctx[field]:JSON.stringify(ctx[field]);if(text)detail[field]=clean(text).slice(0,1200);}
    // V8.1.8: 新增的诊断字段 —— 时长按数字写; 时间戳与关闭结果按
    // 文本写 (与既有字段同一路 clean, 不改日志格式)。
    for(const field of DETAIL_NUMERIC_FIELDS)if(ctx[field]!==undefined&&ctx[field]!==null){const n=Number(ctx[field]);if(Number.isFinite(n))detail[field]=n;}
    for(const field of ['finishedAt','intervalBaseAt','nextReadyAt','browserCloseResult'])if(ctx[field]!==undefined&&ctx[field]!==null&&ctx[field]!=='')detail[field]=clean(ctx[field]).slice(0,1200);
    const stackText=clean(ctx.stack||error?.stack||'');
    detail.stack=stackText||null;
    const messageText=clean(ctx.message||error?.message||'');
    detail.message=messageText||null;
    // V8.1.11: 调用方没给源码位置时从堆栈解析补齐 (函数名/文件/行号),
    // 调用方给了的以调用方为准, 不覆盖。
    if (!detail.sourceFile || detail.sourceLine === null || !detail.sourceFunction) {
      const located = sourceLocationFromStack(ctx.stack || error?.stack || '');
      if (!detail.sourceFile && located.sourceFile) detail.sourceFile = located.sourceFile;
      if (detail.sourceLine === null && located.sourceLine !== null) detail.sourceLine = located.sourceLine;
      if (!detail.sourceFunction && located.sourceFunction) detail.sourceFunction = located.sourceFunction;
    }
    // sourceLine is a number when known; keep it numeric, not a string.
    if(ctx.sourceLine!==undefined&&ctx.sourceLine!==null&&ctx.sourceLine!==''){const n=Number(ctx.sourceLine);detail.sourceLine=Number.isFinite(n)?n:null;}
    return write(ctx.level||'error',ctx.event||'错误',JSON.stringify(detail),detail);
  }
  // V8.1.6: structured diagnosis for the failure classes the task
  // lists (same-page time conflict, concurrency overrun, browser that
  // will not close, unreleased background process, account busy,
  // pre-publish content check failure, unconfirmable link). Pure
  // builder: every field the diagnosis needs is present, unknown ones
  // are null, never invented. `logDiagnosis` writes it through the
  // logger that is passed in (logErrorDetailed when present, otherwise
  // a plain error line) — existing logger interfaces are untouched.
  const cleanDetailObj=d=>{if(!d||typeof d!=='object')return d;const out={};for(const [k,v] of Object.entries(d))out[k]=typeof v==='string'?clean(v):v;return out;};
  return{filename,clean,redact:redactText,info:(event,message='')=>write('info',event,message),warn:(event,message='')=>write('warn',event,message),error:(event,error)=>write('error',event,error),logErrorDetailed,recent:()=>recent.map(item=>({...item,event:clean(item.event),message:clean(item.message),...(item.detail?{detail:cleanDetailObj(item.detail)}:{})}))};
}
// Build the structured diagnosis detail for one failure. `ctx` carries
// what the caller knows: taskId / jobId / phase / status / reason /
// sourceFile / sourceLine / stack / accountId / pageId / groupId /
// expected / actual. Nothing is invented for unknown fields.
function buildDiagnosis(ctx = {}) {
  const detail = {};
  for (const field of DETAIL_FIELDS) detail[field] = null;
  for (const field of ['errorId','taskId','jobId','phase','accountId','pageId','groupId','currentUrl','linkType','browserState','expected','actual','sourceFile','sourceFunction','screenshot','publishMode','bgId','originalMediaId','uploadedAssetKind','uploadedAssetMediaId','publishResult','publishedLink','dbWriteResult','browserReleaseResult','matchedVia','submissionState','publishStage']) if (ctx[field] !== undefined && ctx[field] !== null && ctx[field] !== '') detail[field] = String(ctx[field]).slice(0, 1200);
  for (const field of DETAIL_BOOLEAN_FIELDS) if (ctx[field] !== undefined && ctx[field] !== null) detail[field] = Boolean(ctx[field]);
  // V8.1.10: JSON 对象字段按 JSON 字符串存 (不 String() 化)。
  for (const field of DETAIL_JSON_FIELDS) if (ctx[field] !== undefined && ctx[field] !== null) { const text = typeof ctx[field] === 'string' ? ctx[field] : JSON.stringify(ctx[field]); if (text) detail[field] = String(text).slice(0, 1200); }
  // V8.1.8: 新增诊断字段同样经 buildDiagnosis 流出 (数值按数字写)。
  for (const field of DETAIL_NUMERIC_FIELDS) if (ctx[field] !== undefined && ctx[field] !== null) { const n = Number(ctx[field]); if (Number.isFinite(n)) detail[field] = n; }
  for (const field of ['finishedAt','intervalBaseAt','nextReadyAt','browserCloseResult']) if (ctx[field] !== undefined && ctx[field] !== null && ctx[field] !== '') detail[field] = String(ctx[field]).slice(0, 1200);
  detail.stack = String(ctx.stack || ctx.error?.stack || '').slice(0, 3500) || null;
  detail.message = String(ctx.message || ctx.reason || ctx.error?.message || '').slice(0, 1200) || null;
  detail.status = ctx.status ? String(ctx.status) : null;
  detail.reason = ctx.reason ? String(ctx.reason).slice(0, 1200) : null;
  // V8.1.11: 没给源码位置时从堆栈解析补齐 (见 sourceLocationFromStack)。
  if (!detail.sourceFile || detail.sourceLine === null || !detail.sourceFunction) {
    const located = sourceLocationFromStack(ctx.stack || ctx.error?.stack || '');
    if (!detail.sourceFile && located.sourceFile) detail.sourceFile = located.sourceFile;
    if (detail.sourceLine === null && located.sourceLine !== null) detail.sourceLine = located.sourceLine;
    if (!detail.sourceFunction && located.sourceFunction) detail.sourceFunction = located.sourceFunction;
  }
  if (ctx.sourceLine !== undefined && ctx.sourceLine !== null && ctx.sourceLine !== '') { const n = Number(ctx.sourceLine); detail.sourceLine = Number.isFinite(n) ? n : null; }
  return detail;
}
// Write a structured diagnosis through any logger-like object. Returns
// the written log item (or the built detail when the logger cannot write).
function logDiagnosis(loggerLike, ctx = {}) {
  const detail = buildDiagnosis(ctx);
  const event = ctx.event || '诊断';
  if (loggerLike?.logErrorDetailed) return loggerLike.logErrorDetailed({event, ...ctx, stack: detail.stack, message: detail.message});
  if (typeof loggerLike?.error === 'function') { try { loggerLike.error(event, JSON.stringify(detail)); } catch {} return detail; }
  return detail;
}
module.exports={createLogger,redactText,maskTokenTail,DETAIL_FIELDS,DETAIL_NUMERIC_FIELDS,DETAIL_JSON_FIELDS,DETAIL_BOOLEAN_FIELDS,buildDiagnosis,logDiagnosis,sourceLocationFromStack};
