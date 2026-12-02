# Muse Publish V8.1.4 → V8.1.5 升级说明

> 在 V8.1.4 完整源码上修改，未重新开发，未删除已有功能。用户已在 Windows 上实测 V8.1.4，本轮 11 项全部来自他的实测截图与反馈。
> **本版未在真实 Facebook 账号和 Windows 上实测**（与 V8.1.4 相同的前提）：自动关闭、preflight、间隔队列的真实浏览器行为，Electron 界面的真机手感，都需用户在 Windows + 真实账号上用指定测试任务验证。

## 0. 改动一览

| # | 任务 | 结论 |
|---|---|---|
| 1 | 取消立即发布确认弹窗 | 已删：ScheduleView“立即执行”的 `window.confirm`；发帖/核查路径上的阻塞确认全部改为直接执行 + 页内通知；只保留删除类与不可逆“取消排帖”的确认 |
| 2 | 发布完成浏览器不自动关 | 已修：V8.1.4 的 5 个真实断点（见 §2）；成功 + 链接已保存 + 已写库后关独占浏览器，关后立即释放并发名额跑下一条 |
| 3 | 发布前检查流程 | 已补：真实分阶段 preflight，每阶段记耗时与结果；配置中心加两项等待时间设置 |
| 4 | 导入时间彻底修 | 根因在 `prepareEntity`；所有导入路径都写 `importedAt`，旧帖按已有可靠时间回填、没有的不编造；卡片下显示完整导入时间；加起止日期筛选 |
| 5 | 排序彻底修 | 审计结论：V8.1.4 的排序链本身没有代码 bug；本轮补回归测试锁定 8 种排序 |
| 6 | 安排发布窗口重排 | 加宽到 `min(1400px, 94vw)`；时间设置移到左栏；右栏小组列表独立滚动；底部固定 |
| 7 | 小组搜索 | 实时搜索框（名称/ID/备注/链接，中/拉丁/西里尔），已选不丢失 |
| 8 | macOS 日期时间选择器 | 新建 `DateTimePicker.jsx` 替代原生 `datetime-local`；已接入排帖开始时间与修改排帖时间 |
| 9 | 同一专页发布间隔 | 新增时按专页排队展开时间；调度器按专页队列串行放行；冲突自动顺延 |
| 10 | 视觉统一 | macOS 风格延续；语义色与大号主按钮 |
| 11 | 验收 | 全套 364 测试，360 通过、0 失败、4 跳过；`build:ui` / `check` / `selftest` 通过 |

## 1. 取消立即发布确认弹窗（任务 1）

- `src/renderer/Publishing.jsx` ScheduleView：删掉“立即执行”的 `window.confirm（将 N 条自动发布任务的计划时间设为现在，并立即开始浏览器发布流程？…）`，点即直接调 `jobs:run-now` 进任务队列。
- 同批拆掉发帖/核查路径上的其余阻塞确认，全部改为直接执行 + 页内通知（`notify`）：“启动定时”的人工确认模式提示改为启动后在通知里追加说明（人工模式只做浏览器准备、不自动点击发布）；“改为自动发布”直接执行 + 通知；两处“读取已打开帖文链接”直接执行，操作要点（只保留一个目标帖文详情标签页、只读链接不重发）放进通知文案；任务详情“核对后回填”直接开弹窗。
- 保留 5 处确认（均为删除类或不可逆操作）：一键清理帖文、删除所选、删除单条帖文、一键清理排帖、“取消排帖”（旧任务不能重启，且含先核对是否已发布的警告）。
- 普通状态（成功/启动/完成）只走任务中心、卡片状态、记录、页内非阻塞通知与运行日志。账号安全验证、重大异常仍保留提示（页内横幅/任务详情，不用原生弹窗）。

## 2. 发布完成浏览器不自动关（任务 2）——V8.1.4 的真实断点

开关本身存在且默认开，接线也在，断在五处（V8.1.4 原码 `src/main/browser.cjs:1791–1825` 的 `maybeAutoClosePostBrowser`，调用点 `:1899`）：

