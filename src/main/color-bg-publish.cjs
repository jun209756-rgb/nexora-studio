'use strict';
// V8.1.10 B 路: 彩色背景发布能力定案 + 人工插件辅助适配模块。
//
// 定案 (2026-11-29 调查, 证据见本文件头注与汇报, 不要凭记忆改动):
//   旧定案 (2026-11-29 白天): 没有受支持的自动发布路径, 本版主
//   交付是人工插件辅助方案; 插件那三处做法当时被列为禁止移植。
//   新定案 (2026-11-29 用户追加决定性要求, 推翻旧定案):
//   “令牌、改请求头、调没公开接口的那三样, 我就要你用。”
//   直接适配模块 src/main/color-post-adapter.cjs 复现插件的
//   发布数据流作为主发布路径, 本文件的人工辅助退为降级
//   fallback。旧定案的调查结论 (网页编辑器加图即去背景、公开
//   Graph API 不支持背景样式 ID) 仍然成立, 只作为“为什么不用
//   网页编辑器 / 公开接口”的背景保留, 不再作为“不能自动发”
//   的结论。直接适配的风险 (内部接口路径, 可能随时改编号、
//   限流或限制账号) 见 color-post-adapter.cjs 的风险说明。
//   1) 网页编辑器: browser.cjs 的 preparePost 只填正文 + 上传附件,
//      全仓没有任何选择背景样式的代码; 公开资料一致说明: 背景只
//      用于纯文字帖, 一加图片/视频/链接背景选项就消失, 且以专页
//      身份发帖时根本没有背景选项。也就是说 "按 preset ID 选彩色
//      背景 + 附加图片" 在网页编辑器里同时做不到。
//   2) 公开 Graph API: POST /{page-id}/feed 的 Meta 官方文档
//      (Pages API 帖文参数: message / link / picture / published)
//      里没有 text_format_preset_id 这个参数; 多家第三方服务商
//      文档一致说明该参数未被 Meta 记录在 /page/feed 参考里、
//      没有官方接口可枚举 preset、且只对纯文字专页帖生效
//      (有媒体时被静默忽略, 正文约 130 字符上限, 小组不支持)。
//      它是未被官方支持的参数, 不是受支持的自动发布路径, 本版
//      不实现 Graph API 发帖 (本应用也没有 Graph 发帖的令牌与
//      应用审核通道; 用户已定先走浏览器版, 见 MEMORY)。
//   3) 插件自己的做法是把 message.text + text_format_preset_id +
//      attachments 一起发进内部接口, 并从成功响应里取真实帖文
//      链接。新定案下这条路改由 color-post-adapter.cjs 直接复现
//      (不再经过 raz1ner.com 网站与扩展加载), 细节见该文件头注;
//      本文件仍不实现它, 只保留人工辅助结构作 fallback。
//
// 本模块是纯函数, 不碰浏览器、不读文件、不发网络请求、不存
// 任何令牌/密码。输入输出结构见 buildColorBgTask /
// buildLinkBackfill。状态值 'awaiting_manual' (等待人工操作) 已在
// domain.cjs 的 JOB_STATUSES / STATUS_MAP 与 scheduler.cjs 的
// JOB_TRANSITIONS 里正式加入; 调度器永不派发该状态的任务。

