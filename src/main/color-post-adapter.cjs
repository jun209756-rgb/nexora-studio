'use strict';
// V8.1.10 B3: 彩色背景直接适配模块 —— 复现插件发布路径, 主发布路径。
//
// 定案 (2026-11-29 用户追加决定性要求, 推翻 B 路“只走人工辅助”
// 的旧定案; 人工辅助退为降级 fallback, 见 color-bg-publish.cjs):
//   “令牌、改请求头、调没公开接口的那三样, 我就要你用。”
//   本模块完整复现插件 background.js + inject.js 的发布数据流,
//   只是不再经过插件网站与扩展加载。
//
// 插件源码核对 (只读, 未复制代码; 版本 2.0.2, 目录
// /tmp/ext-plugin/Extensions/ijmlipdibfcfpcnkkkfgkjmajdilgpja/2.0.2_0/):
//   background.js getToken (约 22-42 行):
//     GET https://www.facebook.com/ajax/dtsg/?__a=true, 去掉
//     'for (;;);' 前缀后取 payload.token; 1 小时内 (3600000ms)
//     不重复取。插件把令牌存扩展本地存储; 本模块只存
//     内存 Map, 见下。
//   background.js uploadImage (约 99-113 行):
//     POST https://www.facebook.com/life_event/composer/upload/
//     ?av=<myID>&__user=<myID>&__a=1&fb_dtsg=<令牌> (四个参数在
//     查询串里, 不在表单体里 —— 与任务书“表单字段”的写法不同,
//     以插件源码为准); 表单体 FormData: file (原始图片 Blob) +
//     upload_id (uuid); 返回体去前缀后取 payload.photoID。
//   background.js postGroup / postTimeline (约 133-158 行):
//     POST https://www.facebook.com/api/graphql/, 表单体
//     fb_dtsg=<令牌>、fb_api_req_friendly_name=ComposerStoryCreateMutation、
//     variables=<JSON>、doc_id=9132198736792632; 成功响应取
//     json.data.story_create.story.url (postGroup 先取首行再解析)。
//   inject.js groupPost (约 199-342 行) / timelinePost (约 344-452 行):
//     variables.input 结构见 buildComposerVariables, 与插件逐字
//     一致: message.text (正文原样) + text_format_preset_id
//     (背景样式 ID) + attachments=[{photo:{id: photoID}}] 三个
//     独立部分; 小组 audience.to_id=groupId, 时间线
//     audience.privacy.base_state='EVERYONE'。
//   rules.json: declarativeNetRequest 把发往 facebook.com 的请求
//     Origin 头改写为 https://www.facebook.com; 本模块在每次
//     请求级 headers 里带 Origin, 只作用于本次发往 facebook.com
//     的三次请求, 不改浏览器全局头。
//   manifest.json: host_permissions 仅 facebook.com 与插件网站;
//   插件自己的 scheduledTasks 队列不用: 调度归属不变, Muse
//   现有调度器是唯一主调度, 到时间触发适配器执行一次立即发布;
//   多条之间的 45-60 秒随机等待精神由 Muse 现有同专页间隔规则
//   承接 (intervalBaseAt 起算, 见汇报), 本模块不另起一套等待。
//
// 令牌安全 (写死在本模块, 不要绕过):
//   - 只存内存: 模块级 Map (tokenCache), key 为账号键, value
//     {token, fetchedAt}; 缓存不超过 1 小时, 过期重取。
//   - 绝不写入文件、日志、数据库, 绝不发给任何第三方, 只用于
//     当次发布 (取令牌 → 传图片 → 发帖三次请求)。
//   - 日志只写“已取得/未取得”, 不写令牌值; formatAdapterLog /
//     redactToken 会把任何形似令牌的值抹掉后再记日志。
//   - 进程退出即消失; 切换账号 / 登出时调 clearTokenCache()。
//
// 失败处理 (写死在本模块, 不要绕过):
//   - 任何一步失败 (4xx / 限流 / 账号受限 / 接口编号失效 /
//     读不到链接 / 响应报错) 立即停下, 返回 needsManual,
//     任务进 needs_review / 人工状态, 写清原始错误与任务编号。
//   - 绝不重试刷请求、绝不绕过账号锁定、绝不编造链接、绝不
//     重发、绝不退回拼接图 (合成图)。链接校验复用
//     color-bg-publish.cjs 的 validatePublishedLink /
//     buildLinkBackfill, 不另写一套。
//   - V8.1.11: 每次失败都带 submitted 三态 ('no' 确认未提交 /
//     'unknown' 结果无法确认 / 'yes' 已提交并取到链接), 调用方
//     据此写任务状态; 传图失败一律是 'no' (GraphQL 根本没调),
//     绝不能写成“已提交但链接未确认”。传图失败时错误里附带
//     HTTP 状态与响应形态摘要 (describeUploadResponse), 不再
//     只写一句“传图响应里没有 photoID”。
//   - 接口编号与接口地址集中在模块顶部常量, 以后只改一处。
//
// 本模块分两层, 便于单测:
//   纯逻辑层 (不碰浏览器、不读文件、不发请求): 解析 / 组装 /
//     分类 / 缓存 / 脱敏, 全部可直接单测。
//   会话接入层 (薄): fetchDtsgToken / uploadPhoto /
//     publishColorPost, 只接受一个 Playwright APIRequestContext
//     风格的 request 对象 ({get, post}, 返回 {status(), text(),
//     json()}), 由集成方 (browser.cjs, 见汇报补丁) 传入当前
//     账号已登录上下文的 request。不要在这里自己启动浏览器。

