'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { AIService } = require('../src/main/ai.cjs');
const { createMusePoolService } = require('../src/main/muse-pool.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const {
  INSIGHTS_BTN_RE,
  EDIT_POST_MENU_RE,
  SAVE_EDIT_RE,
  editFacebookPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');
const {
  generateFrontLoadedRoute,
  buildRouteStepsForPost,
  normalizeAutoEditConfig,
  checkGrowthDefer,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
} = require('../src/main/auto-edit-rules.cjs');

test('V8.1.86 版本号为 8.1.86', () => {
  assert.equal(pkg.version, '8.1.86');
});

test('V8.1.86 Reels「查看成效分析 -> 帖子成效分析 -> ... -> 编辑帖子 -> /post/edit/ -> 更改/保存」全链路与多语言正则', async () => {
  // 多语言（简/繁/英/俄/塞/日/韩等）正则校验
  for (const txt of ['查看成效分析', '查看洞察報告', '檢視洞察報告', 'See insights', 'View insights', 'Посмотреть статистику', 'Prikaži uvide']) {
    assert.ok(INSIGHTS_BTN_RE.test(txt), `INSIGHTS_BTN_RE 应识别「${txt}」`);
  }
  for (const txt of ['编辑帖子', '編輯貼文', 'Edit post', 'Edit Reel', 'Редактировать публикацию', 'Izmeni objavu', '投稿を編集', '게시물 수정']) {
    assert.ok(EDIT_POST_MENU_RE.test(txt), `EDIT_POST_MENU_RE 应识别「${txt}」`);
  }
  for (const txt of ['保存', '儲存', '更改', '變更', 'Save', 'Save changes', 'Сохранить', 'Sačuvaj', '저장']) {
    assert.ok(SAVE_EDIT_RE.test(txt), `SAVE_EDIT_RE 应识别「${txt}」`);
  }

  // 端到端模拟截图 1 -> 2 -> 3：点击查看成效分析 -> 读取浏览量 12800 -> 点 ... -> 点編輯貼文 -> /post/edit/ 改文案点更改
  let stage = 'reel'; // 'reel' -> 'insights' -> 'post_edit' -> 'done'
  let editorText = '原始长文案';
  let clickedInsights = false;
  let clickedEditInInsights = false;
  let clickedSave = false;

  const editor = {
    isVisible: async () => stage === 'post_edit',
    getAttribute: async name => (name === 'aria-placeholder' ? '描述一下你的 Reels...' : ''),
    click: async () => {},
    innerText: async () => editorText,
    evaluate: async fn => (String(fn).includes('hasEmojiImg') ? editorText : false),
  };

  const page = {
    url: () => (stage === 'post_edit'
      ? 'https://www.facebook.com/post/edit/?story_id=Uzpf123'
      : stage === 'insights'
        ? 'https://www.facebook.com/insights/post/123'
        : 'https://www.facebook.com/reel/29828552266765703/'),
    goto: async () => {},
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => 0, nth: () => editor };
      return { count: async () => (stage === 'post_edit' ? 1 : 0), nth: () => editor };
    },
    keyboard: {
      press: async key => { if (key === 'Backspace') editorText = ''; },
      insertText: async txt => { editorText += txt; },
      type: async ch => { editorText += ch; },
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        const pats = (arg?.patternSources || []).join(' ');
        if (stage === 'reel' && pats.includes('查看成效分析')) {
          clickedInsights = true;
          stage = 'insights';
          return { clicked: true, text: '查看成效分析', bx: 900, by: 120 };
        }
        if (stage === 'post_edit' && pats.includes('更改')) {
          clickedSave = true;
          stage = 'done';
          return { clicked: true, text: '更改', bx: 200, by: 700 };
        }
        return { clicked: false };
      }
      if (src.includes('/*READ_INSIGHTS_VIEWS*/')) return 12800;
      if (src.includes('/*OPEN_POST_MENU*/') && stage === 'insights') return { clicked: true, bx: 310, by: 140, totalCandidates: 1 };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/') && stage === 'insights') {
        clickedEditInInsights = true;
        stage = 'post_edit';
        return { menuOpen: true, clicked: true, text: '編輯貼文', bx: 350, by: 280, items: ['收藏影片', '編輯貼文'] };
      }
      return { clicked: false };
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/reel/29828552266765703/',
    newCaption: '✝️✝️',
    readLiveMetrics: async () => ({ likes: 92, comments: 24, shares: 4, views: null }),
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(clickedInsights, true);
  assert.equal(clickedEditInInsights, true);
  assert.equal(clickedSave, true);
  assert.equal(editorText, '✝️✝️');
  assert.equal(res.beforeMetrics?.views, 12800, '从帖子成效分析页应顺手补齐 Reels 真实浏览量');
});

