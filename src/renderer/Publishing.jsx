import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useMuse, SectionHead, Button, Card, Empty, Media, PostThumb, Avatar, Badge, Status, Icon, IconButton, Field, Note, Table, Selection, Modal, postTitle, imageFor, TaskProgress, humanStatus, mediaURL, safeRemote, requiresLinkCheck, hasMaterial, hasCachedMedia, hasCachedThumb, identityLabel, DateTimePicker, DatePicker, DateRangePresets, JobCountdown, PostPreview, publishModeLabel, resolvePublishModeForView, isBackgroundMode, isLegacyCompositePost, postDisplayThumb, groupsForKind, groupCountsForKind, SmartGroupSelect, SmartPageSelect, SmartSelect } from './ui.jsx';
import { zonedInput, zonedISO, displayDate, displayDateTime, zonedDate, expandSchedule, deriveJobCountdown, expectedStartMs } from './time.mjs';
import { runNowPlan, startPlan, cleanupPlan, cleanupSelectedPlan, archivePlan, rowActions, summarizeStartResult, ROW_DELETABLE_STATUSES } from './counts.mjs';
import { resolveBoundAccounts, isCurrentPageIdentity, positionStatus, matchGroup, activeIdentityAvatarEntity } from './binding.mjs';
import { QuickCountdownPicker, PinnedCommentPresetBar } from './PostEditModal.jsx';
import { formatOffsetLabel } from './auto-edit-rules.mjs';

// Avatar load failures are reported once per entity+URL to the persisted
// diagnostics log (the same channel the error terminal reads), so a broken
// avatar is visible in the log instead of silently showing a placeholder.
const reportedAvatarFailures = new Set();
function reportAvatarFailure(kind, entity, url) {
  const key = kind + ':' + (entity?.id || '') + ':' + (url || '');
  if (reportedAvatarFailures.has(key)) return;
  reportedAvatarFailures.add(key);
  try { window.muse?.call('diagnostics:report', {message: `${kind}头像加载失败：${entity?.name || entity?.id || ''}（${entity?.id || ''}）· ${url || '无头像链接'}`}).catch(() => {}); } catch {}
}
const positionBadge = {published: ['green', '已发布'], scheduled: ['orange', '已排帖 · 待发布'], running: ['blue', '发布中'], review: ['orange', '待核查'], failed: ['red', '发布失败'], free: ['', '可排帖']};
import { comparePosts, libraryCounts, sortRows, filterByImportedDate } from './sort.mjs';
import { formatMemberCount, compareGroups, groupStats, classifyPostCategory, libraryCategoryCounts, videoMetaForPost, readSavedGroupFilter, saveGroupFilter, resolveEffectiveGroupFilter, LIBRARY_PUBLISH_FILTERS, libraryPublishFilterCounts, filterPostsByPublishStatus, formatFileSize, resolveDefaultPageForGroup } from './groups-library.mjs';
import { planBulkRandomSchedule, clampBulkCount } from './bulk-schedule.mjs';
import { BatchPostModal, BatchBanner } from './BatchPost.jsx';
import { buildDirectionProfileFromState } from './insights-engine.mjs';
import { deriveWaitReason, deriveJobBlockers, deriveSchedulerStatus, previewLegacyActivation } from './scheduler-panel.mjs';
import { ColorBgAssist, isColorBgJob } from './ColorBgAssist.jsx';

function formatReasonTimes(text, zone) {
  if (!text) return '';
  return String(text).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, iso => displayDateTime(iso, zone));
}

function toggleList(list,id) { return list.includes(id)?list.filter(x=>x!==id):[...list,id]; }
// V8.1.11 C1 路: 快捷排帖时间 (P1-4)。分钟选项 = 现在 + 分钟数;
// 今天/明天指定时间按配置时区墙钟算, 今天已过则顺延明天。
// 与 domain.cjs 的 computeQuickStartTime 同一口径 (单测以 domain 为准)。
const QUICK_MINUTES=[{id:'now',label:'立即执行',minutes:0},{id:'3',label:'3分钟后',minutes:3},{id:'5',label:'5分钟后',minutes:5},{id:'10',label:'10分钟后',minutes:10},{id:'15',label:'15分钟后',minutes:15},{id:'20',label:'20分钟后',minutes:20},{id:'30',label:'30分钟后',minutes:30},{id:'45',label:'45分钟后',minutes:45},{id:'60',label:'1小时后',minutes:60},{id:'120',label:'2小时后',minutes:120},{id:'180',label:'3小时后',minutes:180},{id:'240',label:'4小时后',minutes:240},{id:'300',label:'5小时后',minutes:300},{id:'360',label:'6小时后',minutes:360},{id:'420',label:'7小时后',minutes:420},{id:'480',label:'8小时后',minutes:480}];
function quickStartISO(optionId,nowMs,zone,timeOfDay){
  const opt=QUICK_MINUTES.find(o=>o.id===optionId);
  if(opt)return new Date(nowMs+opt.minutes*60000).toISOString();
  if(optionId==='today'||optionId==='tomorrow'){
    if(!/^\d{2}:\d{2}$/.test(timeOfDay||''))return '';
    const today=zonedDate(new Date(nowMs).toISOString(),zone);
    let iso='';
    try{iso=zonedISO(today+'T'+timeOfDay,zone);}catch{return '';}
    // V8.1.23: 按时区日历加一天（夏令时切换当天也准确）。
    const nextDay=()=>{try{const noon=zonedISO(today+'T12:00',zone);const tomorrow=zonedDate(new Date(Date.parse(noon)+86400000).toISOString(),zone);return zonedISO(tomorrow+'T'+timeOfDay,zone);}catch{return new Date(Date.parse(iso)+86400000).toISOString();}};
    if(optionId==='tomorrow')iso=nextDay();
    else if(Date.parse(iso)<=nowMs)iso=nextDay();
    return iso;
  }
  return '';
}
// V8.1.11 C1 路: 排帖页批量清理口径 (与 domain.cjs classifyJobCleanup
// 同规则, 渲染侧复刻, 仅用于按钮计数与计划; 后端是权威校验)。
// hasRecord: 该位置已有发布记录 (记录保留防重发标记)。
function v8111CleanupClass(job, hasRecord) {
  if (!job || typeof job !== 'object') return 'skip';
  if (job.status === 'running' || job.status === 'rechecking') return 'skip';
  if (job.status === 'posted') return 'archive';
  if (job.submissionAttemptedAt) return hasRecord ? 'delete' : 'skip';
  if (job.status === 'needs_review' || job.status === 'awaiting_review') return 'delete';
  if (['draft', 'queued', 'armed', 'waiting_interval', 'paused', 'canceled', 'failed'].includes(job.status)) return 'delete';
  return 'skip';
}
const activeStatuses=['draft','queued','armed','waiting_interval','running','awaiting_review','needs_review','paused','failed'];

function PostZhBlock({text}){
  const [expanded,setExpanded]=useState(false);
  const content=String(text||'').trim();
  if(!content)return null;
  const canToggle=content.length>56||content.includes('\n');
  return <div className={`post-zh-box ${canToggle?'expandable':''}`} title={content} onClick={canToggle?()=>setExpanded(v=>!v):undefined}>
    <div className="post-zh-head">
      <span className="post-zh-label">中文内容</span>
      {canToggle&&<span className="post-zh-toggle">{expanded?'收起':'展开全文'}</span>}
    </div>
    <p className={`post-translation ${expanded?'':'clamp3'}`}>{content}</p>
  </div>;
}

function PinnedCommentInlineInput({post,onSave,compact=false}){
  const saved=String(post?.pinnedComment||'');
  const [draft,setDraft]=useState(saved);
  const [saving,setSaving]=useState(false);
  useEffect(()=>{setDraft(saved);},[saved,post?.id]);
  const enabled=!!draft.trim();
  const dirty=draft.trim()!==saved.trim();
  async function commit(){
    if(!dirty||saving)return;
    setSaving(true);
    try{await onSave([post.id],draft);}finally{setSaving(false);}
  }
  return <div className={`pin-comment-box ${enabled?'on':''} ${compact?'compact':''}`}>
    <div className="pin-comment-head">
      <span className="pin-comment-title">置顶留言</span>
      {enabled?<Badge tone="green">已启用</Badge>:<small className="muted">留空不启用</small>}
      <span className="spacer"/>
      {dirty&&<button type="button" className="pin-comment-save" disabled={saving} onClick={commit}>{saving?'保存中…':'保存'}</button>}
    </div>
    <textarea
      className="pin-comment-input"
      rows={compact?2:2}
      value={draft}
      onChange={e=>setDraft(e.target.value)}
      onBlur={commit}
      placeholder="输入置顶留言内容（填写即默认启用，发完帖自动留评并置顶）"
      aria-label={`帖文 ${postTitle(post)} 的置顶留言`}
    />
  </div>;
}

function PostRepeatStepper({post,onChange,compact=false}){
  const count=Math.min(10,Math.max(1,Math.trunc(Number(post?.mediaRepeatCount)||1)));
  const [draft,setDraft]=useState(String(count));
  useEffect(()=>{setDraft(String(count));},[count,post?.id]);
  const commit=next=>{
    const clamped=Math.min(10,Math.max(1,Math.trunc(Number(next)||1)));
    setDraft(String(clamped));
    if(clamped!==count)onChange(post.id,clamped);
  };
  return <div className={`post-repeat-row ${count>1?'active':''} ${compact?'compact':''}`} title="设置同一张图在一条帖文里重复上传的次数（例如设为 2 即双图并排展示，1–10 次）">
    <span className="post-repeat-label">
      <span>图片上传次数</span>
      {count>1&&<Badge tone="blue">×{count} 并排</Badge>}
    </span>
    <div className="target-qty-stepper" onClick={e=>e.stopPropagation()}>
      <button type="button" className="target-qty-btn" aria-label="减少图片上传次数" disabled={count<=1} onClick={()=>commit(count-1)}>−</button>
      <input
        type="number"
        className="target-qty-input"
        min="1"
        max="10"
        step="1"
        aria-label="图片上传次数"
        value={draft}
        onChange={e=>setDraft(e.target.value.replace(/[^\d]/g,''))}
        onBlur={()=>commit(draft)}
        onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();commit(draft);}}}
      />
      <button type="button" className="target-qty-btn" aria-label="增加图片上传次数" disabled={count>=10} onClick={()=>commit(count+1)}>+</button>
    </div>
  </div>;
}