const {validatePublishedLink, extractPostIdFromLink, validBgId} = require('./color-bg-publish.cjs');

// ---- 顶部常量: 接口编号与地址只改一处 ----
const COLOR_POST_ADAPTER_METHOD = 'color-post-adapter';
const ME_URL = 'https://www.facebook.com/me';
const DTSG_URL = 'https://www.facebook.com/ajax/dtsg/?__a=true';
const UPLOAD_URL = 'https://www.facebook.com/life_event/composer/upload/';
const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';
const COMPOSER_DOC_ID = '9132198736792632';
const COMPOSER_FRIENDLY_NAME = 'ComposerStoryCreateMutation';
const ORIGIN_HEADER = 'https://www.facebook.com';
const TOKEN_TTL_MS = 3600000; // 1 小时, 与插件 getToken 一致
const TOKEN_CACHE_MAX_ENTRIES = 50;

// 风险说明 (界面能力说明 / 升级文档 / 任务日志共用同一句):
// 这是插件一直在用的内部接口路径, Facebook 可能随时改接口编号、
// 限流或限制账号; 适配器遇到 4xx / 限流 / 账号受限 / 接口编号失效
// 等错误时立即停下、任务进人工状态, 绝不重试刷请求。
const ADAPTER_RISK_NOTICE = '直接适配走的是插件一直在用的内部接口路径：Facebook 可能随时改接口编号、限流或限制账号；遇到 4xx、限流、账号受限或接口编号失效时立即停下、任务进人工状态，绝不重试刷请求、绝不绕过账号锁定。';

const ADAPTER_STAGES = ['validate-input', 'fetch-token', 'upload-photos', 'post-graphql', 'verify-link'];

// V8.1.11: 传图文件本地校验口径 (发任何请求之前, 见 validateImageFile)。
// 只认 Facebook 编辑器/上传接口接受的图片格式; 超大文件 (100MB)
// 不是真实素材, 直接拦截而不是等上传超时。100MB 是本地荒谬值
// 守卫, 不是 Facebook 的官方上限, 不作官方限制声称。
const ALLOWED_UPLOAD_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const ADAPTER_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
// V8.1.11: 每次网络请求的显式超时 (毫秒)。Playwright
// APIRequestContext 默认也有超时, 这里写死显式值, 保证令牌/传图/
// 发帖任一步都不会无限等下去; 超时按该阶段失败处理 (传图与令牌
// 阶段 submitted='no', 发帖阶段 submitted='unknown', 见 publishColorPost)。
const DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS = 30000;

function text(value) { return value == null ? '' : String(value); }
function digits(value) { return /^\d{5,30}$/.test(String(value || '').trim()); }

