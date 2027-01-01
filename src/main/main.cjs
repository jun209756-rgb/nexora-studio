'use strict';
const {app,BrowserWindow,ipcMain,protocol,session,dialog,shell,clipboard,safeStorage,Menu,Tray,powerSaveBlocker,powerMonitor,nativeImage,Notification}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {openStore,atomicWriteFile,deleteJobRows,archiveJobRows}=require('./store.cjs');
const domainModule=require('./domain.cjs');
const {createDomain,replanJobTimes,applyReplannedTimes,planPageTimes,resolveDefaultPageInterval}=domainModule;
const {parseImport,commitImport,templateCSV,toCSV,templates,buildImportLogEntries,IMPORT_LOG_HEADER}=require('./imports.cjs');
const {createBackups}=require('./backups.cjs');
const {Vault}=require('./vault.cjs');
const {GoogleService,getGoogleAuthStatus,importServiceAccountFile,listServiceAccountsInDir,importOAuthTokenFile,clearServiceAccount,clearOAuth}=require('./google.cjs');
const {MediaService,sniff}=require('./media.cjs');
const {AIService}=require('./ai.cjs');
const {createBrowserService,profilePath,findChromeExecutable}=require('./browser.cjs');
const {defaultChromeUserDataDir,listChromeProfiles,importChromeProfileToAccount}=require('./chrome-profiles.cjs');
const {parseFacebookCookies}=require('./cookie-import.cjs');
const {scanCache,cleanOrphanedCache,clearAccountBrowserCache,measureAccountBrowserCache}=require('./cache-manager.cjs');
const {listProfileExtensions,syncExtensions}=require('./extension-sync.cjs');
const {createScheduler}=require('./scheduler.cjs');
const {createLogger}=require('./logger.cjs');
const {diagnosticText}=require('./diagnostics.cjs');
const {registerProtocol}=require('./protocol.cjs');
const {createImageTools}=require('./image-tools.cjs');
const {allowedURL,IMAGES}=require('./network.cjs');
const {normalizeZoomFactor, stepZoomFactor} = require('./zoom.cjs');
const schedulerPanel = require('./scheduler-panel.cjs');
const {createNurtureScheduler, parseNurturePostsImport, pickRandomNurturePost, normalizeNurtureState} = require('./nurture.cjs');
const {createSheetAutomation, pageCreateTemplateCSV, autoPostTemplateCSV} = require('./sheet-automation.cjs');
const {createPostEditScheduler} = require('./post-edits.cjs');
const {createMusePoolService} = require('./muse-pool.cjs');
const {createMuseMcpServer} = require('./muse-mcp-server.cjs');
const {inCollectRange} = require('./background-collect.cjs');
const {planBatchPosts, planOwnPostsBatch} = require('./batch-post.cjs');
const {summarizeBatch, buildReceiptRows, BUCKET_LABELS} = require('./batch-summary.cjs');
const {createUpdater, verifyAllowedGitHubUrl} = require('./updater.cjs');
const {classifyLocalMediaPath, importLocalMediaFiles} = require('./local-import.cjs');

