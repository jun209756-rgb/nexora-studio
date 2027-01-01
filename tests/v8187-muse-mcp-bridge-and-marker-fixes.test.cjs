'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const { openStore } = require(path.join(ROOT, 'src/main/store.cjs'));
const { AIService } = require(path.join(ROOT, 'src/main/ai.cjs'));
const { createMusePoolService, sanitizePromptForMuse } = require(path.join(ROOT, 'src/main/muse-pool.cjs'));
const {
  createMuseMcpServer,
  isAllowedFacebookMcpUrl,
  sanitizeMcpText,
  MCP_TOOL_DEFINITIONS,
} = require(path.join(ROOT, 'src/main/muse-mcp-server.cjs'));
const { runMuseAgentLoop } = require(path.join(ROOT, 'src/main/browser-muse-agent.cjs'));

function httpJson(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(body != null ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

test('V8.1.87 版本号不低于 8.1.87', () => {
  const [maj, min, pat] = String(pkg.version || '').split('.').map(Number);
  assert.ok(maj > 8 || (maj === 8 && min > 1) || (maj === 8 && min === 1 && pat >= 87), `unexpected version ${pkg.version}`);
});

test('V8.1.87 零本地数据隔离 Muse MCP 服务端：鉴权、宽限轮换、18个安全工具与安全拦截', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8187-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  store.update('seed fb account and page', s => {
    s.accounts.push({ id: 'acc_fb_1', name: 'FB 测试号', status: 'verified' });
    s.pages.push({ id: '100088888888', name: '测试专页A', url: 'https://www.facebook.com/100088888888' });
    s.bindings['100088888888'] = ['acc_fb_1'];
  });

  const pool = createMusePoolService({ store });
  t.after(() => pool.close());

  const mcp = createMuseMcpServer({
    store,
    musePool: pool,
    dataDir: dir,
    version: pkg.version,
    sleep: async () => {},
  });
  t.after(() => mcp.close());

  const st = await mcp.start({ port: 0, tunnelMode: 'local', startTunnel: false });
  assert.equal(st.running, true);
  assert.ok(st.port > 0);
  assert.ok(st.token && st.token.startsWith('nxmcp_'));
  const baseUrl = `http://127.0.0.1:${st.port}`;

  // 1. /health 未鉴权仅暴露最小状态且声明零本地数据
  const h0 = await httpJson(`${baseUrl}/health`);
  assert.equal(h0.status, 200);
  assert.equal(h0.json.zero_local_data, true);
  assert.equal(h0.json.authenticated, false);

  // 2. /mcp/ 未带密钥或错误密钥一律 401
  const unauth = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(unauth.status, 401);

  const badAuth = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong_token_12345' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(badAuth.status, 401);

  // 3. 正确 Bearer Token 初始化 + 列出 18 个安全 Facebook 工具（绝不含本地文件/Shell/Cookie 工具）
  const initRes = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${st.token}` },
    body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'muse-test' } } },
  });
  assert.equal(initRes.status, 200);
  assert.ok(initRes.headers['mcp-session-id']);
  assert.equal(initRes.json.result.protocolVersion, '2025-03-26');

  const listRes = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${st.token}`, 'Mcp-Session-Id': initRes.headers['mcp-session-id'] },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  });
  assert.equal(listRes.status, 200);
  const toolNames = listRes.json.result.tools.map(x => x.name);
  assert.equal(toolNames.length, MCP_TOOL_DEFINITIONS.length);
  assert.ok(toolNames.includes('edit_fb_post_by_link'));
  assert.ok(toolNames.includes('inspect_fb_page'));
  assert.ok(toolNames.includes('screenshot_fb_page'));
  assert.ok(toolNames.includes('approve_group_pending_post'));
  assert.ok(toolNames.includes('browse_fb_naturally'));
  // 零本地数据工具硬断言
  assert.ok(!toolNames.some(n => /file|disk|shell|exec|cookie|password|vault|upload_local/i.test(n)));

  // 4. URL 白名单硬隔离：只允许 https://*.facebook.com
  assert.equal(isAllowedFacebookMcpUrl('https://www.facebook.com/reel/123456'), true);
  assert.equal(isAllowedFacebookMcpUrl('https://business.facebook.com/latest/composer'), true);
  assert.equal(isAllowedFacebookMcpUrl('file:///C:/Windows/win.ini'), false);
  assert.equal(isAllowedFacebookMcpUrl('http://127.0.0.1:19480/health'), false);
  assert.equal(isAllowedFacebookMcpUrl('https://evil.example.com/phish'), false);
  assert.equal(sanitizeMcpText('读取 C:\\Users\\admin\\secret.txt c_user=998877').includes('secret.txt'), false);

  // 5. 敏感页面拦截 + 危险按钮拦截 + 评论框拦截
  const sensitiveMockPage = {
    url: () => 'https://www.facebook.com/login/',
    evaluate: async () => ({ sensitive: true, kind: 'login-url', reason: '登录或安全验证页面' }),
  };
  const sensReg = mcp.registerLivePageSession({ accountId: 'acc_fb_1', page: sensitiveMockPage });
  const sensCall = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${st.token}` },
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect_fb_page', arguments: { session_id: sensReg.sessionId } } },
  });
  assert.equal(sensCall.json.result.isError, true);
  assert.match(sensCall.json.result.content[0].text, /隐私安全护栏拦截/);
  mcp.unregisterLivePageSession(sensReg.sessionId);

  // 6. 密钥轮换：旧密钥保留 24 小时宽限期，清空宽限后立刻失效
  const oldToken = st.token;
  const rot = mcp.regenerateToken();
  assert.notEqual(rot.token, oldToken);
  assert.equal(rot.graceTokenCount, 1);

  const graceCall = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${oldToken}` },
    body: { jsonrpc: '2.0', id: 4, method: 'ping' },
  });
  assert.equal(graceCall.status, 200);
  assert.equal(graceCall.headers['x-nexora-token-status'], 'grace');

  mcp.clearGraceTokens();
  const revokedCall = await httpJson(`${baseUrl}/mcp/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${oldToken}` },
    body: { jsonrpc: '2.0', id: 5, method: 'ping' },
  });
  assert.equal(revokedCall.status, 401);
});

