'use strict';
// V8.1.12 B 路：匿名采集已删除 —— 这里不再有任何匿名网络请求
// （原匿名读取函数及其 HTTP 400 / 登录墙分类、诊断函数已全部删除），
// 也不再有 Python 子进程。
// 本模块只剩两类纯逻辑，供已登录账号浏览器采集复用：
// 1) FacebookHTMLParser + extractPartialMetrics：解析已登录浏览器里
//    已加载页面的 HTML（page.content()），补 DOM 漏掉的互动数；
//    只信任能关联到目标帖文 ID 的候选，缺失绝不写 0。
// 2) validatePostUrl / postIdFromUrl / guessType / inCollectRange：
//    链接校验与采集范围判断。
//
// 铁律（与浏览器采集共用）：
// - 三项齐全才算数，缺失绝不写 0。
// - 候选无法关联到目标帖文时拒绝猜测。
// - 发布时间取不到就留空，不编造。
const ID_KEYS = ['storyFBID', 'story_fbid', 'post_id', 'fbid', 'legacy_fbid', 'id', 'story_id', 'videoID', 'video_id'];

// 校验待采集的帖文 URL：合法性、协议/域名、路径、URL 编码、错误参数。
// 返回 {ok, url, error, reason}；ok 为 false 时 url 为 ''。
function validatePostUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return {ok: false, url: '', error: '缺少帖文链接。', reason: 'empty-url'};
  let u;
  try { u = new URL(raw); } catch { return {ok: false, url: '', error: '帖文链接格式无效。', reason: 'bad-url'}; }
  if (u.protocol !== 'https:') return {ok: false, url: '', error: '帖文链接必须使用 https。', reason: 'bad-protocol'};
  if (u.username || u.password) return {ok: false, url: '', error: '帖文链接中不得带有账号信息。', reason: 'credentials-in-url'};
  if (u.port && u.port !== '443') return {ok: false, url: '', error: '帖文链接端口无效。', reason: 'bad-port'};
  const host = u.hostname.toLowerCase();
  if (!(host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch' || host.endsWith('.fb.watch'))) {
    return {ok: false, url: '', error: '不是 Facebook 帖文链接。', reason: 'bad-host'};
  }
  try { decodeURIComponent(u.pathname + u.search); } catch {
    return {ok: false, url: '', error: '帖文链接 URL 编码无效。', reason: 'bad-encoding'};
  }
  const path = u.pathname.toLowerCase();
  if (path.startsWith('/login') || path.includes('/checkpoint/')) {
    return {ok: false, url: '', error: '该链接指向登录/验证页，不是帖文。', reason: 'login-url'};
  }
  for (const key of ['story_fbid', 'fbid', 'v']) {
    const v = u.searchParams.get(key);
    if (v != null && !/^\d+$/.test(v)) return {ok: false, url: '', error: `帖文链接参数 ${key} 不是有效帖文 ID。`, reason: 'bad-param'};
  }
  return {ok: true, url: u.href, error: '', reason: ''};
}

function numberValue(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') return value >= 0 ? Math.trunc(value) : null;
  const text = String(value).replace(/[,，\s]/g, '').trim().toLowerCase();
  try {
    if (/[亿億]/.test(text)) return Math.round(parseFloat(text.replace(/[亿億]/g, '')) * 1e8);
    if (/[万萬]/.test(text)) return Math.round(parseFloat(text.replace(/[万萬]/g, '')) * 1e4);
    if (text.endsWith('k')) return Math.round(parseFloat(text.slice(0, -1)) * 1000);
    if (text.endsWith('m')) return Math.round(parseFloat(text.slice(0, -1)) * 1e6);
    const n = parseFloat(text);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
  } catch { return null; }
}
function deepGet(obj, ...keys) {
  for (const key of keys) { if (!obj || typeof obj !== 'object') return null; obj = obj[key]; }
  return obj;
}
function firstNonNull(...items) { for (const x of items) if (x != null) return x; return null; }

function extractViewsFromObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const parseTextViews = raw => {
    if (typeof raw !== 'string') return null;
    const m = raw.match(/(\d[\d,.\s]*[kKmMbB千万億亿]?)/);
    return m ? numberValue(m[1]) : null;
  };
  // V8.1.94: 同一 Reels/视频节点可能同时携带较小的 legacy video_view_count（如 3 秒/部分统计）与真实的 play_count / fb_reel_play_count；
  // 在同节点所有播放/观看字段中取最大值，避免 firstNonNull 停在偏小的旧字段上！
  const candidates = [
    numberValue(obj.play_count),
    numberValue(deepGet(obj, 'play_count', 'count')),
    numberValue(obj.fb_reel_play_count),
    numberValue(deepGet(obj, 'fb_reel_play_count', 'count')),
    numberValue(obj.reel_play_count),
    numberValue(deepGet(obj, 'reel_play_count', 'count')),
    numberValue(obj.video_play_count),
    numberValue(obj.total_play_count),
    numberValue(obj.play_count_reduced),
    numberValue(obj.unified_play_count),
    numberValue(obj.video_view_count),
    numberValue(deepGet(obj, 'video_view_count', 'count')),
    numberValue(obj.video_view_count_reduced),
    numberValue(obj.view_count_reduced),
    numberValue(obj.view_count),
    numberValue(obj.views_count),
    numberValue(obj.playCount),
    numberValue(obj.viewCount),
    parseTextViews(obj.play_count_text),
    parseTextViews(obj.video_view_count_text),
    parseTextViews(obj.views_text),
    numberValue(deepGet(obj, 'video', 'play_count')),
    numberValue(deepGet(obj, 'video', 'fb_reel_play_count')),
    numberValue(deepGet(obj, 'video', 'video_view_count')),
    numberValue(deepGet(obj, 'video', 'play_count_reduced')),
    numberValue(deepGet(obj, 'video', 'video_view_count_reduced')),
    numberValue(deepGet(obj, 'playback_video', 'play_count')),
    numberValue(deepGet(obj, 'playback_video', 'video_view_count')),
    numberValue(deepGet(obj, 'playback_video', 'play_count_reduced')),
    numberValue(deepGet(obj, 'short_form_video_context', 'play_count')),
    numberValue(deepGet(obj, 'short_form_video_context', 'video', 'play_count')),
    numberValue(deepGet(obj, 'short_form_video_context', 'video', 'video_view_count')),
    numberValue(deepGet(obj, 'short_form_video_context', 'video', 'play_count_reduced')),
    numberValue(deepGet(obj, 'short_form_video_context', 'playback_video', 'play_count')),
    numberValue(deepGet(obj, 'short_form_video_context', 'playback_video', 'video_view_count')),
    numberValue(deepGet(obj, 'creation_story', 'short_form_video_context', 'video', 'play_count')),
    numberValue(deepGet(obj, 'creation_story', 'short_form_video_context', 'playback_video', 'play_count')),
  ].filter(v => v != null && Number.isFinite(v) && v >= 0);
  if (!candidates.length) return null;
  return Math.max(...candidates);
}

// V8.1.94: 物理常识底线校验 —— Facebook 帖文/Reels 观看量绝不可能低于点赞数（每个点赞用户必然观看过该帖）；
// 当候选用观看量 < 点赞数（或无点赞时 < 分享数）时，判定该观看量来源失真/错串，拒绝采用！
function sanitizePlausibleViews(views, { likes = null, shares = null } = {}) {
  const v = numberValue(views);
  if (v == null) return null;
  const l = numberValue(likes);
  if (l != null && l > 0 && v < l) return null;
  const sh = numberValue(shares);
  if (l == null && sh != null && sh > 0 && v < sh) return null;
  return v;
}

