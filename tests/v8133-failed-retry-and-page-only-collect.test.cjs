'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const {
  createDomain,
  defaultState,
  validateState,
  resolveFailedJobRetrySettings,
  isRetryablePublishFailure,
  rankHealthyAccountsForPage,
  isPagePublishRecord,
} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const {createBrowserService} = require('../src/main/browser.cjs');
const {AIService, evidence} = require('../src/main/ai.cjs');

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

function seedRetryWorkspace() {
  const s = defaultState();
  s.settings.defaultPageIntervalMinutes = 0;
  s.settings.failedJobRetryEnabled = true;
  s.settings.failedJobRetryDelayMinutes = 5;
  s.settings.failedJobMaxRetries = 3;

  s.pages.push({id: '900000000000112', name: 'Marija Marković', url: 'https://www.facebook.com/900000000000112'});
  s.groups.push({id: '900000000000103', name: 'Tumane u srcu', url: 'https://www.facebook.com/groups/900000000000103'});
  s.pools.push({page: '900000000000112', group: '900000000000103', enabled: true});

  s.accounts.push(
    {id: 'acc_dona', name: 'Dona Stil', status: 'verified', verified: true},
    {id: 'acc_new', name: 'Untested Helper', status: 'unverified', verified: false},
    {id: 'acc_mick', name: 'Mick Jonathan', status: 'verified', verified: true, publishSuccessCount: 5, lastPublishedAt: '2026-12-01T09:50:00.000Z'},
    {id: 'acc_cool', name: 'Cooled Down', status: 'account_restricted', cooldown: true, cooldownReason: '在你的移动设备上打开 Facebook 以验证你的身份'},
  );
  for (const acc of s.accounts) {
    s.bindings.push({page: '900000000000112', account: acc.id});
  }
  s.posts.push(
    {id: 'post_1', foreign: 'First post', zh: '第一条', drive: '1abcdefghijklmnop'},
    {id: 'post_2', foreign: 'Second post', zh: '第二条', drive: '2abcdefghijklmnop'},
    {id: 'post_prev', foreign: 'Already posted by Mick', zh: '已发', drive: '3abcdefghijklmnop'},
  );
  // Mick Jonathan has a verified Page publish record on this Page
  s.records.push({
    id: 'rec_mick_1',
    page: '900000000000112',
    post: 'post_prev',
    target: '@page',
    account: 'acc_mick',
    link: 'https://www.facebook.com/900000000000112/posts/100001',
    published: '2026-12-01T09:50:00.000Z',
    captured: '',
    likes: 12,
    comments: 2,
    shares: 1,
    history: [],
    identityType: 'page',
    source: '自动发布',
  });
  return s;
}

test('V8.1.33: failed-job retry settings validation and persistence in saveSettings', () => {
  const store = memoryStore();
  const domain = createDomain(store);

  const defaults = resolveFailedJobRetrySettings(store.read().settings);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.delayMinutes, 5);
  assert.equal(defaults.maxRetries, 3);

  domain.saveSettings({failedJobRetryEnabled: true, failedJobRetryDelayMinutes: 12, failedJobMaxRetries: 4});
  const saved = resolveFailedJobRetrySettings(store.read().settings);
  assert.equal(saved.enabled, true);
  assert.equal(saved.delayMinutes, 12);
  assert.equal(saved.maxRetries, 4);

  // Delay 0 disables countdown cleanly
  domain.saveSettings({failedJobRetryEnabled: true, failedJobRetryDelayMinutes: 0});
  const zeroDelay = resolveFailedJobRetrySettings(store.read().settings);
  assert.equal(zeroDelay.enabled, false);
  assert.equal(zeroDelay.delayMinutes, 0);

  // Explicit toggle off
  domain.saveSettings({failedJobRetryEnabled: false, failedJobRetryDelayMinutes: 8});
  const off = resolveFailedJobRetrySettings(store.read().settings);
  assert.equal(off.enabled, false);
  assert.equal(off.rawEnabled, false);

  // Reject out-of-range settings
  assert.throws(() => domain.saveSettings({failedJobRetryDelayMinutes: -1}), /0 至 1440/);
  assert.throws(() => domain.saveSettings({failedJobRetryDelayMinutes: 2000}), /0 至 1440/);
  assert.throws(() => domain.saveSettings({failedJobMaxRetries: 0}), /1 至 20/);
  assert.throws(() => domain.saveSettings({failedJobMaxRetries: 25}), /1 至 20/);
});

