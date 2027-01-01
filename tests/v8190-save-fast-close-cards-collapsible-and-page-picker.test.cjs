'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const actions = require('../src/main/browser-post-actions.cjs');
const summary = require('../src/main/post-edit-summary.cjs');

test('V8.1.90 版本号与源码完整性校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.98');
  assert.equal(lock.version, '8.1.98');
  assert.equal(lock.packages[''].version, '8.1.98');
});

test('V8.1.90 修复改帖保存后卡死 60 秒：纯表情 ☦️☦️ 保存回到 Reels 剧场后立即识别已关闭，绝不触发激活重试与误按键盘', async () => {
  const steps = [];
  const keyPresses = [];
  const mouseClicks = [];
  let saved = false;
  let editorText = 'Old long Serbian caption';

  const mockEditor = {
    isVisible: async () => !saved,
    getAttribute: async () => '',
    evaluate: async (fn, arg) => {
      if (saved) {
        // 模拟真实 Playwright：若代码在保存后误调已卸载的 editor.evaluate，挂起 10 秒暴露 bug
        return new Promise(resolve => setTimeout(() => resolve(null), 10000));
      }
      const src = String(fn);
      if (src.includes('TEXTAREA') && src.includes('INPUT') && src.includes('includes')) return false;
      if (src.includes('hasEmojiImg')) return editorText;
      if (src.includes('execCommand')) { editorText = ''; return; }
      return undefined;
    },
    innerText: async () => editorText,
    boundingBox: async () => (saved ? null : { x: 400, y: 300, width: 320, height: 120 }),
    click: async () => {},
  };

  const mockDialog = {
    // 模拟 Reels 剧场本身仍是可见的 [role="dialog"]！
    isVisible: async () => true,
    locator: () => ({
      count: async () => (saved ? 0 : 1),
      nth: () => mockEditor,
      first: () => mockEditor,
    }),
  };

  const mockPage = {
    url: () => 'https://www.facebook.com/reel/29828552266765703/',
    goto: async () => {},
    keyboard: {
      press: async k => {
        keyPresses.push(k);
        if (k === 'Backspace' || k === 'Delete') editorText = '';
      },
      insertText: async t => { editorText += t; },
      type: async t => { editorText += t; },
    },
    mouse: {
      move: async () => {},
      click: async (x, y) => { mouseClicks.push([x, y]); },
    },
    locator: selector => {
      if (String(selector).includes('dialog')) {
        return {
          count: async () => 1,
          nth: () => mockDialog,
          first: () => mockDialog,
        };
      }
      return {
        count: async () => (saved ? 0 : 1),
        nth: () => mockEditor,
        first: () => mockEditor,
      };
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('DISMISS_FB_OBSTRUCTIONS')) return { clicked: false };
      if (src.includes('OPEN_POST_MENU')) return { clicked: true, bx: 699, by: 777, label: '更多选项', totalCandidates: 1 };
      if (src.includes('CLICK_EDIT_POST_MENU')) return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 500, by: 400, items: ['编辑帖子'] };
      if (src.includes('FIND_EDIT_DIALOG_INDEX')) {
        return { found: true, kind: 'dialog', index: 0, tagged: false, heading: '编辑帖子' };
      }
      if (src.includes('CLICK_MATCHING_BTN')) {
        if (arg?.patternSources?.some(p => /保存|save|更改/i.test(p))) {
          saved = true;
          return { clicked: true, text: '保存', bx: 520, by: 620 };
        }
        return { clicked: false };
      }
      if (src.includes('SCROLL_REVEAL_SAVE')) return true;
      if (src.includes('CHECK_EDIT_DIALOG_STATE')) {
        // 模拟 Reels 保存后回到剧场：editors=[], saveBtn=null, 无 errorText，但 dialog.isVisible() 仍为 true！
        if (saved) {
          return { closed: true, reason: 'edit-controls-gone' };
        }
        return { closed: false, hasEditor: true, hasSaveBtn: true, saveBx: 520, saveBy: 620, errorText: '' };
      }
      return { clicked: false };
    },
  };

  const t0 = Date.now();
  const res = await actions.editFacebookPostInBrowser({
    page: mockPage,
    context: { cookies: async () => [] },
    link: 'https://www.facebook.com/reel/29828552266765703/',
    newCaption: '☦️☦️',
    step: async (_t, _p, msg) => { steps.push(msg); },
    sleep: async () => {},
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.ok, true);
  assert.equal(res.resolvedCaption, '☦️☦️');
  assert.ok(elapsed < 1500, `保存后应立刻完成，不得挂起 60 秒（实际 ${elapsed}ms）`);
  assert.ok(
    !steps.some(s => s.includes('保存后编辑框仍在')),
    `不应再出现假提示「保存后编辑框仍在」：${steps.join(' | ')}`
  );
  assert.ok(!keyPresses.includes('End'), '保存关闭后绝不应在 Reels 播放器里误按 End 键切到下一条视频');
});

