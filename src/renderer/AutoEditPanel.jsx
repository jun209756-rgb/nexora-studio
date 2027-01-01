import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMuse, Button, Badge, Field, Note, Icon } from './ui.jsx';
import {
  THRESHOLD_METRICS,
  ROUTE_PACES,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  parseEmojiPaste,
  parseCaptionLines,
  parseCaptionEntries,
  generateFrontLoadedRoute,
  normalizeAutoEditConfig,
  formatOffsetLabel,
  previewAutoEditSequence,
} from './auto-edit-rules.mjs';

const QUICK_ROUTE_ROUNDS = [5, 10, 15, 20, 30, 50];
const SELECTABLE_ROUTE_MODES = ['balanced', 'random', 'even', 'back_fast', 'wave'];

function splitSpanMinutes(totalMinutes) {
  const m = Math.max(5, Math.min(43200, Math.round(Number(totalMinutes) || 1440)));
  if (m >= 1440 && m % 1440 === 0) return { val: String(m / 1440), unit: 'day' };
  if (m >= 60 && m % 60 === 0) return { val: String(m / 60), unit: 'hour' };
  return { val: String(m), unit: 'min' };
}

export function AutoEditRuleEditor({
  config,
  onChange,
  pages = [],
  showGlobalScope = true,
  compact = false,
  initialSampleCaption = '',
}) {
  const cfg = useMemo(() => normalizeAutoEditConfig(config), [config]);
  const initialSpan = useMemo(() => splitSpanMinutes(cfg.routeTotalMinutes || (cfg.routeTotalHours || 24) * 60), []);
  const [spanVal, setSpanVal] = useState(initialSpan.val);
  const [spanUnit, setSpanUnit] = useState(initialSpan.unit); // 'min' | 'hour' | 'day'
  const [customVal, setCustomVal] = useState('4');
  const [customUnit, setCustomUnit] = useState('hour'); // 'min' | 'hour'
  const [captionInput, setCaptionInput] = useState('');
  const [captionZh, setCaptionZh] = useState('');
  const [captionLabel, setCaptionLabel] = useState('');
  const [batchCaptionText, setBatchCaptionText] = useState('');
  const [emojiInput, setEmojiInput] = useState('');
  const [emojiLabel, setEmojiLabel] = useState('');
  const [sampleCaption, setSampleCaption] = useState(initialSampleCaption);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [previewSeed, setPreviewSeed] = useState(0);
  const [editingStepIdx, setEditingStepIdx] = useState(-1);
  const [stepEditVal, setStepEditVal] = useState('60');
  const [stepEditUnit, setStepEditUnit] = useState('min');
  const [stepEditCaption, setStepEditCaption] = useState('');

  const patch = next => onChange(normalizeAutoEditConfig({ ...cfg, ...next }));

  function applyRoutePreset({ rounds = cfg.routeRounds, pace = cfg.routePace || 'balanced', totalMinutes = cfg.routeTotalMinutes } = {}) {
    const safeRounds = Math.max(1, Math.min(60, Math.round(Number(rounds) || 10)));
    const safeMins = Math.max(5, Math.min(43200, Math.round(Number(totalMinutes) || 1440)));
    const nextOffsets = generateFrontLoadedRoute({ rounds: safeRounds, pace, totalMinutes: safeMins, jitter: true });
    setEditingStepIdx(-1);
    patch({
      routeRounds: safeRounds,
      routePace: pace,
      routeTotalMinutes: safeMins,
      routeTotalHours: Math.max(1, Math.round(safeMins / 60)),
      offsetsMinutes: nextOffsets,
      customRouteSteps: [],
    });
  }

  function applySpanInput(nextVal, nextUnit) {
    setSpanVal(nextVal);
    setSpanUnit(nextUnit);
    const n = Number(nextVal);
    if (!Number.isFinite(n) || n <= 0) return;
    const mult = nextUnit === 'day' ? 1440 : (nextUnit === 'hour' ? 60 : 1);
    const mins = Math.max(5, Math.min(43200, Math.round(n * mult)));
    applyRoutePreset({ totalMinutes: mins });
  }

  const routePreviewSteps = useMemo(() => {
    if (!previewOpen) return [];
    void previewSeed;
    return previewAutoEditSequence({
      rule: cfg,
      sampleCaption,
      rounds: (cfg.customRouteSteps && cfg.customRouteSteps.length) ? cfg.customRouteSteps.length : cfg.offsetsMinutes.length,
    });
  }, [cfg, sampleCaption, previewOpen, previewSeed]);

  const hasCustomEditedSteps = (cfg.customRouteSteps || []).some(s => s.locked);

  function startEditPreviewStep(idx, st) {
    const sp = splitSpanMinutes(st.offsetMinutes || cfg.offsetsMinutes[idx] || 60);
    setEditingStepIdx(idx);
    setStepEditVal(sp.val);
    setStepEditUnit(sp.unit);
    const existing = cfg.customRouteSteps?.[idx];
    setStepEditCaption(existing?.locked && existing?.caption ? existing.caption : (st.nextCaption || ''));
  }

  function saveEditPreviewStep(idx) {
    const raw = Number(stepEditVal);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const mult = stepEditUnit === 'day' ? 1440 : (stepEditUnit === 'hour' ? 60 : 1);
    const mins = Math.max(1, Math.min(43200, Math.round(raw * mult)));
    // 把当前整条路线固化到 customRouteSteps，并更新被编辑的那一轮
    const baseSteps = (cfg.customRouteSteps && cfg.customRouteSteps.length === cfg.offsetsMinutes.length)
      ? cfg.customRouteSteps.map(s => ({ ...s }))
      : cfg.offsetsMinutes.map(m => ({ offsetMinutes: m, caption: '', locked: false }));
    if (idx >= 0 && idx < baseSteps.length) {
      baseSteps[idx] = {
        offsetMinutes: mins,
        caption: String(stepEditCaption || '').replace(/\r\n/g, '\n').trim(),
        locked: true,
      };
    }
    baseSteps.sort((a, b) => a.offsetMinutes - b.offsetMinutes);
    patch({
      customRouteSteps: baseSteps,
      offsetsMinutes: baseSteps.map(s => s.offsetMinutes),
      routeRounds: baseSteps.length,
    });
    setEditingStepIdx(-1);
  }

  function resetOnePreviewStep(idx) {
    const baseSteps = (cfg.customRouteSteps || []).map(s => ({ ...s }));
    if (idx >= 0 && idx < baseSteps.length) {
      baseSteps[idx] = { ...baseSteps[idx], caption: '', locked: false };
    }
    const stillAnyLocked = baseSteps.some(s => s.locked);
    patch({ customRouteSteps: stillAnyLocked ? baseSteps : [] });
    setEditingStepIdx(-1);
  }

  function toggleOffset(min) {
    const exists = cfg.offsetsMinutes.includes(min);
    if (exists && cfg.offsetsMinutes.length === 1) return;
    const next = exists
      ? cfg.offsetsMinutes.filter(x => x !== min)
      : [...cfg.offsetsMinutes, min].sort((a, b) => a - b);
    patch({ offsetsMinutes: next, routeRounds: next.length });
  }

  function addCustomOffset() {
    const n = Number(customVal);
    if (!Number.isFinite(n) || n <= 0) return;
    const mins = Math.round(customUnit === 'hour' ? n * 60 : n);
    if (mins < 1 || mins > 43200) return;
    const next = [...new Set([...cfg.offsetsMinutes, mins])].sort((a, b) => a - b);
    patch({ offsetsMinutes: next, routeRounds: next.length });
  }

  function addCaptionsToTable(rawSource = captionInput, clearBatch = false) {
    const parsed = parseCaptionEntries(rawSource);
    if (!parsed.length) return;
    const existingSet = new Set((cfg.captionTable || []).map(x => x.text));
    const additions = parsed
      .filter(entry => !existingSet.has(entry.text))
      .map((entry, idx) => ({
        id: `cap_u_${Date.now()}_${idx}`,
        text: entry.text,
        zh: entry.zh || (!clearBatch ? captionZh.trim().slice(0, 2000) : ''),
        label: captionLabel.trim().slice(0, 32) || '随机文案',
        enabled: true,
      }));
    if (additions.length) {
      patch({ captionTable: [...(cfg.captionTable || []), ...additions] });
    }
    if (clearBatch) setBatchCaptionText('');
    else {
      setCaptionInput('');
      setCaptionZh('');
    }
    setCaptionLabel('');
  }

  function updateCaptionZh(id, zh) {
    patch({
      captionTable: (cfg.captionTable || []).map(row => row.id === id ? { ...row, zh: zh.slice(0, 2000) } : row),
    });
  }

  function updateCaptionLabel(id, label) {
    patch({
      captionTable: (cfg.captionTable || []).map(row => row.id === id ? { ...row, label: label.slice(0, 40) } : row),
    });
  }

  function toggleCaptionRow(id) {
    patch({
      captionTable: (cfg.captionTable || []).map(row => row.id === id ? { ...row, enabled: row.enabled === false } : row),
    });
  }

  function updateCaptionText(id, text) {
    patch({
      captionTable: (cfg.captionTable || []).map(row => row.id === id ? { ...row, text: text.slice(0, 2000) } : row),
    });
  }

  function removeCaptionRow(id) {
    patch({ captionTable: (cfg.captionTable || []).filter(row => row.id !== id) });
  }

  function addEmojisToTable() {
    const parsed = parseEmojiPaste(emojiInput);
    if (!parsed.length) return;
    const existingSet = new Set(cfg.emojiTable.map(x => x.emoji));
    const additions = parsed
      .filter(em => !existingSet.has(em))
      .map((em, idx) => ({
        id: `em_u_${Date.now()}_${idx}`,
        emoji: em,
        label: emojiLabel.trim().slice(0, 32) || '自定义',
        enabled: true,
      }));
    if (!additions.length) {
      setEmojiInput('');
      return;
    }
    patch({ emojiTable: [...cfg.emojiTable, ...additions] });
    setEmojiInput('');
    setEmojiLabel('');
  }

  function toggleEmojiRow(id) {
    patch({
      emojiTable: cfg.emojiTable.map(row => row.id === id ? { ...row, enabled: row.enabled === false } : row),
    });
  }

  function updateEmojiLabel(id, label) {
    patch({
      emojiTable: cfg.emojiTable.map(row => row.id === id ? { ...row, label: label.slice(0, 40) } : row),
    });
  }

  function removeEmojiRow(id) {
    if (cfg.emojiTable.length <= 1) return;
    patch({ emojiTable: cfg.emojiTable.filter(row => row.id !== id) });
  }

  function toggleScopePage(pageId) {
    const cur = cfg.applyToPages || [];
    const next = cur.includes(pageId) ? cur.filter(x => x !== pageId) : [...cur, pageId];
    patch({ applyToPages: next });
  }

  const enabledEmojiCount = cfg.emojiTable.filter(x => x.enabled !== false).length;
  const enabledCaptionCount = (cfg.captionTable || []).filter(x => x.enabled !== false).length;

  return (
    <div className="stack" style={{ gap: compact ? 12 : 16 }}>
      {showGlobalScope && (
        <div className="ae-scope-bar">
          <label className="mp-switch">
            <input
              type="checkbox"
              checked={cfg.enabled}
              onChange={e => patch({ enabled: e.target.checked })}
            />
            <span className="mp-switch-text">
              <span><strong>新发帖成功后自动按下方「先密后疏」随机改帖路线执行</strong></span>
              <small>发帖拿到真实链接并通过发布后检查后，软件自动按设定次数与路线安排多轮改帖队列。</small>
            </span>
          </label>
          <div className="row wrap" style={{ gap: 10, marginTop: 8 }}>
            <Field label="适用发布位置">
              <select value={cfg.applyToTargets} onChange={e => patch({ applyToTargets: e.target.value })}>
                <option value="all">专页主页 + 小组帖（全部）</option>
                <option value="page_only">仅专页主页（含 Reels）</option>
                <option value="group_only">仅小组帖</option>
              </select>
            </Field>
            {pages.length > 0 && (
              <Field label={`适用专页（${cfg.applyToPages.length ? `已选 ${cfg.applyToPages.length} 个` : '默认全部专页'}）`}>
                <div className="ae-chip-wrap">
                  <button
                    type="button"
                    className={`ae-chip ${cfg.applyToPages.length === 0 ? 'on' : ''}`}
                    onClick={() => patch({ applyToPages: [] })}
                  >全部专页</button>
                  {pages.slice(0, 24).map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className={`ae-chip ${cfg.applyToPages.includes(p.id) ? 'on' : ''}`}
                      onClick={() => toggleScopePage(p.id)}
                    >{p.name}</button>
                  ))}
                </div>
              </Field>
            )}
          </div>
        </div>
      )}

      {/* 1. 先密后疏随机改帖路线生成器 + 手动微调 + 紧跟其下的改帖路线预览 */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>① 随机改帖路线（前期频繁、后期逐步拉长间隔，支持自由修改）</strong>
          <Badge tone="blue">当前路线共 {cfg.offsetsMinutes.length} 次</Badge>
        </div>

        <div className="ae-route-builder">
          <div className="row wrap" style={{ gap: 10, alignItems: 'flex-end' }}>
            <Field label="改帖次数（最多 60 次，点选或自填后自动生成路线）">
              <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
                {QUICK_ROUTE_ROUNDS.map(n => (
                  <button
                    key={n}
                    type="button"
                    className={`ae-chip ${cfg.offsetsMinutes.length === n ? 'on' : ''}`}
                    onClick={() => applyRoutePreset({ rounds: n })}
                  >{n} 次</button>
                ))}
                <input
                  type="number"
                  min={1}
                  max={60}
                  style={{ width: 68 }}
                  aria-label="自定义改帖次数"
                  value={cfg.routeRounds || cfg.offsetsMinutes.length}
                  onChange={e => applyRoutePreset({ rounds: Math.max(1, Math.min(60, Number(e.target.value) || 10)) })}
                />
                <small className="muted">次</small>
              </div>
            </Field>
            <Field label="路线模式（节奏分布）">
              <select
                aria-label="改帖路线模式"
                value={SELECTABLE_ROUTE_MODES.includes(cfg.routePace) ? cfg.routePace : 'balanced'}
                onChange={e => applyRoutePreset({ pace: e.target.value })}
              >
                {SELECTABLE_ROUTE_MODES.map(k => (
                  <option key={k} value={k}>{ROUTE_PACES[k]?.label || k}</option>
                ))}
              </select>
            </Field>
            <Field label="总跨度（自填数字 + 选单位）">
              <div className="row nowrap" style={{ gap: 6, alignItems: 'center' }}>
                <input
                  type="number"
                  min={1}
                  max={43200}
                  style={{ width: 76 }}
                  aria-label="总跨度数值"
                  value={spanVal}
                  onChange={e => applySpanInput(e.target.value, spanUnit)}
                />
                <select
                  style={{ width: 92 }}
                  aria-label="总跨度单位"
                  value={spanUnit}
                  onChange={e => applySpanInput(spanVal, e.target.value)}
                >
                  <option value="min">分钟内</option>
                  <option value="hour">小时内</option>
                  <option value="day">天内</option>
                </select>
              </div>
            </Field>
            <Button variant="small primary" icon="spark" onClick={() => applyRoutePreset({})}>
              🎲 重新随机生成路线
            </Button>
          </div>

          {/* V8.1.83: 每条帖文独立随机浮动次数与时间，避免全部专页发帖走同一套机械路线 */}
          <div className="ae-perpost-bar">
            <label className="check">
              <input
                type="checkbox"
                checked={cfg.perPostRandomize !== false}
                disabled={hasCustomEditedSteps}
                onChange={e => patch({ perPostRandomize: e.target.checked })}
              />
              <span><strong>🎲 每条帖文独立随机上下浮动次数与时间</strong></span>
            </label>
            <small className="muted">次数上下浮动 ±</small>
            <input
              type="number"
              min={0}
              max={50}
              style={{ width: 58 }}
              aria-label="每条帖文次数浮动百分比"
              disabled={cfg.perPostRandomize === false || hasCustomEditedSteps}
              value={cfg.roundsJitterPct ?? 20}
              onChange={e => patch({ roundsJitterPct: Math.max(0, Math.min(50, Number(e.target.value) || 0)) })}
            />
            <small className="muted">%（例：设 30 次时每条帖文随机 24~36 次，且各自独立生成随机时间点）</small>
            {hasCustomEditedSteps && (
              <>
                <Badge tone="green">已启用手动编辑路线（排程按下方编辑结果执行）</Badge>
                <Button variant="small ghost" onClick={() => patch({ customRouteSteps: [] })}>清除手动编辑恢复自动浮动</Button>
              </>
            )}
          </div>

          <div className="ae-route-timeline">
            {cfg.offsetsMinutes.map((m, idx) => (
              <div key={`${m}-${idx}`} className="ae-route-node">
                <span className="ae-route-idx">第 {idx + 1} 次</span>
                <strong>{formatOffsetLabel(m)}</strong>
                {cfg.offsetsMinutes.length > 1 && (
                  <button
                    type="button"
                    className="ae-route-del"
                    title="移除该时间点"
                    onClick={() => toggleOffset(m)}
                  >×</button>
                )}
              </div>
            ))}
          </div>
        </div>

        <details className="ae-route-custom">
          <summary>手动点选或添加自定义时间点</summary>
          <div className="stack" style={{ gap: 8, marginTop: 8 }}>
            <div className="ae-chip-wrap">
              {PRESET_OFFSETS_MINUTES.map(m => (
                <button
                  key={m}
                  type="button"
                  className={`ae-chip ${cfg.offsetsMinutes.includes(m) ? 'on' : ''}`}
                  onClick={() => toggleOffset(m)}
                >
                  {cfg.offsetsMinutes.includes(m) ? '✓ ' : ''}{formatOffsetLabel(m)}
                </button>
              ))}
            </div>
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <small className="muted">自定义时间点：</small>
              <input
                type="number"
                min={1}
                max={720}
                style={{ width: 84 }}
                value={customVal}
                onChange={e => setCustomVal(e.target.value)}
              />
              <select style={{ width: 96 }} value={customUnit} onChange={e => setCustomUnit(e.target.value)}>
                <option value="min">分钟后</option>
                <option value="hour">小时后</option>
              </select>
              <Button variant="small" icon="plus" onClick={addCustomOffset}>添加时间点</Button>
            </div>
          </div>
        </details>

        {/* V8.1.81 / V8.1.83: 紧跟「手动点选或添加自定义时间点」下方直接展示改帖路线预览，支持逐轮手动编辑并按编辑结果执行 */}
        <div className="ae-preview-box ae-route-preview">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 13 }}>🗺️ 改帖路线预览（共 {cfg.offsetsMinutes.length} 轮{cfg.promoCtaText.trim() ? ' + 达标挂引导语' : ''}）</strong>
            <input
              style={{ flex: '1 1 200px' }}
              value={sampleCaption}
              onChange={e => setSampleCaption(e.target.value)}
              placeholder="留空 = 模拟空白帖（文案+表情）；填文字 = 模拟已有正文（保留原文+表情）"
            />
            <Button variant="small" icon="spark" onClick={() => { setPreviewOpen(true); setPreviewSeed(s => s + 1); }}>
              刷新预览
            </Button>
            <Button variant="small ghost" onClick={() => setPreviewOpen(v => !v)}>
              {previewOpen ? '收起预览' : '展开预览'}
            </Button>
          </div>
          {previewOpen && (
            <div className="ae-preview-list ae-preview-scroll">
              {routePreviewSteps.map((st, idx) => {
                const isNormalRound = !st.isThresholdDemo && !st.isPostThresholdEmojiDemo;
                const isEditingThis = isNormalRound && editingStepIdx === idx;
                return (
                  <div key={st.round} className={`ae-preview-step ${st.reachedThreshold ? 'hit' : ''}`}>
                    <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                      <Badge tone={st.reachedThreshold ? 'green' : st.isCustomEdited ? 'green' : st.action === 'caption_emoji_combo' ? 'purple' : 'blue'}>
                        {st.isPostThresholdEmojiDemo
                          ? '达标后继续微调表情'
                          : st.isThresholdDemo
                            ? '🚀 达标自动加引导语'
                            : `第 ${st.round}/${cfg.offsetsMinutes.length} 次 · ${formatOffsetLabel(st.offsetMinutes || cfg.offsetsMinutes[idx] || 60)}`}
                      </Badge>
                      {st.isCustomEdited && <Badge tone="blue">✏️ 已手动编辑</Badge>}
                      <small className="muted">{st.summary}</small>
                      <span className="spacer" />
                      {isNormalRound && (
                        <Button
                          variant="small ghost"
                          icon="edit"
                          onClick={() => (isEditingThis ? setEditingStepIdx(-1) : startEditPreviewStep(idx, st))}
                        >
                          {isEditingThis ? '收起编辑' : '编辑'}
                        </Button>
                      )}
                    </div>
                    {!isEditingThis && <div className="ae-preview-caption">{st.nextCaption}</div>}
                    {!isEditingThis && st.captionZh && (
                      <div className="ae-preview-zh">
                        <span>中文对照</span>
                        <div>{st.captionZh}</div>
                      </div>
                    )}
                    {isEditingThis && (
                      <div className="ae-step-editor">
                        {st.captionZh && (
                          <div className="ae-preview-zh">
                            <span>中文对照</span>
                            <div>{st.captionZh}</div>
                          </div>
                        )}
                        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                          <small className="muted">执行时间：</small>
                          <input
                            type="number"
                            min={1}
                            max={43200}
                            style={{ width: 76 }}
                            aria-label="编辑本轮时间数值"
                            value={stepEditVal}
                            onChange={e => setStepEditVal(e.target.value)}
                          />
                          <select style={{ width: 92 }} aria-label="编辑本轮时间单位" value={stepEditUnit} onChange={e => setStepEditUnit(e.target.value)}>
                            <option value="min">分钟后</option>
                            <option value="hour">小时后</option>
                            <option value="day">天后</option>
                          </select>
                          <small className="muted">（保存后排程将严格按你编辑的时间与文案改帖）</small>
                        </div>
                        <textarea
                          rows={2}
                          value={stepEditCaption}
                          onChange={e => setStepEditCaption(e.target.value)}
                          placeholder="输入本轮要改成的精确文案（留空表示只锁定时间，文案仍自动随机生成）"
                        />
                        <div className="row wrap" style={{ gap: 6 }}>
                          <Button variant="small primary" icon="check" onClick={() => saveEditPreviewStep(idx)}>保存本轮</Button>
                          <Button variant="small ghost" onClick={() => setEditingStepIdx(-1)}>取消</Button>
                          {st.isCustomEdited && (
                            <Button variant="small ghost" onClick={() => resetOnePreviewStep(idx)}>恢复随机</Button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 2. 改前采数判定（全局生效）：距离上次改帖时间窗口内增长达标只推迟绝不跳过 + 点赞/互动达标自动加引导语 */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>② 改前采数判定（增长好先推迟 · 达标自动加引导语）</strong>
          <Badge tone="green">🌍 全局生效 · 只推迟不跳过</Badge>
        </div>

        <div className="ae-defer-box">
          <label className="check">
            <input
              type="checkbox"
              checked={cfg.deferOnGrowthEnabled === true}
              onChange={e => patch({ deferOnGrowthEnabled: e.target.checked })}
            />
            <span><strong>⏩ 增长良好先不改，自动往后推迟（绝不跳过）</strong></span>
          </label>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center', marginTop: 8 }}>
            <small className="muted">距离上次改帖</small>
            <input
              type="number"
              min={1}
              max={10080}
              style={{ width: 72 }}
              aria-label="距离上次改帖时间窗口（分钟）"
              value={cfg.deferWindowMinutes ?? 60}
              onChange={e => patch({ deferWindowMinutes: Math.max(1, Math.min(10080, Number(e.target.value) || 60)) })}
            />
            <small className="muted">分钟内，新增</small>
            <select
              style={{ width: 96 }}
              value={cfg.deferGrowthMetric || 'likes'}
              onChange={e => patch({ deferGrowthMetric: e.target.value })}
            >
              {Object.entries(THRESHOLD_METRICS).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
            <small className="muted">≥</small>
            <input
              type="number"
              min={1}
              max={100000000}
              style={{ width: 80 }}
              aria-label="增长推迟阈值"
              value={cfg.deferGrowthDelta ?? 20}
              onChange={e => patch({ deferGrowthDelta: Math.max(1, Number(e.target.value) || 20) })}
            />
            <small className="muted">→ 本次先不改，往后推迟</small>
            <input
              type="number"
              min={5}
              max={10080}
              style={{ width: 76 }}
              aria-label="推迟时长（分钟）"
              value={cfg.deferDelayMinutes ?? 60}
              onChange={e => patch({ deferDelayMinutes: Math.max(5, Math.min(10080, Number(e.target.value) || 60)) })}
            />
            <small className="muted">分钟</small>
          </div>
          <small className="muted" style={{ display: 'block', marginTop: 6 }}>
            全局生效：此处设置的增长推迟时长、达标阈值与引导语保存后会同步应用到所有待改与新排程帖文；跑量快的帖文只会按你设定的时间往后推迟并顺延后续轮次，绝不直接跳过；总数据达下方引导语阈值时优先挂带链接引导语。
          </small>
        </div>

        <div className="ae-promo-box" style={{ background: '#f8fafc', borderColor: '#cbd5e1' }}>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong>⏰ 按本机时间执行（离线/关机过期跳过）：</strong>
            <small className="muted">本机离线错过计划时间超过</small>
            <input
              type="number"
              min={0}
              max={1440}
              style={{ width: 76 }}
              aria-label="离线错过自动跳过分钟数"
              value={cfg.overdueSkipMinutes ?? 15}
              onChange={e => {
                const raw = Number(e.target.value);
                const val = !Number.isFinite(raw) ? 15 : (raw <= 0 ? 0 : Math.min(1440, Math.round(raw)));
                patch({ overdueSkipMinutes: val });
              }}
            />
            <small className="muted">分钟自动跳过该轮，不扎堆补改（填 0 表示开机后仍补改）</small>
          </div>
          <small className="muted" style={{ display: 'block', marginTop: 4 }}>
            每轮排程都会直接记录本机绝对时间：开机在时间点内照常执行，关机错过的过期轮次自动标记「离线错过已跳过」，绝不连发扎堆改帖。
          </small>
        </div>

        <div className="ae-promo-box">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong>🚀 达标自动加引导语：</strong>
            <small className="muted">当总</small>
            <select
              style={{ width: 100 }}
              value={cfg.thresholdMetric}
              onChange={e => patch({ thresholdMetric: e.target.value })}
            >
              {Object.entries(THRESHOLD_METRICS).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
            <small className="muted">达到</small>
            <input
              type="number"
              min={1}
              max={1000000000}
              style={{ width: 108 }}
              aria-label="引导语达标数值"
              value={cfg.thresholdValue}
              onChange={e => patch({ thresholdValue: Math.max(0, Number(e.target.value) || 0) })}
            />
            <small className="muted">时，自动追加下方我指定的引导语</small>
          </div>
          <textarea
            rows={3}
            style={{ marginTop: 8 }}
            value={cfg.promoCtaText}
            onChange={e => patch({ promoCtaText: e.target.value })}
            placeholder="输入达标后自动追加的带链接引导语，例如：👉 更多精彩与完整链接请点击：https://example.com/..."
          />
          <label className="check" style={{ marginTop: 8 }}>
            <input
              type="checkbox"
              checked={cfg.stopAfterThreshold !== true}
              onChange={e => patch({ stopAfterThreshold: !e.target.checked })}
            />
            <small>达标加上引导语后，后续轮次继续追加/微调表情符号（保留正文与引导语）</small>
          </label>
        </div>
      </div>

      {/* 3. 文案池表格（文案 + 符号组合；支持中文对照，不发到 FB，路线预览与手动改帖推荐里同步显示） */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>③ 随机改帖文案库（无正文抽文案+表情；已有正文保留正文只追加表情）</strong>
          <Badge tone="blue">已启用 {enabledCaptionCount} / {(cfg.captionTable || []).length} 条文案</Badge>
        </div>

        <div className="row wrap" style={{ gap: 8 }}>
          <input
            style={{ flex: '1.2 1 220px' }}
            value={captionInput}
            onChange={e => setCaptionInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && captionInput.trim()) { e.preventDefault(); addCaptionsToTable(captionInput, false); } }}
            placeholder="输入一条改帖文案（外文/发布正文，按回车快速添加）"
          />
          <input
            style={{ flex: '1 1 190px' }}
            value={captionZh}
            onChange={e => setCaptionZh(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && captionInput.trim()) { e.preventDefault(); addCaptionsToTable(captionInput, false); } }}
            placeholder="中文对照（选填，不发到 FB，路线预览与手动推荐可见）"
          />
          <input
            style={{ width: 120 }}
            value={captionLabel}
            onChange={e => setCaptionLabel(e.target.value)}
            placeholder="分类/备注（选填）"
          />
          <Button variant="small primary" icon="plus" disabled={!captionInput.trim()} onClick={() => addCaptionsToTable(captionInput, false)}>
            添加到文案表
          </Button>
        </div>

        <details className="ae-route-custom">
          <summary>需要一次粘贴多条文案？点这里批量导入（每行一条，支持「外文 || 中文对照」或表格两列粘贴）</summary>
          <div className="row wrap" style={{ gap: 8, marginTop: 8, alignItems: 'flex-start' }}>
            <textarea
              rows={3}
              style={{ flex: '1 1 280px' }}
              value={batchCaptionText}
              onChange={e => setBatchCaptionText(e.target.value)}
              placeholder={'每行一条备选文案，可选用 || 或表格 Tab 附带中文对照，例如：\nMay peace be with you today || 愿今日平安常伴你左右\nComment Amen if you agree || 认同请留言阿门'}
            />
            <Button variant="small primary" icon="plus" disabled={!batchCaptionText.trim()} onClick={() => addCaptionsToTable(batchCaptionText, true)}>
              批量导入文案
            </Button>
          </div>
        </details>

        {(cfg.captionTable || []).length > 0 && (
          <div className="ae-emoji-table-wrap">
            <table className="data-table ae-emoji-table">
              <thead>
                <tr>
                  <th>随机文案内容（外文/发布用）</th>
                  <th style={{ width: '32%' }}>中文对照（本地识别用，不发到 FB）</th>
                  <th style={{ width: 112 }}>备注 / 标签</th>
                  <th style={{ width: 86 }}>参与抽选</th>
                  <th style={{ width: 62, textAlign: 'right' }}>移除</th>
                </tr>
              </thead>
              <tbody>
                {(cfg.captionTable || []).map(row => (
                  <tr key={row.id} className={row.enabled === false ? 'ae-row-off' : ''}>
                    <td>
                      <input
                        className="ae-inline-input"
                        value={row.text || ''}
                        onChange={e => updateCaptionText(row.id, e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        className="ae-inline-input ae-zh-input"
                        value={row.zh || ''}
                        onChange={e => updateCaptionZh(row.id, e.target.value)}
                        placeholder="点此输入中文对照…"
                      />
                    </td>
                    <td>
                      <input
                        className="ae-inline-input"
                        value={row.label || ''}
                        onChange={e => updateCaptionLabel(row.id, e.target.value)}
                        placeholder="备注"
                      />
                    </td>
                    <td>
                      <label className="check">
                        <input type="checkbox" checked={row.enabled !== false} onChange={() => toggleCaptionRow(row.id)} />
                        <span>{row.enabled !== false ? '启用' : '停用'}</span>
                      </label>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <Button variant="small ghost" onClick={() => removeCaptionRow(row.id)}>删</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 4. 表情符号表格（达标前每次加减 3-5 个） */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>④ 表情符号池（每轮自动加减/追加表情）</strong>
          <Badge tone="purple">已启用 {enabledEmojiCount} / {cfg.emojiTable.length} 个表情</Badge>
          <span className="spacer" />
          <small className="muted">每轮加减个数：</small>
          <input
            type="number"
            min={1}
            max={15}
            style={{ width: 60 }}
            value={cfg.emojiMinCount}
            onChange={e => patch({ emojiMinCount: Number(e.target.value) || 3 })}
          />
          <small className="muted">~</small>
          <input
            type="number"
            min={1}
            max={15}
            style={{ width: 60 }}
            value={cfg.emojiMaxCount}
            onChange={e => patch({ emojiMaxCount: Number(e.target.value) || 5 })}
          />
          <small className="muted">个</small>
        </div>

        <div className="row wrap" style={{ gap: 8 }}>
          <input
            style={{ flex: '1 1 220px' }}
            value={emojiInput}
            onChange={e => setEmojiInput(e.target.value)}
            placeholder="粘贴或输入表情（支持一次粘贴多个，如 ✨🔥❤️🙏🌟）"
          />
          <input
            style={{ width: 150 }}
            value={emojiLabel}
            onChange={e => setEmojiLabel(e.target.value)}
            placeholder="分类/备注（选填）"
          />
          <Button variant="small primary" icon="plus" disabled={!emojiInput.trim()} onClick={addEmojisToTable}>添加到表情表</Button>
          <Button variant="small ghost" onClick={() => patch({ emojiTable: DEFAULT_EMOJI_TABLE.map(x => ({ ...x })) })}>恢复默认表情表</Button>
        </div>

        <div className="ae-emoji-table-wrap">
          <table className="data-table ae-emoji-table">
            <thead>
              <tr>
                <th style={{ width: 72 }}>表情</th>
                <th>说明 / 标签</th>
                <th style={{ width: 90 }}>参与抽选</th>
                <th style={{ width: 74, textAlign: 'right' }}>移除</th>
              </tr>
            </thead>
            <tbody>
              {cfg.emojiTable.map(row => (
                <tr key={row.id} className={row.enabled === false ? 'ae-row-off' : ''}>
                  <td className="ae-emoji-glyph">{row.emoji}</td>
                  <td>
                    <input
                      className="ae-inline-input"
                      value={row.label || ''}
                      onChange={e => updateEmojiLabel(row.id, e.target.value)}
                      placeholder="填写用途备注"
                    />
                  </td>
                  <td>
                    <label className="check">
                      <input type="checkbox" checked={row.enabled !== false} onChange={() => toggleEmojiRow(row.id)} />
                      <span>{row.enabled !== false ? '启用' : '停用'}</span>
                    </label>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <Button variant="small ghost" disabled={cfg.emojiTable.length <= 1} onClick={() => removeEmojiRow(row.id)}>删</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function AutoEditConsoleCard({ selectedRecords = [], onOpenOverview = null }) {
  const { state, run, perform, notify } = useMuse();
  const editPostSilent = state.settings?.editPostSilent === true;
  const savedConfig = useMemo(() => normalizeAutoEditConfig(state.autoEditConfig), [state.autoEditConfig]);
  const savedSig = useMemo(() => JSON.stringify(savedConfig), [savedConfig]);
  const lastSavedSigRef = useRef(savedSig);
  const [draft, setDraft] = useState(savedConfig);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [baseTimeMode, setBaseTimeMode] = useState('now');

  // V8.1.79: 仅当数据库已保存的配置内容真正发生变化时才同步 draft，
  // 彻底修复每隔几秒轮询刷新 state 时把用户刚选的「10 次路线」重置回旧「3 次」的问题！
  useEffect(() => {
    if (savedSig !== lastSavedSigRef.current) {
      lastSavedSigRef.current = savedSig;
      setDraft(savedConfig);
    }
  }, [savedSig, savedConfig]);

  const dirty = JSON.stringify(draft) !== savedSig;

  async function handleSaveRule() {
    setSaving(true);
    try {
      await perform('post-edits:auto-config:save', draft);
      notify(draft.enabled ? '已保存并启用随机/自动改帖规则，新发布的帖文将自动按路线排程。' : '已保存随机/自动改帖规则与素材表。');
    } catch (e) {
      notify(e.message || '保存规则失败', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleApplyToSelected() {
    if (!selectedRecords.length) {
      notify('请先在下方列表勾选要启动随机改帖的帖文记录。', 'warn');
      return;
    }
    setScheduling(true);
    try {
      const res = await perform('post-edits:auto-schedule', {
        recordIds: selectedRecords.map(r => r.id),
        configOverride: draft,
        baseTimeMode,
        skipPastOffsets: baseTimeMode === 'publish',
      });
      notify(`已为 ${selectedRecords.length} 条帖文启动 ${res?.created || 0} 轮先密后疏随机改帖计划${res?.skipped ? `（跳过 ${res.skipped} 轮）` : ''}。`);
    } catch (e) {
      notify(e.message || '启动随机改帖计划失败', 'error');
    } finally {
      setScheduling(false);
    }
  }

  const metricLabel = THRESHOLD_METRICS[draft.thresholdMetric] || '观看量';
  const enabledEmojis = draft.emojiTable.filter(x => x.enabled !== false).length;
  const enabledCaptions = (draft.captionTable || []).filter(x => x.enabled !== false).length;

  return (
    <section className="collection-console ae-console">
      <div className="row wrap" style={{ gap: 12, alignItems: 'center' }}>
        <span className="ae-console-icon"><Icon name="spark" size={24} /></span>
        <div className="stack" style={{ gap: 3, flex: '1 1 320px' }}>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 15 }}>随机改帖 & 自动改帖中心（多模式路线 + 随机浮动 + 达标挂链接）</strong>
            <Badge tone={savedConfig.enabled ? 'green' : ''}>{savedConfig.enabled ? '新帖自动生效中' : '按需点击启动'}</Badge>
            <Badge tone="green">⚡ 纯本地内置全界面引擎（14+语言 · 多路由兜底）</Badge>
          </div>
          <small className="muted">
            路线：{draft.offsetsMinutes.length} 次（{draft.offsetsMinutes.slice(0, 5).map(formatOffsetLabel).join(' → ')}{draft.offsetsMinutes.length > 5 ? ' …' : ''}） · 文案表 {enabledCaptions} 条 + 表情表 {enabledEmojis} 个 · 达 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} {draft.promoCtaText.trim() ? '挂带链接引导语' : '（未填引导语）'}
          </small>
        </div>
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <label className={`eo-silent-pill ${editPostSilent ? 'on' : ''}`} title="仅控制改帖时是否静默不弹窗口，完全不影响采集与发帖">
            <input
              type="checkbox"
              checked={editPostSilent}
              onChange={e => run('settings:save', { patch: { editPostSilent: e.target.checked } }, e.target.checked ? '已开启静默改帖：仅改帖时不弹浏览器窗口（不影响发帖和采集）' : '已关闭静默改帖：改帖时正常显示浏览器窗口')}
            />
            <span>🔇 静默改帖</span>
          </label>
          {selectedRecords.length > 0 && (
            <Button variant="small primary" icon="spark" disabled={scheduling} onClick={handleApplyToSelected}>
              {scheduling ? '排程中…' : `给已选 ${selectedRecords.length} 条启动随机改帖`}
            </Button>
          )}
          <Button variant="small" icon={open ? 'chevron' : 'settings'} onClick={() => setOpen(v => !v)}>
            {open ? '收起配置面板' : '配置路线 / 文案表 / 表情表'}
          </Button>
        </div>
      </div>

      {open && (
        <div className="ae-panel-body">
          <AutoEditRuleEditor
            config={draft}
            onChange={setDraft}
            pages={state.pages || []}
            showGlobalScope
          />
          <div className="row wrap ae-panel-footer">
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <small className="muted">套用给旧帖时的计时起点：</small>
              <select style={{ width: 170 }} value={baseTimeMode} onChange={e => setBaseTimeMode(e.target.value)}>
                <option value="now">从现在起算（推荐）</option>
                <option value="publish">从原发帖时间起算</option>
              </select>
              {selectedRecords.length > 0 && (
                <Button variant="small" icon="spark" disabled={scheduling} onClick={handleApplyToSelected}>
                  {scheduling ? '排程中…' : `给已勾选 ${selectedRecords.length} 条启动路线`}
                </Button>
              )}
            </div>
            <span className="spacer" />
            {dirty && <small className="muted">有未保存的规则修改</small>}
            <Button variant="primary" icon="check" disabled={saving} onClick={handleSaveRule}>
              {saving ? '保存中…' : '保存路线与文案/表情表'}
            </Button>
          </div>
          <Note>
            工作原理：到点自动打开帖文先采集实时数据；若开启「增长推迟」且距上次改帖/检查增量达标，本次先不改并自动往后推迟设定时长；若总数据达到 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} 则自动加上你的带链接引导语；其余情况按路线自动执行文案/表情改帖。
          </Note>
        </div>
      )}
    </section>
  );
}
