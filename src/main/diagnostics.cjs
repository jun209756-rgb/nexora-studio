'use strict';
const {redactText}=require('./logger.cjs');
// V8.1.6: resource-snapshot lines for the diagnostics terminal. Only
// read-only process information is shown (memory sampled from
// process.memoryUsage / os.freemem, queue state, live context count);
// nothing here kills or closes another program's browser.
function resourceSnapshotLines(snapshot, clean = String) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const lines = ['资源快照（采样时间：' + String(snapshot.sampledAt || '未记录') + '）'];
  const mem = snapshot.memory || {};
  if (mem.freeMem != null && mem.totalMem != null) lines.push('内存：可用 ' + mem.freeMem + ' / 总计 ' + mem.totalMem + ' 字节（可用 ' + (mem.freePercent != null ? mem.freePercent + '%' : '未知') + '）');
  if (mem.rss != null) lines.push('主进程 RSS：' + mem.rss + ' 字节；堆已用 ' + (mem.heapUsed ?? '未知') + ' / 堆总量 ' + (mem.heapTotal ?? '未知'));
  const q = snapshot.queue || {};
  if (q.maxBrowsers != null) lines.push('浏览器队列：运行中 ' + (q.running ?? 0) + ' · 排队 ' + (q.waiting ?? 0) + ' · 可用名额 ' + (q.availableSlots ?? 0) + ' / 上限 ' + q.maxBrowsers);
  const b = snapshot.browsers || {};
  if (b.contexts != null) lines.push('浏览器：存活 context ' + b.contexts + ' 个（每个 context 对应一个持久化浏览器）');
  if (snapshot.warning) lines.push('警告：' + clean(String(snapshot.warningReason || '可用内存不足')));
  if (Array.isArray(snapshot.residuals) && snapshot.residuals.length) for (const r of snapshot.residuals) lines.push('残留未释放：' + clean(String(r)));
  return lines;
}
function diagnosticText({version,events=[],tasks=[],jobs=[],logs=[],resourceSnapshot=null,browserResiduals=[]},clean=String){
  // V8.1.6: 诊断导出必须脱敏——无论调用方传什么 clean 函数，这里都
  // 再过一遍 redactText（密码 / Cookie / Token / 服务账号私钥，
  // 含 private_key / refresh_token / access_token 与 PEM 私钥块）。
  // redactText 是幂等的：已遮掉的 "[已隐藏]" 不会再被改写，所以
  // 传 logger.clean 时重复脱敏也是安全的。
  const scrub=value=>{try{return redactText(String(clean(value)??''));}catch{return redactText(String(value??''));}};
  const lines=['Nexora Studio V'+version+' · 错误终端（UTC，最新在前）', '导出时间：'+new Date().toISOString(), '内容已脱敏；不包含账号凭据、Cookie 或帖文素材。',''];
  const entries=[];
  const add=(time,level,event,message)=>entries.push({time:String(time||''),level,event,message});
  for(const event of events)add(event.time,event.level,event.event,event.message);
  for(const task of tasks){
    const at=task.updated||task.created||task.steps?.at(-1)?.at;
    add(at,task.errorDetail?'error':'info','任务 '+task.id+' / '+task.type+' / '+task.status+' / 排帖 '+(task.jobId||'—'),[task.message,task.errorId?'错误编号：'+task.errorId:'',task.errorDetail].filter(Boolean).join('\n'));
    for(const step of task.steps||[])add(step.at,'info','任务 '+task.id+' / 步骤',step.label);
    for(const result of task.results||[])if(result.errorDetail)add(result.at||at,'error','任务 '+task.id+' / 单条记录 '+(result.recordId||'—')+' / '+(result.errorId||'—'),[result.message,result.errorDetail].filter(Boolean).join('\n'));
  }
  for(const job of jobs.filter(j=>j.error))add(job.updated||job.time,'error','排帖 '+job.id+' / '+job.status+' / 专页 '+job.page+' / 目标 '+job.target,job.error);
  for(const log of logs.filter(l=>['error','warn'].includes(l.level)).slice(0,50))add(log.time,log.level,'工作区日志',log.text||log.message||'');
  // Numeric timestamp compare (V8.1.4): entries without a usable time go
  // last. A string localeCompare misordered non-ISO / missing times.
  const timeValue=value=>{const t=Date.parse(value||'');return Number.isFinite(t)?t:-Infinity;};
  entries.sort((a,b)=>timeValue(b.time)-timeValue(a.time));
  for(const e of entries)lines.push('['+(e.time||'历史记录未保存时间')+'] ['+e.level+'] '+scrub(e.event)+'\n'+scrub(e.message));
  // V8.1.6: resource snapshot + unreleased-browser residuals, when the
  // caller passes them in (read-only; never kills another browser).
  const snapshot = resourceSnapshot || (browserResiduals.length ? {residuals: browserResiduals} : null);
  if (snapshot) { lines.push('', ...resourceSnapshotLines({...snapshot, residuals: [...(snapshot.residuals || []), ...browserResiduals]}, scrub)); }
  return lines.join('\n');
}
module.exports={diagnosticText,resourceSnapshotLines};