test('V8.1.90 源码保护：checkEditDialogState 在编辑器与保存按钮均消失时立刻判定已关闭，且 editor.evaluate 全程带短超时', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/browser-post-actions.cjs'), 'utf8');
  assert.ok(src.includes('async function withShortTimeout('), '必须内置短超时保护函数防止已卸载 locator 卡死 30s');
  assert.ok(src.includes("reason: 'edit-controls-gone'"), '编辑框与保存按钮都消失时必须立刻返回 closed: true');
  assert.ok(src.includes("reason: 'returned-to-post-viewer'"), '返回 Reels/帖子详情页（查看成效分析/速推）时立刻判定已关闭');
  assert.ok(src.includes("reason: 'editor-detached'"), '原 editor 不可见且无保存按钮时立刻判定已关闭');
  assert.ok(src.includes('bodyHasEmojiAlt'), '校验页面正文时兼容 Facebook 表情 <img alt>');
  assert.ok(src.includes('lastState?.hasSaveBtn && page.mouse?.click'), '阶段 2 仅在保存按钮仍存在时才点击，绝不盲点失效坐标');
});

test('V8.1.90 静默采集 Reels 登录态检测：支持识别 Reels 剧场已登录顶部栏与创作者按钮，同时保留无登录引导校验', () => {
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(
    browserSrc.includes("if (!loggedInSurface && !isQrOrLoginSurface && /\\/(?:reel|reels|videos?|watch|posts|permalink|groups|photo)\\b/i.test(url))"),
    'inspectLogin 必须兼容 Reels/视频/单帖剧场页面的已登录态识别'
  );
  assert.ok(browserSrc.includes('hasLoginCta'), '必须排除存在登录按钮/登录表单的未登录访客页面');
  assert.ok(browserSrc.includes('[role="banner"] [aria-label*="通知"]') && browserSrc.includes('查看成效分析'), '识别已登录顶部栏与创作者操作按钮');
});

test('V8.1.90 统一从左到右逐轮改帖卡片 computeUnifiedEditCards：已改轮次含阶段净增 + 待改轮次含具体稳定预览与中文对照', () => {
  const record = {
    id: 'rec_1',
    published: '2027-01-01T10:00:00.000Z',
    captured: '2027-01-01T11:30:00.000Z',
    likes: 49,
    comments: 21,
    shares: 3,
    views: 800,
    currentCaption: 'Ostavite komentar i besplatno proučavajte Božju reč. 🌈',
  };
  const autoCfg = {
    enabled: true,
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '👉 https://example.com',
    emojiMinCount: 2,
    emojiMaxCount: 3,
    captionTable: [
      { id: 'c1', text: 'Sveti Nikola, moli se za nas!', zh: '圣尼古拉，请为我们祈祷！', enabled: true },
    ],
    emojiTable: [
      { id: 'e1', emoji: '✝️', enabled: true },
      { id: 'e2', emoji: '🙏', enabled: true },
      { id: 'e3', emoji: '🕊️', enabled: true },
    ],
  };
  const edits = [
    // 故意乱序输入，验证按时间从左到右排序（第1次已改 → 第2次已改 → 第3次待改 → 第4次待改）
    {
      id: 'ed_4',
      recordId: 'rec_1',
      status: 'scheduled',
      editKind: 'auto_rule',
      mode: 'scheduled',
      scheduledAt: '2027-01-01T14:00:00.000Z',
      roundIndex: 4,
      totalRounds: 4,
      ruleSnapshot: autoCfg,
    },
    {
      id: 'ed_1',
      recordId: 'rec_1',
      status: 'succeeded',
      executedAt: '2027-01-01T10:15:00.000Z',
      beforeMetrics: { likes: 12, comments: 2, shares: 1, views: 100 },
      newCaption: 'Ostavite komentar i besplatno proučavajte Božju reč. 🌈✨',
    },
    {
      id: 'ed_3',
      recordId: 'rec_1',
      status: 'scheduled',
      editKind: 'auto_rule',
      mode: 'scheduled',
      scheduledAt: '2027-01-01T12:00:00.000Z',
      roundIndex: 3,
      totalRounds: 4,
      fixedCaption: 'Sveti Nikola, moli se za nas! ✝️',
      ruleSnapshot: autoCfg,
    },
    {
      id: 'ed_2',
      recordId: 'rec_1',
      status: 'succeeded',
      executedAt: '2027-01-01T10:50:00.000Z',
      beforeMetrics: { likes: 25, comments: 9, shares: 2, views: 350 },
      newCaption: 'Ostavite komentar i besplatno proučavajte Božju reč. 🌈✨💖',
    },
  ];

  const firstRun = summary.computeUnifiedEditCards(record, edits, autoCfg);
  const secondRun = summary.computeUnifiedEditCards(record, edits, autoCfg);

  assert.equal(firstRun.cards.length, 4);
  assert.deepEqual(firstRun.cards.map(c => c.editId), ['ed_1', 'ed_2', 'ed_3', 'ed_4'], '卡片必须按时间严格从左到右排列');
  assert.equal(firstRun.counts.succeeded, 2);
  assert.equal(firstRun.counts.scheduled, 2);

  // 第 1 次已改：距发帖 15 分钟，阶段净增 = 第2次改前 - 第1次改前
  assert.equal(firstRun.cards[0].seq, 1);
  assert.match(firstRun.cards[0].intervalLabel, /距发帖 15 分钟/);
  assert.equal(firstRun.cards[0].rt.stageDelta.likes, 13);
  assert.equal(firstRun.cards[0].rt.stageDelta.comments, 7);

  // 第 2 次已改：距第1次间隔 35 分钟，阶段净增 = 当前最新 - 第2次改前
  assert.equal(firstRun.cards[1].seq, 2);
  assert.match(firstRun.cards[1].connectorLabel, /隔 35 分钟/);
  assert.equal(firstRun.cards[1].rt.stageDelta.likes, 24);
  assert.equal(firstRun.cards[1].rt.stageDelta.comments, 12);

  // 第 3 次待改（固定文案）：展示固定文案 + 匹配中文对照
  assert.equal(firstRun.cards[2].previewSource, 'fixed');
  assert.equal(firstRun.cards[2].previewCaption, 'Sveti Nikola, moli se za nas! ✝️');
  assert.equal(firstRun.cards[2].previewZh, '圣尼古拉，请为我们祈祷！');

  // 第 4 次待改（自动随机规则）：必须生成具体预览内容，且多次调用结果 100% 稳定不闪烁，并附带达标提示
  assert.equal(firstRun.cards[3].previewSource, 'auto_preview');
  assert.ok(firstRun.cards[3].previewCaption.length > 0, '待改自动轮次应生成具体预览文案');
  assert.equal(firstRun.cards[3].previewCaption, secondRun.cards[3].previewCaption, '确定性随机预览不可随每秒倒计时闪烁');
  assert.match(firstRun.cards[3].previewThresholdHint, /10,000/);
});