// 发布方式: 两种。人工辅助 (manual-plugin-assist) 是降级 fallback;
// 直接适配 (color-post-adapter, 见 src/main/color-post-adapter.cjs)
// 是新定案的主发布路径。COLOR_BG_PUBLISH_METHOD 仍指人工辅助
// (B 路测试与旧调用方依赖它), 不要改它的值。
const COLOR_BG_PUBLISH_METHOD = 'manual-plugin-assist';
const COLOR_BG_DIRECT_PUBLISH_METHOD = 'color-post-adapter';
const COLOR_BG_DIRECT_JOB_PUBLISH_METHOD = 'color-bg-direct';
const COLOR_BG_PUBLISH_METHODS = {manual: COLOR_BG_PUBLISH_METHOD, direct: COLOR_BG_DIRECT_PUBLISH_METHOD};
// 直接适配的风险说明 (界面能力说明 / 任务日志共用同一句;
// 实现细节与完整版见 color-post-adapter.cjs 的 ADAPTER_RISK_NOTICE)。
const COLOR_BG_ADAPTER_RISK_NOTICE = '直接适配走的是插件一直在用的内部接口路径：Facebook 可能随时改接口编号、限流或限制账号；遇到 4xx、限流、账号受限或接口编号失效时立即停下、任务进人工状态，绝不重试刷请求、绝不绕过账号锁定。';
// 任务标记 (domain.cjs 的 createJobs 里写): 彩色背景任务
// job.colorBg === true; publishMethod 为 'color-bg-direct'
// (直接适配主路径, 调度器自动派发) 或 'color-bg-manual'
// (人工辅助, 状态 awaiting_manual, 调度器不得自动派发)。
const COLOR_BG_JOB_FLAG = 'colorBg';
const COLOR_BG_JOB_PUBLISH_METHOD = 'color-bg-manual';
// 提议的新任务状态: 等待人工操作。含义: 定时到了也不自动执行,
// 调度器跳过; 用户在插件中发完并登记链接后才变 posted; 取消
// 仍可取消; 已提交过 (submissionAttemptedAt) 的任务绝不回到
// 此状态、绝不重发。需 A 路把该值加入 domain.cjs 的 JOB_STATUSES
// 与 STATUS_MAP ('等待人工操作'), 并在 ui.jsx 的 statusNames 里
// 加中文名, 见汇报里的精确补丁。
const COLOR_BG_MANUAL_STATUS = 'awaiting_manual';
const COLOR_BG_MANUAL_STATUS_LABEL = '等待人工操作';
// Facebook 彩色背景的正文长度上限 (约 130 字符, 第三方文档与
// 公开资料一致; Meta 未在官方文档里写明, 故按"约"处理, 超长
// 只警告、不拦截)。
const COLOR_BG_TEXT_LIMIT = 130;

// 能力限制 (界面、任务详情与日志共用同一份文案, 不各写各的)。
const COLOR_BG_LIMITS = [
  {code: 'manual-fallback', text: '本次任务走人工插件辅助（非自动发布）：由你在插件里确认并完成发布，本软件不会自动发帖。'},
  {code: 'text-only-preset', text: '彩色背景只对纯文字帖生效；加了图片/视频/链接后，Facebook 会去掉背景（插件同时传背景与图片时背景是否保留未经核实，不要承诺）。'},
  {code: 'text-limit', text: '正文约 130 字符以内背景才保留；超长正文背景可能被去掉。'},
  {code: 'page-composer', text: '以专页身份在网页编辑器发帖时没有背景选项；彩色背景要靠浏览器插件完成。'},
  {code: 'no-composite-fallback', text: '绝不悄悄退回拼接图片（合成图）模式：要彩色背景就走人工插件辅助，要合成图就另外排帖。'},
  {code: 'groups-graph-unsupported', text: '公开 Graph API 不支持发到小组；小组的彩色背景帖同样只走人工插件辅助。'},
];

function text(value) { return value == null ? '' : String(value).trim(); }
function isColorBgJob(job) {
  if (!job || typeof job !== 'object') return false;
  return job[COLOR_BG_JOB_FLAG] === true || job.publishMethod === COLOR_BG_JOB_PUBLISH_METHOD;
}
function validBgId(bgId) { return /^\d{5,30}$/.test(String(bgId || '').trim()); }

// 能力评估 (纯判断): 输入任务内容, 输出发布方式与限制。
// hasMedia 为 true 表示任务带图片/视频附件 (原图或合成图以外
// 的任何媒体)。target 为 '@page' 或小组 ID。
function assessColorBgCapability({caption = '', bgId = '', hasMedia = false, target = '@page'} = {}) {
  const cleanCaption = String(caption || '');
  const cleanBgId = String(bgId || '').trim();
  const warnings = COLOR_BG_LIMITS.map(l => l.text);
  const detail = {
    publishMethod: COLOR_BG_PUBLISH_METHOD,
    autoPublishSupported: false,
    requiresManual: true,
    bgId: cleanBgId,
    textLength: [...cleanCaption].length,
    textLimit: COLOR_BG_TEXT_LIMIT,
    hasMedia: Boolean(hasMedia),
    target: String(target || '@page'),
    targetKind: String(target || '@page') === '@page' ? 'page' : 'group',
    presetMayDrop: false,
    mediaPresetUnverified: false,
  };
  if (!validBgId(cleanBgId)) {
    return {ok: false, ...detail, warnings, error: '背景样式 ID 无效：应为 5–30 位数字，请在背景图库里重新选择。'};
  }
  if (detail.hasMedia) {
    detail.mediaPresetUnverified = true;
    detail.presetMayDrop = true;
    warnings.push('本次任务带有图片/视频：按公开规则背景会被去掉；插件同时传背景与图片时背景是否保留未经核实，发完请在实际帖文里核对背景是否生效。');
  }
  if (detail.textLength > COLOR_BG_TEXT_LIMIT) {
    detail.presetMayDrop = true;
    warnings.push(`正文 ${detail.textLength} 字符，超过约 ${COLOR_BG_TEXT_LIMIT} 字符的背景上限：背景可能被去掉，请缩短正文或接受纯文字效果。`);
  }
  if (detail.targetKind === 'group') {
    warnings.push('目标是小组：请在插件里选对小组再发，登记链接时也会核对链接里的小组是否一致。');
  }
  return {
    ok: true,
    ...detail,
    warnings,
    reason: '本次任务走人工插件辅助：由用户在插件里确认并完成发布，本软件不自动提交（直接适配主路径见 assessColorBgDirectCapability）。',
    error: '',
  };
}

