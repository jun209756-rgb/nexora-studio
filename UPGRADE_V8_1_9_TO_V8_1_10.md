# Muse Publish V8.1.9 → V8.1.10 升级说明

## 一句话

V8.1.8 的彩色背景方案从根本上就是错的：它把背景、正文、原图在本地拼成一张长图上传；Facebook 彩色背景帖文的真实结构是 **message.text（正文）+ text_format_preset_id（背景样式 ID）+ attachments（photo ID 数组）** 三个独立部分，由 Facebook 直接渲染，绝不拼图。本版按用户提供的 Raz1ner 插件真源码（v2.0.2）彻底纠正，并按用户追加的决定性要求，把插件的发布数据流直接复现为独立适配模块作为主发布路径；人工插件辅助退为降级 fallback。同时修复 V8.1.9 配置中心仍白屏（漏了 useRef/useCallback）和发布后作者误判。

**本版未在真实 Facebook 账号和 Windows 上实测；真实发布效果（用户要求的两张截图）需用户在 Windows 上用明确授权的测试任务验证，见测试报告。**

## 插件源码阅读结论（已逐行核对，不是猜测）

来源：用户提供的 Extensions.7z 解包，`Extensions/ijmlipdibfcfpcnkkkfgkjmajdilgpja/2.0.2_0/`，共 23 个文件。核对者：A 路、B3 路分别独立读过关键文件，结论一致。

### 功能结构

- Raz1ner“彩色背景帖子”v2.0.2，MV3。service worker 是 `js/background.js`；content script `js/extID.js` 只跑在 `raz1ner.com/Extension/Background-Color-Post/*`（往页面插一个藏有扩展 ID 的 `div#background-color-post`，再以页面脚本身份加载 `js/inject.js`）；`web_accessible_resources` 是 `js/inject.js`（仅供 raz1ner.com 用）；`host_permissions` 是 facebook.com + raz1ner.com；permissions 是 storage、declarativeNetRequest、alarms；`externally_connectable` 是 raz1ner.com。
- **真正的界面在开发者外部网站 raz1ner.com/Extension/Background-Color-Post/ 上，压缩包里没有网站源码。** `inject.js` 是该网站页面的全部逻辑，`background.js` 是后台（取令牌、上传、发帖、定时）。
- `rules.json` 只有 1 条规则：把发往 facebook.com 的请求的 Origin 头改写为 `https://www.facebook.com`。

### 数据流向

网站选背景（radio 的 value）→ `inject.js` 组装 `ComposerStoryCreateMutation` 的 `variables.input` → 经 `chrome.runtime.sendMessage` 发给 `background.js` 的 `postGroup` / `postTimeline`（`doc_id 9132198736792632`）→ POST `facebook.com/api/graphql/`。定时任务存在 `chrome.storage.local.schedule`，alarms 每 0.5 分钟检查，逾期 10 分钟改 `expired`，多条之间随机等 45–60 秒。

### 背景 ID 的实际含义

就是 `variables.input.text_format_preset_id`（`inject.js` 约第 233、374 行，小组版与时间线版各一处；转发帖固定为 `'0'`）。它是 Facebook 的彩色背景预设 ID，不是图片 ID、不是文件 ID。例：样式 `248623902401250`，正文“Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.”，图片是该条帖文的原始图片——三部分独立，绝不把正文画进原始图片。

### 图片与正文的关系

三部分独立：`message: {text}`（正文逐字）、`text_format_preset_id`（背景）、`attachments: [{photo: {id: photoID}}]`（图片先经 `background.js` 的 `uploadImage` 调 `life_event/composer/upload` 上传，返回 `photoID` 再组装）。**插件里没有任何图片拼接、没有任何 Canvas。** 背景预览图来自 raz1ner.com 网站（不在包里）；样式 `248623902401250` 的预览图（`raz1ner.com/images/Background-Color/248623902401250-2x.png`，720×500）实际打开看过：黄底笑脸图案，**中央确有黑色 "Raz1ner" 字样**——这是预览素材自带的水印，不是正文，也不是软件叠加的。此前“Raz1ner 异常字符”与“单词断开/文字重叠”的根源是：V8.1.8 把这张带水印的预览图当背景底图、又在上面用本地 Canvas 重画了一遍正文。

### 发布结果处理

成功取 `json.data.story_create.story.url` 显示为链接并记日志；失败只记 `fail`，不产生链接；定时任务逐条发，间隔 45–60 秒随机等待。

### 正确效果（用户截图）

