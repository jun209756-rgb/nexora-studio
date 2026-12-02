# Muse Publish V8.1.4 升级说明（V8.1.3 → V8.1.4）

> 在 V8.1.3 完整源码上改。先关掉所有旧窗口再装新版，打开后先看右上角版本徽标是 **V8.1.4** 再跑任务。
> **本版未在真实 Facebook 账号和 Windows 上实测**（见文末“未验证清单”）。不要用本版直接跑重要排帖，先在 Windows 上跑通一次测试任务。

## 0. 本次改动一览

| # | 任务 | 结论 |
|---|---|---|
| 1 | 全软件 macOS 风格 | 完成（代码+单元测试；真机界面未验证） |
| 2 | 帖文库/排帖左右双栏 | 完成（代码+单元测试；真机界面未验证） |
| 3 | 导航“专页排帖 / 帖文库”上下交换 | 完成：帖文库在上，专页排帖在下（解读见 §3） |
| 4 | 全软件缩放 Ctrl+滚轮 / Ctrl± / Ctrl+0 | 完成（Electron 原生缩放；真机手感未验证） |
| 5 | 发帖后取链接核心故障 | 完成（像素门限、作者统一、基线、重新核查链接；真实发帖未验证） |
| 6 | 配置中心浏览器并发数量 | 完成（真正全局队列；真实多浏览器并发未验证） |
| 7 | 专页头像可视化选择 + 绑定账号 bug | 完成（根因已查清，见 §7） |
| 8 | 发布完成后自动关闭浏览器 | 完成（默认开；真实浏览器关闭未验证） |
| 9 | 取消发帖过程弹窗干扰 | 完成（审计见 §9） |
| 10 | 彻底修复排序 | 完成（数值/日期比较；真机点击未验证） |
| 11 | 强化详细错误日志 | 完成（结构化字段+脱敏；真实场景未验证） |
| 12 | 保留原有功能与数据 | 完成（数据库结构未变，state version 仍为 8，无需迁移） |
| 13 | 测试验收与打包 | 完成（见 TEST_REPORT_V8_1_4.md；Windows 安装包需在 Windows 上跑 build_windows.bat 生成） |

数据库结构没有变：只新增了带默认值的设置项（`zoomFactor`、`maxBrowsers`、`autoCloseBrowserAfterPost`），旧库靠 `defaultState` 补全；新增的任务状态 `rechecking` 在旧库迁移时回到 `needs_review`。state version 仍为 **8**，不需要迁移脚本。

## 1. 全软件改成 macOS 风格

改动文件：`src/renderer/styles.css`（末尾追加 V8.1.4 macOS 覆盖层，原规则保留）。

- 色板：正文 `#1d1d1f`、次要文字 `#6e6e73`、细边框 `#e5e5ea`、系统蓝 `#007aff`、底色 `#f5f5f7`。在 V8.1.3 整体加深（×0.82）的基础上统一，不回退任何颜色。
- 顶栏/侧栏/弹窗遮罩半透明磨砂（`backdrop-filter: blur(20px)`）；卡片圆角 12px、细边框、柔和阴影。
- 留白收紧（顶栏 65→56px、内容区 padding 30→22px 等），提高空间利用率。
- 防溢出：宽弹窗 `max-width: min(960px, calc(100vw - 40px))`，另有 1250/1050/850px 三档防溢出规则。

## 2. 帖文库 / 排帖改左右双栏

改动文件：`src/renderer/Publishing.jsx`（`SchedulePostModal`、帖文库卡片排帖按钮）、`src/renderer/ui.jsx`（Modal 增加 `submitVariant`/`submitStyle`/`submitDisabled`；Media/Avatar 增加 `onImageError`）。

- 排帖弹窗改为左右双栏。左栏：帖文缩略图（`contain` 完整显示）、全文正文、中文翻译、导入日期、已发布次数、进行中排帖数、素材同步状态徽章。右栏：专页选择、账号、发布位置、时间/间隔/方式、汇总。一眼可见每条帖文由哪个专页发、发到哪个小组、哪些位置已发布。
- 排帖提交按钮放大到 48px 高、14px 字；颜色区分：蓝色 primary = 可创建排帖；不可创建（未选专页/无账号/无可用位置）时禁用变灰。各位置状态徽章：绿=已发布、蓝=发布中、橙=已排帖·待发布/待核查、红=发布失败；已排/已发布位置禁用勾选，已发布链接直接显示并可点“打开链接”。
- 帖文库卡片上的“排帖”按钮由 `small` 改为 `primary`（加大+蓝色）。
- 一帖一任务、永不重发规则未动：`domain.cjs` 的 tuple 去重逻辑不变，界面上非空闲位置禁用选择。

