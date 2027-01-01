'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const lock = require('../package-lock.json');
const { openStore } = require('../src/main/store.cjs');
const { createDomain } = require('../src/main/domain.cjs');
const { MediaService } = require('../src/main/media.cjs');
const { createPostEditScheduler } = require('../src/main/post-edits.cjs');
const { buildSmartRandomCaption, evaluateAutoEditDecision } = require('../src/main/auto-edit-rules.cjs');
const { computeEditRoundTimeline, computeUnifiedEditCards } = require('../src/main/post-edit-summary.cjs');
const { expandRepeatedImageFiles } = require('../src/main/browser.cjs');
const { importLocalMediaFiles, classifyLocalMediaPath } = require('../src/main/local-import.cjs');
const {
  POST_SAVE_PROMPT_RE,
  SAVE_EDIT_EXCLUDE_RE,
  COMMENT_TOGGLE_RE,
  editFacebookPostInBrowser,
  commentAndPinOnPostInBrowser,
} = require('../src/main/browser-post-actions.cjs');

test('V8.1.91 版本号与源码完整性校验', () => {
  assert.equal(pkg.version, '8.1.94');
  assert.equal(lock.version, '8.1.94');
  assert.equal(lock.packages[''].version, '8.1.94');
});

test('V8.1.91 改帖保存后出现「发布原帖」提示不再误点且直接判定保存成功', async () => {
  assert.ok(POST_SAVE_PROMPT_RE.test('是否发布原帖？'), 'POST_SAVE_PROMPT_RE 应识别「发布原帖」提示');
  assert.ok(SAVE_EDIT_EXCLUDE_RE.test('发布原帖'), 'SAVE_EDIT_EXCLUDE_RE 应排除「发布原帖」避免误点');

  let stage = 'editing'; // 'editing' -> 'upsell_prompt'
  let editorText = '旧文案';
  let saveClicked = 0;

  const editor = {
    isVisible: async () => stage === 'editing',
    getAttribute: async () => '编辑帖子',
    click: async () => {},
    innerText: async () => editorText,
    evaluate: async fn => (String(fn).includes('hasEmojiImg') ? editorText : false),
  };

  const dialog = {
    isVisible: async () => true,
    locator: sel => {
      if (sel.includes('textbox') || sel.includes('contenteditable')) {
        return { count: async () => (stage === 'editing' ? 1 : 0), nth: () => editor };
      }
      return { count: async () => 0, nth: () => editor };
    },
    evaluate: async () => ({
      visible: true,
      hasEditor: stage === 'editing',
      hasSave: false,
      saveDisabled: false,
      hasProgress: false,
      hasDiscardPrompt: false,
      hasPostSavePrompt: stage === 'upsell_prompt',
    }),
  };

  const page = {
    url: () => 'https://www.facebook.com/groups/966992681214176/posts/1977583353488432/',
    goto: async () => {},
    locator: sel => {
      if (sel === '[role="dialog"]') return { count: async () => 1, nth: () => dialog };
      return { count: async () => (stage === 'editing' ? 1 : 0), nth: () => editor };
    },
    keyboard: {
      press: async key => { if (key === 'Backspace') editorText = ''; },
      insertText: async txt => { editorText += txt; },
      type: async ch => { editorText += ch; },
    },
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/*OPEN_POST_MENU*/')) return { clicked: true, bx: 500, by: 120, totalCandidates: 1 };
      if (src.includes('/*CLICK_EDIT_POST_MENU*/')) return { menuOpen: true, clicked: true, text: '编辑帖子', bx: 510, by: 200, items: ['编辑帖子'] };
      if (src.includes('/*CLICK_MATCHING_BTN*/')) {
        const pats = (arg?.patternSources || []).join(' ');
        if (pats.includes('保存')) {
          saveClicked++;
          stage = 'upsell_prompt';
          return { clicked: true, text: '保存', bx: 520, by: 520 };
        }
        return { clicked: false };
      }
      return { clicked: false };
    },
  };

  const res = await editFacebookPostInBrowser({
    page,
    context: {},
    link: 'https://www.facebook.com/groups/966992681214176/posts/1977583353488432/',
    newCaption: '新文案 ✝️✨',
    readLiveMetrics: async () => ({ likes: 10, comments: 2, shares: 1, views: null }),
    sleep: async () => {},
  });

  assert.equal(res.ok, true, '出现「发布原帖」等保存后提示应判改帖成功');
  assert.equal(saveClicked, 1, '不应重复点击保存或误点「发布原帖」');
  assert.equal(editorText, '新文案 ✝️✨');
});

