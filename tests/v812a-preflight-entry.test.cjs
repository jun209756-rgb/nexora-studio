'use strict';
// V8.1.12 A 路测试: page-home / group 误拦修复 (多角色轮询探测 +
// 编辑器实测降级) 与彩色背景同一 preflight 分支断言。
// 只调纯函数 / 假页面夹具, 不打开浏览器、不发帖、不碰网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  assessPageHomeCheck,
  assessGroupCheck,
  describeEntryFailure,
  pollCreateEntry,
  assessColorBgPreflight,
  validateCompositeAsset,
} = require('../src/main/browser-preflight.cjs');
const {
  CREATE_ENTRY_TEXT,
  matchCreateEntryText,
  scanCreateEntry,
} = require('../src/main/browser-selectors.cjs');

const PAGE_ID = '106030242480926';
const GROUP_ID = '1562624341746220';
const PAGE_URL = 'https://www.facebook.com/' + PAGE_ID;
const GROUP_URL = 'https://www.facebook.com/groups/' + GROUP_ID;
// 日志 job_57196aee (13:58:17 那次) 的真实失败快照: page-home 段
// onTarget true、sessionIdentity "page"、articleCount 3、
// canCreatePost false, durationMs 3965。
const LOGGED_PAGE_HOME = {
  onTarget: true,
  sessionIdentity: 'page',
  articleCount: 3,
  canCreatePost: false,
  pageName: 'Манастир Тумане у мом срцу',
  url: PAGE_URL,
};
const NO_ENTRY_PROBE = {
  found: false,
  methods: [],
  checked: ['button-role', 'textbox-placeholder', 'aria-label'],
  waitedMs: 5000,
  attempts: 11,
  waitMs: 5000,
};

// ---------- 入口文案匹配 (纯函数) ----------

test('模拟: matchCreateEntryText —— 各语言入口文案 (含带专页名的占位符后缀)', () => {
  for (const text of [
    "What's on your mind",
    "What's on your mind, Манастир Тумане у мом срцу",
    'Create post',
    'Write something...',
    '创建帖子',
    '建立帖子',
    '写点什么',
    'Kreiraj objavu',
    'Направи објаву',
    'Напиши нешто',
    'Шта вам је на уму',
    'Шта вам је на уму, Манастир Тумане у мом срцу',
    'Објави нешто',
    'Креирај објаву',
    'Направи објаву',
    'Напиши нешто',
    'Създай публикация',
    'Δημιουργία δημοσίευσης',
  ]) assert.equal(matchCreateEntryText(text), true, text);
  for (const text of ['', 'Like', 'Comment', 'Share', 'Follow', 'x'.repeat(201)]) {
    assert.equal(matchCreateEntryText(text), false, JSON.stringify(text));
  }
});

test('模拟: scanCreateEntry 里的 pattern 与模块级 CREATE_ENTRY_TEXT 同文', () => {
  assert.ok(scanCreateEntry.toString().includes(CREATE_ENTRY_TEXT.source));
});

// ---------- scanCreateEntry 假页面夹具 ----------

function fakeEl({tag = 'DIV', ariaLabel = '', placeholder = '', text = '', w = 100, h = 20} = {}) {
  return {
    tagName: tag,
    getBoundingClientRect: () => ({width: w, height: h}),
    getAttribute: name => (name === 'aria-label' ? (ariaLabel || null) : name === 'placeholder' ? (placeholder || null) : null),
    placeholder: placeholder || '',
    innerText: text,
  };
}

function withFakeDocument({buttons = [], textboxes = [], labeled = []} = {}) {
  const prev = global.document;
  global.document = {
    querySelectorAll: sel => {
      if (sel === 'button, [role="button"]') return buttons;
      if (sel.startsWith('[role="textbox"]')) return textboxes;
      if (sel === '[aria-label]') return labeled;
      return [];
    },
  };
  return () => { global.document = prev; };
}

