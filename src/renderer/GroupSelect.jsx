// V8.1.20: 智能现代分组下拉菜单（SmartGroupSelect）与通用选择菜单（SmartSelect）
// 替代原生 Windows <select>，彻底解决长分组名截断、样式生硬、无法搜索和新建的问题。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

function FolderIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2.5h7.5A2.5 2.5 0 0 1 21 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" />
    </svg>
  );
}

function PageFlagIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 4v17" />
      <path d="M5 5h11.5a1 1 0 0 1 .8 1.6L15 10l2.3 3.4a1 1 0 0 1-.8 1.6H5" />
    </svg>
  );
}

function pageAvatarSrc(page) {
  if (!page || typeof page !== 'object') return '';
  if (page.avatarMedia) {
    return window.muse?.mediaURL ? window.muse.mediaURL(String(page.avatarMedia)) : `muse://media/${encodeURIComponent(String(page.avatarMedia))}`;
  }
  const raw = String(page.avatar || '').trim();
  if (!raw) return '';
  if (raw.startsWith('muse://media/')) return raw;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
}

function PageMiniAvatar({ page }) {
  const rawSrc = pageAvatarSrc(page);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [rawSrc]);
  const src = broken ? '' : rawSrc;
  if (src) {
    return <img className="sf-gs-page-avatar" src={src} alt="" onError={() => setBroken(true)} />;
  }
  const ch = String(page?.name || page?.id || '专').trim().slice(0, 1);
  return <span className="sf-gs-page-avatar fallback" aria-hidden="true">{ch}</span>;
}

function ClockFilterIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function SortFilterIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 4v16M7 4l-3 3M7 4l3 3M17 20V4M17 20l-3-3M17 20l3-3" />
    </svg>
  );
}

function FunnelFilterIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 5h16l-6 7v6l-4 2v-8z" />
    </svg>
  );
}

