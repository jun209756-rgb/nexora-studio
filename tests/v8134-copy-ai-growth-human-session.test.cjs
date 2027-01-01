'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  RECORDS_COPY_HEADERS,
  buildRecordsCopyTSV,
  computeGrowthAnalytics,
  buildDirectionProfileFromState,
  scorePostTargetWithDirection,
} = require('../src/main/insights-engine.cjs');
const {planBulkRandomSchedule} = require('../src/main/bulk-schedule.cjs');
const {templates} = require('../src/main/imports.cjs');
const {NURTURE_POST_IMPORT_HEADERS, parseNurturePostsImport} = require('../src/main/nurture.cjs');
const {createDomain, defaultState, validateState} = require('../src/main/domain.cjs');
const {createScheduler} = require('../src/main/scheduler.cjs');
const {
  pickHumanSessionBurstTarget,
  decideHumanSessionKeepAlive,
} = require('../src/main/browser.cjs');
const {visualClick} = require('../src/main/browser-visual.cjs');

function memoryStore(initial) {
  let current = structuredClone(initial || defaultState());
  return {
    read: () => structuredClone(current),
    update: (_label, fn) => {
      const next = structuredClone(current);
      fn(next);
      validateState(next);
      current = next;
    },
  };
}

const PAGE1 = '900000000000112';
const PAGE2 = '900000000000113';
const GRP_HOT = '900000000000103';
const GRP_MID = '900000000000104';
const GRP_WEAK = '900000000000105';

