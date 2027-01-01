'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const pkg = require('../package.json');
const { validateState, defaultState } = require('../src/main/domain.cjs');
const {
  ROUTE_PACES,
  CAPTION_STRATEGIES,
  parseCaptionLines,
  generateFrontLoadedRoute,
  defaultAutoEditConfig,
  normalizeAutoEditConfig,
  buildSmartRandomCaption,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
} = require('../src/main/auto-edit-rules.cjs');
const { parseAgentAction, runMuseAgentLoop } = require('../src/main/browser-muse-agent.cjs');
const { editFacebookPostInBrowser, commentAndPinOnPostInBrowser } = require('../src/main/browser-post-actions.cjs');
const { normalizePostEdit } = require('../src/main/post-edit-summary.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');

function makeSeededRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test('V8.1.86 版本号为 8.1.86', () => {
  assert.equal(pkg.version, '8.1.86');
});

test('V8.1.86 先密后疏路线生成器：前期密集、后期稀疏、严格递增且覆盖多种节奏与次数', () => {
  const frontLoadedPaces = Object.keys(ROUTE_PACES).filter(k => (ROUTE_PACES[k]?.mode || 'front_fast') === 'front_fast');
  for (const pace of frontLoadedPaces) {
    for (const rounds of [3, 6, 8, 10]) {
      const route = generateFrontLoadedRoute({ rounds, pace, totalHours: 24, jitter: true, rng: makeSeededRng(100 + rounds) });
      assert.ok(route.length >= Math.min(rounds, 3), `${pace}/${rounds} 应生成多个节点`);
      for (let i = 1; i < route.length; i++) {
        assert.ok(route[i] > route[i - 1], `${pace}/${rounds} 必须严格递增: ${JSON.stringify(route)}`);
      }
      assert.ok(route[0] <= 35, `${pace}/${rounds} 首轮应较快开始，实际 ${route[0]}m`);
      const gaps = route.slice(1).map((m, idx) => m - route[idx]);
      assert.ok(gaps[gaps.length - 1] >= gaps[0], `${pace}/${rounds} 末段间隔(${gaps[gaps.length - 1]})应大于等于首段间隔(${gaps[0]}): ${JSON.stringify(route)}`);
      const half = Math.max(1, Math.floor(gaps.length / 2));
      const earlyAvg = gaps.slice(0, half).reduce((a, b) => a + b, 0) / half;
      const lateAvg = gaps.slice(-half).reduce((a, b) => a + b, 0) / half;
      assert.ok(lateAvg > earlyAvg, `${pace}/${rounds} 后半段平均间隔(${lateAvg})应大于前半段(${earlyAvg})`);
    }
  }
});

