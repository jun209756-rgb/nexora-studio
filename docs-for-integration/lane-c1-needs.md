# C1 路集成需求 (Muse Publish V8.1.11) — P1 任务管理 + 设置 + 小组人数数据层

作者: C1 路开发员, 2026-11-29。C1 路不碰 `main.cjs` / `preload.cjs` /
`browser.cjs` / `background-collect.cjs` / `color-*.cjs` /
`Management.jsx` / `Forms.jsx` / `Insights.jsx` / `imports.cjs`。

## 0. 结论先行: 不需要新 IPC, `main.cjs` 不需要改

- 批量清理: 渲染层调已有 `jobs:cleanup-by-status`
  (`{statuses: [...], ids?: [...]}` → `{deleted, deletedIds, skipped: [{id, reason}]}`)。
  `main.cjs` 已优先走 `domain.cleanupJobsByStatus` (C1 在 `domain.cjs` 里新增);
  只有当它不存在时才回退到 `store.cjs` 的 `deleteJobRows`。总协调只需确认
  回退路径未被别的改动删掉即可, 不用接线。
- 立即执行: 已有 `jobs:run-now` → `scheduler.startNow` (C1 未改其语义, 只在
  `scheduler.start()` 里把 `awaiting_manual` 的拒绝原因文案与
  `needs_review`/`awaiting_review`/`rechecking` 区分开)。
- 设置保存: 已有 `settings:save`, 新键全部走 `domain.cjs` 的 `SETTINGS` 集合
  与 `saveSettings` 钳制, 无需新通道。
- 快捷排帖时间: 纯函数在 `domain.cjs` (`computeQuickStartTime` 等),
  渲染层 `Publishing.jsx` 直接算, 不走 IPC。

## 1. 给 A 路 (浏览器/提交状态机) 的契约

### 1.1 C1 新增的设置键 — A 路代码直接读, 不要重复定义

| 设置键 | 类型 | 默认值 | 钳制 | A 路读取点 (按 lane-a-needs.md §1 核对) |
|---|---|---|---|---|
| `defaultScheduleDelayMs` | 毫秒 | 180000 (3 分钟) | 0–86400000 | 排帖默认值, 渲染层读 |
| `preflightHomeCheckWaitMs` | 毫秒 | 5000 | 0–60000 | `browser.cjs` → `runBrowserPreflight` 首页检查段 |
| `preflightPageCheckWaitMs` | 毫秒 | 5000 | 0–60000 | 同上, 专页检查段 |
| `preflightGroupCheckWaitMs` | 毫秒 | 5000 | 0–60000 | 同上, 目标为小组时 |
| `autoCloseBrowserAfterDiagnostics` | 布尔 | `true` (开) | 非 `false` 即开 | `browser.cjs` → `shouldCloseBrowserAfterDiagnosis` |
| `postPublishDisplayCheckWaitMs` | 毫秒 | 15000 | 0–60000 | `browser-preflight.cjs` → `clampPostPublishDisplayWaitMs` |

- `postPublishDisplayCheckWaitMs` 是 lane-a-needs.md §2 唯一还缺的键,
  **C1 已按该文档写的规格补齐** (domain.cjs `SETTINGS` + 默认 15000 +
  `saveSettings` 钳制 0–60000 + `Settings.jsx` 时长输入框
  “发布后展示检查时间上限” + 导出 `DEFAULT_POST_PUBLISH_DISPLAY_CHECK_WAIT_MS`)。
  A 路不要再加一遍; 钳制函数 `clampPostPublishDisplayWaitMs` 仍在 A 路的
  `browser-preflight.cjs` 里, 与 C1 的 `clampTargetCheckWaitMs(值, 15000)` 同口径。
