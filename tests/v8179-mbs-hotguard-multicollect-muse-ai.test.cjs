'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, defaultState, validateState } = require('../src/main/domain.cjs');
const {
  normalizeAutoEditConfig,
  checkHotPostVelocity,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
} = require('../src/main/auto-edit-rules.cjs');
const {
  POST_MENU_RE,
  MBS_SAVE_EDIT_RE,
  editFacebookPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { extractPartialMetrics } = require('../src/main/background-collect.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { createMusePoolService, sanitizePromptForMuse } = require('../src/main/muse-pool.cjs');
const { AIService } = require('../src/main/ai.cjs');

function makeRng(seed = 79) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test('V8.1.86 版本号为 8.1.86', () => {
  assert.equal(pkg.version, '8.1.86');
});

test('V8.1.86 爆款跑量保护：1小时内点赞达标跳过不改、未达标正常改、增速达标也保护、达最终引流阈值仍正常挂链接', () => {
  const nowMs = Date.parse('2026-12-31T20:00:00Z');
  const rule = normalizeAutoEditConfig({
    enabled: true,
    hotGuardEnabled: true,
    hotGuardWindowHours: 1,
    hotGuardMetric: 'likes',
    hotGuardThreshold: 50,
    hotGuardCheckRate: true,
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '点击主页链接领资料 https://example.com/offer',
    stopAfterThreshold: false,
    captionTable: ['祝你今天好运常伴'],
  });

  // 1) 发布 40 分钟内点赞 85 >= 50 -> 触发爆款保护，跳过不改
  const hotEarly = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 85, views: 2200 },
    baseCaption: '',
    currentCaption: '',
    publishedAt: '2026-12-31T19:20:00Z',
    nowMs,
    rng: makeRng(1),
  });
  assert.equal(hotEarly.action, 'hot_skip');
  assert.equal(hotEarly.skipEdit, true);
  assert.match(hotEarly.summary, /跑量保护/);

  // 2) 发布 40 分钟内点赞仅 12 < 50 -> 按路线正常改帖
  const normalEarly = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 12, views: 400 },
    baseCaption: '',
    currentCaption: '',
    publishedAt: '2026-12-31T19:20:00Z',
    nowMs,
    rng: makeRng(2),
  });
  assert.equal(normalEarly.action, 'caption_emoji_combo');
  assert.notEqual(normalEarly.skipEdit, true);

  // 3) 发布已 4 小时，但过去 30 分钟点赞涨了 40（折合 80/小时 >= 50） -> 增速保护跳过
  const hotRate = checkHotPostVelocity(rule, {
    liveMetrics: { likes: 140 },
    publishedAt: '2026-12-31T16:00:00Z',
    nowMs,
    prevMetrics: { likes: 100, capturedAt: '2026-12-31T19:30:00Z' },
  });
  assert.equal(hotRate.isHot, true);
  assert.equal(hotRate.mode, 'velocity_rate');

  // 4) 即使跑量很快，一旦达到最终引流阈值（10,000 观看量）仍优先挂带链接引导语
  const peakPromo = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 280, views: 12000 },
    baseCaption: '早安祝福',
    currentCaption: '早安祝福 ✨🔥❤️',
    publishedAt: '2026-12-31T19:20:00Z',
    nowMs,
    rng: makeRng(3),
  });
  assert.equal(peakPromo.action, 'promo_cta');
  assert.equal(peakPromo.reachedThreshold, true);
  assert.equal(peakPromo.stopRemaining, false, '默认达标后不停止，允许继续追加表情');
  assert.ok(peakPromo.nextCaption.includes('https://example.com/offer'));

  // 5) 达标并已含引导语后，下一轮依然可以继续追加/微调表情符号且不丢链接！
  const afterPromo = evaluateAutoEditDecision({
    rule,
    liveMetrics: { likes: 350, views: 15600 },
    baseCaption: '早安祝福',
    currentCaption: peakPromo.nextCaption,
    publishedAt: '2026-12-31T18:00:00Z',
    nowMs,
    rng: makeRng(4),
  });
  assert.equal(afterPromo.action, 'promo_emoji_adjust');
  assert.equal(afterPromo.reachedThreshold, true);
  assert.equal(afterPromo.stopRemaining, false);
  assert.ok(afterPromo.nextCaption.includes('早安祝福'));
  assert.ok(afterPromo.nextCaption.includes('https://example.com/offer'));
  assert.notEqual(afterPromo.nextCaption, peakPromo.nextCaption);

  // 预览包含达标挂链轮 + 达标后表情微调轮
  const seq = previewAutoEditSequence({ rule, sampleCaption: '早安祝福', rounds: 2 });
  assert.equal(seq.length, 4);
  assert.equal(seq[2].isThresholdDemo, true);
  assert.equal(seq[3].isPostThresholdEmojiDemo, true);
});

