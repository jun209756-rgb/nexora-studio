// V8.1.11 C2 路 (P2 小组管理与帖文库分类): 纯函数, 无 React、无 I/O,
// 可单测。约定 (C1 路在 src/main/domain.cjs 提供, 见
// docs-for-integration/lane-c2-needs.md):
//   - 小组行字段 memberCount: 数值 | null (未知为 null, 绝不是 0)
//   - memberCountUpdatedAt: ISO 时间戳 | '' / null
//   - parseMemberCount(text) -> number | null (主进程, 复用 C1 的实现)
// 本模块绝不自己再写一份文本解析 (千位分隔符 / "6.9k" 缩写等一律由
// 主进程 parseMemberCount 处理); 这里只做“已经是数值”的归一化与展示。
import {compareNumbers, compareTimes, numValue, sortRows} from './sort.mjs';
import {matchGroup, sameId} from './binding.mjs';

// 已是数值的 memberCount 归一化: 数值 -> 整数; 数值形字符串 ("6898")
// 宽容接受; 其他 (null / '' / 非数值) -> null (未知)。不解析 "6,898"、
// "6.9k" 等文本格式 —— 那是主进程 parseMemberCount 的职责。
export function memberCountValue(group) {
  const raw = group?.memberCount;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Math.trunc(Number(raw.trim()));
  return null;
}

// 展示: 6898 -> "6,898 人"; null -> "未知"; 0 是已知值, 显示 "0 人",
// 绝不写成“未知”。
export function formatMemberCount(groupOrValue) {
  const n = typeof groupOrValue === 'object' ? memberCountValue(groupOrValue) : numValue(groupOrValue);
  if (n == null) return '未知';
  return `${new Intl.NumberFormat('zh-CN').format(n)} 人`;
}

// 小组排序。人数未知在两个方向都排最后 (compareNumbers 的约定),
// 绝不当 0 排。
export const GROUP_SORT_KEYS = ['member-desc', 'member-asc', 'name', 'published-desc', 'published-asc', 'recent-desc', 'recent-asc'];
export function compareGroups(a, b, sortKey = 'member-desc', stats = {}) {
  const statOf = (map, id) => (map instanceof Map ? map.get(id) : map?.[id]);
  switch (sortKey) {
    case 'member-desc': return compareNumbers(memberCountValue(a), memberCountValue(b), -1);
    case 'member-asc': return compareNumbers(memberCountValue(a), memberCountValue(b), 1);
    case 'name': return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN');
    case 'published-desc': return compareNumbers(statOf(stats.publishedCount, a?.id) ?? 0, statOf(stats.publishedCount, b?.id) ?? 0, -1);
    case 'published-asc': return compareNumbers(statOf(stats.publishedCount, a?.id) ?? 0, statOf(stats.publishedCount, b?.id) ?? 0, 1);
    case 'recent-desc': return compareTimes(statOf(stats.lastPublishedAt, a?.id), statOf(stats.lastPublishedAt, b?.id), -1);
    case 'recent-asc': return compareTimes(statOf(stats.lastPublishedAt, a?.id), statOf(stats.lastPublishedAt, b?.id), 1);
    default: return compareNumbers(memberCountValue(a), memberCountValue(b), -1);
  }
}

// 小组搜索: 复用 binding.mjs 的 matchGroup (名称 / ID / 备注 tag / 链接)。
export function filterGroups(rows, query) {
  return (rows || []).filter(g => matchGroup(g, query));
}

// 从 state 派生每个小组的展示统计: 所属专页、发布次数、最近发布时间。
// 只读, 不改 state。
export function groupStats(state = {}) {
  const pagesById = new Map((state.pages || []).map(p => [String(p?.id ?? ''), p]));
  const pageNames = new Map(), publishedCount = new Map(), lastPublishedAt = new Map();
  for (const pool of state.pools || []) {
    if (pool?.enabled === false) continue;
    const page = pagesById.get(String(pool?.page ?? ''));
    if (!page || !pool?.group) continue;
    if (!pageNames.has(pool.group)) pageNames.set(pool.group, []);
    if (!pageNames.get(pool.group).some(p => sameId(p.id, page.id))) pageNames.get(pool.group).push(page);
  }
  for (const r of state.records || []) {
    if (!r?.target || r.target === '@page') continue;
    publishedCount.set(r.target, (publishedCount.get(r.target) || 0) + 1);
    const t = Date.parse(r.published || '');
    if (Number.isFinite(t) && (lastPublishedAt.get(r.target) == null || t > Date.parse(lastPublishedAt.get(r.target) || ''))) lastPublishedAt.set(r.target, r.published);
  }
  return {pageNames, publishedCount, lastPublishedAt};
}

