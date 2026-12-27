import { ErrorConsole } from './ErrorConsole.jsx';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useMuse, SectionHead, Card, Button, Field, Note, Badge, Icon, Empty, TaskProgress, Table, Switch } from './ui.jsx';
import { importKinds, importHeaders } from './Forms.jsx';
import { displayDate, durationToDisplay, durationToMs, durationConvert, buildPublishSettingsPatch, PUBLISH_SETTINGS_DEFAULTS, MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS, MAX_PREFLIGHT_CONTENT_WAIT_MS, MAX_POST_PUBLISH_CHECK_WAIT_MS, MAX_MANUAL_WAIT_MS } from './time.mjs';

// Model catalogues, checked against the providers' own model lists on
// 2026-11-28. Gemini 3 is the current family (2.5 retired Oct 2026 per
// one source, kept as fallback by another — not listed). Groq's free /
// Developer plans now serve the gpt-oss family; llama 3.3/3.1 moved to
// Enterprise-only on 2026-08-16, so they are marked as such. Blank means
// "auto": the app asks the provider which models are available and picks.
const GEMINI_MODELS=[['','自动选择（由服务商返回可用模型）'],['gemini-3.1-pro-preview','gemini-3.1-pro-preview（旗舰 Pro）'],['gemini-3.7-flash','gemini-3.7-flash（最新 Flash）'],['gemini-3.5-flash','gemini-3.5-flash'],['gemini-3-flash-preview','gemini-3-flash-preview'],['gemini-3.5-flash-lite','gemini-3.5-flash-lite（轻量）'],['gemini-3.1-flash-lite','gemini-3.1-flash-lite（轻量）']];
const GROQ_MODELS=[['','自动选择（由服务商返回可用模型）'],['openai/gpt-oss-120b','openai/gpt-oss-120b'],['openai/gpt-oss-20b','openai/gpt-oss-20b'],['qwen/qwen3.8-27b','qwen/qwen3.8-27b（预览）'],['llama-3.3-70b-versatile','llama-3.3-70b-versatile（企业版）'],['llama-3.1-8b-instant','llama-3.1-8b-instant（企业版）']];
// A model saved before this list existed (or typed by hand) keeps showing
// as its own option instead of silently resetting to auto.
function modelOptions(list, saved) { const rows = [...list]; if (saved && !list.some(([v]) => v === saved)) rows.push([saved, saved + '（已保存）']); return rows; }
// V8.1.4: whole-app zoom control. The single source is settings.zoomFactor
// (0.6-1.75, step 0.05, default 1.0), applied natively by the main process
// with webContents.setZoomFactor. Changing it here saves immediately, so
// the new size applies at once and survives a restart; the old uiScale
// setting is retired (see src/main/zoom.cjs — an old uiScale is converted
// to zoomFactor once on load, never stacked on top of it).
const ZOOM_PERCENTS = Array.from({length: 24}, (_, i) => 60 + i * 5);
function ZoomControl() {
  const {state, perform} = useMuse();
  const [busy, setBusy] = useState(false);
  const pct = Math.round((Number(state.settings.zoomFactor) || 1) * 100);
  const apply = async next => {
    const value = Math.min(175, Math.max(60, Math.round(Number(next) / 5) * 5));
    if (value === pct || busy) return;
    setBusy(true);
    try {
      await perform('settings:save', {patch: {zoomFactor: value / 100}});
      window.muse?.setZoomFactor?.(value / 100).catch(() => {});
    } finally { setBusy(false); }
  };
  return <Card title="界面缩放" description="整个界面一起放大或缩小：导航、顶栏、文字、卡片、按钮、表格和弹窗都跟着变。">
    <div className="pad stack">
      <div className="row wrap">
        <Button variant="small" disabled={busy || pct <= 60} onClick={() => apply(pct - 5)}>− 5%</Button>
        <select aria-label="界面缩放比例" value={String(pct)} disabled={busy} onChange={e => apply(Number(e.target.value))} style={{maxWidth: 150}}>
          {ZOOM_PERCENTS.map(p => <option value={String(p)} key={p}>{p}%{p === 100 ? '（默认）' : ''}</option>)}
        </select>
        <Button variant="small" disabled={busy || pct >= 175} onClick={() => apply(pct + 5)}>+ 5%</Button>
        <Button variant="small ghost" disabled={busy || pct === 100} onClick={() => apply(100)}>恢复 100%</Button>
        <span className="muted"><small>当前 {pct}%</small></span>
      </div>
      <small>也可以用 Ctrl+滚轮上下、Ctrl + / − 步进、Ctrl+0 恢复 100%。缩放比例保存在本机设置里，重启软件后保持不变。</small>
    </div>
  </Card>;
}
// V8.1.8 秒/分钟两档的时间输入框（毫秒只作内部存储，见 time.mjs）。
// 数字框固定 132px 宽（见 styles.css .duration-action），type=number
// step=1 支持键盘输入与上下键；单位切换按毫秒换算 value，不丢值。
function DurationField({label, hint, display, onDisplayChange, onCommit, maxMs}) {
  const max = display.unit === 'min' ? Math.max(0, Math.floor(maxMs / 60000)) : Math.max(0, Math.floor(maxMs / 1000));
  return <Field label={label} hint={hint}><div className="input-action duration-action"><input type="number" aria-label={label} min="0" max={max} step="1" value={display.value} onChange={e => onDisplayChange({...display, value: e.target.value})} onBlur={() => onCommit(display)}/><select aria-label={`${label}单位`} value={display.unit} onChange={e => onDisplayChange(durationConvert(display, e.target.value))}><option value="s">秒</option><option value="min">分钟</option></select></div></Field>;
}
// V8.1.6: 配置中心改为 6 组圆角卡片（单页，无标签页切换）；已有设置项
// 按语义归入各组，无一删除。保存仍走 settings:save / keys:save，重启
// 后保持。开关统一用 ui.jsx 的 Switch（macOS 拨动样式）。
function defaultIntervalValue(settings) {
  const v = Number(settings?.defaultPageIntervalMinutes ?? settings?.publishIntervalMinutes ?? 15);
  return Number.isFinite(v) && v >= 1 && v <= 1440 ? v : 15;
}
// V8.1.11 C1 路: 新增设置键的默认值 (与 domain.cjs defaultState 同源)。
// defaultScheduleDelayMs 默认 3 分钟; 首页/专页/小组三路检查时间
// 上限默认各 5 秒。
const V8111_DEFAULTS={defaultScheduleDelayMs:180000,preflightHomeCheckWaitMs:5000,preflightPageCheckWaitMs:5000,preflightGroupCheckWaitMs:5000,postPublishDisplayCheckWaitMs:15000,warmUpDurationMs:45000};
const V8111_MAX={defaultScheduleDelayMs:86400000,preflightHomeCheckWaitMs:60000,preflightPageCheckWaitMs:60000,preflightGroupCheckWaitMs:60000,postPublishDisplayCheckWaitMs:60000,warmUpDurationMs:1800000};
const SETTINGS_TABS=[
  {id:'publish',num:1,label:'发布任务设置'},
  {id:'browser',num:2,label:'浏览器与并发'},
  {id:'google',num:3,label:'Google 表格与网盘'},
  {id:'ai',num:4,label:'AI 与接口密钥'},
  {id:'display',num:5,label:'界面与显示'},
  {id:'backup',num:6,label:'备份、缓存与更新'},
];
// 任务中心资源状态（约定通道 queue:status，主进程已提供；浏览器预览
// 中不可用时显示占位说明）。
function QueueStatusCard() {
  const {state, call} = useMuse();
  const [queue, setQueue] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () => call('queue:status').then(q => { if (alive) { setQueue(q || null); setUnavailable(false); } }).catch(() => { if (alive) setUnavailable(true); });
    load();
    const t = setInterval(load, 3000);
    return () => { alive = false; clearInterval(t); };
  }, [call]);
  const review = state.jobs.filter(j => ['needs_review', 'awaiting_review'].includes(j.status)).length;
  const available = queue ? Math.max(0, Number(queue.maxBrowsers || 0) - Number(queue.running || 0)) : null;
  return <div className="pad stack">
    {unavailable && !queue ? <Note tone="warning">任务中心数据待接入：queue:status 通道未就绪（桌面版主进程已提供该通道，浏览器预览中不可用）。</Note> : <>
      <div className="queue-status-grid">
        <div className="queue-stat"><span>运行中</span><strong>{queue?.running ?? '—'}</strong></div>
        <div className="queue-stat"><span>排队等待</span><strong>{queue?.waiting ?? '—'}</strong></div>
        <div className="queue-stat"><span>待核查 / 待人工</span><strong>{review}</strong></div>
        <div className="queue-stat"><span>可用名额</span><strong>{available ?? '—'}{queue ? <small> / {queue.maxBrowsers} 个浏览器</small> : null}</strong></div>
      </div>
      <small className="muted">来自任务中心 queue:status，每 3 秒刷新；可用名额 = 最大同时运行浏览器数量 − 运行中任务数。</small>
    </>}
  </div>;
}
// Google 授权界面：文件选择 / 测试 / 更换 / 清除调用主进程通道
// auth:pick-service-account、auth:pick-oauth、auth:test-service-account、
// auth:test-oauth、auth:clear-service-account、auth:clear-oauth，状态
// 来自 auth:status（getGoogleAuthStatus）。下方“手动粘贴（现有方式）”
// 仍保留，可直接保存凭据。
function GoogleAuthCard() {
  const {secretStatus, run, call, notify} = useMuse();
  const keys = secretStatus.keys || {};
  const [authStatus, setAuthStatus] = useState(null);
  const [saTest, setSaTest] = useState('');
  const [saTestErr, setSaTestErr] = useState('');
  const [oauthTest, setOauthTest] = useState('');
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const loadStatus = async () => {
    try { const st = await call('auth:status'); setAuthStatus(st || null); setStatusUnavailable(false); }
    catch (e) { setStatusUnavailable(true); }
  };
  useEffect(() => { loadStatus(); }, []);
  const sa = authStatus?.serviceAccount || {};
  const oa = authStatus?.oauth || {};
  const pickSA = async () => { const r = await run('auth:pick-service-account', {}); if (r && !r.canceled) { setSaTest(''); setSaTestErr(''); notify('服务账号已导入'); loadStatus(); } };
  const testSA = async () => {
    setSaTest(''); setSaTestErr('');
    try {
      const r = await call('auth:test-service-account', {});
      const msg = r?.detail || '服务账号连接测试通过';
      setSaTest(msg);
      notify(msg);
    } catch (e) {
      const msg = e?.message || '服务账号测试失败';
      setSaTestErr(msg);
      notify(msg, 'error');
    }
  };
  const clearSA = async () => { const r = await run('auth:clear-service-account', {}, '已清除服务账号'); if (r?.status) setAuthStatus(r.status); else loadStatus(); setSaTest(''); setSaTestErr(''); };
  const pickOAuth = async () => { const r = await run('auth:pick-oauth', {}); if (r && !r.canceled) { notify('OAuth 凭据已导入'); loadStatus(); } };
  const testOAuth = async () => { const r = await run('auth:test-oauth', {}); if (r?.detail) setOauthTest(r.detail); else if (r) setOauthTest('Google OAuth 连接测试通过'); };
  const clearOAuth = async () => { const r = await run('auth:clear-oauth', {}, '已清除 Google OAuth 凭据'); if (r?.status) setAuthStatus(r.status); else loadStatus(); setOauthTest(''); };
  const openCloudApi = api => {
    const base = `https://console.cloud.google.com/apis/library/${api}`;
    const target = sa.projectId ? `${base}?project=${encodeURIComponent(sa.projectId)}` : base;
    run('external:open', { url: target });
  };
  const hasBothGoogleAuth=(sa.configured||keys.googleServiceAccount)&&(oa.configured||keys.driveToken);
  return <div className="pad stack">
    {statusUnavailable&&<Note tone="warning">授权状态待接入：auth:status 通道未就绪（桌面版主进程已提供该通道，浏览器预览中不可用）。文件选择、测试与清除按钮仍可尝试调用约定通道。</Note>}
    {hasBothGoogleAuth&&<Note>当前同时保存了 Service Account 与 Google OAuth。读取/回写 Google 表格与下载网盘素材将<strong>优先使用 Service Account{sa.projectId?`（项目 ${sa.projectId}）`:''}</strong>，失败时才自动回退到 Google OAuth；如果旧的 OAuth 授权不再需要，建议点击右侧「清除」。</Note>}
    <div className="google-auth-grid">
      <div className="auth-box">
        <div className="row" style={{justifyContent:'space-between',alignItems:'center'}}>
          <h3 style={{margin:0}}>Service Account</h3>
          {hasBothGoogleAuth&&<Badge tone="blue">当前优先</Badge>}
        </div>
        <dl className="info-list">
          <div><dt>文件</dt><dd>{sa.fileName || '未选择文件'}</dd></div>
          <div><dt>路径</dt><dd className="break-all">{sa.filePath || '—'}</dd></div>
          <div><dt>服务账号邮箱</dt><dd className="break-all">{sa.clientEmail || '—'}</dd></div>
          <div><dt>所属项目 ID</dt><dd className="break-all"><code>{sa.projectId || '—'}</code></dd></div>
          <div><dt>状态</dt><dd><Badge tone={sa.configured || keys.googleServiceAccount ? 'green' : ''}>{sa.configured || keys.googleServiceAccount ? '已保存' : '未配置'}</Badge></dd></div>
        </dl>
        <div className="row wrap">
          <Button icon="folder" variant="small" onClick={pickSA}>{sa.configured || keys.googleServiceAccount ? '更换文件' : '选择服务账号 JSON 文件'}</Button>
          <Button variant="small ghost" onClick={testSA}>测试</Button>
          <Button variant="small ghost" disabled={!sa.configured && !keys.googleServiceAccount} onClick={clearSA}>清除</Button>
        </div>
        {(sa.configured || keys.googleServiceAccount) && (
          <div className="row wrap" style={{gap:6}}>
            <Button icon="globe" variant="small ghost" onClick={() => openCloudApi('sheets.googleapis.com')}>去本项目启用 Sheets API</Button>
            <Button icon="globe" variant="small ghost" onClick={() => openCloudApi('drive.googleapis.com')}>去本项目启用 Drive API</Button>
          </div>
        )}
        {saTest&&<small className="muted" style={{color:'#157a55'}}>{saTest}</small>}
        {saTestErr&&<div className="form-error" style={{marginTop:4,fontSize:11.5}}>{saTestErr}</div>}
        <small className="muted">请确保在 Google Cloud 左上角切换到本项目（{sa.projectId || '见上方项目 ID'}）启用 Google Sheets API 与 Google Drive API，并把表格以“编辑者”共享给服务账号邮箱。</small>
      </div>
      <div className="auth-box">
        <h3>Google OAuth</h3>
        <dl className="info-list">
          <div><dt>文件</dt><dd>{oa.fileName || '未选择文件'}</dd></div>
          <div><dt>令牌尾号</dt><dd>{oa.tokenTail || '—'}</dd></div>
          <div><dt>有效期至</dt><dd>{oa.expiresAt || '—'}</dd></div>
          <div><dt>状态</dt><dd><Badge tone={oa.configured && !oa.expired ? 'green' : oa.configured ? 'orange' : ''}>{oa.configured ? (oa.expired ? '已过期' : '已保存') : (keys.driveToken ? '已保存' : '未配置')}</Badge></dd></div>
        </dl>
        <div className="row wrap">
          <Button icon="folder" variant="small" onClick={pickOAuth}>{oa.configured || keys.driveToken ? '更换授权' : '选择 OAuth 凭据 / 授权'}</Button>
          <Button variant="small ghost" onClick={testOAuth}>测试</Button>
          <Button variant="small ghost" disabled={!oa.configured && !keys.driveToken} onClick={clearOAuth}>清除</Button>
        </div>
        {oauthTest&&<small className="muted">{oauthTest}</small>}
        <small className="muted">短期令牌过期后需要重新授权；权限应覆盖实际使用的服务。{oa.hasRefreshToken?'已含刷新凭据。':''}</small>
      </div>
    </div>
  </div>;
}
const TIMEZONE_PRESETS=[
  ['Asia/Shanghai','中国北京时间 · Asia/Shanghai (UTC+8)'],
  ['Europe/Belgrade','塞尔维亚贝尔格莱德 · Europe/Belgrade'],
  ['Europe/Athens','希腊雅典 · Europe/Athens'],
  ['Europe/London','英国伦敦 · Europe/London'],
  ['Europe/Berlin','德国柏林 · Europe/Berlin'],
  ['Europe/Paris','法国巴黎 · Europe/Paris'],
  ['America/New_York','美国纽约 · America/New_York'],
  ['America/Los_Angeles','美国洛杉矶 · America/Los_Angeles'],
  ['Asia/Tokyo','日本东京 · Asia/Tokyo (UTC+9)'],
  ['Asia/Singapore','新加坡 · Asia/Singapore (UTC+8)'],
  ['UTC','协调世界时 · UTC'],
];
function timezonePreview(tz){
  try{return new Intl.DateTimeFormat('zh-CN',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());}
  catch{return '';}
}
// V8.1.41: 批量粘贴解析（支持换行、中英文逗号、分号、制表符、空格，自动去除序号与引号并去重）
function parseBatchApiKeys(raw){
  const out=[];
  for(const rawLine of String(raw||'').split(/\r?\n/)){
    const stripped=rawLine.replace(/^\s*(?:\d{1,3}[.)、:：]\s*|[-*•]\s*)/,'').trim();
    if(!stripped)continue;
    for(const part of stripped.split(/[,，;；\t\s]+/)){
      const token=part.replace(/^["'`]+|["'`]+$/g,'').trim();
      if(token)out.push(token);
    }
  }
  return [...new Set(out)];
}
function aiKeyStatusMeta(status){
  switch(status){
    case 'ok': return {tone:'green',label:'可用'};
    case 'disabled': return {tone:'orange',label:'未启用 API'};
    case 'invalid': return {tone:'red',label:'无效'};
    case 'blocked': return {tone:'orange',label:'节点受限 (403)'};
    case 'quota': return {tone:'orange',label:'配额/限流 (429)'};
    case 'error': return {tone:'orange',label:'连接异常'};
    default: return {tone:'',label:'未检测'};
  }
}
function formatKeyCheckTime(iso){
  if(!iso)return '';
  try{return new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(iso));}
  catch{return '';}
}
function AIKeyPoolCard({provider,title,description,placeholder,noteText,items,saving,onRunTest,testingKey,testingAll,onBatchSave,onRotateKey,onRemoveKeys,onClearAll,onClearHealth,onOpenUrl}){
  const [batchText,setBatchText]=useState('');
  const [maskBatch,setMaskBatch]=useState(true);
  const [rotatingLast4,setRotatingLast4]=useState('');
  const [rotateInput,setRotateInput]=useState('');
  const [autoTestOnAdd,setAutoTestOnAdd]=useState(true);
  const [replaceAll,setReplaceAll]=useState(false);
  const [submitting,setSubmitting]=useState(false);
  useEffect(()=>()=>{setBatchText('');setRotateInput('');},[]);
  const parsed=parseBatchApiKeys(batchText);
  const okCount=items.filter(k=>k.status==='ok').length;
  const dueCount=items.filter(k=>k.rotationDue).length;
  const untestedCount=items.filter(k=>!k.status||k.status==='untested').length;
  const badItems=items.filter(k=>['invalid','disabled','blocked','quota','error'].includes(k.status));
  const cleanableBad=items.filter(k=>['invalid','disabled'].includes(k.status));
  const busy=saving||submitting||testingAll;
  const handleAdd=async e=>{
    e.preventDefault();
    if(busy||!parsed.length)return;
    setSubmitting(true);
    try{
      await onBatchSave({keys:parsed,replace:replaceAll,autoTest:autoTestOnAdd});
      setBatchText('');
      setReplaceAll(false);
    }finally{setSubmitting(false);}
  };
  const handleRotateSubmit=async(oldLast4)=>{
    const cleanNew=parseBatchApiKeys(rotateInput)[0]||'';
    if(busy||!cleanNew||!onRotateKey)return;
    setSubmitting(true);
    try{
      await onRotateKey(provider,oldLast4,cleanNew);
      setRotateInput('');
      setRotatingLast4('');
    }finally{setSubmitting(false);}
  };
  return <Card
    title={title}
    description={description}
    actions={<div className="row wrap ai-key-summary-badges">
      <Badge tone={items.length?'blue':''}>共 {items.length} 个</Badge>
      {okCount>0&&<Badge tone="green">{okCount} 可用</Badge>}
      {dueCount>0&&<Badge tone="orange">{dueCount} 待轮换</Badge>}
      {badItems.length>0&&<Badge tone="red">{badItems.length} 异常</Badge>}
      {untestedCount>0&&<Badge>{untestedCount} 未检测</Badge>}
    </div>}
  >
    <div className="pad stack">
      {items.length>0?(
        <>
          <div className="row wrap ai-key-toolbar">
            <Button icon="refresh" variant="primary small" disabled={busy} onClick={()=>onRunTest(provider,'')}>
              {testingAll?'正在逐把检测…':`一键检测全部（${items.length}）`}
            </Button>
            {cleanableBad.length>0&&<Button icon="trash" variant="small ghost danger" disabled={busy} onClick={()=>onRemoveKeys(provider,cleanableBad.map(k=>k.last4),`确定一键清理 ${cleanableBad.length} 个已失效 / 未启用的 ${provider==='gemini'?'Gemini':'Groq'} Key 吗？`)}>
              一键清理失效 Key（{cleanableBad.length}）
            </Button>}
            <Button variant="small ghost" disabled={busy} onClick={()=>onClearHealth(provider)}>重置检测状态</Button>
            <span className="spacer"/>
            <Button variant="small ghost danger" disabled={busy} onClick={()=>onClearAll(provider)}>清空全部</Button>
          </div>
          <div className="table-wrap ai-key-table">
            <table>
              <thead>
                <tr>
                  <th style={{width:44}}>#</th>
                  <th style={{width:116}}>密钥尾号</th>
                  <th style={{width:140}}>当前状态</th>
                  <th>诊断详情、模型与轮换周期</th>
                  <th style={{width:186}}>操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((k,idx)=>{
                  const meta=aiKeyStatusMeta(k.status);
                  const isOneTesting=testingAll||testingKey===`${provider}:${k.last4}`;
                  const checkedStr=formatKeyCheckTime(k.updatedAt);
                  const ageLabel=Number.isFinite(Number(k.ageDays))?`已使用 ${k.ageDays} 天`:'';
                  const isRotating=rotatingLast4===k.last4;
                  return <React.Fragment key={k.last4+'_'+idx}>
                    <tr className={k.status==='ok'?'ai-key-row-ok':['invalid','disabled'].includes(k.status)?'ai-key-row-bad':''}>
                      <td className="muted">{idx+1}</td>
                      <td><code className="ai-key-last4">****…{k.last4}</code></td>
                      <td>
                        <div className="row wrap" style={{gap:4}}>
                          <Badge tone={meta.tone}>{isOneTesting?'检测中…':meta.label}</Badge>
                          {k.rotationDue&&<Badge tone="orange">建议轮换</Badge>}
                        </div>
                      </td>
                      <td>
                        <div className="ai-key-detail">
                          {k.status==='ok'?(
                            <span className="ai-key-ok-text">
                              {k.model?`模型 ${k.model}`:'验证通过'}
                              {Number.isFinite(Number(k.latencyMs))?` · ${k.latencyMs}ms`:''}
                            </span>
                          ):k.status==='untested'||!k.status?(
                            <span className="muted">尚未检测，点右侧“检测”或上方“一键检测全部”立即核验</span>
                          ):(
                            <span className="ai-key-err-text">
                              {k.reason||meta.label}
                              {k.projectId?`（项目 ${k.projectId}）`:''}
                            </span>
                          )}
                          <small className="muted">{[checkedStr?`最近检测 ${checkedStr}`:'',ageLabel,k.rotatedAt?'已轮换过':''].filter(Boolean).join(' · ')}</small>
                        </div>
                      </td>
                      <td>
                        <div className="row nowrap ai-key-actions">
                          {k.status==='disabled'&&k.enableUrl&&<Button variant="small ghost" onClick={()=>onOpenUrl(k.enableUrl)}>去启用</Button>}
                          <Button variant="small" disabled={busy||isOneTesting} onClick={()=>onRunTest(provider,k.last4)}>{isOneTesting?'检测中':'检测'}</Button>
                          {onRotateKey&&<Button variant="small ghost" disabled={busy||isOneTesting} onClick={()=>{setRotatingLast4(isRotating?'':k.last4);setRotateInput('');}}>{isRotating?'取消':'轮换'}</Button>}
                          <Button variant="small ghost danger" disabled={busy||isOneTesting} onClick={()=>onRemoveKeys(provider,[k.last4],`确定删除 ${provider==='gemini'?'Gemini':'Groq'} Key ****…${k.last4} 吗？`)}>删除</Button>
                        </div>
                      </td>
                    </tr>
                    {isRotating&&<tr>
                      <td colSpan={5}>
                        <div className="row wrap" style={{gap:8,padding:'6px 4px'}}>
                          <input type="password" autoComplete="new-password" style={{flex:'1 1 280px'}} value={rotateInput} onChange={e=>setRotateInput(e.target.value)} placeholder={`粘贴新的 ${provider==='gemini'?'Gemini':'Groq'} API Key 以替换 ****…${k.last4}（替换后请到原平台吊销旧 Key）`}/>
                          <Button variant="primary small" disabled={busy||!parseBatchApiKeys(rotateInput).length} onClick={()=>handleRotateSubmit(k.last4)}>确认轮换并检测</Button>
                          <Button variant="small ghost" disabled={busy} onClick={()=>{setRotatingLast4('');setRotateInput('');}}>取消</Button>
                        </div>
                      </td>
                    </tr>}
                  </React.Fragment>;
                })}
              </tbody>
            </table>
          </div>
        </>
      ):(
        <small className="muted">尚未保存 {provider==='gemini'?'Gemini':'Groq'} Key，请在下方直接批量粘贴添加。</small>
      )}
      <form className="stack ai-key-batch-form" onSubmit={handleAdd}>
        <Field label={`批量添加 ${provider==='gemini'?'Gemini':'Groq'} API Key（支持一次粘贴多个）`} hint="每行一个 Key，也支持逗号 / 分号 / 空格分隔，自动去重；运行时会在所有健康 Key 间自动均衡轮换，完整 Key 仅加密保存在本机，界面只显示末 4 位。">
          <textarea
            aria-label={`批量粘贴 ${provider==='gemini'?'Gemini':'Groq'} API Key`}
            rows={4}
            className={`ai-key-textarea${maskBatch?' secret-json':''}`}
            spellCheck="false"
            autoComplete="off"
            value={batchText}
            onChange={e=>setBatchText(e.target.value)}
            placeholder={placeholder}
          />
        </Field>
        <div className="row wrap ai-key-batch-bar">
          {parsed.length>0?<Badge tone="blue">已识别 {parsed.length} 个不重复 Key</Badge>:<small className="muted">支持直接从记事本或表格批量复制粘贴</small>}
          <label className="check"><input type="checkbox" checked={maskBatch} onChange={e=>setMaskBatch(e.target.checked)}/>隐藏明文</label>
          <label className="check"><input type="checkbox" checked={autoTestOnAdd} onChange={e=>setAutoTestOnAdd(e.target.checked)}/>添加后立即自动检测可用性</label>
          {items.length>0&&<label className="check"><input type="checkbox" checked={replaceAll} onChange={e=>setReplaceAll(e.target.checked)}/>覆盖替换已有 Key</label>}
          <span className="spacer"/>
          <Button type="submit" icon="plus" variant="primary small" disabled={busy||!parsed.length}>
            {submitting?'正在保存…':parsed.length?(autoTestOnAdd?`批量添加并检测（${parsed.length}）`:`批量添加（${parsed.length}）`):'批量添加'}
          </Button>
        </div>
      </form>
      {noteText&&<Note>{noteText}</Note>}
    </div>
  </Card>;
}
function formatBytesMB(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 MB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function SoftwareUpdateCard() {
  const {state, info, updateStatus, setUpdateStatus, call, perform, notify, confirm} = useMuse();
  const [busy, setBusy] = useState(false);
  const [repoInput, setRepoInput] = useState(state.settings.updateRepo || '');
  const [savingConfig, setSavingConfig] = useState(false);
  useEffect(() => { setRepoInput(state.settings.updateRepo || ''); }, [state.settings.updateRepo]);

  const st = updateStatus || {
    status: 'idle',
    currentVersion: info.version || __MUSE_VERSION__,
    defaultRepo: '',
    repo: state.settings.updateRepo || '',
  };
  const activePoll = st.status === 'downloading' || st.status === 'checking';

  useEffect(() => {
    if (!info.desktop) return;
    let alive = true;
    const sync = () => call('update:status').then(res => { if (alive && res) setUpdateStatus?.(res); }).catch(() => {});
    sync();
    if (!activePoll) return () => { alive = false; };
    const timer = setInterval(sync, 500);
    return () => { alive = false; clearInterval(timer); };
  }, [info.desktop, activePoll, call, setUpdateStatus]);

  const handleCheck = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await call('update:check', {});
      if (res) setUpdateStatus?.(res);
      if (res?.status === 'up_to_date') notify(`当前已是最新版本 V${res.currentVersion}`);
      else if (res?.status === 'available') notify(`发现新版本 V${res.latestVersion}`);
      else if (res?.status === 'downloaded') notify(`新版本 V${res.latestVersion} 已下载并通过 SHA-256 校验，可立即安装`);
      else if (res?.error) notify(res.error, 'warn');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  };

  const handleDownload = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await call('update:download', {});
      if (res) setUpdateStatus?.(res);
      notify(`开始从 GitHub Releases 下载 V${st.latestVersion}，下载后自动进行 SHA-256 完整性校验`);
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  };

  const handleCancel = async () => {
    try {
      const res = await call('update:cancel', {});
      if (res) setUpdateStatus?.(res);
      notify('已取消下载');
    } catch (e) { notify(e.message, 'error'); }
  };

  const handleInstall = async () => {
    const ok = await confirm(
      `即将退出 Nexora Studio，在后台静默覆盖升级至 V${st.latestVersion}（已通过 SHA-256 校验，不会弹出安装向导），约 5–15 秒后自动重启进入新版本。\n\n你的全部账号、专页、小组、帖文库、排帖计划与加密凭据保存在独立本机数据目录中，升级不会丢失任何数据。确定立即更新并重启吗？`,
      {title: `静默更新并重启至 V${st.latestVersion}`, confirmLabel: '立即更新并重启'}
    );
    if (!ok) return;
    setBusy(true);
    try {
      await call('update:install', {});
      notify('正在退出并后台静默更新，完成后将自动重启进入新版本…');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  };

  const handleSaveUpdateConfig = async e => {
    e.preventDefault();
    if (savingConfig) return;
    setSavingConfig(true);
    try {
      const form = new FormData(e.currentTarget);
      await perform('settings:save', {
        patch: {
          autoCheckUpdates: form.get('autoCheckUpdates') === 'on',
          updateRepo: String(repoInput || '').trim(),
        },
      }, '在线更新配置已保存');
      const res = await call('update:status').catch(() => null);
      if (res) setUpdateStatus?.(res);
    } catch (err) { notify(err.message, 'error'); }
    finally { setSavingConfig(false); }
  };

  const statusMeta = {
    idle: {tone: '', text: st.repo ? '待检查' : '未绑定发布仓库'},
    checking: {tone: 'blue', text: '正在检查 GitHub Releases…'},
    up_to_date: {tone: 'green', text: '已是最新版本'},
    available: {tone: 'blue', text: `发现新版本 V${st.latestVersion}`},
    downloading: {tone: 'blue', text: `正在下载 ${st.progressPercent || 0}%`},
    downloaded: {tone: 'green', text: `V${st.latestVersion} 已校验就绪`},
    installing: {tone: 'blue', text: '正在静默更新并自动重启…'},
    error: {tone: 'orange', text: '检查或下载未完成'},
  }[st.status] || {tone: '', text: '待检查'};

  return <Card
    title="软件在线更新（GitHub Releases）"
    description="直连公开 GitHub Release 仓库检查新版本，下载后强制校验 SHA-256 摘要，校验通过后一键覆盖升级，保留全部本机工作区数据。"
    actions={<Badge tone={statusMeta.tone}>{statusMeta.text}</Badge>}
  >
    <div className="pad stack">
      <div className="update-meta-grid">
        <div><small>当前版本</small><strong>V{st.currentVersion || info.version || __MUSE_VERSION__}</strong></div>
        <div><small>生效发布仓库</small><code className="path-box">{st.repo || '尚未配置（请在下栏填写 用户名/仓库名）'}</code></div>
        <div><small>上次检查</small><strong>{st.checkedAt ? displayDate(st.checkedAt, state.settings.timezone) : '尚未检查'}</strong></div>
      </div>

      <div className="row wrap">
        <Button icon="refresh" variant="primary" disabled={!info.desktop || busy || st.status === 'checking' || st.status === 'downloading' || st.status === 'installing'} onClick={handleCheck}>
          {st.status === 'checking' ? '正在检查更新…' : '立即检查更新'}
        </Button>
        {st.status === 'available' && (
          <Button icon="download" variant="primary" disabled={busy || !st.expectedSha256} onClick={handleDownload}>
            下载新版本 V{st.latestVersion}{st.assetSize ? `（${formatBytesMB(st.assetSize)}）` : ''}
          </Button>
        )}
        {st.status === 'downloading' && (
          <Button icon="stop" variant="danger" onClick={handleCancel}>取消下载</Button>
        )}
        {st.status === 'downloaded' && <>
          <Button icon="check" variant="primary" disabled={busy} onClick={handleInstall}>立即安装并重启（V{st.latestVersion}）</Button>
          <Button icon="folder" variant="ghost" onClick={() => call('update:open-folder').catch(e => notify(e.message, 'error'))}>打开安装包目录</Button>
        </>}
        {st.repo && (
          <Button icon="globe" variant="ghost" onClick={() => call('update:open-release').catch(e => notify(e.message, 'error'))}>在浏览器查看 Releases</Button>
        )}
      </div>

      {st.status === 'downloading' && (
        <div className="update-progress-wrap">
          <div className="row">
            <strong>正在下载 {st.assetName || `NexoraStudio-Setup-${st.latestVersion}.exe`}</strong>
            <span className="spacer"/>
            <small>{formatBytesMB(st.downloadedBytes)} / {st.totalBytes ? formatBytesMB(st.totalBytes) : '计算中'}（{st.progressPercent || 0}%）</small>
          </div>
          <progress value={st.progressPercent || 0} max={100}/>
        </div>
      )}

      {(st.status === 'available' || st.status === 'downloading' || st.status === 'downloaded') && (
        <div className="stack" style={{gap: 8}}>
          <div className="row wrap" style={{gap: 8}}>
            <strong>{st.releaseName || `V${st.latestVersion}`}</strong>
            {st.publishedAt && <small className="muted">发布于 {displayDate(st.publishedAt, state.settings.timezone)}</small>}
            {st.expectedSha256 ? (
              <Badge tone={st.status === 'downloaded' ? 'green' : 'blue'}>
                {st.status === 'downloaded' ? 'SHA-256 校验通过' : `SHA-256 摘要已核验（${st.checksumSource || 'SHA256'}）`} · {st.expectedSha256.slice(0, 12)}…
              </Badge>
            ) : (
              <Badge tone="orange">该版本缺少 SHA256SUMS.txt 摘要，已禁止自动安装</Badge>
            )}
          </div>
          {st.releaseNotes && <pre className="update-notes-box">{st.releaseNotes}</pre>}
        </div>
      )}

      {st.error && <Note tone="warning">{st.error}</Note>}

      <form className="stack" style={{borderTop: '1px solid var(--line)', paddingTop: 14}} onSubmit={handleSaveUpdateConfig}>
        <Switch
          name="autoCheckUpdates"
          defaultChecked={state.settings.autoCheckUpdates !== false}
          label="自动检查新版本并弹窗提醒"
          hint="软件启动 5 秒后及运行期间每 30 分钟静默检查一次 GitHub Releases；发现新版本会自动弹出更新提示，不会未经确认自动下载或重启。"
        />
        <Field
          label="GitHub 公开 Release 仓库（owner/repo）"
          hint={st.defaultRepo ? `留空则默认使用安装包内置发布仓库（${st.defaultRepo}）；可在此填写新的公开 Release 仓库地址覆盖。` : '请填写用于托管安装包的公开 Release 仓库，例如 yourname/nexora-studio-releases（源码可继续留在独立私有仓库中）。'}
        >
          <div className="row wrap" style={{gap: 8}}>
            <input
              name="updateRepo"
              value={repoInput}
              onChange={e => setRepoInput(e.target.value)}
              placeholder={st.defaultRepo || '例如：yourname/nexora-studio-releases'}
              style={{flex: 1, minWidth: 260}}
            />
            <Button type="submit" variant="small primary" disabled={savingConfig}>{savingConfig ? '保存中…' : '保存更新配置'}</Button>
          </div>
        </Field>
      </form>
    </div>
  </Card>;
}

