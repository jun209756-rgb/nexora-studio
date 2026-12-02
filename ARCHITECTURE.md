# V7 架构与维护说明

## 桌面边界

`src/main/main.cjs` 是 Electron 主入口。应用启动时锁定单实例，确定独立的用户数据目录，打开 SQLite，初始化凭据、素材、浏览器、调度器与备份服务，再加载本地 `muse://app/index.html`。

React 页面只能通过 `window.muse.call(method, payload)` 请求已列出的业务操作。预加载脚本不开启通用文件读写、Shell 执行或任意 Node 模块访问；主进程再次验证请求确实来自主窗口的主 frame 与固定应用地址。主窗口启用 context isolation、sandbox，关闭 Node integration。

独立的背景选择网站窗口使用不同的 session，没有工作区接口，只能提交经过限制的背景 ID 和图片地址。隐藏的视频预览窗口也没有主界面的 IPC 权限。

## 模块分工

| 文件 | 职责 |
| --- | --- |
| `src/main/main.cjs` | 窗口生命周期、单实例、IPC 路由、原生文件对话框、诊断、启动自检 |
| `src/main/preload.cjs` | 限定的界面桥接接口与变更通知 |
| `src/main/store.cjs` | sql.js 初始化、真实 SQLite 文件、原子保存、健康检查 |
| `src/main/domain.cjs` | 资料和关系校验、排帖快照、重复组合、发布记录及旧格式转换 |
| `src/main/imports.cjs` | 五类 CSV / TSV 解析、预览、批量提交、表头与导出 |
| `src/main/vault.cjs` | 操作系统加密、秘密字段归一化、凭据文件回滚、错误脱敏 |
| `src/main/backups.cjs` | 流式 ZIP、素材哈希、加密凭据、V6 / V7 恢复与回滚 |
| `src/main/google.cjs` | 有权限的 Sheets 读取、Drive 下载/上传、服务账号或 OAuth 凭据 |
| `src/main/network.cjs` | 明确的 HTTPS 目标、大小/超时限制、跨域重定向去凭据 |
| `src/main/media.cjs` | 内容哈希缓存、缩略图、专页头像、背景图与合成图 |
| `src/main/image-tools.cjs` | Electron 原生图片缩小与本地视频帧提取 |
| `src/main/browser.cjs` | 每账号浏览器资料、顺序任务、登录、真实帖文采集与发布流程 |
| `src/main/browser-selectors.cjs` | Facebook 选择器、目标文章匹配、计数和专页身份判断 |
| `src/main/scheduler.cjs` | 明确启动、到时派发、暂停、重启后的任务恢复 |
| `src/main/ai.cjs` | Gemini / Groq 调用、数据范围、标签与分析结果保存 |
| `src/main/protocol.cjs` | 本地资源及媒体协议、视频 Range、CORS、CSP 与路径约束 |
| `src/main/logger.cjs` | 无长期打开文件句柄的日志写入、轮转与脱敏 |
| `src/renderer` | 15 个中文工作页面、表单、日期时区处理、Canvas 合成 |
| `scripts` | 离线前端构建、工具准备、资源检查、SQLite 自检和打包产物启动检查 |

## 为什么使用 sql.js

它在主进程中运行 SQLite 的 WASM 版本，避开 Windows 原生 Node 模块的 C++ 编译与 Electron ABI 重建。界面数据仍写到磁盘上的 `workspace.sqlite3`。

sql.js 的内存数据库并不自动持久化，本项目在 `store.update` 显式处理：克隆当前状态并校验，在独立 SQLite 镜像中事务更新，导出字节，写临时文件并 `fsync`，原子替换正式文件；最后才切换内存状态并通知界面。磁盘提交失败不会让内存假装已经保存。损坏的数据库不会被空工作区覆盖。