test('V8.1.91 严格执行框内编辑内容 + 点击「立即改」立即清零倒计时 scheduledAt', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8191-edit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed', s => {
    s.pages.push({ id: '806798102507266', name: '测试专页' });
    s.accounts.push({ id: 'acc_1', name: '主账号', status: 'verified' });
    s.bindings.push({ page: '806798102507266', account: 'acc_1' });
    s.posts.push({ id: 'post_1', foreign: '原正文', zh: '' });
    s.records.push({
      id: 'rec_1',
      post: 'post_1',
      page: '806798102507266',
      account: 'acc_1',
      target: '@page',
      link: 'https://www.facebook.com/reel/29828552266765703/',
      published: '2027-01-01T10:00:00.000Z',
      history: [],
    });
  });

  const dispatched = [];
  const sched = createPostEditScheduler({
    store,
    browser: { editPost: (editId, opts) => { dispatched.push({ editId, opts }); return { taskId: 'task_1' }; }, listTasks: () => [] },
    autoTick: false,
  });
  t.after(() => sched.close());

  const res = sched.scheduleAutoEditsForRecords({
    recordIds: ['rec_1'],
    configOverride: { offsetsMinutes: [60, 180], routeRounds: 2, perPostRandomize: false },
  });
  const firstId = res.items[0].id;
  assert.ok(res.items[0].scheduledAt, '定时轮次初始应有 scheduledAt');

  // 1) 在框中编辑该轮文案后，必须同时写入 fixedCaption 与 newCaption，并转为 manual 锁定执行
  const updated = sched.updateEdit({ id: firstId, newCaption: '用户亲手编辑的精确文案 ☦️' });
  assert.equal(updated.newCaption, '用户亲手编辑的精确文案 ☦️');
  assert.equal(updated.fixedCaption, '用户亲手编辑的精确文案 ☦️');
  assert.equal(updated.editKind, 'manual');

  // 2) 点击「立即改」后，scheduledAt 立即清空（不再显示倒计时），且派发时严格带该文案
  const running = sched.runNow(firstId);
  assert.equal(running.mode, 'now');
  assert.equal(running.scheduledAt, '');
  await sched.tick();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].editId, firstId);
  assert.equal(store.read().postEdits.find(e => e.id === firstId).fixedCaption, '用户亲手编辑的精确文案 ☦️');
});