test('V8.1.86 启用 Muse 免费账号池后，改帖优先真正调用 Muse 自主看页面并计入额度统计', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8183-muse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  let museStep = 0;
  let museCalls = 0;
  const musePool = createMusePoolService({
    store,
    askImpl: async () => {
      museCalls++;
      museStep++;
      if (museStep === 1) return JSON.stringify({ action: 'click', markId: 1, reason: '点击查看成效分析' });
      if (museStep === 2) return JSON.stringify({ action: 'type', markId: 2, text: '__TARGET_TEXT__', replace: true, reason: '填入目标文案' });
      if (museStep === 3) return JSON.stringify({ action: 'click', markId: 3, reason: '点击保存按钮' });
      return JSON.stringify({ action: 'done', reason: '已完成保存' });
    },
  });
  t.after(() => musePool.close());

  await musePool.saveAccount({ name: 'Muse-01', enabled: true });
  store.update('ready muse account', s => {
    s.musePool.enabled = true;
    s.musePool.assistEdit = true;
    s.musePool.museAgentFirst = true;
    s.musePool.accounts[0].status = 'ready';
  });

  const ai = new AIService({ store, vault: { getKeys: () => ({}) }, musePool });
  assert.equal(ai.hasAssistKey(), true);

  let uiState = 'reel';
  let typedVal = '';
  const page = {
    url: () => (uiState === 'post_edit' ? 'https://www.facebook.com/post/edit/?story_id=1' : 'https://www.facebook.com/reel/999/'),
    goto: async () => {},
    locator: () => ({ count: async () => 0 }),
    mouse: {
      move: async () => {},
      click: async (_x, _y) => {
        if (uiState === 'reel') uiState = 'post_edit';
        else if (uiState === 'post_edit' && typedVal) uiState = 'done';
      },
    },
    keyboard: {
      press: async () => {},
      insertText: async txt => { typedVal += txt; },
      type: async () => {},
    },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('__nexora_som_overlay')) {
        return {
          url: page.url(),
          vw: 1280,
          vh: 800,
          headings: [uiState === 'post_edit' ? '编辑 Reels' : 'Reels'],
          candidates: [
            { id: 1, tag: 'a', role: 'a', text: '查看成效分析', aria: '查看成效分析', isEditor: false, enabled: true, cx: 900, cy: 120, x: 840, y: 100, w: 120, h: 36 },
            { id: 2, tag: 'div', role: 'textbox', text: '', aria: '描述一下你的 Reels...', isEditor: true, enabled: true, cx: 220, cy: 260, x: 40, y: 200, w: 360, h: 100 },
            { id: 3, tag: 'button', role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: true, cx: 220, cy: 700, x: 40, y: 680, w: 360, h: 40 },
          ],
        };
      }
      if (src.includes('elementFromPoint')) return { safe: true, text: '安全按钮', aria: '' };
      return { sensitive: false };
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/reel/999/',
    newCaption: 'Muse 自主改帖成功 ✨',
    ai,
    store,
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.viaMuseAgent, true, '启用 Muse 后应由 Muse 真正接管浏览器完成改帖');
  assert.equal(typedVal, 'Muse 自主改帖成功 ✨');
  assert.ok(museCalls >= 3, `Muse 应实际被调用执行多步操作，实际 ${museCalls} 次`);
  const snap = musePool.getSnapshot();
  assert.ok(snap.summary.todayCalls >= 3 && snap.summary.todaySuccess >= 3, 'Muse 免费账号池统计应实时记录调用次数与成功次数');
});

