'use strict';
// V7.2.4: the two-factor page Facebook shows today no longer uses the old
// approvals_code field, and a human-only checkpoint used to end the login
// task instead of waiting for the user to finish it in the visible window.
const test = require('node:test');
const assert = require('node:assert/strict');
const {inspectLogin, loginSequence, totpCode} = require('../src/main/browser.cjs');
const {SELECTORS} = require('../src/main/browser-selectors.cjs');

const PUBLIC_RFC_SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const wait = () => new Promise(resolve => setImmediate(resolve));
const locator = visible => ({count: async () => visible ? 1 : 0, nth() { return this; }, isVisible: async () => visible});
const TWO_FACTOR_BODY = '前往你的身份验证应用 通过你设置的双重验证应用（例如 Duo Mobile 或 Google 身份验证器）为这个账户输入 6 位数验证码。';

function twoFactorPage({boxes = 0, genericVisible = true} = {}) {
  const page = {
    url: () => 'https://www.facebook.com/two_step_verification/two_factor/?encrypted_context=test',
    locator: selector => {
      if (selector === 'body') return {innerText: async () => TWO_FACTOR_BODY};
      if (selector === SELECTORS.genericOtp) return locator(genericVisible);
      if (selector === SELECTORS.otpBoxes) return {count: async () => boxes, nth() { return this; }, isVisible: async () => boxes > 0};
      return locator(false);
    },
  };
  return {page, context: {cookies: async () => []}};
}

test('the current two-factor page is recognised as an OTP page, not a checkpoint', async () => {
  const {page, context} = twoFactorPage();
  const result = await inspectLogin(page, context, '');
  assert.equal(result.state, 'otp');
  assert.equal(result.otpBoxes, false);
  assert.equal(result.otpWrong, false);
});

test('six single-digit boxes are recognised as an OTP page', async () => {
  const {page, context} = twoFactorPage({boxes: 6, genericVisible: false});
  const result = await inspectLogin(page, context, '');
  assert.equal(result.state, 'otp');
  assert.equal(result.otpBoxes, true);
});

test('a human-only checkpoint is waitable instead of ending the login task', async () => {
  const page = {
    url: () => 'https://www.facebook.com/checkpoint/block/',
    locator: selector => selector === 'body' ? {innerText: async () => '确认你的身份'} : locator(false),
  };
  const result = await inspectLogin(page, {cookies: async () => []}, '');
  assert.equal(result.state, 'needs_user');
  assert.equal(result.waitable, true);
});

test('login waits while the user clears a checkpoint, then continues by itself', async () => {
  const states = [
    {state: 'needs_user', waitable: true, message: 'Facebook 要求人机验证，请在账号窗口中处理。'},
    {state: 'needs_user', waitable: true, message: 'Facebook 要求人机验证，请在账号窗口中处理。'},
    {state: 'authenticated'},
  ];
  let waited = 0;
  const result = await loginSequence({
    inspect: async () => states.shift() || {state: 'authenticated'},
    credentials: {password: 'test-only-password', totp: PUBLIC_RFC_SEED}, username: 'test@example.invalid',
    progress: async kind => { if (kind === 'waiting_human') waited++; },
    wait,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(waited, 1);
});

test('a wrong authenticator code is retried once with a fresh code', async () => {
  let now = 60000;
  const codes = [];
  const calls = [
    () => ({state: 'otp'}),
    () => { now += 31000; return {state: 'otp', otpWrong: true}; },
    () => ({state: 'authenticated'}),
  ];
  const result = await loginSequence({
    inspect: async () => (calls.shift() || (() => ({state: 'authenticated'})))(),
    credentials: {password: 'test-only-password', totp: PUBLIC_RFC_SEED}, username: 'test@example.invalid',
    submitPassword: async () => true,
    submitOtp: async code => { codes.push(code); return true; },
    clock: () => now, wait,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(codes.length, 2);
  assert.notEqual(codes[0], codes[1]);
  assert.match(codes[0], /^\d{6}$/);
  assert.equal(codes[0], totpCode(PUBLIC_RFC_SEED, {timestamp: 60}));
});

test('a second wrong code is not retried a third time', async () => {
  let submits = 0;
  const result = await loginSequence({
    inspect: async () => (submits === 0 ? {state: 'otp'} : {state: 'otp', otpWrong: true}),
    credentials: {password: 'test-only-password', totp: PUBLIC_RFC_SEED}, username: 'test@example.invalid',
    submitPassword: async () => true,
    submitOtp: async () => { submits++; return true; },
    clock: () => 60000, wait,
  });
  assert.equal(result.status, 'needs_user');
  assert.equal(submits, 2);
});

// V7.2.4: a Page management view used to report "unknown" forever, so a
// scheduled post never got past login verification even though the account
// was logged in — the browser was simply sitting on a Page, not the feed.
function surfacePage({cookie = '500', bodyText = '管理公共主页 创作者面板 成功分析 规划工具', url = 'https://www.facebook.com/Saintvasilije02'} = {}) {
  const page = {
    url: () => url,
    locator: selector => {
      if (selector === 'body') return {innerText: async () => bodyText};
      if (selector === '[role="navigation"],nav') return locator(true);
      if (selector === '[role="main"],main,[role="feed"]') return locator(true);
      return locator(false);
    },
  };
  return {page, context: {cookies: async () => cookie ? [{name: 'c_user', value: cookie}] : []}};
}

test('a Page management view with a login cookie counts as authenticated', async () => {
  const {page, context} = surfacePage();
  const result = await inspectLogin(page, context, '500');
  assert.equal(result.state, 'authenticated');
  assert.equal(result.identityMatched, true);
});

test('the same Page view without a login cookie does not count', async () => {
  const {page, context} = surfacePage({cookie: ''});
  const result = await inspectLogin(page, context, '500');
  assert.equal(result.state, 'unknown');
});

test('a Page view with a different logged-in account is still rejected', async () => {
  const {page, context} = surfacePage({cookie: '999'});
  const result = await inspectLogin(page, context, '500');
  assert.equal(result.state, 'wrong_account');
});

test('login verification goes home from a Page, but never reloads a login form', async () => {
  const {loginHomeNeeded} = require('../src/main/browser.cjs');
  assert.equal(loginHomeNeeded('https://www.facebook.com/'), false);
  assert.equal(loginHomeNeeded('https://www.facebook.com/Saintvasilije02'), true);
  assert.equal(loginHomeNeeded('https://www.facebook.com/groups/123456'), true);
  assert.equal(loginHomeNeeded('https://www.facebook.com/login.php'), false);
  assert.equal(loginHomeNeeded('https://www.facebook.com/two_step_verification/two_factor/?x=1'), false);
  assert.equal(loginHomeNeeded('about:blank'), true);
});
