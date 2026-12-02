import React, { useEffect, useMemo, useState } from 'react';
import {
  useMuse,
  Icon,
  Button,
  IconButton,
  Badge,
  Card,
  Empty,
  Field,
  Modal,
  Note,
  SectionHead,
  Search,
  Table,
  Avatar,
  Media,
  Kpi,
  DateTimePicker,
  SmartGroupSelect,
  groupsForKind,
} from './ui.jsx';
import {
  DEFAULT_POST_WINDOWS,
  NURTURE_POST_IMPORT_HEADERS,
  NURTURE_JOB_STATUS_META,
  NURTURE_RUN_MODE_OPTIONS,
  NURTURE_ACTION_MODE_OPTIONS,
  safeNurtureState,
} from './nurture.mjs';
import { groupLinkOf } from './groups-library.mjs';
import { displayDate, displayDateTime, formatCountdownHMS } from './time.mjs';

const NURTURE_ACCT_GROUP_KEY = 'nexora.nurture.independentAccountGroup';
const NURTURE_POST_GROUP_KEY = 'nexora.nurture.postGroup';
const HOURS_24 = Array.from({length: 24}, (_, i) => String(i).padStart(2, '0'));
const MINS_60 = Array.from({length: 12}, (_, i) => String(i * 5).padStart(2, '0'));

const NURTURE_PUBLISH_MODE_LABELS = {
  text: '1 文字帖',
  image: '2 图文帖',
  text_image: '2 图文帖',
  bg_text: '3 彩帖',
  video: '4 视频帖',
  local_composite: '5 合成图',
  reels: '6 Reels',
};

function readStored(key) {
  try { return window.localStorage?.getItem(key) || '__all__'; } catch { return '__all__'; }
}
function writeStored(key, value) {
  try { window.localStorage?.setItem(key, value); } catch {}
}
function defaultStartISOValue() {
  return new Date(Date.now() + 5 * 60000).toISOString();
}

function resolveNurturePostMode(post = {}) {
  const m = String(post?.publishMode || '').trim();
  if (m && NURTURE_PUBLISH_MODE_LABELS[m]) return m;
  if (String(post?.mediaMime || '').startsWith('video/')) return 'video';
  if (post?.bgId) return 'bg_text';
  if (post?.drive || post?.mediaId) return String(post?.foreign || '').trim() ? 'text_image' : 'image';
  return 'text';
}

function classifyNurtureCategory(post = {}) {
  const mode = resolveNurturePostMode(post);
  if (mode === 'video' || mode === 'reels') return 'video';
  if (mode === 'bg_text') return 'bg';
  if (mode === 'image' || mode === 'text_image' || mode === 'local_composite') return 'image';
  return 'text';
}

function nurtureMediaCount(post = {}) {
  if (Array.isArray(post?.mediaIds) && post.mediaIds.length) return post.mediaIds.length;
  if (post?.drive) {
    return String(post.drive).replace(/(https?:\/\/)/gi, '\n$1').split(/[\r\n,;，；|\s]+/).filter(Boolean).length;
  }
  return post?.mediaId ? 1 : 0;
}

function computeNurturePostUsage(post, jobs = []) {
  const pid = post?.id;
  const activeJobs = (jobs || []).filter(j => j.post === pid && !['canceled', 'failed'].includes(j.status));
  const postedJobs = activeJobs.filter(j => j.status === 'posted').length;
  const pendingJobs = activeJobs.filter(j => j.status !== 'posted').length;
  const postedCount = Math.max(Number(post?.usedCount) || 0, postedJobs);
  const totalUsed = postedCount + pendingJobs;
  return {postedCount, pendingJobs, scheduledCount: activeJobs.length, totalUsed};
}

function Time24Select({value = '07:00', onChange, ariaLabel}) {
  const [hRaw, mRaw] = String(value || '07:00').split(':');
  const hh = HOURS_24.includes(hRaw) ? hRaw : '07';
  const mm = String(mRaw || '00').padStart(2, '0').slice(0, 2);
  const minOptions = MINS_60.includes(mm) ? MINS_60 : [...MINS_60, mm].sort();
  return <span className="nurture-time24" aria-label={ariaLabel}>
    <select value={hh} onChange={e => onChange(`${e.target.value}:${mm}`)} aria-label={`${ariaLabel || '时间'}小时`}>
      {HOURS_24.map(h => <option key={h} value={h}>{h}</option>)}
    </select>
    <span>:</span>
    <select value={mm} onChange={e => onChange(`${hh}:${e.target.value}`)} aria-label={`${ariaLabel || '时间'}分钟`}>
      {minOptions.map(m => <option key={m} value={m}>{m}</option>)}
    </select>
    <span className="nurture-time24-sec">:00</span>
  </span>;
}

// 养号中心独立分组管理弹窗（支持「养号账号分组」与「养号帖文分组」，完全独立于账号管理与专页帖文库）
function NurtureGroupManagerModal({mode = 'accounts', onClose}) {
  const {state, perform, notify, confirm} = useMuse();
  const nurture = safeNurtureState(state);
  const isAccounts = mode === 'accounts';
  const ipcMethod = isAccounts ? 'nurture:account-groups:manage' : 'nurture:post-groups:manage';
  const label = isAccounts ? '养号账号分组' : '养号帖文分组';
  const unit = isAccounts ? '个账号' : '条帖文';

  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState('');
  const [editValue, setEditValue] = useState('');
  const [busy, setBusy] = useState(false);

  const groups = useMemo(() => {
    const raw = isAccounts
      ? [...nurture.customAccountGroups, ...Object.values(nurture.accountGroups || {})]
      : [...nurture.customGroups, ...(nurture.posts || []).map(p => String(p.group || '').trim())];
    return [...new Set(raw.map(x => String(x || '').trim()).filter(Boolean))];
  }, [isAccounts, nurture.customAccountGroups, nurture.accountGroups, nurture.customGroups, nurture.posts]);

  const countOf = name => {
    if (isAccounts) {
      return (state.accounts || []).filter(a => String(nurture.accountGroups[a.id] || '').trim() === name).length;
    }
    return (nurture.posts || []).filter(p => String(p.group || '').trim() === name).length;
  };
  const ungroupedCount = isAccounts
    ? (state.accounts || []).filter(a => !String(nurture.accountGroups[a.id] || '').trim()).length
    : (nurture.posts || []).filter(p => !String(p.group || '').trim()).length;

  async function addGroup() {
    const clean = newName.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      await perform(ipcMethod, {action: 'add', name: clean}, `已创建${label}“${clean}”`);
      setNewName('');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }

  async function commitRename(oldName) {
    const next = editValue.trim();
    if (!next || next === oldName) { setEditing(''); return; }
    setBusy(true);
    try {
      await perform(ipcMethod, {action: 'rename', name: oldName, newName: next}, `已将“${oldName}”重命名为“${next}”`);
      setEditing('');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }

  async function removeGroup(name) {
    const cnt = countOf(name);
    const ok = await confirm(
      cnt > 0
        ? `确定删除${label}“${name}”吗？\n\n里面的 ${cnt} ${unit}不会被删除，会自动移回“未分组”。`
        : `确定删除空分组“${name}”吗？`,
      {title: `删除${label}`, confirmLabel: '确认删除', danger: true}
    );
    if (!ok) return;
    setBusy(true);
    try {
      await perform(ipcMethod, {action: 'delete', name}, `已删除分组“${name}”`);
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }

  return <Modal
    title={`${label}设置`}
    description={isAccounts
      ? '养号中心的账号分组完全独立，修改这里不会影响“账号管理”和专页发帖的原有分组。'
      : '管理养号专属帖文库的分组，完全独立于专页帖文库。'}
    onClose={onClose}
  >
    <div className="stack">
      <div className="input-action">
        <input
          value={newName}
          onChange={e => setNewName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addGroup(); } }}
          placeholder={isAccounts ? '输入养号账号分组名称（如：新号期 / 稳定号 / 重点互动号）' : '输入养号帖文分组名称（如：日常问候 / 祈福 / 风景图文）'}
          maxLength={40}
          disabled={busy}
        />
        <Button icon="plus" variant="primary" disabled={busy || !newName.trim()} onClick={addGroup}>新建分组</Button>
      </div>
      <div className="group-manager-list">
        <div className="group-manager-row muted-row">
          <div className="row"><Icon name="folder" size={16}/><strong>未分组</strong><Badge>系统默认</Badge></div>
          <span className="spacer"/>
          <small>{ungroupedCount} {unit}</small>
        </div>
        {groups.map(name => <div key={name} className="group-manager-row">
          {editing === name ? <>
            <input
              className="group-rename-input"
              value={editValue}
              onChange={e => setEditValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitRename(name); } else if (e.key === 'Escape') setEditing(''); }}
              maxLength={40}
              autoFocus
              disabled={busy}
            />
            <Button variant="small primary" disabled={busy || !editValue.trim()} onClick={() => commitRename(name)}>保存</Button>
            <Button variant="small ghost" disabled={busy} onClick={() => setEditing('')}>取消</Button>
          </> : <>
            <div className="row"><Icon name="folder" size={16}/><strong>{name}</strong></div>
            <span className="spacer"/>
            <small>{countOf(name)} {unit}</small>
            <Button icon="edit" variant="small ghost" disabled={busy} onClick={() => { setEditing(name); setEditValue(name); }}>重命名</Button>
            <IconButton icon="trash" label={`删除分组 ${name}`} disabled={busy} onClick={() => removeGroup(name)}/>
          </>}
        </div>)}
        {!groups.length && <p className="muted" style={{padding: '12px 4px', margin: 0}}>还没有自定义分组。在上方输入名称点击“新建分组”即可快速分类。</p>}
      </div>
    </div>
  </Modal>;
}

