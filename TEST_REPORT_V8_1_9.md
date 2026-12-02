# Muse Publish V8.1.9 测试报告（热修复）

## 结论

- 全套测试：**534 个，530 通过、0 失败、4 跳过**（4 跳过为既有跳过）。
- 新增 v819 回归测试 2 个，全部通过。
- `npm run build:ui` 通过，`npm run check` 通过，`npm run selftest` 通过。
- 修复验证：同一份回归测试在 V8.1.8 的树里跑**失败**（报出 9 个漏 import 的名字），在 V8.1.9 的树里跑**通过**——证明测试确实能抓住这个 bug，也证明修复确实补上了。

## 修复项验证

| 检查项 | 结果 |
|---|---|
| `Settings.jsx` 从 `./time.mjs` 导入全部 10 个名字（displayDate + 9 个新增） | 通过 |
| `time.mjs` 确实导出这 10 个名字 | 通过 |
| `durationToDisplay` / `durationToMs` / `durationConvert` / `buildPublishSettingsPatch` 在 Settings.jsx 里真实被调用 | 通过 |
| 渲染层全量扫描：无任何漏 import 的本地模块引用 | 通过 |
| 全套测试 0 失败 | 通过（530 通过、4 跳过） |
| `npm run build:ui` | 通过 |
| `npm run check` | 通过（锁定依赖、本地渲染资源、SQLite WASM 与 37 个 JS 文件） |
| `npm run selftest` | 通过（真实 SQLite 写入、关闭重开、Unicode 路径、备份恢复） |

## 回归范围

本次只改了 `Settings.jsx` 第 5 行一个 import 与新增测试文件，没有改逻辑、默认值、界面或数据库。V8.1.8 的全部功能（定时发布、合成图、四阶段检查、实时倒计时、托盘、浏览器自动关闭等）由全套 534 个测试覆盖，0 失败。

## 未验证项

- **配置中心在 Windows 上能打开**：这是本次热修复的直接验证点，本机无显示器无法点按验证，需用户在 Windows 上确认。回归测试已从代码层面锁定 import 齐全。
- 真实 Facebook 发帖未验证（未登录、未发帖）。
- Windows 安装包未在本机生成：`electron-builder --win` 在 Linux 上无法产出 NSIS 安装包；`build_windows.bat` 已核对存在，需用户在 Windows 上运行。
- Electron 界面人工检查未完成：本机无显示器，启动报 `Missing X server or $DISPLAY`。
- `logErrorDetailed` 的 `sourceLine` 仍为 null。
