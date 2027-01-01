'use strict';

// V8.1.88: 回归测试：
//   1. main.cjs onTaskDone 回调对 postEditScheduler / sheetAutomation 同步函数用 Promise.resolve 包装，永不再报 Cannot read properties of undefined (reading 'catch')。
//   2. Reels 帖文（facebook.com/reel/...）的「更多」菜单按钮不再被 COMMENT_ONLY_MENU_RE 误过滤，支持多候选菜单回退与「编辑 Reel」文案。
//   3. 改帖失败原因保留真实中文提示（userMessage），不再被 safeError 统一掩盖为“浏览器操作未完成”。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { normalizePostEdit } = require('../src/main/post-edit-summary.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const {
  POST_MENU_RE,
  COMMENT_ONLY_MENU_RE,
  EDIT_POST_MENU_RE,
  editFacebookPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');

const ROOT = path.join(__dirname, '..');

test('V8.1.88: onTaskDone 永不因同步回调返回 undefined 触发 .catch 崩溃，且版本号为 8.1.88', async t => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.93');

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('Promise.resolve().then(()=>postEditScheduler.onBrowserTaskDone(task)).catch'), 'postEditScheduler onTaskDone must be wrapped with Promise.resolve');
  assert.ok(mainSrc.includes('Promise.resolve().then(()=>sheetAutomation.onBrowserTaskDone(task)).catch'), 'sheetAutomation onTaskDone must be wrapped with Promise.resolve');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8175-sched-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const sched = createPostEditScheduler({ store, browser: { listTasks: () => [], editPost: () => ({ taskId: 'x' }) }, autoTick: false, intervalMs: 0 });
  t.after(() => sched.close());

  // 即使外部直接调用 .catch() 也必须是 Promise
  const ret = sched.onBrowserTaskDone({ editId: 'pedit_test' });
  assert.equal(typeof ret?.catch, 'function');
  await ret;
});

test('V8.1.88: Reels 菜单正则不再把「更多 / More / 更多选项」当成评论菜单排除，并识别「编辑 Reel」与多候选菜单回退', async () => {
  for (const label of ['更多', '更多选项', 'More', 'More options', '此帖子的操作', '此 Reel 的操作']) {
    assert.equal(POST_MENU_RE.test(label), true, `POST_MENU_RE should match ${label}`);
    assert.equal(COMMENT_ONLY_MENU_RE.test(label), false, `COMMENT_ONLY_MENU_RE must NOT reject ${label}`);
  }
  assert.equal(COMMENT_ONLY_MENU_RE.test('编辑或删除此评论'), true);
  for (const editLabel of ['编辑帖子', '编辑 Reel', '编辑 Reels', '編輯連續短片', 'Edit reel', 'Edit post']) {
    assert.equal(EDIT_POST_MENU_RE.test(editLabel), true, `EDIT_POST_MENU_RE should match ${editLabel}`);
  }

  // 模拟 Reels 页面：第 1 个「更多」菜单没有编辑项，自动按 Escape 切到第 2 个「更多」菜单命中「编辑 Reel」并保存 emoji 文案 🤍🤍
  let openedIdx = -1;
  let dialogOpen = false;
  let editorText = '';
  let escapePressed = 0;

  const mockEditor = {
    isVisible: async () => dialogOpen,
    getAttribute: async () => '描述你的 Reel',
    innerText: async () => editorText,
    click: async () => {},
    fill: async val => { editorText = val; },
  };
  const mockDialog = {
    isVisible: async () => dialogOpen,
    locator: () => ({ count: async () => (dialogOpen ? 1 : 0), nth: () => mockEditor }),
  };

  const page = {
    url: () => 'https://www.facebook.com/reel/1108338042218931',
    goto: async () => {},
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: {
      press: async key => { if (key === 'Escape') { escapePressed++; openedIdx = -1; } },
      insertText: async s => { editorText += s; },
    },
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => (dialogOpen ? 1 : 0), nth: () => mockDialog };
      return { count: async () => 0, nth: () => ({ isVisible: async () => false }) };
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) {
        openedIdx = arg.skipIndex;
        return { clicked: true, label: '更多', bx: 900, by: 520 + arg.skipIndex * 40, totalCandidates: 2, candidateLabels: ['更多', '更多'] };
      }
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
        if (openedIdx === 0) return { menuOpen: true, clicked: false, items: ['保存视频', '复制链接'] };
        if (openedIdx === 1) { dialogOpen = true; return { menuOpen: true, clicked: true, text: '编辑 Reel', bx: 880, by: 560, items: ['编辑 Reel', '删除'] }; }
        return { menuOpen: false, clicked: false, items: [] };
      }
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        dialogOpen = false;
        return { clicked: true, text: '保存', bx: 700, by: 680 };
      }
      return null;
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/reel/1108338042218931',
    newCaption: '🤍🤍',
    pageEntity: { id: '806798102507266', name: '奥斯特罗格下方的寂静之光' },
    identityCookieId: async () => '806798102507266',
    sleep: async () => {},
  });
  assert.equal(res.ok, true);
  assert.equal(escapePressed, 1, '第 1 个候选菜单无编辑项时应按 Escape 切到下一个候选');
  assert.equal(editorText, '🤍🤍');
});

