# Muse Publish V8.1.5 → V8.1.6 升级说明

> 本文件由主进程、渲染层、授权与数据三位开发员分工完成，总协调集成收尾。
> 集成补丁（见 §11）由总协调补上：`jobs:preview-times` 接线、`jobs:run-now`
> 的 `intervalMinutes` 直通、内容检查数量做成可配置设置、
> `browser:close-review-window` 接线与任务详情按钮、诊断文件带资源快照、
> `Forms.jsx` 备份弹窗去 V6 字样。**版本号已改为 8.1.6**。
> 未登录 Facebook、未真实发帖；全部验证均为单元测试 + 假浏览器。

## 0. 改动一览

| # | 任务 | 结论 |
|---|---|---|
| 1 | 同专页发布间隔引擎 | `planPageTimes` 新签名、replan 预览/确认写、立即执行顺次排开、调度器按实际完成时间顺延 |
| 3 | 并发 1–10 改 1–50 | `clampMaxBrowsers` 上限 50；`contextCap` 最终语义见 §3；资源采样 `collectResourceSnapshot` |
| 4 | 任务结束后浏览器自动关闭 | 关闭后残留核对、待核查窗口登记 + `closeReviewWindow`、采集任务结束后也关 |
| 5 | 发布前检查强化 | `networkidle` 等真实加载等待、基线滚动到检查数量/时间上限、每阶段记开始/结束时间 |
| 9 | 日志诊断 | 新增 `buildDiagnosis` / `logDiagnosis`、诊断文本含资源快照与残留行，现有接口未改 |

## 1. 同专页发布间隔引擎（`domain.cjs` + `scheduler.cjs`）

### 新设置（唯一新增的键）

- `settings.defaultPageIntervalMinutes`，数字，默认 **15**。
- `publishIntervalMinutes` 是旧键名，两者指同一间隔：`saveSettings`
  保存任一键都同步另一键；`resolveDefaultPageInterval(settings)` 是
  取值规则——新键被改成非默认值时优先用新键，否则沿用旧键（兼容
  直接改旧键的旧数据与旧测试）；旧备份只有 `publishIntervalMinutes`
  时，`normalizeLegacyState` 把新键沿用它的值，不静默回 15。
- 改配置后立即用于后续 `createJobs` 与立即执行排队，不重启。

### `planPageTimes`（`domain.cjs`，纯函数）

- 旧签名（V8.1.5，仍支持）：`{pages, startAt, intervalMinutes, existingTimesByPage}`。
- 新签名（V8.1.6）：`{startTime, intervalMinutes, count, existingTimes, page}`——
  为单个专页从 `startTime` 起展开 `count` 条，`existingTimes` 是该专页
  已有任务时间的数组（ISO 或毫秒戳）。两种签名都返回
  `[{time, timeMs, autoDelayed, autoDelayReason}]`。
- 冲突自动顺延到下一空闲槽并标 `autoDelayed` 与原因，绝不覆盖已有任务；
  间隔为 0 时用 1 分钟步进找空闲槽。
- `createJobs` 仍按专页分组调用它：专页主页 + 以该专页身份发到小组
  的任务共享同一专页队列；不同专页独立；同一专页绑多个账号也遵守
  同一专页间隔；未显式传间隔时取 `resolveDefaultPageInterval`。

### `replanJobTimes` / `applyReplannedTimes`（`domain.cjs`，纯函数）

- `replanJobTimes(jobs, pageId, intervalMinutes, startTime)`：只算预览，
  返回 `[{jobId, originalTime, time, timeMs, autoDelayed, delayReason}]`，
  按原顺序（计划时间、创建时间、任务 ID）从 `startTime` 起按间隔重排，
  不修改原任务，不含其他专页。
- `applyReplannedTimes(jobs, preview)`：只在用户确认后调用，按预览写回
  时间并标 `autoDelayed`/`autoDelayReason`，返回被改动的任务 ID。
- `createDomain` 另有 `previewReplan({page, intervalMinutes, startTime})` /
  `applyReplan(preview)` 两个走库方法（预览走 `store.read()`，应用走
  `mutate`），供 IPC 同事接线。

### 立即执行修（`scheduler.cjs`，修 V8.1.5 遗留）

