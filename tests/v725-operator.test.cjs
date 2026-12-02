'use strict';
// V7.2.5: the operator layer. When Facebook renames a button the driver
// falls back to its visible wording; when a popup blocks a step the driver
// clears it and retries once; when a post click cannot be confirmed the
// task keeps a screenshot and the page address instead of going quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CREATE_POST_LABELS, SUBMIT_LABELS, scoreLabel, findControlByText,
  dismissInterruptions, withRecovery, describePageState, saveDiagnosticScreenshot,
} = require('../src/main/browser-operator.cjs');

function mockControl({text = '', label = '', tag = 'button', visible = true, inComposer = false, onClick} = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    closest: sel => (inComposer && sel === '[role="dialog"]' ? {querySelector: () => ({})} : null),
    querySelector: () => null,
  };
  return {
    _text: text, _label: label, _tag: tag,
    isVisible: async () => visible,
    innerText: async () => text,
    getAttribute: async name => {
      if (name === 'aria-label') return label || '';
      if (name === 'role') return tag === 'button' ? 'button' : '';
      return '';
    },
    evaluate: async fn => fn(el),
    click: async () => { if (onClick) onClick(text || label); },
    locator: () => ({count: async () => 0}),
  };
}

function mockDialog({text = '', hasEditor = false, controls = []} = {}) {
  return {
    isVisible: async () => true,
    innerText: async () => text,
    locator: selector => {
      if (selector === '[contenteditable="true"]') return {count: async () => hasEditor ? 1 : 0};
      if (selector === 'button, [role="button"], a, input') return {count: async () => controls.length, nth: i => controls[i]};
      return {count: async () => 0, nth() { return this; }};
    },
  };
}

function mockPage({controls = [], url = 'https://www.facebook.com/', title = '', dialogs = []} = {}) {
  const all = {count: async () => controls.length, nth: i => controls[i]};
  return {
    url: () => url,
    title: async () => title,
    locator: selector => {
      if (selector === 'button, [role="button"], a, input') return all;
      if (selector.includes('[role="dialog"]') || selector.includes('[role="alert"]')) {
        return {count: async () => dialogs.length, nth: i => dialogs[i]};
      }
      return {count: async () => 0, nth() { return this; }, isVisible: async () => false};
    },
    screenshot: async ({path: file}) => { fs.writeFileSync(file, Buffer.from('fake-png')); },
  };
}

test('scoreLabel ranks exact above prefix above contains, unrelated scores 0', () => {
  assert.equal(scoreLabel('发布', ['发布', 'Post']).score, 100);
  assert.equal(scoreLabel('发布帖文', ['发布']).score, 80);
  assert.equal(scoreLabel('立即发布', ['发布']).score, 60);
  assert.equal(scoreLabel('设置', ['发布', 'Post']).score, 0);
  assert.equal(scoreLabel('', ['发布']).score, 0);
});

test('the label lists cover the posting words in the languages the app uses', () => {
  assert.ok(SUBMIT_LABELS.includes('发布'));
  assert.ok(SUBMIT_LABELS.includes('Post'));
  assert.ok(CREATE_POST_LABELS.includes('创建帖子'));
  assert.ok(CREATE_POST_LABELS.includes('Create post'));
});

test('findControlByText picks the uniquely best matching control', async () => {
  const post = mockControl({text: '发布'});
  const page = mockPage({controls: [mockControl({text: '首页'}), post, mockControl({text: '设置'})]});
  const found = await findControlByText(page, {roles: ['button'], labels: SUBMIT_LABELS});
  assert.equal(found, post);
});

test('findControlByText returns null on a tie instead of guessing', async () => {
  const page = mockPage({controls: [mockControl({text: '发布'}), mockControl({text: '发布'})]});
  assert.equal(await findControlByText(page, {roles: ['button'], labels: SUBMIT_LABELS}), null);
});

test('findControlByText ignores invisible controls', async () => {
  const page = mockPage({controls: [mockControl({text: '发布', visible: false}), mockControl({text: '设置'})]});
  assert.equal(await findControlByText(page, {roles: ['button'], labels: SUBMIT_LABELS}), null);
});

test('dismissInterruptions clears a cookie banner and reports it', async () => {
  const clicked = [];
  const page = mockPage({controls: [
    mockControl({text: '接受全部 Cookie', onClick: v => clicked.push(v)}),
    mockControl({text: '首页'}),
  ]});
  const actions = await dismissInterruptions(page, {onStep: async () => {}});
  assert.ok(actions.includes('已处理 Cookie 同意横幅'));
  assert.deepEqual(clicked, ['接受全部 Cookie']);
});

