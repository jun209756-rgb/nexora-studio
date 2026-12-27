import React, { useEffect, useMemo, useState } from 'react';
import {
  useMuse, SectionHead, Card, Button, Badge, Note, Empty, Icon, Avatar, Media, Modal, postDisplayThumb, hasMaterial, DateTimePicker,
  selectablePublishMode, resolvePublishModeForView, publishModeLabel,
} from './ui.jsx';
import { displayDateTime } from './time.mjs';
import { summarizeBatch, buildReceiptRows, BUCKET_LABELS } from './batch-summary.mjs';

const BUCKET_TONE = { posted: 'green', running: 'blue', waiting: '', review: 'orange', failed: 'red', paused: 'orange', canceled: '' };
const norm = s => String(s || '').toLowerCase().replace(/^rs[-_ ]*/, '').replace(/[\s\-_·•|]+/g, '');
const TYPE_ORDER = ['reels', 'video', 'text_image', 'text', 'bg_text', 'local_composite'];
const typeOfPost = post => selectablePublishMode(resolvePublishModeForView(post));

// 页面名 ↔ 帖文分组 自动匹配：名称相同优先；否则唯一的“互相包含”才算。
function suggestGroup(page, groups) {
  const key = norm(page.name);
  if (!key) return '';
  const exact = groups.find(g => norm(g) === key);
  if (exact) return exact;
  const loose = groups.filter(g => { const k = norm(g); return k && (k.includes(key) || key.includes(k)); });
  return loose.length === 1 ? loose[0] : '';
}

function useBatchSummaries() {
  const { state } = useMuse();
  const conc = Math.max(1, Number(state.settings?.maxBrowsers) || 3);
  return useMemo(() => [...(state.batches || [])]
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))
    .map(b => ({ batch: b, sum: summarizeBatch(state.jobs, b.id, { concurrency: conc }) })), [state.batches, state.jobs, conc]);
}

// 帖文库顶部：有批次在跑/有需要处理的，一眼能看到进度，点进去看回执。
export function BatchBanner({ navigate }) {
  const items = useBatchSummaries().filter(x => x.sum.total > 0 && (!x.sum.done || x.sum.attention > 0)).slice(0, 2);
  if (!items.length) return null;
  return (
    <div className="bp-banner-stack">
      {items.map(({ batch, sum }) => (
        <div key={batch.id} className="bp-banner">
          <div className="bp-banner-main">
            <strong>{sum.done ? '✅' : '🚀'} 批量发帖「{batch.label}」</strong>
            <span className="muted">已发布 {sum.posted} / {sum.total}{sum.active ? ` · 还有 ${sum.active} 条在发` : ''}{sum.attention ? ` · ⚠️ ${sum.attention} 条需要你处理` : ''}</span>
          </div>
          <div className="bp-progress"><i style={{ width: `${sum.pct}%` }} /></div>
          <Button variant="small primary" onClick={() => navigate('batch-report')}>查看回执</Button>
        </div>
      ))}
    </div>
  );
}