## 3. 导航“专页排帖 / 帖文库”上下交换

**解读说明（按任务要求写明）：** 用户第三张截图是左侧导航栏小图，上面是“专页排帖”、下面是“帖文库 12”。按“核心常用放上面”的要求交换后：**帖文库在上，专页排帖在下**。

**实际代码位置：** 导航顺序的定义就在 `src/renderer/App.jsx` 顶部的 `groups` 数组（不是别处），第一组改为 `工作区概览 → 帖文库 → 专页排帖`。只换了顺序，路由与入口未动。

## 4. 全软件缩放（Ctrl+滚轮 / Ctrl± / Ctrl+0）

改动文件：新增 `src/main/zoom.cjs`；`src/main/domain.cjs`、`src/main/main.cjs`、`src/main/preload.cjs`、`src/renderer/ui.jsx`、`src/renderer/Settings.jsx`；测试 `tests/v814-zoom.test.cjs`（20 个）。

- 优先用 Electron 原生机制：主进程 `webContents.setZoomFactor()` 应用并持久化；建窗时恢复已保存的缩放；dispatch 增加 `zoom:set` / `zoom:step` / `zoom:reset`；键盘快捷键走主进程 `before-input-event`（Ctrl/Cmd + / − / 0，含 `=` / `_` 键）。
- Electron 没有滚轮缩放原生快捷键，所以 Ctrl/Cmd+滚轮走渲染端非被动 wheel 监听调 `zoomStep`，缩放本身仍由主进程原生执行。
- 范围 60%–175%、步进 5%、默认 100%；超范围钳制、非 5% 倍数取整到最近步进、非法值回退 100%。
- 配置中心新增独立缩放卡片：下拉 60–175%（步进 5%）、−5%/+5% 按钮、恢复 100%、显示当前 %，改动即保存（立即生效且重启保持）。
- **旧 `uiScale` 统一处理（不再留两套缩放）：** `zoomFactor` 为唯一缩放源；旧 `uiScale` 只作迁移输入（有 `zoomFactor` 时以它为准；只有 `uiScale` 时按 `uiScale/100` 折算，100/110/125/150 → 1.0/1.1/1.25/1.5）；迁移后删除 `uiScale` 键，不再写回磁盘。渲染端在 Electron 内绝不同时设 `body.style.zoom`（只在无 `window.muse` 的浏览器预览里作兜底），不存在 150%×125% 叠加。`normalizeLegacyState` 修了一个真问题：旧备份导入时默认 `zoomFactor: 1` 会盖掉 `uiScale` 迁移，现先删默认再转换。

## 5. 发帖后取链接核心故障（最重要）

先读了用户新日志 `pasted-text-5.txt` 与 `pasted-text-6.txt`，根因与修复如下。

改动文件：`src/main/image-tools.cjs`、`src/main/browser-identity.cjs`、`src/main/browser-selectors.cjs`、`src/main/browser.cjs`、`src/main/domain.cjs`、`src/main/scheduler.cjs`（仅重启恢复分支）、`src/main/main.cjs`、`src/main/preload.cjs`、`src/renderer/ui.jsx`（任务类型显示名）、`src/renderer/Publishing.jsx`（总协调补接“重新核查链接”按钮）；测试 `tests/v814-link-verify.test.cjs`（10 个）。

### 5.1 像素阈值过严（主因）

两个纯图片任务（job_b802fe8d 目标小组 1441071966691325，候选 `.../posts/2364648641000315/`；job_019a453c 目标 836719512515487，候选 `.../posts/1127954973391938/`）在信息流里候选 authorMatched=true（acting ID 100092016173950）、mediaCount=1、recent=true、新目标链接，只因像素核对 meanDiff≈4.13、outlier≈0.06–0.09、maxTile≈8.3–8.7 被判 `pixel-difference` 拒绝。Facebook 会重压缩 WebP，阈值过严是主因。

修复（`image-tools.cjs` 的 `compareImagePixels`）：

- 一级通过：meanDiff≤8 且 outlier≤0.20 且 aspectDiff=0。
- 二级确认 `nearMatch`（`matchTier:'pixel-near-match'`）：作者+目标+近期+单图已证的前提下，meanDiff≤10 也通过（信息流 method `verified-author-recent-new-image-near-match`，详情页 `opened-post-image-near-match`）。
- meanDiff>10 仍拒绝。像素数值（meanDiff/outlier/maxTile/aspectDiff/decoder/reason/matchTier）记入“纯图片核对”日志、“点进后未通过核对”日志和 `needs_review` 候选记录。

