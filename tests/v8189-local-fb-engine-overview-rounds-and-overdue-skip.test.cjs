'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const {
  POST_MENU_RE,
  INSIGHTS_BTN_RE,
  EDIT_POST_MENU_RE,
  SAVE_EDIT_RE,
  MBS_SAVE_EDIT_RE,
  SAFE_PROTECTED_DIALOG_RE,
  SAFE_HARMLESS_PROMO_RE,
  SAFE_COOKIE_ACCEPT_RE,
  SAFE_DISMISS_BTN_RE,
  classifyFacebookPostLayout,
  dismissFacebookObstructions,
  editFacebookPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');

const {
  SELECTORS,
  CREATE_ENTRY_TEXT,
  scanCreateEntry,
  extractMetrics,
} = require('../src/main/browser-selectors.cjs');

const {
  EDIT_STATUS_LABELS,
  normalizePostEdit,
  formatIntervalDuration,
  formatIntervalCompact,
  computeEditRoundTimeline,
  summarizeRecordEditGrowth,
} = require('../src/main/post-edit-summary.cjs');

const {
  defaultAutoEditConfig,
  normalizeAutoEditConfig,
} = require('../src/main/auto-edit-rules.cjs');

const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { defaultMusePoolState, normalizeMusePoolState } = require('../src/main/muse-pool.cjs');

test('V8.1.89 版本号与 Muse 账号池默认下线回归校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.90');
  assert.equal(lock.version, '8.1.90');
  assert.equal(lock.packages[''].version, '8.1.90');

  assert.equal(defaultMusePoolState().enabled, false);
  assert.equal(defaultMusePoolState().museAgentFirst, false);
  assert.equal(normalizeMusePoolState({}).museAgentFirst, false);

  const appSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/App.jsx'), 'utf8');
  assert.ok(!appSrc.includes("['muse-pool'"), '侧边栏已移除 Muse 免费账号池入口');
  assert.ok(!appSrc.includes('MusePoolView'), 'App.jsx 不再引入 MusePoolView');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('new AIService({store,vault,musePool:null})'), '主进程不再把 Muse 账号池挂入日常发帖/改帖调用链');
  assert.ok(!mainSrc.includes('musePool?.isEnabled?.())musePool.startAllEnabled()'), '主进程启动时不再自动预热 Muse 网页会话');
  assert.ok(!mainSrc.includes('mp.mcpEnabled===true)museMcp.start('), '主进程启动时不再自动拉起 Muse MCP 隧道');

  const actionsSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser-post-actions.cjs'), 'utf8');
  assert.ok(!actionsSrc.includes('shouldRunMuseFirst'), '改帖模块完全移除 Muse-first 抢占分支，优先 100% 纯本地引擎');
  assert.ok(!actionsSrc.includes('runMuseAgentLoop'), '改帖与置顶留言模块完全走纯本地确定性引擎');
});