test('dismissInterruptions never touches the composer dialog', async () => {
  const clicked = [];
  const close = mockControl({text: '', label: '关闭', inComposer: true, onClick: v => clicked.push(v)});
  const dialog = mockDialog({text: '创建帖子', hasEditor: true, controls: [close]});
  const page = mockPage({controls: [], dialogs: [dialog]});
  const actions = await dismissInterruptions(page, {onStep: async () => {}});
  assert.deepEqual(actions, []);
  assert.deepEqual(clicked, []);
});

test('dismissInterruptions takes the stay side of a leave-page confirmation', async () => {
  const clicked = [];
  const stay = mockControl({text: '留在此页', onClick: v => clicked.push(v)});
  const leave = mockControl({text: '离开', onClick: v => clicked.push(v)});
  const dialog = mockDialog({text: '离开此页面吗？未保存的更改将丢失', controls: [stay, leave]});
  const page = mockPage({controls: [], dialogs: [dialog]});
  const actions = await dismissInterruptions(page, {onStep: async () => {}});
  assert.ok(actions.includes('已点“留在此页”，未离开当前页面'));
  assert.deepEqual(clicked, ['留在此页']);
});

test('dismissInterruptions leaves a login page completely alone', async () => {
  const clicked = [];
  const page = mockPage({
    url: 'https://www.facebook.com/login.php',
    controls: [mockControl({text: '接受全部 Cookie', onClick: v => clicked.push(v)})],
  });
  assert.deepEqual(await dismissInterruptions(page, {onStep: async () => {}}), []);
  assert.deepEqual(clicked, []);
});

test('withRecovery retries once after clearing, then returns the result', async () => {
  let calls = 0, cleared = 0;
  const result = await withRecovery(null, null, '打开编辑器', async () => {
    if (++calls === 1) throw new Error('button not found');
    return 'ok';
  }, {dismiss: async () => { cleared++; }, onStep: async () => {}});
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.equal(cleared, 1);
});

test('withRecovery rethrows the original error when the retry also fails', async () => {
  let cleared = 0;
  await assert.rejects(
    withRecovery(null, null, '打开编辑器', async () => { throw new Error('still stuck'); },
      {dismiss: async () => { cleared++; }, onStep: async () => {}}),
    /still stuck/);
  assert.equal(cleared, 1);
});

test('withRecovery never retries a cancellation', async () => {
  let cleared = 0, calls = 0;
  const canceled = new Error('任务已停止');
  canceled.name = 'TaskCanceled';
  await assert.rejects(
    withRecovery(null, null, '打开编辑器', async () => { calls++; throw canceled; },
      {dismiss: async () => { cleared++; }, onStep: async () => {}}),
    /任务已停止/);
  assert.equal(calls, 1);
  assert.equal(cleared, 0);
});

test('withRecovery retries when retryIf says the result is not good yet', async () => {
  let calls = 0, cleared = 0;
  const result = await withRecovery(null, null, '确认专页身份', async () => (++calls === 1 ? {verified: false} : {verified: true}),
    {retryIf: r => !r.verified, dismiss: async () => { cleared++; }, onStep: async () => {}});
  assert.deepEqual(result, {verified: true});
  assert.equal(calls, 2);
  assert.equal(cleared, 1);
});

test('describePageState summarises url, title and dialog text', async () => {
  const page = mockPage({
    url: 'https://www.facebook.com/Saintvasilije02',
    title: 'Test Page',
    dialogs: [mockDialog({text: '  帖子正在处理中  '})],
  });
  const state = await describePageState(page);
  assert.equal(state.url, 'https://www.facebook.com/Saintvasilije02');
  assert.equal(state.title, 'Test Page');
  assert.deepEqual(state.dialogTexts, ['帖子正在处理中']);
});

test('describePageState never throws on a broken page object', async () => {
  const page = {
    url: () => { throw new Error('gone'); },
    title: async () => { throw new Error('gone'); },
    locator: () => { throw new Error('gone'); },
  };
  assert.deepEqual(await describePageState(page), {url: '', title: '', dialogTexts: []});
});

test('saveDiagnosticScreenshot stores the file and returns its relative path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-publish-diag-'));
  try {
    const page = mockPage({});
    const rel = await saveDiagnosticScreenshot(page, dir, 'publish-unconfirmed');
    assert.match(rel, /^reports\/.*-publish-unconfirmed\.png$/);
    assert.ok(fs.existsSync(path.join(dir, rel)));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('saveDiagnosticScreenshot returns empty when no screenshot is possible', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-publish-diag-'));
  try {
    assert.equal(await saveDiagnosticScreenshot({}, dir, 'x'), '');
    assert.equal(await saveDiagnosticScreenshot(mockPage({}), '', 'x'), '');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