function ChevronIcon({ open }) {
  return (
    <svg className={`sf-gs-chevron${open ? ' open' : ''}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 13l4 4L19 7" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

function useFloatingPosition(open, triggerRef, panelMinWidth = 260, estHeight = 320) {
  const [pos, setPos] = useState({ top: 0, left: 0, width: panelMinWidth });
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(Math.max(rect.width, panelMinWidth), Math.min(380, vw - 24));
      let left = rect.left;
      if (left + width > vw - 12) left = Math.max(12, rect.right - width);
      let top = rect.bottom + 6;
      if (top + estHeight > vh - 12 && rect.top - estHeight - 6 > 12) {
        top = rect.top - estHeight - 6;
      } else if (top + estHeight > vh - 12) {
        top = Math.max(12, vh - estHeight - 12);
      }
      setPos({ top: Math.round(top), left: Math.round(left), width: Math.round(width) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, triggerRef, panelMinWidth, estHeight]);
  return pos;
}

export function SmartGroupSelect({
  value = '__all__',
  onChange,
  groups = [],
  counts = {},
  totalCount,
  ungroupedCount,
  includeAll = true,
  allLabel = '全部分组',
  ungroupedLabel = '未分组',
  placeholder = '选择分组',
  onQuickCreate,
  onOpenManager,
  variant = 'filter', // 'filter' | 'compact' | 'field'
  ariaLabel = '选择分组',
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const searchRef = useRef(null);
  const pos = useFloatingPosition(open, triggerRef, variant === 'compact' ? 236 : 276, 340);

  useEffect(() => {
    if (!open) { setSearch(''); setCreating(false); setNewName(''); return; }
    const onDocDown = e => {
      if (panelRef.current?.contains(e.target) || triggerRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (open && groups.length >= 4) {
      const t = setTimeout(() => searchRef.current?.focus(), 30);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open, groups.length]);

  const ungroupedValue = includeAll ? '__ungrouped__' : '';
  const options = [];
  if (includeAll) {
    options.push({ value: '__all__', label: allLabel, count: totalCount, kind: 'all' });
  }
  options.push({ value: ungroupedValue, label: ungroupedLabel, count: ungroupedCount, kind: 'ungrouped' });
  for (const g of groups) {
    options.push({ value: g, label: g, count: counts[g], kind: 'group' });
  }

  const normalizedQuery = search.trim().toLowerCase();
  const visibleOptions = normalizedQuery
    ? options.filter(o => o.label.toLowerCase().includes(normalizedQuery))
    : options;

  const activeOption = options.find(o => o.value === value) || {
    value,
    label: value === '__all__' ? allLabel : (!value || value === '__ungrouped__' ? ungroupedLabel : value),
    count: undefined,
  };

  function pick(nextVal) {
    onChange?.(nextVal);
    setOpen(false);
  }

  async function submitCreate(e) {
    e?.preventDefault?.();
    const name = newName.trim().slice(0, 40);
    if (!name || !onQuickCreate || busy) return;
    setBusy(true);
    try {
      await onQuickCreate(name);
      onChange?.(name);
      setNewName('');
      setCreating(false);
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  const showCountOnTrigger = variant === 'filter' && activeOption.count != null;

  return (
    <div className={`sf-gs-wrap sf-gs-${variant}`}>
      <button
        ref={triggerRef}
        type="button"
        className={`sf-gs-trigger${open ? ' open' : ''}${value && value !== '__all__' && value !== '__ungrouped__' ? ' has-group' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={activeOption.label || placeholder}
        onClick={() => setOpen(v => !v)}
      >
        <span className="sf-gs-icon"><FolderIcon size={variant === 'compact' ? 13 : 14} /></span>
        <span className="sf-gs-label">{activeOption.label || placeholder}</span>
        {showCountOnTrigger && <span className="sf-gs-trigger-count">{activeOption.count}</span>}
        <ChevronIcon open={open} />
      </button>
      {open && (
        <div
          ref={panelRef}
          className="sf-gs-popover"
          role="listbox"
          aria-label={ariaLabel}
          style={{ top: pos.top, left: pos.left, width: pos.width }}
        >
          {groups.length >= 4 && (
            <div className="sf-gs-search">
              <SearchIcon />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="快速搜索分组…"
                aria-label="搜索分组"
              />
              {search && (
                <button type="button" className="sf-gs-clear" onClick={() => setSearch('')} aria-label="清除搜索">×</button>
              )}
            </div>
          )}
          <div className="sf-gs-list">
            {visibleOptions.map(opt => {
              const selected = opt.value === value;
              return (
                <button
                  key={opt.value === '' ? '__empty__' : opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`sf-gs-option${selected ? ' selected' : ''}${opt.kind === 'all' ? ' kind-all' : opt.kind === 'ungrouped' ? ' kind-ungrouped' : ''}`}
                  onClick={() => pick(opt.value)}
                >
                  <span className="sf-gs-opt-dot" />
                  <span className="sf-gs-opt-text">{opt.label}</span>
                  {opt.count != null && <span className="sf-gs-opt-count">{opt.count}</span>}
                  {selected && <span className="sf-gs-opt-check"><CheckIcon /></span>}
                </button>
              );
            })}
            {!visibleOptions.length && (
              <div className="sf-gs-empty">没有匹配的分组</div>
            )}
          </div>
          {(onQuickCreate || onOpenManager) && (
            <div className="sf-gs-footer">
              {creating ? (
                <div className="sf-gs-create-row">
                  <input
                    type="text"
                    value={newName}
                    maxLength={40}
                    autoFocus
                    placeholder="输入新分组名称…"
                    onChange={e => setNewName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitCreate(e); } }}
                  />
                  <button type="button" className="sf-gs-create-ok" disabled={!newName.trim() || busy} onClick={submitCreate}>
                    {busy ? '…' : '创建'}
                  </button>
                </div>
              ) : (
                <div className="sf-gs-footer-actions">
                  {onQuickCreate && (
                    <button type="button" className="sf-gs-footer-btn primary" onClick={() => setCreating(true)}>
                      ＋ 新建分组
                    </button>
                  )}
                  {onOpenManager && (
                    <button type="button" className="sf-gs-footer-btn" onClick={() => { setOpen(false); onOpenManager(); }}>
                      管理分组
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SmartSelect({
  value = '',
  onChange,
  options = [], // [{ value, label, desc?, badge? }]
  placeholder = '请选择',
  ariaLabel = '下拉选择',
  variant = 'field', // 'field' | 'filter' | 'compact'
  icon = '', // '' | 'clock' | 'sort' | 'filter'
  highlightActive = false,
  defaultValue = '',
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const pos = useFloatingPosition(open, triggerRef, variant === 'filter' ? 218 : 260, 360);

  useEffect(() => {
    if (!open) return;
    const onDocDown = e => {
      if (panelRef.current?.contains(e.target) || triggerRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const active = options.find(o => o.value === value);
  const isTinted = Boolean(highlightActive && value !== defaultValue);
  const iconEl = icon === 'clock'
    ? <ClockFilterIcon size={14} />
    : icon === 'sort'
      ? <SortFilterIcon size={14} />
      : icon === 'filter'
        ? <FunnelFilterIcon size={14} />
        : null;

  return (
    <div className={`sf-gs-wrap sf-gs-${variant}${variant === 'filter' ? ' sf-select-filter' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className={`sf-gs-trigger${open ? ' open' : ''}${isTinted ? ' has-group' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={active?.label || placeholder}
        onClick={() => setOpen(v => !v)}
      >
        {iconEl && <span className="sf-gs-icon">{iconEl}</span>}
        <span className="sf-gs-label">{active?.label || placeholder}</span>
        {active?.badge && <span className="sf-gs-trigger-count">{active.badge}</span>}
        <ChevronIcon open={open} />
      </button>
      {open && (
        <div
          ref={panelRef}
          className="sf-gs-popover"
          role="listbox"
          aria-label={ariaLabel}
          style={{ top: pos.top, left: pos.left, width: pos.width }}
        >
          <div className="sf-gs-list">
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const isAllKind = variant === 'filter' && idx === 0;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`sf-gs-option${selected ? ' selected' : ''}${isAllKind ? ' kind-all' : ''}`}
                  onClick={() => { onChange?.(opt.value); setOpen(false); }}
                >
                  {variant === 'filter' && <span className="sf-gs-opt-dot" />}
                  <span className="sf-gs-opt-body">
                    <span className="sf-gs-opt-text">{opt.label}</span>
                    {opt.desc && <span className="sf-gs-opt-desc">{opt.desc}</span>}
                  </span>
                  {opt.badge && <span className="sf-gs-opt-count">{opt.badge}</span>}
                  {selected && <span className="sf-gs-opt-check"><CheckIcon /></span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// V8.1.90: 可搜索现代专页下拉菜单（SmartPageSelect），与 SmartGroupSelect 保持完全一致的圆角胶囊 + 快速搜索 + 计数角标 + 选中高亮风格。
export function SmartPageSelect({
  value = '',
  onChange,
  pages = [],
  counts = null,
  totalCount,
  includeAll = true,
  allLabel = '全部专页',
  placeholder = '选择专页',
  searchPlaceholder = '快速搜索专页…',
  variant = 'filter',
  ariaLabel = '选择专页',
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const searchRef = useRef(null);
  const pos = useFloatingPosition(open, triggerRef, variant === 'compact' ? 248 : 300, 400);

  useEffect(() => {
    if (!open) { setSearch(''); return; }
    const onDocDown = e => {
      if (panelRef.current?.contains(e.target) || triggerRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (open && pages.length >= 1) {
      const t = setTimeout(() => searchRef.current?.focus(), 30);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [open, pages.length]);

  const countFor = id => (counts && Object.prototype.hasOwnProperty.call(counts, id) ? counts[id] : undefined);
  const options = [];
  if (includeAll) {
    options.push({
      value: '',
      label: allLabel,
      count: totalCount,
      kind: 'all',
      searchText: `${allLabel} all 全部`,
      page: null,
    });
  }
  for (const p of pages || []) {
    if (!p || !p.id) continue;
    const displayName = p.name || p.fbName || p.id;
    const subParts = [p.fbName && p.fbName !== displayName ? p.fbName : '', p.remark || ''].filter(Boolean);
    options.push({
      value: p.id,
      label: displayName,
      desc: subParts.join(' · '),
      count: countFor(p.id),
      kind: 'page',
      searchText: [displayName, p.fbName, p.remark, p.group, p.id].filter(Boolean).join(' ').toLowerCase(),
      page: p,
    });
  }

  const normalizedQuery = search.trim().toLowerCase();
  const visibleOptions = normalizedQuery
    ? options.filter(o => o.searchText.includes(normalizedQuery))
    : options;

  const activeOption = options.find(o => o.value === value) || {
    value,
    label: !value ? allLabel : value,
    count: !value ? totalCount : undefined,
    page: null,
  };

  function pick(nextVal) {
    onChange?.(nextVal);
    setOpen(false);
  }

  const showCountOnTrigger = activeOption.count != null;

  return (
    <div className={`sf-gs-wrap sf-gs-${variant} sf-page-select`}>
      <button
        ref={triggerRef}
        type="button"
        className={`sf-gs-trigger${open ? ' open' : ''}${value ? ' has-group' : ''}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={activeOption.label || placeholder}
        onClick={() => setOpen(v => !v)}
      >
        <span className="sf-gs-icon">
          {activeOption.page ? <PageMiniAvatar page={activeOption.page} /> : <PageFlagIcon size={variant === 'compact' ? 13 : 14} />}
        </span>
        <span className="sf-gs-label">{activeOption.label || placeholder}</span>
        {showCountOnTrigger && <span className="sf-gs-trigger-count">{activeOption.count}</span>}
        <ChevronIcon open={open} />
      </button>
      {open && (
        <div
          ref={panelRef}
          className="sf-gs-popover"
          role="listbox"
          aria-label={ariaLabel}
          style={{ top: pos.top, left: pos.left, width: pos.width }}
        >
          {pages.length >= 1 && (
            <div className="sf-gs-search">
              <SearchIcon />
              <input
                ref={searchRef}
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={searchPlaceholder}
                aria-label="搜索专页"
              />
              {search && (
                <button type="button" className="sf-gs-clear" onClick={() => setSearch('')} aria-label="清除搜索">×</button>
              )}
            </div>
          )}
          <div className="sf-gs-list">
            {visibleOptions.map(opt => {
              const selected = opt.value === value;
              return (
                <button
                  key={opt.value === '' ? '__all_pages__' : opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`sf-gs-option${selected ? ' selected' : ''}${opt.kind === 'all' ? ' kind-all' : ''}`}
                  onClick={() => pick(opt.value)}
                >
                  {opt.kind === 'all' ? <span className="sf-gs-opt-dot" /> : <PageMiniAvatar page={opt.page} />}
                  <span className="sf-gs-opt-body">
                    <span className="sf-gs-opt-text">{opt.label}</span>
                    {opt.desc && <span className="sf-gs-opt-desc">{opt.desc}</span>}
                  </span>
                  {opt.count != null && <span className="sf-gs-opt-count">{opt.count}</span>}
                  {selected && <span className="sf-gs-opt-check"><CheckIcon /></span>}
                </button>
              );
            })}
            {!visibleOptions.length && (
              <div className="sf-gs-empty">没有匹配的专页</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default SmartGroupSelect;
