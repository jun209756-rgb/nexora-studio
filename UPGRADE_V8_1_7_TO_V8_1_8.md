# Muse Publish V8.1.7 → V8.1.8 升级说明

> 版本：V8.1.8。在 V8.1.7 完整源码上改。之前已完成的功能全部保留：定时自动发布、链接回填、浏览器自动关闭、数据库及防重发机制均未动语义。
> 真实 Facebook 与 Windows 真机未验证（见文末）。

## 定案：合成功能做在软件内部（回答用户“插件能不能内置”的问题）

**合成功能必须做在软件内部——本地渲染成一张成品 PNG 文件，再像普通图片帖文一样上传。不要依赖“彩色背景帖子”插件，也不要把插件塞进发帖浏览器。**

理由：

1. **插件不产出图片文件，接不上上传流程。** 插件是在 facebook.com 页面里改编辑器 DOM 的（给帖文套一个 Facebook 原生彩色背景预设），它从不生成一张图片文件；而软件上传的是文件。二者没有接口可以对接。
2. **往发帖浏览器里塞扩展极不稳定。** 用 Playwright 给每个账号浏览器加载 unpacked 扩展，需要 persistent context + 启动参数，扩展 ID、Service Worker、存储都不稳定；自动化再去点扩展弹窗非常脆弱，一个 Facebook 页面改版就全断。
3. **DOM 改动无法被核对验证。** 浏览器里改 DOM 的效果，软件的图片相似度核对验证不了——出了问题分不清是插件没生效还是发帖失败。

实现方式三选一，本版选第 2 种：**Electron 隐藏窗口开本地空白页，用页面 Canvas 画好导出 PNG**。理由：Node 侧 Canvas/sharp 需新增原生依赖（node-canvas 需系统库编译、sharp 需下载二进制），且中文/Emoji 字体仍需系统字体兜底，并不比 Chromium Canvas 更可靠；第 2 种是本代码库已有模式（`image-tools.cjs` 的 `comparePublishedImage` 回退与 `videoThumbnail` 都用隐藏 BrowserWindow + Canvas），无新依赖，Chromium 自带拉丁/西里尔/中文/Emoji 系统字体回退，且与帖文库编辑器预览是同一渲染栈——预览所见即上传所得。插件只作视觉效果参考。

## 第 1 项：修复配置中心时间输入框

### 真因查实（4 点）

- (a) **单位切换丢值**：15 秒切到毫秒单位仍是 15，变成 15 毫秒。
- (b) **输入框过窄**：数字框 + 单位下拉 + “15 秒”按钮三件套挤在两列表单里。
- (c) **唯一保存入口是提交按钮**：改了不点“保存发布任务设置”就不生效。
- (d) **非法值静默变 0**：`waitToMs` 返回 null → 钳制得 0；`Number('')===0`，空串被当成 0 毫秒。

### 修法

- 界面只用秒/分钟两种单位（毫秒只作内部存储），单位切换按毫秒换算数值；数字框固定 132px 宽，可直接输数字，支持键盘上下调整。
- 改后自动保存：输入防抖 500ms 自动保存，失焦立即保存；非法输入不保存、失焦恢复已保存值。
- 8 项独立设置齐全：页面加载超时时间（默认 15 秒）、发布前内容检查时间上限（默认 5 秒）、发布前内容检查数量（默认 3 条，1–20）、发布前人工预览时间（新，默认 0=不预览）、发布后结果检查时间上限（默认 45 秒，见下）、发布后人工查看时间（新，默认 0=不查看）、同一专页默认发布间隔（15 分钟）、任务完成后自动关闭浏览器（开关）。
- 前端配置真正传给后台：`browser.cjs` 每次任务实时读 `state().settings`，`main.cjs` 的 `settings:save` 实时处理，改后立即生效，不重启；持久化走 `store.settings`，重启保留。
- **集成定案（默认值）**：发布后结果检查时间上限的默认值定为 **45 秒**，不是 A 路初稿的 15 秒。因为 8.1.7 的链接确认轮询就是 45 次 × 1 秒；15 秒会缩短慢帖的确认等待。视频任务仍固定约 3 分钟（180 次），不受此上限缩短。`time.mjs` 与 `domain.cjs` 的默认值已统一为 45000，界面提示同步改为 45 秒。
- **集成补齐**：3 个新键 `preflightManualPreviewMs` / `postPublishCheckWaitMs` / `postPublishManualViewMs` 已加入 `domain.cjs` 的 `SETTINGS` 白名单、`defaultState()` 默认值（0 / 45000 / 0）与保存钳制（人工等待 0–30 分钟，检查上限 0–120 秒）；未补之前 `settings:save` 会拒收这三个键。

