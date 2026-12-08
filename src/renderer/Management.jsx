import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, SectionHead, Button, Card, Empty, Avatar, Badge, Icon, IconButton, Search, Selection, Status, Note, Media, Field, Modal, TaskProgress, safeRemote, identityLabel, groupsForKind, groupCountsForKind, SmartGroupSelect } from './ui.jsx';
import { resolveBoundAccounts, resolveBoundPages, activeIdentityAvatarEntity, identityOptionAvatarEntity, matchGroup, sameId } from './binding.mjs';
import { formatMemberCount, compareGroups, filterGroups, groupStats, toggleIdList, selectAllIds, deselectIds, sortGroupRows, sortPoolGroupRows, reorderIdList, readSavedGroupFilter, saveGroupFilter, resolveEffectiveGroupFilter, formatPoolGroupsForSheet, groupLinkOf } from './groups-library.mjs';

// Avatar sync used to toast "已启动头像刷新" even when every item failed.
// Read the returned results and report real success / failure counts.
// V8.1.4: one summary only. Identical failure reasons are grouped with a
// count (e.g. "小组尚未填写头像链接 ×30") and reported once as a 'warn'
// toast — never as 'error', because an error toast calls
// diagnostics:report and writes one [error] 界面错误 log line per call.
function useAvatarSync() {
  const {perform, notify} = useMuse();
  return async (kind, ids) => {
    try {
      const r = await perform('avatars:sync', {kind, ids}, '');
      const results = r?.results || [];
      const ok = results.filter(x => x.status === 'succeeded').length;
      const plain = results.filter(x => x.status === 'no_avatar').length;
      const failed = results.filter(x => x.status === 'failed');
      const grouped = new Map();
      for (const f of failed) { const m = f.message || '未知原因'; grouped.set(m, (grouped.get(m) || 0) + 1); }
      const failText = [...grouped.entries()].map(([m, n]) => n > 1 ? `${m} ×${n}` : m).join('；');
      const base = `头像同步：成功 ${ok} 个${plain ? `，${plain} 个未设置自定义头像或未填写头像链接` : ''}`;
      notify(failed.length ? `${base}，失败 ${failed.length} 个：${failText}` : base, failed.length ? 'warn' : 'success');
    } catch (e) { notify(e.message, 'error'); }
  };
}

function useSmartDelete() {
  const {perform, notify, confirm} = useMuse();
  return async (kind, entity, label) => {
    const name = entity?.name || entity?.id || label;
    const ok = await confirm(`确定删除${label}“${name}”吗？`, {title: `删除${label}`, confirmLabel: '删除', danger: true});
    if (!ok) return false;
    try {
      await perform('entity:delete', {kind, id: entity.id}, `${label}已删除`);
      return true;
    } catch (e) {
      if (/被排帖或发布历史使用/.test(e.message || '')) {
        const forceOk = await confirm(`${e.message}\n\n是否一并清理该${label}及其关联的排帖和发布记录？（正在执行中的任务不会被删除）`, {title: '存在关联记录，是否一并删除？', confirmLabel: '一并删除', danger: true});
        if (!forceOk) return false;
        try {
          await perform('entity:delete', {kind, id: entity.id, force: true}, `已一并删除${label}及关联记录`);
          return true;
        } catch (e2) { notify(e2.message, 'error'); return false; }
      }
      notify(e.message, 'error');
      return false;
    }
  };
}

import { displayDateTime } from './time.mjs';

// V8.1.22: 勾选模式下点卡片任意非交互区域（名称、ID、邮箱、人数等）即可选中/取消。
const CARD_INTERACTIVE_SELECTOR = 'button,a,input,select,textarea,label,.sf-gs-wrap,.sf-gs-popover,.identity-menu-wrap,.identity-menu,.account-drag-handle,.account-note-box,.account-note-inline';
function toggleOnCardClick(event, enabled, toggle) {
  if (!enabled) return;
  const target = event.target;
  if (target && typeof target.closest === 'function' && target.closest(CARD_INTERACTIVE_SELECTOR)) return;
  toggle();
}

// V8.1.11 C2 P2-1 小组列表模式 (只用于小组管理; 专页仍只有卡片)。
// 字段: 头像 / 名称 / ID / 链接 / 总人数 / 所属专页 / 发布次数 /
// 最近发布 / 备注 / 状态 / 操作。人数未知显示“未知”, 不当 0。
function GroupsListTable({rows, stats, state, groupOptions, groupCounts, onAssignGroup, onQuickCreateGroup, selected, onToggle, onToggleAll, openModal, run, syncAvatars, onDelete, selectMode = false}) {
  const zone = state.settings.timezone;
  return <div className="table-wrap v8111-c2-group-table"><table><thead><tr>{selectMode && <th><input type="checkbox" aria-label="选择当前小组列表" checked={!!rows.length && rows.every(g => selected.includes(g.id))} onChange={e => onToggleAll(e.target.checked)} /></th>}<th>小组</th><th>所属分组</th><th>小组 ID</th><th>小组链接</th><th>小组总人数</th><th>所属专页</th><th>发布次数</th><th>最近发布时间</th><th>小组备注</th><th>当前状态</th><th>操作</th></tr></thead><tbody>{rows.map(g => {
    const pages = stats.pageNames.get(g.id) || [];
    const published = stats.publishedCount.get(g.id) || 0;
    const last = stats.lastPublishedAt.get(g.id);
    const linkUrl = groupLinkOf(g);
    return <tr key={g.id} className={selectMode ? `selectable-row ${selected.includes(g.id) ? 'selected' : ''}` : ''} onClick={e => toggleOnCardClick(e, selectMode, () => onToggle(g.id))}>{selectMode && <td><input type="checkbox" aria-label={`选择 ${g.name}`} checked={selected.includes(g.id)} onChange={() => onToggle(g.id)} /></td>}<td><div className="row"><Avatar entity={g} size={36} /><span><strong>{g.name}</strong><small>{g.tag || ''}</small></span></div></td><td><SmartGroupSelect value={g.group || ''} onChange={v => onAssignGroup([g.id], v)} groups={groupOptions} counts={groupCounts} includeAll={false} variant="compact" ariaLabel={`切换 ${g.name} 的分组`} onQuickCreate={onQuickCreateGroup} /></td><td><code>{g.id}</code></td><td className="wrap-cell">{linkUrl ? <a className="group-link-anchor" href={linkUrl} title={`左键打开小组，右键可复制链接：${linkUrl}`} onContextMenu={e => e.stopPropagation()} onClick={e => {e.preventDefault(); e.stopPropagation(); run('external:open', {url: linkUrl});}}>{linkUrl.replace(/^https?:\/\/(www\.)?/i, '')}</a> : '—'}</td><td className="metric" title={g.memberCountUpdatedAt ? `人数最近更新 ${new Date(g.memberCountUpdatedAt).toLocaleString()}` : '未记录人数更新时间'}>{formatMemberCount(g)}</td><td>{pages.length ? pages.map(p => p.name).join('、') : '未加入专页池'}</td><td className="metric">{published}</td><td>{last ? displayDateTime(last, zone) : '未发布'}</td><td className="wrap-cell">{g.tag || '—'}</td><td>{published > 0 ? <Badge tone="green">已发布 {published} 次</Badge> : <Badge>未发布</Badge>}{pages.length ? <small> · {pages.length} 个专页池</small> : null}</td><td><div className="row"><Button icon="edit" variant="small" onClick={() => openModal({type: 'entity', kind: 'groups', entity: g})}>编辑</Button><IconButton icon="refresh" label="刷新头像" onClick={() => syncAvatars('groups', [g.id])} /><IconButton icon="trash" label="删除小组" onClick={() => onDelete('groups', g, '小组')} /></div></td></tr>;
  })}</tbody></table>{!rows.length && <Empty title="没有匹配的小组" description="试试其他名称、ID、分组或标签。" />}</div>;
}

