# Muse Publish V8.1.11 → V8.1.12 升级说明

## 版本信息

- 旧版本：V8.1.11（`Muse_Publish_V8_1_11_Fixed_Source.zip`）
- 新版本：V8.1.12（`Muse_Publish_V8_1_12_Fixed_Source.zip`）
- 升级日期：2026-11-29
- 触发：用户在 Windows 上实测 V8.1.11，发来新日志 `pasted-text-10.txt`（990 行，V8.1.11，导出 2026-11-29T14:14:54Z）+ 重新上传的 `Extensions.7z`（Raz1ner 彩色背景插件，与上一版相同）+ 三点新要求（去掉后台采集改全部账号采集；发前/发后人工预览要实际浏览小组和专页；Gemini 支持多个 Key 并按报错修改）。
- 用户新发的 V8.1.11 zip 与交付的 zip 字节完全一致（sha256 相同），无需从上传文件恢复，直接用本机 8.1.11 树升级。

## 本次修复总览

| # | 日志里的错误 | 根因 | 修复 |
|---|---|---|---|
| A | 发帖四次死在 `page-home` 检查：“专页首页没有‘创建帖子’入口” | 入口探测只查一次 `button` 角色；新版专页首页以专页身份查看时入口常是 textbox 占位符或 `div[role=button]`，且 `visibleRole` 要求恰好一个候选 | 多角色轮询 + 编辑器实测降级：找不到入口时去打开编辑器核对身份，能打开且身份通过即放行记警告 |
| B | 账号浏览器采集 5 条连续失败：`page.goto: Target page, context or browser has been closed`，`elapsedMs 1` | `collectRecords` 把首次打开的浏览器会话缓存后直接复用、从不校验；窗口关掉后每条都在 `goto` 第一毫秒失败 | 删掉后台采集整条链（匿名 fetch + Python 子进程），全部改走账号浏览器；复用前校验会话存活，死了就重开并自动登录 |
| C | Gemini 403 ×2：`Gemini API has not been used in project 148018974038 before or it is disabled` | 该 Key 所属的 Google Cloud 项目没启用 Gemini API；旧代码只有一把 Key、报错原文直接抛给用户，不识别、不隔离、不换 Key | 支持多把 Key；解析 403 响应体认准“未启用”、给出启用链接、坏 Key 隔离、多 Key 自动轮换、全部失败时汇总每把状态 |

另：发布前人工预览与发布后人工查看改为按顺序实际打开→（两个都要，时长平分，0 跳过，可提前结束）；彩色背景任务同样走修好的 preflight 与同样的发前/发后预览；三部分独立数据结构（bgId + 独立正文 + 原始图片）保持不变，绝不退回本地拼接长图。

---

## 一、发布前检查误拦（错误簇 A）

### 日志证据（已逐一核对）

- 同一任务 `job_57196aee`（账号 `acc_37412d5b`，专页 `106030242480926`，小组 `1562624341746220`，`linkType post`）在 13:56:34、13:57:05、13:57:44、13:58:17 **四次尝试全部死在 `page-home` 阶段**：“发布前检查未通过 (page-home): 专页首页没有‘创建帖子’入口，无法确认发布权限，已停止。; 未提交。”抛出点 `browser.cjs:2144 runBrowserPreflight` 经 `preparePost browser.cjs:2349`。
- 以 13:58:17 那次为例：`page-load` ok（route `group-home`，owner `1562624341746220`，`networkidle`）；`login` ok（authenticated）；`home` ok（facebook.com，`isHome`，`articleCount 3`，`hasFeed`）；`identity` ok（`sessionIdentity "page"`）；`page-home` FAIL，`durationMs 3965`，detail：`onTarget true`、`sessionIdentity "page"`、`articleCount 3`、`canCreatePost false`、`pageName "Манастир Тумане у мом срцу"`。四次的 `page-home` detail 完全相同（13:57:05 那次 `durationMs 2843`）。
- 也就是说：登录、身份、目标位置、信息流渲染全部正常，只差一个“创建帖子”入口的可见证据。四次重试同一结果，每次失败后浏览器都正常关闭了（V8.1.11 的自动关闭在工作）。
- 补充：该任务是彩色背景任务（13:57:55 的“排帖引用素材”：`bgId 203233500491412`，`assetKind original`，`compositeChecked false`，注“彩色背景模式不使用拼接图”）——但失败与彩色背景无关，纯粹是入口探测误拦；能力检查与 asset 段在该次运行里均已通过。

