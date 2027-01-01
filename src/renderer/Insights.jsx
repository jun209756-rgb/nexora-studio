import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMuse, SectionHead, Card, Button, Empty, Kpi, Icon, BrandMark, Avatar, Badge, Status, Media, Field, Note, Table, IconButton, DatePicker, DateRangePresets, SmartPageSelect, SmartSelect, groupsForKind, known, number, postTitle, imageFor, hasCachedThumb } from './ui.jsx';
import { displayDate, displayDateTime, zonedDate, zonedInput } from './time.mjs';
import { compareRecords, sortRows } from './sort.mjs';
import { buildRecordsCopyTSV, computeGrowthAnalytics, isPageOnlyRecord } from './insights-engine.mjs';
import { editsForRecord } from './post-edits.mjs';
import { PostEditModal, PinCommentModal, RedPinIcon, RecordEditHistoryRow, RecordEditHistoryList, RecordPinnedCommentsRow, pinnedCommentsForRecord, stripLegacyFalsePinWarning } from './PostEditModal.jsx';
import { AutoEditConsoleCard } from './AutoEditPanel.jsx';

export function summarize(records) {
  const result={count:records.length,complete:0,fields:0,likes:0,comments:0,shares:0,completeTotal:0,total:0};
  for(const r of records){const full=['likes','comments','shares'].every(k=>known(r[k]));if(full){result.complete++;result.completeTotal+=r.likes+r.comments+r.shares}for(const key of ['likes','comments','shares'])if(known(r[key])){result[key]+=r[key];result.fields++;result.total+=r[key]}}
  result.mean=result.complete?result.completeTotal/result.complete:null;result.coverage=records.length?Math.round(result.complete/records.length*100):0;return result;
}
function aggregateBy(records,key,name){const groups=new Map();for(const r of records){const id=key(r);if(!groups.has(id))groups.set(id,{id,name:name(r),rows:[]});groups.get(id).rows.push(r)}return [...groups.values()].map(x=>({...x,...summarize(x.rows)})).sort((a,b)=>b.total-a.total);}
function recordCaption(r){if(typeof r.currentCaption==='string'&&r.currentCaption.trim())return r.currentCaption;const snap=r.contentSnapshot;if(!snap||snap.known===false)return '历史正文未留存';return snap.caption||'素材帖 · 未附加引导语';}
function recordImage(r){const c=r.contentSnapshot||{};return r.thumbMedia||c.thumbMedia||(c.mime?.startsWith('image/')?c.mediaId:'');}
function GroupBars({items}){const max=Math.max(1,...items.map(x=>x.total));return <div className="bar-list">{items.slice(0,6).map((x,i)=><div key={x.id} className="bar-row"><span className="bar-rank">{String(i+1).padStart(2,'0')}</span><div><div className="row"><strong>{x.name}</strong><span className="spacer"/><b>{x.fields?number(x.total):'—'}</b></div><div className="bar-track"><i style={{width:`${x.fields?Math.max(2,x.total/max*100):0}%`}}/></div><small>{x.count} 条发布 · {x.complete} 条三项完整</small></div></div>)}</div>;}

function isPageRecord(record, state) {
  return isPageOnlyRecord(record, state);
}

// 轻量安全的 Markdown 渲染器（支持 ## / ### 标题、表格、有序/无序列表、加粗与行内代码，不引入 dangerouslySetInnerHTML）
function renderInlineMd(text) {
  const parts = String(text || '').split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((seg, idx) => {
    if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
      return <strong key={idx}>{seg.slice(2, -2)}</strong>;
    }
    if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
      return <code key={idx} className="md-inline-code">{seg.slice(1, -1)}</code>;
    }
    return <React.Fragment key={idx}>{seg}</React.Fragment>;
  });
}

function MarkdownReport({text}) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) { i++; continue; }
    // Markdown 表格
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?[\s:-]+\|/.test(lines[i + 1].trim())) {
      const parseRow = ln => ln.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = parseRow(raw);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        body.push(parseRow(lines[i]));
        i++;
      }
      blocks.push({type: 'table', headers, body});
      continue;
    }
    // 分割线
    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push({type: 'hr'});
      i++;
      continue;
    }
    // 标题
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      blocks.push({type: 'heading', level: hMatch[1].length, text: hMatch[2]});
      i++;
      continue;
    }
    // 列表
    if (/^[-*•]\s+/.test(trimmed) || /^\d+[.、)]\s+/.test(trimmed)) {
      const ordered = /^\d+[.、)]\s+/.test(trimmed);
      const items = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (ordered && /^\d+[.、)]\s+/.test(cur)) {
          items.push(cur.replace(/^\d+[.、)]\s+/, ''));
          i++;
        } else if (!ordered && /^[-*•]\s+/.test(cur)) {
          items.push(cur.replace(/^[-*•]\s+/, ''));
          i++;
        } else break;
      }
      blocks.push({type: ordered ? 'ol' : 'ul', items});
      continue;
    }
    // 引用块
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({type: 'quote', text: qLines.join(' ')});
      continue;
    }
    blocks.push({type: 'p', text: raw});
    i++;
  }
  return <div className="report-body md-report">
    {blocks.map((b, idx) => {
      if (b.type === 'hr') return <hr key={idx} className="md-hr"/>;
      if (b.type === 'heading') {
        const cls = b.level <= 2 ? 'md-h2' : 'md-h3';
        return <h3 key={idx} className={cls}>{renderInlineMd(b.text)}</h3>;
      }
      if (b.type === 'table') {
        return <div key={idx} className="md-table-wrap">
          <table className="md-table">
            <thead><tr>{b.headers.map((h, ci) => <th key={ci}>{renderInlineMd(h)}</th>)}</tr></thead>
            <tbody>{b.body.map((row, ri) => <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{renderInlineMd(cell)}</td>)}</tr>)}</tbody>
          </table>
        </div>;
      }
      if (b.type === 'ul') return <ul key={idx} className="md-list">{b.items.map((it, li) => <li key={li}>{renderInlineMd(it)}</li>)}</ul>;
      if (b.type === 'ol') return <ol key={idx} className="md-list">{b.items.map((it, li) => <li key={li}>{renderInlineMd(it)}</li>)}</ol>;
      if (b.type === 'quote') return <blockquote key={idx} className="md-quote">{renderInlineMd(b.text)}</blockquote>;
      return <p key={idx}>{renderInlineMd(b.text)}</p>;
    })}
  </div>;
}

const AI_STRATEGY_PRESETS = [
  {
    id: 'full',
    label: '🔥 完整增长作战方案',
    prompt: '请基于当前真实发布记录与预计算统计矩阵，全面拆解：1）哪些专页去哪些小组发最能跑量（按主力放量/潜力测试/暂缓观察排兵布阵）；2）什么时间发最容易起量（给出主力黄金时段表）；3）发什么形式、什么话题、什么视觉与文案元素（如祈福/提问/口令/Emoji/纯图/视频/彩帖）最能跑；4）给我未来 7 天可直接照着排帖的作战清单。',
  },
  {
    id: 'matrix',
    label: '🎯 专页×小组排兵布阵',
    prompt: '重点分析每个专页分别在哪些小组表现最好、哪些小组表现最差。对比成员数、已采集样本数与场均点赞/评论/分享，给每个专页列出“优先放量小组名单”“小流量测试名单”“建议暂缓小组名单”以及调优理由。',
  },
  {
    id: 'elements',
    label: '✨ 爆款话题与元素拆解',
    prompt: '深度对比高互动帖文与低互动帖文：拆解到底发什么话题、什么情绪切入点、什么文案长度与互动钩子（如提问、口令回复、祝福、Emoji）、什么素材形式（图文/纯图/视频/Reels/彩帖）最能跑，并给出 8 个下一批可直接复制套用的高潜力选题方向。',
  },
  {
    id: 'timing',
    label: '⏰ 黄金时段与节奏诊断',
    prompt: '按当前工作区时区，分析不同小时段与星期的发帖表现差异，指出主力黄金发布窗口、次优补量时段与低效时段，并结合各专页当前发帖频次给出防限流且最大化自然流量的排帖时间节奏建议。',
  },
  {
    id: 'plan7d',
    label: '📅 未来 7 天排帖计划',
    prompt: '直接帮我制定一份未来 7 天可执行排帖计划：明确每天每个专页建议发到哪些小组、在什么黄金时段发、采用什么内容形态与爆款元素，并提醒哪些组合样本不足需要继续采集验证。',
  },
];

