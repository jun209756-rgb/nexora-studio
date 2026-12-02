# Muse Publish V8.1.10 → V8.1.11 升级说明

> V8.1.11 全版。B 路章节（P0-3 匿名采集 + P2-5/P2-6）为 B 路原文，
> 其余章节由总协调合并；版本号已统一升为 8.1.11（`package.json` /
> `package-lock.json` / README）。
> **本版未在真实 Facebook 账号与 Windows 上实测**，见末节“未验证项”。
> 核心功能运行截图无法提供（本机无显示器、无真实账号），见末节说明。

## 一句话

V8.1.11 是用户在 Windows 上实测 V8.1.10 后提出的 15 项修复与补齐
（P0 5 项、P1 5 项、P2 6 项）。P0 核心：发布不再卡在“创建帖子”窗口
（9 阶段状态机 + 提交三态，确认未提交的记提交前失败，不再误标已提交）；
彩色背景直接适配传图失败（响应里没有 photoID）时记脱敏响应形态，任务
记 not-submitted；匿名采集 HTTP 400 改走用户提供的 Python 真实 Chromium
程序，旧 fetch 只作快速尝试；发布后浏览器按设置自动关闭，待核查任务不
再永久占浏览器。P1 补齐发布前/后完整检查、待核查批量清理、立即执行、
快捷排帖时间与间隔复核；P2 补齐小组列表/人数导入/排帖人数显示、帖文库
图片视频分开、采集页优化。彩色背景三部分独立数据结构（message.text +
text_format_preset_id + attachments）保持不变，绝不退回拼接图；数据库与
发布历史不动。

## 故障分析（已逐一核实，不是照搬结论）

证据来源：`~/workspace/user/files/pasted-text-9.txt`（Muse Publish V8.1.10
错误终端导出，2026-11-29T12:33:58Z），第 26–74 行。

- 第 26–74 行共 **24 条** `匿名采集被拒，转浏览器补采`（warn），加第 24 行
  汇总 `更新结束：后台读取 0 条 · 浏览器补采 0 条 · 三项完整 0 · 部分可读 0 ·
  失败 25`。同一任务 `task_4cfc5123-58f1-4821-a9a7-1567d39a76e5`，25 条记录
  全部失败（全文件共 73 条同类 warn；第 26–74 行之外的其余 warn 属同一任务
  的更早批次，不重复计入本次 25 条）。
- 24 条 warn 的 `error` 字段逐条相同，均为：
  `远程服务返回 HTTP 400：    Error     html, body { color: #333;
  font-family: 'Lucida Grande', 'Tahoma', 'Verdana', 'Arial', sans-serif;
  margin: 0; padding: 0; text-align: center;} #header { height: 30px; ... }`
  即 Facebook 的 Error 样式 HTML 页面（`fetchSafe` 把错误响应前 500 字节
  去标签后拼进错误信息，见 `src/main/network.cjs`），不是帖文内容。
- 现有代码位置已确认：`src/main/background-collect.cjs` 第 259 行（V8.1.10
  树）用 `fetchSafe`（普通 `fetch` + 桌面 Chrome 123 UA）直接请求帖文页；
  `browser.cjs` 的 `collectRecords` 在后台失败后转账号浏览器补采，但本次
  补采也 0 条（汇总“浏览器补采 0 条”——本次运行未选补采账号或补采同样失败，
  日志里无补采成功的记录；B 路不改 `browser.cjs`，补采链路本身不在本次
  故障范围内）。
- 结论：失败不在解析器（解析器一次都没跑到——`fetchSafe` 在 `!response.ok`
  时直接抛错，HTML 根本没进 `FacebookHTMLParser`），而在**请求层**：
  Facebook 对这批匿名 `fetch` 请求一律返回 HTTP 400 错误页面。
  是“匿名 fetch 被拒”，不是“帖文不公开”或“解析失败”。

## 现有 fetch 流程 vs Python 真实 Chromium 流程（逐项对照）

| # | 维度 | 现有 `fetch/collect`（V8.1.10） | Python `python/collect`（本版移植） |
|---|---|---|---|
| 1 | 请求方式 | Node `fetch` 一次 GET，拿静态响应体 | Playwright 匿名 Chromium 真实打开页面，等 `domcontentloaded`，滚轮滚动触发懒加载后再取 `page.content()` |
| 2 | 渲染 | 无渲染、无 JS 执行；Facebook 返回的初始 HTML 里经常没有帖文数据 | 真实浏览器渲染 + JS 执行，`application/json` 脚本由页面脚本生成后再读取 |
| 3 | UA / 请求头 | 只有 `User-Agent: Chrome 123` + `Accept-Language` 两个头 | 完整桌面 Chromium：真实 UA、viewport 1280×800、locale en-US、时区 Europe/Belgrade、浏览器指纹头由 Chromium 自己发 |
| 4 | 重定向与登录页检测 | 只看最终路径是否 `/login` 或 `/checkpoint/`，以及标题/`login_form`；`fetchSafe` 跟随重定向但调用方不记录重定向 | 每页校验最终 URL 必须含 `facebook.com` 且不在 `/login` 或 `/checkpoint`；最终 URL 与原始 URL 不一致时记 `redirected: true` 并返回 `final_url` |
| 5 | HTTP 400 错误页面识别与拒绝解析 | **缺失**：`fetchSafe` 抛错后调用方只按“登录”关键字分流，400 被当成普通失败；200 返回错误页面时甚至可能直接解析 | 错误页面特征识别（`<title>Error</title>`、Facebook 错误页 CSS `html, body { color: #333`、`Lucida Grande`、`#header { height: 30px`，至少命中 2 项才认定）；403/429/503 按状态码直接报错；命中即拒绝解析，`kind: 'http-400-error-page'`，界面显示“匿名不可用” |
| 6 | JSON 脚本解析深度 | 正则提取 `type="application/json"` 的 script + `JSON.parse`，只解析含关键词的脚本；`walkJson` 找 4 类渲染器 + 原始 feedback | BeautifulSoup 解析全部 `type="application/json"` 脚本，`walk_json` 同款 4 类渲染器 + 原始 feedback；另补页面 meta（`article:published_time`）与 JSON-LD（带 ID 归属校验）两路发布时间 |
| 7 | 三项齐全校验 | `choose()`：三项齐全才算数；冲突候选直接报错；缺失不记 0 | 同款 `choose()`（逐行移植）：三项必须同属一个 feedback 对象；ID 匹配优先；同等可信冲突直接报错不猜；缺失返回 `null`，绝不记 0 |
| 8 | 发布时间归属 | `creation_time`/`publish_time` + 祖先链 ID 校验，推荐帖时间排除 | 同款 + meta/JSON-LD：JSON-LD 只接受 `@id`/`url` 含目标帖文 ID 的条目，拿不到归属的时间一律丢弃 |
| 9 | 数字解析 | `numberValue`：K/M/万/亿 | 同款 `number_value`（逐行移植）：K/M/万/亿，逗号/空格容错 |
| 10 | 重试 | 403/429/503/网络错误重试 2 次（1.2s 递增） | 单页重试 2 次（`PAGE_RETRIES=2`，共 3 次）；匿名不可用（400/登录墙）不重试、不换账号、不伪造身份 |
| 11 | 并发 | 逐条串行 | 同一浏览器上下文最多 6 个标签页并行（`asyncio.Semaphore(6)`） |
| 12 | 写回 | 成功写三项；失败只记 `collectionMessage`，旧数据不动 | 同款铁律：成功才更新三项与采集时间；失败保留上一次成功数据，真实 0 与采集失败明确区分（`mergePythonResult` 按 `status` 区分，不按数值猜） |

