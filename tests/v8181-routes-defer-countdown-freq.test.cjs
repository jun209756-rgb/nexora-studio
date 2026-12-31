'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const {
  generateFrontLoadedRoute,
  normalizeOffsetsMinutes,
  normalizeAutoEditConfig,
  checkGrowthDefer,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
} = require('../src/main/auto-edit-rules.cjs');

test('V8.1.81 版本号为 8.1.81', () => {
  assert.equal(pkg.version, '8.1.81');
});

test('V8.1.81 改帖路线支持 10/20/30/50/60 次精准生成与整条路线预览', () => {
  for (const [rounds, hours] of [[10, 24], [20, 48], [30, 72], [50, 168], [60, 360]]) {
    const route = generateFrontLoadedRoute({ rounds, totalHours: hours, jitter: false });
    assert.equal(route.length, rounds, `选择 ${rounds} 次时必须精准生成 ${rounds} 个时间点`);
    for (let i = 1; i < route.length; i++) {
      assert.ok(route[i] > route[i - 1], '时间点必须严格递增');
    }
    const firstGap = route[1] - route[0];
    const lastGap = route[route.length - 1] - route[route.length - 2];
    assert.ok(lastGap >= firstGap, '应保持先密后疏（后期步长不小于前期）');
  }

  const sixty = Array.from({ length: 65 }, (_, i) => (i + 1) * 15);
  assert.equal(normalizeOffsetsMinutes(sixty).length, 60, 'offsetsMinutes 上限应扩大到 60 次');

  const cfg = normalizeAutoEditConfig({
    routeRounds: 15,
    offsetsMinutes: generateFrontLoadedRoute({ rounds: 15, totalHours: 48, jitter: false }),
    promoCtaText: '点击主页链接 https://example.com',
  });
  const preview = previewAutoEditSequence({ rule: cfg, sampleCaption: '' });
  assert.equal(preview.length, 17, '15 轮路线 + 1 轮达标挂链接 + 1 轮达标后表情微调 = 17 项预览');
});

test('V8.1.81 改前采数增长推迟：距上次新增达标推迟自定义时长、未达标正常改、总点赞达标优先加引导语', () => {
  const rule = normalizeAutoEditConfig({
    deferOnGrowthEnabled: true,
    deferGrowthMetric: 'likes',
    deferGrowthDelta: 20,
    deferDelayMinutes: 90,
    thresholdMetric: 'likes',
    thresholdValue: 500,
    promoCtaText: '👉 完整内容点这里：https://example.com/go',
  });

  // 1) 距上次改帖/检查点赞新增 25（>= 20）-> 本次先不改，往后推迟 90 分钟
  const d1 = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 45, comments: 5, shares: 2 },
    lastBaselineMetrics: { likes: 20, comments: 1, shares: 0 },
    baseCaption: '原文',
    currentCaption: '原文',
  });
  assert.equal(d1.action, 'growth_defer');
  assert.equal(d1.skipEdit, true);
  assert.equal(d1.deferEdit, true);
  assert.equal(d1.deferDelayMinutes, 90);
  assert.equal(d1.growthDelta, 25);

  // 2) 距上次只新增 8（< 20）-> 正常执行改帖
  const d2 = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 28, comments: 2, shares: 0 },
    lastBaselineMetrics: { likes: 20, comments: 1, shares: 0 },
    baseCaption: '原文',
    currentCaption: '原文',
  });
  assert.notEqual(d2.action, 'growth_defer');
  assert.notEqual(d2.skipEdit, true);
  assert.ok(d2.nextCaption.startsWith('原文'));

  // 3) 总点赞达到 520（>= 500）-> 即使增长也很快，依然优先加上指定引导语
  const d3 = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 520, comments: 30, shares: 15 },
    lastBaselineMetrics: { likes: 100, comments: 5, shares: 1 },
    baseCaption: '原文',
    currentCaption: '原文',
  });
  assert.equal(d3.action, 'promo_cta');
  assert.equal(d3.reachedThreshold, true);
  assert.ok(d3.nextCaption.includes('https://example.com/go'));

  // 4) checkGrowthDefer 关闭时不触发
  assert.equal(checkGrowthDefer({ ...rule, deferOnGrowthEnabled: false }, { liveMetrics: { likes: 999 } }).shouldDefer, false);
});