export function Overview({navigate,openModal}) {
  const{state,info}=useMuse();const pageRecords=state.records.filter(r=>isPageRecord(r,state));const stats=summarize(pageRecords);const pending=state.jobs.filter(j=>['queued','armed','paused'].includes(j.status));const upcoming=pending.slice().sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(0,5);const grouped=aggregateBy(pageRecords.filter(r=>r.target!=='@page'),r=>r.target,r=>state.groups.find(g=>g.id===r.target)?.name||r.target);
  return <><SectionHead eyebrow="INTELLIGENT SOCIAL MEDIA WORKSPACE" title="工作区概览" description="AI 智能运营工作台 · 智能发布 · 自动调度 · 素材管理 · 数据洞察。" actions={<Button variant="primary" icon="plus" onClick={()=>navigate('library')}>开始排帖</Button>}/><div className="overview-hero"><div className="hero-copy"><Badge tone="blue">NEXORA STUDIO · V{__MUSE_VERSION__}</Badge><h2>AI 智能运营工作台，<br/>让发布与洞察更高效。</h2><p>智能发布 · 自动调度 · 素材管理 · 数据洞察，<br/>让专页和小组的日常运营更有条理。</p><div className="row"><Button variant="primary" icon="upload" onClick={()=>openModal({type:'import',kind:'posts'})}>导入内容</Button><Button variant="ghost" icon="arrow" onClick={()=>navigate('pools')}>设置专页小组池</Button></div></div><div className="hero-graphic" aria-hidden="true"><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="hero-tile tile-a"><Icon name="page" size={29}/><span>专页身份</span></div><div className="hero-tile tile-b"><Icon name="library" size={30}/><span>内容素材</span></div><div className="hero-tile tile-c"><Icon name="groups" size={30}/><span>小组发布</span></div><div className="hero-center"><BrandMark size={48}/><span>NEXORA</span></div><div className="hero-pill"><span className="green-dot"/>本地保存 · 随时整理</div></div></div><div className="kpi-grid"><Kpi label="内容素材" value={number(state.posts.length)} sub={`${state.posts.filter(hasCachedThumb).length} 条已有缩略图`} icon="library" color="blue"/><Kpi label="专页与小组" value={number(state.pages.length)} sub={`管理 ${state.groups.length} 个小组`} icon="page" color="purple"/><Kpi label="待发布排帖" value={number(pending.length)} sub={`${state.jobs.filter(j=>j.status==='armed').length} 条已启动`} icon="calendar" color="orange"/><Kpi label="已知互动" value={stats.fields?number(stats.total):'—'} sub={`${stats.complete} / ${stats.count} 条三项数据完整`} icon="chart" color="green"/></div><div className="two-col"><Card title="接下来的排帖" description={`计划时间 · ${state.settings.timezone}`} actions={<Button variant="small ghost" icon="arrow" onClick={()=>navigate('schedule')}>全部排帖</Button>}>{upcoming.length?<div className="upcoming-list">{upcoming.map(j=><div className="upcoming-item" key={j.id}><div className="upcoming-date"><Icon name="clock"/><strong>{displayDate(j.time,state.settings.timezone)}</strong></div><div className="upcoming-copy"><strong className="clamp1">{j.caption||'素材帖 · 无引导语'}</strong><small>{state.pages.find(p=>p.id===j.page)?.name||j.page} · {j.target==='@page'?'专页主页':state.groups.find(g=>g.id===j.target)?.name||j.target}</small></div><Status value={j.status}/></div>)}</div>:<Empty compact icon="calendar" title="还没有安排下一次发布" description="选择几条内容，为它们安排好专页和小组。" action={<Button variant="small" onClick={()=>navigate('library')}>前往帖文库</Button>}/>}</Card><Card title="小组互动概览" description="按已知点赞、评论和分享合计排列" actions={<Button variant="small ghost" icon="arrow" onClick={()=>navigate('analytics')}>查看分析</Button>}>{grouped.some(g=>g.fields)?<GroupBars items={grouped}/>:<Empty compact icon="chart" title="让真实数据告诉你方向" description="回填发布链接，再用指定账号采集互动数据。" action={<Button variant="small" onClick={()=>navigate('records')}>前往发布记录与采集</Button>}/>}</Card></div>{!state.pages.length&&<div className="onboarding-strip"><Icon name="shield" size={24}/><div><strong>从旧版迁移？</strong><p>在配置中心导入备份或数据库，原文件会保留。</p></div><span className="spacer"/><Button onClick={()=>navigate('config')}>打开配置中心</Button></div>}</>;
}

function inPeriod(published,period,zone,customDate=''){
  if(period==='all')return true;
  if(!published)return false;
  if(period==='today'||period==='yesterday'||period==='date'){
    const pubDay=zonedDate(published,zone);
    if(!pubDay)return false;
    if(period==='today')return pubDay===zonedDate(new Date().toISOString(),zone);
    if(period==='yesterday')return pubDay===zonedDate(new Date(Date.now()-86400000).toISOString(),zone);
    if(period==='date')return customDate?pubDay===customDate:true;
  }
  return new Date(published).getTime()>=Date.now()-Number(period)*86400000;
}

const RECORDS_FILTER_KEY='nexora-records-filter-v1';
const COLLECT_CONSOLE_OPEN_KEY='nexora-collect-console-open-v1';
const RECORD_PERIOD_OPTIONS=[
  {value:'all',label:'所有发布时间'},
  {value:'today',label:'今天'},
  {value:'yesterday',label:'昨天'},
  {value:'3',label:'最近 3 天'},
  {value:'7',label:'最近 7 天'},
  {value:'15',label:'最近 15 天'},
  {value:'30',label:'最近 30 天'},
  {value:'90',label:'最近 90 天'},
  {value:'date',label:'指定发帖日期…'},
];
const RECORD_SORT_OPTIONS=[
  {value:'published-desc',label:'发布时间最新在前'},
  {value:'published-asc',label:'发布时间最早在前'},
  {value:'likes-desc',label:'点赞多在前'},
  {value:'likes-asc',label:'点赞少在前'},
  {value:'comments-desc',label:'评论多在前'},
  {value:'comments-asc',label:'评论少在前'},
  {value:'shares-desc',label:'分享多在前'},
  {value:'shares-asc',label:'分享少在前'},
  {value:'total-desc',label:'总互动多在前'},
  {value:'total-asc',label:'总互动少在前'},
  {value:'captured-desc',label:'数据更新最新在前'},
  {value:'captured-asc',label:'数据更新最早在前'},
];
function loadRecordsFilter(){
  try{
    const raw=JSON.parse(localStorage.getItem(RECORDS_FILTER_KEY)||'{}');
    return {
      page:typeof raw.page==='string'?raw.page:'',
      period:['all','today','yesterday','3','7','15','30','90','date'].includes(raw.period)?raw.period:'all',
      customDate:typeof raw.customDate==='string'?raw.customDate:'',
      onlyEdited:raw.onlyEdited===true,
      sort:typeof raw.sort==='string'&&raw.sort?raw.sort:'published-desc',
    };
  }catch{return {page:'',period:'all',customDate:'',onlyEdited:false,sort:'published-desc'};}
}

