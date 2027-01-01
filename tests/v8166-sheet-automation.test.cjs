'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { openStore } = require('../src/main/store.cjs');
const { createDomain, rankHealthyAccountsForPage } = require('../src/main/domain.cjs');
const { GoogleService } = require('../src/main/google.cjs');
const {
  classifyPageCreateFailureText,
  extractNumericPageIdFromHtmlOrUrl,
  canonicalPageUrl,
  createFacebookPageInBrowser,
} = require('../src/main/browser-page-create.cjs');
const {
  createSheetAutomation,
  parseSheetRows,
  parseScheduledTimeInZone,
  resolveAccountFromCell,
  resolvePageFromCell,
  pageCreateTemplateCSV,
  autoPostTemplateCSV,
  PAGE_CREATE_ALIASES,
  AUTO_POST_ALIASES,
} = require('../src/main/sheet-automation.cjs');

test('V8.1.88 version, IPC whitelist, and SheetAutomation UI wiring', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.94');

  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  for (const ch of [
    'sheet-auto:settings:save',
    'sheet-auto:poll',
    'sheet-auto:flush-writebacks',
    'sheet-auto:resume-account',
    'sheet-auto:retry',
    'sheet-auto:cancel',
    'sheet-auto:clear-finished',
    'sheet-auto:template:save',
    'sheet-auto:status',
  ]) {
    assert.ok(preload.includes(`'${ch}'`), `preload missing ${ch}`);
  }

  const appJsx = fs.readFileSync(path.join(ROOT, 'src/renderer/App.jsx'), 'utf8');
  assert.ok(appJsx.includes('SheetAutomationView'));
  assert.ok(appJsx.includes("'sheet-auto'"));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/renderer/SheetAutomation.jsx')));
});

