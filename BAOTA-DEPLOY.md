# frps 在「宝塔 Linux 面板」上的部署指南

宝塔面板会带来两个关键差异，直接照搬通用教程容易翻车：

1. **80 / 443 端口被宝塔的 Nginx（或 Apache）占用** —— 若 frps 的 `vhostHTTPPort = 80`，会直接启动失败或抢端口。
2. **宝塔自带一层系统防火墙** —— 除云控制台安全组外，还要在宝塔「安全 → 系统防火墙」里放行端口。

> 结论：在宝塔机上部署 frps，**把 frps 的 vhost 端口改成非标准端口（如 8080/8443），再用宝塔「反向代理」把域名转到该端口**，即可做到「不影响宝塔站点」且「域名无端口访问」。

---

## 0. 三条要记住的规则

| 事项 | 做法 |
| --- | --- |
| 端口冲突 | frps 不要用 80/443；改用 8080/8443，交给宝塔 Nginx 反代 |
| 防火墙 | 云控制台安全组 + 宝塔「安全」防火墙**两层都要放行** |
| 路径 | `frps` → `/usr/local/bin/frps`；`frps.toml` → `/etc/frp/frps.toml`（不要放根目录 / 家目录） |

---

## 1. 上传二进制与配置（用宝塔文件管理 / 终端）

**方式 A：宝塔「终端」执行一键脚本（推荐）**

宝塔左侧菜单 → 终端，把套件里的脚本传上去后执行：

```bash
sudo bash frps-agent/templates/install.sh
```

脚本会自动下载 frp、安装到 `/usr/local/bin/frps`、写入 `/etc/frp/frps.toml`
与 `/etc/systemd/system/frps.service`，并 `systemctl enable --now frps`。

**方式 B：宝塔「文件」手动放置**

1. 从 https://github.com/fatedier/frp/releases 下载 `frp_x.x.x_linux_amd64.tar.gz`（宝塔终端 `arch` 查看架构）。
2. 用宝塔文件管理上传并解压，只保留服务端的 `frps`（可删掉 frpc）。
3. 把 `frps` 移动到 `/usr/local/bin/frps`；`frps.toml` 放到 `/etc/frp/frps.toml`；
   `frps.service` 放到 `/etc/systemd/system/frps.service`（字段见下）。
4. 宝塔文件管理可直接双击 `frps.toml` 编辑。

`frps.service` 关键两行（套件模板已写好）：

```ini
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
Restart=always
```

---

## 2. 关键配置：绕开 80/443 冲突

编辑 `/etc/frp/frps.toml`（与宝塔 Nginx 共存的最小可用示例）：

```toml
bindPort = 7000                 # frpc 连接端口（云+宝塔防火墙放行）

vhostHTTPPort  = 8080           # 不用 80！宝塔 Nginx 占着 80
vhostHTTPSPort = 8443           # 不用 443！宝塔 Nginx 占着 443

auth.method = "token"
auth.token  = "换成高强度随机串"

webServer.addr     = "127.0.0.1"   # 仅本机；要远程看面板再用宝塔反代+SSL
webServer.port     = 7500
webServer.user     = "admin"
webServer.password = "换成强密码"

log.to      = "/var/log/frps.log"
log.level   = "info"
log.maxDays = 7
```

验证配置语法（宝塔终端）：

```bash
/usr/local/bin/frps verify -c /etc/frp/frps.toml
```

启动与状态：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now frps
systemctl status frps
```

---

## 3. 两层防火墙放行（缺一不可）

**第一层 · 云控制台安全组**：腾讯云/阿里云控制台 → 安全组 → 放行
`7000/TCP`（必须）、`8080/8443`（按需）、映射端口段（按需）。

**第二层 · 宝塔防火墙**：宝塔面板 → 左侧「安全」 → 系统防火墙 → 添加端口规则：

| 协议 | 端口 | 用途 |
| --- | --- | --- |
| TCP | 7000 | frpc 连接（必须） |
| TCP | 8080 / 8443 | vhost HTTP/HTTPS 入口 |
| TCP | 20000-20100 | 客户端映射端口段（按需，与 frps.toml `allowPorts` 对应） |
| TCP | 7500 | 管理面板（**建议仅内网，勿对公网放行**） |

若宝塔还启用了系统 `firewalld`，再补一层：

```bash
firewall-cmd --permanent --add-port=7000/tcp
firewall-cmd --permanent --add-port=8080/tcp
firewall-cmd --reload
firewall-cmd --list-ports
```

> 宝塔面板默认占用 `8888`（面板端口）；部署前可用
> `netstat -tlnp | grep :8080` 确认目标端口空闲。

---

## 4. 域名无端口访问：用宝塔「反向代理」

目标：用户访问 `https://app.example.com`（80/443 由宝塔 Nginx 处理），Nginx 再转发给 frps 的 8080。