export function RecordsView({collect=false,query='',openModal,navigate}) {
  const{state,tasks,run,notify}=useMuse();
  const initialFilter=useMemo(()=>loadRecordsFilter(),[]);
  const[page,setPage]=useState(initialFilter.page);const[scope,setScope]=useState('current');const[period,setPeriod]=useState(initialFilter.period);const[customDate,setCustomDate]=useState(initialFilter.customDate);const[onlyEdited,setOnlyEdited]=useState(initialFilter.onlyEdited);const[sort,setSort]=useState(initialFilter.sort);
  const[collectConsoleOpen,setCollectConsoleOpen]=useState(()=>{try{const v=localStorage.getItem(COLLECT_CONSOLE_OPEN_KEY);return v==null?true:v==='1';}catch{return true;}});
  useEffect(()=>{try{localStorage.setItem(COLLECT_CONSOLE_OPEN_KEY,collectConsoleOpen?'1':'0');}catch{}},[collectConsoleOpen]);
  useEffect(()=>{
    try{localStorage.setItem(RECORDS_FILTER_KEY,JSON.stringify({page,period,customDate,onlyEdited,sort}));}catch{}
  },[page,period,customDate,onlyEdited,sort]);
  useEffect(()=>{
    if(page&&(state.pages||[]).length>0&&!(state.pages||[]).some(p=>p.id===page)){
      setPage('');
    }
  },[page,state.pages]);
  const[selectedIds,setSelectedIds]=useState([]);
  const[editTargets,setEditTargets]=useState(null);
  const[editModalTab,setEditModalTab]=useState('manual');
  const[pinTarget,setPinTarget]=useState(null);
  const[hideAllEditHistory,setHideAllEditHistory]=useState(false);
  const[hideAllEditSeq,setHideAllEditSeq]=useState(0);
  const toggleHideAllEditHistory=()=>{setHideAllEditHistory(v=>!v);setHideAllEditSeq(n=>n+1);};

  // V8.1.79: 采集账号支持多选并显示头像，与 settings.collectAccounts 同步（不因后台刷新重置）
  const savedCollectors=useMemo(()=>{
    const valid=new Set((state.accounts||[]).map(a=>a.id));
    const arr=Array.isArray(state.settings.collectAccounts)&&state.settings.collectAccounts.length
      ?state.settings.collectAccounts
      :(state.settings.collector?[state.settings.collector]:[]);
    return [...new Set(arr.filter(id=>valid.has(id)))];
  },[state.accounts,state.settings.collectAccounts,state.settings.collector]);
  const savedCollectorsSig=savedCollectors.join(',');
  const lastCollectorsSigRef=useRef(savedCollectorsSig);
  const[collectors,setCollectors]=useState(savedCollectors);
  useEffect(()=>{
    if(savedCollectorsSig!==lastCollectorsSigRef.current){
      lastCollectorsSigRef.current=savedCollectorsSig;
      setCollectors(savedCollectors);
    }
  },[savedCollectorsSig,savedCollectors]);

  const updateCollectors=next=>{
    const clean=[...new Set(next.filter(Boolean))];
    setCollectors(clean);
    lastCollectorsSigRef.current=clean.join(',');
    run('settings:save',{patch:{collectAccounts:clean,collector:clean[0]||''}});
  };
  const toggleCollector=id=>{
    updateCollectors(collectors.includes(id)?collectors.filter(x=>x!==id):[...collectors,id]);
  };
  // V8.1.95: 按账号分组快速多选采集账号（点击整组勾选/取消，与单选账号联动）
  const collectorGroupItems=useMemo(()=>{
    const accounts=state.accounts||[];
    const groupNames=groupsForKind(state,'accounts');
    const items=[];
    for(const name of groupNames){
      const ids=accounts.filter(a=>String(a.group||'').trim()===name).map(a=>a.id);
      if(ids.length)items.push({key:name,label:name,ids});
    }
    const ungroupedIds=accounts.filter(a=>!String(a.group||'').trim()).map(a=>a.id);
    if(ungroupedIds.length&&items.length>0)items.push({key:'__ungrouped__',label:'未分组',ids:ungroupedIds});
    return items;
  },[state]);
  const toggleCollectorGroup=ids=>{
    if(!ids.length)return;
    const allIn=ids.every(id=>collectors.includes(id));
    if(allIn)updateCollectors(collectors.filter(id=>!ids.includes(id)));
    else updateCollectors([...collectors,...ids]);
  };

  // V8.1.11 (P2-6): 帖文缩略图尺寸 小 80 / 中 120 / 大 160，默认中图，选择记在本地。
  const THUMB_SIZES={small:80,medium:120,large:160};
  const[thumbSize,setThumbSize]=useState(()=>{try{const v=localStorage.getItem('muse-publish-thumb-size');return THUMB_SIZES[v]?v:'medium'}catch{return 'medium'}});
  useEffect(()=>{try{localStorage.setItem('muse-publish-thumb-size',thumbSize)}catch{}},[thumbSize]);
  const thumbPx=THUMB_SIZES[thumbSize];
  const collectSilent=state.settings.collectSilent===true;
  const autoCollectEnabled=state.settings.autoCollectEnabled===true;
  const autoCollectIntervalMinutes=Number(state.settings.autoCollectIntervalMinutes)||60;
  const autoCollectDays=Number(state.settings.autoCollectDays)||7;
  const[autoIvInput,setAutoIvInput]=useState(()=>String(autoCollectIntervalMinutes));
  useEffect(()=>{setAutoIvInput(String(autoCollectIntervalMinutes));},[autoCollectIntervalMinutes]);
  const saveAutoCollectMinutes=raw=>{
    const n=Math.round(Number(raw));
    if(!Number.isFinite(n)||n<5){setAutoIvInput(String(autoCollectIntervalMinutes));return;}
    const clamped=Math.min(1440,Math.max(5,n));
    setAutoIvInput(String(clamped));
    if(clamped!==autoCollectIntervalMinutes){
      run('settings:save',{patch:{autoCollectIntervalMinutes:clamped}},`自动采集频率已设为每 ${clamped} 分钟`);
    }
  };

  const pageRecords=state.records.filter(r=>isPageRecord(r,state));
  const editedRecordIdSet=useMemo(()=>new Set((state.postEdits||[]).filter(Boolean).map(e=>String(e.recordId))),[state.postEdits]);
  const pageRecordCounts=useMemo(()=>{
    const map={};
    for(const r of pageRecords){if(r.page)map[r.page]=(map[r.page]||0)+1;}
    return map;
  },[pageRecords]);
  const rows=sortRows(
    pageRecords
      .filter(r=>!page||r.page===page)
      .filter(r=>inPeriod(r.published,period,state.settings.timezone,customDate))
      .filter(r=>!onlyEdited||editedRecordIdSet.has(String(r.id)))
      .filter(r=>[r.link,recordCaption(r),state.pages.find(p=>p.id===r.page)?.name,state.groups.find(g=>g.id===r.target)?.name].join(' ').toLowerCase().includes(query.toLowerCase())),
    (a,b)=>compareRecords(a,b,sort)
  );const stats=summarize(rows);const selected=scope==='all'?pageRecords:scope==='pending'?pageRecords.filter(r=>!['likes','comments','shares'].every(k=>known(r[k]))):rows;
  const activeCollectTasks=tasks.filter(t=>['metrics','collect'].includes(t.type)&&['running','queued'].includes(t.status));
  const activeEditTasks=tasks.filter(t=>t.type==='edit-post'&&['running','queued'].includes(t.status));
  const activePinTasks=tasks.filter(t=>t.type==='pin-comment'&&['running','queued'].includes(t.status));
  const activeCollectTask=activeCollectTasks[0]||null;
  const collecting=activeCollectTasks.length>0;
  const checkedRows=rows.filter(r=>selectedIds.includes(r.id));
  const allRowsChecked=rows.length>0&&rows.every(r=>selectedIds.includes(r.id));
  const toggleRowCheck=id=>setSelectedIds(prev=>prev.includes(id)?prev.filter(x=>x!==id):[...prev,id]);
  const toggleAllRows=checked=>setSelectedIds(prev=>checked?[...new Set([...prev,...rows.map(r=>r.id)])]:prev.filter(id=>!rows.some(r=>r.id===id)));
  const resolveCollectorIds=(recList=[])=>{
    if(collectors.length)return collectors;
    const allAccounts=state.accounts||[];
    const healthy=a=>a&&a.cooldown!==true&&a.status!=='account_restricted'&&a.status!=='disabled'&&a.status!=='banned';
    const pageIds=[...new Set((recList||[]).map(r=>String(r?.page||'')).filter(Boolean))];
    if(pageIds.length){
      const boundSet=new Set((state.bindings||[]).filter(b=>pageIds.includes(String(b.page))).map(b=>b.account));
      const boundHealthy=allAccounts.filter(a=>boundSet.has(a.id)&&healthy(a));
      const verifiedBound=boundHealthy.filter(a=>a.status==='verified');
      if(verifiedBound.length)return verifiedBound.map(a=>a.id);
      if(boundHealthy.length)return boundHealthy.map(a=>a.id);
    }
    const verifiedAny=allAccounts.filter(a=>healthy(a)&&a.status==='verified');
    if(verifiedAny.length)return [verifiedAny[0].id];
    const healthyAny=allAccounts.filter(healthy);
    if(healthyAny.length)return [healthyAny[0].id];
    return allAccounts.length?[allAccounts[0].id]:[];
  };
  const start=ids=>{
    const recObjs=(ids||[]).map(id=>state.records.find(r=>r.id===id)).filter(Boolean);
    const accIds=resolveCollectorIds(recObjs);
    if(!accIds.length){notify('请先勾选至少一个用于采集的 Facebook 账号。','error');return;}
    const autoPicked=!collectors.length;
    const msg=ids.length===1
      ?`正在刷新该条帖文最新观看、点赞、评论与分享数据…`
      :`已启动${autoPicked?'（自动匹配专页账号）':''} ${accIds.length} 个账号${collectSilent?'后台静默':''}采集（共 ${ids.length} 条）`;
    run('collect:start',{accountId:accIds[0],accountIds:accIds,recordIds:ids,options:{range:period,silent:collectSilent}},msg);
  };
  const forceStopCollect=()=>{for(const t of activeCollectTasks)run('tasks:cancel',{id:t.id||t.taskId,force:true},'已强制暂停采集任务');};
  // V8.1.34: 一键复制采集结果（9 列：帖文缩略图、引导语、专页头像、专页名字、发布时间、点赞、评论、分享、帖文链接）
  const copyRecordsResult=(onlyCollected=false)=>{
    const targetRows=onlyCollected?rows.filter(r=>['likes','comments','shares'].some(k=>known(r[k]))):rows;
    if(!targetRows.length){notify(onlyCollected?'当前筛选结果中没有已采集互动的记录':'当前列表没有可复制的发布记录','warn');return;}
    const {tsv,rowCount}=buildRecordsCopyTSV(targetRows,state,{timezone:state.settings.timezone,formatTime:iso=>displayDateTime(iso,state.settings.timezone)});
    run('clipboard:copy',{text:tsv},`已一键复制 ${rowCount} 条采集结果（含 =IMAGE() 缩略图与专页头像，可直接粘贴进 Google 表格 / Excel）`);
  };
  const pinnedBadgeFor=r=>{
    const pins=pinnedCommentsForRecord(r);
    if(pins.length>0){
      const latest=pins[pins.length-1];
      if(r.target&&r.target!=='@page'&&r.pinnedCommentStatus==='commented_not_pinned'){
        return <Badge tone="orange" title={latest.text||''}>💬 已留评{pins.length>1?`（${pins.length} 条）`:''}</Badge>;
      }
      return <Badge tone="green" title={latest.text||''}>📌 已置顶留言{pins.length>1?`（${pins.length} 条）`:''}</Badge>;
    }
    if(!r?.pinnedCommentText&&!r?.pinnedCommentStatus)return null;
    if(r.pinnedCommentStatus==='failed')return <Badge tone="red" title={stripLegacyFalsePinWarning(r.pinnedCommentError)}>⚠️ 留评失败</Badge>;
    if(r.pinnedCommentStatus==='skipped_pending_approval')return <Badge title={r.pinnedCommentError||''}>⏳ 待审核未留评</Badge>;
    return null;
  };
  return <><SectionHead eyebrow="RECORDS & DATA COLLECTION" title="发布记录与采集" description="仅展示并只采集专页发帖（个人号养号不纳入），支持多账号头像选择、后台静默定时采集，以及单条/批量手动与随机改帖。" actions={<><Button icon="copy" disabled={!rows.length} onClick={()=>copyRecordsResult(false)}>一键复制采集结果（{rows.length} 条）</Button><Button icon="download" onClick={()=>run('records:export')}>导出发布记录</Button><Button icon="link" variant="primary" onClick={()=>openModal({type:'record'})}>回填发布链接</Button></>}/>
  <section className={`collection-console ${collectConsoleOpen?'':'collapsed'}`}>
    <div className="row wrap" style={{gap:12,alignItems:'center'}}>
      <div className="collection-heading" style={{flex:'1 1 280px'}}>
        <span><Icon name="refresh" size={24}/></span>
        <div className="stack" style={{gap:3}}>
          <div className="eyebrow">MULTI-ACCOUNT & AUTO COLLECTION</div>
          <h2>专页发帖浏览器采集（支持多账号 · 静默无弹窗 · 定时自动采集）</h2>
          {!collectConsoleOpen&&(
            <div className="collect-collapsed-summary">
              <Badge tone={collectors.length?'blue':''}>已选 {collectors.length} 个采集账号</Badge>
              <Badge tone={collectSilent?'green':''}>{collectSilent?'🔇 静默无弹窗':'🪟 显示窗口'}</Badge>
              <Badge tone={autoCollectEnabled?'green':''}>{autoCollectEnabled?`⏰ 自动每 ${autoCollectIntervalMinutes} 分钟 · 最近 ${autoCollectDays} 天`:'定时采集未开启'}</Badge>
              {autoCollectEnabled&&(state.settings.autoCollectLastCompletedAt||state.settings.autoCollectLastRunAt)&&<small className="muted">上次采集：{displayDateTime(state.settings.autoCollectLastCompletedAt||state.settings.autoCollectLastRunAt,state.settings.timezone)}</small>}
            </div>
          )}
        </div>
      </div>
      <div className="row wrap" style={{gap:8,alignItems:'center'}}>
        <select aria-label="选择采集范围" value={scope} disabled={collecting} onChange={e=>setScope(e.target.value)} style={{minWidth:180}}>
          <option value="current">当前筛选 · {rows.length} 条</option>
          <option value="all">全部专页记录 · {pageRecords.length} 条</option>
          <option value="pending">全部待采集 / 待补齐</option>
        </select>
        {collecting
          ?<Button icon="stop" variant="danger-solid" onClick={forceStopCollect}>强制暂停采集</Button>
          :<Button icon="play" variant="primary" disabled={!selected.length||!state.accounts.length} onClick={()=>start(selected.map(r=>r.id))}>{`一键采集 ${selected.length} 条`}</Button>}
        <Button variant="small ghost" onClick={()=>navigate('accounts')}>账号管理</Button>
        <Button variant="small" icon={collectConsoleOpen?'chevron':'settings'} onClick={()=>setCollectConsoleOpen(v=>!v)}>
          {collectConsoleOpen?'收起采集面板':'展开采集设置'}
        </Button>
      </div>
    </div>

    {collectConsoleOpen&&<>
      {/* ① 多选采集账号（支持按账号分组快选 + 带头像，任一账号登出/异常自动切号） */}
      <div className="stack" style={{gap:6}}>
        <div className="row wrap" style={{gap:8,alignItems:'center'}}>
          <strong style={{fontSize:13}}>① 选择采集账号（支持分组与多选轮询，已选 {collectors.length} 个）</strong>
          <Button variant="small ghost" disabled={collecting||!state.accounts.length} onClick={()=>updateCollectors(state.accounts.map(a=>a.id))}>全选</Button>
          {collectors.length>0&&<Button variant="small ghost" disabled={collecting} onClick={()=>updateCollectors([])}>清空</Button>}
          {collectors.length===1&&<Button variant="small ghost" onClick={()=>run('accounts:login',{id:collectors[0]},'已启动账号验证')}>验证所选账号</Button>}
          <small className="muted">若某账号登出或异常，软件将自动切换其他正常账号继续采集</small>
        </div>
        {collectorGroupItems.length>0&&(
          <div className="collect-group-bar" role="group" aria-label="按账号分组选择采集账号">
            <small className="muted">按账号分组：</small>
            {collectorGroupItems.map(g=>{
              const pickedCount=g.ids.filter(id=>collectors.includes(id)).length;
              const allOn=pickedCount===g.ids.length;
              const partialOn=pickedCount>0&&!allOn;
              return <button key={g.key} type="button" disabled={collecting} className={`collect-group-chip ${allOn?'on':partialOn?'partial':''}`} onClick={()=>toggleCollectorGroup(g.ids)} title={allOn?`点击取消勾选「${g.label}」全部 ${g.ids.length} 个账号`:`点击一键勾选「${g.label}」全部 ${g.ids.length} 个账号`}>
                <span>📁 {g.label}</span>
                <small>({pickedCount}/{g.ids.length})</small>
              </button>;
            })}
          </div>
        )}
        {state.accounts.length
          ?<div className="collect-acc-grid">
            {state.accounts.map(a=>{
              const picked=collectors.includes(a.id);
              const cool=a.cooldown===true||a.status==='account_restricted';
              return <button key={a.id} type="button" disabled={collecting} className={`collect-acc-chip ${picked?'on':''} ${cool?'cool':''}`} onClick={()=>toggleCollector(a.id)}>
                <input type="checkbox" readOnly checked={picked} tabIndex={-1}/>
                <Avatar entity={a} size={24}/>
                <span className="collect-acc-name">{a.name||a.email||a.id}</span>
                {cool&&<Badge tone="orange">受限</Badge>}
              </button>;
            })}
          </div>
          :<small className="muted">还没有可用 Facebook 账号，请先到「账号管理」添加并登录。</small>}
      </div>

      {/* ② 静默无弹窗（仅采集生效） + 自动定时采集最近 N 天 */}
      <div className="collect-auto-bar">
        <label className="check" title="仅对互动采集生效，不影响改帖和发帖的浏览器窗口设置">
          <input type="checkbox" checked={collectSilent} onChange={e=>run('settings:save',{patch:{collectSilent:e.target.checked}},e.target.checked?'已开启静默采集：仅采集时不弹出浏览器窗口（不影响改帖和发帖）':'已关闭静默采集：采集时显示浏览器窗口')}/>
          <span><strong>🔇 静默采集（仅对采集生效，不弹窗口）</strong></span>
        </label>
        <span className="collect-divider"/>
        <label className="check">
          <input type="checkbox" checked={autoCollectEnabled} onChange={e=>run('settings:save',{patch:{autoCollectEnabled:e.target.checked}},e.target.checked?'已开启自动定时采集':'已关闭自动定时采集')}/>
          <span><strong>⏰ 自动定时采集</strong></span>
        </label>
        <div className="row wrap" style={{gap:6,alignItems:'center'}}>
          <small className="muted">频率：每</small>
          <input
            type="number"
            min={5}
            max={1440}
            step={1}
            aria-label="自动采集间隔（分钟）"
            className="collect-freq-input"
            value={autoIvInput}
            onChange={e=>setAutoIvInput(e.target.value)}
            onBlur={()=>saveAutoCollectMinutes(autoIvInput)}
            onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();saveAutoCollectMinutes(autoIvInput);}}}
          />
          <small className="muted">分钟 · 自动采集最近</small>
          <select aria-label="自动采集天数范围" style={{width:116}} value={String(autoCollectDays)} onChange={e=>run('settings:save',{patch:{autoCollectDays:Number(e.target.value)||7}})}>
            <option value="1">今天（1 天）</option>
            <option value="3">最近 3 天</option>
            <option value="7">最近 7 天</option>
            <option value="15">最近 15 天</option>
            <option value="30">最近 30 天</option>
            <option value="60">最近 60 天</option>
          </select>
          <small className="muted">发布的帖文（含全部改帖记录，实时同步至帖文下方逐轮增长卡片）</small>
        </div>
        {autoCollectEnabled&&(state.settings.autoCollectLastCompletedAt||state.settings.autoCollectLastRunAt)&&<small className="muted">上次自动采集：{displayDateTime(state.settings.autoCollectLastCompletedAt||state.settings.autoCollectLastRunAt,state.settings.timezone)}</small>}
      </div>
    </>}

    {/* 仅在任务真正运行/排队时显示极简 1 行进度，完成后自动收起不占地方 */}
    {(activeCollectTasks.length>0||activeEditTasks.length>0||activePinTasks.length>0)&&<div className="collect-live-pill">
      {activeCollectTasks.length>0&&<span>🔄 正在采集中：{activeCollectTasks.reduce((s,t)=>s+(t.completed||0),0)} / {activeCollectTasks.reduce((s,t)=>s+(t.total||0),0)} · {activeCollectTask?.currentStep||activeCollectTask?.message||'读取互动数据…'}</span>}
      {activeEditTasks.length>0&&<span>✏️ 正在改帖（{activeEditTasks.length} 条）：{activeEditTasks[0]?.currentStep||activeEditTasks[0]?.message||'执行中…'}</span>}
      {activePinTasks.length>0&&<span>📌 正在置顶留言（{activePinTasks.length} 条）：{activePinTasks[0]?.currentStep||activePinTasks[0]?.message||'执行中…'}</span>}
    </div>}
  </section>
  <AutoEditConsoleCard selectedRecords={checkedRows}/>
  <div className="kpi-grid small-kpis"><div className="mini-kpi"><span>当前列表</span><strong>{stats.count}<small>条链接</small></strong></div><div className="mini-kpi"><span>三项完整</span><strong>{stats.complete}<small>条</small></strong></div><div className="mini-kpi"><span>待补数据</span><strong>{stats.count-stats.complete}<small>条</small></strong></div><div className="mini-kpi"><span>完整覆盖率</span><strong>{stats.count?stats.coverage+'%':'—'}</strong></div></div><Card><div className="toolbar pad"><SmartPageSelect pages={state.pages} value={page} onChange={setPage} counts={pageRecordCounts} totalCount={pageRecords.length} allLabel="全部专页" ariaLabel="筛选发布记录专页"/><SmartSelect variant="filter" icon="clock" highlightActive defaultValue="all" ariaLabel="筛选发布时间" value={period} options={RECORD_PERIOD_OPTIONS} onChange={v=>{setPeriod(v);if(v==='date'&&!customDate)setCustomDate(zonedDate(new Date().toISOString(),state.settings.timezone));}}/>{period==='date'&&<DatePicker value={customDate} onChange={setCustomDate} timezone={state.settings.timezone} placeholder="选择发帖日期" ariaLabel="指定发帖日期"/>}<SmartSelect variant="filter" icon="sort" highlightActive defaultValue="published-desc" ariaLabel="排序" value={sort} options={RECORD_SORT_OPTIONS} onChange={setSort}/><label className={`eo-silent-pill ${onlyEdited?'on':''}`} title="只显示包含已改或待改计划的帖文"><input type="checkbox" checked={onlyEdited} onChange={e=>setOnlyEdited(e.target.checked)}/><span>仅看有改帖 ({editedRecordIdSet.size})</span></label><span className="spacer"/><Button variant="small ghost" onClick={toggleHideAllEditHistory}>{hideAllEditHistory?'全部显示改帖卡片':'隐藏改帖卡片'}</Button><Button icon="copy" variant="small" disabled={!rows.length} title="复制：帖文缩略图(=IMAGE)、引导语、专页头像(=IMAGE)、专页名字、发布时间、点赞、评论、分享、帖文链接" onClick={()=>copyRecordsResult(false)}>复制表格 ({rows.length})</Button><Button icon="copy" variant="small ghost" disabled={!rows.some(r=>['likes','comments','shares'].some(k=>known(r[k])))} onClick={()=>copyRecordsResult(true)}>仅复制已采集</Button><span className="row nowrap"><small>缩略图尺寸</small>{[['small','小'],['medium','中'],['large','大']].map(([v,label])=><Button key={v} variant={thumbSize===v?'small':'small ghost'} onClick={()=>setThumbSize(v)}>{label}</Button>)}</span></div>
  {rows.length>0&&<div className="row wrap pe-batch-bar">
    <label className="check"><input type="checkbox" checked={allRowsChecked} onChange={e=>toggleAllRows(e.target.checked)}/>全选当前列表</label>
    <small className="muted">{checkedRows.length?`已勾选 ${checkedRows.length} 条帖文`:'勾选多条帖文可批量统一改帖或安排多轮随机改帖'}</small>
    <Button variant="small primary" icon="edit" disabled={!checkedRows.length} onClick={()=>{setEditModalTab('manual');setEditTargets(checkedRows);}}>批量改帖{checkedRows.length?`（${checkedRows.length} 条）`:''}</Button>
    <Button variant="small" icon="spark" disabled={!checkedRows.length} onClick={()=>{setEditModalTab('auto');setEditTargets(checkedRows);}}>🎲 批量随机改帖{checkedRows.length?`（${checkedRows.length} 条）`:''}</Button>
    {checkedRows.length>0&&<>
      <Button variant="small" icon="refresh" disabled={collecting||!state.accounts.length} onClick={()=>start(checkedRows.map(r=>r.id))}>采集所选 ({checkedRows.length})</Button>
      <Button variant="small ghost" onClick={()=>setSelectedIds([])}>清空勾选</Button>
    </>}
  </div>}
  <Note>统计口径：点赞 = 全部表情反应合计（Facebook reaction_count），不是单独的 Like 数量；此处仅统计并采集专页发布记录。每条贴文链接下方可点「改帖」或「随机改帖」，改帖记录支持单条编辑与折叠隐藏。</Note><Table headers={[<input key="all" type="checkbox" aria-label="全选发布记录" checked={allRowsChecked} onChange={e=>toggleAllRows(e.target.checked)}/>,'帖文','发布专页','发布位置','发布时间','观看量','点赞','评论','分享','最近采集时间','采集状态','查看真实帖文','操作']} empty={!rows.length&&<Empty icon="records" title="还没有发布记录" description="发布后粘贴真实帖文链接，记录和任务状态会自动更新。" action={<Button onClick={()=>openModal({type:'record'})}>回填一条链接</Button>}/>}>
    {rows.map(r=>{const edits=editsForRecord(state.postEdits,r.id);const succeededEdits=edits.filter(e=>e.status==='succeeded').length;const pageObj=state.pages.find(p=>p.id===r.page);const statusLabel=({succeeded:'已采集',partial:'部分可读',failed:'采集失败',needs_user:'等待登录'})[r.collectStatus]||(r.captured?'已采集':'未采集');const statusMsgCls=r.collectStatus==='failed'?'inline-error':(r.collectStatus==='partial'||r.collectStatus==='needs_user'?'records-status-warn':'records-status-ok');return <React.Fragment key={r.id}><tr className={selectedIds.includes(r.id)?'pe-row-selected':''}><td><input type="checkbox" aria-label={`选择 ${r.link}`} checked={selectedIds.includes(r.id)} onChange={()=>toggleRowCheck(r.id)}/></td><td><button className="asset-cell" title="点击查看完整原始图片" onClick={()=>openModal({type:'recordDetail',record:r})}><Media id={recordImage(r)} style={{width:thumbPx,height:thumbPx}}/><span><strong className="clamp2">{recordCaption(r)}</strong><small>{displayDate(r.published,state.settings.timezone)}{succeededEdits>0?` · 已改帖 ${succeededEdits} 次`:''}</small>{pinnedBadgeFor(r)}</span></button></td><td><div className="records-page-cell"><Avatar entity={state.pages.find(p=>p.id===r.page)} size={34}/><span className="records-page-name" title={pageObj?.name||r.page}>{pageObj?.name||r.page}</span></div></td><td><span className="records-target">{r.target==='@page'?'专页主页':state.groups.find(g=>g.id===r.target)?.name||r.target}</span></td><td><div className="rec-cell-stack"><span className="rec-cell-label">发布时间</span><span className="records-time">{displayDate(r.published,state.settings.timezone)}</span></div></td>{[['views','观看量'],['likes','点赞'],['comments','评论'],['shares','分享']].map(([k,lbl])=><td className="metric records-metric" key={k}><div className="rec-cell-stack"><span className="rec-cell-label">{lbl}</span><strong className="rec-cell-val">{r.metricApproximate?.[k]?'≈ ':''}{number(r[k])}</strong></div></td>)}<td><div className="rec-cell-stack"><span className="rec-cell-label">最近采集</span><span className="records-time">{displayDate(r.captured,state.settings.timezone)}</span></div></td><td><div className="records-status-cell"><span className={`records-status-title ${r.collectStatus||''}`}>{statusLabel}</span>{r.collectionMessage&&<small className={`${statusMsgCls} clamp2`} title={r.collectionMessage}>{r.collectionMessage}</small>}</div></td><td><div className="pe-link-cell"><button className="text-link break-all clamp2" onClick={()=>run('external:open',{url:r.link})}>{r.link}</button><div className="row wrap" style={{gap:6}}><Button variant="small" icon="edit" title="手动修改此帖文文案（支持立即改或单次定时）" onClick={()=>{setEditModalTab('manual');setEditTargets([r]);}}>改帖</Button><Button variant="small ghost" icon="spark" title="启动先密后疏随机改帖路线（选次数、文案+符号组合、爆款跑量保护、达标挂链接）" onClick={()=>{setEditModalTab('auto');setEditTargets([r]);}}>随机改帖</Button><Button variant="small" className="records-pin-btn" title={pinnedCommentsForRecord(r).length>0?'该帖已置顶过留言，可点击再次补发/新增置顶留言':'点击选择预设或输入留言内容，立即自动发表并置顶（无倒计时）'} onClick={()=>setPinTarget(r)}><RedPinIcon size={13}/>置顶留言</Button></div></div></td><td><div className="row nowrap" style={{gap:6}}><Button variant="small" className="records-refresh-btn" icon="refresh" disabled={collecting||!state.accounts.length} title="重新采集本条（账号浏览器采集，立即刷新最新观看量、点赞、评论与分享）" onClick={()=>start([r.id])}>刷新数据</Button><IconButton icon="eye" label="查看详情和互动历史" onClick={()=>openModal({type:'recordDetail',record:r})}/><IconButton icon="edit" label="人工修正互动" onClick={()=>openModal({type:'metrics',record:r})}/></div></td></tr><RecordPinnedCommentsRow record={r} colSpan={13} onOpenPin={()=>setPinTarget(r)}/><RecordEditHistoryRow record={r} edits={edits} colSpan={13} onCollectOne={id=>start([id])} globalHidden={hideAllEditHistory} globalHiddenSeq={hideAllEditSeq}/></React.Fragment>;})}
    </Table></Card>{editTargets&&<PostEditModal records={editTargets} initialTab={editModalTab} onClose={()=>setEditTargets(null)}/>}{pinTarget&&<PinCommentModal record={pinTarget} onClose={()=>setPinTarget(null)}/>}</>;
}