test('V8.1.88 google.writeSheetColumns creates missing columns and batch-updates multi-column cells', async () => {
  const requests = [];
  const fakeVault = {
    getKeys: () => ({ googleOAuthToken: JSON.stringify({ access_token: 'tok_test_123456', expiry_date: Date.now() + 3600000 }) }),
    remember: () => {},
  };
  const google = new GoogleService(fakeVault, {
    jsonRequest: async (url, opts = {}) => {
      requests.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url.includes('?fields=sheets')) {
        return { sheets: [{ properties: { sheetId: 42, title: '建专页' } }] };
      }
      if (url.includes('/values/')) {
        return { values: [['所属账号', '专页名称', '专页ID']] };
      }
      if (url.includes('/values:batchUpdate')) {
        return { totalUpdatedCells: opts.body ? JSON.parse(opts.body).data.length : 0 };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const badRes = await google.writeSheetColumns('https://docs.google.com/spreadsheets/d/e/2PACX-pub/pubhtml', {
    columns: [{ key: 'status', header: '建页状态' }],
    rows: [{ row: 2, values: { status: 'ok' } }],
  });
  assert.equal(badRes.ok, false);

  const res = await google.writeSheetColumns('https://docs.google.com/spreadsheets/d/SHEET_SYNTH_001/edit#gid=42', {
    columns: [
      { key: 'pageId', header: '专页ID（自动回填）', aliases: ['专页ID'] },
      { key: 'pageUrl', header: '专页链接（自动回填）', aliases: ['专页链接'] },
      { key: 'status', header: '建页状态（自动回填）', aliases: ['建页状态'], alwaysEnsure: true },
    ],
    rows: [
      { row: 2, values: { pageId: '900100200300', pageUrl: 'https://www.facebook.com/profile.php?id=900100200300', status: '✅ 已创建' } },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.columns.pageId, 'C'); // 命中已有第 3 列「专页ID」
  assert.equal(res.columns.pageUrl, 'D'); // 自动补建第 4 列
  assert.equal(res.columns.status, 'E'); // 自动补建第 5 列
  const batchCall = requests.find(r => r.url.includes('values:batchUpdate'));
  assert.ok(batchCall);
  assert.equal(batchCall.body.valueInputOption, 'RAW');
  const map = Object.fromEntries(batchCall.body.data.map(d => [d.range, d.values[0][0]]));
  assert.equal(map["'建专页'!D1"], '专页链接（自动回填）');
  assert.equal(map["'建专页'!E1"], '建页状态（自动回填）');
  assert.equal(map["'建专页'!C2"], '900100200300');
  assert.equal(map["'建专页'!D2"], 'https://www.facebook.com/profile.php?id=900100200300');
  assert.equal(map["'建专页'!E2"], '✅ 已创建');
});

test('V8.1.88 browser-page-create classifies rate limit/verification and extracts numeric Page ID cleanly', () => {
  const rl = classifyPageCreateFailureText('你最近创建的公共主页过多，请稍后再试。', 'https://www.facebook.com/pages/creation/');
  assert.equal(rl?.code, 'too-many-pages');
  assert.equal(rl?.rateLimited, true);

  const ver = classifyPageCreateFailureText('请完成安全验证', 'https://www.facebook.com/checkpoint/123456/');
  assert.equal(ver?.code, 'verification-required');
  assert.equal(ver?.needsManual, true);

  const badName = classifyPageCreateFailureText('公共主页名称无效，建议使用其他名称', 'https://www.facebook.com/pages/creation/');
  assert.equal(badName?.code, 'invalid-page-name');

  // 绝不能把个人账号 c_user 当作新建专页 ID
  assert.equal(
    extractNumericPageIdFromHtmlOrUrl({
      url: 'https://www.facebook.com/profile.php?id=1000111222333',
      cookieId: '1000111222333',
      personalId: '1000111222333',
      html: '{"delegate_page_id":"61599988877766"}',
    }),
    '61599988877766'
  );
  assert.equal(
    canonicalPageUrl({ pageId: '61599988877766', url: 'https://www.facebook.com/pages/creation/' }),
    'https://www.facebook.com/profile.php?id=61599988877766'
  );
});

test('V8.1.88 createFacebookPageInBrowser switches to personal profile, creates page, uploads avatar/cover, skips WhatsApp, and extracts new ID', async () => {
  let currentCookie = '61500000000001'; // 初始停在某个旧专页身份上
  const personalId = '10000000000001';
  let switchedToPersonal = false;
  let stage = 'form'; // form -> wizard-contact -> wizard-media -> wizard-whatsapp -> done
  let currentUrl = 'https://www.facebook.com/';
  let filledName = '';
  let filledBio = '';
  let typedCategory = '';
  let categoryClicked = false;
  const uploadedFiles = [];

  const mockPage = {
    url: () => currentUrl,
    goto: async url => {
      currentUrl = url;
      if (url.includes('/pages/creation')) stage = 'form';
    },
    mouse: { move: async () => {}, click: async (x, y) => { if (x === 50 && y === 50) categoryClicked = true; } },
    keyboard: { press: async () => {} },
    waitForEvent: async () => ({
      setFiles: async fp => { uploadedFiles.push(fp); },
    }),
    locator: sel => ({
      count: async () => {
        if (stage === 'form' && /公共主页名称|Page name|input\[type="text"\]/i.test(sel)) return 1;
        if (stage === 'form' && /类别|Category|combobox/i.test(sel)) return 1;
        if (stage === 'form' && /textarea/i.test(sel)) return 1;
        if (stage === 'wizard-media' && sel.includes('input[type="file"]')) return 2;
        return 0;
      },
      nth: () => ({
        isVisible: async () => true,
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {},
        fill: async val => {
          if (/公共主页名称|Page name/i.test(sel)) filledName = val;
          else if (/textarea/i.test(sel)) filledBio = val;
          else if (/类别|Category|combobox/i.test(sel)) typedCategory = val;
        },
        type: async val => { typedCategory = val; },
        inputValue: async () => filledName || filledBio || typedCategory || 'ok',
        setInputFiles: async fp => { uploadedFiles.push(fp); },
      }),
    }),
    evaluate: async (fn, arg) => {
      const src = fn.toString();
      // readPageSurface
      if (src.includes('og:title') && src.includes('htmlHead')) {
        if (stage === 'form') {
          return { url: currentUrl, lang: 'zh-CN', bodyText: '创建公共主页 公共主页名称（必填） 类别（必填） 简介', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '创建公共主页', htmlHead: '' };
        }
        if (stage === 'wizard-contact') {
          return { url: currentUrl, lang: 'zh-CN', bodyText: '完成公共主页设置 联系方式 网站 位置 下一步', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '{"pageID":"61588877766655"}' };
        }
        if (stage === 'wizard-media') {
          return { url: currentUrl, lang: 'zh-CN', bodyText: '自定义公共主页 添加头像 添加封面照片 下一步', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '{"pageID":"61588877766655"}' };
        }
        if (stage === 'wizard-whatsapp') {
          return { url: currentUrl, lang: 'zh-CN', bodyText: '将 WhatsApp 关联到公共主页 跳过', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '{"pageID":"61588877766655"}' };
        }
        return { url: 'https://www.facebook.com/profile.php?id=61588877766655', lang: 'zh-CN', bodyText: 'Synth Studio Page', alerts: '', canonical: 'https://www.facebook.com/profile.php?id=61588877766655', ogUrl: 'https://www.facebook.com/profile.php?id=61588877766655', ogTitle: 'Synth Studio Page', h1: 'Synth Studio Page', htmlHead: '{"pageID":"61588877766655"}' };
      }
      // category dropdown pick
      if (src.includes('READ_CATEGORY_OPTIONS')) {
        return { options: categoryClicked ? [] : [{ text: '数字内容创作者', cx: 50, cy: 50 }], inputBottom: 40 };
      }
      if (src.includes('READ_CREATE_STATE')) {
        return { found: true, enabled: stage === 'form' && categoryClicked };
      }
      if (src.includes('role="listbox"') && src.includes('role="option"')) {
        return { found: true, text: String(arg || '数字创作者') };
      }
      // upload button probe
      if (src.includes('cx:') && src.includes('cy:')) {
        return { found: true, text: '添加头像', cx: 100, cy: 100 };
      }
      // clickButtonByLabels
      if (src.includes('patternSources')) {
        const joined = (arg?.patternSources || []).join('|');
        if (stage === 'form' && /创建公共主页|create page/i.test(joined)) {
          stage = 'wizard-contact';
          currentCookie = '61588877766655';
          return { clicked: true, text: '创建公共主页' };
        }
        if (stage === 'wizard-contact' && /下一步|next/i.test(joined)) {
          stage = 'wizard-media';
          return { clicked: true, text: '下一步' };
        }
        if (stage === 'wizard-media' && /下一步|next/i.test(joined)) {
          stage = 'wizard-whatsapp';
          return { clicked: true, text: '下一步' };
        }
        if (stage === 'wizard-whatsapp' && /跳过|skip/i.test(joined)) {
          stage = 'done';
          currentUrl = 'https://www.facebook.com/profile.php?id=61588877766655';
          return { clicked: true, text: '跳过' };
        }
        return { clicked: false, disabledText: '' };
      }
      return null;
    },
  };

  const res = await createFacebookPageInBrowser({
    page: mockPage,
    context: {},
    account: { id: 'acc_1', name: 'Synth Account', fbid: personalId },
    task: { id: 'task_1' },
    spec: {
      name: 'Synth Studio Page',
      category: '数字创作者',
      bio: 'Synthetic bio text',
      avatarFilePath: 'C:\\fake\\avatar.png',
      coverFilePath: 'C:\\fake\\cover.png',
    },
    ensurePersonalIdentity: async () => {
      switchedToPersonal = true;
      currentCookie = personalId;
      return { verified: true };
    },
    identityCookieId: async () => currentCookie,
    personalIdentityId: async () => personalId,
  });

  assert.equal(switchedToPersonal, true);
  assert.equal(res.ok, true);
  assert.equal(res.pageId, '61588877766655');
  assert.equal(res.actingId, '61588877766655');
  assert.equal(res.pageUrl, 'https://www.facebook.com/profile.php?id=61588877766655');
  assert.equal(res.avatarUploaded, true);
  assert.equal(res.coverUploaded, true);
  assert.deepEqual(uploadedFiles, ['C:\\fake\\avatar.png', 'C:\\fake\\cover.png']);
});

test('V8.1.88 end-to-end Sheet Automation: Sheet 1 page create -> auto bind permission -> Sheet 2 waiting Reels auto-schedule -> link writeback & rate-limit pause', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8166-'));
  const store = await openStore({ dataDir: tmp });
  const domain = createDomain(store);

  try {
    const acc1 = domain.saveEntity('accounts', { name: 'Alpha Mom', email: 'alpha@example.com', fbid: '100000010001' });
    const acc2 = domain.saveEntity('accounts', { name: 'Beta Mom', email: 'beta@example.com', fbid: '100000020002' });
    store.update('verify accounts', s => {
      for (const a of s.accounts) a.status = 'verified';
    });

    const sheet1Url = 'https://docs.google.com/spreadsheets/d/SHEET_PAGE_CREATE_01/edit#gid=0';
    const sheet2Url = 'https://docs.google.com/spreadsheets/d/SHEET_AUTO_POST_02/edit#gid=10';

    const sheet1Csv = [
      '所属账号,专页名称,专页类别,专页简介,头像链接,封面链接,专页ID,专页链接,归属账号,建页状态',
      'Alpha Mom,Morning Light Studio,数字创作者,Daily short videos,https://drive.google.com/file/d/AVATAR1234567890/view,https://drive.google.com/file/d/COVER1234567890/view,,,,',
      'Alpha Mom,Already Done Page,数字创作者,,,,615000999888,https://www.facebook.com/profile.php?id=615000999888,Alpha Mom,✅ 已创建 2026-12-20 10:00',
      'Beta Mom,Blocked Page Demo,数字创作者,,,,,,,',
    ].join('\r\n');

    const sheet2Csv = [
      '目标专页,视频链接（Google Drive）,封面链接（Reels可选）,引导语（可选）,中文参考（不发布）,发布模式（默认Reels）,AI标签（默认开）,发布时间（留空自动排）,分组（可选）,备注（可选）,执行账号,发布状态,帖文链接',
      'Morning Light Studio,https://drive.google.com/file/d/VIDEO9876543210/view,https://drive.google.com/file/d/REELCOV9876543210/view,Watch this reel!,中文测试说明,Reels,开,,表格测试,第一条测试,,,',
    ].join('\r\n');

    const writebacks = [];
    const fakeGoogle = {
      sheetCSVWithMeta: async url => {
        if (url === sheet1Url) return { text: sheet1Csv, via: 'sheets-api', warning: '' };
        if (url === sheet2Url) return { text: sheet2Csv, via: 'sheets-api', warning: '' };
        throw new Error('Unknown sheet: ' + url);
      },
      writeSheetColumns: async (url, payload) => {
        writebacks.push({ url, payload });
        return { ok: true, updatedRows: payload.rows.length, updatedCells: payload.rows.length * 2 };
      },
    };

    const launchedCreateTasks = [];
    const fakeBrowser = {
      listTasks: () => [],
      createFacebookPage: (accountId, spec) => {
        const taskId = 'task_create_' + (launchedCreateTasks.length + 1);
        launchedCreateTasks.push({ taskId, accountId, spec });
        return { taskId };
      },
    };

    let ensuredPosts = [];
    const fakeMedia = {
      ensurePost: async postId => { ensuredPosts.push(postId); },
    };

    let nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const automation = createSheetAutomation({
      store,
      domain,
      google: fakeGoogle,
      media: fakeMedia,
      browser: fakeBrowser,
      scheduler: { tick: async () => {} },
      rankHealthyAccountsForPage,
      clock: () => nowMs,
      autoTick: false,
    });

    automation.saveSettings({
      enabled: true,
      pollIntervalMinutes: 5,
      pageCreateSheetUrl: sheet1Url,
      autoPostSheetUrl: sheet2Url,
      pageCreateDailyLimitPerAccount: 2,
      pageCreateIntervalMinutes: 30,
      defaultPostMode: 'reels',
      defaultFbAiLabel: true,
      autoBindCreatedPage: true,
      autoWriteback: true,
    });

    // 1. 首次巡检：表 1 跳过已建好的第 3 行，拉入第 2 行(Alpha Mom) & 第 4 行(Beta Mom) 并派发建页；
    //    表 2 发现目标专页 Morning Light Studio 正在表 1 建页中 -> 自动进入 waiting_page！
    const poll1 = await automation.pollNow({ manual: true });
    assert.equal(poll1.ok, true);
    assert.equal(launchedCreateTasks.length, 2);
    assert.equal(launchedCreateTasks[0].accountId, acc1.id);
    assert.equal(launchedCreateTasks[0].spec.name, 'Morning Light Studio');
    assert.equal(launchedCreateTasks[1].accountId, acc2.id);

    const stateAfterPoll1 = store.read();
    assert.equal(stateAfterPoll1.sheetAutomation.pageCreateJobs.length, 2); // 第 3 行已跳过
    assert.equal(stateAfterPoll1.sheetAutomation.autoPostItems.length, 1);
    assert.equal(stateAfterPoll1.sheetAutomation.autoPostItems[0].status, 'waiting_page');

    // 2. Alpha Mom 的建专页任务成功完成！
    const alphaTask = launchedCreateTasks[0];
    await automation.onBrowserTaskDone({
      id: alphaTask.taskId,
      type: 'create-page',
      accountId: acc1.id,
      createJobId: alphaTask.spec.createJobId,
      status: 'succeeded',
      pageCreateResult: {
        ok: true,
        pageId: '61577788899911',
        actingId: '61577788899911',
        pageUrl: 'https://www.facebook.com/profile.php?id=61577788899911',
        fbName: 'Morning Light Studio',
        avatarUploaded: true,
        coverUploaded: true,
      },
    });

    const stateAfterCreate = store.read();
    // 新专页自动入库且自动绑定 Alpha Mom 权限！
    const newPage = stateAfterCreate.pages.find(p => p.id === '61577788899911');
    assert.ok(newPage);
    assert.equal(newPage.name, 'Morning Light Studio');
    assert.ok(stateAfterCreate.bindings.some(b => b.page === '61577788899911' && b.account === acc1.id));

    // 表 2 等待中的视频帖被立刻唤醒并自动排成 Reels，且自动识别到了有权限的 Alpha Mom！
    const autoPost = stateAfterCreate.sheetAutomation.autoPostItems[0];
    assert.equal(autoPost.status, 'scheduled');
    assert.equal(autoPost.pageId, '61577788899911');
    assert.equal(autoPost.accountId, acc1.id);
    assert.equal(autoPost.accountName, 'Alpha Mom');
    assert.ok(autoPost.jobId);
    assert.equal(ensuredPosts.length, 1);

    const createdJob = stateAfterCreate.jobs.find(j => j.id === autoPost.jobId);
    assert.ok(createdJob);
    assert.equal(createdJob.publishMode, 'reels');
    assert.equal(createdJob.fbAiLabel, true);
    assert.equal(createdJob.page, '61577788899911');
    assert.equal(createdJob.account, acc1.id);
    assert.equal(createdJob.target, '@page');

    // 表 1 已回填专页 ID、专页链接、归属账号和 ✅ 已创建
    const s1Wb = writebacks.find(w => w.url === sheet1Url && w.payload.rows.some(r => r.values.pageId === '61577788899911'));
    assert.ok(s1Wb);
    const s1Row = s1Wb.payload.rows.find(r => r.row === 2);
    assert.equal(s1Row.values.pageUrl, 'https://www.facebook.com/profile.php?id=61577788899911');
    assert.equal(s1Row.values.ownerAccount, 'Alpha Mom');
    assert.match(s1Row.values.status, /^✅ 已创建/);

    // 3. 模拟该 Reels 发帖任务发布成功并拿到真实链接 -> 表 2 自动回填执行账号 + ✅ 已发布 + FB 链接！
    const realReelUrl = 'https://www.facebook.com/reel/8899776655443322';
    domain.saveRecord({ jobId: createdJob.id, link: realReelUrl });
    await automation.onBrowserTaskDone({ id: 'task_pub_1', type: 'publish', jobId: createdJob.id, status: 'succeeded' });

    const stateAfterPost = store.read();
    const postedItem = stateAfterPost.sheetAutomation.autoPostItems[0];
    assert.equal(postedItem.status, 'posted');
    assert.equal(postedItem.link, realReelUrl);
    assert.equal(postedItem.writebackStatus, 'done');

    const s2Wb = writebacks.find(w => w.url === sheet2Url && w.payload.rows.some(r => r.values.link === realReelUrl));
    assert.ok(s2Wb);
    const s2Row = s2Wb.payload.rows.find(r => r.row === 2);
    assert.equal(s2Row.values.account, 'Alpha Mom');
    assert.match(s2Row.values.status, /^✅ 已发布/);

    // 4. 模拟 Beta Mom 触发「创建公共主页过多」限流 -> 仅暂停 Beta Mom，不影响其他账号，恢复后重新入队！
    const betaTask = launchedCreateTasks[1];
    await automation.onBrowserTaskDone({
      id: betaTask.taskId,
      type: 'create-page',
      accountId: acc2.id,
      createJobId: betaTask.spec.createJobId,
      status: 'failed',
      pageCreateResult: {
        ok: false,
        code: 'too-many-pages',
        rateLimited: true,
        message: 'Facebook 提示近期创建公共主页过多',
      },
    });
    const statePaused = store.read();
    // V8.1.88: 被限制的账号会被暂停，任务自动换到另一个可用账号（Alpha Mom）继续建
    assert.ok(statePaused.sheetAutomation.pausedAccounts[acc2.id]);
    assert.equal(statePaused.sheetAutomation.pausedAccounts[acc1.id], undefined);
    const betaJob = statePaused.sheetAutomation.pageCreateJobs.find(j => j.id === betaTask.spec.createJobId);
    assert.deepEqual(betaJob.failedAccounts, [acc2.id]);
    assert.ok(betaJob.accountId === acc1.id || betaJob.status === 'paused');
    // 把任务强行放回 Beta Mom 并暂停，验证“恢复账号”仍然能重新入队
    store.update('force paused', s => { const j = s.sheetAutomation.pageCreateJobs.find(x => x.id === betaJob.id); j.accountId = acc2.id; j.status = 'paused'; });

    const resumed = automation.resumeAccount(acc2.id);
    assert.equal(resumed.resumedCount, 1);
    assert.equal(store.read().sheetAutomation.pausedAccounts[acc2.id], undefined);

    // 5. 验证 CSV 模板可正常解析 & 定时时间解析支持时区
    const tpl1 = parseSheetRows(pageCreateTemplateCSV(), PAGE_CREATE_ALIASES);
    assert.equal(tpl1.rows.length, 1);
    assert.equal(tpl1.rows[0].item.name, '示例专页名称');
    const tpl2 = parseSheetRows(autoPostTemplateCSV(), AUTO_POST_ALIASES);
    assert.equal(tpl2.rows.length, 1);
    assert.equal(tpl2.rows[0].item.targetPage, '示例专页名称');

    const iso = parseScheduledTimeInZone('2026-12-28 19:30', 'Asia/Shanghai');
    assert.equal(iso, '2026-12-28T11:30:00.000Z');
    assert.equal(resolveAccountFromCell('alpha@example.com', store.read().accounts)?.id, acc1.id);
    assert.equal(resolvePageFromCell('https://www.facebook.com/profile.php?id=61577788899911', store.read().pages)?.id, '61577788899911');

    automation.close();
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
