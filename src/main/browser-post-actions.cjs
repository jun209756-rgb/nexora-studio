'use strict';

// V8.1.73: 帖文浏览器后续操作模块（独立于 browser.cjs，便于测试和维护）：
//   1. commentAndPinOnPostInBrowser：发帖成功后自动发表置顶留言并点击「置顶评论」。
//   2. editFacebookPostInBrowser：打开已发布帖文链接 -> 读取改前互动 -> 打开编辑弹窗 -> 替换文案并保存。

const { pageKnownIds } = require('./browser-identity.cjs');

const COMMENT_BOX_RE = /写评论|发表评论|评论|留言|撰寫留言|留個言|以.*身份.*(?:评论|留言)|write a comment|comment as|write a public comment|public comment|write an answer/i;
const COMMENT_TOGGLE_RE = /^(?:评论|留言|发表评论|撰写评论|comment|comments|leave a comment)$/i;
const COMMENT_SUBMIT_RE = /^(?:评论|留言|发送|提交|回复|comment|send|submit)$/i;
const COMMENT_MENU_RE = /编辑或删除|編輯或刪除|edit or delete|评论操作|留言操作|comment actions|更多|more|操作/i;
const PIN_MENU_RE = /置顶评论|置顶留言|置顶这条评论|置顶该评论|置頂留言|釘選留言|固定评论|pin comment|pin this comment|^置顶$|^置頂$|^釘選$|^pin$/i;
const UNPIN_RE = /取消置顶|取消置頂|取消釘選|unpin/i;
const PIN_CONFIRM_RE = /^(?:置顶|置頂|釘選|确认|確認|确定|確定|pin|confirm)$/i;
const PINNED_BADGE_RE = /已置顶|已置頂|已釘選|置顶评论|置頂留言|釘選留言|pinned comment|pinned/i;

const POST_MENU_RE = /此帖子的操作|此貼文的操作|此贴文的操作|更多选项|更多選項|actions for this post|more options|^更多$|^more$/i;
const EDIT_POST_MENU_RE = /^(?:编辑帖子|編輯貼文|编辑帖文|编辑视频|編輯影片|编辑\s*reels?|编辑说明|编辑描述|编辑内容|edit post|edit video|edit reel|edit description|edit caption)$/i;
const EDIT_POST_LOOSE_RE = /编辑帖子|編輯貼文|编辑帖文|edit post|edit reel|edit video/i;
const SAVE_EDIT_RE = /^(?:保存|儲存|保存更改|儲存變更|完成|save|save changes|done)$/i;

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

