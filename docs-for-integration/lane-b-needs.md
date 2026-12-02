# Lane B → 总协调接线需求（V8.1.11）

B 路只改了以下文件，绝不碰别的路的文件：
`src/main/background-collect.cjs`、`scripts/collect/fb_public_collect.py`（新）、
`src/main/python-collect.cjs`（新）、`src/renderer/Insights.jsx`、
新测试 `tests/v8111-collect-*.test.cjs`。

以下接线工作 B 路无权改文件（`src/main/main.cjs`、`preload.cjs`、`browser.cjs`
归总协调），请总协调按本文件实施。B 路已把全部纯函数与协议准备好，
接线处只需调用，不需重写逻辑。

## 1. 新 IPC：`collect:test-single`（单条采集测试按钮用）

- 渲染层已就绪：`src/renderer/Insights.jsx` 的 `RecordsView` 里，
  `perform('collect:test-single', {url})`，结果存在本地 `testResult` 并展示
  模块名、HTTP 状态码、响应内容类型、重定向、数据解析结果、Python 进程
  退出状态、实际采集耗时、三项数值或明确失败原因。
- 主进程 handler（`src/main/main.cjs` 的 service switch，加一个 case）：
  ```js
  case 'collect:test-single': {
    const {collectSingleViaPython} = require('./python-collect.cjs');
    const {collectPostMetricsDetailed} = require('./background-collect.cjs');
    const url = String(p.url || '').trim();
    // 1) 优先 Python 真实 Chromium
    const py = await collectSingleViaPython(url, {timeoutMs: 60000});
    if (py.status === 'ok' || !/python-missing|python-deps-missing|python-startup-failed/.test(py.diagnostics?.errorKind || '')) {
      return py; // 成功，或 Python 跑起来了但该帖读不到（失败原因在 py.error 里）
    }
    // 2) Python 不可用：回落到 fetch 快速尝试，但必须在返回里写明回落
    const fb = await collectPostMetricsDetailed(url, {});
    return {
      url, finalUrl: fb.data?.diagnostics?.finalUrl || '',
      likes: fb.data?.likes ?? null, comments: fb.data?.comments ?? null,
      shares: fb.data?.shares ?? null,
      postTime: fb.data?.postTime || '', timeSource: fb.data?.timeSource || '未取到',
      source: fb.data?.source || '', kind: fb.data?.type || '',
      matchedId: !!fb.data?.matchedId,
      status: fb.ok ? 'ok' : 'failed',
      error: fb.ok ? '' : fb.error,
      fallbackUsed: true,
      fallbackReason: py.error || 'Python 匿名采集不可用',
      diagnostics: {...(fb.diagnostics || {}), module: 'fetch/collect',
        pythonExitCode: py.diagnostics?.pythonExitCode ?? null},
    };
  }
  ```
- 返回结构（两种路径统一）：`{url, finalUrl, likes, comments, shares,
  postTime, timeSource, source, kind, matchedId, status, error,
  fallbackUsed?, fallbackReason?, diagnostics: {module, httpStatus,
  contentType, requestedUrl, finalUrl, redirected, durationMs,
  pythonExitCode, errorKind?}}`。失败时 `likes/comments/shares` 必须为
  `null`，绝不为 0。
- `preload.cjs` 的 methods 白名单加 `'collect:test-single'`。

## 2. 新 IPC：`collect:env-check`（Python 环境检测用）

- 渲染层已就绪：`Insights.jsx` 里 `perform('collect:env-check', {})`，
  展示 python 版本、beautifulsoup4 / Playwright / Chromium 是否已装，
  缺失时显示安装命令。
- 主进程 handler：
  ```js
  case 'collect:env-check': {
    const {checkPythonEnv} = require('./python-collect.cjs');
    const checked = await checkPythonEnv({pythonBin: 'python3'});
    // Windows 上若 python3 不存在，改试 'python' 再返回一次结果。
    if (!checked.ok && checked.code === 'python-missing') {
      const retry = await checkPythonEnv({pythonBin: 'python'});
      return retry.ok ? retry : checked;
    }
    return checked;
  }
  ```
- 返回：`{ok, env: {python, python_bin, python_version, bs4, playwright,
  playwright_stealth, chromium, chromium_path, install_hint, module,
  version}}` 或 `{ok:false, error, code}`。
- `preload.cjs` 白名单加 `'collect:env-check'`。

## 3. 批量采集接线：`browser.cjs` 的 `collectRecords` 后台步骤

- 位置：`collectRecords` 里目前 `if (useBackground)` 直接调
  `collectPostMetrics(original.link)` 的地方。改为：先调 Python（批量），
  Python 不可用时再走现有 fetch，最后才走账号浏览器补采。
