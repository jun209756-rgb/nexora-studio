# Muse Publish V8.1.12 测试报告

## 总览

- 版本：V8.1.12（`package.json` 与 `package-lock.json` 均为 8.1.12）
- 全量 `npm test`：**795 个，791 通过，0 失败，4 跳过**（4 个跳过是 V8.1.10 已有项；全程约 7 分钟——`v802-publishing.test.cjs` 因 A 路真实时间轮询变慢，见 §5）
- `npm run build:ui`：通过（界面已打包到 `dist/renderer`）
- `npm run check`：通过（锁定依赖、本地渲染资源、SQLite WASM 与 40 个 JavaScript 文件；8.1.11 是 41 个，少 1 个是删掉的 `python-collect.cjs`）
- `npm run selftest`：通过（真实 SQLite 写入、关闭/重开、Unicode 路径、备份恢复）
- 测试方法：全部为代码测试（单元测试 + mock 浏览器/假页面夹具 + 静态源码断言）。**没有真实 Facebook 发布、没有真实 Gemini 调用、没有真实在线采集**——报告中逐项标明“代码/模拟测试通过”与“真实机器未验证”，绝不拿模拟冒充真实。

## 一、新增测试（52 项，全部通过）

### A 路：发布前检查误拦 + 人工预览（29 项）

`tests/v812a-preflight-entry.test.cjs`（19 项）+ `tests/v812a-manual-browse.test.cjs`（10 项），`node --test tests/v812a-*.test.cjs`：**29 通过，0 失败**。

- 入口文案各语言（含带专页名的占位符后缀）/`scanCreateEntry` 与 `CREATE_ENTRY_TEXT` 同文。
- 假页面夹具：button 命中、两个同名 button 并存不漏、div[role=button]、textbox 占位符命中（`job_57196aee` 的疑似布局）、三种角色全无、仅 aria-label 命中、不可见元素不算。
- `pollCreateEntry`：入口晚出现仍查到（第 3 次探到，`waitedMs 400`）、一直没有触上限即停、入口一开始就在只探一次、探测不支持时只探一次。
- `assessPageHomeCheck` / `assessGroupCheck`：无入口但编辑器可打开 → 放行 + 警告 `entry-unconfirmed-editor-verified`；入口 + 编辑器双无 → 硬拦且报错含 URL/入口/等待时长/实测结果；旧口径兼容；待审核/重复优先于实测放行。
- 彩色背景分支断言（源码顺序：`runBrowserPreflight` 调用点 < 发前预览 < 适配分支 < 共用尾巴里的发后查看；能力检查通过 + 无拼接图不拦）。
- 发前预览按顺序打开小组 → 专页（URL 序列断言，时长两站平分）；发后查看同样，专页任务只有一站；时长 0 跳过且 `goto` 零次调用；提前结束只停第一站；取消信号；单站导航失败不中断下一站；真实计时器下 `finish-preview` 提前结束等待、`runManualBrowse` + 真实 waiter 在第一站提前结束、无等待时 `finish` 返回 `no-manual-wait`。

### B 路：采集改账号浏览器（11 项）

`tests/v812b-collect-browser.test.cjs`，**11 通过，0 失败**（mock context/page，无真实登录/采集/发帖）。

- grep 式断言：`src` + `tests` + `package.json` 里已无 `python-collect`、`fb_public_collect`、`collectPostMetrics`、`collect:env-check`、`checkPythonEnv`、`collectViaPython` 等引用；两个已删文件不存在；`extractPartialMetrics` 仍在且仍被 `browser.cjs` 引用。
- 未选账号：`service.collect('', …)` 抛“请先选择用于采集的 Facebook 账号。”；`collectSingle('', …)` 抛账号不存在。
- 浏览器关闭时自动重开：第一次打开帖文抛已关闭错误 → 自动重开后任务成功、三项写入、只多一次启动（复现 `task_45f6811b` 现场）。
- 反复打不开：记失败、任务继续下一条、不写 0、不写新历史。
- 匹配不到目标帖文 / 部分可读 / 登录失败（`needs_user`）：旧数据原样保留。
- 单条测试：走账号浏览器、返回同样字段、`module: 'browser/collect'`、不写库；无效链接返回失败不抛错。
- `currentUrl`：结构化错误里是真实 URL 字符串，日志里不再有 `[object Object]`。
- `backgroundCollect`：新库默认无此键；旧存量值加载与保存均不报错。

相关旧测试子集（B 路）：`v812b-collect-browser` + `v812-imports-collect-ui` + `v8111-collect-insights` + `v8111-integration` + `browser-state` + `preload-whitelist` + `v815-main` + `core`：**104/104 通过**。

### C 路：Gemini 多 Key（12 项）

`tests/v812c-gemini-keys.test.cjs`，**12/12 通过**（mock fetch 注入，绝无真实 Gemini 调用；只用 `test-key-aaa1/bbb2/ccc3` 等假 Key）。

- 多 Key 轮换（403 未启用 → 429 → 成功）；全部失败汇总（末 4 位 + 原因 + 启用链接，`keyStatuses` 结构一致）。
- 旧单字符串迁移不丢失（`validatePayload` 与真实 Vault 重启后仍在）；401 标记并顺延；健康记录持久化后重启零次网络请求。
- `fetchSafe` 的 `bodyText` 含完整启用链接而 `message` 仍截断；模型列表轮询；500 不轮换不标记。
- `saveKeys` 追加/单删/clear/clearHealth；`status()` 无完整 Key；配额过期后重试且成功后自愈；`classifyGeminiError` 不只看状态码。

