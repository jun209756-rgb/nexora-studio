import React, { useEffect, useMemo, useState } from 'react';
import {
  useMuse, SectionHead, Card, Button, Badge, Note, Empty, Icon, Avatar, Media, Modal, postDisplayThumb,
} from './ui.jsx';
import { displayDateTime } from './time.mjs';
import { summarizeBatch, buildReceiptRows, BUCKET_LABELS } from './batch-summary.mjs';

const BUCKET_TONE = { posted: 'green', running: 'blue', waiting: '', review: 'orange', failed: 'red', paused: 'orange', canceled: '' };
const norm = s => String(s || '').toLowerCase().replace(/^rs[-_ ]*/, '').replace(/[\s\-_·•|]+/g, '');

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
  const [rule, setRule] = useState('round-robin');
  const [perPage, setPerPage] = useState(1);
  const [pickedPages, setPickedPages] = useState([]);
  const [pageSearch, setPageSearch] = useState('');
  const [source, setSource] = useState(selectedIds.length ? 'selected' : 'groups');
  const [pickedGroups, setPickedGroups] = useState([]);
  const [mapping, setMapping] = useState({});
  const [delay, setDelay] = useState(3);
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

  const groupCounts = useMemo(() => {
    const m = new Map();
    for (const p of state.posts) { const g = String(p.group || '').trim(); if (g) m.set(g, (m.get(g) || 0) + 1); }
    return m;
  }, [state.posts]);
  const groups = useMemo(() => [...groupCounts.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN')), [groupCounts]);
  const usedOnPage = useMemo(() => {
    const s = new Set();
    for (const r of state.records) if (r.target === '@page') s.add(r.post);
    for (const j of state.jobs) if (j.target === '@page' && j.status !== 'canceled') s.add(j.post);
    return s;
  }, [state.records, state.jobs]);

  const pageRows = useMemo(() => state.pages.map(p => {
    const accs = state.bindings.filter(b => String(b.page) === p.id).map(b => state.accounts.find(a => a.id === b.account)).filter(Boolean);
    return { page: p, accountNames: accs.map(a => a.name || a.email || a.id), bound: accs.length > 0 };
  }), [state.pages, state.bindings, state.accounts]);
  const q = pageSearch.trim().toLowerCase();
  const shownPages = pageRows.filter(r => !q || r.page.name.toLowerCase().includes(q) || r.accountNames.join(' ').toLowerCase().includes(q) || String(r.page.batchTag || '').toLowerCase().includes(q));
  const tags = useMemo(() => [...new Set(state.pages.map(p => p.batchTag).filter(Boolean))], [state.pages]);

  const invalidate = fn => (...a) => { setPreview(null); return fn(...a); };
  const togglePage = invalidate(id => setPickedPages(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));

  // 按分组对应：给每个勾选的专页补上自动匹配的分组（只补空的，不覆盖你手动选的）
  useEffect(() => {
    if (rule !== 'by-group') return;
    setMapping(prev => {
      const next = { ...prev };
      let changed = false;
      for (const id of pickedPages) {
        if (next[id] === undefined) {
          const page = state.pages.find(p => p.id === id);
          next[id] = page ? suggestGroup(page, groups) : '';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [rule, pickedPages, groups, state.pages]);

  const mappedGroups = useMemo(() => new Set(pickedPages.map(id => mapping[id]).filter(Boolean)), [pickedPages, mapping]);
  const unmatchedCount = pickedPages.filter(id => !mapping[id]).length;
  const sourceIds = useMemo(() => {
    if (rule === 'by-group') return state.posts.filter(p => mappedGroups.has(String(p.group || '').trim())).map(p => p.id);
    if (source === 'selected') return selectedIds.filter(id => state.posts.some(p => p.id === id));
    if (source === 'groups') return state.posts.filter(p => pickedGroups.includes(String(p.group || '').trim())).map(p => p.id);
    return state.posts.filter(p => !usedOnPage.has(p.id)).map(p => p.id);
  }, [rule, source, selectedIds, pickedGroups, mappedGroups, state.posts, usedOnPage]);

  const payload = () => ({
    rule, perPage: Number(perPage) || 0, pageIds: pickedPages, postIds: sourceIds,
    mapping: rule === 'by-group' ? mapping : undefined,
    startDelayMinutes: Number(delay) || 0, spreadMode, windowHours: Number(windowHours) || 8,
    perPostMinutes: Number(perPostMinutes) || 3, label: label.trim(),
  });

  const doPreview = async () => {
    setBusy('preview');
    try { setPreview(await call('batch:preview', payload())); setShowAllRows(false); }
    catch (e) { setPreview(null); notify(e.message || '预览失败', 'error'); }
    finally { setBusy(''); }
  };
  const doLaunch = async () => {
    const st = preview.stats;
    const ok = await confirm(`即将创建 ${st.total} 条专页发帖任务（${st.pages} 个专页，${st.posts} 条帖子）。\n\n· 开始：${displayDateTime(st.startAt, tz)}\n· 预计 ${st.etaMinutes >= 90 ? `${(st.etaMinutes / 60).toFixed(1)} 小时` : `${st.etaMinutes} 分钟`}发完（同时 ${st.concurrency} 个浏览器）\n· 每个专页只用它自己绑定的账号；发完可在「批量发帖回执」逐条核对。`, { confirmLabel: '确认，开始批量发帖' });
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
      setFolderOpen(false); setFolderUrl('');
      if (res.group) { setSource('groups'); setPickedGroups(prev => [...new Set([...prev, res.group])]); }
      setPreview(null);
    } catch (e) { notify(e.message || '导入失败', 'error'); }
    finally { setBusy(''); }
  };

  const ready = pickedPages.length > 0 && sourceIds.length > 0 && (rule !== 'by-group' || unmatchedCount < pickedPages.length);
  const RULE_CARDS = [
    ['by-group', '每个专页发自己的帖子', '帖文库里每个专页有一个专属分组（如「RS-正统之光」），专页只发对应分组，绝不串。'],
    ['round-robin', '一批帖子轮流分给各专页', '勾选的帖子按顺序发给不同专页，每条只发一个专页（铺量用）。'],
    ['same', '每个专页发同样的帖子', '所有勾选专页发同一批帖子，用来对比哪个专页效果好。'],
  ];
  const rowsToShow = preview ? (showAllRows ? preview.rows : preview.rows.slice(0, 40)) : [];

  return (
    <Modal wide title="批量发帖（多专页一次排完）" description="按下面 5 步走：选分配方式 → 选专页 → 选帖子 → 定速度 → 预览确认。创建后全自动发布，发完在「批量发帖回执」逐条核对。" onClose={onClose}
      footer={<div className="row wrap" style={{ gap: 8, width: '100%' }}>
        <small className="muted bp-foot-sum">{ready ? `已选 ${pickedPages.length} 个专页 · ${sourceIds.length} 条候选帖子` : '还没选完：至少要选专页和帖子'}</small>
        <span className="spacer" />
        <Button onClick={onClose}>取消</Button>
        <Button icon="eye" disabled={!ready || !!busy} onClick={doPreview}>{busy === 'preview' ? '检查中…' : '检查并预览'}</Button>
        <Button variant="primary" icon="play" disabled={!preview || !preview.stats.total || !!busy} onClick={doLaunch}>{busy === 'launch' ? '创建中…' : `开始批量发帖${preview ? `（${preview.stats.total} 条）` : ''}`}</Button>
      </div>}>
      <div className="stack bp-body" style={{ gap: 18 }}>
        <section className="bp-step">
          <h3><i>1</i>怎么分配？</h3>
          <div className="bp-rule-grid">
            {RULE_CARDS.map(([id, title, desc]) => (
              <button type="button" key={id} className={`bp-rule ${rule === id ? 'on' : ''}`} onClick={() => { setRule(id); setPreview(null); if (id === 'same') setPerPage(0); else if (perPage === 0) setPerPage(1); }}>
                <strong>{title}</strong><small>{desc}</small>
              </button>
            ))}
          </div>
          <label className="field bp-inline">
            <span>{rule === 'same' ? '每个专页发几条（0=选中的全部）' : '每个专页发几条（0=能分到的全部）'}</span>
            <input type="number" min={0} max={100} value={perPage} onChange={e => { setPerPage(e.target.value); setPreview(null); }} />
          </label>
        </section>

        <section className="bp-step">
          <h3><i>2</i>发给哪些专页？<small>（{pickedPages.length}/{pageRows.length}）</small></h3>
          <div className="row wrap" style={{ gap: 8 }}>
            <input className="input" style={{ maxWidth: 240 }} value={pageSearch} onChange={e => setPageSearch(e.target.value)} placeholder="搜索专页 / 账号 / 批次" />
            <Button variant="small ghost" onClick={invalidate(() => setPickedPages(prev => [...new Set([...prev, ...shownPages.filter(r => r.bound).map(r => r.page.id)])]))}>全选当前列表</Button>
            {tags.map(t => <Button key={t} variant="small ghost" onClick={invalidate(() => setPickedPages(state.pages.filter(p => p.batchTag === t).map(p => p.id)))}>批次「{t}」</Button>)}
            <Button variant="small ghost" onClick={invalidate(() => setPickedPages([]))}>清空</Button>
          </div>
          <div className="bp-list">
            {shownPages.length === 0 && <span className="muted">没有专页。先到「批量建专页」建，或在「专页管理」导入。</span>}
            {shownPages.map(({ page, accountNames, bound }) => (
              <label key={page.id} className={`bp-row ${pickedPages.includes(page.id) ? 'on' : ''} ${bound ? '' : 'off'}`}>
                <input type="checkbox" disabled={!bound} checked={pickedPages.includes(page.id)} onChange={() => togglePage(page.id)} />
                <Avatar entity={page} size={24} />
                <span className="bp-name">{page.name}</span>
                {bound ? <small className="muted">账号：{accountNames.join('、')}</small> : <Badge tone="red">未绑定账号，不能发</Badge>}
              </label>
            ))}
          </div>
        </section>

        <section className="bp-step">
          <h3><i>3</i>{rule === 'by-group' ? '每个专页对应哪个帖文分组？' : '发哪些帖子？'}</h3>
          {rule === 'by-group' ? (
            <>
              <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                <Button variant="small" onClick={invalidate(() => setMapping(prev => { const n = { ...prev }; for (const id of pickedPages) { const pg = state.pages.find(p => p.id === id); n[id] = pg ? suggestGroup(pg, groups) : ''; } return n; }))}>按名称重新自动匹配</Button>
                <small className="muted">已匹配 {pickedPages.length - unmatchedCount} / {pickedPages.length}{unmatchedCount ? ` · ${unmatchedCount} 个没匹配上（会被跳过，可手动选）` : ''}</small>
              </div>
              <div className="bp-list">
                {pickedPages.length === 0 && <span className="muted">先在第 2 步勾选专页。</span>}
                {pickedPages.map(id => {
                  const pg = state.pages.find(p => p.id === id);
                  if (!pg) return null;
                  const g = mapping[id] || '';
                  return (
                    <div key={id} className={`bp-row map ${g ? 'on' : 'warn'}`}>
                      <Avatar entity={pg} size={24} />
                      <span className="bp-name">{pg.name}</span>
                      <span className="bp-arrow">←</span>
                      <select value={g} onChange={e => { setPreview(null); setMapping(prev => ({ ...prev, [id]: e.target.value })); }}>
                        <option value="">— 不发 —</option>
                        {groups.map(x => <option key={x} value={x}>{x}（{groupCounts.get(x)} 条）</option>)}
                      </select>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="bp-seg">
                {selectedIds.length > 0 && <button type="button" className={source === 'selected' ? 'on' : ''} onClick={() => { setSource('selected'); setPreview(null); }}>我在帖文库勾选的（{selectedIds.length}）</button>}
                <button type="button" className={source === 'groups' ? 'on' : ''} onClick={() => { setSource('groups'); setPreview(null); }}>按帖文分组选</button>
                <button type="button" className={source === 'unused' ? 'on' : ''} onClick={() => { setSource('unused'); setPreview(null); }}>所有还没发到专页的</button>
                <Button variant="small ghost" icon="folder" onClick={() => setFolderOpen(v => !v)}>从 Drive 文件夹导入视频</Button>
              </div>
              {folderOpen && (
                <div className="bp-folder">
                  <input className="input" value={folderUrl} onChange={e => setFolderUrl(e.target.value)} placeholder="Drive 文件夹链接（需共享给服务账号邮箱）" />
                  <input className="input" style={{ maxWidth: 200 }} value={folderGroup} onChange={e => setFolderGroup(e.target.value)} placeholder="存入的帖文分组名" />
                  <Button variant="small primary" disabled={busy === 'folder' || !folderUrl.trim()} onClick={doImportFolder}>{busy === 'folder' ? '导入中…' : '导入为帖文'}</Button>
                </div>
              )}
              {source === 'groups' && (
                <div className="bp-chips">
                  {groups.length === 0 && <span className="muted">帖文库里还没有分组。</span>}
                  {groups.map(g => (
                    <label key={g} className={`bp-chip ${pickedGroups.includes(g) ? 'on' : ''}`}>
                      <input type="checkbox" checked={pickedGroups.includes(g)} onChange={() => { setPreview(null); setPickedGroups(prev => prev.includes(g) ? prev.filter(x => x !== g) : [...prev, g]); }} />
                      {g}（{groupCounts.get(g)}）
                    </label>
                  ))}
                </div>
              )}
              <small className="muted">当前候选帖子：{sourceIds.length} 条（已发过的、没素材的会在预览时自动排除并告诉你）。</small>
            </>
          )}
        </section>

        <section className="bp-step">
          <h3><i>4</i>什么时候发、多快？</h3>
          <div className="bp-grid">
            <label className="field"><span>多久后开始（分钟）</span><input type="number" min={0} max={1440} value={delay} onChange={e => { setDelay(e.target.value); setPreview(null); }} /></label>
            <label className="field"><span>速度</span>
              <select value={spreadMode} onChange={e => { setSpreadMode(e.target.value); setPreview(null); }}>
                <option value="auto">自动（按电脑能同时开几个浏览器来排）</option>
                <option value="window">在指定小时数内均匀发完</option>
              </select>
            </label>
            {spreadMode === 'window'
              ? <label className="field"><span>在几小时内发完</span><input type="number" min={1} max={72} value={windowHours} onChange={e => { setWindowHours(e.target.value); setPreview(null); }} /></label>
              : <label className="field"><span>预计每条耗时（分钟）</span><input type="number" min={1} max={20} value={perPostMinutes} onChange={e => { setPerPostMinutes(e.target.value); setPreview(null); }} /></label>}
            <label className="field"><span>批次名称（可选）</span><input value={label} onChange={e => setLabel(e.target.value)} placeholder="例如 12月27日 第一批" /></label>
          </div>
          <small className="muted">同一时间能开几个浏览器取决于「配置中心 → 同时运行的浏览器数」和你有几个不同账号；几百条会按顺序自动排队，不会一起冲。</small>
        </section>

        {preview && (
          <section className="bp-step bp-preview">
            <h3><i>5</i>预览：谁发什么，一目了然</h3>
            <div className="row wrap" style={{ gap: 8 }}>
              <Badge tone="blue">{preview.stats.pages} 个专页</Badge>
              <Badge tone="blue">{preview.stats.posts} 条帖子</Badge>
              <Badge tone="green">共 {preview.stats.total} 条任务</Badge>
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
                <thead><tr><th>专页</th><th>发布账号</th><th>发这些帖子</th><th>首条时间</th></tr></thead>
                <tbody>
                  {rowsToShow.map(r => (
                    <tr key={r.pageId}>
                      <td><strong>{r.pageName}</strong></td>
                      <td>{r.accountName}</td>
                      <td>{r.posts.map(p => <div key={p.id} className="bp-postline">{p.group ? <Badge tone="blue">{p.group}</Badge> : null} {p.title}</div>)}</td>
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