## Python 旧程序与当前采集程序的功能差异

Python 旧程序（用户原程序，消息 1fb51c8c-3837-4587-907c-04c4c6ee91e6）
与当前 Muse 采集程序的差异（只列事实，不评价）：

| 维度 | Python 旧程序 | Muse 当前程序（V8.1.10 + 本版） |
|---|---|---|
| 运行环境 | 独立 Python 脚本，依赖 gspread/google-auth/pytz/bs4/playwright/playwright-stealth | Electron 桌面应用内：Node `fetch`（旧）+ 外挂 Python 子进程（新） |
| 浏览器 | 匿名 Chromium（headless，Chrome 123 UA，1280×800，en-US，Europe/Belgrade），同上下文最多 6 标签页 | 旧：无浏览器（`fetch`）；新：复用同一套参数调 Python Playwright；账号浏览器补采仍走 Electron 内 Playwright（`browser.cjs`，未动） |
| 目标选择 | 只处理 Google 表 C 列为空的行 | 只处理发布记录里待采集/待补齐的记录（范围选择器：当前筛选/全部/待采集 + 发布时间范围） |
| 写回目标 | Google Sheets：成功写 B（最终链接）C（发布时间）D/E/F（三项）G（运行时间）；失败只写 G | SQLite 记录库：成功更新三项 + `captured` + 历史快照；失败只写 `collectionMessage`/`collectStatus`，B~F 对应字段（链接/发布时间/三项）原有数据完全不动 |
| 失败诊断 | `fb_html_scrape_diagnostics.jsonl`（只记错误与诊断，不存 HTML 和 Cookie） | 应用日志 JSON 行 + 记录的 `collectionMessage`；诊断字段见“日志”一节，不存 HTML/Cookie/令牌 |
| Sheets/服务账号 | 有（GooglePool、主表/子表读写） | **未移植**：Muse 有自己的 Sheets 连接器和 SQLite 记录库（任务书明确要求） |
| 采集触发 | 手动跑脚本 | 一键批量采集、单条采集、独立采集测试按钮、定时任务复用同一后台路径 |

## HTTP 400 处理（本版）

- `background-collect.cjs` 新增 `validatePostUrl()`：校验帖文 URL 合法性
  （https、facebook.com/fb.watch 域名、禁账号信息、URL 编码可解码、
  `story_fbid`/`fbid`/`v` 为纯数字、非登录/验证页链接）。非法 URL 在请求
  前就拒绝，不发请求。
- 新增 `looksLikeFacebookErrorPageText()` / `isFacebookErrorPage()`：
  错误页面特征（见对照表第 5 行），至少命中 2 项才认定，避免误判。
- 新增 `classifyCollectError()`：`http-400-error-page` /
  `http-400` / `http-forbidden` / `http-rate-limited` /
  `http-unavailable` / `login-wall` / `incomplete` / `conflict` /
  `invalid-url` / `network`；`anonymousUnavailable=true` 的类别不重试。
- `collectPostMetrics` 保持“快速尝试”定位与原有抛错行为（登录墙/
  不完整/冲突的错误文案不变，旧测试仍通过），但错误对象新增
  `error.diagnostics`（模块、HTTP 状态码、内容类型、重定向、耗时、
  errorKind），成功结果新增 `data.diagnostics`。
- 新增 `collectPostMetricsDetailed()`：不抛错的结构化版本，供
  `collect:test-single` 的 fetch 回落路径使用。
- Python 模块：403/429/503 按状态码报错；最终 URL 校验 + 重定向记录；
  单条超时、整体超时、SIGTERM/SIGINT 优雅退出（已完成结果保留输出）。

## 改动文件（B 路）

