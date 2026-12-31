import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMuse, Button, Badge, Field, Note, Icon } from './ui.jsx';
import {
  THRESHOLD_METRICS,
  PROMO_POSITIONS,
  ROUTE_PACES,
  CAPTION_STRATEGIES,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  parseEmojiPaste,
  parseCaptionLines,
  generateFrontLoadedRoute,
  normalizeAutoEditConfig,
  formatOffsetLabel,
  previewAutoEditSequence,
} from './auto-edit-rules.mjs';

export function AutoEditRuleEditor({
  config,
  onChange,
  pages = [],
  showGlobalScope = true,
  compact = false,
  initialSampleCaption = '',
}) {
  const cfg = useMemo(() => normalizeAutoEditConfig(config), [config]);
  const [customVal, setCustomVal] = useState('4');
  const [customUnit, setCustomUnit] = useState('hour'); // 'min' | 'hour'
  const [captionInput, setCaptionInput] = useState('');
  const [captionLabel, setCaptionLabel] = useState('');
  const [batchCaptionText, setBatchCaptionText] = useState('');
  const [emojiInput, setEmojiInput] = useState('');
  const [emojiLabel, setEmojiLabel] = useState('');
  const [previewSteps, setPreviewSteps] = useState(null);
  const [sampleCaption, setSampleCaption] = useState(initialSampleCaption);

  const patch = next => onChange(normalizeAutoEditConfig({ ...cfg, ...next }));

  function applyRoutePreset({ rounds = cfg.routeRounds, pace = cfg.routePace, totalHours = cfg.routeTotalHours } = {}) {
    const nextOffsets = generateFrontLoadedRoute({ rounds, pace, totalHours, jitter: true });
    patch({
      routeRounds: rounds,
      routePace: pace,
      routeTotalHours: totalHours,
      offsetsMinutes: nextOffsets,
    });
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
    const parsed = parseCaptionLines(rawSource);
    if (!parsed.length) return;
    const existingSet = new Set((cfg.captionTable || []).map(x => x.text));
    const additions = parsed
      .filter(txt => !existingSet.has(txt))
      .map((txt, idx) => ({
        id: `cap_u_${Date.now()}_${idx}`,
        text: txt,
        label: captionLabel.trim().slice(0, 32) || '随机文案',
        enabled: true,
      }));
    if (additions.length) {
      patch({ captionTable: [...(cfg.captionTable || []), ...additions] });
    }
    if (clearBatch) setBatchCaptionText('');
    else setCaptionInput('');
    setCaptionLabel('');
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

      {/* 1. 先密后疏随机改帖路线生成器 + 手动微调 */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>① 随机改帖路线（前期频繁、后期逐步拉长间隔，支持自由修改）</strong>
          <Badge tone="blue">当前路线共 {cfg.offsetsMinutes.length} 次</Badge>
        </div>

        <div className="ae-route-builder">
          <div className="row wrap" style={{ gap: 10, alignItems: 'flex-end' }}>
            <Field label="改帖次数">
              <div className="row wrap" style={{ gap: 6 }}>
                {[3, 5, 6, 8, 10].map(n => (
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
                  max={20}
                  style={{ width: 64 }}
                  value={cfg.routeRounds || cfg.offsetsMinutes.length}
                  onChange={e => applyRoutePreset({ rounds: Math.max(1, Math.min(20, Number(e.target.value) || 6)) })}
                />
              </div>
            </Field>
            <Field label="节奏曲线">
              <select
                value={cfg.routePace || 'balanced'}
                onChange={e => {
                  const nextPace = e.target.value;
                  applyRoutePreset({ pace: nextPace, totalHours: ROUTE_PACES[nextPace]?.defaultTotalHours || 24 });
                }}
              >
                {Object.entries(ROUTE_PACES).map(([k, v]) => (
                  <option key={k} value={k}>{v.label}</option>
                ))}
              </select>
            </Field>
            <Field label="总跨度（小时）">
              <select
                value={String(cfg.routeTotalHours || 24)}
                onChange={e => applyRoutePreset({ totalHours: Number(e.target.value) || 24 })}
              >
                {[6, 12, 18, 24, 36, 48, 72].map(h => (
                  <option key={h} value={String(h)}>{h} 小时内</option>
                ))}
              </select>
            </Field>
            <Button variant="small primary" icon="spark" onClick={() => applyRoutePreset({})}>
              🎲 重新随机生成路线
            </Button>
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
      </div>

      {/* 2. 文案池表格（文案 + 符号组合；如果原帖已有文案则保留正文仅追加符号） */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>② 随机改帖文案库（文案 + 表情符号组合）</strong>
          <Badge tone="blue">已启用 {enabledCaptionCount} / {(cfg.captionTable || []).length} 条文案</Badge>
          <span className="spacer" />
          <select
            style={{ maxWidth: 360 }}
            value={cfg.captionStrategy || 'smart'}
            onChange={e => patch({ captionStrategy: e.target.value })}
          >
            {Object.entries(CAPTION_STRATEGIES).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </div>

        <small className="muted">
          智能规则：若帖文当前没有正文（如空白 Reels 描述），每轮自动从下方文案库随机抽取一条文案 + 3–5 个表情符号组合；<strong>若帖文已经自带正文文案，则严格保留原正文，只在原正文上追加/微调表情符号</strong>。
        </small>

        <div className="row wrap" style={{ gap: 8 }}>
          <input
            style={{ flex: '1 1 260px' }}
            value={captionInput}
            onChange={e => setCaptionInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && captionInput.trim()) { e.preventDefault(); addCaptionsToTable(captionInput, false); } }}
            placeholder="输入一条改帖文案（像表情一样一行一条添加，按回车快速添加）"
          />
          <input
            style={{ width: 140 }}
            value={captionLabel}
            onChange={e => setCaptionLabel(e.target.value)}
            placeholder="分类/备注（选填）"
          />
          <Button variant="small primary" icon="plus" disabled={!captionInput.trim()} onClick={() => addCaptionsToTable(captionInput, false)}>
            添加到文案表
          </Button>
        </div>

        <details className="ae-route-custom">
          <summary>需要一次粘贴多条文案？点这里批量导入（每行一条）</summary>
          <div className="row wrap" style={{ gap: 8, marginTop: 8, alignItems: 'flex-start' }}>
            <textarea
              rows={3}
              style={{ flex: '1 1 280px' }}
              value={batchCaptionText}
              onChange={e => setBatchCaptionText(e.target.value)}
              placeholder={'每行一条备选文案，例如：\n愿今天的温暖与平安常伴你左右\n点击收藏这份好运，记得评论留言'}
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
                  <th>随机文案内容（可点击微调）</th>
                  <th style={{ width: 130 }}>备注 / 标签</th>
                  <th style={{ width: 90 }}>参与抽选</th>
                  <th style={{ width: 68, textAlign: 'right' }}>移除</th>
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

      {/* 3. 表情符号表格（达标前每次加减 3-5 个） */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>③ 表情符号池表格（达标前每轮自动加减/追加表情）</strong>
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

      {/* 4. 达标阈值 + 用户提供的带链接引导语 */}
      <div className="ae-section">
        <strong>④ 达标阈值与带链接引导语（到时间点先采集真实数据再决定动作）</strong>
        <div className="ae-threshold-grid">
          <Field label="考核指标">
            <select value={cfg.thresholdMetric} onChange={e => patch({ thresholdMetric: e.target.value })}>
              {Object.entries(THRESHOLD_METRICS).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          </Field>
          <Field label="达到目标值（例如 10000）">
            <input
              type="number"
              min={1}
              max={1000000000}
              value={cfg.thresholdValue}
              onChange={e => patch({ thresholdValue: Math.max(0, Number(e.target.value) || 0) })}
            />
          </Field>
          <Field label="达标后文案拼接方式">
            <select value={cfg.promoCtaPosition} onChange={e => patch({ promoCtaPosition: e.target.value })}>
              {Object.entries(PROMO_POSITIONS).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          </Field>
        </div>
        <Field
          label={`达到 ${Number(cfg.thresholdValue || 0).toLocaleString('zh-CN')} ${THRESHOLD_METRICS[cfg.thresholdMetric] || '观看量'} 后，自动添加的带链接引导语`}
          hint="由你填写带链接的转化/引流引导语；未达到阈值前绝不提前放链接，只执行上方的文案+表情随机改帖。"
        >
          <textarea
            rows={3}
            value={cfg.promoCtaText}
            onChange={e => patch({ promoCtaText: e.target.value })}
            placeholder="例如：👉 完整高清版与更多精彩请点击：https://example.com/..."
          />
        </Field>
        {/* 🔥 爆款跑量保护：起量很快的帖文先不改 */}
        <div className="ae-hotguard-box">
          <label className="check">
            <input
              type="checkbox"
              checked={cfg.hotGuardEnabled === true}
              onChange={e => patch({ hotGuardEnabled: e.target.checked })}
            />
            <span><strong>🔥 爆款跑量保护（帖文跑得很快时暂不改帖，保护自然推荐流量）</strong></span>
          </label>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center', marginTop: 8 }}>
            <small className="muted">如果发布后</small>
            <input
              type="number"
              min={0.5}
              max={72}
              step={0.5}
              style={{ width: 68 }}
              value={cfg.hotGuardWindowHours ?? 1}
              onChange={e => patch({ hotGuardWindowHours: Math.max(0.25, Number(e.target.value) || 1) })}
            />
            <small className="muted">小时内，</small>
            <select
              style={{ width: 100 }}
              value={cfg.hotGuardMetric || 'likes'}
              onChange={e => patch({ hotGuardMetric: e.target.value })}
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
              style={{ width: 88 }}
              value={cfg.hotGuardThreshold ?? 50}
              onChange={e => patch({ hotGuardThreshold: Math.max(0, Number(e.target.value) || 0) })}
            />
            <small className="muted">→ 说明起量很快，本轮跳过先不改；未达到则按路线正常改帖。</small>
          </div>
          <label className="check" style={{ marginTop: 6 }}>
            <input
              type="checkbox"
              checked={cfg.hotGuardCheckRate !== false}
              onChange={e => patch({ hotGuardCheckRate: e.target.checked })}
            />
            <small className="muted">超过首窗口后，若近期每 {cfg.hotGuardWindowHours ?? 1} 小时新增仍 ≥ {cfg.hotGuardThreshold ?? 50} 也继续保护不改（注：一旦达到下方引流阈值仍会正常挂上带链接引导语）</small>
          </label>
        </div>

        <label className="check">
          <input
            type="checkbox"
            checked={cfg.stopAfterThreshold !== true}
            onChange={e => patch({ stopAfterThreshold: !e.target.checked })}
          />
          <span><strong>达标并加上带链接引导语后，后续轮次依然继续追加/微调表情符号改帖（保留正文与链接）</strong></span>
        </label>

        {/* 一键模拟预览（支持空正文 Reels 与已有正文对比测试） */}
        <div className="ae-preview-box">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <input
              style={{ flex: '1 1 220px' }}
              value={sampleCaption}
              onChange={e => setSampleCaption(e.target.value)}
              placeholder="留空 = 模拟空白 Reels（文案+符号组合）；填文字 = 模拟已有正文（保留原文+追加符号）"
            />
            <Button
              variant="small"
              icon="spark"
              onClick={() => setPreviewSteps(previewAutoEditSequence({ rule: cfg, sampleCaption, rounds: Math.min(4, cfg.offsetsMinutes.length) }))}
            >
              模拟预览整条改帖路线
            </Button>
            {previewSteps && <Button variant="small ghost" onClick={() => setPreviewSteps(null)}>收起预览</Button>}
          </div>
          {previewSteps && (
            <div className="ae-preview-list">
              {previewSteps.map(st => (
                <div key={st.round} className={`ae-preview-step ${st.reachedThreshold ? 'hit' : ''}`}>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Badge tone={st.reachedThreshold ? 'green' : st.action === 'caption_emoji_combo' ? 'purple' : 'blue'}>
                      {st.isPostThresholdEmojiDemo
                        ? '达标后续表情轮'
                        : st.isThresholdDemo
                          ? '达标挂链接轮'
                          : `第 ${st.round} 次（${formatOffsetLabel(cfg.offsetsMinutes[st.round - 1] || 60)}）`}
                    </Badge>
                    <small className="muted">{st.summary}</small>
                  </div>
                  <div className="ae-preview-caption">{st.nextCaption}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function AutoEditConsoleCard({ selectedRecords = [] }) {
  const { state, perform, notify } = useMuse();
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
            <strong style={{ fontSize: 15 }}>随机改帖 & 自动改帖中心（先密后疏路线 + 文案/表情组合 + 达标挂链接）</strong>
            <Badge tone={savedConfig.enabled ? 'green' : ''}>{savedConfig.enabled ? '新帖自动生效中' : '按需点击启动'}</Badge>
          </div>
          <small className="muted">
            路线：{draft.offsetsMinutes.length} 次（{draft.offsetsMinutes.slice(0, 5).map(formatOffsetLabel).join(' → ')}{draft.offsetsMinutes.length > 5 ? ' …' : ''}） · 文案表 {enabledCaptions} 条 + 表情表 {enabledEmojis} 个 · 达 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} {draft.promoCtaText.trim() ? '挂带链接引导语' : '（未填引导语）'}
          </small>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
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
            工作原理：每条帖文点击链接下方「随机改帖」或开启新帖自动生效后，软件按「先密后疏」路线到点打开帖文（支持普通帖、/post/edit/ 编辑 Reels、Meta Business Suite 与 Muse 多步自主操作）：先读实时「{metricLabel} / 互动」，若触发爆款跑量保护则先跳过不改；否则未达标时按「文案+表情组合 / 原正文追加表情」执行；达到 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} 自动追加带链接引导语{draft.stopAfterThreshold === true ? '并停止后续轮次' : '，且后续轮次依然可继续追加/微调表情'}。
          </Note>
        </div>
      )}
    </section>
  );
}