function AccountPoolModal({accountIds = [], singleAccount = null, onClose}) {
  const {state, perform} = useMuse();
  const nurture = safeNurtureState(state);
  const initialSelected = useMemo(() => {
    if (singleAccount) return new Set(nurture.accountPools[singleAccount.id] || []);
    return new Set();
  }, [singleAccount, nurture.accountPools]);
  const [selected, setSelected] = useState(initialSelected);
  const [mode, setMode] = useState(singleAccount ? 'replace' : 'add');
  const [groupFilter, setGroupFilter] = useState('__all__');
  const [search, setSearch] = useState('');

  const groupCategories = useMemo(() => groupsForKind(state, 'groups'), [state]);
  const groupCounts = useMemo(() => {
    const out = {};
    for (const g of state.groups || []) {
      const k = String(g.group || '').trim();
      if (k) out[k] = (out[k] || 0) + 1;
    }
    return out;
  }, [state.groups]);

  const visibleGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (state.groups || []).filter(g => {
      const grp = String(g.group || '').trim();
      if (groupFilter === '__ungrouped__' && grp) return false;
      if (groupFilter !== '__all__' && groupFilter !== '__ungrouped__' && grp !== groupFilter) return false;
      if (!q) return true;
      return `${g.name || ''} ${g.id || ''} ${g.url || ''} ${grp}`.toLowerCase().includes(q);
    });
  }, [state.groups, groupFilter, search]);

  const toggle = id => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  async function save() {
    const ids = [...selected];
    if (singleAccount) {
      await perform('nurture:pool:set', {accountId: singleAccount.id, groupIds: ids}, `已更新 ${singleAccount.name} 的固定养号小组池（${ids.length} 个小组）`);
    } else {
      await perform('nurture:pool:batch-set', {accountIds, groupIds: ids, mode}, `已为 ${accountIds.length} 个账号更新固定养号小组池`);
    }
    onClose();
  }

  return <Modal
    title={singleAccount ? `配置固定养号小组池 · ${singleAccount.name}` : `批量配置固定养号小组池（${accountIds.length} 个账号）`}
    description="每个个人号可绑定专属的固定养号小组池，养号浏览与随机发帖将自动从该池子挑选小组。"
    wide
    onClose={onClose}
    onSubmit={save}
    submitLabel={`保存小组池（已选 ${selected.size} 个）`}
  >
    {!singleAccount && <div className="row wrap" style={{marginBottom: 12}}>
      <span className="muted">批量写入方式：</span>
      <label className="nurture-radio"><input type="radio" name="poolMode" checked={mode === 'add'} onChange={() => setMode('add')} /><span>追加到现有池子</span></label>
      <label className="nurture-radio"><input type="radio" name="poolMode" checked={mode === 'replace'} onChange={() => setMode('replace')} /><span>覆盖原小组池</span></label>
      <label className="nurture-radio"><input type="radio" name="poolMode" checked={mode === 'remove'} onChange={() => setMode('remove')} /><span>从原池子移除</span></label>
    </div>}

    <div className="nurture-toolbar" style={{marginBottom: 12}}>
      <SmartGroupSelect
        value={groupFilter}
        onChange={setGroupFilter}
        groups={groupCategories}
        counts={groupCounts}
        totalCount={(state.groups || []).length}
        ungroupedCount={(state.groups || []).filter(g => !String(g.group || '').trim()).length}
        allLabel="全部小组分组"
        variant="filter"
        ariaLabel="按小组分组筛选"
      />
      <Search value={search} onChange={setSearch} placeholder="搜索小组名称 / ID / 链接…" />
      <span className="spacer" />
      <Button variant="small" onClick={() => setSelected(prev => { const n = new Set(prev); visibleGroups.forEach(g => n.add(g.id)); return n; })}>全选当前 ({visibleGroups.length})</Button>
      <Button variant="small ghost" onClick={() => setSelected(new Set())}>清空已选</Button>
    </div>

    {visibleGroups.length === 0
      ? <Empty icon="groups" title="暂无可选小组" description="请先在「小组管理」里导入或添加 Facebook 小组。" compact />
      : <div className="nurture-pool-grid">
          {visibleGroups.map(g => {
            const checked = selected.has(g.id);
            const url = groupLinkOf(g);
            return <div key={g.id} className={`nurture-pool-item ${checked ? 'checked' : ''}`}>
              <label className="nurture-pool-check">
                <input type="checkbox" checked={checked} onChange={() => toggle(g.id)} />
                <Avatar entity={g} size={30} />
                <div className="nurture-pool-meta">
                  <strong>{g.name || g.id}</strong>
                  <small>{g.group ? `${g.group} · ` : ''}{g.id}</small>
                </div>
              </label>
              {url && <IconButton icon="globe" label="打开小组" onClick={() => perform('external:open', {url})} />}
            </div>;
          })}
        </div>}
  </Modal>;
}

function NurturePostModal({entity = null, onClose}) {
  const {state, perform} = useMuse();
  const nurture = safeNurtureState(state);
  const postGroups = useMemo(
    () => [...new Set([...nurture.customGroups, ...(nurture.posts || []).map(p => String(p.group || '').trim())].filter(Boolean))],
    [nurture.customGroups, nurture.posts]
  );
  const [group, setGroup] = useState(entity?.group || '');
  const [foreign, setForeign] = useState(entity?.foreign || '');
  const [zh, setZh] = useState(entity?.zh || '');
  const [promo, setPromo] = useState(entity?.promo || '');
  const [bgId, setBgId] = useState(entity?.bgId || '');
  const [drive, setDrive] = useState(entity?.drive || '');
  const [publishMode, setPublishMode] = useState(entity?.publishMode || '');
  const [note, setNote] = useState(entity?.note || '');
  const [fbAiLabel, setFbAiLabel] = useState(entity?.fbAiLabel === true);

  async function save() {
    if (!foreign.trim() && !drive.trim() && !entity?.mediaId) {
      throw new Error('请至少填写“引导语”或“Google Drive 素材链接”中的一项。');
    }
    await perform('nurture:posts:save', {
      entity: {
        id: entity?.id,
        group: group.trim(),
        foreign,
        zh,
        promo: promo.trim(),
        bgId: bgId.trim(),
        drive: drive.trim(),
        publishMode: publishMode || undefined,
        note: note.trim(),
        fbAiLabel,
      },
    }, entity ? '已更新养号帖文' : '已新增养号帖文');
    onClose();
  }

  return <Modal
    title={entity ? '编辑养号帖文' : '新建养号帖文'}
    description="字段结构与专页帖文库保持一致，但素材与发布次数完全独立，仅用于个人号养号与个人号发帖。"
    wide
    onClose={onClose}
    onSubmit={save}
    submitLabel="保存养号帖文"
  >
    <div className="form-grid">
      <Field label="分组（可选）">
        <SmartGroupSelect
          value={group}
          onChange={setGroup}
          groups={postGroups}
          includeAll={false}
          variant="field"
          ariaLabel="选择养号帖文分组"
          onQuickCreate={async name => {
            await perform('nurture:post-groups:manage', {action: 'add', name}, `已创建养号帖文分组“${name}”`);
          }}
        />
      </Field>
      <Field label="帖文类型（可选）">
        <select value={publishMode} onChange={e => setPublishMode(e.target.value)}>
          <option value="">自动判断（推荐）</option>
          <option value="text">1 文字帖</option>
          <option value="text_image">2 图文帖</option>
          <option value="bg_text">3 彩帖</option>
          <option value="video">4 视频帖</option>
        </select>
      </Field>
      <Field label="引导语（发布正文）" className="span2">
        <textarea rows={4} value={foreign} onChange={e => setForeign(e.target.value)} placeholder="输入将由个人账号发布的正文内容（留空则纯发素材）…" />
      </Field>
      <Field label="中文引导语（参考，不发布）" className="span2">
        <textarea rows={2} value={zh} onChange={e => setZh(e.target.value)} placeholder="方便运营团队识别的中文参考，不会发到 Facebook…" />
      </Field>
      <Field label="推广链接（可选）">
        <input value={promo} onChange={e => setPromo(e.target.value)} placeholder="https://..." />
      </Field>
      <Field label="背景图ID（可选）">
        <input value={bgId} onChange={e => setBgId(e.target.value)} placeholder="如 2742379619184665（彩帖使用）" />
      </Field>
      <Field label="Google Drive 素材链接（图片/视频，支持单单元格多链接）" className="span2">
        <textarea rows={2} value={drive} onChange={e => setDrive(e.target.value)} placeholder="粘贴 Google Drive 分享链接（多张图可换行或逗号分隔），保存后点同步素材即可缓存缩略图" />
      </Field>
      <Field label="备注（可选）" className="span2">
        <input value={note} onChange={e => setNote(e.target.value)} placeholder="内部备注信息…" />
      </Field>
      <div className="span2">
        <label className="nurture-check-inline">
          <input type="checkbox" checked={fbAiLabel} onChange={e => setFbAiLabel(e.target.checked)} />
          <span>发布时在 Facebook 编辑器里开启「AI 标签」</span>
        </label>
      </div>
    </div>
  </Modal>;
}

