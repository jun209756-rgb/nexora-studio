import React, { useMemo, useState } from 'react';
import { useMuse, Modal, Button, Badge, Field, Note, Avatar, DateTimePicker, Icon, number } from './ui.jsx';
import { displayDateTime } from './time.mjs';
import { EDIT_STATUS_LABELS, computeEditMetricsDelta, formatDeltaSigned } from './post-edits.mjs';

const EDIT_STATUS_TONE = {
  scheduled: 'orange',
  queued: 'blue',
  running: 'blue',
  succeeded: 'green',
  failed: 'red',
  canceled: '',
};

function currentCaptionOf(record) {
  if (!record) return '';
  if (typeof record.currentCaption === 'string') return record.currentCaption;
  const snap = record.contentSnapshot;
  if (snap && snap.known !== false && typeof snap.caption === 'string') return snap.caption;
  return '';
}

export function PostEditModal({ records = [], onClose }) {
  const { state, perform, notify } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  const isBatch = list.length > 1;
  const single = list.length === 1 ? list[0] : null;

  const [newCaption, setNewCaption] = useState(() => (single ? currentCaptionOf(single) : ''));
  const [mode, setMode] = useState('now'); // 'now' | 'scheduled'
  const [scheduledAt, setScheduledAt] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);

  const uniquePageIds = useMemo(() => [...new Set(list.map(r => String(r.page || '')).filter(Boolean))], [list]);
  const selectableAccounts = useMemo(() => {
    if (uniquePageIds.length !== 1) return [];
    const pid = uniquePageIds[0];
    const boundIds = new Set((state.bindings || []).filter(b => String(b.page) === pid).map(b => b.account));
    return (state.accounts || []).filter(a => boundIds.has(a.id));
  }, [uniquePageIds, state.bindings, state.accounts]);

  const canSubmit = !busy && newCaption.trim().length > 0 && (mode === 'now' || Boolean(scheduledAt));

  async function handleConfirm() {
    if (!list.length) return;
    setBusy(true);
    try {
      const res = await perform('post-edits:create', {
        recordIds: list.map(r => r.id),
        newCaption,
        mode,
        scheduledAt: mode === 'scheduled' ? scheduledAt : '',
        accountId,
      });
      if (mode === 'scheduled') {
        notify(`已设定 ${res?.created || list.length} 条定时改帖，将在 ${displayDateTime(scheduledAt, tz)} 自动打开帖文链接修改。`);
      } else {
        notify(`已启动 ${res?.created || list.length} 条改帖任务，浏览器将自动打开帖文并修改文案。`);
      }
      onClose();
    } catch (e) {
      notify(e.message || '提交改帖失败', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      wide
      title={isBatch ? `批量改帖（已选 ${list.length} 条帖文）` : '修改已发布帖文'}
      description={isBatch
        ? `输入一份目标文案，软件会自动打开所选的全部 ${list.length} 条帖文链接，将它们统一改成这里一模一样的文案，并记录改前互动数据与改帖时间。`
        : '修改后软件会自动打开这条帖文链接，先记录改前的点赞/评论/分享，再将帖文文案改成下面的内容。'}
      onClose={onClose}
      footer={
        <div className="row wrap" style={{ gap: 8, width: '100%' }}>
          <small className="muted">
            {mode === 'scheduled'
              ? (scheduledAt ? `计划于 ${displayDateTime(scheduledAt, tz)} 自动改帖` : '请选择定时改帖时间')
              : '点击确定后立刻启动浏览器改帖'}
          </small>
          <span className="spacer" />
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" icon={mode === 'scheduled' ? 'calendar' : 'edit'} disabled={!canSubmit} onClick={handleConfirm}>
            {busy ? '提交中…' : (mode === 'scheduled' ? `确定定时改帖（${list.length} 条）` : `确定立即改帖（${list.length} 条）`)}
          </Button>
        </div>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        {single ? (
          <div className="pe-target-card">
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <Avatar entity={state.pages.find(p => p.id === single.page)} size={28} />
              <strong>{state.pages.find(p => p.id === single.page)?.name || single.page}</strong>
              <Badge>{single.target === '@page' ? '专页主页' : (state.groups.find(g => g.id === single.target)?.name || single.target)}</Badge>
              <span className="spacer" />
              <small className="muted">
                当前互动：赞 {number(single.likes)} · 评 {number(single.comments)} · 转 {number(single.shares)}
              </small>
            </div>
            <small className="muted break-all">{single.link}</small>
          </div>
        ) : (
          <div className="pe-target-card">
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <Badge tone="blue">批量统一改帖</Badge>
              <strong>已选择 {list.length} 条已发布帖文</strong>
              <small className="muted">全部都会改成下方一模一样的文案；每条帖文各自独立记录改前点赞/评论/分享与改帖时间。</small>
            </div>
            <details className="pe-batch-list">
              <summary>查看所选的 {list.length} 条帖文链接</summary>
              <ul>
                {list.slice(0, 60).map(r => (
                  <li key={r.id}>
                    <strong>{state.pages.find(p => p.id === r.page)?.name || r.page}</strong>
                    <small className="muted"> · {r.link}</small>
                  </li>
                ))}
                {list.length > 60 && <li className="muted">… 其余 {list.length - 60} 条省略显示</li>}
              </ul>
            </details>
          </div>
        )}

        <Field
          label={isBatch ? '统一改帖文案（所选全部帖文都会改成这个内容）' : '改帖内容（将替换原帖正文）'}
          hint="按这里的原文逐字修改，支持换行与表情；执行时会自动核对文本框内容一致后再点击保存。"
        >
          <textarea
            rows={6}
            value={newCaption}
            onChange={e => setNewCaption(e.target.value)}
            placeholder={isBatch ? `输入要统一改成的文案，所选的 ${list.length} 条帖文都会改成这里一模一样的内容…` : '输入改帖后的新文案…'}
          />
          <div className="row" style={{ gap: 8, marginTop: 4 }}>
            <small className="muted">当前字数：{newCaption.length}</small>
            <span className="spacer" />
            {newCaption && <Button variant="small ghost" onClick={() => setNewCaption('')}>清空内容</Button>}
          </div>
        </Field>

        <div className="pe-timing-box">
          <strong>改帖时机</strong>
          <div className="bp-timemodes">
            <label className={`bp-timemode ${mode === 'now' ? 'on' : ''}`}>
              <input type="radio" name="pe-mode" checked={mode === 'now'} onChange={() => setMode('now')} />
              <span>
                <strong>立即改帖</strong>
                <small className="muted">点击确定后立刻打开账号浏览器改帖，改完自动关闭窗口。</small>
              </span>
            </label>
            <label className={`bp-timemode ${mode === 'scheduled' ? 'on' : ''}`}>
              <input type="radio" name="pe-mode" checked={mode === 'scheduled'} onChange={() => setMode('scheduled')} />
              <span>
                <strong>定时改帖</strong>
                <span className="bp-timepick">
                  <DateTimePicker
                    value={scheduledAt}
                    onChange={iso => { setScheduledAt(iso); setMode('scheduled'); }}
                    timezone={tz}
                    showShortcuts
                    allowClear
                  />
                </span>
                {mode === 'scheduled' && !scheduledAt && <small className="bp-short">请选择一个定时改帖时间</small>}
              </span>
            </label>
          </div>
        </div>

        {selectableAccounts.length > 0 && (
          <Field label="执行改帖账号（可选）" hint="默认自动选用该专页的健康绑定账号；也可指定其中一个账号执行。">
            <select value={accountId} onChange={e => setAccountId(e.target.value)}>
              <option value="">自动选择专页健康绑定账号（推荐）</option>
              {selectableAccounts.map(a => (
                <option key={a.id} value={a.id}>
                  {a.name || a.email || a.id}{(a.cooldown === true || a.status === 'account_restricted') ? '（受限冷却中）' : ''}
                </option>
              ))}
            </select>
          </Field>
        )}

        <Note>
          改帖前软件会先读取当前帖文的点赞、评论、分享作为「改前基线」，并记录改帖时间。改完后随时点「采集」刷新最新数据，就能在帖文下方直接看到改后新增了多少点赞、评论、转发。支持对同一条帖文多次改帖。
        </Note>
      </div>
    </Modal>
  );
}

function DeltaPill({ label, value }) {
  const num = value === null || value === undefined ? null : Number(value);
  const cls = num == null ? 'pe-delta-na' : num > 0 ? 'pe-delta-up' : num < 0 ? 'pe-delta-down' : 'pe-delta-zero';
  return <span className={`pe-delta ${cls}`}>{label} {formatDeltaSigned(num)}</span>;
}

export function RecordEditHistoryList({ record, edits = [], onCollectOne, compact = false }) {
  const { state, run } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const [expanded, setExpanded] = useState(false);
  if (!edits.length) return null;
  const visible = compact && !expanded ? edits.slice(0, 3) : edits;

  return (
    <div className="pe-history-list">
      <div className="pe-history-head">
        <span className="pe-history-title"><Icon name="edit" size={13} /> 改帖记录（共 {edits.length} 次）</span>
        {compact && edits.length > 3 && (
          <button type="button" className="sa-link-btn" onClick={() => setExpanded(v => !v)}>
            {expanded ? '收起' : `展开全部 ${edits.length} 条`}
          </button>
        )}
      </div>
      {visible.map(edit => {
        const diff = computeEditMetricsDelta(edit, record);
        const tone = EDIT_STATUS_TONE[edit.status] || '';
        const timeLabel = edit.status === 'succeeded' && edit.executedAt
          ? `改帖时间：${displayDateTime(edit.executedAt, tz)}`
          : (edit.mode === 'scheduled' && edit.scheduledAt
            ? `定时：${displayDateTime(edit.scheduledAt, tz)}`
            : `创建：${displayDateTime(edit.createdAt, tz)}`);
        return (
          <div key={edit.id} className={`pe-history-item pe-st-${edit.status}`}>
            <div className="pe-history-top">
              <Badge tone={tone}>{EDIT_STATUS_LABELS[edit.status] || edit.status}</Badge>
              <span className="pe-time">{timeLabel}</span>
              {edit.accountName && <small className="muted">账号：{edit.accountName}</small>}
              <span className="pe-caption-snippet" title={edit.newCaption}>改为：{edit.newCaption}</span>
              <span className="spacer" />
              <div className="row nowrap" style={{ gap: 6 }}>
                {edit.status === 'succeeded' && diff.needsRecollect && onCollectOne && (
                  <Button variant="small ghost" icon="refresh" onClick={() => onCollectOne(record.id)}>刷新改后数据</Button>
                )}
                {['scheduled', 'failed', 'canceled'].includes(edit.status) && (
                  <Button variant="small ghost" icon="play" onClick={() => run('post-edits:run-now', { id: edit.id }, '已启动立即改帖')}>
                    {edit.status === 'failed' ? '重试' : '立即改'}
                  </Button>
                )}
                {['scheduled', 'queued'].includes(edit.status) && (
                  <Button variant="small ghost" onClick={() => run('post-edits:cancel', { id: edit.id }, '已取消该定时改帖')}>取消</Button>
                )}
                {edit.status !== 'running' && (
                  <Button variant="small ghost" onClick={() => run('post-edits:delete', { id: edit.id }, '已删除该改帖记录')}>删除</Button>
                )}
              </div>
            </div>
            {edit.error && <small className="inline-error">{edit.error}</small>}
            {edit.status === 'succeeded' && (
              <div className="pe-metrics-compare">
                <span className="pe-metrics-group">
                  <small className="muted">改前：</small>
                  <span>赞 {number(diff.before.likes)} · 评 {number(diff.before.comments)} · 转 {number(diff.before.shares)}</span>
                </span>
                <span className="pe-metrics-arrow">→</span>
                <span className="pe-metrics-group">
                  <small className="muted">当前：</small>
                  <span>赞 {number(diff.current.likes)} · 评 {number(diff.current.comments)} · 转 {number(diff.current.shares)}</span>
                </span>
                <span className="pe-metrics-deltas">
                  <small className="muted">改后新增：</small>
                  <DeltaPill label="赞" value={diff.delta.likes} />
                  <DeltaPill label="评" value={diff.delta.comments} />
                  <DeltaPill label="转" value={diff.delta.shares} />
                  {diff.needsRecollect && <small className="muted">（改后尚未重新采集）</small>}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function RecordEditHistoryRow({ record, edits = [], colSpan = 12, onCollectOne }) {
  if (!edits.length) return null;
  return (
    <tr className="pe-subrow">
      <td colSpan={colSpan}>
        <RecordEditHistoryList record={record} edits={edits} onCollectOne={onCollectOne} compact />
      </td>
    </tr>
  );
}