function seedAnalyticsState() {
  const s = defaultState();
  s.settings.timezone = 'Europe/Athens';
  s.pages.push(
    {id: PAGE1, name: 'Marija Marković', url: `https://www.facebook.com/${PAGE1}`, avatar: 'https://scontent.example.com/page1-avatar.jpg'},
    {id: PAGE2, name: '正统之光', url: `https://www.facebook.com/${PAGE2}`, avatar: 'https://drive.google.com/file/d/1AvatarDriveFileId12345/view'},
  );
  s.groups.push(
    {id: GRP_HOT, name: 'Tumane u srcu', url: `https://www.facebook.com/groups/${GRP_HOT}`, memberCount: 84000, group: '祈福'},
    {id: GRP_MID, name: '美味食谱', url: `https://www.facebook.com/groups/${GRP_MID}`, memberCount: 15000, group: '美食'},
    {id: GRP_WEAK, name: '冷门小组', url: `https://www.facebook.com/groups/${GRP_WEAK}`, memberCount: 3000, group: '其他'},
  );
  s.accounts.push(
    {id: 'acc_1', name: 'Mick Jonathan', status: 'verified', verified: true},
    {id: 'acc_2', name: 'Sme Mary', status: 'verified', verified: true},
  );
  for (const pid of [PAGE1, PAGE2]) {
    for (const gid of [GRP_HOT, GRP_MID, GRP_WEAK]) s.pools.push({page: pid, group: gid, enabled: true});
    for (const aid of ['acc_1', 'acc_2']) s.bindings.push({page: pid, account: aid});
  }
  s.posts.push(
    {id: 'p_hot1', foreign: 'Bog te čuva! Odgovori AMIN ako veruješ 🙏', zh: '上帝保佑祈福平安', drive: '1HotDriveImgId1234567890', publishMode: 'text_image', group: '祈福', aiTags: ['祈福互动']},
    {id: 'p_hot2', foreign: 'Dobro jutro i blagoslovljen dan! Napiši Amin ❤️', zh: '早安祈福问候', drive: '2HotDriveImgId1234567890', publishMode: 'reels', group: '祈福', aiTags: ['祈福互动', '早安']},
    {id: 'p_weak1', foreign: 'Plain text update', zh: '普通日常', drive: '', publishMode: 'text', group: '其他'},
    {id: 'p_weak2', foreign: 'Another plain note', zh: '随笔记录', drive: '', publishMode: 'text', group: '其他'},
    {id: 'p_new1', foreign: 'Neka Bog blagoslovi tvoju porodicu! Napiši AMIN 🙏', zh: '家庭祈福口令', drive: '3NewDriveImgId1234567890', publishMode: 'text_image', group: '祈福', aiTags: ['祈福互动']},
    {id: 'p_new2', foreign: 'Blagoslovljen dan svima! ❤️', zh: '日常祝福', drive: '4NewDriveImgId1234567890', publishMode: 'reels', group: '祈福'},
  );
  // 2026-12-01T10:15:00Z = 12:15 Europe/Athens (UTC+2)
  // 2026-12-01T17:20:00Z = 19:20 Europe/Athens (UTC+2)
  s.records.push(
    {
      id: 'rec_1', page: PAGE1, post: 'p_hot1', target: GRP_HOT, account: 'acc_1',
      link: `https://www.facebook.com/groups/${GRP_HOT}/posts/1001/`,
      published: '2026-12-01T10:15:00.000Z', captured: '2026-12-01T12:00:00.000Z',
      likes: 120, comments: 45, shares: 30, history: [], identityType: 'page',
      thumbUrl: 'https://scontent.example.com/thumb1.jpg',
      contentSnapshot: {caption: 'Bog te čuva! Odgovori AMIN ako veruješ 🙏', zh: '上帝保佑祈福平安', drive: '1HotDriveImgId1234567890', mime: 'image/jpeg', known: true},
    },
    {
      id: 'rec_2', page: PAGE1, post: 'p_hot2', target: GRP_HOT, account: 'acc_1',
      link: 'https://www.facebook.com/reel/2002/',
      published: '2026-12-01T17:20:00.000Z', captured: '2026-12-01T18:00:00.000Z',
      likes: 200, comments: 60, shares: 50, history: [], identityType: 'page',
      contentSnapshot: {caption: 'Dobro jutro i blagoslovljen dan! Napiši Amin ❤️', zh: '早安祈福问候', drive: '2HotDriveImgId1234567890', mime: 'video/mp4', known: true},
    },
    {
      id: 'rec_3', page: PAGE2, post: 'p_weak1', target: GRP_WEAK, account: 'acc_2',
      link: `https://www.facebook.com/groups/${GRP_WEAK}/posts/3003/`,
      published: '2026-12-01T02:10:00.000Z', captured: '2026-12-01T05:00:00.000Z',
      likes: 2, comments: 0, shares: 0, history: [], identityType: 'page',
      contentSnapshot: {caption: 'Plain text update', zh: '普通日常', known: true},
    },
    {
      id: 'rec_4', page: PAGE2, post: 'p_weak2', target: GRP_WEAK, account: 'acc_2',
      link: `https://www.facebook.com/groups/${GRP_WEAK}/posts/3004/`,
      published: '2026-12-01T02:40:00.000Z', captured: '2026-12-01T05:00:00.000Z',
      likes: 1, comments: 0, shares: 0, history: [], identityType: 'page',
      contentSnapshot: {caption: 'Another plain note', zh: '随笔记录', known: true},
    },
    // Personal nurture record MUST be excluded from both TSV copy and analytics
    {
      id: 'rec_nurture', page: PAGE1, post: 'p_weak1', target: '@profile', account: 'acc_1',
      link: `https://www.facebook.com/groups/${GRP_MID}/posts/9999/`,
      published: '2026-12-01T10:15:00.000Z', captured: '2026-12-01T12:00:00.000Z',
      likes: 9999, comments: 999, shares: 999, history: [], identityType: 'personal', source: 'nurture',
    },
  );
  return s;
}

