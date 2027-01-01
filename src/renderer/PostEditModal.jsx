import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, Modal, Button, Badge, Field, Note, Avatar, DateTimePicker, Icon, number } from './ui.jsx';
import { displayDateTime } from './time.mjs';
import { EDIT_STATUS_LABELS, computeEditMetricsDelta, computeEditRoundTimeline, formatDeltaSigned } from './post-edits.mjs';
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

function QuickCountdownPicker({ activeMinutes, onPick, compact = false }) {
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

export function RecordEditHistoryList({ record, edits = [], onCollectOne, compact = false, defaultHidden = false }) {
  const { state, run, perform, notify } = useMuse();
  const tz = state.settings?.timezone || 'Europe/Athens';
  const [hidden, setHidden] = useState(Boolean(defaultHidden));
  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [editCaption, setEditCaption] = useState('');
  const [editTime, setEditTime] = useState('');
  const [editCountdown, setEditCountdown] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const hasScheduledEdits = useMemo(
    () => !hidden && edits.some(e => e && e.status === 'scheduled' && e.scheduledAt),
    [hidden, edits],
  );

  useEffect(() => {
    if (!hasScheduledEdits) return undefined;
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasScheduledEdits]);

  const roundTimeline = useMemo(() => computeEditRoundTimeline(record, edits), [record, edits]);
  const timelineById = useMemo(() => new Map(roundTimeline.map(item => [item.editId, item])), [roundTimeline]);

  if (!edits.length) return null;
  const visible = compact && !expanded ? edits.slice(0, 3) : edits;

  function startInlineEdit(edit) {
    setEditingId(edit.id);
    setEditCaption(edit.newCaption || '');
    setEditTime(edit.scheduledAt || '');
    setEditCountdown(null);
  }

  async function saveInlineEdit(edit, runImmediately = false) {
    setSavingEdit(true);
    try {
      await perform('post-edits:update', {
        id: edit.id,
        newCaption: editCaption,
        scheduledAt: runImmediately ? '' : editTime,
        runImmediately,
      });
      notify(runImmediately ? '已保存修改并立即启动改帖' : '改帖记录已更新');
      setEditingId('');
    } catch (e) {
      notify(e.message || '更新改帖记录失败', 'error');
    } finally {
      setSavingEdit(false);
    }
  }

  function actionBadge(edit) {
    if (edit.editKind !== 'auto_rule' && !edit.triggeredAction) return null;
    if (edit.triggeredAction === 'overdue_skip') {
      return <Badge tone="orange">⏭️ 离线错过已跳过</Badge>;
    }
    if (edit.triggeredAction === 'growth_defer') {
      return <Badge tone="orange">⏩ 增长推迟{edit.deferCount > 0 ? ` (${edit.deferCount}次)` : ''}</Badge>;
    }
    if (edit.triggeredAction === 'hot_skip') return <Badge tone="orange">🔥 跑量暂不改</Badge>;
    if (edit.triggeredAction === 'promo_cta') return <Badge tone="green">🚀 达标加引导语</Badge>;
    if (edit.triggeredAction === 'promo_emoji_adjust') {
      return <Badge tone="green">✨ 达标后表情微调 ({edit.emojiDelta >= 0 ? '+' : ''}{edit.emojiDelta})</Badge>;
    }
    if (edit.triggeredAction === 'caption_emoji_combo') {
      return <Badge tone="purple">✨ 文案+表情 (+{edit.emojiDelta || 0})</Badge>;
    }
    if (edit.triggeredAction === 'emoji_adjust') {
      return <Badge tone="purple">✨ 表情微调 ({edit.emojiDelta >= 0 ? '+' : ''}{edit.emojiDelta})</Badge>;
    }
    return (
      <Badge tone="purple">
        🎲 随机改帖{edit.roundIndex ? ` 第 ${edit.roundIndex}/${edit.totalRounds || edit.roundIndex} 次` : ''}
      </Badge>
    );
  }

  return (
    <div className={`pe-history-list ${hidden ? 'pe-history-collapsed' : ''}`}>
      <div className="pe-history-head">
        <button type="button" className="pe-history-toggle" onClick={() => setHidden(v => !v)}>
          <Icon name="edit" size={13} />
          <span>改帖记录（共 {edits.length} 次{roundTimeline.length ? ` · 已改 ${roundTimeline.length} 轮` : ''}）</span>
          <small className="muted">{hidden ? '点击展开' : '点击隐藏'}</small>
        </button>
        {record?.captured && <small className="muted">最新采集：{displayDateTime(record.captured, tz)}</small>}
        <span className="spacer" />
        {!hidden && compact && edits.length > 3 && (
          <button type="button" className="sa-link-btn" onClick={() => setExpanded(v => !v)}>
            {expanded ? '收起多余条数' : `展开全部 ${edits.length} 条`}
          </button>
        )}
        <button type="button" className="sa-link-btn" onClick={() => setHidden(v => !v)}>
          {hidden ? '显示' : '隐藏'}
        </button>
      </div>
      {!hidden && roundTimeline.length > 0 && (
        <div className="pe-round-summary-strip">
          <strong>📊 逐轮间隔与阶段净增：</strong>
          {roundTimeline.map((st, idx) => {
            const likesUp = (st.stageDelta.likes ?? 0) > 0 || (st.stageDelta.views ?? 0) > 0;
            const summaryBits = [
              st.stageDelta.views != null ? `观${formatDeltaSigned(st.stageDelta.views)}` : '',
              st.stageDelta.likes != null ? `赞${formatDeltaSigned(st.stageDelta.likes)}` : '',
              st.stageDelta.comments != null ? `评${formatDeltaSigned(st.stageDelta.comments)}` : '',
              st.stageDelta.shares != null ? `转${formatDeltaSigned(st.stageDelta.shares)}` : '',
            ].filter(Boolean).join(' ');
            return (
              <React.Fragment key={st.editId || st.seq}>
                {idx > 0 && <span className="muted">→</span>}
                <span className={`pe-round-summary-chip ${likesUp ? 'up' : ''}`} title={`第 ${st.seq} 次（${st.intervalLabel}）：本轮改前 → ${st.endLabel}`}>
                  <strong>第{st.seq}次</strong>
                  <small className="muted">({st.intervalShort})</small>
                  <span>{summaryBits || '待刷新'}</span>
                </span>
              </React.Fragment>
            );
          })}
        </div>
      )}
      {!hidden && visible.map(edit => {
        const diff = computeEditMetricsDelta(edit, record);
        const rt = timelineById.get(edit.id) || null;
        const tone = EDIT_STATUS_TONE[edit.status] || '';
        const isEditing = editingId === edit.id;
        const timeLabel = (edit.status === 'succeeded' || edit.status === 'skipped') && edit.executedAt
          ? `${edit.status === 'skipped' ? '跳过时间' : '改帖时间'}：${displayDateTime(edit.executedAt, tz)}`
          : (edit.mode === 'scheduled' && edit.scheduledAt
            ? `定时：${displayDateTime(edit.scheduledAt, tz)}`
            : `创建：${displayDateTime(edit.createdAt, tz)}`);
        return (
          <div key={edit.id} className={`pe-history-item pe-st-${edit.status}`}>
            <div className="pe-history-top">
              <Badge tone={tone}>{EDIT_STATUS_LABELS[edit.status] || edit.status}</Badge>
              {rt && (
                <span className="pe-round-interval-tag" title={`第 ${rt.seq} 次改帖 · ${rt.intervalLabel}`}>
                  第 {rt.seq} 次 · {rt.intervalLabel}
                </span>
              )}
              {actionBadge(edit)}
              <span className="pe-time">{timeLabel}</span>
              {edit.status === 'scheduled' && edit.scheduledAt && (
                <span className="pe-countdown-badge">⏳ 倒计时 {formatEditCountdown(edit.scheduledAt, nowTick)}</span>
              )}
              {edit.accountName && <small className="muted">账号：{edit.accountName}</small>}
              <span className="pe-caption-snippet" title={edit.newCaption || edit.triggerSummary}>
                {edit.newCaption ? `改为：${edit.newCaption}` : (edit.triggerSummary || '到期时按实时数据自动决定改帖文案')}
              </span>
              <span className="spacer" />
              <div className="row nowrap" style={{ gap: 6 }}>
                {edit.status === 'succeeded' && diff.needsRecollect && onCollectOne && (
                  <Button variant="small ghost" icon="refresh" onClick={() => onCollectOne(record.id)}>刷新改后数据</Button>
                )}
                {edit.status !== 'running' && (
                  <Button variant="small ghost" icon="edit" onClick={() => (isEditing ? setEditingId('') : startInlineEdit(edit))}>
                    {isEditing ? '收起' : '编辑'}
                  </Button>
                )}
                {['scheduled', 'failed', 'canceled', 'skipped'].includes(edit.status) && (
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

            {isEditing && (
              <div className="pe-inline-editor">
                <textarea
                  rows={3}
                  value={editCaption}
                  onChange={e => setEditCaption(e.target.value)}
                  placeholder={edit.editKind === 'auto_rule' ? '留空表示按自动规则动态生成；填入固定文案则按此处文案修改…' : '输入修改后的改帖文案…'}
                />
                {edit.status !== 'succeeded' && (
                  <QuickCountdownPicker
                    compact
                    activeMinutes={editCountdown}
                    onPick={(iso, mins) => { setEditTime(iso); setEditCountdown(mins); }}
                  />
                )}
                <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                  {edit.status !== 'succeeded' && (
                    <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
                      <small className="muted">定时执行时间：</small>
                      <DateTimePicker value={editTime} onChange={iso => { setEditTime(iso); setEditCountdown(null); }} timezone={tz} showShortcuts allowClear />
                    </div>
                  )}
                  <span className="spacer" />
                  <Button variant="small ghost" disabled={savingEdit} onClick={() => setEditingId('')}>取消</Button>
                  <Button variant="small primary" icon="check" disabled={savingEdit} onClick={() => saveInlineEdit(edit, false)}>
                    {savingEdit ? '保存中…' : '保存修改'}
                  </Button>
                  {edit.status !== 'succeeded' && (
                    <Button variant="small" icon="play" disabled={savingEdit} onClick={() => saveInlineEdit(edit, true)}>
                      保存并立即改
                    </Button>
                  )}
                </div>
              </div>
            )}

            {edit.triggerSummary && edit.newCaption && <small className="muted">{edit.triggerSummary}</small>}
            {edit.error && <small className="inline-error">{edit.error}</small>}
            {edit.status === 'succeeded' && (
              <div className="pe-metrics-compare">
                <span className="pe-metrics-group">
                  <small className="muted">本轮改前：</small>
                  <span>{diff.before.views != null ? `观看 ${number(diff.before.views)} · ` : ''}赞 {number(diff.before.likes)} · 评 {number(diff.before.comments)} · 转 {number(diff.before.shares)}</span>
                </span>
                <span className="pe-metrics-arrow">→</span>
                <span className="pe-metrics-group">
                  <small className="muted">{rt ? `${rt.endLabel}${rt.windowLabel ? `（历时 ${rt.windowLabel}）` : ''}：` : '当前：'}</small>
                  <span>
                    {((rt ? rt.endMetrics.views : diff.current.views) != null) ? `观看 ${number(rt ? rt.endMetrics.views : diff.current.views)} · ` : ''}
                    赞 {number(rt ? rt.endMetrics.likes : diff.current.likes)} · 评 {number(rt ? rt.endMetrics.comments : diff.current.comments)} · 转 {number(rt ? rt.endMetrics.shares : diff.current.shares)}
                  </span>
                </span>
                <span className="pe-metrics-deltas">
                  <small className="muted">{rt && !rt.isLatest ? '本轮阶段净增：' : '本轮改后新增：'}</small>
                  {((rt ? (rt.startMetrics.views != null || rt.endMetrics.views != null) : (diff.before.views != null || diff.current.views != null))) && (
                    <DeltaPill label="观看" value={rt ? rt.stageDelta.views : diff.delta.views} />
                  )}
                  <DeltaPill label="赞" value={rt ? rt.stageDelta.likes : diff.delta.likes} />
                  <DeltaPill label="评" value={rt ? rt.stageDelta.comments : diff.delta.comments} />
                  <DeltaPill label="转" value={rt ? rt.stageDelta.shares : diff.delta.shares} />
                  {rt && !rt.isLatest && diff.hasAnyDelta && (
                    <small className="muted">
                      （截至当前累计：赞 {formatDeltaSigned(diff.delta.likes)} · 评 {formatDeltaSigned(diff.delta.comments)} · 转 {formatDeltaSigned(diff.delta.shares)}）
                    </small>
                  )}
                  {diff.needsRecollect && (!rt || rt.isLatest) && <small className="muted">（改后尚未重新采集）</small>}
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function RecordEditHistoryRow({ record, edits = [], colSpan = 12, onCollectOne, defaultHidden = false }) {
  if (!edits.length) return null;
  return (
    <tr className="pe-subrow">
      <td colSpan={colSpan}>
        <RecordEditHistoryList record={record} edits={edits} onCollectOne={onCollectOne} compact defaultHidden={defaultHidden} />
      </td>
    </tr>
  );
}
