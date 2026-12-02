# Muse Publish V8.1.11 测试报告

> 全版（总协调合并）。本机为 Linux、无显示器、无真实 Facebook 账号、
> 无真实在线采集：**以下全部测试均为代码级测试（单元测试 + mock
> Playwright 页面/响应夹具 + 本地 HTML/JSON 夹具），绝不冒充真实执行**。
> “代码/模拟测试通过”与“真实机器未验证”逐项分开写。
> 真实 Facebook 发布只用用户明确授权的测试帖文；已提交过的历史任务
> 绝不作为测试重复发布。

## 结论

- **全量 `npm test`：770 个测试，766 通过，0 失败，4 跳过**（2026-11-29
  集成后最终运行，约 26 秒；4 个跳过是 V8.1.10 已有的跳过项）。
- **新增测试 162 个，162 通过，0 失败，0 跳过**：A 路 54、B 路 35、
  C1 路 48、C2 路 17、总协调集成 8。
- **旧测试 608 个（V8.1.10 全量）全部通过**（604 通过 + 4 跳过）。
- **构建：`npm run build:ui` 通过；`npm run check` 通过；
  `npm run selftest` 通过**（真实 SQLite 写入、关闭/重开、Unicode 路径、
  备份恢复）。
- **回归争议已解决**：并行开发期间 B 路与 C1 路各自报全量 33–39 个浏览器
  流程测试失败，互相认为是对方引入；A 路收尾修复了 8 个旧测试失败
  （上传轮询空转、扫描序列补齐、fixture 图片字节改为真实 1×1 PNG），
  集成后全量 0 失败。C2 路报的 1 个 v812 失败（不完整三项被误写成登录墙）
  已由 B 路的分类器修复关闭，全量 0 失败可证。
- **集成中发现并修复的回归**：总协调接线时，`browser.cjs` 新增的三处
  `logger?.warn(...)` 在测试替身 logger（只有 info/error/clean、没有 warn）
  上抛 TypeError，导致 `browser-state.test.cjs` 的 V8.0.8 采集错误测试失败
  （`task.results[0]` 为空）；已改用 `(logger?.warn || logger?.info)?.(...)`
  兜底（旧代码同款写法在 `browser.cjs:1314` 已有），修复后全量 0 失败。

## 新增测试明细