### 5.2 详情页作者核对与信息流不一致

同一候选点进详情页后报 `authorOk:false captionOk:true`。修复：`browser-identity.cjs` 新增统一作者核对 `pageAuthorMatches`，接受 stored Page ID（106030242480926）、acting ID（100092016173950）、专页短链（取自 stored URL，如 Saintvasilije02）、Facebook 显示名 `fbName`（如“Манастир Тумане у мом срцу”）中任一匹配；stored 中文名不作别名。信息流与详情页的作者判断统一改用它，删掉详情页的独立内联实现。`articleScan` 增加 `authorNames`；`recentTime` 放宽到提交后 15 分钟内（秒/分钟/塞尔维亚语分钟均覆盖）。

### 5.3 基线不完整，旧帖混进候选

提交前信息流只加载 3 条帖文（baselineLinkCount=5），提交后变 13 条，post-submit-new 候选里混入本来就存在、只是之前没加载出来的旧帖（log 6 里 3 个候选中 2 个 recent=false 且作者不匹配）。

修复：提交前基线至少滚动加载 2 次（`baselineScrolls` 记入日志，`beforeLinks` 按 `samePost` 去重；新增 `mergeArticleScans` 按首个表头链接去重合并滚动扫描）；`pendingPostCandidates` 过滤掉“非近期且作者不匹配”的候选；候选必须 recent（提交后 15 分钟内）或像素匹配才列为待核查候选。

### 5.4 纯图片帖不要求正文；新增“重新核查链接”

- 纯图片帖不要求正文；用作者身份+目标位置+媒体内容+发布时间+实际链接综合核对。候选无法可靠确认时保存候选链接并允许人工核查回填（已有的 `needs_review` 机制保留：任务详情里逐个核对/回填/重新核查链接，不重发）。
- 新增“重新核查链接”操作：`jobs:recheck-link`（dispatch + preload 白名单已接；排帖列表与任务详情里的按钮由总协调补接）。`domain.cjs` 增加 `beginRecheck`（needs_review→rechecking，含已提交校验与已有记录拦截）与 `failRecheck`（rechecking→needs_review）；`JOB_STATUSES` 增加 `rechecking`，legacy 迁移把中断的 `rechecking` 回到 `needs_review`。`browser.cjs` 新增 `recheckLink`：只读复用核对流程（信息流证据须为近期候选、像素核对、逐个打开已存候选核对），不经过 composer、不调用发布；失败只回 `needs_review`、绝不重发；任务分发、去重、取消/退出时 `rechecking` 均回 `needs_review`。
- 注意：任务原文写 `needs_review → rechecking → confirmed`；实现为 `rechecking → posted`（经既有 `savePublishedResult` 保存链接后为 `posted`），未新增 `confirmed` 任务状态，避免冲击状态机、调度器与界面状态名。
- 禁止虚构链接、禁止错认他人帖文、禁止因取链失败自动重发——以上均由上述逻辑保证。
- 收尾时修了旧测试 `tests/browser-state.test.cjs` 的 2 个失败：基线改成 3 次扫描后，旧测试的 2 条 canned 扫描会在基线阶段就把新帖“见过”，导致 `already-present-before-submit`；已把两处测试的扫描补成 3 条空扫描 + 新帖扫描（`browser-state.test.cjs` 现 22/22 通过）。

## 6. 配置中心“最大同时运行浏览器数量”（真正全局队列）

改动文件：新增 `src/main/browser-queue.cjs`；`src/main/browser.cjs`、`src/main/scheduler.cjs`、`src/main/domain.cjs`、`src/main/main.cjs`、`src/main/preload.cjs`、`src/renderer/Settings.jsx`、`src/renderer/App.jsx`（总协调补接任务中心队列摘要）；测试 `tests/v814-queue.test.cjs`（12 个）。

