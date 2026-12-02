# Muse Publish V8.1.6 → V8.1.7 升级说明

> 版本：V8.1.7（2026-11-29）。在 V8.1.6 完整源码上修改，未删已有功能。真实 Facebook 与 Windows 真机未验证（见文末）。

## 背景：用户实测故障

用户在 Windows 上一直开着软件，定时排帖到了时间也不自动发布，任务一直显示“待启动”。
本次从底层调度器修，不是只改界面状态。

## 查实根因（A / B / C 三点全部属实）

### (A) 属实——新建任务永远等不到自动派发

- `src/main/domain.cjs` `createJobs`（约 526 行）新建任务写死 `status:'queued'`。
- `src/main/scheduler.cjs` `tick()` 只派发 `status==='armed'` 的任务。
- 唯一能把任务变成 `armed` 的路径是用户手动点“启动定时 / 立即执行”（`scheduler.start()`）。
- 结论：新建的定时任务在没有任何人点启动的情况下永远不会自动执行——正是用户说的“到了时间还是待启动”。

### (B) 属实——重启后已启用任务被暂停

- `scheduler.cjs` 启动恢复逻辑把 `armed` 改成 `paused`（“软件重启后已暂停，请确认时间后重新启动”）。
- `domain.cjs` `normalizeLegacyState` 里对 jobs 有“一律改 paused”的做法：所有非终态任务（`posted / canceled / needs_review` 之外）都被改成 `paused`，每次加载都执行。
- 结论：即使用户点过启动，重启软件后任务也被暂停，不会自己恢复。

### (C) 属实——调度器在主进程、但无看门狗、无日志、无状态暴露

- `main.cjs` 在 `app.whenReady` 里创建调度器：`createScheduler({store, browser, emit: schedulerEmit})`，用默认值 `intervalMs=1000`、`autoTick=true`，不依赖渲染进程——这一点本身没问题。
- 定时器是 `setInterval(() => scheduler.tick().catch(() => {}), intervalMs)`：异常被吞掉，定时器本身继续跑，但没有任何日志、没有任何状态暴露，调度器“死没死”外面看不见。
- 结论：调度器确实在主进程独立运行，但 1 秒一扫、无日志、无看门狗、无状态，出了问题无法发现也无法恢复。

## 逐项对照（用户 12 项）

### 1. 彻底修定时发布

- 新建定时排帖默认直接进入 `armed`（等待定时），到时间自动进队列执行，不需要再点启动定时 / 立即执行。`createJobs` 默认写 `armed` + `armedAt`（UTC ISO）；只有排帖弹窗里明确勾选“保存为草稿”才进 `draft`。
- `tick()` 改为每 5 秒扫描（`intervalMs` 默认 5000，`main.cjs` 显式传值），到期判定只用 `Date.parse(job.time)` 与 `now()` 的毫秒数比较。
- `start()` 保留为手动提前启用 / 重新启用入口（接受 draft / queued / paused / failed / waiting_interval / armed），不删除。
- 调度器异常自动恢复：tick 内 per-job try/catch，单个任务异常只记该任务失败，不杀死整个调度器；tick 级连续失败达 3 次重建定时器并记日志；`powerMonitor` resume 事件（休眠恢复）立即 tick 一次，tick 内另有“与上次间隔 >60 秒记休眠恢复日志并走逾期逻辑”的兜底。
- 同一任务不重复领取：内存 in-flight 集合去重 + `ticking` 守卫；领取时**不**先把数据库状态置为 running——实测 `browser.prepare` 只接受 queued/paused/failed/armed/awaiting_review，且自动提交要求状态是 armed/running 并携带 `armedAt`，先置 running 会使 prepare 直接抛错。所以领取 = in-flight 去重 + 写 `startedAt` + 补 `armedAt`，状态保持 armed 不动，再调 prepare，由 prepare 同步置为 running。重启后以数据库状态为准。
- 待核查任务不阻塞其他任务：`PAGE_BLOCKING_STATUSES` 未改（armed/running/awaiting_review/rechecking 阻塞，queued/needs_review 不阻塞）；账号锁 / 浏览器锁 / 队列在任务结束后由 pump 的 finally 释放（关闭路径不重复释放，避免双重释放）。
- 文件：`src/main/scheduler.cjs`（重写，保留 findPageBlocker / findPageIntervalBlocker / planStartNowTimes / compareJobOrder 原逻辑）、`src/main/domain.cjs`、`src/main/main.cjs`。