test('V8.1.33: rankHealthyAccountsForPage prioritizes proven working accounts and excludes cooldown/failed accounts', () => {
  const s = seedRetryWorkspace();
  const rankedAll = rankHealthyAccountsForPage('900000000000112', s);
  assert.deepEqual(rankedAll.map(a => a.id), ['acc_mick', 'acc_dona', 'acc_new']);

  // Excluding Dona Stil leaves Mick Jonathan first, never returns cooled-down account
  const rankedWithoutDona = rankHealthyAccountsForPage('900000000000112', s, {excludeAccountIds: ['acc_dona']});
  assert.deepEqual(rankedWithoutDona.map(a => a.id), ['acc_mick', 'acc_new']);
  assert.ok(!rankedWithoutDona.some(a => a.id === 'acc_cool'));
});

test('V8.1.33: scheduler recovers unsubmitted failed jobs into configurable retry countdown and dispatches on proven working account', async () => {
  const s = seedRetryWorkspace();
  const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
  s.settings.failedJobRetryDelayMinutes = 5;
  s.jobs.push({
    id: 'job_failed_dona',
    post: 'post_1',
    page: '900000000000112',
    target: '900000000000103',
    account: 'acc_dona',
    accounts: ['acc_dona', 'acc_mick'],
    time: '2026-12-01T09:27:00.000Z',
    mode: 'automatic',
    status: 'failed',
    error: '执行失败：浏览器等待超时，请检查网络或账号窗口中的提示。；错误编号：error_a362275f',
    armedAt: '2026-12-01T09:25:00.000Z',
    created: '2026-12-01T09:20:00.000Z',
  });
  // Submitted failed job MUST NEVER auto-retry
  s.jobs.push({
    id: 'job_submitted_never_retry',
    post: 'post_2',
    page: '900000000000112',
    target: '@page',
    account: 'acc_dona',
    accounts: ['acc_dona', 'acc_mick'],
    time: '2026-12-01T09:27:00.000Z',
    mode: 'automatic',
    status: 'failed',
    submissionAttemptedAt: '2026-12-01T09:28:00.000Z',
    error: '执行失败：浏览器等待超时',
    armedAt: '2026-12-01T09:25:00.000Z',
    created: '2026-12-01T09:21:00.000Z',
  });

  const store = memoryStore(s);
  let nowMs = baseMs;
  const dispatched = [];
  const fakeBrowser = {
    listTasks: () => [],
    prepare: (jobId, opts) => {
      const liveJob = store.read().jobs.find(j => j.id === jobId);
      dispatched.push({jobId, account: opts?.accountId || liveJob?.account, submit: opts?.submit});
      store.update('mark running', st => {
        const j = st.jobs.find(x => x.id === jobId);
        if (j) j.status = 'running';
      });
      return {taskId: 'task_' + jobId};
    },
    cancel: () => {},
  };

  const scheduler = createScheduler({store, browser: fakeBrowser, now: () => nowMs, autoTick: false});

  // Tick 1 (T+0): picks up unsubmitted failed job, switches to Mick Jonathan, enters 5-min countdown, does NOT dispatch yet
  await scheduler.tick();
  const afterTick1 = store.read().jobs.find(j => j.id === 'job_failed_dona');
  assert.equal(afterTick1.status, 'waiting_interval');
  assert.equal(afterTick1.retryPending, true);
  assert.equal(afterTick1.account, 'acc_mick');
  assert.equal(afterTick1.retryCount, 1);
  assert.deepEqual(afterTick1.failedAccounts, ['acc_dona']);
  assert.equal(afterTick1.retryAt, new Date(baseMs + 5 * 60000).toISOString());
  assert.equal(dispatched.length, 0, 'Must hold job during retry countdown');

  // Submitted job must remain untouched
  const submittedJob = store.read().jobs.find(j => j.id === 'job_submitted_never_retry');
  assert.equal(submittedJob.status, 'failed');
  assert.ok(!submittedJob.retryPending);

  // Tick 2 (T+4m59s): still waiting
  nowMs = baseMs + 4 * 60000 + 59000;
  await scheduler.tick();
  assert.equal(dispatched.length, 0);

  // Tick 3 (T+5m00s): countdown finished -> dispatches automatically on Mick Jonathan!
  nowMs = baseMs + 5 * 60000;
  await scheduler.tick();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].jobId, 'job_failed_dona');
  assert.equal(dispatched[0].account, 'acc_mick');
  assert.equal(dispatched[0].submit, true);

  scheduler.close();
});

