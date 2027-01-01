'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { isWizardStep2Surface, createFacebookPageInBrowser } = require('../src/main/browser-page-create.cjs');
const { createBrowserService } = require('../src/main/browser.cjs');
const { SELECTORS } = require('../src/main/browser-selectors.cjs');

test('V8.1.88 version bumped', () => {
  assert.equal(JSON.parse(read('package.json')).version, '8.1.97');
});

test('V8.1.88 recognizes Facebook "选择公共主页类型 / 你的公共主页已创建 / 下一页" wizard step (and never false-positives on Step 1)', () => {
  assert.equal(isWizardStep2Surface({
    url: 'https://www.facebook.com/pages/creation/',
    bodyText: '公共主页 > 把 WhatsApp 绑定到你的公共主页 > 选择公共主页类型\n选择公共主页类型\n🎉 你的公共主页已创建！请选择公共主页类型\n商企\n创作者\n下一页',
  }), true);

  assert.equal(isWizardStep2Surface({
    url: 'https://www.facebook.com/pages/creation/',
    bodyText: 'Your Page was created! Choose your Page type Business Creator Next',
  }), true);

  assert.equal(isWizardStep2Surface({
    url: 'https://www.facebook.com/pages/creation/',
    bodyText: '创建公共主页\n选择公共主页名称\n公共主页名称\nLidija\n选择类别\n数字内容创作者\n创建公共主页',
  }), false);

  assert.equal(isWizardStep2Surface({
    url: 'https://www.facebook.com/pages/creation/',
    bodyText: '创建公共主页 公共主页名称（必填） 类别（必填） 简介',
  }), false);

  assert.equal(isWizardStep2Surface({
    url: 'https://www.facebook.com/profile.php?id=61599900011122',
    bodyText: 'Lidija',
  }), true);
});

test('V8.1.88 createFacebookPageInBrowser advances through "选择公共主页类型 (下一页)" with mouse-click fallback and skips WhatsApp to finish cleanly', async () => {
  const personalId = '10000000000099';
  let currentUrl = 'https://www.facebook.com/';
  let stage = 'form'; // form -> page-type -> whatsapp -> done
  let categoryClicked = false;
  let pageTypeDomClicks = 0;
  let pageTypeMouseClicks = 0;
  let typeSelected = false;

  const mockPage = {
    url: () => currentUrl,
    goto: async url => {
      currentUrl = url;
      if (url.includes('/pages/creation')) stage = 'form';
    },
    mouse: {
      move: async () => {},
      click: async (x, y) => {
        if (x === 50 && y === 50) categoryClicked = true;
        // 模拟 DOM click 对“下一页”无效时，鼠标点击坐标 (130, 820) 成功推进到下一步
        if (stage === 'page-type' && x === 130 && y === 820) {
          pageTypeMouseClicks++;
          stage = 'whatsapp';
        }
      },
    },
    keyboard: { press: async () => {} },
    locator: sel => ({
      count: async () => (stage === 'form' && /公共主页名称|Page name|类别|Category|combobox|input\[type="text"\]/i.test(sel) ? 1 : 0),
      nth: () => ({
        isVisible: async () => true,
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {},
        fill: async () => {},
        type: async () => {},
        inputValue: async () => 'Lidija',
      }),
    }),
    evaluate: async (fn, arg) => {
      const src = fn.toString();
      if (src.includes('og:title') && src.includes('htmlHead')) {
        if (stage === 'form') return { url: currentUrl, lang: 'zh-CN', bodyText: '创建公共主页 选择公共主页名称 公共主页名称 选择类别', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '' };
        if (stage === 'page-type') return { url: currentUrl, lang: 'zh-CN', bodyText: '公共主页 > 把 WhatsApp 绑定到你的公共主页 > 选择公共主页类型 选择公共主页类型 🎉 你的公共主页已创建！请选择公共主页类型 商企 创作者 下一页', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '{"pageID":"61599911122233"}' };
        if (stage === 'whatsapp') return { url: currentUrl, lang: 'zh-CN', bodyText: '把 WhatsApp 绑定到你的公共主页 输入你的 WhatsApp 号码 跳过', alerts: '', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '{"pageID":"61599911122233"}' };
        return { url: 'https://www.facebook.com/profile.php?id=61599911122233', lang: 'zh-CN', bodyText: 'Lidija', alerts: '', canonical: 'https://www.facebook.com/profile.php?id=61599911122233', ogUrl: 'https://www.facebook.com/profile.php?id=61599911122233', ogTitle: 'Lidija', h1: 'Lidija', htmlHead: '{"pageID":"61599911122233"}' };
      }
      if (src.includes('READ_CATEGORY_OPTIONS')) return { options: categoryClicked ? [] : [{ text: '数字内容创作者', cx: 50, cy: 50 }], inputBottom: 40 };
      if (src.includes('READ_CREATE_STATE')) return { found: stage === 'form', enabled: stage === 'form' && categoryClicked };
      if (src.includes('ENSURE_PAGE_TYPE')) { typeSelected = true; return { ok: true, already: true }; }
      if (src.includes('patternSources')) {
        const joined = (arg?.patternSources || []).join('|');
        if (stage === 'form' && /创建公共主页|create page/i.test(joined)) { stage = 'page-type'; return { clicked: true, text: '创建公共主页', btnX: 130, btnY: 820 }; }
        // 在“选择公共主页类型”页：故意让 DOM click 第一次不跳转，验证鼠标兜底点击生效
        if (stage === 'page-type' && /下一页/.test(joined)) { pageTypeDomClicks++; return { clicked: true, text: '下一页', btnX: 130, btnY: 820 }; }
        if (stage === 'whatsapp' && /跳过|skip/i.test(joined)) { stage = 'done'; currentUrl = 'https://www.facebook.com/profile.php?id=61599911122233'; return { clicked: true, text: '跳过', btnX: 130, btnY: 820 }; }
        return { clicked: false, disabledText: '' };
      }
      return null;
    },
  };

  const res = await createFacebookPageInBrowser({
    page: mockPage,
    context: {},
    account: { id: 'acc_1', name: 'Mom', fbid: personalId },
    task: { id: 'task_1' },
    spec: { name: 'Lidija' },
    ensurePersonalIdentity: async () => ({ verified: true }),
    identityCookieId: async () => personalId,
    personalIdentityId: async () => personalId,
  });

  assert.equal(res.ok, true);
  assert.equal(res.pageId, '61599911122233');
  assert.equal(typeSelected, true);
  assert.equal(pageTypeDomClicks, 1);
  assert.equal(pageTypeMouseClicks, 1);
  assert.equal(stage, 'done');
});

