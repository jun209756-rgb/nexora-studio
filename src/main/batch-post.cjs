'use strict';

// V8.1.68/69: 批量发帖规划器（主进程专用）。
// 把“一批帖子 × 一批专页”一次性规划成排帖任务，并保证：
//   1. 专页与专页之间不串：每条任务都是明确的 (专页, 帖子, 位置) 配对，先预览再创建，创建在一次原子写入里完成；
//   2. 只用该专页已绑定且健康的账号发帖（多个绑定账号时负载均衡，其余作备用）；
//   3. 只发“还没发过、也没排过”的帖子；
//   4. 时间自动排开：按配置的浏览器并发数错开，不会几百条同一秒一起启动。
const {
  checkPostForScheduling,
  rankHealthyAccountsForPage,
  effectiveMaxBrowsersForState,
  resolveDefaultPageInterval,
  resolvePublishMode,
} = require('./domain.cjs');
const {postTitleOf} = require('./batch-summary.cjs');

// V8.1.71: 帖文类型（与帖文库的 6 种类型一致）
const POST_TYPE_KEYS = ['text', 'text_image', 'bg_text', 'video', 'local_composite', 'reels'];
function postTypeKey(post) {
  const m = resolvePublishMode(post || {});
  return m === 'image' ? 'text_image' : m === 'bg_text_image' ? 'local_composite' : m;
}

const RULES = ['by-group', 'round-robin', 'same', 'own'];
const RULE_LABELS = {
  'own': '每个专页发自己分组里还没发过的帖子',
  'by-group': '按分组对应专页（每个专页只发自己分组的帖子）',
  'round-robin': '帖子轮流分给各专页（每条帖子只发一个专页）',
  'same': '每个专页发同样的帖子（对比各专页效果）',
};
const MAX_ENTRIES = 5000;
const HEAVY_ACCOUNT_DAILY = 30;

