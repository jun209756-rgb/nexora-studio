'use strict';

// V8.1.78: Muse 多步智能浏览器操作代理（Observe -> Think -> Safety Gate -> Act -> Verify）
// 当常规 DOM 遇到 Facebook 新版界面（如 /post/edit/ 编辑 Reels、建专页向导变化、弹窗遮挡等）时，
// 不再机械写死失败，而是把当前非敏感页面元素编号交给 Muse（或 Gemini/Groq）逐步理解并自主完成点击、输入、滚动与保存。
// 安全铁律：
// 1. 任何敏感页面（登录、密码、二步验证、安全设置、支付账单、私信）一律硬拦截，绝不外发。
// 2. 任何危险操作（删除、移至垃圾箱、速推、广告、支付、退出登录、停用账号）一律在本地红线拦截。
// 3. 严禁访问本机文件、Cookie 或非 Facebook 官方 HTTPS 域。

const {
  DANGEROUS_CLICK_RE,
  isSafeAiTarget,
  parseAiLocateJson,
  paintSetOfMarks,
  clearSetOfMarks,
  inspectPointSafety,
  isSensitiveBrowserPage,
  recordAiVisionRequest,
  clickCoordinatesVisibly,
} = require('./browser-ai-vision.cjs');

const EXTRA_AGENT_DANGER_RE = /移至垃圾箱|移至回收站|move\s*to\s*trash|delete\s*permanently|永久删除|移至私密文件夹|move\s*to\s*archive|archive/i;
const TEMPLATE_PLACEHOLDER_REASON_RE = /^(?:中文原因|中文简述|中文说明|简述原因|一句话说明|具体实际障碍|<[^>]{1,32}>)$/;
const COMMENT_INPUT_GUARD_RE = /搜索|搜尋|search|评论|評論|留言|回复|回覆|回应|回應|comment|reply|answer|komentar|комментар|respuesta|répondre|kommentieren|コメント|댓글|以.{1,48}的身份/i;
// V8.1.88: 识别并拦截所有占位符变体（防止 Muse 网页把 __TARGET_TEXT__ 渲染成 Markdown 粗体 "TARGET_TEXT" 后被原样写入帖文！）
const PLACEHOLDER_CAPTION_RE = /^[\s_\*\[\]{}<>"'`]*(?:TARGET[\s_-]*TEXT|NEW[\s_-]*CAPTION|CAPTION[\s_-]*PLACEHOLDER|POST[\s_-]*TEXT)[\s_\*\[\]{}<>"'`]*$/i;

function isPlaceholderCaptionText(raw) {
  const s = String(raw ?? '').trim();
  return Boolean(s && PLACEHOLDER_CAPTION_RE.test(s));
}

function resolveSafeTargetCaption(requestedText, targetText = '') {
  const locked = String(targetText ?? '');
  const req = String(requestedText ?? '');
  // 硬锁定：只要当前任务明确指定了目标文案 targetText（例如改帖/发帖/置顶留言），一律强制写入本地精确目标文案，
  // 彻底杜绝任何模型把占位符（如 TARGET_TEXT / __TARGET_TEXT__ / [[TARGET_TEXT]]）或翻译篡改写入 Facebook！
  if (locked.trim()) {
    return { ok: true, text: locked, source: 'locked-target' };
  }
  if (!req.trim()) {
    return { ok: false, text: '', reason: '待输入文案不能为空' };
  }
  if (isPlaceholderCaptionText(req)) {
    return { ok: false, text: '', reason: '拦截了未替换的占位符文本（TARGET_TEXT），已阻止写入 Facebook 帖文' };
  }
  return { ok: true, text: req, source: 'requested' };
}
// V8.1.87: 过滤背景导航、广告与评论区点赞/回复/举报等噪声按钮，让控件表干净精简，避免把 48 个无关元素塞给 Muse！
const AGENT_NOISE_CONTROL_RE = /^(?:赞|讚|点赞|like|踩评论|回复|回覆|reply|隐藏|隱藏|hide|查看翻译|查看翻譯|查看原文|发消息|發訊息|移除预览|移除預覽|取消静音|取消靜音|搜索\s*reels|调整大小|調整大小|暂停动图|暫停動圖|上一条快拍|下一条快拍|上一行|下一行|广告主|赞助内容|贊助內容|广告管理工具|广告中心|创作者面板|商企面板|Meta\s*Business\s*Suite|Meta\s*AI|动态|動態|小组|小組|快速访问列表|直播视频|创建快拍|创建\s*Reels|展开|展開)$/i;
const AGENT_NOISE_ARIA_RE = /留下心情|更改赞心情|移除赞|赞，\d|点赞，\d|评论，\d|分享，\d|踩评论|删除、隐藏或举报此项|查看身份徽章|赞助内容|广告主|用虚拟形象贴图评论|用动图评论|用贴图评论|插入表情|附加照片或视频|切换到其他个人主页|查看更多探索内容|暂停动图|上一条快拍|下一条快拍|上一行|下一行|取消静音|搜索\s*Reels|调整大小|隐藏.{1,40}的帖子/i;
const ALLOWED_AGENT_KEYS = new Set(['Escape', 'Enter', 'Tab', 'PageDown', 'PageUp']);

function parseAgentAction(rawText, candidates = [], { vw = 1280, vh = 800, forbidRe = null, allowCommentBox = false } = {}) {
  const parsed = parseAiLocateJson(rawText);
  if (!parsed) return { ok: false, reason: 'invalid-json' };
  const action = String(parsed.action || '').trim().toLowerCase();
  const reason = String(parsed.reason || '').slice(0, 140);
  if (reason && TEMPLATE_PLACEHOLDER_REASON_RE.test(reason.trim())) {
    return { ok: false, reason: 'prompt-echo-placeholder' };
  }

  if (action === 'done') return { ok: true, action: 'done', reason };
  if (action === 'stuck' || action === 'fail') return { ok: true, action: 'stuck', reason: reason || '页面无法继续操作' };
  if (action === 'wait') {
    const ms = Math.min(3500, Math.max(400, Math.round(Number(parsed.ms) || 1500)));
    return { ok: true, action: 'wait', ms, reason };
  }
  if (action === 'scroll') {
    const direction = String(parsed.direction || 'down').toLowerCase() === 'up' ? 'up' : 'down';
    return { ok: true, action: 'scroll', direction, reason };
  }
  if (action === 'key') {
    const key = String(parsed.key || 'Escape').trim();
    if (!ALLOWED_AGENT_KEYS.has(key)) return { ok: false, reason: 'unsupported-key:' + key.slice(0, 24) };
    return { ok: true, action: 'key', key, reason };
  }

  if (action === 'click' || action === 'type') {
    const markId = Number(parsed.markId ?? parsed.mark_id ?? parsed.id);
    const candidate = Number.isInteger(markId) && markId >= 1
      ? candidates.find(c => Number(c.id) === markId) || null
      : null;

    if (candidate) {
      const safety = isSafeAiTarget({ text: candidate.text, aria: candidate.aria, forbidRe });
      if (!safety.safe) return { ok: false, reason: safety.reason };
      const combined = `${candidate.text || ''} ${candidate.aria || ''}`;
      if (EXTRA_AGENT_DANGER_RE.test(combined)) return { ok: false, reason: 'blocked-trash-or-archive' };
      // V8.1.86: 改帖任务严禁往底部评论框输入或误点评论框！
      if (!allowCommentBox && (candidate.isCommentBox || (action === 'type' && COMMENT_INPUT_GUARD_RE.test(combined)))) {
        return { ok: false, reason: 'blocked-comment-box' };
      }
      if (action === 'click' && candidate.enabled === false) return { ok: false, reason: 'candidate-disabled' };
      if (action === 'type' && !candidate.isEditor) return { ok: false, reason: 'not-an-editor' };
      const cx = Number(candidate.cx), cy = Number(candidate.cy);
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || cx < 2 || cy < 2 || cx > vw - 2 || cy > vh - 2) {
        return { ok: false, reason: 'out-of-bounds' };
      }
      return {
        ok: true,
        action,
        markId,
        candidate,
        cx: Math.round(cx),
        cy: Math.round(cy),
        text: typeof parsed.text === 'string' ? parsed.text : '',
        replace: parsed.replace !== false,
        reason,
      };
    }

    const box = Array.isArray(parsed.box) ? parsed.box : null;
    if (action === 'click' && box && box.length === 4 && box.every(n => Number.isFinite(Number(n)))) {
      const [ymin, xmin, ymax, xmax] = box.map(Number);
      if (ymin >= 0 && xmin >= 0 && ymax > ymin && xmax > xmin && ymax <= 1000 && xmax <= 1000) {
        const cx = Math.round(((xmin + xmax) / 2000) * vw);
        const cy = Math.round(((ymin + ymax) / 2000) * vh);
        if (cx >= 4 && cy >= 4 && cx <= vw - 4 && cy <= vh - 4) {
          return { ok: true, action: 'click', markId: null, candidate: null, cx, cy, reason };
        }
      }
    }
    return { ok: false, reason: 'missing-valid-mark' };
  }

  return { ok: false, reason: 'unsupported-action:' + action.slice(0, 32) };
}