改动文件：`src/renderer/Settings.jsx`、`src/renderer/time.mjs`、`src/main/domain.cjs`、`src/main/browser-preflight.cjs`（新增 `clampPostPublishCheckWaitMs` / `DEFAULT_POST_PUBLISH_CHECK_WAIT_MS`）。

## 第 2 项：重新调整专页排帖页面布局

从上到下：①页面标题 + 安排新帖文按钮；②紧凑的任务统计卡片一行（等待定时、正在执行、待核查、已发布、发布失败，数字 + 小标签）；③任务筛选、搜索、批量清理、启动和暂停操作；④排帖任务列表（flex 布局，占页面主要高度）；⑤后台调度器详细状态（放页面底部，默认折叠，展开后 V8.1.7 的 13 项数据一项不删）。

页面顶部只保留一行摘要条：调度器运行状态、下一条任务时间、距离下一条任务开始的倒计时、暂停/恢复调度按钮。纵向大面板已删。保持 macOS 风格，减少空白。

改动文件：`src/renderer/Publishing.jsx`（只改 ScheduleView，帖文库卡片未动）、`src/renderer/styles.css`、`src/renderer/ui.jsx`、`src/main/scheduler-panel.cjs`（counts 加 `posted`，新增倒计时派生）。

## 第 3 项：重新定义同一专页的发布间隔

### finishedAt 写点核查结论（已查实）

- `finishedAt` 写在 `browser.cjs` 的 `savePublishedResult` 里（链接写入数据库时），在浏览器关闭之前。所以 **8.1.7 的间隔实际从“链接写入”起算，比要求早几秒到几十秒**（浏览器关闭耗时）。
- 8.1.8 的做法：新增字段 `intervalBaseAt`，不复用 `finishedAt`。`intervalBaseAt` = 发布完成 + 链接写入 + 发布后检查完成 + 浏览器关闭并释放资源完成的那一刻，由 `browser.cjs` 的 `finalizePublishTaskEnd` 在 `runTask` 的 `maybeAutoClosePostBrowser` 完成后写。关闭 / 保留 / 关闭失败都算任务结束（否则浏览器被合法保留时，下一条永远等不到起算点）；之后的重新核查（recheck-link）不移动起算点（只写一次）。
- `findPageIntervalBlocker`（`scheduler.cjs`）与面板 `findIntervalReadyAtMs`（`scheduler-panel.cjs`）起算点优先级统一为 `intervalBaseAt` > `finishedAt` > `published`；没有 `intervalBaseAt` 的旧任务回落到 `finishedAt`/`published`，不丢间隔。新增纯函数 `intervalReadyAtMs(baseMs, intervalMinutes)`。
- `intervalBaseAt` / `delayUntil`（放行时刻）持久化到 job 行，重启后继续等间隔。面板下一条任务的倒计时按 `delayUntil`（`nextJob.readyAtMs`）算，不再对等待间隔的任务显示“已到期”。

### waiting_interval 与派发（修掉一个 8.1.7 真实缺陷）