### 2. 任务状态重设计

- 状态集：`draft`（草稿，未启用）、`armed`（等待定时，已启用）、`queued`（排队等待，时间已到等浏览器资源——旧 queued“待启动”语义已改）、`waiting_interval`（等待同专页发布间隔）、`running`（正在发布）、`posted`（真实链接已保存）、`paused`（用户主动暂停）、`needs_review`（已提交未确认）、`failed`（明确异常）、`canceled`（已取消）。另保留 `awaiting_review` / `rechecking`（浏览器流程置位，调度器只读不写）。
- 合法转移表 `JOB_TRANSITIONS` + `isLegalTransition()`：`needs_review / posted / canceled → armed` 均为非法。
- 默认创建进 `armed`；只有明确选保存草稿才进 `draft`。
- 历史任务：`normalizeLegacyState` 删掉“一律改 paused”：`armed → armed`（恢复）、`queued → queued`（保持待确认）、`running / rechecking → needs_review`、`paused / failed / draft` 保持、未知状态 → `paused`。旧版遗留的 `queued`（无 `armedAt`）不会被 tick 静默派发（`isDispatchableJob` 要求 queued/waiting_interval 必须携带 `armedAt`）。
- 一次性确认激活：新增 `jobs:preview-activation`（只算不写：可激活数、每条计划时间、不可激活数及原因）与 `jobs:activate-legacy`（用户在排帖页横幅弹窗确认后才把符合条件的旧 queued 改 armed + armedAt，激活时再核绑定 / 小组池 / 已发布记录）。待核查、已提交过、有发布记录的任务永不激活。`main.cjs` + `preload.cjs` 已接线；排帖页顶部仅在可激活数 >0 时显示横幅，不自动弹窗。
- `JOB_STATUSES` 与所有按状态过滤 / 计数的代码同步更新：`Publishing.jsx`、`domain.cjs`、`scheduler.cjs`、`Insights.jsx`（经 counts.mjs / ui.jsx 同源文案）。
- 文件：`src/main/domain.cjs`（`classifyLegacyActivation`、`activationBlockReason`、`previewActivation`、`activateLegacy`）、`src/main/scheduler.cjs`、`src/renderer/Publishing.jsx`、`src/renderer/counts.mjs`、`src/renderer/ui.jsx`。

### 3. 后台调度器独立运行

- 已在主进程（`createScheduler` 在 `app.whenReady` 里创建，不依赖 React 页面 / 当前打开页面 / 渲染进程）；软件启动后自动初始化；每 5 秒扫描已启用任务；创建 / 修改任务时间后立即重查（createJobs / updateJob / start 后 `queueMicrotask(() => scheduler.tick())`）；到期自动进执行队列；单任务异常不停止调度器（见第 1 项）；同一任务不重复领取（in-flight + ticking 守卫）；最小化、切换页面、锁屏时继续（主进程定时器与窗口无关）；重启后自动恢复已启用的定时计划（armed 恢复，不再改 paused）；休眠恢复后重新核对（`powerMonitor` resume 事件 + tick 间隔 >60 秒检测）；调度器意外停止记错误并安全恢复（连续失败 3 次重建定时器）。
- 配置中心加“后台定时发布”总开关 `schedulerEnabled`（默认开启，保存后立即生效：`settings:save` 后调 `scheduler.setEnabled()`，开启后立即 tick 一次；关掉时 tick 跳过派发，`getStatus()` 报 paused，状态面板显示已暂停）。
- 文件：`src/main/scheduler.cjs`、`src/main/main.cjs`、`src/renderer/Settings.jsx`。