图 1（Манастир Тумане у мом срцу）：信息流上方是黄底笑脸背景＋正文“Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.”，下方是原始图片（卡通女孩＋大段文字）。图 2/3（Тиха светлост испод Острога）：信息流上方是橙粉渐变背景＋白字“USKORO ĆE SE NEŠTO DOBRO DOGODITI U TVOM ŽIVOTU! VERUJ U BOGA. NAPIŠI AMIN.”，下方是白鸽原图；点进照片详情后只显示白鸽原图，正文在右侧独立显示。这就是要达到的效果。

## 发布能力定案（证据）

1. **网页编辑器做不到“选彩色背景（按 preset ID）＋附加图片”**：`browser.cjs` 的 preparePost 只填正文＋上传附件，全仓没有任何选择背景样式的代码；公开资料一致说明背景只用于纯文字帖，一加图片/视频/链接背景选项就消失，且以专页身份发帖时根本没有背景选项。
2. **公开 Graph API 不支持 text_format_preset_id**：POST `/{page-id}/feed` 的 Meta 官方文档（Pages API 帖文参数 message / link / picture / published）里没有这个参数；多家第三方文档一致说明该参数未被 Meta 记录在 /page/feed 参考里、没有官方接口可枚举 preset、只对纯文字专页帖生效（有媒体时被静默忽略，正文约 130 字符上限，小组不支持）。
3. **插件自己的做法**是把三部分一起发进内部接口并从成功响应里取真实帖文链接。用户追加的决定性要求（“令牌、改请求头、调没公开接口的那三样，我就要你用”）推翻了上一版“不得抄三样、走插件页面驱动”的限制：**本版主路径是直接复现插件发布数据流的独立适配模块，不再经过 raz1ner.com 网站与扩展加载**（扩展加载进浏览器、驱动插件页面的方案已取消，vendor 目录未建）。

## 逐项对照（用户 13 项）

### 1. 先读插件源码再开发

已做。A 路与 B3 路分别逐行核对了 `manifest.json`、`background.js`（getToken 约 22–42 行、uploadImage 约 99–113 行、postGroup/postTimeline 约 133–158 行）、`inject.js`（groupPost 199–342 行、timelinePost 344–452 行）、`rules.json`。结论见上节，不是照搬结论、是逐一确认后的复核。另有一处与任务书写法出入、以插件源码为准：`uploadImage` 的 `av`/`__user`/`__a=1`/`fb_dtsg` 四个参数在**查询串**里，不在表单体里；表单体只有 `file`（原始图片）+ `upload_id`（uuid）。适配器按查询串实现。

### 2. 彻底纠正 V8.1.8 的错误合成图实现

- 数据模型、门禁、生成、检查、界面五层全部切断：彩色背景模式（④⑤）不再经过任何 Canvas/拼接逻辑；正文＋背景样式 ID＋原始图片三部分独立保存、独立快照、独立预览。
- 本地拼接只保留为模式 ⑦（独立可选），只有显式选 ⑦ 时才生成/使用。
- 历史数据：已生成 compositeMedia 的帖文/任务，若其发布模式是彩色背景，全部打上 `legacyComposite` / `legacyCompositeNote` 标记（帖文保存/读库/备份恢复三处，任务行 `legacyCompositeIgnored`），界面红色警告＋日志可见；**拼接图文件与引用都保留、不删、不覆盖原图**。
- `checkPostCompositeForScheduling` 改为只对模式 ⑦ 生效；`checkPostForScheduling` 按模式做完整门禁（④⑤只核对样式 ID 本身）；`createJobs` 里彩色背景任务的 `assetComposite` 永远为空，历史拼接图只记 `legacyCompositeMedia` 作审计。
- 修掉一个自查发现的严重 bug：初版里 `const mode = resolvePublishMode(post)` 覆盖了 `createJobs` 的执行方式参数 `mode`（`review`/`automatic`），导致任务行 `mode` 被写成 `bg_text_image`、整库报“排帖方式无效”；已改名为 `pubMode`。

### 3. 重新设计数据结构