- 状态机：`waiting_interval` 已在 `JOB_STATUSES` 中。到期但被间隔拦住的任务置为 `waiting_interval` + `delayReason` + `delayUntil`，不改 `time`、不跳过，原地等 `readyAt`，到了由 tick 自动派发。即使下一条已超过原定发布时间，也必须等满间隔，不跳过。
- 缺陷：8.1.7 领取时保持状态不动，`waiting_interval` 任务间隔到了再 tick 时，真实 `browser.prepare` 只接受 queued/paused/failed/armed/awaiting_review，会抛“此任务当前不能重新准备”，间隔到的任务永远派发不出去（V8.1.7 的 fake prepare 不拦状态，测试没抓住）。8.1.8 领取时把状态置回 `armed`（`waiting_interval`/`queued` → `armed` 均为合法转移），同时 `prepare()` / `preparePost()` 的非提交路径也接受 `waiting_interval`（提交仍要求 armed/running）。
- 同专页多账号共用统一队列（`pageQueueKey` 只看专页 ID），不同专页独立队列；1–50 并发与同账号独占不变（`browser-queue.cjs` 未动语义）。

改动文件：`src/main/scheduler.cjs`、`src/main/scheduler-panel.cjs`、`src/main/browser.cjs`（终态写点）、`src/main/domain.cjs`（状态/间隔字段）。

## 第 4 项：完善发布前和发布后的浏览器检查流程

整个任务分为四个阶段，`job.phase` 记录当前阶段：`preflight` → `publishing` → `postcheck` → `closing` → `done`；失败后重新 prepare 可回 `preflight`，`done` 是终态；非法转移抛错。A 路阶段文案直接读该字段。

### 发布前检查（`browser-preflight.cjs`，在已有 staged checks 上补齐）

- 新增 `asset` 阶段（最先跑，不需要浏览器）：`bgId` 已指定但 `assetComposite` 为空即停，报错“已指定背景图ID但未生成合成图……不得用原图代替”；合成图须存在（`media.exists()`）且文件头可解码（PNG/JPEG/WebP/GIF，`sniffImageMime`）。检查在 `preparePost` 的 `resolveJobFile` 之前跑，因为 `resolveJobFile` 的 `ensurePost` 兜底可能用原图代替。
- 其余已有检查保留：首页及专页登录状态、专页身份/权限/页面加载、打开目标小组或专页、近期相关帖文/小组规则/重复内容、必要时打开帖文详情实际核对、确认目标位置与待发布素材正确再发布。

### 发布后检查（新增 `postcheck` 阶段）

在链接确认成功后、关闭浏览器前执行（`runPostPublishCheck`）：打开刚发布的实际帖文详情，检查发布身份、正文及图片是否完整、真实链接能否打开、是否存在等待小组审核（`pendingApproval`）；图片比对复用现有像素匹配（`media.verifyPublishedImage` + `pixelConfirms`），不新发明算法。判定是纯函数 `decidePostCheck`。检查结果写入运行日志与 job 行（`postcheckDurationMs` / `postcheckPassed` / `postcheckError`）。

### 人工预览 / 人工查看

- 设置键 `preflightManualPreviewMs` / `postPublishManualViewMs`（A 路加，默认 0=不等待，上限 30 分钟，`clampManualWaitMs`）。检查全部通过后暂停，等人工在浏览器里检查首页/专页/小组；提前完成走 `jobs:finish-preview` IPC（服务方法 `browser.finishManualWait` / `finishPreview` 已就绪，主进程与 preload 白名单已由总协调接线）；超时自动继续。只等人工检查，不做无意义浏览、随机点击或模拟真人活动。
- 全部必要检查完成后，再按设置关闭浏览器。

### 绝不重发

- 已发布成功但发布后检查异常的任务，改 `needs_review`（`postcheckPassed:false` + `postcheckError`），浏览器按 `needs_user` 保留供核对，绝不再次发布同一条帖文。提交过的 job 绝不能再进 `prepare`（`submissionAttemptedAt` 拦截）。
- 为此 `domain.cjs` 两处豁免（只认 `submissionAttemptedAt`，不认状态）：`mergeDuplicateJobs` 不取消该任务，`validateState` 的“同一位置已发布” throw 豁免该任务；否则该任务会让整个数据库无法加载（实测：豁免前 `validateState` 直接 throw）。
- 另修：`savePublishedResult` 会立刻把任务标 `succeeded`，导致检查还在后台跑时任务已显示成功；8.1.8 在保存链接后把任务改回 `running`，检查通过后再标 `succeeded`。

