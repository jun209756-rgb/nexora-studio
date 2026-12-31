import React, { useEffect, useMemo, useState } from 'react';
import { useMuse, Button, Badge, Field, Note, Icon } from './ui.jsx';
import {
  THRESHOLD_METRICS,
  PROMO_POSITIONS,
  PRESET_OFFSETS_MINUTES,
  DEFAULT_EMOJI_TABLE,
  parseEmojiPaste,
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
}) {
  const cfg = useMemo(() => normalizeAutoEditConfig(config), [config]);
  const [customVal, setCustomVal] = useState('4');
  const [customUnit, setCustomUnit] = useState('hour'); // 'min' | 'hour'
  const [emojiInput, setEmojiInput] = useState('');
  const [emojiLabel, setEmojiLabel] = useState('');
  const [previewSteps, setPreviewSteps] = useState(null);
  const [sampleCaption, setSampleCaption] = useState('今天分享一段暖心内容，祝大家平安顺遂');

  const patch = next => onChange(normalizeAutoEditConfig({ ...cfg, ...next }));

  function toggleOffset(min) {
    const exists = cfg.offsetsMinutes.includes(min);
    if (exists && cfg.offsetsMinutes.length === 1) return; // 至少保留 1 个时间点
    const next = exists
      ? cfg.offsetsMinutes.filter(x => x !== min)
      : [...cfg.offsetsMinutes, min].sort((a, b) => a - b);
    patch({ offsetsMinutes: next });
  }

  function addCustomOffset() {
    const n = Number(customVal);
    if (!Number.isFinite(n) || n <= 0) return;
    const mins = Math.round(customUnit === 'hour' ? n * 60 : n);
    if (mins < 1 || mins > 43200) return;
    patch({ offsetsMinutes: [...new Set([...cfg.offsetsMinutes, mins])].sort((a, b) => a - b) });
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
              <span><strong>新发帖成功后自动按此规则安排多轮改帖</strong></span>
              <small>发帖拿到真实链接并通过发布后检查后，软件自动按下方多选时间点创建定时改帖队列。</small>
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

      {/* 1. 多选发帖后多久改帖 */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>① 发帖后多久自动改帖（支持多选多个时间点，按序改多次）</strong>
          <Badge tone="blue">已选 {cfg.offsetsMinutes.length} 轮</Badge>
        </div>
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
          {cfg.offsetsMinutes.filter(m => !PRESET_OFFSETS_MINUTES.includes(m)).map(m => (
            <button
              key={m}
              type="button"
              className="ae-chip on"
              title="点击移除这个自定义时间点"
              onClick={() => toggleOffset(m)}
            >
              ✓ {formatOffsetLabel(m)} ×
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
          <small className="muted">执行顺序：{cfg.offsetsMinutes.map(formatOffsetLabel).join(' → ')}</small>
        </div>
      </div>

      {/* 2. 达标阈值 + 用户提供的带链接引导语 */}
      <div className="ae-section">
        <strong>② 达标阈值与带链接引导语（到时间点先采集当前真实数据再决定动作）</strong>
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
          hint="由你填写带链接的转化/引流引导语；未达到阈值前绝不提前放链接，只执行下方的表情符号加减。"
        >
          <textarea
            rows={3}
            value={cfg.promoCtaText}
            onChange={e => patch({ promoCtaText: e.target.value })}
            placeholder="例如：👉 完整高清版与更多精彩请点击：https://example.com/..."
          />
        </Field>
        <label className="check">
          <input
            type="checkbox"
            checked={cfg.stopAfterThreshold !== false}
            onChange={e => patch({ stopAfterThreshold: e.target.checked })}
          />
          <span><strong>达标并成功加上带链接引导语后，自动停止该帖文后续剩余的自动改帖轮次</strong></span>
        </label>
      </div>

      {/* 3. 表情符号表格（达标前每次加减 3-5 个） */}
      <div className="ae-section">
        <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <strong>③ 表情符号池表格（达标前每轮自动加减表情）</strong>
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

        {/* 一键模拟预览 */}
        <div className="ae-preview-box">
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <input
              style={{ flex: '1 1 220px' }}
              value={sampleCaption}
              onChange={e => setSampleCaption(e.target.value)}
              placeholder="输入一条示例原正文预览改帖效果…"
            />
            <Button
              variant="small"
              icon="spark"
              onClick={() => setPreviewSteps(previewAutoEditSequence({ rule: cfg, sampleCaption, rounds: Math.min(3, cfg.offsetsMinutes.length) }))}
            >
              模拟预览多轮改帖效果
            </Button>
            {previewSteps && <Button variant="small ghost" onClick={() => setPreviewSteps(null)}>收起预览</Button>}
          </div>
          {previewSteps && (
            <div className="ae-preview-list">
              {previewSteps.map(st => (
                <div key={st.round} className={`ae-preview-step ${st.reachedThreshold ? 'hit' : ''}`}>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <Badge tone={st.reachedThreshold ? 'green' : 'blue'}>
                      {st.isThresholdDemo ? '达标演示轮' : `第 ${st.round} 轮（${formatOffsetLabel(cfg.offsetsMinutes[st.round - 1] || 60)}）`}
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
  const [draft, setDraft] = useState(savedConfig);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [baseTimeMode, setBaseTimeMode] = useState('now'); // 'now' | 'publish'

  useEffect(() => {
    setDraft(savedConfig);
  }, [savedConfig]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(savedConfig);

  async function handleSaveRule() {
    setSaving(true);
    try {
      await perform('post-edits:auto-config:save', draft);
      notify(draft.enabled ? '已保存并启用自动改帖规则，新发布的帖文将自动安排多轮改帖。' : '已保存自动改帖规则草稿。');
    } catch (e) {
      notify(e.message || '保存自动改帖规则失败', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleApplyToSelected() {
    if (!selectedRecords.length) {
      notify('请先在下方列表勾选要套用自动改帖计划的帖文记录。', 'warn');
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
      notify(`已为 ${selectedRecords.length} 条帖文安排 ${res?.created || 0} 轮自动改帖计划${res?.skipped ? `（跳过 ${res.skipped} 轮已过期或重复）` : ''}。`);
    } catch (e) {
      notify(e.message || '安排自动改帖计划失败', 'error');
    } finally {
      setScheduling(false);
    }
  }

  const metricLabel = THRESHOLD_METRICS[draft.thresholdMetric] || '观看量';
  const enabledEmojis = draft.emojiTable.filter(x => x.enabled !== false).length;

  return (
    <section className="collection-console ae-console">
      <div className="row wrap" style={{ gap: 12, alignItems: 'center' }}>
        <span className="ae-console-icon"><Icon name="spark" size={24} /></span>
        <div className="stack" style={{ gap: 3, flex: '1 1 320px' }}>
          <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 15 }}>自动改帖策略（多轮定时表情微调 + 达标挂带链接引导语）</strong>
            <Badge tone={savedConfig.enabled ? 'green' : ''}>{savedConfig.enabled ? '新帖自动生效中' : '未自动套用新帖'}</Badge>
          </div>
          <small className="muted">
            时间点：{draft.offsetsMinutes.map(formatOffsetLabel).join(' / ')} · 达标前每轮加减 {draft.emojiMinCount}–{draft.emojiMaxCount} 个表情（表情表 {enabledEmojis} 个） · 达到 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} {draft.promoCtaText.trim() ? '自动追加带链接引导语' : '（未填引导语）'}
          </small>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {selectedRecords.length > 0 && (
            <Button variant="small primary" icon="calendar" disabled={scheduling} onClick={handleApplyToSelected}>
              {scheduling ? '排程中…' : `给已选 ${selectedRecords.length} 条套用自动改帖`}
            </Button>
          )}
          <Button variant="small" icon={open ? 'chevron' : 'settings'} onClick={() => setOpen(v => !v)}>
            {open ? '收起策略面板' : '配置自动改帖 & 表情表'}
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
              <small className="muted">给下方已选旧帖套用时的计时起点：</small>
              <select style={{ width: 170 }} value={baseTimeMode} onChange={e => setBaseTimeMode(e.target.value)}>
                <option value="now">从现在起算（推荐）</option>
                <option value="publish">从原发帖时间起算</option>
              </select>
              {selectedRecords.length > 0 && (
                <Button variant="small" icon="calendar" disabled={scheduling} onClick={handleApplyToSelected}>
                  {scheduling ? '排程中…' : `给已勾选 ${selectedRecords.length} 条安排计划`}
                </Button>
              )}
            </div>
            <span className="spacer" />
            {dirty && <small className="muted">有未保存的规则修改</small>}
            <Button variant="primary" icon="check" disabled={saving} onClick={handleSaveRule}>
              {saving ? '保存中…' : '保存自动改帖规则'}
            </Button>
          </div>
          <Note>
            工作原理：每个时间点到期后，软件会自动打开帖文并先现场读取最新的「{metricLabel} / 点赞 / 评论 / 分享」；未达 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel} 时，从上方表情表自动加减 {draft.emojiMinCount}–{draft.emojiMaxCount} 个表情保持活跃；一旦达到 {Number(draft.thresholdValue || 0).toLocaleString('zh-CN')} {metricLabel}，立刻自动加上你提供的带链接引导语{draft.stopAfterThreshold !== false ? '并自动停止后续轮次' : ''}。
          </Note>
        </div>
      )}
    </section>
  );
}