- 其余已存在的键 (C1 未改): `preflightPageLoadWaitMs` (15000)、
  `preflightContentWaitMs` (5000)、`preflightContentCheckCount` (3)、
  `preflightManualPreviewMs` (0)、`postPublishCheckWaitMs` (45000)、
  `postPublishManualViewMs` (0)、`autoCloseBrowserAfterPost` (true)、
  `maxBrowsers` (1–50, 未动)。

### 1.2 “提交前失败”口径 — 与 A 路提交状态机对齐

- C1 的判定 (domain.cjs `isPreSubmitFailure`): `status === 'failed' && !submissionAttemptedAt`。
  只有 A 路判定为 `submitted=false` 的失败 (从未进入提交阶段, 无
  `submissionAttemptedAt`) 才能进“一键清理提交前失败”。
- 已提交的失败 (`submissionAttemptedAt` 已写) 只能进待核查清理, 且清理时
  不删防重发标记。A 路若改动 `submissionAttemptedAt` 的写入时机, 请通知 C1,
  否则口径会漂移。

### 1.3 批量清理的安全不变量 — A 路/总协调复核用

- 无发布记录且已提交 (`submissionAttemptedAt` 已写) 的任务行本身就是
  防重发标记: `classifyJobCleanup` 返回 `skip`, 原因含“回填真实链接”,
  行不删; 只有已有发布记录 (记录接管标记) 或从未提交过的任务行才可删。
- 已删行的任务若其位置已有发布记录, `createJobs` 仍会因记录命中而抛错
  (测试已覆盖), 不会重发。
- 清理只删 `jobs` 行, 绝不碰 `records` / `posts` / `pages` / `groups` /
  已确认的真实链接 / 采集结果。`cleanupJobs()` (旧函数) 故意未改,
  v813 测试锁定其行为。

### 1.4 重要: 全量测试里 33 个失败与 C1 无关 (请 A 路认领)

- 全量 `npm test`: 707 个测试, 670 通过, 33 失败, 4 跳过。
  33 个失败全部是浏览器流程测试 (browser.cjs / browser-preflight.cjs 区域,
  如 v818-interval-phases 3 个、v8.0.x 浏览器发布系列等)。
- 隔离验证 (2026-11-29): 把 C1 的 `domain.cjs` + `scheduler.cjs` 临时换回
  V8.1.10 原版, 同样 3 个 v818 测试仍失败; 全量失败集合与 C1 版本相比,
  非 C1 测试的失败集合完全相同 (C1 的 48 个新测试在旧版 domain 下失败是
  预期内的——它们测的是新函数)。结论: 这些失败来自 8.1.11 树里别的路
  (主要是 browser.cjs / browser-preflight.cjs) 的改动, 不是 C1 引入的回归。
  C1 未碰那些文件, 请 A 路自行修复, 不要算在 C1 头上。

## 2. 给 C2 路 (小组界面) 的契约

- 小组行字段: `memberCount` (数值 | `null`, 未知为 `null`, 绝不是 0)、
  `memberCountUpdatedAt` (ISO 时间戳字符串 | `''`)。
- 解析逻辑只有一份, 两端共用, 不要各写一份:
  - 主进程 `src/main/member-count.cjs`: `parseMemberCount` / `formatMemberCount`
    / `isKnownMemberCount` / `MEMBER_COUNT_UNKNOWN_LABEL='未知'`。
  - 渲染层 `src/renderer/member-count.mjs`: 直接 re-export 上述模块
    (与 `scheduler-panel.mjs` 同款写法)。
  - `domain.cjs` 也 re-export `parseMemberCount` / `formatMemberCount`
    (供 C2 的 `groups-library.mjs` / 导入路径调用)。
- `parseMemberCount` 口径: 数字直通; 字符串去千位分隔符 (半角/全角逗号)、
  全角数字、后缀 `人`/`members`、缩写 `k/K` ×1000、`万` ×10000、`M` ×1e6、
  前缀 `约`; 空/非法/负数返回 `null`, 绝不返回 0; `0` 本身是合法值。