export function BatchPostModal({ selectedIds = [], onClose, navigate }) {
  const { state, call, notify, confirm } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const [cfg, setCfg] = useState({});           // pageId -> {on, group, main, groups, per}
  const [search, setSearch] = useState('');
  const [openId, setOpenId] = useState('');     // 展开“选小组”的专页
  const [groupSearch, setGroupSearch] = useState('');
  const [topN, setTopN] = useState(5);
  const [delay, setDelay] = useState(3);
  const [timeMode, setTimeMode] = useState('delay');   // 'delay' 多久后开始 | 'fixed' 指定时间
  const [startAtISO, setStartAtISO] = useState('');
  const [seed, setSeed] = useState(() => Math.random().toString(36).slice(2, 10));
  const [randomPick, setRandomPick] = useState(true);
  const [typeSel, setTypeSel] = useState([]);          // 空 = 不限帖文类型
  const toggleType = t => { setPreview(null); setTypeSel(prev => prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]); };
  const [spreadMode, setSpreadMode] = useState('auto');
  const [windowHours, setWindowHours] = useState(8);
  const [perPostMinutes, setPerPostMinutes] = useState(3);
  const [label, setLabel] = useState('');
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderUrl, setFolderUrl] = useState('');
  const [folderGroup, setFolderGroup] = useState('');
  const [preview, setPreview] = useState(null);
  const [showAllRows, setShowAllRows] = useState(false);
  const [busy, setBusy] = useState('');

  // 只发“没发过、也没排过”的帖子（专页主页和小组都算已用）
  const used = useMemo(() => {
    const s = new Set();
    for (const r of state.records) if (r.post) s.add(r.post);
    for (const j of state.jobs) if (j.post && j.status !== 'canceled') s.add(j.post);
    return s;
  }, [state.records, state.jobs]);
  const freshCount = useMemo(() => {
    const m = new Map();
    for (const p of state.posts) {
      const g = String(p.group || '').trim();
      if (!g || used.has(p.id)) continue;
      if (!hasMaterial(p) && !String(p.foreign || '').trim()) continue;
      if (typeSel.length && !typeSel.includes(typeOfPost(p))) continue;
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  }, [state.posts, used, typeSel]);
  // 各类型还剩多少条“没发过、没排过”的帖子（用于类型按钮上的数字）
  const typeCounts = useMemo(() => {
    const m = {};
    for (const p of state.posts) {
      const g = String(p.group || '').trim();
      if (!g || used.has(p.id)) continue;
      if (!hasMaterial(p) && !String(p.foreign || '').trim()) continue;
      const t = typeOfPost(p);
      m[t] = (m[t] || 0) + 1;
    }
    return m;
  }, [state.posts, used]);
  const allGroups = useMemo(() => [...new Set(state.posts.map(p => String(p.group || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')), [state.posts]);

  const rows = useMemo(() => state.pages.map(page => {
    const accs = state.bindings.filter(b => String(b.page) === page.id).map(b => state.accounts.find(a => a.id === b.account)).filter(Boolean);
    const poolGroups = state.pools.filter(r => String(r.page) === page.id && r.enabled !== false)
      .map(r => state.groups.find(g => g.id === r.group)).filter(Boolean)
      .map(g => ({ id: g.id, name: g.name, members: Number(g.memberCount) || 0, posted: state.records.filter(rc => rc.page === page.id && rc.target === g.id).length }))
      .sort((a, b) => b.members - a.members);
    const myRecords = state.records.filter(r => r.page === page.id);
    const last = myRecords.map(r => Date.parse(r.published || '')).filter(Number.isFinite).sort((a, b) => b - a)[0];
    return {
      page, bound: accs.length > 0, accountNames: accs.map(a => a.name || a.email || a.id), poolGroups,
      suggested: suggestGroup(page, allGroups),
      posted: myRecords.length,
      pending: state.jobs.filter(j => j.page === page.id && ['armed', 'queued', 'waiting_interval', 'running', 'rechecking'].includes(j.status)).length,
      lastPublished: last ? new Date(last).toISOString() : '',
    };
  }), [state.pages, state.bindings, state.accounts, state.pools, state.groups, state.records, state.jobs, allGroups]);

  const get = r => ({ on: false, group: r.suggested, main: true, groups: [], per: 1, ...(cfg[r.page.id] || {}) });
  const patch = (id, p) => { setPreview(null); setCfg(prev => ({ ...prev, [id]: { ...(prev[id] || {}), ...p } })); };
  const q = search.trim().toLowerCase();
  const [rowLimit, setRowLimit] = useState(120);
  const shownAll = rows.filter(r => !q || r.page.name.toLowerCase().includes(q) || r.accountNames.join(' ').toLowerCase().includes(q) || String(r.page.batchTag || '').toLowerCase().includes(q));
  const shown = shownAll.slice(0, rowLimit);
  const selectedRows = rows.filter(r => get(r).on);
  const positionsOf = r => { const c = get(r); return (c.main ? 1 : 0) + c.groups.filter(id => r.poolGroups.some(g => g.id === id)).length; };
  const needOf = r => positionsOf(r) * Math.max(1, Number(get(r).per) || 1);
  const haveOf = r => freshCount.get(String(get(r).group || '').trim()) || 0;
  const totalPositions = selectedRows.reduce((n, r) => n + positionsOf(r), 0);
  const totalPosts = selectedRows.reduce((n, r) => n + Math.min(needOf(r), haveOf(r)), 0);
  const ready = selectedRows.some(r => positionsOf(r) > 0 && get(r).group && haveOf(r) > 0) && !(timeMode === 'fixed' && !startAtISO);

  const selectAllReady = () => { setPreview(null); setCfg(prev => { const n = { ...prev }; for (const r of shownAll) if (r.bound && r.suggested && (freshCount.get(r.suggested) || 0) > 0) n[r.page.id] = { ...(n[r.page.id] || {}), on: true }; return n; }); };
  const clearAll = () => { setPreview(null); setCfg(prev => { const n = {}; for (const [k, v] of Object.entries(prev)) n[k] = { ...v, on: false }; return n; }); };
  const bulkPositions = mode => {
    setPreview(null);
    setCfg(prev => {
      const n = { ...prev };
      for (const r of selectedRows) {
        const base = { ...(n[r.page.id] || {}) };
        const ids = r.poolGroups.map(g => g.id);
        if (mode === 'main') Object.assign(base, { main: true, groups: [] });
        else if (mode === 'all') Object.assign(base, { main: true, groups: ids });
        else if (mode === 'top') Object.assign(base, { main: true, groups: ids.slice(0, Math.max(0, Number(topN) || 0)) });
        else if (mode === 'groups') Object.assign(base, { main: false, groups: ids });
        n[r.page.id] = base;
      }
      return n;
    });
  };

  const payload = () => ({
    items: selectedRows.map(r => { const c = get(r); return { pageId: r.page.id, group: c.group, perPosition: Math.max(1, Number(c.per) || 1), positions: [...(c.main ? ['@page'] : []), ...c.groups.filter(id => r.poolGroups.some(g => g.id === id))] }; }),
    startDelayMinutes: Number(delay) || 0, spreadMode, windowHours: Number(windowHours) || 8,
    perPostMinutes: Number(perPostMinutes) || 3, label: label.trim(),
    seed, random: randomPick, postTypes: typeSel,
    ...(timeMode === 'fixed' && startAtISO ? { startAtISO } : {}),
  });
  const reroll = () => { setSeed(Math.random().toString(36).slice(2, 10)); setPreview(null); };
  const bindableShown = shownAll.filter(r => r.bound);
  const allShownOn = bindableShown.length > 0 && bindableShown.every(r => get(r).on);
  const toggleAllShown = on => { setPreview(null); setCfg(prev => { const n = { ...prev }; for (const r of bindableShown) n[r.page.id] = { ...(n[r.page.id] || {}), on }; return n; }); };
  const stepPer = (r, d) => patch(r.page.id, { per: Math.min(20, Math.max(1, (Number(get(r).per) || 1) + d)) });
  const doPreview = async () => {
    setBusy('preview');
    try { setPreview(await call('batch:preview', payload())); setShowAllRows(false); }
    catch (e) { setPreview(null); notify(e.message || '预览失败', 'error'); }
    finally { setBusy(''); }
  };
  const doLaunch = async () => {
    const st = preview.stats;
    const ok = await confirm(`即将创建 ${st.total} 条发帖任务（${st.pages} 个专页，其中小组 ${st.groupPositions} 条）。\n\n· 开始：${displayDateTime(st.startAt, tz)}\n· 预计 ${st.etaMinutes >= 90 ? `${(st.etaMinutes / 60).toFixed(1)} 小时` : `${st.etaMinutes} 分钟`}发完（同时 ${st.concurrency} 个浏览器）\n· 只发还没发过、没排过的帖子；每个专页只用它自己绑定的账号。\n· 发完可在「批量发帖回执」逐条核对。`, { confirmLabel: '确认，开始批量发帖' });
    if (!ok) return;
    setBusy('launch');
    try {
      const res = await call('batch:launch', payload());
      notify(`已创建 ${res.created} 条任务（${res.pages} 个专页），到时间自动发布；发完会弹通知，回执里逐条可查。`);
      onClose();
      navigate('batch-report');
    } catch (e) { notify(e.message || '创建失败', 'error'); }
    finally { setBusy(''); }
  };
  const doImportFolder = async () => {
    setBusy('folder');
    try {
      const res = await call('posts:import-folder', { folderUrl, group: folderGroup });
      notify(`已从文件夹导入 ${res.count} 条视频帖文${res.group ? `（分组「${res.group}」）` : ''}`);
      setFolderOpen(false); setFolderUrl(''); setPreview(null);
    } catch (e) { notify(e.message || '导入失败', 'error'); }
    finally { setBusy(''); }
  };

  const rowsToShow = preview ? (showAllRows ? preview.rows : preview.rows.slice(0, 40)) : [];
  const openRow = rows.find(r => r.page.id === openId);
  const openCfg = openRow ? get(openRow) : null;
  const gq = groupSearch.trim().toLowerCase();

  return (
    <Modal wide title="批量发帖（每个专页发自己的帖子）" description="只发「还没发过、也没排过」的帖子，每个专页从自己的帖文分组里随机抽。选专页（可全选）→ 设发布位置和每处几条 → 选「多久后开始」或「指定时间」→ 预览 → 开始。发完在「批量发帖回执」逐条核对。" onClose={onClose}
      footer={<div className="row wrap" style={{ gap: 8, width: '100%' }}>
        <small className="muted bp-foot-sum">{selectedRows.length ? `已选 ${selectedRows.length} 个专页 · ${totalPositions} 个发布位置 · 可发 ${totalPosts} 条未发帖子` : '先勾选要发的专页'}</small>
        <span className="spacer" />
        <Button onClick={onClose}>取消</Button>
        <Button icon="eye" disabled={!ready || !!busy} onClick={doPreview}>{busy === 'preview' ? '检查中…' : '检查并预览'}</Button>
        <Button variant="primary" icon="play" disabled={!preview || !preview.stats.total || !!busy} onClick={doLaunch}>{busy === 'launch' ? '创建中…' : `开始批量发帖${preview ? `（${preview.stats.total} 条）` : ''}`}</Button>
      </div>}>
      <div className="stack bp-body" style={{ gap: 16 }}>
        <section className="bp-step">
          <h3><i>1</i>选专页，并给每个专页设置发哪里<small>（已选 {selectedRows.length}/{rows.length}）</small></h3>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <input className="input" style={{ maxWidth: 220 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索专页 / 账号 / 批次" />
            <Button variant="small ghost" onClick={() => toggleAllShown(true)}>全选全部专页</Button>
            <Button variant="small ghost" onClick={selectAllReady}>全选（有未发帖子的）</Button>
            <Button variant="small ghost" onClick={clearAll}>清空</Button>
            <Button variant="small ghost" icon="folder" onClick={() => setFolderOpen(v => !v)}>从 Drive 文件夹导入视频</Button>
          </div>
          {folderOpen && (
            <div className="bp-folder">
              <input className="input" value={folderUrl} onChange={e => setFolderUrl(e.target.value)} placeholder="Drive 文件夹链接（需共享给服务账号邮箱）" />
              <input className="input" style={{ maxWidth: 220 }} list="bp-groups" value={folderGroup} onChange={e => setFolderGroup(e.target.value)} placeholder="存入的帖文分组（填专页对应的分组）" />
              <datalist id="bp-groups">{allGroups.map(g => <option key={g} value={g} />)}</datalist>
              <Button variant="small primary" disabled={busy === 'folder' || !folderUrl.trim()} onClick={doImportFolder}>{busy === 'folder' ? '导入中…' : '导入为帖文'}</Button>
            </div>
          )}
          {selectedRows.length > 0 && (
            <div className="bp-bulkbar">
              <strong>给已选的 {selectedRows.length} 个专页批量设置发布位置：</strong>
              <Button variant="small" onClick={() => bulkPositions('main')}>只发专页主页</Button>
              <Button variant="small" onClick={() => bulkPositions('all')}>主页 + 全部小组</Button>
              <span className="bp-topn">主页 + 人数最多的前 <input type="number" min={0} max={200} value={topN} onChange={e => setTopN(e.target.value)} /> 个小组 <Button variant="small" onClick={() => bulkPositions('top')}>应用</Button></span>
              <Button variant="small" onClick={() => bulkPositions('groups')}>只发小组</Button>
            </div>
          )}
          <datalist id="bp-all-groups">{allGroups.map(g => <option key={g} value={g}>{`未发 ${freshCount.get(g) || 0} 条`}</option>)}</datalist>
          <div className="bp-tablewrap">
            <table className="sa-table bp-table">
              <thead><tr><th><input type="checkbox" title="全选 / 取消全选当前列表里已绑定账号的专页" checked={allShownOn} onChange={e => toggleAllShown(e.target.checked)} /></th><th>专页</th><th>授权账号</th><th>对应帖文分组</th><th>未发帖子</th><th>已发 / 待发</th><th>发布位置</th><th>每个位置几条</th></tr></thead>
              <tbody>
                {shown.length === 0 && <tr><td colSpan={8} className="muted">没有专页。先到「批量建专页」建，或在「专页管理」导入。</td></tr>}
                {shown.map(r => {
                  const c = get(r);
                  const pos = positionsOf(r), need = needOf(r), have = haveOf(r);
                  const short = c.on && c.group && have < need;
                  return (
                    <React.Fragment key={r.page.id}>
                      <tr className={c.on ? 'bp-tr-on' : ''}>
                        <td><input type="checkbox" disabled={!r.bound} checked={c.on} onChange={e => patch(r.page.id, { on: e.target.checked })} /></td>
                        <td><div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><Avatar entity={r.page} size={26} /><div className="stack" style={{ gap: 1 }}><strong>{r.page.name}</strong><small className="muted">{r.page.batchTag ? `${r.page.batchTag} · ` : ''}{r.poolGroups.length} 个小组在池里{r.lastPublished ? ` · 最近发 ${displayDateTime(r.lastPublished, tz)}` : ''}</small></div></div></td>
                        <td>{r.bound ? <small>{r.accountNames.slice(0, 3).join('、')}{r.accountNames.length > 3 ? ` 等${r.accountNames.length}个` : ''}</small> : <Badge tone="red">未绑定，不能发</Badge>}</td>
                        <td>
                          <input className={`bp-groupinput ${c.on && c.group && !allGroups.includes(c.group) ? 'bad' : ''}`} list="bp-all-groups" value={c.group || ''} placeholder="选择或输入分组" onChange={e => patch(r.page.id, { group: e.target.value })} />
                        </td>
                        <td><span className={short ? 'bp-short' : ''}>{c.group ? have : '—'}{c.on && c.group ? ` / 需 ${need}` : ''}</span></td>
                        <td><small>{r.posted} / {r.pending}</small></td>
                        <td>
                          <button type="button" className="bp-pos-btn" disabled={!c.on} onClick={() => { setOpenId(openId === r.page.id ? '' : r.page.id); setGroupSearch(''); }}>
                            {c.on ? `${c.main ? '专页主页' : ''}${c.main && c.groups.length ? ' + ' : ''}${c.groups.length ? `${c.groups.length}/${r.poolGroups.length} 个小组` : ''}${!pos ? '未选位置' : ''} ▾` : '先勾选'}
                          </button>
                        </td>
                        <td>
                          <div className={`bp-stepper ${c.on ? '' : 'off'}`}>
                            <button type="button" disabled={!c.on || (Number(c.per) || 1) <= 1} onClick={() => stepPer(r, -1)} aria-label="减少">−</button>
                            <input className="bp-per" type="number" min={1} max={20} value={c.per} disabled={!c.on} onChange={e => patch(r.page.id, { per: e.target.value })} />
                            <button type="button" disabled={!c.on || (Number(c.per) || 1) >= 20} onClick={() => stepPer(r, 1)} aria-label="增加">＋</button>
                          </div>
                          {c.on && pos > 0 && <small className="muted bp-per-sum">共 {need} 条</small>}
                        </td>
                      </tr>
                      {openId === r.page.id && openCfg && (
                        <tr className="bp-tr-open"><td colSpan={8}>
                          <div className="bp-grouppicker">
                            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                              <label className="sa-check-row"><input type="checkbox" checked={openCfg.main} onChange={e => patch(r.page.id, { main: e.target.checked })} /><span><strong>专页主页</strong></span></label>
                              <span className="spacer" />
                              <input className="input" style={{ maxWidth: 200 }} value={groupSearch} onChange={e => setGroupSearch(e.target.value)} placeholder="搜索小组" />
                              <Button variant="small ghost" onClick={() => patch(r.page.id, { groups: r.poolGroups.map(g => g.id) })}>全选小组</Button>
                              <Button variant="small ghost" onClick={() => patch(r.page.id, { groups: r.poolGroups.slice(0, Math.max(0, Number(topN) || 0)).map(g => g.id) })}>只选前 {Number(topN) || 0} 大</Button>
                              <Button variant="small ghost" onClick={() => patch(r.page.id, { groups: [] })}>不发小组</Button>
                            </div>
                            {r.poolGroups.length === 0 && <small className="muted">这个专页的「小组池」里还没有启用的小组（到「专页小组池」添加）。</small>}
                            <div className="bp-grouplist">
                              {r.poolGroups.filter(g => !gq || g.name.toLowerCase().includes(gq)).map(g => (
                                <label key={g.id} className={`bp-groupitem ${openCfg.groups.includes(g.id) ? 'on' : ''}`}>
                                  <input type="checkbox" checked={openCfg.groups.includes(g.id)} onChange={() => patch(r.page.id, { groups: openCfg.groups.includes(g.id) ? openCfg.groups.filter(x => x !== g.id) : [...openCfg.groups, g.id] })} />
                                  <span className="bp-gname">{g.name}</span>
                                  <small className="muted">{g.members ? `${g.members.toLocaleString()} 人` : '人数未知'}{g.posted ? ` · 已发 ${g.posted} 次` : ''}</small>
                                </label>
                              ))}
                            </div>
                          </div>
                        </td></tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          {shownAll.length > rowLimit && <Button variant="small" onClick={() => setRowLimit(n => n + 200)}>再显示 200 个专页（还有 {shownAll.length - rowLimit} 个，可用上面的搜索缩小范围）</Button>}
          <small className="muted">「对应帖文分组」默认按名称自动匹配（例如专页「正统之光」↔ 分组「RS-正统之光」），可手动改。「未发帖子」只统计该分组里还没发过、没排过的。同一专页的帖子会按「配置中心 → 同一专页发布间隔」自动排开。</small>
        </section>

        <section className="bp-step bp-typebox">
          <h3><i>2</i>发什么类型的帖子？<small>（不选 = 不限类型；选了就只从这些类型里抽）</small></h3>
          <div className="bp-types">
            <button type="button" className={`bp-type ${typeSel.length === 0 ? 'on' : ''}`} onClick={() => { setTypeSel([]); setPreview(null); }}>全部类型<small>{Object.values(typeCounts).reduce((a, b) => a + b, 0)}</small></button>
            {TYPE_ORDER.map(t => (
              <button key={t} type="button" className={`bp-type ${typeSel.includes(t) ? 'on' : ''}`} disabled={!typeCounts[t] && !typeSel.includes(t)} onClick={() => toggleType(t)}>
                {publishModeLabel(t)}<small>{typeCounts[t] || 0}</small>
              </button>
            ))}
          </div>
          <small className="muted">数字 = 还没发过、也没排过的帖子条数。上面表格里的「未发帖子」会跟着所选类型一起变化。</small>
        </section>

        <section className="bp-step bp-timebox">
          <h3><i>3</i>什么时候开始发？<small>（每个专页默认从自己「未发 + 未排」的帖子里随机抽）</small></h3>
          <div className="bp-timemodes">
            <label className={`bp-timemode ${timeMode === 'delay' ? 'on' : ''}`}>
              <input type="radio" name="bp-timemode" checked={timeMode === 'delay'} onChange={() => { setTimeMode('delay'); setPreview(null); }} />
              <span><strong>多久后开始</strong><small className="muted">从现在起 <input type="number" min={0} max={1440} value={delay} onChange={e => { setDelay(e.target.value); setTimeMode('delay'); setPreview(null); }} /> 分钟后</small></span>
            </label>
            <label className={`bp-timemode ${timeMode === 'fixed' ? 'on' : ''}`}>
              <input type="radio" name="bp-timemode" checked={timeMode === 'fixed'} onChange={() => { setTimeMode('fixed'); setPreview(null); }} />
              <span><strong>指定时间</strong>
                <span className="bp-timepick"><DateTimePicker value={startAtISO} onChange={iso => { setStartAtISO(iso); setTimeMode('fixed'); setPreview(null); }} timezone={tz} showShortcuts allowClear /></span>
                {timeMode === 'fixed' && !startAtISO && <small className="bp-short">请选择发布时间</small>}
              </span>
            </label>
          </div>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <label className="sa-check-row"><input type="checkbox" checked={randomPick} onChange={e => { setRandomPick(e.target.checked); setPreview(null); }} /><span>随机抽取帖子（关掉则按导入顺序发）</span></label>
            {randomPick && <Button variant="small ghost" onClick={reroll}>🎲 重新随机抽取</Button>}
            <small className="muted">想排第二批（另一个帖子、另一个时间）：这一批开始后，再打开本窗口选新的时间即可，发过 / 排过的帖子不会被重复抽到。</small>
          </div>
        </section>

        <details className="bp-adv">
          <summary>速度与批次名称（一般不用改）</summary>
          <div className="bp-grid" style={{ marginTop: 10 }}>
            <label className="field"><span>速度</span>
              <select value={spreadMode} onChange={e => { setSpreadMode(e.target.value); setPreview(null); }}>
                <option value="auto">自动（按同时开几个浏览器来排）</option>
                <option value="window">在指定小时数内均匀发完</option>
              </select>
            </label>
            {spreadMode === 'window'
              ? <label className="field"><span>几小时内发完</span><input type="number" min={1} max={72} value={windowHours} onChange={e => { setWindowHours(e.target.value); setPreview(null); }} /></label>
              : <label className="field"><span>预计每条耗时（分钟）</span><input type="number" min={1} max={20} value={perPostMinutes} onChange={e => { setPerPostMinutes(e.target.value); setPreview(null); }} /></label>}
            <label className="field"><span>批次名称（可选）</span><input value={label} onChange={e => setLabel(e.target.value)} placeholder="例如 12月27日 第一批" /></label>
          </div>
        </details>

        {preview && (
          <section className="bp-step bp-preview">
            <h3><i>4</i>预览：谁发什么、发到哪里</h3>
            <div className="row wrap" style={{ gap: 8 }}>
              <Badge tone="blue">{preview.stats.pages} 个专页</Badge>
              <Badge tone="blue">{preview.stats.posts} 条帖子</Badge>
              <Badge tone="green">共 {preview.stats.total} 条任务（小组 {preview.stats.groupPositions}）</Badge>
              <Badge>同时 {preview.stats.concurrency} 个浏览器</Badge>
              <Badge tone="orange">预计 {preview.stats.etaMinutes >= 90 ? `${(preview.stats.etaMinutes / 60).toFixed(1)} 小时` : `${preview.stats.etaMinutes} 分钟`}发完</Badge>
              <Badge>{displayDateTime(preview.stats.startAt, tz)} 开始</Badge>
            </div>
            {preview.stats.perAccount.length > 0 && <small className="muted">各账号这批要发：{preview.stats.perAccount.map(a => `${a.name} ${a.count} 条`).join(' · ')}</small>}
            {preview.warnings.map((w, i) => <Note key={i} tone="warning">{w}</Note>)}
            {preview.skippedPages.length > 0 && (
              <details className="bp-skipped"><summary>有 {preview.skippedPages.length} 个专页没排进去（点开看原因）</summary>
                <ul>{preview.skippedPages.slice(0, 80).map(s => <li key={s.id}><strong>{s.name}</strong>：{s.reason}</li>)}</ul>
              </details>
            )}
            <div className="sa-table-wrap">
              <table className="sa-table">
                <thead><tr><th>专页</th><th>发布账号</th><th>发这些帖子（→ 发到哪里）</th><th>首条时间</th></tr></thead>
                <tbody>
                  {rowsToShow.map(r => (
                    <tr key={r.pageId}>
                      <td><strong>{r.pageName}</strong></td>
                      <td>{r.accountName}</td>
                      <td>{r.posts.map(p => <div key={p.id} className="bp-postline"><Badge tone={p.target === '@page' ? 'green' : 'blue'}>{p.targetName}</Badge> {p.title}</div>)}</td>
                      <td>{displayDateTime(r.firstTime, tz)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.rows.length > 40 && <Button variant="small ghost" onClick={() => setShowAllRows(v => !v)}>{showAllRows ? '收起' : `显示全部 ${preview.rows.length} 个专页`}</Button>}
          </section>
        )}
      </div>
    </Modal>
  );
}

export function BatchReportView({ navigate }) {
  const { state, call, run, notify, confirm } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const items = useBatchSummaries();
  const [selId, setSelId] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('attention');
  const [limit, setLimit] = useState(200);
  const [busy, setBusy] = useState(false);
  const active = items.find(x => x.batch.id === selId) || items[0] || null;

  const rows = useMemo(() => active ? buildReceiptRows(state, active.batch.id) : [], [state.jobs, state.records, state.pages, state.posts, state.accounts, active?.batch.id]);
  const postsById = useMemo(() => new Map(state.posts.map(p => [p.id, p])), [state.posts]);
  const pagesById = useMemo(() => new Map(state.pages.map(p => [p.id, p])), [state.pages]);
  const q = search.trim().toLowerCase();
  const rank = { failed: 0, review: 1, paused: 2, running: 3, waiting: 4, posted: 5, canceled: 6 };
  const shown = useMemo(() => {
    let list = rows.filter(r => filter === 'all' ? true : filter === 'posted' ? r.bucket === 'posted' : filter === 'pending' ? ['waiting', 'running'].includes(r.bucket) : ['failed', 'review', 'paused'].includes(r.bucket));
    if (q) list = list.filter(r => [r.pageName, r.postTitle, r.accountName, r.link, r.error, r.postGroup].some(v => String(v || '').toLowerCase().includes(q)));
    if (sort === 'attention') list = [...list].sort((a, b) => (rank[a.bucket] - rank[b.bucket]) || a.pageName.localeCompare(b.pageName, 'zh-CN'));
    else if (sort === 'time') list = [...list].sort((a, b) => (Date.parse(a.plannedAt) || 0) - (Date.parse(b.plannedAt) || 0));
    return list;
  }, [rows, filter, q, sort]);

  const act = async (fn, okText) => {
    setBusy(true);
    try { const r = await fn(); if (okText) notify(typeof okText === 'function' ? okText(r) : okText); }
    catch (e) { notify(e.message || '操作失败', 'error'); }
    finally { setBusy(false); }
  };

  if (!items.length) {
    return (
      <>
        <SectionHead eyebrow="BATCH RECEIPT" title="批量发帖回执" description="每次在帖文库点「批量发帖（多专页）」创建的批次，都会在这里显示进度，并逐条告诉你哪个专页的哪条帖子已经发了、帖文链接是什么。" />
        <Card><Empty icon="records" title="还没有批量发帖批次" description="到帖文库点「批量发帖（多专页）」，一次性给几百个专页排帖。" action={<Button variant="primary" icon="library" onClick={() => navigate('library')}>去帖文库</Button>} /></Card>
      </>
    );
  }
  const sum = active.sum;
  const etaText = sum.etaMinutes >= 90 ? `${(sum.etaMinutes / 60).toFixed(1)} 小时` : `${sum.etaMinutes} 分钟`;
  return (
    <>
      <SectionHead eyebrow="BATCH RECEIPT" title="批量发帖回执" description="逐条核对：哪个专页、哪条帖子、用哪个账号、什么时候发的、帖文链接是什么。全部发完会弹桌面通知。"
        actions={<>
          <Button icon="download" disabled={busy} onClick={() => act(() => call('batch:export-csv', { batchId: active.batch.id }), r => r?.canceled ? '' : `已导出 ${r?.count || 0} 行回执`)}>导出回执 CSV</Button>
          <Button icon="refresh" variant="primary" disabled={busy || !(sum.failed + sum.paused)} onClick={() => act(() => call('batch:retry', { batchId: active.batch.id }), r => `已重新启动 ${r?.started || 0} 条失败/暂停的任务`)}>重试失败/暂停（{sum.failed + sum.paused}）</Button>
          <Button icon="stop" variant="ghost" disabled={busy || !sum.waiting} onClick={async () => { if (await confirm(`暂停这个批次里还没开始发的 ${sum.waiting} 条任务？已发布的不受影响。`, { confirmLabel: '暂停未发的', danger: true })) act(() => call('batch:stop', { batchId: active.batch.id }), '已暂停未开始的任务'); }}>暂停未发的</Button>
        </>} />

      <div className="bp-batch-tabs">
        {items.slice(0, 12).map(({ batch, sum: s }) => (
          <button key={batch.id} type="button" className={`bp-batch-tab ${batch.id === active.batch.id ? 'on' : ''}`} onClick={() => { setSelId(batch.id); setLimit(200); setFilter('all'); }}>
            <strong>{batch.label}</strong>
            <small>{s.posted}/{s.total} · {s.done ? (s.attention ? `⚠️ ${s.attention} 条需处理` : '✅ 全部完成') : '进行中'}</small>
            <div className="bp-progress"><i style={{ width: `${s.pct}%` }} /></div>
          </button>
        ))}
      </div>

      <div className="bp-kpis">
        <div className="bp-kpi green"><small>已发布</small><strong>{sum.posted}</strong></div>
        <div className="bp-kpi"><small>排队等待</small><strong>{sum.waiting}</strong></div>
        <div className="bp-kpi blue"><small>正在发布</small><strong>{sum.running}</strong></div>
        <div className="bp-kpi orange"><small>待核查链接</small><strong>{sum.review}</strong></div>
        <div className="bp-kpi red"><small>失败</small><strong>{sum.failed}</strong></div>
        <div className="bp-kpi orange"><small>已暂停</small><strong>{sum.paused}</strong></div>
      </div>
      <div className="bp-overall">
        <div className="bp-progress big"><i style={{ width: `${sum.pct}%` }} /></div>
        <span>{sum.done ? (sum.attention ? `批次已跑完：${sum.posted}/${sum.total} 成功，${sum.attention} 条需要处理` : `✅ 全部 ${sum.total} 条都已发布`) : `已发布 ${sum.posted}/${sum.total}（${sum.pct}%） · 还剩 ${sum.active} 条，预计还要 ${etaText}${sum.avgSeconds ? `（平均每条 ${sum.avgSeconds} 秒）` : ''}`}</span>
      </div>
      {sum.review > 0 && <Note tone="warning">有 {sum.review} 条已经提交到 Facebook，但软件还没抓到真实帖文链接（待核查）。它们<strong>不会被重发</strong>；到「专页排帖」点「重新核对链接」或手动回填即可。</Note>}

      <Card>
        <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
          <div className="segmented">
            {[['all', `全部 ${rows.length}`], ['posted', `已发布 ${sum.posted}`], ['pending', `还没发 ${sum.waiting + sum.running}`], ['attention', `需处理 ${sum.attention}`]].map(([id, text]) => <button key={id} type="button" className={filter === id ? 'active' : ''} onClick={() => { setFilter(id); setLimit(200); }}>{text}</button>)}
          </div>
          <input className="input" style={{ maxWidth: 240 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="搜索专页 / 帖子 / 账号" />
          <select className="compact-select" value={sort} onChange={e => setSort(e.target.value)}>
            <option value="attention">需处理的排前面</option>
            <option value="page">按专页名称</option>
            <option value="time">按计划时间</option>
          </select>
          <span className="spacer" />
          <small className="muted">批次创建于 {displayDateTime(active.batch.created, tz)}</small>
        </div>
        <div className="sa-table-wrap">
          <table className="sa-table">
            <thead><tr><th>专页</th><th>帖子</th><th>发布账号</th><th>状态</th><th>发布时间</th><th>帖文链接</th><th></th></tr></thead>
            <tbody>
              {shown.slice(0, limit).map(r => {
                const post = postsById.get(r.postId);
                const page = pagesById.get(r.pageId);
                return (
                  <tr key={r.jobId}>
                    <td><div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}><Avatar entity={page || { name: r.pageName }} size={26} /><strong>{r.pageName}</strong></div></td>
                    <td>
                      <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
                        {post ? <Media id={postDisplayThumb(post)} className="bp-thumb" fallback={<span className="bp-thumb ph"><Icon name="video" size={14} /></span>} /> : null}
                        <div className="stack" style={{ gap: 2 }}><span className="clamp2">{r.postTitle}</span>{r.postGroup && <small className="muted">{r.postGroup}</small>}</div>
                      </div>
                    </td>
                    <td>{r.accountName || '—'}</td>
                    <td><Badge tone={BUCKET_TONE[r.bucket]}>{BUCKET_LABELS[r.bucket]}</Badge>{r.error && <div><small className="sa-err-text">{r.error}</small></div>}</td>
                    <td>{r.publishedAt ? displayDateTime(r.publishedAt, tz) : <span className="muted">计划 {displayDateTime(r.plannedAt, tz)}</span>}</td>
                    <td>{r.link ? <div className="row" style={{ gap: 6 }}><button type="button" className="sa-link-btn" onClick={() => run('external:open', { url: r.link })}>打开帖文</button><button type="button" className="sa-link-btn" onClick={() => run('clipboard:copy', { text: r.link }, '已复制帖文链接')}>复制</button></div> : <span className="muted">—</span>}</td>
                    <td>{['failed', 'paused'].includes(r.bucket) && <Button variant="small" onClick={() => act(() => call('batch:retry', { batchId: active.batch.id, jobIds: [r.jobId] }), '已重新启动这一条')}>重试</Button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {shown.length > limit && <div className="row" style={{ justifyContent: 'center', marginTop: 10 }}><Button variant="small" onClick={() => setLimit(l => l + 300)}>再显示 300 条（还有 {shown.length - limit} 条）</Button></div>}
        {!shown.length && <Empty title="没有符合条件的记录" description="换个筛选条件试试。" />}
      </Card>
    </>
  );
}