export function RecordDetails({record,openModal}) {const{state,run}=useMuse();const c=record.contentSnapshot;const edits=editsForRecord(state.postEdits,record.id);const pins=pinnedCommentsForRecord(record);const cleanPinErr=stripLegacyFalsePinWarning(record.pinnedCommentError);const[editOpen,setEditOpen]=useState(false);const[pinOpen,setPinOpen]=useState(false);return <div className="stack"><div className="detail-meta"><Badge tone="green">已保存发布链接</Badge><span>{displayDate(record.published,state.settings.timezone)}</span><span>{state.pages.find(p=>p.id===record.page)?.name||record.page} → {record.target==='@page'?'专页主页':state.groups.find(g=>g.id===record.target)?.name||record.target}</span></div><div className="post-detail-layout"><button type="button" className="post-preview-photo" title="点击在 Facebook 打开原帖，查看完整原始图片或播放视频" onClick={()=>run('external:open',{url:record.link})}><Media id={recordImage(record)} style={{width:'100%',maxWidth:640}}/></button><div><h3>{record.currentCaption?'当前文案（改帖后）':(c?.known===false||!c?'历史正文未知':'当次发布的内容快照')}</h3><div className="caption-block">{recordCaption(record)}</div>{record.currentCaption&&c?.caption&&record.currentCaption!==c.caption&&<><h4>原发布时的正文</h4><div className="caption-block">{c.caption}</div></>}{pins.length>0?<><h4>已置顶留言（共 {pins.length} 条）</h4><div className="pin-rec-list">{pins.map((item,idx)=><div key={item.id||idx} className="pin-rec-item"><div className="pin-rec-meta">{pins.length>1&&<span className="pin-rec-seq">第 {idx+1} 条</span>}<Badge tone="green">📌 已置顶</Badge><small className="muted">{item.source==='auto_publish'?'发帖自动置顶':'手动补发置顶'}{item.at?` · ${displayDate(item.at,state.settings.timezone)}`:''}</small><span className="spacer"/><button type="button" className="pe-inline-link" onClick={()=>run('clipboard:copy',{text:item.text},'置顶留言内容已复制')}>复制</button></div><div className="pin-rec-text">{item.text}</div></div>)}</div></>:record.pinnedCommentText&&<><h4>自动置顶留言（{({done:'已置顶',failed:'留评失败',skipped_pending_approval:'待审核未留评'})[record.pinnedCommentStatus]||record.pinnedCommentStatus||'已设置'}）</h4><p>{record.pinnedCommentText}</p>{cleanPinErr&&<small className="inline-error">{cleanPinErr}</small>}</>}{c?.zh&&<><h4>中文参考</h4><p>{c.zh}</p></>}{c?.promo&&<><h4>当次发布的推广链接</h4><p className="break-all">{c.promo}</p></>}<div className="row wrap"><Button icon="globe" variant="small" onClick={()=>run('external:open',{url:record.link})}>打开实际帖子（查看原图 / 播放视频）</Button><Button icon="edit" variant="small primary" onClick={()=>setEditOpen(true)}>改帖</Button><Button variant="small" className="records-pin-btn" onClick={()=>setPinOpen(true)}><RedPinIcon size={13}/>置顶留言</Button><Button icon="copy" variant="small" onClick={()=>run('clipboard:copy',{text:record.link},'链接已复制')}>复制链接</Button><Button variant="small ghost" onClick={()=>openModal({type:'record',record})}>修改链接</Button></div></div></div>{(!c||c.known===false)&&<Note tone="warning">这条旧记录没有可靠的历史正文，不会把帖文库当前的文案当成曾经发布的内容。</Note>}<div className="kpi-grid small-kpis">{[['views','观看量'],['likes','点赞'],['comments','评论'],['shares','分享']].map(([k,name])=><div className="mini-kpi" key={k}><span>{name}</span><strong>{record.metricApproximate?.[k]?'≈ ':''}{number(record[k])}</strong></div>)}</div><Note>统计口径：点赞 = 全部表情反应合计（Facebook reaction_count），不是单独的 Like 数量。</Note>{edits.length>0&&<RecordEditHistoryList record={record} edits={edits}/>}<h3>互动历史</h3><Table headers={['采集时间','观看量','点赞','评论','分享','来源']} empty={!record.history?.length&&<Empty compact title="尚无历史采集记录"/>}>{(record.history||[]).slice().reverse().slice(0,30).map((h,i)=><tr key={i}><td>{displayDate(h.time||h.captured,state.settings.timezone)}</td><td>{number(h.views)}</td><td>{number(h.likes??h.reactions)}</td><td>{number(h.comments)}</td><td>{number(h.shares)}</td><td>{h.source||'账号采集'}</td></tr>)}</Table>{editOpen&&<PostEditModal records={[record]} onClose={()=>setEditOpen(false)}/>}{pinOpen&&<PinCommentModal record={record} onClose={()=>setPinOpen(false)}/>}</div>;}

