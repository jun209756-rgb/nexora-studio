'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  createDomain,
  defaultState,
  validateState,
  isAccountInCooldown,
} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const {
  createBrowserService,
  detectAccountRestriction,
  detectComposerRestriction,
  isAccountSwitchableError,
} = require('../src/main/browser.cjs');
const {
  recordAiVisionRequest,
  locateTargetWithAI,
  diagnoseScreenWithAI,
} = require('../src/main/browser-ai-vision.cjs');
const {nurtureAccountBrowse} = require('../src/main/browser-warmup.cjs');

function memoryStore(initial) {
  let current = structuredClone(initial || defaultState());
  return {
    read: () => structuredClone(current),
    update: (_label, fn) => {
      const next = structuredClone(current);
      fn(next);
      validateState(next);
      current = next;
    },
  };
}

function makeLogger() {
  const entries = [];
  return {
    entries,
    info(event, message) { entries.push({level: 'info', event, message: String(message || '')}); },
    warn(event, message) { entries.push({level: 'warn', event, message: String(message || '')}); },
    error(event, message) { entries.push({level: 'error', event, message: String(message || '')}); },
    logErrorDetailed(detail) { entries.push({level: 'error', event: detail?.event || 'error', message: detail?.message || '', detail}); },
    clean(s) { return String(s || ''); },
  };
}

test('V8.1.32: exact mobile-verify restriction modal text detected by both account and composer detectors', () => {
  const cnScreenshot = 'Tumane u srcu 在你的移动设备上打开 Facebook 以验证你的身份 由于出现异常活动，特定操作已被限制。 详细了解 确定';
  const twScreenshot = '在你的行動裝置上開啟 Facebook 以驗證你的身分 由於出現異常活動，特定操作已被限制。';
  const enScreenshot = 'Open Facebook on your mobile device to verify your identity. Due to unusual activity, certain actions are restricted.';

  for (const sample of [cnScreenshot, twScreenshot, enScreenshot]) {
    const accRes = detectAccountRestriction('https://www.facebook.com/groups/900000000000103', sample);
    assert.equal(accRes.restricted, true, 'detectAccountRestriction should flag restricted for: ' + sample);
    assert.ok(accRes.matched, 'detectAccountRestriction should include matched text');
    const compRes = detectComposerRestriction(sample);
    assert.equal(compRes.restricted, true, 'detectComposerRestriction should flag restricted for: ' + sample);
  }
  assert.equal(isAccountSwitchableError('由于出现异常活动，特定操作已被限制'), true);
  assert.equal(isAccountSwitchableError('在你的移动设备上打开 Facebook 以验证你的身份'), true);
  const normalRes = detectAccountRestriction('https://www.facebook.com/groups/123', '欢迎来到正常公开小组，讨论日常分享');
  assert.equal(normalRes.restricted, false);
});

