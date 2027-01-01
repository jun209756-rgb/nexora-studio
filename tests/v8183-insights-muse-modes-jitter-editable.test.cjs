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

test('V8.1.88 版本号为 8.1.88', () => {
  assert.equal(pkg.version, '8.1.96');
});

test('V8.1.88 Reels「查看成效分析 -> 帖子成效分析 -> ... -> 编辑帖子 -> /post/edit/ -> 更改/保存」全链路与多语言正则', async () => {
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

test('V8.1.89 保留 Muse 账号池模块独立调用与额度统计，同时改帖默认走纯本地全界面内置引擎', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8183-muse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  let museCalls = 0;
  const musePool = createMusePoolService({
    store,
    askImpl: async () => {
      museCalls++;
      return JSON.stringify({ action: 'click', markId: 1, reason: '独立调用测试' });
    },
  });
  t.after(() => musePool.close());

  await musePool.saveAccount({ name: 'Muse-01', enabled: true });
  store.update('ready muse account', s => {
    s.musePool.enabled = true;
    s.musePool.accounts[0].status = 'ready';
  });

  const ai = new AIService({ store, vault: { getKeys: () => ({}) }, musePool });
  assert.equal(ai.hasAssistKey(), true);
  const directRes = await ai.locateUIElement({ prompt: 'test', purpose: '单元测试' });
  assert.equal(directRes.provider, 'muse-pool');
  assert.equal(museCalls, 1);
  const snap = musePool.getSnapshot();
  assert.equal(snap.summary.todayCalls, 1);
  assert.equal(snap.summary.todaySuccess, 1);
});

test('V8.1.88 5 种路线模式 + 每条帖文随机浮动次数与时间 + 手动编辑路线按编辑结果执行 + 距离上次时间窗口推迟', async t => {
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

test('V8.1.88 界面与源码校验：改帖总览缩略图字段、路线模式、逐轮编辑按钮、时间窗口推迟、Muse 后台保活', () => {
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