test('V8.1.81 浏览器改帖执行触发增长推迟时：自动改期顺延后续轮次并刷新对比基线', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8181-defer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  const baseNow = Date.parse('2026-12-31T20:00:00.000Z');
  store.update('seed defer edit', s => {
    s.settings.autoLoginOnTask = false;
    s.accounts.push({ id: 'acc_1', name: 'A1', fbid: '10001' });
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.posts.push({ id: 'post_1', foreign: '原帖文案', zh: '' });
    s.records.push({
      id: 'rec_1',
      post: 'post_1',
      page: '806798102507266',
      target: '@page',
      link: 'https://www.facebook.com/reel/29828552266765703/',
      published: '2026-12-31T19:00:00.000Z',
      history: [],
    });
  });

  const sched = createPostEditScheduler({
    store,
    browser: { enqueue: () => {}, editPost: () => ({ taskId: 't0' }), listTasks: () => [] },
    autoTick: false,
    clock: () => baseNow,
  });
  t.after(() => sched.close());

  const planned = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1'],
    baseTimeMode: 'now',
    configOverride: {
      offsetsMinutes: [15, 60],
      deferOnGrowthEnabled: true,
      deferGrowthMetric: 'likes',
      deferGrowthDelta: 20,
      deferDelayMinutes: 90,
      thresholdMetric: 'likes',
      thresholdValue: 500,
      promoCtaText: 'https://example.com/cta',
    },
  });
  assert.equal(planned.created, 2);
  const round1Id = planned.items[0].id;
  const round2Id = planned.items[1].id;
  const round2OrigMs = Date.parse(planned.items[1].scheduledAt);

  let cur = 'https://www.facebook.com/';
  let openedEditMenu = false;
  const page = {
    url: () => cur,
    isClosed: () => false,
    locator: sel => {
      const s = String(sel || '');
      const isAuth = s.includes('[role="navigation"]') || s.includes('[role="main"]') || s.includes('a[href^="/groups/"]');
      return {
        count: async () => (isAuth ? 1 : 0),
        first: () => ({ isVisible: async () => isAuth }),
        nth: () => ({ isVisible: async () => isAuth }),
        innerText: async () => (s === 'body' ? 'Facebook Home' : ''),
      };
    },
    goto: async u => { cur = u; return { status: () => 200 }; },
    content: async () => `<html><script type="application/json">${JSON.stringify({
      creation_story: {
        short_form_video_context: { video: { id: '29828552266765703', play_count: 1200 } },
        feedback: { total_comment_count: 6, share_count_reduced: '3' },
        fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 45 } } } },
      },
    })}</script></html>`,
    evaluate: async fn => {
      if (String(fn).includes('/*OPEN_POST_MENU*/')) { openedEditMenu = true; return { clicked: false }; }
      return { articles: [], hasFeed: false };
    },
    bringToFront: async () => {},
    close: async () => {},
  };
  const ctx = {
    pages: () => [page],
    newPage: async () => page,
    cookies: async () => [
      { name: 'c_user', value: '10001' },
      { name: 'i_user', value: '806798102507266' },
    ],
    setDefaultTimeout: () => {},
    on: () => {},
    close: async () => {},
  };

  const browser = createBrowserService({
    store,
    vault: { getAccount: async () => ({}), getCookies: async () => [], redact: s => String(s ?? '') },
    dataDir: dir,
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    clock: () => baseNow,
    sleep: async () => {},
    launchContext: async () => ctx,
  });
  t.after(() => browser.close());

  const { taskId } = browser.editPost(round1Id, { accountId: 'acc_1' });
  const finalTask = await browser.waitForTask(taskId);
  assert.equal(finalTask?.status, 'succeeded', `任务应成功完成，实际：${finalTask?.status} / ${finalTask?.message}`);

  assert.equal(openedEditMenu, false, '增长推迟触发时不应打开编辑菜单');
  const sAfter = store.read();
  const r1 = sAfter.postEdits.find(e => e.id === round1Id);
  const r2 = sAfter.postEdits.find(e => e.id === round2Id);
  assert.equal(r1.status, 'scheduled', '推迟后应继续保持待定时状态');
  assert.equal(r1.deferCount, 1);
  assert.equal(r1.triggeredAction, 'growth_defer');
  assert.equal(r1.lastCheckMetrics?.likes, 45, '应把本次实时采集的 45 赞存为下次对比基线');
  assert.equal(Date.parse(r1.scheduledAt), baseNow + 90 * 60000, '应精准往后推迟 90 分钟');
  assert.ok(Date.parse(r2.scheduledAt) > Date.parse(r1.scheduledAt), '后续第 2 轮应同步顺延到第 1 轮之后，不重叠撞车');
  assert.ok(Date.parse(r2.scheduledAt) >= round2OrigMs + 90 * 60000);
  assert.equal(sAfter.records.find(r => r.id === 'rec_1').likes, 45);
});

test('V8.1.81 自动定时采集支持手输任意分钟频率 + 界面结构验证（倒计时、路线预览位置、简化判定）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8181-set-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);

  assert.equal(domain.saveSettings({ autoCollectIntervalMinutes: 25 }).autoCollectIntervalMinutes, 25);
  assert.equal(domain.saveSettings({ autoCollectIntervalMinutes: 5 }).autoCollectIntervalMinutes, 5);

  const insightsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Insights.jsx'), 'utf8');
  assert.ok(insightsSrc.includes('aria-label="自动采集频率"'), '保留下拉选择频率');
  assert.ok(insightsSrc.includes('aria-label="自定义自动采集间隔（分钟）"'), '并存手动输入频率框');

  const modalSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'PostEditModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('formatEditCountdown') && modalSrc.includes('⏳ 倒计时'), '每条定时改帖记录应显示实时倒计时');

  const panelSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'AutoEditPanel.jsx'), 'utf8');
  const idxCustom = panelSrc.indexOf('手动点选或添加自定义时间点');
  const idxPreview = panelSrc.indexOf('🗺️ 改帖路线预览');
  const idxSection2 = panelSrc.indexOf('② 改前采数判定');
  assert.ok(idxCustom > 0 && idxPreview > idxCustom && idxPreview < idxSection2, '改帖路线预览必须放在「手动点选或添加自定义时间点」的紧下方（第 ① 区块内）');
  assert.ok(panelSrc.includes('[5, 10, 15, 20, 30, 50]'), '应支持 10 次以上更多快捷次数选项');
  assert.ok(panelSrc.includes('增长良好先不改，自动往后推迟'), '应包含简洁直观的增长推迟设置');
});
