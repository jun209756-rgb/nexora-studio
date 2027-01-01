'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

const { openStore } = require('../src/main/store.cjs');
const {
  createDomain,
  normalizePinnedCommentPresets,
  normalizeRecordPinnedComments,
  appendRecordPinnedComment,
} = require('../src/main/domain.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const {
  randomPinCommentLingerMs,
  commentAndPinOnPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');

test('V8.1.96 版本号、CHANGELOG、置顶留言预设与发布记录展示组件完整接线，且彻底移除旧误报提示文案', () => {
  assert.equal(pkg.version, '8.1.97');
  assert.equal(lock.version, '8.1.97');
  assert.equal(lock.packages[''].version, '8.1.97');

  const changelog = read('CHANGELOG.md');
  assert.match(changelog, /^## v8\.1\.96\b/m);
  assert.match(changelog, /自然缓停再关浏览器/);
  assert.match(changelog, /置顶留言支持软件内预设与一键填入/);
  assert.match(changelog, /逐条展示已置顶留言内容/);

  // 确认旧的误导提示文案已经从主进程动作模块与渲染层彻底移除
  const actionsSrc = read('src/main/browser-post-actions.cjs');
  assert.equal(actionsSrc.includes('已自动发表留言，但留言菜单中未看到「置顶评论」选项（请人工确认）。'), false);
  assert.equal(actionsSrc.includes('但操作菜单中未看到「置顶评论」选项'), false);

  const modalSrc = read('src/renderer/PostEditModal.jsx');
  assert.match(modalSrc, /export function PinnedCommentPresetBar/);
  assert.match(modalSrc, /export function RecordPinnedCommentsRow/);
  assert.match(modalSrc, /export function pinnedCommentsForRecord/);
  assert.match(modalSrc, /export function stripLegacyFalsePinWarning/);
  assert.match(modalSrc, /pinnedCommentPresets/);

  const insightsSrc = read('src/renderer/Insights.jsx');
  assert.match(insightsSrc, /<RecordPinnedCommentsRow\b/);
  assert.match(insightsSrc, /pinnedCommentsForRecord/);
  assert.match(insightsSrc, /stripLegacyFalsePinWarning/);

  const pubSrc = read('src/renderer/Publishing.jsx');
  assert.match(pubSrc, /PinnedCommentPresetBar/);

  const formsSrc = read('src/renderer/Forms.jsx');
  assert.match(formsSrc, /PinnedCommentPresetBar/);
});

test('V8.1.96 置顶留言预设保存、归一化与持久化（domain.saveSettings）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8196-presets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);

  const saved = domain.saveSettings({
    pinnedCommentPresets: [
      { id: 'p1', label: 'Viber 祈祷群', text: '  https://invite.viber.com/group1\r\n欢迎加入！  ' },
      { id: '', label: 'WhatsApp 联系', text: 'https://wa.me/123456' },
      { id: 'empty_drop', label: '空的应被丢弃', text: '   ' },
      '纯字符串也能自动归一化',
    ],
  });

  assert.equal(saved.pinnedCommentPresets.length, 3);
  assert.equal(saved.pinnedCommentPresets[0].id, 'p1');
  assert.equal(saved.pinnedCommentPresets[0].label, 'Viber 祈祷群');
  assert.equal(saved.pinnedCommentPresets[0].text, 'https://invite.viber.com/group1\n欢迎加入！');
  assert.equal(saved.pinnedCommentPresets[1].label, 'WhatsApp 联系');
  assert.ok(saved.pinnedCommentPresets[1].id.startsWith('pinp_'));
  assert.equal(saved.pinnedCommentPresets[2].text, '纯字符串也能自动归一化');

  // 非数组输入安全返回空数组
  assert.deepEqual(normalizePinnedCommentPresets(null), []);
});

test('V8.1.96 置顶留言自然缓停（5–10 秒）且 FB 专页无字面「置顶评论」菜单项时不再报误导警告、直接记为已置顶', async () => {
  for (let i = 0; i < 20; i++) {
    const ms = randomPinCommentLingerMs();
    assert.ok(ms >= 5000 && ms < 10000, `置顶留言停留时长应在 5000–9999ms，实际：${ms}`);
  }
  assert.equal(randomPinCommentLingerMs(() => 0), 5000);
  assert.equal(randomPinCommentLingerMs(() => 0.99), 9950);

  // 1) 手机端模式：菜单已打开但 FB 界面没有字面「置顶评论」（实际已置顶）-> 必须先自然停留再关 mobilePage，且返回 pinned: true 无误报提示
  const mobileEvents = [];
  const mobileSleeps = [];
  let mobileBoxReady = false;
  let mobileSent = false;
  let mobileLongPressed = false;

  const mobilePage = {
    url: () => 'https://m.facebook.com/reel/997901053200187/',
    setViewportSize: async () => {},
    goto: async () => {},
    close: async () => { mobileEvents.push('mobile-close'); },
    keyboard: { insertText: async () => {}, press: async () => {} },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_MOBILE_COMMENT_BOX*/')) return { found: true, isEditable: mobileBoxReady, bx: 180, by: 860 };
      if (src.includes('/*SUBMIT_MOBILE_COMMENT*/')) { mobileSent = true; return { clicked: true, label: '发送' }; }
      if (src.includes('/*FIND_MOBILE_POSTED_COMMENT*/')) {
        if (!mobileSent) return { found: false, pending: false };
        return { found: true, pending: false, menuBtn: null, pressPoints: [{ x: 180, y: 620 }] };
      }
      if (src.includes('/*CLICK_MOBILE_PIN_SHEET*/')) {
        if (!mobileLongPressed) return { menuOpen: false, clicked: false, items: [] };
        return { menuOpen: true, clicked: false, items: ['复制', '编辑', '删除'] };
      }
      return { clicked: false };
    },
  };
  const fakeCdp = {
    send: async (method, params) => {
      if (method === 'Input.dispatchTouchEvent' && params.type === 'touchStart') {
        const y = params.touchPoints?.[0]?.y || 0;
        if (y === 860) mobileBoxReady = true;
        if (y === 620) mobileLongPressed = true;
      }
    },
    detach: async () => {},
  };

  const resMobile = await commentAndPinOnPostInBrowser({
    page: { url: () => 'https://www.facebook.com/reel/997901053200187/' },
    context: { newPage: async () => mobilePage, newCDPSession: async () => fakeCdp },
    link: 'https://www.facebook.com/reel/997901053200187/',
    commentText: '第一条置顶留言内容',
    isGroup: false,
    initialDelayMs: 0,
    sleep: async ms => {
      mobileSleeps.push(ms);
      if (ms >= 5000) mobileEvents.push(`linger-${ms}`);
    },
  });

  assert.equal(resMobile.ok, true);
  assert.equal(resMobile.commented, true);
  assert.equal(resMobile.pinned, true, '专页/Reels 留言菜单无字面置顶字样时应直接记为已置顶');
  assert.ok(!/未看到「置顶评论」/.test(resMobile.message || ''));
  assert.ok(resMobile.lingerMs >= 5000 && resMobile.lingerMs < 10000);
  assert.ok(mobileSleeps.includes(resMobile.lingerMs), '必须在关闭手机端标签页前实际执行随机停留');
  const lingerIdx = mobileEvents.findIndex(e => e.startsWith('linger-'));
  const closeIdx = mobileEvents.indexOf('mobile-close');
  assert.ok(lingerIdx >= 0 && closeIdx > lingerIdx, '必须先完成自然停留再关闭 mobilePage');

  // 2) 桌面端模式（无 context.newPage）：菜单不含字面「置顶评论」-> 同样 pinned: true、无误报提示且自然停留
  let desktopSubmitted = false;
  let desktopMenuOpen = false;
  const desktopSleeps = [];
  const desktopPage = {
    url: () => 'https://www.facebook.com/page1/posts/555/',
    goto: async () => {},
    keyboard: { insertText: async () => {}, press: async () => {} },
    mouse: { move: async () => {}, click: async x => { if (x === 420) desktopMenuOpen = true; } },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_COMMENT_BOX*/')) return { found: true, bx: 200, by: 500 };
      if (src.includes('/*SUBMIT_COMMENT_IN_FORM*/')) { desktopSubmitted = true; return { clicked: true, text: '评论' }; }
      if (src.includes('/*FIND_POSTED_COMMENT*/')) {
        if (!desktopSubmitted) return { found: false };
        return { found: true, hoverX: 250, hoverY: 310, menuBtn: { bx: 420, by: 310 } };
      }
      if (src.includes('/*CLICK_PIN_MENU_ITEM*/')) {
        if (!desktopMenuOpen) return { menuOpen: false, clicked: false, items: [] };
        return { menuOpen: true, clicked: false, items: ['编辑', '删除'] };
      }
      return null;
    },
  };
  const resDesktop = await commentAndPinOnPostInBrowser({
    page: desktopPage,
    link: 'https://www.facebook.com/page1/posts/555/',
    commentText: '桌面端置顶留言',
    isGroup: false,
    initialDelayMs: 0,
    sleep: async ms => { desktopSleeps.push(ms); },
  });
  assert.equal(resDesktop.ok, true);
  assert.equal(resDesktop.pinned, true);
  assert.ok(!/未看到「置顶评论」/.test(resDesktop.message || ''));
  assert.ok(desktopSleeps.includes(resDesktop.lingerMs));
});

