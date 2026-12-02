// V8.1.5: 自定义 macOS 风格日期时间选择器，替代原生 datetime-local 弹出面板。
// API：<DateTimePicker value onChange timezone label? showShortcuts? allowClear? />
// - value：UTC ISO 字符串（与 job.time / ScheduleTime 的格式一致）或 ''。
// - onChange(isoString)：用户确认后回调，传 UTC ISO 字符串；清除时传 ''。
// - timezone：显示与解析用的 IANA 时区（例如 settings.timezone）；面板底部明确显示。
// - label：可选，触发器上方的文字标签；showShortcuts 默认 true；allowClear 默认 true。
// - 受控组件：值由调用方存在 state/settings 里持久化，这里不读写浏览器本地存储。
// - 文本输入解析失败只显示错误，不崩、不回调、不改值。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  HOURS, MINUTE_PRESETS, calendarWeeks, clampHourMinute, formatDateTimeText,
  isoToZonedParts, parseDateTimeText, relativeISO, resolveTimezone, shiftMonth,
  timezoneLabel, zonedPartsToISO,
} from './datetime.mjs';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const PANEL_WIDTH = 320;
const PANEL_HEIGHT = 460;

export default function DateTimePicker({
  value, onChange, timezone, label, showShortcuts = true, allowClear = true,
}) {
  const zone = resolveTimezone(timezone);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [view, setView] = useState(() => {
    const p = isoToZonedParts(value, zone) || isoToZonedParts(new Date().toISOString(), zone);
    return { year: p.year, month: p.month };
  });
  const [parts, setParts] = useState(() => {
    const p = isoToZonedParts(value, zone) || isoToZonedParts(new Date().toISOString(), zone);
    return { hour: p.hour, minute: p.minute };
  });
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

  // value 受控同步：外部改值（或时区切换）时刷新文本、日历视图与时分。
  useEffect(() => {
    setText(formatDateTimeText(value, zone));
    setError('');
    const p = isoToZonedParts(value, zone);
    if (p) { setView({ year: p.year, month: p.month }); setParts({ hour: p.hour, minute: p.minute }); }
  }, [value, zone]);

  const commit = next => {
    try {
      const iso = zonedPartsToISO(next, zone);
      setError('');
      onChange(iso);
    } catch (e) {
      setError(e.message || '该时间无效，请检查日期或夏令时切换。');
    }
  };
  const selected = isoToZonedParts(value, zone);
  const pickDay = cell => {
    setView({ year: cell.year, month: cell.month });
    commit({ year: cell.year, month: cell.month, day: cell.day, ...parts });
  };
  const pickHourMinute = patch => {
    const next = clampHourMinute(patch.hour ?? parts.hour, patch.minute ?? parts.minute);
    setParts(next);
    if (selected) commit({ ...selected, ...next });
  };
  const applyText = raw => {
    try {
      const iso = parseDateTimeText(raw, zone);
      setError('');
      onChange(iso);
    } catch (e) {
      setError(e.message || '日期或时间格式不对。');
    }
  };
  // 快捷操作：今天/明天保留当前已选时分（无值时用此时此刻的时分）；
  // 现在取当前时刻（截到分钟）；清除传 ''。
  const shortcut = kind => {
    if (kind === 'now') { setError(''); onChange(relativeISO('now', zone)); return; }
    const base = relativeISO(kind, zone);
    const baseParts = isoToZonedParts(base, zone);
    const time = selected || parts;
    commit({ ...baseParts, hour: time.hour, minute: time.minute });
  };

  // 面板用 fixed 定位，按触发器位置摆放并钳制在视口内，不被遮挡、不超出屏幕。
  const placePanel = () => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.min(PANEL_WIDTH, vw - 16);
    const h = Math.min(panelRef.current?.offsetHeight || PANEL_HEIGHT, vh - 16);
    const left = Math.max(8, Math.min(r.left, vw - w - 8));
    const below = r.bottom + 8 + h <= vh;
    setPos({ left, top: below ? r.bottom + 8 : Math.max(8, r.top - 8 - h) });
  };
  useLayoutEffect(() => { if (open) placePanel(); }, [open, view, text, error]);
  useEffect(() => {
    if (!open) return;
    const onDown = e => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', placePanel);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', placePanel);
    };
  }, [open]);

  const weeks = calendarWeeks(view.year, view.month);
  const years = Array.from({ length: 21 }, (_, i) => view.year - 10 + i);
  const display = formatDateTimeText(value, zone);

  return (
    <div className="mp-dtp" ref={wrapRef}>
      {label && <span className="mp-dtp-label">{label}</span>}
      <button
        type="button" ref={triggerRef} className="mp-dtp-trigger"
        aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        <span className={display ? '' : 'mp-dtp-placeholder'}>{display || '选择日期和时间'}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={panelRef} className="mp-dtp-panel" role="dialog" aria-label={label || '选择日期和时间'} style={{ top: pos.top, left: pos.left }}>
          <div className="mp-dtp-head">
            <button type="button" className="mp-dtp-nav" aria-label="上个月" onClick={() => setView(v => shiftMonth(v.year, v.month, -1))}>‹</button>
            <span className="mp-dtp-title">{view.year}年{view.month}月</span>
            <select
              className="mp-dtp-year" aria-label="选择年份" value={view.year}
              onChange={e => setView(v => ({ ...v, year: Number(e.target.value) }))}
            >
              {years.map(y => <option key={y} value={y}>{y}年</option>)}
            </select>
            <button type="button" className="mp-dtp-nav" aria-label="下个月" onClick={() => setView(v => shiftMonth(v.year, v.month, 1))}>›</button>
          </div>
          <div className="mp-dtp-week">{WEEKDAYS.map(d => <span key={d}>{d}</span>)}</div>
          <div className="mp-dtp-grid">
            {weeks.flat().map(cell => {
              const isSel = selected && selected.year === cell.year && selected.month === cell.month && selected.day === cell.day;
              return (
                <button
                  key={`${cell.year}-${cell.month}-${cell.day}`} type="button"
                  className={`mp-dtp-day${cell.inMonth ? '' : ' mp-dtp-dim'}${isSel ? ' mp-dtp-selected' : ''}`}
                  onClick={() => pickDay(cell)}
                >{cell.day}</button>
              );
            })}
          </div>
          <div className="mp-dtp-time">
            <div className="mp-dtp-time-label">时间（24 小时制）</div>
            <div className="mp-dtp-hours" role="group" aria-label="选择小时">
              {HOURS.map(h => (
                <button key={h} type="button" className={`mp-dtp-cell${parts.hour === h ? ' mp-dtp-selected' : ''}`} onClick={() => pickHourMinute({ hour: h })}>
                  {String(h).padStart(2, '0')}
                </button>
              ))}
            </div>
            <div className="mp-dtp-minutes" role="group" aria-label="选择分钟">
              {MINUTE_PRESETS.map(m => (
                <button key={m} type="button" className={`mp-dtp-cell${parts.minute === m ? ' mp-dtp-selected' : ''}`} onClick={() => pickHourMinute({ minute: m })}>
                  :{String(m).padStart(2, '0')}
                </button>
              ))}
            </div>
            <input
              className="mp-dtp-text" value={text} aria-label="直接输入日期和时间"
              placeholder="YYYY-MM-DD HH:mm" spellCheck="false"
              onChange={e => { setText(e.target.value); setError(''); }}
              onBlur={e => { if (e.target.value.trim()) applyText(e.target.value); }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyText(text); } }}
            />
            {error && <div className="mp-dtp-error" role="alert">{error}</div>}
          </div>
          {showShortcuts && (
            <div className="mp-dtp-shortcuts">
              <button type="button" onClick={() => shortcut('today')}>今天</button>
              <button type="button" onClick={() => shortcut('tomorrow')}>明天</button>
              <button type="button" onClick={() => shortcut('now')}>现在</button>
              {allowClear && <button type="button" className="mp-dtp-clear" onClick={() => { setError(''); onChange(''); }}>清除</button>}
            </div>
          )}
          <div className="mp-dtp-tz">时区：{timezoneLabel(zone)} · 时间按此时区显示与保存</div>
        </div>
      )}
    </div>
  );
}