test('V8.1.86 Meta Business Suite 兜底改帖 + 中文群帖菜单正则 + Lexical 键盘重填激活保存按钮 + 跑量保护早退', async () => {
  assert.equal(POST_MENU_RE.test('可对Манастир Тумане у мом срцу的这篇帖子执行的操作'), true);
  assert.equal(MBS_SAVE_EDIT_RE.test('发布'), true);
  assert.equal(MBS_SAVE_EDIT_RE.test('Publish'), true);

  // 1) Meta Business Suite 兜底：直接打开 Reel 找不到「…」时，自动转 business.facebook.com 搜 ID -> 管理帖子 -> 编辑帖子 -> 发布
  let curUrl = 'https://www.facebook.com/reel/122120051859530822/';
  let mbsText = '123';
  let publishedMbs = false;
  let visitedMbs = false;

  const mbsPage = {
    url: () => curUrl,
    goto: async u => {
      curUrl = u;
      if (u.includes('business.facebook.com/latest/posts/published_posts')) visitedMbs = true;
    },
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => 0 };
      const inComposer = curUrl.includes('business.facebook.com/latest/composer');
      return {
        count: async () => (inComposer ? 1 : 0),
        nth: () => ({
          isVisible: async () => inComposer,
          getAttribute: async () => '文字',
          innerText: async () => mbsText,
          click: async () => {},
          fill: async v => { mbsText = v; },
        }),
      };
    },
    mouse: { click: async () => {}, move: async () => {} },
    keyboard: {
      press: async key => { if (key === 'Backspace') mbsText = ''; },
      insertText: async t => { if (curUrl.includes('/latest/composer')) mbsText += t; },
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: false, totalCandidates: 0, sampleButtons: [] };
      if (src.includes('/*MBS_SEARCH_POST*/')) return { found: true, bx: 450, by: 250 };
      if (src.includes('/*MBS_OPEN_ROW_MENU*/')) return { clicked: true, matchedPid: true, bx: 620, by: 360 };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
        curUrl = 'https://business.facebook.com/latest/composer/?asset_id=1382027965001931&business_content_id=122120051859530822';
        return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 740, by: 420, items: ['编辑帖子', '删除帖子'] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/') && Array.isArray(arg?.patternSources)) {
        const joined = arg.patternSources.join('|');
        if (joined.includes('管理帖子')) return { clicked: true, text: '管理帖子', bx: 650, by: 420 };
        if (joined.includes('发布') && curUrl.includes('/latest/composer')) {
          publishedMbs = true;
          curUrl = 'https://business.facebook.com/latest/posts/published_posts/?asset_id=1382027965001931';
          return { clicked: true, text: '发布', bx: 465, by: 760 };
        }
        return { clicked: false };
      }
      return {};
    },
  };

  const mbsRes = await editFacebookPostInBrowser({
    page: mbsPage,
    context: {},
    link: 'https://www.facebook.com/reel/122120051859530822/',
    newCaption: '通过 Meta Business Suite 改帖成功 ✨🔥❤️',
    pageEntity: { id: '1382027965001931', name: 'Время улыбаться' },
    sleep: async () => {},
  });
  assert.equal(mbsRes.ok, true);
  assert.equal(visitedMbs, true);
  assert.equal(mbsRes.viaMbs, true);
  assert.equal(publishedMbs, true);
  assert.equal(mbsText, '通过 Meta Business Suite 改帖成功 ✨🔥❤️');

  // 2) 群帖 Lexical 脏状态修复：editor.fill() 后前 2 次保存按钮灰态，第 3 次键盘重填激活保存并成功
  let groupText = '旧文案';
  let keyboardReEntered = false;
  let dialogOpen = false;
  const groupPage = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1990068875573213/',
    goto: async () => {},
    locator: sel => {
      if (sel === '[role="dialog"]') {
        return {
          count: async () => (dialogOpen ? 1 : 0),
          nth: () => ({
            isVisible: async () => dialogOpen,
            locator: () => ({
              count: async () => 1,
              nth: () => ({
                isVisible: async () => dialogOpen,
                getAttribute: async () => '',
                innerText: async () => groupText,
                click: async () => {},
                fill: async v => { groupText = v; },
              }),
            }),
          }),
        };
      }
      return { count: async () => 0 };
    },
    mouse: { click: async () => {}, move: async () => {} },
    keyboard: {
      press: async k => { if (k === 'Backspace') groupText = ''; },
      insertText: async t => { keyboardReEntered = true; groupText += t; },
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: true, label: '可对XXX的这篇帖子执行的操作', bx: 500, by: 160, totalCandidates: 1 };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) { dialogOpen = true; return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 500, by: 300, items: ['编辑帖子'] }; }
      if (src.includes('/*CLICK_MATCHING_BTN*/') && Array.isArray(arg?.patternSources)) {
        if (!keyboardReEntered) return { clicked: false }; // 模拟 fill 未激活保存按钮
        dialogOpen = false;
        return { clicked: true, text: '保存', bx: 480, by: 620 };
      }
      return {};
    },
  };
  const groupRes = await editFacebookPostInBrowser({
    page: groupPage,
    context: {},
    link: 'https://www.facebook.com/groups/966992681214176/posts/1990068875573213/',
    newCaption: '群帖激活保存测试 ✨🔥',
    sleep: async () => {},
  });
  assert.equal(groupRes.ok, true);
  assert.equal(keyboardReEntered, true, '保存灰态时应自动以键盘事件重填激活 Lexical');

  // 3) 爆款跑量保护命中时直接早退，不打开任何菜单
  let openedMenu = false;
  const skipPage = {
    url: () => 'https://www.facebook.com/reel/888/',
    goto: async () => {},
    evaluate: async fn => { if (String(fn).includes('/*OPEN_POST_MENU*/')) openedMenu = true; return {}; },
  };
  const skipRes = await editFacebookPostInBrowser({
    page: skipPage,
    context: {},
    link: 'https://www.facebook.com/reel/888/',
    resolveCaption: async () => ({
      nextCaption: '',
      decision: { action: 'hot_skip', skipEdit: true, summary: '🔥 跑量保护跳过' },
    }),
    readLiveMetrics: async () => ({ likes: 99, views: 3000 }),
    sleep: async () => {},
  });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.skipped, true);
  assert.equal(openedMenu, false);
});