- 帖文库：新增 `publishMode`（7 种）与 `publishModeSource`（`auto`/`manual`，手动选过的不再自动变）；`prepareEntity`、`validateState`、`normalizeLegacyState` 三处补字段，旧库读入即补，不编造时间、不改状态。
- `bgId` 一律按字符串保存（三处转字符串；`validatePost` 要求 `typeof === 'string' && /^\d{5,30}$/`）。背景样式 ID 与本地背景图片文件 ID（`mediaId`，媒体索引 sha256）明确分为两个命名空间。
- `normalizeBackgroundRow`：`id`＝样式 ID；`url`/`previewUrl`＝预览图链接（只供展示）；`category`；`suggestedInk`（`auto`/`#ffffff`/`#1d1d1f`）；`isValid`（`true`/`false`/`null`＝未验证）；`lastVerifiedAt`（ISO 或 `''`）；`source`（`manual`/`catalog`/`import`/`picker`）；`watermark`（`true`/`false`/`null`）。
- 任务快照：`publishMode`/`bgStyleId`/`originalMediaId`/`originalDrive`/`legacyCompositeIgnored`；彩色背景快照里 `compositeMedia` 为 `''`；`mediaId` 保留旧语义作兼容，**新代码一律用 `originalMediaId`**。
- `postSnapshot`/`jobSnapshot` 增加新字段；`effectiveJobCaption`：彩色背景任务正文永远完整照发，只有模式 ⑦ 沿用旧规则（默认正文为空，开关开才照发）。
- `postContentKey` 不再含 `publishMode`（集成时裁决：模式是元数据不是内容身份；同一帖文改模式后重导必须复用旧行，否则 V8.1.5 的“重导不重复”保证就破了——全量测试已锁定）。

### 4. 重新设计背景图库

- 每条显示预览图、样式 ID、名称、分类、建议文字颜色、有效性（未验证显示“尚未验证”）、最近验证时间、水印提示；搜索 ID、复制 ID、添加、编辑、批量导入（Google 表格：`templates.backgrounds` 新增预览图链接/分类/建议文字颜色三列，`aliases` 已接；导入后走 `prepareEntity('backgrounds')` 归一化）。
- 预览图片只供展示，实际发布时不需要上传该背景图片；输入背景 ID 后精确匹配（`matchBackgroundById`，已保存优先于目录，找不到返回 `null`，绝不返回其他样式）。
- 保留多图片网格显示。`assets/background_catalog.json` 共 1102 条，ID 唯一、无重复，全部 URL 均为 `…/Background-Color/<id>-2x.png` 格式；条目只有 `id/name/category/url/source/mappingVerifiedAt`，**没有建议文字颜色、没有单条有效性、没有验证时间**——新模型里这些字段默认 `auto`/`null`/`''`（不编造）。`backgroundCatalog` 返回富化条目（`watermark:true`＋水印说明）。
- `Management.jsx` 的 `BackgroundsView`：文案已按新模型改（不再说“与自己的图片上下合成”），卡片显示分类/建议墨色/有效性/验证时间/水印提示。

### 5. 七种独立发布模式

帖文编辑页：① 普通文字 ② 普通图片 ③ 普通图文 ④ 彩色背景文字 ⑤ 彩色背景文案＋原始图片 ⑥ 视频 ⑦ 本地图片拼接（独立可选）。`resolvePublishMode` 纯函数推导，手动模式优先；导入时 bgId＋正文＋图片自动识别为模式 ⑤（用任务给的例子锁定：bgId `248623902401250`＋正文 `Ženo, čak i da si zauzeta, ako voliš Boga, kaži Amin.`＋Drive 链接）。创建排帖任务时保存完整正文、背景 ID、媒体附件和发布模式快照。禁止自动使用之前已生成的错误拼接图片替代原始素材（见第 2 项）。

### 6. 正确的彩色背景发布能力（主路径：直接适配）

新模块 `src/main/color-post-adapter.cjs`（约 520 行，纯逻辑层＋薄会话接入层分开），完整复现插件 background.js + inject.js 的发布数据流，只是不再经过 raz1ner.com 网站与扩展。顶部常量集中一处（以后只改一处）：

| 常量 | 值 |
|---|---|
| `DTSG_URL` | `https://www.facebook.com/ajax/dtsg/?__a=true` |
| `UPLOAD_URL` | `https://www.facebook.com/life_event/composer/upload/` |
| `GRAPHQL_URL` | `https://www.facebook.com/api/graphql/` |
| `COMPOSER_DOC_ID` | `9132198736792632` |
| `ORIGIN_HEADER` | `https://www.facebook.com` |
| `TOKEN_TTL_MS` | `3600000`（1 小时，与插件一致） |