### 4. 后台运行与系统托盘

- 最小化到托盘：`minimizeToTray`（默认 true），主窗口最小化时隐藏到托盘。
- 关闭主窗口继续后台运行：`closeToTray`（默认 false，即关闭即退出；开启后关闭窗口只隐藏到托盘并气泡提示）。
- Windows 开机自动启动：`openAtLogin`（默认关闭），`app.setLoginItemSettings({openAtLogin})`，仅 Win/mac。
- 系统托盘：`Tray` + 复用 `assets/app.png`（缩到 16px，不新画图）；托盘提示与菜单实时反映调度器状态（运行中 / 已暂停 / 异常、下一条计划任务时间、等待定时任务数）；菜单：打开主界面、暂停 / 恢复调度（翻转的就是 `schedulerEnabled` 总开关，与配置中心同一键）、彻底退出。托盘初始化失败只记日志，不拖垮启动；`shutdown()` 里销毁托盘、释放 blocker。
- 防止系统自动休眠：`preventSleepWhenPending`（默认关闭），用 `powerSaveBlocker('prevent-app-suspension')`：存在待执行任务（armed/queued/waiting_interval/running）时持有，没有时释放；每次 store 变化重评估；只防自动休眠，不锁显示器。
- 电脑已关机 / 休眠 / 软件彻底退出时定时任务无法执行：状态面板与配置中心 Note 里明确写出，不让用户以为还在跑。
- 文件：`src/main/main.cjs`（托盘、自启、防休眠、resume/suspend 事件）、`src/main/scheduler-panel.cjs`（新增：托盘菜单纯数据、面板派生、防休眠判定，纯逻辑无 Electron 依赖）、`src/main/domain.cjs`（4 个设置键）、`src/renderer/Settings.jsx`。

### 5. 时间与时区

- 数据库统一存标准 UTC 时间戳（ISO）；界面按配置时区显示；日期时间选择器、排帖页面、调度器、日志用同一套转换逻辑（复用 `src/renderer/time.mjs` 与 `datetime.mjs`，主进程未另写转换）；正确处理 Europe/Athens、Europe/Belgrade 及夏令时（测试覆盖雅典 08:00 = 06:00 UTC、夏季 05:00 UTC、夏令时切换日 03-29 03:30 不存在 / 04:30 = 01:30 UTC）。
- 绝不用无时区信息的日期字符串判断到期：调度器只做毫秒比较。
- 任务详情同时显示计划发布时间、实际开始时间、实际发布时间及延迟原因：job 新增 `startedAt / finishedAt / publishedAt / delayReason / delayUntil` 字段；派发写 `startedAt`，`saveRecord` 与回填链接处写 `finishedAt / publishedAt`，阻塞 / 逾期写 `delayReason`。
- 文件：`src/main/scheduler.cjs`、`src/main/domain.cjs`、`src/main/browser.cjs`（仅 1 行：回填链接处补 `publishedAt`）、`src/renderer/Publishing.jsx`。

### 6. 同专页发布间隔与任务队列

- 保留 V8.1.5 / V8.1.6 的配置中心自定义间隔（`defaultPageIntervalMinutes`，默认 15）与 1–50 浏览器并发；到期任务遵守专页间隔（`findPageIntervalBlocker` 按实际完成时间顺延，间隔未到进 `waiting_interval`，到了自动派发）；同一账号同时只一个独占浏览器任务（browser-queue 同账号互斥）；一个任务异常不阻塞其他专页（per-job try/catch + `PAGE_BLOCKING_STATUSES` 未改）；等待资源的任务显示具体等待原因（见第 8 项）；账号锁与浏览器资源任务结束后正确释放（pump finally）；改并发 / 间隔立即生效，不重启。
- 文件：沿用 V8.1.5 / V8.1.6 的 `planPageTimes` / `findPageBlocker` / `findPageIntervalBlocker` / `browser-queue.cjs`，未改语义。

### 7. 逾期任务处理