- 设置：配置中心“时间与发布偏好”加“最大同时运行浏览器数量”（数字框 1–10，附 1/2/3/5 快捷按钮，改动立即生效），默认 **2**；`clampMaxBrowsers` 钳制 1–10，非法值回落默认 2。`maxBrowsers` 每次 pump/submit 都从设置重读，改配置不用重启。
- 队列设计（`browser-queue.cjs`，纯模块，无 Electron/Playwright/store，可单测）：waiting FIFO 数组（含 taskId/accountIds/type/seq）+ running Map + completed 计数；`tryAcquire()`（取队首可跑项）、`release()`（唯一释放出口）、`cancelWaiting()`、`drainWaiting()`、`discard()`、`status()`、`setMaxBrowsers()`。
- 互斥键是任务的 `accountIds` 列表：发布任务锁整条备用账号链（中途可能切备用账号），login-all 锁全部账号，无账号任务（纯后台采集）只占浏览器名额、不锁账号。`tryAcquire()` 顺序扫描，队首因账号被占就跳过跑后面可跑的，不死锁。
- `browser.cjs` 单 worker 串行改成 `pump()` 并发泵：按 `maxBrowsers` 并发跑 `runTask`，每个任务在 `finally` 里 `queue.release()` 再重泵；`submit()` 按类型算互斥键并入队；`listTasks()` 的排队位置改从队列状态取；`cancel()` 排队中任务同步 `cancelWaiting()`；`close()` 用 `drainWaiting()` + 等待在途任务；`contextFor` 的 context 上限改为 `max(5, maxBrowsers)`（maxBrowsers=1 时不破坏 login-all，=10 时放宽到 10）。
- `scheduler.cjs`：`tick()` 一次派所有可派的到期任务（每派一个重算 busy 集合；无账号任务仍全阻塞；一个都派不出才发 waiting 提示）。
- 任务中心显示：`queue:status` IPC + preload 白名单 + `bootstrap.queue` 已备好；任务中心弹窗上方显示“浏览器队列：运行中 X / 等待中 Y / 已完成 Z（上限 N 个浏览器）”，打开时取数、每 3 秒刷新。

## 7. 专页头像可视化选择 + 绑定账号 bug 修复

改动文件：新增 `src/renderer/binding.mjs`；`src/renderer/Publishing.jsx`、`src/renderer/Management.jsx`、`src/renderer/ui.jsx`、`src/main/domain.cjs`（仅归一化边界）；测试 `tests/v814-page-binding.test.cjs`（7 个）。

- 专页选择改为头像+名称可视化列表：真实头像、名称、Facebook 显示名、专页 ID、每专页已绑定账号数、“当前选择”徽章，点头像/整行即选。
- 账号行显示真实头像、状态、已绑定专页数、当前实际发布身份（`identityLabel`，即已核对的 `currentIdentity`，不认名字）；“当前身份”徽章；每账号有“核对身份”按钮，复用现有 `accounts:switch-identity`（主进程 `ensurePageIdentity`/`verifyComposer` 核对真实 Facebook 身份，成功后 `currentIdentity` 更新即显示）。头像加载失败显示默认占位（首字母）并经 `diagnostics:report` 记入日志（每实体+URL 只记一次）。
- 绑定账号推导抽成可测纯函数 `binding.mjs`（`sameId` / `resolveBoundAccounts` / `resolveBoundPages` / `isCurrentPageIdentity` / `positionStatus`），排帖弹窗、小组池、专页管理、账号管理四处统一使用。

**绑定 bug 根因（截图 2、4：选了专页“正统之光”却显示“这个专页还没有绑定账号”，且“使用这些 Facebook 账号”一栏下没有任何账号复选框）：**

- `account.pages` 数组在整个代码库（V7–V8.1.4）中不存在；绑定唯一关系是 `state.bindings` 的 `{page, account, identity}` 行（`setBindings` 写入，`identity` 字段存的是专页名、从不参与推导）。弹窗旧代码用内联严格比较 `b.page===pageId` 推导。
- 实验证明：库内数据经 `validateState` 严格校验，数字型绑定页 ID 会直接让整个工作区打不开（“专页不存在：111”），不可能是静默原因；而弹窗的严格比较对这类行会静默返回空——与截图症状完全一致。结合账号绑定情况（Carroll 绑定的是“正乾之光 / 我心中的图景与影像”），截图选中的是另一专页“正统之光”：该页小组池有内容（证明池子正常），但确实没有绑定行；下拉框只显示名字、无绑定标识、无去绑定的入口，用户无法分辨也无法修复。
- 修复：推导改用容错归一化（数字/字符串、首尾空格均可匹配，悬空引用丢弃不崩溃）、每专页显示绑定数、真未绑定时警告旁给“去小组池绑定账号 / 去专页管理查看”入口；`domain.cjs` 的 `normalizeLegacyState` 与 `setBindings`/`setPool` 入口处把引用字段归一化为字符串，堵住写入侧。