- 匹配逻辑 (domain.cjs): `groupUpsertKey(input)` — 优先显式 `id`,
  其次从 `url` 的 `/groups/<数字>` 取 ID; `prepareEntity('groups', …)`
  在 `id` 缺失时同样从链接推导; `importEntities('groups', …)` 在查表前
  先用 `groupUpsertKey` 补齐 `id` 再 upsert, 避免同一小组重复创建
  (此为 C1 在测试中抓到的真 bug: 只在 `prepareEntity` 里推导会晚一步,
  查表用的还是原始空 `id`, 已修)。
- 时间戳规则: 人数变化才刷新 `memberCountUpdatedAt = now()`; 人数不变不刷新;
  输入显式为空清除人数与时间戳; 输入未提供人数时保留原值与原时间戳。
- 字段定义供 C2 接模板/手动录入: `domain.cjs` 导出
  `GROUP_MEMBER_COUNT_IMPORT` (字段名 `memberCount`, 别名见该常量)。
- **不在 C1 文件归属内, 请总协调指派**: `imports.cjs` 的
  `aliases.groups.memberCount` (别名: 小组总人数/总人数/小组人数/成员数/
  memberCount/members) 与 `parseImport('groups', …)` 里对该列调用
  `parseMemberCount` (C2 的 lane-c2-needs.md §39–43 已列出需求)。
  C1 的 domain 侧已全部就绪, 只等 imports.cjs 接线。

## 3. 给总协调的核对清单

- [ ] `main.cjs` 无需改动: `jobs:cleanup-by-status` 已优先走
  `domain.cleanupJobsByStatus`; `jobs:archive` 回退 `store.cjs` 的
  `archiveJobRows` 仍在 (C1 故意未在 domain 里定义 `archiveJobs`, 保持回退)。
- [ ] `store.cjs` C1 未改动 (memberCount 持久化不需要动 store, 行字段直接存)。
- [ ] `imports.cjs` 的 memberCount 别名与 parseImport 接线 (见 §2 末尾)。
- [ ] A 路确认 §1.1 的键无重复定义, 且 `postPublishDisplayCheckWaitMs`
  不再由 A 路补加。
- [ ] 33 个浏览器流程测试失败由 A 路认领修复 (见 §1.4)。
- [ ] `npm run build:ui` 与 `npm run check` 已通过
  (dist 已随 C1 的 Settings/Publishing 改动重新构建)。

## 4. C1 改动文件清单 (供总协调合并时核对, 勿覆盖)

- `src/main/domain.cjs` — 新设置键/钳制/默认值、快捷排帖纯函数、清理分类
  与 `cleanupJobsByStatus`、小组 memberCount 字段与 upsert 逻辑、
  `postPublishDisplayCheckWaitMs` (A 路补项)。
- `src/main/scheduler.cjs` — `start()` 拒绝原因文案区分
  (`awaiting_manual` vs 待核查)、`nextAvailableSlot` 逾期顺延下限
  (上一条完整任务结束 + 间隔)。
- `src/main/member-count.cjs` (新增) / `src/renderer/member-count.mjs` (新增)。
- `src/renderer/Settings.jsx` — 新时长输入与开关 (含
  `postPublishDisplayCheckWaitMs`)。
- `src/renderer/Publishing.jsx` — 仅 ScheduleView (清理按钮) 与
  SchedulePostModal (快捷时间胶囊 + 默认延迟 + 间隔文案), LibraryView 未动。
- `src/renderer/styles.css` — 仅追加 `/* v8111-c1 */` 块。
- `tests/v8111-scheduler-cleanup.test.cjs` / `v8111-scheduler-runnow.test.cjs` /
  `v8111-scheduler-quicktime.test.cjs` / `v8111-scheduler-interval.test.cjs` /
  `v8111-scheduler-membercount.test.cjs` (新增, 共 48 个测试, 全部通过)。
- 本文件 `docs-for-integration/lane-c1-needs.md` (新增)。
