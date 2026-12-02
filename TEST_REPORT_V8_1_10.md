# Muse Publish V8.1.10 测试报告

## 结论

- **单元与集成测试：608 个，604 通过，0 失败，4 跳过。** 含 V8.1.10 新增 74 个测试（模型 13、人工辅助 19、直接适配 24、postcheck 8、集成 8、v819 Hooks 扩展 2；另有 v818 旧用例 7 个改写、v817 状态机 1 个更新）。
- **构建：`npm run build:ui` 通过；`npm run check` 通过（锁定依赖、本地渲染资源、SQLite WASM、39 个 JavaScript 文件）；`npm run selftest` 通过（真实 SQLite 写入、关闭/重开、Unicode 路径、备份恢复）。**
- **直接适配（彩色背景主发布路径）与人工辅助均只到代码与单元测试层面。真实 Facebook 发布未验证**——无真实账号、不能登录发帖。两张真实截图明确写“未验证、需用户在 Windows 上用授权测试任务验证”，不声称彩色背景发布功能已经彻底完成。

## 用户 11 项验收（逐项）

| # | 验收项 | 结果 |
|---|---|---|
| 1 | 输入背景样式 ID 能正确匹配背景 | **通过（代码/单元）**：`matchBackgroundById` 精确匹配，已保存优先于目录，找不到返回 `null`、绝不返回其他样式；目录 1102 条 ID 唯一、无重复；输入框精确匹配无随机。**未验证**：其余 1101 张预览图未逐一打开确认与样式 ID 对应。 |
| 2 | 帖文文案与原始图片独立保存 | **通过**：`publishMode`/`bgStyleId`/`originalMediaId`/`originalDrive`/`legacyCompositeIgnored` 写入帖文库与任务快照；三部分独立，`assetComposite` 在彩色背景任务里永远为空；ID 全字符串（`bgId` 三处转字符串，校验 `^\d{5,30}$`）。 |
| 3 | 彩色背景帖文不再引用错误的拼接图片 | **通过**：门禁、生成、检查、界面、任务快照五层全部切断；历史拼接图打 `legacyComposite` 标记、界面红色警告、日志可见，文件保留不删不覆盖；`checkPostCompositeForScheduling` 只对模式 ⑦ 生效。**未验证**：历史拼接图在真实发帖流程里是否再也不出现，需 Windows 实测。 |
| 4 | 信息流预览正确 | **通过（代码/单元）**：`PostPreview` 信息流视图——专页头像＋名称、上方彩色背景＋逐字正文、下方完整原始图片；点图切到照片详情；标注“软件模拟预览 · 不是真实发布结果”。**未验证**：界面未手动点过；真实发布效果（背景＋正文＋原图的实际排版）需用户实测截图。 |
| 5 | 照片详情预览正确 | **通过（代码/单元）**：`PostPreview` 照片详情视图——左侧只显示原始图片，右侧专页名称＋独立正文；点击图片绝不出现拼接长图。**未验证**：同上，界面未手动点过，真实效果需用户实测截图。 |
| 6 | 中文及塞尔维亚语显示正常 | **通过（代码/单元）**：正文逐字保留（`createJobs` 照发、适配器逐字转发、预览原样渲染），单测锁定拉丁/西里尔/中文/Emoji；`selftest` 含 Unicode 路径。**未验证**：界面实际渲染未在 Windows 上看过。 |
| 7 | 发布记录正确回填 | **通过（代码/单元）**：直接适配读 `story.url`（＋story id）→ `validatePublishedLink` 格式校验 → `buildLinkBackfill` 写入任务与记录；网页路径原有核查与人工回填保留；防重发（`submissionAttemptedAt` 守卫）保留。**未验证**：真实 `story.url` 从未收到过，回填链路需用户实测。 |
| 8 | 发布后身份核查正确 | **通过（代码/单元）**：根因已查实——旧代码只看详情页第一篇文章；新 `assessPostCheckAuthor` 按表头链接定位刚发帖文，区分“确实不匹配”与“暂时读不到”（重试 3 次→`author-unreadable`）；11:06:13 诊断用例重建通过（旧路径判错、新路径判对、定位到第 2 篇文章）。**未验证**：重试/author-unreadable 改写未在真实浏览器端到端跑过。 |
| 9 | 软件不再出现 useRef 等未定义异常 | **通过**：Settings.jsx 补 `useRef` 与 `useCallback` 导入；全量 Hooks 扫描（所有 .jsx）＋本地模块导出名扫描回归测试通过；已验证该测试在 V8.1.9 树上失败、在 V8.1.10 树上通过；`durationToDisplay` 无残留。**未验证**：配置中心在 Windows 上打开仍需用户点一次确认。 |
| 10 | 原有普通图片、文字、视频及定时发布功能正常 | **通过**：全量 608 测试通过，含 V8.1.7 调度器、V8.1.8 倒计时/间隔/四阶段、V8.1.5 排序/日期选择、V8.1.4 浏览器队列等既有回归；模式 ⑦ 的拼接逻辑只改了调用门禁，渲染本身未动。**未验证**：真实发帖仍需用户在 Windows 上跑通一次。 |
| 11 | 软件重启后配置和数据保持完整 | **通过**：`selftest`（SQLite 写入、关闭/重开、备份恢复）通过；旧库读入即补新字段（不改状态、不编造时间）；`postContentKey` 去 publishMode 后重导复用旧行（V8.1.5 回归用例通过）。**未验证**：用户真实数据库的升级迁移未在 Windows 上跑过。 |

