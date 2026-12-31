import React, { useEffect, useRef, useState } from 'react';
import { useMuse, Icon, BrandMark, Button, Badge, Modal, Note, TaskProgress, GroupManagerModal } from './ui.jsx';
import { EntityEditor, AccountEditor, PostEditor, ImportModal, RecordEditor, MetricsEditor, JobTimeEditor, BackupModal, CompositeEditor } from './Forms.jsx';
import { EntitiesView, AccountsView, RelationsView, BackgroundsView } from './Management.jsx';
import { LibraryView, ScheduleView, JobDetails } from './Publishing.jsx';
import { Overview, RecordsView, RecordDetails, AnalyticsView, AIView } from './Insights.jsx';
import { ConfigView, LogsView } from './Settings.jsx';
import { ErrorConsole } from './ErrorConsole.jsx';
import { NurtureStudioView } from './NurtureStudio.jsx';
import { ScheduleMatrixView } from './ScheduleMatrix.jsx';
import { SheetAutomationView } from './SheetAutomation.jsx';
import { PageFactoryView } from './PageFactory.jsx';
import { BatchReportView } from './BatchPost.jsx';
import { MusePoolView } from './MusePool.jsx';
import { EditOverviewView } from './EditOverview.jsx';

const NURTURE_SUBITEMS=[
  ['nurture-console','console','养号控制台'],
  ['nurture-library','library','养号专属帖文库'],
  ['nurture-queue','queue','养号排帖队列'],
  ['nurture-settings','settings','时间段与策略设置'],
];
const NURTURE_ROUTES=new Set(['nurture',...NURTURE_SUBITEMS.map(x=>x[0])]);
const groups=[
  // V8.1.4: 帖文库在上（核心常用），专页排帖在下。只换顺序，不改路由与入口。
  {title:'工作空间',items:[['overview','dashboard','工作区概览'],['library','library','帖文库'],['schedule','calendar','专页排帖'],['timeline','timeline','排帖时间表'],['batch-report','records','批量发帖回执'],['sheet-auto','desk','表格自动化']]},
  {title:'身份与资源',items:[['pages','page','专页管理'],['page-factory','plus','批量建专页'],['groups','groups','小组管理'],['pools','pool','专页小组池'],['accounts','account','账号管理'],['muse-pool','spark','Muse 免费账号池'],['nurture','spark','个人号养号中心'],['backgrounds','image','背景图库']]},
  {title:'结果与洞察',items:[['records','records','发布记录与采集'],['edit-overview','edit','改帖总览'],['analytics','chart','数据分析'],['ai','spark','AI 内容洞察']]},
  {title:'工作区',items:[['config','settings','配置中心'],['logs','logs','运行日志']]},
];
const searchable=['library','schedule','timeline','sheet-auto','batch-report','page-factory','pages','groups','accounts','nurture','nurture-console','nurture-library','nurture-queue','nurture-settings','records','edit-overview','collect','logs'];

class RenderBoundary extends React.Component {
  constructor(props){super(props);this.state={error:null};}
  static getDerivedStateFromError(error){return{error};}
  componentDidCatch(error,info){window.muse?.call('diagnostics:report',{message:String(error.stack||error)+'\n'+(info.componentStack||'')}).catch(()=>{});}
  render(){if(this.state.error)return <div className="startup-panel"><div className="app-logo"><BrandMark size={38}/></div><h1>界面遇到了一个问题</h1><p>已保存的本机数据仍在。可以重新加载界面，或导出诊断文件。</p><pre>{String(this.state.error.message||this.state.error)}</pre><div className="row"><Button variant="primary" onClick={()=>window.location.reload()}>重新加载界面</Button><Button onClick={()=>window.muse?.call('diagnostics:export',{})}>导出诊断</Button></div></div>;return this.props.children;}
}

