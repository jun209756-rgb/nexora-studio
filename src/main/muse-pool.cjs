'use strict';

// V8.1.77: Muse 免费账号池 + 隐私隔离 AI 浏览器辅助服务
// 核心安全原则（硬隔离）：
// 1. 每个 Muse 账号运行在独立的 Electron 沙盒分区（persist:muse_pool_<id>），
//    nodeIntegration=false, contextIsolation=true, sandbox=true, webSecurity=true, 无 preload。
//    Muse 网页绝不能访问本机文件系统、Node.js、Electron IPC、SQLite 数据库或 Facebook Cookie。
// 2. 仅允许导航至官方 Meta / Muse 及登录授权域名，拒绝 file:// / 内网 / 任意第三方域。
// 3. 发送给 Muse 的提示词必须先经过本机脱敏过滤器（剥离本机路径、Cookie、API Key、邮箱等），
//    仅传递 Facebook 发帖/改帖页的编号按钮候选与可选非敏感页面截图，且仅接收 JSON 定位回复。
// 4. 代理凭据（含用户名密码）仅存入 DPAPI 加密凭据库（vault），绝不以明文写入 SQLite 或日志。

const crypto = require('node:crypto');

const DEFAULT_MUSE_PORTAL_URL = 'https://muse.ai';

const ALLOWED_MUSE_HOSTS = [
  'muse.ai', '*.muse.ai',
  'meta.ai', '*.meta.ai',
  'meta.com', '*.meta.com',
  'facebook.com', '*.facebook.com',
  'instagram.com', '*.instagram.com',
  'accounts.google.com',
  'appleid.apple.com',
];

const MUSE_PORTAL_HOSTS = ['muse.ai', '*.muse.ai', 'meta.ai', '*.meta.ai'];

const ACCOUNT_STATUS_LABELS = Object.freeze({
  ready: '已就绪',
  busy: '运行中',
  needs_login: '需登录',
  cooldown: '限流冷却',
  disabled: '已停用',
  error: '连接异常',
});

function hostMatches(hostname, patterns) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  return patterns.some(p => {
    const pat = p.toLowerCase();
    return pat.startsWith('*.') ? (h === pat.slice(2) || h.endsWith(pat.slice(1))) : h === pat;
  });
}

function isAllowedMuseUrl(rawUrl, portalOnly = false) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    return hostMatches(u.hostname, portalOnly ? MUSE_PORTAL_HOSTS : ALLOWED_MUSE_HOSTS);
  } catch {
    return false;
  }
}

function validateMusePortalUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return DEFAULT_MUSE_PORTAL_URL;
  if (!isAllowedMuseUrl(raw, true)) {
    throw new Error('Muse 入口地址仅支持官方 HTTPS 域名（如 https://muse.ai 或 https://www.meta.ai）。');
  }
  return new URL(raw).href.replace(/\/$/, '');
}

function validateProxyUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { normalized: '', proxyRules: '', username: '', password: '', display: '' };
  if (/[\x00-\x1f\s]/.test(s)) throw new Error('代理地址包含空格或非法控制字符。');
  let candidate = s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = 'http://' + candidate;
  let u;
  try { u = new URL(candidate); } catch { throw new Error('代理地址格式无效，示例：http://用户名:密码@IP:端口 或 http://IP:端口'); }
  const proto = u.protocol.toLowerCase();
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(proto)) {
    throw new Error('代理协议仅支持 http / https / socks5。');
  }
  if (!u.hostname) throw new Error('代理地址缺少主机或 IP。');
  const port = u.port ? Number(u.port) : (proto === 'https:' ? 443 : proto.startsWith('socks') ? 1080 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口号无效。');
  const scheme = proto === 'socks5h:' ? 'socks5' : proto.replace(/:$/, '');
  const proxyRules = `${scheme}://${u.hostname}:${port}`;
  const username = u.username ? decodeURIComponent(u.username) : '';
  const password = u.password ? decodeURIComponent(u.password) : '';
  const display = username ? `${scheme}://***@${u.hostname}:${port}` : `${scheme}://${u.hostname}:${port}`;
  return { normalized: u.href, proxyRules, username, password, display };
}