改动文件：`src/main/browser-preflight.cjs`、`src/main/browser.cjs`、`src/main/domain.cjs`、`src/main/logger.cjs`、`src/main/main.cjs`（`jobs:finish-preview` 接线）、`src/main/preload.cjs`（白名单）。

## 第 5 项：增加排帖任务实时倒计时

- 每条等待任务的状态区显示实时倒计时，如“等待定时：00:23:45”“等待专页间隔：00:02:35”，以及阶段文案（正在进行发布前检查 / 正在上传素材 / 正在发布 / 正在获取帖文链接 / 正在进行发布后检查 / 正在关闭浏览器 / 已发布）。
- 倒计时每秒更新：本地 1 秒 tick 只重渲染，显示值一律从调度器下发的真实时间派生（`job.time` / `job.delayUntil` / `nextJob.readyAtMs`），不是前端自己起的独立计时动画。
- 顺延任务自动更新预计开始时间（`readyAt` > `delayUntil` > `time`）；列表同时保留原计划时间，顺延时显示“预计 …”。
- 已到期但因账号占用/浏览器资源不足等不能启动的任务，显示具体等待原因（`job.delayReason` / 调度器 blocked 原因），**永不显示 00:00:00**。

改动文件：`src/renderer/Publishing.jsx`、`src/renderer/time.mjs`（倒计时与阶段文案纯函数）、`src/renderer/ui.jsx`（`CountdownText` / `JobCountdown`）、`src/main/scheduler-panel.cjs`。

## 第 6 项：彻底修复背景图ID与合成图功能（本次重点）

### 断点查实结论

- **bgId 是 Facebook 彩色背景预设 ID（`text_format_preset_id`）**，插件源码证实；但 8.1.7 的 `browser.cjs` 里 bgId 只出现在记录快照，从不进入发布流程。
- **背景图库存在**：`state.backgrounds` + `assets/background_catalog.json`（1102 条公开 ID→图片映射，来源 raz1ner color.json，与插件包内同源；图片按需下载，不在包内复制）；`resolveBackground` 精确匹配，找不到抛错，绝不随机选其他背景。
- **根本断点**：没有任何代码在保存/同步/排帖时调用 `resolveBackground` 或生成合成图——合成图只在手动打开 CompositeEditor 时才画。所以**只填 bgId 必然发成普通正文+原图，bgId 被静默丢弃**。
- **caption 重复**：`createJobs` 写 `job.caption = post.foreign`，与图上文字是同一份，此前无开关。
- **发布匹配**：`resolveJobFile` 本就优先合成图，但像素核对只在正文为空时运行，合成图任务默认 caption 非空，像素核对从不运行。

### 修法

- **自动生成链路**：填了 bgId 的帖文在同步后自动生成合成图（`media._syncPost` 钩子 → `generateComposite`；失败只记 `post.compositeError`，同步不失败、不改发原图）；渲染本身由本地隐藏窗口 Canvas 完成（`image-tools.renderComposite`，见定案第 2 种）。
- **渲染规则**：上半部分按 bgId 取对应背景图，文案自动居中、自动换行，字号放不下时自动缩小（最小 20px，仍放不下抛错，不溢出边缘）；支持拉丁/西里尔/中文/Emoji，`document.fonts.check` 缺字时明确抛错，不静默画方框；文字颜色支持自动（按背景平均亮度选白/深色）与手动；下半部分用原始帖文图片，保持完整，不裁剪、不拉伸，上下宽度一致（1080px），自然衔接不留白边。最终纵向合成为一张完整 PNG 上传。
- **默认不发重复正文**：新增开关 `publishCaptionWithComposite`（默认关）。关时合成图任务的 `job.caption` 为空，正文不重复图上文案；开时照发。老任务（开关为 `undefined`）保持原样，不自动改行为。
- **门禁**：`createJobs` 有 bgId 无合成图即抛错，绝不静默发原图；`checkCompositeReady`（存在、可解码、与快照校验和一致）供发布前检查调用。