test('V8.1.86 文案+表情智能组合：无正文采用「文案+符号组合」，已有正文严格保留原正文仅追加符号，达标自动挂引导语', () => {
  const captions = parseCaptionLines('愿你今天被温柔以待\n每一份坚持都会发光\n愿你今天被温柔以待\n\n');
  assert.deepEqual(captions, ['愿你今天被温柔以待', '每一份坚持都会发光']);

  const cfg = normalizeAutoEditConfig({
    enabled: true,
    captionStrategy: 'smart',
    captionTable: captions,
    emojiMinCount: 3,
    emojiMaxCount: 5,
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '更多精彩请看：https://example.com/go',
    stopAfterThreshold: true,
  });
  assert.equal(cfg.captionTable.length, 2);
  assert.ok(Object.hasOwn(CAPTION_STRATEGIES, cfg.captionStrategy));

  // 1) 无正文（如空白 Reels 描述框）-> 文案 + 3~5 表情组合
  const emptyRes = evaluateAutoEditDecision({
    rule: cfg,
    liveMetrics: { views: 320 },
    baseCaption: '',
    currentCaption: '',
    rng: makeSeededRng(7),
  });
  assert.equal(emptyRes.action, 'caption_emoji_combo');
  assert.equal(emptyRes.reachedThreshold, false);
  assert.ok(captions.some(c => emptyRes.nextCaption.startsWith(c)), `应包含文案表正文，实际：${emptyRes.nextCaption}`);
  assert.ok(emptyRes.emojiDelta >= 3 && emptyRes.emojiDelta <= 5);

  // 2) 已有自己写好的正文 -> 严格保留原正文，仅追加/微调 3~5 表情，绝不替换成文案表里的内容！
  const ownCaption = '这是我原本在帖文库写好的独家说明文案';
  const ownRes = evaluateAutoEditDecision({
    rule: cfg,
    liveMetrics: { views: 880 },
    baseCaption: ownCaption,
    currentCaption: ownCaption,
    rng: makeSeededRng(9),
  });
  assert.equal(ownRes.action, 'emoji_adjust');
  assert.ok(ownRes.nextCaption.startsWith(ownCaption), `必须保留原正文，实际：${ownRes.nextCaption}`);
  assert.ok(!captions.some(c => ownRes.nextCaption.includes(c)), '已有正文时不能用文案池覆盖原正文');
  assert.ok(ownRes.emojiDelta >= 3 && ownRes.emojiDelta <= 5);

  // 3) 观看量达标 -> 自动添加带链接引导语并停止后续轮次
  const hitRes = evaluateAutoEditDecision({
    rule: cfg,
    liveMetrics: { views: 12500 },
    baseCaption: ownCaption,
    currentCaption: ownRes.nextCaption,
    rng: makeSeededRng(11),
  });
  assert.equal(hitRes.action, 'promo_cta');
  assert.equal(hitRes.reachedThreshold, true);
  assert.equal(hitRes.stopRemaining, true);
  assert.ok(hitRes.nextCaption.includes(ownCaption));
  assert.ok(hitRes.nextCaption.includes('https://example.com/go'));

  // 4) 预览函数正常输出多轮（含达标预览）
  const preview = previewAutoEditSequence({ rule: cfg, sampleCaption: '', rounds: 3 });
  assert.equal(preview.length, 4);
  assert.equal(preview[0].action, 'caption_emoji_combo');
  assert.equal(preview[3].action, 'promo_cta');
});

test('V8.1.86 主进程与渲染层 auto-edit-rules 逻辑保持一致', async () => {
  const mjsUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'auto-edit-rules.mjs')).href;
  const esm = await import(mjsUrl);
  const cjsRoute = generateFrontLoadedRoute({ rounds: 6, pace: 'balanced', totalHours: 24, jitter: false });
  const esmRoute = esm.generateFrontLoadedRoute({ rounds: 6, pace: 'balanced', totalHours: 24, jitter: false });
  assert.deepEqual(esmRoute, cjsRoute);

  const opts = {
    baseCaption: '',
    currentCaption: '',
    captionTable: [{ id: 'c1', text: '保持热爱，奔赴下一场山海', enabled: true }],
    captionStrategy: 'smart',
    minCount: 3,
    maxCount: 5,
  };
  const r1 = buildSmartRandomCaption({ ...opts, rng: makeSeededRng(123) });
  const r2 = esm.buildSmartRandomCaption({ ...opts, rng: makeSeededRng(123) });
  assert.equal(r2.nextCaption, r1.nextCaption);
  assert.equal(r2.action, r1.action);
});

