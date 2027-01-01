'use strict';
const {profileKey,pageKnownIds,profileMatches,pageAuthorMatches,groupSlugFromURL,groupKnownOwners}=require('./browser-identity.cjs');
const {comparableCaption,captionsMatchForPublished}=require('./caption.cjs');

// Facebook exposes different layouts by language/account. These selectors are
// isolated so a UI change fails explicitly instead of touching another post.
const SELECTORS = Object.freeze({
  username: 'input[name="email"],input#email,input[autocomplete="username"],input[type="email"],input[aria-label*="邮箱"],input[placeholder*="邮箱"],input[aria-label*="郵箱"],input[placeholder*="郵箱"],input[aria-label*="电子邮箱"],input[aria-label*="電子郵件"],input[aria-label*="手机号"],input[placeholder*="手机号"],input[aria-label*="手機號"],input[placeholder*="手機號"],input[aria-label*="email" i],input[placeholder*="email" i],input[aria-label*="phone" i],input[placeholder*="phone" i],input[aria-label*="mobile" i],input[placeholder*="mobile" i],input[aria-label*="e-pošt" i],input[aria-label*="имејл" i]',
  loginUsernameFallback: 'input[type="text"]:not([role="combobox"]):not([name="approvals_code"]):not([autocomplete="one-time-code"]):not([aria-label*="搜索"]):not([aria-label*="搜尋"]):not([aria-label*="Search" i]),input:not([type]):not([role="combobox"]):not([name="approvals_code"]):not([autocomplete="one-time-code"]):not([aria-label*="搜索"]):not([aria-label*="搜尋"]):not([aria-label*="Search" i])',
  password: 'input[name="pass"][type="password"],input#pass,input[type="password"]',
  otp: 'input[name="approvals_code"],input#approvals_code,input[autocomplete="one-time-code"]',
  genericOtp: 'input[name="code"],input[name="otp"],input[name="verification_code"],input[inputmode="numeric"][maxlength="6"],input[type="tel"][maxlength="6"],input[aria-label*="验证码"],input[placeholder*="验证码"],input[aria-label*="身份验证"],input[placeholder*="身份验证"],input[aria-label*="verification code" i],input[placeholder*="verification code" i],input[aria-label*="authentication" i],input[inputmode="numeric"]:not([name="email"]):not(#email):not([autocomplete="username"]):not([type="email"]):not([type="password"]),input[type="tel"]:not([name="email"]):not(#email):not([autocomplete="username"]):not([aria-label*="手机"]):not([placeholder*="手机"]):not([aria-label*="phone" i]):not([placeholder*="phone" i]):not([aria-label*="mobile" i]),input[type="text"]:not([name="email"]):not(#email):not([autocomplete="username"]):not([name="pass"]):not(#pass):not([type="email"]):not([type="password"]):not([type="search"]):not([aria-label*="邮箱"]):not([placeholder*="邮箱"]):not([aria-label*="郵箱"]):not([placeholder*="郵箱"]):not([aria-label*="手机"]):not([placeholder*="手机"]):not([aria-label*="email" i]):not([placeholder*="email" i]):not([aria-label*="phone" i]):not([placeholder*="phone" i])',
  otpBoxes: 'input[maxlength="1"][inputmode="numeric"],input[maxlength="1"][type="tel"],input[maxlength="1"][type="text"],input[aria-label*="第"][maxlength="1"]',
  captcha: 'iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="arkose"],iframe[src*="funcaptcha"],iframe[title*="captcha" i],input[name="captcha_response"],img[src*="captcha"]',
  authenticated: '[role="button"][aria-label="Your profile"],[role="button"][aria-label="Your account"],[role="button"][aria-label="Account"],[role="button"][aria-label="你的个人主页"],[role="button"][aria-label="你的個人檔案"],[role="button"][aria-label="你的账号"],[role="button"][aria-label="Tu perfil"],[role="button"][aria-label="Votre profil"],[role="button"][aria-label="Dein Profil"],[role="button"][aria-label="Seu perfil"],[role="button"][aria-label="Ваш профиль"],[role="button"][aria-label="Tvoj profil"],[role="button"][aria-label="Твој профил"],[role="button"][aria-label="プロフィール"],[role="button"][aria-label="내 프로필"],[aria-label="Messenger"],[aria-label="Notifications"],[aria-label="通知"],a[href*="/logout.php"]',
  editor: '[role="dialog"] [contenteditable="true"][role="textbox"],[role="dialog"] [contenteditable="true"][data-lexical-editor="true"]',
  createNames: /^(?:Create post|Write something(?:\.\.\.)?|What.s on your mind(?:,.*)?|建立帖子|创建帖子|创建帖文|建立貼文|發佈貼文|发布帖子|发帖|写点什么.*|寫些什麼.*|有什么新鲜事.*|有什麼新鮮事.*|你在想什么.*|你在想什麼.*|你想说点什么.*|分享新鲜事.*|Kreiraj objavu|Napravi objavu|Napiši nešto.*|Napišite nešto.*|Šta vam je na umu.*|Što vam je na umu.*|O čemu razmišljate.*|Podelite nešto.*|Podeli nešto.*|Objavi nešto.*|Направи објаву|Напиши нешто.*|Напишите нешто.*|Шта вам је на уму.*|О чему размишљате.*|Поделите нешто.*|Подели нешто.*|Објави нешто.*|Креирај објаву|Създай публикация|Δημιουργία δημοσίευσης|Создать публикацию|Что у вас нового.*|Crear publicación|¿Qué estás pensando.*|Escribe algo.*|Créer une publication|Quoi de neuf.*|Beitrag erstellen|Was machst du gerade.*|Criar publicação|No que você está pensando.*|Crea post|Buat postingan|Tạo bài viết|สร้างโพสต์|投稿を作成|게시물 만들기)$/i,
  submitNames: /^(?:Post|Publish|发布|發佈|发表|發表|Objavi|Објави|Објавити|Публикуване|Δημοσίευση|Опубликовать|Publicar|Publier|Posten|Veröffentlichen|Pubblica|Posting|Đăng|โพสต์|投稿|게시)$/i,
  loginNames: /^(?:Log\s*in(?:\s+(?:to|into)\s+Facebook)?|Login|登录(?:\s*Facebook)?|登入(?:\s*Facebook)?|登錄(?:\s*Facebook)?|Prijavi se|Пријави се|Вход|Войти|Σύνδεση|Iniciar sesión|Se connecter|Anmelden|Entrar|Accedi|Masuk|Đăng nhập|เข้าสู่ระบบ|ログイン|로그인)$/i,
  confirmNames: /^(?:Continue|Submit|Confirm|Next|Verify|继续|繼續|提交|确认|確認|下一步|验证|驗證|Nastavi|Потврди|Настави|Продължаване|Продолжить|Συνέχεια|Continuar|Siguiente|Continuer|Suivant|Weiter|Bestätigen|Avanti|Lanjutkan|Tiếp tục|ดำเนินการต่อ|次へ|続行|계속|다음)$/i,
});

function officialFacebookURL(value, allowShort = false) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
      (u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com') || (allowShort && u.hostname === 'fb.watch'));
  } catch { return false; }
}