## 8. 发布完成后自动关闭浏览器

改动文件：`src/main/browser.cjs`（`maybeAutoClosePostBrowser`）、`src/main/domain.cjs`、`src/renderer/Settings.jsx`。

- 配置中心加“发布完成后自动关闭浏览器”开关，**默认开启**（`autoCloseBrowserAfterPost: true`）。
- 仅同时满足才关：设置开启 + 任务状态 `succeeded` + results 里有带真实链接的成功项（即 `savePublishedResult` 已写记录、任务已标 posted）。失败 / needs_user（链接未确认、人工验证）/ 待核查草稿一律保留窗口。
- 关前核对：同账号无其他运行中/等待中任务、无其他任务草稿、该 context 只有本任务一个标签页（多标签说明用户另开了页面，不误关）。
- 自动关闭在任务内、释放前执行，关闭失败也不影响已成功的发布和名额释放；关闭后走队列唯一释放出口，自动跑下一条。

## 9. 取消发帖过程弹窗干扰

审计结果（全仓 grep `alert/confirm/dialog.showMessageBox`）：

- `window.alert`：全仓 **0 处**。
- `window.confirm`：5 处，全在 `Publishing.jsx`（删帖、一键清理、回填核对等），都是删除/不可逆操作前的真实用户决定——**全部保留**。
- `dialog.showMessageBox`（main.cjs，3 处）：背景图读取提示（普通状态）→ **已改**为运行日志 + 非阻塞刷新，不再弹窗；渲染进程崩溃（界面已死、随后退出）→ 保留；启动/运行致命错误（随后关机）→ 保留。`showSaveDialog`/`showOpenDialog` 是用户主动选文件，保留。
- 普通状态（成功/完成/浏览器启动）走任务中心、卡片状态、发布记录、页内非阻塞通知、运行日志；真实错误仍进日志+记录+非阻塞通知，不隐藏。

## 10. 彻底修复排序

改动文件：新增 `src/renderer/sort.mjs`；`src/renderer/Publishing.jsx`、`src/renderer/Insights.jsx`、`src/renderer/ErrorConsole.jsx`、`src/main/logger.cjs`、`src/main/diagnostics.cjs`、`src/main/main.cjs`；测试 `tests/v814-sort-log.test.cjs`（17 个）。

- 排序键抽成可测纯函数 `sort.mjs`（`comparePosts / compareRecords / compareTimeDesc / compareNumbers / compareTimes / totalEngagement / libraryCounts / sortRows`）：数值用 Number、日期用时间戳、缺失值双向都排最后；`sortRows` 不原地改数组。
- 帖文库下拉框从 2 项扩到 8 项：最新/最早导入、发布时间升/降、已发布次数升/降、待发布任务数升/降；改用 `comparePosts + libraryCounts`，筛选/搜索/专页/小组筛选后排序，改完立即重排。截图 5 的下拉框本身能打开是真的，但旧实现只有导入日期 2 个键、比较逻辑内联在 JSX 里；现已修好。
- 发布记录与数据采集页（同一 `RecordsView`，`Insights.jsx`）新增排序下拉框 12 项：点赞/评论/分享升/降、总互动升/降、发布时间升/降、数据更新时间升/降；默认仍为发布时间最新在前。以前根本没有排序控件，写死发布时间降序。
- 字符串比较真实存在三处，已全改数值时间戳比较：`ErrorConsole.jsx`、 `diagnostics.cjs`、 `main.cjs` 的 `allTasks` 全部用 `String.localeCompare` 排时间戳，对非 ISO/缺失时间会排错；`Settings.jsx` 的运行日志用 `new Date()` 相减，缺失时间得 NaN、排序不稳定。缺失值统一规则：未知数/未知日期在升序降序都排最后，未知互动合计不算 0。
- `ScheduleView`（专页排帖）未加排序控件——任务只要求帖文库与发布记录/采集页，它仍是原有发布时间数值降序。

## 11. 强化详细错误日志

改动文件：`src/main/logger.cjs`、`src/main/diagnostics.cjs`、`src/main/main.cjs`、`src/main/media.cjs`、`src/main/browser.cjs`、`src/renderer/ErrorConsole.jsx`、`src/renderer/Management.jsx`、`src/renderer/ui.jsx`。