test('V8.1.90 界面改造回归：移除改帖总览侧栏 + 采集面板可折叠 + 发布记录与专页排帖全部换装 SmartPageSelect 且零原生 date 输入', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/App.jsx'), 'utf8');
  assert.ok(!appSrc.includes("['edit-overview','edit','改帖总览']"), '侧栏已移除改帖总览');
  assert.ok(!appSrc.includes("case'edit-overview':"), '路由已移除 edit-overview');

  const panelSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/AutoEditPanel.jsx'), 'utf8');
  assert.ok(!panelSrc.includes('改帖总览'), '自动改帖控制台已移除改帖总览按钮');
  assert.ok(panelSrc.includes('🔇 静默改帖'), '静默改帖独立开关保留在自动改帖控制台');

  const insightsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Insights.jsx'), 'utf8');
  assert.ok(insightsSrc.includes('nexora-collect-console-open-v1'), '采集面板折叠状态持久化');
  assert.ok(insightsSrc.includes('收起采集面板') && insightsSrc.includes('展开采集设置'), '采集面板支持一键展开与隐藏');
  assert.ok(insightsSrc.includes('<SmartPageSelect') && insightsSrc.includes('ariaLabel="筛选发布记录专页"'), '发布记录与采集已换用现代可搜索 SmartPageSelect');
  assert.ok(insightsSrc.includes('指定发帖日期') && insightsSrc.includes('<DatePicker'), '发布记录支持指定发帖日期且使用自定义 DatePicker');
  assert.ok(!insightsSrc.includes('type="date"'), '绝不使用原生 input[type="date"]');

  const pubSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(pubSrc.includes('<SmartPageSelect') && pubSrc.includes('ariaLabel="筛选排帖专页"'), '专页排帖已换用现代可搜索 SmartPageSelect');
  assert.ok(pubSrc.includes('nexora-schedule-filter-v1'), '专页排帖支持持久化所选专页');

  const gsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/GroupSelect.jsx'), 'utf8');
  assert.ok(gsSrc.includes('export function SmartPageSelect(') && gsSrc.includes('快速搜索专页'), 'GroupSelect 提供带快速搜索与计数徽章的 SmartPageSelect');

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/PostEditModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('pe-cards-chain') && modalSrc.includes('computeUnifiedEditCards'), '帖文下方已升级为从左到右横向逐轮卡片');
  assert.ok(modalSrc.includes('预计改为（随机预览，点编辑可改）') && modalSrc.includes('填入本轮预览文案'), '待改卡片支持具体预览与内联编辑');
});
