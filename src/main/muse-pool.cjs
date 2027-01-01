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
    ? '【严格隔离规则】你仅作为 Facebook 专页运营与内容增长分析助手，不访问任何本机文件、Cookie 或系统信息；不要调用外部工具，请严格依据下方脱敏数据直接输出中文分析报告。'
    : mode === 'mcp_mission'
      ? '【严格隔离规则·MCP 浏览器操控】你仅可通过已绑定的 Nexora Studio MCP 工具操作指定 Facebook 浏览器会话，绝不访问本机电脑任何文件、Cookie、密码或非 Facebook 网页；严禁点击删除/垃圾箱/私密文件夹/速推/广告/退出登录/支付；任务确认保存完成后只回复单个纯 JSON 对象。'
      : '【严格隔离规则·极速纯文本】你仅作为 Facebook 网页发帖/改帖界面的纯文本 JSON 决策助手，绝不访问本机文件或系统信息；不要调用外部工具、不要打开云端浏览器或虚拟机、不要输出解释文字，只根据下方脱敏界面信息秒回单个纯 JSON 对象。';
  return `${boundary}\n${text}`;
}

// V8.1.84: 括号配平 JSON 提取器（支持嵌套对象、Markdown ```json 代码块与夹杂说明文字，绝不因多花括号截断）
function extractBalancedJsonObjects(rawText) {
  const s = String(rawText || '');
  if (!s) return [];
  const found = [];
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end > start) {
      const slice = s.slice(start, end + 1);
      try {
        const parsed = JSON.parse(slice);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          found.push({ text: slice, parsed });
        }
      } catch {}
      i = end + 1;
    } else {
      i = start + 1;
    }
  }
  return found;
}

const TEMPLATE_REASON_RE = /^(?:中文原因|中文简述|中文说明|简述原因|一句话说明|具体实际障碍|原因|说明|<[^>]{1,32}>)$/;

function isTemplateEchoJson(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  const reason = String(parsed.reason || '').trim();
  if (reason && TEMPLATE_REASON_RE.test(reason)) return true;
  if (parsed.action === 'click' || parsed.action === 'type') {
    const mid = parsed.markId ?? parsed.mark_id ?? parsed.id;
    const hasMark = Number.isInteger(Number(mid)) && Number(mid) >= 1;
    const hasBox = Array.isArray(parsed.box) && parsed.box.length === 4;
    if (!hasMark && !hasBox) return true;
  }
  return false;
}

function pickReplyJsonFromText(rawText, excludeSet = null, { ignoreTemplates = true } = {}) {
  const objs = extractBalancedJsonObjects(rawText);
  for (let i = objs.length - 1; i >= 0; i--) {
    const { text, parsed } = objs[i];
    if (excludeSet && excludeSet.has(text)) continue;
    if (ignoreTemplates && isTemplateEchoJson(parsed)) continue;
    if (
      Object.hasOwn(parsed, 'action')
      || Object.hasOwn(parsed, 'found')
      || Object.hasOwn(parsed, 'status')
      || Object.hasOwn(parsed, 'ok')
      || Object.hasOwn(parsed, 'markId')
      || Object.hasOwn(parsed, 'mark_id')
      || Object.hasOwn(parsed, 'box')
    ) {
      return text;
    }
  }
  return '';
}

function explainMuseCallLog(raw = {}) {
  const log = raw && typeof raw === 'object' ? raw : {};
  const ok = log.ok === true;
  const code = String(log.code || '').toLowerCase();
  const action = String(log.action || '').toLowerCase();
  const summary = String(log.summary || '').trim();
  const reply = String(log.replyPreview || '').trim();
  const diag = String(log.diagnostic || '').trim();
  const combined = `${summary} ${reply} ${diag}`;

  if (ok) {
    const actionLabelMap = {
      click: '🖱️ 浏览器点击成功',
      type: '⌨️ 填写正文成功',
      key: '⌨️ 发送按键成功',
      scroll: '↕️ 滚动页面寻找控件',
      wait: '⏳ 智能等待页面加载',
      done: '🎉 AI 自主完成任务',
      test: '✅ 连通性测试通过',
      growth: '📊 AI 内容增长分析完成',
      ask: '🤖 Muse 分析并给出操作决策',
      mcp_mission: '🔌 Muse MCP 自主接管完成',
      mcp_tool: '🛠️ Muse 通过 MCP 操控浏览器',
      mcp_edit: '✍️ Muse 通过 MCP 完成改帖',
      mcp_inspect: '🔍 Muse 通过 MCP 查看页面',
      mcp_screenshot: '📸 Muse 通过 MCP 截屏观察',
      mcp_approve: '✅ Muse 通过 MCP 批准小组帖',
      publish_step: '🚀 发帖浏览器步骤',
      edit_step: '✏️ 改帖浏览器步骤',
      page_create_step: '📄 建专页浏览器步骤',
      browser_step: '🌐 浏览器执行步骤',
    };
    return {
      ok: true,
      badge: actionLabelMap[action] || '✅ 执行成功',
      whatDid: summary || '已成功完成本次 AI 辅助操作',
      cause: '',
      solution: '',
    };
  }

  // 失败 / 拦截场景：统一给出通俗中文「失败原因」+「解决办法」
  if (/中文原因|prompt-echo-placeholder/.test(combined)) {
    return {
      ok: false,
      badge: '旧版误读模板',
      whatDid: '',
      cause: '旧版本误把发给 Muse 的提示词示例当成了回复，还没等到 Muse 真正开口就提前结束了。',
      solution: 'V8.1.86 已彻底修复此问题；点击右上角「清空日志」，然后对上方 Muse 账号点一次「测试」或重新改帖即可恢复正常。',
    };
  }
  if (code === 'composer_not_found' || /当前页面未见聊天输入框|未在聊天对话页/.test(combined)) {
    return {
      ok: false,
      badge: '未切回聊天页',
      whatDid: '',
      cause: 'Muse 账号其实仍处于已登录状态，但当前停留在任务详情/设置等子页面，底部聊天输入框未显示。',
      solution: '点该账号右侧「查看窗口」切回 Muse 主聊天页（或新建一条对话），确认底部出现聊天输入框后再点「测试」。',
    };
  }
  if (code === 'needs_login' || /未登录|已失效|重新打开登录|登录已过期/.test(combined)) {
    return {
      ok: false,
      badge: '需要重新登录',
      whatDid: '',
      cause: '该 Muse 账号当前的网页会话已退出登录，停留在登录页面，暂时无法收发指令。',
      solution: '点击上方账号列表右侧的「打开登录」，在弹窗中登录你的 Muse 账号，登录完关掉弹窗后再点「测试」确认就绪。',
    };
  }
  if (code === 'mcp_first_tool_timeout') {
    return {
      ok: false,
      badge: 'MCP 未触发已快切',
      whatDid: '',
      cause: summary || '派单后在限定时间内未收到 Muse 的 MCP 工具回调（已快速切回内置极速引擎继续完成，不耽误任务）。',
      solution: '如刚刷新了临时公网地址或密钥，请点上方「一键复制 Muse 配置指令」发给 Muse 重新绑定，并在 Muse 右侧把隧道域名设为「始终允许」。',
    };
  }
  if (code === 'timeout' || /超时|timeout/i.test(combined)) {
    return {
      ok: false,
      badge: '等待回复超时',
      whatDid: '',
      cause: '指令发出后在限定时间内未收到 Muse 的完整回复（可能是网络波动、Muse 正在加载或弹出了安全校验）。',
      solution: '点击该账号右侧「查看窗口」看 Muse 页面是否卡在验证/加载；可勾选上方「调用时显示 Muse 窗口」观察一次，或添加第 2 个 Muse 账号自动轮换分摊。',
    };
  }
  if (code === 'send_not_submitted' || /未能将指令提交|输入框未清空/.test(combined)) {
    return {
      ok: false,
      badge: '发送按钮未触发',
      whatDid: '',
      cause: '软件已把指令写进 Muse 输入框，但页面的「发送」按钮未点亮或被弹窗挡住，消息没有真正发出去。',
      solution: '点该账号的「查看窗口」，关闭页面上的欢迎提示/遮罩并确认输入框下方有可点的发送按钮，再点「测试」验证。',
    };
  }
  if (code === 'input_failed' || /未能将指令填入|未定位.*对话框/.test(combined)) {
    return {
      ok: false,
      badge: '未找到对话输入框',
      whatDid: '',
      cause: '打开 Muse 网页后没找到聊天输入框（页面可能还在加载、停在引导页或跳转回了登录页）。',
      solution: '点该账号右侧「查看窗口」手动进入 Muse 主聊天页面，确认底部出现对话框后关闭窗口，再点「测试」。',
    };
  }
  if (code === 'rate_limit' || /频率限制|限流|冷却|too many requests/i.test(combined)) {
    return {
      ok: false,
      badge: '触发官方限流',
      whatDid: '',
      cause: '该 Muse 账号短时间内调用次数较多，触发了 Muse 官方临时频率限制。',
      solution: '无需手动处理，系统已自动将该账号冷却 3 分钟；若批量任务多，建议再添加 1~2 个免费 Muse 账号自动轮询。',
    };
  }
  if (code === 'region_blocked' || /暂不可访问/.test(combined)) {
    return {
      ok: false,
      badge: '网络无法访问',
      whatDid: '',
      cause: '当前网络环境下无法正常打开 Muse 官网页面。',
      solution: '检查本机网络连接，或点击该账号右侧「编辑」为它配置独立可用代理，再点「测试」。',
    };
  }
  if (code === 'blocked' || action === 'blocked' || /blocked-comment-box|安全红线|拦截/.test(combined)) {
    return {
      ok: false,
      badge: '安全红线已拦截',
      whatDid: '',
      cause: summary || 'AI 选中了高风险或错误控件（例如底部评论框、删除、速推或退出按钮），已被本地安全保护拦下。',
      solution: '这是安全护栏在正常保护你的账号与帖文，无需人工干预；软件会自动附带页面截图重新识别正确按钮。',
    };
  }
  if (code === 'rejected' || /校验未通过|invalid-json|missing-valid-mark/.test(combined)) {
    return {
      ok: false,
      badge: '指令格式重试',
      whatDid: '',
      cause: summary || 'Muse 本步返回的文字不是标准按钮编号指令，或目标按钮当时处于禁用状态。',
      solution: '软件会自动补拍当前画面截图让 Muse 重新看图决策；若连续失败，会自动切换到内置多语言引擎无缝完成任务。',
    };
  }
  if (code === 'stuck' || action === 'stuck' || /受阻|无法继续/.test(combined)) {
    return {
      ok: false,
      badge: '页面缺少操作入口',
      whatDid: '',
      cause: summary || 'Muse 查看当前 Facebook 画面后，未找到可点击的「编辑帖子 / 保存」入口（常见原因：当前 FB 账号未切到发帖专页、无小组编辑权限或帖子已删）。',
      solution: '核对执行任务的 FB 账号是否拥有该专页/小组的编辑权限；同时软件会自动启用内置多语言/成效分析路线兜底重试。',
    };
  }
  return {
    ok: false,
    badge: '调用异常',
    whatDid: '',
    cause: summary || '本次调用 Muse 时出现未预期的异常。',
    solution: '请点击该账号的「查看窗口」确认 Muse 页面状态正常，再点「测试」排查；软件在 AI 异常时会自动走内置引擎兜底，不影响正常发帖改帖。',
  };
}