test('V8.1.87 闭环自动 MCP 派单：定时任务直接交给 Muse 通过 MCP 工具自主改帖并实时验收', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexora-v8187-loop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = await openStore({ dataDir: dir });
  t.after(() => store.close());

  let typedValue = '';
  let savedClicked = false;
  const mockPage = {
    url: () => (savedClicked ? 'https://www.facebook.com/groups/1/posts/999/' : 'https://www.facebook.com/groups/1/posts/999/'),
    mouse: {
      move: async () => {},
      click: async (_x, y) => { if (y === 560) savedClicked = true; },
    },
    keyboard: {
      press: async () => {},
      type: async () => {},
      insertText: async txt => { typedValue += txt; },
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
          headings: ['编辑帖子'],
          uiState: { pageType: 'edit_post_dialog', menuOpen: false, dialogCount: 1, dialogTitle: '编辑帖子', scopedToDialog: true, hasEditor: true, editorPreview: typedValue, saveBtnStatus: 'enabled' },
          candidates: [
            { id: 1, role: 'textbox', text: typedValue, aria: '编辑帖子正文', isEditor: true, isCommentBox: false, enabled: true, inDialog: true, cx: 420, cy: 300, x: 240, y: 260, w: 360, h: 80 },
            { id: 2, role: 'button', text: '保存', aria: '保存', isEditor: false, isCommentBox: false, enabled: true, inDialog: true, cx: 420, cy: 560, x: 350, y: 540, w: 140, h: 40 },
          ],
        };
      }
      return undefined;
    },
  };

  let mcpServerRef = null;
  let dispatchCount = 0;
  const pool = createMusePoolService({
    store,
    askImpl: async ({ prompt, mode }) => {
      dispatchCount++;
      assert.equal(mode, 'mcp_mission', '自动 MCP 闭环模式应使用 mcp_mission 高层派单');
      const m = prompt.match(/live_[a-f0-9]+/);
      assert.ok(m, '派单指令应携带实时浏览器会话 ID');
      const sid = m[0];
      // 模拟 Muse 收到高层派单后，主动连续调用 MCP 工具查看、写正文、点保存！
      const ins = await mcpServerRef.executeTool('inspect_fb_page', { session_id: sid });
      assert.equal(ins.isError, undefined);
      const typ = await mcpServerRef.executeTool('type_fb_caption', { session_id: sid, mark_id: 1, text: '__TARGET_TEXT__' });
      assert.equal(typ.isError, undefined);
      const clk = await mcpServerRef.executeTool('click_fb_element', { session_id: sid, mark_id: 2, reason: '点击保存' });
      assert.equal(clk.isError, undefined);
      return '{"action":"done","reason":"已通过 MCP 自主修改并保存"}';
    },
  });
  t.after(() => pool.close());

  await pool.saveAccount({ name: 'Muse-MCP-主力', enabled: true });
  store.update('enable pool and mcp auto mission', s => {
    s.musePool.enabled = true;
    s.musePool.mcpEnabled = true;
    s.musePool.mcpAutoMission = true;
    s.musePool.accounts[0].status = 'ready';
  });

  const mcp = createMuseMcpServer({ store, musePool: pool, dataDir: dir, version: pkg.version, sleep: async () => {} });
  mcpServerRef = mcp;
  t.after(() => mcp.close());
  await mcp.start({ port: 0, tunnelMode: 'local', fixedPublicUrl: 'https://demo.trycloudflare.com', startTunnel: false });
  // 模拟公网通道已就绪（或已配置固定公网地址）
  const origGetStatus = mcp.getStatus.bind(mcp);
  mcp.getStatus = opts => ({ ...origGetStatus(opts), publicMcpUrl: 'https://demo.trycloudflare.com/mcp/', tunnel: { status: 'connected', mode: 'quick' } });

  const ai = new AIService({ store, vault: { getKeys: () => ({}) }, musePool: pool, museMcp: mcp });
  const res = await runMuseAgentLoop({
    page: mockPage,
    ai,
    goal: '把帖子正文改成最新祈福文案并保存',
    purpose: '自动改帖',
    targetText: '✝️⛪ 愿平安常伴 ✨',
    verifyDone: async () => savedClicked && typedValue.includes('愿平安常伴'),
    store,
    accountId: 'acc_1',
    accountName: '测试号',
    sleep: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.viaMcp, true);
  assert.equal(res.provider, 'muse-mcp');
  assert.equal(dispatchCount, 1, '应一次性高层派单，而不是一步一问');
  assert.equal(typedValue, '✝️⛪ 愿平安常伴 ✨', '__TARGET_TEXT__ 应由本地精确展开为完整含表情文案');
  assert.equal(savedClicked, true);
});