- 配置中心加：允许补发的最大逾期时间 `overdueMaxMinutes`（分钟，默认 60，0 表示不补发）、逾期策略 `overduePolicy`（`confirm` 等人工确认 / `reschedule` 重新安排时间 / `skip` 跳过，默认 `confirm`）。
- 已明确授权自动发布、从未提交过、在允许补发窗口内的任务按正常队列继续执行；超过窗口的默认等人工确认（`confirm → paused` + error“已逾期，等待人工确认”），不得一次性集中发布所有积压任务；`reschedule` 按间隔顺延到同专页下一可用槽（`nextAvailableSlot`，标 `autoDelayed`）；`skip → canceled`。
- 已提交过但未取得链接的任务绝不能作为普通逾期任务自动重新发布：`submissionAttemptedAt` 检查保留在 start / tick / activate 全部自动领取路径上。
- 文件：`src/main/scheduler.cjs`（`resolveOverdue`、`nextAvailableSlot`）、`src/main/domain.cjs`（`resolveOverdueSettings`）、`src/renderer/Settings.jsx`。

### 8. 调度器实时状态面板

- 专页排帖页面顶部新增状态卡片，显示：后台调度器（运行中 / 已暂停 / 异常）、当前系统时间、当前软件时区、最近一次调度检查时间、下一次调度检查时间、下一条计划任务时间、距离下一条任务执行的时间、等待定时任务数量、已到期任务数量、正在执行任务数量、等待浏览器资源数量、逾期任务数量、待核查任务数量。
- 数据走现有 state 轮询 / emit 通道：主进程 `rendererState()` 下发 `state.schedulerStatus`（`schedulerStatusForState()`，合并 `scheduler.getStatus()` 与面板派生），bootstrap 5 秒刷新通道复用，不新建状态源；面板每 5 秒刷新，不高频刷。`scheduler:status` IPC 返回同一份派生形状（集成时修掉了一个重复 case：两个 `scheduler:status` 分支并存，第一个返回原始 `getStatus()`、第二个不可达；现统一返回 `schedulerStatusForState()`）。
- 每条任务显示为什么还没执行：优先原样显示调度器写的 `job.delayReason` 中文文本；没有时按状态与时间本地推导（“等待计划发布时间”“等待同专页发布间隔”“等待账号释放”“等待浏览器资源”“需要重新登录”“后台调度器已暂停”）；`failed` 显示 error。不要再让任务只显示待启动而无解释。
- 文件：`src/renderer/Publishing.jsx`（`SchedulerStatusPanel`、每行原因、KPI 加“等待发布间隔”）、`src/main/scheduler-panel.cjs` + `src/renderer/scheduler-panel.mjs`（渲染层与主进程共用同一份推导）、`src/main/main.cjs`。

### 9. 强化定时调度诊断日志

- 增加：调度器初始化成功、运行状态、最近扫描时间及下一次扫描时间、当前有效定时任务数量、任务计划时间及 UTC 时间、任务到期判定结果、任务未执行的具体原因、任务进入队列、浏览器资源分配结果、账号锁获取及释放结果、同专页间隔检查结果、调度器异常及原始异常堆栈、调度器自动恢复结果。
- 常规扫描定期输出汇总日志（空扫描每 12 次约 1 分钟记一条汇总，有到期 / 派发 / 阻塞 / 逾期 / 失败时记详情；同一条等待提示变化时才 emit，不每 5 秒写库；`delayReason` 只在变化时写库）；任务状态变化及异常立即记录；日志带准确日期时间、任务 ID、软件版本、源码位置，最新在最上面。
- 文件：`src/main/scheduler.cjs`（`logErrorDetailed` 结构化日志）、`src/main/logger.cjs`（沿用）、`src/main/diagnostics.cjs`（沿用 V8.1.6 的 `buildDiagnosis` / `logDiagnosis`）。

### 10. 浏览器关闭再修（extra-tabs / other-task）

