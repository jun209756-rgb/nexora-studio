'use strict';

// V8.1.87: Nexora Studio 内置 Muse MCP 自主操控桥接服务端 + Cloudflare 公网隧道管理
// 核心架构（借鉴 Muse多容器浏览器「AI 主动调 MCP 工具」优势 + 零本地数据硬隔离）：
// 1. 零第三方 npm 依赖：原生 Node.js 实现 MCP Streamable HTTP (JSON-RPC 2.0, 2025-03-26 / 2024-11-05)，
//    同时兼容有状态 Mcp-Session-Id 与无状态调用，服务重启不报 400。
// 2. 零本地数据硬隔离：
//    - 仅暴露 18 个 Facebook 浏览器高层安全工具，绝无任何读/写本机文件、命令行、Cookie 导出或凭据读取工具；
//    - 导航严格白名单锁定 https://*.facebook.com，绝不允许 file://、localhost、内网或第三方域名；
//    - 每次 inspect / screenshot 先过 isSensitiveBrowserPage 敏感页硬拦截（登录/密码/2FA/支付/私信页一律拒绝）；
//    - 每次 click / type 先过红线安全门（严禁删除/垃圾箱/私密文件夹/速推/广告/退出登录/支付/误填底部评论框）；
//    - 服务严格监听 127.0.0.1，所有 MCP 请求强制 Bearer Token（crypto.timingSafeEqual 常量时间校验 + 换密钥 24 小时宽限）。
// 3. 支持双工作流闭环：
//    - 对话指挥模式：你在 muse.ai 绑定本软件 MCP 地址和密钥后，可直接对话指挥 Muse 批量改帖、审帖、采数、排障；
//    - 无人值守自动模式：软件半夜定时改帖/发帖遇阻时，把当前实时浏览器会话注册到本 MCP 服务并向 Muse 派发一条高层任务，
//      由 Muse 主动连续调工具完成操作，软件实时核验 DOM 保存结果！

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  isSafeAiTarget,
  paintSetOfMarks,
  clearSetOfMarks,
  inspectPointSafety,
  isSensitiveBrowserPage,
  clickCoordinatesVisibly,
} = require('./browser-ai-vision.cjs');
const {
  EXTRA_AGENT_DANGER_RE,
  COMMENT_INPUT_GUARD_RE,
  isPlaceholderCaptionText,
  resolveSafeTargetCaption,
  scanAgentObservation,
} = require('./browser-muse-agent.cjs');

const ALLOWED_MCP_FB_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'business.facebook.com',
]);

const ALLOWED_MCP_KEYS = new Set(['Escape', 'Enter', 'Tab', 'PageDown', 'PageUp']);
const CLOUDFLARED_DOWNLOAD_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
const GRACE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

function isAllowedFacebookMcpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    return ALLOWED_MCP_FB_HOSTS.has(String(u.hostname || '').toLowerCase());
  } catch {
    return false;
  }
}

function sanitizeMcpText(raw) {
  let text = String(raw ?? '');
  // 剥离任何误入的本机文件路径、Cookie、密钥或邮箱
  text = text.replace(/[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)*[^\s"'`<>|*?]+/g, '[已隐藏本地路径]');
  text = text.replace(/\/(?:Users|home|var|etc|tmp|private|AppData)\/[^\s"'`<>]+/g, '[已隐藏本地路径]');
  text = text.replace(/\b(?:c_user|xs|datr|sb|fr|i_user)\s*=\s*[^;\s"'&]+/gi, '[已隐藏会话]');
  text = text.replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{16,}|EAA[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,})\b/g, '[已隐藏密钥]');
  return text;
}

function timingSafeTokenEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function findCloudflaredExecutable({ dataDir = '', resourcesPath = '' } = {}) {
  const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [];
  if (dataDir) candidates.push(path.join(dataDir, 'bin', exeName));
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'bin', exeName));
  if (process.platform === 'win32') {
    const winDir = process.env.SystemRoot || 'C:\\Windows';
    const localApp = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFiles86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      path.join(winDir, exeName),
      path.join(winDir, 'System32', exeName),
      localApp ? path.join(localApp, 'cloudflared', exeName) : '',
      path.join(progFiles, 'cloudflared', exeName),
      path.join(progFiles86, 'cloudflared', exeName),
    );
  } else {
    candidates.push('/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared');
  }
  const pathEnv = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEnv) candidates.push(path.join(dir, exeName));

  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return '';
}

function buildMuseMcpConnectPrompt({ publicMcpUrl = '', localMcpUrl = '', token = '', isUpdate = false } = {}) {
  const url = publicMcpUrl || localMcpUrl || '（请先开启 Muse MCP 服务并等待生成地址）';
  const tok = token || '（请在软件中点击复制最新密钥）';
  const head = isUpdate
    ? '我刚刚刷新了「Nexora Studio Facebook 浏览器操控 MCP 服务」的接入地址 / 访问密钥，请立刻帮我更新配置并调用 health_check 验证连通性：'
    : '请帮我接入「Nexora Studio Facebook 浏览器操控 MCP 服务」，并立刻调用 health_check 验证连通性：';
  return [
    head,
    '',
    '1. 服务用途：仅操控我本机 Nexora Studio 里已登录的 Facebook 浏览器（发帖排障、自动改帖、采集赞评转播、小组待审核帖批准）；服务端已硬隔离，严禁也无法读取我电脑任何本地文件、Cookie 或账号密码。',
    `2. MCP 接入地址（Streamable HTTP）：${url}`,
    '3. 密钥传递方式：放到 HTTP 请求头 Authorization: Bearer <密钥>（如需要安全表单录入，请直接给我安全录入入口，我填入下方密钥）：',
    `   Bearer 访问密钥：${tok}`,
    '4. 接入后默认遵守：',
    '   - 执行改帖/发帖任务时请主动连续调用 inspect_fb_page / screenshot_fb_page / click_fb_element / type_fb_caption / edit_fb_post_by_link 直到核验保存完成，不要中途停下反问；',
    '   - 改帖需要写入软件指定的目标正文时，直接传 text="[[TARGET_TEXT]]"（软件本地会自动填入完整文案与表情）；',
    '   - 严禁往底部评论框填改帖文案；严禁点击删除/垃圾箱/私密文件夹/速推/广告/退出登录/支付；用完立刻调用 close_fb_browser。',
  ].join('\n');
}

function buildMuseMcpSopPrompt({ publicMcpUrl = '', localMcpUrl = '' } = {}) {
  const urlHint = publicMcpUrl || localMcpUrl || '（请先开启上方 Muse MCP 服务获取地址）';
  return [
    '# Nexora Studio · Muse MCP 自主操控工作规范',
    '',
    `MCP 地址：${urlHint}`,
    '安全红线：本 MCP 仅暴露 Facebook 浏览器操作工具，严禁也无法读取电脑任何本地文件、Cookie 或账号密码。',
    '',
    '## 一、核心原则（必守）',
    '1. **身份必核对**：发帖、改帖或审帖前先调 `inspect_fb_page` / `switch_fb_page_identity` 确认当前 `acting_as` 身份确实是目标专页，切不到就停止报错，绝不用错身份。',
    '2. **改帖防误填评论**：严禁往底部「以 XXX 的身份评论」框里打字！改帖优先一步调用高层工具 `edit_fb_post_by_link`；若遇到新版界面未保存成功，再调用 `inspect_fb_page` + `screenshot_fb_page` + `click_fb_element` + `type_fb_caption` 亲眼确认保存弹窗关闭。',
    '3. **安全点击红线**：严禁点击删除、移至垃圾箱、移至私密文件夹、速推、广告、退出登录或支付按钮。',
    '4. **像真人一样操作**：小组操作前后可调用 `browse_fb_naturally(seconds=5)` 自然滚动浏览其他帖子，不要发完不点赞、不评论自己帖子。',
    '5. **用完立刻关窗**：完成账号任务后立即调用 `close_fb_browser(account_id)` 释放电脑内存与并发名额（登录 Cookie 会完整保留，下次免密秒进）。',
    '6. **小组待审核帖批准**：如帖子进入小组审核，用具备管理员权限的专页账号调用 `approve_group_pending_post(account_id, approval_url, preapprove_author=true)` 一键批准并预先批准作者。',
    '',
    '## 二、常用高层工具速查',
    '- `health_check` / `list_fb_accounts` / `list_fb_pages_and_records` / `list_pending_tasks`',
    '- `open_fb_browser` / `switch_fb_page_identity` / `close_fb_browser`',
    '- `edit_fb_post_by_link`（一步改帖并回读核验保存）/ `collect_fb_record_metrics`（采赞评转播与增长）',
    '- `inspect_fb_page` / `screenshot_fb_page` / `click_fb_element` / `type_fb_caption` / `navigate_fb_page` / `scroll_fb_page` / `press_fb_key` / `browse_fb_naturally` / `approve_group_pending_post`',
  ].join('\n');
}

