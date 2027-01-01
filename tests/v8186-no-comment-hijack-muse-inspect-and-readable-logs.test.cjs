'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const { explainMuseCallLog } = require(path.join(ROOT, 'src/main/muse-pool.cjs'));
const { parseAgentAction, runMuseAgentLoop } = require(path.join(ROOT, 'src/main/browser-muse-agent.cjs'));
const { editFacebookPostInBrowser } = require(path.join(ROOT, 'src/main/browser-post-actions.cjs'));

test('V8.1.86 版本号为 8.1.86', () => {
  assert.equal(pkg.version, '8.1.86');
});

test('V8.1.86 复现小组帖详情弹窗含「以 XXX 的身份评论」评论框：绝不误填评论框，等待真正编辑帖子弹窗保存', async () => {
  let commentTyped = false;
  let realEditValue = 'Old post text';
  let editDialogOpened = false;
  let editDialogClosed = false;
  let locateCalls = 0;

  // 弹窗 0：小组帖详情弹窗（标题「Тиха светлост испод Острога 的帖子」，底部是「以 ... 的身份评论」评论框！）
  const commentEditor = {
    isVisible: async () => true,
    getAttribute: async (attr) => attr === 'aria-label' ? '以 Тиха светлост испод Острога 的身份评论' : '',
    click: async () => { commentTyped = true; },
    fill: async () => { commentTyped = true; },
    evaluate: async () => ({ isComment: true, reason: 'attr-comment' }),
  };
  const postDetailDialog = {
    isVisible: async () => true,
    evaluate: async (_fn, cfg) => {
      if (cfg && cfg.postViewSrc) return { allowed: false, reason: 'post-detail-modal-not-edit', titles: ['Тиха светлост испод Острога 的帖子'] };
      return true;
    },
    locator: () => ({
      count: async () => 1,
      nth: () => commentEditor,
    }),
  };

  // 弹窗 1：真正的「编辑帖子」弹窗（点击编辑帖子菜单后第 2 次轮询才出现！）
  const realPostEditor = {
    isVisible: async () => !editDialogClosed,
    getAttribute: async (attr) => attr === 'aria-label' ? '编辑帖子正文' : '',
    boundingBox: async () => ({ x: 320, y: 260, width: 360, height: 90 }),
    scrollIntoViewIfNeeded: async () => {},
    evaluate: async (fn, arg) => {
      const s = String(fn);
      if (typeof arg === 'string') return { isComment: false };
      if (s.includes('TEXTAREA') && s.includes('includes')) return false;
      if (s.includes('img[alt]')) return realEditValue;
      return undefined;
    },
    innerText: async () => realEditValue,
  };
  const realEditDialog = {
    isVisible: async () => !editDialogClosed,
    evaluate: async (_fn, cfg) => {
      if (cfg && cfg.editHeadSrc) return { allowed: true, hasEditHeading: true, hasSaveBtn: true };
      return true;
    },
    locator: () => ({
      count: async () => 1,
      nth: () => realPostEditor,
    }),
  };

  const page = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    goto: async () => {},
    mouse: {
      move: async () => {},
      click: async (x, y) => {
        if (x === 540 && y === 620) editDialogClosed = true;
      },
    },
    keyboard: {
      press: async (k) => {
        if (k === 'Backspace') realEditValue = realEditValue.slice(0, -1);
        if (k === 'Control+a') realEditValue = '';
      },
      insertText: async (txt) => { realEditValue += txt; },
      type: async (ch) => { realEditValue += ch; },
    },
    locator: (sel) => {
      if (sel === '[role="dialog"]') {
        locateCalls++;
        // 前两次轮询时，只有「小组帖详情弹窗」在场上；第 3 次起真正的「编辑帖子」弹窗出现！
        const list = (editDialogOpened && locateCalls >= 3) ? [postDetailDialog, realEditDialog] : [postDetailDialog];
        return {
          count: async () => list.length,
          nth: (idx) => list[idx],
        };
      }
      return { count: async () => 0 };
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) {
        return { clicked: true, label: '此帖子的操作', bx: 720, by: 160, totalCandidates: 1, candidateLabels: ['post-menu'] };
      }
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
        editDialogOpened = true;
        return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 680, by: 240, items: ['编辑帖子'] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        editDialogClosed = true;
        return { clicked: true, text: '保存', bx: 540, by: 620 };
      }
      if (src.includes('/*CHECK_EDIT_DIALOG_STATE*/')) {
        return editDialogClosed ? { closed: true, reason: 'verified-caption-on-page' } : { closed: false, hasEditor: true, hasSaveBtn: true };
      }
      return {};
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    newCaption: '✝️⛪🕯️ 正确改到正文',
    pageEntity: { id: '106030242480926', name: 'Test Page' },
    identityCookieId: async () => '106030242480926',
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(commentTyped, false, '绝对禁止把改帖文案输入到底部评论框！');
  assert.equal(realEditValue, '✝️⛪🕯️ 正确改到正文', '必须精准写进真正的「编辑帖子」正文框');
});