// V8.1.10 B3: 直接适配路径的能力评估 (主发布路径)。
// 与人工评估共用同一套校验 (背景 ID / 正文长度 / 带图警告):
// 校验不过时同样拦截, 只是发布方式标为直接适配、失败时降级
// 回人工辅助 (fallbackMethod / fallbackStatus)。正文、背景 ID
// 的限制与人工路径完全相同, 不放宽。
function assessColorBgDirectCapability({caption = '', bgId = '', hasMedia = false, target = '@page'} = {}) {
  const base = assessColorBgCapability({caption, bgId, hasMedia, target});
  const warnings = [...base.warnings, COLOR_BG_ADAPTER_RISK_NOTICE];
  if (!base.ok) {
    return {...base, publishMethod: COLOR_BG_DIRECT_PUBLISH_METHOD, autoPublishSupported: false, requiresManual: true, fallbackMethod: COLOR_BG_PUBLISH_METHOD, fallbackStatus: COLOR_BG_MANUAL_STATUS, riskNotice: COLOR_BG_ADAPTER_RISK_NOTICE, warnings};
  }
  return {
    ...base,
    publishMethod: COLOR_BG_DIRECT_PUBLISH_METHOD,
    autoPublishSupported: true,
    requiresManual: false,
    fallbackMethod: COLOR_BG_PUBLISH_METHOD,
    fallbackStatus: COLOR_BG_MANUAL_STATUS,
    riskNotice: COLOR_BG_ADAPTER_RISK_NOTICE,
    warnings,
    reason: '直接适配主路径：复现插件的发布数据流自动发帖（正文 + 背景样式 ID + 图片附件一次提交）；失败时立即停下并降级回人工插件辅助，绝不重试、绝不退回拼接图。',
    error: '',
  };
}

// 统一的任务输入 → 统一的输出结构。调用方 (A 路 createJobs /
// 集成) 在建彩色背景任务时用它生成任务快照; 界面直接读它。
function buildColorBgTask({jobId = '', postId = '', caption = '', bgId = '', mediaIds = [], mediaId = '', pageId = '', pageName = '', target = '@page', groupName = '', accountIds = [], publishMethod = '', direct = false} = {}) {
  const attachments = [...new Set([...(Array.isArray(mediaIds) ? mediaIds : []), mediaId].map(v => text(v)).filter(Boolean))];
  // B3: publishMethod === 'color-bg-direct' 或 direct === true 时走
  // 直接适配主路径 (调度器到时间自动派发, 初始状态 'armed' 等待
  // 定时); 其余一律默认人工辅助 fallback (状态 awaiting_manual)。
  const useDirect = direct === true || String(publishMethod || '').trim() === COLOR_BG_DIRECT_JOB_PUBLISH_METHOD;
  const capability = useDirect
    ? assessColorBgDirectCapability({caption, bgId, hasMedia: attachments.length > 0, target})
    : assessColorBgCapability({caption, bgId, hasMedia: attachments.length > 0, target});
  const cleanTarget = String(target || '@page');
  return {
    jobId: text(jobId),
    postId: text(postId),
    caption: String(caption || ''),
    bgId: String(bgId || '').trim(),
    textFormatPresetId: String(bgId || '').trim(),
    mediaAttachmentIds: attachments,
    page: {id: text(pageId), name: text(pageName) || text(pageId)},
    target: {kind: cleanTarget === '@page' ? 'page' : 'group', id: cleanTarget, name: cleanTarget === '@page' ? '专页主页' : (text(groupName) || cleanTarget)},
    accountIds: [...new Set((Array.isArray(accountIds) ? accountIds : []).map(v => text(v)).filter(Boolean))],
    publishMethod: useDirect ? COLOR_BG_DIRECT_JOB_PUBLISH_METHOD : COLOR_BG_PUBLISH_METHOD,
    capability,
    status: useDirect ? 'armed' : COLOR_BG_MANUAL_STATUS,
    statusLabel: useDirect ? '等待定时' : COLOR_BG_MANUAL_STATUS_LABEL,
    // 给插件里手工填的三个独立部分 (与插件数据模型同构, 只作
    // 复制/核对用, 本软件不替用户提交): 正文、背景样式 ID、
    // 图片附件 (插件里逐张上传后得图片 ID 再附加)。
    pluginPayload: {
      text: String(caption || ''),
      textFormatPresetId: String(bgId || '').trim(),
      attachmentCount: attachments.length,
      attachmentNote: attachments.length ? '有图片时请在插件里逐张上传原图；背景是否保留未经核实，发完请核对实际帖文。' : '纯文字帖：只填正文与背景样式 ID，不附加图片。',
    },
    linkRegistration: {status: 'pending', actualPostLink: '', actualPostId: '', photoAttachmentIds: [], publishedAt: null, confirmedAt: '', confirmationStatus: 'unconfirmed'},
    steps: COLOR_BG_MANUAL_STEPS,
    createdAt: new Date().toISOString(),
  };
}

