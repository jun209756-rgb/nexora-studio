# Lane A → 总协调接线需求（V8.1.11）

A 路只改了以下文件，绝不碰别的路的文件：
`src/main/browser.cjs`、`src/main/color-post-adapter.cjs`、`src/main/browser-preflight.cjs`、
`src/main/logger.cjs`（`src/main/color-bg-publish.cjs`、`src/main/browser-queue.cjs`
经核查无需改动，未碰），新测试 `tests/v8111-publish-*.test.cjs`。

以下接线工作 A 路无权改文件（`src/main/main.cjs`、`preload.cjs`、`domain.cjs`、
`scheduler.cjs`、renderer 文件归总协调），请总协调按本文件实施。A 路已把
全部纯函数与调用点准备好，接线处只需调用/加键，不需重写逻辑。

## 0. 先说结论：大部分键已经有了，只差一个

写本文件时核查发现，C1 路（或更早的并行工作）已经在 `domain.cjs` 与
`Settings.jsx` 里加好了 A 路原计划要的设置键与界面，A 路代码直接读
这些现成键，**不要再另建同名/近似键**（尤其不要建 `closeBrowserAfterDiagnosis`——
A 路早期草稿曾用这个名字，现已改读现成键，见 §1）。真正还缺的只有 §2
的一个键。

## 1. 已存在、无需接线的设置键（A 路已在读，仅供总协调核对无重复）

| 设置键 | 位置 | 默认值 | A 路读取点 |
|---|---|---|---|
| `autoCloseBrowserAfterDiagnostics`（布尔，“保存诊断信息后自动关闭浏览器”） | `domain.cjs` SETTINGS + 默认 `true`；`Settings.jsx` 已有 Switch（`autoCloseDiag`） | `true`（开） | `browser.cjs` → `shouldCloseBrowserAfterDiagnosis(settings)`：键不存在或不为 `false` 时按开处理。`maybeAutoClosePostBrowser` 据此把提交前失败（`failed`）与已提交待核查（`needs_user` 且已提交）任务的浏览器关掉，草稿/其他任务页/用户页仍保留 |
| `preflightHomeCheckWaitMs` | `domain.cjs` 默认 `DEFAULT_TARGET_CHECK_WAIT_MS`（5000 毫秒）；`Settings.jsx`（`V8111_DEFAULTS`，秒/分钟输入） | 5000 毫秒 | `browser.cjs` → `runBrowserPreflight` 首页检查段 goto 超时 |
| `preflightPageCheckWaitMs` | 同上 | 5000 毫秒 | `runBrowserPreflight` 专页检查段 goto 超时 |
| `preflightGroupCheckWaitMs` | 同上 | 5000 毫秒 | `runBrowserPreflight` 目标段 goto 超时（目标为小组时） |
| `preflightManualPreviewMs`、`postPublishManualViewMs` | 已存在，默认 0 | 0（不预览） | 发布前人工预览 / 发布后人工查看等待（未改动） |
| `preflightPageLoadWaitMs`、`preflightContentWaitMs`、`preflightContentCheckCount`、`postPublishCheckWaitMs` | 已存在 | 见 `domain.cjs` / `browser-preflight.cjs` | 未改动 |

三段检查时间的钳制函数 `clampPrePublishStageWaitMs` 在
`browser-preflight.cjs`：缺值回退 15000 毫秒，上限 60000 毫秒，下限 0。

## 2. 唯一还缺的设置键：`postPublishDisplayCheckWaitMs`

- **用途**：发布后专页/小组显示检查（`runPostPublishDisplayChecks`，见 §4）
  每次打开目标页的 goto 超时。找不到帖文只记警告，不推翻发布结果。
- **键名**：`postPublishDisplayCheckWaitMs`
- **类型/单位**：整数，毫秒
- **默认值**：15000
- **范围**：0–60000（0 表示不等，直接按当前页面扫描一次）
- **接线**：
  1. `domain.cjs`：加入 `SETTINGS` 集合；`defaults` 里加
     `postPublishDisplayCheckWaitMs: 15000`（与 `postPublishCheckWaitMs`
     同一区域）；如有 settings 校验/钳制函数，按
     `preflightHomeCheckWaitMs` 的同款写法处理（缺值→默认，超限→60000）。
  2. `Settings.jsx`：在发布任务设置区加一个时长输入，复用
     `preflightHomeCheckWaitMs` 的秒/分钟输入写法（`durationToMs` /
     `durationToDisplay` + `V8111_DEFAULTS` 条目），标签建议
     “发布后显示检查等待上限”，提示“打开专页/小组首页找刚发帖文的最长等待”。
- **A 路已就绪的读取点**：`browser.cjs` →
  `runPostPublishDisplayChecks` 用
  `clampPostPublishDisplayWaitMs(state().settings?.postPublishDisplayCheckWaitMs)`；
  钳制函数 `clampPostPublishDisplayWaitMs` 已在 `browser-preflight.cjs`
  （默认 15000，上限 60000），键不存在时自动回退到默认值，**不加键
  也能跑，加键后界面可调**。

## 3. IPC：无新增

A 路不需要新 IPC，现有两条已够用（均已在 `src/main/main.cjs` 接线，A 路
流程直接复用）：

- `jobs:finish-preview`（`main.cjs:307`）：发布前人工预览 / 发布后人工
  查看的“提前完成”按钮。A 路未改其调用约定。
