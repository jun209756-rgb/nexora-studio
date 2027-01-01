'use strict';

// V8.1.88: 改帖功能（单条/多选批量/立即/定时/改前改后互动增量对比/浏览器自动改帖+自动关闭）
//        + 帖文库置顶留言（紧贴帖文类型右侧 J 列，K 备注，L 导入日志；发完帖后自动发表留言并置顶）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { templates, parseImport, columnLetter, IMPORT_LOG_HEADER } = require('../src/main/imports.cjs');
const { NURTURE_POST_IMPORT_HEADERS } = require('../src/main/nurture.cjs');
const {
  EDIT_STATUS_LABELS,
  normalizeMetricsSnapshot,
  normalizePostEdit,
  computeEditMetricsDelta,
  editsForRecord,
  formatDeltaSigned,
} = require('../src/main/post-edit-summary.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const {
  commentAndPinOnPostInBrowser,
  editFacebookPostInBrowser,
  sameFacebookPostUrl,
} = require('../src/main/browser-post-actions.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');

const ROOT = path.join(__dirname, '..');

async function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8173-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);
  return { dir, store, domain };
}

test('V8.1.88: 版本号、IPC 白名单与前后端改帖/置顶留言接线完整', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.92');

  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  for (const ch of [
    'posts:set-pinned-comment',
    'post-edits:create',
    'post-edits:cancel',
    'post-edits:run-now',
    'post-edits:delete',
  ]) {
    assert.ok(preload.includes(`'${ch}'`), `preload must whitelist ${ch}`);
  }

  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('createPostEditScheduler'));
  assert.ok(mainSrc.includes("'post-edits:create'"));
  assert.ok(mainSrc.includes("'posts:set-pinned-comment'"));

  const insights = fs.readFileSync(path.join(ROOT, 'src/renderer/Insights.jsx'), 'utf8');
  assert.ok(insights.includes('PostEditModal'));
  assert.ok(insights.includes('RecordEditHistoryRow'));
  assert.ok(insights.includes('批量改帖'));
  assert.ok(insights.includes('>改帖<'));

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/PostEditModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('定时改帖'));
  assert.ok(modalSrc.includes('立即改帖'));
  assert.ok(modalSrc.includes('改后新增'));

  const pubSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  assert.ok(pubSrc.includes('PinnedCommentInlineInput'));
  assert.ok(pubSrc.includes('posts:set-pinned-comment'));
  assert.ok(pubSrc.includes('<th>帖文类型</th><th>置顶留言</th><th>备注</th>'));
});

