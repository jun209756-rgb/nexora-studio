'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const { openStore } = require('../src/main/store.cjs');
const { AIService } = require('../src/main/ai.cjs');
const {
  createMusePoolService,
  extractBalancedJsonObjects,
  pickReplyJsonFromText,
  sanitizePromptForMuse,
} = require('../src/main/muse-pool.cjs');
const { runMuseAgentLoop } = require('../src/main/browser-muse-agent.cjs');

test('V8.1.88 版本号为 8.1.88', () => {
  assert.equal(pkg.version, '8.1.89');
});

test('V8.1.88 括号配平 JSON 提取器支持嵌套对象、Markdown 代码块与历史 JSON 去重', () => {
  const proseReply = [
    '好的，我已经看完页面控件，接下来请点击查看成效分析按钮：',
    '```json',
    '{"action":"click","markId":14,"meta":{"nested":true,"note":"含{花括号}文字"},"reason":"点击查看成效分析"}',
    '```',
  ].join('\n');

  const objs = extractBalancedJsonObjects(proseReply);
  assert.equal(objs.length, 1);
  assert.equal(objs[0].parsed.markId, 14);
  assert.equal(objs[0].parsed.meta.nested, true);

  const picked = pickReplyJsonFromText(proseReply);
  assert.equal(JSON.parse(picked).action, 'click');

  // 忽略历史旧回复 JSON，只提取本轮最新 JSON
  const oldJson = '{"action":"click","markId":1,"reason":"旧步骤"}';
  const newJson = '{"action":"type","markId":8,"text":"__TARGET_TEXT__","reason":"填入新文案"}';
  const multi = `${oldJson}\n上一轮已完成\n${newJson}`;
  const pickedNew = pickReplyJsonFromText(multi, new Set([oldJson]));
  assert.equal(JSON.parse(pickedNew).markId, 8);

  // 提示词明确禁止 Muse 调用云端浏览器/工具，同时继续脱敏本地路径与 Cookie
  const sanitized = sanitizePromptForMuse('路径 C:\\Users\\test\\secret.txt cookie c_user=12345', { mode: 'ui' });
  assert.ok(sanitized.includes('不要打开云端浏览器或虚拟机'));
  assert.ok(!sanitized.includes('secret.txt'));
  assert.ok(!sanitized.includes('12345'));
});

test('V8.1.88 Muse 账号池实时记录成功/失败调用日志、诊断详情、测试计数与清空日志', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8184-logs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  let mode = 'ok';
  const pool = createMusePoolService({
    store,
    askImpl: async ({ purpose }) => {
      if (mode === 'fail') {
        throw Object.assign(new Error('等待 Muse 网页回复超时（22 秒）。'), {
          code: 'timeout',
          diagnostic: 'submitted=true input=electron-insertText(320) streaming=false afterLen=0',
        });
      }
      if (purpose === '账号连通性测试') return '{"ok":true}';
      return '{"action":"click","markId":7,"reason":"点击查看成效分析"}';
    },
  });
  t.after(() => pool.close());

  const saved = await pool.saveAccount({ name: 'Muse 助手-01号', enabled: true });
  store.update('enable muse', s => {
    s.musePool.enabled = true;
    s.musePool.accounts[0].status = 'ready';
  });

  // 1) 连通性测试会写入日志并计入今日次数
  const testRes = await pool.testAccount(saved.account.id);
  assert.equal(testRes.ok, true);
  assert.equal(testRes.pool.summary.todayCalls, 1);
  assert.equal(testRes.pool.summary.todaySuccess, 1);
  assert.equal(testRes.pool.logs.length, 1);
  assert.equal(testRes.pool.logs[0].action, 'test');

  // 2) 正常 ask 成功写入决策摘要
  const askOk = await pool.ask({
    prompt: '找查看成效分析',
    purpose: 'Muse AI 自主接管浏览器改帖（第 1 步）',
    targetAccount: 'Barthol Zacha',
    pageUrl: 'https://www.facebook.com/reel/1712820130381141/',
  });
  assert.equal(askOk.provider, 'muse-pool');
  const snap2 = pool.getSnapshot();
  assert.equal(snap2.summary.todayCalls, 2);
  assert.equal(snap2.logs[0].ok, true);
  assert.ok(/click|点击/.test(snap2.logs[0].summary));
  assert.equal(snap2.logs[0].targetAccount, 'Barthol Zacha');

  // 3) 失败时把 diagnostic 完整记入日志供界面展示
  mode = 'fail';
  await assert.rejects(() => pool.ask({ prompt: '测试失败', purpose: '测试超时诊断' }), /等待 Muse 网页回复超时/);
  const snap3 = pool.getSnapshot();
  assert.equal(snap3.summary.todayFailed, 1);
  assert.equal(snap3.logs[0].ok, false);
  assert.equal(snap3.logs[0].code, 'timeout');
  assert.ok(snap3.logs[0].diagnostic.includes('electron-insertText'));

  // 4) 清空日志
  const cleared = pool.clearLogs();
  assert.equal(cleared.logs.length, 0);
});