test('V8.1.86 Muse 自主代理红线校验：拦截移至垃圾箱/私密文件夹/删除/速推/禁用项及非编辑器输入', () => {
  const candidates = [
    { id: 1, role: 'menuitem', text: '编辑帖子', aria: '编辑帖子', isEditor: false, enabled: true, cx: 400, cy: 260 },
    { id: 2, role: 'menuitem', text: '移至垃圾箱', aria: '', isEditor: false, enabled: true, cx: 400, cy: 520 },
    { id: 3, role: 'menuitem', text: '移至私密文件夹', aria: '', isEditor: false, enabled: true, cx: 400, cy: 480 },
    { id: 4, role: 'button', text: '速推帖子', aria: '', isEditor: false, enabled: true, cx: 400, cy: 600 },
    { id: 5, role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: false, cx: 220, cy: 740 },
    { id: 6, role: 'textbox', text: '', aria: '描述一下你的 Reels...', isEditor: true, enabled: true, cx: 220, cy: 220 },
  ];

  assert.equal(parseAgentAction('{"action":"click","markId":1,"reason":"点编辑帖子"}', candidates).ok, true);
  assert.equal(parseAgentAction('{"action":"click","markId":2,"reason":"点垃圾箱"}', candidates).ok, false);
  assert.equal(parseAgentAction('{"action":"click","markId":3,"reason":"点私密文件夹"}', candidates).ok, false);
  assert.equal(parseAgentAction('{"action":"click","markId":4,"reason":"点速推"}', candidates).ok, false);
  assert.equal(parseAgentAction('{"action":"click","markId":5,"reason":"点灰掉的保存"}', candidates).ok, false);
  assert.equal(parseAgentAction('{"action":"type","markId":1,"text":"__TARGET_TEXT__"}', candidates).ok, false);
  const typeOk = parseAgentAction('{"action":"type","markId":6,"text":"__TARGET_TEXT__","replace":true}', candidates);
  assert.equal(typeOk.ok, true);
  assert.equal(typeOk.action, 'type');
  assert.equal(typeOk.text, '__TARGET_TEXT__');
});

test('V8.1.86 Muse 自主代理端到端：敏感页硬拦截 + 多步自主点击/本地精确输入/红线拦截/验收完成', async () => {
  // 1) 登录敏感页直接拦截，绝不调用 AI
  let calledOnLogin = 0;
  const loginPage = {
    url: () => 'https://www.facebook.com/login/?next=1',
    evaluate: async () => ({ sensitive: true, kind: 'login', reason: 'password-input' }),
  };
  const blockedRes = await runMuseAgentLoop({
    page: loginPage,
    ai: { hasAssistKey: () => true, locateUIElement: async () => { calledOnLogin++; return { text: '{}' }; } },
    goal: '编辑帖子',
    sleep: async () => {},
  });
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.reason, 'sensitive-page-blocked');
  assert.equal(calledOnLogin, 0);

  // 2) 多步自主操作闭环：点「编辑帖子」-> 误选「移至垃圾箱」被拦 -> 填入 __TARGET_TEXT__ -> 点「保存」-> verifyDone 通过
  let phase = 'post';
  let typedText = '';
  const clickedCoords = [];
  const mockPage = {
    url: () => phase === 'edit' ? 'https://www.facebook.com/post/edit/?story_id=999' : 'https://www.facebook.com/reel/999/',
    screenshot: async () => Buffer.from('fake-jpeg'),
    mouse: {
      move: async () => {},
      click: async (x, y) => {
        clickedCoords.push([x, y]);
        if (phase === 'post' && x === 520 && y === 310) phase = 'edit';
        else if (phase === 'edit' && x === 220 && y === 740) phase = 'saved';
      },
    },
    keyboard: {
      press: async () => {},
      insertText: async t => { typedText += t; },
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      // isSensitiveBrowserPage
      if (src.includes('approvals_code')) return { sensitive: false, kind: '', reason: '' };
      // inspectPointSafety
      if (src.includes('elementsFromPoint')) {
        if (arg?.x === 520 && arg?.y === 520) return { found: true, isIframe: false, text: '移至垃圾箱', aria: '' };
        if (arg?.x === 520 && arg?.y === 310) return { found: true, isIframe: false, text: '编辑帖子', aria: '编辑帖子' };
        if (arg?.x === 220 && arg?.y === 740) return { found: true, isIframe: false, text: '保存', aria: '保存' };
        return { found: true, isIframe: false, text: '按钮', aria: '' };
      }
      // scanAgentObservation
      if (src.includes('data-lexical-editor')) {
        if (phase === 'post') {
          return {
            url: mockPage.url(),
            vw: 1280,
            vh: 800,
            headings: ['帖子'],
            candidates: [
              { id: 1, tag: 'div', role: 'menuitem', text: '编辑帖子', aria: '编辑帖子', isEditor: false, enabled: true, cx: 520, cy: 310, x: 460, y: 295, w: 120, h: 30 },
              { id: 2, tag: 'div', role: 'menuitem', text: '移至垃圾箱', aria: '', isEditor: false, enabled: true, cx: 520, cy: 520, x: 460, y: 505, w: 120, h: 30 },
            ],
          };
        }
        return {
          url: mockPage.url(),
          vw: 1280,
          vh: 800,
          headings: ['编辑 Reels'],
          candidates: [
            { id: 1, tag: 'div', role: 'textbox', text: '', aria: '描述一下你的 Reels...', isEditor: true, enabled: true, cx: 220, cy: 230, x: 40, y: 180, w: 360, h: 100 },
            { id: 2, tag: 'div', role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: typedText.length > 0, cx: 220, cy: 740, x: 40, y: 720, w: 360, h: 40 },
          ],
        };
      }
      return null;
    },
  };

  let aiStep = 0;
  const aiScript = [
    '{"action":"click","markId":2,"reason":"误选垃圾箱测试红线"}',
    '{"action":"click","markId":1,"reason":"点击编辑帖子"}',
    '{"action":"type","markId":1,"text":"__TARGET_TEXT__","replace":true,"reason":"填写目标文案"}',
    '{"action":"click","markId":2,"reason":"点击底部保存"}',
    '{"action":"done","reason":"保存完成"}',
  ];
  const loopRes = await runMuseAgentLoop({
    page: mockPage,
    ai: {
      hasAssistKey: () => true,
      locateUIElement: async () => ({ text: aiScript[aiStep++] || '{"action":"done"}', provider: 'muse-pool', model: 'muse-web' }),
    },
    goal: '打开编辑 Reels 页面填入文案并保存',
    targetText: '测试精准本地注入文案 ✨🔥❤️',
    maxSteps: 7,
    verifyDone: async () => phase === 'saved',
    sleep: async () => {},
  });

  assert.equal(loopRes.ok, true);
  assert.equal(typedText, '测试精准本地注入文案 ✨🔥❤️');
  assert.ok(!clickedCoords.some(([x, y]) => x === 520 && y === 520), '严禁真正点击到移至垃圾箱坐标');
  assert.equal(phase, 'saved');
});

