import React,{useState,useRef,useEffect} from 'react';
import {useMuse,Button,Note} from './ui.jsx';
import { compareTimeDesc, sortRows } from './sort.mjs';

export function ErrorConsole(){
  const {runtimeLogs=[],tasks,state,run}=useMuse();
  const [onlyErrors,setOnlyErrors]=useState(false),[onlyAiVision,setOnlyAiVision]=useState(false),[search,setSearch]=useState(''),[follow,setFollow]=useState(true);
  const terminal=useRef(null);
  // V8.1.4: numeric timestamp sort, newest first; entries without a usable
  // time go last. The old String localeCompare misordered non-ISO times.
  // Copy / export already existed (diagnostics:copy / diagnostics:export);
  // the buttons below are kept, now fed by the same sorted list.
  const events=sortRows([...runtimeLogs.map((e,i)=>({...e,key:'runtime-'+i})),...(state.logs||[]).map((e,i)=>({key:'workspace-'+(e.id||i),time:e.time,level:e.level||'info',category:e.category||'',event:e.category==='ai-vision'?'AI 视觉请求记录':e.category==='account-cooldown'?'账号受限冷却':'工作区日志',message:e.text||e.message||''})),...tasks.filter(t=>t.errorDetail || ['failed','partial','needs_user'].includes(t.status)).map(t=>({key:t.id,time:t.updated||t.created||'',level:t.errorDetail||t.status==='failed'?'error':'warn',event:'任务 '+t.id+' / 排帖 '+(t.jobId||'—'),message:[t.message,t.errorDetail,...(t.results||[]).filter(x=>x.message).map(x=>x.message)].filter(Boolean).join('\n')})),...state.jobs.filter(j=>j.error).map(j=>({key:j.id,time:j.updated||j.time,level:'error',event:'排帖 '+j.id+' / '+j.status,message:j.error}))],(a,b)=>compareTimeDesc(a.time,b.time)).filter(e=>(!onlyErrors||e.level==='error')&&(!onlyAiVision||(e.category==='ai-vision'||/AI\s*视觉/i.test(String(e.event||''))||/\[AI 视觉请求\]/.test(String(e.message||''))))&&[e.event,e.message].join(' ').toLowerCase().includes(search.toLowerCase()));
  useEffect(()=>{if(follow&&terminal.current)terminal.current.scrollTop=0;},[runtimeLogs,tasks,follow]);
  return <div className="error-console"><div className="row wrap terminal-toolbar"><input aria-label="搜索错误终端" value={search} onChange={e=>setSearch(e.target.value)} placeholder="搜索步骤、任务编号或错误"/><label className="check"><input type="checkbox" checked={onlyErrors} onChange={e=>setOnlyErrors(e.target.checked)}/>仅错误</label><label className="check"><input type="checkbox" checked={onlyAiVision} onChange={e=>setOnlyAiVision(e.target.checked)}/>仅 AI 视觉</label><label className="check"><input type="checkbox" checked={follow} onChange={e=>setFollow(e.target.checked)}/>跟随最新</label><Button icon="copy" onClick={()=>run('diagnostics:copy',{},'完整诊断日志已复制，可以粘贴给我排查')}>复制完整日志</Button><Button icon="download" onClick={()=>run('diagnostics:export',{},'诊断文件已导出')}>导出诊断文件</Button></div><div className="terminal-output" ref={terminal} role="log" aria-label="错误终端" tabIndex={0}>{events.length?events.map(e=><pre key={e.key} className={'terminal-'+e.level}>[{e.time?new Date(e.time).toLocaleString():'时间未知'}] [{e.level}] {e.event}{'\n'}{e.message}</pre>):<pre>当前没有匹配的运行事件。浏览器操作、AI 视觉请求、后台异常和界面错误会自动记录在这里。</pre>}</div><Note>日志按时间从新到旧排列（本机时间）；导出保留 UTC。日志自动更新并保存在本机，重启后可查看最近记录。复制和导出会隐藏已保存的密码、令牌和邮箱；终端用于查看诊断，不执行系统命令。</Note></div>;
}
