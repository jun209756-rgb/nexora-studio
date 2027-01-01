'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const ALLOWED_BROWSER_BASENAMES = new Set([
  'chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe',
  'chrome', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable',
  'chromium', 'chromium-browser', 'google chrome', 'microsoft edge', 'brave browser',
]);
function validateBrowserExecutablePath(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/[\x00-\x1f]/.test(s)) throw new Error('浏览器路径包含非法控制字符。');
  if (/^(?:\\\\|\/\/)/.test(s)) throw new Error('浏览器路径不能使用网络共享路径（UNC）。');
  const base = path.basename(s).toLowerCase();
  if (!ALLOWED_BROWSER_BASENAMES.has(base)) throw new Error('仅支持选择 Chrome / Edge / Chromium 等受支持浏览器的可执行程序。');
  return s;
}
const {normalizeZoomFactor, migrateZoomSettings} = require('./zoom.cjs');
const {clampMaxBrowsers, DEFAULT_MAX_BROWSERS} = require('./browser-queue.cjs');
const {parseMemberCount, formatMemberCount} = require('./member-count.cjs');
const {clampPreflightPageLoadWaitMs, clampPreflightContentWaitMs, clampPreflightContentCheckCount, clampManualWaitMs, clampPostPublishCheckWaitMs, DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS, DEFAULT_PREFLIGHT_CONTENT_WAIT_MS, DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT, DEFAULT_POST_PUBLISH_CHECK_WAIT_MS} = require('./browser-preflight.cjs');
const {clampWarmUpDurationMs, DEFAULT_WARMUP_DURATION_MS} = require('./browser-warmup.cjs');
const {normalizeNurtureState, normalizeNurtureSettings, normalizeNurturePost, normalizeNurtureJob, planNurtureBulkSchedule, countAccountJobsOnDate, countPostTotalUses, zonedClockParts, NURTURE_JOB_STATUSES} = require('./nurture.cjs');
const {normalizeSheetAutomationState} = require('./sheet-automation.cjs');
const {normalizePostEdit} = require('./post-edit-summary.cjs');
const {normalizeAutoEditConfig, normalizePostAutoEditPolicy} = require('./auto-edit-rules.cjs');
const {normalizeMusePoolState} = require('./muse-pool.cjs');
const {normalizeUpdateRepo} = require('./updater.cjs');
const LISTS = ['pages','groups','accounts','posts','pools','bindings','jobs','records','backgrounds','media','logs','analyses','batches','postEdits'];
const ENTITY_KINDS = ['pages','groups','accounts','posts','backgrounds'];
const JOB_STATUSES = new Set(['draft','queued','armed','waiting_interval','running','awaiting_review','needs_review','rechecking','posted','paused','canceled','failed','awaiting_manual']);
// V8.1.7 状态机 (见 scheduler.cjs 头注):
//   draft            草稿, 未启用, tick 永不派发; start() 可启用。
//   armed            等待定时, 已启用; 到时间由 tick 自动派发, 无需手动启动。
//   queued           排队等待, 时间已到但在等浏览器资源 (账号忙 / 并发已满);
//                    只有携带 armedAt (曾经被启用过) 的 queued 才可派发,
//                    旧版本遗留的 queued (无 armedAt) 需经 jobs:activate-legacy
//                    一次性确认后才变 armed, 绝不静默批量激活。
//   waiting_interval 等待同专页发布间隔; 间隔到了由 tick 自动派发。
//   running / awaiting_review / rechecking / posted / paused /
//   needs_review / failed / canceled 语义不变。
// 合法转移见 scheduler.cjs 的 JOB_TRANSITIONS。
const SETTINGS = new Set(['timezone','collector','collectAccounts','collectSilent','editPostSilent','autoCollectEnabled','autoCollectIntervalMinutes','autoCollectDays','autoCollectLastRunAt','pinnedCommentPresets','geminiModel','groqModel','graphVersion','aiLabel','defaultFbAiLabel','defaultWhatsappButton','aiVisionSendScreenshot','aiVisionBlockSensitivePages','keyRotationDays','autoCheckUpdates','updateRepo','driveFolder','browserPath','publishIntervalMinutes','defaultPageIntervalMinutes','defaultScheduleDelayMs','autoThumb','autoMetrics','autoLink','browserLimit','pageLimit','commentReview','commentTemplates','likeReview','windows','restrictWindows','pageMode','showBrowserWindow','showClickIndicator','operationPaceMs','previewBeforePublish','autoLoginOnTask','autoSelectPageIdentity','warmUpBeforePost','warmUpDurationMs','backgroundCollect','zoomFactor','uiScale','groupsViewMode','accountsViewMode','poolsViewMode','postsViewMode','customGroups','groupPageBindings','maxBrowsers','autoCloseBrowserAfterPost','autoCloseBrowserAfterDiagnostics','humanLikeSession','preflightPageLoadWaitMs','preflightContentWaitMs','preflightContentCheckCount','preflightHomeCheckWaitMs','preflightPageCheckWaitMs','preflightGroupCheckWaitMs','preflightManualPreviewMs','postPublishCheckWaitMs','postPublishDisplayCheckWaitMs','postPublishManualViewMs','schedulerEnabled','overdueMaxMinutes','overduePolicy','failedJobRetryEnabled','failedJobRetryDelayMinutes','failedJobMaxRetries','minimizeToTray','closeToTray','openAtLogin','preventSleepWhenPending','autoCloseSweepStrayTabs']);
// V8.1.12 B 路：backgroundCollect 已废弃（采集只走账号浏览器，不再
// 读这个键）。稳妥起见仍留在 SETTINGS 里：旧库里的存量值能正常加载，
// settings:save 收到旧键也不报错；只是不再有任何代码读它，新库
// defaultState 里也不再带它。
// `zoomFactor` (0.6-1.75, step 0.05, default 1) is the only live zoom
// source — see src/main/zoom.cjs. `uiScale` stays in this set only so an
// old saved value is accepted as a migration input; saveSettings and
// validateState convert it to `zoomFactor` and delete it, never store it.
const HASH = /^[a-f0-9]{64}$/;
// V8.1.10 发布模式 (A 路): 7 种彼此独立的模式, 一条帖文同一时间只
// 有一种。① text 普通文字 ② image 普通图片 ③ text_image 普通图文
// ④ bg_text 彩色背景文字 ⑤ bg_text_image 彩色背景文案+原始图片
// ⑥ video 视频 ⑦ local_composite 本地图片拼接 (独立可选)。
// 彩色背景 (④⑤) 由 Facebook 按背景样式 ID (text_format_preset_id)
// 渲染: 正文 message.text + 背景样式 ID + 原始图片附件三部分独立,
// 绝不把正文画进图片, 也绝不用本地拼接图代替。⑦ 是唯一允许本地
// 拼接图的模式, 且只在用户明确选 ⑦ 时才生成/使用拼接图。
const PUBLISH_MODES = ['text','image','text_image','bg_text','bg_text_image','video','local_composite','reels'];
// V8.1.95: 帖文类型：
//   1 文字帖 = 纯文字，不加彩色背景
//   2 图文帖 = 图片 或 图片＋文字，不加彩色背景（内部 image / text_image）
//   3 彩帖   = 文字＋彩色背景（背景图 ID）
//   4 视频帖 = Facebook 普通视频发布
//   5 合成图 = Facebook 原生彩色背景图文（上方按背景图 ID 渲染彩底文字 + 下方附带原始图片，支持单图多传，绝非本地拼接）
//   6 Reels  = 视频＋封面
//   local_composite = 仅当用户显式指定“本地拼接 / 拼接图”时才使用本地拼图
const PUBLISH_MODE_LABELS = {text:'1 文字帖',image:'2 图文帖',text_image:'2 图文帖',bg_text:'3 彩帖',bg_text_image:'5 合成图（背景ID+原图）',video:'4 视频帖',local_composite:'5 合成图（本地拼接）',reels:'6 Reels'};
const PUBLISH_MODE_ALIASES = {
  text:['1','①','1文字帖','①普通文字','普通文字','文字','文字帖','文字贴','纯文字','纯文','textpost'],
  image:['图片','图片帖','图片贴','纯图','纯图片','单图','多图','photo','imagepost'],
  text_image:['2','②','2图文帖','2图文贴','③普通图文','普通图文','图文','图文帖','图文贴','图文并茂','图片加文字','图片+文字','图片＋文字','文字+图片','文字＋图片','textimage'],
  bg_text:['3','③','3彩帖','3彩贴','彩帖','彩贴','彩色帖','彩色贴','④彩色背景文字','彩色背景文字','彩色背景','背景文字','彩背文字','彩色背景帖','bgtext'],
  video:['4','④','4视频帖','4视频贴','⑥视频','视频','视频帖','视频贴','普通视频','专页视频','videopost'],
  bg_text_image:['5','⑤','5合成图','合成图','bgtextimage','⑤彩色背景文案+原始图片','⑤彩色背景文案＋原始图片','彩色背景图文','彩色背景文案+原始图片','彩色背景文案＋原始图片','背景图文','彩帖图文','彩帖加图','彩底图文'],
  local_composite:['⑦本地图片拼接','本地图片拼接','合成','拼图','本地拼接','拼接图','composite','localcomposite'],
  reels:['6','⑥','6reels','⑧reels短视频','reels','reel','reels帖文','reels帖','reels贴','reels短视频','reels视频','短视频','短视频帖','短视频贴']
};
function normalizePublishModeInput(value) {
  const raw = text(value);
  if (!raw) return '';
  if (PUBLISH_MODES.includes(raw)) return raw;
  const key = raw.replace(/[（(].*?[）)]/g, '').replace(/[\s_·•\-—–/.、]+/g, '').toLowerCase();
  if (PUBLISH_MODES.includes(key)) return key;
  for (const [mode, list] of Object.entries(PUBLISH_MODE_ALIASES)) {
    if (list.includes(key)) return mode;
  }
  return null;
}
const COVER_URL_HOSTS = ['drive.google.com','docs.google.com','drive.usercontent.google.com','googleusercontent.com','*.googleusercontent.com','fbcdn.net','*.fbcdn.net','fbsbx.com','*.fbsbx.com'];
function validateCoverLink(value) {
  const raw = text(value);
  if (!raw) return '';
  try { singleDriveId(raw); return raw; } catch {}
  return safeURL(raw, COVER_URL_HOSTS, true);
}
// Facebook 彩色背景样式 ID: 字符串保存, 绝不用数字 (长 ID 会丢精度)。
// 与本地背景图片文件 ID (backgrounds 行的 mediaId, 媒体索引 sha256)
// 是两个命名空间, 绝不能混用: 前者发给 Facebook, 后者只找本地缓存图。
const BG_ID_RE = /^\d{5,30}$/;
function hasOriginalMedia(post) { return !!((post||{}).mediaId || (post||{}).drive); }
// 按帖文当前字段推导发布模式 (纯函数)。显式手动模式优先; 否则:
// 有 bgId → ④/⑤ (有原始素材就是 ⑤); 无 bgId 时, 有合成图且无 bgId
// 的旧帖文 → ⑦; 视频 mime → ⑥; 其余按有无正文/素材分 ①②③。
// 注意: bgId + compositeMedia 的旧帖文推导为 ④/⑤, 合成图只作
// 历史标记 (见 isLegacyCompositePost), 不再参与发布。
function resolvePublishMode(post = {}, explicit) {
  const p = post || {};
  if (explicit && PUBLISH_MODES.includes(explicit)) return explicit;
  if (typeof p.publishMode === 'string' && PUBLISH_MODES.includes(p.publishMode) && p.publishModeSource === 'manual') return p.publishMode;
  // V8.1.95: 视频永远是视频帖；背景图 ID＋图片＝Facebook 原生彩底图文（bg_text_image：上方彩底卡+下方原图，绝非本地拼接）；
  // 背景图 ID＋纯文字＝3 彩帖（bg_text）；仅当无背景图 ID 但已有本地拼接图，或显式手动选 local_composite 时才走本地拼接。
  if (String(p.mediaMime || '').startsWith('video/')) return 'video';
  if (p.bgId) return hasOriginalMedia(p) ? 'bg_text_image' : 'bg_text';
  if (p.compositeMedia) return 'local_composite';
  if (hasOriginalMedia(p)) return String(p.foreign || '').trim() ? 'text_image' : 'image';
  return 'text';
}
function isBackgroundMode(mode) { return mode === 'bg_text' || mode === 'bg_text_image'; }
// 历史错误拼接图: V8.1.8 把彩色背景+正文+原图拼成一张图的做法是错
// 的。这类帖文 (有 bgId 又有 compositeMedia) 的拼接图文件保留、不删,
// 但永远不再用于发布; 界面与日志必须明确标记出来。
function isLegacyCompositePost(post) {
  const p = post || {};
  if (!p.compositeMedia || !p.bgId) return false;
  // 手动选了模式 ⑦ 的帖文, 拼接图就是它的正常资产, 不是历史错误。
  return resolvePublishMode(p) !== 'local_composite';
}
function legacyCompositeNote(post) {
  if (!isLegacyCompositePost(post)) return '';
  return '历史拼接图已停用：本帖文在 V8.1.8 下生成过一张上下拼接图（背景＋正文＋原图拼成一张），该做法已被纠正；拼接图文件保留在本地，不会删除，也绝不会再用于发布。彩色背景模式只发原始正文＋背景样式 ID' + (post.bgId ? ' ' + String(post.bgId) : '') + '＋原始图片。';
}
// 任务行的发布模式推导 (纯函数, 供迁移/校验补字段): 旧任务没有
// publishMode 时按快照字段推导; 有合成图又有 bgId 的旧任务是历史
// 错误拼接任务, 推导为彩色背景模式并打 legacyComposite 标记。
function resolveJobPublishMode(job = {}) {
  const j = job || {};
  if (typeof j.publishMode === 'string' && PUBLISH_MODES.includes(j.publishMode)) return j.publishMode;
  if (j.assetComposite && j.bgId) return j.assetMedia && j.assetMedia !== j.assetComposite ? 'bg_text_image' : 'bg_text';
  if (j.assetComposite) return 'local_composite';
  if (j.bgId) return (j.assetMedia || j.assetDrive) ? 'bg_text_image' : 'bg_text';
  if (String(j.assetMime || '').startsWith('video/')) return 'video';
  if (j.assetMedia || j.assetDrive) return String(j.caption || '').trim() ? 'text_image' : 'image';
  return 'text';
}
function markLegacyJob(job) {
  if (!job || typeof job !== 'object') return job;
  // 显式模式 ⑦ 的任务, 拼接图是正常资产; 其余有合成图又有 bgId 的
  // 任务是 V8.1.8 的历史错误拼接任务, 打标记, 不再用拼接图发布。
  if (job.assetComposite && job.bgId && resolveJobPublishMode(job) !== 'local_composite') { job.legacyComposite = true; job.legacyCompositeNote = '历史拼接图任务：排帖时保存的是 V8.1.8 的上下拼接图；彩色背景模式下该拼接图不再用于发布，如需发布请取消后按彩色背景模式重新排帖。'; }
  return job;
}
const clone = value => structuredClone(value);
const now = () => new Date().toISOString();
const uid = prefix => prefix + '_' + crypto.randomUUID();
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function text(value) { return value == null ? '' : String(value).trim(); }
function identifier(value) {
  const result = text(value).replace(/^'/,'');
  if (!result || result.length > 160 || /[\x00-\x1f\\/]/.test(result) || ['__proto__','constructor','prototype'].includes(result)) throw new Error('编号无效。');
  return result;
}
function dateISO(value) { const d = new Date(value); if (!value || !Number.isFinite(d.getTime())) throw new Error('请选择有效的日期与时间。'); return d.toISOString(); }
function safeURL(value, hosts, required = false) {
  if (!text(value)) { if (required) throw new Error('链接不能为空。'); return ''; }
  let u; try { u = new URL(text(value)); } catch { throw new Error('链接格式无效。'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.port && u.port !== '443' || !hosts.some(h=>u.hostname === h || h.startsWith('*.') && u.hostname.endsWith(h.slice(1)))) throw new Error('链接来源无效，请使用对应平台的 HTTPS 链接。');
  return u.href;
}
function facebookURL(value, post = false) {
  const normalized = safeURL(value, ['facebook.com','*.facebook.com','fb.watch'], true);
  const u = new URL(normalized);
  const groupDetail = /^\/groups\/[^/]+\/?$/.test(u.pathname) && /^\d+$/.test(u.searchParams.get('multi_permalinks') || '') && u.searchParams.getAll('multi_permalinks').length === 1;
  if (post && !(groupDetail || u.hostname === 'fb.watch' && u.pathname !== '/' || /\/(?:posts|permalink|reels?|videos|share|photo(?:\.php)?|story\.php|watch|my_pending_content|pending_posts)(?:\/|$)/i.test(u.pathname) || ['story_fbid','fbid','v'].some(k=>u.searchParams.has(k)))) throw new Error('请粘贴实际帖文链接，不能使用专页或小组首页。');
  return normalized;
}
function canonicalPostURL(value) {
  const u = new URL(facebookURL(value,true)); let m;
  if ((m=u.pathname.match(/^\/groups\/([^/]+)\/(?:posts|permalink)\/([^/]+)\/?$/))) return 'group:'+m[1]+':'+m[2];
  if ((m=u.pathname.match(/^\/groups\/([^/]+)\/(?:my_pending_content|pending_posts)\/?$/))) return 'group-pending:'+m[1]+':'+(u.hash.replace(/^#/,'')||'0');
  if ((m=u.pathname.match(/^\/groups\/([^/]+)\/?$/)) && /^\d+$/.test(u.searchParams.get('multi_permalinks')||'') && u.searchParams.getAll('multi_permalinks').length===1) return 'group:'+m[1]+':'+u.searchParams.get('multi_permalinks');
  if (u.searchParams.has('story_fbid') && u.searchParams.has('id')) return 'post:'+u.searchParams.get('id')+':'+u.searchParams.get('story_fbid');
  if ((m=u.pathname.match(/\/([^/]+)\/posts\/([^/]+)/))) return 'post:'+m[1]+':'+m[2];
  if ((m=u.pathname.match(/\/(?:reels?|videos)\/([^/]+)/))) return 'video:'+m[1];
  if (u.searchParams.has('v')) return 'video:'+u.searchParams.get('v');
  if (u.searchParams.has('fbid')) return 'photo:'+u.searchParams.get('fbid');
  for (const key of [...u.searchParams.keys()]) if (/^(?:__|ref|mibextid|fbclid|rdid|sfnsn)/.test(key)) u.searchParams.delete(key);
  u.hostname = u.hostname === 'fb.watch' ? 'fb.watch' : 'facebook.com'; u.hash=''; u.searchParams.sort();
  return u.href.replace(/\/$/,'');
}
function singleDriveId(value) {
  const raw = text(value);
  if (/^[A-Za-z0-9_-]{10,200}$/.test(raw)) return raw;
  const url = safeURL(raw,['drive.google.com','docs.google.com','drive.usercontent.google.com'],true);
  const u = new URL(url);
  if (/\/(?:folders|spreadsheets|document|presentation)\//.test(u.pathname)) throw new Error('素材需要单个图片或视频的 Drive 链接，不能使用文件夹或表格链接。');
  const id = u.pathname.match(/\/(?:file\/d|d)\/([A-Za-z0-9_-]+)/)?.[1] || u.searchParams.get('id');
  if (!id || !/^[A-Za-z0-9_-]{10,200}$/.test(id)) throw new Error('无法识别 Google Drive 文件 ID。');
  return id;
}
// V8.1.15: 支持 Google 表格单个单元格放 2 个或更多链接（换行、逗号、分号、空格或连续粘贴的 https:// 均可），
// 拆成多图列表；单链接行为与旧版完全一致。
function splitDriveEntries(value) {
  const raw = text(value);
  if (!raw) return [];
  const separated = raw.replace(/(https?:\/\/)/gi, '\n$1');
  return separated.split(/[\r\n,;，；|\s]+/).map(s => s.trim()).filter(Boolean);
}
function driveIds(value) {
  const parts = splitDriveEntries(value);
  if (!parts.length) throw new Error('链接不能为空。');
  const out = [];
  for (const part of parts) {
    const id = singleDriveId(part);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}
function driveId(value) {
  const ids = driveIds(value);
  return ids.length === 1 ? ids[0] : ids.join(',');
}
function count(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('互动数量必须是非负整数；不知道时请留空。');
  return n;
}
const GROUPABLE_KINDS = ['posts','groups','accounts'];
function normalizeCustomGroups(raw) {
  const out = {posts:[], groups:[], accounts:[]};
  if (!object(raw)) return out;
  for (const kind of GROUPABLE_KINDS) {
    const seen = new Set();
    for (const item of Array.isArray(raw[kind]) ? raw[kind] : []) {
      const name = text(item).slice(0, 40);
      if (!name || name === '未分组' || name === '全部' || seen.has(name)) continue;
      seen.add(name);
      out[kind].push(name);
      if (out[kind].length >= 200) break;
    }
  }
  return out;
}
function defaultState() {
  return {...Object.fromEntries(LISTS.map(k=>[k,[]])), settings:{timezone:'Europe/Athens',collector:'',collectAccounts:[],collectSilent:false,editPostSilent:false,autoCollectEnabled:false,autoCollectIntervalMinutes:60,autoCollectDays:7,autoCollectLastRunAt:'',pinnedCommentPresets:[],geminiModel:'',groqModel:'',graphVersion:'v27.0',aiLabel:true,defaultFbAiLabel:false,defaultWhatsappButton:false,aiVisionSendScreenshot:true,aiVisionBlockSensitivePages:true,keyRotationDays:90,autoCheckUpdates:true,updateRepo:'',driveFolder:'',browserPath:'',publishIntervalMinutes:15,defaultPageIntervalMinutes:15,defaultScheduleDelayMs:DEFAULT_SCHEDULE_DELAY_MS,autoThumb:true,autoMetrics:true,autoLink:true,browserLimit:1,pageLimit:1,showBrowserWindow:true,showClickIndicator:true,operationPaceMs:280,previewBeforePublish:true,autoLoginOnTask:true,autoSelectPageIdentity:true,warmUpBeforePost:true,warmUpDurationMs:DEFAULT_WARMUP_DURATION_MS,zoomFactor:1,groupsViewMode:'card',accountsViewMode:'card',poolsViewMode:'card',customGroups:{posts:[],groups:[],accounts:[]},maxBrowsers:DEFAULT_MAX_BROWSERS,autoCloseBrowserAfterPost:true,autoCloseBrowserAfterDiagnostics:true,preflightPageLoadWaitMs:DEFAULT_PREFLIGHT_PAGE_LOAD_WAIT_MS,preflightContentWaitMs:DEFAULT_PREFLIGHT_CONTENT_WAIT_MS,preflightContentCheckCount:DEFAULT_PREFLIGHT_CONTENT_CHECK_COUNT,preflightHomeCheckWaitMs:DEFAULT_TARGET_CHECK_WAIT_MS,preflightPageCheckWaitMs:DEFAULT_TARGET_CHECK_WAIT_MS,preflightGroupCheckWaitMs:DEFAULT_TARGET_CHECK_WAIT_MS,preflightManualPreviewMs:0,postPublishCheckWaitMs:DEFAULT_POST_PUBLISH_CHECK_WAIT_MS,postPublishDisplayCheckWaitMs:DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS,postPublishManualViewMs:0,
      // V8.1.7 调度器总开关与逾期策略 (改后立即生效, 不重启):
      // schedulerEnabled 默认 true; overdueMaxMinutes 默认 60, 0 表示不补发;
      // overduePolicy 'confirm' (默认, 逾期改 paused 等人工确认) /
      // 'reschedule' (按间隔顺延) / 'skip' (取消)。
      schedulerEnabled:true,overdueMaxMinutes:60,overduePolicy:'confirm',
      // V8.1.33/V8.1.34 失败排帖自动换号重试倒计时 + 真人化浏览器会话保活与轮换：
      failedJobRetryEnabled:true,failedJobRetryDelayMinutes:5,failedJobMaxRetries:3,humanLikeSession:true,
      // V8.1.7 后台运行与托盘 (改后立即生效, 不重启): minimizeToTray
      // 默认 true (最小化进托盘); closeToTray 默认 false (关闭即退出);
      // openAtLogin 默认 false (不开机自启); preventSleepWhenPending
      // 默认 false (有待执行任务时才防自动休眠, 不锁显示器)。
      minimizeToTray:true,closeToTray:false,openAtLogin:false,preventSleepWhenPending:false,groupPageBindings:{}},sources:{},nurture:normalizeNurtureState(),sheetAutomation:normalizeSheetAutomationState(),autoEditConfig:normalizeAutoEditConfig(),musePool:normalizeMusePoolState(),revision:0,version:8};
}
const LEGACY_FALSE_PIN_WARNING_RE = /未看到「置顶评论」选项|操作菜单中未看到「置顶评论」选项/i;
function normalizePinnedCommentPresets(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (const item of raw) {
    if (out.length >= 100) break;
    const isStr = typeof item === 'string';
    const rawText = isStr ? item : item?.text;
    const cleanText = String(rawText ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
    if (!cleanText) continue;
    let id = isStr ? '' : String(item?.id ?? '').trim().slice(0, 80);
    if (!id || seenIds.has(id)) id = uid('pinp');
    seenIds.add(id);
    const label = isStr ? '' : String(item?.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const createdAt = (!isStr && validTime(item?.createdAt)) || now();
    out.push({ id, label, text: cleanText, createdAt });
  }
  return out;
}
function normalizeRecordPinnedComments(row) {
  if (!row || typeof row !== 'object') return [];
  const isPagePost = !row.target || row.target === '@page';
  if (typeof row.pinnedCommentError === 'string' && LEGACY_FALSE_PIN_WARNING_RE.test(row.pinnedCommentError)) {
    row.pinnedCommentError = '';
    if (isPagePost && row.pinnedCommentStatus === 'commented_not_pinned') row.pinnedCommentStatus = 'done';
  }
  const out = [];
  const seenIds = new Set();
  if (Array.isArray(row.pinnedComments)) {
    for (const item of row.pinnedComments) {
      if (out.length >= 50 || !item || typeof item !== 'object') continue;
      const cleanText = String(item.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
      if (!cleanText) continue;
      let id = String(item.id ?? '').trim().slice(0, 80);
      if (!id || seenIds.has(id)) id = uid('pinc');
      seenIds.add(id);
      let status = ['done', 'commented_not_pinned'].includes(item.status) ? item.status : 'done';
      if (isPagePost && status === 'commented_not_pinned') status = 'done';
      out.push({
        id,
        text: cleanText,
        status,
        at: validTime(item.at) || '',
        accountId: text(item.accountId).slice(0, 80),
        accountName: text(item.accountName).slice(0, 80),
        source: ['auto_publish', 'manual_pin'].includes(item.source) ? item.source : 'manual_pin',
      });
    }
  }
  const legacyText = String(row.pinnedCommentText ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  if (!out.length && legacyText && !['failed', 'skipped', 'skipped_pending_approval'].includes(row.pinnedCommentStatus)) {
    const status = (isPagePost || row.pinnedCommentStatus !== 'commented_not_pinned') ? 'done' : 'commented_not_pinned';
    out.push({
      id: 'pinc_legacy',
      text: legacyText,
      status,
      at: validTime(row.pinnedCommentAt) || validTime(row.published) || '',
      accountId: text(row.account).slice(0, 80),
      accountName: '',
      source: 'auto_publish',
    });
  }
  if (out.length || Array.isArray(row.pinnedComments)) row.pinnedComments = out;
  return out;
}
function appendRecordPinnedComment(row, { text: rawText = '', status = 'done', error = '', at = now(), accountId = '', accountName = '', source = 'manual_pin' } = {}) {
  if (!row || typeof row !== 'object') return [];
  const cleanText = String(rawText ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  const cleanErr = LEGACY_FALSE_PIN_WARNING_RE.test(String(error || '')) ? '' : String(error || '').slice(0, 300);
  const isPagePost = !row.target || row.target === '@page';
  const normalizedStatus = (status === 'commented_not_pinned' && isPagePost) ? 'done' : status;
  const existing = normalizeRecordPinnedComments(row);
  const stampAt = validTime(at) || now();
  row.pinnedCommentText = cleanText;
  row.pinnedCommentStatus = normalizedStatus;
  row.pinnedCommentError = normalizedStatus === 'done' ? '' : cleanErr;
  row.pinnedCommentAt = stampAt;
  if (cleanText && (normalizedStatus === 'done' || normalizedStatus === 'commented_not_pinned')) {
    const next = [...existing, {
      id: uid('pinc'),
      text: cleanText,
      status: normalizedStatus,
      at: stampAt,
      accountId: text(accountId).slice(0, 80),
      accountName: text(accountName).slice(0, 80),
      source: ['auto_publish', 'manual_pin'].includes(source) ? source : 'manual_pin',
    }].slice(-50);
    row.pinnedComments = next;
    return next;
  }
  return existing;
}
function normalizeGroupPageBindings(raw, validPageIds = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 500) break;
    const g = text(k).slice(0, 40);
    const pid = text(v).slice(0, 40);
    if (!g || !pid) continue;
    if (validPageIds && !validPageIds.has(pid)) continue;
    out[g] = pid;
    count++;
  }
  return out;
}
function clampMediaRepeatCount(raw) {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(10, n);
}
function validatePost(row) {
  if (typeof row.foreign !== 'string' || typeof row.zh !== 'string') throw new Error('引导语与中文引导语必须是文本。');
  if (row.drive) driveId(row.drive);
  if (!row.foreign.trim() && !text(row.drive) && !text(row.mediaId)) throw new Error('引导语可选；不填写时，必须提供图片或视频素材（Google Drive 链接或本地文件）。');
  if (row.promo) { const u=new URL(row.promo); if (u.protocol!=='https:' || u.username || u.password) throw new Error('推广链接必须是 HTTPS 链接。'); }
  // 背景样式 ID 只认字符串形式的数字 (^\d{5,30}$), 绝不接受数字类型
  // (JSON 数字长 ID 会丢精度); 校验前先确认它是字符串。
  if (row.bgId !== undefined && row.bgId !== '' && (typeof row.bgId !== 'string' || !BG_ID_RE.test(row.bgId))) throw new Error('背景样式 ID 应为 5–30 位数字字符串。');
  if (row.publishMode !== undefined && row.publishMode !== '' && !PUBLISH_MODES.includes(row.publishMode)) throw new Error('发布模式无效，应为 ①–⑧ 其中一种。');
  if (row.publishModeSource !== undefined && row.publishModeSource !== '' && !['auto','manual'].includes(row.publishModeSource)) throw new Error('发布模式来源无效。');
  if (isBackgroundMode(row.publishMode) && !row.bgId) throw new Error('彩色背景模式需要填写背景样式 ID。');
  if (row.publishMode === 'video' && !row.drive && !row.mediaId) throw new Error('视频模式需要提供视频素材。');
  if (row.publishMode === 'reels' && !row.drive && !row.mediaId) throw new Error('Reels 模式需要提供视频素材。');
  if (row.cover) validateCoverLink(row.cover);
  // 注意: 模式 ⑦ 本地拼接的顶部图案同样用 bgId 到背景图库取本地图
  // (只本地取图, 不发给 Facebook), 所以 ⑦ 允许带 bgId; bgId 的含
  // 义由 publishMode 决定 (④⑤ = 发给 Facebook 的样式 ID, ⑦ =
  // 本地拼图图案), 不要在这里把两者判为互斥。
}
// 背景样式行归一化 (纯函数, 供 prepareEntity 与 media.cjs 共用):
// 行的 id 就是 Facebook 背景样式 ID (text_format_preset_id, 字符串);
// mediaId 是本地缓存的预览图文件 ID (媒体索引 sha256), 两者绝不混用。
// url / previewUrl 都是预览图链接, 只供软件内展示, 发布时不上传。
// suggestedInk: 'auto' (按背景亮度自动) / '#ffffff' / '#1d1d1f'。
// isValid: true/false, null 表示尚未验证; lastVerifiedAt: ISO 或 ''。
// watermark: 预览图是否自带来源水印 (raz1ner 预览图中央有 Raz1ner
// 字样, 是素材自带的, 不是正文; 发布时 Facebook 按样式 ID 渲染,
// 不会带这个水印)。
function normalizeBackgroundRow(row) {
  const r = {...(row || {})};
  r.id = String(r.id ?? '').trim();
  if (r.id && !BG_ID_RE.test(r.id)) throw new Error('背景样式 ID 应为 5–30 位数字字符串。');
  r.name = text(r.name) || r.id;
  const urlHosts = ['facebook.com','*.facebook.com','fbcdn.net','*.fbcdn.net','googleusercontent.com','*.googleusercontent.com','drive.google.com','proproller-5-post-background-picker.pages.dev','raz1ner.com','*.raz1ner.com'];
  if (r.url !== undefined && r.url !== '') r.url = safeURL(r.url, urlHosts);
  if (r.previewUrl !== undefined && r.previewUrl !== '') r.previewUrl = safeURL(r.previewUrl, urlHosts);
  if (!r.previewUrl) r.previewUrl = r.url || '';
  if (!r.url) r.url = r.previewUrl || '';
  r.category = text(r.category).slice(0, 40);
  r.suggestedInk = ['auto','#ffffff','#1d1d1f'].includes(r.suggestedInk) ? r.suggestedInk : 'auto';
  r.isValid = r.isValid === null || r.isValid === undefined ? null : r.isValid === true;
  r.lastVerifiedAt = validTime(r.lastVerifiedAt) || '';
  r.source = ['manual','catalog','import','picker'].includes(r.source) ? r.source : 'manual';
  r.watermark = r.watermark === null || r.watermark === undefined ? null : r.watermark === true;
  r.mediaId = typeof r.mediaId === 'string' ? r.mediaId : '';
  return r;
}
function validateState(s) {
  if (!object(s) || !object(s.settings) || !object(s.sources)) throw new Error('工作区结构不完整。');
  // V8.1.4: old workspaces still carrying `uiScale` are migrated to the
  // single `zoomFactor` source on load (see src/main/zoom.cjs).
  migrateZoomSettings(s.settings);
  s.settings.customGroups = normalizeCustomGroups(s.settings.customGroups);
  s.settings.pinnedCommentPresets = normalizePinnedCommentPresets(s.settings.pinnedCommentPresets);
  const validPageSet = new Set(Array.isArray(s.pages) ? s.pages.map(p => String(p?.id || '')).filter(Boolean) : []);
  s.settings.groupPageBindings = normalizeGroupPageBindings(s.settings.groupPageBindings, validPageSet.size ? validPageSet : null);
  if (!Number.isSafeInteger(s.revision) || s.revision < 0) throw new Error('工作区版本号无效。');
  const sets = {};
  // V8.1.68 / V8.1.74: 旧库没有“批量发帖批次”或“改帖记录”列表，读入时必须在 LISTS 校验前补空数组（无损迁移）。
  if (!Array.isArray(s.batches)) s.batches = [];
  if (!Array.isArray(s.postEdits)) s.postEdits = [];
  else s.postEdits = s.postEdits.filter(e => e && typeof e === 'object' && e.id).map(normalizePostEdit);
  for (const kind of LISTS) {
    if (!Array.isArray(s[kind]) || s[kind].length > 100000) throw new Error('工作区列表格式无效：'+kind);
    if (s[kind].some(row=>!object(row))) throw new Error('工作区条目格式无效：'+kind);
    sets[kind] = new Set();
    if (!['pools','bindings'].includes(kind)) for (const row of s[kind]) {
      if (['logs'].includes(kind) && !row.id) continue;
      const id = identifier(row.id);
      if (sets[kind].has(id)) throw new Error('存在重复编号：'+kind+' / '+id);
      sets[kind].add(id);
    }
  }
  // One post = one job per (post,page,target). Older builds created one job
  // per account, so merge duplicates on load instead of refusing to open
  // the database. This runs on every validation and is idempotent: once
  // merged, no duplicates remain and the pass is a no-op.
  mergeDuplicateJobs(s);
  for (const row of [...s.pages,...s.groups,...s.accounts]) if (!text(row.name)) throw new Error('名称不能为空。');
  for (const page of s.pages) { if (!/^\d{1,30}$/.test(page.id)) throw new Error('专页 ID 必须是数字。'); if (page.url) facebookURL(page.url); page.maxConcurrentBrowsers = clampPageMaxConcurrentBrowsers(page.maxConcurrentBrowsers); }
  for (const group of s.groups) if (group.url) facebookURL(group.url);
  // V8.1.11 C1 路: 小组人数归一化 (读库时无损纠正, 不抛错致整库
  // 打不开): 非法/负数存值变 null (未知, 不是 0); 更新时间只认
  // 有效 ISO, 否则清空。
  for (const group of s.groups) {
    group.memberCount = group.memberCount == null ? null : parseMemberCount(group.memberCount);
    group.memberCountUpdatedAt = group.memberCount == null ? '' : (validTime(group.memberCountUpdatedAt) || '');
  }
  for (const row of s.accounts) for (const key of Object.keys(row)) if (/password|passwd|totp|secret|cookie|token/i.test(key)) throw new Error('账号凭据不能写入普通数据库。');
  for (const key of Object.keys(s.settings)) if (/password|secret|token|(?:api.?key)|serviceAccount/i.test(key)) throw new Error('密钥只能保存到加密凭据库。');
  for (const row of s.posts) {
    // 旧库读入: 背景样式 ID 一律转字符串 (JSON 数字长 ID 会丢精度);
    // 补发布模式 (手动模式保持, 否则按字段自动推导); 有 bgId 又有
    // 合成图的旧帖文打历史停用标记, 拼接图文件与引用都保留。
    if (row.bgId !== undefined && row.bgId !== '' && row.bgId !== null) row.bgId = String(row.bgId);
    if (typeof row.publishMode !== 'string' || !PUBLISH_MODES.includes(row.publishMode)) { row.publishMode = resolvePublishMode(row); row.publishModeSource = 'auto'; }
    if (row.publishModeSource !== 'manual') row.publishModeSource = 'auto';
    if (row.autoEditPolicy !== undefined) {
      const normPolicy = normalizePostAutoEditPolicy(row.autoEditPolicy);
      if (normPolicy) row.autoEditPolicy = normPolicy;
      else delete row.autoEditPolicy;
    }
    if (isLegacyCompositePost(row)) { row.compositeLegacy = true; row.compositeLegacyNote = legacyCompositeNote(row); }
    else if (!row.compositeMedia) { delete row.compositeLegacy; delete row.compositeLegacyNote; }
    if (!row.legacyInvalid) validatePost(row);
  }
  for (const row of s.backgrounds) {
    // 旧背景行: 样式 ID 转字符串; 预览链接默认沿用 url; 建议墨色 /
    // 有效性 / 验证时间补默认值 (null/'' 表示尚未验证, 不编造)。
    // 坏行 (ID 非数字等) 不在这里抛错致整库打不开, 留给保存时校验;
    // 只做无损归一化。
    if (row.id !== undefined && row.id !== null) row.id = String(row.id);
    try { Object.assign(row, normalizeBackgroundRow(row)); } catch { row.name = text(row.name) || row.id; row.previewUrl = row.previewUrl || row.url || ''; if (!row.url) row.url = row.previewUrl || ''; row.suggestedInk = ['auto','#ffffff','#1d1d1f'].includes(row.suggestedInk) ? row.suggestedInk : 'auto'; row.isValid = row.isValid === null || row.isValid === undefined ? null : row.isValid === true; row.lastVerifiedAt = validTime(row.lastVerifiedAt) || ''; row.source = ['manual','catalog','import','picker'].includes(row.source) ? row.source : 'manual'; row.watermark = row.watermark === null || row.watermark === undefined ? null : row.watermark === true; }
  }
  const requireRef = (kind,id,label) => { if (!sets[kind].has(id)) throw new Error(label+'不存在：'+id); };
  const relations = new Set();
  for (const row of s.pools) {
    requireRef('pages',row.page,'专页'); requireRef('groups',row.group,'小组');
    const key=row.page+'\0'+row.group; if (relations.has(key)) throw new Error('专页小组池存在重复关联。'); relations.add(key);
  }
  const bindings = new Set();
  for (const row of s.bindings) {
    requireRef('pages',row.page,'专页'); requireRef('accounts',row.account,'账号');
    const key=row.page+'\0'+row.account; if (bindings.has(key)) throw new Error('专页账号存在重复绑定。'); bindings.add(key);
  }
  const links=new Set(), records=new Set(), postedPositions=new Set();
  for (const row of s.records) {
    requireRef('pages',row.page,'记录专页'); requireRef('posts',row.post,'记录帖文'); if(row.target!=='@page') requireRef('groups',row.target,'记录小组');
    const link=canonicalPostURL(row.link); const key=recordTuple(row);
    const isRepeatRecord = row.allowRepeat === true || row.contentSnapshot?.allowRepeat === true;
    if(links.has(link)||(!isRepeatRecord&&records.has(key))) throw new Error('发布记录包含重复链接或重复发布位置。');
    links.add(link);
    if(!isRepeatRecord) records.add(key);
    postedPositions.add(tuple(row));
    for(const field of ['likes','comments','shares']) count(row[field]);
    if(row.views !== undefined && row.views !== null) count(row.views);
    if(!Array.isArray(row.history)) throw new Error('互动历史格式无效。');
    normalizeRecordPinnedComments(row);
  }
  const reservations=new Set();
  for (const row of s.jobs) {
    // V8.1.8: 直接走 validateState 的旧任务也补新字段默认值 (与
    // normalizeLegacyState 同口径, 不编造时间)。
    row.phase=typeof row.phase==='string'?row.phase:'';row.intervalBaseAt=typeof row.intervalBaseAt==='string'?row.intervalBaseAt:'';row.browserCloseResult=typeof row.browserCloseResult==='string'?row.browserCloseResult:'';row.preflightDurationMs=Number.isFinite(Number(row.preflightDurationMs))?Number(row.preflightDurationMs):null;row.postcheckDurationMs=Number.isFinite(Number(row.postcheckDurationMs))?Number(row.postcheckDurationMs):null;row.postcheckPassed=typeof row.postcheckPassed==='boolean'?row.postcheckPassed:null;row.postcheckError=typeof row.postcheckError==='string'?row.postcheckError:'';
    if (row.intervalMinutes !== undefined && row.intervalMinutes !== null && row.intervalMinutes !== '') {
      const iv = Number(row.intervalMinutes);
      if (Number.isFinite(iv) && iv >= 0) row.intervalMinutes = clampDefaultPageIntervalMinutes(iv);
      else delete row.intervalMinutes;
    }
    // V8.1.10: 旧任务补发布模式快照 (不改状态、不改素材): 有合成图
    // 又有 bgId 的是历史错误拼接任务, 推导为彩色背景模式并打标记,
    // 绝不因此把已排好的任务改成发拼接图。
    if (typeof row.publishMode !== 'string' || !PUBLISH_MODES.includes(row.publishMode)) row.publishMode = resolveJobPublishMode(row);
    if (typeof row.bgStyleId !== 'string') row.bgStyleId = typeof row.bgId === 'string' ? row.bgId : '';
    if (typeof row.originalMediaId !== 'string') row.originalMediaId = (row.publishMode === 'local_composite' || (row.assetComposite && row.bgId)) ? '' : (typeof row.assetMedia === 'string' ? row.assetMedia : '');
    if (typeof row.legacyCompositeIgnored !== 'boolean') row.legacyCompositeIgnored = false;
    markLegacyJob(row);
    requireRef('pages',row.page,'排帖专页');requireRef('posts',row.post,'排帖内容');if(row.target!=='@page')requireRef('groups',row.target,'排帖小组');
    if(row.account)requireRef('accounts',row.account,'排帖账号');
    if(Array.isArray(row.accounts))for(const id of row.accounts)if(id)requireRef('accounts',id,'排帖备用账号');
    if(!JOB_STATUSES.has(row.status))throw new Error('排帖状态无效：'+row.status);
    if(!['review','automatic'].includes(row.mode))throw new Error('排帖方式无效。');
    dateISO(row.time);
    if(row.status!=='canceled'&&row.status!=='posted'&&!row.submissionAttemptedAt&&row.allowRepeat!==true) { const key=tuple(row); if(reservations.has(key)||postedPositions.has(key))throw new Error('同一帖文在同一专页、小组已发布或已有未完成排帖。'); reservations.add(key); }
    // V8.1.8/V8.1.63: 上面的 throw 对已提交过的待核查任务及显式允许多次发布/重新启用的任务 (allowRepeat===true) 豁免。
  }
  for(const row of s.media) if(!HASH.test(row.id)||!/^[-A-Za-z0-9_.]+$/.test(row.file||'')||row.file==='.'||row.file==='..'||!Number.isSafeInteger(row.size)||row.size<0)throw new Error('本地媒体索引无效。');
  s.nurture = normalizeNurtureState(s.nurture, {accountIds: s.accounts.map(a => a.id), groupIds: s.groups.map(g => g.id)});
  s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
  s.autoEditConfig = normalizeAutoEditConfig(s.autoEditConfig);
  s.musePool = normalizeMusePoolState(s.musePool);
  try { new Intl.DateTimeFormat('en',{timeZone:s.settings.timezone}); } catch { throw new Error('时区无效，请使用 Europe/Athens 等时区名称。'); }
  return s;
}
// Posting position: one post, one Page, one target — the account is NOT
// part of the key. A post scheduled or published at this position can
// never be scheduled again, no matter which account is used.
function tuple(row) { return [row.post,row.page,row.target].join('\0'); }
// V8.1.24: 防重复发布键 = 帖文 + 发布位置（与专页身份无关）。
//   小组：A 专页发过 C 小组，B 专页不能再发 C 小组；
//   专页主页：一个帖文只能由一个专页发到主页（A 发了 B 就不能发）。
function dedupKey(row) { const r = row || {}; return [r.post, r.target === '@page' ? '@page' : '@group', r.target].join('\0'); }
function sameDedupPosition(a, b) { return !!a && !!b && dedupKey(a) === dedupKey(b); }
// Records are history rows, so their own identity keeps the account: two
// old records for the same position under different accounts must not make
// the database unloadable. The never-repost rule is enforced through
// tuple() (postedPositions), not through record identity.
function recordTuple(row) { return [row.post,row.page,row.target,row.account||''].join('\0'); }
// Rows saved before accounts were part of the key carry no account. They
// still block the same posting for every account, so a legacy record can
// never be re-posted by switching accounts.
function legacyTuple(row) { return tuple(row); }
// Merge duplicate jobs created by older builds (one job per account for the
// same post/page/target) into a single job whose accounts array is the
// fallback chain. Also cancels any pending job for a position that already
// has a published record. Mutates s in place; idempotent.
const JOB_MERGE_RANK = ['running','rechecking','armed','waiting_interval','awaiting_review','needs_review','queued','paused','failed','draft','canceled'];
function mergeDuplicateJobs(s) {
  if (!Array.isArray(s.jobs) || !Array.isArray(s.records)) return;
  const posted = new Set(s.records.map(r => { try { return tuple(r); } catch { return ''; } }));
  const groups = new Map();
  for (const job of s.jobs) {
    if (!job || typeof job !== 'object') continue;
    // V8.1.63: 显式允许多次发布/重新启用的任务 (allowRepeat===true) 不参与旧版重复任务合并或取消。
    if (job.allowRepeat === true) continue;
    const key = tuple(job);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  for (const [key, jobs] of groups) {
    const live = jobs.filter(j => j.status !== 'canceled' && j.status !== 'posted');
    if (posted.has(key)) {
      // V8.1.8: 已提交过 (submissionAttemptedAt) 的待核查任务不取消 —
      // 发布后检查异常的任务会带着已有发布记录进 needs_review (见
      // browser.cjs runPostPublishCheck), 它绝不能重发, 也不应被
      // 当成“可重复排帖的旧任务”取消; 其余未提交的活任务仍取消。
      for (const j of live) { if (j.submissionAttemptedAt) continue; j.status = 'canceled'; j.error = '该帖文已在此位置发布，重复排帖已取消，不会重发。'; }
      continue;
    }
    if (live.length <= 1) continue;
    // V8.1.23: 同位置已有“已提交待核查”的任务时保留它，取消未提交的重复任务（否则可能重发）。
    const submitted = live.find(j => j.submissionAttemptedAt);
    if (submitted) { for (const j of live) if (j !== submitted && !j.submissionAttemptedAt) { j.status = 'canceled'; j.error = '同位置已有已提交待核查任务，不会重发。'; } continue; }
    const rank = j => { const i = JOB_MERGE_RANK.indexOf(j.status); return i < 0 ? 99 : i; };
    live.sort((a, b) => rank(a) - rank(b) || new Date(a.time) - new Date(b.time));
    const kept = live[0];
    const accounts = [];
    for (const j of live) for (const id of [j.account, ...(Array.isArray(j.accounts) ? j.accounts : [])]) if (id && !accounts.includes(id)) accounts.push(id);
    kept.accounts = accounts;
    if (!kept.account && accounts.length) kept.account = accounts[0];
    for (const j of live.slice(1)) { j.status = 'canceled'; j.error = '已合并为同一帖文的唯一排帖，多账号作备用，不会重复发布。'; }
  }
}
function postContentKey(post) {
  const content=['foreign','zh','guideNo','promo','bgId'].map(key=>String(post[key]??''));
  content.push(post.drive?driveId(post.drive):'');
  if (!post.drive && text(post.mediaId)) {
    const mids = Array.isArray(post.mediaIds) && post.mediaIds.length
      ? post.mediaIds.map(x => text(x)).filter(Boolean)
      : [text(post.mediaId)];
    content.push('local:' + mids.join(','));
  }
  if (text(post.cover)) content.push('cover:'+text(post.cover));
  if (post.publishMode==='reels') content.push('mode:reels');
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
}
// V8.1.5: a usable timestamp as ISO, or null. Used for importedAt so an
// invalid string is never treated as a real date (and never silently
// kept, sorted or displayed as one).
function validTime(value) {
  if (value == null || value === '') return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
// V8.1.5: backfill an old post's missing importedAt from a reliable
// creation/import time already on the incoming input or the stored row,
// first usable value wins: an explicit importedAt on the input, then
// createdAt, created, imported. Returns null when nothing usable exists
// — the caller must then leave importedAt missing, never invent one.
function backfillImportedAt(input, existing) {
  const candidates = [input?.importedAt, existing?.createdAt, input?.createdAt, existing?.created, input?.created, existing?.imported, input?.imported];
  for (const candidate of candidates) { const t = validTime(candidate); if (t) return t; }
  return null;
}
function exists(s,kind,id) { const row=s[kind].find(r=>r.id===id);if(!row)throw new Error('没有找到 '+kind+'：'+id);return row; }
function postSnapshot(post,source='registered') {
  // V8.1.10 新模型: 帖文库独立保存帖文 ID、原始正文、中文翻译、背景
  // 样式 ID、背景预览、原始图片素材、原始图片素材 ID、发布模式、
  // 发布时间、发布结果链接 (链接在记录行 row.link, 不在快照里)。
  // mediaId 保留旧语义 (可能是合成图, 兼容旧快照); 新代码一律用
  // originalMediaId (原始图片) 与 bgStyleId; 彩色背景模式下
  // compositeMedia 为 '' (拼接图只作历史审计, 见 legacyCompositeMedia)。
  const mode = resolvePublishMode(post);
  return {caption:post.foreign.trim()?post.foreign:'',zh:post.zh,mediaId:post.compositeMedia||post.mediaId||'',thumbMedia:post.thumbMedia||'',mime:post.mediaMime||'',drive:post.compositeMedia?'':post.drive,cover:post.cover||'',coverMedia:post.coverMedia||'',bgId:post.bgId||'',promo:post.promo||'',source,known:true,capturedAt:now(),compositeMedia:mode==='local_composite'?(post.compositeMedia||''):'',compositeMeta:post.compositeMeta||null,publishCaptionWithComposite:post.publishCaptionWithComposite===true,
    publishMode:mode,bgStyleId:post.bgId||'',originalMediaId:post.mediaId||'',originalDrive:post.drive||'',legacyComposite:isLegacyCompositePost(post),legacyCompositeMedia:post.compositeMedia||'',...(post.autoEditPolicy?{autoEditPolicy:clone(post.autoEditPolicy)}:{})};
}
function jobSnapshot(job) {
  const mode = resolveJobPublishMode(job);
  return {caption:job.caption||'',zh:job.assetZh||'',mediaId:job.assetComposite||job.assetMedia||'',thumbMedia:job.assetThumbMedia||'',mime:job.assetMime||'',drive:job.assetComposite?'':job.assetDrive||'',cover:job.assetCoverSource||'',coverMedia:job.assetCover||'',bgId:job.bgId||'',promo:job.promo||'',source:'job',jobId:job.id,known:true,capturedAt:now(),publishCaptionWithComposite:job.publishCaptionWithComposite===true,assetComposite:job.assetComposite||'',assetCompositeSha256:job.assetCompositeSha256||job.assetComposite||'',assetCompositeWidth:job.assetCompositeWidth||'',assetCompositeHeight:job.assetCompositeHeight||'',assetKind:job.assetComposite?'composite':(job.assetMedia?'original':'text'),
    publishMode:mode,bgStyleId:job.bgId||'',originalMediaId:job.originalMediaId||'',legacyComposite:!!job.legacyComposite,legacyCompositeIgnored:!!job.legacyCompositeIgnored,...(job.autoEditPolicy?{autoEditPolicy:clone(job.autoEditPolicy)}:{})};
}
// V8.1.10 正文规则: 彩色背景模式 (④⑤) 正文就是 message.text, 永远
// 完整照发 (逐字一致, 不增删、不改措辞); 其他模式照旧。本地拼接
// ⑦ 才沿用 V8.1.8 规则 (有合成图时默认正文为空, 只有任务明确
// publishCaptionWithComposite===true 才照发); undefined 是 8.1.8
// 之前建的老任务, 保持原样 (按 job.caption)。
function effectiveJobCaption(job){
  if(!job||typeof job!=='object')return '';
  const mode = resolveJobPublishMode(job);
  if(mode==='local_composite'&&job.assetComposite&&job.publishCaptionWithComposite===false)return '';
  // 历史错误拼接任务 (有合成图又有 bgId) 按彩色背景模式处理: 正文照发。
  return job.caption||'';
}
// 排帖前合成图门禁 (纯函数, 供 createJobs 与测试): 只对模式 ⑦ 生效
// (有合成图才允许排, 且合成图须在媒体索引里)。彩色背景模式 ④⑤
// 不需要合成图、也不用合成图, 永远返回 '' (不拦截); 其他模式同理。
// 旧名保留, 供旧调用方与测试按新语义使用; 新代码请用
// checkPostForScheduling (按模式做完整门禁)。
function checkPostCompositeForScheduling(post,mediaIds){
  if(!post||typeof post!=='object')return '帖文不存在。';
  if(resolvePublishMode(post)!=='local_composite')return '';
  if(!post.compositeMedia)return '本地图片拼接（模式 ⑦）需要先生成拼接图：请在帖文库打开“本地拼接”生成并保存，再排帖；不会改发原图。';
  if(Array.isArray(mediaIds)&&!mediaIds.includes(post.compositeMedia))return '已生成的拼接图缓存缺失，请先重新同步或重新生成拼接图；不会改用原图。';
  return '';
}
// 排帖前按发布模式的完整门禁 (纯函数): 任一模式缺必需内容都返回
// 拦截原因, 绝不静默换模式、换素材。彩色背景模式只核对背景样式 ID
// 本身有效, 不要求合成图; 模式 ⑦ 才要求合成图。
function checkPostForScheduling(post,mediaIds){
  if(!post||typeof post!=='object')return '帖文不存在。';
  const mode = resolvePublishMode(post);
  if(isBackgroundMode(mode)){
    if(!post.bgId||typeof post.bgId!=='string'||!BG_ID_RE.test(post.bgId))return '背景样式 ID 无效：请填写 5–30 位数字字符串（Facebook text_format_preset_id），不要填本地图片文件 ID。';
    if(mode==='bg_text_image'&&!hasOriginalMedia(post))return '彩色背景文案＋原始图片（模式 ⑤）需要提供原始图片素材。';
    if(mode==='bg_text'&&!String(post.foreign||'').trim())return '彩色背景文字（模式 ④）需要填写正文。';
    return '';
  }
  if(mode==='local_composite')return checkPostCompositeForScheduling(post,mediaIds);
  if(mode==='video'&&!hasOriginalMedia(post))return '视频模式（⑥）需要提供视频素材。';
  if(mode==='reels'&&!hasOriginalMedia(post))return 'Reels 模式（⑧）需要提供视频素材。';
  if((mode==='image'||mode==='text_image')&&!hasOriginalMedia(post))return '图片模式需要提供图片素材。';
  if(mode==='text'&&!String(post.foreign||'').trim())return '普通文字模式（①）需要填写正文。';
  return '';
}
function prepareEntity(kind,input,existing,settings=null) {
  if(!ENTITY_KINDS.includes(kind)||!object(input))throw new Error('不支持的资料类型。');
  const row=existing?clone(existing):{};
  const prefix={accounts:'account',posts:'post',backgrounds:'background'}[kind];
  // V8.1.11 C1 路: 小组以 ID 为主要匹配依据。导入行没有 ID 但有
  // 小组链接时, 从 /groups/<数字 ID> 取 ID, 避免同一小组重复创建
  // (C2 路的导入模板/手动录入仍以小组 ID 列为准, 这里是兜底)。
  if(kind==='groups'&&!text(input.id)&&!text(row.id)&&input.url){const m=String(input.url).match(/\/groups\/(\d{1,30})(?:[\/?#]|$)/);if(m)input={...input,id:m[1]};}
  row.id=identifier(input.id||row.id||(prefix?uid(prefix):''));
  if(kind==='posts') {
    for(const field of ['foreign','zh','guideNo','promo','bgId','drive','cover','note','pinnedComment'])if(input[field]!==undefined)row[field]=['foreign','zh','pinnedComment'].includes(field)?String(input[field]):text(input[field]);
    for(const field of ['foreign','zh','guideNo','promo','bgId','drive','cover','note','pinnedComment'])row[field]??='';
    row.note=text(row.note).slice(0,300);
    row.pinnedComment=String(row.pinnedComment||'').replace(/\r\n/g,'\n').trim().slice(0,4000);
    // V8.1.91: 支持本地拖放/文件导入直接携带已缓存的 mediaId / mediaIds / thumbMedia / mediaMime
    if(!existing&&HASH.test(String(input.mediaId||''))){
      row.mediaId=String(input.mediaId);
      const validIds=Array.isArray(input.mediaIds)?input.mediaIds.map(x=>String(x||'')).filter(x=>HASH.test(x)):[];
      row.mediaIds=validIds.length?validIds:[row.mediaId];
      if(typeof input.mediaMime==='string'&&input.mediaMime.trim())row.mediaMime=input.mediaMime.trim().slice(0,60);
      if(Array.isArray(input.mediaMimes))row.mediaMimes=input.mediaMimes.map(x=>String(x||'').trim().slice(0,60));
      if(HASH.test(String(input.thumbMedia||'')))row.thumbMedia=String(input.thumbMedia);
      if(HASH.test(String(input.thumbSource||'')))row.thumbSource=String(input.thumbSource);
      row.mediaSyncStatus='ready';
      row.mediaSyncedAt=now();
    }
    row.mediaRepeatCount=clampMediaRepeatCount(input.mediaRepeatCount!==undefined?input.mediaRepeatCount:existing?.mediaRepeatCount);
    // 背景样式 ID 一律按字符串保存 (长数字 ID 用数字存会丢精度)。
    if(row.bgId!==''&&row.bgId!=null)row.bgId=String(row.bgId);
    // V8.1.10/V8.1.20 发布模式: 支持表格中文/英文类型名 (如 Reels/视频/图文/文字贴/合成图)
    // 与内部枚举键; 显式传入时按手动模式存, 留空则按当前字段自动推导。
    if(input.publishMode!==undefined&&text(input.publishMode)!==''){
      const normalizedMode=normalizePublishModeInput(input.publishMode);
      if(!normalizedMode)throw new Error('发布模式无效，应为 ①–⑧ 其中一种（如：文字、图片、图文、彩色背景文字、彩色背景图文、视频、合成图、Reels）。');
      row.publishMode=normalizedMode;row.publishModeSource='manual';
    }else if(existing?.publishModeSource==='manual'&&PUBLISH_MODES.includes(existing.publishMode)){
      row.publishMode=existing.publishMode;row.publishModeSource='manual';
    }else{
      row.publishMode=resolvePublishMode(row);row.publishModeSource='auto';
    }
    // 历史拼接图处理 (只改引用标记, 文件本身保留、不删):
    // 彩色背景模式下旧合成图标记为已停用, 不再用于发布; 模式 ⑦ 下
    // 正文或背景改了, 旧合成图过期, 按旧规则清掉引用 (须重新生成)。
    if(existing&&(row.foreign!==existing.foreign||row.bgId!==existing.bgId)){
      if(row.publishMode==='local_composite'){delete row.compositeMedia;if(existing.compositeMedia){delete row.thumbMedia;delete row.thumbSource;delete row.mediaMime;}}
      else if(row.compositeMedia){row.compositeLegacy=true;row.compositeLegacyNote=legacyCompositeNote(row);}
    }
    if(row.compositeMedia&&row.bgId&&row.publishMode!=='local_composite'){row.compositeLegacy=true;row.compositeLegacyNote=legacyCompositeNote(row);}
    else if(!row.compositeMedia){delete row.compositeLegacy;delete row.compositeLegacyNote;}
    // V8.1.5: every genuinely new post is stamped with its real import
    // moment, on every write path — single save, bulk import and manual
    // create all funnel through prepareEntity, so this is the one place
    // that writes importedAt (imports.cjs does NOT bypass it: commitImport
    // -> importEntities -> upsert -> prepareEntity). An existing post
    // keeps its original stamp forever: edits, media sync and restarts
    // never touch it. An old post that never got a stamp is backfilled
    // only from a reliable creation time already on the row/input
    // (createdAt / created / imported); when none exists it stays
    // missing ('未记录导入日期') — never fabricated.
    if(!existing)row.importedAt=now();
    else {
      const backfilled=validTime(existing.importedAt)||backfillImportedAt(input,existing);
      if(backfilled)row.importedAt=backfilled;
      else delete row.importedAt;
    }
    row.aiLabel=input.aiLabel===undefined?(existing?.aiLabel??true):Boolean(input.aiLabel);
    // V8.1.23/V8.1.52: 发布时在 Facebook 编辑器里开启“AI 标签”/ 专页主页“WhatsApp 按钮”；
    // 新建/导入帖文未显式传开关时，自动继承配置中心的一键默认开关（默认关）。
    row.fbAiLabel=input.fbAiLabel===undefined?(existing?existing.fbAiLabel===true:settings?.defaultFbAiLabel===true):input.fbAiLabel===true;
    row.whatsappButton=input.whatsappButton===undefined?(existing?existing.whatsappButton===true:settings?.defaultWhatsappButton===true):input.whatsappButton===true;
    if(input.group!==undefined)row.group=text(input.group).slice(0,40);
    else if(existing?.group!==undefined)row.group=text(existing.group).slice(0,40);
    // V8.1.8: 合成图是否同时发正文 (post 级开关, 默认关, 即文案只在图上)。
    row.publishCaptionWithComposite=input.publishCaptionWithComposite!==undefined?input.publishCaptionWithComposite===true:(existing?.publishCaptionWithComposite===true);
    // V8.1.97: 单条帖文（含合成图/本地上传帖文）独立自动改帖策略（可选：关闭 / 只追加表情 / 完整改帖 + 次数）
    if(input.autoEditPolicy!==undefined){
      const normPolicy=normalizePostAutoEditPolicy(input.autoEditPolicy);
      if(normPolicy)row.autoEditPolicy=normPolicy;
      else delete row.autoEditPolicy;
    }else if(existing?.autoEditPolicy){
      const normPolicy=normalizePostAutoEditPolicy(existing.autoEditPolicy);
      if(normPolicy)row.autoEditPolicy=normPolicy;
      else delete row.autoEditPolicy;
    }
    validatePost(row);delete row.legacyInvalid;
    const sameSource=existing&&(!row.drive&&!existing.drive||row.drive&&existing.drive&&driveId(row.drive)===driveId(existing.drive));
    // 换素材来源时清掉原始素材缓存; 但彩色背景模式下的历史拼接图
    // 引用 (compositeMedia / 拼接缩略图) 只作停用标记, 文件保留、
    // 引用也保留, 绝不随换源清掉 (清掉的是发布用的引用, 不是文件)。
    // 正文/背景改动时的拼接图处理见上面按模式分的分支, 这里不再重复删。
    const keepLegacyComposite=isBackgroundMode(row.publishMode)&&!!row.compositeMedia;
    if(existing&&!sameSource)for(const field of ['mediaId','mediaIds','mediaMime','mediaMimes','mediaSyncedAt','mediaSyncError','mediaSyncStatus','local','cached',...(keepLegacyComposite?[]:['compositeMedia','thumbMedia','thumbSource'])])delete row[field];
    if(existing&&(row.cover||'')!==(existing.cover||''))delete row.coverMedia;
  } else if(kind==='accounts') {
    for(const field of ['name','email','fbid','role'])if(input[field]!==undefined)row[field]=text(input[field]);
    if(input.note!==undefined)row.note=text(input.note).slice(0,300);
    // Account group: the user's own label (e.g. 主号 / 备用号 / 采集号),
    // used to filter and group accounts in account management.
    if(input.group!==undefined)row.group=text(input.group).slice(0,40);
    // Custom avatar image link (e.g. a Google Drive / lh3 link from the
    // user's sheet). When set, avatar sync uses this image directly instead
    // of the Facebook Graph picture endpoints.
    if(input.avatarUrl!==undefined)row.avatarUrl=input.avatarUrl?safeURL(input.avatarUrl,['drive.google.com','googleusercontent.com','*.googleusercontent.com','fbcdn.net','*.fbcdn.net','fbsbx.com','*.fbsbx.com']):'';
    // V8.1.55: 保留从本机 Google Chrome Profile 导入的浏览器引擎标记与来源信息（确保继续用同机 chrome.exe 解密 Cookie）。
    if(input.browserEngine!==undefined)row.browserEngine=input.browserEngine==='chrome'?'chrome':'';
    else if(existing?.browserEngine==='chrome')row.browserEngine='chrome';
    if(input.chromeProfile!==undefined&&object(input.chromeProfile))row.chromeProfile={dirName:text(input.chromeProfile.dirName).slice(0,40),displayName:text(input.chromeProfile.displayName).slice(0,120),importedAt:text(input.chromeProfile.importedAt).slice(0,60)};
    else if(existing?.chromeProfile)row.chromeProfile=clone(existing.chromeProfile);
    if(input.sessionImportedAt!==undefined)row.sessionImportedAt=text(input.sessionImportedAt).slice(0,60);
    else if(existing?.sessionImportedAt)row.sessionImportedAt=existing.sessionImportedAt;
    if(input.sessionSeedHash!==undefined)row.sessionSeedHash=text(input.sessionSeedHash).slice(0,80);
    else if(existing?.sessionSeedHash)row.sessionSeedHash=existing.sessionSeedHash;
    if(input.appliedSessionHash!==undefined)row.appliedSessionHash=text(input.appliedSessionHash).slice(0,80);
    else if(existing?.appliedSessionHash)row.appliedSessionHash=existing.appliedSessionHash;
    row.name||=row.email;row.email??='';row.fbid??='';row.role=text(row.role??'');row.status||='not_verified';
    if(row.fbid&&!/^\d{1,30}$/.test(row.fbid))throw new Error('Facebook 账号 ID 应为数字。');
    if(existing&&(row.email!==existing.email||row.fbid!==existing.fbid))row.status='not_verified';
  } else if(kind==='backgrounds') {
    // 背景样式行: id = Facebook 背景样式 ID (text_format_preset_id,
    // 字符串); mediaId = 本地缓存预览图的文件 ID, 两者绝不混用。
    // 其余字段见 normalizeBackgroundRow (预览图只供展示, 发布不上传)。
    const normalized = normalizeBackgroundRow({...row, id: input.id !== undefined ? String(input.id).trim() : row.id, name: input.name !== undefined ? input.name : row.name, url: input.url !== undefined ? input.url : row.url, previewUrl: input.previewUrl !== undefined ? input.previewUrl : row.previewUrl, category: input.category !== undefined ? input.category : row.category, suggestedInk: input.suggestedInk !== undefined ? input.suggestedInk : row.suggestedInk, isValid: input.isValid !== undefined ? input.isValid : row.isValid, lastVerifiedAt: input.lastVerifiedAt !== undefined ? input.lastVerifiedAt : row.lastVerifiedAt, source: input.source !== undefined ? input.source : row.source, watermark: input.watermark !== undefined ? input.watermark : row.watermark, mediaId: input.mediaId !== undefined ? input.mediaId : row.mediaId});
    Object.assign(row, normalized);
    if(!BG_ID_RE.test(row.id))throw new Error('背景样式 ID 应为 5–30 位数字字符串。');
  } else {
    row.name=text(input.name??row.name);row.tag=text(input.tag??row.tag);
    if(kind==='pages'){
      if(!/^\d{1,30}$/.test(row.id))throw new Error('专页 ID 必须是数字。');
      row.maxConcurrentBrowsers=clampPageMaxConcurrentBrowsers(input.maxConcurrentBrowsers!==undefined?input.maxConcurrentBrowsers:existing?.maxConcurrentBrowsers);
    }
    row.url=facebookURL(input.url||row.url||'https://www.facebook.com/'+(kind==='groups'?'groups/':'')+encodeURIComponent(row.id));
    if(input.avatar!==undefined)row.avatar=safeURL(input.avatar,['drive.google.com','googleusercontent.com','*.googleusercontent.com','fbcdn.net','*.fbcdn.net','fbsbx.com','*.fbsbx.com']);
    // V8.1.11 C1 路: 小组人数 memberCount (数值) 与最近更新时间
    // memberCountUpdatedAt (P2-2/P2-3 数据层, C2 路接界面)。
    // 传了就解析, 人数变化时打上更新时间; 没传保留原值与原时间;
    // 显式清空 (null/'') 则人数与时间一起清掉。字段缺失保持 null,
    // 界面层按 null 显示“未知”, 绝不默认为 0。
    if(kind==='groups'){
      if(input.group!==undefined)row.group=text(input.group).slice(0,40);
      else if(existing?.group!==undefined)row.group=text(existing.group).slice(0,40);
      if(input.memberCount!==undefined){
        const parsed=parseMemberCount(input.memberCount);
        if(parsed==null){row.memberCount=null;row.memberCountUpdatedAt='';}
        else{if(parsed!==row.memberCount)row.memberCountUpdatedAt=now();row.memberCount=parsed;}
      }else{
        row.memberCount=row.memberCount==null?null:parseMemberCount(row.memberCount);
        if(row.memberCount==null)row.memberCountUpdatedAt='';
        else row.memberCountUpdatedAt=validTime(row.memberCountUpdatedAt)||'';
      }
    }
  }
  if(kind!=='posts'&&!text(row.name))throw new Error('名称不能为空。');
  return row;
}

// V8.1.5 任务 9: 同一专页的排帖共享一个间隔队列, 不同专页各自独立。
// 队列键就是专页 ID 本身 —— 主页发帖与“以该专页身份发到小组”
// 是同一个专页的队列; 不同账号操作同一专页也进同一个队列
// (键里没有账号), 所以跨账号也不会撞时间。
function clampPageMaxConcurrentBrowsers(value, boundAccountCount = null) {
  const raw = value == null || value === '' ? 1 : Number(value);
  const n = Number.isFinite(raw) ? Math.trunc(raw) : 1;
  const minClamped = Math.max(1, n);
  if (boundAccountCount != null && Number.isFinite(Number(boundAccountCount))) {
    const cap = Math.max(1, Math.trunc(Number(boundAccountCount)));
    return Math.min(cap, minClamped);
  }
  return Math.min(300, minClamped);
}
function resolvePageMaxConcurrent(pageOrId, state = {}) {
  const pageId = String(typeof pageOrId === 'object' && pageOrId ? (pageOrId.page ?? pageOrId.id ?? '') : (pageOrId ?? ''));
  const page = (state.pages || []).find(p => String(p.id) === pageId);
  const boundCount = (state.bindings || []).filter(b => String(b.page) === pageId).length;
  const raw = Number(page?.maxConcurrentBrowsers);
  if (!Number.isFinite(raw) || raw <= 1) return 1;
  if (boundCount <= 0) return 1;
  return Math.min(boundCount, Math.trunc(raw));
}
function effectiveMaxBrowsersForState(state = {}) {
  const base = clampMaxBrowsers(state?.settings?.maxBrowsers, DEFAULT_MAX_BROWSERS);
  const pages = Array.isArray(state?.pages) ? state.pages : [];
  if (!pages.length) return base;
  const hasExplicitMulti = pages.some(p => Number(p?.maxConcurrentBrowsers) > 1);
  // V8.1.68: “同时运行的浏览器数”是真正的上限。只有你明确给某个专页设了「同时多个浏览器」时，才按专页并发数自动放大；
  // 否则不再因为专页数量多（几百个）而偷偷放大到几百个浏览器同时开。
  if (!hasExplicitMulti) return base;
  const bindings = Array.isArray(state?.bindings) ? state.bindings : [];
  let sum = 0;
  for (const p of pages) {
    const boundCount = bindings.filter(b => String(b.page) === String(p.id)).length;
    if (boundCount > 0) sum += resolvePageMaxConcurrent(p.id, state);
  }
  return clampMaxBrowsers(Math.max(base, sum), base);
}
function pageQueueKey(jobOrPage) { return String(typeof jobOrPage === 'string' ? jobOrPage : jobOrPage?.page ?? ''); }
// V8.1.6: 同专页默认发布间隔 (分钟)。这是 V8.1.6 唯一新增的设置
// 键: settings.defaultPageIntervalMinutes, 默认 15。publishIntervalMinutes
// 是旧键名, 两者指同一间隔, saveSettings 会把两者同步成同一个值,
// 以免新旧界面各写各的。createJobs / 调度器在未显式传间隔时用
// resolveDefaultPageInterval(): 新键被改成非默认值时优先用新键,
// 否则沿用旧键 (兼容直接改 publishIntervalMinutes 的旧数据与旧测试)。
const DEFAULT_PAGE_INTERVAL_MINUTES = 15;
// V8.1.11 C1 路: 默认排帖延迟时间 (第一条任务什么时候开始, 与同
// 专页发布间隔相互独立)。内部按毫秒存, 界面用秒/分钟输入 (与
// 其他 preflight/postPublish 时长设置同一口径)。默认 3 分钟
// (180000ms), 范围 0–1440 分钟 (0 = 立即执行)。
const DEFAULT_SCHEDULE_DELAY_MS = 180000;
const MAX_SCHEDULE_DELAY_MS = 1440 * 60000;
function clampScheduleDelayMs(value, fallback = DEFAULT_SCHEDULE_DELAY_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(MAX_SCHEDULE_DELAY_MS, Math.trunc(n));
}
function resolveDefaultScheduleDelayMs(settings = {}) {
  return clampScheduleDelayMs(settings.defaultScheduleDelayMs, DEFAULT_SCHEDULE_DELAY_MS);
}
// V8.1.11 C1 路: 首页 / 专页 / 小组三路检查时间上限 (毫秒)。
// 与 preflightContentWaitMs 同一口径 (默认 5 秒, 上限 60 秒);
// 浏览器预检按目标读取这三个键 (A 路接线, 见
// docs-for-integration/lane-c1-needs.md)。
const DEFAULT_TARGET_CHECK_WAIT_MS = 5000;
const DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS = 15000;
const MAX_TARGET_CHECK_WAIT_MS = 60000;
function clampTargetCheckWaitMs(value, fallback = DEFAULT_TARGET_CHECK_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(MAX_TARGET_CHECK_WAIT_MS, Math.trunc(n));
}
function clampDefaultPageIntervalMinutes(value, fallback = DEFAULT_PAGE_INTERVAL_MINUTES) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1440, Math.max(0, Math.trunc(n)));
}
function resolveDefaultPageInterval(settings = {}) {
  const legacy = Number(settings.publishIntervalMinutes);
  const current = Number(settings.defaultPageIntervalMinutes);
  if (Number.isFinite(current) && current !== DEFAULT_PAGE_INTERVAL_MINUTES) return clampDefaultPageIntervalMinutes(current);
  if (Number.isFinite(legacy)) return clampDefaultPageIntervalMinutes(legacy);
  if (Number.isFinite(current)) return clampDefaultPageIntervalMinutes(current);
  return DEFAULT_PAGE_INTERVAL_MINUTES;
}
// V8.1.43: 解析单条任务生效的同专页发布间隔（分钟）。
// 优先使用创建/重排时写进任务行的 intervalMinutes（确保一键排帖/单帖排帖里临时改的
// 例如 2 分钟在运行时真正生效），旧任务没有该字段时回落到配置中心默认间隔。
function resolveJobPageInterval(job, settings = {}) {
  if (job && job.intervalMinutes !== undefined && job.intervalMinutes !== null && job.intervalMinutes !== '') {
    const own = Number(job.intervalMinutes);
    if (Number.isFinite(own) && own >= 0) return clampDefaultPageIntervalMinutes(own);
  }
  return resolveDefaultPageInterval(settings);
}
// V8.1.11 C1 路: 快捷排帖时间 (P1-4, 纯函数, 可单测)。
// 分钟选项直接换算 (立即执行 = 0); 今天/明天指定时间按配置时区
// 的墙钟时间算, 今天的指定时间已过则顺延到明天并标 rolledOver;
// 自定义直接透传已校验的 ISO 时间。界面侧 (Publishing.jsx
// SchedulePostModal) 用 time.mjs 的 zonedISO/zonedDate 镜像实现
// 同一口径, 单测以这里为准。
const QUICK_SCHEDULE_OPTIONS = [
  {id: 'now', label: '立即执行', minutes: 0},
  {id: '3', label: '3分钟后', minutes: 3},
  {id: '5', label: '5分钟后', minutes: 5},
  {id: '10', label: '10分钟后', minutes: 10},
  {id: '15', label: '15分钟后', minutes: 15},
  {id: '20', label: '20分钟后', minutes: 20},
  {id: '30', label: '30分钟后', minutes: 30},
  {id: '45', label: '45分钟后', minutes: 45},
  {id: '60', label: '1小时后', minutes: 60},
  {id: '120', label: '2小时后', minutes: 120},
  {id: '180', label: '3小时后', minutes: 180},
  {id: '240', label: '4小时后', minutes: 240},
  {id: '300', label: '5小时后', minutes: 300},
  {id: '360', label: '6小时后', minutes: 360},
  {id: '420', label: '7小时后', minutes: 420},
  {id: '480', label: '8小时后', minutes: 480},
  {id: 'today', label: '今天指定时间', minutes: null},
  {id: 'tomorrow', label: '明天指定时间', minutes: null},
  {id: 'custom', label: '自定义', minutes: null},
];
function quickScheduleDelayMs(optionId) {
  const opt = QUICK_SCHEDULE_OPTIONS.find(o => o.id === String(optionId));
  if (!opt || opt.minutes == null) return null;
  return opt.minutes * 60000;
}
// 把时区墙钟时间 (YYYY-MM-DD + HH:MM) 换算成 UTC ISO (与
// time.mjs 的 zonedISO 同一算法: 迭代逼近; 不存在的时间抛错,
// 夏令时回拨的重复时段取第一次出现)。
function zonedWallTimeToISO(dateStr, hhmm, timezone = 'Europe/Athens') {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') || !/^\d{2}:\d{2}$/.test(hhmm || '')) throw new Error('请指定有效的日期和时间。');
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  if (h > 23 || mi > 59) throw new Error('请指定有效的时间。');
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const fmt = new Intl.DateTimeFormat('en-CA', {timeZone: timezone || 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  let candidate = naive;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
    const observed = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    candidate += naive - observed;
  }
  const check = Object.fromEntries(fmt.formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
  if (`${check.year}-${check.month}-${check.day}` !== dateStr || `${check.hour}:${check.minute}` !== hhmm) throw new Error('此时间在所选时区不存在, 请检查日期或夏令时切换。');
  return new Date(candidate).toISOString();
}
function zonedDateInZone(nowMs, timezone = 'Europe/Athens') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: timezone || 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(new Date(nowMs)).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
// option: QUICK_SCHEDULE_OPTIONS 的 id; timeOfDay: 'HH:MM'
// (today/tomorrow 用); customISO: 自定义的 ISO 时间 (custom 用)。
// 返回 {time, timeMs, rolledOver} (rolledOver 只在今天已过顺延
// 到明天时为 true)。默认延迟与同专页间隔相互独立: 这里只算
// 第一条任务的开始时间, 间隔由 createJobs/调度器另算。
function computeQuickStartTime({option, nowMs = Date.now(), timeOfDay = '', customISO = '', timezone = 'Europe/Athens'} = {}) {
  const id = String(option || '');
  const delay = quickScheduleDelayMs(id);
  if (delay != null) {
    const t = Number(nowMs) + delay;
    return {time: new Date(t).toISOString(), timeMs: t, rolledOver: false};
  }
  if (id === 'today' || id === 'tomorrow') {
    if (!/^\d{2}:\d{2}$/.test(timeOfDay || '')) throw new Error('请指定今天/明天的时间 (HH:MM)。');
    const zone = timezone || 'Europe/Athens';
    let dateStr = zonedDateInZone(nowMs, zone);
    let iso = zonedWallTimeToISO(dateStr, timeOfDay, zone);
    let rolledOver = false;
    // V8.1.23: 按时区日历加一天再换算墙钟时间（夏令时切换当天不再差 1 小时）。
    const nextDayIso = () => zonedWallTimeToISO(zonedDateInZone(Date.parse(zonedWallTimeToISO(dateStr, '12:00', zone)) + 86400000, zone), timeOfDay, zone);
    if (id === 'tomorrow') {
      iso = nextDayIso();
    } else if (Date.parse(iso) <= Number(nowMs)) {
      iso = nextDayIso();
      rolledOver = true;
    }
    return {time: iso, timeMs: Date.parse(iso), rolledOver};
  }
  if (id === 'custom') {
    const t = Date.parse(customISO || '');
    if (!Number.isFinite(t)) throw new Error('请选择有效的自定义日期和时间。');
    return {time: new Date(t).toISOString(), timeMs: t, rolledOver: false};
  }
  throw new Error('未知的快捷排帖时间选项: ' + id);
}
// 按专页展开一批排帖的实际计划时间 (纯函数, 可单测)。
// 旧签名 (V8.1.5, 仍支持): planPageTimes({pages, startAt,
// intervalMinutes, existingTimesByPage}) — pages 是按用户提交顺序的
// 专页 ID 列表, existingTimesByPage 是 Map<page, Set<毫秒时间戳>>。
// 新签名 (V8.1.6): planPageTimes({startTime, intervalMinutes, count,
// existingTimes, page}) — 为单个专页从 startTime 起展开 count 条,
// existingTimes 是该专页已有任务时间的数组 (ISO 字符串或毫秒戳)。
// 两种签名都返回 [{time, timeMs, autoDelayed, autoDelayReason}]。
// 规则: 每专页从起始时间起按间隔顺延; 遇到已有任务占用的时刻,
// 自动顺延到下一空闲槽并标 autoDelayed=true 及原因, 绝不静默覆盖。
function planPageTimes({pages, startAt, startTime, intervalMinutes, count, existingTimesByPage, existingTimes, page, minGapMs} = {}) {
  const startRaw = startAt ?? startTime;
  const first = new Date(startRaw);
  if (!Number.isFinite(first.getTime())) throw new Error('请选择有效的日期与时间。');
  const interval = Number(intervalMinutes);
  if (!Number.isFinite(interval) || interval < 0 || interval > 1440) throw new Error('排帖间隔须为 0 至 1440 分钟。');
  const stepMs = interval * 60000;
  const occupied = new Map();
  const source = existingTimesByPage instanceof Map ? existingTimesByPage : new Map(Object.entries(existingTimesByPage || {}));
  for (const [key, times] of source) occupied.set(String(key), new Set([...(times || [])].map(v => typeof v === 'string' ? Date.parse(v) : Number(v)).filter(Number.isFinite)));
  // 新签名: 单个专页展开 count 条; existingTimes 是该专页已有时间。
  const effectivePages = Array.isArray(pages) && pages.length ? pages : (Number.isInteger(count) && count > 0 ? Array.from({length: count}, () => String(page ?? '')) : []);
  if (Array.isArray(existingTimes) && existingTimes.length) {
    const key = String(page ?? (effectivePages[0] ?? ''));
    if (!occupied.has(key)) occupied.set(key, new Set());
    for (const v of existingTimes) { const ms = typeof v === 'string' ? Date.parse(v) : Number(v); if (Number.isFinite(ms)) occupied.get(key).add(ms); }
  }
  const next = new Map();
  const out = [];
  for (const rawPage of effectivePages) {
    const page = String(rawPage);
    if (!occupied.has(page)) occupied.set(page, new Set());
    const expected = next.has(page) ? next.get(page) : first.getTime();
    let candidate = expected, delayed = false;
    // 间隔为 0 时用 1 分钟步进找空闲槽, 否则同一时刻会死循环。
    const advance = stepMs > 0 ? stepMs : 60000;
    let guard = 0;
    // V8.1.23: minGapMs (函数或数字) 打开时, 新任务与同专页已有排帖之间至少
    // 相隔 minGap (默认 2–5 分钟随机), 不再只避开完全相同的时刻。
    const gapFor = () => { const g = typeof minGapMs === 'function' ? Number(minGapMs()) : Number(minGapMs); return Number.isFinite(g) && g > 0 ? g : 0; };
    let gap = gapFor();
    if (gap > 0) {
      const sortedOcc = [...occupied.get(page)].sort((a, b) => a - b);
      while (guard++ < 100000) {
        const clash = sortedOcc.filter(t => Math.abs(t - candidate) < gap);
        if (!clash.length) break;
        let tail = Math.max(...clash);
        for (const t of sortedOcc) {
          if (t > tail && t - tail <= 5 * 60000) tail = t;
        }
        candidate = tail + gap; delayed = true; gap = gapFor() || gap;
      }
    } else {
      while (occupied.get(page).has(candidate) && guard++ < 100000) { candidate += advance; delayed = true; }
    }
    if (guard >= 100000) throw new Error('排帖时间冲突过多, 无法找到空闲时间槽。');
    occupied.get(page).add(candidate);
    next.set(page, candidate + (stepMs > 0 ? stepMs : (gap > 0 ? gap : 0)));
    out.push({time: new Date(candidate).toISOString(), timeMs: candidate, autoDelayed: delayed, autoDelayReason: delayed ? `与该专页已有排帖时间冲突或太近, 自动顺延至 ${new Date(candidate).toISOString()}。` : ''});
  }
  return out;
}
// V8.1.6: 只算预览, 不改任务。replanJobTimes(jobs, pageId,
// intervalMinutes, startTime) 把该专页的任务按原顺序 (计划时间,
// 创建时间, 任务 ID) 从 startTime 起按间隔重新排, 返回每条
// {jobId, originalTime, time, timeMs, autoDelayed, delayReason}。
// 其他专页的任务不在返回里, 也不参与排队。调用方必须等用户在界面
// 确认后, 再用 applyReplannedTimes(jobs, preview) 写回; 预览本身
// 绝不修改原任务 (也不改传入数组)。
function jobOrderKeyForReplan(job) {
  const time = Date.parse(job.time || '');
  const created = Date.parse(job.created || '');
  return [Number.isFinite(time) ? time : 0, Number.isFinite(created) ? created : 0, String(job.id || '')];
}
function replanJobTimes(jobs, pageId, intervalMinutes, startTime, existingTimes) {
  const page = String(pageId ?? '');
  const first = new Date(startTime);
  if (!page) throw new Error('请指定要重新排时间的专页。');
  if (!Number.isFinite(first.getTime())) throw new Error('请选择有效的日期与时间。');
  const interval = Number(intervalMinutes);
  if (!Number.isFinite(interval) || interval < 0 || interval > 1440) throw new Error('排帖间隔须为 0 至 1440 分钟。');
  const targets = [...(jobs || []).filter(j => String(j?.page ?? '') === page)]
    .sort((a, b) => { const [ta, ca, ia] = jobOrderKeyForReplan(a), [tb, cb, ib] = jobOrderKeyForReplan(b); return ta - tb || ca - cb || (ia < ib ? -1 : ia > ib ? 1 : 0); });
  const planned = planPageTimes({startTime: first.toISOString(), intervalMinutes: interval, count: targets.length, existingTimes: existingTimes || [], page});
  return targets.map((job, i) => ({jobId: job.id, originalTime: job.time, time: planned[i].time, timeMs: planned[i].timeMs, intervalMinutes: interval, autoDelayed: planned[i].autoDelayed, delayReason: planned[i].autoDelayReason}));
}
// V8.1.6: 只有用户确认后才调用。按预览把时间写回同一批任务对象
// (原地修改 jobs 数组里的对应行, 并标 autoDelayed/autoDelayReason),
// 返回被改动的任务 ID 列表。预览里没有的任务一行不动。
function applyReplannedTimes(jobs, preview) {
  if (!Array.isArray(preview)) throw new Error('预览结果格式无效。');
  const byId = new Map((jobs || []).map(j => [String(j?.id ?? ''), j]));
  const updated = [];
  for (const item of preview) {
    const job = byId.get(String(item?.jobId ?? ''));
    if (!job) continue;
    const d = new Date(item.time);
    if (!Number.isFinite(d.getTime())) throw new Error('预览里有无效的排帖时间。');
    job.time = d.toISOString();
    if (item.intervalMinutes !== undefined && item.intervalMinutes !== null && item.intervalMinutes !== '') {
      const iv = Number(item.intervalMinutes);
      if (Number.isFinite(iv) && iv >= 0) job.intervalMinutes = clampDefaultPageIntervalMinutes(iv);
    }
    job.autoDelayed = Boolean(item.autoDelayed);
    job.autoDelayReason = String(item.delayReason || item.autoDelayReason || '');
    updated.push(job.id);
  }
  return updated;
}
// V8.1.11 C1 路: 批量清理口径 (P1-2, 纯函数)。只删任务行, 绝不删
// 帖文库原始素材、专页/小组、发布记录、已确认的真实链接、已取得
// 的数据采集结果; 已提交过的任务绝不因此重发。
//   'delete'  只删任务行 (记录与防重发标记另有载体, 见下);
//   'archive' 只可归档 (已发布), 不可删除;
//   'skip'    不可清理, reason 说明原因。
// 防重发标记的载体:
//   - 有发布记录时, 记录行 (records) 按 tuple 挡住重排;
//   - 无记录时, 任务行本身 (submissionAttemptedAt) 是唯一标记,
//     所以已提交但无记录的任务一律跳过, 须先回填真实链接 (回填
//     后记录成为标记, 即可清理) 或保持任务行不动。
// “提交前失败” = status==='failed' 且从未进入提交阶段
// (submissionAttemptedAt 为空, 与 A 路提交状态机对齐: 只有
// submitted=false 的失败才进提交前失败口径); 已提交的失败只能
// 按待核查清理, 且清理时不删防重发标记。
function isPreSubmitFailure(job) {
  return job?.status === 'failed' && !job?.submissionAttemptedAt;
}
const CLEANUP_DELETABLE_STATUSES = new Set(['draft', 'queued', 'armed', 'waiting_interval', 'paused', 'canceled', 'failed']);
function classifyJobCleanup(job, records = []) {
  if (!job || typeof job !== 'object') return {action: 'skip', reason: '任务不存在。'};
  if (job.status === 'running') return {action: 'skip', reason: '执行中：仅可请求停止。'};
  if (job.status === 'rechecking') return {action: 'skip', reason: '正在重新核查链接：请等核查结束后再处理。'};
  if (job.status === 'posted') return {action: 'archive', reason: '已发布：仅可归档，保留发布历史。'};
  if (job.submissionAttemptedAt) {
    const hasRecord = (records || []).some(r => tuple(r) === tuple(job));
    if (!hasRecord) return {action: 'skip', reason: '已进入发布提交阶段但未确认链接：请先到 Facebook 核对并回填真实链接（回填后即可清理），直接清理会丢失防重发标记。'};
    return {action: 'delete', reason: ''};
  }
  if (job.status === 'needs_review' || job.status === 'awaiting_review') return {action: 'delete', reason: ''};
  if (CLEANUP_DELETABLE_STATUSES.has(job.status)) return {action: 'delete', reason: ''};
  return {action: 'skip', reason: '当前状态不可清理：' + String(job.status)};
}
// 小组导入字段定义 (C2 路在 Management.jsx/Forms.jsx 与导入模板里
// 接; 数据层只定义字段与匹配逻辑, 不碰界面)。
const GROUP_MEMBER_COUNT_IMPORT = {
  field: 'memberCount',
  label: '小组成员数',
  headers: ['小组成员数', '小组人数'],
  aliases: ['小组成员数', '小组人数', '成员数', '成员人数', 'memberCount', 'members', 'member_count'],
  type: 'integer',
  unknownLabel: '未知',
  updatedAtField: 'memberCountUpdatedAt',
  updatedAtLabel: '人数更新时间',
};
// 导入/手动录入时小组行的匹配键: 小组 ID 优先, 无 ID 时从小组链接
// 取 /groups/<数字 ID>; 两者都没有返回 null (调用方按缺 ID 报错)。
function groupUpsertKey(input = {}) {
  const id = text(input.id || '');
  if (id) return id;
  const m = String(input.url || '').match(/\/groups\/(\d{1,30})(?:[\/?#]|$)/);
  return m ? m[1] : null;
}
function isAccountInCooldown(account) {
  if (!account || typeof account !== 'object') return false;
  return account.cooldown === true || ['account_restricted', 'disabled', 'banned'].includes(String(account.status || ''));
}

// V8.1.33: 失败排帖自动换号重试配置解析
function resolveFailedJobRetrySettings(settings = {}) {
  const s = settings || {};
  const enabled = s.failedJobRetryEnabled !== false;
  const rawDelay = Number(s.failedJobRetryDelayMinutes);
  const delayMinutes = Number.isFinite(rawDelay) && rawDelay >= 0 && rawDelay <= 1440 ? Math.trunc(rawDelay) : 5;
  const rawMax = Number(s.failedJobMaxRetries);
  const maxRetries = Number.isFinite(rawMax) && rawMax >= 1 && rawMax <= 20 ? Math.trunc(rawMax) : 3;
  return {enabled: enabled && delayMinutes > 0, rawEnabled: enabled, delayMinutes, maxRetries};
}

// V8.1.33: 判定一条提交前失败排帖是否适合进入自动换号重试倒计时
// 仅对未提交、非专页级限流、非素材/内容本身损坏的失败启用；已提交过的绝不自动重发。
const NON_RETRYABLE_FAILURE_RE = /已进入.*提交|已发布|已取消|不能直接重发|不会重发|专页受限|帖文正文和素材均为空|素材.*缺失|本地文件缺失|合成图.*未生成|历史拼接图|排帖内容不存在|专页或小组网址无效/i;
function isRetryablePublishFailure(job, errorText = '') {
  if (!job || typeof job !== 'object') return false;
  if (job.submissionAttemptedAt) return false;
  if (job.restrictedReason === 'page_restricted') return false;
  if (job.autoRetryCanceled === true) return false;
  if (job.mode && job.mode !== 'automatic') return false;
  const msg = String(errorText || job.error || '').trim();
  if (msg && NON_RETRYABLE_FAILURE_RE.test(msg)) return false;
  return true;
}

// V8.1.33: 按“可以正常发帖、曾经发送成功的健康账号优先”排序指定专页下的可用账号。
// 优先级：非冷却健康账号 > 在该专页有真实发布成功记录 > 全局有发布成功记录 > 最近成功发帖时间越新越前 > 已验证状态。
function rankHealthyAccountsForPage(pageId, state = {}, {excludeAccountIds = []} = {}) {
  const pid = String(pageId || '').trim();
  if (!pid) return [];
  const excluded = new Set((Array.isArray(excludeAccountIds) ? excludeAccountIds : []).map(x => String(x || '').trim()).filter(Boolean));
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  const bindings = Array.isArray(state?.bindings) ? state.bindings : [];
  const records = Array.isArray(state?.records) ? state.records : [];
  const boundIds = [...new Set(bindings.filter(b => String(b?.page || '') === pid && b?.account).map(b => String(b.account)))];
  if (!boundIds.length) return [];

  const pageSuccessCount = new Map();
  const pageLatestMs = new Map();
  const totalSuccessCount = new Map();
  const totalLatestMs = new Map();
  for (const r of records) {
    const aid = String(r?.account || '').trim();
    if (!aid) continue;
    totalSuccessCount.set(aid, (totalSuccessCount.get(aid) || 0) + 1);
    const t = Date.parse(r?.published || r?.created || '');
    if (Number.isFinite(t) && t > (totalLatestMs.get(aid) || 0)) totalLatestMs.set(aid, t);
    if (String(r?.page || '') === pid) {
      pageSuccessCount.set(aid, (pageSuccessCount.get(aid) || 0) + 1);
      if (Number.isFinite(t) && t > (pageLatestMs.get(aid) || 0)) pageLatestMs.set(aid, t);
    }
  }

  const candidates = [];
  for (const aid of boundIds) {
    if (excluded.has(aid)) continue;
    const acc = accounts.find(a => a && a.id === aid);
    if (!acc || isAccountInCooldown(acc)) continue;
    const pCnt = pageSuccessCount.get(aid) || 0;
    const tCnt = Math.max(totalSuccessCount.get(aid) || 0, Number(acc.publishSuccessCount) || 0);
    const accLastMs = Date.parse(acc.lastPublishedAt || '');
    const latestMs = Math.max(pageLatestMs.get(aid) || 0, totalLatestMs.get(aid) || 0, Number.isFinite(accLastMs) ? accLastMs : 0);
    candidates.push({
      account: acc,
      pageSuccess: pCnt,
      totalSuccess: tCnt,
      latestMs,
      verified: acc.status === 'verified' ? 1 : 0,
    });
  }

  candidates.sort((a, b) =>
    (b.pageSuccess > 0 ? 1 : 0) - (a.pageSuccess > 0 ? 1 : 0)
    || (b.totalSuccess > 0 ? 1 : 0) - (a.totalSuccess > 0 ? 1 : 0)
    || (b.latestMs - a.latestMs)
    || (b.verified - a.verified)
    || (b.pageSuccess - a.pageSuccess)
    || (b.totalSuccess - a.totalSuccess)
  );
  return candidates.map(c => c.account);
}

// V8.1.33: 发布记录与采集仅纳入专页发帖，严禁将个人账号养号发帖混入发布记录与数据采集。
function isPagePublishRecord(record, state = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.isNurture === true || record.identityType === 'personal' || record.target === '@profile') return false;
  const src = String(record.source || '').toLowerCase();
  const snapSrc = String(record.contentSnapshot?.source || '').toLowerCase();
  if (src === 'nurture' || src.includes('养号') || src.includes('个人号') || snapSrc === 'nurture') return false;
  const pid = String(record.page || '').trim();
  if (!pid || pid === '@profile' || pid === 'personal') return false;
  const pages = Array.isArray(state?.pages) ? state.pages : [];
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  if (pages.length && !pages.some(p => String(p?.id || '') === pid)) {
    // 若该记录的 page 字段并非任何已知专页，且与某个个人账号 ID / FBID 一致，视为个人号帖文
    if (accounts.some(a => String(a?.id || '') === pid || (a?.fbid && String(a.fbid) === pid))) return false;
  }
  const nurtureJobs = Array.isArray(state?.nurture?.jobs) ? state.nurture.jobs : [];
  if (nurtureJobs.length && record.link) {
    let recKey = '';
    try { recKey = canonicalPostURL(record.link); } catch { recKey = String(record.link).trim(); }
    const matchedNurture = nurtureJobs.some(nj => {
      if (!nj?.link) return false;
      try { return canonicalPostURL(nj.link) === recKey; } catch { return String(nj.link).trim() === recKey; }
    });
    if (matchedNurture) {
      const backedByPageJob = Array.isArray(state?.jobs) && state.jobs.some(j => j?.link && j.page === pid && (() => {
        try { return canonicalPostURL(j.link) === recKey; } catch { return String(j.link).trim() === recKey; }
      })());
      if (!backedByPageJob) return false;
    }
  }
  return true;
}

function createDomain(store) {
  function mutate(label,fn) { let result;store.update(label,s=>{result=fn(s);});return clone(result); }
  function upsert(s,kind,entity,indexById) { const index=indexById?(indexById.get(text(entity.id))??-1):s[kind].findIndex(r=>r.id===text(entity.id));const row=prepareEntity(kind,entity,index<0?null:s[kind][index],s.settings);if(index<0){s[kind].push(row);indexById?.set(row.id,s[kind].length-1);}else s[kind][index]=row;return row; }
  return {
    store,
    saveEntity(kind,entity) { return mutate('保存资料：'+kind,s=>{
      if(kind==='pages'&&entity&&entity.maxConcurrentBrowsers!==undefined&&entity.maxConcurrentBrowsers!==''){
        const requested=Math.trunc(Number(entity.maxConcurrentBrowsers));
        const pageId=text(entity.id||'');
        const boundCount=pageId?s.bindings.filter(b=>String(b.page)===pageId).length:0;
        const maxAllowed=Math.max(1,boundCount);
        if(!Number.isFinite(requested)||requested<1)throw new Error('同时运行浏览器数量须为至少 1 的整数。');
        if(boundCount===0&&requested>1)throw new Error('该专页尚未绑定账号，请先在专页小组池绑定账号后再调高同时运行浏览器数。');
        if(requested>maxAllowed)throw new Error(`同时运行浏览器数量（${requested}）不能大于该专页已绑定的账号数量（${boundCount}）。`);
      }
      return upsert(s,kind,entity);
    }); },
    importEntities(kind,rows) { return mutate('批量导入 '+kind+'：'+rows.length+' 条',s=>{
      const generatedPosts=new Map();
      const indexById=new Map(s[kind].map((row,index)=>[row.id,index]));
      if(kind==='posts')for(const post of s.posts)try{const key=postContentKey(post);if(!generatedPosts.has(key))generatedPosts.set(key,post.id);}catch{}
      const trackedUpsert=input=>{
        let oldKey='';if(kind==='posts'){const old=s.posts[indexById.get(text(input.id))];if(old)try{oldKey=postContentKey(old);}catch{}}
        const saved=upsert(s,kind,input,indexById);
        if(kind==='posts'){
          const key=postContentKey(saved);
          if(oldKey&&oldKey!==key&&generatedPosts.get(oldKey)===saved.id){generatedPosts.delete(oldKey);const peer=s.posts.find(p=>p.id!==saved.id&&(()=>{try{return postContentKey(p)===oldKey;}catch{return false;}})());if(peer)generatedPosts.set(oldKey,peer.id);}
          generatedPosts.set(key,saved.id);
        }
        return saved;
      };
      return rows.map(input=>{
        // V8.1.11 C1 路: 小组导入以 ID 为主要匹配依据。行里没有 ID
        // 但有小组链接时, 先从链接取 ID 再查已有行 (prepareEntity
        // 里才推导就晚了: upsert 的查表用的是原始 input.id)。
        if(kind==='groups'&&!text(input.id)){const key=groupUpsertKey(input);if(key)input={...input,id:key};}
        let row=input;
        if(kind==='accounts'&&(!text(input.id)||input._importGeneratedId===true)){
          const fbid=text(input.fbid||''), emailLower=text(input.email||'').toLowerCase();
          const existing=s.accounts.find(a=>(fbid&&a.fbid&&a.fbid===fbid)||(emailLower&&a.email&&a.email.toLowerCase()===emailLower));
          if(existing)row={...input,id:existing.id};
          return trackedUpsert(row);
        }
        if(kind==='posts'&&(!text(input.id)||input._importGeneratedId===true)){
          const prepared=prepareEntity(kind,input,null,s.settings),key=postContentKey(prepared),existing=generatedPosts.get(key);
          row={...input,id:existing||prepared.id};
          // A previously imported post may later have been edited while keeping
          // its ID. Do not overwrite that new content on reimport of the old row.
          if(!existing&&indexById.has(row.id))row.id=uid('post');
          return trackedUpsert(row);
        }
        return trackedUpsert(row);
      });
    }); },
    deleteEntity(kind,id,{force=false}={}) {
      if(!ENTITY_KINDS.includes(kind))throw new Error('不支持删除此类型。');
      return mutate('删除资料：'+kind,s=>{
        const targetEntity=exists(s,kind,id);
        if(kind==='accounts'){
          // V8.1.35: 删除账号时安全保留所有历史发布记录与数据分析，绝不因删号丢失历史记录；
          // 正在执行中的任务拦截；未提交待发排帖自动转交给同专页其他健康绑定账号（无可用账号则暂停）；
          // 同时清理所有备用账号链、专页绑定、采集默认账号及养号中心引用。
          if(s.jobs.some(j=>(j.account===id||(Array.isArray(j.accounts)&&j.accounts.includes(id)))&&(j.status==='running'||j.status==='rechecking'))){
            throw new Error('该账号有正在执行中的任务，请先停止后再删除。');
          }
          s.bindings=s.bindings.filter(r=>r.account!==id);
          if(s.settings.collector===id)s.settings.collector='';
          for(const pg of s.pages){
            const bc=s.bindings.filter(b=>b.page===pg.id).length;
            pg.maxConcurrentBrowsers=clampPageMaxConcurrentBrowsers(pg.maxConcurrentBrowsers,Math.max(1,bc));
          }
          let reassignedJobs=0, pausedJobs=0, preservedRecords=0;
          for(const j of s.jobs){
            const hadInChain=Array.isArray(j.accounts)&&j.accounts.includes(id);
            if(hadInChain)j.accounts=j.accounts.filter(x=>x!==id);
            if(j.account!==id)continue;
            if(['posted','canceled'].includes(j.status)||j.submissionAttemptedAt){
              j.account='';
              if(!Array.isArray(j.accounts))j.accounts=[];
              continue;
            }
            const remaining=rankHealthyAccountsForPage(j.page,s,{excludeAccountIds:[id]});
            if(remaining.length){
              j.account=remaining[0].id;
              j.accounts=remaining.map(x=>x.id);
              reassignedJobs++;
            }else{
              j.account='';
              j.accounts=[];
              if(['armed','queued','waiting_interval'].includes(j.status)){
                j.status='paused';
                j.retryPending=false;
                j.retryAt='';
                j.delayUntil='';
                j.delayReason='';
                j.error=`原发帖账号“${targetEntity.name||id}”已删除，且该专页暂无其他绑定账号；请绑定新账号后恢复。`;
              }
              pausedJobs++;
            }
          }
          for(const r of s.records){
            if(r.account===id){
              if(!r.deletedAccountName)r.deletedAccountName=targetEntity.name||id;
              r.account='';
              preservedRecords++;
            }
          }
          s.accounts=s.accounts.filter(r=>r.id!==id);
          return {deleted:id,removedJobs:0,removedRecords:0,reassignedJobs,pausedJobs,preservedRecords};
        }
        const field={pages:'page',groups:'target',posts:'post'}[kind];
        let removedJobs=0, removedRecords=0;
        if(field){
          const blockingJobs=s.jobs.filter(j=>j[field]===id), blockingRecords=s.records.filter(r=>r[field]===id);
          if(blockingJobs.length||blockingRecords.length){
            if(!force){
              const show=(rows,label)=>rows.length?label+' '+rows.length+' 条（'+rows.slice(0,3).map(r=>String(r.id)).join('、')+(rows.length>3?'……':'')+'）':'';
              throw new Error('该资料被排帖或发布历史使用，请先处理对应记录：'+[show(blockingJobs,'排帖'),show(blockingRecords,'发布记录')].filter(Boolean).join('；')+'。先取消或删除这些排帖/记录，再删除此资料。');
            }
            if(blockingJobs.some(j=>j.status==='running'||j.status==='rechecking'))throw new Error('该资料有正在执行中的任务，请先停止后再删除。');
            removedJobs=blockingJobs.length;
            removedRecords=blockingRecords.length;
            s.jobs=s.jobs.filter(j=>j[field]!==id);
            s.records=s.records.filter(r=>r[field]!==id);
          }
        }
        if(kind==='pages') { s.pools=s.pools.filter(r=>r.page!==id);s.bindings=s.bindings.filter(r=>r.page!==id); }
        if(kind==='groups')s.pools=s.pools.filter(r=>r.group!==id);
        s[kind]=s[kind].filter(r=>r.id!==id);return {deleted:id,removedJobs,removedRecords};
      });
    },
    // V8.1.35: 账号管理上下拖动排序（支持全量排序或当前分组/搜索筛选子集原地重排，绝不丢失隐藏账号）
    reorderAccounts(orderedIds=[]) {
      if(!Array.isArray(orderedIds)||!orderedIds.length)throw new Error('请提供有效的账号排序列表。');
      return mutate('调整账号顺序',s=>{
        const byId=new Map(s.accounts.map(a=>[a.id,a]));
        const cleanIds=[...new Set(orderedIds.map(x=>text(x)).filter(id=>byId.has(id)))];
        if(cleanIds.length<2)return {count:s.accounts.length,order:s.accounts.map(a=>a.id)};
        const cleanSet=new Set(cleanIds);
        const slotIndexes=[];
        s.accounts.forEach((acc,idx)=>{if(cleanSet.has(acc.id))slotIndexes.push(idx);});
        const next=[...s.accounts];
        slotIndexes.forEach((slotIdx,i)=>{next[slotIdx]=byId.get(cleanIds[i]);});
        s.accounts=next;
        return {count:s.accounts.length,order:s.accounts.map(a=>a.id)};
      });
    },
    // V8.1.39: 专页小组池 / 小组管理上下拖动排序（支持全量排序或当前分组/搜索筛选子集原地重排，绝不丢失隐藏小组）
    reorderGroups(orderedIds=[]) {
      if(!Array.isArray(orderedIds)||!orderedIds.length)throw new Error('请提供有效的小组排序列表。');
      return mutate('调整小组顺序',s=>{
        const byId=new Map(s.groups.map(g=>[g.id,g]));
        const cleanIds=[...new Set(orderedIds.map(x=>text(x)).filter(id=>byId.has(id)))];
        if(cleanIds.length<2)return {count:s.groups.length,order:s.groups.map(g=>g.id)};
        const cleanSet=new Set(cleanIds);
        const slotIndexes=[];
        s.groups.forEach((grp,idx)=>{if(cleanSet.has(grp.id))slotIndexes.push(idx);});
        const next=[...s.groups];
        slotIndexes.forEach((slotIdx,i)=>{next[slotIdx]=byId.get(cleanIds[i]);});
        s.groups=next;
        return {count:s.groups.length,order:s.groups.map(g=>g.id)};
      });
    },
    cleanupPosts() {
      // One-click library cleanup: remove only posts that no job and no
      // published record refers to. Anything scheduled, posted or recorded
      // is kept, so this can never break a schedule or a history row.
      return mutate('一键清理帖文库', s => {
        const used = new Set([...s.jobs.map(j => j.post), ...s.records.map(r => r.post)]);
        const removable = s.posts.filter(p => !used.has(p.id));
        const deletedIds = removable.map(p => p.id);
        s.posts = s.posts.filter(p => used.has(p.id));
        return {deleted: deletedIds.length, deletedIds, kept: s.posts.length};
      });
    },
    cleanupJobs() {
      // One-click schedule cleanup: remove only finished or dead jobs
      // (posted / canceled / failed). Live jobs (queued / armed / running /
      // paused / awaiting review / needs review) are kept, and records are
      // never touched, so the never-repost rule survives cleanup.
      return mutate('一键清理排帖', s => {
        const dead = new Set(['posted','canceled','failed']);
        const removable = s.jobs.filter(j => dead.has(j.status));
        const deletedIds = removable.map(j => j.id);
        s.jobs = s.jobs.filter(j => !dead.has(j.status));
        return {deleted: deletedIds.length, deletedIds, kept: s.jobs.length};
      });
    },
    // V8.1.11 C1 路: 按状态/选中批量清理 (P1-2)。main.cjs 的
    // jobs:cleanup-by-status 优先调这里 (函数存在即用, 否则回落
    // 到 store.cjs 的白名单兜底)。口径见 classifyJobCleanup:
    // 待核查只在已有发布记录时删行 (记录保留防重发标记, 无记录
    // 的已提交任务跳过并说明原因); 提交前失败只认 failed 且未
    // 提交; 待启动/已暂停/选中非运行按白名单删行。只删任务行,
    // 记录/素材/专页小组绝不动。
    cleanupJobsByStatus({statuses, ids} = {}) {
      return mutate('按状态清理排帖', s => {
        const wantedStatuses = Array.isArray(statuses) && statuses.length ? new Set(statuses.map(String)) : null;
        const wantedIds = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
        const deletedIds = [], skipped = [], survivors = [];
        for (const job of s.jobs) {
          if (wantedIds && !wantedIds.has(String(job.id))) { survivors.push(job); continue; }
          if (!wantedIds && wantedStatuses && !wantedStatuses.has(String(job.status))) { survivors.push(job); continue; }
          if (wantedIds && wantedStatuses && !wantedStatuses.has(String(job.status))) { survivors.push(job); skipped.push({id: job.id, reason: '当前状态不在本次清理范围'}); continue; }
          const verdict = classifyJobCleanup(job, s.records);
          if (verdict.action === 'delete') deletedIds.push(job.id);
          else { survivors.push(job); skipped.push({id: job.id, reason: verdict.reason}); }
        }
        s.jobs = survivors;
        return {deleted: deletedIds.length, deletedIds, skipped, kept: s.jobs.length};
      });
    },
    deletePosts(ids, {force = false} = {}) {
      // Bulk library delete: default (force=false) keeps posts with jobs or records.
      // When force=true (explicit user confirm in UI), deletes all selected posts
      // along with their non-running jobs & history records; actively running /
      // rechecking jobs are still protected.
      if (!Array.isArray(ids) || !ids.length) throw new Error('请选择要删除的帖文。');
      return mutate('批量删除帖文库', s => {
        const targets = [...new Set(ids.map(id => String(id)))];
        if (force) {
          const activeBusy = new Set(s.jobs.filter(j => ['running', 'rechecking'].includes(j.status)).map(j => j.post));
          const deletedIds = [], keptIds = [];
          for (const id of targets) (activeBusy.has(id) ? keptIds : deletedIds).push(id);
          const drop = new Set(deletedIds);
          const beforeJobs = s.jobs.length, beforeRecords = s.records.length;
          s.jobs = s.jobs.filter(j => !drop.has(j.post));
          s.records = s.records.filter(r => !drop.has(r.post));
          s.posts = s.posts.filter(p => !drop.has(p.id));
          return {deleted: deletedIds.length, deletedIds, kept: keptIds.length, keptIds, removedJobs: beforeJobs - s.jobs.length, removedRecords: beforeRecords - s.records.length};
        }
        const used = new Set([...s.jobs.map(j => j.post), ...s.records.map(r => r.post)]);
        const deletedIds = [], keptIds = [];
        for (const id of targets) (used.has(id) ? keptIds : deletedIds).push(id);
        s.posts = s.posts.filter(p => !deletedIds.includes(p.id));
        return {deleted: deletedIds.length, deletedIds, kept: keptIds.length, keptIds};
      });
    },
    saveSettings(patch) { if(!object(patch))throw new Error('设置格式无效。');return mutate('保存配置',s=>{for(const[key,value]of Object.entries(patch)){if(!SETTINGS.has(key))throw new Error('不支持的设置项：'+key);s.settings[key]=clone(value);}if(s.settings.browserPath!==undefined)s.settings.browserPath=validateBrowserExecutablePath(s.settings.browserPath);if(s.settings.keyRotationDays!==undefined){const kd=Math.trunc(Number(s.settings.keyRotationDays));s.settings.keyRotationDays=Number.isFinite(kd)?Math.min(365,Math.max(7,kd)):90;}if(s.settings.aiVisionSendScreenshot!==undefined)s.settings.aiVisionSendScreenshot=s.settings.aiVisionSendScreenshot!==false;if(s.settings.aiVisionBlockSensitivePages!==undefined)s.settings.aiVisionBlockSensitivePages=s.settings.aiVisionBlockSensitivePages!==false;if(s.settings.autoCheckUpdates!==undefined)s.settings.autoCheckUpdates=s.settings.autoCheckUpdates!==false;if(s.settings.updateRepo!==undefined)s.settings.updateRepo=normalizeUpdateRepo(s.settings.updateRepo);if(s.settings.collector)exists(s,'accounts',s.settings.collector);if(s.settings.geminiModel&&!/^[\w.:/-]+$/.test(String(s.settings.geminiModel)))throw new Error('Gemini 模型名称格式无效。');if(s.settings.groqModel&&!/^[\w.:/-]+$/.test(String(s.settings.groqModel)))throw new Error('Groq 模型名称格式无效。');if(!Number.isFinite(Number(s.settings.publishIntervalMinutes))||Number(s.settings.publishIntervalMinutes)<0)throw new Error('排帖间隔无效。');if(s.settings.defaultPageIntervalMinutes!==undefined&&(!Number.isFinite(Number(s.settings.defaultPageIntervalMinutes))||Number(s.settings.defaultPageIntervalMinutes)<0||Number(s.settings.defaultPageIntervalMinutes)>1440))throw new Error('同专页默认发布间隔须为 0 至 1440 分钟。');// V8.1.6: defaultPageIntervalMinutes 与旧键 publishIntervalMinutes
      // 指同一间隔, 保存任一键都同步另一键, 新旧界面不再各写各的;
      // 改后立即用于后续 createJobs / 立即执行排队, 不用重启。
      if(patch.defaultPageIntervalMinutes!==undefined){s.settings.defaultPageIntervalMinutes=clampDefaultPageIntervalMinutes(s.settings.defaultPageIntervalMinutes);s.settings.publishIntervalMinutes=s.settings.defaultPageIntervalMinutes;}
      else if(patch.publishIntervalMinutes!==undefined){s.settings.publishIntervalMinutes=clampDefaultPageIntervalMinutes(s.settings.publishIntervalMinutes);s.settings.defaultPageIntervalMinutes=s.settings.publishIntervalMinutes;}
      else s.settings.defaultPageIntervalMinutes=clampDefaultPageIntervalMinutes(s.settings.defaultPageIntervalMinutes,resolveDefaultPageInterval(s.settings));if(!Number.isInteger(Number(s.settings.operationPaceMs ?? 280))||Number(s.settings.operationPaceMs??280)<0||Number(s.settings.operationPaceMs??280)>1200)throw new Error('可视化动作间隔必须是 0–1200 毫秒。');if(s.settings.maxBrowsers===undefined||patch.maxBrowsers!==undefined)s.settings.maxBrowsers=clampMaxBrowsers(s.settings.maxBrowsers,DEFAULT_MAX_BROWSERS);if(s.settings.autoCloseBrowserAfterPost===undefined)s.settings.autoCloseBrowserAfterPost=true;else s.settings.autoCloseBrowserAfterPost=s.settings.autoCloseBrowserAfterPost!==false;if(s.settings.preflightPageLoadWaitMs===undefined||patch.preflightPageLoadWaitMs!==undefined)s.settings.preflightPageLoadWaitMs=clampPreflightPageLoadWaitMs(s.settings.preflightPageLoadWaitMs);if(s.settings.preflightContentWaitMs===undefined||patch.preflightContentWaitMs!==undefined)s.settings.preflightContentWaitMs=clampPreflightContentWaitMs(s.settings.preflightContentWaitMs);if(s.settings.preflightContentCheckCount===undefined||patch.preflightContentCheckCount!==undefined)s.settings.preflightContentCheckCount=clampPreflightContentCheckCount(s.settings.preflightContentCheckCount);if(s.settings.preflightManualPreviewMs===undefined||patch.preflightManualPreviewMs!==undefined)s.settings.preflightManualPreviewMs=clampManualWaitMs(s.settings.preflightManualPreviewMs);if(s.settings.postPublishCheckWaitMs===undefined||patch.postPublishCheckWaitMs!==undefined)s.settings.postPublishCheckWaitMs=clampPostPublishCheckWaitMs(s.settings.postPublishCheckWaitMs);if(s.settings.postPublishManualViewMs===undefined||patch.postPublishManualViewMs!==undefined)s.settings.postPublishManualViewMs=clampManualWaitMs(s.settings.postPublishManualViewMs);
      // V8.1.11 C1 路: 默认排帖延迟时间 (默认 3 分钟, 0 = 立即执行)
      // 与首页/专页/小组三路检查时间上限 (默认各 5 秒)。延迟只决定
      // 第一条任务的开始时间, 与同专页发布间隔相互独立。
      if(s.settings.defaultScheduleDelayMs===undefined||patch.defaultScheduleDelayMs!==undefined)s.settings.defaultScheduleDelayMs=clampScheduleDelayMs(s.settings.defaultScheduleDelayMs);
      if(s.settings.warmUpDurationMs===undefined||patch.warmUpDurationMs!==undefined)s.settings.warmUpDurationMs=clampWarmUpDurationMs(s.settings.warmUpDurationMs,DEFAULT_WARMUP_DURATION_MS);
      for(const key of ['preflightHomeCheckWaitMs','preflightPageCheckWaitMs','preflightGroupCheckWaitMs'])if(s.settings[key]===undefined||patch[key]!==undefined)s.settings[key]=clampTargetCheckWaitMs(s.settings[key]);
      // A 路 P1-1 补项 (lane-a-needs.md §2): 发布后展示检查时间上限, 默认 15 秒, 上限 60 秒。
      if(s.settings.postPublishDisplayCheckWaitMs===undefined||patch.postPublishDisplayCheckWaitMs!==undefined)s.settings.postPublishDisplayCheckWaitMs=clampTargetCheckWaitMs(s.settings.postPublishDisplayCheckWaitMs,DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS);
      // V8.1.11 C1 路: 保存诊断信息后自动关闭浏览器, 默认开
      // (A 路浏览器关闭逻辑读它, 见 lane-c1-needs.md)。
      if(s.settings.autoCloseBrowserAfterDiagnostics===undefined)s.settings.autoCloseBrowserAfterDiagnostics=true;else s.settings.autoCloseBrowserAfterDiagnostics=s.settings.autoCloseBrowserAfterDiagnostics!==false;
      // V8.1.11 集成 (C2 路): 小组管理卡片/列表显示模式, 只认 card / list。
      if(s.settings.groupsViewMode===undefined)s.settings.groupsViewMode='card';else if(!['card','list'].includes(s.settings.groupsViewMode))s.settings.groupsViewMode='card';
      if(s.settings.accountsViewMode===undefined)s.settings.accountsViewMode='card';else if(!['card','list'].includes(s.settings.accountsViewMode))s.settings.accountsViewMode='card';
      if(s.settings.poolsViewMode===undefined)s.settings.poolsViewMode='card';else if(!['card','list'].includes(s.settings.poolsViewMode))s.settings.poolsViewMode='card';
      s.settings.customGroups=normalizeCustomGroups(s.settings.customGroups);
      // V8.1.7: 调度器总开关与逾期策略。schedulerEnabled 缺省 true,
      // 改后立即生效 (main.cjs 在保存后立即 tick 一次); overdueMaxMinutes
      // 须为 0–1440 的整数, 0 表示不补发; overduePolicy 只接受
      // confirm / reschedule / skip, 默认 confirm。
      if(s.settings.schedulerEnabled===undefined)s.settings.schedulerEnabled=true;else s.settings.schedulerEnabled=s.settings.schedulerEnabled!==false;
      if(s.settings.overdueMaxMinutes===undefined)s.settings.overdueMaxMinutes=60;else{const n=Number(s.settings.overdueMaxMinutes);if(!Number.isInteger(n)||n<0||n>1440)throw new Error('逾期补发窗口须为 0 至 1440 分钟。');s.settings.overdueMaxMinutes=n;}
      if(s.settings.overduePolicy===undefined)s.settings.overduePolicy='confirm';else if(!['confirm','reschedule','skip'].includes(s.settings.overduePolicy))throw new Error('逾期策略无效, 应为 confirm / reschedule / skip。');
      // V8.1.33/V8.1.34: 失败排帖自动换号重试倒计时 + 真人化会话保活与轮换设置
      if(s.settings.failedJobRetryEnabled===undefined)s.settings.failedJobRetryEnabled=true;else s.settings.failedJobRetryEnabled=s.settings.failedJobRetryEnabled!==false;
      if(s.settings.failedJobRetryDelayMinutes===undefined)s.settings.failedJobRetryDelayMinutes=5;else{const n=Number(s.settings.failedJobRetryDelayMinutes);if(!Number.isInteger(n)||n<0||n>1440)throw new Error('失败换号重试倒计时须为 0 至 1440 分钟。');s.settings.failedJobRetryDelayMinutes=n;}
      if(s.settings.failedJobMaxRetries===undefined)s.settings.failedJobMaxRetries=3;else{const n=Number(s.settings.failedJobMaxRetries);if(!Number.isInteger(n)||n<1||n>20)throw new Error('失败自动重试最大次数须为 1 至 20 次。');s.settings.failedJobMaxRetries=n;}
      if(s.settings.humanLikeSession===undefined)s.settings.humanLikeSession=true;else s.settings.humanLikeSession=s.settings.humanLikeSession!==false;
      // V8.1.7 后台运行与托盘：缺省值按默认补齐；显式值只认布尔语义
      //（!==false 为开，===true 为开），非法值不抛错、回落到默认。
      if(s.settings.minimizeToTray===undefined)s.settings.minimizeToTray=true;else s.settings.minimizeToTray=s.settings.minimizeToTray!==false;
      for(const key of ['showBrowserWindow','showClickIndicator','autoLoginOnTask','autoSelectPageIdentity','warmUpBeforePost'])if(s.settings[key]!==undefined)s.settings[key]=s.settings[key]!==false;
      for(const key of ['closeToTray','openAtLogin','preventSleepWhenPending','defaultFbAiLabel','defaultWhatsappButton','collectSilent','autoCollectEnabled'])s.settings[key]=s.settings[key]===true;
      if(patch.collectAccounts!==undefined){
        const rawList=Array.isArray(patch.collectAccounts)?patch.collectAccounts:[];
        const validAccIds=new Set((s.accounts||[]).map(a=>String(a.id)));
        s.settings.collectAccounts=[...new Set(rawList.map(x=>String(x||'').trim()).filter(x=>x&&validAccIds.has(x)))].slice(0,50);
        if(s.settings.collectAccounts.length&&!s.settings.collectAccounts.includes(String(s.settings.collector||''))){
          s.settings.collector=s.settings.collectAccounts[0];
        }
      }else if(!Array.isArray(s.settings.collectAccounts)){
        s.settings.collectAccounts=s.settings.collector?[String(s.settings.collector)]:[];
      }
      if(s.settings.autoCollectIntervalMinutes===undefined||patch.autoCollectIntervalMinutes!==undefined){
        const iv=Number(s.settings.autoCollectIntervalMinutes);
        s.settings.autoCollectIntervalMinutes=Number.isFinite(iv)&&iv>=5?Math.min(1440,Math.round(iv)):60;
      }
      if(s.settings.autoCollectDays===undefined||patch.autoCollectDays!==undefined){
        const days=Number(s.settings.autoCollectDays);
        s.settings.autoCollectDays=Number.isFinite(days)&&days>=1?Math.min(90,Math.round(days)):7;
      }
      if(typeof s.settings.autoCollectLastRunAt!=='string')s.settings.autoCollectLastRunAt='';
      s.settings.collectSilent=s.settings.collectSilent===true;
      s.settings.editPostSilent=s.settings.editPostSilent===true;
      migrateZoomSettings(s.settings);
  s.settings.customGroups = normalizeCustomGroups(s.settings.customGroups);
  s.settings.pinnedCommentPresets = normalizePinnedCommentPresets(s.settings.pinnedCommentPresets);
  const validPageSet = new Set(Array.isArray(s.pages) ? s.pages.map(p => String(p?.id || '')).filter(Boolean) : []);
  s.settings.groupPageBindings = normalizeGroupPageBindings(s.settings.groupPageBindings, validPageSet.size ? validPageSet : null);return s.settings;}); },
    setPool(page,groupIds) { if(!Array.isArray(groupIds))throw new Error('小组池格式无效。');return mutate('保存专页小组池',s=>{page=String(page??'').trim();exists(s,'pages',page);const groups=[...new Set(groupIds.map(id=>String(id??'').trim()).filter(Boolean))];groups.forEach(id=>exists(s,'groups',id));s.pools=s.pools.filter(r=>r.page!==page).concat(groups.map(group=>({page,group,enabled:true})));return s.pools.filter(r=>r.page===page);}); },
    setBindings(page,accountIds) {if(!Array.isArray(accountIds))throw new Error('账号绑定格式无效。');return mutate('保存专页账号绑定',s=>{page=String(page??'').trim();const p=exists(s,'pages',page);const ids=[...new Set(accountIds.map(id=>String(id??'').trim()).filter(Boolean))];ids.forEach(id=>exists(s,'accounts',id));s.bindings=s.bindings.filter(r=>r.page!==page).concat(ids.map(account=>({page,account,identity:p.name})));p.maxConcurrentBrowsers=clampPageMaxConcurrentBrowsers(p.maxConcurrentBrowsers,Math.max(1,ids.length));return s.bindings.filter(r=>r.page===page);});},
    createJobs({entries,startAt,intervalMinutes,mode='automatic',draft=false,saveAsDraft,colorBgPublishMethod='color-bg-direct',randomizeTimes=false,preferredHours=[],batch=null}={}) {
      // V8.1.7: 新建定时排帖默认 armed (等待定时, 到时间自动派发, 无需
      // 手动点启动); 只有调用方明确传 draft:true / saveAsDraft:true
      // (排帖弹窗勾选“保存为草稿”) 才进 draft。armed 任务同时写 armedAt
      // (UTC ISO), browser.prepare 对自动任务要求 armedAt, 且 tick 只派发
      // 携带 armedAt 的 queued 任务 —— 旧版本遗留的 queued (无 armedAt)
      // 因此不会被静默派发, 须经 preview/activate-legacy 一次性确认。
      const asDraft = draft === true || saveAsDraft === true;
      if(!Array.isArray(entries)||!entries.length||entries.length>10000)throw new Error('请选择 1 至 10000 个发布位置。');
      // intervalMinutes 未传时取配置中心的默认排帖间隔; 显式传 0 也有效。
      if(intervalMinutes!==undefined&&intervalMinutes!==null){const n=Number(intervalMinutes);if(!Number.isFinite(n)||n<0||n>1440)throw new Error('排帖间隔须为 0 至 1440 分钟。');}
      if(!['review','automatic'].includes(mode))throw new Error('发布方式无效。');
      const first=dateISO(startAt);
      return mutate('创建排帖：'+entries.length+' 条',s=>{
        // One post = one job per (post,page,target). A record blocks the
        // position for every account, not just the account that posted it.
        // (以下 tuple/record 去重一个字未动, 见 V8.1.3 一帖一任务规则。)
        const reserved=new Set(s.records.map(dedupKey));
        s.jobs.filter(j=>j.status!=='canceled').forEach(j=>reserved.add(dedupKey(j)));
        // V8.1.5 任务 9: 按专页排队展开时间。已有未完成任务占用的时刻
        // (取消/已发布的不占) 先登记, 本批再按专页各自从 startAt 起
        // 按间隔顺延; 撞上已占时刻自动顺延并标 autoDelayed, 不覆盖。
        // V8.1.6: 未显式传间隔时取配置的同专页默认间隔
        // (settings.defaultPageIntervalMinutes, 默认 15; 旧键
        // publishIntervalMinutes 仍兼容, 见 resolveDefaultPageInterval)。
        // 改配置后立即用于后续任务, 不重启。
        const interval=intervalMinutes===undefined||intervalMinutes===null?resolveDefaultPageInterval(s.settings):Number(intervalMinutes);
        if(!Number.isFinite(interval)||interval<0||interval>1440)throw new Error('排帖间隔须为 0 至 1440 分钟。');
        const existingByPage=new Map();
        for(const j of s.jobs){
          if(j.status==='canceled'||j.status==='posted')continue;
          const ms=Date.parse(j.time);if(!Number.isFinite(ms))continue;
          const key=pageQueueKey(j);if(!existingByPage.has(key))existingByPage.set(key,new Set());
          existingByPage.get(key).add(ms);
        }
        // V8.1.23/V8.1.31/V8.1.34: 与同专页已有排帖至少错开 2–5 分钟（随机整分钟）；
        // 当开启 randomizeTimes（一键排帖或单帖多目标排帖）时，对同批每条任务附加自然随机偏移；
        // 若由 AI 方向排帖传入 preferredHours（黄金发帖小时段），则把时间尽量引导到对应黄金时段内，
        // 同时保持同专页合理间隔与随机分钟抖动，绝不整点堆叠。
        const goldenHours=[...new Set((Array.isArray(preferredHours)?preferredHours:[]).map(Number).filter(h=>Number.isInteger(h)&&h>=0&&h<=23))].sort((a,b)=>a-b);
        const tzForSlots=s.settings.timezone||'Europe/Athens';
        const alignToGoldenHour=(candidateMs)=>{
          if(!goldenHours.length)return candidateMs;
          const clk=zonedClockParts(candidateMs,tzForSlots);
          if(goldenHours.includes(clk.hour))return candidateMs;
          // 寻找从 candidateMs 起 24 小时内最近的下一个黄金小时段（含自然随机分钟 3–54）
          for(let offsetH=1;offsetH<=24;offsetH++){
            const probeMs=candidateMs+offsetH*3600000;
            const probeClk=zonedClockParts(probeMs,tzForSlots);
            if(goldenHours.includes(probeClk.hour)){
              const randMin=3+Math.floor(Math.random()*52);
              try{
                const snapped=Date.parse(zonedWallTimeToISO(probeClk.dateStr,`${String(probeClk.hour).padStart(2,'0')}:${String(randMin).padStart(2,'0')}`,tzForSlots));
                if(Number.isFinite(snapped)&&snapped>=candidateMs)return snapped;
              }catch{}
            }
          }
          return candidateMs;
        };
        // V8.1.43: 同专页间隔小于 5 分钟（例如 2 分钟）时，最小防碰撞间隔上限为
        // interval 本身（不再按 2–5 分钟随机把 2 分钟撑成 3–5 分钟）；interval===0 时不做最小间距拉伸；
        // interval >= 5 分钟时仍保持 V8.1.23 的 2–5 分钟随机错开。
        const randomGapMs=interval>=5?()=>(2+Math.floor(Math.random()*4))*60000:(interval>0?()=>interval*60000:0);
        const basePlanned=planPageTimes({pages:entries.map(e=>e.page),startAt:first,intervalMinutes:interval,existingTimesByPage:existingByPage,minGapMs:randomGapMs});
        const pageLastShifted=new Map();
        const planned=basePlanned.map((slot,idx)=>{
          if(!randomizeTimes)return slot;
          const pageKey=String(entries[idx]?.page||'');
          const prevMs=pageLastShifted.get(pageKey)||null;
          const baseMs=Date.parse(slot.time);
          if(!Number.isFinite(baseMs))return slot;
          // V8.1.43: 短间隔（< 5 分钟，如 2 分钟）严格按用户填写的间隔排开，
          // 不再叠加随机整分钟把 2 分钟拉长成 3–4 分钟；首条任务也不随机延后。
          let shifted=baseMs;
          if(interval>=5&&entries.length>1&&idx>0){
            const maxJitterMin=Math.max(1,Math.min(10,Math.round(interval*0.2)));
            const jitterMin=Math.round((Math.random()*2-1)*maxJitterMin);
            shifted=baseMs+jitterMin*60000;
            const floorMs=prevMs?(prevMs+Math.max(2,Math.floor(interval*0.7))*60000):Date.parse(first);
            if(Number.isFinite(floorMs)&&shifted<floorMs)shifted=floorMs;
          }else if(prevMs&&interval>0&&shifted<prevMs+interval*60000){
            shifted=prevMs+interval*60000;
          }
          if(goldenHours.length){
            const aligned=alignToGoldenHour(shifted);
            if(aligned>shifted)shifted=aligned;
            if(prevMs&&interval>0&&shifted<prevMs+Math.max(1,Math.floor(interval*0.7))*60000){
              shifted=prevMs+interval*60000;
            }
          }
          pageLastShifted.set(pageKey,shifted);
          slot.time=new Date(shifted).toISOString();
          slot.timeMs=shifted;
          return slot;
        });
        const jobs=[];
        for(const [i,item]of entries.entries()){
          const post=exists(s,'posts',item.post);validatePost(post);exists(s,'pages',item.page);
          // V8.1.10 排帖门禁 (按发布模式, 见 checkPostForScheduling):
          // 彩色背景模式 ④⑤ 不需要、也不用合成图, 只核对背景样式 ID;
          // 只有模式 ⑦ 才要求已有拼接图。绝不静默改发原图或纯文字。
          const scheduleBlock=checkPostForScheduling(post,s.media.map(m=>m.id));
          if(scheduleBlock)throw new Error(scheduleBlock);
          if(item.target!=='@page'){exists(s,'groups',item.target);if(!s.pools.some(r=>r.page===item.page&&r.group===item.target&&r.enabled!==false))throw new Error('目标小组不在该专页的小组池中。');}
          // Multiple accounts are a fallback chain for ONE posting, not
          // one job each: the first checked account posts first, the rest
          // are tried only if it cannot post.
          const accounts=[...(Array.isArray(item.accounts)?item.accounts:[]),item.account].map(id=>text(id)).filter(Boolean);
          const uniqueAccounts=[...new Set(accounts)];
          if(!uniqueAccounts.length)throw new Error('请选择至少一个 Facebook 账号。');
          for(const accountId of uniqueAccounts){exists(s,'accounts',accountId);if(!s.bindings.some(r=>r.page===item.page&&r.account===accountId))throw new Error('账号尚未绑定所选专页。');}
          const key=dedupKey(item);
          const allowRepeat=item.allowRepeat===true;
          if(!allowRepeat&&reserved.has(key))throw new Error(item.target!=='@page'?'该帖文在这个小组已发布或已排帖（同一小组不论哪个专页身份都只发一次），为避免重复已阻止。':'该帖文已发布或已排帖到专页主页（每个帖文只能由一个专页发布），为避免重复已阻止。');
          reserved.add(key);
          // 注意: 这里的发布模式变量名必须是 pubMode —— createJobs 的
          // 参数 mode 是执行方式 ('review' / 'automatic'), 任务行的
          // mode 字段也必须是它; 发布模式另存为 publishMode, 绝不能
          // 覆盖执行方式 (曾因此导致 validateState 报“排帖方式无效”)。
          const pubMode=resolvePublishMode(post);
          // V8.1.10 任务快照 (完整, 建后不可改, 见 updateJob 白名单):
          // 正文 + 背景样式 ID + 原始图片附件 + 发布模式四部分分开存。
          // 彩色背景模式: 正文永远完整照发 (逐字一致); assetComposite
          // 永远为空 —— 即使帖文带有 V8.1.8 的历史拼接图, 也不用它,
          // 只记 legacyCompositeIgnored=true 供界面与日志标记。
          // 模式 ⑦: 资产就是拼接图, 正文默认不重复发 (见
          // effectiveJobCaption); 其他模式: 资产是原始图片/无。
          const legacyIgnored=pubMode!=='local_composite'&&!!post.compositeMedia;
          const assetId=pubMode==='local_composite'?(post.compositeMedia||''):(post.mediaId||'');
          const origMediaIds=Array.isArray(post.mediaIds)&&post.mediaIds.length?post.mediaIds.filter(Boolean):(post.mediaId?[post.mediaId]:[]);
          const assetMediaIds=pubMode==='local_composite'?(post.compositeMedia?[post.compositeMedia]:[]):origMediaIds;
          const mime=s.media.find(m=>m.id===assetId)?.mime||post.mediaMime||'';
          const slot=planned[i];
          const publishCaption=post.publishCaptionWithComposite===true;
          const jobCaption=(pubMode==='local_composite'&&!publishCaption)?'':(post.foreign||'');
          // V8.1.10 彩色背景发布方式: ④⑤ 默认走直接适配自动发布
          // ('color-bg-direct', 到时间由调度器派发, 见 color-post-adapter.cjs);
          // 排帖弹窗选“人工插件辅助”时写 'color-bg-manual', 任务进
          // 'awaiting_manual' (等待人工操作), 调度器永不派发, 只能由
          // 人工在插件里发完后登记真实链接 (saveRecord 标 posted) 或取消。
          // 非彩色背景任务不写 publishMethod, colorBg 为 false。
          const isBg=isBackgroundMode(pubMode);
          // 'review' 执行方式 (浏览器准备、由用户最后确认) 与直接适配
          // 不兼容 (适配器没有“准备草稿”这一步, 一执行就是真发布):
          // 选了 review 的彩色背景任务一律改走人工插件辅助。
          const bgMethod=isBg?((colorBgPublishMethod==='color-bg-manual'||mode==='review')?'color-bg-manual':'color-bg-direct'):'';
          const jobStatus=asDraft?'draft':(bgMethod==='color-bg-manual'?'awaiting_manual':'armed');
          jobs.push({id:uid('job'),page:item.page,post:item.post,target:item.target,account:uniqueAccounts[0],accounts:uniqueAccounts,time:(item.time&&Number.isFinite(Date.parse(item.time))?new Date(item.time).toISOString():slot.time),intervalMinutes:clampDefaultPageIntervalMinutes(interval),autoDelayed:slot.autoDelayed,autoDelayReason:slot.autoDelayReason,mode,status:jobStatus,armedAt:jobStatus==='armed'?now():'',startedAt:'',finishedAt:'',publishedAt:'',delayReason:'',delayUntil:'',phase:'',intervalBaseAt:'',browserCloseResult:'',preflightDurationMs:null,postcheckDurationMs:null,postcheckPassed:null,postcheckError:'',caption:jobCaption,publishCaptionWithComposite:pubMode==='local_composite'?publishCaption:true,assetDrive:pubMode==='local_composite'?'':post.drive,assetMedia:assetId,assetMediaIds,assetThumbMedia:(legacyIgnored&&post.origThumbMedia)||post.thumbMedia||'',assetCover:post.coverMedia||'',assetCoverSource:post.cover||'',assetMime:mime,assetComposite:pubMode==='local_composite'?(post.compositeMedia||''):'' ,assetCompositeSha256:pubMode==='local_composite'?(post.compositeMedia||''):'' ,assetCompositeWidth:pubMode==='local_composite'?(post.compositeMeta?.width||''):'' ,assetCompositeHeight:pubMode==='local_composite'?(post.compositeMeta?.height||''):'' ,assetKind:pubMode==='local_composite'?'composite':(post.mediaId?'original':'text'),assetZh:post.zh,bgId:(isBg||pubMode==='local_composite')?post.bgId:'',promo:post.promo,error:'',created:now(),
            publishMode:pubMode,bgStyleId:isBg?(post.bgId||''):'',originalMediaId:post.mediaId||'',originalMediaIds:origMediaIds,originalDrive:post.drive||'',assetMediaRepeatCount:clampMediaRepeatCount(post.mediaRepeatCount),legacyCompositeIgnored:legacyIgnored,colorBg:isBg,publishMethod:bgMethod,fbAiLabel:post.fbAiLabel===true,whatsappButton:post.whatsappButton===true,pinnedComment:String(post.pinnedComment||'').trim().slice(0,4000),...(post.autoEditPolicy?{autoEditPolicy:clone(post.autoEditPolicy)}:{}),...(allowRepeat?{allowRepeat:true}:{}),...(batch&&batch.id?{batchId:String(batch.id),batchLabel:String(batch.label||'').slice(0,60)}:{})});
        }
        s.jobs.push(...jobs);
        if(batch&&batch.id){
          if(!Array.isArray(s.batches))s.batches=[];
          s.batches.push({id:String(batch.id),label:String(batch.label||'').slice(0,60),rule:String(batch.rule||'').slice(0,40),created:now(),total:jobs.length,pages:new Set(jobs.map(j=>j.page)).size,posts:new Set(jobs.map(j=>j.post)).size,startAt:jobs.reduce((m,j)=>!m||j.time<m?j.time:m,''),doneAt:''});
        }
        return jobs;
      });
    },
    // V8.1.6: 重新排时间只算预览 (不改库), 用户在界面确认后才由
    // applyReplan 写回。preview 用纯函数 replanJobTimes 算, apply
    // 用 applyReplannedTimes 写, 两步分开, 预览绝不改任务。
    previewReplan({page, intervalMinutes, startTime} = {}) {
      const s = store.read();
      const interval = intervalMinutes === undefined || intervalMinutes === null ? resolveDefaultPageInterval(s.settings) : Number(intervalMinutes);
      return replanJobTimes(s.jobs, page, interval, startTime);
    },
    applyReplan(preview) {
      if (!Array.isArray(preview) || !preview.length) throw new Error('没有可应用的重新排时间预览。');
      return mutate('应用重新排时间', s => { const updated = applyReplannedTimes(s.jobs, preview); return {updated}; });
    },
    // V8.1.7 历史任务激活 (两步, 绝不静默批量激活):
    // previewActivation 只算不写, 返回可激活的旧 queued 任务 (计划时间
    // 在内) 与不可激活的任务及原因; activateLegacy 须用户在界面确认后
    // 才调用, 只把符合条件的旧 queued 改成 armed (+armedAt), 待核查 /
    // 已提交过的任务永远不在可激活之列。判定逻辑在纯函数
    // classifyLegacyActivation 里, 见文件末尾。
    previewActivation() {
      const s = store.read();
      return classifyLegacyActivation(s.jobs, s.records);
    },
    activateLegacy({ids} = {}) {
      const wanted = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
      return mutate('确认激活历史排帖', s => {
        const {activatable, notActivatable} = classifyLegacyActivation(s.jobs, s.records);
        const byId = new Map(activatable.map(a => [a.id, a]));
        const activated = [], skipped = [...notActivatable];
        for (const job of s.jobs) {
          if (wanted && !wanted.has(String(job.id))) continue;
          if (!byId.has(String(job.id))) continue;
          // 激活时再核一次绑定 / 小组池 / 已发布记录, 任一项不过就跳过并上报,
          // 不把有问题的任务放进执行队列。
          const reason = activationBlockReason(job, s);
          if (reason) { skipped.push({id: job.id, reason}); continue; }
          job.status = 'armed';
          job.armedAt = now();
          job.error = '';
          job.delayReason = '';
          job.delayUntil = '';
          activated.push(job.id);
        }
        return {activated, skipped, activatedCount: activated.length, skippedCount: skipped.length};
      });
    },
    updateJob(id,patch) {return mutate('更新排帖',s=>{const j=exists(s,'jobs',id);if(['running','posted'].includes(j.status))throw new Error('正在执行或已经发布的任务不能修改。');const guarded=['needs_review','awaiting_review'].includes(j.status)||j.submissionAttemptedAt;if(guarded&&!(patch.status==='canceled'&&Object.keys(patch).length===1))throw new Error('提交结果或草稿待核查，请先确认原帖文并回填链接，或明确取消任务；不能直接改成可执行状态。');if(patch&&patch.cancelAutoRetry===true&&Object.keys(patch).length===1){if(j.submissionAttemptedAt)throw new Error('已进入发布提交阶段，无法停止自动重试。');j.status='failed';j.retryPending=false;j.retryAt='';j.delayUntil='';j.delayReason='';j.autoRetryCanceled=true;j.error=j.lastFailureError||'已手动停止自动换号重试';return j;}for(const key of Object.keys(patch))if(!['time','status','mode','account'].includes(key))throw new Error('不能修改排帖内容快照；请取消后重新安排。');if(patch.time)j.time=dateISO(patch.time);if(patch.mode){if(!['review','automatic'].includes(patch.mode))throw new Error('发布方式无效。');j.mode=patch.mode;}if(patch.account){exists(s,'accounts',patch.account);if(!s.bindings.some(b=>b.page===j.page&&b.account===patch.account))throw new Error('账号未绑定此专页。');j.account=patch.account;const rest=(Array.isArray(j.accounts)?j.accounts:[j.account]).filter(a=>a&&a!==patch.account);j.accounts=[patch.account,...rest];}if(patch.status){if(!['queued','paused','canceled','draft'].includes(patch.status))throw new Error('此状态由实际任务结果决定。');if(j.status==='canceled'&&patch.status!=='canceled')throw new Error('已取消的排帖不能恢复，请重新安排。');if(patch.status==='queued'&&j.restrictedReason)j.armedAt='';j.status=patch.status;if(['paused','canceled','draft'].includes(patch.status)){j.retryPending=false;j.retryAt='';}if(patch.status==='draft'){j.armedAt='';j.delayReason='';j.delayUntil='';}}return j;});},
    // Recheck-link flow (V8.1.4): a submitted-but-unconfirmed job goes
    // needs_review -> rechecking -> posted (link confirmed by the browser
    // recheck, via the normal save path) or back to needs_review on
    // failure. Recheck never republishes and never invents a link: a
    // failed recheck only returns the job to needs_review for manual review.
    beginRecheck(id) {return mutate('重新核查链接',s=>{const j=exists(s,'jobs',id);if(j.status!=='needs_review'||!j.submissionAttemptedAt)throw new Error('仅已提交待核查的任务可以重新核查链接。');const existing=s.records.find(r=>r.contentSnapshot?.jobId===j.id&&r.link)||(j.allowRepeat!==true?s.records.find(r=>!r.contentSnapshot?.jobId&&r.page===j.page&&r.post===j.post&&r.target===j.target&&r.link):null);if(existing){j.status='posted';j.link=existing.link;j.reviewCandidates=[];j.error='';j.publishedAt=j.publishedAt||existing.published||now();j.finishedAt=j.finishedAt||now();return {...j,reconciled:true};}j.status='rechecking';j.error='正在重新核查已提交帖文的链接，不会重发。';return j;});},
    reconcilePostedJobs() {
      return mutate('自动对齐已发布任务状态', s => {
        let reconciled = 0;
        for (const j of s.jobs) {
          if (j.status !== 'needs_review' && j.status !== 'awaiting_review') continue;
          const rec = s.records.find(r => r.contentSnapshot?.jobId === j.id && r.link)
            || (j.allowRepeat !== true ? s.records.find(r => !r.contentSnapshot?.jobId && r.page === j.page && r.post === j.post && r.target === j.target && r.link) : null);
          if (!rec) continue;
          j.status = 'posted';
          j.link = rec.link;
          j.reviewCandidates = [];
          j.error = '';
          j.publishedAt = j.publishedAt || rec.published || now();
          j.finishedAt = j.finishedAt || now();
          reconciled++;
        }
        return {reconciled};
      });
    },
    failRecheck(id,message) {return mutate('重新核查未确认',s=>{const j=exists(s,'jobs',id);if(j.status!=='rechecking')return j;j.status='needs_review';j.error=String(message||'重新核查未找到可确认的帖文链接，已保留待核查状态，不会重发。').slice(0,280);return j;});},
    saveRecord(input) {
      if(!object(input))throw new Error('记录格式无效。');
      return mutate('保存发布链接',s=>{
        const job=input.jobId?exists(s,'jobs',input.jobId):null;
        const position={page:input.page||job?.page,post:input.post||job?.post,target:input.target||job?.target,account:input.account||job?.account||''};
        exists(s,'pages',position.page);const post=exists(s,'posts',position.post);if(position.target!=='@page')exists(s,'groups',position.target);
        if(job&&tuple(job)!==tuple(position))throw new Error('发布记录与排帖位置不一致。');
        let rawLink=String(input.link??'').replace(/[\u200b-\u200d\ufeff]/g,'').trim();
        if(input.manual===true&&/^http:\/\/(?:(?:[a-z0-9-]+\.)*facebook\.com|fb\.watch)(?:\/|$)/i.test(rawLink)){
          rawLink='https://'+rawLink.slice(7);
        }
        const link=facebookURL(rawLink,true),canonical=canonicalPostURL(link);
        const group=new URL(link).pathname.match(/^\/groups\/([^/]+)/)?.[1];
        const targetGroup=position.target!=='@page'?s.groups.find(g=>g.id===position.target):null;
        const targetGroupUrlSlug=(()=>{try{const m=targetGroup?.url?new URL(targetGroup.url).pathname.match(/^\/groups\/([^/]+)/):null;return m?decodeURIComponent(m[1]).toLowerCase():'';}catch{return '';}})();
        const allowedGroupOwners=new Set([String(position.target||'').toLowerCase(),String(targetGroup?.slug||'').toLowerCase(),targetGroupUrlSlug,...(Array.isArray(input.targetAliases)?input.targetAliases.map(x=>String(x||'').toLowerCase()):[])].filter(Boolean));
        const decodedGroup=group?decodeURIComponent(group):'';
        const decodedGroupLower=decodedGroup.toLowerCase();
        const groupMatchesKnown=Boolean(decodedGroup&&allowedGroupOwners.has(decodedGroupLower));
        const groupIsVanitySlug=Boolean(decodedGroup&&!/^\d+$/.test(decodedGroup));
        const ownedByOtherGroup=Boolean(decodedGroup&&s.groups.some(g=>g.id!==position.target&&(String(g.id||'').toLowerCase()===decodedGroupLower||String(g.slug||'').toLowerCase()===decodedGroupLower||(()=>{try{const m=g.url?new URL(g.url).pathname.match(/^\/groups\/([^/]+)/):null;return Boolean(m&&decodeURIComponent(m[1]).toLowerCase()===decodedGroupLower);}catch{return false;}})())));
        const canLearnGroupSlug=Boolean(input.manual===true&&position.target!=='@page'&&targetGroup&&!groupMatchesKnown&&groupIsVanitySlug&&!ownedByOtherGroup);
        if(group&&(position.target==='@page'||(!groupMatchesKnown&&!canLearnGroupSlug)))throw new Error('此链接属于其他小组或发布位置，请核对发布位置。目标：'+position.target+'；实际链接小组：'+group.replace(/[^A-Za-z0-9._-]/g,'?').slice(0,160)+'。');
        if(canLearnGroupSlug&&!targetGroup.slug)targetGroup.slug=decodedGroup;
        // A record saved before accounts were part of the key carries no
        // account. Adopt it (and take the account from the matching job)
        // instead of creating a second record for the same posting.
        const matching=job||s.jobs.find(j=>tuple(j)===tuple(position)&&j.status!=='canceled');
        if(!position.account&&matching)position.account=matching.account||'';
        const isRepeatJob=Boolean(matching?.allowRepeat===true);
        let row=null;
        if(input.id){
          row=s.records.find(r=>r.id===input.id)||null;
          if(!row)throw new Error('发布记录不存在。');
        }else if(job){
          row=s.records.find(r=>r.contentSnapshot?.jobId===job.id)||null;
          if(!row&&!isRepeatJob){
            const legacy=s.records.find(r=>!r.contentSnapshot?.jobId&&(tuple(r)===tuple(position)||recordTuple(r)===recordTuple(position)));
            if(legacy)row=legacy;
          }
        }else{
          row=s.records.find(r=>tuple(r)===tuple(position))||s.records.find(r=>recordTuple(r)===recordTuple(position))||null;
        }
        if(row&&tuple(row)!==tuple(position)&&!(legacyTuple(row)===legacyTuple(position)&&!(row.account||'')))throw new Error('不能把已有历史记录移动到另一个专页或小组。');
        if(s.records.some(r=>canonicalPostURL(r.link)===canonical&&r!==row))throw new Error('该帖文链接已登记。');
        const hasOtherRecordSamePos=s.records.some(r=>r!==row&&(recordTuple(r)===recordTuple(position)||tuple(r)===tuple(position)));
        const markRepeat=Boolean(isRepeatJob||hasOtherRecordSamePos);
        if(!row){const snapshot=matching?jobSnapshot(matching):postSnapshot(post);snapshot.mime=s.media.find(m=>m.id===snapshot.mediaId)?.mime||snapshot.mime;if(markRepeat)snapshot.allowRepeat=true;row={id:uid('record'),...position,...(markRepeat?{allowRepeat:true}:{}),published:input.published?dateISO(input.published):now(),captured:'',likes:null,comments:null,shares:null,history:[],contentSnapshot:snapshot,source:'手动回填'};s.records.push(row);}
        if(!row.account&&position.account)row.account=position.account;
        if(markRepeat){row.allowRepeat=true;if(row.contentSnapshot)row.contentSnapshot.allowRepeat=true;}
        row.link=link;
        if(matching){matching.status='posted';matching.link=link;matching.reviewCandidates=[];matching.error='';matching.finishedAt=now();matching.publishedAt=row.published;}
        return row;
      });
    },
    editMetrics(id,values) {return mutate('人工修正互动数据',s=>{const r=exists(s,'records',id),entry={captured:now(),source:'manual',likes:count(values.likes),comments:count(values.comments),shares:count(values.shares)};r.history.push(clone(entry));r.history=r.history.slice(-1000);Object.assign(r,entry);r.metricApproximate={};r.collectionMessage='人工修正';return r;});},
    manageGroup({kind,action,name='',newName=''}={}) {
      if(!GROUPABLE_KINDS.includes(kind))throw new Error('仅支持帖文库、小组管理与账号管理的分组设置。');
      const cleanName=text(name).slice(0,40);
      const cleanNew=text(newName).slice(0,40);
      const reserved=v=>!v||v==='未分组'||v==='全部';
      return mutate('管理自定义分组',s=>{
        s.settings.customGroups=normalizeCustomGroups(s.settings.customGroups);
        const list=s.settings.customGroups[kind];
        const allExisting=new Set([...list,...(s[kind]||[]).map(r=>text(r.group)).filter(Boolean)]);
        if(action==='add'){
          if(reserved(cleanName))throw new Error('请输入有效的分组名称（不能使用“未分组”或“全部”）。');
          if(!list.includes(cleanName))list.push(cleanName);
          return {groups:[...new Set([...list,...allExisting])],added:cleanName,updatedCount:0};
        }
        if(action==='rename'){
          if(!cleanName)throw new Error('请选择要重命名的分组。');
          if(reserved(cleanNew))throw new Error('请输入有效的新分组名称（不能使用“未分组”或“全部”）。');
          if(cleanName===cleanNew)return {groups:[...new Set([...list,...allExisting])],updatedCount:0};
          const idx=list.indexOf(cleanName);
          if(idx>=0){if(list.includes(cleanNew))list.splice(idx,1);else list[idx]=cleanNew;}
          else if(!list.includes(cleanNew))list.push(cleanNew);
          let updatedCount=0;
          for(const row of s[kind]||[]){
            if(text(row.group)===cleanName){row.group=cleanNew;updatedCount++;}
          }
          return {groups:[...new Set([...list,...(s[kind]||[]).map(r=>text(r.group)).filter(Boolean)])],updatedCount};
        }
        if(action==='delete'){
          if(!cleanName)throw new Error('请选择要删除的分组。');
          s.settings.customGroups[kind]=list.filter(g=>g!==cleanName);
          let updatedCount=0;
          for(const row of s[kind]||[]){
            if(text(row.group)===cleanName){row.group='';updatedCount++;}
          }
          return {groups:[...new Set([...s.settings.customGroups[kind],...(s[kind]||[]).map(r=>text(r.group)).filter(Boolean)])],updatedCount};
        }
        throw new Error('不支持的分组操作：'+String(action||''));
      });
    },
    assignGroup({kind,ids=[],group=''}={}) {
      if(!GROUPABLE_KINDS.includes(kind))throw new Error('仅支持帖文库、小组管理与账号管理的分组归类。');
      const idSet=new Set((Array.isArray(ids)?ids:[ids]).map(x=>String(x||'').trim()).filter(Boolean));
      if(!idSet.size)throw new Error('请先选择需要归类的项目。');
      const target=text(group).slice(0,40);
      if(target==='未分组'||target==='全部')throw new Error('请传空字符串表示未分组，或选择具体分组名。');
      return mutate('调整分组',s=>{
        s.settings.customGroups=normalizeCustomGroups(s.settings.customGroups);
        if(target&&!s.settings.customGroups[kind].includes(target))s.settings.customGroups[kind].push(target);
        let updatedCount=0;
        for(const row of s[kind]||[]){
          if(idSet.has(row.id)){row.group=target;updatedCount++;}
        }
        return {updatedCount,group:target};
      });
    },
    // V8.1.32: 账号受限进入冷却期（等待人工恢复），同时将该账号下所有未提交的待发排帖
    // 自动转移给同专页的其他健康绑定账号，不再使用受限账号发帖。
    enterAccountCooldown(accountId, {reason = '账号受限或需验证身份'} = {}) {
      const aid = text(accountId);
      if (!aid) throw new Error('请指定账号。');
      const cleanReason = text(reason).slice(0, 220) || '账号受限或需验证身份';
      return mutate('账号进入受限冷却期', s => {
        const acct = exists(s, 'accounts', aid);
        acct.status = 'account_restricted';
        acct.verified = false;
        acct.cooldown = true;
        acct.restrictedAt = now();
        acct.restrictedReason = cleanReason;
        acct.message = `受限冷却中（待人工恢复）：${cleanReason}`;
        acct.loginMessage = acct.message;

        const transferredJobIds = [];
        const retriedFailedJobIds = [];
        const pausedJobIds = [];
        const rrCursorByPage = new Map();
        const retryCfg = resolveFailedJobRetrySettings(s.settings || {});
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const TRANSFERABLE = new Set(['armed', 'queued', 'waiting_interval', 'draft']);
        for (const job of s.jobs) {
          if (!job || job.submissionAttemptedAt) continue;
          const jobAccounts = Array.isArray(job.accounts) && job.accounts.length ? job.accounts : [job.account];
          if (job.account !== aid && !jobAccounts.includes(aid)) continue;
          const isRecoverableFailed = job.status === 'failed' && retryCfg.enabled && (Number(job.retryCount) || 0) < retryCfg.maxRetries && isRetryablePublishFailure(job, job.error);
          if (!TRANSFERABLE.has(job.status) && !isRecoverableFailed) continue;
          const orderedHealthy = rankHealthyAccountsForPage(job.page, s, {excludeAccountIds: [aid]});
          if (orderedHealthy.length) {
            const idx = (rrCursorByPage.get(job.page) || 0) % orderedHealthy.length;
            rrCursorByPage.set(job.page, idx + 1);
            const rotated = [...orderedHealthy.slice(idx), ...orderedHealthy.slice(0, idx)].map(x => x.id);
            const chosenAcc = orderedHealthy[idx];
            job.account = rotated[0];
            job.accounts = rotated;
            if (isRecoverableFailed) {
              const retryAt = new Date(nowMs + retryCfg.delayMinutes * 60000).toISOString();
              job.status = 'waiting_interval';
              job.retryPending = true;
              job.retryAt = retryAt;
              job.delayUntil = retryAt;
              job.armedAt = job.armedAt || nowIso;
              job.overdueAckAt = nowIso;
              job.retryCount = (Number(job.retryCount) || 0) + 1;
              job.failedAccounts = [...new Set([...(Array.isArray(job.failedAccounts) ? job.failedAccounts : []), aid])];
              job.lastFailureError = String(job.error || '').slice(0, 220);
              job.delayReason = `失败换号重试倒计时：原账号「${acct.name}」已受限冷却，${retryAt} 后自动换用可正常发帖账号「${chosenAcc.name}」继续发帖`;
              job.error = '';
              retriedFailedJobIds.push(job.id);
            } else {
              if (job.delayReason && job.delayReason.includes(aid)) job.delayReason = '';
              transferredJobIds.push(job.id);
            }
          } else if (TRANSFERABLE.has(job.status)) {
            job.accounts = jobAccounts.filter(x => x !== aid);
            job.status = 'paused';
            job.delayReason = '';
            job.delayUntil = '';
            job.error = `账号“${acct.name}”已受限进入冷却期，且该专页暂无其他可用正常账号；请恢复账号或绑定新账号后继续。`;
            pausedJobIds.push(job.id);
          }
        }
        const summary = `账号“${acct.name}”进入受限冷却期（${cleanReason}），已停止该账号发帖并等待人工恢复`
          + (transferredJobIds.length ? `；已将 ${transferredJobIds.length} 条待发排帖自动转移给同专页其他正常账号` : '')
          + (retriedFailedJobIds.length ? `；已将 ${retriedFailedJobIds.length} 条未提交失败排帖加入 ${retryCfg.delayMinutes} 分钟换号重试倒计时` : '')
          + (pausedJobIds.length ? `；另有 ${pausedJobIds.length} 条因同专页无其他正常账号已暂停` : '') + '。';
        s.logs.unshift({id: uid('log'), time: now(), level: 'warn', category: 'account-cooldown', text: summary});
        s.logs = s.logs.slice(0, 500);
        return {accountId: aid, accountName: acct.name, transferred: transferredJobIds.length, transferredJobIds, retriedFailed: retriedFailedJobIds.length, retriedFailedJobIds, paused: pausedJobIds.length, pausedJobIds, summary};
      });
    },
    restoreAccount(accountId) {
      const aid = text(accountId);
      if (!aid) throw new Error('请指定要恢复的账号。');
      return mutate('人工解除账号受限冷却', s => {
        const acct = exists(s, 'accounts', aid);
        acct.status = 'verified';
        acct.verified = true;
        acct.cooldown = false;
        acct.restrictedAt = '';
        acct.restrictedReason = '';
        acct.message = '已人工解除冷却，恢复正常发帖与养号';
        acct.loginMessage = '';
        s.logs.unshift({id: uid('log'), time: now(), level: 'info', category: 'account-cooldown', text: `已人工解除账号“${acct.name}”的受限冷却状态，恢复参与专页发帖与养号。`});
        s.logs = s.logs.slice(0, 500);
        return acct;
      });
    },
    // V8.1.55: 记录账号从本机 Google Chrome Profile 导入的元数据，并锁定该账号使用 chrome.exe 启动。
    setAccountChromeProfile(accountId, meta = {}) {
      const aid = text(accountId);
      if (!aid) throw new Error('请指定账号。');
      return mutate('绑定 Chrome 配置文件', s => {
        const acct = exists(s, 'accounts', aid);
        acct.browserEngine = 'chrome';
        acct.chromeProfile = {
          dirName: text(meta.dirName).slice(0, 40),
          displayName: text(meta.displayName).slice(0, 120),
          importedAt: text(meta.importedAt || now()).slice(0, 60),
        };
        acct.message = `已导入本机 Chrome 配置（${acct.chromeProfile.dirName}${acct.chromeProfile.displayName && acct.chromeProfile.displayName !== acct.chromeProfile.dirName ? ' · ' + acct.chromeProfile.displayName : ''}），点击“打开浏览器”或“启动登录 / 验证”即可直接使用。`;
        return acct;
      });
    },
    // V8.1.23/V8.1.52: 帖文库开关（支持按所选 ids 或 all:true 全库一键开启/关闭 AI 标签与 WhatsApp 按钮）。
    setPostFlags({ids=[],all=false,patch={}}={}) {
      const applyAll=all===true;
      const idSet=new Set((Array.isArray(ids)?ids:[ids]).map(x=>String(x||'').trim()).filter(Boolean));
      if(!applyAll&&!idSet.size)throw new Error('请先选择帖文。');
      const clean={};
      for(const key of ['fbAiLabel','whatsappButton'])if(patch&&patch[key]!==undefined)clean[key]=patch[key]===true;
      if(patch&&patch.mediaRepeatCount!==undefined)clean.mediaRepeatCount=clampMediaRepeatCount(patch.mediaRepeatCount);
      if(patch&&patch.autoEditPolicy!==undefined)clean.autoEditPolicy=normalizePostAutoEditPolicy(patch.autoEditPolicy);
      if(!Object.keys(clean).length)throw new Error('没有需要修改的开关。');
      return mutate(applyAll?'全库一键修改帖文发布开关':'修改帖文发布开关',s=>{
        let updatedCount=0;
        for(const row of s.posts)if(applyAll||idSet.has(row.id)){
          Object.assign(row,clean);
          if(clean.autoEditPolicy===null)delete row.autoEditPolicy;
          updatedCount++;
        }
        return {updatedCount,all:applyAll,...clean};
      });
    },
    // V8.1.73: 帖文库直接设置/批量设置“置顶留言”（填内容即自动启用，清空即关闭）。
    setPostPinnedComment({ids=[],pinnedComment=''}={}) {
      const idSet=new Set((Array.isArray(ids)?ids:[ids]).map(x=>String(x||'').trim()).filter(Boolean));
      if(!idSet.size)throw new Error('请先选择帖文。');
      const clean=String(pinnedComment??'').replace(/\r\n/g,'\n').trim().slice(0,4000);
      return mutate(clean?'更新帖文置顶留言':'清空帖文置顶留言',s=>{
        let updatedCount=0;
        for(const row of s.posts)if(idSet.has(row.id)){row.pinnedComment=clean;updatedCount++;}
        return {updatedCount,pinnedComment:clean};
      });
    },
    // ---- V8.1.30: 个人号养号中心（独立数据域 state.nurture，与专页发帖互不干扰） ----
    saveNurtureSettings(patch={}) {
      if(!object(patch))throw new Error('养号配置格式无效。');
      return mutate('保存养号策略设置',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        s.nurture.settings=normalizeNurtureSettings({...s.nurture.settings,...patch});
        return s.nurture.settings;
      });
    },
    setNurtureAutoAccounts(accountIds=[]) {
      return mutate('设置自动养号账号列表',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const valid=new Set(s.accounts.map(a=>a.id));
        s.nurture.autoAccountIds=[...new Set((Array.isArray(accountIds)?accountIds:[]).map(text).filter(id=>valid.has(id)))];
        return s.nurture.autoAccountIds;
      });
    },
    setNurtureAccountPool(accountId,groupIds=[]) {
      const aid=text(accountId);
      if(!aid)throw new Error('请先选择账号。');
      return mutate('配置账号养号小组池',s=>{
        exists(s,'accounts',aid);
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const validGroups=new Set(s.groups.map(g=>g.id));
        const clean=[...new Set((Array.isArray(groupIds)?groupIds:[]).map(text).filter(gid=>validGroups.has(gid)))];
        if(clean.length)s.nurture.accountPools[aid]=clean;
        else delete s.nurture.accountPools[aid];
        return {accountId:aid,groupIds:clean};
      });
    },
    batchSetNurtureAccountPools({accountIds=[],groupIds=[],mode='replace'}={}) {
      const cleanAccts=[...new Set((Array.isArray(accountIds)?accountIds:[]).map(text).filter(Boolean))];
      if(!cleanAccts.length)throw new Error('请先勾选需要配置小组池的账号。');
      return mutate('批量配置养号小组池',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const validGroups=new Set(s.groups.map(g=>g.id));
        const cleanGroups=[...new Set((Array.isArray(groupIds)?groupIds:[]).map(text).filter(gid=>validGroups.has(gid)))];
        let updated=0;
        for(const aid of cleanAccts){
          if(!s.accounts.some(a=>a.id===aid))continue;
          const prev=Array.isArray(s.nurture.accountPools[aid])?s.nurture.accountPools[aid]:[];
          let next;
          if(mode==='add')next=[...new Set([...prev,...cleanGroups])];
          else if(mode==='remove')next=prev.filter(gid=>!cleanGroups.includes(gid));
          else next=[...cleanGroups];
          if(next.length)s.nurture.accountPools[aid]=next;
          else delete s.nurture.accountPools[aid];
          updated++;
        }
        return {updated,accountPools:s.nurture.accountPools};
      });
    },
    saveNurturePost(entity={}) {
      if(!object(entity))throw new Error('养号帖文格式无效。');
      return mutate('保存养号专属帖文',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const existingIdx=entity.id?s.nurture.posts.findIndex(p=>p.id===text(entity.id)):-1;
        const existing=existingIdx>=0?s.nurture.posts[existingIdx]:null;
        const row=normalizeNurturePost(entity,existing);
        if(row.drive)driveId(row.drive);
        if(!row.foreign.trim()&&!row.drive&&!row.mediaId)throw new Error('请填写养号帖文正文或 Google Drive 图片/视频链接。');
        if(existing&&(row.drive||'')!==(existing.drive||'')){
          row.mediaId='';row.mediaIds=[];row.mediaMime='';row.mediaMimes=[];row.thumbMedia='';row.mediaSyncStatus='';row.mediaSyncError='';row.mediaSyncedAt='';
        }
        if(row.group&&!s.nurture.customGroups.includes(row.group))s.nurture.customGroups.push(row.group);
        if(existingIdx>=0)s.nurture.posts[existingIdx]=row;
        else s.nurture.posts.unshift(row);
        return row;
      });
    },
    importNurturePosts(rows=[]) {
      if(!Array.isArray(rows)||!rows.length)throw new Error('没有可导入的养号帖文。');
      return mutate('批量导入养号帖文：'+rows.length+' 条',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const existingKey=new Set(s.nurture.posts.map(p=>`${(p.foreign||'').trim()}\0${p.drive||''}`));
        const imported=[];
        let skipped=0;
        for(const raw of rows){
          if(!object(raw))continue;
          const row=normalizeNurturePost(raw);
          if(row.drive)try{driveId(row.drive);}catch{skipped++;continue;}
          if(!row.foreign.trim()&&!row.drive){skipped++;continue;}
          const key=`${row.foreign.trim()}\0${row.drive}`;
          if(existingKey.has(key)){skipped++;continue;}
          existingKey.add(key);
          if(row.group&&!s.nurture.customGroups.includes(row.group))s.nurture.customGroups.push(row.group);
          s.nurture.posts.unshift(row);
          imported.push(row);
        }
        return {imported:imported.length,skipped,posts:imported};
      });
    },
    deleteNurturePosts(ids=[]) {
      const idSet=new Set((Array.isArray(ids)?ids:[ids]).map(text).filter(Boolean));
      if(!idSet.size)throw new Error('请先选择要删除的养号帖文。');
      return mutate('删除养号帖文',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const before=s.nurture.posts.length;
        s.nurture.posts=s.nurture.posts.filter(p=>!idSet.has(p.id));
        return {deleted:before-s.nurture.posts.length};
      });
    },
    assignNurturePostGroup({ids=[],group=''}={}) {
      const idSet=new Set((Array.isArray(ids)?ids:[ids]).map(text).filter(Boolean));
      if(!idSet.size)throw new Error('请先选择要分组的养号帖文。');
      const target=text(group).slice(0,40);
      if(target==='全部'||target==='未分组')throw new Error('请传空字符串表示未分组，或选择具体分组名。');
      return mutate('养号帖文分组',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        if(target&&!s.nurture.customGroups.includes(target))s.nurture.customGroups.push(target);
        let updatedCount=0;
        for(const p of s.nurture.posts)if(idSet.has(p.id)){p.group=target;updatedCount++;}
        return {updatedCount,group:target};
      });
    },
    // V8.1.31: 养号专属帖文分组管理（独立于专页帖文库分组）
    manageNurturePostGroup({action,name='',newName=''}={}) {
      const cleanName=text(name).slice(0,40);
      const cleanNew=text(newName).slice(0,40);
      const reserved=v=>!v||v==='未分组'||v==='全部';
      return mutate('管理养号帖文分组',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const list=s.nurture.customGroups;
        const allExisting=s.nurture.posts.map(p=>text(p.group)).filter(Boolean);
        if(action==='add'){
          if(reserved(cleanName))throw new Error('请输入有效的分组名称（不能使用“未分组”或“全部”）。');
          if(!list.includes(cleanName))list.push(cleanName);
          return {groups:[...new Set([...list,...allExisting])],added:cleanName,updatedCount:0};
        }
        if(action==='rename'){
          if(!cleanName)throw new Error('请选择要重命名的分组。');
          if(reserved(cleanNew))throw new Error('请输入有效的新分组名称（不能使用“未分组”或“全部”）。');
          if(cleanName===cleanNew)return {groups:[...new Set([...list,...allExisting])],updatedCount:0};
          const idx=list.indexOf(cleanName);
          if(idx>=0){if(list.includes(cleanNew))list.splice(idx,1);else list[idx]=cleanNew;}
          else if(!list.includes(cleanNew))list.push(cleanNew);
          let updatedCount=0;
          for(const p of s.nurture.posts)if(text(p.group)===cleanName){p.group=cleanNew;updatedCount++;}
          return {groups:[...new Set([...list,...s.nurture.posts.map(p=>text(p.group)).filter(Boolean)])],updatedCount};
        }
        if(action==='delete'){
          if(!cleanName)throw new Error('请选择要删除的分组。');
          s.nurture.customGroups=list.filter(g=>g!==cleanName);
          let updatedCount=0;
          for(const p of s.nurture.posts)if(text(p.group)===cleanName){p.group='';updatedCount++;}
          return {groups:[...new Set([...s.nurture.customGroups,...s.nurture.posts.map(p=>text(p.group)).filter(Boolean)])],updatedCount};
        }
        throw new Error('不支持的养号帖文分组操作：'+String(action||''));
      });
    },
    // V8.1.31: 个人号养号中心完全独立的账号分组管理（绝不修改账号管理的 accounts[].group）
    manageNurtureAccountGroup({action,name='',newName=''}={}) {
      const cleanName=text(name).slice(0,40);
      const cleanNew=text(newName).slice(0,40);
      const reserved=v=>!v||v==='未分组'||v==='全部';
      return mutate('管理养号账号分组',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const list=s.nurture.customAccountGroups;
        const map=s.nurture.accountGroups;
        const allExisting=Object.values(map).map(text).filter(Boolean);
        if(action==='add'){
          if(reserved(cleanName))throw new Error('请输入有效的养号账号分组名称（不能使用“未分组”或“全部”）。');
          if(!list.includes(cleanName))list.push(cleanName);
          return {groups:[...new Set([...list,...allExisting])],added:cleanName,updatedCount:0};
        }
        if(action==='rename'){
          if(!cleanName)throw new Error('请选择要重命名的养号账号分组。');
          if(reserved(cleanNew))throw new Error('请输入有效的新分组名称（不能使用“未分组”或“全部”）。');
          if(cleanName===cleanNew)return {groups:[...new Set([...list,...allExisting])],updatedCount:0};
          const idx=list.indexOf(cleanName);
          if(idx>=0){if(list.includes(cleanNew))list.splice(idx,1);else list[idx]=cleanNew;}
          else if(!list.includes(cleanNew))list.push(cleanNew);
          let updatedCount=0;
          for(const [aid,g] of Object.entries(map)){
            if(text(g)===cleanName){map[aid]=cleanNew;updatedCount++;}
          }
          return {groups:[...new Set([...list,...Object.values(map).map(text).filter(Boolean)])],updatedCount};
        }
        if(action==='delete'){
          if(!cleanName)throw new Error('请选择要删除的养号账号分组。');
          s.nurture.customAccountGroups=list.filter(g=>g!==cleanName);
          let updatedCount=0;
          for(const [aid,g] of Object.entries(map)){
            if(text(g)===cleanName){delete map[aid];updatedCount++;}
          }
          return {groups:[...new Set([...s.nurture.customAccountGroups,...Object.values(map).map(text).filter(Boolean)])],updatedCount};
        }
        throw new Error('不支持的养号账号分组操作：'+String(action||''));
      });
    },
    assignNurtureAccountGroup({accountIds=[],ids=[],group=''}={}) {
      const rawIds=Array.isArray(accountIds)&&accountIds.length?accountIds:(Array.isArray(ids)?ids:[ids]);
      const idSet=new Set(rawIds.map(text).filter(Boolean));
      if(!idSet.size)throw new Error('请先勾选需要归类的养号账号。');
      const target=text(group).slice(0,40);
      if(target==='全部'||target==='未分组')throw new Error('请传空字符串表示未分组，或选择具体分组名。');
      return mutate('设置养号账号分组',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        if(target&&!s.nurture.customAccountGroups.includes(target))s.nurture.customAccountGroups.push(target);
        const validAccounts=new Set(s.accounts.map(a=>a.id));
        let updatedCount=0;
        for(const aid of idSet){
          if(!validAccounts.has(aid))continue;
          if(target)s.nurture.accountGroups[aid]=target;
          else delete s.nurture.accountGroups[aid];
          updatedCount++;
        }
        return {updatedCount,group:target,accountGroups:s.nurture.accountGroups};
      });
    },
    createNurtureJobs(entries=[],options={}) {
      if(!Array.isArray(entries)||!entries.length)throw new Error('请提供至少一条养号排帖记录。');
      return mutate('创建养号排帖：'+entries.length+' 条',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const tz=s.settings?.timezone||'Europe/Athens';
        const maxPerAccount=s.nurture.settings.maxPostsPerAccount||3;
        const maxPerPost=s.nurture.settings.maxUsesPerPost||5;
        const ignoreDailyLimit=options?.ignoreDailyLimit===true;
        const ignorePostCap=options?.ignorePostCap===true;
        const created=[];
        for(const item of entries){
          const aid=text(item.account);
          const acct=exists(s,'accounts',aid);
          const target=text(item.target)||'@profile';
          if(target!=='@profile')exists(s,'groups',target);
          const post=item.post?s.nurture.posts.find(p=>p.id===text(item.post)):null;
          const job=normalizeNurtureJob({
            ...item,
            account:aid,
            target,
            post:post?.id||text(item.post),
            caption:item.caption!==undefined?String(item.caption):(post?.foreign||''),
            zh:item.zh!==undefined?String(item.zh):(post?.zh||''),
            promo:item.promo!==undefined?String(item.promo):(post?.promo||''),
            bgId:item.bgId!==undefined?String(item.bgId):(post?.bgId||''),
            publishMode:item.publishMode!==undefined?String(item.publishMode):(post?.publishMode||'text'),
            fbAiLabel:item.fbAiLabel!==undefined?item.fbAiLabel===true:(post?.fbAiLabel===true),
            drive:item.drive!==undefined?text(item.drive):(post?.drive||''),
            assetMedia:item.assetMedia!==undefined?text(item.assetMedia):(post?.mediaId||''),
            assetMediaIds:Array.isArray(item.assetMediaIds)&&item.assetMediaIds.length?item.assetMediaIds:(Array.isArray(post?.mediaIds)?[...post.mediaIds]:[]),
            assetThumbMedia:item.assetThumbMedia!==undefined?text(item.assetThumbMedia):(post?.thumbMedia||''),
            assetMime:item.assetMime!==undefined?text(item.assetMime):(post?.mediaMime||''),
            status:item.status||'armed',
          });
          if(!job.caption.trim()&&!job.drive&&!job.assetMedia)throw new Error('养号排帖的正文与素材不能同时为空。');
          const dayStr=zonedClockParts(Date.parse(job.time)||Date.now(),tz).dateStr;
          if(!ignoreDailyLimit){
            const usedForAcct=countAccountJobsOnDate(s.nurture.jobs,aid,dayStr,tz);
            if(usedForAcct>=maxPerAccount)throw new Error(`账号“${acct.name}”在 ${dayStr} 已达到单账号每日发帖上限（${maxPerAccount} 条），无法继续排帖。`);
          }
          if(!ignorePostCap&&job.post){
            const usedForPost=countPostTotalUses(post||job.post,s.nurture.jobs);
            if(usedForPost>=maxPerPost)throw new Error(`该养号帖文已达到单条帖文最大发布次数上限（${maxPerPost} 次），请更换其他帖文或调高上限。`);
          }
          s.nurture.jobs.unshift(job);
          created.push(job);
        }
        return created;
      });
    },
    bulkScheduleNurtureJobs(options={}) {
      return mutate('批量创建养号随机排帖',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const postsById=new Map(s.nurture.posts.map(p=>[p.id,p]));
        const planned=planNurtureBulkSchedule({
          ...options,
          accountPools:s.nurture.accountPools,
          scheduleWindows:options.scheduleWindows!==undefined?options.scheduleWindows:(options.postWindows!==undefined?options.postWindows:s.nurture.settings.scheduleWindows),
          maxPostsPerAccount:options.maxPostsPerAccount!=null?options.maxPostsPerAccount:s.nurture.settings.maxPostsPerAccount,
          maxUsesPerPost:options.maxUsesPerPost!=null?options.maxUsesPerPost:s.nurture.settings.maxUsesPerPost,
          timezone:s.settings?.timezone||'Europe/Athens',
          existingJobs:s.nurture.jobs,
          postsById,
        });
        const created=[];
        for(const entry of planned){
          const job=normalizeNurtureJob({...entry,status:'armed'});
          s.nurture.jobs.unshift(job);
          created.push(job);
        }
        return {created:created.length,jobs:created};
      });
    },
    updateNurtureJob(id,patch={}) {
      const jid=text(id);
      return mutate('更新养号排帖',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const job=s.nurture.jobs.find(j=>j.id===jid);
        if(!job)throw new Error('养号排帖不存在。');
        if(patch.status!==undefined){
          if(!NURTURE_JOB_STATUSES.has(patch.status))throw new Error('养号排帖状态无效。');
          job.status=patch.status;
        }
        if(patch.time!==undefined)job.time=dateISO(patch.time);
        if(patch.error!==undefined)job.error=text(patch.error).slice(0,400);
        if(patch.link!==undefined)job.link=text(patch.link);
        if(patch.publishedAt!==undefined)job.publishedAt=text(patch.publishedAt);
        if(patch.submissionAttemptedAt!==undefined)job.submissionAttemptedAt=text(patch.submissionAttemptedAt);
        return job;
      });
    },
    cleanupNurtureJobs({statuses=['posted','canceled','failed'],ids=[]}={}) {
      const statusSet=new Set(Array.isArray(statuses)?statuses:[]);
      const idSet=new Set((Array.isArray(ids)?ids:[]).map(text).filter(Boolean));
      return mutate('清理养号排帖队列',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const before=s.nurture.jobs.length;
        s.nurture.jobs=s.nurture.jobs.filter(j=>{
          if(j.status==='running')return true;
          if(idSet.size)return !idSet.has(j.id);
          return !statusSet.has(j.status);
        });
        return {deleted:before-s.nurture.jobs.length};
      });
    },
    recordNurtureAccountStat(accountId,delta={}) {
      const aid=text(accountId);
      if(!aid)return null;
      return mutate('更新养号统计',s=>{
        s.nurture=normalizeNurtureState(s.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
        const cur=s.nurture.accountStats[aid]||{sessions:0,totalMinutes:0,postsPublished:0,groupsVisited:0,likesGiven:0,lastNurturedAt:'',lastPostedAt:'',lastStatus:''};
        cur.sessions+=Math.max(0,Math.trunc(Number(delta.sessions)||0));
        cur.totalMinutes+=Math.max(0,Math.trunc(Number(delta.totalMinutes)||0));
        cur.postsPublished+=Math.max(0,Math.trunc(Number(delta.postsPublished)||0));
        cur.groupsVisited+=Math.max(0,Math.trunc(Number(delta.groupsVisited)||0));
        cur.likesGiven+=Math.max(0,Math.trunc(Number(delta.likesGiven)||0));
        if(delta.lastNurturedAt)cur.lastNurturedAt=text(delta.lastNurturedAt);
        if(delta.lastPostedAt)cur.lastPostedAt=text(delta.lastPostedAt);
        if(delta.lastStatus!==undefined)cur.lastStatus=text(delta.lastStatus).slice(0,120);
        s.nurture.accountStats[aid]=cur;
        return cur;
      });
    }
  };
}

const STATUS_MAP={'待启动':'queued','待执行':'paused','已暂停':'paused','发布中':'needs_review','待确认':'paused','待核查':'needs_review','已发布':'posted','已取消':'canceled','失败':'failed','草稿':'draft','排队等待':'queued','等待间隔':'waiting_interval','等待定时':'armed','已启动':'armed','等待人工操作':'awaiting_manual'};
function normalizeLegacyState(input) {
  if(!object(input))throw new Error('备份工作区必须是对象。');
  const s=defaultState();
  for(const kind of LISTS)if(Array.isArray(input[kind]))s[kind]=clone(input[kind]);
  if(object(input.settings))for(const[key,value]of Object.entries(input.settings))if(SETTINGS.has(key))s.settings[key]=value;
  // V8.1.6: 旧备份只有 publishIntervalMinutes 时, 新键沿用它的值,
  // 而不是静默回到 15 分钟。
  if(object(input.settings)&&input.settings.defaultPageIntervalMinutes===undefined&&input.settings.publishIntervalMinutes!==undefined)s.settings.defaultPageIntervalMinutes=clampDefaultPageIntervalMinutes(input.settings.publishIntervalMinutes);
  // V8.1.4: a legacy backup carries uiScale but no zoomFactor. The fresh
  // default zoomFactor (1) must not shadow it, or the user's old scale
  // would be lost on import — drop the default first so validateState's
  // migration converts uiScale instead.
  if(object(input.settings)&&input.settings.uiScale!==undefined&&input.settings.zoomFactor===undefined)delete s.settings.zoomFactor;
  // 安全加固：导入/恢复外部备份时绝不沿用备份里附带的本机浏览器路径、更新仓库源与开机自启设置，
  // 防止外部备份劫持自动更新源、执行任意本机程序或静默写入开机自启。
  s.settings.browserPath='';
  s.settings.updateRepo='';
  s.settings.openAtLogin=false;
  s.sources=object(input.sources)?clone(input.sources):{};
  for(const row of [...s.pages,...s.groups,...s.accounts,...s.posts,...s.jobs,...s.records,...s.backgrounds])row.id=String(row.id);
  // Relation rows carry no id of their own, so the loop above does not
  // touch them — but a legacy backup may store their references as JSON
  // numbers (page 111 instead of '111'). Coerce them to strings here so
  // the strict reference checks in validateState, and every derivation in
  // the app, see the same value instead of silently missing the row.
  for(const row of s.bindings){row.page=String(row.page??'');row.account=String(row.account??'');}
  for(const row of s.pools){row.page=String(row.page??'');row.group=String(row.group??'');}
  for(const row of [...s.jobs,...s.records]){row.page=String(row.page??'');row.post=String(row.post??'');row.target=String(row.target??'');if(row.account!=null)row.account=String(row.account);}
  for(const j of s.jobs)if(Array.isArray(j.accounts))j.accounts=j.accounts.map(a=>String(a??''));
  for(const row of [...s.pages,...s.groups])if(row.url?.startsWith('http:'))row.url=row.url.replace(/^http:/,'https:');
  for(const a of s.accounts){for(const key of Object.keys(a))if(/password|passwd|totp|secret|cookie|token|profile/i.test(key))delete a[key];a.email??='';a.fbid??='';a.status='not_verified';}
  for(const p of s.posts){for(const field of ['foreign','zh','guideNo','promo','bgId','drive'])p[field]=String(p[field]??'');p.aiLabel??=true;delete p.local;delete p.cached;
  // V8.1.10: 背景样式 ID 已在上面转字符串; 补发布模式 (手动保持,
  // 否则自动推导); 有 bgId 又有合成图的旧帖文打历史停用标记。
  if(typeof p.publishMode!=='string'||!PUBLISH_MODES.includes(p.publishMode)){p.publishMode=resolvePublishMode(p);p.publishModeSource='auto';}
  // V8.1.23: 帖文不再使用“彩色背景图文”，背景图 ID＋文字＋图片统一为 5 合成图。
  if(p.publishMode==='bg_text_image')p.publishMode='local_composite';
  p.fbAiLabel=p.fbAiLabel===true;p.whatsappButton=p.whatsappButton===true;
  if(p.publishModeSource!=='manual')p.publishModeSource='auto';
  if(isLegacyCompositePost(p)){p.compositeLegacy=true;p.compositeLegacyNote=legacyCompositeNote(p);}
  else if(!p.compositeMedia){delete p.compositeLegacy;delete p.compositeLegacyNote;}
  // V8.1.5: state normalisation backfills a missing importedAt from a
  // reliable creation time already on the row (createdAt / created /
  // imported); with none, the field stays missing — never fabricated.
  if(!validTime(p.importedAt)){const backfilled=backfillImportedAt(p,p);if(backfilled)p.importedAt=backfilled;else delete p.importedAt;}
  try{validatePost(p);delete p.legacyInvalid;}catch{p.legacyInvalid=true;}}
  // V8.1.10: 旧背景行归一化 (样式 ID 已转字符串; 预览链接默认沿用
  // url; 建议墨色/有效性/验证时间补默认值, 不编造验证结果)。
  for(const b of s.backgrounds){try{Object.assign(b,normalizeBackgroundRow(b));}catch{/* 坏行留给 validateState 按原规则报错, 不静默丢弃 */}}
  // V8.1.7: 删掉“一律改 paused”的做法。迁移只做状态映射, 不静默激活、
  // 不静默停用:
  //   armed            -> armed (重启后恢复, 不再改 paused; 调度器启动时
  //                     也不再改, 见 scheduler.cjs)。
  //   queued           -> queued (旧版“待启动”, 从未被启用过, 无 armedAt;
  //                     保持 queued 待用户经 preview/activate-legacy 一次
  //                     性确认激活; tick 只派发带 armedAt 的 queued, 所以
  //                     留在这里不会被静默派发)。
  //   running / rechecking -> needs_review (保留: 须核查真实页面)。
  //   paused / failed / draft / waiting_interval / needs_review /
  //   awaiting_review / posted / canceled 保持原样。
  //   未知状态 -> paused (旧备份才有; 保证数据库仍可加载)。
  //   待核查 / 已提交过的任务绝不经迁移变成可执行状态。
  for(const j of s.jobs){j.status=STATUS_MAP[j.status]||j.status||'paused';if(j.status==='running'||j.status==='rechecking')j.status='needs_review';else if(!JOB_STATUSES.has(j.status))j.status='paused';j.mode=['automatic','auto','api'].includes(j.mode)?'automatic':'review';j.time=dateISO(j.time||j.due||now());j.caption=typeof j.caption==='string'?j.caption:'';j.account=j.account||'';j.delayReason=typeof j.delayReason==='string'?j.delayReason:'';j.delayUntil=typeof j.delayUntil==='string'?j.delayUntil:'';
  // V8.1.10: 旧任务补发布模式快照与历史拼接标记 (不改状态、不改素材)。
  if(typeof j.publishMode!=='string'||!PUBLISH_MODES.includes(j.publishMode))j.publishMode=resolveJobPublishMode(j);
  if(typeof j.bgStyleId!=='string')j.bgStyleId=typeof j.bgId==='string'?j.bgId:'';
  if(typeof j.originalMediaId!=='string')j.originalMediaId=(j.publishMode==='local_composite'||(j.assetComposite&&j.bgId))?'':(typeof j.assetMedia==='string'?j.assetMedia:'');
  if(typeof j.legacyCompositeIgnored!=='boolean')j.legacyCompositeIgnored=false;
  markLegacyJob(j);
  // V8.1.8: 旧任务补新字段默认值 (不编造时间: intervalBaseAt 留空,
  // 间隔判定回落到 finishedAt/published, 见 scheduler.cjs)。
  j.phase=typeof j.phase==='string'?j.phase:'';j.intervalBaseAt=typeof j.intervalBaseAt==='string'?j.intervalBaseAt:'';j.browserCloseResult=typeof j.browserCloseResult==='string'?j.browserCloseResult:'';j.preflightDurationMs=Number.isFinite(Number(j.preflightDurationMs))?Number(j.preflightDurationMs):null;j.postcheckDurationMs=Number.isFinite(Number(j.postcheckDurationMs))?Number(j.postcheckDurationMs):null;j.postcheckPassed=typeof j.postcheckPassed==='boolean'?j.postcheckPassed:null;j.postcheckError=typeof j.postcheckError==='string'?j.postcheckError:'';}
  for(const r of s.records){r.link=String(r.link||'').replace(/^http:/,'https:');r.history=Array.isArray(r.history)?r.history:[];for(const field of ['likes','comments','shares'])r[field]=count(r[field]);if(!object(r.contentSnapshot)){const candidates=s.jobs.filter(j=>legacyTuple(j)===legacyTuple(r)&&j.status!=='canceled');r.contentSnapshot=candidates.length===1?{...jobSnapshot(candidates[0]),source:'legacy_job_snapshot'}:{caption:'',zh:'',mediaId:'',thumbMedia:'',mime:'',drive:'',bgId:'',promo:'',source:'legacy_unknown',known:false};}else{r.contentSnapshot.known=r.contentSnapshot.known??r.contentSnapshot.historicalKnown??true;}}
  for(const row of s.logs){row.id||=uid('log');row.time||=now();row.text=String(row.text||'').slice(0,500);}
  for(const row of s.analyses){row.id||=uid('analysis');}
  s.media=s.media.map(row=>({...row,file:row.file||'',size:Number(row.size)||0})).filter(row=>HASH.test(row.id)&&/^[-A-Za-z0-9_.]+$/.test(row.file));
  s.nurture=normalizeNurtureState(input.nurture,{accountIds:s.accounts.map(a=>a.id),groupIds:s.groups.map(g=>g.id)});
  s.revision=0;s.version=8;
  return validateState(s);
}

// V8.1.7: 逾期设置解析 (纯函数)。overdueMaxMinutes 默认 60, 0 表示
// 不补发; overduePolicy 默认 'confirm'。非法值回落到默认值, 绝不抛错
// 导致调度器停摆。
const OVERDUE_POLICIES = new Set(['confirm', 'reschedule', 'skip']);
function clampOverdueMaxMinutes(value, fallback = 60) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1440) return fallback;
  return n;
}
function resolveOverdueSettings(settings = {}) {
  return {
    schedulerEnabled: settings.schedulerEnabled !== false,
    overdueMaxMinutes: clampOverdueMaxMinutes(settings.overdueMaxMinutes, 60),
    overduePolicy: OVERDUE_POLICIES.has(settings.overduePolicy) ? settings.overduePolicy : 'confirm',
  };
}
// V8.1.7: 历史激活分类 (纯函数, 可单测)。只看任务行与发布记录, 不写库。
//   activatable:    status==='queued'、从未提交过 (无 submissionAttemptedAt)、
//                   计划时间有效、该位置尚无发布记录。
//   notActivatable: 上述任一条件不满足的 queued, 以及 needs_review /
//                   awaiting_review / rechecking (待核查, 须先确认真实
//                   链接)。其余状态 (armed/draft/paused/failed/posted/
//                   canceled/running/waiting_interval) 不属于“历史遗留待
//                   激活”, 不计入任一列表, 由 start()/tick 按正常状态机处理。
function classifyLegacyActivation(jobs = [], records = []) {
  const posted = new Set((records || []).map(r => { try { return dedupKey(r); } catch { return ''; } }));
  const activatable = [], notActivatable = [];
  for (const job of jobs || []) {
    if (!job || typeof job !== 'object') continue;
    if (job.status === 'queued') {
      if (job.submissionAttemptedAt) notActivatable.push({id: job.id, time: job.time || '', reason: '已进入发布提交阶段, 请先核查真实链接, 不能直接激活重发。'});
      else if (!Number.isFinite(Date.parse(job.time || ''))) notActivatable.push({id: job.id, time: job.time || '', reason: '排帖时间无效, 请先修正时间再激活。'});
      else if (posted.has(dedupKey(job))) notActivatable.push({id: job.id, time: job.time || '', reason: '该位置已有发布记录, 不会重复发布。'});
      else activatable.push({id: job.id, page: job.page, post: job.post, target: job.target, time: new Date(Date.parse(job.time)).toISOString()});
    } else if (['needs_review', 'awaiting_review', 'rechecking'].includes(job.status)) {
      notActivatable.push({id: job.id, time: job.time || '', reason: '待核查: 请先到 Facebook 核对实际发布结果并回填链接, 不能直接激活。'});
    }
  }
  return {activatable, notActivatable, activatableCount: activatable.length, notActivatableCount: notActivatable.length};
}
// 激活时再核一次的拦截原因 (绑定 / 小组池 / 已发布记录 / 时间 / 提交标记),
// 任一项不过返回原因字符串, 全部通过返回 ''。
function activationBlockReason(job, state) {
  if (!job || job.submissionAttemptedAt) return '已进入发布提交阶段, 请先核查真实链接, 不能直接激活。';
  if (!Number.isFinite(Date.parse(job.time || ''))) return '排帖时间无效。';
  if (job.allowRepeat === true) {
    if ((state.records || []).some(r => r.contentSnapshot?.jobId === job.id)) return '这条重复排帖任务已有发布记录, 不会重复发布。';
  } else if ((state.records || []).some(r => dedupKey(r) === dedupKey(job))) {
    return '该位置已有发布记录（同一小组不论哪个专页都只发一次）, 不会重复发布。';
  }
  const accounts = Array.isArray(job.accounts) && job.accounts.length ? job.accounts : [job.account];
  if (!accounts.some(id => (state.bindings || []).some(b => b.page === job.page && b.account === id))) return '请先完成专页与账号绑定。';
  if (job.target !== '@page' && !(state.pools || []).some(p => p.page === job.page && p.group === job.target && p.enabled !== false)) return '目标小组不在专页启用的小组池中。';
  return '';
}

module.exports={createDomain,validateBrowserExecutablePath,isAccountInCooldown,resolveFailedJobRetrySettings,isRetryablePublishFailure,rankHealthyAccountsForPage,isPagePublishRecord,validateState,defaultState,normalizeLegacyState,normalizeCustomGroups,normalizePinnedCommentPresets,normalizeRecordPinnedComments,appendRecordPinnedComment,GROUPABLE_KINDS,driveId,driveIds,splitDriveEntries,facebookURL,canonicalPostURL,prepareEntity,postSnapshot,jobSnapshot,effectiveJobCaption,checkPostCompositeForScheduling,checkPostForScheduling,postContentKey,backfillImportedAt,count,tuple,dedupKey,sameDedupPosition,recordTuple,legacyTuple,mergeDuplicateJobs,normalizeZoomFactor,migrateZoomSettings,pageQueueKey,clampPageMaxConcurrentBrowsers,resolvePageMaxConcurrent,effectiveMaxBrowsersForState,planPageTimes,replanJobTimes,applyReplannedTimes,resolveDefaultPageInterval,resolveJobPageInterval,clampDefaultPageIntervalMinutes,DEFAULT_PAGE_INTERVAL_MINUTES,LISTS,SETTINGS,JOB_STATUSES,HASH,classifyLegacyActivation,activationBlockReason,resolveOverdueSettings,clampOverdueMaxMinutes,OVERDUE_POLICIES,PUBLISH_MODES,PUBLISH_MODE_LABELS,normalizePublishModeInput,validateCoverLink,BG_ID_RE,resolvePublishMode,resolveJobPublishMode,isBackgroundMode,isLegacyCompositePost,legacyCompositeNote,markLegacyJob,hasOriginalMedia,normalizeBackgroundRow,parseMemberCount,formatMemberCount,isPreSubmitFailure,classifyJobCleanup,CLEANUP_DELETABLE_STATUSES,GROUP_MEMBER_COUNT_IMPORT,groupUpsertKey,QUICK_SCHEDULE_OPTIONS,quickScheduleDelayMs,computeQuickStartTime,zonedWallTimeToISO,clampScheduleDelayMs,resolveDefaultScheduleDelayMs,DEFAULT_SCHEDULE_DELAY_MS,MAX_SCHEDULE_DELAY_MS,clampTargetCheckWaitMs,DEFAULT_TARGET_CHECK_WAIT_MS,MAX_TARGET_CHECK_WAIT_MS,DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS};