test('V8.1.32: enterAccountCooldown freezes restricted account, transfers all unsubmitted same-Page jobs, preserves submitted jobs, and restoreAccount recovers cleanly', () => {
  const s = defaultState();
  s.pages.push({id: '900000000000112', name: '正统之光', maxConcurrentBrowsers: 2});
  s.groups.push({id: '900000000000103', name: 'Tumane u srcu'});
  s.posts.push(
    {id: 'post_1', foreign: '测试帖文内容 1', zh: ''},
    {id: 'post_2', foreign: '测试帖文内容 2', zh: ''},
    {id: 'post_3', foreign: '测试帖文内容 3', zh: ''},
    {id: 'post_4', foreign: '测试帖文内容 4', zh: ''},
  );
  s.accounts.push(
    {id: 'acc_bad', name: '受限号', email: 'bad@example.com', status: 'verified'},
    {id: 'acc_ok1', name: '正常号1', email: 'ok1@example.com', status: 'verified'},
    {id: 'acc_ok2', name: '正常号2', email: 'ok2@example.com', status: 'verified'},
  );
  s.bindings.push(
    {page: '900000000000112', account: 'acc_bad'},
    {page: '900000000000112', account: 'acc_ok1'},
    {page: '900000000000112', account: 'acc_ok2'},
  );
  s.jobs.push(
    {id: 'job_armed_1', post: 'post_1', page: '900000000000112', target: '900000000000103', account: 'acc_bad', accounts: ['acc_bad', 'acc_ok1'], status: 'armed', mode: 'automatic', time: '2026-12-01T10:00:00.000Z', armedAt: '2026-12-01T09:00:00.000Z', caption: 'A'},
    {id: 'job_queued_2', post: 'post_2', page: '900000000000112', target: '@page', account: 'acc_bad', accounts: ['acc_bad'], status: 'queued', mode: 'automatic', time: '2026-12-01T10:05:00.000Z', caption: 'B'},
    {id: 'job_posted_keep', post: 'post_3', page: '900000000000112', target: '@page', account: 'acc_bad', accounts: ['acc_bad'], status: 'posted', mode: 'automatic', time: '2026-12-01T08:00:00.000Z', submissionAttemptedAt: '2026-12-01T08:00:10.000Z', caption: 'C'},
    {id: 'job_review_keep', post: 'post_4', page: '900000000000112', target: '@page', account: 'acc_bad', accounts: ['acc_bad'], status: 'needs_review', mode: 'automatic', time: '2026-12-01T08:30:00.000Z', submissionAttemptedAt: '2026-12-01T08:30:10.000Z', caption: 'D'},
  );

  const store = memoryStore(s);
  const domain = createDomain(store);

  const res = domain.enterAccountCooldown('acc_bad', {reason: '在你的移动设备上打开 Facebook 以验证你的身份（由于出现异常活动，特定操作已被限制）'});
  assert.equal(res.accountId, 'acc_bad');
  assert.equal(res.transferred, 2);
  assert.equal(res.paused, 0);

  const after = store.read();
  const badAcc = after.accounts.find(a => a.id === 'acc_bad');
  assert.equal(badAcc.status, 'account_restricted');
  assert.equal(badAcc.cooldown, true);
  assert.ok(badAcc.restrictedAt);
  assert.equal(isAccountInCooldown(badAcc), true);

  const j1 = after.jobs.find(j => j.id === 'job_armed_1');
  const j2 = after.jobs.find(j => j.id === 'job_queued_2');
  assert.notEqual(j1.account, 'acc_bad');
  assert.notEqual(j2.account, 'acc_bad');
  assert.equal(j1.accounts.includes('acc_bad'), false);
  assert.equal(j2.accounts.includes('acc_bad'), false);

  // Already submitted / posted jobs stay untouched on their original account
  assert.equal(after.jobs.find(j => j.id === 'job_posted_keep').account, 'acc_bad');
  assert.equal(after.jobs.find(j => j.id === 'job_review_keep').account, 'acc_bad');

  // Cooldown audit log written
  assert.ok(after.logs.some(l => l.category === 'account-cooldown' && /受限冷却/.test(l.text)));

  // If ALL remaining accounts enter cooldown, remaining unsubmitted jobs pause cleanly
  domain.enterAccountCooldown('acc_ok1', {reason: 'restricted 1'});
  const resLast = domain.enterAccountCooldown('acc_ok2', {reason: 'restricted 2'});
  assert.equal(resLast.paused, 2);
  const allPaused = store.read();
  assert.equal(allPaused.jobs.find(j => j.id === 'job_armed_1').status, 'paused');
  assert.equal(allPaused.jobs.find(j => j.id === 'job_queued_2').status, 'paused');

  // Manual restore clears cooldown cleanly
  const restored = domain.restoreAccount('acc_bad');
  assert.equal(restored.id, 'acc_bad');
  assert.equal(restored.cooldown, false);
  const restoredAcc = store.read().accounts.find(a => a.id === 'acc_bad');
  assert.equal(restoredAcc.status, 'verified');
  assert.equal(restoredAcc.cooldown, false);
  assert.equal(isAccountInCooldown(restoredAcc), false);
});