export function EntitiesView({kind,query='',openModal,navigate}) {
  const {state,run,perform,notify,confirm}=useMuse();const syncAvatars=useAvatarSync();const smartDelete=useSmartDelete();const group=kind==='groups',label=group?'小组':'专页';
  // V8.1.11 C2 P2-1: 卡片/列表两种显示模式。持久化到设置
  // settings.groupsViewMode (需总协调在 domain.cjs SETTINGS 加键, 见
  // lane-c2-needs.md); 在接线完成前 localStorage 兜底, 重启仍保持。
  const [viewMode,setViewMode]=useState(()=>state.settings.groupsViewMode||(typeof localStorage!=='undefined'?localStorage.getItem('muse.groupsViewMode'):null)||'card');
  const [groupSort,setGroupSort]=useState('member-desc');const [localQuery,setLocalQuery]=useState('');const [selectedGroups,setSelectedGroups]=useState([]);const [batchPage,setBatchPage]=useState('');const [groupFilterRaw,setGroupFilterRaw]=useState(()=>group?readSavedGroupFilter('groups'):'__all__');const [batchGroup,setBatchGroup]=useState('');const [selectMode,setSelectMode]=useState(false);
  const toggleSelectMode=()=>{if(selectMode)setSelectedGroups([]);setSelectMode(v=>!v);};
  const stats=useMemo(()=>groupStats(state),[state]);
  const groupOptions=group?groupsForKind(state,'groups'):[];
  const groupCounts=group?groupCountsForKind(state,'groups'):{};
  const ungroupedCount=group?state.groups.filter(g=>!String(g.group||'').trim()).length:0;
  const groupFilter=group?resolveEffectiveGroupFilter(groupFilterRaw,groupOptions):'__all__';
  const setGroupFilter=v=>{const next=saveGroupFilter('groups',v);setGroupFilterRaw(next);};
  const baseRows=state[kind].filter(r=>[r.id,r.name,r.tag,r.group].join(' ').toLowerCase().includes(query.toLowerCase())).filter(r=>!group||groupFilter==='__all__'||(groupFilter==='__ungrouped__'?!String(r.group||'').trim():String(r.group||'').trim()===groupFilter));
  const rows=group?sortGroupRows(filterGroups(baseRows,localQuery),groupSort,stats):baseRows;
  async function updatePageConcurrency(pageEntity, nextCount) {
    try {
      await perform('entity:save', {kind: 'pages', entity: {...pageEntity, maxConcurrentBrowsers: nextCount}}, `已将“${pageEntity.name}”同时运行浏览器数设为 ${nextCount} 个`);
    } catch (e) { notify(e.message, 'error'); }
  }
  async function setGroupViewMode(mode){setViewMode(mode);try{localStorage.setItem('muse.groupsViewMode',mode);}catch{} try{await perform('settings:save',{patch:{groupsViewMode:mode}});}catch{/* 设置键未接线时 localStorage 已保存, 不报错。 */}}
  async function assignGroups(ids, targetGroup){try{await perform('entities:assign-group',{kind:'groups',ids,group:targetGroup},targetGroup?`已将 ${ids.length} 个小组移至“${targetGroup}”`:`已将 ${ids.length} 个小组移至“未分组”`);}catch(e){notify(e.message,'error');}}
  async function quickCreateGroup(name){await perform('groups:manage',{kind:'groups',action:'add',name},`已新建小组分组“${name}”`);}
  async function batchDelete(){if(!selectedGroups.length)return;if(!(await confirm(`确定删除所选 ${selectedGroups.length} 个${label}吗？`,{title:`批量删除${label}`,confirmLabel:'删除',danger:true})))return;let ok=0;const blockedIds=[];for(const id of selectedGroups){try{await perform('entity:delete',{kind,id});ok++;}catch{blockedIds.push(id);}}if(blockedIds.length){const forceOk=await confirm(`已删除 ${ok} 个${label}，另有 ${blockedIds.length} 个因存在关联的排帖或发布记录被阻止。\n\n是否一并强制清理这 ${blockedIds.length} 个${label}及其关联记录？（正在执行中的任务不会被删除）`,{title:'存在关联记录',confirmLabel:'一并删除',danger:true});if(forceOk){let forced=0,stillBlocked=0;for(const id of blockedIds){try{await perform('entity:delete',{kind,id,force:true});forced++;}catch{stillBlocked++;}}notify(`批量删除完成：共删除 ${ok+forced} 个${stillBlocked?`，${stillBlocked} 个正在执行中已保留`:''}`);setSelectedGroups([]);return;}}notify(`批量删除：已删除 ${ok} 个${blockedIds.length?`，${blockedIds.length} 个有关联被保留`:''}`);setSelectedGroups([]);}
  async function batchAddToPool(){if(!batchPage||!selectedGroups.length)return;const current=state.pools.filter(p=>p.page===batchPage&&p.enabled!==false).map(p=>p.group);await perform('pool:set',{page:batchPage,groupIds:[...new Set([...current,...selectedGroups])]});notify(`已把所选 ${selectedGroups.length} 个小组加入“${state.pages.find(p=>p.id===batchPage)?.name||batchPage}”的小组池`);}
  return <><SectionHead eyebrow={group?'GROUP DIRECTORY':'FACEBOOK PAGES'} title={`${label}管理`} description={group?'给小组分类分组并设置标签，再把它们加入每个专页的小组池。':'专页身份、账号关联和小组池，都从这里开始。'} actions={<>{group&&<div className="segmented" role="group" aria-label="小组显示模式"><button type="button" className={viewMode==='card'?'active':''} onClick={()=>setGroupViewMode('card')}>卡片</button><button type="button" className={viewMode==='list'?'active':''} onClick={()=>setGroupViewMode('list')}>列表</button></div>}{group&&<Button icon="folder" onClick={()=>openModal({type:'groupManager',kind:'groups'})}>分组设置</Button>}<Button icon="upload" onClick={()=>openModal({type:'import',kind})}>导入{label}</Button><Button icon="plus" variant="primary" onClick={()=>openModal({type:'entity',kind})}>添加{label}</Button></>}/><div className="toolbar"><span className="muted">共 {state[kind].length} 个{label}{(query||localQuery||(group&&groupFilter!=='__all__'))&&` · 显示 ${rows.length} 个`}</span>{group&&<><SmartGroupSelect value={groupFilter} onChange={setGroupFilter} groups={groupOptions} counts={groupCounts} totalCount={state.groups.length} ungroupedCount={ungroupedCount} includeAll variant="filter" ariaLabel="按分组筛选小组" onQuickCreate={quickCreateGroup} onOpenManager={()=>openModal({type:'groupManager',kind:'groups'})}/><Search value={localQuery} onChange={setLocalQuery} placeholder="搜索小组名称、小组 ID 或自定义标签"/><select className="compact-select" aria-label="小组排序" value={groupSort} onChange={e=>setGroupSort(e.target.value)}><option value="member-desc">人数从多到少</option><option value="member-asc">人数从少到多</option><option value="manual">自定义顺序（拖动排序）</option><option value="name">按名称</option><option value="published-desc">发布次数多在前</option><option value="published-asc">发布次数少在前</option><option value="recent-desc">最近发布在前</option><option value="recent-asc">最近发布在后</option></select></>}<span className="spacer"/>{group&&<Button icon="check" variant={selectMode?'primary small':'small'} onClick={toggleSelectMode}>{selectMode?'退出勾选':'批量勾选'}</Button>}<Button icon="refresh" variant={!group?'primary small':'small'} disabled={!rows.length} onClick={()=>syncAvatars(kind,rows.map(x=>x.id))}>{group?'刷新小组头像':'按专页 ID 刷新头像'}</Button>{!group&&<Button icon="pool" variant="small" onClick={()=>navigate('pools')}>设置小组池与账号</Button>}</div>{group&&selectMode&&<div className="toolbar v8111-c2-batch-bar"><label className="check"><input type="checkbox" checked={!!rows.length&&rows.every(g=>selectedGroups.includes(g.id))} onChange={e=>setSelectedGroups(e.target.checked?selectAllIds(selectedGroups,rows.map(g=>g.id)):deselectIds(selectedGroups,rows.map(g=>g.id)))}/>选择当前列表</label><span className="muted">{selectedGroups.length?`已选择 ${selectedGroups.length} 个小组`:'点击小组卡片任意位置即可勾选'}</span>{selectedGroups.length>0&&<><span className="row nowrap"><SmartGroupSelect value={batchGroup} onChange={setBatchGroup} groups={groupOptions} counts={groupCounts} includeAll={false} variant="compact" ariaLabel="批量移动到分组" onQuickCreate={quickCreateGroup}/><Button icon="folder" variant="small" onClick={()=>assignGroups(selectedGroups,batchGroup)}>移至分组</Button></span><Button icon="refresh" variant="small" onClick={()=>syncAvatars(kind,selectedGroups)}>刷新所选头像</Button><select className="compact-select" aria-label="批量加入专页池" value={batchPage} onChange={e=>setBatchPage(e.target.value)}><option value="">加入专页池…</option>{state.pages.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><Button variant="small" disabled={!batchPage} onClick={batchAddToPool}>加入所选专页池</Button><Button variant="small ghost" onClick={()=>setSelectedGroups([])}>清空选择</Button><span className="spacer"/><Button icon="trash" variant="small ghost" onClick={batchDelete}>批量删除{`（${selectedGroups.length}）`}</Button></>}</div>}{!group&&state.pages.some(p=>!p.avatarMedia)&&<div className="note">专页头像按数字 ID 获取并缓存在本机；首次使用请在“配置中心 → 密钥与连接”填写有权限的头像访问令牌，然后点击“按专页 ID 刷新头像”。</div>}{!state[kind].length?<Card><Empty icon={group?'groups':'page'} title={`添加你的第一个${label}`} description={`可以逐个添加，也可以从 Google 表格或 CSV 一次导入多个${label}。`} action={<Button icon="upload" variant="primary" onClick={()=>openModal({type:'import',kind})}>导入{label}</Button>}/></Card>:(viewMode==='list'&&group?<GroupsListTable rows={rows} stats={stats} state={state} groupOptions={groupOptions} groupCounts={groupCounts} onAssignGroup={assignGroups} onQuickCreateGroup={quickCreateGroup} selected={selectedGroups} onToggle={id=>setSelectedGroups(toggleIdList(selectedGroups,id))} onToggleAll={checked=>setSelectedGroups(checked?selectAllIds(selectedGroups,rows.map(g=>g.id)):deselectIds(selectedGroups,rows.map(g=>g.id)))} openModal={openModal} run={run} syncAvatars={syncAvatars} onDelete={smartDelete} selectMode={selectMode}/>:<div className="entity-grid">{rows.map(entity=>{const pools=state.pools.filter(p=>p.enabled!==false&&(group?p.group===entity.id:p.page===entity.id));const records=state.records.filter(r=>group?r.target===entity.id:r.page===entity.id);const bindings=resolveBoundAccounts(entity.id,state.bindings,state.accounts);const cardSelectable=group&&selectMode;const cardSelected=cardSelectable&&selectedGroups.includes(entity.id);return <Card key={entity.id} className={`entity-card ${cardSelectable?'selectable':''} ${cardSelected?'selected':''}`} onClick={e=>toggleOnCardClick(e,cardSelectable,()=>setSelectedGroups(toggleIdList(selectedGroups,entity.id)))}><div className="row">{cardSelectable&&<label className="card-checkbox" aria-label={`选择 ${entity.name}`}><input type="checkbox" checked={cardSelected} onChange={()=>setSelectedGroups(toggleIdList(selectedGroups,entity.id))}/></label>}<Avatar entity={entity} size={52}/><div className="entity-name"><h3>{entity.name}</h3><code>{entity.id}</code></div><IconButton icon="edit" label={`编辑${label}`} onClick={()=>openModal({type:'entity',kind,entity})}/></div>{group&&(()=>{const linkUrl=groupLinkOf(entity);return linkUrl?<a className="group-card-link" href={linkUrl} title={`左键打开小组，右键可复制链接：${linkUrl}`} onContextMenu={e=>e.stopPropagation()} onClick={e=>{e.preventDefault();e.stopPropagation();run('external:open',{url:linkUrl});}}><Icon name="globe" size={13}/><span>{linkUrl.replace(/^https?:\/\/(www\.)?/i,'')}</span></a>:null;})()}{group&&<div className="inline-group-row">{entity.group?<Badge tone="blue">{entity.group}</Badge>:<Badge tone="gray">未分组</Badge>}<span className="spacer"/><SmartGroupSelect value={entity.group||''} onChange={v=>assignGroups([entity.id],v)} groups={groupOptions} counts={groupCounts} includeAll={false} variant="compact" ariaLabel={`切换 ${entity.name} 的分组`} onQuickCreate={quickCreateGroup}/></div>}{group&&entity.tag&&<div className="tags">{entity.tag.split(/[,，]/).filter(Boolean).map((tag,i)=><Badge key={i} tone="blue">{tag.trim()}</Badge>)}</div>}<div className="entity-stats">{group&&<div className="entity-stat entity-stat-members" title={entity.memberCountUpdatedAt?`人数最近更新 ${new Date(entity.memberCountUpdatedAt).toLocaleString()}`:'未记录人数更新时间'}><strong>{formatMemberCount(entity.memberCount)}</strong><small>小组总人数</small></div>}<div className="entity-stat"><strong>{pools.length}</strong><small>{group?'关联专页':'小组池'}</small></div><div className="entity-stat"><strong>{records.length}</strong><small>发布记录</small></div>{!group&&<div className="entity-stat"><strong>{bindings.length}</strong><small>绑定账号</small></div>}</div>{!group&&(()=>{const cap=Math.max(1,bindings.length);const cur=Math.min(cap,Math.max(1,Number(entity.maxConcurrentBrowsers)||1));return <div className="page-concurrency-row" title={bindings.length>1?`可同时运行 1–${bindings.length} 个浏览器（上限等于该专页绑定账号数）`:'当前绑定账号数不超过 1，绑定更多账号后可提高并发数'}><span className="page-concurrency-label"><strong>同时运行浏览器</strong><small>{bindings.length>0?`上限 ${bindings.length} 个绑定账号`:'需先绑定账号'}</small></span><div className="concurrency-stepper"><button type="button" aria-label={`减少 ${entity.name} 同时运行浏览器数`} disabled={cur<=1} onClick={()=>updatePageConcurrency(entity,cur-1)}>−</button><span>{cur}</span><button type="button" aria-label={`增加 ${entity.name} 同时运行浏览器数`} disabled={bindings.length<=1||cur>=bindings.length} onClick={()=>updatePageConcurrency(entity,cur+1)}>+</button></div></div>;})()}{entity.avatarError&&<p className="inline-error">{entity.avatarError}</p>}<div className="entity-actions"><Button icon="globe" variant="small ghost" onClick={()=>run('external:open',{url:entity.url||`https://www.facebook.com/${group?'groups/':''}${entity.id}`})}>打开{label}</Button><IconButton icon="refresh" label="刷新头像" onClick={()=>syncAvatars(kind,[entity.id])}/><IconButton icon="trash" label={`删除${label}`} onClick={()=>smartDelete(kind,entity,label)}/></div></Card>})}{!rows.length&&<Empty title="没有匹配的资料" description="试试其他名称、ID、分组或标签。"/>}</div>)}</>;
}

function AccountNoteInline({account, editingId, draft, onStart, onChange, onSave, onCancel, compact = false}) {
  const isEditing = editingId === account.id;
  if (isEditing) {
    return <div className={`account-note-inline ${compact ? 'compact' : ''}`} onClick={e => e.stopPropagation()}>
      <input
        type="text"
        value={draft}
        maxLength={300}
        autoFocus
        placeholder="输入账号备注，回车保存…"
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); onSave(account, draft); }
          else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
        }}
      />
      <Button variant="small primary" onClick={() => onSave(account, draft)}>保存</Button>
      <Button variant="small ghost" onClick={onCancel}>取消</Button>
    </div>;
  }
  const hasNote = Boolean(String(account.note || '').trim());
  return <button
    type="button"
    className={`account-note-box ${hasNote ? 'has-note' : 'empty'} ${compact ? 'compact' : ''}`}
    title={hasNote ? `${account.note}\n（点击快速修改备注）` : '点击添加账号备注'}
    onClick={e => { e.stopPropagation(); onStart(account); }}
  >
    <Icon name="edit" size={13}/>
    <span className={compact ? 'clamp2' : 'clamp2'}>{hasNote ? account.note : '添加备注…'}</span>
  </button>;
}

