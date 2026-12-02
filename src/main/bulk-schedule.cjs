'use strict';

const {scorePostTargetWithDirection} = require('./insights-engine.cjs');

// V8.1.29 / V8.1.34: 一键批量随机排帖 + AI 方向智能加权排帖算法（纯函数，主进程测试与渲染进程共用同一实现）。
// 规则：
//   - 每条选中帖文按滑动条次数 countPerPost（1–10）挑选目标位置；
//   - strategy === 'ai-guided' 且存在 directionProfile（历史 AI 分析报告 / 真实互动矩阵 / 实时 AI 介入建议）时，
//     按专页×小组跑量权重 + 帖文话题/形态/元素匹配度进行无放回加权随机抽样（保留约 20% 自然探索机会，绝不死刷单组）；
//   - strategy === 'random' 或无方向画像时保持纯随机均匀分布；
//   - 专页主页（@page）每条帖文全局最多发 1 次；
//   - 同一帖文 + 同一小组全局只发 1 次（遵守 V8.1.24 跨专页去重规则）。

function dedupKeyLocal(postId, targetId) {
  return [String(postId || ''), targetId === '@page' ? '@page' : '@group', String(targetId || '')].join('\0');
}

function clampBulkCount(value, fallback = 1) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(10, Math.max(1, n));
}

function safeRngUnit(rng = Math.random) {
  const raw = Number(typeof rng === 'function' ? rng() : Math.random());
  return Number.isFinite(raw) ? Math.min(0.999999999, Math.max(0, raw)) : 0;
}

