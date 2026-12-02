'use strict';

// V8.1.34: 发布记录一键复制、量化增长分析引擎、以及 AI 方向排帖画像（纯函数，主进程与渲染进程共用）
// 严格遵循数据诚实原则：
//   - 仅统计专页发布记录，彻底排除个人账号养号发帖；
//   - 缺失/未采集互动保持 null，绝不当 0 参与均值计算；
//   - 所有权重、分级、时段与元素胜率全部来自真实样本，不凭空编造指标。

const RECORDS_COPY_HEADERS = [
  '帖文缩略图',
  '引导语',
  '专页头像',
  '专页名字',
  '发布时间',
  '点赞',
  '评论',
  '分享',
  '帖文链接',
];

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const MODE_LABELS = {
  reels: 'Reels 短视频',
  video: '视频帖',
  text_image: '图文帖',
  image: '纯图片素材',
  bg_text: '彩色背景文字',
  bg_text_image: '彩底文字+图',
  local_composite: '本地合成图',
  text: '纯文字帖',
};

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'from', 'have', 'are', 'was', 'were',
  'will', 'not', 'but', 'all', 'can', 'one', 'our', 'out', 'has', 'had', 'they', 'their', 'what',
  'when', 'who', 'how', 'into', 'just', 'more', 'very', 'about', 'like', 'been', 'only', 'also',
  'https', 'http', 'www', 'com', 'facebook', 'groups', 'posts', 'reel', 'video', 'photo',
  'ako', 'ali', 'bih', 'bilo', 'biti', 'bez', 'dok', 'gde', 'ili', 'ima', 'ime', 'ipak', 'ispod',
  'iznad', 'jako', 'jedan', 'jedna', 'jedno', 'jer', 'jeste', 'jos', 'još', 'kad', 'kada', 'kao',
  'koja', 'koje', 'koji', 'koju', 'kroz', 'malo', 'meni', 'mene', 'moze', 'može', 'nad', 'nam',
  'nama', 'nas', 'naš', 'naša', 'naše', 'nece', 'neće', 'nego', 'neka', 'neki', 'neko', 'nema',
  'nije', 'nikad', 'niko', 'nisam', 'nista', 'ništa', 'nje', 'njega', 'njen', 'njih', 'novi',
  'oda', 'odmah', 'oko', 'ona', 'oni', 'ono', 'ova', 'ovaj', 'ovde', 'ove', 'ovo', 'ovog', 'pod',
  'posle', 'pre', 'preko', 'prvi', 'put', 'radi', 'sada', 'samo', 'sve', 'svi', 'svoj', 'svoje',
  'svoju', 'tada', 'taj', 'tako', 'tamo', 'tebe', 'tebi', 'tek', 'tvoj', 'tvoja', 'tvoje', 'uvek',
  'vas', 'vaš', 'vaša', 'vaše', 'vec', 'već', 'vise', 'više', 'vrlo', 'zašto', 'zato', 'zbog',
  '素材帖', '未附加引导语', '历史正文未留存', '测试', '默认', '无引导语', '一个', '这个', '那个', '我们', '你们', '他们', '可以', '已经', '不要', '没有', '不是', '如果', '因为', '所以', '但是',
]);

function knownNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPageOnlyRecord(record, state = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.isNurture === true || record.identityType === 'personal' || record.target === '@profile') return false;
  const src = String(record.source || '').toLowerCase();
  const snapSrc = String(record.contentSnapshot?.source || '').toLowerCase();
  if (src === 'nurture' || src.includes('养号') || src.includes('个人号') || snapSrc === 'nurture') return false;
  const pid = String(record.page || '').trim();
  if (!pid || pid === '@profile' || pid === 'personal') return false;
  const pages = Array.isArray(state?.pages) ? state.pages : [];
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  if (pages.length && !pages.some(p => String(p?.id || '') === pid)) {
    if (accounts.some(a => String(a?.id || '') === pid || (a?.fbid && String(a.fbid) === pid))) return false;
  }
  const nurtureLinks = new Set((state?.nurture?.jobs || []).map(nj => String(nj?.link || '').trim()).filter(Boolean));
  if (nurtureLinks.size && record.link && nurtureLinks.has(String(record.link).trim())) {
    const backedByPageJob = (state?.jobs || []).some(j => j?.link && String(j.link).trim() === String(record.link).trim() && String(j.page || '') === pid);
    if (!backedByPageJob) return false;
  }
  return true;
}

function extractDriveIdLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const first = s.replace(/(https?:\/\/)/gi, '\n$1').split(/[\r\n,;，；|\s]+/).map(x => x.trim()).filter(Boolean)[0] || '';
  if (!first) return '';
  if (/^[A-Za-z0-9_-]{15,120}$/.test(first)) return first;
  const mPath = first.match(/\/(?:file\/d|d)\/([A-Za-z0-9_-]{10,120})/);
  if (mPath) return mPath[1];
  const mQuery = first.match(/[?&]id=([A-Za-z0-9_-]{10,120})/);
  if (mQuery) return mQuery[1];
  return '';
}

