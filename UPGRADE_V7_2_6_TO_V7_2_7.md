# UPGRADE_V7_2_6_TO_V7_2_7.md

从 V7.2.6 升级到 V7.2.7：个人账号头像改用 App Token。

## 错在哪

V7.2.6 的结论只对了一半：不带 Token 调 `graph.facebook.com/{账号ID}/picture`，个人账号确实返回 `(#100)` 失败。但用户指出，表格公式带 App Token（应用 ID + 应用密钥）按账号 ID 读个人头像是通的——同一个接口调用，差别只在有没有带上 App Token。

软件之前把 App Token 当成“会失败”的令牌，配置中心那张卡片上还写着这句话，头像读取时也从来没试过它。V7.2.6 加的登录浏览器抓取是绕路，不是正路。

## 改了什么

- **新增 App Token 保存项**：配置中心“密钥与连接”里新增“Facebook 应用访问 Token（App Token · 个人账号头像）”卡片，粘贴后由桌面主进程加密保存（和其它密钥一样，不会明文出现在界面或日志里）。连接状态里也多了“App Token”一行。
- **头像读取顺序改了**：账号头像和专页头像现在都是：先走不带 Token 的公开接口，再依次试已保存的 Token——账号是用户 Token → App Token → 专页头像 Token；专页是该专页 Token → App Token → 专页头像 Token。读到就直接显示，不用再走登录浏览器抓取；全部失败才走浏览器抓取（V7.2.6 的兜底还在）。
- **自动同步也放行了**：保存专页后自动同步专页头像的条件，原来只认专页头像 Token 和各专页 Token，现在保存了 App Token 也会自动同步。
- **改了一句错话**：配置中心“Facebook 专页头像”卡片上“App Token 都会失败”那句删掉了。账号管理里的头像提示也改成新顺序。

## 安全提醒

App Token 是应用密钥（应用 ID + 应用密钥），不是普通访问令牌。不要把它发给别人或公开分享；如果那张表格曾经分享出去过，请在 Facebook 开发者后台轮换应用密钥，再把新的粘贴到配置中心。

## 测试

新增 2 个测试（放在 `tests/v726-multi-identity.test.cjs` 里，都是这个头像功能的延续）：

- `avatarTokens`：账号和专页的 Token 尝试顺序正确，空 Token 自动跳过；
- 凭据库：App Token 能保存、状态显示已配置、重开软件后还在、清除后为空。

全量验证：`npm test` 158 个测试，157 通过，0 失败，1 跳过（原有的可选浏览器 DOM 测试）；`npm run build:ui`、`npm run check`、`npm run selftest` 全部通过。

## 版本

- `package.json`、`package-lock.json`、`src/main/main.cjs` 窗口标题、`src/renderer/ui.jsx` 默认版本、`README.md` 标题和横幅：7.2.6 → 7.2.7。

## 用户测试步骤

1. 在 Windows 上用 `build_windows.bat` 重新打包安装。
2. 配置中心 → 密钥与连接 → 新增的“Facebook 应用访问 Token”卡片，粘贴 App Token，保存（输入框不会读回已保存内容，留空保留原值）。
3. 账号管理里点 Carroll Rosemary 卡片上的刷新头像：头像应该直接显示出来，不需要再走浏览器抓取。
4. 如果仍是字母，把卡片下方的失败原因发回来（可能原因：App Token 已过期、应用密钥已轮换、或该账号头像不公开）。

## 仍然没有验证的事

和之前版本一样：没有在 Windows 真机 + 真实 Facebook 账号上跑通过。以上测试全部是离线 mock 测试和构建自检。