// 人工辅助操作步骤 (界面直接渲染, 与汇报步骤一致)。
const COLOR_BG_MANUAL_STEPS = [
  {n: 1, title: '核对本次任务', detail: '确认专页、目标小组、正文与背景样式 ID 无误；有图片时先确认要发的是原图。'},
  {n: 2, title: '复制正文与背景 ID', detail: '点“一键复制帖文文案”“一键复制背景 ID”，粘贴到浏览器插件里；不要改动文案。'},
  {n: 3, title: '在浏览器中打开目标位置', detail: '点“在浏览器中打开”，到专页主页或目标小组；插件面板在你自己装好插件的浏览器里出现。'},
  {n: 4, title: '在插件中确认并完成发布', detail: '在插件里选背景、贴正文、按需附加图片，确认身份是目标专页后点发布；本软件不会自动点发布。'},
  {n: 5, title: '打开实际帖文核对', detail: '确认作者是目标专页、正文一致、背景是否按预期显示；有图片时核对图片也在。'},
  {n: 6, title: '登记实际帖文链接', detail: '把帖文详情页的真实链接粘贴回来登记；链接须通过格式校验才会写入，登记后任务变“已发布”。'},
];

// 从链接里取帖文 ID (story_fbid / fbid / /posts/<id> /
// /permalink/<id> / v / /videos/<id> / /reels/<id>)。
function extractPostIdFromLink(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch { return ''; }
  for (const key of ['story_fbid', 'fbid', 'v']) {
    const v = u.searchParams.get(key);
    if (v && /^(?:\d+|pfbid[A-Za-z0-9]+)$/.test(v)) return v;
  }
  const m = u.pathname.match(/\/(?:posts|permalink|videos|reels?)\/(\d+|pfbid[A-Za-z0-9]+)/) || u.pathname.match(/^\/(\d+)\/?$/);
  return m ? m[1] : '';
}