- V8.1.5 的 `startNow` 把一批任务时间统一压平成“现在”，本次修掉：
  新增纯函数 `planStartNowTimes(jobs, nowMs, intervalMinutes)`，同专页
  首条取现在、后续按间隔延后（改它们的 `time`），不同专页各自从现在
  起算、可并行。`start()` 的 `immediate` 分支用它排队，`armedAt` 仍为
  启动时刻（只改 `time`）。
- 一帖一任务、永不重发规则不动；`needs_review` / `submissionAttemptedAt`
  的任务仍拒绝启动，不自动重提交。

### 调度器放行（`scheduler.cjs` 的 `tick`）

- 专页队列串行放行不变（`findPageBlocker`：前一条 `armed` / `running` /
  `awaiting_review` / `rechecking` 时后一条不得提前或同时启动），与
  browser-queue 的同账号互斥叠加，两者都满足才启动。
- 新增 `findPageIntervalBlocker(job, jobs, nowMs, intervalMinutes)`：按
  **实际执行时间**顺延——同一专页最近一条已完成任务（`finishedAt` /
  `published` 较晚者）在间隔内完成时，后一条未到间隔不启动；没有完成
  时间记录的旧任务不拦（避免重启后的旧数据卡住队列）；间隔为 0 不拦。
- 放行以 `queue.maxBrowsers` 为准：每轮按 `store.settings.maxBrowsers`
  （钳制 1–50，缺省 2）计正在跑的浏览器任务数，超量排队，不超发。
- 顺序与时间靠 `job.time` / `job.created` 持久化，重启后保留，不另建
  易失状态。

## 2. 并发 1–10 改 1–50（`browser-queue.cjs` + `browser.cjs` + `scheduler.cjs`）

- `MAX_BROWSERS` 由 10 改为 **50**（`clampMaxBrowsers`：0→1、51→50、
  非数字→默认 2；注释同步改）。`setMaxBrowsers` 立即生效；**降低上限
  不中断正在执行的任务**——只影响后续 `tryAcquire()` 放行，运行中的
  任务正常跑完释放（已写进注释与测试）。
- 调度器放行循环以 `queue.maxBrowsers` 为准（见 §1）；同账号互斥不变。

### `contextCap` 的最终语义（`browser.cjs` 的 `contextFor`）

- **`contextCap == queue.maxBrowsers`**，只限制**同时存在的 context 数**
  （每个持久化 context 对应一个浏览器），不再用 `Math.max(5, …)` 绕过上限。
- 登录-all 不再同时开 5 个窗口：改为**串行逐个开、逐个关**——验证完一个
  账号就关掉它的 context（内部 `closeContextOnly`）再开下一个，登录状态
  已写进账号表，关窗口不丢验证结果；最后一个账号的窗口保留，与单账号
  登录一致。旧逻辑“`contexts.size >= 5` 就提前返回 partial”已删除（它曾
  让上限小的时候批量登录永远跑不完）。
- 所以 `maxBrowsers=1` 时登录-all 仍能跑完所有账号，只是同一时刻最多
  只有 1 个窗口；想一次开多个账号窗口时，把 `maxBrowsers` 调大（1–50），
  而不是由代码偷偷放宽。副作用（已在测试里锁定）：`maxBrowsers=1` 时，
  第一个账号的窗口仍开着，第二个账号的 `open`/`contextFor` 会触顶报错
  “已有 1 个账号窗口”，关掉第一个窗口后才能开——这是上限的本意，不是 bug。

### 资源监控（`browser.cjs`）

- 新增纯函数 `collectResourceSnapshot({queueStatus, contextCount, …})`
  （导出供 IPC 调用）：`process.memoryUsage()` 的 RSS/堆、
  `os.freemem()` / `os.totalmem()` 的可用内存、队列状态（运行中/排队/
  可用名额）、当前 browser/context 数量——全部是本次实测采样值，不编造数字。
- 内存不足警告：可用内存 **< 15% 或 < 512MB**（以实测采样为准）时返回
  `warning: true` 及 `warningReason`；其余情况 `warning: false`。
- 服务方法 `resourceSnapshot()`：同一份采样**每 5 秒缓存一次**，不要高频采样。

## 3. 任务结束后浏览器自动关闭（`browser.cjs` 重点）