async function clickVisibleButtonMatching(page, patternSources, { scopeSelector = '', excludeSelector = '', minY = 0 } = {}) {
  return page.evaluate(({ patternSources, scopeSelector, excludeSelector, minY }) => {
    /*CLICK_MATCHING_BTN*/
    const regexes = patternSources.map(s => new RegExp(s, 'i'));
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return false;
      if (minY && r.top < minY) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const root = scopeSelector ? (document.querySelector(scopeSelector) || document) : document;
    const nodes = [...root.querySelectorAll('button, [role="button"], [role="menuitem"], input[type="submit"]')].filter(isVis);
    for (const re of regexes) {
      for (const el of nodes) {
        if (excludeSelector && el.closest(excludeSelector)) continue;
        if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') continue;
        const txt = String(el.innerText || '').replace(/\s+/g, ' ').trim();
        const aria = String(el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        const label = (re.test(aria) ? aria : re.test(txt) ? txt : '');
        if (!label || label.length > 100) continue;
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        el.click();
        return { clicked: true, text: label, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) };
      }
    }
    return { clicked: false };
  }, { patternSources, scopeSelector, excludeSelector, minY }).catch(() => ({ clicked: false }));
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

async function openPostActionMenu(page) {
  return page.evaluate(({ postMenuReSrc, commentMenuReSrc }) => {
    /*OPEN_POST_MENU*/
    const postRe = new RegExp(postMenuReSrc, 'i');
    const commentRe = new RegExp(commentMenuReSrc, 'i');
    const isVis = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.top < 50) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    };
    const root = document.querySelector('[role="main"]') || document;
    const btns = [...root.querySelectorAll('button, [role="button"]')].filter(isVis);
    const scored = [];
    for (const b of btns) {
      const aria = String(b.getAttribute('aria-label') || '').trim();
      const txt = String(b.innerText || '').trim();
      if (!postRe.test(aria) && !postRe.test(txt)) continue;
      if (commentRe.test(aria) && !/此帖子|此貼文|actions for this post/i.test(aria)) continue;
      const r = b.getBoundingClientRect();
      const score = (/此帖子|此貼文|actions for this post/i.test(aria) ? 100 : 50) - Math.min(40, Math.round(r.top / 40));
      scored.push({ el: b, score, aria: aria || txt, bx: Math.round(r.left + r.width / 2), by: Math.round(r.top + r.height / 2) });
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (!best) return { clicked: false };
    best.el.scrollIntoView({ block: 'center', behavior: 'instant' });
    best.el.click();
    return { clicked: true, label: best.aria, bx: best.bx, by: best.by };
  }, { postMenuReSrc: POST_MENU_RE.source, commentMenuReSrc: COMMENT_MENU_RE.source }).catch(() => ({ clicked: false }));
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

async function locateEditDialogEditor(page) {
  const dialogs = page.locator('[role="dialog"]');
  const dCount = await dialogs.count().catch(() => 0);
  for (let i = dCount - 1; i >= 0; i--) {
    const dialog = dialogs.nth(i);
    if (!(await dialog.isVisible().catch(() => false))) continue;
    const editors = dialog.locator('[role="textbox"][contenteditable="true"], [data-lexical-editor="true"], textarea');
    const eCount = await editors.count().catch(() => 0);
    for (let j = 0; j < eCount; j++) {
      const ed = editors.nth(j);
      if (!(await ed.isVisible().catch(() => false))) continue;
      const aria = String((await ed.getAttribute('aria-label').catch(() => '')) || '');
      if (/搜索|search|写评论|write a comment/i.test(aria)) continue;
      return { dialog, editor: ed };
    }
  }
  return null;
}

function defaultCaptionsMatch(actual, expected) {
  const norm = s => String(s || '').replace(/\r\n/g, '\n').replace(/\u200b/g, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  return norm(actual) === norm(expected);
}

async function editFacebookPostInBrowser({
  page,
  context,
  link,
  newCaption,
  pageEntity,
  account,
  ensurePageIdentity = null,
  identityCookieId = async () => '',
  readLiveMetrics = null,
  captionsMatch = defaultCaptionsMatch,
  task = null,
  step = async () => {},
  logger = null,
  sleep = defaultSleep,
} = {}) {
  const targetCaption = String(newCaption ?? '').replace(/\r\n/g, '\n');
  if (!targetCaption.trim()) throw new Error('改帖文案不能为空。');
  if (!link) throw new Error('缺少要修改的帖文链接。');

  // 1. 确保当前处于目标专页身份（Facebook 要求以发帖专页身份才能编辑专页帖）
  const activeId = String((await identityCookieId(context).catch(() => '')) || '').trim();
  const knownIds = pageKnownIds(pageEntity || {});
  if (pageEntity && typeof ensurePageIdentity === 'function' && (!activeId || !knownIds.includes(activeId))) {
    await step(task, page, `正在切换到专页「${pageEntity.name || pageEntity.id}」身份准备改帖…`);
    const sw = await ensurePageIdentity(page, context, pageEntity, task);
    if (!sw?.verified) {
      throw new Error(`未能切换到专页「${pageEntity.name || pageEntity.id}」身份，无法编辑该专页的帖文。`);
    }
    await sleep(900);
  }

  // 2. 打开目标帖文链接
  await step(task, page, '正在打开目标帖文链接…');
  await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(2200);

  // 3. 改前现场读取互动数据（点赞、评论、分享），作为改帖前基线快照
  let liveMetrics = null;
  if (typeof readLiveMetrics === 'function') {
    await step(task, page, '正在记录改帖前的点赞、评论、分享数据…');
    try { liveMetrics = await readLiveMetrics(page, link); } catch {}
  }

  // 4. 打开帖文「…」操作菜单并点击「编辑帖子」
  await step(task, page, '正在打开帖文操作菜单，寻找「编辑帖子」…');
  const menuClick = await openPostActionMenu(page);
  if (!menuClick.clicked) {
    throw new Error('未在帖文页面找到「…」操作菜单按钮（可能帖文已删除、无权限查看或页面布局变化）。');
  }
  await sleep(900);

  let editClick = await clickEditInPostMenu(page);
  if (!editClick.menuOpen && page.mouse?.click && menuClick.bx > 0) {
    await page.mouse.click(menuClick.bx, menuClick.by).catch(() => {});
    await sleep(900);
    editClick = await clickEditInPostMenu(page);
  }
  if (!editClick.menuOpen) {
    throw new Error('点击「…」后操作菜单未展开，无法进入编辑。');
  }
  if (!editClick.clicked) {
    if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
    throw new Error('帖文菜单中没有「编辑帖子」选项（可能当前账号无该专页编辑权限，或 Facebook 限制了此帖文编辑）。');
  }

  // 5. 等待编辑弹窗与文本框打开
  await step(task, page, '已打开编辑弹窗，正在替换帖文文案…');
  let found = null;
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    found = await locateEditDialogEditor(page);
    if (found) break;
    if (i === 4 && page.mouse?.click && editClick.bx > 0) {
      await page.mouse.click(editClick.bx, editClick.by).catch(() => {});
    }
  }
  if (!found) {
    throw new Error('点击「编辑帖子」后未能定位到编辑弹窗或正文输入框。');
  }

  const { dialog, editor } = found;
  const beforeText = String((await editor.innerText?.().catch(() => '')) || '');

  // 6. 清空旧文案并填入新文案（逐字核对）
  await editor.click?.({ timeout: 5000 }).catch(() => {});
  await sleep(250);
  if (page.keyboard?.press) {
    await page.keyboard.press('Control+a').catch(() => {});
    await sleep(120);
    await page.keyboard.press('Backspace').catch(() => {});
    await sleep(200);
  }
  let matched = false;
  try {
    if (typeof editor.fill === 'function') {
      await editor.fill(targetCaption, { timeout: 25000 });
      await sleep(400);
      matched = captionsMatch(await editor.innerText?.().catch(() => ''), targetCaption);
    }
  } catch {}
  if (!matched) {
    await editor.click?.({ timeout: 4000 }).catch(() => {});
    if (page.keyboard?.press) {
      await page.keyboard.press('Control+a').catch(() => {});
      await sleep(100);
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(200);
    }
    await typeMultilineText(page, targetCaption, editor);
    await sleep(500);
    matched = captionsMatch(await editor.innerText?.().catch(() => ''), targetCaption);
  }
  if (!matched) {
    throw new Error('填入编辑框的文案与目标内容不一致，已停止保存，请检查账号窗口。');
  }

  // 7. 点击「保存 / Save」并等待弹窗关闭确认
  await step(task, page, '文案核对一致，正在点击保存…');
  const saveClick = await clickVisibleButtonMatching(page, [SAVE_EDIT_RE.source], { scopeSelector: '[role="dialog"]' });
  if (!saveClick.clicked) {
    if (captionsMatch(beforeText, targetCaption)) {
      if (page.keyboard?.press) await page.keyboard.press('Escape').catch(() => {});
      return { ok: true, unchanged: true, beforeMetrics: liveMetrics, executedAt: new Date().toISOString(), message: '目标文案与原帖完全一致，无需改动。' };
    }
    throw new Error('未找到可点击的「保存」按钮（可能文案未变化或超限）。');
  }

  // 等待保存完成（编辑弹窗消失）
  let closed = false;
  for (let i = 0; i < 25; i++) {
    await sleep(600);
    const stillOpen = await dialog.isVisible?.().catch(() => false);
    if (!stillOpen) { closed = true; break; }
  }
  if (!closed && page.mouse?.click && saveClick.bx > 0) {
    await page.mouse.click(saveClick.bx, saveClick.by).catch(() => {});
    for (let i = 0; i < 10; i++) {
      await sleep(600);
      if (!(await dialog.isVisible?.().catch(() => false))) { closed = true; break; }
    }
  }
  if (!closed) {
    throw new Error('点击「保存」后编辑弹窗未关闭，未能确认改帖是否保存成功，请检查原帖。');
  }

  await sleep(1000);
  logger?.info?.('自动改帖成功', JSON.stringify({ link, accountId: account?.id || '', captionLen: targetCaption.length }));
  return {
    ok: true,
    beforeMetrics: liveMetrics,
    executedAt: new Date().toISOString(),
    message: '改帖已保存成功',
  };
}

module.exports = {
  COMMENT_BOX_RE,
  PIN_MENU_RE,
  POST_MENU_RE,
  EDIT_POST_MENU_RE,
  SAVE_EDIT_RE,
  sameFacebookPostUrl,
  commentAndPinOnPostInBrowser,
  editFacebookPostInBrowser,
};