- 每条日志含准确日期时间；日志排序改数值时间戳比较，最新在最上面（无时间条目最后）。
- `logger.cjs` 新增 `warn()`、`logErrorDetailed(ctx)`、`redactText` 导出；写日志时连续完全相同的条目只记一条（防刷屏兜底）；`createLogger` 增加 `version` 选项，主进程把 `app.getVersion()` 传给 logger。
- `logErrorDetailed` 字段（缺失记 `null`，不编造）：`version, errorId, taskId, jobId, phase, accountId, pageId, groupId, currentUrl, linkType, browserState, expected, actual, sourceFile, sourceLine, stack, screenshot, submitted, linkSaved, writtenToDb`，另有 `event/message/time/level`。已在采集失败与浏览器任务失败两处传入真实上下文；`scheduler.cjs` 本身没有 logger，仍走原有 `emit → store.logs` 路径，未改。
- 日志一键复制（`diagnostics:copy`）与导出（`diagnostics:export`）按钮原本已存在，予以保留；`diagnostics:report` 改走 `logErrorDetailed`；诊断导出与 `allTasks` 的时间排序改数值比较。
- 脱敏（`redactText` / `logger.clean`）：覆盖 `password/passwd/totp/access_token/refresh_token/client_secret/api key/appToken/session id/set-cookie/secret/token/cookie/authorization` 的 `key=value`、`key: value`、JSON 形式，Authorization 头（整段遮盖）、裸 `Bearer`、填表输入内容、邮箱、URL 查询串中的 `key/token/access_token/auth/sig/signature`。测试抓到一个真漏洞并已修：旧顺序先跑通用键值规则，会把 `Authorization: Bearer <token>` 只遮住 `Bearer` 一词、token 明文残留；现 Authorization 专用规则先行，token 不再泄漏。正常文本（如“小组尚未填写头像链接”）原样保留。
- 两处日志噪音：
  - 头像同步“成功 55 个，失败 1 个：小组尚未填写头像链接”以 `[error]` 界面错误重复刷约 30 次：三层修——源头上小组“尚未填写头像链接”不再算 `failed`，改 `no_avatar`（与专页无自定义头像同状态），原因仍留在卡片上；`syncAvatars` 返回新增 `summary`（成功/noAvatar/失败数 + 按原因计数 `byMessage`）；UI 上改为单条 warn 汇总（相同原因合并计数，如“小组尚未填写头像链接 ×30”）；`notify` 只有 `error` 才调 `diagnostics:report` 写日志，`warn` 不再写 `[error] 界面错误`；每次头像同步只记一条 `warn` 级别“头像同步汇总”日志。注意：`main.cjs` 的头像汇总引用了 `result.summary`，`media.syncAvatars` 已返回 `summary`，以 `byMessage` 分组计数（第 5 项子代理收尾时核实过该汇总在位）。
  - 后台采集匿名请求 HTTP 400 后转浏览器补采是预期回退：后台匿名采集被拒（HTTP 400/401/403/429、登录墙）改 `warn`，文案“匿名采集被拒，转浏览器补采”；其他后台失败仍为 `info`。

## 12. 保留原有功能与数据

未破坏或删除：帖文库、Google Drive 素材同步、背景图库、专页管理、小组管理、专页小组池、账号管理、数据采集、数据分析、AI 内容洞察、Gemini 和 Groq 配置、发布历史、数据库及用户配置。数据库结构未变（见 §0），state version 仍为 8。

## 未验证清单（实话）

- 真实 Facebook 发帖未验证（未登录、未发帖）：像素二级确认、重新核查链接、自动关闭浏览器、并发队列的真实浏览器行为，需在 Windows + 真实账号上验证。
- Windows 安装包未在本机生成：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包，需用户在 Windows 上跑 `build_windows.bat`（脚本已核对存在）。
- Electron 界面人工检查未完成：本机无显示器，Electron 启动报 `Missing X server or $DISPLAY`；macOS 风格、双栏排帖、缩放手感、排序下拉框实际点击重排、头像渲染，均只由构建+单元测试覆盖，需在 Windows 真机上确认。
- 头像“约 30 次刷屏”的精确触发链路本地无法复现（无真实数据），按三层修（见 §11），真机上需再看一次。
- “重新核查链接”的 `confirmed` 状态映射：实现为 `rechecking → posted`，未新增 `confirmed` 任务状态（见 §5.4）。

## 版本与文件

- 版本：**8.1.4**（`package.json`、`package-lock.json`、README 标题与横幅、构建产物版本徽标均已改为 8.1.4）。
- 升级文档：本文件。测试报告：`TEST_REPORT_V8_1_4.md`。