function formatCacheBytes(bytes){
  const n=Math.max(0,Number(bytes)||0);
  if(n<1024)return `${n} B`;
  if(n<1024*1024)return `${(n/1024).toFixed(1)} KB`;
  if(n<1024*1024*1024)return `${(n/(1024*1024)).toFixed(2)} MB`;
  return `${(n/(1024*1024*1024)).toFixed(2)} GB`;
}

// V8.1.56: 缓存位置查看与安全孤立缓存清理卡片（仅清理已删除帖文库与已删除账号浏览器，绝不触碰软件内现存数据）。
function CacheStorageCard(){
  const {call,run,confirm,notify}=useMuse();
  const [scan,setScan]=useState(null);
  const [loading,setLoading]=useState(false);
  const [cleaningScope,setCleaningScope]=useState('');
  const [scanError,setScanError]=useState('');

  const refreshScan=useCallback(async()=>{
    setLoading(true);
    setScanError('');
    try{
      const res=await call('cache:scan',{});
      setScan(res||null);
    }catch(e){
      setScanError(e.message||'扫描缓存目录失败');
    }finally{
      setLoading(false);
    }
  },[call]);

  useEffect(()=>{refreshScan();},[refreshScan]);

  const mediaInfo=scan?.media||{};
  const profilesInfo=scan?.profiles||{};
  const totalReclaimBytes=Number(scan?.totals?.reclaimableBytes)||0;
  const mediaOrphanCount=(Number(mediaInfo.orphanFiles)||0)+(Number(mediaInfo.orphanIndexEntries)||0);
  const profileOrphanCount=Number(profilesInfo.orphanDirs)||0;
  const hasAnyReclaimable=mediaOrphanCount>0||profileOrphanCount>0;

  async function handleClean(scope){
    if(cleaningScope)return;
    const scopeTitle=scope==='media'?'仅清理已删除帖文的孤立缓存':scope==='profiles'?'仅清理已删除账号的残留浏览器目录':'一键安全清理全部孤立缓存';
    const detailLines=[];
    if(scope==='all'||scope==='media'){
      detailLines.push(`• 帖文与素材缓存：将清理 ${mediaInfo.orphanFiles||0} 个已删除帖文的残留文件（${formatCacheBytes(mediaInfo.orphanBytes)}）${mediaInfo.orphanIndexEntries?`及 ${mediaInfo.orphanIndexEntries} 条无效索引`:''}；软件内现存 ${mediaInfo.activeFiles||0} 个素材文件（${formatCacheBytes(mediaInfo.activeBytes)}）受保护不会被清理。`);
    }
    if(scope==='all'||scope==='profiles'){
      detailLines.push(`• 账号浏览器缓存：将清理 ${profilesInfo.orphanDirs||0} 个已删除账号的残留浏览器目录（${formatCacheBytes(profilesInfo.orphanBytes)}）；软件内现存 ${profilesInfo.activeDirs||0} 个账号浏览器目录（${formatCacheBytes(profilesInfo.activeBytes)}）受保护不会被清理。`);
    }
    const ok=await confirm(
      `${detailLines.join('\n')}\n\n确认执行安全清理吗？`,
      {title:scopeTitle,confirmLabel:'确认安全清理',danger:true}
    );
    if(!ok)return;
    setCleaningScope(scope);
    try{
      const res=await call('cache:clean',{scope});
      if(res?.after)setScan(res.after);
      else await refreshScan();
      const parts=[];
      if(res?.mediaRemovedFiles)parts.push(`清理 ${res.mediaRemovedFiles} 个孤立素材文件`);
      if(res?.mediaRemovedIndexRows)parts.push(`移除 ${res.mediaRemovedIndexRows} 条无效素材索引`);
      if(res?.profilesRemovedDirs)parts.push(`清理 ${res.profilesRemovedDirs} 个已删除账号浏览器目录`);
      const freed=formatCacheBytes(res?.totalFreedBytes||0);
      const skipNote=res?.skipped?.length?`（另有 ${res.skipped.length} 项被系统占用暂时跳过）`:'';
      notify(parts.length?`清理完成：${parts.join('、')}，共释放 ${freed}${skipNote}`:`当前没有可清理的孤立缓存${skipNote}`);
    }catch(e){
      notify(e.message||'清理缓存失败','error');
    }finally{
      setCleaningScope('');
    }
  }

  return <Card
    title="缓存位置查看与安全一键清理"
    description="直接打开本机帖文缓存和账号浏览器缓存路径；一键清理仅删除「已删除帖文库」与「已删除账号」留下的残留文件，软件内还在使用的帖文和账号绝对受保护不误伤。"
    actions={<div className="row wrap" style={{gap:8}}>
      <Button icon="refresh" variant="small ghost" disabled={loading||!!cleaningScope} onClick={refreshScan}>{loading?'扫描中…':'刷新扫描'}</Button>
      <Button icon="trash" variant="primary small" disabled={loading||!!cleaningScope||!hasAnyReclaimable} onClick={()=>handleClean('all')}>
        {cleaningScope==='all'?'正在安全清理…':hasAnyReclaimable?`一键清理孤立缓存（释放 ${formatCacheBytes(totalReclaimBytes)}）`:'暂无可清理残留'}
      </Button>
    </div>}
  >
    <div className="pad stack">
      {scanError&&<Note tone="warning">{scanError}</Note>}
      <div className="cache-grid">
        <div className="cache-box">
          <div className="row wrap" style={{gap:6}}>
            <Icon name="image" size={18}/>
            <strong>帖文与素材缓存路径</strong>
            <span className="spacer"/>
            <Badge tone={mediaOrphanCount>0?'orange':'green'}>{mediaOrphanCount>0?`可清理 ${formatCacheBytes(mediaInfo.orphanBytes)}`:'无孤立残留'}</Badge>
          </div>
          <code className="path-box">{mediaInfo.path||'通过桌面程序打开后显示实际目录'}</code>
          <div className="cache-stats-row">
            <span><strong>软件内保留（不清理）</strong>：{mediaInfo.activeFiles??'—'} 个文件 · {formatCacheBytes(mediaInfo.activeBytes)}</span>
            <span><strong>已删除帖文残留</strong>：{mediaInfo.orphanFiles??'—'} 个文件 · {formatCacheBytes(mediaInfo.orphanBytes)}{mediaInfo.orphanIndexEntries?`（含 ${mediaInfo.orphanIndexEntries} 条残留索引）`:''}</span>
          </div>
          <div className="row wrap" style={{gap:8}}>
            <Button icon="folder" variant="small" onClick={()=>run('cache:open',{kind:'media'},'已在文件管理器中打开帖文缓存目录')}>打开帖文缓存路径</Button>
            <Button icon="trash" variant="small ghost danger" disabled={loading||!!cleaningScope||mediaOrphanCount===0} onClick={()=>handleClean('media')}>
              {cleaningScope==='media'?'清理中…':'仅清理已删除帖文缓存'}
            </Button>
          </div>
        </div>

        <div className="cache-box">
          <div className="row wrap" style={{gap:6}}>
            <Icon name="globe" size={18}/>
            <strong>账号浏览器缓存路径</strong>
            <span className="spacer"/>
            <Badge tone={profileOrphanCount>0?'orange':'green'}>{profileOrphanCount>0?`可清理 ${profileOrphanCount} 个 · ${formatCacheBytes(profilesInfo.orphanBytes)}`:'无孤立残留'}</Badge>
          </div>
          <code className="path-box">{profilesInfo.path||'通过桌面程序打开后显示实际目录'}</code>
          <div className="cache-stats-row">
            <span><strong>现存账号保留（不清理）</strong>：{profilesInfo.activeDirs??'—'} 个浏览器目录（对应 {profilesInfo.activeAccounts??'—'} 个账号）· {formatCacheBytes(profilesInfo.activeBytes)}</span>
            <span><strong>已删除账号残留</strong>：{profilesInfo.orphanDirs??'—'} 个残留目录 · {formatCacheBytes(profilesInfo.orphanBytes)}</span>
          </div>
          <div className="row wrap" style={{gap:8}}>
            <Button icon="folder" variant="small" onClick={()=>run('cache:open',{kind:'profiles'},'已在文件管理器中打开账号浏览器缓存目录')}>打开浏览器缓存路径</Button>
            <Button icon="trash" variant="small ghost danger" disabled={loading||!!cleaningScope||profileOrphanCount===0} onClick={()=>handleClean('profiles')}>
              {cleaningScope==='profiles'?'清理中…':'仅清理已删除账号浏览器'}
            </Button>
          </div>
        </div>
      </div>
      <Note>安全保护机制：清理前会实时比对当前工作区的全部帖文、排帖任务、发布记录、养号素材、头像与背景图库，以及账号管理中所有现存账号；仍在软件内的素材和现存账号浏览器目录绝不会被清理。</Note>
    </div>
  </Card>;
}

