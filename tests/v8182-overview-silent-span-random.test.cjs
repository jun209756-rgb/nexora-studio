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
const { summarizeRecordEditGrowth } = require('../src/main/post-edit-summary.cjs');
const {
  generateFrontLoadedRoute,
  normalizeAutoEditConfig,
  buildSmartRandomCaption,
} = require('../src/main/auto-edit-rules.cjs');

test('V8.1.88 版本号为 8.1.88', () => {
  assert.equal(pkg.version, '8.1.97');
});

test('V8.1.88 静默开关严格隔离：静默采集不影响改帖，静默改帖独立开关控制改帖无头且不影响发帖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8182-silent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);

  const saved = domain.saveSettings({
    showBrowserWindow: true,
    collectSilent: true,
    editPostSilent: false,
  });
  assert.equal(saved.collectSilent, true);
  assert.equal(saved.editPostSilent, false);

  store.update('seed silent isolation', s => {
    s.settings.autoLoginOnTask = false;
    s.accounts.push({ id: 'acc_1', name: 'A1', fbid: '10001' });
    s.pages.push({ id: '806798102507266', name: 'P1' });
    s.posts.push({ id: 'post_1', foreign: '原文', zh: '' });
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
  });
  t.after(() => sched.close());

  const e1 = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1'],
    configOverride: {
      offsetsMinutes: [15],
      deferOnGrowthEnabled: true,
      deferGrowthMetric: 'likes',
      deferGrowthDelta: 1,
      deferDelayMinutes: 30,
    },
  }).items[0];

  const launches = [];
  let mockLikes = 10;
  const makeCtx = () => {
    let cur = 'https://www.facebook.com/';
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
          short_form_video_context: { video: { id: '29828552266765703', play_count: 500 } },
          feedback: { total_comment_count: 2, share_count_reduced: '1' },
          fb_reel_react_button: { story: { feedback: { unified_reactors: { count: mockLikes } } } },
        },
      })}</script></html>`,
      evaluate: async () => ({ articles: [], hasFeed: false }),
      bringToFront: async () => {},
      close: async () => {},
    };
    return {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [{ name: 'c_user', value: '10001' }, { name: 'i_user', value: '806798102507266' }],
      setDefaultTimeout: () => {},
      on: () => {},
      close: async () => {},
    };
  };

  const fixedNow = Date.parse('2026-12-31T19:30:00.000Z');
  const browser = createBrowserService({
    store,
    vault: { getAccount: async () => ({}), getCookies: async () => [], redact: s => String(s ?? '') },
    dataDir: dir,
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    clock: () => fixedNow,
    sleep: async () => {},
    launchContext: async (_folder, opts) => {
      launches.push({ headless: opts.headless });
      return makeCtx();
    },
  });
  t.after(() => browser.close());

  // 1) collectSilent=true、editPostSilent=false 时，改帖必须仍用可见窗口（headless=false）！
  const t1 = await browser.waitForTask(browser.editPost(e1.id, { accountId: 'acc_1' }).taskId);
  assert.equal(t1.status, 'succeeded');
  assert.equal(launches[0].headless, false, '开启静默采集但未开静默改帖时，改帖不应变成无头静默');

  // 2) 开启 editPostSilent=true 后，改帖才走无头静默（headless=true）！
  mockLikes = 35;
  domain.saveSettings({ editPostSilent: true });
  const t2 = await browser.waitForTask(browser.editPost(e1.id, { accountId: 'acc_1' }).taskId);
  assert.equal(t2.status, 'succeeded');
  assert.equal(launches[1].headless, true, '开启独立静默改帖开关后，改帖应走无头静默不弹窗口');
});

test('V8.1.88 改帖总览增长汇总 + 自定义分钟/小时/天跨度 + 真随机文案与表情无规律', () => {
  // 1) summarizeRecordEditGrowth：首次改前 -> 当前最新净增长
  const rec = { id: 'r1', views: 15800, likes: 340, comments: 52, shares: 28, captured: '2026-12-31T22:30:00.000Z' };
  const edits = [
    { id: 'e2', status: 'succeeded', executedAt: '2026-12-31T21:00:00.000Z', beforeMetrics: { views: 8000, likes: 160, comments: 20, shares: 10 } },
    { id: 'e1', status: 'succeeded', executedAt: '2026-12-31T20:00:00.000Z', beforeMetrics: { views: 1200, likes: 25, comments: 4, shares: 1 } },
    { id: 'e3', status: 'scheduled', scheduledAt: '2027-01-01T01:00:00.000Z', deferCount: 2, beforeMetrics: {} },
  ];
  const sum = summarizeRecordEditGrowth(rec, edits);
  assert.equal(sum.succeededCount, 2);
  assert.equal(sum.scheduledCount, 1);
  assert.equal(sum.deferTotalCount, 2);
  assert.equal(sum.nextScheduledAt, '2027-01-01T01:00:00.000Z');
  assert.deepEqual(sum.totalDelta, { views: 14600, likes: 315, comments: 48, shares: 27 });
  assert.deepEqual(sum.latestDelta, { views: 7800, likes: 180, comments: 32, shares: 18 });
  assert.equal(sum.hasPositiveGrowth, true);
  assert.equal(sum.needsRecollect, false);

  // 2) 自定义跨度（支持分钟、小时、天，如 90 分钟内 10 次）
  const r90 = generateFrontLoadedRoute({ rounds: 10, totalMinutes: 90, jitter: false });
  assert.equal(r90.length, 10);
  assert.ok(r90[r90.length - 1] <= 90, `90 分钟跨度最后一次应在 90 分钟内，实际 ${r90[r90.length - 1]}`);
  const cfgSpan = normalizeAutoEditConfig({ routeTotalMinutes: 90 });
  assert.equal(cfgSpan.routeTotalMinutes, 90);

  // 3) 真随机文案与表情无规律（连续多轮产出多样且不机械重复）
  const captionTable = [
    { id: 'c1', text: '文案一', enabled: true },
    { id: 'c2', text: '文案二', enabled: true },
    { id: 'c3', text: '文案三', enabled: true },
    { id: 'c4', text: '文案四', enabled: true },
    { id: 'c5', text: '文案五', enabled: true },
  ];
  const outputs = new Set();
  let cur = '';
  for (let i = 0; i < 12; i++) {
    const out = buildSmartRandomCaption({ baseCaption: '', currentCaption: cur, captionTable, minCount: 3, maxCount: 5 });
    outputs.add(out.nextCaption);
    cur = out.nextCaption;
  }
  assert.ok(outputs.size >= 8, `12 轮随机改帖应产生高度多样无规律结果，实际 ${outputs.size} 种`);
});

test('V8.1.88 界面精简校验：纯手输频率/推迟时长、跨度数字+单位、独立静默改帖开关与改帖总览页面', () => {
  const insightsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Insights.jsx'), 'utf8');
  assert.ok(!insightsSrc.includes('aria-label="自动采集频率"'), '自动采集频率应去掉冗余下拉，只保留单个手动输入框');
  assert.ok(insightsSrc.includes('aria-label="自动采集间隔（分钟）"'));
  assert.ok(insightsSrc.includes('仅对采集生效'));

  const panelSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'AutoEditPanel.jsx'), 'utf8');
  assert.ok(!panelSrc.includes('aria-label="推迟时长预设"'), '推迟时长应去掉冗余下拉，只保留单个手动输入框');
  assert.ok(panelSrc.includes('aria-label="推迟时长（分钟）"'));
  assert.ok(panelSrc.includes('aria-label="总跨度数值"') && panelSrc.includes('aria-label="总跨度单位"'), '总跨度应为数字输入框 + 分钟/小时/天下拉');
  assert.ok(panelSrc.includes('分钟内') && panelSrc.includes('小时内') && panelSrc.includes('天内'));
  assert.ok(panelSrc.includes('editPostSilent') && panelSrc.includes('静默改帖'));

  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'App.jsx'), 'utf8');
  assert.ok(!appSrc.includes("['edit-overview','edit','改帖总览']"), 'V8.1.90 已将逐轮改帖增长卡片整合到发布记录与采集，移除冗余的改帖总览侧栏入口');

  const modalSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'PostEditModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('computeUnifiedEditCards') && modalSrc.includes('逐轮改帖进度与阶段净增'));
});