- **取令牌**：用当前账号已登录的 Playwright 上下文的 `request` 发 GET 取 fb_dtsg，解析 `payload.token`；缓存不超过 1 小时（模块级 `Map`，`createTokenCache()` 工厂可注入隔离缓存做测试）；**令牌只存在内存里，只用于当次发布，绝不写入文件、日志、数据库，绝不发给任何第三方**；日志只写“已取得/未取得”，不写令牌值；`formatAdapterLog` 输出经 `redactToken` 处理（抹掉 `fb_dtsg=`/`token=` 后长值及任何 ≥40 字符的令牌形字符串）。测试静态断言源码无 `fs`、无浏览器启动、无插件网站、无扩展存储引用。
- **传图片**：POST 上传接口，`av`/`__user`/`__a=1`/`fb_dtsg` 在查询串，FormData 含 `file`（原始图片文件）与 `upload_id`（uuid），取 `payload.photoID`；多张图逐张传（任务书要求，非插件的 `Promise.all` 并行），得到 `attachments=[{photo:{id: photoID}}]`。
- **发帖**：POST GraphQL，`fb_dtsg`、`fb_api_req_friendly_name=ComposerStoryCreateMutation`、`variables` JSON、`doc_id=9132198736792632`。`variables.input` 与插件完全一致：`composer_entry_point 'inline_composer'`、小组 `'group'` / 时间线 `'timeline'`、仅小组 `composer_type 'group'`、`logging.composer_session_id=uuid`、`source 'WWW'`、`message:{text: 原始正文}`、`inline_activities []`、`explicit_place_id '0'`、`text_format_preset_id=背景样式 ID（字符串）`、`event_share_metadata {}`、`audience`（小组 `to_id=groupId`；时间线 `privacy.base_state 'EVERYONE'`）、`actor_id=当前身份 ID`（专页发布时用该专页的 acting ID，复用现有 ensurePageIdentity / pageAuthorMatches 的身份逻辑）、`client_mutation_id '2'`，其余 scale/feedbackSource/is* 与 `__relay_internal__pv__` 字段按插件原样带上。
- **改请求头**：这两次 POST 在请求级 headers 里带 `Origin: https://www.facebook.com`，与插件 rules.json 的 declarativeNetRequest 规则效果一致，只作用于本次发往 facebook.com 的请求，不改浏览器全局头。
- **取链接**：成功响应读 `json.data.story_create.story.url`，同时取 story 的 id（若返回里有）作实际帖文 ID；复用 B 路的 `validatePublishedLink` 格式校验后写入任务与记录，再走现有发布后核查；读不到链接或响应报错 → 任务进 needs_review/人工状态，写明原因，绝不编造链接、绝不重发、绝不退回拼接图。
- **接入**：`browser.cjs` 的 `preparePost` 在身份核对成功、acting ID 学到之后、填编辑器之前分流：`job.colorBg === true && job.publishMethod === 'color-bg-direct'` 时走适配器分支（关掉已打开的空编辑器 → 写提交前标记 `submissionAttemptedAt` → `publishColorPost({request: context.request, ...})` → `buildLinkBackfill` 回填 → 共用的 `completePublishedPost` 尾巴：保存记录、发布后检查、人工查看、终态）。网页提交路径与适配器路径共用同一条尾巴，核查、记录与终态完全一致。
- **身份关键点**：适配器先走现有 ensurePageIdentity 切到目标专页，再发帖；插件的 myId 取自 facebook.com/me 的 actorId——浏览器以专页身份登录时 /me 返回的就是专页身份，绝不用个人账号身份发专页帖。小组用 groupPost（`audience.to_id=groupId`），专页时间线用 timelinePost（`audience.privacy EVERYONE`）。
- **调度归属**：只用立即发布路径，绝不用插件自己的 scheduledTasks 定时队列（alarm 每 0.5 分钟＋逾期 10 分钟过期＋多条之间随机等 45–60 秒，都不符合用户要求）；Muse 现有调度器仍是唯一主调度，到时间触发适配器执行一次立即发布；间隔仍按同专页 intervalBaseAt（上一条完整任务结束起算）；插件的多条 45–60 秒随机等待由 Muse 现有同专页间隔规则承接（同一调度器、同一 intervalBaseAt＋可配置间隔；如用户要字面 45–60 秒的间距，把该专页间隔设为约 1 分钟即可），不另起一套等待。
- **风险与失败处理**：这是插件一直在用的内部接口路径，Facebook 可能随时改 doc_id、限流或限制账号；适配器遇到 4xx/限流/账号受限/doc_id 失效等错误时立即停下、写清原始错误与任务编号、任务进人工状态，绝不重试刷请求、绝不绕过账号锁定。`classifyAdapterError` 分类：`rate-limited`（429/限流词）、`doc-id-invalid`、`account-restricted`（401/403/checkpoint/临时封禁）、`token-fetch-failed`/`upload-failed`/`graphql-error`/`no-story-url`，一律 `retryable:false`。风险说明落在三处：适配器文件头注＋`ADAPTER_RISK_NOTICE` 常量、界面能力说明（`capabilityNoticeText` 直接任务含风险句）、任务失败日志（stage/kind/jobId＋脱敏后原始错误）。
- **降级链**：输入无效 → 取令牌失败（不传图不发帖）→ 传图失败（不发帖）→ GraphQL 报错/4xx（不认成功）→ 读不到 `story.url` 或链接校验不过（不认成功），任何一步失败都返回 `{ok:false, stage, kind, error, needsManual:true, jobStatus:'needs_review', retryable:false}`，任务进 needs_review/人工状态。人工辅助流程（`ColorBgAssist`：复制文案、复制背景 ID、打开原图/导出原图、打开插件入口、显示专页与目标小组、发完登记真实链接）作为 fallback 保留，挂在任务详情里（彩色背景任务渲染，见第 9 项）。任何情况下彩色背景任务都不得使用本地拼接图发布。
- **排帖弹窗**：彩色背景帖文（④⑤）可选择发布方式，默认直接适配自动发布（主路径），人工插件辅助为降级选项；执行方式选“浏览器准备”时，彩色背景任务一律改走人工（createJobs 里强制，适配器没有“准备草稿”这一步，一执行就是真发布）。