| 文件 | 数量 | 通过 | 覆盖 |
|---|---|---|---|
| `tests/v8111-publish-stages.test.cjs`（A） | 11 | 11 | 9 阶段状态机、阶段超时（`withStageTimeout` / `StageTimeoutError`）、提交三态、阶段进出日志 |
| `tests/v8111-publish-adapter.test.cjs`（A） | 14 | 14 | 直接适配上传：文件校验（缺失/空/非图片头拒绝）、响应形态记录、传图无 photoID 回归（日志 12:22 任务 job_5f906f2c）、提交三态 `yes/no/unknown`、超时参数 |
| `tests/v8111-publish-close.test.cjs`（A） | 11 | 11 | 浏览器关闭决策（`shouldCloseBrowserAfterDiagnosis` / `deriveCloseResult`）、待核查保存诊断后关闭、草稿例外不关、关闭后锁释放 |
| `tests/v8111-publish-postcheck.test.cjs`（A） | 10 | 10 | postcheck 强化：canonical 不当作者证据、作者匹配回退只扫前 3 篇文章、作者不可读与不匹配区分、最多 3 次重试 |
| `tests/v8111-publish-preflight.test.cjs`（A） | 8 | 8 | 首页/专页/小组/发布后显示纯检查、逐项清单、时间钳制、空信息流记警告不硬失败 |
| `tests/v8111-collect-fetch400.test.cjs`（B） | 9 | 9 | URL 校验；HTTP 400 错误页面识别与拒绝解析；失败分类（`http-400-error-page`，匿名不可用）；重定向记录；`collectPostMetricsDetailed`；回归：不完整三项错误不被改写成登录墙 |
| `tests/v8111-collect-python.test.cjs`（B） | 10 | 10 | Node 接入层（mock 子进程）：双条成功流式回传 + 退出码记入 diagnostics；失败保留旧数据；真实 0 在失败时保留、成功时可写 0；Python 缺失/缺依赖明确报错；回落提示文案 |
| `tests/v8111-collect-python-cli.test.cjs`（B） | 9 | 9 | 真实 Python CLI（本地夹具，无在线访问）：三项提取 + 发布时间；K/M/万/亿解析与缺失不记 0；冲突候选拒绝猜测；发布时间不借用他帖（JSON-LD ID 归属校验）；单条超时；`--check-env`；缺依赖 exit 2；SIGTERM 优雅退出 |
| `tests/v8111-collect-insights.test.cjs`（B） | 7 | 7 | Insights.jsx 静态核对：无“点赞 / 反应”、口径说明在场；缩略图三档 80/120/160 + localStorage 持久化；11 列字段齐全；缩略图点击看完整原图/视频；测试按钮调 `collect:test-single`；排序键双向 + 未知排最后 |
| `tests/v8111-scheduler-cleanup.test.cjs`（C1） | 14 | 14 | 批量清理：needs_review 清理路径、提交前失败口径（`failed && !submissionAttemptedAt`）、已提交无记录的行是防重发标记（skip + “回填真实链接”）、只删 jobs 行、已删位置有记录时 `createJobs` 仍抛错 |
| `tests/v8111-scheduler-runnow.test.cjs`（C1） | 8 | 8 | 立即执行：改计划不建新任务、同专页首条立即执行其余守间隔、submissionAttemptedAt 守卫、needs_review/awaiting_manual 不可执行、拒绝文案区分 |
| `tests/v8111-scheduler-quicktime.test.cjs`（C1） | 8 | 8 | 快捷排帖时间：立即/3–45 分钟/1–3 小时/今天/明天/自定义、默认 3 分钟、今天已过顺延明天、默认延迟与间隔相互独立 |
| `tests/v8111-scheduler-interval.test.cjs`（C1） | 8 | 8 | 间隔从完整结束起算、逾期不跳过间隔（本次修复）、倒计时与调度器一致、阻塞原因具体、间隔已过/不同专页/间隔 0 不阻塞 |
| `tests/v8111-scheduler-membercount.test.cjs`（C1） | 10 | 10 | `parseMemberCount` 覆盖 6,898 / 6.9k / 万 / M / 约前缀；空/非法/负数返回 null 绝不为 0；0 是合法值；时间戳仅人数变化时刷新；ID 推导晚一步致重复建行的真 bug（已修） |
| `tests/v8111-groups-library.test.cjs`（C2） | 17 | 17 | 卡片/列表纯函数：人数双向排序（未知排最后）、搜索、多选、groupStats、分类判定（⑤ 带图仍属彩色背景）、视频时长无字段显示“未知”；**原 1 个跳过（依赖 C1 的 `parseMemberCount`）在 C1 落地后已通过** |
| `tests/v8111-integration.test.cjs`（总协调） | 8 | 8 | Python 诊断蛇形键归一化、小组导入模板与别名、导入解析（6,898 / 6.9k / 未知 null / 同 ID 复用不重复）、`groupsViewMode` 保存与钳制、两个新 IPC 在 preload 与 main.cjs 中存在、打包配置含采集脚本、browser.cjs 已接 Python 批量采集、SchedulePostModal 人数显示 |

## 逐项测试对照（任务书要求的至少覆盖项）