1. **等待中的同账号任务一票否决关闭**（`:1799`）：`[...runningTasks, ...waitingTasks]` 里有同账号任务即返回 false。调度器一次派发多条到期任务（或用户点了“立即执行 N 条”）时，先成功的任务总会看到下一条已在 browser-queue 里等待，于是整批都不关——用户批量发帖时浏览器“永远开着”。修复：等待任务不再否决关闭；关闭发生在 `runTask` 内、队列 `finally` 释放之前，关后 pump 的唯一释放出口立即释放并发名额并重泵，下一条按需重新打开自己的浏览器（持久化 profile 还在，不丢登录态）。只有**正在运行**的同账号任务仍否决关闭。
2. **`pages.length > 1` 把空白起始页和 fresh 标签页都算成“用户另开了页面”**（`:1807`）：真实 Playwright 持久化 context 启动时自带一个 `about:blank` 空白页；`getPage({fresh: true})` 的路径（有待核查草稿时）会再开一个标签页。只要账号下有过待核查草稿，context 里长期是 2 页，自动关闭永不触发。修复：只数**有意义标签页**（未关闭且 URL 不是 `about:blank`），新导出 `meaningfulPagesOf()`；真正的多标签页（>1 个有意义页）仍保留窗口；其他任务的待核查草稿仍单独否决。
3. **备用账号接手发帖时按原账号找 context**：`preparePost` 的账号循环里首选失败后会换备用账号，但关闭函数用的是 `task.accountId`（提交时写死的首选账号），会关错窗口或静默失败。修复：`preparePost` 在定下实际发帖账号时写 `task.postingAccountId`（首选成功与 fallback 两处都写），关闭函数优先用它找 context。
4. **找不到 context 时静默返回，没有任何日志**（`:1804`）：`if (!context) return false;`——用户日志里看不到“为什么没关”。修复：决策统一返回 `{close, reason}`，`no-context` 记一条保留日志（含任务号、任务 ID、账号）。
5. **关闭失败只记一条无上下文的日志**（`:1815`）：`logger?.error('发布后关闭浏览器失败', error)`，没有任务号、账号、源码位置。修复：关闭失败走 `logErrorDetailed`（`event: '发布后关闭浏览器失败'`，`phase: 'auto-close-browser'`，含 taskId / jobId / accountId / pageId / groupId / expected / actual / `sourceFile: 'src/main/browser.cjs'` / 函数名 `maybeAutoClosePostBrowser` / stack，`submitted/linkSaved/writtenToDb` 均为 true）；关闭最多等 10 秒，超时按失败记日志；关闭失败绝不影响已成功的发布（链接已保存、任务已 posted）。

为什么 V8.1.4 的单元测试没抓住：`tests/v814-queue.test.cjs` 的假 context `pages()` 恒返回 1 页、无 about:blank、无 fresh 标签页，同一时间没有等待任务、没有备用账号切换、没有其他草稿——五个断点全被假环境绕过去了。本轮把决策抽成模块顶层纯函数 `decideAutoCloseBrowser`（`browser.cjs` 导出），`tests/v815-main.test.cjs` 直接测决策（含“等待任务不再拦关闭”“about:blank 不计数”两项回归）。

修复后的关闭条件（全部满足才关）：任务类型是 `publish` / `recheck-link` / `recover-link`（三者都以 `savePublishedResult` 写库收尾；V8.1.4 只接了 `publish`，重新核查/补录成功后浏览器也曾一直开着，现一并接线）+ 任务 `succeeded` + 结果里有带真实链接的成功项（链接已保存、已写库）+ 设置开启 + 该账号 context 还在 + 无其他正在运行的同账号任务 + 无其他任务的待核查草稿 + 有意义标签页 ≤ 1。失败 / `needs_user`（链接未确认、人工验证）/ 待核查草稿一律保留窗口。关闭后 `task.autoClosedBrowser` 置 true/false 供任务中心查看。配置中心“发布完成后自动关闭浏览器”开关已确认存在且默认开启（`domain.cjs` 默认 `true`，`Settings.jsx` 默认勾选）。

## 3. 发布前检查流程（任务 3）

新增 `src/main/browser-preflight.cjs`，`browser.cjs` 的 `preparePost` 在发帖前调用（`runBrowserPreflight` + `runPreflightContentCheck`）。阶段按顺序，前一阶段失败即停，不跑后面阶段，不提交：