test('模拟: scanCreateEntry —— button 角色命中; 两个同名 button 并存也不漏 (旧 visibleRole 恰好一个才算)', () => {
  const restore = withFakeDocument({buttons: [
    fakeEl({tag: 'BUTTON', text: 'Create post'}),
    fakeEl({tag: 'BUTTON', text: 'Create post'}),
  ]});
  try {
    const r = scanCreateEntry();
    assert.equal(r.found, true);
    assert.deepEqual(r.methods, ['button-role']);
    assert.deepEqual(r.checked, ['button-role']);
  } finally { restore(); }
});

test('模拟: scanCreateEntry —— div[role=button] 命中, 方法记为 div-role-button', () => {
  const restore = withFakeDocument({buttons: [fakeEl({tag: 'DIV', ariaLabel: 'Create post'})]});
  try {
    const r = scanCreateEntry();
    assert.equal(r.found, true);
    assert.deepEqual(r.methods, ['div-role-button']);
  } finally { restore(); }
});

test('模拟: scanCreateEntry —— 首页无 button 入口, 但 textbox 占位符命中 (job_57196aee 的疑似布局)', () => {
  const restore = withFakeDocument({textboxes: [
    fakeEl({tag: 'DIV', ariaLabel: 'Шта вам је на уму, Манастир Тумане у мом срцу'}),
  ]});
  try {
    const r = scanCreateEntry();
    assert.equal(r.found, true);
    assert.deepEqual(r.methods, ['textbox-placeholder']);
    assert.deepEqual(r.checked, ['button-role', 'textbox-placeholder']);
  } finally { restore(); }
});

test('模拟: scanCreateEntry —— 三种角色都没有, checked 列全、found 为 false', () => {
  const restore = withFakeDocument({});
  try {
    const r = scanCreateEntry();
    assert.equal(r.found, false);
    assert.deepEqual(r.methods, []);
    assert.deepEqual(r.checked, ['button-role', 'textbox-placeholder', 'aria-label']);
  } finally { restore(); }
});

test('模拟: scanCreateEntry —— 仅 aria-label 命中; 不可见元素不算', () => {
  const restore = withFakeDocument({
    buttons: [fakeEl({tag: 'BUTTON', text: 'Create post', w: 0, h: 0})],
    labeled: [fakeEl({tag: 'SPAN', ariaLabel: '建立帖子'})],
  });
  try {
    const r = scanCreateEntry();
    assert.equal(r.found, true);
    assert.deepEqual(r.methods, ['aria-label']);
  } finally { restore(); }
});

// ---------- pollCreateEntry 轮询 (假时钟, 不真等) ----------

function fakeTimer() {
  let now = 0;
  return {clock: () => now, sleep: async ms => { now += ms; }};
}

test('模拟: pollCreateEntry —— 入口晚出现仍能查到 (前两次无、第三次有)', async () => {
  const timer = fakeTimer();
  let calls = 0;
  const probe = async () => {
    calls++;
    return calls >= 3
      ? {found: true, methods: ['textbox-placeholder'], checked: ['button-role', 'textbox-placeholder']}
      : {found: false, methods: [], checked: ['button-role', 'textbox-placeholder', 'aria-label']};
  };
  const r = await pollCreateEntry({probe, waitMs: 1000, pollMs: 200, ...timer});
  assert.equal(r.found, true);
  assert.equal(r.attempts, 3);
  assert.equal(r.waitedMs, 400);
  assert.deepEqual(r.methods, ['textbox-placeholder']);
});

test('模拟: pollCreateEntry —— 探测本身跑不起来 (supported:false) 时只探一次就收, 不空转等满上限', async () => {
  const timer = fakeTimer();
  let calls = 0;
  const probe = async () => { calls++; return {found: false, methods: [], checked: ['button-role'], supported: false}; };
  const r = await pollCreateEntry({probe, waitMs: 5000, pollMs: 500, ...timer});
  assert.equal(r.found, false);
  assert.equal(r.attempts, 1);
  assert.equal(calls, 1);
  assert.equal(r.waitedMs, 0);
  assert.equal(r.supported, false);
});