改动文件：`src/main/media.cjs`（`generateComposite` / `saveComposite` / `clearComposite` / `checkCompositeReady` / `compositeDiagnostics` / 背景精确匹配）、`src/main/image-tools.cjs`（新增 `renderComposite`）、`src/main/domain.cjs`（开关、门禁、快照）。

## 第 7 项：增加合成图编辑及预览功能

在现有 CompositeEditor 基础上补齐：帖文库每条帖文卡片有明显的“合成图”按钮；点开编辑窗口，左侧设置（背景图ID、背景图片选择器、背景文案、字体、字号、文字颜色、文字粗细、文字行距、上下边距、背景区域高度、原始帖文图片），右侧实时显示完整合成图预览，底部（重新生成、保存合成图、下载合成图、恢复原图、使用合成图安排发布）。

- 保存后帖文库缩略图显示最终合成效果，并标记“已生成合成图”（绿标）；有 bgId 但未生成时显示“背景图未生成”橙标 + 拦截提示。
- 必须保留原始素材：`compositeMedia` 与 `mediaId` 分开存，`clearComposite`（恢复原图）恢复原缩略图，不用合成图覆盖原始图片文件。
- 未做的一点（照实说明）：“使用合成图安排发布”一键直达未做——目前保存后 toast 引导点“排帖”；直达需把排帖入口状态上提到 App 级，改动面大，本版未接。

改动文件：`src/renderer/Forms.jsx`（CompositeEditor 全面升级、帖文表单开关与状态提示）、`src/renderer/Publishing.jsx`（只改帖文库卡片）、`src/main/main.cjs` + `src/main/preload.cjs`（`media:generate-composite` / `media:clear-composite` 接线）。

## 第 8 项：确保发布时真正使用合成图

完整链路已打通：背景图ID → 匹配背景图库 → 读取背景图片 → 绘制文案 → 拼接原始图片 → 保存合成图 → 排帖任务引用合成图 → 上传最终合成图 → 发布结果核对。

- 排帖任务保存最终使用的素材文件信息：`job.assetComposite` + `assetCompositeSha256` / `Width` / `Height` + `assetKind`（`composite` / `original` / `text`）快照。
- 发布前检查合成图是否存在、能否正常解码、是否与任务快照一致（`checkCompositeReady`，含真实 sha256 比对）；不一致即停任务并显示具体错误原因，不得悄悄用原始图片代替。
- 已提交的历史任务不得自动修改素材或重新发布（快照冻结 + `submissionAttemptedAt` 拦截）。
- 发布结果的图片相似度匹配必须用实际上传的合成图核对：新增 `pickVerificationAsset`（合成图优先，已导出），`resolveJobFile` 改走它，合成图丢失抛专属错误；取图成功记“排帖引用素材”日志。
- **集成修掉的门控 bug**：像素核对的门控原来是 `!comparableCaption(caption)`，其中 `caption` 含 promo——合成图任务即使正文为空、只要填了 promo，核对仍跳过。8.1.8 把三处门控（提交后核对、发布后检查、recheck-link）改成只看去掉 promo 后的正文（`captionWithoutPromo`），无正文（或仅有 promo）时像素核对正常跑；正文校验本身仍用完整 caption（含 promo）。

改动文件：`src/main/browser.cjs`（`pickVerificationAsset`、三处门控）、`src/main/domain.cjs`（快照字段）、`src/main/media.cjs`（`checkCompositeReady`）。

## 第 9 项：参考现有彩色背景帖子插件

- 用户授权解包 `Extensions.7z` 成功（apt 无 p7zip-full，改用 venv + py7zr）。注意：**任务给的 ID 首字母是 j，7z 内实际目录是 `ijmlipdibfcfpcnkkkfgkjmajdilgpja`（首字母 i）**，版本 2.0.2，作者 Raz1ner。
- 插件**不做任何图片合成**——走 Facebook 原生 `text_format_preset_id`，包内无背景图片，背景来自 raz1ner color.json（与本地 `assets/background_catalog.json` 同源）。只参考了语义与映射，未抄代码，未复制任何 token 逻辑。
- 结论见文首定案：插件只作视觉效果参考，合成功能做在软件内部。