function clampInt(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
const uniq = list => [...new Set((Array.isArray(list) ? list : []).map(x => String(x ?? '').trim()).filter(Boolean))];

// “全新帖子”：没有任何未取消的排帖，也没有任何发布记录（专页主页、小组都算）。
function freshPostIds(state) {
  const used = new Set();
  for (const r of state.records || []) if (r?.post) used.add(r.post);
  for (const j of state.jobs || []) if (j?.post && j.status !== 'canceled') used.add(j.post);
  return used;
}

// 带种子的伪随机：同一个种子永远抽出同一批帖子 —— 预览和真正创建用同一个种子，所见即所得。
function seededRng(seed) {
  let h = 1779033703 ^ String(seed).length;
  for (const ch of String(seed)) { h = Math.imul(h ^ ch.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffleInPlace(list, rng) {
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

function chainsFor(state, pageIds, skippedPages) {
  const pagesById = new Map((state.pages || []).map(p => [p.id, p]));
  const usablePages = [];
  const chains = new Map();
  for (const pid of pageIds) {
    const page = pagesById.get(pid);
    if (!page) continue;
    const ranked = rankHealthyAccountsForPage(pid, state);
    if (!ranked.length) {
      const bound = (state.bindings || []).filter(b => String(b.page) === pid && b.account);
      skippedPages.push({id: pid, name: page.name, reason: bound.length ? '绑定的账号都处于受限/冷却状态' : '还没有绑定账号（到「专页小组池」绑定）'});
      continue;
    }
    usablePages.push(page);
    chains.set(pid, ranked);
  }
  return {usablePages, chains};
}

// 公共收尾：账号负载均衡 → 排时间 → 生成 entries / rows / stats。
// assignedByPage: Map(pageId -> [{post, target}])，target 为 '@page' 或小组 ID。
function finalizePlan(state, {finalPages, assignedByPage, chains, opts, rule, warnings, skippedPages, skip}) {
  const accountsById = new Map((state.accounts || []).map(a => [a.id, a]));
  const groupsById = new Map((state.groups || []).map(g => [g.id, g]));
  const startMs = Number.isFinite(Number(opts.startAtMs)) ? Number(opts.startAtMs) : Date.now() + 3 * 60000;
  const perPostMinutes = clampInt(opts.perPostMinutes, 1, 20, 3);

  const load = new Map();
  const primaryOf = new Map();
  for (const page of finalPages) {
    const ranked = chains.get(page.id);
    const n = assignedByPage.get(page.id).length;
    const primary = [...ranked].sort((a, b) => (load.get(a.id) || 0) - (load.get(b.id) || 0))[0];
    load.set(primary.id, (load.get(primary.id) || 0) + n);
    primaryOf.set(page.id, primary);
  }

  // 按“第几轮 → 专页”展开，再在账号之间交错，保证同一账号的任务不扎堆
  const rounds = [];
  const maxPer = Math.max(0, ...finalPages.map(p => assignedByPage.get(p.id).length));
  for (let r = 0; r < maxPer; r++) for (const page of finalPages) { const a = assignedByPage.get(page.id)[r]; if (a) rounds.push({page, post: a.post, target: a.target}); }
  const queues = new Map();
  for (const item of rounds) {
    const aid = primaryOf.get(item.page.id).id;
    if (!queues.has(aid)) queues.set(aid, []);
    queues.get(aid).push(item);
  }
  const ordered = [];
  const qList = [...queues.values()];
  while (qList.some(q => q.length)) for (const q of qList) if (q.length) ordered.push(q.shift());
  const total = ordered.length;
  if (total > MAX_ENTRIES) throw new Error(`一次最多规划 ${MAX_ENTRIES} 条任务，当前 ${total} 条，请分批做。`);
  const maxBrowsers = effectiveMaxBrowsersForState(state);
  const concurrency = Math.max(1, Math.min(maxBrowsers, qList.length || 1));
  let spacingMs;
  if (opts.spreadMode === 'window' && Number(opts.windowHours) > 0 && total) spacingMs = Math.max(5000, Math.round((clampInt(opts.windowHours, 1, 72, 8) * 3600000) / total));
  else spacingMs = Math.max(20000, Math.round((perPostMinutes * 60000) / concurrency));
  const intervalMs = Math.max(0, Number(resolveDefaultPageInterval(state.settings || {})) || 0) * 60000;
  const lastByPage = new Map();
  const entries = [];
  let lastMs = startMs;
  ordered.forEach((item, i) => {
    let t = startMs + i * spacingMs;
    const prev = lastByPage.get(item.page.id);
    if (prev !== undefined && t < prev + intervalMs) t = prev + intervalMs;
    lastByPage.set(item.page.id, t);
    if (t > lastMs) lastMs = t;
    const ranked = chains.get(item.page.id);
    const primary = primaryOf.get(item.page.id);
    entries.push({
      post: item.post.id,
      page: item.page.id,
      target: item.target,
      account: primary.id,
      accounts: [primary.id, ...ranked.map(a => a.id).filter(id => id !== primary.id)],
      time: new Date(t).toISOString(),
      ...(rule === 'same' ? {allowRepeat: true} : {}),
    });
  });

  const perAccount = [...load.entries()].map(([id, count]) => ({id, name: accountsById.get(id)?.name || accountsById.get(id)?.email || id, count})).sort((a, b) => b.count - a.count);
  for (const a of perAccount) if (a.count > HEAVY_ACCOUNT_DAILY) warnings.push(`账号「${a.name}」这批要发 ${a.count} 条，偏多；建议给专页多绑几个账号，或分几天发（单账号每天 ≤ ${HEAVY_ACCOUNT_DAILY} 条更稳）。`);
  if (skip.used) warnings.push(`有 ${skip.used} 条帖子已经发过/排过，已自动跳过（避免重复发布）。`);
  if (skip.invalid) warnings.push(`有 ${skip.invalid} 条帖子不能排（${skip.invalidReasons.join('；')}）。`);

  const targetName = t => t === '@page' ? '专页主页' : (groupsById.get(t)?.name || t);
  const rows = finalPages.map(page => {
    const mine = entries.filter(e => e.page === page.id);
    return {
      pageId: page.id,
      pageName: page.name,
      accountName: primaryOf.get(page.id) ? (primaryOf.get(page.id).name || primaryOf.get(page.id).email || primaryOf.get(page.id).id) : '',
      firstTime: mine[0]?.time || '',
      posts: assignedByPage.get(page.id).map(a => ({id: a.post.id, title: postTitleOf(a.post), group: a.post.group || '', target: a.target, targetName: targetName(a.target)})),
    };
  });
  const etaMinutes = total ? Math.ceil((total * perPostMinutes) / concurrency) : 0;
  return {
    rule, ruleLabel: RULE_LABELS[rule],
    entries, rows, warnings, skippedPages,
    stats: {
      pages: finalPages.length, posts: new Set(entries.map(e => e.post)).size, total,
      groupPositions: entries.filter(e => e.target !== '@page').length,
      concurrency, maxBrowsers, spacingSeconds: Math.round(spacingMs / 1000), etaMinutes,
      startAt: new Date(startMs).toISOString(), lastAt: new Date(lastMs).toISOString(),
      skippedUsed: skip.used, skippedInvalid: skip.invalid, perAccount,
    },
  };
}

// V8.1.69 主流程：每个专页发“自己分组里”还没发过、没排过的帖子，可以给每个专页分别选发布位置（专页主页 + 若干小组）。
// opts.items: [{pageId, group, positions: ['@page', groupId, ...], perPosition}]
function planOwnPostsBatch(state, opts = {}) {
  const warnings = [];
  const skippedPages = [];
  const skip = {used: 0, invalid: 0, missing: 0, invalidReasons: []};
  const items = (Array.isArray(opts.items) ? opts.items : []).slice(0, 2000);
  const mediaIds = (state.media || []).map(m => m.id);
  const used = freshPostIds(state);
  const groupsById = new Map((state.groups || []).map(g => [g.id, g]));
  // V8.1.71: 只抽指定类型的帖子（空 = 不限）。类型与帖文库一致：text / text_image / bg_text / video / local_composite / reels
  const typeSet = new Set((Array.isArray(opts.postTypes) ? opts.postTypes : []).map(String).filter(t => POST_TYPE_KEYS.includes(t)));
  const typeFilterOn = typeSet.size > 0 && typeSet.size < POST_TYPE_KEYS.length;

  // 每个帖文分组里“全新且能排”的帖子池（按导入时间从早到晚，先发旧的）
  const pools = new Map();
  const sortedPosts = [...(state.posts || [])].sort((a, b) => (Date.parse(a.importedAt || '') || 0) - (Date.parse(b.importedAt || '') || 0));
  for (const post of sortedPosts) {
    const g = String(post.group || '').trim();
    if (used.has(post.id)) { skip.used++; continue; }
    if (typeFilterOn && !typeSet.has(postTypeKey(post))) continue;
    const block = checkPostForScheduling(post, mediaIds);
    if (block) { skip.invalid++; if (skip.invalidReasons.length < 3) skip.invalidReasons.push(`「${postTitleOf(post).slice(0, 18)}」：${block}`); continue; }
    if (!pools.has(g)) pools.set(g, []);
    pools.get(g).push(post);
  }
  // 只统计“被选中分组”里被跳过的，避免把整个帖文库的已发数量都报给用户
  const wantedGroups = new Set(items.map(i => String(i.group || '').trim()).filter(Boolean));
  // V8.1.70: 默认从每个分组“没发过、没排过”的帖子里随机抽（同一个种子抽出同一批，预览与创建一致）
  const randomPick = opts.random !== false;
  if (randomPick) for (const [g, list] of pools) shuffleInPlace(list, seededRng(`${opts.seed || 'nexora'}|${g}`));
  skip.used = (state.posts || []).filter(p => wantedGroups.has(String(p.group || '').trim()) && used.has(p.id)).length;
  skip.invalid = Math.min(skip.invalid, (state.posts || []).filter(p => wantedGroups.has(String(p.group || '').trim())).length);

  const {usablePages, chains} = chainsFor(state, uniq(items.map(i => i.pageId)), skippedPages);
  const itemByPage = new Map(items.map(i => [String(i.pageId), i]));
  const assigned = new Map();
  const finalPages = [];
  for (const page of usablePages) {
    const item = itemByPage.get(page.id);
    const g = String(item?.group ?? '').trim();
    if (!g) { skippedPages.push({id: page.id, name: page.name, reason: '没有选择对应的帖文分组'}); continue; }
    const wantPos = uniq(item.positions && item.positions.length ? item.positions : ['@page']);
    const positions = [];
    for (const pos of wantPos) {
      if (pos === '@page') { positions.push(pos); continue; }
      const group = groupsById.get(pos);
      const inPool = (state.pools || []).some(r => String(r.page) === page.id && String(r.group) === pos && r.enabled !== false);
      if (!group || !inPool) { warnings.push(`专页「${page.name}」的小组「${group?.name || pos}」不在它的小组池里，已忽略。`); continue; }
      positions.push(pos);
    }
    if (!positions.length) { skippedPages.push({id: page.id, name: page.name, reason: '没有选择发布位置（专页主页或小组）'}); continue; }
    const per = clampInt(item.perPosition, 1, 20, clampInt(opts.perPosition, 1, 20, 1));
    const need = positions.length * per;
    const pool = pools.get(g) || [];
    const take = pool.splice(0, need);
    if (!take.length) { skippedPages.push({id: page.id, name: page.name, reason: typeFilterOn ? `分组「${g}」里没有符合所选帖文类型、且没发过没排过的帖子` : `分组「${g}」里没有还没发过、没排过的帖子`}); continue; }
    if (take.length < need) warnings.push(`专页「${page.name}」要发 ${positions.length} 个位置（每处 ${per} 条）需要 ${need} 条，分组「${g}」只剩 ${take.length} 条未发帖子，后面的位置会空着。`);
    assigned.set(page.id, take.map((post, i) => ({post, target: positions[i % positions.length]})));
    finalPages.push(page);
  }
  if (!finalPages.length && !warnings.length) warnings.push('没有可发的帖子：所选专页对应的分组里没有“还没发过、没排过”的帖子。');
  return finalizePlan(state, {finalPages, assignedByPage: assigned, chains, opts, rule: 'own', warnings, skippedPages, skip});
}

// 旧版三种分配方式（保留，供兼容与测试）
function planBatchPosts(state, opts = {}) {
  const rule = RULES.includes(opts.rule) ? opts.rule : 'round-robin';
  const perPage = clampInt(opts.perPage, 0, 100, 1);
  const warnings = [];
  const skippedPages = [];
  const skip = {used: 0, invalid: 0, missing: 0, invalidReasons: []};

  const postsById = new Map((state.posts || []).map(p => [p.id, p]));
  const mediaIds = (state.media || []).map(m => m.id);

  const postUsedOnAnyPage = new Set();
  const pairUsed = new Set();
  for (const r of state.records || []) if (r?.post && r.target === '@page') { postUsedOnAnyPage.add(r.post); pairUsed.add(r.post + '|' + r.page); }
  for (const j of state.jobs || []) if (j?.post && j.target === '@page' && j.status !== 'canceled') { postUsedOnAnyPage.add(j.post); pairUsed.add(j.post + '|' + j.page); }

  const posts = [];
  for (const id of uniq(opts.postIds)) {
    const post = postsById.get(id);
    if (!post) { skip.missing++; continue; }
    const block = checkPostForScheduling(post, mediaIds);
    if (block) { skip.invalid++; if (skip.invalidReasons.length < 3) skip.invalidReasons.push(`「${postTitleOf(post).slice(0, 18)}」：${block}`); continue; }
    if (rule !== 'same' && postUsedOnAnyPage.has(id)) { skip.used++; continue; }
    posts.push(post);
  }

  const {usablePages, chains} = chainsFor(state, uniq(opts.pageIds), skippedPages);

  const assigned = new Map(usablePages.map(p => [p.id, []]));
  if (!posts.length) warnings.push('没有可发的帖子（可能都已发过、没有素材，或没选帖子）。');
  if (rule === 'same') {
    const k = perPage > 0 ? perPage : posts.length;
    const chosen = posts.slice(0, k);
    for (const page of usablePages) for (const post of chosen) if (!pairUsed.has(post.id + '|' + page.id)) assigned.get(page.id).push(post);
  } else if (rule === 'by-group') {
    const pool = new Map();
    for (const post of posts) {
      const g = String(post.group || '').trim();
      if (!pool.has(g)) pool.set(g, []);
      pool.get(g).push(post);
    }
    for (const page of usablePages) {
      const g = String(opts.mapping?.[page.id] ?? '').trim();
      if (!g) { skippedPages.push({id: page.id, name: page.name, reason: '没有选择对应的帖文分组'}); assigned.delete(page.id); continue; }
      const list = pool.get(g) || [];
      const take = perPage > 0 ? perPage : list.length;
      const mine = list.splice(0, take);
      if (!mine.length) { skippedPages.push({id: page.id, name: page.name, reason: `分组「${g}」里没有可发的帖子（已发完或没有素材）`}); assigned.delete(page.id); continue; }
      assigned.set(page.id, mine);
    }
  } else {
    const N = usablePages.length;
    if (N) {
      const cap = perPage > 0 ? Math.min(posts.length, N * perPage) : posts.length;
      posts.slice(0, cap).forEach((post, i) => assigned.get(usablePages[i % N].id).push(post));
      if (cap < posts.length) warnings.push(`还有 ${posts.length - cap} 条帖子没分配出去（每个专页最多 ${perPage} 条）。`);
      if (perPage > 0 && posts.length < N * perPage) warnings.push(`帖子不够：${N} 个专页 × 每个 ${perPage} 条需要 ${N * perPage} 条，只有 ${posts.length} 条，后面的专页会分不到。`);
    }
  }
  for (const page of usablePages) {
    if (assigned.has(page.id) && !assigned.get(page.id).length) {
      assigned.delete(page.id);
      skippedPages.push({id: page.id, name: page.name, reason: rule === 'same' ? '这个专页已经发过这些帖子' : '没有分到帖子'});
    }
  }
  const finalPages = usablePages.filter(p => assigned.has(p.id));
  const assignedByPage = new Map(finalPages.map(p => [p.id, assigned.get(p.id).map(post => ({post, target: '@page'}))]));
  return finalizePlan(state, {finalPages, assignedByPage, chains, opts, rule, warnings, skippedPages, skip});
}

module.exports = {planBatchPosts, planOwnPostsBatch, freshPostIds, postTypeKey, POST_TYPE_KEYS, RULES, RULE_LABELS, MAX_ENTRIES, HEAVY_ACCOUNT_DAILY};