const MCP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'health_check',
    description: '检查 Nexora Studio MCP 服务健康状态、活跃浏览器会话、待处理任务数量及零本地数据隔离策略。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_fb_accounts',
    description: '列出软件中已配置的 Facebook 账号（仅返回脱敏账号 ID、名称、状态、绑定专页，绝不返回 Cookie 或密码）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '可选：按账号名或 ID 筛选' },
      },
    },
  },
  {
    name: 'list_fb_pages_and_records',
    description: '列出已绑定的 Facebook 专页及最近已发布的帖文记录（含帖文链接、当前赞/评/转/播、上次改帖时间、同专页同小组 1 小时冷却状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        page_id: { type: 'string', description: '可选：只看指定专页 ID' },
        limit: { type: 'integer', description: '返回记录条数，默认 30，最大 100' },
      },
    },
  },
  {
    name: 'list_pending_tasks',
    description: '列出当前排队中、失败或待核查的自动改帖与排帖任务，便于自主排查与续跑。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'edits', 'jobs'], description: '默认 all' },
        limit: { type: 'integer', description: '默认 30' },
      },
    },
  },
  {
    name: 'open_fb_browser',
    description: '打开或复用指定账号的独立隔离 Facebook 浏览器，并返回 session_id 与当前网址（仅允许 https://*.facebook.com）。',
    inputSchema: {
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'Facebook 账号 ID（从 list_fb_accounts 获取）' },
        url: { type: 'string', description: '可选：起始 Facebook 网址，默认 https://www.facebook.com/' },
      },
    },
  },
  {
    name: 'close_fb_browser',
    description: '用完立刻关闭指定账号的 Facebook 浏览器以释放内存和并发名额（登录 Cookie 完整保留）。',
    inputSchema: {
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'Facebook 账号 ID' },
      },
    },
  },
  {
    name: 'switch_fb_page_identity',
    description: '在发帖/改帖/审帖前切换并核验当前浏览器的 Facebook 专页身份，防止用错个人号或其他专页操作。',
    inputSchema: {
      type: 'object',
      required: ['account_id', 'page_id'],
      properties: {
        account_id: { type: 'string', description: 'Facebook 账号 ID' },
        page_id: { type: 'string', description: '目标 Facebook 专页 ID' },
      },
    },
  },
  {
    name: 'inspect_fb_page',
    description: '检视当前 Facebook 页面状态：识别页面类型（group_post_modal/edit_post_dialog/reel_view/reel_insights/post_edit_page）、当前专页身份、保存按钮状态及当前激活弹窗/菜单内的干净编号控件列表（自动过滤背后广告和底部评论框）。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '实时任务会话 ID（自动任务优先传此项）' },
        account_id: { type: 'string', description: '或传已打开浏览器的账号 ID' },
        allow_comment_box: { type: 'boolean', description: '是否允许返回评论框，改帖时必须保持 false' },
      },
    },
  },
  {
    name: 'screenshot_fb_page',
    description: '拍摄当前 Facebook 非敏感页面的实时 JPEG 画面截图（可选在激活弹窗按钮上叠加红框编号），方便像真人一样看清布局。登录/密码/支付/私信页自动拦截。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '实时任务会话 ID' },
        account_id: { type: 'string', description: '或传账号 ID' },
        with_marks: { type: 'boolean', description: '是否在有效控件上叠加红框数字编号，默认 true' },
      },
    },
  },
  {
    name: 'click_fb_element',
    description: '在当前 Facebook 页面点击目标控件（支持传 inspect_fb_page 返回的 mark_id、按钮文字 text 或坐标 x/y）。内置红线护栏严禁点击删除/垃圾箱/速推/广告/退出登录。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        mark_id: { type: 'integer', description: 'inspect_fb_page 返回的控件数字编号（推荐）' },
        text: { type: 'string', description: '可选：按按钮可见文字或 aria-label 模糊匹配' },
        x: { type: 'number', description: '可选：视口 X 坐标' },
        y: { type: 'number', description: '可选：视口 Y 坐标' },
        reason: { type: 'string', description: '简短说明本次点击意图' },
      },
    },
  },
  {
    name: 'type_fb_caption',
    description: '清空并向 Facebook 正文编辑框写入多行与表情文案，自动激活 Lexical 保存按钮并回读核对。改帖任务严禁往底部评论框打字；自动派单任务可将 text 设为 "[[TARGET_TEXT]]" 由本地精确填入完整文案。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        mark_id: { type: 'integer', description: '正文编辑框的 mark_id（从 inspect_fb_page 获取）' },
        text: { type: 'string', description: '要填入的完整正文（自动派单任务填 "[[TARGET_TEXT]]"）' },
        replace: { type: 'boolean', description: '是否先清空原正文，默认 true' },
        allow_comment_box: { type: 'boolean', description: '默认 false（严禁误写进评论框）' },
      },
    },
  },
  {
    name: 'navigate_fb_page',
    description: '让当前 Facebook 浏览器跳转到指定 Facebook 官方链接（严格仅限 https://*.facebook.com）。',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        url: { type: 'string', description: '目标 Facebook HTTPS 链接' },
      },
    },
  },
  {
    name: 'scroll_fb_page',
    description: '上下滚动当前页面或激活弹窗内部滚动区，以露出底部「保存」或更多按钮。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        direction: { type: 'string', enum: ['down', 'up'], description: '默认 down' },
        amount: { type: 'integer', description: '滚动像素，默认 420' },
      },
    },
  },
  {
    name: 'press_fb_key',
    description: '向当前 Facebook 页面发送安全按键（仅支持 Escape / Enter / Tab / PageDown / PageUp）。',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        key: { type: 'string', enum: ['Escape', 'Enter', 'Tab', 'PageDown', 'PageUp'] },
      },
    },
  },
  {
    name: 'browse_fb_naturally',
    description: '模拟真人自然滚动与停顿浏览小组或首页动态（3~12 秒），降低风控痕迹且绝不点赞/评论自己帖子。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        account_id: { type: 'string' },
        seconds: { type: 'integer', description: '自然浏览时长（秒），默认 5，范围 2~12' },
        go_home_after: { type: 'boolean', description: '是否浏览完后回 Facebook 首页再自然滚动几秒，默认 false' },
      },
    },
  },
  {
    name: 'edit_fb_post_by_link',
    description: '【高层原子工具】按帖文或 Reels 链接一步完成：切对专页身份 → 自动走菜单或「查看成效分析→编辑帖子」→ 替换正文并核对保存 → 回读页面正文确认落库。若遇新版界面未成功，再调用 inspect_fb_page / screenshot_fb_page 手动补完。',
    inputSchema: {
      type: 'object',
      required: ['account_id', 'post_url', 'new_caption'],
      properties: {
        account_id: { type: 'string', description: '拥有编辑权限的 Facebook 账号 ID' },
        post_url: { type: 'string', description: 'Facebook 帖文或 Reels 链接' },
        new_caption: { type: 'string', description: '修改后的完整正文文案' },
        page_id: { type: 'string', description: '可选：目标专页 ID（不填自动按发布记录匹配）' },
      },
    },
  },
  {
    name: 'approve_group_pending_post',
    description: '【小组过帖工具】使用具备小组管理员权限的专页账号打开待审核帖子/审核链接，点击「批准」，并可选勾选「预先批准此作者」。',
    inputSchema: {
      type: 'object',
      required: ['account_id', 'approval_url'],
      properties: {
        account_id: { type: 'string', description: '管理员专页所在的 Facebook 账号 ID' },
        page_id: { type: 'string', description: '可选：管理员专页 ID' },
        approval_url: { type: 'string', description: '小组待审核页面或单条待审帖子的 Facebook 链接' },
        preapprove_author: { type: 'boolean', description: '是否同时勾选「预先批准此作者」，默认 true' },
      },
    },
  },
  {
    name: 'collect_fb_record_metrics',
    description: '打开已发布的 Facebook 帖文/Reels 链接，实时读取当前点赞、评论、分享与观看量，并对比历史数据判断增长情况。',
    inputSchema: {
      type: 'object',
      required: ['account_id', 'post_url'],
      properties: {
        account_id: { type: 'string', description: '用于读取数据的 Facebook 账号 ID' },
        post_url: { type: 'string', description: 'Facebook 帖文或 Reels 链接' },
      },
    },
  },
]);

