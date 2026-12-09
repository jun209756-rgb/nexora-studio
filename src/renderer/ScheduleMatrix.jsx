import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  useMuse,
  SectionHead,
  Card,
  Button,
  Empty,
  Avatar,
  Badge,
  Status,
  Icon,
  Media,
  Modal,
  Search,
  DatePicker,
  postTitle,
  postDisplayThumb,
  publishModeLabel,
  resolvePublishModeForView,
} from './ui.jsx';
import { displayDateTime } from './time.mjs';
import {
  buildDayScheduleMatrix,
  shiftCalendarDate,
  describeCalendarDate,
  zonedParts,
} from './schedule-matrix.mjs';

const PAGE_ACCENT_PALETTE = [
  '#2879e8',
  '#6366f1',
  '#0d9488',
  '#8b5cf6',
  '#d97706',
  '#0284c7',
];

function pageAccent(index) {
  return PAGE_ACCENT_PALETTE[index % PAGE_ACCENT_PALETTE.length];
}

function itemThumb(item, postsById) {
  if (item.record) {
    const c = item.record.contentSnapshot || {};
    const recThumb = item.record.thumbMedia || c.thumbMedia || (String(c.mime || '').startsWith('image/') ? c.mediaId : '');
    if (recThumb) return recThumb;
  }
  if (item.job) {
    const jThumb = item.job.assetThumbMedia || item.job.assetComposite || (String(item.job.assetMime || '').startsWith('image/') ? item.job.assetMedia : '');
    if (jThumb) return jThumb;
  }
  const post = postsById.get(item.postId);
  return post ? postDisplayThumb(post) : '';
}

function itemCaption(item, postsById) {
  if (item.record?.contentSnapshot?.caption) return item.record.contentSnapshot.caption;
  if (item.job?.caption) return item.job.caption;
  const post = postsById.get(item.postId);
  return post ? postTitle(post) : '无引导语的素材帖';
}

function itemPublishMode(item, postsById) {
  const raw = item.record?.contentSnapshot?.publishMode || item.job?.publishMode || '';
  if (raw) return publishModeLabel(raw);
  const post = postsById.get(item.postId);
  return post ? publishModeLabel(resolvePublishModeForView(post)) : '';
}