test('V8.1.32: scheduler skips cooldown accounts, reassigns due job to healthy bound account, and pauses if all bound accounts are in cooldown', async () => {
  const nowMs = Date.parse('2026-12-01T10:10:00.000Z');
  const s = defaultState();
  s.pages.push({id: '100001', name: '专页A', maxConcurrentBrowsers: 2});
  s.posts.push({id: 'post_1', foreign: 'Hello world', zh: ''});
  s.accounts.push(
    {id: 'acc_cool', name: '冷却号', status: 'account_restricted', cooldown: true},
    {id: 'acc_good', name: '健康号', status: 'verified', cooldown: false},
  );
  s.bindings.push(
    {page: '100001', account: 'acc_cool'},
    {page: '100001', account: 'acc_good'},
  );
  s.jobs.push({
    id: 'job_due_1',
    post: 'post_1',
    page: '100001',
    target: '@page',
    account: 'acc_cool',
    accounts: ['acc_cool'],
    status: 'armed',
    mode: 'automatic',
    armedAt: '2026-12-01T10:00:00.000Z',
    time: '2026-12-01T10:09:00.000Z',
    caption: 'Hello world',
  });

  const store = memoryStore(s);
  const prepared = [];
  const fakeBrowser = {
    listTasks: () => [],
    queueStatus: () => ({maxBrowsers: 3, running: 0, waiting: 0, runningTasks: [], waitingTasks: []}),
    prepare: (id, opts) => { prepared.push({id, opts}); return {taskId: 'task_' + id}; },
  };
  const scheduler = createScheduler({store, browser: fakeBrowser, now: () => nowMs, autoTick: false, logger: makeLogger()});
  await scheduler.tick();
  scheduler.close();

  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].id, 'job_due_1');
  assert.equal(prepared[0].opts.accountId, 'acc_good', 'scheduler must dispatch on healthy account instead of cooldown account');
  assert.equal(store.read().jobs.find(j => j.id === 'job_due_1').account, 'acc_good');

  // Case 2: All bound accounts in cooldown -> scheduler pauses job and never calls prepare
  const s2 = defaultState();
  s2.pages.push({id: '100002', name: '专页B', maxConcurrentBrowsers: 1});
  s2.posts.push({id: 'post_2', foreign: 'Blocked', zh: ''});
  s2.accounts.push({id: 'acc_only_cool', name: '唯一受限号', status: 'account_restricted', cooldown: true});
  s2.bindings.push({page: '100002', account: 'acc_only_cool'});
  s2.jobs.push({
    id: 'job_due_2',
    post: 'post_2',
    page: '100002',
    target: '@page',
    account: 'acc_only_cool',
    accounts: ['acc_only_cool'],
    status: 'armed',
    mode: 'automatic',
    armedAt: '2026-12-01T10:00:00.000Z',
    time: '2026-12-01T10:09:00.000Z',
    caption: 'Blocked',
  });
  const store2 = memoryStore(s2);
  const prepared2 = [];
  const scheduler2 = createScheduler({
    store: store2,
    browser: {...fakeBrowser, prepare: (id, opts) => { prepared2.push({id, opts}); return {taskId: 't2'}; }},
    now: () => nowMs,
    autoTick: false,
    logger: makeLogger(),
  });
  await scheduler2.tick();
  scheduler2.close();

  assert.equal(prepared2.length, 0, 'must never launch a cooldown account');
  assert.equal(store2.read().jobs.find(j => j.id === 'job_due_2').status, 'paused');
});