| 文件 | 改动 |
|---|---|
| `src/main/background-collect.cjs` | 新增 URL 校验、错误页面识别、失败分类、诊断结构（`validatePostUrl`、`isFacebookErrorPage`、`classifyCollectError`、`buildCollectDiagnostics`、`collectPostMetricsDetailed`）；`collectPostMetrics` 保持原有抛错文案，增加 diagnostics 与 400 错误页面拒绝解析；匿名不可用不再重试 |
| `scripts/collect/fb_public_collect.py` | **新增**：移植 HtmlBrowser + FacebookHTMLParser（BeautifulSoup 解析 application/json + meta/JSON-LD 发布时间，ID 归属校验，三项齐全校验，K/M/万/亿）；独立 CLI（stdin/`--urls-file` 输入、stdout 逐行 JSON、stderr 进度、SIGTERM/SIGINT 优雅退出、单条/整体超时、启动 5 秒内缺依赖报错 exit 2、`--check-env` 环境检测）；无 Sheets、无登录、无 GraphQL、无 Cookie |
| `src/main/python-collect.cjs` | **新增**：spawn Python 子进程、流式读 stdout JSON 行、环境检测（`checkPythonEnv`）、单条测试（`collectSingleViaPython`）、纯函数写回判定（`mergePythonResult`：成功更新、失败保留旧数据、真实 0 与失败区分）、回落提示（`buildPythonFallbackNotice`）；Python 不可用/缺依赖返回明确错误码，绝不静默回落 |
| `src/renderer/Insights.jsx` | P2-5/P2-6：全部“点赞 / 反应”改为“点赞”，三处注明统计口径“点赞 = 全部表情反应合计”；缩略图三档尺寸（小 80/中 120/大 160，默认中图，尺寸切换控件，选择记 localStorage）；点击缩略图打开详情看完整原始图片，详情里“打开实际帖子（查看原图 / 播放视频）”；列表字段补齐发布专页头像、发布位置、发布时间、采集状态（独立列）；排序保持（点赞/评论/分享/发布时间/采集时间，已核对 `compareRecords` 全支持）；新增独立采集测试区（`collect:test-single` + `collect:env-check`，见接线文档）；批量采集与单条采集功能保留 |
| `docs-for-integration/lane-b-needs.md` | **新增**：总协调接线需求（两个 IPC 的精确入参/出参、批量接线位置与顺序、打包集成、日志字段） |
| `tests/v8111-collect-fetch400.test.cjs` | **新增**：URL 校验、400 错误页面拒绝解析、重定向记录、诊断字段 |
| `tests/v8111-collect-python.test.cjs` | **新增**：Node 接入层（mock 子进程）：成功写回、失败保留旧数据、失败不覆盖为 0、Python 缺失/缺依赖错误、回落提示 |
| `tests/v8111-collect-python-cli.test.cjs` | **新增**：真实 Python CLI（夹具）：stdin/stdout 协议、三项提取、冲突拒绝、缺失不记 0、发布时间归属、K/M/万/亿、缺依赖报错、单条超时、SIGTERM 优雅退出、`--check-env` |
| `tests/v8111-collect-insights.test.cjs` | **新增**：Insights.jsx 静态核对（无“点赞 / 反应”、口径说明、三档尺寸与持久化、测试按钮 IPC 调用、列表字段、排序键） |

## 日志

匿名采集统一记诊断 JSON（`buildCollectDiagnostics` / Python
`diagnostics` 同构）：模块名（`python/collect` 或 `fetch/collect`）、
HTTP 状态码、响应内容类型、重定向情况（`requestedUrl`/`finalUrl`/
`redirected`）、数据解析结果（`parseSource`/`jsonScripts`/
`candidateCount`）、Python 进程退出状态（`pythonExitCode`）、实际采集
耗时（`durationMs`）。所有日志脱敏：不输出账号密码、Cookie、内部令牌、
Google 授权密钥、帖文 HTML 原文。

## Windows 上 Python 运行环境要求（安装包集成）

- 优先复用用户机器上已装的 Python 3 + Playwright Chromium；设置或采集页
  显示检测结果：`python3`/`python` 是否存在、beautifulsoup4 是否已装、
  playwright 是否已装、Chromium 是否已装（`collect:env-check` 返回，
  Insights.jsx 已接显示）。
- 缺失时显示明确错误与安装命令（Windows）：
  `py -m pip install beautifulsoup4 playwright playwright-stealth`，
  然后 `py -m playwright install chromium`。
- **不要假设用户一定装了 Python**：未装时采集页显示“Python 不可用”，
  批量采集仍可走 fetch 快速尝试＋账号浏览器补采（回落必须在日志与界面
  写明，见 `docs-for-integration/lane-b-needs.md` 第 3 节）。
- 打包注意：`scripts/collect/fb_public_collect.py` 必须进安装包
  （electron-builder `files` + `asarUnpack`，Python 不能在 asar 内执行），
  详见接线文档第 4 节。

## 不动项

- 彩色背景三部分独立的数据结构（message.text +
  text_format_preset_id + attachments）保持不变，绝不退回拼接图。
- 不删数据库及发布历史；Python 失败绝不覆盖旧数据。
- 不得频繁重试、账号轮换或伪造身份规避限制。

## 故障分析（P0-1 / P0-2 / P0-4 / P0-5 与作者误判纠正）

证据来源：`~/workspace/user/files/pasted-text-9.txt`（Muse Publish V8.1.10
错误终端导出，2026-11-29T12:33:58Z，908 行）+ 用户 3 张截图。以下逐一
核实，不照搬任务书结论。

### P0-2 彩色背景直接适配传图失败（本次核心故障）

- 日志第 148/152/154 行：`传图响应里没有 photoID。`；`彩色背景直接适配
  job=[已脱敏] stage=upload-photos ok=未取得/失败 kind=upload-failed
  detail=传图响应里没有 photoID。`
- 第 146 行该任务详情（job_5f906f2c）：publishMode `bg_text_image`、
  bgId `203233500491412`、uploadedAssetKind `original`、compositeMisused
  `false`、captionPostedSeparately `true`、publishResult
  `submitted-link-unconfirmed`、publishedLink 空、dbWriteResult `unknown`、
  browserReleaseResult `kept:needs-review`；第 144 行
  finalizePublishTaskEnd：postcheckDurationMs `0`、browserCloseResult
  `kept:needs-review`。
- 根因（两层）：① 适配器只写“没有 photoID”，没记响应本身的形态
  （状态码 / 内容类型 / 返回体结构），无法判断是令牌失效、被限流、
  还是参数不对；② 状态写错了——这次实际根本没提交，却被写成
  `submitted-link-unconfirmed`（已提交、链接未确认），导致任务进了
  待核查、浏览器被 `kept:needs-review` 扣住、间隔起算点也被错误写入。
- 本版修复（A 路）：上传前校验本地文件（存在、可读、图片头、尺寸与大小合规）；
  上传 URL 与参数按插件源码核对（`av`/`__user`/`__a=1`/`fb_dtsg` 在查询串，
  FormData 只含 `file` + `upload_id`）；失败时日志记脱敏后的响应形态
  （状态码、内容类型、键结构、脱敏预览），不再只写“没有 photoID”；
  失败返回提交三态 `submitted:'no'`，任务记 `failed` + publishResult
  `not-submitted`，绝不写 `submitted-link-unconfirmed`。该任务已作为回归
  用例写入新测试（`tests/v8111-publish-adapter.test.cjs`）。