### 7. 保留现有任务管理系统

后台定时调度器、同专页独立队列、可配置间隔、实时倒计时、账号独占锁、浏览器并发管理、防重复发布、浏览器自动关闭、发布记录与数据采集一律保留，未动逻辑。彩色背景只是新增发布能力，不破坏普通帖文功能。人工任务明确进 `awaiting_manual`（等待人工操作）新状态：已加入 `JOB_STATUSES`、`STATUS_MAP`（“等待人工操作”）、`JOB_TRANSITIONS`（draft/armed → awaiting_manual；awaiting_manual → posted/canceled/armed；awaiting_manual 不能直接变 running/needs_review）、`ui.jsx` 的 `statusNames` 与状态色标；不在 `DUE_STATUSES` 里，调度器永不派发，`scheduler.start()` 也不接受它；只能由人工在插件里发完后登记真实链接（`saveRecord` 直接标 posted）或取消（`updateJob` 白名单含 canceled）；改走直接适配须取消后重新排帖。

### 8. 修复自动链接回填

- 直接适配：成功响应读 `story.url`（＋story id），格式校验（必须是 facebook.com 的帖文/照片链接，复用 `validatePublishedLink`）后经 `buildLinkBackfill` 写入任务与记录，再走现有发布后核查。
- 网页提交路径不变：原有可靠的链接核查流程（信息流扫描＋点进候选帖文取表头链接＋像素核对）与人工回填（`records:save`，主进程 `saveRecord` 做位置一致、去重、防改写校验）继续有效。
- 保存实际帖文 ID、实际帖文链接、图片附件 ID（可取得时）、发布专页 ID、发布小组 ID、实际发布时间、发布任务 ID、发布确认状态；`savePublishedResult` 的 `contentSnapshot` 新增 `publishMode`/`bgStyleId`/`originalMediaId`（`mediaId` 字段保持原有含义不变，避免影响模式 ⑦ 的记录）。
- 禁止虚构链接。已提交过但结果无法确认的任务不得自动重复发布（`submissionAttemptedAt` 守卫、preparePost 入口拦截、`guardAgainstRepost` 均保留）。人工辅助流程里登记回来的链接要经过格式校验（`looksLikeFacebookPostLink` 输入提示＋主进程 `saveRecord` 权威校验）再写入。

### 9. 重新设计预览

- `ui.jsx` 新增 `PostPreview({post, page, background, view})`：信息流视图（专页头像＋名称；上方是样式 ID 对应的彩色背景＋逐字正文；下方是完整原始图片；点图切到照片详情）与照片详情视图（左侧只显示原始图片；右侧专页名称＋独立正文）。两个视图都绝不出现拼接长图；处处标注“软件模拟预览 · 不是真实发布结果”；背景预览图含水印时明确标注来源水印；正文用 React 原样渲染（逐字一致，不增删、不改措辞，支持拉丁/西里尔/中文/Emoji）。模式 ⑦ 才显示拼接图本身（标注为实际发布文件）。
- `Forms.jsx` 的合成图编辑器改名为“制作本地图片拼接（仅模式 ⑦）”；彩色背景模式进来先拦截（给“改为本地拼接模式 ⑦”入口，不画预览、不保存）；`PostEditor` 7 种模式下拉（手动选后不再自动变；删掉 bgId 时自动回落推导）；bgId 字段按模式改文案；历史拼接图红色警告＋“清除历史拼接图”按钮；“同时发正文”开关只在模式 ⑦ 出现；底部嵌入实时 `PostPreview`。
- `Publishing.jsx`：帖文库卡片改按模式标签展示，展示图走 `postDisplayThumb`（彩色背景帖文永远显示原始图片，不显示拼接图/拼接缩略图）；历史拼接图红色徽章＋说明；“合成图”按钮只在模式 ⑦ 出现，新增“预览”按钮（本地弹窗 `PostPreview`）；排帖弹窗左列改用 `PostPreview`＋模式/历史标记说明；任务详情接 `ColorBgAssist`（彩色背景任务渲染，含发布方式、风险/限制说明、六步人工流程、复制/打开/登记链接）。

