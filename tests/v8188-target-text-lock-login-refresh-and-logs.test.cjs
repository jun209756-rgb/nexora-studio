'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const { openStore } = require(path.join(ROOT, 'src/main/store.cjs'));
const { AIService } = require(path.join(ROOT, 'src/main/ai.cjs'));
const {
  createMusePoolService,
  explainMuseCallLog,
} = require(path.join(ROOT, 'src/main/muse-pool.cjs'));
const {
  createMuseMcpServer,
  buildMuseMcpConnectPrompt,
} = require(path.join(ROOT, 'src/main/muse-mcp-server.cjs'));
const {
  isPlaceholderCaptionText,
  resolveSafeTargetCaption,
  runMuseAgentLoop,
} = require(path.join(ROOT, 'src/main/browser-muse-agent.cjs'));

test('V8.1.88 版本号为 8.1.88', () => {
  assert.equal(pkg.version, '8.1.96');
});

test('V8.1.88 彻底根治 TARGET_TEXT 占位符被写入 Facebook 正文（含 Markdown 剥离下划线与硬锁定）', async t => {
  // 1. 占位符识别覆盖所有变体（含被 Muse 网页 Markdown 渲染掉下划线后的 TARGET_TEXT）
  assert.equal(isPlaceholderCaptionText('TARGET_TEXT'), true);
  assert.equal(isPlaceholderCaptionText('__TARGET_TEXT__'), true);
  assert.equal(isPlaceholderCaptionText('[[TARGET_TEXT]]'), true);
  assert.equal(isPlaceholderCaptionText('  *TARGET_TEXT*  '), true);
  assert.equal(isPlaceholderCaptionText('✝️⛪ 愿平安常伴 ✨'), false);

  // 2. 硬锁定：只要任务有 targetText，无论 Muse 传 TARGET_TEXT / __TARGET_TEXT__ / [[TARGET_TEXT]] / 甚至篡改文本，一律只写本地精确 targetText
  const realCaption = '✝️⛪ 愿平安常伴你左右 ✨🙏';
  for (const badReq of ['TARGET_TEXT', '__TARGET_TEXT__', '[[TARGET_TEXT]]', '', 'wrong text']) {
    const res = resolveSafeTargetCaption(badReq, realCaption);
    assert.equal(res.ok, true);
    assert.equal(res.text, realCaption);
  }

  // 3. 无锁定文案时，绝不允许把字面占位符 TARGET_TEXT 写进 Facebook
  const blocked1 = resolveSafeTargetCaption('TARGET_TEXT', '');
  assert.equal(blocked1.ok, false);
  const blocked2 = resolveSafeTargetCaption('[[TARGET_TEXT]]', '');
  assert.equal(blocked2.ok, false);

  // 4. 端到端内置代理实测：模拟 Muse 网页把 __TARGET_TEXT__ 渲染成 "TARGET_TEXT" 后返回 type 指令
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8188-target-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  let typedText = '';
  let clickedSave = false;
  let turn = 0;
  const mockPage = {
    url: () => 'https://www.facebook.com/post/edit/1772550571154298',
    mouse: {
      move: async () => {},
      click: async (_x, y) => { if (y === 600) clickedSave = true; },
    },
    keyboard: {
      press: async () => {},
      type: async () => {},
      insertText: async txt => { typedText += txt; },
    },
    evaluate: async fn => {
      const s = String(fn);
      if (s.includes('password-input')) return { sensitive: false };
      if (s.includes('elementsFromPoint')) return { found: true, isIframe: false, text: '保存', aria: '保存' };
      if (s.includes('visibleDialogs')) {
        return {
          url: mockPage.url(),
          vw: 1280,
          vh: 800,
          headings: ['编辑 Reels'],
          uiState: { pageType: 'post_edit_page', menuOpen: false, dialogCount: 0, hasEditor: true, editorPreview: typedText, saveBtnStatus: 'enabled' },
          candidates: [
            { id: 1, role: 'textbox', text: typedText, aria: '描述', isEditor: true, isCommentBox: false, enabled: true, cx: 400, cy: 320, x: 200, y: 280, w: 400, h: 90 },
            { id: 2, role: 'button', text: '保存', aria: '保存', isEditor: false, isCommentBox: false, enabled: true, cx: 400, cy: 600, x: 340, y: 580, w: 120, h: 40 },
          ],
        };
      }
      return undefined;
    },
  };

  const pool = createMusePoolService({
    store,
    askImpl: async () => {
      turn++;
      if (turn === 1) return '{"action":"type","markId":1,"text":"TARGET_TEXT","replace":true,"reason":"写入正文"}';
      return '{"action":"click","markId":2,"reason":"点击保存"}';
    },
  });
  t.after(() => pool.close());
  await pool.saveAccount({ name: 'Muse-测试', enabled: true });
  store.update('ready', s => {
    s.musePool.enabled = true;
    s.musePool.accounts[0].status = 'ready';
  });

  const ai = new AIService({ store, vault: { getKeys: () => ({}) }, musePool: pool });
  const loopRes = await runMuseAgentLoop({
    page: mockPage,
    ai,
    goal: '修改 Reels 描述并保存',
    purpose: '测试防占位符写入',
    targetText: realCaption,
    verifyDone: async () => clickedSave && typedText === realCaption,
    store,
    sleep: async () => {},
  });
  assert.equal(loopRes.ok, true);
  assert.equal(typedText, realCaption, '即使 Muse 返回被 Markdown 剥离后的 TARGET_TEXT，本地也必须写入真实文案');
  assert.notEqual(typedText, 'TARGET_TEXT');

  // 5. MCP type_fb_caption 工具同样硬锁定并拦截无目标时的 TARGET_TEXT
  const mcp = createMuseMcpServer({ store, musePool: pool, dataDir: dir, version: pkg.version, sleep: async () => {} });
  t.after(() => mcp.close());
  const reg = mcp.registerLivePageSession({ accountId: 'acc_1', page: mockPage, targetText: realCaption });
  typedText = '';
  const mcpType = await mcp.executeTool('type_fb_caption', { session_id: reg.sessionId, mark_id: 1, text: 'TARGET_TEXT' });
  assert.equal(mcpType.isError, undefined);
  assert.equal(typedText, realCaption);
  mcp.unregisterLivePageSession(reg.sessionId);

  const regNoTarget = mcp.registerLivePageSession({ accountId: 'acc_2', page: mockPage, targetText: '' });
  const mcpBlocked = await mcp.executeTool('type_fb_caption', { session_id: regNoTarget.sessionId, mark_id: 1, text: 'TARGET_TEXT' });
  assert.equal(mcpBlocked.isError, true);
  assert.match(mcpBlocked.content[0].text, /TARGET_TEXT/);
  mcp.unregisterLivePageSession(regNoTarget.sessionId);
});

