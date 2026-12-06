# Windows 客户端 v0.1 验证记录

日期：2026-12-04
环境：Windows 11 x64（本机 Tauri native window）↔ 腾讯云 Lighthouse `106.52.35.68`（frps 0.61.0 / Nginx / Node agent）

## 结果矩阵

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| Tauri 原生窗口启动 | PASS | 自定义 titlebar、登录页、托盘应用启动 |
| 管理员登录 | PASS | 客户端 `/api/client/v1/login` 成功；窗口进入「我的服务」 |
| 凭据恢复 | PASS | 关闭并重新构建/启动客户端后自动恢复管理员会话 |
| 服务模板选择 | PASS | 常用/远程办公/媒体/游戏/数据库/摄像头/自定义分类与风险标签 |
| 本机端口探测 | PASS | 18080 返回「端口可连接」 |
| 创建 Web 服务 + 自动证书 | PASS | `web.uu.tingxin.love`，Let's Encrypt CN 正确，有效期至 2027-03-04 |
| frpc 子进程启动 | PASS | 客户端显示 PID；frps 侧出现代理 `web-web` |
| HTTPS 全链路（腾讯云侧访问） | PASS | 腾讯云 TAT `curl https://web.uu...` 返回本机 HTML 200 |
| 创建 TCP 服务 | PASS | 本机 2222 → 平台分配 remotePort 20000 |
| TCP 全链路（腾讯云侧访问） | PASS | 腾讯云 TAT Python socket 返回 `ECHO:hello-from-tencent` |
| 在线状态与流量 | PASS | 客户端显示在线、今日流量、证书到期时间 |
| 删除 Web 服务 | PASS | 客户端回到 1 个服务；平台移除 Nginx/证书 |
| 删除 TCP 服务 | PASS | 客户端回到空状态；远程端口释放 |
| 平台最终状态 | PASS | `/api/domains` 0、`/api/proxies` 0、`/api/clients` 0 |
| 未登录访问控制台 | PASS（平台既有） | `/frp-console.html` 302 到登录页 |
| 普通用户角色隔离 | PASS（平台既有） | 之前已验证：admin API 403、只返回自己的站点 |
| 设置保存 / 托盘 / 自启 | NOT RUN | v0.1 已接 UI 与插件，未做真实重启验证 |
| 安装包构建 | PASS | NSIS `Tingxin FRP_0.1.0_x64-setup.exe`，约 7.29 MiB；release portable exe 约 13.5 MB |
| release 便携版启动 | PASS | `target/release/tingxin-frp-desktop.exe`，`tauri://localhost` bundled assets；恢复登录并显示设置页 |
| 安装包安装/卸载 | NOT RUN | 安装包已生成，未在本机执行安装/卸载回归 |
| 代码签名 / SmartScreen | NOT IMPLEMENTED | v0.1 未签名 |
| 自动更新 | NOT IMPLEMENTED | 后续 |
| frps 用户级授权插件 | PASS | P0 已部署；共享 token 直连被拒，见下方 P0 记录 |
| RDP/SSH/SMB/数据库真实服务 | PASS | 见 P2 章节：RDP、SMB、MySQL、SSH、OpenTTD 真实服务矩阵 |

## P0 授权与撤销（2026-12-04）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 仅共享 frps token、无平台令牌 | PASS | frps `register control error: 客户端未携带平台授权令牌...` |
| 非登记代理名 | PASS | `new proxy [evil-p0] error: 代理名称未在平台登记` |
| 非登记远程端口 | PASS | `remote port mismatch`，代理创建失败 |
| 设备令牌 + 隧道令牌 | PASS | 代理 `t-70012b1a` 注册成功，公网 20003 返回 `ECHO:BEFORE-REVOKE` |
| 管理端设备列表 | PASS | `/api/devices` 返回设备、用户、IP、到期、撤销状态 |
| 管理端授权审计 | PASS | `/api/audit` 显示 allow/deny、原因、用户/设备/proxy |
| 撤销设备（新连接） | PASS | 撤销后 client API 401，frpc 重连被拒 `设备令牌无效或已被撤销` |
| 撤销设备（既有连接） | PASS | 撤销后 3.3 秒心跳被拒；frpc `Pong message contains error`；代理 `offline`；20003 `ECONNREFUSED` |
| 撤销审计归属 | PASS | `frps_ping` deny 记录包含 `@admin · device-tauri-test` |
| 心跳参数 | PASS | 生成的 frpc 配置含 `heartbeatInterval = 10`、`heartbeatTimeout = 30` |
| P0 UI 截图 | PASS | `desktop/p0-devices-audit.png` |
| 默认域名切换 | PASS | `https://nexgate.yunti.uno` 证书 CN 正确、登录页 200；站点后缀 `n.yunti.uno` |
| P0 测试清理 | PASS | 测试隧道已删除；`clientCounts=0`、`tunnels=0`、`domains=0` |