test('V8.1.33: cancelAutoRetry stops retry countdown cleanly and prevents re-arming', async () => {
  const s = seedRetryWorkspace();
  const baseMs = Date.parse('2026-12-01T10:00:00.000Z');
  s.jobs.push({
    id: 'job_cancel_retry',
    post: 'post_1',
    page: '900000000000112',
    target: '900000000000103',
    account: 'acc_dona',
    accounts: ['acc_dona', 'acc_mick'],
    time: '2026-12-01T09:27:00.000Z',
    mode: 'automatic',
    status: 'failed',
    error: '执行失败：浏览器等待超时',
    armedAt: '2026-12-01T09:25:00.000Z',
    created: '2026-12-01T09:20:00.000Z',
  });
  const store = memoryStore(s);
  const domain = createDomain(store);
  const fakeBrowser = {listTasks: () => [], prepare: () => {}, cancel: () => {}};
  const scheduler = createScheduler({store, browser: fakeBrowser, now: () => baseMs, autoTick: false});

  await scheduler.tick();
  assert.equal(store.read().jobs[0].retryPending, true);

  // Cancel auto-retry via domain.updateJob({cancelAutoRetry: true})
  const updated = domain.updateJob('job_cancel_retry', {cancelAutoRetry: true});
  assert.equal(updated.status, 'failed');
  assert.equal(updated.retryPending, false);
  assert.equal(updated.autoRetryCanceled, true);
  assert.equal(isRetryablePublishFailure(updated), false);

  // Subsequent tick must NOT re-arm it
  await scheduler.tick();
  assert.equal(store.read().jobs[0].status, 'failed');
  assert.equal(store.read().jobs[0].retryPending, false);

  // Snapshot immutability guard still rejects arbitrary fields
  assert.throws(() => domain.updateJob('job_cancel_retry', {caption: 'hacked'}), /不能修改排帖内容快照/);
  scheduler.close();
});

test('V8.1.33: enterAccountCooldown also recovers unsubmitted failed jobs onto proven healthy account', () => {
  const s = seedRetryWorkspace();
  s.jobs.push({
    id: 'job_failed_before_cooldown',
    post: 'post_1',
    page: '900000000000112',
    target: '900000000000103',
    account: 'acc_dona',
    accounts: ['acc_dona'],
    time: '2026-12-01T09:27:00.000Z',
    mode: 'automatic',
    status: 'failed',
    error: '执行失败：浏览器等待超时',
    armedAt: '2026-12-01T09:25:00.000Z',
    created: '2026-12-01T09:20:00.000Z',
  });
  const store = memoryStore(s);
  const domain = createDomain(store);

  const res = domain.enterAccountCooldown('acc_dona', {reason: '在你的移动设备上打开 Facebook 以验证你的身份'});
  assert.equal(res.retriedFailed, 1);
  assert.deepEqual(res.retriedFailedJobIds, ['job_failed_before_cooldown']);
  const j = store.read().jobs.find(x => x.id === 'job_failed_before_cooldown');
  assert.equal(j.status, 'waiting_interval');
  assert.equal(j.retryPending, true);
  assert.equal(j.account, 'acc_mick');
});

