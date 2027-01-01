import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, Button, Badge, Note, Modal, Avatar, Search } from './ui.jsx';

const fmtBytes = n => {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(0) + ' KB';
  return v + ' B';
};

// 清理账号浏览器缓存：只清网页/代码/GPU 缓存，不退出登录、不删插件。
export function AccountCacheModal({ onClose }) {
  const { call, notify } = useMuse();
  const [rows, setRows] = useState(null);
  const [picked, setPicked] = useState([]);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState(null);

  const load = async () => {
    setRows(null);
    try { const r = await call('accounts:cache-sizes', {}); setRows(r || []); }
    catch (e) { notify(e.message || '读取缓存大小失败', 'error'); setRows([]); }
  };
  useEffect(() => { load(); }, []);

  const total = useMemo(() => (rows || []).reduce((n, r) => n + r.bytes, 0), [rows]);
  const pickedBytes = useMemo(() => (rows || []).filter(r => picked.includes(r.id)).reduce((n, r) => n + r.bytes, 0), [rows, picked]);
  const toggle = id => setPicked(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

  const clean = async ids => {
    if (!ids.length) return;
    setBusy(true);
    try {
      const res = await call('accounts:clear-browser-cache', { ids });
      setLast(res);
      notify(`已清理 ${res.count} 个账号的浏览器缓存，释放 ${fmtBytes(res.freedBytes)}${res.skipped?.length ? `；${res.skipped.length} 个跳过（正在使用）` : ''}`);
      setPicked([]);
      await load();
    } catch (e) { notify(e.message || '清理失败', 'error'); }
    finally { setBusy(false); }
  };

  return (
    <Modal wide title="清理账号浏览器缓存" description="只清网页缓存、代码缓存、GPU 缓存。不会退出 Facebook 登录，也不会删除你装的插件。清理前会先关闭该账号的浏览器窗口。" onClose={onClose}
      footer={<div className="row wrap" style={{ gap: 8, flex: 1 }}>
        <small className="muted" style={{ alignSelf: 'center' }}>{rows ? `共 ${rows.length} 个账号 · 缓存合计 ${fmtBytes(total)}${picked.length ? ` · 已选 ${picked.length} 个（${fmtBytes(pickedBytes)}）` : ''}` : '正在统计…'}</small>
        <span className="spacer" />
        <Button icon="refresh" disabled={busy} onClick={load}>重新统计</Button>
        <Button variant="primary" icon="trash" disabled={busy || !picked.length} onClick={() => clean(picked)}>{busy ? '清理中…' : `清理所选（${picked.length}）`}</Button>
        <Button variant="danger" icon="trash" disabled={busy || !rows?.some(r => r.bytes > 0 && !r.busy)} onClick={() => clean((rows || []).filter(r => !r.busy && r.bytes > 0).map(r => r.id))}>一键清理全部账号</Button>
      </div>}>
      <div className="stack" style={{ gap: 12 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <Button variant="small ghost" onClick={() => setPicked((rows || []).filter(r => !r.busy && r.bytes > 0).map(r => r.id))}>全选有缓存的</Button>
          <Button variant="small ghost" onClick={() => setPicked((rows || []).filter(r => !r.busy && r.bytes >= 100 * 1024 * 1024).map(r => r.id))}>只选超过 100 MB 的</Button>
          <Button variant="small ghost" onClick={() => setPicked([])}>清空选择</Button>
        </div>
        <div className="sa-table-wrap" style={{ maxHeight: 360, overflow: 'auto' }}>
          <table className="sa-table">
            <thead><tr><th></th><th>账号</th><th>可清理的缓存</th><th>状态</th></tr></thead>
            <tbody>
              {!rows && <tr><td colSpan={4} className="muted">正在统计各账号缓存大小…</td></tr>}
              {rows?.length === 0 && <tr><td colSpan={4} className="muted">还没有账号。</td></tr>}
              {(rows || []).map(r => (
                <tr key={r.id}>
                  <td><input type="checkbox" disabled={r.busy || r.bytes === 0} checked={picked.includes(r.id)} onChange={() => toggle(r.id)} /></td>
                  <td><strong>{r.name}</strong></td>
                  <td>{fmtBytes(r.bytes)}</td>
                  <td>{r.busy ? <Badge tone="orange">正在执行任务</Badge> : r.bytes === 0 ? <Badge>已经很干净</Badge> : <Badge tone="blue">可清理</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {last && <Note tone="info">上次清理：{last.count} 个账号，释放 {fmtBytes(last.freedBytes)}。</Note>}
      </div>
    </Modal>
  );
}

// 同步插件：在一个账号的浏览器里装好、设置好插件，一键复制到其他账号。
export function ExtensionSyncModal({ onClose }) {
  const { state, call, notify, confirm } = useMuse();
  const [rows, setRows] = useState(null);
  const [sourceId, setSourceId] = useState('');
  const [targets, setTargets] = useState([]);
  const [search, setSearch] = useState('');
  const [copySettings, setCopySettings] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const load = async () => {
    try {
      const r = await call('extensions:overview', {});
      setRows(r || []);
      setSourceId(prev => prev || (r || []).find(x => x.extensions.length)?.id || '');
    } catch (e) { notify(e.message || '读取插件信息失败', 'error'); setRows([]); }
  };
  useEffect(() => { load(); }, []);

  const accountById = useMemo(() => new Map((state.accounts || []).map(a => [a.id, a])), [state.accounts]);
  const enrichedRows = useMemo(() => (rows || []).map(r => {
    const acc = accountById.get(r.id) || {};
    return {
      ...r,
      email: r.email || acc.email || '',
      group: r.group || acc.group || '',
      status: r.status || acc.status || '',
      avatarMedia: r.avatarMedia || acc.avatarMedia || '',
      avatar: r.avatar || acc.avatar || '',
    };
  }), [rows, accountById]);

  const source = enrichedRows.find(r => r.id === sourceId);
  const others = enrichedRows.filter(r => r.id !== sourceId);
  const filteredOthers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return others;
    return others.filter(r => `${r.name} ${r.email} ${r.group} ${(r.extensions || []).map(x => x.name).join(' ')}`.toLowerCase().includes(q));
  }, [others, search]);
  const toggle = id => setTargets(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const names = new Map(enrichedRows.map(r => [r.id, r.name]));
  const selectableFiltered = filteredOthers.filter(r => !r.busy);
  const allFilteredChecked = selectableFiltered.length > 0 && selectableFiltered.every(r => targets.includes(r.id));

  const run = async () => {
    const ok = await confirm(`把「${source?.name}」浏览器里的 ${source?.extensions.length} 个插件${copySettings ? '（含设置和数据）' : ''}复制到 ${targets.length} 个账号？\n\n· 目标账号原来装的插件会被替换成和源账号一样\n· 双方浏览器会先关闭\n· 目标账号的 Facebook 登录状态不受影响`, { confirmLabel: '确认同步' });
    if (!ok) return;
    setBusy(true);
    try {
      const res = await call('extensions:sync', { sourceId, targetIds: targets, copySettings });
      setResult(res);
      notify(`插件已同步到 ${res.okCount} 个账号${res.failCount ? `，${res.failCount} 个失败` : ''}。下次打开这些账号的浏览器就能看到并保持原设置。`);
      await load();
    } catch (e) { notify(e.message || '同步失败', 'error'); }
    finally { setBusy(false); }
  };

  return (
    <Modal wide className="ext-sync-modal" title="同步浏览器插件到其他账号" description="先在一个账号的浏览器里装好插件并设置好，关闭它，再在这里一键复制给其他账号。只复制插件与配置，不动 Facebook 登录状态。" onClose={onClose}
      footer={<div className="row wrap" style={{ gap: 8, flex: 1 }}>
        <small className="muted" style={{ alignSelf: 'center' }}>{source ? `源：${source.name}（${source.extensions.length} 个插件） → 目标 ${targets.length} 个账号` : '请先选择装好插件的源账号'}</small>
        <span className="spacer" />
        <Button icon="refresh" disabled={busy} onClick={load}>刷新插件列表</Button>
        <Button variant="primary" icon="copy" disabled={busy || !source || !source.extensions.length || !targets.length} onClick={run}>{busy ? '同步中…' : `同步到所选账号（${targets.length}）`}</Button>
      </div>}>
      <div className="stack" style={{ gap: 14 }}>
        {rows && !rows.some(r => r.extensions.length) && (
          <Note tone="warning">还没有检测到任何账号浏览器安装的插件（同时支持 Chrome 应用商店插件与开发者模式「加载已解压的扩展程序」）。请先在「账号管理」点某个账号的「打开浏览器」装好插件，关闭浏览器后点下方「刷新插件列表」。</Note>
        )}

        <div className="ext-sync-source-card">
          <div className="ext-sync-source-head">
            <Avatar entity={source || { name: '源' }} size={40} />
            <label className="field" style={{ flex: 1, margin: 0 }}>
              <span>① 源账号（插件装在这个账号的浏览器里）</span>
              <select value={sourceId} onChange={e => { setSourceId(e.target.value); setTargets([]); setResult(null); }}>
                <option value="">— 请选择源账号 —</option>
                {enrichedRows.map(r => <option key={r.id} value={r.id}>{r.name}{r.group ? ` [${r.group}]` : ''}（{r.extensions.length} 个插件）</option>)}
              </select>
            </label>
          </div>
          {source?.extensions.length > 0 && (
            <div className="bp-chips" style={{ marginTop: 10 }}>
              {source.extensions.map(x => (
                <span key={x.id} className="bp-chip on" title={x.path || x.id}>
                  {x.name}{x.version ? ` v${x.version}` : ''}{x.unpacked ? ' · 开发者模式' : ''}
                </span>
              ))}
            </div>
          )}
          {source?.busy && <Note tone="warning">源账号正在执行任务，请等它结束后再同步。</Note>}
        </div>

        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong style={{ fontSize: 13 }}>② 复制给哪些账号（列表视图 · 共 {others.length} 个账号）：</strong>
          <Button variant="small ghost" onClick={() => setTargets(others.filter(r => !r.busy).map(r => r.id))}>全选其他账号</Button>
          <Button variant="small ghost" onClick={() => setTargets(others.filter(r => !r.busy && r.extensions.length === 0).map(r => r.id))}>只选还没装插件的</Button>
          <Button variant="small ghost" onClick={() => setTargets([])}>清空选择</Button>
          <span className="spacer" />
          <Search value={search} onChange={setSearch} placeholder="搜索账号名 / 分组 / 邮箱…" />
        </div>

        <div className="ext-sync-list-wrap">
          <table className="ext-sync-table">
            <thead>
              <tr>
                <th style={{ width: 38 }}>
                  <input
                    type="checkbox"
                    aria-label="全选当前筛选账号"
                    checked={allFilteredChecked}
                    disabled={!selectableFiltered.length}
                    onChange={e => {
                      const ids = selectableFiltered.map(r => r.id);
                      setTargets(prev => e.target.checked
                        ? [...new Set([...prev, ...ids])]
                        : prev.filter(id => !ids.includes(id)));
                    }}
                  />
                </th>
                <th>目标账号</th>
                <th>所属分组</th>
                <th>当前已装插件</th>
                <th style={{ width: 108 }}>状态</th>
              </tr>
            </thead>
            <tbody>
              {!rows && <tr><td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 24 }}>正在读取各账号已装插件…</td></tr>}
              {rows && filteredOthers.length === 0 && (
                <tr><td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 24 }}>{others.length === 0 ? '没有其他账号。' : '没有符合搜索条件的账号。'}</td></tr>
              )}
              {filteredOthers.map(r => {
                const checked = targets.includes(r.id);
                return (
                  <tr
                    key={r.id}
                    className={`selectable-row ${checked ? 'selected' : ''} ${r.busy ? 'is-busy' : ''}`}
                    onClick={() => { if (!r.busy) toggle(r.id); }}
                  >
                    <td onClick={e => e.stopPropagation()}>
                      <input type="checkbox" disabled={r.busy} checked={checked} onChange={() => toggle(r.id)} />
                    </td>
                    <td>
                      <div className="ext-sync-account-cell">
                        <Avatar entity={r} size={34} />
                        <div className="ext-sync-account-meta">
                          <strong>{r.name}</strong>
                          {r.email && <small className="muted clamp1">{r.email}</small>}
                        </div>
                      </div>
                    </td>
                    <td>{r.group ? <Badge tone="blue">{r.group}</Badge> : <small className="muted">未分组</small>}</td>
                    <td>
                      {r.extensions.length > 0 ? (
                        <div className="row wrap" style={{ gap: 5 }}>
                          <Badge tone="green">已有 {r.extensions.length} 个</Badge>
                          {r.extensions.slice(0, 3).map(x => (
                            <span key={x.id} className="ext-sync-mini-tag" title={`${x.name}${x.version ? ' v' + x.version : ''}`}>
                              {x.name}
                            </span>
                          ))}
                          {r.extensions.length > 3 && <small className="muted">+{r.extensions.length - 3}</small>}
                        </div>
                      ) : <small className="muted">暂未安装插件</small>}
                    </td>
                    <td>
                      {r.busy ? <Badge tone="orange">正在执行任务</Badge> : checked ? <Badge tone="blue">已勾选</Badge> : <Badge>待选择</Badge>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <label className="sa-check-row"><input type="checkbox" checked={copySettings} onChange={e => setCopySettings(e.target.checked)} /><span>同时复制插件的设置和数据（推荐；源账号里填表工具的表格地址与参数会一起带过去）</span></label>
        <small className="muted">提示：开发者模式插件会自动保留本机原目录与扩展 ID，启动任意账号浏览器时自动加载不再消失（原登记文件备份在各账号目录的 .nexora-ext-backup）。</small>

        {result && (
          <Note tone={result.failCount ? 'warning' : 'info'}>
            同步完成：成功 {result.okCount} 个，失败 {result.failCount} 个。
            {result.results.filter(r => !r.ok).map(r => <div key={r.id}>· {names.get(r.id) || r.id}：{r.error}</div>)}
          </Note>
        )}
      </div>
    </Modal>
  );
}