test('模拟: pollCreateEntry —— 一直没有入口, 触到上限即停, 不无限等', async () => {
  const timer = fakeTimer();
  const probe = async () => ({found: false, methods: [], checked: ['button-role', 'textbox-placeholder', 'aria-label']});
  const r = await pollCreateEntry({probe, waitMs: 1000, pollMs: 500, ...timer});
  assert.equal(r.found, false);
  assert.equal(r.attempts, 3);
  assert.equal(r.waitedMs, 1000);
});

test('模拟: pollCreateEntry —— 入口一开始就在, 只探一次', async () => {
  const timer = fakeTimer();
  const r = await pollCreateEntry({probe: async () => ({found: true, methods: ['button-role'], checked: ['button-role']}), waitMs: 5000, pollMs: 500, ...timer});
  assert.equal(r.found, true);
  assert.equal(r.attempts, 1);
  assert.equal(r.waitedMs, 0);
});

// ---------- assessPageHomeCheck: 编辑器实测降级 ----------

test('模拟: assessPageHomeCheck —— 首页无入口但编辑器可打开且身份通过 → 放行+警告 (job_57196aee 不再误拦)', () => {
  const r = assessPageHomeCheck({
    ...LOGGED_PAGE_HOME,
    entryProbe: NO_ENTRY_PROBE,
    editorVerified: true,
    editorMethod: 'composer-author-profile-link',
  });
  assert.equal(r.ok, true);
  assert.equal(r.warning, 'entry-unconfirmed-editor-verified');
  assert.equal(r.detail.entryWaitedMs, 5000);
  assert.deepEqual(r.detail.entryChecked, ['button-role', 'textbox-placeholder', 'aria-label']);
});