// 与插件 inject.js 的 uuid() 同构 (xxxxxxxx-xxxx-4xxx-yxxx-…),
// 用 crypto 随机源; 集成方可注入 uuidFn 做确定性测试。
function newUuid() {
  const crypto = require('node:crypto');
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// V8.1.11: 传图响应的脱敏形态摘要 (不只写“没有 photoID”)。
// 只记结构, 不记正文原文: HTTP 状态、内容类型、响应体长度、
// 顶层键名、payload 下的键名, 以及脱敏截断后的正文前 300 字符
// (redactToken 已抹掉任何令牌形字符串)。调用方把摘要写进任务
// 错误与日志, 排查时能区分“接口换了返回结构 / 返回了错误页 /
// 返回了空体 / 被限流”, 而不是只看到一句“没有 photoID”。
// parseUploadResponseText 本身不动 (V8.1.10 测试按深相等锁定)。
function describeUploadResponse({status = 0, contentType = '', raw = ''} = {}) {
  const body = String(raw || '');
  let topKeys = [], payloadKeys = [];
  try {
    const json = JSON.parse(stripAntiHijackPrefix(body));
    if (json && typeof json === 'object') {
      topKeys = Object.keys(json).slice(0, 12);
      if (json.payload && typeof json.payload === 'object') payloadKeys = Object.keys(json.payload).slice(0, 12);
    }
  } catch {}
  return {
    status: Number(status) || 0,
    contentType: String(contentType || ''),
    bodyLength: body.length,
    topKeys,
    payloadKeys,
    bodyPreview: redactToken(body).slice(0, 300),
  };
}
function summarizeResponseShape(shape = {}) {
  const status = Number(shape.status) || 0;
  const type = String(shape.contentType || '未知内容类型');
  const top = (shape.topKeys || []).join('/') || '无';
  const payload = (shape.payloadKeys || []).join('/') || '无';
  return `HTTP ${status}，内容类型 ${type}，响应体键：${top}，payload 键：${payload}`;
}

// V8.1.11: 上传前的文件校验 (纯函数, 发任何请求之前)。
// file: {buffer, filename, mimeType}。buffer 必须非空、文件名非空、
// 大小不超过本地守卫、mimeType 在允许列表里 (调用方用 sniffImageMime
// 从文件头算出, 不轻信扩展名)。任一项不过即返回失败原因, 绝不等
// 上传接口报错才发现文件有问题。
function validateImageFile({buffer = null, filename = '', mimeType = ''} = {}) {
  const name = String(filename || '').trim();
  if (!name) return {ok: false, sizeBytes: 0, mimeType: '', error: '图片文件名为空，无法上传。'};
  const bytes = buffer && typeof buffer.length === 'number' ? buffer.length : 0;
  if (!buffer || bytes <= 0) return {ok: false, sizeBytes: 0, mimeType: String(mimeType || ''), error: `图片文件为空或不可读（${name}），上传前已拦截，未提交。`};
  if (bytes > ADAPTER_UPLOAD_MAX_BYTES) return {ok: false, sizeBytes: bytes, mimeType: String(mimeType || ''), error: `图片文件过大（${(bytes / 1024 / 1024).toFixed(1)}MB，超过本地 100MB 守卫），上传前已拦截，未提交。`};
  const mime = String(mimeType || '').trim().toLowerCase();
  if (mime && !ALLOWED_UPLOAD_MIMES.includes(mime)) return {ok: false, sizeBytes: bytes, mimeType: mime, error: `图片格式不受支持（${mime}）：只接受 PNG / JPEG / WebP / GIF，上传前已拦截，未提交。`};
  return {ok: true, sizeBytes: bytes, mimeType: mime, error: ''};
}

// ---- 纯逻辑: 解析 ----

// 去掉 Facebook 的 'for (;;);' 防劫持前缀再解析。
function stripAntiHijackPrefix(raw) {
  return String(raw || '').replace(/^for \(;;\);/, '').trim();
}

function parseDtsgResponseText(raw) {
  let json;
  try { json = JSON.parse(stripAntiHijackPrefix(raw)); }
  catch { return {ok: false, token: '', error: '取令牌响应不是合法 JSON。'}; }
  const token = json && json.payload && typeof json.payload.token === 'string' ? json.payload.token : '';
  if (!token) return {ok: false, token: '', error: '取令牌响应里没有 token。'};
  return {ok: true, token, error: ''};
}

function parseActorIdFromMeHtml(raw) {
  const s = String(raw || '');
  const patterns = [
    /"actorId":"(\d{5,30})"/,
    /"ACTOR_ID":"(\d{5,30})"/,
    /"USER_ID":"(\d{5,30})"/,
    /"ACCOUNT_ID":"(\d{5,30})"/,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && m[1] && m[1] !== '0') return m[1];
  }
  return '';
}

function parseUploadResponseText(raw) {
  let json;
  try { json = JSON.parse(stripAntiHijackPrefix(raw)); }
  catch { return {ok: false, photoId: '', error: '传图响应不是合法 JSON。'}; }
  const payload = json && json.payload && typeof json.payload === 'object' ? json.payload : null;
  const rawPhotoId = payload ? (payload.photoID ?? payload.fbid ?? payload.photo_id ?? payload.id ?? null) : null;
  const photoId = rawPhotoId != null && String(rawPhotoId).trim() ? String(rawPhotoId).trim() : '';
  if (!photoId) return {ok: false, photoId: '', error: '传图响应里没有 photoID。'};
  return {ok: true, photoId, error: ''};
}

// postGroup 常返回多行 NDJSON (首行或后续行里含 data.story_create, 且
// Facebook 新版 GraphQL 可能在同一响应里附带非致命的 Relay 变量错误
// missing_required_variable_value / field_exception, 但帖文已实际发出)。
// 按行逐段解析, 只要任一段拿到有效的 story_create 链接/待审核状态即判成功。
function parseStoryCreateResponseText(raw, ctx = {}) {
  const cleaned = stripAntiHijackPrefix(raw);
  const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
  const candidates = lines.length > 1 ? [cleaned, ...lines] : [cleaned];
  let lastError = '', firstFailure = null;
  for (const candidate of candidates) {
    try {
      const json = JSON.parse(candidate);
      const parsed = parseStoryCreatePayload(json, ctx);
      if (parsed.ok) return parsed;
      if (!firstFailure) firstFailure = parsed;
    } catch (error) { lastError = String(error && error.message || error); }
  }
  if (firstFailure) return firstFailure;
  return {ok: false, url: '', postId: '', error: '发帖响应不是合法 JSON。' + (lastError ? ' (' + lastError.slice(0, 120) + ')' : '')};
}