function ModalRouter({modal,setModal}) {
  const {state}=useMuse();const close=()=>setModal(null);
  if(!modal)return null;
  const record=modal.record?state.records.find(r=>r.id===modal.record.id)||modal.record:undefined;
  const job=modal.job?state.jobs.find(j=>j.id===modal.job.id)||modal.job:undefined;
  const post=modal.post?state.posts.find(p=>p.id===modal.post.id)||modal.post:undefined;
  const shared={onClose:close};
  switch(modal.type){
    case'errors':return <Modal title="错误终端" wide {...shared}><ErrorConsole/></Modal>;
    case'entity':return <EntityEditor {...shared} kind={modal.kind} entity={modal.entity}/>;
    case'account':return <AccountEditor {...shared} entity={modal.entity}/>;
    case'post':return <PostEditor {...shared} entity={modal.entity}/>;
    case'import':return <ImportModal {...shared} initialKind={modal.kind}/>;
    case'record':return <RecordEditor {...shared} record={record} job={job}/>;
    case'metrics':return <MetricsEditor {...shared} record={record}/>;
    case'jobtime':return <JobTimeEditor {...shared} job={job}/>;
    case'backup':return <BackupModal {...shared} mode={modal.mode}/>;
    case'groupManager':return <GroupManagerModal {...shared} kind={modal.kind}/>;
    case'composite':return <CompositeEditor {...shared} post={post}/>;
    case'job':return <Modal title="排帖详情" wide {...shared}><JobDetails job={job} onClose={close} openModal={setModal}/></Modal>;
    case'recordDetail':return <Modal title="发布记录详情" wide {...shared}><RecordDetails record={record} openModal={setModal}/></Modal>;
    default:return null;
  }
}

function formatUpdateMB(bytes){
  const n=Number(bytes)||0;
  return n>0?`${(n/(1024*1024)).toFixed(2)} MB`:'';
}

function UpdatePromptModal({status,currentVersion,onClose,onOpenSettings}){
  const {call,setUpdateStatus,notify}=useMuse();
  const [busy,setBusy]=useState(false);
  const [errMsg,setErrMsg]=useState('');
  if(!status)return null;
  const ver=status.latestVersion||'';
  const isDownloading=status.status==='downloading';
  const isDownloaded=status.status==='downloaded';
  const isInstalling=status.status==='installing';

  const handleDownload=async()=>{
    setBusy(true);setErrMsg('');
    try{
      const res=await call('update:download',{});
      if(res)setUpdateStatus?.(res);
    }catch(e){setErrMsg(e.message||'启动下载失败');}
    finally{setBusy(false);}
  };

  const handleCancel=async()=>{
    setBusy(true);setErrMsg('');
    try{
      const res=await call('update:cancel',{});
      if(res)setUpdateStatus?.(res);
      notify('已取消下载');
    }catch(e){setErrMsg(e.message||'取消下载失败');}
    finally{setBusy(false);}
  };

  const handleInstall=async()=>{
    setBusy(true);setErrMsg('');
    try{
      await call('update:install',{});
      notify('正在退出并在后台静默升级，完成后将自动重启进入新版本…');
    }catch(e){setErrMsg(e.message||'无法启动更新安装');}
    finally{setBusy(false);}
  };

  const handleRecheck=async()=>{
    setBusy(true);setErrMsg('');
    try{
      const res=await call('update:check',{});
      if(res)setUpdateStatus?.(res);
    }catch(e){setErrMsg(e.message||'检查更新失败');}
    finally{setBusy(false);}
  };

  const modalTitle=isInstalling
    ?`正在更新至 V${ver}`
    :isDownloaded
      ?`新版本 V${ver} 已就绪`
      :isDownloading
        ?`正在下载新版本 V${ver}`
        :`发现新版本 V${ver}`;

  const modalFooter=<div className="row wrap" style={{gap:8}}>
    {status.status==='available'&&(
      <Button icon="download" variant="primary" disabled={busy||!status.expectedSha256} onClick={handleDownload}>
        {busy?'正在启动下载…':`立即下载更新${status.assetSize?`（${formatUpdateMB(status.assetSize)}）`:''}`}
      </Button>
    )}
    {isDownloading&&(
      <>
        <Button variant="primary" onClick={onClose}>后台下载</Button>
        <Button icon="stop" variant="danger" disabled={busy} onClick={handleCancel}>取消下载</Button>
      </>
    )}
    {isDownloaded&&(
      <Button icon="check" variant="primary" disabled={busy} onClick={handleInstall}>
        {busy?'正在启动更新…':`立即更新并重启（V${ver}）`}
      </Button>
    )}
    {status.status==='error'&&(
      <Button icon="refresh" variant="primary" disabled={busy} onClick={handleRecheck}>重新检查更新</Button>
    )}
    {!isInstalling&&<Button variant="small ghost" onClick={()=>{onClose();onOpenSettings();}}>更新设置</Button>}
  </div>;

  return <Modal
    title={modalTitle}
    description="来自 GitHub Releases 官方发布通道，下载后强制校验 SHA-256，升级保留全部本机账号、素材与排帖数据。"
    onClose={isInstalling?()=>{}:onClose}
    footer={modalFooter}
  >
    <div className="stack" style={{gap:14}}>
      <div className="update-prompt-banner">
        <div className="row wrap" style={{gap:8}}>
          <Badge tone="blue">当前 V{currentVersion}</Badge>
          <span className="muted">→</span>
          <Badge tone={isDownloaded?'green':'blue'}>最新 V{ver}</Badge>
          {status.assetSize>0&&<small className="muted">安装包 {formatUpdateMB(status.assetSize)}</small>}
          {status.expectedSha256&&<Badge tone={isDownloaded?'green':'blue'}>{isDownloaded?'SHA-256 校验通过':'SHA-256 摘要已核验'}</Badge>}
        </div>
      </div>

      {isDownloading&&(
        <div className="update-progress-wrap">
          <div className="row">
            <strong>正在下载 {status.assetName||`NexoraStudio-Setup-${ver}.exe`}</strong>
            <span className="spacer"/>
            <small>{formatUpdateMB(status.downloadedBytes)||'0.00 MB'} / {formatUpdateMB(status.totalBytes)||'计算中'}（{status.progressPercent||0}%）</small>
          </div>
          <progress value={status.progressPercent||0} max={100}/>
        </div>
      )}

      {isDownloaded&&(
        <Note tone="info">新版本安装包已下载并通过 SHA-256 完整性校验。点击「立即更新并重启」后，软件会退出并在后台静默升级（不弹安装向导），约 5–15 秒后自动重启进入 V{ver}。</Note>
      )}

      {isInstalling&&(
        <Note tone="info">正在退出并在后台静默覆盖升级至 V{ver}，请稍候约 5–15 秒，完成后将自动打开新版本…</Note>
      )}

      {status.releaseNotes&&(
        <div className="stack" style={{gap:6}}>
          <small className="muted">更新说明</small>
          <pre className="update-notes-box">{status.releaseNotes}</pre>
        </div>
      )}

      {(errMsg||status.error)&&<Note tone="warning">{errMsg||status.error}</Note>}
    </div>
  </Modal>;
}