test('模拟: assessPageHomeCheck —— 入口真的不存在且编辑器也打不开 → 硬拦, 报错含 URL/入口/等待时长/实测结果', () => {
  const r = assessPageHomeCheck({
    ...LOGGED_PAGE_HOME,
    entryProbe: NO_ENTRY_PROBE,
    editorVerified: false,
    editorError: '编辑器实测失败：无法找到发帖编辑器，请在账号窗口中确认专页身份并打开“创建帖子”。',
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /没有“创建帖子”入口/);
  assert.ok(r.error.includes(PAGE_URL), r.error);
  assert.ok(r.error.includes('button-role'), r.error);
  assert.ok(r.error.includes('textbox-placeholder'), r.error);
  assert.ok(r.error.includes('5000 毫秒'), r.error);
  assert.ok(r.error.includes('编辑器实测失败'), r.error);
});

test('模拟: assessPageHomeCheck —— 旧口径兼容: 不传编辑器实测结果时, 有帖文无入口仍硬拦', () => {
  const r = assessPageHomeCheck({onTarget: true, sessionIdentity: 'page', articleCount: 5, canCreatePost: false});
  assert.equal(r.ok, false);
  assert.match(r.error, /没有“创建帖子”入口/);
});

test('模拟: describeEntryFailure —— 失败描述含 URL、查过的入口、等待时长、编辑器结果', () => {
  const d = describeEntryFailure({url: PAGE_URL, entryProbe: NO_ENTRY_PROBE, editorError: '编辑器实测失败：x'});
  assert.ok(d.text.includes(PAGE_URL));
  assert.ok(d.text.includes('button-role'));
  assert.ok(d.text.includes('5000 毫秒'));
  assert.ok(d.text.includes('编辑器实测失败：x'));
});

// ---------- assessGroupCheck: 同口径 ----------

test('模拟: assessGroupCheck —— 小组无入口但编辑器可打开且身份通过 → 放行+警告', () => {
  const r = assessGroupCheck({
    onTarget: true, pendingApproval: false, canCreatePost: false, duplicate: false, articleCount: 4,
    url: GROUP_URL, entryProbe: NO_ENTRY_PROBE, editorVerified: true, editorMethod: 'composer-author-profile-link',
  });
  assert.equal(r.ok, true);
  assert.equal(r.warning, 'entry-unconfirmed-editor-verified');
});

test('模拟: assessGroupCheck —— 小组入口不存在且编辑器身份不通过 → 硬拦且报错带齐证据', () => {
  const r = assessGroupCheck({
    onTarget: true, pendingApproval: false, canCreatePost: false, duplicate: false, articleCount: 4,
    url: GROUP_URL, entryProbe: NO_ENTRY_PROBE, editorVerified: false,
    editorMethod: 'different-composer-author', editorError: '编辑器已打开，但身份核对未通过（different-composer-author）。',
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /没有“创建帖子”入口/);
  assert.ok(r.error.includes(GROUP_URL));
  assert.ok(r.error.includes('5000 毫秒'));
  assert.ok(r.error.includes('different-composer-author'));
});

test('模拟: assessGroupCheck —— 待审核与重复内容优先于编辑器实测放行', () => {
  const pending = assessGroupCheck({onTarget: true, pendingApproval: true, canCreatePost: false, articleCount: 4, editorVerified: true});
  assert.equal(pending.ok, false);
  assert.match(pending.error, /待审核/);
  const duplicate = assessGroupCheck({onTarget: true, pendingApproval: false, canCreatePost: false, duplicate: true, articleCount: 4, editorVerified: true});
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.error, /重复发布/);
});

// ---------- 彩色背景走同一 preflight (分支断言) ----------

test('模拟: 彩色背景直接适配任务走同一 runBrowserPreflight, 且在发前预览之后分流', () => {
  const browserSrc = fs.readFileSync(path.join(__dirname, '../src/main/browser.cjs'), 'utf8');
  const preflightCall = browserSrc.indexOf('await runBrowserPreflight(task, {page, context, job, pageEntity, caption, targetURL, account: a});');
  const adapterBranch = browserSrc.indexOf("if (job.colorBg === true && job.publishMethod === 'color-bg-direct')");
  const previewWait = browserSrc.indexOf("kind: 'preflight-preview'");
  const postViewWait = browserSrc.indexOf("kind: 'postcheck-view'");
  const completeTail = browserSrc.indexOf('async function completePublishedPost');
  assert.ok(preflightCall > 0, 'preparePost 应调用 runBrowserPreflight');
  assert.ok(adapterBranch > 0, '应有彩色背景直接适配分支');
  assert.ok(preflightCall < adapterBranch, 'preflight 必须在彩色背景适配分支之前');
  assert.ok(previewWait > 0 && previewWait < adapterBranch, '发前人工预览必须在彩色背景适配分支之前');
  assert.ok(postViewWait > completeTail, '发布后人工查看应在 completePublishedPost (两条路径共用的尾巴) 里');
});

test('模拟: 彩色背景任务能力检查通过即放行自动派发, 且不因无拼接图被 asset 拦住', () => {
  const job = {colorBg: true, publishMethod: 'color-bg-direct', bgId: '203233500491412', caption: 'Амин', target: GROUP_ID};
  const assessed = assessColorBgPreflight({job, caption: 'Амин', hasMedia: true});
  assert.equal(assessed.applies, true);
  assert.equal(assessed.ok, true);
  assert.equal(assessed.requiresManual, false);
  assert.equal(assessed.blockAuto, false);
  // 三部分独立数据结构保持不变: bgId + 独立正文 + 原始图片, 绝不退回本地拼接长图。
  const asset = validateCompositeAsset({bgId: '203233500491412', assetComposite: '', publishMode: 'bg_text'});
  assert.equal(asset.ok, true);
  assert.equal(asset.detail.compositeChecked, false);
});