const PICKER='https://proproller-5-post-background-picker.pages.dev/';
const OFFICIAL_DOCS_URL='https://jun209756-rgb.github.io/nexora-studio/';
const argv=process.argv.slice(1),arg=name=>argv.find(v=>v.startsWith(name+'='))?.slice(name.length+1)||'';
const smoke=argv.includes('--muse-smoke-test');
let smokeDir='',smokeReport='',smokeToken='',smokeOutputRoot='';
function isPathInsideDir(targetPath,baseDir){
  const target=path.resolve(String(targetPath||''));
  const base=path.resolve(String(baseDir||''));
  const rel=path.relative(process.platform==='win32'?base.toLowerCase():base,process.platform==='win32'?target.toLowerCase():target);
  return Boolean(rel)&&!rel.startsWith('..')&&!path.isAbsolute(rel);
}
if(smoke){
  smokeDir=arg('--muse-smoke-dir');smokeReport=arg('--muse-smoke-report');smokeToken=arg('--muse-smoke-token');
  if(!path.isAbsolute(smokeDir)||!path.isAbsolute(smokeReport)||!/^[A-Za-z0-9_-]{16,160}$/.test(smokeToken))throw Error('Invalid isolated smoke arguments');
  smokeDir=path.resolve(smokeDir);
  smokeReport=path.resolve(smokeReport);
  smokeOutputRoot=isPathInsideDir(path.dirname(smokeDir),os.tmpdir())?path.dirname(smokeDir):smokeDir;
  if(!smokeReport.toLowerCase().endsWith('.json')||!isPathInsideDir(smokeReport,smokeOutputRoot))throw Error('Invalid isolated smoke report path');
  fs.mkdirSync(smokeDir,{recursive:true});
}
// Data is writable independently of the installation folder, including a
// per-machine installation under Program Files. No localhost service exists.
const userData=smoke?smokeDir:path.join(process.platform==='win32'?(process.env.LOCALAPPDATA||app.getPath('appData')):app.getPath('appData'),'MusePublishV7');
app.setPath('userData',userData);
app.setPath('sessionData',path.join(userData,'session'));
try{app.setName('Nexora Studio');}catch{}
app.setAppUserModelId('com.musepublish.desktop.v7');
if(argv.includes('--muse-headless')){app.commandLine.appendSwitch('ozone-platform','headless');app.disableHardwareAcceleration();}
protocol.registerSchemesAsPrivileged([{scheme:'muse',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
const dataDir=path.join(userData,'data');
let vault,store,domain,media,google,ai,musePool,museMcp,browser,scheduler,nurtureScheduler,sheetAutomation,postEditScheduler,backups,imageTools,updater,mainWindow,pickerWindow,closing=false,restoring=false,changeTimer,autoUpdateTimer=null,autoUpdateInterval=null,autoCollectInterval=null,fatalShowing=false,tray=null,sleepBlockerId=null,trayTimer=null;
const AUTO_UPDATE_INITIAL_DELAY_MS=5000;
const AUTO_UPDATE_POLL_INTERVAL_MS=30*60*1000;
const operations=new Set();
const approvedServiceAccountFiles=new Set();
const approvedChromeUserDataDirs=new Set();
const stagedAccountImports=new Map();
const STAGED_IMPORT_TTL_MS=10*60*1000;
function stageAccountImport(text,sourceUrl=''){
  const now=Date.now();
  for(const [k,v] of stagedAccountImports)if(v.expiresAt<=now)stagedAccountImports.delete(k);
  while(stagedAccountImports.size>=5){const first=stagedAccountImports.keys().next().value;if(first!==undefined)stagedAccountImports.delete(first);}
  const token='imp_'+crypto.randomBytes(24).toString('hex');
  stagedAccountImports.set(token,{text:String(text||''),sourceUrl:String(sourceUrl||''),expiresAt:now+STAGED_IMPORT_TTL_MS});
  return token;
}
function peekStagedAccountImport(token){
  const key=String(token||'').trim();
  const entry=stagedAccountImports.get(key);
  if(!entry||entry.expiresAt<=Date.now()){stagedAccountImports.delete(key);throw Error('账号导入预览已过期，请重新读取表格或选择文件。');}
  return entry;
}
function consumeStagedAccountImport(token){
  const key=String(token||'').trim();
  const entry=stagedAccountImports.get(key);
  stagedAccountImports.delete(key);
  if(!entry||entry.expiresAt<=Date.now())throw Error('账号导入预览已过期，请重新读取表格或选择文件。');
  return entry;
}
const stagedCookieFiles=new Map();
function stageCookieFile(text,fileName=''){
  const now=Date.now();
  for(const [k,v] of stagedCookieFiles)if(v.expiresAt<=now)stagedCookieFiles.delete(k);
  while(stagedCookieFiles.size>=5){const first=stagedCookieFiles.keys().next().value;if(first!==undefined)stagedCookieFiles.delete(first);}
  const token='ck_'+crypto.randomBytes(24).toString('hex');
  stagedCookieFiles.set(token,{text:String(text||''),fileName:String(fileName||''),expiresAt:now+STAGED_IMPORT_TTL_MS});
  return token;
}
function consumeStagedCookieFile(token){
  const key=String(token||'').trim();
  const entry=stagedCookieFiles.get(key);
  stagedCookieFiles.delete(key);
  if(!entry||entry.expiresAt<=Date.now())throw Error('所选 Cookie 文件已过期，请重新选择文件或粘贴 Cookie。');
  return entry;
}
function hasUnsafeProtoKey(value,depth=0){
  if(depth>24||!value||typeof value!=='object')return false;
  if(Array.isArray(value))return value.some(v=>hasUnsafeProtoKey(v,depth+1));
  for(const key of Object.keys(value)){
    if(key==='__proto__'||key==='constructor'||key==='prototype')return true;
    if(hasUnsafeProtoKey(value[key],depth+1))return true;
  }
  return false;
}
function isGoogleSheetsUrl(value){
  try{const u=new URL(String(value||''));return u.protocol==='https:'&&u.hostname==='docs.google.com'&&u.pathname.startsWith('/spreadsheets')&&!u.username&&!u.password&&(!u.port||u.port==='443');}catch{return false;}
}
const logger=createLogger({directory:path.join(userData,'logs'),redact:value=>vault?vault.redact(value):String(value),version:(()=>{try{return app.getVersion();}catch{return '';}})()});
const allTasks=()=>[...(browser?.listTasks()||[]),...(media?.listTasks()||[])].sort((a,b)=>{const time=value=>{const t=Date.parse(value||'');return Number.isFinite(t)?t:-Infinity;};return time(b.created||b.updated||b.id)-time(a.created||a.updated||a.id);});
function notify(){if(closing||changeTimer)return;changeTimer=setTimeout(()=>{changeTimer=null;if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('muse:change',{revision:store?.read().revision||0});},80);changeTimer.unref?.();}
// V8.1.4: whole-app zoom is Electron-native — one `setZoomFactor` call
// scales the entire window (sidebar, top bar, text, cards, buttons,
// tables, modals). The persisted value is the single `zoomFactor`
// setting (0.6-1.75, step 0.05, default 1); the renderer never applies
// its own `body.style.zoom` on top of it (see src/renderer/ui.jsx).
function storedZoomFactor(){try{return normalizeZoomFactor(store?.read()?.settings?.zoomFactor ?? 1);}catch{return 1;}}
function applyZoomFactor(factor,{persist=false}={}){
  const next=normalizeZoomFactor(factor);
  if(mainWindow&&!mainWindow.isDestroyed()){try{mainWindow.webContents.setZoomFactor(next);}catch(error){logger.error('zoom apply',error);}}
  if(persist){try{domain.saveSettings({zoomFactor:next});}catch(error){logger.error('zoom persist',error);}}
  return next;
}
function busy(){return operations.size>0||allTasks().some(t=>['queued','running'].includes(t.status))||store.read().jobs.some(j=>j.status==='armed');}
async function operation(name,fn){const id=name+crypto.randomUUID();operations.add(id);try{return await fn();}finally{operations.delete(id);}}
function safeMessage(error){return logger.clean(error?.message||String(error)).slice(0,1200);}
function outputSafe(filename){
  const result=path.resolve(filename),canonical=value=>{let resolved;try{resolved=fs.realpathSync(value);}catch{try{resolved=path.join(fs.realpathSync(path.dirname(value)),path.basename(value));}catch{resolved=path.resolve(value);}}return process.platform==='win32'?resolved.toLowerCase():resolved;};
  const target=canonical(result);
  for(const dir of [userData,app.getAppPath(),path.dirname(process.execPath)]){const protectedPath=canonical(dir);const rel=path.relative(protectedPath,target);if(target===protectedPath||(!rel.startsWith('..')&&!path.isAbsolute(rel)))throw Error('请选择下载目录或其他备份文件夹，不能覆盖软件正在使用的数据与程序文件。');}
  return result;
}
const dateStamp=()=>new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
async function saveDialog(defaultPath,extensions){const result=await dialog.showSaveDialog(mainWindow,{defaultPath,filters:[{name:'文件',extensions}],properties:['showOverwriteConfirmation','createDirectory']});return result.canceled||!result.filePath?'':outputSafe(result.filePath);}
async function chooseDialog(extensions,title){const result=await dialog.showOpenDialog(mainWindow,{title,properties:['openFile'],filters:[{name:'支持的文件',extensions}]});return result.canceled?'':result.filePaths[0];}
async function chooseDirectoryDialog(title){const result=await dialog.showOpenDialog(mainWindow,{title,properties:['openDirectory']});return result.canceled?'':result.filePaths[0];}
function protectSize(file,limit){const stat=fs.statSync(file);if(!stat.isFile()||stat.size>limit)throw Error('文件不存在或超过允许大小');}
function assertKind(kind){if(!Object.hasOwn(templates,kind))throw Error('只支持专页、小组、账号、帖文库和背景图五类导入');}
function assertSender(event){
  if(!mainWindow||mainWindow.isDestroyed()||event.sender!==mainWindow.webContents||event.senderFrame!==mainWindow.webContents.mainFrame)throw Error('此页面无权访问本地数据');
  const url=new URL(event.senderFrame.url);if(url.protocol!=='muse:'||url.hostname!=='app'||url.pathname!=='/index.html')throw Error('此页面无权访问本地数据');
}
function trustedExternal(value){
  const u=new URL(String(value));const allowed=['facebook.com','fb.watch','google.com','googleusercontent.com','aistudio.google.com','console.cloud.google.com','console.groq.com','developers.facebook.com','proproller-5-post-background-picker.pages.dev','raz1ner.com'];
  if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443'||!allowed.some(host=>u.hostname===host||u.hostname.endsWith('.'+host)))throw Error('仅支持打开 Facebook、Google、AI 服务和背景图库的 HTTPS 页面');return u.href;
}
async function exportDiagnostics(){
  const filename=await saveDialog(path.join(app.getPath('downloads'),'NexoraStudio-diagnostics-'+dateStamp()+'.json'),['json']);if(!filename)return{canceled:true};
  const health=store?.health();
  // V8.1.6 集成补：诊断文件带上资源快照（实测内存 + 队列 + 存活 context
  // + 关闭残留），失败时记 null，不让诊断导出本身报错。
  let resourceSnapshot=null;try{resourceSnapshot=browser&&typeof browser.resourceSnapshot==='function'?browser.resourceSnapshot():null;}catch{resourceSnapshot=null;}
  const report={format:'MusePublishDiagnostics',version:app.getVersion(),created:new Date().toISOString(),runtime:{platform:process.platform,arch:process.arch,os:os.release(),electron:process.versions.electron,node:process.versions.node},storage:health?{ok:health.ok,revision:health.revision,databaseBytes:health.databaseBytes,counts:health.counts}:null,credentials:{available:vault?.available()||false,locked:vault?.locked||false},resources:{renderer:fs.existsSync(path.join(app.getAppPath(),'dist','renderer','index.html')),sqliteWasm:fs.existsSync(require.resolve('sql.js/dist/sql-wasm.wasm')),catalog:fs.existsSync(path.join(app.getAppPath(),'assets','background_catalog.json')),snapshot:resourceSnapshot},tasks:allTasks().map(t=>({type:t.type,status:t.status,total:t.total,completed:t.completed,message:logger.clean(t.message||'').slice(0,200),steps:(t.steps||[]).slice(-8).map(x=>({at:x.at,label:logger.clean(x.label||'').slice(0,130)}))})),jobs:store.read().jobs.filter(j=>j.error).map(j=>({id:j.id,status:j.status,page:j.page,target:j.target,error:logger.clean(j.error)})),terminal:diagnosticText({version:app.getVersion(),events:logger.recent(),tasks:allTasks(),jobs:store.read().jobs,logs:store.read().logs,resourceSnapshot},logger.clean),events:logger.recent(),note:'不包含数据库内容、账号密码、二步验证密钥、API Key、浏览器 Cookie 或图片视频。'};
  atomicWriteFile(filename,Buffer.from(JSON.stringify(report,null,2)));return{path:filename};
}
function rendererState(){
  const state=store.read();
  // File availability is measured at read time. A stale cache flag never
  // presents a deleted local file as successfully downloaded.
  const available=new Set(state.media.filter(m=>{try{return /^[a-f0-9]{64}\.[a-z0-9]{1,8}$/.test(m.file)&&m.file.startsWith(m.id+'.')&&fs.statSync(path.join(dataDir,'media',m.file)).isFile();}catch{return false;}}).map(m=>m.id));
  for(const p of state.posts){p.mediaAvailable=available.has(p.compositeMedia||p.mediaId);p.thumbAvailable=available.has(p.thumbMedia);}
  for(const j of state.jobs){j.mediaAvailable=available.has(j.assetComposite||j.assetMedia);j.thumbAvailable=available.has(j.assetThumbMedia);}
  if(state.nurture){
    for(const np of state.nurture.posts||[]){np.mediaAvailable=available.has(np.mediaId);np.thumbAvailable=available.has(np.thumbMedia);}
    for(const nj of state.nurture.jobs||[]){nj.mediaAvailable=available.has(nj.assetMedia);nj.thumbAvailable=available.has(nj.assetThumbMedia);}
  }
  state.nurtureStatus=(nurtureScheduler&&typeof nurtureScheduler.getStatus==='function')?nurtureScheduler.getStatus():null;
  state.sheetAutomationStatus=(sheetAutomation&&typeof sheetAutomation.getStatus==='function')?sheetAutomation.getStatus():null;
  state.musePoolStatus=(musePool&&typeof musePool.getSnapshot==='function')?musePool.getSnapshot():null;
  state.museMcpStatus=(museMcp&&typeof museMcp.getStatus==='function')?museMcp.getStatus({includeToken:false}):null;
  // V8.1.7: 调度器实时状态随 state 下发给渲染进程（复用已有的
  // store.subscribe / notify + bootstrap 5 秒刷新通道，不新建状态源）。
  state.schedulerStatus=schedulerStatusForState();
  return state;
}
function csvRecords(){const state=store.read();return state.records.map(r=>({id:r.id,page:state.pages.find(p=>p.id===r.page)?.name||r.page,pageId:r.page,target:r.target==='@page'?'专页主页':state.groups.find(g=>g.id===r.target)?.name||r.target,targetId:r.target,post:r.post,link:r.link,published:r.published,captured:r.captured,caption:r.contentSnapshot?.known?r.contentSnapshot.caption:'',zh:r.contentSnapshot?.known?r.contentSnapshot.zh:'',views:r.views??null,likes:r.likes,comments:r.comments,shares:r.shares,approximate:JSON.stringify(r.metricApproximate||{}),source:r.source||''}));}

async function restoreFrom(p,legacy=false){
  if(busy())throw Error('请先暂停已启动的排帖，并等待登录、采集、素材和 AI 任务完成，再恢复数据。');
  const file=await chooseDialog(legacy?['sqlite3','sqlite','db','json']:['musebackup','fbbackup','sqlite3','db','json'],legacy?'导入 V6 数据，原文件会保留':'恢复备份，替换当前工作区');if(!file)return{canceled:true};
  if(restoring||busy())throw Error('已有恢复操作或任务正在执行，请结束后再恢复。');
  restoring=true;
  try{
    for(const account of store.read().accounts)await browser.closeAccount(account.id);
    const result=legacy?await backups.importLegacy(file):await backups.importFrom(file,{password:String(p.password||'')});
    notify();return result;
  }finally{restoring=false;}
}
function schedulePageAvatars(ids) {
  try {
    const keys = vault.getKeys();
    const allowed = [...new Set(ids || [])].filter(id => keys.pagePicture || keys.appToken || keys.meta?.[id]);
    if (!allowed.length) {
      // 公开专页无 Token 也可读取，始终尝试一次后台同步。
      const fallback = [...new Set(ids || [])].filter(id => /^\d+$/.test(String(id || '')));
      if (!fallback.length) return;
      setImmediate(() => operation('auto-page-avatars', () => media.syncAvatars(fallback, 'pages'))
        .then(notify).catch(error => logger.error('automatic page avatars', error)));
      return;
    }
    setImmediate(() => operation('auto-page-avatars', () => media.syncAvatars(allowed, 'pages'))
      .then(notify).catch(error => logger.error('automatic page avatars', error)));
  } catch (error) { logger.error('page avatar credentials', error); }
}
function scheduleAccountAvatars(ids) {
  try {
    const accounts = store.read().accounts || [];
    const targetIds = [...new Set(ids || accounts.map(a => a.id))].filter(id => {
      const a = accounts.find(x => x.id === id);
      return a && (Boolean(a.avatarUrl) || /^\d{1,30}$/.test(String(a.fbid || '').trim()));
    });
    if (!targetIds.length) return;
    setImmediate(() => operation('auto-account-avatars', () => media.syncAvatars(targetIds, 'accounts', {allowAccountTokens: true}))
      .then(notify).catch(error => logger.error('automatic account avatars', error)));
  } catch (error) { logger.error('account avatar sync', error); }
}
function schedulePostBackgrounds(bgIds) {
  try {
    const existing = new Set((store.read().backgrounds || []).map(b => String(b.id || '')));
    const todo = [...new Set((bgIds || []).map(x => String(x || '').trim()).filter(id => /^\d{5,30}$/.test(id) && !existing.has(id)))];
    if (!todo.length) return;
    setImmediate(async () => {
      for (const id of todo.slice(0, 30)) {
        try { await operation('auto-bg-resolve', () => media.resolveBackground(id)); } catch {}
      }
      notify();
    });
  } catch (error) { logger.error('auto post backgrounds', error); }
}
function schedulerEmit(message) {
  // The scheduler's waiting/error text used to be dropped by notify(),
  // which only sends a revision number. Keep it visible in the log view.
  if (message?.waiting || message?.error) {
    try { store.update('调度器提示', s => { s.logs.unshift({id: 'log_' + crypto.randomUUID(), time: new Date().toISOString(), level: message.error ? 'error' : 'info', text: String(message.waiting || message.error).slice(0, 280)}); s.logs = s.logs.slice(0, 300); }); } catch {}
  }
  notify();
}
function schedulerStatusForState() {
  // 调度器实时状态：优先用 scheduler.getStatus()（含 lastTickAt /
  // nextTickAt / dueCount / overdueCount），缺失时按设置与任务列表
  // 本地推导；任何一步失败都不让 bootstrap 崩溃。
  try {
    const s = store.read();
    const live = (scheduler && typeof scheduler.getStatus === 'function') ? scheduler.getStatus() : null;
    const queue = (browser && typeof browser.queueStatus === 'function') ? browser.queueStatus() : null;
    return schedulerPanel.deriveSchedulerStatus({jobs: s.jobs, settings: s.settings, queue, scheduler: live, nowMs: Date.now(), pages: s.pages, bindings: s.bindings});
  } catch (error) {
    logger.error('scheduler status', error);
    return schedulerPanel.deriveSchedulerStatus({jobs: [], settings: {}, queue: null, scheduler: null, nowMs: Date.now()});
  }
}
// V8.1.7 系统托盘与后台运行。托盘初始化失败只记日志，绝不拖垮启动；
// 本机是 Linux 无显示器，无法点按验证，所以所有 Electron 托盘 /
// 防休眠 / 自启调用都包在 try/catch 里，失败即降级为无托盘运行。
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } catch (error) { logger.error('tray show window', error); }
}
function toggleSchedulerEnabled() {
  try {
    const current = store.read().settings?.schedulerEnabled !== false;
    const saved = domain.saveSettings({schedulerEnabled: !current});
    if (scheduler && typeof scheduler.setEnabled === 'function') {
      try { scheduler.setEnabled(saved.schedulerEnabled !== false); } catch (error) { logger.error('scheduler toggle', error); }
    }
    updateTray();
    evaluateSleepBlocker();
    notify();
    return {schedulerEnabled: saved.schedulerEnabled !== false};
  } catch (error) {
    logger.error('scheduler toggle', error);
    throw error;
  }
}
function handleTrayAction(action) {
  if (action === 'show') showMainWindow();
  else if (action === 'toggle-scheduler') { try { toggleSchedulerEnabled(); } catch (error) { logger.error('tray toggle', error); } }
  else if (action === 'quit') void shutdown(0);
}
function trayIconImage() {
  try {
    const image = nativeImage.createFromPath(path.join(app.getAppPath(), 'assets', 'app.png'));
    if (!image || image.isEmpty()) return null;
    // 托盘图标用 16px（Windows 托盘尺寸）；复用现有 app.png，不新画图。
    return image.resize({width: 16, height: 16, quality: 'best'});
  } catch (error) {
    logger.error('tray icon', error);
    return null;
  }
}
function updateTray() {
  if (!tray) return;
  try {
    if (typeof tray.isDestroyed === 'function' && tray.isDestroyed()) return;
    const status = schedulerStatusForState();
    const menu = schedulerPanel.buildTrayMenu({status, nextJob: status.nextJob, pendingCount: status.counts.pending, timezone: status.timezone, nowMs: status.nowMs});
    tray.setToolTip(menu.tooltip.slice(0, 127));
    tray.setContextMenu(Menu.buildFromTemplate(menu.items.map(item => item.separator ? {type: 'separator'} : {label: item.label, enabled: item.enabled !== false, click: () => handleTrayAction(item.action)})));
  } catch (error) { logger.error('tray update', error); }
}
function createTray() {
  if (tray) return;
  try {
    const icon = trayIconImage();
    if (!icon || icon.isEmpty()) { logger.warn('tray icon', '托盘图标不可用，已跳过托盘创建'); return; }
    tray = new Tray(icon);
    tray.setToolTip('Nexora Studio · AI 智能运营工作台');
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    updateTray();
  } catch (error) {
    logger.error('tray init', error);
    tray = null;
  }
}
function applyLoginItem(settings) {
  // Windows 开机自动启动（配置中心开关，默认关闭）。只在 Windows /
  // macOS 上调用；Linux 上 setLoginItemSettings 无意义，直接跳过。
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try { app.setLoginItemSettings({openAtLogin: settings?.openAtLogin === true}); }
  catch (error) { logger.error('login item', error); }
}
function evaluateSleepBlocker() {
  // 防休眠：开关开启且存在待执行任务时持有 'prevent-app-suspension'
  // blocker（只防自动休眠，不锁显示器）；没有待执行任务时释放。
  // 每次 store 变化与设置保存后都重新评估；失败只记日志。
  try {
    const s = store.read();
    const hold = schedulerPanel.shouldPreventSleep({settings: s.settings, jobs: s.jobs});
    if (hold && sleepBlockerId == null) sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    else if (!hold && sleepBlockerId != null) { try { powerSaveBlocker.stop(sleepBlockerId); } catch {} sleepBlockerId = null; }
  } catch (error) { logger.error('sleep blocker', error); }
}
// V8.1.68 批量发帖：规划（预览不写库）与批次完成提醒。
function planForBatch(p){
  const raw=Number(p?.startDelayMinutes);
  const delay=Number.isFinite(raw)?Math.min(1440,Math.max(0,Math.trunc(raw))):3;
  let startAtMs=Date.now()+delay*60000,startClamped=false;
  if(typeof p?.startAtISO==='string'&&p.startAtISO){
    const t=Date.parse(p.startAtISO);
    if(Number.isFinite(t)){const floor=Date.now()+20000;if(t<floor){startAtMs=floor;startClamped=true;}else startAtMs=t;}
  }
  const opts={...(p||{}),startAtMs};
  const plan=Array.isArray(p?.items)?planOwnPostsBatch(store.read(),opts):planBatchPosts(store.read(),opts);
  if(startClamped)plan.warnings.unshift('你指定的发布时间已经过去，已改为马上开始（约 20 秒后）。');
  return plan;
}
let batchWatchTimer=null;
function scheduleBatchWatch(){
  if(batchWatchTimer||closing||smoke)return;
  batchWatchTimer=setTimeout(()=>{batchWatchTimer=null;try{checkBatchCompletion();}catch(error){logger.error('batch watch',error);}},2500);
  batchWatchTimer.unref?.();
}
function checkBatchCompletion(){
  if(!store||closing)return;
  const s=store.read();
  const open=(s.batches||[]).filter(b=>!b.doneAt);
  if(!open.length)return;
  const finished=open.map(b=>({b,sum:summarizeBatch(s.jobs,b.id)})).filter(x=>x.sum.total>0&&x.sum.done);
  if(!finished.length)return;
  store.update('批量发帖批次完成：'+finished.map(f=>`${f.b.label} 已发布 ${f.sum.posted}/${f.sum.total}${f.sum.attention?`，${f.sum.attention} 条需处理`:''}`).join('；').slice(0,200),st=>{
    for(const f of finished){const row=st.batches.find(x=>x.id===f.b.id);if(row){row.doneAt=new Date().toISOString();row.summary={posted:f.sum.posted,total:f.sum.total,failed:f.sum.failed,review:f.sum.review,paused:f.sum.paused};}}
  });
  for(const {b,sum} of finished){
    try{
      if(Notification.isSupported()){
        const n=new Notification({title:'批量发帖已完成',body:`「${b.label}」已发布 ${sum.posted} / ${sum.total}${sum.attention?`，${sum.attention} 条需要你处理`:'，全部成功'}`});
        n.on('click',()=>showMainWindow());
        n.show();
      }
    }catch(error){logger.error('batch notification',error);}
  }
}
async function dispatch(method,p){
  if(closing)throw Error('软件正在退出');
  if(restoring&&!['bootstrap','tasks:list','diagnostics:export'].includes(method))throw Error('正在恢复工作区，请稍后再操作');
  switch(method){
    case 'bootstrap':return{state:rendererState(),secretStatus:vault.status(store.read().settings?.keyRotationDays),tasks:allTasks(),queue:browser?.queueStatus()||null,runtimeLogs:logger.recent(),updateStatus:updater?.getState()||null,info:{version:app.getVersion(),dataPath:dataDir,docsUrl:OFFICIAL_DOCS_URL,platform:process.platform,desktop:true}};
    case 'entity:save':{const saved=domain.saveEntity(p.kind,p.entity);if(p.kind==='pages')schedulePageAvatars([saved.id]);if(p.kind==='accounts')scheduleAccountAvatars([saved.id]);if(p.kind==='posts'&&saved.bgId)schedulePostBackgrounds([saved.bgId]);return saved;}
    case 'entity:delete':{
      if(p.kind==='accounts'&&allTasks().some(t=>['queued','running'].includes(t.status)&&(t.accountId===p.id||t.accountIds?.includes(p.id))))throw Error('请先停止此账号的任务');
      if(p.kind==='accounts'){try{await browser.closeAccount(p.id);}catch{}}
      const result=domain.deleteEntity(p.kind,p.id,{force:p.force===true});
      if(p.kind==='accounts'){try{const secrets=vault.readAll();if(secrets.accounts[p.id]){delete secrets.accounts[p.id];vault.replaceAll(secrets);}}catch(error){logger.error('credential cleanup',error);result.notice='资料已删除；凭据清理未完成，请检查凭据库状态。';}}
      return result;
    }
    case 'accounts:reorder':return domain.reorderAccounts(p.ids);
    case 'groups:reorder':return domain.reorderGroups(p.ids);
    case 'settings:save':{const saved=domain.saveSettings(p.patch);applyZoomFactor(saved.zoomFactor);
      // V8.1.7: 调度器总开关改后立即生效, 不重启。开启后立即 tick 一次;
      // 关闭后 tick 跳过派发 (getStatus 报 paused)。
      if(p.patch&&Object.hasOwn(p.patch,'schedulerEnabled')&&scheduler&&typeof scheduler.setEnabled==='function'){try{scheduler.setEnabled(saved.schedulerEnabled!==false);}catch(error){logger.error('scheduler toggle',error);}}
      // V8.1.53: “显示真实 Edge / Chrome 浏览器操作窗口”切换后立即回收旧模式的空闲窗口，
      // 防止之前后台无头启动的窗口残留导致重新开启后仍看不到真实浏览器。
      if(p.patch&&Object.hasOwn(p.patch,'showBrowserWindow')&&browser&&typeof browser.syncBrowserVisibility==='function'){browser.syncBrowserVisibility(saved.showBrowserWindow!==false).catch(error=>{logger.error('browser visibility sync',error);});}
      // V8.1.7: 托盘 / 自启 / 防休眠改后立即生效，不重启。
      applyLoginItem(saved);evaluateSleepBlocker();updateTray();
      return saved;}
    case 'zoom:set':return{zoomFactor:applyZoomFactor(p.factor,{persist:true})};
    case 'zoom:step':return{zoomFactor:applyZoomFactor(stepZoomFactor(storedZoomFactor(),Number(p.direction)>=0?1:-1),{persist:true})};
    case 'zoom:reset':return{zoomFactor:applyZoomFactor(1,{persist:true})};
    case 'pool:set':return domain.setPool(p.page,p.groupIds);
    case 'bindings:set':return domain.setBindings(p.page,p.accountIds);
    case 'groups:manage':return domain.manageGroup(p||{});
    case 'entities:assign-group':return domain.assignGroup(p||{});
    case 'posts:set-flags':return domain.setPostFlags(p||{});
    case 'posts:set-pinned-comment':return domain.setPostPinnedComment(p||{});
    case 'post-edits:create':return postEditScheduler.createEdits(p||{});
    case 'post-edits:update':return postEditScheduler.updateEdit(p||{});
    case 'post-edits:cancel':return postEditScheduler.cancelEdit(p.id);
    case 'post-edits:run-now':return postEditScheduler.runNow(p.id);
    case 'post-edits:delete':return postEditScheduler.deleteEdit(p.id);
    case 'post-edits:auto-config:save':return postEditScheduler.saveAutoEditConfig(p||{});
    case 'post-edits:auto-schedule':return postEditScheduler.scheduleAutoEditsForRecords(p||{});
    case 'muse-pool:status':return musePool.getSnapshot();
    case 'muse-pool:config:save':return musePool.saveConfig(p||{});
    case 'muse-pool:account:save':return musePool.saveAccount(p||{});
    case 'muse-pool:account:delete':return musePool.deleteAccount(p.id);
    case 'muse-pool:account:login':return musePool.openLoginWindow(p.id);
    case 'muse-pool:account:show':return musePool.showAccountWindow(p.id);
    case 'muse-pool:account:test':return musePool.testAccount(p.id);
    case 'muse-pool:logs:clear':return musePool.clearLogs();
    case 'muse-pool:start-all':return musePool.startAllEnabled();
    case 'muse-mcp:status':return museMcp.getStatus({includeToken:true});
    case 'muse-mcp:start':{
      const patch={mcpEnabled:true};
      if(p.tunnelMode)patch.mcpTunnelMode=String(p.tunnelMode);
      if(p.port!==undefined)patch.mcpPort=Number(p.port);
      if(p.fixedPublicUrl!==undefined)patch.mcpFixedPublicUrl=String(p.fixedPublicUrl||'');
      musePool.saveConfig(patch);
      const cur=store.read().musePool||{};
      const st=await museMcp.start({port:cur.mcpPort||19480,tunnelMode:cur.mcpTunnelMode||'quick',fixedPublicUrl:cur.mcpFixedPublicUrl||'',startTunnel:true});
      notify();
      return st;
    }
    case 'muse-mcp:stop':{
      musePool.saveConfig({mcpEnabled:false});
      const st=await museMcp.stop();
      notify();
      return st;
    }
    case 'muse-mcp:regen-token':{const st=museMcp.regenerateToken();notify();return st;}
    case 'muse-mcp:refresh-tunnel':{
      const cur=store.read().musePool||{};
      const st=await museMcp.refreshTunnel({mode:p.tunnelMode||cur.mcpTunnelMode||'quick',fixedPublicUrl:p.fixedPublicUrl!==undefined?String(p.fixedPublicUrl||''):(cur.mcpFixedPublicUrl||'')});
      notify();
      return st;
    }
    case 'muse-mcp:clear-grace':{const st=museMcp.clearGraceTokens();notify();return st;}
    case 'muse-mcp:save-tunnel-token':{const st=museMcp.saveTunnelToken(p.tunnelToken||'');notify();return st;}
    case 'muse-mcp:download-cloudflared':{const res=await museMcp.downloadCloudflared();notify();return res;}
    case 'import:preview':{
      assertKind(p.kind);
      const skipLogged=p.skipLogged!==false;
      let rawText=p.text;
      if(p.kind==='accounts'&&typeof p.importToken==='string'&&p.importToken.trim()){
        rawText=peekStagedAccountImport(p.importToken).text;
      }
      const parsed=parseImport(p.kind,rawText,{skipLogged});
      if(parsed&&Object.hasOwn(parsed,'accountSecrets'))delete parsed.accountSecrets;
      return parsed;
    }
    case 'import:commit':return (async()=>{
      assertKind(p.kind);
      const skipLogged=p.skipLogged!==false;
      let rawText=p.text,effectiveSourceUrl=p.sourceUrl;
      if(p.kind==='accounts'&&typeof p.importToken==='string'&&p.importToken.trim()){
        const staged=consumeStagedAccountImport(p.importToken);
        rawText=staged.text;
        if(!effectiveSourceUrl&&staged.sourceUrl)effectiveSourceUrl=staged.sourceUrl;
      }
      const parsed=parseImport(p.kind,rawText,{skipLogged});
      // V8.1.24 / V8.1.60: 从 Google 表格读取的导入，把每行成功/失败结果写回“导入日志”列（已跳过行保留原日志不覆盖）。
      const wantSheetLog=p.writeSheetLog===true&&isGoogleSheetsUrl(effectiveSourceUrl);
      const logStamp=(()=>{try{return new Intl.DateTimeFormat('zh-CN',{timeZone:store.read().settings.timezone||'UTC',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date()).replace(/\//g,'-');}catch{return new Date().toISOString().slice(0,16).replace('T',' ');}})();
      const kindLabel={pages:'专页',groups:'小组',accounts:'账号',posts:'帖文库',backgrounds:'背景图库'}[p.kind]||p.kind;
      const writeLog=async(extra)=>{
        const entries=buildImportLogEntries({parsed,stamp:logStamp,...extra});
        if(!wantSheetLog)return {sheetLog:null,entries};
        if(!entries.length)return {sheetLog:{ok:true,rows:0,message:'所有行均已跳过，表格历史导入日志保持不变'},entries};
        try{
          const r=await google.writeImportLog(String(effectiveSourceUrl).trim(),{headers:parsed.headers||[],entries,header:IMPORT_LOG_HEADER});
          if(!r.ok)logger.info('导入日志未写回表格',JSON.stringify({kind:p.kind,message:r.message}));
          return {sheetLog:r,entries};
        }catch(error){
          logger.error('导入日志写回失败',error);
          return {sheetLog:{ok:false,message:String(error?.message||error)},entries};
        }
      };
      let saved;
      try{saved=commitImport(domain,p.kind,parsed,{allowPartial:true});}
      catch(error){await writeLog({error:String(error?.message||error)});throw error;}
      let secretsSaved=0,cookiesSaved=0;
      if(p.kind==='accounts'&&Array.isArray(parsed.accountSecrets)&&parsed.accountSecrets.length){
        const savedByOrigIdx=new Map();
        const committedIndices=Array.isArray(saved.committedIndices)?saved.committedIndices:(saved.rows||[]).map((_,idx)=>idx);
        committedIndices.forEach((origIdx,savedPos)=>{if(saved.rows?.[savedPos])savedByOrigIdx.set(origIdx,saved.rows[savedPos]);});
        const cookieMetaUpdates=[];
        for(const sec of parsed.accountSecrets){
          const target=savedByOrigIdx.get(sec.index);
          if(!target?.id)continue;
          const patch={};
          if(sec.password)patch.password=sec.password;
          if(sec.totp)patch.totp=sec.totp;
          if(sec.cookie)patch.cookies=sec.cookie;
          if(!patch.password&&!patch.totp&&!patch.cookies)continue;
          try{
            vault.saveAccount(target.id,patch);
            secretsSaved++;
            if(patch.cookies){
              cookiesSaved++;
              cookieMetaUpdates.push({id:target.id,seedHash:crypto.createHash('sha256').update(patch.cookies).digest('hex').slice(0,32)});
            }
          }catch(error){logger.error('import account secret',error);}
        }
        if(cookieMetaUpdates.length){
          const nowIso=new Date().toISOString();
          try{
            store.update('登记表格导入的登录会话',s=>{
              for(const u of cookieMetaUpdates){
                const acc=s.accounts.find(a=>a.id===u.id);
                if(!acc)continue;
                acc.sessionSeedHash=u.seedHash;
                acc.sessionImportedAt=nowIso;
              }
            });
          }catch(error){logger.error('import account cookie meta',error);}
        }
        if(secretsSaved)notify();
      }
      if(effectiveSourceUrl&&typeof effectiveSourceUrl==='string'&&effectiveSourceUrl.trim()){
        try{store.update('保存表格来源',s=>{s.sources[p.kind]={url:effectiveSourceUrl.trim(),lastFetched:new Date().toISOString()};});}catch{}
      }
      if(p.kind==='pages'&&saved.rows?.length)schedulePageAvatars(store.read().pages.map(x=>x.id));
      if(p.kind==='accounts'&&saved.rows?.length)scheduleAccountAvatars((saved.rows||[]).map(x=>x.id));
      if(p.kind==='posts'&&saved.rows?.length)schedulePostBackgrounds((saved.rows||[]).map(x=>x.bgId));
      const {sheetLog,entries:logEntries}=await writeLog({saved});
      // V8.1.60: 持久化一条可读的导入日志汇总到工作区运行日志，便于随时回顾
      try{
        const parts=[`📋 ${kindLabel}导入完成：✅ 新增 ${saved.addedCount||0} 条`];
        if(saved.reusedCount)parts.push(`🔄 更新 ${saved.reusedCount} 条`);
        if(saved.skippedCount)parts.push(`⏭️ 跳过已有导入日志 ${saved.skippedCount} 条`);
        if(saved.failedCount){
          const errSnip=(saved.rowErrors||[]).slice(0,3).map(e=>`${e.emoji||'❌'} 第${e.sheetRow||e.row}行:${String(e.message||'').slice(0,60)}`).join('；');
          parts.push(`❌ 失败 ${saved.failedCount} 条（${errSnip}${saved.failedCount>3?'…':''}）`);
        }
        if(sheetLog?.message)parts.push(`📝 表格回写：${sheetLog.message}`);
        store.update('记录导入日志',s=>{
          s.logs.unshift({id:'log_'+crypto.randomUUID(),time:new Date().toISOString(),level:saved.failedCount?'warn':'info',category:'import',text:parts.join(' · ')});
          s.logs=s.logs.slice(0,500);
        });
      }catch{}
      return {...saved,secretsSaved,cookiesSaved,sheetLog,logEntries,skippedRows:parsed.skippedRows||[]};
    })();
    case 'import:sheet':return operation('sheet',async()=>{
      assertKind(p.kind);
      const skipLogged=p.skipLogged!==false;
      const fetched=await google.sheetCSVWithMeta(p.url);
      const text=fetched.text,preview=parseImport(p.kind,text,{skipLogged});
      store.update('保存表格来源',s=>{s.sources[p.kind]={url:String(p.url),lastFetched:new Date().toISOString()};});
      if(p.preview===false){
        const logStamp=(()=>{try{return new Intl.DateTimeFormat('zh-CN',{timeZone:store.read().settings.timezone||'UTC',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date()).replace(/\//g,'-');}catch{return new Date().toISOString().slice(0,16).replace('T',' ');}})();
        let result;
        try{result=commitImport(domain,p.kind,preview,{allowPartial:true});}
        catch(error){
          try{await google.writeImportLog(String(p.url),{headers:preview.headers||[],entries:buildImportLogEntries({parsed:preview,stamp:logStamp,error:String(error?.message||error)}),header:IMPORT_LOG_HEADER});}catch{}
          throw error;
        }
        let secretsSaved=0,cookiesSaved=0;
        if(p.kind==='accounts'&&Array.isArray(preview.accountSecrets)&&preview.accountSecrets.length){
          const savedByOrigIdx=new Map();
          const committedIndices=Array.isArray(result.committedIndices)?result.committedIndices:(result.rows||[]).map((_,idx)=>idx);
          committedIndices.forEach((origIdx,savedPos)=>{if(result.rows?.[savedPos])savedByOrigIdx.set(origIdx,result.rows[savedPos]);});
          const cookieMetaUpdates=[];
          for(const sec of preview.accountSecrets){
            const target=savedByOrigIdx.get(sec.index);
            if(!target?.id)continue;
            const patch={};
            if(sec.password)patch.password=sec.password;
            if(sec.totp)patch.totp=sec.totp;
            if(sec.cookie)patch.cookies=sec.cookie;
            if(!patch.password&&!patch.totp&&!patch.cookies)continue;
            try{
              vault.saveAccount(target.id,patch);
              secretsSaved++;
              if(patch.cookies){
                cookiesSaved++;
                cookieMetaUpdates.push({id:target.id,seedHash:crypto.createHash('sha256').update(patch.cookies).digest('hex').slice(0,32)});
              }
            }catch(error){logger.error('import account secret',error);}
          }
          if(cookieMetaUpdates.length){
            const nowIso=new Date().toISOString();
            try{
              store.update('登记表格导入的登录会话',s=>{
                for(const u of cookieMetaUpdates){
                  const acc=s.accounts.find(a=>a.id===u.id);
                  if(!acc)continue;
                  acc.sessionSeedHash=u.seedHash;
                  acc.sessionImportedAt=nowIso;
                }
              });
            }catch(error){logger.error('import account cookie meta',error);}
          }
          if(secretsSaved)notify();
        }
        if(p.kind==='pages'&&result.rows?.length)schedulePageAvatars(store.read().pages.map(x=>x.id));
        if(p.kind==='accounts'&&result.rows?.length)scheduleAccountAvatars((result.rows||[]).map(x=>x.id));
        if(p.kind==='posts'&&result.rows?.length)schedulePostBackgrounds((result.rows||[]).map(x=>x.bgId));
        const logEntries=buildImportLogEntries({parsed:preview,saved:result,stamp:logStamp});
        let sheetLog=null;
        if(logEntries.length){
          try{sheetLog=await google.writeImportLog(String(p.url),{headers:preview.headers||[],entries:logEntries,header:IMPORT_LOG_HEADER});}catch(error){sheetLog={ok:false,message:String(error?.message||error)};}
        }else{
          sheetLog={ok:true,rows:0,message:'所有行均已跳过，表格历史导入日志保持不变'};
        }
        return{...result,secretsSaved,cookiesSaved,sheetLog,logEntries,skippedRows:preview.skippedRows||[],sheetWarning:fetched.warning||'',enableUrl:fetched.enableUrl||'',text:p.kind==='accounts'?'':text};
      }
      const safePreview={...preview,sheetWarning:fetched.warning||'',enableUrl:fetched.enableUrl||'',via:fetched.via||''};
      if(Object.hasOwn(safePreview,'accountSecrets'))delete safePreview.accountSecrets;
      if(p.kind==='accounts'){
        const importToken=stageAccountImport(text,String(p.url||''));
        return{...safePreview,importToken,secretsStaged:true,text:''};
      }
      return{...safePreview,text};
    });
    case 'import:choose':{
      assertKind(p.kind);const skipLogged=p.skipLogged!==false;const file=await chooseDialog(['csv','tsv','txt'],'选择 UTF-8 CSV 或 TSV 文件');if(!file)return{canceled:true};protectSize(file,32*1024*1024);let text=fs.readFileSync(file);if(text[0]===255&&text[1]===254)text=text.subarray(2).toString('utf16le');else text=text.toString('utf8');
      if(p.kind==='accounts'){
        const parsed=parseImport('accounts',text,{skipLogged});
        const safePreview={...parsed};
        if(Object.hasOwn(safePreview,'accountSecrets'))delete safePreview.accountSecrets;
        const importToken=stageAccountImport(text,'');
        return{...safePreview,importToken,secretsStaged:true,text:''};
      }
      return{text};
    }
    case 'template:save':{assertKind(p.kind);const file=await saveDialog(path.join(app.getPath('downloads'),'NexoraStudio-'+p.kind+'.csv'),['csv']);if(!file)return{canceled:true};atomicWriteFile(file,Buffer.from(templateCSV(p.kind)));return{path:file};}
    case 'jobs:create':return domain.createJobs(p);
    case 'jobs:update':return domain.updateJob(p.id,p.patch);
    case 'jobs:run':return scheduler.start(p.ids);
    case 'jobs:run-now':return scheduler.startNow(p.ids,p.intervalMinutes,{bypassInterval:p.bypassInterval===true});
    // V8.1.7: 调度器状态与历史任务激活。preview 只算不写, activate 须
    // 用户在界面确认后才调用; 两者都不碰待核查 / 已提交过的任务。
    // scheduler:status 返回面板派生形状 (schedulerStatusForState, 与
    // bootstrap 下发的 state.schedulerStatus 同源), 不是原始 getStatus。
    case 'scheduler:status':return schedulerStatusForState();
    case 'jobs:preview-activation':return domain.previewActivation();
    case 'jobs:activate-legacy':return domain.activateLegacy(p||{});
    // V8.1.6 集成补：排帖弹窗的预计时间预览通道。pages 与待创建的
    // 发布位置一一对应（同一专页重复出现即同一专页多条任务），按
    // planPageTimes 展开，撞已有排帖自动顺延；只算不写。
    case 'jobs:preview-times':{
      const pages=Array.isArray(p.pages)?p.pages.map(x=>String(x)): [];
      if(!pages.length)throw Error('请先选择发布位置。');
      const startAt=p.startAt||p.startTime;
      const s=store.read();
      const existingByPage=new Map();
      for(const j of s.jobs){if(j.status==='canceled'||j.status==='posted')continue;const ms=Date.parse(j.time);if(!Number.isFinite(ms))continue;const key=String(j.page);if(!existingByPage.has(key))existingByPage.set(key,new Set());existingByPage.get(key).add(ms);}
      const interval=Number.isFinite(Number(p.intervalMinutes))?Number(p.intervalMinutes):(typeof resolveDefaultPageInterval==='function'?resolveDefaultPageInterval(s.settings):15);
      return {times:planPageTimes({pages,startAt,intervalMinutes:interval,existingTimesByPage:existingByPage})};
    }
    case 'jobs:stop':return scheduler.pause(p.ids);
    // V8.1.7: 托盘菜单的暂停 / 恢复调度：翻转 schedulerEnabled 总开关，
    // 与配置中心是同一个键；改后立即生效，不重启。
    case 'scheduler:toggle-enabled':return toggleSchedulerEnabled();
    case 'jobs:prepare':return browser.prepare(p.id,{submit:false});
    case 'jobs:recover-link':return browser.recoverLink(p.id);
    case 'jobs:recheck-link':{const recheck=domain.beginRecheck(p.id);if(recheck?.reconciled)return{reconciled:true,message:'该任务已有发布记录，已自动恢复为已发布状态'};try{return browser.recheckLink(p.id);}catch(e){try{domain.failRecheck(p.id,'重新核查未能排队，未重发。');}catch{}throw e;}}
    // V8.1.6 集成补：关闭待核查窗口（browser.cjs closeReviewWindow）。
    // 只关该任务登记的待核查窗口，不占并发名额；同账号有运行中任务时
    // 不关（返回 account-busy），无登记时返回 no-review-window。
    case 'browser:close-review-window':{if(!browser||typeof browser.closeReviewWindow!=='function')throw Error('关闭待核查窗口功能尚未就绪。');return browser.closeReviewWindow(p.id||p.jobId);}
    case 'jobs:finish-preview':{if(!browser||typeof browser.finishManualWait!=='function')throw Error('提前完成预览功能尚未就绪。');return browser.finishManualWait(p.taskId||p.id);}
    case 'records:save':return domain.saveRecord(p.record);
    case 'records:metrics':return domain.editMetrics(p.id,p.values);
    case 'records:pin-comment':return browser.pinCommentOnRecord(p.recordId,{commentText:p.commentText,accountId:p.accountId});
    case 'records:export':{
      const file=await saveDialog(path.join(app.getPath('downloads'),'NexoraStudio-records-'+dateStamp()+'.csv'),['csv']);if(!file)return{canceled:true};
      const headers=[['id','记录ID'],['page','专页'],['pageId','专页ID'],['target','发布位置'],['targetId','小组ID'],['post','帖文ID'],['link','实际帖文链接'],['published','发布时间'],['captured','采集时间'],['caption','发布引导语'],['zh','中文引导语'],['likes','点赞'],['comments','评论'],['shares','分享'],['approximate','约数标记'],['source','来源']].map(([key,label])=>({key,label}));atomicWriteFile(file,Buffer.from(toCSV(csvRecords(),headers)));return{path:file};
    }
    case 'accounts:secrets':if(!store.read().accounts.some(a=>a.id===p.id))throw Error('请先保存账号资料');if(!p.password&&!String(p.totp||'').trim()&&!p.clear?.length)return vault.status();return vault.saveAccount(p.id,p);
    case 'accounts:login':return browser.login(p.id);
    case 'accounts:login-all':return browser.loginAll(p.ids);
    case 'accounts:close':return browser.closeAccount(p.id);
    case 'accounts:open':return browser.open(p.id,p.url||'https://www.facebook.com/');
    case 'accounts:focus':return browser.focus(p.id);
    case 'accounts:chrome-profiles':{
      const defaultDir=path.resolve(defaultChromeUserDataDir());
      let targetDir=defaultDir;
      if(p.userDataDir&&typeof p.userDataDir==='string'&&p.userDataDir.trim()){
        const resolved=path.resolve(p.userDataDir.trim());
        if(resolved.toLowerCase()!==defaultDir.toLowerCase()&&!approvedChromeUserDataDirs.has(resolved))throw Error('所选 Chrome 配置目录未经过文件夹选择器授权，请先点击“选择目录”。');
        targetDir=resolved;
      }
      const listed=listChromeProfiles({userDataDir:targetDir});
      const chromeExecutable=findChromeExecutable();
      return {...listed,chromeInstalled:Boolean(chromeExecutable),chromeExecutable};
    }
    case 'accounts:pick-chrome-dir':{
      const dir=await chooseDirectoryDialog('选择 Google Chrome 的 User Data 目录');
      if(!dir)return{canceled:true};
      const resolved=path.resolve(dir);
      approvedChromeUserDataDirs.add(resolved);
      const listed=listChromeProfiles({userDataDir:resolved});
      const chromeExecutable=findChromeExecutable();
      return {...listed,canceled:false,chromeInstalled:Boolean(chromeExecutable),chromeExecutable};
    }
    case 'accounts:import-chrome-profile':{
      const defaultDir=path.resolve(defaultChromeUserDataDir());
      let sourceDir=defaultDir;
      if(p.userDataDir&&typeof p.userDataDir==='string'&&p.userDataDir.trim()){
        const resolved=path.resolve(p.userDataDir.trim());
        if(resolved.toLowerCase()!==defaultDir.toLowerCase()&&!approvedChromeUserDataDirs.has(resolved))throw Error('所选 Chrome 配置目录未经过文件夹选择器授权，请先点击“选择目录”。');
        sourceDir=resolved;
      }
      const chromeExecutable=findChromeExecutable();
      if(!chromeExecutable)throw Error('本机未检测到已安装的 Google Chrome，导入 Chrome 登录会话需要由同机 Chrome 启动才能解密 Cookie。');
      let targetAccountId=String(p.accountId||'').trim();
      let createdAccount=null;
      if(p.createNew===true||!targetAccountId){
        const rawName=String(p.accountName||p.displayName||p.profileDirName||'Chrome 账号').trim().slice(0,80);
        createdAccount=domain.saveEntity('accounts',{name:rawName,browserEngine:'chrome'});
        targetAccountId=createdAccount.id;
      }else{
        if(!store.read().accounts.some(a=>a.id===targetAccountId))throw Error('目标账号不存在。');
        if(browser.isAccountBusy?.(targetAccountId))throw Error('该账号当前正在执行浏览器任务，请等待任务结束或先暂停后再导入 Chrome 配置。');
        try{await browser.closeAccount(targetAccountId);}catch{}
      }
      const targetProfileDir=profilePath(dataDir,targetAccountId);
      let imported;
      try{
        imported=importChromeProfileToAccount({sourceUserDataDir:sourceDir,profileDirName:p.profileDirName,targetProfileDir});
      }catch(err){
        if(createdAccount){try{domain.deleteEntity('accounts',createdAccount.id);}catch{}}
        throw err;
      }
      const updatedAccount=domain.setAccountChromeProfile(targetAccountId,{dirName:imported.dirName,displayName:imported.displayName,importedAt:new Date().toISOString()});
      logger.info('导入本机 Chrome 配置文件成功',JSON.stringify({accountId:targetAccountId,dirName:imported.dirName,copiedFiles:imported.copiedFiles,copiedBytes:imported.copiedBytes,skippedFiles:imported.skippedFiles,skippedDirs:imported.skippedDirs}));
      notify();
      return {...imported,accountId:targetAccountId,accountName:updatedAccount.name,profileDir:targetProfileDir};
    }
    case 'accounts:reveal-profile':{
      const aid=String(p.id||'').trim();
      if(!aid||!store.read().accounts.some(a=>a.id===aid))throw Error('账号不存在。');
      const dir=profilePath(dataDir,aid);
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      const openErr=await shell.openPath(dir);
      if(openErr)throw Error('无法打开账号配置目录：'+openErr);
      return{opened:true,path:dir};
    }
    case 'accounts:pick-cookie-file':{
      const file=await chooseDialog(['json','txt'],'选择从 Chrome 导出的 Facebook Cookie 文件（JSON 或 cookies.txt）');
      if(!file)return{canceled:true};
      protectSize(file,2*1024*1024);
      const text=fs.readFileSync(file,'utf8');
      const parsed=parseFacebookCookies(text);
      const fileName=path.basename(file);
      const cookieToken=stageCookieFile(text,fileName);
      return{canceled:false,fileName,cookieCount:parsed.totalParsed,hasCUser:Boolean(parsed.cUser),hasXs:Boolean(parsed.hasXs),cookieToken};
    }
    case 'accounts:import-cookies':{
      const cookieText=(typeof p.cookieToken==='string'&&p.cookieToken.trim())?consumeStagedCookieFile(p.cookieToken).text:String(p.cookieText||'');
      let targetAccountId=String(p.accountId||'').trim();
      let createdAccount=null;
      if(p.createNew===true||!targetAccountId){
        const rawName=String(p.accountName||'Cookie 登录账号').trim().slice(0,80);
        createdAccount=domain.saveEntity('accounts',{name:rawName});
        targetAccountId=createdAccount.id;
      }else{
        if(!store.read().accounts.some(a=>a.id===targetAccountId))throw Error('目标账号不存在。');
        if(browser.isAccountBusy?.(targetAccountId))throw Error('该账号当前正在执行浏览器任务，请等待任务结束或先暂停后再导入 Cookie。');
      }
      let result;
      try{
        result=await browser.importCookies(targetAccountId,cookieText,{openAfter:p.openAfter!==false,verify:p.verify!==false});
      }catch(err){
        if(createdAccount){try{domain.deleteEntity('accounts',createdAccount.id);}catch{}}
        throw err;
      }
      const updatedAccount=store.read().accounts.find(a=>a.id===targetAccountId);
      notify();
      return{...result,accountName:updatedAccount?.name||targetAccountId};
    }
    case 'cache:scan':{
      return scanCache({dataDir,state:store.read(),profilePathFn:profilePath});
    }
    case 'cache:open':{
      const kind=String(p.kind||'data').trim();
      const targetDir=kind==='media'?path.join(dataDir,'media'):kind==='profiles'?path.join(dataDir,'profiles'):kind==='data'?dataDir:'';
      if(!targetDir)throw Error('不支持的缓存目录类型。');
      fs.mkdirSync(targetDir,{recursive:true,mode:0o700});
      const openErr=await shell.openPath(targetDir);
      if(openErr)throw Error('无法打开缓存目录：'+openErr);
      return{opened:true,kind,path:targetDir};
    }
    case 'cache:clean':{
      const scope=['all','media','profiles'].includes(String(p.scope||'all'))?String(p.scope||'all'):'all';
      const isMediaBusy=()=>restoring||[...operations].some(op=>op.startsWith('backup')||op.startsWith('composite')||op.startsWith('avatars')||op.startsWith('auto-bg'))||(media?.listTasks?.()||[]).some(t=>['queued','running'].includes(t.status));
      const isBrowserBusy=()=>restoring||(browser?.listTasks?.()||[]).some(t=>['queued','running'].includes(t.status));
      const res=cleanOrphanedCache({dataDir,store,profilePathFn:profilePath,scope,isMediaBusy,isBrowserBusy});
      logger.info('安全清理孤立缓存完成',JSON.stringify({scope,mediaRemovedFiles:res.mediaRemovedFiles,mediaRemovedIndexRows:res.mediaRemovedIndexRows,mediaFreedBytes:res.mediaFreedBytes,profilesRemovedDirs:res.profilesRemovedDirs,profilesFreedBytes:res.profilesFreedBytes,skippedCount:res.skipped.length}));
      notify();
      return res;
    }
    case 'keys:save':{
      const rotDays=store.read().settings?.keyRotationDays;
      if(p.reencrypt===true){vault.reencrypt();return vault.status(rotDays);}
      vault.saveKeys(p);
      if(p.pagePicture||p.meta||p.appToken)schedulePageAvatars(store.read().pages.map(x=>x.id));
      if(p.appToken||p.userToken||p.pagePicture)scheduleAccountAvatars(store.read().accounts.filter(a=>!a.avatarMedia).map(a=>a.id));
      return vault.status(rotDays);
    }
    case 'keys:test':{const res=await ai.testKeys({provider:p.provider||'all',last4:p.last4||'',last4s:Array.isArray(p.last4s)?p.last4s:[]});notify();return res;}
    // V8.1.6 任务 6：Google 授权改文件选择器。界面不再粘贴 JSON /
    // Token；这里只做选择器 + 校验 + vault 加密存储，绝不返回
    // private_key / access_token / refresh_token 全文，原始文件
    // 绝不删除（清除只清软件内存储）。
    case 'auth:status':return getGoogleAuthStatus(vault);
    case 'auth:pick-service-account':{const file=await chooseDialog(['json'],'选择 Google 服务账号 JSON 文件');if(!file)return{canceled:true};return importServiceAccountFile(vault,file);}
    case 'auth:pick-service-account-dir':{const dir=await chooseDirectoryDialog('选择包含服务账号 JSON 文件的文件夹');if(!dir)return{canceled:true};const listed=listServiceAccountsInDir(dir);approvedServiceAccountFiles.clear();for(const item of listed.accounts||[])if(item?.filePath)approvedServiceAccountFiles.add(path.resolve(String(item.filePath)));return listed;}
    case 'auth:use-service-account':{if(!p.filePath||typeof p.filePath!=='string')throw Error('请选择服务账号文件。');const resolvedFile=path.resolve(String(p.filePath));if(!approvedServiceAccountFiles.has(resolvedFile))throw Error('所选服务账号文件未在已授权目录中，请先通过文件夹选择器选择目录。');return importServiceAccountFile(vault,resolvedFile);}
    case 'auth:pick-oauth':{const file=await chooseDialog(['json'],'选择已授权的 OAuth Token JSON 文件');if(!file)return{canceled:true};return importOAuthTokenFile(vault,file);}
    case 'auth:test-service-account':return google.testServiceAccount();
    case 'auth:test-oauth':return google.testOAuth();
    case 'auth:clear-service-account':{clearServiceAccount(vault);return{cleared:true,status:getGoogleAuthStatus(vault)};}
    case 'auth:clear-oauth':{clearOAuth(vault);return{cleared:true,status:getGoogleAuthStatus(vault)};}
    case 'media:sync':return media.sync(p.ids);
    case 'media:download':{const source=media.pathFor(p.mediaId),row=store.read().media.find(m=>m.id===p.mediaId);const ext=path.extname(source).slice(1),name=String(row?.name||'material').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,180);const destination=await saveDialog(path.join(app.getPath('downloads'),name.toLowerCase().endsWith('.'+ext)?name:name+'.'+ext),[ext]);if(!destination)return{canceled:true};fs.copyFileSync(source,destination);return{path:destination};}
    case 'media:pick-image':{const file=await chooseDialog(['png','jpg','jpeg','webp','gif'],'选择合成图下半部分的图片');if(!file)return{canceled:true};protectSize(file,40*1024*1024);const bytes=fs.readFileSync(file);if(!sniff(bytes).mime.startsWith('image/'))throw Error('请选择受支持的图片文件');imageTools.thumbnail(bytes);return media.saveBuffer(bytes,path.basename(file));}
    case 'media:save-composite':return operation('composite',()=>media.saveComposite(p));
    case 'media:generate-composite':return operation('composite',()=>media.generateComposite(p));
    case 'media:clear-composite':return operation('composite',()=>media.clearComposite(p.postId));
    case 'media:composite-check':return media.checkCompositeReady(p);
    case 'media:composite-diagnostics':return media.compositeDiagnostics(p);
    case 'accounts:switch-identity':return p.identityKey?browser.switchAvailableIdentity(p.id,p.identityKey):browser.switchIdentity(p.id,p.pageId||'');
    case 'accounts:restore':{const restored=domain.restoreAccount(p.id);if(scheduler&&typeof scheduler.tick==='function')setImmediate(()=>{scheduler.tick().catch(()=>{});});return restored;}
    case 'accounts:identities':return browser.refreshIdentities(p.id);
    case 'avatars:sync':{const result=await operation('avatars',()=>media.syncAvatars(p.ids,p.kind,{allowAccountTokens:true}));
      if(p.kind==='accounts'){
        // Public picture access depends on the profile and endpoint. If it
        // fails, queue the authorized account's own profile lookup; never
        // navigate a browser outside the shared worker.
        for(const row of result.results.filter(r=>r.status==='failed')){try{const queued=browser.captureAccountAvatar(row.id);const captured=await browser.waitForTask(queued.taskId);if(captured.status!=='succeeded')throw Error(captured.message||'账号头像未读取');row.status='succeeded';row.message='已用登录浏览器从本人主页读取头像';}catch(error){row.message=(row.message?row.message+'；':'')+'浏览器抓取也失败：'+safeMessage(error);}}
      }
      // V8.1.4: one warn summary per sync, never one error line per item.
      // A batch of groups with no avatar link used to flood the terminal
      // with one [error] 界面错误 per group; the per-item reasons stay in
      // result.results / the entity cards, the log gets a single summary.
      try{const summary=result.summary||null;const failed=(result.results||[]).filter(r=>r.status==='failed').length,noAvatar=(result.results||[]).filter(r=>r.status==='no_avatar').length;if(failed||noAvatar)logger.warn('头像同步汇总',JSON.stringify({kind:p.kind||'',total:(result.results||[]).length,succeeded:(result.results||[]).filter(r=>r.status==='succeeded').length,noAvatar,failed,byMessage:summary?.byMessage||undefined}));}catch{}
      return result;}
    case 'background:resolve':return operation('background',()=>media.resolveBackground(String(p.id)));
    case 'background:catalog':return media.backgroundCatalog(p);
    case 'background:open-picker':await openPicker();return{opened:true};
    case 'collect:start':{
      const accTargets=Array.isArray(p.accountIds)&&p.accountIds.length?p.accountIds:p.accountId;
      const sNow=store.read().settings||{};
      const opts={...(p.options||{}),silent:p.options?.silent!==undefined?Boolean(p.options.silent):Boolean(sNow.collectSilent)};
      return browser.collect(accTargets,p.recordIds,opts);
    }
    // V8.1.12 B 路：独立采集测试改走账号浏览器（复用 browser.cjs
    // collectViaBrowser 的单条逻辑，dryRun 只读不写库）。账号必选，
    // 未选时返回明确失败，不静默跳过。失败时 likes/comments/shares
    // 为 null，绝不为 0。只测这一条，不写库。
    // 发布时间：账号浏览器 DOM 扫描没有可靠提取，返回空，不编造。
    case 'collect:test-single':{
      const url = String(p.url || '').trim();
      const accountId = String(p.accountId || '').trim();
      if (!accountId) {
        return {url, finalUrl: '', likes: null, comments: null, shares: null, postTime: '', post_time: '', timeSource: '未取到', time_source: '未取到', source: '', kind: '', matchedId: false, matched_id: false, status: 'failed', error: '请先选择用于采集的账号。', capturedAt: '', accountId: '', module: 'browser/collect', diagnostics: {module: 'browser/collect', httpStatus: null, contentType: null, requestedUrl: url, finalUrl: '', redirected: false, durationMs: 0}};
      }
      if (!browser || typeof browser.collectSingle !== 'function') throw Error('单条采集测试尚未就绪。');
      return browser.collectSingle(accountId, url);
    }
    case 'posts:cleanup':return domain.cleanupPosts();
    case 'jobs:cleanup':return domain.cleanupJobs();
    // V8.1.6：同专页重排时间。预览只算不写（domain.replanJobTimes
    // 纯函数），确认后才由 applyReplannedTimes 在 store.update 里
    // 写回；其余三项的 domain 函数由主进程同事提供，这里只做防御
    // 性接线——函数不存在时返回明确错误，绝不崩溃、不自造逻辑。
    case 'jobs:replan':{
      if(typeof replanJobTimes!=='function')throw Error('排帖重排预览功能尚未就绪（domain 未提供 replanJobTimes），请等待主进程同事提供后重试。');
      const pageId=String(p.pageId||'');
      const all=store.read().jobs;
      const wanted=Array.isArray(p.jobs)?p.jobs.map(j=>String(typeof j==='string'?j:j?.id||'')):null;
      const targets=wanted?all.filter(j=>wanted.includes(String(j.id))&&String(j.page)===pageId):all.filter(j=>String(j.page)===pageId);
      const targetIds=new Set(targets.map(j=>String(j.id)));
      const existingTimes=all.filter(j=>String(j.page)===pageId&&!targetIds.has(String(j.id))&&j.status!=='canceled'&&j.status!=='posted').map(j=>j.time);
      const preview=replanJobTimes(targets,pageId,p.intervalMinutes,p.startTime,existingTimes);
      return {preview};
    }
    case 'jobs:apply-replan':{
      if(typeof applyReplannedTimes!=='function')throw Error('排帖重排确认功能尚未就绪（domain 未提供 applyReplannedTimes），请等待主进程同事提供后重试。');
      if(!Array.isArray(p.preview))throw Error('预览结果格式无效。');
      let updated=[];
      store.update('确认重排排帖时间',s=>{updated=applyReplannedTimes(s.jobs,p.preview);});
      return {updated,count:updated.length};
    }
    case 'jobs:cleanup-by-status':{
      // 主进程同事未提供 domain 清理方法时，用 store.cjs 的白名单
      // 兜底（与界面 counts.mjs 同源）：只删排帖行，记录绝不动；
      // posted / 待核查 / 执行中 / 已进入提交阶段的一律跳过上报。
      const fn=domain.cleanupJobsByStatus||domain.cleanupByStatus||domainModule.cleanupJobsByStatus||domainModule.cleanupByStatus;
      if(typeof fn==='function')return fn.call(domain,p);
      let result;
      store.update('按状态清理排帖',s=>{result=deleteJobRows(s,{statuses:p.statuses,ids:p.ids});});
      return result;
    }
    case 'jobs:archive':{
      // 同上：domain 未提供归档方法时用 store.cjs 兜底，只移出
      // needs_review / awaiting_review / posted 的任务行，记录保留。
      const fn=domain.archiveJobs||domain.archive||domainModule.archiveJobs||domainModule.archive;
      if(typeof fn==='function')return fn.call(domain,p);
      let result;
      store.update('归档排帖',s=>{result=archiveJobRows(s,{ids:p.ids});});
      return result;
    }
    case 'resources:status':{
      // 资源快照由浏览器服务提供（browser.cjs 的 resourceSnapshot，
      // 5 秒缓存，实测内存 + 队列 + 存活 context + 关闭残留）。
      if(browser&&typeof browser.resourceSnapshot==='function')return browser.resourceSnapshot();
      throw Error('资源快照功能尚未就绪（浏览器服务未提供 resourceSnapshot），请等待主进程同事提供后重试。');
    }
    case 'posts:delete':return domain.deletePosts(p.ids,{force:p.force===true});
    case 'media:reveal':{const file=media.pathFor(p.mediaId);shell.showItemInFolder(file);return{revealed:true,path:file};}
    case 'tasks:list':return allTasks();
    case 'queue:status':return browser?.queueStatus()||{maxBrowsers:2,running:0,waiting:0,completed:0,runningTasks:[],waitingTasks:[],busyAccounts:[]};
    case 'tasks:cancel':if(media.listTasks().some(t=>t.id===p.id))return{canceled:media.cancel(p.id)};return browser.cancel(p.id,{force:p.force===true});
    case 'ai:analyze':return operation('ai',()=>ai.analyze(p));
    case 'ai:recommend-schedule':return operation('ai',()=>ai.recommendSchedule(p));
    case 'ai:tag':return operation('ai',()=>ai.tag(p));
    case 'backup:export':{const file=await saveDialog(path.join(app.getPath('downloads'),'NexoraStudio-backup-'+dateStamp()+'.musebackup'),['musebackup']);if(!file)return{canceled:true};return operation('backup',()=>backups.exportTo(file,{includeMedia:!!p.includeMedia,includeSecrets:!!p.includeSecrets,password:String(p.password||'')}));}
    case 'backup:import':return restoreFrom(p);
    case 'diagnostics:export':return exportDiagnostics();
    case 'diagnostics:copy':{await clipboard.writeText(diagnosticText({version:app.getVersion(),events:logger.recent(),tasks:allTasks(),jobs:store.read().jobs,logs:store.read().logs},logger.clean));return {copied:true};}
    case 'diagnostics:report':{const text=String(p.message||'未知界面错误').slice(0,8000);logger.logErrorDetailed({event:'界面错误',message:text,stack:text.includes(' at ')?text:null,errorId:p.errorId||null,taskId:p.taskId||null,jobId:p.jobId||null,phase:p.phase||null,accountId:p.accountId||null,pageId:p.pageId||null,groupId:p.groupId||null,currentUrl:p.currentUrl||null,linkType:p.linkType||null,browserState:p.browserState||null,expected:p.expected||null,actual:p.actual||null,sourceFile:p.sourceFile||null,sourceLine:p.sourceLine??null,screenshot:p.screenshot||null,submitted:p.submitted??null,linkSaved:p.linkSaved??null,writtenToDb:p.writtenToDb??null});notify();return {recorded:true};}
    case 'data:open':{const error=await shell.openPath(dataDir);if(error)throw Error(error);return{opened:true};}
    case 'external:open':await shell.openExternal(trustedExternal(p.url));return{opened:true};
    case 'external:open-batch':{
      const rawUrls=Array.isArray(p.urls)?p.urls:[];
      const cleanUrls=[...new Set(rawUrls.map(u=>{try{return trustedExternal(u);}catch{return '';}}).filter(Boolean))].slice(0,50);
      if(!cleanUrls.length)throw Error('没有可打开的有效小组链接。');
      const prefer=String(p.prefer||'auto');
      const isOfficialFb=u=>{try{const parsed=new URL(u);const h=parsed.hostname.toLowerCase();return parsed.protocol==='https:'&&!parsed.username&&!parsed.password&&(!parsed.port||parsed.port==='443')&&(h==='facebook.com'||h.endsWith('.facebook.com')||h==='fb.watch'||h.endsWith('.fb.watch'));}catch{return false;}};
      const fbUrls=cleanUrls.filter(isOfficialFb);
      const otherUrls=cleanUrls.filter(u=>!isOfficialFb(u));
      let accountRes=null;
      if(prefer!=='system'&&fbUrls.length&&browser?.hasOpenAccountWindow?.()){
        accountRes=await browser.openUrlsInLastActiveWindow(fbUrls,{accountId:p.accountId||''});
      }
      const sysUrls=accountRes&&accountRes.opened>0?otherUrls:cleanUrls;
      for(let i=0;i<sysUrls.length;i++){
        await shell.openExternal(sysUrls[i]);
        if(i<sysUrls.length-1)await new Promise(r=>setTimeout(r,160));
      }
      if(accountRes&&accountRes.opened>0)return{...accountRes,opened:accountRes.opened+sysUrls.length};
      return{opened:sysUrls.length,target:'system-browser'};
    }
    case 'clipboard:copy':if(typeof p.text!=='string'||p.text.length>1024*1024)throw Error('复制内容过大或格式无效');await clipboard.writeText(p.text);return{copied:true};
    case 'docs:open':{
      const safe=verifyAllowedGitHubUrl(OFFICIAL_DOCS_URL,new Set(['jun209756-rgb.github.io']));
      if(!safe.pathname.startsWith('/nexora-studio/'))throw Error('官方文档地址无效。');
      await shell.openExternal(safe.href);
      return{opened:true,url:safe.href};
    }
    case 'update:status':return updater?.getState()||null;
    case 'update:check':return updater.check({repo:p.repo!==undefined?p.repo:undefined});
    case 'update:download':{const res=updater.startDownload();return res.state;}
    case 'update:cancel':return updater.cancelDownload();
    case 'update:install':return updater.install({force:p.force===true});
    case 'update:open-folder':{
      const st=updater.getState();
      if(st.downloadedFile&&fs.existsSync(st.downloadedFile)){shell.showItemInFolder(st.downloadedFile);return{opened:true,path:st.downloadedFile};}
      const dir=path.join(userData,'updates');fs.mkdirSync(dir,{recursive:true});
      const err=await shell.openPath(dir);if(err)throw Error(err);
      return{opened:true,path:dir};
    }
    case 'update:open-release':{
      const st=updater.getState();
      const repo=st.repo||updater.resolveRepo();
      const target=st.releaseUrl||(repo?`https://github.com/${repo}/releases`:'');
      if(!target)throw Error('尚未配置 GitHub 发布仓库。');
      const safe=verifyAllowedGitHubUrl(target,new Set(['github.com']));
      if(repo&&!safe.pathname.toLowerCase().startsWith('/'+repo.toLowerCase()+'/releases'))throw Error('仅支持打开当前配置仓库的 GitHub Releases 页面。');
      await shell.openExternal(safe.href);
      return{opened:true,url:safe.href};
    }
    // ---- V8.1.30 / V8.1.31: 个人号养号中心 IPC ----
    case 'nurture:settings:save':{const saved=domain.saveNurtureSettings(p.patch||{});if(saved.autoEnabled&&nurtureScheduler)setImmediate(()=>{nurtureScheduler.tick().catch(()=>{});});return saved;}
    case 'nurture:auto-accounts:set':return domain.setNurtureAutoAccounts(p.accountIds||[]);
    case 'nurture:account-groups:manage':return domain.manageNurtureAccountGroup(p||{});
    case 'nurture:account-groups:assign':return domain.assignNurtureAccountGroup(p||{});
    case 'nurture:pool:set':return domain.setNurtureAccountPool(p.accountId,p.groupIds||[]);
    case 'nurture:pool:batch-set':return domain.batchSetNurtureAccountPools(p||{});
    case 'nurture:posts:save':return domain.saveNurturePost(p.entity||{});
    case 'nurture:posts:import-preview':return parseNurturePostsImport(p.text||'',{defaultGroup:p.defaultGroup||''});
    case 'nurture:posts:import-sheet':return operation('nurture-sheet',async()=>{
      const csv=await google.sheetCSV(p.url);
      const parsed=parseNurturePostsImport(csv,{defaultGroup:p.defaultGroup||''});
      if(p.preview===false&&parsed.rows.length){
        const saved=domain.importNurturePosts(parsed.rows);
        return {...parsed,...saved,text:csv};
      }
      return {...parsed,text:csv};
    });
    case 'nurture:posts:import-commit':{
      const parsed=Array.isArray(p.rows)?{rows:p.rows,errors:[]}:parseNurturePostsImport(p.text||'',{defaultGroup:p.defaultGroup||''});
      return domain.importNurturePosts(parsed.rows);
    }
    case 'nurture:posts:delete':return domain.deleteNurturePosts(p.ids||[]);
    case 'nurture:posts:assign-group':return domain.assignNurturePostGroup(p||{});
    case 'nurture:post-groups:manage':return domain.manageNurturePostGroup(p||{});
    case 'nurture:posts:sync-media':return media.syncNurturePosts(p.ids||[]);
    case 'nurture:jobs:create':return domain.createNurtureJobs(p.entries||[],p.options||{});
    case 'nurture:jobs:bulk-schedule':return domain.bulkScheduleNurtureJobs(p||{});
    case 'nurture:jobs:update':return domain.updateNurtureJob(p.id,p.patch||{});
    case 'nurture:jobs:run-now':return browser.publishNurtureJob(p.id);
    case 'nurture:jobs:cleanup':return domain.cleanupNurtureJobs(p||{});
    case 'nurture:start':return browser.nurtureAccounts(p.accountIds||[],p.options||{});
    case 'nurture:stop':return browser.stopAllNurture();
    case 'nurture:random-post-now':{
      const s0=store.read();
      const nurture0=normalizeNurtureState(s0.nurture,{accountIds:(s0.accounts||[]).map(a=>a.id),groupIds:(s0.groups||[]).map(g=>g.id)});
      const targetAccounts=[...new Set((Array.isArray(p.accountIds)&&p.accountIds.length?p.accountIds:(nurture0.autoAccountIds.length?nurture0.autoAccountIds:(s0.accounts||[]).map(a=>a.id))).map(x=>String(x||'').trim()).filter(Boolean))].filter(accId=>{const acc=(s0.accounts||[]).find(a=>a.id===accId);return !acc||!(acc.cooldown===true||acc.status==='account_restricted'||acc.status==='disabled'||acc.status==='banned');});
      if(!targetAccounts.length)throw Error('请先勾选至少一个正常可用（非受限冷却期）的个人账号再执行随机发帖。');
      if(!nurture0.posts.length)throw Error('养号专属帖文库为空，请先导入或新增养号帖文。');
      const tz=s0.settings?.timezone||'Europe/Athens';
      const ignoreDailyLimit=p.ignoreDailyLimit===true;
      const launched=[], skipped=[];
      for(const accId of targetAccounts){
        const curState=store.read();
        const curNurture=normalizeNurtureState(curState.nurture,{accountIds:(curState.accounts||[]).map(a=>a.id),groupIds:(curState.groups||[]).map(g=>g.id)});
        const picked=pickRandomNurturePost({accountId:accId,nurtureState:curNurture,nowMs:Date.now(),timezone:tz,ignoreDailyLimit});
        if(!picked){skipped.push(accId);continue;}
        const created=domain.createNurtureJobs([{account:accId,post:picked.post.id,target:picked.target,time:new Date().toISOString(),sourceMode:'random'}],{ignoreDailyLimit});
        if(created?.[0]){
          browser.publishNurtureJob(created[0].id);
          launched.push({accountId:accId,jobId:created[0].id,postId:picked.post.id,target:picked.target});
        }
      }
      if(!launched.length)throw Error(`未能为所选账号选出可用的发帖任务：可能账号已达到单账号每日发帖上限（${nurture0.settings.maxPostsPerAccount} 条）、帖文已达到单条最大发布次数上限（${nurture0.settings.maxUsesPerPost} 次），或账号未配置固定小组池且未开启个人主页发帖。`);
      return {launched,skipped,count:launched.length};
    }
    case 'nurture:status':return nurtureScheduler?.getStatus()||null;
    // ---- V8.1.66: 表格全自动闭环（排队建专页 + 自动回填绑定权限 + 读表格视频链接自动发帖） ----
    case 'sheet-auto:settings:save':return sheetAutomation.saveSettings(p.patch||{});
    case 'sheet-auto:poll':return operation('sheet-auto-poll',()=>sheetAutomation.pollNow({manual:true}));
    case 'sheet-auto:flush-writebacks':return operation('sheet-auto-wb',()=>sheetAutomation.flushPendingWritebacks());
    case 'sheet-auto:resume-account':return sheetAutomation.resumeAccount(p.accountId);
    case 'sheet-auto:retry':return sheetAutomation.retryItem(p||{});
    case 'sheet-auto:cancel':return sheetAutomation.cancelItem(p||{});
    case 'sheet-auto:clear-finished':return sheetAutomation.clearFinished();
    case 'sheet-auto:status':return sheetAutomation?.getStatus()||null;
    // ---- V8.1.68: 帖文库「批量发帖（多专页）」与批次回执 ----
    case 'batch:preview':{
      const plan=planForBatch(p);
      return {rule:plan.rule,ruleLabel:plan.ruleLabel,rows:plan.rows,warnings:plan.warnings,skippedPages:plan.skippedPages,stats:plan.stats};
    }
    case 'batch:launch':{
      const plan=planForBatch(p);
      if(!plan.entries.length)throw Error(plan.skippedPages[0]?.reason||plan.warnings[0]||'没有可创建的批量发帖任务。');
      const id='batch_'+crypto.randomUUID().slice(0,10);
      const label=String(p.label||'').trim().slice(0,60)||('批量发帖 '+new Intl.DateTimeFormat('zh-CN',{timeZone:store.read().settings.timezone||'UTC',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date()).replace(/\//g,'-'));
      const jobs=domain.createJobs({entries:plan.entries,startAt:plan.stats.startAt,mode:'automatic',batch:{id,label,rule:plan.rule}});
      logger.info('批量发帖已创建',JSON.stringify({batchId:id,total:jobs.length,pages:plan.stats.pages,rule:plan.rule}));
      if(scheduler&&typeof scheduler.tick==='function')setImmediate(()=>{scheduler.tick().catch(()=>{});});
      scheduleBatchWatch();
      return {id,label,created:jobs.length,pages:plan.stats.pages,posts:plan.stats.posts,etaMinutes:plan.stats.etaMinutes};
    }
    case 'batch:retry':{
      const ids=store.read().jobs.filter(j=>j.batchId===p.batchId&&['failed','paused'].includes(j.status)&&!j.submissionAttemptedAt&&(!Array.isArray(p.jobIds)||p.jobIds.includes(j.id))).map(j=>j.id);
      if(!ids.length)throw Error('这个批次里没有可以重试的失败或暂停任务（已提交的待核查任务请先核对真实链接，不会重发）。');
      const r=scheduler.start(ids);scheduleBatchWatch();return r;
    }
    case 'batch:stop':{
      const ids=store.read().jobs.filter(j=>j.batchId===p.batchId&&['armed','queued','waiting_interval'].includes(j.status)).map(j=>j.id);
      if(!ids.length)throw Error('这个批次里没有排队等待的任务。');
      return scheduler.pause(ids);
    }
    case 'batch:export-csv':{
      const state=store.read();
      const batch=(state.batches||[]).find(b=>b.id===p.batchId);
      if(!batch)throw Error('批次不存在。');
      const rows=buildReceiptRows(state,batch.id);
      const filename=await saveDialog(path.join(app.getPath('downloads'),'NexoraStudio-批量发帖回执-'+dateStamp()+'.csv'),['csv']);
      if(!filename)return{canceled:true};
      const header=['专页','专页ID','帖子','帖子分组','发布账号','状态','计划时间','实际发布时间','帖文链接','失败/等待原因'];
      atomicWriteFile(filename,Buffer.from(toCSV(rows.map(r=>[r.pageName,r.pageId,r.postTitle,r.postGroup,r.accountName,BUCKET_LABELS[r.bucket]||r.status,r.plannedAt,r.publishedAt,r.link,r.error]),header),'utf8'));
      return{path:filename,count:rows.length};
    }
    case 'posts:import-folder':{
      const listing=await google.listFolderFiles(p.folderUrl,{kind:'video'});
      if(!listing.files.length)throw Error('这个文件夹里没有视频（请确认已共享给服务账号邮箱）。');
      const group=String(p.group||'').trim().slice(0,40);
      const caption=String(p.caption||'');
      const saved=domain.importEntities('posts',listing.files.map(f=>({group,foreign:caption,zh:'',drive:f.url,publishMode:'reels',note:('来自文件夹：'+f.name).slice(0,300)})));
      notify();
      return {count:saved.length,ids:saved.map(x=>x.id),group};
    }
    case 'posts:pick-local-files':{
      const res=await dialog.showOpenDialog(mainWindow,{
        title:'选择要导入到帖文库的本地图片或视频',
        properties:['openFile','multiSelections'],
        filters:[
          {name:'图片与视频',extensions:['jpg','jpeg','png','webp','gif','mp4','mov','m4v','webm']},
          {name:'图片文件',extensions:['jpg','jpeg','png','webp','gif']},
          {name:'视频文件',extensions:['mp4','mov','m4v','webm']},
        ],
      });
      if(res.canceled||!Array.isArray(res.filePaths)||!res.filePaths.length)return {canceled:true,files:[]};
      const files=[];
      let previewCount=0;
      for(const fp of res.filePaths.slice(0,100)){
        const info=classifyLocalMediaPath(fp);
        if(!info.ok)continue;
        let previewUrl='';
        if(info.kind==='image'&&previewCount<30){
          try{
            const bytes=fs.readFileSync(info.path);
            const thumbBuf=imageTools.thumbnail(bytes);
            if(thumbBuf&&thumbBuf.length){
              previewUrl='data:image/jpeg;base64,'+Buffer.from(thumbBuf).toString('base64');
              previewCount++;
            }
          }catch{}
        }
        files.push({path:info.path,name:info.name,size:info.size,kind:info.kind,previewUrl});
      }
      return {canceled:false,files};
    }
    case 'posts:import-local-files':{
      const res=await importLocalMediaFiles({
        filePaths:Array.isArray(p.filePaths)?p.filePaths:[],
        domain,
        media,
        group:p.group,
        foreign:p.foreign,
        zh:p.zh,
        pinnedComment:p.pinnedComment,
        mediaRepeatCount:p.mediaRepeatCount,
        mode:p.mode==='combine'?'combine':'separate',
        videoPublishMode:p.videoPublishMode==='reels'?'reels':'video',
        fbAiLabel:p.fbAiLabel!==undefined?Boolean(p.fbAiLabel):undefined,
        whatsappButton:p.whatsappButton!==undefined?Boolean(p.whatsappButton):undefined,
        bgId:p.bgId||'',
        autoEditPolicy:p.autoEditPolicy,
      });
      if(res?.bgId)schedulePostBackgrounds([res.bgId]);
      notify();
      return res;
    }
    case 'sheet-auto:quick-create':return sheetAutomation.quickCreatePages(p||{});
    case 'sheet-auto:fleet-preview':return operation('fleet-preview',()=>sheetAutomation.previewFleet(p||{}));
    case 'sheet-auto:fleet-launch':return operation('fleet-launch',()=>sheetAutomation.launchFleet(p||{}));
    case 'accounts:cache-sizes':{
      return store.read().accounts.map(a=>({id:a.id,name:a.name||a.email||a.id,...measureAccountBrowserCache({dataDir,accountId:a.id,profilePathFn:profilePath}),busy:Boolean(browser.isAccountBusy?.(a.id))})).sort((x,y)=>y.bytes-x.bytes);
    }
    case 'accounts:clear-browser-cache':{
      const wanted=[...new Set((Array.isArray(p.ids)?p.ids:[p.id]).map(x=>String(x||'').trim()).filter(Boolean))];
      if(!wanted.length)throw Error('请选择要清理缓存的账号。');
      const known=new Set(store.read().accounts.map(a=>a.id));
      const cleared=[],skipped=[];let freedBytes=0;
      for(const aid of wanted){
        if(!known.has(aid)){skipped.push({id:aid,reason:'账号不存在'});continue;}
        if(browser.isAccountBusy?.(aid)){skipped.push({id:aid,reason:'正在执行浏览器任务，稍后再清理'});continue;}
        try{await browser.closeAccount(aid);}catch{}
        try{const r=clearAccountBrowserCache({dataDir,accountId:aid,profilePathFn:profilePath});freedBytes+=r.freedBytes;cleared.push({id:aid,freedBytes:r.freedBytes});}
        catch(error){skipped.push({id:aid,reason:String(error?.message||error).slice(0,120)});}
      }
      logger.info('已清理账号浏览器缓存（保留登录与插件）',JSON.stringify({cleared:cleared.length,skipped:skipped.length,freedBytes}));
      return {cleared,skipped,freedBytes,count:cleared.length};
    }
    case 'extensions:overview':{
      return store.read().accounts.map(a=>({id:a.id,name:a.name||a.email||a.id,email:a.email||'',group:a.group||'',status:a.status||'',avatarMedia:a.avatarMedia||'',avatar:a.avatar||'',extensions:listProfileExtensions(profilePath(dataDir,a.id)),busy:Boolean(browser.isAccountBusy?.(a.id))}));
    }
    case 'extensions:sync':{
      const sourceId=String(p.sourceId||'').trim();
      const known=new Set(store.read().accounts.map(a=>a.id));
      if(!known.has(sourceId))throw Error('请选择有效的源账号。');
      const targets=[...new Set((Array.isArray(p.targetIds)?p.targetIds:[]).map(x=>String(x||'').trim()).filter(id=>id&&id!==sourceId&&known.has(id)))];
      if(!targets.length)throw Error('请至少选择一个目标账号。');
      const busyIds=[sourceId,...targets].filter(id=>browser.isAccountBusy?.(id));
      if(busyIds.length)throw Error('有账号正在执行浏览器任务（'+busyIds.map(id=>store.read().accounts.find(a=>a.id===id)?.name||id).join('、')+'），请等任务结束后再同步插件。');
      for(const id of [sourceId,...targets]){try{await browser.closeAccount(id);}catch{}}
      const res=syncExtensions({dataDir,sourceId,targetIds:targets,profilePathFn:profilePath,copySettings:p.copySettings!==false});
      logger.info('已同步浏览器插件',JSON.stringify({sourceId,ok:res.okCount,fail:res.failCount,extensions:res.sourceExtensions.length}));
      return res;
    }
    case 'sheet-auto:template:save':{
      const kind=p.kind==='autoPost'?'autoPost':'pageCreate';
      const defaultName=kind==='autoPost'?'NexoraStudio-自动发帖任务模板.csv':'NexoraStudio-排队建专页模板.csv';
      const filename=await saveDialog(path.join(app.getPath('downloads'),defaultName),['csv']);
      if(!filename)return{canceled:true};
      atomicWriteFile(filename,Buffer.from(kind==='autoPost'?autoPostTemplateCSV():pageCreateTemplateCSV(),'utf8'));
      return{path:filename,kind};
    }
    default:throw Error('不支持的桌面操作');
  }
}

async function openPicker(){
  if(pickerWindow&&!pickerWindow.isDestroyed()){pickerWindow.show();pickerWindow.focus();return;}
  const isolated=session.fromPartition('muse-background-picker');
  const pickerOrigin=new URL(PICKER).origin;
  isolated.setPermissionRequestHandler((webContents,permission,callback)=>{let allowed=false;try{allowed=Boolean(webContents)&&permission==='clipboard-sanitized-write'&&new URL(webContents.getURL()||PICKER).origin===pickerOrigin;}catch{allowed=false;}callback(allowed);});
  isolated.setPermissionCheckHandler((_contents,permission,origin)=>permission==='clipboard-sanitized-write'&&origin===pickerOrigin);
  pickerWindow=new BrowserWindow({title:'背景图选择 · Nexora Studio',width:1100,height:820,autoHideMenuBar:true,backgroundColor:'#f5f5f7',icon:path.join(app.getAppPath(),'assets','app.png'),webPreferences:{partition:'muse-background-picker',preload:path.join(__dirname,'background-preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  const current=pickerWindow;
  current.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  current.webContents.on('will-navigate',(event,url)=>{try{if(new URL(url).origin!==pickerOrigin)event.preventDefault();}catch{event.preventDefault();}});
  current.webContents.on('will-redirect',(event,url)=>{try{if(new URL(url).origin!==pickerOrigin)event.preventDefault();}catch{event.preventDefault();}});
  current.on('closed',()=>{if(pickerWindow===current)pickerWindow=null;});
  try{await current.loadURL(PICKER);}catch(error){logger.error('background site',error);throw Error('背景图网站暂时无法打开，可在背景图库粘贴 ID 或添加对应图片链接。');}
}
let picking=false,lastPickerSelectAt=0;
ipcMain.on('muse:background-selected',async(event,value)=>{
  const now=Date.now();
  if(picking||restoring||now-lastPickerSelectAt<800||!pickerWindow||pickerWindow.isDestroyed()||event.sender!==pickerWindow.webContents||event.senderFrame!==pickerWindow.webContents.mainFrame)return;
  try{
    if(new URL(event.senderFrame.url).origin!==new URL(PICKER).origin||!/^\d{5,30}$/.test(String(value?.id)))return;
    picking=true;lastPickerSelectAt=now;const id=String(value.id);
    if(value.url){
      if(typeof value.url!=='string'||value.url.length>8192)throw Error('背景图片链接过长或格式错误');
      allowedURL(value.url,IMAGES);
      const existing=store.read().backgrounds.find(b=>String(b.id)===id);
      if(!existing)domain.saveEntity('backgrounds',{id,name:id,url:value.url,source:'picker'});
    }
    await clipboard.writeText(id);
    await operation('picker',()=>media.resolveBackground(id));notify();
  }catch(error){logger.error('background selection',error);try{store.update('背景图读取提示',s=>{s.logs.unshift({id:'log_'+crypto.randomUUID(),time:new Date().toISOString(),level:'info',text:'背景 ID 已复制，图案暂时无法读取：'+safeMessage(error)+'。你也可以在背景图库给这个 ID 添加对应的图片链接。'});s.logs=s.logs.slice(0,300);});}catch{}if(mainWindow&&!mainWindow.isDestroyed()){mainWindow.webContents.send('muse:change',{error:safeMessage(error)});}}
  finally{picking=false;}
});

async function createWindow(){
  const win=new BrowserWindow({title:'Nexora Studio · AI 智能运营工作台 V'+app.getVersion(),width:1460,height:960,minWidth:1000,minHeight:700,show:false,backgroundColor:'#f5f5f7',icon:path.join(app.getAppPath(),'assets','app.png'),autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false,devTools:!app.isPackaged}});
  mainWindow=win;
  // V8.1.4: restore the persisted zoom before showing the window, and
  // handle Ctrl/Cmd + / - / 0 here in the main process via
  // before-input-event (the native place for app-wide shortcuts: it fires
  // before the page sees the key, so it works in every view and input).
  // Ctrl/Cmd+wheel has no Electron-native shortcut, so the renderer
  // listens for it and asks the main process via `zoom:step` instead —
  // the factor itself is still applied here with setZoomFactor.
  try{win.webContents.setZoomFactor(storedZoomFactor());}catch(error){logger.error('zoom restore',error);}
  win.webContents.on('before-input-event',(event,input)=>{
    if(input.type!=='keyDown'||!(input.control||input.meta)||input.alt)return;
    const key=input.key;
    if(key==='+'||key==='='){event.preventDefault();applyZoomFactor(stepZoomFactor(storedZoomFactor(),1),{persist:true});}
    else if(key==='-'||key==='_'){event.preventDefault();applyZoomFactor(stepZoomFactor(storedZoomFactor(),-1),{persist:true});}
    else if(key==='0'){event.preventDefault();applyZoomFactor(1,{persist:true});}
  });
  win.setIcon(path.join(app.getAppPath(),'assets','app.ico'));
  win.on('page-title-updated',event=>{event.preventDefault();win.setTitle('Nexora Studio · AI 智能运营工作台 V'+app.getVersion());});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  // V8.1.42: 全局右键菜单 —— 在任意链接（如小组链接、帖文链接）上右键即可“复制链接”或“在浏览器中打开链接”，
  // 在文本选区或输入框上也支持标准的复制 / 剪切 / 粘贴 / 全选。
  win.webContents.on('context-menu',(_event,params)=>{
    const items=[];
    const linkUrl=String(params?.linkURL||'').trim();
    if(linkUrl&&/^https?:\/\//i.test(linkUrl)){
      items.push({label:'复制链接',click:()=>{try{clipboard.writeText(linkUrl);}catch{}}});
      try{
        const safeUrl=trustedExternal(linkUrl);
        items.push({label:'在浏览器中打开链接',click:()=>{shell.openExternal(safeUrl).catch(()=>{});}});
      }catch{}
    }
    if(String(params?.selectionText||'').trim()){
      if(items.length)items.push({type:'separator'});
      items.push({label:'复制',role:'copy'});
    }
    if(params?.isEditable){
      if(items.length)items.push({type:'separator'});
      items.push({label:'剪切',role:'cut'},{label:'复制',role:'copy'},{label:'粘贴',role:'paste'},{type:'separator'},{label:'全选',role:'selectAll'});
    }
    if(items.length)Menu.buildFromTemplate(items).popup({window:win});
  });
  win.webContents.on('will-navigate',(event,url)=>{if(url!=='muse://app/index.html')event.preventDefault();});
  win.webContents.on('will-redirect',(event,url)=>{if(url!=='muse://app/index.html')event.preventDefault();});
  win.webContents.on('render-process-gone',(_event,details)=>{logger.error('renderer exit',new Error(details.reason));if(!closing&&!smoke)dialog.showMessageBox({type:'error',title:'界面意外停止',message:'界面进程意外停止，已保存的数据仍在本地。请重新打开软件。',detail:'诊断日志：'+logger.filename}).finally(()=>app.quit());});
  win.webContents.on('preload-error',(_event,_file,error)=>logger.error('preload',error));
  win.webContents.on('did-fail-load',(_event,code,description,_url,isMain)=>{if(isMain&&code!==-3)logger.error('renderer load',new Error(description));});
  win.on('closed',()=>{if(mainWindow===win)mainWindow=null;if(!closing)app.quit();});
  // V8.1.7 最小化到托盘（默认开启，配置中心可关）：最小化时隐藏窗口
  // 而不是进任务栏，点托盘图标恢复。关闭窗口继续后台运行是可选设置
  //（closeToTray，默认 false 即关闭即退出）；开启后关闭只隐藏到托盘，
  // 并用气泡提示，彻底退出走托盘菜单。
  win.on('minimize',event=>{try{if(store.read().settings?.minimizeToTray!==false){event.preventDefault();win.hide();}}catch(error){logger.error('minimize to tray',error);}});
  win.on('close',event=>{
    if(closing)return;
    try{
      if(store.read().settings?.closeToTray===true){
        event.preventDefault();win.hide();
        try{tray?.displayBalloon?.({title:'Nexora Studio',content:'已最小化到托盘，后台定时发布继续运行。点击托盘图标可恢复窗口，选“彻底退出”才会退出软件。'});}catch{}
      }
    }catch(error){logger.error('close to tray',error);}
  });
  await win.loadURL('muse://app/index.html');
  if(!smoke){win.show();win.focus();}
  return win;
}
async function runSmoke(win){
  const report={ok:false,token:smokeToken,windowLoaded:false,bridgeReady:false,sqlitePersisted:false,version:app.getVersion(),platform:process.platform,arch:process.arch};
  try{
    if(!argv.includes('--muse-ui-check'))win.showInactive();
    const ui=await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const end=Date.now()+20000;const check=async()=>{try{if(window.muse&&document.querySelector('.app-shell')&&document.querySelectorAll('nav[aria-label="主导航"] button').length>=10&&!document.querySelector('.startup-panel')){const r=await window.muse.call('bootstrap');if(r?.ok&&r.data?.info?.desktop){resolve({loaded:true,bridge:true});return;}}if(Date.now()>end){reject(Error('Renderer workspace or preload bridge not ready'));return;}setTimeout(check,100);}catch(e){reject(e);}};check();})`);
    report.windowLoaded=ui.loaded;report.bridgeReady=ui.bridge;
    if(!app.isPackaged&&argv.includes('--muse-ui-check')){const runRendererChecks=require(path.join(app.getAppPath(),'scripts','renderer-smoke.cjs'));report.rendererChecks=await runRendererChecks(win);}
    const isolated=path.join(smokeDir,'persistence-check');let test=await openStore({dataDir:isolated});const testDomain=createDomain(test);testDomain.saveEntity('pages',{id:'700000000000001',name:'smoke-'+smokeToken,url:'https://www.facebook.com/700000000000001'});test.close();test=await openStore({dataDir:isolated});report.sqlitePersisted=test.read().pages.some(p=>p.name==='smoke-'+smokeToken);test.close();if(!report.sqlitePersisted)throw Error('SQLite persistence failed');
    const screenshot=arg('--muse-smoke-screenshot');if(screenshot&&path.isAbsolute(screenshot)&&screenshot.toLowerCase().endsWith('.png')&&isPathInsideDir(screenshot,smokeOutputRoot)){await win.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await new Promise(resolve=>setTimeout(resolve,350));const image=await win.webContents.capturePage();atomicWriteFile(path.resolve(screenshot),image.toPNG());}
    report.ok=true;atomicWriteFile(smokeReport,Buffer.from(JSON.stringify(report,null,2)));logger.info('smoke success');await shutdown(0);
  }catch(error){report.error=safeMessage(error);atomicWriteFile(smokeReport,Buffer.from(JSON.stringify(report,null,2)));logger.error('smoke failure',error);await shutdown(1);}
}
async function shutdown(code=0){
  if(closing)return;closing=true;clearTimeout(changeTimer);clearTimeout(autoUpdateTimer);autoUpdateTimer=null;if(autoUpdateInterval){clearInterval(autoUpdateInterval);autoUpdateInterval=null;}if(autoCollectInterval){clearInterval(autoCollectInterval);autoCollectInterval=null;}updater?.close();scheduler?.close();nurtureScheduler?.close();sheetAutomation?.close();postEditScheduler?.close();musePool?.close();
  try{if(museMcp)await Promise.race([museMcp.close(),new Promise(resolve=>setTimeout(resolve,3000))]);}catch(error){logger.error('shutdown museMcp',error);}
  if(trayTimer){clearInterval(trayTimer);trayTimer=null;}
  try{if(tray&&!tray.isDestroyed())tray.destroy();}catch(error){logger.error('shutdown tray',error);}
  tray=null;
  if(sleepBlockerId!=null){try{powerSaveBlocker.stop(sleepBlockerId);}catch(error){logger.error('shutdown sleep blocker',error);}sleepBlockerId=null;}
  for(const t of media?.listTasks()||[])media.cancel(t.id);
  imageTools?.close();
  if(pickerWindow&&!pickerWindow.isDestroyed())pickerWindow.destroy();
  try{if(browser)await Promise.race([browser.close(),new Promise(resolve=>setTimeout(resolve,8000))]);}catch(error){logger.error('shutdown browser',error);}
  try{store?.close();}catch(error){logger.error('shutdown database',error);}
  logger.info('exit',String(code));app.exit(code);
}
async function fatal(error){
  logger.error('startup/runtime',error);
  if(error&&error.cause)logger.error('startup/runtime:cause',error.cause);
  if(smoke){try{atomicWriteFile(smokeReport,Buffer.from(JSON.stringify({ok:false,token:smokeToken,error:safeMessage(error),version:app.getVersion(),platform:process.platform,arch:process.arch})));}catch{}await shutdown(1);return;}
  if(fatalShowing)return;fatalShowing=true;
  try{await dialog.showMessageBox({type:'error',title:'Nexora Studio 启动或运行失败',message:safeMessage(error),detail:'已保存的数据不会被清空。请把以下日志文件发来排查：\n'+logger.filename,buttons:['关闭软件']});}finally{await shutdown(1);}
}
process.on('uncaughtException',error=>{void fatal(error);});
process.on('unhandledRejection',error=>{void fatal(error instanceof Error?error:Error(String(error)));});
app.on('before-quit',event=>{if(!closing){event.preventDefault();void shutdown(0);}});
app.on('window-all-closed',()=>{if(!closing)app.quit();});

if(!smoke&&!app.requestSingleInstanceLock()){app.exit(0);}
else{
  app.on('web-contents-created',(_event,contents)=>{contents.on('will-attach-webview',event=>event.preventDefault());});
  app.on('second-instance',()=>{if(mainWindow){if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();}});
  app.whenReady().then(async()=>{
    logger.info('startup','Nexora Studio '+app.getVersion()+' / '+process.platform+' / '+process.arch);
    Menu.setApplicationMenu(null);
    session.defaultSession.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    session.defaultSession.setPermissionCheckHandler(()=>false);
    store=await openStore({dataDir});vault=new Vault({dataDir,safeStorage});domain=createDomain(store);google=new GoogleService(vault);
    try{const reconciled=domain.reconcilePostedJobs();if(reconciled.length)logger.info('启动自动校正已发布任务',JSON.stringify({count:reconciled.length,jobIds:reconciled}));}catch(error){logger.error('reconcile posted jobs',error);}
    imageTools=createImageTools({BrowserWindow,nativeImage,logger});
    const catalog=JSON.parse(fs.readFileSync(path.join(app.getAppPath(),'assets','background_catalog.json'),'utf8'));
    media=new MediaService({store,dataDir,google,vault,imageTools,emit:notify,catalog});
    registerProtocol({protocol,appPath:app.getAppPath(),media});
    musePool=createMusePoolService({store,vault,BrowserWindow,session,emit:notify,logger});
    // V8.1.89: 默认全部走纯本地内置多路由 Facebook 引擎，不再自动预热 Muse 网页账号池、不再把 Muse 账号池挂入日常发帖/改帖调用链。
    ai=new AIService({store,vault,musePool:null});browser=createBrowserService({store,vault,dataDir,media,logger,ai,emit:notify,writeClipboard:(txt)=>{try{clipboard.writeText(String(txt||''));}catch{}},onTaskDone:(task)=>{if(task?.type==='publish'&&task?.status==='succeeded'&&task?.publishedRecordId&&postEditScheduler&&typeof postEditScheduler.autoEnrollPublishedRecord==='function')setImmediate(()=>{Promise.resolve().then(()=>postEditScheduler.autoEnrollPublishedRecord(task.publishedRecordId)).catch(()=>{});});if(scheduler&&typeof scheduler.tick==='function')setImmediate(()=>{Promise.resolve().then(()=>scheduler.tick()).catch(()=>{});});if(nurtureScheduler&&typeof nurtureScheduler.tick==='function')setImmediate(()=>{Promise.resolve().then(()=>nurtureScheduler.tick()).catch(()=>{});});if(sheetAutomation&&typeof sheetAutomation.onBrowserTaskDone==='function')setImmediate(()=>{Promise.resolve().then(()=>sheetAutomation.onBrowserTaskDone(task)).catch(()=>{});});if(postEditScheduler&&typeof postEditScheduler.onBrowserTaskDone==='function')setImmediate(()=>{Promise.resolve().then(()=>postEditScheduler.onBrowserTaskDone(task)).catch(()=>{});});}});
    museMcp=createMuseMcpServer({store,vault,browser,musePool,dataDir,resourcesPath:process.resourcesPath||'',version:app.getVersion(),logger,emit:notify});
    scheduler=createScheduler({store,browser,emit:schedulerEmit,intervalMs:5000,autoTick:true,logger,version:app.getVersion()});nurtureScheduler=createNurtureScheduler({store,browser,domain,emit:notify,logger,intervalMs:10000,autoTick:true});sheetAutomation=createSheetAutomation({store,domain,google,media,browser,scheduler,emit:notify,logger,rankHealthyAccountsForPage:domainModule.rankHealthyAccountsForPage,tickIntervalMs:15000,autoTick:true});postEditScheduler=createPostEditScheduler({store,browser,emit:notify,logger,rankHealthy:domainModule.rankHealthyAccountsForPage,intervalMs:5000,autoTick:true});backups=createBackups({store,dataDir,vault,isBusy:busy});
    const defaultUpdateRepo=(()=>{try{const pkg=JSON.parse(fs.readFileSync(path.join(app.getAppPath(),'package.json'),'utf8'));return String(pkg?.nexoraUpdate?.repo||'').trim();}catch{return '';}})();
    updater=createUpdater({
      currentVersion:app.getVersion(),
      defaultRepo:defaultUpdateRepo,
      updatesDir:path.join(userData,'updates'),
      getRepo:()=>store?.read()?.settings?.updateRepo||'',
      isBusy:()=>operations.size>0||allTasks().some(t=>['queued','running'].includes(t.status))||(store?.read()?.jobs||[]).some(j=>j.status==='running'||j.status==='rechecking'),
      onStateChange:(_st,{major}={})=>{if(major)notify();},
      logger,
      quitApp:()=>void shutdown(0),
      cleanOnStart:argv.includes('--updated'),
    });
    store.subscribe(notify);
    const triggerAutoUpdateCheck=()=>{
      try{
        if(closing||!updater)return;
        if(store?.read()?.settings?.autoCheckUpdates===false)return;
        if(!updater.resolveRepo?.())return;
        const cur=updater.getState?.();
        if(cur&&['checking','downloading','downloaded','installing'].includes(cur.status))return;
        updater.check({silent:true}).catch(()=>{});
      }catch{}
    };
    // V8.1.7: 休眠恢复后重新核对未执行的定时任务（tick 内另有 >60 秒
    // 间隔检测兜底；这里是系统事件，恢复后立即 tick 一次，不等下一轮）。
    try { powerMonitor.on('resume', () => { logger.info('scheduler', '电脑从休眠恢复，重新核对未执行的定时任务'); if (scheduler && typeof scheduler.tick === 'function') void scheduler.tick().catch(error => logger.error('scheduler resume', error)); if (sheetAutomation && typeof sheetAutomation.tick === 'function') void sheetAutomation.tick().catch(error => logger.error('sheetAutomation resume', error)); if (postEditScheduler && typeof postEditScheduler.tick === 'function') void postEditScheduler.tick().catch(error => logger.error('postEditScheduler resume', error)); if (!smoke && app.isPackaged && process.env.MUSE_DISABLE_AUTO_UPDATE !== '1') { const lastCheckedAt = Date.parse(updater?.getState?.()?.checkedAt || ''); if (!Number.isFinite(lastCheckedAt) || Date.now() - lastCheckedAt >= AUTO_UPDATE_POLL_INTERVAL_MS) { const t = setTimeout(triggerAutoUpdateCheck, 8000); t.unref?.(); } } }); powerMonitor.on('suspend', () => { logger.info('scheduler', '电脑即将进入休眠，定时任务在休眠期间无法执行'); }); } catch (error) { logger.error('power monitor', error); }
    // V8.1.7: 每次工作区变化都重新评估托盘菜单与防休眠持有（store.update
    // 是同步触发的监听，托盘因此实时反映调度器状态；渲染进程的
    // bootstrap 5 秒刷新另外负责状态面板）。
    store.subscribe(()=>{updateTray();evaluateSleepBlocker();scheduleBatchWatch();});
    ipcMain.handle('muse:call',async(event,method,payload={})=>{
      try{assertSender(event);if(typeof method!=='string'||!payload||typeof payload!=='object'||Array.isArray(payload)||hasUnsafeProtoKey(payload)||Buffer.byteLength(JSON.stringify(payload))>64*1024*1024)throw Error('请求格式或大小无效');const data=await dispatch(method,payload);if(['keys:save','accounts:secrets'].includes(method))notify();return{ok:true,data};}
      catch(error){logger.error('operation '+String(method).slice(0,60),error);return{ok:false,error:safeMessage(error)};}
    });
    const win=await createWindow();
    // V8.1.62: 后台静默把旧版用 Reels 封面生成的缩略图替换为帖文实际素材的真实缩略图（纯本地提帧，不阻塞启动）。
    if(!smoke){const coverThumbTimer=setTimeout(()=>{media?.repairCoverThumbs?.().catch(()=>{});},2500);coverThumbTimer.unref?.();}
    // V8.1.7: 托盘 / 自启 / 防休眠在主窗口建好后初始化；托盘提示里的
    // 倒计时每 30 秒刷新一次（菜单本身在每次工作区变化时重建）。
    createTray();applyLoginItem(store.read().settings);evaluateSleepBlocker();
    trayTimer=setInterval(()=>updateTray(),30000);trayTimer.unref?.();
    // V8.1.79 / V8.1.89: 自动定时采集最近 N 天专页帖文 + 参与改帖/改后待刷新帖文（结果实时同步到「发布记录与采集」和「改帖总览与增长复盘」）
    const tickAutoCollect=()=>{
      try{
        if(closing||!store||!browser)return;
        const sNow=store.read();
        const st=sNow?.settings||{};
        if(st.autoCollectEnabled!==true)return;
        const activeCollect=allTasks().some(t=>['collect','metrics'].includes(t.type)&&['queued','running'].includes(t.status));
        if(activeCollect)return;
        const intervalMin=Math.max(5,Math.min(1440,Number(st.autoCollectIntervalMinutes)||60));
        const lastMs=Date.parse(String(st.autoCollectLastRunAt||''));
        if(Number.isFinite(lastMs)&&Date.now()-lastMs<intervalMin*60000)return;
        const validIds=new Set((sNow.accounts||[]).map(a=>String(a.id)));
        const chosenAccounts=(Array.isArray(st.collectAccounts)&&st.collectAccounts.length?st.collectAccounts:[st.collector]).map(x=>String(x||'').trim()).filter(id=>id&&validIds.has(id));
        if(!chosenAccounts.length)return;
        const days=Math.max(1,Math.min(90,Number(st.autoCollectDays)||7));
        const tz=st.timezone||'Europe/Athens';
        const rangeKey=days===1?'today':String(days);
        const editsByRec=new Map();
        for(const pe of sNow.postEdits||[]){
          if(!pe||!pe.recordId)continue;
          if(!editsByRec.has(pe.recordId))editsByRec.set(pe.recordId,[]);
          editsByRec.get(pe.recordId).push(pe);
        }
        const dueRecs=(sNow.records||[]).filter(r=>{
          if(!r||!r.link||!domainModule.isPagePublishRecord(r,sNow))return false;
          if(inCollectRange(r.published,rangeKey,tz))return true;
          const rEdits=editsByRec.get(r.id);
          if(!rEdits||!rEdits.length)return false;
          // 参与改帖的帖文：若有待执行轮次、在最近 N 天内执行过改帖、或改后尚未刷新采集，均自动纳入采集并实时更新「改帖总览」
          if(rEdits.some(e=>e.status==='scheduled'||e.status==='queued'))return true;
          if(rEdits.some(e=>e.status==='succeeded'&&e.executedAt&&inCollectRange(e.executedAt,rangeKey,tz)))return true;
          const lastExecMs=rEdits.filter(e=>e.status==='succeeded').reduce((mx,e)=>Math.max(mx,Date.parse(e.executedAt||'')||0),0);
          const capMs=Date.parse(r.captured||'');
          if(lastExecMs>0&&(!Number.isFinite(capMs)||capMs<=lastExecMs+2000))return true;
          return false;
        });
        if(!dueRecs.length)return;
        const nowIso=new Date().toISOString();
        store.update('记录自动定时采集时间',s=>{s.settings.autoCollectLastRunAt=nowIso;});
        browser.collect(chosenAccounts,dueRecs.map(r=>r.id),{range:rangeKey,silent:st.collectSilent===true,auto:true});
        logger.info('自动定时采集已触发',JSON.stringify({accounts:chosenAccounts.length,records:dueRecs.length,days,intervalMin,silent:st.collectSilent===true}));
      }catch(e){logger.warn('auto-collect:tick',String(e?.message||e));}
    };
    if(!smoke){autoCollectInterval=setInterval(tickAutoCollect,60000);autoCollectInterval.unref?.();}
    if(!smoke&&app.isPackaged&&process.env.MUSE_DISABLE_AUTO_UPDATE!=='1'){
      autoUpdateTimer=setTimeout(triggerAutoUpdateCheck,AUTO_UPDATE_INITIAL_DELAY_MS);
      autoUpdateTimer.unref?.();
      autoUpdateInterval=setInterval(triggerAutoUpdateCheck,AUTO_UPDATE_POLL_INTERVAL_MS);
      autoUpdateInterval.unref?.();
    }
    if(smoke)await runSmoke(win);
  }).catch(fatal);
}