test('V8.1.86 改帖记录支持编辑（post-edits:update）+ 新设置字段校验 + Reels 观看量新字段解析', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8179-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);

  store.update('seed accounts & rec', s => {
    s.accounts.push({ id: 'acc_1', name: 'A1' }, { id: 'acc_2', name: 'A2' });
    s.pages.push({ id: '1382027965001931', name: 'P1' });
    s.posts.push({ id: 'post_1', foreign: 'test', zh: '' });
    s.records.push({ id: 'rec_1', post: 'post_1', page: '1382027965001931', target: '@page', link: 'https://www.facebook.com/reel/1507338751372382/', published: new Date().toISOString(), history: [] });
  });

  // 1) 多账号采集与自动定时采集设置持久化
  const savedSettings = domain.saveSettings({
    collectAccounts: ['acc_1', 'acc_2', 'non_existent'],
    collectSilent: true,
    autoCollectEnabled: true,
    autoCollectIntervalMinutes: 120,
    autoCollectDays: 15,
  });
  assert.deepEqual(savedSettings.collectAccounts, ['acc_1', 'acc_2']);
  assert.equal(savedSettings.collector, 'acc_1');
  assert.equal(savedSettings.collectSilent, true);
  assert.equal(savedSettings.autoCollectEnabled, true);
  assert.equal(savedSettings.autoCollectIntervalMinutes, 120);
  assert.equal(savedSettings.autoCollectDays, 15);

  // 2) post-edits:update 编辑文案与定时时间
  const sched = createPostEditScheduler({ store, browser: { enqueue: () => {}, editPost: () => ({ taskId: 't1' }), listTasks: () => [] }, autoTick: false });
  t.after(() => sched.close());
  const future1 = new Date(Date.now() + 3600000).toISOString();
  const future2 = new Date(Date.now() + 7200000).toISOString();
  const created = sched.createEdits({ recordIds: ['rec_1'], newCaption: '原始定时文案', mode: 'scheduled', scheduledAt: future1 });
  const editId = created.items[0].id;
  const edited = sched.updateEdit({ id: editId, newCaption: '修改后的定时文案 ✨', scheduledAt: future2 });
  assert.equal(edited.newCaption, '修改后的定时文案 ✨');
  assert.equal(edited.scheduledAt, future2);
  assert.equal(edited.status, 'scheduled');

  // 3) Reels HTML 新字段（reel_play_count / play_count_text）解析
  const reelUrl = 'https://www.facebook.com/reel/1507338751372382/';
  const html = `<html><body><script type="application/json">${JSON.stringify({
    creation_story: {
      video: { id: '1507338751372382', play_count_text: '12.5K plays' },
      feedback: { total_comment_count: 649, share_count_reduced: '19' },
      fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 1546 } } } },
    },
  })}</script></body></html>`;
  const parsed = extractPartialMetrics(html, reelUrl);
  assert.equal(parsed.views, 12500);
  assert.deepEqual([parsed.likes, parsed.comments, parsed.shares], [1546, 649, 19]);
});

