import React, { useMemo, useState } from 'react';
import { useMuse, SectionHead, Card, Button, Badge, Field, Modal, Note, Empty, Icon, number } from './ui.jsx';

const STATUS_META = {
  ready: { label: '已就绪', tone: 'green' },
  busy: { label: '运行中', tone: 'blue' },
  needs_login: { label: '需登录', tone: 'orange' },
  cooldown: { label: '限流冷却', tone: 'orange' },
  disabled: { label: '已停用', tone: '' },
  error: { label: '连接异常', tone: 'red' },
};

function explainCallLogForUser(log) {
  const ok = log.ok === true;
  const code = String(log.code || '').toLowerCase();
  const action = String(log.action || '').toLowerCase();
  const summary = String(log.summary || '').trim();
  const reply = String(log.replyPreview || '').trim();
  const diag = String(log.diagnostic || '').trim();
  const combined = `${summary} ${reply} ${diag}`;

  if (ok) {
    const labelMap = {
      click: '🖱️ 点击按钮',
      type: '⌨️ 填写正文',
      key: '⌨️ 键盘操作',
      scroll: '↕️ 滚动页面',
      wait: '⏳ 智能等待',
      done: '🎉 自主完成',
      test: '✅ 测试通过',
      growth: '📊 增长分析',
      ask: '🤖 AI 决策',
      mcp_mission: '🔌 MCP 完成',
      mcp_tool: '🛠️ MCP 操控',
      mcp_edit: '✍️ MCP 改帖',
      mcp_inspect: '🔍 MCP 看页',
      mcp_screenshot: '📸 MCP 截屏',
      mcp_approve: '✅ MCP 过帖',
      publish_step: '🚀 发帖操作',
      edit_step: '✏️ 改帖操作',
      page_create_step: '📄 建专页',
      browser_step: '🌐 浏览器动作',
    };
    return {
      tone: action === 'publish_step' || action === 'edit_step' ? 'blue' : 'green',
      badge: labelMap[action] || '成功',
      whatDid: summary || '已成功完成本次操作',
      cause: '',
      solution: '',
    };
  }

  if (/中文原因|prompt-echo-placeholder/.test(combined)) {
    return {
      tone: 'orange',
      badge: '旧版模板误读',
      whatDid: '',
      cause: '旧版本误把发给 Muse 的提示词示例当成了回复，还没等 Muse 回答就提前结束了。',
      solution: 'V8.1.86 已彻底修复；点击右上角「清空日志」，然后对上方 Muse 账号点一次「测试」或重新执行改帖即可。',
    };
  }
  if (code === 'composer_not_found' || /当前页面未见聊天输入框|未在聊天对话页/.test(combined)) {
    return {
      tone: 'orange',
      badge: '未在聊天页',
      whatDid: '',
      cause: '你的 Muse 账号其实已经登录，但当前停在任务详情/侧栏等子页面，底部聊天输入框未显示。',
      solution: '点击该账号右侧「查看窗口」，点回 Muse 主聊天页（或新建一条对话）看到底部输入框后，再点「测试」即可通过。',
    };
  }
  if (code === 'mcp_first_tool_timeout') {
    return {
      tone: 'orange',
      badge: 'MCP 未触发已快切',
      whatDid: '',
      cause: summary || '下达任务后在限定时间内未收到 Muse 的 MCP 工具回调（已秒切回内置极速引擎继续完成）。',
      solution: '如果刚刷新了临时公网地址或更换了密钥，请点上方「一键复制 Muse 配置指令」发给 Muse 重新绑定，并在 Muse 右侧把域名设为「始终允许」。',
    };
  }
  if (code === 'needs_login' || /未登录|已失效|重新打开登录|登录已过期/.test(combined)) {
    return {
      tone: 'red',
      badge: '需要重新登录',
      whatDid: '',
      cause: '该 Muse 账号会话已退出，当前停在登录页，无法收发指令。',
      solution: '点击上方列表该账号右侧的「打开登录」，在弹窗完成登录并关掉弹窗后，再点「测试」。',
    };
  }
  if (code === 'timeout' || /超时|timeout/i.test(combined)) {
    return {
      tone: 'red',
      badge: '等待回复超时',
      whatDid: '',
      cause: '指令发出后在限定时间内未收到 Muse 回复（可能是网络波动、Muse 页面卡在加载或出现安全验证）。',
      solution: '点该账号的「查看窗口」看是否卡在加载/验证；可勾选上方「调用时显示 Muse 窗口」观察一次，或添加备用 Muse 账号自动轮换。',
    };
  }
  if (code === 'send_not_submitted' || /未能将指令提交|输入框未清空/.test(combined)) {
    return {
      tone: 'red',
      badge: '发送未提交',
      whatDid: '',
      cause: '指令已写入 Muse 输入框，但页面的「发送」按钮未点亮或被遮罩挡住，消息没有发出。',
      solution: '点「查看窗口」关闭页面上的欢迎提示/遮罩，确认底部进入正常对话页后再点「测试」。',
    };
  }
  if (code === 'input_failed' || /未能将指令填入|未定位.*对话框/.test(combined)) {
    return {
      tone: 'red',
      badge: '未找到输入框',
      whatDid: '',
      cause: '打开 Muse 网页后没找到聊天输入框（页面可能还在加载或停在引导页）。',
      solution: '点「查看窗口」确认页面已进入主聊天界面，再点「测试」验证连通。',
    };
  }
  if (code === 'rate_limit' || /频率限制|限流|冷却|too many requests/i.test(combined)) {
    return {
      tone: 'orange',
      badge: '官方临时限流',
      whatDid: '',
      cause: '该 Muse 账号短时间调用次数较多，触发了 Muse 官方临时限流。',
      solution: '无需操作，已自动冷却 3 分钟后恢复；批量任务多时建议添加 2~3 个免费 Muse 账号自动轮询。',
    };
  }
  if (code === 'blocked' || action === 'blocked' || /blocked-comment-box|安全红线|拦截/.test(combined)) {
    return {
      tone: 'orange',
      badge: '安全拦截保护',
      whatDid: '',
      cause: summary || '已阻止误点底部评论框、删除或速推等错误/高风险按钮。',
      solution: '这是安全保护在正常工作，无需手动处理，软件会自动附带页面截图继续识别正确按钮。',
    };
  }
  if (code === 'rejected' || /校验未通过|invalid-json|missing-valid-mark/.test(combined)) {
    return {
      tone: 'orange',
      badge: '自动截图重试',
      whatDid: '',
      cause: summary || '本步回复不是标准按钮指令或目标按钮当时为灰色禁用态。',
      solution: '软件会自动补发页面截图让 Muse 看图重试，必要时自动切换内置引擎无缝兜底。',
    };
  }
  if (code === 'stuck' || action === 'stuck' || /受阻|无法继续/.test(combined)) {
    return {
      tone: 'red',
      badge: '页面缺少入口',
      whatDid: '',
      cause: summary || 'Muse 查看当前 Facebook 画面后，未找到可点击的编辑/保存入口（可能当前 FB 账号未切到发帖专页或无编辑权限）。',
      solution: '核对执行改帖的 FB 账号是否拥有该专页/小组的编辑权限；软件同时会自动走内置多语言与成效分析路线继续改帖。',
    };
  }
  return {
    tone: 'red',
    badge: '调用异常',
    whatDid: '',
    cause: summary || '本次调用 Muse 时发生异常。',
    solution: '点上方该账号的「查看窗口」确认 Muse 页面正常后再点「测试」；软件已自动启用内置引擎兜底。',
  };
}