function postIdentity(value) {
  if (!officialFacebookURL(value)) return null;
  const u = new URL(value), p = u.pathname.replace(/\/$/, '');
  let m = p.match(/\/groups\/([^/]+)\/(?:posts|permalink)\/([^/]+)$/);
  if (m) return {type: 'post', id: m[2], ownerType: 'group', owner: m[1]};
  m = p.match(/^\/groups\/([^/]+)\/(?:my_pending_content|pending_posts)$/);
  if (m) return {type: 'post', id: 'pending:' + (u.hash.replace(/^#/, '') || '0'), ownerType: 'group', owner: m[1], pendingApproval: true};
  m = p.match(/^\/groups\/([^/]+)$/);
  const singleGroupPost = u.searchParams.get('multi_permalinks');
  if (m && /^\d+$/.test(singleGroupPost || '') && u.searchParams.getAll('multi_permalinks').length === 1) return {type: 'post', id: singleGroupPost, ownerType: 'group', owner: m[1]};
  m = p.match(/\/([^/]+)\/posts\/([^/]+)$/);
  if (m) return {type: 'post', id: m[2], ownerType: 'page', owner: m[1]};
  if (u.searchParams.has('story_fbid')) return {type: 'post', id: u.searchParams.get('story_fbid'), ownerType: 'owner', owner: u.searchParams.get('id') || ''};
  m = p.match(/\/(?:reel|reels|videos)\/(\w+)$/) || p.match(/\/videos\/[^/]+\/(\d+)$/);
  if (m) return {type: 'video', id: m[1], ownerType: '', owner: ''};
  if (u.searchParams.has('v') && ['', '/watch', '/video.php'].includes(p)) return {type: 'video', id: u.searchParams.get('v'), ownerType: '', owner: ''};
  if (u.searchParams.has('fbid') && ['/photo', '/photo.php'].includes(p)) {
    // A photo opened from a group post carries the post in set=gm.<postId>
    // and the group in id=vanity=<groupId>: the photo viewer IS that
    // post's page (a single-photo post has no separate posts URL in the
    // tab). Map it to the post so the manual "read open post link" and
    // the click-into-post check recognise it; a plain photo link without
    // a group set stays a photo.
    const setPost = /^gm\.(\d+)$/.exec(u.searchParams.get('set') || '')?.[1] || '';
    const rawOwner = u.searchParams.get('id') || '';
    const owner = /^vanity=([^&/]+)$/.exec(rawOwner)?.[1] || (/^\d+$/.test(rawOwner) ? rawOwner : '');
    if (setPost && owner) return {type: 'post', id: setPost, ownerType: 'group', owner};
    return {type: 'photo', id: u.searchParams.get('fbid'), ownerType: '', owner: ''};
  }
  return null;
}

function samePost(left, right) {
  const a = postIdentity(left), b = postIdentity(right);
  if (!a || !b || a.type !== b.type || a.id !== b.id) return false;
  if ((a.ownerType === 'group') !== (b.ownerType === 'group')) return false;
  if (a.ownerType === b.ownerType && a.owner && b.owner && a.owner !== b.owner) return false;
  return true;
}

// Log only recognized identity segments, never raw tracking queries or credentials.
function diagnosticRoute(value) {
  if (!officialFacebookURL(value, true)) return {kind:'non-facebook-or-unavailable'};
  const u = new URL(value), identity = postIdentity(value);
  const safeSegment = v => /^[A-Za-z0-9._-]{1,160}$/.test(String(v||'')) ? String(v) : '';
  if (identity) return {kind:identity.type, ownerType:identity.ownerType, owner:safeSegment(identity.owner), id:safeSegment(identity.id), format:u.searchParams.has('multi_permalinks')?'multi_permalinks':u.searchParams.has('story_fbid')?'story_fbid':u.pathname.includes('/permalink/')?'permalink':'path-or-media'};
  const group=u.pathname.match(/^\/groups\/([^/]+)\/?$/);
  if(group)return {kind:'group-home',owner:safeSegment(group[1])};
  if (/^\/share(?:\/|$)/.test(u.pathname)||u.hostname==='fb.watch') return {kind:'short-share'};
  if (/^\/(?:login|checkpoint|two_step_verification|recover)(?:\/|$)/.test(u.pathname)) return {kind:'login-or-checkpoint'};
  return {kind:'facebook-other'};
}
function collectionScanSummary(requestedURL, finalURL, scan = {}) {
  const articles=scan.articles||[];
  return {requested:diagnosticRoute(requestedURL),final:diagnosticRoute(finalURL),canonical:diagnosticRoute(scan.canonical),articleCount:articles.length,hasFeed:!!scan.hasFeed,
    matchingArticleCount:articles.filter(a=>(a.links||[]).some(l=>samePost(requestedURL,l))).length,finalRouteArticleCount:articles.filter(a=>(a.links||[]).some(l=>samePost(finalURL,l))).length,
    articles:articles.slice(0,12).map((a,index)=>({index,linkCount:(a.links||[]).length,matchingLinks:(a.links||[]).filter(l=>samePost(requestedURL,l)).length,finalRouteLinks:(a.links||[]).filter(l=>samePost(finalURL,l)).length,labelCount:(a.labels||[]).length,mediaCount:(a.images||[]).length,postRoutes:(a.postLinks||[]).slice(0,8).map(diagnosticRoute)}))};
}

function parseCount(text) {
  if (text == null) return null;
  const value = String(text).trim().replace(/[\u00a0\u202f]/g, ' ');
  const m = value.match(/^(\d[\d\s,.]*)([kKmMbB千万億亿]?)$/);
  if (!m) return null;
  let digits = m[1].replace(/\s/g, ''); const suffix = m[2];
  if (suffix) digits = digits.includes(',') && !digits.includes('.') && digits.split(',').length === 2 ? digits.replace(',', '.') : digits.replace(/,/g, '');
  else if (/^\d{1,3}(?:[,.]\d{3})+$/.test(digits)) digits = digits.replace(/[,.]/g, '');
  else if (!/^\d+$/.test(digits)) return null;
  const factors = {k: 1000, m: 1e6, b: 1e9, '千': 1000, '万': 10000, '亿': 1e8, '億': 1e8};
  const n = Number(digits) * (factors[suffix.toLowerCase()] || 1);
  return Number.isFinite(n) && n >= 0 && n <= 1e12 ? Math.round(n) : null;
}

const metricWords = {
  likes: /all reactions|total reactions|\breactions\b|people reacted|全部心情|所有心情|全部回应|全部回應|回应总数|回應總數|总心情|總心情|赞和心情|讚和心情|\d\s*(?:人赞|人讚|个赞|個讚|likes\b)|svi(?:đ|d)anja|reakcij[ae]|свиђања|реакциј[ае]|харесвания|реакции|αντιδράσεις|reacciones|me gusta|réactions|j'aime|reaktionen|reações|curtidas|reazioni|mi piace|suka|lượt thích|ถูกใจ|いいね|좋아요/i,
  comments: /\bcomments?\b|条评论|條評論|则留言|則留言|条留言|條留言|评论|評論|留言|komentar[ai]?|коментар[аи]?|комментари[а-я]*|σχόλι[αο]|comentarios?|commentaires?|kommentare?|commenti|bình luận|ความคิดเห็น|コメント|댓글/i,
  shares: /\bshares?\b|次分享|次转发|次轉發|分享|转发|轉發|deljenja|дељења|поделились|споделяния|κοινοποιήσεις|veces compartido|compartidos?|partages?|mal geteilt|geteilt|compartilhamentos?|condivisioni|dibagikan|lượt chia sẻ|แชร์|シェア|공유/i,
  views: /\d[\d,.\s\u00a0\u202f]*[kKmMbB千万億亿]?\s*(?:views?|plays?)\b|\b(?:views|plays|video views|reel plays)\s*[:：]?\s*\d|次播放|次观看|次觀看|播放量|观看量|觀看量|浏览量|瀏覽量|播放次数|播放次數|观看次数|觀看次數|人看过|人看過|pregleda|прегледа|прегледи|просмотр[а-я]*|προβολές|reproducciones|visualizaciones|vues|aufrufe|visualizações|visualizzazioni|tayangan|lượt xem|ครั้ง|回視聴|조회/i,
};

function extractMetrics(labels) {
  const values = {likes: [], comments: [], shares: [], views: []}, evidence = {likes: [], comments: [], shares: [], views: []}, approximate = {};
  for (const original of labels || []) {
    const label = String(original).replace(/\s+/g, ' ').trim();
    if (!label || label.length > 200 || /\brepl(?:y|ies)\b|\bnotifications?\b|\b(?:more|new|previous|remaining|hidden|additional|unread|ago)\b|most relevant|条回复|條回覆|个回复|個回覆|更多|新评论|新評論|新增|隐藏|隱藏|最相关|最相關|天前|小时前|小時前|分钟前|分鐘前|秒前/i.test(label)) continue;
    const kinds = Object.keys(metricWords).filter(k => metricWords[k].test(label));
    if (kinds.length !== 1) continue;
    const tokens = [...label.matchAll(/(?<![0-9A-Za-z])(\d[\d ,.\u00a0\u202f]*\s*[kKmMbB千万億亿]?)(?![0-9A-Za-z])/g)];
    const counts = tokens.map(x => parseCount(x[1].trim())).filter(x => x != null);
    if (counts.length !== 1) continue;
    const kind = kinds[0]; values[kind].push(counts[0]); evidence[kind].push(label);
    if (tokens.some(x => /[kKmMbB千万億亿]/.test(x[1]))) approximate[kind] = true;
  }
  const result = {evidence: {}, approximate, conflicts: []};
  for (const kind of Object.keys(values)) {
    const unique = [...new Set(values[kind])]; result[kind] = unique.length === 1 ? unique[0] : null;
    if (unique.length > 1) result.conflicts.push(kind);
    if (evidence[kind].length) result.evidence[kind] = [...new Set(evidence[kind])].slice(0, 8);
  }
  return result;
}

// V8.1.12 A 路: “创建帖子”入口的多角色探测。根因见
// docs-for-integration/lane-a-notes.md §1: 旧判定只查 role=button
// 且 visibleRole 要求恰好一个候选 —— 新版 Facebook 专页首页以
// 专页身份查看时, 入口常是 textbox/占位符 ("What's on your mind"
// / "Шта вам је на уму, <专页名>") 或 div[role=button], 根本不是
// 一个 button; 两个同名 button 并存时旧判定也返回 null。
// CREATE_ENTRY_TEXT 不锚定首尾 (占位符常带 ", <名字>" 后缀),
// 与 scanCreateEntry 里的字面正则保持同一文本 (测试断言两者一致)。
const CREATE_ENTRY_TEXT = /(?:create post|write something|what'?s on your mind|建立帖子|创建帖子|创建帖文|建立貼文|發佈貼文|发布帖子|写点什么|寫些什麼|有什么新鲜事|有什麼新鮮事|你在想什么|你在想什麼|你想说点什么|分享新鲜事|kreiraj objavu|napravi objavu|napiši nešto|napišite nešto|šta vam je na umu|što vam je na umu|o čemu razmišljate|podelite nešto|podeli nešto|objavi nešto|креирај објаву|направи објаву|напиши нешто|напишите нешто|шта вам је на уму|о чему размишљате|поделите нешто|подели нешто|објави нешто|създай публикация|δημιουργία δημοσίευσης|создать публикацию|что у вас нового|crear publicación|qué estás pensando|escribe algo|créer une publication|quoi de neuf|beitrag erstellen|was machst du gerade|criar publicação|no que você está pensando|crea post|buat postingan|tạo bài viết|สร้างโพสต์|投稿を作成|게시물 만들기)/i;
function matchCreateEntryText(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length <= 200 && CREATE_ENTRY_TEXT.test(t);
}

// V8.1.12 A 路: 在页面里扫“创建帖子”入口 (供 page.evaluate 直接传,
// 必须是自包含函数 —— 不引用模块作用域,  pattern 在函数体内写死,
// 与上面 CREATE_ENTRY_TEXT 同文)。按角色分三步查, 每步只记方法名,
// 不导出页面文案:
//   1. button-role: button / [role=button] (含 div[role=button],
//      命中时按标签区分记 'button-role' / 'div-role-button')
//   2. textbox-placeholder: [role=textbox] / [contenteditable] /
//      input/textarea 的 placeholder 或 aria-label
//   3. aria-label: 任意可见元素的 aria-label 含创建帖子字样
// 返回 {found, methods, checked, matchCount}: methods 是命中过的方法,
// checked 是实际查过的方法 (没命中时三项全列出, 供报错写清查过什么)。
function scanCreateEntry() {
  const entryPattern = /(?:create post|write something|what'?s on your mind|建立帖子|创建帖子|创建帖文|建立貼文|發佈貼文|发布帖子|写点什么|寫些什麼|有什么新鲜事|有什麼新鮮事|你在想什么|你在想什麼|你想说点什么|分享新鲜事|kreiraj objavu|napravi objavu|napiši nešto|napišite nešto|šta vam je na umu|što vam je na umu|o čemu razmišljate|podelite nešto|podeli nešto|objavi nešto|креирај објаву|направи објаву|напиши нешто|напишите нешто|шта вам је на уму|о чему размишљате|поделите нешто|подели нешто|објави нешто|създай публикация|δημιουργία δημοσίευσης|создать публикацию|что у вас нового|crear publicación|qué estás pensando|escribe algo|créer une publication|quoi de neuf|beitrag erstellen|was machst du gerade|criar publicação|no que você está pensando|crea post|buat postingan|tạo bài viết|สร้างโพสต์|投稿を作成|게시물 만들기)/i;
  const visible = el => { try { const r = el.getBoundingClientRect(); return !!(r && r.width && r.height); } catch { return false; } };
  const matchText = text => { const t = String(text || '').trim(); return t.length > 0 && t.length <= 200 && entryPattern.test(t); };
  const labelsOf = el => {
    const out = [];
    try { const v = el.getAttribute && el.getAttribute('aria-label'); if (v) out.push(v); } catch {}
    try { const v = el.getAttribute && el.getAttribute('placeholder'); if (v) out.push(v); } catch {}
    try { if (el.placeholder) out.push(el.placeholder); } catch {}
    try { if (el.innerText) out.push(el.innerText); } catch {}
    return out;
  };
  const methods = [], checked = [];
  const scanList = (nodes, method) => {
    checked.push(method);
    for (const el of nodes) {
      if (!visible(el)) continue;
      if (labelsOf(el).some(matchText)) { if (!methods.includes(method)) methods.push(method); return true; }
    }
    return false;
  };
  let found = false;
  // 1. button 角色 (含 div[role=button])。注意不要求“恰好一个”:
  // 任意一个可见命中即算找到, 两个同名入口并存也不漏。
  const buttons = [...document.querySelectorAll('button, [role="button"]')];
  checked.push('button-role');
  for (const el of buttons) {
    if (!visible(el)) continue;
    if (labelsOf(el).some(matchText)) { methods.push(el.tagName === 'DIV' ? 'div-role-button' : 'button-role'); found = true; break; }
  }
  // 2. 文本框 / 占位符。
  if (!found) found = scanList([...document.querySelectorAll('[role="textbox"], [contenteditable="true"], input[placeholder], textarea[placeholder], input[aria-label]')], 'textbox-placeholder');
  // 3. aria-label。
  if (!found) found = scanList([...document.querySelectorAll('[aria-label]')], 'aria-label');
  return {found, methods, checked, matchCount: methods.length};
}

function articleScan() {
  const visible = el => !!(el.getBoundingClientRect().width && el.getBoundingClientRect().height);
  const semanticRoot = '[role="article"],article';
  const feedUnit = '[data-pagelet^="FeedUnit_"]';
  const rootSelector = semanticRoot + ',' + feedUnit;
  const messageSelector = '[data-ad-preview="message"],[data-ad-comet-preview="message"],[data-ad-rendering-role="story_message"]';
  const roots = [...document.querySelectorAll(rootSelector)].filter(el => visible(el) && !el.parentElement?.closest(semanticRoot) && (el.matches(semanticRoot) || (!el.querySelector(semanticRoot) && !el.parentElement?.closest(feedUnit)))).slice(0,30);
  const scoped = (el,n) => el.matches(semanticRoot) ? n.closest(semanticRoot) === el : n.closest(rootSelector) === el;
  const postLike = a => { try { const u = new URL(a.href); return /\/(?:posts|permalink)\/[^/]+/.test(u.pathname) || u.searchParams.has('story_fbid') || u.searchParams.has('multi_permalinks'); } catch { return false; } };
  const alerts = [...document.querySelectorAll('[role="alert"],[role="status"]')].filter(visible);
  const successful = n => /(?:your post (?:has been |was |is )?(?:published|posted)|post (?:has been |was )?(?:published|posted)|已发布|已發佈|发布成功|發佈成功|објава.*објављена|objava.*objavljena|публикацията.*публикувана)/i.test(n.innerText || '') && !/pending|awaiting|approval|review|审核|審核|待批准|审批|одобрењ|odobrenj|одобрение/i.test(n.innerText || '');
  const pendingRe = /pending\s+(?:admin\s+)?approval|awaiting\s+(?:admin\s+)?approval|your\s+post\s+(?:has\s+been\s+submitted|is\s+pending)|manage\s+your\s+pending\s+posts|pending\s+posts?\s+in\s+this\s+group|等待管理员(?:批准|审核)|等待管理員(?:批准|審核)|待管理员(?:批准|审核)|待管理員(?:批准|審核)|等待审核|待审核|待審核|等待審核|你的(?:帖子|帖文)(?:已提交|正在等待)|待审核内容|待審核內容|查看待审核|чека\s+одобрење|čeka\s+odobrenje|објава.*на\s+чекању|objava.*na\s+čekanju/i;
  const videoProcessingRe = /正在处理视频|正在處理影片|视频正在处理|影片正在處理|处理完毕后.*?(?:发送通知|通知).*?(?:查看|观看)|處理完畢後.*?(?:發送通知|通知)|processing\s+(?:your\s+)?video|video\s+is\s+(?:still\s+)?being\s+processed|we(?:'|’)?ll\s+(?:let\s+you\s+know|notify\s+you|send\s+you\s+a\s+notification)\s+when\s+(?:your\s+)?video\s+is\s+ready|your\s+video\s+will\s+be\s+(?:available|ready)|obrada\s+videa|video\s+se\s+obrađuje|обрада\s+видеа|видео\s+се\s+обрађује/i;
  let pendingBannerHit = false;
  let videoProcessingBannerHit = false;
  (() => {
    const mainRoot = document.querySelector('[role="main"]') || document.body;
    if (!mainRoot) return;
    const nodes = [...mainRoot.querySelectorAll('a[href*="my_pending_content"],a[href*="pending_posts"],div,span,p,h2,h3')];
    for (let i = 0; i < Math.min(nodes.length, 450); i++) {
      const n = nodes[i];
      if (!visible(n) || n.closest('[role="article"],article')) continue;
      if (!pendingBannerHit) {
        const href = String(n.getAttribute?.('href') || '');
        if (/\/groups\/[^/]+\/(?:my_pending_content|pending_posts)/i.test(href)) {
          const t = String(n.innerText || n.getAttribute?.('aria-label') || '').trim();
          if (t && t.length <= 220 && (/pending|审核|審核|批准|одобрењ|odobrenj|чекањ|čekanj/i.test(t) || /\d+/.test(t))) pendingBannerHit = true;
        }
      }
      const txt = String(n.innerText || '').trim();
      if (txt.length >= 4 && txt.length <= 240) {
        if (!pendingBannerHit && pendingRe.test(txt)) pendingBannerHit = true;
        if (!videoProcessingBannerHit && videoProcessingRe.test(txt)) videoProcessingBannerHit = true;
      }
      if (pendingBannerHit && videoProcessingBannerHit) break;
    }
  })();
  const pendingContentLinks = [...document.querySelectorAll('a[href*="my_pending_content"],a[href*="pending_posts"]')]
    .filter(visible).map(a => a.href).filter(Boolean).slice(0, 6);
  const parseAgeMinutes = v => {
    const t = String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!t || t.length > 80) return null;
    if (/^(just now|a moment ago|now|刚刚|剛剛|управо сада|upravo sada)$/.test(t)) return 0;
    let m = t.match(/^(\d+)\s*(?:s|sec|secs|second|seconds|秒)\s*(?:ago|前)?$/);
    if (m) return Math.floor(Number(m[1]) / 60);
    m = t.match(/^(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分鐘)\s*(?:ago|前)?$/);
    if (m) return Number(m[1]);
    m = t.match(/^(\d+)\s*(?:h|hr|hrs|hour|hours|小时|小時)\s*(?:ago|前)?$/);
    if (m) return Number(m[1]) * 60;
    m = t.match(/^(\d+)\s*(?:d|day|days|天|日)\s*(?:ago|前)?$/);
    if (m) return Number(m[1]) * 1440;
    m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:sekundi|sekunde|секунди|секунде)$/);
    if (m) return Math.floor(Number(m[1]) / 60);
    m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:minuta|minutu|минута|минуту)$/);
    if (m) return Number(m[1]);
    m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:sat|sata|sati|сат|сата|сати)$/);
    if (m) return Number(m[1]) * 60;
    m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:dan|dana|дан|дана)$/);
    if (m) return Number(m[1]) * 1440;
    if (/^(?:yesterday\b|昨天|昨日|juče(?:\s|$)|јуче(?:\s|$))/.test(t)) return 1440;
    if (/^\d{1,2}\s*月\s*\d{1,2}\s*日|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i.test(t)) return 1440;
    return null;
  };
  return {canonical: document.querySelector('link[rel="canonical"]')?.href || document.querySelector('meta[property="og:url"]')?.content || '',
    ogImage: document.querySelector('meta[property="og:image"]')?.content || '', hasFeed: !!document.querySelector('[role="feed"]'),
    successNotice: alerts.some(successful), alertCount: alerts.length,
    confirmationLinks: alerts.filter(successful).flatMap(n => [...n.querySelectorAll('a[href]')].map(a => a.href)),
    pendingApproval: alerts.some(n => pendingRe.test(n.innerText || '')) || pendingBannerHit,
    videoProcessing: alerts.some(n => videoProcessingRe.test(n.innerText || '')) || videoProcessingBannerHit,
    pendingContentLinks,
    articles: roots.map((el, index) => {
      const anchors = [...el.querySelectorAll('a[href]')].filter(a => scoped(el,a) && visible(a)).slice(0,250);
      const messages = [...el.querySelectorAll(messageSelector)].filter(n => scoped(el,n) && visible(n) && !n.parentElement?.closest(messageSelector));
      const firstMessage = messages[0];
      const headerAnchors = anchors.filter(a => !a.closest(messageSelector) && (!firstMessage || !!(a.compareDocumentPosition(firstMessage) & Node.DOCUMENT_POSITION_FOLLOWING)));
      const firstPost = headerAnchors.findIndex(postLike);
      const authorHeader = [...el.querySelectorAll('h2 a[href],h3 a[href],h4 a[href],strong a[href],header a[href],[data-ad-rendering-role="profile_name"] a[href],[data-ad-rendering-role="profile_name"][href],a[href*="/groups/"][href*="/user/"]')].filter(a=>headerAnchors.includes(a));
      // Some Facebook layouts render the author as an ordinary link immediately before the timestamp.
      const fallback = firstPost > 0 ? headerAnchors.slice(0,firstPost).filter(a=>!postLike(a) && !!(a.innerText || '').trim()) : [];
      // On single-post / video-detail layouts (no feed), Facebook may place the Page author
      // link beside or below the video player rather than inside h2/h3 before the message.
      const detailAuthorFallback = !authorHeader.length && !fallback.length && !document.querySelector('[role="feed"]')
        ? anchors.filter(a => !a.closest('[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"],[aria-label*="Komentar" i]') && (/\/groups\/[^/]+\/user\/\d+/i.test(a.href || '') || /\/profile\.php\?id=\d+/i.test(a.href || ''))).slice(0, 6)
        : [];
      const postLinks = headerAnchors.filter(postLike).map(a=>a.href);
      // Report timestamp affordances even when a layout does not expose an href.
      // Only count them; do not infer a post URL from a timestamp or media link.
      const timePattern = /^(?:just now|a moment ago|\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?:\s+ago)?|刚刚|剛剛|\d+\s*(?:秒|分钟|分鐘|小时|小時|天)前?|управо сада|upravo sada|пре\s+\d+.*|pre\s+\d+.*)$/i;
      // "Recent" means posted within 15 minutes of the submit: seconds, "just
      // now", or up to 15 minutes. Facebook shows "5 minutes ago" within a
      // minute of posting, so seconds-only matching missed the new post.
      const recentTime = v => {
        const t = String(v || '').trim().toLowerCase();
        if (/^(just now|a moment ago|刚刚|剛剛|управо сада|upravo sada)$/.test(t)) return true;
        let m = t.match(/^(\d+)\s*(?:s|sec|secs|second|seconds|秒)\s*(?:ago|前)?$/);
        if (m) return Number(m[1]) < 60;
        m = t.match(/^(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分鐘)\s*(?:ago|前)?$/);
        if (m) return Number(m[1]) <= 15;
        m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:sekundi|sekunde|секунди|секунде)$/);
        if (m) return Number(m[1]) < 60;
        m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:minuta|minutu|минута|минуту)$/);
        if (m) return Number(m[1]) <= 15;
        return false;
      };
      const timestampControls = [...el.querySelectorAll('a,[role="link"],time,abbr')].filter(n=>scoped(el,n)&&visible(n)&&!n.closest(messageSelector)).filter(n=>[n.innerText,n.getAttribute('aria-label'),n.getAttribute('title')].some(v=>timePattern.test(String(v||'').trim())||recentTime(v)||parseAgeMinutes(v)!==null));
      const timestampLinks=timestampControls.filter(n=>n.matches('a[href]'));
      const recentPostLinks=timestampLinks.filter(n=>headerAnchors.includes(n)&&postLike(n)&&[n.innerText,n.getAttribute('aria-label'),n.getAttribute('title')].some(recentTime)).map(n=>n.href);
      const postLinkAges=[];
      for (const n of timestampLinks) {
        if (!headerAnchors.includes(n) || !postLike(n)) continue;
        const ages = [n.innerText, n.getAttribute('aria-label'), n.getAttribute('title')].map(parseAgeMinutes).filter(x => x !== null);
        if (ages.length) postLinkAges.push({link: n.href, ageMinutes: Math.min(...ages)});
      }
      const layout={anchorCount:anchors.length,headerAnchorCount:headerAnchors.length,semanticAuthorCount:authorHeader.length,plainAuthorCount:fallback.length,messageCount:messages.length,timestampControls:timestampControls.length,timestampWithHref:timestampLinks.length};
      const hasVideo = Boolean(el.querySelector('video') || anchors.some(a => /\/(?:videos?|watch|reels?)(?:[/?]|$)/i.test(a.href || '')));
      let bodyText = messages.map(n=>n.innerText||'').join('\n');
      // Video post detail / theater layouts and colored-background posts (bg_text / bg_text_image)
      // on group permalink pages often render the caption in plain <div dir="auto"> or styled
      // background cards instead of [data-ad-preview="message"] even while a background [role="feed"]
      // remains in the DOM. Fall back cleanly (excluding comments/buttons/headings) when needed.
      const isDetailRoute = /\/(?:posts|permalink|photo|videos?|reels?)(?:\/|$)/i.test(String(location?.pathname || ''));
      const hasColorBgCard = Boolean(el.querySelector('[style*="background-image"],[style*="background-color"],[role="presentation"]'));
      if ((!bodyText.trim() && (hasVideo || isDetailRoute || hasColorBgCard || !document.querySelector('[role="feed"]')))
        || (bodyText.trim().length < 6 && hasColorBgCard && isDetailRoute)) {
        const blocks = [...el.querySelectorAll('div[dir="auto"],span[dir="auto"]')]
          .filter(n => scoped(el, n) && visible(n) && !n.parentElement?.closest('div[dir="auto"],span[dir="auto"]') && !n.closest('h1,h2,h3,h4,button,[role="button"],a[href],[role="toolbar"],form,[contenteditable="true"],[aria-label*="Comment" i],[aria-label*="评论"],[aria-label*="評論"],[aria-label*="Komentar" i]'))
          .map(n => String(n.innerText || '').trim())
          .filter(t => t.length >= 4 && !/^(?:Like|Comment|Share|Send|Follow|Join|AI\s*(?:内容|內容|info)|Sponsored|赞|评论|分享|发送|关注|加入|赞助内容|公开小组|Sviđa mi se|Komentariši|Podeli|\d+\s*(?:秒|分钟|分鐘|小时|小時|天|s|m|h|d)前?)$/i.test(t));
        if (blocks.length) {
          const joined = blocks.slice(0, 8).join('\n');
          bodyText = bodyText.trim() ? (bodyText + '\n' + joined) : joined;
        }
      }
      return {index, links: anchors.map(a=>a.href), postLinks, recentPostLinks, postLinkAges, layout, hasVideo,
      authorLinks: [...new Set([...authorHeader,...fallback,...detailAuthorFallback].map(a=>a.href))].slice(0,15),
      authorNames: [...new Set([...authorHeader,...fallback,...detailAuthorFallback].map(a=>(a.innerText || a.getAttribute('aria-label') || '').trim()).filter(n=>n && n.length<180))].slice(0,15),
      body: bodyText,
      labels: [...el.querySelectorAll('button,a,[role="button"],[aria-label]')].filter(visible)
        .filter(n => scoped(el,n) && !n.closest(messageSelector))
        .flatMap(n => [n.getAttribute('aria-label') || '', n.getAttribute('title') || '', n.matches('button,a,[role="button"]') ? n.innerText || '' : ''])
        .filter(x => x && x.length <= 200).slice(0, 600),
      images: [...el.querySelectorAll('img')].filter(im => {
        const box = im.getBoundingClientRect(), link = im.closest('a[href]'), href = link?.href || '';
        const mediaLink = /\/(?:photo(?:s|\.php)?|video(?:s|\.php)?|reels?|watch)(?:[/?]|$)/i.test(href);
        const direct = !link && (im.getAttribute('data-visualcompletion') === 'media-vc-image' || /feed/i.test(im.getAttribute('data-imgperflogname') || ''));
        return visible(im) && scoped(el,im) && box.width >= 240 && box.height >= 140 &&
          (im.naturalWidth || im.width) >= 240 && (im.naturalHeight || im.height) >= 140 && !/profile|avatar|头像|頭像|個人資料/i.test(im.alt || '') && (mediaLink || direct);
      }).map(im => im.currentSrc || im.src).concat([...el.querySelectorAll('video[poster]')].filter(video => {
        const box = video.getBoundingClientRect(); return visible(video) && scoped(el,video) && box.width >= 240 && box.height >= 140;
      }).map(video => video.poster)).slice(0, 10),
    };})};
}