test('V8.1.86 多账号轮询采集 + 后台静默采集（不弹浏览器窗口）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8179-col-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed multi collect', s => {
    s.settings.showBrowserWindow = true; // 全局开着可见窗口，静默采集应独立走无头不弹窗！
    s.settings.autoLoginOnTask = false;
    s.settings.maxBrowsers = 2;
    s.accounts.push({ id: 'acc_a', name: '号A', fbid: '10001' }, { id: 'acc_b', name: '号B', fbid: '10002' });
    s.pages.push({ id: '1382027965001931', name: '专页1' });
    s.posts.push({ id: 'post_1', foreign: 'test1', zh: '' }, { id: 'post_2', foreign: 'test2', zh: '' });
    s.records.push(
      { id: 'r1', post: 'post_1', page: '1382027965001931', target: '@page', link: 'https://www.facebook.com/reel/1111111111/', published: new Date().toISOString(), history: [] },
      { id: 'r2', post: 'post_2', page: '1382027965001931', target: '@page', link: 'https://www.facebook.com/reel/2222222222/', published: new Date().toISOString(), history: [] },
    );
  });

  const launchedModes = [];
  const makeSilentCtx = accId => {
    let cur = 'https://www.facebook.com/';
    const page = {
      url: () => cur,
      isClosed: () => false,
      locator: sel => {
        const s = String(sel || '');
        const isAuthMarker = s.includes('[role="navigation"]') || s.includes('[role="main"]') || s.includes('a[href^="/groups/"]');
        return {
          count: async () => (isAuthMarker ? 1 : 0),
          first: () => ({ isVisible: async () => isAuthMarker }),
          nth: () => ({ isVisible: async () => isAuthMarker }),
          innerText: async () => (s === 'body' ? 'Facebook Home' : ''),
        };
      },
      goto: async u => { cur = u; return { status: () => 200 }; },
      content: async () => {
        const id = cur.includes('1111111111') ? '1111111111' : '2222222222';
        return `<html><script type="application/json">${JSON.stringify({
          creation_story: {
            short_form_video_context: { video: { id, play_count: 8800 } },
            feedback: { total_comment_count: 5, share_count_reduced: '2' },
            fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 40 } } } },
          },
        })}</script></html>`;
      },
      evaluate: async () => ({ articles: [], hasFeed: false }),
      bringToFront: async () => { throw new Error('静默采集不应把窗口带到前台'); },
      close: async () => {},
    };
    return {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [{ name: 'c_user', value: accId === 'acc_b' ? '10002' : '10001' }],
      setDefaultTimeout: () => {},
      on: () => {},
      close: async () => {},
    };
  };

  const browser = createBrowserService({
    store,
    vault: { getAccount: async () => ({}), getCookies: async () => [], redact: x => x },
    dataDir: dir,
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    launchContext: async (_folder, opts, accId) => {
      launchedModes.push({ accId, headless: opts.headless });
      return makeSilentCtx(accId);
    },
    sleep: async () => {},
  });
  t.after(() => browser.close());

  const res = browser.collect(['acc_a', 'acc_b'], ['r1', 'r2'], { silent: true });
  assert.equal(res.accountCount, 2);
  assert.equal(res.taskIds.length, 2);
  for (const tid of res.taskIds) {
    const done = await browser.waitForTask(tid);
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
  }
  assert.equal(launchedModes.length, 2);
  assert.ok(launchedModes.every(x => x.headless === true), `静默采集必须无头启动不弹窗，实际：${JSON.stringify(launchedModes)}`);
  const recs = store.read().records;
  assert.equal(recs.find(r => r.id === 'r1').views, 8800);
  assert.equal(recs.find(r => r.id === 'r2').views, 8800);
});