1. `page-load`：页面加载完成。`page.waitForLoadState('domcontentloaded', {timeout: 页面加载等待})`（假页面没有该方法时跳过此步，只验 URL）；须为 Facebook 官方 HTTPS 页面。
2. `login`：登录状态。`inspectLogin` 须为 `authenticated`。
3. `identity`：实际专页身份核对。会话 `i_user` 与目标专页 ID / acting ID 比对一致才算通过；会话是个人身份或其他身份时只记警告 `session-cookie-mismatch`，由后面的编辑器身份核对（composer gate）作最终裁决——会话 cookie 与编辑器作者链接不一致时编辑器为准（V8.0.2 的真实场景：`i_user` 与专页 ID 不同，但编辑器作者链接唯一匹配专页时仍可发帖；preflight 在此失败会把这条已验证的路堵死）。无任何会话身份（无 `i_user`/`c_user`）才失败。
4. `target`：打开目标专页/小组。不在目标位置时实际 `goto` 一次目标 URL 再核对，仍不在即失败。
5. `content`：近期真实帖文 + 小组规则/发布权限 + 重复内容检查。用调用方刚取到的真实基线扫描判断（不另起一次扫描，避免重复读页）。**只有两条失败**：同作者同正文的重复帖文；页面提示帖文待审核（`pendingApproval`，小组要求先审后发）。未加载到任何帖文只记警告 `no-articles-loaded`，不拦发帖（空信息流也可能是真实状态，且编辑器核对仍会把关）；正文为空的纯图片帖不因同作者判重复（`captionMatched` 在正文为空时恒为 false）。

不做任何虚假互动：不点赞、不评论、不分享、不关注、不发消息、不伪造浏览；等待只发生在配置的两个等待时间内，用于等真实页面加载，不是无意义停留。每个阶段记实际耗时与结果进日志（`logger.info('发布前检查', {taskId, jobId, stage, durationMs, ok, warning, error, detail})`，`runPreflightStages` 统一记）。

配置中心（`Settings.jsx`，存库统一为毫秒，界面可填毫秒或秒）：页面加载等待默认 **15 秒**（15000 毫秒，范围 0–120000 毫秒，超时则停止发帖）；内容检查等待默认 **5 秒**（5000 毫秒，范围 0–60000 毫秒，0 表示不等，在基线扫描前等真实信息流加载）。两项都走已有 `settings:save`，无新增 IPC。

**行为变化**：重复内容以前只在“发布前内容预检”日志里警告然后继续发，现在 preflight 失败会**明确报错、停在发帖前、不提交**（任务要求如此；`runTask` 的 catch 会把未提交的任务置为 paused，不会重发）。`previewBeforePublish` 的旧预检日志保留，只作参考。

## 4. 导入时间彻底修（任务 4）

- 根因在 `domain.cjs` 的 `prepareEntity`（原 209–210 行）：新行才写 `importedAt`，已有行只保留既有值——已有但缺 `importedAt` 的旧帖永远补不上。**`imports.cjs` 没有绕过 savePost**：批量导入走 `commitImport → importEntities → upsert → prepareEntity`，单条/手动新建走 `entity:save → saveEntity → upsert → prepareEntity`，是同一写入路径；素材同步（media.cjs）只改媒体字段，从不碰 `importedAt`。
- 修复：新帖在所有导入路径上都写 `importedAt = now()`；既有帖保留原始值（编辑/素材同步/重启永不改）；缺失的旧帖按优先级回填——`input.importedAt → createdAt → created → imported`（新增导出 `backfillImportedAt`），无效字符串丢弃后继续找下一候选；确实没有任何可用时间的保持缺失，界面显示“未记录导入日期”，绝不编造。`normalizeLegacyState` 同样回填（备份导入时）。注意：代码库里帖文对象本来没有任何 `createdAt/created` 字段（只有任务/媒体有），所以回填候选实际来自外部输入或旧备份里自带的时间字段。
- 显示：帖文卡片缩略图下方新增一行“导入时间：YYYY-MM-DD HH:MM:SS”（`displayDateTime`，按 `state.settings.timezone`），缺失显示“未记录导入日期”；排帖弹窗左栏导入时间也改成同一完整格式。时间真正写入数据库（`savePost` 持久化 + 规范化时回填），不只是界面显示。
- 筛选：帖文库工具栏新增开始/结束两个日期输入，按配置时区的日历日期比较、两端包含；筛选期间无导入日期的帖文不显示（无法放入任何日期区间），无筛选时正常显示。

