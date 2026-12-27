'use strict';

// V8.1.68: 批量发帖规划器（主进程专用）。
// 把“一批帖子 × 一批专页”一次性规划成排帖任务，并保证：
//   1. 专页与专页之间不串：每条任务都是明确的 (专页, 帖子) 配对，规划结果先预览再创建，创建在一次原子写入里完成；
//   2. 只用该专页已绑定且健康的账号发帖（多个绑定账号时负载均衡，其余作备用）；
//   3. 不会把已发过的帖子再发一遍（“同样内容”模式只跳过已发过的 (专页, 帖子) 组合）；
//   4. 时间自动排开：按电脑并发能力错开，不会几百条同一秒一起启动。
const {
  checkPostForScheduling,
  rankHealthyAccountsForPage,
  effectiveMaxBrowsersForState,
  resolveDefaultPageInterval,
} = require('./domain.cjs');
const {postTitleOf} = require('./batch-summary.cjs');

const RULES = ['by-group', 'round-robin', 'same'];
const RULE_LABELS = {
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

function planBatchPosts(state, opts = {}) {
  const rule = RULES.includes(opts.rule) ? opts.rule : 'round-robin';
  const perPage = clampInt(opts.perPage, 0, 100, 1);
  const startMs = Number.isFinite(Number(opts.startAtMs)) ? Number(opts.startAtMs) : Date.now() + 3 * 60000;
  const perPostMinutes = clampInt(opts.perPostMinutes, 1, 20, 3);
  const warnings = [];
  const skippedPages = [];
  const skip = {used: 0, invalid: 0, missing: 0, invalidReasons: []};

  const postsById = new Map((state.posts || []).map(p => [p.id, p]));
  const pagesById = new Map((state.pages || []).map(p => [p.id, p]));
  const accountsById = new Map((state.accounts || []).map(a => [a.id, a]));
  const mediaIds = (state.media || []).map(m => m.id);

  // 已占用位置：专页主页上帖子只能由一个专页发一次（除“同样内容”模式）
  const postUsedOnAnyPage = new Set();
  const pairUsed = new Set();
  for (const r of state.records || []) if (r?.post && r.target === '@page') { postUsedOnAnyPage.add(r.post); pairUsed.add(r.post + '|' + r.page); }
  for (const j of state.jobs || []) if (j?.post && j.target === '@page' && j.status !== 'canceled') { postUsedOnAnyPage.add(j.post); pairUsed.add(j.post + '|' + j.page); }

  // ① 可用帖子
  const posts = [];
  for (const id of uniq(opts.postIds)) {
    const post = postsById.get(id);
    if (!post) { skip.missing++; continue; }
    const block = checkPostForScheduling(post, mediaIds);
    if (block) { skip.invalid++; if (skip.invalidReasons.length < 3) skip.invalidReasons.push(`「${postTitleOf(post).slice(0, 18)}」：${block}`); continue; }
    if (rule !== 'same' && postUsedOnAnyPage.has(id)) { skip.used++; continue; }
    posts.push(post);
  }

  // ② 可用专页 + 授权账号
  const usablePages = [];
  const chains = new Map();
  for (const pid of uniq(opts.pageIds)) {
    const page = pagesById.get(pid);
    if (!page) continue;
    let ranked = rankHealthyAccountsForPage(pid, state);
    if (!ranked.length) {
      const bound = (state.bindings || []).filter(b => String(b.page) === pid && b.account);
      skippedPages.push({id: pid, name: page.name, reason: bound.length ? '绑定的账号都处于受限/冷却状态' : '还没有绑定账号（到「专页小组池」绑定）'});
      continue;
    }
    usablePages.push(page);
    chains.set(pid, ranked);
  }

  // ③ 分配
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

  // ④ 账号负载均衡：每个专页挑绑定账号里当前最闲的做主力，其余作备用
  const load = new Map();
  const primaryOf = new Map();
  for (const page of finalPages) {
    const ranked = chains.get(page.id);
    const n = assigned.get(page.id).length;
    const primary = [...ranked].sort((a, b) => (load.get(a.id) || 0) - (load.get(b.id) || 0))[0];
    load.set(primary.id, (load.get(primary.id) || 0) + n);
    primaryOf.set(page.id, primary);
  }

  // ⑤ 排时间：按“第几轮 → 专页”展开，再在账号之间交错，保证同一账号的任务不扎堆
  const rounds = [];
  const maxPer = Math.max(0, ...finalPages.map(p => assigned.get(p.id).length));
  for (let r = 0; r < maxPer; r++) for (const page of finalPages) { const post = assigned.get(page.id)[r]; if (post) rounds.push({page, post}); }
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
      target: '@page',
      account: primary.id,
      accounts: [primary.id, ...ranked.map(a => a.id).filter(id => id !== primary.id)],
      time: new Date(t).toISOString(),
      ...(rule === 'same' ? {allowRepeat: true} : {}),
    });
  });

  const perAccount = [...load.entries()].map(([id, count]) => ({id, name: accountsById.get(id)?.name || accountsById.get(id)?.email || id, count})).sort((a, b) => b.count - a.count);
  for (const a of perAccount) if (a.count > HEAVY_ACCOUNT_DAILY) warnings.push(`账号「${a.name}」这批要发 ${a.count} 条，偏多；建议给专页多绑几个账号，或分几天发（单账号每天 ≤ ${HEAVY_ACCOUNT_DAILY} 条更稳）。`);
  if (skip.used) warnings.push(`有 ${skip.used} 条帖子已经发过/排过专页主页，已自动跳过（避免重复发布）。`);
  if (skip.invalid) warnings.push(`有 ${skip.invalid} 条帖子不能排（${skip.invalidReasons.join('；')}）。`);

  const rows = finalPages.map(page => {
    const mine = entries.filter(e => e.page === page.id);
    return {
      pageId: page.id,
      pageName: page.name,
      accountName: primaryOf.get(page.id) ? (primaryOf.get(page.id).name || primaryOf.get(page.id).email || primaryOf.get(page.id).id) : '',
      firstTime: mine[0]?.time || '',
      posts: assigned.get(page.id).map(p => ({id: p.id, title: postTitleOf(p), group: p.group || ''})),
    };
  });
  const etaMinutes = total ? Math.ceil((total * perPostMinutes) / concurrency) : 0;
  return {
    rule, ruleLabel: RULE_LABELS[rule],
    entries, rows, warnings, skippedPages,
    stats: {
      pages: finalPages.length, posts: new Set(entries.map(e => e.post)).size, total,
      concurrency, maxBrowsers, spacingSeconds: Math.round(spacingMs / 1000), etaMinutes,
      startAt: new Date(startMs).toISOString(), lastAt: new Date(lastMs).toISOString(),
      skippedUsed: skip.used, skippedInvalid: skip.invalid, perAccount,
    },
  };
}

module.exports = {planBatchPosts, RULES, RULE_LABELS, MAX_ENTRIES, HEAVY_ACCOUNT_DAILY};
