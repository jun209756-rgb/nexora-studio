# V7 Windows 一键打包与安装说明

## 先看结论

完整解压源码 ZIP，双击项目根目录的 **`build_windows.bat`**。构建成功后，安装文件位于：

```text
Muse_Publish_V7\release\MusePublish-Setup-7.2.2.exe
```

用这个 `Setup` 文件安装，安装完成后从桌面或开始菜单打开 **Muse Publish V7**。`release\win-unpacked\MusePublish.exe` 是构建时的免安装目录程序，必须和旁边的资源一起使用，不能只拿出一个 EXE。

本次交付是原 V7.2.1 工程修改后的 V7.2.2 源码构建包。当前环境不等同于你的 Windows 电脑，因此不声称安装器已经在你的机器验证过。脚本会在本机生成安装器，并把打包出来的软件实际启动一次；最终是否通过，以你的 `build_all.log` 和脚本结果为准。

## 1. 准备工作

目标系统是 Windows 10 / 11 x64。使用普通 Windows 用户即可，默认安装到当前用户，不要求管理员权限。

把压缩包完整解压到可写目录，例如：

```text
C:\MusePublishV7
```

桌面、中文用户名和包含空格的目录均按引号处理，SQLite 自检专门使用含中文与空格的临时路径。很深的文件夹仍可能触发第三方工具的 Windows 路径长度限制，所以建议选层级较浅的位置。不要直接从压缩软件内部双击 BAT，也不要把源码放到只读安装目录。

首次构建需要访问 npm 包仓库、Node.js 官方下载站、Electron 和 Electron Builder 的发行资源。请预留足够的下载时间和数 GB 可用空间。后续构建会利用可用的下载缓存，但 `npm ci` 仍会按锁文件重建项目依赖。

不需要自行安装 Python、Visual Studio C++ 编译工具、Inno Setup 或 WebView2。Facebook 操作需要电脑上安装的 Edge / Chrome；这与 Electron 自带的主界面运行时是两件事。

## 2. BAT 实际做的七步

| 步骤 | 操作 | 失败时重点查看 |
| --- | --- | --- |
| 1 | 检查系统 Node.js；没有合适版本则准备项目内便携 Node | 系统架构、官方站网络、SHA256 校验 |
| 2 | `npm ci --ignore-scripts`，严格按锁文件安装依赖 | npm 网络、锁文件是否完整、磁盘与目录权限 |
| 3 | 显式运行锁定版本的 esbuild / Electron 准备脚本 | Electron 下载、缓存、杀毒软件隔离信息 |
| 4 | 把 React、CSS 和所有界面代码打包为本地资源 | 前端源文件缺失或语法错误 |
| 5 | 检查构建文件、JS 语法、WASM，并执行小型真实 SQLite 自检 | 缺文件、依赖不匹配、本地磁盘写入 |
| 6 | 运行 Electron Builder，生成 NSIS 安装 EXE | 构建资源下载、正在运行的旧 `win-unpacked` 程序、文件锁 |
| 7 | 启动刚打包的软件，检查实际窗口、preload 桥及 SQLite 关闭重开 | `PACKAGED APP CHECK FAILED` 与隔离测试诊断目录 |

**日常打包不运行整套旧版 94 项回归测试。** 第 5 步只保留真实数据持久化与基本构建自检，第 7 步检查打包产物确实能启动桌面窗口，防止仅生成安装器却漏掉入口、前端或 WASM 资源。

### Node.js 的选择和验证

脚本优先使用系统已有的 **Node.js 22.12.0 或更高版本，x64，带 npm**。如果找不到合适版本，会下载官方 `node-v24.22.3-win-x64.zip`，放到项目内 `.tools` 中。

便携包会同时校验官方 `SHASUMS256.txt`、脚本中固定的对应发行摘要，以及解压后 `node.exe` 的摘要。任一步不符就停止，不会关闭 TLS 校验、跳过哈希或自动改用未知镜像。它不会把便携 Node 安装到系统，也不会修改系统 PATH；BAT 的 PATH 调整仅在本次构建进程中有效。

官方来源：

- https://nodejs.org/en/blog/release/v24.22.3
- https://nodejs.org/dist/v24.22.3/SHASUMS256.txt
- https://www.electronjs.org/docs/latest/tutorial/installation

### 构建日志

完整日志始终写到项目根目录的 `build_all.log`。控制台会显示当前步骤。失败后会打印最后部分日志并停在 `Press any key...`；不会一闪而过。

如果网络下载失败，先解决网络或代理配置，再重新运行同一个 BAT。不要从其他网站随便下载同名 DLL 或 EXE，也不要删掉数据目录来解决源码依赖下载失败。构建脚本不自动调整系统代理、杀毒软件、执行策略或证书信任；调用 PowerShell 时的 `-ExecutionPolicy Bypass` 只用于运行这个本地准备脚本，不修改系统永久策略。

## 3. 安装后的数据保存在哪里

主界面是独立软件窗口。应用数据和安装目录分开存放：

```text
%LOCALAPPDATA%\MusePublishV7\data\workspace.sqlite3
%LOCALAPPDATA%\MusePublishV7\data\credentials.vault
%LOCALAPPDATA%\MusePublishV7\data\media
%LOCALAPPDATA%\MusePublishV7\data\profiles
%LOCALAPPDATA%\MusePublishV7\logs\startup.log
```

可以在软件“配置中心”点击“打开数据目录”。账号密码和密钥存储在操作系统加密的凭据库，普通工作区是 SQLite 数据库。保存成功才更新界面版本；磁盘写入失败时会报错，不会只显示一个成功提示却丢失原数据。