function parseStoryCreatePayload(json, {targetKind = '', groupId = '', jobId = ''} = {}) {
  if (!json || typeof json !== 'object') return {ok: false, url: '', postId: '', error: '发帖响应为空。'};
  const messages = Array.isArray(json.errors) && json.errors.length
    ? json.errors.map(e => String((e && e.message) || e || '')).filter(Boolean).slice(0, 3)
    : [];
  const sc = json.data && json.data.story_create && typeof json.data.story_create === 'object' ? json.data.story_create : null;
  const story = sc && sc.story && typeof sc.story === 'object' ? sc.story : null;
  let url = '';
  const rawUrl = (story && (story.url || story.wwwURL || story.permalink_url || (story.feedback && story.feedback.url))) || (sc && sc.url) || '';
  if (typeof rawUrl === 'string' && rawUrl.trim()) url = rawUrl.trim();
  const rawPostId = (story && (story.post_id || story.id)) || (sc && (sc.post_id || sc.story_id)) || '';
  let postId = rawPostId ? String(rawPostId).trim() : (url ? extractPostIdFromLink(url) : '');
  const cleanGroup = String(groupId || '').trim();
  if (!url && postId && /^\d+$/.test(postId) && targetKind === 'group' && cleanGroup) {
    url = 'https://www.facebook.com/groups/' + encodeURIComponent(cleanGroup) + '/posts/' + encodeURIComponent(postId) + '/';
  }
  if (url) {
    if (!postId) postId = extractPostIdFromLink(url);
    return {ok: true, url, postId, warnings: messages, error: ''};
  }
  // 小组开启“待管理员批准”时，story_create 可能已创建待审记录但暂不返回公开 story.url。
  const hasCreatedObj = Boolean(sc && (story || postId || sc.pending_post || sc.group_pending_post || Object.values(sc).some(v => v != null && v !== false)));
  const onlyNonFatalFragmentErrors = !messages.length || messages.every(m => /missing_required_variable_value|field_exception/i.test(m));
  if (hasCreatedObj && targetKind === 'group' && cleanGroup && onlyNonFatalFragmentErrors) {
    const suffix = jobId ? '#pending_' + encodeURIComponent(String(jobId)) : '';
    return {
      ok: true,
      url: 'https://www.facebook.com/groups/' + encodeURIComponent(cleanGroup) + '/my_pending_content' + suffix,
      postId: postId || '',
      pendingApproval: true,
      warnings: messages,
      error: '',
    };
  }
  if (messages.length) {
    return {ok: false, url: '', postId: '', error: '发帖接口返回错误：' + (messages.join('；') || '未知错误') + '。', graphqlErrors: messages};
  }
  return {ok: false, url: '', postId: '', error: '发帖响应里没有帖文链接 (story.url)。'};
}

// ---- 纯逻辑: 组装 (与插件 inject.js 逐字一致) ----

const RELAY_PV_FIELDS = {
  __relay_internal__pv__CometUFIShareActionMigrationrelayprovider: false,
  __relay_internal__pv__IncludeCommentWithAttachmentrelayprovider: true,
  __relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider: false,
  __relay_internal__pv__CometImmersivePhotoCanUserDisable3DMotionrelayprovider: false,
  __relay_internal__pv__IsWorkUserrelayprovider: false,
  __relay_internal__pv__IsMergQAPollsrelayprovider: false,
  __relay_internal__pv__StoriesArmadilloReplyEnabledrelayprovider: true,
  __relay_internal__pv__EventCometCardImage_prefetchEventImagerelayprovider: false,
};

// text 逐字保留: 不 trim、不改标点、不拼接 promo (promo 由调用方
// 在任务正文里已决定, 这里只原样转发)。bgId 全字符串。
// targetKind: 'page' (时间线) 或 'group' (小组)。
// photoIds: 逐张传图得到的 photoID 数组, 为空时不写 attachments
// 字段 (与插件一致: 无图时不附加)。
function buildComposerVariables({text: caption = '', bgId = '', actorId = '', targetKind = 'page', groupId = '', photoIds = [], sessionId = ''} = {}) {
  const kind = targetKind === 'group' ? 'group' : 'page';
  const input = {
    composer_entry_point: 'inline_composer',
    composer_source_surface: kind === 'group' ? 'group' : 'timeline',
    ...(kind === 'group' ? {composer_type: 'group'} : {}),
    logging: {composer_session_id: sessionId || newUuid()},
    source: 'WWW',
    message: {text: text(caption)},
    inline_activities: [],
    explicit_place_id: '0',
    text_format_preset_id: String(bgId || '').trim(),
    event_share_metadata: {},
    audience: kind === 'group'
      ? {to_id: String(groupId || '').trim()}
      : {privacy: {allow: [], base_state: 'EVERYONE', deny: [], tag_expansion_state: 'UNSPECIFIED'}},
    actor_id: String(actorId || '').trim(),
    client_mutation_id: '2',
  };
  const photos = [...new Set((Array.isArray(photoIds) ? photoIds : []).map(v => text(v)).filter(Boolean))];
  if (photos.length) input.attachments = photos.map(id => ({photo: {id}}));
  return {
    input,
    feedbackSource: 0,
    scale: 2,
    privacySelectorRenderLocation: 'COMET_STREAM',
    checkPhotosToReelsUpsellEligibility: false,
    useDefaultActor: false,
    isFeed: false,
    isFundraiser: false,
    isFunFactPost: false,
    isEvent: false,
    isSocialLearning: false,
    isPageNewsFeed: false,
    isProfileReviews: false,
    isWorkSharedDraft: false,
    canUserManageOffers: false,
    ...RELAY_PV_FIELDS,
  };
}

// GraphQL 表单字段 (Playwright multipart 键值, 与插件 FormData 同构)。
function buildGraphqlFields({token = '', variables = null} = {}) {
  return {
    fb_dtsg: text(token),
    fb_api_req_friendly_name: COMPOSER_FRIENDLY_NAME,
    variables: JSON.stringify(variables),
    doc_id: COMPOSER_DOC_ID,
  };
}

