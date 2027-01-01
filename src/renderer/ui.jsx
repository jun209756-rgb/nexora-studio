import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { displayDate, deriveJobCountdown, formatCountdownHMS } from './time.mjs';

const lists = ['pages', 'groups', 'accounts', 'posts', 'pools', 'bindings', 'jobs', 'records', 'backgrounds', 'media', 'logs', 'analyses', 'batches', 'postEdits'];
const blank = () => ({ ...Object.fromEntries(lists.map(k => [k, []])), settings: { timezone: 'Europe/Athens', publishIntervalMinutes: 15, defaultPageIntervalMinutes: 15, aiLabel: true, defaultFbAiLabel: false, defaultWhatsappButton: false, autoCheckUpdates: true, updateRepo: '', zoomFactor: 1, schedulerEnabled: true, minimizeToTray: true, closeToTray: false, openAtLogin: false, preventSleepWhenPending: false, autoCloseBrowserAfterPost: true, preflightPageLoadWaitMs: 15000, preflightContentWaitMs: 5000, preflightContentCheckCount: 3, preflightManualPreviewMs: 0, postPublishCheckWaitMs: 15000, postPublishManualViewMs: 0 }, sources: {}, autoEditConfig: null, musePool: null, musePoolStatus: null, revision: 0 });
const Context = createContext(null);
export const useMuse = () => useContext(Context);
export const known = value => typeof value === 'number' && Number.isFinite(value);
export const number = value => known(value) ? new Intl.NumberFormat('zh-CN').format(value) : '—';
export const postTitle = post => (post?.foreign || post?.zh || '').trim().slice(0, 60) || post?.guideNo || '未填写引导语的素材帖';
export const activeJob = job => job.status !== 'canceled';
// V8.1.6: the single source of truth lives in counts.mjs (pure,
// unit-tested); ui.jsx re-exports it so existing import sites keep working.
export { requiresLinkCheck } from './counts.mjs';
// V8.1.24/V8.1.31: 跨专页全局去重 —— 同一帖文在同一小组或专页主页（@page）不论哪个专页都只能发/排一次。
export const sameTarget = (row, post, _page, target) => row.post === post && String(row.target ?? '') === String(target ?? '');
export function isReserved(state, post, page, target, account) { return state.records.some(r => sameTarget(r, post, page, target, account)) || state.jobs.some(j => activeJob(j) && sameTarget(j, post, page, target, account)); }
// Which identity the account's browser is currently using, as recorded by
// the last verified switch (i_user cookie), not by guessing from a name.
export function identityLabel(account) { const id = account?.currentIdentity; if (!id) return '尚未切换身份'; if (id.type === 'profile') return '当前 Facebook 身份：'+(id.name||id.id); if (id.type === 'page') return '当前身份：专页 · ' + (id.name || id.id); return '当前身份：个人账号' + (id.name ? ' · ' + id.name : ''); }
export function mediaURL(id) { return id ? (window.muse?.mediaURL ? window.muse.mediaURL(String(id)) : `muse://media/${encodeURIComponent(id)}`) : ''; }
export function safeRemote(url) { try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; } catch { return ''; } }
export function safeMediaSrc(url) { const s = String(url || '').trim(); if (!s) return ''; if (s.startsWith('muse://media/')) return s; return safeRemote(s); }
export const hasMaterial = post => !!(post?.drive || post?.compositeMedia || post?.mediaId);
export const hasCachedMedia = post => post?.mediaAvailable !== false && !!(post?.compositeMedia || post?.mediaId);
export const hasCachedThumb = post => post?.thumbAvailable !== false && !!post?.thumbMedia;
// V8.1.62: 旧版本对带 Reels 自定义封面的帖文曾把 thumbMedia 生成为封面图而非帖文本身素材的缩略图。
// 判断是否属于旧封面缩略图：有 coverMedia 且 thumbSource 与实际素材 ID 不一致时，绝不在卡片上显示封面图。
export function isLegacyCoverThumb(post) {
  if (!post) return false;
  const expectedSource = post.compositeMedia || post.mediaId || '';
  return Boolean(post.coverMedia && expectedSource && post.thumbSource !== expectedSource);
}
export function imageFor(post) {
  const usableThumb = hasCachedThumb(post) && !isLegacyCoverThumb(post) ? post.thumbMedia : '';
  return usableThumb || (hasCachedMedia(post) ? post.compositeMedia || (post.mediaMime?.startsWith('image/') ? post.mediaId : '') : '');
}
// V8.1.10/V8.1.20 发布模式 (渲染层镜像, 与 src/main/domain.cjs 的
// PUBLISH_MODES / resolvePublishMode 同步, 改一处要改两处)。
// 模式 ④⑤ 是彩色背景 (正文 + 背景样式 ID + 原始图片, Facebook 渲染);
// 模式 ⑦ 是唯一允许本地拼接图的模式; 模式 ⑧ 为专页 Reels 短视频 (支持自定义封面)。
export const PUBLISH_MODES = ['text','image','text_image','bg_text','bg_text_image','video','local_composite','reels'];
// V8.1.23: 帖文类型只有 6 种 (1 文字帖 / 2 图文帖 / 3 彩帖 / 4 视频帖 / 5 合成图 / 6 Reels)。
// image 与 text_image 都显示为“2 图文帖”; bg_text_image 只为旧任务兼容。
export const SELECTABLE_PUBLISH_MODES = ['text','text_image','bg_text','video','local_composite','reels'];
export const PUBLISH_MODE_LABELS = {text:'1 文字帖',image:'2 图文帖',text_image:'2 图文帖',bg_text:'3 彩帖',bg_text_image:'5 合成图（旧彩色背景图文）',video:'4 视频帖',local_composite:'5 合成图',reels:'6 Reels'};
export const selectablePublishMode = mode => mode === 'image' ? 'text_image' : mode === 'bg_text_image' ? 'local_composite' : mode;
export const publishModeLabel = mode => PUBLISH_MODE_LABELS[mode] || mode || '未指定';
export const isBackgroundMode = mode => mode === 'bg_text' || mode === 'bg_text_image';
export function resolvePublishModeForView(post = {}) {
  const p = post || {};
  if (typeof p.publishMode === 'string' && PUBLISH_MODES.includes(p.publishMode)) return p.publishMode === 'bg_text_image' ? 'local_composite' : p.publishMode;
  if (String(p.mediaMime || '').startsWith('video/')) return 'video';
  if (p.bgId) return (p.mediaId || p.drive) ? 'local_composite' : 'bg_text';
  if (p.compositeMedia) return 'local_composite';
  if (p.mediaId || p.drive) return String(p.foreign || '').trim() ? 'text_image' : 'image';
  return 'text';
}
// 历史错误拼接图 (V8.1.8): 有 bgId 又有拼接图、且模式不是 ⑦ 的帖文 /
// 任务, 拼接图已停用, 绝不再用于发布 (文件保留、不删)。
export const isLegacyCompositePost = post => !!((post || {}).compositeMedia && (post || {}).bgId && resolvePublishModeForView(post) !== 'local_composite');
// 帖文卡片 / 预览用的展示图: 彩色背景模式下历史拼接图已停用, 一律
// 显示原始图片 (原缩略图优先), 绝不显示拼接图或拼接缩略图。
export function postDisplayThumb(post) {
  if (!post) return '';
  if (isLegacyCompositePost(post)) return post.origThumbMedia || (post.mediaMime?.startsWith('image/') ? post.mediaId : '') || '';
  return imageFor(post);
}
export function postDisplayMediaId(post) {
  if (!post) return '';
  if (isLegacyCompositePost(post)) return post.mediaId || '';
  if (resolvePublishModeForView(post) === 'local_composite') return post.compositeMedia || post.mediaId || '';
  return post.mediaId || '';
}
// V8.1.10 Facebook 帖文预览 (软件模拟, 不是真实发布结果):
// 信息流视图: 专页头像+名称; 上方是背景样式 ID 对应的彩色背景与
// 原始正文 (逐字一致, 只展示不改写); 下方是完整的原始图片。
// 照片详情视图: 左侧只显示原始图片; 右侧显示专页名称及独立正文。
// 点图片从信息流切到照片详情; 两个视图里都绝不会出现彩色背景文字
// 与原图拼接的长图。模式 ⑦ 才显示本地拼接图本身 (那是实际发布文件)。
// 背景预览图可能自带 Raz1ner 水印 (素材自带, 不是正文), 仅供展示。
export function PostPreview({post, page, background, view: initialView = 'feed'}) {
  const {state} = useMuse();
  const [view, setView] = useState(initialView);
  const mode = resolvePublishModeForView(post || {});
  const bg = background || state.backgrounds.find(b => b.id === String(post?.bgId || '')) || null;
  const bgPreviewURL = bg?.mediaId ? mediaURL(bg.mediaId) : safeRemote(bg?.previewUrl || bg?.url || '');
  const safeCssBgURL = bgPreviewURL ? bgPreviewURL.replace(/["\\\r\n]/g, '') : '';
  const ink = bg?.suggestedInk && bg.suggestedInk !== 'auto' ? bg.suggestedInk : '#ffffff';
  const originalIsImage = String(post?.mediaMime || '').startsWith('image/') || (!post?.mediaMime && !!post?.mediaId);
  const pageName = page?.name || state.pages.find(p => p.id === post?.page)?.name || '专页';
  const pageEntity = page || state.pages.find(p => p.id === post?.page) || null;
  const caption = post?.foreign || '';
  return <div className="post-preview">
    <div className="row wrap">
      <div className="segmented">
        <button type="button" className={view === 'feed' ? 'active' : ''} onClick={() => setView('feed')}>信息流预览</button>
        <button type="button" className={view === 'photo' ? 'active' : ''} onClick={() => setView('photo')}>照片详情预览</button>
      </div>
      <span className="spacer" />
      <small className="muted">软件模拟预览 · 不是真实发布结果</small>
    </div>
    <small className="muted">发布模式：{publishModeLabel(mode)}{isBackgroundMode(mode) && bg ? ` · 背景样式 ID ${bg.id}` : ''}{isLegacyCompositePost(post) ? ' · 历史拼接图已停用' : ''}</small>
    {view === 'feed' ? <div className="post-preview-feed">
      <div className="post-preview-head"><Avatar entity={pageEntity || {name: pageName}} size={40} /><span><strong>{pageName}</strong><small>{isBackgroundMode(mode) ? '彩色背景帖文' : publishModeLabel(mode)}</small></span></div>
      {isBackgroundMode(mode) && <div className="post-preview-bg" style={safeCssBgURL ? {backgroundImage: `url("${safeCssBgURL}")`} : {}}>
        <div className="post-preview-caption" style={{color: ink}}>{caption || '（无正文）'}</div>
        {!bgPreviewURL && <small>未读取到该背景样式的预览图（按样式 ID 发布不受影响；预览图只供展示）。</small>}
      </div>}
      {isBackgroundMode(mode) && bgPreviewURL && <small className="muted">背景预览图仅供展示，可能含来源水印（素材自带，不是正文）；发布时 Facebook 按样式 ID {bg.id} 渲染，不上传该图。</small>}
      {!isBackgroundMode(mode) && caption && <div className="post-preview-caption-plain">{caption}</div>}
      {mode === 'local_composite' && post?.compositeMedia && <div className="post-preview-composite"><Media id={post.compositeMedia} /><small className="muted">模式 ⑦ 本地拼接图（实际发布文件）。</small></div>}
      {isBackgroundMode(mode) && mode === 'bg_text_image' && originalIsImage && (Array.isArray(post?.mediaIds) && post.mediaIds.length > 1 ? <div className="multi-photo-grid">{post.mediaIds.map((mid, idx) => <button key={mid + idx} type="button" className="post-preview-photo" onClick={() => setView('photo')} title={`第 ${idx + 1} 张原图`}><Media id={mid} /></button>)}</div> : <button type="button" className="post-preview-photo" onClick={() => setView('photo')} title="点击查看照片详情预览"><Media id={post.mediaId} fallback={<div className="post-placeholder"><Icon name="image" size={34} /><span>原始图片待同步</span></div>} /></button>)}
      {!isBackgroundMode(mode) && mode !== 'local_composite' && originalIsImage && (Array.isArray(post?.mediaIds) && post.mediaIds.length > 1 ? <div className="multi-photo-grid">{post.mediaIds.map((mid, idx) => <button key={mid + idx} type="button" className="post-preview-photo" onClick={() => setView('photo')} title={`第 ${idx + 1} 张原图`}><Media id={mid} /></button>)}</div> : <button type="button" className="post-preview-photo" onClick={() => setView('photo')} title="点击查看照片详情预览"><Media id={post.mediaId} fallback={<div className="post-placeholder"><Icon name="image" size={34} /><span>原始图片待同步</span></div>} /></button>)}
      {(mode === 'video' || mode === 'reels') && (post?.mediaId ? <div className="post-preview-photo"><PostThumb post={post} fallback={<div className="post-preview-video"><Icon name="video" size={34} /><span>视频素材（发布时上传原始视频文件）。</span></div>} /></div> : <div className="post-preview-video"><Icon name="video" size={34} /><span>视频素材（预览只显示占位，发布时上传原始视频文件）。</span></div>)}
      {post?.zh && <div className="post-zh-box"><div className="post-zh-head"><span className="post-zh-label">中文内容</span></div><p className="post-translation">{post.zh}</p></div>}
      {post?.promo && <p className="break-all"><small>推广链接：{post.promo}</small></p>}
    </div> : <div className="post-preview-photo-detail">
      <div className="post-preview-photo-left"><Media id={post?.mediaId} fallback={<div className="post-placeholder"><Icon name="image" size={34} /><span>{post?.mediaId ? '原始图片待同步' : '本帖文没有原始图片'}</span></div>} /><small className="muted">左侧只显示原始图片（不含彩色背景、不含正文）。</small></div>
      <div className="post-preview-photo-right"><div className="post-preview-head"><Avatar entity={pageEntity || {name: pageName}} size={40} /><span><strong>{pageName}</strong><small>照片详情</small></span></div><div className="post-preview-caption-plain">{caption || '（无正文）'}</div>{isBackgroundMode(mode) && <small className="muted">正文在右侧独立显示；彩色背景只出现在信息流里，不会画进这张图片。</small>}</div>
    </div>}
    <Note>预览里的文字与原始正文逐字一致（塞尔维亚语拉丁/西里尔字母、中文、表情符号都原样显示，不增删、不改措辞、不叠加水印文字）。预览通过不等于真实发布成功，请以 Facebook 上的实际帖子为准。</Note>
  </div>;
}
export const statusNames = { draft:'草稿', queued:'排队等待', armed:'等待定时', waiting_interval:'等待间隔', running:'执行中', awaiting_review:'待确认', needs_review:'待核查', rechecking:'重新核查中', posted:'已发布', paused:'已暂停', canceled:'已取消', failed:'失败', awaiting_manual:'等待人工操作', verified:'已验证', needs_user:'需要处理', not_verified:'待验证', account_restricted:'受限冷却中', succeeded:'完成', partial:'部分完成', ready:'已就绪', cached:'已缓存', downloaded:'已下载', synced:'已同步', error:'异常' };
export function humanStatus(status) { return statusNames[status] || status || '待验证'; }

export function MuseProvider({ children }) {
  const [state, setState] = useState(blank);
  const [info, setInfo] = useState({ version:__MUSE_VERSION__, desktop:!!window.muse });
  const [secretStatus, setSecrets] = useState({ accounts:{}, keys:{} });
  const [tasks, setTasks] = useState([]);
  const [runtimeLogs,setRuntimeLogs]=useState([]);
  const [updateStatus, setUpdateStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [startupError, setStartupError] = useState('');
  const [pending, setPending] = useState(0);
  const [lastSaved, setLastSaved] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const generation = useRef(0);
  const confirm = useCallback((message, options = {}) => new Promise(resolve => {
    setConfirmState({
      title: options.title || 'Nexora Studio',
      message: String(message || ''),
      confirmLabel: options.confirmLabel || '确定',
      cancelLabel: options.cancelLabel || '取消',
      danger: options.danger === true,
      resolve,
    });
  }), []);
  const resolveConfirm = useCallback(accepted => {
    setConfirmState(prev => {
      if (prev?.resolve) prev.resolve(Boolean(accepted));
      return null;
    });
  }, []);
  const notify = useCallback((message, tone = 'success') => {
    // V8.1.4: only 'error' toasts are reported to the log terminal. A
    // 'warn' toast (e.g. the avatar-sync summary) must NOT call
    // diagnostics:report — that call was what turned one avatar warning
    // into a repeated [error] 界面错误 line.
    if(tone==='error')window.muse?.call('diagnostics:report',{message:String(message||'界面操作失败')}).catch(()=>{});
    const id = Math.random().toString(36).slice(2);
    setToasts(x => [...x.slice(-3), {id, message:String(message || '操作完成'), tone}]);
    setTimeout(() => setToasts(x => x.filter(t => t.id !== id)), tone === 'error' || tone === 'warn' ? 9000 : 4500);
  }, []);
  const call = useCallback(async (method, payload = {}) => {
    if (!window.muse?.call) throw new Error('这是界面预览。请通过 Electron 桌面程序运行，才能保存数据和执行任务。');
    const result = await window.muse.call(method, payload);
    if (!result?.ok) throw new Error(result?.error || '操作未完成，请查看运行日志。');
    return result.data;
  }, []);
  const refresh = useCallback(async () => {
    if (!window.muse?.call) { setLoading(false); return; }
    const seq = ++generation.current;
    try {
      const result = await call('bootstrap');
      if (seq !== generation.current) return;
      setState({ ...blank(), ...result.state, settings:{...blank().settings, ...result.state?.settings} });
      setInfo(result.info || {desktop:true}); setSecrets(result.secretStatus || {accounts:{},keys:{}});
      setTasks(Array.isArray(result.tasks) ? result.tasks : []); setRuntimeLogs(Array.isArray(result.runtimeLogs)?result.runtimeLogs:[]); setUpdateStatus(result.updateStatus || null); setStartupError('');
    } catch (e) { if (seq === generation.current) setStartupError(e.message); }
    finally { if (seq === generation.current) setLoading(false); }
  }, [call]);
  const perform = useCallback(async (method, payload = {}, message = '') => {
    setPending(x => x + 1);
    try { const result = await call(method, payload); await refresh(); setLastSaved(Date.now()); if (message && !result?.canceled && !result?.cancelled) notify(message); return result; }
    finally { setPending(x => Math.max(0, x - 1)); }
  }, [call, refresh, notify]);
  const run = useCallback((method, payload = {}, message = '') => perform(method, payload, message).catch(e => { notify(e.message, 'error'); return null; }), [perform, notify]);
  useEffect(() => {
    refresh(); let debounce;
    const off = window.muse?.onChange?.(() => { clearTimeout(debounce); debounce = setTimeout(refresh, 180); });
    const timer = setInterval(refresh, 5000);
    return () => { clearTimeout(debounce); clearInterval(timer); if (typeof off === 'function') off(); };
  }, [refresh]);
  // V8.1.4 whole-app zoom: the single source is settings.zoomFactor
  // (0.6-1.75, step 0.05, default 1). Inside Electron the factor is
  // applied by the main process with webContents.setZoomFactor, which
  // scales the entire window at once — the renderer must NOT also set
  // body.style.zoom, or the two would stack. The old uiScale setting
  // (body zoom, 100/110/125/150) is retired; see src/main/zoom.cjs for
  // the migration. Only the browser preview (no window.muse) still uses
  // body zoom as a fallback, since there is no main process there.
  const clampZoom = value => { const n = Number(value); if (!Number.isFinite(n)) return 1; return Math.round(Math.min(1.75, Math.max(0.6, Math.round(n / 0.05) * 0.05)) * 100) / 100; };
  const zoomRef = useRef(1);
  useEffect(() => {
    const factor = clampZoom(state.settings.zoomFactor ?? 1);
    zoomRef.current = factor;
    if (window.muse?.setZoomFactor) window.muse.setZoomFactor(factor).catch(() => {});
    else document.body.style.zoom = String(factor);
  }, [state.settings.zoomFactor]);
  // Ctrl/Cmd+wheel: Electron has no native shortcut for this, so the
  // renderer listens (non-passive, to prevent the browser's own zoom)
  // and asks the main process to step the native factor. Ctrl/Cmd with
  // + / - / 0 is handled in the main process via before-input-event and
  // is deliberately NOT duplicated here; the keydown fallback below
  // only runs in the browser preview, where there is no main process.
  useEffect(() => {
    const onWheel = e => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const next = clampZoom(zoomRef.current + (e.deltaY < 0 ? 0.05 : -0.05));
      if (next === zoomRef.current) return;
      zoomRef.current = next;
      if (window.muse?.zoomStep) window.muse.zoomStep(e.deltaY < 0 ? 1 : -1).catch(() => {});
      else document.body.style.zoom = String(next);
    };
    const onKey = e => {
      if (window.muse || !(e.ctrlKey || e.metaKey)) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); const next = clampZoom(zoomRef.current + 0.05); zoomRef.current = next; document.body.style.zoom = String(next); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); const next = clampZoom(zoomRef.current - 0.05); zoomRef.current = next; document.body.style.zoom = String(next); }
      else if (e.key === '0') { e.preventDefault(); zoomRef.current = 1; document.body.style.zoom = '1'; }
    };
    document.addEventListener('wheel', onWheel, {passive: false});
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('wheel', onWheel); document.removeEventListener('keydown', onKey); };
  }, []);
  const value = {state, info, secretStatus, tasks, runtimeLogs, updateStatus, setUpdateStatus, loading, startupError, pending, lastSaved, refresh, call, perform, run, notify, confirm};
  return <Context.Provider value={value}>{children}<ConfirmDialog dialog={confirmState} onResolve={resolveConfirm}/><div className="toast-stack" aria-live="polite">{toasts.map(t => <div key={t.id} className={`toast ${t.tone}`}><Icon name={t.tone === 'error' || t.tone === 'warn' ? 'alert' : 'check'} /><span>{t.message}</span><button aria-label="关闭提示" onClick={() => setToasts(x => x.filter(v => v.id !== t.id))}>×</button></div>)}</div></Context.Provider>;
}

