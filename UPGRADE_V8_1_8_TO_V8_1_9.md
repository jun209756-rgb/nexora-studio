# Muse Publish V8.1.8 → V8.1.9 升级说明（热修复）

## 问题：打开配置中心就白屏

用户在 Windows 上装好 V8.1.8，点开配置中心，界面显示“界面遇到了一个问题”，错误是：

```
durationToDisplay is not defined
```

用户导出的诊断文件（`MusePublish-diagnostics-2026-11-29T10-47-57.json`，V8.1.8 / win32 / x64 / Electron 45.5.0）里，10:47:44 有一条 `[error] 界面错误`，与截图一致。已保存的本地数据仍在，重新加载界面或导出诊断文件不受影响——只是配置中心打不开。

## 根因（已在源码里查实）

V8.1.8 重做了配置中心的时间输入框（第 1 项），`src/renderer/Settings.jsx` 里新写的“发布任务设置”组件调用了 `src/renderer/time.mjs` 导出的 9 个名字：

- `durationToDisplay`（毫秒值转“15 秒 / 2 分钟”显示）
- `durationToMs`（显示值转回毫秒）
- `durationConvert`（秒/分钟单位切换）
- `buildPublishSettingsPatch`（拼保存用的补丁）
- `PUBLISH_SETTINGS_DEFAULTS`（各项默认值）
- `MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS`、`MAX_PREFLIGHT_CONTENT_WAIT_MS`、`MAX_POST_PUBLISH_CHECK_WAIT_MS`、`MAX_MANUAL_WAIT_MS`（各项上限）

但 `Settings.jsx` 第 5 行的 import 只写了：

```js
import { displayDate } from './time.mjs';
```

其余 9 个一个都没导入。JavaScript 里未定义的变量只在**运行时**才抛错，Vite 打包（`npm run build:ui`）不会报错，旧测试也不覆盖渲染层，所以这个问题直到用户在 Windows 上点开配置中心才暴露。第一个被执行到的就是第 164 行 `useState(durationToDisplay(...))`，所以报错先报 `durationToDisplay`。

## 修复

只改一处，`src/renderer/Settings.jsx` 第 5 行：

```js
import { displayDate, durationToDisplay, durationToMs, durationConvert, buildPublishSettingsPatch, PUBLISH_SETTINGS_DEFAULTS, MAX_PREFLIGHT_PAGE_LOAD_WAIT_MS, MAX_PREFLIGHT_CONTENT_WAIT_MS, MAX_POST_PUBLISH_CHECK_WAIT_MS, MAX_MANUAL_WAIT_MS } from './time.mjs';
```

没有改任何逻辑、默认值、界面或数据库。V8.1.8 的全部功能（定时发布、合成图、四阶段检查、倒计时、托盘等）原样保留。

## 为什么旧测试没发现：补的回归测试

新增 `tests/v819-settings-import.test.cjs`（2 个测试），做两件事：

1. 锁定 `Settings.jsx` 必须从 `./time.mjs` 导入上述全部 10 个名字，且 `time.mjs` 确实导出它们；
2. 全量扫描 `src/renderer/*.jsx/*.mjs`：任何文件用到某个本地模块导出的名字，就必须 import 它（或在文件内自行定义、或经 `export ... from` 再导出）。扫描时先去掉注释与字符串字面量（模板字面量保留 `${}` 内的代码），避免注释/文案里的同名词误报；同时处理 `const {a, b} = ...` 解构定义。

验证方式：把这份测试临时放到 V8.1.8 的树里跑，**失败**，报的正是这 9 个漏 import 的名字；放回 V8.1.9 的树里跑，**通过**。也就是说，同样的错误以后再出现，测试会先拦住，不会再发到用户手里。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/renderer/Settings.jsx` | 第 5 行补全 9 个 import |
| `tests/v819-settings-import.test.cjs` | 新增，2 个测试 |
| `package.json`、`package-lock.json`、`README.md` | 版本号 8.1.8 → 8.1.9 |

## 测试

- 全套测试：534 个，530 通过、0 失败、4 跳过（4 跳过为既有跳过；新增 2 个 v819 测试全部通过）。
- `npm run build:ui` 通过，`npm run check` 通过，`npm run selftest` 通过。
- 详见 `TEST_REPORT_V8_1_9.md`。

## 未验证项

- 真实 Facebook 发帖未验证（未登录、未发帖）。
- Windows 安装包未在本机生成：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包；`build_windows.bat` 已核对存在，需用户在 Windows 上运行。
- Electron 界面人工检查未完成：本机无显示器，启动报 `Missing X server or $DISPLAY`。配置中心能打开这一点，需用户在 Windows 上确认（这是本次热修复的直接验证点）。
- `logErrorDetailed` 的 `sourceLine` 仍为 null。