test('V8.1.88: 帖文库 12 列导入表头（I=帖文类型, J=置顶留言, K=备注, L=导入日志）且兼容旧 11 列表格', async t => {
  assert.equal(templates.posts.headers.length, 12);
  assert.equal(columnLetter(templates.posts.headers.indexOf('帖文类型（可选）')), 'I');
  assert.equal(columnLetter(templates.posts.headers.indexOf('置顶留言（可选）')), 'J');
  assert.equal(columnLetter(templates.posts.headers.indexOf('备注（可选）')), 'K');
  assert.equal(columnLetter(templates.posts.headers.indexOf(IMPORT_LOG_HEADER)), 'L');
  assert.deepEqual(NURTURE_POST_IMPORT_HEADERS, templates.posts.headers);

  // 新 12 列表格：含多行置顶留言
  const csv12 = [
    templates.posts.headers.join(','),
    '分组A,Hello caption,你好,G100,,,,https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view,视频,"第一行置顶留言\n第二行链接 https://example.com",我的备注,',
  ].join('\r\n');
  const p12 = parseImport('posts', csv12);
  assert.deepEqual(p12.errors, []);
  assert.equal(p12.rows.length, 1);
  assert.equal(p12.rows[0].pinnedComment, '第一行置顶留言\n第二行链接 https://example.com');
  assert.equal(p12.rows[0].note, '我的备注');

  // 旧 11 列表格（无置顶留言列）保持 100% 兼容
  const oldHeaders = templates.posts.headers.filter(h => h !== '置顶留言（可选）');
  const csv11 = [
    oldHeaders.join(','),
    '分组B,Legacy caption,旧中文,G101,,,,,文字帖,旧备注,',
  ].join('\r\n');
  const p11 = parseImport('posts', csv11);
  assert.deepEqual(p11.errors, []);
  assert.equal(p11.rows[0].pinnedComment, '');
  assert.equal(p11.rows[0].note, '旧备注');

  // domain 保存、单条修改 pinnedComment、以及 createJobs 快照 pinnedComment
  const { domain, store } = await makeTempWorkspace(t);
  domain.saveEntity('accounts', { id: 'acc_1', name: '号1', status: 'verified' });
  domain.saveEntity('pages', { id: '61500000000001', name: '专页1' });
  domain.setBindings('61500000000001', ['acc_1']);
  const post = domain.saveEntity('posts', {
    id: 'post_pin_1',
    foreign: 'Caption with pin',
    pinnedComment: '  第一行留言\n第二行留言  ',
  });
  assert.equal(post.pinnedComment, '第一行留言\n第二行留言');

  const jobs = domain.createJobs({
    entries: [{ post: 'post_pin_1', page: '61500000000001', target: '@page', accounts: ['acc_1'] }],
    startAt: new Date(Date.now() + 60000).toISOString(),
  });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].pinnedComment, '第一行留言\n第二行留言');

  // 行内修改 / 清空置顶留言
  domain.setPostPinnedComment({ ids: ['post_pin_1'], pinnedComment: '新的置顶留言' });
  assert.equal(store.read().posts[0].pinnedComment, '新的置顶留言');
  domain.setPostPinnedComment({ ids: ['post_pin_1'], pinnedComment: '   ' });
  assert.equal(store.read().posts[0].pinnedComment, '');
});

test('V8.1.88: 改帖前后点赞/评论/分享增量计算与多条记录倒序展示', () => {
  const rec = {
    id: 'rec_1',
    likes: 120,
    comments: 35,
    shares: 14,
    captured: '2026-12-31T15:00:00.000Z',
  };
  const edit1 = normalizePostEdit({
    id: 'pedit_1',
    recordId: 'rec_1',
    status: 'succeeded',
    createdAt: '2026-12-31T10:00:00.000Z',
    executedAt: '2026-12-31T10:05:00.000Z',
    newCaption: '第一次改帖文案',
    beforeMetrics: normalizeMetricsSnapshot({ likes: 50, comments: 10, shares: 4, capturedAt: '2026-12-31T10:04:00.000Z' }),
  });
  const edit2 = normalizePostEdit({
    id: 'pedit_2',
    recordId: 'rec_1',
    status: 'succeeded',
    createdAt: '2026-12-31T16:00:00.000Z',
    executedAt: '2026-12-31T16:01:00.000Z',
    newCaption: '第二次改帖文案',
    beforeMetrics: normalizeMetricsSnapshot({ likes: 120, comments: 35, shares: 14, capturedAt: '2026-12-31T16:00:50.000Z' }),
  });

  const d1 = computeEditMetricsDelta(edit1, rec);
  assert.equal(d1.delta.likes, 70);
  assert.equal(d1.delta.comments, 25);
  assert.equal(d1.delta.shares, 10);
  assert.equal(d1.needsRecollect, false);
  assert.equal(formatDeltaSigned(70), '+70');
  assert.equal(formatDeltaSigned(0), '0');
  assert.equal(formatDeltaSigned(-3), '-3');
  assert.equal(formatDeltaSigned(null), '—');

  // 第二次改帖在 16:01，记录最近采集在 15:00 -> needsRecollect 应为 true
  const d2 = computeEditMetricsDelta(edit2, rec);
  assert.equal(d2.needsRecollect, true);
  assert.equal(d2.delta.likes, 0);

  // editsForRecord 按最新在前排序
  const ordered = editsForRecord([edit1, edit2, { id: 'other', recordId: 'rec_2' }], 'rec_1');
  assert.deepEqual(ordered.map(x => x.id), ['pedit_2', 'pedit_1']);
  assert.equal(EDIT_STATUS_LABELS.scheduled, '待定时改帖');
  assert.equal(EDIT_STATUS_LABELS.succeeded, '已改帖');
});

