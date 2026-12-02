# Muse Publish V8.1.6 测试报告

> 测试时间：2026-11-29（UTC）。测试环境：Linux（本机无显示器、无 Chrome/Edge）。
> 全部验证均为单元测试 + 假浏览器 + 构建/自检；真实 Facebook 发帖、Windows
> 安装包、Electron 真机界面、文件选择器点按均未在本机验证（见末尾“未验证”）。

## 测试结果总览

- 全套 `npm test`：**431 个，427 通过、0 失败、4 跳过**（4 个跳过为既有跳过）。
- 新增 v816 测试 **72 个，全部通过**：
  - `tests/v816-interval-queue.test.cjs`：18 个
  - `tests/v816-preflight-close.test.cjs`：17 个
  - `tests/v816-cleanup-count.test.cjs`：11 个
  - `tests/v816-auth-backup.test.cjs`：15 个
  - `tests/v816-integration.test.cjs`：6 个
- `npm run build:ui` 通过，`npm run check` 通过，`npm run selftest` 通过。
- 旧测试同步更新：`tests/v814-queue.test.cjs`（并发上限断言 1–10 → 1–50；
  maxBrowsers=1 的双开测试改成同账号；发布夹具空扫描 3→7 次）、
  `tests/browser-state.test.cjs`（发布夹具空扫描 3→7 次）。

## 15 个验收点逐项核对

| # | 验收点 | 结果 | 依据 |
|---|---|---|---|
| 1 | 同专页 5 条任务按自定义间隔正确安排（5 条 08:00 起、间隔 15 分钟 → 08:00/08:15/08:30/08:45/09:00） | ✅ 通过 | `planPageTimes` 单元测试锁定该例子；`createJobs` 按专页分组展开；不同专页独立、冲突自动顺延的测试均通过 |
| 2 | 修改间隔时间后无需重启即可生效 | ✅ 通过 | `saveSettings` 同步新旧两键；`createJobs` 与立即执行排队每次都读当前配置；测试覆盖改配置后后续任务用新间隔 |
| 3 | 待启动、已取消、已暂停及失败任务可以正确清理 | ✅ 通过 | `counts.mjs` 白名单 + `deleteJobRows` 兜底测试通过；批量一键清理待启动/已取消/提交前失败与清理已选已接线；只删 jobs 行，records 不动 |
| 4 | 待核查任务可以归档，同时保留防重复发布记录 | ✅ 通过 | `jobs:archive` 只移出 needs_review/awaiting_review/posted 行，records 与 postedPositions 保留；归档通知明确写“提交记录与防重发标记已保留，不会重发”；测试覆盖 |
| 5 | 浏览器并发设置支持 1–50 | ✅ 通过 | `clampMaxBrowsers` 边界测试（0→1、51→50、非数字→默认 2）；配置中心数字输入框 1–50，可手动输入 |
| 6 | 修改并发数量后立即生效 | ✅ 通过 | `setMaxBrowsers` 立即生效；降低上限不中断正在执行的任务（只影响后续放行），测试锁定 |
| 7 | 同一账号不会同时执行多个独占任务 | ✅ 通过 | browser-queue 同账号互斥 + 调度器放行叠加，测试覆盖；`contextCap == maxBrowsers` |
| 8 | 任务结束后浏览器及后台资源正确关闭 | ⚠️ 部分验证 | 关闭决策、关闭后残留核对、采集后关闭、待核查窗口释放与 `closeReviewWindow` 均有单元测试通过；但真实浏览器进程是否残留只能在 Windows 真机上确认（见未验证） |
| 9 | 发布前内容检查实际执行 | ⚠️ 部分验证 | preflight 分阶段、networkidle 等待、滚动加载到检查数量/时间上限、每阶段记耗时，均有单元测试通过；真实 Facebook 页面行为未验证 |
| 10 | Service Account JSON 可以通过选择本地文件导入 | ⚠️ 部分验证 | `auth:pick-service-account` / 目录列账号 / `auth:use-service-account` 的解析、校验、vault 存储均有单元测试通过；`dialog.showOpenDialog` 在 Linux 上无法点按验证 |
| 11 | OAuth Token JSON 可以通过选择本地文件导入 | ⚠️ 部分验证 | `auth:pick-oauth` 解析、客户端配置文件拒绝、refresh_token 刷新路径、只有短期 token 过期时明确失败，均有单元测试通过；文件选择器点按未验证 |
| 12 | Google 表格与网盘功能正常 | ⚠️ 部分验证 | `google.cjs` 全部读 token 的调用点已核对改成新格式（先读 vault，过期刷新，旧 `driveToken` 一次性迁移）；轻量验证（Drive about）有单元测试；真实 Google API 调用未验证 |
| 13 | V6 迁移入口已移除 | ✅ 通过 | Settings 备份页“从 V6 数据文件迁移”卡片已删；`legacy:import` 已从 main dispatch 与 preload 白名单移除（测试断言）；恢复卡片与备份弹窗不再提 V6；`backups.cjs` 内部的旧 `.fbbackup` 解密兼容保留（界面无入口） |
| 14 | 数据导入、导出及错误诊断功能正常 | ✅ 通过 | 备份往返测试通过（帖文/专页/小组/发布记录/排帖任务/普通配置齐全）；诊断导出脱敏测试通过（private_key / access_token / refresh_token / password 不出现在输出）；诊断文件现带资源快照 |
| 15 | 软件重启后所有配置保持不变 | ✅ 通过 | 新设置 `defaultPageIntervalMinutes`、`preflightContentCheckCount` 走正常 settings 持久化；`saveSettings` 同步新旧间隔键；`normalizeLegacyState` 回填旧备份的间隔值；自检含备份恢复 |

