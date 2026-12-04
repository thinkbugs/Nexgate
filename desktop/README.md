# Nexgate · 枢纽之门 · Windows 连接器

Windows 桌面客户端，把本机常见服务（Web、RDP、SSH、NAS、游戏、数据库等）配置成
Nexgate 平台上的公网入口。客户端只负责本机服务与 frpc 连接；域名、证书、
账号、配额和审计由平台负责。

当前版本：**v1.1.0（Nexgate 品牌版，P0/P1/P2 已实测）**

## 运行环境

- Windows 10 21H2+ / Windows 11 x64
- [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)（Win10/11 通常已内置）
- 开发：Node.js ≥ 20、Rust stable、Tauri 2 CLI
- 平台账号（普通用户或管理员）

## 开发运行

```bash
cd desktop
npm install
npm run tauri dev
```

如果 Vite 和 Tauri 同时启动，`vite.config.ts` 已忽略 `src-tauri/**`，避免 Windows
上 `EBUSY` 导致 dev 命令退出。

## 构建安装包

更新包必须使用 minisign 私钥签名；私钥放仓库外（默认
`%USERPROFILE%\.tauri\tingxin-updater.key`）：

```bash
cd desktop
export TAURI_SIGNING_PRIVATE_KEY="C:/Users/<you>/.tauri/tingxin-updater.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<key-password>"
npm run tauri build
```

产物：

```text
src-tauri/target/release/bundle/nsis/Nexgate_1.1.0_x64-setup.exe
src-tauri/target/release/bundle/nsis/Nexgate_1.1.0_x64-setup.exe.sig
src-tauri/target/release/nexgate-desktop.exe
```

生产构建再叠加 Authenticode 签名配置：

```bash
export TINGXIN_SIGN_PFX="C:/secure/tingxin-code-sign.pfx"
export TINGXIN_SIGN_PASSWORD="<pfx-password>"
npx tauri build --bundles nsis --config tauri.signing.conf.json
```

`scripts/sign-windows.ps1` 使用 Windows SDK 的 `signtool`，带 SHA256 时间戳，并执行
`/pa` 校验。正式发布必须使用 CA 签发的代码签名证书；自签名证书只用于本机验证。

## 自动更新

- 客户端通过 `https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/latest.json` 检查更新；
- manifest 包含版本、说明、平台 URL 与 minisign 签名；安装包与 `.sig` 放在同一目录；
- 更新由 `tauri-plugin-updater` 校验签名后交给 NSIS 安装；
- 安装前客户端部署独立重启助手，等待文件版本变为目标版本后自动拉起，避免安装器
  终止进程后不重启；
- 发布步骤见仓库根目录 `updates/README.md`。

0.1.5 曾用自签名测试证书验证 Authenticode 管线并通过；V1.1.0 安装包目前只带 minisign 更新签名，
未做 Authenticode。正式分发前必须用 CA 代码签名证书重新构建，否则 SmartScreen
会提示未知发布者。

卸载默认保留 `%APPDATA%\love.tingxin.frp.desktop` 和 Windows 凭据。请在卸载前先在
客户端「退出登录」，或使用卸载器 `/DELETEAPPDATA` 删除设置；凭据管理器中的
`session.nexgate-client` 需通过退出登录清除。

## 登录与数据

- 登录地址默认 `https://frp.tingxin.love`，使用平台账号；
- 客户端令牌保存在 Windows Credential Manager（服务名 `nexgate-client`），
  密码不落盘；
- 设备 ID 保存在 `%APPDATA%/<app-data-dir>/settings.json`；
- frpc 配置在运行前写入应用数据目录，包含 frps 认证 token，请勿手工转发该文件；
- 服务列表以平台为准；客户端每 5 秒刷新状态，frpc 日志来自子进程 stdout/stderr。

## 架构

```text
Tauri 2 (Svelte/TS) ──invoke──▶ Rust AppState
                                   │
                                   ├─ HTTPS /api/client/v1  (Bearer)
                                   ├─ 启动/停止/监控 frpc sidecar
                                   ├─ Windows Credential Manager
                                   └─ 托盘 / 自启 / 单实例 / 窗口控制
```

- `src/App.svelte`：登录、服务卡片、添加向导、日志、设置；
- `src/lib/presets.ts`：常见服务模板与风险分级；
- `src-tauri/src/lib.rs`：API 客户端、会话、frpc 监督、托盘、窗口控制；
- `src-tauri/resources/frpc.exe`：固定 frp v0.61.0，与当前 frps 匹配。

## 平台 API

客户端使用独立的 Bearer Token，不依赖浏览器 Session：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/client/v1/login` | `{username,password,deviceId,deviceName}` |
| POST | `/api/client/v1/logout` | 吊销当前令牌 |
| GET | `/api/client/v1/me` | 当前用户与设备 |
| GET | `/api/client/v1/tunnels` | 当前用户的 HTTP/TCP/UDP 隧道 |
| POST | `/api/client/v1/tunnels` | 创建隧道；HTTP 会创建站点并自动签发证书 |
| PATCH | `/api/client/v1/tunnels/:id` | 启用/停用 |
| DELETE | `/api/client/v1/tunnels/:id` | 删除；HTTP 同步移除 Nginx/证书 |
| GET | `/api/client/v1/config` | 生成当前用户已启用隧道的 frpc TOML |

服务端由 `agent.js` 提供；客户端令牌哈希保存在
`/var/lib/frps-agent/client-tokens.json`，隧道保存在 `tunnels.json`。

## 已验证（v1.1.0）

- Windows 原生窗口登录、重启后凭据恢复；
- 通过客户端创建 `web.uu.tingxin.love` 站点，Let's Encrypt 证书签发成功；
- 本机 `python -m http.server 18080` 经 frpc → frps → Nginx，腾讯云侧 curl HTTPS 返回 200；
- 通过客户端创建自定义 TCP 隧道（本机 2222 → 公网 20000），腾讯云侧 Python socket
  返回 `ECHO:hello-from-tencent`；
- 删除两个服务后，客户端回到空状态，平台侧 0 域名 / 0 代理 / 0 客户端；
- P0：共享 token 直连被拒；设备撤销后心跳断开、代理下线、端口拒连；
- P1：0.1.1 → 0.1.5 自动更新链、自动重启、frpc 崩溃恢复、安装/卸载回归；
- P2：TOTP 2FA、TCP/HTTP 来源 IP 白名单、真实 RDP/SMB/MySQL/SSH/OpenTTD、STCP 与 XTCP 跨 NAT。

## 已知边界（下一阶段）

1. **frps 设备授权插件已接入 P0**：共享 token 直连被拒；设备/隧道令牌、代理归属与配额由
   frps HTTP 插件校验；管理端已有设备与审计视图，撤销后已有连接在下一次心跳断开。
2. **公网 TCP/UDP**：按你的选择先采用 remotePort + 风险确认；尚未做 IP allowlist、
   访问密钥、STCP/XTCP。
3. 自动更新、签名管线和 frpc 崩溃自动重启已接入并实测；正式分发仍需 CA 代码签名证书。
4. 管理端设备视图已上线；2FA、IP 白名单、STCP/XTCP 访问端配置已接入；独立「隧道管理」
   页面仍待补。
5. 当前构建为 v1.1.0，尚未经过多版本 Windows、代理网络、企业防火墙矩阵测试。

这些边界在 `src/App.svelte` 的风险提示和 README 中显式保留，不做静默降级。