test('V8.1.88: 改帖调度器支持单条/多选批量统一文案、立即改帖、定时到期触发、取消/立即执行与中断恢复', async t => {
  const { store, domain } = await makeTempWorkspace(t);
  domain.saveEntity('accounts', { id: 'acc_1', name: '健康号1', status: 'verified' });
  domain.saveEntity('accounts', { id: 'acc_2', name: '健康号2', status: 'verified' });
  domain.saveEntity('pages', { id: '61500000000001', name: '专页1' });
  domain.saveEntity('posts', { id: 'post_seed_1', foreign: '旧文案1' });
  domain.saveEntity('posts', { id: 'post_seed_2', foreign: '旧文案2' });
  domain.setBindings('61500000000001', ['acc_1', 'acc_2']);
  store.update('seed records + stale running edit', s => {
    s.records.push(
      { id: 'rec_1', post: 'post_seed_1', page: '61500000000001', target: '@page', link: 'https://www.facebook.com/page1/posts/101', likes: 12, comments: 3, shares: 1, captured: '2026-12-31T09:00:00.000Z', history: [], contentSnapshot: { known: true, caption: '旧文案1' } },
      { id: 'rec_2', post: 'post_seed_2', page: '61500000000001', target: '@page', link: 'https://www.facebook.com/page1/posts/102', likes: 20, comments: 5, shares: 2, captured: '2026-12-31T09:00:00.000Z', history: [], contentSnapshot: { known: true, caption: '旧文案2' } },
    );
    s.postEdits.push(normalizePostEdit({
      id: 'pedit_stale',
      recordId: 'rec_1',
      pageId: '61500000000001',
      link: 'https://www.facebook.com/page1/posts/101',
      status: 'running',
      newCaption: '上次中断',
    }));
  });

  let nowMs = Date.parse('2026-12-31T10:00:00.000Z');
  const dispatchedCalls = [];
  const fakeBrowser = {
    listTasks: () => [],
    editPost: (editId, opts) => {
      dispatchedCalls.push({ editId, ...opts });
      return { id: 'task_' + editId, editId, type: 'edit-post', status: 'queued' };
    },
  };

  const sched = createPostEditScheduler({
    store,
    browser: fakeBrowser,
    autoTick: true,
    intervalMs: 0,
    clock: () => nowMs,
  });
  t.after(() => sched.close());

  // 1. 启动恢复：上次残留 running 的改帖被自动转为 failed
  assert.equal(store.read().postEdits.find(e => e.id === 'pedit_stale').status, 'failed');

  // 2. 多选批量定时改帖：两条记录改成一模一样的文案
  const futureIso = '2026-12-31T12:00:00.000Z';
  const batchRes = sched.createEdits({
    recordIds: ['rec_1', 'rec_2'],
    newCaption: '统一批量新文案 🚀',
    mode: 'scheduled',
    scheduledAt: futureIso,
  });
  assert.equal(batchRes.created, 2);
  assert.ok(batchRes.batchId.startsWith('pedit_batch_'));
  assert.equal(batchRes.items[0].newCaption, '统一批量新文案 🚀');
  assert.equal(batchRes.items[1].newCaption, '统一批量新文案 🚀');
  assert.equal(batchRes.items[0].beforeMetrics.likes, 12);
  assert.equal(batchRes.items[1].beforeMetrics.likes, 20);

  // 未到定时时间，tick 不派发
  const t0 = await sched.tick();
  assert.equal(t0.dispatched, 0);
  assert.equal(dispatchedCalls.length, 0);

  // 取消其中第 2 条，再推进时钟到 12:01 -> 只派发第 1 条
  sched.cancelEdit(batchRes.items[1].id);
  assert.equal(store.read().postEdits.find(e => e.id === batchRes.items[1].id).status, 'canceled');

  nowMs = Date.parse('2026-12-31T12:01:00.000Z');
  const t1 = await sched.tick();
  assert.equal(t1.dispatched, 1);
  assert.equal(dispatchedCalls[0].editId, batchRes.items[0].id);
  assert.equal(store.read().postEdits.find(e => e.id === batchRes.items[0].id).status, 'running');

  // 模拟任务结束，再对已取消的第 2 条点「立即改」
  sched.onBrowserTaskDone({ editId: batchRes.items[0].id });
  sched.runNow(batchRes.items[1].id);
  await sched.tick();
  assert.equal(dispatchedCalls.length, 2);
  assert.equal(dispatchedCalls[1].editId, batchRes.items[1].id);

  // 删除已失败的旧记录
  sched.deleteEdit('pedit_stale');
  assert.equal(store.read().postEdits.some(e => e.id === 'pedit_stale'), false);
});