export function BrandMark({size = 24}) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
    <path d="M9.5 23.2V8.8L22.5 23.2V8.8" stroke="#FFFFFF" strokeWidth="4.2" strokeLinecap="round" strokeLinejoin="round"/>
    <circle cx="24.4" cy="7.2" r="2.7" fill="#BFDBFE"/>
  </svg>;
}

function ConfirmDialog({dialog, onResolve}) {
  const boxRef = useRef(null);
  useEffect(() => {
    if (!dialog) return;
    const t = setTimeout(() => boxRef.current?.querySelector('.confirm-ok')?.focus(), 20);
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); onResolve(false); }
      else if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); onResolve(true); }
    };
    document.addEventListener('keydown', onKey);
    return () => { clearTimeout(t); document.removeEventListener('keydown', onKey); };
  }, [dialog, onResolve]);
  if (!dialog) return null;
  return <div className="modal-backdrop confirm-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onResolve(false); }}>
    <div ref={boxRef} className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="muse-confirm-title" aria-describedby="muse-confirm-desc">
      <div className="confirm-head">
        <div className={`confirm-icon ${dialog.danger ? 'danger' : ''}`}>
          {dialog.danger ? <Icon name="alert" size={20}/> : <BrandMark size={20}/>}
        </div>
        <div>
          <h2 id="muse-confirm-title">{dialog.title}</h2>
          <small>Nexora Studio · 操作确认</small>
        </div>
        <IconButton icon="close" label="关闭" onClick={() => onResolve(false)}/>
      </div>
      <div className="confirm-body" id="muse-confirm-desc">{dialog.message}</div>
      <div className="confirm-foot">
        <Button onClick={() => onResolve(false)}>{dialog.cancelLabel}</Button>
        <Button className="confirm-ok" variant={dialog.danger ? 'danger-solid' : 'primary'} onClick={() => onResolve(true)}>{dialog.confirmLabel}</Button>
      </div>
    </div>
  </div>;
}

