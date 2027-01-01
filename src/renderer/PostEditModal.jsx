import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, Modal, Button, Badge, Field, Note, Avatar, DateTimePicker, Icon, number } from './ui.jsx';
import { displayDate, displayDateTime } from './time.mjs';
import { EDIT_STATUS_LABELS, computeUnifiedEditCards, formatDeltaSigned } from './post-edits.mjs';
import { normalizeAutoEditConfig, formatOffsetLabel, generateManualEditRecommendations } from './auto-edit-rules.mjs';
import { AutoEditRuleEditor } from './AutoEditPanel.jsx';

const EDIT_STATUS_TONE = {
  scheduled: 'orange',
  queued: 'blue',
  running: 'blue',
  succeeded: 'green',
  skipped: 'orange',
  failed: 'red',
  canceled: '',
};

const QUICK_COUNTDOWN_PRESETS = [
  { minutes: 10, label: '10分钟后' },
  { minutes: 20, label: '20分钟后' },
  { minutes: 30, label: '30分钟后' },
  { minutes: 60, label: '1小时后' },
  { minutes: 120, label: '2小时后' },
  { minutes: 180, label: '3小时后' },
  { minutes: 240, label: '4小时后' },
  { minutes: 360, label: '6小时后' },
  { minutes: 720, label: '12小时后' },
  { minutes: 1440, label: '24小时后' },
];

const INLINE_COUNTDOWN_PRESETS = [
  { minutes: 10, label: '10分后' },
  { minutes: 20, label: '20分后' },
  { minutes: 30, label: '30分后' },
  { minutes: 60, label: '1小时后' },
  { minutes: 120, label: '2小时后' },
  { minutes: 180, label: '3小时后' },
  { minutes: 240, label: '4小时后' },
];