function normalizeMuseCallLog(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const latency = Number(r.latencyMs);
  return {
    id: String(r.id || ('mlog_' + crypto.randomUUID().slice(0, 12))).slice(0, 64),
    at: typeof r.at === 'string' && r.at ? r.at : new Date().toISOString(),
    accountId: String(r.accountId || '').slice(0, 80),
    accountName: String(r.accountName || '').slice(0, 60),
    provider: String(r.provider || 'muse-pool').slice(0, 40),
    purpose: String(r.purpose || 'AI 辅助调用').slice(0, 80),
    action: String(r.action || 'ask').slice(0, 32),
    summary: String(r.summary || '').slice(0, 180),
    targetAccount: String(r.targetAccount || '').slice(0, 60),
    pageUrl: (() => {
      const u = String(r.pageUrl || '').trim();
      if (!u) return '';
      try { const parsed = new URL(u); return (parsed.origin + parsed.pathname).slice(0, 180); } catch { return u.split(/[?#]/)[0].slice(0, 180); }
    })(),
    ok: r.ok === true,
    code: String(r.code || (r.ok ? 'ok' : 'error')).slice(0, 40),
    latencyMs: Number.isFinite(latency) && latency >= 0 ? Math.round(latency) : 0,
    replyPreview: String(r.replyPreview || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    diagnostic: String(r.diagnostic || '').replace(/\s+/g, ' ').trim().slice(0, 220),
  };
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
    showWindowOnAsk: false,
    allowScreenshot: true,
    mcpEnabled: false,
    mcpPort: 19480,
    mcpTunnelMode: 'quick',
    mcpAutoMission: false,
    mcpFixedPublicUrl: '',
    accounts: [],
    logs: [],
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
  const logs = Array.isArray(raw.logs)
    ? raw.logs.filter(x => x && typeof x === 'object').slice(0, 300).map(normalizeMuseCallLog)
    : [];
  const rawPort = Number(raw.mcpPort);
  const mcpPort = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : 19480;
  const mcpTunnelMode = ['quick', 'named', 'local'].includes(String(raw.mcpTunnelMode || '')) ? String(raw.mcpTunnelMode) : 'quick';
  const rawFixed = String(raw.mcpFixedPublicUrl || '').trim();
  const mcpFixedPublicUrl = /^https:\/\/[a-z0-9.-]+(?:\/.*)?$/i.test(rawFixed) ? rawFixed.replace(/\/+$/, '').slice(0, 240) : '';
  return {
    enabled: raw.enabled === true,
    portalUrl,
    preferOverApiKeys: raw.preferOverApiKeys !== false,
    assistPublish: raw.assistPublish !== false,
    assistEdit: raw.assistEdit !== false,
    museAgentFirst: raw.museAgentFirst !== false,
    showWindowOnAsk: raw.showWindowOnAsk === true,
    allowScreenshot: raw.allowScreenshot !== false,
    mcpEnabled: raw.mcpEnabled === true,
    mcpPort,
    mcpTunnelMode,
    mcpAutoMission: raw.mcpAutoMission === true,
    mcpFixedPublicUrl,
    accounts: accounts.slice(0, 100),
    logs,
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
      if (Object.hasOwn(patch, 'showWindowOnAsk')) pool.showWindowOnAsk = patch.showWindowOnAsk === true;
      if (Object.hasOwn(patch, 'allowScreenshot')) pool.allowScreenshot = patch.allowScreenshot !== false;
      if (Object.hasOwn(patch, 'portalUrl')) pool.portalUrl = validateMusePortalUrl(patch.portalUrl);
      if (Object.hasOwn(patch, 'mcpEnabled')) pool.mcpEnabled = patch.mcpEnabled === true;
      if (Object.hasOwn(patch, 'mcpAutoMission')) pool.mcpAutoMission = patch.mcpAutoMission === true;
      if (Object.hasOwn(patch, 'mcpTunnelMode') && ['quick', 'named', 'local'].includes(String(patch.mcpTunnelMode || ''))) {
        pool.mcpTunnelMode = String(patch.mcpTunnelMode);
      }
      if (Object.hasOwn(patch, 'mcpPort')) {
        const pt = Number(patch.mcpPort);
        if (Number.isInteger(pt) && pt >= 1024 && pt <= 65535) pool.mcpPort = pt;
      }
      if (Object.hasOwn(patch, 'mcpFixedPublicUrl')) {
        const rawFixed = String(patch.mcpFixedPublicUrl || '').trim();
        pool.mcpFixedPublicUrl = /^https:\/\/[a-z0-9.-]+(?:\/.*)?$/i.test(rawFixed) ? rawFixed.replace(/\/+$/, '').slice(0, 240) : '';
      }
    });
    logger?.info?.('muse-pool:config', JSON.stringify({ enabled: next.enabled, preferOverApiKeys: next.preferOverApiKeys, assistPublish: next.assistPublish, assistEdit: next.assistEdit, museAgentFirst: next.museAgentFirst, showWindowOnAsk: next.showWindowOnAsk, mcpEnabled: next.mcpEnabled, mcpAutoMission: next.mcpAutoMission, mcpTunnelMode: next.mcpTunnelMode }));
    return getSnapshot();
  }

  function recordCallLog(entry = {}) {
    const norm = normalizeMuseCallLog({ ...entry, at: entry.at || new Date(clock()).toISOString() });
    updatePool('记录 Muse AI 调用日志', pool => {
      if (!Array.isArray(pool.logs)) pool.logs = [];
      pool.logs.unshift(norm);
      if (pool.logs.length > 300) pool.logs = pool.logs.slice(0, 300);
    });
    return norm;
  }

  function clearLogs() {
    updatePool('清空 Muse AI 调用日志', pool => {
      pool.logs = [];
    });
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
        const bodyText = String(document.body?.innerText || '').slice(0, 2600);
        const isRegionBlocked = /not available in your (?:country|region)|unavailable in your region|所在地区暂不支持|所在地区不支持/i.test(bodyText);
        const hasPasswordOrEmailLogin = Boolean(document.querySelector('input[type="password"], input[type="email"], input[name="email"], input[autocomplete="username"], input[placeholder*="手机号或邮箱"], input[placeholder*="Email"], input[placeholder*="Phone"]'));
        const hasLoggedInUi = /已连接|已連線|预定任务|預定任務|所有预定任务|新对话|新對話|新建对话|new\\s*chat|scheduled\\s*tasks|退出登录|登出|log\\s*out|sign\\s*out|批准记录|需要审核|mcp/i.test(bodyText);
        const hasLoginHeadline = /登录或创建账户|登入或建立帳戶|sign in to|log in to|continue with meta|登录\\s*muse/i.test(bodyText);
        const composer = [...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')]
          .find(el => {
            const r = el.getBoundingClientRect();
            if (r.width < 60 || r.height < 16) return false;
            const st = getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity || 1) < 0.1) return false;
            const ph = String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('aria-placeholder') || '');
            if (/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph)) return false;
            return true;
          });
        const hasLoginForm = hasPasswordOrEmailLogin || (hasLoginHeadline && !composer && !hasLoggedInUi);
        const loggedInNoComposer = Boolean(!composer && !hasLoginForm && (hasLoggedInUi || /muse\\.ai/i.test(url)));
        return { url, isRegionBlocked, hasLoginForm, hasLoggedInUi, loggedInNoComposer, hasComposer: Boolean(composer) };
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
          if (!wasReady && p.enabled !== true) {
            p.enabled = true;
          }
        } else if (probe.hasLoginForm) {
          row.status = 'needs_login';
          row.statusMessage = '尚未登录，请点击「打开登录」在弹窗内完成登录';
        } else if (probe.hasLoggedInUi && row.status !== 'ready') {
          // V8.1.88: 明确已登录（例如看到「已连接 / 预定任务」侧栏），只是暂时停在子页面，绝不误判为未登录！
          row.status = 'ready';
          row.statusMessage = '已登录（将自动切回主聊天页）';
          row.lastError = '';
        }
      });
      return probe;
    } catch {
      return null;
    }
  }

  // V8.1.88: 智能等待并自动恢复 Muse 主聊天输入框：
  // 解决「明明已登录（⚡已连接），但停在任务详情/侧栏子页面时，点测试 0.1 秒误报会话已退出」的顽疾！
  async function ensureComposerReady(id, win, portalUrl, { maxWaitMs = 12000 } = {}) {
    let probe = null;
    let loginFormHits = 0;
    let recoveredOnce = false;
    const deadline = Date.now() + Math.max(4000, maxWaitMs);
    const recoverAt = Date.now() + 2200;

    while (Date.now() < deadline) {
      probe = await inspectWindowLogin(id);
      if (probe?.hasComposer) return { ok: true, probe };
      if (probe?.isRegionBlocked) {
        return { ok: false, code: 'region_blocked', message: '当前网络暂不可访问 Muse，请检查网络连接或独立代理设置。', probe };
      }
      if (probe?.hasLoginForm) {
        loginFormHits++;
        if (loginFormHits >= 5) {
          return { ok: false, code: 'needs_login', message: 'Muse 账号尚未登录或会话已过期，请点击「打开登录」重新登录。', probe };
        }
      } else if (!recoveredOnce && Date.now() >= recoverAt) {
        recoveredOnce = true;
        // 账号已登录但当前页没有聊天输入框（如停留在「预定任务/审核记录/单条任务详情」子视图）→ 先尝试点击返回聊天/新对话，再温和重载官方主入口（保留登录 Cookie）
        const wc = win.webContents;
        const clickedBack = await wc.executeJavaScript(`(() => {
          const re = /new\\s*chat|chat|新对话|新對話|新建对话|发起新对话|返回聊天|开始对话|聊天/i;
          const btns = [...document.querySelectorAll('a, button, [role="button"]')].filter(el => {
            const r = el.getBoundingClientRect();
            if (r.width < 18 || r.height < 18 || r.width > 280 || r.height > 80) return false;
            const st = getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
            const lbl = (String(el.getAttribute('aria-label') || '') + ' ' + String(el.innerText || '')).trim();
            return re.test(lbl);
          });
          if (!btns.length) return false;
          try { btns[0].click(); return true; } catch { return false; }
        })()`, true).catch(() => false);
        if (clickedBack) {
          await new Promise(r => setTimeout(r, 1200));
          probe = await inspectWindowLogin(id);
          if (probe?.hasComposer) return { ok: true, probe };
        }
        try {
          const target = validateMusePortalUrl(portalUrl || DEFAULT_MUSE_PORTAL_URL);
          await win.loadURL(target).catch(() => {});
          await new Promise(r => setTimeout(r, 1400));
        } catch {}
      }
      await new Promise(r => setTimeout(r, 350));
    }

    if (probe?.hasLoginForm) {
      return { ok: false, code: 'needs_login', message: 'Muse 账号尚未登录或会话已过期，请点击「打开登录」重新登录。', probe };
    }
    return {
      ok: false,
      code: 'composer_not_found',
      message: '当前页面未见聊天输入框（账号可能已登录但停在子页面，点「查看窗口」切回聊天主页再试）。',
      diagnostic: `url=${probe?.url || ''} loggedInUi=${Boolean(probe?.hasLoggedInUi)}`,
      probe,
    };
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

  async function showAccountWindow(id) {
    const win = await ensureSandboxWindow(id, { show: true });
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } catch {}
    await inspectWindowLogin(id).catch(() => {});
    return getSnapshot();
  }

  function sendNativeClick(wc, x, y) {
    if (!wc || typeof wc.sendInputEvent !== 'function') return;
    const rx = Math.max(2, Math.round(Number(x) || 0));
    const ry = Math.max(2, Math.round(Number(y) || 0));
    if (!rx || !ry) return;
    try { wc.sendInputEvent({ type: 'mouseMove', x: rx, y: ry }); } catch {}
    try { wc.sendInputEvent({ type: 'mouseDown', x: rx, y: ry, button: 'left', clickCount: 1 }); } catch {}
    try { wc.sendInputEvent({ type: 'mouseUp', x: rx, y: ry, button: 'left', clickCount: 1 }); } catch {}
  }

  function sendNativeKey(wc, keyCode, modifiers = []) {
    if (!wc || typeof wc.sendInputEvent !== 'function') return;
    try { wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); } catch {}
    try { wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); } catch {}
  }

  function sendNativeChar(wc, ch) {
    if (!wc || typeof wc.sendInputEvent !== 'function' || !ch) return;
    try { wc.sendInputEvent({ type: 'char', keyCode: String(ch) }); } catch {}
  }

  // V8.1.87 / V8.1.88: 仅在对话确实过长时自动开启新对话；平时保留热对话（尤其是已绑定 MCP 的对话，绝不强行刷新踢出！）
  async function tryStartFreshMuseChat(win, wc, portalUrl, { force = false, maxLen = 14000, allowReload = true } = {}) {
    try {
      const curLen = await wc.executeJavaScript(`String(document.body?.innerText || '').length`, true).catch(() => 0);
      if (!force && curLen <= maxLen) return { reset: false, beforeLen: curLen };
      if (force && curLen <= 2000) return { reset: false, beforeLen: curLen };

      const clickedNew = await wc.executeJavaScript(`(() => {
        const re = /^(?:new\\s*chat|start\\s*new\\s*chat|新对话|新對話|新建对话|开启新对话|開始新對話|发起新对话)$/i;
        const looseRe = /new\\s*chat|新对话|新對話|新建对话|开启新对话/i;
        const btns = [...document.querySelectorAll('button, a, [role="button"]')].filter(el => {
          const r = el.getBoundingClientRect();
          if (r.width < 16 || r.height < 16 || r.width > 280 || r.height > 80) return false;
          const st = getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity || 1) < 0.2) return false;
          const lbl = (String(el.getAttribute('aria-label') || '') + ' ' + String(el.getAttribute('title') || '') + ' ' + String(el.innerText || '')).trim();
          return re.test(lbl) || looseRe.test(lbl);
        });
        if (!btns.length) return { clicked: false };
        const btn = btns[0];
        const r = btn.getBoundingClientRect();
        try { btn.click(); } catch {}
        return { clicked: true, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
      })()`, true).catch(() => ({ clicked: false }));

      if (clickedNew?.clicked) {
        if (clickedNew.bx > 0 && clickedNew.by > 0) sendNativeClick(wc, clickedNew.bx, clickedNew.by);
        await new Promise(r => setTimeout(r, 850));
        const afterLen = await wc.executeJavaScript(`String(document.body?.innerText || '').length`, true).catch(() => curLen);
        if (afterLen < Math.max(3000, curLen * 0.65)) {
          return { reset: true, method: 'new-chat-btn', beforeLen: curLen, afterLen };
        }
      }

      // 若页面没有明显「新对话」按钮且对话已明显膨胀，且允许重载，安全重载官方入口开启干净对话（Cookie 完整保留，无需重登）
      if (allowReload && (curLen > maxLen + 2000 || force)) {
        const target = validateMusePortalUrl(portalUrl || DEFAULT_MUSE_PORTAL_URL);
        await win.loadURL(target).catch(() => {});
        const deadline = Date.now() + 6500;
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 300));
          const ready = await wc.executeJavaScript(`Boolean([...document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')].find(el => { const r = el.getBoundingClientRect(); return r.width >= 60 && r.height >= 16; }))`, true).catch(() => false);
          if (ready) return { reset: true, method: 'reload-portal', beforeLen: curLen };
        }
      }
      return { reset: false, beforeLen: curLen };
    } catch {
      return { reset: false, beforeLen: 0 };
    }
  }

  async function askViaWindow(acc, sanitizedPrompt, {
    imageBase64 = '',
    mimeType = 'image/jpeg',
    expectJson = true,
    timeoutMs = 0,
    showWindow = false,
    freshChat = false,
    maxChatLenBeforeReset = 14000,
    allowReloadOnReset = true,
    watchDone = null,
    getLastToolAt = null,
    firstToolTimeoutMs = 0,
    maxActiveMs = 0,
  } = {}) {
    const poolSnap = readPool();
    const shouldShow = Boolean(showWindow || poolSnap.showWindowOnAsk);
    const win = await ensureSandboxWindow(acc.id, { show: shouldShow });
    // V8.1.88: 自动等待 SPA 渲染，若已登录但停在子页面则自动切回主聊天页，绝不再把已登录误判为未登录！
    const readyRes = await ensureComposerReady(acc.id, win, poolSnap.portalUrl || DEFAULT_MUSE_PORTAL_URL, { maxWaitMs: 12000 });
    if (!readyRes.ok) {
      throw Object.assign(new Error(readyRes.message || '未能进入 Muse 聊天输入框'), {
        code: readyRes.code || 'composer_not_found',
        diagnostic: readyRes.diagnostic || '',
      });
    }

    const wc = win.webContents;
    try { if (typeof wc.focus === 'function') wc.focus(); } catch {}

    // V8.1.88: 热对话优先复用，仅在对话过长时清理，MCP 任务绝不强行重载踢出已绑定的对话！
    const freshInfo = await tryStartFreshMuseChat(win, wc, poolSnap.portalUrl || DEFAULT_MUSE_PORTAL_URL, {
      force: Boolean(freshChat),
      maxLen: maxChatLenBeforeReset,
      allowReload: allowReloadOnReset,
    });

    // 1. 生成本轮唯一尾标 [T:xxxxxx]（绝不放在最末字节，并同时支持 bareTag T:xxxxxx 容错匹配！）
    const turnId = crypto.randomBytes(3).toString('hex');
    const turnTag = '[T:' + turnId + ']';
    const bareTag = 'T:' + turnId;
    const turnSuffix = expectJson ? ' 请直接输出纯JSON。' : ' 请直接回复。';
    const wirePrompt = `${sanitizedPrompt}\n${turnTag}${turnSuffix}`;

    // 2. 定位聊天输入框并拍摄发送前页面快照（支持任意 Meta/Muse DOM 结构，绝不只看 <main>）
    const prep = await wc.executeJavaScript(`(async ({ imageBase64, mimeType }) => {
      const findComposer = () => {
        const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .map(el => {
            const r = el.getBoundingClientRect();
            const ph = String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('aria-placeholder') || '');
            return { el, r, ph };
          })
          .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
        if (!list.length) return null;
        // 优先选择视口中下方、宽度更大的主聊天输入框
        list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
        return list[0].el;
      };
      const composer = findComposer();
      if (!composer) return { ok: false, code: 'no_composer', url: String(location.href || '') };

      let attachedImg = false;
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
            attachedImg = true;
            await new Promise(r => setTimeout(r, 900));
          }
        } catch {}
      }

      const beforeBlocks = [...document.querySelectorAll('article, [data-testid*="message"], [role="listitem"], [role="log"] *, [dir="auto"], pre, code, p, main *')]
        .map(el => String(el.innerText || '').trim())
        .filter(t => t.length >= 6 && t.length <= 24000)
        .slice(-60);
      const beforeBody = String(document.body?.innerText || '');
      const rect = composer.getBoundingClientRect();
      return {
        ok: true,
        url: String(location.href || ''),
        tag: String(composer.tagName || '').toLowerCase(),
        role: String(composer.getAttribute('role') || ''),
        isLexical: composer.getAttribute('data-lexical-editor') === 'true',
        cx: Math.round(rect.left + Math.min(rect.width * 0.5, 160)),
        cy: Math.round(rect.top + rect.height / 2),
        attachedImg,
        beforeBlocks,
        beforeBodyLen: beforeBody.length,
        beforeBodyTail: beforeBody.slice(-8000),
      };
    })(${JSON.stringify({ imageBase64: imageBase64 || '', mimeType })})`, true);

    if (!prep?.ok) {
      throw Object.assign(new Error('当前页面未见聊天输入框（未能定位 Muse 网页对话框，请点「查看窗口」切回主聊天页）。'), { code: 'composer_not_found', diagnostic: `url=${prep?.url || ''}` });
    }

    const beforeJsonSet = new Set(extractBalancedJsonObjects(prep.beforeBodyTail || '').map(x => x.text));
    const beforeSet = new Set(Array.isArray(prep.beforeBlocks) ? prep.beforeBlocks : []);

    // 3. 四层渐进式真实输入（解决隐藏 Electron 窗口下 Meta Lexical / React 受控输入框不触发状态更新的顽疾）
    sendNativeClick(wc, prep.cx, prep.cy);
    await new Promise(r => setTimeout(r, 120));
    sendNativeKey(wc, 'a', ['control']);
    sendNativeKey(wc, 'Backspace');
    await new Promise(r => setTimeout(r, 80));

    const layer1 = await wc.executeJavaScript(`(({ prompt }) => {
      const findComposer = () => {
        const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
          .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
        list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
        return list[0]?.el || null;
      };
      const composer = findComposer();
      if (!composer) return { ok: false, len: 0, method: 'none' };
      composer.focus();
      const readLen = () => String(composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT' ? composer.value : (composer.innerText || composer.textContent || '')).trim().length;
      let method = '';
      if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
        const proto = composer.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(composer, prompt);
        else composer.value = prompt;
        composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt, inputType: 'insertFromPaste' }));
        composer.dispatchEvent(new Event('change', { bubbles: true }));
        method = 'native-setter';
      } else {
        // 先清空再派发真实 ClipboardEvent('paste') —— Meta Lexical 编辑器原生拦截 paste 事件并即时更新 EditorState
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(composer);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {}
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', prompt);
          const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
          composer.dispatchEvent(ev);
          method = 'clipboard-paste';
        } catch {}
      }
      return { ok: true, len: readLen(), method };
    })(${JSON.stringify({ prompt: wirePrompt })})`, true).catch(() => ({ ok: false, len: 0, method: 'err' }));

    let insertedLen = Number(layer1?.len) || 0;
    let inputMethod = layer1?.method || '';
    const minNeed = Math.min(20, Math.max(5, Math.floor(wirePrompt.length * 0.25)));

    // Layer 2: 若粘贴未进 Lexical（或隐藏窗口下需要原生 IME），直接调用 Electron 原生 webContents.insertText()
    if (insertedLen < minNeed && typeof wc.insertText === 'function') {
      try {
        sendNativeClick(wc, prep.cx, prep.cy);
        await new Promise(r => setTimeout(r, 80));
        await wc.insertText(wirePrompt);
        await new Promise(r => setTimeout(r, 150));
        insertedLen = await wc.executeJavaScript(`(() => {
          const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
            .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
            .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
          list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
          const c = list[0]?.el;
          if (!c) return 0;
          return String(c.tagName === 'TEXTAREA' || c.tagName === 'INPUT' ? c.value : (c.innerText || c.textContent || '')).trim().length;
        })()`, true).catch(() => 0);
        inputMethod = 'electron-insertText';
      } catch {}
    }

    // Layer 3: execCommand 兜底
    if (insertedLen < minNeed) {
      insertedLen = await wc.executeJavaScript(`(({ prompt }) => {
        const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
          .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
        list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
        const c = list[0]?.el;
        if (!c) return 0;
        c.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, prompt);
        c.dispatchEvent(new InputEvent('input', { bubbles: true, data: prompt, inputType: 'insertText' }));
        return String(c.tagName === 'TEXTAREA' || c.tagName === 'INPUT' ? c.value : (c.innerText || c.textContent || '')).trim().length;
      })(${JSON.stringify({ prompt: wirePrompt })})`, true).catch(() => 0);
      inputMethod = 'execCommand';
    }

    if (insertedLen < 5) {
      throw Object.assign(
        new Error('未能将指令填入 Muse 对话输入框，请点击「查看窗口」确认 Muse 已进入聊天界面。'),
        { code: 'input_failed', diagnostic: `url=${prep.url} tag=${prep.tag} role=${prep.role} method=${inputMethod}` }
      );
    }

    // V8.1.87: 原生 <textarea>/<input> 已通过 native-setter + InputEvent 完整写入，绝不再补发 Space+Backspace（旧版 Space 未打进字符导致 Backspace 误删了 [T:xxxxxx] 的右括号 ]！）
    // 仅对 contenteditable/Lexical 富文本框，先发送真实字符事件 sendNativeChar(' ') 再删该空格以激活脏状态。
    if (prep.tag !== 'textarea' && prep.tag !== 'input') {
      sendNativeChar(wc, ' ');
      await new Promise(r => setTimeout(r, 60));
      sendNativeKey(wc, 'Backspace');
      await new Promise(r => setTimeout(r, 180));
    } else {
      await new Promise(r => setTimeout(r, 120));
    }

    // 4. 十层祖先 + 几何邻域定位发送按钮 + 原生鼠标点击 + Return/Ctrl+Return 补发，并在 6 秒内快速校验是否真正发出
    const findAndClickSend = async () => {
      const btnInfo = await wc.executeJavaScript(`(() => {
        const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
          .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
        list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
        const composer = list[0]?.el || null;
        if (!composer) return { found: false, label: 'no-composer' };
        const cr = composer.getBoundingClientRect();
        const badRe = /attach|upload|image|photo|file|voice|mic|audio|close|dismiss|cancel|stop|new\s*chat|menu|sidebar|setting|theme|history|copy|share|thumb|emoji|plus|add|附件|图片|照片|文件|语音|麦克风|关闭|取消|停止|新对话|菜单|设置|复制|分享|表情|添加/i;
        const goodRe = /^(?:send|submit|ask|发送|傳送|發送|提交|询问|提问|继续)$/i;
        const goodLooseRe = /send\s*(?:message|prompt)|ask\s*muse|发送消息|发送提示|提交问题|发送/i;

        const isEnabledBtn = b => {
          if (!b || b === composer || composer.contains(b)) return false;
          if (b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
          const r = b.getBoundingClientRect();
          if (r.width < 16 || r.height < 16 || r.width > 220 || r.height > 90) return false;
          const st = getComputedStyle(b);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity || 1) < 0.2) return false;
          return true;
        };

        const allBtns = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(isEnabledBtn);
        // 4a. 精确文字 / aria-label 命中
        let sendBtn = allBtns.find(b => {
          const lbl = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.getAttribute('title') || '') + ' ' + String(b.innerText || '')).trim();
          return (goodRe.test(lbl) || goodLooseRe.test(lbl)) && !badRe.test(lbl);
        }) || null;

        // 4b. 沿输入框向上走最多 10 层容器（高度 <= 380px）找最右侧非附件按钮
        if (!sendBtn) {
          let scope = composer.parentElement;
          for (let depth = 0; depth < 10 && scope && scope !== document.body; depth++, scope = scope.parentElement) {
            const sr = scope.getBoundingClientRect();
            if (sr.height > 380) break;
            const near = [...scope.querySelectorAll('button[type="submit"], button, [role="button"]')].filter(b => {
              if (!isEnabledBtn(b)) return false;
              const lbl = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.getAttribute('title') || '') + ' ' + String(b.innerText || '')).trim();
              if (badRe.test(lbl)) return false;
              return true;
            });
            if (near.length) {
              near.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
              sendBtn = near[0];
              break;
            }
          }
        }

        // 4c. 几何邻域（输入框同一水平带 ±90px 内右侧的图标按钮）
        if (!sendBtn) {
          const geo = allBtns.filter(b => {
            const r = b.getBoundingClientRect();
            const lbl = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.innerText || '')).trim();
            if (badRe.test(lbl)) return false;
            const vOverlap = r.bottom >= cr.top - 90 && r.top <= cr.bottom + 90;
            const rightSide = r.left >= cr.left + cr.width * 0.45 && r.left <= cr.right + 160;
            return vOverlap && rightSide;
          });
          if (geo.length) {
            geo.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
            sendBtn = geo[0];
          }
        }

        if (!sendBtn) return { found: false, label: 'not-found', btnCount: allBtns.length };
        const br = sendBtn.getBoundingClientRect();
        const label = (String(sendBtn.getAttribute('aria-label') || '') || String(sendBtn.innerText || '') || sendBtn.tagName).trim().slice(0, 40);
        try { sendBtn.click(); } catch {}
        return { found: true, label, bx: Math.round(br.left + br.width / 2), by: Math.round(br.top + br.height / 2) };
      })()`, true).catch(() => ({ found: false, label: 'eval-err' }));
      if (btnInfo?.found && btnInfo.bx > 0 && btnInfo.by > 0) {
        sendNativeClick(wc, btnInfo.bx, btnInfo.by);
      }
      return btnInfo;
    };

    const checkSubmitted = async () => wc.executeJavaScript(`(({ turnTag, bareTag, insertedLen }) => {
      const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
        .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
        .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
      list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
      const c = list[0]?.el || null;
      const compText = c ? String(c.tagName === 'TEXTAREA' || c.tagName === 'INPUT' ? c.value : (c.innerText || c.textContent || '')).trim() : '';
      const composerCleared = compText.length < Math.max(12, Math.floor(insertedLen * 0.35));
      const body = String(document.body?.innerText || '');
      const bodyWithoutComp = compText ? body.replace(compText, '') : body;
      const markerInBody = bodyWithoutComp.includes(turnTag) || bodyWithoutComp.includes(bareTag);
      const hasStopBtn = [...document.querySelectorAll('button, [role="button"]')].some(b => {
        const lbl = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.innerText || '')).trim();
        return /stop\s*(?:generating|response)?|停止生成|停止回复|暂停/i.test(lbl);
      });
      return { submitted: composerCleared || markerInBody || hasStopBtn, composerCleared, markerInBody, hasStopBtn, compLen: compText.length };
    })(${JSON.stringify({ turnTag, bareTag, insertedLen })})`, true).catch(() => ({ submitted: false }));

    let btnInfo = await findAndClickSend();
    await new Promise(r => setTimeout(r, 240));
    let sub = await checkSubmitted();
    if (!sub?.submitted) {
      // 补发原生 Return
      sendNativeClick(wc, prep.cx, prep.cy);
      await new Promise(r => setTimeout(r, 60));
      sendNativeKey(wc, 'Return');
      await new Promise(r => setTimeout(r, 320));
      sub = await checkSubmitted();
    }
    if (!sub?.submitted) {
      // 再补发 Ctrl+Return + 重新扫描发送按钮（例如图片刚传完按钮才点亮）
      sendNativeKey(wc, 'Return', ['control']);
      await new Promise(r => setTimeout(r, 260));
      btnInfo = await findAndClickSend();
      await new Promise(r => setTimeout(r, 320));
      sub = await checkSubmitted();
    }
    const submitDeadline = Date.now() + 2800;
    while (!sub?.submitted && Date.now() < submitDeadline) {
      await new Promise(r => setTimeout(r, 260));
      sub = await checkSubmitted();
    }
    if (!sub?.submitted) {
      const diag = `url=${prep.url} tag=${prep.tag} input=${inputMethod}(${insertedLen}) btn=${btnInfo?.found ? btnInfo.label : 'none'} compLeft=${sub?.compLen ?? '?'}`;
      throw Object.assign(
        new Error('未能将指令提交到 Muse 聊天框（输入框未清空，发送按钮可能未触发），请点「查看窗口」核对页面状态。'),
        { code: 'send_not_submitted', diagnostic: diag }
      );
    }

    // 5. 全 DOM 无关的高速回复监听（V8.1.88：180ms 极速轮询 + MCP 首工具 14 秒快速止损不再死等 36 秒 + 非工具回复秒切）
    const waitMs = Math.max(8000, Number(timeoutMs) || (expectJson ? 22000 : 95000));
    const maxGraceMs = expectJson ? 6000 : 15000;
    const missionStartMs = Date.now();
    const baseDeadline = missionStartMs + waitMs;
    const hardDeadline = baseDeadline + maxGraceMs;
    const activeHardCap = maxActiveMs > 0 ? (missionStartMs + Math.max(waitMs, maxActiveMs)) : hardDeadline;
    const firstToolLimitMs = typeof getLastToolAt === 'function' && Number(firstToolTimeoutMs) > 0 ? Number(firstToolTimeoutMs) : 0;
    const promptHead = String(sanitizedPrompt || '').slice(0, 60);
    const promptJsonSet = new Set(extractBalancedJsonObjects(wirePrompt).map(x => x.text));
    const excludeJsonSet = new Set([...beforeJsonSet, ...promptJsonSet]);
    const promptLineSet = new Set(
      wirePrompt.split('\n').map(l => l.trim()).filter(l => l.length >= 6)
    );
    let lastReply = '';
    let stableTicks = 0;
    let lastWatchCheckAt = 0;
    let mcpEverFired = false;
    let lastDiag = { streaming: false, afterLen: 0, tail: '', foundTurnNode: false };

    while (Date.now() < activeHardCap) {
      const nowTick = Date.now();
      const lastToolAt = typeof getLastToolAt === 'function' ? Number(getLastToolAt() || 0) : 0;
      if (lastToolAt > missionStartMs) mcpEverFired = true;
      const mcpActiveRecently = mcpEverFired && (nowTick - lastToolAt) < 20000;

      // V8.1.88: MCP 派单快速止损 —— 若超过 firstToolTimeoutMs（默认 14 秒）仍未收到 Muse 的第一次 MCP 工具调用，立刻收兵切内置极速引擎，绝不卡死 36 秒！
      if (firstToolLimitMs > 0 && !mcpEverFired) {
        const elapsed = nowTick - missionStartMs;
        if (elapsed >= firstToolLimitMs + (lastDiag.streaming ? 3000 : 0)) {
          const diagStr = `submitted=true fresh=${freshInfo?.reset ? freshInfo.method : 'no'} mcpTools=0 elapsed=${elapsed}ms streaming=${lastDiag.streaming} afterLen=${lastDiag.afterLen}${lastDiag.tail ? ` tail="${lastDiag.tail}"` : ''}`;
          throw Object.assign(
            new Error(`等待 Muse 首次调用 MCP 工具超过 ${Math.round(firstToolLimitMs / 1000)} 秒，已自动秒切内置极速引擎`),
            { code: 'mcp_first_tool_timeout', diagnostic: diagStr }
          );
        }
      }
      if (nowTick >= hardDeadline && !mcpActiveRecently) break;
      if (nowTick >= baseDeadline && !lastDiag.streaming && !mcpActiveRecently) break;

      if (typeof watchDone === 'function' && nowTick - lastWatchCheckAt >= 500) {
        lastWatchCheckAt = nowTick;
        try {
          if (await watchDone()) {
            return '{"action":"done","reason":"Muse 已通过 MCP 工具完成操作并核验生效"}';
          }
        } catch {}
      }

      await new Promise(r => setTimeout(r, 180));
      const snap = await wc.executeJavaScript(`(({ expectJson, promptHead, turnTag, bareTag, turnSuffix }) => {
        const list = [...document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"][data-lexical-editor="true"], [contenteditable="true"]')]
          .map(el => ({ el, r: el.getBoundingClientRect(), ph: String(el.getAttribute('placeholder') || el.getAttribute('aria-label') || '') }))
          .filter(({ r, ph }) => r.width >= 80 && r.height >= 18 && !/email|phone|password|手机号|邮箱|密码|搜索|search/i.test(ph));
        list.sort((a, b) => (b.r.bottom + b.r.width * 0.25) - (a.r.bottom + a.r.width * 0.25));
        const composerEl = list[0]?.el || null;
        const compText = composerEl
          ? String(composerEl.tagName === 'TEXTAREA' || composerEl.tagName === 'INPUT' ? composerEl.value : (composerEl.innerText || composerEl.textContent || '')).trim()
          : '';
        const body = String(document.body?.innerText || '');
        const rateLimited = /too many requests|rate limit|try again later|请求过于频繁|额度已用完|稍后再试/i.test(body.slice(-900));
        const streaming = [...document.querySelectorAll('button, [role="button"], [aria-busy="true"]')].some(b => {
          if (b.getAttribute?.('aria-busy') === 'true') return true;
          const lbl = (String(b.getAttribute('aria-label') || '') + ' ' + String(b.innerText || '')).trim();
          return /stop\s*(?:generating|response)?|停止生成|停止回复|思考中|正在思考|thinking|generating/i.test(lbl);
        });

        // 定位我方最后一次提问气泡里的唯一尾标 [T:xxxxxx]（或容错 bareTag T:xxxxxx）DOM 节点
        let turnNode = null;
        const allCandidates = [...document.querySelectorAll('p, div, span, pre, code, li, article, [dir="auto"], [data-testid*="message"]')];
        for (let i = allCandidates.length - 1; i >= 0; i--) {
          const el = allCandidates[i];
          if (composerEl && (el === composerEl || composerEl.contains(el) || el.contains(composerEl))) continue;
          const t = String(el.textContent || '');
          if ((t.includes(turnTag) || t.includes(bareTag)) && t.length <= 16000) {
            turnNode = el;
            break;
          }
        }

        // 通道 A：直接从本轮唯一尾标之后截取整页可见文字（100% 跳过我方整条提问气泡！）
        let afterMarker = '';
        let markerIdx = body.lastIndexOf(turnTag);
        let markerLen = turnTag.length;
        if (markerIdx < 0) {
          markerIdx = body.lastIndexOf(bareTag);
          markerLen = bareTag.length;
        }
        if (markerIdx >= 0) {
          afterMarker = body.slice(markerIdx + markerLen).replace(/^\]/, '').trim();
          const cleanSuffix = String(turnSuffix || '').trim();
          if (cleanSuffix && afterMarker.startsWith(cleanSuffix)) {
            afterMarker = afterMarker.slice(cleanSuffix.length).trim();
          }
          if (compText && afterMarker.endsWith(compText)) {
            afterMarker = afterMarker.slice(0, afterMarker.length - compText.length).trim();
          }
          afterMarker = afterMarker.replace(/(?:Muse\s*(?:可能会出错|can make mistakes|AI)|Ask anything|输入消息|发送消息|按 Enter 发送)[\s\S]{0,80}$/i, '').trim();
        }

        // 通道 B：仅采集在 DOM 文档顺序上严格位于 turnNode 之后的新回复气泡节点
        const maxLen = expectJson ? 6000 : 30000;
        const nodes = [];
        for (const el of allCandidates) {
          if (composerEl && (el === composerEl || composerEl.contains(el) || el.contains(composerEl))) continue;
          if (turnNode) {
            if (el === turnNode || turnNode.contains(el) || el.contains(turnNode)) continue;
            const pos = turnNode.compareDocumentPosition(el);
            if (!(pos & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
          }
          const t = String(el.innerText || '').trim();
          if (t.length < 6 || t.length > maxLen) continue;
          if (compText && t === compText) continue;
          if (t.includes(turnTag) || t.includes(bareTag) || t.includes('【严格隔离') || (promptHead && t.startsWith(promptHead))) continue;
          nodes.push(t);
        }

        return { rateLimited, streaming, foundTurnNode: Boolean(turnNode) || markerIdx >= 0, afterMarker: afterMarker.slice(0, maxLen), nodes: nodes.slice(-24) };
      })(${JSON.stringify({ expectJson: Boolean(expectJson), promptHead, turnTag, bareTag, turnSuffix })})`, true).catch(() => null);

      if (!snap) continue;
      if (snap.rateLimited) {
        throw Object.assign(new Error('Muse 账号触发频率限制，已自动进入冷却。'), { code: 'rate_limit' });
      }

      const afterText = String(snap.afterMarker || '').trim();
      const freshNodes = (snap.nodes || []).filter(t => !promptLineSet.has(t) && !wirePrompt.includes(t) && (snap.foundTurnNode || !beforeSet.has(t)));
      lastDiag = {
        streaming: Boolean(snap.streaming),
        foundTurnNode: Boolean(snap.foundTurnNode),
        afterLen: afterText.length,
        tail: (afterText || freshNodes[freshNodes.length - 1] || '').replace(/\s+/g, ' ').slice(-110),
      };

      if (expectJson) {
        // V8.1.87: 严格位于本轮尾标之后的文字属于全新回复，仅排除本轮提示词 JSON，绝不再用 beforeJsonSet 误杀相同有效回复！
        const hitA = afterText ? pickReplyJsonFromText(afterText, promptJsonSet) : '';
        if (hitA) return hitA;
        const nodeExclude = snap.foundTurnNode ? promptJsonSet : excludeJsonSet;
        for (let i = freshNodes.length - 1; i >= 0; i--) {
          const hitB = pickReplyJsonFromText(freshNodes[i], nodeExclude);
          if (hitB) return hitB;
        }
        const nonJsonCand = afterText || freshNodes[freshNodes.length - 1] || '';
        if (nonJsonCand && nonJsonCand === lastReply && !snap.streaming) {
          stableTicks++;
          if (stableTicks >= 4) {
            const looseJson = pickReplyJsonFromText(nonJsonCand, promptJsonSet);
            if (looseJson) return looseJson;
            // V8.1.88: 若在 MCP 派单模式下 Muse 已经说完了纯文字回复且从未调用任何 MCP 工具（例如反问用户或说明未连上），立刻早退切内置极速引擎，不再白等！
            if (firstToolLimitMs > 0 && !mcpEverFired && nonJsonCand.length >= 16 && (Date.now() - missionStartMs) >= 3500) {
              const diagStr = `submitted=true mcpTools=0 earlyTextReply=true tail="${nonJsonCand.replace(/\s+/g, ' ').slice(-110)}"`;
              throw Object.assign(
                new Error('Muse 直接返回了文字回复而非调用 MCP 工具，已自动秒切内置极速引擎'),
                { code: 'mcp_first_tool_timeout', diagnostic: diagStr }
              );
            }
          }
        } else {
          lastReply = nonJsonCand;
          stableTicks = 0;
        }
      } else {
        const candidate = afterText.length >= 30
          ? afterText
          : (freshNodes.slice().sort((a, b) => b.length - a.length)[0] || '');
        if (candidate && candidate === lastReply && !snap.streaming) {
          stableTicks++;
          if (stableTicks >= 4 && candidate.length >= 30) return candidate;
        } else {
          lastReply = candidate;
          stableTicks = 0;
        }
      }
    }

    if (!expectJson && lastReply.length >= 50) return lastReply;
    const diagStr = `submitted=true fresh=${freshInfo?.reset ? freshInfo.method : 'no'} input=${inputMethod}(${insertedLen}) btn=${btnInfo?.label || 'enter'} turnNode=${lastDiag.foundTurnNode} streaming=${lastDiag.streaming} afterLen=${lastDiag.afterLen}${lastDiag.tail ? ` tail="${lastDiag.tail}"` : ''}`;
    throw Object.assign(new Error(`等待 Muse 网页回复超时（${Math.round(waitMs / 1000)} 秒）。`), { code: 'timeout', diagnostic: diagStr });
  }

  function summarizeMuseReply(text, expectJson) {
    const raw = String(text || '').trim();
    if (!raw) return 'Muse 返回内容为空';
    if (expectJson) {
      const hit = pickReplyJsonFromText(raw) || raw;
      try {
        const obj = JSON.parse(hit);
        if (obj && typeof obj === 'object') {
          const act = String(obj.action || '').trim().toLowerCase();
          const mark = obj.markId ?? obj.mark_id ?? obj.id;
          const rsn = String(obj.reason || '').trim();
          if (act === 'click') return `分析页面后决定点击第 #${mark || '?'} 号控件${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'type') return `定位到正文编辑框（#${mark || '?'}），准备填写新文案${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'key') return `决定按下键盘「${obj.key || 'Escape'}」${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'scroll') return `决定滚动页面继续寻找目标按钮${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'wait') return `判断页面仍在加载，先等待片刻${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'done') return `确认页面操作已全部完成${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
          if (act === 'stuck' || act === 'fail') return `查看页面后判断当前受阻${rsn ? `：${rsn}` : ''}`.slice(0, 160);
          if (act) return `Muse 给出操作指令：${act}${mark ? ` (#${mark})` : ''}${rsn ? ` · ${rsn}` : ''}`.slice(0, 160);
          if (obj.ok === true) return '连通性校验通过，Muse 网页收发正常';
          if (obj.found === true) return `成功定位目标按钮${mark ? `（#${mark}）` : ''}${rsn ? `（${rsn}）` : ''}`.slice(0, 160);
        }
      } catch {}
    }
    return raw.replace(/\s+/g, ' ').slice(0, 150);
  }

  async function ask({ prompt = '', imageBase64 = '', mimeType = 'image/jpeg', purpose = '界面辅助定位', expectJson = true, timeoutMs = 0, targetAccount = '', pageUrl = '', freshChat = false } = {}) {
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
          ? await askImpl({ account: candidate, prompt: sanitized, imageBase64: sendImg, mimeType, purpose, expectJson, timeoutMs, freshChat })
          : await askViaWindow(candidate, sanitized, { imageBase64: sendImg, mimeType, expectJson, timeoutMs, freshChat });
        const latencyMs = Math.max(1, clock() - startedAt);
        const cleanReply = String(text || '').trim();
        const summaryText = summarizeMuseReply(cleanReply, expectJson);
        updatePool('记录 Muse 调用成功', p => {
          const idx = p.accounts.findIndex(a => a.id === candidate.id);
          if (idx >= 0) {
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
          }
          if (!Array.isArray(p.logs)) p.logs = [];
          p.logs.unshift(normalizeMuseCallLog({
            at: new Date(clock()).toISOString(),
            accountId: candidate.id,
            accountName: candidate.name,
            provider: 'muse-pool',
            purpose,
            action: expectJson ? 'ask' : 'growth',
            summary: summaryText,
            targetAccount,
            pageUrl,
            ok: true,
            code: 'ok',
            latencyMs,
            replyPreview: cleanReply.slice(0, 180),
          }));
          if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
        });
        logger?.info?.('muse-pool:ask-ok', JSON.stringify({ accountId: candidate.id, accountName: candidate.name, purpose, latencyMs, summary: summaryText }));
        return { text: cleanReply, accountId: candidate.id, accountName: candidate.name, latencyMs, provider: 'muse-pool' };
      } catch (err) {
        const latencyMs = Math.max(1, clock() - startedAt);
        const code = String(err?.code || 'error');
        const msg = String(err?.message || err || 'Muse 调用失败').slice(0, 180);
        const diagnostic = String(err?.diagnostic || '').slice(0, 220);
        errors.push(`${candidate.name}: ${msg}`);
        updatePool('记录 Muse 调用异常', p => {
          const idx = p.accounts.findIndex(a => a.id === candidate.id);
          if (idx >= 0) {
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
          }
          if (!Array.isArray(p.logs)) p.logs = [];
          p.logs.unshift(normalizeMuseCallLog({
            at: new Date(clock()).toISOString(),
            accountId: candidate.id,
            accountName: candidate.name,
            provider: 'muse-pool',
            purpose,
            action: 'error',
            summary: msg,
            targetAccount,
            pageUrl,
            ok: false,
            code,
            latencyMs,
            diagnostic,
          }));
          if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
        });
        logger?.warn?.('muse-pool:ask-fail', JSON.stringify({ accountId: candidate.id, code, error: msg, diagnostic }));
      } finally {
        busyIds.delete(candidate.id);
        emit();
      }
    }
    throw new Error(errors.length ? `Muse 账号池调用失败：${errors.join('；')}` : '当前没有可用的已登录 Muse 账号（或额度已达上限）。');
  }

  // V8.1.87 / V8.1.88: 闭环 MCP 自动派单 —— 优先复用当前已绑定 MCP 的热对话（不再强行切新对话踢掉 MCP！），
  // 14 秒内若 Muse 未调 MCP 工具立刻秒切内置极速引擎，绝不卡死干等！
  async function dispatchMission({ prompt = '', purpose = 'Muse MCP 自主操控浏览器', targetAccount = '', pageUrl = '', timeoutMs = 24000, firstToolTimeoutMs = 14000, maxActiveMs = 90000, watchDone = null, getLastToolAt = null } = {}) {
    const pool = readPool();
    if (!pool.enabled) return { ok: false, reason: 'pool-disabled' };
    const candidate = selectBestMuseAccount(pool, clock(), busyIds);
    if (!candidate) return { ok: false, reason: 'no-available-account' };
    const sanitized = sanitizePromptForMuse(prompt, { mode: 'mcp_mission' });
    busyIds.add(candidate.id);
    emit();
    const startedAt = clock();
    try {
      const reply = typeof askImpl === 'function'
        ? await askImpl({ account: candidate, prompt: sanitized, imageBase64: '', mimeType: 'image/jpeg', purpose, expectJson: true, timeoutMs, freshChat: false, mode: 'mcp_mission' })
        : await askViaWindow(candidate, sanitized, { expectJson: true, timeoutMs, freshChat: false, maxChatLenBeforeReset: 16000, allowReloadOnReset: false, watchDone, getLastToolAt, firstToolTimeoutMs, maxActiveMs });
      const latencyMs = Math.max(1, clock() - startedAt);
      const cleanReply = String(reply || '').trim();
      let parsed = null;
      try { parsed = JSON.parse(pickReplyJsonFromText(cleanReply) || cleanReply); } catch {}
      const verifiedNow = typeof watchDone === 'function' ? Boolean(await watchDone().catch(() => false)) : false;
      const doneOk = verifiedNow || parsed?.action === 'done' || parsed?.done === true;
      const summary = doneOk
        ? `Muse 已通过 MCP 工具自主完成任务（耗时 ${(latencyMs / 1000).toFixed(1)}s）`
        : `Muse MCP 未确认完成：${String(parsed?.reason || cleanReply || '未收到完成信号').slice(0, 120)}`;
      updatePool('记录 Muse MCP 自主任务', p => {
        const idx = p.accounts.findIndex(a => a.id === candidate.id);
        if (idx >= 0) {
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.minuteUsed += 1;
          rolled.todayUsed += 1;
          if (doneOk) {
            rolled.todaySuccess += 1;
            rolled.totalLatencyMs += latencyMs;
            rolled.avgLatencyMs = Math.round(rolled.totalLatencyMs / Math.max(1, rolled.todaySuccess));
          } else {
            rolled.todayFailed += 1;
          }
          rolled.lastUsedAt = new Date(clock()).toISOString();
          p.accounts[idx] = rolled;
        }
        if (!Array.isArray(p.logs)) p.logs = [];
        p.logs.unshift(normalizeMuseCallLog({
          at: new Date(clock()).toISOString(),
          accountId: candidate.id,
          accountName: candidate.name,
          provider: 'muse-mcp',
          purpose,
          action: doneOk ? 'mcp_mission' : 'error',
          summary,
          targetAccount,
          pageUrl,
          ok: doneOk,
          code: doneOk ? 'ok' : 'mcp_incomplete',
          latencyMs,
          replyPreview: cleanReply.slice(0, 180),
        }));
        if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
      });
      return { ok: doneOk, reply: cleanReply, accountId: candidate.id, accountName: candidate.name, latencyMs, reason: parsed?.reason || (doneOk ? 'done' : 'incomplete') };
    } catch (err) {
      const latencyMs = Math.max(1, clock() - startedAt);
      const msg = String(err?.message || err || 'MCP 派单异常').slice(0, 180);
      const diag = String(err?.diagnostic || '').slice(0, 220);
      recordCallLog({
        accountId: candidate.id,
        accountName: candidate.name,
        provider: 'muse-mcp',
        purpose,
        action: 'error',
        summary: msg,
        targetAccount,
        pageUrl,
        ok: false,
        code: String(err?.code || 'timeout'),
        latencyMs,
        diagnostic: diag,
      });
      return { ok: false, reason: msg, diagnostic: diag };
    } finally {
      busyIds.delete(candidate.id);
      emit();
    }
  }

  async function testAccount(id) {
    const { pool, acc } = ensureAccountExists(id);
    const startedAt = clock();
    if (typeof askImpl === 'function') {
      const reply = await askImpl({ account: acc, prompt: sanitizePromptForMuse('连通性健康检查：请只输出 {"ok":true}'), imageBase64: '', mimeType: 'image/jpeg', purpose: '账号连通性测试' });
      const latencyMs = Math.max(1, clock() - startedAt);
      updatePool('Muse 账号测试通过', p => {
        const idx = p.accounts.findIndex(a => a.id === id);
        if (idx >= 0) {
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.minuteUsed += 1;
          rolled.todayUsed += 1;
          rolled.todaySuccess += 1;
          rolled.totalLatencyMs += latencyMs;
          rolled.avgLatencyMs = Math.round(rolled.totalLatencyMs / Math.max(1, rolled.todaySuccess));
          rolled.lastUsedAt = new Date(clock()).toISOString();
          rolled.status = 'ready';
          rolled.statusMessage = `测试通过 · ${(latencyMs / 1000).toFixed(1)}s`;
          rolled.lastError = '';
          p.accounts[idx] = rolled;
        }
        if (!Array.isArray(p.logs)) p.logs = [];
        p.logs.unshift(normalizeMuseCallLog({
          at: new Date(clock()).toISOString(),
          accountId: acc.id,
          accountName: acc.name,
          provider: 'muse-pool',
          purpose: '账号连通性测试',
          action: 'test',
          summary: `连通性测试通过 · 响应 ${(latencyMs / 1000).toFixed(1)}s`,
          ok: true,
          code: 'ok',
          latencyMs,
          replyPreview: String(reply || '').slice(0, 120),
        }));
        if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
      });
      return { ok: true, latencyMs, reply: String(reply || '').slice(0, 120), pool: getSnapshot() };
    }
    const win = await ensureSandboxWindow(id, { show: false });
    // V8.1.88: 不再单次瞬检 0.1s 误报未登录！自动等待 SPA 渲染，若已登录但停在任务/侧栏子页会自动切回主聊天页再测试！
    const readyRes = await ensureComposerReady(id, win, pool.portalUrl || DEFAULT_MUSE_PORTAL_URL, { maxWaitMs: 12000 });
    if (!readyRes.ok) {
      const msg = readyRes.message || '账号尚未登录 Muse，请先点「打开登录」完成登录。';
      recordCallLog({
        accountId: acc.id,
        accountName: acc.name,
        provider: 'muse-pool',
        purpose: '账号连通性测试',
        action: 'test',
        summary: msg,
        ok: false,
        code: readyRes.code || 'needs_login',
        latencyMs: Math.max(1, clock() - startedAt),
        diagnostic: readyRes.diagnostic || '',
      });
      return { ok: false, needsLogin: readyRes.code === 'needs_login', message: msg, pool: getSnapshot() };
    }
    try {
      const nonce = crypto.randomBytes(2).toString('hex');
      const reply = await askViaWindow(acc, sanitizePromptForMuse(`连通性健康检查：请回复一个标准 JSON 对象，字段 ok 设为 true、字段 pong 设为 "${nonce}"，不要输出其他文字。`), { timeoutMs: 22000, freshChat: false, maxChatLenBeforeReset: 14000 });
      const latencyMs = Math.max(1, clock() - startedAt);
      updatePool('Muse 账号测试通过', p => {
        const idx = p.accounts.findIndex(a => a.id === id);
        if (idx >= 0) {
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.minuteUsed += 1;
          rolled.todayUsed += 1;
          rolled.todaySuccess += 1;
          rolled.totalLatencyMs += latencyMs;
          rolled.avgLatencyMs = Math.round(rolled.totalLatencyMs / Math.max(1, rolled.todaySuccess));
          rolled.lastUsedAt = new Date(clock()).toISOString();
          rolled.status = 'ready';
          rolled.statusMessage = `测试通过 · 响应 ${(latencyMs / 1000).toFixed(1)}s`;
          rolled.lastError = '';
          p.accounts[idx] = rolled;
        }
        if (!Array.isArray(p.logs)) p.logs = [];
        p.logs.unshift(normalizeMuseCallLog({
          at: new Date(clock()).toISOString(),
          accountId: acc.id,
          accountName: acc.name,
          provider: 'muse-pool',
          purpose: '账号连通性测试',
          action: 'test',
          summary: `连通性测试通过 · 响应 ${(latencyMs / 1000).toFixed(1)}s`,
          ok: true,
          code: 'ok',
          latencyMs,
          replyPreview: String(reply || '').slice(0, 120),
        }));
        if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
      });
      return { ok: true, latencyMs, reply: String(reply || '').slice(0, 120), pool: getSnapshot() };
    } catch (e) {
      const latencyMs = Math.max(1, clock() - startedAt);
      const msg = String(e?.message || e);
      const diag = String(e?.diagnostic || '');
      updatePool('Muse 账号测试失败', p => {
        const idx = p.accounts.findIndex(a => a.id === id);
        if (idx >= 0) {
          const rolled = rollQuotaCounters(p.accounts[idx], clock());
          rolled.todayUsed += 1;
          rolled.todayFailed += 1;
          rolled.lastUsedAt = new Date(clock()).toISOString();
          rolled.lastError = msg.slice(0, 200);
          p.accounts[idx] = rolled;
        }
        if (!Array.isArray(p.logs)) p.logs = [];
        p.logs.unshift(normalizeMuseCallLog({
          at: new Date(clock()).toISOString(),
          accountId: acc.id,
          accountName: acc.name,
          provider: 'muse-pool',
          purpose: '账号连通性测试',
          action: 'test',
          summary: msg,
          ok: false,
          code: String(e?.code || 'error'),
          latencyMs,
          diagnostic: diag,
        }));
        if (p.logs.length > 300) p.logs = p.logs.slice(0, 300);
      });
      return { ok: false, message: diag ? `${msg}（${diag}）` : msg, pool: getSnapshot() };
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
    showAccountWindow,
    startAllEnabled,
    testAccount,
    recordCallLog,
    clearLogs,
    ask,
    dispatchMission,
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
  extractBalancedJsonObjects,
  isTemplateEchoJson,
  pickReplyJsonFromText,
  explainMuseCallLog,
  normalizeMuseCallLog,
  normalizeMuseAccount,
  defaultMusePoolState,
  normalizeMusePoolState,
  rollQuotaCounters,
  accountHasQuota,
  selectBestMuseAccount,
  summarizeMusePool,
  createMusePoolService,
};