// 严格脱敏过滤器：剥离一切可能泄露本机电脑路径、凭据、Cookie 或 API Key 的片段。
function sanitizePromptForMuse(rawPrompt, { mode = 'ui' } = {}) {
  let text = String(rawPrompt || '');
  // 剥离 Windows 与 Unix 本机文件路径
  text = text.replace(/[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)*[^\s"'`<>|*?]+/g, '[已隐藏本地路径]');
  text = text.replace(/\/(?:Users|home|var|etc|tmp|private|AppData)\/[^\s"'`<>]+/g, '[已隐藏本地路径]');
  // 剥离可能误入的 Cookie / Token / API Key
  text = text.replace(/\b(?:c_user|xs|datr|sb|fr|i_user)\s*=\s*[^;\s"']+/gi, '[已隐藏会话]');
  text = text.replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{16,}|EAA[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,})\b/g, '[已隐藏密钥]');
  // 剥离邮箱地址
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[已隐藏邮箱]');
  const maxLen = mode === 'growth' ? 24000 : 6000;
  if (text.length > maxLen) text = text.slice(0, maxLen);
  const boundary = mode === 'growth'
    ? '【严格隔离规则】你仅作为 Facebook 专页运营与内容增长分析助手，不访问任何本机文件、Cookie 或系统信息；请严格依据下方脱敏数据输出中文分析报告。'
    : '【严格隔离规则】你仅作为 Facebook 网页发帖/改帖界面按钮定位助手，不访问任何本机文件或系统信息；只根据下方脱敏界面信息输出单个纯 JSON 对象。';
  return `${boundary}\n${text}`;
}

function todayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeMuseAccount(raw = {}, idx = 0) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = String(r.id || '').trim() || `muse_${idx + 1}`;
  const validStatuses = Object.keys(ACCOUNT_STATUS_LABELS);
  const qMin = Number(r.quotaPerMinute);
  const qDay = Number(r.quotaPerDay);
  const avg = Number(r.avgLatencyMs);
  return {
    id: id.slice(0, 80),
    name: String(r.name || `Muse 助手-${String(idx + 1).padStart(2, '0')}号`).trim().slice(0, 60),
    note: String(r.note || '').trim().slice(0, 200),
    enabled: r.enabled !== false,
    hasProxy: r.hasProxy === true,
    proxyDisplay: String(r.proxyDisplay || '').trim().slice(0, 120),
    status: validStatuses.includes(r.status) ? r.status : 'needs_login',
    statusMessage: String(r.statusMessage || '').slice(0, 200),
    quotaPerMinute: Number.isFinite(qMin) && qMin >= 1 ? Math.min(240, Math.round(qMin)) : 30,
    quotaPerDay: Number.isFinite(qDay) && qDay >= 1 ? Math.min(50000, Math.round(qDay)) : 1000,
    minuteUsed: Math.max(0, Math.trunc(Number(r.minuteUsed) || 0)),
    minuteWindowStart: typeof r.minuteWindowStart === 'string' ? r.minuteWindowStart : '',
    todayDate: typeof r.todayDate === 'string' ? r.todayDate : '',
    todayUsed: Math.max(0, Math.trunc(Number(r.todayUsed) || 0)),
    todaySuccess: Math.max(0, Math.trunc(Number(r.todaySuccess) || 0)),
    todayFailed: Math.max(0, Math.trunc(Number(r.todayFailed) || 0)),
    totalLatencyMs: Math.max(0, Math.trunc(Number(r.totalLatencyMs) || 0)),
    avgLatencyMs: Number.isFinite(avg) && avg > 0 ? Math.round(avg) : null,
    cooldownUntil: typeof r.cooldownUntil === 'string' ? r.cooldownUntil : '',
    lastUsedAt: typeof r.lastUsedAt === 'string' ? r.lastUsedAt : '',
    lastError: String(r.lastError || '').slice(0, 240),
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
  };
}

function defaultMusePoolState() {
  return {
    enabled: false,
    portalUrl: DEFAULT_MUSE_PORTAL_URL,
    preferOverApiKeys: true,
    assistPublish: true,
    assistEdit: true,
    museAgentFirst: true,
    allowScreenshot: true,
    accounts: [],
  };
}

function normalizeMusePoolState(raw = {}) {
  const base = defaultMusePoolState();
  if (!raw || typeof raw !== 'object') return base;
  let portalUrl = base.portalUrl;
  try { portalUrl = validateMusePortalUrl(raw.portalUrl); } catch { portalUrl = base.portalUrl; }
  const seen = new Set();
  const accounts = [];
  if (Array.isArray(raw.accounts)) {
    raw.accounts.forEach((item, idx) => {
      if (!item || typeof item !== 'object') return;
      const norm = normalizeMuseAccount(item, idx);
      if (seen.has(norm.id)) return;
      seen.add(norm.id);
      accounts.push(norm);
    });
  }
  return {
    enabled: raw.enabled === true,
    portalUrl,
    preferOverApiKeys: raw.preferOverApiKeys !== false,
    assistPublish: raw.assistPublish !== false,
    assistEdit: raw.assistEdit !== false,
    museAgentFirst: raw.museAgentFirst !== false,
    allowScreenshot: raw.allowScreenshot !== false,
    accounts: accounts.slice(0, 100),
  };
}

function rollQuotaCounters(acc, nowMs = Date.now()) {
  const next = { ...acc };
  const today = todayKey(nowMs);
  if (next.todayDate !== today) {
    next.todayDate = today;
    next.todayUsed = 0;
    next.todaySuccess = 0;
    next.todayFailed = 0;
    next.totalLatencyMs = 0;
    next.avgLatencyMs = null;
  }
  const winMs = Date.parse(next.minuteWindowStart || '');
  if (!Number.isFinite(winMs) || nowMs - winMs >= 60000) {
    next.minuteUsed = 0;
    next.minuteWindowStart = new Date(nowMs).toISOString();
  }
  if (next.status === 'cooldown') {
    const until = Date.parse(next.cooldownUntil || '');
    if (!Number.isFinite(until) || until <= nowMs) {
      next.status = 'ready';
      next.cooldownUntil = '';
      next.statusMessage = '限流冷却结束，已恢复就绪';
    }
  }
  return next;
}

function accountHasQuota(acc, nowMs = Date.now()) {
  const cur = rollQuotaCounters(acc, nowMs);
  if (!cur.enabled) return false;
  if (cur.status !== 'ready') return false;
  if (cur.minuteUsed >= cur.quotaPerMinute) return false;
  if (cur.todayUsed >= cur.quotaPerDay) return false;
  return true;
}

function selectBestMuseAccount(pool, nowMs = Date.now(), busyIds = new Set(), excludeIds = new Set()) {
  if (!pool || !Array.isArray(pool.accounts)) return null;
  const eligible = pool.accounts
    .map(a => rollQuotaCounters(a, nowMs))
    .filter(a => !busyIds.has(a.id) && !excludeIds.has(a.id) && accountHasQuota(a, nowMs));
  if (!eligible.length) return null;
  eligible.sort((a, b) => {
    const minRatioA = a.minuteUsed / Math.max(1, a.quotaPerMinute);
    const minRatioB = b.minuteUsed / Math.max(1, b.quotaPerMinute);
    if (minRatioA !== minRatioB) return minRatioA - minRatioB;
    const dayRatioA = a.todayUsed / Math.max(1, a.quotaPerDay);
    const dayRatioB = b.todayUsed / Math.max(1, b.quotaPerDay);
    if (dayRatioA !== dayRatioB) return dayRatioA - dayRatioB;
    return (Date.parse(a.lastUsedAt || '') || 0) - (Date.parse(b.lastUsedAt || '') || 0);
  });
  return eligible[0];
}

function summarizeMusePool(pool, { busyIds = new Set(), queuedCount = 0, nowMs = Date.now() } = {}) {
  const norm = normalizeMusePoolState(pool);
  const accounts = norm.accounts.map(a => {
    const rolled = rollQuotaCounters(a, nowMs);
    const isBusy = busyIds.has(rolled.id);
    const effectiveStatus = !rolled.enabled ? 'disabled' : isBusy ? 'busy' : rolled.status;
    const remainingMinute = Math.max(0, rolled.quotaPerMinute - rolled.minuteUsed);
    const remainingDay = Math.max(0, rolled.quotaPerDay - rolled.todayUsed);
    return {
      ...rolled,
      effectiveStatus,
      remainingMinute,
      remainingDay,
      usableNow: effectiveStatus === 'ready' && remainingMinute > 0 && remainingDay > 0,
    };
  });

  const enabledAccounts = accounts.filter(a => a.enabled);
  const readyCount = accounts.filter(a => a.usableNow).length;
  const busyCount = accounts.filter(a => a.effectiveStatus === 'busy').length;
  const needsLoginCount = accounts.filter(a => a.enabled && a.effectiveStatus === 'needs_login').length;
  const cooldownCount = accounts.filter(a => a.enabled && a.effectiveStatus === 'cooldown').length;
  const todayCalls = accounts.reduce((sum, a) => sum + a.todayUsed, 0);
  const todaySuccess = accounts.reduce((sum, a) => sum + a.todaySuccess, 0);
  const todayFailed = accounts.reduce((sum, a) => sum + a.todayFailed, 0);
  const totalDayQuota = enabledAccounts.reduce((sum, a) => sum + a.quotaPerDay, 0);
  const totalDayRemaining = enabledAccounts.reduce((sum, a) => sum + a.remainingDay, 0);
  const totalLatencyMs = accounts.reduce((sum, a) => sum + a.totalLatencyMs, 0);
  const avgLatencyMs = todaySuccess > 0 ? Math.round(totalLatencyMs / todaySuccess) : null;
  const successRate = todayCalls > 0 ? Math.round((todaySuccess / todayCalls) * 100) : 100;

  return {
    ...norm,
    accounts,
    summary: {
      totalAccounts: accounts.length,
      enabledAccounts: enabledAccounts.length,
      readyCount,
      busyCount,
      queuedCount,
      needsLoginCount,
      cooldownCount,
      todayCalls,
      todaySuccess,
      todayFailed,
      successRate,
      avgLatencyMs,
      totalDayQuota,
      totalDayRemaining,
    },
  };
}

// ---------------------------------------------------------------------------
// 沙盒 BrowserWindow 运行时管理器（仅在 Electron 主进程运行时创建窗口）
// ---------------------------------------------------------------------------

function createMusePoolService({
  store,
  vault = null,
  BrowserWindow = null,
  session = null,
  emit = () => {},
  logger = null,
  clock = () => Date.now(),
  askImpl = null, // 供自动化单元测试注入 mock，不依赖真实 Electron 窗口
} = {}) {
  const windows = new Map(); // accountId -> BrowserWindow
  const busyIds = new Set();
  const configuredPartitions = new Set();
  let queuedCount = 0;
  let closing = false;

  const readPool = () => normalizeMusePoolState(store?.read?.()?.musePool);

  const updatePool = (label, fn) => {
    if (!store || typeof store.update !== 'function') return readPool();
    store.update(label, s => {
      s.musePool = normalizeMusePoolState(s.musePool);
      fn(s.musePool);
      s.musePool = normalizeMusePoolState(s.musePool);
    });
    emit();
    return readPool();
  };

  function getSnapshot() {
    return summarizeMusePool(readPool(), { busyIds, queuedCount, nowMs: clock() });
  }

  function isEnabled() {
    return readPool().enabled === true;
  }

  function hasAvailableAccount() {
    const pool = readPool();
    if (!pool.enabled) return false;
    return Boolean(selectBestMuseAccount(pool, clock(), busyIds));
  }

  function saveConfig(patch = {}) {
    const next = updatePool('更新 Muse 免费账号池设置', pool => {
      if (Object.hasOwn(patch, 'enabled')) pool.enabled = patch.enabled === true;
      if (Object.hasOwn(patch, 'preferOverApiKeys')) pool.preferOverApiKeys = patch.preferOverApiKeys !== false;
      if (Object.hasOwn(patch, 'assistPublish')) pool.assistPublish = patch.assistPublish !== false;
      if (Object.hasOwn(patch, 'assistEdit')) pool.assistEdit = patch.assistEdit !== false;
      if (Object.hasOwn(patch, 'museAgentFirst')) pool.museAgentFirst = patch.museAgentFirst !== false;
      if (Object.hasOwn(patch, 'allowScreenshot')) pool.allowScreenshot = patch.allowScreenshot !== false;
      if (Object.hasOwn(patch, 'portalUrl')) pool.portalUrl = validateMusePortalUrl(patch.portalUrl);
    });
    logger?.info?.('muse-pool:config', JSON.stringify({ enabled: next.enabled, preferOverApiKeys: next.preferOverApiKeys, assistPublish: next.assistPublish, assistEdit: next.assistEdit }));
    return getSnapshot();
  }

  async function applySessionProxy(accountId, proxyUrl) {
    if (!session || typeof session.fromPartition !== 'function') return;
    const part = 'persist:muse_pool_' + accountId;
    const ses = session.fromPartition(part);
    if (!configuredPartitions.has(part)) {
      configuredPartitions.add(part);
      // 严禁 Muse 页面申请本机摄像头、麦克风、定位、文件、剪贴板、通知等任何权限
      try { ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}
      try { ses.setPermissionCheckHandler(() => false); } catch {}
    }
    const parsed = validateProxyUrl(proxyUrl || '');
    if (parsed.proxyRules) {
      await ses.setProxy({ proxyRules: parsed.proxyRules, proxyBypassRules: '<local>' });
    } else {
      await ses.setProxy({ mode: 'system' });
    }
  }

  async function saveAccount(payload = {}) {
    const rawId = String(payload.id || '').trim();
    const name = String(payload.name || '').trim().slice(0, 60);
    if (!name) throw new Error('请填写 Muse 账号名称。');
    const nowIso = new Date(clock()).toISOString();
    const hasProxyInput = Object.hasOwn(payload, 'proxy');
    const parsedProxy = hasProxyInput ? validateProxyUrl(payload.proxy) : null;
    const id = rawId || ('muse_' + crypto.randomUUID().slice(0, 12));

    let savedRow = null;
    updatePool(rawId ? '编辑 Muse 账号' : '添加 Muse 账号', pool => {
      const idx = pool.accounts.findIndex(a => a.id === id);
      const prev = idx >= 0 ? pool.accounts[idx] : null;
      const nextRow = normalizeMuseAccount({
        ...(prev || {}),
        id,
        name,
        note: Object.hasOwn(payload, 'note') ? String(payload.note || '').trim().slice(0, 200) : (prev?.note || ''),
        enabled: Object.hasOwn(payload, 'enabled') ? payload.enabled !== false : (prev ? prev.enabled : true),
        quotaPerMinute: Object.hasOwn(payload, 'quotaPerMinute') ? payload.quotaPerMinute : (prev?.quotaPerMinute || 30),
        quotaPerDay: Object.hasOwn(payload, 'quotaPerDay') ? payload.quotaPerDay : (prev?.quotaPerDay || 1000),
        hasProxy: hasProxyInput ? Boolean(parsedProxy.proxyRules) : Boolean(prev?.hasProxy),
        proxyDisplay: hasProxyInput ? parsedProxy.display : (prev?.proxyDisplay || ''),
        status: prev ? prev.status : 'needs_login',
        statusMessage: prev ? prev.statusMessage : '尚未登录，点击「打开登录」在弹窗中登录 Muse 账号',
        createdAt: prev?.createdAt || nowIso,
      }, idx >= 0 ? idx : pool.accounts.length);
      if (idx >= 0) pool.accounts[idx] = nextRow;
      else pool.accounts.push(nextRow);
      savedRow = nextRow;
    });

    if (hasProxyInput && vault) {
      try {
        if (parsedProxy.normalized) vault.saveMuseProxy?.(id, parsedProxy.normalized);
        else vault.deleteMuseProxy?.(id);
      } catch (e) {
        logger?.warn?.('muse-pool:proxy-save-failed', String(e?.message || e));
      }
      await applySessionProxy(id, parsedProxy.normalized).catch(() => {});
    }

    if (payload.openLogin === true && BrowserWindow) {
      await openLoginWindow(id).catch(e => { logger?.warn?.('muse-pool:open-login-failed', String(e?.message || e)); });
    }
    return { account: savedRow, pool: getSnapshot() };
  }

  async function deleteAccount(id) {
    const aid = String(id || '').trim();
    if (!aid) throw new Error('请指定要删除的 Muse 账号。');
    if (busyIds.has(aid)) throw new Error('该 Muse 账号正在执行 AI 辅助任务，请稍候再删。');
    const win = windows.get(aid);
    if (win && !win.isDestroyed()) {
      win.__museDestroying = true;
      try { win.destroy(); } catch {}
    }
    windows.delete(aid);
    if (session && typeof session.fromPartition === 'function') {
      try { await session.fromPartition('persist:muse_pool_' + aid).clearStorageData(); } catch {}
    }
    try { vault?.deleteMuseProxy?.(aid); } catch {}
    updatePool('删除 Muse 账号', pool => {
      pool.accounts = pool.accounts.filter(a => a.id !== aid);
    });
    return getSnapshot();
  }

  function ensureAccountExists(id) {
    const pool = readPool();
    const acc = pool.accounts.find(a => a.id === id);
    if (!acc) throw new Error('指定的 Muse 账号不存在。');
    return { pool, acc };
  }

  async function ensureSandboxWindow(id, { show = false } = {}) {
    const { pool, acc } = ensureAccountExists(id);
    if (!BrowserWindow) throw new Error('当前环境不支持打开桌面浏览器窗口。');
    const existing = windows.get(id);
    if (existing && !existing.isDestroyed()) {
      if (show) {
        if (existing.isMinimized()) existing.restore();
        existing.show();
        existing.focus();
      }
      return existing;
    }
    const proxyUrl = vault?.getMuseProxy?.(id) || '';
    const parsedProxy = proxyUrl ? (() => { try { return validateProxyUrl(proxyUrl); } catch { return null; } })() : null;
    await applySessionProxy(id, proxyUrl).catch(() => {});

    const partition = 'persist:muse_pool_' + id;
    const win = new BrowserWindow({
      width: 1120,
      height: 760,
      show,
      title: `【Muse 独立会话：${acc.name}】 — 关闭此窗口将自动转入后台运行`,
      autoHideMenuBar: true,
      backgroundColor: '#111827',
      webPreferences: {
        partition,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
        devTools: false,
      },
    });
    win.setMenuBarVisibility(false);

    // 代理鉴权仅针对该账号自己的沙盒窗口
    if (parsedProxy && (parsedProxy.username || parsedProxy.password)) {
      win.webContents.on('login', (event, _req, authInfo, callback) => {
        if (authInfo?.isProxy) {
          event.preventDefault();
          callback(parsedProxy.username, parsedProxy.password);
        }
      });
    }

    // 导航白名单拦截：严禁跳转到 file://、本地端口或非官方站点
    win.webContents.on('will-navigate', (event, nextUrl) => {
      if (!isAllowedMuseUrl(nextUrl, false)) {
        event.preventDefault();
        logger?.warn?.('muse-pool:blocked-nav', JSON.stringify({ accountId: id, url: String(nextUrl || '').slice(0, 120) }));
      }
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedMuseUrl(url, false)) {
        win.loadURL(url).catch(() => {});
      }
      return { action: 'deny' };
    });

    // 关闭窗口时不销毁会话，自动隐藏转入后台保活并立即/延迟复检登录状态（等待 SPA 渲染完）
    const scheduleInspect = () => {
      inspectWindowLogin(id).catch(() => {});
      for (const delay of [1500, 4000, 8000]) {
        const tm = setTimeout(() => {
          if (!closing && windows.get(id) === win && !win.isDestroyed()) {
            inspectWindowLogin(id).catch(() => {});
          }
        }, delay);
        tm.unref?.();
      }
    };
    win.on('close', event => {
      if (closing || win.__museDestroying) return;
      event.preventDefault();
      win.hide();
      scheduleInspect();
    });
    win.on('closed', () => {
      if (windows.get(id) === win) windows.delete(id);
    });
    win.webContents.on('did-finish-load', () => {
      scheduleInspect();
    });
    win.webContents.on('did-navigate-in-page', () => {
      scheduleInspect();
    });

    windows.set(id, win);
    await win.loadURL(pool.portalUrl || DEFAULT_MUSE_PORTAL_URL).catch(err => {
      updatePool('Muse 页面加载失败', p => {
        const row = p.accounts.find(a => a.id === id);
        if (row) {
          row.status = 'error';
          row.statusMessage = '无法打开 Muse 页面，请检查网络连接或独立代理设置';
          row.lastError = String(err?.message || err).slice(0, 180);
        }
      });
    });
    return win;
  }

  async function inspectWindowLogin(id) {
    const win = windows.get(id);
    if (!win || win.isDestroyed()) return null;
    try {
      const probe = await win.webContents.executeJavaScript(`(() => {
        const url = String(location.href || '');
        const bodyText = String(document.body?.innerText || '').slice(0, 2000);
        const isRegionBlocked = /not available in your (?:country|region)|unavailable in your region|所在地区暂不支持|所在地区不支持/i.test(bodyText);
        const hasPasswordOrEmailLogin = Boolean(document.querySelector('input[type="password"], input[type="email"], input[name="email"], input[autocomplete="username"], input[placeholder*="手机号或邮箱"], input[placeholder*="Email"], input[placeholder*="Phone"]'));
        const hasLoginHeadline = /登录或创建账户|sign in|log in to|continue with meta|登录\s*muse/i.test(bodyText);
        const composer = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .find(el => {
            const r = el.getBoundingClientRect();
            if (r.width < 80 || r.height < 18) return false;
            const ph = String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '');
            if (/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph)) return false;
            return true;
          });
        return { url, isRegionBlocked, hasLoginForm: hasPasswordOrEmailLogin || (hasLoginHeadline && !composer), hasComposer: Boolean(composer) };
      })()`, true);

      updatePool('同步 Muse 账号登录状态', p => {
        const row = p.accounts.find(a => a.id === id);
        if (!row) return;
        if (probe.isRegionBlocked) {
          row.status = 'error';
          row.statusMessage = '当前网络暂不可访问 Muse，请检查网络连接或独立代理';
        } else if (probe.hasComposer) {
          const wasReady = row.status === 'ready';
          row.status = 'ready';
          row.statusMessage = '已登录就绪（后台独立沙盒会话）';
          row.lastError = '';
          // V8.1.83: 首次检测到账号在登录弹窗里成功登录 Muse，若总开关仍未打开则自动启用，避免已登录却一直不调用
          if (!wasReady && p.enabled !== true) {
            p.enabled = true;
          }
        } else if (probe.hasLoginForm) {
          row.status = 'needs_login';
          row.statusMessage = '尚未登录，请点击「打开登录」在弹窗内完成登录';
        }
      });
      return probe;
    } catch {
      return null;
    }
  }

  async function openLoginWindow(id) {
    const win = await ensureSandboxWindow(id, { show: true });
    const pool = readPool();
    const curUrl = (() => { try { return win.webContents.getURL(); } catch { return ''; } })();
    if (!curUrl || curUrl === 'about:blank') {
      await win.loadURL(pool.portalUrl || DEFAULT_MUSE_PORTAL_URL).catch(() => {});
    }
    await inspectWindowLogin(id).catch(() => {});
    return getSnapshot();
  }

  async function startAllEnabled() {
    const pool = readPool();
    const targets = pool.accounts.filter(a => a.enabled);
    for (const acc of targets) {
      try {
        await ensureSandboxWindow(acc.id, { show: false });
        await inspectWindowLogin(acc.id);
      } catch (e) {
        logger?.warn?.('muse-pool:start-one-failed', JSON.stringify({ id: acc.id, error: String(e?.message || e) }));
      }
    }
    return getSnapshot();
  }

  async function askViaWindow(acc, sanitizedPrompt, { imageBase64 = '', mimeType = 'image/jpeg', expectJson = true, timeoutMs = 0 } = {}) {
    const win = await ensureSandboxWindow(acc.id, { show: false });
    // V8.1.83: 重启软件后首次唤醒后台 Muse 窗口，SPA 对话框渲染需 2~6 秒；等待最多 12 秒，绝不在页面刚打开时误判成未登录！
    let probe = null;
    let loginFormHits = 0;
    const composerDeadline = Date.now() + 12000;
    while (Date.now() < composerDeadline) {
      probe = await inspectWindowLogin(acc.id);
      if (probe?.hasComposer) break;
      if (probe?.isRegionBlocked) {
        throw Object.assign(new Error('当前网络暂不可访问 Muse，请检查网络连接或代理设置。'), { code: 'region_blocked' });
      }
      if (probe?.hasLoginForm) {
        loginFormHits++;
        if (loginFormHits >= 5) break;
      }
      await new Promise(r => setTimeout(r, 550));
    }
    if (!probe?.hasComposer) {
      throw Object.assign(new Error('Muse 账号会话未登录或已失效，请重新打开登录窗口。'), { code: 'needs_login' });
    }

    // 1. 记录发送前的页面文本快照，并把脱敏提示词写入 Muse 对话框并发送
    const sendRes = await win.webContents.executeJavaScript(`(async ({ prompt, imageBase64, mimeType }) => {
      const findComposer = () => [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
        .find(el => {
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 18) return false;
          const ph = String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '');
          if (/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph)) return false;
          return true;
        });
      const composer = findComposer();
      if (!composer) return { ok: false, code: 'no_composer' };

      // 可选：把当前非敏感 Facebook 截图通过文件控件附加到 Muse 输入框（如果页面支持）
      if (imageBase64) {
        try {
          const fileInput = document.querySelector('input[type="file"][accept*="image"], input[type="file"]');
          if (fileInput) {
            const bin = atob(imageBase64);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            const file = new File([arr], 'fb-ui-marks.jpg', { type: mimeType || 'image/jpeg' });
            const dt = new DataTransfer();
            dt.items.add(file);
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            await new Promise(r => setTimeout(r, 450));
          }
        } catch {}
      }

      const beforeBlocks = [...document.querySelectorAll('article, [data-testid*="message"], [role="listitem"], main p, main pre, main code, main div')]
        .map(el => String(el.innerText || '').trim())
        .filter(t => t.length >= 6 && t.length <= 24000)
        .slice(-40);
      const beforeLen = String(document.body?.innerText || '').length;

      composer.focus();
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(composer, prompt);
        else composer.value = prompt;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, prompt);
        composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt, inputType: 'insertText' }));
      }

      await new Promise(r => setTimeout(r, 280));
      const allBtns = [...document.querySelectorAll('button, [role="button"]')].filter(b => {
        if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
        const r = b.getBoundingClientRect();
        return r.width >= 16 && r.height >= 16;
      });
      let sendBtn = allBtns.find(b => {
        const label = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.innerText || '')).trim();
        return /^(?:send|submit|发送|傳送|發送|提交)$/i.test(label) || /send\s*message|发送消息|提交/i.test(label);
      });
      if (!sendBtn) {
        const formScope = composer.closest('form') || composer.parentElement?.parentElement || null;
        if (formScope) {
          const nearBtns = [...formScope.querySelectorAll('button[type="submit"], button, [role="button"]')].filter(b => {
            if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
            const r = b.getBoundingClientRect();
            const label = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.innerText || '')).toLowerCase();
            if (/attach|upload|image|file|voice|mic|附件|图片|语音|关闭|close/i.test(label)) return false;
            return r.width >= 18 && r.height >= 18;
          });
          sendBtn = nearBtns[nearBtns.length - 1] || null;
        }
      }
      if (sendBtn) sendBtn.click();
      else composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await new Promise(r => setTimeout(r, 320));
      const stillHasText = String(composer.value || composer.innerText || '').trim().length > 10;
      return { ok: true, beforeBlocks, beforeLen, clickedBtn: Boolean(sendBtn), stillHasText };
    })(${JSON.stringify({ prompt: sanitizedPrompt, imageBase64: imageBase64 || '', mimeType })})`, true);

    if (!sendRes?.ok) {
      throw Object.assign(new Error('未能定位 Muse 网页对话框，请确认账号已进入聊天页面。'), { code: 'needs_login' });
    }

    // 若合成 click/keydown 未把输入框内容发出，补发一次 Chromium 原生 Return 键确保发送
    if (sendRes.stillHasText && typeof win.webContents.sendInputEvent === 'function') {
      try {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      } catch {}
    }

    // 2. 轮询等待 Muse 回复（界面定位 JSON 最多 45 秒；增长分析长报告最多 95 秒）
    const waitMs = Math.max(15000, Number(timeoutMs) || (expectJson ? 45000 : 95000));
    const deadline = Date.now() + waitMs;
    const beforeSet = new Set(Array.isArray(sendRes.beforeBlocks) ? sendRes.beforeBlocks : []);
    const promptHead = String(sanitizedPrompt || '').slice(0, 60);
    let lastReply = '';
    let stableTicks = 0;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 650));
      const state = await win.webContents.executeJavaScript(`(({ expectJson, promptHead }) => {
        const body = String(document.body?.innerText || '');
        const rateLimited = /too many requests|rate limit|try again later|请求过于频繁|额度已用完|稍后再试/i.test(body.slice(-800));
        const maxLen = expectJson ? 5000 : 28000;
        const nodes = [...document.querySelectorAll('article, [data-testid*="message"], [role="listitem"], pre, code, main section, main div')]
          .map(el => String(el.innerText || '').trim())
          .filter(t => t.length >= 8 && t.length <= maxLen && !t.includes('【严格隔离规则】') && (!promptHead || !t.startsWith(promptHead)));
        let jsonMatch = '';
        if (expectJson) {
          for (let i = nodes.length - 1; i >= 0; i--) {
            const m = nodes[i].match(/\\{[\\s\\S]*?"(?:found|status|ok|action)"[\\s\\S]*?\\}/);
            if (m) { jsonMatch = m[0]; break; }
          }
        }
        return { rateLimited, jsonMatch, nodes: nodes.slice(-12) };
      })(${JSON.stringify({ expectJson: Boolean(expectJson), promptHead })})`, true).catch(() => null);

      if (!state) continue;
      if (state.rateLimited) {
        throw Object.assign(new Error('Muse 账号触发频率限制，已自动进入冷却。'), { code: 'rate_limit' });
      }
      if (expectJson && state.jsonMatch && !beforeSet.has(state.jsonMatch)) {
        try {
          JSON.parse(state.jsonMatch);
          return state.jsonMatch;
        } catch {}
      }
      const freshNodes = (state.nodes || []).filter(t => !beforeSet.has(t));
      const candidate = expectJson
        ? (freshNodes[freshNodes.length - 1] || '')
        : freshNodes.slice().sort((a, b) => b.length - a.length)[0] || '';
      if (candidate && candidate === lastReply) {
        stableTicks++;
        if (expectJson && stableTicks >= 4 && /\{[\s\S]*\}/.test(candidate)) return candidate;
        if (!expectJson && stableTicks >= 5 && candidate.length >= 30) return candidate;
      } else {
        lastReply = candidate;
        stableTicks = 0;
      }
    }
    if (!expectJson && lastReply.length >= 60) return lastReply;
    throw Object.assign(new Error(`等待 Muse 网页回复超时（${Math.round(waitMs / 1000)} 秒）。`), { code: 'timeout' });
  }

  async function ask({ prompt = '', imageBase64 = '', mimeType = 'image/jpeg', purpose = '界面辅助定位', expectJson = true, timeoutMs = 0 } = {}) {
    const pool = readPool();
    if (!pool.enabled) throw new Error('Muse 免费账号池尚未启用。');
    const sanitized = sanitizePromptForMuse(prompt, { mode: expectJson ? 'ui' : 'growth' });
    const sendImg = pool.allowScreenshot && expectJson ? imageBase64 : '';
    const tried = new Set();
    const errors = [];

    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = selectBestMuseAccount(readPool(), clock(), busyIds, tried);
      if (!candidate) break;
      tried.add(candidate.id);
      busyIds.add(candidate.id);
      emit();
      const startedAt = clock();
      try {
        const text = typeof askImpl === 'function'
          ? await askImpl({ account: candidate, prompt: sanitized, imageBase64: sendImg, mimeType, purpose, expectJson, timeoutMs })
          : await askViaWindow(candidate, sanitized, { imageBase64: sendImg, mimeType, expectJson, timeoutMs });
        const latencyMs = Math.max(1, clock() - startedAt);
        updatePool('记录 Muse 调用成功', p => {
          const idx = p.accounts.findIndex(a => a.id === candidate.id);
          if (idx < 0) return;
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.minuteUsed += 1;
          rolled.todayUsed += 1;
          rolled.todaySuccess += 1;
          rolled.totalLatencyMs += latencyMs;
          rolled.avgLatencyMs = Math.round(rolled.totalLatencyMs / Math.max(1, rolled.todaySuccess));
          rolled.lastUsedAt = new Date(clock()).toISOString();
          rolled.status = 'ready';
          rolled.statusMessage = `已就绪 · 最近响应 ${(latencyMs / 1000).toFixed(1)}s`;
          rolled.lastError = '';
          p.accounts[idx] = rolled;
        });
        logger?.info?.('muse-pool:ask-ok', JSON.stringify({ accountId: candidate.id, accountName: candidate.name, purpose, latencyMs }));
        return { text: String(text || '').trim(), accountId: candidate.id, accountName: candidate.name, latencyMs, provider: 'muse-pool' };
      } catch (err) {
        const code = String(err?.code || '');
        const msg = String(err?.message || err || 'Muse 调用失败').slice(0, 180);
        errors.push(`${candidate.name}: ${msg}`);
        updatePool('记录 Muse 调用异常', p => {
          const idx = p.accounts.findIndex(a => a.id === candidate.id);
          if (idx < 0) return;
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.todayUsed += 1;
          rolled.todayFailed += 1;
          rolled.lastUsedAt = new Date(clock()).toISOString();
          rolled.lastError = msg;
          if (code === 'needs_login') {
            rolled.status = 'needs_login';
            rolled.statusMessage = '登录已过期，请点击「打开登录」重新登录';
          } else if (code === 'rate_limit') {
            rolled.status = 'cooldown';
            rolled.cooldownUntil = new Date(clock() + 180000).toISOString();
            rolled.statusMessage = '触发频率限制，冷却 3 分钟后自动恢复';
          } else if (code === 'region_blocked') {
            rolled.status = 'error';
            rolled.statusMessage = '当前网络暂不可访问 Muse，请检查网络连接或代理';
          }
          p.accounts[idx] = rolled;
        });
        logger?.warn?.('muse-pool:ask-fail', JSON.stringify({ accountId: candidate.id, code, error: msg }));
      } finally {
        busyIds.delete(candidate.id);
        emit();
      }
    }
    throw new Error(errors.length ? `Muse 账号池调用失败：${errors.join('；')}` : '当前没有可用的已登录 Muse 账号（或额度已达上限）。');
  }

  async function testAccount(id) {
    const { acc } = ensureAccountExists(id);
    const startedAt = clock();
    if (typeof askImpl === 'function') {
      const reply = await askImpl({ account: acc, prompt: sanitizePromptForMuse('连通性健康检查：请只输出 {"ok":true}'), imageBase64: '', mimeType: 'image/jpeg', purpose: '账号连通性测试' });
      const latencyMs = Math.max(1, clock() - startedAt);
      updatePool('Muse 账号测试通过', p => {
        const idx = p.accounts.findIndex(a => a.id === id);
        if (idx < 0) return;
        const rolled = rollQuotaCounters(p.accounts[idx], clock());
        rolled.status = 'ready';
        rolled.statusMessage = `测试通过 · ${(latencyMs / 1000).toFixed(1)}s`;
        rolled.lastError = '';
        rolled.avgLatencyMs = latencyMs;
        p.accounts[idx] = rolled;
      });
      return { ok: true, latencyMs, reply: String(reply || '').slice(0, 120), pool: getSnapshot() };
    }
    await ensureSandboxWindow(id, { show: false });
    const probe = await inspectWindowLogin(id);
    if (!probe?.hasComposer) {
      return {
        ok: false,
        needsLogin: true,
        message: probe?.isRegionBlocked
          ? '当前网络暂不可访问 Muse，请检查网络连接或独立代理设置。'
          : '账号尚未登录 Muse，请先点「打开登录」在弹出的窗口完成登录。',
        pool: getSnapshot(),
      };
    }
    try {
      const reply = await askViaWindow(acc, sanitizePromptForMuse('连通性健康检查：请只输出纯 JSON {"ok":true}'));
      const latencyMs = Math.max(1, clock() - startedAt);
      updatePool('Muse 账号测试通过', p => {
        const idx = p.accounts.findIndex(a => a.id === id);
        if (idx < 0) return;
        const rolled = rollQuotaCounters(p.accounts[idx], clock());
        rolled.status = 'ready';
        rolled.statusMessage = `测试通过 · 响应 ${(latencyMs / 1000).toFixed(1)}s`;
        rolled.lastError = '';
        p.accounts[idx] = rolled;
      });
      return { ok: true, latencyMs, reply: String(reply || '').slice(0, 120), pool: getSnapshot() };
    } catch (e) {
      return { ok: false, message: String(e?.message || e), pool: getSnapshot() };
    }
  }

  function close() {
    closing = true;
    for (const win of windows.values()) {
      try {
        if (win && !win.isDestroyed()) {
          win.__museDestroying = true;
          win.destroy();
        }
      } catch {}
    }
    windows.clear();
  }

  return {
    getSnapshot,
    isEnabled,
    hasAvailableAccount,
    saveConfig,
    saveAccount,
    deleteAccount,
    openLoginWindow,
    startAllEnabled,
    testAccount,
    ask,
    close,
  };
}

module.exports = {
  DEFAULT_MUSE_PORTAL_URL,
  ALLOWED_MUSE_HOSTS,
  ACCOUNT_STATUS_LABELS,
  isAllowedMuseUrl,
  validateMusePortalUrl,
  validateProxyUrl,
  sanitizePromptForMuse,
  normalizeMuseAccount,
  defaultMusePoolState,
  normalizeMusePoolState,
  rollQuotaCounters,
  accountHasQuota,
  selectBestMuseAccount,
  summarizeMusePool,
  createMusePoolService,
};