### 根因（三个，已验证）

1. **入口角色不对（主因）。** 旧代码只查一次 `visibleRole(page, 'button', SELECTORS.createNames)`，且 `visibleRole`（`browser.cjs:483`）要求**恰好一个**可见候选才返回，否则返回 `null`。新版 Facebook 专页首页以专页身份查看时，入口常是 textbox 占位符（`"What's on your mind"` / `"Шта вам је на уму, <专页名>"`）或 `div[role=button]`，根本不是一个 `button`；两个同名入口并存时旧判定同样返回 `null`。另：`createNames` 里塞尔维亚语 `"Шта вам је на уму"` 原先是 `^…$` 全锚定，带 `, <专页名>` 后缀的占位符匹配不上（英文 `"What's on your mind"` 早有 `(?:,.*)?` 后缀，塞语没有）。
2. **只查一次、没等渲染完（次因）。** 旧代码 `goto` 后固定 `sleep 1000` 再一次性判定。`articleCount 3` 说明信息流已渲染，但编辑器入口可能懒加载。
3. **两段口径不一致（并修）。** 旧 `page-home` 与 `group` 两段都是同一写法（一次 `visibleRole(button)` + `articleCount>0` 即硬拦），小组段同样会误拦。

### 修法

- `browser-selectors.cjs`：新增 `scanCreateEntry`（分三步查：① `button` / `[role=button]`，任意一个可见命中即算找到；② `[role=textbox]` / `[contenteditable]` / `input[placeholder]` / `textarea[placeholder]`；③ 任意可见元素的 `aria-label`；只记方法名，不导出页面文案）+ `matchCreateEntryText`；`SELECTORS.createNames` 塞尔维亚语占位符允许 `, <名字>` 后缀（与英文写法一致）。
- `browser-preflight.cjs`：新增 `pollCreateEntry`（在该段自己的时间上限内轮询：专页段用 `preflightPageCheckWaitMs`，小组段用 `preflightGroupCheckWaitMs`，生产默认各 5000 毫秒；`pollMs 500`；立即探一次，之后每 500 毫秒探一次，触到上限即停，绝不无限等）、`describeEntryFailure`（报错写清 URL、查过的入口、等待时长、编辑器实测结果）、`runManualBrowse`（发前/发后浏览编排，见第三节）。
- `assessPageHomeCheck` / `assessGroupCheck` 改口径：无入口但编辑器可打开且身份通过 → 放行 + 警告 `entry-unconfirmed-editor-verified`；编辑器也打不开 / 身份不通过才硬拦；待审核与重复内容仍是独立硬拦，优先级高于编辑器实测放行。旧调用（不传新参数）保持原口径。
- `browser.cjs` 的 `runBrowserPreflight`：新增 `probeCreateEntry` / `verifyEditorFallback`（调现有 `getComposer` 尝试打开创建帖文编辑器，再调现有 `verifyComposer` 核对身份；打开的空编辑器随手按 `Escape` 关掉，`preparePost` 稍后会重新打开；`TaskCanceled` 原样抛出，不吞成探测失败），重写 `page-home` / `group` 两段。
- 附带说明（未改，留待以后）：`visibleRole` 的“恰好一个候选才返回”规则本身也是误拦源之一，但该函数在登录/提交等多处共用，改动面超出本次范围；本次只在入口探测上绕过它（`scanCreateEntry` 不要求唯一），未改 `visibleRole` 本身。

### 彩色背景两条路径

`preparePost` 内的顺序（测试里有源码顺序断言）：① 彩色背景能力检查 → ② asset 检查 → ③ `resolveJobFile` → ④ 登录/身份切换/暖场 → **⑤ `runBrowserPreflight`（修好的，含 page-home/group 两段）** → ⑥ 基线扫描 + 内容检查 → **⑦ 发前人工预览** → ⑧ 编辑器身份核对 → ⑨ 分流：彩色背景直接适配（调 `publishColorPost`）或普通图文网页提交 → ⑩ 共用 `completePublishedPost` 尾巴（保存记录 → 发布后检查 → 显示检查 → **发后人工查看** → 终态）。