function LocalFilesImportModal({initialFiles=[],defaultGroup='',onClose}){
  const {state,call,perform,notify}=useMuse();
  const tz=state.settings?.timezone||'Europe/Athens';
  const postGroups=groupsForKind(state,'posts');
  const postGroupCounts=groupCountsForKind(state,'posts');
  const [files,setFiles]=useState(()=>initialFiles);
  const [group,setGroup]=useState(defaultGroup);
  const [mode,setMode]=useState('separate'); // 'separate' | 'combine'
  const [videoPublishMode,setVideoPublishMode]=useState('video'); // 'video' | 'reels'
  const [foreign,setForeign]=useState('');
  const [zh,setZh]=useState('');
  const [pinnedComment,setPinnedComment]=useState('');
  const [mediaRepeatCount,setMediaRepeatCount]=useState(1);

  // V8.1.93: AI 标签 / WhatsApp 按钮开关 + 背景图 ID 可视化选择器 + 仅导入分组 / 选择专页直接发布（立即 / 倒计时 / 定时）
  const [fbAiLabel,setFbAiLabel]=useState(()=>state.settings?.defaultFbAiLabel===true);
  const [whatsappButton,setWhatsappButton]=useState(()=>state.settings?.defaultWhatsappButton===true);
  // V8.1.97: 上传 / 合成图独立自动改帖开关 + 双模式（只追加表情 vs 完整改帖）+ 改帖次数直接可填
  const [autoEditEnabled,setAutoEditEnabled]=useState(false);
  const [autoEditMode,setAutoEditMode]=useState('emoji_only'); // 'emoji_only' | 'full'
  const [autoEditRounds,setAutoEditRounds]=useState(()=>Math.min(60,Math.max(1,Math.round(Number(state.autoEditConfig?.routeRounds)||10))));
  const [bgId,setBgId]=useState('');
  const [bgPickerOpen,setBgPickerOpen]=useState(false);
  const [bgTab,setBgTab]=useState(()=>state.backgrounds.length>0?'saved':'catalog'); // 'saved' | 'catalog'
  const [bgQuery,setBgQuery]=useState('');
  const [bgOffset,setBgOffset]=useState(0);
  const [bgCatalog,setBgCatalog]=useState({items:[],total:0});
  const [bgLoading,setBgLoading]=useState(false);
  const [bgResolving,setBgResolving]=useState(false);
  const [pickedBgMeta,setPickedBgMeta]=useState(null);

  const [actionMode,setActionMode]=useState('import'); // 'import' | 'publish'
  const pageManualRef=useRef(false);
  const [pageId,setPageId]=useState(()=>resolveDefaultPageForGroup(defaultGroup,state)||state.pages[0]?.id||'');
  const [targets,setTargets]=useState(['@page']);
  const [publishTiming,setPublishTiming]=useState('now'); // 'now' | 'scheduled'
  const [scheduledAt,setScheduledAt]=useState('');
  const [countdownMinutes,setCountdownMinutes]=useState(null);
  const [accountId,setAccountId]=useState('');
  const [publishInterval,setPublishInterval]=useState(()=>Number(state.settings?.defaultPageIntervalMinutes??15));

  const imageFiles=files.filter(f=>f.kind==='image');
  const videoFiles=files.filter(f=>f.kind==='video');
  const cleanBgId=String(bgId||'').trim();
  const canUseBg=videoFiles.length===0;

  // 切换分组时，若用户未手动改过发布专页，自动联动分组默认专页
  useEffect(()=>{
    if(pageManualRef.current)return;
    const matched=resolveDefaultPageForGroup(group,state);
    if(matched)setPageId(matched);
  },[group,state]);

  // 切换专页时重置已选小组目标与指定账号（保留专页主页）
  useEffect(()=>{
    setTargets(['@page']);
    setAccountId('');
  },[pageId]);

  // 展开背景图选图面板且处于「全部背景目录」时按关键词分页读取目录
  useEffect(()=>{
    if(!bgPickerOpen||bgTab!=='catalog')return undefined;
    let alive=true;
    setBgLoading(true);
    const timer=setTimeout(()=>{
      call('background:catalog',{query:bgQuery,offset:bgOffset,limit:24})
        .then(r=>{if(alive)setBgCatalog(Array.isArray(r)?{items:r,total:r.length}:r||{items:[],total:0});})
        .catch(()=>{})
        .finally(()=>{if(alive)setBgLoading(false);});
    },160);
    return()=>{alive=false;clearTimeout(timer);};
  },[bgPickerOpen,bgTab,bgQuery,bgOffset,call]);

  const savedBgMatch=useMemo(()=>cleanBgId?(state.backgrounds||[]).find(b=>String(b.id)===cleanBgId)||null:null,[state.backgrounds,cleanBgId]);
  const selectedBg=savedBgMatch||(pickedBgMeta&&String(pickedBgMeta.id)===cleanBgId?pickedBgMeta:null);
  const filteredSavedBgs=useMemo(()=>{
    const q=bgQuery.trim().toLowerCase();
    return (state.backgrounds||[]).filter(b=>!q||`${b.id} ${b.name||''} ${b.category||''}`.toLowerCase().includes(q));
  },[state.backgrounds,bgQuery]);
  const visibleBgItems=bgTab==='saved'?filteredSavedBgs:(bgCatalog.items||bgCatalog.backgrounds||[]);

  const pageBoundGroups=useMemo(()=>{
    if(!pageId)return [];
    const poolGroupIds=new Set((state.pools||[]).filter(r=>String(r.page)===String(pageId)&&r.enabled!==false).map(r=>String(r.group)));
    return (state.groups||[]).filter(g=>poolGroupIds.has(String(g.id)));
  },[state.pools,state.groups,pageId]);

  const boundAccounts=useMemo(()=>{
    if(!pageId)return [];
    return resolveBoundAccounts(pageId,state.bindings,state.accounts);
  },[pageId,state.bindings,state.accounts]);

  const plannedPostCount=useMemo(()=>{
    if(files.length===0)return (cleanBgId&&foreign.trim())?1:0;
    const imgPosts=imageFiles.length?(mode==='combine'&&imageFiles.length>1?1:imageFiles.length):0;
    return imgPosts+videoFiles.length;
  },[files.length,imageFiles.length,videoFiles.length,mode,cleanBgId,foreign]);
  const totalJobsToCreate=actionMode==='publish'?plannedPostCount*Math.max(1,targets.length):0;

  async function pickMoreFiles(){
    try{
      const r=await call('posts:pick-local-files',{});
      if(r?.canceled||!Array.isArray(r?.files)||!r.files.length)return;
      setFiles(prev=>{
        const seen=new Set(prev.map(x=>x.path));
        return [...prev,...r.files.filter(x=>x.path&&!seen.has(x.path))];
      });
    }catch(e){notify(e.message||'选择文件失败','error');}
  }
  async function quickCreateGroup(name){
    await perform('groups:manage',{kind:'posts',action:'add',name},`已新建帖文分组“${name}”`);
  }
  async function selectBackgroundCard(bg){
    if(!bg?.id)return;
    const idStr=String(bg.id).trim();
    setBgId(idStr);
    setPickedBgMeta(bg);
    notify(`已填入背景图 ID：${idStr}`);
    if(!bg.mediaId){
      call('background:resolve',{id:idStr}).then(resolved=>{
        if(resolved?.id)setPickedBgMeta(resolved);
      }).catch(()=>{});
    }
  }
  async function lookupTypedBackground(){
    if(!cleanBgId)return;
    setBgResolving(true);
    try{
      const resolved=await perform('background:resolve',{id:cleanBgId},'已显示对应背景图预览');
      if(resolved?.id)setPickedBgMeta(resolved);
    }catch(e){
      notify(e.message||'未找到该背景图 ID','error');
    }finally{
      setBgResolving(false);
    }
  }
  async function submitImport(){
    const isPureBgText=files.length===0&&Boolean(cleanBgId&&foreign.trim());
    if(!files.length&&!isPureBgText){
      throw Error('请先添加至少一个图片或视频文件（或填入引导语 + 背景图 ID 创建彩帖）。');
    }
    if(actionMode==='publish'){
      if(!pageId)throw Error('请先选择要直接发布的 Facebook 专页。');
      if(!targets.length)throw Error('请至少选择一个发布位置（专页主页或绑定小组）。');
      if(!boundAccounts.length)throw Error('所选专页尚未绑定可用账号，请先在「专页与账号绑定」中为该专页绑定账号。');
      if(publishTiming==='scheduled'&&!scheduledAt)throw Error('请选择定时发布时间或点击快捷倒计时按钮。');
      if(canUseBg&&cleanBgId&&!foreign.trim())throw Error('使用 Facebook 背景图 ID 发布需要填写「统一引导语 / 发布正文」（上方显示彩底正文，下方显示原图）。');
    }
    const r=await perform('posts:import-local-files',{
      filePaths:files.map(f=>f.path),
      group,
      foreign,
      zh,
      pinnedComment,
      mediaRepeatCount:imageFiles.length?mediaRepeatCount:1,
      mode:imageFiles.length>1?mode:'separate',
      videoPublishMode,
      fbAiLabel,
      whatsappButton,
      bgId:canUseBg?cleanBgId:'',
      autoEditPolicy:autoEditEnabled
        ?{enabled:true,mode:autoEditMode,rounds:Math.min(60,Math.max(1,Math.round(Number(autoEditRounds)||10)))}
        :{enabled:false},
    });
    const createdIds=Array.isArray(r?.ids)?r.ids:[];
    const skipText=r?.skipped?.length?`（另有 ${r.skipped.length} 个不支持或异常文件已跳过）`:'';

    if(actionMode!=='publish'){
      notify(`已导入 ${r?.count||createdIds.length} 条帖文${group?`至分组「${group}」`:''}${skipText}，原图缩略图与配置已就绪！`);
      onClose();
      return;
    }

    // V8.1.95: 背景图 ID + 原图直接走 Facebook 原生彩底图文（bg_text_image：上方彩底卡 + 下方原图，支持多传，绝不本地拼接！）
    const chosenAccounts=accountId?[accountId]:boundAccounts.map(a=>a.id);
    const entries=[];
    for(const pid of createdIds){
      for(const target of targets){
        entries.push({post:pid,page:pageId,target,accounts:chosenAccounts});
      }
    }
    const safeInterval=Math.max(0,Math.min(1440,Math.round(Number(publishInterval)||0)));
    const effectiveInterval=publishTiming==='now'&&entries.length<=1?0:safeInterval;
    const startISO=publishTiming==='now'?new Date().toISOString():scheduledAt;
    const createdJobs=await perform('jobs:create',{
      entries,
      startAt:startISO,
      intervalMinutes:effectiveInterval,
      mode:'automatic',
      draft:false,
      randomizeTimes:entries.length>1&&publishTiming!=='now',
      colorBgPublishMethod:'color-bg-direct',
    });
    if(group&&pageId&&state.settings?.groupPageBindings?.[group]!==pageId){
      call('settings:save',{patch:{groupPageBindings:{...(state.settings?.groupPageBindings||{}),[group]:pageId}}}).catch(()=>{});
    }
    const jobIds=Array.isArray(createdJobs)?createdJobs.map(j=>j.id).filter(Boolean):[];
    if(publishTiming==='now'&&jobIds.length){
      await perform('jobs:run-now',{ids:jobIds,intervalMinutes:effectiveInterval,bypassInterval:true});
      notify(`已导入 ${createdIds.length} 条帖文并立即弹出账号浏览器开始发布（共 ${jobIds.length} 条任务）${skipText}！`);
    }else{
      const timeLabel=countdownMinutes?`${formatOffsetLabel(countdownMinutes)}（${displayDateTime(startISO,tz)}）`:displayDateTime(startISO,tz);
      notify(`已导入 ${createdIds.length} 条帖文并安排定时发布：${timeLabel}（共 ${jobIds.length} 条任务）${skipText}！`);
    }
    onClose();
  }

  const canSubmit=plannedPostCount>0&&(actionMode==='import'||(Boolean(pageId)&&targets.length>0&&(publishTiming==='now'||Boolean(scheduledAt))));
  const submitText=plannedPostCount<=0
    ?'请先添加文件或彩帖内容'
    :actionMode==='import'
      ?`导入到分组（${plannedPostCount} 条）`
      :publishTiming==='now'
        ?`导入并立即发布（${totalJobsToCreate} 条）`
        :`导入并定时发布（${totalJobsToCreate} 条）`;

  return <Modal
    title={`本地文件导入与快速发布（已选 ${files.length} 个文件${cleanBgId?' · 含背景图':''}）`}
    description="支持本地图片 / 视频导入到分组或直接选择专页发布；可一键配置 AI 标签、WhatsApp 按钮、可视化背景图 ID、置顶留言，以及立即 / 倒计时 / 定时发布。"
    wide
    onClose={onClose}
    onSubmit={submitImport}
    submitLabel={submitText}
    submitVariant="primary"
    submitDisabled={!canSubmit}
  >
    <div className="stack" style={{gap:13}}>
      <div className="row wrap" style={{gap:10,alignItems:'center'}}>
        <Badge tone="blue">图片 {imageFiles.length} 个</Badge>
        <Badge tone="purple">视频 {videoFiles.length} 个</Badge>
        {cleanBgId&&<Badge tone="green">🎨 背景图 ID：{cleanBgId}</Badge>}
        <span className="spacer"/>
        <Button icon="plus" variant="small" onClick={pickMoreFiles}>选择 / 追加本地文件</Button>
        {files.length>0&&<Button variant="small ghost" onClick={()=>setFiles([])}>清空列表</Button>}
      </div>
      {files.length>0
        ?<div className="lib-local-file-list">
          {files.map(f=><div key={f.path} className="lib-local-file-row">
            {f.previewUrl
              ?<img src={f.previewUrl} alt="" className="lib-local-file-thumb"/>
              :<span className="lib-local-file-thumb-ph"><Icon name={f.kind==='video'?'video':'image'} size={18}/></span>}
            <Badge tone={f.kind==='video'?'purple':'blue'}>{f.kind==='video'?'视频':'图片'}</Badge>
            <span className="lib-local-file-name" title={f.path}>{f.name}</span>
            {f.size!=null&&<small className="muted">{formatFileSize(f.size)}</small>}
            <IconButton icon="trash" label={`移除 ${f.name}`} onClick={()=>setFiles(prev=>prev.filter(x=>x.path!==f.path))}/>
          </div>)}
        </div>
        :<Note>尚未选择媒体文件：请点上方「选择 / 追加本地文件」添加图片/视频，或直接选择下方「背景图 ID」并填写正文以创建彩帖。</Note>}

      {/* AI 标签 & WhatsApp 按钮独立开关 */}
      <div className="lib-local-toggles">
        <label className={`lib-toggle-pill ${fbAiLabel?'on':''}`}>
          <input type="checkbox" checked={fbAiLabel} onChange={e=>setFbAiLabel(e.target.checked)}/>
          <span className="lib-toggle-dot"/>
          <span><strong>✨ 开启 AI 标签</strong><small>发布时自动勾选 Facebook「标记你的内容」</small></span>
        </label>
        <label className={`lib-toggle-pill wa ${whatsappButton?'on':''}`}>
          <input type="checkbox" checked={whatsappButton} onChange={e=>setWhatsappButton(e.target.checked)}/>
          <span className="lib-toggle-dot"/>
          <span><strong>💬 开启 WhatsApp 按钮</strong><small>专页主页发布自动添加，小组帖自动忽略</small></span>
        </label>
      </div>

      {/* V8.1.97: 合成图 / 本地上传帖文独立自动改帖开关（只追加表情 vs 完整改帖 + 直接填写改帖次数） */}
      <div className={`lib-auto-edit-box ${autoEditEnabled?'on':''}`}>
        <label className="lib-auto-edit-toggle">
          <input type="checkbox" checked={autoEditEnabled} onChange={e=>setAutoEditEnabled(e.target.checked)}/>
          <span>
            <strong>✏️ 发布后自动改帖{cleanBgId?'（当前为合成图 / 彩底图文）':''}</strong>
            <small className="muted">{autoEditEnabled?'发布成功后将按下方所选模式与改帖次数自动执行改帖':'未勾选：本帖（含合成图）发布后不会自动改帖；如需改帖请勾选开启'}</small>
          </span>
        </label>
        {autoEditEnabled&&(
          <div className="lib-auto-edit-body">
            <div className="lib-auto-edit-modes">
              <label className={`lib-auto-edit-mode ${autoEditMode==='emoji_only'?'on':''}`}>
                <input type="radio" name="lib-autoedit-mode" checked={autoEditMode==='emoji_only'} onChange={()=>setAutoEditMode('emoji_only')}/>
                <span>
                  <strong>😊 只追加表情</strong>
                  <small>保留原正文不动，只在后面随机追加 / 更换表情符号</small>
                </span>
              </label>
              <label className={`lib-auto-edit-mode ${autoEditMode==='full'?'on':''}`}>
                <input type="radio" name="lib-autoedit-mode" checked={autoEditMode==='full'} onChange={()=>setAutoEditMode('full')}/>
                <span>
                  <strong>🎲 完整改帖（软件随机组合）</strong>
                  <small>使用软件自动改帖中心的随机文案 + 表情组合改帖</small>
                </span>
              </label>
            </div>
            <div className="row wrap" style={{gap:10,alignItems:'center'}}>
              <strong style={{fontSize:12}}>改帖次数（1–60 次）：</strong>
              <div className="target-qty-stepper">
                <button type="button" className="target-qty-btn" disabled={autoEditRounds<=1} onClick={()=>setAutoEditRounds(v=>Math.max(1,v-1))}>−</button>
                <input
                  type="number"
                  className="target-qty-input"
                  min="1"
                  max="60"
                  step="1"
                  aria-label="上传帖文自动改帖次数"
                  value={autoEditRounds}
                  onChange={e=>setAutoEditRounds(Math.min(60,Math.max(1,Math.trunc(Number(e.target.value)||1))))}
                />
                <button type="button" className="target-qty-btn" disabled={autoEditRounds>=60} onClick={()=>setAutoEditRounds(v=>Math.min(60,v+1))}>+</button>
              </div>
              {[5,10,20,30].map(n=>(
                <button key={n} type="button" className={`lib-auto-edit-preset ${autoEditRounds===n?'on':''}`} onClick={()=>setAutoEditRounds(n)}>{n} 次</button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="form-grid">
        <Field label="导入到帖文分组（可选）" hint="自动沿用当前筛选分组，也可新建或切换到其他分组。">
          <SmartGroupSelect value={group} onChange={setGroup} groups={postGroups} counts={postGroupCounts} includeAll={false} variant="field" ariaLabel="本地导入指定分组" onQuickCreate={quickCreateGroup}/>
        </Field>
        {imageFiles.length>0&&<Field label="单帖图片上传次数（1–10 次）" hint={cleanBgId?'可自由自定义：即使选了背景图 ID，也会在上方彩底文字下方把同一张原图上传多次（非本地拼接）。':'设为 2 即一条帖文把同一张图上传 2 次（双图并排效果）。'}>
          <div className="row wrap" style={{gap:8,alignItems:'center'}}>
            <div className="target-qty-stepper">
              <button type="button" className="target-qty-btn" disabled={mediaRepeatCount<=1} onClick={()=>setMediaRepeatCount(v=>Math.max(1,v-1))}>−</button>
              <input type="number" className="target-qty-input" min="1" max="10" step="1" aria-label="本地导入图片上传次数" value={mediaRepeatCount} onChange={e=>setMediaRepeatCount(Math.min(10,Math.max(1,Math.trunc(Number(e.target.value)||1))))}/>
              <button type="button" className="target-qty-btn" disabled={mediaRepeatCount>=10} onClick={()=>setMediaRepeatCount(v=>Math.min(10,v+1))}>+</button>
            </div>
            <small className="muted">{cleanBgId?`彩底下方上传原图 ${mediaRepeatCount} 次`:`同图单帖上传 ${mediaRepeatCount} 次`}</small>
          </div>
        </Field>}
        {imageFiles.length>1&&<Field className="span2" label="多张图片导入方式">
          <div className="segmented">
            <button type="button" className={mode==='separate'?'active':''} onClick={()=>setMode('separate')}>每张图片新建 1 条独立帖文（共 {imageFiles.length} 条）</button>
            <button type="button" className={mode==='combine'?'active':''} onClick={()=>setMode('combine')}>合并为 1 条多图帖文（1 条含 {imageFiles.length} 图）</button>
          </div>
        </Field>}
        {videoFiles.length>0&&<Field className="span2" label="视频帖文类型">
          <div className="segmented">
            <button type="button" className={videoPublishMode==='video'?'active':''} onClick={()=>setVideoPublishMode('video')}>4 视频帖（专页 / 小组通用）</button>
            <button type="button" className={videoPublishMode==='reels'?'active':''} onClick={()=>setVideoPublishMode('reels')}>6 Reels 短视频</button>
          </div>
        </Field>}

        {/* 背景图 ID + 点按钮直观选图自动填入 ID */}
        {canUseBg&&<Field className="span2" label="背景图 ID（可选 · Facebook 原生彩底，绝非本地拼接）" hint={imageFiles.length>0?'选填背景图 ID 后，软件按 Facebook 原生「上方背景图文字卡 + 下方原图附件」直接发布（并支持单图多传与浏览器「粘贴ID」插件自动兜底），绝不做本地拼接！':'选填背景图 ID 并填写正文，可不选媒体文件直接创建/发布「3 彩帖」。'}>
          <div className="row wrap" style={{gap:8,alignItems:'center'}}>
            <input
              style={{flex:'1 1 190px'}}
              value={bgId}
              onChange={e=>setBgId(e.target.value.replace(/[^\d]/g,''))}
              placeholder="点击右侧「选择背景图」看图填入，或手动粘贴数字 ID"
              aria-label="背景图 ID"
            />
            <Button variant={bgPickerOpen?'primary':'small'} icon="image" onClick={()=>setBgPickerOpen(v=>!v)}>
              {bgPickerOpen?'收起背景图库':'🎨 选择背景图 / 填入 ID'}
            </Button>
            <Button variant="small" icon="eye" disabled={!cleanBgId||bgResolving} onClick={lookupTypedBackground}>
              {bgResolving?'读取中…':'显示背景图'}
            </Button>
            {cleanBgId&&<Button variant="small ghost" onClick={()=>{setBgId('');setPickedBgMeta(null);}}>清除</Button>}
          </div>

          {cleanBgId&&(
            <div className="lib-bg-preview-bar">
              <Media
                id={selectedBg?.mediaId||''}
                src={!selectedBg?.mediaId?safeRemote(selectedBg?.previewUrl||selectedBg?.url||selectedBg?.image||selectedBg?.thumbnail):''}
                className="lib-bg-preview-thumb"
              />
              <div className="lib-bg-preview-meta">
                <div className="row wrap" style={{gap:6,alignItems:'center'}}>
                  <strong>{selectedBg?.name||'已选背景图样式'}</strong>
                  <Badge tone="green">ID: {cleanBgId}</Badge>
                  <Badge tone="blue">{imageFiles.length>0?`上方彩底 + 下方原图 ×${mediaRepeatCount}（非拼接）`:'3 彩帖（背景+文案）'}</Badge>
                </div>
                <small className="muted">
                  {selectedBg
                    ?'Facebook 原生渲染：上方显示该背景图与引导语，下方附带原始图片（不本地拼接）；若直连受阻且浏览器装有「粘贴ID」插件会自动点击粘贴 ID。'
                    :'已填写背景图 ID；点击「显示背景图」即可读取并展示该 ID 对应的背景图案。'}
                </small>
                {!foreign.trim()&&<small className="bp-short">提示：使用背景图 ID 时请在下方填写「统一引导语 / 发布正文」，Facebook 会把文字显示在彩色背景卡片上。</small>}
              </div>
            </div>
          )}

          {bgPickerOpen&&(
            <div className="lib-bg-picker-panel">
              <div className="row wrap" style={{gap:8,alignItems:'center'}}>
                <div className="segmented">
                  <button type="button" className={bgTab==='saved'?'active':''} onClick={()=>{setBgTab('saved');setBgOffset(0);}}>
                    ⭐ 我的背景（{state.backgrounds.length}）
                  </button>
                  <button type="button" className={bgTab==='catalog'?'active':''} onClick={()=>{setBgTab('catalog');setBgOffset(0);}}>
                    🌐 全部背景目录（{bgCatalog.total||'1,100+'}）
                  </button>
                </div>
                <input
                  style={{flex:'1 1 180px',minWidth:140}}
                  value={bgQuery}
                  onChange={e=>{setBgQuery(e.target.value);setBgOffset(0);}}
                  placeholder="搜索背景名称或 ID…"
                  aria-label="搜索背景图"
                />
              </div>
              {visibleBgItems.length>0?(
                <div className="lib-bg-grid">
                  {visibleBgItems.map(bg=>{
                    const isPicked=cleanBgId===String(bg.id);
                    return <div key={bg.id} className={`lib-bg-card ${isPicked?'selected':''}`} onClick={()=>selectBackgroundCard(bg)}>
                      <Media
                        id={bg.mediaId||''}
                        src={!bg.mediaId?safeRemote(bg.previewUrl||bg.url||bg.image||bg.thumbnail):''}
                        className="lib-bg-card-img"
                      />
                      <div className="lib-bg-card-foot">
                        <strong className="clamp1" title={bg.name||bg.id}>{bg.name||'背景图案'}</strong>
                        <code>{bg.id}</code>
                        <button
                          type="button"
                          className={`lib-bg-pick-btn ${isPicked?'picked':''}`}
                          onClick={e=>{e.stopPropagation();selectBackgroundCard(bg);}}
                        >
                          {isPicked?'✓ 已填入 ID':'填入背景图 ID'}
                        </button>
                      </div>
                    </div>;
                  })}
                </div>
              ):(
                <div className="lib-bg-empty">
                  <small className="muted">
                    {bgLoading
                      ?'正在加载背景图目录…'
                      :(bgTab==='saved'?'「我的背景」里还没有匹配图案，点左侧「全部背景目录」即可浏览全部 1,100+ 背景图并一键填入 ID。':'未找到匹配的背景图，请更换关键词。')}
                  </small>
                </div>
              )}
              {bgTab==='catalog'&&(bgCatalog.total||0)>24&&(
                <div className="row" style={{gap:8,alignItems:'center'}}>
                  <small className="muted">共 {bgCatalog.total} 个图案 · 第 {Math.floor(bgOffset/24)+1} 页</small>
                  <span className="spacer"/>
                  <Button variant="small" disabled={bgOffset===0||bgLoading} onClick={()=>setBgOffset(Math.max(0,bgOffset-24))}>上一页</Button>
                  <Button variant="small" disabled={bgLoading||bgOffset+24>=(bgCatalog.total||0)} onClick={()=>setBgOffset(bgOffset+24)}>下一页</Button>
                </div>
              )}
            </div>
          )}
        </Field>}

        <Field className="span2" label="统一引导语 / 发布正文（可选）"><textarea rows={3} value={foreign} onChange={e=>setForeign(e.target.value)} placeholder="留空表示纯素材帖；填写则所有导入帖文带上该正文…"/></Field>
        <Field label="中文备注参考（可选，不发布）"><input value={zh} onChange={e=>setZh(e.target.value)} placeholder="方便自己在软件内识别"/></Field>
        <Field className="span2" label="自动置顶留言（可选 · 支持预设一键填入）" hint="填写后发完帖自动通过手机端模拟留评并置顶"><PinnedCommentPresetBar compact value={pinnedComment} onApply={setPinnedComment}/><textarea rows={2} value={pinnedComment} onChange={e=>setPinnedComment(e.target.value)} placeholder="填写后发完帖自动留评并置顶（支持多行与导流链接）"/></Field>
      </div>

      {/* 处理方式：仅导入到帖文分组 vs 导入并选择专页直接发布（立即 / 倒计时 / 定时，复刻截图 2 设计） */}
      <div className="lib-action-mode-bar">
        <strong style={{fontSize:13}}>处理方式</strong>
        <div className="segmented">
          <button type="button" className={actionMode==='import'?'active':''} onClick={()=>setActionMode('import')}>
            📥 仅导入到帖文分组
          </button>
          <button type="button" className={actionMode==='publish'?'active':''} onClick={()=>setActionMode('publish')}>
            🚀 导入并选择专页直接发布（立即 / 倒计时 / 定时）
          </button>
        </div>
      </div>

      {actionMode==='publish'&&(
        <div className="lib-direct-publish-box">
          <div className="form-grid">
            <Field label="选择发布专页" hint="自动匹配当前分组默认专页，支持头像搜索切换。">
              <SmartPageSelect
                pages={state.pages||[]}
                value={pageId}
                onChange={v=>{pageManualRef.current=true;setPageId(v);}}
                includeAll={false}
                variant="field"
                ariaLabel="选择直接发布的专页"
              />
            </Field>
            <Field label="发布位置（可多选）" hint="默认发到专页主页；也可同时勾选该专页绑定的小组。">
              <div className="lib-target-chips">
                <label className={`lib-target-chip ${targets.includes('@page')?'on':''}`}>
                  <input
                    type="checkbox"
                    checked={targets.includes('@page')}
                    onChange={()=>setTargets(prev=>toggleList(prev,'@page'))}
                  />
                  <span>专页主页</span>
                </label>
                {pageBoundGroups.map(g=>(
                  <label key={g.id} className={`lib-target-chip ${targets.includes(g.id)?'on':''}`}>
                    <input
                      type="checkbox"
                      checked={targets.includes(g.id)}
                      onChange={()=>setTargets(prev=>toggleList(prev,g.id))}
                    />
                    <span>{g.name||g.id}</span>
                  </label>
                ))}
                {pageBoundGroups.length>0&&(
                  <button
                    type="button"
                    className="sa-link-btn"
                    onClick={()=>{
                      const allIds=['@page',...pageBoundGroups.map(g=>g.id)];
                      setTargets(targets.length===allIds.length?['@page']:allIds);
                    }}
                  >
                    {targets.length===pageBoundGroups.length+1?'仅选专页主页':`全选（含 ${pageBoundGroups.length} 个小组）`}
                  </button>
                )}
              </div>
            </Field>
          </div>

          {/* 发布时机：完全参考改帖弹窗的两栏卡片（立即发布 vs 定时发布：快速倒计时 / 自定义倒计时 / 精确时间） */}
          <div className="pe-timing-box">
            <strong>发布时机</strong>
            <div className="bp-timemodes pe-timemodes">
              <label className={`bp-timemode ${publishTiming==='now'?'on':''}`}>
                <input type="radio" name="lib-pub-mode" checked={publishTiming==='now'} onChange={()=>setPublishTiming('now')}/>
                <span>
                  <strong>立即发布</strong>
                  <small className="muted">点击确定后立刻导入并打开账号浏览器发布，发完自动关闭窗口。</small>
                </span>
              </label>
              <div className={`bp-timemode pe-sched-card ${publishTiming==='scheduled'?'on':''}`}>
                <label className="pe-sched-head">
                  <input type="radio" name="lib-pub-mode" checked={publishTiming==='scheduled'} onChange={()=>setPublishTiming('scheduled')}/>
                  <strong>定时发布（快速倒计时 / 指定日期时间）</strong>
                </label>
                <div className="pe-sched-body">
                  <QuickCountdownPicker
                    activeMinutes={publishTiming==='scheduled'?countdownMinutes:null}
                    onPick={(iso,mins)=>{
                      setScheduledAt(iso);
                      setCountdownMinutes(mins);
                      setPublishTiming('scheduled');
                    }}
                  />
                  <div className="row wrap" style={{gap:8,alignItems:'center'}}>
                    <small className="muted">精确时间：</small>
                    <span className="bp-timepick">
                      <DateTimePicker
                        value={scheduledAt}
                        onChange={iso=>{setScheduledAt(iso);setCountdownMinutes(null);setPublishTiming('scheduled');}}
                        timezone={tz}
                        showShortcuts
                        allowClear
                      />
                    </span>
                    {publishTiming==='scheduled'&&scheduledAt&&(
                      <Badge tone="blue">
                        ⏱️ {countdownMinutes?`${formatOffsetLabel(countdownMinutes)} · `:''}{displayDateTime(scheduledAt,tz)}
                      </Badge>
                    )}
                  </div>
                  {publishTiming==='scheduled'&&!scheduledAt&&<small className="bp-short">请点击上方快捷倒计时，或选择一个精确发布时间</small>}
                </div>
              </div>
            </div>
          </div>

          <div className="form-grid">
            <Field label="执行发布账号（可选）" hint={boundAccounts.length?'默认自动选用该专页的健康绑定账号；也可指定其中一个账号执行。':'当前专页尚未绑定账号，请先在「专页与账号绑定」中绑定账号。'}>
              <select value={accountId} onChange={e=>setAccountId(e.target.value)} disabled={!boundAccounts.length}>
                <option value="">自动选择专页健康绑定账号（推荐）</option>
                {boundAccounts.map(a=>(
                  <option key={a.id} value={a.id}>
                    {a.name||a.email||a.id}{(a.cooldown===true||a.status==='account_restricted')?'（受限冷却中）':''}
                  </option>
                ))}
              </select>
            </Field>
            {totalJobsToCreate>1&&(
              <Field label="多帖发布间隔（分钟）" hint="同时发多条或发多个位置时，同专页相邻任务间隔时间。">
                <input
                  type="number"
                  min={0}
                  max={1440}
                  value={publishInterval}
                  onChange={e=>setPublishInterval(Math.max(0,Math.min(1440,Math.round(Number(e.target.value)||0))))}
                />
              </Field>
            )}
          </div>
          {!boundAccounts.length&&pageId&&<Note tone="warning">所选专页尚未绑定 Facebook 账号，暂无法直接发布；请先绑定账号或切换为「仅导入到帖文分组」。</Note>}
        </div>
      )}
    </div>
  </Modal>;
}

const LOCAL_IMG_EXT_RE=/\.(?:png|jpe?g|webp|gif)$/i;
const LOCAL_VID_EXT_RE=/\.(?:mp4|mov|m4v|webm)$/i;

export function LibraryView({query='',openModal,navigate}) {
  const {state,run,perform,notify,tasks,confirm,call}=useMuse();const[selected,setSelected]=useState([]);const[filter,setFilter]=useState('all');const[publishFilter,setPublishFilter]=useState('all');const[groupFilterRaw,setGroupFilterRaw]=useState(()=>readSavedGroupFilter('posts'));const[batchGroup,setBatchGroup]=useState('');const[order,setOrder]=useState('imported-desc');const[dateFrom,setDateFrom]=useState('');const[dateTo,setDateTo]=useState('');const[schedulePost,setSchedulePost]=useState(null);const[bulkScheduleOpen,setBulkScheduleOpen]=useState(false);const[batchPostOpen,setBatchPostOpen]=useState(false);const[previewPost,setPreviewPost]=useState(null);const[provider,setProvider]=useState('gemini');const[videoPreviewPost,setVideoPreviewPost]=useState(null);const[dragActive,setDragActive]=useState(false);const dragCounterRef=useRef(0);const[localImportFiles,setLocalImportFiles]=useState(null);const viewMode=state.settings?.postsViewMode==='table'?'table':'card';const setViewMode=next=>{run('settings:save',{patch:{postsViewMode:next}},'');};const counts=libraryCounts(state);const mediaById=new Map(state.media.map(m=>[m.id,m]));const catCounts=libraryCategoryCounts(state.posts,state.media);const postGroups=groupsForKind(state,'posts');const postGroupCounts=groupCountsForKind(state,'posts');const ungroupedPostsCount=state.posts.filter(p=>!String(p.group||'').trim()).length;const groupFilter=resolveEffectiveGroupFilter(groupFilterRaw,postGroups);const activeGroupName=groupFilter!=='__all__'&&groupFilter!=='__ungrouped__'?groupFilter:'';const groupBoundPageId=activeGroupName?resolveDefaultPageForGroup(activeGroupName,state):'';const explicitGroupPageId=activeGroupName?(state.settings?.groupPageBindings?.[activeGroupName]||''):'';const setGroupFilter=v=>{const next=saveGroupFilter('posts',v);setGroupFilterRaw(next);};const baseRows=filterByImportedDate(state.posts.filter(p=>[p.group,p.foreign,p.zh,p.pinnedComment,p.guideNo,p.note,p.id].join(' ').toLowerCase().includes(query.toLowerCase())).filter(p=>groupFilter==='__all__'?true:groupFilter==='__ungrouped__'?!String(p.group||'').trim():String(p.group||'').trim()===groupFilter).filter(p=>filter==='all'?true:filter==='missing'?!hasCachedThumb(p)&&hasMaterial(p):classifyPostCategory(p,mediaById)===filter),dateFrom,dateTo,state.settings.timezone);const publishFilterCounts=libraryPublishFilterCounts(baseRows,state.jobs,state.records);const rows=sortRows(filterPostsByPublishStatus(baseRows,publishFilter,state.jobs,state.records),(a,b)=>comparePosts(a,b,order,counts));const selectedPosts=state.posts.filter(p=>selected.includes(p.id));const target=selectedPosts.length?selectedPosts:rows;const syncing=tasks.some(t=>['media','download','sync'].includes(t.type)&&['queued','running'].includes(t.status));const removable=state.posts.filter(p=>!state.jobs.some(j=>j.post===p.id)&&!state.records.some(r=>r.post===p.id));
  async function bindGroupDefaultPage(nextPageId){
    if(!activeGroupName)return;
    const prevMap={...(state.settings?.groupPageBindings||{})};
    if(nextPageId)prevMap[activeGroupName]=nextPageId;
    else delete prevMap[activeGroupName];
    const pageName=state.pages.find(p=>p.id===nextPageId)?.name||'';
    await perform('settings:save',{patch:{groupPageBindings:prevMap}},nextPageId?`已将分组「${activeGroupName}」绑定默认专页「${pageName}」`:`已恢复分组「${activeGroupName}」按名称自动匹配专页`);
  }
  async function openLocalFilePicker(){
    try{
      const r=await call('posts:pick-local-files',{});
      if(r?.canceled)return;
      if(!r?.files?.length){notify('未选中受支持的图片（JPG/PNG/WEBP/GIF）或视频（MP4/MOV/WEBM）文件。','warn');return;}
      setLocalImportFiles(r.files);
    }catch(e){notify(e.message||'打开文件选择器失败','error');}
  }
  function handleDragEnter(e){
    if(!e.dataTransfer?.types||!Array.from(e.dataTransfer.types).includes('Files'))return;
    e.preventDefault();
    dragCounterRef.current+=1;
    setDragActive(true);
  }
  function handleDragOver(e){
    if(!e.dataTransfer?.types||!Array.from(e.dataTransfer.types).includes('Files'))return;
    e.preventDefault();
    e.dataTransfer.dropEffect='copy';
  }
  function handleDragLeave(e){
    if(!e.dataTransfer?.types||!Array.from(e.dataTransfer.types).includes('Files'))return;
    e.preventDefault();
    dragCounterRef.current=Math.max(0,dragCounterRef.current-1);
    if(dragCounterRef.current===0)setDragActive(false);
  }
  function handleDrop(e){
    e.preventDefault();
    dragCounterRef.current=0;
    setDragActive(false);
    const dropped=Array.from(e.dataTransfer?.files||[]);
    if(!dropped.length)return;
    const valid=[];
    let ignored=0;
    for(const f of dropped){
      const fp=window.muse?.getPathForFile?window.muse.getPathForFile(f):(typeof f.path==='string'?f.path:'');
      const name=f.name||(fp?fp.split(/[\\/]/).pop():'');
      const kind=LOCAL_VID_EXT_RE.test(name)?'video':(LOCAL_IMG_EXT_RE.test(name)?'image':'');
      if(fp&&kind){
        let previewUrl='';
        if(kind==='image'&&typeof URL!=='undefined'&&typeof URL.createObjectURL==='function'){
          try{previewUrl=URL.createObjectURL(f);}catch{}
        }
        valid.push({path:fp,name,size:f.size,kind,previewUrl,isBlobPreview:Boolean(previewUrl)});
      }
      else ignored++;
    }
    if(!valid.length){
      notify('请拖放受支持的本地图片（JPG/PNG/WEBP/GIF）或视频（MP4/MOV/WEBM）文件。','warn');
      return;
    }
    if(ignored>0)notify(`已识别 ${valid.length} 个有效媒体文件，忽略 ${ignored} 个不支持的文件。`,'info');
    setLocalImportFiles(valid);
  }
  async function movePostsGroup(ids, groupName) {
    try {
      await perform('entities:assign-group', {kind: 'posts', ids, group: groupName}, groupName ? `已将 ${ids.length} 条帖文移至“${groupName}”` : `已将 ${ids.length} 条帖文移至“未分组”`);
    } catch (e) { notify(e.message, 'error'); }
  }
  async function setPostFlags(ids, patch) {
    try {
      const label = patch.mediaRepeatCount !== undefined
        ? `图片上传次数已设为 ${patch.mediaRepeatCount} 次${patch.mediaRepeatCount > 1 ? '（单帖重复上传并排展示）' : ''}`
        : (patch.fbAiLabel !== undefined ? `AI 标签已${patch.fbAiLabel?'开启':'关闭'}` : `WhatsApp 按钮已${patch.whatsappButton?'开启':'关闭'}`);
      await perform('posts:set-flags', {ids, patch}, ids.length > 1 ? `已为 ${ids.length} 条帖文：${label}` : label);
    } catch (e) { notify(e.message, 'error'); }
  }
  async function savePinnedComment(ids, pinnedComment) {
    try {
      const trimmed = String(pinnedComment || '').trim();
      await perform('posts:set-pinned-comment', {ids, pinnedComment}, trimmed ? '置顶留言已保存（发完帖将自动留言并置顶）' : '已清空置顶留言（发帖后不留评）');
    } catch (e) { notify(e.message, 'error'); }
  }
  async function quickCreatePostGroup(name) {
    await perform('groups:manage', {kind: 'posts', action: 'add', name}, `已新建帖文分组“${name}”`);
  }
  async function deleteSinglePost(post){
    if(!(await confirm('确定删除这条帖文吗？',{title:'删除帖文',confirmLabel:'删除',danger:true})))return;
    try{await perform('entity:delete',{kind:'posts',id:post.id},'帖文已删除');}
    catch(e){
      if(/被排帖或发布历史使用/.test(e.message||'')){
        const forceOk=await confirm(`${e.message}\n\n是否一并清理该帖文及其关联的排帖和发布记录？（正在执行中的任务不会被删除）`,{title:'存在关联记录，是否一并删除？',confirmLabel:'一并删除',danger:true});
        if(!forceOk)return;
        try{await perform('entity:delete',{kind:'posts',id:post.id,force:true},'已一并删除帖文及关联记录');}
        catch(e2){notify(e2.message,'error');}
        return;
      }
      notify(e.message,'error');
    }
  }
  const mediaCountOf = post => {
    if (Array.isArray(post?.mediaIds) && post.mediaIds.length > 0) return post.mediaIds.length;
    if (post?.drive) return String(post.drive).replace(/(https?:\/\/)/gi, '\n$1').split(/[\r\n,;，；|\s]+/).filter(Boolean).length;
    return post?.mediaId ? 1 : 0;
  };
  return <div className="lib-drop-zone" onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
    {dragActive&&<div className="lib-drop-overlay" aria-live="polite">
      <Icon name="upload" size={44}/>
      <strong>松开鼠标，立即导入本地图片或视频到帖文库</strong>
      <small>{activeGroupName?`将默认归入当前分组「${activeGroupName}」（弹窗内可切换分组、文案与重复上传次数）`:'支持多选拖放 JPG / PNG / WEBP / GIF 图片或 MP4 / MOV / WEBM 视频，可指定分组与重复上传次数'}</small>
    </div>}
    <SectionHead eyebrow="CONTENT LIBRARY" title="帖文库" description="把文案和网盘/本地素材整理在一起（直接把电脑图片或视频拖到窗口即可快速导入）。支持单图重复上传多张并排展示、Reels 自定义封面与发完自动置顶留言。" actions={<><Button icon="folder" variant="ghost" title="在文件管理器中打开本软件的帖文与素材缓存路径" onClick={()=>run('cache:open',{kind:'media'},'已在文件管理器中打开帖文缓存目录')}>帖文缓存路径</Button><Button icon="folder" onClick={()=>openModal({type:'groupManager',kind:'posts'})}>分组设置</Button><Button icon="image" title="从电脑选择或直接拖放图片/视频文件导入到指定分组" onClick={openLocalFilePicker}>拖放 / 本地导入</Button><Button icon="upload" onClick={()=>openModal({type:'import',kind:'posts'})}>表格导入</Button><Button icon="plus" variant="primary" onClick={()=>openModal({type:'post'})}>新建帖文</Button><Button icon="play" variant="primary" title="一次性给几百个专页排帖：选分配方式、专页、帖子，预览后自动发布，发完有回执" onClick={()=>setBatchPostOpen(true)}>批量发帖（多专页）</Button></>}/><BatchBanner navigate={navigate}/><div className="library-toolbar"><div className="segmented">{[['all','全部'],['image','图片'],['video','视频 / Reels'],['text','文字帖'],['bg','彩帖'],['missing','待补缩略图']].map(([id,text])=><button key={id} className={filter===id?'active':''} onClick={()=>setFilter(id)}>{text}{id==='missing'?'':` · ${catCounts[id]??0}`}</button>)}</div><span className="spacer"/><div className="segmented" role="group" aria-label="帖文库展示视图"><button type="button" className={viewMode==='card'?'active':''} onClick={()=>setViewMode('card')}>卡片视图</button><button type="button" className={viewMode==='table'?'active':''} onClick={()=>setViewMode('table')}>表格视图</button></div><Button icon="trash" variant="small ghost" disabled={!removable.length} onClick={async()=>{if(!(await confirm(`将删除 ${removable.length} 条没有任何排帖和发布记录的帖文（素材缓存也会一并清理），无法恢复。确定清理吗？`,{title:'清理未使用帖文',confirmLabel:'确认清理',danger:true})))return;try{const r=await perform('posts:cleanup',{});notify(`已清理 ${r?.deleted||0} 条未使用的帖文`)}catch(e){notify(e.message,'error')}}}>一键清理未使用帖文{removable.length?`（${removable.length} 条）`:''}</Button><Button icon="refresh" disabled={!target.some(hasMaterial)||syncing} onClick={()=>run('media:sync',{ids:target.filter(hasMaterial).map(p=>p.id)},'已启动素材与缩略图同步')}>{syncing?'正在同步…':selected.length?`同步所选 ${selected.length} 条`:'一键同步素材与缩略图'}</Button></div><div className="row wrap library-status-filter" role="group" aria-label="按发布与排帖状态筛选帖文"><span className="date-range-label">发布状态</span><div className="segmented library-publish-segmented">{LIBRARY_PUBLISH_FILTERS.map(({id,label})=><button key={id} type="button" className={publishFilter===id?'active':''} onClick={()=>setPublishFilter(id)}>{label} · {publishFilterCounts[id]??0}</button>)}</div>{publishFilter!=='all'&&<Button variant="small ghost" onClick={()=>setPublishFilter('all')}>重置状态</Button>}</div><div className="row wrap library-date-filter"><span className="date-range-label">帖文分组</span><SmartGroupSelect value={groupFilter} onChange={setGroupFilter} groups={postGroups} counts={postGroupCounts} totalCount={state.posts.length} ungroupedCount={ungroupedPostsCount} includeAll variant="filter" ariaLabel="按分组筛选帖文" onQuickCreate={quickCreatePostGroup} onOpenManager={()=>openModal({type:'groupManager',kind:'posts'})}/>{activeGroupName&&state.pages.length>0&&<span className="lib-group-page-bind" title="在该分组下点击「排帖 / 一键排帖」时，默认自动选中此专页"><small className="date-range-label">分组默认专页</small><SmartPageSelect pages={state.pages} value={explicitGroupPageId||groupBoundPageId} onChange={bindGroupDefaultPage} allLabel="自动按名称匹配" variant="compact" ariaLabel="绑定当前分组默认发布专页"/>{!explicitGroupPageId&&groupBoundPageId&&<Badge tone="blue">自动匹配</Badge>}</span>}<span className="date-range-label">导入日期</span><DatePicker value={dateFrom} onChange={setDateFrom} timezone={state.settings.timezone} placeholder="开始日期" max={dateTo} ariaLabel="导入开始日期"/><span className="date-range-sep">至</span><DatePicker value={dateTo} onChange={setDateTo} timezone={state.settings.timezone} placeholder="结束日期" min={dateFrom} ariaLabel="导入结束日期"/><DateRangePresets timezone={state.settings.timezone} from={dateFrom} to={dateTo} onChange={(f,t)=>{setDateFrom(f);setDateTo(t);}}/><small className="muted">时区：{state.settings.timezone}</small></div>{state.posts.length>0&&<div className="row wrap library-select"><label className="check"><input type="checkbox" checked={!!rows.length&&rows.every(p=>selected.includes(p.id))} onChange={e=>setSelected(e.target.checked?[...new Set([...selected,...rows.map(p=>p.id)])]:selected.filter(id=>!rows.some(p=>p.id===id)))}/>选择当前列表</label><small>{selectedPosts.length?`已选择 ${selectedPosts.length} 条`:`${rows.length} 条帖文`}</small><Button icon="calendar" variant="primary small" disabled={!selectedPosts.length} title={selectedPosts.length?'为所选帖文一键随机排帖（不跳转页面）':'请先勾选至少 1 条帖文'} onClick={()=>setBulkScheduleOpen(true)}>一键排帖{selectedPosts.length?`（${selectedPosts.length} 条）`:''}</Button>{selectedPosts.length>0&&<span className="row nowrap"><SmartGroupSelect value={batchGroup} onChange={setBatchGroup} groups={postGroups} counts={postGroupCounts} includeAll={false} variant="compact" ariaLabel="批量移动到分组" onQuickCreate={quickCreatePostGroup}/><Button icon="folder" variant="small" onClick={()=>movePostsGroup(selected,batchGroup)}>移至分组</Button></span>}{selected.length>0&&<span className="row nowrap post-flag-batch"><Button variant="small" onClick={()=>setPostFlags(selected,{fbAiLabel:true})}>所选开启 AI 标签</Button><Button variant="small ghost" onClick={()=>setPostFlags(selected,{fbAiLabel:false})}>关闭</Button><Button variant="small" onClick={()=>setPostFlags(selected,{whatsappButton:true})}>所选开启 WhatsApp</Button><Button variant="small ghost" onClick={()=>setPostFlags(selected,{whatsappButton:false})}>关闭</Button></span>}<span className="spacer"/><select className="compact-select" aria-label="排序" value={order} onChange={e=>setOrder(e.target.value)}><option value="imported-desc">最新导入在前</option><option value="imported-asc">最早导入在前</option><option value="published-desc">发布时间最新在前</option><option value="published-asc">发布时间最早在前</option><option value="publishedCount-desc">已发布次数多在前</option><option value="publishedCount-asc">已发布次数少在前</option><option value="pending-desc">待发布任务多在前</option><option value="pending-asc">待发布任务少在前</option></select><Button icon="trash" variant="small ghost" disabled={!selected.length} onClick={async()=>{if(!(await confirm(`将永久删除所选 ${selected.length} 条帖文及其关联的排帖和发布记录（正在执行中的任务不会被删除），无法恢复。确定删除吗？`,{title:'删除所选帖文',confirmLabel:'确认删除',danger:true})))return;try{const r=await perform('posts:delete',{ids:selected,force:true});notify(r?.deleted?`已删除 ${r.deleted} 条帖文${r?.kept?`，${r.kept} 条正在执行中已保留`:''}`:'所选帖文正在执行中，请先停止后再删除');if(r?.deleted)setSelected(selected.filter(id=>!(r.deletedIds||[]).includes(id)));}catch(e){notify(e.message,'error')}}}>删除所选{selected.length?`（${selected.length}）`:''}</Button><select className="compact-select" aria-label="AI 标签提供方" value={provider} onChange={e=>setProvider(e.target.value)}><option value="gemini">Gemini</option><option value="groq">Groq</option></select><Button icon="spark" variant="small ghost" disabled={!selected.length} onClick={()=>run('ai:tag',{provider,postIds:selected},'AI 标签已生成')}>为所选生成 AI 标签</Button></div>}{!state.posts.length?<Card><Empty icon="library" title="让每一条内容都有自己的位置" description="可直接把电脑里的图片/视频拖放到此处导入，或通过表格导入引导语与网盘素材链接。" action={<div className="row wrap" style={{gap:8,justifyContent:'center'}}><Button icon="image" variant="primary" onClick={openLocalFilePicker}>拖放 / 选择本地文件导入</Button><Button icon="upload" onClick={()=>openModal({type:'import',kind:'posts'})}>表格导入帖文</Button></div>}/></Card>:viewMode==='table'?<Card className="library-table-card"><div className="library-table-wrap"><table className="library-table"><thead><tr><th style={{width:34}}><input type="checkbox" aria-label="全选当前列表" checked={!!rows.length&&rows.every(p=>selected.includes(p.id))} onChange={e=>setSelected(e.target.checked?[...new Set([...selected,...rows.map(p=>p.id)])]:selected.filter(id=>!rows.some(p=>p.id===id)))}/></th><th>帖文内容</th><th>分组</th><th>帖文类型</th><th>置顶留言</th><th>备注</th><th>发布状态</th><th>操作</th></tr></thead><tbody>{rows.map(post=>{const mode=resolvePublishModeForView(post);const isVideoLike=mode==='video'||mode==='reels';const canRepeatImg=!isVideoLike&&mode!=='text'&&mode!=='bg_text'&&hasMaterial(post);const photoCount=mediaCountOf(post);const repeatCount=Math.min(10,Math.max(1,Math.trunc(Number(post.mediaRepeatCount)||1)));const postJobsAll=state.jobs.filter(j=>j.post===post.id&&j.status!=='canceled');const pendingCount=postJobsAll.filter(j=>!['posted','failed'].includes(j.status)).length;const postedCount=state.records.filter(r=>r.post===post.id).length;return <tr key={post.id} className={selected.includes(post.id)?'selected':''}><td><input type="checkbox" aria-label={`选择 ${postTitle(post)}`} checked={selected.includes(post.id)} onChange={()=>setSelected(toggleList(selected,post.id))}/></td><td><div className="library-table-post"><div className="library-table-thumb"><PostThumb post={post} fallback={<Icon name={hasMaterial(post)?'image':'records'} size={20}/>}/></div><div className="library-table-text"><div className="row wrap" style={{gap:5}}><code>{post.guideNo||post.id.slice(0,12)}</code>{photoCount>1&&<Badge tone="purple">{photoCount} 图</Badge>}{canRepeatImg&&repeatCount>1&&<Badge tone="blue">单帖 ×{repeatCount} 图</Badge>}</div><strong className="clamp2">{post.foreign||'不附加引导语，直接发布素材'}</strong>{post.zh&&<small className="muted clamp2">{post.zh}</small>}</div></div></td><td><SmartGroupSelect value={post.group||''} onChange={v=>movePostsGroup([post.id],v)} groups={postGroups} counts={postGroupCounts} includeAll={false} variant="compact" ariaLabel="切换帖文分组" onQuickCreate={quickCreatePostGroup}/></td><td><div className="library-table-type"><Badge tone="blue">{publishModeLabel(mode)}</Badge><div className="row wrap" style={{gap:4}}><button type="button" className={`post-flag ${post.fbAiLabel?'on':''}`} onClick={()=>setPostFlags([post.id],{fbAiLabel:!post.fbAiLabel})}><span className="post-flag-dot"/>AI</button><button type="button" className={`post-flag whatsapp ${post.whatsappButton?'on':''}`} onClick={()=>setPostFlags([post.id],{whatsappButton:!post.whatsappButton})}><span className="post-flag-dot"/>WA</button></div>{canRepeatImg&&<PostRepeatStepper post={post} compact onChange={(id,n)=>setPostFlags([id],{mediaRepeatCount:n})}/>}</div></td><td><PinnedCommentInlineInput post={post} onSave={savePinnedComment} compact/></td><td><small className="muted clamp3">{post.note||'—'}</small></td><td><div className="stack" style={{gap:4}}><Badge tone={post.mediaSyncStatus==='failed'?'red':hasCachedMedia(post)?'green':''}>{hasMaterial(post)?(post.mediaSyncStatus==='failed'?'同步失败':!hasCachedMedia(post)?'待同步素材':'已同步'):'无需下载'}</Badge><small className="muted">已发 <strong>{postedCount}</strong> 次{pendingCount>0?` · 待发 ${pendingCount}`:''}</small></div></td><td><div className="row wrap" style={{gap:5}}><Button icon="calendar" variant="primary small" onClick={()=>setSchedulePost(post)}>排帖</Button><Button icon="edit" variant="small" onClick={()=>openModal({type:'post',entity:post})}>编辑</Button><Button icon="eye" variant="small ghost" onClick={()=>setPreviewPost(post)}>预览</Button>{isVideoLike&&<Button icon="play" variant="small ghost" onClick={()=>setVideoPreviewPost(post)}>视频</Button>}<IconButton icon="trash" label="删除帖文" onClick={()=>deleteSinglePost(post)}/></div></td></tr>})}</tbody></table></div></Card>:<div className="post-grid">{rows.map(post=>{const mode=resolvePublishModeForView(post);const legacy=isLegacyCompositePost(post);const isVideoLike=mode==='video'||mode==='reels';const canRepeatImg=!isVideoLike&&mode!=='text'&&mode!=='bg_text'&&hasMaterial(post);const repeatCount=Math.min(10,Math.max(1,Math.trunc(Number(post.mediaRepeatCount)||1)));const videoMeta=isVideoLike?videoMetaForPost(post,mediaById):null;const photoCount=mediaCountOf(post);const postJobsAll=state.jobs.filter(j=>j.post===post.id&&j.status!=='canceled');const scheduledCount=postJobsAll.length;const pendingCount=postJobsAll.filter(j=>!['posted','failed'].includes(j.status)).length;const postedCount=state.records.filter(r=>r.post===post.id).length;return <Card className={`post-card ${selected.includes(post.id)?'selected':''}`} key={post.id}><div className="post-visual"><PostThumb post={post} fallback={<div className="post-placeholder"><Icon name={hasMaterial(post)?'image':'records'} size={34}/><span>{hasMaterial(post)?'同步后显示缩略图':'文字帖'}</span></div>}/><label className="card-checkbox" aria-label={`选择 ${postTitle(post)}`}><input type="checkbox" checked={selected.includes(post.id)} onChange={()=>setSelected(toggleList(selected,post.id))}/></label>{isVideoLike&&<span className="post-video-play" aria-label={mode==='reels'?'Reels 短视频':'视频帖文'}><Icon name="play" size={26}/></span>}<span className="post-type">{publishModeLabel(mode)}{photoCount>1?` · ${photoCount} 张图`:''}{canRepeatImg&&repeatCount>1?` · ×${repeatCount} 上传`:''}</span><div className="post-visual-counts">{postedCount>0&&<span className="post-published-count" title={`该帖文已真实发布 ${postedCount} 次`}><Icon name="check" size={13}/>已发 {postedCount} 次</span>}{scheduledCount>0&&<span className="post-scheduled-count" title={`共排帖 ${scheduledCount} 次：进行中 ${pendingCount} 条，已发布 ${postedCount} 次`}><Icon name="calendar" size={12}/>已排 {scheduledCount} 次</span>}</div></div><div className="post-imported">导入时间：{post.importedAt?displayDateTime(post.importedAt,state.settings.timezone):'未记录导入日期'}</div>{videoMeta&&<div className="post-video-meta"><span>视频时长：{videoMeta.durationText}</span><span>文件大小：{videoMeta.sizeText}</span></div>}<div className="post-body"><div className="row wrap"><code>{post.guideNo||post.id.slice(0,16)}</code>{post.group?<Badge tone="blue">{post.group}</Badge>:<Badge tone="gray">未分组</Badge>}{(post.cover||post.coverMedia)&&<Badge tone="purple">{post.coverMedia?'封面已缓存':'含封面'}</Badge>}<span className="spacer"/>{photoCount>1&&<Badge tone="purple">多图 · {photoCount} 张</Badge>}</div><div className="inline-group-row"><small className="muted">分组</small><SmartGroupSelect value={post.group||''} onChange={v=>movePostsGroup([post.id],v)} groups={postGroups} counts={postGroupCounts} includeAll={false} variant="compact" ariaLabel="切换帖文分组" onQuickCreate={quickCreatePostGroup}/></div><div className="post-flag-row"><button type="button" className={`post-flag ${post.fbAiLabel?'on':''}`} aria-pressed={post.fbAiLabel===true} title="发布时在 Facebook 编辑器里开启「AI 标签」" onClick={()=>setPostFlags([post.id],{fbAiLabel:!post.fbAiLabel})}><span className="post-flag-dot"/>AI 标签 · {post.fbAiLabel?'开':'关'}</button><button type="button" className={`post-flag whatsapp ${post.whatsappButton?'on':''}`} aria-pressed={post.whatsappButton===true} title="专页主页发布时添加 WhatsApp 按钮（小组不支持）" onClick={()=>setPostFlags([post.id],{whatsappButton:!post.whatsappButton})}><span className="post-flag-dot"/>WhatsApp 按钮 · {post.whatsappButton?'开':'关'}</button></div>{canRepeatImg&&<PostRepeatStepper post={post} onChange={(id,n)=>setPostFlags([id],{mediaRepeatCount:n})}/>}<h3 className="clamp3">{post.foreign||'不附加引导语，直接发布素材'}</h3><PostZhBlock text={post.zh}/><PinnedCommentInlineInput post={post} onSave={savePinnedComment}/>{post.note&&<small className="muted clamp2">备注：{post.note}</small>}{Array.isArray(post.aiTags)&&post.aiTags.length>0&&<div className="tags">{post.aiTags.slice(0,4).map((x,i)=><Badge key={i}>{String(x)}</Badge>)}</div>}<div className="row wrap post-status"><Badge tone={post.mediaSyncStatus==='failed'?'red':hasCachedMedia(post)?'green':''}>{hasMaterial(post)?(post.mediaSyncStatus==='failed'?'同步失败':!hasCachedMedia(post)?'待同步素材':hasCachedThumb(post)?'素材与缩略图已同步':'已下载 · 待补缩略图'):'无需下载'}</Badge>{legacy?<Badge tone="red">历史拼接图已停用</Badge>:mode==='local_composite'&&post.compositeMedia?<Badge tone="green">本地拼接图（模式⑦）</Badge>:isBackgroundMode(mode)&&post.bgId?<Badge tone="blue">背景样式 {post.bgId}</Badge>:null}{post.autoEditPolicy?.enabled===true?<Badge tone="purple">{post.autoEditPolicy.mode==='full'?'完整改帖':'只追表情'} ×{post.autoEditPolicy.rounds||10}</Badge>:post.autoEditPolicy?.enabled===false?<Badge tone="gray">不自动改帖</Badge>:null}<span className={`post-count-highlight ${postedCount>0?'published':''}`} title={`累计真实发布 ${postedCount} 次 · 排帖中 ${pendingCount} 条`}>已发 <strong>{postedCount}</strong> 次{pendingCount>0?<em> · 待发 {pendingCount}</em>:''}</span></div>{post.mediaSyncError&&<p className="inline-error clamp2" title={post.mediaSyncError}>{post.mediaSyncError}</p>}{legacy&&<p className="inline-error clamp2" title={post.compositeLegacyNote||''}>历史拼接图已停用：V8.1.8 的上下拼接图不再用于发布；彩色背景模式只发原始正文＋背景样式 ID＋原始图片。拼接图文件已保留，可在编辑里清除。</p>}{mode==='local_composite'&&!post.compositeMedia&&<p className="inline-error clamp2">模式 ⑦ 还没生成拼接图——排帖会被拦截，请先点“本地拼接”生成，不会静默发原图。</p>}{post.compositeError&&<p className="inline-error clamp2" title={post.compositeError}>{post.compositeError}</p>}{mode==='local_composite'&&post.compositeMedia&&<p className="muted clamp2">已生成模式 ⑦ 拼接图{post.compositeMeta?.width?` · ${post.compositeMeta.width}×${post.compositeMeta.height}`:''}{post.publishCaptionWithComposite===true?' · 发布时正文会再发一遍引导语':' · 正文不重复发引导语'}</p>}{isBackgroundMode(mode)&&<p className="muted clamp2">彩色背景模式：正文逐字照发，背景由 Facebook 按样式 ID {post.bgId} 渲染，原始图片作附件；不需要拼接图。</p>}<div className="post-actions"><Button icon="calendar" variant="primary" onClick={()=>setSchedulePost(post)}>排帖</Button><Button icon="edit" variant="small" onClick={()=>openModal({type:'post',entity:post})}>编辑</Button><Button icon="eye" variant="small" onClick={()=>setPreviewPost(post)}>预览</Button>{mode==='local_composite'&&<Button icon="image" variant="small ghost" onClick={()=>openModal({type:'composite',post})}>本地拼接</Button>}{isVideoLike&&<Button icon="play" variant="small" onClick={()=>setVideoPreviewPost(post)}>视频预览</Button>}<span className="spacer"/>{hasMaterial(post)&&<IconButton icon="refresh" label="同步素材和缩略图" onClick={()=>run('media:sync',{ids:[post.id]},'已启动素材同步')}/>}<IconButton icon="folder" label="打开本地素材文件夹" disabled={!hasCachedMedia(post)} onClick={()=>run('media:reveal',{mediaId:post.mediaId||postDisplayThumb(post)},'已在文件管理器中打开素材位置')}/><IconButton icon="download" label="下载本地素材" disabled={!hasCachedMedia(post)} onClick={()=>run('media:download',{mediaId:post.mediaId||post.compositeMedia})}/><IconButton icon="trash" label="删除帖文" onClick={()=>deleteSinglePost(post)}/></div></div></Card>})}</div>}{state.posts.length>0&&!rows.length&&<Empty title="没有符合条件的帖文" description="调整筛选条件或搜索内容。"/>}{tasks.some(t=>['media','download','sync'].includes(t.type))&&<Card title="素材同步进度" className="space-top"><TaskProgress tasks={tasks.filter(t=>['media','download','sync'].includes(t.type))} compact/></Card>}{localImportFiles&&<LocalFilesImportModal initialFiles={localImportFiles} defaultGroup={activeGroupName} onClose={()=>setLocalImportFiles(null)}/>}{schedulePost&&<SchedulePostModal post={schedulePost} activeGroup={activeGroupName} onClose={()=>setSchedulePost(null)} navigate={navigate}/>}{bulkScheduleOpen&&selectedPosts.length>0&&<BulkScheduleModal posts={selectedPosts} activeGroup={activeGroupName} onClose={()=>setBulkScheduleOpen(false)} onCreated={()=>{setBulkScheduleOpen(false);}} navigate={navigate}/>}{batchPostOpen&&<BatchPostModal selectedIds={selected} onClose={()=>setBatchPostOpen(false)} navigate={navigate}/>}{previewPost&&<Modal title="帖文预览" wide onClose={()=>setPreviewPost(null)}><PostPreview post={previewPost}/></Modal>}{videoPreviewPost&&<Modal title="视频预览" wide onClose={()=>setVideoPreviewPost(null)}><div className="stack"><video className="v8111-c2-video" controls preload="metadata" src={mediaURL(videoPreviewPost.mediaId)}>您的浏览器不支持视频播放。</video><small className="muted">视频时长：{videoMetaForPost(videoPreviewPost,mediaById).durationText}（现有媒体记录无时长字段，不编造） · 文件大小：{videoMetaForPost(videoPreviewPost,mediaById).sizeText} · 导入时间：{videoPreviewPost.importedAt?displayDateTime(videoPreviewPost.importedAt,state.settings.timezone):'未记录导入日期'}</small>{videoPreviewPost.foreign&&<div className="caption-block">{videoPreviewPost.foreign}</div>}{videoPreviewPost.zh&&<div className="post-zh-box"><div className="post-zh-head"><span className="post-zh-label">中文内容</span></div><p className="post-translation">{videoPreviewPost.zh}</p></div>}<Note>浏览器原生 video 元素预览本地已同步的视频文件；不是 Facebook 上的实际播放效果。</Note></div></Modal>}</div>;
}


// Per-post scheduling: opened from the library card. One post, one Page,
// one target = one job; several accounts are the same job's fallback
// chain (first checked posts first, the rest only if it cannot post).
// Layout is two columns: the post on the left, the Page / accounts /
// targets on the right, so one glance shows which Page posts to which
// Group and which positions are already done — no page-flipping.
export function SchedulePostModal({post,activeGroup='',onClose,navigate}) {
  const {state,perform,notify,run,call}=useMuse();
  const effectiveGroup=String(activeGroup||post?.group||'').trim();
  const matchedGroupPageId=resolveDefaultPageForGroup(effectiveGroup,state);
  const initialPage=matchedGroupPageId||state.pages[0]?.id||'';
  const [pageId,setPageId]=useState(initialPage);
  const [targets,setTargets]=useState(()=>initialPage&&positionStatus(post.id,initialPage,'@page',state.jobs,state.records).kind==='free'?['@page']:[]);
  // V8.1.63: 单位置多次排帖数量（默认 1，可 +/- 调整或手动编辑 1–50）+ 已灰位置重新启用（单点/勾选批量启用）
  const [targetCounts,setTargetCounts]=useState({});
  const [reEnabledTargets,setReEnabledTargets]=useState([]);
  const [reEnableChecked,setReEnableChecked]=useState([]);
  const [accounts,setAccounts]=useState([]);
  const [mode,setMode]=useState('automatic');
  // V8.1.10: 彩色背景发布方式 —— 直接适配自动发布是主路径; 人工
  // 插件辅助是降级 fallback (任务进等待人工操作, 调度器不派发)。
  // 执行方式选“浏览器准备”时, 彩色背景任务一律改走人工 (主进程
  // createJobs 里强制, 见 domain.cjs)。
  const [colorBgMethod,setColorBgMethod]=useState('color-bg-direct');
  // V8.1.7: 默认不是草稿 —— 新建即 armed, 到时间自动执行; 只有勾选
  // “保存为草稿”才进 draft, 须在排帖列表手动启动。
  const [saveAsDraft,setSaveAsDraft]=useState(false);
  const fallbackInterval=state.settings.defaultPageIntervalMinutes ?? state.settings.publishIntervalMinutes ?? 15;
  const [interval,setInterval]=useState(fallbackInterval);
  const parsedInterval=interval===''||interval===null||interval===undefined?fallbackInterval:Number(interval);
  const safeInterval=Number.isFinite(parsedInterval)&&parsedInterval>=0?Math.min(1440,Math.trunc(parsedInterval)):fallbackInterval;
  // V8.1.11 C1 路 (P1-4): 默认开始时间 = 现在 + 配置中心的默认排帖
  // 延迟时间 (默认 3 分钟, 设置键 defaultScheduleDelayMs); 快捷按钮
  // 默认选中与该延迟对应的分钟选项 (默认 3 分钟后)。
  const defaultDelayMs=Number(state.settings.defaultScheduleDelayMs ?? 180000);
  const defaultDelaySafe=Number.isFinite(defaultDelayMs)&&defaultDelayMs>=0?defaultDelayMs:180000;
  const [quick,setQuick]=useState(QUICK_MINUTES.find(o=>o.minutes*60000===defaultDelaySafe)?.id||'custom');
  const [start,setStart]=useState(new Date(Date.now()+defaultDelaySafe).toISOString());
  const [todayTime,setTodayTime]=useState(zonedInput(new Date(Date.now()+defaultDelaySafe).toISOString(),state.settings.timezone).slice(11,16));
  const [tomorrowTime,setTomorrowTime]=useState(zonedInput(new Date(Date.now()+defaultDelaySafe).toISOString(),state.settings.timezone).slice(11,16));
  function pickQuick(id){
    setQuick(id);
    if(id==='custom')return;
    const iso=quickStartISO(id,Date.now(),state.settings.timezone,id==='today'?todayTime:id==='tomorrow'?tomorrowTime:'');
    if(iso)setStart(iso);
  }
  function pickDayTime(id,value){
    if(id==='today')setTodayTime(value);else setTomorrowTime(value);
    const iso=quickStartISO(id,Date.now(),state.settings.timezone,value);
    if(iso)setStart(iso);
  }
  // V8.1.5: group search (task 7) — query + quick filters. Selection lives
  // in `targets` and is never rebuilt from the filtered list, so a group
  // stays checked when the search changes.
  const [groupQuery,setGroupQuery]=useState('');
  const [showSelectedOnly,setShowSelectedOnly]=useState(false);
  const [showAvailableOnly,setShowAvailableOnly]=useState(false);
  // V8.1.11 C2 路 (P2-3): 小组列表按人数排序 (默认人数从多到少, 未知排最后)
  // 与已发布次数统计。
  const [groupSort,setGroupSort]=useState('member-desc');
  const stats=groupStats(state);
  const page=state.pages.find(p=>p.id===pageId);
  // Bound accounts come from the shared resolver (binding.mjs), not an
  // inline `===` filter: it matches numeric vs string IDs and drops
  // dangling references instead of emptying the whole list.
  const bound=resolveBoundAccounts(pageId,state.bindings,state.accounts);
  const groupIds=state.pools.filter(p=>p.page===pageId&&p.enabled!==false).map(p=>p.group);
  const positions=[{id:'@page',name:'专页主页',avatarMedia:page?.avatarMedia},...state.groups.filter(g=>groupIds.includes(g.id))];
  const statusOf=targetId=>positionStatus(post.id,pageId,targetId,state.jobs,state.records);
  const clampQty=v=>{const n=Math.trunc(Number(v));return Number.isFinite(n)?Math.min(50,Math.max(1,n)):1;};
  const countOf=id=>clampQty(targetCounts[id]??1);
  const isUnlockedTarget=id=>statusOf(id).kind==='free'||reEnabledTargets.includes(id);
  const stepTargetCount=(id,delta)=>{
    const next=clampQty(countOf(id)+delta);
    setTargetCounts(prev=>({...prev,[id]:next}));
    setTargets(prev=>prev.includes(id)?prev:[...prev,id]);
  };
  const editTargetCount=(id,raw)=>{
    const clean=String(raw??'').replace(/[^\d]/g,'');
    if(!clean){setTargetCounts(prev=>({...prev,[id]:''}));return;}
    const next=clampQty(clean);
    setTargetCounts(prev=>({...prev,[id]:next}));
    setTargets(prev=>prev.includes(id)?prev:[...prev,id]);
  };
  const normalizeTargetCount=id=>{
    setTargetCounts(prev=>({...prev,[id]:clampQty(prev[id]??1)}));
  };
  const enableReservedTargets=ids=>{
    const valid=[...new Set((ids||[]).filter(id=>statusOf(id).kind!=='free'))];
    if(!valid.length)return;
    setReEnabledTargets(prev=>[...new Set([...prev,...valid])]);
    setTargets(prev=>[...new Set([...prev,...valid])]);
    setReEnableChecked(prev=>prev.filter(id=>!valid.includes(id)));
  };
  const disableReEnabledTarget=id=>{
    setReEnabledTargets(prev=>prev.filter(x=>x!==id));
    setTargets(prev=>prev.filter(x=>x!==id));
  };
  const available=targets.filter(t=>isUnlockedTarget(t));
  const expandedPlan=[];
  for(const t of available){
    const qty=countOf(t);
    const allowRepeat=statusOf(t).kind!=='free'||qty>1;
    for(let k=0;k<qty;k++){
      expandedPlan.push({target:t,repeatIndex:k+1,repeatTotal:qty,allowRepeat});
    }
  }
  const lockedPositions=positions.filter(t=>!isUnlockedTarget(t.id));
  const lockedGroupPositions=lockedPositions.filter(t=>t.id!=='@page');
  const activeCheckedLocked=reEnableChecked.filter(id=>!isUnlockedTarget(id));
  const allLockedSelected=lockedPositions.length>0&&lockedPositions.every(t=>activeCheckedLocked.includes(t.id));
  // V8.1.64: 默认自动勾选该专页下全部“已验证且未冷却”的健康账号（按顺序首号先发、其余作备用链），
  // 避免只勾选 1 个账号导致失败时无法换号；若无已验证账号则回退选首个账号。
  const verifiedHealthyBound=bound.filter(a=>a.status==='verified'&&a.cooldown!==true);
  const defaultAccounts=verifiedHealthyBound.length?verifiedHealthyBound.map(a=>a.id):(bound.length?[bound[0].id]:[]);
  const chosenAccounts=accounts.length?accounts:defaultAccounts;
  const firstAccount=bound.find(a=>a.id===chosenAccounts[0]);
  const canCreate=!!pageId&&expandedPlan.length>0&&chosenAccounts.length>0;
  const postJobs=state.jobs.filter(j=>j.post===post.id&&j.status!=='canceled');
  const postRecords=state.records.filter(r=>r.post===post.id);
  // V8.1.5: start time as ISO + the per-task preview. expandSchedule()
  // mirrors the main process (createJobs: first + i * interval), so the
  // preview shows exactly what createJobs will create; the main process
  // remains the authority. An invalid start yields no preview, never a
  // guessed time.
  const startISO=(start&&!Number.isNaN(Date.parse(start)))?new Date(start).toISOString():'';
  // V8.1.6: try the backend preview (jobs:preview-times, planPageTimes)
  // first; while that channel is not wired, fall back to the local
  // start + index * interval expansion and say so — the created jobs
  // remain authoritative either way.
  const [backendPreview,setBackendPreview]=useState(null);
  const availableKey=expandedPlan.map(x=>`${x.target}:${x.repeatIndex}`).join(',');
  useEffect(()=>{let alive=true;if(!startISO||!expandedPlan.length){setBackendPreview(null);return undefined;}call('jobs:preview-times',{pages:expandedPlan.map(()=>pageId),startAt:startISO,intervalMinutes:safeInterval}).then(r=>{if(!alive)return;const list=Array.isArray(r)?r:r?.times;if(Array.isArray(list)&&list.length)setBackendPreview(list.map(t=>typeof t==='string'?{time:t,autoDelayed:false,autoDelayReason:''}:t));else setBackendPreview(null);}).catch(()=>{if(alive)setBackendPreview(null);});return()=>{alive=false;};},[startISO,safeInterval,availableKey,pageId]);
  const localPreview=expandSchedule(startISO,safeInterval,expandedPlan.length).map(t=>({time:t,autoDelayed:false,autoDelayReason:''}));
  const previewTimes=backendPreview||localPreview;
  const previewFromBackend=!!backendPreview;
  // V8.1.11 C1 路: 任务安排文案 (设计稿口径) 与今天已过顺延提示。
  const firstText=quick==='now'?'立即':(quick==='today'||quick==='tomorrow'||quick==='custom')?(startISO?displayDateTime(startISO,state.settings.timezone):'—'):(QUICK_MINUTES.find(o=>o.id===quick)?.label||'—');
  const todayRolled=quick==='today'&&!!startISO&&zonedDate(startISO,state.settings.timezone)!==zonedDate(new Date().toISOString(),state.settings.timezone);
  // V8.1.5: groups only (the @page position is rendered separately above
  // the search box); the search filters this list, never `targets`.
  const groupPositions=positions.filter(t=>t.id!=='@page');
  const visibleGroups=[...groupPositions.filter(t=>matchGroup(t,groupQuery)&&(!showSelectedOnly||targets.includes(t.id))&&(!showAvailableOnly||isUnlockedTarget(t.id)))].sort((a,b)=>compareGroups(a,b,groupSort,stats));
  function pickPage(id){setPageId(id);setAccounts([]);setTargetCounts({});setReEnabledTargets([]);setReEnableChecked([]);setTargets(positionStatus(post.id,id,'@page',state.jobs,state.records).kind==='free'?['@page']:[]);}
  async function create(){
    if(!pageId)throw Error('请先选择专页。');
    if(!expandedPlan.length)throw Error('请至少选择一个发布位置（已灰置位置可点击「启用」或勾选后「批量启用」）。');
    if(!chosenAccounts.length)throw Error('所选专页还没有绑定账号，请先在“小组池”中绑定。');
    if(expandedPlan.length>500)throw Error('本批最多安排 500 条任务，请缩小选择范围或降低单位置次数。');
    if(!startISO)throw Error('请选择有效的开始发布时间。');
    // V8.1.23: 5 合成图还没生成合成图时，排帖前自动生成，不用再手动点“本地拼接”。
    if(resolvePublishModeForView(post)==='local_composite'&&!post.compositeMedia){notify('正在自动生成合成图…');await perform('media:generate-composite',{postId:post.id},'');}
    // V8.1.31/V8.1.63: 多位置或多轮次排帖时自然错开不同目标，同一位置多次发布按轮次交错展开
    const orderedPlan=expandedPlan.length>1?[...expandedPlan].sort((a,b)=>(a.repeatIndex-b.repeatIndex)||(Math.random()-0.5)):expandedPlan;
    const jobs=await perform('jobs:create',{entries:orderedPlan.map(item=>({post:post.id,page:pageId,target:item.target,accounts:chosenAccounts,...(item.allowRepeat?{allowRepeat:true}:{})})),startAt:startISO,intervalMinutes:safeInterval,mode,draft:saveAsDraft,randomizeTimes:orderedPlan.length>1,colorBgPublishMethod:isBackgroundMode(resolvePublishModeForView(post))?colorBgMethod:'color-bg-direct'});
    if(effectiveGroup&&pageId&&state.settings?.groupPageBindings?.[effectiveGroup]!==pageId){
      call('settings:save',{patch:{groupPageBindings:{...(state.settings?.groupPageBindings||{}),[effectiveGroup]:pageId}}}).catch(()=>{});
    }
    notify(saveAsDraft?`已保存 ${jobs?.length||orderedPlan.length} 条草稿，可在专页排帖中启动任务。`:`已创建 ${jobs?.length||orderedPlan.length} 条排帖，到计划时间自动执行（当前留在帖文库）。`);
    onClose();
  }
  // V8.1.63: 每个发布位置（专页主页与所有小组）在“可排帖”左侧增加「- [数量] +」步进器（支持手动编辑，填 2 即同位置发 2 次）；
  // 已发布/已排帖位置默认变灰锁定防误重，支持单行点「启用」或勾选多行后点「批量启用」再次排帖。
  function positionRow(target){
    const st=statusOf(target.id);
    const originallyReserved=st.kind!=='free';
    const isReEnabled=originallyReserved&&reEnabledTargets.includes(target.id);
    const locked=originallyReserved&&!isReEnabled;
    const checked=locked?activeCheckedLocked.includes(target.id):targets.includes(target.id);
    const [tone,baseLabel]=positionBadge[st.kind]||['',''];
    const label=isReEnabled?'已启用 · 可再排':(st.otherPage?(st.kind==='published'?'其他专页已发布 · 已灰置':'其他专页已排帖 · 已灰置'):(locked?`${baseLabel} · 不可再排`:baseLabel));
    const badgeTone=isReEnabled?'blue':tone;
    const toggleRow=()=>{
      if(locked)setReEnableChecked(prev=>toggleList(prev,target.id));
      else setTargets(prev=>toggleList(prev,target.id));
    };
    const qtyVal=targetCounts[target.id]===''?'':countOf(target.id);
    return <div key={target.id} className={`target-row ${locked?'reserved':''} ${isReEnabled?'reenabled':''} ${checked?'selected':''}`} onClick={toggleRow}>
      <input
        type="checkbox"
        checked={checked}
        aria-label={locked?`勾选以批量启用 ${target.name}`:`选择发布位置 ${target.name}`}
        title={locked?'勾选后点击「批量启用」即可再次排帖':'勾选以安排发布'}
        onClick={e=>e.stopPropagation()}
        onChange={toggleRow}
      />
      <Avatar entity={target} size={34} onImageError={url=>reportAvatarFailure('小组',target,url)}/>
      <span style={{minWidth:0,flex:1}}>
        <strong>{target.name}</strong>
        <small>{target.id==='@page'?(st.otherPage?'其他专页已发/排过专页主页（默认灰置，启用后可再次发布）':'以专页身份发到主页'):target.tag||'专页小组池'}{st.job&&['scheduled','running','review','failed'].includes(st.kind)?` · 计划 ${displayDate(st.job.time,state.settings.timezone)}`:''}{st.job?.error&&st.kind==='failed'?` · ${st.job.error}`:''}</small>
        {target.id!=='@page'&&<small>{formatMemberCount(target)}｜已发布 {stats.publishedCount.get(target.id)||0} 次{isReEnabled?' · 已重新启用，可再次排帖':st.otherPage?' · 其他专页已发/排到此小组（默认灰置，可启用）':st.kind==='published'?' · 本帖文已发布（默认灰置，可启用）':st.kind==='free'?' · 可以发布':' · 已安排（默认灰置，可启用）'}</small>}
        {st.record?.link&&<small className="break-all">{st.record.link}</small>}
      </span>
      <span className="spacer"/>
      {!locked&&(
        <div className="target-qty-stepper" onClick={e=>e.stopPropagation()} title="设置该位置本次排帖次数（可点 +/- 或直接输入数字，例如 2 表示同位置发 2 次）">
          <button type="button" className="target-qty-btn" aria-label={`减少 ${target.name} 排帖次数`} disabled={countOf(target.id)<=1} onClick={()=>stepTargetCount(target.id,-1)}>−</button>
          <input
            type="number"
            className="target-qty-input"
            min="1"
            max="50"
            step="1"
            aria-label={`${target.name} 排帖次数`}
            value={qtyVal}
            onChange={e=>editTargetCount(target.id,e.target.value)}
            onBlur={()=>normalizeTargetCount(target.id)}
          />
          <button type="button" className="target-qty-btn" aria-label={`增加 ${target.name} 排帖次数`} disabled={countOf(target.id)>=50} onClick={()=>stepTargetCount(target.id,1)}>+</button>
        </div>
      )}
      {locked&&<Button variant="small" className="target-reenable-btn" onClick={e=>{e.stopPropagation();enableReservedTargets([target.id]);}}>启用</Button>}
      {badgeTone?<Badge tone={badgeTone}>{label}</Badge>:<Badge>{label}</Badge>}
      {isReEnabled&&<Button variant="small ghost" onClick={e=>{e.stopPropagation();disableReEnabledTarget(target.id);}}>恢复灰置</Button>}
      {st.record?.link&&<Button variant="small ghost" onClick={e=>{e.stopPropagation();run('external:open',{url:st.record.link});}}>打开链接</Button>}
    </div>;
  }
  return <Modal title="安排发布" description={`为“${postTitle(post)}”选择专页、小组、次数和时间。发完默认变灰防误重，点击「启用」或批量启用可再次排帖，调高数量可在同一位置发多次。`} wide onClose={onClose} onSubmit={create} submitLabel={expandedPlan.length?`创建 ${expandedPlan.length} 条排帖`:'没有可新建的排帖'} submitVariant="primary" submitStyle={{minHeight:48,padding:'12px 26px',fontSize:14}} submitDisabled={!canCreate} footer={<span><small className="muted">已选 {available.length} 个位置 · 预计创建 {expandedPlan.length} 条排帖</small></span>}>
    <div style={{display:'flex',gap:20,alignItems:'flex-start'}}>
      <div className="schedule-left" style={{flex:'0 0 340px',minWidth:0}}>
        <div className="stack">
          <PostPreview post={post} page={page}/>
          {isLegacyCompositePost(post)&&<Note tone="warning">历史拼接图已停用：这条帖文带有 V8.1.8 的上下拼接图，排帖时不会用它，只发原始正文＋背景样式 ID＋原始图片。</Note>}
          {isBackgroundMode(resolvePublishModeForView(post))&&<Note>彩色背景模式：正文逐字照发（{post.foreign||'无正文'}），背景由 Facebook 按样式 ID {post.bgId} 渲染，原始图片作附件。</Note>}
          {resolvePublishModeForView(post)==='reels'&&<Note>Reels 短视频模式：专页主页任务会自动走 Facebook Reels 发布并上传自定义封面{post.cover||post.coverMedia?'（已配置封面）':'（未配置封面）'}；若同时勾选小组，小组任务将自动按普通视频帖发布。</Note>}
          {post.zh&&<p style={{whiteSpace:'pre-wrap',wordBreak:'break-word',maxHeight:220,overflow:'auto'}}>{post.zh}</p>}
          <div className="row wrap"><Badge tone={post.mediaSyncStatus==='failed'?'red':hasCachedMedia(post)?'green':''}>{hasMaterial(post)?(post.mediaSyncStatus==='failed'?'同步失败':!hasCachedMedia(post)?'待同步素材':hasCachedThumb(post)?'素材与缩略图已同步':'已下载 · 待补缩略图'):'无需下载'}</Badge><small>{post.guideNo||post.id.slice(0,16)}</small></div>
          <div className="post-meta-lines">
            <small>导入时间：{post.importedAt?displayDateTime(post.importedAt,state.settings.timezone):'未记录导入日期'}</small>
            <small>已发布次数：{postRecords.length} 次</small>
            <small>当前排帖数量：{postJobs.filter(j=>!['posted','failed'].includes(j.status)).length} 条进行中（共 {postJobs.length} 条）</small>
            <small>排帖日期：{startISO?zonedDate(startISO,state.settings.timezone):'—'}</small>
          </div>
          {post.mediaSyncError&&<p className="inline-error" title={post.mediaSyncError}>{post.mediaSyncError}</p>}
          <Field label={`安排发布时间 · ${state.settings.timezone}`}><div className="v8111-quick-pills">{QUICK_MINUTES.map(o=><button key={o.id} type="button" className={`v8111-quick-pill ${quick===o.id?'active':''}`} onClick={()=>pickQuick(o.id)}>{o.label}</button>)}<button type="button" className={`v8111-quick-pill ${quick==='today'?'active':''}`} onClick={()=>pickQuick('today')}>今天指定时间</button><button type="button" className={`v8111-quick-pill ${quick==='tomorrow'?'active':''}`} onClick={()=>pickQuick('tomorrow')}>明天指定时间</button><button type="button" className={`v8111-quick-pill ${quick==='custom'?'active':''}`} onClick={()=>pickQuick('custom')}>自定义</button></div>
          {(quick==='today'||quick==='tomorrow')&&(()=>{const cur=(quick==='today'?todayTime:tomorrowTime)||'09:00';const [hh,mm]=cur.split(':');return <div className="row v8111-quick-time-row"><span className="date-range-label">{quick==='today'?'今天几点':'明天几点'}</span><div className="sf-time-selects"><select aria-label="小时" value={hh||'09'} onChange={e=>pickDayTime(quick,`${e.target.value}:${mm||'00'}`)}>{Array.from({length:24},(_,i)=>String(i).padStart(2,'0')).map(h=><option key={h} value={h}>{h} 时</option>)}</select><span>:</span><select aria-label="分钟" value={mm||'00'} onChange={e=>pickDayTime(quick,`${hh||'09'}:${e.target.value}`)}>{Array.from({length:60},(_,i)=>String(i).padStart(2,'0')).map(m=><option key={m} value={m}>{m} 分</option>)}</select></div><small className="muted">{quick==='today'?'按所选时区的墙钟时间；今天该时间已过会自动顺延到明天。':'按所选时区的墙钟时间。'}</small></div>;})()}
          {quick==='custom'&&<DateTimePicker value={start} onChange={v=>setStart(v)} timezone={state.settings.timezone} label="开始发布时间"/>}
          {quick!=='custom'&&<small className="muted">第一条任务开始时间：{startISO?displayDateTime(startISO,state.settings.timezone):'—'}{todayRolled?'（今天该时间已过，已顺延到明天）':''}</small>}
          </Field>
          <div className="v8111-delay-summary"><small>任务安排：第一条任务将在 {firstText} 进入执行队列，后续同专页任务在上一条任务结束 {safeInterval} 分钟后启动。</small><small className="muted">默认排帖延迟时间只决定第一条任务什么时候开始；同专页发布间隔只决定上一条完整任务结束后等多久再开始下一条；两者互不干扰。默认延迟可在配置中心改。</small></div>
          <Field label="同专页发布间隔（分钟）"><input type="number" min="0" max="1440" step="1" value={interval} onChange={e=>setInterval(e.target.value)}/></Field>
          <div className="segmented">{[2,5,15,30,60].map(m=><button key={m} type="button" className={safeInterval===m?'active':''} onClick={()=>setInterval(m)}>{m} 分钟</button>)}</div>
          <small className="muted">同专页发布间隔：上一条完整任务结束后开始计时（本批按 {safeInterval} 分钟排开并执行；配置中心默认 {fallbackInterval} 分钟）。</small>
          <Field label="预计发布时间预览">{previewTimes.length?<div className="schedule-preview">{previewTimes.map((entry,i)=>{const planItem=expandedPlan[i];const target=positions.find(p=>p.id===planItem?.target);const repTag=planItem?.repeatTotal>1?`（第 ${planItem.repeatIndex}/${planItem.repeatTotal} 次）`:'';return <div key={`${entry.time}-${i}`} className="row"><small>{i+1} · {target?.name||planItem?.target||''}{repTag}{entry.autoDelayed?'（已顺延）':''}</small><span className="spacer"/><small>{displayDateTime(entry.time,state.settings.timezone)}</small></div>})}</div>:<small className="muted">请检查开始时间与间隔。</small>}<small className="muted">{previewFromBackend?'后端预览：已按同专页已有排帖顺延；正式时间以创建的排帖为准。':'本地估算：按“开始时间 + 序号 × 间隔”展开；后端预览通道（jobs:preview-times）未就绪，正式时间以创建的排帖为准。'}</small></Field>
          {postJobs.some(j=>j.status==='failed')&&<Note tone="warning">本帖文有 {postJobs.filter(j=>j.status==='failed').length} 条失败的排帖（失败位置仍占位；可先取消失败任务，或点右侧「启用」重新安排）。</Note>}
        </div>
      </div>
      <div className="stack" style={{flex:'1 1 auto',minWidth:0}}>
      <Field label={<span className="row wrap" style={{gap:6,alignItems:'center'}}><span>发布专页（点头像即选）</span>{matchedGroupPageId&&pageId===matchedGroupPageId&&effectiveGroup&&<Badge tone="green">已按分组「{effectiveGroup}」自动默认选中</Badge>}</span>}><div className="stack">{state.pages.map(p=>{const boundCount=resolveBoundAccounts(p.id,state.bindings,state.accounts).length;const selected=p.id===pageId;return <button key={p.id} type="button" className={`target-row ${selected?'selected':''}`} style={{width:'100%',textAlign:'left'}} onClick={()=>pickPage(p.id)} aria-pressed={selected}><Avatar entity={p} size={40} onImageError={url=>reportAvatarFailure('专页',p,url)}/><span style={{minWidth:0}}><strong>{p.name}{p.fbName&&p.fbName!==p.name?` · ${p.fbName}`:''}</strong><small>专页 ID · {p.id} · {boundCount?`已绑定 ${boundCount} 个账号`:'未绑定账号'}</small></span><span className="spacer"/>{selected?<Badge tone="blue">当前选择</Badge>:boundCount===0?<Badge>未绑定</Badge>:null}</button>})}{!state.pages.length&&<Note tone="warning">还没有专页，请先在专页管理添加。</Note>}</div></Field>
      {page&&firstAccount&&<small className="muted">当前实际发布身份：{identityLabel(firstAccount)}{isCurrentPageIdentity(firstAccount,page)?'（已核对是本专页）':'（尚未核对是本专页，请点下方“核对身份”）'}</small>}
      {!bound.length&&pageId&&<Note tone="warning">这个专页还没有绑定账号。请先在“小组池”中绑定。</Note>}
      {!bound.length&&pageId&&<div className="row wrap"><Button variant="primary" onClick={()=>{onClose();navigate('pools')}}>去小组池绑定账号</Button><Button onClick={()=>{onClose();navigate('pages')}}>去专页管理查看</Button></div>}
      {!!bound.length&&<Field label={<span className="row wrap" style={{gap:8}}><span>使用这些 Facebook 账号（按勾选顺序：第一个先发，失败时换下一个）</span><span className="spacer"/>{bound.length>1&&<Button type="button" variant="small" onClick={()=>setAccounts(verifiedHealthyBound.length?verifiedHealthyBound.map(a=>a.id):bound.map(a=>a.id))}>全选健康号（{verifiedHealthyBound.length||bound.length}）</Button>}{bound.length>1&&<Button type="button" variant="small ghost" onClick={()=>setAccounts([(verifiedHealthyBound[0]||bound[0]).id])}>仅选首个</Button>}</span>}>{bound.map(a=>{const checked=chosenAccounts.includes(a.id);const boundCount=state.bindings.filter(b=>b.account===a.id).length;const isCurrent=isCurrentPageIdentity(a,page);return <label key={a.id} className="check" style={{alignItems:'center'}}><input type="checkbox" checked={checked} onChange={()=>setAccounts(toggleList(chosenAccounts,a.id))}/><Avatar entity={activeIdentityAvatarEntity(a,state.pages)} size={36} onImageError={url=>reportAvatarFailure('账号',a,url)}/><span style={{minWidth:0,flex:1}}><strong>{a.name}{a.group?` · ${a.group}`:''}</strong><small>{humanStatus(a.status)} · 已绑定 {boundCount} 个专页 · {identityLabel(a)}</small></span>{isCurrent&&<Badge tone="green">当前身份</Badge>}<Button variant="small ghost" onClick={e=>{e.preventDefault();run('accounts:switch-identity',{id:a.id,pageId},'已开始核对所选 Facebook 身份')}}>核对身份</Button></label>})}</Field>}
      {lockedPositions.length>0&&(
        <div className="target-batch-reenable-bar">
          <Badge>{lockedPositions.length} 个位置已发布/已排帖（默认灰置）</Badge>
          <Button variant="small" onClick={()=>setReEnableChecked(allLockedSelected?[]:lockedPositions.map(t=>t.id))}>{allLockedSelected?'取消全选已灰':`全选已灰（${lockedPositions.length}）`}</Button>
          <Button variant="small primary" disabled={!activeCheckedLocked.length} onClick={()=>enableReservedTargets(activeCheckedLocked)}>批量启用{activeCheckedLocked.length?`（${activeCheckedLocked.length}）`:''}</Button>
          <small className="muted">单行可点「启用」，或勾选多行后点「批量启用」再次发帖。</small>
        </div>
      )}
      <Field label="发布位置（专页主页）">{positionRow(positions[0])}</Field>
      <Field label="小组搜索"><div className="row"><input type="search" value={groupQuery} onChange={e=>setGroupQuery(e.target.value)} placeholder="搜索小组名称、小组 ID 或自定义标签…" aria-label="搜索小组"/><Button variant="small ghost" disabled={!groupQuery} onClick={()=>setGroupQuery('')}>清空搜索</Button></div><div className="row wrap" style={{marginTop:8}}><Button variant={showSelectedOnly?'small':'small ghost'} onClick={()=>setShowSelectedOnly(v=>!v)}>仅看已选{showSelectedOnly?' ✓':''}</Button><Button variant={showAvailableOnly?'small':'small ghost'} onClick={()=>setShowAvailableOnly(v=>!v)}>仅看可排帖{showAvailableOnly?' ✓':''}</Button><small className="muted">搜索立即筛选；已勾选的小组不会因筛选丢失。</small></div></Field>
      <Field label="小组排序"><select value={groupSort} onChange={e=>setGroupSort(e.target.value)}><option value="member-desc">人数从多到少</option><option value="member-asc">人数从少到多</option><option value="name">按名称</option><option value="published-desc">已发布次数多在前</option></select><small className="muted">人数未知排最后。</small></Field>
      <Field label={`可发布小组（${visibleGroups.length} / ${groupPositions.length}${lockedGroupPositions.length?` · ${lockedGroupPositions.length} 个已灰置可启用`:''}）`}><div className="group-list-scroll">{visibleGroups.map(positionRow)}{!visibleGroups.length&&<p className="muted">{groupPositions.length?'没有符合条件的小组。':'此专页的小组池为空，可在“小组池”中添加小组。'}</p>}</div></Field>
      <Field label="执行方式"><select value={mode} onChange={e=>setMode(e.target.value)}><option value="review">浏览器准备 · 由我最后确认</option><option value="automatic">自动提交 · 先核对专页身份</option></select></Field>
      <small>{mode==='automatic'?'任务创建后即已启用，到计划时间自动执行，无需手动启动。身份无法确认或发布结果不明时会暂停，不自动重发。':'打开对应账号浏览器，准备正文和素材；你核对并发布后回填链接。'}</small>
      {isBackgroundMode(resolvePublishModeForView(post))&&<><Field label="彩色背景发布方式"><select value={colorBgMethod} onChange={e=>setColorBgMethod(e.target.value)}><option value="color-bg-direct">直接适配自动发布（主路径）</option><option value="color-bg-manual">人工插件辅助（降级 fallback）</option></select></Field>
      <small>{colorBgMethod==='color-bg-direct'?'到时间自动发帖：复现插件的发布数据流（正文＋背景样式 ID＋原始图片一次提交），不拼图。风险：走插件一直在用的内部接口路径，Facebook 可能随时改接口编号、限流或限制账号；失败时立即停下进人工状态，绝不重试。':'任务进“等待人工操作”，到时间也不自动执行；你在插件里发完后登记真实链接。执行方式选“浏览器准备”时，彩色背景任务一律改走人工。'}</small></>}
      <label className="check"><input type="checkbox" checked={saveAsDraft} onChange={e=>setSaveAsDraft(e.target.checked)}/>保存为草稿（不启用，到时间也不自动执行，需在专页排帖中手动启动）</label>
      <div className="plan-summary"><div><span>本次新建</span><strong>{expandedPlan.length}<small>条排帖（{available.length} 个位置）</small></strong></div><div><span>已重新启用</span><strong>{reEnabledTargets.length}<small>个灰置位置</small></strong></div></div>
      </div>
    </div>
  </Modal>;
}

// V8.1.29: 一键排帖弹窗 —— 支持一次勾选多条帖文、1–10 次进度条滑块、多选专页、
// 随机从勾选的小组 + 可选专页主页（每条帖文专页主页最多 1 次）分配任务、
// 勾选发帖账号与时间；创建后自动留在帖文库，不跳转到专页排帖。
export function BulkScheduleModal({posts=[],activeGroup='',onClose,onCreated,navigate}) {
  const {state,secretStatus,perform,notify}=useMuse();
  const pagesWithAccounts=state.pages.filter(p=>resolveBoundAccounts(p.id,state.bindings,state.accounts).length>0);
  const firstPostGroup=String(posts[0]?.group||'').trim();
  const samePostGroup=firstPostGroup&&posts.every(p=>String(p?.group||'').trim()===firstPostGroup)?firstPostGroup:'';
  const effectiveGroup=String(activeGroup||samePostGroup||'').trim();
  const matchedGroupPageId=resolveDefaultPageForGroup(effectiveGroup,state);
  const matchedHasAccounts=matchedGroupPageId&&pagesWithAccounts.some(p=>p.id===matchedGroupPageId);
  const initialPageIds=matchedHasAccounts?[matchedGroupPageId]:(pagesWithAccounts.length?[pagesWithAccounts[0].id]:(matchedGroupPageId?[matchedGroupPageId]:(state.pages[0]?.id?[state.pages[0].id]:[])));
  const initialGroupIds=[...new Set(state.pools.filter(p=>initialPageIds.includes(p.page)&&p.enabled!==false).map(p=>p.group))];
  const initialAccountIds=[...new Set(initialPageIds.flatMap(pid=>resolveBoundAccounts(pid,state.bindings,state.accounts).map(a=>a.id)))];

  const [countPerPost,setCountPerPost]=useState(4);
  const [selectedPageIds,setSelectedPageIds]=useState(initialPageIds);
  const [includePageHome,setIncludePageHome]=useState(true);
  const [selectedGroupIds,setSelectedGroupIds]=useState(initialGroupIds);
  const [selectedAccountIds,setSelectedAccountIds]=useState(initialAccountIds);
  const [mode,setMode]=useState('automatic');
  const [saveAsDraft,setSaveAsDraft]=useState(false);
  const fallbackInterval=state.settings.defaultPageIntervalMinutes ?? state.settings.publishIntervalMinutes ?? 15;
  const [interval,setInterval]=useState(fallbackInterval);
  const parsedInterval=interval===''||interval===null||interval===undefined?fallbackInterval:Number(interval);
  const safeInterval=Number.isFinite(parsedInterval)&&parsedInterval>=0?Math.min(1440,Math.trunc(parsedInterval)):fallbackInterval;
  const defaultDelayMs=Number(state.settings.defaultScheduleDelayMs ?? 180000);
  const defaultDelaySafe=Number.isFinite(defaultDelayMs)&&defaultDelayMs>=0?defaultDelayMs:180000;
  const [quick,setQuick]=useState(QUICK_MINUTES.find(o=>o.minutes*60000===defaultDelaySafe)?.id||'custom');
  const [start,setStart]=useState(new Date(Date.now()+defaultDelaySafe).toISOString());
  const [todayTime,setTodayTime]=useState(zonedInput(new Date(Date.now()+defaultDelaySafe).toISOString(),state.settings.timezone).slice(11,16));
  const [tomorrowTime,setTomorrowTime]=useState(zonedInput(new Date(Date.now()+defaultDelaySafe).toISOString(),state.settings.timezone).slice(11,16));
  const [groupQuery,setGroupQuery]=useState('');
  const [groupSort,setGroupSort]=useState('member-desc');
  const [seed,setSeed]=useState(1);

  // V8.1.34: AI 方向智能排帖 —— 自动读取历史 AI 分析记录 + 真实互动矩阵，并支持一键让 AI 实时介入本批排帖
  const baseDirectionProfile=useMemo(()=>buildDirectionProfileFromState(state,{pageIds:selectedPageIds}),[state,selectedPageIds]);
  const [liveAiProfile,setLiveAiProfile]=useState(null);
  const [aiStrategy,setAiStrategy]=useState(()=>(baseDirectionProfile.source!=='none'?'ai-guided':'random'));
  const [useGoldenHours,setUseGoldenHours]=useState(false);
  const [aiProvider,setAiProvider]=useState(()=>secretStatus?.keys?.gemini?'gemini':Number(secretStatus?.keys?.groq||0)>0?'groq':'gemini');
  const [aiConsulting,setAiConsulting]=useState(false);
  const activeDirectionProfile=liveAiProfile||baseDirectionProfile;
  const hasAnyAiKey=Boolean(secretStatus?.keys?.gemini)||Number(secretStatus?.keys?.groq||0)>0;

  async function consultAiForBatch(){
    if(!selectedPageIds.length){notify('请先勾选至少一个发布专页','warn');return;}
    if(!effectiveIncludePageHome&&!activeGroupIds.length){notify('请先勾选至少一个目标小组或专页主页','warn');return;}
    setAiConsulting(true);
    try{
      const result=await perform('ai:recommend-schedule',{
        provider:aiProvider,
        postIds:posts.map(p=>p.id),
        pageIds:selectedPageIds,
        groupIds:activeGroupIds,
        includePageHome:effectiveIncludePageHome,
        countPerPost,
      });
      setLiveAiProfile(result);
      setAiStrategy('ai-guided');
      if(Array.isArray(result?.preferredHours)&&result.preferredHours.length)setUseGoldenHours(true);
      setSeed(s=>s+1);
      notify(`AI（${result?.provider==='groq'?'Groq':'Gemini'}）已实时接入并生成本批排帖方向！`);
    }catch(e){notify(e.message,'error');}
    finally{setAiConsulting(false);}
  }

  const stats=groupStats(state);
  function pickQuick(id){
    setQuick(id);
    if(id==='custom')return;
    const iso=quickStartISO(id,Date.now(),state.settings.timezone,id==='today'?todayTime:id==='tomorrow'?tomorrowTime:'');
    if(iso)setStart(iso);
  }
  function pickDayTime(id,value){
    if(id==='today')setTodayTime(value);else setTomorrowTime(value);
    const iso=quickStartISO(id,Date.now(),state.settings.timezone,value);
    if(iso)setStart(iso);
  }

  function togglePage(pid){
    const adding=!selectedPageIds.includes(pid);
    const nextPages=adding?[...selectedPageIds,pid]:selectedPageIds.filter(x=>x!==pid);
    setSelectedPageIds(nextPages);
    if(adding){
      const newAccounts=resolveBoundAccounts(pid,state.bindings,state.accounts).map(a=>a.id);
      setSelectedAccountIds(prev=>[...new Set([...prev,...newAccounts])]);
      const newGroups=state.pools.filter(p=>p.page===pid&&p.enabled!==false).map(p=>p.group);
      setSelectedGroupIds(prev=>[...new Set([...prev,...newGroups])]);
    }
  }
  function selectAllBoundPages(){
    const allPids=pagesWithAccounts.map(p=>p.id);
    setSelectedPageIds(allPids);
    const allAccts=[...new Set(allPids.flatMap(pid=>resolveBoundAccounts(pid,state.bindings,state.accounts).map(a=>a.id)))];
    setSelectedAccountIds(allAccts);
    const allGrps=[...new Set(state.pools.filter(p=>allPids.includes(p.page)&&p.enabled!==false).map(p=>p.group))];
    setSelectedGroupIds(allGrps);
  }

  // V8.1.31: 跨专页去重检测 —— 统计每个目标位置已被当前所选帖文占用（任意专页已排或已发）的数量
  const targetReservedCount=targetId=>posts.filter(p=>state.records.some(r=>r.post===p.id&&String(r.target)===String(targetId))||state.jobs.some(j=>j.post===p.id&&String(j.target)===String(targetId)&&j.status!=='canceled')).length;
  const pageHomeReservedCount=targetReservedCount('@page');
  const pageHomeFullyBlocked=posts.length>0&&pageHomeReservedCount>=posts.length;
  const effectiveIncludePageHome=includePageHome&&!pageHomeFullyBlocked;

  // 当前所选专页启用的全部不重复小组
  const poolGroupIds=[...new Set(state.pools.filter(p=>selectedPageIds.includes(p.page)&&p.enabled!==false).map(p=>p.group))];
  const poolGroups=state.groups.filter(g=>poolGroupIds.includes(g.id));
  const visibleGroups=[...poolGroups.filter(g=>matchGroup(g,groupQuery))].sort((a,b)=>compareGroups(a,b,groupSort,stats));
  const selectableGroupIds=new Set(poolGroups.filter(g=>targetReservedCount(g.id)<posts.length).map(g=>g.id));
  const activeGroupIds=selectedGroupIds.filter(id=>poolGroupIds.includes(id)&&selectableGroupIds.has(id));

  // 当前所选专页绑定的全部不重复账号
  const boundAccountMap=new Map();
  for(const pid of selectedPageIds){
    const pageObj=state.pages.find(p=>p.id===pid);
    for(const a of resolveBoundAccounts(pid,state.bindings,state.accounts)){
      if(!boundAccountMap.has(a.id))boundAccountMap.set(a.id,{account:a,pageNames:[]});
      boundAccountMap.get(a.id).pageNames.push(pageObj?.name||pid);
    }
  }
  const availableAccounts=[...boundAccountMap.values()];
  const activeAccountIds=selectedAccountIds.filter(id=>boundAccountMap.has(id));

  const startISO=(start&&!Number.isNaN(Date.parse(start)))?new Date(start).toISOString():'';
  const todayRolled=quick==='today'&&!!startISO&&zonedDate(startISO,state.settings.timezone)!==zonedDate(new Date().toISOString(),state.settings.timezone);

  // 实时预览预计生成条数（使用确定性伪随机以便滑块拖动不闪跳；真正提交时按 Math.random 随机打乱）
  const previewRng=()=>{
    let x=seed*2654435761;
    return ()=>{x=(x^x<<13)>>>0;x=(x^x>>>17)>>>0;x=(x^x<<5)>>>0;return (x>>>0)/4294967296;};
  };
  const previewPlan=planBulkRandomSchedule({
    posts,
    countPerPost,
    pageIds:selectedPageIds,
    includePageHome:effectiveIncludePageHome,
    selectedGroupIds:activeGroupIds,
    selectedAccountIds:activeAccountIds,
    pools:state.pools,
    bindings:state.bindings,
    jobs:state.jobs,
    records:state.records,
    groups:state.groups,
    directionProfile:activeDirectionProfile,
    strategy:aiStrategy,
    rng:previewRng(),
  });

  const canSubmit=selectedPageIds.length>0&&activeAccountIds.length>0&&(effectiveIncludePageHome||activeGroupIds.length>0)&&previewPlan.totalPlanned>0&&!!startISO;

  async function handleStart(){
    if(!selectedPageIds.length)throw Error('请至少勾选一个发布专页。');
    if(!activeAccountIds.length)throw Error('请至少勾选一个已绑定所选专页的发帖账号。');
    if(!effectiveIncludePageHome&&!activeGroupIds.length)throw Error('请至少勾选“专页主页”或一个可用目标小组。');
    if(!startISO)throw Error('请选择有效的开始发布时间。');
    // 自动补齐模式 ⑤ 本地合成图
    for(const post of posts){
      if(resolvePublishModeForView(post)==='local_composite'&&!post.compositeMedia){
        notify(`正在为“${postTitle(post)}”自动生成合成图…`);
        await perform('media:generate-composite',{postId:post.id},'');
      }
    }
    const plan=planBulkRandomSchedule({
      posts,
      countPerPost,
      pageIds:selectedPageIds,
      includePageHome:effectiveIncludePageHome,
      selectedGroupIds:activeGroupIds,
      selectedAccountIds:activeAccountIds,
      pools:state.pools,
      bindings:state.bindings,
      jobs:state.jobs,
      records:state.records,
      groups:state.groups,
      directionProfile:activeDirectionProfile,
      strategy:aiStrategy,
      rng:Math.random,
    });
    if(!plan.entries.length)throw Error('所选帖文在当前目标池里均已排过或已发过，没有可新增的排帖位置。');
    if(plan.entries.length>10000)throw Error('单次一键排帖最多创建 10000 条任务，请减少选中帖文或次数。');
    const chosenGoldenHours=(aiStrategy==='ai-guided'&&useGoldenHours&&Array.isArray(activeDirectionProfile?.preferredHours))
      ? activeDirectionProfile.preferredHours
      : [];
    const created=await perform('jobs:create',{
      entries:plan.entries,
      startAt:startISO,
      intervalMinutes:safeInterval,
      mode,
      draft:saveAsDraft,
      randomizeTimes:true,
      preferredHours:chosenGoldenHours,
    });
    const totalCreated=created?.length||plan.entries.length;
    const covered=new Set(plan.entries.map(e=>e.post)).size;
    const aiNote=plan.strategy==='ai-guided'?`（已按 AI 增长方向加权排帖${chosenGoldenHours.length?' + 黄金时段落点':''}）`:'';
    const extraSkip=plan.skippedShortfall>0?`（另有 ${plan.skippedShortfall} 次因目标池不足或已发布已自动跳过）`:'';
    notify(saveAsDraft
      ?`已一键保存 ${totalCreated} 条草稿（覆盖 ${covered} 条帖文）${aiNote}${extraSkip}，当前留在帖文库。`
      :`已一键排帖 ${totalCreated} 条（覆盖 ${covered} 条帖文，小组 ${plan.groupEntries} 条${plan.pageHomeEntries?` + 专页主页 ${plan.pageHomeEntries} 条`:''}）${aiNote}${extraSkip}，到计划时间自动执行，当前留在帖文库。`);
    if(onCreated)onCreated(created);else onClose();
  }

  return <Modal
    title={`一键排帖 · 已选 ${posts.length} 条帖文`}
    description="拖动下方滑块设置每条帖文发布次数（1–10 次），系统将在你勾选的小组与专页主页中完全随机分配；专页身份每条帖文最多 1 次，排完后继续留在帖文库。"
    wide
    onClose={onClose}
    onSubmit={handleStart}
    submitLabel={previewPlan.totalPlanned?`开始一键排帖（创建 ${previewPlan.totalPlanned} 条）`:'暂无可新建排帖'}
    submitVariant="primary"
    submitStyle={{minHeight:48,padding:'12px 26px',fontSize:14}}
    submitDisabled={!canSubmit}
    footer={<span><small className="muted">已选 {posts.length} 条帖文 · 每条最多 {countPerPost} 次 · 预计生成 {previewPlan.totalPlanned} 条（小组 {previewPlan.groupEntries} / 专页主页 {previewPlan.pageHomeEntries}）</small></span>}
  >
    <div className="stack">
      <div className="bulk-ai-panel">
        <div className="row wrap">
          <strong>🤖 AI 方向介入排帖</strong>
          <div className="segmented">
            <button type="button" className={aiStrategy==='ai-guided'?'active':''} onClick={()=>setAiStrategy('ai-guided')}>✨ 按 AI 方向智能排帖</button>
            <button type="button" className={aiStrategy==='random'?'active':''} onClick={()=>setAiStrategy('random')}>🎲 纯随机均匀排帖</button>
          </div>
          <span className="spacer"/>
          <Badge tone={liveAiProfile?'green':activeDirectionProfile.source!=='none'?'blue':''}>
            {liveAiProfile?`AI 实时介入（${liveAiProfile.provider==='groq'?'Groq':'Gemini'}）`:activeDirectionProfile.source==='ai-and-data'?'已接入：历史 AI 报告 + 互动数据':activeDirectionProfile.source==='ai-report-only'?'已接入：历史 AI 报告':activeDirectionProfile.source==='data-only'?'已接入：真实互动矩阵':'尚无历史分析'}
          </Badge>
        </div>
        <p className="bulk-ai-summary">{activeDirectionProfile.summary}</p>
        <div className="row wrap">
          {hasAnyAiKey&&<select aria-label="AI 实时介入模型" className="bulk-ai-select" value={aiProvider} onChange={e=>setAiProvider(e.target.value)}>
            <option value="gemini">Google Gemini</option>
            <option value="groq">Groq</option>
          </select>}
          <Button type="button" variant="small primary" icon="spark" disabled={aiConsulting||!hasAnyAiKey||!selectedPageIds.length} onClick={consultAiForBatch}>
            {aiConsulting?'AI 正在分析本批帖文与方向…':'让 AI 实时介入制定本批排帖方向'}
          </Button>
          {liveAiProfile&&<Button type="button" variant="small ghost" onClick={()=>setLiveAiProfile(null)}>恢复为历史分析方向</Button>}
          {activeDirectionProfile.preferredHours?.length>0&&aiStrategy==='ai-guided'&&<label className="check" style={{marginLeft:'auto'}}>
            <input type="checkbox" checked={useGoldenHours} onChange={e=>setUseGoldenHours(e.target.checked)}/>
            <span>优先落点黄金时段（{activeDirectionProfile.preferredHours.slice(0,4).map(h=>`${String(h).padStart(2,'0')}:00`).join(' / ')}）</span>
          </label>}
        </div>
        {aiStrategy==='ai-guided'&&previewPlan.aiBoostedEntries>0&&<small className="muted">本批预计 {previewPlan.totalPlanned} 条中，有 <strong>{previewPlan.aiBoostedEntries}</strong> 条命中高跑量组合/话题/AI 实时推荐（同时保留约 20% 探索比例避免只刷单一小组）。</small>}
      </div>

      <div className="bulk-count-panel">
        <div className="bulk-count-head">
          <strong>每条帖文发布次数（1–10）</strong>
          <div className="row">
            <Badge tone="blue">每条发 {countPerPost} 次</Badge>
            <Button variant="small ghost" icon="refresh" type="button" onClick={()=>setSeed(s=>s+1)}>换一组随机预览</Button>
          </div>
        </div>
        <input
          type="range"
          min="1"
          max="10"
          step="1"
          aria-label="每条帖文发布次数"
          className="bulk-count-slider"
          style={{'--pct':`${((clampBulkCount(countPerPost)-1)/9)*100}%`}}
          value={countPerPost}
          onChange={e=>setCountPerPost(clampBulkCount(e.target.value))}
        />
        <div className="bulk-count-ticks">
          {[1,2,3,4,5,6,7,8,9,10].map(n=><button key={n} type="button" className={`bulk-count-tick ${countPerPost===n?'active':''}`} onClick={()=>setCountPerPost(n)}>{n} 次</button>)}
        </div>
        <small className="muted">
          拖动到 <strong>{countPerPost}</strong> 即每条选中帖文随机安排最多 <strong>{countPerPost}</strong> 个不同目标；已发过/已排过的位置自动避开，专页主页（专页身份）每条帖文全局最多只发 <strong>1</strong> 次。
        </small>
      </div>

      <div className="bulk-schedule-layout">
        <div className="stack">
          <Field label={`已选帖文（${posts.length} 条）`}>
            <div className="bulk-posts-preview">
              {posts.map((p,idx)=>{
                const sum=previewPlan.perPostSummary.find(x=>x.postId===p.id);
                const aiHint=previewPlan.entries.find(e=>e.post===p.id&&e.aiReason)?.aiReason||'';
                return <div key={p.id} className="bulk-post-chip">
                  <Badge tone={sum&&sum.planned>0?'blue':'gray'}>{idx+1}</Badge>
                  <span className="clamp1" style={{flex:1,minWidth:0}}>{postTitle(p)}</span>
                  {aiHint&&<Badge tone="green">{aiHint}</Badge>}
                  <small>{sum?`预计 ${sum.planned}/${countPerPost} 次`:'—'}</small>
                </div>;
              })}
            </div>
          </Field>

          <Field label={`安排发布时间 · ${state.settings.timezone}`}>
            <div className="v8111-quick-pills">
              {QUICK_MINUTES.map(o=><button key={o.id} type="button" className={`v8111-quick-pill ${quick===o.id?'active':''}`} onClick={()=>pickQuick(o.id)}>{o.label}</button>)}
              <button type="button" className={`v8111-quick-pill ${quick==='today'?'active':''}`} onClick={()=>pickQuick('today')}>今天指定时间</button>
              <button type="button" className={`v8111-quick-pill ${quick==='tomorrow'?'active':''}`} onClick={()=>pickQuick('tomorrow')}>明天指定时间</button>
              <button type="button" className={`v8111-quick-pill ${quick==='custom'?'active':''}`} onClick={()=>pickQuick('custom')}>自定义</button>
            </div>
            {(quick==='today'||quick==='tomorrow')&&(()=>{const cur=(quick==='today'?todayTime:tomorrowTime)||'09:00';const [hh,mm]=cur.split(':');return <div className="row v8111-quick-time-row"><span className="date-range-label">{quick==='today'?'今天几点':'明天几点'}</span><div className="sf-time-selects"><select aria-label="小时" value={hh||'09'} onChange={e=>pickDayTime(quick,`${e.target.value}:${mm||'00'}`)}>{Array.from({length:24},(_,i)=>String(i).padStart(2,'0')).map(h=><option key={h} value={h}>{h} 时</option>)}</select><span>:</span><select aria-label="分钟" value={mm||'00'} onChange={e=>pickDayTime(quick,`${hh||'09'}:${e.target.value}`)}>{Array.from({length:60},(_,i)=>String(i).padStart(2,'0')).map(m=><option key={m} value={m}>{m} 分</option>)}</select></div></div>;})()}
            {quick==='custom'&&<DateTimePicker value={start} onChange={v=>setStart(v)} timezone={state.settings.timezone} label="开始发布时间"/>}
            {quick!=='custom'&&<small className="muted">首批开始时间：{startISO?displayDateTime(startISO,state.settings.timezone):'—'}{todayRolled?'（今天该时间已过，已顺延到明天）':''}</small>}
          </Field>

          <Field label="同专页发布间隔（分钟）">
            <input type="number" min="0" max="1440" step="1" value={interval} onChange={e=>setInterval(e.target.value)}/>
          </Field>
          <div className="segmented">{[2,5,15,30,60].map(m=><button key={m} type="button" className={safeInterval===m?'active':''} onClick={()=>setInterval(m)}>{m} 分钟</button>)}</div>
          <small className="muted">同专页发布间隔：上一条完整任务结束后开始计时（本批按 {safeInterval} 分钟排开并执行；配置中心默认 {fallbackInterval} 分钟）。</small>

          <Field label="执行方式">
            <select value={mode} onChange={e=>setMode(e.target.value)}>
              <option value="automatic">自动提交 · 先核对专页身份</option>
              <option value="review">浏览器准备 · 由我最后确认</option>
            </select>
          </Field>
          <label className="check">
            <input type="checkbox" checked={saveAsDraft} onChange={e=>setSaveAsDraft(e.target.checked)}/>
            保存为草稿（不启用，需在专页排帖中手动启动）
          </label>
          <div className="plan-summary">
            <div><span>预计新建</span><strong>{previewPlan.totalPlanned}<small>条排帖</small></strong></div>
            <div><span>目标不足/已排跳过</span><strong>{previewPlan.skippedShortfall}<small>次</small></strong></div>
          </div>
        </div>

        <div className="stack" style={{minWidth:0}}>
          <Field label={<span className="row"><span>1. 勾选发布专页（已选 {selectedPageIds.length} / {state.pages.length}）</span><span className="spacer"/><Button type="button" variant="small ghost" disabled={!pagesWithAccounts.length} onClick={selectAllBoundPages}>全选有账号专页</Button><Button type="button" variant="small ghost" disabled={!selectedPageIds.length} onClick={()=>{setSelectedPageIds([]);setSelectedGroupIds([]);setSelectedAccountIds([]);}}>清空</Button></span>}>
            <div className="stack">
              {state.pages.map(p=>{
                const boundList=resolveBoundAccounts(p.id,state.bindings,state.accounts);
                const poolCount=state.pools.filter(x=>x.page===p.id&&x.enabled!==false).length;
                const checked=selectedPageIds.includes(p.id);
                return <label key={p.id} className={`target-row ${checked?'selected':''} ${!boundList.length?'reserved':''}`}>
                  <input type="checkbox" checked={checked} disabled={!boundList.length} onChange={()=>togglePage(p.id)}/>
                  <Avatar entity={p} size={36}/>
                  <span style={{minWidth:0,flex:1}}>
                    <strong>{p.name}</strong>
                    <small>ID {p.id} · {boundList.length?`绑定 ${boundList.length} 个账号 · 并发上限 ${Math.min(boundList.length,Math.max(1,Number(p.maxConcurrentBrowsers)||1))}`:'未绑定账号'} · {poolCount} 个小组</small>
                  </span>
                  {checked?<Badge tone="blue">已勾选</Badge>:!boundList.length?<Badge>未绑定</Badge>:null}
                </label>;
              })}
              {!state.pages.length&&<Note tone="warning">还没有专页，请先在专页管理添加。</Note>}
            </div>
          </Field>

          <Field label={`2. 选择发帖账户（已选 ${activeAccountIds.length} / ${availableAccounts.length}，多账号自动轮转并互为备用）`}>
            {availableAccounts.length?<div className="stack">
              {availableAccounts.map(({account:a,pageNames})=>{
                const checked=activeAccountIds.includes(a.id);
                return <label key={a.id} className="check" style={{alignItems:'center'}}>
                  <input type="checkbox" checked={checked} onChange={()=>setSelectedAccountIds(toggleList(selectedAccountIds,a.id))}/>
                  <Avatar entity={activeIdentityAvatarEntity(a,state.pages)} size={32}/>
                  <span style={{minWidth:0,flex:1}}><strong>{a.name}{a.group?` · ${a.group}`:''}</strong><small>{humanStatus(a.status)} · 专页：{pageNames.join('、')}</small></span>
                </label>;
              })}
            </div>:<Note tone="warning">所选专页暂无已绑定账号，请先在“专页小组池”绑定账号。</Note>}
          </Field>

          <Field label="3. 选择随机目标范围（专页主页 + 小组）">
            <label className={`bulk-page-home-box ${pageHomeFullyBlocked?'reserved':effectiveIncludePageHome?'selected':''}`}>
              {pageHomeFullyBlocked?<span className="target-locked-icon" title="所选帖文均已在专页主页排过或发过（全专页禁重）"><Icon name="lock" size={14}/></span>:<input type="checkbox" checked={effectiveIncludePageHome} onChange={e=>setIncludePageHome(e.target.checked)}/>}
              <span style={{minWidth:0,flex:1}}>
                <strong>专页主页（专页身份）</strong>
                <small style={{display:'block',color:'#64748b'}}>{pageHomeFullyBlocked?'所选帖文均已由专页发布或排过主页，全专页禁止重复发送。':pageHomeReservedCount>0?`已有 ${pageHomeReservedCount}/${posts.length} 条帖文发过/排过专页主页（自动跳过），其余每条最多 1 次。`:'勾选后可随机发到所选专页主页，但每条帖文全局最多只有 1 次专页身份发布机会。'}</small>
              </span>
              <Badge tone={pageHomeFullyBlocked?'orange':effectiveIncludePageHome?'blue':'gray'}>{pageHomeFullyBlocked?'已排/已发 · 禁重':effectiveIncludePageHome?'已纳入随机 · 最多1次':'未勾选'}</Badge>
            </label>
          </Field>

          <Field label={<span className="row"><span>可选小组（已选 {activeGroupIds.length} / {selectableGroupIds.size} 可用，共 {poolGroups.length} 个）</span><span className="spacer"/><Button type="button" variant="small" disabled={!visibleGroups.some(g=>selectableGroupIds.has(g.id))} onClick={()=>setSelectedGroupIds(prev=>[...new Set([...prev,...visibleGroups.filter(g=>selectableGroupIds.has(g.id)).map(g=>g.id)])])}>全选可用小组</Button><Button type="button" variant="small ghost" disabled={!activeGroupIds.length} onClick={()=>setSelectedGroupIds([])}>清空小组</Button></span>}>
            <div className="row" style={{marginBottom:8}}>
              <input type="search" value={groupQuery} onChange={e=>setGroupQuery(e.target.value)} placeholder="搜索小组名称、ID 或标签…" aria-label="一键排帖搜索小组"/>
              <select className="compact-select" aria-label="一键排帖小组排序" value={groupSort} onChange={e=>setGroupSort(e.target.value)}>
                <option value="member-desc">人数多在前</option>
                <option value="member-asc">人数少在前</option>
                <option value="name">按名称</option>
                <option value="published-desc">发布多在前</option>
              </select>
            </div>
            <div className="group-list-scroll">
              {visibleGroups.map(g=>{
                const usedCount=targetReservedCount(g.id);
                const fullyBlocked=posts.length>0&&usedCount>=posts.length;
                const checked=!fullyBlocked&&activeGroupIds.includes(g.id);
                const owners=state.pools.filter(p=>selectedPageIds.includes(p.page)&&p.group===g.id&&p.enabled!==false).map(p=>state.pages.find(x=>x.id===p.page)?.name||p.page);
                return <label key={g.id} className={`target-row ${fullyBlocked?'reserved':checked?'selected':''}`}>
                  {fullyBlocked?<span className="target-locked-icon" title="所选帖文在此小组均已排帖或已发布（全专页禁重）"><Icon name="lock" size={14}/></span>:<input type="checkbox" checked={checked} onChange={()=>setSelectedGroupIds(toggleList(selectedGroupIds,g.id))}/>}
                  <Avatar entity={g} size={32}/>
                  <span style={{minWidth:0,flex:1}}>
                    <strong>{g.name}</strong>
                    <small>{formatMemberCount(g)} · 所属专页：{owners.join('、')}{g.tag?` · ${g.tag}`:''}</small>
                  </span>
                  {fullyBlocked?<Badge tone="orange">已排/已发 · 禁重</Badge>:usedCount>0?<Badge tone="orange">已占 {usedCount}/{posts.length} 帖</Badge>:checked?<Badge tone="blue">已选</Badge>:null}
                </label>;
              })}
              {!visibleGroups.length&&<p className="muted">{poolGroups.length?'没有匹配的小组。':'所选专页的小组池为空，请先到“专页小组池”添加小组。'}</p>}
            </div>
          </Field>
        </div>
      </div>
    </div>
  </Modal>;
}

function ScheduleTime({value,zone}) {const date=new Date(value);if(!Number.isFinite(date.getTime()))return <span>—</span>;let day,month,clock;try{day=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,day:'2-digit'}).format(date);month=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,month:'short'}).format(date);clock=new Intl.DateTimeFormat('zh-CN',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(date)}catch{return <span>{value}</span>}return <div className="schedule-time"><div><span>{month}</span><strong>{day.replace('日','')}</strong></div><b>{clock}</b></div>;}
// V8.1.7 调度器实时状态面板：数据由主进程下发的 state.schedulerStatus
//（scheduler.getStatus()，随 bootstrap 每 5 秒刷新）与任务列表共同
// 派生；主进程未上报 lastTickAt / nextTickAt 时显示 —，不编造。
// 时间全部按配置时区显示。电脑已关机、休眠或软件彻底退出时，定时
// 任务无法执行——这句话写在面板上。
// V8.1.8 顶部摘要条（一行）：调度器状态、下一条任务时间、HH:MM:SS
// 倒计时、暂停 / 恢复按钮。倒计时取 panel.countdownHMS（主进程派生，
// 下一条已到期 / 无下一条时为 null，显示原因或 —，不显示 00:00:00）。
function SchedulerSummaryBar({panel, nowMs}) {
  const {perform, notify} = useMuse();
  const zone = panel.timezone;
  const toggle = async () => {
    try { const r = await perform('scheduler:toggle-enabled', {}); notify(r?.schedulerEnabled === false || (r?.enabled === false) ? '后台调度已暂停，到时间的任务暂不执行' : '后台调度已恢复'); }
    catch (e) { notify(e.message, 'error'); }
  };
  const tone = panel.state === 'running' ? 'green' : panel.state === 'paused' ? 'orange' : 'red';
  return <div className="scheduler-summary-bar"><Badge tone={tone}>调度器{panel.stateLabel}</Badge><span>下一条：{panel.nextJob ? displayDateTime(panel.nextJob.time, zone) : '暂无计划任务'}</span>{panel.nextJob && (panel.countdownHMS ? <span>距离开始 <span className="countdown-text">{panel.countdownHMS}</span></span> : <span className="job-countdown-due">已到期，等待执行</span>)}<span className="spacer"/><Button variant="small" onClick={toggle}>{panel.enabled ? '暂停调度' : '恢复调度'}</Button></div>;
}
// V8.1.8 调度器详细状态：放排帖页底部，默认折叠，只显示摘要行；
// 展开后显示 V8.1.7 的 13 项数据，一项不删（折叠只是不渲染列表，
// 数据仍在 panel 里，单测断言 13 项可取）。
function SchedulerStatusPanel({panel, nowMs}) {
  const {state} = useMuse();
  const [open, setOpen] = useState(false);
  const zone = state.settings.timezone || 'Europe/Athens';
  const tone = panel.state === 'running' ? 'green' : panel.state === 'paused' ? 'orange' : 'red';
  const rows = [
    ['后台调度器', panel.stateLabel],
    ['当前系统时间', displayDateTime(new Date(nowMs).toISOString(), zone)],
    ['当前软件时区', zone],
    ['最近一次调度检查', panel.lastTickAt ? displayDateTime(panel.lastTickAt, zone) : '—'],
    ['下一次调度检查', panel.nextTickAt ? displayDateTime(panel.nextTickAt, zone) : '—'],
    ['下一条计划任务', panel.nextJob ? displayDateTime(panel.nextJob.time, zone) : '暂无计划任务'],
    ['距离下一条任务执行', panel.nextJob ? panel.countdownText : '—'],
    ['等待定时任务数量', String(panel.counts.pending)],
    ['已到期任务数量', String(panel.counts.overdue)],
    ['正在执行任务数量', String(panel.counts.running)],
    ['等待浏览器资源数量', String(panel.counts.waitingBrowser)],
    ['逾期任务数量', String(panel.counts.late)],
    ['待核查任务数量', String(panel.counts.needsReview)],
  ];
  return <Card className="scheduler-details" title="后台调度器详细状态" description={open ? '每 5 秒刷新；时间全部按配置时区显示。' : '默认折叠，点击展开查看 13 项详细状态。'} actions={<><Badge tone={tone}>{panel.stateLabel}</Badge><Button variant="small" onClick={() => setOpen(v => !v)}>{open ? '收起详情' : '展开详情'}</Button></>}>
    <div className="pad stack">
      <div className="row wrap"><span><small>下一条：{panel.nextJob ? displayDateTime(panel.nextJob.time, zone) : '暂无计划任务'}</small></span>{panel.nextJob && panel.countdownHMS && <span><small>距离开始 <span className="countdown-text">{panel.countdownHMS}</span></small></span>}<span className="spacer"/><small className="muted">等待 {panel.counts.pending} 条 · 正在执行 {panel.counts.running} 条 · 待核查 {panel.counts.needsReview} 条</small></div>
      {open && <><dl className="info-list">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {panel.error && <Note tone="warning">调度器最近一次检查报错：{panel.error}</Note>}
      <Note>电脑已关机、休眠或软件彻底退出时，定时任务无法执行；只有软件保持运行时才会按计划执行。</Note>
      {!state.schedulerStatus && <small className="muted">主进程尚未上报调度器检查时间（最近 / 下一次显示为 —）；任务计数为本地推导。</small>}</>}
    </div>
  </Card>;
}
// V8.1.7 历史任务激活入口：只在存在可激活的旧 queued 任务时显示横幅，
// 不自动弹窗；点开弹窗列出将激活的条数、每条计划时间与不可激活的
// 条数及原因，确认后才调 jobs:activate-legacy，取消什么都不改。
function LegacyActivationBanner({legacy, onOpen}) {
  if (!legacy.activatableCount) return null;
  return <Card><div className="pad row wrap"><div><strong>发现 {legacy.activatableCount} 条旧排帖尚未启用定时发布</strong><small>来自旧版本（状态仍为“排队等待”）；确认后才会改为已启用、到计划时间自动执行，不会自动执行。另有 {legacy.notActivatableCount} 条不可激活。</small></div><span className="spacer"/><Button variant="primary" onClick={onOpen}>查看并确认激活</Button></div></Card>;
}
const SCHEDULE_FILTER_KEY='nexora-schedule-filter-v1';
function loadSchedulePageFilter(){
  try{const raw=JSON.parse(localStorage.getItem(SCHEDULE_FILTER_KEY)||'{}');return typeof raw.page==='string'?raw.page:'';}catch{return '';}
}
export function ScheduleView({query='',openModal,navigate}) {
  const{state,run,perform,notify,call,confirm}=useMuse();const[page,setPage]=useState(()=>loadSchedulePageFilter());const[status,setStatus]=useState('active');const[selected,setSelected]=useState([]);const[showLegacy,setShowLegacy]=useState(false);const[nowMs,setNowMs]=useState(Date.now());const[queue,setQueue]=useState(null);
  useEffect(()=>{try{localStorage.setItem(SCHEDULE_FILTER_KEY,JSON.stringify({page}));}catch{}},[page]);
  useEffect(()=>{if(page&&(state.pages||[]).length>0&&!(state.pages||[]).some(p=>p.id===page))setPage('');},[page,state.pages]);
  const statusJobs=useMemo(()=>state.jobs.filter(j=>status==='all'||(status==='active'?activeStatuses.includes(j.status):j.status===status)),[state.jobs,status]);
  const pageJobCounts=useMemo(()=>{const m={};for(const j of statusJobs){if(j.page)m[j.page]=(m[j.page]||0)+1;}return m;},[statusJobs]);
  // V8.1.8: 本地 1 秒 tick 补间（复用 bootstrap 5 秒刷新下发的状态，
  // 倒计时只从调度器下发的真实时间派生，不自起独立计时动画）。
  // 浏览器队列快照仍 5 秒一刷（用于“等待浏览器资源”推导）。
  useEffect(()=>{const t=setInterval(()=>setNowMs(Date.now()),1000);return()=>clearInterval(t);},[]);
  useEffect(()=>{let alive=true;const load=()=>call('queue:status').then(q=>{if(alive)setQueue(q||null);}).catch(()=>{});load();const t=setInterval(load,5000);return()=>{alive=false;clearInterval(t);};},[call]);
  const panel=deriveSchedulerStatus({jobs:state.jobs,settings:state.settings,queue,scheduler:state.schedulerStatus||null,nowMs,pages:state.pages,bindings:state.bindings});
  const blockers=deriveJobBlockers(state.jobs,{intervalMinutes:Number(state.settings.defaultPageIntervalMinutes??state.settings.publishIntervalMinutes??15),nowMs,queue,pages:state.pages,bindings:state.bindings});
  const legacy=previewLegacyActivation(state.jobs,state.records);
  const rows=state.jobs.filter(j=>!page||j.page===page).filter(j=>status==='all'||(status==='active'?activeStatuses.includes(j.status):j.status===status)).filter(j=>[j.caption,j.post,state.pages.find(p=>p.id===j.page)?.name,state.groups.find(g=>g.id===j.target)?.name].join(' ').toLowerCase().includes(query.toLowerCase())).sort((a,b)=>new Date(b.time)-new Date(a.time));const deadCount=state.jobs.filter(j=>['posted','canceled','failed'].includes(j.status)).length;
  // V8.1.6: the two start buttons render exactly the id lists they send.
  // runNow.ids is the only source for the “立即执行 N 条” label, so the
  // label and the jobs:run-now call can never disagree. Review jobs
  // (needs_review / awaiting_review / submissionAttemptedAt) are excluded
  // by runNowPlan / startPlan before any counting happens.
  const rawDefaultInterval=Number(state.settings.defaultPageIntervalMinutes ?? state.settings.publishIntervalMinutes ?? 15);
  const defaultInterval=Number.isFinite(rawDefaultInterval)&&rawDefaultInterval>=0?Math.min(1440,Math.trunc(rawDefaultInterval)):15;
  const runNow=runNowPlan(rows,selected);
  const startable=startPlan(rows,selected);
  const stoppable=rows.filter(j=>['queued','armed','waiting_interval','running'].includes(j.status)&&(selected.length?selected.includes(j.id):true));
  const reviewStartable=startable.ids.map(id=>rows.find(j=>j.id===id)).filter(j=>j&&j.mode!=='automatic');
  const blocked=rows.filter(j=>requiresLinkCheck(j));
  const queuedCount=state.jobs.filter(j=>j.status==='queued').length;
  const canceledCount=state.jobs.filter(j=>j.status==='canceled').length;
  const failedCount=state.jobs.filter(j=>j.status==='failed').length;
  const reviewCount=state.jobs.filter(j=>['needs_review','awaiting_review'].includes(j.status)).length;
  // V8.1.11 C1 路 (P1-2): 批量清理计划, 与 domain.cjs
  // classifyJobCleanup 同规则 (渲染侧只算计划, 后端权威校验)。
  // 待核查只在已有发布记录时可删行 (无记录的已提交任务跳过,
  // 须先回填真实链接); 提交前失败只认 failed 且未提交。
  const hasRecordFor=j=>state.records.some(r=>r.page===j.page&&r.post===j.post&&r.target===j.target);
  const v8111Class=j=>v8111CleanupClass(j,hasRecordFor(j));
  function v8111Plan(list){
    const ids=[],skipped=[];
    for(const j of list){
      if(v8111Class(j)==='delete')ids.push(j.id);
      else skipped.push({id:j.id,reason:j.status==='posted'?'已发布：仅可归档':j.status==='running'?'执行中：仅可请求停止':j.submissionAttemptedAt&&!hasRecordFor(j)?'已进入发布提交阶段但未确认链接：请先回填真实链接后再清理':'当前状态不可清理'});
    }
    return{ids,skipped};
  }
  const reviewJobs=state.jobs.filter(j=>['needs_review','awaiting_review'].includes(j.status));
  const reviewPlan=v8111Plan(reviewJobs);
  const preSubmitFailedPlan=v8111Plan(state.jobs.filter(j=>j.status==='failed'&&!j.submissionAttemptedAt));
  const pendingStartPlan=v8111Plan(state.jobs.filter(j=>['queued','draft'].includes(j.status)));
  const pausedPlan=v8111Plan(state.jobs.filter(j=>j.status==='paused'));
  const selectedReviewPlan=v8111Plan(state.jobs.filter(j=>selected.includes(j.id)&&['needs_review','awaiting_review'].includes(j.status)));
  const selectedNonRunningPlan=v8111Plan(state.jobs.filter(j=>selected.includes(j.id)));
  const selectedCleanup=cleanupSelectedPlan(state.jobs,selected);
  async function startJobs(method,ids,plan,extra=''){
    // The ids here are the same array the button label was derived
    // from. The backend runs one page's jobs in turn, spaced by the
    // default page interval (first job now, later jobs delayed); no
    // fake countdown is shown, and no exact time is promised.
    const skippedBefore=plan?.skipped||[];
    try{
      const payload={ids};
      if(method==='jobs:run-now'){
        const chosenJobs=ids.map(id=>state.jobs.find(j=>j.id===id)).filter(Boolean);
        const hasOwnIntervals=chosenJobs.some(j=>j.intervalMinutes!==undefined&&j.intervalMinutes!==null&&Number.isFinite(Number(j.intervalMinutes)));
        if(!hasOwnIntervals)payload.intervalMinutes=defaultInterval;
      }
      const r=await perform(method,payload,'');
      const s=summarizeStartResult(r,ids,skippedBefore);
      const failedText=s.failed.length?`，${s.failed.length} 条无法启动：${s.failed.map(f=>f.error||f.id).join('；')}`:'';
      const skippedText=s.skipped.length?`；跳过 ${s.skipped.length} 条（${[...new Set(s.skipped.map(x=>x.reason))].join('；')}）`:'';
      notify(`${method==='jobs:run-now'?'已请求立即执行':'已请求启动'} ${s.requested} 条：已启动 ${s.started} 条${failedText}${skippedText}${extra}`);
    }catch(e){notify(e.message,'error');}
  }
  const CLEANUP_LABEL={queued:'排队等待',armed:'待发布',paused:'已暂停',canceled:'已取消',failed:'提交前失败'};
  async function cleanupByStatus(statuses,ids,allowed){
    const plan=cleanupPlan(state.jobs,ids||[],statuses,allowed);
    if(!plan.ids.length){notify(plan.skipped.length?`没有可清理的排帖，跳过 ${plan.skipped.length} 条（${[...new Set(plan.skipped.map(x=>x.reason))].join('；')}）`:'没有可清理的排帖','warn');return;}
    if(!(await confirm(`将清理 ${plan.ids.length} 条${statuses.map(s=>CLEANUP_LABEL[s]||s).join('、')}排帖（只删排帖行，帖文库、专页、小组、账号与发布记录不受影响）。${plan.skipped.length?`另有 ${plan.skipped.length} 条不符合清理条件，已跳过。`:''}确定吗？`,{title:'清理排帖',confirmLabel:'确认清理',danger:true})))return;
    try{const r=await perform('jobs:cleanup-by-status',{statuses,ids:plan.ids},'');const skipped=r?.skipped?.length?r.skipped:plan.skipped;notify(`已清理 ${r?.deleted??plan.ids.length} 条排帖${skipped.length?`，跳过 ${skipped.length} 条`:''}；只删排帖行，发布记录不受影响，仍可防止重发。`)}catch(e){notify(e.message,'error');}
  }
  async function archiveJobs(ids,statuses){
    const plan=archivePlan(state.jobs,ids||[],statuses);
    if(!plan.ids.length){notify('没有可归档的排帖','warn');return;}
    try{const r=await perform('jobs:archive',{ids:plan.ids},'');const skipped=r?.skipped?.length?r.skipped:plan.skipped;notify(`已归档 ${r?.archived??plan.ids.length} 条排帖${skipped.length?`，跳过 ${skipped.length} 条`:''}：提交记录与防重发标记已保留，不会重发。`)}catch(e){notify(e.message,'error');}
  }
  // V8.1.11 C1 路 (P1-2): 新口径批量清理。plan 由 v8111Plan 算好
  // (只含可删行的 id, 其余进 skipped 并带原因); 后端
  // jobs:cleanup-by-status 再按 domain.cjs classifyJobCleanup 校验
  // 一遍, 只删任务行, 记录/素材/专页小组绝不动。
  async function cleanupV8111(plan,label){
    if(!plan.ids.length){notify(plan.skipped.length?`没有可清理的${label}排帖，跳过 ${plan.skipped.length} 条（${[...new Set(plan.skipped.map(x=>x.reason))].join('；')}）`:`没有可清理的${label}排帖`,'warn');return;}
    if(!(await confirm(`将清理 ${plan.ids.length} 条${label}排帖（只删排帖行，帖文库、专页、小组、账号与发布记录不受影响；已提交但未确认链接的任务不会被删）。${plan.skipped.length?`另有 ${plan.skipped.length} 条不符合清理条件，已跳过。`:''}确定吗？`,{title:`清理${label}排帖`,confirmLabel:'确认清理',danger:true})))return;
    try{
      const statuses=[...new Set(state.jobs.filter(j=>plan.ids.includes(j.id)).map(j=>j.status))];
      const r=await perform('jobs:cleanup-by-status',{statuses,ids:plan.ids},'');
      const skipped=r?.skipped?.length?r.skipped:plan.skipped;
      notify(`已清理 ${r?.deleted??plan.ids.length} 条${label}排帖${skipped.length?`，跳过 ${skipped.length} 条`:''}；只删排帖行，发布记录不受影响，仍可防止重发。`);
      setSelected(selected.filter(id=>!(r?.deletedIds||plan.ids).includes(id)));
    }catch(e){notify(e.message,'error');}
  }
  async function activateLegacy(){
    // 确认后才调 jobs:activate-legacy；主进程再核一次绑定 / 小组池 /
    // 已发布记录，任一项不过就跳过并上报，绝不静默放进执行队列。
    const r=await perform('jobs:activate-legacy',{ids:legacy.activatable.map(j=>j.id)},'');
    const done=r?.activatedCount??r?.activated?.length??legacy.activatableCount;
    const skipped=r?.skippedCount??r?.skipped?.length??0;
    notify(`已激活 ${done} 条旧排帖${skipped?`，跳过 ${skipped} 条（见弹窗原因）`:''}；已激活的任务到计划时间自动执行`);
    setShowLegacy(false);
  }
  async function cleanupSelected(){
    const plan=selectedCleanup;
    if(!selected.length){notify('请先勾选要清理的排帖','warn');return;}
    if(!plan.ids.length){notify(`所选 ${selected.length} 条都不可清理，已全部跳过（${[...new Set(plan.skipped.map(x=>x.reason))].join('；')}）`,'warn');return;}
    if(!(await confirm(`所选 ${selected.length} 条中 ${plan.ids.length} 条可清理（排队等待 / 已取消 / 提交前失败），其余 ${plan.skipped.length} 条跳过。只删排帖行，发布记录不受影响。确定吗？`,{title:'清理已选排帖',confirmLabel:'确认清理',danger:true})))return;
    try{const r=await perform('jobs:cleanup-by-status',{statuses:['queued','canceled','failed'],ids:plan.ids},'');const skipped=r?.skipped?.length?r.skipped:plan.skipped;notify(`已清理 ${r?.deleted??plan.ids.length} 条排帖，跳过 ${skipped.length} 条；发布记录不受影响。`);setSelected(selected.filter(id=>!plan.ids.includes(id)))}catch(e){notify(e.message,'error');}
  }
  return <div className="schedule-view"><SectionHead eyebrow="PUBLISHING CALENDAR" title="专页排帖" description={`所有时间按 ${state.settings.timezone} 显示。新建排帖默认已启用，到计划时间自动执行。`} actions={<><Button icon="timeline" onClick={()=>navigate('timeline')}>排帖时间表</Button><Button variant="primary" icon="plus" onClick={()=>navigate('library')}>安排新帖文</Button></>}/><SchedulerSummaryBar panel={panel} nowMs={nowMs}/><LegacyActivationBanner legacy={legacy} onOpen={()=>setShowLegacy(true)}/>{showLegacy&&<Modal title="激活旧排帖" description="只激活下面列出的旧排帖（状态仍为“排队等待”的旧版本任务）。确认后改为已启用，到计划时间自动执行；取消则什么都不改。" onClose={()=>setShowLegacy(false)} onSubmit={activateLegacy} submitLabel={`确认激活 ${legacy.activatableCount} 条`} submitVariant="primary"><div className="stack"><p>将激活 <strong>{legacy.activatableCount} 条</strong>旧排帖：</p><div className="schedule-preview">{legacy.activatable.map((job,i)=><div key={job.id} className="row"><small>{i+1} · {state.pages.find(p=>p.id===job.page)?.name||job.page} → {job.target==='@page'?'专页主页':state.groups.find(g=>g.id===job.target)?.name||job.target}</small><span className="spacer"/><small>{displayDateTime(job.time,state.settings.timezone)}</small></div>)}</div>{legacy.notActivatableCount>0&&<Note tone="warning">另有 {legacy.notActivatableCount} 条不可激活，不会改动：{legacy.notActivatable.slice(0,5).map(j=>`${j.id.slice(0,12)}…（${j.reason}）`).join('；')}{legacy.notActivatableCount>5?`……等 ${legacy.notActivatableCount} 条`:''}</Note>}</div></Modal>}<div className="schedule-stats-row">{[['等待定时',panel.counts.pending],['正在执行',panel.counts.running],['待核查',panel.counts.needsReview],['已发布',panel.counts.posted],['发布失败',panel.counts.failed]].map(([label,value])=><div className="schedule-stat" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div><Card className="schedule-list-card"><div className="toolbar pad"><SmartPageSelect pages={state.pages} value={page} onChange={v=>{setPage(v);setSelected([]);}} counts={pageJobCounts} totalCount={statusJobs.length} allLabel="全部专页" ariaLabel="筛选排帖专页"/><SmartSelect variant="filter" icon="filter" highlightActive defaultValue="active" ariaLabel="筛选排帖状态" value={status} options={[{value:'active',label:'未完成任务'},{value:'all',label:'所有任务'},...['draft','queued','armed','waiting_interval','paused','awaiting_review','rechecking','needs_review','posted','failed','canceled'].map(s=>({value:s,label:humanStatus(s)}))]} onChange={v=>{setStatus(v);setSelected([]);}}/><span className="spacer"/><Button icon="trash" variant="small ghost" disabled={!deadCount} onClick={async()=>{if(!(await confirm(`将清理 ${deadCount} 条已完成、已取消或失败的排帖（发布记录不受影响，仍可防止重发）。确定吗？`,{title:'一键清理排帖',confirmLabel:'确认清理',danger:true})))return;try{const r=await perform('jobs:cleanup',{});notify(`已清理 ${r?.deleted||0} 条排帖`)}catch(e){notify(e.message,'error')}}}>一键清理{deadCount?`（${deadCount} 条）`:''}</Button><Button icon="pause" variant="small" disabled={!stoppable.length} onClick={()=>run('jobs:stop',{ids:stoppable.map(j=>j.id)},'已请求暂停所选任务')}>暂停{selected.length?'所选':'列表任务'}</Button><Button icon="play" variant="small ghost" disabled={!startable.length} onClick={()=>startJobs('jobs:run',startable.ids,startable,reviewStartable.length?`；其中 ${reviewStartable.length} 条为人工确认模式，只做浏览器准备、不会自动点击发布`:'')}>启动定时 {startable.ids.length} 条</Button><Button icon="play" variant="primary small" disabled={!runNow.ids.length} title="按专页间隔顺次执行：首条立即执行，后续延后" onClick={()=>startJobs('jobs:run-now',runNow.ids,runNow)}>立即执行 {runNow.ids.length} 条</Button></div>{runNow.ids.length>1&&<p className="muted pad">立即执行将按专页间隔顺次执行：首条立即执行，后续同专页任务按默认间隔（{defaultInterval} 分钟）延后；不同专页互不影响。具体执行时间以后端调度为准，不做倒计时。</p>}<div className="toolbar pad cleanup-bar"><span><small>批量管理 · 只删排帖行，帖文库、专页、小组、账号与发布记录不受影响</small></span><span className="spacer"/><Button icon="trash" variant="small ghost" disabled={!queuedCount} onClick={()=>cleanupByStatus(['queued'])}>一键清理排队等待{queuedCount?`（${queuedCount} 条）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!canceledCount} onClick={()=>cleanupByStatus(['canceled'])}>一键清理已取消{canceledCount?`（${canceledCount} 条）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!preSubmitFailedPlan.ids.length} onClick={()=>cleanupV8111(preSubmitFailedPlan,'提交前失败')}>一键清理提交前失败{preSubmitFailedPlan.ids.length?`（${preSubmitFailedPlan.ids.length} 条）`:''}</Button><Button icon="folder" variant="small ghost" disabled={!reviewCount} onClick={()=>archiveJobs([],['needs_review','awaiting_review'])}>一键归档待核查{reviewCount?`（${reviewCount} 条）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!reviewPlan.ids.length} onClick={()=>cleanupV8111(reviewPlan,'待核查')}>一键清理全部待核查{reviewPlan.ids.length?`（${reviewPlan.ids.length} 条）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!selectedReviewPlan.ids.length} onClick={()=>cleanupV8111(selectedReviewPlan,'选中的待核查')}>清理选中的待核查{selected.length?`（${selectedReviewPlan.ids.length} 条可清理）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!pendingStartPlan.ids.length} onClick={()=>cleanupV8111(pendingStartPlan,'待启动')}>一键清理待启动{pendingStartPlan.ids.length?`（${pendingStartPlan.ids.length} 条）`:''}</Button><Button icon="trash" variant="small ghost" disabled={!pausedPlan.ids.length} onClick={()=>cleanupV8111(pausedPlan,'已暂停')}>一键清理已暂停{pausedPlan.ids.length?`（${pausedPlan.ids.length} 条）`:''}</Button><Button icon="trash" variant="small" disabled={!selected.length||!selectedCleanup.ids.length} onClick={cleanupSelected}>清理已选{selected.length?`（${selectedCleanup.ids.length} 条可清理）`:''}</Button><Button icon="trash" variant="small" disabled={!selectedNonRunningPlan.ids.length} onClick={()=>cleanupV8111(selectedNonRunningPlan,'选中的非运行任务')}>清理已选非运行任务{selected.length?`（${selectedNonRunningPlan.ids.length} 条可清理）`:''}</Button></div>{blocked.length>0&&<p className="muted pad">其中 {blocked.length} 条待核查（需先到 Facebook 核对并回填实际发布链接，或取消后重新安排），无法启动。</p>}<Table headers={[<input type="checkbox" aria-label="选择当前任务列表" checked={!!rows.length&&rows.every(j=>selected.includes(j.id))} onChange={e=>setSelected(e.target.checked?rows.map(j=>j.id):[])}/>, '计划时间','内容快照','专页 / 发布位置','账号与方式','状态','操作']} empty={!rows.length&&<Empty icon="calendar" title="这个范围还没有排帖" description="在帖文库里选一条帖文，点“排帖”，即可安排到这里。" action={<Button onClick={()=>navigate('library')}>前往帖文库</Button>}/>}>
      {rows.map(job=>{const pageItem=state.pages.find(p=>p.id===job.page),group=state.groups.find(g=>g.id===job.target),account=state.accounts.find(a=>a.id===job.account);const accountChain=(Array.isArray(job.accounts)&&job.accounts.length?job.accounts:[job.account]).map(id=>state.accounts.find(a=>a.id===id)?.name||id);const record=state.records.find(r=>r.post===job.post&&r.page===job.page&&r.target===job.target);const recordLink=record?.link||'';const isPageRestricted=job.status==='paused'&&(job.restrictedReason==='page_restricted'||/专页受限/.test(job.error||''));const isRetryCountdown=job.status==='waiting_interval'&&job.retryPending===true;const rawReason=deriveWaitReason(job,{nowMs,schedulerEnabled:panel.enabled,schedulerPaused:panel.paused,...(blockers.get(job.id)||{})});const reason=rawReason?{...rawReason,text:formatReasonTimes(rawReason.text,state.settings.timezone)}:null;const countdown=deriveJobCountdown(job,{nowMs,reasonText:reason?.text||'',intervalReadyAtMs:(blockers.get(job.id)||{}).intervalReadyAtMs??null});const expectedMs=expectedStartMs(job);const planMs=Date.parse(job.time);return <tr key={job.id}><td><input type="checkbox" aria-label="选择此任务" checked={selected.includes(job.id)} onChange={()=>setSelected(toggleList(selected,job.id))}/></td><td><ScheduleTime value={job.time} zone={state.settings.timezone}/>{Number.isFinite(expectedMs)&&Number.isFinite(planMs)&&expectedMs!==planMs&&<small className="muted job-expected">预计 {displayDate(new Date(expectedMs).toISOString(),state.settings.timezone)}</small>}</td><td><button className="asset-cell" onClick={()=>openModal({type:'job',job})}><Media id={job.assetThumbMedia||job.assetComposite||(job.assetMime?.startsWith('image/')?job.assetMedia:'')}/><span><strong className="clamp2">{job.caption||'无引导语的素材帖'}</strong><small>{job.post}</small></span></button></td><td><strong>{pageItem?.name||job.page}</strong><small>{job.target==='@page'?'专页主页':group?.name||job.target}</small></td><td>{account?.name||'未绑定账号'}{accountChain.length>1&&<small>备用：{accountChain.slice(1).join('、')}</small>}<small>{job.mode==='automatic'?'校验身份后自动提交':'浏览器准备 / 人工确认'}</small></td><td>{isPageRestricted?<Badge tone="red">专页受限 · 已关闭</Badge>:isRetryCountdown?<Badge tone="orange">失败换号重试（第 {job.retryCount||1} 次）</Badge>:job.restrictedReason==='page_restricted'&&job.status==='needs_review'?<Badge tone="orange">专页受限 · 待核查</Badge>:<Status value={job.status}/>}{!isPageRestricted&&<JobCountdown job={job} nowMs={nowMs} reasonText={reason?.text||''} intervalReadyAtMs={(blockers.get(job.id)||{}).intervalReadyAtMs??null}/>}{isPageRestricted?<small className="muted wait-reason">任务已结束，除非下次手动开启</small>:(isRetryCountdown&&reason?<small className="muted wait-reason">{reason.text}</small>:(reason&&!['waiting','interval','due-blocked','running'].includes(countdown.kind)&&<small className="muted wait-reason">{reason.text}</small>))}{!isPageRestricted&&job.error&&(!reason||(reason.code!=='failed'&&reason.text!==job.error))&&<small className="inline-error clamp2" title={job.error}>{job.error}</small>}</td><td><div className="row wrap job-actions">{rowActions(job).includes('edit')&&<IconButton icon="edit" label="修改计划时间" onClick={()=>openModal({type:'jobtime',job})}/>}
<IconButton icon="eye" label="查看任务内容" onClick={()=>openModal({type:'job',job})}/>
{isRetryCountdown&&<Button variant="small primary" onClick={()=>startJobs('jobs:run-now',[job.id],{ids:[job.id],skipped:[],requested:1})}>立即换号重试</Button>}
{isRetryCountdown&&<Button variant="small ghost" onClick={()=>run('jobs:update',{id:job.id,patch:{cancelAutoRetry:true}},'已停止本条排帖的自动换号重试')}>停止自动重试</Button>}
{!isRetryCountdown&&(rowActions(job).includes('start')||rowActions(job).includes('resume')||rowActions(job).includes('rerun'))&&<Button variant="small" onClick={()=>startJobs(job.mode==='automatic'?'jobs:run-now':'jobs:run',[job.id],job.mode==='automatic'?runNowPlan([job],[]):startPlan([job],[]))}>{isPageRestricted?'手动开启':job.status==='paused'?'恢复':job.status==='failed'?'重新执行':'启动'}</Button>}
{job.mode==='review'&&['queued','paused','failed','armed'].includes(job.status)&&!requiresLinkCheck(job)&&<Button variant="small ghost" title="明确改为自动发布后才会点击发布按钮" onClick={()=>run('jobs:update',{id:job.id,patch:{mode:'automatic'}},'已将这条排帖改为自动发布')}>改为自动发布</Button>}
{rowActions(job).includes('pause')&&<Button variant="small" onClick={()=>run('jobs:stop',{ids:[job.id]},'已请求暂停')}>暂停</Button>}
{rowActions(job).includes('stop')&&<Button variant="small" onClick={()=>run('jobs:stop',{ids:[job.id]},'已请求停止，安全结束后可清理')}>请求停止</Button>}
{job.status==='needs_review'&&job.submissionAttemptedAt&&<Button variant="small" onClick={()=>run('jobs:recover-link',{id:job.id},'已立即开始读取帖文链接（直接在新标签页或独立浏览器打开，无需排队等待；只读不重发）')}>读取已打开帖文链接</Button>}
{rowActions(job).includes('recheck')&&<Button variant="small" onClick={()=>run('jobs:recheck-link',{id:job.id},'已立即开始重新核查链接（无需等待其他发布队列，待审核帖文将自动返回成功；只核对不重发）')}>重新核查链接</Button>}
{job.status==='needs_review'
  ? <Button variant="small" icon="link" onClick={()=>openModal({type:'record',job})}>手动回填链接</Button>
  : (job.status!=='canceled'&&<IconButton icon="link" label="回填实际发布链接" onClick={()=>openModal({type:'record',job})}/>)}
{rowActions(job).includes('view-link')&&<Button variant="small ghost" disabled={!recordLink} onClick={()=>run('external:open',{url:recordLink})}>查看链接</Button>}
{rowActions(job).includes('archive')&&<Button variant="small ghost" onClick={()=>archiveJobs([job.id])}>归档</Button>}
{rowActions(job).includes('cleanup')&&<Button variant="small ghost" onClick={()=>cleanupByStatus(['canceled'],[job.id])}>清理</Button>}
{rowActions(job).includes('delete')&&<IconButton icon="trash" label="删除排帖" onClick={()=>cleanupByStatus([job.status],[job.id],ROW_DELETABLE_STATUSES)}/>}
{(rowActions(job).includes('cancel')||['queued','armed','paused','failed'].includes(job.status))&&<IconButton icon="close" label="取消排帖" disabled={['posted','running','canceled'].includes(job.status)} onClick={async()=>{if(await confirm(requiresLinkCheck(job)?'请先到 Facebook 核对是否已经发布。取消只停止软件任务，不会删除或撤回 Facebook 帖子。确认放弃这条任务？取消后旧任务不能重启。':'取消这条排帖？旧任务不能重启；需要时可回帖文库重新安排。',{title:'取消排帖',confirmLabel:'确认取消',danger:true}))run('jobs:update',{id:job.id,patch:{status:'canceled'}},'排帖已取消')}}/>}</div></td></tr>})}
    </Table></Card><SchedulerStatusPanel panel={panel} nowMs={nowMs}/></div>;
}

export function JobDetails({job,onClose,openModal}) {const{state,run}=useMuse();const page=state.pages.find(p=>p.id===job.page),group=state.groups.find(g=>g.id===job.target);const accountChain=(Array.isArray(job.accounts)&&job.accounts.length?job.accounts:[job.account]).map(id=>state.accounts.find(a=>a.id===id)?.name||id);const rawWaitReason=deriveWaitReason(job,{nowMs:Date.now(),schedulerEnabled:state.settings.schedulerEnabled!==false});const waitReason=rawWaitReason?{...rawWaitReason,text:formatReasonTimes(rawWaitReason.text,state.settings.timezone)}:null;return <div className="stack"><div className="detail-meta"><Status value={job.status}/><span>{page?.name||job.page} → {job.target==='@page'?'专页主页':group?.name||job.target}</span><span>{displayDate(job.time,state.settings.timezone)}</span></div>{waitReason&&<small className="muted">未执行原因：{waitReason.text}</small>}<small className="muted">发帖账号：{accountChain[0]||'未绑定账号'}{accountChain.length>1?`（首选） · 备用：${accountChain.slice(1).join('、')}`:''} · 同一帖文只发一次</small>
      <div className="post-meta-lines"><small>计划时间：{job.time?displayDateTime(job.time,state.settings.timezone):'—'}</small><small>同专页发布间隔：{job.intervalMinutes!==undefined&&job.intervalMinutes!==null&&Number.isFinite(Number(job.intervalMinutes))?`${job.intervalMinutes} 分钟（本批设定）`:`${state.settings.defaultPageIntervalMinutes ?? state.settings.publishIntervalMinutes ?? 15} 分钟（配置默认）`}</small><small>实际开始：{job.startedAt?displayDateTime(job.startedAt,state.settings.timezone):'—'}</small><small>实际发布：{job.publishedAt?displayDateTime(job.publishedAt,state.settings.timezone):job.finishedAt?displayDateTime(job.finishedAt,state.settings.timezone):'—'}</small>{job.delayReason&&<small>延迟原因：{formatReasonTimes(job.delayReason,state.settings.timezone)}</small>}</div><div className="row wrap"><Button icon="globe" variant="small" onClick={()=>run('accounts:open',{id:job.account,url:`https://www.facebook.com/${encodeURIComponent(job.page)}`},'已加入专页预览队列')}>查看发布专页</Button>{job.target!=='@page'&&<Button icon="globe" variant="small" onClick={()=>run('accounts:open',{id:job.account,url:`https://www.facebook.com/groups/${encodeURIComponent(job.target)}`},'已加入小组预览队列')}>查看目标小组</Button>}<Button icon="eye" variant="small" onClick={()=>run('accounts:focus',{id:job.account})}>查看操作窗口</Button></div><Note>可先在真实浏览器审阅专页、小组规则及发帖内容。预览操作排队执行，不会自动产生互动。</Note>{job.legacyComposite&&<Note tone="warning">历史拼接图任务：排帖时保存的是 V8.1.8 的上下拼接图；彩色背景模式下该拼接图不再用于发布，如需发布请取消后按彩色背景模式重新排帖。</Note>}{isColorBgJob(job)&&<ColorBgAssist job={job} post={state.posts.find(p=>p.id===job.post)} />}<div className="row wrap"><Badge>{publishModeLabel(job.publishMode||resolvePublishModeForView({bgId:job.bgId,foreign:job.caption,mediaId:job.originalMediaId||job.assetMedia,compositeMedia:job.assetComposite}))}</Badge>{job.bgId&&<Badge tone="blue">背景样式 ID {job.bgId}</Badge>}{job.originalMediaId&&<Badge>原始图片 {job.originalMediaId.slice(0,12)}…</Badge>}</div><div className="post-detail-layout"><Media id={job.legacyComposite?(job.originalMediaId||''):(job.assetThumbMedia||(job.publishMode==='local_composite'?job.assetComposite:'')||(job.assetMime?.startsWith('image/')?job.assetMedia:''))}/><div><h3>排帖时保存的正文</h3><div className="caption-block">{job.caption||'此排帖不附加引导语。'}</div>{job.assetZh&&<><h4>中文参考</h4><p>{job.assetZh}</p></>}{job.promo&&<><h4>推广链接</h4><p className="break-all">{job.promo}</p></>}<div className="row wrap"><Button icon="copy" variant="small" onClick={()=>run('clipboard:copy',{text:(job.caption||'')+(job.promo?'\n'+job.promo:'')},'正文已复制')}>复制正文</Button>{(job.originalMediaId||job.assetMedia)&&<Button icon="download" variant="small" onClick={()=>run('media:download',{mediaId:job.publishMode==='local_composite'?job.assetComposite:(job.originalMediaId||job.assetMedia)})}>另存素材</Button>}{job.assetDrive&&<Button icon="globe" variant="small ghost" onClick={()=>run('external:open',{url:job.assetDrive.includes('://')?job.assetDrive:`https://drive.google.com/file/d/${job.assetDrive}/view`})}>打开排帖素材来源</Button>}</div></div></div>{job.error&&<Note tone="warning">{job.error}</Note>}{job.status==='needs_review'&&job.reviewCandidates?.length>0&&<div className="stack"><h3>已发现的待核查帖文链接（未确认）</h3><Note tone="warning">这些链接来自提交后的新候选，或旧任务当前目标页面中的可见帖文，不一定属于本次排帖。请打开后核对原图、作者及发布时间，确认正确才保存，不会重发。</Note>{job.reviewCandidates.map((candidate,i)=><div className="stack" key={candidate.link}><small className="break-all">候选 {i+1} · {candidate.source==='visible-feed-review'?'旧任务页面候选':'提交后新候选'} · {candidate.authorMatched?'作者匹配':'作者未确认'} · {candidate.mediaCount} 张媒体 · {candidate.recent?'近期时间标记':'时间未确认'}</small><code className="break-all">{candidate.link}</code><div className="row wrap"><Button icon="globe" variant="small" onClick={()=>run('accounts:open',{id:job.account,url:candidate.link},'已加入候选帖文核对队列')}>打开候选帖文</Button><Button icon="link" variant="small" onClick={()=>openModal({type:'record',job:{...job,reviewCandidateLink:candidate.link}})}>核对后回填</Button></div></div>)}</div>}<Note>{requiresLinkCheck(job)?'这条任务已经进入发布确认阶段。请核查原帖子并回填真实链接；如果决定放弃，核对浏览器后可在排帖列表中显式取消。':'这里显示创建排帖时的内容。要改用新文案或新素材，请取消未执行的任务，再回帖文库重新安排。'}</Note><div className="row"><Button icon="globe" onClick={()=>run('jobs:prepare',{id:job.id},'已启动浏览器准备任务')} disabled={!['queued','paused','failed'].includes(job.status)||requiresLinkCheck(job)}>打开浏览器准备</Button>{job.status==='needs_review'&&job.submissionAttemptedAt&&<Button variant="primary" icon="link" onClick={()=>run('jobs:recover-link',{id:job.id},'已立即开始读取帖文链接（直接在新标签页或独立浏览器打开，无需排队等待；只读不重发）')}>读取已打开帖文链接</Button>}{job.status==='needs_review'&&job.submissionAttemptedAt&&<Button icon="refresh" onClick={()=>run('jobs:recheck-link',{id:job.id},'已立即开始重新核查链接（无需等待其他发布队列，待审核帖文将自动返回成功；只核对不重发）')}>重新核查链接</Button>}{job.status==='needs_review'&&<Button icon="x" variant="small ghost" onClick={()=>run('browser:close-review-window',{id:job.id},'已请求关闭待核查窗口（不占并发名额，不影响核查记录与防重发标记）')}>关闭待核查窗口</Button>}<Button icon="link" onClick={()=>openModal({type:'record',job})}>手动回填链接</Button></div></div>;}
