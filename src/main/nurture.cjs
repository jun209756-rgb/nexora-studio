'use strict';

const crypto = require('node:crypto');

// V8.1.31: 个人号养号中心（Account Nurture Studio）
// 完全独立于专页发帖（state.posts / state.jobs / state.pools / state.accounts[].group），
// 具备：
//   - 独立养号账号分组（accountGroups / customAccountGroups）
//   - 统一养号与发帖时间段设置（scheduleWindows，空数组=全时间模式；不排帖时一直养号，排帖后在时间段内发帖）
//   - 清晰运行模式（runMode: nurture 养号模式 | random_post 随机发帖模式）
//   - 三档互动行为（actionMode: browse_only 只浏览 | browse_like 浏览+点赞 | browse_like_post 浏览+点赞+发帖）
//   - 双重发帖上限（maxPostsPerAccount 单账号每日上限 + maxUsesPerPost 单帖文最大发布次数上限，手动与随机均严格遵守）
//   - 养号专属帖文库（对齐专页帖文库全字段表头：分组/引导语/中文引导语/推广链接/背景图ID/Google Drive素材链接/帖文类型/备注/导入日志）

const DEFAULT_POST_WINDOWS = [
  {start: '07:00', end: '08:00'},
  {start: '12:00', end: '13:00'},
  {start: '19:00', end: '20:00'},
];

const NURTURE_POST_IMPORT_HEADERS = [
  '分组（可选）',
  '引导语',
  '中文引导语（参考，不发布）',
  '引导语编号',
  '推广链接',
  '背景图ID',
  '封面（Reels/视频可选）',
  'Google Drive 素材链接',
  '帖文类型（可选）',
  '置顶留言（可选）',
  '备注（可选）',
  '导入日志',
];

const DEFAULT_NURTURE_SETTINGS = {
  // 统一养号与发帖时间段：空数组 = 全时间养号模式；设置时间段后在时间段内发帖与养号
  scheduleWindows: [],
  // 保留兼容镜像字段
  nurtureWindows: [],
  postWindows: DEFAULT_POST_WINDOWS.map(w => ({...w})),
  // 运行模式：nurture（养号模式：浏览养号 + 执行手动排帖）| random_post（随机发帖模式：浏览养号 + 自动随机取帖发帖）
  runMode: 'nurture',
  // 互动行为模式：browse_only（只浏览）| browse_like（浏览+点赞）| browse_like_post（浏览+点赞+发帖）
  actionMode: 'browse_like_post',
  // 养号频率模式：continuous(一直养号) | duration(按时长) | rounds(按轮数)
  frequencyMode: 'rounds',
  rounds: 3,
  durationMinutes: 5,
  // 并发与身份控制
  maxConcurrentBrowsers: 3,
  personalIdentityOnly: true,
  // 浏览与互动行为
  browseHomeFeed: true,
  browseGroupPool: true,
  openPostsToRead: true,
  groupsPerRound: 2,
  allowLike: true,
  minLikeInteractions: 25,
  // 双重发帖数量上限（手动排帖 & 随机发帖统一遵守）
  maxPostsPerAccount: 3,
  maxUsesPerPost: 5,
  // 兼容旧字段
  postMode: 'both',
  randomDailyLimitPerAccount: 3,
  randomIncludeProfile: true,
  randomIncludeGroups: true,
  // 自动后台养号调度总开关
  autoEnabled: false,
  autoCooldownMinutes: 45,
};

const NURTURE_JOB_STATUSES = new Set(['armed', 'running', 'posted', 'paused', 'failed', 'canceled']);
const FREQUENCY_MODES = new Set(['continuous', 'duration', 'rounds']);
const RUN_MODES = new Set(['nurture', 'random_post']);
const ACTION_MODES = new Set(['browse_only', 'browse_like', 'browse_like_post']);
const POST_MODES = new Set(['random', 'manual', 'both']);