即：彩色背景任务同样走修好的 preflight、同样有发前/发后小组+专页预览。`submit=false`（“浏览器准备”模式）的彩色背景任务在能力检查后即进 `awaiting_manual`，不进 preflight——那是人工插件辅助路径，本来就不自动发帖，不受本次改动影响。三部分独立数据结构（`bgId` + 独立正文 + 原始图片）保持不变；`validateCompositeAsset` 对 `bg_text` / `bg_text_image` 仍跳过拼接图检查，绝不退回本地拼接长图。

---

## 二、采集改成全部用账号浏览器（错误簇 B，用户本次明确要求）

### 日志证据（已逐一核对）

- 任务 `task_45f6811b`（账号 `acc_a2eea9a9`，专页 `106030242480926`），13:56:43–13:56:45，**5 条记录连续失败**（步骤 22/25、23/25、24/25、25/25，另有 21/25 在同一模式）。
- 每条都是：匿名 fetch 先回 HTTP 400（`http-400-error-page`，涉及小组 `255386397062636`、`949897689603595` 等帖文）→ `collectViaBrowser` 立即失败 `page.goto: Target page, context or browser has been closed（browser.cjs:1147:37）`，`elapsedMs: 1`、`scanAttempts: 0`，界面提示“账号浏览器已关闭，请重新打开账号窗口”。
- 附带问题确认：结构化错误记录里 `currentUrl` 确为 `"[object Object]"`（`overview.final` 是 `diagnosticRoute()` 返回的对象，被直接当字符串记了）。

### 根因

旧 `collectRecords` 把第一次打开的 `{context, page}` 缓存在局部变量里，后续记录直接复用、从不校验。窗口一旦在两条记录之间被关掉（用户关窗 / 其他任务收尾），每条记录都在 `goto` 第一毫秒失败。`contextFor` 的旧检查（`existing.pages()` 不抛错即视为活着）也兜不住已关闭的 context。

### 改动（按用户本次要求执行，不留备用路径）

注意：V8.1.11 刚把 Python 接进来是上一版用户的要求，本次用户亲口改主意要去掉——按本次要求执行，**不要保留 Python 路径做“备用”**。

删除：
- `src/main/python-collect.cjs`（整个文件）、`scripts/collect/fb_public_collect.py`（`scripts/collect/` 目录随之移除）。
- `background-collect.cjs` 的匿名 fetch 整条链：`collectPostMetrics` / `collectPostMetricsDetailed` 及其 HTTP 400 / 登录墙分类、诊断函数、错误页面识别、`fetchSafe` 引入。
- `main.cjs` 的 `collect:env-check` 整个 case；`preload.cjs` 白名单去掉 `'collect:env-check'`。
- `package.json` 的 `build.files` 与 `asarUnpack` 去掉 `scripts/collect/fb_public_collect.py`。

保留（不是匿名采集）：
- `background-collect.cjs` 的 `FacebookHTMLParser` + `extractPartialMetrics`：解析**已登录浏览器里已加载页面**的 `page.content()` HTML，补 DOM 漏掉的数字；只信任能关联到目标帖文 ID 的候选，缺失绝不写 0。`validatePostUrl` / `postIdFromUrl` / `guessType` / `inCollectRange` 也保留（纯校验与范围判断）。