### P0-1 发帖卡在“创建帖子”窗口

- 截图 2：浏览器停在 Facebook“创建帖子”窗口（专页 Манастир Тумане у
  мом срцу，“发布公开帖…”，Aa 背景按钮可见），顶部提示“点击创建帖文”。
- 根因：旧流程没有阶段状态机——打开编辑器、填正文、传图、提交这几步
  共用一个“正在发布”状态，没有每阶段超时，也没有“上传是否真正成功”
  的判定；一旦某一步没反应，任务就无限卡在编辑器里，且因为“打开了
  窗口”就被当作已提交。
- 本版修复（A 路）：普通图文与彩色背景图文是两条独立阶段序列
  （WEB：open-editor → fill-caption → upload-media →
  verify-submit-ready → submit-publish → fetch-link → postcheck →
  close-browser；彩色背景：adapter-publish → postcheck →
  close-browser）；编辑器先验可见/可编辑再填文；上传前拦截缺失/空/
  非图片头文件；上传只认明确成功信号（轮询图片数/进度条/错误文案，
  120 秒上限）；每阶段有超时（`withStageTimeout` + `StageTimeoutError`），
  绝不无限卡住；不能因为打开了创建帖文窗口或尝试上传图片，就把任务
  标为已提交。

### P0-4 发布提交状态判断错误

- 修复即 P0-1/P0-2 的提交三态：`task.publishSubmission.state` 分
  `not-submitted` / `submitted` / `submitted-unknown`；阶段进出记日志；
  `submissionAttemptedAt` 不再在适配调用前预写；确认未提交 → job/task
  记 `failed`（可重排），仅真正已提交但未确认 → needs_review；用户取消
  仍记 `paused`；无 postcheck 时 `postcheckDurationMs` 为 null，
  `postcheckDurationMs=0 + kept:needs-review` 的组合不再出现于确认未提交
  任务。已提交过的历史任务绝不作为测试重复发布。
- `finalizePublishTaskEnd` 本身未改口径（无 `submissionAttemptedAt` 时
  直接返回，不写 `intervalBaseAt`）；`runTask` 的 catch 仅当确认已提交时
  才调它，确认未提交的失败不写间隔起算点（下一条同专页任务不应从一次
  没提交的失败起算间隔）。

### P0-5 发布后浏览器无法关闭

- 日志第 144/146 行：browserCloseResult `kept:needs-review`——待核查
  任务把浏览器扣住了；截图 1 的统计（待核查 12）与横幅“无法启动”与此
  相关：待核查任务占着浏览器与排帖锁，调度器被堵住。
- 本版修复（A 路）：任务结束后按既有设置
  `autoCloseBrowserAfterDiagnostics`（默认开）关闭独占浏览器；待核查
  任务保存候选链接与核查记录后关闭，不永久占资源；人工核查从任务详情
  重新打开（`recoverOpenedLink` 保留）；`intervalBaseAt` 仅对已确认提交
  的任务写。例外：编辑器里已填好未提交的草稿（`draftPages` 有登记）不
  自动关——草稿是未保存的人工可续操作，关掉就丢了，留给用户在窗口里
  手动提交或丢弃；此时也不写 `intervalBaseAt`。
- 调度层复核（总协调）：`scheduler.cjs` 的 `findPageIntervalBlocker`
  只拦状态为 `posted` 的前序任务，`failed` 从不占间隔锁；且状态机允许
  `failed → armed/queued`，`start()` 的可启动状态列表含 `failed`。所以
  A 路把提交前失败从 `paused` 改为 `failed` 后，失败任务仍可重排、仍
  释放专页任务锁，无需调度层改动。

### 作者误判 12 条待核查 —— 重要纠正（以日志原件为准）

任务书的前提（“12 条待核查多半是作者错误，发生在 V8.1.10 上”）与日志
原件不符，总协调逐行核实如下：

- 日志全文“作者不是目标专页”共 7 行、3 起事件（job_b30c1883、
  job_b253ff7d、job_3a595f19，时间均为 2026-11-29 上午 UTC 11:06–11:53）。
  其中 2 起的结构化错误 JSON 明确标注 `"version":"8.1.9"`（11:39 与
  11:53 两起，postcheck 阶段，link/image 两项通过、仅 author 一项失败）；
  第 3 起（job_3a595f19，11:06）只有一行纯文本记录、无版本字段。
- 日志里所有带 `"version":"8.1.10"` 的记录共 4 条：3 条是
  `recoverOpenedLink` 报错（job_5f906f2c，见下），1 条是调度器启动信息
  ——**无一是作者核查失败**。
- V8.1.10 当日唯一一次走到发布流程的任务就是 job_5f906f2c（彩色背景
  直接适配），它在传图阶段即失败，根本没走到 postcheck。
- 结论：**V8.1.10 的 `assessPostCheckAuthor` 修复在本次日志里既未被证实、
  也未被证伪——它是“未在真实浏览器验证”，不是“被证伪”。** 截图 1 里的
  12 条待核查是跨版本积累的历史任务（多为 8.1.9 时期留下的作者错误记录
  与 media-only-no-confirmed-link，以及暂停/逾期项），不能直接读作
  “V8.1.10 上 12 条作者错误”。此前一条记忆记录称“12 needs-review jobs
  on V8.1.10, most with author-not-target-Page error”，与日志原件冲突，
  以本次核实为准。
- 本版仍加固了 postcheck（A 路）：`assessPostCheckAuthor` 的 canonical
  （帖文自身 URL）不再当作作者证据；作者匹配回退只扫前 3 篇文章（避免
  推荐区旧帖被误当成刚发帖文）；作者不可读与作者不匹配区分处理，最多
  3 次重试。但这仍需真实浏览器验证，见末节。

### recoverOpenedLink 报错（日志第 86/104/130 行）

- `browser.cjs:2492`，job_5f906f2c，小组 1029726899849618，专页
  106030242480926：`当前没有目标帖文详情链接或可供核对的候选`；第 98 行
  openTabs 1、matchingPostTabs 0，唯一标签页 route 是 group-home、reason
  not-post-detail——用户在小组首页点了“读取已打开帖文链接”，而不是帖文
  详情页。**报错本身是正确行为**，修的是提示不清：现给明确提示“请先点进
  帖文详情页再点此按钮”，不再只报程序错误。