// V8.1.55 / V8.1.56: 免重登导入弹窗（Tab 1: 导入 Facebook Cookie 免重登 · 推荐；Tab 2: 克隆本机 Chrome Profile 目录）。
function ChromeProfileImportModal({ initialAccount = null, initialTab = 'cookie', onClose }) {
  const { state, call, run, perform, notify } = useMuse();
  const [tab, setTab] = useState(initialTab === 'chrome' ? 'chrome' : 'cookie');
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState('');
  const [userDataDir, setUserDataDir] = useState('');
  const [chromeInstalled, setChromeInstalled] = useState(true);
  const [appBoundEncrypted, setAppBoundEncrypted] = useState(false);
  const [profiles, setProfiles] = useState([]);
  const [profileQuery, setProfileQuery] = useState('');
  const [selectedDirName, setSelectedDirName] = useState('');
  const [targetMode, setTargetMode] = useState(initialAccount ? 'existing' : (state.accounts.length ? 'existing' : 'new'));
  const [targetAccountId, setTargetAccountId] = useState(initialAccount?.id || state.accounts[0]?.id || '');
  const [newAccountName, setNewAccountName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState(null);
  // Cookie 免重登导入状态
  const [cookieText, setCookieText] = useState('');
  const [cookieFileName, setCookieFileName] = useState('');
  const [openAfterCookie, setOpenAfterCookie] = useState(true);

  async function scanProfiles(dirOverride = '') {
    setLoading(true);
    setScanError('');
    try {
      const res = await call('accounts:chrome-profiles', dirOverride ? { userDataDir: dirOverride } : {});
      setUserDataDir(res?.userDataDir || '');
      setChromeInstalled(res?.chromeInstalled !== false);
      setAppBoundEncrypted(Boolean(res?.appBoundEncrypted));
      const list = Array.isArray(res?.profiles) ? res.profiles : [];
      setProfiles(list);
      if (list.length) {
        const preferred = list.find(p => p.dirName === selectedDirName) || list.find(p => p.hasCookies) || list[0];
        setSelectedDirName(preferred.dirName);
        if (!nameTouched) setNewAccountName(preferred.displayName && preferred.displayName !== preferred.dirName ? `${preferred.dirName} · ${preferred.displayName}` : preferred.dirName);
      } else {
        setSelectedDirName('');
      }
    } catch (e) {
      setScanError(e.message || '读取 Chrome 配置目录失败');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { scanProfiles(''); }, []);

  async function pickChromeDir() {
    try {
      const res = await call('accounts:pick-chrome-dir', {});
      if (!res || res.canceled) return;
      setUserDataDir(res.userDataDir || '');
      setChromeInstalled(res.chromeInstalled !== false);
      setAppBoundEncrypted(Boolean(res.appBoundEncrypted));
      const list = Array.isArray(res.profiles) ? res.profiles : [];
      setProfiles(list);
      setScanError('');
      if (list.length) {
        const first = list.find(p => p.hasCookies) || list[0];
        setSelectedDirName(first.dirName);
        if (!nameTouched) setNewAccountName(first.displayName && first.displayName !== first.dirName ? `${first.dirName} · ${first.displayName}` : first.dirName);
      } else {
        setSelectedDirName('');
      }
    } catch (e) { notify(e.message, 'error'); }
  }

  async function pickCookieFile() {
    try {
      const res = await call('accounts:pick-cookie-file', {});
      if (!res || res.canceled) return;
      setCookieText(res.text || '');
      setCookieFileName(res.fileName || '');
      notify(`已载入 Cookie 文件：${res.fileName || '已选择'}`);
    } catch (e) { notify(e.message, 'error'); }
  }

  const filteredProfiles = useMemo(() => {
    const q = profileQuery.trim().toLowerCase();
    if (!q) return profiles;
    return profiles.filter(p => [p.dirName, p.displayName, p.userName].join(' ').toLowerCase().includes(q));
  }, [profiles, profileQuery]);

  const selectedProfile = profiles.find(p => p.dirName === selectedDirName) || null;

  function chooseProfile(p) {
    setSelectedDirName(p.dirName);
    if (!nameTouched) {
      setNewAccountName(p.displayName && p.displayName !== p.dirName ? `${p.dirName} · ${p.displayName}` : p.dirName);
    }
  }

  async function handleImportCookies() {
    if (importing) return;
    if (!cookieText.trim()) { notify('请先粘贴从 Chrome 导出的 Facebook Cookie，或点击“选择 JSON / TXT 文件”', 'warn'); return; }
    if (targetMode === 'existing' && !targetAccountId) { notify('请选择要导入到的软件账号，或切换到“新建账号并导入”', 'warn'); return; }
    if (targetMode === 'new' && !newAccountName.trim()) { notify('请填写新建账号名称', 'warn'); return; }
    setImporting(true);
    try {
      const res = await perform('accounts:import-cookies', {
        accountId: targetMode === 'existing' ? targetAccountId : '',
        createNew: targetMode === 'new',
        accountName: targetMode === 'new' ? newAccountName.trim() : '',
        cookieText,
        openAfter: openAfterCookie,
        verify: true,
      }, '');
      setCookieText('');
      setResult({ kind: 'cookie', ...res });
      notify(res?.verified ? `Cookie 导入成功！账号「${res.accountName}」已直接登录 Facebook` : (res?.message || 'Cookie 已写入独立账号目录'));
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setImporting(false);
    }
  }

  async function handleImportChromeProfile() {
    if (importing) return;
    if (!selectedDirName) { notify('请先选择一个 Chrome 配置文件（例如 Profile 48）', 'warn'); return; }
    if (targetMode === 'existing' && !targetAccountId) { notify('请选择要导入到的软件账号，或切换到“新建账号并导入”', 'warn'); return; }
    if (targetMode === 'new' && !newAccountName.trim()) { notify('请填写新建账号名称', 'warn'); return; }
    setImporting(true);
    try {
      const res = await perform('accounts:import-chrome-profile', {
        accountId: targetMode === 'existing' ? targetAccountId : '',
        createNew: targetMode === 'new',
        accountName: targetMode === 'new' ? newAccountName.trim() : '',
        displayName: selectedProfile?.displayName || '',
        userDataDir,
        profileDirName: selectedDirName,
      }, '');
      setResult({ kind: 'chrome', ...res });
      notify(`已将 Chrome「${res?.dirName || selectedDirName}」复制到本软件账号目录`);
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setImporting(false);
    }
  }

  return <Modal
    title="导入 Facebook 已登录会话（免重新登录）"
    description="把已登录的 Facebook 会话写入本软件自己的独立账号目录（profiles/account-*），后续启动直接在线、无需重复输入密码和二步验证，也可随时点击「打开路径」查看目录。"
    wide
    onClose={onClose}
  >
    <div className="stack">
      {result ? (
        result.kind === 'cookie' ? (
          <>
            <Note tone={result.verified ? 'success' : 'warning'}>
              {result.verified
                ? <>账号 <strong>{result.accountName}</strong>（FB ID: <code>{result.fbid}</code>）已通过 Cookie 导入并验证 <strong>Facebook 在线</strong>！已写入 {result.cookieCount} 条 Facebook Cookie 到本软件独立账号目录，以后打开无需重新登录。</>
                : <>{result.message || 'Cookie 已写入本软件独立账号目录，请在浏览器窗口确认 Facebook 登录状态。'}</>}
            </Note>
            <Field label="本软件账号独立目录路径">
              <div className="row wrap" style={{gap: 8}}>
                <code className="path-box break-all" style={{flex: 1}}>{result.profileDir}</code>
                <Button icon="folder" variant="small" onClick={() => run('accounts:reveal-profile', { id: result.accountId }, '已在文件管理器中打开账号配置目录')}>打开目录</Button>
              </div>
            </Field>
            <div className="row wrap" style={{gap: 8, marginTop: 6}}>
              <Button icon="globe" variant="primary" onClick={() => { run('accounts:open', { id: result.accountId, url: 'https://www.facebook.com/' }); onClose(); }}>打开 Facebook 浏览器</Button>
              <Button icon="folder" variant="ghost" onClick={() => run('accounts:reveal-profile', { id: result.accountId }, '已打开账号配置目录')}>打开账号目录</Button>
              <span className="spacer"/>
              <Button variant="ghost" onClick={onClose}>完成</Button>
            </div>
          </>
        ) : (
          <>
            <Note tone={result.appBoundEncrypted ? 'warning' : 'success'}>
              {result.appBoundEncrypted
                ? <>已将 Chrome <strong>{result.dirName}</strong> 目录复制到本软件账号 <strong>{result.accountName}</strong>。注意：该 Chrome 启用了 Windows App-Bound Encryption (v20) 加密保护，离开默认目录后 Chrome 不会自动解密旧 Cookie；如果打开后仍提示登录 Facebook，请点击下方「补充导入 Cookie（免重登）」即可立刻在线！</>
                : <>已将 Chrome <strong>{result.dirName}{result.displayName && result.displayName !== result.dirName ? `（${result.displayName}）` : ''}</strong> 的登录会话复制到本软件独立账号目录，账号 <strong>{result.accountName}</strong> 已绑定使用本机 Google Chrome 启动。</>}
            </Note>
            <Field label="本软件账号独立目录路径">
              <div className="row wrap" style={{gap: 8}}>
                <code className="path-box break-all" style={{flex: 1}}>{result.profileDir}</code>
                <Button icon="folder" variant="small" onClick={() => run('accounts:reveal-profile', { id: result.accountId }, '已在文件管理器中打开账号配置目录')}>打开目录</Button>
              </div>
            </Field>
            <small className="muted">
              已复制 {result.copiedFiles || 0} 个会话文件（约 {Math.max(1, Math.round((result.copiedBytes || 0) / 1024 / 1024))} MB），原 Chrome 目录未被修改。
            </small>
            <div className="row wrap" style={{gap: 8, marginTop: 6}}>
              {result.appBoundEncrypted && <Button icon="upload" variant="primary" onClick={() => { setTargetMode('existing'); setTargetAccountId(result.accountId); setResult(null); setTab('cookie'); }}>补充导入 Cookie（免重登）</Button>}
              <Button icon="play" variant={result.appBoundEncrypted ? '' : 'primary'} onClick={() => { run('accounts:login', { id: result.accountId }, '已使用导入的 Chrome 配置启动验证'); onClose(); }}>打开浏览器验证登录</Button>
              <Button icon="globe" onClick={() => { run('accounts:open', { id: result.accountId, url: 'https://www.facebook.com/' }); onClose(); }}>直接打开浏览器</Button>
              <Button icon="folder" variant="ghost" onClick={() => run('accounts:reveal-profile', { id: result.accountId }, '已打开账号配置目录')}>打开账号目录</Button>
              <span className="spacer"/>
              <Button variant="ghost" onClick={onClose}>完成</Button>
            </div>
          </>
        )
      ) : (
        <>
          <div className="segmented import-mode-tabs" role="tablist" aria-label="免重登导入方式">
            <button type="button" role="tab" aria-selected={tab === 'cookie'} className={tab === 'cookie' ? 'active' : ''} onClick={() => setTab('cookie')}>
              方式一：导入 Facebook Cookie（免重登 · 推荐）
            </button>
            <button type="button" role="tab" aria-selected={tab === 'chrome'} className={tab === 'chrome' ? 'active' : ''} onClick={() => setTab('chrome')}>
              方式二：克隆 Chrome Profile 目录（如 Profile 48 / 130）
            </button>
          </div>

          {tab === 'cookie' ? (
            <>
              <Note>
                <strong>彻底解决新版 Chrome (127/136+) 无法直接解密默认目录 Cookie 的限制：</strong><br/>
                1. 在你电脑 Chrome 已登录 Facebook 的分身窗口（如 <code>Profile 130</code>）打开 <code>facebook.com</code>，用 <strong>Cookie-Editor / EditThisCookie / Get cookies.txt</strong> 等插件一键点击 <strong>Export → JSON</strong>（或导出 <code>cookies.txt</code>）；<br/>
                2. 粘贴到下方（或选文件），点击导入后软件会把 Cookie 永久写入<strong>本软件自己的独立账号目录</strong>，打开浏览器即可看到 FB 已直接登录，以后无需再输密码或二步验证！
              </Note>
              <Field label={<span className="row"><span>粘贴 Facebook Cookie（支持 JSON 数组 / Netscape cookies.txt / c_user=...; xs=... 字符串）</span><span className="spacer"/><Button type="button" icon="folder" variant="small" onClick={pickCookieFile}>选择 JSON / TXT 文件</Button></span>}>
                <textarea
                  className="cookie-textarea"
                  rows={6}
                  value={cookieText}
                  onChange={e => setCookieText(e.target.value)}
                  placeholder={'粘贴 Cookie-Editor 导出的 JSON 数组，例如：\n[{"name":"c_user","value":"1000...","domain":".facebook.com",...},{"name":"xs","value":"...","httpOnly":true,...}]\n也支持 Netscape cookies.txt 或 c_user=...; xs=...; 字符串'}
                  spellCheck="false"
                  autoComplete="off"
                />
                {cookieFileName && <small className="muted">已载入文件：{cookieFileName}</small>}
                <small className="muted">安全说明：仅导入官方 <code>facebook.com</code> 域名下的 Cookie 到软件独立账号目录，不会上传或记录 Cookie 原文。</small>
              </Field>
            </>
          ) : (
            <>
              {appBoundEncrypted && <Note tone="warning">
                <div className="stack" style={{gap: 8}}>
                  <span><strong>检测到本机 Chrome 启用了 Windows App-Bound Encryption (v20) 加密保护：</strong>新版 Google Chrome（127/136+）规定离开默认目录（<code>User Data</code>）后禁止解密默认目录复制出来的 v20 Cookie，因此克隆默认目录后打开 Facebook 仍会提示重新登录。<strong>如需导入后 FB 直接在线免重登，请改用「方式一：导入 Facebook Cookie」！</strong>（若是自定义目录/便携版 Chrome v10 配置则可直接克隆。）</span>
                  <div><Button type="button" icon="upload" variant="primary small" onClick={() => setTab('cookie')}>立即切换到「方式一：导入 Cookie（免重登）」</Button></div>
                </div>
              </Note>}
              {!chromeInstalled && <Note tone="warning">未检测到本机安装的 Google Chrome。请先安装 Google Chrome。</Note>}
              <Field label="本机 Chrome User Data 目录">
                <div className="row wrap" style={{gap: 8}}>
                  <code className="path-box break-all" style={{flex: 1}}>{userDataDir || '正在读取默认 Chrome 目录…'}</code>
                  <Button icon="folder" variant="small" onClick={pickChromeDir}>选择目录</Button>
                  <Button icon="refresh" variant="small ghost" disabled={loading} onClick={() => scanProfiles(userDataDir)}>刷新</Button>
                </div>
              </Field>

              <Field label={`选择要导入的 Chrome 分身编号（共 ${profiles.length} 个）`}>
                <input
                  type="search"
                  value={profileQuery}
                  onChange={e => setProfileQuery(e.target.value)}
                  placeholder="输入编号或名称快速定位（例如输入 48 或 130）…"
                  aria-label="搜索 Chrome 配置文件"
                />
                {scanError && <p className="inline-error">{scanError}</p>}
                {loading ? (
                  <small className="muted">正在扫描本机 Chrome 配置文件…</small>
                ) : filteredProfiles.length ? (
                  <div className="chrome-profile-list" role="listbox" aria-label="Chrome 配置文件列表">
                    {filteredProfiles.map(p => {
                      const active = p.dirName === selectedDirName;
                      return <button
                        key={p.dirName}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`chrome-profile-item ${active ? 'selected' : ''}`}
                        onClick={() => chooseProfile(p)}
                      >
                        <Icon name="globe" size={18}/>
                        <div className="chrome-profile-meta">
                          <strong>{p.dirName}{p.displayName && p.displayName !== p.dirName ? ` · ${p.displayName}` : ''}</strong>
                          <small>{p.userName || p.profilePath}</small>
                        </div>
                        <Badge tone={p.hasCookies ? (appBoundEncrypted ? 'orange' : 'green') : ''}>{p.hasCookies ? (appBoundEncrypted ? 'v20 加密 · 建议用 Cookie 导入' : '含登录会话') : '无 Cookie'}</Badge>
                      </button>;
                    })}
                  </div>
                ) : (
                  <small className="muted">{profiles.length ? '没有匹配的 Chrome 分身编号，请清空搜索词重试。' : '当前目录未发现 Default 或 Profile 数字编号文件夹，可点击上方“选择目录”。'}</small>
                )}
              </Field>
            </>
          )}

          <Field label="导入目标（存放在本软件独立账号目录中）">
            <div className="row wrap" style={{gap: 10, marginBottom: 8}}>
              <div className="segmented">
                <button type="button" className={targetMode === 'existing' ? 'active' : ''} disabled={!state.accounts.length} onClick={() => setTargetMode('existing')}>导入到已有账号</button>
                <button type="button" className={targetMode === 'new' ? 'active' : ''} onClick={() => setTargetMode('new')}>新建账号并导入</button>
              </div>
            </div>
            {targetMode === 'existing' ? (
              <select aria-label="选择目标软件账号" value={targetAccountId} onChange={e => setTargetAccountId(e.target.value)}>
                {state.accounts.map(a => <option key={a.id} value={a.id}>{a.name}{a.chromeProfile?.dirName ? `（${a.chromeProfile.dirName}）` : ''}{a.fbid ? ` · ID ${a.fbid}` : ''}</option>)}
              </select>
            ) : (
              <input
                aria-label="新建账号备注名称"
                value={newAccountName}
                onChange={e => { setNewAccountName(e.target.value); setNameTouched(true); }}
                placeholder="例如：Profile 130 主号"
              />
            )}
          </Field>

          {tab === 'cookie' ? (
            <>
              <label className="check">
                <input type="checkbox" checked={openAfterCookie} onChange={e => setOpenAfterCookie(e.target.checked)}/>
                导入后保持打开浏览器窗口，立即确认 Facebook 在线状态
              </label>
              <div className="row wrap" style={{gap: 8}}>
                <Button icon="upload" variant="primary" disabled={importing || !cookieText.trim()} onClick={handleImportCookies}>
                  {importing ? '正在写入 Cookie 并验证登录…' : '一键导入 Cookie 并验证在线'}
                </Button>
                <span className="spacer"/>
                <Button variant="ghost" disabled={importing} onClick={onClose}>取消</Button>
              </div>
            </>
          ) : (
            <>
              <Note>
                克隆目录前请先<strong>完全关闭电脑上正在运行的 Google Chrome</strong>；克隆仅读取原配置，不改动你的原 Chrome 分身。导入到软件目录后可随时点击账号卡片「打开路径」查看文件夹。
              </Note>
              <div className="row wrap" style={{gap: 8}}>
                <Button icon="upload" variant="primary" disabled={importing || loading || !selectedDirName || !chromeInstalled} onClick={handleImportChromeProfile}>
                  {importing ? '正在安全复制会话文件…' : `克隆 ${selectedDirName || '所选配置'} 到软件目录`}
                </Button>
                <span className="spacer"/>
                <Button variant="ghost" disabled={importing} onClick={onClose}>取消</Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  </Modal>;
}

export function AccountsView({query='',openModal}) {
  const{state,run,perform,notify,confirm,secretStatus,tasks}=useMuse();
  const syncAvatars=useAvatarSync();
  const [menu,setMenu]=useState(null);
  const [chromeImportTarget,setChromeImportTarget]=useState(null);
  const [viewMode,setViewMode]=useState(()=>state.settings.accountsViewMode||(typeof localStorage!=='undefined'?localStorage.getItem('muse.accountsViewMode'):null)||'card');
  const [localQuery,setLocalQuery]=useState('');
  const [groupFilterRaw,setGroupFilterRaw]=useState(()=>readSavedGroupFilter('accounts'));
  const [selectedAccounts,setSelectedAccounts]=useState([]);
  const [selectMode,setSelectMode]=useState(false);
  const toggleAccountSelectMode=()=>{if(selectMode)setSelectedAccounts([]);setSelectMode(v=>!v);};
  const [batchGroup,setBatchGroup]=useState('');
  // V8.1.35: 账号行内备注编辑 + 上下拖动排序
  const [editingNoteId,setEditingNoteId]=useState('');
  const [noteDraft,setNoteDraft]=useState('');
  const [draggingId,setDraggingId]=useState('');
  const [dragOver,setDragOver]=useState(null); // {id, pos: 'above' | 'below'}

  const groups=groupsForKind(state,'accounts');
  const accountGroupCounts=groupCountsForKind(state,'accounts');
  const ungroupedCount=state.accounts.filter(a=>!String(a.group||'').trim()).length;
  const groupFilter=resolveEffectiveGroupFilter(groupFilterRaw,groups);
  const setGroupFilter=v=>{const next=saveGroupFilter('accounts',v);setGroupFilterRaw(next);};
  const effectiveQuery=`${query} ${localQuery}`.trim().toLowerCase();
  const rows=state.accounts
    .filter(a=>!effectiveQuery||[a.name,a.email,a.fbid,a.role,a.group,a.note].join(' ').toLowerCase().includes(effectiveQuery))
    .filter(a=>groupFilter==='__all__'||(groupFilter==='__ungrouped__'?!String(a.group||'').trim():String(a.group||'').trim()===groupFilter));
  const active=tasks.filter(t=>['queued','running'].includes(t.status));
  const validSelected=selectedAccounts.filter(id=>state.accounts.some(a=>a.id===id));
  const loginTargetIds=validSelected.length?validSelected:rows.map(x=>x.id);

  async function setAccountViewMode(mode){
    setViewMode(mode);
    try{localStorage.setItem('muse.accountsViewMode',mode);}catch{}
    try{await perform('settings:save',{patch:{accountsViewMode:mode}});}catch{}
  }
  async function assignAccountGroups(ids, targetGroup){try{await perform('entities:assign-group',{kind:'accounts',ids,group:targetGroup},targetGroup?`已将 ${ids.length} 个账号移至“${targetGroup}”`:`已将 ${ids.length} 个账号移至“未分组”`);}catch(e){notify(e.message,'error');}}
  async function quickCreateAccountGroup(name){await perform('groups:manage',{kind:'accounts',action:'add',name},`已新建账号分组“${name}”`);}

  function startEditNote(account){
    setEditingNoteId(account.id);
    setNoteDraft(String(account.note||''));
  }
  async function saveAccountNote(account, nextText){
    const clean=String(nextText||'').trim().slice(0,300);
    setEditingNoteId('');
    if(clean===String(account.note||''))return;
    try{
      await perform('entity:save',{kind:'accounts',entity:{...account,note:clean}},clean?'账号备注已保存':'账号备注已清空');
    }catch(e){notify(e.message,'error');}
  }

  async function deleteAccount(account){
    const name=account?.name||account?.id||'账号';
    const ok=await confirm(
      `确定删除账号“${name}”吗？\n\n将自动关闭其浏览器并清除本机加密凭据、专页绑定与养号池引用；历史发布记录与数据分析会安全保留，待发排帖会自动转交给同专页其他正常账号。`,
      {title:'删除账号',confirmLabel:'确认删除',danger:true}
    );
    if(!ok)return false;
    try{
      const r=await perform('entity:delete',{kind:'accounts',id:account.id},'');
      setSelectedAccounts(prev=>prev.filter(x=>x!==account.id));
      const extras=[];
      if(r?.reassignedJobs)extras.push(`${r.reassignedJobs} 条待发排帖已自动转交给其他正常账号`);
      if(r?.pausedJobs)extras.push(`${r.pausedJobs} 条排帖因专页无其他绑定账号已暂停`);
      if(r?.preservedRecords)extras.push(`已保留 ${r.preservedRecords} 条历史发布记录`);
      notify(`账号“${name}”已删除${extras.length?`（${extras.join('；')}）`:''}`);
      return true;
    }catch(e){
      notify(e.message,'error');
      return false;
    }
  }

  async function batchDeleteAccounts(){
    if(!validSelected.length)return;
    const ok=await confirm(
      `确定删除所选 ${validSelected.length} 个账号吗？\n\n历史发布记录与数据分析会安全保留，待发排帖会自动转由同专页其他正常账号接手；正在执行中的账号会自动跳过。`,
      {title:'批量删除账号',confirmLabel:`删除 ${validSelected.length} 个账号`,danger:true}
    );
    if(!ok)return;
    let deleted=0,failed=0;
    const deletedIds=[];
    for(const id of validSelected){
      try{await perform('entity:delete',{kind:'accounts',id},'');deleted++;deletedIds.push(id);}
      catch{failed++;}
    }
    setSelectedAccounts(prev=>prev.filter(x=>!deletedIds.includes(x)));
    notify(`批量删除完成：已删除 ${deleted} 个账号${failed?`，${failed} 个因正在执行中已保留`:''}`,failed?'warn':'success');
  }

  async function commitReorder(nextVisibleIds){
    if(!Array.isArray(nextVisibleIds)||nextVisibleIds.length<2)return;
    const curIds=rows.map(a=>a.id);
    if(nextVisibleIds.length===curIds.length&&nextVisibleIds.every((id,i)=>id===curIds[i]))return;
    try{
      await perform('accounts:reorder',{ids:nextVisibleIds},'账号顺序已更新');
    }catch(e){notify(e.message,'error');}
  }

  function moveAccountStep(accountId, delta){
    const ids=rows.map(a=>a.id);
    const idx=ids.indexOf(accountId);
    const nextIdx=idx+delta;
    if(idx<0||nextIdx<0||nextIdx>=ids.length)return;
    const next=[...ids];
    const [moved]=next.splice(idx,1);
    next.splice(nextIdx,0,moved);
    commitReorder(next);
  }

  function handleDragStart(e, accountId){
    if(editingNoteId===accountId){e.preventDefault();return;}
    setDraggingId(accountId);
    setDragOver(null);
    try{e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',accountId);}catch{}
  }
  function handleDragOver(e, targetId){
    if(!draggingId||draggingId===targetId)return;
    e.preventDefault();
    try{e.dataTransfer.dropEffect='move';}catch{}
    const rect=e.currentTarget.getBoundingClientRect();
    const pos=(e.clientY-rect.top)<rect.height/2?'above':'below';
    setDragOver(prev=>(prev&&prev.id===targetId&&prev.pos===pos)?prev:{id:targetId,pos});
  }
  function handleDrop(e, targetId){
    e.preventDefault();
    const srcId=draggingId||(()=>{try{return e.dataTransfer.getData('text/plain');}catch{return '';}})();
    const dropPos=dragOver?.id===targetId?dragOver.pos:'above';
    setDraggingId('');
    setDragOver(null);
    if(!srcId||srcId===targetId)return;
    const ids=rows.map(a=>a.id);
    const fromIdx=ids.indexOf(srcId);
    if(fromIdx<0)return;
    const next=ids.filter(id=>id!==srcId);
    let insertIdx=next.indexOf(targetId);
    if(insertIdx<0)return;
    if(dropPos==='below')insertIdx+=1;
    next.splice(insertIdx,0,srcId);
    commitReorder(next);
  }
  function handleDragEnd(){
    setDraggingId('');
    setDragOver(null);
  }

  function renderIdentityPopover(account, boundPages, task){
    const cardAvatarEntity=activeIdentityAvatarEntity(account,state.pages);
    return <div className="identity-menu-wrap">
      <button className="identity-avatar-button" title="点头像切换发帖身份" disabled={!!task} onClick={e=>{e.stopPropagation();const r=e.currentTarget.getBoundingClientRect();setMenu(menu?.accountId===account.id?null:{accountId:account.id,top:r.bottom+6,left:Math.max(8,Math.min(r.left,window.innerWidth-350))})}}>
        <Avatar entity={cardAvatarEntity} size={viewMode==='list'?38:52}/>
        <span className="identity-avatar-caret">▾</span>
      </button>
      {menu?.accountId===account.id&&<>
        <button className="identity-menu-backdrop" aria-label="关闭身份菜单" onClick={()=>setMenu(null)}/>
        <div className="identity-menu" role="menu" style={{top:menu.top,left:menu.left}}>
          <div className="identity-menu-head">
            <Button icon="refresh" variant="small" onClick={()=>{setMenu(null);run('accounts:identities',{id:account.id},'正在读取 Facebook 全部可切换身份')}}>刷新 Facebook 身份列表</Button>
            <small>{account.identitiesCheckedAt?`上次读取 ${new Date(account.identitiesCheckedAt).toLocaleString()}${account.identitiesComplete?'':' · 列表可能未加载完'}`:'下方为已绑定资料，刷新后显示 Facebook 实际可切换身份。'}</small>
          </div>
          {(account.availableIdentities||[]).map(identity=>{
            const isCur=(account.currentIdentity?.id&&(sameId(identity.id,account.currentIdentity.id)||sameId(identity.pageId,account.currentIdentity.id)))||(!account.currentIdentity?.id&&identity.current);
            const matchedPage=state.pages.find(p=>sameId(p.id,identity.pageId)||sameId(p.id,identity.id)||(p.actingId&&sameId(p.actingId,identity.id)));
            return <button key={identity.key} className={`identity-menu-row ${isCur?'selected':''}`} onClick={()=>{setMenu(null);run('accounts:switch-identity',{id:account.id,identityKey:identity.key},'已开始核对所选 Facebook 身份')}}>
              <Avatar entity={identityOptionAvatarEntity(identity,account,state.pages)} size={36}/>
              <span><strong>{identity.name}</strong><small>{sameId(identity.id,account.fbid)?'个人账号':matchedPage?'已添加专页':'Facebook 可切换身份'}</small></span>
              {isCur&&<span className="identity-menu-check">✓</span>}
            </button>;
          })}
          {!account.availableIdentities?.length&&<>
            <button className={`identity-menu-row ${account.currentIdentity?.type==='personal'?'selected':''}`} onClick={()=>{setMenu(null);run('accounts:switch-identity',{id:account.id,pageId:''},'已开始切回个人账号')}}>
              <Avatar entity={account} size={36}/>
              <span><strong>{account.name}</strong><small>个人账号</small></span>
              {account.currentIdentity?.type==='personal'&&<span className="identity-menu-check">✓</span>}
            </button>
            {boundPages.map(p=><button key={p.id} className={`identity-menu-row ${account.currentIdentity?.type==='page'&&(sameId(account.currentIdentity?.id,p.id)||sameId(account.currentIdentity?.pageId,p.id)||(p.actingId&&sameId(account.currentIdentity?.id,p.actingId)))?'selected':''}`} onClick={()=>{setMenu(null);run('accounts:switch-identity',{id:account.id,pageId:p.id},'已开始切换身份')}}>
              <Avatar entity={p} size={36}/>
              <span><strong>{p.name}</strong><small>专页{p.fbName&&p.fbName!==p.name?` · ${p.fbName}`:''}</small></span>
              {account.currentIdentity?.type==='page'&&(sameId(account.currentIdentity?.id,p.id)||sameId(account.currentIdentity?.pageId,p.id)||(p.actingId&&sameId(account.currentIdentity?.id,p.actingId)))&&<span className="identity-menu-check">✓</span>}
            </button>)}
            {!boundPages.length&&<small className="muted identity-menu-empty">这个账号还没有绑定专页。可先刷新 Facebook 身份列表；发布前仍需在小组池绑定。</small>}
          </>}
        </div>
      </>}
    </div>;
  }

  return <>
    <SectionHead
      eyebrow="ACCOUNT CENTER"
      title="账号管理"
      description="每个账号使用独立浏览器资料，支持卡片/列表切换、快捷备注、上下拖动排序与安全删除。"
      actions={<>
        <div className="segmented" role="group" aria-label="账号显示模式">
          <button type="button" className={viewMode==='card'?'active':''} onClick={()=>setAccountViewMode('card')}>卡片</button>
          <button type="button" className={viewMode==='list'?'active':''} onClick={()=>setAccountViewMode('list')}>列表</button>
        </div>
        <Button icon="folder" variant="ghost" title="打开本软件存放所有账号浏览器缓存的目录" onClick={()=>run('cache:open',{kind:'profiles'},'已在文件管理器中打开账号浏览器缓存目录')}>浏览器缓存目录</Button>
        <Button icon="folder" onClick={()=>openModal({type:'groupManager',kind:'accounts'})}>分组设置</Button>
        <Button icon="lock" onClick={()=>setChromeImportTarget({open:true,account:null,tab:'cookie'})}>导入 Cookie（免重登）</Button>
        <Button icon="globe" onClick={()=>setChromeImportTarget({open:true,account:null,tab:'chrome'})}>从 Chrome 导入</Button>
        <Button icon="upload" onClick={()=>openModal({type:'import',kind:'accounts'})}>导入账号</Button>
        <Button icon="plus" variant="primary" onClick={()=>openModal({type:'account'})}>添加账号</Button>
      </>}
    />
    <div className="soft-banner">
      <div className="soft-banner-icon"><Icon name="shield" size={26}/></div>
      <div>
        <h3>先验证账号，再开始工作</h3>
        <p>{validSelected.length?`已勾选 ${validSelected.length} 个账号，点击右侧按钮将只登录验证所选账号。`:'支持按住 ⋮⋮ 上下拖动调整账号顺序，点击备注即可直接修改；点“批量勾选”可批量移动分组、验证或删除账号。'}</p>
      </div>
      <span className="spacer"/>
      <Button icon="play" variant={validSelected.length?'primary':''} disabled={!loginTargetIds.length||active.some(t=>['login','login_all','login-all'].includes(t.type))} onClick={()=>run('accounts:login-all',{ids:loginTargetIds},validSelected.length?`已加入 ${loginTargetIds.length} 个所选账号验证队列`:'已加入逐个验证队列')}>{validSelected.length?`逐个登录所选（${loginTargetIds.length} 个）`:`逐个登录当前列表（${rows.length} 个）`}</Button>
    </div>

    <div className="toolbar">
      <span className="date-range-label">账号分组</span>
      <SmartGroupSelect value={groupFilter} onChange={setGroupFilter} groups={groups} counts={accountGroupCounts} totalCount={state.accounts.length} ungroupedCount={ungroupedCount} includeAll variant="filter" ariaLabel="按分组筛选账号" onQuickCreate={quickCreateAccountGroup} onOpenManager={()=>openModal({type:'groupManager',kind:'accounts'})}/>
      <Search value={localQuery} onChange={setLocalQuery} placeholder="搜索账号名 / 邮箱 / ID / 备注…"/>
      {selectMode&&rows.length>0&&<label className="check"><input type="checkbox" checked={!!rows.length&&rows.every(a=>validSelected.includes(a.id))} onChange={e=>setSelectedAccounts(e.target.checked?selectAllIds(validSelected,rows.map(a=>a.id)):deselectIds(validSelected,rows.map(a=>a.id)))}/>选择当前列表</label>}
      {selectMode&&validSelected.length>0&&<span className="row nowrap">
        <Badge tone="blue">已选 {validSelected.length} 个</Badge>
        <SmartGroupSelect value={batchGroup} onChange={setBatchGroup} groups={groups} counts={accountGroupCounts} includeAll={false} variant="compact" ariaLabel="批量移动账号到分组" onQuickCreate={quickCreateAccountGroup}/>
        <Button icon="folder" variant="small" onClick={()=>assignAccountGroups(validSelected,batchGroup)}>移至分组</Button>
        <Button icon="trash" variant="small danger" onClick={batchDeleteAccounts}>批量删除（{validSelected.length}）</Button>
        <Button variant="small ghost" onClick={()=>setSelectedAccounts([])}>清空</Button>
      </span>}
      <span className="spacer"/>
      {rows.length>1&&<small className="muted">按住 ⋮⋮ 可上下拖动排序</small>}
      <Button icon="check" variant={selectMode?'primary small':'small'} onClick={toggleAccountSelectMode}>{selectMode?'退出勾选':'批量勾选'}</Button>
    </div>

    {rows.length?(viewMode==='list'?(
      <div className="table-wrap accounts-list-table">
        <table>
          <thead>
            <tr>
              <th style={{width:56}}>排序</th>
              {selectMode&&<th style={{width:36}}><input type="checkbox" aria-label="选择当前账号列表" checked={!!rows.length&&rows.every(a=>validSelected.includes(a.id))} onChange={e=>setSelectedAccounts(e.target.checked?selectAllIds(validSelected,rows.map(a=>a.id)):deselectIds(validSelected,rows.map(a=>a.id)))}/></th>}
              <th>账号与身份</th>
              <th>状态</th>
              <th>所属分组</th>
              <th style={{minWidth:200}}>备注（点击可编辑）</th>
              <th>绑定 / 凭据</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((account,idx)=>{
              const secrets=secretStatus.accounts?.[account.id]||{};
              const boundPages=resolveBoundPages(account.id,state.bindings,state.pages);
              const task=active.find(t=>t.accountId===account.id);
              const isSelected=selectMode&&validSelected.includes(account.id);
              const isCooldown=account.status==='account_restricted'||account.cooldown===true;
              const dragCls=`${draggingId===account.id?'account-row-dragging':''} ${dragOver?.id===account.id?(dragOver.pos==='above'?'drag-over-above':'drag-over-below'):''}`;
              return <tr
                key={account.id}
                draggable={editingNoteId!==account.id}
                onDragStart={e=>handleDragStart(e,account.id)}
                onDragOver={e=>handleDragOver(e,account.id)}
                onDrop={e=>handleDrop(e,account.id)}
                onDragEnd={handleDragEnd}
                className={`${selectMode?'selectable-row':''} ${isSelected?'selected':''} ${dragCls}`}
                onClick={e=>toggleOnCardClick(e,selectMode,()=>setSelectedAccounts(toggleIdList(validSelected,account.id)))}
              >
                <td>
                  <div className="account-drag-col">
                    <span className="account-drag-handle" title="按住上下拖动调整账号顺序" aria-label={`拖动排序 ${account.name}`}>⋮⋮</span>
                    <div className="account-move-btns">
                      <button type="button" className="account-move-btn" title="上移一位" disabled={idx===0} onClick={e=>{e.stopPropagation();moveAccountStep(account.id,-1);}}>↑</button>
                      <button type="button" className="account-move-btn" title="下移一位" disabled={idx===rows.length-1} onClick={e=>{e.stopPropagation();moveAccountStep(account.id,1);}}>↓</button>
                    </div>
                  </div>
                </td>
                {selectMode&&<td><input type="checkbox" aria-label={`勾选账号 ${account.name}`} checked={isSelected} onChange={()=>setSelectedAccounts(toggleIdList(validSelected,account.id))}/></td>}
                <td>
                  <div className="row">
                    {renderIdentityPopover(account,boundPages,task)}
                    <div className="account-list-name">
                      <div className="row wrap" style={{gap:6}}><strong>{account.name}</strong>{account.sessionImportedAt&&<Badge tone="green">Cookie 已导入</Badge>}{account.chromeProfile?.dirName&&<Badge tone="green">Chrome · {account.chromeProfile.dirName}</Badge>}</div>
                      <small>{account.email||'未填写登录账号'}{account.fbid?` · ID ${account.fbid}`:''}</small>
                      <small className="muted">{identityLabel(account)}</small>
                    </div>
                  </div>
                </td>
                <td>
                  <div className="stack" style={{gap:4}}>
                    <Status value={account.status}/>
                    {isCooldown&&<Button icon="refresh" variant="small primary" disabled={!!task} onClick={()=>run('accounts:restore',{id:account.id},`已解除“${account.name}”的受限冷却期，恢复正常使用`)}>解除冷却</Button>}
                    {task&&<small className="muted">{task.message||'执行中…'}</small>}
                  </div>
                </td>
                <td>
                  <SmartGroupSelect value={account.group||''} onChange={v=>assignAccountGroups([account.id],v)} groups={groups} counts={accountGroupCounts} includeAll={false} variant="compact" ariaLabel={`切换 ${account.name} 的分组`} onQuickCreate={quickCreateAccountGroup}/>
                </td>
                <td className="wrap-cell">
                  <AccountNoteInline account={account} editingId={editingNoteId} draft={noteDraft} onStart={startEditNote} onChange={setNoteDraft} onSave={saveAccountNote} onCancel={()=>setEditingNoteId('')} compact/>
                </td>
                <td>
                  <div className="stack" style={{gap:3}}>
                    <small>{boundPages.length} 个专页{account.role?` · ${account.role}`:''}</small>
                    <small className="muted">{secrets.password?'密码✓':'无密码'} · {secrets.totp?'2FA✓':'无2FA'}</small>
                  </div>
                </td>
                <td>
                  <div className="row wrap" style={{gap:6}}>
                    <Button icon="play" variant="small primary" disabled={!!task} onClick={()=>run('accounts:login',{id:account.id},'已启动账号验证')}>{task?'进行中':'登录验证'}</Button>
                    <Button icon="globe" variant="small ghost" onClick={()=>run('accounts:open',{id:account.id,url:'https://www.facebook.com/'})}>浏览器</Button>
                    <IconButton icon="folder" label="打开账号配置目录" onClick={()=>run('accounts:reveal-profile',{id:account.id},'已在文件管理器中打开账号配置目录')}/>
                    <IconButton icon="lock" label="导入 Facebook Cookie（免重登）" onClick={()=>setChromeImportTarget({open:true,account,tab:'cookie'})}/>
                    <IconButton icon="upload" label="从本机 Chrome Profile 导入登录" onClick={()=>setChromeImportTarget({open:true,account,tab:'chrome'})}/>
                    <IconButton icon="edit" label="编辑账号和凭据" onClick={()=>openModal({type:'account',entity:account})}/>
                    <IconButton icon="refresh" label="刷新账号头像" onClick={()=>syncAvatars('accounts',[account.id])}/>
                    <Button icon="trash" variant="small danger" onClick={()=>deleteAccount(account)}>删除</Button>
                  </div>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    ):(
      <div className="entity-grid">
        {rows.map((account,idx)=>{
          const secrets=secretStatus.accounts?.[account.id]||{};
          const boundPages=resolveBoundPages(account.id,state.bindings,state.pages);
          const task=active.find(t=>t.accountId===account.id);
          const isSelected=selectMode&&validSelected.includes(account.id);
          const dragCls=`${draggingId===account.id?'account-row-dragging':''} ${dragOver?.id===account.id?(dragOver.pos==='above'?'drag-over-above':'drag-over-below'):''}`;
          return <Card
            key={account.id}
            draggable={editingNoteId!==account.id}
            onDragStart={e=>handleDragStart(e,account.id)}
            onDragOver={e=>handleDragOver(e,account.id)}
            onDrop={e=>handleDrop(e,account.id)}
            onDragEnd={handleDragEnd}
            className={`account-card ${selectMode?'selectable':''} ${isSelected?'selected':''} ${dragCls}`}
            onClick={e=>toggleOnCardClick(e,selectMode,()=>setSelectedAccounts(toggleIdList(validSelected,account.id)))}
          >
            <div className="account-card-select-bar">
              <span className="account-drag-handle" title="按住上下拖动调整账号顺序" aria-label={`拖动排序 ${account.name}`}>⋮⋮</span>
              <div className="account-move-btns inline">
                <button type="button" className="account-move-btn" title="上移" disabled={idx===0} onClick={e=>{e.stopPropagation();moveAccountStep(account.id,-1);}}>↑</button>
                <button type="button" className="account-move-btn" title="下移" disabled={idx===rows.length-1} onClick={e=>{e.stopPropagation();moveAccountStep(account.id,1);}}>↓</button>
              </div>
              {selectMode&&<label className="check"><input type="checkbox" aria-label={`勾选账号 ${account.name}`} checked={isSelected} onChange={()=>setSelectedAccounts(toggleIdList(validSelected,account.id))}/><span>{isSelected?'已勾选':'勾选'}</span></label>}
              <span className="spacer"/>
              <IconButton icon="refresh" label="刷新账号头像" onClick={()=>syncAvatars('accounts',[account.id])}/>
              <IconButton icon="edit" label="编辑账号和凭据" onClick={()=>openModal({type:'account',entity:account})}/>
              <IconButton icon="trash" label="删除账号" onClick={()=>deleteAccount(account)}/>
            </div>
            <div className="row">
              {renderIdentityPopover(account,boundPages,task)}
              <div className="entity-name"><h3>{account.name}</h3><small>{account.email||'未填写登录账号'}</small></div>
            </div>
            <div className="row wrap"><Status value={account.status}/>{account.sessionImportedAt&&<Badge tone="green">Cookie 已导入</Badge>}{account.chromeProfile?.dirName&&<Badge tone="green">Chrome · {account.chromeProfile.dirName}</Badge>}{account.role&&<Badge>{account.role}</Badge>}{account.group?<Badge tone="blue">{account.group}</Badge>:<Badge tone="gray">未分组</Badge>}<span className="spacer"/><small>{boundPages.length} 个专页</small></div>
            <div className="inline-group-row"><small className="muted">分组</small><SmartGroupSelect value={account.group||''} onChange={v=>assignAccountGroups([account.id],v)} groups={groups} counts={accountGroupCounts} includeAll={false} variant="compact" ariaLabel="账号分组" onQuickCreate={quickCreateAccountGroup}/></div>
            <AccountNoteInline account={account} editingId={editingNoteId} draft={noteDraft} onStart={startEditNote} onChange={setNoteDraft} onSave={saveAccountNote} onCancel={()=>setEditingNoteId('')}/>
            <div className="secret-state"><span><Icon name="lock" size={14}/>{secrets.password?'密码已保存':'密码未设置'}</span><span>{secrets.totp?'二步验证已设置':'未设置验证器'}</span></div>
            {account.fbid&&<small className="muted">核对身份 ID · {account.fbid}</small>}
            <small className="muted">{identityLabel(account)}</small>
            {account.avatarError&&<p className="inline-error">{account.avatarError}</p>}
            {!account.avatarMedia&&<small className="muted">账号头像按 Facebook 账号 ID 自动获取（也可在编辑账号里粘贴图片链接）。</small>}
            {task&&<p className="task-snippet"><span className="task-dot active"/>{task.message||'账号任务正在运行…'}</p>}
            {(account.status==='account_restricted'||account.cooldown===true)?<div className="account-cooldown-box" role="alert"><div className="row wrap"><Icon name="alert" size={16}/><strong>受限冷却中 · 已暂停自动发帖与养号</strong></div><small>{account.restrictedReason||account.loginMessage||account.message||'Facebook 提示账号出现异常活动或需要身份验证，该专页待发帖文已自动转由同专页其他正常账号发布。'}</small><Button icon="refresh" variant="small primary" disabled={!!task} onClick={()=>run('accounts:restore',{id:account.id},`已解除“${account.name}”的受限冷却期，恢复正常使用`)}>解除冷却 · 恢复账号</Button></div>:(account.loginMessage||account.message)&&<p className={account.status==='verified'?'muted':'inline-error'}>{account.loginMessage||account.message}</p>}
            {state.jobs.some(j=>j.account===account.id&&['awaiting_review','needs_review'].includes(j.status))&&<p className="muted">有其他排帖需要核查发布结果；账号验证不代表那些排帖已经发布。</p>}
            {boundPages.length>0&&<small className="muted">点账号头像可刷新 Facebook 可切换身份并选择；切换后卡片头像会同步显示当前身份头像。</small>}
            <Button icon="play" variant="primary full" disabled={!!task} onClick={()=>run('accounts:login',{id:account.id},'已启动账号验证')}>{task?'任务进行中…':'启动登录 / 验证'}</Button>
            <div className="row wrap" style={{gap:6}}><Button icon="globe" variant="small ghost" onClick={()=>run('accounts:open',{id:account.id,url:'https://www.facebook.com/'})}>打开浏览器</Button><Button icon="eye" variant="small ghost" onClick={()=>run('accounts:focus',{id:account.id})}>查看操作窗口</Button><Button icon="folder" variant="small ghost" title="打开该账号在软件目录里的浏览器配置路径" onClick={()=>run('accounts:reveal-profile',{id:account.id},'已在文件管理器中打开账号配置目录')}>打开路径</Button><Button icon="lock" variant="small ghost" title="粘贴 Chrome 导出的 Facebook Cookie，写入独立目录免重登" onClick={()=>setChromeImportTarget({open:true,account,tab:'cookie'})}>导入 Cookie</Button><Button icon="upload" variant="small ghost" title="从本机 Chrome 选择 Profile 编号克隆配置" onClick={()=>setChromeImportTarget({open:true,account,tab:'chrome'})}>导入 Chrome</Button><Button variant="small ghost" onClick={()=>run('accounts:close',{id:account.id},'已请求关闭账号浏览器')}>关闭</Button><span className="spacer"/><Button icon="trash" variant="small danger" onClick={()=>deleteAccount(account)}>删除</Button></div>
          </Card>;
        })}
      </div>
    )):(
      <Card><Empty icon="account" title={state.accounts.length?'没有匹配的账号':'管理你的 Facebook 账号'} description={state.accounts.length?'试试调整筛选分组或搜索关键字。':'添加账号名、密码和可选的二步验证器密钥，然后启动登录验证，或直接导入 Facebook Cookie 免重登。'} action={state.accounts.length?<Button onClick={()=>{setGroupFilter('__all__');setLocalQuery('');}}>查看全部账号</Button>:<div className="row wrap" style={{gap:8,justifyContent:'center'}}><Button variant="primary" icon="plus" onClick={()=>openModal({type:'account'})}>添加第一个账号</Button><Button icon="lock" onClick={()=>setChromeImportTarget({open:true,account:null,tab:'cookie'})}>导入 Cookie（免重登）</Button><Button icon="globe" onClick={()=>setChromeImportTarget({open:true,account:null,tab:'chrome'})}>从 Chrome 导入</Button></div>}/></Card>
    )}
    <Card title="账号任务进度" className="space-top"><TaskProgress tasks={tasks.filter(t=>['login','login_all','login-all','open','switch-identity','list-identities','capture-avatar'].includes(t.type))} compact/></Card>
    {chromeImportTarget?.open&&<ChromeProfileImportModal initialAccount={chromeImportTarget.account} initialTab={chromeImportTarget.tab||'cookie'} onClose={()=>setChromeImportTarget(null)}/>}
  </>;
}

// V8.1.39/V8.1.40: 专页小组池列表模式（紧凑清爽 8 列布局，无竖排折行与截断；支持勾选、上下拖动排序、人数/发布统计与一键跳转小组）。
function PoolGroupsListTable({
  rows,
  stats,
  state,
  groupIds,
  onToggle,
  onToggleAll,
  groupOptions,
  groupCounts,
  onAssignGroup,
  onQuickCreateGroup,
  openModal,
  run,
  draggingId,
  dragOver,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveStep,
}) {
  const zone = state.settings.timezone;
  const allChecked = !!rows.length && rows.every(g => groupIds.includes(g.id));
  return <div className="table-wrap pool-groups-list-table">
    <table>
      <thead>
        <tr>
          <th style={{width: 56}}>排序</th>
          <th style={{width: 34}}>
            <input type="checkbox" aria-label="全选当前小组池列表" checked={allChecked} onChange={e => onToggleAll(e.target.checked)} />
          </th>
          <th style={{minWidth: 240}}>小组名称与链接</th>
          <th style={{width: 148}}>所属分组</th>
          <th style={{width: 108}}>小组人数</th>
          <th style={{width: 164}}>已加入专页</th>
          <th style={{width: 132}}>发布记录</th>
          <th style={{width: 108}}>操作</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((g, idx) => {
          const checked = groupIds.includes(g.id);
          const pages = stats.pageNames.get(g.id) || [];
          const allPageNames = pages.map(p => p.name).join('、');
          const published = stats.publishedCount.get(g.id) || 0;
          const last = stats.lastPublishedAt.get(g.id);
          const linkUrl = groupLinkOf(g);
          const dragCls = `${draggingId === g.id ? 'account-row-dragging' : ''} ${dragOver?.id === g.id ? (dragOver.pos === 'above' ? 'drag-over-above' : 'drag-over-below') : ''}`;
          return <tr
            key={g.id}
            draggable
            onDragStart={e => onDragStart(e, g.id)}
            onDragOver={e => onDragOver(e, g.id)}
            onDrop={e => onDrop(e, g.id)}
            onDragEnd={onDragEnd}
            className={`selectable-row ${checked ? 'selected' : ''} ${dragCls}`}
            onClick={e => toggleOnCardClick(e, true, () => onToggle(g.id))}
          >
            <td>
              <div className="account-drag-col">
                <span className="account-drag-handle" title="按住上下拖动调整小组顺序" aria-label={`拖动排序 ${g.name}`}>⋮⋮</span>
                <div className="account-move-btns">
                  <button type="button" className="account-move-btn" title="上移一位" disabled={idx === 0} onClick={e => { e.stopPropagation(); onMoveStep(g.id, -1); }}>↑</button>
                  <button type="button" className="account-move-btn" title="下移一位" disabled={idx === rows.length - 1} onClick={e => { e.stopPropagation(); onMoveStep(g.id, 1); }}>↓</button>
                </div>
              </div>
            </td>
            <td>
              <input type="checkbox" aria-label={`勾选小组 ${g.name}`} checked={checked} onChange={() => onToggle(g.id)} />
            </td>
            <td>
              <div className="pool-group-main">
                <Avatar entity={g} size={38} />
                <div className="pool-group-title-col">
                  <div className="pool-group-name-line">
                    <strong title={g.name}>{g.name}</strong>
                    {g.tag && <Badge tone="blue">{g.tag}</Badge>}
                  </div>
                  <div className="pool-group-sub-line">
                    <code>{g.id}</code>
                    {linkUrl && <>
                      <span className="pool-sub-dot">·</span>
                      <a
                        className="pool-inline-link"
                        href={linkUrl}
                        title={`左键打开小组，右键可复制链接：${linkUrl}`}
                        onContextMenu={e => e.stopPropagation()}
                        onClick={e => { e.preventDefault(); e.stopPropagation(); run('external:open', {url: linkUrl}); }}
                      >{linkUrl.replace(/^https?:\/\/(www\.)?/i, '')}</a>
                    </>}
                  </div>
                </div>
              </div>
            </td>
            <td>
              <SmartGroupSelect
                value={g.group || ''}
                onChange={v => onAssignGroup([g.id], v)}
                groups={groupOptions}
                counts={groupCounts}
                includeAll={false}
                variant="compact"
                ariaLabel={`切换 ${g.name} 的分组`}
                onQuickCreate={onQuickCreateGroup}
              />
            </td>
            <td className="metric pool-member-cell" title={g.memberCountUpdatedAt ? `人数最近更新 ${new Date(g.memberCountUpdatedAt).toLocaleString()}` : '未记录人数更新时间'}>
              <strong>{formatMemberCount(g)}</strong>
            </td>
            <td>
              {pages.length ? (
                <div className="pool-pages-compact" title={`已加入 ${pages.length} 个专页：${allPageNames}`}>
                  <span className="pool-page-chip">{pages[0].name}</span>
                  {pages.length > 1 && <Badge tone="blue">+{pages.length - 1}</Badge>}
                </div>
              ) : (
                <span className="muted">未加入</span>
              )}
            </td>
            <td>
              <div className="pool-pub-cell">
                {published > 0 ? <Badge tone="green">已发布 {published} 次</Badge> : <Badge>未发布</Badge>}
                {last && <small>{displayDateTime(last, zone)}</small>}
              </div>
            </td>
            <td>
              <div className="row nowrap pool-row-actions">
                {linkUrl && <Button icon="globe" variant="small ghost" title={`打开小组：${g.name}`} onClick={() => run('external:open', {url: linkUrl})}>跳转</Button>}
                <IconButton icon="edit" label={`编辑小组：${g.name}`} onClick={() => openModal({type: 'entity', kind: 'groups', entity: g})} />
              </div>
            </td>
          </tr>;
        })}
      </tbody>
    </table>
    {!rows.length && <Empty compact icon="groups" title="没有匹配的小组" description="试试调整分组筛选、勾选状态或搜索关键字。" />}
  </div>;
}

export function RelationsView({openModal}) {
  const {state, run, perform, notify, confirm} = useMuse();
  const [page, setPage] = useState('');
  const [groupIds, setGroups] = useState([]);
  const [accountIds, setAccounts] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const [poolViewMode, setPoolViewModeState] = useState(() => state.settings.poolsViewMode || (typeof localStorage !== 'undefined' ? localStorage.getItem('muse.poolsViewMode') : null) || 'card');
  const [poolSort, setPoolSort] = useState('manual');
  const [groupFilterRaw, setGroupFilterRaw] = useState('__all__');
  const [onlySelectedGroups, setOnlySelectedGroups] = useState(false);
  const [openingBatch, setOpeningBatch] = useState(false);
  const [draggingGroupId, setDraggingGroupId] = useState('');
  const [dragOverGroup, setDragOverGroup] = useState(null);

  useEffect(() => {
    if (!state.pages.some(p => p.id === page)) {
      setPage(state.pages[0]?.id || '');
      setDirty(false);
    }
  }, [state.pages, page]);
  useEffect(() => {
    if (!dirty) {
      setGroups(state.pools.filter(p => p.page === page && p.enabled !== false).map(p => p.group));
      setAccounts(resolveBoundAccounts(page, state.bindings, state.accounts).map(a => a.id));
    }
  }, [page, state.revision, dirty]);

  const toggle = (id, rows, setter) => {
    setter(rows.includes(id) ? rows.filter(x => x !== id) : [...rows, id]);
    setDirty(true);
  };
  const selected = state.pages.find(p => p.id === page);
  const stats = useMemo(() => groupStats(state), [state]);
  const zone = state.settings.timezone;
  const groupOptions = groupsForKind(state, 'groups');
  const groupCounts = groupCountsForKind(state, 'groups');
  const ungroupedCount = state.groups.filter(g => !String(g.group || '').trim()).length;
  const groupFilter = resolveEffectiveGroupFilter(groupFilterRaw, groupOptions);

  const filteredGroups = state.groups
    .filter(g => matchGroup(g, filter))
    .filter(g => groupFilter === '__all__' || (groupFilter === '__ungrouped__' ? !String(g.group || '').trim() : String(g.group || '').trim() === groupFilter))
    .filter(g => !onlySelectedGroups || groupIds.includes(g.id));
  const groups = useMemo(() => sortPoolGroupRows(filteredGroups, {sortKey: poolSort, selectedIds: groupIds, stats}), [filteredGroups, poolSort, groupIds, stats]);
  const selectedPoolGroups = state.groups.filter(g => groupIds.includes(g.id));

  async function setPoolViewMode(mode) {
    setPoolViewModeState(mode);
    try { localStorage.setItem('muse.poolsViewMode', mode); } catch {}
    try { await perform('settings:save', {patch: {poolsViewMode: mode}}); } catch {}
  }
  async function assignPoolGroupFolder(ids, targetGroup) {
    try {
      await perform('entities:assign-group', {kind: 'groups', ids, group: targetGroup}, targetGroup ? `已将小组移至“${targetGroup}”` : '已将小组移至“未分组”');
    } catch (e) { notify(e.message, 'error'); }
  }
  async function quickCreatePoolGroupFolder(name) {
    await perform('groups:manage', {kind: 'groups', action: 'add', name}, `已新建小组分组“${name}”`);
  }
  async function commitGroupReorder(nextVisibleIds) {
    if (!Array.isArray(nextVisibleIds) || nextVisibleIds.length < 2) return;
    const curIds = groups.map(g => g.id);
    if (poolSort === 'manual' && nextVisibleIds.length === curIds.length && nextVisibleIds.every((id, i) => id === curIds[i])) return;
    try {
      if (poolSort !== 'manual') setPoolSort('manual');
      await perform('groups:reorder', {ids: nextVisibleIds}, '小组顺序已更新');
    } catch (e) { notify(e.message, 'error'); }
  }
  function moveGroupStep(groupId, delta) {
    const ids = groups.map(g => g.id);
    const idx = ids.indexOf(groupId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(idx, 1);
    next.splice(nextIdx, 0, moved);
    commitGroupReorder(next);
  }
  function handleGroupDragStart(e, groupId) {
    setDraggingGroupId(groupId);
    setDragOverGroup(null);
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', groupId); } catch {}
  }
  function handleGroupDragOver(e, targetId) {
    if (!draggingGroupId || draggingGroupId === targetId) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch {}
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = (e.clientY - rect.top) < rect.height / 2 ? 'above' : 'below';
    setDragOverGroup(prev => (prev && prev.id === targetId && prev.pos === pos) ? prev : {id: targetId, pos});
  }
  function handleGroupDrop(e, targetId) {
    e.preventDefault();
    const srcId = draggingGroupId || (() => { try { return e.dataTransfer.getData('text/plain'); } catch { return ''; } })();
    const dropPos = dragOverGroup?.id === targetId ? dragOverGroup.pos : 'above';
    setDraggingGroupId('');
    setDragOverGroup(null);
    if (!srcId || srcId === targetId) return;
    const next = reorderIdList(groups.map(g => g.id), srcId, targetId, dropPos);
    commitGroupReorder(next);
  }
  function handleGroupDragEnd() {
    setDraggingGroupId('');
    setDragOverGroup(null);
  }
  async function copySelectedPoolGroups() {
    if (!selectedPoolGroups.length) { notify('请先勾选至少一个小组后再复制', 'warn'); return; }
    const tsv = formatPoolGroupsForSheet(selectedPoolGroups);
    await run('clipboard:copy', {text: tsv}, `已复制“${selected?.name || page}”的 ${selectedPoolGroups.length} 个已选小组（含 =IMAGE() 头像公式，可直接粘贴到表格）`);
  }
  async function openSelectedPoolGroups() {
    const urls = selectedPoolGroups.map(g => groupLinkOf(g)).filter(Boolean);
    if (!urls.length) { notify('请先勾选至少一个小组后再一键打开', 'warn'); return; }
    const limited = urls.slice(0, 50);
    if (urls.length > 15) {
      const ok = await confirm(
        urls.length > 50
          ? `当前共勾选了 ${urls.length} 个小组，单次最多同时打开前 50 个，将在上一个激活的浏览器窗口中批量打开这 50 个小组标签页，是否继续？`
          : `将在上一个激活的浏览器窗口中同时打开 ${urls.length} 个已勾选小组标签页，是否继续？`,
        {title: '一键打开已选小组', confirmLabel: `打开 ${limited.length} 个小组`}
      );
      if (!ok) return;
    }
    setOpeningBatch(true);
    try {
      const res = await perform('external:open-batch', {urls: limited, pageId: page, prefer: 'auto'});
      const count = res?.opened || limited.length;
      if (res?.target === 'account-browser' && res?.accountName) {
        notify(`已在上一个激活的账号浏览器「${res.accountName}」窗口中打开 ${count} 个已选小组`);
      } else {
        notify(`已在上一个激活的浏览器窗口中打开 ${count} 个已选小组`);
      }
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setOpeningBatch(false);
    }
  }
  async function save() {
    setSaving(true);
    try {
      const orderedGroupIds = state.groups.filter(g => groupIds.includes(g.id)).map(g => g.id);
      await perform('pool:set', {page, groupIds: orderedGroupIds});
      await perform('bindings:set', {page, accountIds});
      setDirty(false);
      notify('小组池与账号绑定已保存');
    } catch (e) {
      notify(e.message, 'error');
    } finally {
      setSaving(false);
    }
  }
  return <>
    <SectionHead
      eyebrow="PAGE CONNECTIONS"
      title="专页小组池"
      description="给每个专页指定可发布的小组和可使用的 Facebook 账号，支持卡片/列表切换、上下拖动排序、查看人数统计及一键跳转小组。"
      actions={<Button icon="check" variant="primary" disabled={!page || saving || !dirty} onClick={save}>{saving ? '保存中…' : '保存当前专页配置'}</Button>}
    />
    {!state.pages.length ? (
      <Card><Empty icon="page" title="先添加专页" description="有了专页后，才能设置它的小组池与账号绑定。" action={<Button variant="primary" onClick={() => openModal({type: 'entity', kind: 'pages'})}>添加专页</Button>} /></Card>
    ) : (
      <div className="relations-layout">
        <Card className="page-list">
          {state.pages.map(p => <button key={p.id} className={`page-row ${page === p.id ? 'selected' : ''}`} onClick={async () => {
            if (dirty && !(await confirm('当前小组池有未保存更改。切换专页会放弃这些更改，是否继续？', {title: '放弃未保存更改', confirmLabel: '继续切换'}))) return;
            setPage(p.id);
            setDirty(false);
          }}>
            <Avatar entity={p} size={36} />
            <span>
              <strong>{p.name}</strong>
              <small>{state.pools.filter(x => x.page === p.id && x.enabled !== false).length} 个小组</small>
            </span>
            <Icon name="chevron" size={15} />
          </button>)}
        </Card>
        <div className="stack">
          <div className="row selected-page">
            <Avatar entity={selected} size={48} />
            <div>
              <h2>{selected?.name}</h2>
              <small>为这个专页选择发布范围</small>
            </div>
            <span className="spacer" />
            {dirty && <Badge tone="orange">更改未保存</Badge>}
          </div>
          <Card title="绑定 Facebook 账号" description="排帖时从这些账号中选择，软件会核对目标专页身份。" actions={<Badge>{accountIds.length} 个已选择</Badge>}>
            <div className="check-grid pad">
              {state.accounts.map(a => <label key={a.id} className={`check-card ${accountIds.includes(a.id) ? 'selected' : ''}`}>
                <input type="checkbox" checked={accountIds.includes(a.id)} onChange={() => toggle(a.id, accountIds, setAccounts)} />
                <Avatar entity={activeIdentityAvatarEntity(a,state.pages)} size={36}/>
                <span><strong>{a.name}</strong><small>{a.email || a.fbid || '未设置登录账号'}</small></span>
                <Status value={a.status} />
              </label>)}
              {!state.accounts.length && <Empty compact icon="account" title="还没有账号" action={<Button onClick={() => openModal({type: 'account'})}>添加账号</Button>} />}
            </div>
          </Card>
          <Card
            title="这个专页的小组池"
            description="勾选后，小组会出现在帖文库的排帖选择里。支持卡片/列表切换、按住 ⋮⋮ 上下拖动排序、在链接上右键复制链接、只看本专页已选小组及一键在浏览器中打开全部已选小组。"
            actions={<div className="row wrap">
              <div className="segmented" role="group" aria-label="小组池显示模式">
                <button type="button" className={poolViewMode === 'card' ? 'active' : ''} onClick={() => setPoolViewMode('card')}>卡片</button>
                <button type="button" className={poolViewMode === 'list' ? 'active' : ''} onClick={() => setPoolViewMode('list')}>列表</button>
              </div>
              <Button icon="globe" variant="small" disabled={!selectedPoolGroups.length || openingBatch} title="把本专页已勾选的小组全部在上一个激活的浏览器窗口中打开" onClick={openSelectedPoolGroups}>{openingBatch ? '正在打开…' : `一键打开已选小组${selectedPoolGroups.length ? `（${selectedPoolGroups.length}）` : ''}`}</Button>
              <Button icon="copy" variant="small primary" disabled={!selectedPoolGroups.length} onClick={copySelectedPoolGroups}>一键复制已选小组{selectedPoolGroups.length ? `（${selectedPoolGroups.length}）` : ''}</Button>
              <Badge tone="blue">{groupIds.length} 个已选择</Badge>
            </div>}
          >
            <div className="toolbar pad">
              <SmartGroupSelect
                value={groupFilter}
                onChange={setGroupFilterRaw}
                groups={groupOptions}
                counts={groupCounts}
                totalCount={state.groups.length}
                ungroupedCount={ungroupedCount}
                includeAll
                variant="filter"
                ariaLabel="按分组筛选小组池"
                onQuickCreate={quickCreatePoolGroupFolder}
                onOpenManager={() => openModal({type: 'groupManager', kind: 'groups'})}
              />
              <Search value={filter} onChange={setFilter} placeholder="搜索小组名称、小组 ID 或自定义标签" />
              <label className={`check pool-only-selected-toggle ${onlySelectedGroups ? 'active' : ''}`} title="勾选后仅显示当前专页下已勾选的全部小组">
                <input type="checkbox" aria-label="只显示本专页已勾选的小组" checked={onlySelectedGroups} onChange={e => setOnlySelectedGroups(e.target.checked)} />
                <span>只显示本专页已勾选（{groupIds.length}）</span>
              </label>
              <select className="compact-select" aria-label="小组池排序" value={poolSort} onChange={e => setPoolSort(e.target.value)}>
                <option value="manual">自定义顺序（拖动排序）</option>
                <option value="selected-first">已选在前</option>
                <option value="member-desc">人数从多到少</option>
                <option value="member-asc">人数从少到多</option>
                <option value="published-desc">发布次数多在前</option>
                <option value="recent-desc">最近发布在前</option>
                <option value="name">按名称</option>
              </select>
              <span className="spacer" />
              {groups.length > 1 && <small className="muted">按住 ⋮⋮ 可上下拖动排序</small>}
              <Button variant="small" onClick={() => { setGroups(selectAllIds(groupIds, groups.map(g => g.id))); setDirty(true); }} disabled={!groups.length}>选择当前列表</Button>
              <Button variant="small ghost" onClick={() => { setGroups(deselectIds(groupIds, groups.map(g => g.id))); setDirty(true); }} disabled={!groups.some(g => groupIds.includes(g.id))}>取消当前列表</Button>
              <Button variant="small ghost" onClick={() => { setGroups([]); setDirty(true); }} disabled={!groupIds.length}>清空</Button>
            </div>
            {!state.groups.length ? (
              <div className="pad top0"><Empty compact icon="groups" title="还没有小组" action={<Button onClick={() => openModal({type: 'import', kind: 'groups'})}>导入小组</Button>} /></div>
            ) : poolViewMode === 'list' ? (
              <div className="pad top0">
                <PoolGroupsListTable
                  rows={groups}
                  stats={stats}
                  state={state}
                  groupIds={groupIds}
                  onToggle={id => toggle(id, groupIds, setGroups)}
                  onToggleAll={checked => { setGroups(checked ? selectAllIds(groupIds, groups.map(g => g.id)) : deselectIds(groupIds, groups.map(g => g.id))); setDirty(true); }}
                  groupOptions={groupOptions}
                  groupCounts={groupCounts}
                  onAssignGroup={assignPoolGroupFolder}
                  onQuickCreateGroup={quickCreatePoolGroupFolder}
                  openModal={openModal}
                  run={run}
                  draggingId={draggingGroupId}
                  dragOver={dragOverGroup}
                  onDragStart={handleGroupDragStart}
                  onDragOver={handleGroupDragOver}
                  onDrop={handleGroupDrop}
                  onDragEnd={handleGroupDragEnd}
                  onMoveStep={moveGroupStep}
                />
              </div>
            ) : (
              <div className="pool-card-grid pad top0">
                {groups.map((g, idx) => {
                  const checked = groupIds.includes(g.id);
                  const linkUrl = groupLinkOf(g);
                  const pages = stats.pageNames.get(g.id) || [];
                  const published = stats.publishedCount.get(g.id) || 0;
                  const last = stats.lastPublishedAt.get(g.id);
                  const dragCls = `${draggingGroupId === g.id ? 'account-row-dragging' : ''} ${dragOverGroup?.id === g.id ? (dragOverGroup.pos === 'above' ? 'drag-over-above' : 'drag-over-below') : ''}`;
                  return <div
                    key={g.id}
                    draggable
                    onDragStart={e => handleGroupDragStart(e, g.id)}
                    onDragOver={e => handleGroupDragOver(e, g.id)}
                    onDrop={e => handleGroupDrop(e, g.id)}
                    onDragEnd={handleGroupDragEnd}
                    className={`pool-group-card ${checked ? 'selected' : ''} ${dragCls}`}
                    onClick={e => toggleOnCardClick(e, true, () => toggle(g.id, groupIds, setGroups))}
                  >
                    <div className="row pool-card-head">
                      <input type="checkbox" aria-label={`勾选小组 ${g.name}`} checked={checked} onChange={() => toggle(g.id, groupIds, setGroups)} />
                      <span className="account-drag-handle" title="按住上下拖动调整小组顺序" aria-label={`拖动排序 ${g.name}`}>⋮⋮</span>
                      <Avatar entity={g} size={42} />
                      <div className="entity-name">
                        <strong>{g.name}</strong>
                        <code>{g.id}</code>
                      </div>
                      <div className="account-move-btns inline">
                        <button type="button" className="account-move-btn" title="上移一位" disabled={idx === 0} onClick={e => { e.stopPropagation(); moveGroupStep(g.id, -1); }}>↑</button>
                        <button type="button" className="account-move-btn" title="下移一位" disabled={idx === groups.length - 1} onClick={e => { e.stopPropagation(); moveGroupStep(g.id, 1); }}>↓</button>
                      </div>
                      <IconButton icon="edit" label={`编辑小组：${g.name}`} onClick={() => openModal({type: 'entity', kind: 'groups', entity: g})} />
                    </div>
                    {linkUrl && <a
                      className="group-card-link"
                      href={linkUrl}
                      title={`左键打开小组，右键可复制链接：${linkUrl}`}
                      onContextMenu={e => e.stopPropagation()}
                      onClick={e => { e.preventDefault(); e.stopPropagation(); run('external:open', {url: linkUrl}); }}
                    ><Icon name="globe" size={13} /><span>{linkUrl.replace(/^https?:\/\/(www\.)?/i, '')}</span></a>}
                    <div className="inline-group-row">
                      {g.group ? <Badge tone="blue">{g.group}</Badge> : <Badge tone="gray">未分组</Badge>}
                      {g.tag && g.tag.split(/[,，]/).filter(Boolean).slice(0, 3).map((tag, i) => <Badge key={i} tone="blue">{tag.trim()}</Badge>)}
                      <span className="spacer" />
                      <SmartGroupSelect
                        value={g.group || ''}
                        onChange={v => assignPoolGroupFolder([g.id], v)}
                        groups={groupOptions}
                        counts={groupCounts}
                        includeAll={false}
                        variant="compact"
                        ariaLabel={`切换 ${g.name} 的分组`}
                        onQuickCreate={quickCreatePoolGroupFolder}
                      />
                    </div>
                    <div className="entity-stats pool-card-stats">
                      <div className="entity-stat entity-stat-members" title={g.memberCountUpdatedAt ? `人数最近更新 ${new Date(g.memberCountUpdatedAt).toLocaleString()}` : '未记录人数更新时间'}>
                        <strong>{formatMemberCount(g)}</strong>
                        <small>小组总人数</small>
                      </div>
                      <div className="entity-stat">
                        <strong>{pages.length}</strong>
                        <small>关联专页</small>
                      </div>
                      <div className="entity-stat">
                        <strong>{published}</strong>
                        <small>发布次数</small>
                      </div>
                    </div>
                    <div className="pool-card-foot">
                      <small className="muted">{last ? `最近发布 ${displayDateTime(last, zone)}` : '尚未发布'}</small>
                      <span className="spacer" />
                      {linkUrl && <Button icon="globe" variant="small ghost" onClick={() => run('external:open', {url: linkUrl})}>打开小组</Button>}
                    </div>
                  </div>;
                })}
                {!groups.length && <Empty compact icon="groups" title="没有匹配的小组" description="试试调整分组筛选、勾选状态或搜索关键字。" />}
              </div>
            )}
          </Card>
        </div>
      </div>
    )}
  </>;
}

export function BackgroundsView({openModal}) {
  const{state,call,run}=useMuse();const[query,setQuery]=useState('');const[lookup,setLookup]=useState('');const[catalog,setCatalog]=useState({items:[],total:0});const[loading,setLoading]=useState(false);const[error,setError]=useState('');const[offset,setOffset]=useState(0);
  useEffect(()=>{let alive=true;setLoading(true);const timer=setTimeout(()=>call('background:catalog',{query,offset,limit:36}).then(r=>{if(alive){setCatalog(Array.isArray(r)?{items:r,total:r.length}:r||{items:[],total:0});setError('')}}).catch(e=>{if(alive)setError(e.message)}).finally(()=>{if(alive)setLoading(false)}),200);return()=>{alive=false;clearTimeout(timer)}},[call,query,offset]);
  const saved=state.backgrounds;const items=catalog.items||catalog.backgrounds||[];
  return <><SectionHead eyebrow="BACKGROUND STUDIO" title="背景图库" description="管理 Facebook 彩色背景样式：预览图只供展示，发布时只用样式 ID；正文＋样式 ID＋原始图片由 Facebook 直接渲染，不拼图。" actions={<><Button icon="upload" onClick={()=>openModal({type:'import',kind:'backgrounds'})}>导入背景</Button><Button icon="globe" variant="primary" onClick={()=>run('background:open-picker')}>打开背景选择网站</Button></>}/><Card className="background-resolver"><div className="background-art"><Icon name="image" size={48}/></div><div><h2>一个 ID，找到对应的图案</h2><p>在背景网站点击卡片复制 ID，再粘贴到这里。</p><div className="input-action"><input aria-label="背景图 ID" value={lookup} onChange={e=>setLookup(e.target.value.trim())} placeholder="例如 168094414044546"/><Button icon="search" variant="primary" disabled={!lookup} onClick={()=>run('background:resolve',{id:lookup},'背景已读取并缓存')}>读取背景</Button></div></div></Card>{saved.length>0&&<Card title="我的背景" description="已加入工作区的背景样式，可在帖文编辑里选为彩色背景。样式 ID 与本地图片文件 ID 不是同一个 ID；预览图只供展示，发布时不需要上传。" actions={<Button icon="plus" variant="small" onClick={()=>openModal({type:'entity',kind:'backgrounds'})}>手动添加</Button>}><div className="background-grid pad">{saved.map(bg=><div className="background-card" key={bg.id}><Media id={bg.mediaId} src={!bg.mediaId?safeRemote(bg.url):''}/><div className="background-card-info"><strong>{bg.name||'背景图案'}</strong><code>{bg.id}</code>{bg.category&&<small>分类：{bg.category}</small>}{bg.suggestedInk&&bg.suggestedInk!=='auto'&&<small>建议文字颜色：{bg.suggestedInk}</small>}<small>有效性：{bg.isValid===true?'有效':bg.isValid===false?'无效':'尚未验证'}</small>{bg.lastVerifiedAt&&<small>最近验证：{bg.lastVerifiedAt}</small>}{bg.watermark&&<small className="muted">预览图含来源水印，仅供展示</small>}<div className="row"><Button icon="copy" variant="small ghost" onClick={()=>run('clipboard:copy',{text:bg.id},'背景 ID 已复制')}>复制 ID</Button><IconButton icon="edit" label="编辑背景" onClick={()=>openModal({type:'entity',kind:'backgrounds',entity:bg})}/></div></div></div>)}</div></Card>}<Card title="公开背景目录" description={catalog.source||'目录图片来自公开链接；读取后会缓存到本地。原站变化时，可手动关联图片。'} actions={<Search value={query} onChange={v=>{setQuery(v);setOffset(0)}} placeholder="搜索 ID 或图案名称"/>} className="space-top">{error?<div className="pad"><Note tone="warning">{error}</Note><Button className="space-top" onClick={()=>openModal({type:'entity',kind:'backgrounds'})}>手动关联背景图片</Button></div>:<><div className="background-grid pad">{items.map(bg=><div className="background-card" key={bg.id}><Media id={bg.mediaId} src={!bg.mediaId?safeRemote(bg.url||bg.image||bg.thumbnail):''}/><div className="background-card-info"><strong>{bg.name||'背景图案'}</strong><code>{bg.id}</code>{bg.category&&<small>分类：{bg.category}</small>}{bg.isValid===false&&<small>无效样式</small>}{bg.watermark&&<small className="muted">预览图含来源水印，仅供展示</small>}<Button variant="small" icon="plus" onClick={()=>run('background:resolve',{id:bg.id},'背景已加入工作区')}>{saved.some(x=>x.id===bg.id)?'重新读取':'加入我的背景'}</Button></div></div>)}</div>{!items.length&&<Empty compact icon="image" title={loading?'正在读取目录…':'没有匹配的背景'} description="可以粘贴 ID 查找，或手动添加图片链接。"/>}<div className="pagination"><small>{catalog.total||items.length} 个图案 · 当前 {items.length} 个</small><span className="spacer"/><Button variant="small" disabled={offset===0||loading} onClick={()=>setOffset(Math.max(0,offset-36))}>上一页</Button><Button variant="small" disabled={loading||offset+36>=(catalog.total||items.length)} onClick={()=>setOffset(offset+36)}>下一页</Button></div></>}</Card></>;
}
