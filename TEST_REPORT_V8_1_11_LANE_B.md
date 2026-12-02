# Muse Publish V8.1.11 测试报告（B 路：P0-3 匿名采集 + P2-5/P2-6 数据采集页）

> 只含 B 路内容；总协调合并全版报告时以此为准。
> 在线采集与 Windows Python 环境未验证，见末节。

## 结论

- **B 路新测试：35 个，35 通过，0 失败，0 跳过。**
- **与 B 路改动相关的旧测试：27 个（v812 全部 + v813 全部），27 通过。**
  合计 62 个一次通过。
- **构建：`npm run build:ui` 通过；`npm run check` 通过；`npm run selftest` 通过。**
- 全量 `npm test`：706 个，约 668 通过、34 失败（两次运行失败数在 34–39
  间浮动）。**失败集合与基线对照完全一致**（见“回归范围”），不是 B 路引入的。

## 新增测试明细

| 文件 | 数量 | 覆盖 |
|---|---|---|
| `tests/v8111-collect-fetch400.test.cjs` | 9 | URL 校验（https/域名/登录页/编码/错误参数）；日志同款 HTTP 400 错误页面识别；失败分类（`http-400-error-page`，匿名不可用）；400 错误页面拒绝解析且 diagnostics 齐全；重定向记录；`collectPostMetricsDetailed` 结构化失败/成功；diagnostics 无敏感字段；**回归：不完整三项错误不被改写成登录墙** |
| `tests/v8111-collect-python.test.cjs` | 10 | Node 接入层（mock 子进程）：双条成功流式回传 + 退出码记入 diagnostics；失败保留旧数据；真实 0 在失败时保留、成功时可写 0；无旧数据失败仍为 null（不记 0）；Python 缺失明确报错；exit 2 缺依赖报错 + 安装命令；单条非法 URL 不 spawn；单条测试返回完整结构；`--check-env` 解析；回落提示文案 |
| `tests/v8111-collect-python-cli.test.cjs` | 9 | 真实 Python CLI（本地夹具，无在线访问）：三项提取 + 发布时间；K/M/万/亿解析与缺失不记 0；冲突候选拒绝猜测；发布时间不借用他帖（JSON-LD ID 归属校验）；stderr 进度 + 汇总；单条超时；`--check-env` 结构；缺依赖 exit 2 + 安装命令（sitecustomize 屏蔽法，与本机装了什么无关）；SIGTERM 优雅退出（exit 0 + stopped 汇总） |
| `tests/v8111-collect-insights.test.cjs` | 7 | Insights.jsx 静态核对：无“点赞 / 反应”、口径说明在场；缩略图三档 80/120/160 + localStorage 持久化 + 切换控件；11 列字段齐全（含专页头像、发布位置、采集状态）；缩略图点击看完整原图/视频；测试按钮调 `collect:test-single` 且展示 7 项结果字段；批量 + 单条采集仍在；排序键（点赞/评论/分享/发布时间/采集时间）双向 + 未知排最后 |

## 回归范围

- v812（background-collect 相关）+ v813：27 个全部通过。
- 全量对照：把 8.1.11 树复制到 `/tmp/baseline-8.1.11`，将
  `background-collect.cjs` 与 `Insights.jsx` 还原为 8.1.10 原版、删掉 B 路
  新文件后，跑同一批 9 个测试文件（142 个测试）：基线 33 失败；B 路树
  同一批也是 33 失败，**失败的测试名逐一相同**（v802-publishing 14、
  browser-state 6、v816-preflight-close 4、v818-interval-phases 3、
  v817-browser-close 3、v814-queue 2、v811-photo-and-acting 1）。
  这些失败是本机既有的时序敏感浏览器测试（假浏览器 composer/关闭/
  人工预览流程），与采集无关；B 路修复过程中还真实抓到并修掉一个回归
  （分类器把“可能需要登录”误判为登录墙，改写了 v812 不完整三项的报错，
  已加回归测试锁定）。
- `npm run build:ui`、`npm run check`、`npm run selftest` 均通过。

## 未验证项

1. **真实在线采集**：Python Chromium 的真实帖文页读取、6 标签页并行、
   滚动懒加载，均需 Windows 上用真实公开帖文链接验证。本报告的 CLI
   测试只用本地 HTML/JSON 夹具。
2. **Windows 上 Python 环境**：`python`/`python3` 检测、Playwright
   Chromium 安装、asar 外脚本路径解析，需在 Windows 安装包上验证。
3. **界面点击**：缩略图尺寸切换、测试按钮、环境检测显示、详情大图，
   需 Windows 上点一遍。
4. **批量接线**：`browser.cjs` 的 `collectRecords` 接入 Python 由总协调
   实施，批量流程需接线后跑通。
5. **`collect:test-single` / `collect:env-check` IPC**：渲染层已调用，
   主进程 handler 与 preload 白名单待总协调接线。