改写（`src/main/browser.cjs`，只动采集区，未动 preflight / 发布流程）：
- `ensureBrowser` / `collectViaBrowser` 从 `collectRecords` 内嵌提升为服务级函数（以便单条测试复用）；新增 `collectSingleViaAccount` 与 service 方法 `collectSingle(accountId, url)`。
- 新 `ensureCollectBrowser`：每次复用前校验会话是否活着（`isContextClosed` / `isPageClosed`）——context 活着但页死了只换一页；context 死了删掉过期登记后按 lazy login 逻辑重新打开并自动登录；`contextFor` / `getPage` 抛已关闭错误时删登记重建一次。
- `collectViaBrowser` 外层：已关闭错误重试一次（第二次仍打不开才记单条失败，任务继续下一条，绝不把一条记录的问题升级成整个任务失败）。`collectViaBrowserAttempt` 里 `ensureBrowser` 移进 `try` 块内——打开/重开失败也走同一条失败收口，不抛穿整个任务。
- `collectRecords`：删掉 `useBackground` 分支、Python 批量逻辑、fetch 回落逻辑；每条记录直接走 `collectViaBrowser`；账号必选——未选时任务进 `needs_user` 并明确提示“请先选择用于采集的 Facebook 账号。”，不静默跳过、不写 0、不动旧数据。结束文案改为“更新结束：账号浏览器采集 N 条 · 三项完整 …”。
- `currentUrl` 修复：失败处理一律用 `pageUrlOf(page)`（已关闭的页返回 `''`，不抛错）；`logErrorDetailed` 的 `currentUrl` 传字符串或 `null`，不再是对象。`saveDiagnosticScreenshot` 在失败处理里加了 `.catch(() => '')` 兜底。
- `submit()`：去掉 `collect` 的无账号后台 carve-out，无账号直接抛“请先选择账号。”；`service.collect` 无账号抛“请先选择用于采集的 Facebook 账号。”。

单条测试 `collect:test-single`：改走 `browser.collectSingle`，复用同一单条逻辑、`dryRun` 不写库，返回同样字段（链接、最终页面、点赞/评论/分享、发布时间、采集时间、状态、失败原因、模块名 `browser/collect`、耗时）。**发布时间说明：账号浏览器 DOM 扫描没有可靠的发布时间提取，单条测试返回 `postTime: ''` / `timeSource: '未取到'`，不编造。** 如后续需要发布时间，需另接提取逻辑（不在本次范围）。

界面与设置：
- `Insights.jsx`：采集控制台去掉一切“后台匿名 / 后台优先 / Python”文案，改为“账号浏览器采集”（eyebrow `ACCOUNT BROWSER · ONE CLICK`）；账号选择改为必选；未选账号时启动按钮禁用且点击提示选账号；单条测试去掉 Python 环境检测按钮与 `envInfo` 面板，改为传 `accountId` 调 `collect:test-single`，结果面板 KPI 改为：采集模块 / HTTP 状态码 / 最终页面 / 重定向 / 匹配方式 / 实际采集耗时；每条记录的重新采集按钮同样要求已选账号。
- `Settings.jsx`：删掉 `backgroundCollect` 开关；`ui.jsx` 默认去掉该键；`domain.cjs` 的 `defaultState` 去掉该键，但 **`backgroundCollect` 仍留在 `SETTINGS` 集里**——稳妥选择：旧库里的存量值能正常加载，`settings:save` 收到旧键也不报错，只是没有任何代码再读它。

铁律（保留，未变）：三项（点赞/评论/分享）齐全才算数，缺失绝不写 0；失败保留上一次成功数据；`saveCollected` 逻辑未变。

---

## 三、Gemini 多个 Key + 403 未启用识别（错误簇 C）

### 日志证据（已逐一核对）

- Gemini 403 ×2：14:05:53 与 14:06:08（UTC），均为 `operation ai:analyze`，链路 `network.cjs fetchSafe:31 → jsonRequest → ai.cjs:14 AIService.generate → ai.cjs:30 analyze`。
- 响应体原文：`"Gemini API has not been used in project 148018974038 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/generativelanguage.googl`——日志里在 `generativelanguage.googl` 处被截断，**项目号 148018974038 在截断前可见，完整启用链接在日志里不可见**。新逻辑不再依赖日志：`fetchSafe` 的错误对象新增 `e.bodyText`（原始响应体，上限 8KB），`ai.cjs` 用它解析 JSON、提取项目号并拼出完整启用链接。
- 完整启用链接（由项目号按 Google 固定格式拼出）：`https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=148018974038`

### 改动

