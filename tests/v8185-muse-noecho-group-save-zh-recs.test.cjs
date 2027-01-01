'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const {
  extractBalancedJsonObjects,
  isTemplateEchoJson,
  pickReplyJsonFromText,
} = require(path.join(ROOT, 'src/main/muse-pool.cjs'));
const {
  parseAgentAction,
  runMuseAgentLoop,
} = require(path.join(ROOT, 'src/main/browser-muse-agent.cjs'));
const {
  editFacebookPostInBrowser,
} = require(path.join(ROOT, 'src/main/browser-post-actions.cjs'));
const {
  normalizeAutoEditConfig,
  parseCaptionEntries,
  previewAutoEditSequence,
  generateManualEditRecommendations,
} = require(path.join(ROOT, 'src/main/auto-edit-rules.cjs'));

test('V8.1.87 版本号为 8.1.87', () => {
  assert.equal(pkg.version, '8.1.87');
});

test('V8.1.87 Muse 回复提取器彻底拒绝提示词回显（中文原因/示例JSON）并精准命中真实决策', () => {
  // 1. 绝不把模板占位词误判为 Muse 回复
  assert.equal(isTemplateEchoJson({ action: 'stuck', reason: '中文原因' }), true);
  assert.equal(isTemplateEchoJson({ action: 'done', reason: '中文简述' }), true);
  assert.equal(isTemplateEchoJson({ action: 'click', reason: '缺少编号' }), true);
  assert.equal(isTemplateEchoJson({ action: 'click', markId: 5, reason: '点击查看成效分析' }), false);

  const echoedBubble = '6) 明确受阻无法完成：{"action":"stuck","reason":"中文原因"}';
  assert.equal(pickReplyJsonFromText(echoedBubble), '');

  // 2. 排除 promptJsonSet 后只保留真实的新回复
  const promptJson = '{"action":"wait","ms":1500,"reason":"加载页面"}';
  const exclude = new Set([promptJson]);
  const realReply = '{"action":"click","markId":14,"reason":"点击编辑帖子菜单"}';
  assert.equal(pickReplyJsonFromText(`${promptJson}\n${realReply}`, exclude), realReply);
  assert.equal(pickReplyJsonFromText(promptJson, exclude), '');

  // 3. parseAgentAction 也拦截回显占位词并支持 key 动作
  const bad = parseAgentAction('{"action":"stuck","reason":"中文原因"}', []);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'prompt-echo-placeholder');

  const keyAct = parseAgentAction('{"action":"key","key":"Escape","reason":"关闭无关弹窗"}', []);
  assert.equal(keyAct.ok, true);
  assert.equal(keyAct.action, 'key');
  assert.equal(keyAct.key, 'Escape');
});