### 10. 修复文字显示问题

- 根因已查实：V8.1.8 把带 Raz1ner 水印的预览图当背景底图、又在上面用本地 Canvas 重画了一遍正文，导致单词断开、文字重叠和 Raz1ner 异常字符。
- 新模型下正文由 Facebook 渲染，软件只做预览展示，预览里的文字与原始正文逐字一致（`createJobs` 彩色背景任务 `caption`＝原始正文逐字；适配器 `buildComposerVariables` 逐字转发，首尾空格/换行不动，单测锁定；`effectiveJobCaption` 彩色背景永远照发）。
- 背景预览素材的水印：raz1ner 目录预览图中央自带 "Raz1ner" 水印，已在背景图库与预览里标注“预览图含来源水印，仅供展示”，发布时不会出现（发布只发样式 ID，不上传预览图）。

### 11. 修复 V8.1.9 诊断中的软件异常

**(a) `ReferenceError: useRef is not defined`——已修。** 新诊断里 11:05:48、11:05:56、11:06:31 三次，V8.1.9。查实：`Settings.jsx` 第 2 行 React 导入只有 `{useState, useEffect}`，第 171 行用 `useRef`（autoSaveTimer）、第 184 行用 `useCallback`（autoSave）——V8.1.9 的热修复只补了 time.mjs 的 9 个名字，漏了这两个 Hook，配置中心在 V8.1.9 上仍然白屏（用户截图 4 就是这个报错）。修复：导入行改为 `import React, { useState, useEffect, useRef, useCallback} from 'react';`（该文件唯一改动）。并全面检查全部 React 组件的 Hook 导入（App.jsx、DateTimePicker.jsx、ErrorConsole.jsx、Insights.jsx、Management.jsx、main.jsx、Forms.jsx、Publishing.jsx、ui.jsx 均完整，无需补丁）。`tests/v819-settings-import.test.cjs` 已扩展 React Hooks 扫描——每个 .jsx 文件里用到的 Hook 必须在 react 导入里（两种 import 风格与 `React.useRef` 均识别）；已验证该测试在 V8.1.9 的树上失败（恰好 `Settings.jsx: uses useRef() WITHOUT importing it from 'react'` 与 useCallback 等价报错）、在 V8.1.10 的树上通过。

**(b) `ReferenceError: durationToDisplay is not defined`——无残留。** 新诊断里 10:47:44 那条是 V8.1.8 的旧错误（V8.1.9 已修）；全仓检查：只有 Settings.jsx 用它，导入已完整。

**(c) 发布后检查异常（新诊断 11:06:13）——已修，根因不是 acting ID 丢失。** 任务 task_3f6982c1-feee-44e0-afbf-d4e1b784f2ce，job_3a595f19-d3fe-4736-a1b3-d097f2c10f40，专页 106030242480926，小组 810326737386930，链接 `https://www.facebook.com/groups/810326737386930/posts/1718169503269311/`，submitted=true、linkSaved=true、writtenToDb=true，但 postcheck 报“发布后检查未通过 (author): 详情页作者不是目标专页”。查实过程（排除法）：
- 不是 acting ID 丢失：同一扫描的像素核对通过（pixel-near-match，meanDiff 1.617），而像素核对要求整篇扫描里至少一篇文章通过 `pageAuthorMatches`（含 acting ID 别名），用的是同一份 pageEntity；且同一份 pageEntity 在提交前已通过作者核对。
- 不是作者信息读不到：像素核对通过本身就证明真正帖文的作者信息当时可读且匹配。
- **真正原因：旧 `runPostPublishCheck` 只看 `detail.articles[0]`，而详情页第一篇未必是刚发的帖文**（分享、重复渲染或其他帖文区域会排在前面），于是把别人的文章当成待核对的帖文判了误判。
- 修复（只改 `browser.cjs`，`pageAuthorMatches` 本身正确、未动）：新增 `assessPostCheckAuthor(detail, link, pageEntity)`——先按表头链接定位刚发的帖文本身，找不到再取第一篇统一作者检查通过的文章，最后才用第一篇；正文＋图片以同一篇为准；新增 `authorEvidenceOf`（只有文章自身的作者链接/作者名才算作者证据；页面级 canonical 标识的是帖文本身，不是作者）。区分“作者确实不匹配”与“作者信息暂时没读到”：`authorUnknown`（选中文章无作者信息，或一篇都没扫到）→ `runPostPublishCheck` 最多重试 3 次（重新打开页面＋1.2 秒＋重新扫描，仅当页面已打开且扫描成功但无作者信息时；打开/扫描本身出错保持旧行为，避免叠加到 45 秒超时），仍读不到 → `author-unreadable` 错误（“详情页未读到作者信息（已重试 N 次）…”），绝不写成“作者不是目标专页”；作者证据完整但不匹配 → 作者失败。两种情况都进 needs_review，**绝不重发**。同一修复应用到 browser.cjs 里的另外两个同病灶调用点（提交核对的候选点进约 2082 行、`recheckPublishedLink` 约 2317 行）。身份核查本身没有取消：只有统一作者检查通过才算 authorOk；测试锁定：没有 actingId 且没有 fbName 时，身份作者链接仍判失败（凭显示名匹配是正确的既有行为，不是缺陷）。