- 建议顺序（每条记录）：
  1. `collectViaPython([original.link], {timeoutMs: 60000, maxPages: 6,
     signal: 任务取消 signal})` —— 注意：批量是一次 spawn 跑完全部链接，
     不要每条记录 spawn 一次。重构建议：把 `collectRecords` 的循环改成
     先对所有待采集链接做一次 `collectViaPython(links)`，得到
     `Map<link, result>`，循环里查表；查不到结果的记录再走 fetch。
  2. Python 结果用 `mergePythonResult(original, result)` 判断：
     `action === 'update'` 时调现有 `saveCollected(id, original,
     {likes, comments, shares}, {source: 'python/collect',
     matchMethod: result.matched_id ? 'python-post-id' : 'python-page',
     evidence: result.source})`，并记日志（模块名、HTTP 状态码、内容
     类型、重定向、解析结果、Python 退出状态、耗时，字段见第 5 节）；
     `action === 'keep'` 时不写三项，只记 `collectionMessage`（失败原因）
     与 `collectStatus: 'failed'`，然后按现有逻辑转浏览器补采（若用户
     选了账号）或记失败。
  3. Python 返回 `{ok:false, code:'python-missing'|'python-deps-missing'}`
     时：记一条 warn 日志＋任务消息，内容用
     `buildPythonFallbackNotice(run.error)`（明确写出回落原因与安装命令），
     再走现有 fetch 路径。**绝不静默回落。**
  4. fetch 路径保持现状，但 `collectPostMetrics` 抛出的错误现在带
     `error.diagnostics`（模块 `fetch/collect`、HTTP 状态码、内容类型、
     重定向、耗时、errorKind）；“匿名采集被拒”日志请改成记录这份
     diagnostics，而不是只记 `error` 字符串。`kind ===
     'http-400-error-page'` 时界面文案用“匿名不可用”，不要再写成普通失败。
- 任务取消：`collectViaPython` 接受 `signal`（现有任务取消机制的
  AbortSignal）；取消时 Python 子进程收 SIGTERM，优雅退出，已完成结果
  保留。`collectRecords` 的 `checkCanceled(task)` 仍保留。
- 性能：Python 进程内最多 6 个标签页并行；不要对 25 条记录起 25 个进程。

## 4. 打包集成（Windows 安装包）

- `package.json` 的 electron-builder `files` 目前只有
  `src/main/**/*`、`dist/renderer/**/*`、`assets/**/*`、`templates/**/*`、
  `package.json`、`THIRD_PARTY_NOTICES.md`。**必须加**
  `scripts/collect/fb_public_collect.py`，否则安装包里没有采集脚本。
- Python 脚本不能放在 asar 里直接执行：`asarUnpack` 加
  `scripts/collect/fb_public_collect.py`（与 `node_modules/sql.js/dist/*.wasm`
  同理），或在打包后把脚本复制到 `resources/` 下。
- `python-collect.cjs` 里的 `PYTHON_SCRIPT` 默认用
  `path.join(__dirname, '..', '..', 'scripts', 'collect',
  'fb_public_collect.py')`。打包后 `__dirname` 在 asar 内，解析会变：
  请在接线时改成打包感知路径，例如
  ```js
  const PYTHON_SCRIPT = app.isPackaged
    ? path.join(process.resourcesPath, 'scripts', 'collect', 'fb_public_collect.py')
    : path.join(__dirname, '..', '..', 'scripts', 'collect', 'fb_public_collect.py');
  ```
  （`app` 从 electron 取；B 路的默认路径在开发态可用，见测试。）
- Windows 上 Python 运行环境要求（写进设置或采集页说明，B 路已在
  Insights.jsx 的环境检测区显示检测结果）：
  - 优先复用用户机器上已装的 Python 3 + Playwright Chromium；
    检测项：`python3`/`python` 是否存在、beautifulsoup4 是否已装、
    playwright 是否已装、Chromium 是否已装（`collect:env-check` 返回）。
  - 缺失时显示明确错误与安装命令：
    `py -m pip install beautifulsoup4 playwright playwright-stealth`
    然后 `py -m playwright install chromium`。
  - **不要假设用户一定装了 Python**：未装时采集页要显示“Python 不可用”，
    批量采集仍可走 fetch 快速尝试＋账号浏览器补采。

## 5. 日志字段（匿名采集统一记这些）

每条匿名采集（成功或失败）在日志里记一个 JSON 对象：
`{module: 'python/collect' | 'fetch/collect', httpStatus, contentType,
requestedUrl, finalUrl, redirected, durationMs, pythonExitCode,
parseSource, jsonScripts, candidateCount, errorKind}`。
`background-collect.cjs` 的 `buildCollectDiagnostics()` 已产出这份结构，
`python-collect.cjs` 的结果里 `result.diagnostics` 同构。
**脱敏**：日志里绝不出现账号密码、Cookie、内部令牌、Google 授权密钥、
帖文 HTML 原文。`buildCollectDiagnostics` 只含上述字段。

## 6. 不动项（B 路已遵守，总协调复核）

- 彩色背景三部分独立的数据结构（message.text + text_format_preset_id +
  attachments）保持不变，绝不退回拼接图；B 路未碰
  `color-post-adapter.cjs`、`color-bg-publish.cjs`、`media.cjs`。
- 不删数据库及发布历史；Python 失败绝不覆盖旧数据（`mergePythonResult`
  的 `keep` 分支）。
- 不得频繁重试、账号轮换或伪造身份规避限制：Python 单页最多重试 2 次，
  Node 层同一调用内不重 spawn；HTTP 400 匿名不可用时不重试。