test('V8.1.91 随机改帖不回退旧 baseCaption、跨轮次防重复文案、最新轮次按本机时钟实时走动历时', () => {
  const captionTable = [
    { id: 'c1', text: 'Dete moje, blagosiljam te. Hoćeš li joj reći jedno „Amin“?', zh: '孩子我祝福你', enabled: true },
    { id: 'c2', text: 'Da li prihvataš da te Bog blagoslovi? Da / Ne', zh: '你愿意接受上帝祝福吗', enabled: true },
    { id: 'c3', text: 'Neka mir i blagoslov budu u tvom domu danas.', zh: '愿平安与祝福今日降临', enabled: true },
    { id: 'c4', text: 'Ko veruje u čudo danas, neka napiše Amin.', zh: '今日相信奇迹请写阿门', enabled: true },
  ];

  // 第 2 轮已改为 c2，第 3 轮绝不能退回到旧 baseCaption (c1)，且不能在 recentCaptions 中重复抽取
  const step3 = buildSmartRandomCaption({
    baseCaption: captionTable[0].text,
    currentCaption: captionTable[1].text + ' 💪💎👏🕯️',
    captionTable,
    captionStrategy: 'smart',
    recentCaptions: [captionTable[0].text, captionTable[1].text],
    rng: () => 0.5,
  });
  assert.ok(!step3.nextCaption.includes('Dete moje'), '不得回退到已被改掉的旧 baseCaption');
  assert.ok(!step3.nextCaption.includes('Da li prihvataš'), '在文案池足够时应换新文案，避免连续重复');

  // 卡片预览：连续 3 轮待改预览应彼此不同，且最新已改成功轮次按 nowMs 实时走动历时
  const record = {
    id: 'rec_live',
    page: '12345',
    published: '2027-01-01T12:00:00.000Z',
    captured: '2027-01-01T12:20:00.000Z',
    currentCaption: captionTable[1].text + ' 💪💎👏🕯️',
    likes: 85,
    comments: 30,
    shares: 3,
    views: 1424,
    contentSnapshot: { known: true, caption: captionTable[0].text },
  };
  const edits = [
    {
      id: 'ed_1',
      recordId: 'rec_live',
      status: 'succeeded',
      editKind: 'manual',
      executedAt: '2027-01-01T12:10:00.000Z',
      newCaption: captionTable[1].text + ' 💪💎👏🕯️',
      beforeMetrics: { likes: 80, comments: 28, shares: 3, views: 1400 },
    },
    { id: 'ed_2', recordId: 'rec_live', status: 'scheduled', editKind: 'auto_rule', scheduledAt: '2027-01-01T14:00:00.000Z', baseCaption: captionTable[0].text },
    { id: 'ed_3', recordId: 'rec_live', status: 'scheduled', editKind: 'auto_rule', scheduledAt: '2027-01-01T16:00:00.000Z', baseCaption: captionTable[0].text },
    { id: 'ed_4', recordId: 'rec_live', status: 'scheduled', editKind: 'auto_rule', scheduledAt: '2027-01-01T19:00:00.000Z', baseCaption: captionTable[0].text },
  ];

  // 假设现在电脑时间是 13:45（距 12:10 改帖已过 1 小时 35 分钟），而不是停在 12:20 采集时间（10 分钟）
  const liveNowMs = Date.parse('2027-01-01T13:45:00.000Z');
  const tl = computeEditRoundTimeline(record, edits, liveNowMs);
  assert.equal(tl.length, 1);
  assert.equal(tl[0].windowMs, 95 * 60000, '最新已改轮次历时应按电脑当前时间 liveNowMs 实时计算');
  assert.equal(tl[0].windowLabel, '1 小时 35 分');

  const unified = computeUnifiedEditCards(record, edits, { captionTable, captionStrategy: 'smart' }, liveNowMs);
  const upcomingPreviews = unified.cards.slice(1).map(c => c.previewCaption);
  assert.equal(new Set(upcomingPreviews).size, 3, '连续 3 轮待改预览应各不相同，不能每轮复制同一条文案');
  assert.ok(upcomingPreviews.every(txt => !txt.includes('Dete moje') || upcomingPreviews.filter(x => x.includes('Dete moje')).length <= 1));
});

test('V8.1.91 置顶留言增强：支持 Reels 评论按钮正则、表单内提交不误点全局按钮、切最新排序并成功置顶', async () => {
  assert.ok(COMMENT_TOGGLE_RE.test('评论 0'), 'Reels「评论 0」按钮应被 COMMENT_TOGGLE_RE 识别');
  assert.ok(COMMENT_TOGGLE_RE.test('查看评论'), '「查看评论」按钮应被识别');

  let ensuredIdentity = false;
  let typedText = '';
  let pressedEnter = false;
  let pinnedClicked = false;

  const fakeBox = {
    isVisible: async () => true,
    click: async () => {},
    evaluate: async () => {},
  };
  const page = {
    url: () => 'https://www.facebook.com/reel/29828552266765703/',
    goto: async () => {},
    locator: () => ({ count: async () => 1, nth: () => fakeBox, last: () => fakeBox }),
    keyboard: {
      insertText: async txt => { typedText += txt; },
      type: async txt => { typedText += txt; },
      press: async key => { if (key === 'Enter') pressedEnter = true; },
    },
    mouse: {
      move: async () => {},
      click: async () => {},
      wheel: async () => {},
    },
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('/*FIND_COMMENT_BOX*/')) return { found: true, bx: 1120, by: 760 };
      if (src.includes('/*SUBMIT_COMMENT_IN_FORM*/')) return { clicked: false };
      if (src.includes('/*FIND_POSTED_COMMENT*/')) {
        return { found: true, hoverX: 850, hoverY: 420, hoverRightX: 1100, menuBtn: { bx: 1095, by: 420 } };
      }
      if (src.includes('/*CLICK_PIN_MENU_ITEM*/')) {
        pinnedClicked = true;
        return { menuOpen: true, clicked: true, text: '置顶评论', items: ['置顶评论', '编辑', '删除'] };
      }
      if (src.includes('/*VERIFY_PINNED_BADGE*/')) return true;
      return { clicked: false };
    },
  };

  const res = await commentAndPinOnPostInBrowser({
    page,
    context: {},
    pageEntity: { id: '806798102507266', name: '测试专页' },
    ensurePageIdentity: async () => { ensuredIdentity = true; return { verified: true }; },
    link: 'https://www.facebook.com/reel/29828552266765703/',
    commentText: 'https://invite.viber.com/test 点击加入祷告群',
    initialDelayMs: 0,
    sleep: async () => {},
  });

  assert.equal(ensuredIdentity, true, '置顶留言前应核对并确保处于专页身份');
  assert.ok(typedText.includes('https://invite.viber.com/test'), '应完整填入评论文本');
  assert.equal(pressedEnter, true, '表单内无提交按钮时应按 Enter 发出评论而非误点页面其他按钮');
  assert.equal(pinnedClicked, true);
  assert.equal(res.commented, true);
  assert.equal(res.pinned, true);
  assert.equal(res.ok, true);
});