## 第 10 项：增加详细合成图及任务诊断日志

日志新增（`logger.cjs` 只加字段，不改格式；`media.compositeDiagnostics` 结构化诊断）：

- 合成图：帖文ID、背景图ID、背景素材匹配结果、背景图片加载结果、文案渲染结果、原始图片尺寸、合成图片尺寸、合成图保存结果、排帖实际引用的素材、上传素材类型、发布后的图片核对结果。
- 任务阶段：发布前检查实际耗时、发布后检查实际耗时、任务实际结束时间（`finishedAt` / `intervalBaseAt` / `nextReadyAt`）、同专页间隔开始时间、下一条任务预计启动时间、浏览器关闭结果（`closed` / `kept:<原因>` / `failed` / `no-context`）。
- 所有错误保留具体原因、时间、任务ID、源码位置和异常堆栈，不得泄露账号凭据（沿用既有脱敏）。

改动文件：`src/main/logger.cjs`、`src/main/media.cjs`、`src/main/browser.cjs`、`src/main/main.cjs` + `src/main/preload.cjs`（`media:composite-diagnostics` 接线）。

## 第 11 项：实际测试

测试结果见 `TEST_REPORT_V8_1_8.md`。全套 532 个测试，528 通过、0 失败、4 跳过（既有跳过）；新增 v818 测试 46 个全部通过；`build:ui` / `check` / `selftest` 通过。本地模拟测试优先；真实 Facebook 发布测试只用用户授权的测试任务（本版未做）。

## 集成时总协调修掉的问题

- **A/B 键名不一致**：B 路读 `postCheckManualViewMs`，A 路保存的是 `postPublishManualViewMs`——已统一为 A 路的键名（`browser.cjs` 读取处与注释已改）；`postPublishCheckWaitMs` 的默认值定为 45 秒（见第 1 项），A 路测试断言同步更新。
- **渲染器未接入**：C 路的 `image-tools.renderComposite` 函数已写入 `src/main/image-tools.cjs`（函数体按 C 路 notes 原样接入）；4 个 IPC（`media:generate-composite` / `media:clear-composite` / `media:composite-check` / `media:composite-diagnostics`）与 `jobs:finish-preview` 已在 `main.cjs` 接线、`preload.cjs` 加白名单。
- **像素核对 promo 门控**：见第 8 项，三处门控改成去 promo 后判断。
- **A 路 notes 文件丢失**：A 路称写了 `/tmp/v818-laneA-notes.md`，但该文件在集成时不存在；3 个新键的白名单/默认值/钳制由总协调直接按 `Settings.jsx` 与 `time.mjs` 的实际代码补齐，并用真实 store 冒烟验证通过（保存 300000/999999/-5 → 300000/120000/0；未知键仍拒绝；`renderComposite` 为函数）。

## 未验证项清单（未虚报）

- **真实 Facebook 发帖未验证**（未登录、未发帖）：四阶段、发布后检查、人工预览/查看、合成图端到端发布、间隔队列的真实浏览器行为，需用户在 Windows + 真实账号上用指定测试任务验证。
- **Windows 安装包未在本机生成**：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包；`build_windows.bat` 已核对存在，需用户在 Windows 上运行（用户上次已接受自己打包）。
- **Electron 界面人工检查未完成**：本机无显示器，启动报 `Missing X server or $DISPLAY`；托盘、状态面板、倒计时、合成图编辑器只由构建 + 单元测试覆盖。**真机 Chromium Canvas 渲染（`renderComposite`）尚未在 Electron/Windows 上实测**——本地只验证了版式纯函数与字体覆盖（fc-list 实测中文/西里尔/Emoji 字体均存在）。
- “使用合成图安排发布”一键直达未做（见第 7 项）。
- `logErrorDetailed` 的 `sourceLine` 仍为 null（用 `sourceFile` + 函数名 + phase 定位）；`queued` 与 `needs_review` 的前一条任务不阻塞后一条（`PAGE_BLOCKING_STATUSES` 语义未变）。