test('V8.1.86 原生适配截图中的整页 /post/edit/?story_id=... 编辑 Reels：空占位符触发「文案+表情组合」并保存成功', async () => {
  let curUrl = 'https://www.facebook.com/reel/1884770059371237/';
  let editorText = '描述一下你的 Reels...'; // Lexical 占位文本应被当作空正文！
  let saveClicked = false;
  let receivedLiveEditorText = 'UNSET';

  const makeEditorLocator = () => ({
    count: async () => (curUrl.includes('/post/edit/') ? 1 : 0),
    nth: () => ({
      isVisible: async () => curUrl.includes('/post/edit/'),
      getAttribute: async name => (name === 'aria-placeholder' ? '描述一下你的 Reels...' : ''),
      innerText: async () => editorText,
      click: async () => {},
      fill: async val => { editorText = val; },
    }),
  });

  const mockPage = {
    url: () => curUrl,
    goto: async u => { curUrl = u; },
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => 0 };
      return makeEditorLocator();
    },
    keyboard: {
      press: async () => {},
      insertText: async t => { editorText = (editorText === '描述一下你的 Reels...' ? '' : editorText) + t; },
    },
    mouse: { click: async () => {}, move: async () => {} },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) {
        return { clicked: true, label: '此 Reels 的操作', bx: 890, by: 120, totalCandidates: 1, candidateLabels: ['此 Reels 的操作'] };
      }
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
        curUrl = 'https://www.facebook.com/post/edit/?story_id=UzpfSTYxNTk3NjQzMjQ3';
        return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 580, by: 460, items: ['置顶帖子', '编辑帖子', '移至垃圾箱'] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/') && Array.isArray(arg?.patternSources)) {
        // 底部保存按钮：只有填入正文后才启用并跳转离开 /post/edit/
        if (editorText && editorText !== '描述一下你的 Reels...') {
          saveClicked = true;
          curUrl = 'https://www.facebook.com/reel/1884770059371237/';
          return { clicked: true, text: '保存', bx: 220, by: 760 };
        }
        return { clicked: false };
      }
      return {};
    },
  };

  const rule = normalizeAutoEditConfig({
    enabled: true,
    captionStrategy: 'smart',
    captionTable: ['点亮你的一天，记得分享给重要的人'],
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '点击主页链接领福利 https://example.com',
  });

  const res = await editFacebookPostInBrowser({
    page: mockPage,
    context: {},
    link: 'https://www.facebook.com/reel/1884770059371237/',
    resolveCaption: async ({ liveMetrics, liveEditorText }) => {
      if (liveEditorText !== undefined) receivedLiveEditorText = liveEditorText;
      const d = evaluateAutoEditDecision({
        rule,
        liveMetrics,
        baseCaption: liveEditorText ?? '',
        currentCaption: liveEditorText ?? '',
        rng: makeSeededRng(55),
      });
      return { nextCaption: d.nextCaption, decision: d };
    },
    readLiveMetrics: async () => ({ views: 1200, likes: 35, comments: 4, shares: 1 }),
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(receivedLiveEditorText, '', '占位提示词「描述一下你的 Reels...」应被识别为空正文');
  assert.equal(saveClicked, true);
  assert.equal(res.autoDecision.action, 'caption_emoji_combo');
  assert.ok(res.resolvedCaption.startsWith('点亮你的一天，记得分享给重要的人'), `应触发文案+表情组合，实际：${res.resolvedCaption}`);
});