function shuffleInPlace(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(safeRngUnit(rng) * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function pickWeightedWithoutReplacement(items, count, rng = Math.random) {
  const pool = items.map(x => ({...x}));
  const chosen = [];
  const limit = Math.min(count, pool.length);
  for (let k = 0; k < limit; k++) {
    const totalWeight = pool.reduce((sum, item) => sum + Math.max(0.05, Number(item.weight) || 1), 0);
    let pick = safeRngUnit(rng) * totalWeight;
    let idx = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      pick -= Math.max(0.05, Number(pool[i].weight) || 1);
      if (pick <= 0) { idx = i; break; }
    }
    chosen.push(pool[idx]);
    pool.splice(idx, 1);
  }
  return chosen;
}

function pickBalancedPage(eligiblePages, loadByPage, rng = Math.random, pageWeights = null) {
  if (eligiblePages.length === 1) return eligiblePages[0];
  if (pageWeights && pageWeights.size) {
    // 兼顾专页负载均衡与 AI/历史方向权重：权重越高、负载越低的专页胜出概率越高
    const scored = eligiblePages.map(pid => {
      const w = Math.max(0.2, Number(pageWeights.get(pid)) || 1);
      const load = loadByPage.get(pid) || 0;
      return {pid, weight: w / (1 + load * 0.45)};
    });
    const picked = pickWeightedWithoutReplacement(scored, 1, rng);
    if (picked.length) return picked[0].pid;
  }
  let minLoad = Infinity;
  for (const pid of eligiblePages) {
    const load = loadByPage.get(pid) || 0;
    if (load < minLoad) minLoad = load;
  }
  const tied = eligiblePages.filter(pid => (loadByPage.get(pid) || 0) === minLoad);
  if (tied.length === 1) return tied[0];
  return tied[Math.floor(safeRngUnit(rng) * tied.length)];
}

function planBulkRandomSchedule({
  posts = [],
  countPerPost = 1,
  pageIds = [],
  includePageHome = false,
  selectedGroupIds = [],
  selectedAccountIds = [],
  pools = [],
  bindings = [],
  jobs = [],
  records = [],
  groups = [],
  directionProfile = null,
  strategy = 'random',
  rng = Math.random,
} = {}) {
  const perPost = clampBulkCount(countPerPost, 1);
  const chosenPages = [...new Set((pageIds || []).map(x => String(x || '').trim()).filter(Boolean))];
  const chosenGroups = [...new Set((selectedGroupIds || []).map(x => String(x || '').trim()).filter(Boolean))];
  const chosenAccountsSet = new Set((selectedAccountIds || []).map(x => String(x || '').trim()).filter(Boolean));
  const groupsById = new Map((groups || []).map(g => [String(g?.id || ''), g]));
  const aiActive = strategy === 'ai-guided' && directionProfile && (
    directionProfile.source !== 'none'
    || Object.keys(directionProfile.pairScores || {}).length > 0
    || Object.keys(directionProfile.postAssignments || {}).length > 0
  );

  // 每个勾选专页下可用的勾选账号（保留原顺序）
  const accountsByPage = new Map();
  for (const pid of chosenPages) {
    const bound = (bindings || [])
      .filter(b => String(b?.page || '') === pid)
      .map(b => String(b?.account || '').trim())
      .filter(Boolean);
    const active = bound.filter(id => chosenAccountsSet.has(id));
    if (active.length) accountsByPage.set(pid, [...new Set(active)]);
  }
  const usablePages = chosenPages.filter(pid => accountsByPage.has(pid));

  // 每个勾选小组下，哪些可用专页在启用的小组池中包含它
  const groupEligiblePages = new Map();
  for (const gid of chosenGroups) {
    const eligible = usablePages.filter(pid =>
      (pools || []).some(p => String(p?.page || '') === pid && String(p?.group || '') === gid && p.enabled !== false)
    );
    if (eligible.length) groupEligiblePages.set(gid, eligible);
  }

  // 全局已占用的 (post, target) 去重集合（含历史发布记录与未取消排帖）
  const reserved = new Set();
  for (const r of records || []) {
    if (r?.post && r?.target) reserved.add(dedupKeyLocal(r.post, r.target));
  }
  for (const j of jobs || []) {
    if (j?.post && j?.target && j.status !== 'canceled') reserved.add(dedupKeyLocal(j.post, j.target));
  }

  const loadByPage = new Map(usablePages.map(pid => [pid, 0]));
  const acctCursor = new Map(usablePages.map(pid => [pid, 0]));
  const entries = [];
  const perPostSummary = [];
  const seenPostIds = new Set();
  let pageHomeEntries = 0;
  let groupEntries = 0;
  let skippedShortfall = 0;
  let aiBoostedEntries = 0;

  for (const post of posts || []) {
    const postId = String(typeof post === 'string' ? post : post?.id || '').trim();
    if (!postId || seenPostIds.has(postId)) continue;
    seenPostIds.add(postId);
    const postObj = typeof post === 'object' && post ? post : {id: postId};

    const candidates = [];
    if (includePageHome && usablePages.length > 0 && !reserved.has(dedupKeyLocal(postId, '@page'))) {
      candidates.push({kind: 'page', target: '@page', eligiblePages: usablePages});
    }
    for (const [gid, eligible] of groupEligiblePages.entries()) {
      if (!reserved.has(dedupKeyLocal(postId, gid))) {
        candidates.push({kind: 'group', target: gid, eligiblePages: eligible});
      }
    }

    let chosen;
    if (aiActive && candidates.length) {
      // 为每个候选位置计算在当前可用专页下的最高 AI 方向匹配权重
      const weightedCandidates = candidates.map(c => {
        let bestWeight = 1;
        let bestReason = '';
        const pageWeights = new Map();
        for (const pid of c.eligiblePages) {
          const scored = scorePostTargetWithDirection(postObj, pid, c.target, directionProfile, groupsById);
          pageWeights.set(pid, scored.weight);
          if (scored.weight > bestWeight || !bestReason) {
            if (scored.weight >= bestWeight) {
              bestWeight = scored.weight;
              bestReason = scored.reason;
            }
          }
        }
        // 保留 20% 探索底噪，让未测试小组也有机会获得曝光并积累数据
        const effectiveWeight = Math.max(0.2, bestWeight * 0.8 + 0.2);
        return {...c, weight: effectiveWeight, rawWeight: bestWeight, aiReason: bestReason, pageWeights};
      });
      chosen = pickWeightedWithoutReplacement(weightedCandidates, perPost, rng);
    } else {
      shuffleInPlace(candidates, rng);
      chosen = candidates.slice(0, perPost);
    }

    for (const slot of chosen) {
      const pid = pickBalancedPage(slot.eligiblePages, loadByPage, rng, aiActive ? slot.pageWeights : null);
      const acctList = accountsByPage.get(pid);
      const offset = acctCursor.get(pid) || 0;
      const rotated = acctList.length > 1
        ? acctList.slice(offset % acctList.length).concat(acctList.slice(0, offset % acctList.length))
        : [...acctList];
      acctCursor.set(pid, offset + 1);
      loadByPage.set(pid, (loadByPage.get(pid) || 0) + 1);

      const entry = {
        post: postId,
        page: pid,
        target: slot.target,
        accounts: rotated,
      };
      if (aiActive && slot.aiReason) {
        entry.aiReason = slot.aiReason;
        if ((slot.rawWeight || 1) > 1.15) aiBoostedEntries++;
      }
      entries.push(entry);
      reserved.add(dedupKeyLocal(postId, slot.target));
      if (slot.target === '@page') pageHomeEntries++;
      else groupEntries++;
    }

    const shortfall = Math.max(0, perPost - chosen.length);
    skippedShortfall += shortfall;
    perPostSummary.push({
      postId,
      requested: perPost,
      planned: chosen.length,
      shortfall,
      availableBeforePick: candidates.length,
    });
  }

  // V8.1.31: 打乱同一帖文在不同小组/专页间的排帖顺序，避免同一帖文全部挤在连续时间点发布，
  // 让不同帖文穿插随机分布，发布节奏更真实自然。
  if (entries.length > 1) {
    shuffleInPlace(entries, rng);
    // 尽量避免同专页下两条相邻任务恰好是同一帖文
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].post === entries[i - 1].post && entries[i].page === entries[i - 1].page) {
        const swapIdx = entries.findIndex((e, idx) => idx > i && e.post !== entries[i - 1].post);
        if (swapIdx > i) {
          const tmp = entries[i];
          entries[i] = entries[swapIdx];
          entries[swapIdx] = tmp;
        }
      }
    }
  }

  return {
    entries,
    countPerPost: perPost,
    totalPosts: perPostSummary.length,
    totalPlanned: entries.length,
    pageHomeEntries,
    groupEntries,
    skippedShortfall,
    usablePages,
    perPostSummary,
    strategy: aiActive ? 'ai-guided' : 'random',
    aiBoostedEntries,
  };
}

module.exports = {
  clampBulkCount,
  planBulkRandomSchedule,
};