- `browser:close-review-window`（`main.cjs:306`）：任务详情里“关闭待核查
  窗口”。待核查任务按 §1 的设置关浏览器后，用户从任务详情重新打开核查
  仍走原有入口（`recoverOpenedLink` 未改入口名）；用户在小组首页点
  “读取已打开帖文链接”时，`browser.cjs` 的 `recoverOpenedLink` 现给
  明确提示“请先点进帖文详情页再点此按钮”，不再只报程序错误——提示文本
  在 `browser.cjs` 里，不需要新 IPC。

## 4. A 路新增的内部函数（都在 A 路文件内，总协调只需知道存在，不接线）

- `browser.cjs`：`createPublishStageTracker` / `withStageTimeout` /
  `StageTimeoutError` / `assessComposerUploadState` /
  `waitForComposerUploadState` / `assessLocalUploadFile` /
  `inspectLocalUploadFile` / `resolveSubmissionState` /
  `shouldCloseBrowserAfterDiagnosis` / `deriveCloseResult` /
  `runPostPublishDisplayChecks`；阶段表 `PUBLISH_STAGES_WEB` /
  `PUBLISH_STAGES_COLOR_BG` / `PUBLISH_STAGE_LABELS` /
  `PUBLISH_STAGE_TIMEOUTS_MS`（均已导出供测试）。
- `browser-preflight.cjs`：`assessHomeCheck` / `assessPageHomeCheck` /
  `assessGroupCheck` / `assessPublishedDisplay` /
  `buildPostPublishCheckItems` / `clampPrePublishStageWaitMs` /
  `clampPostPublishDisplayWaitMs`。
- `color-post-adapter.cjs`：`validateImageFile` /
  `describeUploadResponse` / `summarizeResponseShape`；
  `publishColorPost` 现返回提交三态 `submitted: 'yes' | 'no' | 'unknown'`。
- `logger.cjs`：`sourceLocationFromStack`；`logErrorDetailed` /
  `buildDiagnosis` 现补 `sourceFunction` / `submissionState` /
  `publishStage` 字段。

## 5. 请总协调核查的两件事（A 路无权改 `scheduler.cjs`，只能说明行为变化）

### 5.1 提交前失败的任务状态从 `paused` 改为 `failed`

`browser.cjs` → `runTask` 的 catch 里，确认尚未提交的发布失败现在把
job 置为 `failed`（旧代码是 `paused`），并写明原因；任务本身也记 `failed`。
直接适配传图失败（`publishColorPost` 返回 `submitted: 'no'`）同样在
`preparePost` 里把 job 置为 `failed`，任务记 `failed`，**不写任何提交标记**，
详情日志的 `publishResult` 写 `not-submitted`（旧代码误写
`submitted-link-unconfirmed`）。

请核查 `scheduler.cjs` / 排帖调度：

- `failed` 状态的 job 是否与旧的 `paused` 一样释放专页任务锁（A 路的
  假设：是；如不是，请在调度层把 `failed` 按可重排处理，不要让它永久
  占锁）。
- `failed` 的 job 是否能在界面上重新安排（可重新安排是 P0-3 的要求）；
  如调度层只认 `paused` 为可重排，请补 `failed`。

### 5.2 间隔起算点 `intervalBaseAt` 只对已提交任务写

`finalizePublishTaskEnd` 本身未改口径（无 `submissionAttemptedAt` 时直接
返回，不写 `intervalBaseAt`）。A 路的改动：

- `runTask` 成功路径：`preparePost` → `maybeAutoClosePostBrowser`（包一层
  `close-browser` 阶段）→ `finalizePublishTaskEnd(task, deriveCloseResult(task))`，
  与旧流程一致，只是关闭结果改由 `deriveCloseResult` 统一推导。
- `runTask` 的 catch：**仅当 `resolveSubmissionState` 确认已提交时**才调
  `finalizePublishTaskEnd`；确认未提交的失败不写 `intervalBaseAt`（下一条
  同专页任务不应从一次没提交的失败起算间隔）。
- 例外：catch 里若本任务已在编辑器里填好草稿（`draftPages` 有登记），
  **不自动关浏览器**——草稿是未保存的人工可续操作，关掉就丢了，留给用户
  在窗口里手动提交或丢弃；此时也不写 `intervalBaseAt`。请总协调确认该
  例外符合预期 UX（A 路认为符合 P0-4“关闭无用标签页”的本意：已填草稿
  不是无用标签页）。

## 6. A 路改动文件清单（供总协调合并时核对）

- `src/main/browser.cjs`（阶段机、适配器分支三态、网页分支阶段、显示检查、
  关闭决策、runTask 收尾、导出）
- `src/main/color-post-adapter.cjs`（上传校验、响应形态日志、提交三态、超时）
- `src/main/browser-preflight.cjs`（首页/专页/小组/显示纯检查、逐项清单、
  时间钳制）
- `src/main/logger.cjs`（`sourceLocationFromStack`、新诊断字段）
- 新测试：`tests/v8111-publish-stages.test.cjs`、
  `tests/v8111-publish-adapter.test.cjs`、
  `tests/v8111-publish-close.test.cjs`、
  `tests/v8111-publish-postcheck.test.cjs`、
  `tests/v8111-publish-preflight.test.cjs`
- 未碰：`src/main/main.cjs`、`preload.cjs`、`domain.cjs`、`store.cjs`、
  `scheduler.cjs`、`background-collect.cjs`、任何 renderer 文件、
  `src/main/color-bg-publish.cjs`、`src/main/browser-queue.cjs`、
  V8.1.10 树与 zip。