相关旧测试（C 路）：`services`、`v816-auth-backup`、`v726-multi-identity`、`preload-whitelist`：**39/39 通过**；`npm run build:ui` 通过。

## 二、相关旧测试回归

- A 路相关旧测试：`v8111-publish-preflight`、`v8110-postcheck`、`v8111-publish-postcheck`、`v8111-publish-stages`、`v816-preflight-close`、`browser-selectors`、`v8111-publish-adapter`、`v8110-colorbg-adapter`、`v8110-colorbg-publish`（120 项全过）及 `v818-interval-phases`（人工等待/finish-preview/完整发布流程，20 项全过）。
- 集成后抽查：`v8111-integration` + 四个新测试文件共 **59/59 通过**（含修好的版本号断言）。
- `tests/backups.test.cjs`：**14/14 通过**（集成修复后；见 §4）。

## 三、逐项验收（对应用户 15 项 brief 的 V8.1.12 部分与本次三点新要求）

| 要求 | 代码/模拟测试 | 真实机器验证 |
|---|---|---|
| A. page-home 误拦修复：无入口但编辑器可打开 → 放行 | 通过（v812a 19 项，含 `job_57196aee` 布局夹具） | 未验证：真机专页首页入口的真实形态（三种形态 + 编辑器兜底已覆盖，但只能以真机为准） |
| A. 入口真的不存在且编辑器也打不开 → 硬拦，报错含 URL/入口/等待时长 | 通过 | 未验证 |
| A. 彩色背景任务走同一修好的 preflight | 通过（源码顺序断言） | 未验证：真实彩色背景发布 |
| 预览：发前按顺序打开小组→专页，时长平分，0 跳过，提前结束 | 通过（v812a 10 项，URL 序列断言） | 未验证：真机浏览效果 |
| 预览：发后同样打开小组→专页 | 通过 | 未验证 |
| B. 后台采集入口已删除（无 Python/fetch 匿名路径引用） | 通过（grep 式断言 + 文件不存在断言） | 未验证：Windows 打包后确认无残留（`build.files`/`asarUnpack` 已去条目，代码断言通过） |
| B. 账号浏览器关闭时采集自动重开 | 通过（复现 `task_45f6811b` 现场的 mock 测试） | 未验证：真实账号浏览器采集 |
| B. 未选账号明确提示；失败保留旧数据不写 0 | 通过 | 未验证 |
| B. 单条测试走账号浏览器、不写库 | 通过；**发布时间返回空**（DOM 扫描无可靠提取，不编造） | 未验证 |
| C. 多 Key 轮换（第一把 403 未启用、第二把 429、第三把成功） | 通过（mock fetch） | 未验证：真实 Gemini 调用 |
| C. 全部失败时汇总每把状态（末 4 位 + 原因 + 启用链接） | 通过 | 未验证 |
| C. 旧单字符串 Key 迁移不丢失；健康记录持久化 | 通过（含真实 Vault 重启验证） | 未验证：用户真实 Key 的迁移（首次启动即自动迁移，无需操作） |
| C. 日志/报错里无完整 Key | 通过（断言输出不含完整 Key 字符串） | — |
| 旧 `recoverOpenedLink` 3 条旧记录 | 确认是 `pasted-text-9` 已有的旧记录，不当新问题修 | — |

## 四、集成时发现并修复的问题

1. **`tests/v8111-integration.test.cjs:65` 版本号断言**：B 路写死 `assert.equal(pkg.version, '8.1.11', 'B 路不改版本号')`；总协调改版本号为 8.1.12 后该断言失败。已改成 `'8.1.12'`（总协调已改版本号）。第一次全量跑的唯一失败就是这一条，改后单独验证通过。
2. **`tests/backups.test.cjs` 4 处 `keys.gemini` 断言**：按旧字符串格式写，随 C 路格式变更改成数组断言。另发现该文件的假 vault `replaceAll` 不走 `validatePayload`（与真实 Vault 行为不一致），已改为走真实 `validatePayload` 归一化；并给 V6 夹具的服务账号对象补上 `private_key`（真实服务账号 JSON 本来就有；旧夹具缺了它，真实 Vault 本来就会拒收）。修后 14/14 通过。
3. **`npm run check` 曾失败**：`package-lock.json` 与 `package.json` 版本不一致（只改了 `package.json`）。已同步 `package-lock.json` 两处版本号为 8.1.12，`check` 通过。

## 五、已知问题与未验证项

1. **全量测试耗时变长**：A 路的 `pollCreateEntry` 用真实时间轮询，`v802-publishing.test.cjs` 在全量跑里每条约 30 秒（8.1.11 树上同一文件 17/17、8.4 秒）；单独跑 100 秒以上会被判定超时，实际不是挂起。功能不受影响，只是测试变慢；如需提速可后续把轮询等待改成可注入的假时钟。
2. **单条采集测试的发布时间为空**：账号浏览器 DOM 扫描无可靠发布时间提取，返回 `postTime: ''` / `timeSource: '未取到'`，不编造。如产品上需要该字段，需另立任务。
3. **真实机器未验证**（全部是真实机器项）：真实浏览器端到端发布、真实在线采集、Windows 上的 Gemini 真实调用、全部界面点击、发前/发后预览在真机上的浏览效果、视频真实播放、3 分钟自动派发实测、重启后数据核对、核心功能截图（未提供，未用占位图冒充）、Windows 安装包。
4. **插件解包未重做**：本机无 `7z`/`7za`/`bsdtar` 且无 `py7zr`，`/tmp/ext-plugin` 未能重新解包；彩色背景衔接改走代码路径核对（`color-post-adapter.cjs` 未改一行，头注释已有插件 2.0.2 核对记录）。