P0 撤销语义：客户端 App 每 5 秒轮询，收到 401 会立即停止 frpc；服务端以 10 秒心跳为兜底，
撤销后最迟下一次心跳断开，无法继续通过旧工作连接转发。

## P1 更新、签名、安装与崩溃恢复（2026-12-04）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 更新清单公网可读 | PASS | `GET /updates/latest.json` 200；安装包 7.67 MiB，`application/octet-stream` |
| 更新包签名 | PASS | Tauri 生成 `.sig`；清单含签名；上传后 sha256 与本地一致 |
| 自动更新 0.1.1 → 0.1.2 | PASS | 客户端横幅显示 v0.1.2，下载并安装 |
| 连续升级 → 0.1.5 | PASS | 0.1.2 → 0.1.3 → 0.1.4 → 0.1.5 均完成 |
| 更新后自动重启 | PASS | 0.1.4 中的重启助手在安装完成后自动拉起 0.1.5（PID 10664） |
| frpc 崩溃恢复 | PASS | 强杀 frpc 后守护线程拉起新 PID 20320；代理恢复 online，公网返回 `ECHO:AFTER-KILL-3` |
| 并发启动去重 | PASS | 0.1.3 增加启动锁；0.1.5 登录自动连接后仅 1 个 frpc |
| Authenticode 签名 | PASS（测试证书） | `Get-AuthenticodeSignature Status=Valid`，`CN=Tingxin FRP Test`；生产需 CA 证书 |
| 静默安装 | PASS | 安装到 `%LOCALAPPDATA%\Tingxin FRP`，版本 0.1.1，开始菜单快捷方式与卸载项存在 |
| 静默卸载 | PASS | 安装目录、开始菜单快捷方式、HKCU 卸载项均移除 |
| 卸载数据清理 | PARTIAL | 默认保留 `%APPDATA%\love.tingxin.frp.desktop` 与 Windows 凭据；卸载器支持 `/DELETEAPPDATA`，凭据需先退出登录 |
| 更新服务端清理 | PASS | 服务端仅保留 0.1.5 安装包/签名/清单；`tunnels=0`、`domains=0` |
| 生产证书 / SmartScreen | NOT DONE | 测试使用自签名证书并临时信任；正式分发必须换 CA 代码签名证书 |

P1 更新链路：`tauri-plugin-updater` 校验 minisign 签名；NSIS 静默/passive 安装；安装前部署
独立 PowerShell 重启助手，等待文件版本变为目标版本后重新启动，避免安装器终止进程后不拉起。
更新失败或签名不匹配时客户端不会执行安装。

## P2 安全与真实服务（2026-12-04）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 2FA 绑定 | PASS | 生成 secret/otpauth，输入 TOTP 启用；返回 8 个一次性恢复码 |
| 2FA 登录 | PASS | 无验证码 401 `need2fa=true`；使用下一时间窗 TOTP 登录 200 |
| 2FA 防重放 | PASS | 同一 TOTP 第二次登录 401 |
| 2FA 管理 | PASS | 校验密码+验证码关闭；管理员 `reset2fa` 后可直接登录 |
| IP 白名单（TCP） | PASS | 白名单仅 `127.0.0.1`：本机直连公网端口 `ECONNRESET`，服务器侧返回 `ALLOWED:SERVER` |
| 真实 MySQL | PASS | 8.4.11 初始握手，协议版本 10 |
| 真实 RDP | PASS | 服务器侧收到 `030000130ed0000012340002` |
| 真实 SMB/NAS | PASS | 服务器侧收到 SMB2 `fe534d42` 响应 |
| STCP | PASS | 所有者+访问端双 frpc，访问端 10088 返回 `ALLOWED:STCP` |
| XTCP | PASS | 服务器侧 Linux frpc visitor 跨 NAT 打洞成功，返回 `XTCP:FROM-SERVER` |
| SSH 真实服务 | PASS | OpenSSH for Windows 10.4 监听 2222，隧道返回 `SSH-2.0-OpenSSH_for_Windows_10.4` |
| 游戏端口真实服务 | PASS | OpenTTD 15.3 dedicated 监听 3979，UDP 发现包经隧道返回 `030001` |
| HTTP IP 白名单 | PASS | 白名单站点：本机 HTTPS 403；服务器侧 HTTPS 200 `NEXGATE_ALLOW_OK` |
| 2FA Web UI | PASS | 控制台「两步验证」模态可打开、生成 secret 与 otpauth URI，状态文案正确 |
| V1.1.0 最终安装 | PASS | 静默安装版本 1.1.0；Nexgate 图标/品牌/开始菜单/卸载项正确；GitHub Release 已发布 |