function hasOwnConflictingVideoId(obj, targetId) {
  if (!targetId || !obj || typeof obj !== 'object') return false;
  const ids = [
    obj.video_id,
    obj.videoID,
    deepGet(obj, 'video', 'id'),
    deepGet(obj, 'video', 'video_id'),
    deepGet(obj, 'playback_video', 'id'),
    deepGet(obj, 'short_form_video_context', 'video', 'id'),
    deepGet(obj, 'short_form_video_context', 'playback_video', 'id'),
  ];
  if (obj.id != null && (obj.play_count != null || obj.video_view_count != null || obj.playable_url != null || obj.browser_native_sd_url != null || obj.browser_native_hd_url != null)) {
    ids.push(obj.id);
  }
  return ids.some(raw => {
    const s = String(raw ?? '').trim();
    return /^\d{6,}$/.test(s) && s !== targetId;
  });
}

function extractViewsFromAncestors(ancestors, targetId = '') {
  const found = [];
  for (const node of (ancestors || []).slice(-6).reverse()) {
    if (targetId && hasOwnConflictingVideoId(node, targetId)) continue;
    const v = extractViewsFromObject(node);
    if (v != null) found.push(v);
  }
  return found.length ? Math.max(...found) : null;
}

function parseFeedback(feedback) {
  const fields = {likes: null, comments: null, shares: null, views: null};
  if (!feedback || typeof feedback !== 'object') return fields;
  const adaptive = feedback.adaptive_ufi_action_renderers;
  if (Array.isArray(adaptive)) {
    for (const action of adaptive) {
      const af = deepGet(action, 'feedback');
      if (!af || typeof af !== 'object') continue;
      const mapping = {
        likes: numberValue(deepGet(af, 'reaction_count', 'count')),
        comments: numberValue(deepGet(af, 'comment_rendering_instance', 'comments', 'total_count')),
        shares: numberValue(deepGet(af, 'share_count', 'count')),
        views: extractViewsFromObject(af),
      };
      for (const [key, value] of Object.entries(mapping)) if (value != null) fields[key] = value;
    }
  }
  const normal = {
    likes: firstNonNull(numberValue(deepGet(feedback, 'reaction_count', 'count')), numberValue(deepGet(feedback, 'unified_reactors', 'count')), numberValue(deepGet(feedback, 'reactors', 'count')), numberValue(deepGet(feedback, 'likers', 'count'))),
    comments: firstNonNull(numberValue(deepGet(feedback, 'comment_count', 'total_count')), numberValue(deepGet(feedback, 'comment_rendering_instance', 'comments', 'total_count')), numberValue(deepGet(feedback, 'comments_count_summary_renderer', 'feedback', 'comment_rendering_instance', 'comments', 'total_count')), numberValue(deepGet(feedback, 'top_level_comments', 'total_count')), numberValue(feedback.total_comment_count)),
    shares: firstNonNull(numberValue(deepGet(feedback, 'share_count', 'count')), numberValue(feedback.share_count_reduced)),
    views: extractViewsFromObject(feedback),
  };
  for (const [key, value] of Object.entries(normal)) if (fields[key] == null) fields[key] = value;
  return fields;
}
function validTs(value) {
  const ts = Number(value);
  if (!Number.isFinite(ts)) return null;
  return ts >= 946684800 && ts <= Math.floor(Date.now() / 1000) + 86400 ? Math.trunc(ts) : null;
}
function postIdFromUrl(url) {
  try {
    const u = new URL(url), q = u.searchParams;
    for (const key of ['story_fbid', 'fbid', 'v']) { const v = q.get(key); if (v && /^\d+$/.test(v)) return v; }
    for (const re of [/\/reels?\/(\d+)/, /\/videos\/(?:[^/]+\/)?(\d+)/, /\/posts\/(\d+)/, /\/photos\/(?:[^/]+\/)*(\d+)/, /\/watch\/(\d+)/]) {
      const m = u.pathname.match(re); if (m) return m[1];
    }
  } catch {}
  return '';
}
function guessType(url) {
  const path = (() => { try { return new URL(url).pathname.toLowerCase(); } catch { return ''; } })();
  if (/\/reels?\//.test(path)) return 'REELS';
  if (/\/videos?\//.test(path) || path.startsWith('/watch')) return 'VIDEO';
  if (path.includes('/photo') || /fbid=/.test(url.toLowerCase())) return 'PHOTO';
  if (path.includes('/groups/')) return 'GROUP';
  return 'POST';
}
const URL_KEYS = ['url', 'permalink_url', 'story_permalink_url', 'canonical_url', 'wwwURL', 'shareable_url'];
const NESTED_VIDEO_PATHS = [
  ['video', 'id'], ['video', 'video_id'],
  ['playback_video', 'id'],
  ['media', 'id'],
  ['short_form_video_context', 'video', 'id'],
  ['short_form_video_context', 'playback_video', 'id'],
  ['creation_story', 'short_form_video_context', 'video', 'id'],
  ['creation_story', 'short_form_video_context', 'playback_video', 'id'],
];
const NESTED_STORY_PATHS = [
  ['creation_story', 'id'], ['creation_story', 'legacy_fbid'],
  ['story', 'id'], ['story', 'legacy_fbid'],
];
function checkAncestorsForId(ancestors, targetId) {
  if (!targetId) return false;
  for (const node of ancestors.slice(-12).reverse()) {
    if (!node || typeof node !== 'object') continue;
    for (const key of ID_KEYS) if (String(node[key] ?? '') === targetId) return true;
    for (const key of URL_KEYS) {
      const v = node[key]; if (typeof v === 'string' && v.includes(targetId)) return true;
    }
    for (const p of [...NESTED_VIDEO_PATHS, ...NESTED_STORY_PATHS]) {
      if (String(deepGet(node, ...p) ?? '') === targetId) return true;
    }
  }
  return false;
}
function checkAncestorsForConflictingId(ancestors, targetId, kind) {
  if (!targetId) return false;
  const isVideo = kind === 'REELS' || kind === 'VIDEO';
  const explicitKeys = isVideo ? ['videoID', 'video_id'] : ['storyFBID', 'story_fbid', 'post_id'];
  for (const node of ancestors.slice(-12).reverse()) {
    if (!node || typeof node !== 'object') continue;
    for (const key of explicitKeys) {
      const v = String(node[key] ?? '').trim();
      if (/^\d{6,}$/.test(v) && v !== targetId) return true;
    }
    if (isVideo) {
      for (const p of NESTED_VIDEO_PATHS) {
        const v = String(deepGet(node, ...p) ?? '').trim();
        if (/^\d{6,}$/.test(v) && v !== targetId) return true;
      }
    }
    for (const key of URL_KEYS) {
      const raw = node[key];
      if (typeof raw !== 'string' || !raw.includes('facebook.com')) continue;
      if (isVideo) {
        const g = guessType(raw);
        if (g !== 'REELS' && g !== 'VIDEO') continue;
      }
      const pid = postIdFromUrl(raw);
      if (pid && /^\d{6,}$/.test(pid) && pid !== targetId) return true;
    }
  }
  return false;
}
function locateTimestamp(ancestors) {
  for (const obj of ancestors.slice(-7).reverse()) {
    if (!obj || typeof obj !== 'object') continue;
    for (const v of [deepGet(obj, 'creation_story', 'creation_time'), deepGet(obj, 'currMedia', 'creation_story', 'creation_time'), deepGet(obj, 'currMedia', 'creation_time'), deepGet(obj, 'video', 'creation_time'), obj.creation_time, deepGet(obj, 'metadata', 'story', 'creation_time'), obj.publish_time]) {
      const ts = validTs(v); if (ts != null) return ts;
    }
    const metadata = firstNonNull(obj.metadata, deepGet(obj, 'comet_sections', 'context_layout', 'story', 'comet_sections', 'metadata'), deepGet(obj, 'context_layout', 'story', 'comet_sections', 'metadata'));
    if (Array.isArray(metadata)) for (const node of metadata) { const ts = validTs(deepGet(node, 'story', 'creation_time')); if (ts) return ts; }
  }
  return null;
}
function formatTimestamp(ts) {
  if (ts == null) return '';
  try { return new Date(ts * 1000).toISOString(); } catch { return ''; }
}

// Range selector for collection: 'today' is the calendar day in the
// workspace timezone; a number is the last N days; 'all' takes everything.
// Records without a publish date never match a limited range.
function inCollectRange(publishedISO, range, timezone = 'Europe/Athens', nowMs = Date.now()) {
  if (!range || range === 'all') return true;
  const t = Date.parse(publishedISO || '');
  if (!Number.isFinite(t)) return false;
  if (range === 'today') {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'});
      return fmt.format(new Date(t)) === fmt.format(new Date(nowMs));
    } catch { return t >= nowMs - 86400000; }
  }
  const days = Number(range);
  if (!Number.isFinite(days) || days <= 0) return true;
  return t >= nowMs - days * 86400000;
}

class FacebookHTMLParser {
  constructor(url) {
    this.url = url;
    this.targetId = postIdFromUrl(url);
    this.kind = guessType(url);
    this.candidates = [];
    this.timeCandidates = [];
    this.scriptCount = 0;
  }
  add(candidate) { if (candidate && [candidate.likes, candidate.comments, candidate.shares].filter(v => v != null).length) this.candidates.push(candidate); }
  addTime(ts, source, weight, matched) {
    const parsed = validTs(ts);
    if (parsed == null) return;
    this.timeCandidates.push({timestamp: parsed, source, weight: weight + (matched ? 80 : 0), matched: !!matched});
  }
  walkJson(obj, path = '', ancestors = [], depth = 0) {
    if (depth > 64) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) { const v = obj[i]; if (v && typeof v === 'object') this.walkJson(v, `${path}[${i}]`, ancestors, depth + 1); }
      return;
    }
    if (!obj || typeof obj !== 'object') return;
    const parents = [...ancestors.slice(-11), obj];
    const postMatch = checkAncestorsForId(parents, this.targetId);
    const conflictingId = !postMatch && checkAncestorsForConflictingId(parents, this.targetId, this.kind);
    const postTime = locateTimestamp(parents);
    const ownVideoConflict = hasOwnConflictingVideoId(obj, this.targetId);
    const ancestorViews = ownVideoConflict ? null : extractViewsFromAncestors(parents, this.targetId);
    const renderer = obj.comet_ufi_summary_and_actions_renderer;
    if (renderer && typeof renderer === 'object' && renderer.feedback) {
      const m = parseFeedback(renderer.feedback);
      if (m.views == null && ancestorViews != null) m.views = ancestorViews;
      this.add({...m, source: 'comet_ufi_json', path: path + '.comet_ufi_summary_and_actions_renderer', postMatch: postMatch && !ownVideoConflict, conflictingId: conflictingId || ownVideoConflict, postTime});
    }
    const reelBtn = obj.fb_reel_react_button, fb = obj.feedback;
    if (reelBtn && typeof reelBtn === 'object' && fb && typeof fb === 'object') {
      const pf = parseFeedback(fb);
      const reelViewsList = [extractViewsFromObject(reelBtn), extractViewsFromObject(deepGet(reelBtn, 'story')), pf.views, ancestorViews].filter(v => v != null);
      this.add({
        likes: firstNonNull(numberValue(deepGet(reelBtn, 'story', 'feedback', 'unified_reactors', 'count')), numberValue(deepGet(reelBtn, 'story', 'feedback', 'reaction_count', 'count')), pf.likes),
        comments: firstNonNull(numberValue(fb.total_comment_count), pf.comments),
        shares: firstNonNull(numberValue(fb.share_count_reduced), pf.shares),
        views: reelViewsList.length ? Math.max(...reelViewsList) : null,
        source: 'FBReels_json', path, postMatch: postMatch && !ownVideoConflict, conflictingId: conflictingId || ownVideoConflict, postTime,
      });
    }
    const ur = obj.ufi_renderer;
    if (ur && typeof ur === 'object') {
      const outer = ur.feedback, inner = deepGet(outer, 'comet_ufi_summary_and_actions_renderer', 'feedback');
      if (inner && typeof inner === 'object') {
        const m = parseFeedback(inner);
        m.comments = firstNonNull(numberValue(deepGet(outer, 'total_comment_count')), m.comments);
        if (m.views == null) m.views = firstNonNull(extractViewsFromObject(outer), ancestorViews);
        this.add({...m, source: 'ufi_renderer_json', path, postMatch: postMatch && !ownVideoConflict, conflictingId: conflictingId || ownVideoConflict, postTime});
      }
    }
    if ((obj.reaction_count && typeof obj.reaction_count === 'object') || (obj.unified_reactors && typeof obj.unified_reactors === 'object') || (obj.share_count && typeof obj.share_count === 'object' && obj.comment_rendering_instance && typeof obj.comment_rendering_instance === 'object')) {
      const m = parseFeedback(obj);
      if (m.views == null && ancestorViews != null) m.views = ancestorViews;
      this.add({...m, source: 'raw_feedback_json', path, postMatch: postMatch && !ownVideoConflict, conflictingId: conflictingId || ownVideoConflict, postTime});
    }
    const directViews = ownVideoConflict ? null : extractViewsFromObject(obj);
    if (directViews != null && postMatch && !conflictingId && !/comment_list|comment_replies|recommended|related|next_video|audio_attribution/i.test(path)) {
      if (!Array.isArray(this.viewCandidates)) this.viewCandidates = [];
      this.viewCandidates.push({views: directViews, postMatch: true, source: 'video_views_json', path});
    }
    // Independent publish-time walk: only times near a node that can be
    // tied to this post (or, for the photo viewer, the main media node).
    for (const key of ['creation_time', 'publish_time', 'published_time', 'datePublished', 'uploadDate']) {
      if (obj[key] != null) {
        const low = path.toLowerCase();
        let weight = 80;
        if (low.includes('creation_story')) weight = 100;
        else if (low.includes('currmedia') || low.includes('currentmedia')) weight = 90;
        else if (low.includes('comment') || low.includes('recommend') || low.includes('related')) continue;
        this.addTime(obj[key], `${path}.${key}`, weight, postMatch);
      }
    }
    for (const [key, val] of Object.entries(obj)) {
      if (val && typeof val === 'object') this.walkJson(val, path ? `${path}.${key}` : key, parents, depth + 1);
    }
  }
  choose() {
    const complete = this.candidates.filter(c => c.likes != null && c.comments != null && c.shares != null);
    if (!complete.length) {
      const best = this.candidates.length ? Math.max(...this.candidates.map(c => [c.likes, c.comments, c.shares].filter(v => v != null).length)) : 0;
      throw new Error(`后台读取未找到同一帖文的完整三项互动量（最完整 ${best}/3，候选 ${this.candidates.length} 个，JSON 脚本 ${this.scriptCount} 个）。可能需要登录，或帖文不公开。`);
    }
    let pool = complete;
    const matched = complete.filter(c => c.postMatch);
    if (matched.length) pool = matched;
    const specific = pool.filter(c => ['FBReels_json', 'comet_ufi_json', 'ufi_renderer_json'].includes(c.source));
    if (specific.length) pool = specific;
    const score = c => [c.likes, c.comments, c.shares].filter(v => v != null).length * 15 + (c.postMatch ? 200 : 0) + (c.source === 'FBReels_json' ? 40 : c.source === 'comet_ufi_json' ? 30 : c.source === 'ufi_renderer_json' ? 25 : 7) + (c.postTime != null ? 3 : 0) - (/attached_story|comment_list|comment_replies|feedbackcomment/i.test(c.path) ? 200 : 0);
    const best = Math.max(...pool.map(score));
    const leaders = pool.filter(c => score(c) === best);
    const trios = new Set(leaders.map(c => [c.likes, c.comments, c.shares].join('/')));
    if (trios.size > 1) throw new Error('后台读取发现同等可信但数值不同的互动量，拒绝猜测。');
    const chosen = leaders[0];
    if (!matched.length) {
      const conflicting = new Set(complete.map(c => [c.likes, c.comments, c.shares].join('/')));
      if (conflicting.size > 1) throw new Error('同页存在多个互动量且无法关联目标帖文，拒绝写入。');
    }
    let postTime = chosen.postTime || null, timeSource = chosen.postTime ? '互动量相邻 JSON' : '未取到';
    if (this.timeCandidates.length) {
      let items = this.timeCandidates;
      if (items.some(x => x.matched)) items = items.filter(x => x.matched);
      const top = Math.max(...items.map(x => x.weight));
      const winners = items.filter(x => x.weight === top);
      const stamps = new Set(winners.map(x => x.timestamp));
      if (stamps.size === 1) {
        const winner = winners[0];
        if (postTime == null || winner.matched || this.kind === 'REELS' || this.kind === 'VIDEO') { postTime = winner.timestamp; timeSource = winner.source; }
      }
    }
    const plausibleMatchedViews = [
      chosen.views,
      ...(this.viewCandidates || []).map(v => v.views),
      ...this.candidates.filter(c => c.postMatch && c.views != null).map(c => c.views),
    ]
      .map(v => sanitizePlausibleViews(v, { likes: chosen.likes, shares: chosen.shares }))
      .filter(v => v != null);
    const resolvedViews = plausibleMatchedViews.length ? Math.max(...plausibleMatchedViews) : null;
    return {likes: chosen.likes, comments: chosen.comments, shares: chosen.shares, views: resolvedViews, postTime: formatTimestamp(postTime), timeSource, source: chosen.source, matchedId: chosen.postMatch, type: this.kind, candidateCount: this.candidates.length, jsonScripts: this.scriptCount};
  }
  walkHtml(html) {
    const scripts = [];
    const re = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) scripts.push(m[1]);
    this.scriptCount = scripts.length;
    for (const raw of scripts) {
      if (!/(comet_ufi_summary_and_actions_renderer|fb_reel_react_button|share_count_reduced|reaction_count|unified_reactors|ufi_renderer|creation_time|publish_time|play_count|video_view_count|view_count|views_text|reel_play_count|video_play_count|playCount|viewCount|views_count)/.test(raw)) continue;
      let data = null;
      try { data = JSON.parse(raw); } catch { continue; }
      if (data != null) this.walkJson(data, 'json');
    }
    return this;
  }
  fromHtml(html) {
    this.walkHtml(html);
    return this.choose();
  }
}