export function ConfigView({openModal, tabRequest}) {
  const {state,info,secretStatus,perform,run,notify,confirm}=useMuse();
  const [saving,setSaving]=useState(false);
  const [timezone,setTimezone]=useState(state.settings.timezone||'Europe/Athens');
  const [tzNote,setTzNote]=useState('');
  useEffect(()=>{if(state.settings.timezone)setTimezone(state.settings.timezone);},[state.settings.timezone]);
  const saveTimezoneNow=async next=>{
    const clean=String(next||'').trim();
    if(!clean){setTzNote('请输入有效的时区名称，例如 Asia/Shanghai 或 Europe/Belgrade。');return;}
    try{new Intl.DateTimeFormat('zh-CN',{timeZone:clean}).format();}
    catch{setTzNote('无效时区名称，请使用标准 IANA 时区（如 Asia/Shanghai、Europe/Belgrade、America/New_York）。');return;}
    setTzNote('');
    if(clean===state.settings.timezone)return;
    try{await perform('settings:save',{patch:{timezone:clean}});notify(`工作区时区已切换为 ${clean}`);}
    catch(e){setTzNote(e.message);notify(e.message,'error');}
  };
  const [activeTab,setActiveTab]=useState(()=>{
    if(tabRequest?.tab&&SETTINGS_TABS.some(t=>t.id===tabRequest.tab))return tabRequest.tab;
    try{const saved=sessionStorage.getItem('muse.settingsTab');if(SETTINGS_TABS.some(t=>t.id===saved))return saved;}catch{}
    return 'publish';
  });
  useEffect(()=>{
    if(tabRequest?.tab&&SETTINGS_TABS.some(t=>t.id===tabRequest.tab)){
      setActiveTab(tabRequest.tab);
      try{sessionStorage.setItem('muse.settingsTab',tabRequest.tab);}catch{}
    }
  },[tabRequest?.nonce,tabRequest?.tab]);
  const selectTab=id=>{setActiveTab(id);try{sessionStorage.setItem('muse.settingsTab',id);}catch{}};
  const [testingKey,setTestingKey]=useState('');
  const [testingProvider,setTestingProvider]=useState('');
  const [tabVersion,setVersion]=useState(0);
  const [interval,setInterval]=useState(defaultIntervalValue(state.settings));
  const [intervalNote,setIntervalNote]=useState('');
  const [loadWait,setLoadWait]=useState(durationToDisplay(state.settings.preflightPageLoadWaitMs,PUBLISH_SETTINGS_DEFAULTS.preflightPageLoadWaitMs));
  const [contentWait,setContentWait]=useState(durationToDisplay(state.settings.preflightContentWaitMs,PUBLISH_SETTINGS_DEFAULTS.preflightContentWaitMs));
  const [manualPreview,setManualPreview]=useState(durationToDisplay(state.settings.preflightManualPreviewMs,PUBLISH_SETTINGS_DEFAULTS.preflightManualPreviewMs));
  const [postCheck,setPostCheck]=useState(durationToDisplay(state.settings.postPublishCheckWaitMs,PUBLISH_SETTINGS_DEFAULTS.postPublishCheckWaitMs));
  const [postView,setPostView]=useState(durationToDisplay(state.settings.postPublishManualViewMs,PUBLISH_SETTINGS_DEFAULTS.postPublishManualViewMs));
  const [checkCount,setCheckCount]=useState(Number(state.settings.preflightContentCheckCount)||PUBLISH_SETTINGS_DEFAULTS.preflightContentCheckCount);
  // V8.1.11 C1 路: 默认排帖延迟时间 (默认 3 分钟) 与首页/专页/小组
  // 三路检查时间上限 (默认各 5 秒), 全部秒/分钟两档输入。
  const [scheduleDelay,setScheduleDelay]=useState(durationToDisplay(state.settings.defaultScheduleDelayMs,V8111_DEFAULTS.defaultScheduleDelayMs));
  const [homeCheck,setHomeCheck]=useState(durationToDisplay(state.settings.preflightHomeCheckWaitMs,V8111_DEFAULTS.preflightHomeCheckWaitMs));
  const [pageCheck,setPageCheck]=useState(durationToDisplay(state.settings.preflightPageCheckWaitMs,V8111_DEFAULTS.preflightPageCheckWaitMs));
  const [groupCheck,setGroupCheck]=useState(durationToDisplay(state.settings.preflightGroupCheckWaitMs,V8111_DEFAULTS.preflightGroupCheckWaitMs));
  const [postDisplayCheck,setPostDisplayCheck]=useState(durationToDisplay(state.settings.postPublishDisplayCheckWaitMs,V8111_DEFAULTS.postPublishDisplayCheckWaitMs));
  const [warmUpDuration,setWarmUpDuration]=useState(durationToDisplay(state.settings.warmUpDurationMs,V8111_DEFAULTS.warmUpDurationMs));
  const [autoCloseDiag,setAutoCloseDiag]=useState(state.settings.autoCloseBrowserAfterDiagnostics!==false);
  const [failedRetryEnabled,setFailedRetryEnabled]=useState(state.settings.failedJobRetryEnabled!==false);
  const [failedRetryDelay,setFailedRetryDelay]=useState(Number.isFinite(Number(state.settings.failedJobRetryDelayMinutes))?Number(state.settings.failedJobRetryDelayMinutes):5);
  const [failedMaxRetries,setFailedMaxRetries]=useState(Number.isFinite(Number(state.settings.failedJobMaxRetries))?Number(state.settings.failedJobMaxRetries):3);
  const [humanLikeSession,setHumanLikeSession]=useState(state.settings.humanLikeSession!==false);
  const [autoSaveHint,setAutoSaveHint]=useState('');
  const autoSaveTimer=useRef(null);
  // V8.1.8 改后自动保存：输入防抖 500ms，失焦立即保存，不再只靠提交
  // 按钮。保存走 settings:save -> store.settings 持久化（重启保留）；
  // 浏览器端每次任务都实时读 state().settings.preflight*（browser.cjs
  // 第 1457 / 1509 / 1682 行），调度器间隔与总开关同理实时读，所以
  // 改后立即生效，不重启；无需新增 IPC 通知（见 notes）。
  // 非法输入（空、非数字、负数）不保存：currentPublishPatch 返回 null，
  // 失焦时恢复已保存值，绝不静默写 0。
  const currentPublishPatch=(overrides={})=>{
    const ms={preflightPageLoadWaitMs:durationToMs(loadWait),preflightContentWaitMs:durationToMs(contentWait),preflightManualPreviewMs:durationToMs(manualPreview),postPublishCheckWaitMs:durationToMs(postCheck),postPublishManualViewMs:durationToMs(postView),defaultScheduleDelayMs:durationToMs(scheduleDelay),preflightHomeCheckWaitMs:durationToMs(homeCheck),preflightPageCheckWaitMs:durationToMs(pageCheck),preflightGroupCheckWaitMs:durationToMs(groupCheck),postPublishDisplayCheckWaitMs:durationToMs(postDisplayCheck)};
    if(Object.values(ms).some(v=>v==null))return null;
    const eff={...ms,...overrides};
    return {...buildPublishSettingsPatch({...eff,preflightContentCheckCount:Number(checkCount),defaultPageIntervalMinutes:interval,autoCloseBrowserAfterPost:state.settings.autoCloseBrowserAfterPost!==false,...overrides}),defaultScheduleDelayMs:eff.defaultScheduleDelayMs,preflightHomeCheckWaitMs:eff.preflightHomeCheckWaitMs,preflightPageCheckWaitMs:eff.preflightPageCheckWaitMs,preflightGroupCheckWaitMs:eff.preflightGroupCheckWaitMs,autoCloseBrowserAfterDiagnostics:overrides.autoCloseBrowserAfterDiagnostics!==undefined?overrides.autoCloseBrowserAfterDiagnostics:autoCloseDiag};
  };
  const autoSave=useCallback((patch,{immediate=false}={})=>{
    if(!patch){setAutoSaveHint('有无效的时间输入，未保存；请修正后再试。');return;}
    clearTimeout(autoSaveTimer.current);
    const runSave=async()=>{setAutoSaveHint('正在自动保存…');try{await perform('settings:save',{patch});setAutoSaveHint('已自动保存 '+new Date().toLocaleTimeString());}catch(e){setAutoSaveHint('自动保存失败：'+e.message);notify(e.message,'error');}};
    if(immediate){runSave();return;}
    setAutoSaveHint('输入后将自动保存…');
    autoSaveTimer.current=setTimeout(runSave,500);
  },[perform,notify]);
  useEffect(()=>()=>clearTimeout(autoSaveTimer.current),[]);
  const commitDuration=(key,display,setter)=>{
    const ms=durationToMs(display);
    if(ms==null){setter(durationToDisplay(state.settings[key],V8111_DEFAULTS[key]??PUBLISH_SETTINGS_DEFAULTS[key]));setAutoSaveHint('输入无效，已恢复为已保存值。');return;}
    autoSave(currentPublishPatch({[key]:ms}),{immediate:true});
  };
  const commitCount=value=>{
    const n=Math.trunc(Number(value));
    if(!Number.isFinite(n)||n<1||n>20){setCheckCount(Number(state.settings.preflightContentCheckCount)||PUBLISH_SETTINGS_DEFAULTS.preflightContentCheckCount);setAutoSaveHint('检查数量须为 1–20 条，已恢复为已保存值。');return;}
    setCheckCount(n);
    autoSave(currentPublishPatch({preflightContentCheckCount:n}),{immediate:true});
  };
  const toggleAutoClose=e=>{autoSave(currentPublishPatch({autoCloseBrowserAfterPost:e.target.checked}),{immediate:true});};
  // V8.1.11 C1 路: 保存诊断信息后自动关闭浏览器 (默认开)。
  const toggleAutoCloseDiag=e=>{setAutoCloseDiag(e.target.checked);autoSave(currentPublishPatch({autoCloseBrowserAfterDiagnostics:e.target.checked}),{immediate:true});};
  const keys=secretStatus.keys||{};
  const wrap=async(e,action)=>{
    e.preventDefault();if(saving)return;
    setSaving(true);const form=e.currentTarget;
    try{await action(new FormData(form),form);notify('配置已保存到本机');}
    catch(err){notify(err.message,'error');}
    finally{setSaving(false);}
  };
  const saveSecrets=(e,names)=>wrap(e,async(form,element)=>{
    const patch={clear:names.filter(name=>form.get(`clear_${name}`))};
    for(const name of names)if(form.get(name)?.trim())patch[name]=form.get(name).trim();
    await perform('keys:save',patch);element.reset();
  });
  const geminiItems=keys.geminiDetails||(keys.geminiKeys||[]).map(k=>({...k,status:k.updatedAt?k.status:'untested',verified:k.status==='ok'&&Boolean(k.updatedAt),reason:''}));
  const groqItems=keys.groqKeys||[];
  const runKeyTest=async(provider,last4='',last4s=[])=>{
    const single=Boolean(last4);
    if(single)setTestingKey(`${provider}:${last4}`);
    else setTestingProvider(provider);
    try{
      const res=await perform('keys:test',{provider,last4,last4s});
      const sum=res?.summary||{total:0,ok:0,failed:0};
      const pName=provider==='gemini'?'Gemini':provider==='groq'?'Groq':'全部 AI';
      if(!sum.total){notify(`当前没有可检测的 ${pName} 密钥`,'warn');return res;}
      if(single&&res?.results?.[0]){
        const r=res.results[0];
        notify(r.ok?`${pName} ****…${r.last4} 可用（${r.model||'已验证'}${r.latencyMs?` · ${r.latencyMs}ms`:''}）`:`${pName} ****…${r.last4} 不可用：${r.reason||'检测失败'}`,r.ok?'success':'warn');
      }else{
        notify(`${pName} 密钥检测完成：${sum.ok} 个可用，${sum.failed} 个不可用`,sum.failed>0?'warn':'success');
      }
      return res;
    }catch(err){
      notify('密钥检测失败：'+err.message,'error');
      return null;
    }finally{
      if(single)setTestingKey('');
      else setTestingProvider('');
    }
  };
  const handleBatchSaveKeys=async(provider,{keys:incoming,replace,autoTest})=>{
    const patch=provider==='gemini'
      ?{...(replace?{clear:['gemini']}:{}),gemini:incoming}
      :(replace?{clear:['groq'],groq:incoming}:{addGroq:incoming});
    await perform('keys:save',patch);
    notify(`已保存 ${incoming.length} 个 ${provider==='gemini'?'Gemini':'Groq'} 密钥（自动去重）`);
    if(autoTest){
      const newLast4s=[...new Set(incoming.map(k=>String(k).slice(-4)).filter(Boolean))];
      await runKeyTest(provider,'',replace?[]:newLast4s);
    }
  };
  const handleRotateKey=async(provider,oldLast4,newKey)=>{
    const patch=provider==='gemini'
      ?{rotateGemini:{oldLast4,newKey}}
      :{rotateGroq:{oldLast4,newKey}};
    await perform('keys:save',patch);
    const newL4=String(newKey).slice(-4);
    notify(`已将 ${provider==='gemini'?'Gemini':'Groq'} 密钥 ****…${oldLast4} 轮换为 ****…${newL4}（请尽快前往原平台吊销旧密钥）`);
    await runKeyTest(provider,newL4);
  };
  const handleReencryptVault=async()=>{
    setSaving(true);
    try{
      await perform('keys:save',{reencrypt:true});
      notify('本机凭据库已使用系统安全存储重新加密');
    }catch(err){notify('重新加密失败：'+err.message,'error');}
    finally{setSaving(false);}
  };
  const handleRemoveKeys=async(provider,last4List,confirmMsg)=>{
    if(!last4List.length)return;
    const ok=await confirm(confirmMsg,{title:`删除 ${provider==='gemini'?'Gemini':'Groq'} 密钥`,confirmLabel:'删除',danger:true});
    if(!ok)return;
    try{
      await perform('keys:save',provider==='gemini'?{removeGemini:last4List}:{removeGroq:last4List});
      notify(`已删除 ${last4List.length} 个 ${provider==='gemini'?'Gemini':'Groq'} 密钥`);
    }catch(err){notify(err.message,'error');}
  };
  const handleClearAllKeys=async provider=>{
    const label=provider==='gemini'?'Gemini':'Groq';
    const ok=await confirm(`确定清空全部已保存的 ${label} 密钥吗？此操作不可撤销。`,{title:`清空全部 ${label} 密钥`,confirmLabel:'清空全部',danger:true});
    if(!ok)return;
    try{
      await perform('keys:save',{clear:[provider]});
      notify(`已清空全部 ${label} 密钥`);
    }catch(err){notify(err.message,'error');}
  };
  const handleClearKeyHealth=async provider=>{
    try{
      await perform('keys:save',{clearHealth:[provider]});
      notify(`已重置 ${provider==='gemini'?'Gemini':'Groq'} 检测状态，点击“一键检测全部”可立即重新验证`);
    }catch(err){notify(err.message,'error');}
  };
  // 默认专页发布间隔：改后立即保存。两键都写：publishIntervalMinutes
  // 是旧键（createJobs 未传间隔时就用它），defaultPageIntervalMinutes
  // 是 V8.1.6 新键（调度器 resolveDefaultPageInterval 优先用它）；
  // 新键若保存失败只记一条提示，不影响已保存的通用默认间隔。
  const saveIntervalNow=async value=>{
    const raw=Number(value);
    const n=Number.isFinite(raw)&&String(value).trim()!==''?Math.min(1440,Math.max(0,Math.trunc(raw))):15;
    setInterval(n);
    try{await perform('settings:save',{patch:{publishIntervalMinutes:n,defaultPageIntervalMinutes:n}});setIntervalNote('');}
    catch(e){notify(e.message,'error');}
  };
  const groupTitle=(num,title)=><><span className="settings-group-num">{num}</span>{title}</>;
  return <><SectionHead eyebrow="WORKSPACE PREFERENCES" title="配置中心" description="导入规则、发布偏好和本机备份，都在这里管理。" actions={<Button icon="download" onClick={()=>openModal({type:'backup',mode:'export'})}>一键导出工作区</Button>}/>
    <div className="settings-tab-bar" role="tablist" aria-label="配置中心分组">
      {SETTINGS_TABS.map(tab=><button key={tab.id} type="button" role="tab" aria-selected={activeTab===tab.id} className={`settings-tab-btn ${activeTab===tab.id?'active':''}`} onClick={()=>selectTab(tab.id)}><span className="settings-group-num">{tab.num}</span><span>{tab.label}</span></button>)}
    </div>
    <div className="settings-groups">
      {activeTab==='publish'&&<Card title={groupTitle(1,'发布任务设置')} description="新建排帖的默认间隔、发布前检查与发布后处理。时间改后自动保存、立即生效；排帖时间统一转换为所选时区，保存为完整的 UTC 时间。">
        <form className="pad stack" key={tabVersion} onSubmit={e=>wrap(e,async form=>{
          const timezone=String(form.get('timezone')).trim();new Intl.DateTimeFormat('zh-CN',{timeZone:timezone}).format();
          await perform('settings:save',{patch:{timezone,aiLabel:form.get('aiLabel')==='on',defaultFbAiLabel:form.get('defaultFbAiLabel')==='on',defaultWhatsappButton:form.get('defaultWhatsappButton')==='on',previewBeforePublish:form.get('previewBeforePublish')==='on',...buildPublishSettingsPatch({preflightPageLoadWaitMs:durationToMs(loadWait)??PUBLISH_SETTINGS_DEFAULTS.preflightPageLoadWaitMs,preflightContentWaitMs:durationToMs(contentWait)??PUBLISH_SETTINGS_DEFAULTS.preflightContentWaitMs,preflightContentCheckCount:Number(form.get('preflightContentCheckCount')),preflightManualPreviewMs:durationToMs(manualPreview)??PUBLISH_SETTINGS_DEFAULTS.preflightManualPreviewMs,postPublishCheckWaitMs:durationToMs(postCheck)??PUBLISH_SETTINGS_DEFAULTS.postPublishCheckWaitMs,postPublishManualViewMs:durationToMs(postView)??PUBLISH_SETTINGS_DEFAULTS.postPublishManualViewMs,defaultPageIntervalMinutes:Number(form.get('publishIntervalMinutes')),autoCloseBrowserAfterPost:form.get('autoCloseBrowserAfterPost')==='on'}),defaultScheduleDelayMs:durationToMs(scheduleDelay)??V8111_DEFAULTS.defaultScheduleDelayMs,preflightHomeCheckWaitMs:durationToMs(homeCheck)??V8111_DEFAULTS.preflightHomeCheckWaitMs,preflightPageCheckWaitMs:durationToMs(pageCheck)??V8111_DEFAULTS.preflightPageCheckWaitMs,preflightGroupCheckWaitMs:durationToMs(groupCheck)??V8111_DEFAULTS.preflightGroupCheckWaitMs,postPublishDisplayCheckWaitMs:durationToMs(postDisplayCheck)??V8111_DEFAULTS.postPublishDisplayCheckWaitMs,autoCloseBrowserAfterDiagnostics:form.get('autoCloseBrowserAfterDiagnostics')==='on',schedulerEnabled:form.get('schedulerEnabled')==='on',overdueMaxMinutes:Math.min(1440,Math.max(0,Math.trunc(Number(form.get('overdueMaxMinutes'))||0))),overduePolicy:String(form.get('overduePolicy')||'confirm'),failedJobRetryEnabled:form.get('failedJobRetryEnabled')==='on',failedJobRetryDelayMinutes:Math.min(1440,Math.max(0,Math.trunc(Number(form.get('failedJobRetryDelayMinutes')??failedRetryDelay)||0))),failedJobMaxRetries:Math.min(20,Math.max(1,Math.trunc(Number(form.get('failedJobMaxRetries')??failedMaxRetries)||3))),humanLikeSession:form.get('humanLikeSession')==='on'}});
        })}>
          <div className="form-grid"><Field className="span2" label="工作区时区（可下拉选择，也可右侧手动输入任意 IANA 时区）" hint={timezonePreview(timezone)?`当前该时区时间：${timezonePreview(timezone)} · 选择或失焦后自动生效`:'例如 Asia/Shanghai、Europe/Belgrade、Europe/Athens、America/New_York。'}><div className="timezone-control"><select aria-label="常用时区选择" value={TIMEZONE_PRESETS.some(([v])=>v===timezone)?timezone:'__custom__'} onChange={e=>{const v=e.target.value;if(v!=='__custom__'){setTimezone(v);saveTimezoneNow(v);}}}>{TIMEZONE_PRESETS.map(([v,label])=><option value={v} key={v}>{label}</option>)}<option value="__custom__">自定义时区（右侧手动输入）</option></select><input name="timezone" aria-label="手动输入时区" list="muse-timezones" value={timezone} onChange={e=>{setTimezone(e.target.value);setTzNote('');}} onBlur={e=>saveTimezoneNow(e.target.value)} placeholder="例如 Asia/Shanghai 或 Europe/Belgrade" required/></div><datalist id="muse-timezones">{TIMEZONE_PRESETS.map(([v])=><option value={v} key={v}/>)}</datalist>{tzNote&&<small className="inline-error">{tzNote}</small>}</Field><Field label="同一专页默认发布间隔（分钟）" hint="新建排帖时默认用这个间隔；也可以在排帖时临时改（0–1440 分钟）。改后立即保存，用于后续任务。"><input type="number" name="publishIntervalMinutes" min="0" max="1440" step="1" value={interval} onChange={e=>{const raw=e.target.value;setInterval(raw);const n=Math.trunc(Number(raw));if(String(raw).trim()!==''&&Number.isFinite(n)&&n>=0&&n<=1440)autoSave({publishIntervalMinutes:n,defaultPageIntervalMinutes:n});}} onBlur={e=>saveIntervalNow(e.target.value)} required/>{intervalNote&&<small className="muted">{intervalNote}</small>}</Field><DurationField label="默认排帖延迟时间" hint="新建排帖时第一条任务在多久后开始；只决定第一条任务的开始时间，与同专页发布间隔互不干扰。默认 3 分钟；0 表示立即执行。" display={scheduleDelay} onDisplayChange={v=>{setScheduleDelay(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({defaultScheduleDelayMs:ms}));}} onCommit={v=>commitDuration('defaultScheduleDelayMs',v,setScheduleDelay)} maxMs={V8111_MAX.defaultScheduleDelayMs}/><DurationField label="发布前检查 · 页面加载超时时间" hint="打开目标专页/小组后，等页面加载完成的最长时间；超时则停止发帖，不提交。默认 15 秒。" display={loadWait} onDisplayChange={v=>{setLoadWait(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightPageLoadWaitMs:ms}));}} onCommit={v=>commitDuration('preflightPageLoadWaitMs',v,setLoadWait)} maxMs={MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS}/><DurationField label="发布前检查 · 内容检查时间上限" hint="等目标页面信息流加载出来、再检查近期帖文与重复内容的时间；0 表示不等。默认 5 秒。" display={contentWait} onDisplayChange={v=>{setContentWait(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightContentWaitMs:ms}));}} onCommit={v=>commitDuration('preflightContentWaitMs',v,setContentWait)} maxMs={MAX_PREFLIGHT_CONTENT_WAIT_MS}/><Field label="发布前检查 · 内容检查数量" hint="检查目标页面已加载的近期帖文数量；不够时滚动加载更多，直到达到这个数量或触到时间上限。默认 3 条，范围 1–20 条。"><input type="number" name="preflightContentCheckCount" aria-label="内容检查数量" min="1" max="20" step="1" value={checkCount} onChange={e=>{setCheckCount(e.target.value);const n=Math.trunc(Number(e.target.value));if(Number.isFinite(n)&&n>=1&&n<=20)autoSave(currentPublishPatch({preflightContentCheckCount:n}));}} onBlur={e=>commitCount(e.target.value)}/></Field><DurationField label="发布前检查 · 首页检查时间上限" hint="打开 Facebook 首页/信息流后等内容加载、做检查的最长时间；0 表示不等。默认 5 秒。" display={homeCheck} onDisplayChange={v=>{setHomeCheck(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightHomeCheckWaitMs:ms}));}} onCommit={v=>commitDuration('preflightHomeCheckWaitMs',v,setHomeCheck)} maxMs={V8111_MAX.preflightHomeCheckWaitMs}/><DurationField label="发布前检查 · 专页检查时间上限" hint="打开专页主页后等内容加载、做检查的最长时间；0 表示不等。默认 5 秒。" display={pageCheck} onDisplayChange={v=>{setPageCheck(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightPageCheckWaitMs:ms}));}} onCommit={v=>commitDuration('preflightPageCheckWaitMs',v,setPageCheck)} maxMs={V8111_MAX.preflightPageCheckWaitMs}/><DurationField label="发布前检查 · 小组检查时间上限" hint="打开目标小组后等内容加载、做检查的最长时间；0 表示不等。默认 5 秒。" display={groupCheck} onDisplayChange={v=>{setGroupCheck(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightGroupCheckWaitMs:ms}));}} onCommit={v=>commitDuration('preflightGroupCheckWaitMs',v,setGroupCheck)} maxMs={V8111_MAX.preflightGroupCheckWaitMs}/><DurationField label="发布前人工预览时间" hint="发布前按顺序打开 Facebook 首页、目标小组页和专页主页，停在浏览器里等你人工查看的时间；0 表示不预览。预览期间只打开页面，不做点赞、评论等任何互动；可点“完成预览”提前结束。默认 0。" display={manualPreview} onDisplayChange={v=>{setManualPreview(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({preflightManualPreviewMs:ms}));}} onCommit={v=>commitDuration('preflightManualPreviewMs',v,setManualPreview)} maxMs={MAX_MANUAL_WAIT_MS}/><DurationField label="发布后结果检查时间上限" hint="提交后等真实帖文链接出现、做结果核对的最长时间；超时则进待核查，不重发。默认 45 秒。" display={postCheck} onDisplayChange={v=>{setPostCheck(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({postPublishCheckWaitMs:ms}));}} onCommit={v=>commitDuration('postPublishCheckWaitMs',v,setPostCheck)} maxMs={MAX_POST_PUBLISH_CHECK_WAIT_MS}/><DurationField label="发布后展示检查时间上限" hint="提交后等已发布的帖文在信息流/详情页里展示出来、做展示核对的最长时间；超时则进待核查，不重发。默认 15 秒。" display={postDisplayCheck} onDisplayChange={v=>{setPostDisplayCheck(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({postPublishDisplayCheckWaitMs:ms}));}} onCommit={v=>commitDuration('postPublishDisplayCheckWaitMs',v,setPostDisplayCheck)} maxMs={V8111_MAX.postPublishDisplayCheckWaitMs}/><DurationField label="发布后人工查看时间" hint="发布成功后按顺序打开目标小组、专页主页与 Facebook 首页，保留浏览器等你人工查看刚发帖文的时间；0 表示不查看。可提前结束，时间到自动继续收尾。默认 0。" display={postView} onDisplayChange={v=>{setPostView(v);const ms=durationToMs(v);if(ms!=null)autoSave(currentPublishPatch({postPublishManualViewMs:ms}));}} onCommit={v=>commitDuration('postPublishManualViewMs',v,setPostView)} maxMs={MAX_MANUAL_WAIT_MS}/></div>
          <Switch name="schedulerEnabled" defaultChecked={state.settings.schedulerEnabled!==false} label="后台定时发布（总开关）" hint="关闭后，已启用的定时任务也不会自动执行；重新开启后，未过期的任务继续按计划执行，逾期任务按逾期策略处理。改后立即生效，不用重启。"/>
          <Switch name="previewBeforePublish" defaultChecked={state.settings.previewBeforePublish!==false} label="发布前检查目标页面、已加载近期帖文、重复内容、文案和专页身份"/>
          {autoSaveHint&&<small className="muted auto-save-hint">{autoSaveHint}</small>}
          <Switch name="autoCloseBrowserAfterPost" defaultChecked={state.settings.autoCloseBrowserAfterPost!==false} label="任务完成后自动关闭浏览器" hint="只在发布成功、真实链接已保存后关闭；失败、待核查或需要人工验证时保留窗口。改后立即保存。" onChange={toggleAutoClose}/>
          <Switch name="humanLikeSession" defaultChecked={humanLikeSession} label="真人化随机节奏与浏览器保活（挨近排帖不反复关浏览器，单号随机发 2–5 帖后自然轮换）" hint="同专页很快还有下一条排帖时保持当前账号浏览器开启续发（避免发一条关一次的机械行为）；单账号随机连发约 3–4 帖（区间 2–5 帖，偶发提前收手）后自动关闭并轮换同专页其他正常账号；同时随机微调点击落点、滚动与停留节奏。" onChange={e=>{const checked=e.target.checked;setHumanLikeSession(checked);autoSave({humanLikeSession:checked},{immediate:true});}}/>
          <Switch name="autoCloseBrowserAfterDiagnostics" defaultChecked={state.settings.autoCloseBrowserAfterDiagnostics!==false} label="保存诊断信息后自动关闭浏览器" hint="任务结束、诊断信息保存后自动关闭浏览器；失败、待核查或需要人工验证时保留窗口。默认开启，浏览器关闭逻辑读这个设置。改后立即保存。" onChange={toggleAutoCloseDiag}/>
          <Switch name="autoCloseSweepStrayTabs" defaultChecked={state.settings.autoCloseSweepStrayTabs!==false} label="关闭浏览器时顺手清掉残留的 Facebook / 空白标签页" hint="发布后人工查看、首页预热等会留下没人认领的 Facebook 标签页，它们会让浏览器一直关不掉。开启后（默认）会一并清掉；你装的插件页面和其他网站的标签页仍然保留。" onChange={e=>{autoSave({autoCloseSweepStrayTabs:e.target.checked},{immediate:true});}}/>
          <div className="form-grid"><Field label="逾期补发窗口（分钟）" hint="超过计划时间多久以内仍自动补发；0 表示不补发，逾期即按所选策略处理。默认 60 分钟。"><input name="overdueMaxMinutes" type="number" min="0" max="1440" step="1" defaultValue={state.settings.overdueMaxMinutes??60} /></Field><Field label="超过补发窗口后的处理" hint="等人工确认：任务改为已暂停，等你确认；按间隔顺延：顺延到下一个可用时间槽；取消：任务取消，不再补发。已提交过的任务绝不自动重发。"><select name="overduePolicy" defaultValue={state.settings.overduePolicy||'confirm'}><option value="confirm">等人工确认（默认）</option><option value="reschedule">按间隔顺延</option><option value="skip">取消</option></select></Field></div>
          <Switch name="failedJobRetryEnabled" defaultChecked={failedRetryEnabled} label="失败排帖自动换号重试倒计时（仅限未提交失败）" hint="当排帖因账号异常、超时或权限问题在提交前失败，且同专页存在其他可正常发帖成功的账号时，自动进入倒计时并在倒计时结束后换用正常账号继续发帖；已提交过的帖文绝不重发。" onChange={e=>{const checked=e.target.checked;setFailedRetryEnabled(checked);autoSave({failedJobRetryEnabled:checked},{immediate:true});}}/>
          <div className="form-grid">
            <Field label="失败换号重试倒计时（分钟）" hint="未提交失败排帖等待多久后自动切换至同专页可正常发帖成功的账号重新发布；默认 5 分钟，设 0 表示关闭自动重试。改后自动保存。">
              <input name="failedJobRetryDelayMinutes" aria-label="失败换号重试倒计时（分钟）" type="number" min="0" max="1440" step="1" value={failedRetryDelay} onChange={e=>{setFailedRetryDelay(e.target.value);const n=Math.trunc(Number(e.target.value));if(Number.isFinite(n)&&n>=0&&n<=1440)autoSave({failedJobRetryDelayMinutes:n});}} onBlur={e=>{const n=Math.trunc(Number(e.target.value));if(!Number.isFinite(n)||n<0||n>1440){setFailedRetryDelay(Number(state.settings.failedJobRetryDelayMinutes??5));setAutoSaveHint('重试倒计时须为 0–1440 分钟，已恢复为已保存值。');return;}setFailedRetryDelay(n);autoSave({failedJobRetryDelayMinutes:n},{immediate:true});}}/>
            </Field>
            <Field label="单条排帖最大自动换号重试次数" hint="达到上限后保留失败状态等待人工处理，避免异常帖文无限循环；默认 3 次，范围 1–20 次。">
              <input name="failedJobMaxRetries" aria-label="最大自动换号重试次数" type="number" min="1" max="20" step="1" value={failedMaxRetries} onChange={e=>{setFailedMaxRetries(e.target.value);const n=Math.trunc(Number(e.target.value));if(Number.isFinite(n)&&n>=1&&n<=20)autoSave({failedJobMaxRetries:n});}} onBlur={e=>{const n=Math.trunc(Number(e.target.value));if(!Number.isFinite(n)||n<1||n>20){setFailedMaxRetries(Number(state.settings.failedJobMaxRetries??3));setAutoSaveHint('最大重试次数须为 1–20 次，已恢复为已保存值。');return;}setFailedMaxRetries(n);autoSave({failedJobMaxRetries:n},{immediate:true});}}/>
            </Field>
          </div>
          <Switch name="aiLabel" defaultChecked={state.settings.aiLabel!==false} label="新帖文默认开启本地 AI 分类标记"/>
          <Switch key={`defaultFbAiLabel-${state.settings.defaultFbAiLabel===true}`} name="defaultFbAiLabel" defaultChecked={state.settings.defaultFbAiLabel===true} label="发布时默认开启 Facebook「AI 标签」（所有专页、小组与 Reels 发帖生效）" hint="开启后，所有新建/导入帖文及发布任务在 Facebook 编辑器里都会自动打开「AI 标签」。改后立即保存。" onChange={e=>autoSave({defaultFbAiLabel:e.target.checked},{immediate:true})}/>
          <Switch key={`defaultWhatsappButton-${state.settings.defaultWhatsappButton===true}`} name="defaultWhatsappButton" defaultChecked={state.settings.defaultWhatsappButton===true} label="发布时默认开启「WhatsApp 按钮」（仅专页主页生效）" hint="开启后，专页主页发帖会自动添加 WhatsApp 按钮。改后立即保存。" onChange={e=>autoSave({defaultWhatsappButton:e.target.checked},{immediate:true})}/>
          <Note>新建排帖默认已启用，到计划时间自动执行。电脑已关机、休眠或软件彻底退出时，定时任务无法执行；重新打开后，已启用的任务恢复等待，不用重新启动。旧版本遗留的未启动任务不会自动激活，需在专页排帖中确认激活。</Note>
          <div className="row"><Button type="submit" variant="primary" disabled={saving}>{saving?'保存中…':'保存发布任务设置'}</Button><Button variant="ghost" onClick={()=>{setVersion(x=>x+1);setInterval(defaultIntervalValue(state.settings));setLoadWait(durationToDisplay(state.settings.preflightPageLoadWaitMs,PUBLISH_SETTINGS_DEFAULTS.preflightPageLoadWaitMs));setContentWait(durationToDisplay(state.settings.preflightContentWaitMs,PUBLISH_SETTINGS_DEFAULTS.preflightContentWaitMs));setManualPreview(durationToDisplay(state.settings.preflightManualPreviewMs,PUBLISH_SETTINGS_DEFAULTS.preflightManualPreviewMs));setPostCheck(durationToDisplay(state.settings.postPublishCheckWaitMs,PUBLISH_SETTINGS_DEFAULTS.postPublishCheckWaitMs));setPostView(durationToDisplay(state.settings.postPublishManualViewMs,PUBLISH_SETTINGS_DEFAULTS.postPublishManualViewMs));setCheckCount(Number(state.settings.preflightContentCheckCount)||PUBLISH_SETTINGS_DEFAULTS.preflightContentCheckCount);setScheduleDelay(durationToDisplay(state.settings.defaultScheduleDelayMs,V8111_DEFAULTS.defaultScheduleDelayMs));setHomeCheck(durationToDisplay(state.settings.preflightHomeCheckWaitMs,V8111_DEFAULTS.preflightHomeCheckWaitMs));setPageCheck(durationToDisplay(state.settings.preflightPageCheckWaitMs,V8111_DEFAULTS.preflightPageCheckWaitMs));setGroupCheck(durationToDisplay(state.settings.preflightGroupCheckWaitMs,V8111_DEFAULTS.preflightGroupCheckWaitMs));setPostDisplayCheck(durationToDisplay(state.settings.postPublishDisplayCheckWaitMs,V8111_DEFAULTS.postPublishDisplayCheckWaitMs));setAutoCloseDiag(state.settings.autoCloseBrowserAfterDiagnostics!==false);setFailedRetryEnabled(state.settings.failedJobRetryEnabled!==false);setFailedRetryDelay(Number(state.settings.failedJobRetryDelayMinutes??5));setFailedMaxRetries(Number(state.settings.failedJobMaxRetries??3));setHumanLikeSession(state.settings.humanLikeSession!==false);}}>恢复为已保存值</Button></div>
        </form>
      </Card>}
      {activeTab==='browser'&&<Card title={groupTitle(2,'浏览器与并发管理')} description="真实浏览器窗口、发帖前养号浏览与并发数量。">
        <form className="pad stack" onSubmit={e=>wrap(e,async form=>{
          await perform('settings:save',{patch:{browserPath:String(form.get('browserPath')||'').trim(),operationPaceMs:Number(form.get('operationPaceMs')),showBrowserWindow:form.get('showBrowserWindow')==='on',showClickIndicator:form.get('showClickIndicator')==='on',autoLoginOnTask:form.get('autoLoginOnTask')==='on',autoSelectPageIdentity:form.get('autoSelectPageIdentity')==='on',warmUpBeforePost:form.get('warmUpBeforePost')==='on',warmUpDurationMs:durationToMs(warmUpDuration)??V8111_DEFAULTS.warmUpDurationMs,maxBrowsers:Number(form.get('maxBrowsers'))}});
        })}>
          <div className="browser-automation-panel">
            <h3>浏览器操作可视化 · 账号与发布</h3>
            <p className="muted">设置保存在本机。浏览器可见时会展示真实页面，点击提示点不拦截鼠标，也不绕过 Facebook 验证。</p>
            <Switch key={`showBrowserWindow-${state.settings.showBrowserWindow!==false}`} name="showBrowserWindow" defaultChecked={state.settings.showBrowserWindow!==false} label="显示真实 Edge / Chrome 浏览器操作窗口（推荐开启）" hint="改后立即保存；空闲的隐藏/后台窗口会自动关闭，下次执行任务时按新模式打开真实浏览器窗口。" onChange={e=>autoSave({showBrowserWindow:e.target.checked},{immediate:true})}/>
            <Switch key={`showClickIndicator-${state.settings.showClickIndicator!==false}`} name="showClickIndicator" defaultChecked={state.settings.showClickIndicator!==false} label="显示白色点击提示点（仅用于查看自动化动作）" onChange={e=>autoSave({showClickIndicator:e.target.checked},{immediate:true})}/>
            <Field label="可视化动作间隔（毫秒）" hint="280 毫秒方便看清光标、点击与填写顺序；设为 0 可立即执行，最大 1200。"><input name="operationPaceMs" type="number" min="0" max="1200" step="20" defaultValue={state.settings.operationPaceMs??280} /></Field>
            <Switch key={`autoLoginOnTask-${state.settings.autoLoginOnTask!==false}`} name="autoLoginOnTask" defaultChecked={state.settings.autoLoginOnTask!==false} label="开始排帖或采集时，自动验证账号登录并填写已授权的验证器代码" onChange={e=>autoSave({autoLoginOnTask:e.target.checked},{immediate:true})}/>
            <Switch key={`autoSelectPageIdentity-${state.settings.autoSelectPageIdentity!==false}`} name="autoSelectPageIdentity" defaultChecked={state.settings.autoSelectPageIdentity!==false} label="尝试切换到已绑定的专页身份；不能核实时停止发布" onChange={e=>autoSave({autoSelectPageIdentity:e.target.checked},{immediate:true})}/>
            <Switch key={`warmUpBeforePost-${state.settings.warmUpBeforePost!==false}`} name="warmUpBeforePost" defaultChecked={state.settings.warmUpBeforePost!==false} label="发帖前先真实浏览 Facebook 首页帖文养号（平滑滚屏、点开首页真实帖文阅读后返回；只看不点赞、不评论、不分享，30 分钟内做一次完整浏览）" onChange={e=>autoSave({warmUpBeforePost:e.target.checked},{immediate:true})}/>
            {autoSaveHint&&<small className="muted auto-save-hint">{autoSaveHint}</small>}
            <DurationField label="发帖前浏览养号预设时长" hint="每次养号会在你预设的时长上下随机浮动约 ±25%，更接近真实人工浏览 Facebook 首页帖文；默认 45 秒，最大 30 分钟，0 表示跳过养号。" display={warmUpDuration} onDisplayChange={v=>{setWarmUpDuration(v);const ms=durationToMs(v);if(ms!=null)autoSave({warmUpDurationMs:ms});}} onCommit={v=>{const ms=durationToMs(v);if(ms==null){setWarmUpDuration(durationToDisplay(state.settings.warmUpDurationMs,V8111_DEFAULTS.warmUpDurationMs));setAutoSaveHint('养号时长无效，已恢复为已保存值。');return;}autoSave({warmUpDurationMs:ms},{immediate:true});}} maxMs={V8111_MAX.warmUpDurationMs}/>
            <Field label="浏览器程序路径（可选）" hint="留空自动查找已安装的 Microsoft Edge 或 Google Chrome。"><input name="browserPath" defaultValue={state.settings.browserPath||''} placeholder="例如 C:\Program Files\Google\Chrome\Application\chrome.exe"/></Field>
            <Field label="最大同时运行浏览器数量" hint="1–300，可手动输入；超出自动排队，同一账号同一时间只跑一个任务。改动立即生效，不用重启。"><input name="maxBrowsers" type="number" min="1" max="300" step="1" defaultValue={state.settings.maxBrowsers??2} /></Field>
            <small className="muted">任务完成后自动关闭浏览器位于第 1 项「发布任务设置」，在那里改后立即保存。</small>
            <small>点击白点与动作提示只显示在 Facebook 浏览器中，不会展示密码、验证码或 API Key。切换“显示真实 Edge / Chrome 浏览器操作窗口”后立即生效，并自动切换旧模式空闲窗口；不会绕过人机验证。</small>
          </div>
          <div className="row"><Button type="submit" variant="primary" disabled={saving}>{saving?'保存中…':'保存浏览器与并发设置'}</Button></div>
        </form>
        <div className="pad stack"><div className="settings-subhead">任务中心资源状态</div><QueueStatusCard/></div>
      </Card>}
      {activeTab==='google'&&<Card title={groupTitle(3,'Google 表格与网盘授权')} description="用于私有表格读取、素材下载和缩略图上传。">
        <GoogleAuthCard/>
        <form className="pad stack" onSubmit={e=>saveSecrets(e,['googleServiceAccount','driveToken'])}>
          <div className="settings-subhead">手动粘贴（现有方式）</div>
          <Field label="Service Account JSON（可选）" hint="把需要访问的表格 / 文件共享给服务账号邮箱。"><textarea name="googleServiceAccount" className="secret-json" autoComplete="off" rows={7} placeholder={keys.googleServiceAccount?'已加密保存；输入新的 JSON 时替换':'粘贴 Google 服务账号 JSON'} spellCheck="false"/></Field>
          <label className="check"><input type="checkbox" name="clear_googleServiceAccount"/>清除服务账号</label>
          <Field label="Google OAuth Access Token（可选）" hint="短期令牌过期后需要重新填写；权限应覆盖实际使用的服务。"><input name="driveToken" type="password" autoComplete="new-password" placeholder={keys.driveToken?'已保存，留空保持':'粘贴已授权的访问令牌'}/></Field>
          <label className="check"><input type="checkbox" name="clear_driveToken"/>清除 Google Token</label>
          <Button type="submit" variant="primary" disabled={saving}>保存 Google 凭据</Button>
        </form>
        <form className="pad stack" onSubmit={e=>wrap(e,async form=>{await perform('settings:save',{patch:{driveFolder:String(form.get('driveFolder')||'').trim()}})})}>
          <Field label="缩略图上传的 Drive 文件夹 ID（可选）" hint="填写后，新生成的缩略图可上传到这个文件夹；需要授权凭据。"><input name="driveFolder" defaultValue={state.settings.driveFolder||''} placeholder="Google Drive 文件夹 ID"/></Field>
          <Button type="submit" variant="primary" disabled={saving}>保存网盘设置</Button>
        </form>
        <div className="pad stack">
          <div className="settings-subhead">Google 表格导入模板</div>
          <Note>只需要这五类导入表。账号绑定、小组池、排帖和发布记录在软件中直接管理，不要求配置额外表头。</Note>
          <div className="import-template-grid">{Object.entries(importKinds).map(([kind,name])=><Card key={kind} title={name} description={kind==='posts'?'引导语可空；留空时必须有 Google Drive 单文件素材。中文引导语只作参考，不发布。':kind==='groups'?'小组标签在软件中自行编辑；头像一列也可以写“谷歌头像链接”。':kind==='accounts'?'支持从表格直接导入“账号名称 / 登录用户名 / 登录密码 / 二步验证 / Facebook账号ID / Cookie / 用途”；密码、二步验证与 Cookie 仅写入本机加密凭据库，打开账号浏览器时自动注入 Cookie 免重登，表格链接自动记住。':kind==='pages'?'专页头像按专页 ID 加载，公开专页不需要令牌。':'把背景 ID 与实际图案关联。'}><div className="pad stack"><div className="header-chips">{importHeaders[kind].map(x=><code key={x}>{x}</code>)}</div><div className="row"><Button icon="copy" variant="small" onClick={()=>run('clipboard:copy',{text:importHeaders[kind].join('\t')},'表头已复制，可直接粘贴到表格第一行')}>复制表头</Button><Button icon="upload" variant="primary small" onClick={()=>openModal({type:'import',kind})}>导入{name}</Button></div></div></Card>)}</div>
          <Card title="Google 表格导入方式"><div className="pad"><p>在 Google 表格的第一行填写模板表头，每行一条资料。点击“导入”，粘贴表格链接后读取预览，也可以下载 CSV 或直接复制带表头的单元格区域。</p><p className="muted">预览通过后才写入本机。相同的专页、小组和背景 ID 更新现有资料。帖文 ID 由软件生成；完全相同的文案与素材重复导入会复用原帖文，保留已排帖和已发布标记。发布前建议先同步一次素材。</p></div></Card>
          <div className="settings-subhead">连接状态 · Google</div>
          <div className="row"><span>Google 服务账号</span><span className="spacer"/><Badge tone={keys.googleServiceAccount?'green':''}>{keys.googleServiceAccount?'已保存':'未配置'}</Badge></div>
          <div className="row"><span>Google Token</span><span className="spacer"/><Badge tone={keys.driveToken?'green':''}>{keys.driveToken?'已保存':'未配置'}</Badge></div>
          <small>“已保存”表示本机已有凭据。实际服务权限、有效期和模型可用性在执行请求时检查。</small>
        </div>
      </Card>}
      {activeTab==='ai'&&<Card title={groupTitle(4,'AI 模型、密钥轮换与隐私安全')} description="模型名称、多 Key 自动轮换池、密钥老化周期提醒与 AI 截图隐私保护。">
        <form className="pad stack" onSubmit={e=>wrap(e,async form=>{await perform('settings:save',{patch:{geminiModel:String(form.get('geminiModel')||'').trim(),groqModel:String(form.get('groqModel')||'').trim(),graphVersion:String(form.get('graphVersion')||'').trim(),keyRotationDays:Number(form.get('keyRotationDays')||90),aiVisionSendScreenshot:form.get('aiVisionSendScreenshot')==='on',aiVisionBlockSensitivePages:form.get('aiVisionBlockSensitivePages')==='on'}})})}>
          <div className="form-grid"><Field label="Gemini 模型名称"><select name="geminiModel" defaultValue={state.settings.geminiModel||''}>{modelOptions(GEMINI_MODELS,state.settings.geminiModel).map(([v,label])=><option value={v} key={v}>{label}</option>)}</select></Field><Field label="Groq 模型名称"><select name="groqModel" defaultValue={state.settings.groqModel||''}>{modelOptions(GROQ_MODELS,state.settings.groqModel).map(([v,label])=><option value={v} key={v}>{label}</option>)}</select></Field><Field label="Graph API 版本"><input name="graphVersion" defaultValue={state.settings.graphVersion||'v27.0'} pattern="v[0-9]+\.[0-9]+" required/></Field><Field label="密钥轮换提醒周期（天）" hint="超过周期的 API Key / Token 会标出“建议轮换”提醒（7–365 天）。"><select name="keyRotationDays" defaultValue={String(state.settings.keyRotationDays??90)}><option value="30">30 天（高敏推荐）</option><option value="60">60 天</option><option value="90">90 天（默认）</option><option value="180">180 天</option></select></Field></div>
          <Switch name="aiVisionSendScreenshot" defaultChecked={state.settings.aiVisionSendScreenshot!==false} label="允许向外部 AI（Gemini / Groq）发送浏览器画面截图用于界面定位与弹窗诊断（关闭后仅用本地 DOM 文本定位）"/>
          <Switch name="aiVisionBlockSensitivePages" defaultChecked={state.settings.aiVisionBlockSensitivePages!==false} label="敏感页面隐私保护：在登录、密码输入、二步验证、私信与账单页面禁止外发任何截图（强烈推荐保持开启）"/>
          <div className="row wrap">
            <Button type="submit" variant="primary" disabled={saving}>保存模型与安全设置</Button>
            <Button variant="ghost" disabled={saving} onClick={handleReencryptVault}>重新加密本机凭据库</Button>
            {keys.rotationSummary?.dueCount>0&&<Badge tone="orange">有 {keys.rotationSummary.dueCount} 把密钥已到轮换周期，建议尽快替换并吊销旧密钥</Badge>}
          </div>
        </form>
        <div className="pad stack">
          <Note>运行时会自动在多把健康 Gemini / Groq Key 间均衡轮换，遇到失效或配额受限自动跳过并切换下一把；每把 Key 支持单把“轮换”替换。注意：软件无法代你在 Google / Groq / Facebook 后台吊销旧密钥，轮换后请及时到原平台作废旧密钥。</Note>
          <AIKeyPoolCard
            provider="gemini"
            title="Google Gemini · 自动轮换密钥池与实时检测"
            description="支持批量粘贴多把 Key（自动去重追加）；调用时按健康池自动轮询轮换并自动跳过异常 Key，到期自动提醒轮换。"
            placeholder={'每行粘贴一个 Gemini API Key（如 AIzaSy...），例如：\nAIzaSyxxxxxxxxxxxxxxxxxxxxxxxxxxxx1\nAIzaSyxxxxxxxxxxxxxxxxxxxxxxxxxxxx2'}
            noteText="提示：如果某把 Gemini Key 显示“未启用 API”，直接点击该行右侧的“去启用”按钮即可打开对应的 Google Cloud 项目页面一键启用；如果提示地区/节点不支持，请切换代理节点后重测。"
            items={geminiItems}
            saving={saving}
            onRunTest={runKeyTest}
            testingKey={testingKey}
            testingAll={testingProvider==='gemini'||testingProvider==='all'}
            onBatchSave={opts=>handleBatchSaveKeys('gemini',opts)}
            onRotateKey={handleRotateKey}
            onRemoveKeys={handleRemoveKeys}
            onClearAll={handleClearAllKeys}
            onClearHealth={handleClearKeyHealth}
            onOpenUrl={url=>run('external:open',{url})}
          />
          <AIKeyPoolCard
            provider="groq"
            title="Groq · 自动轮换密钥池与实时检测"
            description="支持批量粘贴多把 Groq Key（自动去重）；调用时在健康 Key 间自动均衡轮换，支持一键检测与单把轮换。"
            placeholder={'每行粘贴一个 Groq API Key（如 gsk_...），例如：\ngsk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1\ngsk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx2'}
            noteText="提示：如果 Groq Key 普遍显示“节点受限 (403)”，说明当前代理/出口 IP 被 Groq 防火墙拦截（不是 Key 本身失效），更换代理节点后点“一键检测全部”即可恢复可用。"
            items={groqItems}
            saving={saving}
            onRunTest={runKeyTest}
            testingKey={testingKey}
            testingAll={testingProvider==='groq'||testingProvider==='all'}
            onBatchSave={opts=>handleBatchSaveKeys('groq',opts)}
            onRotateKey={handleRotateKey}
            onRemoveKeys={handleRemoveKeys}
            onClearAll={handleClearAllKeys}
            onClearHealth={handleClearKeyHealth}
            onOpenUrl={url=>run('external:open',{url})}
          />
          <Card title="Facebook 应用访问令牌（App Token）" description="与 Google 表格公式 =IMAGE(&quot;https://graph.facebook.com/&quot; &amp; 账号ID &amp; &quot;/picture?type=large&amp;access_token=&quot; &amp; Token) 相同，按账号 ID / 专页 ID 自动读取并缓存头像（格式一般为 AppID|AppSecret）。保存后会自动尝试补齐未加载的账号与专页头像。" actions={<Badge tone={keys.appToken?'green':''}>{keys.appToken?'已配置':'未配置'}</Badge>}><form className="pad stack" onSubmit={e=>saveSecrets(e,['appToken'])}><Field label="Facebook App Token"><input name="appToken" type="password" autoComplete="new-password" placeholder={keys.appToken?'已保存，留空保持':'粘贴 AppID|AppSecret 或 Graph App Token'}/></Field><div className="row"><label className="check"><input type="checkbox" name="clear_appToken"/>清除 App Token</label><span className="spacer"/><Button type="submit" variant="primary small" disabled={saving}>保存 App Token</Button></div></form></Card>
          <Card title="Facebook 专页头像" description="公开专页按数字 ID 直接读取，不需要 Token；只有受限专页才用这里保存的专页访问 Token（Page Access Token）或有相应权限的用户 Token。过期 Token 会失败。" actions={<Badge tone={keys.pagePicture?'green':''}>{keys.pagePicture?'已配置':'未配置'}</Badge>}><form className="pad stack" onSubmit={e=>saveSecrets(e,['pagePicture'])}><Field label="头像访问 Token"><input name="pagePicture" type="password" autoComplete="new-password" placeholder="可用的 Graph API 访问令牌"/></Field><div className="row"><label className="check"><input type="checkbox" name="clear_pagePicture"/>清除头像 Token</label><span className="spacer"/><Button variant="small ghost" onClick={()=>run('external:open',{url:'https://developers.facebook.com/tools/explorer'})}>打开 Graph Explorer</Button><Button type="submit" variant="primary small" disabled={saving}>保存头像 Token</Button></div></form></Card>
          <Card title="用户访问 Token（可选）" description="个人账号头像按数字 ID 读取时，公开接口失败后用此 Token 补读。" actions={<Badge tone={keys.userToken?'green':''}>{keys.userToken?'已配置':'未配置'}</Badge>}><form className="pad stack" onSubmit={e=>saveSecrets(e,['userToken'])}><Field label="User Access Token"><input name="userToken" type="password" autoComplete="new-password" placeholder="粘贴用户访问 Token"/></Field><div className="row"><label className="check"><input type="checkbox" name="clear_userToken"/>清除用户 Token</label><span className="spacer"/><Button type="submit" variant="primary small" disabled={saving}>保存用户 Token</Button></div></form></Card>
          <div className="row">
            <div className="settings-subhead" style={{margin:0}}>连接状态</div>
            <span className="spacer"/>
            <Button icon="refresh" variant="small" disabled={saving||!!testingProvider||(!geminiItems.length&&!groqItems.length)} onClick={()=>runKeyTest('all','')}>
              {testingProvider==='all'?'正在检测全部 AI 密钥…':'一键检测全部 AI 密钥'}
            </Button>
          </div>
          <div className="row"><span>Gemini</span><span className="spacer"/><Badge tone={geminiItems.some(k=>k.status==='ok')?'green':geminiItems.some(k=>['invalid','disabled','blocked','quota','error'].includes(k.status))?'orange':''}>{geminiItems.length?`共 ${geminiItems.length} 个 · ${geminiItems.filter(k=>k.status==='ok').length} 可用 / ${geminiItems.filter(k=>['invalid','disabled','blocked','quota','error'].includes(k.status)).length} 异常 / ${geminiItems.filter(k=>!k.status||k.status==='untested').length} 未检测`:'未配置'}</Badge></div>
          <div className="row"><span>Groq</span><span className="spacer"/><Badge tone={groqItems.some(k=>k.status==='ok')?'green':groqItems.some(k=>['invalid','disabled','blocked','quota','error'].includes(k.status))?'orange':''}>{groqItems.length?`共 ${groqItems.length} 个 · ${groqItems.filter(k=>k.status==='ok').length} 可用 / ${groqItems.filter(k=>['invalid','disabled','blocked','quota','error'].includes(k.status)).length} 异常 / ${groqItems.filter(k=>!k.status||k.status==='untested').length} 未检测`:'未配置'}</Badge></div>
          <div className="row"><span>Facebook App Token</span><span className="spacer"/><Badge tone={keys.appToken?'green':''}>{keys.appToken?'已保存':'未配置'}</Badge></div>
          <div className="row"><span>专页头像</span><span className="spacer"/><Badge tone={keys.pagePicture?'green':''}>{keys.pagePicture?'已保存':'未配置'}</Badge></div>
          <div className="row"><span>用户 Token</span><span className="spacer"/><Badge tone={keys.userToken?'green':''}>{keys.userToken?'已保存':'未配置'}</Badge></div>
          <small>“已保存”表示本机已有凭据。实际服务权限、有效期和模型可用性在执行请求时检查。</small>
        </div>
      </Card>}
      {activeTab==='display'&&<Card title={groupTitle(5,'界面与显示设置')} description="缩放、配置顺序与界面偏好。">
        <ZoomControl/>
        <Card title="配置顺序"><ol className="setup-list"><li><span>01</span><div><strong>导入账号、专页与小组</strong><small>在各自管理页完成资料准备</small></div></li><li><span>02</span><div><strong>绑定账号与专页小组池</strong><small>明确每个身份可以发布的位置</small></div></li><li><span>03</span><div><strong>同步素材并创建排帖</strong><small>到专页排帖中选择并启动任务</small></div></li><li><span>04</span><div><strong>回填链接，采集和分析</strong><small>实际发布记录成为下次决策依据</small></div></li></ol></Card>
        <Card title="后台运行与托盘" description="最小化、关闭窗口、开机启动与防休眠。保存后立即生效，不用重启。">
          <form className="pad stack" onSubmit={e=>wrap(e,async form=>{await perform('settings:save',{patch:{minimizeToTray:form.get('minimizeToTray')==='on',closeToTray:form.get('closeToTray')==='on',openAtLogin:form.get('openAtLogin')==='on',preventSleepWhenPending:form.get('preventSleepWhenPending')==='on'}});})}>
            <Switch name="minimizeToTray" defaultChecked={state.settings.minimizeToTray!==false} label="最小化到系统托盘" hint="点最小化按钮时隐藏到托盘，不占任务栏；点托盘图标恢复窗口。默认开启。"/>
            <Switch name="closeToTray" defaultChecked={state.settings.closeToTray===true} label="关闭主窗口时继续后台运行" hint="开启后，点关闭只隐藏窗口到托盘，定时发布继续运行；从托盘菜单选“彻底退出”才会退出软件。默认关闭，即关闭窗口就退出软件。"/>
            <Switch name="openAtLogin" defaultChecked={state.settings.openAtLogin===true} label="Windows 开机自动启动" hint="开机登录后自动打开软件；定时任务仍需软件保持运行。默认关闭。"/>
            <Switch name="preventSleepWhenPending" defaultChecked={state.settings.preventSleepWhenPending===true} label="有待执行任务时防止系统自动休眠" hint="只防自动休眠，不锁定显示器。电脑已关机、休眠或软件彻底退出时，定时任务无法执行。默认关闭。"/>
            <div className="row"><Button type="submit" variant="primary" disabled={saving}>{saving?'保存中…':'保存后台运行设置'}</Button></div>
          </form>
        </Card>
      </Card>}
      {activeTab==='backup'&&<Card title={groupTitle(6,'数据备份、缓存管理、在线更新与错误诊断')} description="在线检查并升级新版本；查看与安全清理孤立缓存；资料、设置、排帖、记录和素材可以一起导出。">
        <div className="pad stack">
          <SoftwareUpdateCard/>
          <CacheStorageCard/>
          <Card title="官方在线图文使用教程" description="涵盖从安装配置、账号/专页/小组池、6 大发布模式与合成图、全自动排帖、个人号养号、数据采集到 AI 洞察的全模块真实界面截图教程，并提供 PDF 手册下载。" actions={<Badge tone="blue">在线文档</Badge>}>
            <div className="pad row wrap" style={{gap:10}}>
              <div className="spacer" style={{minWidth:260}}>
                <small>官方教程网址（GitHub Pages）</small>
                <code className="path-box">{info.docsUrl||'https://jun209756-rgb.github.io/nexora-studio/'}</code>
              </div>
              <Button icon="book" variant="primary" onClick={()=>run('docs:open')}>打开在线图文教程</Button>
            </div>
          </Card>
          <div className="backup-hero"><div className="backup-symbol"><Icon name="shield" size={38}/></div><div><div className="eyebrow">YOUR WORK, KEPT TOGETHER</div><h2>把整个工作区带在身边。</h2><p>资料、设置、排帖、记录和素材可以一起导出。</p></div><Button icon="download" variant="primary" onClick={()=>openModal({type:'backup',mode:'export'})}>导出完整备份</Button></div>
          <div className="three-col">
            <Card title="恢复工作区备份" description="支持 .musebackup 备份文件。"><div className="pad stack"><Icon name="upload" size={30}/><p>恢复前保留当前工作区副本；导入的未完成排帖会暂停，等待你核对后启动。</p><Button icon="upload" onClick={()=>openModal({type:'backup',mode:'import'})}>选择备份恢复</Button></div></Card>
            <Card title="导出错误诊断" description="遇到启动、导入或任务异常时使用。"><div className="pad stack"><Icon name="logs" size={30}/><p>导出经过脱敏的运行日志与环境信息，便于定位问题。</p><Button icon="download" onClick={()=>run('diagnostics:export',{},'诊断文件已导出')}>导出诊断文件</Button></div></Card>
            <Card title="本机工作区"><div className="pad stack"><div className="local-workspace-mark"><Icon name="shield" size={30}/><div><strong>独立桌面程序</strong><small>SQLite 本地持久化</small></div></div><dl className="info-list"><div><dt>版本</dt><dd>{info.version||__MUSE_VERSION__}</dd></div><div><dt>运行环境</dt><dd>{info.desktop?'Electron 桌面版':'浏览器界面预览'}</dd></div><div><dt>数据修订</dt><dd>{state.revision||0}</dd></div><div><dt>凭据加密</dt><dd><Badge tone={secretStatus.secureStorage?'green':'orange'}>{secretStatus.secureStorage?'系统加密可用':'暂不可用'}</Badge></dd></div></dl>{info.dataPath&&<div><small>本机数据目录</small><code className="path-box">{info.dataPath}</code></div>}<Button icon="folder" onClick={()=>run('data:open')}>打开数据文件夹</Button>{secretStatus.warning&&<Note tone="warning">{secretStatus.warning}</Note>}</div></Card>
          </div>
          <Card title="数据保存在这里"><div className="pad row wrap"><div className="spacer"><p>工作数据不依赖浏览器缓存，保存于独立的本机数据目录。</p><code className="path-box">{info.dataPath||'通过桌面程序打开后显示实际目录'}</code></div><Button icon="folder" onClick={()=>run('data:open')}>打开文件夹</Button></div></Card>
        </div>
      </Card>}
    </div>
  </>;
}