test('V8.1.89 纯本地全界面 Facebook 引擎：布局分类 + 14+ 语言覆盖 + 弹窗安全边界', () => {
  // 1. 布局识别覆盖 Reels / 小组 / 照片灯箱 / 视频 Watch / MBS / 整页编辑
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/reel/123456789/').isReel, true);
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/groups/999/posts/888/').isGroupPost, true);
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/photo/?fbid=777&set=a.1').isPhotoTheater, true);
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/watch/?v=666555444').isVideoWatch, true);
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/page/videos/666555444/').isVideoWatch, true);
  assert.equal(classifyFacebookPostLayout('https://www.facebook.com/post/edit/?id=1').isPostEditPage, true);
  assert.equal(classifyFacebookPostLayout('https://business.facebook.com/latest/posts/reels/?asset_id=1').isMbs, true);

  // 2. 14+ 多语言精准匹配（简中/繁中/英/塞拉丁/塞西里尔/俄/西/法/德/葡/意/印尼/越/泰/日/韩）
  for (const s of ['此帖子的操作', '此貼文的操作', 'Actions for this post', 'Radnje za ovu objavu', 'Действия для этой публикации', 'Acciones para esta publicación', 'Actions pour cette publication', 'Aktionen für diesen Beitrag', 'この投稿のアクション', '이 게시물에 대한 작업']) {
    assert.ok(POST_MENU_RE.test(s), `POST_MENU_RE 应匹配: ${s}`);
  }
  for (const s of ['查看成效分析', '檢視洞察報告', 'See insights', 'Посмотреть статистику', 'Prikaži uvide', 'Ver estadísticas', 'Voir les statistiques', 'Insights ansehen', 'インサイトを見る', '인사이트 보기']) {
    assert.ok(INSIGHTS_BTN_RE.test(s), `INSIGHTS_BTN_RE 应匹配: ${s}`);
  }
  for (const s of ['编辑帖子', '編輯貼文', '编辑 Reel', 'Edit post', 'Edit reel', 'Измени објаву', 'Редактировать публикацию', 'Editar publicación', 'Modifier la publication', 'Beitrag bearbeiten', 'Editar publicação', 'Chỉnh sửa bài viết', 'แก้ไขโพสต์', '投稿を編集', '게시물 수정']) {
    assert.ok(EDIT_POST_MENU_RE.test(s), `EDIT_POST_MENU_RE 应匹配: ${s}`);
  }
  for (const s of ['保存', '儲存', '更改', '完成编辑', 'Save', 'Save changes', 'Done editing', 'Сохранить', 'Sačuvaj', 'Guardar', 'Enregistrer', 'Speichern', 'Salvar', 'Simpan', 'Lưu', 'บันทึก', '保存する', '저장']) {
    assert.ok(SAVE_EDIT_RE.test(s), `SAVE_EDIT_RE 应匹配: ${s}`);
    assert.ok(MBS_SAVE_EDIT_RE.test(s), `MBS_SAVE_EDIT_RE 应匹配: ${s}`);
  }
  for (const s of ['Create post', '创建帖子', 'Создать публикацию', 'Crear publicación', 'Créer une publication', 'Beitrag erstellen', '投稿を作成', '게시물 만들기']) {
    assert.ok(SELECTORS.createNames.test(s), `createNames 应匹配: ${s}`);
    assert.ok(CREATE_ENTRY_TEXT.test(s), `CREATE_ENTRY_TEXT 应匹配: ${s}`);
  }
  assert.equal(extractMetrics(['12.5K views']).views, 12500);
  assert.equal(extractMetrics(['3.2万次播放']).views, 32000);
  assert.equal(extractMetrics(['1,200 vues']).views, 1200);
  assert.equal(extractMetrics(['540 Aufrufe']).views, 540);

  // CREATE_ENTRY_TEXT 与 scanCreateEntry 内部正则必须完全一致
  const scanSrc = scanCreateEntry.toString();
  assert.ok(scanSrc.includes(CREATE_ENTRY_TEXT.source), 'scanCreateEntry 与 CREATE_ENTRY_TEXT 保持同源一致');

  // 3. 安全弹窗清理红线验证：保护编辑框/登录/删除/帖文详情，放行 Cookie 同意与功能提示
  assert.ok(SAFE_PROTECTED_DIALOG_RE.test('编辑帖子'));
  assert.ok(SAFE_PROTECTED_DIALOG_RE.test('双重验证 checkpoint'));
  assert.ok(SAFE_PROTECTED_DIALOG_RE.test('确定要删除这条帖子吗'));
  assert.ok(SAFE_HARMLESS_PROMO_RE.test('体验全新功能 What\'s new'));
  assert.ok(SAFE_COOKIE_ACCEPT_RE.test('Allow all cookies') && SAFE_COOKIE_ACCEPT_RE.test('允许所有 Cookie'));
  assert.ok(!SAFE_COOKIE_ACCEPT_RE.test('Decline optional cookies'), '绝不匹配拒绝 Cookie 按钮');
  assert.ok(SAFE_DISMISS_BTN_RE.test('稍后再说') && SAFE_DISMISS_BTN_RE.test('Not now'));
});