test('V8.1.32: AI Vision locateTargetWithAI and diagnoseScreenWithAI write structured AI 视觉请求记录 logs without leaking keys', async () => {
  const store = memoryStore();
  const logger = makeLogger();
  const fakePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');

  const fakePage = {
    url: () => 'https://www.facebook.com/groups/900000000000103',
    screenshot: async () => fakePng,
    viewportSize: () => ({width: 1280, height: 800}),
    evaluate: async () => ({vw: 1280, vh: 800, text: '写点什么', aria: '写点什么'}),
  };

  let callNo = 0;
  const fakeAi = {
    hasAssistKey: () => true,
    locateUIElement: async () => {
      callNo++;
      if (callNo === 1) {
        return {
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          text: JSON.stringify({found: true, markId: 1, reason: '命中按钮 #1'}),
        };
      }
      return {
        provider: 'groq',
        model: 'meta-llama/llama-4-scout-17b-16e-instruct',
        text: JSON.stringify({status: 'restricted', reason: '页面弹出移动设备身份验证受限弹窗，特定操作已被限制', dismissBox: null}),
      };
    },
  };

  const locRes = await locateTargetWithAI(fakePage, fakeAi, {
    purpose: 'open-group-composer',
    goal: '点击写点什么打开小组发帖编辑器',
    preScanned: {
      vw: 1280,
      vh: 800,
      modalDetected: false,
      modalRect: null,
      candidates: [{id: 1, text: '写点什么…', aria: '写点什么', tag: 'div', role: 'button', enabled: true, x: 300, y: 400, w: 280, h: 42, cx: 440, cy: 421, inModal: false, topHit: true}],
    },
    logger,
    store,
    jobId: 'job_test_ai',
    accountId: 'acc_1',
    accountName: '测试号',
  });
  assert.equal(locRes.ok, true);
  assert.equal(locRes.cx, 440);

  const diagRes = await diagnoseScreenWithAI(fakePage, fakeAi, {
    purpose: 'restriction-modal-diagnose',
    contextNote: '点击写点什么超时且被遮罩层拦截',
    logger,
    store,
    jobId: 'job_test_ai',
    accountId: 'acc_1',
    accountName: '测试号',
  });
  assert.equal(diagRes.ok, true);
  assert.equal(diagRes.status, 'restricted');

  // Verify both logger & store.logs received structured AI Vision audit entries
  const aiRuntimeLogs = logger.entries.filter(e => e.event === 'AI 视觉请求记录');
  assert.ok(aiRuntimeLogs.length >= 2, 'Error Terminal logger must contain AI 视觉请求记录 entries');
  const aiStoreLogs = store.read().logs.filter(l => l.category === 'ai-vision');
  assert.ok(aiStoreLogs.length >= 2, 'Workspace store.logs must contain category: ai-vision entries');
  assert.ok(aiStoreLogs.some(l => /gemini/i.test(l.text) && /open-group-composer/.test(l.text)));
  assert.ok(aiStoreLogs.some(l => /groq/i.test(l.text) && /账号受限/.test(l.text)));

  // Verify direct helper recordAiVisionRequest works cleanly too
  recordAiVisionRequest({store, logger, record: {purpose: 'unit-check', provider: 'gemini', model: 'gemini-2.5-flash', ok: false, durationMs: 120, error: '未配置密钥'}});
  assert.ok(store.read().logs.some(l => l.category === 'ai-vision' && /unit-check/.test(l.text)));
});

test('V8.1.32: nurtureAccountBrowse emits onProgress with endsAt and round metadata for live countdown', async () => {
  const progressEvents = [];
  const fakePage = {
    goto: async () => {},
    evaluate: async () => null,
    mouse: {wheel: async () => {}, move: async () => {}, click: async () => {}},
    waitForTimeout: async () => {},
    url: () => 'https://www.facebook.com/',
  };

  const res = await nurtureAccountBrowse(fakePage, {
    sleep: async () => {},
    step: async () => {},
    onProgress: evt => progressEvents.push(evt),
    frequencyMode: 'rounds',
    rounds: 2,
    browseHomeFeed: true,
    browseGroupPool: false,
    openPostsToRead: false,
    allowLike: false,
  });

  assert.equal(res.roundsCompleted, 2);
  assert.ok(progressEvents.length >= 2, 'must emit initial + per-round progress');
  assert.equal(progressEvents[0].mode, 'rounds');
  assert.equal(progressEvents[0].totalRounds, 2);
  assert.ok(Date.parse(progressEvents[0].endsAt) > Date.parse(progressEvents[0].startedAt), 'endsAt must be in the future of startedAt');
});

