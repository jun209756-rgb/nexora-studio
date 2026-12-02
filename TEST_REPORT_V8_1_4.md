# Muse Publish V8.1.4 测试报告

日期：2026-11-29（UTC+2）。版本：8.1.4（`package.json` 为 8.1.4，构建产物版本徽标已验证为 8.1.4）。

## 总结果

| 检查 | 结果 |
|---|---|
| 全套单元测试 `npm test` | **310 个，306 通过、0 失败、4 跳过**（最后一次全跑，2026-11-29 23:00 前后，含总协调补修后） |
| 新增 v814 测试 | 66 个，全部通过（zoom 20 + link-verify 10 + queue 12 + page-binding 7 + sort-log 17） |
| `npm run build:ui` | 通过（React 界面已打包到 `dist/renderer`，版本徽标 8.1.4） |
| `npm run check` | 通过（锁定依赖、本地渲染资源、SQLite WASM、35 个 JS 文件） |
| `npm run selftest` | 通过（真实 SQLite 写、关闭/重开、Unicode 路径、备份恢复） |
| Electron 渲染冒烟 | 未通过——本机无显示器，启动报 `Missing X server or $DISPLAY`（见“未验证”） |

## 逐项验收（对照用户 13 项）

| # | 任务 | 状态 | 证据 |
|---|---|---|---|
| 1 | macOS 风格 | 通过（代码+单元测试） | `styles.css` 覆盖层；色板 token 测试在 `v814-zoom.test.cjs` 内；真机界面未验证 |
| 2 | 帖文库/排帖左右双栏 | 通过（代码+构建） | `SchedulePostModal` 双栏；`build:ui` 通过；真机界面未验证 |
| 3 | 导航交换（帖文库上、专页排帖下） | 通过（代码+接线测试） | `App.jsx` 的 `groups` 数组顺序已换；导航顺序测试在 `v814-zoom.test.cjs` 内 |
| 4 | 全软件缩放 | 通过（单元测试） | `v814-zoom.test.cjs` 20/20：范围钳制、步进取整、非法值回退、持久化字段、旧 `uiScale` 迁移；Ctrl+滚轮/快捷键真机手感未验证 |
| 5 | 发帖后取链接核心故障 | 通过（单元测试） | `v814-link-verify.test.cjs` 10/10：像素一级/二级/拒绝、详情页四种作者别名、基线近期过滤、基线合并去重、recheck 流转与不重发；真实发帖未验证 |
| 6 | 浏览器并发数量（真正队列） | 通过（单元测试） | `v814-queue.test.cjs` 12/12：超量排队、同账号互斥、队首阻塞跳过、释放后自动跑下一条、状态计数、钳制；真实多浏览器并发未验证 |
| 7 | 专页头像可视化选择 + 绑定 bug | 通过（单元测试） | `v814-page-binding.test.cjs` 7/7：多账号全列出、真未绑定返回空、数字/字符串 ID 匹配、悬空引用丢弃、位置状态；根因见升级文档 §7；真机头像渲染未验证 |
| 8 | 发布后自动关闭浏览器 | 通过（单元测试，fake 浏览器） | 队列测试内含：发布成功默认关浏览器、`autoClose=false` 时保留；真实浏览器关闭未验证 |
| 9 | 取消发帖弹窗干扰 | 通过（审计） | 全仓 grep：`window.alert` 0 处；`window.confirm` 5 处均为删除/不可逆操作前确认，保留；`dialog.showMessageBox` 3 处中 1 处普通提示已改为非阻塞，2 处致命错误保留 |
| 10 | 排序 | 通过（单元测试） | `v814-sort-log.test.cjs` 17/17（含数值排序、日期排序、缺失值兜底、脱敏、头像警告去重）；真机点击重排未验证 |
| 11 | 日志强化 | 通过（单元测试） | 同上；`logErrorDetailed` 字段清单见升级文档 §11；Authorization 脱敏真漏洞已修并测试覆盖 |
| 12 | 保留原有功能与数据 | 通过 | 数据库结构未变，state version 仍为 8；全套测试 0 失败；`check` 与 `selftest` 通过 |
| 13 | 测试验收与打包 | 部分通过 | 源码 zip 已打包并解压验证（见下）；Windows 安装包未在本机生成 |

## 新增测试文件（66 个，全部通过）

