# B 路开发笔记 (Muse Publish V8.1.12) — 采集改走账号浏览器，删除 Python / 匿名采集

> 工作目录 `~/workspace/muse-publish/MusePublish-Source-8.1.12`。8.1.11 树和 zip 未动；版本号未改（仍为 8.1.11）；未打包 zip（总协调的事）。
> 本文件取代 `docs-for-integration/lane-b-needs.md` 中 V8.1.11 的 Python 接线要求（用户本次亲口改主意：不要保留 Python 路径做“备用”）。

## 0. 日志证据核实（逐一确认，非照搬）

`~/workspace/user/files/pasted-text-10.txt` 第 279–345 行，任务 `task_45f6811b`（账号 `acc_a2eea9a9`，专页 `106030242480926`），13:56:43–13:56:45：

- 5 条记录连续失败，步骤 22/25、23/25、24/25、25/25（另有 21/25 在 279 行之前，同模式）。
- 每条都是：匿名 fetch 先回 HTTP 400（`http-400-error-page`，涉及小组 `255386397062636`、`949897689603595` 等帖文）→ `collectViaBrowser` 立即失败 `page.goto: Target page, context or browser has been closed（browser.cjs:1147:37）`，`elapsedMs: 1`、`scanAttempts: 0`，界面提示“账号浏览器已关闭，请重新打开账号窗口”。
- 附带问题确认：结构化错误记录里 `currentUrl` 确为 `"[object Object]"`（`overview.final` 是 `diagnosticRoute()` 返回的对象，被直接当字符串记了）。

## 1. 根因

旧 `collectRecords` 把第一次打开的 `{context, page}` 缓存在局部变量里，后续记录直接复用、从不校验。窗口一旦在两条记录之间被关掉（用户关窗 / 其他任务收尾），每条记录都在 `goto` 第一毫秒失败。`contextFor` 的旧检查（`existing.pages()` 不抛错即视为活着）也兜不住已关闭的 context。

## 2. 改动清单

### 删除（不留备用路径）

| 文件 | 改动 |
|---|---|
| `src/main/python-collect.cjs` | 整个文件删除 |
| `scripts/collect/fb_public_collect.py` | 删除（`scripts/collect/` 目录随之移除） |
| `src/main/background-collect.cjs` | 删除匿名 fetch 整条链：`collectPostMetrics` / `collectPostMetricsDetailed` 及其 HTTP 400 / 登录墙分类（`classifyCollectError`）、诊断函数（`buildCollectDiagnostics` / `attachDiagnostics`）、错误页面识别、`fetchSafe` 引入 |
| `src/main/main.cjs` | 删除 `collect:env-check` 整个 case |
| `src/main/preload.cjs` | 白名单去掉 `'collect:env-check'` |
| `package.json` | `build.files` 与 `asarUnpack` 去掉 `scripts/collect/fb_public_collect.py`（仅删这两行，版本号仍 8.1.11） |

### 保留（不是匿名采集）

- `background-collect.cjs` 的 `FacebookHTMLParser` + `extractPartialMetrics`：解析**已登录浏览器里已加载页面**的 `page.content()` HTML，补 DOM 漏掉的数字；只信任能关联到目标帖文 ID 的候选，缺失绝不写 0。`validatePostUrl` / `postIdFromUrl` / `guessType` / `inCollectRange` 也保留（纯校验与范围判断）。

### 改写：`src/main/browser.cjs`（只动采集区，未动 preflight / 发布流程）