// 多选: 切换一个 id; 全选 / 清空当前列表 (返回新数组, 不改原数组)。
export function toggleIdList(list, id) {
  const rows = Array.isArray(list) ? list : [];
  return rows.includes(id) ? rows.filter(x => x !== id) : [...rows, id];
}
export function selectAllIds(list, ids) {
  return [...new Set([...(list || []), ...(ids || [])])];
}
export function deselectIds(list, ids) {
  const drop = new Set(ids || []);
  return (list || []).filter(x => !drop.has(x));
}

// ---- 帖文库分类 (P2-4) ----
// 分类判定只用现成字段 (publishMode / mediaMime / 是否有媒体 / bgId),
// 不改数据结构, 不动彩色背景三部分独立结构。
//   bg    彩色背景帖文 (模式 ④⑤, 正文 + 背景样式 ID + 原始图片)
//   video 视频 (模式 ⑥, 或媒体 MIME video/*)
//   text  纯文字 (无任何媒体: 无 drive / mediaId / compositeMedia)
//   image 图片 (其余有媒体的帖文, 含模式 ⑦ 本地拼接图 —— 拼接图本身就是一张图)
// 顺序重要: 彩色背景优先于图片 (⑤ 带有原始图片, 但仍属彩色背景类)。
export const LIBRARY_CATEGORIES = ['all', 'image', 'video', 'text', 'bg'];
export const LIBRARY_CATEGORY_LABELS = {all: '全部', image: '图片', video: '视频', text: '纯文字', bg: '彩色背景帖文'};
export function mediaMimeOf(post, mediaById) {
  if (post?.mediaMime) return String(post.mediaMime);
  if (post?.mediaId && mediaById) {
    const row = mediaById instanceof Map ? mediaById.get(post.mediaId) : mediaById[post.mediaId];
    if (row?.mime) return String(row.mime);
  }
  return '';
}
export function hasPostMaterial(post) {
  return !!(post?.drive || post?.compositeMedia || post?.mediaId);
}
// 与 ui.jsx resolvePublishModeForView 同口径的渲染层推导 (镜像, 见
// ui.jsx 顶部注释: 改一处要改两处)。只用于分类, 不写回数据。
export function derivePostMode(post = {}) {
  const p = post || {};
  const MODES = ['text', 'image', 'text_image', 'bg_text', 'bg_text_image', 'video', 'local_composite', 'reels'];
  if (typeof p.publishMode === 'string' && MODES.includes(p.publishMode)) return p.publishMode;
  if (p.bgId) return (p.mediaId || p.drive) ? 'bg_text_image' : 'bg_text';
  if (String(p.mediaMime || '').startsWith('video/')) return 'video';
  if (p.compositeMedia) return 'local_composite';
  if (p.mediaId || p.drive) return String(p.foreign || '').trim() ? 'text_image' : 'image';
  return 'text';
}
export function classifyPostCategory(post, mediaById) {
  const mode = derivePostMode(post);
  if (mode === 'bg_text' || mode === 'bg_text_image') return 'bg';
  if (mode === 'video' || mode === 'reels' || mediaMimeOf(post, mediaById).startsWith('video/')) return 'video';
  if (!hasPostMaterial(post)) return 'text';
  return 'image';
}
export function libraryCategoryCounts(posts, media) {
  const mediaById = new Map((media || []).map(m => [m?.id, m]));
  const counts = {all: 0, image: 0, video: 0, text: 0, bg: 0};
  for (const post of posts || []) {
    counts.all++;
    counts[classifyPostCategory(post, mediaById)]++;
  }
  return counts;
}
export function filterPostsByCategory(posts, category, media) {
  if (!category || category === 'all') return [...(posts || [])];
  const mediaById = new Map((media || []).map(m => [m?.id, m]));
  return (posts || []).filter(p => classifyPostCategory(p, mediaById) === category);
}
// 切换分类是纯过滤: 输入数组与行对象原样返回, 不改发布历史与排帖记录。
export function sortGroupRows(rows, sortKey, stats) {
  if (sortKey === 'manual') return [...(rows || [])];
  return sortRows(rows, (a, b) => compareGroups(a, b, sortKey, stats));
}
// V8.1.39: 专页小组池排序（默认 manual 保持拖动顺序，支持 selected-first 已选在前，
// 以及全部小组管理排序维度）与纯拖动重排工具函数。
export function sortPoolGroupRows(rows, {sortKey = 'manual', selectedIds = [], stats = {}} = {}) {
  const list = [...(rows || [])];
  if (sortKey === 'manual') return list;
  if (sortKey === 'selected-first') {
    const sel = new Set(selectedIds || []);
    return sortRows(list, (a, b) => (sel.has(a?.id) ? 0 : 1) - (sel.has(b?.id) ? 0 : 1));
  }
  return sortGroupRows(list, sortKey, stats);
}
export function reorderIdList(ids, srcId, targetId, pos = 'above') {
  const list = Array.isArray(ids) ? [...ids] : [];
  if (!srcId || !targetId || srcId === targetId) return list;
  const fromIdx = list.indexOf(srcId);
  if (fromIdx < 0 || list.indexOf(targetId) < 0) return list;
  const next = list.filter(id => id !== srcId);
  let insertIdx = next.indexOf(targetId);
  if (insertIdx < 0) return list;
  if (pos === 'below') insertIdx += 1;
  next.splice(insertIdx, 0, srcId);
  return next;
}

