'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

const { openStore } = require('../src/main/store.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const {
  normalizeAutoEditConfig,
  mergeGlobalDecisionRule,
  evaluateAutoEditDecision,
} = require('../src/main/auto-edit-rules.cjs');
const {
  toMobileFacebookUrl,
  commentAndPinViaMobileInBrowser,
  commentAndPinOnPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');

test('V8.1.92 版本号、CHANGELOG 与 GitHub Release 更新说明自动注入校验', () => {
  assert.equal(pkg.version, '8.1.98');
  assert.equal(lock.version, '8.1.98');
  assert.equal(lock.packages[''].version, '8.1.98');

  const changelog = read('CHANGELOG.md');
  assert.match(changelog, /^## v8\.1\.92\b/m);
  assert.match(changelog, /手机端模拟自动置顶留言/);
  assert.match(changelog, /只推迟/);

  const wf = read('.github/workflows/release.yml');
  assert.match(wf, /CHANGELOG\.md/);
  assert.match(wf, /本次更新说明/);
});

test('V8.1.92 toMobileFacebookUrl 安全转换 Facebook 帖文链接并拒绝非官方域名', () => {
  assert.equal(
    toMobileFacebookUrl('https://www.facebook.com/reel/1772550571154296/?foo=1'),
    'https://m.facebook.com/reel/1772550571154296/?foo=1',
  );
  assert.equal(
    toMobileFacebookUrl('https://web.facebook.com/groups/966992681214176/posts/1977583353488432/'),
    'https://m.facebook.com/groups/966992681214176/posts/1977583353488432/',
  );
  assert.equal(
    toMobileFacebookUrl('http://facebook.com/permalink.php?story_fbid=123&id=456'),
    'https://m.facebook.com/permalink.php?story_fbid=123&id=456',
  );
  assert.equal(toMobileFacebookUrl('https://evil.com/reel/123'), '');
  assert.equal(toMobileFacebookUrl('https://facebook.com.evil.com/reel/123'), '');
  assert.equal(toMobileFacebookUrl('javascript:alert(1)'), '');
});

test('V8.1.92 手机端模拟（m.facebook.com + CDP 真机视口与触控长按）发表并置顶留言，且不污染桌面 activePages', async () => {
  const cdpCalls = [];
  const stepPages = [];
  let mobileUrlVisited = '';
  let mobileClosed = false;
  let cdpDetached = false;
  let boxExpanded = false;
  let typedLines = [];
  let submitted = false;
  let pendingPolls = 0;
  let longPressed = false;
  let pinClicked = false;

  const desktopPage = {
    tag: 'desktop',
    url: () => 'https://www.facebook.com/page1/posts/9001/',
    goto: async () => { throw new Error('手机端成功时不应再切回桌面页发评'); },
  };

  const mobilePage = {
    tag: 'mobile',
    url: () => mobileUrlVisited,
    setViewportSize: async () => {},
    goto: async u => { mobileUrlVisited = u; },
    close: async () => { mobileClosed = true; },
    keyboard: {
      insertText: async t => { typedLines.push(t); },
      press: async key => { if (key === 'Shift+Enter') typedLines.push('\n'); },
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('/*DISMISS_MOBILE_APP_BANNER*/')) return { dismissed: false };
      if (src.includes('/*DISMISS_FB_OBSTRUCTIONS*/')) return { clicked: false };
      if (src.includes('/*FIND_MOBILE_COMMENT_BOX*/')) {
        return { found: true, isEditable: boxExpanded, label: '以 测试专页 的身份评论', bx: 180, by: 860 };
      }
      if (src.includes('/*SUBMIT_MOBILE_COMMENT*/')) {
        submitted = true;
        return { clicked: true, label: '发送', bx: 380, by: 860 };
      }
      if (src.includes('/*FIND_MOBILE_POSTED_COMMENT*/')) {
        if (!submitted) return { found: false, pending: false };
        pendingPolls++;
        // 首次轮询模拟「发布中...」，第 2 次落库变为「刚刚 · 赞 · 回复」
        if (pendingPolls === 1) return { found: true, pending: true };
        return {
          found: true,
          pending: false,
          menuBtn: null,
          pressPoints: [{ x: 190, y: 620, tag: 'non-link-text' }, { x: 350, y: 580, tag: 'bubble-right-pad' }],
        };
      }
      if (src.includes('/*CLICK_MOBILE_PIN_SHEET*/')) {
        if (!longPressed) return { menuOpen: false, clicked: false, items: [] };
        pinClicked = true;
        return { menuOpen: true, clicked: true, text: '置顶评论', bx: 180, by: 720, items: ['置顶评论', '复制', '删除'] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/')) return { clicked: false };
      if (src.includes('/*VERIFY_MOBILE_PINNED_BADGE*/')) return pinClicked;
      return { found: false, clicked: false };
    },
  };

  let touchStartAt = 0;
  const fakeCdp = {
    send: async (method, params) => {
      cdpCalls.push({ method, params });
      if (method === 'Input.dispatchTouchEvent' && params.type === 'touchStart') {
        touchStartAt = params.touchPoints?.[0]?.y || 0;
        if (touchStartAt === 860) boxExpanded = true;
        if (touchStartAt === 620) longPressed = true;
      }
    },
    detach: async () => { cdpDetached = true; },
  };

  const context = {
    newPage: async () => mobilePage,
    newCDPSession: async () => fakeCdp,
  };

  let ensured = false;
  const res = await commentAndPinOnPostInBrowser({
    page: desktopPage,
    context,
    link: 'https://www.facebook.com/page1/posts/9001/',
    commentText: 'https://invite.viber.com/test\n点击上方链接加入学习',
    pageEntity: { id: '806798102507266', name: '测试专页' },
    ensurePageIdentity: async () => { ensured = true; return { verified: true }; },
    initialDelayMs: 0,
    step: async (_task, p) => { stepPages.push(p); },
    sleep: async () => {},
  });

  assert.equal(ensured, true, '必须先切换并确认专页身份，再开手机端窗口');
  assert.equal(mobileUrlVisited, 'https://m.facebook.com/page1/posts/9001/');
  assert.equal(res.ok, true);
  assert.equal(res.commented, true);
  assert.equal(res.pinned, true);
  assert.equal(res.verifiedPinned, true);
  assert.equal(res.viaMobile, true);
  assert.equal(pendingPolls, 2, '遇到「发布中...」应耐心等待落库后再长按置顶');
  assert.equal(mobileClosed, true, '临时手机端标签页必须自动关闭');
  assert.equal(cdpDetached, true, 'CDP 会话必须释放');
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setUserAgentOverride' && c.params?.userAgentMetadata?.mobile === true));
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setDeviceMetricsOverride' && c.params?.mobile === true));
  assert.ok(cdpCalls.some(c => c.method === 'Emulation.setTouchEmulationEnabled' && c.params?.enabled === true));
  assert.ok(cdpCalls.some(c => c.method === 'Input.dispatchTouchEvent' && c.params?.type === 'touchStart' && c.params?.touchPoints?.[0]?.y === 620));
  assert.ok(stepPages.every(p => p === desktopPage), 'step 回调绝不能用已关闭的临时 mobilePage 覆盖桌面 activePages');
});

test('V8.1.92 手机端已发表留言但未弹置顶菜单时，桌面兜底仅补置顶、绝不重复评论', async () => {
  let desktopTyped = false;
  let desktopPinClicked = false;
  let desktopMenuOpened = false;

  const mobilePage = {
    url: () => 'https://m.facebook.com/page1/posts/9002/',
    setViewportSize: async () => {},
    goto: async () => {},
    close: async () => {},
    keyboard: { insertText: async () => {}, press: async () => {} },
    mouse: { click: async () => {}, move: async () => {}, down: async () => {}, up: async () => {} },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_MOBILE_COMMENT_BOX*/')) return { found: true, isEditable: true, bx: 180, by: 860 };
      if (src.includes('/*SUBMIT_MOBILE_COMMENT*/')) return { clicked: true, label: '发送' };
      if (src.includes('/*FIND_MOBILE_POSTED_COMMENT*/')) return { found: true, pending: false, menuBtn: null, pressPoints: [{ x: 180, y: 600 }] };
      if (src.includes('/*CLICK_MOBILE_PIN_SHEET*/')) return { menuOpen: false, clicked: false, items: [] };
      return { found: false, clicked: false };
    },
  };

  const desktopPage = {
    url: () => 'https://www.facebook.com/page1/posts/9002/',
    goto: async () => {},
    keyboard: {
      insertText: async () => { desktopTyped = true; },
      press: async () => {},
    },
    mouse: {
      move: async () => {},
      click: async (x) => { if (x === 520) desktopMenuOpened = true; },
    },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_COMMENT_BOX*/')) return { found: true, bx: 200, by: 400 };
      if (src.includes('/*FIND_POSTED_COMMENT*/')) {
        return { found: true, hoverX: 300, hoverY: 420, hoverRightX: 500, menuBtn: { bx: 520, by: 420, label: '更多' } };
      }
      if (src.includes('/*CLICK_PIN_MENU_ITEM*/')) {
        if (!desktopMenuOpened) return { menuOpen: false, clicked: false, items: [] };
        desktopPinClicked = true;
        return { menuOpen: true, clicked: true, text: '置顶评论', items: ['置顶评论'] };
      }
      if (src.includes('/*VERIFY_PINNED_BADGE*/')) return desktopPinClicked;
      return { found: false, clicked: false };
    },
  };

  const context = { newPage: async () => mobilePage };
  const res = await commentAndPinOnPostInBrowser({
    page: desktopPage,
    context,
    link: 'https://www.facebook.com/page1/posts/9002/',
    commentText: '重要置顶链接 https://example.com/only-once',
    initialDelayMs: 0,
    sleep: async () => {},
  });

  assert.equal(desktopTyped, false, '手机端已发出评论后，桌面兜底严禁重复发表第二条评论');
  assert.equal(res.ok, true);
  assert.equal(res.commented, true);
  assert.equal(res.pinned, true);
});

test('V8.1.92 增长保护「只推迟不跳过」+「② 改前采数判定」全局保存同步并覆盖历史旧快照', async t => {
  // 1. 纯规则层校验：旧版 hot_skip 也附带 deferEdit: true 与 deferDelayMinutes；mergeGlobalDecisionRule 让全局设置覆盖旧快照
  const legacyHot = evaluateAutoEditDecision({
    rule: { hotGuardEnabled: true, hotGuardWindowHours: 1, hotGuardMetric: 'likes', hotGuardThreshold: 50, deferDelayMinutes: 90 },
    liveMetrics: { likes: 120 },
    publishedAt: '2027-01-01T10:20:00.000Z',
    nowMs: Date.parse('2027-01-01T11:00:00.000Z'),
  });
  assert.equal(legacyHot.action, 'hot_skip');
  assert.equal(legacyHot.deferEdit, true);
  assert.equal(legacyHot.deferDelayMinutes, 90);

  const merged = mergeGlobalDecisionRule(
    { hotGuardEnabled: true, deferOnGrowthEnabled: false, deferDelayMinutes: 30, thresholdValue: 999999, promoCtaText: '' },
    {
      globalRuleUpdatedAt: '2027-01-01T12:00:00.000Z',
      hotGuardEnabled: false,
      deferOnGrowthEnabled: true,
      deferWindowMinutes: 45,
      deferGrowthMetric: 'likes',
      deferGrowthDelta: 15,
      deferDelayMinutes: 120,
      thresholdMetric: 'likes',
      thresholdValue: 300,
      promoCtaText: 'https://example.com/global-cta',
    },
  );
  assert.equal(merged.hotGuardEnabled, false);
  assert.equal(merged.deferOnGrowthEnabled, true);
  assert.equal(merged.deferWindowMinutes, 45);
  assert.equal(merged.deferGrowthDelta, 15);
  assert.equal(merged.deferDelayMinutes, 120);
  assert.equal(merged.thresholdValue, 300);
  assert.equal(merged.promoCtaText, 'https://example.com/global-cta');

  // 2. 端到端 Store + Scheduler + BrowserService：
  //    已有历史待改轮次（带旧 hotGuardEnabled: true + 旧推迟 30 分钟），随后用户在全局中心保存推迟 120 分钟 ->
  //    保存立即同步待改轮次快照；执行时即使增长迅猛也只推迟（status 仍为 scheduled，绝不标 skipped）并顺延下一轮！
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8192-global-defer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  const baseNow = Date.parse('2027-01-01T12:00:00.000Z');
  store.update('seed v8192', s => {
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
      published: '2027-01-01T11:20:00.000Z',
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

  // 模拟历史版本排出的 2 轮改帖（带有旧版 hotGuardEnabled: true，deferOnGrowthEnabled: false，旧推迟时长 30 分钟）
  const planned = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1'],
    baseTimeMode: 'now',
    configOverride: {
      offsetsMinutes: [15, 60],
      hotGuardEnabled: true,
      hotGuardThreshold: 50,
      deferOnGrowthEnabled: false,
      deferDelayMinutes: 30,
    },
  });
  assert.equal(planned.created, 2);
  const round1Id = planned.items[0].id;
  const round2Id = planned.items[1].id;
  const round2OrigMs = Date.parse(planned.items[1].scheduledAt);

  // 用户在全局「随机改帖 & 自动改帖中心」的「② 改前采数判定」修改为：60 分钟内点赞 >= 20 则推迟 120 分钟
  const savedCfg = sched.saveAutoEditConfig({
    deferOnGrowthEnabled: true,
    deferWindowMinutes: 60,
    deferGrowthMetric: 'likes',
    deferGrowthDelta: 20,
    deferDelayMinutes: 120,
    thresholdMetric: 'likes',
    thresholdValue: 1000,
    promoCtaText: 'https://example.com/global-link',
  });
  assert.equal(savedCfg.hotGuardEnabled, false);
  assert.ok(savedCfg.globalRuleUpdatedAt);

  // 校验：保存后所有待改轮次的 ruleSnapshot 立刻同步更新！
  const afterSaveEdit1 = store.read().postEdits.find(e => e.id === round1Id);
  assert.equal(afterSaveEdit1.ruleSnapshot.deferOnGrowthEnabled, true);
  assert.equal(afterSaveEdit1.ruleSnapshot.deferDelayMinutes, 120);
  assert.equal(afterSaveEdit1.ruleSnapshot.hotGuardEnabled, false);

  // 同时再放一条未经过 saveAutoEditConfig 同步的“古早残留快照”轮次，验证运行时照样全局生效且绝不 skipped！
  store.update('restore stale hotGuard snapshot on round1', s => {
    const r1 = s.postEdits.find(e => e.id === round1Id);
    r1.ruleSnapshot = { hotGuardEnabled: true, hotGuardThreshold: 50, deferOnGrowthEnabled: false, deferDelayMinutes: 15 };
  });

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
        short_form_video_context: { video: { id: '29828552266765703', play_count: 2500 } },
        feedback: { total_comment_count: 25, share_count_reduced: '6' },
        fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 137 } } } },
      },
    })}</script></html>`,
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*DISMISS_FB_OBSTRUCTIONS*/')) return { clicked: false };
      if (src.includes('/*OPEN_POST_MENU*/')) { openedEditMenu = true; return { clicked: false }; }
      return { articles: [], hasFeed: false };
    },
    bringToFront: async () => {},
    close: async () => {},
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    cookies: async () => [{ name: 'c_user', value: '10001' }, { name: 'i_user', value: '806798102507266' }],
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
    launchContext: async () => context,
  });
  t.after(() => browser.close());

  const { taskId } = browser.editPost(round1Id, { accountId: 'acc_1' });
  const finalTask = await browser.waitForTask(taskId);
  assert.equal(finalTask?.status, 'succeeded', `任务应成功完成，实际：${finalTask?.status} / ${finalTask?.message}`);
  assert.equal(openedEditMenu, false, '增长推迟触发时不应打开编辑菜单');

  const stAfter = store.read();
  const r1After = stAfter.postEdits.find(e => e.id === round1Id);
  const r2After = stAfter.postEdits.find(e => e.id === round2Id);

  assert.equal(r1After.status, 'scheduled', '增长保护命中后绝不可标记 skipped，必须保持 scheduled 等待下一时间点');
  assert.equal(r1After.triggeredAction, 'growth_defer');
  assert.equal(r1After.deferCount, 1);
  assert.equal(Date.parse(r1After.scheduledAt), baseNow + 120 * 60000, '必须严格按全局设置的 120 分钟往后推迟');
  assert.ok(Date.parse(r2After.scheduledAt) >= round2OrigMs + 120 * 60000, '后续轮次同步向后顺延');
});