test('V8.1.89 改帖全程纯本地优先：即使存在模拟 Muse 账号池也绝不抢先调用 Muse', async () => {
  let museAsked = 0;
  let editorVal = 'Old caption';
  let dialogOpen = true;
  let curUrl = 'https://www.facebook.com/reel/1712820130381141/';
  const fakeEditor = {
    isVisible: async () => dialogOpen,
    getAttribute: async name => (name === 'aria-label' ? '描述一下你的 Reels...' : ''),
    evaluate: async (fn, arg) => {
      const s = String(fn);
      if (s.includes('TEXTAREA')) return false;
      if (s.includes('hasEmojiImg')) return editorVal;
      if (s.includes('focus')) return true;
      return { isComment: false };
    },
    innerText: async () => editorVal,
    fill: async v => { editorVal = v; },
    click: async () => {},
    boundingBox: async () => ({ x: 100, y: 200, width: 300, height: 80 }),
  };
  const page = {
    url: () => curUrl,
    goto: async u => { curUrl = u; },
    mouse: { click: async () => {}, move: async () => {} },
    keyboard: {
      press: async key => { if (key === 'Backspace' || key === 'Delete') editorVal = ''; },
      insertText: async t => { editorVal += t; },
      type: async t => { editorVal += t; },
    },
    locator: sel => ({
      count: async () => (sel === '[role="dialog"]' ? 0 : (curUrl.includes('/post/edit/') ? 1 : 0)),
      nth: () => fakeEditor,
    }),
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('DISMISS_FB_OBSTRUCTIONS')) return { clicked: false };
      if (src.includes('CLICK_MATCHING_BTN')) {
        if (arg?.patternSources?.some(p => p.includes('查看成效分析'))) {
          curUrl = 'https://www.facebook.com/reel/1712820130381141/insights/';
          return { clicked: true, text: '查看成效分析', bx: 900, by: 200 };
        }
        if (arg?.patternSources?.some(p => p.includes('保存'))) {
          curUrl = 'https://www.facebook.com/reel/1712820130381141/';
          dialogOpen = false;
          return { clicked: true, text: '更改', bx: 240, by: 760 };
        }
        return { clicked: false };
      }
      if (src.includes('READ_INSIGHTS_VIEWS')) return 8420;
      if (src.includes('OPEN_POST_MENU')) return { clicked: true, label: 'svg-dots-icon', bx: 260, by: 160, totalCandidates: 1 };
      if (src.includes('CLICK_EDIT_POST_MENU')) {
        curUrl = 'https://www.facebook.com/post/edit/?id=1712820130381141';
        return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 260, by: 210, items: ['编辑帖子'] };
      }
      if (src.includes('SCROLL_REVEAL_SAVE')) return true;
      return {};
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/reel/1712820130381141/',
    newCaption: 'Pure local updated caption ✨🔥',
    pageEntity: { id: 'p1', name: 'Test Page' },
    identityCookieId: async () => 'p1',
    readLiveMetrics: async () => ({ likes: 20, comments: 5, shares: 2, views: null }),
    ai: {
      hasAssistKey: () => true,
      musePool: {
        hasAvailableAccount: () => true,
        ask: async () => { museAsked++; return { text: '{}' }; },
      },
    },
    store: { read: () => ({ musePool: { enabled: true, assistEdit: true, museAgentFirst: true } }) },
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(museAsked, 0, '即使历史库开着 musePool，改帖也必须 100% 走本地内置引擎，0 次调用 Muse');
  assert.equal(res.resolvedCaption, 'Pure local updated caption ✨🔥');
  assert.equal(res.beforeMetrics.views, 8420, '走查看成效分析路径时自动顺手补抓浏览量');
});

