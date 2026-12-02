// V8.1.15: 自定义浅色现代日期选择器，彻底替代难看的浏览器原生日期弹窗。
// API：<DatePicker value onChange timezone? placeholder? min? max? ariaLabel? />
// - value: 'YYYY-MM-DD' 或 ''
// - onChange(dateStr): 选中后回调 'YYYY-MM-DD'，清除时回调 ''
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { calendarWeeks, resolveTimezone, shiftMonth } from './datetime.mjs';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const PANEL_WIDTH = 296;
const PANEL_HEIGHT = 356;

function todayInZone(timezone) {
  const zone = resolveTimezone(timezone);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date()).map(x => [x.type, x.value])
  );
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day) };
}

function toYMD(y, m, d) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseYMD(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || '').trim());
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function offsetDaysYMD(base, deltaDays) {
  const dt = new Date(Date.UTC(base.year, base.month - 1, base.day + deltaDays));
  return toYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function DateRangePresets({ timezone, from, to, onChange }) {
  const today = todayInZone(timezone);
  const todayStr = toYMD(today.year, today.month, today.day);
  const d7 = offsetDaysYMD(today, -6);
  const d30 = offsetDaysYMD(today, -29);
  const presets = [
    { id: 'all', label: '全部日期', from: '', to: '' },
    { id: 'today', label: '今天', from: todayStr, to: todayStr },
    { id: '7d', label: '近 7 天', from: d7, to: todayStr },
    { id: '30d', label: '近 30 天', from: d30, to: todayStr },
  ];
  return (
    <div className="sf-date-presets" role="group" aria-label="快捷日期范围">
      {presets.map(p => {
        const active = (from || '') === p.from && (to || '') === p.to;
        return (
          <button
            key={p.id}
            type="button"
            className={`sf-date-preset${active ? ' active' : ''}`}
            onClick={() => onChange(p.from, p.to)}
          >
            {p.label}
          </button>
        );
      })}
    </div>
  );
}

export default function DatePicker({
  value = '',
  onChange,
  timezone,
  placeholder = '选择日期',
  min = '',
  max = '',
  ariaLabel,
}) {
  const today = todayInZone(timezone);
  const todayStr = toYMD(today.year, today.month, today.day);
  const parsed = parseYMD(value);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => ({
    year: parsed?.year || today.year,
    month: parsed?.month || today.month,
  }));
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);

  useEffect(() => {
    const p = parseYMD(value);
    if (p) setView({ year: p.year, month: p.month });
  }, [value]);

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

  useLayoutEffect(() => { if (open) placePanel(); }, [open, view]);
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
  const years = Array.from({ length: 15 }, (_, i) => view.year - 7 + i);
  const isDisabled = ymd => (min && ymd < min) || (max && ymd > max);

  const pick = ymd => {
    if (ymd && isDisabled(ymd)) return;
    onChange(ymd);
    setOpen(false);
  };

  return (
    <div className="sf-dp" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`sf-dp-trigger${open ? ' open' : ''}${value ? ' has-value' : ''}`}
        aria-label={ariaLabel || placeholder}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
      >
        <svg className="sf-dp-cal" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="5" width="18" height="16" rx="3" />
          <path d="M8 3v4M16 3v4M3 10h18" />
        </svg>
        <span className={value ? 'sf-dp-val' : 'sf-dp-ph'}>{value || placeholder}</span>
        {value ? (
          <span
            className="sf-dp-clear"
            role="button"
            tabIndex={-1}
            aria-label="清除日期"
            onClick={e => { e.stopPropagation(); onChange(''); }}
          >×</span>
        ) : (
          <span className="sf-dp-caret" aria-hidden="true">▾</span>
        )}
      </button>
      {open && (
        <div
          ref={panelRef}
          className="sf-dp-panel"
          role="dialog"
          aria-label={ariaLabel || placeholder}
          style={{ top: pos.top, left: pos.left }}
        >
          <div className="sf-dp-head">
            <button type="button" className="sf-dp-nav" aria-label="上个月" onClick={() => setView(v => shiftMonth(v.year, v.month, -1))}>‹</button>
            <div className="sf-dp-ym">
              <select
                className="sf-dp-select"
                aria-label="选择年份"
                value={view.year}
                onChange={e => setView(v => ({ ...v, year: Number(e.target.value) }))}
              >
                {years.map(y => <option key={y} value={y}>{y}年</option>)}
              </select>
              <select
                className="sf-dp-select"
                aria-label="选择月份"
                value={view.month}
                onChange={e => setView(v => ({ ...v, month: Number(e.target.value) }))}
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{m}月</option>)}
              </select>
            </div>
            <button type="button" className="sf-dp-nav" aria-label="下个月" onClick={() => setView(v => shiftMonth(v.year, v.month, 1))}>›</button>
          </div>
          <div className="sf-dp-week">{WEEKDAYS.map(d => <span key={d}>{d}</span>)}</div>
          <div className="sf-dp-grid">
            {weeks.flat().map(cell => {
              const ymd = toYMD(cell.year, cell.month, cell.day);
              const isSel = value === ymd;
              const isToday = todayStr === ymd;
              const disabled = isDisabled(ymd);
              return (
                <button
                  key={ymd}
                  type="button"
                  disabled={disabled}
                  className={`sf-dp-day${cell.inMonth ? '' : ' dim'}${isToday ? ' today' : ''}${isSel ? ' selected' : ''}`}
                  onClick={() => pick(ymd)}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
          <div className="sf-dp-foot">
            <button type="button" className="sf-dp-quick" onClick={() => pick(todayStr)}>今天</button>
            <button type="button" className="sf-dp-quick" onClick={() => pick(offsetDaysYMD(today, -1))}>昨天</button>
            <button type="button" className="sf-dp-quick" onClick={() => pick(offsetDaysYMD(today, -6))}>7天前</button>
            <span className="spacer" />
            <button type="button" className="sf-dp-quick ghost" onClick={() => pick('')}>清除</button>
          </div>
        </div>
      )}
    </div>
  );
}