// 传图地址: av / __user / __a / fb_dtsg 在查询串里 (插件原样)。
function buildUploadUrl({actorId = '', token = ''} = {}) {
  const params = new URLSearchParams({
    av: String(actorId || '').trim(),
    __user: String(actorId || '').trim(),
    __a: '1',
    fb_dtsg: text(token),
  });
  return UPLOAD_URL + '?' + params.toString();
}

// 每次请求都带的请求头: 只改本次发往 facebook.com 的请求。
function adapterRequestHeaders() {
  return {Origin: ORIGIN_HEADER};
}

// ---- 纯逻辑: 令牌内存缓存 (只存内存, 绝不落盘) ----

function createTokenCache({nowFn = Date.now} = {}) {
  const store = new Map();
  return {
    get(cacheKey) {
      const entry = store.get(String(cacheKey || ''));
      if (!entry) return '';
      if (nowFn() - entry.fetchedAt >= TOKEN_TTL_MS) { store.delete(String(cacheKey || '')); return ''; }
      return entry.token || '';
    },
    set(cacheKey, token) {
      if (store.size >= TOKEN_CACHE_MAX_ENTRIES) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      store.set(String(cacheKey || ''), {token: text(token), fetchedAt: nowFn()});
    },
    clear(cacheKey) {
      if (cacheKey == null || cacheKey === '') store.clear();
      else store.delete(String(cacheKey));
    },
    size() { return store.size; },
  };
}
const defaultTokenCache = createTokenCache();
function getCachedToken(cacheKey, cache = defaultTokenCache) { return cache.get(cacheKey); }
function setCachedToken(cacheKey, token, cache = defaultTokenCache) { cache.set(cacheKey, token); }
function clearTokenCache(cacheKey, cache = defaultTokenCache) { cache.clear(cacheKey); }

// ---- 纯逻辑: 错误分类与日志脱敏 ----

// 所有失败一律 retryable:false: 立即停下进人工, 绝不重试刷请求。
function classifyAdapterError({stage = '', status = 0, bodyText = '', error = ''} = {}) {
  const body = text(bodyText) + ' ' + text(error);
  const lower = body.toLowerCase();
  const httpStatus = Number(status) || 0;
  const fail = (kind, message) => ({kind, retryable: false, needsManual: true, message});
  if (httpStatus === 429 || /rate limit|rate_limit|too many requests|throttl/i.test(body)) {
    return fail('rate-limited', 'Facebook 限流 (429 / rate limit)：已立即停下，未重试；任务进人工状态，请稍后再人工核对。');
  }
  if (/doc_id|persisted query|unknown.*document|document.*unknown/i.test(body)) {
    return fail('doc-id-invalid', '接口编号可能已失效 (doc_id 相关错误)：已立即停下，未重试；任务进人工状态，请等适配器更新接口编号。');
  }
  if (httpStatus === 401 || httpStatus === 403 || /checkpoint|temporarily blocked|account.*restrict|login required|session expired/i.test(body)) {
    return fail('account-restricted', '账号可能受限或登录已失效 (' + (httpStatus || '无状态码') + ')：已立即停下，未重试、未绕过；任务进人工状态，请人工检查账号。');
  }
  if (stage === 'fetch-token') return fail('token-fetch-failed', '取会话令牌失败' + (httpStatus ? ' (HTTP ' + httpStatus + ')' : '') + '：已停下，未重试；任务进人工状态。');
  if (stage === 'upload-photos') return fail('upload-failed', '传图失败' + (httpStatus ? ' (HTTP ' + httpStatus + ')' : '') + '：已停下，未重试；任务进人工状态。');
  if (stage === 'post-graphql') return fail('graphql-error', '发帖接口返回错误' + (httpStatus ? ' (HTTP ' + httpStatus + ')' : '') + '：已停下，未重试；任务进人工状态。');
  if (stage === 'verify-link') return fail('no-story-url', '发帖响应里读不到真实帖文链接：已停下，未重发、未编造链接；任务进人工状态。');
  return fail('unknown', '直接适配失败 (' + (stage || '未知阶段') + ')' + (httpStatus ? ' (HTTP ' + httpStatus + ')' : '') + '：已停下，未重试；任务进人工状态。');
}

