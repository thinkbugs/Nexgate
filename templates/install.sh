#!/usr/bin/env bash
# =============================================================================
# frps 一键部署脚本（Linux / systemd）—— 腾讯云轻量应用服务器等
#   用法：sudo bash install.sh
#   可选环境变量：
#     FRP_VERSION   指定 frp 版本（默认 v0.61.0）
#     FRP_ARCH      指定架构   （默认自动探测 amd64 / arm64）
#   离线安装（GitHub 下载失败时）：
#     先在本地下载 frp_0.61.0_linux_amd64.tar.gz 上传到服务器，然后：
#     sudo bash install.sh /path/to/frp_0.61.0_linux_amd64.tar.gz
# =============================================================================
set -euo pipefail

FRP_VERSION="${FRP_VERSION:-v0.61.0}"
BIN_DIR="/usr/local/bin"
CFG_DIR="/etc/frp"
SERVICE_FILE="/etc/systemd/system/frps.service"
OFFLINE_TARBALL="${1:-}"

need_root() { if [ "$(id -u)" -ne 0 ]; then echo "请用 root 或 sudo 运行"; exit 1; fi; }
need_root

# ---- 探测架构 ---------------------------------------------------------------
detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    armv7l|armv7) echo "arm" ;;
    *) echo "amd64" ;;
  esac
}
FRP_ARCH="${FRP_ARCH:-$(detect_arch)}"
TARBALL="frp_${FRP_VERSION#v}_linux_${FRP_ARCH}.tar.gz"
URL="https://github.com/fatedier/frp/releases/download/${FRP_VERSION}/${TARBALL}"

echo ">> frp 版本: ${FRP_VERSION}  架构: linux_${FRP_ARCH}"

# ---- 依赖 -------------------------------------------------------------------
if command -v apt-get >/dev/null 2>&1; then apt-get update -qq && apt-get install -y -qq curl tar >/dev/null;
elif command -v yum >/dev/null 2>&1; then yum install -y -q curl tar >/dev/null; fi

# ---- 下载并解压 -------------------------------------------------------------
TMP="$(mktemp -d)"

GH_URL="https://github.com/fatedier/frp/releases/download/${FRP_VERSION}/${TARBALL}"
# GitHub 直连失败时依次回退的国内加速镜像（失效可自行替换/增删）
MIRRORS=(
  "https://ghfast.top/${GH_URL}"
  "https://gh-proxy.com/${GH_URL}"
  "https://ghproxy.net/${GH_URL}"
)

if [ -n "${OFFLINE_TARBALL}" ] && [ -f "${OFFLINE_TARBALL}" ]; then
  echo ">> 离线模式：使用本地包 ${OFFLINE_TARBALL}"
  cp "${OFFLINE_TARBALL}" "${TMP}/${TARBALL}"
else
  ok=0
  for u in "${GH_URL}" "${MIRRORS[@]}"; do
    echo ">> 尝试下载 ${u}"
    if curl -fL --connect-timeout 10 --retry 1 "${u}" -o "${TMP}/${TARBALL}"; then
      ok=1; break
    fi
    echo ">> 该源下载失败，切换下一个源..."
  done
  if [ "${ok}" -ne 1 ]; then
    echo "!! 所有下载源均失败（国内服务器直连 GitHub 常见）。"
    echo "!! 解决办法：在本地电脑下载 ${TARBALL}"
    echo "!!   ${GH_URL}"
    echo "!! 上传到服务器任意目录后执行："
    echo "!!   sudo bash install.sh /path/to/${TARBALL}"
    exit 1
  fi
fi
tar -xzf "${TMP}/${TARBALL}" -C "${TMP}"
SRC="${TMP}/frp_${FRP_VERSION#v}_linux_${FRP_ARCH}"

# ---- 安装二进制 -------------------------------------------------------------
install -m 0755 "${SRC}/frps" "${BIN_DIR}/frps"
echo ">> 已安装 ${BIN_DIR}/frps"

# ---- 安装配置（不覆盖已有） -------------------------------------------------
mkdir -p "${CFG_DIR}"
if [ -f "${CFG_DIR}/frps.toml" ]; then
  echo ">> ${CFG_DIR}/frps.toml 已存在，跳过（保留现有配置）"
else
  if [ -f "$(dirname "$0")/frps.toml" ]; then
    cp "$(dirname "$0")/frps.toml" "${CFG_DIR}/frps.toml"
  elif [ -f "${SRC}/frps.toml" ]; then
    cp "${SRC}/frps.toml" "${CFG_DIR}/frps.toml"
  fi
  echo ">> 已写入 ${CFG_DIR}/frps.toml（请修改 auth.token 与 webServer.password）"
fi

# ---- 安装 systemd 单元 ------------------------------------------------------
if [ -f "$(dirname "$0")/frps.service" ]; then
  cp "$(dirname "$0")/frps.service" "${SERVICE_FILE}"
else
  cat > "${SERVICE_FILE}" <<'UNIT'
[Unit]
Description=frp server (frps)
After=network.target syslog.target
Wants=network.target

[Service]
Type=simple
User=root
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
Restart=always
RestartSec=5s
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
UNIT
fi
systemctl daemon-reload
systemctl enable --now frps
echo ">> 已启动 frps 服务"

# ---- 清理 -------------------------------------------------------------------
rm -rf "${TMP}"

# ---- 放行提示 ---------------------------------------------------------------
cat <<'NOTE'

============================ 端口放行提醒 ============================
需要放行（云控制台防火墙 + 系统内防火墙两层都要配置）：
  7000/TCP          frpc 连接端口（必须）
  80/443/TCP        域名 / HTTP(S) 反代入口（按需）
  20000-20100/TCP   客户端映射端口范围（按需，与 frps.toml allowPorts 对应）
  7500/TCP          管理面板（建议仅内网，勿对公网放行）

系统内防火墙示例：
  firewalld: firewall-cmd --permanent --add-port=7000/tcp && firewall-cmd --reload
  ufw:       ufw allow 7000/tcp

查看状态：systemctl status frps
实时日志：journalctl -u frps -f
=====================================================================
NOTE

echo ">> 部署完成。"
