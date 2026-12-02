# C 路开发笔记 (Muse Publish V8.1.12) — Gemini 多 Key + 403 未启用识别与自动轮换

作者: C 路开发员, 2026-11-29。只改了以下文件：`src/main/vault.cjs`、
`src/main/ai.cjs`、`src/main/network.cjs`（仅加错误体透传）、
`src/renderer/Settings.jsx`（仅 Gemini 卡片约 321 行、第 326 行状态行、
及新增 `gemini` 输入 state 一行）、新增 `tests/v812c-gemini-keys.test.cjs`。
**未动**：8.1.11 树与 zip、版本号、package.json、采集、preflight/发布流程、
`src/main/main.cjs`（见 §5：核实后无需改动）、`preload.cjs`。

## 0. 日志证据逐一确认（2026-11-29 pasted-text-10.txt 第 20–50 行）

- Gemini 403 ×2：**14:05:53 与 14:06:08**（UTC），均为 `operation ai:analyze`，
链路 `network.cjs fetchSafe:31 → jsonRequest → ai.cjs:14 AIService.generate
→ ai.cjs:30 analyze`，与任务书一致。
- 响应体原文：`"Gemini API has not been used in project 148018974038 before or
it is disabled. Enable it by visiting
https://console.developers.google.com/apis/api/generativelanguage.googl`——
日志里在 `generativelanguage.googl` 处被截断，**项目号 148018974038 在截断前
可见，完整启用链接在日志里不可见**。新逻辑不再依赖日志：`fetchSafe` 的错误
对象新增 `e.bodyText`（原始响应体，上限 8KB），`ai.cjs` 用它解析 JSON、
提取项目号并拼出完整启用链接。
完整启用链接（由项目号按 Google 固定格式拼出）：
`https://console.developers.google.com/apis/api/generativelanguage.googleapis.com/overview?project=148018974038`

## 1. 改动清单

### `src/main/vault.cjs`
- `keys.gemini` 由单个字符串改成**数组**（`EMPTY` 改为 `gemini: []`），并新增
`keys.geminiHealth: [{last4, status, projectId, reason, updatedAt}]`。
健康记录**只存末 4 位与状态，绝不存完整 Key**；末 4 位撞上时按最近一条
处理（`validatePayload` 里 Map 后写覆盖先写）。
- `validatePayload`：字符串形式的 `gemini` 包成单元素数组（**旧 Key 一次性
迁移，不丢失**；旧备份/旧 vault 文件里的字符串也在载入时归一化）；数组时
去重、trim、去空、上限 100。健康记录归一化：只保留有对应 Key 的记录、
status 限于 `disabled|invalid|quota|ok`、projectId 只留数字、过期的配额
标记（>1 小时）直接丢弃。
- `saveKeys`：`patch.gemini`（数组或字符串）为**新增（追加、去重）**；
`clear: ['gemini']` 清空全部 Key + 健康记录；`removeGemini: [last4, …]`
按末 4 位删单把 Key，**删 Key 时连带清掉它的健康记录**；
`clearHealth: ['gemini']` 只清健康标记（“重新检测”用），不动 Key。
`clear: ['gemini']` 与 `gemini: [...]` 同一次调用 = 整表替换（先清后加）。
- 新增 `markGeminiKey(key, status, {projectId, reason})` /
`clearGeminiHealth(last4?)`（供 `ai.cjs` 调用；写失败由调用方 try/catch，
不打断本次 AI 请求）。
- `status()`：`keys.gemini` 由 Boolean 改成**数量**；新增 `keys.geminiKeys`
数组，每把 Key 一项 `{last4, status, projectId, enableUrl, updatedAt}`，
status 为 `ok|disabled|invalid|quota`（过期的配额按 `ok` 计），`enableUrl`
只在 `disabled` 且有项目号时给出。**status() 里绝无完整 Key**。
- 导出 `geminiEnableUrl(projectId)`、`geminiHealthBlocked(record, now)`、
`GEMINI_QUOTA_SKIP_MS`（= 3600000，见 §2）。