test('V8.1.34: one-click records copy TSV outputs exact 9 columns with =IMAGE() formulas and excludes personal nurture posts', () => {
  const s = seedAnalyticsState();
  const {tsv, rowCount, headers} = buildRecordsCopyTSV(s.records, s);
  assert.deepEqual(headers, [
    '帖文缩略图', '引导语', '专页头像', '专页名字', '发布时间', '点赞', '评论', '分享', '帖文链接',
  ]);
  assert.deepEqual(headers, RECORDS_COPY_HEADERS);
  assert.equal(rowCount, 4, 'Must exclude the personal nurture record');

  const lines = tsv.split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], RECORDS_COPY_HEADERS.join('\t'));

  const row1 = lines[1].split('\t');
  assert.equal(row1.length, 9);
  assert.equal(row1[0], '=IMAGE("https://scontent.example.com/thumb1.jpg")');
  assert.match(row1[1], /Bog te čuva/);
  assert.equal(row1[2], '=IMAGE("https://scontent.example.com/page1-avatar.jpg")');
  assert.equal(row1[3], 'Marija Marković');
  assert.equal(row1[4], '2026-12-01 12:15');
  assert.equal(row1[5], '120');
  assert.equal(row1[6], '45');
  assert.equal(row1[7], '30');
  assert.equal(row1[8], `https://www.facebook.com/groups/${GRP_HOT}/posts/1001/`);

  // Drive fallback converts Drive IDs into =IMAGE("https://drive.google.com/thumbnail?id=...&sz=w800")
  const row2 = lines[2].split('\t');
  assert.equal(row2[0], '=IMAGE("https://drive.google.com/thumbnail?id=2HotDriveImgId1234567890&sz=w800")');
  const row3 = lines[3].split('\t');
  assert.equal(row3[2], '=IMAGE("https://drive.google.com/thumbnail?id=1AvatarDriveFileId12345&sz=w400")');
});

test('V8.1.34: computeGrowthAnalytics ranks Page x Group tiers, golden hours, content modes, elements, and topics honestly', () => {
  const s = seedAnalyticsState();
  const res = computeGrowthAnalytics(s);

  assert.equal(res.summary.postCount, 4, 'Nurture record must be excluded');
  assert.equal(res.summary.collectedCount, 4);

  // Page x Group ranking: Marija Marković -> Tumane u srcu must be #1 hot; 正统之光 -> 冷门小组 must be weak
  assert.equal(res.pageGroupMatrix[0].pageId, PAGE1);
  assert.equal(res.pageGroupMatrix[0].targetId, GRP_HOT);
  assert.equal(res.pageGroupMatrix[0].tier, 'hot');
  const weakRow = res.pageGroupMatrix.find(c => c.targetId === GRP_WEAK);
  assert.equal(weakRow.tier, 'weak');

  // Golden hours in Europe/Athens should put 19:00 and 12:00 at the top
  const goldenHourNums = res.goldenHours.map(h => h.hour);
  assert.ok(goldenHourNums.includes(19) && goldenHourNums.includes(12));

  // Elements: 信仰祈福 / 互动口令 must outrank plain text
  const topElements = res.elementMatrix.map(e => e.label);
  assert.ok(topElements.includes('信仰祈福 / 情感祝福'));
  assert.ok(topElements.includes('互动口令 / 提问引导'));

  // Topics: 祈福互动 AI tag must rank near the top
  assert.ok(res.topicRankings.some(t => t.label === '祈福互动'));
});