test('V8.1.87 Muse 多步浏览器代理：提示词不含可误解析字面JSON + 纯文字受阻自动看图重试', async () => {
  const seenPrompts = [];
  const seenHasImg = [];
  let clickedSave = false;

  const page = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    screenshot: async () => Buffer.from('fake-jpeg-bytes'),
    mouse: {
      move: async () => {},
      click: async () => { clickedSave = true; },
    },
    keyboard: { press: async () => {}, insertText: async () => {}, type: async () => {} },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('elementsFromPoint')) {
        return { found: true, isIframe: false, text: '保存', aria: '保存', href: '' };
      }
      if (src.includes('visibleDialogs') || src.includes('uiState')) {
        return {
          url: 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
          vw: 1280,
          vh: 800,
          headings: ['编辑帖子'],
          uiState: { menuOpen: false, dialogCount: 1, dialogTitle: '编辑帖子', hasEditor: true, editorPreview: 'Hello', saveBtnStatus: 'enabled' },
          candidates: [
            { id: 1, role: 'textbox', text: 'Hello', aria: '正文', isEditor: true, enabled: true, inDialog: true, cx: 400, cy: 300, x: 200, y: 260, w: 400, h: 80 },
            { id: 2, role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: true, inDialog: true, cx: 420, cy: 520, x: 360, y: 500, w: 120, h: 40 },
            { id: 3, role: 'button', text: '取消', aria: '取消', isEditor: false, enabled: true, inDialog: true, cx: 280, cy: 520, x: 220, y: 500, w: 100, h: 40 },
            { id: 4, role: 'button', text: '公开', aria: '公开', isEditor: false, enabled: true, inDialog: true, cx: 300, cy: 200, x: 260, y: 185, w: 80, h: 30 },
          ],
        };
      }
      if (src.includes('__nexora_som_overlay')) return;
      return { sensitive: false };
    },
  };

  let callIdx = 0;
  const ai = {
    hasAssistKey: () => true,
    locateUIElement: async ({ prompt, imageBase64 }) => {
      callIdx++;
      seenPrompts.push(prompt);
      seenHasImg.push(Boolean(imageBase64));
      if (callIdx === 1) {
        // 第 1 步纯文字模式模拟暂时受阻 -> 代理必须自动补发截图让 Muse 再看图
        return { provider: 'muse-pool', model: 'Muse 助手-01号', text: '{"action":"stuck","reason":"纯文字未看清底部按钮位置"}' };
      }
      if (callIdx === 2) {
        return { provider: 'muse-pool', model: 'Muse 助手-01号', text: '{"action":"click","markId":2,"reason":"看图后确认点击蓝色保存按钮"}' };
      }
      return { provider: 'muse-pool', model: 'Muse 助手-01号', text: '{"action":"done","reason":"保存已完成"}' };
    },
  };

  const res = await runMuseAgentLoop({
    page,
    ai,
    goal: '点击编辑帖子弹窗底部的保存按钮',
    maxSteps: 4,
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(clickedSave, true);
  // 第 1 步纯文字无图，第 2 步自动附带截图看图决策！
  assert.equal(seenHasImg[0], false);
  assert.equal(seenHasImg[1], true);
  // 验证发给 Muse 的提示词中绝不含可被 pickReplyJsonFromText 误命中的示例 JSON！
  for (const p of seenPrompts) {
    assert.equal(pickReplyJsonFromText(p), '');
    const objs = extractBalancedJsonObjects(p);
    assert.equal(objs.some(o => Object.hasOwn(o.parsed, 'action')), false);
  }
});

test('V8.1.87 FB 小组改帖：弹窗标记精准判定关闭 + 菜单回退个人号自动切专页身份重试', async () => {
  let identitySwitches = 0;
  let editorValue = 'Old caption';
  let saveMouseClicks = 0;
  let dialogTaggedClosed = false;

  const mockEditor = {
    isVisible: async () => !dialogTaggedClosed,
    getAttribute: async () => '',
    boundingBox: async () => ({ x: 300, y: 260, width: 320, height: 80 }),
    scrollIntoViewIfNeeded: async () => {},
    evaluate: async (fn) => {
      const s = String(fn);
      if (s.includes('TEXTAREA') && s.includes('tagName') && s.includes('includes')) return false;
      if (s.includes('img[alt]')) return editorValue;
      return undefined;
    },
    innerText: async () => editorValue,
  };

  // 模拟外层小组灯箱 [role="dialog"] 一直可见，但真正打标的编辑弹窗在真实鼠标点击保存后关闭！
  const mockDialog = {
    isVisible: async () => true,
    evaluate: async () => true,
    locator: () => ({
      count: async () => 1,
      nth: () => mockEditor,
    }),
  };

  let menuAttempt = 0;
  const page = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    goto: async () => {},
    mouse: {
      move: async () => {},
      click: async (x, y) => {
        if (x === 520 && y === 620) {
          saveMouseClicks++;
          dialogTaggedClosed = true;
        }
      },
    },
    keyboard: {
      press: async (k) => {
        if (k === 'Backspace') editorValue = editorValue.slice(0, -1);
        if (k === 'Control+a') editorValue = '';
      },
      insertText: async (txt) => { editorValue += txt; },
      type: async (ch) => { editorValue += ch; },
    },
    locator: (sel) => {
      if (sel === '[role="dialog"]') {
        return { count: async () => 1, nth: () => mockDialog };
      }
      return { count: async () => 0 };
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) {
        menuAttempt++;
        return { clicked: true, label: '可对这篇帖子执行的操作', bx: 700, by: 200, totalCandidates: 1, candidateLabels: ['post-menu'] };
      }
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
        if (menuAttempt === 1) {
          // 首次误落回个人号视图，菜单里只有举报选项
          return { menuOpen: true, clicked: false, items: ['收藏帖子', '向小组管理员举报帖子'] };
        }
        return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 680, by: 260, items: ['编辑帖子'] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        return { clicked: true, text: '保存', bx: 520, by: 620 };
      }
      if (src.includes('/*CHECK_EDIT_DIALOG_STATE*/')) {
        if (dialogTaggedClosed) {
          return { closed: true, reason: 'tagged-dialog-gone' };
        }
        return { closed: false, hasEditor: true, hasSaveBtn: true, saveBtnDisabled: false, saveBx: 520, saveBy: 620, errorText: '' };
      }
      return {};
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/groups/966992681214176/posts/1978208900092544/',
    newCaption: 'New Group Caption ✨🔥',
    pageEntity: { id: '106030242480926', name: 'Test Page' },
    ensurePageIdentity: async () => { identitySwitches++; return { verified: true }; },
    identityCookieId: async () => '106030242480926',
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(identitySwitches, 1, '小组菜单出现举报项时应自动重切专页身份并重试');
  assert.equal(saveMouseClicks, 1, 'DOM el.click 未关弹窗时应自动用实时坐标真实鼠标点击保存');
});

