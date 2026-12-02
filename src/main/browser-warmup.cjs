'use strict';
// 发帖前浏览养号：像正常人一样，真实浏览 Facebook 首页信息流与帖文再发帖。
//
// 只浏览、只停留、只上下滚动：绝不点赞、不评论、不分享、不关注、不发任何消息。
// 任何一步失败都不影响发帖（调用方继续走发布流程）。
//
// 当传入 targetDurationMs（用户在配置中心设定的预设养号时长）时：
//   - 在预设时长上下按 jitterRatio（默认 ±25%）随机浮动，避免机械固定时长；
//   - 完整浏览时打开 Facebook 首页（https://www.facebook.com/），分步平滑滚动、
//     偶发轻微回滚重看、随机停顿，并真实点进 1–2 篇可见的首页帖文阅读后再返回首页；
//   - 始终响应 isCanceled() 取消信号。
// 当未传入 targetDurationMs 时保留原有兼容路径。

const {officialFacebookURL, postIdentity} = require('./browser-selectors.cjs');

const HOME_URL = 'https://www.facebook.com/';
const GROUPS_FEED_URL = 'https://www.facebook.com/groups/feed/';
const WATCH_URL = 'https://www.facebook.com/watch/';
const FULL_SCROLLS = [2200, 3100, 1800, 2600, 3500];
const SHORT_SCROLLS = [2500, 3000, 2000];
const POST_DWELL_MS = 8000;
const DEFAULT_WARMUP_DURATION_MS = 45000;
const MAX_WARMUP_DURATION_MS = 30 * 60 * 1000;
const UNSAFE_WARMUP_PATH_RE = /\/(?:l\.php|flx\/|logout|login|checkpoint|sharer|share\.php|comment|composer)/i;

function isSafeWarmupPostUrl(raw) {
  if (!officialFacebookURL(raw)) return false;
  try {
    const u = new URL(String(raw));
    if (UNSAFE_WARMUP_PATH_RE.test(u.pathname)) return false;
    return Boolean(postIdentity(u.href)) || /^\/(?:photo(?:\.php)?|story\.php|watch|reel|groups\/[^/]+\/(?:posts|permalink))/i.test(u.pathname);
  } catch {
    return false;
  }
}

function isSafeWarmupGroupUrl(raw) {
  if (!officialFacebookURL(raw)) return false;
  try {
    const u = new URL(String(raw));
    if (UNSAFE_WARMUP_PATH_RE.test(u.pathname)) return false;
    return /^\/groups\/[^/]+/i.test(u.pathname);
  } catch {
    return false;
  }
}

function clampWarmUpDurationMs(value, fallback = DEFAULT_WARMUP_DURATION_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(MAX_WARMUP_DURATION_MS, Math.trunc(n));
}

function randomizeDuration(baseMs, {jitterRatio = 0.25, rng = Math.random, minMs = 1500, maxMs = MAX_WARMUP_DURATION_MS} = {}) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const ratio = Math.min(0.6, Math.max(0, Number(jitterRatio) || 0));
  const r = typeof rng === 'function' ? Number(rng()) : Math.random();
  const unit = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 + (unit * 2 - 1) * ratio;
  const floor = Math.min(minMs, base);
  return Math.round(Math.min(maxMs, Math.max(floor, base * factor)));
}

function randBetween(min, max, rng) {
  const r = typeof rng === 'function' ? Number(rng()) : Math.random();
  const unit = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.round(min + unit * (max - min));
}