async function scanAgentObservation(page, { allowCommentBox = false } = {}) {
  return page.evaluate(({ allowCommentBox, commentGuardSrc, noiseTextSrc, noiseAriaSrc }) => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const commentGuardRe = new RegExp(commentGuardSrc, 'i');
    const noiseTextRe = new RegExp(noiseTextSrc, 'i');
    const noiseAriaRe = new RegExp(noiseAriaSrc, 'i');
    const editHeadRe = /编辑帖子|編輯貼文|编辑帖文|编辑\s*reels?|編輯\s*reels?|编辑视频|edit post|edit reels?|edit video|редактировать|izmeni|uredi|editar|modifier/i;
    const postViewHeadRe = /(?:的帖子|的貼文|的贴文|'s post|’s post|的动态|的動態)\s*$/i;
    const highSignalRe = /查看成效分析|查看洞察|洞察|insights|编辑|編輯|edit|保存|儲存|更改|更新|发布|發佈|save|update|publish|更多|此帖子|此貼文|操作|actions|关闭|關閉|close|确认|確定|批准|核准|approve/i;
    const isVis = el => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return null;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return null;
      if (r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) return null;
      const st = getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity || 1) < 0.05) return null;
      return r;
    };

    const visibleMenus = [...document.querySelectorAll('[role="menu"]')].filter(el => isVis(el));
    const visibleDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(el => {
      const r = isVis(el);
      return r && r.width >= 260 && r.height >= 180;
    });
    const topDialog = visibleDialogs.length ? visibleDialogs[visibleDialogs.length - 1] : null;
    const dialogTitle = topDialog
      ? String(topDialog.querySelector('h1, h2, h3, [role="heading"]')?.innerText || topDialog.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60)
      : '';
    const isEditDialog = Boolean(topDialog && editHeadRe.test(dialogTitle));
    const isPostViewModal = Boolean(topDialog && !isEditDialog && postViewHeadRe.test(dialogTitle));

    const headingRoots = topDialog ? [topDialog] : [document];
    const headings = headingRoots.flatMap(root => [...root.querySelectorAll('h1, h2, h3, [role="heading"]')])
      .filter(el => isVis(el))
      .map(el => String(el.innerText || '').replace(/\s+/g, ' ').trim())
      .filter(t => t && t.length <= 60)
      .slice(0, 6);

    // V8.1.87: 严格激活层作用域！只要弹窗打开，绝不再扫描背后发灰的左侧导航栏、动态流和右侧赞助广告！
    const selector = 'button, [role="button"], [role="menuitem"], [role="switch"], [role="tab"], [role="textbox"], [contenteditable="true"], [data-lexical-editor="true"], textarea, input[type="text"], a[role="menuitem"], a[href]';
    let nodes = [];
    if (topDialog) {
      const nodeSet = new Set();
      for (const m of visibleMenus) {
        for (const el of m.querySelectorAll(selector)) nodeSet.add(el);
      }
      for (const el of topDialog.querySelectorAll(selector)) nodeSet.add(el);
      nodes = [...nodeSet];
    } else if (visibleMenus.length) {
      const nodeSet = new Set();
      for (const m of visibleMenus) {
        for (const el of m.querySelectorAll(selector)) nodeSet.add(el);
      }
      for (const el of document.querySelectorAll(selector)) nodeSet.add(el);
      nodes = [...nodeSet];
    } else {
      nodes = [...document.querySelectorAll(selector)];
    }

    const raw = [];
    const seen = new Set();
    let editorPreview = '';
    let saveBtnStatus = 'none';
    for (const el of nodes) {
      if (el.id === '__nexora_som_overlay' || el.closest?.('#__nexora_som_overlay') || el.id === 'muse-live-status' || el.id === 'muse-live-pointer') continue;
      const r = isVis(el);
      if (!r) continue;
      const tag = String(el.tagName || '').toLowerCase();
      const role = String(el.getAttribute?.('role') || '').toLowerCase();
      const rawIsTextbox = tag === 'textarea' || tag === 'input' || role === 'textbox' || el.getAttribute?.('contenteditable') === 'true' || el.getAttribute?.('data-lexical-editor') === 'true';
      if (el.closest?.('[role="banner"]') && !rawIsTextbox) continue;
      if (!topDialog && el.closest?.('[role="navigation"]') && !rawIsTextbox && !el.closest?.('[role="menu"]')) continue;
      if (tag === 'a' && !role && (r.width > vw * 0.85 || r.height > vh * 0.6)) continue;
      const aria = String(el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || el.getAttribute?.('aria-placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const text = String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const formAria = String(el.closest?.('form')?.getAttribute?.('aria-label') || '').trim();
      const isCommentBox = rawIsTextbox && (commentGuardRe.test(`${aria} ${formAria}`) || (isPostViewModal && !isEditDialog));
      // 改帖场景下彻底隐藏底部评论框，避免 Muse 误把评论框当正文编辑框！
      if (isCommentBox && !allowCommentBox) continue;
      const isEditor = rawIsTextbox && (!isCommentBox || allowCommentBox);
      if (!aria && !text && !isEditor) continue;
      const inMenu = Boolean(el.closest?.('[role="menu"]'));
      const inDialog = Boolean(topDialog && topDialog.contains(el));
      const combined = `${text} ${aria}`.trim();
      const isHighSignal = isEditor || inMenu || highSignalRe.test(combined);
      // 过滤评论区点赞/回复/举报与侧边栏广告等噪声控件，把控件表瘦身到 8~22 个高信噪比控件！
      if (!isHighSignal && !isEditDialog) {
        if ((text && noiseTextRe.test(text)) || (aria && noiseAriaRe.test(aria))) continue;
        // 在非弹窗页面，过滤纯个人评论者姓名链接（无 aria 且在评论区窄栏内）
        if (tag === 'a' && !aria && r.left > vw * 0.72 && r.top > 240 && !highSignalRe.test(text)) continue;
      }
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const key = `${Math.round(cx / 12)}_${Math.round(cy / 12)}_${role || tag}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const enabled = el.disabled !== true && el.getAttribute?.('aria-disabled') !== 'true';
      if (isEditor && !isCommentBox) {
        editorPreview = String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      }
      if (/^(?:保存|儲存|保存更改|更改|更新|发布|發佈|save|save changes|update|publish)$/i.test(text || aria)) {
        saveBtnStatus = enabled ? 'enabled' : 'disabled';
      }
      const priority = (inMenu ? 500 : 0) + (inDialog ? 240 : 0) + (isEditor ? 180 : 0)
        + (highSignalRe.test(combined) ? 120 : 0);
      raw.push({
        priority,
        tag,
        role: role || tag,
        text,
        aria,
        isEditor,
        isCommentBox,
        enabled,
        inMenu,
        inDialog,
        cx,
        cy,
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
      });
    }

    raw.sort((a, b) => b.priority - a.priority || a.y - b.y);
    const out = raw.slice(0, 22).map((item, idx) => ({ id: idx + 1, ...item }));

    const curUrl = String(location.href || '');
    let pageType = 'post_detail';
    if (/business\.facebook\.com\/latest\/composer/i.test(curUrl)) pageType = 'mbs_composer';
    else if (/\/post\/edit\b/i.test(curUrl)) pageType = 'post_edit_page';
    else if (/\/content\/insights\b/i.test(curUrl)) pageType = 'reel_insights';
    else if (isEditDialog || (topDialog && saveBtnStatus !== 'none' && out.some(c => c.isEditor && c.inDialog))) pageType = 'edit_post_dialog';
    else if (isPostViewModal) pageType = 'group_post_modal';
    else if (/\/reels?\//i.test(curUrl)) pageType = 'reel_view';

    return {
      url: curUrl,
      vw,
      vh,
      headings,
      uiState: {
        pageType,
        menuOpen: visibleMenus.length > 0,
        dialogCount: visibleDialogs.length,
        dialogTitle,
        scopedToDialog: Boolean(topDialog),
        isEditDialog,
        isPostViewModal,
        hasEditor: out.some(c => c.isEditor),
        editorPreview,
        saveBtnStatus,
      },
      candidates: out,
    };
  }, {
    allowCommentBox: Boolean(allowCommentBox),
    commentGuardSrc: COMMENT_INPUT_GUARD_RE.source,
    noiseTextSrc: AGENT_NOISE_CONTROL_RE.source,
    noiseAriaSrc: AGENT_NOISE_ARIA_RE.source,
  })
    .catch(() => ({ url: '', vw: 1280, vh: 800, headings: [], uiState: {}, candidates: [] }));
}

async function runMuseAgentLoop({
  page,
  ai,
  goal = '',
  purpose = 'Muse 智能自主操作',
  targetText = '',
  maxSteps = 6,
  forbidNote = '',
  forbidRe = null,
  verifyDone = null,
  store = null,
  settings = null,
  logger = null,
  step = async () => {},
  task = null,
  accountId = '',
  accountName = '',
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  if (!page || !ai || typeof ai.locateUIElement !== 'function') {
    return { ok: false, reason: 'ai-unavailable', steps: [] };
  }
  if (typeof ai.hasAssistKey === 'function' && !ai.hasAssistKey()) {
    return { ok: false, reason: 'no-ai-key', steps: [] };
  }
  const effectiveSettings = settings || (() => { try { return store?.read?.()?.settings || {}; } catch { return {}; } })();
  const allowScreenshot = effectiveSettings.aiVisionSendScreenshot !== false;
  const blockSensitive = effectiveSettings.aiVisionBlockSensitivePages !== false;
  const allowCommentBox = /评论|評論|留言|置顶|pin\s*comment/i.test(`${purpose} ${goal}`) && !/编辑帖子|編輯貼文|改帖|edit\s*post/i.test(`${purpose} ${goal}`);
  const limit = Math.max(1, Math.min(10, Math.round(Number(maxSteps) || 6)));
  const history = [];
  let forceScreenshotNext = false;
  let triedScreenshotOnStuck = false;

  const PAGE_TYPE_HINTS = {
    group_post_modal: '当前打开的是「小组帖文详情弹窗」（还没进入编辑模式！严禁碰底部评论框，请先点击弹窗内右上角的「… / 更多 / 此帖子的操作」按钮，再在展开菜单里点「编辑帖子」）',
    edit_post_dialog: '当前已进入「编辑帖子弹窗」，直接对正文输入框执行 type 填入 [[TARGET_TEXT]]，然后点击底部「保存 / Save」按钮',
    post_edit_page: '当前已在整页「编辑 Reels / 编辑帖子」（/post/edit/），直接在描述框执行 type 填入 [[TARGET_TEXT]]，再点击底部「保存 / 更改 / Save」按钮',
    reel_view: '当前在 Reels 播放页，先点击「查看成效分析 / See insights」按钮（或右上角「…」寻找编辑帖子）',
    reel_insights: '当前在「帖子成效分析页」，请点击左侧帖文预览卡片右上角的「…」菜单，再点击「编辑帖子」',
    mbs_composer: '当前在 Meta Business Suite 编辑页，直接在正文框执行 type 填入 [[TARGET_TEXT]]，再点「发布 / 保存」',
    post_detail: '当前在普通帖文详情页，先点主帖右上角「…」菜单，再点「编辑帖子」',
  };

  // V8.1.88: 若当前已打开小组帖文详情弹窗且内容被向下滚动，先自动滚回顶部，让右上角「…」按钮第 1 步直接露出来，省掉额外一步滚动！
  try {
    await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 260 && r.height >= 180;
      });
      const topDlg = dialogs.length ? dialogs[dialogs.length - 1] : null;
      if (!topDlg) return;
      for (const el of [topDlg, ...topDlg.querySelectorAll('div')]) {
        if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 20) {
          const st = getComputedStyle(el);
          if (st && (st.overflowY === 'auto' || st.overflowY === 'scroll')) el.scrollTop = 0;
        }
      }
    }).catch(() => {});
  } catch {}

  // V8.1.87 / V8.1.88: 闭环 MCP 自主接管模式 —— 复用热对话、14 秒无工具秒切兜底、每步实时刷新页面浮层提示！
  const mcpServer = ai?.museMcp || null;
  const poolSnap = (() => { try { return store?.read?.()?.musePool || ai?.musePool?.getSnapshot?.() || {}; } catch { return {}; } })();
  const mcpStatus = mcpServer && typeof mcpServer.getStatus === 'function' ? mcpServer.getStatus() : null;
  const canUseAutoMcpMission = Boolean(
    mcpServer
    && typeof mcpServer.registerLivePageSession === 'function'
    && typeof ai?.musePool?.dispatchMission === 'function'
    && poolSnap?.enabled === true
    && poolSnap?.mcpEnabled === true
    && poolSnap?.mcpAutoMission === true
    && mcpStatus?.running === true
    && (mcpStatus?.tunnel?.status === 'connected' || Boolean(mcpStatus?.publicMcpUrl))
    && ai?.musePool?.hasAvailableAccount?.()
  );

  if (canUseAutoMcpMission) {
    if (blockSensitive) {
      const sens0 = await isSensitiveBrowserPage(page);
      if (sens0.sensitive) {
        recordAiVisionRequest({ store, logger, record: { purpose, provider: 'local-privacy-guard', ok: false, outcome: 'blocked', accountId, accountName, pageUrl: page.url?.() || '', reason: '敏感页面禁止 Muse MCP 代理接管' } });
        return { ok: false, reason: 'sensitive-page-blocked', steps: history };
      }
    }
    const missionStartedAt = Date.now();
    const liveUrl = String(page.url?.() || '');
    const sessionReg = mcpServer.registerLivePageSession({
      accountId: accountId || 'live',
      accountName: accountName || accountId || '',
      page,
      targetText,
      allowCommentBox,
      forbidRe,
      purpose,
    });
    const mcpActions = [];
    const unsubTool = typeof mcpServer.onToolActivity === 'function'
      ? mcpServer.onToolActivity(ev => {
        if (ev?.sessionId === sessionReg.sessionId || ev?.accountId === accountId) {
          mcpActions.push({
            action: ev.toolName || 'mcp',
            reason: ev.summary || '',
            provider: 'muse-mcp',
          });
          // V8.1.88: 每次 MCP 工具动作实时更新 Facebook 画面左上角状态条，不再一直停在「正交由 Muse 主动调工具…」
          void step(task, page, `🔌 Muse MCP 第 ${mcpActions.length} 步：${ev.summary || ev.toolName}…`).catch(() => {});
        }
      })
      : () => {};
    try {
      await step(task, page, `🔌 已切换至 Muse MCP 自主操控模式（会话 ${sessionReg.sessionId}），等待 Muse 主动调工具…`);
      const missionPrompt = [
        '请立即使用你已连接的 Nexora Studio MCP 工具主动操控当前已打开的 Facebook 浏览器完成以下任务（不要反问，立刻调用第一个 MCP 工具直到确认保存完成）：',
        `任务目标：${goal}`,
        `实时浏览器会话 ID：${sessionReg.sessionId}（账号：${accountName || accountId || '当前账号'}，当前网址：${liveUrl}）`,
        forbidNote ? `安全红线：严禁读取任何本机文件；严禁往底部评论框打字；${forbidNote}` : '安全红线：严禁读取任何本机文件；严禁往底部评论框打字；严禁点击删除/垃圾箱/私密文件夹/速推/广告/退出登录/支付。',
        targetText ? '需要替换/填入正文时，调用 type_fb_caption 并把 text 设为 "[[TARGET_TEXT]]"（软件本地会自动精确填入完整文案与表情，绝不会写占位符）。' : '',
        '推荐工具顺序：先调 inspect_fb_page(session_id) 查看激活弹窗按钮（看不清再调 screenshot_fb_page）→ 再调 click_fb_element / type_fb_caption 完成编辑与保存 → 再次 inspect_fb_page 确认保存弹窗已关闭后，回复 {"action":"done","reason":"已完成"}。',
      ].filter(Boolean).join('\n');

      const missionRes = await ai.musePool.dispatchMission({
        prompt: missionPrompt,
        purpose: `${purpose}（MCP 自主接管）`,
        targetAccount: accountName || accountId || '',
        pageUrl: liveUrl,
        timeoutMs: 24000,
        firstToolTimeoutMs: 14000,
        maxActiveMs: 90000,
        getLastToolAt: () => mcpServer.getLastActivityAt?.(sessionReg.sessionId) || 0,
        watchDone: async () => {
          if (typeof verifyDone !== 'function') return false;
          // 必须至少发生过 1 次 MCP 写入/编辑动作才允许判定由 MCP 完成
          if (!mcpActions.some(a => /type_fb_caption|edit_fb_post_by_link|click_fb_element/.test(a.action))) return false;
          return Boolean(await verifyDone(page, mcpActions.map(a => ({
            action: a.action === 'type_fb_caption' ? 'type' : (a.action === 'click_fb_element' ? 'click' : a.action),
            reason: a.reason,
          }))).catch(() => false));
        },
      });

      if (missionRes?.ok) {
        recordAiVisionRequest({ store, logger, record: { purpose, provider: 'muse-mcp', model: missionRes.accountName || 'Muse MCP', durationMs: Date.now() - missionStartedAt, ok: true, outcome: 'agent-done', accountId, accountName, pageUrl: page.url?.() || liveUrl, reason: `MCP 自主调用 ${mcpActions.length} 次工具完成` } });
        return { ok: true, viaMcp: true, steps: mcpActions, reason: missionRes.reason || 'mcp-mission-done', provider: 'muse-mcp', model: missionRes.accountName || 'Muse MCP' };
      }
      logger?.info?.('Muse MCP 自动派单未直接闭环，平滑降级至内置极速引擎', JSON.stringify({ sessionId: sessionReg.sessionId, reason: missionRes?.reason || '', diagnostic: missionRes?.diagnostic || '', toolCalls: mcpActions.length }));
    } catch (mcpErr) {
      logger?.warn?.('Muse MCP 自动派单异常，自动回退内置引擎', JSON.stringify({ error: String(mcpErr?.message || mcpErr).slice(0, 180) }));
    } finally {
      try { unsubTool(); } catch {}
      try { mcpServer.unregisterLivePageSession(sessionReg.sessionId); } catch {}
    }
  }

  for (let i = 0; i < limit; i++) {
    // 1. 隐私硬护栏：任何一步进入敏感页面立刻停止
    if (blockSensitive) {
      const sens = await isSensitiveBrowserPage(page);
      if (sens.sensitive) {
        recordAiVisionRequest({ store, logger, record: { purpose, provider: 'local-privacy-guard', ok: false, outcome: 'blocked', accountId, accountName, pageUrl: page.url?.() || '', reason: '敏感页面禁止 Muse 代理接管' } });
        return { ok: false, reason: 'sensitive-page-blocked', steps: history };
      }
    }

    // 2. 本地独立验收（若目标已经达成，直接收工不浪费额度）
    if (typeof verifyDone === 'function') {
      try {
        const doneNow = await verifyDone(page, history);
        if (doneNow) return { ok: true, steps: history, reason: 'verified-done' };
      } catch {}
    }

    // 3. 观测当前页面全部可见交互控件（有弹窗时只扫激活弹窗与菜单，彻底屏蔽背后广告/侧栏与评论框）
    const obs = await scanAgentObservation(page, { allowCommentBox });
    if (!obs.candidates.length) {
      await sleep(1000);
      continue;
    }

    // V8.1.85/86/87: 极速文字优先 + 遇阻自动看图兜底 —— 有 >= 4 个清晰标签控件时免传图秒级决策；
    // 若上一步未命中/或文字模式受阻，自动补发标框截图让 Muse 像真人一样“看图找按钮”！
    const labeledCount = obs.candidates.filter(c => (c.text && c.text.length >= 2) || (c.aria && c.aria.length >= 2)).length;
    const prevWasRejected = history.length > 0 && ['rejected', 'blocked'].includes(history[history.length - 1]?.action);
    const needScreenshot = allowScreenshot && (forceScreenshotNext || labeledCount < 4 || prevWasRejected);
    forceScreenshotNext = false;

    let imageBase64 = '';
    if (needScreenshot && typeof page.screenshot === 'function') {
      try {
        await paintSetOfMarks(page, obs.candidates);
        const buf = await page.screenshot({ type: 'jpeg', quality: 72, timeout: 10000 });
        if (buf && buf.length) imageBase64 = buf.toString('base64');
      } catch {} finally {
        await clearSetOfMarks(page).catch(() => {});
      }
    }

    const compact = obs.candidates.slice(0, 22).map(c => ({
      id: c.id,
      r: c.role,
      ...(c.inMenu ? { menu: 1 } : {}),
      ...(c.inDialog ? { dlg: 1 } : {}),
      ...(c.isEditor ? { ed: 1 } : {}),
      ...(c.enabled === false ? { dis: 1 } : {}),
      ...(c.text ? { t: c.text.slice(0, 32) } : {}),
      ...(c.aria && c.aria !== c.text ? { a: c.aria.slice(0, 32) } : {}),
    }));

    const uiState = obs.uiState || {};
    const pageHint = PAGE_TYPE_HINTS[uiState.pageType] || '';
    const stateDesc = [
      pageHint,
      uiState.menuOpen ? '当前有展开菜单(menu:1)' : '',
      uiState.dialogCount ? `当前弹窗(dlg:1${uiState.dialogTitle ? ` 标题:${uiState.dialogTitle}` : ''})` : '',
      uiState.hasEditor ? `已见正文框(ed:1${uiState.editorPreview ? ` 前段:${uiState.editorPreview.slice(0, 20)}` : ' 空白'})` : '',
      uiState.saveBtnStatus && uiState.saveBtnStatus !== 'none' ? `保存按钮:${uiState.saveBtnStatus}` : '',
    ].filter(Boolean).join('；');

    // V8.1.87 / V8.1.88: 极简高信噪比提示词（使用 Markdown 免疫占位符 [[TARGET_TEXT]]，绝不用会被渲染成粗体的 __TARGET_TEXT__！）
    const prompt = [
      '决定 Facebook 页面【下一步唯一动作】，只返回一个合法 JSON 对象（键值双引号，不要输出解释，不要打开云端浏览器）。',
      '红线：严禁向评论框打字；严禁点删除/垃圾箱/私密/速推/广告/退出/支付/放弃。',
      `目标：${goal}`,
      forbidNote ? `禁止：${forbidNote}` : '',
      targetText ? '填正文请用 action="type", markId=<正文框编号>, text="[[TARGET_TEXT]]", replace=true。' : '',
      `网址：${obs.url}`,
      stateDesc ? `画面：${stateDesc}` : '',
      obs.headings.length ? `标题：${obs.headings.slice(0, 4).join(' | ')}` : '',
      history.length ? `已执行：${history.map((h, idx) => `${idx + 1}.${h.action}(${h.reason || h.label || ''})`).join(' -> ')}` : '已执行：无（第1步）',
      `控件(${compact.length})：${JSON.stringify(compact)}`,
      'JSON字段规范：click(markId,reason) | type(markId,text="[[TARGET_TEXT]]",replace=true,reason) | key(key="Escape"|"Enter",reason) | scroll(direction="down"|"up",reason) | wait(ms=1200,reason) | done(reason) | stuck(reason=实际障碍)',
    ].filter(Boolean).join('\n');

    await step(task, page, `🤖 Muse AI 第 ${i + 1} 步思考界面布局（${needScreenshot ? '含画面截图 · ' : ''}已识别 ${compact.length} 个有效控件）…`);
    const startedAt = Date.now();
    let aiResp;
    try {
      aiResp = await ai.locateUIElement({
        prompt,
        imageBase64,
        mimeType: 'image/jpeg',
        purpose: `${purpose}（第 ${i + 1} 步）`,
        timeoutMs: 18000,
        targetAccount: accountName || accountId || '',
        pageUrl: obs.url,
        freshChat: false,
      });
    } catch (e) {
      const errMsg = String(e?.message || e || '').slice(0, 180);
      recordAiVisionRequest({ store, logger, record: { purpose, provider: 'error', durationMs: Date.now() - startedAt, ok: false, outcome: 'error', accountId, accountName, pageUrl: obs.url, error: errMsg } });
      return { ok: false, reason: 'ai-error:' + errMsg, steps: history };
    }

    const logMuseStep = (action, summary, ok = true, code = 'ok', diagnostic = '') => {
      try {
        ai?.musePool?.recordCallLog?.({
          accountId: aiResp?.accountId || '',
          accountName: aiResp?.model || 'Muse',
          provider: aiResp?.provider || 'muse-pool',
          purpose: `${purpose}（第 ${i + 1} 步执行）`,
          action,
          summary,
          targetAccount: accountName || accountId || '',
          pageUrl: obs.url,
          ok,
          code,
          latencyMs: Date.now() - startedAt,
          diagnostic,
        });
      } catch {}
    };

    const parsed = parseAgentAction(aiResp?.text || '', obs.candidates, { vw: obs.vw, vh: obs.vh, forbidRe, allowCommentBox });
    if (!parsed.ok) {
      const reasonMap = {
        'blocked-comment-box': '拦截了向底部评论框打字（防止把改帖文案发到评论区）',
        'prompt-echo-placeholder': '拦截了提示词模板回显，自动重新等待 Muse 真实回答',
        'invalid-json': 'Muse 返回的不是标准操作指令格式，自动附截图重试',
        'candidate-disabled': '目标按钮当前为灰色不可点状态，自动重新识别',
        'missing-valid-mark': 'Muse 给出的按钮编号不在当前页面列表中，自动附截图重试',
      };
      const friendly = reasonMap[parsed.reason] || `安全/坐标校验未通过（${parsed.reason}）`;
      logger?.info?.('Muse 代理动作未通过校验', JSON.stringify({ step: i + 1, provider: aiResp?.provider || '', reason: parsed.reason }));
      logMuseStep('blocked', friendly, false, parsed.reason === 'blocked-comment-box' ? 'blocked' : 'rejected', parsed.reason);
      history.push({ action: 'rejected', reason: parsed.reason, provider: aiResp?.provider || '' });
      if (allowScreenshot && !imageBase64) forceScreenshotNext = true;
      continue;
    }

    if (parsed.action === 'done') {
      if (typeof verifyDone === 'function') {
        const verified = await verifyDone(page, history).catch(() => false);
        if (!verified) {
          history.push({ action: 'verify-pending', reason: parsed.reason });
          await sleep(1000);
          continue;
        }
      }
      recordAiVisionRequest({ store, logger, record: { purpose, provider: aiResp?.provider || '', model: aiResp?.model || '', durationMs: Date.now() - startedAt, ok: true, outcome: 'agent-done', accountId, accountName, pageUrl: obs.url, reason: parsed.reason } });
      logMuseStep('done', `已确认完成整个浏览器操作并保存成功${parsed.reason ? `（${parsed.reason}）` : ''}`, true, 'ok');
      return { ok: true, steps: history, reason: parsed.reason || 'done', provider: aiResp?.provider || '', model: aiResp?.model || '' };
    }

    if (parsed.action === 'stuck') {
      // V8.1.85: 若纯文字模式首次判定受阻，自动补拍一次真实截图让 Muse 亲眼看图再决定，避免纯文字误判
      if (allowScreenshot && !imageBase64 && !triedScreenshotOnStuck && i < limit - 1) {
        triedScreenshotOnStuck = true;
        forceScreenshotNext = true;
        logMuseStep('wait', `纯文字模式暂未看清按钮位置（${parsed.reason}），已自动补拍实时画面截图让 Muse 看图决策`, true, 'retry-vision');
        history.push({ action: 'retry-vision', reason: parsed.reason, provider: aiResp?.provider || '' });
        continue;
      }
      logMuseStep('stuck', `Muse 查看页面后判定当前无法继续：${parsed.reason}`, false, 'stuck', `pageType=${uiState.pageType || 'unknown'}`);
      return { ok: false, stuck: true, reason: parsed.reason, steps: history, provider: aiResp?.provider || '' };
    }

    if (parsed.action === 'key') {
      await step(task, page, `🤖 Muse 按键「${parsed.key}」：${parsed.reason || ''}`);
      if (page.keyboard?.press) await page.keyboard.press(parsed.key).catch(() => {});
      await sleep(550);
      logMuseStep('key', `按下了键盘「${parsed.key}」键${parsed.reason ? `（${parsed.reason}）` : ''}`, true, 'ok');
      history.push({ action: 'key', key: parsed.key, reason: parsed.reason, provider: aiResp?.provider || '' });
      continue;
    }

    if (parsed.action === 'wait') {
      await step(task, page, `🤖 Muse 智能等待：${parsed.reason || '等待页面加载…'}`);
      await sleep(parsed.ms);
      logMuseStep('wait', `主动等待 ${(parsed.ms / 1000).toFixed(1)} 秒让 Facebook 页面加载完成（${parsed.reason || '页面加载中'}）`, true, 'ok');
      history.push({ action: 'wait', reason: parsed.reason, provider: aiResp?.provider || '' });
      continue;
    }

    if (parsed.action === 'scroll') {
      await step(task, page, `🤖 Muse 智能滚动页面：${parsed.reason || parsed.direction}`);
      await page.evaluate(dir => {
        const delta = dir === 'up' ? -420 : 420;
        window.scrollBy(0, delta);
        const scrollables = [...document.querySelectorAll('[role="dialog"] div, div')].filter(el => {
          const st = getComputedStyle(el);
          return (st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 40;
        });
        for (const el of scrollables.slice(0, 4)) el.scrollTop += delta;
      }, parsed.direction).catch(() => {});
      await sleep(450);
      logMuseStep('scroll', `向${parsed.direction === 'up' ? '上' : '下'}滚动页面 420px 寻找目标控件${parsed.reason ? `（${parsed.reason}）` : ''}`, true, 'ok');
      history.push({ action: 'scroll', reason: parsed.reason, provider: aiResp?.provider || '' });
      continue;
    }

    if (parsed.action === 'click') {
      const ptCheck = await inspectPointSafety(page, parsed.cx, parsed.cy, forbidRe);
      if (!ptCheck.safe || EXTRA_AGENT_DANGER_RE.test(`${ptCheck.text || ''} ${ptCheck.aria || ''}`)) {
        logger?.warn?.('Muse 代理点击被红线拦截', JSON.stringify({ cx: parsed.cx, cy: parsed.cy, reason: ptCheck.reason || 'trash-archive' }));
        logMuseStep('blocked', `安全红线已自动拦截危险点击 @ (${parsed.cx}, ${parsed.cy})（防止误点删除/速推/退出等按钮）`, false, 'blocked', ptCheck.reason || 'trash-archive');
        history.push({ action: 'blocked', reason: ptCheck.reason || 'dangerous' });
        continue;
      }
      const label = parsed.candidate?.text || parsed.candidate?.aria || parsed.reason || '目标控件';
      const isSaveLike = /保存|儲存|更改|更新|发布|發佈|save|update|publish/i.test(label);
      // V8.1.88: 保存前二次核验，严禁把未替换的占位符 "TARGET_TEXT" 保存到 Facebook！
      if (isSaveLike && targetText && isPlaceholderCaptionText(obs.uiState?.editorPreview || '') && !isPlaceholderCaptionText(targetText)) {
        logger?.warn?.('Muse 代理保存前检测到占位符文案，已阻止保存并重新填入真实文案', JSON.stringify({ editorPreview: obs.uiState?.editorPreview || '' }));
        logMuseStep('blocked', '检测到正文框里仍是占位符文本 TARGET_TEXT，已阻止保存并自动重新写入真实文案', false, 'blocked', 'placeholder-caption-guard');
        history.push({ action: 'blocked', reason: 'placeholder-caption-guard' });
        continue;
      }
      await step(task, page, `🤖 Muse 智能点击：${parsed.reason || `点击「${label.slice(0, 24)}」`}`);
      // 借鉴 Muse多容器浏览器：同时触发真实坐标点击 + DOM mousedown/mouseup/click 双重保底
      await clickCoordinatesVisibly(page, parsed.cx, parsed.cy, { settings: effectiveSettings, label: `Muse 点击：${label.slice(0, 24)}`, sleep });
      await sleep(isSaveLike ? 1450 : 750);
      recordAiVisionRequest({ store, logger, record: { purpose, provider: aiResp?.provider || '', model: aiResp?.model || '', durationMs: Date.now() - startedAt, ok: true, outcome: 'agent-click', cx: parsed.cx, cy: parsed.cy, markId: parsed.markId, accountId, accountName, pageUrl: obs.url, reason: parsed.reason || label } });
      const markTag = parsed.markId ? `#${parsed.markId} ` : '';
      logMuseStep('click', `已在浏览器中点击按钮 ${markTag}「${label.slice(0, 36)}」@ (${parsed.cx}, ${parsed.cy})${parsed.reason ? ` · ${parsed.reason}` : ''}`, true, 'ok');
      history.push({ action: 'click', label, cx: parsed.cx, cy: parsed.cy, reason: parsed.reason, provider: aiResp?.provider || '' });
      continue;
    }

    if (parsed.action === 'type') {
      const resolvedCap = resolveSafeTargetCaption(parsed.text, targetText);
      if (!resolvedCap.ok) {
        logMuseStep('blocked', resolvedCap.reason || '已拦截无效/占位符文案输入', false, 'blocked', 'placeholder-caption-guard');
        history.push({ action: 'blocked', reason: 'placeholder-caption-guard' });
        continue;
      }
      const finalInput = resolvedCap.text;
      await step(task, page, `🤖 Muse 智能输入：写入正文（共 ${finalInput.length} 字）…`);
      await clickCoordinatesVisibly(page, parsed.cx, parsed.cy, { settings: effectiveSettings, label: 'Muse 聚焦输入框', sleep });
      await sleep(160);
      if (parsed.replace && page.keyboard?.press) {
        for (let clr = 0; clr < 2; clr++) {
          await page.keyboard.press('Control+a').catch(() => {});
          await sleep(60);
          await page.keyboard.press('Backspace').catch(() => {});
          await sleep(90);
        }
      }
      const lines = finalInput.replace(/\r\n/g, '\n').split('\n');
      for (let li = 0; li < lines.length; li++) {
        if (lines[li] && page.keyboard?.insertText) await page.keyboard.insertText(lines[li]).catch(() => {});
        if (li < lines.length - 1 && page.keyboard?.press) {
          await page.keyboard.press('Shift+Enter').catch(() => {});
          await sleep(50);
        }
      }
      // 补发 Space + Backspace 真实硬件键击，确保改短或纯表情时 Facebook Lexical 立刻激活「保存」按钮
      if (typeof page.keyboard?.type === 'function' && typeof page.keyboard?.press === 'function') {
        await page.keyboard.type(' ').catch(() => {});
        await sleep(100);
        await page.keyboard.press('Backspace').catch(() => {});
      }
      await sleep(420);
      const preview = finalInput.replace(/\s+/g, ' ').slice(0, 28);
      recordAiVisionRequest({ store, logger, record: { purpose, provider: aiResp?.provider || '', model: aiResp?.model || '', durationMs: Date.now() - startedAt, ok: true, outcome: 'agent-type', cx: parsed.cx, cy: parsed.cy, markId: parsed.markId, accountId, accountName, pageUrl: obs.url, reason: `写入 ${finalInput.length} 字：${preview}` } });
      logMuseStep('type', `向正文框 #${parsed.markId || '?'} @ (${parsed.cx}, ${parsed.cy}) 写入新文案（共 ${finalInput.length} 字：「${preview}${finalInput.length > 28 ? '…' : ''}」）并激活保存按钮`, true, 'ok');
      history.push({ action: 'type', cx: parsed.cx, cy: parsed.cy, reason: parsed.reason, typedLen: finalInput.length, provider: aiResp?.provider || '' });
    }
  }

  if (typeof verifyDone === 'function') {
    try {
      if (await verifyDone(page, history)) return { ok: true, steps: history, reason: 'verified-after-steps' };
    } catch {}
  }
  return { ok: false, reason: 'max-steps-reached', steps: history };
}

module.exports = {
  EXTRA_AGENT_DANGER_RE,
  COMMENT_INPUT_GUARD_RE,
  AGENT_NOISE_CONTROL_RE,
  AGENT_NOISE_ARIA_RE,
  PLACEHOLDER_CAPTION_RE,
  isPlaceholderCaptionText,
  resolveSafeTargetCaption,
  parseAgentAction,
  scanAgentObservation,
  runMuseAgentLoop,
};