function text(v) { return v == null ? '' : String(v).trim(); }
function sanitizeNurtureUrl(raw, {allowDriveId = false, allowHttp = false, fbOnly = false} = {}) {
  const s = text(raw).slice(0, 1000);
  if (!s) return '';
  if (allowDriveId && /^[A-Za-z0-9_-]{10,200}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const protoOk = u.protocol === 'https:' || (allowHttp && u.protocol === 'http:');
    if (!protoOk || u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return '';
    if (fbOnly) {
      const host = u.hostname.toLowerCase();
      if (!(host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch' || host.endsWith('.fb.watch'))) return '';
    }
    return u.href;
  } catch {
    return '';
  }
}
const NURTURE_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const NURTURE_IMPORT_MAX_ROWS = 50000;
function clampInt(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeHHMM(value) {
  const raw = text(value);
  const m = raw.match(/^(\d{1,2}):(\d{1,2})(?::\d{1,2})?$/);
  if (!m) return '';
  const h = Number(m[1]), mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return '';
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

function hhmmToMinutes(hhmm) {
  const norm = normalizeHHMM(hhmm);
  if (!norm) return -1;
  const [h, m] = norm.split(':').map(Number);
  return h * 60 + m;
}

function normalizeTimeWindow(win) {
  if (!win || typeof win !== 'object') return null;
  const start = normalizeHHMM(win.start);
  const end = normalizeHHMM(win.end);
  if (!start || !end || start === end) return null;
  return {start, end};
}

function normalizeTimeWindows(list, fallback = []) {
  if (!Array.isArray(list)) return fallback.map(w => ({...w}));
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const norm = normalizeTimeWindow(item);
    if (!norm) continue;
    const key = norm.start + '-' + norm.end;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= 24) break;
  }
  return out;
}

function zonedClockParts(ms, timezone = 'Europe/Athens') {
  const d = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  let tz = text(timezone) || 'Europe/Athens';
  try { new Intl.DateTimeFormat('en', {timeZone: tz}); } catch { tz = 'UTC'; }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = type => Number(parts.find(p => p.type === type)?.value || 0);
  const year = get('year'), month = get('month'), day = get('day');
  const hour = get('hour') % 24, minute = get('minute');
  const dateStr = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {year, month, day, hour, minute, minutesOfDay: hour * 60 + minute, dateStr, timezone: tz};
}

function zonedWallMinutesToMs(dateStr, minutesOfDay, timezone = 'Europe/Athens') {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const totalMin = Math.max(0, Math.min(1439, Math.trunc(minutesOfDay)));
  const h = Math.floor(totalMin / 60), mi = totalMin % 60;
  let tz = text(timezone) || 'Europe/Athens';
  try { new Intl.DateTimeFormat('en', {timeZone: tz}); } catch { tz = 'UTC'; }
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  const fmt = new Intl.DateTimeFormat('en-CA', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  let candidate = naive;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
    const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute));
    const diff = naive - asUTC;
    if (!diff) break;
    candidate += diff;
  }
  return candidate;
}

function addDaysToDateStr(dateStr, days = 1, timezone = 'Europe/Athens') {
  const noon = zonedWallMinutesToMs(dateStr, 12 * 60, timezone);
  return zonedClockParts(noon + days * 86400000, timezone).dateStr;
}

function isInTimeWindows(nowMs, windows = [], timezone = 'Europe/Athens', {allowEmptyAsAllTime = true} = {}) {
  const normalized = normalizeTimeWindows(windows, []);
  if (!normalized.length) return {active: allowEmptyAsAllTime, allTime: allowEmptyAsAllTime, matchedWindow: null};
  const {minutesOfDay} = zonedClockParts(nowMs, timezone);
  for (const w of normalized) {
    const s = hhmmToMinutes(w.start);
    const e = hhmmToMinutes(w.end);
    if (s < e) {
      if (minutesOfDay >= s && minutesOfDay < e) return {active: true, allTime: false, matchedWindow: w};
    } else if (s > e) {
      if (minutesOfDay >= s || minutesOfDay < e) return {active: true, allTime: false, matchedWindow: w};
    }
  }
  return {active: false, allTime: false, matchedWindow: null};
}

function expandUpcomingWindowIntervals(windows = [], nowMs = Date.now(), timezone = 'Europe/Athens', maxDays = 14) {
  const norm = normalizeTimeWindows(windows, []);
  if (!norm.length) return [];
  const startClock = zonedClockParts(nowMs, timezone);
  const intervals = [];
  for (let dayOffset = -1; dayOffset <= maxDays; dayOffset++) {
    const dateStr = dayOffset === 0 ? startClock.dateStr : addDaysToDateStr(startClock.dateStr, dayOffset, timezone);
    for (const w of norm) {
      const sMin = hhmmToMinutes(w.start);
      const eMin = hhmmToMinutes(w.end);
      if (sMin < 0 || eMin < 0 || sMin === eMin) continue;
      const startMs = zonedWallMinutesToMs(dateStr, sMin, timezone);
      const endDateStr = eMin > sMin ? dateStr : addDaysToDateStr(dateStr, 1, timezone);
      const endMs = zonedWallMinutesToMs(endDateStr, eMin, timezone);
      if (endMs <= nowMs + 60000) continue;
      const effectiveStart = Math.max(startMs, nowMs + 60000);
      if (effectiveStart < endMs) intervals.push({startMs: effectiveStart, endMs, window: w, dateStr});
    }
  }
  intervals.sort((a, b) => a.startMs - b.startMs);
  return intervals;
}

function normalizeNurtureSettings(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  // 统一时间段：优先 scheduleWindows，兼容旧 nurtureWindows
  const scheduleWindows = s.scheduleWindows !== undefined
    ? normalizeTimeWindows(s.scheduleWindows, [])
    : (s.nurtureWindows !== undefined ? normalizeTimeWindows(s.nurtureWindows, []) : []);
  const postWindows = s.scheduleWindows !== undefined
    ? scheduleWindows.map(w => ({...w}))
    : (s.postWindows === undefined ? DEFAULT_POST_WINDOWS.map(w => ({...w})) : normalizeTimeWindows(s.postWindows, []));

  const runMode = RUN_MODES.has(s.runMode)
    ? s.runMode
    : (s.postMode === 'random' ? 'random_post' : DEFAULT_NURTURE_SETTINGS.runMode);

  let actionMode = ACTION_MODES.has(s.actionMode) ? s.actionMode : '';
  if (!actionMode) {
    if (s.allowLike === false && s.postMode === 'manual') actionMode = 'browse_only';
    else actionMode = DEFAULT_NURTURE_SETTINGS.actionMode;
  }
  const allowLike = s.actionMode !== undefined
    ? (actionMode === 'browse_like' || actionMode === 'browse_like_post')
    : (s.allowLike === true);

  const maxPostsPerAccount = clampInt(
    s.maxPostsPerAccount !== undefined ? s.maxPostsPerAccount : s.randomDailyLimitPerAccount,
    1,
    100,
    DEFAULT_NURTURE_SETTINGS.maxPostsPerAccount
  );
  const maxUsesPerPost = clampInt(s.maxUsesPerPost, 1, 100, DEFAULT_NURTURE_SETTINGS.maxUsesPerPost);

  return {
    scheduleWindows,
    nurtureWindows: scheduleWindows.map(w => ({...w})),
    postWindows,
    runMode,
    actionMode,
    frequencyMode: FREQUENCY_MODES.has(s.frequencyMode) ? s.frequencyMode : DEFAULT_NURTURE_SETTINGS.frequencyMode,
    rounds: clampInt(s.rounds, 1, 50, DEFAULT_NURTURE_SETTINGS.rounds),
    durationMinutes: clampInt(s.durationMinutes, 1, 240, DEFAULT_NURTURE_SETTINGS.durationMinutes),
    maxConcurrentBrowsers: clampInt(s.maxConcurrentBrowsers, 1, 30, DEFAULT_NURTURE_SETTINGS.maxConcurrentBrowsers),
    personalIdentityOnly: s.personalIdentityOnly !== false,
    browseHomeFeed: s.browseHomeFeed !== false,
    browseGroupPool: s.browseGroupPool !== false,
    openPostsToRead: s.openPostsToRead !== false,
    groupsPerRound: clampInt(s.groupsPerRound, 1, 20, DEFAULT_NURTURE_SETTINGS.groupsPerRound),
    allowLike,
    minLikeInteractions: clampInt(s.minLikeInteractions, 0, 100000, DEFAULT_NURTURE_SETTINGS.minLikeInteractions),
    maxPostsPerAccount,
    maxUsesPerPost,
    postMode: POST_MODES.has(s.postMode) ? s.postMode : (runMode === 'random_post' ? 'both' : 'manual'),
    randomDailyLimitPerAccount: maxPostsPerAccount,
    randomIncludeProfile: s.randomIncludeProfile !== false,
    randomIncludeGroups: s.randomIncludeGroups !== false,
    autoEnabled: s.autoEnabled === true,
    autoCooldownMinutes: clampInt(s.autoCooldownMinutes, 5, 1440, DEFAULT_NURTURE_SETTINGS.autoCooldownMinutes),
  };
}

function normalizeNurturePublishMode(raw, post = {}) {
  const v = text(raw).replace(/[（(].*?[）)]/g, '').replace(/[\s_·•\-—–/.、]+/g, '').toLowerCase();
  if (['text', '1', '文字', '文字帖', '纯文字'].includes(v)) return 'text';
  if (['image', 'text_image', '2', '图文', '图文帖', '图片', '图片帖', '单图', '多图'].includes(v)) return 'text_image';
  if (['bg_text', '3', '彩帖', '彩色背景', '彩色背景文字'].includes(v)) return 'bg_text';
  if (['video', '4', '视频', '视频帖'].includes(v)) return 'video';
  if (['local_composite', '5', '合成图', '拼图'].includes(v)) return 'local_composite';
  if (['reels', '6', 'reel', '短视频'].includes(v)) return 'reels';
  if (String(post.mediaMime || '').startsWith('video/')) return 'video';
  if (post.bgId) return (post.drive || post.mediaId) ? 'local_composite' : 'bg_text';
  if (post.drive || post.mediaId) return 'text_image';
  return 'text';
}

function normalizeNurturePost(raw = {}, existing = null) {
  const p = existing ? {...existing} : {};
  p.id = text(raw.id || p.id) || ('npost_' + crypto.randomUUID());
  p.foreign = raw.foreign !== undefined ? String(raw.foreign) : String(p.foreign || '');
  p.zh = raw.zh !== undefined ? String(raw.zh) : String(p.zh || '');
  p.guideNo = raw.guideNo !== undefined ? text(raw.guideNo).slice(0, 80) : text(p.guideNo || '').slice(0, 80);
  p.promo = raw.promo !== undefined ? sanitizeNurtureUrl(raw.promo, {allowHttp: true}) : sanitizeNurtureUrl(p.promo, {allowHttp: true});
  p.bgId = raw.bgId !== undefined ? text(raw.bgId).replace(/[^\d]/g, '').slice(0, 30) : text(p.bgId || '').replace(/[^\d]/g, '').slice(0, 30);
  p.cover = raw.cover !== undefined ? sanitizeNurtureUrl(raw.cover, {allowDriveId: true}) : sanitizeNurtureUrl(p.cover, {allowDriveId: true});
  p.drive = raw.drive !== undefined ? text(raw.drive) : text(p.drive || '');
  p.group = raw.group !== undefined ? text(raw.group).slice(0, 40) : text(p.group || '').slice(0, 40);
  p.note = raw.note !== undefined ? text(raw.note).slice(0, 300) : text(p.note || '').slice(0, 300);
  p.fbAiLabel = raw.fbAiLabel !== undefined ? raw.fbAiLabel === true : (p.fbAiLabel === true);
  p.whatsappButton = raw.whatsappButton !== undefined ? raw.whatsappButton === true : (p.whatsappButton === true);
  p.mediaId = raw.mediaId !== undefined ? text(raw.mediaId) : text(p.mediaId || '');
  p.mediaIds = Array.isArray(raw.mediaIds) ? raw.mediaIds.map(text).filter(Boolean) : (Array.isArray(p.mediaIds) ? p.mediaIds.map(text).filter(Boolean) : []);
  p.mediaMime = raw.mediaMime !== undefined ? text(raw.mediaMime) : text(p.mediaMime || '');
  p.mediaMimes = Array.isArray(raw.mediaMimes) ? raw.mediaMimes.map(text).filter(Boolean) : (Array.isArray(p.mediaMimes) ? p.mediaMimes.map(text).filter(Boolean) : []);
  p.thumbMedia = raw.thumbMedia !== undefined ? text(raw.thumbMedia) : text(p.thumbMedia || '');
  p.mediaName = raw.mediaName !== undefined ? text(raw.mediaName) : text(p.mediaName || '');
  p.mediaSyncStatus = raw.mediaSyncStatus !== undefined ? text(raw.mediaSyncStatus) : text(p.mediaSyncStatus || '');
  p.mediaSyncError = raw.mediaSyncError !== undefined ? text(raw.mediaSyncError) : text(p.mediaSyncError || '');
  p.mediaSyncedAt = raw.mediaSyncedAt !== undefined ? text(raw.mediaSyncedAt) : text(p.mediaSyncedAt || '');
  p.publishMode = normalizeNurturePublishMode(raw.publishMode !== undefined ? raw.publishMode : p.publishMode, p);
  p.usedCount = clampInt(raw.usedCount !== undefined ? raw.usedCount : p.usedCount, 0, 1000000, 0);
  p.lastUsedAt = raw.lastUsedAt !== undefined ? text(raw.lastUsedAt) : text(p.lastUsedAt || '');
  p.importedAt = text(raw.importedAt || p.importedAt) || new Date().toISOString();
  return p;
}

function normalizeNurtureJob(raw = {}) {
  const j = raw && typeof raw === 'object' ? {...raw} : {};
  j.id = text(j.id) || ('njob_' + crypto.randomUUID());
  j.account = text(j.account);
  j.post = text(j.post);
  j.target = text(j.target) || '@profile';
  j.caption = typeof j.caption === 'string' ? j.caption : '';
  j.zh = typeof j.zh === 'string' ? j.zh : '';
  j.promo = sanitizeNurtureUrl(j.promo, {allowHttp: true});
  j.bgId = text(j.bgId).replace(/[^\d]/g, '').slice(0, 30);
  j.publishMode = text(j.publishMode) || 'text';
  j.fbAiLabel = j.fbAiLabel === true;
  j.drive = text(j.drive);
  j.assetMedia = text(j.assetMedia);
  j.assetMediaIds = Array.isArray(j.assetMediaIds) ? j.assetMediaIds.map(text).filter(Boolean) : [];
  j.assetThumbMedia = text(j.assetThumbMedia);
  j.assetMime = text(j.assetMime);
  j.sourceMode = ['random', 'manual'].includes(j.sourceMode) ? j.sourceMode : 'manual';
  const parsedTime = Date.parse(j.time || '');
  j.time = Number.isFinite(parsedTime) ? new Date(parsedTime).toISOString() : new Date().toISOString();
  j.status = NURTURE_JOB_STATUSES.has(j.status) ? j.status : 'armed';
  if (j.status === 'running') j.status = 'paused';
  j.link = sanitizeNurtureUrl(j.link, {fbOnly: true});
  j.error = text(j.error).slice(0, 400);
  j.created = text(j.created) || new Date().toISOString();
  j.publishedAt = text(j.publishedAt);
  j.submissionAttemptedAt = text(j.submissionAttemptedAt);
  return j;
}

function normalizeNurtureState(raw, {accountIds = null, groupIds = null} = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const settings = normalizeNurtureSettings(src.settings);
  const acctSet = accountIds ? new Set(accountIds) : null;
  const grpSet = groupIds ? new Set(groupIds) : null;

  const accountPools = {};
  if (src.accountPools && typeof src.accountPools === 'object' && !Array.isArray(src.accountPools)) {
    for (const [accId, list] of Object.entries(src.accountPools)) {
      const aid = text(accId);
      if (!aid || (acctSet && !acctSet.has(aid))) continue;
      const cleanList = [...new Set((Array.isArray(list) ? list : []).map(text).filter(gid => gid && (!grpSet || grpSet.has(gid))))];
      if (cleanList.length) accountPools[aid] = cleanList;
    }
  }

  // V8.1.31: 养号中心完全独立的账号分组映射 { [accountId]: groupName } + 自定义分组列表
  const accountGroups = {};
  if (src.accountGroups && typeof src.accountGroups === 'object' && !Array.isArray(src.accountGroups)) {
    for (const [accId, gName] of Object.entries(src.accountGroups)) {
      const aid = text(accId);
      const name = text(gName).slice(0, 40);
      if (!aid || !name || name === '全部' || name === '未分组' || (acctSet && !acctSet.has(aid))) continue;
      accountGroups[aid] = name;
    }
  }

  const customAccountGroups = [];
  const seenAcctGrp = new Set();
  for (const g of [...(Array.isArray(src.customAccountGroups) ? src.customAccountGroups : []), ...Object.values(accountGroups)]) {
    const name = text(g).slice(0, 40);
    if (!name || name === '全部' || name === '未分组' || seenAcctGrp.has(name)) continue;
    seenAcctGrp.add(name);
    customAccountGroups.push(name);
  }

  const autoAccountIds = [...new Set((Array.isArray(src.autoAccountIds) ? src.autoAccountIds : []).map(text).filter(aid => aid && (!acctSet || acctSet.has(aid))))];

  const customGroups = [];
  const seenGrp = new Set();
  for (const g of Array.isArray(src.customGroups) ? src.customGroups : []) {
    const name = text(g).slice(0, 40);
    if (!name || name === '全部' || name === '未分组' || seenGrp.has(name)) continue;
    seenGrp.add(name);
    customGroups.push(name);
  }

  const posts = [];
  const postIds = new Set();
  for (const item of Array.isArray(src.posts) ? src.posts : []) {
    if (!item || typeof item !== 'object') continue;
    const p = normalizeNurturePost(item);
    if (postIds.has(p.id)) continue;
    if (!p.foreign.trim() && !p.drive && !p.mediaId) continue;
    postIds.add(p.id);
    if (p.group && !seenGrp.has(p.group)) { seenGrp.add(p.group); customGroups.push(p.group); }
    posts.push(p);
  }

  const jobs = [];
  const jobIds = new Set();
  for (const item of Array.isArray(src.jobs) ? src.jobs : []) {
    if (!item || typeof item !== 'object') continue;
    const j = normalizeNurtureJob(item);
    if (!j.account || jobIds.has(j.id)) continue;
    if (acctSet && !acctSet.has(j.account)) continue;
    if (j.target !== '@profile' && grpSet && !grpSet.has(j.target)) continue;
    jobIds.add(j.id);
    jobs.push(j);
  }

  const accountStats = {};
  if (src.accountStats && typeof src.accountStats === 'object' && !Array.isArray(src.accountStats)) {
    for (const [accId, st] of Object.entries(src.accountStats)) {
      const aid = text(accId);
      if (!aid || (acctSet && !acctSet.has(aid)) || !st || typeof st !== 'object') continue;
      accountStats[aid] = {
        sessions: clampInt(st.sessions, 0, 1000000, 0),
        totalMinutes: clampInt(st.totalMinutes, 0, 10000000, 0),
        postsPublished: clampInt(st.postsPublished, 0, 1000000, 0),
        groupsVisited: clampInt(st.groupsVisited, 0, 1000000, 0),
        likesGiven: clampInt(st.likesGiven, 0, 1000000, 0),
        lastNurturedAt: text(st.lastNurturedAt),
        lastPostedAt: text(st.lastPostedAt),
        lastStatus: text(st.lastStatus).slice(0, 120),
      };
    }
  }

  return {settings, accountPools, accountGroups, customAccountGroups, autoAccountIds, customGroups, posts, jobs, accountStats};
}

// ---------------------------------------------------------------------------
// 养号专属帖文库导入解析（对齐专页帖文库完整表头：
// 分组（可选）| 引导语 | 中文引导语（参考，不发布）| 推广链接 | 背景图ID | Google Drive 素材链接 | 帖文类型（可选）| 备注（可选）| 导入日志）
// ---------------------------------------------------------------------------
function splitDelimitedRows(rawText) {
  const raw = String(rawText || '');
  if (Buffer.byteLength(raw, 'utf8') > NURTURE_IMPORT_MAX_BYTES) throw new Error('导入内容超过 32MB 上限，请分批导入。');
  const input = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!input.trim()) return [];
  const firstLine = input.split('\n')[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"' && !cell) {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell); cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      if (row.some(c => text(c))) {
        rows.push(row);
        if (rows.length > NURTURE_IMPORT_MAX_ROWS) throw new Error('导入行数超过 50000 行上限，请分批导入。');
      }
      row = []; cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some(c => text(c))) rows.push(row);
  return rows;
}