// Same post rendered twice on one page (different formats): prefer the
// article with the most readable labels, then the first one.
function richest(articles) {
  return articles.slice().sort((a, b) => ((b.labels || []).length - (a.labels || []).length) || ((b.images || []).length - (a.images || []).length))[0];
}

function chooseArticle(requestedURL, finalURL, scan) {
  let requested = postIdentity(requestedURL);
  if (!officialFacebookURL(finalURL)) throw Error('页面未停留在 Facebook 官方 HTTPS 网站。');
  if (!requested) {
    const u = new URL(requestedURL);
    if (!(u.hostname === 'fb.watch' || /\/share\//.test(u.pathname)) || !postIdentity(finalURL)) throw Error('需要包含 posts/permalink/videos 的真实帖文链接。');
    requestedURL = finalURL;
  } else if (postIdentity(finalURL) && !samePost(requestedURL, finalURL)) throw Error('页面打开了其他帖文，已停止写入数据。');
  const articles = scan?.articles || [], matches = articles.filter(a => (a.links || []).some(link => samePost(requestedURL, link)));
  if (matches.length === 1) return {article: matches[0], link: requestedURL, matchMethod: 'article-permalink'};
  if (matches.length > 1) {
    // A share of the requested post also contains its link, but the share's
    // own header permalink comes first and it lists another post route.
    // Prefer the article whose own header permalink IS the requested post:
    // a normal post's first header link is its own permalink; a share's
    // first header link is the share itself (story_fbid).
    const own = matches.filter(a => { const headers = a.postLinks || []; return headers.length > 0 && samePost(requestedURL, headers[0]); });
    if (own.length === 1) return {article: own[0], link: requestedURL, matchMethod: 'article-own-header-permalink'};
    // The same post can appear twice on one page in different formats
    // (e.g. a path-or-media article and a multi_permalinks article for
    // the same group post, as in the 21:01 collect run). Every own
    // candidate's first header link IS the requested post, so they are
    // the same post, not two posts — take the richest one.
    if (own.length > 1) return {article: richest(own), link: requestedURL, matchMethod: 'article-own-header-permalink'};
    const sole = matches.filter(a => (a.postLinks || []).filter(h => postIdentity(h)?.type === 'post').length === 1 && (a.postLinks || []).some(h => samePost(requestedURL, h)));
    if (sole.length === 1) return {article: sole[0], link: requestedURL, matchMethod: 'article-sole-header-permalink'};
    if (sole.length > 1) {
      const firstPostLink = a => (a.postLinks || []).find(h => postIdentity(h)?.type === 'post');
      if (sole.every(a => { const h = firstPostLink(a); return h && samePost(requestedURL, h); })) return {article: richest(sole), link: requestedURL, matchMethod: 'article-sole-header-permalink'};
    }
    throw Error('链接匹配到多个帖文区域，无法确认数据归属。');
  }
  if (articles.length === 1 && !scan.hasFeed && samePost(requestedURL, scan.canonical)) return {article: articles[0], link: requestedURL, matchMethod: 'canonical-single-article'};
  throw Error('未找到与链接一致的帖文区域，请检查访问权限或页面布局。');
}

function validThumbnail(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
    ['fbcdn.net', 'fbsbx.com'].some(h => u.hostname === h || u.hostname.endsWith('.' + h)); } catch { return false; }
}
function selectThumbnail(article, scan, link) {
  const images = (article?.images || []).filter(validThumbnail), og = scan.ogImage;
  if (images.length && validThumbnail(og) && samePost(link, scan.canonical)) {
    const a = new URL(og);
    if (images.some(x => { const b = new URL(x); return a.hostname === b.hostname && a.pathname === b.pathname; })) return og;
  }
  return images[0] || '';
}

function facebookProfileId(value) {
  if (!officialFacebookURL(value)) return '';
  const u = new URL(value);
  if (/^\/profile\.php$/.test(u.pathname)) return /^\d+$/.test(u.searchParams.get('id') || '') ? u.searchParams.get('id') : '';
  const m = u.pathname.match(/^\/(?:people\/[^/]+\/)?(\d+)\/?$/); return m?.[1] || '';
}
function composerIdentity(evidence, page) {
  const expectedIds = pageKnownIds(page);
  const expected = String(page.id);
  const matchesExpectedId = id => Boolean(id) && (expectedIds.length ? expectedIds.includes(String(id)) : String(id) === expected);
  if (evidence.menuOpen) return {verified: false, method: 'identity-selection-open'};
  const profileLinks = (evidence.authorLinks || []).filter(x=>profileKey(x));
  const links = profileLinks.map(facebookProfileId).filter(Boolean);
  const names = (evidence.authorNames || []).map(x => String(x).trim());
  if (links.some(x => !matchesExpectedId(x))) return {verified: false, method: 'different-composer-author'};
  // i_user describes the browser session, while a group composer can already
  // have a Page selected as its author. Its visible author link is the more
  // specific evidence; keep rejecting any conflicting composer profile link.
  if (names.some(n=>n) && profileLinks.some(link=>profileMatches(link,page)) && profileLinks.every(link=>profileMatches(link,page))) return {verified: true, method:evidence.activePageId && !matchesExpectedId(evidence.activePageId)?'composer-author-link-over-session-cookie':'composer-author-profile-link'};
  if (evidence.activePageId && !matchesExpectedId(evidence.activePageId)) return {verified: false, method: 'different-active-page'};
  const actualNames=[page.fbName,page.name].filter(Boolean).map(n=>String(n).trim());
  if (!profileLinks.length && matchesExpectedId(evidence.activePageId) && actualNames.some(n=>names.includes(n))) return {verified: true, method: 'active-page-cookie-and-composer-name'};
  // On New Page Experience home pages, the composer dialog has no author <a href>,
  // and the user's stored remark (page.name) often differs from the Facebook display
  // name (e.g. Chinese remark vs Serbian Page name) before fbName is fetched.
  // When i_user strictly matches one of the Page's configured numeric IDs and there
  // is no conflicting author link, accept active-page-cookie.
  if (!profileLinks.length && matchesExpectedId(evidence.activePageId) && names.some(n=>n)) return {verified: true, method: 'active-page-cookie'};
  return {verified: false, method: 'unconfirmed'};
}

function targetMatches(link, job, page = {}, group = null) {
  const identity = postIdentity(link); if (!identity) return false;
  if (job.target !== '@page') {
    if (identity.ownerType !== 'group') return false;
    return groupKnownOwners(job, group).includes(String(identity.owner || '').trim().toLowerCase());
  }
  // V8.1.98: 新版公共主页的 permalink.php?story_fbid=...&id=<actingId> 解析为 ownerType='owner'，
  // 其 owner 是专页执行身份 ID（actingId）而非旧 page.id。对 'page' 与 'owner' 统一按
  // pageKnownIds + profileMatches 校验，同时严格拒绝其他专页或个人号 ID。
  const targetPage = {...page, id: job.page};
  const ownerStr = String(identity.owner || '').trim();
  const ownerMatchesPage = ['page', 'owner'].includes(identity.ownerType) && Boolean(ownerStr) && (
    ownerStr === String(job.page)
    || pageKnownIds(targetPage).includes(ownerStr)
    || profileMatches('https://www.facebook.com/' + encodeURIComponent(ownerStr), targetPage)
  );
  return identity.ownerType !== 'group' && (ownerMatchesPage || ['photo', 'video'].includes(identity.type));
}
function inferGroupSlugFromScan(scan = {}, job = {}, group = null) {
  if (!job || !job.target || job.target === '@page') return [];
  const targetLower = String(job.target).trim().toLowerCase();
  const aliases = new Set();
  const add = v => {
    const s = String(v || '').trim().toLowerCase();
    if (s && s !== targetLower) aliases.add(s);
  };
  if (group && typeof group === 'object') {
    add(group.slug);
    add(groupSlugFromURL(group.url));
  }
  if (scan.currentURL) {
    try {
      const u = new URL(String(scan.currentURL));
      if (u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') && (u.hostname === 'facebook.com' || u.hostname.endsWith('.facebook.com'))) {
        const m = u.pathname.replace(/\/$/, '').match(/^\/groups\/([^/]+)$/i);
        if (m) add(groupSlugFromURL(scan.currentURL));
      }
    } catch {}
  }
  const ownerCounts = new Map();
  let totalGroupHeaders = 0;
  let sawTarget = false;
  for (const a of scan.articles || []) {
    const headers = a.postLinks ?? a.links ?? [];
    for (const raw of headers) {
      const id = postIdentity(raw);
      if (!id || id.ownerType !== 'group' || !id.owner) continue;
      const o = String(id.owner).trim().toLowerCase();
      if (!o) continue;
      totalGroupHeaders++;
      if (o === targetLower) sawTarget = true;
      ownerCounts.set(o, (ownerCounts.get(o) || 0) + 1);
    }
  }
  if (!sawTarget && totalGroupHeaders > 0) {
    let bestOwner = '', bestCount = 0;
    for (const [o, c] of ownerCounts.entries()) {
      if (c > bestCount) { bestOwner = o; bestCount = c; }
    }
    const isVanitySlug = Boolean(bestOwner && !/^\d+$/.test(bestOwner));
    const onTargetUrl = Boolean(scan.currentURL && groupSlugFromURL(scan.currentURL) === targetLower);
    if (bestOwner && (isVanitySlug || onTargetUrl) && (ownerCounts.size === 1 || bestCount / totalGroupHeaders >= 0.6)) {
      add(bestOwner);
    }
  }
  return [...aliases];
}
function cleanPublishedLink(link) {
  const id=postIdentity(link); if(!id)return '';
  if(id.ownerType==='group'&&id.pendingApproval){
    const u=new URL(link);
    return 'https://www.facebook.com/groups/'+encodeURIComponent(id.owner)+'/my_pending_content'+(u.hash||'');
  }
  if(id.ownerType==='group')return 'https://www.facebook.com/groups/'+encodeURIComponent(id.owner)+'/posts/'+encodeURIComponent(id.id)+'/';
  const u=new URL(link);u.hash='';for(const key of [...u.searchParams.keys()])if(/^(?:__|ref|mibextid|fbclid|rdid|sfnsn)/i.test(key))u.searchParams.delete(key);return u.href;
}
// Diagnostic output describes structure only. No captions, names, CDN URLs,
// session cookies, raw HTML or arbitrary query strings are exported.
function linkKind(value, job, page) {
  if(!value)return 'missing';
  if(!officialFacebookURL(value))return 'other';
  const identity=postIdentity(value);
  if(identity) return targetMatches(value,job,page)? 'target-'+identity.type : identity.ownerType==='group'?'other-group-post':identity.type;
  if(profileMatches(value,page))return 'expected-profile';
  if(profileKey(value))return 'other-profile';
  if(officialFacebookURL(value))return 'facebook-other';
  return 'other';
}
function countKinds(links,job,page){
  const counts={};for(const value of links||[]){const kind=linkKind(value,job,page);counts[kind]=(counts[kind]||0)+1;}return counts;
}
// Review candidates are deliberately not confirmations. Store only normalized
// Facebook group post URLs; no raw tracking queries, media URLs, or captions.
function reviewPostLink(value){
  const x=postIdentity(value);
  if(!x||x.type!=='post'||!['group','page','owner'].includes(x.ownerType)||!/^[-A-Za-z0-9._]{1,160}$/.test(x.owner)||!/^[-A-Za-z0-9._]{1,160}$/.test(x.id))return '';
  if(x.ownerType==='group')return 'https://www.facebook.com/groups/'+x.owner+'/posts/'+x.id+'/';
  if(x.ownerType==='page')return 'https://www.facebook.com/'+x.owner+'/posts/'+x.id+'/';
  return 'https://www.facebook.com/permalink.php?story_fbid='+x.id+'&id='+x.owner;
}
function pendingPostCandidates({scan={},job,page,beforeLinks=[]}) {
  if(scan.pendingApproval)return [];
  const out=[];
  for(const a of scan.articles||[])for(const raw of a.postLinks??a.links??[]) {
    if(postIdentity(raw)?.type!=='post'||!targetMatches(raw,job,page)||beforeLinks.some(x=>samePost(raw,x)))continue;
    const link=reviewPostLink(raw);if(!link||out.some(x=>samePost(x.link,raw)))continue;
    const authorMatched=pageAuthorMatches(a,page),recent=(a.recentPostLinks||[]).some(x=>samePost(raw,x));
    // A stale post the pre-submit baseline never loaded is not a candidate:
    // list only a recent post (within 15 minutes) or one whose author already
    // matches. Pixel proof can still confirm a listed candidate, but an old
    // post by someone else must never reach the review list.
    if(!recent&&!authorMatched)continue;
    const entry={link,authorMatched,mediaCount:(a.images||[]).length,recent};
    if(a.hasVideo)entry.hasVideo=true;
    out.push(entry);
    if(out.length>=12)return out;
  }
  return out;
}
function authorRoute(value){
  const key=profileKey(value);if(key)return key.id?{kind:'numeric-profile',id:key.id}:{kind:'profile-slug',slug:key.slug};
  if(!officialFacebookURL(value))return {kind:'other'};
  const parts=new URL(value).pathname.split('/').filter(Boolean);
  // Only the structural shape of an unknown path is exported.
  return {kind:'unsupported-profile-route',segments:parts.map(x=>/^\d+$/.test(x)?'numeric':/^(groups|user|profile\.php|people|pages|member|members)$/i.test(x)?x:'other')};
}
function mediaVerificationCandidates({scan={},job,page,beforeLinks=[],expectedImageCount=1}) {
  if(scan.pendingApproval)return [];
  const want=Math.max(1,Number(expectedImageCount)||1);
  const result=[];
  for(const a of scan.articles||[]){
    const rawImages=a.images||[],validImages=rawImages.filter(validThumbnail);
    if(!pageAuthorMatches(a,page))continue;
    if(want===1){if(rawImages.length!==1||validImages.length!==1)continue;}
    else{if(validImages.length<2)continue;}
    for(const link of a.postLinks??[]) {
      if(postIdentity(link)?.type!=='post'||!targetMatches(link,job,page)||beforeLinks.some(x=>samePost(link,x))||!(a.recentPostLinks||[]).some(x=>samePost(link,x)))continue;
      const normalized=reviewPostLink(link);
      if(normalized&&!result.some(x=>samePost(x.link,link)))result.push(want===1?{link:normalized,image:validImages[0]}:{link:normalized,image:validImages[0],images:validImages});
    }
  }
  return result;
}
const VIDEO_PROCESSING_NOTICE_RE = /正在处理视频|正在處理影片|视频正在处理|影片正在處理|处理完毕后.*?(?:发送通知|通知).*?(?:查看|观看)|處理完畢後.*?(?:發送通知|通知)|processing\s+(?:your\s+)?video|video\s+is\s+(?:still\s+)?being\s+processed|we(?:'|’)?ll\s+(?:let\s+you\s+know|notify\s+you|send\s+you\s+a\s+notification)\s+when\s+(?:your\s+)?video\s+is\s+ready|your\s+video\s+will\s+be\s+(?:available|ready)|obrada\s+videa|video\s+se\s+obrađuje|обрада\s+видеа|видео\s+се\s+обрађује/i;
function parseRelativeAgeMinutes(v) {
  const t = String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!t || t.length > 80) return null;
  if (/^(just now|a moment ago|now|刚刚|剛剛|управо сада|upravo sada)$/.test(t)) return 0;
  let m = t.match(/^(\d+)\s*(?:s|sec|secs|second|seconds|秒)\s*(?:ago|前)?$/);
  if (m) return Math.floor(Number(m[1]) / 60);
  m = t.match(/^(\d+)\s*(?:m|min|mins|minute|minutes|分钟|分鐘)\s*(?:ago|前)?$/);
  if (m) return Number(m[1]);
  m = t.match(/^(\d+)\s*(?:h|hr|hrs|hour|hours|小时|小時)\s*(?:ago|前)?$/);
  if (m) return Number(m[1]) * 60;
  m = t.match(/^(\d+)\s*(?:d|day|days|天|日)\s*(?:ago|前)?$/);
  if (m) return Number(m[1]) * 1440;
  m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:sekundi|sekunde|секунди|секунде)$/);
  if (m) return Math.floor(Number(m[1]) / 60);
  m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:minuta|minutu|минута|минуту)$/);
  if (m) return Number(m[1]);
  m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:sat|sata|sati|сат|сата|сати)$/);
  if (m) return Number(m[1]) * 60;
  m = t.match(/^(?:pre|пре)\s+(\d+)\s*(?:dan|dana|дан|дана)$/);
  if (m) return Number(m[1]) * 1440;
  if (/^(?:yesterday\b|昨天|昨日|juče(?:\s|$)|јуче(?:\s|$))/.test(t)) return 1440;
  if (/^\d{1,2}\s*月\s*\d{1,2}\s*日|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i.test(t)) return 1440;
  return null;
}
function isPostFreshForSubmit(ageMinutes, elapsedSinceSubmitMs, {graceMinutes = 3} = {}) {
  if (ageMinutes === null || ageMinutes === undefined || !Number.isFinite(Number(ageMinutes))) return true;
  const age = Number(ageMinutes);
  if (!Number.isFinite(elapsedSinceSubmitMs) || elapsedSinceSubmitMs < 0) return age <= 15;
  const maxAllowed = Math.max(2, Math.ceil(elapsedSinceSubmitMs / 60000) + Math.max(1, Number(graceMinutes) || 3));
  return age <= maxAllowed;
}
function articleLinkAgeMinutes(article, link) {
  const entries = Array.isArray(article?.postLinkAges) ? article.postLinkAges : [];
  const hit = entries.find(e => e && e.link && samePost(e.link, link) && Number.isFinite(Number(e.ageMinutes)));
  return hit ? Number(hit.ageMinutes) : null;
}
function videoVerificationCandidates({scan={},job,page,beforeLinks=[],maxAgeMinutes=15,requireCaptionless=false}) {
  if(scan.pendingApproval)return [];
  const capLimit = Number.isFinite(Number(maxAgeMinutes)) ? Number(maxAgeMinutes) : 15;
  const result=[];
  for(const a of scan.articles||[]){
    if(!pageAuthorMatches(a,page))continue;
    if(requireCaptionless && comparableCaption(a.body || '').length >= 25)continue;
    const hasVideo=Boolean(a.hasVideo||(a.links||[]).some(l=>/\/(?:videos?|watch|reels?)(?:[/?]|$)/i.test(String(l||''))));
    if(!hasVideo)continue;
    for(const link of a.postLinks??[]){
      if(postIdentity(link)?.type!=='post'||!targetMatches(link,job,page)||beforeLinks.some(x=>samePost(link,x)))continue;
      const age = articleLinkAgeMinutes(a, link);
      if (age !== null) {
        if (age > capLimit) continue;
      } else if (!(a.recentPostLinks||[]).some(x=>samePost(link,x))) {
        continue;
      }
      const normalized=reviewPostLink(link);
      if(normalized&&!result.some(x=>samePost(x.link,link)))result.push({link:normalized,hasVideo:true,ageMinutes:age});
    }
  }
  return result;
}
function scanEvidenceSummary({scan={},job,page,caption,beforeLinks=[]}){
  const articles=scan.articles||[],body=comparableCaption(caption);
  return {articleCount:articles.length,hasFeed:!!scan.hasFeed,alertCount:scan.alertCount??null,successNotice:!!scan.successNotice,pendingApproval:!!scan.pendingApproval,videoProcessing:!!scan.videoProcessing,
    currentRoute:linkKind(scan.currentURL,job,page),canonicalRoute:linkKind(scan.canonical,job,page),baselineLinkCount:beforeLinks.length,
    articleDetails:articles.slice(0,12).map((a,index)=>{
      const authors=a.authorLinks||[],headers=a.postLinks??a.links??[],links=a.links||[], authorMatched=pageAuthorMatches(a,page),captionMatched=!!body&&captionsMatchForPublished(a.body,caption);
      const targetHeaders=headers.filter(x=>targetMatches(x,job,page));
      const newTargetHeaders=targetHeaders.filter(x=>!beforeLinks.some(y=>samePost(x,y)));
      const rejection=[];if(!authorMatched)rejection.push(authors.length?'author-different':'author-link-not-found');
      if(!body)rejection.push('media-only-no-caption-proof');else if(!captionMatched)rejection.push('caption-different-or-not-found');
      if(!headers.length)rejection.push('no-header-permalink');else if(!targetHeaders.length)rejection.push('header-not-target');else if(!newTargetHeaders.length)rejection.push('already-present-before-submit');
      return {index:a.index??index,authorMatched,captionMatched,bodyLength:comparableCaption(a.body).length,imageCount:(a.images||[]).length,authorKinds:countKinds(authors,job,page),authorRoutes:authors.slice(0,6).map(authorRoute),newTargetRoutes:newTargetHeaders.slice(0,6).map(diagnosticRoute),headerKinds:countKinds(headers,job,page),allLinkKinds:countKinds(links,job,page),newTargetHeaders:newTargetHeaders.length,layout:a.layout||null,rejection};
    })};
}
function publishedEvidence({beforeLinks, after, job, page, caption, confirmationLinks = [], maxAgeMinutes = null}) {
  const before=beforeLinks||[], body=comparableCaption(caption),articles=after.articles||[];
  const ageCap = maxAgeMinutes !== null && maxAgeMinutes !== undefined && Number.isFinite(Number(maxAgeMinutes)) ? Number(maxAgeMinutes) : null;
  const counts={articles:articles.length,confirmationLinks:confirmationLinks.length,captionPresent:!!body,matchingAuthor:0,matchingCaption:0,matchingAuthorAndCaption:0,headerLinks:0,targetLinks:0,oldLinks:0,staleLinks:0,uniqueCandidates:0,pendingApproval:!!after.pendingApproval,videoProcessing:!!after.videoProcessing,baselineLinks:before.length,unscopedTargetLinks:0,mediaArticles:0,successNotice:!!after.successNotice};
  const unique=links=>links.filter((link,i)=>!links.slice(0,i).some(x=>samePost(x,link)));
  const isTarget=link=>targetMatches(link,job,page), isOld=link=>before.some(old=>samePost(old,link));
  const fresh=link=>isTarget(link)&&!isOld(link);
  counts.confirmationTargetLinks=confirmationLinks.filter(isTarget).length;
  counts.confirmationOldLinks=confirmationLinks.filter(x=>isTarget(x)&&isOld(x)).length;
  const confirmed=unique(confirmationLinks.filter(fresh)), candidates=[];
  // Count all target header links, not only caption-matched links: the old
  // counter hid useful evidence in media-only posts. Evidence remains strict.
  for(const a of articles){
    const author=pageAuthorMatches(a,page);
    const text=!!body && captionsMatchForPublished(a.body,caption);
    if(author)counts.matchingAuthor++;if(text)counts.matchingCaption++;if(author&&text)counts.matchingAuthorAndCaption++;
    if((a.images||[]).length)counts.mediaArticles++;
    const links=a.postLinks??a.links??[];counts.headerLinks+=links.length;
    counts.unscopedTargetLinks+=(a.links||[]).filter(isTarget).length;
    for(const link of links){
      if(isTarget(link)){counts.targetLinks++;if(isOld(link))counts.oldLinks++;}
      if(author&&text&&fresh(link)){
        const age = articleLinkAgeMinutes(a, link);
        if (ageCap !== null && age !== null && age > ageCap) { counts.staleLinks++; continue; }
        candidates.push(link);
      }
    }
  }
  const matches=unique(candidates);counts.uniqueCandidates=matches.length;
  const result=(link,method)=>({link,method,counts});
  if(after.pendingApproval)return result('','pending-approval');
  if(confirmed.length===1)return result(confirmed[0],'success-notification');
  // Direct detail navigation is acceptable only with independent explicit
  // publication confirmation AND matching canonical post URL, never a feed
  // URL or an arbitrary photo link. Reject conflicting confirmation links.
  const direct=after.currentURL, canonical=after.canonical;
  if(!confirmed.length&&after.successNotice&&postIdentity(direct)?.type==='post'&&fresh(direct)&&samePost(direct,canonical)&&!after.hasFeed&&articles.length===1&&pageAuthorMatches(articles[0],page))return result(direct,'success-notice-and-canonical-detail');
  if(matches.length===1)return result(matches[0],'author-exact-caption-new-header-link');
  const reason=!body?'media-only-no-confirmed-link':matches.length>1||confirmed.length>1?'ambiguous-links':!counts.articles?'no-visible-articles':!counts.matchingAuthor?'author-not-matched':!counts.matchingAuthorAndCaption?'caption-not-matched':!counts.headerLinks?'no-header-permalink':'no-new-target-permalink';
  return result('',reason);
}
// Merge two feed scans (e.g. before/after scrolling the pre-submit baseline
// or a recheck): union of articles, deduped by first header permalink, with
// the later scan's page metadata winning. Same-post duplicates in different
// formats survive as separate articles; link lists are deduped by callers.
function mergeArticleScans(earlier, later) {
  const seen = new Set(), articles = [];
  for (const a of [...(later?.articles || []), ...(earlier?.articles || [])]) {
    const key = (a.postLinks || a.links || [])[0] || '';
    if (!key || seen.has(key)) continue;
    seen.add(key); articles.push(a);
  }
  return {...(earlier || {}), ...(later || {}), articles};
}
function findPublishedLink(args) {return publishedEvidence(args).link;}

module.exports = {diagnosticRoute, collectionScanSummary, SELECTORS, CREATE_ENTRY_TEXT, matchCreateEntryText, scanCreateEntry, officialFacebookURL, postIdentity, samePost, parseCount, extractMetrics, articleScan, chooseArticle, validThumbnail, selectThumbnail, facebookProfileId, composerIdentity, targetMatches, inferGroupSlugFromScan, groupKnownOwners, groupSlugFromURL, findPublishedLink, publishedEvidence, cleanPublishedLink, scanEvidenceSummary,pendingPostCandidates,mediaVerificationCandidates,videoVerificationCandidates,mergeArticleScans,VIDEO_PROCESSING_NOTICE_RE,parseRelativeAgeMinutes,isPostFreshForSubmit,articleLinkAgeMinutes};