- `ensureBrowser` / `collectViaBrowser` 从 `collectRecords` 内嵌提升为同文件服务级函数（同代码、显式传 `task, a, session`），以便单条测试复用；新增 `collectSingleViaAccount` 与 service 方法 `collectSingle(accountId, url)`。
- 新 `ensureCollectBrowser(task, a, session)`：每次复用前校验会话是否活着（`isContextClosed` / `isPageClosed`）——context 活着但页死了只换一页；context 死了删掉过期登记（`contexts.delete` + `purgeRegistryForAccount`）后按 lazy login 逻辑重新打开并自动登录；`contextFor` / `getPage` 抛已关闭错误时删登记重建一次。
- 新 `collectViaBrowser` 外层：已关闭错误重试一次（第二次仍打不开才记单条失败，任务继续下一条，绝不把一条记录的问题升级成整个任务失败）。`collectViaBrowserAttempt` 里 `ensureBrowser` 移进 `try` 块内——打开/重开失败也走同一条失败收口，不抛穿整个任务。
- `collectRecords`：删掉 `useBackground` 分支、Python 批量逻辑、fetch 回落逻辑；每条记录直接走 `collectViaBrowser`；账号必选——未选时任务进 `needs_user` 并明确提示“请先选择用于采集的 Facebook 账号。”，不静默跳过、不写 0、不动旧数据。结束文案改为“更新结束：账号浏览器采集 N 条 · 三项完整 …”。
- `currentUrl` 修复：失败处理一律用 `pageUrlOf(page)`（已关闭的页返回 `''`，不抛错）；`logErrorDetailed` 的 `currentUrl` 传字符串或 `null`，不再是 `overview.final` 对象。`saveDiagnosticScreenshot` 在失败处理里加了 `.catch(() => '')` 兜底。
- `submit()`：去掉 `collect` 的无账号后台 carve-out（`backgroundOnly`），无账号直接抛“请先选择账号。”。`service.collect`：无账号抛“请先选择用于采集的 Facebook 账号。”，`collectOptions` 不再带 `background` 键。
- 另：`maybeCloseCollectBrowser` 上方的注释更新了一句（原“后台采集没开浏览器时什么都不做”已过时）。

### 单条测试 `collect:test-single`（`src/main/main.cjs` + `src/main/browser.cjs`）

- `main.cjs`：未选账号时直接返回明确失败对象（不抛、不静默）；否则调 `browser.collectSingle(accountId, url)`。
- `collectSingleViaAccount`：链接先过 `validatePostUrl`；用最小任务对象复用 `collectViaBrowser`（`dryRun: true`）——只读不写库（不调 `saveCollected`、不写 `collectionMessage` / `collectStatus`、不缓存缩略图）。返回同样字段：链接、最终页面、点赞/评论/分享、发布时间、采集时间、状态、失败原因、模块名（`browser/collect`）、耗时（`diagnostics.durationMs`）、`matchMethod` / `evidence` / `approximate`；另附 snake_case 别名（`post_time` / `time_source` / `matched_id`）兼容旧渲染读取。
- **发布时间说明**：账号浏览器 DOM 扫描没有可靠的发布时间提取，单条测试返回 `postTime: ''` / `timeSource: '未取到'`，不编造。如后续需要发布时间，需另接提取逻辑（不在本次范围）。

### 界面与设置

- `src/renderer/Insights.jsx`：采集控制台去掉一切“后台匿名 / 后台优先 / Python”文案，改为“账号浏览器采集”（eyebrow `ACCOUNT BROWSER · ONE CLICK`）；账号选择改为必选（空选项为 `请选择采集账号` 的 disabled 提示）；未选账号时启动按钮禁用且点击提示选账号；单条测试去掉 Python 环境检测按钮与 `envInfo` 面板，改为传 `accountId` 调 `collect:test-single`，结果面板 KPI 改为：采集模块 / HTTP 状态码 / 最终页面 / 重定向 / 匹配方式 / 实际采集耗时；每条记录的重新采集按钮同样要求已选账号。
- `src/renderer/Settings.jsx`：删掉 `backgroundCollect` 开关一行，提交 patch 里去掉该键（AI 卡片未动）。
- `src/renderer/ui.jsx`：`blank` 默认去掉 `backgroundCollect`。
- `src/main/domain.cjs`：`defaultState` 去掉 `backgroundCollect: true`；**`backgroundCollect` 仍留在 `SETTINGS` 集里**——稳妥选择：旧库里的存量值能正常加载，`settings:save` 收到旧键也不报错，只是没有任何代码再读它（见测试断言）。如总协调决定彻底清理，可再从 `SETTINGS` 移除，但那会使带旧键的 `settings:save` 抛“不支持的设置项”。

## 3. 铁律（保留，未变）

- 三项（点赞/评论/分享）齐全才算数，缺失绝不写 0；失败保留上一次成功数据。
- `saveCollected` 逻辑未变；批量失败只写 `collectionMessage` / `collectStatus`，不动三项数值与历史。

## 4. 测试

新增 `tests/v812b-collect-browser.test.cjs`（11 个，mock context/page，无真实登录/采集/发帖）：

