# Lane A → 总协调接线 / 改动说明（V8.1.12 A 路：发布前检查误拦 + 发前/发后人工预览）

A 路只改了以下文件，绝不碰别的路的文件：

| 文件 | 改动 |
|---|---|
| `src/main/browser-selectors.cjs` | 新增 `CREATE_ENTRY_TEXT` / `matchCreateEntryText` / `scanCreateEntry`；`SELECTORS.createNames` 塞尔维亚语占位符允许 `, <名字>` 后缀 |
| `src/main/browser-preflight.cjs` | 新增 `pollCreateEntry` / `describeEntryFailure` / `runManualBrowse`；`assessPageHomeCheck` / `assessGroupCheck` 改口径（编辑器实测降级 + 报错带证据）；`createManualWaiter` 未动 |
| `src/main/browser.cjs` | 只改 preflight/预览相关区域：`runBrowserPreflight`（`probeCreateEntry` / `verifyEditorFallback`、page-home 段、group 段）、`preparePost` 人工预览段、`completePublishedPost` 人工查看段；另补 2 个导入 |
| `src/renderer/Settings.jsx` | 只改 `preflightManualPreviewMs` / `postPublishManualViewMs` 两处提示文案 |
| `tests/v812a-preflight-entry.test.cjs`（新增） | 19 项：入口文案/扫描夹具/轮询/两判定函数/彩色背景分支断言 |
| `tests/v812a-manual-browse.test.cjs`（新增） | 10 项：浏览编排/提前结束/取消/导航失败/真实 waiter finish-preview |

未碰：8.1.11 树与 zip、版本号、`package.json`、采集（`background-collect.cjs`、`python-collect.cjs`、`collectRecords`）、`ai.cjs` / `vault.cjs`、`color-post-adapter.cjs`（只读核对）、`domain.cjs` / `main.cjs` / `preload.cjs`（接线见 §5）。

## 0. 结论

- 同一任务 `job_57196aee` 四次死在 `page-home` 的误拦已修：入口探测改为多角色轮询，仍找不到时降级去编辑器实测，编辑器能打开且身份通过即放行记警告；只有编辑器也打不开 / 身份不通过才硬拦，且报错写清 URL、查过的入口、等待时长、编辑器实测结果。
- 发前人工预览与发后人工查看不再原地等：按顺序实际打开→，在用户设置的时长内自由查看；时长 0 跳过；`jobs:finish-preview` 提前结束已验证可用；预览期间不做点赞/评论/任何互动；实际浏览过的 URL 序列记进日志与任务记录。
- 彩色背景直接适配任务走同一条修好的 `runBrowserPreflight`，且在发前预览之后分流，之后与普通图文共用 `completePublishedPost` 尾巴（含发后人工查看）；三部分独立数据结构（bgId + 独立正文 + 原始图片）不变，绝不退回本地拼接长图。

## 1. 根因（日志逐一核对，非照搬）

日志：`~/workspace/user/files/pasted-text-10.txt`。

- 四次尝试（13:56:34、13:57:05、13:57:44、13:58:17）全部死在 `page-home`，抛出点 `browser.cjs:2144 runBrowserPreflight` 经 `preparePost browser.cjs:2349`；13:58:17 那次 `page-home` 段 `durationMs 3965`，detail：`onTarget true`、`sessionIdentity "page"`、`articleCount 3`、`canCreatePost false`、`pageName "Манастир Тумане у мом срцу"`。另三次的 `page-home` detail 完全相同（13:57:05 那次 `durationMs 2843`）。
- `page-load` 段确认浏览器当时已在目标小组页（`route group-home，owner 1562624341746220`，`networkidle`）；`login` / `home`（`facebook.com`，`isHome`，`articleCount 3`，`hasFeed`）/ `identity`（`sessionIdentity "page"`）均通过。也就是说：登录、身份、目标位置、信息流渲染全部正常，只差一个“创建帖子”入口的可见证据。
- 该任务是彩色背景任务（13:57:55 的 `排帖引用素材`：`bgId 203233500491412`，`assetKind original`，`compositeChecked false`，注“彩色背景模式不使用拼接图”）—— 但失败与彩色背景无关，纯粹是入口探测误拦；能力检查与 asset 段在该次运行里均已通过。

