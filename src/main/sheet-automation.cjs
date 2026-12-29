'use strict';

// V8.1.66: 表格全自动闭环引擎（Sheet Automation Engine）
// 完整打通：
//   表 1「排队建专页」→ 定时巡检/手动同步 → 排队打开对应母号浏览器自动建页（含头像/封面上传与单号限频保护）
//                    → 建好自动入库专页并绑定母号管理权限 + 排队回填专页ID/专页链接/归属账号/建页状态到表 1
//   表 2「自动发帖任务」→ 定时巡检读取目标专页 + Google Drive 视频链接（默认专页 Reels，支持封面/AI标签/定时）
//                    → 自动识别有权限的健康绑定账号 → 自动同步视频素材 → 自动创建排帖并交调度器定时发布
//                    → 发布完成/待核查/失败后自动排队回填执行账号/发布状态/真实 Facebook 帖文链接到表 2

const crypto = require('node:crypto');
const { profileKey } = require('./browser-identity.cjs');

const PAGE_CREATE_TEMPLATE_HEADERS = [
  '所属账号',
  '专页名称',
  '专页类别',
  '专页简介（可选）',
  '头像链接（Google Drive，可选）',
  '封面链接（Google Drive，可选）',
  '专页ID（自动回填）',
  '专页链接（自动回填）',
  '归属账号（自动回填）',
  '建页状态（自动回填）',
];

const PAGE_CREATE_TEMPLATE_SAMPLE = [
  '工作账号1',
  '示例专页名称',
  '数字创作者',
  '每日分享精选短视频内容',
  'https://drive.google.com/file/d/EXAMPLE_AVATAR_ID/view',
  'https://drive.google.com/file/d/EXAMPLE_COVER_ID/view',
  '',
  '',
  '',
  '',
];

const AUTO_POST_TEMPLATE_HEADERS = [
  '目标专页',
  '视频链接（Google Drive）',
  '封面链接（Reels可选）',
  '引导语（可选）',
  '中文参考（不发布）',
  '发布模式（默认Reels）',
  'AI标签（默认开）',
  '发布时间（留空自动排）',
  '分组（可选）',
  '备注（可选）',
  '执行账号（自动回填）',
  '发布状态（自动回填）',
  '帖文链接（自动回填）',
];

const AUTO_POST_TEMPLATE_SAMPLE = [
  '示例专页名称',
  'https://drive.google.com/file/d/EXAMPLE_VIDEO_ID/view',
  'https://drive.google.com/file/d/EXAMPLE_COVER_ID/view',
  'Watch till the end!',
  '视频中文参考内容（不发布）',
  'Reels',
  '开',
  '',
  '自动表格任务',
  '',
  '',
  '',
  '',
];

const PAGE_CREATE_ALIASES = {
  account: ['所属账号', '母号', '账号', '账号名称', '账号名', 'Facebook账号', '执行账号', 'account', 'accountName', 'fbid', 'email'],
  name: ['专页名称', '公共主页名称', '专页名字', '粉丝专页名称', '名称', 'pageName', 'name'],
  category: ['专页类别', '类别', '分类', '主类别', 'category'],
  bio: ['专页简介', '简介', '介绍', '个人简介', 'bio', 'description'],
  avatarUrl: ['头像链接', '头像', '专页头像', 'Google Drive头像链接', 'avatar', 'avatarUrl'],
  coverUrl: ['封面链接', '封面图链接', '封面', '专页封面', 'Google Drive封面链接', 'cover', 'coverUrl'],
  pageId: ['专页ID', 'pageId', 'FB专页ID', 'Facebook专页ID'],
  pageUrl: ['专页链接', 'pageUrl', '专页URL', 'FB专页链接'],
  ownerAccount: ['归属账号', '权限账号', '管理账号', 'ownerAccount'],
  status: ['建页状态', '创建状态', '状态', '导入日志', '执行状态', 'status', 'log'],
  note: ['备注', '说明', 'note'],
};

const AUTO_POST_ALIASES = {
  targetPage: ['目标专页', '专页', '专页名称', '专页ID', '专页链接', '发布专页', '公共主页', 'page', 'pageName', 'pageId', 'targetPage'],
  drive: ['视频链接', 'Google Drive素材链接', 'Google Drive视频链接', 'Google Drive链接', '素材链接', '网盘链接', 'drive', 'driveUrl', 'videoUrl'],
  cover: ['封面链接', 'Reels封面', '视频封面', '封面', '封面图', 'cover', 'coverUrl'],
  foreign: ['引导语', '外文引导语', '正文', '文案', '外文正文', 'caption', 'foreign'],
  zh: ['中文参考', '中文引导语', '中文内容', '中文', '译文', 'zh'],
  publishMode: ['发布模式', '帖文类型', '类型', 'publishMode', 'mode', 'postType'],
  fbAiLabel: ['AI标签', 'AI标签开关', 'Facebook AI标签', '添加AI标签', 'fbAiLabel'],
  whatsappButton: ['WhatsApp按钮', 'WhatsApp', 'whatsappButton'],
  scheduledTime: ['发布时间', '排帖时间', '定时时间', '计划时间', '时间', 'time', 'scheduledTime', 'publishTime'],
  group: ['分组', '帖文分组', '分类', 'group'],
  note: ['备注', '说明', 'note'],
  account: ['执行账号', '发布账号', '归属账号', '使用账号', '账号', 'account'],
  status: ['发布状态', '排帖状态', '状态', '导入日志', '执行状态', 'status', 'log'],
  link: ['帖文链接', '发布链接', 'FB链接', 'Facebook链接', '实际链接', 'link', 'postUrl', 'url'],
};

const PAGE_CREATE_WRITEBACK_COLUMNS = [
  { key: 'account', header: '所属账号', aliases: PAGE_CREATE_ALIASES.account },
  { key: 'pageId', header: '专页ID（自动回填）', aliases: PAGE_CREATE_ALIASES.pageId },
  { key: 'pageUrl', header: '专页链接（自动回填）', aliases: PAGE_CREATE_ALIASES.pageUrl },
  { key: 'ownerAccount', header: '归属账号（自动回填）', aliases: PAGE_CREATE_ALIASES.ownerAccount },
  { key: 'ownerAccountUrl', header: '归属账号链接（自动回填）', aliases: ['归属账号链接', '账号链接', '权限账号链接', '所属账号链接'] },
  { key: 'status', header: '建页状态（自动回填）', aliases: PAGE_CREATE_ALIASES.status, alwaysEnsure: true },
];

// 登记表：每建好一个专页（含「批量建专页」里粘贴名字建的）就记一行：哪个专页、哪个账号有权限、账号链接。
const REGISTRY_COLUMNS = [
  { key: 'pageName', header: '专页名称', aliases: ['专页名称', '专页名字', '公共主页名称', 'pageName'] },
  { key: 'pageId', header: '专页ID', aliases: ['专页ID', 'pageId', 'FB专页ID'] },
  { key: 'pageUrl', header: '专页链接', aliases: ['专页链接', 'pageUrl'] },
  { key: 'accountName', header: '权限账号（可发帖）', aliases: ['权限账号', '权限账号（可发帖）', '归属账号', '所属账号', '管理账号'] },
  { key: 'accountUrl', header: '账号链接', aliases: ['账号链接', '归属账号链接', '权限账号链接'] },
  { key: 'accountLogin', header: '账号登录名', aliases: ['账号登录名', '登录名', '账号邮箱'] },
  { key: 'accountFbId', header: '账号FacebookID', aliases: ['账号FacebookID', '账号ID', 'FacebookID'] },
  { key: 'createdAt', header: '建页时间', aliases: ['建页时间', '创建时间'] },
  { key: 'batchTag', header: '批次', aliases: ['批次', '批次名'] },
];

function accountLinkOf(acc) {
  const fb = text(acc?.fbid);
  return /^\d{5,30}$/.test(fb) ? `https://www.facebook.com/profile.php?id=${fb}` : '';
}

const AUTO_POST_WRITEBACK_COLUMNS = [
  { key: 'account', header: '执行账号（自动回填）', aliases: AUTO_POST_ALIASES.account },
  { key: 'status', header: '发布状态（自动回填）', aliases: AUTO_POST_ALIASES.status, alwaysEnsure: true },
  { key: 'link', header: '帖文链接（自动回填）', aliases: AUTO_POST_ALIASES.link },
];

const DEFAULT_SHEET_AUTOMATION_SETTINGS = {
  enabled: false,
  pollIntervalMinutes: 5,
  pageCreateSheetUrl: '',
  autoPostSheetUrl: '',
  registrySheetUrl: '',
  pageCreateDailyLimitPerAccount: 2,
  pageCreateIntervalMinutes: 30,
  defaultPostMode: 'reels',
  defaultFbAiLabel: true,
  autoBindCreatedPage: true,
  autoWriteback: true,
  lastPollAt: '',
  lastPollSummary: '',
  lastError: '',
};

const PAGE_CREATE_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'paused', 'canceled']);
const AUTO_POST_STATUSES = new Set(['waiting_page', 'queued', 'scheduled', 'posted', 'needs_review', 'failed', 'paused', 'canceled']);