## 两张真实截图（用户要求）

- **未验证**：信息流（上方彩色背景正文＋下方原始图片）与照片详情（只显示原始图片、正文在右侧独立显示）的两张真实发布效果截图，本机做不出来（无真实账号、不能登录发帖）。需用户在 Windows 上用明确授权的测试任务完成并提供。
- 随附的 `PostPreview` 是软件模拟预览，已在界面标注“软件模拟预览 · 不是真实发布结果”，绝不能当作真实发布成功的证据。

## 新增测试明细

| 文件 | 数量 | 覆盖 |
|---|---|---|
| `tests/v8110-model.test.cjs` | 13 | 7 种模式推导与手动优先、bgId 字符串化、背景字段归一化、1102 条目录精确匹配、Google 表格导入归一化、历史拼接标记、任务快照、按模式门禁、旧库迁移 |
| `tests/v8110-colorbg-publish.test.cjs` | 19 | 能力评估（直接/人工）、任务结构（直接 armed/人工 awaiting_manual）、链接格式校验、防重发、回填、能力说明文案 |
| `tests/v8110-colorbg-adapter.test.cjs` | 24 | 顶部常量与插件一致性、三类响应解析（`for (;;);` 前缀剥离、首行＋全文双解析、errors 数组）、variables 逐字结构（含 8 个 relay 字段、附件去重、无图无 attachments）、令牌缓存（命中不发请求、1 小时边界过期、清除、失败不写缓存）、错误分类 7 分支（全 retryable:false）、日志脱敏（令牌值永不出现在日志串里）、输入校验、全流程（小组 2 图：取令牌→逐张传→发帖，调用顺序＋Origin 头断言）与失败链（三阶段各停一次、429 只发一次、无效输入/无会话零请求）、静态断言（无 fs、无浏览器启动、无插件网站、无扩展存储） |
| `tests/v8110-postcheck.test.cjs` | 8 | 11:06:13 诊断重建（旧路径判错、新路径判对、matchedVia=header-permalink、articleIndex=1）、确实不匹配、暂时读不到（含零篇文章）、actingId 丢失不被掩盖、`authorEvidenceOf`、13 项详情日志完整、bgId 无拼接＝正确模式 ⑤、模式 ⑦ 无拼接＝误用 |
| `tests/v8110-integration.test.cjs` | 8 | createJobs 分流（直接/人工/review 强制人工/非彩色背景）、能力检查分流、validateCompositeAsset 按模式、awaiting_manual 状态机与调度器不派发 |
| `tests/v819-settings-import.test.cjs` | 2 新增（共 4） | React Hooks 全量扫描：Settings useRef/useCallback 定向用例＋全文件扫描；在 V8.1.9 树上失败、在 V8.1.10 树上通过 |
| `tests/v818-composite.test.cjs` | 7 改写（共 12） | 旧模型用例改写到新模型（④⑤ 不引拼接图、⑦ 才验拼接图、开关只适用模式 ⑦、BG_NO_COMPOSITE 只在模式 ⑦ 出现） |
| `tests/v817-scheduler.test.cjs` | 1 更新 | 状态机转移表加 awaiting_manual |

## 回归范围

- 全量 608 测试一次通过（604 通过、0 失败、4 跳过；跳过为既有 4 项）。
- `npm run build:ui`、`npm run check`、`npm run selftest` 均通过。
- 集成时修掉两个真实回归：`createJobs` 里 `mode` 变量遮蔽（任务行 `mode` 被写成 `bg_text_image`）、`validateCompositeAsset` 对模式 ⑦ 无拼接图返回通过（已加显式拦截分支）；`postContentKey` 含 publishMode 导致重导重复建帖（已去掉，V8.1.5 用例锁定）。

## 未验证项

1. **真实 Facebook 发布**：直接适配的令牌获取、传图、发帖、链接回填、发布后核查、失败降级链，以及插件同时传背景与图片时背景是否保留，均需用户在 Windows 上用明确授权的测试任务验证。
2. **两张真实截图**：见上节，未验证。
3. **Windows 安装包**：NSIS .exe 在 Linux 上做不出来（已知事实，用户之前已接受自己跑 `build_windows.bat` 打包）；本版只核对 `build_windows.bat` 存在，不虚报安装包。
4. **界面点击验证**：无显示器，Electron 界面未手动点过（`PostPreview` 切换、`PostEditor` 模式联动、`CompositeEditor` 拦截后的“改为 ⑦”回流、排帖弹窗发布方式选择、任务详情人工辅助组件需 Windows 上点一遍）。
5. **真实 Chromium Canvas 渲染**：模式 ⑦ 的 `renderComposite` 未在 Electron/Windows 上测过。
6. **背景预览图**：只实测打开了 `248623902401250` 一张，其余 1101 张未逐一打开。
7. **发布后作者重试**：重试/author-unreadable 改写是纯函数单测覆盖，未在真实浏览器端到端跑过。
8. **配置中心打开**：useRef 修复后，配置中心在 Windows 上打开仍需用户点一次确认。