test('V8.1.96 历史记录自动清理旧误报提示 + 多条置顶留言完整留存到 record.pinnedComments 并在关窗前缓停', async t => {
  // 1) 旧记录无损迁移：剥离旧误报提示，专页帖 commented_not_pinned 升为 done 并补齐 pinnedComments
  const legacyRec = {
    id: 'rec_old',
    target: '@page',
    pinnedCommentText: '历史已置顶的第一条留言',
    pinnedCommentStatus: 'commented_not_pinned',
    pinnedCommentError: '已自动发表留言，但留言菜单中未看到「置顶评论」选项（请人工确认）。',
    pinnedCommentAt: '2027-01-01T10:00:00.000Z',
  };
  const migrated = normalizeRecordPinnedComments(legacyRec);
  assert.equal(legacyRec.pinnedCommentStatus, 'done');
  assert.equal(legacyRec.pinnedCommentError, '');
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].text, '历史已置顶的第一条留言');

  // 2) 连续追加第二条置顶留言时保留第一条不覆盖
  appendRecordPinnedComment(legacyRec, {
    text: '手动补发的第二条置顶留言 https://wa.me/999',
    status: 'done',
    accountId: 'acc_1',
    accountName: '主号',
    source: 'manual_pin',
  });
  assert.equal(legacyRec.pinnedComments.length, 2);
  assert.equal(legacyRec.pinnedComments[0].text, '历史已置顶的第一条留言');
  assert.equal(legacyRec.pinnedComments[1].text, '手动补发的第二条置顶留言 https://wa.me/999');

  // 3) BrowserService.pinCommentOnRecord 端到端验证：保留已有第 1 条 + 写入第 2 条 + 关窗前执行缓停
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8196-pin-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed record with existing pin', s => {
    s.settings.autoLoginOnTask = false;
    s.accounts.push({ id: 'acc_1', name: '主力号', fbid: '10001', status: 'verified' });
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.posts.push({ id: 'post_1', foreign: '原帖文案', zh: '' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1', identity: '测试专页' });
    s.records.push({
      id: 'rec_1',
      post: 'post_1',
      page: '806798102507266',
      target: '@page',
      account: 'acc_1',
      link: 'https://www.facebook.com/reel/997901053200187/',
      published: '2027-01-01T09:00:00.000Z',
      pinnedCommentText: '发帖时自动置顶的第 1 条留言',
      pinnedCommentStatus: 'done',
      pinnedCommentAt: '2027-01-01T09:02:00.000Z',
      history: [],
    });
  });

  const sleepLog = [];
  let desktopClosed = false;
  let mobileClosed = false;
  let ctxClosed = false;
  let mobileBoxReady = false;
  let mobileSent = false;
  let mobileLongPressed = false;

  const desktopPage = {
    url: () => 'https://www.facebook.com/',
    isClosed: () => desktopClosed,
    locator: sel => {
      const s = String(sel || '');
      const ok = s.includes('[role="navigation"]') || s.includes('[role="main"]') || s.includes('a[href^="/groups/"]');
      return { count: async () => (ok ? 1 : 0), first: () => ({ isVisible: async () => ok }), nth: () => ({ isVisible: async () => ok }), innerText: async () => 'Facebook' };
    },
    goto: async () => ({ status: () => 200 }),
    evaluate: async () => ({ clicked: false }),
    bringToFront: async () => {},
    close: async () => { desktopClosed = true; },
  };
  const mobilePage = {
    url: () => 'https://m.facebook.com/reel/997901053200187/',
    isClosed: () => mobileClosed,
    setViewportSize: async () => {},
    goto: async () => {},
    close: async () => { mobileClosed = true; },
    keyboard: { insertText: async () => {}, press: async () => {} },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_MOBILE_COMMENT_BOX*/')) return { found: true, isEditable: mobileBoxReady, bx: 180, by: 860 };
      if (src.includes('/*SUBMIT_MOBILE_COMMENT*/')) { mobileSent = true; return { clicked: true, label: '发送' }; }
      if (src.includes('/*FIND_MOBILE_POSTED_COMMENT*/')) return mobileSent ? { found: true, pending: false, menuBtn: null, pressPoints: [{ x: 180, y: 620 }] } : { found: false, pending: false };
      if (src.includes('/*CLICK_MOBILE_PIN_SHEET*/')) return mobileLongPressed ? { menuOpen: true, clicked: false, items: ['复制', '删除'] } : { menuOpen: false, clicked: false, items: [] };
      return { clicked: false };
    },
  };
  const fakeCdp = {
    send: async (m, p) => {
      if (m === 'Input.dispatchTouchEvent' && p.type === 'touchStart') {
        if (p.touchPoints?.[0]?.y === 860) mobileBoxReady = true;
        if (p.touchPoints?.[0]?.y === 620) mobileLongPressed = true;
      }
    },
    detach: async () => {},
  };
  const ctx = {
    pages: () => (desktopClosed ? [] : [desktopPage]),
    newPage: async () => mobilePage,
    newCDPSession: async () => fakeCdp,
    cookies: async () => [{ name: 'c_user', value: '10001' }, { name: 'i_user', value: '806798102507266' }],
    setDefaultTimeout: () => {},
    on: () => {},
    close: async () => { ctxClosed = true; },
  };

  const browser = createBrowserService({
    store,
    vault: { getAccount: async () => ({}), getCookies: async () => [], redact: s => String(s ?? '') },
    dataDir: dir,
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    sleep: async ms => { sleepLog.push(ms); },
    launchContext: async () => ctx,
  });
  t.after(() => browser.close());

  const { taskId } = browser.pinCommentOnRecord('rec_1', {
    commentText: '手动补发的第 2 条置顶留言',
  });
  const finalTask = await browser.waitForTask(taskId);
  assert.equal(finalTask?.status, 'succeeded');
  assert.equal(mobileClosed, true);
  assert.equal(ctxClosed, true, `浏览器应自动关闭，实际：${JSON.stringify(finalTask?.autoCloseDecision)}`);
  assert.ok(sleepLog.some(ms => ms >= 5000), '手机端置顶完成后应自然停留 5–10 秒');
  assert.ok(sleepLog.some(ms => ms >= 2500 && ms < 5000), '关闭浏览器前应再执行缓停缓冲');

  const recAfter = store.read().records.find(r => r.id === 'rec_1');
  assert.equal(recAfter.pinnedCommentStatus, 'done');
  assert.equal(recAfter.pinnedCommentError, '');
  assert.equal(recAfter.pinnedComments.length, 2, '应完整保留每条置顶留言内容供「发布记录与采集」展示');
  assert.equal(recAfter.pinnedComments[0].text, '发帖时自动置顶的第 1 条留言');
  assert.equal(recAfter.pinnedComments[1].text, '手动补发的第 2 条置顶留言');
  assert.equal(recAfter.pinnedComments[1].source, 'manual_pin');
});