function text(v) { return v == null ? '' : String(v).trim(); }
function clampInt(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function normHeader(v) {
  return String(v ?? '').replace(/^\uFEFF/, '').replace(/[（(].*?[）)]/g, '').replace(/[\s_-]+/g, '').toLowerCase();
}
function sanitizeGoogleSheetUrl(raw) {
  const s = text(raw).slice(0, 1200);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com' || u.username || u.password || (u.port && u.port !== '443')) return '';
    if (!/\/spreadsheets\/d\//i.test(u.pathname)) return '';
    return u.href;
  } catch {
    return '';
  }
}
function sanitizeHttpOrDrive(raw) {
  let s = text(raw).slice(0, 1200);
  if (!s) return '';
  if (/^\s*=?\s*IMAGE\s*\(/i.test(s)) {
    const m = s.match(/IMAGE\s*\(\s*["']([^"']+)["']/i);
    s = m ? m[1].trim() : '';
  }
  if (!s) return '';
  if (/^[A-Za-z0-9_-]{10,200}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return '';
    return u.href;
  } catch {
    return '';
  }
}
function validIso(v) {
  const s = text(v);
  if (!s) return '';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : '';
}

function normalizeSheetAutomationSettings(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const modeRaw = text(r.defaultPostMode).toLowerCase();
  return {
    enabled: r.enabled === true,
    pollIntervalMinutes: clampInt(r.pollIntervalMinutes, 1, 120, DEFAULT_SHEET_AUTOMATION_SETTINGS.pollIntervalMinutes),
    pageCreateSheetUrl: sanitizeGoogleSheetUrl(r.pageCreateSheetUrl),
    autoPostSheetUrl: sanitizeGoogleSheetUrl(r.autoPostSheetUrl),
    registrySheetUrl: sanitizeGoogleSheetUrl(r.registrySheetUrl),
    pageCreateDailyLimitPerAccount: clampInt(r.pageCreateDailyLimitPerAccount, 1, 10, DEFAULT_SHEET_AUTOMATION_SETTINGS.pageCreateDailyLimitPerAccount),
    pageCreateIntervalMinutes: clampInt(r.pageCreateIntervalMinutes, 5, 360, DEFAULT_SHEET_AUTOMATION_SETTINGS.pageCreateIntervalMinutes),
    defaultPostMode: modeRaw === 'video' ? 'video' : 'reels',
    defaultFbAiLabel: r.defaultFbAiLabel !== false,
    autoBindCreatedPage: r.autoBindCreatedPage !== false,
    autoWriteback: r.autoWriteback !== false,
    lastPollAt: validIso(r.lastPollAt),
    lastPollSummary: text(r.lastPollSummary).slice(0, 300),
    lastError: text(r.lastError).slice(0, 400),
  };
}

function normalizePageCreateJob(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const status = PAGE_CREATE_STATUSES.has(r.status) ? r.status : 'queued';
  const wbStatus = ['', 'pending', 'done', 'failed'].includes(r.writebackStatus) ? r.writebackStatus : '';
  return {
    id: text(r.id) || ('pgjob_' + crypto.randomUUID()),
    sheetUrl: sanitizeGoogleSheetUrl(r.sheetUrl),
    sheetRow: clampInt(r.sheetRow, 2, 100000, 2),
    rowKey: text(r.rowKey).slice(0, 240),
    accountId: text(r.accountId).slice(0, 160),
    accountLabel: text(r.accountLabel).slice(0, 160),
    name: text(r.name).slice(0, 160),
    category: text(r.category).slice(0, 120),
    bio: text(r.bio).slice(0, 500),
    avatarUrl: sanitizeHttpOrDrive(r.avatarUrl),
    coverUrl: sanitizeHttpOrDrive(r.coverUrl),
    note: text(r.note).slice(0, 200),
    batchTag: text(r.batchTag).slice(0, 60),
    attempts: clampInt(r.attempts, 0, 9, 0),
    retryAfter: validIso(r.retryAfter),
    poolAccountIds: [...new Set((Array.isArray(r.poolAccountIds) ? r.poolAccountIds : []).map(text).filter(Boolean))].slice(0, 500),
    failedAccounts: [...new Set((Array.isArray(r.failedAccounts) ? r.failedAccounts : []).map(text).filter(Boolean))].slice(0, 50),
    autoAssigned: r.autoAssigned === true,
    registryStatus: ['', 'pending', 'done'].includes(r.registryStatus) ? r.registryStatus : '',
    registryError: text(r.registryError).slice(0, 300),
    source: ['sheet', 'quick'].includes(r.source) ? r.source : 'sheet',
    status,
    taskId: text(r.taskId).slice(0, 160),
    pageId: text(r.pageId).slice(0, 40),
    actingId: text(r.actingId).slice(0, 40),
    pageUrl: text(r.pageUrl).slice(0, 400),
    avatarMediaId: /^[a-f0-9]{64}$/.test(text(r.avatarMediaId)) ? text(r.avatarMediaId) : '',
    avatarUploaded: r.avatarUploaded === true,
    coverUploaded: r.coverUploaded === true,
    rateLimited: r.rateLimited === true,
    needsManual: r.needsManual === true,
    error: text(r.error).slice(0, 400),
    writebackStatus: wbStatus,
    writebackError: text(r.writebackError).slice(0, 300),
    writebackAt: validIso(r.writebackAt),
    createdAt: validIso(r.createdAt) || new Date().toISOString(),
    startedAt: validIso(r.startedAt),
    finishedAt: validIso(r.finishedAt),
    updatedAt: validIso(r.updatedAt) || new Date().toISOString(),
  };
}

function normalizeAutoPostItem(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const status = AUTO_POST_STATUSES.has(r.status) ? r.status : 'queued';
  const wbStatus = ['', 'pending', 'done', 'failed'].includes(r.writebackStatus) ? r.writebackStatus : '';
  return {
    id: text(r.id) || ('spost_' + crypto.randomUUID()),
    sheetUrl: sanitizeGoogleSheetUrl(r.sheetUrl),
    sheetRow: clampInt(r.sheetRow, 2, 100000, 2),
    rowKey: text(r.rowKey).slice(0, 240),
    targetPageQuery: text(r.targetPageQuery).slice(0, 300),
    pageId: text(r.pageId).slice(0, 40),
    pageName: text(r.pageName).slice(0, 160),
    accountId: text(r.accountId).slice(0, 160),
    accountName: text(r.accountName).slice(0, 160),
    driveUrl: sanitizeHttpOrDrive(r.driveUrl),
    coverUrl: sanitizeHttpOrDrive(r.coverUrl),
    caption: String(r.caption ?? '').slice(0, 10000),
    zh: String(r.zh ?? '').slice(0, 5000),
    publishMode: text(r.publishMode) === 'video' ? 'video' : 'reels',
    fbAiLabel: r.fbAiLabel !== false,
    whatsappButton: r.whatsappButton === true,
    scheduledTimeInput: text(r.scheduledTimeInput).slice(0, 80),
    group: text(r.group).slice(0, 40),
    note: text(r.note).slice(0, 240),
    fleetId: text(r.fleetId).slice(0, 80),
    fileName: text(r.fileName).slice(0, 200),
    allowRepeat: r.allowRepeat === true,
    source: ['sheet', 'fleet'].includes(r.source) ? r.source : (text(r.fleetId) ? 'fleet' : 'sheet'),
    postId: text(r.postId).slice(0, 160),
    jobId: text(r.jobId).slice(0, 160),
    status,
    link: text(r.link).slice(0, 500),
    error: text(r.error).slice(0, 400),
    writebackStatus: wbStatus,
    writebackError: text(r.writebackError).slice(0, 300),
    writebackAt: validIso(r.writebackAt),
    lastSyncedJobStatus: text(r.lastSyncedJobStatus).slice(0, 40),
    createdAt: validIso(r.createdAt) || new Date().toISOString(),
    updatedAt: validIso(r.updatedAt) || new Date().toISOString(),
    publishedAt: validIso(r.publishedAt),
  };
}

function normalizeSheetAutomationState(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const pausedAccounts = {};
  if (r.pausedAccounts && typeof r.pausedAccounts === 'object' && !Array.isArray(r.pausedAccounts)) {
    for (const [k, v] of Object.entries(r.pausedAccounts)) {
      const aid = text(k);
      if (!aid || !v || typeof v !== 'object') continue;
      pausedAccounts[aid] = {
        reason: text(v.reason).slice(0, 300),
        code: text(v.code).slice(0, 60),
        at: validIso(v.at) || new Date().toISOString(),
      };
    }
  }
  const history = Array.isArray(r.history)
    ? r.history.filter(x => x && typeof x === 'object').slice(0, 200).map(x => ({
      id: text(x.id) || ('salog_' + crypto.randomUUID()),
      time: validIso(x.time) || new Date().toISOString(),
      level: ['info', 'warn', 'error'].includes(x.level) ? x.level : 'info',
      kind: text(x.kind).slice(0, 40) || 'system',
      text: text(x.text).slice(0, 500),
    }))
    : [];
  return {
    settings: normalizeSheetAutomationSettings(r.settings),
    pageCreateJobs: Array.isArray(r.pageCreateJobs) ? r.pageCreateJobs.slice(0, 2000).map(normalizePageCreateJob) : [],
    autoPostItems: Array.isArray(r.autoPostItems) ? r.autoPostItems.slice(0, 5000).map(normalizeAutoPostItem) : [],
    pausedAccounts,
    history,
  };
}

function isRowMarkedDone(statusText) {
  const s = text(statusText);
  if (!s) return false;
  return /^(?:✅|✔|🎉)/.test(s) || /^已创建|^已发布/.test(s);
}

function parseSheetRows(csvText, aliasMap) {
  const { parseDelimited } = require('./imports.cjs');
  const parsed = parseDelimited(String(csvText || ''));
  if (!parsed.length) return { headers: [], rows: [], error: '表格为空' };
  const headers = parsed.shift().values;
  const colMap = headers.map(h => {
    const nh = normHeader(h);
    if (!nh) return '';
    const hit = Object.entries(aliasMap).find(([, list]) => list.some(a => normHeader(a) === nh));
    return hit ? hit[0] : '';
  });
  const rows = [];
  for (const rowObj of parsed) {
    const item = {};
    colMap.forEach((field, idx) => {
      if (!field) return;
      const raw = rowObj.values[idx] ?? '';
      item[field] = (field === 'foreign' || field === 'zh' || field === 'bio') ? String(raw) : text(raw);
    });
    if (!Object.values(item).some(v => text(v))) continue;
    rows.push({ sheetRow: rowObj.record || rowObj.line, item });
  }
  return { headers, rows, error: '' };
}

function parseBoolFlag(raw, fallback) {
  const s = text(raw).toLowerCase();
  if (!s) return fallback;
  if (['1', 'true', '是', '开', '开启', 'on', 'yes', 'y', '√', '✓'].includes(s)) return true;
  if (['0', 'false', '否', '关', '关闭', 'off', 'no', 'n', '×', '✗'].includes(s)) return false;
  return fallback;
}

function parsePublishModeCell(raw, fallback = 'reels') {
  const s = normHeader(raw);
  if (!s) return fallback;
  if (['reels', 'reel', '6', '6reels', '短视频', 'reels短视频', 'reels视频'].includes(s)) return 'reels';
  if (['video', '4', '4视频帖', '视频', '视频帖', '视频贴', '普通视频', '专页视频'].includes(s)) return 'video';
  return fallback;
}

function parseScheduledTimeInZone(raw, timeZone = 'UTC') {
  const s = text(raw);
  if (!s) return '';
  // ISO string with explicit timezone (Z or +/-HH:MM)
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (!m) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  const [, yr, mo, da, hh = '09', mi = '00', ss = '00'] = m;
  const year = Number(yr), month = Number(mo), day = Number(da), hour = Number(hh), minute = Number(mi), second = Number(ss);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  // Iterative zoned wall-clock -> UTC conversion (handles DST reliably without external libs)
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const toPartsMs = ms => {
      const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
      const hr = parts.hour === 24 ? 0 : parts.hour;
      return Date.UTC(parts.year, parts.month - 1, parts.day, hr, parts.minute, parts.second);
    };
    let guess = utcGuess;
    for (let i = 0; i < 3; i++) {
      const diff = utcGuess - toPartsMs(guess);
      if (diff === 0) break;
      guess += diff;
    }
    return new Date(guess).toISOString();
  } catch {
    return new Date(utcGuess).toISOString();
  }
}

function formatStamp(timeZone = 'UTC', ms = Date.now()) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timeZone || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(ms)).replace(/\//g, '-');
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function dayKeyInZone(timeZone = 'UTC', ms = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function resolveAccountFromCell(rawQuery, accounts = []) {
  const q = text(rawQuery);
  if (!q) return null;
  const low = q.toLowerCase();
  const list = Array.isArray(accounts) ? accounts : [];
  return list.find(a => a && a.id === q)
    || list.find(a => a && a.fbid && String(a.fbid).trim() === q)
    || list.find(a => a && a.email && String(a.email).trim().toLowerCase() === low)
    || list.find(a => a && a.name && String(a.name).trim().toLowerCase() === low)
    || (() => {
      const hits = list.filter(a => a && (
        (a.name && a.name.toLowerCase().includes(low))
        || (a.note && a.note.toLowerCase().includes(low))
      ));
      return hits.length === 1 ? hits[0] : null;
    })();
}

function resolvePageFromCell(rawQuery, pages = []) {
  const q = text(rawQuery);
  if (!q) return null;
  const low = q.toLowerCase();
  const list = Array.isArray(pages) ? pages : [];
  const pk = /^https?:\/\//i.test(q) ? profileKey(q) : null;
  return list.find(p => p && (String(p.id) === q || (p.actingId && String(p.actingId) === q)))
    || (pk?.id ? list.find(p => p && (String(p.id) === pk.id || String(p.actingId || '') === pk.id || profileKey(p.url || '')?.id === pk.id)) : null)
    || (pk?.slug ? list.find(p => p && (String(p.slug || '').toLowerCase() === pk.slug || profileKey(p.url || '')?.slug === pk.slug)) : null)
    || list.find(p => p && (String(p.name || '').trim().toLowerCase() === low || String(p.fbName || '').trim().toLowerCase() === low))
    || null;
}

function pageCreateTemplateCSV() {
  const { toCSV } = require('./imports.cjs');
  return toCSV([PAGE_CREATE_TEMPLATE_SAMPLE], PAGE_CREATE_TEMPLATE_HEADERS);
}

function autoPostTemplateCSV() {
  const { toCSV } = require('./imports.cjs');
  return toCSV([AUTO_POST_TEMPLATE_SAMPLE], AUTO_POST_TEMPLATE_HEADERS);
}

// 自动给建页任务挑账号：优先未受限/未暂停/已验证、当前排队建页最少的母号（表格「所属账号」留空时用）。
function pickAutoAccount(full, auto, extraJobs = [], excludeIds = []) {
  const paused = auto?.pausedAccounts || {};
  const excluded = new Set((excludeIds || []).map(String));
  const eligible = (full?.accounts || []).filter(a => a
    && a.cooldown !== true
    && !['account_restricted', 'disabled', 'banned'].includes(String(a.status || ''))
    && !paused[a.id]
    && !excluded.has(String(a.id)));
  if (!eligible.length) return null;
  const load = new Map(eligible.map(a => [a.id, 0]));
  for (const j of [...(auto?.pageCreateJobs || []), ...extraJobs]) {
    if (load.has(j.accountId) && ['queued', 'running'].includes(j.status)) load.set(j.accountId, load.get(j.accountId) + 1);
  }
  eligible.sort((a, b) => (load.get(a.id) - load.get(b.id)) || ((b.status === 'verified' ? 1 : 0) - (a.status === 'verified' ? 1 : 0)));
  return eligible[0];
}

// 批量铺帖分配（纯函数，可单测）：
//   split：文件夹里每个视频只发一次，轮流分给各专页（适合“铺量”）；
//   same ：每个专页都发同样的前 K 个视频（适合“同内容对比各专页效果”，需要允许重复发布）。
function planFleet({ files = [], targets = [], perPage = 0, mode = 'split', startMs = Date.now(), staggerMinutes = 3 } = {}) {
  const N = targets.length;
  const per = clampInt(perPage, 0, 200, 0);
  const stagger = clampInt(staggerMinutes, 0, 240, 3) * 60000;
  const plan = targets.map((t, i) => ({ target: t, startMs: startMs + i * stagger, files: [] }));
  const warnings = [];
  if (!N) return { plan, warnings: ['请至少选择一个专页。'], total: 0 };
  if (!files.length) return { plan, warnings: ['文件夹里没有可用的视频（请确认已共享给服务账号邮箱）。'], total: 0 };
  if (mode === 'same') {
    const k = per > 0 ? Math.min(per, files.length) : Math.min(files.length, 20);
    if (per > files.length) warnings.push(`文件夹只有 ${files.length} 个视频，每个专页发 ${k} 个。`);
    for (const p of plan) p.files = files.slice(0, k);
  } else {
    const limit = per > 0 ? Math.min(files.length, N * per) : files.length;
    if (per > 0 && files.length < N * per) warnings.push(`视频不足：${N} 个专页 × 每个 ${per} 条需要 ${N * per} 个视频，实际只有 ${files.length} 个，将均分。`);
    files.slice(0, limit).forEach((f, i) => plan[i % N].files.push(f));
    if (limit < N) warnings.push(`视频（${limit}）比专页（${N}）少，有 ${N - limit} 个专页分不到视频。`);
  }
  return { plan, warnings, total: plan.reduce((n, p) => n + p.files.length, 0) };
}

function createSheetAutomation({
  store,
  domain,
  google,
  media,
  browser,
  scheduler,
  emit = () => {},
  logger = null,
  rankHealthyAccountsForPage,
  clock = () => Date.now(),
  tickIntervalMs = 15000,
  autoTick = true,
}) {
  let timer = null;
  let polling = false;
  let ticking = false;
  let flushing = false;
  let closed = false;
  let lastRegistryTryMs = 0;

  const logHistory = (level, kind, message) => {
    const clean = text(message).slice(0, 500);
    if (!clean) return;
    try {
      store.update('表格自动化日志', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        s.sheetAutomation.history.unshift({
          id: 'salog_' + crypto.randomUUID(),
          time: new Date(clock()).toISOString(),
          level,
          kind,
          text: clean,
        });
        s.sheetAutomation.history = s.sheetAutomation.history.slice(0, 200);
      });
    } catch {}
    if (level === 'error') logger?.error?.('sheet-automation:' + kind, clean);
    else if (level === 'warn') logger?.warn?.('sheet-automation:' + kind, clean);
    else logger?.info?.('sheet-automation:' + kind, clean);
  };

  function getAutoState() {
    const s = store.read();
    return { full: s, auto: normalizeSheetAutomationState(s.sheetAutomation) };
  }

  function countCreatedTodayForAccount(jobs, accountId, tz, nowMs) {
    const today = dayKeyInZone(tz, nowMs);
    return jobs.filter(j =>
      j.accountId === accountId
      && (j.status === 'succeeded' || j.status === 'running')
      && dayKeyInZone(tz, Date.parse(j.finishedAt || j.startedAt || j.updatedAt || '')) === today
    ).length;
  }

  function lastCreateTimeForAccount(jobs, accountId) {
    let latest = 0;
    for (const j of jobs) {
      if (j.accountId !== accountId) continue;
      if (!['succeeded', 'running'].includes(j.status)) continue;
      const t = Date.parse(j.finishedAt || j.startedAt || '');
      if (Number.isFinite(t) && t > latest) latest = t;
    }
    return latest;
  }

  async function flushPendingWritebacks() {
    if (flushing || closed) return { ok: true, updatedRows: 0 };
    const { full, auto } = getAutoState();
    if (!auto.settings.autoWriteback) return { ok: true, skipped: true, updatedRows: 0 };
    const tz = full.settings?.timezone || 'UTC';
    const stamp = formatStamp(tz, clock());

    const byPageSheet = new Map();
    for (const j of auto.pageCreateJobs) {
      if (j.writebackStatus !== 'pending' || !j.sheetUrl || !(j.sheetRow >= 2)) continue;
          const acc = full.accounts.find(a => a.id === j.accountId);
      const ownerLabel = acc ? (acc.name || acc.email || acc.id) : (j.accountLabel || '');
      let statusText = '';
      if (j.status === 'succeeded') statusText = `✅ 已创建 ${formatStamp(tz, Date.parse(j.finishedAt || '') || clock())}${j.avatarUploaded ? ' · 头像已传' : ''}${j.coverUploaded ? ' · 封面已传' : ''}`;
      else if (j.status === 'paused') statusText = `⏸ 已暂停 ${stamp} · ${j.error || '请人工确认后恢复'}`;
      else if (j.status === 'failed') statusText = `❌ 建页失败 ${stamp} · ${j.error || '未知错误'}`;
      else if (j.status === 'running') statusText = `⏳ 正在建页 ${stamp}`;
      else if (j.status === 'queued') statusText = `📋 已入队等待建页 ${stamp}`;
      else if (j.status === 'canceled') statusText = `🚫 已取消 ${stamp}`;
      const list = byPageSheet.get(j.sheetUrl) || [];
      list.push({
        jobId: j.id,
        row: j.sheetRow,
        values: {
          ...(j.pageId ? { pageId: j.pageId } : {}),
          ...(j.pageUrl ? { pageUrl: j.pageUrl } : {}),
          ...(ownerLabel ? { ownerAccount: ownerLabel } : {}),
          // 所属账号留空 / 中途换过号 的行：把实际建页的账号填回「所属账号」，并给出账号链接
          ...((j.autoAssigned || (j.failedAccounts || []).length) && ownerLabel ? { account: ownerLabel } : {}),
          ...(acc && accountLinkOf(acc) ? { ownerAccountUrl: accountLinkOf(acc) } : {}),
          status: statusText,
        },
      });
      byPageSheet.set(j.sheetUrl, list);
    }

    const byPostSheet = new Map();
    for (const item of auto.autoPostItems) {
      if (item.writebackStatus !== 'pending' || !item.sheetUrl || !(item.sheetRow >= 2)) continue;
      let statusText = '';
      if (item.status === 'posted') statusText = `✅ 已发布 ${formatStamp(tz, Date.parse(item.publishedAt || '') || clock())}`;
      else if (item.status === 'scheduled') statusText = `📅 已排帖待发布 ${stamp}`;
      else if (item.status === 'waiting_page') statusText = `⏳ 等待专页「${item.targetPageQuery || item.pageName}」创建完成`;
      else if (item.status === 'needs_review') statusText = `⚠️ 待核查链接 ${stamp}${item.error ? ' · ' + item.error.slice(0, 120) : ''}`;
      else if (item.status === 'paused') statusText = `⏸ 已暂停 ${stamp}${item.error ? ' · ' + item.error.slice(0, 120) : ''}`;
      else if (item.status === 'failed') statusText = `❌ 失败 ${stamp} · ${item.error || '未知错误'}`;
      else if (item.status === 'canceled') statusText = `🚫 已取消 ${stamp}`;
      else statusText = `📋 已入队 ${stamp}`;
      const list = byPostSheet.get(item.sheetUrl) || [];
      list.push({
        itemId: item.id,
        row: item.sheetRow,
        values: {
          ...(item.accountName ? { account: item.accountName } : {}),
          status: statusText,
          ...(item.link ? { link: item.link } : {}),
        },
      });
      byPostSheet.set(item.sheetUrl, list);
    }

    // 登记表：每建好一个专页记一行（专页 + 有权限的账号 + 账号链接），方便你对账
    const registryUrl = auto.settings.registrySheetUrl;
    const registryJobs = registryUrl
      ? auto.pageCreateJobs.filter(j => j.status === 'succeeded' && j.registryStatus === 'pending' && !j.sheetUrl && j.pageId)
      : [];

    if (!byPageSheet.size && !byPostSheet.size && !registryJobs.length) return { ok: true, updatedRows: 0 };

    flushing = true;
    let totalUpdated = 0;
    try {
      if (registryJobs.length) {
        const rows = registryJobs.map(j => {
          const acc = full.accounts.find(a => a.id === j.accountId);
          return {
            pageName: j.name, pageId: j.pageId, pageUrl: j.pageUrl,
            accountName: acc ? (acc.name || acc.email || acc.id) : j.accountLabel,
            accountUrl: acc ? accountLinkOf(acc) : '',
            accountLogin: acc?.email || '',
            accountFbId: acc?.fbid || '',
            createdAt: formatStamp(tz, Date.parse(j.finishedAt || '') || clock()),
            batchTag: j.batchTag || '',
          };
        });
        const reg = await google.appendSheetRows(registryUrl, { columns: REGISTRY_COLUMNS, rows });
        const ids = new Set(registryJobs.map(j => j.id));
        store.update('登记新建专页到表格', s => {
          s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
          for (const j of s.sheetAutomation.pageCreateJobs) {
            if (!ids.has(j.id)) continue;
            j.registryStatus = reg.ok ? 'done' : 'pending';
            j.registryError = reg.ok ? '' : text(reg.message).slice(0, 280);
          }
        });
        if (reg.ok) { totalUpdated += rows.length; logHistory('info', 'registry', `已把 ${rows.length} 个新建专页登记到表格（专页 + 有权限的账号 + 账号链接）`); }
        else logHistory('warn', 'registry', `登记表格待重试：${reg.message}`);
      }

      for (const [sheetUrl, entries] of byPageSheet.entries()) {
        const res = await google.writeSheetColumns(sheetUrl, {
          columns: PAGE_CREATE_WRITEBACK_COLUMNS,
          rows: entries.map(e => ({ row: e.row, values: e.values })),
        });
        const ids = new Set(entries.map(e => e.jobId));
        store.update('回填建专页表格结果', s => {
          s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
          for (const j of s.sheetAutomation.pageCreateJobs) {
            if (!ids.has(j.id)) continue;
            if (res.ok) {
              j.writebackStatus = 'done';
              j.writebackError = '';
              j.writebackAt = new Date(clock()).toISOString();
            } else {
              j.writebackStatus = 'pending';
              j.writebackError = text(res.message).slice(0, 280);
            }
          }
        });
        if (res.ok) {
          totalUpdated += entries.length;
          logHistory('info', 'writeback', `已回填「排队建专页」表格 ${entries.length} 行`);
        } else {
          logHistory('warn', 'writeback', `「排队建专页」回填待重试：${res.message}`);
        }
      }

      for (const [sheetUrl, entries] of byPostSheet.entries()) {
        const res = await google.writeSheetColumns(sheetUrl, {
          columns: AUTO_POST_WRITEBACK_COLUMNS,
          rows: entries.map(e => ({ row: e.row, values: e.values })),
        });
        const ids = new Set(entries.map(e => e.itemId));
        store.update('回填自动发帖表格结果', s => {
          s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
          for (const it of s.sheetAutomation.autoPostItems) {
            if (!ids.has(it.id)) continue;
            if (res.ok) {
              it.writebackStatus = 'done';
              it.writebackError = '';
              it.writebackAt = new Date(clock()).toISOString();
            } else {
              it.writebackStatus = 'pending';
              it.writebackError = text(res.message).slice(0, 280);
            }
          }
        });
        if (res.ok) {
          totalUpdated += entries.length;
          logHistory('info', 'writeback', `已回填「自动发帖任务」表格 ${entries.length} 行`);
        } else {
          logHistory('warn', 'writeback', `「自动发帖任务」回填待重试：${res.message}`);
        }
      }
      emit();
      return { ok: true, updatedRows: totalUpdated };
    } finally {
      flushing = false;
    }
  }

  // 把已完成或状态变化的主排帖 job 同步回 autoPostItems，并标记待回填表格
  function syncJobOutcomes() {
    const { full, auto } = getAutoState();
    let changed = 0;
    const updates = [];
    for (const item of auto.autoPostItems) {
      if (!item.jobId) continue;
      const job = full.jobs.find(j => j.id === item.jobId);
      const rec = full.records.find(r => r.contentSnapshot?.jobId === item.jobId && r.link)
        || (item.pageId && item.postId ? full.records.find(r => r.page === item.pageId && r.post === item.postId && r.target === '@page' && r.link) : null);
      const liveLink = text(rec?.link || job?.link || '');
      const liveAccId = text(rec?.account || job?.account || item.accountId);
      const liveAcc = full.accounts.find(a => a.id === liveAccId);
      const liveAccName = liveAcc ? (liveAcc.name || liveAcc.email || liveAcc.id) : item.accountName;

      let nextStatus = item.status;
      let nextError = item.error;
      let nextPublishedAt = item.publishedAt;
      const liveJobStatus = job?.status || (rec ? 'posted' : '');

      if (liveLink && (liveJobStatus === 'posted' || rec)) {
        nextStatus = 'posted';
        nextError = '';
        nextPublishedAt = rec?.published || job?.publishedAt || item.publishedAt || new Date(clock()).toISOString();
      } else if (liveJobStatus === 'needs_review' || liveJobStatus === 'awaiting_review') {
        nextStatus = 'needs_review';
        nextError = text(job?.error || '已提交发布，待核查链接');
      } else if (liveJobStatus === 'failed') {
        nextStatus = 'failed';
        nextError = text(job?.error || '发布失败');
      } else if (liveJobStatus === 'paused') {
        nextStatus = 'paused';
        nextError = text(job?.error || '任务已暂停');
      } else if (liveJobStatus === 'canceled') {
        nextStatus = 'canceled';
        nextError = text(job?.error || '');
      } else if (['armed', 'queued', 'waiting_interval', 'running', 'rechecking'].includes(liveJobStatus)) {
        nextStatus = 'scheduled';
        nextError = '';
      }

      if (nextStatus !== item.status || liveLink !== item.link || nextError !== item.error || liveAccName !== item.accountName) {
        updates.push({ id: item.id, nextStatus, nextError, liveLink, liveAccId, liveAccName, nextPublishedAt, liveJobStatus });
      }
    }
    if (updates.length) {
      store.update('同步表格自动发帖结果', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        for (const u of updates) {
          const it = s.sheetAutomation.autoPostItems.find(x => x.id === u.id);
          if (!it) continue;
          it.status = u.nextStatus;
          it.error = u.nextError.slice(0, 400);
          if (u.liveLink) it.link = u.liveLink;
          if (u.liveAccId) it.accountId = u.liveAccId;
          if (u.liveAccName) it.accountName = u.liveAccName;
          if (u.nextPublishedAt) it.publishedAt = u.nextPublishedAt;
          it.lastSyncedJobStatus = u.liveJobStatus;
          it.updatedAt = new Date(clock()).toISOString();
          if (['posted', 'needs_review', 'failed', 'paused', 'canceled'].includes(u.nextStatus)) {
            it.writebackStatus = 'pending';
          }
          changed++;
        }
      });
      emit();
    }
    return changed;
  }

  // 把表 2 中等待专页创建完成或刚入队的行尝试真正建帖 + 同步视频 + 排帖
  async function processAutoPostItem(itemId) {
    const { full, auto } = getAutoState();
    const item = auto.autoPostItems.find(x => x.id === itemId);
    if (!item || !['waiting_page', 'queued'].includes(item.status) || item.jobId) return { ok: false, skipped: true };

    const page = (item.pageId ? full.pages.find(p => p.id === item.pageId) : null)
      || resolvePageFromCell(item.targetPageQuery, full.pages);
    if (!page) {
      // 检查表 1 是否正在排队/创建这个同名专页
      const pendingCreate = auto.pageCreateJobs.find(j =>
        ['queued', 'running'].includes(j.status)
        && j.name && j.name.trim().toLowerCase() === item.targetPageQuery.trim().toLowerCase()
      );
      if (pendingCreate) {
        if (item.status !== 'waiting_page') {
          store.update('表格发帖等待专页创建', s => {
            const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
            if (it) { it.status = 'waiting_page'; it.error = ''; it.writebackStatus = 'pending'; it.updatedAt = new Date(clock()).toISOString(); }
          });
        }
        return { ok: true, waiting: true };
      }
      const failedCreate = auto.pageCreateJobs.find(j =>
        ['paused', 'failed'].includes(j.status)
        && j.name && j.name.trim().toLowerCase() === item.targetPageQuery.trim().toLowerCase()
      );
      if (failedCreate) {
        const waitMsg = `专页「${item.targetPageQuery}」建页${failedCreate.status === 'paused' ? '已暂停' : '失败'}（${failedCreate.error || '请到建专页队列处理'}），处理并重试建页后会自动继续发帖`;
        if (item.status !== 'waiting_page' || item.error !== waitMsg) {
          store.update('发帖等待专页建页恢复', s => {
            const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
            if (it) { it.status = 'waiting_page'; it.error = waitMsg.slice(0, 400); it.writebackStatus = 'pending'; it.updatedAt = new Date(clock()).toISOString(); }
          });
        }
        return { ok: true, waiting: true };
      }
      store.update('表格发帖未找到目标专页', s => {
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
        if (it) {
          it.status = 'failed';
          it.error = `未找到目标专页「${item.targetPageQuery}」，请先在建专页表中创建或导入该专页`;
          it.writebackStatus = 'pending';
          it.updatedAt = new Date(clock()).toISOString();
        }
      });
      return { ok: false, error: 'page-not-found' };
    }

    // 自动根据软件内的专页权限绑定选出健康账号链！
    let ranked = typeof rankHealthyAccountsForPage === 'function'
      ? rankHealthyAccountsForPage(page.id, full)
      : [];
    if (!ranked.length) {
      // 回退：检查全部绑定账号（即使状态尚未 verified，只要不在冷却/封禁中）
      const boundIds = [...new Set(full.bindings.filter(b => String(b.page) === String(page.id) && b.account).map(b => String(b.account)))];
      ranked = boundIds
        .map(aid => full.accounts.find(a => a.id === aid))
        .filter(a => a && a.cooldown !== true && !['account_restricted', 'disabled', 'banned'].includes(String(a.status || '')));
    }
    // 如果表格里手工填了指定执行账号且该账号也绑定了这个专页，优先排在第一位
    if (item.accountId && ranked.some(a => a.id === item.accountId)) {
      ranked = [ranked.find(a => a.id === item.accountId), ...ranked.filter(a => a.id !== item.accountId)];
    }

    if (!ranked.length) {
      store.update('表格发帖缺少可用授权账号', s => {
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
        if (it) {
          it.pageId = page.id;
          it.pageName = page.name;
          it.status = 'failed';
          it.error = `专页「${page.name}」暂无可用的健康绑定账号，请检查账号绑定与状态`;
          it.writebackStatus = 'pending';
          it.updatedAt = new Date(clock()).toISOString();
        }
      });
      return { ok: false, error: 'no-bound-account' };
    }

    const accountIds = ranked.map(a => a.id);
    const primaryAcc = ranked[0];
    const tz = full.settings?.timezone || 'UTC';
    let scheduledIso = '';
    if (item.scheduledTimeInput) {
      scheduledIso = parseScheduledTimeInZone(item.scheduledTimeInput, tz);
      if (!scheduledIso) {
        store.update('表格发帖时间格式错误', s => {
          const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
          if (it) {
            it.status = 'failed';
            it.error = `发布时间格式无法识别：「${item.scheduledTimeInput}」（建议如 2026-12-28 19:30）`;
            it.writebackStatus = 'pending';
            it.updatedAt = new Date(clock()).toISOString();
          }
        });
        return { ok: false, error: 'invalid-time' };
      }
    } else {
      scheduledIso = new Date(clock() + 30000).toISOString();
    }

    try {
      // 1. 写入或复用帖文库条目（保证与现有帖文库和发布记录完全兼容）
      const postInput = {
        group: item.group || '表格自动发布',
        foreign: item.caption || '',
        zh: item.zh || '',
        drive: item.driveUrl,
        cover: item.coverUrl || '',
        publishMode: item.publishMode === 'video' ? 'video' : 'reels',
        fbAiLabel: item.fbAiLabel === true,
        whatsappButton: item.whatsappButton === true,
        note: item.note || `来自自动发帖表格第 ${item.sheetRow} 行`,
      };
      const presetPost = item.postId ? full.posts.find(p => p.id === item.postId) : null;
      const [savedPost] = presetPost ? [presetPost] : domain.importEntities('posts', [postInput]);
      if (!savedPost?.id) throw new Error('未能创建帖文库条目');

      // 2. 尝试预同步视频与封面到本地缓存（失败不阻塞，发布前仍会自动兜底同步）
      if (!item.fleetId && media && typeof media.ensurePost === 'function') {
        try { await media.ensurePost(savedPost.id); } catch (syncErr) {
          logger?.warn?.('表格自动发帖预缓存素材警告', JSON.stringify({ itemId, postId: savedPost.id, error: String(syncErr?.message || syncErr).slice(0, 200) }));
        }
      }

      // 3. 创建专页排帖任务（自动使用已解析的有权限账号链 + 安全专页间隔）
      const createdJobs = domain.createJobs({
        entries: [{
          post: savedPost.id,
          page: page.id,
          target: '@page',
          account: primaryAcc.id,
          accounts: accountIds,
          ...(item.allowRepeat ? { allowRepeat: true } : {}),
        }],
        startAt: scheduledIso,
        mode: 'automatic',
      });
      const createdJob = createdJobs?.[0];
      if (!createdJob?.id) throw new Error('未能生成排帖任务');

      store.update('表格自动发帖已入队排帖', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
        if (!it) return;
        it.pageId = page.id;
        it.pageName = page.name;
        it.accountId = primaryAcc.id;
        it.accountName = primaryAcc.name || primaryAcc.email || primaryAcc.id;
        it.postId = savedPost.id;
        it.jobId = createdJob.id;
        it.status = 'scheduled';
        it.error = '';
        it.lastSyncedJobStatus = createdJob.status;
        it.writebackStatus = 'pending';
        it.updatedAt = new Date(clock()).toISOString();
      });
      logHistory('info', 'auto-post', `表 2 第 ${item.sheetRow} 行已自动排帖：专页「${page.name}」← 账号「${primaryAcc.name || primaryAcc.id}」（${item.publishMode === 'video' ? '视频帖' : 'Reels'}）`);
      if (scheduler && typeof scheduler.tick === 'function') {
        setImmediate(() => { scheduler.tick().catch(() => {}); });
      }
      emit();
      return { ok: true, jobId: createdJob.id, postId: savedPost.id };
    } catch (err) {
      const msg = String(err?.message || err || '自动排帖失败').slice(0, 320);
      store.update('表格自动发帖排帖失败', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === itemId);
        if (!it) return;
        it.pageId = page.id;
        it.pageName = page.name;
        it.accountId = primaryAcc.id;
        it.accountName = primaryAcc.name || primaryAcc.id;
        it.status = 'failed';
        it.error = msg;
        it.writebackStatus = 'pending';
        it.updatedAt = new Date(clock()).toISOString();
      });
      logHistory('error', 'auto-post', `表 2 第 ${item.sheetRow} 行排帖失败（专页「${page.name}」）：${msg}`);
      emit();
      return { ok: false, error: msg };
    }
  }

  // 扫描并入队表 1「排队建专页」的新行
  async function scanPageCreateSheet(sheetUrl) {
    const { full, auto } = getAutoState();
    const res = await google.sheetCSVWithMeta(sheetUrl);
    const parsed = parseSheetRows(res.text, PAGE_CREATE_ALIASES);
    if (parsed.error) return { ok: false, added: 0, skipped: 0, errors: 1, message: parsed.error };
    let added = 0, skipped = 0, errored = 0;
    const toAdd = [];

    for (const row of parsed.rows) {
      const { sheetRow, item } = row;
      // 跳过已经标记完成或已有数字专页 ID 的行
      if (isRowMarkedDone(item.status) || /^\d{5,30}$/.test(text(item.pageId))) {
        skipped++;
        continue;
      }
      const existing = auto.pageCreateJobs.find(j => j.sheetUrl === sheetUrl && j.sheetRow === sheetRow);
      if (existing && ['queued', 'running', 'succeeded'].includes(existing.status)) {
        skipped++;
        continue;
      }
      // 若之前失败但用户尚未修改行内容/未手动重试，不重复刷同一行失败写回
      const name = text(item.name);
      const accountCell = text(item.account || item.ownerAccount);
      const rowKey = `${sheetUrl}#R${sheetRow}:${name}:${accountCell}`;
      if (existing && existing.rowKey === rowKey && ['failed', 'paused', 'canceled'].includes(existing.status)) {
        skipped++;
        continue;
      }

      if (!name) {
        toAdd.push(normalizePageCreateJob({
          sheetUrl, sheetRow, rowKey,
          accountLabel: accountCell,
          name: '',
          status: 'failed',
          error: '缺少「专页名称」列内容',
          writebackStatus: 'pending',
        }));
        errored++;
        continue;
      }
      const acc = accountCell ? resolveAccountFromCell(accountCell, full.accounts) : pickAutoAccount(full, auto, toAdd);
      if (!acc) {
        toAdd.push(normalizePageCreateJob({
          sheetUrl, sheetRow, rowKey,
          accountLabel: accountCell,
          name,
          category: text(item.category),
          bio: text(item.bio),
          avatarUrl: sanitizeHttpOrDrive(item.avatarUrl),
          coverUrl: sanitizeHttpOrDrive(item.coverUrl),
          note: text(item.note),
          status: 'failed',
          error: accountCell ? `未在软件账号管理中找到所属账号「${accountCell}」` : '软件里暂无可用账号（均未登录验证、受限或已暂停建页），请先登录账号',
          writebackStatus: 'pending',
        }));
        errored++;
        continue;
      }

      toAdd.push(normalizePageCreateJob({
        sheetUrl, sheetRow, rowKey,
        accountId: acc.id,
        autoAssigned: !accountCell,
        accountLabel: acc.name || acc.email || acc.id,
        name,
        category: text(item.category),
        bio: text(item.bio),
        avatarUrl: sanitizeHttpOrDrive(item.avatarUrl),
        coverUrl: sanitizeHttpOrDrive(item.coverUrl),
        note: text(item.note),
        status: 'queued',
        error: '',
        writebackStatus: 'pending',
      }));
      added++;
    }

    if (toAdd.length) {
      store.update('同步建专页表格新任务', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        for (const job of toAdd) {
          const idx = s.sheetAutomation.pageCreateJobs.findIndex(x => x.sheetUrl === job.sheetUrl && x.sheetRow === job.sheetRow);
          if (idx >= 0) s.sheetAutomation.pageCreateJobs[idx] = job;
          else s.sheetAutomation.pageCreateJobs.push(job);
        }
      });
      if (added) logHistory('info', 'page-create', `从「排队建专页」表格读取到 ${added} 个新待建专页任务`);
    }
    return { ok: true, added, skipped, errors: errored, via: res.via, warning: res.warning || '' };
  }

  // 扫描并入队表 2「自动发帖任务」的新行
  async function scanAutoPostSheet(sheetUrl) {
    const { full, auto } = getAutoState();
    const res = await google.sheetCSVWithMeta(sheetUrl);
    const parsed = parseSheetRows(res.text, AUTO_POST_ALIASES);
    if (parsed.error) return { ok: false, added: 0, skipped: 0, errors: 1, message: parsed.error };
    let added = 0, skipped = 0, errored = 0;
    const toAdd = [];

    for (const row of parsed.rows) {
      const { sheetRow, item } = row;
      // 跳过已发布或已有真实 FB 帖文链接的行
      if (isRowMarkedDone(item.status) || /facebook\.com\/.*(?:posts|reels?|videos|permalink)|fb\.watch\//i.test(text(item.link))) {
        skipped++;
        continue;
      }
      const existing = auto.autoPostItems.find(x => x.sheetUrl === sheetUrl && x.sheetRow === sheetRow);
      if (existing && ['waiting_page', 'queued', 'scheduled', 'posted', 'needs_review'].includes(existing.status)) {
        skipped++;
        continue;
      }
      const targetPageQuery = text(item.targetPage);
      const driveUrl = sanitizeHttpOrDrive(item.drive);
      const rowKey = `${sheetUrl}#R${sheetRow}:${targetPageQuery}:${driveUrl}:${text(item.scheduledTime)}`;
      if (existing && existing.rowKey === rowKey && ['failed', 'paused', 'canceled'].includes(existing.status)) {
        skipped++;
        continue;
      }

      if (!targetPageQuery || !driveUrl) {
        toAdd.push(normalizeAutoPostItem({
          sheetUrl, sheetRow, rowKey,
          targetPageQuery,
          driveUrl,
          status: 'failed',
          error: !targetPageQuery ? '缺少「目标专页」' : '缺少有效的 Google Drive「视频链接」',
          writebackStatus: 'pending',
        }));
        errored++;
        continue;
      }

      const explicitAcc = item.account ? resolveAccountFromCell(item.account, full.accounts) : null;
      toAdd.push(normalizeAutoPostItem({
        sheetUrl, sheetRow, rowKey,
        targetPageQuery,
        accountId: explicitAcc?.id || '',
        accountName: explicitAcc ? (explicitAcc.name || explicitAcc.email || explicitAcc.id) : '',
        driveUrl,
        coverUrl: sanitizeHttpOrDrive(item.cover),
        caption: String(item.foreign ?? ''),
        zh: String(item.zh ?? ''),
        publishMode: parsePublishModeCell(item.publishMode, auto.settings.defaultPostMode),
        fbAiLabel: parseBoolFlag(item.fbAiLabel, auto.settings.defaultFbAiLabel),
        whatsappButton: parseBoolFlag(item.whatsappButton, false),
        scheduledTimeInput: text(item.scheduledTime),
        group: text(item.group),
        note: text(item.note),
        status: 'queued',
        error: '',
        writebackStatus: '',
      }));
      added++;
    }

    if (toAdd.length) {
      store.update('同步自动发帖表格新任务', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        for (const it of toAdd) {
          const idx = s.sheetAutomation.autoPostItems.findIndex(x => x.sheetUrl === it.sheetUrl && x.sheetRow === it.sheetRow);
          if (idx >= 0) s.sheetAutomation.autoPostItems[idx] = it;
          else s.sheetAutomation.autoPostItems.push(it);
        }
      });
      if (added) logHistory('info', 'auto-post', `从「自动发帖任务」表格读取到 ${added} 条新视频发帖行`);
    }
    return { ok: true, added, skipped, errors: errored, via: res.via, warning: res.warning || '' };
  }

  // 派发可执行的一批排队建专页任务（严格遵守单账号每日上限 + 冷却间隔 + 暂停账号隔离）
  function dispatchDuePageCreateJobs() {
    if (closed || !browser || typeof browser.createFacebookPage !== 'function') return 0;
    const { full, auto } = getAutoState();
    const tz = full.settings?.timezone || 'UTC';
    const nowMs = clock();
    const dailyLimit = auto.settings.pageCreateDailyLimitPerAccount;
    const intervalMs = auto.settings.pageCreateIntervalMinutes * 60000;
    let dispatched = 0;

    // 每个账号同一时间最多运行 1 个建页任务
    const runningByAccount = new Set(auto.pageCreateJobs.filter(j => j.status === 'running').map(j => j.accountId));
    const queuedJobs = auto.pageCreateJobs.filter(j => j.status === 'queued');

    for (const job of queuedJobs) {
      if (!job.accountId || runningByAccount.has(job.accountId)) continue;
      if (job.retryAfter && Date.parse(job.retryAfter) > nowMs) continue;
      if (auto.pausedAccounts[job.accountId]) continue;

      const acc = full.accounts.find(a => a.id === job.accountId);
      if (!acc) {
        store.update('建专页账号已删除', s => {
          const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === job.id);
          if (j) { j.status = 'failed'; j.error = '对应母号在账号管理中已不存在'; j.writebackStatus = 'pending'; }
        });
        continue;
      }
      if (acc.cooldown === true || ['account_restricted', 'disabled', 'banned'].includes(String(acc.status || ''))) {
        continue;
      }

      const todayCount = countCreatedTodayForAccount(auto.pageCreateJobs, job.accountId, tz, nowMs);
      if (todayCount >= dailyLimit) continue;

      const lastAt = lastCreateTimeForAccount(auto.pageCreateJobs, job.accountId);
      if (lastAt && nowMs - lastAt < intervalMs) continue;

      try {
        const res = browser.createFacebookPage(job.accountId, {
          createJobId: job.id,
          name: job.name,
          category: job.category,
          bio: job.bio,
          avatarUrl: job.avatarUrl,
          coverUrl: job.coverUrl,
        });
        runningByAccount.add(job.accountId);
        store.update('启动排队建专页任务', s => {
          s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
          const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === job.id);
          if (j) {
            j.status = 'running';
            j.taskId = res?.taskId || '';
            j.startedAt = new Date(nowMs).toISOString();
            j.updatedAt = new Date(nowMs).toISOString();
            j.error = '';
          }
        });
        logHistory('info', 'page-create', `已启动建专页：「${job.name}」（母号：${acc.name || acc.id}）`);
        dispatched++;
      } catch (err) {
        const msg = String(err?.message || err || '无法启动建页任务').slice(0, 300);
        store.update('启动建专页任务失败', s => {
          const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === job.id);
          if (j) { j.status = 'failed'; j.error = msg; j.writebackStatus = 'pending'; j.updatedAt = new Date(nowMs).toISOString(); }
        });
      }
    }
    if (dispatched) emit();
    return dispatched;
  }

  // 当 browser.cjs 完成 create-page / publish / recheck-link 任务时实时回调！
  async function onBrowserTaskDone(task) {
    if (closed || !task) return;
    if (task.type === 'create-page' && task.createJobId) {
      const { full, auto } = getAutoState();
      const job = auto.pageCreateJobs.find(j => j.id === task.createJobId);
      if (!job) return;
      const res = task.pageCreateResult || task.results?.[0] || null;
      const nowIso = new Date(clock()).toISOString();

      if (res?.ok && /^\d{5,30}$/.test(String(res.pageId || ''))) {
        const pageId = String(res.pageId).trim();
        const pageUrl = String(res.pageUrl || `https://www.facebook.com/profile.php?id=${pageId}`).trim();
        const actingId = String(res.actingId || pageId).trim();
        const fbName = String(res.fbName || job.name).trim();

        // 1. 自动把新建专页写入「专页管理」，并自动绑定该母号的发布管理权限！
        if (auto.settings.autoBindCreatedPage !== false) {
          store.update('自动入库新建专页并绑定母号权限', s => {
            const existsIdx = s.pages.findIndex(p => String(p.id) === pageId);
            const pageRow = {
              ...(existsIdx >= 0 ? s.pages[existsIdx] : {}),
              id: pageId,
              name: job.name || fbName,
              fbName,
              url: pageUrl,
              actingId,
              ...(res.avatarMediaId ? { avatarMedia: res.avatarMediaId } : {}),
              createdByAccount: job.accountId,
              ...(job.batchTag ? { batchTag: job.batchTag } : {}),
              createdAt: existsIdx >= 0 ? (s.pages[existsIdx].createdAt || nowIso) : nowIso,
            };
            if (existsIdx >= 0) s.pages[existsIdx] = pageRow;
            else s.pages.push(pageRow);

            const hasBinding = s.bindings.some(b => String(b.page) === pageId && String(b.account) === String(job.accountId));
            if (!hasBinding && s.accounts.some(a => a.id === job.accountId)) {
              s.bindings.push({ page: pageId, account: job.accountId, identity: pageRow.name });
            }
          });
        }

        // 2. 更新建页队列状态并标记排队回填表 1
        store.update('建专页成功待回填表格', s => {
          s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
          const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === job.id);
          if (!j) return;
          j.status = 'succeeded';
          j.pageId = pageId;
          j.actingId = actingId;
          j.pageUrl = pageUrl;
          j.avatarMediaId = res.avatarMediaId || '';
          j.avatarUploaded = res.avatarUploaded === true;
          j.coverUploaded = res.coverUploaded === true;
          j.error = '';
          j.finishedAt = nowIso;
          j.updatedAt = nowIso;
          j.writebackStatus = 'pending';
          j.registryStatus = (!j.sheetUrl && auto.settings.registrySheetUrl) ? 'pending' : j.registryStatus;
        });
        logHistory('info', 'page-create', `专页「${job.name}」创建成功（ID：${pageId}），已自动绑定账号「${job.accountLabel}」并排队回填表格`);
        emit();

        // 3. 立即唤醒表 2 中正在等待这个专页创建的视频发帖行！
        const waitingItems = getAutoState().auto.autoPostItems.filter(it =>
          it.status === 'waiting_page' && it.targetPageQuery.trim().toLowerCase() === job.name.trim().toLowerCase()
        );
        for (const wi of waitingItems) {
          await processAutoPostItem(wi.id).catch(() => {});
        }
        await flushPendingWritebacks().catch(() => {});
        return;
      }

      // 失败 / 限流 / 需人工验证处理
      const errMsg = text(res?.message || task.message || '建页未完成').slice(0, 320);
      const isRateLimited = res?.rateLimited === true;
      const isNeedsManual = res?.needsManual === true || task.status === 'needs_user';
      const nextStatus = (isRateLimited || isNeedsManual) ? 'paused' : 'failed';
      // V8.1.69: 页面没选上类别 / 按钮点不动 / 表单没找到 —— 这类问题 Facebook 还没真正建出专页，
      // 自动换个方式再试（最多 2 次，隔 3 分钟），不用人工一个个点重试。
      const retryable = !isRateLimited && !isNeedsManual
        && ['category-not-selected', 'create-button-unavailable', 'form-not-found'].includes(text(res?.code))
        && (Number(job.attempts) || 0) < 2;
      const retryAfterIso = new Date(clock() + 3 * 60000).toISOString();
      // V8.1.70: Facebook 说“你目前无法创建公共主页 / 创建过多 / 要验证”—— 这是账号的问题，不是专页名的问题：
      // 暂停这个账号，并自动换同一批里别的可用账号重试（失败过的账号不会再被选回来）。
      let altAcc = null;
      if ((isRateLimited || (isNeedsManual && text(res?.code) !== 'page-id-not-captured')) && job.accountId) {
        const allowed = (job.poolAccountIds || []).length ? new Set(job.poolAccountIds) : null;
        const pool = { ...full, accounts: allowed ? full.accounts.filter(a => allowed.has(a.id)) : full.accounts };
        altAcc = pickAutoAccount(pool, auto, [], [...(job.failedAccounts || []), job.accountId]);
      }
      const oldAccLabel = job.accountLabel || job.accountId;

      store.update('记录建专页异常状态', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === job.id);
        if (j) {
          if (altAcc) {
            j.status = 'queued';
            j.failedAccounts = [...new Set([...(j.failedAccounts || []), job.accountId])];
            j.accountId = altAcc.id;
            j.accountLabel = altAcc.name || altAcc.email || altAcc.id;
            j.retryAfter = '';
            j.rateLimited = false;
            j.needsManual = false;
            j.error = `账号「${oldAccLabel}」被 Facebook 限制建页（${errMsg.slice(0, 80)}），已自动换账号「${j.accountLabel}」重试`.slice(0, 400);
            j.updatedAt = nowIso;
          } else if (retryable) {
            j.status = 'queued';
            j.attempts = (Number(j.attempts) || 0) + 1;
            j.retryAfter = retryAfterIso;
            j.error = `${errMsg}（已自动安排第 ${j.attempts} 次重试，约 3 分钟后）`.slice(0, 400);
            j.updatedAt = nowIso;
          } else {
            j.status = nextStatus;
            j.rateLimited = isRateLimited;
            j.needsManual = isNeedsManual;
            j.error = (isRateLimited || isNeedsManual) ? `${errMsg}（没有其他可用账号可以换，已暂停）`.slice(0, 400) : errMsg;
            j.finishedAt = nowIso;
            j.updatedAt = nowIso;
            j.writebackStatus = 'pending';
          }
        }
        if ((altAcc || !retryable) && (isRateLimited || isNeedsManual) && job.accountId) {
          s.sheetAutomation.pausedAccounts[job.accountId] = {
            reason: errMsg,
            code: text(res?.code || (isRateLimited ? 'too-many-pages' : 'verification-required')),
            at: nowIso,
          };
        }
      });
      logHistory(altAcc || retryable || isRateLimited || isNeedsManual ? 'warn' : 'error', 'page-create',
        altAcc ? `专页「${job.name}」：账号「${oldAccLabel}」被限制（${errMsg}），已自动换账号「${altAcc.name || altAcc.id}」重试`
          : retryable ? `专页「${job.name}」这次没建成（${errMsg}），已自动安排重试`
            : `专页「${job.name}」${nextStatus === 'paused' ? '已暂停' : '失败'}：${errMsg}`);
      if (altAcc) setImmediate(() => { if (!closed) try { dispatchDuePageCreateJobs(); } catch {} });
      emit();
      await flushPendingWritebacks().catch(() => {});
      return;
    }

    if (task.type === 'publish' || task.type === 'recheck-link') {
      const changed = syncJobOutcomes();
      if (changed > 0) {
        await flushPendingWritebacks().catch(() => {});
      }
    }
  }

  // 手动或定时执行一次完整巡检（读表 1 → 读表 2 → 同步发帖结果 → 派发建页 & 排帖 → 回填表格）
  async function pollNow({ manual = false } = {}) {
    if (polling || closed) return { ok: true, skipped: true, reason: 'already-polling' };
    polling = true;
    const summaryParts = [];
    let lastError = '';
    try {
      const { auto } = getAutoState();
      const { pageCreateSheetUrl, autoPostSheetUrl } = auto.settings;
      if (!pageCreateSheetUrl && !autoPostSheetUrl) {
        const msg = '尚未配置「排队建专页」或「自动发帖任务」Google 表格链接';
        if (manual) throw new Error(msg);
        return { ok: false, message: msg };
      }

      if (pageCreateSheetUrl) {
        try {
          const r1 = await scanPageCreateSheet(pageCreateSheetUrl);
          summaryParts.push(`建专页表：新增 ${r1.added}，跳过 ${r1.skipped}${r1.errors ? `，异常 ${r1.errors}` : ''}`);
        } catch (err) {
          const msg = String(err?.message || err).slice(0, 260);
          lastError = '建专页表读取失败：' + msg;
          logHistory('error', 'poll', lastError);
        }
      }

      if (autoPostSheetUrl) {
        try {
          const r2 = await scanAutoPostSheet(autoPostSheetUrl);
          summaryParts.push(`自动发帖表：新增 ${r2.added}，跳过 ${r2.skipped}${r2.errors ? `，异常 ${r2.errors}` : ''}`);
        } catch (err) {
          const msg = String(err?.message || err).slice(0, 260);
          lastError = (lastError ? lastError + '；' : '') + '自动发帖表读取失败：' + msg;
          logHistory('error', 'poll', '自动发帖表读取失败：' + msg);
        }
      }

      // 推进待处理的表 2 发帖行
      const freshItems = getAutoState().auto.autoPostItems.filter(it => ['queued', 'waiting_page'].includes(it.status));
      let scheduledNow = 0;
      for (const it of freshItems) {
        const r = await processAutoPostItem(it.id).catch(() => ({ ok: false }));
        if (r?.ok && !r?.waiting) scheduledNow++;
      }
      if (scheduledNow) summaryParts.push(`自动排帖 ${scheduledNow} 条`);

      // 同步已有排帖发布结果
      const synced = syncJobOutcomes();
      if (synced) summaryParts.push(`更新发帖结果 ${synced} 条`);

      // 派发可执行的建专页任务
      const dispatched = dispatchDuePageCreateJobs();
      if (dispatched) summaryParts.push(`启动建专页 ${dispatched} 个`);

      // 回填所有待回填行到表格
      const wb = await flushPendingWritebacks().catch(err => ({ ok: false, message: String(err?.message || err) }));
      if (wb?.updatedRows) summaryParts.push(`回填表格 ${wb.updatedRows} 行`);

      const summary = summaryParts.join(' · ') || '巡检完成，暂无新增任务';
      store.update('更新表格自动化巡检状态', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        s.sheetAutomation.settings.lastPollAt = new Date(clock()).toISOString();
        s.sheetAutomation.settings.lastPollSummary = summary.slice(0, 300);
        s.sheetAutomation.settings.lastError = lastError.slice(0, 400);
      });
      emit();
      return { ok: !lastError, summary, lastError, scheduledNow, dispatched, synced, writebackRows: wb?.updatedRows || 0 };
    } finally {
      polling = false;
    }
  }

  async function tick() {
    if (ticking || closed) return;
    ticking = true;
    try {
      const { auto } = getAutoState();
      // 始终同步已关联排帖的发布结果并回填表格（即使定时巡检关了，已发出的帖子也能回填链接）
      const synced = syncJobOutcomes();
      if (synced > 0) await flushPendingWritebacks().catch(() => {});

      // 登记表待补写（或上次失败）时，每 2 分钟重试一次，不用等“巡检”
      if (auto.settings.registrySheetUrl && clock() - lastRegistryTryMs > 120000
        && auto.pageCreateJobs.some(j => j.status === 'succeeded' && j.registryStatus === 'pending' && !j.sheetUrl)) {
        lastRegistryTryMs = clock();
        await flushPendingWritebacks().catch(() => {});
      }

      // 批量建页 / 批量铺帖不依赖 Google 表格，始终推进（定时巡检开关只管“读表格”）
      dispatchDuePageCreateJobs();
      const pendingPosts = getAutoState().auto.autoPostItems.filter(it => ['queued', 'waiting_page'].includes(it.status)).slice(0, 25);
      for (const it of pendingPosts) {
        await processAutoPostItem(it.id).catch(() => {});
      }

      if (!auto.settings.enabled) return;

      // 到达巡检周期则自动拉取 Google 表格新行
      const lastPollMs = Date.parse(auto.settings.lastPollAt || '');
      const dueMs = auto.settings.pollIntervalMinutes * 60000;
      if (!Number.isFinite(lastPollMs) || clock() - lastPollMs >= dueMs) {
        if (auto.settings.pageCreateSheetUrl || auto.settings.autoPostSheetUrl) {
          await pollNow({ manual: false }).catch(() => {});
        }
      } else {
        await flushPendingWritebacks().catch(() => {});
      }
    } finally {
      ticking = false;
    }
  }

  // ===== V8.1.67 一步式批量建专页：粘贴专页名字（每行一个）→ 自动分给多个母号排队建 =====
  function quickCreatePages({ names = [], accountIds = [], category = '', bio = '', avatarUrl = '', coverUrl = '', batchTag = '' } = {}) {
    const { full, auto } = getAutoState();
    const rawNames = Array.isArray(names) ? names : String(names || '').split(/\r?\n/);
    const cleanNames = [...new Set(rawNames.map(n => text(n).replace(/\s+/g, ' ')).filter(Boolean))].slice(0, 500);
    if (!cleanNames.length) throw new Error('请至少输入一个专页名称（每行一个）。');
    const wanted = new Set((Array.isArray(accountIds) ? accountIds : []).map(text).filter(Boolean));
    const pool = { ...full, accounts: wanted.size ? full.accounts.filter(a => wanted.has(a.id)) : full.accounts };
    if (!pickAutoAccount(pool, auto)) throw new Error('没有可用的 Facebook 账号：请先登录账号，或检查账号是否受限 / 已因限频暂停建页。');

    const taken = new Set();
    for (const p of full.pages) { if (p.name) taken.add(p.name.trim().toLowerCase()); if (p.fbName) taken.add(String(p.fbName).trim().toLowerCase()); }
    for (const j of auto.pageCreateJobs) if (j.name && ['queued', 'running', 'succeeded', 'paused'].includes(j.status)) taken.add(j.name.trim().toLowerCase());

    const tag = text(batchTag).slice(0, 60) || `批量建页 ${dayKeyInZone(full.settings?.timezone || 'UTC', clock())}`;
    const added = [], skipped = [], perAccount = {};
    const extra = [];
    const avUrl = sanitizeHttpOrDrive(avatarUrl), cvUrl = sanitizeHttpOrDrive(coverUrl);
    for (const [i, name] of cleanNames.entries()) {
      if (taken.has(name.toLowerCase())) { skipped.push({ name, reason: '同名专页已存在或已在建页队列中' }); continue; }
      const acc = pickAutoAccount(pool, auto, extra);
      if (!acc) { skipped.push({ name, reason: '没有可用账号' }); continue; }
      const job = normalizePageCreateJob({
        sheetUrl: '', sheetRow: 2, rowKey: `quick:${clock()}:${i}:${name}`.slice(0, 240),
        accountId: acc.id, accountLabel: acc.name || acc.email || acc.id,
        name, category: text(category), bio: String(bio || '').slice(0, 500),
        avatarUrl: avUrl, coverUrl: cvUrl, batchTag: tag, source: 'quick',
        poolAccountIds: wanted.size ? [...wanted] : [], autoAssigned: true,
        status: 'queued', writebackStatus: '',
      });
      extra.push(job); added.push(job); taken.add(name.toLowerCase());
      perAccount[acc.id] = (perAccount[acc.id] || 0) + 1;
    }
    if (added.length) {
      store.update('批量加入建专页队列', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        s.sheetAutomation.pageCreateJobs.push(...added);
      });
      logHistory('info', 'page-create', `批量加入 ${added.length} 个专页到建页队列（批次：${tag}），分配给 ${Object.keys(perAccount).length} 个母号`);
      emit();
      setImmediate(() => { if (!closed) try { dispatchDuePageCreateJobs(); } catch {} });
    }
    const dailyLimit = auto.settings.pageCreateDailyLimitPerAccount;
    const maxPer = Math.max(0, ...Object.values(perAccount));
    return {
      ok: true, added: added.length, skipped, batchTag: tag,
      perAccount: Object.entries(perAccount).map(([id, count]) => ({ id, name: full.accounts.find(a => a.id === id)?.name || id, count })),
      estimateDays: maxPer ? Math.ceil(maxPer / dailyLimit) : 0,
      dailyLimit,
    };
  }

  // ===== V8.1.67 批量铺帖：指定 Drive 文件夹 → 一次性分发到多个专页（含还在建的专页） =====
  function resolveFleetTargets(full, auto, rawTargets) {
    const out = [];
    const seen = new Set();
    for (const t of (Array.isArray(rawTargets) ? rawTargets : []).slice(0, 300)) {
      if (t?.pageId) {
        const page = full.pages.find(p => p.id === String(t.pageId));
        if (!page || seen.has('p:' + page.id)) continue;
        seen.add('p:' + page.id);
        const bound = full.bindings.find(b => String(b.page) === page.id);
        const acc = bound ? full.accounts.find(a => a.id === bound.account) : null;
        out.push({ key: 'p:' + page.id, name: page.name, pageId: page.id, pending: false, accountName: acc ? (acc.name || acc.email || acc.id) : '' });
      } else if (t?.pendingName) {
        const name = text(t.pendingName);
        const job = auto.pageCreateJobs.find(j => j.name && j.name.trim().toLowerCase() === name.toLowerCase() && j.status !== 'canceled');
        if (!name || !job || seen.has('n:' + name.toLowerCase())) continue;
        seen.add('n:' + name.toLowerCase());
        out.push({ key: 'n:' + name.toLowerCase(), name, pageId: '', pending: true, accountName: job.accountLabel || '' });
      }
    }
    return out;
  }

  function usedDriveIds(full, auto) {
    const ids = new Set();
    const grab = v => { const m = String(v || '').match(/\/d\/([A-Za-z0-9_-]{10,})/) || String(v || '').match(/^([A-Za-z0-9_-]{10,200})$/); if (m) ids.add(m[1]); };
    for (const it of auto.autoPostItems) if (!['canceled', 'failed'].includes(it.status)) grab(it.driveUrl);
    const reservedPosts = new Set([...full.jobs.filter(j => j.status !== 'canceled').map(j => j.post), ...full.records.map(r => r.post)]);
    for (const p of full.posts) if (reservedPosts.has(p.id)) grab(p.drive);
    return ids;
  }

  async function buildFleetPlan(opts = {}) {
    const { full, auto } = getAutoState();
    if (typeof google?.listFolderFiles !== 'function') throw new Error('当前版本不支持读取 Drive 文件夹。');
    const listing = await google.listFolderFiles(opts.folderUrl, { kind: 'video' });
    const mode = opts.mode === 'same' ? 'same' : 'split';
    const targets = resolveFleetTargets(full, auto, opts.targets);
    if (!targets.length) throw new Error('请至少选择一个专页。');
    let files = listing.files;
    let usedSkipped = 0;
    if (mode === 'split' && opts.skipUsed !== false) {
      const used = usedDriveIds(full, auto);
      const before = files.length;
      files = files.filter(f => !used.has(f.id));
      usedSkipped = before - files.length;
    }
    const delay = clampInt(opts.startDelayMinutes, 0, 1440, 5);
    const startMs = clock() + delay * 60000;
    const plan = planFleet({ files, targets, perPage: opts.perPage, mode, startMs, staggerMinutes: opts.staggerMinutes });
    if (!files.length && usedSkipped > 0) plan.warnings = [`文件夹里的 ${usedSkipped} 个视频都已经排过帖了，没有新视频可分发（已自动跳过，避免重复发布）。`];
    return { full, auto, listing, mode, targets, files, usedSkipped, plan, startMs };
  }

  async function previewFleet(opts = {}) {
    const b = await buildFleetPlan(opts);
    return {
      ok: true,
      folderId: b.listing.folderId,
      totalFiles: b.listing.files.length,
      usedSkipped: b.usedSkipped,
      mode: b.mode,
      total: b.plan.total,
      warnings: b.plan.warnings,
      pages: b.plan.plan.map(p => ({
        key: p.target.key, name: p.target.name, pageId: p.target.pageId, pending: p.target.pending,
        accountName: p.target.accountName, count: p.files.length,
        startAt: new Date(p.startMs).toISOString(),
        sample: p.files.slice(0, 4).map(f => f.name),
      })),
    };
  }

  async function launchFleet(opts = {}) {
    const b = await buildFleetPlan(opts);
    if (!b.plan.total) throw new Error(b.plan.warnings[0] || '没有可分发的视频。');
    const fleetId = 'fleet_' + crypto.randomUUID().slice(0, 12);
    const tz = b.full.settings?.timezone || 'UTC';
    const label = text(opts.label).slice(0, 40) || `批量铺帖 ${dayKeyInZone(tz, clock())}`;
    const aiLabel = opts.fbAiLabel === undefined ? b.auto.settings.defaultFbAiLabel !== false : opts.fbAiLabel === true;
    const publishMode = opts.publishMode === 'video' ? 'video' : 'reels';
    const existingKeys = new Set(b.auto.autoPostItems.filter(it => !['canceled', 'failed'].includes(it.status)).map(it => `${it.pageId || it.targetPageQuery.toLowerCase()}|${it.driveUrl}`));
    const items = [];
    let duplicates = 0;
    for (const p of b.plan.plan) {
      for (const f of p.files) {
        const dupKey = `${p.target.pageId || p.target.name.toLowerCase()}|${f.url}`;
        if (existingKeys.has(dupKey)) { duplicates++; continue; }
        existingKeys.add(dupKey);
        items.push(normalizeAutoPostItem({
          sheetUrl: '', sheetRow: 2, rowKey: `${fleetId}:${p.target.key}:${f.id}`,
          targetPageQuery: p.target.name, pageId: p.target.pageId, pageName: p.target.name,
          driveUrl: f.url, fileName: f.name,
          caption: String(opts.caption || ''), zh: '',
          publishMode, fbAiLabel: aiLabel,
          scheduledTimeInput: new Date(p.startMs).toISOString(),
          group: label, note: `批量铺帖：${f.name}`.slice(0, 240),
          fleetId, source: 'fleet', allowRepeat: b.mode === 'same',
          status: p.target.pending ? 'waiting_page' : 'queued',
          writebackStatus: '',
        }));
      }
    }
    if (!items.length) throw new Error('所选专页与视频都已在队列里（重复提交已自动拦截）。');
    store.update('创建批量铺帖任务', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      s.sheetAutomation.autoPostItems.push(...items);
    });
    logHistory('info', 'fleet', `批量铺帖 ${fleetId}：${b.plan.plan.length} 个专页 × 共 ${items.length} 条视频（${b.mode === 'same' ? '每个专页发同样内容' : '视频轮流分给各专页'}）`);
    emit();
    setImmediate(() => { if (!closed) tick().catch(() => {}); });
    return { ok: true, fleetId, created: items.length, pages: b.plan.plan.length, duplicates, warnings: b.plan.warnings, label };
  }

  function saveSettings(patch = {}) {
    let saved;
    store.update('保存表格自动化设置', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      const prevRegistry = s.sheetAutomation.settings?.registrySheetUrl || '';
      s.sheetAutomation.settings = normalizeSheetAutomationSettings({ ...s.sheetAutomation.settings, ...(patch || {}) });
      saved = s.sheetAutomation.settings;
      // V8.1.70: 新设置登记表后，把以前已建好的专页也补登记一遍
      if (saved.registrySheetUrl && saved.registrySheetUrl !== prevRegistry) {
        for (const j of s.sheetAutomation.pageCreateJobs || []) {
          if (j.status === 'succeeded' && !j.sheetUrl && j.pageId) { j.registryStatus = 'pending'; j.registryError = ''; }
        }
      }
    });
    emit();
    if (saved?.enabled) setImmediate(() => { tick().catch(() => {}); });
    return saved;
  }

  function resumeAccount(accountId) {
    const aid = text(accountId);
    if (!aid) throw new Error('请指定要恢复的账号。');
    let resumedCount = 0;
    store.update('恢复账号自动建页', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      delete s.sheetAutomation.pausedAccounts[aid];
      for (const j of s.sheetAutomation.pageCreateJobs) {
        if (j.accountId === aid && j.status === 'paused') {
          j.status = 'queued';
          j.rateLimited = false;
          j.needsManual = false;
          j.error = '';
          j.updatedAt = new Date(clock()).toISOString();
          resumedCount++;
        }
      }
    });
    logHistory('info', 'page-create', `已恢复账号建页权限（${resumedCount} 个暂停任务重新入队）`);
    emit();
    setImmediate(() => { if (!closed) try { dispatchDuePageCreateJobs(); } catch {} });
    return { ok: true, resumedCount };
  }

  function retryItem({ kind = 'pageCreate', id = '' } = {}) {
    const targetId = text(id);
    if (!targetId) throw new Error('请指定要重试的任务编号。');
    store.update('重试表格自动化任务', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      if (kind === 'pageCreate') {
        const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === targetId);
        if (!j) throw new Error('建专页任务不存在。');
        if (j.status === 'running' || j.status === 'succeeded') throw new Error('该任务正在运行或已成功，无需重试。');
        if (j.accountId) delete s.sheetAutomation.pausedAccounts[j.accountId];
        j.attempts = 0;
        j.retryAfter = '';
        j.status = 'queued';
        j.error = '';
        j.rateLimited = false;
        j.needsManual = false;
        j.updatedAt = new Date(clock()).toISOString();
      } else {
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === targetId);
        if (!it) throw new Error('自动发帖记录不存在。');
        if (['scheduled', 'posted'].includes(it.status)) throw new Error('该行已排帖或已发布，无需重复入队。');
        it.status = 'queued';
        it.error = '';
        it.jobId = '';
        it.updatedAt = new Date(clock()).toISOString();
      }
    });
    emit();
    if (kind === 'pageCreate') setImmediate(() => { if (!closed) try { dispatchDuePageCreateJobs(); } catch {} });
    else setImmediate(() => { if (!closed) processAutoPostItem(targetId).then(() => flushPendingWritebacks()).catch(() => {}); });
    return { ok: true };
  }

  function cancelItem({ kind = 'pageCreate', id = '' } = {}) {
    const targetId = text(id);
    store.update('取消表格自动化任务', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      if (kind === 'pageCreate') {
        const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === targetId);
        if (j && !['running', 'succeeded'].includes(j.status)) {
          j.status = 'canceled';
          j.writebackStatus = 'pending';
          j.updatedAt = new Date(clock()).toISOString();
        }
      } else {
        const it = s.sheetAutomation.autoPostItems.find(x => x.id === targetId);
        if (it && !['posted'].includes(it.status)) {
          it.status = 'canceled';
          it.writebackStatus = 'pending';
          it.updatedAt = new Date(clock()).toISOString();
        }
      }
    });
    emit();
    setImmediate(() => { if (!closed) flushPendingWritebacks().catch(() => {}); });
    return { ok: true };
  }

  function clearFinished() {
    let removed = 0;
    store.update('清理已完成的表格自动化队列历史', s => {
      s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
      const before = s.sheetAutomation.pageCreateJobs.length + s.sheetAutomation.autoPostItems.length;
      s.sheetAutomation.pageCreateJobs = s.sheetAutomation.pageCreateJobs.filter(j => !(j.status === 'canceled' || (j.status === 'succeeded' && (j.writebackStatus === 'done' || !j.sheetUrl))));
      s.sheetAutomation.autoPostItems = s.sheetAutomation.autoPostItems.filter(it => !(it.status === 'canceled' || (it.status === 'posted' && (it.writebackStatus === 'done' || !it.sheetUrl))));
      removed = before - (s.sheetAutomation.pageCreateJobs.length + s.sheetAutomation.autoPostItems.length);
    });
    emit();
    return { ok: true, removed };
  }

  function getStatus() {
    const { full, auto } = getAutoState();
    const pendingWritebacks = auto.pageCreateJobs.filter(j => j.writebackStatus === 'pending' && j.sheetUrl).length
      + auto.autoPostItems.filter(it => it.writebackStatus === 'pending' && it.sheetUrl).length;
    return {
      enabled: auto.settings.enabled,
      polling,
      flushing,
      lastPollAt: auto.settings.lastPollAt,
      lastPollSummary: auto.settings.lastPollSummary,
      lastError: auto.settings.lastError,
      counts: {
        pageCreateQueued: auto.pageCreateJobs.filter(j => j.status === 'queued').length,
        pageCreateRunning: auto.pageCreateJobs.filter(j => j.status === 'running').length,
        pageCreateSucceeded: auto.pageCreateJobs.filter(j => j.status === 'succeeded').length,
        pageCreateFailed: auto.pageCreateJobs.filter(j => j.status === 'failed' || j.status === 'paused').length,
        autoPostWaiting: auto.autoPostItems.filter(it => it.status === 'waiting_page' || it.status === 'queued').length,
        autoPostScheduled: auto.autoPostItems.filter(it => it.status === 'scheduled').length,
        autoPostPosted: auto.autoPostItems.filter(it => it.status === 'posted').length,
        autoPostAttention: auto.autoPostItems.filter(it => ['failed', 'paused', 'needs_review'].includes(it.status)).length,
        pendingWritebacks,
        pausedAccounts: Object.keys(auto.pausedAccounts).length,
      },
      timezone: full.settings?.timezone || 'UTC',
    };
  }

  function recoverStaleRunningJobs() {
    try {
      const activeTaskIds = new Set(
        (typeof browser?.listTasks === 'function' ? browser.listTasks() : [])
          .filter(t => t && ['queued', 'running'].includes(t.status))
          .map(t => t.id)
      );
      const { auto } = getAutoState();
      const stale = auto.pageCreateJobs.filter(j => j.status === 'running' && (!j.taskId || !activeTaskIds.has(j.taskId)));
      if (!stale.length) return;
      const staleIds = new Set(stale.map(j => j.id));
      const nowIso = new Date(clock()).toISOString();
      store.update('恢复中断的建专页任务', s => {
        s.sheetAutomation = normalizeSheetAutomationState(s.sheetAutomation);
        for (const j of s.sheetAutomation.pageCreateJobs) {
          if (!staleIds.has(j.id)) continue;
          j.status = 'paused';
          j.needsManual = true;
          j.error = '上次软件退出时建页任务中断，请先核对 Facebook 是否已建出该专页，确认未建再点重试';
          j.updatedAt = nowIso;
        }
      });
    } catch {}
  }

  recoverStaleRunningJobs();

  if (autoTick) {
    timer = setInterval(() => { tick().catch(() => {}); }, Math.max(3000, tickIntervalMs));
    timer.unref?.();
  }

  return {
    pollNow,
    tick,
    flushPendingWritebacks,
    syncJobOutcomes,
    dispatchDuePageCreateJobs,
    processAutoPostItem,
    onBrowserTaskDone,
    saveSettings,
    quickCreatePages,
    previewFleet,
    launchFleet,
    resumeAccount,
    retryItem,
    cancelItem,
    clearFinished,
    getStatus,
    close() {
      closed = true;
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}

module.exports = {
  PAGE_CREATE_TEMPLATE_HEADERS,
  AUTO_POST_TEMPLATE_HEADERS,
  PAGE_CREATE_ALIASES,
  AUTO_POST_ALIASES,
  PAGE_CREATE_WRITEBACK_COLUMNS,
  AUTO_POST_WRITEBACK_COLUMNS,
  DEFAULT_SHEET_AUTOMATION_SETTINGS,
  normalizeSheetAutomationSettings,
  normalizePageCreateJob,
  normalizeAutoPostItem,
  normalizeSheetAutomationState,
  parseSheetRows,
  parseScheduledTimeInZone,
  resolveAccountFromCell,
  resolvePageFromCell,
  pageCreateTemplateCSV,
  autoPostTemplateCSV,
  planFleet,
  pickAutoAccount,
  createSheetAutomation,
};