const paths = {
  dashboard:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  desk:'M3 4h18v12H3z M8 20h8 M12 16v4 M8 8h8 M8 12h5',
  calendar:'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M7 3v4 M17 3v4 M3 11h18 M8 15h2 M14 15h2',
  library:'M4 4h4v16H4z M11 4h4v16h-4z M18 4l3 15',
  page:'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h6',
  groups:'M8 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M2 21v-3a6 6 0 0 1 12 0v3 M16 4a4 4 0 0 1 0 8 M17 15a5 5 0 0 1 5 5v1',
  pool:'M4 4h6v6H4z M14 14h6v6h-6z M14 4h6v6h-6z M7 10v7h7 M10 7h4',
  account:'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 21v-2a8 8 0 0 1 16 0v2',
  image:'M3 3h18v18H3z M3 16l6-6 5 5 3-3 4 4 M16 7h.01',
  records:'M6 3h12v18H6z M9 7h6 M9 11h6 M9 15h4',
  refresh:'M20 7V3l-3 3a8 8 0 1 0 3 12 M20 3h-5 M4 17v4h5',
  chart:'M4 3v18h17 M8 17v-5 M13 17V8 M18 17V4',
  spark:'M12 3l2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z',
  settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M12 2v3 M12 19v3 M2 12h3 M19 12h3 M5 5l2 2 M17 17l2 2 M5 19l2-2 M17 7l2-2',
  logs:'M4 4h16v16H4z M8 8h8 M8 12h8 M8 16h5',
  plus:'M12 5v14 M5 12h14', search:'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M15 15l6 6',
  arrow:'M5 12h14 M13 6l6 6-6 6', download:'M12 3v12 M7 10l5 5 5-5 M4 17v4h16v-4',
  upload:'M12 16V4 M7 9l5-5 5 5 M4 17v4h16v-4', edit:'M4 16l12-12 4 4L8 20H4z M14 6l4 4',
  trash:'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M9 10v7 M15 10v7',
  close:'M6 6l12 12 M6 18L18 6', check:'M4 12l5 5L20 6', alert:'M12 3L2 21h20z M12 9v5 M12 18h.01',
  clock:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M12 7v5l3 2', play:'M7 4l14 8-14 8z',
  pause:'M8 4v16 M16 4v16', stop:'M5 5h14v14H5z', link:'M10 14l4-4 M8 16l-2 2a4 4 0 0 1-6-6l4-4 M16 8l2-2a4 4 0 0 1 6 6l-4 4',
  copy:'M9 8h11v13H9z M5 16H3V3h12v2', lock:'M5 10h14v11H5z M8 10V6a4 4 0 0 1 8 0v4 M12 14v3',
  folder:'M3 6h7l2 3h9v11H3z M3 6V4h7l2 2h7v3', globe:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18 M12 3c-5 5-5 13 0 18 M12 3c5 5 5 13 0 18',
  eye:'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  chevron:'M9 5l7 7-7 7', video:'M3 5h13v14H3z M16 10l6-4v12l-6-4', shield:'M12 2l9 4v6c0 6-9 10-9 10S3 18 3 12V6z M8 12l3 3 5-6',
  book:'M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z M4 18.5A2.5 2.5 0 0 1 6.5 16H20',
  timeline:'M4 4h16a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-13A1.5 1.5 0 0 1 4 4z M9 4v16 M15.5 4v16 M2.5 9.5h19 M2.5 14.5h19',
};
export function Icon({ name='page', size=18, ...props }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={paths[name] || paths.page}/></svg>; }
export function Button({icon,children,variant='',className='',...props}) {return <button className={`btn ${variant} ${className}`} type="button" {...props}>{icon && <Icon name={icon}/>}<span>{children}</span></button>;}
export function IconButton({icon,label,...props}) {return <button type="button" className="icon-btn" aria-label={label} title={label} {...props}><Icon name={icon}/></button>;}
export function Badge({children,tone=''}) {return <span className={`badge ${tone}`}>{children}</span>;}
export function Status({value}) { const tone = ['posted','verified','succeeded','ready','cached','synced'].includes(value)?'green':['armed','waiting_interval','running'].includes(value)?'blue':['failed','error','account_restricted'].includes(value)?'red':['needs_user','needs_review','awaiting_review','awaiting_manual','partial'].includes(value)?'orange':'';return <Badge tone={tone}>{humanStatus(value)}</Badge>;}
export function SectionHead({eyebrow,title,description,actions}) {return <div className="section-head"><div><div className="eyebrow">{eyebrow || 'NEXORA STUDIO'}</div><h1>{title}</h1>{description && <p>{description}</p>}</div><div className="head-actions">{actions}</div></div>;}
export function Card({title,description,actions,children,className='',...rest}) {return <section className={`card ${className}`} {...rest}>{(title||actions) && <div className="card-head"><div>{title && <h2>{title}</h2>}{description && <p>{description}</p>}</div>{actions && <div className="row">{actions}</div>}</div>}{children}</section>;}
export function Empty({icon='folder',title='这里还没有内容',description,action,compact=false}) {return <div className={`empty ${compact?'compact':''}`}><span className="empty-icon"><Icon name={icon} size={28}/></span><h3>{title}</h3>{description&&<p>{description}</p>}{action}</div>;}
export function Field({label,hint,children,className=''}) {return <label className={`field ${className}`}><span>{label}</span>{children}{hint&&<small>{hint}</small>}</label>;}
// V8.1.6: macOS-style toggle switch. The checkbox itself is styled by
// .mp-switch in styles.css, so it stays a real form control (submits
// 'on' when checked, like the old .check boxes it replaces).
export function Switch({name, defaultChecked, label, hint, onChange}) { return <label className="mp-switch"><input type="checkbox" name={name} defaultChecked={defaultChecked} onChange={onChange}/><span className="mp-switch-text"><span>{label}</span>{hint&&<small>{hint}</small>}</span></label>; }
// V8.1.8 倒计时小工具：显示值一律从调度器下发的真实时间派生
//（deriveJobCountdown，见 time.mjs），本地 1 秒 tick 只重渲染。
// CountdownText：毫秒 -> HH:MM:SS，已到期 / 无效显示 —，绝不显示 00:00:00。
export function CountdownText({ms}) { return <span className="countdown-text">{formatCountdownHMS(ms) ?? '—'}</span>; }
export function JobCountdown({job, nowMs, reasonText = '', intervalReadyAtMs = null}) {
  const d = deriveJobCountdown(job, {nowMs, reasonText, intervalReadyAtMs});
  if (d.kind === 'waiting' || d.kind === 'interval') {
    if (!d.countdownHMS) return <span className="job-countdown-due">{d.reason}</span>;
    return <span className="job-countdown">{d.label}：{d.countdownHMS}</span>;
  }
  if (d.kind === 'due-blocked') return <span className="job-countdown-due">{d.reason}</span>;
  if (d.kind === 'running') return <span className="job-phase">{d.phaseText}</span>;
  if (d.kind === 'posted') return <span className="job-phase">已发布</span>;
  return null;
}
export function Note({children,tone=''}) {return <div className={`note ${tone}`}><Icon name={tone==='warning'?'alert':'shield'} size={17}/><div>{children}</div></div>;}
export function Avatar({entity,size=40,onImageError}) {const src=entity?.avatarMedia?mediaURL(entity.avatarMedia):safeRemote(entity?.avatar);return <Media id="" src={src} className="avatar" style={{width:size,height:size}} onImageError={onImageError} fallback={<span>{(entity?.name || 'M').slice(0,1)}</span>}/>;}
export function Media({id,src,className='',fallback,style,onImageError,...props}) {const url=(src?safeMediaSrc(src):'')||(id?mediaURL(id):'');const[broken,setBroken]=useState(false);useEffect(()=>setBroken(false),[url]);return <div className={`media ${className}`} style={style}>{url&&!broken?<img src={url} loading="lazy" alt="" onError={()=>{setBroken(true);if(onImageError)onImageError(url);}} {...props}/>:fallback||<Icon name="image" size={28}/>}</div>;}
// V8.1.62: 帖文缩略图组件 —— 永远显示帖文实际素材的缩略图，绝不显示 Reels 自定义封面。
// 若旧帖文的视频真实缩略图尚未后台生成完成，直接用原生 <video preload="metadata"> 展示视频首帧，零等待切换。
export function PostThumb({post,className='',fallback,style}) {
  const thumbId = postDisplayThumb(post);
  const mode = resolvePublishModeForView(post || {});
  const isVideo = Boolean(post?.mediaId && post?.mediaAvailable !== false && (String(post?.mediaMime || '').startsWith('video/') || mode === 'video' || mode === 'reels'));
  const videoSrc = !thumbId && isVideo ? `${mediaURL(post.mediaId)}#t=0.1` : '';
  const [videoBroken, setVideoBroken] = useState(false);
  useEffect(() => setVideoBroken(false), [videoSrc]);
  if (thumbId) return <Media id={thumbId} className={className} style={style} fallback={fallback}/>;
  if (videoSrc && !videoBroken) {
    return <div className={`media ${className}`} style={style}><video className="post-video-thumb" src={videoSrc} muted playsInline preload="metadata" onError={() => setVideoBroken(true)}/></div>;
  }
  return <Media id="" className={className} style={style} fallback={fallback}/>;
}
export function Kpi({label,value,sub,icon,color=''}) {return <div className="kpi"><div className="row"><span>{label}</span><span className={`kpi-icon ${color}`}><Icon name={icon||'chart'}/></span></div><strong>{value}</strong><small>{sub}</small></div>;}
export function Table({headers,children,empty}) {return <div className="table-wrap"><table><thead><tr>{headers.map((h,i)=><th key={i}>{h}</th>)}</tr></thead><tbody>{children}</tbody></table>{empty}</div>;}
export function Search({value,onChange,placeholder='搜索…'}) {return <div className="search"><Icon name="search"/><input value={value} onChange={e=>onChange(e.target.value)} placeholder={placeholder}/></div>;}
export function Selection({checked,onChange,disabled,label}) {return <label className={`selection ${disabled?'disabled':''}`}><input type="checkbox" checked={!!checked} onChange={onChange} disabled={disabled}/><span>{label}</span></label>;}
export function Modal({title,description,children,onClose,onSubmit,submitLabel='保存',submitVariant='primary',submitStyle,submitDisabled=false,wide=false,footer,initialFocus}) {
  const [error,setError]=useState('');const [saving,setSaving]=useState(false);const ref=useRef(null);const current=useRef({onClose,saving});current.current={onClose,saving};
  useEffect(()=>{const previous=document.activeElement;const el=ref.current;const bodyEl=el?.querySelector('.modal-body');if(bodyEl)bodyEl.scrollTop=0;const timer=setTimeout(()=>{const focusTarget=(initialFocus?el?.querySelector(initialFocus):el?.querySelector('.modal-body input:not([type=hidden]),.modal-body textarea,.modal-body select,.modal-body button')||el?.querySelector('button'));focusTarget?.focus({preventScroll:true});if(bodyEl)bodyEl.scrollTop=0;},30);const key=e=>{if(e.key==='Escape'&&!current.current.saving){e.preventDefault();current.current.onClose();}if(e.key==='Tab'){const nodes=[...el.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')];const first=nodes[0],last=nodes[nodes.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus()}}};document.addEventListener('keydown',key);return()=>{clearTimeout(timer);document.removeEventListener('keydown',key);previous?.focus?.();}},[]);
  const submit=async e=>{e.preventDefault();if(saving)return;setError('');setSaving(true);try{await onSubmit(new FormData(e.currentTarget));}catch(err){setError(err.message||'保存失败，请重试。')}finally{setSaving(false)}};
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!saving)onClose()}}><div ref={ref} className={`modal ${wide?'wide':''}`} role="dialog" aria-modal="true" aria-label={title}><form onSubmit={onSubmit?submit:e=>e.preventDefault()}><div className="modal-head"><div><h2>{title}</h2>{description&&<p>{description}</p>}</div><IconButton icon="close" label="关闭" onClick={onClose} disabled={saving}/></div><div className="modal-body">{children}{error&&<div className="form-error" role="alert">{error}</div>}</div><div className="modal-foot">{footer}<span className="spacer"/><Button onClick={onClose} disabled={saving}>{onSubmit?'取消':'关闭'}</Button>{onSubmit&&<Button variant={submitVariant} type="submit" style={submitStyle} disabled={saving||submitDisabled}>{saving?'正在保存…':submitLabel}</Button>}</div></form></div></div>;
}
export function TaskProgress({tasks,compact=false}) {const {run}=useMuse();const stamp=t=>{const v=Date.parse(t.created||t.updated||t.startedAt||'');return Number.isFinite(v)?v:0;};const shown=tasks.map((t,i)=>({t,i})).sort((a,b)=>(stamp(b.t)-stamp(a.t))||(a.i-b.i)).map(x=>x.t).slice(0,compact?3:30);return <div className="task-list">{shown.map(task=>{const running=['queued','running'].includes(task.status),rows=task.results||[],done=task.completed??rows.length,total=task.total||0;return <div key={task.id||task.taskId} className="task-item"><div className="row"><span className={`task-dot ${running?'active':''}`}/><strong>{({login:'账号验证',login_all:'逐个验证账号','login-all':'逐个验证账号','switch-identity':'切换身份','list-identities':'读取可切换身份',metrics:'互动采集',collect:'互动采集',publish:'发布任务','recover-link':'补录已发布链接','recheck-link':'重新核查链接',prepare:'准备发布',media:'素材同步','nurture-media':'养号素材同步','nurture-browse':'个人号养号浏览','nurture-post':'个人号养号发帖',avatars:'头像同步','capture-avatar':'账号头像同步'}[task.type]||task.type||'后台任务')}</strong><Status value={task.status}/><span className="spacer"/>{running&&<Button icon="stop" variant="small danger" onClick={()=>run('tasks:cancel',{id:task.id||task.taskId,force:true},'已强制停止任务')}>强制停止</Button>}</div><p>{task.message||'等待执行'}</p>{task.steps?.length>0&&<ol className="task-steps" aria-label="自动化操作步骤">{task.steps.slice(-5).map((entry,i)=><li key={`${entry.at}-${i}`}><span>{entry.at?new Date(entry.at).toLocaleTimeString()+' · ':''}{entry.label}</span></li>)}</ol>}{running&&task.accountId&&['login','login-all','open','collect','publish','capture-avatar','nurture-browse','nurture-post'].includes(task.type)&&<Button icon="eye" variant="small ghost" onClick={()=>run('accounts:focus',{id:task.accountId})}>查看操作窗口</Button>}{total>0&&<><progress value={Math.min(done,total)} max={total}/><small>已处理 {done} / {total}{rows.length>0&&` · 完整 ${rows.filter(r=>r.status==='succeeded').length} · 部分 ${rows.filter(r=>r.status==='partial').length} · 失败 ${rows.filter(r=>r.status==='failed').length}`}</small></>}</div>})}{!shown.length&&<Empty compact title="没有后台任务" description="启动账号验证、采集或发布后，进度会显示在这里。"/>}</div>;}
export function groupsForKind(state, kind) {
  const custom = Array.isArray(state?.settings?.customGroups?.[kind]) ? state.settings.customGroups[kind] : [];
  const used = (state?.[kind] || []).map(x => String(x?.group || '').trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const name of [...custom, ...used]) {
    const clean = String(name || '').trim();
    if (!clean || clean === '未分组' || clean === '全部' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}
const GROUP_KIND_META = {
  posts: {label: '帖文库', unit: '条帖文'},
  groups: {label: '小组管理', unit: '个小组'},
  accounts: {label: '账号管理', unit: '个账号'},
};
export function GroupManagerModal({kind = 'posts', onClose}) {
  const {state, perform, notify, confirm} = useMuse();
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState('');
  const [editValue, setEditValue] = useState('');
  const [busy, setBusy] = useState(false);
  const meta = GROUP_KIND_META[kind] || GROUP_KIND_META.posts;
  const rows = state?.[kind] || [];
  const groups = groupsForKind(state, kind);
  const countOf = name => rows.filter(r => String(r?.group || '').trim() === name).length;
  const ungroupedCount = rows.filter(r => !String(r?.group || '').trim()).length;
  async function addGroup() {
    const clean = newName.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      await perform('groups:manage', {kind, action: 'add', name: clean}, `已创建分组“${clean}”`);
      setNewName('');
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }
  async function commitRename(oldName) {
    const next = editValue.trim();
    if (!next || next === oldName) { setEditing(''); return; }
    setBusy(true);
    try {
      const r = await perform('groups:manage', {kind, action: 'rename', name: oldName, newName: next}, `已将分组“${oldName}”重命名为“${next}”`);
      setEditing('');
      if (r?.updatedCount) notify(`已同步更新 ${r.updatedCount} ${meta.unit}的分组`);
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }
  async function removeGroup(name) {
    const cnt = countOf(name);
    const ok = await confirm(
      cnt > 0
        ? `确定删除分组“${name}”吗？\n\n该分组里的 ${cnt} ${meta.unit}不会被删除，会自动移回“未分组”。`
        : `确定删除空分组“${name}”吗？`,
      {title: '删除分组', confirmLabel: '确认删除', danger: true}
    );
    if (!ok) return;
    setBusy(true);
    try {
      await perform('groups:manage', {kind, action: 'delete', name}, cnt > 0 ? `已删除分组“${name}”，${cnt} ${meta.unit}已移回未分组` : `已删除分组“${name}”`);
    } catch (e) { notify(e.message, 'error'); }
    finally { setBusy(false); }
  }
  return <Modal title={`分组设置 · ${meta.label}`} description={`在这里新建、重命名或删除${meta.label}的分组。未选择分组的条目会自动归在“未分组”中。`} onClose={onClose}>
    <div className="stack">
      <div className="input-action">
        <input value={newName} onChange={e => setNewName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addGroup(); } }} placeholder={`输入新分组名称（例如：主推 / 常用 / 备用）`} maxLength={40} disabled={busy}/>
        <Button icon="plus" variant="primary" disabled={busy || !newName.trim()} onClick={addGroup}>新建分组</Button>
      </div>
      <div className="group-manager-list">
        <div className="group-manager-row muted-row">
          <div className="row"><Icon name="folder" size={16}/><strong>未分组</strong><Badge>系统默认</Badge></div>
          <span className="spacer"/>
          <small>{ungroupedCount} {meta.unit}</small>
        </div>
        {groups.map(name => <div key={name} className="group-manager-row">
          {editing === name ? <>
            <input className="group-rename-input" value={editValue} onChange={e => setEditValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitRename(name); } else if (e.key === 'Escape') setEditing(''); }} maxLength={40} autoFocus disabled={busy}/>
            <Button variant="small primary" disabled={busy || !editValue.trim()} onClick={() => commitRename(name)}>保存</Button>
            <Button variant="small ghost" disabled={busy} onClick={() => setEditing('')}>取消</Button>
          </> : <>
            <div className="row"><Icon name="folder" size={16}/><strong>{name}</strong></div>
            <span className="spacer"/>
            <small>{countOf(name)} {meta.unit}</small>
            <Button icon="edit" variant="small ghost" disabled={busy} onClick={() => { setEditing(name); setEditValue(name); }}>重命名</Button>
            <IconButton icon="trash" label={`删除分组 ${name}`} disabled={busy} onClick={() => removeGroup(name)}/>
          </>}
        </div>)}
        {!groups.length && <p className="muted" style={{padding: '12px 4px', margin: 0}}>还没有自定义分组。在上方输入名字点“新建分组”，就可以在列表和编辑框里直接下拉选择了。</p>}
      </div>
      <Note>删除分组不会删除里面的内容，原有条目会自动移回“未分组”。重命名分组时，所有已归类的条目会自动同步到新名称。</Note>
    </div>
  </Modal>;
}
export function DateText({value,zone,options}) {return <time dateTime={value||undefined}>{displayDate(value,zone,options)}</time>;}
export function groupCountsForKind(state, kind) {
  const counts = {};
  for (const row of state?.[kind] || []) {
    const g = String(row?.group || '').trim();
    if (g) counts[g] = (counts[g] || 0) + 1;
  }
  return counts;
}
// V8.1.5 / V8.1.15 / V8.1.20 / V8.1.90: 自定义 macOS 风格日期选择器与智能分组/专页下拉菜单（彻底替代原生弹窗）。
export { default as DateTimePicker } from './DateTimePicker.jsx';
export { default as DatePicker, DateRangePresets } from './DatePicker.jsx';
export { default as SmartGroupSelect, SmartSelect, SmartPageSelect } from './GroupSelect.jsx';