test('V8.1.88 Muse 多步浏览器代理：文字优先免传图提速 + 逐步骤写入 Muse 调用日志', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8184-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  const receivedImgFlags = [];
  const receivedTimeouts = [];
  const replies = [
    '{"action":"click","markId":1,"reason":"点击查看成效分析"}',
    '{"action":"type","markId":2,"text":"__TARGET_TEXT__","replace":true,"reason":"填写新文案"}',
    '{"action":"click","markId":3,"reason":"点击保存"}',
    '{"action":"done","reason":"已保存完成"}',
  ];
  let stepIdx = 0;

  const pool = createMusePoolService({
    store,
    askImpl: async ({ imageBase64, timeoutMs }) => {
      receivedImgFlags.push(Boolean(imageBase64));
      receivedTimeouts.push(timeoutMs);
      return replies[stepIdx++] || '{"action":"done"}';
    },
  });
  t.after(() => pool.close());

  await pool.saveAccount({ name: 'Muse-快车', enabled: true });
  store.update('ready', s => {
    s.musePool.enabled = true;
    s.musePool.accounts[0].status = 'ready';
  });

  const ai = new AIService({ store, vault: { getKeys: () => ({}) }, musePool: pool });
  let screenshotCalls = 0;
  let typedText = '';
  let savedClicked = false;

  const mockPage = {
    url: () => (savedClicked ? 'https://www.facebook.com/reel/123/' : 'https://www.facebook.com/post/edit/?story_id=1'),
    screenshot: async () => { screenshotCalls++; return Buffer.from('fakejpg'); },
    mouse: {
      move: async () => {},
      click: async (_x, y) => { if (y === 650) savedClicked = true; },
    },
    keyboard: {
      press: async () => {},
      type: async () => {},
      insertText: async txt => { typedText += txt; },
    },
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('password-input')) return { sensitive: false, kind: '', reason: '' };
      if (src.includes('headings') && src.includes('candidates')) {
        // 返回 >= 4 个清晰带标签的控件，触发极速文字优先模式（不传图！）
        return {
          url: mockPage.url(),
          vw: 1280,
          vh: 800,
          headings: ['编辑 Reels'],
          candidates: [
            { id: 1, tag: 'a', role: 'a', text: '查看成效分析', aria: '查看成效分析', isEditor: false, enabled: true, cx: 920, cy: 140, x: 860, y: 120, w: 120, h: 36 },
            { id: 2, tag: 'div', role: 'textbox', text: '原正文', aria: '描述一下你的 Reels', isEditor: true, enabled: true, cx: 240, cy: 300, x: 40, y: 240, w: 400, h: 120 },
            { id: 3, tag: 'div', role: 'button', text: '保存', aria: '保存', isEditor: false, enabled: true, cx: 240, cy: 650, x: 40, y: 630, w: 400, h: 40 },
            { id: 4, tag: 'div', role: 'button', text: '用户', aria: '标记用户', isEditor: false, enabled: true, cx: 100, cy: 180, x: 60, y: 165, w: 80, h: 30 },
          ],
        };
      }
      if (src.includes('elementsFromPoint')) {
        return { found: true, isIframe: false, text: '按钮', aria: '按钮' };
      }
      return undefined;
    },
  };

  const res = await runMuseAgentLoop({
    page: mockPage,
    ai,
    goal: '修改 Reels 文案并保存',
    purpose: 'Muse AI 自主接管浏览器改帖',
    targetText: '极速改帖文案 ✨🔥',
    maxSteps: 6,
    verifyDone: async (_p, hist) => savedClicked && hist.some(h => h.action === 'type'),
    store,
    settings: { aiVisionSendScreenshot: true, aiVisionBlockSensitivePages: true },
    accountName: 'Barthol Zacha',
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(typedText, '极速改帖文案 ✨🔥');
  assert.equal(screenshotCalls, 0, '页面已有 >=4 个可读控件时应走文字优先极速模式，避免上传截图拖慢 Muse');
  assert.ok(receivedImgFlags.every(f => f === false));
  assert.ok(receivedTimeouts.every(ms => ms >= 15000 && ms <= 22000), '单步限时应在 15~22 秒极速区间，绝不卡死 45 秒');

  // 验证 Muse 账号池日志已记录点击、输入等具体浏览器动作
  const snap = pool.getSnapshot();
  assert.ok(snap.logs.some(l => l.action === 'click' && l.summary.includes('查看成效分析')), '日志应记录点击查看成效分析');
  assert.ok(snap.logs.some(l => l.action === 'type' && /填写正文|写入新文案/.test(l.summary)), '日志应记录填写正文');
  assert.ok(snap.logs.some(l => l.action === 'click' && l.summary.includes('保存')), '日志应记录点击保存');
});