- 用户日志里的 `reason: extra-tabs` 与 `reason: other-task` 已查实：V8.1.6 的 `decideAutoCloseBrowser` 里 `pageUrls.length > 1 → {close:false, reason:'extra-tabs'}`，一票否决、什么页都不关；`pageUrls` 只是 `meaningfulPagesOf(context)` 的 URL 字符串，无任何归属区分；`other-task` 对应旧 reason `other-running-task`（同账号其他运行任务）与 `other-draft`（他人待核查草稿）。
- 按任务归属重做：`pageRegistry: Map<page, {taskId, jobId, accountId, kind, registeredAt}>`，`kind` 为任务 type 或 `review` / `lookup`；`getPage` 全部 8 处调用点与草稿页复用时登记，关闭时注销，context 关闭时按账号整批清除；未登记的标签页一律视为用户在用，绝不关闭。
- `decideAutoCloseBrowser` 重构为按归属决策的纯函数：输入 `{settingEnabled, taskType, taskStatus, taskId, accountId, runningTasks, otherDrafts, ownPages, otherTaskPages, userPages, reviewPages, contextExists}`，输出 `{close, reason, closePages, keepReason}`；旧 `extra-tabs` 已取消——多标签页不再一票否决，`close:false` 时 `closePages` 仍列出本任务自己的页并照常关闭，只有浏览器保留；`needs_user` 时 `closePages=[]`（本任务页保留供核查）。旧调用只传 `pageUrls` 时兼容（第 1 个当本任务页）。
- 关闭执行（`applyCloseDecision`，发布与采集共用）：先关 `closePages`（逐页关闭 + 注销 + 日志，单页失败不影响其他页与发布结果），再若 context 里只剩 about:blank 顺手关掉空白页；`decision.close` 时关 context（10 秒超时），随后取 `context.browser()`——若关完仍连接则再 `browser.close()`，仍连不上记残留 warn；成功后删 contexts、清登记、记关闭成功日志；失败记结构化诊断，发布本身不受影响。
- 待核查窗口登记为 review 窗口（`registerReviewWindow` + `task.reviewWindow`），保留的本任务页改登记为 `review`；关闭复用已有的 `browser:close-review-window` IPC（先关 review 登记页）。
- 账号锁 / 并发释放：关闭路径不调 `queue.release()`——队列唯一释放出口仍是 pump 的 `finally`（在关闭里调会造成双重释放，且下一任务会提前启动、可能抢到正在收尾的同账号 context）；关闭成功后记“释放将由 pump-finally 完成 + 当前队列状态”，pump 的 finally 里记每次释放结果。
- `locator.count: Target page, context or browser has been closed`：新增 `BrowserClosedError`（code `browser-closed`）、`isPageClosed` / `isContextClosed`（`isClosed()` / `pages()` 抛错即视为已关闭，均 try/catch 包住；没有 `pages()` 方法的 stub context 不当作已关闭）、`assertPageOpen` / `assertContextOpen` / `wrapClosedError` / `isTargetClosedError`，已接入 `firstVisible`、`countVisible`、`inspectLogin`（入口 + `context.cookies`）、`getPage`、`click` / `fill` 包装、`step`；`loginOne` 的 `guardedInspect` 补全为统一守卫：遇已关闭错误重建一次（同 context 开新页，否则重建 context；重建后新页先回 Facebook 首页再核查），重建失败抛 `BrowserClosedError`，由 `runTask` 按任务失败处理（`safeError` 新增 `browser-closed` 分支）；发布任务绝不因此重发。
- 文件：`src/main/browser.cjs`、`tests/v817-browser-close.test.cjs`（24 个，全部通过）。

### 11. 保留链接回填功能

- 用户日志里已出现的 `verified-author-recent-new-image-match`、`strict-pixel-match`、发布链接写入成功、发布完成实际帖文链接已保存——本次未动：V8.1.4 的像素阈值（tier-1 meanDiff≤8 且 outlier≤0.20，tier-2 meanDiff≤10 且作者+目标+近期+单图全匹配）、`pageAuthorMatches`（stored ID / acting ID / 短链 / 显示名）、基线滚动、`recheck-link`、提交后防重发机制一律保留。
- 本次对 `browser.cjs` 的唯一其他改动是回填链接处补 `publishedAt`（与已有 `finishedAt` 同值来源）。