function findFirstPostLink() {
  // Runs inside the page. Returns the href of the first post permalink
  // currently visible in the viewport, or ''.
  const anchors = [...document.querySelectorAll('a[href*="/posts/"],a[href*="/permalink/"]')];
  for (const a of anchors) {
    const href = String(a.href || '');
    if (!/^https:\/\/(?:www|m|web)\.facebook\.com\//i.test(href)) continue;
    if (/\/(?:l\.php|flx\/|logout|comment|composer|sharer|share\.php|login|checkpoint)/i.test(href)) continue;
    const box = a.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (box.top >= 0 && box.top < window.innerHeight && box.left >= 0 && box.left < window.innerWidth) return href;
  }
  return '';
}

function findVisiblePostLinks() {
  // Runs inside the page. Collects visible real post permalinks in viewport order.
  const anchors = [...document.querySelectorAll('a[href*="/posts/"],a[href*="/permalink/"],a[href*="story_fbid="],a[href*="/photo"]')];
  const out = [];
  const seen = new Set();
  for (const a of anchors) {
    const href = String(a.href || '');
    if (!href || seen.has(href)) continue;
    if (!/^https:\/\/(?:www|m|web)\.facebook\.com\//i.test(href)) continue;
    if (/\/(?:l\.php|flx\/|logout|comment|composer|sharer|share\.php|login|checkpoint)/i.test(href)) continue;
    const box = a.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (box.top >= -40 && box.top < window.innerHeight + 120 && box.left >= 0 && box.left < window.innerWidth) {
      seen.add(href);
      out.push(href);
      if (out.length >= 12) break;
    }
  }
  return out;
}

async function scrollOnce(page, deltaY = 520) {
  try {
    if (page.mouse && typeof page.mouse.wheel === 'function') { await page.mouse.wheel(0, deltaY); return true; }
  } catch {}
  try { await page.evaluate(dy => window.scrollBy(0, dy), deltaY); return true; } catch { return false; }
}

async function smoothWheelScroll(page, totalDeltaY, {sleep, rng, isCanceled}) {
  const steps = randBetween(3, 5, rng);
  let moved = 0;
  for (let i = 0; i < steps; i++) {
    if (isCanceled()) break;
    const remaining = totalDeltaY - moved;
    const chunk = i === steps - 1 ? remaining : Math.round(remaining / (steps - i));
    await scrollOnce(page, chunk);
    moved += chunk;
    if (i < steps - 1) await sleep(randBetween(60, 140, rng));
  }
  return moved;
}

async function scrollFeed(page, pauses, sleep) {
  let stages = 0;
  for (const pause of pauses) {
    await scrollOnce(page, 520);
    stages++;
    await sleep(pause);
  }
  return stages;
}

// Returns {openedPost, stages} (and {openedCount, targetMs, actualMs} when targetDurationMs is provided). Never throws.
async function warmUpBrowse(page, {
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  step = async () => {},
  full = true,
  targetDurationMs = null,
  jitterRatio = 0.25,
  rng = Math.random,
  isCanceled = () => false,
  groupUrl = '',
} = {}) {
  // Legacy fixed-step mode when targetDurationMs is omitted (preserves V8.1.0 unit tests).
  if (targetDurationMs === null || targetDurationMs === undefined) {
    let openedPost = false, stages = 0;
    try {
      if (full) {
        await step('发帖前浏览养号：正在看信息流…');
        try { await page.goto(HOME_URL, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
        await sleep(1500);
        stages += await scrollFeed(page, FULL_SCROLLS, sleep);
        let link = '';
        try { link = await page.evaluate(findFirstPostLink) || ''; } catch {}
        if (link && isSafeWarmupPostUrl(link)) {
          try {
            await step('发帖前浏览养号：正在看一篇帖文…');
            await page.goto(link, {waitUntil: 'domcontentloaded', timeout: 45000});
            openedPost = true;
            await sleep(POST_DWELL_MS);
            try { await page.goBack({waitUntil: 'domcontentloaded', timeout: 30000}); } catch {}
            await sleep(1200);
            stages += await scrollFeed(page, SHORT_SCROLLS.slice(0, 2), sleep);
          } catch { /* opening the post is optional; the scroll already happened */ }
        }
      } else {
        await step('发帖前浏览养号：正在看当前页面…');
        stages += await scrollFeed(page, SHORT_SCROLLS, sleep);
      }
    } catch {}
    return {openedPost, stages};
  }

  // Realistic randomized browsing mode on Facebook Home feed.
  const clamped = clampWarmUpDurationMs(targetDurationMs, DEFAULT_WARMUP_DURATION_MS);
  if (clamped <= 0) return {openedPost: false, openedCount: 0, stages: 0, targetMs: 0, actualMs: 0};
  const baseBudget = full ? clamped : Math.min(clamped, 18000);
  const budgetMs = randomizeDuration(baseBudget, {jitterRatio, rng, minMs: full ? 3000 : 2000});
  let elapsed = 0, stages = 0, openedCount = 0;
  const visitedLinks = new Set();
  const wait = async (ms) => {
    if (isCanceled()) return;
    const remain = budgetMs - elapsed;
    if (remain <= 0) return;
    const chunk = Math.min(Math.max(100, Math.round(ms)), remain);
    await sleep(chunk);
    elapsed += chunk;
  };
  try {
    // 真实人工轨迹：优先逛 Facebook 首页帖文；时间充裕时自然切去小组动态/目标小组首页，
    // 或偶尔去视频流逛一会，绝不机械反复跳去专页自己主页；全程只读不互动。
    const extraStops = [];
    if (full && budgetMs >= 18000) {
      if (groupUrl && isSafeWarmupGroupUrl(groupUrl)) {
        extraStops.push({label: '目标小组首页', url: groupUrl});
      } else {
        extraStops.push({label: '小组信息流', url: GROUPS_FEED_URL});
      }
      if (budgetMs >= 42000 && rng() < 0.45) {
        extraStops.push({label: 'Facebook 视频流', url: WATCH_URL});
      }
    }
    const homePortionMs = extraStops.length ? Math.round(budgetMs * (extraStops.length === 1 ? 0.62 : 0.50)) : budgetMs;

    if (full) {
      const secLabel = Math.max(1, Math.round(budgetMs / 1000));
      await step(`发帖前浏览养号：打开 Facebook 首页，真实浏览信息流（本次约 ${secLabel} 秒）…`);
      try { await page.goto(HOME_URL, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
      await wait(randBetween(1600, 2800, rng));
    } else {
      const secLabel = Math.max(1, Math.round(budgetMs / 1000));
      await step(`发帖前浏览养号：正在真实浏览当前页面（本次约 ${secLabel} 秒）…`);
    }

    const browseCurrentFeed = async (stopAtMs, {allowOpenPost = true, feedLabel = 'Facebook 首页'} = {}) => {
      for (let i = 0; i < 40 && elapsed < stopAtMs && elapsed < budgetMs && !isCanceled(); i++) {
        const delta = randBetween(280, 680, rng);
        await smoothWheelScroll(page, delta, {sleep: ms => wait(ms), rng, isCanceled});
        stages++;
        if (elapsed >= stopAtMs || elapsed >= budgetMs || isCanceled()) break;
        await wait(randBetween(2200, 5600, rng));
        if (elapsed >= stopAtMs || elapsed >= budgetMs || isCanceled()) break;

        // Occasional slight scroll-back to mimic re-reading a post in the feed.
        if (stages >= 2 && rng() < 0.25 && stopAtMs - elapsed >= 2200) {
          await smoothWheelScroll(page, -randBetween(90, 180, rng), {sleep: ms => wait(ms), rng, isCanceled});
          await wait(randBetween(1200, 2400, rng));
        }

        // Open 1-2 real visible posts and read naturally.
        const maxPostsToOpen = budgetMs >= 50000 ? 2 : 1;
        if (allowOpenPost && stages >= 2 && openedCount < maxPostsToOpen && stopAtMs - elapsed >= 7000 && !isCanceled()) {
          let links = [];
          try {
            const res = await page.evaluate(findVisiblePostLinks);
            if (Array.isArray(res)) links = res;
            else if (typeof res === 'string' && res) links = [res];
          } catch {}
          const candidate = links.find(u => !visitedLinks.has(u) && isSafeWarmupPostUrl(u));
          if (candidate) {
            visitedLinks.add(candidate);
            try {
              await step(`发帖前浏览养号：正在阅读${feedLabel}第 ${openedCount + 1} 篇帖文…`);
              await page.goto(candidate, {waitUntil: 'domcontentloaded', timeout: 45000});
              openedCount++;
              await wait(randBetween(2400, 4200, rng));
              if (elapsed < budgetMs && !isCanceled()) {
                await smoothWheelScroll(page, randBetween(160, 360, rng), {sleep: ms => wait(ms), rng, isCanceled});
                await wait(randBetween(2600, 5200, rng));
              }
              if (!isCanceled()) {
                try { await page.goBack({waitUntil: 'domcontentloaded', timeout: 30000}); } catch {}
                await wait(randBetween(1200, 2200, rng));
              }
            } catch { /* opening a post is best-effort; never fail publishing */ }
          }
        }
      }
    };

    await browseCurrentFeed(homePortionMs, {allowOpenPost: full, feedLabel: 'Facebook 首页'});

    for (let idx = 0; idx < extraStops.length && elapsed < budgetMs && !isCanceled(); idx++) {
      const extra = extraStops[idx];
      const remainingStops = extraStops.length - idx;
      const sliceEnd = idx === extraStops.length - 1 ? budgetMs : Math.min(budgetMs, elapsed + Math.round((budgetMs - elapsed) / remainingStops));
      await step(`发帖前浏览养号：顺便逛逛${extra.label}…`);
      try { await page.goto(extra.url, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
      await wait(randBetween(1500, 2600, rng));
      await browseCurrentFeed(sliceEnd, {allowOpenPost: extra.url !== WATCH_URL, feedLabel: extra.label});
    }
  } catch {}
  return {openedPost: openedCount > 0, openedCount, stages, targetMs: budgetMs, actualMs: elapsed};
}

// V8.1.30: 个人号养号中心专用真实浏览引擎
// 模拟真实个人用户浏览 Facebook 首页信息流与该账号的固定养号小组池，
// 支持「按轮数」「按时长」「一直养号」三种频率模式，全程响应取消与时间段退出信号。
function probeLikeCandidate(minInteractions) {
  const articles = [...document.querySelectorAll('[role="article"]')];
  const parseCompact = raw => {
    const t = String(raw || '').replace(/[,，\s]+/g, '').trim();
    const m = t.match(/(\d+(?:\.\d+)?)([kKmM万千]?)/);
    if (!m) return 0;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return 0;
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'k' || unit === '千') return Math.round(n * 1000);
    if (unit === 'm') return Math.round(n * 1000000);
    if (unit === '万') return Math.round(n * 10000);
    return Math.round(n);
  };
  for (let i = 0; i < articles.length; i++) {
    const art = articles[i];
    const box = art.getBoundingClientRect();
    if (!box.width || !box.height || box.bottom < 0 || box.top > window.innerHeight) continue;
    const likeBtn = [...art.querySelectorAll('[role="button"]')].find(el => {
      const label = (el.getAttribute('aria-label') || el.innerText || '').trim();
      const pressed = el.getAttribute('aria-pressed');
      if (pressed === 'true') return false;
      return /^(?:like|赞|讚|赞一下|喜欢|sviđa mi se|свиђа ми се|нравится)$/i.test(label);
    });
    if (!likeBtn) continue;
    const btnBox = likeBtn.getBoundingClientRect();
    if (!btnBox.width || !btnBox.height || btnBox.top < 40 || btnBox.bottom > window.innerHeight - 20) continue;
    let reactions = 0;
    const reactionSpans = art.querySelectorAll('[aria-label*="Like"],[aria-label*="赞"],[aria-label*="reaction"],[aria-label*="人"],span[role="toolbar"] ~ div span,a[href*="reaction"]');
    for (const sp of reactionSpans) {
      const val = parseCompact(sp.getAttribute('aria-label') || sp.innerText || '');
      if (val > reactions) reactions = val;
    }
    if (reactions < Number(minInteractions || 0)) continue;
    return {x: Math.round(btnBox.left + btnBox.width / 2), y: Math.round(btnBox.top + btnBox.height / 2), reactions};
  }
  return null;
}

async function nurtureAccountBrowse(page, {
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  step = async () => {},
  onProgress = () => {},
  frequencyMode = 'rounds',
  rounds = 3,
  durationMinutes = 5,
  groupUrls = [],
  groupsPerRound = 2,
  browseHomeFeed = true,
  browseGroupPool = true,
  openPostsToRead = true,
  allowLike = false,
  minLikeInteractions = 25,
  rng = Math.random,
  isCanceled = () => false,
  shouldContinue = () => true,
} = {}) {
  const mode = ['continuous', 'always', 'duration', 'rounds'].includes(frequencyMode) ? (frequencyMode === 'always' ? 'continuous' : frequencyMode) : 'rounds';
  const maxRounds = mode === 'rounds' ? Math.max(1, Math.min(50, Math.trunc(Number(rounds) || 3))) : (mode === 'continuous' ? 40 : 60);
  const validGroups = [...new Set((Array.isArray(groupUrls) ? groupUrls : []).map(u => String(u || '').trim()).filter(isSafeWarmupGroupUrl))];
  const groupsEachRound = browseGroupPool && validGroups.length ? Math.min(validGroups.length, Math.max(1, Math.trunc(Number(groupsPerRound) || 2))) : 0;
  const estMsPerRound = Math.max(15000, (browseHomeFeed ? 22000 : 0) + groupsEachRound * 26000);
  const baseDurationMs = mode === 'duration'
    ? randomizeDuration(Math.max(1, Math.min(240, Number(durationMinutes) || 5)) * 60000, {jitterRatio: 0.15, rng, minMs: 20000, maxMs: 240 * 60000})
    : (mode === 'continuous' ? 30 * 60000 : maxRounds * estMsPerRound);

  const startedAtMs = Date.now();
  let endsAtMs = startedAtMs + baseDurationMs;
  const emitProgress = (currentRound, label = '') => {
    try {
      if (mode === 'rounds' && currentRound > 1) {
        const remRounds = Math.max(1, maxRounds - currentRound + 1);
        endsAtMs = Date.now() + remRounds * estMsPerRound;
      }
      onProgress({
        mode,
        currentRound,
        totalRounds: mode === 'rounds' ? maxRounds : null,
        startedAt: new Date(startedAtMs).toISOString(),
        endsAt: new Date(endsAtMs).toISOString(),
        label,
      });
    } catch {}
  };
  emitProgress(1, '开始浏览养号');

  let elapsed = 0, stages = 0, openedCount = 0, groupsVisited = 0, likesGiven = 0, roundsCompleted = 0;
  const visitedPosts = new Set();
  const maxLikesPerSession = 2;

  const stopNow = () => isCanceled() || !shouldContinue() || (mode === 'duration' && elapsed >= baseDurationMs) || (mode === 'continuous' && elapsed >= baseDurationMs);
  const wait = async (ms) => {
    if (stopNow()) return;
    const remain = mode === 'rounds' ? ms : Math.max(0, baseDurationMs - elapsed);
    const chunk = Math.min(Math.max(100, Math.round(ms)), remain || ms);
    if (chunk <= 0) return;
    await sleep(chunk);
    elapsed += chunk;
  };

  const browseStop = async (url, label, {scrollCount = 4, canOpenPost = true, canLike = false} = {}) => {
    if (stopNow()) return;
    await step(`个人号养号：正在浏览${label}…`);
    try { await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 45000}); } catch {}
    await wait(randBetween(1800, 3200, rng));
    for (let s = 0; s < scrollCount && !stopNow(); s++) {
      await smoothWheelScroll(page, randBetween(320, 740, rng), {sleep: ms => wait(ms), rng, isCanceled: stopNow});
      stages++;
      await wait(randBetween(2400, 5800, rng));
      if (stopNow()) break;

      // 偶发轻微回滚重看，模拟真实阅读节奏
      if (s >= 1 && rng() < 0.28) {
        await smoothWheelScroll(page, -randBetween(90, 200, rng), {sleep: ms => wait(ms), rng, isCanceled: stopNow});
        await wait(randBetween(1200, 2400, rng));
      }

      // 可选：仅在用户主动开启点赞且互动数达到阈值时，轻量点赞高互动帖
      if (canLike && allowLike && likesGiven < maxLikesPerSession && s >= 1 && rng() < 0.4 && !stopNow()) {
        try {
          const hit = await page.evaluate(probeLikeCandidate, minLikeInteractions);
          if (hit && page.mouse && typeof page.mouse.click === 'function') {
            await page.mouse.click(hit.x, hit.y);
            likesGiven++;
            await step(`个人号养号：已为高互动帖点赞（互动数 ${hit.reactions} ≥ ${minLikeInteractions}）`);
            await wait(randBetween(1200, 2400, rng));
          }
        } catch {}
      }

      // 随机点进 1 篇可见真实帖文深度阅读再返回
      if (canOpenPost && openPostsToRead && s === Math.floor(scrollCount / 2) && !stopNow()) {
        let links = [];
        try {
          const res = await page.evaluate(findVisiblePostLinks);
          if (Array.isArray(res)) links = res;
        } catch {}
        const candidate = links.find(u => !visitedPosts.has(u) && isSafeWarmupPostUrl(u));
        if (candidate) {
          visitedPosts.add(candidate);
          try {
            await step(`个人号养号：正在阅读${label}的帖文详情…`);
            await page.goto(candidate, {waitUntil: 'domcontentloaded', timeout: 45000});
            openedCount++;
            await wait(randBetween(2800, 5200, rng));
            if (!stopNow()) {
              await smoothWheelScroll(page, randBetween(180, 420, rng), {sleep: ms => wait(ms), rng, isCanceled: stopNow});
              await wait(randBetween(2400, 4800, rng));
            }
            if (!stopNow()) {
              try { await page.goBack({waitUntil: 'domcontentloaded', timeout: 30000}); } catch {}
              await wait(randBetween(1200, 2200, rng));
            }
          } catch {}
        }
      }
    }
  };

  try {
    for (let r = 0; r < maxRounds && !stopNow(); r++) {
      const roundLabel = mode === 'rounds' ? `第 ${r + 1}/${maxRounds} 轮` : `第 ${r + 1} 轮`;
      emitProgress(r + 1, `正在执行${roundLabel}养号浏览`);
      if (browseHomeFeed) {
        await browseStop(HOME_URL, `Facebook 首页信息流（${roundLabel}）`, {scrollCount: randBetween(3, 5, rng), canOpenPost: true, canLike: false});
      }
      if (browseGroupPool && !stopNow()) {
        if (validGroups.length) {
          // 从账号的固定养号小组池中随机挑选 groupsPerRound 个小组逛一遍
          const shuffled = [...validGroups].sort(() => (rng() - 0.5));
          const pickCount = Math.min(validGroups.length, Math.max(1, Math.trunc(Number(groupsPerRound) || 2)));
          for (let gi = 0; gi < pickCount && !stopNow(); gi++) {
            const gUrl = shuffled[gi];
            groupsVisited++;
            await browseStop(gUrl, `固定养号小组 ${gi + 1}/${pickCount}（${roundLabel}）`, {scrollCount: randBetween(3, 5, rng), canOpenPost: true, canLike: true});
          }
        } else {
          await browseStop(GROUPS_FEED_URL, `Facebook 小组动态流（${roundLabel}）`, {scrollCount: randBetween(3, 4, rng), canOpenPost: true, canLike: true});
        }
      }
      if (!browseHomeFeed && !browseGroupPool) {
        await browseStop(HOME_URL, `Facebook 首页信息流（${roundLabel}）`, {scrollCount: 3, canOpenPost: true, canLike: false});
      }
      roundsCompleted++;
      if (!stopNow() && r + 1 < maxRounds) {
        await step(`个人号养号：完成${roundLabel}，自然停顿后进入下一轮…`);
        await wait(randBetween(2500, 5000, rng));
      }
    }
  } catch {}

  return {
    roundsCompleted,
    groupsVisited,
    openedCount,
    likesGiven,
    stages,
    actualMs: elapsed,
    canceled: isCanceled(),
  };
}

module.exports = {
  warmUpBrowse,
  nurtureAccountBrowse,
  clampWarmUpDurationMs,
  randomizeDuration,
  FULL_SCROLLS,
  SHORT_SCROLLS,
  POST_DWELL_MS,
  DEFAULT_WARMUP_DURATION_MS,
  MAX_WARMUP_DURATION_MS,
};