function createMuseMcpServer({
  store,
  vault = null,
  browser = null,
  musePool = null,
  dataDir = '',
  resourcesPath = '',
  version = '8.1.87',
  logger = null,
  emit = () => {},
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  let httpServer = null;
  let boundPort = 0;
  let startedAt = '';
  let closing = false;
  let tunnelProc = null;
  let tunnelIntentionalStop = false;
  let tunnelHealthTimer = null;
  let tunnelFailStreak = 0;
  let fallbackSecrets = { token: '', graceTokens: [], tunnelToken: '' };

  const mcpSessions = new Map(); // sessionId -> { createdAt, lastSeenAt, clientName }
  const liveSessions = new Map(); // liveId -> { sessionId, accountId, accountName, page, targetText, allowCommentBox, forbidRe, purpose, lastCandidates, createdAt, lastActivityAt }
  const openedByAccount = new Map(); // accountId -> { sessionId, page, context, lastCandidates, lastActivityAt }
  const toolActivityListeners = new Set();

  const tunnelState = {
    mode: 'quick', // 'quick' | 'named' | 'local'
    status: 'stopped', // 'stopped' | 'starting' | 'connected' | 'local_only' | 'unavailable' | 'error'
    publicUrl: '',
    publicMcpUrl: '',
    error: '',
    cloudflaredPath: '',
    lastHealAt: '',
  };

  function readSecrets() {
    if (vault && typeof vault.getMuseMcpSecrets === 'function') {
      try { return vault.getMuseMcpSecrets(); } catch {}
    }
    const now = Date.now();
    return {
      token: fallbackSecrets.token,
      graceTokens: (fallbackSecrets.graceTokens || []).filter(x => x && x.token && Number(x.expiresAt) > now),
      tunnelToken: fallbackSecrets.tunnelToken,
    };
  }

  function writeSecrets(patch) {
    if (vault && typeof vault.saveMuseMcpSecrets === 'function') {
      try { return vault.saveMuseMcpSecrets(patch); } catch {}
    }
    fallbackSecrets = { ...fallbackSecrets, ...patch };
    return readSecrets();
  }

  function ensureBearerToken() {
    const sec = readSecrets();
    if (sec.token && sec.token.length >= 24) return sec.token;
    const fresh = 'nxmcp_' + crypto.randomBytes(24).toString('hex');
    writeSecrets({ token: fresh });
    return fresh;
  }

  function regenerateToken() {
    const sec = readSecrets();
    const prev = sec.token;
    const fresh = 'nxmcp_' + crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    const grace = (sec.graceTokens || []).filter(x => x && x.token && Number(x.expiresAt) > now);
    if (prev) grace.push({ token: prev, expiresAt: now + GRACE_TOKEN_TTL_MS });
    writeSecrets({ token: fresh, graceTokens: grace.slice(-6) });
    emit();
    return getStatus({ includeToken: true });
  }

  function clearGraceTokens() {
    writeSecrets({ graceTokens: [] });
    emit();
    return getStatus({ includeToken: true });
  }

  function saveTunnelToken(rawToken = '') {
    const clean = String(rawToken || '').trim();
    if (clean && /[\r\n\s]/.test(clean)) {
      throw new Error('Cloudflare Tunnel Token 格式无效（不能包含空格或换行）。');
    }
    writeSecrets({ tunnelToken: clean });
    emit();
    return getStatus({ includeToken: true });
  }

  function verifyAuth(req, parsedUrl) {
    const current = ensureBearerToken();
    const sec = readSecrets();
    const authHdr = String(req.headers?.authorization || '').trim();
    let presented = '';
    if (/^bearer\s+/i.test(authHdr)) {
      presented = authHdr.replace(/^bearer\s+/i, '').trim();
    } else if (parsedUrl && parsedUrl.searchParams.get('token')) {
      presented = String(parsedUrl.searchParams.get('token') || '').trim();
    }
    if (!presented) return { ok: false, isGrace: false };
    if (timingSafeTokenEqual(presented, current)) return { ok: true, isGrace: false };
    const now = Date.now();
    for (const g of sec.graceTokens || []) {
      if (g && g.token && Number(g.expiresAt) > now && timingSafeTokenEqual(presented, g.token)) {
        return { ok: true, isGrace: true };
      }
    }
    return { ok: false, isGrace: false };
  }

  function onToolActivity(fn) {
    if (typeof fn !== 'function') return () => {};
    toolActivityListeners.add(fn);
    return () => toolActivityListeners.delete(fn);
  }

  function notifyToolActivity(ev) {
    for (const fn of toolActivityListeners) {
      try { fn(ev); } catch {}
    }
  }

  function recordMcpLog({ toolName, action = 'mcp_tool', summary = '', accountId = '', pageUrl = '', ok = true, code = 'ok', latencyMs = 0, diagnostic = '' }) {
    try {
      const sNow = store?.read?.();
      const accName = accountId ? (sNow?.accounts || []).find(a => a.id === accountId)?.name || accountId : '';
      musePool?.recordCallLog?.({
        accountId: 'muse_mcp',
        accountName: 'Muse MCP 自主操控',
        provider: 'muse-mcp',
        purpose: `MCP 工具 · ${toolName}`,
        action,
        summary: sanitizeMcpText(summary).slice(0, 180),
        targetAccount: accName,
        pageUrl,
        ok,
        code,
        latencyMs,
        diagnostic: sanitizeMcpText(diagnostic).slice(0, 220),
      });
    } catch {}
  }

  function registerLivePageSession({ accountId = '', accountName = '', page, targetText = '', allowCommentBox = false, forbidRe = null, purpose = '' } = {}) {
    const sessionId = 'live_' + crypto.randomBytes(4).toString('hex');
    const entry = {
      sessionId,
      accountId: String(accountId || ''),
      accountName: String(accountName || accountId || ''),
      page,
      targetText: String(targetText || ''),
      allowCommentBox: Boolean(allowCommentBox),
      forbidRe: forbidRe || null,
      purpose: String(purpose || ''),
      lastCandidates: [],
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    liveSessions.set(sessionId, entry);
    return { sessionId };
  }

  function unregisterLivePageSession(sessionId) {
    liveSessions.delete(String(sessionId || ''));
  }

  function getLastActivityAt(sessionId) {
    return liveSessions.get(String(sessionId || ''))?.lastActivityAt || 0;
  }

  async function resolvePageTarget(args = {}, { autoOpen = false } = {}) {
    const sid = String(args.session_id || '').trim();
    if (sid && liveSessions.has(sid)) {
      const live = liveSessions.get(sid);
      live.lastActivityAt = Date.now();
      return live;
    }
    const aid = String(args.account_id || '').trim();
    if (aid) {
      // 优先命中该账号正在运行的 liveSession
      for (const live of liveSessions.values()) {
        if (live.accountId === aid) {
          live.lastActivityAt = Date.now();
          return live;
        }
      }
      const existing = openedByAccount.get(aid);
      if (existing && existing.page && !(typeof existing.page.isClosed === 'function' && existing.page.isClosed())) {
        existing.lastActivityAt = Date.now();
        return existing;
      }
      if (autoOpen && browser && typeof browser.openMcpBrowserSession === 'function') {
        const opened = await browser.openMcpBrowserSession(aid);
        const rec = {
          sessionId: 'mcp_' + aid.slice(0, 16),
          accountId: opened.accountId,
          accountName: opened.accountName,
          page: opened.page,
          context: opened.context,
          targetText: '',
          allowCommentBox: false,
          forbidRe: null,
          lastCandidates: [],
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
        };
        openedByAccount.set(aid, rec);
        return rec;
      }
    }
    if (liveSessions.size === 1) {
      const only = [...liveSessions.values()][0];
      only.lastActivityAt = Date.now();
      return only;
    }
    throw new Error('未找到对应的已打开浏览器会话：请先传入有效的 session_id 或调用 open_fb_browser(account_id) 打开账号浏览器。');
  }

  async function executeTool(toolName, args = {}) {
    const startedAt = Date.now();
    const safeArgs = args && typeof args === 'object' ? args : {};
    const state = store?.read?.() || {};

    try {
      if (toolName === 'health_check') {
        const pendingEdits = (state.postEdits || []).filter(e => ['scheduled', 'queued', 'running', 'failed'].includes(e.status)).length;
        const pendingJobs = (state.jobs || []).filter(j => ['armed', 'queued', 'waiting_interval', 'running', 'failed', 'needs_review'].includes(j.status)).length;
        const res = {
          ok: true,
          service: 'nexora-studio-mcp',
          version,
          zero_local_data: true,
          policy: '仅操作受信任 Facebook 官方页面，严禁访问本机文件、Cookie 与账号密码',
          active_live_sessions: [...liveSessions.values()].map(s => ({ session_id: s.sessionId, account_id: s.accountId, account_name: s.accountName, purpose: s.purpose })),
          opened_mcp_browsers: [...openedByAccount.keys()],
          pending_edits: pendingEdits,
          pending_jobs: pendingJobs,
          total_accounts: (state.accounts || []).length,
          total_pages: (state.pages || []).length,
        };
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      }

      if (toolName === 'list_fb_accounts') {
        const q = String(safeArgs.query || '').trim().toLowerCase();
        const bindings = state.bindings || {};
        const pagesById = new Map((state.pages || []).map(p => [String(p.id), p.name || p.id]));
        const list = (state.accounts || [])
          .filter(a => !q || String(a.name || '').toLowerCase().includes(q) || String(a.id || '').toLowerCase().includes(q))
          .map(a => {
            const boundPages = Object.entries(bindings)
              .filter(([, accs]) => Array.isArray(accs) && accs.includes(a.id))
              .map(([pid]) => ({ page_id: pid, page_name: pagesById.get(pid) || pid }));
            return {
              account_id: a.id,
              name: a.name || a.id,
              status: a.status || 'unknown',
              busy: Boolean(browser?.isAccountBusy?.(a.id)),
              open_in_mcp: openedByAccount.has(a.id),
              bound_pages: boundPages,
            };
          });
        return { content: [{ type: 'text', text: JSON.stringify({ total: list.length, accounts: list }, null, 2) }] };
      }

      if (toolName === 'list_fb_pages_and_records') {
        const pidFilter = String(safeArgs.page_id || '').trim();
        const limit = Math.max(1, Math.min(100, Math.round(Number(safeArgs.limit) || 30)));
        const pagesById = new Map((state.pages || []).map(p => [String(p.id), p]));
        const groupsById = new Map((state.groups || []).map(g => [String(g.id), g]));
        const bindings = state.bindings || {};
        const nowMs = Date.now();

        // 计算同专页同小组 1 小时冷却参考（吸收工作指令最佳实践）
        const lastGroupPostByPair = new Map();
        for (const r of state.records || []) {
          if (!r || !r.page || !r.target || r.target === '@page') continue;
          const tMs = Date.parse(r.published || '') || 0;
          const key = `${r.page}::${r.target}`;
          if (tMs > (lastGroupPostByPair.get(key) || 0)) lastGroupPostByPair.set(key, tMs);
        }

        const pages = (state.pages || [])
          .filter(p => !pidFilter || String(p.id) === pidFilter)
          .map(p => ({
            page_id: p.id,
            name: p.name || p.id,
            bound_account_ids: Array.isArray(bindings[p.id]) ? bindings[p.id] : [],
          }));
        const records = (state.records || [])
          .filter(r => r && r.link && (!pidFilter || String(r.page) === pidFilter))
          .slice(-limit)
          .reverse()
          .map(r => {
            const pairMs = r.target && r.target !== '@page' ? (lastGroupPostByPair.get(`${r.page}::${r.target}`) || 0) : 0;
            const cooldownRemMin = pairMs && (nowMs - pairMs < 3600000) ? Math.ceil((3600000 - (nowMs - pairMs)) / 60000) : 0;
            return {
              record_id: r.id,
              page_id: r.page,
              page_name: pagesById.get(String(r.page))?.name || r.page,
              target: r.target === '@page' ? '专页主页' : (groupsById.get(String(r.target))?.name || r.target),
              post_url: r.link,
              published_at: r.published || '',
              last_edited_at: r.lastEditedAt || '',
              likes: r.likes ?? null,
              comments: r.comments ?? null,
              shares: r.shares ?? null,
              views: r.views ?? null,
              caption_preview: sanitizeMcpText(r.currentCaption || r.contentSnapshot?.caption || '').slice(0, 120),
              same_group_1h_cooldown_remaining_min: cooldownRemMin,
            };
          });
        return { content: [{ type: 'text', text: JSON.stringify({ pages, records }, null, 2) }] };
      }

      if (toolName === 'list_pending_tasks') {
        const kind = String(safeArgs.kind || 'all');
        const limit = Math.max(1, Math.min(80, Math.round(Number(safeArgs.limit) || 30)));
        const out = {};
        if (kind === 'all' || kind === 'edits') {
          out.post_edits = (state.postEdits || [])
            .filter(e => ['scheduled', 'queued', 'running', 'failed'].includes(e.status))
            .slice(-limit)
            .map(e => ({
              edit_id: e.id,
              record_id: e.recordId,
              page_id: e.pageId,
              account_id: e.accountId || '',
              status: e.status,
              scheduled_at: e.scheduledAt || '',
              error: sanitizeMcpText(e.error || '').slice(0, 140),
            }));
        }
        if (kind === 'all' || kind === 'jobs') {
          out.publish_jobs = (state.jobs || [])
            .filter(j => ['armed', 'queued', 'waiting_interval', 'running', 'failed', 'needs_review'].includes(j.status))
            .slice(-limit)
            .map(j => ({
              job_id: j.id,
              page_id: j.page,
              target: j.target,
              account_id: j.account || '',
              status: j.status,
              planned_at: j.time || '',
              error: sanitizeMcpText(j.error || '').slice(0, 140),
            }));
        }
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }

      if (toolName === 'open_fb_browser') {
        const aid = String(safeArgs.account_id || '').trim();
        if (!aid) throw new Error('请提供 account_id。');
        const startUrl = String(safeArgs.url || 'https://www.facebook.com/').trim();
        if (!isAllowedFacebookMcpUrl(startUrl)) {
          throw new Error('安全拦截：MCP 浏览器仅允许打开官方 https://*.facebook.com 网址。');
        }
        if (!browser || typeof browser.openMcpBrowserSession !== 'function') {
          throw new Error('浏览器服务尚未就绪。');
        }
        const opened = await browser.openMcpBrowserSession(aid, startUrl);
        const sessionId = 'mcp_' + aid.slice(0, 16);
        openedByAccount.set(aid, {
          sessionId,
          accountId: opened.accountId,
          accountName: opened.accountName,
          page: opened.page,
          context: opened.context,
          targetText: '',
          allowCommentBox: false,
          forbidRe: null,
          lastCandidates: [],
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
        });
        const acting = await browser.getMcpActingIdentity?.(aid).catch(() => null);
        recordMcpLog({ toolName, action: 'mcp_tool', summary: `打开账号浏览器并进入 ${opened.url}`, accountId: aid, pageUrl: opened.url, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId, accountId: aid, summary: `打开浏览器 ${opened.url}` });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              session_id: sessionId,
              account_id: opened.accountId,
              account_name: opened.accountName,
              url: opened.url,
              acting_as: acting || { actingId: opened.actingId || '' },
            }, null, 2),
          }],
        };
      }

      if (toolName === 'close_fb_browser') {
        const aid = String(safeArgs.account_id || '').trim();
        if (!aid) throw new Error('请提供 account_id。');
        openedByAccount.delete(aid);
        if (browser && typeof browser.closeAccount === 'function') {
          await browser.closeAccount(aid);
        }
        recordMcpLog({ toolName, action: 'mcp_tool', summary: '完成任务后自动关闭浏览器并保留登录 Cookie', accountId: aid, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, accountId: aid, summary: '关闭浏览器' });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, closed: true, account_id: aid, cookies_preserved: true }) }] };
      }

      if (toolName === 'switch_fb_page_identity') {
        const aid = String(safeArgs.account_id || '').trim();
        const pid = String(safeArgs.page_id || '').trim();
        if (!aid || !pid) throw new Error('请提供 account_id 与 page_id。');
        if (!browser || typeof browser.switchMcpPageIdentity !== 'function') throw new Error('浏览器服务尚未就绪。');
        const sw = await browser.switchMcpPageIdentity(aid, pid);
        recordMcpLog({ toolName, action: 'mcp_tool', summary: sw.ok ? `已切换并核验专页身份：${sw.pageName || pid}` : `切换专页身份未通过：${sw.message || pid}`, accountId: aid, ok: sw.ok, code: sw.ok ? 'ok' : 'identity_failed', latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, accountId: aid, summary: `切换专页 ${sw.pageName || pid}` });
        return { content: [{ type: 'text', text: JSON.stringify(sw, null, 2) }] };
      }

      if (toolName === 'inspect_fb_page') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const sens = await isSensitiveBrowserPage(target.page);
        if (sens.sensitive) {
          recordMcpLog({ toolName, action: 'blocked', summary: `隐私护栏已拦截检视敏感页面（${sens.kind || 'sensitive'}）`, accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
          throw new Error(`隐私安全护栏拦截：当前为敏感页面（${sens.reason || sens.kind}），严禁暴露给外部 AI。`);
        }
        const allowComment = Boolean(safeArgs.allow_comment_box && target.allowCommentBox);
        const obs = await scanAgentObservation(target.page, { allowCommentBox: allowComment });
        target.lastCandidates = obs.candidates || [];
        const acting = target.accountId && browser?.getMcpActingIdentity ? await browser.getMcpActingIdentity(target.accountId).catch(() => null) : null;
        const compactControls = (obs.candidates || []).map(c => ({
          mark_id: c.id,
          role: c.role,
          in_menu: Boolean(c.inMenu),
          in_dialog: Boolean(c.inDialog),
          is_editor: Boolean(c.isEditor),
          enabled: c.enabled !== false,
          text: sanitizeMcpText(c.text || ''),
          aria: sanitizeMcpText(c.aria || ''),
          cx: c.cx,
          cy: c.cy,
        }));
        const out = {
          ok: true,
          session_id: target.sessionId,
          account_id: target.accountId,
          url: obs.url,
          viewport: { vw: obs.vw, vh: obs.vh },
          acting_as: acting,
          headings: (obs.headings || []).map(sanitizeMcpText),
          ui_state: obs.uiState || {},
          control_count: compactControls.length,
          controls: compactControls,
        };
        recordMcpLog({ toolName, action: 'mcp_inspect', summary: `检视页面（${obs.uiState?.pageType || 'page'} · ${compactControls.length} 个有效控件）`, accountId: target.accountId, pageUrl: obs.url, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `检视页面 ${obs.uiState?.pageType || ''}` });
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }

      if (toolName === 'screenshot_fb_page') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const sens = await isSensitiveBrowserPage(target.page);
        if (sens.sensitive) {
          recordMcpLog({ toolName, action: 'blocked', summary: `隐私护栏已拦截敏感页面截图（${sens.kind || 'sensitive'}）`, accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
          throw new Error(`隐私安全护栏拦截：当前为敏感页面（${sens.reason || sens.kind}），禁止截图。`);
        }
        const withMarks = safeArgs.with_marks !== false;
        let obs = null;
        if (withMarks) {
          obs = await scanAgentObservation(target.page, { allowCommentBox: Boolean(target.allowCommentBox) });
          target.lastCandidates = obs.candidates || [];
          await paintSetOfMarks(target.page, target.lastCandidates).catch(() => {});
        }
        let b64 = '';
        try {
          const buf = await target.page.screenshot({ type: 'jpeg', quality: 72, timeout: 12000 });
          b64 = buf ? buf.toString('base64') : '';
        } finally {
          if (withMarks) await clearSetOfMarks(target.page).catch(() => {});
        }
        if (!b64) throw new Error('页面截图失败（画面为空）。');
        const curUrl = String(target.page.url?.() || '');
        recordMcpLog({ toolName, action: 'mcp_screenshot', summary: `拍摄非敏感页面实时截图${withMarks ? `（含 ${target.lastCandidates.length} 个弹窗编号红框）` : ''}`, accountId: target.accountId, pageUrl: curUrl, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: '截屏观察页面' });
        return {
          content: [
            { type: 'text', text: JSON.stringify({ ok: true, session_id: target.sessionId, url: curUrl, page_type: obs?.uiState?.pageType || '', marks: target.lastCandidates.length }) },
            { type: 'image', data: b64, mimeType: 'image/jpeg' },
          ],
        };
      }

      if (toolName === 'click_fb_element') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        let cx = Number(safeArgs.x);
        let cy = Number(safeArgs.y);
        let label = String(safeArgs.reason || safeArgs.text || '').trim();
        let candidate = null;

        const markId = Number(safeArgs.mark_id);
        if (Number.isInteger(markId) && markId >= 1) {
          if (!Array.isArray(target.lastCandidates) || !target.lastCandidates.length) {
            const obs = await scanAgentObservation(target.page, { allowCommentBox: Boolean(target.allowCommentBox) });
            target.lastCandidates = obs.candidates || [];
          }
          candidate = target.lastCandidates.find(c => Number(c.id) === markId) || null;
          if (!candidate) throw new Error(`未找到编号 #${markId} 的控件，请先重新调用 inspect_fb_page 获取最新编号。`);
          if (candidate.enabled === false) throw new Error(`目标控件 #${markId}（${candidate.text || candidate.aria}）当前为禁用状态不可点击。`);
          cx = candidate.cx;
          cy = candidate.cy;
          label = candidate.text || candidate.aria || label || `#${markId}`;
        } else if (safeArgs.text && (!Number.isFinite(cx) || !Number.isFinite(cy))) {
          const obs = await scanAgentObservation(target.page, { allowCommentBox: Boolean(target.allowCommentBox) });
          target.lastCandidates = obs.candidates || [];
          const needle = String(safeArgs.text).trim().toLowerCase();
          candidate = target.lastCandidates.find(c => c.enabled !== false && (String(c.text || '').toLowerCase().includes(needle) || String(c.aria || '').toLowerCase().includes(needle))) || null;
          if (!candidate) throw new Error(`未在当前激活层找到包含「${safeArgs.text}」的可点击按钮。`);
          cx = candidate.cx;
          cy = candidate.cy;
          label = candidate.text || candidate.aria || safeArgs.text;
        }

        if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx < 2 || cy < 2) {
          throw new Error('请提供有效的 mark_id、text 或 (x, y) 坐标。');
        }
        if (candidate) {
          const safety = isSafeAiTarget({ text: candidate.text, aria: candidate.aria, forbidRe: target.forbidRe });
          if (!safety.safe || EXTRA_AGENT_DANGER_RE.test(`${candidate.text || ''} ${candidate.aria || ''}`)) {
            recordMcpLog({ toolName, action: 'blocked', summary: `安全红线拦截危险点击「${label}」`, accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
            throw new Error(`安全红线拦截：严禁点击危险按钮（${label}）。`);
          }
          if (!target.allowCommentBox && candidate.isCommentBox) {
            recordMcpLog({ toolName, action: 'blocked', summary: '安全红线拦截点击底部评论框', accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
            throw new Error('安全红线拦截：改帖任务严禁点击底部评论框，请先点击右上角「…」→「编辑帖子」。');
          }
        }
        const ptCheck = await inspectPointSafety(target.page, cx, cy, target.forbidRe);
        if (!ptCheck.safe || EXTRA_AGENT_DANGER_RE.test(`${ptCheck.text || ''} ${ptCheck.aria || ''}`)) {
          recordMcpLog({ toolName, action: 'blocked', summary: `坐标红线拦截危险点击（${ptCheck.reason || 'danger'}）`, accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
          throw new Error(`安全红线拦截：该位置属于危险操作控件（${ptCheck.reason || 'trash/boost/logout'}）。`);
        }

        const isSaveLike = /保存|儲存|更改|更新|发布|發佈|save|update|publish/i.test(label);
        // V8.1.88: 保存前防呆检查，严禁把未替换占位符 TARGET_TEXT 保存到 Facebook！
        if (isSaveLike && target.targetText && !isPlaceholderCaptionText(target.targetText)) {
          const preSaveObs = await scanAgentObservation(target.page, { allowCommentBox: Boolean(target.allowCommentBox) }).catch(() => null);
          if (preSaveObs && isPlaceholderCaptionText(preSaveObs.uiState?.editorPreview || '')) {
            recordMcpLog({ toolName, action: 'blocked', summary: '保存前拦截：正文框里仍是占位符 TARGET_TEXT，已阻止点击保存', accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
            throw new Error('安全拦截：检测到正文框内容为占位符 TARGET_TEXT，请先重新调用 type_fb_caption 写入真实文案再保存！');
          }
        }
        await clickCoordinatesVisibly(target.page, Math.round(cx), Math.round(cy), { settings: state.settings || {}, label: `Muse MCP 点击：${label.slice(0, 24)}`, sleep });
        await sleep(isSaveLike ? 1400 : 650);
        const curUrl = String(target.page.url?.() || '');
        const markTag = Number.isInteger(markId) && markId >= 1 ? `#${markId} ` : '';
        recordMcpLog({ toolName, action: 'click', summary: `点击按钮 ${markTag}「${label.slice(0, 36)}」@ (${Math.round(cx)}, ${Math.round(cy)})${safeArgs.reason ? ` · ${String(safeArgs.reason).slice(0, 48)}` : ''}`, accountId: target.accountId, pageUrl: curUrl, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `点击「${label.slice(0, 24)}」` });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, clicked: label, cx: Math.round(cx), cy: Math.round(cy), url: curUrl }) }] };
      }

      if (toolName === 'type_fb_caption') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const resolvedCap = resolveSafeTargetCaption(safeArgs.text, target.targetText);
        if (!resolvedCap.ok) {
          recordMcpLog({ toolName, action: 'blocked', summary: resolvedCap.reason || '拦截无效/占位符文案输入', accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
          throw new Error(resolvedCap.reason || '待输入文案不能为空或占位符。');
        }
        const finalText = resolvedCap.text;
        const allowComment = Boolean(safeArgs.allow_comment_box && target.allowCommentBox);

        let candidate = null;
        const markId = Number(safeArgs.mark_id);
        if (!Array.isArray(target.lastCandidates) || !target.lastCandidates.length) {
          const obs = await scanAgentObservation(target.page, { allowCommentBox: allowComment });
          target.lastCandidates = obs.candidates || [];
        }
        if (Number.isInteger(markId) && markId >= 1) {
          candidate = target.lastCandidates.find(c => Number(c.id) === markId) || null;
        } else {
          candidate = target.lastCandidates.find(c => c.isEditor && !c.isCommentBox) || null;
        }
        if (!candidate || !candidate.isEditor) {
          throw new Error('当前页面未发现可输入的正文编辑框（请先点击「编辑帖子」打开编辑弹窗，不要选评论框）。');
        }
        const combined = `${candidate.text || ''} ${candidate.aria || ''}`;
        if (!allowComment && (candidate.isCommentBox || COMMENT_INPUT_GUARD_RE.test(combined))) {
          recordMcpLog({ toolName, action: 'blocked', summary: '拦截了向底部评论框写入改帖文案', accountId: target.accountId, pageUrl: target.page.url?.() || '', ok: false, code: 'blocked', latencyMs: Date.now() - startedAt });
          throw new Error('安全红线拦截：该输入框是评论框，严禁向评论框填入改帖文案！');
        }

        await clickCoordinatesVisibly(target.page, Math.round(candidate.cx), Math.round(candidate.cy), { settings: state.settings || {}, label: 'Muse MCP 聚焦正文框', sleep });
        await sleep(160);
        if (safeArgs.replace !== false && target.page.keyboard?.press) {
          for (let clr = 0; clr < 2; clr++) {
            await target.page.keyboard.press('Control+a').catch(() => {});
            await sleep(60);
            await target.page.keyboard.press('Backspace').catch(() => {});
            await sleep(90);
          }
        }
        const lines = finalText.replace(/\r\n/g, '\n').split('\n');
        for (let li = 0; li < lines.length; li++) {
          if (lines[li] && target.page.keyboard?.insertText) await target.page.keyboard.insertText(lines[li]).catch(() => {});
          if (li < lines.length - 1 && target.page.keyboard?.press) {
            await target.page.keyboard.press('Shift+Enter').catch(() => {});
            await sleep(50);
          }
        }
        // 真实硬件键击激活 Lexical 脏状态，确保「保存」按钮立刻点亮
        if (typeof target.page.keyboard?.type === 'function' && typeof target.page.keyboard?.press === 'function') {
          await target.page.keyboard.type(' ').catch(() => {});
          await sleep(100);
          await target.page.keyboard.press('Backspace').catch(() => {});
        }
        await sleep(380);
        const postObs = await scanAgentObservation(target.page, { allowCommentBox: allowComment });
        target.lastCandidates = postObs.candidates || [];
        const capPreview = finalText.replace(/\s+/g, ' ').slice(0, 28);
        recordMcpLog({ toolName, action: 'type', summary: `向正文框 #${candidate.id || '?'} @ (${Math.round(candidate.cx)}, ${Math.round(candidate.cy)}) 写入新正文（共 ${finalText.length} 字：「${capPreview}${finalText.length > 28 ? '…' : ''}」），保存按钮：${postObs.uiState?.saveBtnStatus || 'unknown'}`, accountId: target.accountId, pageUrl: postObs.url, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `填写正文 ${finalText.length} 字` });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              typed_length: finalText.length,
              editor_preview: postObs.uiState?.editorPreview || '',
              save_btn_status: postObs.uiState?.saveBtnStatus || 'none',
            }),
          }],
        };
      }

      if (toolName === 'navigate_fb_page') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: true });
        const url = String(safeArgs.url || '').trim();
        if (!isAllowedFacebookMcpUrl(url)) {
          throw new Error('安全拦截：仅允许导航至官方 https://*.facebook.com 网址。');
        }
        await target.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await sleep(1100);
        const curUrl = String(target.page.url?.() || url);
        recordMcpLog({ toolName, action: 'mcp_tool', summary: `跳转 Facebook 页面 ${curUrl}`, accountId: target.accountId, pageUrl: curUrl, latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `跳转到 ${curUrl}` });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, url: curUrl }) }] };
      }

      if (toolName === 'scroll_fb_page') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const dir = String(safeArgs.direction || 'down').toLowerCase() === 'up' ? 'up' : 'down';
        const amount = Math.max(100, Math.min(1600, Math.round(Number(safeArgs.amount) || 420)));
        const delta = dir === 'up' ? -amount : amount;
        await target.page.evaluate(d => {
          window.scrollBy(0, d);
          const scrollables = [...document.querySelectorAll('[role="dialog"] div, div')].filter(el => {
            const st = getComputedStyle(el);
            return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 40;
          });
          for (const el of scrollables.slice(0, 4)) el.scrollTop += d;
        }, delta).catch(() => {});
        await sleep(420);
        recordMcpLog({ toolName, action: 'scroll', summary: `向${dir === 'up' ? '上' : '下'}滚动页面 ${amount}px`, accountId: target.accountId, pageUrl: target.page.url?.() || '', latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `向${dir === 'up' ? '上' : '下'}滚动 ${amount}px` });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, direction: dir, amount }) }] };
      }

      if (toolName === 'press_fb_key') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const key = String(safeArgs.key || '').trim();
        if (!ALLOWED_MCP_KEYS.has(key)) throw new Error(`不支持的按键：${key}`);
        if (target.page.keyboard?.press) await target.page.keyboard.press(key);
        await sleep(360);
        recordMcpLog({ toolName, action: 'key', summary: `按下键盘「${key}」键`, accountId: target.accountId, pageUrl: target.page.url?.() || '', latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, sessionId: target.sessionId, accountId: target.accountId, summary: `按键 ${key}` });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, key }) }] };
      }

      if (toolName === 'browse_fb_naturally') {
        const target = await resolvePageTarget(safeArgs, { autoOpen: false });
        const secs = Math.max(2, Math.min(12, Math.round(Number(safeArgs.seconds) || 5)));
        const steps = Math.max(2, Math.min(6, Math.round(secs / 1.5)));
        for (let s = 0; s < steps; s++) {
          const px = 220 + Math.floor(Math.random() * 280);
          await target.page.evaluate(d => window.scrollBy({ top: d, behavior: 'smooth' }), px).catch(() => {});
          await sleep(Math.round((secs * 1000) / steps));
        }
        if (safeArgs.go_home_after) {
          await target.page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await sleep(1400);
          for (let h = 0; h < 2; h++) {
            await target.page.evaluate(d => window.scrollBy({ top: d, behavior: 'smooth' }), 260 + Math.floor(Math.random() * 200)).catch(() => {});
            await sleep(1600);
          }
        }
        recordMcpLog({ toolName, action: 'mcp_tool', summary: `像真人一样自然浏览页面 ${secs} 秒${safeArgs.go_home_after ? '并回首页浏览' : ''}`, accountId: target.accountId, pageUrl: target.page.url?.() || '', latencyMs: Date.now() - startedAt });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, browsed_seconds: secs, went_home: Boolean(safeArgs.go_home_after) }) }] };
      }

      if (toolName === 'edit_fb_post_by_link') {
        const aid = String(safeArgs.account_id || '').trim();
        const postUrl = String(safeArgs.post_url || '').trim();
        const newCaption = String(safeArgs.new_caption || '');
        if (!aid || !postUrl || !newCaption.trim()) throw new Error('请提供 account_id、post_url 与 new_caption。');
        if (!isAllowedFacebookMcpUrl(postUrl)) throw new Error('安全拦截：post_url 必须为官方 https://*.facebook.com 链接。');
        if (!browser || typeof browser.editPostViaMcp !== 'function') throw new Error('浏览器改帖服务尚未就绪。');
        const res = await browser.editPostViaMcp({ accountId: aid, postUrl, newCaption, pageId: String(safeArgs.page_id || '') });
        recordMcpLog({ toolName, action: 'mcp_edit', summary: res.ok ? `一步改帖成功并核验保存（${res.message || '已落库'}）` : `一步改帖未完成：${res.message || '请用 inspect_fb_page 查看'}`, accountId: aid, pageUrl: postUrl, ok: Boolean(res.ok), code: res.ok ? 'ok' : 'edit_incomplete', latencyMs: Date.now() - startedAt });
        notifyToolActivity({ toolName, accountId: aid, summary: res.ok ? '一步改帖保存成功' : '一步改帖待人工/截图补完' });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: Boolean(res.ok), verified_saved: Boolean(res.ok), message: res.message || '', current_url: res.currentUrl || postUrl }, null, 2) }] };
      }

      if (toolName === 'approve_group_pending_post') {
        const aid = String(safeArgs.account_id || '').trim();
        const approvalUrl = String(safeArgs.approval_url || '').trim();
        const pid = String(safeArgs.page_id || '').trim();
        const preapprove = safeArgs.preapprove_author !== false;
        if (!aid || !approvalUrl) throw new Error('请提供 account_id 与 approval_url。');
        if (!isAllowedFacebookMcpUrl(approvalUrl)) throw new Error('安全拦截：approval_url 必须为官方 https://*.facebook.com 链接。');
        if (!browser || typeof browser.openMcpBrowserSession !== 'function') throw new Error('浏览器服务尚未就绪。');
        if (pid && typeof browser.switchMcpPageIdentity === 'function') {
          await browser.switchMcpPageIdentity(aid, pid).catch(() => {});
        }
        const opened = await browser.openMcpBrowserSession(aid, approvalUrl);
        await sleep(1800);
        const approved = await opened.page.evaluate(({ wantPreapprove }) => {
          const btns = [...document.querySelectorAll('button, [role="button"], [role="menuitem"]')].filter(el => {
            const r = el.getBoundingClientRect();
            return r.width >= 20 && r.height >= 16 && el.disabled !== true && el.getAttribute('aria-disabled') !== 'true';
          });
          // 若页面有「预先批准此作者 / Pre-approve author」复选框或开关，优先勾选
          let preChecked = false;
          if (wantPreapprove) {
            const chk = [...document.querySelectorAll('input[type="checkbox"], [role="checkbox"], [role="switch"]')].find(el => {
              const ctx = String(el.getAttribute('aria-label') || el.closest?.('label, div')?.innerText || '');
              return /预先批准|預先批准|pre-?approve/i.test(ctx);
            });
            if (chk) {
              const checked = chk.checked === true || chk.getAttribute('aria-checked') === 'true';
              if (!checked) { try { chk.click(); } catch {} }
              preChecked = true;
            }
          }
          const approveRe = /^(?:批准|核准|通过|通過|approve|approve\s*post)$/i;
          const hit = btns.find(b => approveRe.test(String(b.innerText || b.getAttribute('aria-label') || '').trim()));
          if (!hit) return { clicked: false, preChecked, foundLabels: btns.slice(0, 12).map(b => String(b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean) };
          const r = hit.getBoundingClientRect();
          try { hit.click(); } catch {}
          return { clicked: true, preChecked, text: String(hit.innerText || '').trim(), bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }, { wantPreapprove: preapprove });
        if (approved?.clicked && approved.bx > 0) {
          await clickCoordinatesVisibly(opened.page, approved.bx, approved.by, { settings: state.settings || {}, label: '批准小组帖', sleep }).catch(() => {});
          await sleep(1500);
        }
        recordMcpLog({ toolName, action: 'mcp_approve', summary: approved?.clicked ? `已批准小组待审帖子${approved.preChecked ? '（并预先批准作者）' : ''}` : '未在当前页面找到可点击的「批准」按钮', accountId: aid, pageUrl: approvalUrl, ok: Boolean(approved?.clicked), code: approved?.clicked ? 'ok' : 'not_found', latencyMs: Date.now() - startedAt });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: Boolean(approved?.clicked), preapproved_author: Boolean(approved?.preChecked), detail: approved }, null, 2) }] };
      }

      if (toolName === 'collect_fb_record_metrics') {
        const aid = String(safeArgs.account_id || '').trim();
        const postUrl = String(safeArgs.post_url || '').trim();
        if (!aid || !postUrl) throw new Error('请提供 account_id 与 post_url。');
        if (!isAllowedFacebookMcpUrl(postUrl)) throw new Error('安全拦截：post_url 必须为官方 https://*.facebook.com 链接。');
        if (!browser || typeof browser.collectMetricsViaMcp !== 'function') throw new Error('采集服务尚未就绪。');
        const col = await browser.collectMetricsViaMcp({ accountId: aid, postUrl });
        const rec = (state.records || []).find(r => r && r.link && String(r.link).replace(/\/+$/, '') === postUrl.replace(/\/+$/, '')) || null;
        const delta = rec && col?.metrics ? {
          likes_delta: (col.metrics.likes != null && rec.likes != null) ? col.metrics.likes - rec.likes : null,
          comments_delta: (col.metrics.comments != null && rec.comments != null) ? col.metrics.comments - rec.comments : null,
          shares_delta: (col.metrics.shares != null && rec.shares != null) ? col.metrics.shares - rec.shares : null,
        } : null;
        recordMcpLog({ toolName, action: 'mcp_tool', summary: `采集帖文数据：赞 ${col.metrics?.likes ?? '-'} · 评 ${col.metrics?.comments ?? '-'} · 转 ${col.metrics?.shares ?? '-'}`, accountId: aid, pageUrl: postUrl, ok: Boolean(col.ok), latencyMs: Date.now() - startedAt });
        return { content: [{ type: 'text', text: JSON.stringify({ ok: Boolean(col.ok), url: col.url, metrics: col.metrics, delta_since_last: delta }, null, 2) }] };
      }

      throw new Error(`未知工具：${toolName}`);
    } catch (err) {
      const msg = sanitizeMcpText(err?.message || err || '工具执行失败');
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }],
      };
    }
  }

  async function handleJsonRpcMessage(msg, reqSessionId) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = msg.id !== undefined ? msg.id : null;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null; // Notification: no JSON-RPC response body
    }
    if (method === 'initialize') {
      const clientVersion = String(params.protocolVersion || MCP_PROTOCOL_VERSION);
      const agreedVersion = ['2025-03-26', '2024-11-05'].includes(clientVersion) ? clientVersion : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: agreedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'nexora-studio-mcp', version },
          instructions: 'Nexora Studio 零本地数据安全 Facebook 浏览器操控 MCP 服务。严禁访问本机文件、Cookie 或点击删除/速推按钮。',
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOL_DEFINITIONS } };
    }
    if (method === 'tools/call') {
      const name = String(params.name || '').trim();
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (!name || !MCP_TOOL_DEFINITIONS.some(t => t.name === name)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      }
      if (reqSessionId && mcpSessions.has(reqSessionId)) {
        mcpSessions.get(reqSessionId).lastSeenAt = Date.now();
      }
      const result = await executeTool(name, args);
      return { jsonrpc: '2.0', id, result };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  function stopTunnel() {
    tunnelIntentionalStop = true;
    if (tunnelHealthTimer) {
      clearInterval(tunnelHealthTimer);
      tunnelHealthTimer = null;
    }
    tunnelFailStreak = 0;
    if (tunnelProc && !tunnelProc.killed) {
      try { tunnelProc.kill(); } catch {}
    }
    tunnelProc = null;
    tunnelState.status = 'stopped';
    tunnelState.publicUrl = '';
    tunnelState.publicMcpUrl = '';
    tunnelState.error = '';
    emit();
  }

  function probeTunnelHealth(publicUrl) {
    return new Promise(resolve => {
      try {
        const target = `${String(publicUrl || '').replace(/\/+$/, '')}/health`;
        const u = new URL(target);
        const client = u.protocol === 'https:' ? https : http;
        const req = client.get(target, { timeout: 8000 }, res => {
          res.resume();
          resolve(res.statusCode === 200);
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
      } catch {
        resolve(false);
      }
    });
  }

  function startTunnelProcess({ mode = 'quick', fixedPublicUrl = '' } = {}) {
    stopTunnel();
    tunnelIntentionalStop = false;
    tunnelState.mode = mode;
    tunnelState.cloudflaredPath = findCloudflaredExecutable({ dataDir, resourcesPath });

    if (mode === 'local') {
      tunnelState.status = 'local_only';
      tunnelState.publicUrl = fixedPublicUrl || '';
      tunnelState.publicMcpUrl = fixedPublicUrl ? `${fixedPublicUrl.replace(/\/+$/, '')}/mcp/` : '';
      emit();
      return;
    }

    const cfPath = tunnelState.cloudflaredPath;
    if (!cfPath) {
      tunnelState.status = 'unavailable';
      tunnelState.error = '本机暂未检测到 cloudflared.exe，可点击下方「一键安装 cloudflared」自动下载官方隧道组件。';
      emit();
      return;
    }

    let args = [];
    if (mode === 'named') {
      const sec = readSecrets();
      if (!sec.tunnelToken) {
        tunnelState.status = 'error';
        tunnelState.error = '固定域名模式需要先填写 Cloudflare Tunnel Token。';
        emit();
        return;
      }
      args = ['tunnel', '--no-autoupdate', 'run', '--token', sec.tunnelToken];
      tunnelState.status = 'starting';
      tunnelState.publicUrl = fixedPublicUrl || '';
      tunnelState.publicMcpUrl = fixedPublicUrl ? `${fixedPublicUrl.replace(/\/+$/, '')}/mcp/` : '';
    } else {
      args = ['tunnel', '--url', `http://127.0.0.1:${boundPort}`, '--no-autoupdate', '--protocol', 'http2'];
      tunnelState.status = 'starting';
    }

    emit();
    const child = spawn(cfPath, args, { windowsHide: true });
    tunnelProc = child;

    const handleLog = chunk => {
      if (tunnelProc !== child) return;
      const line = chunk.toString('utf8');
      if (mode === 'quick') {
        const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && m[0]) {
          tunnelState.publicUrl = m[0];
          tunnelState.publicMcpUrl = `${m[0]}/mcp/`;
          tunnelState.status = 'connected';
          tunnelState.error = '';
          logger?.info?.('muse-mcp:tunnel-connected', JSON.stringify({ mode, publicMcpUrl: tunnelState.publicMcpUrl }));
          emit();
        }
      } else if (mode === 'named') {
        if (/registered tunnel connection|connection .* registered/i.test(line)) {
          tunnelState.status = 'connected';
          tunnelState.error = '';
          emit();
        }
      }
    };

    child.stdout?.on('data', handleLog);
    child.stderr?.on('data', handleLog);
    child.on('error', err => {
      if (tunnelProc !== child) return;
      tunnelState.status = 'error';
      tunnelState.error = `启动隧道进程失败：${String(err?.message || err).slice(0, 140)}`;
      emit();
    });
    child.on('exit', code => {
      if (tunnelProc !== child) return;
      tunnelProc = null;
      if (tunnelIntentionalStop || closing) return;
      tunnelState.status = 'error';
      tunnelState.error = `公网隧道意外断开（退出码 ${code ?? '?'}），将在 6 秒后自动重连…`;
      emit();
      const tm = setTimeout(() => {
        if (!closing && !tunnelIntentionalStop && httpServer) {
          startTunnelProcess({ mode, fixedPublicUrl });
        }
      }, 6000);
      tm.unref?.();
    });

    // 每 45 秒探活一次公网通道，发现僵尸隧道自动重启恢复
    tunnelHealthTimer = setInterval(async () => {
      if (closing || tunnelIntentionalStop || tunnelProc !== child || !tunnelState.publicUrl) return;
      const ok = await probeTunnelHealth(tunnelState.publicUrl);
      if (tunnelProc !== child || tunnelIntentionalStop) return;
      if (ok) {
        tunnelFailStreak = 0;
        if (tunnelState.status !== 'connected') {
          tunnelState.status = 'connected';
          tunnelState.error = '';
          emit();
        }
      } else {
        tunnelFailStreak++;
        if (tunnelFailStreak >= 2) {
          tunnelFailStreak = 0;
          tunnelState.lastHealAt = new Date().toISOString();
          logger?.warn?.('muse-mcp:tunnel-heal', '检测到公网通道无响应，正在自动重连');
          startTunnelProcess({ mode, fixedPublicUrl });
        }
      }
    }, 45000);
    tunnelHealthTimer.unref?.();
  }

  async function start({ port = 19480, tunnelMode = 'quick', fixedPublicUrl = '', startTunnel = true } = {}) {
    ensureBearerToken();
    const desiredPort = Number.isInteger(Number(port)) && Number(port) >= 0 && Number(port) <= 65535 ? Number(port) : 19480;

    if (httpServer && boundPort) {
      if (startTunnel) startTunnelProcess({ mode: tunnelMode, fixedPublicUrl });
      return getStatus({ includeToken: true });
    }

    const server = http.createServer(async (req, res) => {
      try {
        const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const urlPath = parsedUrl.pathname;

        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID, Accept');
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (urlPath === '/' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, service: 'nexora-studio-mcp', version, zero_local_data: true, mcp_endpoint: '/mcp/', health_endpoint: '/health' }));
          return;
        }

        if (urlPath === '/health' && req.method === 'GET') {
          const authRes = verifyAuth(req, parsedUrl);
          const payload = {
            ok: true,
            service: 'nexora-studio-mcp',
            version,
            zero_local_data: true,
            authenticated: authRes.ok,
            started_at: startedAt,
          };
          if (authRes.ok) {
            payload.active_sessions = mcpSessions.size;
            payload.live_page_sessions = liveSessions.size;
            payload.opened_browsers = openedByAccount.size;
            payload.tunnel = { mode: tunnelState.mode, status: tunnelState.status, publicMcpUrl: tunnelState.publicMcpUrl };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }

        if (urlPath !== '/mcp' && urlPath !== '/mcp/') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not_found' }));
          return;
        }

        const authRes = verifyAuth(req, parsedUrl);
        if (!authRes.ok) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized', detail: 'Bearer Token 无效，请在 Nexora Studio「Muse AI 账号池」复制最新访问密钥。' }));
          return;
        }
        if (authRes.isGrace) res.setHeader('X-Nexora-Token-Status', 'grace');

        if (req.method === 'DELETE') {
          const sid = String(req.headers['mcp-session-id'] || '').trim();
          if (sid) mcpSessions.delete(sid);
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' });
          res.end(JSON.stringify({ error: 'method_not_allowed' }));
          return;
        }

        const chunks = [];
        let bodyBytes = 0;
        for await (const chunk of req) {
          bodyBytes += chunk.length;
          if (bodyBytes > 2 * 1024 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'payload_too_large' }));
            return;
          }
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        let parsed;
        try {
          parsed = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
          return;
        }

        let sid = String(req.headers['mcp-session-id'] || '').trim();
        const isBatch = Array.isArray(parsed);
        const list = isBatch ? parsed : [parsed];
        const hasInit = list.some(m => m && m.method === 'initialize');
        if (hasInit) {
          sid = crypto.randomUUID();
          const clientName = String(list.find(m => m?.method === 'initialize')?.params?.clientInfo?.name || 'muse');
          mcpSessions.set(sid, { createdAt: Date.now(), lastSeenAt: Date.now(), clientName });
          res.setHeader('Mcp-Session-Id', sid);
        } else if (sid && !mcpSessions.has(sid)) {
          // 自动容错恢复无状态会话，避免重启后客户端报 404/400 卡死
          mcpSessions.set(sid, { createdAt: Date.now(), lastSeenAt: Date.now(), clientName: 'resumed' });
        }

        const responses = [];
        for (const item of list) {
          const out = await handleJsonRpcMessage(item, sid);
          if (out !== null) responses.push(out);
        }
        if (!responses.length) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(isBatch ? responses : responses[0]));
      } catch (err) {
        logger?.warn?.('muse-mcp:http-error', String(err?.message || err).slice(0, 200));
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }));
        }
      }
    });

    const listenOn = p => new Promise((resolve, reject) => {
      const onErr = err => { server.removeListener('listening', onOk); reject(err); };
      const onOk = () => { server.removeListener('error', onErr); resolve(server.address().port); };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(p, '127.0.0.1');
    });

    try {
      boundPort = await listenOn(desiredPort);
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && desiredPort !== 0) {
        boundPort = await listenOn(0);
      } else {
        throw err;
      }
    }

    httpServer = server;
    startedAt = new Date().toISOString();
    logger?.info?.('muse-mcp:started', JSON.stringify({ port: boundPort, tunnelMode }));
    if (startTunnel) {
      startTunnelProcess({ mode: tunnelMode, fixedPublicUrl });
    } else {
      tunnelState.mode = 'local';
      tunnelState.status = 'local_only';
    }
    emit();
    return getStatus({ includeToken: true });
  }

  async function stop() {
    stopTunnel();
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      boundPort = 0;
      await new Promise(resolve => {
        try { srv.close(() => resolve()); } catch { resolve(); }
      });
    }
    mcpSessions.clear();
    emit();
    return getStatus({ includeToken: true });
  }

  async function downloadCloudflared() {
    if (process.platform !== 'win32') {
      throw new Error('一键安装仅支持 Windows，其他系统请通过包管理器安装 cloudflared。');
    }
    if (!dataDir) throw new Error('未配置软件数据目录。');
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const dest = path.join(binDir, 'cloudflared.exe');
    const tmp = dest + '.tmp';

    const downloadFollow = (urlStr, depth = 0) => new Promise((resolve, reject) => {
      if (depth > 6) return reject(new Error('下载重定向次数过多'));
      const u = new URL(urlStr);
      if (u.protocol !== 'https:' || !/(?:^|\.)(?:github\.com|githubusercontent\.com)$/i.test(u.hostname)) {
        return reject(new Error('安全拦截：仅允许从 GitHub 官方发布源下载 cloudflared'));
      }
      const req = https.get(urlStr, { headers: { 'User-Agent': 'NexoraStudio-MCP' }, timeout: 60000 }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          downloadFollow(res.headers.location, depth + 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`下载失败（HTTP ${res.statusCode}）`));
        }
        const out = fs.createWriteStream(tmp);
        res.pipe(out);
        out.on('finish', () => { out.close(() => resolve()); });
        out.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('下载 cloudflared 超时，请检查网络。')); });
      req.on('error', reject);
    });

    try {
      await downloadFollow(CLOUDFLARED_DOWNLOAD_URL);
      const stat = fs.statSync(tmp);
      if (stat.size < 5 * 1024 * 1024) throw new Error('下载的文件不完整，请重试。');
      fs.renameSync(tmp, dest);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      throw e;
    }
    tunnelState.cloudflaredPath = dest;
    emit();
    return { ok: true, path: dest, status: getStatus({ includeToken: true }) };
  }

  async function refreshTunnel({ mode = '', fixedPublicUrl = '', waitMs = 12000 } = {}) {
    if (!httpServer || !boundPort) {
      throw new Error('请先开启 Muse MCP 服务，再刷新临时公网地址。');
    }
    const nextMode = ['quick', 'named', 'local'].includes(String(mode || '')) ? String(mode) : (tunnelState.mode || 'quick');
    const prevUrl = tunnelState.publicMcpUrl || '';
    startTunnelProcess({ mode: nextMode, fixedPublicUrl });
    if (nextMode === 'quick') {
      const deadline = Date.now() + Math.max(3000, Math.min(20000, Number(waitMs) || 12000));
      while (Date.now() < deadline) {
        if (tunnelState.status === 'connected' && tunnelState.publicMcpUrl && tunnelState.publicMcpUrl !== prevUrl) break;
        if (tunnelState.status === 'error' || tunnelState.status === 'unavailable') break;
        await sleep(300);
      }
    }
    emit();
    return getStatus({ includeToken: true });
  }

  function getStatus({ includeToken = false } = {}) {
    const sec = readSecrets();
    const token = sec.token || ensureBearerToken();
    const localBase = boundPort ? `http://127.0.0.1:${boundPort}` : '';
    const localMcpUrl = localBase ? `${localBase}/mcp/` : '';
    const publicMcpUrl = tunnelState.publicMcpUrl || '';
    const cfPath = tunnelState.cloudflaredPath || findCloudflaredExecutable({ dataDir, resourcesPath });
    return {
      running: Boolean(httpServer && boundPort),
      port: boundPort,
      startedAt,
      zeroLocalData: true,
      toolCount: MCP_TOOL_DEFINITIONS.length,
      localMcpUrl,
      publicUrl: tunnelState.publicUrl || '',
      publicMcpUrl,
      hasCloudflared: Boolean(cfPath),
      cloudflaredDetected: Boolean(cfPath),
      hasTunnelToken: Boolean(sec.tunnelToken),
      graceTokenCount: (sec.graceTokens || []).length,
      activeMcpSessions: mcpSessions.size,
      livePageSessions: liveSessions.size,
      openedBrowsers: openedByAccount.size,
      tunnel: {
        mode: tunnelState.mode,
        status: tunnelState.status,
        publicUrl: tunnelState.publicUrl,
        publicMcpUrl: tunnelState.publicMcpUrl,
        error: tunnelState.error,
        lastHealAt: tunnelState.lastHealAt,
      },
      ...(includeToken ? {
        token,
        connectPrompt: buildMuseMcpConnectPrompt({ publicMcpUrl, localMcpUrl, token, isUpdate: false }),
        updatePrompt: buildMuseMcpConnectPrompt({ publicMcpUrl, localMcpUrl, token, isUpdate: true }),
      } : { tokenPreview: token ? `${token.slice(0, 10)}…${token.slice(-4)}` : '' }),
      sopPrompt: buildMuseMcpSopPrompt({ publicMcpUrl, localMcpUrl }),
    };
  }

  async function close() {
    closing = true;
    await stop();
    liveSessions.clear();
    openedByAccount.clear();
  }

  return {
    start,
    stop,
    close,
    refreshTunnel,
    getStatus,
    regenerateToken,
    clearGraceTokens,
    saveTunnelToken,
    downloadCloudflared,
    registerLivePageSession,
    unregisterLivePageSession,
    getLastActivityAt,
    onToolActivity,
    executeTool,
  };
}

module.exports = {
  ALLOWED_MCP_FB_HOSTS,
  MCP_TOOL_DEFINITIONS,
  MCP_PROTOCOL_VERSION,
  isAllowedFacebookMcpUrl,
  sanitizeMcpText,
  findCloudflaredExecutable,
  buildMuseMcpConnectPrompt,
  buildMuseMcpSopPrompt,
  createMuseMcpServer,
};