1. 宝塔面板 →「网站」→ 添加站点（纯静态即可）→ 绑定域名 `app.example.com`。
2. 该站点 →「设置」→「反向代理」→ 添加：
   - 代理目录/名称：`frp-app`
   - 目标 URL：`http://127.0.0.1:8080`
3. 需要 HTTPS 时，在该站点「SSL」一键申请证书，并开启「强制 HTTPS」。

流程：

```
浏览器 ──443/80──▶ 宝塔 Nginx ──反代 8080──▶ frps ──隧道──▶ 内网服务
```

> frpc 侧对应该域名的 `http`/`https` 代理，`customDomains` 填 `app.example.com`。

---

## 5. 开机自启 / 守护的三种方式（宝塔环境）

| 方式 | 说明 | 推荐度 |
| --- | --- | --- |
| **systemd**（`frps.service`） | 最稳，`systemctl enable --now frps` 即开机自启 | ★★★（推荐） |
| 宝塔「进程守护管理器」插件 | 图形化守护，Fork/进程名填 `frps`，命令填绝对路径 | ★★ |
| 宝塔「计划任务」Shell | 每分钟检测并拉起（兜底） | ★ |

计划任务兜底脚本示例（宝塔 → 计划任务 → Shell 脚本，周期 1 分钟）：

```bash
systemctl is-active --quiet frps || systemctl start frps
```

> 建议只选一种，避免 systemd 与守护插件同时拉起导致抢端口。

---

## 6. 用管理页真实启停（可选）

把套件里的 `frps-agent` 跑在宝塔机上，即可在 `frp-console.html`「服务端运维」里点按钮真实控制：

```bash
# 宝塔终端后台运行（或纳入 systemd / 进程守护管理器）
nohup node /root/frps-agent/agent.js > /var/log/frps-agent.log 2>&1 &
# 或
nohup python3 /root/frps-agent/agent.py > /var/log/frps-agent.log 2>&1 &
```

代理默认监听 `127.0.0.1:7789`，**仅本机**；若管理页不在同一台机器，请改端点并设置 `AGENT_TOKEN`，切勿把 7789 直接暴露公网。

---

## 7. 排错速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| frps 启动即退出 / Address already in use | 用了 80/443 被 Nginx 占 | 改 `vhostHTTPPort/HTTPSPort` 为 8080/8443 |
| 外网连不上 7000 | 云安全组或宝塔防火墙未放行 | 两层都放行 7000/TCP |
| 域名访问 502 | 反代目标端口写错 / frps 未起 | 反代指向 `127.0.0.1:8080`，确认 frps 运行 |
| 宝塔站点打不开 | frps 抢了 80/443 | 恢复 frps 非 80/443 配置并重启 |
| 配置文件不生效 | 旧版 .ini 语法或路径写错 | v0.52.0+ 用 `.toml`；确认 `-c` 路径 |

---

## 8. 宝塔「项目」页要建什么？（Node项目 / Python项目）

宝塔的「项目」（PHP/Java/Node/Go/Python/反向代理/HTML）是给**常驻 Web 应用**用的，
分清楚三件事，就不会误建：

| 目标 | 该不该建宝塔「项目」 | 正确做法 |
| --- | --- | --- |
| 跑 **frps** 服务端 | ❌ 不要 | 用 systemd / `install.sh`（命令行后台服务，不是 Web 项目） |
| 跑 **frps-agent** 本地控制代理 | ✅ 要（它是常驻 HTTP 服务） | 建 **Node项目** 或 **Python项目**（二选一） |
| 部署 **frp-console.html** 管理页 | ✅ 可选 | 建 **HTML项目**（静态站点）或直接浏览器打开文件 |