## 5. 排序彻底修（任务 5）

审计结论：**排序链本身没有发现代码 bug，V8.1.4 的实现是对的**，本次是验证 + 补回归测试，未改比较逻辑。核实点：`sort.mjs` 全部数值/时间戳比较、缺失值双向放最后；`LibraryView` 的 `rows` 是每次渲染直接派生的（无 `useMemo`，不存在依赖漏 `order` 的问题），`setOrder` 后立即重排；筛选（搜索/状态/新增日期）→ 排序 → 渲染，无分页（帖文库无分页，`sortRows` 不原地改数组）；8 个 option 值与 `comparePosts` 的 8 个键一一对应。测试覆盖 8 键双向、缺失放最后、先排序再分页 vs 先分页再排序（用数据证明顺序不同）、筛选叠加。
支持的 8 种：最新导入在前 / 最早导入在前 / 发布时间最新在前 / 发布时间最早在前 / 已发布次数多在前 / 已发布次数少在前 / 待发布任务多在前 / 待发布任务少在前。
如真机点击仍有异常，请先确认跑的是新构建——排序是纯函数，测试已覆盖。

## 6. 安排发布窗口重排（任务 6）

- `.modal.wide` 由 900px / max 960px 改为 `width:min(1400px,94vw);max-width:min(1400px,calc(100vw - 40px))`（占软件可用宽度的 90%–95%，窄窗仍有 `@media(max-width:1050px)` 的 `100vw-40px` 兜底，不溢出）。旧测试 `tests/v814-zoom.test.cjs` 里锁 960px 的断言已同步更新为新规则。
- 左栏（340px，sticky）自上而下：缩略图 → 正文+中文翻译 → 导入时间 → 已发布次数 → 当前排帖数量（进行中 N 条/共 M 条）→ 排帖日期（由开始时间取日）→ 开始发布时间 → 任务间隔（分钟输入 + 15/30/60 快捷，默认取配置值）→ 预计发布时间预览（每条“序号 · 位置名 · YYYY-MM-DD HH:MM:SS”，独立滚动框）。时间设置已从右栏底部移到左栏帖文信息下方。
- 右栏自上而下：专页头像+名称 → 当前选中专页身份 → 账号选择（保留原有功能）→ 专页主页发布选项 → 小组搜索框（任务 7）→ 可发布小组列表（独立滚动 `max-height:320px`，左栏保持可见）→ 执行方式 → 汇总。
- 底部固定（Modal 已有 `footer` 槽位，`modal-foot` 本就 `flex-shrink:0`）：已选位置数、预计创建排帖数、取消、创建排帖（原有苹果蓝 `#007aff` primary 大按钮，48px 高）。

## 7. 小组搜索（任务 7）

小组列表上方实时搜索框，按名称/ID/备注（tag）/链接搜，字面子串、大小写不敏感（拉丁/西里尔都经 `toLowerCase` 折叠，不做转写：`Sveti` 不匹配 `Свети`，测试已锁定）。附清空搜索、“仅看已选”、“仅看可排帖”快捷切换。选中态只存在 `targets` 数组里，过滤只影响渲染列表，已勾选的小组在搜索变化后不丢失（测试锁定该不变量）。匹配函数在 `binding.mjs` 的 `matchGroup`。

## 8. macOS 日期时间选择器（任务 8）