const NURTURE_POST_HEADER_MAP = {
  id: ['帖文ID', 'id', 'postId'],
  group: ['分组', '帖文分组', '内容分组', '分类', 'group', 'category'],
  foreign: ['引导语', '外文引导语', '正文', '文案', '帖文内容', '内容', '外文文案', 'caption', 'text', 'content', 'foreign', 'foreignText', 'body'],
  zh: ['中文引导语', '中文参考', '中文翻译', '中文文案', '中文', 'zh', 'chinese', 'translation'],
  guideNo: ['引导语编号', '编号', 'guideNo'],
  promo: ['推广链接', '链接', 'promo', 'promoUrl'],
  bgId: ['背景图ID', '背景样式ID', '背景ID', 'bgId', 'backgroundId'],
  cover: ['封面', '封面链接', '封面图', '封面图片', 'Reels封面', '视频封面', 'cover', 'coverUrl', 'coverImage', 'thumbnail'],
  drive: ['Google Drive素材链接', 'Google Drive素材', 'Google Drive链接', '谷歌网盘链接', '网盘链接', '素材链接', '图片链接', '视频链接', '图片/视频链接', '图片或视频', 'drive', 'driveUrl', 'videoUrl', 'media', 'image', 'video'],
  publishMode: ['帖文类型', '发布模式', '类型', '帖文模式', '发布类型', 'publishMode', 'mode', 'postType', 'type'],
  pinnedComment: ['置顶留言', '置顶评论', '首评', '自动置顶留言', '自动评论', '留言置顶', '置頂留言', '釘選留言', 'pinnedComment', 'pinned_comment', 'firstComment'],
  note: ['备注', '说明', 'note', 'remark', 'memo'],
  fbAiLabel: ['AI标签', 'AI标签开关', 'Facebook AI标签', 'FB AI标签', '添加AI标签', 'fbAiLabel'],
  whatsappButton: ['WhatsApp按钮', 'WhatsApp', 'WhatsApp开关', '添加WhatsApp按钮', 'whatsappButton'],
  _ignore: ['导入日志', '内部AI标签', 'aiLabel', 'importLog', 'log'],
};