P2 说明：2FA 使用 SHA1/6 位/30 秒 TOTP，恢复码只存 SHA-256，成功使用后即失效；同一时间步
不可重复登录。IP 白名单支持 IPv4/CIDR，TCP 由 frps `NewUserConn` 校验，HTTP 由站点 Nginx
`allow/deny` 校验。STCP 与 XTCP 均已端到端验证；XTCP 仍受双方 NAT 类型影响，不能保证所有网络可打洞。
0.1.5 安装包用自签名证书验证过 Authenticode；0.2.0 只含 minisign 更新签名，正式分发前
需用 CA 证书重新构建。

## 关键原始输出

- `web.uu.tingxin.love` 证书：
  `subject=CN=web.uu.tingxin.love`，`notAfter=Mar 4 03:27:15 2027 GMT`
- 腾讯云访问 HTTPS 返回：
  `Tingxin FRP Desktop OK` / `Windows client -> frps -> HTTPS domain`
- 腾讯云访问 TCP 20000 返回：
  `b'ECHO:hello-from-tencent'`
- 删除后平台：
  `domains=[]`、`proxies=[]`、`clients=[]`
- P0 撤销链路：
  `2026-12-04T05:11:10Z device_revoke`
  `2026-12-04T05:11:13Z frps_ping deny 设备令牌无效或已被撤销`
  frpc：`Pong message contains error: 设备令牌无效或已被撤销`
  dashboard：`t-70012b1a status=offline lastCloseTime=12-04 13:11:13`
  公网 20003：`ECONNREFUSED`
- P0 最终状态：
  `clientCounts=0`、`proxyTypeCount.tcp=0`、`tunnels.json=0`、`domains.json=0`
- P1 更新清单：
  `latest.json version=0.1.5`，`Tingxin-FRP_0.1.5_x64-setup.exe` 8,042,072 bytes
- P1 自动重启：
  `0.1.5` 安装后进程 `tingxin-frp-desktop PID 10664` 自动出现，随后 `frpc PID 19848` 自动连接
- P1 崩溃恢复日志：
  `[client] frpc 已退出` → `[client] 自动重启 frpc pid=20884` → `start proxy success`
- P1 安装/卸载：
  安装后 `dirExists=True`、`shortcutExists=True`、`uninstallEntry=True`；
  卸载后 `dirExists=False`、`shortcutExists=False`、`uninstallEntry=False`
- P1 签名：
  `Status=Valid`，`Subject=CN=Tingxin FRP Test, O=Tingxin`，时间戳 DigiCert
- P2 2FA：
  `{"enable":true,"loginWithNext":200,"reset2fa":true,"loginAfterReset":200}`
  无验证码：`401/true`；同一验证码重放：`401`
- P2 白名单：
  本机 `ECONNRESET`；服务器侧 `b'ALLOWED:SERVER'`
- P2 真实服务：
  `MYSQL proto=10 version=8.4.11`
  `RDP reply=030000130ed0000012340002`
  `SMB reply=00000048fe534d42`
- P2 STCP：
  `ALLOWED:STCP`
- P2 XTCP：
  服务器 visitor `establishing nat hole connection successful`；访问端返回 `b'XTCP:FROM-SERVER'`

## 测试安全注记

自动化 UI 验证期间曾误触创建一个临时 RDP 预设（公网 20000 → 本机 3389），未进行任何实际 RDP
登录测试。发现后已立即停止 frpc、删除隧道并重启 frps 关闭残留连接；最终服务端恢复为
`domains=[]`、`tunnels=[]`、`proxies=[]`、`clients=[]`。本机 RDP 服务仍监听 3389，但已无公网
映射。该事件也说明 frps 用户级授权插件和更严格的创建确认是正式版 P0。