test('V8.1.34: AI direction profile integrates saved analyses + real data and guides planBulkRandomSchedule & golden hours', () => {
  const s = seedAnalyticsState();
  s.analyses.push({
    id: 'ana_1',
    created: '2026-12-01T14:00:00.000Z',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    text: '## 重点方向\n优先用 Marija Marković 发 Tumane u srcu，主力黄金时段 12:00 / 19:00。',
    sampleCount: 4,
    directionProfile: {
      summary: '主攻 Marija Marković → Tumane u srcu，避开冷门小组',
      preferredPairs: [{pageId: PAGE1, targetId: GRP_HOT, weight: 4.0, reason: 'AI 重点放量组合'}],
      avoidPairs: [{pageId: PAGE2, targetId: GRP_WEAK, reason: '低互动暂缓'}],
      preferredHours: [12, 19],
      preferredModes: ['reels', 'text_image'],
      winningTopics: ['祈福互动'],
      winningElements: ['信仰祈福 / 情感祝福', '互动口令 / 提问引导'],
    },
  });

  const profile = buildDirectionProfileFromState(s, {pageIds: [PAGE1, PAGE2]});
  assert.equal(profile.source, 'ai-and-data');
  assert.deepEqual(profile.preferredHours.slice(0, 2), [12, 19]);

  // Score check: p_new1 on PAGE1 -> GRP_HOT should dramatically outscore PAGE2 -> GRP_WEAK
  const groupsById = new Map(s.groups.map(g => [g.id, g]));
  const pNew1 = s.posts.find(p => p.id === 'p_new1');
  const hotScore = scorePostTargetWithDirection(pNew1, PAGE1, GRP_HOT, profile, groupsById);
  const weakScore = scorePostTargetWithDirection(pNew1, PAGE2, GRP_WEAK, profile, groupsById);
  assert.ok(hotScore.weight > weakScore.weight * 4, `hot(${hotScore.weight}) should strongly outscore weak(${weakScore.weight})`);

  // Monte Carlo check over 60 trials: ai-guided bulk scheduling picks GRP_HOT far more often than GRP_WEAK
  let hotHits = 0, weakHits = 0;
  for (let trial = 0; trial < 60; trial++) {
    let seed = (trial + 1) * 7919;
    const rng = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
    const plan = planBulkRandomSchedule({
      posts: [pNew1],
      countPerPost: 1,
      pageIds: [PAGE1, PAGE2],
      includePageHome: false,
      selectedGroupIds: [GRP_HOT, GRP_WEAK],
      selectedAccountIds: ['acc_1', 'acc_2'],
      pools: s.pools,
      bindings: s.bindings,
      jobs: [],
      records: s.records,
      groups: s.groups,
      directionProfile: profile,
      strategy: 'ai-guided',
      rng,
    });
    assert.equal(plan.strategy, 'ai-guided');
    if (plan.entries[0]?.target === GRP_HOT) hotHits++;
    if (plan.entries[0]?.target === GRP_WEAK) weakHits++;
  }
  assert.ok(hotHits > weakHits * 3, `Expected GRP_HOT(${hotHits}) >> GRP_WEAK(${weakHits})`);

  // createJobs aligns randomized times toward preferredHours when requested
  // Remove personal nurture record (with @profile) before strict SQLite/validateState store update
  s.records = s.records.filter(r => r.id !== 'rec_nurture');
  const store = memoryStore(s);
  const domain = createDomain(store);
  const created = domain.createJobs({
    entries: [
      {post: 'p_new1', page: PAGE1, target: GRP_HOT, accounts: ['acc_1']},
      {post: 'p_new2', page: PAGE1, target: GRP_MID, accounts: ['acc_1']},
    ],
    startAt: '2026-12-01T06:00:00.000Z', // 08:00 Athens -> nearest preferred hour is 12:00 Athens!
    intervalMinutes: 10,
    mode: 'automatic',
    randomizeTimes: true,
    preferredHours: [12, 19],
  });
  assert.equal(created.length, 2);
  const firstLocalHour = Number(new Intl.DateTimeFormat('en-US', {timeZone: 'Europe/Athens', hour: '2-digit', hourCycle: 'h23'}).format(new Date(created[0].time))) % 24;
  assert.ok([12, 19].includes(firstLocalHour), `Expected golden hour 12 or 19, got ${firstLocalHour}`);
});

test('V8.1.34: nurture post import headers are 100% unified with Page post library headers', () => {
  assert.deepEqual(NURTURE_POST_IMPORT_HEADERS, templates.posts.headers);
  const tsv = [
    templates.posts.headers.join('\t'),
    '祈福\tBog vas čuva!\t上帝保佑\tG088\thttps://example.com\t\thttps://drive.google.com/file/d/1CoverId1234567890/view\thttps://drive.google.com/file/d/1VideoId1234567890/view\tReels\t\t测试备注\t',
  ].join('\n');
  const parsed = parseNurturePostsImport(tsv);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].group, '祈福');
  assert.equal(parsed.rows[0].guideNo, 'G088');
  assert.equal(parsed.rows[0].cover, 'https://drive.google.com/file/d/1CoverId1234567890/view');
  assert.equal(parsed.rows[0].publishMode, 'reels');
  assert.equal(parsed.rows[0].note, '测试备注');
});

