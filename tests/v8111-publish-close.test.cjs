'use strict';
// V8.1.11 A 路测试: 诊断后关闭浏览器 (纯决策函数, 模拟)。
// 只用假标签页对象调 decideAutoCloseBrowser / shouldCloseBrowserAfterDiagnosis /
// deriveCloseResult, 不启动浏览器、不关任何真实窗口。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  decideAutoCloseBrowser,
  shouldCloseBrowserAfterDiagnosis,
  deriveCloseResult,
} = require('../src/main/browser.cjs');

const FB_PAGE = 'https://www.facebook.com/111/';

function fakePage(url) {
  return {url: () => url, isClosed: () => false};
}

// succeeded + 有链接的基线 (与 v817 的 closeBase 同形)。
const closeBase = {settingEnabled: true, taskType: 'publish', taskStatus: 'succeeded', results: [{status: 'succeeded', link: 'https://www.facebook.com/111/posts/9'}], taskId: 't1', accountId: 'acct', runningTasks: [], otherDrafts: [], contextExists: true};

// ---------- shouldCloseBrowserAfterDiagnosis: 读现成键, 默认开 ----------

test('模拟: shouldCloseBrowserAfterDiagnosis 读 autoCloseBrowserAfterDiagnostics, 缺键默认开', () => {
  assert.equal(shouldCloseBrowserAfterDiagnosis({}), true);
  assert.equal(shouldCloseBrowserAfterDiagnosis(), true);
  assert.equal(shouldCloseBrowserAfterDiagnosis({autoCloseBrowserAfterDiagnostics: true}), true);
  assert.equal(shouldCloseBrowserAfterDiagnosis({autoCloseBrowserAfterDiagnostics: false}), false);
  // 旧草稿名 closeBrowserAfterDiagnosis 不再是设置键, 读它不应影响结果。
  assert.equal(shouldCloseBrowserAfterDiagnosis({closeBrowserAfterDiagnosis: false}), true);
});

// ---------- 提交前失败: 关 (诊断已保存, 不永久占浏览器) ----------

test('模拟: 提交前失败 + 诊断后关闭开 —— 关浏览器, 不再要求成功链接', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'failed', results: [], ownPages: [own],
    closeFailedPreSubmit: true,
  });
  assert.deepEqual(d, {close: true, reason: 'ok', closePages: [own], keepReason: ''});
});

test('模拟: 提交前失败但开关没传 (默认 false) —— 行为与旧版一致, reason=failed', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({...closeBase, taskStatus: 'failed', results: [], ownPages: [own]});
  assert.equal(d.close, false);
  assert.equal(d.reason, 'failed');
  assert.deepEqual(d.closePages, []);
});

test('模拟: 提交前失败 + 其他任务草稿 —— 保留浏览器, 只关本任务页', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'failed', results: [], ownPages: [own],
    otherDrafts: ['job-other'], closeFailedPreSubmit: true,
  });
  assert.equal(d.close, false);
  assert.equal(d.reason, 'other-draft');
  assert.deepEqual(d.closePages, [own]);
});

test('模拟: 提交前失败 + 同账号还有运行任务 —— 保留浏览器, 只关本任务页', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'failed', results: [], ownPages: [own],
    runningTasks: [{taskId: 't9', accountIds: ['acct']}],
    closeFailedPreSubmit: true,
  });
  assert.equal(d.close, false);
  assert.equal(d.reason, 'other-running-task');
  assert.deepEqual(d.closePages, [own]);
});

test('模拟: 提交前失败 + 用户标签页 —— 保留浏览器, 用户页绝不在 closePages 里', () => {
  const own = fakePage(FB_PAGE);
  const user = fakePage('https://www.facebook.com/222/');
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'failed', results: [], ownPages: [own], userPages: [user],
    closeFailedPreSubmit: true,
  });
  assert.equal(d.close, false);
  assert.equal(d.reason, 'user-pages');
  assert.deepEqual(d.closePages, [own]);
  assert.ok(!d.closePages.includes(user));
});

test('模拟: 提交前失败 + 发布后自动关闭总开关关了 —— 不关', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'failed', results: [], ownPages: [own],
    settingEnabled: false, closeFailedPreSubmit: true,
  });
  assert.equal(d.close, false);
  assert.equal(d.reason, 'disabled');
  assert.deepEqual(d.closePages, []);
});

// ---------- 已提交待核查: 关 (候选链接与核查记录已保存) ----------

test('模拟: 已提交待核查 + 诊断后关闭开 + submitted=true —— 关浏览器', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'needs_user', results: [], ownPages: [own],
    closeNeedsReviewAfterDiagnosis: true, submitted: true,
  });
  assert.deepEqual(d, {close: true, reason: 'ok', closePages: [own], keepReason: ''});
});

test('模拟: 待核查但 submitted=false (确认未提交) —— 不走诊断后关闭, 仍保留', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({
    ...closeBase, taskStatus: 'needs_user', results: [], ownPages: [own],
    closeNeedsReviewAfterDiagnosis: true, submitted: false,
  });
  assert.equal(d.close, false);
  assert.equal(d.reason, 'needs-review');
  assert.deepEqual(d.closePages, []);
});

test('模拟: 待核查 + 开关没传 —— 旧行为不变, 保留浏览器', () => {
  const own = fakePage(FB_PAGE);
  const d = decideAutoCloseBrowser({...closeBase, taskStatus: 'needs_user', results: [], ownPages: [own]});
  assert.deepEqual(d, {close: false, reason: 'needs-review', closePages: [], keepReason: '任务待核查，保留浏览器窗口供核查。'});
});

// ---------- deriveCloseResult: 最终值优先, 临时值不算 ----------

test('模拟: deriveCloseResult —— recorded 最终值优先; closing 临时值不算最终结果', () => {
  assert.equal(deriveCloseResult({autoCloseDecision: {browserReleaseResult: 'closed'}}), 'closed');
  assert.equal(deriveCloseResult({autoCloseDecision: {browserReleaseResult: 'kept:needs-review'}}), 'kept:needs-review');
  assert.equal(deriveCloseResult({autoCloseDecision: {browserReleaseResult: 'failed'}}), 'failed');
  assert.equal(deriveCloseResult({autoCloseDecision: {browserReleaseResult: 'no-context'}}), 'no-context');
  // 'closing' 是未完成的临时值: 按 autoClosedBrowser / close 推导。
  assert.equal(deriveCloseResult({autoClosedBrowser: true, autoCloseDecision: {browserReleaseResult: 'closing'}}), 'closed');
  assert.equal(deriveCloseResult({autoClosedBrowser: false, autoCloseDecision: {browserReleaseResult: 'closing', close: true}}), 'failed');
  assert.equal(deriveCloseResult({autoClosedBrowser: false, autoCloseDecision: {browserReleaseResult: 'closing', close: false, reason: 'needs-review'}}), 'kept:needs-review');
  // 什么都没记下: kept:unknown, 不编造成 closed。
  assert.equal(deriveCloseResult({}), 'kept:unknown');
});