## A 路改动（P0 发布管线 + P1-1 检查逻辑 + 日志强化）

| 文件 | 改动 |
|---|---|
| `src/main/browser.cjs` | 阶段状态机（`createPublishStageTracker` / `withStageTimeout` / `StageTimeoutError`）、提交三态（`resolveSubmissionState`）、两条发布路径分离（WEB 与彩色背景独立阶段序列）、编辑器/上传检查（`assessComposerUploadState` / `waitForComposerUploadState` / `assessLocalUploadFile`）、关闭决策（`shouldCloseBrowserAfterDiagnosis` / `deriveCloseResult`）、postcheck 强化（`runPostPublishDisplayChecks`）、`recoverOpenedLink` 明确提示 |
| `src/main/color-post-adapter.cjs` | 上传前文件校验（`validateImageFile`）、响应形态记录（`describeUploadResponse` / `summarizeResponseShape`，状态码/内容类型/键结构/脱敏预览）、提交三态 `submitted: 'yes' \| 'no' \| 'unknown'`、超时参数 |
| `src/main/browser-preflight.cjs` | P1-1 检查阶段纯函数：`assessHomeCheck` / `assessPageHomeCheck` / `assessGroupCheck` / `assessPublishedDisplay` / `buildPostPublishCheckItems`、时间钳制 `clampPrePublishStageWaitMs` / `clampPostPublishDisplayWaitMs`；空信息流、未渲染出创建入口记警告而非硬失败（避免假停）；发布后显示未找到记警告，不翻转核查结果 |
| `src/main/logger.cjs` | `sourceLocationFromStack`：sourceFile/sourceLine/sourceFunction 从堆栈可靠解析，修复 buildDiagnosis/sourceLine 仍为 null 的老问题；`logErrorDetailed` / `buildDiagnosis` 补 `sourceFunction` / `submissionState` / `publishStage` 字段 |
| `tests/v8111-publish-*.test.cjs` | **新增 5 个文件、54 个测试**：stages / adapter / close / postcheck / preflight（mock Playwright 页面/响应夹具，见测试报告） |
| `docs-for-integration/lane-a-needs.md` | **新增**：总协调接线需求（唯一缺失的设置键 `postPublishDisplayCheckWaitMs`，已由 C1 路补齐，A 路不再加；无新 IPC；调度层核查两项） |
| 未改动 | `color-bg-publish.cjs`、`browser-queue.cjs`（1–50 并发 clamp 与单一 release 出口完好）；未碰 `main.cjs`、`preload.cjs`、`domain.cjs`、`store.cjs`、`scheduler.cjs`、任何 renderer 文件 |

A 路测试中调整的 3 处旧测试（总协调已接受，属规范取代旧行为，非掩盖失败）：
① `v802` 的 3 个“不跳首页、不重复打开小组”导航断言 → 改为新 P1-1
流程的前 3 次导航 `[首页, 专页, 小组]`（只断言前缀：`savePublishedResult`
先把任务标 `succeeded`、`completePublishedPost` 随即改回 `running` 做
postcheck，瞬时态有竞态，见“已知问题”）；② `v802` 的 V8.0.6/V8.0.9
recover 测试 → 在 `recoverLink` 前插入 `service.open(...)` 重开浏览器
（P0-5 关闭后的规定流程；仍验证“绝不重发”）；③
`v816-preflight-close` 的“待核查保留窗口”测试 → 改为 V8.1.11 行为：
已提交但链接未确认时保存诊断后**关闭**浏览器、无待核查窗口登记，
`closeReviewWindow` 返回 `no-review-window`（符合用户“保存诊断信息后
自动关闭浏览器”的要求）。

## C1 路改动（P1 任务管理 + 设置 + 小组人数数据层）

既有功能核对（先查后补，不重复造轮子）：P1-2 清理——`jobs:cleanup-by-status`
/ `deleteJobRows` 已覆盖 queued/canceled/failed/draft/armed/waiting_interval/
paused，`jobs:archive` 只归档 needs_review/awaiting_review/posted；缺的是
needs_review 无清理路径、`failed` 混着已提交失败、无 armed/paused/选中非运行
批量按钮——已补 `domain.cleanupJobsByStatus` + `classifyJobCleanup` +
`isPreSubmitFailure`（`failed && !submissionAttemptedAt`，与 A 路提交状态机
对齐）。P1-3 立即执行——`jobs:run-now` → `scheduler.startNow` 已是改计划不建
新任务、同专页首条立即执行、其余守间隔、submissionAttemptedAt 守卫；只补了
`start()` 拒绝文案区分 awaiting_manual（“请先在插件里发完并登记真实链接”）
与 needs_review。P1-5 间隔复核——从完整结束起算（intervalBaseAt >
finishedAt > published）通过；倒计时与调度器一致通过；阻塞原因具体通过；
**逾期不跳过间隔是缺失项，已修**（`nextAvailableSlot` 下限 = 上一条完整任务
结束 + 间隔）。

| 文件 | 改动 |
|---|---|
| `src/main/domain.cjs` | 新设置键与钳制/默认值（见下）、快捷排帖纯函数（`computeQuickStartTime` 等）、清理分类与 `cleanupJobsByStatus`、小组 memberCount 字段与 upsert 逻辑、`postPublishDisplayCheckWaitMs`（A 路补项，已按 lane-a-needs.md §2 规格补齐，不再由 A 路加） |
| `src/main/scheduler.cjs` | `start()` 拒绝原因文案区分；`nextAvailableSlot` 逾期顺延下限（上一条完整任务结束 + 间隔） |
| `src/main/member-count.cjs` / `src/renderer/member-count.mjs` | **新增**：`parseMemberCount` / `formatMemberCount` / `isKnownMemberCount` / `MEMBER_COUNT_UNKNOWN_LABEL='未知'`（主进程与渲染层共用一份逻辑）；解析 6,898 / 6.9k / 6,898 人 / 万 / M / 约前缀；空/非法/负数返回 null，绝不返回 0；`memberCountUpdatedAt` 仅人数变化时刷新 |
| `src/renderer/Settings.jsx` | 新时长输入与开关（含 `postPublishDisplayCheckWaitMs`“发布后展示检查时间上限”） |
| `src/renderer/Publishing.jsx` | 仅 ScheduleView（清理按钮）与 SchedulePostModal（快捷时间胶囊 + 默认延迟 + 间隔文案），LibraryView 未动 |
| `src/renderer/styles.css` | 仅追加 `/* v8111-c1 */` 块 |
| `tests/v8111-scheduler-*.test.cjs` | **新增 5 个文件、48 个测试**：cleanup 14 / runnow 8 / quicktime 8 / interval 8 / membercount 10，全部通过 |
| `docs-for-integration/lane-c1-needs.md` | **新增**：总协调接线需求（无新 IPC；与 A 路的提交状态机契约；与 C2 路的数据层契约；imports.cjs 接线指派） |

