'use strict';

// V8.1.73: 帖文浏览器后续操作模块（独立于 browser.cjs，便于测试和维护）：
//   1. commentAndPinOnPostInBrowser：发帖成功后自动发表置顶留言并点击「置顶评论」。
//   2. editFacebookPostInBrowser：打开已发布帖文链接 -> 读取改前互动 -> 打开编辑弹窗 -> 替换文案并保存。

const { pageKnownIds } = require('./browser-identity.cjs');
const { runMuseAgentLoop } = require('./browser-muse-agent.cjs');

const EDITOR_PLACEHOLDER_RE = /^(?:描述一下你的\s*reels?\.{0,3}|描述你的\s*reels?\.{0,3}|分享新鲜事\.{0,3}|你在想什么\.{0,3}|describe your reels?\.{0,3}|what'?s on your mind\.{0,3}|write something\.{0,3})$/i;

const COMMENT_BOX_RE = /写评论|发表评论|评论|留言|撰寫留言|留個言|以.*身份.*(?:评论|留言)|write a comment|comment as|write a public comment|public comment|write an answer/i;
const COMMENT_TOGGLE_RE = /^(?:评论|留言|发表评论|撰写评论|comment|comments|leave a comment)$/i;
const COMMENT_SUBMIT_RE = /^(?:评论|留言|发送|提交|回复|comment|send|submit)$/i;
const COMMENT_MENU_RE = /编辑或删除|編輯或刪除|edit or delete|评论操作|留言操作|comment actions|更多|more|操作/i;
const PIN_MENU_RE = /置顶评论|置顶留言|置顶这条评论|置顶该评论|置頂留言|釘選留言|固定评论|pin comment|pin this comment|^置顶$|^置頂$|^釘選$|^pin$/i;
const UNPIN_RE = /取消置顶|取消置頂|取消釘選|unpin/i;
const PIN_CONFIRM_RE = /^(?:置顶|置頂|釘選|确认|確認|确定|確定|pin|confirm)$/i;
const PINNED_BADGE_RE = /已置顶|已置頂|已釘選|置顶评论|置頂留言|釘選留言|pinned comment|pinned/i;

const POST_MENU_RE = /此帖子的操作|此貼文的操作|此贴文的操作|可对.*(?:帖子|貼文|贴文).*操作|可對.*(?:帖子|貼文|贴文).*操作|这篇帖子执行的操作|這篇貼文執行的操作|此\s*reels?\s*的操作|此视频的(?:操作|更多选项)|此影片的(?:操作|更多選項)|更多选项|更多選項|actions for this (?:post|reel|video)|more options|reel options|video options|действия для этой публикации|дополнительные параметры|radnje za ovu objavu|više opcija|acciones para esta publicación|más opciones|actions pour cette publication|aktionen für diesen beitrag|この投稿のアクション|이 게시물에 대한 작업|^更多$|^more$|^options$|^操作$|^ещё$|^još$/i;
const COMMENT_ONLY_MENU_RE = /编辑或删除|編輯或刪除|edit or delete|评论操作|留言操作|評論操作|comment actions|此评论|此留言|此評論|this comment/i;
const NAV_MENU_EXCLUDE_RE = /你的个人主页|你的帳號|your profile|account|菜单|選單|menu|messenger|通知|notifications|搜索|搜尋|search|快捷方式|shortcuts|切换|切換|switch|关闭|關閉|close|静音|靜音|mute|音量|volume|全屏|全螢幕|full ?screen|播放|play|暂停|暫停|pause|字幕|caption|点赞|讚|赞|like|评论|留言|評論|comment|分享|share|转发|轉發|send|收藏|save/i;
const INSIGHTS_BTN_RE = /查看成效分析|成效分析|查看洞察報告|檢視洞察報告|洞察報告|查看数据|查看數據|see insights|view insights|post insights|reel insights|insights and ads|посмотреть статистику|статистика|prikaži uvide|vidi uvide|statistika|ver estadísticas|ver insights|voir les statistiques|insights ansehen|インサイトを見る|인사이트 보기|ดูข้อมูลเชิงลึก|xem thông tin chi tiết/i;
const EDIT_POST_MENU_RE = /^(?:编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑视频|編輯影片|编辑\s*reels?|編輯\s*reels?|编辑连续短片|編輯連續短片|编辑短视频|編輯短影片|编辑说明|編輯說明|编辑描述|編輯描述|编辑内容|編輯內容|编辑标题|編輯標題|edit post|edit video|edit reels?|edit description|edit caption|редактировать публикацию|редактировать видео|редактировать ролик|izmeni objavu|uredi objavu|измени објаву|editar publicación|editar reel|editar video|modifier la publication|modifier le reel|beitrag bearbeiten|reel bearbeiten|editar publicação|投稿を編集|リールを編集|게시물 수정|릴스 수정|แก้ไขโพสต์|chỉnh sửa bài viết)$/i;
const EDIT_POST_LOOSE_RE = /编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑\s*reels?|編輯\s*reels?|编辑连续短片|編輯連續短片|编辑短视频|編輯短影片|编辑视频|編輯影片|编辑说明|編輯說明|编辑描述|編輯描述|edit post|edit reels?|edit video|edit description|edit caption|редактировать публикацию|izmeni objavu|uredi objavu|editar publicación|modifier la publication|beitrag bearbeiten|editar publicação|投稿を編集|게시물 수정|แก้ไขโพสต์|chỉnh sửa bài viết/i;
const SAVE_EDIT_RE = /^(?:保存|儲存|保存更改|儲存變更|更改|變更|更新|完成|save|save changes|update|done|сохранить|обновить|sačuvaj|spremi|сачувај|guardar|enregistrer|speichern|salvar|保存する|저장|บันทึก|lưu)$/i;
const MBS_SAVE_EDIT_RE = /^(?:发布|發佈|保存|儲存|保存更改|儲存變更|更改|變更|更新|完成|publish|save|save changes|update|done|опубликовать|сохранить|sačuvaj|spremi|publicar|guardar|publier|enregistrer|veröffentlichen|speichern|公開|保存|게시|저장|เผยแพร่|บันทึก|đăng|lưu)$/i;
const MBS_MANAGE_MENU_RE = /^(?:管理帖子|管理貼文|manage post|управление публикацией|upravljaj objavom|administrar publicación|gérer la publication|beitrag verwalten)$/i;

function actionError(message) {
  const err = new Error(message);
  err.userMessage = message;
  err.code = 'POST_EDIT_ACTION';
  return err;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

function normSnippet(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 48);
}

function sameFacebookPostUrl(a, b) {
  try {
    const ua = new URL(String(a || ''));
    const ub = new URL(String(b || ''));
    const pa = ua.pathname.replace(/\/+$/, '');
    const pb = ub.pathname.replace(/\/+$/, '');
    if (pa && pb && pa === pb) return true;
    const idA = (pa.match(/\/(?:posts|videos|reel|permalink)\/(\d+)/) || [])[1] || ua.searchParams.get('story_fbid') || '';
    const idB = (pb.match(/\/(?:posts|videos|reel|permalink)\/(\d+)/) || [])[1] || ub.searchParams.get('story_fbid') || '';
    return Boolean(idA && idB && idA === idB);
  } catch {
    return false;
  }
}

async function typeMultilineText(page, text, fallbackLocator) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (page.keyboard && typeof page.keyboard.insertText === 'function') {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await page.keyboard.insertText(lines[i]);
      if (i < lines.length - 1) await page.keyboard.press('Shift+Enter');
    }
    return true;
  }
  if (fallbackLocator && typeof fallbackLocator.fill === 'function') {
    await fallbackLocator.fill(normalized);
    return true;
  }
  return false;
}

async function findVisibleCommentBox(page) {
  return page.evaluate(({ boxReSrc }) => {
    /*FIND_COMMENT_BOX*/
    const boxRe = new RegExp(boxReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 14) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const boxes = [...document.querySelectorAll('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea')].filter(isVis);
    for (const el of boxes) {
      const label = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('aria-placeholder') || '',
        el.getAttribute('placeholder') || '',
        el.closest('form')?.getAttribute('aria-label') || '',
      ].join(' ');
      if (/创建帖子|建立貼文|create (?:a )?post|你在想什么|分享新鲜事|what's on your mind/i.test(label)) continue;
      if (boxRe.test(label)) {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return { found: true, label: label.trim().slice(0, 100), bx: Math.round(r.left + Math.min(r.width / 2, 120)), by: Math.round(r.top + r.height / 2) };
      }
    }
    return { found: false };
  }, { boxReSrc: COMMENT_BOX_RE.source }).catch(() => ({ found: false }));
}

const SAVE_EDIT_EXCLUDE_RE = /保存帖子|收藏帖子|保存视频|保存链接|保存草稿|儲存貼文|儲存影片|save\s+(?:post|video|reel|link|draft)|bookmark/i;

async function clickVisibleButtonMatching(page, patternSources, { scopeSelector = '', excludeSelector = '', minY = 0, excludeLabelReSrc = '' } = {}) {
  return page.evaluate(({ patternSources, scopeSelector, excludeSelector, minY, excludeLabelReSrc }) => {
    /*CLICK_MATCHING_BTN*/
    const regexes = patternSources.map(s => new RegExp(s, 'i'));
    const excludeLabelRe = excludeLabelReSrc ? new RegExp(excludeLabelReSrc, 'i') : null;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      if (minY && r.top < minY) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    let roots = [document];
    if (scopeSelector) {
      const matchedRoots = [...document.querySelectorAll(scopeSelector)].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width >= 30 && r.height >= 30;
      }).reverse();
      if (matchedRoots.length) roots = matchedRoots;
    }
    let disabledMatch = null;
    for (const root of roots) {
      const nodes = [...root.querySelectorAll('button, [role="button"], [role="menuitem"], input[type="submit"], a[href]')].filter(isVis);
      for (const re of regexes) {
        for (const el of nodes) {
          if (excludeSelector && el.closest(excludeSelector)) continue;
          const txt = String(el.innerText || '').replace(/\s+/g, ' ').trim();
          const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (excludeLabelRe && (excludeLabelRe.test(txt) || excludeLabelRe.test(aria))) continue;
          const label = (re.test(aria) ? aria : re.test(txt) ? txt : '');
          if (!label || label.length > 100) continue;
          const isDisabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true';
          if (isDisabled) {
            if (!disabledMatch) {
              const r = el.getBoundingClientRect();
              disabledMatch = { text: label, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
            }
            continue;
          }
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          try {
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
          } catch {}
          el.click();
          return { clicked: true, text: label, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }
      }
    }
    return disabledMatch ? { clicked: false, disabledMatch: true, text: disabledMatch.text, bx: disabledMatch.bx, by: disabledMatch.by } : { clicked: false };
  }, { patternSources, scopeSelector, excludeSelector, minY, excludeLabelReSrc }).catch(() => ({ clicked: false }));
}

