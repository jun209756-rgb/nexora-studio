## V8.0.9 local validation (2026-11-28)

- 54/54 focused tests passed; full suite 160 pass, 27 fail from missing sql.js/fflate, 4 skipped.
- Syntax checks of modified main process JavaScript files and TypeScript JSX parsing of Forms.jsx and Publishing.jsx passed.
- Tests exercise fixtures and mocked image proof; nativeImage/Chromium canvas image decoding in Electron, live Facebook and Windows installer remain unverified. Build check fails at missing fflate.
- See reports/v809-focused-tests.log, reports/v809-full-tests.log and reports/v809-build-check.log.

## V7.2.2 修复验证（2026-11-28）

- `node --check` 修改的 `browser.cjs`, `scheduler.cjs`, `browser-selectors.cjs` 和 `main.cjs`：通过。
- `node --test tests/v722-execution.test.cjs tests/scheduler.test.cjs tests/browser-state.test.cjs`：33 项通过、0 项失败。
- `node --test tests/browser-dom.test.cjs tests/browser-selectors.test.cjs tests/browser-visual-live.test.cjs tests/protocol.test.cjs src/renderer/time.test.mjs`：22 项中 21 项通过、1 项浏览器可选测试跳过。
- 完整 SQLite 和 Electron 测试需安装锁定依赖；本环境 npm 下载未完成，未在此构建 Windows EXE，未连接真实 Facebook 登录或发帖。
- V7.2.1 的其他验证记录保留如下，不能直接推定新版端到端验收：

## V7.2.1 本轮验证

- 39 项相关 Node.js 测试通过，包含实际操作按钮只触发一次、可视化鼠标定位、操作步骤不泄漏密码文本、账号窗口焦点、自动发帖流程与原有 V7.2 业务规则。
- 修改过的 Node.js 代码语法检查通过；8 个 React JSX 源文件通过 TypeScript JSX 语法解析。
- 运行环境无法连接 npm registry 安装 React、Electron、sql.js，完整套件和 Windows EXE 构建未经本环境验证。
- 未用真实 Facebook 账户联调。

# Muse Publish V7.2.0 验证记录（本次原码修改）

本版直接基于用户上传的 V7 原始源码修改，而不是 V7.0.2 独立工程。之前 V7.0 的测试历史属于基线，不能代表新版已经完成同样的端到端验证。

## 本次已实际执行

- 原浏览器选择器/状态机/调度器/本地协议相关测试及新增 V7.2 兼容检查：通过，见 `reports/v72-tests.log`。
- `node --check` 主进程修改文件，语法检查通过。
- `package.json` 与 `package-lock.json` 的版本号保持一致，原有锁定依赖版本不改。
- 新增测试验证：同一帖文同一小组可以跨专页排帖，完全重复的三元组被拦截；取消的任务允许重新创建；旧版本工作区属性不会因为新增设置而重置；较慢的 Facebook 登录/OTP 页面转场不会被快速误判失败；点击提示点不拦截用户输入。

## 本环境限制

本次无法联网下载缺失的 npm 依赖（npm registry 返回 EAI_AGAIN）。因此 **尚未执行新版 React 打包后的 Electron UI 实测或真实 Windows EXE 安装**，也没有登录真实 Facebook、Google、Gemini 或 Groq 账号。需在 Windows 通过 `build_windows.bat` 生成 EXE，并先用一个测试账号、一个专页和一个小组验证。

完整限制及升级步骤见 `UPGRADE_V7_TO_V7_2.md`。