三点验证结论：

1. **入口角色不对（主因）**。旧代码只查 `visibleRole(page, 'button', SELECTORS.createNames)`，且 `visibleRole`（`browser.cjs:483`）要求**恰好一个**可见候选才返回，否则返回 `null`。新版 Facebook 专页首页以专页身份查看时，入口常是 textbox/占位符（`"What's on your mind"` / `"Шта вам је на уму, <专页名>"`）或 `div[role=button]`，根本不是一个 `button`；两个同名入口并存时旧判定同样返回 `null`。另：`createNames` 里塞尔维亚语 `"Шта вам је на уму"` 原先是 `^…$` 全锚定，带 `, <专页名>` 后缀的占位符匹配不上（英文 `"What's on your mind"` 早有 `(?:,.*)?` 后缀，塞语没有）。新探测 `scanCreateEntry`（`browser-selectors.cjs`）分三步查：① `button` / `[role=button]`（命中 `div` 时记 `div-role-button`，任意一个可见命中即算找到）；② `[role=textbox]` / `[contenteditable]` / `input[placeholder]` / `textarea[placeholder]`（方法名 `textbox-placeholder`）；③ 任意可见元素的 `aria-label`（方法名 `aria-label`）。只记方法名，不导出页面文案。
2. **只查一次、没等渲染完（次因）**。旧代码 `goto` 后固定 `sleep 1000` 再一次性判定。`articleCount 3` 说明信息流已渲染，但编辑器入口可能懒加载。新代码用 `pollCreateEntry` 在该段自己的时间上限内轮询（专页段用 `preflightPageCheckWaitMs`，小组段用 `preflightGroupCheckWaitMs`，生产默认各 5000 毫秒；`pollMs 500`；立即探一次，之后每 500 毫秒探一次，触到上限即停，绝不无限等）。`assessPageHomeCheck` / `assessGroupCheck` 的 `detail` 里记 `entryMethods` / `entryChecked` / `entryWaitedMs`。
3. **两段口径不一致（并修）**。旧 `page-home` 与 `group` 两段都是同一写法（一次 `visibleRole(button)` + `articleCount>0` 即硬拦），小组段同样会误拦。现两段同口径：多角色轮询 → 编辑器实测降级 → 硬拦（见 §2）。`group` 段的待审核与重复内容仍是独立硬拦，优先级高于编辑器实测放行。

附带发现（**A 路未改，留给总协调定夺**）：`visibleRole` 的“恰好一个候选才返回”规则本身就是误拦源之一，但该函数在登录/提交等多处共用，改动面超出 A 路授权范围，故本次只在入口探测上绕过它（`scanCreateEntry` 不要求唯一），未改 `visibleRole` 本身。

## 2. 修法：入口探测 + 编辑器实测降级

调用链（`browser.cjs` → `runBrowserPreflight` 内）：