- grep 式断言：`src` + `tests` + `package.json` 里已无 `python-collect`、`fb_public_collect`、`collectPostMetrics`、`collect:env-check`、`checkPythonEnv`、`collectViaPython` 等引用；两个已删文件不存在；`extractPartialMetrics` 仍在且仍被 `browser.cjs` 引用。
- 未选账号：`service.collect('', …)` 抛“请先选择用于采集的 Facebook 账号。”；`collectSingle('', …)` 抛账号不存在。
- 浏览器关闭时自动重开：第一次打开帖文抛已关闭错误 → 自动重开后任务成功、三项写入、只多一次启动（复现 task_45f6811b 现场）。
- 反复打不开：记失败、任务继续下一条、不写 0、不写新历史。
- 匹配不到目标帖文 / 部分可读 / 登录失败（`needs_user`）：旧数据原样保留。
- 单条测试：走账号浏览器、返回同样字段、`module: 'browser/collect'`、不写库；无效链接返回失败不抛错。
- `currentUrl`：结构化错误里是真实 URL 字符串，日志里不再有 `[object Object]`。
- `backgroundCollect`：新库默认无此键；旧存量值加载与保存均不报错。

更新的旧测试：

- `tests/v812-imports-collect-ui.test.cjs`：匿名读取断言改为 `extractPartialMetrics` 的页面内解析断言（同 canned HTML：三项齐全 / 登录墙无数字 / 冲突候选拒绝猜测 / 不完整只返回有数的字段、其余 null）；新增 `validatePostUrl` 断言。
- `tests/v8111-collect-insights.test.cjs`：单条测试与批量采集改为账号浏览器口径（无 env-check、无 Python 文案、账号必选）。
- `tests/v8111-integration.test.cjs`：删 Python 诊断归一化测试；IPC 测试改为“只有 `collect:test-single`、env-check 已删、main 调 `browser.collectSingle`”；打包测试改为脚本已从 `build.files` / `asarUnpack` 去掉且文件不存在；browser 接线测试改为无 Python、含 `ensureCollectBrowser` / `collectSingleViaAccount` / `extractPartialMetrics`。
- 删除：`tests/v8111-collect-python.test.cjs`、`tests/v8111-collect-python-cli.test.cjs`、`tests/v8111-collect-fetch400.test.cjs`（测试对象已删）。

### 测试结果

- 新增 + 相关旧测试子集：`node --test tests/v812b-collect-browser.test.cjs tests/v812-imports-collect-ui.test.cjs tests/v8111-collect-insights.test.cjs tests/v8111-integration.test.cjs tests/browser-state.test.cjs tests/preload-whitelist.test.cjs tests/v815-main.test.cjs tests/core.test.cjs` → **104/104 通过**。
- 全量 `npm test`（本机后台跑，含其他 lane 的新文件）：**795 个测试，790 通过，1 失败，4 跳过**。唯一失败是 `backups.test.cjs` 的 “Portable backup replaces a vault locked by a different OS key …”——与 B 路无关（见下）。
- `Insights.jsx` / `Settings.jsx` 经 esbuild 打包验证通过。

## 5. 需要总协调接线的点 / 已知问题

1. **唯一失败的测试不归 B 路**：`backups.test.cjs` 的 vault/OS-key 测试在 8.1.12 树上单独跑也失败（13/14），在 8.1.11 树上 14/14 通过；`src/main/vault.cjs` 的差异是 C 路的 Gemini 多 Key 改动（`keys.gemini` 字符串改数组），B 路按任务要求未碰 `vault.cjs` / `backups.cjs`。请总协调转 C 路确认备份迁移逻辑。
2. **`v802-publishing.test.cjs` 变慢（通过，但慢）**：全量跑里每条约 30 秒；单独跑 100–110 秒超时会被判定为挂起，实际是 A 路 `pollCreateEntry` 用真实时间轮询（发布前检查首页→专页→小组各等入口出现）+ 本机同时多套全量测试抢 1.5 核 CPU 所致。在 8.1.11 树上同一文件 17/17、8.4 秒。B 路未动发布流程；如需提速请转 A 路看轮询等待上限。
3. **单条测试的发布时间为空**（见 §2）：浏览器 DOM 扫描无可靠发布时间提取，返回空。如产品上需要该字段，请总协调另立任务。
4. **总协调打包时注意**：`package.json` 的 `build.files` / `asarUnpack` 已无 Python 脚本；`scripts/collect/` 目录已删除；`src/main/python-collect.cjs` 已删除——打包脚本如有硬编码引用该路径会失败，请检查（B 路 grep 未发现 `scripts/check.cjs` / `selftest.cjs` / `build-renderer.cjs` 引用它）。
5. **`docs-for-integration/lane-b-needs.md` 已过时**：那是 V8.1.11 的 Python 接线需求，本次用户已改主意；以本文件为准。
6. **未做**：未改版本号、未打包 zip、未动 8.1.11 树、未登录 Facebook、未真实发帖、未真实采集（全部测试均为 mock / 静态断言）。