function resolveHttpImageUrl(candidate, driveSize = 'w800') {
  const s = String(candidate || '').trim();
  if (!s) return '';
  const imgMatch = s.match(/IMAGE\s*\(\s*["']([^"']+)["']/i);
  const unwrapped = imgMatch ? imgMatch[1].trim() : s;
  if (/drive\.google\.com|docs\.google\.com/i.test(unwrapped)) {
    const id = extractDriveIdLoose(unwrapped);
    if (id) return `https://drive.google.com/thumbnail?id=${id}&sz=${driveSize}`;
  }
  if (/^https?:\/\//i.test(unwrapped)) return unwrapped;
  const id = extractDriveIdLoose(unwrapped);
  if (id) return `https://drive.google.com/thumbnail?id=${id}&sz=${driveSize}`;
  return '';
}

function resolveRecordThumbUrl(record, post) {
  const snap = record?.contentSnapshot || {};
  const candidates = [
    record?.thumbUrl,
    record?.thumbnail,
    snap.thumbUrl,
    post?.cover,
    post?.thumbUrl,
    snap.drive,
    post?.drive,
  ];
  for (const c of candidates) {
    const u = resolveHttpImageUrl(c, 'w800');
    if (u) return u;
  }
  return '';
}

function resolvePageAvatarUrl(pageEntity) {
  if (!pageEntity || typeof pageEntity !== 'object') return '';
  for (const c of [pageEntity.avatar, pageEntity.picture, pageEntity.avatarUrl]) {
    const u = resolveHttpImageUrl(c, 'w400');
    if (u) return u;
  }
  return '';
}

function wrapImageFormula(url) {
  const clean = String(url || '').trim();
  if (!clean || /[\r\n\t\x00-\x1f"]/.test(clean)) return '';
  let parsed;
  try { parsed = new URL(clean); } catch { return ''; }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
  return `=IMAGE("${parsed.href.replace(/"/g, '""')}")`;
}

function sanitizeSheetCell(value) {
  const s = String(value ?? '')
    .replace(/\t+/g, ' ')
    .replace(/\r?\n+/g, ' ')
    .trim();
  if (s && !/^-?\d+(?:\.\d+)?$/.test(s) && /^[=+\-@]/.test(s)) return "'" + s;
  return s;
}

function formatLocalDateTime(iso, timezone = 'Europe/Athens') {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone || 'Europe/Athens',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(d).map(p => [p.type, p.value])
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function getLocalClockInfo(iso, timezone = 'Europe/Athens') {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const tz = timezone || 'Europe/Athens';
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
      }).formatToParts(d).map(p => [p.type, p.value])
    );
    const wdMap = {Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6};
    const hour = Number(parts.hour) % 24;
    const weekday = wdMap[parts.weekday] ?? d.getUTCDay();
    const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
    return {hour, weekday, dateKey};
  } catch {
    return {hour: d.getUTCHours(), weekday: d.getUTCDay(), dateKey: d.toISOString().slice(0, 10)};
  }
}

function buildRecordsCopyTSV(rows = [], state = {}, {timezone, formatTime} = {}) {
  const tz = timezone || state?.settings?.timezone || 'Europe/Athens';
  const pagesById = new Map((state?.pages || []).map(p => [String(p.id), p]));
  const postsById = new Map((state?.posts || []).map(p => [String(p.id), p]));
  const fmt = typeof formatTime === 'function' ? formatTime : (iso => formatLocalDateTime(iso, tz));

  const lines = [RECORDS_COPY_HEADERS.join('\t')];
  for (const r of rows || []) {
    if (!r || !isPageOnlyRecord(r, state)) continue;
    const pageEntity = pagesById.get(String(r.page || '')) || null;
    const postEntity = postsById.get(String(r.post || '')) || null;
    const thumbUrl = resolveRecordThumbUrl(r, postEntity);
    const avatarUrl = resolvePageAvatarUrl(pageEntity);
    const snap = r.contentSnapshot;
    const rawCaption = (snap && snap.known !== false && typeof snap.caption === 'string')
      ? snap.caption
      : (postEntity?.foreign || '');

    const cols = [
      wrapImageFormula(thumbUrl),
      sanitizeSheetCell(rawCaption),
      wrapImageFormula(avatarUrl),
      sanitizeSheetCell(pageEntity?.name || r.page || ''),
      sanitizeSheetCell(fmt(r.published)),
      knownNum(r.likes) ? String(r.likes) : '',
      knownNum(r.comments) ? String(r.comments) : '',
      knownNum(r.shares) ? String(r.shares) : '',
      sanitizeSheetCell(r.link || ''),
    ];
    lines.push(cols.join('\t'));
  }
  return {
    tsv: lines.join('\n'),
    rowCount: Math.max(0, lines.length - 1),
    headers: [...RECORDS_COPY_HEADERS],
  };
}

function inferPublishModeKey(record, post) {
  const snap = record?.contentSnapshot || {};
  const explicit = String(post?.publishMode || snap.publishMode || '').trim();
  if (explicit && MODE_LABELS[explicit]) return explicit;
  const link = String(record?.link || '');
  if (/\/reel\//i.test(link)) return 'reels';
  const mime = String(snap.mime || post?.mediaMime || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (post?.bgId || snap.bgId) return (post?.compositeMedia || snap.compositeMedia) ? 'local_composite' : 'bg_text';
  const hasMedia = Boolean(snap.mediaId || snap.thumbMedia || snap.drive || post?.mediaId || post?.drive || mime.startsWith('image/'));
  const hasCaption = Boolean(String((snap.known !== false ? snap.caption : '') || post?.foreign || '').trim());
  if (hasMedia && hasCaption) return 'text_image';
  if (hasMedia) return 'image';
  return 'text';
}

function extractContentSignals(record, post) {
  const snap = record?.contentSnapshot || {};
  const caption = snap.known === false ? '' : String(snap.caption || post?.foreign || '');
  const zh = snap.known === false ? '' : String(snap.zh || post?.zh || '');
  const combined = `${caption}\n${zh}`;
  const modeKey = inferPublishModeKey(record, post);
  const capLen = caption.trim().length;

  let captionBucket = '纯素材无文案';
  if (capLen > 180) captionBucket = '长文案（180字+）';
  else if (capLen > 60) captionBucket = '中文案（61–180字）';
  else if (capLen > 0) captionBucket = '短文案（1–60字）';

  const elements = [];
  if (capLen === 0) {
    elements.push('纯素材无引导语');
  } else {
    if (/[?？]|回复|评论|留言|转发|点赞|分享|odgovori|napiši|napišite|koment|podeli|comment|share|type|say\s+amen|answer|reply/i.test(combined)) {
      elements.push('互动口令 / 提问引导');
    }
    if (/上帝|主保佑|祈祷|祈福|祝福|圣母|教堂|修道院|正教|福音|平安|阿门|bog|bož|boz|amin|amen|molitv|blagoslov|slava|svet|manastir|crkv|god|bless|pray|jesus|lord|church|faith/i.test(combined)) {
      elements.push('信仰祈福 / 情感祝福');
    }
    if (/早安|晚安|节日|周末|今天|星期|明天|dobro jutro|laku noć|danas|jutro|nedelj|praznik|morning|blessed day|today|tonight/i.test(combined)) {
      elements.push('日常问候 / 节点祝福');
    }
    if (/家人|家庭|父母|孩子|母亲|亲人|幸福|健康|porodic|majk|deca|dom|zdravlj|sreć|family|home|health|children/i.test(combined)) {
      elements.push('家庭亲情 / 平安健康');
    }
    if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(caption)) {
      elements.push('含 Emoji 情绪符号');
    }
    if (/#[\p{L}\p{N}_]{2,}/u.test(caption)) {
      elements.push('含 #话题标签');
    }
  }
  if (snap.promo || post?.promo) elements.push('附带推广链接');
  if (modeKey === 'reels' || modeKey === 'video') elements.push('视频 / Reels 动态画面');
  else if (modeKey === 'bg_text' || modeKey === 'bg_text_image') elements.push('Facebook 彩色背景大字卡片');
  else if (modeKey === 'image' || modeKey === 'text_image' || modeKey === 'local_composite') elements.push('视觉图片素材');

  // Topics: AI tags + hashtags + Chinese/foreign keywords
  const topics = new Set();
  if (Array.isArray(post?.aiTags)) {
    for (const t of post.aiTags) {
      const clean = String(t || '').trim().slice(0, 30);
      if (clean && clean !== '内容待识别') topics.add(clean);
    }
  }
  if (post?.group) {
    const g = String(post.group).trim().slice(0, 30);
    if (g && g !== '未分组') topics.add(`分组:${g}`);
  }
  const hashMatches = caption.match(/#[\p{L}\p{N}_]{2,28}/gu) || [];
  for (const h of hashMatches) topics.add(h.toLowerCase());

  // Extract concise Chinese topic chunks (2-6 chars) from zh reference when available
  if (zh.trim()) {
    const zhTokens = zh.match(/[\u4e00-\u9fa5]{2,6}/g) || [];
    for (const tok of zhTokens.slice(0, 6)) {
      if (!STOP_WORDS.has(tok)) topics.add(tok);
    }
  }
  // Extract meaningful foreign words (>=4 letters) if no AI tags / zh tags
  if (topics.size < 3 && caption.trim()) {
    const words = caption
      .toLowerCase()
      .replace(/https?:\/\/\S+/g, ' ')
      .match(/[\p{L}]{4,20}/gu) || [];
    for (const w of words.slice(0, 8)) {
      if (!STOP_WORDS.has(w)) topics.add(w);
    }
  }

  return {
    modeKey,
    modeLabel: MODE_LABELS[modeKey] || modeKey,
    captionBucket,
    captionLength: capLen,
    elements: [...new Set(elements)],
    topics: [...topics].slice(0, 10),
  };
}

function recordMetricsOf(r) {
  const hasLikes = knownNum(r?.likes);
  const hasComments = knownNum(r?.comments);
  const hasShares = knownNum(r?.shares);
  const anyKnown = hasLikes || hasComments || hasShares;
  const complete = hasLikes && hasComments && hasShares;
  const likes = hasLikes ? r.likes : 0;
  const comments = hasComments ? r.comments : 0;
  const shares = hasShares ? r.shares : 0;
  const total = anyKnown ? likes + comments + shares : null;
  // 综合跑量权重分：评论权重 ×2，分享权重 ×3（Facebook 自然扩散的核心驱动力）
  const weighted = anyKnown ? likes + comments * 2 + shares * 3 : null;
  return {hasLikes, hasComments, hasShares, anyKnown, complete, likes, comments, shares, total, weighted};
}

function finalizeBucketStats(bucket) {
  const collected = bucket.collectedCount;
  const avgLikes = bucket.likesCount ? round1(bucket.totalLikes / bucket.likesCount) : null;
  const avgComments = bucket.commentsCount ? round1(bucket.totalComments / bucket.commentsCount) : null;
  const avgShares = bucket.sharesCount ? round1(bucket.totalShares / bucket.sharesCount) : null;
  const avgEngagement = collected ? round1(bucket.totalEngagement / collected) : null;
  const weightedScore = collected ? round1(bucket.totalWeighted / collected) : null;
  return {
    ...bucket,
    avgLikes,
    avgComments,
    avgShares,
    avgEngagement,
    weightedScore,
  };
}

function makeEmptyBucket(extra = {}) {
  return {
    ...extra,
    postCount: 0,
    collectedCount: 0,
    completeCount: 0,
    likesCount: 0,
    commentsCount: 0,
    sharesCount: 0,
    totalLikes: 0,
    totalComments: 0,
    totalShares: 0,
    totalEngagement: 0,
    totalWeighted: 0,
    bestEngagement: -1,
    bestLink: '',
  };
}

function accumulateBucket(bucket, metrics, link = '') {
  bucket.postCount += 1;
  if (metrics.anyKnown) {
    bucket.collectedCount += 1;
    bucket.totalEngagement += metrics.total;
    bucket.totalWeighted += metrics.weighted;
    if (metrics.total > bucket.bestEngagement) {
      bucket.bestEngagement = metrics.total;
      bucket.bestLink = link || '';
    }
  }
  if (metrics.complete) bucket.completeCount += 1;
  if (metrics.hasLikes) { bucket.likesCount += 1; bucket.totalLikes += metrics.likes; }
  if (metrics.hasComments) { bucket.commentsCount += 1; bucket.totalComments += metrics.comments; }
  if (metrics.hasShares) { bucket.sharesCount += 1; bucket.totalShares += metrics.shares; }
}

function round1(n) {
  return Math.round(Number(n || 0) * 10) / 10;
}

function medianOf(nums) {
  const arr = (nums || []).filter(n => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (!arr.length) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function computeGrowthAnalytics(state = {}, {pageId = '', from = '', to = '', recordIds = null} = {}) {
  const tz = state?.settings?.timezone || 'Europe/Athens';
  const pagesById = new Map((state?.pages || []).map(p => [String(p.id), p]));
  const groupsById = new Map((state?.groups || []).map(g => [String(g.id), g]));
  const postsById = new Map((state?.posts || []).map(p => [String(p.id), p]));
  const wantedIds = Array.isArray(recordIds) && recordIds.length ? new Set(recordIds) : null;

  const filtered = (state?.records || []).filter(r => {
    if (!isPageOnlyRecord(r, state)) return false;
    if (wantedIds && !wantedIds.has(r.id)) return false;
    if (pageId && String(r.page || '') !== String(pageId)) return false;
    if (from || to) {
      const clock = getLocalClockInfo(r.published, tz);
      const d = clock?.dateKey || '';
      if (from && d && d < from) return false;
      if (to && d && d > to) return false;
    }
    return true;
  });

  const overall = makeEmptyBucket();
  const comboMap = new Map();
  const hourMap = new Map();
  const weekdayMap = new Map();
  const modeMap = new Map();
  const elementMap = new Map();
  const captionLenMap = new Map();
  const topicMap = new Map();
  const enrichedPosts = [];

  for (let h = 0; h < 24; h++) {
    hourMap.set(h, makeEmptyBucket({hour: h, label: `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`}));
  }
  for (let wd = 0; wd < 7; wd++) {
    weekdayMap.set(wd, makeEmptyBucket({weekday: wd, label: WEEKDAY_LABELS[wd]}));
  }

  for (const r of filtered) {
    const pageEntity = pagesById.get(String(r.page || '')) || null;
    const groupEntity = r.target === '@page' ? null : (groupsById.get(String(r.target || '')) || null);
    const postEntity = postsById.get(String(r.post || '')) || null;
    const m = recordMetricsOf(r);
    const sig = extractContentSignals(r, postEntity);
    const clock = getLocalClockInfo(r.published, tz);

    accumulateBucket(overall, m, r.link);

    // 1. Page x Group matrix
    const comboKey = `${r.page}::${r.target}`;
    if (!comboMap.has(comboKey)) {
      comboMap.set(comboKey, makeEmptyBucket({
        key: comboKey,
        pageId: String(r.page || ''),
        pageName: pageEntity?.name || String(r.page || ''),
        targetId: String(r.target || ''),
        targetName: r.target === '@page' ? '专页主页' : (groupEntity?.name || String(r.target || '')),
        isPageHome: r.target === '@page',
        memberCount: Number.isFinite(Number(groupEntity?.memberCount)) ? Number(groupEntity.memberCount) : null,
      }));
    }
    accumulateBucket(comboMap.get(comboKey), m, r.link);

    // 2. Time slots
    if (clock) {
      accumulateBucket(hourMap.get(clock.hour), m, r.link);
      accumulateBucket(weekdayMap.get(clock.weekday), m, r.link);
    }

    // 3. Content mode
    if (!modeMap.has(sig.modeKey)) {
      modeMap.set(sig.modeKey, makeEmptyBucket({key: sig.modeKey, label: sig.modeLabel}));
    }
    accumulateBucket(modeMap.get(sig.modeKey), m, r.link);

    // 4. Caption length bucket
    if (!captionLenMap.has(sig.captionBucket)) {
      captionLenMap.set(sig.captionBucket, makeEmptyBucket({key: sig.captionBucket, label: sig.captionBucket}));
    }
    accumulateBucket(captionLenMap.get(sig.captionBucket), m, r.link);

    // 5. Observable content elements
    for (const el of sig.elements) {
      if (!elementMap.has(el)) elementMap.set(el, makeEmptyBucket({key: el, label: el}));
      accumulateBucket(elementMap.get(el), m, r.link);
    }

    // 6. Topic keywords / AI tags
    for (const topic of sig.topics) {
      if (!topicMap.has(topic)) topicMap.set(topic, makeEmptyBucket({key: topic, label: topic, sampleLinks: []}));
      const tb = topicMap.get(topic);
      accumulateBucket(tb, m, r.link);
      if (r.link && tb.sampleLinks.length < 3 && !tb.sampleLinks.includes(r.link)) tb.sampleLinks.push(r.link);
    }

    enrichedPosts.push({
      id: r.id,
      pageId: String(r.page || ''),
      pageName: pageEntity?.name || String(r.page || ''),
      targetId: String(r.target || ''),
      targetName: r.target === '@page' ? '专页主页' : (groupEntity?.name || String(r.target || '')),
      published: r.published || '',
      publishedLocal: formatLocalDateTime(r.published, tz),
      hourLocal: clock ? clock.hour : null,
      weekdayLocal: clock ? WEEKDAY_LABELS[clock.weekday] : '',
      caption: r.contentSnapshot?.known === false ? '' : String(r.contentSnapshot?.caption || postEntity?.foreign || ''),
      zh: r.contentSnapshot?.known === false ? '' : String(r.contentSnapshot?.zh || postEntity?.zh || ''),
      modeKey: sig.modeKey,
      modeLabel: sig.modeLabel,
      elements: sig.elements,
      topics: sig.topics,
      likes: knownNum(r.likes) ? r.likes : null,
      comments: knownNum(r.comments) ? r.comments : null,
      shares: knownNum(r.shares) ? r.shares : null,
      totalEngagement: m.total,
      weightedScore: m.weighted,
      link: r.link || '',
    });
  }

  const summary = finalizeBucketStats(overall);
  summary.coveragePct = summary.postCount ? Math.round((summary.completeCount / summary.postCount) * 100) : 0;
  const baselineWeighted = summary.weightedScore || 0;

  // Classify Page x Group tiers
  const rawCombos = [...comboMap.values()].map(finalizeBucketStats);
  const positiveScores = rawCombos.filter(c => c.collectedCount > 0 && c.weightedScore > 0).map(c => c.weightedScore);
  const medScore = medianOf(positiveScores);
  const hotThreshold = Math.max(1, medScore * 1.15);

  const pageGroupMatrix = rawCombos.map(c => {
    let tier = 'uncollected', tierLabel = '⏳ 待采集', reason = '尚未采集到互动数据，建议先采集再定级';
    if (c.collectedCount > 0) {
      if (c.weightedScore >= hotThreshold && c.weightedScore > 0) {
        tier = 'hot';
        tierLabel = '🔥 主力放量';
        reason = `场均跑量分 ${c.weightedScore}（高于中位 ${round1(medScore)}），适合加大排帖权重`;
      } else if (c.collectedCount >= 2 && c.weightedScore <= medScore * 0.45) {
        tier = 'weak';
        tierLabel = '🧊 暂缓/优化';
        reason = `已采集 ${c.collectedCount} 条但场均跑量分仅 ${c.weightedScore}，建议降频或更换选题形态`;
      } else {
        tier = 'potential';
        tierLabel = '🌱 潜力测试';
        reason = c.collectedCount === 1
          ? `样本偏少（仅 1 条已采），可继续小流量测试验证`
          : `表现居中（场均跑量分 ${c.weightedScore}），可配合爆款元素继续测试`;
      }
    }
    return {...c, tier, tierLabel, reason};
  }).sort((a, b) =>
    (b.weightedScore ?? -1) - (a.weightedScore ?? -1)
    || b.totalEngagement - a.totalEngagement
    || b.postCount - a.postCount
  );

  // Golden hours
  const hourSlots = [...hourMap.values()].map(finalizeBucketStats);
  const activeHours = hourSlots.filter(h => h.collectedCount > 0 && (h.weightedScore || 0) > 0)
    .sort((a, b) => (b.weightedScore - a.weightedScore) || (b.collectedCount - a.collectedCount));
  const goldenHourSet = new Set(activeHours.slice(0, 4).map(h => h.hour));
  for (const h of hourSlots) h.isGolden = goldenHourSet.has(h.hour);
  const goldenHours = activeHours.slice(0, 4).map(h => ({
    hour: h.hour,
    label: h.label,
    postCount: h.postCount,
    collectedCount: h.collectedCount,
    avgEngagement: h.avgEngagement,
    weightedScore: h.weightedScore,
  }));

  const weekdaySlots = [...weekdayMap.values()].map(finalizeBucketStats);

  const modeMatrix = [...modeMap.values()]
    .map(finalizeBucketStats)
    .map(x => ({
      ...x,
      liftPct: baselineWeighted > 0 && x.weightedScore != null ? Math.round(((x.weightedScore - baselineWeighted) / baselineWeighted) * 100) : null,
    }))
    .sort((a, b) => (b.weightedScore ?? -1) - (a.weightedScore ?? -1) || b.postCount - a.postCount);

  const elementMatrix = [...elementMap.values()]
    .map(finalizeBucketStats)
    .map(x => ({
      ...x,
      liftPct: baselineWeighted > 0 && x.weightedScore != null ? Math.round(((x.weightedScore - baselineWeighted) / baselineWeighted) * 100) : null,
    }))
    .sort((a, b) => (b.weightedScore ?? -1) - (a.weightedScore ?? -1) || b.postCount - a.postCount);

  const captionBuckets = [...captionLenMap.values()]
    .map(finalizeBucketStats)
    .sort((a, b) => (b.weightedScore ?? -1) - (a.weightedScore ?? -1) || b.postCount - a.postCount);

  const topicRankings = [...topicMap.values()]
    .map(finalizeBucketStats)
    .filter(t => t.postCount >= 1)
    .sort((a, b) =>
      (b.weightedScore ?? -1) - (a.weightedScore ?? -1)
      || b.collectedCount - a.collectedCount
      || b.postCount - a.postCount
    )
    .slice(0, 20);

  const collectedPosts = enrichedPosts.filter(p => p.weightedScore != null);
  const topPosts = [...collectedPosts].sort((a, b) => (b.weightedScore - a.weightedScore) || (b.totalEngagement - a.totalEngagement)).slice(0, 8);
  const weakPosts = collectedPosts.length >= 4
    ? [...collectedPosts].sort((a, b) => (a.weightedScore - b.weightedScore) || (a.totalEngagement - b.totalEngagement)).slice(0, 5)
    : [];

  const actionSummary = {
    hotCombos: pageGroupMatrix.filter(c => c.tier === 'hot').slice(0, 6),
    potentialCombos: pageGroupMatrix.filter(c => c.tier === 'potential').slice(0, 6),
    avoidCombos: pageGroupMatrix.filter(c => c.tier === 'weak').slice(0, 5),
    goldenHours,
    bestModes: modeMatrix.filter(m => m.collectedCount > 0).slice(0, 3),
    bestElements: elementMatrix.filter(e => e.collectedCount > 0).slice(0, 5),
    bestTopics: topicRankings.filter(t => t.collectedCount > 0).slice(0, 8),
  };

  return {
    timezone: tz,
    summary,
    pageGroupMatrix,
    hourSlots,
    goldenHours,
    weekdaySlots,
    modeMatrix,
    elementMatrix,
    captionBuckets,
    topicRankings,
    topPosts,
    weakPosts,
    actionSummary,
  };
}

// 从历史 AI 分析报告 + 真实采集数据合并提炼“可落地排帖方向画像”，
// 供「一键排帖」直接使用（零延迟）或作为实时 AI 介入排帖的基础上下文。
function buildDirectionProfileFromState(state = {}, {pageIds = [], analysisId = ''} = {}) {
  const analytics = computeGrowthAnalytics(state);
  const analyses = Array.isArray(state?.analyses) ? [...state.analyses].sort((a, b) => Date.parse(b.created || '') - Date.parse(a.created || '')) : [];
  const chosenAnalysis = (analysisId ? analyses.find(a => a.id === analysisId) : null) || analyses[0] || null;
  const savedProfile = chosenAnalysis?.directionProfile && typeof chosenAnalysis.directionProfile === 'object'
    ? chosenAnalysis.directionProfile
    : null;

  const filterPages = new Set((pageIds || []).map(x => String(x || '').trim()).filter(Boolean));
  const pairScores = {};
  const groupScores = {};
  const avoidPairs = new Set();

  // 1. 注入真实互动矩阵得分
  for (const combo of analytics.pageGroupMatrix) {
    if (filterPages.size && !filterPages.has(combo.pageId)) continue;
    let weight = 1.0;
    if (combo.tier === 'hot') weight = 2.4 + Math.min(1.6, (combo.weightedScore || 0) / 40);
    else if (combo.tier === 'potential') weight = 1.35;
    else if (combo.tier === 'weak') { weight = 0.35; avoidPairs.add(combo.key); }
    else weight = 1.0; // 未采集保持中性探索权重
    pairScores[combo.key] = {
      pageId: combo.pageId,
      targetId: combo.targetId,
      weight: round1(weight),
      tier: combo.tier,
      score: combo.weightedScore,
      reason: combo.reason,
    };
    const prevG = groupScores[combo.targetId];
    if (!prevG || weight > prevG.weight) {
      groupScores[combo.targetId] = {targetId: combo.targetId, weight: round1(weight), tier: combo.tier, score: combo.weightedScore, reason: combo.reason};
    }
  }

  // 2. 叠加最近保存的 AI 分析报告中的结构化方向画像（或正文提及的高优小组/时段）
  let aiPreferredHours = [];
  let aiPreferredModes = [];
  let aiWinningTopics = [];
  let aiWinningElements = [];
  let aiSummary = '';

  if (savedProfile) {
    aiSummary = String(savedProfile.summary || '').trim();
    if (Array.isArray(savedProfile.preferredHours)) {
      aiPreferredHours = savedProfile.preferredHours.map(Number).filter(h => Number.isInteger(h) && h >= 0 && h <= 23);
    }
    if (Array.isArray(savedProfile.preferredModes)) {
      aiPreferredModes = savedProfile.preferredModes.map(String).filter(Boolean);
    }
    if (Array.isArray(savedProfile.winningTopics)) {
      aiWinningTopics = savedProfile.winningTopics.map(String).filter(Boolean);
    }
    if (Array.isArray(savedProfile.winningElements)) {
      aiWinningElements = savedProfile.winningElements.map(String).filter(Boolean);
    }
    for (const p of Array.isArray(savedProfile.preferredPairs) ? savedProfile.preferredPairs : []) {
      const k = `${String(p.pageId || '').trim()}::${String(p.targetId || '').trim()}`;
      if (!p.pageId || !p.targetId) continue;
      const boost = Math.max(1.2, Math.min(4.0, Number(p.weight) || 2.5));
      const existing = pairScores[k];
      pairScores[k] = {
        pageId: String(p.pageId),
        targetId: String(p.targetId),
        weight: round1(Math.max(existing?.weight || 1, boost)),
        tier: 'hot',
        score: existing?.score ?? null,
        reason: String(p.reason || existing?.reason || '历史 AI 报告重点推荐放量组合'),
      };
    }
    for (const ap of Array.isArray(savedProfile.avoidPairs) ? savedProfile.avoidPairs : []) {
      const k = typeof ap === 'string' ? ap : `${String(ap?.pageId || '').trim()}::${String(ap?.targetId || '').trim()}`;
      if (!k || k === '::') continue;
      avoidPairs.add(k);
      if (pairScores[k]) {
        pairScores[k].weight = 0.25;
        pairScores[k].tier = 'weak';
        pairScores[k].reason = String(ap?.reason || '历史 AI 报告建议暂缓或降频');
      } else {
        const [pageIdPart, targetIdPart] = k.split('::');
        pairScores[k] = {pageId: pageIdPart, targetId: targetIdPart, weight: 0.25, tier: 'weak', score: null, reason: String(ap?.reason || '历史 AI 报告建议暂缓或降频')};
      }
    }
  } else if (chosenAnalysis?.text) {
    // 兼容旧版保存的纯文本 AI 分析报告：扫描文本中提及的黄金时段与小组名，温和加权
    const txt = String(chosenAnalysis.text);
    const hourMatches = [...txt.matchAll(/\b([01]?\d|2[0-3]):00\b/g)].map(m => Number(m[1]));
    aiPreferredHours = [...new Set(hourMatches)].slice(0, 6);
    for (const g of state?.groups || []) {
      const gName = String(g?.name || '').trim();
      if (gName.length >= 3 && txt.includes(gName)) {
        const prev = groupScores[g.id];
        if (!prev || prev.tier !== 'weak') {
          groupScores[g.id] = {
            targetId: g.id,
            weight: round1(Math.max(prev?.weight || 1, 1.85)),
            tier: prev?.tier === 'hot' ? 'hot' : 'potential',
            score: prev?.score ?? null,
            reason: prev?.reason || '历史 AI 分析报告重点提及',
          };
        }
      }
    }
    aiSummary = txt.split('\n').map(l => l.replace(/^#+\s*/, '').trim()).filter(l => l.length >= 12).slice(0, 2).join('；').slice(0, 180);
  }

  const preferredHours = [...new Set([
    ...aiPreferredHours,
    ...analytics.goldenHours.map(h => h.hour),
  ])].slice(0, 6);

  const preferredModes = [...new Set([
    ...aiPreferredModes,
    ...analytics.actionSummary.bestModes.map(m => m.key),
  ])].slice(0, 4);

  const winningTopics = [...new Set([
    ...aiWinningTopics,
    ...analytics.actionSummary.bestTopics.map(t => t.label),
  ])].slice(0, 12);

  const winningElements = [...new Set([
    ...aiWinningElements,
    ...analytics.actionSummary.bestElements.map(e => e.label),
  ])].slice(0, 8);

  const hasData = analytics.summary.collectedCount > 0;
  const hasAnalysis = Boolean(chosenAnalysis);
  const source = hasAnalysis && hasData ? 'ai-and-data'
    : hasAnalysis ? 'ai-report-only'
      : hasData ? 'data-only'
        : 'none';

  const autoSummaryParts = [];
  if (analytics.actionSummary.hotCombos.length) {
    autoSummaryParts.push(`主力放量组合：${analytics.actionSummary.hotCombos.slice(0, 3).map(c => `${c.pageName}→${c.targetName}`).join('、')}`);
  }
  if (preferredHours.length) {
    autoSummaryParts.push(`黄金时段：${preferredHours.slice(0, 4).map(h => `${String(h).padStart(2, '0')}:00`).join(' / ')}`);
  }
  if (winningElements.length) {
    autoSummaryParts.push(`高跑量元素：${winningElements.slice(0, 3).join('、')}`);
  }

  return {
    source,
    analysisId: chosenAnalysis?.id || '',
    analysisCreated: chosenAnalysis?.created || '',
    analysisProvider: chosenAnalysis?.provider || '',
    collectedCount: analytics.summary.collectedCount,
    totalRecords: analytics.summary.postCount,
    summary: aiSummary || autoSummaryParts.join('；') || '尚无足够互动数据或历史 AI 报告，将保持均衡探索分配。',
    pairScores,
    groupScores,
    avoidPairs: [...avoidPairs],
    preferredHours,
    preferredModes,
    winningTopics,
    winningElements,
    postAssignments: {},
  };
}

// 评估一条待排帖文与候选 (pageId, targetId) 组合的“方向匹配权重”（供 AI 方向一键排帖调用）
function scorePostTargetWithDirection(post, pageId, targetId, directionProfile, groupsById = new Map()) {
  if (!directionProfile || directionProfile.source === 'none') return {weight: 1, reason: ''};
  const postId = String(post?.id || '');
  const pairKey = `${pageId}::${targetId}`;

  // 1. 若实时 AI 介入给出了针对该帖文的直接指派建议，最高优先级
  const directAssign = directionProfile.postAssignments?.[postId];
  if (Array.isArray(directAssign) && directAssign.length) {
    const hit = directAssign.find(a =>
      (!a.pageId || String(a.pageId) === String(pageId))
      && String(a.targetId || '') === String(targetId)
    );
    if (hit) {
      return {weight: Math.max(3.5, Math.min(6, Number(hit.weight) || 4.8)), reason: hit.reason || 'AI 实时推荐该帖文重点投放此位置'};
    }
  }

  let weight = 1.0;
  const reasons = [];

  // 2. 专页 × 小组历史跑量分 / AI 报告推荐分
  const pairInfo = directionProfile.pairScores?.[pairKey];
  const groupInfo = directionProfile.groupScores?.[targetId];
  if (pairInfo) {
    weight *= Math.max(0.2, Number(pairInfo.weight) || 1);
    if (pairInfo.tier === 'hot') reasons.push('主力放量组合');
    else if (pairInfo.tier === 'weak') reasons.push('历史表现偏弱已降权');
  } else if (groupInfo) {
    weight *= Math.max(0.35, Number(groupInfo.weight) || 1);
    if (groupInfo.tier === 'hot') reasons.push('高互动小组');
  }

  // 3. 帖文内容形态 / 元素 / 话题匹配加分
  if (post && typeof post === 'object') {
    const sig = extractContentSignals({contentSnapshot: {caption: post.foreign || '', zh: post.zh || '', mime: post.mediaMime || '', bgId: post.bgId || '', promo: post.promo || ''}}, post);
    if (Array.isArray(directionProfile.preferredModes) && directionProfile.preferredModes.includes(sig.modeKey)) {
      weight *= 1.18;
      reasons.push(`契合高跑量形态(${sig.modeLabel})`);
    }
    const winElements = new Set(directionProfile.winningElements || []);
    const matchedEls = sig.elements.filter(e => winElements.has(e));
    if (matchedEls.length) {
      weight *= 1 + Math.min(0.3, matchedEls.length * 0.12);
      reasons.push(`含爆款元素(${matchedEls[0]})`);
    }
    const winTopics = (directionProfile.winningTopics || []).map(t => String(t).toLowerCase());
    const textPool = `${post.foreign || ''} ${post.zh || ''} ${(post.aiTags || []).join(' ')} ${post.group || ''}`.toLowerCase();
    const matchedTopic = winTopics.find(t => t.length >= 2 && textPool.includes(t.replace(/^分组:/, '')));
    if (matchedTopic) {
      weight *= 1.22;
      reasons.push(`命中高跑量话题(${matchedTopic})`);
    }
    // 小组名称与帖文分组/中文参考的语义呼应
    const groupObj = groupsById.get(String(targetId));
    if (groupObj?.group && post.group && String(groupObj.group).trim() === String(post.group).trim()) {
      weight *= 1.25;
      reasons.push('同分组精准呼应');
    }
  }

  return {
    weight: Math.max(0.15, Math.min(8, round1(weight))),
    reason: reasons.slice(0, 2).join(' · '),
  };
}

module.exports = {
  RECORDS_COPY_HEADERS,
  WEEKDAY_LABELS,
  MODE_LABELS,
  isPageOnlyRecord,
  resolveRecordThumbUrl,
  resolvePageAvatarUrl,
  wrapImageFormula,
  buildRecordsCopyTSV,
  extractContentSignals,
  computeGrowthAnalytics,
  buildDirectionProfileFromState,
  scorePostTargetWithDirection,
};