`vault.cjs`：
- `keys.gemini` 由单个字符串改成**数组**（与 groq 同口径：去重、trim、去空、上限 100）。**旧的单字符串在 `validatePayload` 里一次性迁移进单元素数组，绝不丢用户已存的 Key**；旧备份 / 旧 vault 文件里的字符串也在载入时归一化。
- 新增 `keys.geminiHealth: [{last4, status, projectId, reason, updatedAt}]`——健康记录**只存末 4 位与状态，绝不存完整 Key**；末 4 位撞上时按最近一条处理。
- `saveKeys`：`patch.gemini`（数组或字符串）为**新增（追加、去重）**；`clear: ['gemini']` 清空全部 Key + 健康记录；`removeGemini: [last4, …]` 按末 4 位删单把 Key，删 Key 时连带清掉它的健康记录；`clearHealth: ['gemini']` 只清健康标记（“重新检测”用）。`clear: ['gemini']` 与 `gemini: [...]` 同一次调用 = 整表替换（先清后加）。
- 新增 `markGeminiKey(key, status, {projectId, reason})` / `clearGeminiHealth(last4?)`（供 `ai.cjs` 调用；写失败由调用方 try/catch，不打断本次 AI 请求）。
- `status()`：`keys.gemini` 由 Boolean 改成**数量**；新增 `keys.geminiKeys` 数组，每把 Key 一项 `{last4, status, projectId, enableUrl, updatedAt}`，status 为 `ok|disabled|invalid|quota`（过期的配额按 `ok` 计），`enableUrl` 只在 `disabled` 且有项目号时给出。**`status()` 里绝无完整 Key**。

`ai.cjs`：
- Gemini 分支按顺序轮询多把 Key；**模型列表请求（未配模型名时）同样逐把轮询**（抽成 `pickGeminiModel(key)`；一旦某把 Key 拿到模型，后续 Key 复用该模型名，不再重复请求列表）。
- 错误识别**解析响应体**（优先 `e.bodyText`，回退 `e.message`），不只凭状态码（`classifyGeminiError`，已导出供测试）：
- 403 且响应体含 `has not been used in project <数字> before or it is disabled` → `disabled`（未启用）：提取项目号，拼启用链接，标记该 Key，试下一把；
- 401 或 `API key not valid` / `API_KEY_INVALID` → `invalid`（Key 无效），标记并顺延；403 无上述文案时按“权限被拒绝”归入 `invalid`（仍轮换）；
- 429 或 quota / rate limit / `RESOURCE_EXHAUSTED` 文案 → `quota`（配额），只跳过当前 Key；
- 其他（500、网络错误、模型名格式错误、未返回文字等）**不标记、不轮换，直接抛原错**——这些不是 Key 的问题，换 Key 也一样失败，汇总会误导。
- 模型列表返回空（无可用模型）记为 `other / 无可用模型`，继续试下一把，不标记。
- 全部 Key 都不可用时抛汇总错误：每把只写末 4 位 + 原因（未启用/无效/配额/其他）+ 项目号与启用链接（未启用时），另挂 `error.keyStatuses` 供进程内消费。注意 IPC 只传 message 字符串（`main.cjs` 的 `safeMessage` 截到 1200 字），所以汇总文案本身就是给用户看的完整内容。
- 健康记录先跳过：轮询前先跳过被标记为不可用的 Key；**全部都被标记时零次网络请求，直接汇总报错**（汇总里注明“上次已标记，本次未重试”）。成功的那把 Key 若曾有坏标记则清除（自愈）。

`network.cjs`：仅加一行错误体透传（`e.bodyText = bytes.toString('utf8').slice(0, 8192)`），`message` 仍取前 220 字，其他行为未动。

`Settings.jsx`（仅 Gemini 卡片）：改成多 Key 管理——已存 Key 列表（每把只显示 `****…Ab12` + 状态徽标 可用/未启用/无效/配额 + 项目号 + 未启用时的“去启用”链接 + 删除按钮）+ 输入框 + 添加按钮 + “重新检测”按钮 + “清除全部已存 Gemini Key”复选框。保存走现有 `keys:save`，**未造新 IPC**：新增走 `{gemini: [...]}`，单删走 `{removeGemini: [last4]}`，重新检测走 `{clearHealth: ['gemini']}`，清空走 `{clear: ['gemini']}`。第 326 行状态行改为“已保存 N 个”，有 Key 待处理时追加“· 有 Key 待处理”。

### 必须向用户说清的边界（已写进界面文案与本文档）