test('V8.1.32: browser service blocks cooldown accounts in nurtureAccounts and auto-transfers prepare() to healthy bound account', async () => {
  const s = defaultState();
  s.pages.push({id: '900000000000112', name: '正统之光'});
  s.posts.push({id: 'post_1', foreign: 'test', zh: ''});
  s.accounts.push(
    {id: 'acc_cool', name: '受限号', status: 'account_restricted', cooldown: true},
    {id: 'acc_ok', name: '健康号', status: 'verified', cooldown: false},
  );
  s.bindings.push(
    {page: '900000000000112', account: 'acc_cool'},
    {page: '900000000000112', account: 'acc_ok'},
  );
  s.jobs.push({
    id: 'job_manual_1',
    post: 'post_1',
    page: '900000000000112',
    target: '@page',
    account: 'acc_cool',
    accounts: ['acc_cool'],
    status: 'armed',
    mode: 'automatic',
    armedAt: '2026-12-01T09:00:00.000Z',
    time: '2026-12-01T10:00:00.000Z',
    caption: 'test',
  });
  const store = memoryStore(s);
  const service = createBrowserService({
    store,
    vault: {readAccount: () => ({password: '', totp: ''})},
    dataDir: path.join(ROOT, '.tmp-v8132-test'),
    media: {pathFor: () => '', ensurePost: async () => ({})},
    logger: makeLogger(),
    launchContext: async () => ({pages: () => [], cookies: async () => [], close: async () => {}}),
  });

  // 1. Direct nurtureAccount on cooldown account throws
  assert.throws(() => service.nurtureAccount('acc_cool'), /受限冷却期/);

  // 2. Batch nurtureAccounts with only cooldown accounts throws
  assert.throws(() => service.nurtureAccounts(['acc_cool']), /受限冷却期/);

  // 3. prepare() on a job whose account is in cooldown automatically reassigns to healthy bound account
  const prep = service.prepare('job_manual_1', {submit: false});
  assert.ok(prep.taskId);
  const jobAfter = store.read().jobs.find(j => j.id === 'job_manual_1');
  assert.equal(jobAfter.account, 'acc_ok');
  await service.close();
});

test('V8.1.32: static IPC, UI cooldown restore, live nurture countdown, AI Vision log filter, and version 8.1.32 checks', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.53');

  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const ui = fs.readFileSync(path.join(ROOT, 'src/renderer/ui.jsx'), 'utf8');
  const mgmt = fs.readFileSync(path.join(ROOT, 'src/renderer/Management.jsx'), 'utf8');
  const nurtureUi = fs.readFileSync(path.join(ROOT, 'src/renderer/NurtureStudio.jsx'), 'utf8');
  const settingsUi = fs.readFileSync(path.join(ROOT, 'src/renderer/Settings.jsx'), 'utf8');
  const consoleUi = fs.readFileSync(path.join(ROOT, 'src/renderer/ErrorConsole.jsx'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');

  assert.ok(preload.includes("'accounts:restore'"), 'preload must whitelist accounts:restore');
  assert.ok(main.includes("case 'accounts:restore':"), 'main.cjs must handle accounts:restore');
  assert.ok(ui.includes("account_restricted:'受限冷却中'"), 'ui.jsx statusNames must map account_restricted');
  assert.ok(mgmt.includes("'accounts:restore'") && mgmt.includes('解除冷却 · 恢复账号'), 'Management.jsx must expose manual cooldown restore button');
  assert.ok(nurtureUi.includes('formatCountdownHMS') && nurtureUi.includes('nurtureProgress') && nurtureUi.includes('养号倒计时'), 'NurtureStudio.jsx must render live nurture countdown');
  assert.ok(nurtureUi.includes('!isRunning && !isCooldown && stat.lastStatus'), 'NurtureStudio.jsx must suppress stale nurture errors while running');
  assert.ok(nurtureUi.includes("'accounts:restore'"), 'NurtureStudio.jsx must expose manual restore button for restricted accounts');
  assert.ok(settingsUi.includes('AI 视觉请求记录') && settingsUi.includes("'ai-vision'"), 'LogsView must filter AI 视觉请求记录');
  assert.ok(consoleUi.includes('仅 AI 视觉') && consoleUi.includes('onlyAiVision'), 'ErrorConsole must expose AI Vision filter');
  assert.ok(browserSrc.includes('probePageAccountRestriction') && browserSrc.includes('enterAccountCooldown'), 'browser.cjs must wire probePageAccountRestriction and enterAccountCooldown');
});