test('V8.1.34: human-like session keep-alive, randomized 2-5 burst rotation, scheduler reuse/rotation, and organic click variation', async () => {
  // 1. Burst targets span 2..5 (weighted around 3-4)
  const samples = new Set([0.05, 0.25, 0.65, 0.95].map(v => pickHumanSessionBurstTarget(() => v)));
  assert.deepEqual([...samples].sort((a, b) => a - b), [2, 3, 4, 5]);

  // 2. Keep browser open when upcoming job is soon and burst not reached
  const keep = decideHumanSessionKeepAlive({
    humanLikeSession: true,
    postsInSession: 1,
    targetBurst: 4,
    hasUpcomingSoon: true,
    nextJobInMs: 5 * 60000,
    hasOtherHealthyAccounts: true,
    rng: () => 0.5,
  });
  assert.equal(keep.keepOpen, true);
  assert.equal(keep.rotateAccount, false);
  assert.equal(keep.reason, 'human-session-keepalive');

  // 3. Close and rotate when randomized 3-4 burst limit reached
  const rotate = decideHumanSessionKeepAlive({
    humanLikeSession: true,
    postsInSession: 4,
    targetBurst: 4,
    hasUpcomingSoon: true,
    hasOtherHealthyAccounts: true,
    rng: () => 0.5,
  });
  assert.equal(rotate.keepOpen, false);
  assert.equal(rotate.rotateAccount, true);
  assert.equal(rotate.reason, 'burst-complete-rotate');

  // 4. Spontaneous human close mid-burst (~14% chance, non-mechanical!)
  const spontaneous = decideHumanSessionKeepAlive({
    humanLikeSession: true,
    postsInSession: 2,
    targetBurst: 4,
    hasUpcomingSoon: true,
    hasOtherHealthyAccounts: true,
    rng: () => 0.05,
  });
  assert.equal(spontaneous.keepOpen, false);
  assert.equal(spontaneous.reason, 'spontaneous-close');

  // 5. Close normally when no upcoming job soon (single post / end of batch)
  const endBatch = decideHumanSessionKeepAlive({
    humanLikeSession: true,
    postsInSession: 1,
    targetBurst: 4,
    hasUpcomingSoon: false,
    hasOtherHealthyAccounts: true,
    rng: () => 0.5,
  });
  assert.equal(endBatch.keepOpen, false);
  assert.equal(endBatch.reason, 'no-upcoming-soon');

  // 6. Scheduler reuses warm account first, then rotates away once account finishes its burst
  const s = seedAnalyticsState();
  s.records = s.records.filter(r => r.id !== 'rec_nurture');
  s.settings.defaultPageIntervalMinutes = 0;
  s.settings.humanLikeSession = true;
  const baseMs = Date.parse('2026-12-01T15:00:00.000Z');
  s.jobs.push(
    {
      id: 'job_warm_reuse', post: 'p_new1', page: PAGE1, target: GRP_HOT,
      account: 'acc_2', accounts: ['acc_2', 'acc_1'], time: '2026-12-01T14:59:00.000Z',
      mode: 'automatic', status: 'armed', armedAt: '2026-12-01T14:50:00.000Z', created: '2026-12-01T14:50:00.000Z',
    },
    {
      id: 'job_after_rotate', post: 'p_new2', page: PAGE1, target: GRP_MID,
      account: 'acc_1', accounts: ['acc_1', 'acc_2'], time: '2026-12-01T15:10:00.000Z',
      mode: 'automatic', status: 'armed', armedAt: '2026-12-01T14:51:00.000Z', created: '2026-12-01T14:51:00.000Z',
    },
  );
  const store = memoryStore(s);
  let nowMs = baseMs;
  let currentHints = {warmAccountIds: ['acc_1'], rotatedOutAccountIds: []};
  const dispatched = [];
  const fakeBrowser = {
    listTasks: () => [],
    getSessionHints: () => currentHints,
    prepare: (jobId, opts) => {
      const liveJob = store.read().jobs.find(j => j.id === jobId);
      dispatched.push({jobId, account: opts?.accountId || liveJob?.account});
      store.update('mark posted', st => {
        const j = st.jobs.find(x => x.id === jobId);
        if (j) j.status = 'posted';
      });
    },
    cancel: () => {},
  };
  const scheduler = createScheduler({store, browser: fakeBrowser, now: () => nowMs, autoTick: false});
  await scheduler.tick();
  assert.equal(dispatched[0].jobId, 'job_warm_reuse');
  assert.equal(dispatched[0].account, 'acc_1', 'Should reuse already-warm acc_1 browser instead of opening acc_2');

  // Now acc_1 finished its 3-4 post burst -> rotatedOut; next job on page_1 must rotate to acc_2!
  currentHints = {warmAccountIds: [], rotatedOutAccountIds: ['acc_1']};
  nowMs = Date.parse('2026-12-01T15:11:00.000Z');
  await scheduler.tick();
  assert.equal(dispatched[1].jobId, 'job_after_rotate');
  assert.equal(dispatched[1].account, 'acc_2', 'Should naturally rotate to acc_2 after acc_1 burst finished');
  scheduler.close();

  // 7. visualClick uses organic offset & steps when humanLikeSession=true (not robotic center 150,80)
  const moves = [];
  const mockPage = {context: () => ({}), evaluate: async () => {}, mouse: {move: async (x, y, o) => moves.push({x, y, steps: o.steps})}};
  const mockTarget = {scrollIntoViewIfNeeded: async () => {}, boundingBox: async () => ({x: 100, y: 60, width: 100, height: 40}), click: async () => {}};
  await visualClick(mockPage, mockTarget, {settings: {showBrowserWindow: true, operationPaceMs: 200, humanLikeSession: true}, sleep: async () => {}, rng: () => 0.1});
  assert.ok(moves[0].x !== 150 || moves[0].y !== 80 || moves[0].steps !== 16, 'Human click should vary from robotic exact center');
  assert.ok(moves[0].x >= 134 && moves[0].x <= 166 && moves[0].y >= 74 && moves[0].y <= 86, 'Click must stay safely inside button bounds');
});