### 12. 增加详细日志

每个彩色背景帖文任务记录（`buildPublishDetailLog`，13 项，字段名见 `logger.cjs` 的 `DETAIL_FIELDS` V8.1.10 新增段）：发布模式（`derivePublishMode`，A 路 7 种模式）、背景样式 ID、背景样式匹配结果（asset 预检明细，无预检记录时按同一口径重算，不编造）、原始媒体 ID（只取 `originalMediaId`，空即为空）、实际上传的素材类型与媒体 ID（只走 `pickVerificationAsset`：彩色背景用原图，模式 ⑦ 才用拼接图）、是否错误使用本地拼接图（模式 ⑦ 以外用了拼接图，或模式 ⑦ 没用拼接图）、正文是否独立发布（彩色背景恒为 `Boolean(job.caption)`）、发布能力检查结果（`task.preflight.{passed,failedStage}`）、发布结果及真实链接、数据库写入结果、发布后核查结果、浏览器资源释放结果。`finalizePublishTaskEnd` 在任务实际结束时记一次完整详情；适配器分支记“彩色背景直接适配结果”与“彩色背景直接适配链接回填”；`runPostPublishCheck` 完成日志补 `authorUnknown`/`articleIndex`/`matchedVia`/`authorEvidence`；`maybeAutoClosePostBrowser`/`applyCloseDecision` 日志补 `browserReleaseResult`（无 context 时记 `no-context`，不再记 `kept:no-context`）。异常记录具体错误原因、任务编号、源码文件、行号及原始异常堆栈（`logErrorDetailed`＋`buildDiagnosis` 已适配新字段，JSON 字段可解析回对象）。**不得输出账号密码、Cookie、内部会话令牌及其他敏感信息**（适配器日志脱敏见第 6 项；诊断导出 redaction 覆盖 private_key PEM、access/refresh token、密码）。

### 13. 验收标准