function matchNurtureHeader(headerCell) {
  const clean = text(headerCell).replace(/[（(].*?[）)]/g, '').toLowerCase().replace(/[\s_·•\-—–]+/g, '');
  if (!clean) return '';
  for (const [field, aliases] of Object.entries(NURTURE_POST_HEADER_MAP)) {
    for (const a of aliases) {
      if (clean === a.replace(/[（(].*?[）)]/g, '').toLowerCase().replace(/[\s_·•\-—–]+/g, '')) return field;
    }
  }
  return '';
}

function parseNurturePostsImport(rawText, {defaultGroup = ''} = {}) {
  const rows = splitDelimitedRows(rawText);
  if (!rows.length) return {rows: [], errors: ['内容为空，请粘贴表格或每行一条文案。'], total: 0};
  const headerMatches = rows[0].map(matchNurtureHeader);
  const hasHeader = headerMatches.some(f => f && f !== '_ignore');
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const colMap = hasHeader
    ? headerMatches
    : ['group', 'foreign', 'zh', 'guideNo', 'promo', 'bgId', 'cover', 'drive', 'publishMode', 'note'];
  const parsed = [], errors = [];
  for (let idx = 0; idx < dataRows.length; idx++) {
    const r = dataRows[idx];
    const obj = {group: text(defaultGroup).slice(0, 40), foreign: '', zh: '', guideNo: '', promo: '', bgId: '', cover: '', drive: '', publishMode: '', note: '', fbAiLabel: false, whatsappButton: false};
    if (!hasHeader && r.length === 1) {
      const single = text(r[0]);
      if (/drive\.google\.com|docs\.google\.com/i.test(single)) obj.drive = single;
      else obj.foreign = String(r[0] || '').trim();
    } else if (!hasHeader && r.length === 2) {
      obj.foreign = String(r[0] || '').trim();
      obj.drive = text(r[1]);
    } else {
      for (let c = 0; c < r.length; c++) {
        const field = colMap[c];
        if (!field || field === '_ignore') continue;
        const val = r[c] == null ? '' : String(r[c]);
        if (field === 'foreign' || field === 'zh') obj[field] = val.trim();
        else if (field === 'fbAiLabel' || field === 'whatsappButton') obj[field] = ['1', 'true', '是', '开', '开启', 'on', 'yes', 'y', '√', '✓'].includes(text(val).toLowerCase());
        else obj[field] = text(val);
      }
    }
    if (!obj.group && defaultGroup) obj.group = text(defaultGroup).slice(0, 40);
    if (!obj.foreign.trim() && !obj.drive) {
      errors.push(`第 ${idx + (hasHeader ? 2 : 1)} 行：引导语与 Google Drive 素材链接均为空，已跳过`);
      continue;
    }
    parsed.push(normalizeNurturePost(obj));
  }
  return {rows: parsed, errors, total: dataRows.length, headers: hasHeader ? rows[0] : NURTURE_POST_IMPORT_HEADERS};
}