export function AnalyticsView({navigate}) {
  const{state,run}=useMuse();
  const[page,setPage]=useState('');
  const[from,setFrom]=useState('');
  const[to,setTo]=useState('');
  const[tab,setTab]=useState('matrix'); // matrix | timing | elements | top

  const analytics=useMemo(()=>computeGrowthAnalytics(state,{pageId:page,from,to}),[state,page,from,to]);
  const summary=analytics.summary;
  const maxHourScore=Math.max(1,...analytics.hourSlots.map(h=>h.weightedScore||0));
  const tierTone=tier=>tier==='hot'?'green':tier==='potential'?'blue':tier==='weak'?'orange':'';

  return <>
    <SectionHead
      eyebrow="GROWTH DECISION INTELLIGENCE"
      title="数据分析与发帖方向驾驶舱"
      description="围绕“哪些专页去哪些小组发 · 什么时间发 · 发什么形式/话题/元素最能跑”做全维度量化拆解，仅统计专页真实发帖。"
      actions={<>
        <Button icon="calendar" onClick={()=>navigate('library')}>去帖文库按方向排帖</Button>
        <Button icon="spark" variant="primary" onClick={()=>navigate('ai')}>生成 AI 7 维作战报告</Button>
      </>}
    />
    <div className="toolbar analytics-filters">
      <Field label="专页"><SmartPageSelect pages={state.pages} value={page} onChange={setPage} allLabel="全部专页" ariaLabel="筛选分析专页"/></Field>
      <Field label="开始日期"><DatePicker value={from} onChange={setFrom} timezone={state.settings.timezone} placeholder="选择开始日期" max={to} ariaLabel="开始日期"/></Field>
      <Field label="结束日期"><DatePicker value={to} onChange={setTo} timezone={state.settings.timezone} placeholder="选择结束日期" min={from} ariaLabel="结束日期"/></Field>
      <DateRangePresets timezone={state.settings.timezone} from={from} to={to} onChange={(f,t)=>{setFrom(f);setTo(t);}}/>
      <span className="spacer"/>
      <small>{state.settings.timezone}</small>
    </div>

    <div className="kpi-grid">
      <Kpi label="专页发布样本" value={summary.postCount} sub={`${analytics.pageGroupMatrix.length} 个专页×小组组合`} icon="records" color="blue"/>
      <Kpi label="已知互动合计" value={summary.collectedCount?number(summary.totalEngagement):'—'} sub={`赞 ${number(summary.totalLikes)} · 评 ${number(summary.totalComments)} · 享 ${number(summary.totalShares)}`} icon="chart" color="green"/>
      <Kpi label="场均综合跑量分" value={known(summary.weightedScore)?number(summary.weightedScore):'—'} sub="赞×1 + 评×2 + 享×3（仅计已采集样本）" icon="spark" color="purple"/>
      <Kpi label="已采集覆盖率" value={summary.postCount?`${Math.round(summary.collectedCount/summary.postCount*100)}%`:'—'} sub={`${summary.completeCount} 条三项完整 · ${summary.postCount-summary.collectedCount} 条待采`} icon="refresh" color="orange"/>
    </div>

    {/* 决策级发帖方向速览 */}
    <section className="growth-brief-grid">
      <div className="growth-brief-card">
        <div className="growth-brief-head"><Badge tone="green">🔥 主力放量方向</Badge><small>哪些专页去哪些小组发</small></div>
        {analytics.actionSummary.hotCombos.length
          ? <div className="growth-chip-list">{analytics.actionSummary.hotCombos.slice(0,4).map(c=><div key={c.key} className="growth-chip"><strong>{c.pageName} → {c.targetName}</strong><small>跑量分 {c.weightedScore} · 均赞 {c.avgLikes??'—'} · 均评 {c.avgComments??'—'} · 均享 {c.avgShares??'—'}（{c.collectedCount} 条已采）</small></div>)}</div>
          : <p className="muted">采集更多互动数据后自动标出高跑量专页×小组组合。</p>}
      </div>
      <div className="growth-brief-card">
        <div className="growth-brief-head"><Badge tone="blue">⏰ 黄金发帖时段</Badge><small>什么时间发（{analytics.timezone}）</small></div>
        {analytics.goldenHours.length
          ? <div className="growth-chip-list">{analytics.goldenHours.map(h=><div key={h.hour} className="growth-chip"><strong>{h.label}</strong><small>场均跑量分 {h.weightedScore} · 场均互动 {h.avgEngagement}（{h.collectedCount} 条已采）</small></div>)}</div>
          : <p className="muted">尚无足够已采集时段样本，采集后自动识别黄金小时段。</p>}
      </div>
      <div className="growth-brief-card">
        <div className="growth-brief-head"><Badge tone="purple">✨ 爆款形态与元素</Badge><small>发什么形式 / 什么元素最能跑</small></div>
        {(analytics.actionSummary.bestModes.length||analytics.actionSummary.bestElements.length)
          ? <div className="growth-chip-list">
              {analytics.actionSummary.bestModes.slice(0,2).map(m=><div key={m.key} className="growth-chip"><strong>形态：{m.label}</strong><small>跑量分 {m.weightedScore}{m.liftPct!=null?`（较均值 ${m.liftPct>=0?'+':''}${m.liftPct}%）`:''} · {m.collectedCount} 条已采</small></div>)}
              {analytics.actionSummary.bestElements.slice(0,3).map(e=><div key={e.key} className="growth-chip"><strong>元素：{e.label}</strong><small>跑量分 {e.weightedScore}{e.liftPct!=null?`（较均值 ${e.liftPct>=0?'+':''}${e.liftPct}%）`:''} · {e.collectedCount} 条已采</small></div>)}
            </div>
          : <p className="muted">采集互动数据后自动对比不同内容形态与元素的跑量表现。</p>}
      </div>
    </section>

    <Note>{summary.collectedCount<5?'当前已采集样本少于 5 条，结论适合作为早期线索；建议先在「发布记录与采集」批量采集后再定主力放量方向。':'综合跑量分 = 场均点赞×1 + 场均评论×2 + 场均分享×3（评论与分享更驱动自然扩散）；未采集记录保留为空，绝不当 0 拉低均值。同时可在「一键排帖」中直接启用 AI 方向智能排帖。'}</Note>

    <div className="segmented analytics-tabs">
      <button type="button" className={tab==='matrix'?'active':''} onClick={()=>setTab('matrix')}>专页 × 小组排兵布阵 ({analytics.pageGroupMatrix.length})</button>
      <button type="button" className={tab==='timing'?'active':''} onClick={()=>setTab('timing')}>黄金发帖时段 & 星期</button>
      <button type="button" className={tab==='elements'?'active':''} onClick={()=>setTab('elements')}>内容形态 · 元素 · 话题词</button>
      <button type="button" className={tab==='top'?'active':''} onClick={()=>setTab('top')}>高互动爆款帖复盘 ({analytics.topPosts.length})</button>
    </div>

    {tab==='matrix'&&<Card title="专页 × 小组投放分级矩阵" description="直接回答“哪些专页去哪些小组发”——按场均综合跑量分排序，自动分档并标注行动建议" className="space-top">
      <Table
        headers={['分级建议','专页','目标位置 / 小组','成员数','发布 / 已采','均赞','均评','均享','综合跑量分','决策依据','代表帖文']}
        empty={!analytics.pageGroupMatrix.length&&<Empty compact icon="chart" title="暂无专页发布数据" description="先完成专页发布并采集互动数据，这里会自动生成排兵布阵表。"/>}
      >
        {analytics.pageGroupMatrix.map(c=><tr key={c.key}>
          <td><Badge tone={tierTone(c.tier)}>{c.tierLabel}</Badge></td>
          <td><strong>{c.pageName}</strong></td>
          <td><strong>{c.targetName}</strong></td>
          <td>{c.memberCount!=null?number(c.memberCount):'—'}</td>
          <td>{c.postCount} / {c.collectedCount}</td>
          <td>{c.avgLikes!=null?number(c.avgLikes):'—'}</td>
          <td>{c.avgComments!=null?number(c.avgComments):'—'}</td>
          <td>{c.avgShares!=null?number(c.avgShares):'—'}</td>
          <td><strong>{c.weightedScore!=null?number(c.weightedScore):'—'}</strong></td>
          <td><small>{c.reason}</small></td>
          <td>{c.bestLink?<Button variant="small ghost" icon="globe" onClick={()=>run('external:open',{url:c.bestLink})}>查看</Button>:'—'}</td>
        </tr>)}
      </Table>
    </Card>}

    {tab==='timing'&&<div className="two-col space-top">
      <Card title={`24 小时发帖表现热度（${analytics.timezone}）`} description="蓝色高亮柱为当前识别出的黄金高互动时段，可直接用于 AI 智能排帖">
        <div className="hour-heat-list">
          {analytics.hourSlots.filter(h=>h.postCount>0).length
            ? analytics.hourSlots.filter(h=>h.postCount>0).map(h=><div key={h.hour} className={`hour-heat-row ${h.isGolden?'golden':''}`}>
                <span className="hour-heat-label">{h.label}</span>
                <div className="hour-heat-track"><i style={{width:`${h.weightedScore?Math.max(5,Math.round(h.weightedScore/maxHourScore*100)):0}%`}}/></div>
                <span className="hour-heat-stat"><strong>{h.weightedScore!=null?`跑量分 ${h.weightedScore}`:'待采'}</strong><small>{h.postCount} 帖（已采 {h.collectedCount}）</small></span>
                {h.isGolden&&<Badge tone="green">黄金时段</Badge>}
              </div>)
            : <Empty compact icon="clock" title="暂无时段数据" description="发布并采集数据后将自动生成 24 小时热度图。"/>}
        </div>
      </Card>
      <Card title="星期表现对比" description="按工作区时区统计周一至周日场均互动与跑量分">
        <Table headers={['星期','发帖数','已采集','场均互动','综合跑量分']}>
          {analytics.weekdaySlots.map(w=><tr key={w.weekday}>
            <td><strong>{w.label}</strong></td>
            <td>{w.postCount}</td>
            <td>{w.collectedCount}</td>
            <td>{w.avgEngagement!=null?number(w.avgEngagement):'—'}</td>
            <td><strong>{w.weightedScore!=null?number(w.weightedScore):'—'}</strong></td>
          </tr>)}
        </Table>
      </Card>
    </div>}

    {tab==='elements'&&<div className="stack space-top">
      <div className="two-col">
        <Card title="内容形态跑量榜（发什么形式）" description="对比 Reels / 视频 / 图文 / 纯图 / 彩帖 / 合成图 等不同形态表现">
          <Table headers={['内容形态','发帖 / 已采','均赞 / 均评 / 均享','跑量分','较均值']}>
            {analytics.modeMatrix.map(m=><tr key={m.key}>
              <td><strong>{m.label}</strong></td>
              <td>{m.postCount} / {m.collectedCount}</td>
              <td><small>{m.avgLikes??'—'} / {m.avgComments??'—'} / {m.avgShares??'—'}</small></td>
              <td><strong>{m.weightedScore!=null?number(m.weightedScore):'—'}</strong></td>
              <td>{m.liftPct!=null?<Badge tone={m.liftPct>=10?'green':m.liftPct<=-15?'orange':''}>{m.liftPct>=0?'+':''}{m.liftPct}%</Badge>:'—'}</td>
            </tr>)}
          </Table>
        </Card>
        <Card title="文案长度区间对比" description="判断无引导语纯素材、短文案、中文案还是长文案更吃香">
          <Table headers={['文案长度','发帖 / 已采','场均互动','综合跑量分']}>
            {analytics.captionBuckets.map(b=><tr key={b.key}>
              <td><strong>{b.label}</strong></td>
              <td>{b.postCount} / {b.collectedCount}</td>
              <td>{b.avgEngagement!=null?number(b.avgEngagement):'—'}</td>
              <td><strong>{b.weightedScore!=null?number(b.weightedScore):'—'}</strong></td>
            </tr>)}
          </Table>
        </Card>
      </div>
      <div className="two-col">
        <Card title="爆款元素胜率榜（什么元素最能跑）" description="自动识别互动口令、祈福祝福、家庭共鸣、Emoji、#话题、推广链接、视频/图片等元素">
          <Table headers={['内容 / 视觉元素','发帖 / 已采','场均互动','综合跑量分','较均值']}>
            {analytics.elementMatrix.map(e=><tr key={e.key}>
              <td><strong>{e.label}</strong></td>
              <td>{e.postCount} / {e.collectedCount}</td>
              <td>{e.avgEngagement!=null?number(e.avgEngagement):'—'}</td>
              <td><strong>{e.weightedScore!=null?number(e.weightedScore):'—'}</strong></td>
              <td>{e.liftPct!=null?<Badge tone={e.liftPct>=10?'green':e.liftPct<=-15?'orange':''}>{e.liftPct>=0?'+':''}{e.liftPct}%</Badge>:'—'}</td>
            </tr>)}
          </Table>
        </Card>
        <Card title="高跑量话题词 / AI 标签榜（发什么话题）" description="汇总帖文 AI 标签、分组、中文参考与外文高频词的真实互动表现">
          <Table
            headers={['话题 / 标签','发帖 / 已采','场均互动','跑量分','示例']}
            empty={!analytics.topicRankings.length&&<Empty compact icon="spark" title="暂无可提取话题" description="在帖文库补充中文参考或点击“AI 标签”后，这里会自动汇总话题表现。"/>}
          >
            {analytics.topicRankings.slice(0,12).map(t=><tr key={t.key}>
              <td><strong>{t.label}</strong></td>
              <td>{t.postCount} / {t.collectedCount}</td>
              <td>{t.avgEngagement!=null?number(t.avgEngagement):'—'}</td>
              <td><strong>{t.weightedScore!=null?number(t.weightedScore):'—'}</strong></td>
              <td>{t.sampleLinks?.[0]?<Button variant="small ghost" icon="globe" onClick={()=>run('external:open',{url:t.sampleLinks[0]})}>看帖</Button>:'—'}</td>
            </tr>)}
          </Table>
        </Card>
      </div>
    </div>}

    {tab==='top'&&<Card title="高互动爆款帖文复盘榜" description="按综合跑量分从高到低排列，直观对照“什么专页+小组+时间+元素”跑出了流量" className="space-top">
      <Table
        headers={['#','专页 → 位置','发布时间','形态 & 命中元素','文案 / 中文参考','赞 / 评 / 享','跑量分','原帖']}
        empty={!analytics.topPosts.length&&<Empty compact icon="chart" title="暂无已采集的帖文" description="先到「发布记录与采集」采集互动数据即可查看爆款拆解。"/>}
      >
        {analytics.topPosts.map((p,i)=><tr key={p.id}>
          <td><Badge tone={i<3?'green':'blue'}>#{i+1}</Badge></td>
          <td><strong>{p.pageName}</strong><small>{p.targetName}</small></td>
          <td><small>{p.publishedLocal} ({p.weekdayLocal})</small></td>
          <td><div className="row wrap"><Badge>{p.modeLabel}</Badge>{p.elements.slice(0,2).map(el=><Badge key={el} tone="blue">{el}</Badge>)}</div></td>
          <td><strong className="clamp2">{p.caption||p.zh||'纯素材无文案'}</strong>{p.zh&&p.caption&&<small className="clamp1">{p.zh}</small>}</td>
          <td><small>{p.likes??'—'} / {p.comments??'—'} / {p.shares??'—'}</small></td>
          <td><strong>{number(p.weightedScore)}</strong></td>
          <td>{p.link?<Button variant="small ghost" icon="globe" onClick={()=>run('external:open',{url:p.link})}>打开</Button>:'—'}</td>
        </tr>)}
      </Table>
    </Card>}
  </>;
}