| 要求项 | 代码/模拟测试 | 真实机器 |
|---|---|---|
| 普通图文发布 | A 路 stages/close/postcheck（mock 编辑器流程：打开→填文→传图→提交→取链接→核查→关闭） | 未验证：需 Windows + 授权测试帖文 |
| 彩色背景图文发布能力验证 | A 路 adapter（上传参数与插件源码逐项核对、响应形态记录）+ v8110 旧测试 115 个全部通过 | 未验证：需 Windows + 授权测试帖文；feed 与照片详情两张真实效果截图仍待用户提供 |
| 图片上传失败后的任务状态 | A 路 adapter 回归（job_5f906f2c 传图无 photoID → `failed` + `not-submitted`，绝不写 `submitted-link-unconfirmed`） | 未验证：需真实失败场景复现 |
| 编辑器卡住超时 | A 路 stages（每阶段超时、`StageTimeoutError`、120 秒上传上限） | 未验证：需 Windows 上卡住场景 |
| 发布成功后的完整检查和浏览器关闭 | A 路 postcheck/close + preflight（mock 页面/响应） | 未验证：需 Windows 上完整流程 |
| 匿名采集单条 | B 路 python + fetch400（mock 子进程与本地夹具）+ 总协调集成（IPC 存在性文本断言） | 未验证：需 Windows 上真实公开帖文链接 |
| Python 模块独立运行 | B 路 python-cli（真实 Python CLI + 本地夹具：stdin/stdout 协议、三项提取、超时、SIGTERM、`--check-env`） | 未验证：需 Windows Python 环境 |
| HTTP 400 处理 | B 路 fetch400（日志同款 400 错误页面识别、拒绝解析、匿名不可用文案） | 未验证：需真实 400 帖文页 |
| 批量采集 | B 路 python（mock 批量流式回传）+ 总协调集成（browser.cjs 接线存在性与 Python 预采调用） | 未验证：需 Windows 上真实批量跑通（三级：Python → fetch → 账号浏览器补采） |
| 待核查批量清理 | C1 路 cleanup（14 个，含防重发标记 skip 与只删 jobs 行） | 未验证：需 Windows 上界面点一遍 |
| 定时转立即执行 | C1 路 runnow（7 个） | 未验证：需 Windows 上界面点一遍 |
| 3 分钟后自动派发 | C1 路 quicktime（默认 3 分钟）+ 旧调度器 tick 测试 | 未验证：需 Windows 上等 3 分钟看派发 |
| 同专页多任务间隔 | C1 路 interval（9 个，含逾期不跳过）+ 旧 v818/v817 间隔测试 | 未验证：需 Windows 上多任务实测 |
| 小组人数导入及排序 | C1 路 membercount（10 个）+ C2 路 groups-library（17 个）+ 总协调集成（导入端到端 fake store） | 未验证：需 Windows 上真实导入文件 |
| 图片与视频分类 | C2 路 groups-library（分类判定、计数、切换不改记录） | 未验证：需 Windows 上界面点一遍；视频真实播放未验证（`muse://` 协议） |
| 软件重启及数据保留 | 旧测试：V8.1.7 调度器重启恢复（armed 保持 armed、失败/暂停保持原样）+ `npm run selftest`（真实 SQLite 写入、关闭/重开、备份恢复）通过；本次未新增重启专项测试 | 未验证：需 Windows 上重启软件核对 |

## 旧测试调整（A 路 3 处规范取代，总协调已接受）

1. `v802` 的 3 个“不跳首页、不重复打开小组”导航断言 → 改为新 P1-1
   流程的前 3 次导航 `[首页, 专页, 小组]`（只断言前缀：`savePublishedResult`
   先把任务标 `succeeded`、`completePublishedPost` 随即改回 `running` 做
   postcheck，瞬时态有竞态，见升级文档“已知问题”）。
2. `v802` 的 V8.0.6/V8.0.9 recover 测试 → 在 `recoverLink` 前插入
   `service.open(...)` 重开浏览器（P0-5 关闭后的规定流程；仍验证“绝不重发”）。
3. `v816-preflight-close` 的“待核查保留窗口”测试 → 改为 V8.1.11 行为：
   已提交但链接未确认时保存诊断后**关闭**浏览器、无待核查窗口登记，
   `closeReviewWindow` 返回 `no-review-window`。

另：A 路修复过程中，`v817`（14→20）、`v814`、`v818`、`browser-state`
（各 7→13）、`v816-preflight-close`（14→20）的扫描序列补齐，`v802`/
`v811` 的上传探测按 `composerUploadProbe` 函数名分发，fixture 图片字节
改为真实 1×1 PNG（旧假字节 `'local test image'` 被新上传前嗅探正确拒绝）
——均为测试替身层面调整，生产代码未为测试弯曲（除一处有原则的生产侧修正：
`assessPageHomeCheck` / `assessGroupCheck` 的创建入口缺失，仅在已渲染出
文章时硬失败；零文章时记警告、由编辑器关卡决定，避免未加载完成时假停）。

## 未验证清单

- 真实浏览器端到端发布、真实在线采集、Windows Python 环境、全部界面
  点击、视频真实播放、批量采集三级跑通、3 分钟自动派发实测、重启后数据
  核对：均未验证，见升级文档“未验证项（全版合并）”。
- 核心功能运行截图：未提供（本机无显示器），未用占位图冒充。
- Windows 安装包：NSIS `.exe` 在 Linux 上做不出来；只核对了
  `build_windows.bat` 存在。

## 各路原始报告

- B 路：`TEST_REPORT_V8_1_11_LANE_B.md`（35 个新测试；全量 34–39 失败为
  并行开发时的旧状态，已由 A 路修复与集成后全量 0 失败取代）。
- A/C1/C2 路：无单独报告文件，测试数与结论见上表（各路最终汇报在总协调
  处归档）。
