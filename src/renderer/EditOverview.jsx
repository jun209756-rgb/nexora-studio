import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, SectionHead, Card, Table, Button, Badge, Avatar, Media, Empty, Note, Icon, number } from './ui.jsx';
import { displayDate, displayDateTime } from './time.mjs';
import { editsForRecord, summarizeRecordEditGrowth, formatDeltaSigned } from './post-edits.mjs';
import { PostEditModal, RecordEditHistoryList } from './PostEditModal.jsx';

function recordCaptionOf(r) {
  if (!r) return '未记录正文';
  if (typeof r.currentCaption === 'string' && r.currentCaption.trim()) return r.currentCaption;
  if (r.contentSnapshot?.known === false) return '历史正文未知';
  return r.contentSnapshot?.caption || '无文字正文';
}

function recordImageOf(r, postMap) {
  if (!r) return '';
  const c = r.contentSnapshot || {};
  const direct = r.thumbMedia || c.thumbMedia || (c.mime?.startsWith('image/') ? c.mediaId : '') || r.thumb || '';
  if (direct) return direct;
  const post = r.post && postMap ? postMap.get(r.post) : null;
  if (!post) return '';
  return post.thumbMedia || (post.mediaMime?.startsWith('image/') ? post.mediaId : '') || '';
}