test('V8.1.91 帖文分组自动匹配默认专页 resolveDefaultPageForGroup', async () => {
  const { resolveDefaultPageForGroup } = await import('../src/renderer/groups-library.mjs');
  const state = {
    pages: [
      { id: '101', name: '奥斯特罗格下方的寂静之光', fbName: 'Тиха светлост испод Острога' },
      { id: '102', name: '我心中的图曼修道院', fbName: 'Манастир Тумане у мом срцу' },
      { id: '103', name: '正统之光', fbName: 'Светлост православља' },
    ],
    settings: { groupPageBindings: { '自定义分组A': '103' } },
    posts: [],
    records: [],
    jobs: [],
  };

  assert.equal(resolveDefaultPageForGroup('自定义分组A', state), '103', '显式绑定优先级最高');
  assert.equal(resolveDefaultPageForGroup('我心中的图曼修道院', state), '102', '精确名称匹配');
  assert.equal(resolveDefaultPageForGroup('RS-我心中的图曼修道院', state), '102', '带 RS- 前缀分组应自动匹配对应专页');
  assert.equal(resolveDefaultPageForGroup('BG_正统之光', state), '103', '带 BG_ 前缀分组应自动匹配对应专页');
  assert.equal(resolveDefaultPageForGroup('完全不相关分组', state), '', '无匹配时返回空字符串');
});

test('V8.1.91 单帖重复上传图片次数 mediaRepeatCount 持久化 + expandRepeatedImageFiles 生成去重副本并可清理', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8191-repeat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());
  const domain = createDomain(store);

  // 最小有效 1x1 PNG
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
  const srcImg = path.join(dir, 'sample.png');
  fs.writeFileSync(srcImg, pngBytes);

  // 1) 本地拖放导入（支持指定分组 + repeatCount = 2 + separate & combine 两种模式）
  const fakeMedia = new MediaService({
    store,
    dataDir: dir,
    google: {},
    vault: { getKeys: () => ({}) },
    imageTools: { thumbnail: async b => b },
  });

  const imp = await importLocalMediaFiles({
    filePaths: [srcImg],
    domain,
    media: fakeMedia,
    group: 'RS-我心中的图曼修道院',
    foreign: '本地拖放测试文案',
    mediaRepeatCount: 2,
    mode: 'separate',
  });
  assert.equal(imp.count, 1);
  assert.equal(imp.group, 'RS-我心中的图曼修道院');
  const savedPost = store.read().posts.find(p => p.id === imp.ids[0]);
  assert.ok(savedPost);
  assert.equal(savedPost.mediaRepeatCount, 2);
  assert.equal(savedPost.group, 'RS-我心中的图曼修道院');
  assert.ok(savedPost.mediaId);

  // setPostFlags 可实时调整重复上传次数并限幅到 1..10
  domain.setPostFlags({ ids: [savedPost.id], patch: { mediaRepeatCount: 3 } });
  assert.equal(store.read().posts.find(p => p.id === savedPost.id).mediaRepeatCount, 3);
  domain.setPostFlags({ ids: [savedPost.id], patch: { mediaRepeatCount: 99 } });
  assert.equal(store.read().posts.find(p => p.id === savedPost.id).mediaRepeatCount, 10);

  // expandRepeatedImageFiles 为 repeatCount=2 生成 2 个文件名互异、字节相同的本地副本，并可安全清理
  const exp = expandRepeatedImageFiles([srcImg], 2, { jobId: 'job_test_rep', dataDir: dir });
  assert.equal(exp.files.length, 2);
  assert.notEqual(path.basename(exp.files[0]), path.basename(exp.files[1]), '两张重复上传图片的文件名应不同以防去重');
  assert.ok(fs.existsSync(exp.files[0]) && fs.existsSync(exp.files[1]));
  exp.cleanup();
  assert.equal(fs.existsSync(exp.tempDir), false, 'cleanup 后应删除临时上传目录');

  // 非媒体文件（如 .exe / .json）必须被安全拒绝
  const badPath = path.join(dir, 'secret.json');
  fs.writeFileSync(badPath, '{"a":1}');
  assert.equal(classifyLocalMediaPath(badPath).ok, false, '非图片/视频文件应被拒绝导入');
});