function MuseAccountModal({ account = null, nextIndex = 1, onClose }) {
  const { perform, notify } = useMuse();
  const isEdit = Boolean(account?.id);
  const [name, setName] = useState(account?.name || `Muse 助手-${String(nextIndex).padStart(2, '0')}号`);
  const [proxy, setProxy] = useState('');
  const [clearProxy, setClearProxy] = useState(false);
  const [note, setNote] = useState(account?.note || '');
  const [quotaPerMinute, setQuotaPerMinute] = useState(String(account?.quotaPerMinute || 30));
  const [quotaPerDay, setQuotaPerDay] = useState(String(account?.quotaPerDay || 1000));
  const [enabled, setEnabled] = useState(account ? account.enabled !== false : true);
  const [openLogin, setOpenLogin] = useState(!isEdit);
  const [busy, setBusy] = useState(false);

  async function handleSave() {
    if (!name.trim()) {
      notify('请填写 Muse 账号名称。', 'error');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        id: account?.id || '',
        name: name.trim(),
        note: note.trim(),
        enabled,
        quotaPerMinute: Math.max(1, Number(quotaPerMinute) || 30),
        quotaPerDay: Math.max(1, Number(quotaPerDay) || 1000),
        openLogin: !isEdit && openLogin,
      };
      if (proxy.trim()) payload.proxy = proxy.trim();
      else if (clearProxy) payload.proxy = '';
      await perform('muse-pool:account:save', payload);
      notify(isEdit ? `已更新 Muse 账号「${name.trim()}」` : `已添加 Muse 账号「${name.trim()}」${openLogin ? '，正在弹出独立登录窗口…' : ''}`);
      onClose();
    } catch (e) {
      notify(e.message || '保存 Muse 账号失败', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      wide
      title={isEdit ? `编辑 Muse 账号 · ${account.name}` : '添加一个新的 Muse 免费账号'}
      description="每个 Muse 账号运行在独立沙盒会话窗口中，可登录多个账号轮询提高并发与每日额度，绝不读取本机文件或 Facebook Cookie。"
      onClose={onClose}
      footer={
        <div className="row wrap" style={{ gap: 8, width: '100%' }}>
          <small className="muted">关闭弹出的 Muse 窗口后会自动转入后台保活，无需重复登录</small>
          <span className="spacer" />
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" icon={isEdit ? 'check' : 'plus'} disabled={busy || !name.trim()} onClick={handleSave}>
            {busy ? '保存中…' : (isEdit ? '保存修改' : (openLogin ? '确定创建并去登录账号' : '确定创建账号'))}
          </Button>
        </div>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="mp-alert-box mp-alert-info">
          <strong>操作非常简单的两步：</strong>
          <ol>
            <li>直接点击右下角蓝色按钮【确定创建并去登录账号】，软件会弹出独立的 Muse 官方网页窗口。</li>
            <li>在弹窗内完成登录之后，直接点窗口右上角「×」关闭，账号会自动转入后台保活，供发帖、改帖和「AI 内容增长作战室」免费调用。</li>
          </ol>
        </div>

        <Field label="1. 给这个账号起个好记的名字（必填）" hint="例如「Muse 助手-01号」「主力号A」，方便在列表里区分额度。">
          <input value={name} onChange={e => setName(e.target.value)} placeholder="Muse 助手-01号" maxLength={60} />
        </Field>

        <Field
          label="2. 独立网络代理（选填，平时留空即可直连）"
          hint={account?.hasProxy
            ? `当前已保存加密代理：${account.proxyDisplay}（留空保持不变，输入新地址覆盖）`
            : '平时直接留空即可。仅当需要为单个账号分配独立代理 IP 时填写，格式：http://用户名:密码@IP:端口 或 socks5://IP:端口；密码会加密存入凭据库。'}
        >
          <input
            value={proxy}
            onChange={e => { setProxy(e.target.value); if (e.target.value) setClearProxy(false); }}
            placeholder="平时请直接留空，不用填写任何内容"
          />
          {account?.hasProxy && (
            <label className="check" style={{ marginTop: 6 }}>
              <input type="checkbox" checked={clearProxy} onChange={e => { setClearProxy(e.target.checked); if (e.target.checked) setProxy(''); }} />
              清除已保存的独立代理（恢复直连）
            </label>
          )}
        </Field>

        <div className="two-col">
          <Field label="每分钟调用额度上限" hint="达到上限后自动轮换下一个可用 Muse 账号，默认 30 次/分钟。">
            <input type="number" min={1} max={240} value={quotaPerMinute} onChange={e => setQuotaPerMinute(e.target.value)} />
          </Field>
          <Field label="每日调用额度上限" hint="每日零点自动重置计数，方便直观掌握剩余额度，默认 1000 次/天。">
            <input type="number" min={1} max={50000} value={quotaPerDay} onChange={e => setQuotaPerDay(e.target.value)} />
          </Field>
        </div>

        <Field label="3. 备忘小纸条（选填）" hint="可以随手记一下这个窗口登录的是哪个邮箱或手机号（不要在这里写密码）。">
          <textarea rows={2} value={note} onChange={e => setNote(e.target.value)} placeholder="例如：用的是第 2 个 Gmail 登录的（选填）" maxLength={200} />
        </Field>

        <div className="row wrap" style={{ gap: 20 }}>
          <label className="check">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            <span><strong>让这个账号参与发帖 / 改帖 AI 辅助</strong>（保持打开即可）</span>
          </label>
          {!isEdit && (
            <label className="check">
              <input type="checkbox" checked={openLogin} onChange={e => setOpenLogin(e.target.checked)} />
              <span><strong>点确定后马上弹出 Muse 登录窗口</strong></span>
            </label>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function MusePoolView() {
  const { state, perform, notify, confirm } = useMuse();
  const snap = state.musePoolStatus || {
    ...(state.musePool || {}),
    accounts: (state.musePool?.accounts || []).map(a => ({
      ...a,
      effectiveStatus: a.enabled === false ? 'disabled' : (a.status || 'needs_login'),
      remainingMinute: Math.max(0, (a.quotaPerMinute || 30) - (a.minuteUsed || 0)),
      remainingDay: Math.max(0, (a.quotaPerDay || 1000) - (a.todayUsed || 0)),
      usableNow: a.enabled !== false && a.status === 'ready',
    })),
    summary: {
      totalAccounts: (state.musePool?.accounts || []).length,
      enabledAccounts: (state.musePool?.accounts || []).filter(a => a.enabled !== false).length,
      readyCount: (state.musePool?.accounts || []).filter(a => a.enabled !== false && a.status === 'ready').length,
      busyCount: 0,
      queuedCount: 0,
      needsLoginCount: (state.musePool?.accounts || []).filter(a => a.enabled !== false && a.status === 'needs_login').length,
      cooldownCount: (state.musePool?.accounts || []).filter(a => a.enabled !== false && a.status === 'cooldown').length,
      todayCalls: 0,
      todaySuccess: 0,
      todayFailed: 0,
      successRate: 100,
      avgLatencyMs: null,
      totalDayQuota: (state.musePool?.accounts || []).filter(a => a.enabled !== false).reduce((s, a) => s + (a.quotaPerDay || 1000), 0),
      totalDayRemaining: (state.musePool?.accounts || []).filter(a => a.enabled !== false).reduce((s, a) => s + Math.max(0, (a.quotaPerDay || 1000) - (a.todayUsed || 0)), 0),
    },
  };
  const sum = snap.summary || {};
  const accounts = Array.isArray(snap.accounts) ? snap.accounts : [];

  const [filterStatus, setFilterStatus] = useState('all');
  const [search, setSearch] = useState('');
  const [logFilter, setLogFilter] = useState('all'); // 'all' | 'ops' | 'mcp' | 'ai' | 'ok' | 'fail'
  const [logSearch, setLogSearch] = useState('');
  const [editModal, setEditModal] = useState(null); // null | { mode: 'add' } | { mode: 'edit', account }
  const [busyId, setBusyId] = useState('');
  const [startingAll, setStartingAll] = useState(false);

  // V8.1.87 / V8.1.88: Muse MCP 自主操控服务本地状态（含一键刷新临时地址 + 一键复制接入/换密配置指令）
  const mcp = state.museMcpStatus || { running: false, tunnel: { mode: snap.mcpTunnelMode || 'quick', status: 'stopped' }, toolCount: 18, zeroLocalData: true };
  const [mcpBusy, setMcpBusy] = useState(false);
  const [mcpRefreshingTunnel, setMcpRefreshingTunnel] = useState(false);
  const [mcpToken, setMcpToken] = useState('');
  const [showMcpToken, setShowMcpToken] = useState(false);
  const [showConnectPrompt, setShowConnectPrompt] = useState(false);
  const [mcpCredsNotice, setMcpCredsNotice] = useState('');
  const [tunnelModeDraft, setTunnelModeDraft] = useState(snap.mcpTunnelMode || mcp.tunnel?.mode || 'quick');
  const [fixedUrlDraft, setFixedUrlDraft] = useState(snap.mcpFixedPublicUrl || '');
  const [tunnelTokenDraft, setTunnelTokenDraft] = useState('');

  async function ensureMcpTokenLoaded() {
    if (mcpToken) return mcpToken;
    const res = await perform('muse-mcp:status', {});
    const t = res?.token || '';
    if (t) setMcpToken(t);
    return t;
  }

  async function handleStartMcp(modeOverride) {
    setMcpBusy(true);
    try {
      const mode = modeOverride || tunnelModeDraft || 'quick';
      const res = await perform('muse-mcp:start', { tunnelMode: mode, fixedPublicUrl: fixedUrlDraft.trim() });
      if (res?.token) setMcpToken(res.token);
      notify(mode === 'local' ? '已启动本机 Muse MCP 服务（127.0.0.1）' : '已启动 Muse MCP 服务，正在建立安全公网通道…');
    } catch (e) {
      notify(e.message || '启动 Muse MCP 服务失败', 'error');
    } finally {
      setMcpBusy(false);
    }
  }

  async function handleRefreshMcpTunnel() {
    setMcpRefreshingTunnel(true);
    try {
      const mode = tunnelModeDraft || mcp.tunnel?.mode || 'quick';
      const res = await perform('muse-mcp:refresh-tunnel', { tunnelMode: mode, fixedPublicUrl: fixedUrlDraft.trim() });
      if (res?.token) setMcpToken(res.token);
      const nextUrl = res?.publicMcpUrl || res?.tunnel?.publicMcpUrl || '';
      if (nextUrl) {
        setMcpCredsNotice(`已刷新全新的临时公网地址：${nextUrl}。请点下方「一键复制 Muse 配置指令」粘贴发给 Muse 更新连接！`);
        notify(`已生成全新临时 MCP 地址：${nextUrl}`);
      } else {
        setMcpCredsNotice('正在重新分配全新的临时公网地址，几秒后地址出现即可点下方按钮一键复制发给 Muse！');
        notify('正在重建全新 Cloudflare 临时公网通道，请稍候 3~5 秒…');
      }
    } catch (e) {
      notify(e.message || '刷新临时公网地址失败', 'error');
    } finally {
      setMcpRefreshingTunnel(false);
    }
  }

  async function handleStopMcp() {
    setMcpBusy(true);
    try {
      await perform('muse-mcp:stop', {});
      notify('已关闭 Muse MCP 服务与公网通道');
    } catch (e) {
      notify(e.message || '停止 Muse MCP 失败', 'error');
    } finally {
      setMcpBusy(false);
    }
  }

  async function handleCopyMcpUrl() {
    const url = mcp.publicMcpUrl || mcp.localMcpUrl || '';
    if (!url) {
      notify('请先开启 Muse MCP 服务并等待通道就绪。', 'warn');
      return;
    }
    try {
      await perform('clipboard:copy', { text: url });
      notify('已复制 MCP 地址，请粘贴到 Muse 的自定义 MCP 插件配置中');
    } catch (e) {
      notify(e.message || '复制失败', 'error');
    }
  }

  async function handleCopyMcpToken() {
    try {
      const tok = await ensureMcpTokenLoaded();
      if (!tok) throw new Error('暂未获取到访问密钥');
      await perform('clipboard:copy', { text: tok });
      notify('已复制 Bearer 访问密钥（已加密存入本机凭据库）');
    } catch (e) {
      notify(e.message || '复制密钥失败', 'error');
    }
  }

  async function handleRegenMcpToken() {
    const ok = await confirm({
      title: '刷新 Muse MCP 访问密钥？',
      message: '将生成全新的高强度 Bearer 密钥（旧密钥自动保留 24 小时平滑宽限期）。刷新后请点下方「一键复制 Muse 配置指令」发给 Muse 更新密钥。',
      confirmLabel: '确认刷新密钥',
    });
    if (!ok) return;
    setMcpBusy(true);
    try {
      const res = await perform('muse-mcp:regen-token', {});
      if (res?.token) setMcpToken(res.token);
      setShowMcpToken(true);
      setMcpCredsNotice('你刚刚更换了新的访问密钥（旧密钥保留 24 小时过渡期）。请点下方「一键复制 Muse 配置指令」直接粘贴发给 Muse 更新！');
      notify('已生成新密钥！请点下方「一键复制 Muse 配置指令」发给 Muse 更新');
    } catch (e) {
      notify(e.message || '刷新失败', 'error');
    } finally {
      setMcpBusy(false);
    }
  }

  async function handleCopyConnectPrompt(isUpdate = false) {
    try {
      const res = await perform('muse-mcp:status', {});
      if (res?.token) setMcpToken(res.token);
      const text = (isUpdate || Boolean(mcpCredsNotice))
        ? (res?.updatePrompt || res?.connectPrompt || '')
        : (res?.connectPrompt || '');
      if (!text) throw new Error('请先开启 Muse MCP 服务后再复制配置指令。');
      await perform('clipboard:copy', { text });
      setMcpCredsNotice('');
      notify('已复制完整的 Muse MCP 配置指令（含当前地址 + 最新 Bearer 密钥），直接粘贴发给 Muse 即可！');
    } catch (e) {
      notify(e.message || '复制配置指令失败', 'error');
    }
  }

  async function handleCopyMcpSop() {
    try {
      const res = await perform('muse-mcp:status', {});
      const sop = res?.sopPrompt || mcp.sopPrompt || '';
      if (!sop) throw new Error('暂无操作规范文本');
      await perform('clipboard:copy', { text: sop });
      notify('已复制 Muse 工作规范（SOP），可直接粘贴发给 Muse 记住操作铁律');
    } catch (e) {
      notify(e.message || '复制规范失败', 'error');
    }
  }

  async function handleSaveTunnelToken() {
    if (!tunnelTokenDraft.trim()) {
      notify('请先粘贴 Cloudflare Tunnel Token。', 'warn');
      return;
    }
    setMcpBusy(true);
    try {
      await perform('muse-mcp:save-tunnel-token', { tunnelToken: tunnelTokenDraft.trim() });
      setTunnelTokenDraft('');
      notify('已加密保存固定域名隧道 Token');
      if (mcp.running && tunnelModeDraft === 'named') {
        await handleStartMcp('named');
      }
    } catch (e) {
      notify(e.message || '保存失败', 'error');
    } finally {
      setMcpBusy(false);
    }
  }

  async function handleDownloadCloudflared() {
    setMcpBusy(true);
    try {
      await perform('muse-mcp:download-cloudflared', {});
      notify('已从 GitHub 官方源安装 cloudflared.exe，现在可直接开启免费公网通道！');
    } catch (e) {
      notify(e.message || '下载 cloudflared 失败', 'error');
    } finally {
      setMcpBusy(false);
    }
  }

  const tz = state.settings?.timezone || undefined;
  const formatLogParts = iso => {
    if (!iso) return { date: '--', time: '--:--:--' };
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { date: '', time: String(iso).slice(0, 19) };
    try {
      const full = new Intl.DateTimeFormat('zh-CN', {
        timeZone: tz,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(d);
      const [datePart = '', timePart = full] = full.split(/\s+/);
      return { date: datePart, time: timePart };
    } catch {
      const s = d.toISOString().replace('T', ' ');
      return { date: s.slice(5, 10), time: s.slice(11, 19) };
    }
  };

  // 合并 Muse 账号池持久化日志 + 浏览器操作步骤 + 浏览器视觉代理日志，按最新在前排序（保留最近 300 条）
  const allCallLogs = useMemo(() => {
    const list = [];
    const poolLogs = Array.isArray(snap.logs) ? snap.logs : [];
    for (const item of poolLogs) {
      if (!item || typeof item !== 'object') continue;
      list.push({
        id: item.id || `${item.at}_${item.purpose}`,
        at: item.at || '',
        accountName: item.accountName || item.provider || 'Muse',
        provider: item.provider || 'muse-pool',
        purpose: item.purpose || 'AI 辅助调用',
        action: item.action || 'ask',
        summary: item.summary || item.replyPreview || '',
        targetAccount: item.targetAccount || '',
        pageUrl: item.pageUrl || '',
        ok: item.ok === true,
        code: item.code || (item.ok ? 'ok' : 'error'),
        latencyMs: Number(item.latencyMs) || 0,
        replyPreview: item.replyPreview || '',
        diagnostic: item.diagnostic || '',
      });
    }
    const existingKeys = new Set(list.map(x => `${String(x.at).slice(0, 19)}_${x.purpose}_${x.ok}`));
    const visionLogs = Array.isArray(state.logs) ? state.logs.filter(l => l && l.category === 'ai-vision') : [];
    for (const vl of visionLogs) {
      const m = vl.meta || {};
      const at = m.at || vl.time || '';
      const purpose = m.purpose || 'AI 界面辅助';
      const ok = Boolean(m.ok);
      const dedupKey = `${String(at).slice(0, 19)}_${purpose}_${ok}`;
      if (existingKeys.has(dedupKey)) continue;
      const outcomeAction = m.outcome === 'agent-click' ? 'click'
        : m.outcome === 'agent-type' ? 'type'
          : m.outcome === 'agent-done' ? 'done'
            : m.outcome === 'blocked' ? 'blocked'
              : m.outcome === 'error' ? 'error' : 'ask';
      list.push({
        id: vl.id || dedupKey,
        at,
        accountName: m.model || m.provider || 'AI',
        provider: m.provider || 'ai-vision',
        purpose,
        action: outcomeAction,
        summary: m.reason || vl.text || '',
        targetAccount: m.accountName || '',
        pageUrl: m.pageUrl || '',
        ok,
        code: m.outcome || (ok ? 'ok' : 'error'),
        latencyMs: Number(m.durationMs) || 0,
        replyPreview: '',
        diagnostic: '',
      });
    }
    list.sort((a, b) => (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0));
    return list.slice(0, 300);
  }, [snap.logs, state.logs]);

  const BROWSER_OPS_ACTIONS = new Set(['click', 'type', 'key', 'scroll', 'wait', 'done', 'blocked', 'publish_step', 'edit_step', 'page_create_step', 'browser_step', 'mcp_mission', 'mcp_tool', 'mcp_edit', 'mcp_inspect', 'mcp_screenshot', 'mcp_approve']);
  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return allCallLogs.filter(item => {
      if (logFilter === 'ok' && !item.ok) return false;
      if (logFilter === 'fail' && item.ok) return false;
      if (logFilter === 'ops' && !BROWSER_OPS_ACTIONS.has(item.action)) return false;
      if (logFilter === 'mcp' && item.provider !== 'muse-mcp' && !String(item.action || '').startsWith('mcp_')) return false;
      if (logFilter === 'ai' && !['ask', 'test', 'growth', 'error'].includes(item.action)) return false;
      if (q && ![item.accountName, item.purpose, item.summary, item.targetAccount, item.pageUrl, item.replyPreview].join(' ').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allCallLogs, logFilter, logSearch]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return accounts.filter(a => {
      if (filterStatus === 'ready' && !a.usableNow) return false;
      if (filterStatus === 'cooldown' && a.effectiveStatus !== 'cooldown') return false;
      if (filterStatus === 'needs_login' && !['needs_login', 'error'].includes(a.effectiveStatus)) return false;
      if (filterStatus === 'disabled' && a.enabled !== false) return false;
      if (q && ![a.name, a.note, a.proxyDisplay, a.statusMessage].join(' ').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [accounts, filterStatus, search]);

  async function savePoolConfig(patch, msg) {
    try {
      await perform('muse-pool:config:save', patch);
      if (msg) notify(msg);
    } catch (e) {
      notify(e.message || '保存设置失败', 'error');
    }
  }

  async function handleStartAll() {
    setStartingAll(true);
    try {
      await perform('muse-pool:start-all', {});
      notify('已在后台巡检所有已启用的 Muse 账号会话状态');
    } catch (e) {
      notify(e.message || '启动失败', 'error');
    } finally {
      setStartingAll(false);
    }
  }

  async function handleOpenLogin(acc) {
    setBusyId(acc.id);
    try {
      await perform('muse-pool:account:login', { id: acc.id });
      notify(`已弹出「${acc.name}」的独立 Muse 登录窗口；登录成功后关闭窗口即可转入后台运行。`);
    } catch (e) {
      notify(e.message || '无法打开登录窗口', 'error');
    } finally {
      setBusyId('');
    }
  }

  async function handleShowWindow(acc) {
    setBusyId(acc.id);
    try {
      await perform('muse-pool:account:show', { id: acc.id });
      notify(`已显示「${acc.name}」的实时 Muse 会话窗口，可直接观察收发与回复。`);
    } catch (e) {
      notify(e.message || '无法显示 Muse 窗口', 'error');
    } finally {
      setBusyId('');
    }
  }

  async function handleClearLogs() {
    try {
      await perform('muse-pool:logs:clear', {});
      notify('已清空 Muse AI 调用日志');
    } catch (e) {
      notify(e.message || '清空失败', 'error');
    }
  }

  async function handleTest(acc) {
    setBusyId(acc.id);
    try {
      const res = await perform('muse-pool:account:test', { id: acc.id });
      if (res?.ok) {
        notify(`「${acc.name}」连通正常，响应耗时 ${((res.latencyMs || 0) / 1000).toFixed(1)} 秒`);
      } else {
        notify(res?.message || `「${acc.name}」尚未就绪，请先打开登录窗口完成登录`, 'warn');
      }
    } catch (e) {
      notify(e.message || '测试失败', 'error');
    } finally {
      setBusyId('');
    }
  }

  async function handleToggleAccount(acc, nextEnabled) {
    try {
      await perform('muse-pool:account:save', { id: acc.id, name: acc.name, enabled: nextEnabled });
      notify(nextEnabled ? `已启用「${acc.name}」` : `已停用「${acc.name}」`);
    } catch (e) {
      notify(e.message || '切换失败', 'error');
    }
  }

  async function handleDelete(acc) {
    const ok = await confirm({
      title: `删除 Muse 账号「${acc.name}」？`,
      message: '将关闭并清除该 Muse 账号的独立沙盒会话数据与代理配置，不会影响任何 Facebook 账号或发布记录。',
      confirmLabel: '确认删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await perform('muse-pool:account:delete', { id: acc.id });
      notify(`已删除 Muse 账号「${acc.name}」`);
    } catch (e) {
      notify(e.message || '删除失败', 'error');
    }
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <SectionHead
        eyebrow="MUSE FREE AI POOL · PRIVACY SANDBOX"
        title="Muse 免费账号池"
        description="登录你自己的 Muse 网页账号，在发帖与改帖浏览器运行遇到界面变化或按钮定位困难时，让 Muse 智能辅助点击与排障，并实时展示额度。"
        actions={
          <>
            <Button icon="play" disabled={startingAll || !accounts.some(a => a.enabled)} onClick={handleStartAll}>
              {startingAll ? '正在巡检…' : '一键启动所有账号'}
            </Button>
            <Button variant="primary" icon="plus" onClick={() => setEditModal({ mode: 'add' })}>
              添加 Muse 账号
            </Button>
          </>
        }
      />

      {/* 安全与隐私硬隔离说明 */}
      <div className="mp-privacy-shield">
        <span className="mp-shield-icon"><Icon name="shield" size={22} /></span>
        <div className="stack" style={{ gap: 4 }}>
          <strong>本机数据零泄露 · 独立沙盒硬隔离</strong>
          <small>
            每个 Muse 账号运行在完全独立的浏览器沙盒分区中（禁止访问 Node.js、本机文件系统、SQLite 数据库、系统信息及 Facebook Cookie）。
            辅助发帖/改帖时，软件仅向 Muse 发送当前 Facebook 非敏感页面的脱敏按钮编号列表与界面定位请求，自动拦截登录页/二步验证/设置/私信/支付页，且所有点击前均经过本机红线复核（严禁点击删除、速推、广告、支付或退出登录）。
          </small>
        </div>
      </div>

      {/* 深蓝色主控横幅（对标参考图） */}
      <section className="mp-hero-bar">
        <div className="mp-hero-left">
          <div className="row wrap" style={{ gap: 8 }}>
            <Badge tone={snap.enabled ? 'green' : 'blue'}>{snap.enabled ? '● 运行中 · 正在参与发帖/改帖 AI 辅助' : '○ 已关闭（请打开右侧总开关）'}</Badge>
            <Badge tone="blue">多账号自动轮询 · 显示实时额度</Badge>
          </div>
          <h2>Muse 免费账号池管理中心</h2>
          <p>支持登录多个免费 Muse 账号自动负载均衡：发帖上传封面/切身份/改帖找不到按钮时由 Muse 免费接管，超额或异常自动切换下一个账号或回退 Gemini/Groq。</p>
        </div>
        <div className="mp-hero-right">
          <label className={`mp-master-switch ${snap.enabled ? 'on' : ''}`}>
            <div>
              <strong>总开关：启用 Muse 免费账号池</strong>
              <small>{snap.enabled ? '已开启，发帖与改帖优先调用已就绪的 Muse 账号' : '开启后无需付费 API Key 即可使用 AI 辅助点击'}</small>
            </div>
            <input
              type="checkbox"
              checked={Boolean(snap.enabled)}
              onChange={e => savePoolConfig({ enabled: e.target.checked }, e.target.checked ? '已启用 Muse 免费账号池' : '已关闭 Muse 免费账号池')}
            />
          </label>
          <div className="row wrap" style={{ gap: 12 }}>
            <label className="mp-hero-check">
              <input type="checkbox" checked={snap.preferOverApiKeys !== false} onChange={e => savePoolConfig({ preferOverApiKeys: e.target.checked })} />
              <span>优先用 Muse（超额再回退 Gemini/Groq）</span>
            </label>
            <label className="mp-hero-check">
              <input type="checkbox" checked={snap.assistPublish !== false} onChange={e => savePoolConfig({ assistPublish: e.target.checked })} />
              <span>发帖辅助点击</span>
            </label>
            <label className="mp-hero-check">
              <input type="checkbox" checked={snap.assistEdit !== false} onChange={e => savePoolConfig({ assistEdit: e.target.checked })} />
              <span>改帖辅助定位</span>
            </label>
            <label className="mp-hero-check" title="开启后每次改帖直接优先交给 Muse 自主看页面、识别任意语言并完成点击改帖，失败再自动回退内置引擎">
              <input type="checkbox" checked={snap.museAgentFirst !== false} onChange={e => savePoolConfig({ museAgentFirst: e.target.checked })} />
              <span>🤖 改帖优先由 Muse 自主操控浏览器</span>
            </label>
            <label className="mp-hero-check" title="开启后调用 Muse 时会把独立会话窗口显示出来，方便你亲眼看到 Muse 收发指令与思考过程">
              <input type="checkbox" checked={snap.showWindowOnAsk === true} onChange={e => savePoolConfig({ showWindowOnAsk: e.target.checked })} />
              <span>👁️ 调用时显示 Muse 窗口（实时观看）</span>
            </label>
            <label className="mp-hero-check">
              <input type="checkbox" checked={snap.allowScreenshot !== false} onChange={e => savePoolConfig({ allowScreenshot: e.target.checked })} />
              <span>仅传 Facebook 非敏感页标框图</span>
            </label>
          </div>
        </div>
      </section>

      {/* 6 张实时状态与额度 KPI 卡片 */}
      <div className="mp-kpi-grid">
        <div className="mp-kpi-card">
          <span className="mp-kpi-label">已添加账号数</span>
          <strong className="mp-kpi-val">{sum.totalAccounts || 0} <small>/ 启用 {sum.enabledAccounts || 0} 个</small></strong>
          <small className="muted">参与发帖 / 改帖轮询</small>
        </div>
        <div className="mp-kpi-card mp-kpi-green">
          <span className="mp-kpi-label">现在马上能用的账号</span>
          <strong className="mp-kpi-val">{sum.readyCount || 0}</strong>
          <small className="muted">已登录且有剩余额度</small>
        </div>
        <div className="mp-kpi-card mp-kpi-blue">
          <span className="mp-kpi-label">正在干活 / 排队中</span>
          <strong className="mp-kpi-val">{sum.busyCount || 0} <small>/ 排队 {sum.queuedCount || 0}</small></strong>
          <small className="muted">浏览器实时辅助定位</small>
        </div>
        <div className="mp-kpi-card mp-kpi-orange">
          <span className="mp-kpi-label">限流冷却 / 需登录</span>
          <strong className="mp-kpi-val">{sum.cooldownCount || 0} <small>/ {sum.needsLoginCount || 0}</small></strong>
          <small className="muted">冷却自动恢复 · 需登录请点按钮</small>
        </div>
        <div className="mp-kpi-card">
          <span className="mp-kpi-label">今日调用次数</span>
          <strong className="mp-kpi-val">{number(sum.todayCalls || 0)}</strong>
          <small className="muted">成功 {sum.todaySuccess || 0} 次 · 成功率 {sum.successRate ?? 100}%</small>
        </div>
        <div className="mp-kpi-card mp-kpi-purple">
          <span className="mp-kpi-label">今日剩余总额度 / 均时</span>
          <strong className="mp-kpi-val">{number(sum.totalDayRemaining || 0)} <small>/ {number(sum.totalDayQuota || 0)}</small></strong>
          <small className="muted">平均响应：{sum.avgLatencyMs ? `${(sum.avgLatencyMs / 1000).toFixed(1)} 秒` : '--'}</small>
        </div>
      </div>

      {/* 账号列表与实时配额表 */}
      <Card
        title={`我的 Muse 账号列表（共 ${accounts.length} 个账号）`}
        description="添加多个 Muse 账号可自动轮询分摊调用次数，显示每个账号的本分钟与今日实时配额进度条。"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="segmented">
              {[
                ['all', `全部 (${accounts.length})`],
                ['ready', `当前可用 (${sum.readyCount || 0})`],
                ['cooldown', `冷却中 (${sum.cooldownCount || 0})`],
                ['needs_login', `需登录 (${sum.needsLoginCount || 0})`],
                ['disabled', `已停用 (${accounts.filter(a => !a.enabled).length})`],
              ].map(([key, label]) => (
                <button key={key} type="button" className={filterStatus === key ? 'active' : ''} onClick={() => setFilterStatus(key)}>{label}</button>
              ))}
            </div>
            <input
              style={{ width: 180 }}
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="搜索账号名或备注…"
            />
          </div>
        }
      >
        {!filtered.length ? (
          <Empty
            icon="spark"
            title={accounts.length ? '没有符合筛选条件的 Muse 账号' : '还没有添加 Muse 账号'}
            description="点击「添加 Muse 账号」弹出独立登录窗口，登录你自己的 Muse 账号后即可开启免费 AI 辅助发帖与改帖。"
            action={<Button variant="primary" icon="plus" onClick={() => setEditModal({ mode: 'add' })}>添加第 1 个 Muse 账号</Button>}
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>账号名称</th>
                  <th>运行状态</th>
                  <th style={{ minWidth: 260 }}>今日战绩与实时额度</th>
                  <th>启用</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(acc => {
                  const meta = STATUS_META[acc.effectiveStatus] || STATUS_META.needs_login;
                  const dayPct = Math.min(100, Math.round(((acc.todayUsed || 0) / Math.max(1, acc.quotaPerDay || 1000)) * 100));
                  const minPct = Math.min(100, Math.round(((acc.minuteUsed || 0) / Math.max(1, acc.quotaPerMinute || 30)) * 100));
                  const isBusy = busyId === acc.id;
                  return (
                    <tr key={acc.id}>
                      <td>
                        <div className="stack" style={{ gap: 4 }}>
                          <strong>{acc.name}</strong>
                          <div className="row wrap" style={{ gap: 6 }}>
                            <Badge tone={acc.hasProxy ? 'blue' : ''}>{acc.hasProxy ? `代理 ${acc.proxyDisplay}` : '默认网络直连'}</Badge>
                            {acc.note && <small className="muted">{acc.note}</small>}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="stack" style={{ gap: 3 }}>
                          <Badge tone={meta.tone}>{meta.label}</Badge>
                          <small className="muted clamp2" title={acc.statusMessage || acc.lastError}>
                            {acc.statusMessage || acc.lastError || '点击「打开登录」完成网页登录'}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="stack" style={{ gap: 5 }}>
                          <div className="row wrap" style={{ gap: 8 }}>
                            <span className="mp-stat-pill ok">成功 {acc.todaySuccess || 0}</span>
                            <span className="mp-stat-pill fail">失败 {acc.todayFailed || 0}</span>
                            <span className="mp-stat-pill">均时 {acc.avgLatencyMs ? `${(acc.avgLatencyMs / 1000).toFixed(1)}s` : '--'}</span>
                          </div>
                          <div className="row" style={{ gap: 8, fontSize: 12 }}>
                            <small className="muted">本分钟 <strong>{acc.minuteUsed || 0}/{acc.quotaPerMinute || 30}</strong></small>
                            <small className="muted">· 今日 <strong>{acc.todayUsed || 0}/{acc.quotaPerDay || 1000}</strong></small>
                            <span className="spacer" />
                            <small className="muted">余 {acc.remainingDay ?? Math.max(0, (acc.quotaPerDay || 1000) - (acc.todayUsed || 0))}</small>
                          </div>
                          <div className="mp-quota-bar" title={`今日已用 ${dayPct}% · 本分钟已用 ${minPct}%`}>
                            <div className="mp-quota-fill" style={{ width: `${Math.max(dayPct, minPct > 80 ? minPct : 0)}%` }} />
                          </div>
                        </div>
                      </td>
                      <td>
                        <label className="mp-switch compact">
                          <input
                            type="checkbox"
                            checked={acc.enabled !== false}
                            onChange={e => handleToggleAccount(acc, e.target.checked)}
                          />
                          <span className="mp-switch-text"><span>{acc.enabled !== false ? '开启' : '停用'}</span></span>
                        </label>
                      </td>
                      <td>
                        <div className="row nowrap" style={{ gap: 6, justifyContent: 'flex-end' }}>
                          <Button variant="small primary" icon="globe" disabled={isBusy} onClick={() => handleOpenLogin(acc)}>
                            打开登录
                          </Button>
                          <Button variant="small" icon="eye" disabled={isBusy} title="把后台运行的 Muse 会话窗口切到前台查看收发状态" onClick={() => handleShowWindow(acc)}>
                            查看窗口
                          </Button>
                          <Button variant="small" icon="refresh" disabled={isBusy} onClick={() => handleTest(acc)}>
                            {isBusy ? '检测中…' : '测试'}
                          </Button>
                          <Button variant="small ghost" icon="edit" onClick={() => setEditModal({ mode: 'edit', account: acc })}>
                            编辑
                          </Button>
                          <Button variant="small ghost" icon="trash" onClick={() => handleDelete(acc)}>
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* V8.1.87: Muse MCP 自主操控服务卡片（类似 Muse多容器浏览器「AI 主动调工具操控浏览器」+ 零本地数据硬隔离 + 自动派单闭环） */}
      <Card
        title="🔌 Muse MCP 自主操控服务（让 Muse 主动调工具操控浏览器）"
        description="开启后本软件提供 18 个安全 Facebook 浏览器 MCP 工具（严禁读写本地电脑任何文件、Cookie 或密码），既可在 Muse 对话框里直接对话指挥，也可在自动改帖/发帖遇阻时由软件自动向 Muse 派单闭环完成。"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Badge tone={mcp.running ? (mcp.tunnel?.status === 'connected' ? 'green' : mcp.tunnel?.status === 'starting' ? 'blue' : 'orange') : ''}>
              {mcp.running
                ? (mcp.tunnel?.status === 'connected'
                  ? '● 已连接 · Muse 可直连操控'
                  : mcp.tunnel?.status === 'starting'
                    ? '◌ 正在建立公网通道…'
                    : mcp.tunnel?.status === 'local_only'
                      ? '● 本机监听中 (127.0.0.1)'
                      : '⚠ 通道未就绪')
                : '○ 未开启'}
            </Badge>
            <Button variant="small" icon="copy" onClick={handleCopyMcpSop}>
              复制 Muse 工作规范 (SOP)
            </Button>
            {mcp.running ? (
              <Button variant="small ghost" disabled={mcpBusy} onClick={handleStopMcp}>
                {mcpBusy ? '停止中…' : '关闭 MCP 服务'}
              </Button>
            ) : (
              <Button variant="small primary" icon="play" disabled={mcpBusy} onClick={() => handleStartMcp()}>
                {mcpBusy ? '启动中…' : '开启 Muse MCP 服务'}
              </Button>
            )}
          </div>
        }
      >
        <div className="stack" style={{ gap: 12 }}>
          <div className="mp-mcp-grid">
            <div className={`mp-mcp-box ${mcp.tunnel?.status === 'connected' ? 'green' : ''}`}>
              <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <strong>1. MCP 接入地址与公网通道</strong>
                <span className="spacer" />
                <Badge tone={mcp.hasCloudflared ? 'green' : 'orange'}>
                  {mcp.hasCloudflared ? '✓ 已检测到 cloudflared' : '未检测到 cloudflared'}
                </Badge>
              </div>
              <div className="row wrap" style={{ gap: 8 }}>
                <select
                  value={tunnelModeDraft}
                  onChange={e => setTunnelModeDraft(e.target.value)}
                  style={{ flex: 1, minWidth: 210 }}
                >
                  <option value="quick">临时免费公网通道（Cloudflare 零配置，推荐）</option>
                  <option value="named">固定域名通道（填 Cloudflare Tunnel Token）</option>
                  <option value="local">仅本机监听（127.0.0.1，配合自建隧道）</option>
                </select>
                {!mcp.hasCloudflared && tunnelModeDraft !== 'local' && (
                  <Button variant="small primary" disabled={mcpBusy} onClick={handleDownloadCloudflared}>
                    {mcpBusy ? '下载中…' : '一键安装 cloudflared'}
                  </Button>
                )}
                {mcp.running && (
                  <Button variant="small" disabled={mcpBusy} onClick={() => handleStartMcp(tunnelModeDraft)}>
                    应用/重连
                  </Button>
                )}
              </div>

              {tunnelModeDraft === 'named' && (
                <div className="stack" style={{ gap: 6 }}>
                  <input
                    value={fixedUrlDraft}
                    onChange={e => setFixedUrlDraft(e.target.value)}
                    placeholder="你的固定域名（例如 https://mcp.yourdomain.com）"
                  />
                  <div className="row" style={{ gap: 6 }}>
                    <input
                      type="password"
                      value={tunnelTokenDraft}
                      onChange={e => setTunnelTokenDraft(e.target.value)}
                      placeholder={mcp.hasTunnelToken ? '已保存加密 Tunnel Token（输入新值覆盖）' : '粘贴 Cloudflare Tunnel Token'}
                      style={{ flex: 1 }}
                    />
                    <Button variant="small" disabled={mcpBusy} onClick={handleSaveTunnelToken}>保存 Token</Button>
                  </div>
                </div>
              )}

              <div className="mp-mcp-code">
                <span>{mcp.publicMcpUrl || mcp.localMcpUrl || '点击右上角「开启 Muse MCP 服务」自动生成专属地址'}</span>
                <Button variant="small" icon="copy" disabled={!mcp.publicMcpUrl && !mcp.localMcpUrl} onClick={handleCopyMcpUrl}>复制地址</Button>
                {mcp.running && tunnelModeDraft === 'quick' && (
                  <Button
                    variant="small ghost"
                    icon="refresh"
                    disabled={mcpBusy || mcpRefreshingTunnel}
                    title="立刻重启 Cloudflare 临时通道并分配一个全新的公网地址"
                    onClick={handleRefreshMcpTunnel}
                  >
                    {mcpRefreshingTunnel ? '换址中…' : '刷新临时地址'}
                  </Button>
                )}
              </div>
              {mcp.tunnel?.error && (
                <small style={{ color: '#b91c1c' }}>⚠ {mcp.tunnel.error}</small>
              )}
              <small className="muted">
                本机地址：{mcp.localMcpUrl || '未启动'} · 已连会话 {mcp.activeMcpSessions || 0} · 活跃浏览器 {mcp.openedBrowsers || 0}
              </small>
            </div>

            <div className="mp-mcp-box">
              <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <strong>2. 访问密钥（Bearer Token）与自动闭环</strong>
                <span className="spacer" />
                <Badge tone="blue">🔒 零本地数据隔离</Badge>
              </div>

              <div className="mp-mcp-code">
                <span>{showMcpToken && mcpToken ? mcpToken : (mcp.tokenPreview || 'nxmcp_****************')}</span>
                <Button
                  variant="small ghost"
                  onClick={async () => {
                    if (!showMcpToken) await ensureMcpTokenLoaded();
                    setShowMcpToken(v => !v);
                  }}
                >
                  {showMcpToken ? '隐藏' : '显示'}
                </Button>
                <Button variant="small" icon="copy" onClick={handleCopyMcpToken}>复制密钥</Button>
                <Button variant="small ghost" disabled={mcpBusy} onClick={handleRegenMcpToken}>刷新</Button>
              </div>

              <label className="check" style={{ marginTop: 2 }}>
                <input
                  type="checkbox"
                  checked={snap.mcpAutoMission === true}
                  onChange={e => savePoolConfig(
                    { mcpAutoMission: e.target.checked },
                    e.target.checked ? '已开启自动任务 MCP 自主闭环模式' : '已切换为内置极速引擎模式'
                  )}
                />
                <span>
                  <strong>✅ 我已在 Muse 网页里绑定了本软件 MCP（开启自动派单闭环）</strong>
                </span>
              </label>
              <small className="muted">
                勾选后，自动改帖/发帖遇阻时，软件在已连好的热对话里向 Muse 下达 1 条高层任务，由 Muse 主动连续调 MCP 工具看图、点击、改文案并保存；14 秒未触发工具自动秒切内置极速引擎。
              </small>
            </div>
          </div>

          {/* V8.1.88: 一键复制给 Muse 的接入 / 换密配置指令（更换密钥或刷新临时地址后直接复制发给 Muse 即可秒配！） */}
          <div className={`mp-mcp-prompt-box ${mcpCredsNotice ? 'highlight' : ''}`}>
            {mcpCredsNotice && (
              <div className="mp-mcp-creds-alert">
                <span>🔔</span>
                <div>{mcpCredsNotice}</div>
              </div>
            )}
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <div className="stack" style={{ gap: 2 }}>
                <strong>3. 一键发给 Muse 接入 / 更换密钥的配置指令（含最新地址 + 密钥 + 安全规范）</strong>
                <small className="muted">
                  首次绑定、刷新临时公网地址或更换访问密钥后，直接点右侧蓝色按钮复制整段指令发给 Muse 对话框，Muse 会自动识别 Bearer 鉴权方式并完成接入或更新。
                </small>
              </div>
              <span className="spacer" />
              <div className="row wrap" style={{ gap: 6 }}>
                <Button
                  variant="small primary"
                  icon="copy"
                  disabled={!mcp.running}
                  onClick={() => handleCopyConnectPrompt(Boolean(mcpCredsNotice))}
                >
                  {mcpCredsNotice ? '一键复制最新换密/换址指令' : '一键复制 Muse 配置指令'}
                </Button>
                <Button
                  variant="small ghost"
                  onClick={async () => {
                    if (!showConnectPrompt) await ensureMcpTokenLoaded();
                    setShowConnectPrompt(v => !v);
                  }}
                >
                  {showConnectPrompt ? '收起预览' : '预览指令'}
                </Button>
              </div>
            </div>
            {showConnectPrompt && (
              <pre className="mp-mcp-prompt-pre">{[
                mcpCredsNotice
                  ? '我刚刚刷新了「Nexora Studio Facebook 浏览器操控 MCP 服务」的接入地址 / 访问密钥，请立刻帮我更新配置并调用 health_check 验证连通性：'
                  : '请帮我接入「Nexora Studio Facebook 浏览器操控 MCP 服务」，并立刻调用 health_check 验证连通性：',
                '',
                '1. 服务用途：仅操控我本机 Nexora Studio 里已登录的 Facebook 浏览器（发帖排障、自动改帖、采集赞评转播、小组待审核帖批准）；服务端已硬隔离，严禁也无法读取我电脑任何本地文件、Cookie 或账号密码。',
                `2. MCP 接入地址（Streamable HTTP）：${mcp.publicMcpUrl || mcp.localMcpUrl || '（请先开启 MCP 服务）'}`,
                '3. 密钥传递方式：放到 HTTP 请求头 Authorization: Bearer <密钥>（如需要安全表单录入，请直接给我安全录入入口，我填入下方密钥）：',
                `   Bearer 访问密钥：${showMcpToken && mcpToken ? mcpToken : (mcp.tokenPreview || '（点击上方「一键复制」会自动带入真实密钥）')}`,
                '4. 接入后默认遵守：主动连续调用工具完成编辑保存并核验、填正文统一传 text="[[TARGET_TEXT]]"、严禁碰评论框/删除/速推、用完立刻 close_fb_browser。',
              ].join('\n')}</pre>
            )}
          </div>

          <div className="mp-mcp-tools">
            {[
              'edit_fb_post_by_link 一步改帖',
              'inspect_fb_page 仅扫激活弹窗',
              'screenshot_fb_page 实时截图',
              'click_fb_element 红线安全点击',
              'type_fb_caption 防误填评论框',
              'switch_fb_page_identity 核验专页身份',
              'approve_group_pending_post 小组过帖+预批作者',
              'browse_fb_naturally 真人自然浏览',
              'collect_fb_record_metrics 采赞评转播',
              'close_fb_browser 用完即关保Cookie',
            ].map(tag => (
              <span key={tag} className="mp-mcp-tool-pill">{tag}</span>
            ))}
          </div>
        </div>
      </Card>

      {/* V8.1.84 / V8.1.88: Muse AI 与发帖/改帖浏览器秒级精细操作时间轴 */}
      <Card
        title={`📋 Muse AI 调用与浏览器操控日志（共 ${allCallLogs.length} 条）`}
        description="按秒实时记录发帖、改帖、Muse 决策与 MCP 工具每一步操作（哪一秒点了哪个编号按钮、坐标位置、填入多少字、耗时与失败原因/解决办法，已脱敏）。"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="segmented">
              {[
                ['all', `全部 (${allCallLogs.length})`],
                ['ops', `发帖与操控步骤 (${allCallLogs.filter(x => BROWSER_OPS_ACTIONS.has(x.action)).length})`],
                ['mcp', `MCP 工具 (${allCallLogs.filter(x => x.provider === 'muse-mcp' || String(x.action || '').startsWith('mcp_')).length})`],
                ['ai', `AI 决策/测试 (${allCallLogs.filter(x => ['ask', 'test', 'growth', 'error'].includes(x.action)).length})`],
                ['ok', `成功 (${allCallLogs.filter(x => x.ok).length})`],
                ['fail', `失败 (${allCallLogs.filter(x => !x.ok).length})`],
              ].map(([key, label]) => (
                <button key={key} type="button" className={logFilter === key ? 'active' : ''} onClick={() => setLogFilter(key)}>{label}</button>
              ))}
            </div>
            <input
              style={{ width: 175 }}
              value={logSearch}
              onChange={e => setLogSearch(e.target.value)}
              placeholder="搜 FB 账号 / 按钮 / 动作…"
            />
            {allCallLogs.length > 0 && (
              <Button variant="small ghost" icon="trash" onClick={handleClearLogs}>
                清空日志
              </Button>
            )}
          </div>
        }
      >
        {!filteredLogs.length ? (
          <Empty
            icon="spark"
            title={allCallLogs.length ? '当前筛选下暂无调用记录' : '还没有 AI 与浏览器操控日志'}
            description="点击上方账号行的「测试」验证连通性，或在「排帖 / 发布记录 / 自动改帖」执行一次发帖或改帖后，这里会按秒展示每一步点击了哪个按钮、坐标在哪、输入了什么以及耗时。"
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 108 }}>精确时间</th>
                  <th style={{ width: 144 }}>执行引擎 / 账号</th>
                  <th style={{ width: 205 }}>任务场景与目标</th>
                  <th>每一步具体操作（点什么 / 写什么 / 失败原因与解决办法）</th>
                  <th style={{ width: 126, textAlign: 'right' }}>结果 / 耗时</th>
                </tr>
              </thead>
              <tbody>
                {filteredLogs.map(log => {
                  const exp = explainCallLogForUser(log);
                  const tParts = formatLogParts(log.at);
                  const shortPath = log.pageUrl ? log.pageUrl.replace(/^https?:\/\/(?:www\.)?facebook\.com/i, '') : '';
                  const hasTech = Boolean((log.replyPreview && log.replyPreview !== log.summary) || log.diagnostic);
                  const providerLabel = log.provider === 'muse-mcp'
                    ? 'Muse MCP 工具'
                    : (log.provider === 'browser-step'
                      ? '实时浏览器时间轴'
                      : (log.provider === 'muse-pool' ? 'Muse 账号池' : log.provider));
                  return (
                    <tr key={log.id} className={!log.ok ? 'mp-log-row-fail' : ''}>
                      <td>
                        <div className="stack" style={{ gap: 1 }}>
                          <strong style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums', color: '#0f172a' }}>{tParts.time}</strong>
                          <small className="muted" style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>{tParts.date}</small>
                        </div>
                      </td>
                      <td>
                        <div className="stack" style={{ gap: 2 }}>
                          <strong style={{ fontSize: 12.5 }}>{log.accountName || 'Muse'}</strong>
                          <small className="muted">{providerLabel}</small>
                        </div>
                      </td>
                      <td>
                        <div className="stack" style={{ gap: 2 }}>
                          <span style={{ fontSize: 12.5, fontWeight: 500 }}>{log.purpose}</span>
                          {log.targetAccount && <small className="muted">FB 账号：{log.targetAccount}</small>}
                          {shortPath && <small className="muted clamp1" title={log.pageUrl}>{shortPath}</small>}
                        </div>
                      </td>
                      <td>
                        <div className="stack" style={{ gap: 4 }}>
                          {log.ok ? (
                            <div className="mp-log-what">
                              <strong>操作：</strong>{exp.whatDid}
                            </div>
                          ) : (
                            <>
                              <div className="mp-log-cause">
                                <strong>失败原因：</strong>{exp.cause}
                              </div>
                              {exp.solution && (
                                <div className="mp-log-solution">
                                  <span>💡</span>
                                  <div><strong>解决办法：</strong>{exp.solution}</div>
                                </div>
                              )}
                            </>
                          )}
                          {hasTech && (
                            <details className="mp-log-tech">
                              <summary>查看技术详情</summary>
                              {log.replyPreview && log.replyPreview !== log.summary && (
                                <div className="mp-log-diag">原始回复：{log.replyPreview}</div>
                              )}
                              {log.diagnostic && (
                                <div className="mp-log-diag">诊断参数：{log.diagnostic}</div>
                              )}
                            </details>
                          )}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="stack" style={{ gap: 3, alignItems: 'flex-end' }}>
                          <Badge tone={exp.tone}>{exp.badge}</Badge>
                          <small className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {log.latencyMs > 0 ? `${(log.latencyMs / 1000).toFixed(1)}s` : '实时'}
                          </small>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Note>
        使用提示：第 1 步点「添加 Muse 账号」并在弹出的独立窗口中登录你的 Muse 账号 → 第 2 步关掉窗口转入后台 → 第 3 步先点一次「测试」确认回复秒回，并打开上方蓝色卡片里的「总开关」。以后每次改帖、发帖排障或使用「AI 内容增长作战室」时，软件都会自动调用已就绪的 Muse 账号，并在上方日志表实时展示每一步操作与成败。
      </Note>

      {editModal && (
        <MuseAccountModal
          account={editModal.mode === 'edit' ? editModal.account : null}
          nextIndex={accounts.length + 1}
          onClose={() => setEditModal(null)}
        />
      )}
    </div>
  );
}