function formatCountdown(iso, nowMs) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return '';
  const diffSec = Math.floor((t - nowMs) / 1000);
  if (diffSec <= 0) return '即将执行';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = n => String(n).padStart(2, '0');
  return days > 0 ? `${days}天 ${pad(hours)}:${pad(mins)}:${pad(secs)}` : `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

function GrowthCell({ before, current, delta, unit = '' }) {
  const cls = delta == null ? 'pe-delta-na' : delta > 0 ? 'pe-delta-up' : delta < 0 ? 'pe-delta-down' : 'pe-delta-zero';
  return (
    <div className="eo-metric-cell">
      <div className="eo-metric-pair">
        <span className="muted">{number(before)}</span>
        <span className="eo-arrow">→</span>
        <strong>{number(current)}</strong>
      </div>
      <span className={`pe-delta ${cls}`}>{delta == null ? '待刷新' : `${formatDeltaSigned(delta)}${unit}`}</span>
    </div>
  );
}

export function EditOverviewView({ query = '', openModal, navigate }) {
  const { state, tasks, run, notify } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const editPostSilent = state.settings?.editPostSilent === true;
  const collectSilent = state.settings?.collectSilent === true;

  const [pageFilter, setPageFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'succeeded' | 'scheduled' | 'deferred' | 'failed' | 'grew'
  const [sortBy, setSortBy] = useState('likes-delta'); // 'likes-delta' | 'views-delta' | 'recent-edit' | 'next-sched' | 'edit-count'
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [editModalState, setEditModalState] = useState(null); // { records, tab }
  const [nowTick, setNowTick] = useState(() => Date.now());

  const collectors = useMemo(() => {
    const arr = Array.isArray(state.settings?.collectAccounts) && state.settings.collectAccounts.length
      ? state.settings.collectAccounts
      : (state.settings?.collector ? [state.settings.collector] : []);
    return arr.filter(id => (state.accounts || []).some(a => a.id === id));
  }, [state.settings?.collectAccounts, state.settings?.collector, state.accounts]);

  const collecting = useMemo(
    () => (tasks || []).some(t => ['metrics', 'collect'].includes(t.type) && ['running', 'queued'].includes(t.status)),
    [tasks],
  );

  // 把每条参与过改帖的帖文与它的全部改帖记录聚合成一行总览
  const postMap = useMemo(() => new Map((state.posts || []).map(p => [p.id, p])), [state.posts]);
  const items = useMemo(() => {
    const recordMap = new Map((state.records || []).map(r => [r.id, r]));
    const grouped = new Map();
    for (const e of state.postEdits || []) {
      if (!e || !e.recordId) continue;
      if (!grouped.has(e.recordId)) grouped.set(e.recordId, []);
      grouped.get(e.recordId).push(e);
    }
    const list = [];
    for (const [rid] of grouped.entries()) {
      const rec = recordMap.get(rid);
      if (!rec) continue;
      const edits = editsForRecord(state.postEdits, rid);
      const summary = summarizeRecordEditGrowth(rec, edits);
      const pageObj = (state.pages || []).find(p => p.id === rec.page);
      const groupObj = rec.target && rec.target !== '@page' ? (state.groups || []).find(g => g.id === rec.target) : null;
      list.push({ record: rec, edits, summary, pageObj, groupObj });
    }
    return list;
  }, [state.records, state.postEdits, state.pages, state.groups]);

  const hasCountdown = useMemo(() => items.some(it => Boolean(it.summary.nextScheduledAt)), [items]);
  useEffect(() => {
    if (!hasCountdown) return undefined;
    setNowTick(Date.now());
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasCountdown]);

  const filtered = useMemo(() => {
    const q = String(query || '').trim().toLowerCase();
    const out = items.filter(it => {
      if (pageFilter && it.record.page !== pageFilter) return false;
      if (statusFilter === 'succeeded' && it.summary.succeededCount === 0) return false;
      if (statusFilter === 'scheduled' && it.summary.scheduledCount === 0) return false;
      if (statusFilter === 'deferred' && it.summary.deferTotalCount === 0) return false;
      if (statusFilter === 'failed' && it.summary.failedCount === 0) return false;
      if (statusFilter === 'grew' && !it.summary.hasPositiveGrowth) return false;
      if (q) {
        const hay = [it.record.link, recordCaptionOf(it.record), it.pageObj?.name, it.groupObj?.name].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const numDesc = (a, b) => (b == null ? -1e15 : b) - (a == null ? -1e15 : a);
    out.sort((a, b) => {
      if (sortBy === 'likes-delta') return numDesc(a.summary.totalDelta.likes, b.summary.totalDelta.likes) || (b.summary.succeededCount - a.summary.succeededCount);
      if (sortBy === 'views-delta') return numDesc(a.summary.totalDelta.views, b.summary.totalDelta.views) || numDesc(a.summary.totalDelta.likes, b.summary.totalDelta.likes);
      if (sortBy === 'next-sched') {
        const ta = Date.parse(a.summary.nextScheduledAt || '') || 9e15;
        const tb = Date.parse(b.summary.nextScheduledAt || '') || 9e15;
        return ta - tb;
      }
      if (sortBy === 'edit-count') return b.summary.totalEdits - a.summary.totalEdits;
      const la = Date.parse(a.summary.lastExecutedAt || a.summary.nextScheduledAt || a.record.published || '') || 0;
      const lb = Date.parse(b.summary.lastExecutedAt || b.summary.nextScheduledAt || b.record.published || '') || 0;
      return lb - la;
    });
    return out;
  }, [items, pageFilter, statusFilter, sortBy, query]);

  const totals = useMemo(() => {
    let postsTotal = filtered.length;
    let postsEdited = 0;
    let succeeded = 0;
    let scheduled = 0;
    let deferred = 0;
    let failed = 0;
    let viewsGain = 0;
    let likesGain = 0;
    let commentsGain = 0;
    let sharesGain = 0;
    let viewsHas = false;
    let likesHas = false;
    let commentsHas = false;
    let sharesHas = false;
    for (const it of filtered) {
      const s = it.summary;
      if (s.succeededCount > 0) postsEdited++;
      succeeded += s.succeededCount;
      scheduled += s.scheduledCount;
      deferred += s.deferTotalCount;
      failed += s.failedCount;
      if (s.totalDelta.views != null) { viewsGain += s.totalDelta.views; viewsHas = true; }
      if (s.totalDelta.likes != null) { likesGain += s.totalDelta.likes; likesHas = true; }
      if (s.totalDelta.comments != null) { commentsGain += s.totalDelta.comments; commentsHas = true; }
      if (s.totalDelta.shares != null) { sharesGain += s.totalDelta.shares; sharesHas = true; }
    }
    return { postsTotal, postsEdited, succeeded, scheduled, deferred, failed, viewsGain, likesGain, commentsGain, sharesGain, viewsHas, likesHas, commentsHas, sharesHas };
  }, [filtered]);

  function collectRecordsNow(ids) {
    if (!ids.length) return;
    const accIds = collectors.length ? collectors : (state.accounts?.[0]?.id ? [state.accounts[0].id] : []);
    if (!accIds.length) {
      notify('请先到「发布记录与采集」或「账号管理」准备至少一个已登录 Facebook 账号再刷新数据。', 'error');
      return;
    }
    run('collect:start', { accountId: accIds[0], accountIds: accIds, recordIds: ids, options: { silent: collectSilent } }, `已启动刷新 ${ids.length} 条改帖帖文的最新互动数据`);
  }

  function toggleExpand(rid) {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(rid)) next.delete(rid);
      else next.add(rid);
      return next;
    });
  }

  const allExpanded = filtered.length > 0 && filtered.every(it => expandedIds.has(it.record.id));
  function toggleExpandAll() {
    if (allExpanded) setExpandedIds(new Set());
    else setExpandedIds(new Set(filtered.map(it => it.record.id)));
  }

  return (
    <>
      <SectionHead
        eyebrow="POST EDIT GROWTH OVERVIEW"
        title="改帖总览与增长复盘"
        description="一站式查看全部已改帖与定时改帖帖文的「首次改前 → 当前最新」增长情况、累计净增与下一轮改帖倒计时。"
        actions={
          <>
            <label className={`eo-silent-pill ${editPostSilent ? 'on' : ''}`} title="仅控制改帖时是否隐藏浏览器窗口；不影响采集也不影响发帖">
              <input
                type="checkbox"
                checked={editPostSilent}
                onChange={e => run('settings:save', { patch: { editPostSilent: e.target.checked } }, e.target.checked ? '已开启静默改帖：仅改帖时不弹浏览器窗口（不影响发帖和采集）' : '已关闭静默改帖：改帖时正常显示浏览器窗口')}
              />
              <span>🔇 静默改帖（仅改帖生效）</span>
            </label>
            <Button
              icon="refresh"
              variant="primary"
              disabled={collecting || !filtered.length}
              onClick={() => collectRecordsNow(filtered.map(it => it.record.id))}
            >
              {collecting ? '正在刷新数据…' : `一键刷新全部改帖数据（${filtered.length} 条）`}
            </Button>
            <Button variant="ghost" onClick={() => navigate('records')}>前往发布记录与采集</Button>
          </>
        }
      />

      <div className="eo-kpi-grid">
        <div className="mini-kpi">
          <span>参与改帖帖文</span>
          <strong>{totals.postsTotal}<small>条（已改 {totals.postsEdited}）</small></strong>
        </div>
        <div className="mini-kpi">
          <span>改帖任务进度</span>
          <strong className="eo-kpi-sub">
            <Badge tone="green">已改 {totals.succeeded}</Badge>
            <Badge tone="orange">待定 {totals.scheduled}</Badge>
            {totals.deferred > 0 && <Badge tone="purple">推迟 {totals.deferred}</Badge>}
            {totals.failed > 0 && <Badge tone="red">失败 {totals.failed}</Badge>}
          </strong>
        </div>
        <div className="mini-kpi">
          <span>改后累计新增观看</span>
          <strong className={totals.viewsHas && totals.viewsGain > 0 ? 'eo-gain-pos' : ''}>
            {totals.viewsHas ? formatDeltaSigned(totals.viewsGain) : '—'}
          </strong>
        </div>
        <div className="mini-kpi">
          <span>改后累计新增点赞</span>
          <strong className={totals.likesHas && totals.likesGain > 0 ? 'eo-gain-pos' : ''}>
            {totals.likesHas ? formatDeltaSigned(totals.likesGain) : '—'}
          </strong>
        </div>
        <div className="mini-kpi">
          <span>改后累计新增评 / 转</span>
          <strong className={totals.commentsGain + totals.sharesGain > 0 ? 'eo-gain-pos' : ''}>
            {totals.commentsHas ? formatDeltaSigned(totals.commentsGain) : '—'} / {totals.sharesHas ? formatDeltaSigned(totals.sharesGain) : '—'}
          </strong>
        </div>
      </div>

      <Card>
        <div className="toolbar pad">
          <select aria-label="按专页筛选改帖总览" value={pageFilter} onChange={e => setPageFilter(e.target.value)}>
            <option value="">全部专页</option>
            {(state.pages || []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select aria-label="按改帖状态筛选" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
            <option value="all">全部参与改帖（{items.length}）</option>
            <option value="succeeded">已执行改帖（看增长）</option>
            <option value="grew">改后有正增长</option>
            <option value="scheduled">有待定时改帖</option>
            <option value="deferred">触发过增长推迟</option>
            <option value="failed">存在改帖失败</option>
          </select>
          <select aria-label="改帖总览排序" value={sortBy} onChange={e => setSortBy(e.target.value)}>
            <option value="likes-delta">改后新增点赞最多</option>
            <option value="views-delta">改后新增观看最多</option>
            <option value="recent-edit">最近改帖时间在前</option>
            <option value="next-sched">下一轮倒计时最近</option>
            <option value="edit-count">改帖轮次最多</option>
          </select>
          <span className="spacer" />
          {filtered.length > 0 && (
            <Button variant="small ghost" onClick={toggleExpandAll}>
              {allExpanded ? '收起全部历次明细' : '展开全部历次明细'}
            </Button>
          )}
        </div>

        <Note>
          对比口径：每行均展示该帖<strong>「首次改帖前基线 → 当前最新采集」的累计净增长</strong>；点击「历次明细」可逐轮查看每一次改帖前后的单独增量与倒计时。改完后点「一键刷新」即可实时更新改后增长。
        </Note>

        <Table
          headers={['帖文与当前文案', '专页 / 位置', '改帖进度与倒计时', '观看量（改前 → 当前）', '点赞（改前 → 当前）', '评论（改前 → 当前）', '分享（改前 → 当前）', '操作']}
          empty={!filtered.length && (
            <Empty
              icon="edit"
              title="还没有改帖记录"
              description="去「发布记录与采集」为已发布的帖文启动手动改帖或随机改帖后，这里会自动汇总每条帖文改前与改后的真实增长情况。"
              action={<Button variant="primary" onClick={() => navigate('records')}>前往发布记录与采集</Button>}
            />
          )}
        >
          {filtered.map(({ record: r, edits, summary: s, pageObj, groupObj }) => {
            const isOpen = expandedIds.has(r.id);
            return (
              <React.Fragment key={r.id}>
                <tr>
                  <td style={{ minWidth: 240, maxWidth: 320 }}>
                    <button type="button" className="asset-cell" onClick={() => openModal({ type: 'recordDetail', record: r })}>
                      <Media id={recordImageOf(r, postMap)} style={{ width: 76, height: 76 }} />
                      <span>
                        <strong className="clamp2">{recordCaptionOf(r)}</strong>
                        <small className="muted">发布：{displayDate(r.published, tz)}</small>
                        <small className="muted">最近改帖：{s.lastExecutedAt ? displayDateTime(s.lastExecutedAt, tz) : '尚未执行'}</small>
                      </span>
                    </button>
                  </td>
                  <td>
                    <div className="stack" style={{ gap: 4 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <Avatar entity={pageObj} size={24} />
                        <strong>{pageObj?.name || r.page}</strong>
                      </div>
                      <small className="muted">{r.target === '@page' ? '专页主页' : (groupObj?.name || r.target)}</small>
                      <button type="button" className="sa-link-btn break-all clamp2" onClick={() => run('external:open', { url: r.link })}>打开原帖</button>
                    </div>
                  </td>
                  <td>
                    <div className="stack" style={{ gap: 5 }}>
                      <div className="row wrap" style={{ gap: 4 }}>
                        {s.succeededCount > 0 && <Badge tone="green">已改 {s.succeededCount} 次</Badge>}
                        {s.scheduledCount > 0 && <Badge tone="orange">待改 {s.scheduledCount} 次</Badge>}
                        {s.deferTotalCount > 0 && <Badge tone="purple">推迟 {s.deferTotalCount} 次</Badge>}
                        {s.failedCount > 0 && <Badge tone="red">失败 {s.failedCount} 次</Badge>}
                      </div>
                      {s.nextScheduledAt && (
                        <span className="pe-countdown-badge">⏳ 下一轮 {formatCountdown(s.nextScheduledAt, nowTick)}</span>
                      )}
                      {s.needsRecollect && <small className="muted">改后尚未刷新采集</small>}
                    </div>
                  </td>
                  <td><GrowthCell before={s.firstBefore.views} current={s.current.views} delta={s.totalDelta.views} /></td>
                  <td><GrowthCell before={s.firstBefore.likes} current={s.current.likes} delta={s.totalDelta.likes} /></td>
                  <td><GrowthCell before={s.firstBefore.comments} current={s.current.comments} delta={s.totalDelta.comments} /></td>
                  <td><GrowthCell before={s.firstBefore.shares} current={s.current.shares} delta={s.totalDelta.shares} /></td>
                  <td>
                    <div className="stack" style={{ gap: 6 }}>
                      <div className="row nowrap" style={{ gap: 4 }}>
                        <Button variant="small" icon="refresh" disabled={collecting} onClick={() => collectRecordsNow([r.id])}>刷新</Button>
                        <Button variant="small ghost" icon="edit" onClick={() => setEditModalState({ records: [r], tab: 'manual' })}>改帖</Button>
                        <Button variant="small ghost" icon="spark" onClick={() => setEditModalState({ records: [r], tab: 'auto' })}>随机</Button>
                      </div>
                      <button type="button" className="sa-link-btn" onClick={() => toggleExpand(r.id)}>
                        {isOpen ? '收起历次明细 ▲' : `查看历次明细（共 ${s.totalEdits} 轮）▼`}
                      </button>
                    </div>
                  </td>
                </tr>
                {isOpen && (
                  <tr className="pe-subrow">
                    <td colSpan={8}>
                      <RecordEditHistoryList record={r} edits={edits} onCollectOne={id => collectRecordsNow([id])} />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </Table>
      </Card>

      {editModalState && (
        <PostEditModal
          records={editModalState.records}
          initialTab={editModalState.tab}
          onClose={() => setEditModalState(null)}
        />
      )}
    </>
  );
}