function CellDetailModal({ detail, dateStr, timezone, postsById, groupsById, onClose, openModal, run }) {
  if (!detail) return null;
  const { page, kind, row, cell } = detail;
  const kindLabel = kind === 'page' ? '专页帖' : '小组帖';
  const items = cell?.items || [];

  return (
    <Modal
      wide
      title={`${page.name} · ${kindLabel} · ${row.range}`}
      description={`${dateStr}（${timezone}）该时段共 ${items.length} 条记录：已发布 ${cell.published} 条、已排帖 ${cell.scheduled} 条${cell.review > 0 ? `、待核查 ${cell.review} 条` : ''}。`}
      onClose={onClose}
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="sm-detail-head">
          <Avatar entity={page} size={38} />
          <div className="sm-detail-head-meta">
            <strong>{page.name}</strong>
            <small>专页 ID：{page.id} · 分类：{kindLabel} · 时段：{dateStr} {row.range}</small>
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            <Badge tone="green">已发布 {cell.published}</Badge>
            <Badge tone="blue">已排帖 {cell.scheduled}</Badge>
            {cell.review > 0 && <Badge tone="orange">待核查 {cell.review}</Badge>}
          </div>
        </div>

        <div className="sm-detail-list">
          {items.map(item => {
            const thumb = itemThumb(item, postsById);
            const caption = itemCaption(item, postsById);
            const modeLabel = itemPublishMode(item, postsById);
            const targetName = item.kind === 'page' ? '专页主页' : (groupsById.get(item.target)?.name || item.target);
            const isPub = item.category === 'published';
            const isRev = item.category === 'review';
            const canEditTime = Boolean(item.job && item.category === 'scheduled' && !['running', 'posted'].includes(item.job.status));

            return (
              <div key={item.id} className={`sm-detail-item ${item.category}`}>
                <div className="sm-detail-clock" title={displayDateTime(item.effectiveTime, timezone)}>
                  <strong>{item.hm}</strong>
                  <small>{isPub ? '实际发出' : isRev ? '已提交' : '计划排帖'}</small>
                </div>
                <Media
                  id={thumb}
                  className="sm-detail-thumb"
                  fallback={<Icon name={modeLabel.includes('视频') || modeLabel.includes('Reels') ? 'video' : 'records'} size={20} />}
                />
                <div className="sm-detail-body">
                  <div className="row wrap" style={{ gap: 6 }}>
                    <Status value={item.status} />
                    <Badge tone={item.kind === 'page' ? 'blue' : 'purple'}>{targetName}</Badge>
                    {modeLabel && <Badge>{modeLabel}</Badge>}
                  </div>
                  <p className="sm-detail-caption clamp2">{caption}</p>
                  {item.shiftedFromSchedule && (
                    <div className="sm-shift-note">
                      <Icon name="clock" size={13} />
                      <span>
                        原排帖 {item.scheduledDateStr && item.scheduledDateStr !== item.dateStr ? `${item.scheduledDateStr.slice(5)} ` : ''}{item.scheduledHm} → 实际 {item.hm} 发出（原时段排帖计数已自动取消）
                      </span>
                    </div>
                  )}
                  {!isPub && item.delayedHm && (
                    <div className="sm-delay-note">
                      <Icon name="clock" size={13} />
                      <span>受同专页间隔或重试影响，当前预计顺延至 {item.delayedHm}</span>
                    </div>
                  )}
                </div>
                <div className="sm-detail-actions">
                  {item.link && (
                    <Button
                      icon="globe"
                      variant="small ghost"
                      onClick={() => run('external:open', { url: item.link })}
                    >
                      打开链接
                    </Button>
                  )}
                  {item.record && (
                    <Button
                      icon="records"
                      variant="small"
                      onClick={() => { onClose(); openModal({ type: 'recordDetail', record: item.record }); }}
                    >
                      记录详情
                    </Button>
                  )}
                  {canEditTime && (
                    <Button
                      icon="edit"
                      variant="small"
                      onClick={() => { onClose(); openModal({ type: 'jobtime', job: item.job }); }}
                    >
                      改时间
                    </Button>
                  )}
                  {item.job && (
                    <Button
                      icon="eye"
                      variant="small ghost"
                      onClick={() => { onClose(); openModal({ type: 'job', job: item.job }); }}
                    >
                      任务详情
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

function FailedJobsModal({ items, dateStr, timezone, pagesById, groupsById, postsById, onClose, openModal, navigate }) {
  if (!items || !items.length) return null;
  return (
    <Modal
      wide
      title={`${dateStr} 失败排帖（${items.length} 条）`}
      description="以下任务处于「发布失败」状态，未计入时间表的已排或已发数量；你可以查看详情或前往专页排帖重新处理。"
      onClose={onClose}
      footer={
        <Button icon="calendar" variant="primary" onClick={() => { onClose(); navigate('schedule'); }}>
          前往专页排帖处理
        </Button>
      }
    >
      <div className="sm-detail-list">
        {items.map(item => {
          const page = pagesById.get(item.pageId);
          const targetName = item.kind === 'page' ? '专页主页' : (groupsById.get(item.target)?.name || item.target);
          return (
            <div key={item.id} className="sm-detail-item failed">
              <div className="sm-detail-clock">
                <strong>{item.hm}</strong>
                <small>原计划</small>
              </div>
              <div className="sm-detail-body">
                <div className="row wrap" style={{ gap: 6 }}>
                  <Status value="failed" />
                  <Badge>{page?.name || item.pageId}</Badge>
                  <Badge tone={item.kind === 'page' ? 'blue' : 'purple'}>{targetName}</Badge>
                </div>
                <p className="sm-detail-caption clamp2">{itemCaption(item, postsById)}</p>
                {item.job?.error && <small className="inline-error">{item.job.error}</small>}
              </div>
              <div className="sm-detail-actions">
                {item.job && (
                  <Button
                    icon="eye"
                    variant="small"
                    onClick={() => { onClose(); openModal({ type: 'job', job: item.job }); }}
                  >
                    查看详情
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

export function ScheduleMatrixView({ query = '', openModal, navigate }) {
  const { state, run } = useMuse();
  const timezone = state.settings.timezone || 'Europe/Athens';
  const [nowMs, setNowMs] = useState(() => Date.now());
  const initialToday = useMemo(() => zonedParts(Date.now(), timezone)?.dateStr || new Date().toISOString().slice(0, 10), [timezone]);
  const [selectedDate, setSelectedDate] = useState(initialToday);
  const [localQuery, setLocalQuery] = useState('');
  const [onlyActivePages, setOnlyActivePages] = useState(false);
  const [hourScope, setHourScope] = useState('all'); // 'all' | 'active'
  const [activeCell, setActiveCell] = useState(null);
  const [showFailedModal, setShowFailedModal] = useState(false);
  const scrollRef = useRef(null);
  const nowRowRef = useRef(null);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

  const matrix = useMemo(
    () => buildDayScheduleMatrix(state, selectedDate, { timezone, nowMs }),
    [state, selectedDate, timezone, nowMs],
  );

  const postsById = useMemo(() => new Map(state.posts.map(p => [String(p.id), p])), [state.posts]);
  const groupsById = useMemo(() => new Map(state.groups.map(g => [String(g.id), g])), [state.groups]);
  const pagesById = useMemo(() => new Map(state.pages.map(p => [String(p.id), p])), [state.pages]);

  const effectiveSearch = `${query || ''} ${localQuery || ''}`.trim().toLowerCase();

  const visiblePages = useMemo(() => {
    return matrix.pages.filter(pSum => {
      if (onlyActivePages && pSum.total === 0) return false;
      if (!effectiveSearch) return true;
      const p = pSum.page;
      return `${p.name || ''} ${p.id || ''} ${p.tag || ''}`.toLowerCase().includes(effectiveSearch);
    });
  }, [matrix.pages, onlyActivePages, effectiveSearch]);

  const visibleRows = useMemo(() => {
    if (hourScope === 'all') return matrix.rows;
    return matrix.rows.filter(r => r.rowTotal > 0);
  }, [matrix.rows, hourScope]);

  const selectedDateInfo = useMemo(
    () => describeCalendarDate(matrix.dateStr, matrix.todayStr),
    [matrix.dateStr, matrix.todayStr],
  );

  const quickDateSet = useMemo(() => new Set(matrix.quickDates.map(d => d.dateStr)), [matrix.quickDates]);
  const extraActiveDates = useMemo(
    () => matrix.activeDates.filter(d => !quickDateSet.has(d.dateStr)),
    [matrix.activeDates, quickDateSet],
  );

  const liveActiveCell = useMemo(() => {
    if (!activeCell) return null;
    const row = matrix.rows[activeCell.hour];
    const page = pagesById.get(activeCell.pageId);
    const cell = row?.cellsByPage?.[activeCell.pageId]?.[activeCell.kind];
    if (!row || !page || !cell) return null;
    return { page, kind: activeCell.kind, row, cell };
  }, [activeCell, matrix.rows, pagesById]);

  function scrollToNowHour() {
    if (selectedDate !== matrix.todayStr) {
      setSelectedDate(matrix.todayStr);
      setHourScope('all');
      setTimeout(() => nowRowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 80);
      return;
    }
    if (hourScope !== 'all') {
      setHourScope('all');
      setTimeout(() => nowRowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 80);
      return;
    }
    nowRowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  const { daySummary } = matrix;
  const idlePageCount = Math.max(0, daySummary.totalPageCount - daySummary.activePageCount);

  return (
    <div className="sm-page">
      <SectionHead
        eyebrow="24H SCHEDULE MATRIX"
        title="排帖时间表"
        description="按 00:00–24:00 时段总览每个专页的「专页帖 / 小组帖」排帖与发布数量，一眼看清哪些专页哪些时段已排、已发或仍空着；帖文发出后自动取消原排帖时段计数，按实际发出时间归档。"
        actions={
          <>
            <Button icon="clock" variant="ghost" onClick={scrollToNowHour}>
              定位当前时段（{String(matrix.currentHour).padStart(2, '0')}:00）
            </Button>
            <Button icon="calendar" onClick={() => navigate('schedule')}>
              专页排帖列表
            </Button>
            <Button icon="plus" variant="primary" onClick={() => navigate('library')}>
              去帖文库排新帖
            </Button>
          </>
        }
      />

      {/* 顶部日期切换 + 7天快捷胶囊 + 4项紧凑汇总 */}
      <Card className="sm-control-card">
        <div className="sm-date-bar">
          <div className="sm-date-nav">
            <Button
              variant="small"
              onClick={() => setSelectedDate(shiftCalendarDate(matrix.dateStr, -1))}
              title="查看前一天"
            >
              ‹ 前一天
            </Button>
            <div className="sm-date-picker-wrap">
              <DatePicker
                value={matrix.dateStr}
                onChange={v => { if (v) setSelectedDate(v); }}
                timezone={timezone}
                placeholder="选择日期"
                ariaLabel="选择排帖时间表日期"
              />
            </div>
            <Button
              variant="small"
              disabled={matrix.dateStr === matrix.todayStr}
              onClick={() => setSelectedDate(matrix.todayStr)}
            >
              今天
            </Button>
            <Button
              variant="small"
              onClick={() => setSelectedDate(shiftCalendarDate(matrix.dateStr, 1))}
              title="查看后一天"
            >
              后一天 ›
            </Button>
            <span className="sm-date-badge">
              {selectedDateInfo.relLabel ? `${selectedDateInfo.relLabel} · ` : ''}
              {matrix.dateStr} {selectedDateInfo.weekday}
            </span>
          </div>

          <div className="sm-date-strip" role="tablist" aria-label="快捷切换日期">
            {matrix.quickDates.map(d => (
              <button
                key={d.dateStr}
                type="button"
                role="tab"
                aria-selected={d.isSelected}
                className={`sm-date-chip ${d.isSelected ? 'active' : ''} ${d.isToday ? 'today' : ''} ${d.total > 0 ? 'has-data' : ''}`}
                onClick={() => setSelectedDate(d.dateStr)}
              >
                <span className="sm-date-chip-top">
                  <strong>{d.relLabel || d.weekday}</strong>
                  <small>{d.md}</small>
                </span>
                <span className="sm-date-chip-counts">
                  {d.total > 0 ? (
                    <>
                      {d.published > 0 && <em className="pub">发 {d.published}</em>}
                      {d.scheduled > 0 && <em className="sch">排 {d.scheduled}</em>}
                      {d.review > 0 && <em className="rev">核 {d.review}</em>}
                    </>
                  ) : (
                    <em className="empty">空闲</em>
                  )}
                </span>
              </button>
            ))}
            {extraActiveDates.length > 0 && (
              <select
                className="compact-select sm-extra-date-select"
                aria-label="跳转到其他有排帖的日期"
                value={extraActiveDates.some(d => d.dateStr === matrix.dateStr) ? matrix.dateStr : ''}
                onChange={e => { if (e.target.value) setSelectedDate(e.target.value); }}
              >
                <option value="">其他有排帖日期（{extraActiveDates.length} 天）</option>
                {extraActiveDates.map(d => (
                  <option key={d.dateStr} value={d.dateStr}>
                    {d.dateStr} · 排 {d.scheduled} / 发 {d.published}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <div className="sm-kpi-strip">
          <div className="sm-kpi-item sch">
            <div className="sm-kpi-label">
              <span className="sm-dot sch" />
              <span>当日已排帖（待发）</span>
            </div>
            <div className="sm-kpi-val">
              <strong>{daySummary.scheduled}</strong>
              <small>专页帖 {daySummary.pageScheduled} · 小组帖 {daySummary.groupScheduled}</small>
            </div>
          </div>

          <div className="sm-kpi-item pub">
            <div className="sm-kpi-label">
              <span className="sm-dot pub" />
              <span>当日已发布（按实发时间）</span>
            </div>
            <div className="sm-kpi-val">
              <strong>{daySummary.published}</strong>
              <small>专页帖 {daySummary.pagePublished} · 小组帖 {daySummary.groupPublished}</small>
            </div>
          </div>

          <div className="sm-kpi-item pages">
            <div className="sm-kpi-label">
              <Icon name="page" size={13} />
              <span>专页排帖覆盖</span>
            </div>
            <div className="sm-kpi-val">
              <strong>{daySummary.activePageCount}<span className="sm-kpi-denom"> / {daySummary.totalPageCount}</span></strong>
              <small>{idlePageCount > 0 ? `还有 ${idlePageCount} 个专页当日未排帖` : '所有专页当日均有安排'}</small>
            </div>
          </div>

          <div className="sm-kpi-item hours">
            <div className="sm-kpi-label">
              <Icon name="clock" size={13} />
              <span>已覆盖时段</span>
            </div>
            <div className="sm-kpi-val">
              <strong>{daySummary.coveredHoursCount}<span className="sm-kpi-denom"> / 24</span></strong>
              <small>
                {daySummary.failed > 0 ? (
                  <button type="button" className="sm-failed-link" onClick={() => setShowFailedModal(true)}>
                    另有 {daySummary.failed} 条失败任务 · 查看
                  </button>
                ) : (
                  `还有 ${24 - daySummary.coveredHoursCount} 个空白时段可安排`
                )}
              </small>
            </div>
          </div>
        </div>

        <div className="sm-filter-bar">
          <Search
            value={localQuery}
            onChange={setLocalQuery}
            placeholder="筛选专页名称或 ID…"
          />
          <button
            type="button"
            className={`sm-toggle-chip ${onlyActivePages ? 'active' : ''}`}
            onClick={() => setOnlyActivePages(v => !v)}
          >
            <Icon name="check" size={13} />
            <span>仅看当日有内容专页（{daySummary.activePageCount}）</span>
          </button>
          <div className="segmented" role="group" aria-label="时段显示范围">
            <button
              type="button"
              className={hourScope === 'all' ? 'active' : ''}
              onClick={() => setHourScope('all')}
            >
              全天 0–24 点
            </button>
            <button
              type="button"
              className={hourScope === 'active' ? 'active' : ''}
              onClick={() => setHourScope('active')}
            >
              仅看有帖时段（{daySummary.coveredHoursCount}）
            </button>
          </div>
          <span className="spacer" />
          <div className="sm-legend" aria-label="状态图例">
            <span className="sm-legend-item"><i className="sm-dot pub" />已发（按实际发出时间）</span>
            <span className="sm-legend-item"><i className="sm-dot sch" />已排（发出后自动移除）</span>
            {daySummary.review > 0 && <span className="sm-legend-item"><i className="sm-dot rev" />待核查</span>}
            <span className="sm-tz-chip">时区：{timezone}</span>
          </div>
        </div>
      </Card>

      {/* 主体 0–24 点 × 多专页矩阵表格 */}
      {!state.pages.length ? (
        <Card className="sm-matrix-card">
          <Empty
            icon="page"
            title="还没有添加 Facebook 专页"
            description="先在「专页管理」里添加或导入专页后，这里就会按 00:00–24:00 自动展示每个专页的排帖与发布时间表。"
            action={<Button icon="page" variant="primary" onClick={() => navigate('pages')}>前往专页管理</Button>}
          />
        </Card>
      ) : !visiblePages.length ? (
        <Card className="sm-matrix-card">
          <Empty
            compact
            icon="search"
            title="当前筛选下没有匹配的专页"
            description={onlyActivePages ? `${matrix.dateStr} 当日暂无专页有排帖或发布记录，关闭「仅看当日有内容专页」即可查看全部空白专页。` : '请尝试修改搜索关键词。'}
            action={
              <Button onClick={() => { setLocalQuery(''); setOnlyActivePages(false); }}>
                显示全部专页
              </Button>
            }
          />
        </Card>
      ) : !visibleRows.length ? (
        <Card className="sm-matrix-card">
          <Empty
            compact
            icon="calendar"
            title={`${matrix.dateStr} 暂无排帖或发布记录`}
            description="切换到「全天 0–24 点」可查看完整 24 小时空白时间表，或前往帖文库为专页安排新帖。"
            action={
              <div className="row" style={{ gap: 8 }}>
                <Button onClick={() => setHourScope('all')}>查看全天 0–24 点</Button>
                <Button variant="primary" icon="plus" onClick={() => navigate('library')}>去帖文库排帖</Button>
              </div>
            }
          />
        </Card>
      ) : (
        <Card className="sm-matrix-card">
          <div className="sm-matrix-hint-bar">
            <span>
              共展示 <strong>{visiblePages.length}</strong> 个专页 × <strong>{visibleRows.length}</strong> 个时段（横向可向右滚动查看全部专页）
            </span>
            <span className="spacer" />
            <small className="muted">点击任意有数字的单元格，可查看该时段全部帖文明细、实际发出时间或直接改时间</small>
          </div>
          <div className="sm-matrix-scroll" ref={scrollRef}>
            <table className="sm-matrix-table">
              <thead>
                <tr className="sm-page-head-row">
                  <th rowSpan={2} className="sm-corner-th">
                    <div className="sm-corner-inner">
                      <strong>时间段</strong>
                      <small>00:00 – 24:00</small>
                    </div>
                  </th>
                  {visiblePages.map((pSum, idx) => (
                    <th
                      key={pSum.pageId}
                      colSpan={2}
                      className="sm-page-th"
                      style={{ '--page-accent': pageAccent(idx) }}
                    >
                      <div className="sm-page-head-inner">
                        <Avatar entity={pSum.page} size={36} />
                        <div className="sm-page-head-text">
                          <strong className="clamp1" title={`${pSum.page.name} (${pSum.pageId})`}>
                            {pSum.page.name}
                          </strong>
                          <div className="sm-page-head-badges">
                            {pSum.published > 0 && <span className="sm-head-pill pub">已发 {pSum.published}</span>}
                            {pSum.scheduled > 0 && <span className="sm-head-pill sch">已排 {pSum.scheduled}</span>}
                            {pSum.review > 0 && <span className="sm-head-pill rev">待核 {pSum.review}</span>}
                            {pSum.total === 0 && <span className="sm-head-empty">当日未排</span>}
                          </div>
                        </div>
                      </div>
                    </th>
                  ))}
                </tr>
                <tr className="sm-sub-head-row">
                  {visiblePages.map(pSum => (
                    <React.Fragment key={pSum.pageId}>
                      <th className="sm-sub-th sm-col-page">
                        <span className="sm-sub-label"><i className="sm-sub-dot page" />专页帖</span>
                      </th>
                      <th className="sm-sub-th sm-col-group">
                        <span className="sm-sub-label"><i className="sm-sub-dot group" />小组帖</span>
                      </th>
                    </React.Fragment>
                  ))}
                </tr>
              </thead>

              <tbody>
                {visibleRows.map(row => {
                  const isNight = row.hour < 6 || row.hour >= 22;
                  return (
                    <tr
                      key={row.hour}
                      ref={row.isCurrentHour ? nowRowRef : null}
                      className={`sm-hour-row ${row.isCurrentHour ? 'is-now' : ''} ${isNight ? 'is-night' : ''} ${row.rowTotal > 0 ? 'has-activity' : ''}`}
                    >
                      <td className="sm-time-td">
                        <div className="sm-time-inner">
                          <div className="sm-time-main">
                            <strong>{row.start}</strong>
                            <span className="sm-time-end">– {row.end}</span>
                            {row.isCurrentHour && <span className="sm-now-tag">当前</span>}
                          </div>
                          {row.rowTotal > 0 && (
                            <div className="sm-time-sub">
                              {row.rowPublished > 0 && <span className="pub">发 {row.rowPublished}</span>}
                              {row.rowScheduled > 0 && <span className="sch">排 {row.rowScheduled}</span>}
                              {row.rowReview > 0 && <span className="rev">核 {row.rowReview}</span>}
                            </div>
                          )}
                        </div>
                      </td>

                      {visiblePages.map(pSum => {
                        const pair = row.cellsByPage[pSum.pageId] || { page: { scheduled: 0, published: 0, review: 0, items: [] }, group: { scheduled: 0, published: 0, review: 0, items: [] } };
                        return ['page', 'group'].map(kind => {
                          const cell = pair[kind];
                          const total = cell.published + cell.scheduled + cell.review;
                          const stateCls = total === 0
                            ? 'empty'
                            : (cell.published > 0 && cell.scheduled > 0)
                              ? 'mixed'
                              : cell.published > 0
                                ? 'pub-only'
                                : cell.scheduled > 0
                                  ? 'sch-only'
                                  : 'rev-only';
                          const titleParts = [];
                          if (cell.published > 0) titleParts.push(`已发布 ${cell.published} 条`);
                          if (cell.scheduled > 0) titleParts.push(`已排帖 ${cell.scheduled} 条`);
                          if (cell.review > 0) titleParts.push(`待核查 ${cell.review} 条`);
                          const cellTitle = total > 0
                            ? `${pSum.page.name} · ${kind === 'page' ? '专页帖' : '小组帖'} · ${row.range}：${titleParts.join('，')}（点击查看明细）`
                            : `${pSum.page.name} · ${kind === 'page' ? '专页帖' : '小组帖'} · ${row.range}：暂无安排`;

                          return (
                            <td
                              key={`${pSum.pageId}-${kind}`}
                              className={`sm-cell-td ${kind === 'page' ? 'sm-col-page' : 'sm-col-group'}`}
                            >
                              {total === 0 ? (
                                <div className="sm-cell-empty" title={cellTitle}>—</div>
                              ) : (
                                <button
                                  type="button"
                                  className={`sm-cell-btn ${stateCls} ${total >= 3 ? 'dense' : ''}`}
                                  title={cellTitle}
                                  onClick={() => setActiveCell({ pageId: pSum.pageId, kind, hour: row.hour })}
                                >
                                  {cell.published > 0 && (
                                    <span className="sm-pill pub">
                                      <i />
                                      <span>已发</span>
                                      <b>{cell.published}</b>
                                    </span>
                                  )}
                                  {cell.scheduled > 0 && (
                                    <span className="sm-pill sch">
                                      <i />
                                      <span>已排</span>
                                      <b>{cell.scheduled}</b>
                                    </span>
                                  )}
                                  {cell.review > 0 && (
                                    <span className="sm-pill rev">
                                      <i />
                                      <span>待核</span>
                                      <b>{cell.review}</b>
                                    </span>
                                  )}
                                </button>
                              )}
                            </td>
                          );
                        });
                      })}
                    </tr>
                  );
                })}
              </tbody>

              <tfoot>
                <tr className="sm-foot-row">
                  <th className="sm-foot-corner">
                    <strong>当日合计</strong>
                    <small>发 {daySummary.published} · 排 {daySummary.scheduled}</small>
                  </th>
                  {visiblePages.map(pSum => (
                    <React.Fragment key={pSum.pageId}>
                      <td className="sm-foot-td sm-col-page">
                        {pSum.pagePublished + pSum.pageScheduled + pSum.pageReview === 0 ? (
                          <span className="sm-foot-zero">0</span>
                        ) : (
                          <div className="sm-foot-pills">
                            {pSum.pagePublished > 0 && <span className="sm-foot-num pub">发 {pSum.pagePublished}</span>}
                            {pSum.pageScheduled > 0 && <span className="sm-foot-num sch">排 {pSum.pageScheduled}</span>}
                            {pSum.pageReview > 0 && <span className="sm-foot-num rev">核 {pSum.pageReview}</span>}
                          </div>
                        )}
                      </td>
                      <td className="sm-foot-td sm-col-group">
                        {pSum.groupPublished + pSum.groupScheduled + pSum.groupReview === 0 ? (
                          <span className="sm-foot-zero">0</span>
                        ) : (
                          <div className="sm-foot-pills">
                            {pSum.groupPublished > 0 && <span className="sm-foot-num pub">发 {pSum.groupPublished}</span>}
                            {pSum.groupScheduled > 0 && <span className="sm-foot-num sch">排 {pSum.groupScheduled}</span>}
                            {pSum.groupReview > 0 && <span className="sm-foot-num rev">核 {pSum.groupReview}</span>}
                          </div>
                        )}
                      </td>
                    </React.Fragment>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>
      )}

      {liveActiveCell && (
        <CellDetailModal
          detail={liveActiveCell}
          dateStr={matrix.dateStr}
          timezone={timezone}
          postsById={postsById}
          groupsById={groupsById}
          onClose={() => setActiveCell(null)}
          openModal={openModal}
          run={run}
        />
      )}

      {showFailedModal && (
        <FailedJobsModal
          items={daySummary.failedItems}
          dateStr={matrix.dateStr}
          timezone={timezone}
          pagesById={pagesById}
          groupsById={groupsById}
          postsById={postsById}
          onClose={() => setShowFailedModal(false)}
          openModal={openModal}
          navigate={navigate}
        />
      )}
    </div>
  );
}