### `src/main/ai.cjs`
- Gemini 分支按顺序轮询多把 Key；**模型列表请求（未配模型名时）同样逐把
轮询**（抽成 `pickGeminiModel(key)`；一旦某把 Key 拿到模型，后续 Key 复用
该模型名，不再重复请求列表）。
- 错误识别**解析响应体**（优先 `e.bodyText`，回退 `e.message`），不只凭
状态码（`classifyGeminiError`，已导出供测试）：
- 403 且响应体含 `has not been used in project <数字> before or it is
disabled` → `disabled`（未启用）：提取项目号，拼启用链接，标记该 Key，
试下一把；
- 401 或 `API key not valid` / `API_KEY_INVALID` → `invalid`（Key 无效），
标记并顺延；403 无上述文案时按 `权限被拒绝` 归入 `invalid`（仍轮换）；
- 429 或 quota / rate limit / `RESOURCE_EXHAUSTED` 文案 → `quota`
（配额），只跳过当前 Key；
- 其他（500、网络错误、模型名格式错误、未返回文字等）**不标记、不轮换，
直接抛原错**——这些不是 Key 的问题，换 Key 也一样失败，汇总会误导。
- 模型列表返回空（无可用模型）记为 `other / 无可用模型`，继续试下一把，
不标记。
- 全部 Key 都不可用时抛汇总错误（`geminiSummaryError`）：每把只写末 4 位 +
原因（未启用/无效/配额/其他）+ 项目号与启用链接（未启用时），另挂
`error.keyStatuses = [{last4, status, reason, projectId, enableUrl}]` 供
进程内消费。注意 IPC 只传 message 字符串（`main.cjs` 的 `safeMessage`
截到 1200 字），所以汇总文案本身就是给用户看的完整内容。
- 健康记录先跳过：轮询前先跳过被标记为不可用的 Key；**全部都被标记时零次
网络请求，直接汇总报错**（汇总里注明“上次已标记，本次未重试”）。
- 成功的那把 Key 不用特殊处理；若它曾有坏标记则清除（自愈）。

### `src/main/network.cjs`（仅加错误体透传，其他行为未动）
- `fetchSafe` 的 `!response.ok` 分支新增一行：
`e.bodyText = bytes.toString('utf8').slice(0, 8192)`。`message` 仍取前
220 字（保持旧行为与旧日志格式不变）。

### `src/renderer/Settings.jsx`（仅 Gemini 卡片、第 326 行状态行、+1 行 state）
- 新增 `const [gemini, setGemini] = useState(['']);`（与 Groq 的 `groq`
state 并列）。
- Gemini 卡片改成多 Key 管理：已存 Key 列表（每把只显示 `****…Ab12` +
状态徽标 可用/未启用/无效/配额 + 项目号 + 未启用时的“去启用”链接 +
删除按钮）+ 输入框 + 添加按钮 + “重新检测”按钮 + “清除全部已存
Gemini Key”复选框。保存走现有 `keys:save`（`perform('keys:save', …)`，
与 Groq 卡片同一通道），**未造新 IPC**：新增走 `{gemini: [...]}`，
单删走 `{removeGemini: [last4]}`，重新检测走 `{clearHealth: ['gemini']}`，
清空走 `{clear: ['gemini']}`。
- 第 326 行状态行：`已保存 N 个`，有 Key 待处理时追加 `· 有 Key 待处理`。
- 界面文案已写清边界（卡片内 Note）：“在 Google Cloud Console 里点
‘启用 API’这一步，只能你自己在浏览器里完成，软件替你点不了。软件能
做的是：把 403 报错认准为‘API 未启用’、把启用链接给出来、把坏 Key 隔离
不再重试、多把 Key 自动换着试。”

### `src/main/main.cjs`：核实后**未改动**（见 §5）

### 新增 `tests/v812c-gemini-keys.test.cjs`（12 个测试，见 §3）

## 2. 有意的设计决策（总协调复核用）

1. **Gemini 的 `patch.gemini` 是“追加”而不是 Groq 式的“替换”。**
原因：渲染层永远读不回已存 Key 全文——若按 Groq 语义（非空列表替换），
用户在界面上只输一把新 Key 保存，就会把看不见的旧 Key 全清掉。Groq
卡片保持现有替换语义（不在本 lane 范围，不改）。Gemini 整表替换 =
`clear: ['gemini'] + gemini: [...]` 同一次调用。
2. **429/配额标记只跳过 1 小时**（`GEMINI_QUOTA_SKIP_MS = 3600000`）。
配额会恢复，不能永久拉黑；`disabled` / `invalid` 则一直跳过，直到删
Key 或点“重新检测”。过期的配额标记在 `validatePayload` 载入时丢弃，
运行时由 `geminiHealthBlocked(record, now)` 按 `updatedAt` 判定。
3. **按末 4 位删 Key**（`removeGemini`）：渲染层拿不到完整 Key，只能用末
4 位标识。两把 Key 末 4 位撞上的概率极低；撞上时 `removeGemini` 会同时
删掉撞上的两把（文档注明，见 §4 风险）。
4. **非 Key 错误不轮换**（见 §1 ai.cjs）：500/网络/模型名错误直接抛原错。
若总协调希望 500 也轮换，需另行定——当前行为由测试锁定
（`非 Key 问题不轮换、不标记`）。
5. **健康记录写 vault 文件**：每次标记都是一次 `replaceAll`（加密写盘），
与 `saveKeys` 同等开销；失败时 `ai.cjs` 吞掉异常，不影响本次请求。

## 3. 测试结果