test('V8.1.89 逐轮改帖间隔与阶段净增长时间轴（第1次 vs 第2次 vs 当前最新）精确计算', () => {
  assert.equal(formatIntervalDuration(35 * 60000), '35 分钟');
  assert.equal(formatIntervalDuration(80 * 60000), '1 小时 20 分');
  assert.equal(formatIntervalDuration(180 * 60000), '3 小时');
  assert.equal(formatIntervalDuration((24 + 5) * 3600000), '1 天 5 小时');
  assert.equal(formatIntervalCompact(80 * 60000), '1h20m');

  const record = {
    id: 'rec_1',
    published: '2026-12-31T10:00:00.000Z',
    captured: '2026-12-31T14:55:00.000Z',
    views: 6800,
    likes: 421,
    comments: 143,
    shares: 21,
  };
  const edits = [
    normalizePostEdit({
      id: 'ed_2',
      recordId: 'rec_1',
      status: 'succeeded',
      executedAt: '2026-12-31T11:55:00.000Z',
      beforeMetrics: { views: 1800, likes: 48, comments: 10, shares: 4 },
      newCaption: 'Round 2 ✨🔥',
    }),
    normalizePostEdit({
      id: 'ed_1',
      recordId: 'rec_1',
      status: 'succeeded',
      executedAt: '2026-12-31T10:35:00.000Z',
      beforeMetrics: { views: 500, likes: 12, comments: 2, shares: 1 },
      newCaption: 'Round 1 ✨',
    }),
    normalizePostEdit({
      id: 'ed_3',
      recordId: 'rec_1',
      status: 'skipped',
      triggeredAction: 'overdue_skip',
      executedAt: '2026-12-31T13:30:00.000Z',
    }),
  ];

  assert.equal(EDIT_STATUS_LABELS.skipped, '已跳过');
  assert.equal(edits[2].triggeredAction, 'overdue_skip');

  const timeline = computeEditRoundTimeline(record, edits);
  assert.equal(timeline.length, 2);

  // 第 1 次：10:35（距发帖 35 分钟），阶段 10:35 -> 11:55（第 2 次改前，历时 1 小时 20 分）
  assert.equal(timeline[0].seq, 1);
  assert.equal(timeline[0].editId, 'ed_1');
  assert.equal(timeline[0].intervalLabel, '距发帖 35 分钟');
  assert.equal(timeline[0].endLabel, '第 2 次改前');
  assert.equal(timeline[0].windowLabel, '1 小时 20 分');
  assert.deepEqual(timeline[0].stageDelta, { views: 1300, likes: 36, comments: 8, shares: 3 });
  assert.deepEqual(timeline[0].cumDeltaToNow, { views: 6300, likes: 409, comments: 141, shares: 20 });

  // 第 2 次：11:55（距第 1 次间隔 1 小时 20 分），阶段 11:55 -> 当前最新 14:55（历时 3 小时）
  assert.equal(timeline[1].seq, 2);
  assert.equal(timeline[1].editId, 'ed_2');
  assert.equal(timeline[1].intervalLabel, '距第 1 次间隔 1 小时 20 分');
  assert.equal(timeline[1].endLabel, '当前最新');
  assert.equal(timeline[1].windowLabel, '3 小时');
  assert.deepEqual(timeline[1].stageDelta, { views: 5000, likes: 373, comments: 133, shares: 17 });
  assert.equal(timeline[1].isLatest, true);

  const summary = summarizeRecordEditGrowth(record, edits);
  assert.equal(summary.succeededCount, 2);
  assert.equal(summary.skippedCount, 1);
  assert.equal(summary.overdueSkippedCount, 1);
  assert.equal(summary.roundTimeline.length, 2);
  assert.deepEqual(summary.totalDelta, { views: 6300, likes: 409, comments: 141, shares: 20 });
});