## 结论

Windows 客户端已打通“本机服务 → frpc → frps → 自定义 HTTPS 域名 / 公网 TCP 端口”的真实链路，
且删除服务能回收 Nginx、证书与隧道记录。P0 授权/撤销与 P1 更新/崩溃恢复/安装卸载已实测；
V1.1.0 已完成 P2 真实服务矩阵、IP allowlist、STCP/XTCP 与 2FA；正式对外前仍需 CA 代码签名证书。

## 运维修复：宝塔重复 Node 项目（2026-12-04）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 故障定位 | PASS | 宝塔 `frps_agent` Node 项目与 systemd 同时拉起 `agent.js`，项目日志 `EADDRINUSE 127.0.0.1:7789` |
| 唯一运行者 | PASS | 删除宝塔 `frps_agent` 项目；`frps-agent.service` active，7789 仅 1 个监听 PID |
| 站点配置恢复 | PASS | 删除项目会连带移除站点 Nginx 与证书目录，已从 `/root/nexgate-backup-20261204` 恢复 |
| 服务健康 | PASS | `curl http://127.0.0.1:7789/api/health` → `{"ok":true,...}` |
| 新域名 | PASS | `https://nexgate.yunti.uno/login.html` → 200，证书校验通过 |
| 旧域名重定向 | PASS | `https://frp.tingxin.love/login.html` → 301 `https://nexgate.yunti.uno/login.html` |

结论：服务端运行时固定由 systemd 管理；宝塔仅保留 Nginx 站点与证书。后续不要在宝塔中重新创建
`frps_agent` Node 项目。

## macOS Universal 客户端（2026-12-06）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 运行时适配 | PASS | frpc 路径、设备名、User-Agent、系统凭据与界面平台标签已跨平台化 |
| CI 构建 | PASS | GitHub Actions run #3，`macos-15-intel`，11m 6s |
| 内置 frpc 架构 | PASS | `lipo -info`：`x86_64 arm64` |
| 应用构建 | PASS | `universal-apple-darwin`，`Nexgate.app` 61.53 MiB |
| DMG | PASS | `Nexgate_1.1.1-macos-universal.dmg` 22,708,002 bytes，SHA-256 `300d7ee2...8158fe` |
| 更新包 | PASS | `Nexgate_1.1.1-macos.app.tar.gz` 22,843,983 bytes，minisign 签名已生成 |
| GitHub Release | PASS | `v1.1.1-macos`，DMG / app.tar.gz / .sig 均上传 |
| 更新清单 | PASS | `updates/latest.json` 增加 `darwin-aarch64` 与 `darwin-x86_64` |
| macOS 真机启动 | NOT RUN | 当前环境无 Mac，未做真机 UI / frpc 连接验证 |
| Developer ID / notarization | NOT DONE | 当前为 ad-hoc 签名，首次打开需手动允许 |

结论：macOS 安装包已构建并发布，架构与签名链路通过；正式对外分发前需在真机完成启动、登录、
frpc 隧道与自动更新验证，并补充 Apple Developer ID 与 notarization。

### Apple Silicon 原生构建（2026-12-06）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| 运行器 | PASS | `macos-15`，`uname -m` = `arm64`，GitHub Actions run #1 |
| 构建目标 | PASS | `aarch64-apple-darwin`，原生 arm64，不再经过 universal |
| DMG | PASS | `Nexgate_1.1.1-macos-arm64.dmg` 11,433,951 bytes，SHA-256 `143ec6ff...a4b2e5` |
| 更新包 | PASS | `Nexgate_1.1.1-macos-arm64.app.tar.gz` 11,300,826 bytes，minisign 签名已生成 |
| 更新清单 | PASS | `darwin-aarch64` 已指向 arm64 包；`darwin-x86_64` 保留 Universal |
| 官网下载 | PASS | macOS 主按钮指向 arm64 DMG，另提供 Intel / Universal DMG |
| macOS 真机启动 | NOT RUN | 当前环境无 Mac，未做真机 UI / frpc 连接验证 |
| Developer ID / notarization | NOT DONE | 当前为 ad-hoc 签名，首次打开需手动允许 |

结论：Apple Silicon 原生包已构建并发布，体积约为 Universal 的一半；真机验证与正式签名仍待完成。