- `probeCreateEntry(pg)`：先 `pg.evaluate(scanCreateEntry)` 直接扫 DOM；页面不支持 `evaluate`（假页面对未知函数返回 `undefined`）时退到旧的 `visibleRole(button)`，并标记 `supported:false`。`pollCreateEntry` 见到 `supported:false` 只探一次就收（重复轮询一个跑不起来的探测没有意义），直接走编辑器实测——真浏览器上 `evaluate` 一定能跑这段扫描，不进此分支。该分支是旧测试 `v818-interval-phases` 的假浏览器驱动所必需的（见 §6）。
- `verifyEditorFallback(pg)`：入口轮询仍找不到时，调现有 `getComposer(pg, task)` 尝试打开创建帖文编辑器，再调现有 `verifyComposer(dialog, context, pageEntity)` 核对身份。编辑器能打开且身份通过 → 放行，`assess*Check` 返回警告 `entry-unconfirmed-editor-verified`；打开的空编辑器随手按 `Escape` 关掉（`preparePost` 稍后会重新打开）。编辑器打不开（`getComposer` 抛错，如“无法找到发帖编辑器”）或身份不通过 → 硬拦。`TaskCanceled` 原样抛出，不吞成探测失败。
- `assessPageHomeCheck` / `assessGroupCheck` 新参数：`url`、`entryProbe`、`editorVerified`、`editorMethod`、`editorError`。`detail` 新增 `url` / `entryMethods` / `entryChecked` / `entryWaitedMs` / `editorVerified` / `editorMethod` / `editorError`。硬拦报错改由 `describeEntryFailure` 统一组装，例：`专页首页没有“创建帖子”入口，无法确认发布权限，已停止。（当时地址：https://www.facebook.com/106030242480926；已查入口：button-role、textbox-placeholder、aria-label；等待 5000 毫秒；编辑器实测：编辑器实测失败：无法找到发帖编辑器……）`。旧调用（不传新参数）保持原口径：有帖文无入口仍硬拦，旧测试不断言新字段时不受影响。
- `SELECTORS.createNames` 最小放宽：`"Напиши нешто"` 与 `"Шта вам је на уму"` 后加 `(?:,.*)?`（与英文 `"What's on your mind"` 现有写法一致），其余不动。

## 3. 彩色背景两条路径

`preparePost` 内的顺序（源码行号以 8.1.12 树为准，测试里有源码顺序断言）：

1. 彩色背景能力检查（`assessColorBgPreflight`）→ 2. asset 检查 → 3. `resolveJobFile` → 4. 登录/身份切换/暖场 → **5. `runBrowserPreflight`（修好的，含 page-home/group 两段）** → 6. 基线扫描 + 内容检查 → **7. 发前人工预览（`runManualBrowse`，见 §4）** → 8. 编辑器身份核对（composer gate）→ 9. 分流：彩色背景直接适配（`job.colorBg === true && job.publishMethod === 'color-bg-direct'`，调 `publishColorPost`）或普通图文网页提交 → 10. 共用 `completePublishedPost` 尾巴（保存记录 → 发布后检查 → 显示检查 → **发后人工查看** → 终态）。

即：彩色背景任务同样走修好的 preflight、同样有发前/发后小组+专页预览。`submit=false`（“浏览器准备”模式）的彩色背景任务在能力检查后即进 `awaiting_manual`，不进 preflight——那是人工插件辅助路径，本来就不自动发帖，不受本次改动影响。三部分独立数据结构（`bgId` + 独立正文 + 原始图片）保持不变；`validateCompositeAsset` 对 `bg_text` / `bg_text_image` 仍跳过拼接图检查，绝不退回本地拼接长图。

## 4. 发前人工预览 / 发后人工查看（`runManualBrowse`）

新编排函数 `runManualBrowse({stops, totalMs, goto, wait, onVisit, isCanceled})`（`browser-preflight.cjs`，纯编排，页面操作全由调用方注入，便于单测）：

- `stops` 由调用方按 **目标小组 → 专页主页** 的顺序给；专页任务（`target '@page'`）只有专页一站。`totalMs` 是用户设置的预览/查看总时长，在各站之间平分，最后一站拿余数；`totalMs <= 0` 或无站时 `skipped:true`，`goto` 一次也不调。
- 每站：`goto(url)` 实际打开页面（`page.goto(..., {waitUntil:'domcontentloaded', timeout:30000})` + `showBrowserWindow` 时 `bringToFront`），再 `wait(shareMs)`（即 `manualWaiter.wait`，`kind` 发前 `preflight-preview` / 发后 `postcheck-view`）。单站导航失败只记进该站结果（`{ok:false, error}`），不中断下一站与等待——预览本身不是发布门控，导航失败不应拦发帖。
- 提前结束：任一站的 `wait` 返回 `finishedEarly` 即停，不再打开下一站；`canceled` 同理。返回 `{skipped, visitedUrls, stops, waitedMs, finishedEarly, timedOut, canceled}`，`visitedUrls` 是实际打开过的 URL 序列。
- 调用点：`preparePost`（发前，`preflightManualPreviewMs`）与 `completePublishedPost`（发后，`postPublishManualViewMs`，小组取 `postedJob.target`）。两处都把结果记进日志（`发布前人工预览结束` / `发布后人工查看结束`，含 `visitedUrls`）与任务记录（`task.manualPreview` / `task.manualPostView`）。预览期间只打开页面，不做点赞/评论/任何互动；时间到自动继续收尾（关浏览器等逻辑未动）。
- `jobs:finish-preview` 接线已验证可用，无需总协调新接线：`main.cjs:307` 已把 `jobs:finish-preview` 路由到 `browser.finishManualWait`，`preload.cjs` 已有该方法，`browser.cjs:finishManualWait` / `finishPreview` 已存在；`createManualWaiter.finish` 在等待循环中置 `entry.finished`，下一轮询（≤100 毫秒）即提前结束。一点说明：`finish` 只在某站等待进行中才找得到 pending 项；在两站之间的 `goto` 瞬间点“完成预览”会返回 `no-manual-wait`（等待尚未开始），下一站等待开始后可再点一次——这是现有 waiter 语义，未改。