// ---------------------------------------------------------------------------
// 发帖上限计算辅助（供手动排帖、批量排帖、随机发帖共用）
// ---------------------------------------------------------------------------
function countAccountJobsOnDate(jobs = [], accountId, dateStr, timezone = 'Europe/Athens') {
  const aid = text(accountId);
  let total = 0;
  for (const j of jobs || []) {
    if (!j || j.account !== aid) continue;
    if (!['posted', 'running', 'armed'].includes(j.status)) continue;
    const ms = Date.parse(j.publishedAt || j.time || j.created || '');
    if (Number.isFinite(ms) && zonedClockParts(ms, timezone).dateStr === dateStr) total++;
  }
  return total;
}

function countPostTotalUses(postObj, jobs = []) {
  const pid = text(typeof postObj === 'string' ? postObj : postObj?.id);
  const postedHistorical = typeof postObj === 'object' && postObj ? Math.max(0, Math.trunc(Number(postObj.usedCount) || 0)) : 0;
  const activePending = (jobs || []).filter(j => j && j.post === pid && ['armed', 'running'].includes(j.status)).length;
  return postedHistorical + activePending;
}

// ---------------------------------------------------------------------------
// 养号批量排帖规划器 & 随机抽帖选择器（严格遵守单账号上限 + 单帖文次数上限！）
// ---------------------------------------------------------------------------
function shuffleList(items, rng = Math.random) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const r = typeof rng === 'function' ? Number(rng()) : Math.random();
    const u = Number.isFinite(r) ? Math.min(0.999999, Math.max(0, r)) : 0;
    const j = Math.floor(u * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function planNurtureBulkSchedule({
  postIds = [],
  accountIds = [],
  targetGroupIds = [],
  includeProfile = false,
  useAccountFixedPools = false,
  accountPools = {},
  postsPerAccount = 1,
  maxPostsPerAccount = null,
  maxUsesPerPost = null,
  scheduleStrategy = 'windows', // 'windows' | 'custom'
  scheduleWindows = null,
  postWindows = DEFAULT_POST_WINDOWS,
  startTime = '',
  intervalMinutes = 20,
  timezone = 'Europe/Athens',
  nowMs = Date.now(),
  existingJobs = [],
  postsById = new Map(),
  rng = Math.random,
} = {}) {
  const cleanPosts = [...new Set((postIds || []).map(text).filter(Boolean))];
  const cleanAccounts = [...new Set((accountIds || []).map(text).filter(Boolean))];
  const cleanGroups = [...new Set((targetGroupIds || []).map(text).filter(Boolean))];
  if (!cleanPosts.length) throw new Error('请至少选择 1 条养号帖文。');
  if (!cleanAccounts.length) throw new Error('请至少选择 1 个个人账号。');

  const acctCap = maxPostsPerAccount != null ? clampInt(maxPostsPerAccount, 1, 100, 3) : 100;
  const postCap = maxUsesPerPost != null ? clampInt(maxUsesPerPost, 1, 100, 5) : 100;
  const requestedPerAccount = clampInt(postsPerAccount, 1, 100, 1);

  const existingPairs = new Set(
    (existingJobs || [])
      .filter(j => j && !['canceled', 'failed'].includes(j.status))
      .map(j => `${j.account}\0${j.target}\0${j.post}`)
  );

  // 跟踪每条帖文的剩余可用发布次数（含历史 usedCount + 已有待发任务）
  const postRemainingUses = new Map();
  for (const pid of cleanPosts) {
    const pObj = postsById instanceof Map ? postsById.get(pid) : null;
    const used = countPostTotalUses(pObj || pid, existingJobs);
    postRemainingUses.set(pid, Math.max(0, postCap - used));
  }

  const todayStr = zonedClockParts(nowMs, timezone).dateStr;
  const plannedCombos = [];
  const shuffledPosts = shuffleList(cleanPosts, rng);
  let postCursor = 0;

  for (const accId of cleanAccounts) {
    const alreadyToday = countAccountJobsOnDate(existingJobs, accId, todayStr, timezone);
    const allowedForAcc = Math.max(0, Math.min(requestedPerAccount, acctCap - alreadyToday));
    if (allowedForAcc <= 0) continue;

    let targets = [];
    if (useAccountFixedPools) {
      const pool = Array.isArray(accountPools?.[accId]) ? accountPools[accId].map(text).filter(Boolean) : [];
      targets.push(...pool);
    }
    if (cleanGroups.length) {
      for (const gid of cleanGroups) if (!targets.includes(gid)) targets.push(gid);
    }
    if (includeProfile) targets.push('@profile');
    if (!targets.length) continue;

    const shuffledTargets = shuffleList(targets, rng);
    for (let k = 0; k < allowedForAcc; k++) {
      let chosen = null;
      for (let attempt = 0; attempt < shuffledPosts.length * shuffledTargets.length; attempt++) {
        const pid = shuffledPosts[(postCursor + attempt) % shuffledPosts.length];
        if ((postRemainingUses.get(pid) || 0) <= 0) continue;
        const tid = shuffledTargets[(k + attempt) % shuffledTargets.length];
        const key = `${accId}\0${tid}\0${pid}`;
        if (!existingPairs.has(key)) {
          existingPairs.add(key);
          postRemainingUses.set(pid, (postRemainingUses.get(pid) || 0) - 1);
          chosen = {account: accId, target: tid, post: pid};
          postCursor = (postCursor + attempt + 1) % shuffledPosts.length;
          break;
        }
      }
      if (chosen) plannedCombos.push(chosen);
    }
  }

  if (!plannedCombos.length) {
    throw new Error('已达到单账号发帖上限或所选帖文发布次数上限，或所选账号无可用小组/个人主页目标。请调高上限或补充养号帖文。');
  }

  // 打乱整体组合顺序，使同一帖文在多个账号/目标间随机分布
  const shuffledCombos = shuffleList(plannedCombos, rng);
  const byAccount = new Map();
  for (const c of shuffledCombos) {
    if (!byAccount.has(c.account)) byAccount.set(c.account, []);
    byAccount.get(c.account).push(c);
  }

  const effectiveWindows = scheduleWindows !== null && scheduleWindows !== undefined
    ? normalizeTimeWindows(scheduleWindows, [])
    : normalizeTimeWindows(postWindows, []);
  const intervals = scheduleStrategy === 'windows' && effectiveWindows.length
    ? expandUpcomingWindowIntervals(effectiveWindows, nowMs, timezone, 21)
    : [];

  const stepMs = clampInt(intervalMinutes, 1, 1440, 20) * 60000;
  const customStartMs = Number.isFinite(Date.parse(startTime || '')) ? Date.parse(startTime) : (nowMs + 60000);
  const out = [];

  for (const [accId, items] of byAccount.entries()) {
    let lastAccMs = 0;
    for (let i = 0; i < items.length; i++) {
      let scheduledMs;
      if (scheduleStrategy === 'windows' && intervals.length) {
        const iv = intervals[i % intervals.length];
        const span = Math.max(60000, iv.endMs - iv.startMs);
        const r = typeof rng === 'function' ? Number(rng()) : Math.random();
        const u = Number.isFinite(r) ? Math.min(0.95, Math.max(0.05, r)) : 0.5;
        scheduledMs = Math.round(iv.startMs + span * u);
        if (lastAccMs && scheduledMs < lastAccMs + 5 * 60000) {
          const nextIv = intervals.find(x => x.startMs >= lastAccMs + 5 * 60000);
          if (nextIv) {
            const sp2 = Math.max(60000, nextIv.endMs - nextIv.startMs);
            scheduledMs = Math.round(nextIv.startMs + sp2 * u);
          } else {
            scheduledMs = lastAccMs + Math.max(5 * 60000, stepMs);
          }
        }
      } else {
        const r = typeof rng === 'function' ? Number(rng()) : Math.random();
        const jitter = Math.round(((Number.isFinite(r) ? r : 0.5) * 2 - 1) * Math.min(180000, stepMs * 0.25));
        scheduledMs = i === 0 ? customStartMs + Math.max(0, jitter) : (lastAccMs + stepMs + jitter);
        if (scheduledMs < nowMs + 10000) scheduledMs = nowMs + 10000 + i * stepMs;
      }
      lastAccMs = scheduledMs;
      const postObj = postsById instanceof Map ? postsById.get(items[i].post) : null;
      out.push({
        account: accId,
        target: items[i].target,
        post: items[i].post,
        time: new Date(scheduledMs).toISOString(),
        sourceMode: 'manual',
        caption: postObj?.foreign || '',
        zh: postObj?.zh || '',
        promo: postObj?.promo || '',
        bgId: postObj?.bgId || '',
        publishMode: postObj?.publishMode || 'text',
        fbAiLabel: postObj?.fbAiLabel === true,
        drive: postObj?.drive || '',
        assetMedia: postObj?.mediaId || '',
        assetMediaIds: Array.isArray(postObj?.mediaIds) ? [...postObj.mediaIds] : [],
        assetThumbMedia: postObj?.thumbMedia || '',
        assetMime: postObj?.mediaMime || '',
      });
    }
  }
  out.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return out;
}

// 随机发帖挑选器：同时遵守「单账号发帖上限」与「单帖文最大发布次数上限」
function pickRandomNurturePost({
  accountId,
  nurtureState,
  nowMs = Date.now(),
  timezone = 'Europe/Athens',
  ignoreDailyLimit = false,
  rng = Math.random,
} = {}) {
  const aid = text(accountId);
  if (!aid || !nurtureState) return null;
  const settings = normalizeNurtureSettings(nurtureState.settings);
  const posts = Array.isArray(nurtureState.posts) ? nurtureState.posts : [];
  if (!posts.length) return null;

  const jobs = Array.isArray(nurtureState.jobs) ? nurtureState.jobs : [];
  const todayStr = zonedClockParts(nowMs, timezone).dateStr;

  if (!ignoreDailyLimit) {
    const todayCount = countAccountJobsOnDate(jobs, aid, todayStr, timezone);
    if (todayCount >= settings.maxPostsPerAccount) return null;
  }

  // 严格过滤掉已达到单帖文发布次数上限的帖文
  const eligiblePosts = posts.filter(p => countPostTotalUses(p, jobs) < settings.maxUsesPerPost);
  if (!eligiblePosts.length) return null;

  const targets = [];
  if (settings.randomIncludeGroups) {
    const pool = Array.isArray(nurtureState.accountPools?.[aid]) ? nurtureState.accountPools[aid] : [];
    for (const gid of pool) if (gid && !targets.includes(gid)) targets.push(gid);
  }
  if (settings.randomIncludeProfile) targets.push('@profile');
  if (!targets.length) return null;

  const usedCombos = new Set(
    jobs.filter(j => j.account === aid && !['canceled', 'failed'].includes(j.status)).map(j => `${j.target}\0${j.post}`)
  );

  const minUsed = Math.min(...eligiblePosts.map(p => Number(p.usedCount) || 0));
  const preferred = shuffleList(eligiblePosts.filter(p => (Number(p.usedCount) || 0) === minUsed), rng);
  const others = shuffleList(eligiblePosts.filter(p => (Number(p.usedCount) || 0) !== minUsed), rng);
  const orderedPosts = [...preferred, ...others];
  const shuffledTargets = shuffleList(targets, rng);

  for (const post of orderedPosts) {
    for (const target of shuffledTargets) {
      if (!usedCombos.has(`${target}\0${post.id}`)) {
        return {account: aid, post, target};
      }
    }
  }
  const fallbackPost = orderedPosts[0];
  const fallbackTarget = shuffledTargets[0];
  if (!fallbackPost || !fallbackTarget) return null;
  return {account: aid, post: fallbackPost, target: fallbackTarget};
}

// ---------------------------------------------------------------------------
// 独立个人号养号调度器（统一时间段：有排帖则在时间段内发帖，无排帖时自动持续养号）
// ---------------------------------------------------------------------------
function createNurtureScheduler({store, browser, domain, emit = () => {}, logger = null, intervalMs = 10000, autoTick = true, clock = Date.now} = {}) {
  let timer = null, closed = false, ticking = false;
  let lastTickAt = '';
  const lastRandomPostByAccount = new Map();

  function activeNurtureCountAndAccounts() {
    const tasks = typeof browser?.listTasks === 'function' ? browser.listTasks() : [];
    const active = tasks.filter(t => ['queued', 'running'].includes(t.status) && (t.type === 'nurture-browse' || t.type === 'nurture-post'));
    const busyAll = new Set(tasks.filter(t => ['queued', 'running'].includes(t.status)).flatMap(t => t.accountIds || [t.accountId]).filter(Boolean));
    return {activeNurtureCount: active.length, activeNurtureTasks: active, busyAccounts: busyAll};
  }

  async function tick() {
    if (closed || ticking) return {skipped: true};
    ticking = true;
    try {
      const nowMs = clock();
      lastTickAt = new Date(nowMs).toISOString();
      const s = store.read();
      const nurture = normalizeNurtureState(s.nurture, {
        accountIds: (s.accounts || []).map(a => a.id),
        groupIds: (s.groups || []).map(g => g.id),
      });
      const settings = nurture.settings;
      const tz = s.settings?.timezone || 'Europe/Athens';
      const maxConc = clampInt(settings.maxConcurrentBrowsers, 1, 30, 3);
      const {activeNurtureCount, busyAccounts} = activeNurtureCountAndAccounts();
      let slots = Math.max(0, maxConc - activeNurtureCount);
      const dispatchedJobs = [], dispatchedBrowse = [], dispatchedRandom = [];

      const activeWin = isInTimeWindows(nowMs, settings.scheduleWindows, tz, {allowEmptyAsAllTime: true});

      // 1. 派发已到时间的手动/队列养号排帖任务（只要 armed 且到点就发）
      const dueJobs = (nurture.jobs || [])
        .filter(j => j.status === 'armed' && Date.parse(j.time || '') <= nowMs && !busyAccounts.has(j.account))
        .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
      for (const job of dueJobs) {
        if (slots <= 0) break;
        if (busyAccounts.has(job.account)) continue;
        try {
          if (typeof browser?.publishNurtureJob === 'function') {
            browser.publishNurtureJob(job.id);
            busyAccounts.add(job.account);
            slots--;
            dispatchedJobs.push(job.id);
          }
        } catch (err) {
          logger?.error('养号排帖派发失败', err);
        }
      }

      // 2. 后台自动运行（在统一的 scheduleWindows 内，空=全时间模式）：
      //    - 随机发帖模式 + 允许发帖行为 → 自动从养号库挑帖发帖（严守单账号/单帖双上限）
      //    - 没有发帖任务时 → 自动执行养号浏览（浏览首页与固定小组池）
      if (settings.autoEnabled && activeWin.active && slots > 0) {
        const eligibleAccounts = (nurture.autoAccountIds.length
          ? nurture.autoAccountIds
          : (s.accounts || []).filter(a => a.status === 'verified' || a.verified === true).map(a => a.id)
        ).filter(aid => !busyAccounts.has(aid) && (s.accounts || []).some(a => a.id === aid && a.cooldown !== true && a.status !== 'account_restricted'));

        const allowPostInMode = settings.runMode === 'random_post' && settings.actionMode === 'browse_like_post';
        if (allowPostInMode && nurture.posts.length) {
          for (const accId of eligibleAccounts) {
            if (slots <= 0) break;
            if (busyAccounts.has(accId)) continue;
            const lastRand = lastRandomPostByAccount.get(accId) || 0;
            if (nowMs - lastRand < 20 * 60000) continue;
            const picked = pickRandomNurturePost({accountId: accId, nurtureState: nurture, nowMs, timezone: tz});
            if (!picked) continue;
            try {
              const created = domain.createNurtureJobs([{
                account: accId,
                post: picked.post.id,
                target: picked.target,
                time: new Date(nowMs).toISOString(),
                sourceMode: 'random',
              }]);
              if (created?.[0] && typeof browser?.publishNurtureJob === 'function') {
                nurture.jobs.unshift(created[0]);
                browser.publishNurtureJob(created[0].id);
                lastRandomPostByAccount.set(accId, nowMs);
                busyAccounts.add(accId);
                slots--;
                dispatchedRandom.push(created[0].id);
              }
            } catch (err) {
              logger?.error('养号随机发帖派发失败', err);
            }
          }
        }

        // 未发帖的空闲账号在养号时间段内自动持续浏览养号
        if (slots > 0) {
          const cooldownMs = settings.autoCooldownMinutes * 60000;
          for (const accId of eligibleAccounts) {
            if (slots <= 0) break;
            if (busyAccounts.has(accId)) continue;
            const stat = nurture.accountStats?.[accId];
            const lastAt = Date.parse(stat?.lastNurturedAt || '');
            if (Number.isFinite(lastAt) && nowMs - lastAt < cooldownMs) continue;
            try {
              if (typeof browser?.nurtureAccount === 'function') {
                browser.nurtureAccount(accId, {source: 'auto-scheduler'});
                busyAccounts.add(accId);
                slots--;
                dispatchedBrowse.push(accId);
              }
            } catch (err) {
              logger?.error('自动养号浏览派发失败', err);
            }
          }
        }
      }

      if (dispatchedJobs.length || dispatchedBrowse.length || dispatchedRandom.length) emit();
      return {dispatchedJobs, dispatchedBrowse, dispatchedRandom, lastTickAt};
    } finally {
      ticking = false;
    }
  }

  function getStatus() {
    const s = store.read();
    const tz = s.settings?.timezone || 'Europe/Athens';
    const nurture = normalizeNurtureState(s.nurture);
    const nowMs = clock();
    const {activeNurtureCount, activeNurtureTasks} = activeNurtureCountAndAccounts();
    const winState = isInTimeWindows(nowMs, nurture.settings.scheduleWindows, tz, {allowEmptyAsAllTime: true});
    return {
      autoEnabled: nurture.settings.autoEnabled,
      runMode: nurture.settings.runMode,
      actionMode: nurture.settings.actionMode,
      lastTickAt,
      timezone: tz,
      maxConcurrentBrowsers: nurture.settings.maxConcurrentBrowsers,
      activeBrowsers: activeNurtureCount,
      activeAccountIds: activeNurtureTasks.map(t => t.accountId).filter(Boolean),
      scheduleWindow: winState,
      nurtureWindow: winState,
      postWindow: winState,
    };
  }

  function close() {
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
  }

  if (autoTick && intervalMs > 0) {
    timer = setInterval(() => { void tick().catch(err => logger?.error('nurture scheduler tick', err)); }, intervalMs);
    timer.unref?.();
  }

  return {tick, getStatus, close};
}

module.exports = {
  DEFAULT_POST_WINDOWS,
  NURTURE_POST_IMPORT_HEADERS,
  DEFAULT_NURTURE_SETTINGS,
  NURTURE_JOB_STATUSES,
  FREQUENCY_MODES,
  RUN_MODES,
  ACTION_MODES,
  POST_MODES,
  normalizeHHMM,
  hhmmToMinutes,
  normalizeTimeWindow,
  normalizeTimeWindows,
  zonedClockParts,
  isInTimeWindows,
  expandUpcomingWindowIntervals,
  normalizeNurtureSettings,
  normalizeNurturePublishMode,
  normalizeNurturePost,
  normalizeNurtureJob,
  normalizeNurtureState,
  parseNurturePostsImport,
  countAccountJobsOnDate,
  countPostTotalUses,
  planNurtureBulkSchedule,
  pickRandomNurturePost,
  createNurtureScheduler,
};