数据库当前使用单个版本化工作区 JSON 作为一致性单元，适合这类本机管理工作区。它不是面向多用户并发的服务器数据库。工作区 JSON 上限 64 MiB、数据库文件读取上限 256 MiB；特别大量的长期历史可进一步迁移到规范化 SQLite 表，并通过版本迁移函数保持兼容。

## 内容和任务的一致性

- 每个帖子、专页、小组、账号有稳定 ID，专页 ID 为 Facebook 数字 ID。
- 普通工作区没有密码、TOTP 或 API Key；凭据库使用相同账号 ID 关联。
- 排帖时冻结 `caption`、`assetDrive`、`assetMedia`、`assetThumbMedia`、`assetMime`、`assetZh`、`bgId` 与 `promo`。
- 尚未同步的排帖可以补上同一来源的初始媒体。已经固定的旧文件丢失后，不能用同一 Drive ID 的新内容冒充原文件。
- 手动回填或自动确认链接时，发布记录优先复制对应排帖快照。旧记录无法证实的历史内容保持未知。
- 组合键为 `post + page + target`。未取消的排帖和已发布记录占用该组合；重复导入完全相同且无显式 ID 的帖子会复用已有内容 ID。

## 任务状态和退出

普通排帖是 `queued`。点击启动后成为 `armed`，到时派发为 `running`。仅准备草稿的流程停在 `awaiting_review`；自动提交前先持久化 `submissionAttemptedAt` 与 `needs_review`，有可靠实际链接才标为 `posted`。

没有可靠返回不能直接推断发送失败。待核查、存在提交标记的旧任务不能重新提交；用户可以明确放弃任务，但这不会删除 Facebook 上可能已经发布的内容。程序重启会暂停之前已启动的任务，对中断提交保留待核查。

调度器只在应用运行时工作。关闭主程序会停止新任务，取消队列并关闭本程序创建的账号浏览器，不按进程名字杀死用户的日常浏览器。

## 凭据与恢复

`credentials.vault` 通过 Electron safeStorage 加密，不把密钥回传给 React。Windows 上它与当前系统用户关联。Linux 的明文回退后端不会被当成安全凭据库。

可移植备份的凭据部分使用密码加密，普通工作区与媒体不是整包加密。恢复先校验归档、媒体和密码，保留原工作区副本，再提交。原凭据库不能在新系统用户下解密时，仍可以使用带密码的可移植备份；失败会恢复原始加密文件及锁定状态。

备份不导出浏览器 Cookie/profile；恢复之后重新验证账号。恢复操作与活动浏览器/素材/AI 任务互斥，并检测期间是否有工作区版本变化。

## 维护与版本升级

依赖精确版本在 `package.json` 与 `package-lock.json` 中。当前 Electron 固定为 45.5.0；不要单独升级到 46 或更高而不适配其 safeStorage 异步接口。先修改代码、运行回归、重新打包并检查真正的打包产物，再更新依赖锁。

Facebook DOM 选择器集中在独立模块。修改在线选择器时必须保留文章归属、专页身份、提交前检查及不确定结果处理，不能通过放宽为“页面上第一个数字/第一张图/第一个发布按钮”来掩盖识别失败。

正式构建使用有限的必要自检；完整测试独立运行。实际验证范围见 `VALIDATION.md`，一键 Windows 打包流程见 `BUILD_GUIDE.md`。

## 主要上游资料

- Electron 安全边界：https://www.electronjs.org/docs/latest/tutorial/security
- Electron safeStorage：https://www.electronjs.org/docs/latest/api/safe-storage
- Electron 45.5.0：https://releases.electronjs.org/release/v45.5.0
- SQLite WASM / sql.js：https://sql.js.org/documentation/
- Google Drive 下载：https://developers.google.com/workspace/drive/api/guides/manage-downloads
- Google 服务账号 OAuth：https://developers.google.com/identity/protocols/oauth2/service-account
- Meta Graph API：https://developers.facebook.com/docs/graph-api/
- Groq API：https://console.groq.com/docs/openai
- Gemini API：https://ai.google.dev/gemini-api/docs