// ---- 视频元数据 (P2-4) ----
// 文件大小来自媒体记录 media.size (字节, 主进程 saveBuffer 已写);
// 导入时间来自帖文 importedAt, 回退媒体记录 created。
// 视频时长: 现有媒体记录里没有任何时长字段, 显示“未知”, 绝不编造。
export function formatFileSize(bytes) {
  const n = numValue(bytes);
  if (n == null) return '未知';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
export function videoMetaForPost(post, mediaById) {
  const media = post?.mediaId && mediaById
    ? (mediaById instanceof Map ? mediaById.get(post.mediaId) : mediaById[post.mediaId])
    : null;
  return {
    mediaId: post?.mediaId || '',
    mime: mediaMimeOf(post, mediaById),
    size: media?.size ?? null,
    sizeText: formatFileSize(media?.size),
    // 现有媒体记录无时长字段: 未知, 不编造。见 lane-c2-needs.md。
    durationText: '未知',
    importedAt: post?.importedAt || media?.created || null,
  };
}

// V8.1.29: 帖文库 / 小组管理 / 账号管理 分组筛选跨页面切换记忆（持久化至 localStorage）。
const GROUP_FILTER_STORAGE_PREFIX = 'muse.groupFilter.';
export function groupFilterStorageKey(kind) {
  return GROUP_FILTER_STORAGE_PREFIX + String(kind || '');
}
export function readSavedGroupFilter(kind, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  try {
    const val = storage?.getItem?.(groupFilterStorageKey(kind));
    if (typeof val === 'string' && val.trim()) return val.trim();
  } catch {}
  return '__all__';
}
export function saveGroupFilter(kind, value, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  const clean = typeof value === 'string' && value.trim() ? value.trim() : '__all__';
  try { storage?.setItem?.(groupFilterStorageKey(kind), clean); } catch {}
  return clean;
}
export function resolveEffectiveGroupFilter(saved, availableGroups = []) {
  const val = typeof saved === 'string' && saved.trim() ? saved.trim() : '__all__';
  if (val === '__all__' || val === '__ungrouped__') return val;
  if (Array.isArray(availableGroups) && availableGroups.includes(val)) return val;
  return '__all__';
}

// V8.1.30: 专页小组池一键复制为表格（TSV），小组头像用 =IMAGE("...") 包裹，
// 可直接粘贴到 Google Sheets / Excel（列顺序：头像 / 小组链接 / 小组ID / 小组名称 / 小组总人数）。
export function directAvatarURLForSheet(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const unwrapped = /^\s*=?\s*IMAGE\s*\(/i.test(s) ? (s.match(/IMAGE\s*\(\s*["']([^"']+)["']/i)?.[1] || '').trim() : s;
  if (!unwrapped || /[\r\n\t\x00-\x1f"]/.test(unwrapped)) return '';
  let parsed;
  try { parsed = new URL(unwrapped); } catch { return ''; }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
  const driveMatch = (parsed.hostname === 'drive.google.com' || parsed.hostname === 'docs.google.com')
    ? parsed.href.match(/\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([A-Za-z0-9_-]{10,})/i)
    : null;
  if (driveMatch) return `https://lh3.googleusercontent.com/d/${driveMatch[1]}`;
  return parsed.href;
}
export function avatarFormulaForSheet(group) {
  const raw = directAvatarURLForSheet(group?.avatar || group?.avatarUrl || '');
  if (!raw) return '';
  return `=IMAGE("${raw.replace(/"/g, '""')}")`;
}
export function groupLinkOf(group) {
  const raw = String(group?.url || '').trim();
  if (raw) {
    try {
      const u = new URL(raw);
      const h = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') && (h === 'facebook.com' || h.endsWith('.facebook.com') || h === 'fb.watch' || h.endsWith('.fb.watch'))) {
        return u.href;
      }
    } catch {}
  }
  return group?.id ? `https://www.facebook.com/groups/${encodeURIComponent(group.id)}` : '';
}
export function formatPoolGroupsForSheet(groups = []) {
  const cleanCell = v => {
    const s = String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
    if (s && !/^-?\d+(?:\.\d+)?$/.test(s) && /^[=+\-@]/.test(s)) return "'" + s;
    return s;
  };
  const header = ['头像', '小组链接', '小组ID', '小组名称', '小组总人数'].join('\t');
  const lines = (groups || []).map(g => [
    avatarFormulaForSheet(g),
    cleanCell(groupLinkOf(g)),
    cleanCell(g?.id || ''),
    cleanCell(g?.name || ''),
    g?.memberCount != null && g?.memberCount !== '' ? cleanCell(g.memberCount) : '',
  ].join('\t'));
  return [header, ...lines].join('\n');
}

// V8.1.43: 帖文库发布 / 排帖状态一键过滤。
// - unscheduled_unpublished: 未发布且未排帖（既无发布记录，也无未取消排帖）
// - published_or_scheduled: 已发布 / 已排帖（有发布记录，或有未取消排帖）
// - published: 仅已发布（有发布记录，或有 status==='posted' 排帖）
// - scheduled_pending: 排帖待发布（有未完成且未取消/未失败的排帖）
export const LIBRARY_PUBLISH_FILTERS = [
  {id: 'all', label: '全部'},
  {id: 'unscheduled_unpublished', label: '未发布且未排帖'},
  {id: 'published_or_scheduled', label: '已发布 / 已排帖'},
  {id: 'published', label: '仅已发布'},
  {id: 'scheduled_pending', label: '排帖待发布'},
];
export function buildPostUsageIndex(jobs = [], records = []) {
  const publishedIds = new Set();
  const scheduledIds = new Set();
  const pendingIds = new Set();
  for (const r of records || []) {
    if (r?.post) publishedIds.add(r.post);
  }
  for (const j of jobs || []) {
    if (!j?.post || j.status === 'canceled') continue;
    scheduledIds.add(j.post);
    if (j.status === 'posted') publishedIds.add(j.post);
    else if (j.status !== 'failed') pendingIds.add(j.post);
  }
  return {publishedIds, scheduledIds, pendingIds};
}
export function matchesLibraryPublishFilter(post, filterId = 'all', usage = null) {
  if (!filterId || filterId === 'all') return true;
  const id = post?.id;
  if (!id || !usage) return false;
  const hasPublished = usage.publishedIds.has(id);
  const hasScheduled = usage.scheduledIds.has(id);
  const hasPending = usage.pendingIds.has(id);
  switch (filterId) {
    case 'unscheduled_unpublished': return !hasPublished && !hasScheduled;
    case 'published_or_scheduled': return hasPublished || hasScheduled;
    case 'published': return hasPublished;
    case 'scheduled_pending': return hasPending;
    default: return true;
  }
}
export function libraryPublishFilterCounts(posts = [], jobs = [], records = []) {
  const usage = buildPostUsageIndex(jobs, records);
  const counts = {all: 0, unscheduled_unpublished: 0, published_or_scheduled: 0, published: 0, scheduled_pending: 0};
  for (const post of posts || []) {
    counts.all++;
    const hasPublished = usage.publishedIds.has(post?.id);
    const hasScheduled = usage.scheduledIds.has(post?.id);
    const hasPending = usage.pendingIds.has(post?.id);
    if (!hasPublished && !hasScheduled) counts.unscheduled_unpublished++;
    if (hasPublished || hasScheduled) counts.published_or_scheduled++;
    if (hasPublished) counts.published++;
    if (hasPending) counts.scheduled_pending++;
  }
  return counts;
}
export function filterPostsByPublishStatus(posts = [], filterId = 'all', jobs = [], records = []) {
  if (!filterId || filterId === 'all') return [...(posts || [])];
  const usage = buildPostUsageIndex(jobs, records);
  return (posts || []).filter(p => matchesLibraryPublishFilter(p, filterId, usage));
}

// V8.1.91: 根据帖文分组自动匹配默认发布专页（优先级：显式绑定 groupPageBindings → 精确名称匹配 → 去前缀如 RS-/BG- 匹配 → 包含匹配 → 该分组历史发帖最多的专页）。
function normalizeGroupPageMatchKey(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9]{1,8}[\s\-_—·:：/]+/i, '')
    .replace(/[\s\-_—·]+/g, '');
}
export function resolveDefaultPageForGroup(groupName, state = {}) {
  const g = String(groupName || '').trim();
  const pages = Array.isArray(state?.pages) ? state.pages.filter(p => p && p.id) : [];
  if (!g || !pages.length) return '';
  const pageById = new Map(pages.map(p => [String(p.id), p]));

  // 1) 显式保存的分组↔专页绑定
  const explicit = state?.settings?.groupPageBindings?.[g];
  if (explicit && pageById.has(String(explicit))) return String(explicit);

  const gLower = g.toLowerCase();
  const gStripped = normalizeGroupPageMatchKey(g);

  // 2) 精确匹配专页名称 / fbName / 专页 ID
  for (const p of pages) {
    const names = [p.name, p.fbName, p.id].map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
    if (names.includes(gLower)) return String(p.id);
  }

  // 3) 去掉国家/语言前缀后精确匹配（如「RS-我心中的图曼修道院」↔「我心中的图曼修道院」）
  if (gStripped) {
    for (const p of pages) {
      const candidates = [p.name, p.fbName].map(normalizeGroupPageMatchKey).filter(Boolean);
      if (candidates.includes(gStripped)) return String(p.id);
    }
  }

  // 4) 子串包含匹配（优先匹配更长的专页名）
  const containsHits = [];
  for (const p of pages) {
    const pNames = [p.name, p.fbName].map(x => String(x || '').trim()).filter(Boolean);
    for (const pn of pNames) {
      const pnLower = pn.toLowerCase();
      const pnStripped = normalizeGroupPageMatchKey(pn);
      if ((pnLower.length >= 2 && gLower.includes(pnLower))
        || (gLower.length >= 2 && pnLower.includes(gLower))
        || (pnStripped.length >= 2 && gStripped && (gStripped.includes(pnStripped) || pnStripped.includes(gStripped)))) {
        containsHits.push({ id: String(p.id), score: Math.max(pnLower.length, pnStripped.length) });
        break;
      }
    }
  }
  if (containsHits.length) {
    containsHits.sort((a, b) => b.score - a.score);
    return containsHits[0].id;
  }

  // 5) 历史记录/排帖中最常发布该分组帖文的专页
  const groupPostIds = new Set((state?.posts || []).filter(p => String(p?.group || '').trim() === g).map(p => p.id));
  if (groupPostIds.size) {
    const tally = new Map();
    for (const r of [...(state?.records || []), ...(state?.jobs || [])]) {
      if (!r?.post || !r?.page || !groupPostIds.has(r.post)) continue;
      const pid = String(r.page);
      if (!pageById.has(pid)) continue;
      tally.set(pid, (tally.get(pid) || 0) + 1);
    }
    if (tally.size) {
      return [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
  }
  return '';
}