export function AIView({navigate}) {
  const{state,secretStatus,perform,run,notify}=useMuse();
  const[provider,setProvider]=useState(()=>secretStatus.keys?.gemini?'gemini':Number(secretStatus.keys?.groq||0)>0?'groq':'gemini');
  const[page,setPage]=useState('');
  const[question,setQuestion]=useState(AI_STRATEGY_PRESETS[0].prompt);
  const[selectedReport,setReport]=useState('');
  const[working,setWorking]=useState(false);

  const rows=state.records.filter(r=>isPageRecord(r,state)).filter(r=>!page||r.page===page);
  const stats=summarize(rows);
  const reports=state.analyses.slice().sort((a,b)=>new Date(b.created)-new Date(a.created));
  const report=reports.find(x=>x.id===selectedReport)||reports[0];
  const ready=provider==='gemini'?!!secretStatus.keys?.gemini:Number(secretStatus.keys?.groq||0)>0;
  const providerLabel=p=>p==='groq'?'Groq':'Gemini';

  async function analyze(){
    setWorking(true);
    try{
      const result=await perform('ai:analyze',{provider,question,recordIds:rows.map(r=>r.id)});
      if(result?.id)setReport(result.id);
      notify('AI 深度增长作战报告已生成并保存，后续一键排帖可直接接入该方向');
    }catch(e){notify(e.message,'error')}
    finally{setWorking(false)}
  }

  const dp=report?.directionProfile||null;

  return <>
    <SectionHead
      eyebrow="AI GROWTH STRATEGIST"
      title="AI 内容增长作战室"
      description="结合量化统计矩阵与你的 Gemini / Groq 引擎，深度拆解专页×小组排兵布阵、黄金时段、爆款元素与 7 天计划；分析结果自动联动「一键排帖」。"
      actions={<>
        <Button icon="calendar" onClick={()=>navigate('library')}>按分析方向去排帖</Button>
        <Button icon="settings" onClick={()=>navigate('config')}>配置模型与密钥</Button>
      </>}
    />
    <div className="ai-layout">
      <div className="stack">
        <Card title="发起深度增长分析">
          <div className="pad stack">
            <Field label="分析引擎（使用配置中心保存的 API Key）">
              <select value={provider} onChange={e=>setProvider(e.target.value)}>
                <option value="gemini">Google Gemini（多模态强推理）</option>
                <option value="groq">Groq（高速推理）</option>
              </select>
            </Field>
            <div className="row wrap" style={{gap:8,alignItems:'center'}}>
              <Badge tone={ready?'green':'orange'}>
                {ready?'密钥已就绪':'尚未配置密钥'}
              </Badge>
              <small>
                {provider==='groq'
                  ?`已保存 ${Number(secretStatus.keys?.groq||0)} 把 Groq Key`
                  :(state.settings.geminiModel||'自动匹配可用 Gemini 模型')}
              </small>
            </div>
            <Field label="分析专页范围">
              <SmartPageSelect pages={state.pages} value={page} onChange={setPage} allLabel="全部专页（全局排兵布阵）" variant="field" ariaLabel="分析专页范围"/>
            </Field>
            <div className="analysis-sample">
              <strong>{rows.length}</strong>
              <span>条专页发布记录<br/><small>{stats.complete} 条三项完整 · {rows.filter(r=>['likes','comments','shares'].some(k=>known(r[k]))).length} 条已有互动数据</small></span>
            </div>
            <Field label="一键选择作战分析维度">
              <div className="ai-preset-pills">
                {AI_STRATEGY_PRESETS.map(p=><button key={p.id} type="button" className={`v8111-quick-pill ${question===p.prompt?'active':''}`} onClick={()=>setQuestion(p.prompt)}>{p.label}</button>)}
              </div>
            </Field>
            <Field label="自定义分析重点">
              <textarea rows={5} value={question} onChange={e=>setQuestion(e.target.value)}/>
            </Field>
            <Button icon="spark" variant="primary full" disabled={!ready||!rows.length||!question.trim()||working} onClick={analyze}>
              {working?'正在结合统计矩阵深度分析，请稍候…':`使用 ${providerLabel(provider)} 生成 7 维增长作战报告`}
            </Button>
            <small>系统会先在本地算出专页×小组跑量矩阵、黄金时段、内容元素胜率，再连同脱敏后的专页帖文快照发给所选引擎；账号密码、二步验证、Cookie 与本机文件绝不发送。</small>
          </div>
        </Card>
        {reports.length>0&&<Card title={`历史分析档案（${reports.length} 份）`}>
          <div className="report-list">
            {reports.map(r=><button key={r.id} className={report?.id===r.id?'selected':''} onClick={()=>setReport(r.id)}>
              <Icon name="spark"/>
              <span>
                <strong>{providerLabel(r.provider)} · {r.sampleCount||0} 条样本{r.directionProfile?' · 已提取排帖方向':''}</strong>
                <small>{displayDate(r.created,state.settings.timezone)}</small>
              </span>
              <Icon name="chevron" size={14}/>
            </button>)}
          </div>
        </Card>}
      </div>

      <Card
        className="ai-report"
        title={report?'AI 增长作战分析报告':'等待生成第一份增长作战报告'}
        description={report?`${providerLabel(report.provider)} · ${report.model||''} · 样本 ${report.sampleCount||0} 条 · ${displayDate(report.created,state.settings.timezone)}`:undefined}
        actions={report&&<div className="row">
          <Button variant="small primary" icon="calendar" onClick={()=>navigate('library')}>按此方向一键排帖</Button>
          <Button variant="small ghost" icon="copy" onClick={()=>run('clipboard:copy',{text:String(report.text||'')},'完整报告已复制')}>复制报告</Button>
        </div>}
      >
        {report?<>
          {dp&&<div className="ai-direction-banner">
            <div className="row wrap">
              <Badge tone="green">已同步至「AI 方向一键排帖」</Badge>
              {dp.preferredHours?.length>0&&<Badge tone="blue">黄金时段：{dp.preferredHours.slice(0,4).map(h=>`${String(h).padStart(2,'0')}:00`).join(' / ')}</Badge>}
              {dp.winningElements?.slice(0,3).map(el=><Badge key={el} tone="purple">{el}</Badge>)}
            </div>
            {dp.summary&&<p className="ai-direction-summary">{dp.summary}</p>}
          </div>}
          <MarkdownReport text={report.text}/>
          <div className="report-foot">本报告已保存至本地档案；下次在「帖文库 → 一键排帖」开启 AI 方向排帖时，将自动参考本报告的专页×小组权重、黄金时段与爆款话题元素。</div>
        </>:<Empty icon="spark" title="专页×小组排兵布阵 · 黄金时段 · 爆款元素 · 7天计划" description="在左侧点“生成 7 维增长作战报告”，模型将结合你的真实采集数据直接给出可落地的下一步发帖方向，并自动同步给一键排帖使用。"/>}
      </Card>
    </div>
  </>;
}
