import React, { useEffect, useMemo, useState } from 'react';
import {
  useMuse,
  SectionHead,
  Card,
  Button,
  Badge,
  Note,
  Empty,
  Icon,
  Avatar,
} from './ui.jsx';
import { displayDateTime } from './time.mjs';

const PAGE_CREATE_HEADERS_TEXT = [
  '所属账号',
  '专页名称',
  '专页类别',
  '专页简介（可选）',
  '头像链接（Google Drive，可选）',
  '封面链接（Google Drive，可选）',
  '专页ID（自动回填）',
  '专页链接（自动回填）',
  '归属账号（自动回填）',
  '建页状态（自动回填）',
].join('\t');

const AUTO_POST_HEADERS_TEXT = [
  '目标专页',
  '视频链接（Google Drive）',
  '封面链接（Reels可选）',
  '引导语（可选）',
  '中文参考（不发布）',
  '发布模式（默认Reels）',
  'AI标签（默认开）',
  '发布时间（留空自动排）',
  '分组（可选）',
  '备注（可选）',
  '执行账号（自动回填）',
  '发布状态（自动回填）',
  '帖文链接（自动回填）',
].join('\t');

function statusMeta(status) {
  switch (status) {
    case 'succeeded': return { label: '已创建', tone: 'green' };
    case 'posted': return { label: '已发布', tone: 'green' };
    case 'running': return { label: '创建中', tone: 'blue' };
    case 'scheduled': return { label: '已排帖', tone: 'blue' };
    case 'queued': return { label: '排队中', tone: '' };
    case 'waiting_page': return { label: '等待建专页', tone: 'orange' };
    case 'needs_review': return { label: '待核查链接', tone: 'orange' };
    case 'paused': return { label: '已暂停', tone: 'orange' };
    case 'failed': return { label: '失败', tone: 'red' };
    case 'canceled': return { label: '已取消', tone: '' };
    default: return { label: status || '未知', tone: '' };
  }
}

function writebackMeta(wb, hasSheet = true) {
  if (!hasSheet) return { label: '无需回填表格', tone: '' };
  if (wb === 'done') return { label: '已回填表格', tone: 'green' };
  if (wb === 'pending') return { label: '排队回填中', tone: 'orange' };
  if (wb === 'failed') return { label: '回填待重试', tone: 'red' };
  return { label: '未回填', tone: '' };
}

const BAD_ACCOUNT_STATUS = ['account_restricted', 'disabled', 'banned'];

// ① 一步批量建专页：粘贴专页名字（每行一个），自动分给多个母号排队建，不用先填表格。
function QuickCreateCard({ state, auto, call, notify }) {
  const [names, setNames] = useState('');
  const [category, setCategory] = useState('');
  const [bio, setBio] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [coverUrl, setCoverUrl] = useState('');
  const [tag, setTag] = useState('');
  const [picked, setPicked] = useState(null); // null = 自动使用全部可用账号
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const usable = (state.accounts || []).filter(a => a.cooldown !== true && !BAD_ACCOUNT_STATUS.includes(String(a.status || '')));
  const selectedIds = picked ?? usable.map(a => a.id);
  const nameList = names.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const daily = auto.settings?.pageCreateDailyLimitPerAccount || 2;
  const estDays = nameList.length && selectedIds.length ? Math.ceil(nameList.length / selectedIds.length / daily) : 0;
  const toggle = id => setPicked(prev => {
    const base = prev ?? usable.map(a => a.id);
    return base.includes(id) ? base.filter(x => x !== id) : [...base, id];
  });
  const submit = async () => {
    setBusy(true);
    try {
      const res = await call('sheet-auto:quick-create', { names: nameList, accountIds: picked ?? [], category, bio, avatarUrl, coverUrl, batchTag: tag });
      const skip = res.skipped?.length ? `，${res.skipped.length} 个已存在/重复已跳过` : '';
      notify(`已加入 ${res.added} 个专页到建页队列（批次：${res.batchTag}）${skip}；预计约 ${res.estimateDays} 天建完`);
      setNames('');
    } catch (e) { notify(e.message || '加入建页队列失败', 'error'); }
    finally { setBusy(false); }
  };
  return (
    <Card title="① 批量建专页：粘贴名字就行" description="每行一个专页名称，软件自动平均分给你勾选的母号，按「每号每天上限 + 冷却间隔」排队建；建好自动入库并绑定该母号权限。">
      <div className="stack" style={{ gap: 12 }}>
        <textarea className="input sa-textarea" rows={6} placeholder={'每行一个专页名称，例如：\nMorning Light Studio\nDaily Short Clips\nSunny Reels Hub'} value={names} onChange={e => setNames(e.target.value)} />
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong style={{ fontSize: 12 }}>使用这些母号建页：</strong>
          <Button variant="small ghost" onClick={() => setPicked(null)}>全部可用（{usable.length}）</Button>
          <Button variant="small ghost" onClick={() => setPicked([])}>清空</Button>
        </div>
        <div className="sa-chip-list">
          {usable.length === 0 && <span className="muted">还没有可用账号，请先到「账号管理」登录。</span>}
          {usable.map(a => (
            <label key={a.id} className={`sa-chip ${selectedIds.includes(a.id) ? 'on' : ''}`}>
              <input type="checkbox" checked={selectedIds.includes(a.id)} onChange={() => toggle(a.id)} />
              <span>{a.name || a.email || a.id}</span>
            </label>
          ))}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          <Button variant="small ghost" onClick={() => setMore(v => !v)}>{more ? '收起可选资料' : '展开可选资料（类别 / 简介 / 头像 / 封面 / 批次名）'}</Button>
        </div>
        {more && (
          <div className="sa-policy-grid">
            <label className="field"><span>专页类别（留空=数字创作者）</span><input value={category} onChange={e => setCategory(e.target.value)} placeholder="数字创作者" /></label>
            <label className="field"><span>批次名（方便按批次对比效果）</span><input value={tag} onChange={e => setTag(e.target.value)} placeholder="例如 12月测试批" /></label>
            <label className="field"><span>头像链接（Google Drive，可选，所有专页共用）</span><input value={avatarUrl} onChange={e => setAvatarUrl(e.target.value)} placeholder="https://drive.google.com/file/d/..." /></label>
            <label className="field"><span>封面链接（Google Drive，可选）</span><input value={coverUrl} onChange={e => setCoverUrl(e.target.value)} placeholder="https://drive.google.com/file/d/..." /></label>
            <label className="field" style={{ gridColumn: '1 / -1' }}><span>简介（可选）</span><input value={bio} onChange={e => setBio(e.target.value)} placeholder="一句话介绍" /></label>
          </div>
        )}
        <div className="row wrap" style={{ justifyContent: 'space-between', gap: 10 }}>
          <small className="muted">
            {nameList.length ? `共 ${nameList.length} 个专页 · ${selectedIds.length} 个母号 · 每号每天最多建 ${daily} 个 → 预计约 ${estDays} 天建完（建页过快容易被 Facebook 限制，宁慢勿快）` : '输入名称后这里会显示预计耗时'}
          </small>
          <Button variant="primary" icon="plus" disabled={busy || !nameList.length || !selectedIds.length} onClick={submit}>{busy ? '加入中…' : `加入建页队列（${nameList.length}）`}</Button>
        </div>
      </div>
    </Card>
  );
}