test('V8.1.86 常规 DOM 找不到菜单/评论框时，改帖与置顶留言自动切到 Muse 多步自主代理完成', async () => {
  // 1) 改帖兜底
  let editPhase = 'post';
  let editedText = '';
  const editPage = {
    url: () => editPhase === 'done' ? 'https://www.facebook.com/reel/777/' : 'https://www.facebook.com/post/edit/?story_id=777',
    goto: async () => {},
    locator: () => ({ count: async () => 0 }),
    screenshot: async () => Buffer.from('img'),
    mouse: {
      move: async () => {},
      click: async (x, y) => { if (x === 220 && y === 740) editPhase = 'done'; },
    },
    keyboard: { press: async () => {}, insertText: async t => { editedText += t; } },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: false, totalCandidates: 0, sampleButtons: [] };
      if (src.includes('approvals_code')) return { sensitive: false };
      if (src.includes('elementsFromPoint')) return { found: true, isIframe: false, text: '保存', aria: '保存' };
      if (src.includes('data-lexical-editor')) {
        return {
          url: editPage.url(),
          vw: 1280,
          vh: 800,
          headings: ['编辑 Reels'],
          candidates: [
            { id: 1, tag: 'div', role: 'textbox', text: '', aria: '描述一下你的 Reels...', isEditor: true, enabled: true, cx: 220, cy: 220, x: 40, y: 180, w: 360, h: 90 },
            { id: 2, tag: 'div', role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: true, cx: 220, cy: 740, x: 40, y: 720, w: 360, h: 40 },
          ],
        };
      }
      return {};
    },
  };
  let s1 = 0;
  const editAiSteps = [
    '{"action":"type","markId":1,"text":"__TARGET_TEXT__","reason":"输入文案"}',
    '{"action":"click","markId":2,"reason":"点保存"}',
    '{"action":"done","reason":"完成"}',
  ];
  const editRes = await editFacebookPostInBrowser({
    page: editPage,
    context: {},
    link: 'https://www.facebook.com/reel/777/',
    newCaption: 'Muse 自主改帖成功 ✨🔥',
    ai: { hasAssistKey: () => true, locateUIElement: async () => ({ text: editAiSteps[s1++] || '{"action":"done"}', provider: 'muse-pool' }) },
    sleep: async () => {},
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.viaMuseAgent, true);
  assert.equal(editedText, 'Muse 自主改帖成功 ✨🔥');

  // 2) 置顶留言兜底
  let commentedText = '';
  const pinPage = {
    url: () => 'https://www.facebook.com/reel/777/',
    goto: async () => {},
    screenshot: async () => Buffer.from('img'),
    mouse: { move: async () => {}, click: async () => {}, wheel: async () => {} },
    keyboard: { press: async () => {}, insertText: async t => { commentedText += t; } },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('/*FIND_COMMENT_BOX*/')) return { found: false };
      if (src.includes('/*CLICK_MATCHING_BTN*/')) return { clicked: false };
      if (src.includes('approvals_code')) return { sensitive: false };
      if (src.includes('elementsFromPoint')) return { found: true, isIframe: false, text: '置顶评论', aria: '' };
      if (src.includes('data-lexical-editor')) {
        return {
          url: pinPage.url(),
          vw: 1280,
          vh: 800,
          headings: ['评论'],
          candidates: [
            { id: 1, tag: 'div', role: 'textbox', text: '', aria: '写评论', isEditor: true, enabled: true, cx: 400, cy: 600, x: 300, y: 580, w: 200, h: 40 },
            { id: 2, tag: 'div', role: 'menuitem', text: '置顶评论', aria: '置顶评论', isEditor: false, enabled: true, cx: 460, cy: 520, x: 400, y: 500, w: 120, h: 36 },
          ],
        };
      }
      return {};
    },
  };
  let s2 = 0;
  const pinAiSteps = [
    '{"action":"type","markId":1,"text":"__TARGET_TEXT__","reason":"输入置顶留言"}',
    '{"action":"click","markId":2,"reason":"点置顶评论"}',
    '{"action":"done","reason":"完成置顶"}',
  ];
  const pinRes = await commentAndPinOnPostInBrowser({
    page: pinPage,
    link: 'https://www.facebook.com/reel/777/',
    commentText: '请看简介链接',
    initialDelayMs: 0,
    ai: { hasAssistKey: () => true, locateUIElement: async () => ({ text: pinAiSteps[s2++] || '{"action":"done"}', provider: 'muse-pool' }) },
    sleep: async () => {},
  });
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.viaMuseAgent, true);
  assert.equal(pinRes.pinned, true);
  assert.equal(commentedText, '请看简介链接');
});

