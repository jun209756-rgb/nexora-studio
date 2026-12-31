'use strict';
// V8.1.78:
// 1) Muse 免费账号池：沙盒 URL 白名单、提示词本机隐私脱敏、代理凭据加密脱敏、
//    实时配额与限流自动切换、无缝接入 AIService（零 API Key 可用）。
// 2) 自动改帖策略：发帖后多选时间点定时多轮改帖、观看量(views)采集、
//    达标前自动加减 3–5 个表情符号、达标(如 10000 观看量)后自动追加带链接引导语并停止后续轮次。
// 3) 旧版数据库无损迁移（缺少 musePool / autoEditConfig 字段不报错）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const pkg = require('../package.json');
const {
  isAllowedMuseUrl,
  validateProxyUrl,
  sanitizePromptForMuse,
  createMusePoolService,
} = require('../src/main/muse-pool.cjs');
const {
  parseEmojiPaste,
  buildEmojiAdjustedCaption,
  evaluateAutoEditDecision,
  previewAutoEditSequence,
  normalizeAutoEditConfig,
} = require('../src/main/auto-edit-rules.cjs');
const { AIService } = require('../src/main/ai.cjs');
const { Vault } = require('../src/main/vault.cjs');
const { extractPartialMetrics } = require('../src/main/background-collect.cjs');
const { extractMetrics, SELECTORS } = require('../src/main/browser-selectors.cjs');
const { defaultState, validateState } = require('../src/main/domain.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { computeEditMetricsDelta } = require('../src/main/post-edit-summary.cjs');

const wait = () => new Promise(r => setImmediate(r));

function makeStore(extra = {}) {
  let value = {
    ...defaultState(),
    accounts: [{ id: 'acct1', name: 'Test Account', email: 'test@example.invalid', fbid: '500' }],
    pages: [{ id: '806798102507266', name: 'Demo Page' }],
    groups: [],
    posts: [{ id: 'p1', foreign: '祝福大家今天平安顺利', zh: '祝福', drive: '' }],
    bindings: [{ page: '806798102507266', account: 'acct1' }],
    ...extra,
  };
  return {
    read: () => structuredClone(value),
    update: (_label, fn) => {
      const next = structuredClone(value);
      fn(next);
      value = next;
      return structuredClone(value);
    },
  };
}

test('V8.1.78: 版本号升级至 8.1.78', () => {
  assert.equal(pkg.version, '8.1.78');
});

test('V8.1.78 Muse 隐私硬隔离: URL 白名单、本机信息脱敏、代理凭据加密保存与日志脱敏', () => {
  // 1) 官方域名白名单
  assert.equal(isAllowedMuseUrl('https://muse.ai'), true);
  assert.equal(isAllowedMuseUrl('https://www.meta.ai/chat'), true);
  assert.equal(isAllowedMuseUrl('https://auth.meta.com/login'), true);
  assert.equal(isAllowedMuseUrl('http://muse.ai'), false);
  assert.equal(isAllowedMuseUrl('file:///C:/Users/admin/secret.txt'), false);
  assert.equal(isAllowedMuseUrl('https://evil.example.com/phish'), false);
  assert.equal(isAllowedMuseUrl('https://user:pass@muse.ai'), false);

  // 2) 代理格式校验与密码遮盖
  const px = validateProxyUrl('http://alice:SuperSecretPass99@198.51.100.10:8080');
  assert.equal(px.proxyRules, 'http://198.51.100.10:8080');
  assert.equal(px.username, 'alice');
  assert.equal(px.password, 'SuperSecretPass99');
  assert.equal(px.display, 'http://***@198.51.100.10:8080');
  assert.doesNotMatch(px.display, /SuperSecretPass99/);
  assert.throws(() => validateProxyUrl('file:///etc/passwd'));

  // 3) 提示词脱敏：剥离本机路径、Cookie、API Key 与邮箱
  const dirty = '请点击按钮 [2]。本地文件 C:\\Users\\Admin\\Desktop\\secret.mp4 /Users/bob/docs/a.txt Cookie c_user=615999; xs=abc123token Key AIzaSyD1234567890abcdefghijk 邮箱 boss@example.com';
  const clean = sanitizePromptForMuse(dirty);
  assert.doesNotMatch(clean, /Desktop|secret\.mp4|bob\/docs|615999|abc123token|AIzaSyD|boss@example\.com/);
  assert.match(clean, /严格隔离规则/);

  // 4) Vault 加密存代理密码并自动加入 redact 集合
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-vault-v8177-'));
  try {
    const fakeSafe = {
      isEncryptionAvailable: () => true,
      encryptString: s => Buffer.from(s, 'utf8'),
      decryptString: b => Buffer.from(b).toString('utf8'),
    };
    const vault = new Vault({ dataDir: dir, safeStorage: fakeSafe });
    vault.saveMuseProxy('muse_1', 'http://alice:MyProxySecret888@198.51.100.10:8080');
    assert.equal(vault.getMuseProxy('muse_1'), 'http://alice:MyProxySecret888@198.51.100.10:8080');
    assert.doesNotMatch(vault.redact('err http://alice:MyProxySecret888@198.51.100.10:8080'), /MyProxySecret888/);
    vault.deleteMuseProxy('muse_1');
    assert.equal(vault.getMuseProxy('muse_1'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V8.1.78 Muse 免费账号池: 额度统计、多账号轮询、限流自动切换，且零 API Key 下无缝驱动 AIService', async () => {
  const store = makeStore();
  let now = Date.parse('2026-12-31T18:00:00.000Z');
  const calls = [];
  let failFirstRateLimit = true;

  const pool = createMusePoolService({
    store,
    clock: () => now,
    askImpl: async ({ account, prompt }) => {
      calls.push({ id: account.id, prompt });
      now += 850;
      if (account.id === 'muse_a' && failFirstRateLimit) {
        failFirstRateLimit = false;
        throw Object.assign(new Error('rate limited'), { code: 'rate_limit' });
      }
      return '{"found":true,"markId":3,"reason":"命中编辑按钮"}';
    },
  });

  await pool.saveAccount({ id: 'muse_a', name: 'Muse 助手-01号', quotaPerMinute: 20, quotaPerDay: 500, enabled: true });
  await pool.saveAccount({ id: 'muse_b', name: 'Muse 助手-02号', quotaPerMinute: 20, quotaPerDay: 500, enabled: true });
  // 模拟两个账号已登录就绪
  store.update('mark ready', s => {
    for (const a of s.musePool.accounts) a.status = 'ready';
  });
  pool.saveConfig({ enabled: true, preferOverApiKeys: true });

  // 零 Gemini / Groq Key 下，AIService 自动识别 Muse 账号池可用并直接路由到 Muse
  const emptyVault = { getKeys: () => ({ gemini: [], groq: [], geminiHealth: [], groqHealth: [] }), redact: x => x };
  const ai = new AIService({ store, vault: emptyVault, musePool: pool });
  assert.equal(ai.hasAssistKey(), true);

  const r1 = await ai.locateUIElement({ prompt: '定位按钮，本机路径 C:\\Users\\Test\\a.txt', purpose: '测试定位' });
  assert.equal(r1.provider, 'muse-pool');
  assert.equal(r1.model, 'Muse 助手-02号', '01号限流后应自动切换至02号完成定位');
  assert.doesNotMatch(calls[0].prompt, /C:\\Users\\Test/);

  const snap = pool.getSnapshot();
  assert.equal(snap.summary.totalAccounts, 2);
  assert.equal(snap.summary.cooldownCount, 1, '01号应进入限流冷却');
  assert.equal(snap.summary.readyCount, 1, '02号仍保持就绪');
  assert.equal(snap.summary.todaySuccess, 1);
  assert.equal(snap.summary.todayFailed, 1);
  assert.equal(snap.summary.totalDayQuota, 1000);
  assert.equal(snap.summary.totalDayRemaining, 998);
  pool.close();
});

test('V8.1.78 观看量采集 + 自动改帖规则: 达标前加减 3-5 个表情，达到 10000 观看量自动追加带链接引导语', () => {
  // 1) Reels HTML 与 DOM 均支持观看量 (views) 解析
  const reelUrl = 'https://www.facebook.com/reel/1108338042218931/';
  const html = `<html><body><script type="application/json">${JSON.stringify({
    creation_story: {
      short_form_video_context: { video: { id: '1108338042218931', play_count: 12500 } },
      feedback: { total_comment_count: 9, share_count_reduced: '4' },
      fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 88 } } } },
    },
  })}</script></body></html>`;
  const parsed = extractPartialMetrics(html, reelUrl);
  assert.equal(parsed.views, 12500);
  assert.deepEqual([parsed.likes, parsed.comments, parsed.shares], [88, 9, 4]);

  const domMetrics = extractMetrics(['10.5K views', 'All reactions: 120', '15 comments', '6 shares']);
  assert.equal(domMetrics.views, 10500);
  assert.equal(domMetrics.likes, 120);

  // 2) 表情符号粘贴解析保留复合 emoji
  assert.deepEqual(parseEmojiPaste('✨🔥❤️🕊️ abc 123 ✨'), ['✨', '🔥', '❤️', '🕊️']);

  // 3) 达标前多次加减 3-5 个表情，绝不破坏原正文，且包含“增加”和“减少”
  const cfg = normalizeAutoEditConfig({
    enabled: true,
    offsetsMinutes: [60, 180, 360],
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '👉 点击领取完整版：https://example.com/go',
    promoCtaPosition: 'append',
    stopAfterThreshold: true,
    emojiMinCount: 3,
    emojiMaxCount: 5,
  });

  const base = '愿今天的好运与平安常伴你左右';
  const r1 = evaluateAutoEditDecision({ rule: cfg, liveMetrics: { views: 1200 }, baseCaption: base, currentCaption: base, rng: () => 0.4 });
  assert.equal(r1.action, 'emoji_adjust');
  assert.ok(r1.emojiDelta >= 3 && r1.emojiDelta <= 5, `第 1 轮应增加 3-5 个表情，实际 ${r1.emojiDelta}`);
  assert.ok(r1.nextCaption.startsWith(base));
  assert.ok(!r1.nextCaption.includes('https://example.com/go'));

  // 第 2 轮已有很多表情时，可自动减少 3-5 个表情
  const heavy = `${base} ✨🔥❤️🙏🌟💫🙌💐`;
  const r2 = buildEmojiAdjustedCaption({ baseCaption: base, currentCaption: heavy, emojiTable: cfg.emojiTable, minCount: 3, maxCount: 5, rng: () => 0.3 });
  assert.equal(r2.direction, 'remove');
  assert.ok(r2.deltaCount >= 3 && r2.deltaCount <= 5);
  assert.ok(r2.nextCaption.startsWith(base));

  // 达到 10,000 观看量后自动追加用户提供的带链接引导语并要求停止后续轮次
  const rHit = evaluateAutoEditDecision({ rule: cfg, liveMetrics: { views: 10500 }, baseCaption: base, currentCaption: r1.nextCaption });
  assert.equal(rHit.action, 'promo_cta');
  assert.equal(rHit.reachedThreshold, true);
  assert.equal(rHit.stopRemaining, true);
  assert.equal(rHit.nextCaption, `${base}\n\n👉 点击领取完整版：https://example.com/go`);

  // 预览生成器返回多轮 + 达标演示轮
  const demo = previewAutoEditSequence({ rule: cfg, sampleCaption: base, rounds: 2 });
  assert.equal(demo.length, 3);
  assert.equal(demo[2].reachedThreshold, true);
});

test('V8.1.78 端到端自动改帖调度: 第1轮未达标加表情，第2轮达10000观看量自动挂引导语并取消第3轮', async t => {
  const reelUrl = 'https://www.facebook.com/reel/1108338042218931/';
  const baseCaption = '早安祝福，愿平安喜乐';
  let liveViews = 3500;
  let editorText = baseCaption;

  const makePageHtml = views => `<html><body><script type="application/json">${JSON.stringify({
    creation_story: {
      short_form_video_context: { video: { id: '1108338042218931', play_count: views } },
      feedback: { total_comment_count: 12, share_count_reduced: '5' },
      fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 90 } } } },
    },
  })}</script></body></html>`;

  const makeMockContext = () => {
    const context = new EventEmitter();
    let url = 'about:blank';
    let closed = false;
    let dialogOpen = false;
    const empty = { count: async () => 0, nth() { return this; }, isVisible: async () => false };
    const editorLoc = {
      count: async () => (dialogOpen ? 1 : 0),
      nth() { return this; },
      isVisible: async () => dialogOpen,
      getAttribute: async () => '编辑描述',
      innerText: async () => editorText,
      click: async () => {},
      fill: async val => { editorText = String(val); },
    };
    const dialogLoc = {
      count: async () => (dialogOpen ? 1 : 0),
      nth() { return this; },
      isVisible: async () => dialogOpen,
      locator: () => editorLoc,
    };
    const page = {
      url: () => url,
      isClosed: () => closed,
      goto: async next => { url = next; },
      reload: async () => {},
      bringToFront: async () => {},
      locator: sel => {
        if (sel === SELECTORS.authenticated) return { count: async () => 1, nth() { return this; }, isVisible: async () => true };
        if (sel === '[role="dialog"]') return dialogLoc;
        return empty;
      },
      getByRole: () => empty,
      keyboard: { press: async () => {}, insertText: async txt => { editorText = String(txt); } },
      mouse: { move: async () => {}, click: async () => {} },
      content: async () => makePageHtml(liveViews),
      evaluate: async (fn, arg) => {
        const src = String(fn || '');
        if (src.includes('OPEN_POST_MENU')) return { clicked: true, label: '更多', bx: 500, by: 200, totalCandidates: 1 };
        if (src.includes('CLICK_EDIT_POST_MENU')) { dialogOpen = true; return { menuOpen: true, clicked: true, text: '编辑 Reel', bx: 520, by: 260, items: ['编辑 Reel'] }; }
        if (src.includes('CLICK_MATCHING_BTN') || Array.isArray(arg?.patternSources)) { dialogOpen = false; return { clicked: true, text: '保存', bx: 550, by: 600 }; }
        return undefined;
      },
    };
    Object.assign(context, {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [{ name: 'c_user', value: '500' }, { name: 'i_user', value: '806798102507266' }],
      setDefaultTimeout: () => {},
      close: async () => { closed = true; context.emit('close'); },
    });
    return context;
  };

  let now = Date.parse('2026-12-31T10:00:00.000Z');
  const rec = {
    id: 'rec_auto_1',
    page: '806798102507266',
    post: 'p1',
    target: '@page',
    link: reelUrl,
    published: new Date(now).toISOString(),
    likes: 10,
    comments: 1,
    shares: 0,
    views: 500,
    captured: new Date(now).toISOString(),
    history: [],
    contentSnapshot: { caption: baseCaption, known: true },
  };
  const store = makeStore({ records: [rec] });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8177-e2e-'));
  const browser = createBrowserService({
    store,
    dataDir,
    vault: { getAccount: async () => ({}), redact: x => x },
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    launchContext: async () => makeMockContext(),
    sleep: wait,
  });
  const sched = createPostEditScheduler({ store, browser, autoTick: false, clock: () => now });
  t.after(async () => {
    sched.close();
    await browser.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // 1) 配置并启用自动改帖规则（发帖后 1h / 3h / 6h 三轮，达 10000 观看量挂引导语）
  sched.saveAutoEditConfig({
    enabled: true,
    offsetsMinutes: [60, 180, 360],
    thresholdMetric: 'views',
    thresholdValue: 10000,
    promoCtaText: '👉 立即点这里查看：https://example.com/offer',
    promoCtaPosition: 'append',
    stopAfterThreshold: true,
    emojiMinCount: 3,
    emojiMaxCount: 5,
  });

  const enrolled = sched.autoEnrollPublishedRecord('rec_auto_1');
  assert.equal(enrolled.enrolled, 3, '应自动为新发帖安排 3 轮定时改帖');

  // 2) 快进 61 分钟 -> 第 1 轮执行（观看量 3500 < 10000 -> 自动加 3-5 个表情）
  now += 61 * 60000;
  liveViews = 3500;
  const d1 = await sched.tick();
  assert.equal(d1.dispatched, 1);
  const t1 = browser.listTasks().find(x => x.type === 'edit-post');
  const res1 = await browser.waitForTask(t1.id);
  assert.equal(res1.status, 'succeeded', JSON.stringify(res1));
  await sched.onBrowserTaskDone(res1);

  const editsAfter1 = store.read().postEdits;
  assert.equal(editsAfter1[0].status, 'succeeded');
  assert.equal(editsAfter1[0].triggeredAction, 'emoji_adjust');
  assert.ok(editsAfter1[0].emojiDelta >= 3 && editsAfter1[0].emojiDelta <= 5);
  assert.equal(editsAfter1[0].beforeMetrics.views, 3500);
  assert.equal(editsAfter1[1].status, 'scheduled');
  assert.equal(editsAfter1[2].status, 'scheduled');

  // 3) 快进到 181 分钟 -> 第 2 轮执行（观看量 12800 >= 10000 -> 自动挂带链接引导语并取消第 3 轮）
  now += 120 * 60000;
  liveViews = 12800;
  const d2 = await sched.tick();
  assert.equal(d2.dispatched, 1);
  const t2 = browser.listTasks().filter(x => x.type === 'edit-post')[0];
  const res2 = await browser.waitForTask(t2.id);
  assert.equal(res2.status, 'succeeded', JSON.stringify(res2));
  await sched.onBrowserTaskDone(res2);

  const finalState = store.read();
  const editsAfter2 = finalState.postEdits;
  assert.equal(editsAfter2[1].status, 'succeeded');
  assert.equal(editsAfter2[1].triggeredAction, 'promo_cta');
  assert.equal(editsAfter2[1].newCaption, `${baseCaption}\n\n👉 立即点这里查看：https://example.com/offer`);
  assert.equal(editsAfter2[2].status, 'canceled', '达标并加引导语后应自动停止剩余第 3 轮');
  assert.equal(finalState.records[0].views, 12800);

  // 改后增量对比包含 views
  const diff = computeEditMetricsDelta(editsAfter1[0], finalState.records[0]);
  assert.equal(diff.delta.views, 12800 - 3500);
});

test('V8.1.78 兼容性: 缺少 musePool / autoEditConfig 的旧版工作区状态可无损迁移校验通过', () => {
  const legacy = defaultState();
  delete legacy.musePool;
  delete legacy.autoEditConfig;
  delete legacy.postEdits;
  assert.doesNotThrow(() => validateState(legacy));
  assert.equal(legacy.musePool.enabled, false);
  assert.equal(legacy.autoEditConfig.thresholdValue, 10000);
  assert.ok(legacy.autoEditConfig.emojiTable.length >= 10);
});
