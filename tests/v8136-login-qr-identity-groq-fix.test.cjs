'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {inspectLogin, pickIdentityLink} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');
const {AIService} = require('../src/main/ai.cjs');
const {defaultState} = require('../src/main/domain.cjs');

const makeLocator = (visible, tag = 'loc') => ({
  tag,
  count: async () => (visible ? 1 : 0),
  nth() { return this; },
  isVisible: async () => Boolean(visible),
});

const QR_LOGIN_BODY = [
  '已在手机上登录？',
  '用手机相机扫描二维码，然后输入此验证码。',
  'CMT-FEC-ZJVX',
  '登录 Facebook',
  '邮箱或手机号',
  '密码',
  '登录',
  '忘记密码了？',
  '创建新账户',
].join('\n');

test('V8.1.36: new Facebook QR login page with "输入此验证码" is detected as login form, never as 2FA OTP', async () => {
  const emailLoc = makeLocator(true, 'email');
  const passLoc = makeLocator(true, 'password');
  const page = {
    url: () => 'https://www.facebook.com/',
    locator: selector => {
      if (selector === 'body') return {innerText: async () => QR_LOGIN_BODY};
      if (selector === SELECTORS.username) return emailLoc;
      if (selector === SELECTORS.password) return passLoc;
      // Even if a generic OTP matcher would match an input on the page,
      // the login form MUST take precedence.
      if (selector === SELECTORS.genericOtp) return emailLoc;
      return makeLocator(false);
    },
  };
  const res = await inspectLogin(page, {cookies: async () => []}, '61500000000107');
  assert.equal(res.state, 'login');
  assert.equal(res.usernameField, emailLoc);
  assert.equal(res.passwordField, passLoc);
});

test('V8.1.36: new React Facebook login page finds username via getByLabel or loginUsernameFallback when name="email" is absent', async () => {
  const labelEmailLoc = makeLocator(true, 'label-email');
  const passLoc = makeLocator(true, 'password');
  const pageByLabel = {
    url: () => 'https://www.facebook.com/',
    getByLabel: () => labelEmailLoc,
    locator: selector => {
      if (selector === 'body') return {innerText: async () => QR_LOGIN_BODY};
      if (selector === SELECTORS.password) return passLoc;
      return makeLocator(false);
    },
  };
  const res1 = await inspectLogin(pageByLabel, {cookies: async () => []}, '');
  assert.equal(res1.state, 'login');
  assert.equal(res1.usernameField, labelEmailLoc);
  assert.equal(res1.passwordField, passLoc);

  const fallbackEmailLoc = makeLocator(true, 'fallback-text-input');
  const pageByFallback = {
    url: () => 'https://www.facebook.com/',
    locator: selector => {
      if (selector === 'body') return {innerText: async () => QR_LOGIN_BODY};
      if (selector === SELECTORS.password) return passLoc;
      if (selector === SELECTORS.loginUsernameFallback) return fallbackEmailLoc;
      return makeLocator(false);
    },
  };
  const res2 = await inspectLogin(pageByFallback, {cookies: async () => []}, '');
  assert.equal(res2.state, 'login');
  assert.equal(res2.usernameField, fallbackEmailLoc);
  assert.equal(res2.passwordField, passLoc);
});

test('V8.1.36: QR login page text before password input mounts waits as unknown instead of jumping to OTP or needs_user', async () => {
  const strayText = makeLocator(true, 'stray');
  const page = {
    url: () => 'https://www.facebook.com/',
    locator: selector => {
      if (selector === 'body') return {innerText: async () => QR_LOGIN_BODY};
      if (selector === SELECTORS.genericOtp) return strayText;
      return makeLocator(false);
    },
  };
  const res = await inspectLogin(page, {cookies: async () => []}, '');
  assert.equal(res.state, 'unknown');
});

test('V8.1.36: real two-factor verification page without password field is still detected as otp', async () => {
  const otpLoc = makeLocator(true, 'otp-input');
  const page = {
    url: () => 'https://www.facebook.com/two_step_verification/two_factor/?encrypted_context=abc',
    locator: selector => {
      if (selector === 'body') return {innerText: async () => '前往你的身份验证应用，输入 6 位数验证码。'};
      if (selector === SELECTORS.genericOtp) return otpLoc;
      return makeLocator(false);
    },
  };
  const res = await inspectLogin(page, {cookies: async () => []}, '');
  assert.equal(res.state, 'otp');
  assert.equal(res.field, otpLoc);
});

test('V8.1.36: SELECTORS exclude email/password from genericOtp and support new email/phone labels in username', () => {
  assert.match(SELECTORS.username, /input\[type="email"\]/);
  assert.match(SELECTORS.username, /邮箱/);
  assert.match(SELECTORS.username, /手机号/);
  assert.match(SELECTORS.genericOtp, /:not\(\[name="email"\]\)/);
  assert.match(SELECTORS.genericOtp, /:not\(\[type="password"\]\)/);
  assert.match(SELECTORS.genericOtp, /:not\(\[aria-label\*="邮箱"\]\)/);
  assert.ok(SELECTORS.loginUsernameFallback);
  assert.equal(SELECTORS.loginNames.test('登录'), true);
  assert.equal(SELECTORS.loginNames.test('登录 Facebook'), true);
  assert.equal(SELECTORS.loginNames.test('已在手机上登录？'), false);
});