test('V8.1.88: 浏览器自动发表置顶留言（含小组无置顶选项时的平滑降级）', async () => {
  assert.equal(
    sameFacebookPostUrl('https://www.facebook.com/groups/123/posts/999/?foo=1', 'https://www.facebook.com/groups/123/posts/999/'),
    true
  );

  function makeCommentMockPage({ pinAvailable = true } = {}) {
    const typed = [];
    const clicks = [];
    let commentSubmitted = false;
    let menuOpened = false;
    let pinnedDone = false;
    return {
      typed,
      clicks,
      url: () => 'https://www.facebook.com/page1/posts/777/',
      goto: async () => {},
      mouse: {
        move: async () => {},
        click: async (x, y) => {
          clicks.push({ x, y });
          if (x === 420 && y === 310) menuOpened = true;
        },
        wheel: async () => {},
      },
      keyboard: {
        insertText: async s => typed.push(s),
        press: async key => {
          typed.push('[' + key + ']');
          if (key === 'Enter') commentSubmitted = true;
        },
      },
      locator: () => ({ last: () => ({ fill: async () => {} }) }),
      evaluate: async fn => {
        const src = String(fn);
        if (src.includes('/*FIND_COMMENT_BOX*/')) {
          return { found: true, label: '以专页身份写评论', bx: 200, by: 500 };
        }
        if (src.includes('/*SUBMIT_COMMENT_IN_FORM*/') || src.includes('/*CLICK_MATCHING_BTN*/')) {
          if (!commentSubmitted) { commentSubmitted = true; return { clicked: true, text: '评论', bx: 300, by: 500 }; }
          return { clicked: false };
        }
        if (src.includes('/*FIND_POSTED_COMMENT*/')) {
          if (!commentSubmitted) return { found: false };
          return { found: true, hoverX: 250, hoverY: 310, menuBtn: { bx: 420, by: 310, label: '编辑或删除此评论' } };
        }
        if (src.includes('/*CLICK_PIN_MENU_ITEM*/')) {
          if (!menuOpened) return { menuOpen: false, clicked: false, items: [] };
          if (!pinAvailable) return { menuOpen: true, clicked: false, items: ['编辑', '删除'] };
          pinnedDone = true;
          return { menuOpen: true, clicked: true, text: '置顶评论', bx: 430, by: 340, items: ['置顶评论', '编辑', '删除'] };
        }
        if (src.includes('/*VERIFY_PINNED_BADGE*/')) {
          return pinnedDone;
        }
        return null;
      },
    };
  }

  // 1. 专页帖：发表多行留言 + 点击置顶评论 -> pinned: true
  const p1 = makeCommentMockPage({ pinAvailable: true });
  const r1 = await commentAndPinOnPostInBrowser({
    page: p1,
    link: 'https://www.facebook.com/page1/posts/777/',
    commentText: '第一行置顶内容\n第二行咨询链接',
    isGroup: false,
    initialDelayMs: 0,
    sleep: async () => {},
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.commented, true);
  assert.equal(r1.pinned, true);
  assert.equal(r1.verifiedPinned, true);
  assert.deepEqual(p1.typed, ['第一行置顶内容', '[Shift+Enter]', '第二行咨询链接']);

  // 2. 小组帖无置顶选项：已留言但不报错，返回 pinUnsupported: true
  const p2 = makeCommentMockPage({ pinAvailable: false });
  const r2 = await commentAndPinOnPostInBrowser({
    page: p2,
    link: 'https://www.facebook.com/groups/888/posts/777/',
    commentText: '小组首评内容',
    isGroup: true,
    initialDelayMs: 0,
    sleep: async () => {},
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.commented, true);
  assert.equal(r2.pinned, false);
  assert.equal(r2.pinUnsupported, true);
  assert.match(r2.message, /小组/);
});

test('V8.1.88: 浏览器自动改帖（切换专页身份 -> 读改前数据 -> 编辑帖子 -> 逐字核对保存 -> 关闭弹窗）及 BrowserService 自动关窗', async t => {
  const { dir, store, domain } = await makeTempWorkspace(t);
  domain.saveEntity('accounts', { id: 'acc_1', name: '改帖号', status: 'verified', fbUserId: '100001' });
  domain.saveEntity('pages', { id: '61500000000099', name: '测试专页' });
  domain.saveEntity('posts', { id: 'post_edit_1', foreign: '原始旧文案' });
  domain.setBindings('61500000000099', ['acc_1']);
  store.update('seed record and postEdit', s => {
    s.records.push({
      id: 'rec_edit_1',
      post: 'post_edit_1',
      page: '61500000000099',
      target: '@page',
      link: 'https://www.facebook.com/page1/posts/998877/',
      likes: 10,
      comments: 2,
      shares: 1,
      captured: '2026-12-31T08:00:00.000Z',
      history: [],
      contentSnapshot: { known: true, caption: '原始旧文案' },
    });
    s.postEdits.push(normalizePostEdit({
      id: 'pedit_e2e_1',
      recordId: 'rec_edit_1',
      pageId: '61500000000099',
      target: '@page',
      link: 'https://www.facebook.com/page1/posts/998877/',
      accountId: 'acc_1',
      status: 'running',
      newCaption: '全新改后文案\n带第二行',
      beforeMetrics: normalizeMetricsSnapshot({ likes: 10, comments: 2, shares: 1 }),
    }));
  });

  // A. 直接测试 editFacebookPostInBrowser
  let editorText = '原始旧文案';
  let dialogOpen = false;
  let menuOpen = false;
  let switchedPage = false;

  const mockEditor = {
    isVisible: async () => dialogOpen,
    getAttribute: async () => '编辑帖子',
    innerText: async () => editorText,
    click: async () => {},
    fill: async val => { editorText = val; },
  };
  const mockDialog = {
    isVisible: async () => dialogOpen,
    locator: () => ({ count: async () => (dialogOpen ? 1 : 0), nth: () => mockEditor }),
  };

  function makeEditMockPage() {
    let curUrl = 'https://www.facebook.com/';
    let pageClosed = false;
    const empty = { count: async () => 0, first() { return this; }, nth() { return this; }, isVisible: async () => false };
    const one = extras => ({ count: async () => 1, first() { return this; }, nth() { return this; }, isVisible: async () => true, ...extras });
    return {
      isClosed: () => pageClosed,
      url: () => curUrl,
      goto: async u => { curUrl = u; },
      reload: async () => {},
      title: async () => 'Facebook',
      bringToFront: async () => {},
      close: async () => { pageClosed = true; },
      waitForLoadState: async () => {},
      mouse: { move: async () => {}, click: async () => {} },
      keyboard: { press: async () => {}, insertText: async s => { editorText += s; } },
      getByRole: () => empty,
      locator: sel => {
        if (sel === '[role="dialog"]') return { count: async () => (dialogOpen ? 1 : 0), nth: () => mockDialog };
        if (sel === 'body') return one({ innerText: async () => 'Facebook 18 次赞 6 条评论 3 次分享' });
        if (sel === SELECTORS.authenticated) return one({});
        return empty;
      },
      evaluate: async fn => {
        const src = String(fn);
        if (src.includes('/*OPEN_POST_MENU*/')) { menuOpen = true; return { clicked: true, label: '此帖子的操作', bx: 500, by: 150 }; }
        if (src.includes('/*CLICK_EDIT_POST_MENU*/')) {
          if (!menuOpen) return { menuOpen: false, clicked: false, items: [] };
          dialogOpen = true;
          return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 480, by: 220, items: ['编辑帖子', '删除'] };
        }
        if (src.includes('/*CLICK_MATCHING_BTN*/')) {
          dialogOpen = false;
          return { clicked: true, text: '保存', bx: 520, by: 600 };
        }
        return {
          articles: [{
            links: ['https://www.facebook.com/page1/posts/998877/'],
            labels: ['18 likes', '6 comments', '3 shares'],
          }],
        };
      },
    };
  }

  const directPage = makeEditMockPage();
  const directRes = await editFacebookPostInBrowser({
    page: directPage,
    context: {},
    link: 'https://www.facebook.com/page1/posts/998877/',
    newCaption: '全新改后文案\n带第二行',
    pageEntity: { id: '61500000000099', name: '测试专页' },
    account: { id: 'acc_1' },
    identityCookieId: async () => '100001',
    ensurePageIdentity: async () => { switchedPage = true; return { verified: true }; },
    readLiveMetrics: async () => ({ likes: 18, comments: 6, shares: 3, capturedAt: '2026-12-31T11:00:00.000Z' }),
    sleep: async () => {},
  });
  assert.equal(switchedPage, true, '当前非专页身份时必须先切换至目标专页');
  assert.equal(directRes.ok, true);
  assert.equal(editorText, '全新改后文案\n带第二行');
  assert.deepEqual(directRes.beforeMetrics, { likes: 18, comments: 6, shares: 3, capturedAt: '2026-12-31T11:00:00.000Z' });

  // B. 通过 createBrowserService.editPost 端到端执行：验证持久化 + 自动关闭浏览器
  editorText = '原始旧文案';
  dialogOpen = false;
  menuOpen = false;
  let contextClosed = false;
  const mockPages = [];
  const fakeContext = new EventEmitter();
  Object.assign(fakeContext, {
    cookies: async () => [
      { name: 'c_user', value: '100001', domain: '.facebook.com' },
      { name: 'i_user', value: '61500000000099', domain: '.facebook.com' },
    ],
    pages: () => (contextClosed ? [] : mockPages.filter(p => !p.isClosed())),
    newPage: async () => {
      const p = makeEditMockPage();
      mockPages.push(p);
      return p;
    },
    setDefaultTimeout: () => {},
    close: async () => { contextClosed = true; mockPages.length = 0; fakeContext.emit('close'); },
  });

  const browser = createBrowserService({
    store,
    dataDir: dir,
    vault: { getAccount: async () => ({}), redact: x => x },
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    logger: { info: () => {}, warn: () => {}, error: () => {}, logErrorDetailed: () => ({}), clean: v => String(v) },
    launchContext: async () => fakeContext,
    sleep: () => new Promise(r => setTimeout(r, 5)),
  });
  t.after(async () => { await browser.close(); });

  const { taskId } = browser.editPost('pedit_e2e_1', { accountId: 'acc_1' });
  const done = await browser.waitForTask(taskId);
  assert.equal(done.status, 'succeeded', `editPost failed: ${done.message}`);
  assert.equal(contextClosed, true, '改帖完成后必须自动关闭浏览器');

  const finalState = store.read();
  const savedEdit = finalState.postEdits.find(e => e.id === 'pedit_e2e_1');
  assert.equal(savedEdit.status, 'succeeded');
  assert.ok(savedEdit.executedAt, '必须记录改帖时间');
  assert.equal(savedEdit.beforeMetrics.likes, 18);
  assert.equal(savedEdit.beforeMetrics.comments, 6);
  assert.equal(savedEdit.beforeMetrics.shares, 3);

  const savedRec = finalState.records.find(r => r.id === 'rec_edit_1');
  assert.equal(savedRec.currentCaption, '全新改后文案\n带第二行');
  assert.equal(savedRec.lastEditedAt, savedEdit.executedAt);
});