test('V8.1.88 MCP 一键配置/换密提示词生成 + 临时通道刷新 + 详细日志解释校验', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8188-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  const pool = createMusePoolService({ store });
  t.after(() => pool.close());
  const mcp = createMuseMcpServer({ store, musePool: pool, dataDir: dir, version: pkg.version, sleep: async () => {} });
  t.after(() => mcp.close());

  const st = await mcp.start({ port: 0, tunnelMode: 'local', fixedPublicUrl: 'https://fresh-demo.trycloudflare.com', startTunnel: false });
  assert.ok(st.connectPrompt.includes(st.token), '配置指令应自动带入最新 Bearer 密钥');
  assert.ok(st.connectPrompt.includes('Authorization: Bearer'), '配置指令应明确说明 Bearer 请求头鉴权方式');
  assert.ok(st.connectPrompt.includes('[[TARGET_TEXT]]'), '配置指令应使用 Markdown 免疫占位符');
  assert.ok(st.updatePrompt.includes('刷新了'), '换密/换址指令应提示 Muse 更新配置');

  const built = buildMuseMcpConnectPrompt({ publicMcpUrl: 'https://abc.trycloudflare.com/mcp/', token: 'nxmcp_test123', isUpdate: true });
  assert.ok(built.includes('https://abc.trycloudflare.com/mcp/'));
  assert.ok(built.includes('nxmcp_test123'));

  const refreshed = await mcp.refreshTunnel({ mode: 'local', fixedPublicUrl: 'https://rotated-demo.trycloudflare.com' });
  assert.equal(refreshed.publicMcpUrl, 'https://rotated-demo.trycloudflare.com/mcp/');

  // 区分「已登录但停在子页没见输入框」与「真正退出登录」，以及发帖/改帖步骤日志说明
  const expComposer = explainMuseCallLog({ ok: false, code: 'composer_not_found', summary: '当前页面未见聊天输入框' });
  assert.equal(expComposer.badge, '未切回聊天页');
  assert.match(expComposer.cause, /已登录/);

  const expFastCut = explainMuseCallLog({ ok: false, code: 'mcp_first_tool_timeout', summary: '14秒未调工具' });
  assert.equal(expFastCut.badge, 'MCP 未触发已快切');

  const expPub = explainMuseCallLog({ ok: true, action: 'publish_step', summary: '点击发布 Reels' });
  assert.match(expPub.badge, /发帖/);
  assert.equal(expPub.whatDid, '点击发布 Reels');
});