test('V8.1.36: pickIdentityLink selects unique explicit switch button ("切换到Naša Demo Kuhinja") alongside plain Page row, while still rejecting true ties', () => {
  const menuWithQuickSwitch = [
    {id: '', text: 'Naša Demo Kuhinja', ariaLabel: '', slug: ''},
    {id: '', text: 'Naša Demo Kuhinja', ariaLabel: '切换到Naša Demo Kuhinja', slug: ''},
    {id: '', text: 'Sme Mary', ariaLabel: '切换到Sme Mary', slug: ''},
  ];
  assert.equal(
    pickIdentityLink(menuWithQuickSwitch, {id: '1000999', name: 'Naša Demo Kuhinja', altName: 'Naša Demo Kuhinja', slug: ''}),
    1,
  );

  // Two distinct numeric IDs with the same name must still be rejected as ambiguous.
  const conflictingIds = [
    {id: '111', text: 'Naša Demo Kuhinja', ariaLabel: '', slug: ''},
    {id: '222', text: 'Naša Demo Kuhinja', ariaLabel: '切换到Naša Demo Kuhinja', slug: ''},
  ];
  assert.equal(
    pickIdentityLink(conflictingIds, {id: '999', name: 'Naša Demo Kuhinja', slug: ''}),
    -1,
  );

  // Two plain rows with no switch prefix must still return -1.
  const plainTie = [
    {id: '', text: 'Naša Demo Kuhinja', ariaLabel: '', slug: ''},
    {id: '', text: 'Naša Demo Kuhinja', ariaLabel: '', slug: ''},
  ];
  assert.equal(
    pickIdentityLink(plainTie, {id: '999', name: 'Naša Demo Kuhinja', slug: ''}),
    -1,
  );
});

test('V8.1.36: AIService.analyze compacts Groq requests and auto-retries on HTTP 413 TPM limit', async () => {
  const state = defaultState();
  state.pages = [{id: 'page_1', name: 'Naša Demo Kuhinja', url: 'https://www.facebook.com/1001'}];
  state.groups = [{id: 'grp_1', name: 'Srpska kuhinja', url: 'https://www.facebook.com/groups/2001', memberCount: 52000}];
  state.records = Array.from({length: 50}, (_, i) => ({
    id: `rec_${i}`,
    page: 'page_1',
    target: 'grp_1',
    account: 'acc_1',
    published: new Date(Date.UTC(2026, 10, 1 + (i % 20), 10 + (i % 10), 0)).toISOString(),
    captured: new Date(Date.UTC(2026, 10, 28, 12, 0)).toISOString(),
    link: `https://www.facebook.com/groups/2001/posts/${10000 + i}`,
    likes: 20 + i,
    comments: 3 + (i % 7),
    shares: 1 + (i % 4),
    contentSnapshot: {
      known: true,
      caption: `Recipe post #${i}: ` + 'Very long descriptive text about traditional home cooking and blessing! '.repeat(6),
      zh: `食谱帖 #${i}`,
    },
  }));
  const store = {
    read: () => state,
    update: (_label, fn) => fn(state),
  };
  const vault = {
    getKeys: () => ({gemini: [], geminiHealth: [], groq: ['gsk_test_key']}),
  };
  const ai = new AIService({store, vault});
  const calls = [];
  ai.generate = async (provider, prompt, options) => {
    calls.push({provider, promptLen: prompt.length, maxTokens: options?.maxTokens});
    if (calls.length === 1) {
      const err = new Error('远程服务返回 HTTP 413：Request too large for model on tokens per minute (TPM): Limit 8000');
      err.status = 413;
      throw err;
    }
    return {
      model: 'openai/gpt-oss-20b',
      text: '## 1. 数据口径\n样本充足。\n```json_direction\n{"summary":"主攻美食小组","preferredPairs":[{"pageId":"page_1","targetId":"grp_1","weight":3.0,"reason":"互动稳定"}],"preferredHours":[12,18]}\n```',
    };
  };

  const analysis = await ai.analyze({provider: 'groq', question: '重点分析发帖方向'});
  assert.equal(calls.length, 2, 'should retry once with minimal prompt after HTTP 413');
  assert.equal(calls[0].maxTokens, 2400);
  assert.equal(calls[1].maxTokens, 1600);
  assert.ok(calls[1].promptLen < calls[0].promptLen, 'retry prompt must be strictly shorter than initial prompt');
  assert.equal(analysis.provider, 'groq');
  assert.equal(analysis.directionProfile.summary, '主攻美食小组');
});

test('V8.1.36: package version is 8.1.36', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.55');
});