新增设置键（全部秒/分钟可改、用户可改）：`defaultScheduleDelayMs`
180000（3 分钟，0–86400000，默认排帖延迟）；`preflightHomeCheckWaitMs` /
`preflightPageCheckWaitMs` / `preflightGroupCheckWaitMs` 各 5000（0–60000）；
`autoCloseBrowserAfterDiagnostics` true；`postPublishDisplayCheckWaitMs`
15000（0–60000）。复用旧键：`preflightPageLoadWaitMs` /
`preflightContentWaitMs` / `preflightContentCheckWaitMs` /
`preflightManualPreviewMs` / `postPublishCheckWaitMs` /
`postPublishManualViewMs` / `autoCloseBrowserAfterPost`；maxBrowsers 1–50 未动。

P1-4 快捷排帖时间（按截图 3 设计稿，浅色 macOS 风格）：立即执行 /
3/5/10/15/20/30/45 分钟 / 1/2/3 小时 / 今天指定时间 / 明天指定时间 /
自定义；默认 3 分钟（新设置 `defaultScheduleDelayMs`，原硬编码 15 分钟已改）；
今天已过的时间顺延到明天并提示；“任务安排”文案按设计稿（第一条 3 分钟后
进入执行队列，后续同专页任务在上一条任务结束 3 分钟后启动）；默认延迟
（第一条什么时候开始）与同专页间隔（上一条完整结束等多久）相互独立，
文案里写明；每条任务显示倒计时、原计划时间、预计开始时间与等待原因。

清理安全不变量（C1）：无发布记录且已提交（`submissionAttemptedAt` 已写）
的任务行本身就是防重发标记——`classifyJobCleanup` 返回 skip，原因含
“回填真实链接”，行不删；只有已有发布记录（记录接管标记）或从未提交过的
任务行才可删；已删行的位置若已有发布记录，`createJobs` 仍会因记录命中而
抛错，不会重发；清理只删 `jobs` 行，绝不碰 `records` / `posts` / `pages` /
`groups` / 已确认的真实链接 / 采集结果。

C1 在测试中抓到的真 bug（已修）：导入时从链接推导小组 ID 只在
`prepareEntity` 里做会晚一步——upsert 查表用的还是原始空 ID，导致同一
小组重复建行甚至“重复编号”报错；现 `importEntities` 在查表前先用
`groupUpsertKey` 补齐 ID 再 upsert。

## C2 路改动（P2 小组管理与帖文库分类）

| 文件 | 改动 |
|---|---|
| `src/renderer/Management.jsx` | 小组管理卡片/列表切换（右上角，持久化走 `settings:save` 的 `groupsViewMode` + localStorage 兜底）；列表 11 列（头像、名称、ID、链接、总人数、所属专页、发布次数、最近发布时间、备注、状态、操作）；卡片模式也加人数与多选框；搜索、排序（人数双向、未知排最后）、多选与批量管理（全选当前列表、批量刷新头像、批量加入专页池、批量删除，按项拦截并计数报告） |
| `src/renderer/Forms.jsx` | 导入表头加“小组总人数”（表头一键复制沿用现有做法）；小组编辑器加“小组总人数”数字输入（空 = 未知），随 `entity:save` 提交 `memberCount`（数值 \| null）与 `memberCountUpdatedAt`（ISO 或 `''`） |
| `src/renderer/Publishing.jsx` | 仅 LibraryView：顶部五类切换 全部 / 图片 / 视频 / 纯文字 / 彩色背景帖文，各带计数（“待补缩略图”保留为第 6 项）；分类只用现有字段判定（publishMode / mediaMime / 有无媒体 / bgId），⑤ 带图仍属彩色背景、不属图片；图片清晰缩略图；视频卡片封面占位 + 播放图标 + 时长 + 文件大小 + 导入时间；“视频预览”开原生 `<video controls>` 弹窗（复用现有 Modal）；导入/发布/发布次数排序与日期范围筛选保留；切换分类是纯过滤，绝不碰记录 |
| `src/renderer/groups-library.mjs` | **新增**：纯函数 `sortRows` / `filterGroups` / `compareGroups` / `groupStats` / `formatMemberCount` / `classifyPostCategory` / `videoMetaForPost` 等；`memberCountValue` 只接受数值与纯数字字符串，不做文本格式解析（那是 C1 `parseMemberCount` 的职责） |
| `src/renderer/styles.css` | 仅追加 `/* v8111-c2 */` 块 |
| `tests/v8111-groups-library.test.cjs` | **新增 17 个测试**：集成后 17 通过、0 跳过（原 1 个跳过依赖 C1 的 `parseMemberCount`，C1 落地后已通过，见测试报告） |
| `docs-for-integration/lane-c2-needs.md` | **新增**：总协调接线需求（domain 字段契约、`groupsViewMode` 设置键、imports.cjs 模板与别名、SchedulePostModal patch 精确规格） |

已知缺失（C2 未编造）：视频时长无字段——媒体记录只有
`{id, file, name, mime, size, created}`，帖文行也没有时长；视频卡片与
视频预览里的时长一律显示“未知”，绝不编造；真实时长需主进程新增时长采集
（ffprobe / 浏览器解码），不在本次范围。视频 `<video>` 用
`mediaURL(mediaId)` 的 `muse://` 协议，Electron 内是否可用未验证。

## 总协调集成改动（本版）