**在 Google Cloud Console 里点“启用 API”这一步，只能用户自己在浏览器里做，软件替他点不了。** 软件能做的是：把 403 报错认准为“API 未启用”、把启用链接给出来、把坏 Key 隔离不再重试、多把 Key 自动换着试。

启用步骤（用户手动做一次即可）：
1. 打开启用链接（以本次报错为例）：`https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=148018974038`（登录与该 Key 属于同一 Google 账号）。
2. 点“启用 API”（Enable API），等页面显示已启用。
3. 回到 Muse Publish，点 Gemini 卡片的“重新检测”，再试一次分析。

### 有意的设计决策

1. **Gemini 的 `patch.gemini` 是“追加”而不是 Groq 式的“替换”。** 渲染层永远读不回已存 Key 全文——若按 Groq 语义（非空列表替换），用户在界面上只输一把新 Key 保存，就会把看不见的旧 Key 全清掉。Groq 卡片保持现有替换语义（不在本次范围，不改）。Gemini 整表替换 = `clear: ['gemini'] + gemini: [...]` 同一次调用。
2. **429/配额标记只跳过 1 小时**（`GEMINI_QUOTA_SKIP_MS = 3600000`）。配额会恢复，不能永久拉黑；`disabled` / `invalid` 则一直跳过，直到删 Key 或点“重新检测”。过期的配额标记在 `validatePayload` 载入时丢弃。
3. **按末 4 位删 Key**（`removeGemini`）：渲染层拿不到完整 Key，只能用末 4 位标识。两把 Key 末 4 位撞上的概率极低；撞上时 `removeGemini` 会同时删掉撞上的两把（文档注明）。
4. **非 Key 错误不轮换**（500/网络/模型名错误直接抛原错）。若希望 500 也轮换，需另行定——当前行为由测试锁定。
5. **健康记录写 vault 文件**：每次标记都是一次 `replaceAll`（加密写盘），与 `saveKeys` 同等开销；失败时 `ai.cjs` 吞掉异常，不影响本次请求。

---

## 四、发布前人工预览 / 发布后人工查看（用户新功能要求）

用户要求：发布前人工预览时间里，浏览器要实际浏览和，两个都要，用户要亲眼看；只在他自己的可见范围内（自己的小组和专页）即可。发布后人工查看时间同样，小组和专页主页都要预览。

实现（`browser-preflight.cjs` 新编排函数 `runManualBrowse` + `browser.cjs` 两处调用点）：

- `stops` 由调用方按 **目标小组 → 专页主页** 的顺序给；专页任务（`target '@page'`）只有专页一站。`totalMs` 是用户设置的预览/查看总时长，在各站之间平分，最后一站拿余数；`totalMs <= 0` 或无站时 `skipped:true`，`goto` 一次也不调。
- 每站：`goto(url)` 实际打开页面（`page.goto(..., {waitUntil:'domcontentloaded', timeout:30000})` + `showBrowserWindow` 时 `bringToFront`），再 `wait(shareMs)`（即 `manualWaiter.wait`，`kind` 发前 `preflight-preview` / 发后 `postcheck-view`）。单站导航失败只记进该站结果，不中断下一站与等待——预览本身不是发布门控，导航失败不应拦发帖。
- 提前结束：任一站的 `wait` 返回 `finishedEarly` 即停，不再打开下一站；`canceled` 同理。返回 `{skipped, visitedUrls, stops, waitedMs, finishedEarly, timedOut, canceled}`，`visitedUrls` 是实际打开过的 URL 序列。
- 调用点：`preparePost`（发前，`preflightManualPreviewMs`）与 `completePublishedPost`（发后，`postPublishManualViewMs`，小组取 `postedJob.target`）。两处都把结果记进日志（`发布前人工预览结束` / `发布后人工查看结束`，含 `visitedUrls`）与任务记录（`task.manualPreview` / `task.manualPostView`）。**预览期间只打开页面，不做点赞/评论/任何互动；时间到自动继续收尾**（关浏览器等逻辑未动）。
- `jobs:finish-preview` 接线已验证可用，无需新接线：`main.cjs:307` 已把 `jobs:finish-preview` 路由到 `browser.finishManualWait`，`preload.cjs` 已有该方法。一点说明：`finish` 只在某站等待进行中才找得到 pending 项；在两站之间的 `goto` 瞬间点“完成预览”会返回 `no-manual-wait`（等待尚未开始），下一站等待开始后可再点一次——这是现有 waiter 语义，未改。
- `Settings.jsx` 只改了两处提示文案：发前改为“按顺序打开目标小组页、再打开专页主页……预览期间只打开页面，不做点赞、评论等任何互动；可点‘完成预览’提前结束”；发后改为“按顺序打开目标小组与专页主页……可提前结束，时间到自动继续收尾”。