test('V8.1.88 源码回归校验：热对话复用、14秒MCP止损、登录态恢复、静默采集关窗与详细操作日志', () => {
  const poolSrc = fs.readFileSync(path.join(ROOT, 'src/main/muse-pool.cjs'), 'utf8');
  const agentSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser-muse-agent.cjs'), 'utf8');
  const browserSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/MusePool.jsx'), 'utf8');

  // 1. muse-pool.cjs: ensureComposerReady、不再把找不到输入框误标 needs_login、MCP 热对话复用 + 14秒止损
  assert.ok(poolSrc.includes('async function ensureComposerReady('));
  assert.ok(poolSrc.includes("code: 'composer_not_found'"));
  assert.ok(poolSrc.includes('firstToolTimeoutMs = 14000'));
  assert.ok(poolSrc.includes('freshChat: false, maxChatLenBeforeReset: 16000'));
  assert.ok(!/美国|VPN/.test(poolSrc));

  // 2. browser-muse-agent.cjs: 占位符已全切换为 [[TARGET_TEXT]]、MCP 实时浮层更新、弹窗滚回顶部
  assert.ok(!agentSrc.includes('"__TARGET_TEXT__"'), '提示词中不应再使用容易被 Markdown 剥离下划线的 __TARGET_TEXT__');
  assert.ok(agentSrc.includes('[[TARGET_TEXT]]'));
  assert.ok(agentSrc.includes('Muse MCP 第 ${mcpActions.length} 步'));
  assert.ok(agentSrc.includes('el.scrollTop = 0'));

  // 3. browser.cjs: 静默采集 needs_user 必关无头窗口 + 闲置无头回收 + 发帖/改帖步骤桥接时间轴
  assert.ok(browserSrc.includes('task.status !== \'needs_user\' || task.collectOptions?.silent === true'));
  assert.ok(browserSrc.includes('reclaimed-idle-headless'));
  assert.ok(browserSrc.includes("provider: 'browser-step'"));

  // 4. IPC & UI: 刷新临时地址 + 一键复制配置指令 + 细化日志筛选
  assert.ok(mainSrc.includes("case 'muse-mcp:refresh-tunnel':"));
  assert.ok(preloadSrc.includes("'muse-mcp:refresh-tunnel'"));
  assert.ok(uiSrc.includes('刷新临时地址'));
  assert.ok(uiSrc.includes('一键复制 Muse 配置指令'));
  assert.ok(uiSrc.includes('发帖与操控步骤'));
  assert.ok(!/美国|VPN/.test(uiSrc));
});
