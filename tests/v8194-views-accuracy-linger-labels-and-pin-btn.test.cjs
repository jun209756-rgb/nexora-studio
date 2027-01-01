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
const { createBrowserService } = require('../src/main/browser.cjs');
const {
  extractPartialMetrics,
  sanitizePlausibleViews,
} = require('../src/main/background-collect.cjs');
const {
  randomPostSaveLingerMs,
  editFacebookPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');

test('V8.1.94 版本号、CHANGELOG、行内指标标签、红钉置顶留言按钮与预加载白名单校验', () => {
  assert.equal(pkg.version, '8.1.98');
  assert.equal(lock.version, '8.1.98');
  assert.equal(lock.packages[''].version, '8.1.98');

  const changelog = read('CHANGELOG.md');
  assert.match(changelog, /^## v8\.1\.94\b/m);
  assert.match(changelog, /红色小图钉/);
  assert.match(changelog, /观看量 ≥ 点赞数/);
  assert.match(changelog, /4–9 秒/);

  const preload = read('src/main/preload.cjs');
  assert.match(preload, /'records:pin-comment'/);

  const insights = read('src/renderer/Insights.jsx');
  assert.match(insights, /rec-cell-label">发布时间/);
  assert.match(insights, /rec-cell-label">最近采集/);
  assert.match(insights, /\['views','观看量'\],\['likes','点赞'\],\['comments','评论'\],\['shares','分享'\]/);
  assert.match(insights, /records-pin-btn/);
  assert.match(insights, /<RedPinIcon/);
  assert.match(insights, /PinCommentModal/);

  const modalSrc = read('src/renderer/PostEditModal.jsx');
  assert.match(modalSrc, /export function RedPinIcon/);
  assert.match(modalSrc, /export function PinCommentModal/);
  assert.match(modalSrc, /records:pin-comment/);
  assert.match(modalSrc, /#dc2626/);
});

test('V8.1.94 观看量准确度：剔除 views < likes 失真值、同节点取最大真实 play_count、拒绝推荐视频冲突 ID', () => {
  // 1) 物理底线校验：553 赞绝不可能只有 181 观看
  assert.equal(sanitizePlausibleViews(181, { likes: 553 }), null);
  assert.equal(sanitizePlausibleViews(14200, { likes: 553 }), 14200);
  assert.equal(sanitizePlausibleViews(0, { likes: 0 }), 0);
  assert.equal(sanitizePlausibleViews(5, { likes: null, shares: 12 }), null);

  // 2) 同节点含偏小 video_view_count (181) 与真实 play_count (14200)，且相邻推荐视频有 999999 播放 -> 精准取 14200
  const targetUrl = 'https://www.facebook.com/reel/1623630465396241/';
  const htmlGood = `<html><script type="application/json">${JSON.stringify({
    reels_queue: [
      {
        creation_story: {
          short_form_video_context: {
            video: { id: '1623630465396241', video_view_count: 181, play_count: 14200 },
          },
        },
        feedback: { total_comment_count: 289, share_count_reduced: '12' },
        fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 553 } } } },
        next_video: { video: { id: '999999888888777', play_count: 999999 } },
      },
    ],
  })}</script></html>`;
  const mGood = extractPartialMetrics(htmlGood, targetUrl);
  assert.equal(mGood.likes, 553);
  assert.equal(mGood.comments, 289);
  assert.equal(mGood.shares, 12);
  assert.equal(mGood.views, 14200, '应跳过偏小的 181 与推荐视频 999999，精准采到本帖 14200 观看量');

  // 3) 若页面仅出现明显失真的 181 (< 553 赞) -> 拒绝采信返回 null，绝不写入错误观看量
  const htmlBad = `<html><script type="application/json">${JSON.stringify({
    creation_story: {
      short_form_video_context: { video: { id: '1623630465396241', video_view_count: 181 } },
    },
    feedback: { total_comment_count: 289, share_count_reduced: '12' },
    fb_reel_react_button: { story: { feedback: { unified_reactors: { count: 553 } } } },
  })}</script></html>`;
  const mBad = extractPartialMetrics(htmlBad, targetUrl);
  assert.equal(mBad.likes, 553);
  assert.equal(mBad.views, null, '观看量 181 < 点赞 553 必须拒收并置为 null');
});

test('V8.1.94 改帖保存后随机停留 4–9 秒再关闭浏览器', async () => {
  for (let i = 0; i < 20; i++) {
    const ms = randomPostSaveLingerMs();
    assert.ok(ms >= 4000 && ms < 9000, `停留时长应在 4000–8999ms 之间，实际：${ms}`);
  }
  assert.equal(randomPostSaveLingerMs(() => 0), 4000);
  assert.equal(randomPostSaveLingerMs(() => 0.99), 8950);

  let dialogOpen = false;
  let editorVal = '原正文';
  const sleepCalls = [];
  const stepMsgs = [];

  const editorLoc = {
    isVisible: async () => dialogOpen,
    getAttribute: async () => '描述一下你的 Reels...',
    boundingBox: async () => ({ x: 200, y: 200, width: 300, height: 100 }),
    click: async () => {},
    evaluate: async (fn) => {
      const s = String(fn);
      if (s.includes('hasEmojiImg')) return editorVal;
      if (s.includes("['TEXTAREA', 'INPUT']")) return false;
      if (s.includes('DataTransfer')) return undefined;
      if (s.includes('isComment')) return { isComment: false };
      return undefined;
    },
    innerText: async () => editorVal,
  };
  const dialogLoc = {
    isVisible: async () => dialogOpen,
    evaluate: async () => ({ allowed: true, hasEditHeading: true, hasSaveBtn: true }),
    locator: () => ({ count: async () => (dialogOpen ? 1 : 0), nth: () => editorLoc }),
  };

  const page = {
    url: () => 'https://www.facebook.com/page1/posts/77777/',
    goto: async () => {},
    locator: sel => {
      if (String(sel).includes('[role="dialog"]')) {
        return { count: async () => (dialogOpen ? 1 : 0), nth: () => dialogLoc };
      }
      return { count: async () => 0, nth: () => editorLoc };
    },
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: {
      press: async k => { if (k === 'Backspace' || k === 'Delete') editorVal = ''; },
      insertText: async t => { editorVal += t; },
      type: async t => { editorVal += t; },
    },
    evaluate: async fn => {
      const s = String(fn);
      if (s.includes('/*OPEN_POST_MENU*/')) return { clicked: true, bx: 500, by: 120 };
      if (s.includes('/*CLICK_EDIT_POST_MENU*/')) { dialogOpen = true; return { menuOpen: true, clicked: true, text: '编辑帖子' }; }
      if (s.includes('/*CLICK_MATCHING_BTN*/')) { dialogOpen = false; return { clicked: true, text: '保存' }; }
      if (s.includes('/*CHECK_EDIT_DIALOG_STATE*/')) return { open: dialogOpen, editorVisible: dialogOpen, saveVisible: dialogOpen, hasPrompt: false };
      return { clicked: false };
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/page1/posts/77777/',
    newCaption: '改后的新文案 ✨',
    pageEntity: { id: '806798102507266', name: '测试专页' },
    identityCookieId: async () => '806798102507266',
    step: async (_t, _p, msg) => { stepMsgs.push(msg); },
    sleep: async ms => { sleepCalls.push(ms); },
  });

  assert.equal(res.ok, true);
  assert.ok(res.lingerMs >= 4000 && res.lingerMs < 9000, '改帖结果应记录随机停留时长');
  assert.ok(sleepCalls.includes(res.lingerMs), '应在保存完成后真正执行随机停留 sleep');
  assert.ok(stepMsgs.some(m => /随机停留 \d+ 秒/.test(m)), '应输出清晰停留步骤日志');
});

test('V8.1.94 发布记录页一键立即补发「置顶留言」pinCommentOnRecord（无倒计时 + 手机端模拟置顶 + 回写状态）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8194-pin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed record for pin', s => {
    s.settings.autoLoginOnTask = false;
    s.accounts.push({ id: 'acc_1', name: '主账号', fbid: '10001', status: 'verified' });
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.posts.push({ id: 'post_pin_1', foreign: '原帖文案', zh: '' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1', identity: '测试专页' });
    s.records.push({
      id: 'rec_pin_1',
      post: 'post_pin_1',
      page: '806798102507266',
      target: '@page',
      account: 'acc_1',
      link: 'https://www.facebook.com/reel/1623630465396241/',
      published: '2027-01-01T10:00:00.000Z',
      views: 181, // 同时测历史污染观看量
      likes: 553,
      history: [],
    });
  });

  let curDesktop = 'https://www.facebook.com/';
  let curMobile = '';
  let mobileBoxReady = false;
  let mobileSent = false;
  let mobileLongPressed = false;
  let mobilePinClicked = false;
  let mobileClosed = false;

  const desktopPage = {
    url: () => curDesktop,
    isClosed: () => false,
    locator: sel => {
      const s = String(sel || '');
      const isAuth = s.includes('[role="navigation"]') || s.includes('[role="main"]') || s.includes('a[href^="/groups/"]');
      return {
        count: async () => (isAuth ? 1 : 0),
        first: () => ({ isVisible: async () => isAuth }),
        nth: () => ({ isVisible: async () => isAuth }),
        innerText: async () => (s === 'body' ? 'Facebook Home' : ''),
      };
    },
    goto: async u => { curDesktop = u; return { status: () => 200 }; },
    evaluate: async () => ({ clicked: false }),
    bringToFront: async () => {},
    close: async () => {},
  };

  const mobilePage = {
    url: () => curMobile,
    setViewportSize: async () => {},
    goto: async u => { curMobile = u; },
    close: async () => { mobileClosed = true; },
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
        mobilePinClicked = true;
        return { menuOpen: true, clicked: true, text: '置顶评论', items: ['置顶评论', '复制'] };
      }
      if (src.includes('/*VERIFY_MOBILE_PINNED_BADGE*/')) return mobilePinClicked;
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

  const ctx = {
    pages: () => [desktopPage],
    newPage: async () => mobilePage,
    newCDPSession: async () => fakeCdp,
    cookies: async () => [{ name: 'c_user', value: '10001' }, { name: 'i_user', value: '806798102507266' }],
    setDefaultTimeout: () => {},
    on: () => {},
    close: async () => {},
  };

  const browser = createBrowserService({
    store,
    vault: { getAccount: async () => ({}), getCookies: async () => [], redact: s => String(s ?? '') },
    dataDir: dir,
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    sleep: async () => {},
    launchContext: async () => ctx,
  });
  t.after(() => browser.close());

  const { taskId } = browser.pinCommentOnRecord('rec_pin_1', {
    commentText: 'https://invite.viber.com/hello\n欢迎加入交流',
  });
  const finalTask = await browser.waitForTask(taskId);
  assert.equal(finalTask?.status, 'succeeded', `置顶留言应成功，实际：${finalTask?.status} / ${finalTask?.message}`);
  assert.equal(curMobile, 'https://m.facebook.com/reel/1623630465396241/');
  assert.equal(mobileClosed, true);

  const recAfter = store.read().records.find(r => r.id === 'rec_pin_1');
  assert.equal(recAfter.pinnedCommentStatus, 'done');
  assert.equal(recAfter.pinnedCommentText, 'https://invite.viber.com/hello\n欢迎加入交流');
  assert.equal(recAfter.pinnedCommentError, '');
});
