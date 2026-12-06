# Nexgate · 枢纽之门

> **Nexus + Gate** — 连接枢纽之门  
> 把本机服务安全地带到公网，而不是把本机暴露到公网。

[![Release](https://img.shields.io/badge/release-v1.1.1-0f766e)](https://github.com/thinkbugs/Nexgate/releases)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0f766e)](#)

默认控制台：`https://nexgate.yunti.uno` · 站点三级域名：`*.n.yunti.uno`

Nexgate 是一个面向个人与小团队的反向连接网关：Windows / macOS 客户端只建立出站连接，
平台在云端负责域名、证书、鉴权、审计与访问控制。它适合把家里的 NAS、RDP、SSH、
游戏服务器、数据库或 Web 应用变成一个受控的公网入口，而不需要在路由器上开放入站端口。

## 为什么是 Nexgate

传统端口映射把内网服务直接暴露在公网，缺少身份、审计和回收机制。Nexgate 把连接拆成
三个明确的平面：

- **控制平面**：账号、设备令牌、隧道登记、审批与审计；
- **数据平面**：frps + frpc 出站隧道，支持 HTTP/HTTPS、TCP、UDP、STCP、XTCP；
- **访问平面**：自动 HTTPS、来源 IP 白名单、TOTP 两步验证、设备撤销与心跳回收。

一个设备一条授权链：没有平台签发的设备令牌和隧道令牌，即使知道共享 frps token 也无法注册代理。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 常见服务模板 | Web、RDP、SSH、NAS/SMB、数据库、游戏、摄像头、自定义 TCP/UDP |
| 自定义三级域名 | `<prefix>.n.yunti.uno`，自动申请 Let's Encrypt 证书 |
| 设备级零信任 | frps HTTP 插件校验设备令牌、隧道令牌、代理名/类型/域名/端口/配额 |
| 设备撤销 | 新连接立即拒绝；已有连接在下一次心跳（默认 10 秒）断开并释放端口 |
| 两步验证 | TOTP 6 位验证码 + 8 个一次性恢复码；支持管理员重置 |
| 来源 IP 白名单 | TCP 由 frps `NewUserConn` 校验；HTTP 由站点 Nginx `allow/deny` 校验 |
| 私有 P2P | STCP 端到端可用；XTCP 跨 NAT 打洞已实测 |
| Windows 客户端 | Tauri 2 + Rust + Svelte，托盘、自启、单实例、frpc 守护与崩溃恢复 |
| 自动更新 | minisign 签名清单 + NSIS 安装 + 独立重启助手 |
| 审计 | 登录、代理注册、心跳、IP 拒绝、设备撤销、2FA 事件统一记录 |

## 架构

```text
                        ┌──────────────────────────────┐
 Windows 客户端          │        Nexgate Server        │
 ┌──────────────┐       │  ┌────────────────────────┐  │
 │ Svelte UI    │ HTTPS │  │ Node Agent :7789        │  │
 │ Tauri/Rust   ├───────┼─▶│ 账号 / 设备 / 隧道 / 审计 │  │
 │ frpc sidecar │       │  └───────────┬────────────┘  │
 └──────┬───────┘       │              │ HTTP 插件      │
        │ 出站 7000      │  ┌───────────▼────────────┐  │
        └───────────────┼─▶│ frps :7000 / :8080      │  │
                        │  │ vhost + 20000-20100     │  │
                        │  └───────────┬────────────┘  │
                        │              │ 443            │
                        │        ┌─────▼─────┐          │
                        │        │  Nginx    │          │
                        │        └───────────┘          │
                        └──────────────────────────────┘
```

## 快速开始

### 服务端

要求：Linux、root、Nginx、Node.js ≥ 18、frps v0.61.0、acme.sh。

1. 部署 `agent.js`、`frp-console.html`、`login.html` 到 `/www/wwwroot/frps-agent`；
2. 配置 `/etc/frp/frps.toml` 的 `vhostHTTPPort = 8080`、`webServer 127.0.0.1:7500` 和
   `[[httpPlugins]]`（见下文）；
3. 配置 `/etc/frp/agent.env`（`AGENT_TOKEN`、`FRPS_PLUGIN_SECRET`、`SITE_BASES` 等）；
4. 用 systemd 托管 `frps-agent`，Nginx 反代 `/api/` 并注入 `X-Agent-Token`；
5. 打开 `https://<你的域名>/login.html`。

> 宝塔面板只用于管理 Nginx 站点与证书，不要再把 `frps_agent` 添加成「Node 项目」。
> 宝塔项目会另行拉起 `agent.js` 并占用 `127.0.0.1:7789`，与 systemd 冲突；
> 运行时唯一管理者应保持为 `frps-agent.service`。

```toml
# /etc/frp/frps.toml
transport.heartbeatTimeout = 90

[[httpPlugins]]
name = "nexgate-auth"
addr = "127.0.0.1:7789"
path = "/internal/frps/plugin-<FRPS_PLUGIN_SECRET>"
ops = ["Login", "NewProxy", "CloseProxy", "NewWorkConn", "Ping", "NewUserConn"]
```

完整部署步骤见 [`BAOTA-DEPLOY.md`](BAOTA-DEPLOY.md)。

### 桌面客户端（Windows / macOS）

```powershell
cd desktop
npm install
# Windows: 将 frpc.exe v0.61.0 放到 src-tauri/resources/frpc.exe
# macOS:   将 universal frpc 放到 src-tauri/resources/frpc
npm run tauri dev
```

Windows 构建安装包：

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "C:/secure/nexgate-updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "<key-password>"
npm run tauri build
```

产物：

```text
src-tauri/target/release/bundle/nsis/Nexgate_1.1.1_x64-setup.exe
src-tauri/target/release/bundle/nsis/Nexgate_1.1.1_x64-setup.exe.sig
```

macOS Universal 构建（需在 macOS 上执行，CI 使用 `macos-15-intel`）：

```bash
lipo -create frpc-darwin-arm64 frpc-darwin-amd64 -output desktop/src-tauri/resources/frpc
cd desktop
npx tauri build --target universal-apple-darwin --bundles dmg,app \
  --config src-tauri/tauri.macos.conf.json
```

Apple Silicon 原生构建（CI 使用 `macos-15`）：

```bash
cd desktop
npx tauri build --target aarch64-apple-darwin --bundles dmg,app \
  --config src-tauri/tauri.macos.conf.json
```

产物：

```text
src-tauri/target/universal-apple-darwin/release/bundle/dmg/Nexgate_1.1.1_universal.dmg
src-tauri/target/universal-apple-darwin/release/bundle/macos/Nexgate.app.tar.gz
src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/Nexgate_1.1.1_aarch64.dmg
src-tauri/target/aarch64-apple-darwin/release/bundle/macos/Nexgate.app.tar.gz
```

macOS 构建未使用 Apple Developer ID 签名，首次打开需右键「打开」或在系统设置中允许；
正式分发前应补充 Developer ID 证书与 notarization。

## 更新

客户端默认从 GitHub 读取更新清单：

```text
https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/latest.json
```

清单包含版本、说明、安装包 URL 与 minisign 签名；Windows 使用 NSIS 安装，macOS 使用
`.app.tar.gz` 更新包，客户端校验签名后执行安装。
发布流程见 [`updates/README.md`](updates/README.md)。

## 安全模型

- 密码使用 scrypt + 随机 salt；用户文件权限 `600`；
- 浏览器会话 HttpOnly + SameSite=Lax；客户端使用独立 Bearer Token；
- 设备令牌 30 天有效，可随时撤销；隧道令牌与设备绑定；
- 共享 frps token 不能绕过平台注册代理；
- TOTP 密钥保存在服务端账号文件，恢复码只存 SHA-256；
- TCP 来源 IP 白名单在 frps 插件中校验，HTTP 在 Nginx 站点级校验；
- 管理端所有授权/拒绝事件写入 `audit.jsonl`。

## 已验证

真实环境验证记录见 [`desktop/VERIFICATION.md`](desktop/VERIFICATION.md)，包括：

- P0：共享 token 拒绝、代理越权拒绝、设备撤销后心跳断开；
- P1：0.1.1 → 0.1.5 自动更新链、自动重启、frpc 崩溃恢复、安装/卸载回归；
- P2：TOTP 2FA、IP 白名单、真实 RDP/SMB/MySQL/SSH/OpenTTD、STCP 与 XTCP 跨 NAT。

## 目录

```text
agent.js                 Node.js 控制平面 / 数据网关 / frps 插件
frp-console.html         管理员与用户控制台
login.html               登录页
desktop/                 Tauri 2 Windows / macOS 客户端
updates/                 latest.json、安装包与签名
templates/               frps/systemd/install 模板
```

## 限制

- 生产分发需要 CA 代码签名证书；[`desktop/scripts/sign-windows.ps1`](desktop/scripts/sign-windows.ps1)
  与 [`desktop/tauri.signing.conf.json`](desktop/tauri.signing.conf.json) 已接好；CI 在提供
  `WINDOWS_CERT_PFX` 时执行 Authenticode，未提供时只产出 minisign 更新包，不应对外分发；
- XTCP 的可用性取决于双方 NAT 类型与 UDP 连通性，平台无法保证所有网络都能打洞；
- 当前提供 Windows 与 macOS Universal 客户端；Linux 仅提供服务端与 CLI 配置能力；
  macOS 未使用 Developer ID 签名，正式分发前需补齐签名与 notarization。

## License

GPL-3.0，详见 [`LICENSE`](LICENSE)。

---

Nexgate · 枢纽之门 — *A controlled gate between your services and the public internet.*