见 [TEST_REPORT_V8_1_10.md](TEST_REPORT_V8_1_10.md)。用户 11 项逐项通过/失败/未验证；两张真实截图明确写“未验证、需用户在 Windows 上用授权测试任务验证”，绝不声称彩色背景发布功能已经彻底完成。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/main/domain.cjs` | 7 种发布模式、字符串 bgId、历史拼接标记、按模式门禁、快照新字段、`postContentKey` 去 publishMode、`JOB_STATUSES`/`STATUS_MAP` 加 awaiting_manual、`createJobs` 写 colorBg/publishMethod（直接默认、人工进 awaiting_manual、review 强制人工） |
| `src/main/media.cjs` | 拼接只服务模式 ⑦；彩色背景调用 generateComposite/saveComposite 直接抛错；`checkCompositeReady` 彩色背景返回 `OK_BACKGROUND_MODE`；背景图库富化字段、`matchBackgroundById` 精确匹配、表格导入归一化 |
| `src/main/color-post-adapter.cjs` | **新增**：直接适配主路径（取令牌→传图→GraphQL 发帖→读链接），纯逻辑＋薄会话层，令牌只存内存 |
| `src/main/color-bg-publish.cjs` | 直接能力评估、直接/人工两种任务结构、链接回填、能力说明文案（含风险句）；人工 LIMITS 文案更新（不再说“没有自动发布路径”） |
| `src/main/browser-preflight.cjs` | `validateCompositeAsset` 加 publishMode 参数；`assessColorBgPreflight` 分流直接/人工 |
| `src/main/browser.cjs` | `pickVerificationAsset`/`derivePublishMode`/`buildPublishDetailLog` 按新模型重写；`checkAssetPreflight` 只验模式 ⑦；preparePost 开头跑能力检查；身份核对后接适配器分支；发布完成尾巴抽为 `completePublishedPost`（网页与适配器共用）；`resolveJobFile` 回退取原图优先；记录快照补新字段；postcheck 作者判定修复（`assessPostCheckAuthor`/`authorEvidenceOf`＋重试＋authorUnknown） |
| `src/main/logger.cjs` | `DETAIL_FIELDS` 新增 V8.1.10 段（13 项＋authorUnknown/articleIndex/matchedVia），`DETAIL_JSON_FIELDS`/`DETAIL_BOOLEAN_FIELDS`/`DETAIL_NUMERIC_FIELDS` 同步 |
| `src/main/scheduler.cjs` | `JOB_TRANSITIONS` 加 awaiting_manual |
| `src/main/imports.cjs` | 帖文模板加发布模式列；背景模板加预览图链接/分类/建议文字颜色三列＋别名 |
| `src/renderer/ui.jsx` | `statusNames` 加 awaiting_manual；`PostPreview`（信息流/照片详情双视图）；模式标签与镜像函数 |
| `src/renderer/Forms.jsx` | `PostEditor` 7 种模式；`CompositeEditor` 改名仅模式 ⑦；背景编辑器新字段 |
| `src/renderer/Publishing.jsx` | 帖文库按模式展示＋预览按钮；排帖弹窗 `PostPreview`＋发布方式选择；任务详情接 `ColorBgAssist` |
| `src/renderer/ColorBgAssist.jsx` | 匹配直接任务、原图取法修正、能力说明按方式分流（直接含风险句、人工为 fallback） |
| `src/renderer/Management.jsx` | `BackgroundsView` 新模型文案＋新字段展示 |
| `src/renderer/Settings.jsx` | 补 `useRef` 与 `useCallback` 导入（该文件唯一改动） |
| `package.json` / `package-lock.json` / `README.md` | 版本号 8.1.10 |
| `tests/v818-composite.test.cjs` | 7 个旧模型用例改写到新模型（④⑤ 不引拼接图、⑦ 才验拼接图） |
| `tests/v8110-postcheck.test.cjs` | 详情日志用例改到新模型（模式名、误用判定、原图 ID） |
| `tests/v8110-colorbg-publish.test.cjs` | 人工文案更新（不再说“没有自动发布路径”） |
| `tests/v817-scheduler.test.cjs` | 状态机转移表加 awaiting_manual |
| `tests/v8110-model.test.cjs` | **新增** 13 测试（模式推导、字符串 ID、背景字段、1102 条目录精确匹配、导入归一化、历史标记、快照、门禁、迁移） |
| `tests/v8110-colorbg-publish.test.cjs` | B 路 19 测试（能力评估、任务结构、链接校验、防重发、回填） |
| `tests/v8110-colorbg-adapter.test.cjs` | **新增** 24 测试（常量与插件一致性、三类响应解析、variables 逐字结构、令牌缓存、错误分类、日志脱敏、全流程与失败链、静态断言） |
| `tests/v8110-integration.test.cjs` | **新增** 8 测试（createJobs 分流、能力检查分流、validateCompositeAsset 按模式、状态机、调度器不派发人工任务） |
| `tests/v819-settings-import.test.cjs` | 扩展 React Hooks 扫描 |

## 未验证项

- **真实 Facebook 发布未验证**：无真实账号、不能登录发帖。直接适配的令牌获取、传图、发帖、链接回填、发布后核查、失败降级链，以及插件同时传背景与图片时背景是否保留，均需用户在 Windows 上用明确授权的测试任务验证。两张真实截图（信息流：上方彩色背景正文＋下方原始图片；照片详情：只显示原始图片、正文在右侧独立显示）仍需用户提供。
- **Windows 安装包**：NSIS .exe 在 Linux 上做不出来（已知事实，用户之前已接受自己跑 `build_windows.bat` 打包）；本版只核对 `build_windows.bat` 存在，不虚报安装包。
- **界面点击验证**：无显示器，Electron 界面未手动点过（`PostPreview` 切换、`PostEditor` 模式联动、`CompositeEditor` 拦截后的“改为 ⑦”回流、排帖弹窗发布方式选择、任务详情人工辅助组件需 Windows 上点一遍）。
- **真实 Chromium Canvas 渲染**：模式 ⑦ 的 `renderComposite` 未在 Electron/Windows 上测过（本版只改了调用门禁，渲染本身未动）。
- **背景预览图**：只实测打开了 `248623902401250` 一张，其余 1101 张未逐一打开；水印标注按目录规则统一处理。
- **发布后作者重试**：重试/author-unreadable 改写是纯函数单测覆盖，未在真实浏览器端到端跑过。