- 新建 `src/renderer/DateTimePicker.jsx`（默认导出，props `{value, onChange, timezone, label?, showShortcuts=true, allowClear=true}`）与 `src/renderer/datetime.mjs`（纯逻辑，导出 `parseDateTimeText`、`formatDateTimeText`、`isoToZonedParts`、`zonedPartsToISO`、`calendarWeeks`、`relativeISO`、`timezoneLabel` 等；组件 import 它，供 Node 测试 import）。
- 时间约定：`value`/`onChange` 用 UTC ISO 字符串，与现有 `job.time` 一致；显示与解析按传入的 `timezone`，复用 `time.mjs` 的 `zonedInput`/`zonedISO`（夏令时缺口抛“不存在”、回拨二义时间抛“重复时段”，与现有 `JobTimeEditor` 行为一致）。组件是受控组件，不读写浏览器本地存储；值由调用方存在 state/settings 里持久化，重启保留。
- 组件功能：圆角日历面板（白底、蓝色选中态）、上月/下月 + 年份下拉（当前年 ±10）、周一起始日历格、直接输入日期时间文本框（`YYYY-MM-DD HH:mm`，也接受 `T` 分隔；解析失败只显示错误，不崩、不回调、不改值）、24 小时制、小时 0–23 格 + 分钟快捷格（0/5/10/15/30/45/59）、今天/明天/现在/清除快捷操作（今天/明天保留当前已选时分，无值时用此时此刻的时分；现在取当前时刻截到分钟）、面板底部明确显示“时区：{timezone} · 时间按此时区显示与保存”、面板 `fixed` 定位 + 视口边界钳制（左右钳制 8px 边距，下方放不下时改放触发器上方，resize 时重算，Esc/点外部关闭）。
- 接入（总协调集成）：排帖弹窗的开始时间（`Publishing.jsx`，`start` 状态由本地 `YYYY-MM-DDTHH:mm` 字符串改为 UTC ISO 字符串，`jobs:create` 的 `startAt` 与预览共用同一 `startISO`，无效时间先抛错不提交）与修改排帖时间（`Forms.jsx` 的 `JobTimeEditor`，改为受控 state + `jobs:update` 直接写 UTC ISO）都已换成 `DateTimePicker`；两处不再有 `datetime-local`。帖文库的起止日期筛选仍用原生 `date` 输入（只选日期、不弹时间面板），未另造组件。
- `ui.jsx` 末尾加一行导出。样式全部追加到 `styles.css` 末尾，`.mp-dtp-` 前缀，避免与现有样式冲突。

## 9. 同一专页多条帖文发布间隔（任务 9，本次重点）

### 新增时按专页排队（`domain.cjs` 的 `createJobs`）

- 队列键就是专页 ID（`pageQueueKey()`）：主页发帖与“以该专页身份发到小组”共享同一队列；不同账号操作同一专页也进同一队列（键里没有账号）。不同专页各自独立。
- 新增导出纯函数 `planPageTimes({pages, startAt, intervalMinutes, existingTimesByPage})`，`createJobs` 用它展开时间：每专页从 `startAt` 起按间隔顺延。用户例子：5 条、08:00 起、间隔 15 分钟 → 08:00 / 08:15 / 08:30 / 08:45 / 09:00。
- `intervalMinutes` 未传时取配置中心的默认排帖间隔（`settings.publishIntervalMinutes`，默认 15）；显式传 0 也有效（0–1440 校验不变）。前端预览 `expandSchedule` 与主进程逐字一致，创建前直接显示每条任务预计发布的具体时间供检查；正式时间仍以 `createJobs` 为准。
- 冲突处理：已有未完成任务（取消/已发布的不占槽）占用的时刻先登记；本批撞上已占时刻时自动顺延到下一空闲槽，job 上标 `autoDelayed=true` 及 `autoDelayReason`（含顺延到的时间），绝不静默覆盖、不改旧任务的时间。间隔为 0 时用 1 分钟步进找空闲槽（否则同一时刻死循环）。
- 一帖一任务与永不重发未弱化：`tuple` / `recordTuple` 去重、`reserved` 集合、记录拦截的逻辑一个字没动（测试里仍覆盖：同一位置换账号重排仍抛错，记录仍拦截）。注意：`createJobs` 本来就按“开始时间 + 序号×间隔”展开，本轮补的是按专页分组、冲突顺延与调度器串行放行。

### 调度器按专页队列串行放行（`scheduler.cjs` 的 `tick`）

