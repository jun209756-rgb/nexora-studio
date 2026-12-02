# Muse Publish V8.1.11 修改文件清单

> 基于 V8.1.10 树。8.1.10 树与 zip 未动。未列出的文件未改动。

## 生产代码（新增 4 个，修改 17 个）

| 文件 | 性质 | 内容 |
|---|---|---|
| `src/main/browser.cjs` | 修改 | A 路：阶段状态机、提交三态、两条发布路径分离、编辑器/上传检查、关闭决策、postcheck 强化、`recoverOpenedLink` 明确提示；总协调：`collectRecords` 接入 Python 批量采集（预采 + 查表 + keep 跳过 fetch（400 时）+ 回落日志附 diagnostics） |
| `src/main/color-post-adapter.cjs` | 修改 | A 路：上传前文件校验、响应形态记录、提交三态、超时参数 |
| `src/main/browser-preflight.cjs` | 修改 | A 路：P1-1 检查纯函数（首页/专页/小组/发布后显示）、逐项清单、时间钳制 |
| `src/main/logger.cjs` | 修改 | A 路：`sourceLocationFromStack`（修复 sourceLine 为 null 的老问题）、新诊断字段 |
| `src/main/background-collect.cjs` | 修改 | B 路：URL 校验、400 错误页面识别、失败分类、诊断结构、`collectPostMetricsDetailed` |
| `src/main/python-collect.cjs` | 新增 | B 路：Python 子进程接入层；总协调：诊断键归一化、打包感知脚本路径 |
| `scripts/collect/fb_public_collect.py` | 新增 | B 路：移植用户 Python 原程序（匿名 Chromium + application/json 解析） |
| `src/main/domain.cjs` | 修改 | C1 路：新设置键、快捷排帖纯函数、清理分类与 `cleanupJobsByStatus`、memberCount 数据层、`postPublishDisplayCheckWaitMs`；总协调：`groupsViewMode` 设置键与默认值 |
| `src/main/scheduler.cjs` | 修改 | C1 路：`start()` 拒绝文案区分、`nextAvailableSlot` 逾期顺延下限 |
| `src/main/member-count.cjs` | 新增 | C1 路：`parseMemberCount` / `formatMemberCount`（主进程） |
| `src/main/main.cjs` | 修改 | 总协调：新增 IPC `collect:test-single`、`collect:env-check` |
| `src/main/preload.cjs` | 修改 | 总协调：白名单加两个新采集 IPC |
| `src/main/imports.cjs` | 修改 | 总协调：小组导入模板加“小组总人数”列、别名、导出 `aliases` |
| `src/renderer/Publishing.jsx` | 修改 | C1 路：ScheduleView 清理按钮、SchedulePostModal 快捷时间胶囊；C2 路：LibraryView 五类切换；总协调：SchedulePostModal 小组人数显示与排序 |
| `src/renderer/Management.jsx` | 修改 | C2 路：小组卡片/列表模式、11 列、多选批量 |
| `src/renderer/Forms.jsx` | 修改 | C2 路：导入表头“小组总人数”、小组编辑器人数输入 |
| `src/renderer/Settings.jsx` | 修改 | C1 路：新时长输入与开关（含 `postPublishDisplayCheckWaitMs`） |
| `src/renderer/Insights.jsx` | 修改 | B 路：P2-5/P2-6（“点赞”统一口径、三档缩略图、独立采集测试区） |
| `src/renderer/groups-library.mjs` | 新增 | C2 路：小组/帖文库纯函数 |
| `src/renderer/member-count.mjs` | 新增 | C1 路：member-count 渲染层 re-export |
| `src/renderer/styles.css` | 修改 | C1 路追加 `/* v8111-c1 */` 块；C2 路追加 `/* v8111-c2 */` 块 |
| `package.json` | 修改 | 总协调：electron-builder files + asarUnpack 加采集脚本；版本号 8.1.11 |
| `package-lock.json` | 修改 | 总协调：版本号 8.1.11（两处） |
| `README.md` | 修改 | 总协调：顶部 V8.1.11 横幅、标题改为 V8.1.11 |

## 测试（新增 16 个文件，162 个测试）

| 文件 | 数量 |
|---|---|
| `tests/v8111-publish-stages.test.cjs` | 11 |
| `tests/v8111-publish-adapter.test.cjs` | 14 |
| `tests/v8111-publish-close.test.cjs` | 11 |
| `tests/v8111-publish-postcheck.test.cjs` | 10 |
| `tests/v8111-publish-preflight.test.cjs` | 8 |
| `tests/v8111-collect-fetch400.test.cjs` | 9 |
| `tests/v8111-collect-python.test.cjs` | 10 |
| `tests/v8111-collect-python-cli.test.cjs` | 9 |
| `tests/v8111-collect-insights.test.cjs` | 7 |
| `tests/v8111-scheduler-cleanup.test.cjs` | 14 |
| `tests/v8111-scheduler-runnow.test.cjs` | 8 |
| `tests/v8111-scheduler-quicktime.test.cjs` | 8 |
| `tests/v8111-scheduler-interval.test.cjs` | 8 |
| `tests/v8111-scheduler-membercount.test.cjs` | 10 |
| `tests/v8111-groups-library.test.cjs` | 17 |
| `tests/v8111-integration.test.cjs` | 8 |

另调整旧测试（测试替身层面 + 3 处规范取代旧行为，见
`TEST_REPORT_V8_1_11.md`）：`tests/v802-*.test.cjs`、
`tests/v811-*.test.cjs`、`tests/v814-*.test.cjs`、
`tests/v816-preflight-close.test.cjs`、`tests/v817-*.test.cjs`、
`tests/v818-*.test.cjs`、`tests/browser-state.test.cjs`。

## 文档

| 文件 | 性质 |
|---|---|
| `UPGRADE_V8_1_10_TO_V8_1_11.md` | 升级说明（中文，含故障原因分析、改动总表、未验证清单） |
| `TEST_REPORT_V8_1_11.md` | 测试报告（中文，逐项实际测试报告） |
| `TEST_REPORT_V8_1_11_LANE_B.md` | B 路原始报告（保留） |
| `CHANGED_FILES_V8_1_11.md` | 本文件 |
| `docs-for-integration/lane-a-needs.md` | A 路接线需求（保留） |
| `docs-for-integration/lane-b-needs.md` | B 路接线需求（保留） |
| `docs-for-integration/lane-c1-needs.md` | C1 路接线需求（保留） |
| `docs-for-integration/lane-c2-needs.md` | C2 路接线需求（保留） |

## 未改动（已核查无需改）

`src/main/color-bg-publish.cjs`、`src/main/browser-queue.cjs`、
`src/main/store.cjs`、V8.1.10 树与 zip。