function NurtureImportModal({onClose}) {
  const {state, perform, notify} = useMuse();
  const nurture = safeNurtureState(state);
  const postGroups = useMemo(
    () => [...new Set([...nurture.customGroups, ...(nurture.posts || []).map(p => String(p.group || '').trim())].filter(Boolean))],
    [nurture.customGroups, nurture.posts]
  );
  const [text, setText] = useState('');
  const [sheetUrl, setSheetUrl] = useState('');
  const [defaultGroup, setDefaultGroup] = useState('');
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);

  async function copyTemplateHeaders() {
    await perform('clipboard:copy', {text: NURTURE_POST_IMPORT_HEADERS.join('\t')}, `已复制统一帖文库表头（${NURTURE_POST_IMPORT_HEADERS.length} 列，与专页帖文库完全一致），可直接粘贴到 Excel / Google 表格首行`);
  }

  async function runPreview(srcText = text) {
    if (!srcText.trim()) { notify('请先粘贴表格内容或从 Google 表格读取', 'error'); return; }
    setBusy(true);
    try {
      const res = await perform('nurture:posts:import-preview', {text: srcText, defaultGroup: defaultGroup.trim()});
      setPreview(res);
    } finally { setBusy(false); }
  }

  async function pullSheet() {
    if (!sheetUrl.trim()) { notify('请输入 Google 表格分享链接', 'error'); return; }
    setBusy(true);
    try {
      const res = await perform('nurture:posts:import-sheet', {url: sheetUrl.trim(), defaultGroup: defaultGroup.trim(), preview: true});
      setText(res.text || '');
      setPreview(res);
      notify(`已读取 ${res.rows?.length || 0} 条养号帖文，可检查后确认导入`);
    } finally { setBusy(false); }
  }

  async function commit() {
    if (!preview?.rows?.length) {
      if (!text.trim()) throw new Error('请先粘贴表格或拉取 Google 表格内容。');
      const res = await perform('nurture:posts:import-commit', {text, defaultGroup: defaultGroup.trim()});
      notify(`已导入 ${res.imported || 0} 条养号帖文${res.skipped ? `（跳过 ${res.skipped} 条重复或空行）` : ''}`);
      onClose();
      return;
    }
    const res = await perform('nurture:posts:import-commit', {rows: preview.rows});
    notify(`已导入 ${res.imported || 0} 条养号帖文${res.skipped ? `（跳过 ${res.skipped} 条重复或空行）` : ''}`);
    onClose();
  }

  return <Modal
    title="批量导入养号专属帖文"
    description={`与专页帖文库共用完全一致的 ${NURTURE_POST_IMPORT_HEADERS.length} 列导入表头，直接复制粘贴或读取 Google 表格；仅进入个人号养号库。`}
    wide
    onClose={onClose}
    onSubmit={commit}
    submitLabel={preview?.rows?.length ? `确认导入 ${preview.rows.length} 条` : '解析并导入'}
  >
    <div className="stack">
      <div className="row wrap">
        <span className="muted">标准支持表头：</span>
        <div className="header-chips" style={{flex: 1}}>
          {NURTURE_POST_IMPORT_HEADERS.map(h => <code key={h}>{h}</code>)}
        </div>
        <Button icon="copy" variant="small" onClick={copyTemplateHeaders}>复制表头</Button>
      </div>

      <div className="form-grid">
        <Field label="Google 表格链接（可选，需已配置 Google 授权）">
          <div className="input-action">
            <input value={sheetUrl} onChange={e => setSheetUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/..." />
            <Button variant="small" disabled={busy} onClick={pullSheet}>读取表格</Button>
          </div>
        </Field>
        <Field label="默认分组（表格分组列为空时自动归入）">
          <SmartGroupSelect
            value={defaultGroup}
            onChange={setDefaultGroup}
            groups={postGroups}
            includeAll={false}
            variant="field"
            ariaLabel="导入默认分组"
            onQuickCreate={async name => {
              await perform('nurture:post-groups:manage', {action: 'add', name}, `已创建养号帖文分组“${name}”`);
            }}
          />
        </Field>
      </div>

      <Field label="直接粘贴 Excel / Google 表格内容（TSV / CSV）">
        <textarea
          rows={7}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder={`${NURTURE_POST_IMPORT_HEADERS.join('\t')}\n日常问候\tGood morning everyone! Wishing you a peaceful day.\t大家早安，祝平安顺遂\tG001\t\t\t\thttps://drive.google.com/file/d/.../view\t2 图文帖\t新号日常\t`}
        />
      </Field>
      <div className="row">
        <Button icon="eye" variant="small" disabled={busy} onClick={() => runPreview(text)}>预览解析结果</Button>
        {preview && <span className="muted">有效 {preview.rows?.length || 0} 条{preview.errors?.length ? ` · 提示 ${preview.errors.length} 条` : ''}</span>}
      </div>
      {preview?.errors?.length > 0 && <Note tone="warning">{preview.errors.slice(0, 4).join('；')}</Note>}
      {preview?.rows?.length > 0 && <div className="table-wrap" style={{maxHeight: 220}}>
        <table>
          <thead><tr><th>#</th><th>分组</th><th>引导语</th><th>中文参考</th><th>类型</th><th>素材 / 背景ID</th></tr></thead>
          <tbody>
            {preview.rows.slice(0, 12).map((r, idx) => <tr key={idx}>
              <td>{idx + 1}</td>
              <td>{r.group || '—'}</td>
              <td className="wrap-cell">{(r.foreign || '').slice(0, 60) || '—'}</td>
              <td className="wrap-cell">{(r.zh || '').slice(0, 36) || '—'}</td>
              <td>{NURTURE_PUBLISH_MODE_LABELS[r.publishMode] || '自动'}</td>
              <td>{r.drive ? '含网盘素材' : r.bgId ? `彩帖 ${r.bgId}` : '纯文字'}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </div>
  </Modal>;
}

function NurtureBulkScheduleModal({selectedPostIds = [], onClose}) {
  const {state, perform, notify} = useMuse();
  const nurture = safeNurtureState(state);
  const settings = nurture.settings;
  const maxPerAcct = Math.max(1, Number(settings.maxPostsPerAccount) || 3);
  const maxPerPost = Math.max(1, Number(settings.maxUsesPerPost) || 5);
  const sliderMax = Math.min(10, maxPerAcct);

  const [postIds, setPostIds] = useState(selectedPostIds.length ? selectedPostIds : nurture.posts.map(p => p.id));
  const [accountIds, setAccountIds] = useState(() => (nurture.autoAccountIds.length ? nurture.autoAccountIds : (state.accounts || []).filter(a => a.status !== 'account_restricted').map(a => a.id)));
  const [acctGroupFilter, setAcctGroupFilter] = useState('__all__');
  const [useFixedPools, setUseFixedPools] = useState(true);
  const [includeProfile, setIncludeProfile] = useState(true);
  const [extraGroupIds, setExtraGroupIds] = useState([]);
  const [postsPerAccount, setPostsPerAccount] = useState(Math.min(2, sliderMax));
  const [strategy, setStrategy] = useState((settings.scheduleWindows || []).length ? 'windows' : 'custom');
  const [startTime, setStartTime] = useState(defaultStartISOValue);
  const [intervalMinutes, setIntervalMinutes] = useState(20);
  const [groupSearch, setGroupSearch] = useState('');

  const acctGroups = useMemo(() => {
    const raw = [...nurture.customAccountGroups, ...Object.values(nurture.accountGroups || {})];
    return [...new Set(raw.map(x => String(x || '').trim()).filter(Boolean))];
  }, [nurture.customAccountGroups, nurture.accountGroups]);

  const acctGroupCounts = useMemo(() => {
    const out = {};
    for (const a of state.accounts || []) {
      const g = String(nurture.accountGroups[a.id] || '').trim();
      if (g) out[g] = (out[g] || 0) + 1;
    }
    return out;
  }, [state.accounts, nurture.accountGroups]);

  const visibleAccounts = useMemo(() => (state.accounts || []).filter(a => {
    const grp = String(nurture.accountGroups[a.id] || '').trim();
    if (acctGroupFilter === '__ungrouped__') return !grp;
    if (acctGroupFilter !== '__all__') return grp === acctGroupFilter;
    return true;
  }), [state.accounts, nurture.accountGroups, acctGroupFilter]);

  const visibleGroups = useMemo(() => {
    const q = groupSearch.trim().toLowerCase();
    return (state.groups || []).filter(g => !q || `${g.name || ''} ${g.id || ''}`.toLowerCase().includes(q));
  }, [state.groups, groupSearch]);

  const toggleId = (list, setList, id) => setList(list.includes(id) ? list.filter(x => x !== id) : [...list, id]);

  async function submit() {
    if (!postIds.length) throw new Error('请至少选择 1 条养号帖文。');
    if (!accountIds.length) throw new Error('请至少选择 1 个个人账号。');
    if (!useFixedPools && !includeProfile && !extraGroupIds.length) throw new Error('请至少开启“各账号固定小组池”、勾选小组或包含个人主页。');
    const res = await perform('nurture:jobs:bulk-schedule', {
      postIds,
      accountIds,
      targetGroupIds: extraGroupIds,
      includeProfile,
      useAccountFixedPools: useFixedPools,
      postsPerAccount: Math.min(postsPerAccount, maxPerAcct),
      scheduleStrategy: strategy,
      scheduleWindows: settings.scheduleWindows,
      startTime: strategy === 'custom' ? startTime : undefined,
      intervalMinutes: Number(intervalMinutes) || 20,
    });
    notify(`已为 ${accountIds.length} 个个人账号批量排帖 ${res.created || 0} 条（严格遵守单账号与单帖双上限）`);
    onClose();
  }

  return <Modal
    title={`养号批量随机排帖（已选 ${postIds.length} 条帖文）`}
    description="软件将把所选养号帖文随机分配到所选个人账号的固定小组池/目标小组，并严格遵守单账号发帖上限与单帖文最大发布次数上限。"
    wide
    onClose={onClose}
    onSubmit={submit}
    submitLabel="立即生成养号排帖"
  >
    <div className="stack">
      <Note>
        当前发帖双上限已自动生效：<strong>单个账号每日最多 {maxPerAcct} 条</strong> · <strong>单条帖文最多发布 {maxPerPost} 次</strong>（可在「时间段与策略设置」调整）。
      </Note>

      <div className="nurture-modal-section">
        <div className="row wrap" style={{marginBottom: 10}}>
          <strong>1. 选择参与排帖的个人账号（已选 {accountIds.length} / {(state.accounts || []).length}）</strong>
          <span className="spacer" />
          <SmartGroupSelect
            value={acctGroupFilter}
            onChange={setAcctGroupFilter}
            groups={acctGroups}
            counts={acctGroupCounts}
            totalCount={(state.accounts || []).length}
            ungroupedCount={(state.accounts || []).filter(a => !String(nurture.accountGroups[a.id] || '').trim()).length}
            allLabel="全部养号账号分组"
            variant="compact"
            ariaLabel="按养号账号分组筛选"
          />
          <Button variant="small" onClick={() => setAccountIds(prev => [...new Set([...prev, ...visibleAccounts.map(a => a.id)])])}>全选当前</Button>
          <Button variant="small ghost" onClick={() => setAccountIds([])}>清空</Button>
        </div>
        <div className="nurture-pick-chips">
          {visibleAccounts.map(a => {
            const checked = accountIds.includes(a.id);
            const poolCnt = (nurture.accountPools[a.id] || []).length;
            const grp = nurture.accountGroups[a.id] || '';
            return <label key={a.id} className={`nurture-chip ${checked ? 'checked' : ''}`}>
              <input type="checkbox" checked={checked} onChange={() => toggleId(accountIds, setAccountIds, a.id)} />
              <span>{a.name}{grp ? ` · ${grp}` : ''}</span>
              <small>小组池 {poolCnt}</small>
            </label>;
          })}
          {!visibleAccounts.length && <span className="muted">当前分组暂无账号</span>}
        </div>
      </div>

      <div className="nurture-modal-section">
        <strong>2. 目标范围与每账号发帖数量</strong>
        <div className="row wrap" style={{margin: '10px 0'}}>
          <label className="nurture-check-inline"><input type="checkbox" checked={useFixedPools} onChange={e => setUseFixedPools(e.target.checked)} /><span>优先使用各账号的固定养号小组池</span></label>
          <label className="nurture-check-inline"><input type="checkbox" checked={includeProfile} onChange={e => setIncludeProfile(e.target.checked)} /><span>包含个人主页（@profile）</span></label>
        </div>
        <div className="bulk-count-panel" style={{marginBottom: 12}}>
          <div className="bulk-count-head">
            <strong>每个账号本次安排发帖数量</strong>
            <Badge tone="blue">{postsPerAccount} 条 / 账号（当日上限 {maxPerAcct} 条）</Badge>
          </div>
          <input
            type="range"
            min={1}
            max={sliderMax}
            value={Math.min(postsPerAccount, sliderMax)}
            onChange={e => setPostsPerAccount(Number(e.target.value))}
            className="bulk-count-slider"
            style={{'--pct': `${sliderMax > 1 ? ((Math.min(postsPerAccount, sliderMax) - 1) / (sliderMax - 1)) * 100 : 100}%`}}
          />
          <div className="bulk-count-ticks" style={{gridTemplateColumns: `repeat(${sliderMax}, 1fr)`}}>
            {Array.from({length: sliderMax}, (_, i) => i + 1).map(n => <button key={n} type="button" className={`bulk-count-tick ${postsPerAccount === n ? 'active' : ''}`} onClick={() => setPostsPerAccount(n)}>{n}</button>)}
          </div>
        </div>
        <Field label={`额外补充指定小组（可选，已选 ${extraGroupIds.length} 个）`}>
          <Search value={groupSearch} onChange={setGroupSearch} placeholder="搜索要额外加入的小组…" />
          <div className="nurture-pick-chips compact" style={{marginTop: 8}}>
            {visibleGroups.slice(0, 60).map(g => {
              const checked = extraGroupIds.includes(g.id);
              return <label key={g.id} className={`nurture-chip ${checked ? 'checked' : ''}`}>
                <input type="checkbox" checked={checked} onChange={() => toggleId(extraGroupIds, setExtraGroupIds, g.id)} />
                <span>{g.name || g.id}</span>
              </label>;
            })}
          </div>
        </Field>
      </div>

      <div className="nurture-modal-section">
        <strong>3. 发布时间分布方式</strong>
        <div className="row wrap" style={{marginTop: 8, marginBottom: 10}}>
          <label className="nurture-radio">
            <input type="radio" name="nurtureStrat" checked={strategy === 'windows'} disabled={!(settings.scheduleWindows || []).length} onChange={() => setStrategy('windows')} />
            <span>按已设置的统一时间段随机落点（{(settings.scheduleWindows || []).length ? (settings.scheduleWindows || []).map(w => `${w.start}-${w.end}`).join(' / ') : '当前为全时间模式，请用自定义开始时间'}）</span>
          </label>
          <label className="nurture-radio">
            <input type="radio" name="nurtureStrat" checked={strategy === 'custom'} onChange={() => setStrategy('custom')} />
            <span>从指定时间开始随机间隔错峰发送</span>
          </label>
        </div>
        {strategy === 'custom' && <div className="form-grid">
          <Field label="开始时间">
            <DateTimePicker value={startTime} onChange={setStartTime} timezone={state.settings?.timezone || 'Europe/Athens'} />
          </Field>
          <Field label="同账号随机间隔基准（分钟）">
            <input type="number" min={1} max={1440} value={intervalMinutes} onChange={e => setIntervalMinutes(Number(e.target.value))} />
          </Field>
        </div>}
      </div>
    </div>
  </Modal>;
}

// ============================================================================
// 主视图：个人号养号中心（由左侧导航下拉菜单驱动 4 个完整宽屏子页面）
// section: 'console' | 'library' | 'queue' | 'settings'
// ============================================================================
export function NurtureStudioView({section = 'console', query = '', navigate}) {
  const {state, perform, notify, confirm, tasks} = useMuse();
  const nurture = safeNurtureState(state);
  const settings = nurture.settings;
  const tz = state.settings?.timezone || 'Europe/Athens';

  const [status, setStatus] = useState(null);
  const [groupMgrMode, setGroupMgrMode] = useState(null); // null | 'accounts' | 'posts'

  // ---- Section 1: 养号控制台状态 ----
  const [acctGroupFilter, setAcctGroupFilter] = useState(() => readStored(NURTURE_ACCT_GROUP_KEY));
  const [acctSearch, setAcctSearch] = useState('');
  const [selectedAccountIds, setSelectedAccountIds] = useState([]);
  const [batchAcctGroup, setBatchAcctGroup] = useState('');
  const [poolModal, setPoolModal] = useState(null);

  // ---- Section 2: 养号专属帖文库状态 ----
  const [postCatFilter, setPostCatFilter] = useState('all');
  const [postGroupFilter, setPostGroupFilter] = useState(() => readStored(NURTURE_POST_GROUP_KEY));
  const [postSearch, setPostSearch] = useState('');
  const [postSort, setPostSort] = useState('newest');
  const [selectedPostIds, setSelectedPostIds] = useState([]);
  const [batchPostGroup, setBatchPostGroup] = useState('');
  const [postModal, setPostModal] = useState(null);
  const [previewPost, setPreviewPost] = useState(null);
  const [importModal, setImportModal] = useState(false);
  const [bulkModal, setBulkModal] = useState(null); // null | {postIds: [...]}

  // ---- Section 3: 养号排帖队列状态 ----
  const [jobStatusFilter, setJobStatusFilter] = useState('all');

  // ---- Section 4: 时间段与策略设置表单状态 ----
  const [draft, setDraft] = useState(() => ({...settings}));
  useEffect(() => { setDraft({...settings}); }, [JSON.stringify(settings)]);

  useEffect(() => {
    let alive = true;
    const pull = () => {
      perform('nurture:status', {}).then(r => { if (alive && r) setStatus(r); }).catch(() => {});
    };
    pull();
    const t = setInterval(pull, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [perform]);

  const runningNurtureTasks = useMemo(
    () => (tasks || []).filter(t => ['queued', 'running'].includes(t.status) && (t.type === 'nurture-browse' || t.type === 'nurture-post')),
    [tasks]
  );
  const runningAccountSet = useMemo(() => new Set(runningNurtureTasks.map(t => t.accountId).filter(Boolean)), [runningNurtureTasks]);
  const runningTaskByAccount = useMemo(() => {
    const map = new Map();
    for (const t of runningNurtureTasks) {
      if (t.accountId && !map.has(t.accountId)) map.set(t.accountId, t);
    }
    return map;
  }, [runningNurtureTasks]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!runningNurtureTasks.length) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runningNurtureTasks.length]);
  const groupsById = useMemo(() => new Map((state.groups || []).map(g => [g.id, g])), [state.groups]);
  const accountsById = useMemo(() => new Map((state.accounts || []).map(a => [a.id, a])), [state.accounts]);

  // 独立养号账号分组列表 & 计数
  const nurtureAcctGroups = useMemo(() => {
    const raw = [...nurture.customAccountGroups, ...Object.values(nurture.accountGroups || {})];
    return [...new Set(raw.map(x => String(x || '').trim()).filter(Boolean))];
  }, [nurture.customAccountGroups, nurture.accountGroups]);

  const nurtureAcctGroupCounts = useMemo(() => {
    const out = {};
    for (const a of state.accounts || []) {
      const g = String(nurture.accountGroups[a.id] || '').trim();
      if (g) out[g] = (out[g] || 0) + 1;
    }
    return out;
  }, [state.accounts, nurture.accountGroups]);

  const ungroupedAccountsCount = useMemo(
    () => (state.accounts || []).filter(a => !String(nurture.accountGroups[a.id] || '').trim()).length,
    [state.accounts, nurture.accountGroups]
  );

  const visibleAccounts = useMemo(() => {
    const q = (acctSearch || query || '').trim().toLowerCase();
    return (state.accounts || []).filter(a => {
      const grp = String(nurture.accountGroups[a.id] || '').trim();
      if (acctGroupFilter === '__ungrouped__' && grp) return false;
      if (acctGroupFilter !== '__all__' && acctGroupFilter !== '__ungrouped__' && grp !== acctGroupFilter) return false;
      if (!q) return true;
      return `${a.name || ''} ${a.email || ''} ${a.fbid || ''} ${a.id || ''} ${grp}`.toLowerCase().includes(q);
    });
  }, [state.accounts, nurture.accountGroups, acctGroupFilter, acctSearch, query]);

  // 独立养号帖文分组列表 & 计数
  const nurturePostGroups = useMemo(() => {
    const raw = [...nurture.customGroups, ...(nurture.posts || []).map(p => String(p.group || '').trim())];
    return [...new Set(raw.map(x => String(x || '').trim()).filter(Boolean))];
  }, [nurture.customGroups, nurture.posts]);

  const nurturePostGroupCounts = useMemo(() => {
    const out = {};
    for (const p of nurture.posts || []) {
      const g = String(p.group || '').trim();
      if (g) out[g] = (out[g] || 0) + 1;
    }
    return out;
  }, [nurture.posts]);

  const ungroupedPostsCount = useMemo(
    () => (nurture.posts || []).filter(p => !String(p.group || '').trim()).length,
    [nurture.posts]
  );

  const postCategoryCounts = useMemo(() => {
    const counts = {all: nurture.posts.length, image: 0, video: 0, text: 0, bg: 0, missing: 0};
    for (const p of nurture.posts) {
      const cat = classifyNurtureCategory(p);
      if (counts[cat] !== undefined) counts[cat]++;
      if (p.drive && !p.thumbMedia) counts.missing++;
    }
    return counts;
  }, [nurture.posts]);

  const visiblePosts = useMemo(() => {
    const q = (postSearch || query || '').trim().toLowerCase();
    const list = (nurture.posts || []).filter(p => {
      const grp = String(p.group || '').trim();
      if (postGroupFilter === '__ungrouped__' && grp) return false;
      if (postGroupFilter !== '__all__' && postGroupFilter !== '__ungrouped__' && grp !== postGroupFilter) return false;
      if (postCatFilter === 'missing' && !(p.drive && !p.thumbMedia)) return false;
      if (postCatFilter !== 'all' && postCatFilter !== 'missing' && classifyNurtureCategory(p) !== postCatFilter) return false;
      if (!q) return true;
      return `${p.foreign || ''} ${p.zh || ''} ${p.promo || ''} ${p.note || ''} ${grp} ${p.guideNo || ''} ${p.id || ''}`.toLowerCase().includes(q);
    });
    const out = [...list];
    if (postSort === 'used-asc') {
      out.sort((a, b) => computeNurturePostUsage(a, nurture.jobs).postedCount - computeNurturePostUsage(b, nurture.jobs).postedCount);
    } else if (postSort === 'used-desc') {
      out.sort((a, b) => computeNurturePostUsage(b, nurture.jobs).postedCount - computeNurturePostUsage(a, nurture.jobs).postedCount);
    }
    return out;
  }, [nurture.posts, nurture.jobs, postGroupFilter, postCatFilter, postSearch, postSort, query]);

  const visibleJobs = useMemo(() => {
    const q = (query || '').trim().toLowerCase();
    return (nurture.jobs || []).filter(j => {
      if (jobStatusFilter !== 'all' && j.status !== jobStatusFilter) return false;
      if (!q) return true;
      const acctName = accountsById.get(j.account)?.name || j.account;
      const grpName = j.target === '@profile' ? '个人主页' : (groupsById.get(j.target)?.name || j.target);
      return `${acctName} ${grpName} ${j.caption || ''} ${j.error || ''}`.toLowerCase().includes(q);
    });
  }, [nurture.jobs, jobStatusFilter, query, accountsById, groupsById]);

  const allVisibleAcctsSelected = visibleAccounts.length > 0 && visibleAccounts.every(a => selectedAccountIds.includes(a.id));
  const toggleAcct = id => setSelectedAccountIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const toggleAllVisibleAccts = () => {
    if (allVisibleAcctsSelected) setSelectedAccountIds(prev => prev.filter(id => !visibleAccounts.some(a => a.id === id)));
    else setSelectedAccountIds(prev => [...new Set([...prev, ...visibleAccounts.map(a => a.id)])]);
  };

  const allVisiblePostsSelected = visiblePosts.length > 0 && visiblePosts.every(p => selectedPostIds.includes(p.id));
  const togglePost = id => setSelectedPostIds(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  const toggleAllVisiblePosts = () => {
    if (allVisiblePostsSelected) setSelectedPostIds(prev => prev.filter(id => !visiblePosts.some(p => p.id === id)));
    else setSelectedPostIds(prev => [...new Set([...prev, ...visiblePosts.map(p => p.id)])]);
  };

  async function startSelectedNurture(ids = selectedAccountIds) {
    if (!ids.length) { notify('请先勾选需要养号的个人账号', 'error'); return; }
    try {
      const res = await perform('nurture:start', {accountIds: ids});
      const startedCount = res?.count ?? (Array.isArray(res?.started) ? res.started.length : Number(res?.started || 0));
      const skippedText = res?.skippedCooldown ? `（已自动跳过 ${res.skippedCooldown} 个受限冷却账号）` : '';
      notify(`已启动 ${startedCount} 个个人账号养号任务（浏览器并发上限 ${settings.maxConcurrentBrowsers}）${skippedText}`);
    } catch (err) {
      notify(err.message || '启动养号失败', 'error');
    }
  }

  async function stopAllNurture() {
    const res = await perform('nurture:stop', {});
    notify(`已停止 ${res.stopped || 0} 个正在运行的养号任务`);
  }

  async function triggerRandomPostNow(ids = selectedAccountIds) {
    if (!ids.length) { notify('请先勾选至少一个账号再执行随机发帖', 'error'); return; }
    try {
      const res = await perform('nurture:random-post-now', {accountIds: ids, ignoreDailyLimit: false});
      notify(`已为 ${res.count || 0} 个个人账号派发随机发帖任务（已校验单号/单帖上限）`);
    } catch (err) {
      notify(err.message || '随机发帖失败', 'error');
    }
  }

  async function assignNurtureAccountGroup(ids, groupName) {
    if (!ids.length) return;
    await perform(
      'nurture:account-groups:assign',
      {accountIds: ids, group: groupName},
      groupName ? `已将 ${ids.length} 个账号归入养号分组“${groupName}”` : `已将 ${ids.length} 个账号移回养号未分组`
    );
  }

  async function assignNurturePostGroup(ids, groupName) {
    if (!ids.length) return;
    await perform(
      'nurture:posts:assign-group',
      {ids, group: groupName},
      groupName ? `已将 ${ids.length} 条养号帖文移至“${groupName}”` : `已将 ${ids.length} 条养号帖文移回未分组`
    );
  }

  async function saveAutoAccounts() {
    await perform('nurture:auto-accounts:set', {accountIds: selectedAccountIds}, `已更新后台自动养号名单（${selectedAccountIds.length} 个账号）`);
  }

  async function toggleAutoEnabled() {
    const next = !settings.autoEnabled;
    await perform('nurture:settings:save', {patch: {autoEnabled: next}}, next ? '已开启后台定时自动养号与随机发帖' : '已暂停后台定时自动养号');
  }

  async function saveSettings(nextDraft = draft) {
    await perform('nurture:settings:save', {patch: nextDraft}, '已保存养号时间段与策略设置');
  }

  // 统一时间段编辑 helpers
  function addScheduleWindow() {
    const cur = Array.isArray(draft.scheduleWindows) ? draft.scheduleWindows : [];
    const lastEnd = cur.length ? cur[cur.length - 1].end : '07:00';
    const [h] = String(lastEnd || '07:00').split(':').map(Number);
    const startH = String((Number.isFinite(h) ? h : 7) % 24).padStart(2, '0');
    const endH = String(((Number.isFinite(h) ? h : 7) + 1) % 24).padStart(2, '0');
    setDraft(d => ({...d, scheduleWindows: [...cur, {start: `${startH}:00`, end: `${endH}:00`}]}));
  }
  function updateScheduleWindow(idx, side, value) {
    setDraft(d => ({
      ...d,
      scheduleWindows: (d.scheduleWindows || []).map((w, i) => i === idx ? {...w, [side]: value} : w),
    }));
  }
  function removeScheduleWindow(idx) {
    setDraft(d => ({
      ...d,
      scheduleWindows: (d.scheduleWindows || []).filter((_, i) => i !== idx),
    }));
  }

  const runModeLabel = NURTURE_RUN_MODE_OPTIONS.find(o => o.id === settings.runMode)?.title || '养号模式';
  const actionModeLabel = NURTURE_ACTION_MODE_OPTIONS.find(o => o.id === settings.actionMode)?.title || '浏览 + 点赞 + 发帖';
  const scheduleWinList = Array.isArray(settings.scheduleWindows) ? settings.scheduleWindows : [];
  const windowSummaryText = scheduleWinList.length === 0
    ? '全时间养号模式'
    : `${scheduleWinList.length} 个时间段 (${scheduleWinList.map(w => `${w.start}-${w.end}`).join(' / ')})`;

  return <div className="nurture-studio stack">
    {/* ==================== 1. 养号控制台 ==================== */}
    {section === 'console' && <>
      <SectionHead
        eyebrow="ACCOUNT NURTURE CONSOLE"
        title="养号控制台"
        description="独立个人号运营工作台：每个任务强制切回个人账号身份，在并发浏览器上限内模拟真实用户浏览首页与固定小组池；这里的账号分组完全独立于「账号管理」。"
        actions={<>
          <Button icon="folder" onClick={() => setGroupMgrMode('accounts')}>养号账号分组</Button>
          <Button
            icon={settings.autoEnabled ? 'pause' : 'play'}
            variant={settings.autoEnabled ? 'primary' : ''}
            onClick={toggleAutoEnabled}
          >
            {settings.autoEnabled ? '后台自动养号：运行中' : '开启后台自动养号'}
          </Button>
          {runningNurtureTasks.length > 0 && <Button icon="stop" variant="danger" onClick={stopAllNurture}>停止全部养号 ({runningNurtureTasks.length})</Button>}
          <Button icon="settings" variant="ghost" onClick={() => navigate?.('nurture-settings')}>时间段与策略</Button>
        </>}
      />

      <div className="kpi-grid">
        <Kpi label="并发养号浏览器" value={`${runningNurtureTasks.length} / ${settings.maxConcurrentBrowsers}`} sub={status?.scheduleWindow?.allTime ? '全时间养号模式运行中' : status?.scheduleWindow?.active ? '当前处于运行时间段内' : '等待进入设定时间段'} icon="play" color="blue" />
        <Kpi label="运行与互动模式" value={runModeLabel} sub={`行为策略：${actionModeLabel}`} icon="spark" color="purple" />
        <Kpi label="发帖安全双上限" value={`${settings.maxPostsPerAccount} 条 / ${settings.maxUsesPerPost} 次`} sub="单账号每日上限 / 单帖文累计上限" icon="shield" color="green" />
        <Kpi label="养号库与排帖队列" value={`${nurture.posts.length} 帖 · ${nurture.jobs.filter(j => j.status === 'armed').length} 待发`} sub={`已纳入自动名单 ${nurture.autoAccountIds.length} 个账号`} icon="calendar" color="orange" />
      </div>

      <Card className="pad stack">
        <div className="nurture-toolbar">
          <span className="date-range-label">养号账号分组</span>
          <SmartGroupSelect
            value={acctGroupFilter}
            onChange={v => { setAcctGroupFilter(v); writeStored(NURTURE_ACCT_GROUP_KEY, v); }}
            groups={nurtureAcctGroups}
            counts={nurtureAcctGroupCounts}
            totalCount={(state.accounts || []).length}
            ungroupedCount={ungroupedAccountsCount}
            allLabel="全部养号账号"
            variant="filter"
            ariaLabel="按养号独立账号分组筛选"
            onQuickCreate={async name => {
              await perform('nurture:account-groups:manage', {action: 'add', name}, `已创建养号账号分组“${name}”`);
            }}
            onOpenManager={() => setGroupMgrMode('accounts')}
          />
          <Search value={acctSearch} onChange={setAcctSearch} placeholder="搜索账号名称 / 邮箱 / ID…" />
          <label className="nurture-check-inline">
            <input type="checkbox" checked={allVisibleAcctsSelected} onChange={toggleAllVisibleAccts} />
            <span>全选当前（已选 {selectedAccountIds.length} / {visibleAccounts.length}）</span>
          </label>
          <span className="spacer" />
          <Badge tone={status?.scheduleWindow?.active ? 'green' : 'blue'}>{windowSummaryText}</Badge>
        </div>

        <div className="nurture-batch-bar">
          <Button icon="play" variant="primary" disabled={!selectedAccountIds.length} onClick={() => startSelectedNurture()}>
            开始养号所选账号 ({selectedAccountIds.length})
          </Button>
          <Button icon="spark" disabled={!selectedAccountIds.length || !nurture.posts.length} onClick={() => triggerRandomPostNow()}>
            所选账号随机发一轮
          </Button>
          <Button icon="groups" disabled={!selectedAccountIds.length} onClick={() => setPoolModal({accountIds: selectedAccountIds})}>
            批量配置固定小组池
          </Button>
          <Button icon="check" variant="ghost" disabled={!selectedAccountIds.length} onClick={saveAutoAccounts}>
            设为自动养号名单
          </Button>
          {selectedAccountIds.length > 0 && <span className="row nowrap" style={{marginLeft: 'auto'}}>
            <SmartGroupSelect
              value={batchAcctGroup}
              onChange={setBatchAcctGroup}
              groups={nurtureAcctGroups}
              counts={nurtureAcctGroupCounts}
              includeAll={false}
              variant="compact"
              ariaLabel="批量移至养号账号分组"
              onQuickCreate={async name => {
                await perform('nurture:account-groups:manage', {action: 'add', name}, `已创建养号账号分组“${name}”`);
              }}
            />
            <Button icon="folder" variant="small" onClick={() => assignNurtureAccountGroup(selectedAccountIds, batchAcctGroup)}>移至养号分组</Button>
          </span>}
        </div>

        {visibleAccounts.length === 0
          ? <Empty icon="account" title="暂无可用个人账号" description="请先在「账号管理」添加并验证 Facebook 账号，随后即可在这里独立分组并启动养号。" compact />
          : <div className="nurture-account-list">
              {visibleAccounts.map(a => {
                const checked = selectedAccountIds.includes(a.id);
                const poolIds = nurture.accountPools[a.id] || [];
                const poolNames = poolIds.map(gid => groupsById.get(gid)?.name || gid);
                const stat = nurture.accountStats[a.id] || {};
                const runningTask = runningTaskByAccount.get(a.id) || null;
                const isRunning = Boolean(runningTask) || runningAccountSet.has(a.id);
                const isCooldown = a.status === 'account_restricted' || a.cooldown === true;
                const inAuto = nurture.autoAccountIds.includes(a.id);
                const acctGrp = String(nurture.accountGroups[a.id] || '').trim();
                const prog = runningTask?.nurtureProgress || null;
                const endsAtMs = prog?.endsAt ? Date.parse(prog.endsAt) : NaN;
                const remainHMS = Number.isFinite(endsAtMs) ? formatCountdownHMS(endsAtMs - nowMs) : null;
                const startedAtMs = Date.parse(prog?.startedAt || runningTask?.startedAt || runningTask?.created || '');
                const elapsedHMS = Number.isFinite(startedAtMs) ? formatCountdownHMS(Math.max(1000, nowMs - startedAtMs)) : null;
                const roundBadge = prog?.totalRounds > 0 ? `第 ${Math.max(1, prog.currentRound || 1)}/${prog.totalRounds} 轮` : '';
                const liveStepText = runningTask?.message || prog?.label || '正在执行养号任务…';
                return <div key={a.id} className={`nurture-account-row ${checked ? 'selected' : ''} ${isRunning ? 'running' : ''} ${isCooldown ? 'cooldown' : ''}`}>
                  <label className="nurture-row-check">
                    <input type="checkbox" checked={checked} onChange={() => toggleAcct(a.id)} />
                  </label>
                  <Avatar entity={a} size={42} />
                  <div className="nurture-account-info">
                    <div className="row wrap" style={{gap: 6}}>
                      <strong>{a.name || a.email || a.id}</strong>
                      {acctGrp ? <Badge tone="blue">{acctGrp}</Badge> : <Badge>养号未分组</Badge>}
                      {isCooldown ? <Badge tone="red">受限冷却中</Badge> : a.status === 'verified' ? <Badge tone="green">已验证</Badge> : <Badge>待验证</Badge>}
                      {inAuto && <Badge tone="purple">自动名单</Badge>}
                      {isRunning && <span className="nurture-countdown-pill" role="timer" aria-live="off">
                        <Icon name="clock" size={13} />
                        <span>{remainHMS ? `养号倒计时 ${remainHMS}` : (runningTask?.status === 'queued' ? '排队等待并发槽位…' : (elapsedHMS ? `养号进行中 · 已运行 ${elapsedHMS}` : '养号运行中…'))}</span>
                        {roundBadge && <em className="nurture-countdown-round">{roundBadge}</em>}
                      </span>}
                    </div>
                    <div className="row wrap" style={{gap: 8}}>
                      <small className="muted">
                        累计养号 {stat.sessions || 0} 次 · {stat.totalMinutes || 0} 分钟 · 浏览 {stat.groupsVisited || 0} 组 · 点赞 {stat.likesGiven || 0} 次 · 个人发帖 {stat.postsPublished || 0} 次
                      </small>
                    </div>
                    {isRunning && <small className="nurture-countdown-step">{liveStepText}</small>}
                    {isCooldown && <small className="inline-error">受限冷却期（已暂停自动发帖与养号，等待手动恢复）：{a.restrictedReason || a.loginMessage || a.message || 'Facebook 提示出现异常活动或需要移动设备验证'}</small>}
                    {!isRunning && !isCooldown && stat.lastStatus && /异常|失败|未能/.test(stat.lastStatus) && <small className="inline-error">{stat.lastStatus}</small>}
                  </div>
                  <div className="nurture-account-pool">
                    <div className="row wrap" style={{gap: 6}}>
                      <Badge tone={poolIds.length ? 'blue' : ''}>固定小组池：{poolIds.length} 个</Badge>
                      <SmartGroupSelect
                        value={acctGrp}
                        onChange={v => assignNurtureAccountGroup([a.id], v)}
                        groups={nurtureAcctGroups}
                        counts={nurtureAcctGroupCounts}
                        includeAll={false}
                        variant="compact"
                        ariaLabel={`调整 ${a.name} 的养号账号分组`}
                        onQuickCreate={async name => {
                          await perform('nurture:account-groups:manage', {action: 'add', name}, `已创建养号账号分组“${name}”`);
                        }}
                      />
                    </div>
                    {poolNames.length > 0 && <div className="row wrap" style={{gap: 4}}>
                      {poolNames.slice(0, 3).map((n, i) => <span key={i} className="nurture-pool-tag">{n}</span>)}
                      {poolNames.length > 3 && <span className="nurture-pool-tag">+{poolNames.length - 3}</span>}
                    </div>}
                    <small className="muted">{stat.lastNurturedAt ? `上次养号：${displayDate(stat.lastNurturedAt, tz)}` : '尚未养号'}</small>
                  </div>
                  <div className="row nowrap">
                    <Button icon="groups" variant="small" onClick={() => setPoolModal({singleAccount: a})}>小组池</Button>
                    {isCooldown
                      ? <Button icon="refresh" variant="small primary" onClick={() => perform('accounts:restore', {id: a.id}, `已解除“${a.name || a.id}”的受限冷却期，恢复正常使用`)}>恢复账号</Button>
                      : <Button icon="play" variant="small primary" disabled={isRunning} onClick={() => startSelectedNurture([a.id])}>{isRunning ? '养号中…' : '开始养号'}</Button>}
                  </div>
                </div>;
              })}
            </div>}
      </Card>
    </>}

    {/* ==================== 2. 养号专属帖文库（对齐专页帖文库设计） ==================== */}
    {section === 'library' && <>
      <SectionHead
        eyebrow="NURTURE CONTENT LIBRARY"
        title="养号专属帖文库"
        description="专为个人账号养号与个人发帖准备的内容库，结构与专页帖文库一致，支持 9 列标准表格导入、缩略图同步、单帖发布次数统计与上限拦截。"
        actions={<>
          <Button icon="folder" onClick={() => setGroupMgrMode('posts')}>分组设置</Button>
          <Button icon="upload" onClick={() => setImportModal(true)}>导入养号帖文</Button>
          <Button icon="plus" variant="primary" onClick={() => setPostModal({entity: null})}>新建帖文</Button>
        </>}
      />

      <div className="library-toolbar">
        <div className="segmented">
          {[
            ['all', '全部'],
            ['image', '图片'],
            ['video', '视频'],
            ['text', '文字帖'],
            ['bg', '彩帖'],
            ['missing', '待补缩略图'],
          ].map(([id, label]) => <button key={id} type="button" className={postCatFilter === id ? 'active' : ''} onClick={() => setPostCatFilter(id)}>
            {label}{id === 'missing' ? (postCategoryCounts.missing ? ` · ${postCategoryCounts.missing}` : '') : ` · ${postCategoryCounts[id] ?? 0}`}
          </button>)}
        </div>
        <span className="spacer" />
        <Button
          icon="refresh"
          disabled={!nurture.posts.some(p => p.drive)}
          onClick={() => perform('nurture:posts:sync-media', {ids: selectedPostIds.length ? selectedPostIds : nurture.posts.map(p => p.id)}, '已启动养号帖文素材与缩略图同步')}
        >
          {selectedPostIds.length ? `同步所选 ${selectedPostIds.length} 条素材` : '一键同步素材与缩略图'}
        </Button>
      </div>

      <div className="nurture-toolbar">
        <span className="date-range-label">帖文分组</span>
        <SmartGroupSelect
          value={postGroupFilter}
          onChange={v => { setPostGroupFilter(v); writeStored(NURTURE_POST_GROUP_KEY, v); }}
          groups={nurturePostGroups}
          counts={nurturePostGroupCounts}
          totalCount={nurture.posts.length}
          ungroupedCount={ungroupedPostsCount}
          allLabel="全部养号帖文"
          variant="filter"
          ariaLabel="按分组筛选养号帖文"
          onQuickCreate={async name => {
            await perform('nurture:post-groups:manage', {action: 'add', name}, `已创建养号帖文分组“${name}”`);
          }}
          onOpenManager={() => setGroupMgrMode('posts')}
        />
        <Search value={postSearch} onChange={setPostSearch} placeholder="搜索引导语 / 中文参考 / 推广链接 / 备注…" />
        <span className="spacer" />
        <Badge tone="blue">单帖发布上限：{settings.maxUsesPerPost} 次</Badge>
      </div>

      {nurture.posts.length > 0 && <div className="row wrap library-select">
        <label className="check">
          <input type="checkbox" checked={allVisiblePostsSelected} onChange={toggleAllVisiblePosts} />
          选择当前列表
        </label>
        <small>{selectedPostIds.length ? `已选择 ${selectedPostIds.length} 条` : `${visiblePosts.length} 条养号帖文`}</small>
        <Button
          icon="calendar"
          variant="primary small"
          disabled={!selectedPostIds.length}
          onClick={() => setBulkModal({postIds: selectedPostIds})}
        >
          一键批量排帖{selectedPostIds.length ? `（已选 ${selectedPostIds.length} 条）` : ''}
        </Button>
        {selectedPostIds.length > 0 && <span className="row nowrap">
          <SmartGroupSelect
            value={batchPostGroup}
            onChange={setBatchPostGroup}
            groups={nurturePostGroups}
            counts={nurturePostGroupCounts}
            includeAll={false}
            variant="compact"
            ariaLabel="批量移动养号帖文分组"
            onQuickCreate={async name => {
              await perform('nurture:post-groups:manage', {action: 'add', name}, `已创建养号帖文分组“${name}”`);
            }}
          />
          <Button icon="folder" variant="small" onClick={() => assignNurturePostGroup(selectedPostIds, batchPostGroup)}>移至分组</Button>
        </span>}
        <span className="spacer" />
        <select className="compact-select" aria-label="养号帖文排序" value={postSort} onChange={e => setPostSort(e.target.value)}>
          <option value="newest">最新导入在前</option>
          <option value="used-asc">发布次数少在前</option>
          <option value="used-desc">发布次数多在前</option>
        </select>
        <Button
          icon="trash"
          variant="small ghost"
          disabled={!selectedPostIds.length}
          onClick={async () => {
            if (!(await confirm(`确定删除所选 ${selectedPostIds.length} 条养号帖文吗？`, {title: '删除养号帖文', confirmLabel: '确认删除', danger: true}))) return;
            await perform('nurture:posts:delete', {ids: selectedPostIds}, '已删除所选养号帖文');
            setSelectedPostIds([]);
          }}
        >
          删除所选{selectedPostIds.length ? `（${selectedPostIds.length}）` : ''}
        </Button>
      </div>}

      {nurture.posts.length === 0
        ? <Card><Empty
            icon="library"
            title="养号专属帖文库还是空的"
            description="点击「导入养号帖文」可直接按专页帖文库相同的 9 列表头粘贴或导入 Google 表格，支持多图、视频与彩帖。"
            action={<div className="row"><Button icon="upload" variant="primary" onClick={() => setImportModal(true)}>导入第一批养号帖文</Button><Button icon="plus" onClick={() => setPostModal({entity: null})}>手动新建</Button></div>}
          /></Card>
        : visiblePosts.length === 0
          ? <Empty title="没有符合条件的养号帖文" description="试试切换分组、类型或清空搜索词。" />
          : <div className="post-grid">
              {visiblePosts.map(p => {
                const checked = selectedPostIds.includes(p.id);
                const mode = resolveNurturePostMode(p);
                const photoCount = nurtureMediaCount(p);
                const usage = computeNurturePostUsage(p, nurture.jobs);
                const capReached = usage.totalUsed >= settings.maxUsesPerPost;
                return <Card key={p.id} className={`post-card ${checked ? 'selected' : ''}`}>
                  <div className="post-visual">
                    <Media
                      id={p.thumbMedia || p.mediaId}
                      fallback={<div className="post-placeholder">
                        <Icon name={p.drive ? 'image' : 'records'} size={34} />
                        <span>{p.drive ? '同步后显示缩略图' : mode === 'bg_text' ? `彩帖背景 ${p.bgId}` : '文字帖'}</span>
                      </div>}
                    />
                    <label className="card-checkbox" aria-label="选择养号帖文">
                      <input type="checkbox" checked={checked} onChange={() => togglePost(p.id)} />
                    </label>
                    {(mode === 'video' || mode === 'reels') && <span className="post-video-play"><Icon name="play" size={26} /></span>}
                    <span className="post-type">{NURTURE_PUBLISH_MODE_LABELS[mode] || '帖文'}{photoCount > 1 ? ` · ${photoCount} 张图` : ''}</span>
                    <div className="post-visual-counts">
                      <span className={`post-published-count ${capReached ? 'capped' : ''}`} title={`已发 ${usage.postedCount} 次，待发 ${usage.pendingJobs} 条，上限 ${settings.maxUsesPerPost} 次`}>
                        <Icon name={capReached ? 'lock' : 'check'} size={13} />
                        已发 {usage.postedCount}/{settings.maxUsesPerPost} 次
                      </span>
                      {usage.pendingJobs > 0 && <span className="post-scheduled-count">
                        <Icon name="calendar" size={12} />已排 {usage.pendingJobs} 条
                      </span>}
                    </div>
                  </div>
                  <div className="post-imported">导入时间：{p.createdAt ? displayDateTime(p.createdAt, tz) : '未记录'}</div>
                  <div className="post-body">
                    <div className="row wrap">
                      <code>{p.guideNo || p.id.slice(0, 14)}</code>
                      {p.group ? <Badge tone="blue">{p.group}</Badge> : <Badge>未分组</Badge>}
                      {p.bgId && <Badge tone="purple">背景 {p.bgId}</Badge>}
                      {capReached && <Badge tone="red">已达上限</Badge>}
                    </div>
                    <div className="inline-group-row">
                      <small className="muted">分组</small>
                      <SmartGroupSelect
                        value={p.group || ''}
                        onChange={v => assignNurturePostGroup([p.id], v)}
                        groups={nurturePostGroups}
                        counts={nurturePostGroupCounts}
                        includeAll={false}
                        variant="compact"
                        ariaLabel="切换养号帖文分组"
                        onQuickCreate={async name => {
                          await perform('nurture:post-groups:manage', {action: 'add', name}, `已创建养号帖文分组“${name}”`);
                        }}
                      />
                    </div>
                    <div className="post-flag-row">
                      <button
                        type="button"
                        className={`post-flag ${p.fbAiLabel ? 'on' : ''}`}
                        aria-pressed={p.fbAiLabel === true}
                        onClick={() => perform('nurture:posts:save', {entity: {...p, fbAiLabel: !p.fbAiLabel}}, `AI 标签已${!p.fbAiLabel ? '开启' : '关闭'}`)}
                      >
                        <span className="post-flag-dot" />AI 标签 · {p.fbAiLabel ? '开' : '关'}
                      </button>
                    </div>
                    <h3 className="clamp3">{p.foreign || '（纯素材帖，无正文）'}</h3>
                    {p.zh && <p className="post-translation clamp2">{p.zh}</p>}
                    {p.promo && <small className="muted break-all clamp1">推广：{p.promo}</small>}
                    {p.note && <small className="muted clamp2">备注：{p.note}</small>}
                    <div className="row post-status">
                      <Badge tone={p.mediaSyncStatus === 'failed' ? 'red' : p.mediaId ? 'green' : ''}>
                        {p.drive ? (p.mediaSyncStatus === 'failed' ? '同步失败' : p.mediaId ? '素材已同步' : '待同步素材') : '无需下载'}
                      </Badge>
                      <span className="spacer" />
                      <span className={`post-count-highlight ${capReached ? 'capped' : usage.postedCount > 0 ? 'published' : ''}`}>
                        已发 <strong>{usage.postedCount}</strong> / {settings.maxUsesPerPost} 次
                      </span>
                    </div>
                    <div className="post-actions">
                      <Button icon="calendar" variant="primary" disabled={capReached} title={capReached ? '该帖文已达最大发布次数上限' : '安排个人账号发布'} onClick={() => setBulkModal({postIds: [p.id]})}>排帖</Button>
                      <Button icon="edit" variant="small" onClick={() => setPostModal({entity: p})}>编辑</Button>
                      <Button icon="eye" variant="small" onClick={() => setPreviewPost(p)}>预览</Button>
                      <span className="spacer" />
                      {p.drive && <IconButton icon="refresh" label="同步素材" onClick={() => perform('nurture:posts:sync-media', {ids: [p.id]}, '已启动素材同步')} />}
                      <IconButton icon="trash" label="删除帖文" onClick={async () => {
                        if (!(await confirm('确定删除这条养号帖文吗？', {title: '删除养号帖文', confirmLabel: '删除', danger: true}))) return;
                        await perform('nurture:posts:delete', {ids: [p.id]}, '已删除养号帖文');
                        setSelectedPostIds(prev => prev.filter(id => id !== p.id));
                      }} />
                    </div>
                  </div>
                </Card>;
              })}
            </div>}
    </>}

    {/* ==================== 3. 养号排帖队列 ==================== */}
    {section === 'queue' && <>
      <SectionHead
        eyebrow="NURTURE PUBLISH QUEUE"
        title="养号排帖队列"
        description="所有个人号手动批量排帖与随机自动发帖任务均在这里统一展示与调度，与专页排帖完全隔离。"
        actions={<>
          <Button icon="calendar" variant="primary" disabled={!nurture.posts.length} onClick={() => setBulkModal({postIds: nurture.posts.map(p => p.id)})}>批量随机排帖</Button>
          <Button icon="trash" onClick={() => perform('nurture:jobs:cleanup', {statuses: ['posted', 'canceled', 'failed']}, '已清理已完成/失败/取消的养号排帖')}>清理已完成/失败</Button>
        </>}
      />

      <Card className="pad stack">
        <div className="nurture-toolbar">
          <div className="segmented">
            {[
              ['all', `全部 (${nurture.jobs.length})`],
              ['armed', `待发布 (${nurture.jobs.filter(j => j.status === 'armed').length})`],
              ['running', `发布中 (${nurture.jobs.filter(j => j.status === 'running').length})`],
              ['posted', `已发布 (${nurture.jobs.filter(j => j.status === 'posted').length})`],
              ['paused', `已暂停 (${nurture.jobs.filter(j => j.status === 'paused').length})`],
              ['failed', `失败 (${nurture.jobs.filter(j => j.status === 'failed').length})`],
            ].map(([k, label]) => <button key={k} type="button" className={jobStatusFilter === k ? 'active' : ''} onClick={() => setJobStatusFilter(k)}>{label}</button>)}
          </div>
          <span className="spacer" />
          <Badge tone="blue">运行模式：{runModeLabel} · {actionModeLabel}</Badge>
        </div>

        {visibleJobs.length === 0
          ? <Empty icon="calendar" title="暂无养号排帖任务" description="在「养号专属帖文库」勾选多条帖文点击「一键批量排帖」，或切换到「随机发帖模式」即可自动生成。" compact />
          : <Table headers={['计划时间', '个人账号', '目标位置', '来源', '内容预览', '状态 / 链接', '操作']}>
              {visibleJobs.map(j => {
                const acct = accountsById.get(j.account);
                const grp = j.target === '@profile' ? null : groupsById.get(j.target);
                const [stLabel, stToneRaw] = NURTURE_JOB_STATUS_META[j.status] || [j.status, ''];
                const stTone = stToneRaw === 'ok' ? 'green' : stToneRaw === 'bad' ? 'red' : stToneRaw === 'accent' || stToneRaw === 'info' ? 'blue' : '';
                return <tr key={j.id}>
                  <td className="nowrap">{displayDate(j.time, tz)}</td>
                  <td><strong>{acct?.name || j.account}</strong></td>
                  <td>{j.target === '@profile' ? <Badge tone="purple">个人主页</Badge> : <span>{grp?.name || j.target}</span>}</td>
                  <td><Badge>{j.sourceMode === 'random' ? '随机模式' : '手动排帖'}</Badge></td>
                  <td style={{maxWidth: 280}}>
                    <div className="nurture-job-caption">{j.caption || '（纯素材）'}</div>
                    {j.error && <small className="inline-error">{j.error}</small>}
                  </td>
                  <td>
                    <Badge tone={stTone}>{stLabel}</Badge>
                    {j.link && <div style={{marginTop: 4}}><Button variant="small ghost" icon="globe" onClick={() => perform('external:open', {url: j.link})}>打开链接</Button></div>}
                  </td>
                  <td className="nowrap">
                    <div className="row nowrap">
                      {['armed', 'paused', 'failed'].includes(j.status) && <Button icon="play" variant="small primary" onClick={() => perform('nurture:jobs:run-now', {id: j.id}, '已启动个人号发帖')}>立即发</Button>}
                      {j.status === 'armed' && <Button variant="small" onClick={() => perform('nurture:jobs:update', {id: j.id, patch: {status: 'paused'}}, '已暂停')}>暂停</Button>}
                      {j.status === 'paused' && <Button variant="small" onClick={() => perform('nurture:jobs:update', {id: j.id, patch: {status: 'armed'}}, '已恢复')}>恢复</Button>}
                      {j.status !== 'running' && j.status !== 'posted' && <IconButton icon="trash" label="取消任务" onClick={() => perform('nurture:jobs:update', {id: j.id, patch: {status: 'canceled'}}, '已取消')} />}
                    </div>
                  </td>
                </tr>;
              })}
            </Table>}
      </Card>
    </>}

    {/* ==================== 4. 时间段与策略设置（统一时间段 + 可视化无遮挡布局） ==================== */}
    {section === 'settings' && <>
      <SectionHead
        eyebrow="NURTURE SCHEDULE & POLICY"
        title="时间段与策略设置"
        description="统一配置养号与发帖时间段、运行模式、互动行为以及单账号/单帖文安全双上限；有排帖时按计划自动发帖，无排帖时自动持续浏览养号。"
        actions={<>
          <Button variant="ghost" onClick={() => setDraft(d => ({...d, scheduleWindows: [], runMode: 'nurture', actionMode: 'browse_like_post', maxPostsPerAccount: 3, maxUsesPerPost: 5, frequencyMode: 'rounds', rounds: 3, maxConcurrentBrowsers: 3}))}>恢复默认值</Button>
          <Button icon="check" variant="primary" onClick={() => saveSettings(draft)}>保存策略设置</Button>
        </>}
      />

      {/* 卡片 1：统一的养号与发帖时间段设置 */}
      <Card title="养号与发帖时间段设置" description={`当前时区：${tz}。养号与发帖共用同一套时间段——有排帖/随机发帖任务时在时间段内自动发帖，没有发帖任务时自动持续浏览养号。`} className="pad stack">
        {(draft.scheduleWindows || []).length === 0 ? (
          <div className="nurture-alltime-banner">
            <strong>全时间养号模式</strong>
            <small>不受时间限制，只要软件开启且启用自动养号就会持续运行；有排帖时按计划发帖，无排帖时持续浏览养号（添加一个时间段来限定具体时段）</small>
          </div>
        ) : (
          <div className="nurture-window-list">
            {(draft.scheduleWindows || []).map((w, idx) => <div key={idx} className="nurture-window-row">
              <span className="nurture-window-label">时间段{idx + 1}:</span>
              <div className="nurture-window-pill">
                <Time24Select value={w.start} onChange={v => updateScheduleWindow(idx, 'start', v)} ariaLabel={`时间段${idx + 1}开始`} />
                <span className="nurture-window-arrow">→</span>
                <Time24Select value={w.end} onChange={v => updateScheduleWindow(idx, 'end', v)} ariaLabel={`时间段${idx + 1}结束`} />
                <Icon name="clock" size={16} />
              </div>
              <button type="button" className="nurture-window-remove" title="删除此时间段" onClick={() => removeScheduleWindow(idx)}>−</button>
            </div>)}
          </div>
        )}
        <div className="row wrap">
          <Button icon="plus" variant="primary" onClick={addScheduleWindow}>添加一个时间段</Button>
          <Button variant="small" onClick={() => setDraft(d => ({...d, scheduleWindows: DEFAULT_POST_WINDOWS.map(w => ({...w}))}))}>填入常用三时段 (07-08 / 12-13 / 19-20)</Button>
          {(draft.scheduleWindows || []).length > 0 && <Button variant="ghost" onClick={() => setDraft(d => ({...d, scheduleWindows: []}))}>恢复全时间养号模式</Button>}
        </div>
      </Card>

      {/* 卡片 2：运行模式、互动行为与双上限（大卡片点选，彻底解决下拉框遮挡问题） */}
      <Card title="运行模式、互动行为与发帖双上限" description="清晰选择当前是纯养号模式还是随机发帖模式，并分别设定单账号每日上限与单帖文累计发布上限（手动排帖与随机发帖统一生效）。" className="pad stack">
        <div className="stack gap-small">
          <strong className="nurture-field-title">1. 运行模式</strong>
          <div className="nurture-mode-grid cols-2">
            {NURTURE_RUN_MODE_OPTIONS.map(opt => {
              const active = draft.runMode === opt.id;
              return <button key={opt.id} type="button" className={`nurture-mode-card ${active ? 'active' : ''}`} onClick={() => setDraft(d => ({...d, runMode: opt.id}))}>
                <div className="row">
                  <span className="nurture-mode-dot" />
                  <strong>{opt.title}</strong>
                  <span className="spacer" />
                  {active && <Badge tone="blue">当前已选</Badge>}
                </div>
                <p>{opt.desc}</p>
              </button>;
            })}
          </div>
        </div>

        <div className="nurture-settings-divider" />

        <div className="stack gap-small">
          <strong className="nurture-field-title">2. 养号互动行为</strong>
          <div className="nurture-mode-grid cols-3">
            {NURTURE_ACTION_MODE_OPTIONS.map(opt => {
              const active = draft.actionMode === opt.id;
              return <button key={opt.id} type="button" className={`nurture-mode-card ${active ? 'active' : ''}`} onClick={() => setDraft(d => ({...d, actionMode: opt.id, allowLike: opt.id !== 'browse_only'}))}>
                <div className="row">
                  <span className="nurture-mode-dot" />
                  <strong>{opt.title}</strong>
                  <span className="spacer" />
                  {active && <Badge tone="blue">已选</Badge>}
                </div>
                <p>{opt.desc}</p>
              </button>;
            })}
          </div>
        </div>

        <div className="nurture-settings-divider" />

        <div className="stack gap-small">
          <strong className="nurture-field-title">3. 发帖数量双上限（手动排帖与随机发帖统一遵守）</strong>
          <div className="form-grid">
            <Field label="单个账号每日发帖上限（条 / 天）" hint="防止单个个人号一天发帖过多触发风控；手动排帖和随机发帖到达该值后都会自动拦截。">
              <input
                type="number"
                min={1}
                max={100}
                value={draft.maxPostsPerAccount}
                onChange={e => {
                  const v = Math.max(1, Math.min(100, Number(e.target.value) || 1));
                  setDraft(d => ({...d, maxPostsPerAccount: v, randomDailyLimitPerAccount: v}));
                }}
              />
            </Field>
            <Field label="单条帖文最大发布次数上限（次 / 帖）" hint="每条养号帖文累计被不同账号或小组发布达到此次数后，将自动停用，不再被手动排帖或随机抽帖选中。">
              <input
                type="number"
                min={1}
                max={100}
                value={draft.maxUsesPerPost}
                onChange={e => setDraft(d => ({...d, maxUsesPerPost: Math.max(1, Math.min(100, Number(e.target.value) || 1))}))}
              />
            </Field>
          </div>
          <div className="row wrap" style={{marginTop: 6}}>
            <span className="muted">随机发帖目标范围：</span>
            <label className="nurture-check-inline">
              <input type="checkbox" checked={draft.randomIncludeGroups !== false} onChange={e => setDraft(d => ({...d, randomIncludeGroups: e.target.checked}))} />
              <span>账号固定养号小组池</span>
            </label>
            <label className="nurture-check-inline">
              <input type="checkbox" checked={draft.randomIncludeProfile !== false} onChange={e => setDraft(d => ({...d, randomIncludeProfile: e.target.checked}))} />
              <span>个人主页（@profile）</span>
            </label>
          </div>
        </div>
      </Card>

      {/* 卡片 3：养号频率设置 */}
      <Card title="养号频率设置" description="控制单个账号每次启动养号后的浏览时长或随机轮数。" className="pad stack">
        <div className="row wrap" style={{gap: 22}}>
          <label className="nurture-radio"><input type="radio" name="freqMode" checked={draft.frequencyMode === 'always'} onChange={() => setDraft(d => ({...d, frequencyMode: 'always'}))} /><span>一直养号</span></label>
          <label className="nurture-radio"><input type="radio" name="freqMode" checked={draft.frequencyMode === 'duration'} onChange={() => setDraft(d => ({...d, frequencyMode: 'duration'}))} /><span>按时长</span></label>
          <label className="nurture-radio"><input type="radio" name="freqMode" checked={draft.frequencyMode === 'rounds'} onChange={() => setDraft(d => ({...d, frequencyMode: 'rounds'}))} /><span>按轮数</span></label>
        </div>
        <div className="form-grid">
          {draft.frequencyMode === 'rounds' && <Field label="每次新生成养号任务时，重复随机养（轮）">
            <input type="number" min={1} max={30} value={draft.rounds} onChange={e => setDraft(d => ({...d, rounds: Number(e.target.value) || 1}))} />
          </Field>}
          {draft.frequencyMode === 'duration' && <Field label="每次养号持续浏览时长（分钟）">
            <input type="number" min={1} max={180} value={draft.durationMinutes} onChange={e => setDraft(d => ({...d, durationMinutes: Number(e.target.value) || 5}))} />
          </Field>}
          {draft.frequencyMode === 'always' && <Note>一直养号模式：单次会话最长持续 30 分钟后自动保存状态并按冷却间隔循环下一轮，防止长时间挂机导致浏览器内存膨胀。</Note>}
          <Field label="每轮从固定小组池随机浏览小组数">
            <input type="number" min={1} max={20} value={draft.groupsPerRound} onChange={e => setDraft(d => ({...d, groupsPerRound: Number(e.target.value) || 2}))} />
          </Field>
          <Field label="后台自动养号冷却间隔（分钟）">
            <input type="number" min={5} max={720} value={draft.autoCooldownMinutes} onChange={e => setDraft(d => ({...d, autoCooldownMinutes: Number(e.target.value) || 45}))} />
          </Field>
        </div>
      </Card>

      {/* 卡片 4：通用配置 */}
      <Card title="通用并发与安全配置" className="pad stack">
        <div className="nurture-general-grid">
          <div className="stack">
            <Field label={`浏览器最大运行数量限制：${draft.maxConcurrentBrowsers} 个并发窗口`}>
              <div className="row">
                <input
                  type="range"
                  min={1}
                  max={30}
                  value={draft.maxConcurrentBrowsers}
                  onChange={e => setDraft(d => ({...d, maxConcurrentBrowsers: Number(e.target.value) || 1}))}
                  className="bulk-count-slider"
                  style={{'--pct': `${((draft.maxConcurrentBrowsers - 1) / 29) * 100}%`, flex: 1}}
                />
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={draft.maxConcurrentBrowsers}
                  onChange={e => setDraft(d => ({...d, maxConcurrentBrowsers: Math.max(1, Math.min(30, Number(e.target.value) || 1))}))}
                  style={{width: 78}}
                />
              </div>
            </Field>
            <Field label="小组养号时点赞帖文所需要的最低互动数量" hint="只在「浏览 + 点赞」或「浏览 + 点赞 + 发帖」模式下生效；仅点赞热门高互动帖，避免对冷门广告帖误赞。">
              <input
                type="number"
                min={0}
                max={100000}
                value={draft.minLikeInteractions}
                onChange={e => setDraft(d => ({...d, minLikeInteractions: Math.max(0, Number(e.target.value) || 0)}))}
              />
            </Field>
          </div>

          <div className="stack">
            <label className="mp-switch">
              <input type="checkbox" checked={draft.personalIdentityOnly !== false} onChange={e => setDraft(d => ({...d, personalIdentityOnly: e.target.checked}))} />
              <span className="mp-switch-text">
                <span>只使用个人身份养号与发帖（强烈推荐开启）</span>
                <small>执行前自动四级兜底切回个人账号（DOM 菜单 + 个人主页 + Gemini/Groq AI 视觉 + 身份重置校验），绝不用专页身份。</small>
              </span>
            </label>
            <label className="mp-switch">
              <input type="checkbox" checked={draft.autoEnabled === true} onChange={e => setDraft(d => ({...d, autoEnabled: e.target.checked}))} />
              <span className="mp-switch-text">
                <span>开启后台定时自动养号与随机发帖</span>
                <small>在统一时间段内按并发上限自动轮换运行，无排帖时自动持续养号浏览。</small>
              </span>
            </label>
            <div className="row wrap" style={{gap: 14, paddingTop: 4}}>
              <label className="nurture-check-inline"><input type="checkbox" checked={draft.browseHomeFeed !== false} onChange={e => setDraft(d => ({...d, browseHomeFeed: e.target.checked}))} /><span>浏览 Facebook 首页信息流</span></label>
              <label className="nurture-check-inline"><input type="checkbox" checked={draft.browseGroupPool !== false} onChange={e => setDraft(d => ({...d, browseGroupPool: e.target.checked}))} /><span>浏览账号固定小组池</span></label>
              <label className="nurture-check-inline"><input type="checkbox" checked={draft.openPostsToRead !== false} onChange={e => setDraft(d => ({...d, openPostsToRead: e.target.checked}))} /><span>随机点进帖文阅读</span></label>
            </div>
          </div>
        </div>

        <div className="row" style={{justifyContent: 'flex-end', paddingTop: 6}}>
          <Button icon="check" variant="primary" onClick={() => saveSettings(draft)}>保存全部养号设置</Button>
        </div>
      </Card>
    </>}

    {/* ==================== 弹窗区 ==================== */}
    {groupMgrMode && <NurtureGroupManagerModal mode={groupMgrMode} onClose={() => setGroupMgrMode(null)} />}
    {poolModal && <AccountPoolModal accountIds={poolModal.accountIds} singleAccount={poolModal.singleAccount} onClose={() => setPoolModal(null)} />}
    {postModal && <NurturePostModal entity={postModal.entity} onClose={() => setPostModal(null)} />}
    {importModal && <NurtureImportModal onClose={() => setImportModal(false)} />}
    {bulkModal && <NurtureBulkScheduleModal selectedPostIds={bulkModal.postIds || []} onClose={() => setBulkModal(null)} />}
    {previewPost && <Modal title="养号帖文预览" wide onClose={() => setPreviewPost(null)}>
      <div className="stack">
        {(previewPost.thumbMedia || previewPost.mediaId) && <Media id={previewPost.thumbMedia || previewPost.mediaId} style={{maxHeight: 340, borderRadius: 12}} />}
        {previewPost.foreign && <div className="caption-block">{previewPost.foreign}</div>}
        {previewPost.zh && <Note>中文参考（不发布）：{previewPost.zh}</Note>}
        {previewPost.promo && <small className="break-all">推广链接：{previewPost.promo}</small>}
        {previewPost.bgId && <small>背景图ID：{previewPost.bgId}</small>}
        {previewPost.note && <small>备注：{previewPost.note}</small>}
      </div>
    </Modal>}
  </div>;
}