test('V8.1.88 源码与前端面板校验：AI 调用日志卡片、实时查看窗口开关与四层输入引擎', () => {
  const musePoolSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'muse-pool.cjs'), 'utf8');
  const museUiSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'MusePool.jsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.cjs'), 'utf8');

  assert.ok(musePoolSrc.includes('insertText('), 'muse-pool 应支持 Electron 原生 webContents.insertText');
  assert.ok(musePoolSrc.includes("new ClipboardEvent('paste'"), 'muse-pool 应支持 Meta Lexical 原生 paste 事件');
  assert.ok(musePoolSrc.includes("code: 'send_not_submitted'"), 'muse-pool 应具备发送未提交快速报错能力');
  assert.ok(musePoolSrc.includes('extractBalancedJsonObjects'), 'muse-pool 应使用括号配平 JSON 提取器');
  assert.ok(musePoolSrc.includes('showAccountWindow'), 'muse-pool 应支持随时查看实时 Muse 窗口');

  assert.ok(museUiSrc.includes('Muse AI 调用与浏览器操控日志'), 'MusePool.jsx 必须在账号列表下方展示 AI 调用日志卡片');
  assert.ok(museUiSrc.includes('muse-pool:logs:clear'), 'MusePool.jsx 应支持一键清空调用日志');
  assert.ok(museUiSrc.includes('muse-pool:account:show'), 'MusePool.jsx 应支持查看 Muse 实时窗口');
  assert.ok(museUiSrc.includes('showWindowOnAsk'), 'MusePool.jsx 应提供调用时显示 Muse 窗口开关');
  assert.ok(!/美国|VPN/.test(museUiSrc), 'MusePool.jsx 不应包含地区/VPN限制文案');
  assert.ok(!/美国|VPN/.test(musePoolSrc), 'muse-pool.cjs 不应包含地区/VPN限制文案');

  assert.ok(mainSrc.includes("case 'muse-pool:account:show':"));
  assert.ok(mainSrc.includes("case 'muse-pool:logs:clear':"));
});