test('V8.1.86 5 种路线模式 + 每条帖文随机浮动次数与时间 + 手动编辑路线按编辑结果执行 + 距离上次时间窗口推迟', async t => {
  // 1) 5 种模式均可精准生成对应轮次
  for (const pace of ['balanced', 'random', 'even', 'back_fast', 'wave']) {
    const r = generateFrontLoadedRoute({ rounds: 15, pace, totalMinutes: 1440, jitter: true });
    assert.equal(r.length, 15, `模式 ${pace} 应生成 15 个递增时间点`);
    for (let i = 1; i < r.length; i++) assert.ok(r[i] > r[i - 1]);
  }

  // 2) 每条帖文独立随机上下浮动次数（设 30 次 ±20% -> 24~36）与时间，绝不所有帖文一模一样
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8183-jitter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  store.update('seed 8 records', s => {
    s.pages.push({ id: '806798102507266', name: '专页1' });
    for (let i = 1; i <= 8; i++) {
      s.posts.push({ id: `post_${i}`, foreign: `测试视频文案 ${i}`, zh: `中文说明 ${i}` });
      s.records.push({ id: `rec_${i}`, post: `post_${i}`, page: '806798102507266', target: '@page', link: `https://www.facebook.com/reel/1000${i}/`, published: new Date().toISOString(), history: [] });
    }
  });
  const sched = createPostEditScheduler({
    store,
    browser: { enqueue: () => {}, editPost: () => ({ taskId: 't' }), listTasks: () => [] },
    autoTick: false,
  });
  t.after(() => sched.close());

  const resMulti = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1', 'rec_2', 'rec_3', 'rec_4', 'rec_5', 'rec_6', 'rec_7', 'rec_8'],
    configOverride: { routeRounds: 30, routePace: 'balanced', routeTotalMinutes: 2880, perPostRandomize: true, roundsJitterPct: 20 },
  });
  const countsByRec = new Map();
  const sigsByRec = new Map();
  for (const item of resMulti.items) {
    countsByRec.set(item.recordId, (countsByRec.get(item.recordId) || 0) + 1);
    const arr = sigsByRec.get(item.recordId) || [];
    arr.push(item.offsetMinutes);
    sigsByRec.set(item.recordId, arr);
  }
  const uniqueCounts = new Set(countsByRec.values());
  const uniqueSigs = new Set([...sigsByRec.values()].map(a => a.join(',')));
  assert.ok(uniqueCounts.size >= 2, `8 条帖文设 30 次 ±20% 浮动，各帖次数不应全相同，实际分布：${[...countsByRec.values()].join(',')}`);
  assert.ok(uniqueSigs.size >= 6, '每条帖文的改帖时间路线应独立随机，不应机械一致');
  for (const c of countsByRec.values()) assert.ok(c >= 24 && c <= 36, `次数应在 24~36 范围内，实际 ${c}`);

  // 3) 手动编辑路线预览步骤 -> 排程与执行严格按用户编辑后的时间与文案执行！
  const editedCfg = normalizeAutoEditConfig({
    offsetsMinutes: [25, 120],
    customRouteSteps: [
      { offsetMinutes: 25, caption: '我手动编辑的第1轮文案 ✨', locked: true },
      { offsetMinutes: 120, caption: '我手动编辑的第2轮文案 🔥', locked: true },
    ],
  });
  const customSteps = buildRouteStepsForPost(editedCfg);
  assert.equal(customSteps.length, 2);
  assert.equal(customSteps[0].offsetMinutes, 25);
  assert.equal(customSteps[0].caption, '我手动编辑的第1轮文案 ✨');
  const preview = previewAutoEditSequence({ rule: editedCfg, sampleCaption: '' });
  assert.equal(preview[0].nextCaption, '我手动编辑的第1轮文案 ✨');
  assert.equal(preview[0].isCustomEdited, true);
  const customDecision = evaluateAutoEditDecision({
    rule: editedCfg,
    liveMetrics: { views: 100, likes: 5 },
    fixedCaption: '我手动编辑的第1轮文案 ✨',
  });
  assert.equal(customDecision.action, 'custom_route_caption');
  assert.equal(customDecision.nextCaption, '我手动编辑的第1轮文案 ✨');

  // 4) 距离上次改帖时间窗口推迟（60 分钟内点赞 >= 20 -> 推迟 90 分钟）
  const winRule = normalizeAutoEditConfig({
    deferOnGrowthEnabled: true,
    deferWindowMinutes: 60,
    deferGrowthMetric: 'likes',
    deferGrowthDelta: 20,
    deferDelayMinutes: 90,
  });
  const nowMs = Date.parse('2027-01-01T10:00:00.000Z');
  // 40 分钟前改过，新增 +25 赞（<= 60 分钟且 >= 20）-> 推迟
  assert.equal(checkGrowthDefer(winRule, {
    liveMetrics: { likes: 45 },
    lastBaselineMetrics: { likes: 20 },
    lastBaselineAt: new Date(nowMs - 40 * 60000).toISOString(),
    nowMs,
  }).shouldDefer, true);
  // 120 分钟前改过，新增 +50 赞（折合每 60 分钟 +25 >= 20）-> 推迟
  assert.equal(checkGrowthDefer(winRule, {
    liveMetrics: { likes: 70 },
    lastBaselineMetrics: { likes: 20 },
    lastBaselineAt: new Date(nowMs - 120 * 60000).toISOString(),
    nowMs,
  }).shouldDefer, true);
  // 300 分钟前改过，只新增 +25 赞（折合每 60 分钟仅 +5 < 20）-> 不推迟，正常改
  assert.equal(checkGrowthDefer(winRule, {
    liveMetrics: { likes: 45 },
    lastBaselineMetrics: { likes: 20 },
    lastBaselineAt: new Date(nowMs - 300 * 60000).toISOString(),
    nowMs,
  }).shouldDefer, false);
});

test('V8.1.86 界面与源码校验：改帖总览缩略图字段、路线模式、逐轮编辑按钮、时间窗口推迟、Muse 后台保活', () => {
  const overviewSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'EditOverview.jsx'), 'utf8');
  assert.ok(overviewSrc.includes('r.thumbMedia || c.thumbMedia'), '改帖总览必须读取 thumbMedia 显示真实缩略图');

  const panelSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'AutoEditPanel.jsx'), 'utf8');
  assert.ok(panelSrc.includes('aria-label="改帖路线模式"'));
  assert.ok(panelSrc.includes('每条帖文独立随机上下浮动次数与时间'));
  assert.ok(panelSrc.includes('saveEditPreviewStep') && panelSrc.includes('保存本轮'));
  assert.ok(panelSrc.includes('aria-label="距离上次改帖时间窗口（分钟）"'));

  const museSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'muse-pool.cjs'), 'utf8');
  assert.ok(museSrc.includes('backgroundThrottling: false'), '后台 Muse 沙盒窗口必须关闭节流确保实时响应');
  assert.ok(museSrc.includes('museAgentFirst'));
});