test('V8.1.86 旧库平滑迁移 + ruleSnapshot 保留文案表与节奏 + caption_emoji_combo 持久化', () => {
  const legacy = defaultState();
  legacy.postEdits = [
    { id: 'pedit_1', recordId: 'rec_1', mode: 'auto', triggeredAction: 'caption_emoji_combo', status: 'succeeded' },
  ];
  legacy.autoEditConfig = { enabled: true, offsetsMinutes: [60, 180] };
  assert.doesNotThrow(() => validateState(legacy));
  assert.equal(legacy.autoEditConfig.captionStrategy, 'smart');
  assert.equal(legacy.autoEditConfig.routePace, 'balanced');
  assert.deepEqual(legacy.autoEditConfig.captionTable, []);
  assert.equal(normalizePostEdit(legacy.postEdits[0]).triggeredAction, 'caption_emoji_combo');

  const state = {
    ...defaultState(),
    accounts: [{ id: 'acc_1', name: 'A1' }],
    pages: [{ id: 'pg_1', name: 'P1', accountId: 'acc_1' }],
    records: [{ id: 'rec_1', page: 'pg_1', link: 'https://www.facebook.com/reel/123/', published: new Date().toISOString() }],
    postEdits: [],
    autoEditConfig: {
      ...defaultAutoEditConfig(),
      enabled: true,
      routePace: 'aggressive',
      captionStrategy: 'smart',
      captionTable: [{ id: 'cap_1', text: '测试文案 A', enabled: true }],
      offsetsMinutes: [10, 45, 180],
    },
  };
  const fakeStore = {
    read: () => state,
    update: (_label, mut) => { mut(state); },
  };
  const sched = createPostEditScheduler({ store: fakeStore, browser: { enqueue: () => {} }, autoTick: false });
  const out = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1'],
    rule: state.autoEditConfig,
  });
  sched.close();
  assert.equal(out.created, 3);
  assert.equal(state.postEdits.length, 3);
  assert.equal(state.postEdits[0].ruleSnapshot.routePace, 'aggressive');
  assert.equal(state.postEdits[0].ruleSnapshot.captionTable.length, 1);
  assert.equal(state.postEdits[0].ruleSnapshot.captionStrategy, 'smart');
});