test('V8.1.86 Muse 多步代理：安全红线硬拦截往评论框打字并记录大白话中文操作日志', async () => {
  const blocked = parseAgentAction(
    '{"action":"type","markId":9,"text":"__TARGET_TEXT__","reason":"输入文案"}',
    [{ id: 9, role: 'textbox', text: '', aria: '以 Тиха светлост 的身份评论', isEditor: true, isCommentBox: true, enabled: true, cx: 400, cy: 740 }],
    { allowCommentBox: false }
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'blocked-comment-box');

  // 验证日志记录使用通俗中文而非晦涩代码词
  const recorded = [];
  const page = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    screenshot: async () => Buffer.from('jpg'),
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: { press: async () => {}, insertText: async () => {}, type: async () => {} },
    evaluate: async (fn) => {
      const s = String(fn);
      if (s.includes('elementsFromPoint')) return { found: true, isIframe: false, text: '此帖子的操作', aria: '此帖子的操作', href: '' };
      if (s.includes('visibleDialogs')) {
        return {
          url: 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
          vw: 1280,
          vh: 800,
          headings: ['Тиха светлост 的帖子'],
          uiState: { pageType: 'group_post_modal', menuOpen: false, dialogCount: 1, dialogTitle: 'Тиха светлост 的帖子', isPostViewModal: true, hasEditor: false, saveBtnStatus: 'none' },
          candidates: [
            { id: 1, role: 'button', text: '', aria: '此帖子的操作', isEditor: false, isCommentBox: false, enabled: true, inDialog: true, cx: 740, cy: 140, x: 720, y: 120, w: 40, h: 40 },
            { id: 2, role: 'button', text: '赞', aria: '赞', isEditor: false, isCommentBox: false, enabled: true, inDialog: true, cx: 220, cy: 660, x: 200, y: 645, w: 60, h: 30 },
            { id: 3, role: 'button', text: '分享', aria: '分享', isEditor: false, isCommentBox: false, enabled: true, inDialog: true, cx: 420, cy: 660, x: 400, y: 645, w: 60, h: 30 },
            { id: 4, role: 'button', text: '关闭', aria: '关闭', isEditor: false, isCommentBox: false, enabled: true, inDialog: true, cx: 760, cy: 90, x: 745, y: 75, w: 30, h: 30 },
          ],
        };
      }
      if (s.includes('__nexora_som_overlay')) return;
      return { sensitive: false };
    },
  };
  let stepN = 0;
  const ai = {
    hasAssistKey: () => true,
    musePool: { recordCallLog: entry => recorded.push(entry) },
    locateUIElement: async ({ prompt }) => {
      stepN++;
      assert.match(prompt, /小组帖文详情弹窗|严禁碰底部评论框/);
      if (stepN === 1) return { provider: 'muse-pool', model: 'Muse 助手-01号', text: '{"action":"click","markId":1,"reason":"打开右上角三点菜单找编辑帖子"}' };
      return { provider: 'muse-pool', model: 'Muse 助手-01号', text: '{"action":"done","reason":"改帖已完成"}' };
    },
  };

  const out = await runMuseAgentLoop({ page, ai, goal: '编辑帖子正文并保存', maxSteps: 3, sleep: async () => {} });
  assert.equal(out.ok, true);
  assert.ok(recorded.some(r => r.action === 'click' && /已在浏览器中点击按钮/.test(r.summary)));
});

test('V8.1.86 大白话日志翻译器：成功说明操作、失败写明原因和具体解决办法', () => {
  const okClick = explainMuseCallLog({ ok: true, action: 'click', summary: '已在浏览器中点击按钮「编辑帖子」' });
  assert.equal(okClick.ok, true);
  assert.match(okClick.whatDid, /编辑帖子/);

  const timeoutExp = explainMuseCallLog({ ok: false, code: 'timeout', summary: '等待 Muse 网页回复超时（24 秒）。' });
  assert.equal(timeoutExp.ok, false);
  assert.ok(timeoutExp.cause.length > 10);
  assert.match(timeoutExp.solution, /查看窗口|显示 Muse 窗口/);

  const loginExp = explainMuseCallLog({ ok: false, code: 'needs_login', summary: '登录已过期' });
  assert.match(loginExp.cause, /登录/);
  assert.match(loginExp.solution, /打开登录/);

  const echoExp = explainMuseCallLog({ ok: false, code: 'stuck', summary: '受阻停止：中文原因' });
  assert.match(echoExp.cause, /提示词示例/);
  assert.match(echoExp.solution, /清空日志/);

  const blockExp = explainMuseCallLog({ ok: false, code: 'blocked', action: 'blocked', summary: '拦截了向底部评论框打字' });
  assert.match(blockExp.cause, /评论框/);
  assert.match(blockExp.solution, /安全保护|截图/);

  const uiSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/MusePool.jsx'), 'utf8');
  assert.match(uiSrc, /explainCallLogForUser/);
  assert.match(uiSrc, /失败原因：/);
  assert.match(uiSrc, /解决办法：/);
  assert.match(uiSrc, /查看技术详情/);
});