// 日志脱敏: 抹掉任何 fb_dtsg=… / token=… / 长令牌形字符串,
// 再记日志。日志里只应出现“已取得/未取得”, 不出现令牌值。
function redactToken(value) {
  let s = text(value);
  s = s.replace(/((?:fb_dtsg|token|access_token)["'=\s:]+)[^"'\s&,}]{8,}/gi, '$1[已脱敏]');
  s = s.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[已脱敏]');
  return s;
}

function formatAdapterLog({jobId = '', stage = '', ok = false, kind = '', detail = ''} = {}) {
  const line = '彩色背景直接适配 job=' + text(jobId) + ' stage=' + text(stage)
    + ' ok=' + (ok ? '已取得/成功' : '未取得/失败')
    + (kind ? ' kind=' + text(kind) : '')
    + (detail ? ' detail=' + text(detail).slice(0, 200) : '');
  return redactToken(line);
}

// ---- 纯逻辑: 输入校验 (发任何请求之前) ----

function validateAdapterInput({text: caption = '', bgId = '', actorId = '', targetKind = 'page', groupId = '', imageFiles = []} = {}) {
  if (!text(caption)) return {ok: false, error: '正文为空，无法发布彩色背景帖。'};
  if (!validBgId(bgId)) return {ok: false, error: '背景样式 ID 无效：应为 5–30 位数字，请在背景图库里重新选择。'};
  if (!/^\d+$/.test(String(actorId || '').trim())) return {ok: false, error: '发布身份 ID 无效：应为数字 ID（专页发布时用该专页的 acting ID）。'};
  if (targetKind === 'group' && !/^\d+$/.test(String(groupId || '').trim())) return {ok: false, error: '小组目标无效：小组发布需要数字小组 ID。'};
  if (!Array.isArray(imageFiles)) return {ok: false, error: '图片列表格式无效。'};
  for (const file of imageFiles) {
    if (!file || !file.buffer || !file.filename) return {ok: false, error: '图片文件不完整（需要原始图片文件与文件名）。'};
  }
  return {ok: true, error: ''};
}

// ---- 会话接入层 (薄): 只用传入的 request 发三次请求 ----

function responseStatus(res) {
  try { return typeof res.status === 'function' ? res.status() : res.status; }
  catch { return 0; }
}
async function responseText(res) {
  try { return String(await res.text()); } catch { return ''; }
}

// 与插件 background.js userID() 一致: GET https://www.facebook.com/me
// 取当前活跃会话的 actorId（专页身份下返回专页实际 actingId，避免传图接口因
// 传旧 canonical pageId 返回空 payload 无 photoID）。失败安全回退，不抛错。
async function fetchLiveActorId(request, {fallbackActorId = '', requestTimeoutMs = DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS} = {}) {
  const fallback = String(fallbackActorId || '').trim();
  if (!request || typeof request.get !== 'function') return {ok: Boolean(fallback), actorId: fallback, source: fallback ? 'fallback' : ''};
  try {
    const res = await request.get(ME_URL, {headers: adapterRequestHeaders(), timeout: requestTimeoutMs});
    const status = responseStatus(res);
    if (status >= 200 && status < 300) {
      const html = await responseText(res);
      const parsed = parseActorIdFromMeHtml(html);
      if (parsed) return {ok: true, actorId: parsed, source: 'me-html'};
    }
  } catch {}
  return {ok: Boolean(fallback), actorId: fallback, source: fallback ? 'fallback' : ''};
}

// 从当前账号已登录的浏览器会话里取令牌。request 必须是该账号
// Playwright 上下文的 request (自带登录态 cookie); 本函数不
// 自己登录、不读浏览器外任何凭证。
async function fetchDtsgToken(request, {cacheKey = '', tokenCache = defaultTokenCache, requestTimeoutMs = DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS, readDomToken = null} = {}) {
  const cached = tokenCache.get(cacheKey);
  if (cached) return {ok: true, token: cached, fromCache: true, error: ''};
  let res;
  try {
    res = await request.get(DTSG_URL, {headers: adapterRequestHeaders(), timeout: requestTimeoutMs});
  } catch (error) {
    if (typeof readDomToken === 'function') {
      try {
        const domTok = String(await readDomToken() || '').trim();
        if (domTok) { tokenCache.set(cacheKey, domTok); return {ok: true, token: domTok, fromCache: false, source: 'page-dom', error: ''}; }
      } catch {}
    }
    return {ok: false, token: '', fromCache: false, error: '取令牌请求失败：' + redactToken(String(error && error.message || error)).slice(0, 200)};
  }
  const status = responseStatus(res);
  const raw = await responseText(res);
  if (status < 200 || status >= 300) {
    if (typeof readDomToken === 'function') {
      try {
        const domTok = String(await readDomToken() || '').trim();
        if (domTok) { tokenCache.set(cacheKey, domTok); return {ok: true, token: domTok, fromCache: false, source: 'page-dom', error: ''}; }
      } catch {}
    }
    const classified = classifyAdapterError({stage: 'fetch-token', status, bodyText: raw});
    return {ok: false, token: '', fromCache: false, error: classified.message, kind: classified.kind};
  }
  const parsed = parseDtsgResponseText(raw);
  if (!parsed.ok) {
    if (typeof readDomToken === 'function') {
      try {
        const domTok = String(await readDomToken() || '').trim();
        if (domTok) { tokenCache.set(cacheKey, domTok); return {ok: true, token: domTok, fromCache: false, source: 'page-dom', error: ''}; }
      } catch {}
    }
    return {ok: false, token: '', fromCache: false, error: parsed.error, kind: 'token-fetch-failed'};
  }
  tokenCache.set(cacheKey, parsed.token);
  return {ok: true, token: parsed.token, fromCache: false, error: ''};
}

// 逐张传原图, 返回 photoID 数组。file: {buffer, filename, mimeType}。
// V8.1.11: 失败时除错误原因外, 一并返回 HTTP 状态与响应形态摘要
// (status / responseShape), 调用方写进任务错误与日志, 不再只写
// 一句“传图响应里没有 photoID”。成功时同样返回 status 供核对。
async function uploadPhoto(request, {actorId = '', token = '', file = null, uploadId = '', requestTimeoutMs = DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS} = {}) {
  const url = buildUploadUrl({actorId, token});
  let res;
  try {
    res = await request.post(url, {
      headers: adapterRequestHeaders(),
      timeout: requestTimeoutMs,
      multipart: {
        file: {name: file.filename, mimeType: file.mimeType || 'image/jpeg', buffer: file.buffer},
        upload_id: uploadId || newUuid(),
      },
    });
  } catch (error) {
    return {ok: false, photoId: '', status: 0, responseShape: null, error: '传图请求失败：' + redactToken(String(error && error.message || error)).slice(0, 200)};
  }
  const status = responseStatus(res);
  const raw = await responseText(res);
  const contentType = responseContentType(res);
  const shape = describeUploadResponse({status, contentType, raw});
  if (status < 200 || status >= 300) {
    const classified = classifyAdapterError({stage: 'upload-photos', status, bodyText: raw});
    return {ok: false, photoId: '', status, responseShape: shape, error: classified.message + '（' + summarizeResponseShape(shape) + '）', kind: classified.kind};
  }
  const parsed = parseUploadResponseText(raw);
  if (!parsed.ok) return {ok: false, photoId: '', status, responseShape: shape, error: parsed.error + '（' + summarizeResponseShape(shape) + '）', kind: 'upload-failed'};
  return {ok: true, photoId: parsed.photoId, status, responseShape: shape, error: ''};
}

function responseContentType(res) {
  try {
    const headers = typeof res.headers === 'function' ? res.headers() : res.headers || {};
    if (!headers || typeof headers !== 'object') return '';
    for (const key of Object.keys(headers)) if (String(key).toLowerCase() === 'content-type') return String(headers[key] || '');
    return '';
  } catch { return ''; }
}

// 主入口: 一次立即发布 (调度器到时间触发一次)。
// request: 当前账号已登录的 Playwright 上下文 request。
// imageFiles: [{buffer, filename, mimeType}] 原图, 逐张传。
// pageId: 目标专页数字 ID (链接校验用); groupId: 小组数字 ID。
// validateLink: 默认复用 color-bg-publish.cjs 的校验, 可注入。
// requestTimeoutMs: 每次网络请求的显式超时 (默认 30 秒)。
// 成功返回 {ok:true, url, postId, photoIds, submitted:'yes'};
// 任何失败返回 {ok:false, stage, kind, error, needsManual:true,
//  jobStatus:'needs_review', retryable:false, submitted}。其中
// submitted 是提交状态三态, 调用方 (browser.cjs) 据此写任务状态,
// 绝不能把未提交写成已提交:
//   'no'      —— 确认尚未提交 (输入无效 / 取令牌失败 / 传图失败 /
//                 发帖接口明确拒绝): 任务记提交前失败 (failed),
//                 可重新安排, 绝不写 submitted-link-unconfirmed。
//   'unknown' —— 发帖请求已发出但结果无法确认 (请求异常中断 /
//                 响应读不到链接): 任务进 needs_review, 写入
//                 submissionAttemptedAt 防重发, 绝不自动重发。
//   'yes'     —— 发帖接口成功返回真实链接: 任务走发布完成尾巴。
async function publishColorPost({
  request = null,
  jobId = '',
  text: caption = '',
  bgId = '',
  actorId = '',
  pageId = '',
  allowedPageIds = [],
  targetKind = 'page',
  groupId = '',
  imageFiles = [],
  cacheKey = '',
  tokenCache = defaultTokenCache,
  uuidFn = newUuid,
  validateLink = validatePublishedLink,
  requestTimeoutMs = DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS,
  readDomToken = null,
} = {}) {
  const fail = (stage, error, kind, submitted = 'no', extra = {}) => ({
    ok: false, url: '', postId: '', photoIds: [],
    stage, kind: kind || 'unknown', error,
    needsManual: true, jobStatus: 'needs_review', retryable: false,
    submitted, ...extra,
  });
  if (!request || typeof request.get !== 'function' || typeof request.post !== 'function') {
    return fail('validate-input', '没有可用的已登录浏览器会话请求对象，无法发布。', 'no-session', 'no');
  }
  const input = validateAdapterInput({text: caption, bgId, actorId, targetKind, groupId, imageFiles});
  if (!input.ok) return fail('validate-input', input.error, 'invalid-input', 'no');
  // V8.1.11: 图片文件在发任何请求之前先校验 (空文件/不可读/格式
  // 不合规/超大都在这里拦截, 不等上传接口报错)。
  for (const file of imageFiles) {
    const checked = validateImageFile(file || {});
    if (!checked.ok) return fail('validate-input', checked.error, 'invalid-image-file', 'no', {fileName: String(file?.filename || ''), fileSizeBytes: checked.sizeBytes});
  }
  const kind = targetKind === 'group' ? 'group' : 'page';

  const tokenResult = await fetchDtsgToken(request, {cacheKey, tokenCache, requestTimeoutMs, readDomToken});
  if (!tokenResult.ok) {
    const classified = classifyAdapterError({stage: 'fetch-token', error: tokenResult.error});
    return fail('fetch-token', tokenResult.error, tokenResult.kind || classified.kind, 'no');
  }
  const token = tokenResult.token;

  const photoIds = [];
  for (const file of imageFiles) {
    const uploaded = await uploadPhoto(request, {actorId, token, file, uploadId: uuidFn(), requestTimeoutMs});
    if (!uploaded.ok) {
      const classified = classifyAdapterError({stage: 'upload-photos', error: uploaded.error});
      return fail('upload-photos', uploaded.error, uploaded.kind || classified.kind, 'no', {uploadStatus: uploaded.status || 0, uploadResponseShape: uploaded.responseShape || null});
    }
    photoIds.push(uploaded.photoId);
  }

  const variables = buildComposerVariables({
    text: caption, bgId, actorId, targetKind: kind, groupId,
    photoIds, sessionId: uuidFn(),
  });
  let res;
  try {
    res = await request.post(GRAPHQL_URL, {
      headers: adapterRequestHeaders(),
      timeout: requestTimeoutMs,
      multipart: buildGraphqlFields({token, variables}),
    });
  } catch (error) {
    // 发帖请求本身异常中断: 请求可能已发出、结果无法确认。
    const errMsg = redactToken(String(error && error.message || error));
    const classified = classifyAdapterError({stage: 'post-graphql', error: errMsg});
    return fail('post-graphql', '发帖请求异常中断，结果无法确认（请求可能已发出）：' + errMsg.slice(0, 200), classified.kind, 'unknown');
  }
  const status = responseStatus(res);
  const raw = await responseText(res);
  if (status < 200 || status >= 300) {
    const classified = classifyAdapterError({stage: 'post-graphql', status, bodyText: raw});
    // V8.1.23: 5xx / 网关超时时请求已发出，Facebook 可能已经建帖 —— 记为“无法确认”，绝不当成未提交（避免重发）。
    const definitelyRejected = status >= 400 && status < 500;
    return fail('post-graphql', classified.message + '（原始状态 HTTP ' + status + '）', classified.kind, definitelyRejected ? 'no' : 'unknown', {graphqlStatus: status});
  }
  const parsed = parseStoryCreateResponseText(raw, {targetKind: kind, groupId, jobId});
  if (!parsed.ok) {
    // HTTP 200 但响应解析失败 / 含 errors 数组: 明确拒绝算未提交;
    // 响应体读不到链接、又无明确拒绝时算无法确认 (可能已发)。
    const rejected = Array.isArray(parsed.graphqlErrors) && parsed.graphqlErrors.length > 0;
    const classified = classifyAdapterError({stage: 'post-graphql', status, bodyText: parsed.error});
    return fail('post-graphql', parsed.error, parsed.graphqlErrors ? classified.kind : 'graphql-error', rejected ? 'no' : 'unknown', {responseShape: describeUploadResponse({status, contentType: responseContentType(res), raw})});
  }
  const checked = validateLink(parsed.url, {
    pageId: pageId || actorId,
    actorId,
    allowedPageIds: [pageId, actorId, ...(Array.isArray(allowedPageIds) ? allowedPageIds : [])].filter(Boolean),
    groupId: kind === 'group' ? groupId : '',
  });
  if (!checked.ok) {
    return fail('verify-link', '发帖接口返回的链接未通过校验：' + checked.error, 'no-story-url', 'unknown');
  }
  return {
    ok: true,
    url: checked.normalizedUrl,
    postId: checked.postId || parsed.postId,
    photoIds,
    pendingApproval: Boolean(parsed.pendingApproval),
    warnings: parsed.warnings || [],
    stage: 'done',
    needsManual: false,
    jobStatus: 'posted',
    retryable: false,
    submitted: 'yes',
  };
}

module.exports = {
  COLOR_POST_ADAPTER_METHOD,
  ME_URL,
  DTSG_URL,
  UPLOAD_URL,
  GRAPHQL_URL,
  COMPOSER_DOC_ID,
  COMPOSER_FRIENDLY_NAME,
  ORIGIN_HEADER,
  TOKEN_TTL_MS,
  TOKEN_CACHE_MAX_ENTRIES,
  ADAPTER_RISK_NOTICE,
  ADAPTER_STAGES,
  ALLOWED_UPLOAD_MIMES,
  ADAPTER_UPLOAD_MAX_BYTES,
  DEFAULT_ADAPTER_REQUEST_TIMEOUT_MS,
  validateImageFile,
  describeUploadResponse,
  summarizeResponseShape,
  newUuid,
  stripAntiHijackPrefix,
  parseActorIdFromMeHtml,
  parseDtsgResponseText,
  parseUploadResponseText,
  parseStoryCreateResponseText,
  parseStoryCreatePayload,
  buildComposerVariables,
  buildGraphqlFields,
  buildUploadUrl,
  adapterRequestHeaders,
  createTokenCache,
  defaultTokenCache,
  getCachedToken,
  setCachedToken,
  clearTokenCache,
  classifyAdapterError,
  redactToken,
  formatAdapterLog,
  validateAdapterInput,
  fetchLiveActorId,
  fetchDtsgToken,
  uploadPhoto,
  publishColorPost,
};