function makeCreatePageDriver({ outcome = 'adopt-existing' } = {}) {
  const context = new EventEmitter();
  let closed = false;
  let url = 'about:blank';
  const empty = { count: async () => 0, nth() { return this; }, isVisible: async () => false };
  const one = extras => ({ count: async () => 1, nth() { return this; }, isVisible: async () => true, ...extras });
  const page = {
    url: () => url,
    isClosed: () => closed,
    close: async () => {},
    goto: async next => { url = next; },
    reload: async () => {},
    bringToFront: async () => {},
    mouse: { move: async () => {}, click: async () => {} },
    keyboard: { press: async () => {} },
    locator: sel => sel === 'body' ? one({ innerText: async () => 'Facebook home' }) : sel === SELECTORS.authenticated ? one({}) : empty,
    getByRole: () => empty,
    evaluate: async (fn, arg) => {
      const src = fn.toString();
      if (src.includes('firstLine') && outcome === 'adopt-existing') {
        return { href: 'https://www.facebook.com/profile.php?id=61588811122299', text: arg.wanted };
      }
      if (src.includes('og:title') && src.includes('htmlHead')) {
        if (outcome === 'rate-limit') return { url: 'https://www.facebook.com/pages/creation/', lang: 'en', bodyText: "Can't Create Page: You can't create new pages at this time.", alerts: "Can't Create Page", canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '' };
        if (outcome === 'verification') return { url: 'https://www.facebook.com/checkpoint/123/', lang: 'zh-CN', bodyText: '请完成安全验证', alerts: '安全验证', canonical: '', ogUrl: '', ogTitle: '', h1: '', htmlHead: '' };
      }
      return null;
    },
  };
  Object.assign(context, {
    pages: () => (closed ? [] : [page]),
    newPage: async () => page,
    cookies: async () => [{ name: 'c_user', value: '10000000000500' }],
    setDefaultTimeout: () => {},
    close: async () => { closed = true; context.emit('close'); },
  });
  return { context, isClosed: () => closed };
}

async function runCreateTask(t, outcome) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8172-'));
  let state = {
    accounts: [{ id: 'a1', name: 'Mom 1', email: 'mom1@example.invalid', fbid: '10000000000500' }],
    pages: [], groups: [], posts: [], bindings: [], pools: [], records: [], jobs: [], media: [], settings: {},
  };
  const store = {
    read: () => structuredClone(state),
    update: (_l, f) => { const next = structuredClone(state); f(next); state = next; return structuredClone(state); },
  };
  const fake = makeCreatePageDriver({ outcome });
  const logs = [];
  const service = createBrowserService({
    store, dataDir,
    vault: { getAccount: async () => ({}), redact: x => x },
    media: { pathFor: async () => '', saveRemoteThumbnail: async () => '' },
    logger: { info: (e, m) => logs.push({ e, m }), warn: () => {}, error: () => {}, logErrorDetailed: () => ({}), clean: v => String(v) },
    launchContext: async () => fake.context,
    sleep: () => new Promise(r => setTimeout(r, 5)),
  });
  t.after(async () => { await service.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const { taskId } = service.createFacebookPage('a1', { name: 'Lidija' });
  const task = await service.waitForTask(taskId);
  return { task, fake, logs };
}

test('V8.1.88 create-page automatically closes the browser on success AND on rate-limit, while keeping it open for manual verification', async t => {
  const okRun = await runCreateTask(t, 'adopt-existing');
  assert.equal(okRun.task.status, 'succeeded');
  assert.equal(okRun.task.pageCreateResult.pageId, '61588811122299');
  assert.equal(okRun.fake.isClosed(), true);
  assert.equal(okRun.task.autoClosedBrowser, true);
  assert.ok(okRun.logs.some(l => l.e === '建专页完成后自动关闭浏览器'));

  const rlRun = await runCreateTask(t, 'rate-limit');
  assert.equal(rlRun.task.status, 'failed');
  assert.equal(rlRun.task.pageCreateResult.rateLimited, true);
  assert.equal(rlRun.fake.isClosed(), true);

  const verRun = await runCreateTask(t, 'verification');
  assert.equal(verRun.task.status, 'needs_user');
  assert.equal(verRun.task.pageCreateResult.needsManual, true);
  assert.equal(verRun.fake.isClosed(), false);
});