test('V8.1.86 AI 内容增长作战室支持直接调用 Muse 免费账号池 + 已彻底去除美国/VPN 文案', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8179-muse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed records for muse growth', s => {
    s.pages.push({ id: '1382027965001931', name: '测试专页' });
    s.posts.push({ id: 'post_g1', foreign: '测试爆款文案', zh: '' });
    s.records.push({
      id: 'rec_g1',
      post: 'post_g1',
      page: '1382027965001931',
      target: '@page',
      link: 'https://www.facebook.com/reel/999/',
      published: '2026-12-31T10:00:00Z',
      likes: 120,
      comments: 30,
      shares: 10,
      history: [],
      contentSnapshot: { known: true, caption: '测试爆款文案 C:\\Users\\Secret\\file.mp4' },
    });
  });

  let receivedArgs = null;
  const pool = createMusePoolService({
    store,
    vault: { setMuseProxy: () => {}, getMuseProxy: () => '' },
    askImpl: async args => {
      receivedArgs = args;
      return '## 1. 数据口径与样本可信度\nMuse 生成的增长报告\n```json_direction\n{"summary":"主攻测试专页 Reels","preferredHours":[10,19]}\n```';
    },
  });
  t.after(() => pool.close());

  await pool.saveAccount({ id: 'muse_1', name: 'Muse 主力号', enabled: true });
  store.update('ready muse', s => { s.musePool.accounts[0].status = 'ready'; });
  pool.saveConfig({ enabled: true });

  const emptyVault = { getKeys: () => ({ gemini: [], groq: [], geminiHealth: [], groqHealth: [] }), redact: x => x };
  const ai = new AIService({ store, vault: emptyVault, musePool: pool });

  const analysis = await ai.analyze({ provider: 'muse', question: '帮我分析发帖方向', recordIds: ['rec_g1'] });
  assert.equal(analysis.provider, 'muse');
  assert.equal(analysis.model, 'Muse 主力号');
  assert.match(analysis.text, /Muse 生成的增长报告/);
  assert.equal(analysis.directionProfile.summary, '主攻测试专页 Reels');
  assert.equal(receivedArgs.expectJson, false);
  assert.doesNotMatch(receivedArgs.prompt, /C:\\Users\\Secret/, '增长分析发给 Muse 前也必须剥离本机路径');

  const growthPrompt = sanitizePromptForMuse('增长报告数据'.repeat(1500), { mode: 'growth' });
  assert.ok(growthPrompt.length > 6500, '增长模式应允许大于 6000 字的完整上下文');

  // 确认前端与主进程 MusePool 不再保留“美国”或“VPN”地区限制文案
  const jsxSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'MusePool.jsx'), 'utf8');
  const cjsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'muse-pool.cjs'), 'utf8');
  assert.doesNotMatch(jsxSrc, /美国|VPN|梯子/);
  assert.doesNotMatch(cjsSrc, /美国|VPN|梯子/);
});