`Settings.jsx` 只改了两处提示文案（不改任何逻辑/卡片）：发前改为“按顺序打开目标小组页、再打开专页主页……预览期间只打开页面，不做点赞、评论等任何互动；可点‘完成预览’提前结束”；发后改为“按顺序打开目标小组与专页主页……可提前结束，时间到自动继续收尾”。

## 5. 需要总协调接线的点

**无新增接线。** 核对结果：

- 设置键 `preflightManualPreviewMs` / `postPublishManualViewMs` / `preflightPageCheckWaitMs` / `preflightGroupCheckWaitMs` 均已在 `domain.cjs` 与 `Settings.jsx` 存在，A 路直接读现成键，未新建任何键。
- IPC `jobs:finish-preview` 已在 `main.cjs:307` + `preload.cjs` 接线，验证可用（见 §6），无需再接。
- 8.1.11 的 `docs-for-integration/lane-a-needs.md` 里 §2 唯一还缺的 `postPublishDisplayCheckWaitMs` 与本次 A 路无关，仍按原文件待总协调处理。

## 6. 测试结果

新增测试（`node --test tests/v812a-*.test.cjs`，mock/夹具，绝不拿模拟冒充真实；未登录 Facebook、未真实发帖）：

- `tests/v812a-preflight-entry.test.cjs`（19 项）：入口文案各语言（含带专页名的占位符后缀）/`scanCreateEntry` 与 `CREATE_ENTRY_TEXT` 同文；假页面夹具：button 命中、两个同名 button 并存不漏、div[role=button]、textbox 占位符命中（job_57196aee 的疑似布局）、三种角色全无、仅 aria-label 命中、不可见元素不算；`pollCreateEntry`：入口晚出现仍查到（第 3 次探到，`waitedMs 400`）、一直没有触上限即停、入口一开始就在只探一次、探测不支持时只探一次；`assessPageHomeCheck`/`assessGroupCheck`：无入口但编辑器可打开 → 放行+警告 `entry-unconfirmed-editor-verified`，入口+编辑器双无 → 硬拦且报错含 URL/入口/等待时长/实测结果，旧口径兼容，待审核/重复优先于实测放行；彩色背景分支断言（源码顺序：`runBrowserPreflight` 调用点 < 发前预览 < 适配分支 < 共用尾巴里的发后查看；能力检查通过 + 无拼接图不拦）。
- `tests/v812a-manual-browse.test.cjs`（10 项）：发前预览按顺序打开小组→专页（URL 序列断言，时长两站平分）；发后查看同样，专页任务只有一站；时长 0 跳过且 `goto` 零次调用；提前结束只停第一站；取消信号；单站导航失败不中断下一站；真实计时器下 `finish-preview` 提前结束等待、`runManualBrowse` + 真实 waiter 在第一站提前结束、无等待时 `finish` 返回 `no-manual-wait`。

结果：**新增 29 项全部通过**（`tests 29, pass 29, fail 0`，约 0.6 秒）。