export function QuickCountdownPicker({ activeMinutes, onPick, compact = false }) {
  const [customVal, setCustomVal] = useState('45');
  const [customUnit, setCustomUnit] = useState('m'); // 'm' | 'h' | 'd'
  const presets = compact ? INLINE_COUNTDOWN_PRESETS : QUICK_COUNTDOWN_PRESETS;

  function pickMinutes(mins) {
    const n = Math.min(43200, Math.max(1, Math.round(Number(mins) || 0)));
    if (!Number.isFinite(n) || n < 1) return;
    const iso = new Date(Date.now() + n * 60000).toISOString();
    onPick(iso, n);
  }

  function applyCustom() {
    const raw = Number(customVal);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const mult = customUnit === 'd' ? 1440 : (customUnit === 'h' ? 60 : 1);
    pickMinutes(raw * mult);
  }

  return (
    <div className={`pe-countdown-wrap ${compact ? 'compact' : ''}`}>
      <div className="pe-countdown-chips">
        {presets.map(p => (
          <button
            key={p.minutes}
            type="button"
            className={`pe-cd-chip ${activeMinutes === p.minutes ? 'on' : ''}`}
            onClick={() => pickMinutes(p.minutes)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="pe-countdown-custom">
        <small className="muted">自定义倒计时：</small>
        <input
          type="number"
          min={1}
          max={43200}
          step={1}
          value={customVal}
          onChange={e => setCustomVal(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyCustom(); } }}
          className="pe-cd-input"
          aria-label="自定义倒计时数值"
        />
        <select value={customUnit} onChange={e => setCustomUnit(e.target.value)} className="pe-cd-unit" aria-label="自定义倒计时单位">
          <option value="m">分钟后</option>
          <option value="h">小时后</option>
          <option value="d">天后</option>
        </select>
        <Button variant="small" onClick={applyCustom}>应用</Button>
      </div>
    </div>
  );
}

function currentCaptionOf(record) {
  if (!record) return '';
  if (typeof record.currentCaption === 'string') return record.currentCaption;
  const snap = record.contentSnapshot;
  if (snap && snap.known !== false && typeof snap.caption === 'string') return snap.caption;
  return '';
}

export function PostEditModal({ records = [], initialTab = 'manual', onClose }) {
  const { state, run, perform, notify } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const editPostSilent = state.settings?.editPostSilent === true;
  const list = Array.isArray(records) ? records.filter(Boolean) : [];
  const isBatch = list.length > 1;
  const single = list.length === 1 ? list[0] : null;

  const [tab, setTab] = useState(initialTab === 'auto' ? 'auto' : 'manual'); // 'manual' | 'auto'
  const [newCaption, setNewCaption] = useState(() => (single ? currentCaptionOf(single) : ''));
  const [mode, setMode] = useState('now'); // 'now' | 'scheduled'
  const [scheduledAt, setScheduledAt] = useState('');
  const [countdownMinutes, setCountdownMinutes] = useState(null);
  const [accountId, setAccountId] = useState('');
  const [autoDraft, setAutoDraft] = useState(() => normalizeAutoEditConfig(state.autoEditConfig));
  const [recSeed, setRecSeed] = useState(0);
  const [baseTimeMode, setBaseTimeMode] = useState('now'); // 'now' | 'publish'
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [busy, setBusy] = useState(false);

  const manualRecs = useMemo(() => {
    void recSeed;
    return generateManualEditRecommendations({
      rule: autoDraft,
      currentCaption: single ? currentCaptionOf(single) : '',
      count: 4,
    });
  }, [autoDraft, single, recSeed]);

  async function copyRecText(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    try {
      await perform('clipboard:copy', { text: clean });
      notify('已复制推荐改帖组合，可直接粘贴使用。');
    } catch {
      try {
        await navigator.clipboard.writeText(clean);
        notify('已复制推荐改帖组合，可直接粘贴使用。');
      } catch {
        notify('复制失败，请手动选中复制。', 'error');
      }
    }
  }

  const uniquePageIds = useMemo(() => [...new Set(list.map(r => String(r.page || '')).filter(Boolean))], [list]);
  const selectableAccounts = useMemo(() => {
    if (uniquePageIds.length !== 1) return [];
    const pid = uniquePageIds[0];
    const boundIds = new Set((state.bindings || []).filter(b => String(b.page) === pid).map(b => b.account));
    return (state.accounts || []).filter(a => boundIds.has(a.id));
  }, [uniquePageIds, state.bindings, state.accounts]);

  const canSubmitManual = !busy && newCaption.trim().length > 0 && (mode === 'now' || Boolean(scheduledAt));
  const canSubmitAuto = !busy && (autoDraft.offsetsMinutes || []).length > 0;
  const canSubmit = tab === 'auto' ? canSubmitAuto : canSubmitManual;

  async function handleConfirm() {
    if (!list.length) return;
    setBusy(true);
    try {
      if (tab === 'auto') {
        const res = await perform('post-edits:auto-schedule', {
          recordIds: list.map(r => r.id),
          configOverride: autoDraft,
          accountId,
          baseTimeMode,
          skipPastOffsets: baseTimeMode === 'publish',
          replaceExisting,
        });
        notify(`已为 ${list.length} 条帖文安排 ${res?.created || 0} 轮自动改帖计划（达标前加减 ${autoDraft.emojiMinCount}–${autoDraft.emojiMaxCount} 个表情，达标自动挂引导语）。`);
        onClose();
        return;
      }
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
      description={tab === 'auto'
        ? `按多选时间点分多轮自动改帖：未达到阈值前自动加减 ${autoDraft.emojiMinCount}–${autoDraft.emojiMaxCount} 个表情符号，达到指定观看量/互动阈值后自动追加带链接引导语。`
        : (isBatch
          ? `输入一份目标文案，软件会自动打开所选的全部 ${list.length} 条帖文链接，将它们统一改成这里一模一样的文案，并记录改前互动数据与改帖时间。`
          : '修改后软件会自动打开这条帖文链接，先记录改前的观看量/点赞/评论/分享，再将帖文文案改成下面的内容。')}
      onClose={onClose}
      footer={
        <div className="row wrap" style={{ gap: 8, width: '100%' }}>
          <small className="muted">
            {tab === 'auto'
              ? `将按 ${autoDraft.offsetsMinutes.map(formatOffsetLabel).join(' → ')} 共 ${autoDraft.offsetsMinutes.length} 轮自动执行`
              : (mode === 'scheduled'
                ? (scheduledAt ? `计划于 ${displayDateTime(scheduledAt, tz)} 自动改帖` : '请选择定时改帖时间')
                : '点击确定后立刻启动浏览器改帖')}
          </small>
          <span className="spacer" />
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" icon={tab === 'auto' ? 'spark' : (mode === 'scheduled' ? 'calendar' : 'edit')} disabled={!canSubmit} onClick={handleConfirm}>
            {busy ? '提交中…' : (tab === 'auto'
              ? `确定安排自动改帖（${list.length} 条 × ${autoDraft.offsetsMinutes.length} 轮）`
              : (mode === 'scheduled' ? `确定定时改帖（${list.length} 条）` : `确定立即改帖（${list.length} 条）`))}
          </Button>
        </div>
      }
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="row wrap" style={{ gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
          <div className="segmented">
            <button type="button" className={tab === 'manual' ? 'active' : ''} onClick={() => setTab('manual')}>
              手动改帖（立即 / 单次定时）
            </button>
            <button type="button" className={tab === 'auto' ? 'active' : ''} onClick={() => setTab('auto')}>
              🎲 随机改帖（先密后疏路线 + 文案/符号组合 + 达标挂链接）
            </button>
          </div>
          <label className={`eo-silent-pill ${editPostSilent ? 'on' : ''}`} title="仅控制改帖任务是否静默执行（不弹浏览器窗口），不影响采集与发帖">
            <input
              type="checkbox"
              checked={editPostSilent}
              onChange={e => run('settings:save', { patch: { editPostSilent: e.target.checked } }, e.target.checked ? '已开启静默改帖：改帖时不弹浏览器窗口' : '已关闭静默改帖：改帖时显示浏览器窗口')}
            />
            <span>🔇 静默改帖（不弹窗口）</span>
          </label>
        </div>

        {single ? (
          <div className="pe-target-card">
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <Avatar entity={state.pages.find(p => p.id === single.page)} size={28} />
              <strong>{state.pages.find(p => p.id === single.page)?.name || single.page}</strong>
              <Badge>{single.target === '@page' ? '专页主页' : (state.groups.find(g => g.id === single.target)?.name || single.target)}</Badge>
              <span className="spacer" />
              <small className="muted">
                当前数据：{single.views != null ? `观看 ${number(single.views)} · ` : ''}赞 {number(single.likes)} · 评 {number(single.comments)} · 转 {number(single.shares)}
              </small>
            </div>
            <small className="muted break-all">{single.link}</small>
          </div>
        ) : (
          <div className="pe-target-card">
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <Badge tone="blue">{tab === 'auto' ? '批量自动改帖计划' : '批量统一改帖'}</Badge>
              <strong>已选择 {list.length} 条已发布帖文</strong>
              <small className="muted">
                {tab === 'auto'
                  ? '每条帖文都会在各时间点独立检查自身实时数据，达标前加减表情、达标后自动挂带链接引导语。'
                  : '全部都会改成下方一模一样的文案；每条帖文各自独立记录改前点赞/评论/分享与改帖时间。'}
              </small>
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

        {tab === 'auto' ? (
          <>
            <div className="row wrap" style={{ gap: 14, alignItems: 'center' }}>
              <Field label="多轮改帖的计时起点">
                <select value={baseTimeMode} onChange={e => setBaseTimeMode(e.target.value)}>
                  <option value="now">从现在开始计算延迟（推荐用于已发帖文）</option>
                  <option value="publish">从原发帖时间起算（跳过已过时间点）</option>
                </select>
              </Field>
              <label className="check" style={{ marginTop: 18 }}>
                <input type="checkbox" checked={replaceExisting} onChange={e => setReplaceExisting(e.target.checked)} />
                <span>覆盖该帖文尚未执行的旧自动改帖计划</span>
              </label>
            </div>
            <AutoEditRuleEditor
              config={autoDraft}
              onChange={setAutoDraft}
              pages={state.pages || []}
              showGlobalScope={false}
              compact
              initialSampleCaption={single ? currentCaptionOf(single) : ''}
            />
          </>
        ) : (
          <>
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

            <div className="pe-rec-box">
              <div className="pe-rec-head">
                <strong style={{ fontSize: 13 }}>✨ 随机改帖推荐组合</strong>
                <small className="muted">点「一键填入」直接替换上方内容，或点「复制」直接使用（自动从你的文案库与表情池组合）</small>
                <span className="spacer" />
                <Button variant="small" icon="spark" onClick={() => setRecSeed(s => s + 1)}>
                  🎲 换一批推荐
                </Button>
              </div>
              <div className="pe-rec-grid">
                {manualRecs.map(rec => (
                  <div key={rec.id} className="pe-rec-card">
                    <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <Badge tone={rec.sourceCaption ? 'purple' : 'blue'}>{rec.tag}</Badge>
                      <span className="spacer" />
                      <Button
                        variant="small primary"
                        onClick={() => {
                          setNewCaption(rec.caption);
                          notify('已填入推荐改帖组合');
                        }}
                      >
                        一键填入
                      </Button>
                      <Button variant="small" icon="copy" onClick={() => copyRecText(rec.caption)}>
                        复制
                      </Button>
                    </div>
                    <div className="pe-rec-text">{rec.caption}</div>
                    {rec.zh && (
                      <div className="pe-rec-zh">
                        <span>中文对照</span>
                        <div>{rec.zh}</div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="pe-timing-box">
              <strong>改帖时机</strong>
              <div className="bp-timemodes pe-timemodes">
                <label className={`bp-timemode ${mode === 'now' ? 'on' : ''}`}>
                  <input type="radio" name="pe-mode" checked={mode === 'now'} onChange={() => setMode('now')} />
                  <span>
                    <strong>立即改帖</strong>
                    <small className="muted">点击确定后立刻打开账号浏览器改帖，改完自动关闭窗口。</small>
                  </span>
                </label>
                <div className={`bp-timemode pe-sched-card ${mode === 'scheduled' ? 'on' : ''}`}>
                  <label className="pe-sched-head">
                    <input type="radio" name="pe-mode" checked={mode === 'scheduled'} onChange={() => setMode('scheduled')} />
                    <strong>定时改帖（快速倒计时 / 指定日期时间）</strong>
                  </label>
                  <div className="pe-sched-body">
                    <QuickCountdownPicker
                      activeMinutes={mode === 'scheduled' ? countdownMinutes : null}
                      onPick={(iso, mins) => {
                        setScheduledAt(iso);
                        setCountdownMinutes(mins);
                        setMode('scheduled');
                      }}
                    />
                    <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                      <small className="muted">精确时间：</small>
                      <span className="bp-timepick">
                        <DateTimePicker
                          value={scheduledAt}
                          onChange={iso => { setScheduledAt(iso); setCountdownMinutes(null); setMode('scheduled'); }}
                          timezone={tz}
                          showShortcuts
                          allowClear
                        />
                      </span>
                      {mode === 'scheduled' && scheduledAt && (
                        <Badge tone="blue">
                          ⏱️ {countdownMinutes ? `${formatOffsetLabel(countdownMinutes)} · ` : ''}{displayDateTime(scheduledAt, tz)}
                        </Badge>
                      )}
                    </div>
                    {mode === 'scheduled' && !scheduledAt && <small className="bp-short">请点击上方快捷倒计时，或选择一个定时改帖时间</small>}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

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
          改帖前软件会先读取当前帖文的观看量、点赞、评论、分享作为「改前基线」，并记录改帖时间。改完后随时点「采集」刷新最新数据，就能在帖文下方直接看到改后新增了多少观看、点赞、评论、转发。支持对同一条帖文多次改帖。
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

function formatEditCountdown(scheduledAt, nowMs) {
  const targetMs = Date.parse(String(scheduledAt || ''));
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return '即将执行';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  const pad = n => String(n).padStart(2, '0');
  if (days > 0) return `${days}天 ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
}

const EDIT_PREVIEW_OPEN_KEY = 'nexora-edit-preview-open-v1';

export function RecordEditHistoryList({ record, edits = [], onCollectOne, compact = false, defaultHidden = false, globalHidden = false, globalHiddenSeq = 0 }) {
  const { state, run, perform, notify } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const [hidden, setHidden] = useState(Boolean(defaultHidden || globalHidden));
  useEffect(() => {
    if (globalHiddenSeq > 0) setHidden(Boolean(globalHidden));
  }, [globalHidden, globalHiddenSeq]);
  const [expanded, setExpanded] = useState(false);
  const [allPreviewsOpen, setAllPreviewsOpen] = useState(() => {
    try { return localStorage.getItem(EDIT_PREVIEW_OPEN_KEY) === '1'; } catch { return false; }
  });
  const [openPreviewIds, setOpenPreviewIds] = useState([]);
  const [triggeredNowIds, setTriggeredNowIds] = useState([]);
  const [editingId, setEditingId] = useState('');
  const [editCaption, setEditCaption] = useState('');
  const [editTime, setEditTime] = useState('');
  const [editCountdown, setEditCountdown] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const toggleAllPreviews = () => {
    setAllPreviewsOpen(prev => {
      const next = !prev;
      try { localStorage.setItem(EDIT_PREVIEW_OPEN_KEY, next ? '1' : '0'); } catch {}
      setOpenPreviewIds([]);
      return next;
    });
  };
  const toggleCardPreview = id => {
    setOpenPreviewIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  useEffect(() => {
    if (!triggeredNowIds.length) return;
    const stillScheduled = new Set(edits.filter(e => e && e.status === 'scheduled').map(e => e.id));
    setTriggeredNowIds(prev => {
      const next = prev.filter(id => stillScheduled.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [edits, triggeredNowIds.length]);

  const hasLiveClockNeeds = useMemo(
    () => !hidden && edits.some(e => e && ((e.status === 'scheduled' && e.scheduledAt) || e.status === 'succeeded')),
    [hidden, edits],
  );

  useEffect(() => {
    if (!hasLiveClockNeeds) return undefined;
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLiveClockNeeds]);

  const unified = useMemo(
    () => computeUnifiedEditCards(record, edits, state.autoEditConfig, nowTick),
    [record, edits, state.autoEditConfig, nowTick],
  );
  const { cards, counts } = unified;

  if (!cards.length) return null;

  const defaultLimit = compact ? 6 : cards.length;
  const visibleCards = !expanded && cards.length > defaultLimit ? cards.slice(0, defaultLimit) : cards;
  const hiddenCount = cards.length - visibleCards.length;
  const editingCard = editingId ? cards.find(c => c.editId === editingId) || null : null;

  function startInlineEdit(card) {
    const edit = card.edit;
    setEditingId(edit.id);
    setEditCaption(edit.fixedCaption || edit.newCaption || '');
    setEditTime(edit.scheduledAt || '');
    setEditCountdown(null);
  }

  async function saveInlineEdit(edit, runImmediately = false) {
    setSavingEdit(true);
    try {
      if (runImmediately) setTriggeredNowIds(prev => (prev.includes(edit.id) ? prev : [...prev, edit.id]));
      await perform('post-edits:update', {
        id: edit.id,
        newCaption: editCaption,
        scheduledAt: runImmediately ? '' : editTime,
        runImmediately,
      });
      notify(runImmediately ? '已保存修改并立即启动改帖' : '改帖记录已更新');
      setEditingId('');
    } catch (e) {
      if (runImmediately) setTriggeredNowIds(prev => prev.filter(x => x !== edit.id));
      notify(e.message || '更新改帖记录失败', 'error');
    } finally {
      setSavingEdit(false);
    }
  }

  function statusTagForCard(card) {
    const edit = card.edit;
    if (edit.status === 'succeeded') {
      if (edit.triggeredAction === 'promo_cta') return <Badge tone="green">🚀 达标加引导语</Badge>;
      if (edit.triggeredAction === 'promo_emoji_adjust') return <Badge tone="green">✨ 达标后表情</Badge>;
      return null;
    }
    if (edit.status === 'scheduled' && Number(edit.deferCount) > 0) {
      return <Badge tone="orange">⏩ 已自动推迟({edit.deferCount}次)</Badge>;
    }
    if (edit.status === 'skipped') {
      if (edit.triggeredAction === 'overdue_skip') return <Badge tone="orange">⏭️ 离线错过已跳过</Badge>;
      if (edit.triggeredAction === 'growth_defer') return <Badge tone="orange">⏩ 增长推迟{edit.deferCount > 0 ? `(${edit.deferCount})` : ''}</Badge>;
      if (edit.triggeredAction === 'hot_skip') return <Badge tone="orange">⏩ 跑量暂缓</Badge>;
      return <Badge tone="orange">已跳过</Badge>;
    }
    return <Badge tone={EDIT_STATUS_TONE[edit.status] || ''}>{EDIT_STATUS_LABELS[edit.status] || edit.status}</Badge>;
  }

  const summaryBits = [
    counts.succeeded ? `已改 ${counts.succeeded} 轮` : '',
    counts.running ? `执行中 ${counts.running} 轮` : '',
    counts.scheduled ? `待改 ${counts.scheduled} 轮` : '',
    counts.skipped ? `跳过 ${counts.skipped}` : '',
    counts.failed ? `失败 ${counts.failed}` : '',
  ].filter(Boolean).join(' · ');

  return (
    <div className={`pe-history-list pe-cards-strip ${hidden ? 'pe-history-collapsed' : ''}`}>
      <div className="pe-history-head">
        <button type="button" className="pe-history-toggle" onClick={() => setHidden(v => !v)}>
          <span className="pe-history-chevron" aria-hidden="true">{hidden ? '▶' : '▼'}</span>
          <Icon name="chart" size={13} />
          <span>逐轮改帖进度与阶段净增（共 {counts.total} 轮{summaryBits ? ` · ${summaryBits}` : ''}）</span>
          <small className="muted">{hidden ? '点击单独展开本帖' : '点击隐藏'}</small>
        </button>
        <span className="spacer" />
        {record?.captured && <small className="muted">最新采集同步：{displayDateTime(record.captured, tz)}</small>}
        {!hidden && (
          <button type="button" className="sa-link-btn" onClick={toggleAllPreviews}>
            {allPreviewsOpen ? '收起文案预览' : '展开文案预览'}
          </button>
        )}
        {!hidden && compact && cards.length > defaultLimit && (
          <button type="button" className="sa-link-btn" onClick={() => setExpanded(v => !v)}>
            {expanded ? `收起多余轮次` : `展开全部 ${cards.length} 轮`}
          </button>
        )}
        <button type="button" className={`sa-link-btn ${hidden ? 'pe-expand-one-btn' : ''}`} onClick={() => setHidden(v => !v)}>
          {hidden ? '展开改帖卡片' : '隐藏'}
        </button>
      </div>

      {!hidden && (
        <div className="pe-cards-chain">
          {visibleCards.map((card, idx) => {
            const { edit, seq, rt, diff, status } = card;
            const isEditing = editingId === edit.id;
            const isSucceeded = status === 'succeeded';
            const isPending = status === 'scheduled' || status === 'queued' || status === 'running';
            const triggeredNow = triggeredNowIds.includes(edit.id);
            const hasPreviewContent = Boolean(card.previewCaption || (isPending && edit.triggerSummary));
            const previewShown = allPreviewsOpen || openPreviewIds.includes(edit.id);
            const cardCls = [
              'pe-card',
              `pe-card-${triggeredNow && status === 'scheduled' ? 'running' : status}`,
              rt?.isLatest ? 'is-latest' : '',
              isEditing ? 'is-editing' : '',
              !previewShown ? 'is-compact' : '',
            ].filter(Boolean).join(' ');

            return (
              <React.Fragment key={edit.id}>
                {idx > 0 && card.connectorLabel && (
                  <div className="pe-card-connector" title={`距上一轮间隔 ${card.connectorLabel}`}>
                    <span className="pe-card-connector-badge">⏱ {card.connectorLabel}</span>
                    <span className="pe-card-connector-arrow">→</span>
                  </div>
                )}
                <div className={cardCls}>
                  {/* 卡片头部：第 X 次 + 距发帖/间隔 + 时间 */}
                  <div className="pe-card-top">
                    <span className={`pe-card-seq pe-seq-${triggeredNow && status === 'scheduled' ? 'running' : status}`}>第 {seq} 次</span>
                    {idx === 0 && card.intervalLabel && (
                      <span className="pe-card-interval">{card.intervalLabel}</span>
                    )}
                    {statusTagForCard(card)}
                    <span className="spacer" />
                    <small className="pe-card-time" title={card.anchorAt ? displayDateTime(card.anchorAt, tz) : ''}>
                      {card.anchorAt ? displayDate(card.anchorAt, tz) : ''}
                    </small>
                  </div>

                  {/* ① 已改成功轮次：阶段对比范围（最新轮次按电脑时钟实时走动历时）+ 净增胶囊 + 原始数值 + 可折叠文案预览 */}
                  {isSucceeded && (
                    <>
                      <div className="pe-card-range">
                        <small className="muted">
                          本轮改前 → {rt ? rt.endLabel : '当前最新'}
                          {rt?.windowLabel ? (
                            rt.isLatest && rt.windowLiveLabel ? (
                              <>（历时 <span className="pe-live-elapsed">{rt.windowLiveLabel}</span>）</>
                            ) : (
                              `（历时 ${rt.windowLabel}）`
                            )
                          ) : ''}
                        </small>
                      </div>
                      <div className="pe-card-deltas">
                        {((rt ? (rt.startMetrics.views != null || rt.endMetrics.views != null) : (diff.before.views != null || diff.current.views != null))) && (
                          <DeltaPill label="观" value={rt ? rt.stageDelta.views : diff.delta.views} />
                        )}
                        <DeltaPill label="赞" value={rt ? rt.stageDelta.likes : diff.delta.likes} />
                        <DeltaPill label="评" value={rt ? rt.stageDelta.comments : diff.delta.comments} />
                        <DeltaPill label="转" value={rt ? rt.stageDelta.shares : diff.delta.shares} />
                      </div>
                      <small className="muted pe-card-snap">
                        {((rt ? (rt.startMetrics.views != null || rt.endMetrics.views != null) : (diff.before.views != null || diff.current.views != null)))
                          ? `观 ${number(rt ? rt.startMetrics.views : diff.before.views)}→${number(rt ? rt.endMetrics.views : diff.current.views)} · `
                          : ''}
                        赞 {number(rt ? rt.startMetrics.likes : diff.before.likes)}→{number(rt ? rt.endMetrics.likes : diff.current.likes)}
                        {' · '}评 {number(rt ? rt.startMetrics.comments : diff.before.comments)}→{number(rt ? rt.endMetrics.comments : diff.current.comments)}
                        {' · '}转 {number(rt ? rt.startMetrics.shares : diff.before.shares)}→{number(rt ? rt.endMetrics.shares : diff.current.shares)}
                      </small>
                      {card.previewCaption && previewShown && (
                        <div className="pe-card-preview executed" title={card.previewCaption}>
                          <small className="pe-card-preview-label">已改为</small>
                          <div className="pe-card-preview-text">{card.previewCaption}</div>
                        </div>
                      )}
                    </>
                  )}

                  {/* ② 未改 / 正在改 / 待定时轮次：点了立即改立刻清倒计时 + 可折叠预计修改内容预览 */}
                  {isPending && (
                    <>
                      <div className="pe-card-timing-row">
                        {status === 'scheduled' && edit.scheduledAt && edit.mode !== 'now' && !triggeredNow ? (
                          <span className="pe-countdown-badge">⏳ 倒计时 {formatEditCountdown(edit.scheduledAt, nowTick)}</span>
                        ) : (
                          <span className="pe-running-pill">{status === 'running' ? '⚡ 正在执行改帖…' : triggeredNow ? '⚡ 已提交立即改帖…' : '🕒 已入队等待执行'}</span>
                        )}
                      </div>
                      {previewShown && (
                        <div className="pe-card-preview upcoming" title={card.previewCaption || edit.triggerSummary || ''}>
                          <small className="pe-card-preview-label">
                            {card.previewSource === 'fixed'
                              ? '固定改帖文案（严格按此修改）'
                              : card.previewSource === 'threshold_preview'
                                ? '🚀 已达标 · 预计附引导语'
                                : '预计改为（随机预览，点编辑可改）'}
                          </small>
                          <div className="pe-card-preview-text">
                            {card.previewCaption || edit.triggerSummary || '到期时按实时数据自动决定改帖文案'}
                          </div>
                          {card.previewZh && (
                            <div className="pe-card-zh"><span>中文</span>{card.previewZh}</div>
                          )}
                          {card.previewThresholdHint && (
                            <small className="pe-card-hint">{card.previewThresholdHint}</small>
                          )}
                        </div>
                      )}
                    </>
                  )}

                  {/* ③ 跳过 / 失败 / 已取消轮次 */}
                  {!isSucceeded && !isPending && (
                    <div className="pe-card-status-body">
                      {card.previewCaption && previewShown && (
                        <div className="pe-card-preview muted-box" title={card.previewCaption}>
                          <div className="pe-card-preview-text">{card.previewCaption}</div>
                        </div>
                      )}
                      {edit.error && <small className="inline-error clamp2" title={edit.error}>{edit.error}</small>}
                      {!edit.error && edit.triggerSummary && <small className="muted clamp2" title={edit.triggerSummary}>{edit.triggerSummary}</small>}
                    </div>
                  )}

                  {/* 卡片底部快捷按钮 */}
                  <div className="pe-card-actions">
                    {isSucceeded && (rt?.isLatest || diff.needsRecollect) && onCollectOne && (
                      <button type="button" className="pe-card-btn primary refresh-strong" title="立即重新采集本条帖文的最新互动数据" onClick={() => onCollectOne(record.id)}>🔄 刷新数据</button>
                    )}
                    {hasPreviewContent && !allPreviewsOpen && (
                      <button
                        type="button"
                        className={`pe-card-btn ${previewShown ? 'active' : ''}`}
                        onClick={() => toggleCardPreview(edit.id)}
                      >
                        {previewShown ? '收起预览' : '预览'}
                      </button>
                    )}
                    {status !== 'running' && (
                      <button
                        type="button"
                        className={`pe-card-btn ${isEditing ? 'active' : ''}`}
                        onClick={() => (isEditing ? setEditingId('') : startInlineEdit(card))}
                      >
                        {isEditing ? '收起' : '编辑'}
                      </button>
                    )}
                    {['scheduled', 'failed', 'canceled', 'skipped'].includes(status) && !triggeredNow && (
                      <button
                        type="button"
                        className="pe-card-btn"
                        onClick={() => {
                          setTriggeredNowIds(prev => (prev.includes(edit.id) ? prev : [...prev, edit.id]));
                          run('post-edits:run-now', { id: edit.id }, '已启动立即改帖');
                        }}
                      >
                        {status === 'failed' ? '重试' : '立即改'}
                      </button>
                    )}
                    {['scheduled', 'queued'].includes(status) && !triggeredNow && (
                      <button
                        type="button"
                        className="pe-card-btn"
                        onClick={() => run('post-edits:cancel', { id: edit.id }, '已取消该定时改帖')}
                      >
                        取消
                      </button>
                    )}
                    {status !== 'running' && (
                      <button
                        type="button"
                        className="pe-card-btn danger"
                        onClick={() => run('post-edits:delete', { id: edit.id }, '已删除该改帖记录')}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              </React.Fragment>
            );
          })}

          {hiddenCount > 0 && (
            <button type="button" className="pe-card-more" onClick={() => setExpanded(true)}>
              <strong>＋ 还有 {hiddenCount} 轮</strong>
              <small>点击展开全部 {cards.length} 轮</small>
            </button>
          )}
        </div>
      )}

      {/* 全宽内联编辑抽屉：点任一卡片的「编辑」后在卡片行下方舒适展开，绝不挤压小卡片 */}
      {!hidden && editingCard && (
        <div className="pe-inline-editor">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 12.5 }}>✏️ 编辑第 {editingCard.seq} 次改帖</strong>
            <Badge tone={EDIT_STATUS_TONE[editingCard.status] || ''}>{EDIT_STATUS_LABELS[editingCard.status] || editingCard.status}</Badge>
            <span className="spacer" />
            {!editCaption.trim() && editingCard.previewCaption && (
              <Button
                variant="small ghost"
                onClick={() => setEditCaption(editingCard.previewCaption)}
              >
                填入本轮预览文案
              </Button>
            )}
          </div>
          <textarea
            rows={3}
            value={editCaption}
            onChange={e => setEditCaption(e.target.value)}
            placeholder={editingCard.edit.editKind === 'auto_rule' ? '留空表示按自动规则动态生成；填入固定文案则锁定为这里的内容…' : '输入修改后的改帖文案…'}
          />
          {editingCard.status !== 'succeeded' && (
            <QuickCountdownPicker
              compact
              activeMinutes={editCountdown}
              onPick={(iso, mins) => { setEditTime(iso); setEditCountdown(mins); }}
            />
          )}
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            {editingCard.status !== 'succeeded' && (
              <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
                <small className="muted">定时执行时间：</small>
                <DateTimePicker value={editTime} onChange={iso => { setEditTime(iso); setEditCountdown(null); }} timezone={tz} showShortcuts allowClear />
              </div>
            )}
            <span className="spacer" />
            <Button variant="small ghost" disabled={savingEdit} onClick={() => setEditingId('')}>取消</Button>
            <Button variant="small primary" icon="check" disabled={savingEdit} onClick={() => saveInlineEdit(editingCard.edit, false)}>
              {savingEdit ? '保存中…' : '保存修改'}
            </Button>
            {editingCard.status !== 'succeeded' && (
              <Button variant="small" icon="play" disabled={savingEdit} onClick={() => saveInlineEdit(editingCard.edit, true)}>
                保存并立即改
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function RedPinIcon({ size = 14 }) {
  return (
    <svg
      className="red-pin-ico"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M15.5 3.5L20.5 8.5L18.7 10.3L17.4 9.7L14 13.1L14.8 16.5L13.3 18L9.6 14.3L5 19L4 20L5 19L9.7 14.4L6 10.7L7.5 9.2L10.9 10L14.3 6.6L13.7 5.3L15.5 3.5Z"
        fill="#dc2626"
        stroke="#b91c1c"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M9.6 14.3L4 20" stroke="#991b1b" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

const LEGACY_FALSE_PIN_WARNING_RE = /未看到「置顶评论」选项|操作菜单中未看到「置顶评论」选项/i;

export function stripLegacyFalsePinWarning(msg) {
  const s = String(msg || '').trim();
  if (!s || LEGACY_FALSE_PIN_WARNING_RE.test(s)) return '';
  return s;
}

export function pinnedCommentsForRecord(record) {
  if (!record || typeof record !== 'object') return [];
  const isPagePost = !record.target || record.target === '@page';
  if (Array.isArray(record.pinnedComments) && record.pinnedComments.length > 0) {
    return record.pinnedComments
      .filter(item => item && String(item.text || '').trim())
      .map((item, idx) => ({
        id: item.id || `pinc_${idx}`,
        text: String(item.text || '').trim(),
        status: (isPagePost && item.status === 'commented_not_pinned') ? 'done' : (item.status || 'done'),
        at: item.at || '',
        accountId: item.accountId || '',
        accountName: item.accountName || '',
        source: item.source === 'auto_publish' ? 'auto_publish' : 'manual_pin',
      }));
  }
  const legacyText = String(record.pinnedCommentText || '').trim();
  if (!legacyText) return [];
  if (['failed', 'skipped', 'skipped_pending_approval'].includes(record.pinnedCommentStatus)) return [];
  return [{
    id: 'pinc_legacy',
    text: legacyText,
    status: (isPagePost || record.pinnedCommentStatus !== 'commented_not_pinned') ? 'done' : 'commented_not_pinned',
    at: record.pinnedCommentAt || record.published || '',
    accountId: record.account || '',
    accountName: '',
    source: 'auto_publish',
  }];
}

function presetShortTitle(preset) {
  const lbl = String(preset?.label || '').trim();
  if (lbl) return lbl;
  const firstLine = String(preset?.text || '').split(/\r?\n/).find(l => l.trim()) || '';
  const clean = firstLine.trim();
  return clean.length > 18 ? `${clean.slice(0, 18)}…` : clean;
}

// V8.1.96: 置顶留言预设模板管理与一键填入条（支持新建、编辑、删除、一键存当前内容与一键填入）
export function PinnedCommentPresetBar({ value = '', onApply, compact = false }) {
  const { state, perform, notify } = useMuse();
  const presets = useMemo(
    () => (Array.isArray(state.settings?.pinnedCommentPresets) ? state.settings.pinnedCommentPresets : []),
    [state.settings?.pinnedCommentPresets],
  );
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [draftLabel, setDraftLabel] = useState('');
  const [draftText, setDraftText] = useState('');
  const [saving, setSaving] = useState(false);

  const cleanCur = String(value || '').replace(/\r\n/g, '\n').trim();
  const alreadySaved = Boolean(cleanCur && presets.some(p => String(p.text || '').trim() === cleanCur));

  async function persistPresets(nextList, toast) {
    setSaving(true);
    try {
      await perform('settings:save', { patch: { pinnedCommentPresets: nextList } });
      if (toast) notify(toast);
    } catch (e) {
      notify(e.message || '保存置顶留言预设失败', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function saveCurrentAsPreset() {
    if (!cleanCur || saving) return;
    const next = [
      ...presets,
      { id: `pinp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, label: '', text: cleanCur, createdAt: new Date().toISOString() },
    ];
    await persistPresets(next, '已保存为常用置顶留言预设，下次可一键填入');
  }

  function openNewEditor() {
    setEditingId('');
    setDraftLabel('');
    setDraftText('');
    setEditorOpen(true);
  }

  function openEditPreset(preset) {
    setEditingId(preset.id);
    setDraftLabel(preset.label || '');
    setDraftText(preset.text || '');
    setEditorOpen(true);
  }

  async function submitEditor() {
    const txt = String(draftText || '').replace(/\r\n/g, '\n').trim();
    if (!txt) {
      notify('请填写预设留言内容', 'error');
      return;
    }
    const lbl = String(draftLabel || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const next = editingId
      ? presets.map(p => (p.id === editingId ? { ...p, label: lbl, text: txt } : p))
      : [...presets, { id: `pinp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, label: lbl, text: txt, createdAt: new Date().toISOString() }];
    await persistPresets(next, editingId ? '已更新置顶留言预设' : '已新增置顶留言预设');
    setEditorOpen(false);
    setEditingId('');
    setDraftLabel('');
    setDraftText('');
  }

  async function removePreset(id) {
    const next = presets.filter(p => p.id !== id);
    await persistPresets(next, '已删除该置顶留言预设');
    if (editingId === id) {
      setEditorOpen(false);
      setEditingId('');
    }
  }

  return (
    <div className={`pin-preset-box ${compact ? 'compact' : ''}`}>
      <div className="pin-preset-head">
        <span className="pin-preset-title">⚡ 常用置顶留言预设（点击一键填入）</span>
        {presets.length > 0 && <Badge tone="blue">{presets.length} 条</Badge>}
        <span className="spacer" />
        {cleanCur && !alreadySaved && (
          <Button type="button" variant="small ghost" disabled={saving} onClick={saveCurrentAsPreset}>
            ⭐ 存当前内容为预设
          </Button>
        )}
        <Button type="button" variant="small" disabled={saving} onClick={() => (editorOpen && !editingId ? setEditorOpen(false) : openNewEditor())}>
          {editorOpen && !editingId ? '收起' : '+ 新增预设'}
        </Button>
      </div>

      {presets.length > 0 ? (
        <div className="pin-preset-chips" role="list" aria-label="置顶留言预设列表">
          {presets.map(p => {
            const active = cleanCur && String(p.text || '').trim() === cleanCur;
            return (
              <div key={p.id} className={`pin-preset-chip ${active ? 'active' : ''}`} role="listitem">
                <button
                  type="button"
                  className="pin-preset-fill"
                  title={`点击一键填入：\n${p.text}`}
                  onClick={() => {
                    if (typeof onApply === 'function') onApply(p.text);
                    notify(`已一键填入预设「${presetShortTitle(p)}」`);
                  }}
                >
                  <span>📌 {presetShortTitle(p)}</span>
                </button>
                <button
                  type="button"
                  className="pin-preset-act"
                  title="编辑此预设"
                  aria-label={`编辑预设 ${presetShortTitle(p)}`}
                  onClick={() => openEditPreset(p)}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className="pin-preset-act del"
                  title="删除此预设"
                  aria-label={`删除预设 ${presetShortTitle(p)}`}
                  disabled={saving}
                  onClick={() => removePreset(p.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        !editorOpen && (
          <small className="muted">暂无预设：点击「+ 新增预设」提前录入常用置顶留言，或在下方输入后点「存当前内容为预设」，下次置顶即可一键填入。</small>
        )
      )}

      {editorOpen && (
        <div className="pin-preset-editor">
          <input
            value={draftLabel}
            maxLength={60}
            onChange={e => setDraftLabel(e.target.value)}
            placeholder="预设名称（可选，例如：Viber 祈祷群 / WhatsApp 引导）"
            aria-label="置顶留言预设名称"
          />
          <textarea
            rows={3}
            maxLength={4000}
            value={draftText}
            onChange={e => setDraftText(e.target.value)}
            placeholder="输入要保存的置顶留言内容（支持多行、链接与表情）…"
            aria-label="置顶留言预设内容"
          />
          <div className="row" style={{ gap: 8 }}>
            <small className="muted">保存在软件本地设置中，所有帖文补发置顶与本地导入均可一键选用。</small>
            <span className="spacer" />
            <Button type="button" variant="small ghost" disabled={saving} onClick={() => { setEditorOpen(false); setEditingId(''); }}>取消</Button>
            <Button type="button" variant="small primary" disabled={saving || !draftText.trim()} onClick={submitEditor}>
              {saving ? '保存中…' : (editingId ? '更新预设' : '保存预设')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// V8.1.94 / V8.1.96: 发布记录页一键立即补发「置顶留言」弹窗（支持预设一键填入，无倒计时，完成后自然缓停再关浏览器）
export function PinCommentModal({ record, onClose }) {
  const { state, perform, notify } = useMuse();
  const linkedPost = useMemo(
    () => (record?.post ? (state.posts || []).find(p => p.id === record.post) || null : null),
    [record?.post, state.posts],
  );
  const existingPins = useMemo(() => pinnedCommentsForRecord(record), [record]);
  const [commentText, setCommentText] = useState(
    () => String(record?.pinnedCommentText || linkedPost?.pinnedComment || ''),
  );
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);

  const pageObj = useMemo(
    () => (state.pages || []).find(p => p.id === record?.page) || null,
    [state.pages, record?.page],
  );
  const targetName = record?.target === '@page'
    ? '专页主页'
    : ((state.groups || []).find(g => g.id === record?.target)?.name || record?.target || '专页主页');

  const selectableAccounts = useMemo(() => {
    if (!record?.page) return [];
    const boundIds = new Set(
      (state.bindings || []).filter(b => String(b.page) === String(record.page)).map(b => b.account),
    );
    const list = (state.accounts || []).filter(a => boundIds.has(a.id));
    return list.length ? list : (state.accounts || []);
  }, [state.bindings, state.accounts, record?.page]);

  async function submit() {
    const clean = String(commentText || '').replace(/\r\n/g, '\n').trim();
    if (!clean) {
      notify('请输入要置顶的留言内容', 'error');
      return;
    }
    setBusy(true);
    try {
      await perform('records:pin-comment', {
        recordId: record.id,
        commentText: clean,
        accountId,
      });
      notify('已立即启动置顶留言：将自动通过手机端模拟发表并置顶，完成后自然缓停几秒再关闭浏览器');
      onClose();
    } catch (e) {
      notify(e.message || '启动置顶留言失败', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="📌 立即补发置顶留言"
      description="可一键填入常用预设或手动输入留言，点确定后软件立即打开已登录账号浏览器并通过手机端模拟发表评论并置顶（无倒计时，完成后自然停留几秒再关闭浏览器）。"
      onClose={onClose}
      footer={(
        <Button variant="primary" disabled={busy || !commentText.trim()} onClick={submit}>
          <RedPinIcon size={14} /> {busy ? '正在启动…' : '确定并立即置顶留言'}
        </Button>
      )}
    >
      <div className="stack" style={{ gap: 14 }}>
        <div className="pe-target-card">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <Avatar entity={pageObj} size={28} />
            <strong>{pageObj?.name || record?.page}</strong>
            <Badge>{targetName}</Badge>
            {existingPins.length > 0 && <Badge tone="green">📌 已置顶 {existingPins.length} 条</Badge>}
          </div>
          <small className="muted break-all">{record?.link}</small>
        </div>

        <PinnedCommentPresetBar value={commentText} onApply={txt => setCommentText(txt)} />

        <Field
          label="置顶留言内容（支持多行、链接与表情）"
          hint="点击确定后立即发表这条留言并自动置顶；不需要设置倒计时。"
        >
          <textarea
            rows={5}
            maxLength={4000}
            autoFocus
            value={commentText}
            onChange={e => setCommentText(e.target.value)}
            placeholder="例如：把你的导流链接、WhatsApp/Viber 群组链接或置顶引导文案写在这里…"
          />
          <div className="row" style={{ gap: 8, marginTop: 4 }}>
            <small className="muted">当前字数：{commentText.length} / 4000</small>
            <span className="spacer" />
            {commentText && <Button variant="small ghost" onClick={() => setCommentText('')}>清空</Button>}
          </div>
        </Field>

        {selectableAccounts.length > 0 && (
          <Field label="执行账号（可选）" hint="默认自动选用该专页的健康绑定账号，以目标专页身份留评并置顶。">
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
      </div>
    </Modal>
  );
}

// V8.1.96: 发布记录与采集页面中，直接加载并展示该帖文的每一条已置顶留言内容
export function RecordPinnedCommentsRow({ record, colSpan = 13, onOpenPin }) {
  const { state, run } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const pins = useMemo(() => pinnedCommentsForRecord(record), [record]);
  const [collapsed, setCollapsed] = useState(false);

  if (!pins.length) return null;

  return (
    <tr className="pe-subrow pin-subrow">
      <td colSpan={colSpan}>
        <div className={`pin-rec-strip ${collapsed ? 'collapsed' : ''}`}>
          <div className="pin-rec-head">
            <button type="button" className="pin-rec-toggle" onClick={() => setCollapsed(v => !v)}>
              <span className="pe-history-chevron">{collapsed ? '▸' : '▾'}</span>
              <RedPinIcon size={13} />
              <strong>已置顶留言（共 {pins.length} 条）</strong>
            </button>
            {collapsed && (
              <span className="pin-rec-collapsed-preview clamp1" title={pins[pins.length - 1]?.text || ''}>
                {pins[pins.length - 1]?.text || ''}
              </span>
            )}
            <span className="spacer" />
            {onOpenPin && (
              <button type="button" className="pe-inline-link" onClick={onOpenPin}>+ 再补一条</button>
            )}
            <button type="button" className="pe-inline-link" onClick={() => setCollapsed(v => !v)}>
              {collapsed ? '展开内容' : '收起'}
            </button>
          </div>
          {!collapsed && (
            <div className="pin-rec-list">
              {pins.map((item, idx) => (
                <div key={item.id || idx} className="pin-rec-item">
                  <div className="pin-rec-meta">
                    {pins.length > 1 && <span className="pin-rec-seq">第 {idx + 1} 条</span>}
                    <Badge tone="green">📌 已置顶</Badge>
                    <small className="muted">
                      {item.source === 'auto_publish' ? '发帖自动置顶' : '手动补发置顶'}
                      {item.at ? ` · ${displayDate(item.at, tz)}` : ''}
                      {item.accountName ? ` · ${item.accountName}` : ''}
                    </small>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="pe-inline-link"
                      onClick={() => run('clipboard:copy', { text: item.text }, '置顶留言内容已复制')}
                    >
                      复制内容
                    </button>
                  </div>
                  <div className="pin-rec-text">{item.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}

export function RecordEditHistoryRow({ record, edits = [], colSpan = 12, onCollectOne, defaultHidden = false, globalHidden = false, globalHiddenSeq = 0 }) {
  if (!edits.length) return null;
  return (
    <tr className="pe-subrow">
      <td colSpan={colSpan}>
        <RecordEditHistoryList record={record} edits={edits} onCollectOne={onCollectOne} compact defaultHidden={defaultHidden} globalHidden={globalHidden} globalHiddenSeq={globalHiddenSeq} />
      </td>
    </tr>
  );
}