// 人工登记链接的格式校验 (主进程 domain.saveRecord 仍是最终
// 权威: 位置一致、去重、防改写都在那里; 这里是登记入口的第
// 一道关, 拒绝明显不是帖文链接的输入, 绝不编造链接)。
// pageId: 目标专页数字 ID (可空); groupId: 目标小组 ID
// ('@page' 或空表示专页主页)。
function validatePublishedLink(link, {pageId = '', actorId = '', allowedPageIds = [], groupId = ''} = {}) {
  const raw = text(link);
  if (!raw) return {ok: false, normalizedUrl: '', postId: '', kind: '', error: '请粘贴实际帖文链接。'};
  let u;
  try { u = new URL(raw); } catch { return {ok: false, normalizedUrl: '', postId: '', kind: '', error: '链接格式无效：请粘贴完整的 https 链接。'}; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return {ok: false, normalizedUrl: '', postId: '', kind: '', error: '链接必须是标准的 https 链接。'};
  const host = u.hostname.toLowerCase();
  const fbHost = host === 'facebook.com' || host.endsWith('.facebook.com');
  const watchHost = host === 'fb.watch';
  if (!fbHost && !watchHost) return {ok: false, normalizedUrl: '', postId: '', kind: '', error: '链接必须是 facebook.com 的帖文/照片链接。'};
  if (watchHost) {
    const postId = extractPostIdFromLink(raw);
    return {ok: true, normalizedUrl: u.href, postId, kind: 'watch', error: ''};
  }
  const path = u.pathname;
  const groupMatch = path.match(/^\/groups\/([^/]+)/);
  const isPostPath = /\/(?:posts|permalink|reels?|videos|share|photo(?:\.php)?|story\.php|watch|my_pending_content|pending_posts)(?:\/|$)/i.test(path)
    || ['story_fbid', 'fbid', 'v'].some(k => u.searchParams.has(k));
  if (!isPostPath) return {ok: false, normalizedUrl: '', postId: '', kind: '', error: '请粘贴实际帖文链接，不能使用专页或小组首页。'};
  const cleanGroupId = text(groupId);
  if (groupMatch) {
    if (cleanGroupId && cleanGroupId !== '@page' && groupMatch[1] !== cleanGroupId) {
      return {ok: false, normalizedUrl: '', postId: '', kind: '', error: `此链接属于其他小组（${groupMatch[1]}），与目标小组 ${cleanGroupId} 不一致，请核对后再登记。`};
    }
    const postId = extractPostIdFromLink(raw);
    return {ok: true, normalizedUrl: u.href, postId, kind: 'group-post', error: ''};
  }
  if (cleanGroupId && cleanGroupId !== '@page') {
    return {ok: false, normalizedUrl: '', postId: '', kind: '', error: `此链接不在目标小组 ${cleanGroupId} 里，请核对后再登记。`};
  }
  const ownerId = u.searchParams.get('id');
  const cleanPageId = text(pageId);
  const cleanActorId = text(actorId);
  // V8.1.98: 新版公共主页（New Pages Experience）的真实执行身份 ID（actingId / i_user）
  // 常与专页主页编号 pageId 不同，Facebook 发帖接口返回的 permalink.php?story_fbid=...&id=<actingId>
  // 携带的是 actingId。只要 ownerId 属于当前目标专页的已知 ID 集合（pageId / actingId / allowedPageIds），
  // 均视为本专页合法链接；仍严格拦截无关专页或个人号 ID。
  const validPageIds = new Set(
    [cleanPageId, cleanActorId, ...(Array.isArray(allowedPageIds) ? allowedPageIds : [])]
      .map(v => text(v))
      .filter(v => /^\d+$/.test(v)),
  );
  if (ownerId && validPageIds.size > 0 && !validPageIds.has(ownerId)) {
    return {ok: false, normalizedUrl: '', postId: '', kind: '', error: `此链接的作者 ID（${ownerId}）与目标专页 ${cleanPageId || cleanActorId} 不一致，请核对后再登记。`};
  }
  const postId = extractPostIdFromLink(raw);
  const kind = /\/photo/i.test(path) || u.searchParams.has('fbid') ? 'photo' : 'post';
  return {ok: true, normalizedUrl: u.href, postId, kind, error: ''};
}

// 防重发守卫 (纯判断): 已提交过、已有发布记录、已是 posted
// 的任务一律不许再登记/再发布; 调用方 (records:save / 调度器)
// 仍以 domain 的记录与 submissionAttemptedAt 为准。
function guardAgainstRepost({job = null, existingRecord = null, existingLink = ''} = {}) {
  if (job && job.submissionAttemptedAt) return {allowed: false, reason: '该任务已进入过提交阶段（submissionAttemptedAt 已写），结果未确认前绝不重复发布；请核对实际帖文并回填链接。'};
  if (job && job.status === 'posted') return {allowed: false, reason: '该任务已是“已发布”，请勿重复发布。'};
  if (existingRecord || text(existingLink)) return {allowed: false, reason: '该位置已有发布记录，同一帖文在同一专页、小组只发一次。'};
  return {allowed: true, reason: ''};
}

// 链接回填记录字段。publishedAt 不提供时记 null (未提供),
// 绝不编造; confirmedAt 是登记时刻。photoAttachmentIds 只
// 在用户/插件能提供图片 ID 时填, 否则空数组。返回的字段与
// domain.saveRecord 接受的 record 形状对齐 (jobId/page/post/
// target/link), 外加回填专用的登记字段供记录详情展示。
function buildLinkBackfill({jobId = '', pageId = '', actorId = '', allowedPageIds = [], target = '@page', postId = '', accountId = '', link = '', photoAttachmentIds = [], publishedAt = '', publishMethod = '', source = ''} = {}) {
  if (!text(jobId)) throw new Error('登记链接需要任务 ID。');
  if (!text(pageId)) throw new Error('登记链接需要专页 ID。');
  if (!text(postId)) throw new Error('登记链接需要帖文 ID。');
  const checked = validatePublishedLink(link, {pageId, actorId, allowedPageIds, groupId: target});
  if (!checked.ok) throw new Error(checked.error);
  let publishedAtIso = null;
  if (text(publishedAt)) {
    const d = new Date(text(publishedAt));
    if (!Number.isFinite(d.getTime())) throw new Error('实际发布时间格式无效。');
    publishedAtIso = d.toISOString();
  }
  const photos = [...new Set((Array.isArray(photoAttachmentIds) ? photoAttachmentIds : []).map(v => text(v)).filter(Boolean))];
  return {
    jobId: text(jobId),
    page: text(pageId),
    post: text(postId),
    target: text(target) || '@page',
    account: text(accountId),
    link: checked.normalizedUrl,
    actualPostId: checked.postId,
    actualPostLink: checked.normalizedUrl,
    linkKind: checked.kind,
    photoAttachmentIds: photos,
    publishedAt: publishedAtIso,
    confirmedAt: new Date().toISOString(),
    confirmationStatus: 'manual-confirmed',
    // B3: 直接适配成功回填时调用方传 publishMethod='color-post-adapter'、
    // source='color-post-adapter'; 默认仍是人工辅助, 不改旧行为。
    publishMethod: text(publishMethod) || COLOR_BG_PUBLISH_METHOD,
    source: text(source) || 'manual-plugin-assist',
  };
}

// 界面 / 任务详情 / 日志共用的能力说明文案。
function capabilityNoticeText(capability) {
  const c = capability && typeof capability === 'object' ? capability : assessColorBgCapability({});
  // B3: 直接适配任务用直接路径的说明 (含风险句); 人工任务原文案不变。
  if (c.publishMethod === COLOR_BG_DIRECT_PUBLISH_METHOD) {
    const lines = [
      `发布方式：直接适配自动发布（${COLOR_BG_DIRECT_PUBLISH_METHOD}）——复现插件的发布数据流，到时间由调度器触发一次立即发布；失败时降级回人工插件辅助。`,
      `当前任务状态：等待定时（armed）——调度器到时间自动执行；失败进人工状态，绝不重试、绝不退回拼接图。`,
      ...COLOR_BG_LIMITS.map(l => '· ' + l.text),
      '· ' + COLOR_BG_ADAPTER_RISK_NOTICE,
    ];
    if (c.presetMayDrop) lines.push('· 注意：本次正文超长或带有图片/视频，背景可能被去掉，发完请在实际帖文里核对。');
    return lines.join('\n');
  }
  const lines = [
    `发布方式：人工插件辅助发布（${COLOR_BG_PUBLISH_METHOD}）——本次任务走人工插件辅助（降级 fallback），由你在插件里确认并完成发布，本软件不会自动发帖。`,
    `当前任务状态：${COLOR_BG_MANUAL_STATUS_LABEL}（${COLOR_BG_MANUAL_STATUS}）——定时到了也不自动执行，等你在插件中发完并登记链接。`,
    ...COLOR_BG_LIMITS.map(l => '· ' + l.text),
  ];
  if (c.presetMayDrop) lines.push('· 注意：本次正文超长或带有图片/视频，背景可能被去掉，发完请在实际帖文里核对。');
  return lines.join('\n');
}

module.exports = {
  COLOR_BG_PUBLISH_METHOD,
  COLOR_BG_DIRECT_PUBLISH_METHOD,
  COLOR_BG_DIRECT_JOB_PUBLISH_METHOD,
  COLOR_BG_PUBLISH_METHODS,
  COLOR_BG_ADAPTER_RISK_NOTICE,
  COLOR_BG_JOB_FLAG,
  COLOR_BG_JOB_PUBLISH_METHOD,
  COLOR_BG_MANUAL_STATUS,
  COLOR_BG_MANUAL_STATUS_LABEL,
  COLOR_BG_TEXT_LIMIT,
  COLOR_BG_LIMITS,
  COLOR_BG_MANUAL_STEPS,
  isColorBgJob,
  validBgId,
  assessColorBgCapability,
  assessColorBgDirectCapability,
  buildColorBgTask,
  extractPostIdFromLink,
  validatePublishedLink,
  guardAgainstRepost,
  buildLinkBackfill,
  capabilityNoticeText,
};