正确流程：执行 → 确认结果 → 保存链接 → 写库 → 更新任务状态 →
关闭任务独占浏览器 → 释放并发资源 → 执行下一条。

- 发布成功且链接保存后关独占浏览器（`maybeAutoClosePostBrowser`，决策
  仍是 `decideAutoCloseBrowser`）；数据采集任务全部结束后也关对应独占
  浏览器（新增 `maybeCloseCollectBrowser`，采集实际用了哪个账号的浏览器
  由 `collectRecords` 记在 `task.collectBrowserAccountId` 上；后台采集没
  开浏览器时什么都不做）。关闭失败不影响已成功的发布/采集结果。
- 关的顺序是**先关 context 再关 browser**：持久化 context 的 `close()`
  会连底层浏览器一起关，所以没有第二个 `browser.close()`；`browser` 上
  没有其他 context 时才算关完。
- 关闭后核对残留：`close()` 后若 `contexts` 里还有该账号（或 `contexts.size`
  未归零），记 `warn` 日志（“浏览器关闭后残留未释放”，含任务号、账号、
  存活数、源码位置）并进诊断快照（`browserSnapshot().residuals`）。
  只读列进程信息，**不杀用户其他程序的浏览器**。
- 关闭失败记结构化诊断（`logDiagnosis`，见 §5）：任务号、阶段
  `auto-close-browser`、任务状态、原因、源码位置、原始异常堆栈；
  关闭最多等 10 秒，超时按失败记日志，不卡住队列释放。
- 待核查任务：浏览器已从独占队列释放（队列名额由 pump 的 `finally`
  释放，不占并发名额、不永久堵队列），窗口只作为**待核查窗口**单独登记
  在任务上（`task.reviewWindow: {contextId, browserId, url, accountId, registeredAt}`，
  登记表 `reviewWindows`）：草稿待核查、链接未确认、他人草稿、多标签页
  保留时都登记。后续关闭钩子：服务方法 `closeReviewWindow(jobId)`（供
  IPC 接线 `browser:close-review-window`），同账号有正在运行的任务时不关
  （返回 `{closed:false, reason:'account-busy'}`），无登记时返回
  `no-review-window`，关闭失败记结构化诊断。
- 服务新增只读快照 `browserSnapshot()`：`{contexts, contextIds, browsers, queue, residuals, reviewWindows}`，
  供诊断核对“窗口关了但后台进程仍在跑”。

## 4. 发布前检查强化（`browser-preflight.cjs` + `browser.cjs`）

流程：打开账号浏览器 → 等待页面真实加载完成 → 核对登录 → 核对实际专页
身份 → 打开目标专页/小组 → 检查已实际加载的近期帖文 → 检查小组规则/
发布权限/重复内容 → 必要时滚动加载更多 → 确认环境正常 → 再进创建帖文流程。

- 页面加载：新增 `waitForPageLoad(page, timeoutMs)`——先等 **networkidle**，
  网络一直不空闲时退到 `domcontentloaded`；超时用配置的页面加载等待，
  不是固定 sleep；假页面没有 `waitForLoadState` 时跳过，只验 URL。