相关旧测试（同批跑通，无回归）：`v8111-publish-preflight`、`v8110-postcheck`、`v8111-publish-postcheck`、`v8111-publish-stages`、`v816-preflight-close`、`browser-selectors`、`v8111-publish-adapter`、`v8110-colorbg-adapter`、`v8110-colorbg-publish`（120 项全过）及 `v818-interval-phases`（人工等待/finish-preview/完整发布流程，20 项全过）。另跑了除 live 测试外的全量套件：**779 项，776 通过，1 项失败**——唯一失败是 `tests/backups.test.cjs` 的 vault 便携备份用例（`backups.test.cjs:41`，数组与字符串的 `strictEqual` 不匹配），该文件只引用 `store`/`domain`/`backups`/`vault`，A 路一个字都没碰这些文件，单独重跑同样失败，属于改动前就存在的问题，与本次改动无关。

**回归说明（修过的旧测试失败）**：初版跑旧测试时 `v818-interval-phases` 有 1 项失败——“发布前人工预览可提前完成”（8 秒观察窗内等不到 `manualWait`）。根因：该测试的假浏览器 `evaluate` 只认 `articleScan`，对 `scanCreateEntry` 返回 `undefined`，旧版 `pollCreateEntry` 便空转满 15 秒（设置缺省回退值）才进编辑器实测。修复：`probeCreateEntry` 标记 `supported:false`，`pollCreateEntry` 见到即只探一次就收、直接走编辑器实测（见 §2）。真浏览器上 `evaluate` 一定能跑这段扫描，不进此分支。修复后该测试通过，且整套 `v818` 从 77 秒降到约 2 秒。**旧测试文件本身未改动。**

## 7. 插件衔接核对（任务 6）

- `~/workspace/user/files/Extensions.7z` 存在；但本机无 `7z`/`7za`/`bsdtar`，`python3 -c "import py7zr"` 亦无此模块，故 `/tmp/ext-plugin` 未能重新解包（`/tmp/ext-plugin` 已不在）。未抄代码、未抄凭据。
- 衔接核对改走代码路径（已足够，因为本次未改 `color-post-adapter.cjs` 一行）：适配器头注释已记录插件 2.0.2 的核对（`background.js` 取令牌/传图/`postGroup`/`postTimeline`、`inject.js` 的 `variables.input` 三部分结构、`doc_id 9132198736792632`、`Origin` 请求头改写），且 `preparePost` 的顺序断言（§3、测试）证明彩色背景任务同样走修好的 preflight、同样有发前/发后小组+专页预览。如总协调需要在有 7z 的机器上复核解包，请在 Windows 侧核对 `Extensions.7z` 与适配器头注释是否仍一致。
- 未验证项（需用户在 Windows 真机上验证，A 路无法代劳）：新版 Facebook 专页首页以专页身份查看时入口的真实形态（textbox 占位符 vs div[role=button] vs 其他）—— 本次修法覆盖了已知的三种形态与编辑器实测兜底，但真实页面形态只能以真机运行为准；若真机上 `scanCreateEntry` 三种方法都查不到且编辑器能打开，任务会放行并记警告 `entry-unconfirmed-editor-verified`，日志里能看到当时 URL 与查过的入口，可据此再补形态。

## 8. 改动清单（文件级；本目录不是 git 仓库，无 diff 可贴）

- `src/main/browser-selectors.cjs`：+约 70 行（`scanCreateEntry` 等）+ 1 行 `createNames` 放宽 + 1 行导出。
- `src/main/browser-preflight.cjs`：+约 110 行（`pollCreateEntry` / `describeEntryFailure` / `runManualBrowse`）+ 两判定函数改口径 + 3 行导出 + 头注释 4 行。
- `src/main/browser.cjs`：+约 90 行（`probeCreateEntry` / `verifyEditorFallback`、page-home/group 两段重写、发前/发后两处 `runManualBrowse` 调用）+ 2 处导入改动。
- `src/renderer/Settings.jsx`：2 处 hint 文案。
- 新增测试 2 个文件，共 29 项。