async function findPostedCommentAndMenu(page, snippet) {
  return page.evaluate(({ snippet, menuReSrc }) => {
    /*FIND_POSTED_COMMENT*/
    const menuRe = new RegExp(menuReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const articles = [...document.querySelectorAll('[role="article"]')].filter(isVis);
    const matching = articles.filter(art => {
      const cloneText = norm(art.innerText || '');
      if (!cloneText.includes(snippet)) return false;
      // 排除嵌套在外层的帖子本体：若子节点中还有匹配该留言的 article，选最内层
      const innerMatch = [...art.querySelectorAll('[role="article"]')].some(c => isVis(c) && norm(c.innerText || '').includes(snippet));
      return !innerMatch;
    });
    const target = matching[matching.length - 1] || null;
    if (!target) return { found: false };
    target.scrollIntoView({ block: 'center', behavior: 'instant' });
    const tr = target.getBoundingClientRect();
    const searchScope = target.parentElement || target;
    const btns = [...searchScope.querySelectorAll('button, [role="button"]')].filter(isVis);
    let menuBtn = null;
    for (const b of btns) {
      const aria = String(b.getAttribute('aria-label') || '').trim();
      const txt = String(b.innerText || '').trim();
      const hasPopup = b.getAttribute('aria-haspopup') === 'menu';
      if (menuRe.test(aria) || menuRe.test(txt) || hasPopup) {
        const br = b.getBoundingClientRect();
        if (Math.abs(br.top - tr.top) < Math.max(tr.height + 60, 140)) {
          menuBtn = { bx: Math.round(br.left + br.width / 2), by: Math.round(br.top + br.height / 2), label: aria || txt || 'menu' };
          break;
        }
      }
    }
    return {
      found: true,
      hoverX: Math.round(tr.left + Math.min(tr.width / 2, 160)),
      hoverY: Math.round(tr.top + Math.min(tr.height / 2, 32)),
      menuBtn,
    };
  }, { snippet, menuReSrc: COMMENT_MENU_RE.source }).catch(() => ({ found: false }));
}

async function clickPinInOpenMenu(page) {
  return page.evaluate(({ pinReSrc, unpinReSrc }) => {
    /*CLICK_PIN_MENU_ITEM*/
    const pinRe = new RegExp(pinReSrc, 'i');
    const unpinRe = new RegExp(unpinReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(isVis);
    if (!menus.length) return { menuOpen: false, clicked: false, items: [] };
    const items = [];
    for (const menu of menus) {
      const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="button"], a[role="menuitem"]')].filter(isVis);
      for (const item of candidates) {
        const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        items.push(txt);
        if (unpinRe.test(txt)) continue;
        if (pinRe.test(txt)) {
          item.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = item.getBoundingClientRect();
          item.click();
          return { menuOpen: true, clicked: true, text: txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2), items };
        }
      }
    }
    return { menuOpen: true, clicked: false, items };
  }, { pinReSrc: PIN_MENU_RE.source, unpinReSrc: UNPIN_RE.source }).catch(() => ({ menuOpen: false, clicked: false, items: [] }));
}