export function LogsView({query=''}) {
  const {state,tasks,run}=useMuse();const[level,setLevel]=useState('all');
  const isAiLog = l => l.category === 'ai-vision' || /\[AI 视觉请求\]/.test(String(l.text || l.message || ''));
  const isCooldownLog = l => l.category === 'account-cooldown' || /受限.*冷却|解除受限冷却/.test(String(l.text || l.message || ''));
  const aiCount = (state.logs || []).filter(isAiLog).length;
  const cooldownCount = (state.logs || []).filter(isCooldownLog).length;
  const logs=(state.logs || []).slice().sort((a,b)=>new Date(b.time||b.created||b.at)-new Date(a.time||a.created||a.at)).filter(l=>{
    if (level === 'all') return true;
    if (level === 'ai-vision') return isAiLog(l);
    if (level === 'account-cooldown') return isCooldownLog(l);
    return String(l.level||l.type||'info')===level;
  }).filter(l=>[l.text,l.message,l.event,l.label,l.level,l.category,l.aiVision?.provider,l.aiVision?.model,l.aiVision?.purpose].join(' ').toLowerCase().includes(query.toLowerCase()));
  return <><SectionHead eyebrow="ACTIVITY & DIAGNOSTICS" title="运行日志" description="查看任务进度、AI 视觉请求记录（Gemini / Groq）与账号受限冷却转移记录，出现问题时直接导出诊断文件。" actions={<Button icon="download" variant="primary" onClick={()=>run('diagnostics:export',{},'诊断文件已导出')}>导出报错诊断</Button>}/><Card title="错误终端"><ErrorConsole/></Card><Card title="任务进度" className="space-top"><TaskProgress tasks={tasks}/></Card><Card className="space-top" title="最近的运行记录" actions={<div className="row wrap"><Button variant={level==='ai-vision'?'primary small':'small'} icon="spark" onClick={()=>setLevel(level==='ai-vision'?'all':'ai-vision')}>AI 视觉请求记录{aiCount?` (${aiCount})`:''}</Button><Button variant={level==='account-cooldown'?'primary small':'small'} icon="shield" onClick={()=>setLevel(level==='account-cooldown'?'all':'account-cooldown')}>账号受限冷却{cooldownCount?` (${cooldownCount})`:''}</Button><select aria-label="日志级别" value={level} onChange={e=>setLevel(e.target.value)}><option value="all">全部级别</option><option value="ai-vision">AI 视觉请求记录</option><option value="account-cooldown">账号受限冷却记录</option><option value="info">信息</option><option value="warn">警告</option><option value="error">错误</option></select></div>}><Table headers={['时间','类型 / 级别','消息']} empty={!logs.length&&<Empty compact icon="logs" title={level==='ai-vision'?'暂无 AI 视觉请求记录':level==='account-cooldown'?'暂无账号受限冷却记录':'当前没有运行记录'} description={level==='ai-vision'?'当发帖、身份切换、Reels 封面或异常弹窗触发 Gemini / Groq 视觉识别时，每次请求的模型、耗时与识别结果都会记录在这里。':'数据保存、素材同步、AI 视觉识别与账号任务的运行情况会记录在这里。'}/>}>{logs.slice(0,200).map((log,i)=><tr key={log.id||i}><td className="nowrap"><small>{displayDate(log.time||log.created||log.at,state.settings.timezone)}</small></td><td className="nowrap">{isAiLog(log)?<Badge tone="purple">AI 视觉</Badge>:isCooldownLog(log)?<Badge tone="red">账号冷却</Badge>:<Badge tone={log.level==='error'?'red':log.level==='warn'?'orange':''}>{log.level||'info'}</Badge>}</td><td className="log-message">{log.text||log.message||log.event||log.label||'工作区操作'}</td></tr>)}</Table>{logs.length>200&&<div className="pad"><small>显示最新 200 条；诊断文件包含最近可用的脱敏运行事件。</small></div>}</Card></>;
}