---

## 五、其他

- **日志里另有的 3 条旧 `recoverOpenedLink` 报错（12:22–12:23，`pasted-text-9` 已有的内容）**：确认是旧记录带过来的，不当新问题修。V8.1.11 已改善过其提示（在目标首页点按钮时明确说“请先点进帖文详情页再点此按钮”），本次未再改。
- **日志强化**沿用 V8.1.11 的标准；Gemini 相关日志只记 Key 末 4 位与项目号，绝不记完整 Key；所有 Key 只存 vault 加密存储。
- **插件（合成图/彩色背景）衔接**：`Extensions.7z` 与上一版相同；本机无 `7z`/`7za`/`bsdtar` 且无 `py7zr`，`/tmp/ext-plugin` 未能重新解包，衔接核对改走代码路径（本次未改 `color-post-adapter.cjs` 一行）：适配器头注释已记录插件 2.0.2 的核对（`background.js` 取令牌/传图/`postGroup`/`postTimeline`、`inject.js` 的 `variables.input` 三部分结构、`doc_id 9132198736792632`、`Origin` 请求头改写），且 `preparePost` 的顺序断言证明彩色背景任务同样走修好的 preflight、同样有发前/发后小组+专页预览。如需在有 7z 的机器上复核解包，请在 Windows 侧核对 `Extensions.7z` 与适配器头注释是否仍一致。
- **8.1.11 遗留的 `postPublishDisplayCheckWaitMs`**：A 路 8.1.11 的接线笔记里写着“唯一还缺的键”，本次核查发现 8.1.11 交付时其实已经加好了（`domain.cjs` SETTINGS + 默认值 15000 + `Settings.jsx` 输入），无需再接线。
- **`ai:status` IPC 未新增**：`bootstrap` 已返回同一份 `vault.status()` 数据，保存/删除/重新检测后 IPC 层已有 `notify()` 刷新 `secretStatus`；新增 case 须同时改 `main.cjs` 与 `preload.cjs` 白名单，缺一不可，且无新增必要，故不加。
- **集成时修的测试问题**（不是回归）：`tests/backups.test.cjs` 有 4 处断言按旧字符串格式写 `keys.gemini`，随格式变更改成数组断言；另发现该文件的假 vault `replaceAll` 不走 `validatePayload`（与真实 Vault 行为不一致），已改为走真实 `validatePayload` 归一化，并给 V6 夹具的服务账号对象补上 `private_key`（真实服务账号 JSON 本来就有；旧夹具缺了它，真实 Vault 本来就会拒收）。

## 六、测试

全量 `npm test`：见 `TEST_REPORT_V8_1_12.md`（含逐项实际测试报告，分清代码/模拟测过与真实机器未验证）。新增测试：A 路 29 项、B 路 11 项、C 路 12 项，全部 mock/夹具，绝不拿模拟冒充真实。

## 七、未验证项（全部是真实机器项）

真实浏览器端到端发布（含修好的 preflight 在真机专页首页上的入口形态——本次覆盖了已知的三种形态与编辑器实测兜底，但真实页面形态只能以真机运行为准）、真实在线采集（账号浏览器）、Windows 上的 Gemini 真实调用（多 Key 轮换与 403 识别）、全部界面点击、发前/发后预览在真机上的浏览效果、视频真实播放、3 分钟自动派发实测、重启后数据核对、核心功能截图（未提供，未用占位图冒充）、Windows 安装包（仍无法在 Linux 上产出；`build_windows.bat` 存在，用户自行打包）。

## 八、文件清单

见 `CHANGED_FILES_V8_1_12.md`。完整测试报告见 `TEST_REPORT_V8_1_12.md`。