> 结论：你在「Python项目」页看到的入口，**用来托管 frps-agent**，不是用来跑 frps 的。

### 8.1 方案 A：建 **Node项目** 跑 frps-agent（推荐）

宝塔：网站 → Node项目 → 添加 Node 项目。字段填法：

| 字段 | 填写值 |
| --- | --- |
| 项目名称 | `frps-agent` |
| 项目路径 | 上传解压后的目录，如 `/root/frps-agent` |
| 启动文件 / 启动选项 | `agent.js`（自定义启动命令：`node agent.js`） |
| 项目端口 | `7789` |
| Node 版本 | 选已安装的 **LTS**（v18 / v20） |
| 运行用户 | **必须填 `root`**（见下方⚠️） |
| 包管理器 | 无（**零依赖**，不需要 npm install） |
| 环境变量 | `FRPS_BIN=/usr/local/bin/frps`、`FRPS_CONFIG=/etc/frp/frps.toml`、`FRPS_SERVICE=frps` |
| 开机启动 / 进程守护 | 勾选 |

### 8.2 方案 B：建 **Python项目** 跑 frps-agent

宝塔：网站 → Python项目 → 添加项目。字段填法：

| 字段 | 填写值 |
| --- | --- |
| 项目名称 | `frps-agent` |
| Python 环境 / 版本 | 系统默认 `python3`（无需装依赖；也可用面板 Python 管理器建个 venv） |
| 项目路径 | 上传解压后的目录，如 `/root/frps-agent` |
| 启动方式 | 「启动文件」→ `agent.py`（或自定义启动命令 `python3 agent.py`） |
| 启动命令 | `python3 agent.py` |
| 项目端口 | `7789` |
| 运行用户 | **必须填 `root`**（见下方⚠️） |
| 依赖文件 / 模块 | 无（**只用标准库**） |
| 环境变量 | `FRPS_BIN=/usr/local/bin/frps`、`FRPS_CONFIG=/etc/frp/frps.toml`、`FRPS_SERVICE=frps` |
| 开机启动 / 进程守护 | 勾选 |

### ⚠️ 关键：运行用户必须是 root

frps-agent 的作用是 **spawn `frps` 进程** 并调用 **`systemctl`**。宝塔「项目」默认用 `www`
用户运行，`www` 既无权限启停进程、也无法调用 systemctl，会出现「进程控制无效 / 启动失败」。
因此 frps-agent 的运行用户要设为 **root**。

> 只想省事的话，其实可以不建宝塔项目，直接用 systemd 常驻 frps-agent（见下）：
> ```ini
> # /etc/systemd/system/frps-agent.service
> [Unit]
> Description=frps local control agent
> After=network.target
> [Service]
> Type=simple
> User=root
> Environment=FRPS_BIN=/usr/local/bin/frps
> Environment=FRPS_CONFIG=/etc/frp/frps.toml
> ExecStart=/usr/bin/node /root/frps-agent/agent.js
> Restart=always
> [Install]
> WantedBy=multi-user.target
> ```
> `systemctl daemon-reload && systemctl enable --now frps-agent`

### 8.3 部署 frp-console.html 管理页（HTML项目）

管理页是纯静态单文件，两种方式：

1. **本地直接打开**：把 `frp-console.html` 下载到电脑，双击浏览器打开（最省事）。
2. **宝塔 HTML项目**：网站 → HTML项目 → 添加，项目路径放 `frp-console.html`，绑定域名即可公网访问。
   - 若管理页要调用 agent（`127.0.0.1:7789`），**管理页和 agent 必须在同一台机器**上（浏览器访问 `127.0.0.1` 指的是访客自己的电脑）。
   - agent 默认只监听 `127.0.0.1`；跨机使用请改绑定地址并**务必设置 `AGENT_TOKEN`**、限制来源 IP，不要裸奔在公网。

### 8.4 端口放行（复述）

无论用哪种方式，`7789`（agent，建议仅本机/内网）与 `7000`（frps，
必须）都要在 **云安全组 + 宝塔「安全」防火墙**两层放行。