test('V8.1.89 本机时间过期跳过：关机离线错过计划时间自动标记 overdue_skip，时间窗口内轮次照常执行', async () => {
  assert.equal(defaultAutoEditConfig().overdueSkipMinutes, 15);
  assert.equal(normalizeAutoEditConfig({ overdueSkipMinutes: 0 }).overdueSkipMinutes, 0);
  assert.equal(normalizeAutoEditConfig({ overdueSkipMinutes: 30 }).overdueSkipMinutes, 30);

  const nowMs = Date.parse('2027-01-01T12:00:00.000Z');
  const state = {
    settings: { maxBrowsers: 2 },
    autoEditConfig: { overdueSkipMinutes: 15 },
    accounts: [{ id: 'acc_1', name: 'Account 1', status: 'verified' }],
    pages: [{ id: 'pg_1', name: 'Page 1', accounts: ['acc_1'] }],
    records: [
      { id: 'rec_1', page: 'pg_1', link: 'https://www.facebook.com/reel/111', account: 'acc_1', published: '2027-01-01T08:00:00.000Z' },
      { id: 'rec_2', page: 'pg_1', link: 'https://www.facebook.com/reel/222', account: 'acc_1', published: '2027-01-01T09:00:00.000Z' },
    ],
    postEdits: [
      normalizePostEdit({
        id: 'ed_missed',
        recordId: 'rec_1',
        pageId: 'pg_1',
        link: 'https://www.facebook.com/reel/111',
        mode: 'scheduled',
        status: 'scheduled',
        scheduledAt: '2027-01-01T10:00:00.000Z', // 已过期 2 小时（离线错过）
        newCaption: 'Missed round',
      }),
      normalizePostEdit({
        id: 'ed_ontime',
        recordId: 'rec_2',
        pageId: 'pg_1',
        link: 'https://www.facebook.com/reel/222',
        mode: 'scheduled',
        status: 'scheduled',
        scheduledAt: '2027-01-01T11:57:00.000Z', // 刚到期 3 分钟（在 15 分钟窗口内）
        newCaption: 'On-time round',
      }),
    ],
  };

  const dispatchedIds = [];
  const fakeStore = {
    read: () => state,
    update: (_label, fn) => { fn(state); },
  };
  const sched = createPostEditScheduler({
    store: fakeStore,
    browser: {
      listTasks: () => [],
      editPost: id => { dispatchedIds.push(id); return { taskId: `t_${id}` }; },
    },
    autoTick: false,
    clock: () => nowMs,
  });

  const r = await sched.tick();
  assert.equal(r.dispatched, 1);
  assert.deepEqual(dispatchedIds, ['ed_ontime']);

  const missed = state.postEdits.find(e => e.id === 'ed_missed');
  assert.equal(missed.status, 'skipped');
  assert.equal(missed.triggeredAction, 'overdue_skip');
  assert.ok(missed.triggerSummary.includes('离线错过计划时间'));

  const ontime = state.postEdits.find(e => e.id === 'ed_ontime');
  assert.equal(ontime.status, 'running');
});

test('V8.1.89 界面与自动采集同步源码回归：专页切换记忆、按发帖日期筛选排序、逐轮时间轴与观看量补采', () => {
  const insightsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Insights.jsx'), 'utf8');
  assert.ok(insightsSrc.includes('nexora-records-filter-v1'), '发布记录与采集持久化专页与筛选选择');
  assert.ok(!insightsSrc.includes("navigate('muse-pool')"), 'AI 作战室不再指向已下线的 Muse 免费账号池');

  const overviewSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/EditOverview.jsx'), 'utf8');
  assert.ok(overviewSrc.includes('nexora-edit-overview-filter-v1'), '改帖总览持久化专页与发帖日期筛选');
  assert.ok(overviewSrc.includes('按发帖日期筛选') && overviewSrc.includes('发帖日期最新在前') && overviewSrc.includes('发帖日期最早在前'));
  assert.ok(overviewSrc.includes('RoundTimelineStrip') && overviewSrc.includes('逐轮间隔与阶段净增'));
  assert.ok(overviewSrc.includes('autoCollectLastCompletedAt'));

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/PostEditModal.jsx'), 'utf8');
  assert.ok((modalSrc.includes('computeEditRoundTimeline') || modalSrc.includes('computeUnifiedEditCards')) && modalSrc.includes('overdue_skip') && modalSrc.includes('离线错过已跳过'));
  assert.ok(modalSrc.includes('阶段净增'));

  const autoPanelSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/AutoEditPanel.jsx'), 'utf8');
  assert.ok(autoPanelSrc.includes('overdueSkipMinutes') && autoPanelSrc.includes('纯本地内置全界面引擎'));

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('editsByRec') && mainSrc.includes('Math.max(5,Math.min(1440'), '自动定时采集涵盖全部参与改帖/待刷新的帖文并支持最小 5 分钟频率');

  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  assert.ok(browserSrc.includes('互动采集 DOM 补采观看量') && browserSrc.includes('autoCollectLastCompletedAt'), '正常 DOM 采集后同样补采 Reels/视频观看量并同步自动采集完成时间');
});