function Workspace(){
  const{state,info,tasks,updateStatus,setUpdateStatus,pending,loading,startupError,refresh,run,call,notify}=useMuse();
  const[route,setRoute]=useState('overview');const[configTabRequest,setConfigTabRequest]=useState(null);const[query,setQuery]=useState('');const[modal,setModal]=useState(null);const[taskPanel,setTaskPanel]=useState(false);const[queue,setQueue]=useState(null);const[collapsed,setCollapsed]=useState(false);const[nurtureMenuOpen,setNurtureMenuOpen]=useState(true);const[updateModalOpen,setUpdateModalOpen]=useState(false);const searchRef=useRef(null);const loaded=useRef(false);const promptedUpdateVersionRef=useRef('');const prevUpdateStatusRef=useRef('');
  useEffect(()=>{if(!taskPanel)return;let alive=true;call('queue:status').then(q=>{if(alive)setQueue(q||null)}).catch(()=>{});const t=setInterval(()=>{call('queue:status').then(q=>{if(alive)setQueue(q||null)}).catch(()=>{})},3000);return()=>{alive=false;clearInterval(t)}},[taskPanel,call]);
  useEffect(()=>{
    if(updateStatus?.status!=='downloading')return;
    let alive=true;
    const t=setInterval(()=>{
      call('update:status').then(res=>{if(alive&&res)setUpdateStatus?.(res);}).catch(()=>{});
    },450);
    return()=>{alive=false;clearInterval(t);};
  },[updateStatus?.status,call,setUpdateStatus]);
  useEffect(()=>{
    const st=updateStatus?.status||'';
    const ver=updateStatus?.latestVersion||'';
    if((st==='available'||st==='downloaded')&&ver&&promptedUpdateVersionRef.current!==ver){
      promptedUpdateVersionRef.current=ver;
      setUpdateModalOpen(true);
    }else if(prevUpdateStatusRef.current==='downloading'&&st==='downloaded'&&ver&&!updateModalOpen){
      notify(`新版本 V${ver} 已下载并通过 SHA-256 校验，点击右上角即可静默更新并重启`);
    }
    prevUpdateStatusRef.current=st;
  },[updateStatus?.status,updateStatus?.latestVersion,updateModalOpen,notify]);
  const activeTasks=tasks.filter(t=>['running','queued'].includes(t.status));
  const isNurtureRoute=NURTURE_ROUTES.has(route);
  const nurtureSubMatch=NURTURE_SUBITEMS.find(x=>x[0]===(route==='nurture'?'nurture-console':route));
  const activeTitle=nurtureSubMatch?nurtureSubMatch[2]:(groups.flatMap(x=>x.items).find(x=>x[0]===(route==='collect'?'records':route))?.[2]||'工作区');
  const navigate=id=>{const next=id==='nurture'?'nurture-console':id;if(NURTURE_ROUTES.has(next))setNurtureMenuOpen(true);setRoute(next);setQuery('');document.querySelector('.main-scroll')?.scrollTo({top:0});};
  const openUpdateCenter=()=>{setConfigTabRequest({tab:'backup',nonce:Date.now()});navigate('config');};
  const hasNewUpdate=updateStatus?.status==='available'||updateStatus?.status==='downloaded';
  const nurturePostsCount=state.nurture?.posts?.length||0;
  const activeBatchCount=(state.batches||[]).filter(b=>!b.doneAt).length;
  const nurturePendingJobs=(state.nurture?.jobs||[]).filter(j=>['armed','queued','running'].includes(j.status)).length;
  useEffect(()=>{const keyboard=e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();searchRef.current?.focus();}};document.addEventListener('keydown',keyboard);return()=>document.removeEventListener('keydown',keyboard)},[]);
  if(!loading&&!startupError)loaded.current=true;
  if(loading)return <div className="startup-panel"><div className="app-logo"><BrandMark size={38}/></div><h1>Nexora Studio</h1><p>AI 智能运营工作台 · 正在打开你的本机工作区…</p><span className="spinner"/></div>;
  if(startupError&&!loaded.current)return <div className="startup-panel"><div className="app-logo"><BrandMark size={38}/></div><h1>工作区暂时无法打开</h1><p>软件保留了原数据，没有创建空白数据库覆盖它。</p><pre>{startupError}</pre><div className="row"><Button variant="primary" onClick={refresh}>重新尝试</Button><Button icon="download" onClick={()=>run('diagnostics:export')}>导出诊断文件</Button></div></div>;
  const props={query,openModal:setModal,navigate};
  let view;
  switch(route){
    case'overview':view=<Overview {...props}/>;break;
    case'schedule':view=<ScheduleView {...props}/>;break;
    case'timeline':view=<ScheduleMatrixView {...props}/>;break;
    case'sheet-auto':view=<SheetAutomationView {...props}/>;break;
    case'page-factory':view=<PageFactoryView {...props}/>;break;
    case'batch-report':view=<BatchReportView {...props}/>;break;
    case'library':view=<LibraryView {...props}/>;break;
    case'pages':case'groups':view=<EntitiesView key={route} {...props} kind={route}/>;break;
    case'pools':view=<RelationsView {...props}/>;break;
    case'accounts':view=<AccountsView {...props}/>;break;
    case'muse-pool':view=<MusePoolView {...props}/>;break;
    case'nurture':case'nurture-console':view=<NurtureStudioView {...props} section="console"/>;break;
    case'nurture-library':view=<NurtureStudioView {...props} section="library"/>;break;
    case'nurture-queue':view=<NurtureStudioView {...props} section="queue"/>;break;
    case'nurture-settings':view=<NurtureStudioView {...props} section="settings"/>;break;
    case'backgrounds':view=<BackgroundsView {...props}/>;break;
    case'records':case'collect':view=<RecordsView key="records" {...props}/>;break;
    case'edit-overview':view=<EditOverviewView {...props}/>;break;
    case'analytics':view=<AnalyticsView {...props}/>;break;
    case'ai':view=<AIView {...props}/>;break;
    case'config':view=<ConfigView {...props} tabRequest={configTabRequest}/>;break;
    case'logs':view=<LogsView {...props}/>;break;
    default:view=<Overview {...props}/>;
  }
  return <div className={`app-shell ${collapsed?'sidebar-collapsed':''}`}>
    <aside className="sidebar"><div className="brand-block"><button className="brand-button" onClick={()=>navigate('overview')} aria-label="返回 Nexora Studio 工作区概览"><div className="app-logo"><BrandMark size={24}/></div><span className="brand-type"><strong>Nexora<span>Studio</span></strong><small>AI 智能运营工作台</small></span></button></div><nav className="side-nav" aria-label="主导航">{groups.map(group=><div className="nav-group" key={group.title}><div className="nav-group-title">{group.title}</div>{group.items.map(([id,icon,title])=>{
      if(id==='nurture'){
        return <div key="nurture" className={`nav-accordion ${nurtureMenuOpen?'open':''} ${isNurtureRoute?'has-active':''}`}>
          <button
            type="button"
            className={`nav-item nav-accordion-trigger ${isNurtureRoute&&(!nurtureMenuOpen||collapsed)?'active':''}`}
            aria-expanded={!collapsed&&nurtureMenuOpen}
            title={title}
            onClick={()=>{
              if(collapsed){navigate('nurture-console');return;}
              if(!nurtureMenuOpen){setNurtureMenuOpen(true);if(!isNurtureRoute)navigate('nurture-console');}
              else setNurtureMenuOpen(false);
            }}
          >
            <Icon name={icon} size={19}/>
            <span>{title}</span>
            <span className={`nav-accordion-chevron ${nurtureMenuOpen?'open':''}`}><Icon name="chevron" size={14}/></span>
          </button>
          {!collapsed&&nurtureMenuOpen&&<div className="nav-sublist" role="group" aria-label="个人号养号中心子菜单">
            {NURTURE_SUBITEMS.map(([subId,subKey,subTitle])=>{
              const subActive=(route==='nurture'&&subId==='nurture-console')||route===subId;
              const subCount=subKey==='console'?state.accounts.length:subKey==='library'?nurturePostsCount:subKey==='queue'?nurturePendingJobs:0;
              return <button key={subId} type="button" className={`nav-subitem ${subActive?'active':''}`} aria-current={subActive?'page':undefined} onClick={()=>navigate(subId)}>
                <span className="nav-subdot"/>
                <span>{subTitle}</span>
                {subCount>0&&<em>{subCount}</em>}
              </button>;
            })}
          </div>}
        </div>;
      }
      const isActive=route===id||(id==='records'&&route==='collect');
      const activeEditCount=id==='edit-overview'?(state.postEdits||[]).filter(e=>e&&['scheduled','queued','running'].includes(e.status)).length:0;
      return <button key={id} className={`nav-item ${isActive?'active':''}`} aria-current={isActive?'page':undefined} title={title} onClick={()=>navigate(id)}><Icon name={icon} size={19}/><span>{title}</span>{id==='schedule'&&state.jobs.some(j=>j.status==='needs_review')?<i className="nav-dot orange"/>:id==='edit-overview'&&activeEditCount>0?<em>{activeEditCount}</em>:id==='batch-report'&&activeBatchCount>0?<em>{activeBatchCount}</em>:id==='muse-pool'?(state.musePoolStatus?.enabled?(state.musePoolStatus?.summary?.readyCount>0?<em>{state.musePoolStatus.summary.readyCount}</em>:<i className="nav-dot orange" title="Muse 账号池已启用但暂无已登录账号"/>):null):id==='sheet-auto'?(Object.keys(state.sheetAutomation?.pausedAccounts||{}).length>0?<i className="nav-dot orange" title="有账号因限频或验证暂停建页"/>:state.sheetAutomation?.settings?.enabled?<i className="nav-dot" title="表格定时巡检运行中"/>:null):id==='config'&&hasNewUpdate?<i className="nav-dot" title={`发现新版本 V${updateStatus.latestVersion}`}/>:id==='library'&&state.posts.length>0?<em>{state.posts.length}</em>:id==='ai'?<em className="ai-new">AI</em>:null}</button>;
    })}</div>)}</nav><div className="sidebar-foot"><div className="workspace-avatar"><Icon name="lock" size={18}/></div><div><strong>我的本机工作区</strong><small><span className={`connection-dot ${startupError?'error':''}`}/>{info.desktop?'SQLite · 本地保存':'界面预览'}</small></div><button className="collapse-button" aria-label={collapsed?'展开侧栏':'收起侧栏'} onClick={()=>setCollapsed(!collapsed)}><Icon name="chevron" size={16}/></button></div></aside>
    <div className="app-main"><header className="topbar"><div className="breadcrumb"><span>我的工作区</span>{isNurtureRoute&&<><Icon name="chevron" size={13}/><span>个人号养号中心</span></>}<Icon name="chevron" size={13}/><strong>{activeTitle}</strong></div><span className="spacer"/><div className="global-search"><Icon name="search" size={16}/><input ref={searchRef} aria-label="搜索当前页面" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!searchable.includes(route))setRoute('library')}} placeholder={searchable.includes(route)?'搜索当前页面':'搜索内容，按 Enter'}/><kbd>⌘ K</kbd></div><button className={`task-button ${activeTasks.length?'busy':''}`} onClick={()=>setTaskPanel(true)} title="查看后台任务"><Icon name="clock" size={18}/><span>{activeTasks.length?`${activeTasks.length} 个任务`:'任务中心'}</span>{activeTasks.length>0&&<i/>}</button><div className="top-divider"/><Button icon="logs" variant="small ghost" onClick={()=>setModal({type:'errors'})}>错误终端</Button><Button icon="book" variant="small ghost" onClick={()=>run('docs:open')} title="打开 Nexora Studio 官方在线图文使用教程">使用教程</Button>{(hasNewUpdate||updateStatus?.status==='downloading')&&<button type="button" className={`update-pill ${updateStatus.status==='downloaded'?'ready':''}`} onClick={()=>setUpdateModalOpen(true)} title="打开更新弹窗"><Icon name="download" size={14}/><span>{updateStatus.status==='downloaded'?`新版 V${updateStatus.latestVersion} 待安装`:updateStatus.status==='downloading'?`更新下载 ${updateStatus.progressPercent||0}%`:`发现新版 V${updateStatus.latestVersion}`}</span></button>}<button type="button" className="version-badge version-badge-btn" onClick={openUpdateCenter} title="查看软件版本与在线更新">V{info.version||__MUSE_VERSION__}</button></header>
    <main className="main-scroll" id="main-content"><div className="main-content">{!info.desktop&&<div className="preview-note"><Icon name="eye" size={17}/><span>这是浏览器界面预览。请通过桌面程序打开，以使用本地保存、账号登录、发布和采集。</span></div>}{startupError&&<Note tone="warning">工作区刷新失败：{startupError}。请检查运行日志或重新刷新。</Note>}{view}<footer className="content-foot"><span>Nexora Studio<span className="foot-dot">·</span>智能发布 · 自动调度 · 素材管理 · 数据洞察</span><span>{pending?'正在处理操作…':info.desktop?'数据存于本机工作区':'前端预览'}<span className="foot-dot">·</span>{state.settings.timezone}</span></footer></div></main></div>
    <ModalRouter key={modal?`${modal.type}-${modal.entity?.id||modal.job?.id||modal.record?.id||modal.post?.id||modal.mode||modal.kind||'new'}`:'closed'} modal={modal} setModal={setModal}/>{updateModalOpen&&updateStatus&&<UpdatePromptModal status={updateStatus} currentVersion={updateStatus.currentVersion||info.version||__MUSE_VERSION__} onClose={()=>setUpdateModalOpen(false)} onOpenSettings={openUpdateCenter}/>}{taskPanel&&<Modal title="任务中心" description="这里显示账号、素材、发布与数据采集任务的真实进度。" onClose={()=>setTaskPanel(false)} wide>{queue&&<p className="muted">浏览器队列：运行中 {queue.running} / 等待中 {queue.waiting} / 已完成 {queue.completed}（上限 {queue.maxBrowsers} 个浏览器）</p>}<TaskProgress tasks={tasks}/></Modal>}
  </div>;
}

export default function App(){return <RenderBoundary><Workspace/></RenderBoundary>;}