- `tests/v814-zoom.test.cjs`：20 个——缩放范围钳制、步进取整、非法值回退 100%、持久化字段、`uiScale` 迁移折算（含双值并存时 `zoomFactor` 优先、旧备份导入迁移）、主进程/preload/渲染端接线、导航顺序、样式色板 token。
- `tests/v814-link-verify.test.cjs`：10 个——日志 WebP 数值过一级、meanDiff 9 为二级、meanDiff 11/73 仍拒绝、详情页四种作者别名、基线近期过滤（2 旧帖排除、作者匹配的旧帖保留）、基线合并去重、domain recheck 流转与拒绝未提交任务、浏览器 `recheckLink` 只建 `recheck-link` 任务且 `prepare` 调用数为 0、失败后回 `needs_review` 且无记录产生。
- `tests/v814-queue.test.cjs`：12 个——纯队列 6 个（max=1 超量排队、同账号互斥、队首阻塞跳过不死锁、释放后自动跑下一条、状态计数、钳制 1–10）；设置 2 个（默认值 maxBrowsers=2、autoClose=true；保存时钳制与开关）；服务级 4 个（max=1 等待+释放自动跑、同账号串行/不同账号并发、发布成功默认关浏览器、autoClose=false 时保留浏览器）。
- `tests/v814-page-binding.test.cjs`：7 个——多账号全列出且保序、真未绑定返回空、数字 vs 字符串 ID 匹配、悬空引用丢弃去重、反向推导、当前身份只认 `currentIdentity` 含 actingId、位置状态（已发布>排帖中>空闲、已取消不占位）。
- `tests/v814-sort-log.test.cjs`：17 个——数值排序（点赞 1000 > 900 字符串比较会错的 case）、日期排序、缺失值兜底、日志脱敏（password/token/cookie/appToken/Authorization 被遮盖、正常文本保留）、头像警告去重（同一原因多次调用只记一条汇总）。

## 修复过的失败（收尾期间）

- 全套测试曾出现 2 个失败（`tests/browser-state.test.cjs`：`reliably captured new permalink…` 与 `visible publishing task…`，状态 `needs_user` 而非 `succeeded`）。根因：第 5 项把发布前基线改成 3 次扫描后，旧测试的 2 条 canned 扫描在基线阶段就把新帖“见过”，导致 `already-present-before-submit`。修复：两处测试的扫描补成 3 条空扫描 + 新帖扫描。修复后 `browser-state.test.cjs` 22/22 通过，全套 306 通过、0 失败、4 跳过。
- 4 个跳过为既有跳过（与本次改动无关）。

## 打包验证

- 源码 zip：`~/workspace/muse-publish/Muse_Publish_V8_1_4_Fixed_Source.zip`（约 1.0 MB；文件嵌在 `MusePublish-Source-8.1.4/` 下，排除 `node_modules/` 与 `dist/`；zip 内 181 条含目录）。
- `SOURCE_SHA256SUMS.txt` 已重新生成（格式：`<sha256>` + 两个空格 + 相对路径，无 `./` 前缀）。
- 解压验证（`/tmp/verify814` 解压后核对）：`package.json` 为 8.1.4，**171 个 sha256 全部通过**（0 不匹配），树内共 172 个文件（171 + sums 文件本身）；`UPGRADE_V8_1_3_TO_V8_1_4.md`、`TEST_REPORT_V8_1_4.md`、`build_windows.bat` 均在包内。

## 未验证清单（必须如实写，不用模拟测试代替）

1. **真实 Facebook 发帖未验证**：未登录、未发帖。像素二级确认、详情页作者别名、基线加载、重新核查链接的端到端效果，需用户在 Windows + 真实账号上用指定测试任务验证，避免重复发布。
2. **Windows 安装包未在本机生成**：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包。`build_windows.bat` 已核对存在，需用户在 Windows 上运行生成安装器并检查安装、启动及旧数据兼容性。
3. **Electron 界面人工检查未完成**：本机无显示器、无 Chrome/Edge；Electron 启动报 `Missing X server or $DISPLAY`。macOS 风格、双栏排帖、缩放手感（尤其 Ctrl+滚轮与 Ctrl+0、175% 下宽弹窗与小窗是否溢出）、排序下拉框实际点击重排、头像渲染、“核对身份”按钮真实行为，均只由构建+单元测试覆盖。
4. **头像“约 30 次刷屏”的精确触发链路本地无法复现**（无真实数据），按三层修（源头 `no_avatar` + UI 单条 warn + logger 连续相同条目去重），真机上需再看一次。
5. **真实浏览器并发未验证**：队列、互斥、自动关闭只在 fake context + 单元测试层面验证过，未在 Windows 真实 Chrome/Edge、多账号、多窗口下实测。
6. **任务中心队列摘要**：后端 `queue:status` 已接，任务中心弹窗已加显示行，但未在真实软件里看过。
7. `ScheduleView`（专页排帖）未加排序控件——任务只要求帖文库与发布记录/采集页，它仍是原有发布时间数值降序。
8. “重新核查链接”的 `confirmed` 状态映射：实现为 `rechecking → posted`，未新增 `confirmed` 任务状态（见升级文档 §5.4）。