升级软件时先导出备份，再关闭软件安装新版本。当前安装器设置为卸载时保留应用数据，仍建议保留独立备份。不要把 `release` 或源码文件夹当成唯一数据存储位置。

## 4. 运行和开发命令

这些命令在项目根目录执行。安装依赖后，显式准备 Electron 和 esbuild：

```bat
npm ci --ignore-scripts --include=dev --include=optional
node scripts/prepare-tools.cjs
npm start
```

仅构建前端和检查：

```bat
npm run build:ui
npm run check
npm run selftest
```

手动生成 Windows 安装器：

```bat
npm run dist:win
node scripts/smoke-packaged.cjs
```

手动 `npm run dist:win` 不负责下载便携 Node；首次准备推荐使用 BAT。`npm start` 会打开开发版的实际 Electron 窗口。源码根目录的 `index.html` 依赖构建产生的 JS / CSS，不应直接双击；即使打开已经构建的 `dist/renderer/index.html`，普通浏览器也没有桌面 IPC，只能进入界面预览，不能替代正式软件。

需要跑完整开发回归测试时，双击 `test_all.bat`，或者在已经配置好的环境执行：

```bat
npm test
```

完整测试单独写入 `test_all.log`。本地单元测试和 DOM 测试不能证明 Facebook 的真实网站此刻未改版，也不能验证你账号的访问权或第三方服务配额。

## 5. 打包产物自检的行为

`smoke-packaged.cjs` 使用独立临时目录启动 `release\win-unpacked\MusePublish.exe`，不会读写正式的 `MusePublishV7` 工作区，也不会登录真实账号或执行已排任务。

主进程支持以下检查参数，供构建脚本和开发诊断使用：

```text
--muse-smoke-test
--muse-smoke-dir=<绝对临时目录>
--muse-smoke-report=<绝对报告路径>
--muse-smoke-token=<本次随机令牌>
```

自检会加载实际 `BrowserWindow`、实际 preload 和打包的 React 资源，调用 bootstrap 接口，然后在隔离目录完成 SQLite 写入、关闭和重新打开检查。成功报告包含随机令牌与每项检查结果；控制脚本同时检查软件退出码和报告内容。

等待上限是 **90 秒真实时间**，不是若干次快速循环后误称超时。超时只终止这次自检进程树；不会按进程名字结束你其他 Chrome / Edge 或其他软件。失败时保留隔离目录和 `smoke-output.log` 便于定位。临时文件被杀毒软件短暂占用，只产生清理提醒，不把已经通过的持久化测试重新判失败。

## 6. 常见问题

### 仍然看到 Google Chrome 窗口，是不是又变成网页了？

主软件通过桌面快捷方式打开 Muse Publish 窗口。只有账号登录、采集和发帖任务会打开 Edge / Chrome。不要用浏览器双击源码中的 HTML 来代替运行软件。

### 安装器在哪里？

看项目目录的 `release\MusePublish-Setup-7.2.2.exe`。如果 BAT 显示失败，先检查 `build_all.log`，不要把旧文件夹里残留的 EXE 当成本次成功的新包。第 7 步失败时安装器可能已经存在，但脚本不会把未经本机启动检查通过的产物报告为成功。

### 一双击就退出或黑屏

先保留数据。V7 的主进程启动错误会尽量显示错误弹框并记录 `%LOCALAPPDATA%\MusePublishV7\logs\startup.log`。如果是构建时的产物自检失败，还需要发送 `build_all.log` 及日志中指定的隔离自检诊断。常见定位方向是缺少打包资源、文件被隔离、操作系统运行时不兼容或磁盘权限；需要根据实际日志判断，不能只靠重新运行打包碰运气。

### 再次打包出现文件被占用

关闭之前手动打开的 `release\win-unpacked\MusePublish.exe` 及对应自检窗口，再运行 BAT。无需关闭你所有的浏览器。原来的 Python `tempfile` / `startup.log` 清理错误不属于 V7 的启动链；V7 没有 Python 本地服务，也不会通过跳过真实 SQLite 保存检查来掩盖问题。

### Windows 提示“未知发布者”

源码默认没有你的代码签名证书，安装器不会冒充已签名发行版。是否信任并运行应由你根据源码来源、构建日志和本机安全提示判断。要公开分发给他人，可以另行配置正式代码签名；不要为了打包关闭系统安全功能。

### 旧数据怎么带过来？

进入配置中心，使用“恢复备份”导入旧 `.fbbackup`，或“迁移旧版”选择旧 SQLite / JSON。先正常关闭旧版，保留整个旧数据目录。V7 会复制和归一化资料，不修改旧数据库。详细媒体、凭据、WAL 处理和安全备份行为见 README 的迁移部分。

### 自动登录、Google 下载、AI 分析为什么还需要我验收？

这些功能已经实现实际调用和错误处理，但项目包不包含你的账号密码、二步验证密钥、Google 授权或 AI Key。Facebook 页面选择器还受账号地区、页面版本和语言影响。打包自检能证明本地桌面窗口及本地持久化工作，不等于已经用你的真实账号完整跑通外部服务。

## 7. 建议保留的文件

保留本次完整源码 ZIP、`package-lock.json`、构建成功的安装器和对应 `build_all.log`。日常使用另行导出工作区备份；需要搬电脑时勾选所需素材和密码加密的凭据，并妥善保存备份密码。

向维护者提交问题时优先发诊断导出、日志和复现步骤；不要把自己的密码、二步验证长期密钥、API Key 或浏览器 profiles 作为普通附件发送。