### 12. 实际运行与模拟定时测试

见 `TEST_REPORT_V8_1_7.md`。全套测试 486 个，482 通过，0 失败，4 跳过（既有跳过）；新增 V8.1.7 测试 54 个，全部通过；`npm run build:ui`、`npm run check`、`npm run selftest` 全部通过。

## 集成时修掉的问题

1. `main.cjs` 里 `dispatch` 的 switch 出现重复 case：`scheduler:status`、`jobs:preview-activation`、`jobs:activate-legacy` 各出现两次（两路并行写入），第一个返回原始 `getStatus()`、第二个不可达。已删掉重复分支，统一为一个 `scheduler:status` 返回面板派生形状 `schedulerStatusForState()`（与 bootstrap 下发的 `state.schedulerStatus` 同源）。
2. `powerMonitor` resume 事件：调度器那一路只做了 tick 内间隔检测（>60 秒记休眠恢复日志），集成时补上 `main.cjs` 的 `powerMonitor.on('resume')`（恢复后立即 tick 一次）与 `on('suspend')`（记日志），均包 try/catch。
3. `isContextClosed` 初版把无 `pages()` 方法的 fake context 判为已关闭，导致 9 个旧 login 测试失败；已改为“只有 `pages` 是函数且调用抛错才视为已关闭”，全量恢复 0 失败。
4. `task.autoCloseDecision` 存到任务上时只存 URL 摘要——直接存 page 对象会让 `waitForTask` / `listTasks` 的 `structuredClone` 报错，已修。

## 改动文件清单

- `src/main/scheduler.cjs`（重写，保留原有间隔/阻塞纯函数）、`src/main/domain.cjs`、`src/main/main.cjs`、`src/main/preload.cjs`、`src/main/browser.cjs`、`src/main/scheduler-panel.cjs`（新增）、`src/main/store.cjs`（`ROW_DELETABLE_STATUSES` 加 draft / waiting_interval）
- `src/renderer/Publishing.jsx`、`src/renderer/Settings.jsx`、`src/renderer/counts.mjs`、`src/renderer/ui.jsx`、`src/renderer/scheduler-panel.mjs`（新增）、`src/renderer/styles.css`（仅加 `.wait-reason` 一行）
- `tests/v817-scheduler.test.cjs`（新增 18）、`tests/v817-tray-panel.test.cjs`（新增 12）、`tests/v817-browser-close.test.cjs`（新增 24）；`tests/scheduler.test.cjs` 改 2 个与新状态机直接冲突的断言（“重启后 armed 恢复”与“到期 armed 无需手动启动即派发”）；`tests/v815-main.test.cjs`、`tests/v816-preflight-close.test.cjs` 只改 `decideAutoCloseBrowser` 新形状的期望值。

## 未验证（必须如实说明）

- 真实 Facebook 发帖未验证（未登录、未发帖）：定时自动派发、自动关闭、preflight、间隔队列的真实浏览器行为，需用户在 Windows + 真实账号上用指定测试任务验证。
- Windows 安装包未在本机生成：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包；`build_windows.bat` 已核对存在，需用户在 Windows 上运行。
- Electron 界面人工检查未完成：本机无显示器，启动报 `Missing X server or $DISPLAY`；托盘、状态面板、最小化到托盘、开机自启只由构建 + 单元测试覆盖。
- 托盘与开机自启无法在 Linux 上点按验证；`dialog.showOpenDialog` 同样未变（V8.1.6 的未验证项延续）。
- `logErrorDetailed` 的 `sourceLine` 仍为 null（用 `sourceFile` + 函数名 + phase 定位）；`queued` 与 `needs_review` 的前一条任务不阻塞后一条（`PAGE_BLOCKING_STATUSES` 语义未变）。