test('V8.1.87 文案库中文对照、路线预览中文回显与手动改帖推荐组合', () => {
  // 1. 批量解析外文 || 中文对照 与 Tab 两列粘贴
  const entries = parseCaptionEntries('God bless you today || 愿上帝今天祝福你\nAmen to this\t阿门，认同这句话\nPlain English only');
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], { text: 'God bless you today', zh: '愿上帝今天祝福你' });
  assert.deepEqual(entries[1], { text: 'Amen to this', zh: '阿门，认同这句话' });
  assert.deepEqual(entries[2], { text: 'Plain English only', zh: '' });

  // 2. normalizeAutoEditConfig 保留 zh 字段
  const cfg = normalizeAutoEditConfig({
    offsetsMinutes: [15, 60, 180],
    captionTable: [
      { id: 'c1', text: 'Peace be with you', zh: '愿平安与你同在', label: '祈福', enabled: true },
      { id: 'c2', text: 'Write Amen below', zh: '在评论区写下阿门', label: '互动', enabled: true },
      { id: 'c3', text: 'Share this blessing', zh: '转发这份祝福', label: '分享', enabled: true },
    ],
  });
  assert.equal(cfg.captionTable[0].zh, '愿平安与你同在');

  // 3. 路线预览每轮都带回中文对照
  const preview = previewAutoEditSequence({ rule: cfg, sampleCaption: '', rounds: 3 });
  assert.equal(preview.length, 3);
  assert.ok(preview.every(st => typeof st.captionZh === 'string' && st.captionZh.length > 0), '空白帖从文案库抽选的每一轮预览都应带中文对照');

  // 4. 手动改帖随机推荐组合：4 条不重复，带中文对照
  const recsNoBase = generateManualEditRecommendations({ rule: cfg, currentCaption: '', count: 4 });
  assert.equal(recsNoBase.length, 4);
  assert.equal(new Set(recsNoBase.map(r => r.caption)).size, 4);
  assert.ok(recsNoBase.some(r => r.zh && r.zh.length > 0), '推荐组合应附带中文对照');

  const recsWithBase = generateManualEditRecommendations({ rule: cfg, currentCaption: 'My original post text', count: 4 });
  assert.equal(recsWithBase.length, 4);
  assert.ok(recsWithBase[0].caption.startsWith('My original post text'), '已有正文时首条推荐应保留原正文+随机表情');

  // 5. 前端面板源码校验
  const panelSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/AutoEditPanel.jsx'), 'utf8');
  assert.match(panelSrc, /中文对照/);
  assert.match(panelSrc, /updateCaptionZh/);
  assert.match(panelSrc, /st\.captionZh/);

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/PostEditModal.jsx'), 'utf8');
  assert.match(modalSrc, /随机改帖推荐组合/);
  assert.match(modalSrc, /一键填入/);
  assert.match(modalSrc, /换一批推荐/);
  assert.match(modalSrc, /generateManualEditRecommendations/);
});