- 新增 `tests/v812c-gemini-keys.test.cjs`：**12/12 通过**（mock fetch 注入，
绝无真实 Gemini 调用；只用 `test-key-aaa1/bbb2/ccc3` 等假 Key）：
多 Key 轮换（403 未启用 → 429 → 成功）；全部失败汇总（末 4 位 + 原因 +
启用链接，`keyStatuses` 结构一致）；旧单字符串迁移不丢失（`validatePayload`
与真实 Vault 重启后仍在）；401 标记并顺延；健康记录持久化后重启零次网络
请求；`fetchSafe` 的 `bodyText` 含完整启用链接而 `message` 仍截断；模型
列表轮询；500 不轮换不标记；`saveKeys` 追加/单删/clear/clearHealth；
`status()` 无完整 Key；配额过期后重试且成功后自愈；`classifyGeminiError`
不只看状态码。
- 相关旧测试：`tests/services.test.cjs`、`tests/v816-auth-backup.test.cjs`、
`tests/v726-multi-identity.test.cjs`、`tests/preload-whitelist.test.cjs`：
**39/39 通过**；`npm run build:ui` 通过（Settings.jsx 可编译）。
- 全量 `npm test`（2026-11-29 14:32–14:40，中间一次运行时重启导致首次全量无记录，已重跑确认）：**795 个测试，790 通过、1 失败、4 跳过**。唯一失败就是 §4 第 1 点的 `backups.test.cjs:41`（`keys.gemini` 字符串断言遇上数组新格式）；12 个新测试全部在通过之列。`EXIT_CODE=1` 仅由这一个测试造成。

## 4. 需要总协调接线的点

1. **`tests/backups.test.cjs:41–42` 有 1 个测试失败，是本次任务书要求的格式
变更本身导致的，不是回归。** 该测试用真实 Vault：
`saveKeys({gemini: 'portable-private-fixture'})` 后断言
`readAll().keys.gemini === 'portable-private-fixture'`（字符串），现在
存的值是 `['portable-private-fixture']`（数组）。请总协调把这两行断言改
成数组形式（例如 `assert.deepEqual(….keys.gemini,
['portable-private-fixture'])`）。其余备份测试全部通过：旧备份导出/导入
往返、V6 `legacy-key` 导入均正常——因为 `validatePayload` 会把旧字符串
迁移进数组，**旧备份里的单字符串 Gemini Key 导入后不丢失**。
（`backups.test.cjs` 不在本 lane 文件范围内，故未改。）
2. **`src/main/main.cjs` 未改动，不需要接线。** `keys:save` 原样把 patch
转给 `vault.saveKeys`（新字段 `removeGemini` / `clearHealth` 直接透传），
保存后 IPC 层已有 `notify()` 刷新 `secretStatus`，所以 Gemini 卡片的
数量与健康徽标在保存/删除/重新检测后自动刷新；AI 状态经 `bootstrap`
的 `vault.status()` 返回（见 §5）。
3. **`Insights.jsx` 不用改。** 它的 `ready` 判定是 `!!secretStatus.keys?.gemini`，
`gemini` 现在是数量（0 为 falsy，>0 为 truthy），行为与原来 Boolean
一致，已核实。
4. **`backups.cjs` 的 V6 导入（`legacyCredentials`）不用改。** 它拼出的
`keys.gemini` 是旧格式字符串，经 `validatePayload` 迁移进数组；V6 测试
通过已验证。
5. **若总协调想要一个可随时刷新的 `ai:status` IPC**：需 `main.cjs` 加
`case 'ai:status'` **同时** `preload.cjs` 白名单加 `'ai:status'`——两者
缺一不可，且只加一边会立刻触发 `tests/preload-whitelist.test.cjs`
失败（该测试断言每个 dispatch case 都在白名单里）。当前 bootstrap 已
携带同一份数据，所以不加也能用；是否加由总协调定。
6. **风险（已在文档里注明）**：两把 Key 末 4 位撞上时，健康记录按最近一条
处理，`removeGemini` 会同时删掉撞上的两把；`status()` 里两把撞上的 Key
显示同一状态。概率极低（4 位字符），未做进一步处理。

## 5. main.cjs 未改动的核实记录

- `keys:save`（约 320 行）：`const result = vault.saveKeys(p); … return result;`
——不校验 patch 字段，直接透传；本 lane 的新字段无需主进程配合。
- `ai:analyze` / `ai:tag`（约 453–454 行）：仍走 `operation('ai', …)`；
汇总错误经 IPC 的 `safeMessage`（截 1200 字）以 message 字符串返回渲染
层，`Insights.jsx` 的 `notify(e.message, 'error')` 直接展示，无需改动。
- 未新增 dispatch case：新增 case 若不同时改 `preload.cjs` 白名单，会破坏
`tests/preload-whitelist.test.cjs`，而 `preload.cjs` 不在本 lane 范围内；
且 bootstrap 已返回 `vault.status()`，无新增 IPC 的必要。
