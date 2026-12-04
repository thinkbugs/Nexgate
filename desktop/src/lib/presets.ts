import type { Preset } from "./types";

export const PRESETS: Preset[] = [
  { id: "web", name: "Web 应用", desc: "任意 HTTP 服务，获得 HTTPS 域名", kind: "http", port: 3000, category: "常用", risk: "green", icon: "globe" },
  { id: "jellyfin", name: "Jellyfin", desc: "家庭影音服务器", kind: "http", port: 8096, category: "媒体与 NAS", risk: "green", icon: "play" },
  { id: "emby", name: "Emby", desc: "家庭影音服务器", kind: "http", port: 8096, category: "媒体与 NAS", risk: "green", icon: "play" },
  { id: "homeassistant", name: "Home Assistant", desc: "智能家居控制台", kind: "http", port: 8123, category: "媒体与 NAS", risk: "green", icon: "home" },
  { id: "nextcloud", name: "Nextcloud", desc: "私有云盘", kind: "http", port: 80, category: "媒体与 NAS", risk: "green", icon: "cloud" },
  { id: "dsm", name: "群晖 DSM", desc: "群晖 NAS 管理界面", kind: "http", port: 5000, category: "媒体与 NAS", risk: "green", icon: "nas" },
  { id: "qnap", name: "威联通 QTS", desc: "威联通 NAS 管理界面", kind: "http", port: 8080, category: "媒体与 NAS", risk: "green", icon: "nas" },
  { id: "grafana", name: "Grafana", desc: "监控与可视化面板", kind: "http", port: 3000, category: "数据库与开发", risk: "green", icon: "chart" },
  { id: "portainer", name: "Portainer", desc: "Docker 管理界面", kind: "http", port: 9000, category: "数据库与开发", risk: "green", icon: "box" },
  { id: "rdp", name: "Windows 远程桌面", desc: "RDP，公网 TCP 端口", kind: "tcp", port: 3389, category: "远程办公", risk: "amber", icon: "desktop", note: "RDP 直接暴露公网有暴力破解风险，建议使用强密码并限制访问来源。" },
  { id: "ssh", name: "SSH", desc: "Linux / 网络设备 SSH", kind: "tcp", port: 22, category: "远程办公", risk: "amber", icon: "terminal", note: "建议禁用密码登录，仅使用密钥，并限制来源 IP。" },
  { id: "vnc", name: "VNC", desc: "跨平台远程桌面", kind: "tcp", port: 5900, category: "远程办公", risk: "amber", icon: "desktop", note: "VNC 协议本身加密较弱，建议只在可信网络使用。" },
  { id: "winrm", name: "WinRM", desc: "Windows 远程管理", kind: "tcp", port: 5985, category: "远程办公", risk: "amber", icon: "terminal" },
  { id: "sftp", name: "SFTP", desc: "基于 SSH 的文件传输", kind: "tcp", port: 22, category: "远程办公", risk: "amber", icon: "folder" },
  { id: "minecraft", name: "Minecraft Java", desc: "Java 版游戏服务器", kind: "tcp", port: 25565, category: "游戏", risk: "amber", icon: "game" },
  { id: "minecraft-bedrock", name: "Minecraft Bedrock", desc: "基岩版游戏服务器", kind: "udp", port: 19132, category: "游戏", risk: "amber", icon: "game" },
  { id: "palworld", name: "Palworld", desc: "幻兽帕鲁服务器", kind: "udp", port: 8211, category: "游戏", risk: "amber", icon: "game" },
  { id: "valheim", name: "Valheim", desc: "英灵神殿服务器", kind: "udp", port: 2456, category: "游戏", risk: "amber", icon: "game" },
  { id: "fivem", name: "FiveM", desc: "GTA V 角色扮演服务器", kind: "tcp", port: 30120, category: "游戏", risk: "amber", icon: "game" },
  { id: "rust", name: "Rust", desc: "Rust 游戏服务器", kind: "udp", port: 28015, category: "游戏", risk: "amber", icon: "game" },
  { id: "mysql", name: "MySQL", desc: "数据库，高风险", kind: "tcp", port: 3306, category: "数据库与开发", risk: "red", icon: "database", note: "数据库直接暴露公网风险极高，建议仅内网或 VPN 访问。" },
  { id: "postgres", name: "PostgreSQL", desc: "数据库，高风险", kind: "tcp", port: 5432, category: "数据库与开发", risk: "red", icon: "database", note: "数据库直接暴露公网风险极高，建议仅内网或 VPN 访问。" },
  { id: "sqlserver", name: "SQL Server", desc: "数据库，高风险", kind: "tcp", port: 1433, category: "数据库与开发", risk: "red", icon: "database", note: "数据库直接暴露公网风险极高，建议仅内网或 VPN 访问。" },
  { id: "mongodb", name: "MongoDB", desc: "数据库，高风险", kind: "tcp", port: 27017, category: "数据库与开发", risk: "red", icon: "database", note: "数据库直接暴露公网风险极高，建议仅内网或 VPN 访问。" },
  { id: "redis", name: "Redis", desc: "缓存，高风险", kind: "tcp", port: 6379, category: "数据库与开发", risk: "red", icon: "database", note: "未授权的 Redis 极易被入侵，建议仅内网访问。" },
  { id: "smb", name: "SMB 文件共享", desc: "不推荐公网暴露", kind: "tcp", port: 445, category: "媒体与 NAS", risk: "red", icon: "folder", note: "SMB 公网暴露有勒索软件风险，强烈建议使用 VPN。" },
  { id: "rtsp", name: "摄像头 RTSP", desc: "RTSP 视频流", kind: "tcp", port: 554, category: "摄像头与网络", risk: "amber", icon: "camera" },
  { id: "onvif", name: "摄像头 HTTP", desc: "摄像头 Web 管理", kind: "http", port: 80, category: "摄像头与网络", risk: "green", icon: "camera" },
  { id: "wireguard", name: "WireGuard", desc: "VPN 服务", kind: "udp", port: 51820, category: "摄像头与网络", risk: "amber", icon: "network" },
  { id: "openvpn", name: "OpenVPN", desc: "VPN 服务", kind: "udp", port: 1194, category: "摄像头与网络", risk: "amber", icon: "network" },
  { id: "custom-tcp", name: "自定义 TCP", desc: "任意 TCP 服务", kind: "tcp", port: 8080, category: "自定义", risk: "amber", icon: "plug" },
  { id: "custom-udp", name: "自定义 UDP", desc: "任意 UDP 服务", kind: "udp", port: 8080, category: "自定义", risk: "amber", icon: "plug" },
];

export const CATEGORIES = ["常用", "远程办公", "媒体与 NAS", "游戏", "数据库与开发", "摄像头与网络", "自定义"];

export const PRESET_BY_ID = Object.fromEntries(PRESETS.map((p) => [p.id, p]));

export const RISK_LABEL: Record<string, string> = {
  green: "常规",
  amber: "需谨慎",
  red: "高风险",
};