test('V8.1.33: Page-only enforcement in isPagePublishRecord, ai.evidence, and browser.collect / collectSingle', async () => {
  const s = seedRetryWorkspace();
  s.nurture = {
    ...(s.nurture || {}),
    jobs: [
      {
        id: 'njob_1',
        account: 'acc_dona',
        target: '@profile',
        status: 'posted',
        link: 'https://www.facebook.com/groups/900000000000103/posts/999001/',
      },
    ],
  };
  s.records.push(
    {
      id: 'rec_nurture_flag',
      page: '900000000000112',
      post: 'post_1',
      target: '900000000000103',
      account: 'acc_dona',
      link: 'https://www.facebook.com/groups/900000000000103/posts/888001/',
      published: '2026-12-01T09:55:00.000Z',
      captured: '',
      likes: 10,
      comments: 1,
      shares: 0,
      history: [],
      identityType: 'personal',
      source: 'nurture',
    },
    {
      id: 'rec_nurture_profile',
      page: 'acc_dona',
      post: 'post_2',
      target: '@profile',
      account: 'acc_dona',
      link: 'https://www.facebook.com/permalink.php?story_fbid=777001&id=10001',
      published: '2026-12-01T09:56:00.000Z',
      captured: '',
      likes: 5,
      comments: 0,
      shares: 0,
      history: [],
      source: '个人号养号',
    },
    {
      id: 'rec_nurture_link_match',
      page: '900000000000112',
      post: 'post_2',
      target: '900000000000103',
      account: 'acc_dona',
      link: 'https://www.facebook.com/groups/900000000000103/posts/999001/',
      published: '2026-12-01T09:57:00.000Z',
      captured: '',
      likes: 8,
      comments: 0,
      shares: 0,
      history: [],
      source: '手动回填',
    },
  );

  // 1. isPagePublishRecord accepts Page post and rejects all 3 personal nurture records
  assert.equal(isPagePublishRecord(s.records.find(r => r.id === 'rec_mick_1'), s), true);
  assert.equal(isPagePublishRecord(s.records.find(r => r.id === 'rec_nurture_flag'), s), false);
  assert.equal(isPagePublishRecord(s.records.find(r => r.id === 'rec_nurture_profile'), s), false);
  assert.equal(isPagePublishRecord(s.records.find(r => r.id === 'rec_nurture_link_match'), s), false);

  // 2. AI evidence() only returns Page publish records
  const ev = evidence(s);
  assert.deepEqual(ev.map(r => r.id), ['rec_mick_1']);

  // 3. browser.collect() rejects personal-only selection and filters out personal records from mixed selection
  const store = memoryStore(s);
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8133-'));
  const service = createBrowserService({
    store,
    vault: {getAccountSecrets: () => ({}), getKeys: () => ({})},
    media: {resolve: () => null},
    userData: tmpProfile,
    autoStart: false,
  });

  try {
    assert.throws(
      () => service.collect('acc_mick', ['rec_nurture_flag', 'rec_nurture_profile']),
      /仅采集专页发帖/,
    );

    // collectSingle rejects URL belonging to a nurture job
    const singleRes = await service.collectSingle('acc_mick', 'https://www.facebook.com/groups/900000000000103/posts/999001/');
    assert.equal(singleRes.status, 'failed');
    assert.match(singleRes.error, /个人账号养号发帖/);
  } finally {
    await service.close();
    fs.rmSync(tmpProfile, {recursive: true, force: true});
  }
});

test('V8.1.33: AI locateUIElement reports exact Gemini health-block reason instead of misleading no-key message', async () => {
  const store = memoryStore();
  const vault = {
    getKeys: () => ({
      gemini: ['AIzaSyFakeKey1234567890abcd1234'],
      geminiHealth: [
        {last4: '1234', status: 'quota', reason: '免费配额已用完', updatedAt: new Date().toISOString()},
      ],
      groq: [],
    }),
  };
  const ai = new AIService({store, vault});
  await assert.rejects(
    () => ai.locateUIElement({prompt: 'test'}),
    err => {
      assert.match(err.message, /gemini:.*均被标记不可用/);
      assert.ok(!err.message.includes('未配置可用 Gemini/Groq Key'), 'Must report actual blocked key reason');
      return true;
    },
  );
});

test('V8.1.33: time.mjs deriveJobCountdown renders live 失败换号重试倒计时 for retryPending jobs', async () => {
  const timeMod = await import(pathToFileURL(path.join(ROOT, 'src/renderer/time.mjs')).href);
  const nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  const retryAt = '2026-12-01T10:05:00.000Z';
  const job = {
    id: 'job_retry_cd',
    status: 'waiting_interval',
    retryPending: true,
    retryAt,
    delayUntil: retryAt,
    time: '2026-12-01T09:27:00.000Z',
  };
  const cd = timeMod.deriveJobCountdown(job, {nowMs});
  assert.equal(cd.kind, 'interval');
  assert.equal(cd.label, '失败换号重试倒计时');
  assert.equal(cd.countdownHMS, '00:05:00');
  assert.equal(timeMod.expectedStartMs(job), Date.parse(retryAt));
});

test('V8.1.33: static UI checks for Settings retry config, Publishing retry badges, Insights Page-only filter, and version 8.1.33', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.53');

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Settings.jsx'), 'utf8');
  const pubSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  const insightsSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Insights.jsx'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');

  assert.ok(settingsSrc.includes('failedJobRetryEnabled') && settingsSrc.includes('failedJobRetryDelayMinutes') && settingsSrc.includes('failedJobMaxRetries'), 'Settings.jsx must expose failed-job retry countdown settings');
  assert.ok(pubSrc.includes('失败换号重试') && pubSrc.includes('立即换号重试') && pubSrc.includes('cancelAutoRetry'), 'Publishing.jsx must render retry countdown controls');
  assert.ok(insightsSrc.includes('function isPageRecord') && insightsSrc.includes('只采集专页发帖'), 'Insights.jsx must restrict records & collection to Page posts only');
  assert.ok(browserSrc.includes('GENERIC_FB_UI_NAME_RE') || browserSrc.includes('genericUiRe'), 'browser.cjs must filter generic UI words like 管理 from Page identity names');
});