- 滚动加载更多：新增纯函数 `shouldKeepScrolling({articleCount, scrollsDone, elapsedMs, …})`；
  `preparePost` 的基线扫描至少滚 2 次，然后继续滚直到已加载帖文达到内容
  检查数量（`settings.preflightContentCheckCount`，默认 **3 条**，范围 1–20，
  见 §11 集成补）或触到滚动上限（**6 次**，`PREFLIGHT_MAX_BASELINE_SCROLLS**）/ 内容检查时间上限。
- 配置（`domain.cjs` `defaultState`）：
  `preflightPageLoadWaitMs` 默认 **15000 毫秒**（15 秒）、
  `preflightContentWaitMs` 默认 **5000 毫秒**（5 秒）、
  `preflightContentCheckCount` 默认 **3 条**（1–20，集成补，配置中心可改）。
  主进程初版曾把检查数量写成 `browser-preflight.cjs` 里的公开常量
  （与旧代码的 `slice(0, 3)` 一致），总协调集成时已改成可配置设置
  （`clampPreflightContentCheckCount`，`checkPreflightContent` 接受
  `maxArticles` 参数，`browser.cjs` 基线滚动与内容检查都读该设置）。
- 每阶段记真实步骤、结果与耗时进日志：`runPreflightStages` 的阶段记录
  新增 `startedAt` / `endedAt`（ISO），日志行同步带 `startedAt`；失败即停，
  不跑后面阶段，不提交。不做虚假点赞/评论/随机点击。

## 5. 日志诊断（`logger.cjs` / `diagnostics.cjs`，只加不改现有接口）

- `logger.cjs` 新增 `buildDiagnosis(ctx)`（纯函数）与 `logDiagnosis(logger, ctx)`：
  结构化诊断含任务编号、当前阶段、任务状态、错误原因、源码位置、原始异常
  堆栈，未知项为 `null`、绝不编造；有 `logErrorDetailed` 时走它，否则退到
  一条 `error` 日志。重点覆盖：同专页时间冲突、并发超限、浏览器无法关闭、
  后台进程未释放、账号被占用、发帖前内容检查失败、链接无法确认。
  `browser.cjs` 的关闭失败（发布后 / 采集后 / 待核查窗口）已改走它。
- `diagnostics.cjs` 新增 `resourceSnapshotLines(snapshot)`，`diagnosticText`
  接受可选的 `resourceSnapshot` / `browserResiduals`，在诊断末尾追加
  “资源快照”与“残留未释放”行（只读，不杀浏览器）。旧调用方式不变。

## 6. 设置键名清单（`domain.cjs` `defaultState`，与本轮相关）

| 键 | 默认值 | 说明 |
|---|---|---|
| `maxBrowsers` | 2 | 并发上限，钳制 1–50，改后立即生效 |
| `autoCloseBrowserAfterPost` | `true` | 发布完成后自动关闭浏览器 |
| `preflightPageLoadWaitMs` | 15000 | 页面加载等待（毫秒） |
| `preflightContentWaitMs` | 5000 | 内容检查等待（毫秒） |
| `preflightContentCheckCount` | **3** | **V8.1.6 集成补**：内容检查数量（条，1–20） |
| `publishIntervalMinutes` | 15 | 旧键：默认排帖间隔（与新键同步） |
| `defaultPageIntervalMinutes` | **15** | **V8.1.6 新增**：同专页默认发布间隔（分钟） |

## 7. 改动文件清单

- 修改：`src/main/domain.cjs`（新设置、同步、`planPageTimes` 新签名、
  `replanJobTimes` / `applyReplannedTimes`、`previewReplan` / `applyReplan`、
  `resolveDefaultPageInterval` / `clampDefaultPageIntervalMinutes`）、
  `src/main/scheduler.cjs`（`planStartNowTimes`、`findPageIntervalBlocker`、
  立即执行排开、`tick` 的 maxBrowsers 上限）、
  `src/main/browser-queue.cjs`（上限 1–50、降上限不中断运行中任务）、
  `src/main/browser.cjs`（`contextCap == maxBrowsers`、登录-all 串行关窗、
  `collectResourceSnapshot` / `resourceSnapshot` / `browserSnapshot` /
  `closeReviewWindow` / `registerReviewWindow`、采集后关闭、关闭残留核对、
  preflight 的 networkidle 与滚动加载）、
  `src/main/browser-preflight.cjs`（`waitForPageLoad`、`shouldKeepScrolling`、
  检查数量/滚动上限常量、阶段记录加 `startedAt`/`endedAt`）、
  `src/main/logger.cjs`（新增 `buildDiagnosis` / `logDiagnosis`）、
  `src/main/diagnostics.cjs`（新增 `resourceSnapshotLines`，诊断文本可选资源快照）。
- 新建：`tests/v816-interval-queue.test.cjs`、`tests/v816-preflight-close.test.cjs`、
  本文件。
- 同步更新的旧测试夹具（行为本身变了，断言目标不变）：
  `tests/v814-queue.test.cjs`（上限断言 1–10 → 1–50；maxBrowsers=1 的双开
  测试改成同账号——另一账号的窗口在新上限语义下会触顶；发布夹具空扫描
  由 3 次补到 7 次，因基线最多滚 6 次）、`tests/browser-state.test.cjs`
  （发布夹具空扫描同样由 3 次补到 7 次）。
- 未动（主进程部分）：`src/main/google.cjs`、`vault.cjs`、`store.cjs`、
  `backups.cjs`、`main.cjs`、`preload.cjs`、`package.json`（版本仍 8.1.5）——
  但总协调集成时 `main.cjs` / `preload.cjs` / `package.json` 已改（见 §11）。

## 8. 测试

- 新增 v816 测试 **35 个，全部通过**：`v816-interval-queue` 18 个
  （5 条 08:00 间隔 15、批量立即执行按专页顺次排开、不同专页独立、
  冲突自动顺延不覆盖、延迟阻塞、按实际完成时间顺延、clamp 1–50 与边界、
  降上限不中断运行中任务、replan 只预览不覆盖、apply 确认后才写、
  调度器 maxBrowsers 上限、同账号互斥叠加）、`v816-preflight-close` 17 个
  （decideAutoCloseBrowser：待核查保留、独占关、共享不关、关闭失败记日志；
  preflight 阶段记录结构、networkidle 回退、滚动决策；资源采样警告阈值；
  服务级：独占关、关闭失败仍成功、他人草稿共享不关 + `closeReviewWindow`、
  待核查保留不重发、contextCap 触顶与释放）。
- 全套 `npm test`：**425 个，421 通过、0 失败、4 跳过**（4 个跳过为既有跳过）。
  总协调集成后最终全套为 **431 个，427 通过、0 失败、4 跳过**（新增
  `tests/v816-integration.test.cjs` 6 个，见 §11）。
- `npm run check` 通过，`npm run selftest` 通过。

## 9. 给 IPC / 渲染同事的接线点（本轮只导出，未接线）

- `browser.resourceSnapshot()`——资源监控（5 秒缓存）。
- `browser.browserSnapshot()`——浏览器存活/残留/待核查窗口快照。
- `browser.closeReviewWindow(jobId)`——关闭待核查窗口（IPC 建议名
  `browser:close-review-window`）。
- `browser.registerReviewWindow(jobId, info)`——登记待核查窗口。
- `domain.previewReplan({page, intervalMinutes, startTime})` /
  `domain.applyReplan(preview)`——重新排时间预览 / 确认后应用。
- `settings.defaultPageIntervalMinutes`——配置中心新增一项即可（数字，
  默认 15）；`maxBrowsers` 输入框上限由 10 改为 50（`Settings.jsx`，
  渲染同事负责）。

## 10. 未验证（写明，不虚报）

- 真实 Facebook 发帖、Windows 安装包、Electron 真机界面未验证（与 V8.1.5
  相同的前提）：自动关闭、preflight 各阶段、专页间隔队列、登录-all 串行
  关窗的真实浏览器行为，需用户在 Windows + 真实账号上验证。
- `logErrorDetailed` 的 `sourceLine` 仍为 null（无可靠运行时行号捕获），
  用 `sourceFile` + 函数名 + phase 定位。
- `findPageIntervalBlocker` 只看有 `finishedAt`/`published` 的已完成任务；
  旧数据缺完成时间时不拦（见 §1）。

## 11. 渲染层（`src/renderer/*`，任务 1 界面、2、7 界面、8）

- 新建 `src/renderer/counts.mjs`：纯函数单一事实源。`requiresLinkCheck`
  从 `ui.jsx` 移到这里（`ui.jsx` 改为 re-export，其余调用点不动）；
  `runNowPlan` / `startPlan` / `cleanupPlan` / `cleanupSelectedPlan` /
  `archivePlan` / `rowActions` / `summarizeStartResult`。白名单：批量清理
  只删 `queued/canceled/failed`，单条删除另加 `armed/paused`，`posted`
  只归档、`running` 只请求停止、`needs_review/awaiting_review` 只归档。
- `Publishing.jsx`：(1)「立即执行」按钮文案改为 `runNow.ids.length`，即
  真正传给 `jobs:run-now` 的 id 数组长度，文案与调用在代码上不可能再脱节；
  `startJobs` 先算计划、再按 `summarizeStartResult` 逐条汇报（已启动 N 条、
  失败原因、跳过 M 条及原因）；`jobs:run-now` 调用带 `intervalMinutes`；
  多条时显示“将按专页间隔顺次执行，首条立即执行、后续延后”，不做假倒计时。
  (2) 每行按状态表渲染操作（queued 删除/修改/启动、armed 删除/修改/暂停、
  paused 删除/恢复/修改、failed 删除/重新执行、待核查 重新核查/回填/取消/
  归档、canceled 清理、posted 查看链接/归档、running 请求停止）；新增批量
  管理区：一键清理待启动 / 已取消 / 提交前失败、一键归档待核查、清理已选
  （只清已选中且可清理的，其余跳过并提示原因）；归档/清理通知明确写
  “提交记录与防重发标记已保留，不会重发”；只删 jobs 行。(3) 排帖弹窗左栏
  预计时间预览：先调 `jobs:preview-times`，未就绪时用本地展开并注明
  “本地估算，以后端为准”；间隔默认值改读
  `defaultPageIntervalMinutes ?? publishIntervalMinutes`。(4) 任务详情
  （JobDetails）待核查时新增“关闭待核查窗口”按钮（集成补，见 §14）。
- `Settings.jsx`：删掉“从 V6 数据文件迁移”整张卡片与 `legacy:import` 按钮；
  恢复备份卡片改为“支持 .musebackup 备份文件”。配置中心改为单页 6 组圆角
  卡片：①发布任务设置（默认专页间隔 1–1440 自由输入、失焦立即保存；
  页面加载/内容检查等待、内容检查数量）、②浏览器与并发管理（maxBrowsers
  1–50 自由输入、自动关闭开关、任务中心资源状态 `queue:status` 每 3 秒刷新：
  运行中/排队/待核查/可用名额）、③Google 表格与网盘授权（Service Account
  与 OAuth 的文件选择/文件名/路径/邮箱/状态/测试/更换/清除界面 + 手动粘贴
  保留 + Drive 文件夹 + 导入模板）、④AI 模型配置（Gemini/Groq 模型与密钥、
  Graph 版本、头像 Token）、⑤界面与显示设置（缩放 + 配置顺序）、⑥数据备份
  与错误诊断（备份/恢复/诊断/数据目录）。全部旧设置项逐项核对无一丢失；
  开关统一为 `ui.jsx` 新增的 macOS 拨动 `Switch`。
- `ui.jsx`：`requiresLinkCheck` 改为从 `counts.mjs` re-export；新增 `Switch`。
- `styles.css`：末尾追加 6 组卡片编号、开关、队列状态、授权框、清理栏样式
  （+ 窄屏折叠）。
- 新建 `tests/v816-cleanup-count.test.cjs`（11 个纯逻辑测试）。

## 12. 授权与数据（`google.cjs` / `vault.cjs` / `store.cjs` / `backups.cjs` / `main.cjs` / `preload.cjs`，任务 6、7 后端、9 部分）

- 新增 IPC 通道（dispatch 与 preload 白名单已对齐）：
  `auth:status`、`auth:pick-service-account`（`dialog.showOpenDialog` 选
  单个 JSON，严格校验 `type/client_email/private_key/project_id`，缺字段逐个
  报错，存 vault，返回文件名/路径/邮箱/项目 ID，绝不返回 `private_key`）、
  `auth:pick-service-account-dir`（选目录，列出全部 `*.json` 逐个验证，返回
  有效账号列表与无效原因）、`auth:use-service-account {filePath}`、
  `auth:pick-oauth`（选 Token JSON；含 `installed/web.client_id+client_secret`
  而无 token 的客户端配置文件明确拒绝，报错原文“这是客户端配置文件，不是
  已授权的 Token 文件，请用已授权的 Token 文件”）、
  `auth:test-service-account` / `auth:test-oauth`（各调一次 Drive about 只读
  元数据，401/403/`invalid_grant`/网络错误区分报错）、
  `auth:clear-service-account` / `auth:clear-oauth`（只清软件内存储，绝不删除
  用户电脑上的原始文件）。
- vault 存储键：`googleServiceAccount`（沿用旧键，加密存 JSON 全文）、
  `googleServiceAccountMeta`（新：文件名/路径/邮箱/项目/导入时间，校验拒收含
  私钥或 token 的元数据）、`googleOAuthToken`（新：access/refresh token、
  client_id/secret、expiry_date 等）；`driveToken`（旧键，不再写入新值）。
- OAuth 刷新：`google.cjs` 的 `token()` / `_readOAuth()` 先读新格式，未过期
  直接用；过期则有 `refresh_token` 时走 `refreshOAuthToken()`（换新后写回
  vault 并更新 `expiry_date`），只有短期 `access_token` 且已过期时明确报错
  “访问令牌已过期且无刷新凭据，请重新授权”，绝不 fallback 到服务账号假装
  成功。旧 `driveToken` 只做一次性迁移读取（明文旧值归一化为
  `{access_token}`、旧 JSON 归一化为新格式对象），迁移成功后转存并清空旧值
  明文；`refreshOAuthToken()` 缺 `client_id/client_secret` 时也明确报
  “无法刷新，请重新授权”。
- 安全：界面与日志只显示邮箱、文件名、过期时间、token 尾 4 位掩码；
  `logger.cjs` 新增 `maskTokenTail()` 与 PEM 私钥块 + `private_key` 遮蔽规则；
  `diagnostics.cjs` 的 `diagnosticText` 无论传入什么 clean 函数都再过一遍
  `redactText`。
- 删除 V6 迁移入口：`main.cjs` 的 `legacy:import` dispatch 与 preload 白名单
  均已删除；`store.cjs` / `domain.cjs` 的正常版本兼容与升级迁移逻辑
  （state version、`normalizeLegacyState` 等）未动；`backups.cjs` 的
  `importLegacy` 作为 `backup:import` 内部对旧 `.fbbackup` 文件的解密兼容保留
  （界面不再有任何入口，恢复卡片只写 `.musebackup`）；V7 `.musebackup`
  恢复走不带 legacy 参数的 `importFrom`，不受影响（往返测试已验证）。
- `store.cjs` 新增纯函数 `deleteJobRows` / `archiveJobRows`（清理/归档兜底，
  只删排帖行、记录绝不动；可清理取批量白名单与单行白名单的并集，可归档仅
  `needs_review/awaiting_review/posted`，`running` 与已进入提交阶段的一律跳过上报）。
- 新建 `tests/v816-auth-backup.test.cjs`（15 个测试，全部通过）。

## 13. “立即执行 10 条”按钮计数查实结果（任务 2，用户截图）

- 查实：`requiresLinkCheck`（现 `counts.mjs`）定义为
  `!!job.submissionAttemptedAt || ['needs_review','awaiting_review'].includes(job.status)`。
  也就是说 **8.1.5 代码里 needs_review、awaiting_review，以及任何曾进入提交阶段的
  任务（即使状态是 queued/paused/failed）本来就被排除在 `readyNow` 之外**——
  “选 10 条、9 条待核查、按钮却显示立即执行 10 条”在当前源码下不可能复现。
- 最可能的解释是**截图跑的是旧构建**（与 2026-11-28 V7.2.2 窗口未关、V8 修复未生效
  是同一类问题）。另两个次要可能：状态刷新间隔 5 秒内的旧渲染，或用户把
  “启动定时”按钮的数字误认成“立即执行”。
- 防御性修复已做：按钮文案现在直接取将要发送的 id 数组长度
  （`runNow.ids.length`），文案与调用在代码上不可能再脱节；另有测试锁定
  “10 条里 9 条待核查只算 1 条”。请用户在 V8.1.6 上复核时先确认右上角
  版本徽标是 V8.1.6。

## 14. 自动关闭在 V8.1.5 里的真实断点（任务 4）

V8.1.4 的关闭决策（`decideAutoCloseBrowser`）在 V8.1.5 已修了 5 个断点
（等待中的同账号任务一票否决关闭、about:blank 空白页计入多标签页、
备用账号接手时按原账号找 context、找不到 context 静默返回、关闭失败只记
一条无上下文日志），但用户实测 V8.1.5 之后任务完全结束浏览器仍不关。
本轮追踪到的剩余断点与修复：

1. **关闭只发生在发布成功路径**：数据采集任务结束后没有对应的关闭调用——
   新增 `maybeCloseCollectBrowser`（采集实际用了哪个账号的浏览器由
   `collectRecords` 记在 `task.collectBrowserAccountId` 上；后台采集没开
   浏览器时什么都不做）。
2. **关 context 后不核对残留**：`close()` 后若 `contexts` 里还有该账号
   （或 `contexts.size` 未归零），之前静默当作关完了——现记 `warn` 日志
   （含任务号、账号、存活数、源码位置）并进诊断快照
   （`browserSnapshot().residuals`），只读列进程信息，不杀用户其他程序的浏览器。
3. **关闭失败不影响结果但也不留痕**：关闭失败现在走结构化诊断
   （`logDiagnosis`，任务号、阶段 `auto-close-browser`、原因、源码位置、
   原始异常堆栈），关闭最多等 10 秒，超时按失败记日志，不卡住队列释放。
4. **待核查任务永久占队列**：待核查的浏览器之前一直占着独占名额——现由
   pump 的 `finally` 释放名额，窗口只作为“待核查窗口”单独登记在任务上
   （`task.reviewWindow` + 登记表 `reviewWindows`），不占并发名额；后续关闭
   钩子 `closeReviewWindow(jobId)` 已接线为 `browser:close-review-window`
   IPC（集成补），任务详情里有“关闭待核查窗口”按钮；同账号有正在运行的
   任务时不关（返回 `account-busy`），无登记时返回 `no-review-window`。
5. **关的顺序**：先关 context 再关 browser——持久化 context 的 `close()`
   会连底层浏览器一起关，没有第二个 `browser.close()`；browser 上没有其他
   context 时才算关完。关闭后立即释放账号锁与并发名额并重泵下一条。

其余流程不变：发布成功且链接保存后关独占浏览器；失败/待核查保留窗口；
配置中心开关默认开启。

## 15. 总协调集成补丁（§11–§14 之外，收尾时补上）

- `jobs:preview-times` 接线（`main.cjs` + preload 白名单）：排帖弹窗的预计
  时间预览通道，`{pages, startAt, intervalMinutes}` → `{times}`，用
  `domain.planPageTimes` 旧签名展开，撞已有排帖自动顺延；只算不写。
  之前界面调这个通道会失败并回落本地估算，现已接通。
- `jobs:run-now` 的 `intervalMinutes` 直通：`main.cjs` 之前只传 `p.ids`，
  界面传的间隔被忽略（调度器用配置默认值）；现 `scheduler.startNow(ids,
  intervalMinutes)` → `start({immediate:true, intervalMinutes})`，界面
  传入的间隔优先于配置默认值。
- 内容检查数量做成可配置设置：新增 `settings.preflightContentCheckCount`
  （默认 3，范围 1–20），`domain.cjs` 的 SETTINGS/defaultState/saveSettings
  已接入；`browser-preflight.cjs` 新增 `clampPreflightContentCheckCount`，
  `checkPreflightContent` 接受 `maxArticles` 参数；`browser.cjs` 基线滚动与
  内容检查都读该设置；配置中心“发布任务设置”组新增“内容检查数量”数字输入框。
  （主进程初版曾写成常量，见 §4 末尾说明。）
- `browser:close-review-window` 接线（`main.cjs` + preload 白名单）与任务详情
  “关闭待核查窗口”按钮（见 §14 第 4 点）。
- 诊断文件带资源快照：`exportDiagnostics` 现在把 `browser.resourceSnapshot()`
  写进报告的 `resources.snapshot`，并传给 `diagnosticText`；失败时记 null，
  不让诊断导出本身报错。
- `Forms.jsx` 备份弹窗描述去 V6 字样：改为“选择 .musebackup 备份文件。”
  （`backups.cjs` 内部的旧 `.fbbackup` 解密兼容保留，见 §12。）
- 新建 `tests/v816-integration.test.cjs`（6 个测试，全部通过）：preview-times
  展开与顺延、不同专页独立、run-now 间隔直通、检查数量 clamp 与
  `checkPreflightContent` 的 `maxArticles` 行为、基线滚动按配置数量停。

## 16. 最终测试汇总（集成后）

- 全套 `npm test`：**431 个，427 通过、0 失败、4 跳过**（4 个跳过为既有跳过）。
  其中新增 v816 测试 **72 个，全部通过**：interval-queue 18、preflight-close 17、
  cleanup-count 11、auth-backup 15、integration 6，另有 `v814-queue` 旧测试
  同步更新（上限断言 1–10 → 1–50）。
- `npm run build:ui` 通过，`npm run check` 通过，`npm run selftest` 通过。
- 完整验收见 `TEST_REPORT_V8_1_6.md`（15 个验收点逐项核对）。