test('V8.1.91 界面源码回归：现代筛选下拉框、显眼刷新按钮、非红字正常状态、可折叠文案预览与拖放桥接', () => {
  const insightsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Insights.jsx'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'PostEditModal.jsx'), 'utf8');
  const pubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'Publishing.jsx'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.cjs'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'browser.cjs'), 'utf8');

  // 1) 发布记录的时间筛选与排序 + 专页排帖的状态筛选均已升级为 SmartSelect
  assert.ok(insightsSrc.includes('<SmartSelect variant="filter" icon="clock"'), '筛选发布时间应使用 SmartSelect');
  assert.ok(insightsSrc.includes('<SmartSelect variant="filter" icon="sort"'), '排序应使用 SmartSelect');
  assert.ok(pubSrc.includes('<SmartSelect variant="filter" icon="filter"'), '专页排帖状态筛选应使用 SmartSelect');

  // 2) 刷新按钮显眼且正常状态不再使用红色 inline-error
  assert.ok(insightsSrc.includes('className="records-refresh-btn"'), '操作列应有显眼刷新数据按钮');
  assert.ok(insightsSrc.includes("r.collectStatus==='failed'?'inline-error'"), '仅采集失败才用红字，已采集成功不得用红字');

  // 3) 改帖卡片高度更紧凑 + 文案预览可全局/单卡折叠展开 + 实时时钟历时
  assert.ok(modalSrc.includes('nexora-edit-preview-open-v1'), '应持久化文案预览展开/收起状态');
  assert.ok(modalSrc.includes('展开文案预览') && modalSrc.includes('收起文案预览'), '应提供全局展开/收起文案预览按钮');
  assert.ok(modalSrc.includes('computeUnifiedEditCards(record, edits, state.autoEditConfig, nowTick)'), '最新轮次历时应随本机时钟 nowTick 实时刷新');
  assert.ok(modalSrc.includes('triggeredNowIds'), '点击立即改应立即清除倒计时显示');

  // 4) 拖放本地文件桥接与无原生 date 输入
  assert.ok(preloadSrc.includes('getPathForFile') && preloadSrc.includes('posts:import-local-files'), 'preload 应暴露 getPathForFile 与本地导入通道');
  assert.ok(pubSrc.includes('LocalFilesImportModal') && pubSrc.includes('PostRepeatStepper'), '帖文库应集成拖放导入弹窗与图片上传次数步进器');
  assert.ok(!pubSrc.includes('type="date"') && !insightsSrc.includes('type="date"'), '禁止使用原生 input[type="date"]');

  // 5) 严格核对同帖才合并 HTML 互动数据，防止采错别条帖文
  assert.ok(browserSrc.includes('extra.matchedId === true'), 'HTML 互动补充必须严格核对帖子 ID 匹配');
});