// ② 批量铺帖：指定一个 Drive 文件夹 + 勾选多个专页（含还在建的）→ 自动把视频分发下去，不用进每个专页排帖。
function FleetCard({ state, auto, call, notify, confirm, navigate }) {
  const [folderUrl, setFolderUrl] = useState('');
  const [mode, setMode] = useState('split');
  const [perPage, setPerPage] = useState(3);
  const [stagger, setStagger] = useState(3);
  const [delay, setDelay] = useState(5);
  const [caption, setCaption] = useState('');
  const [publishMode, setPublishMode] = useState('reels');
  const [aiLabel, setAiLabel] = useState(true);
  const [picked, setPicked] = useState([]);
  const [search, setSearch] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState('');

  const targets = useMemo(() => {
    const list = [];
    const names = new Set();
    for (const p of state.pages || []) {
      const bound = (state.bindings || []).find(b => String(b.page) === p.id);
      const acc = bound ? (state.accounts || []).find(a => a.id === bound.account) : null;
      list.push({ key: 'p:' + p.id, name: p.name, pageId: p.id, pending: false, entity: p, accountName: acc ? (acc.name || acc.email || acc.id) : '', tag: p.batchTag || '' });
      names.add(String(p.name || '').trim().toLowerCase());
    }
    for (const j of auto.pageCreateJobs || []) {
      if (['canceled', 'succeeded'].includes(j.status)) continue;
      const low = String(j.name || '').trim().toLowerCase();
      if (!low || names.has(low)) continue;
      names.add(low);
      list.push({ key: 'n:' + low, name: j.name, pageId: '', pending: true, entity: { name: j.name }, accountName: j.accountLabel || '', tag: j.batchTag || '' });
    }
    return list;
  }, [state.pages, state.bindings, state.accounts, auto.pageCreateJobs]);

  const tags = useMemo(() => [...new Set(targets.map(t => t.tag).filter(Boolean))], [targets]);
  const q = search.trim().toLowerCase();
  const shown = targets.filter(t => !q || t.name.toLowerCase().includes(q) || t.accountName.toLowerCase().includes(q));
  const toggle = key => { setPreview(null); setPicked(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key]); };
  const selectedTargets = targets.filter(t => picked.includes(t.key));
  const payload = () => ({
    folderUrl, mode, perPage: Number(perPage) || 0, staggerMinutes: Number(stagger) || 0, startDelayMinutes: Number(delay) || 0,
    caption, publishMode, fbAiLabel: aiLabel,
    targets: selectedTargets.map(t => t.pageId ? { pageId: t.pageId } : { pendingName: t.name }),
  });

  const doPreview = async () => {
    setBusy('preview');
    try { setPreview(await call('sheet-auto:fleet-preview', payload())); }
    catch (e) { setPreview(null); notify(e.message || '预览失败', 'error'); }
    finally { setBusy(''); }
  };
  const doLaunch = async () => {
    const ok = await confirm(`确认把文件夹里的视频分发到 ${selectedTargets.length} 个专页（共约 ${preview?.total ?? '?'} 条）并自动定时发布吗？\n\n软件会自动找到每个专页对应有权限的账号；还没建好的专页会等建好后自动接着发。`, { confirmLabel: '确认铺帖' });
    if (!ok) return;
    setBusy('launch');
    try {
      const res = await call('sheet-auto:fleet-launch', payload());
      notify(`已创建 ${res.created} 条铺帖任务（${res.pages} 个专页）${res.duplicates ? `，${res.duplicates} 条重复已拦截` : ''}`);
      setPreview(null);
    } catch (e) { notify(e.message || '批量铺帖失败', 'error'); }
    finally { setBusy(''); }
  };

  return (
    <Card title="② 批量铺帖：指定文件夹 → 多个专页一次排完" description="粘贴放视频的 Google Drive 文件夹，勾选要发的专页（包括还在排队建的），软件自动分配视频、自动找授权账号、自动错开时间发布；不需要进每个专页里一个个排。">
      <div className="stack" style={{ gap: 12 }}>
        <label className="field">
          <span>视频文件夹链接（需共享给服务账号邮箱，查看者即可）</span>
          <input value={folderUrl} onChange={e => { setFolderUrl(e.target.value); setPreview(null); }} placeholder="https://drive.google.com/drive/folders/xxxxxxxx" />
        </label>

        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong style={{ fontSize: 12 }}>选择专页（{picked.length}/{targets.length}）：</strong>
          <input className="input" style={{ maxWidth: 220 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索专页或母号" />
          <Button variant="small ghost" onClick={() => { setPreview(null); setPicked(shown.map(t => t.key)); }}>全选当前列表</Button>
          <Button variant="small ghost" onClick={() => { setPreview(null); setPicked(targets.filter(t => t.pending).map(t => t.key)); }}>只选还在建的</Button>
          {tags.map(tg => (
            <Button key={tg} variant="small ghost" onClick={() => { setPreview(null); setPicked(targets.filter(t => t.tag === tg).map(t => t.key)); }}>批次「{tg}」</Button>
          ))}
          <Button variant="small ghost" onClick={() => { setPreview(null); setPicked([]); }}>清空</Button>
        </div>
        <div className="sa-page-picker">
          {shown.length === 0 && <span className="muted">还没有专页。先在上面「批量建专页」添加，或到「专页管理」导入。</span>}
          {shown.map(t => (
            <label key={t.key} className={`sa-page-row ${picked.includes(t.key) ? 'on' : ''}`}>
              <input type="checkbox" checked={picked.includes(t.key)} onChange={() => toggle(t.key)} />
              <Avatar entity={t.entity} size={26} />
              <span className="sa-page-name">{t.name}</span>
              {t.pending && <Badge tone="orange">建页中，建好自动接着发</Badge>}
              {!t.pending && !t.accountName && <Badge tone="red">未绑定账号</Badge>}
              <small className="muted">{t.accountName ? `授权账号：${t.accountName}` : ''}{t.tag ? ` · ${t.tag}` : ''}</small>
            </label>
          ))}
        </div>

        <div className="sa-policy-grid">
          <label className="field">
            <span>分配方式</span>
            <select value={mode} onChange={e => { setMode(e.target.value); setPreview(null); }}>
              <option value="split">轮流分配：每个视频只发一次（铺量）</option>
              <option value="same">每个专页发同样的视频（对比各专页效果）</option>
            </select>
          </label>
          <label className="field"><span>每个专页发几条（0=全发完）</span><input type="number" min={0} max={200} value={perPage} onChange={e => { setPerPage(e.target.value); setPreview(null); }} /></label>
          <label className="field"><span>多久后开始（分钟）</span><input type="number" min={0} max={1440} value={delay} onChange={e => { setDelay(e.target.value); setPreview(null); }} /></label>
          <label className="field"><span>专页之间错开（分钟）</span><input type="number" min={0} max={240} value={stagger} onChange={e => { setStagger(e.target.value); setPreview(null); }} /></label>
        </div>
        <div className="row wrap" style={{ gap: 18, alignItems: 'center' }}>
          <label className="field" style={{ minWidth: 200 }}>
            <span>发布形式</span>
            <select value={publishMode} onChange={e => setPublishMode(e.target.value)}>
              <option value="reels">专页 Reels（推荐）</option>
              <option value="video">专页普通视频帖</option>
            </select>
          </label>
          <label className="sa-check-row"><input type="checkbox" checked={aiLabel} onChange={e => setAiLabel(e.target.checked)} /><span>开启 AI 标签</span></label>
          <label className="field" style={{ flex: 1, minWidth: 240 }}>
            <span>统一引导语（可选，留空=只发视频）</span>
            <input value={caption} onChange={e => setCaption(e.target.value)} placeholder="所有视频共用的一句话" />
          </label>
        </div>
        <small className="muted">同一专页的多条视频会按「配置中心 → 同一专页默认发布间隔」自动排开；专页之间按上面的“错开分钟”依次起步，不会同一秒一起发。</small>

        <div className="row wrap" style={{ gap: 8 }}>
          <Button icon="eye" disabled={!!busy || !folderUrl.trim() || !picked.length} onClick={doPreview}>{busy === 'preview' ? '读取文件夹…' : '预览分配结果'}</Button>
          <Button variant="primary" icon="play" disabled={!!busy || !preview || !preview.total} onClick={doLaunch}>{busy === 'launch' ? '创建中…' : `确认铺帖${preview ? `（${preview.total} 条）` : ''}`}</Button>
          <Button variant="ghost" icon="chart" onClick={() => navigate('analytics')}>去数据分析看各专页效果</Button>
        </div>

        {preview && (
          <div className="sa-preview">
            <div className="row wrap" style={{ gap: 8 }}>
              <Badge tone="blue">文件夹视频 {preview.totalFiles} 个</Badge>
              {preview.usedSkipped > 0 && <Badge>已用过自动跳过 {preview.usedSkipped} 个</Badge>}
              <Badge tone="green">本次分配 {preview.total} 条 → {preview.pages.length} 个专页</Badge>
            </div>
            {(preview.warnings || []).map((w, i) => <Note key={i} tone="warning">{w}</Note>)}
            <div className="sa-table-wrap">
              <table className="sa-table">
                <thead><tr><th>专页</th><th>授权账号</th><th>条数</th><th>首条开始时间</th><th>视频示例</th></tr></thead>
                <tbody>
                  {preview.pages.map(p => (
                    <tr key={p.key}>
                      <td><strong>{p.name}</strong>{p.pending && <> <Badge tone="orange">建页中</Badge></>}</td>
                      <td>{p.accountName || '—'}</td>
                      <td>{p.count}</td>
                      <td>{displayDateTime(p.startAt, state.settings?.timezone || 'Europe/Athens')}</td>
                      <td><small className="muted">{p.sample.join('、')}{p.count > p.sample.length ? '…' : ''}</small></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

export function SheetAutomationView({ query = '', navigate }) {
  const { state, call, run, notify, confirm } = useMuse();
  const auto = state.sheetAutomation || {
    settings: {},
    pageCreateJobs: [],
    autoPostItems: [],
    pausedAccounts: {},
    history: [],
  };
  const liveStatus = state.sheetAutomationStatus || null;
  const settings = auto.settings || {};
  const tz = state.settings?.timezone || 'Europe/Athens';

  const [tab, setTab] = useState('pageCreate');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    enabled: settings.enabled === true,
    pollIntervalMinutes: settings.pollIntervalMinutes ?? 5,
    pageCreateSheetUrl: settings.pageCreateSheetUrl || '',
    autoPostSheetUrl: settings.autoPostSheetUrl || '',
    pageCreateDailyLimitPerAccount: settings.pageCreateDailyLimitPerAccount ?? 2,
    pageCreateIntervalMinutes: settings.pageCreateIntervalMinutes ?? 30,
    defaultPostMode: settings.defaultPostMode || 'reels',
    defaultFbAiLabel: settings.defaultFbAiLabel !== false,
    autoBindCreatedPage: settings.autoBindCreatedPage !== false,
    autoWriteback: settings.autoWriteback !== false,
  });

  useEffect(() => {
    setForm({
      enabled: settings.enabled === true,
      pollIntervalMinutes: settings.pollIntervalMinutes ?? 5,
      pageCreateSheetUrl: settings.pageCreateSheetUrl || '',
      autoPostSheetUrl: settings.autoPostSheetUrl || '',
      pageCreateDailyLimitPerAccount: settings.pageCreateDailyLimitPerAccount ?? 2,
      pageCreateIntervalMinutes: settings.pageCreateIntervalMinutes ?? 30,
      defaultPostMode: settings.defaultPostMode || 'reels',
      defaultFbAiLabel: settings.defaultFbAiLabel !== false,
      autoBindCreatedPage: settings.autoBindCreatedPage !== false,
      autoWriteback: settings.autoWriteback !== false,
    });
  }, [
    settings.enabled,
    settings.pollIntervalMinutes,
    settings.pageCreateSheetUrl,
    settings.autoPostSheetUrl,
    settings.pageCreateDailyLimitPerAccount,
    settings.pageCreateIntervalMinutes,
    settings.defaultPostMode,
    settings.defaultFbAiLabel,
    settings.autoBindCreatedPage,
    settings.autoWriteback,
  ]);

  const counts = liveStatus?.counts || {
    pageCreateQueued: auto.pageCreateJobs.filter(j => j.status === 'queued').length,
    pageCreateRunning: auto.pageCreateJobs.filter(j => j.status === 'running').length,
    pageCreateSucceeded: auto.pageCreateJobs.filter(j => j.status === 'succeeded').length,
    pageCreateFailed: auto.pageCreateJobs.filter(j => j.status === 'failed' || j.status === 'paused').length,
    autoPostWaiting: auto.autoPostItems.filter(it => it.status === 'waiting_page' || it.status === 'queued').length,
    autoPostScheduled: auto.autoPostItems.filter(it => it.status === 'scheduled').length,
    autoPostPosted: auto.autoPostItems.filter(it => it.status === 'posted').length,
    autoPostAttention: auto.autoPostItems.filter(it => ['failed', 'paused', 'needs_review'].includes(it.status)).length,
    pendingWritebacks: auto.pageCreateJobs.filter(j => j.writebackStatus === 'pending').length + auto.autoPostItems.filter(it => it.writebackStatus === 'pending').length,
    pausedAccounts: Object.keys(auto.pausedAccounts || {}).length,
  };

  const q = String(query || '').trim().toLowerCase();
  const filteredPageJobs = useMemo(() => {
    const list = [...(auto.pageCreateJobs || [])].sort((a, b) => (b.sheetRow || 0) - (a.sheetRow || 0));
    if (!q) return list;
    return list.filter(j => [j.name, j.accountLabel, j.pageId, j.category, j.error].some(v => String(v || '').toLowerCase().includes(q)));
  }, [auto.pageCreateJobs, q]);

  const filteredPostItems = useMemo(() => {
    const list = [...(auto.autoPostItems || [])].sort((a, b) => (b.sheetRow || 0) - (a.sheetRow || 0));
    if (!q) return list;
    return list.filter(it => [it.targetPageQuery, it.pageName, it.accountName, it.caption, it.zh, it.link, it.error].some(v => String(v || '').toLowerCase().includes(q)));
  }, [auto.autoPostItems, q]);

  const pausedList = useMemo(() => Object.entries(auto.pausedAccounts || {}).map(([accountId, info]) => {
    const acc = (state.accounts || []).find(a => a.id === accountId);
    return { accountId, name: acc?.name || acc?.email || accountId, ...info };
  }), [auto.pausedAccounts, state.accounts]);

  const saveConfig = async (override = null) => {
    setBusy(true);
    try {
      const payload = override ? { ...form, ...override } : form;
      await run('sheet-auto:settings:save', { patch: payload }, override?.enabled !== undefined ? (payload.enabled ? '已开启表格定时全自动巡检' : '已关闭表格定时自动巡检') : '表格自动化配置已保存');
    } finally {
      setBusy(false);
    }
  };

  const handlePollNow = async () => {
    setBusy(true);
    try {
      // 若表单有未保存的链接改动，先自动保存再巡检
      await call('sheet-auto:settings:save', { patch: form });
      const res = await call('sheet-auto:poll', {});
      notify(res?.summary || '表格巡检已完成', res?.ok === false ? 'warn' : 'success');
    } catch (e) {
      notify(e.message || '表格巡检失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleFlushWritebacks = async () => {
    setBusy(true);
    try {
      const res = await call('sheet-auto:flush-writebacks', {});
      notify(res?.updatedRows ? `已回填 ${res.updatedRows} 行到 Google 表格` : '当前没有待回填的行', 'success');
    } catch (e) {
      notify(e.message || '回填表格失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadTemplate = async kind => {
    const res = await run('sheet-auto:template:save', { kind });
    if (res && !res.canceled && res.path) notify(`模板已保存到：${res.path}`);
  };

  const handleCopyHeaders = async (textToCopy, label) => {
    await run('clipboard:copy', { text: textToCopy }, `已复制「${label}」表头，可直接粘贴到 Google 表格第 1 行`);
  };

  const handleClearFinished = async () => {
    const ok = await confirm('确定清理已完成且已回填表格（或已取消）的历史队列行吗？清理不会删除任何已建专页、帖文库或发布记录。', { confirmLabel: '确认清理' });
    if (!ok) return;
    await run('sheet-auto:clear-finished', {}, '已清理已完成的历史队列行');
  };

  return (
    <div className="stack sheet-auto-page" style={{ gap: 18 }}>
      <SectionHead
        eyebrow="SHEET AUTOMATION · 表格全自动闭环"
        title="表格自动化（排队建专页 · 自动绑权限 · 读视频自动发帖）"
        description="按 Google 表格排队自动建 FB 专页、回填专页 ID/链接并自动记住母号管理权限；表 2 填入目标专页与 Google Drive 视频链接后，自动匹配授权账号定时发 Reels 并回填真实帖文链接。"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button
              icon={form.enabled ? 'pause' : 'play'}
              variant={form.enabled ? 'danger' : 'primary'}
              disabled={busy}
              onClick={() => saveConfig({ enabled: !form.enabled })}
            >
              {form.enabled ? '停止定时巡检' : '开启全自动巡检'}
            </Button>
            <Button icon="refresh" variant="primary" disabled={busy} onClick={handlePollNow}>
              {busy ? '巡检中…' : '立即巡检并执行'}
            </Button>
            {counts.pendingWritebacks > 0 && (
              <Button icon="upload" disabled={busy} onClick={handleFlushWritebacks}>
                立即回填表格（{counts.pendingWritebacks}）
              </Button>
            )}
            <Button icon="trash" variant="ghost" disabled={busy} onClick={handleClearFinished}>
              清理已完成
            </Button>
          </div>
        }
      />

      <Note tone="info">
        <strong>推荐流程：</strong>① 在「账号管理」把母号登录一次（Facebook 若要求真人验证，请在弹出的账号窗口里手动完成，软件最多等你 20 分钟并自动接着跑；登录状态保存在该账号独立浏览器里，以后不用重复登录。软件不会、也不能替你绕过验证）
        → ② 下面「批量建专页」粘贴名字 → ③「批量铺帖」选文件夹和专页 → 其余全自动。Google 表格是可选的备用入口。
      </Note>

      <QuickCreateCard state={state} auto={auto} call={call} notify={notify} />
      <FleetCard state={state} auto={auto} call={call} notify={notify} confirm={confirm} navigate={navigate} />

      {/* KPI 状态概览 */}
      <div className="sa-kpi-grid">
        <div className="sa-kpi-card">
          <small>自动巡检状态</small>
          <div className="row" style={{ gap: 8, alignItems: 'center' }}>
            <Badge tone={settings.enabled ? 'green' : ''}>{settings.enabled ? `运行中 · 每 ${settings.pollIntervalMinutes || 5} 分钟` : '未开启自动巡检'}</Badge>
          </div>
          <span className="muted">
            {settings.lastPollAt ? `上次巡检：${displayDateTime(settings.lastPollAt, tz)}` : '尚未执行巡检'}
          </span>
        </div>
        <div className="sa-kpi-card">
          <small>表 1 · 排队建专页</small>
          <strong>{counts.pageCreateSucceeded} <small className="muted">已建成</small></strong>
          <span className="muted">排队 {counts.pageCreateQueued} · 创建中 {counts.pageCreateRunning}{counts.pageCreateFailed ? ` · 异常/暂停 ${counts.pageCreateFailed}` : ''}</span>
        </div>
        <div className="sa-kpi-card">
          <small>表 2 · 自动发帖（Reels）</small>
          <strong>{counts.autoPostPosted} <small className="muted">已发布</small></strong>
          <span className="muted">待建页/入队 {counts.autoPostWaiting} · 已排帖 {counts.autoPostScheduled}{counts.autoPostAttention ? ` · 需关注 ${counts.autoPostAttention}` : ''}</span>
        </div>
        <div className="sa-kpi-card">
          <small>表格排队回填</small>
          <strong>{counts.pendingWritebacks} <small className="muted">行待回填</small></strong>
          <span className="muted">{counts.pausedAccounts ? `⚠️ ${counts.pausedAccounts} 个母号因限频/验证已暂停` : '专页权限与帖文链接自动回写'}</span>
        </div>
      </div>

      {settings.lastPollSummary && (
        <Note tone={settings.lastError ? 'warning' : 'info'}>
          <strong>最近一次巡检结果：</strong>{settings.lastPollSummary}
          {settings.lastError ? `（错误：${settings.lastError}）` : ''}
        </Note>
      )}

      {pausedList.length > 0 && (
        <Card title="已自动暂停建页的账号（风控/验证保护）" description="为避免触发封号，遇到 Facebook「创建公共主页过多」或身份验证时，仅暂停该账号的建页队列，其他账号不受影响。">
          <div className="stack" style={{ gap: 8 }}>
            {pausedList.map(p => (
              <div key={p.accountId} className="sa-paused-row">
                <div className="stack" style={{ gap: 2 }}>
                  <strong>{p.name}</strong>
                  <small className="muted">{p.reason}（{displayDateTime(p.at, tz)}）</small>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <Button variant="small" icon="globe" onClick={() => run('accounts:open', { id: p.accountId })}>打开浏览器核对</Button>
                  <Button variant="small primary" icon="play" onClick={() => run('sheet-auto:resume-account', { accountId: p.accountId }, `已恢复「${p.name}」的建页队列`)}>确认已解决 · 恢复建页</Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* 两张标准工作表与防风控配置 */}
      <Card
        title="Google 表格连接与自动化策略"
        description="请把两张 Google 表格均以「编辑者」权限共享给配置中心里的 Google 服务账号邮箱，软件即可定时读取新行并自动回填专页 ID、专页链接、归属账号与真实 FB 帖文链接。"
        actions={
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="small ghost" icon="settings" onClick={() => navigate('config')}>去配置 Google 服务账号</Button>
            <Button variant="primary" icon="check" disabled={busy} onClick={() => saveConfig()}>保存配置</Button>
          </div>
        }
      >
        <div className="stack" style={{ gap: 16 }}>
          <div className="sa-sheet-block">
            <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
              <strong>表 1 · 排队建专页（Google 表格编辑链接）</strong>
              <div className="row wrap" style={{ gap: 6 }}>
                <Button variant="small" icon="download" onClick={() => handleDownloadTemplate('pageCreate')}>下载表 1 CSV 模板</Button>
                <Button variant="small ghost" icon="copy" onClick={() => handleCopyHeaders(PAGE_CREATE_HEADERS_TEXT, '表 1 · 排队建专页')}>复制表 1 表头</Button>
              </div>
            </div>
            <input
              type="url"
              className="input"
              placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=0"
              value={form.pageCreateSheetUrl}
              onChange={e => setForm(f => ({ ...f, pageCreateSheetUrl: e.target.value }))}
            />
            <small className="muted">
              必填列：<code>专页名称</code>（<code>所属账号</code>可留空，软件自动平均分给可用母号）；可选列：<code>专页类别</code>、<code>专页简介</code>、<code>头像链接</code>、<code>封面链接</code>（支持 Google Drive 链接）；建好自动回填：<code>专页ID</code>、<code>专页链接</code>、<code>归属账号</code>、<code>建页状态</code>，并自动把新专页入库绑定该母号权限。
            </small>
          </div>

          <div className="sa-sheet-block">
            <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
              <strong>表 2 · 自动发帖任务（Google 表格编辑链接）</strong>
              <div className="row wrap" style={{ gap: 6 }}>
                <Button variant="small" icon="download" onClick={() => handleDownloadTemplate('autoPost')}>下载表 2 CSV 模板</Button>
                <Button variant="small ghost" icon="copy" onClick={() => handleCopyHeaders(AUTO_POST_HEADERS_TEXT, '表 2 · 自动发帖任务')}>复制表 2 表头</Button>
              </div>
            </div>
            <input
              type="url"
              className="input"
              placeholder="https://docs.google.com/spreadsheets/d/.../edit#gid=123456"
              value={form.autoPostSheetUrl}
              onChange={e => setForm(f => ({ ...f, autoPostSheetUrl: e.target.value }))}
            />
            <small className="muted">
              必填列：<code>目标专页</code>（填专页名/ID/链接都行，软件自动识别对应权限账号）、<code>视频链接</code>（Google Drive）；可选列：<code>封面链接</code>、<code>引导语</code>、<code>中文参考</code>、<code>发布模式</code>（默认 Reels）、<code>AI标签</code>、<code>发布时间</code>（留空按安全间隔自动排队）；发布后自动回填：<code>执行账号</code>、<code>发布状态</code>、<code>帖文链接</code>。
            </small>
          </div>

          <div className="sa-policy-grid">
            <label className="field">
              <span>定时巡检间隔（分钟）</span>
              <input type="number" min={1} max={120} value={form.pollIntervalMinutes} onChange={e => setForm(f => ({ ...f, pollIntervalMinutes: Number(e.target.value) || 5 }))} />
              <small>默认每 5 分钟自动扫一次两张表格</small>
            </label>
            <label className="field">
              <span>单账号每日建页上限</span>
              <input type="number" min={1} max={10} value={form.pageCreateDailyLimitPerAccount} onChange={e => setForm(f => ({ ...f, pageCreateDailyLimitPerAccount: Number(e.target.value) || 2 }))} />
              <small>建议 1–2 个/天，防触发建页风控</small>
            </label>
            <label className="field">
              <span>同账号建页最小冷却（分钟）</span>
              <input type="number" min={5} max={360} value={form.pageCreateIntervalMinutes} onChange={e => setForm(f => ({ ...f, pageCreateIntervalMinutes: Number(e.target.value) || 30 }))} />
              <small>同一母号两次建页之间的安全间隔</small>
            </label>
            <label className="field">
              <span>表 2 默认视频发布模式</span>
              <select value={form.defaultPostMode} onChange={e => setForm(f => ({ ...f, defaultPostMode: e.target.value }))}>
                <option value="reels">专页 Reels（推荐，支持封面 + AI 标签）</option>
                <option value="video">专页普通视频帖</option>
              </select>
              <small>表格里填了「发布模式」列时以表格为准</small>
            </label>
          </div>

          <div className="row wrap" style={{ gap: 18 }}>
            <label className="sa-check-row">
              <input type="checkbox" checked={form.defaultFbAiLabel} onChange={e => setForm(f => ({ ...f, defaultFbAiLabel: e.target.checked }))} />
              <span>表 2 默认开启 Facebook「AI 标签」（表格单行可覆盖）</span>
            </label>
            <label className="sa-check-row">
              <input type="checkbox" checked={form.autoBindCreatedPage} onChange={e => setForm(f => ({ ...f, autoBindCreatedPage: e.target.checked }))} />
              <span>专页建好后自动入库并绑定对应母号权限</span>
            </label>
            <label className="sa-check-row">
              <input type="checkbox" checked={form.autoWriteback} onChange={e => setForm(f => ({ ...f, autoWriteback: e.target.checked }))} />
              <span>自动排队回填专页 ID、链接与发帖结果到 Google 表格</span>
            </label>
          </div>
        </div>
      </Card>

      {/* 队列与日志 */}
      <Card
        title="自动化执行队列与回填状态"
        actions={
          <div className="segmented">
            <button type="button" className={tab === 'pageCreate' ? 'active' : ''} onClick={() => setTab('pageCreate')}>
              排队建专页（{filteredPageJobs.length}）
            </button>
            <button type="button" className={tab === 'autoPost' ? 'active' : ''} onClick={() => setTab('autoPost')}>
              自动发帖队列（{filteredPostItems.length}）
            </button>
            <button type="button" className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
              运行日志（{(auto.history || []).length}）
            </button>
          </div>
        }
      >
        {tab === 'pageCreate' && (
          filteredPageJobs.length === 0
            ? <Empty icon="page" title="还没有排队建专页任务" description="填写上方「表 1 · 排队建专页」链接后，点「立即巡检并执行」或开启定时巡检，软件就会自动拉取新行并排队创建专页。" />
            : (
              <div className="sa-table-wrap">
                <table className="sa-table">
                  <thead>
                    <tr>
                      <th>行号</th>
                      <th>专页名称与资料</th>
                      <th>所属母号</th>
                      <th>状态</th>
                      <th>新专页 ID / 链接</th>
                      <th>表格回填</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPageJobs.map(j => {
                      const sm = statusMeta(j.status);
                      const wb = writebackMeta(j.writebackStatus, !!j.sheetUrl);
                      return (
                        <tr key={j.id}>
                          <td>{j.sheetUrl ? `第 ${j.sheetRow} 行` : (j.batchTag || '批量添加')}</td>
                          <td>
                            <div className="stack" style={{ gap: 2 }}>
                              <strong>{j.name || '（未填名称）'}</strong>
                              <small className="muted">
                                {j.category || '默认类别'}
                                {j.avatarUrl ? (j.avatarUploaded ? ' · ✅ 头像已传' : ' · 含头像') : ''}
                                {j.coverUrl ? (j.coverUploaded ? ' · ✅ 封面已传' : ' · 含封面') : ''}
                              </small>
                              {j.error && <small className="sa-err-text">{j.error}</small>}
                            </div>
                          </td>
                          <td>{j.accountLabel || j.accountId || '—'}</td>
                          <td><Badge tone={sm.tone}>{sm.label}</Badge></td>
                          <td>
                            {j.pageId ? (
                              <div className="stack" style={{ gap: 2 }}>
                                <code>{j.pageId}</code>
                                {j.pageUrl && (
                                  <button type="button" className="sa-link-btn" onClick={() => run('external:open', { url: j.pageUrl })}>
                                    打开专页主页
                                  </button>
                                )}
                              </div>
                            ) : <span className="muted">—</span>}
                          </td>
                          <td>
                            <div className="stack" style={{ gap: 2 }}>
                              <Badge tone={wb.tone}>{wb.label}</Badge>
                              {j.writebackError && <small className="sa-err-text">{j.writebackError}</small>}
                            </div>
                          </td>
                          <td>
                            <div className="row wrap" style={{ gap: 6 }}>
                              {['failed', 'paused', 'canceled'].includes(j.status) && (
                                <Button variant="small" icon="refresh" onClick={() => run('sheet-auto:retry', { kind: 'pageCreate', id: j.id }, '已重新加入建专页队列')}>重试</Button>
                              )}
                              {['queued', 'paused', 'failed'].includes(j.status) && (
                                <Button variant="small ghost" onClick={() => run('sheet-auto:cancel', { kind: 'pageCreate', id: j.id }, '已取消该建页行')}>取消</Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
        )}

        {tab === 'autoPost' && (
          filteredPostItems.length === 0
            ? <Empty icon="video" title="还没有自动发帖任务" description="在「表 2 · 自动发帖任务」填入目标专页和 Google Drive 视频链接后，软件会自动找到有权限的账号定时发布 Reels 并回填帖文链接。" />
            : (
              <div className="sa-table-wrap">
                <table className="sa-table">
                  <thead>
                    <tr>
                      <th>行号</th>
                      <th>目标专页 & 授权账号</th>
                      <th>视频内容与模式</th>
                      <th>状态</th>
                      <th>实际 FB 帖文链接</th>
                      <th>表格回填</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredPostItems.map(it => {
                      const sm = statusMeta(it.status);
                      const wb = writebackMeta(it.writebackStatus, !!it.sheetUrl);
                      return (
                        <tr key={it.id}>
                          <td>{it.sheetUrl ? `第 ${it.sheetRow} 行` : '批量铺帖'}</td>
                          <td>
                            <div className="stack" style={{ gap: 2 }}>
                              <strong>{it.pageName || it.targetPageQuery}</strong>
                              <small className="muted">授权账号：{it.accountName || (it.status === 'waiting_page' ? '待专页建完自动绑定' : '自动匹配')}</small>
                            </div>
                          </td>
                          <td>
                            <div className="stack" style={{ gap: 2 }}>
                              <div className="row wrap" style={{ gap: 4 }}>
                                <Badge tone="blue">{it.publishMode === 'video' ? '视频帖' : 'Reels'}</Badge>
                                {it.fbAiLabel && <Badge tone="green">AI 标签</Badge>}
                                {it.coverUrl && <Badge>含封面</Badge>}
                              </div>
                              <small className="muted">{(it.fileName || it.caption || it.zh || '无引导语视频帖').slice(0, 60)}</small>
                              {it.error && <small className="sa-err-text">{it.error}</small>}
                            </div>
                          </td>
                          <td><Badge tone={sm.tone}>{sm.label}</Badge></td>
                          <td>
                            {it.link ? (
                              <button type="button" className="sa-link-btn" onClick={() => run('external:open', { url: it.link })}>
                                打开已发布帖文
                              </button>
                            ) : <span className="muted">—</span>}
                          </td>
                          <td>
                            <div className="stack" style={{ gap: 2 }}>
                              <Badge tone={wb.tone}>{wb.label}</Badge>
                              {it.writebackError && <small className="sa-err-text">{it.writebackError}</small>}
                            </div>
                          </td>
                          <td>
                            <div className="row wrap" style={{ gap: 6 }}>
                              {['failed', 'paused', 'canceled'].includes(it.status) && (
                                <Button variant="small" icon="refresh" onClick={() => run('sheet-auto:retry', { kind: 'autoPost', id: it.id }, '已重新尝试自动排帖')}>重试</Button>
                              )}
                              {['waiting_page', 'queued', 'failed', 'paused'].includes(it.status) && (
                                <Button variant="small ghost" onClick={() => run('sheet-auto:cancel', { kind: 'autoPost', id: it.id }, '已取消该自动发帖行')}>取消</Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
        )}

        {tab === 'history' && (
          !(auto.history || []).length
            ? <Empty icon="logs" title="暂无自动化日志" description="执行巡检、自动建专页、自动排帖或表格回填后，详细记录会显示在这里。" />
            : (
              <div className="stack" style={{ gap: 6 }}>
                {(auto.history || []).map(item => (
                  <div key={item.id} className="sa-log-row">
                    <Badge tone={item.level === 'error' ? 'red' : item.level === 'warn' ? 'orange' : 'blue'}>{item.kind}</Badge>
                    <span className="sa-log-text">{item.text}</span>
                    <small className="muted">{displayDateTime(item.time, tz)}</small>
                  </div>
                ))}
              </div>
            )
        )}
      </Card>
    </div>
  );
}