- 每派发一条前重读最新任务表，用 `findPageBlocker(job, jobs)` 查同一专页队列里排在前面的任务：前一条处于 `armed` / `running` / `awaiting_review` / `rechecking` 时，后一条不得提前或同时启动；刚派出的前一条已变 `running`，后一条在本轮 tick 里就被拦住。
- 与 browser-queue 的同账号互斥是**叠加关系**：专页队列放行 + 账号空闲，两者都要满足才能启动（测试覆盖：账号被占时两专页的任务都不动）。
- 顺序靠 `(计划时间, 创建时间, 任务 ID)`——时间存在 `job.time`、创建时间在 `job.created`，重启后保留顺序与时间，不依赖内存。`startNow` 把时间统一改成现在是用户显式操作，调度器仍按队列顺序一条一条放（时间上被压平，不再按分钟间隔等——如需“立即执行但仍隔 15 分钟”需另定规则）。
- 不阻塞的决策（已在代码注释里写明理由）：`queued`（用户还没启动它，不在执行队列里，不算“前一条”）；`paused` / `failed`（等用户处理，不卡住整条队列）；`needs_review`（已进入提交阶段、等人工核查链接；下一条用独立标签页发帖，不会覆盖它的草稿，且它本身永不自动重提交——`start()` 的核查拦截仍在）。被专页队列拦住时，调度器发出等待提示（“专页 X 的排帖按队列顺序等待，前一条任务尚未完成”），而不是静默。

## 10. 视觉统一（任务 10）

macOS 风格延续：语义色——蓝 `#007aff` 核心操作（`.btn.primary` 统一为 macOS 蓝）、绿=已发布、橙=待发布/待核查、红=失败/异常、灰=未安排/不可用（新增 `.badge.gray`）；核心按钮放大 `.mp-btn-lg`（48px 高、14px 字，与排帖提交按钮同规格）；收紧无意义空白（`.section-head` 下边距 26→18px、`.stack` 间距 18→14px、`.pad` 18px、空态高度下调）。只做追加层覆盖，未重构布局、未改任何组件结构。

## 11. 改动文件清单

- 新建：`src/main/browser-preflight.cjs`、`src/renderer/DateTimePicker.jsx`、`src/renderer/datetime.mjs`、`tests/v815-main.test.cjs`、`tests/v815-library.test.cjs`、`tests/v815-datetime.test.cjs`。
- 修改：`src/main/domain.cjs`（`createJobs` 间隔展开 + 两项 preflight 设置 + `prepareEntity`/`normalizeLegacyState` 的 importedAt 回填 + 导出 `backfillImportedAt`/`pageQueueKey`/`planPageTimes`）、`src/main/scheduler.cjs`（专页队列串行放行 + `findPageBlocker`）、`src/main/browser.cjs`（自动关闭决策抽取与重写 + preflight 调用 + `postingAccountId`）、`src/renderer/Settings.jsx`（两项等待时间设置；自动关闭开关 V8.1.4 已有）、`src/renderer/Publishing.jsx`（删立即执行确认、导入时间显示与日期筛选、排帖弹窗重排、小组搜索、开始时间接 DateTimePicker）、`src/renderer/Forms.jsx`（`JobTimeEditor` 接 DateTimePicker）、`src/renderer/sort.mjs`（新增 `filterByImportedDate`）、`src/renderer/binding.mjs`（新增 `matchGroup`）、`src/renderer/time.mjs`（新增 `displayDateTime` / `zonedDate` / `expandSchedule`）、`src/renderer/ui.jsx`（导出 DateTimePicker）、`src/renderer/styles.css`（弹窗加宽 + DateTimePicker 与视觉覆盖层）、`tests/v814-zoom.test.cjs`（弹窗宽度断言同步更新为 V8.1.5 的 `min(1400px,94vw)` 规则）、`package.json` / `package-lock.json` / `README.md`（版本号 8.1.5）。
- 未动：`src/main/main.cjs` / `src/main/preload.cjs`（新设置与新间隔都走已有 IPC）、数据库结构（state version 仍为 8，无需迁移）、GOAL.md 由总协调更新。

## 12. 测试

- 全套：**364 个测试，360 通过、0 失败、4 跳过**（4 个跳过为既有跳过）。新增 v815 测试 **54 个，全部通过**：datetime 12、library 22、main 20。
- `npm run build:ui` 通过，`npm run check` 通过（locked 依赖、本地渲染资产、SQLite WASM、36 个 JS 文件），`npm run selftest` 通过（真实 SQLite 写、关闭/重开、Unicode 路径、备份恢复）。
- 集成时修了 1 处旧测试：`tests/v814-zoom.test.cjs` 里锁 V8.1.4 弹窗宽度 960px 的断言，因任务 6 的加宽而更新为 V8.1.5 规则（其余断言未动）。
- 未验证（写进测试报告）：真实 Facebook 发帖、Windows 安装包、Electron 真机界面。