| 文件 | 改动 |
|---|---|
| `src/main/main.cjs` | 新增 IPC `collect:test-single`（单条采集测试：先 Python，Python 不可用时回落 fetch 并写明回落，失败三项为 null 绝不为 0）与 `collect:env-check`（Python 环境检测，Windows 上 `python3` 不存在时改试 `python`）；其余不动 |
| `src/main/preload.cjs` | 白名单加 `'collect:test-single'`、`'collect:env-check'` |
| `src/main/browser.cjs` | `collectRecords` 接入 Python 批量采集：一次 spawn 跑完全部待采集链接（进程内最多 6 页并行），结果按链接查表；`mergePythonResult` 的 update 直接写库（source `python/collect`），keep 保留旧数据绝不写 0；400 匿名不可用跳过 fetch 直接转浏览器补采；Python 不可用时记 warn（明确回落原因）再走旧 fetch；fetch 回落日志附完整 diagnostics（`e.diagnostics`）；400 错误页面界面文案写“匿名不可用” |
| `src/main/python-collect.cjs` | 新增 `normalizePythonDiagnostics`：Python 脚本输出的 diagnostics 是蛇形键（`http_status` / `content_type` / `duration_ms`），渲染层与 fetch 路径只读驼峰键，Node 层归一化，不改脚本输出格式；`PYTHON_SCRIPT` 改为打包感知（`app.isPackaged` 时走 `process.resourcesPath`，开发态走源码树路径）；导出新增 `normalizePythonDiagnostics` |
| `src/main/imports.cjs` | 小组导入模板加“小组总人数”列（字段 `memberCount`，示例 `6898`）；`aliases.groups.memberCount`（小组总人数 / 总人数 / 小组人数 / 成员数 / memberCount / members）；导出新增 `aliases`；解析走 `domain.cjs` 的 `prepareEntity`（已含 `parseMemberCount`），“6,898”→ 6898、“6.9k”→ 6900、未知 → null |
| `src/main/domain.cjs` | `SETTINGS` 加 `'groupsViewMode'`，默认值 `'card'`，`saveSettings` 只认 `card` / `list`（非法值回落 card） |
| `src/renderer/Publishing.jsx` | SchedulePostModal 接 C2 §5 patch：小组列表按人数排序（默认人数从多到少，未知排最后）+ 排序选择器；每行显示“6,898 人｜已发布 2 次 · 可以发布”（未知显示“未知｜已发布 0 次 · 可以发布”）；`@page` 行保持原样；搜索框已支持按名称搜索，不用改 |
| `package.json` | electron-builder `files` 与 `asarUnpack` 各加 `scripts/collect/fb_public_collect.py`（Python 不能在 asar 内执行）；版本号 8.1.10 → 8.1.11 |
| `package-lock.json` | 版本号 8.1.10 → 8.1.11（两处） |
| `README.md` | 顶部加 V8.1.11 横幅，标题改为 V8.1.11 |
| `tests/v8111-integration.test.cjs` | **新增 8 个测试**：Python 诊断归一化、小组导入模板与别名、导入解析（6,898 / 6.9k / 未知 null / 同 ID 复用不重复）、`groupsViewMode` 保存与钳制、两个新 IPC 在 preload 与 main.cjs 中存在、打包配置含采集脚本、browser.cjs 已接 Python 批量采集、SchedulePostModal 人数显示 |

集成中发现并修复的回归（总协调）：`browser.cjs` 新增的三处
`logger?.warn(...)` 在测试替身 logger（只有 info/error/clean、没有
warn）上会抛 TypeError，导致 `browser-state.test.cjs` 的 V8.0.8 采集
错误测试失败（`task.results[0]` 为空）；已改用
`(logger?.warn || logger?.info)?.(...)` 兜底，旧代码同款写法在
`browser.cjs:1314` 已有。修复后全量 770 测 0 失败。

集成中的两处有意偏差（已告知用户侧文档，非静默改动）：
① C2 要求“导入时人数解析不出，在 errors 里记一行提示”——`commitImport`
遇到任何 errors 都会拒绝整批导入，一格写错会堵住全部行；故改为：解析不出
按未知（null）处理、不阻塞导入、不写成 0，界面显示“未知”。② B 路
`lane-b-needs.md` §3 建议 keep 时“记失败后转浏览器补采”——本版按此执行，
但 400 匿名不可用时跳过中间的 fetch 快速尝试（fetch 同样会 400），其余
失败原因仍先走 fetch 再转浏览器。

调度层复核结论（A 路 §5.1，已查实无需改动）：`failed` 任务释放专页任务锁
（`findPageIntervalBlocker` 只拦 `posted`）、可重排（`failed → armed/queued`
在状态机内，`start()` 可启动列表含 `failed`）。

## P1-1 发布前/后完整检查（流程与设置）

流程：打开浏览器 → 登录检查 → 首页检查 → 专页检查 → 目标小组检查 →
正式发布 → 获取链接 → 发布结果检查 → 专页及小组预览 → 关闭浏览器 →
任务结束。发布前分别检查 Facebook 首页（登录状态及页面正常）、当前发布
专页首页（专页身份、近期帖文及发布权限）、目标小组（小组规则、发布权限
及重复内容）、必要的帖文详情；发布后分别检查刚发布的实际帖文、正文及
原始图片是否正确、实际发布身份、目标小组中的发布显示、专页首页中的相关
发布记录、是否存在等待审核或其他异常。配置中心新增独立设置：发布前预览
时间、发布后预览时间、首页检查时间上限、专页检查时间上限、小组检查时间
上限、内容检查数量、人工预览时间；支持秒和分钟、用户可改。浏览器保持
可见（`headless:false` 未动），人工预览期间允许用户自行查看相关内容。
所有自动检查必须有实际检查目的及结果，不能仅靠计时、随机点击或虚假互动
模拟真人活动。检查逻辑在 `browser-preflight.cjs`（纯函数）与 `browser.cjs`
的 `runBrowserPreflight` / `runPostPublishDisplayChecks`；空信息流、未
渲染出创建入口等情况记警告而非硬失败（避免假停）。

## 日志强化（本版）