test('V8.1.88: 改帖失败时保留真实中文错误原因（不被 safeError 吞成“浏览器操作未完成”）且 onTaskDone 正常触发不崩溃', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8175-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);
  domain.saveEntity('accounts', { id: 'acc_1', name: '测试号', status: 'verified', fbUserId: '100001' });
  domain.saveEntity('pages', { id: '61500000000077', name: '测试专页' });
  domain.saveEntity('posts', { id: 'post_1', foreign: 'old' });
  domain.setBindings('61500000000077', ['acc_1']);
  store.update('seed edit', s => {
    s.records.push({
      id: 'rec_1', post: 'post_1', page: '61500000000077', target: '@page',
      link: 'https://www.facebook.com/reel/1108338042218931', history: [],
    });
    s.postEdits.push(normalizePostEdit({
      id: 'pedit_fail_msg', recordId: 'rec_1', pageId: '61500000000077',
      link: 'https://www.facebook.com/reel/1108338042218931', accountId: 'acc_1',
      status: 'running', newCaption: '🤍🤍',
    }));
  });

  const empty = { count: async () => 0, first() { return this; }, nth() { return this; }, isVisible: async () => false };
  const one = extras => ({ count: async () => 1, first() { return this; }, nth() { return this; }, isVisible: async () => true, ...extras });
  let closed = false;
  const mockPage = {
    isClosed: () => closed,
    url: () => 'https://www.facebook.com/reel/1108338042218931',
    goto: async () => {},
    reload: async () => {},
    bringToFront: async () => {},
    close: async () => { closed = true; },
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: { press: async () => {} },
    getByRole: () => empty,
    locator: sel => (sel === 'body' ? one({ innerText: async () => 'Facebook' }) : sel === SELECTORS.authenticated ? one({}) : empty),
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: true, label: '更多', bx: 800, by: 500, totalCandidates: 1, candidateLabels: ['更多'] };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) return { menuOpen: true, clicked: false, items: ['保存视频', '举报'] };
      return { articles: [] };
    },
  };
  const fakeContext = new EventEmitter();
  Object.assign(fakeContext, {
    cookies: async () => [{ name: 'c_user', value: '100001' }, { name: 'i_user', value: '61500000000077' }],
    pages: () => (closed ? [] : [mockPage]),
    newPage: async () => mockPage,
    setDefaultTimeout: () => {},
    close: async () => { closed = true; fakeContext.emit('close'); },
  });

  let doneCount = 0;
  const browser = createBrowserService({
    store,
    dataDir: dir,
    vault: { getAccount: async () => ({}), redact: x => x },
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    logger: { info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => ({}), clean: v => String(v) },
    launchContext: async () => fakeContext,
    sleep: () => new Promise(r => setTimeout(r, 5)),
    onTaskDone: () => { doneCount++; },
  });
  t.after(async () => { await browser.close(); });

  const { taskId } = browser.editPost('pedit_fail_msg', { accountId: 'acc_1' });
  const done = await browser.waitForTask(taskId);
  assert.equal(done.status, 'failed');
  assert.equal(doneCount, 1);
  const saved = store.read().postEdits.find(e => e.id === 'pedit_fail_msg');
  assert.equal(saved.status, 'failed');
  assert.match(saved.error, /编辑帖子 \/ 编辑 Reel/, '必须保留真实菜单缺失原因');
  assert.match(saved.error, /保存视频 \/ 举报/, '必须附带菜单中实际看到的选项以便排查');
  assert.equal(saved.error.includes('浏览器操作未完成'), false);
});