// Best-effort partial read: the same script walk as the strict parser,
// but returns whatever of the three counts could be found instead of
// throwing when the trio is incomplete. Used to fill gaps in a record the
// browser already matched by DOM, where the page is loaded and logged in.
// To avoid mixing in another post's numbers, it only trusts candidates
// tied to this post's ID — or a single unambiguous non-conflicting
// candidate when the page has no conflicting IDs. Never throws.
function extractPartialMetrics(html, url) {
  const parser = new FacebookHTMLParser(url || '');
  try { parser.walkHtml(html); } catch { /* best-effort */ }
  const allMatchedViews = [...new Set([...(parser.viewCandidates || []).map(v => v.views), ...parser.candidates.filter(c => c.postMatch && c.views != null).map(c => c.views)].filter(v => v != null))];
  const pickPlausibleViews = (likesVal, sharesVal, extraCandidates = []) => {
    const list = [...allMatchedViews, ...extraCandidates]
      .map(v => sanitizePlausibleViews(v, { likes: likesVal, shares: sharesVal }))
      .filter(v => v != null);
    return list.length ? Math.max(...list) : null;
  };
  const matchedViews = allMatchedViews.length ? Math.max(...allMatchedViews) : null;
  const empty = {likes: null, comments: null, shares: null, views: null, matchedId: false, conflictingId: false, unambiguous: false, source: '', candidateCount: parser.candidates.length};
  const isComplete = c => c.likes != null && c.comments != null && c.shares != null;
  const score = c => [c.likes, c.comments, c.shares].filter(v => v != null).length * 15 + (c.postMatch ? 200 : 0) + (c.source === 'FBReels_json' ? 40 : c.source === 'comet_ufi_json' ? 30 : c.source === 'ufi_renderer_json' ? 25 : 7) + (c.postTime != null ? 3 : 0) - (/attached_story|comment_list|comment_replies|feedbackcomment/i.test(c.path || '') ? 200 : 0);
  const allMatched = parser.candidates.filter(c => c.postMatch);
  if (allMatched.length) {
    const completeMatched = allMatched.filter(isComplete);
    const pool = (completeMatched.length ? completeMatched : allMatched).slice().sort((x, y) => score(y) - score(x));
    const best = pool[0];
    let likes = best.likes ?? null, comments = best.comments ?? null, shares = best.shares ?? null;
    // Same postId may split counts across sibling JSON fragments; fill only null fields without conflict.
    if (likes == null || comments == null || shares == null) {
      const others = allMatched.slice().sort((x, y) => score(y) - score(x));
      const fillField = key => {
        const vals = [...new Set(others.map(c => c[key]).filter(v => v != null))];
        return vals.length === 1 ? vals[0] : null;
      };
      if (likes == null) likes = fillField('likes');
      if (comments == null) comments = fillField('comments');
      if (shares == null) shares = fillField('shares');
    }
    // V8.1.94: 结合已确定的 likes/shares 严格剔除 views < likes 的错串/失真观看量，再取最大值
    const views = pickPlausibleViews(likes, shares, [best.views]);
    return {likes, comments, shares, views, matchedId: true, conflictingId: false, unambiguous: true, source: best.source || '', candidateCount: parser.candidates.length};
  }
  const anyConflicting = parser.candidates.some(c => c.conflictingId);
  const nonConflicting = parser.candidates.filter(c => !c.conflictingId);
  if (!nonConflicting.length) {
    if (matchedViews != null) return {...empty, views: matchedViews, matchedId: true, unambiguous: true, source: 'video_views_json'};
    return {...empty, conflictingId: anyConflicting};
  }
  const complete = nonConflicting.filter(isComplete);
  const pool = complete.length ? complete : nonConflicting;
  const distinctTrios = new Set(pool.map(c => [c.likes, c.comments, c.shares].join('/')));
  if (distinctTrios.size !== 1) return empty;
  if (anyConflicting) return {...empty, conflictingId: true};
  const best = pool.slice().sort((x, y) => score(y) - score(x))[0];
  if (!best) return empty;
  const views = pickPlausibleViews(best.likes, best.shares, pool.map(c => c.views));
  return {likes: best.likes ?? null, comments: best.comments ?? null, shares: best.shares ?? null, views, matchedId: false, conflictingId: false, unambiguous: true, source: best.source || '', candidateCount: parser.candidates.length};
}

module.exports = {extractPartialMetrics, sanitizePlausibleViews, inCollectRange, FacebookHTMLParser, postIdFromUrl, guessType, validatePostUrl};