async function commentAndPinOnPostInBrowser({
  page,
  link,
  commentText,
  isGroup = false,
  initialDelayMs = 4500,
  ai = null,
  store = null,
  settings = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const cleanComment = String(commentText || '').replace(/\r\n/g, '\n').trim();
  if (!cleanComment) return { ok: true, skipped: true, commented: false, pinned: false, message: '' };

  if (initialDelayMs > 0) {
    await step(task, page, `准备发表置顶留言（等待 ${Math.max(1, Math.round(initialDelayMs / 1000))} 秒）…`);
    await sleep(initialDelayMs);
  }

  if (!sameFacebookPostUrl(page.url?.(), link)) {
    await step(task, page, '正在打开刚发布的帖文准备置顶留言…');
    await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(2200);
  }

  // 1. 寻找评论输入框（Reels 等页面可能需要先点开“评论”图标）
  let box = await findVisibleCommentBox(page);
  if (!box.found) {
    await clickVisibleButtonMatching(page, [COMMENT_TOGGLE_RE.source]);
    await sleep(1500);
    box = await findVisibleCommentBox(page);
  }
  if (!box.found && page.mouse?.wheel) {
    await page.mouse.wheel(0, 380).catch(() => {});
    await sleep(900);
    box = await findVisibleCommentBox(page);
  }
  if (!box.found) {
    if (ai && typeof ai.hasAssistKey === 'function' && ai.hasAssistKey()) {
      await step(task, page, '🤖 常规路径未找到评论框，交由 Muse 智能自主发表并置顶留言…');
      const agentPin = await runMuseAgentLoop({
        page,
        ai,
        goal: '打开当前 Facebook 帖文或 Reels 的评论区，在评论输入框中填入 __TARGET_TEXT__ 并发送，然后找到刚发的这条评论，点击其「…」菜单并选择「置顶评论 / Pin comment」（如果菜单里有置顶选项）。',
        purpose: 'Muse 自主发表并置顶留言',
        targetText: cleanComment,
        maxSteps: 6,
        forbidNote: '严禁删除帖文或评论、速推帖子、举报或退出登录',
        forbidRe: /删除|delete|trash|速推|boost|举报|report|退出|log\s*out/i,
        store,
        settings,
        logger,
        step,
        task,
        sleep,
      });
      if (agentPin?.ok) {
        return { ok: true, commented: true, pinned: true, viaMuseAgent: true, message: 'Muse 智能自主发表并置顶留言完成' };
      }
    }
    return { ok: false, commented: false, pinned: false, error: '未在帖文页面找到评论输入框（可能该帖未开放评论或布局暂未加载）。' };
  }

  // 2. 聚焦输入框、逐字填入留言并提交
  await step(task, page, '正在自动发表留言…');
  if (page.mouse?.click && box.bx > 0 && box.by > 0) {
    await page.mouse.move?.(box.bx, box.by).catch(() => {});
    await sleep(100);
    await page.mouse.click(box.bx, box.by).catch(() => {});
  }
  await sleep(350);

  const fallbackLoc = typeof page.locator === 'function' ? page.locator('[role="textbox"][contenteditable="true"]').last() : null;
  await typeMultilineText(page, cleanComment, fallbackLoc);
  await sleep(500);

  const submitted = await clickVisibleButtonMatching(page, [COMMENT_SUBMIT_RE.source]);
  if (!submitted.clicked && page.keyboard?.press) {
    await page.keyboard.press('Enter').catch(() => {});
  }

  // 3. 等待新留言出现在评论区
  const snippet = normSnippet(cleanComment);
  let commentHit = { found: false };
  for (let i = 0; i < 10; i++) {
    await sleep(1200);
    commentHit = await findPostedCommentAndMenu(page, snippet);
    if (commentHit.found) break;
  }
  if (!commentHit.found) {
    return { ok: false, commented: false, pinned: false, error: '已提交留言，但 12 秒内未在评论区确认到该留言。' };
  }

  // 4. 悬停该留言并打开「…」菜单，点击「置顶评论 / Pin comment」
  await step(task, page, '留言已发出，正在置顶这条留言…');
  if (page.mouse?.move && commentHit.hoverX > 0) {
    await page.mouse.move(commentHit.hoverX, commentHit.hoverY).catch(() => {});
    await sleep(550);
    commentHit = await findPostedCommentAndMenu(page, snippet);
  }
  if (!commentHit.menuBtn) {
    return { ok: true, commented: true, pinned: false, message: '已自动发表留言，但未定位到该留言的菜单按钮，请人工置顶。' };
  }

  if (page.mouse?.click) {
    await page.mouse.move?.(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
    await sleep(120);
    await page.mouse.click(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
  }
  await sleep(900);

  let pinRes = await clickPinInOpenMenu(page);
  if (!pinRes.menuOpen) {
    // 重试一次菜单点击
    if (page.mouse?.click) await page.mouse.click(commentHit.menuBtn.bx, commentHit.menuBtn.by).catch(() => {});
    await sleep(900);
    pinRes = await clickPinInOpenMenu(page);
  }

  if (!pinRes.menuOpen) {
    return { ok: true, commented: true, pinned: false, message: '已自动发表留言，但留言菜单未能打开，请人工置顶。' };
  }
  if (!pinRes.clicked) {
    if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
    return {
      ok: true,
      commented: true,
      pinned: false,
      pinUnsupported: true,
      menuItems: pinRes.items,
      message: isGroup
        ? '已自动发表留言，但当前小组帖菜单中无「置顶评论」选项（小组通常仅管理员可置顶）。'
        : '已自动发表留言，但留言菜单中未看到「置顶评论」选项（请人工确认）。',
    };
  }

  // 如果弹出置顶确认框，自动点确认
  await sleep(1100);
  await clickVisibleButtonMatching(page, [PIN_CONFIRM_RE.source], { scopeSelector: '[role="dialog"]' });
  await sleep(900);

  const verifiedPinned = await page.evaluate(badgeReSrc => {
    /*VERIFY_PINNED_BADGE*/
    return new RegExp(badgeReSrc, 'i').test(String(document.body?.innerText || '').slice(0, 12000));
  }, PINNED_BADGE_RE.source).catch(() => false);

  logger?.info?.('自动置顶留言完成', JSON.stringify({ link, pinned: true, verifiedPinned, isGroup }));
  return {
    ok: true,
    commented: true,
    pinned: true,
    verifiedPinned: Boolean(verifiedPinned),
    message: '已自动发表留言并置顶',
  };
}

// ---------------------------------------------------------------------------
// 改帖：打开已发布帖文 -> 采集改前互动 -> 打开「编辑帖子」-> 替换文案并保存
// ---------------------------------------------------------------------------

async function openPostActionMenu(page, { isReel = false, skipIndex = 0 } = {}) {
  return page.evaluate(({ postMenuReSrc, commentOnlyReSrc, navExcludeReSrc, isReel, skipIndex }) => {
    /*OPEN_POST_MENU*/
    const postRe = new RegExp(postMenuReSrc, 'i');
    const commentOnlyRe = new RegExp(commentOnlyReSrc, 'i');
    const navExcludeRe = new RegExp(navExcludeReSrc, 'i');
    const exactPostRe = /此帖子|此貼文|此贴文|可对.*(?:帖子|貼文|贴文).*操作|这篇帖子执行的操作|這篇貼文執行的操作|此\s*reels?|此视频|此影片|actions for this (?:post|reel|video)|reel options|video options/i;
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.top < 56) return false;
      if (r.bottom < 0 || r.right < 0 || r.top > window.innerHeight + 120 || r.left > window.innerWidth + 120) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const allBtns = [...document.querySelectorAll('button, [role="button"]')].filter(isVis);
    const scored = [];
    const sampleButtons = [];
    for (const b of allBtns) {
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') continue;
      if (b.closest('[role="banner"], [role="navigation"]')) continue;
      if (b.closest('[role="article"] [role="article"]')) continue;
      const aria = String(b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      const txt = String(b.innerText || '').replace(/\s+/g, ' ').trim();
      const label = aria || txt;
      if (label && sampleButtons.length < 25 && !sampleButtons.includes(label)) sampleButtons.push(label.slice(0, 50));
      if (commentOnlyRe.test(aria) && !exactPostRe.test(aria)) continue;
      const hasMenuPopup = b.getAttribute('aria-haspopup') === 'menu';
      const r = b.getBoundingClientRect();
      const matchedPost = postRe.test(aria) || (txt.length <= 24 && postRe.test(txt));
      const compactMenuIcon = hasMenuPopup && r.width <= 68 && r.height <= 68 && !navExcludeRe.test(label);
      if (!matchedPost && !compactMenuIcon) continue;
      let score = 0;
      if (exactPostRe.test(aria)) score += 150;
      else if (matchedPost) score += 100;
      else score += 50;
      if (hasMenuPopup) score += 20;
      // V8.1.86: 小组帖详情弹窗（如「XXX 的帖子」）打开时，优先点弹窗内部的「…」菜单，绝不点到背景动态流里的其它帖文！
      const inPostDialog = Boolean(b.closest('[role="dialog"]'));
      if (inPostDialog) score += 90;
      if (isReel && r.left > window.innerWidth * 0.45 && r.width <= 72 && r.height <= 72) score += 25;
      if (!isReel) score -= Math.min(35, Math.round(r.top / 45));
      scored.push({ el: b, score, aria: label || 'menu-icon', bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) });
    }
    scored.sort((a, b) => b.score - a.score);
    const chosen = scored[skipIndex] || null;
    if (!chosen) {
      return {
        clicked: false,
        totalCandidates: scored.length,
        candidateLabels: scored.slice(0, 6).map(x => x.aria),
        sampleButtons,
      };
    }
    chosen.el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const rr = chosen.el.getBoundingClientRect();
    chosen.el.click();
    return {
      clicked: true,
      label: chosen.aria,
      bx: Math.round(rr.left + rr.width / 2) || chosen.bx,
      by: Math.round(rr.top + rr.height / 2) || chosen.by,
      totalCandidates: scored.length,
      candidateLabels: scored.slice(0, 6).map(x => x.aria),
    };
  }, {
    postMenuReSrc: POST_MENU_RE.source,
    commentOnlyReSrc: COMMENT_ONLY_MENU_RE.source,
    navExcludeReSrc: NAV_MENU_EXCLUDE_RE.source,
    isReel: Boolean(isReel),
    skipIndex: Math.max(0, Number(skipIndex) || 0),
  }).catch(() => ({ clicked: false, totalCandidates: 0, candidateLabels: [], sampleButtons: [] }));
}

async function clickEditInPostMenu(page) {
  return page.evaluate(({ exactSrc, looseSrc }) => {
    /*CLICK_EDIT_POST_MENU*/
    const exact = new RegExp(exactSrc, 'i');
    const loose = new RegExp(looseSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(isVis);
    if (!menus.length) return { menuOpen: false, clicked: false, items: [] };
    const items = [];
    for (const re of [exact, loose]) {
      for (const menu of menus) {
        const candidates = [...menu.querySelectorAll('[role="menuitem"], [role="button"], a[role="menuitem"]')].filter(isVis);
        for (const item of candidates) {
          const txt = String(item.innerText || item.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          if (txt && !items.includes(txt)) items.push(txt);
          if (txt && re.test(txt)) {
            item.scrollIntoView({ block: 'center', behavior: 'instant' });
            const r = item.getBoundingClientRect();
            item.click();
            return { menuOpen: true, clicked: true, text: txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2), items };
          }
        }
      }
    }
    return { menuOpen: true, clicked: false, items };
  }, { exactSrc: EDIT_POST_MENU_RE.source, looseSrc: EDIT_POST_LOOSE_RE.source }).catch(() => ({ menuOpen: false, clicked: false, items: [] }));
}

const NON_POST_EDITOR_RE = /搜索|搜尋|search|评论|評論|留言|回复|回覆|回应|回應|comment|reply|answer|komentar|комментар|respuesta|répondre|kommentieren|コメント|댓글|以.{1,48}的身份/i;
const EDIT_DIALOG_HEADING_RE = /编辑帖子|編輯貼文|编辑帖文|編輯帖子|编辑\s*reels?|編輯\s*reels?|编辑视频|編輯影片|编辑说明|编辑描述|edit post|edit reels?|edit video|редактировать|izmeni|uredi|editar|modifier|bearbeiten/i;
const POST_VIEW_DIALOG_HEADING_RE = /(?:的帖子|的貼文|的贴文|'s post|’s post|的动态|的動態)\s*$/i;

async function locateEditDialogEditor(page) {
  const curUrl = String(page.url?.() || '');
  const isPostEditPage = /\/post\/edit\b/i.test(curUrl);
  const isMbsComposerPage = /business\.facebook\.com\/latest\/composer\b/i.test(curUrl);
  const dialogs = page.locator('[role="dialog"]');
  const dCount = await dialogs.count().catch(() => 0);
  for (let i = dCount - 1; i >= 0; i--) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;

    // V8.1.86: 严防把小组帖详情弹窗（如「XXX 的帖子」）误当成「编辑帖子」弹窗！
    // 只有含「编辑帖子」标题或含「保存」提交按钮（且不是帖子详情+点赞评论栏弹窗）的对话框才允许进入编辑！
    const dlgCheck = await dialog.evaluate?.((el, cfg) => {
      if (!el || typeof el.querySelector !== 'function') return { allowed: true, tagged: false };
      const editHeadRe = new RegExp(cfg.editHeadSrc, 'i');
      const postViewRe = new RegExp(cfg.postViewSrc, 'i');
      const saveRe = new RegExp(cfg.saveSrc, 'i');
      const excludeSaveRe = new RegExp(cfg.excludeSaveSrc, 'i');
      const headings = [...el.querySelectorAll('h1, h2, h3, [role="heading"]')]
        .map(n => String(n.innerText || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      const ariaLabel = String(el.getAttribute?.('aria-label') || '').trim();
      const allTitles = [ariaLabel, ...headings].filter(Boolean);
      const hasEditHeading = allTitles.some(t => editHeadRe.test(t));
      const looksLikePostViewer = !hasEditHeading && allTitles.some(t => postViewRe.test(t));
      const visBtns = [...el.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(b => {
        const r = b.getBoundingClientRect?.();
        return r && r.width >= 14 && r.height >= 14;
      });
      const hasSaveBtn = visBtns.some(b => {
        const lbl = String(b.getAttribute?.('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim();
        return lbl && !excludeSaveRe.test(lbl) && saveRe.test(lbl);
      });
      const hasPostActionBar = visBtns.some(b => /^(?:赞|讚|like|分享|share|转发|轉發)$/i.test(String(b.innerText || b.getAttribute?.('aria-label') || '').trim()));
      if ((looksLikePostViewer || (hasPostActionBar && !hasEditHeading)) && !hasSaveBtn) {
        return { allowed: false, reason: 'post-detail-modal-not-edit', titles: allTitles.slice(0, 3) };
      }
      return { allowed: true, hasEditHeading, hasSaveBtn };
    }, {
      editHeadSrc: EDIT_DIALOG_HEADING_RE.source,
      postViewSrc: POST_VIEW_DIALOG_HEADING_RE.source,
      saveSrc: (isMbsComposerPage ? MBS_SAVE_EDIT_RE : SAVE_EDIT_RE).source,
      excludeSaveSrc: SAVE_EDIT_EXCLUDE_RE.source,
    }).catch(() => ({ allowed: true }));

    if (dlgCheck && dlgCheck.allowed === false) continue;

    const editors = dialog.locator('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea');
    const eCount = await editors.count().catch(() => 0);
    for (let j = 0; j < eCount; j++) {
      const ed = editors.nth(j);
      if (!(await ed.isVisible().catch(() => false))) continue;
      const aria = [
        await ed.getAttribute('aria-label').catch(() => ''),
        await ed.getAttribute('placeholder').catch(() => ''),
        await ed.getAttribute('aria-placeholder').catch(() => ''),
      ].filter(Boolean).join(' ');
      if (NON_POST_EDITOR_RE.test(aria)) continue;

      // 二次 DOM 结构校验：绝不允许命中底部评论框（如「以 XXX 的身份评论」或评论发送按钮旁的输入框）！
      const edCheck = await ed.evaluate?.((el, nonPostSrc) => {
        if (!el || typeof el.closest !== 'function') return { isComment: false };
        const nonPostRe = new RegExp(nonPostSrc, 'i');
        const attrs = [
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('placeholder') || '',
          el.getAttribute?.('aria-placeholder') || '',
          el.closest('form')?.getAttribute?.('aria-label') || '',
          el.closest('[role="presentation"]')?.getAttribute?.('aria-label') || '',
        ].join(' ');
        if (nonPostRe.test(attrs)) return { isComment: true, reason: 'attr-comment' };
        // 若同个 form 内部有“评论提交/发表评论/发送评论”按钮或贴图/GIF 评论工具条且没有保存按钮，则是评论框
        const form = el.closest('form');
        if (form) {
          const formBtns = [...form.querySelectorAll('button, [role="button"]')].map(b =>
            String(b.getAttribute?.('aria-label') || b.innerText || '').trim()
          );
          const hasCommentSubmit = formBtns.some(l => /^(?:评论|評論|留言|发送评论|发表评论|comment|reply)$/i.test(l));
          const hasSave = formBtns.some(l => /^(?:保存|儲存|更改|更新|发布|發佈|save|update|publish)$/i.test(l));
          if (hasCommentSubmit && !hasSave) return { isComment: true, reason: 'comment-form-submit' };
        }
        return { isComment: false };
      }, NON_POST_EDITOR_RE.source).catch(() => ({ isComment: false }));

      if (edCheck && edCheck.isComment === true) continue;

      const taggedDialog = await dialog.evaluate?.(el => {
        if (!el || typeof el.setAttribute !== 'function') return false;
        try {
          document.querySelectorAll('[data-nexora-edit-dialog="1"]').forEach(n => n.removeAttribute('data-nexora-edit-dialog'));
          el.setAttribute('data-nexora-edit-dialog', '1');
          return true;
        } catch {
          return false;
        }
      }).catch(() => false);
      return { dialog, editor: ed, inline: false, fullPageEdit: false, mbsEdit: isMbsComposerPage, taggedDialog: Boolean(taggedDialog) };
    }
  }
  // 兜底：Facebook 新版「编辑 Reels」（/post/edit/）与 Meta Business Suite「编辑已发布的帖子」（/latest/composer/）
  // 均为整页布局，正文框不在 [role="dialog"] 内。
  const selectors = (isPostEditPage || isMbsComposerPage)
    ? '[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea'
    : '[role="main"] [role="textbox"][contenteditable="true"], [role="main"] [data-lexical-editor="true"], [role="main"] textarea, form [role="textbox"][contenteditable="true"], form textarea, [role="textbox"][contenteditable="true"], [data-lexical-editor="true"]';
  const inlineEditors = page.locator(selectors);
  const iCount = await inlineEditors.count().catch(() => 0);
  for (let j = 0; j < iCount; j++) {
    const ed = inlineEditors.nth(j);
    if (!(await ed.isVisible().catch(() => false))) continue;
    const aria = String((await ed.getAttribute('aria-label').catch(() => '')) || '')
      + ' ' + String((await ed.getAttribute('placeholder').catch(() => '')) || '')
      + ' ' + String((await ed.getAttribute('aria-placeholder').catch(() => '')) || '');
    if (NON_POST_EDITOR_RE.test(aria)) continue;
    if (isPostEditPage || isMbsComposerPage || /描述|说明|正文|文字|编辑|新鲜事|describe|caption|reels?|post|mind|text/i.test(aria)) {
      return { dialog: null, editor: ed, inline: true, fullPageEdit: isPostEditPage || isMbsComposerPage, mbsEdit: isMbsComposerPage };
    }
  }
  return null;
}

function extractPostIdFromLink(link) {
  try {
    const u = new URL(String(link || ''));
    for (const k of ['story_fbid', 'fbid', 'v', 'business_content_id']) {
      const v = u.searchParams.get(k);
      if (v && /^\d{6,}$/.test(v)) return v;
    }
    const m = u.pathname.match(/\/(?:reels?|videos|posts|permalink)\/(?:[^/]+\/)?(\d{6,})/i);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

// V8.1.79: 支持在 Meta Business Suite（business.facebook.com/latest/posts/published_posts/?asset_id=...）
// 通过「按编号或配文搜索 -> ... -> 管理帖子 -> 编辑帖子 -> 编辑已发布的帖子 -> 发布」编辑专页帖文与 Reels。
async function editPostViaMetaBusinessSuite({
  page,
  pageEntity,
  link,
  targetCaption,
  resolveCaption = null,
  captionsMatch = defaultCaptionsMatch,
  liveMetrics = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const assetId = String(pageEntity?.id || '').trim();
  const postId = extractPostIdFromLink(link);
  if (!assetId && !/business\.facebook\.com\/latest\/composer/i.test(String(page.url?.() || ''))) {
    return null;
  }

  let currentCaptionTarget = String(targetCaption || '');
  let autoDecision = null;

  if (!/business\.facebook\.com\/latest\/composer/i.test(String(page.url?.() || ''))) {
    const mbsUrl = `https://business.facebook.com/latest/posts/published_posts/?asset_id=${encodeURIComponent(assetId)}`;
    await step(task, page, '正在打开 Meta Business Suite「已发布帖文」尝试编辑…');
    await page.goto(mbsUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(3200);

    // 若有帖文/Reels 编号，在「按编号或配文搜索」输入编号精准定位
    if (postId) {
      const searched = await page.evaluate(pid => {
        /*MBS_SEARCH_POST*/
        const inputs = [...document.querySelectorAll('input[type="search"], input[type="text"], input[placeholder*="编号"], input[placeholder*="搜索"], input[aria-label*="搜索"], input[placeholder*="Search"]')];
        const box = inputs.find(el => {
          const r = el.getBoundingClientRect();
          return r.width > 80 && r.height > 16;
        });
        if (!box) return { found: false };
        box.focus();
        const r = box.getBoundingClientRect();
        return { found: true, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
      }, postId).catch(() => ({ found: false }));
      if (searched.found) {
        if (page.mouse?.click) await page.mouse.click(searched.bx, searched.by).catch(() => {});
        await sleep(200);
        if (page.keyboard?.press) await page.keyboard.press('Control+a').catch(() => {});
        if (page.keyboard?.insertText) await page.keyboard.insertText(postId).catch(() => {});
        if (page.keyboard?.press) await page.keyboard.press('Enter').catch(() => {});
        await sleep(2800);
      }
    }

    // 在列表中找到目标行（或搜索后首行）的「…」按钮
    const dotBtn = await page.evaluate(pid => {
      /*MBS_OPEN_ROW_MENU*/
      const isVis = el => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 12 || r.top < 120) return false;
        const st = getComputedStyle(el);
        return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
      };
      const rows = [...document.querySelectorAll('[role="row"], tr')].filter(isVis);
      const findDotsInRow = row => {
        const btns = [...row.querySelectorAll('button, [role="button"]')].filter(isVis);
        return btns.find(b => {
          const txt = String(b.innerText || '').trim();
          const aria = String(b.getAttribute('aria-label') || '').trim();
          return /^(\.\.\.|…|更多|more|操作|actions)/i.test(aria || txt)
            || (b.getAttribute('aria-haspopup') === 'menu' && !/速推|boost|筛选|filter/i.test(aria + txt));
        }) || null;
      };
      const matchingRow = pid ? rows.find(r => (r.innerText || '').includes(pid) || (r.innerHTML || '').includes(pid)) : null;
      const ordered = matchingRow ? [matchingRow, ...rows.filter(r => r !== matchingRow)] : rows;
      for (const row of ordered) {
        if (/发布日期|标题|状态/.test(String(row.innerText || '').slice(0, 40))) continue;
        const btn = findDotsInRow(row);
        if (btn) {
          btn.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = btn.getBoundingClientRect();
          btn.click();
          return { clicked: true, matchedPid: row === matchingRow, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
        }
      }
      return { clicked: false };
    }, postId).catch(() => ({ clicked: false }));

    if (!dotBtn.clicked) return null;
    await sleep(900);

    // 悬停/点击「管理帖子」展开子菜单
    const manageHit = await clickVisibleButtonMatching(page, [MBS_MANAGE_MENU_RE.source]);
    if (manageHit.clicked && page.mouse?.move && manageHit.bx > 0) {
      await page.mouse.move(manageHit.bx, manageHit.by).catch(() => {});
      await sleep(750);
    }

    // 点击子菜单中的「编辑帖子」
    let editHit = await clickEditInPostMenu(page);
    if (!editHit.clicked) {
      const btnHit = await clickVisibleButtonMatching(page, [EDIT_POST_MENU_RE.source, EDIT_POST_LOOSE_RE.source]);
      if (btnHit.clicked) editHit = { menuOpen: true, clicked: true, text: btnHit.text };
    }
    if (!editHit.clicked) return null;
  }

  // 等待进入 Meta Business Suite「编辑已发布的帖子」（/latest/composer/）
  await step(task, page, '已进入 Meta Business Suite 编辑页，正在定位文字框…');
  let found = null;
  for (let i = 0; i < 20; i++) {
    await sleep(550);
    found = await locateEditDialogEditor(page);
    if (found) break;
  }
  if (!found) return null;

  const { editor } = found;
  const edPlaceholder = String((await editor.getAttribute?.('aria-placeholder').catch(() => '')) || (await editor.getAttribute?.('placeholder').catch(() => '')) || '');
  const beforeText = await readEditorText(editor, edPlaceholder);

  if (typeof resolveCaption === 'function') {
    const resolved = await resolveCaption({ liveMetrics, curUrl: page.url?.() || link, isReel: /\/reels?\//i.test(link), liveEditorText: beforeText });
    if (resolved && typeof resolved === 'object') {
      autoDecision = resolved.decision || resolved;
      if (autoDecision?.skipEdit) {
        return { ok: true, skipped: true, viaMbs: true, autoDecision, beforeMetrics: liveMetrics, executedAt: new Date().toISOString(), message: autoDecision.summary };
      }
      const nextText = String(resolved.nextCaption ?? resolved.caption ?? '').replace(/\r\n/g, '\n');
      if (nextText.trim()) currentCaptionTarget = nextText;
    }
  }

  await step(task, page, '正在 Meta Business Suite 中修改帖文文字…');
  const matched = await replaceEditorCaption(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep });
  if (!matched) return null;

  await step(task, page, '文案核对一致，正在点击 Meta Business Suite「发布 / 保存」…');
  let saveClick = { clicked: false };
  for (let w = 0; w < 6; w++) {
    saveClick = await clickVisibleButtonMatching(page, [MBS_SAVE_EDIT_RE.source]);
    if (saveClick.clicked) break;
    if ((w === 0 && saveClick.disabledMatch) || w === 1) {
      await nudgeEditorDirtyState(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
    } else if (w === 2) {
      await nudgeEditorDirtyState(page, editor, currentCaptionTarget, edPlaceholder, { captionsMatch, sleep, fullRetype: true });
    }
    await sleep(450);
  }
  if (!saveClick.clicked) return null;

  for (let i = 0; i < 20; i++) {
    await sleep(600);
    if (!/\/latest\/composer\b/i.test(String(page.url?.() || ''))) break;
  }
  await sleep(1000);
  logger?.info?.('Meta Business Suite 自动改帖成功', JSON.stringify({ link, assetId, postId, captionLen: currentCaptionTarget.length }));
  return {
    ok: true,
    viaMbs: true,
    resolvedCaption: currentCaptionTarget,
    autoDecision,
    beforeMetrics: liveMetrics,
    executedAt: new Date().toISOString(),
    message: autoDecision?.summary ? `Meta Business Suite 改帖成功（${autoDecision.summary}）` : 'Meta Business Suite 改帖已保存成功',
  };
}

function cleanEditorText(raw, placeholder = '') {
  const s = String(raw || '').replace(/\r\n/g, '\n').replace(/\u200b/g, '').trim();
  if (!s) return '';
  if (placeholder && s === String(placeholder).trim()) return '';
  if (EDITOR_PLACEHOLDER_RE.test(s)) return '';
  return s;
}

function defaultCaptionsMatch(actual, expected) {
  const norm = s => String(s || '').replace(/\r\n/g, '\n').replace(/\u200b/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  return norm(actual) === norm(expected);
}

// V8.1.80: 兼容 Facebook 对表情变体选择符 (\uFE0F) 的归一化（例如 ✝️ vs ✝），避免改短为纯表情时误判不一致
function captionsMatchForEdit(actual, expected, matchFn = defaultCaptionsMatch) {
  if (matchFn(actual, expected)) return true;
  const stripVs = s => String(s || '').replace(/\uFE0F/g, '');
  return matchFn(stripVs(actual), stripVs(expected));
}

// V8.1.80: 读取编辑框完整文本（含 Facebook Lexical 把表情渲染成 <img alt="✝️"> 的情况与 <textarea>.value）
async function readEditorText(editor, placeholder = '') {
  if (!editor) return '';
  if (typeof editor.evaluate === 'function') {
    const rich = await editor.evaluate(el => {
      if (!el) return '';
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') return String(el.value || '');
      const hasEmojiImg = Boolean(el.querySelector && el.querySelector('img[alt]'));
      if (!hasEmojiImg) return String(el.innerText || el.textContent || '');
      const parts = [];
      const walk = node => {
        if (!node) return;
        if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
        if (node.nodeType !== 1) return;
        const t = String(node.tagName || '').toUpperCase();
        if (t === 'IMG') {
          const alt = String(node.getAttribute('alt') || '');
          if (alt && alt.length <= 12) parts.push(alt);
          return;
        }
        if (t === 'BR') { parts.push('\n'); return; }
        const isBlock = t === 'P' || t === 'DIV' || t === 'LI';
        if (isBlock && parts.length && !String(parts[parts.length - 1]).endsWith('\n')) parts.push('\n');
        for (const child of node.childNodes) walk(child);
        if (isBlock && parts.length && !String(parts[parts.length - 1]).endsWith('\n')) parts.push('\n');
      };
      walk(el);
      return parts.join('');
    }).catch(() => null);
    if (typeof rich === 'string') return cleanEditorText(rich, placeholder);
  }
  const raw = String((await editor.innerText?.().catch(() => '')) || '');
  return cleanEditorText(raw, placeholder);
}

// V8.1.85: 毫秒级精准聚焦编辑框（优先通过 boundingBox 真实鼠标点入 + DOM focus，彻底避免 Facebook 占位符层拦截 editor.click() 卡 5 秒！）
async function focusEditorForEdit(page, editor, sleep = defaultSleep) {
  if (!editor) return;
  try { await editor.scrollIntoViewIfNeeded?.({ timeout: 1500 }); } catch {}
  let clicked = false;
  if (typeof editor.boundingBox === 'function' && typeof page.mouse?.click === 'function') {
    const box = await editor.boundingBox().catch(() => null);
    if (box && box.width >= 12 && box.height >= 12) {
      const tx = Math.round(box.x + Math.min(box.width * 0.5, 140));
      const ty = Math.round(box.y + Math.min(box.height * 0.5, 36));
      await page.mouse.click(tx, ty).catch(() => {});
      clicked = true;
    }
  }
  if (!clicked && typeof editor.click === 'function') {
    await editor.click({ timeout: 2000, force: true }).catch(() => editor.click({ timeout: 1500 }).catch(() => {}));
  }
  if (typeof editor.evaluate === 'function') {
    await editor.evaluate(el => { try { el?.focus?.(); } catch {} }).catch(() => {});
  }
  await sleep(140);
}

// V8.1.80 / V8.1.85: 彻底清空编辑框（适配多行/表情/长文案改短文案场景）并以真实键盘优先写入，避免 Lexical fill() 不触发脏状态
async function clearEditorThoroughly(page, editor, placeholder = '', sleep = defaultSleep) {
  await focusEditorForEdit(page, editor, sleep);
  for (let round = 0; round < 3; round++) {
    if (page.keyboard?.press) {
      await page.keyboard.press('Control+a').catch(() => {});
      await sleep(90);
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(130);
    }
    const rem = await readEditorText(editor, placeholder);
    if (!rem) return true;
    if (page.keyboard?.press) {
      await page.keyboard.press('Control+a').catch(() => {});
      await sleep(80);
      await page.keyboard.press('Delete').catch(() => {});
      await sleep(120);
    }
    if (!(await readEditorText(editor, placeholder))) return true;
  }
  if (typeof editor.evaluate === 'function') {
    await editor.evaluate(el => {
      if (!el) return;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        el.focus();
        el.select?.();
        try { document.execCommand('delete', false); } catch {}
        return;
      }
      el.focus();
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false);
      } catch {}
    }).catch(() => {});
    await sleep(150);
  }
  return !(await readEditorText(editor, placeholder));
}

async function replaceEditorCaption(page, editor, targetCaption, placeholder = '', { captionsMatch = defaultCaptionsMatch, sleep = defaultSleep } = {}) {
  const isNativeTextarea = typeof editor.evaluate === 'function'
    ? await editor.evaluate(el => ['TEXTAREA', 'INPUT'].includes(String(el?.tagName || '').toUpperCase())).catch(() => false)
    : false;

  // 原生 textarea 可直接 fill；Lexical contenteditable 优先真实键盘清空+输入，绝不先用 fill() 破坏 Lexical 脏状态！
  if (isNativeTextarea && typeof editor.fill === 'function') {
    await editor.fill(targetCaption, { timeout: 25000 }).catch(() => {});
    await sleep(300);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) return true;
  }

  // 路径 1：真实键盘清空 + 逐行 insertText（支持改短文案、纯表情 ✝️✝️ 等所有场景）
  if (page.keyboard?.insertText) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    await typeMultilineText(page, targetCaption, editor);
    await sleep(380);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) return true;
  }

  // 路径 2：兜底使用 editor.fill，并立即补一次无损真实键击激活 Facebook Group Lexical 脏状态！
  if (typeof editor.fill === 'function') {
    await focusEditorForEdit(page, editor, sleep);
    await editor.fill(targetCaption, { timeout: 15000 }).catch(() => {});
    await sleep(350);
    if (captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch)) {
      if (!isNativeTextarea) {
        await nudgeEditorDirtyState(page, editor, targetCaption, placeholder, { captionsMatch, sleep, fullRetype: false });
      }
      return true;
    }
  }

  // 路径 3：再次全选键盘输入兜底
  await clearEditorThoroughly(page, editor, placeholder, sleep);
  await typeMultilineText(page, targetCaption, editor);
  await sleep(420);
  return captionsMatchForEdit(await readEditorText(editor, placeholder), targetCaption, captionsMatch);
}

// V8.1.80: 当「保存」按钮仍呈灰色禁用（常见于长文案改短文案、纯表情文案 ✝️✝️ 等 Lexical 编辑器）时，
// 通过真实硬件键击（Space + Backspace 或清空后真实键击重填）强制激活 React/Lexical 脏状态，且保持目标文案一字不差。
async function nudgeEditorDirtyState(page, editor, targetCaption, placeholder = '', { captionsMatch = defaultCaptionsMatch, sleep = defaultSleep, fullRetype = false } = {}) {
  await editor.click?.({ timeout: 3000 }).catch(() => {});
  await sleep(140);
  if (fullRetype) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    if (typeof page.keyboard?.type === 'function') {
      await page.keyboard.type('a').catch(() => {});
      await sleep(100);
      await page.keyboard.press?.('Backspace').catch(() => {});
      await sleep(120);
    }
    await typeMultilineText(page, targetCaption, editor);
    await sleep(320);
  }
  if (typeof page.keyboard?.type === 'function' && typeof page.keyboard?.press === 'function') {
    await page.keyboard.press('End').catch(() => {});
    await sleep(80);
    await page.keyboard.type(' ').catch(() => {});
    await sleep(160);
    await page.keyboard.press('Backspace').catch(() => {});
    await sleep(280);
  }
  if (typeof editor.evaluate === 'function') {
    await editor.evaluate(el => {
      if (!el) return;
      try { el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText' })); } catch {
        try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      }
    }).catch(() => {});
  }
  // 核对文案仍与目标一致；若 Space/Backspace 意外影响了光标位置，立刻无损恢复目标文案
  const cur = await readEditorText(editor, placeholder);
  if (!captionsMatchForEdit(cur, targetCaption, captionsMatch)) {
    await clearEditorThoroughly(page, editor, placeholder, sleep);
    await typeMultilineText(page, targetCaption, editor);
    await sleep(320);
  }
}

async function editFacebookPostInBrowser({
  page,
  context,
  link,
  newCaption = '',
  resolveCaption = null,
  pageEntity,
  account,
  ensurePageIdentity = null,
  identityCookieId = async () => '',
  readLiveMetrics = null,
  captionsMatch = defaultCaptionsMatch,
  ai = null,
  store = null,
  settings = null,
  locateTargetWithAI = null,
  clickCoordinatesVisibly = null,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  let targetCaption = String(newCaption ?? '').replace(/\r\n/g, '\n');
  if (!targetCaption.trim() && typeof resolveCaption !== 'function') throw actionError('改帖文案不能为空。');
  if (!link) throw actionError('缺少要修改的帖文链接。');

  const tryAiAssistClick = async ({ goal, purpose, forbidNote, forbidRe, requireEnabled = true }) => {
    if (!ai || typeof locateTargetWithAI !== 'function') return { ok: false };
    const poolEnabled = (() => { try { return store?.read?.()?.musePool?.enabled === true && store?.read?.()?.musePool?.assistEdit === false; } catch { return false; } })();
    if (poolEnabled && !(ai.hasAssistKey?.())) return { ok: false };
    try {
      const hit = await locateTargetWithAI(page, ai, {
        goal,
        purpose,
        forbidNote,
        forbidRe,
        requireEnabled,
        logger,
        store,
        settings,
        jobId: task?.editId || task?.id || '',
        accountId: account?.id || '',
        accountName: account?.name || '',
      });
      if (!hit?.ok) return { ok: false, reason: hit?.reason || '' };
      if (typeof clickCoordinatesVisibly === 'function') {
        await clickCoordinatesVisibly(page, hit.cx, hit.cy, { settings: settings || {}, label: `AI 辅助点击：${purpose}`, sleep });
      } else if (page.mouse?.click) {
        await page.mouse.click(hit.cx, hit.cy);
      }
      logger?.info?.('改帖 AI 辅助点击成功', JSON.stringify({ purpose, provider: hit.provider || '', model: hit.model || '', cx: hit.cx, cy: hit.cy }));
      return { ok: true, cx: hit.cx, cy: hit.cy, provider: hit.provider || '', model: hit.model || '' };
    } catch {
      return { ok: false };
    }
  };

  // 1. 确保当前处于目标专页身份（Facebook 要求以发帖专页身份才能编辑专页帖）
  const activeId = String((await identityCookieId(context).catch(() => '')) || '').trim();
  const knownIds = pageKnownIds(pageEntity || {});
  if (pageEntity && typeof ensurePageIdentity === 'function' && (!activeId || !knownIds.includes(activeId))) {
    await step(task, page, `正在切换到专页「${pageEntity.name || pageEntity.id}」身份准备改帖…`);
    const sw = await ensurePageIdentity(page, context, pageEntity, task);
    if (!sw?.verified) {
      throw actionError(`未能切换到专页「${pageEntity.name || pageEntity.id}」身份，无法编辑该专页的帖文。`);
    }
    await sleep(900);
  }

  // 2. 打开目标帖文链接
  await step(task, page, '正在打开目标帖文链接…');
  await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(2400);

  const curUrl = String(page.url?.() || link || '');
  const isReel = /\/reels?\//i.test(link) || /\/reels?\//i.test(curUrl);

  // 3. 改前现场读取互动数据（观看量、点赞、评论、分享），作为改帖前基线快照与自动改帖阈值判断依据
  let liveMetrics = null;
  if (typeof readLiveMetrics === 'function') {
    await step(task, page, '正在记录改帖前的观看量、点赞、评论、分享数据…');
    try { liveMetrics = await readLiveMetrics(page, link); } catch {}
  }

  // 3.5 先做一次动态自动改帖预决策（打开编辑框读到实际文本后还会结合真实文本复算）
  let autoDecision = null;
  const runResolveCaption = async (liveEditorText = undefined) => {
    if (typeof resolveCaption !== 'function') return;
    const resolved = await resolveCaption({ liveMetrics, curUrl, isReel, liveEditorText });
    if (resolved && typeof resolved === 'object') {
      autoDecision = resolved.decision || resolved;
      const nextText = String(resolved.nextCaption ?? resolved.caption ?? '').replace(/\r\n/g, '\n');
      if (nextText.trim()) targetCaption = nextText;
    } else if (typeof resolved === 'string' && resolved.trim()) {
      targetCaption = resolved.replace(/\r\n/g, '\n');
    }
  };
  if (typeof resolveCaption === 'function') {
    await runResolveCaption(undefined);
    // V8.1.79: 爆款跑量保护命中时，直接跳过改帖并保护自然推荐流量！
    if (autoDecision?.skipEdit) {
      await step(task, page, autoDecision.summary || '🔥 帖文跑量很快，本轮暂不改帖以保护推荐流量');
      logger?.info?.('自动改帖触发爆款跑量保护跳过', JSON.stringify({ link, summary: autoDecision.summary || '', metrics: liveMetrics }));
      return {
        ok: true,
        skipped: true,
        autoDecision,
        beforeMetrics: liveMetrics,
        executedAt: new Date().toISOString(),
        message: autoDecision.summary || '帖文正在快速起量，本轮暂不改帖',
      };
    }
    if (!targetCaption.trim()) throw actionError('自动改帖生成的目标文案为空，已停止操作。');
    if (autoDecision?.summary) {
      await step(task, page, `自动改帖判定：${autoDecision.summary}`);
    }
  }

  // 如果链接本身就是 Meta Business Suite 编辑链接，直接走 MBS 编辑路径
  if (/business\.facebook\.com\/latest\/(?:composer|posts)/i.test(curUrl)) {
    const mbsDirect = await editPostViaMetaBusinessSuite({
      page, pageEntity, link, targetCaption, resolveCaption, captionsMatch, liveMetrics, task, step, logger, sleep,
    });
    if (mbsDirect?.ok) return mbsDirect;
  }

  const isGroupPost = /\/groups\//i.test(link) || /\/groups\//i.test(curUrl);
  const tryMbsFallback = async (reason) => {
    if (isGroupPost || !pageEntity?.id) return null;
    try {
      logger?.info?.('尝试转入 Meta Business Suite 兜底改帖', JSON.stringify({ link, pageId: pageEntity.id, reason }));
      return await editPostViaMetaBusinessSuite({
        page, pageEntity, link, targetCaption, resolveCaption, captionsMatch, liveMetrics, task, step, logger, sleep,
      });
    } catch {
      return null;
    }
  };

  // V8.1.83: Reels / 专页帖专用「查看成效分析 -> 帖子成效分析 -> 点 ... -> 编辑帖子 -> /post/edit/」多语言路线，
  // 同时顺手从「帖子成效分析」页面补抓真实浏览量/观看量！
  const tryOpenEditViaInsights = async () => {
    const insBtn = await clickVisibleButtonMatching(page, [INSIGHTS_BTN_RE.source]);
    if (!insBtn.clicked) return { entered: false, editClick: { menuOpen: false, clicked: false, items: [] } };
    await step(task, page, `已点击「${insBtn.text || '查看成效分析'}」，正在进入帖子成效分析页…`);
    await sleep(2600);
    // 顺手尝试从成效分析页读取浏览量/观看量
    if (!liveMetrics || liveMetrics.views == null) {
      const insViews = await page.evaluate(() => {
        /*READ_INSIGHTS_VIEWS*/
        const text = String(document.body?.innerText || '');
        const m = text.match(/(?:浏览量|瀏覽量|觀看次數|观看次数|views|plays|просмотры|pregledi)\s*[\r\n:：\s]*([0-9][0-9.,\s]*[万萬千kKmMbB]?)/i);
        if (!m) return null;
        let raw = String(m[1] || '').replace(/[\s,]/g, '');
        let mult = 1;
        if (/[万萬]$/.test(raw)) { mult = 10000; raw = raw.slice(0, -1); }
        else if (/[千kK]$/.test(raw)) { mult = 1000; raw = raw.slice(0, -1); }
        else if (/[mM]$/.test(raw)) { mult = 1000000; raw = raw.slice(0, -1); }
        const n = Number(raw);
        return Number.isFinite(n) && n >= 0 ? Math.round(n * mult) : null;
      }).catch(() => null);
      if (insViews != null) {
        liveMetrics = { ...(liveMetrics || {}), views: insViews };
      }
    }
    // 在「帖子成效分析」左侧帖文预览卡片点「…」→「编辑帖子」
    for (let attempt = 0; attempt < 3; attempt++) {
      const mc = await openPostActionMenu(page, { isReel: false, skipIndex: attempt });
      if (!mc.clicked) {
        if (attempt === 0) { await sleep(1200); continue; }
        break;
      }
      await sleep(900);
      let ec = await clickEditInPostMenu(page);
      if (!ec.menuOpen && page.mouse?.click && mc.bx > 0) {
        await page.mouse.click(mc.bx, mc.by).catch(() => {});
        await sleep(900);
        ec = await clickEditInPostMenu(page);
      }
      if (ec.clicked) {
        logger?.info?.('通过「查看成效分析」成功进入编辑帖子', JSON.stringify({ link, insBtn: insBtn.text || '', editText: ec.text || '' }));
        return { entered: true, editClick: ec };
      }
      if (ec.menuOpen && page.keyboard?.press) {
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(350);
      }
    }
    return { entered: true, editClick: { menuOpen: false, clicked: false, items: [] } };
  };

  // Muse 多步自主接管：真正像真人一样看懂任意语言（简/繁/英/俄/塞等）与新布局，自主完成改帖并保存！
  const tryMuseAutonomousEdit = async (failReason, { proactive = false } = {}) => {
    if (!ai || typeof ai.hasAssistKey !== 'function' || !ai.hasAssistKey()) return null;
    const assistDisabled = (() => { try { return store?.read?.()?.musePool?.enabled === true && store?.read?.()?.musePool?.assistEdit === false; } catch { return false; } })();
    if (assistDisabled) return null;
    await step(task, page, proactive
      ? '🤖 Muse AI 正在接管浏览器：自动识别当前语言与页面布局并执行改帖…'
      : '🤖 常规路径未匹配，正在交给 Muse 智能自主理解页面并完成改帖保存…');
    const agentRes = await runMuseAgentLoop({
      page,
      ai,
      goal: '不管当前页面是简体中文、繁体中文、英文还是其他任何语言，完成当前 Facebook 帖文或 Reels 的正文修改并保存：1) 如果菜单里直接有「编辑帖子 / 編輯貼文 / Edit post / Edit reel」，点击进入编辑框；2) 如果是 Reels 页面且「…」菜单里没有编辑项，先点击页面上的「查看成效分析 / 查看洞察報告 / See insights / View insights」按钮进入帖子成效分析页，再点击左侧帖文卡片右上角「…」→「编辑帖子 / 編輯貼文 / Edit post」进入 /post/edit/ 编辑 Reels 页面；3) 在正文/描述框填入 __TARGET_TEXT__；4) 点击底部「保存 / 儲存 / 更改 / Save / Publish」并确认保存完成。',
      purpose: proactive ? 'Muse AI 自主接管浏览器改帖' : 'Muse 自主兜底完成改帖并保存',
      targetText: targetCaption,
      maxSteps: 10,
      forbidNote: '严禁点击移至垃圾箱、移至私密文件夹、删除、速推、广告、退出登录或关闭放弃',
      forbidRe: /删除|刪除|垃圾箱|回收站|私密文件夹|私密資料夾|delete|trash|archive|速推|加強推廣|boost|退出|登出|log\s*out|放弃|放棄|discard/i,
      verifyDone: async (p, hist) => {
        const typed = hist.some(h => h.action === 'type');
        const clickedAfterType = hist.some((h, idx) => h.action === 'click' && idx > hist.findIndex(x => x.action === 'type'));
        if (!typed || !clickedAfterType) return false;
        const u = String(p.url?.() || '');
        if (/\/post\/edit\b/i.test(u)) return false;
        const ed = await locateEditDialogEditor(p).catch(() => null);
        return !ed;
      },
      store,
      settings,
      logger,
      step,
      task,
      accountId: account?.id || '',
      accountName: account?.name || '',
      sleep,
    });
    if (agentRes?.ok) {
      logger?.info?.('Muse 多步智能代理完成改帖', JSON.stringify({ link, proactive, steps: agentRes.steps?.length || 0, provider: agentRes.provider || '', failReason }));
      return {
        ok: true,
        viaMuseAgent: true,
        resolvedCaption: targetCaption,
        autoDecision,
        beforeMetrics: liveMetrics,
        executedAt: new Date().toISOString(),
        message: autoDecision?.summary ? `Muse 智能改帖成功（${autoDecision.summary}）` : 'Muse 智能自主改帖并保存成功',
      };
    }
    return null;
  };

  // V8.1.83: 当用户启用了「Muse 免费账号池」且开启 AI 优先接管浏览器（默认开启）且有就绪 Muse 账号时，
  // 直接先由 Muse 像真人一样理解页面并完成操作；若 Muse 未完成再自动无缝回退到「查看成效分析 / DOM / MBS」多路兜底！
  const musePoolState = (() => { try { return store?.read?.()?.musePool || null; } catch { return null; } })();
  const shouldRunMuseFirst = Boolean(
    musePoolState?.enabled === true
    && musePoolState?.assistEdit !== false
    && musePoolState?.museAgentFirst !== false
    && ai?.musePool?.hasAvailableAccount?.()
  );
  if (shouldRunMuseFirst) {
    const museFirstRes = await tryMuseAutonomousEdit('muse-first', { proactive: true });
    if (museFirstRes) return museFirstRes;
    // 若 Muse 未能完成，先回到原帖链接再由确定性多语言路线继续接力，确保改帖成功率
    const afterMuseUrl = String(page.url?.() || '');
    if (!sameFacebookPostUrl(afterMuseUrl, link) && !/\/post\/edit\b/i.test(afterMuseUrl)) {
      await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1800);
    }
  }

  // 4. 打开帖文/Reels「…」操作菜单并点击「编辑帖子 / 编辑 Reel」；若菜单无编辑项（如 Reels），自动走「查看成效分析 -> ... -> 编辑帖子」
  let editClick = { menuOpen: false, clicked: false, items: [] };
  let lastMenuClick = { clicked: false, totalCandidates: 0, candidateLabels: [], sampleButtons: [] };
  const allSeenItems = [];

  // 如果当前已经在 /post/edit/ 页面（例如 Muse 已帮点进编辑页），直接跳过菜单进入填文案+保存！
  const alreadyOnEditPage = /\/post\/edit\b/i.test(String(page.url?.() || ''));
  if (!alreadyOnEditPage) {
    // 4a. Reels 场景优先尝试直接点「查看成效分析」或先检查「…」菜单
    await step(task, page, isReel ? '正在寻找 Reels「编辑帖子」入口（支持「查看成效分析」与「…」菜单）…' : '正在打开帖文操作菜单，寻找「编辑帖子」…');

    if (isReel) {
      // Reels 往往「…」里没有编辑帖子，但右侧直接有「查看成效分析」（截图1->2->3）
      const insTry = await tryOpenEditViaInsights();
      if (insTry.editClick?.clicked) {
        editClick = insTry.editClick;
      } else if (insTry.entered) {
        // 如果进了成效分析但没点开编辑，先退回原链接继续走后续路径
        await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await sleep(1800);
      }
    }

    if (!editClick.clicked) {
      for (let waitRound = 0; waitRound < 3; waitRound++) {
        lastMenuClick = await openPostActionMenu(page, { isReel, skipIndex: 0 });
        if (lastMenuClick.clicked) break;
        await sleep(1000);
      }

      if (!lastMenuClick.clicked) {
        const aiMenu = await tryAiAssistClick({
          goal: isReel
            ? '找到当前 Reels 页面上的「查看成效分析 / See insights」按钮或「更多 / …」三点操作菜单按钮'
            : '找到当前主帖文右上角的「… / 此帖子的操作」三点操作菜单按钮（用于打开编辑帖子菜单）',
          purpose: '改帖定位操作菜单按钮',
          forbidNote: '严禁点击评论区里单条评论的三点菜单、顶部导航栏、删除、速推或退出按钮',
          forbidRe: /评论|留言|comment|删除|delete|速推|boost|退出|log\s*out/i,
        });
        if (aiMenu.ok) {
          lastMenuClick = { clicked: true, bx: aiMenu.cx, by: aiMenu.cy, totalCandidates: 1, candidateLabels: ['ai-assist-menu'] };
        }
      }

      if (lastMenuClick.clicked) {
        const maxCandidates = Math.min(3, Math.max(1, Number(lastMenuClick.totalCandidates) || 1));
        for (let idx = 0; idx < maxCandidates; idx++) {
          const mc = idx === 0 ? lastMenuClick : await openPostActionMenu(page, { isReel, skipIndex: idx });
          if (!mc.clicked) break;
          await sleep(900);
          let ec = await clickEditInPostMenu(page);
          if (!ec.menuOpen && page.mouse?.click && mc.bx > 0) {
            await page.mouse.click(mc.bx, mc.by).catch(() => {});
            await sleep(900);
            ec = await clickEditInPostMenu(page);
          }
          if (Array.isArray(ec.items) && ec.items.length) {
            for (const it of ec.items) if (!allSeenItems.includes(it)) allSeenItems.push(it);
          }
          editClick = ec;
          if (ec.clicked) break;
          if (ec.menuOpen) {
            const aiEditItem = await tryAiAssistClick({
              goal: '在当前已展开的操作菜单中，找到并点击「编辑帖子 / 編輯貼文 / 编辑 Reel / Edit post / Edit reel」菜单项',
              purpose: '改帖定位编辑菜单项',
              forbidNote: '严禁点击删除、移至回收站、隐藏、速推、广告、取消关注或举报',
              forbidRe: /删除|刪除|回收站|delete|trash|remove|hide|隐藏|速推|boost|举报|report/i,
            });
            if (aiEditItem.ok) {
              editClick = { menuOpen: true, clicked: true, text: 'ai-edit-item', bx: aiEditItem.cx, by: aiEditItem.cy, items: allSeenItems };
              break;
            }
            if (page.keyboard?.press) {
              await page.keyboard.press('Escape').catch(() => {});
              await sleep(350);
            }
          }
        }
      }

      // V8.1.85: 小组帖若菜单仅出现「收藏帖子 / 举报帖子 / 向小组管理员举报帖子」而没有「编辑帖子」，
      // 往往是浏览器进入小组页时身份回退成了个人号（非发帖专页）。自动重新切换目标专页身份并重载一次重试！
      if (
        !editClick.clicked
        && isGroupPost
        && pageEntity
        && typeof ensurePageIdentity === 'function'
        && allSeenItems.some(it => /举报|檢舉|report|向小组管理员|向社團管理員/i.test(String(it || '')))
      ) {
        await step(task, page, `小组帖菜单未见编辑选项，正在重新核对专页「${pageEntity.name || pageEntity.id}」身份并重试…`);
        const reSw = await ensurePageIdentity(page, context, pageEntity, task).catch(() => null);
        if (reSw?.verified) {
          await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleep(2200);
          const retryMenu = await openPostActionMenu(page, { isReel: false, skipIndex: 0 });
          if (retryMenu.clicked) {
            await sleep(900);
            const retryEdit = await clickEditInPostMenu(page);
            if (retryEdit.clicked) {
              editClick = retryEdit;
              lastMenuClick = retryMenu;
            }
          }
        }
      }

      // 普通专页帖若菜单没看到「编辑帖子」，也再尝试一次「查看成效分析 -> ... -> 编辑帖子」
      if (!editClick.clicked && !isReel) {
        const insFallback = await tryOpenEditViaInsights();
        if (insFallback.editClick?.clicked) editClick = insFallback.editClick;
      }

      if (!editClick.clicked) {
        if (!shouldRunMuseFirst) {
          const museDone = await tryMuseAutonomousEdit(!lastMenuClick.clicked ? 'menu-not-found' : (!editClick.menuOpen ? 'menu-not-open' : 'edit-item-missing'));
          if (museDone) return museDone;
        }
        const mbsDone = await tryMbsFallback(!lastMenuClick.clicked ? 'menu-not-found' : 'edit-item-missing');
        if (mbsDone) return mbsDone;
        if (!lastMenuClick.clicked) {
          logger?.warn?.('改帖未找到操作菜单按钮', JSON.stringify({ link, curUrl, isReel, sampleButtons: lastMenuClick.sampleButtons || [] }));
          throw actionError('未在帖文页面找到「查看成效分析」或「…」操作菜单按钮（可能帖文已删除、无权限查看或该页面布局暂未识别）。');
        }
        if (!editClick.menuOpen) {
          logger?.warn?.('改帖点击菜单后未展开', JSON.stringify({ link, curUrl, isReel, candidateLabels: lastMenuClick.candidateLabels || [] }));
          throw actionError('点击「…」后操作菜单未展开，无法进入编辑。');
        }
        logger?.warn?.('改帖菜单中未看到编辑选项', JSON.stringify({ link, curUrl, isReel, candidateLabels: lastMenuClick.candidateLabels || [], menuItems: allSeenItems }));
        const itemsHint = allSeenItems.length ? `（菜单仅显示：${allSeenItems.slice(0, 6).join(' / ')}）` : '';
        throw actionError(`帖文菜单中没有「编辑帖子 / 编辑 Reel」选项${itemsHint}，可能当前账号无该专页编辑权限或 Facebook 限制了此帖编辑。`);
      }
    }
  }

  // 5. 等待编辑弹窗或 /post/edit/ 整页编辑输入框打开
  await step(task, page, '已打开编辑窗口，正在定位正文输入框…');
  let found = null;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    found = await locateEditDialogEditor(page);
    if (found) break;
    if (i === 4 && page.mouse?.click && editClick.bx > 0) {
      await page.mouse.click(editClick.bx, editClick.by).catch(() => {});
    }
  }
  if (!found) {
    const museDone = await tryMuseAutonomousEdit('editor-not-found');
    if (museDone) return museDone;
    logger?.warn?.('改帖未定位到编辑输入框', JSON.stringify({ link, curUrl: page.url?.() || curUrl, isReel, clickedEditText: editClick.text || '' }));
    throw actionError('点击编辑选项后未能定位到正文输入框，请检查该帖是否支持在网页端编辑。');
  }

  const { dialog, editor, inline, fullPageEdit, taggedDialog } = found;
  const edPlaceholder = String((await editor.getAttribute?.('aria-placeholder').catch(() => '')) || (await editor.getAttribute?.('placeholder').catch(() => '')) || '');
  const beforeText = await readEditorText(editor, edPlaceholder);

  // 结合 Facebook 编辑框里的真实当前正文复算一次自动/随机改帖文案：
  // 无正文 -> 文案+表情组合；已有正文 -> 保留正文并追加/微调表情！
  if (typeof resolveCaption === 'function') {
    await runResolveCaption(beforeText);
    if (autoDecision?.summary) {
      await step(task, page, `结合实时正文确认改帖方案：${autoDecision.summary}`);
    }
  }

  // 6. 清空旧文案并填入新文案（支持改短文案、纯表情文案、长文案等任意内容，逐字核对）
  await step(task, page, '正在替换帖文文案…');
  const matched = await replaceEditorCaption(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep });
  if (!matched) {
    throw actionError('填入编辑框的文案与目标内容不一致，已停止保存，请检查账号窗口。');
  }

  // 7. 点击「保存 / Save」并等待弹窗关闭或 /post/edit/ 页面跳转离开
  // V8.1.85: 严格限定在已标记的编辑弹窗 [data-nexora-edit-dialog="1"] 内寻找保存按钮（排除「保存帖子/收藏」），
  // 并辅以真实鼠标点击 + 弹窗真实关闭/审批确认检测 + 失败自动激活脏状态重试与 Muse 接管兜底！
  await step(task, page, '文案核对一致，正在点击保存…');
  let saveClick = { clicked: false };
  const primarySaveScope = taggedDialog ? '[data-nexora-edit-dialog="1"]' : (dialog ? '[role="dialog"]' : '');
  const savePattern = found.mbsEdit ? MBS_SAVE_EDIT_RE.source : SAVE_EDIT_RE.source;
  const saveExclude = SAVE_EDIT_EXCLUDE_RE.source;
  const alreadyUnchanged = captionsMatchForEdit(beforeText, targetCaption, captionsMatch);

  const clickSaveButtonOnce = async () => {
    let hit = await clickVisibleButtonMatching(page, [savePattern], { scopeSelector: primarySaveScope, excludeLabelReSrc: saveExclude });
    if (!hit.clicked && primarySaveScope && primarySaveScope !== '[role="dialog"]' && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [savePattern], { scopeSelector: '[role="dialog"]', excludeLabelReSrc: saveExclude });
    }
    if (!hit.clicked && primarySaveScope && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [savePattern], { excludeLabelReSrc: saveExclude });
    }
    if (!hit.clicked && !hit.disabledMatch) {
      hit = await clickVisibleButtonMatching(page, [MBS_SAVE_EDIT_RE.source], { scopeSelector: primarySaveScope || undefined, excludeLabelReSrc: saveExclude });
    }
    return hit;
  };

  for (let waitSave = 0; waitSave < 7; waitSave++) {
    saveClick = await clickSaveButtonOnce();
    if (saveClick.clicked) break;
    if (!alreadyUnchanged) {
      if ((waitSave === 0 && saveClick.disabledMatch) || waitSave === 1) {
        await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
      } else if (waitSave === 2) {
        await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: true });
      }
    }
    await sleep(450);
  }
  if (!saveClick.clicked) {
    const aiSave = await tryAiAssistClick({
      goal: '找到并点击编辑帖文/编辑 Reels 界面底部的蓝色「保存 / Save / 发布 / Publish / 完成」提交按钮',
      purpose: '改帖定位保存按钮',
      forbidNote: '严禁点击取消、关闭(X)、放弃编辑、删除或速推',
      forbidRe: /取消|放弃|discard|cancel|关闭|close|删除|delete|速推|boost/i,
    });
    if (aiSave.ok) {
      saveClick = { clicked: true, bx: aiSave.cx, by: aiSave.cy, text: 'ai-save' };
    }
  }
  if (!saveClick.clicked) {
    if (alreadyUnchanged) {
      if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
      return { ok: true, unchanged: true, resolvedCaption: targetCaption, autoDecision, beforeMetrics: liveMetrics, executedAt: new Date().toISOString(), message: '目标文案与原帖完全一致，无需改动。' };
    }
    const mbsDone = await tryMbsFallback('save-btn-not-found');
    if (mbsDone) return mbsDone;
    const museDone = await tryMuseAutonomousEdit('save-btn-not-found');
    if (museDone) return museDone;
    logger?.warn?.('改帖保存按钮未激活或未找到', JSON.stringify({ link, curUrl: page.url?.() || curUrl, disabledMatch: Boolean(saveClick.disabledMatch), beforeLen: beforeText.length, targetLen: targetCaption.length }));
    throw actionError(saveClick.disabledMatch
      ? '编辑框已填入新内容，但 Facebook「保存」按钮始终呈灰色不可点击（已尝试键盘激活与兜底，请确认该帖当前是否允许修改文案）。'
      : '未找到可点击的「保存」按钮（已尝试键盘激活与 Meta Business Suite 兜底，请检查该帖编辑权限或页面结构）。');
  }

  if (dialog) {
    // 检查真正的编辑弹窗是否已关闭（避免小组帖灯箱/通知弹窗/审核提示占着 [role="dialog"].nth(0) 造成假未关闭！）
    const checkEditDialogState = async () => {
      const stillVisible = await dialog.isVisible?.().catch(() => false);
      if (!stillVisible) return { closed: true, reason: 'dialog-hidden' };
      const domState = await page.evaluate(({ tagged, saveReSrc, nonPostSrc, captionSnippet }) => {
        /*CHECK_EDIT_DIALOG_STATE*/
        const saveRe = new RegExp(saveReSrc, 'i');
        const nonPostRe = new RegExp(nonPostSrc, 'i');
        const isVis = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return false;
          const st = getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
        };
        const targetDlg = tagged ? document.querySelector('[data-nexora-edit-dialog="1"]') : null;
        if (tagged && (!targetDlg || !isVis(targetDlg))) {
          return { closed: true, reason: 'tagged-dialog-gone' };
        }
        const scope = targetDlg || [...document.querySelectorAll('[role="dialog"]')].filter(isVis).pop() || null;
        if (!scope) return { closed: true, reason: 'no-visible-dialog' };
        const dlgText = String(scope.innerText || '').replace(/\s+/g, ' ').trim();
        // 小组帖编辑提交后常见“等待管理员批准 / 已保存更改”确认弹窗
        const pendingApprovalNotice = /等待管理员批准|等待管理員核准|待审核|pending approval|submitted for approval|changes saved|已保存更改|已儲存變更/i.test(dlgText);
        const editors = [...scope.querySelectorAll('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea')]
          .filter(el => {
            if (!isVis(el)) return false;
            const lbl = [el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '', el.getAttribute('aria-placeholder') || '', el.closest('form')?.getAttribute('aria-label') || ''].join(' ');
            return !nonPostRe.test(lbl);
          });
        if (pendingApprovalNotice && !editors.length) {
          return { closed: true, reason: 'approval-or-saved-notice', notice: dlgText.slice(0, 120) };
        }
        if (tagged && !editors.length) {
          return { closed: true, reason: 'editor-gone-in-dialog' };
        }
        const saveBtns = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')].filter(b => {
          if (!isVis(b)) return false;
          const lbl = String(b.getAttribute('aria-label') || b.innerText || '').replace(/\s+/g, ' ').trim();
          return saveRe.test(lbl);
        });
        const saveBtn = saveBtns[saveBtns.length - 1] || null;
        const saveBtnDisabled = saveBtn ? (saveBtn.disabled === true || saveBtn.getAttribute('aria-disabled') === 'true') : null;
        const saveRect = saveBtn ? saveBtn.getBoundingClientRect() : null;
        // 借鉴 Muse多容器浏览器：若编辑框和保存按钮都不在了，且页面正文已出现修改后的目标文案前缀，即可确认落库保存成功！
        if (!editors.length && !saveBtn && captionSnippet && String(document.body?.innerText || '').includes(captionSnippet)) {
          return { closed: true, reason: 'verified-caption-on-page' };
        }
        const errorText = /(?:出错了|发生错误|无法保存|请稍后再试|未能保存|something went wrong|couldn't save|unable to edit|try again later|temporarily blocked)/i.test(dlgText)
          ? dlgText.slice(0, 180)
          : '';
        return {
          closed: false,
          hasEditor: editors.length > 0,
          hasSaveBtn: Boolean(saveBtn),
          saveBtnDisabled,
          saveBx: saveRect ? Math.round(saveRect.left + saveRect.width / 2) : 0,
          saveBy: saveRect ? Math.round(saveRect.top + saveRect.height / 2) : 0,
          errorText,
        };
      }, {
        tagged: Boolean(taggedDialog),
        saveReSrc: savePattern,
        nonPostSrc: NON_POST_EDITOR_RE.source,
        captionSnippet: String(targetCaption || '').trim().split(/\r?\n/)[0].slice(0, 24),
      }).catch(() => null);
      if (domState && typeof domState === 'object') return domState;
      return { closed: false, hasEditor: true, hasSaveBtn: true };
    };

    let closed = false;
    let lastState = null;

    // 阶段 1：快速观察 4.2 秒（多数正常改帖 1~3 秒就关闭）
    for (let i = 0; i < 7; i++) {
      await sleep(600);
      lastState = await checkEditDialogState();
      if (lastState?.closed) { closed = true; break; }
    }

    // 阶段 2：若编辑框仍开着，先用实时坐标真实鼠标点一次「保存」（解决 Facebook Group 弹窗忽略纯 DOM el.click() 的问题！）
    if (!closed && page.mouse?.click) {
      const rx = lastState?.saveBx > 0 ? lastState.saveBx : (saveClick.bx || 0);
      const ry = lastState?.saveBy > 0 ? lastState.saveBy : (saveClick.by || 0);
      if (rx > 0 && ry > 0) {
        await page.mouse.move?.(rx, ry).catch(() => {});
        await sleep(90);
        await page.mouse.click(rx, ry).catch(() => {});
      }
      for (let i = 0; i < 10; i++) {
        await sleep(600);
        lastState = await checkEditDialogState();
        if (lastState?.closed) { closed = true; break; }
      }
    }

    // 阶段 3：若仍未关闭且无 Facebook 明确报错，主动刷新一次 Lexical 脏状态 + 重新定位点击保存（解决 fill() 兜底导致小组保存无响应！）
    if (!closed && !lastState?.errorText) {
      await step(task, page, '保存后编辑框仍在，正在激活输入框状态并重试点击保存…');
      await nudgeEditorDirtyState(page, editor, targetCaption, edPlaceholder, { captionsMatch, sleep, fullRetype: false });
      const retrySave = await clickSaveButtonOnce();
      const rx = retrySave?.bx > 0 ? retrySave.bx : (lastState?.saveBx || 0);
      const ry = retrySave?.by > 0 ? retrySave.by : (lastState?.saveBy || 0);
      if (page.mouse?.click && rx > 0 && ry > 0) {
        await page.mouse.click(rx, ry).catch(() => {});
      }
      for (let i = 0; i < 10; i++) {
        await sleep(600);
        lastState = await checkEditDialogState();
        if (lastState?.closed) { closed = true; break; }
      }
    }

    // 阶段 4：若仍未关闭且启用了 Muse AI，直接交给 Muse 看当前编辑弹窗完成点击保存或确认提示框！
    if (!closed) {
      const museSaveRes = await tryMuseAutonomousEdit('save-dialog-not-closed');
      if (museSaveRes) return museSaveRes;
    }

    // 若确认框（如「待审核」）出现，顺手关闭确认提示
    if (closed && lastState?.reason === 'approval-or-saved-notice') {
      await clickVisibleButtonMatching(page, [/^(?:确定|確定|好的|完成|关闭|關閉|ok|done|close|got it)$/i.source], { scopeSelector: '[role="dialog"]' }).catch(() => {});
    }

    if (!closed) {
      const extraHint = lastState?.errorText ? `（页面提示：${lastState.errorText.slice(0, 90)}）` : '';
      logger?.warn?.('改帖保存后编辑弹窗未关闭诊断', JSON.stringify({
        link,
        isGroupPost,
        taggedDialog: Boolean(taggedDialog),
        saveBtnDisabled: lastState?.saveBtnDisabled,
        hasEditor: lastState?.hasEditor,
        errorText: lastState?.errorText || '',
      }));
      throw actionError(`点击「保存」后编辑弹窗未关闭，未能确认改帖是否保存成功，请检查原帖。${extraHint}`);
    }
  } else if (fullPageEdit) {
    // 整页 /post/edit/：等待跳转离开编辑页或保存按钮消失
    let leftEdit = false;
    for (let i = 0; i < 24; i++) {
      await sleep(600);
      if (!/\/post\/edit\b/i.test(String(page.url?.() || ''))) { leftEdit = true; break; }
    }
    if (!leftEdit && page.mouse?.click && saveClick.bx > 0) {
      await page.mouse.click(saveClick.bx, saveClick.by).catch(() => {});
      await sleep(2200);
    }
  } else {
    // 内嵌编辑面板：等待保存提交
    await sleep(2500);
  }

  await sleep(1000);
  logger?.info?.('自动改帖成功', JSON.stringify({ link, accountId: account?.id || '', captionLen: targetCaption.length, isReel, autoAction: autoDecision?.action || '' }));
  return {
    ok: true,
    resolvedCaption: targetCaption,
    autoDecision,
    beforeMetrics: liveMetrics,
    executedAt: new Date().toISOString(),
    message: autoDecision?.summary ? `改帖成功（${autoDecision.summary}）` : '改帖已保存成功',
  };
}

module.exports = {
  COMMENT_BOX_RE,
  PIN_MENU_RE,
  POST_MENU_RE,
  COMMENT_ONLY_MENU_RE,
  INSIGHTS_BTN_RE,
  EDIT_POST_MENU_RE,
  EDIT_POST_LOOSE_RE,
  SAVE_EDIT_RE,
  MBS_SAVE_EDIT_RE,
  actionError,
  sameFacebookPostUrl,
  captionsMatchForEdit,
  readEditorText,
  commentAndPinOnPostInBrowser,
  editPostViaMetaBusinessSuite,
  editFacebookPostInBrowser,
};