所有异常记录：软件版本、实际日期和时间、任务 ID、当前执行阶段、执行结果、
具体失败原因、源码文件、函数名称、原始异常堆栈、页面截图、是否真正提交
发布、是否取得真实链接、是否完成数据库写入、浏览器关闭结果。匿名采集额外
记录：采集模块名称、HTTP 状态码、响应内容类型、重定向情况、数据解析结果、
Python 进程退出状态、实际采集耗时。所有日志脱敏；禁止输出账号密码、Cookie、
内部令牌或 Google 授权密钥。**老问题已修**：`buildDiagnosis` / `sourceLine`
仍为 null——`logger.cjs` 新增 `sourceLocationFromStack`，从堆栈可靠解析
sourceFile/sourceLine/sourceFunction。

## 改动文件总表（本版全部）

生产代码：`src/main/browser.cjs`、`src/main/color-post-adapter.cjs`、
`src/main/browser-preflight.cjs`、`src/main/logger.cjs`、
`src/main/background-collect.cjs`、`src/main/python-collect.cjs`（新增）、
`src/main/domain.cjs`、`src/main/scheduler.cjs`、`src/main/member-count.cjs`
（新增）、`src/main/main.cjs`、`src/main/preload.cjs`、`src/main/imports.cjs`、
`src/renderer/Publishing.jsx`、`src/renderer/Management.jsx`、
`src/renderer/Forms.jsx`、`src/renderer/Settings.jsx`、
`src/renderer/Insights.jsx`、`src/renderer/groups-library.mjs`（新增）、
`src/renderer/member-count.mjs`（新增）、`src/renderer/styles.css`、
`scripts/collect/fb_public_collect.py`（新增）、`package.json`、
`package-lock.json`、`README.md`。
新增测试：`tests/v8111-publish-*.test.cjs`（5 个）、
`tests/v8111-collect-*.test.cjs`（4 个）、
`tests/v8111-scheduler-*.test.cjs`（5 个）、
`tests/v8111-groups-library.test.cjs`、
`tests/v8111-integration.test.cjs`。
集成文档：`docs-for-integration/lane-a-needs.md`、
`docs-for-integration/lane-b-needs.md`、
`docs-for-integration/lane-c1-needs.md`、
`docs-for-integration/lane-c2-needs.md`（均保留，供后续核对）。
未改动：`src/main/color-bg-publish.cjs`、`src/main/browser-queue.cjs`、
`src/main/store.cjs`、V8.1.10 树与 zip。

## 核心功能运行截图

本机无显示器、无真实 Facebook 账号，无法启动 Electron 界面截图。
**未提供任何截图，也未用占位图冒充。** 核心功能（发布流程、采集测试、
排帖页、小组列表、帖文库分类）需用户在 Windows 上实测并截图核对。

## 未验证项（全版合并）

- **真实浏览器端到端发布未验证**：本机无浏览器、无真实账号，无法验证
  真实发布流程、编辑器卡住修复、上传成功、发布后检查与浏览器关闭。
  全部发布逻辑测试均为 mock Playwright 页面/响应夹具（见测试报告），
  只能由用户在 Windows 上用已授权的测试任务验证。已提交过的历史任务
  绝不作为测试重复发布。
- **V8.1.10 的 `assessPostCheckAuthor` 修复与本次 postcheck 强化未验证**：
  日志里没有 V8.1.10 上的作者核查失败可供对照（见“作者误判纠正”一节），
  需真实发布验证。
- **真实在线采集未验证**：本机无真实 Facebook 访问；Python Chromium
  的真实页面读取（登录墙/400 之外的真实帖文页）、6 标签页并行、滚动后
  懒加载数据的读取，均需在 Windows 上用真实公开帖文链接验证。夹具测试
  用的都是本地保存的 HTML/JSON 样本，不代表在线成功。
- **Windows 上 Python 环境未验证**：`python`/`python3` 检测、Playwright
  Chromium 安装、asar 外脚本路径解析（`process.resourcesPath`），需在
  Windows 安装包上验证。安装包集成：`scripts/collect/fb_public_collect.py`
  已进 `files` + `asarUnpack`，但 electron-builder 打包本身未在本机跑过
  （Linux 上无法产出 Windows NSIS 安装包，用户需自行跑 `build_windows.bat`）。
- **界面点击未验证**：无显示器，Electron 界面未手动点过（排帖页清理按钮、
  立即执行、快捷时间胶囊、小组列表切换、帖文库分类、缩略图尺寸切换、
  采集测试按钮、环境检测显示、详情大图打开、视频播放均需 Windows 上点一遍）。
- **批量采集接线已接但未在线验证**：`collectRecords` 的 Python 批量预采
  已接线并通过代码级测试（集成测试 8 个），但真实批量采集流程（Python
  进程 + fetch 回落 + 账号浏览器补采三级）需 Windows 上跑通。
- **`collect:test-single` / `collect:env-check` IPC 已接但未在界面验证**：
  主进程 handler 与 preload 白名单已接线，代码级测试只核对了 handler 与
  白名单存在（文本断言），未在真实 Electron 进程里调过。
- **视频时长未知**：帖文库视频时长一律显示“未知”（无时长字段），视频
  `<video>` 的 `muse://` 协议在 Electron 内是否可用未验证。
- **Windows 安装包**：NSIS `.exe` 在 Linux 上做不出来是已知事实（已多次
  如实告知用户）；只核对了 `build_windows.bat` 存在，用户自行打包。

## 已知问题（本次未修，留待后续）

- **瞬时 `succeeded` 竞态**：`savePublishedResult` 先把任务标 `succeeded`，
  `completePublishedPost` 随即改回 `running` 做 postcheck；`waitForTask`
  可能在瞬时态返回。用 8.1.10 原树验证过：`v802` 17/17 在旧流程下通过
  正是因为旧流程在瞬时态前零导航。A 路的 `v802` 导航断言改为前缀断言
  正是为此。本次未改该时序（改动面大），只在测试层面规避。
- **C1/B 的“33 个失败与己无关”之争已解决**：C1 与 B 在并行开发时各自
  报全量 33–39 个浏览器流程测试失败，互相认为是对方引入；A 路在收尾时
  修复了 8 个旧测试失败（含上传轮询空转、扫描序列补齐、fixture 图片
  字节），集成后全量 770 测 0 失败。该争议不再成立，见测试报告。
- **导入人数解析失败不记 errors**：见“总协调集成改动”末尾的偏差说明
  （解析不出按未知处理，不阻塞整批导入）。