test('V8.1.87 根治旧版 3 个致命 Bug：绝不再删尾标]、自动新对话、弹窗作用域与前端 MCP 面板校验', () => {
  const poolSrc = fs.readFileSync(path.join(ROOT, 'src/main/muse-pool.cjs'), 'utf8');
  const agentSrc = fs.readFileSync(path.join(ROOT, 'src/main/browser-muse-agent.cjs'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/MusePool.jsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');

  // 1. muse-pool.cjs 根治 Backspace 吃 ] + 自动新对话 + 通道A不再用 beforeJsonSet 误杀相同有效回复
  assert.ok(!poolSrc.includes("sendNativeKey(wc, 'Space')"), '绝不能在 textarea 上用 keyDown(Space)+Backspace 误删尾标 ]');
  assert.ok(poolSrc.includes('sendNativeChar(wc, \' \')'), '仅对 contenteditable 发送真实字符空格事件再删');
  assert.ok(poolSrc.includes('tryStartFreshMuseChat'), '应支持自动开启新对话防上下文膨胀');
  assert.ok(poolSrc.includes('bareTag'), '尾标应具备 [T:xxxxxx] 与 T:xxxxxx 双重容错匹配');
  assert.ok(poolSrc.includes('pickReplyJsonFromText(afterText, promptJsonSet)'), '通道 A 绝不能再用 beforeJsonSet 过滤相同有效 JSON 回复');
  assert.ok(sanitizePromptForMuse('测试', { mode: 'mcp_mission' }).includes('严禁点击删除'));

  // 2. browser-muse-agent.cjs 弹窗作用域 + 噪声过滤 + 22 控件瘦身 + 热对话复用防踢出
  assert.ok(agentSrc.includes('AGENT_NOISE_CONTROL_RE'));
  assert.ok(agentSrc.includes('scopedToDialog: Boolean(topDialog)'));
  assert.ok(agentSrc.includes('obs.candidates.slice(0, 22)'));
  assert.ok(agentSrc.includes('freshChat: false'));

  // 3. 前端与主进程 MCP 接线完整且无地区/VPN限制文案
  assert.ok(uiSrc.includes('Muse MCP 自主操控服务'));
  assert.ok(uiSrc.includes('mcpAutoMission'));
  assert.ok(uiSrc.includes('muse-mcp:start'));
  assert.ok(uiSrc.includes('muse-mcp:regen-token'));
  assert.ok(!/美国|VPN/.test(uiSrc));
  assert.ok(!/美国|VPN/.test(poolSrc));
  assert.ok(mainSrc.includes("case 'muse-mcp:start':"));
  assert.ok(preloadSrc.includes("'muse-mcp:start'"));
});