test('V8.1.34: static IPC, UI copy/analytics/AI-schedule, humanLikeSession setting, and version 8.1.34 checks', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '8.1.90');

  const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.cjs'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'src/main/main.cjs'), 'utf8');
  const insights = fs.readFileSync(path.join(ROOT, 'src/renderer/Insights.jsx'), 'utf8');
  const pub = fs.readFileSync(path.join(ROOT, 'src/renderer/Publishing.jsx'), 'utf8');
  const settings = fs.readFileSync(path.join(ROOT, 'src/renderer/Settings.jsx'), 'utf8');

  assert.ok(preload.includes("'ai:recommend-schedule'"), 'preload must whitelist ai:recommend-schedule');
  assert.ok(main.includes("case 'ai:recommend-schedule':"), 'main.cjs must handle ai:recommend-schedule');
  assert.ok(insights.includes('buildRecordsCopyTSV') && insights.includes('一键复制采集结果'), 'Insights.jsx must expose one-click copy of collected records');
  assert.ok(insights.includes('computeGrowthAnalytics') && insights.includes('MarkdownReport'), 'Insights.jsx must render upgraded growth analytics and Markdown AI reports');
  assert.ok(pub.includes('buildDirectionProfileFromState') && pub.includes('ai:recommend-schedule') && pub.includes('让 AI 实时介入制定本批排帖方向'), 'BulkScheduleModal must integrate AI direction and live consultation');
  assert.ok(settings.includes('humanLikeSession') && settings.includes('真人化随机节奏与浏览器保活'), 'Settings.jsx must expose humanLikeSession toggle');
});