## 逐项说明（任务 1–10 的其余要点）

- **立即执行按专页间隔顺次排开**：`planStartNowTimes` 测试锁定——同专页
  首条立即执行、后续按间隔延后，不同专页可并行；`jobs:run-now` 的
  `intervalMinutes` 已直通调度器（集成补，之前界面传的间隔被忽略）。
- **重新计算发布时间**：`replanJobTimes` 只算预览不改任务，
  `applyReplannedTimes` 只在确认后写回；测试锁定预览不覆盖。
- **按钮计数**：10 条里 9 条待核查只算 1 条，测试锁定；查实 8.1.5 代码里
  待核查本来就不计入 `readyNow`，截图最可能是旧构建（见升级说明 §13）。
- **排帖清理状态表**：每行按状态渲染操作；`running` 只能请求停止，
  `posted` 只归档不删记录，`needs_review` 归档保留记录；测试覆盖。
- **资源监控**：`collectResourceSnapshot` 用实测 `process.memoryUsage()` /
  `os.freemem()` / `os.totalmem()`，可用内存 < 15% 或 < 512MB 时警告；
  5 秒缓存；任务中心每 3 秒刷新运行中/排队/待核查/可用名额。
- **待核查窗口**：不占并发名额，登记在任务上，可用任务详情“关闭待核查窗口”
  关闭；同账号有运行中任务时不关。
- **内容检查数量**：新增可配置设置 `preflightContentCheckCount`（默认 3，
  范围 1–20），集成测试锁定 clamp 与 `maxArticles` 行为。
- **日志诊断**：`buildDiagnosis` / `logDiagnosis` 结构化字段（任务号、阶段、
  状态、原因、源码位置、原始堆栈）；关闭失败、并发超限、时间冲突、内容检查
  失败、授权文件无法读取、Token 过期/刷新失败、链接无法确认均已接线。

## 未验证（必须如实写明）

- **真实 Facebook 发帖未验证**（未登录、未发帖）：自动关闭、preflight 各阶段、
  专页间隔队列、登录-all 串行关窗、待核查窗口的真实浏览器行为，需用户在
  Windows + 真实账号上用指定测试任务验证。
- **Windows 安装包未在本机生成**：`electron-builder --win` 在 Linux 上无法产出
  NSIS 安装包；`build_windows.bat` 已核对存在，需用户在 Windows 上运行。
- **Electron 界面人工检查未完成**：本机无显示器，启动报
  `Missing X server or $DISPLAY`；配置中心 6 组卡片、排帖清理按钮、授权文件
  选择界面、任务中心资源状态只由构建 + 单元测试覆盖。
- **文件选择器（`dialog.showOpenDialog`）在 Linux 上无法点按验证**：Service
  Account / OAuth 的选文件、选目录流程只由解析与存储的单元测试覆盖，真机上
  第一次选文件时请留意是否弹出 Windows 文件选择窗口。
- `logErrorDetailed` 的 `sourceLine` 记为 null（无可靠运行时行号捕获），用
  `sourceFile` + 函数名 + phase 定位。
- `findPageIntervalBlocker` 只看有 `finishedAt`/`published` 的已完成任务；
  旧数据缺完成时间时不拦。
- `startNow`（立即执行）会把一批任务按专页间隔顺次排开——首条立即执行，
  后续按间隔延后执行；如需“立即执行但仍全部马上跑”，需另定规则。
- `queued` 与 `needs_review` 的前一条任务不阻塞后一条（`PAGE_BLOCKING_STATUSES`）；
  如用户希望全拦，需改该常量。
