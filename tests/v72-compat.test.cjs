'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createDomain, defaultState} = require('../src/main/domain.cjs');
const {loginSequence} = require('../src/main/browser.cjs');
const {installClickMarker} = require('../src/main/browser-visual.cjs');

function fixture() {
  let value = defaultState();
  const store = {
    read: () => structuredClone(value),
    update: (_label, action) => { const next = structuredClone(value); action(next); value = next; return structuredClone(value); },
  };
  const domain = createDomain(store);
  domain.saveEntity('accounts', {id: 'acct1', name: 'Account', email: 'account@example.invalid'});
  for (const id of ['111', '222']) {
    domain.saveEntity('pages', {id, name: 'Page '+id});
    domain.setBindings(id, ['acct1']);
  }
  domain.saveEntity('groups', {id: '555', name: 'Community'});
  domain.saveEntity('groups', {id: '666', name: 'Another Community'});
  domain.setPool('111', ['555', '666']);
  domain.setPool('222', ['555']);
  const post = domain.saveEntity('posts', {foreign: 'Test caption', zh: '测试', drive: ''});
  return {domain, store, post};
}

test('original V7 database structure remains and V7.2 preferences default on', () => {
  const {domain, store} = fixture();
  const state = store.read();
  assert.equal(state.version, 8);
  assert.equal(state.settings.showBrowserWindow, true);
  assert.equal(state.settings.showClickIndicator, true);
  assert.equal(state.settings.autoLoginOnTask, true);
  assert.equal(state.settings.autoSelectPageIdentity, true);
  domain.saveSettings({showBrowserWindow: false, showClickIndicator: false, previewBeforePublish: true, autoLoginOnTask: false, autoSelectPageIdentity: false});
  assert.equal(store.read().settings.showBrowserWindow, false);
  assert.equal(store.read().settings.autoSelectPageIdentity, false);
});

test('same post + same group: only one Page identity may post it (V8.1.23 cross-page dedup)', () => {
  const {domain,store,post} = fixture();
  const first = domain.createJobs({entries: [{post: post.id, page: '111', target: '555', account: 'acct1'}],startAt:'2027-01-01T09:00:00Z'});
  assert.equal(first.length, 1);
  assert.equal(first[0].mode, 'automatic');
  // V8.1.23: 同一帖文发到同一个小组只允许一次 —— 其他专页身份也不能再排到这个小组。
  assert.throws(() => domain.createJobs({entries: [{post: post.id, page: '222', target: '555', account: 'acct1'}],startAt:'2027-01-01T09:05:00Z'}), /同一小组不论哪个专页身份都只发一次/);
  const otherPage = [first[0]];
  assert.equal(otherPage.length, 1);
  const otherGroup = domain.createJobs({entries: [{post: post.id, page: '111', target: '666', account: 'acct1'}],startAt:'2027-01-01T09:10:00Z'});
  assert.equal(otherGroup.length, 1);
  assert.throws(() => domain.createJobs({entries: [{post: post.id, page: '111', target: '555', account: 'acct1'}],startAt:'2027-01-01T09:20:00Z'}), /已发布或已排帖/);
  assert.equal(store.read().jobs.length, 2);
  domain.updateJob(first[0].id, {status: 'canceled'});
  assert.equal(domain.createJobs({entries: [{post: post.id, page: '111', target: '555', account: 'acct1'}],startAt:'2027-01-01T09:25:00Z'}).length, 1);
});

test('slow login transition does not prematurely mark an account as failed', async () => {
  let calls = 0, submits = 0, codes = 0;
  const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // public RFC example, not a user key
  const result = await loginSequence({
    credentials: {password: 'testing-only', totp: seed}, username: 'account@example.invalid',
    inspect: async () => { calls++; return calls <= 24 ? {state: 'login'} : calls === 25 ? {state: 'otp'} : {state: 'authenticated'}; },
    submitPassword: async () => { submits++; return true; },
    submitOtp: async value => { codes++; assert.match(value, /^\d{6}$/); return true; },
    clock: () => 60_000, wait: async () => {},
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(submits, 1);
  assert.equal(codes, 1);
});

test('click marker is non-interactive and can be toggled off', async () => {
  let count = 0, evalCount = 0;
  const context = {addInitScript: async script => {count++; assert.equal(typeof script, 'function'); assert.match(script.toString(), /pointer-events:none/);}};
  const page = {evaluate: async () => {evalCount++;}};
  await installClickMarker(context, page, {showClickIndicator: true});
  await installClickMarker(context, page, {showClickIndicator: false});
  assert.equal(count, 1);assert.equal(evalCount, 1);
});
