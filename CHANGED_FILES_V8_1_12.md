# Muse Publish V8.1.12 改动文件清单

对照 V8.1.11 树逐项 diff 得出（排除 `node_modules/`、`dist/`）。新增文档 `UPGRADE_V8_1_11_TO_V8_1_12.md`、`TEST_REPORT_V8_1_12.md`、`CHANGED_FILES_V8_1_12.md` 本身不在 diff 里（8.1.11 树里没有对应文件）。

## 修改的文件（14 个）

| 文件 | 改动（路） |
|---|---|
| `package.json` | 版本号 8.1.11 → 8.1.12；`build.files` / `asarUnpack` 去掉 `scripts/collect/fb_public_collect.py`（B 路） |
| `src/main/ai.cjs` | Gemini 多 Key 轮询 + 403/401/429 错误识别与健康标记 + 全部失败汇总（C 路） |
| `src/main/background-collect.cjs` | 删除匿名 fetch 整条链（`collectPostMetrics` / `Detailed` 及分类诊断函数）；保留 `extractPartialMetrics`（已登录浏览器内页面解析）与纯校验函数（B 路） |
| `src/main/browser.cjs` | preflight 入口探测与编辑器实测降级、发前/发后 `runManualBrowse` 调用（A 路）；采集区改写：`ensureCollectBrowser` 会话存活校验、`collectSingleViaAccount`、账号必选、`currentUrl` 修复（B 路） |
| `src/main/browser-preflight.cjs` | 新增 `pollCreateEntry` / `describeEntryFailure` / `runManualBrowse`；`assessPageHomeCheck` / `assessGroupCheck` 改口径（A 路） |
| `src/main/browser-selectors.cjs` | 新增 `scanCreateEntry` / `matchCreateEntryText`；`createNames` 塞语占位符允许 `, <名字>` 后缀（A 路） |
| `src/main/domain.cjs` | `defaultState` 去掉 `backgroundCollect`（仍留 `SETTINGS` 集容忍旧存量值）（B 路） |
| `src/main/main.cjs` | 删除 `collect:env-check` case；`collect:test-single` 改走 `browser.collectSingle`（B 路） |
| `src/main/network.cjs` | `fetchSafe` 错误对象加 `e.bodyText`（原始响应体，上限 8KB）（C 路） |
| `src/main/preload.cjs` | 白名单去掉 `'collect:env-check'`（B 路） |
| `src/main/vault.cjs` | `keys.gemini` 字符串改数组 + 旧值一次性迁移；新增 `keys.geminiHealth`、健康标记读写、`status()` 返回数量与每把 Key 状态（C 路） |
| `src/renderer/Insights.jsx` | 采集控制台改“账号浏览器采集”、账号必选、删 Python 环境检测；AI 洞察 `ready` 判定沿用数量口径（B 路；C 路核实无需改） |
| `src/renderer/Settings.jsx` | 删 `backgroundCollect` 开关（B 路）；Gemini 卡片改多 Key 管理（C 路）；发前/发后预览两处提示文案（A 路） |
| `src/renderer/ui.jsx` | `blank` 默认去掉 `backgroundCollect`（B 路） |

## 删除的文件（5 个）

| 文件 | 说明 |
|---|---|
| `src/main/python-collect.cjs` | Python 匿名采集子进程封装（B 路，用户本次明确要求去掉，不留备用） |
| `scripts/collect/fb_public_collect.py` | 用户 Python 采集程序的移植版（B 路；`scripts/collect/` 目录随之移除） |
| `tests/v8111-collect-python.test.cjs` | 测试对象已删（B 路） |
| `tests/v8111-collect-python-cli.test.cjs` | 测试对象已删（B 路） |
| `tests/v8111-collect-fetch400.test.cjs` | 测试对象已删（匿名 fetch 已删）（B 路） |

## 新增的测试文件（4 个，共 52 项）

| 文件 | 内容 |
|---|---|
| `tests/v812a-preflight-entry.test.cjs` | A 路：入口文案/扫描夹具/轮询/两判定函数/彩色背景分支断言（19 项） |
| `tests/v812a-manual-browse.test.cjs` | A 路：浏览编排/提前结束/取消/导航失败/真实 waiter finish-preview（10 项） |
| `tests/v812b-collect-browser.test.cjs` | B 路：已删路径不存在、账号必选、关闭后自动重开、失败保留旧数据、单条测试不写库、`currentUrl` 为字符串（11 项） |
| `tests/v812c-gemini-keys.test.cjs` | C 路：多 Key 轮换、全部失败汇总、旧单字符串迁移、401/配额、健康持久化、日志无完整 Key（12 项） |

## 更新的测试文件（4 个）

| 文件 | 改动 |
|---|---|
| `tests/backups.test.cjs` | 集成修复：4 处 `keys.gemini` 断言由字符串改数组；假 vault 的 `replaceAll` 改为走真实 `validatePayload` 归一化；V6 夹具服务账号对象补 `private_key` |
| `tests/v8111-collect-insights.test.cjs` | 单条测试与批量采集改为账号浏览器口径（B 路） |
| `tests/v8111-integration.test.cjs` | 删 Python 诊断归一化测试；IPC/打包/接线测试改为账号浏览器口径（B 路） |
| `tests/v812-imports-collect-ui.test.cjs` | 匿名读取断言改为 `extractPartialMetrics` 页面内解析断言；新增 `validatePostUrl` 断言（B 路） |

## 未改动的重要文件（核对用）

- `src/main/color-post-adapter.cjs`：未改一行；彩色背景直接适配与新 preflight/预览流程的衔接经代码路径核对（A 路）。
- `src/main/backups.cjs`：未改；V6 导入经 `validatePayload` 迁移（C 路核实）。
- `src/main/scheduler.cjs`、`src/main/browser-queue.cjs`、`src/main/color-bg-publish.cjs`：未改。
- `docs-for-integration/lane-a-notes.md`、`lane-b-notes.md`、`lane-c-notes.md`：三路交接笔记，随包附带（内部记录，不含任何秘密）。
