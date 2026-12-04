#!/usr/bin/env node
/**
 * Nexgate Agent — 服务端本地控制与数据网关（零依赖，Node.js >= 14）
 * ---------------------------------------------------------------
 * - 通过 systemd 管理 frps（状态 / 启动 / 停止 / 重启 / 开机自启）
 * - 服务端代理 frps Dashboard API（127.0.0.1:7500），向前端提供真实数据
 * - 解析 frps 日志（客户端身份、事件、实时日志）
 * - 采集全局流量快照，提供 24h / 7d / 30d 趋势
 * - 域名台账：DNS 解析与 TLS 证书校验
 * - 读取 / 校验 / 保存 frps.toml
 *
 * 启动：node agent.js
 * 环境变量：
 *   AGENT_PORT       监听端口（默认 7789）
 *   FRPS_BIN         frps 可执行文件路径（默认 /usr/local/bin/frps）
 *   FRPS_CONFIG      frps.toml 路径（默认 /etc/frp/frps.toml）
 *   FRPS_WORKDIR     frps 工作目录
 *   FRPS_SERVICE     systemd 服务名（默认 frps）
 *   AGENT_TOKEN      可选，设置后 /api 需带 X-Agent-Token 或 ?token=
 *   AGENT_STORE_DIR  数据目录（默认 /var/lib/frps-agent）
 *   FRPS_PUBLIC_IP   公网 IP，用于域名 DNS 校验
 *   FRPS_PUBLIC_HOST 对外主机名，用于 CNAME 指引
 *
 * 注意：仅监听回环地址，请勿将端口暴露到公网。
 */
"use strict";
const http = require("http");
const os = require("os");
const path = require("path");
const fs = require("fs");
const { spawn, execFileSync, execFile } = require("child_process");
const { URL } = require("url");
const dns = require("dns").promises;
const tls = require("tls");
const crypto = require("crypto");

const platform = process.platform;
const PLAT = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux";

const FRPS_BIN = process.env.FRPS_BIN || "/usr/local/bin/frps";
const FRPS_CONFIG = process.env.FRPS_CONFIG || "/etc/frp/frps.toml";
const FRPS_WORKDIR = process.env.FRPS_WORKDIR || path.dirname(FRPS_BIN);
const FRPS_SERVICE = process.env.FRPS_SERVICE || "frps";
const PORT = parseInt(process.env.AGENT_PORT || "7789", 10);
const TOKEN = process.env.AGENT_TOKEN || "";
const STORE_DIR = process.env.AGENT_STORE_DIR || (PLAT === "linux" ? "/var/lib/frps-agent" : path.join(os.tmpdir(), "frps-agent"));
const PUBLIC_IP = process.env.FRPS_PUBLIC_IP || "";
const PUBLIC_HOST = process.env.FRPS_PUBLIC_HOST || "";
const SITE_BASES = (process.env.SITE_BASES || "n.yunti.uno")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const ACME_BIN = process.env.ACME_BIN || "/root/.acme.sh/acme.sh";
const ACME_WEBROOT = process.env.ACME_WEBROOT || "/www/wwwroot/frps-agent";
const WILDCARD_CERT_DIR = process.env.WILDCARD_CERT_DIR || "/www/server/panel/vhost/cert/nexgate_wildcard";
const CUSTOM_NGINX_DIR = process.env.CUSTOM_NGINX_DIR || "/www/server/panel/vhost/nginx";
const CUSTOM_CERT_DIR = process.env.CUSTOM_CERT_DIR || "/www/server/panel/vhost/cert/custom";
const NGINX_BIN = process.env.NGINX_BIN || (fs.existsSync("/www/server/nginx/sbin/nginx") ? "/www/server/nginx/sbin/nginx" : "nginx");
const ADMIN_PASSWORD = process.env.FRP_ADMIN_PASSWORD || "";
const SESSION_COOKIE = "frp_session";
const SESSION_TTL_MS = 12 * 3600 * 1000;
const SESSION_REMEMBER_MS = 7 * 24 * 3600 * 1000;
const CLIENT_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
const CLIENT_TUNNEL_LIMIT = parseInt(process.env.CLIENT_TUNNEL_LIMIT || "20", 10);
const TCP_PORT_MIN = parseInt(process.env.TCP_PORT_MIN || "20000", 10);
const TCP_PORT_MAX = parseInt(process.env.TCP_PORT_MAX || "20100", 10);
const FRPS_PLUGIN_SECRET = process.env.FRPS_PLUGIN_SECRET || "";
const UPDATES_DIR = process.env.UPDATES_DIR || path.join(__dirname, "updates");
const AUDIT_FILE = path.join(STORE_DIR, "audit.jsonl");
const OVERVIEW_TTL_MS = 5000;
const METRICS_INTERVAL_MS = 60000;
const METRICS_BUCKET_MS = 5 * 60000;
const METRICS_KEEP_MS = 31 * 24 * 3600 * 1000;

let child = null;
let startedAt = null;
let exitCode = null;
const LOGS = [];
const LOG_LIMIT = 800;
let overviewCache = { t: 0, data: null };
let metricsStore = { samples: [] };
let domainsStore = { domains: [] };
let usersStore = { users: [] };
const sessions = new Map();
const loginAttempts = new Map();
const siteRuntime = new Map();
const frpsSessions = new Map();
let clientTokensStore = { tokens: [] };
let tunnelsStore = { tunnels: [] };
let clientMap = {};
let logOffsets = {};

function log(line) {
  LOGS.push({ t: new Date().toISOString(), line: String(line).replace(/\s+$/, "") });
  if (LOGS.length > LOG_LIMIT) LOGS.shift();
}

function tryExec(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 3000 }).trim();
  } catch (e) {
    return "";
  }
}

function systemdInstalled() {
  if (PLAT !== "linux") return false;
  return fs.existsSync("/etc/systemd/system/" + FRPS_SERVICE + ".service") ||
    fs.existsSync("/lib/systemd/system/" + FRPS_SERVICE + ".service") ||
    fs.existsSync("/usr/lib/systemd/system/" + FRPS_SERVICE + ".service");
}

function systemdInfo() {
  if (PLAT !== "linux") return { installed: false, enabled: "", active: "" };
  return {
    installed: systemdInstalled(),
    enabled: tryExec("systemctl", ["is-enabled", FRPS_SERVICE]) || "unknown",
    active: tryExec("systemctl", ["is-active", FRPS_SERVICE]) || "unknown",
  };
}

function currentVersion() {
  return new Promise((resolve) => {
    let out = "";
    let p;
    try { p = spawn(FRPS_BIN, ["-v"], { cwd: FRPS_WORKDIR }); } catch (e) { return resolve(null); }
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", () => resolve(null));
    p.on("close", () => { const m = out.match(/v?\d+\.\d+\.\d+/); resolve(m ? m[0] : out.trim() || null); });
    setTimeout(() => { try { p.kill(); } catch (e) {} resolve(out.trim() || null); }, 3000);
  });
}

function start() {
  if (PLAT === "linux" && systemdInstalled()) {
    const out = tryExec("systemctl", ["start", FRPS_SERVICE]);
    log("[agent] systemctl start " + FRPS_SERVICE + (out ? " -> " + out : ""));
    return { ok: true, msg: "systemctl start " + FRPS_SERVICE, out };
  }
  if (child && child.exitCode === null) return { ok: false, msg: "already running", pid: child.pid };
  if (!fs.existsSync(FRPS_BIN)) return { ok: false, msg: "binary not found: " + FRPS_BIN };
  const args = FRPS_CONFIG ? ["-c", FRPS_CONFIG] : [];
  child = spawn(FRPS_BIN, args, { cwd: FRPS_WORKDIR, windowsHide: true });
  startedAt = Date.now();
  exitCode = null;
  log("[agent] spawn " + FRPS_BIN + " " + args.join(" "));
  child.stdout.on("data", (d) => log(d));
  child.stderr.on("data", (d) => log(d));
  child.on("error", (e) => { log("[agent] spawn error: " + e.message); exitCode = -1; child = null; });
  child.on("close", (code) => { exitCode = code; log("[agent] frps exited with code " + code); child = null; });
  return { ok: true, pid: child.pid };
}

function stop() {
  if (PLAT === "linux" && systemdInstalled() && tryExec("systemctl", ["is-active", FRPS_SERVICE]) === "active") {
    const out = tryExec("systemctl", ["stop", FRPS_SERVICE]);
    log("[agent] systemctl stop " + FRPS_SERVICE + (out ? " -> " + out : ""));
    return { ok: true, msg: "systemctl stop " + FRPS_SERVICE, out };
  }
  if (!child || child.exitCode !== null) return { ok: false, msg: "not running" };
  const pid = child.pid;
  const proc = child;
  if (PLAT === "windows") spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  else { try { proc.kill("SIGTERM"); } catch (e) {} setTimeout(() => { try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch (e) {} }, 3000); }
  return { ok: true, pid };
}

function status() {
  const childRunning = !!(child && child.exitCode === null);
  const sd = systemdInfo();
  const serviceRunning = sd.active === "active";
  const running = childRunning || serviceRunning;
  let pid = childRunning ? child.pid : null;
  if (!pid && serviceRunning) {
    const n = parseInt(tryExec("systemctl", ["show", "-p", "MainPID", "--value", FRPS_SERVICE]), 10);
    if (n > 0) pid = n;
  }
  let uptimeSec = childRunning && startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0;
  if (!childRunning && serviceRunning) {
    const ts = tryExec("systemctl", ["show", "-p", "ActiveEnterTimestamp", "--value", FRPS_SERVICE]);
    const epoch = parseInt(tryExec("date", ["-d", ts, "+%s"]), 10);
    if (epoch > 0) uptimeSec = Math.max(0, Math.floor(Date.now() / 1000 - epoch));
  }
  return {
    platform: PLAT,
    running,
    pid,
    uptimeSec,
    exitCode,
    bin: FRPS_BIN,
    config: FRPS_CONFIG,
    service: FRPS_SERVICE,
    binExists: fs.existsSync(FRPS_BIN),
    host: os.hostname(),
    arch: os.arch(),
    systemd: sd,
  };
}

/* ------------------------------- config ------------------------------- */
function readConfigText() {
  try { return fs.readFileSync(FRPS_CONFIG, "utf8"); } catch (e) { return ""; }
}

function parseTomlValue(text, key) {
  const re = new RegExp("^\\s*" + key.replace(/\./g, "\\.") + "\\s*=\\s*(.+?)\\s*$", "m");
  const m = text.match(re);
  if (!m) return null;
  let v = m[1].trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v;
}

function frpsWeb() {
  const text = readConfigText();
  let addr = process.env.FRPS_WEB_ADDR || parseTomlValue(text, "webServer.addr") || "127.0.0.1";
  if (addr === "0.0.0.0" || addr === "::") addr = "127.0.0.1";
  const port = parseInt(process.env.FRPS_WEB_PORT || parseTomlValue(text, "webServer.port") || "7500", 10);
  const user = process.env.FRPS_WEB_USER || parseTomlValue(text, "webServer.user") || "";
  const pass = process.env.FRPS_WEB_PASS || parseTomlValue(text, "webServer.password") || "";
  return { addr, port, user, pass };
}

function frpsLogPath() {
  return parseTomlValue(readConfigText(), "log.to") || "";
}

function configParams(content) {
  const rows = [
    ["bindPort", "frpc 连接端口"],
    ["vhostHTTPPort", "HTTP 反代入口"],
    ["vhostHTTPSPort", "HTTPS 反代入口"],
    ["auth.method", "认证方式"],
    ["transport.tcpMux", "TCP 多路复用"],
    ["log.level", "日志级别"],
    ["log.maxDays", "日志保留天数"],
    ["webServer.addr", "面板监听地址"],
    ["webServer.port", "面板端口"],
    ["allowPorts", "允许的映射端口段"],
  ];
  return rows.map(([k, d]) => {
    let v = parseTomlValue(content, k);
    if (v === null && k === "allowPorts") {
      const m = content.match(/^\s*allowPorts\s*=\s*(.+)$/m);
      if (m) v = m[1].trim();
    }
    return { key: k, value: v === null ? "—" : v, desc: d };
  });
}

/* ------------------------------- store -------------------------------- */
function ensureStoreDir() {
  try { fs.mkdirSync(STORE_DIR, { recursive: true }); } catch (e) {}
}
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return fallback; }
}
function saveJson(file, data) {
  try {
    ensureStoreDir();
    const tmp = file + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch (e) { log("[agent] save " + file + " failed: " + e.message); }
}

/* ------------------------------- users -------------------------------- */
function loadUsers() {
  const data = loadJson(path.join(STORE_DIR, "users.json"), null);
  if (data && Array.isArray(data.users)) usersStore = data;
}
function saveUsers() {
  const file = path.join(STORE_DIR, "users.json");
  saveJson(file, usersStore);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString("hex") };
}
function verifyPassword(user, password) {
  try {
    const actual = crypto.scryptSync(String(password), user.salt, 64);
    const expected = Buffer.from(user.hash, "hex");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) { return false; }
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret, step) {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  buf.writeUInt32BE(step % 0x100000000, 4);
  const mac = crypto.createHmac("sha1", key).update(buf).digest();
  const off = mac[mac.length - 1] & 15;
  const bin = ((mac[off] & 127) << 24) | ((mac[off + 1] & 255) << 16) | ((mac[off + 2] & 255) << 8) | (mac[off + 3] & 255);
  return String(bin % 1000000).padStart(6, "0");
}
function newTotpSecret() { return base32Encode(crypto.randomBytes(20)); }
function totpUri(user, secret) {
  const label = encodeURIComponent("Nexgate:" + user.username);
  const issuer = encodeURIComponent("Nexgate");
  return "otpauth://totp/" + label + "?secret=" + secret + "&issuer=" + issuer + "&algorithm=SHA1&digits=6&period=30";
}
function totpStepFor(secret, code) {
  const now = Math.floor(Date.now() / 30000);
  const clean = String(code || "").replace(/\s+/g, "");
  for (const step of [now, now - 1, now + 1]) {
    if (totpCode(secret, step) === clean) return step;
  }
  return 0;
}
function recoveryHash(code) { return crypto.createHash("sha256").update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex"); }
function newRecoveryCodes() {
  const plain = [];
  for (let i = 0; i < 8; i++) {
    const raw = crypto.randomBytes(5).toString("hex").toUpperCase();
    plain.push(raw.slice(0, 5) + "-" + raw.slice(5));
  }
  return { plain, hashes: plain.map(recoveryHash) };
}
function verifySecondFactor(user, code) {
  if (!user || !user.totpEnabled || !user.totpSecret) return { ok: true, type: "none" };
  const step = totpStepFor(user.totpSecret, code);
  if (step) {
    if (user.lastTotpStep && step <= user.lastTotpStep) return { ok: false, reason: "验证码已使用，请等待下一次刷新" };
    user.lastTotpStep = step;
    return { ok: true, type: "totp" };
  }
  const hash = recoveryHash(code);
  const list = Array.isArray(user.recoveryCodes) ? user.recoveryCodes : [];
  if (hash && list.includes(hash)) {
    user.recoveryCodes = list.filter((x) => x !== hash);
    return { ok: true, type: "recovery" };
  }
  return { ok: false, reason: "两步验证码不正确" };
}
function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role,
    enabled: !!u.enabled, createdAt: u.createdAt || 0, lastLoginAt: u.lastLoginAt || 0,
    mustChangePassword: !!u.mustChangePassword,
    totpEnabled: !!u.totpEnabled,
    recoveryCodesLeft: Array.isArray(u.recoveryCodes) ? u.recoveryCodes.length : 0,
  };
}
function ensureAdminUsers() {
  if (!usersStore.users.some((u) => u.role === "admin" && u.enabled)) {
    const pw = ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url");
    const h = hashPassword(pw);
    const name = usersStore.users.some((u) => u.username === "admin") ? "admin2" : "admin";
    usersStore.users.push({
      id: "u_" + crypto.randomBytes(6).toString("hex"), username: name, displayName: "管理员",
      role: "admin", salt: h.salt, hash: h.hash, enabled: true, createdAt: Date.now(),
      mustChangePassword: !ADMIN_PASSWORD,
    });
    saveUsers();
    try {
      fs.writeFileSync("/root/frp-console-web-login.txt",
        "URL: https://nexgate.yunti.uno/login.html\nUsername: " + name + "\nPassword: " + pw +
        "\nGenerated: " + new Date().toISOString() + "\n");
      fs.chmodSync("/root/frp-console-web-login.txt", 0o600);
    } catch (e) {}
  }
}
function findUser(username) {
  const name = String(username || "").trim().toLowerCase();
  if (!name) return null;
  return usersStore.users.find((u) => String(u.username).toLowerCase() === name) || null;
}
function userById(id) { return usersStore.users.find((u) => u.id === id) || null; }
function activeAdminCount() {
  return usersStore.users.filter((u) => u.role === "admin" && u.enabled).length;
}

/* ---------------------------- client tokens --------------------------- */
function loadClientTokens() {
  const data = loadJson(path.join(STORE_DIR, "client-tokens.json"), null);
  if (data && Array.isArray(data.tokens)) clientTokensStore = data;
  let changed = false;
  for (const t of clientTokensStore.tokens) {
    if (!t.id) { t.id = "d_" + crypto.randomBytes(6).toString("hex"); changed = true; }
  }
  if (changed) saveClientTokens();
}
function saveClientTokens() {
  const file = path.join(STORE_DIR, "client-tokens.json");
  saveJson(file, clientTokensStore);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}
function loadTunnels() {
  const data = loadJson(path.join(STORE_DIR, "tunnels.json"), null);
  if (data && Array.isArray(data.tunnels)) tunnelsStore = data;
}
function saveTunnels() {
  const file = path.join(STORE_DIR, "tunnels.json");
  saveJson(file, tunnelsStore);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}
function hashClientToken(raw) {
  return crypto.createHash("sha256").update(String(raw)).digest("hex");
}
function clientAuth(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  if (!m) return null;
  const raw = m[1].trim();
  const hash = hashClientToken(raw);
  const token = clientTokensStore.tokens.find((t) => t.hash === hash && !t.revoked);
  if (!token || token.expiresAt <= Date.now()) return null;
  const user = userById(token.userId);
  if (!user || !user.enabled) return null;
  if (Date.now() - (token.lastSeenAt || 0) > 5 * 60000) {
    token.lastSeenAt = Date.now();
    saveClientTokens();
  }
  return { token, user, raw };
}
function newClientToken(user, deviceId, deviceName, ip) {
  const raw = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  for (const t of clientTokensStore.tokens) {
    if (t.userId === user.id && t.deviceId === deviceId && !t.revoked) { t.revoked = true; t.revokedAt = now; }
  }
  clientTokensStore.tokens.push({
    id: "d_" + crypto.randomBytes(6).toString("hex"),
    hash: hashClientToken(raw), userId: user.id, username: user.username,
    deviceId, deviceName: String(deviceName || "Windows").slice(0, 60),
    ip: String(ip || "").slice(0, 80),
    createdAt: now, lastSeenAt: now, expiresAt: now + CLIENT_TOKEN_TTL_MS, revoked: false,
  });
  saveClientTokens();
  return { raw, expiresAt: now + CLIENT_TOKEN_TTL_MS };
}
function revokeClientToken(token) {
  if (token) token.revoked = true;
  saveClientTokens();
}

/* ----------------------------- access tokens --------------------------- */
function newAccessToken() {
  const raw = crypto.randomBytes(24).toString("hex");
  return { raw, hash: hashClientToken(raw) };
}
function ensureEntryAccess(entry) {
  if (entry.accessHash && entry.accessToken) return false;
  const a = newAccessToken();
  entry.accessToken = a.raw;
  entry.accessHash = a.hash;
  return true;
}
function ensureAllAccessTokens() {
  let changed = false;
  for (const d of domainsStore.domains) if (ensureEntryAccess(d)) changed = true;
  for (const t of tunnelsStore.tunnels) {
    if (t.kind === "http") {
      const site = domainsStore.domains.find((d) => d.domain === t.domain);
      if (site) {
        if (ensureEntryAccess(site)) changed = true;
        if (t.accessHash !== site.accessHash || t.accessToken !== site.accessToken) {
          t.accessToken = site.accessToken;
          t.accessHash = site.accessHash;
          changed = true;
        }
        continue;
      }
    }
    if (ensureEntryAccess(t)) changed = true;
  }
  if (changed) { if (domainsStore.domains) saveDomains(); saveTunnels(); saveClientTokens(); }
}
function findAccessGrant(hash) {
  if (!hash) return null;
  const tunnel = tunnelsStore.tunnels.find((t) => t.accessHash === hash);
  if (tunnel) {
    return { kind: "tunnel", tunnel, userId: tunnel.userId, username: tunnel.owner, deviceId: tunnel.deviceId || "" };
  }
  const site = domainsStore.domains.find((d) => d.accessHash === hash);
  if (site) {
    const u = findUser(site.owner);
    return { kind: "site", site, userId: u ? u.id : "", username: site.owner, deviceId: "" };
  }
  return null;
}
function sessionTokenValid(session) {
  if (!session) return false;
  if (session.type === "client") {
    const token = clientTokensStore.tokens.find((t) => t.hash === session.tokenHash);
    if (!token || token.revoked || token.expiresAt <= Date.now()) return false;
    const user = userById(token.userId);
    return !!(user && user.enabled);
  }
  const grant = findAccessGrant(session.accessHash);
  if (!grant) return false;
  const user = grant.userId ? userById(grant.userId) : findUser(grant.username);
  if (!user || !user.enabled) return false;
  if (grant.tunnel && !grant.tunnel.enabled) return false;
  return true;
}
function audit(event) {
  try {
    ensureStoreDir();
    try {
      const st = fs.statSync(AUDIT_FILE);
      if (st.size > 4 * 1024 * 1024) fs.renameSync(AUDIT_FILE, AUDIT_FILE + ".1");
    } catch (e) {}
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, event)) + "\n", { mode: 0o600 });
  } catch (e) { log("[agent] audit write failed: " + e.message); }
}
function readAudit(limit) {
  try {
    const raw = fs.readFileSync(AUDIT_FILE, "utf8").trim().split("\n").filter(Boolean);
    return raw.slice(-Math.max(1, Math.min(limit || 200, 1000))).map((line) => {
      try { return JSON.parse(line); } catch (e) { return null; }
    }).filter(Boolean).reverse();
  } catch (e) { return []; }
}
function clientIp(req) {
  const f = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return f || (req.socket && req.socket.remoteAddress) || "unknown";
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i < 0) return;
    const key = part.slice(0, i).trim();
    try { out[key] = decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { out[key] = part.slice(i + 1).trim(); }
  });
  return out;
}
function sessionFromReq(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (s.expiresAt <= Date.now()) { sessions.delete(sid); return null; }
  const user = userById(s.userId);
  if (!user || !user.enabled) { sessions.delete(sid); return null; }
  return { sid, session: s, user };
}
function newSession(user, remember) {
  const sid = crypto.randomBytes(32).toString("hex");
  const ttl = remember ? SESSION_REMEMBER_MS : SESSION_TTL_MS;
  sessions.set(sid, { userId: user.id, username: user.username, role: user.role, expiresAt: Date.now() + ttl, createdAt: Date.now() });
  return { sid, ttl };
}
function useSecureCookie(req) {
  return /https/i.test(String(req.headers["x-forwarded-proto"] || "")) ||
    !!req.socket.encrypted || String(req.headers.host || "").indexOf("nexgate.yunti.uno") >= 0;
}
function setSessionCookie(req, res, sid, ttl) {
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=" + sid + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=" +
    Math.floor(ttl / 1000) + (useSecureCookie(req) ? "; Secure" : ""));
}
function clearSessionCookie(req, res) {
  res.setHeader("Set-Cookie", SESSION_COOKIE + "=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" +
    (useSecureCookie(req) ? "; Secure" : ""));
}
function loginBlocked(ip) {
  const a = loginAttempts.get(ip);
  if (!a) return 0;
  if (a.until && a.until > Date.now()) return Math.ceil((a.until - Date.now()) / 1000);
  if (a.first && Date.now() - a.first > 15 * 60000) { loginAttempts.delete(ip); return 0; }
  return 0;
}
function loginFailed(ip) {
  const now = Date.now();
  let a = loginAttempts.get(ip);
  if (!a || now - a.first > 15 * 60000) a = { count: 0, first: now };
  a.count++;
  if (a.count >= 5) a.until = now + 10 * 60000;
  loginAttempts.set(ip, a);
}
function loginSuccess(ip) { loginAttempts.delete(ip); }
function cleanupSessions() {
  const now = Date.now();
  for (const [sid, s] of sessions) if (s.expiresAt <= now) sessions.delete(sid);
  for (const [ip, a] of loginAttempts) if (a.until && a.until <= now) loginAttempts.delete(ip);
}

/* ---------------------------- dashboard api --------------------------- */
function httpGetJson(pathname) {
  const auth = frpsWeb();
  return new Promise((resolve, reject) => {
    const headers = {};
    if (auth.user || auth.pass) headers.Authorization = "Basic " + Buffer.from(auth.user + ":" + auth.pass).toString("base64");
    const req = http.request({
      host: auth.addr, port: auth.port, path: pathname, method: "GET",
      timeout: 4000, headers,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (body += d));
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(body)); } catch (e) { reject(new Error("dashboard returned invalid JSON")); }
        } else {
          reject(new Error("dashboard HTTP " + res.statusCode + ": " + body.slice(0, 160)));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("dashboard timeout")));
    req.on("error", reject);
    req.end();
  });
}

function normalizeProxy(p, type) {
  const conf = p.conf || {};
  const map = { online: "active", running: "active", waiting: "warn", closed: "disabled", offline: "disabled" };
  let s = map[p.status] || (p.status === "online" ? "active" : "warn");
  if (p.lastCloseTime && !p.lastStartTime) s = "disabled";
  return {
    name: p.name || conf.name,
    type: conf.type || type,
    status: s,
    rawStatus: p.status,
    clientVersion: p.clientVersion || "",
    localIP: conf.localIP || "",
    localPort: conf.localPort || null,
    remotePort: conf.remotePort || null,
    customDomains: Array.isArray(conf.customDomains) ? conf.customDomains : [],
    plugin: conf.plugin || null,
    transport: conf.transport || null,
    loadBalancer: conf.loadBalancer || null,
    healthCheck: conf.healthCheck || null,
    todayTrafficIn: p.todayTrafficIn || 0,
    todayTrafficOut: p.todayTrafficOut || 0,
    curConns: p.curConns || 0,
    lastStartTime: p.lastStartTime || "",
    lastCloseTime: p.lastCloseTime || "",
  };
}

async function collectDashboard(force) {
  if (!force && overviewCache.data && Date.now() - overviewCache.t < OVERVIEW_TTL_MS) return overviewCache.data;
  const server = await httpGetJson("/api/serverinfo");
  const counts = server.proxyTypeCount || {};
  const types = Object.keys(counts).filter((t) => counts[t] > 0);
  const results = await Promise.allSettled(types.map((t) => httpGetJson("/api/proxy/" + t)));
  const proxies = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value && Array.isArray(r.value.proxies)) {
      for (const p of r.value.proxies) proxies.push(normalizeProxy(p, types[i]));
    }
  });
  const data = { server, proxies, ts: Date.now() };
  overviewCache = { t: Date.now(), data };
  return data;
}

/* -------------------------------- logs -------------------------------- */
function readTail(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size === 0) return "";
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, buf, 0, len, start);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch (e) { return ""; }
}

function frpsLogFiles() {
  const p = frpsLogPath();
  if (!p || p === "console") return [];
  const dir = path.dirname(p);
  const base = path.basename(p);
  try {
    return fs.readdirSync(dir)
      .filter((f) => f === base || f.indexOf(base + ".") === 0)
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  } catch (e) { return []; }
}

function readFrpsLogLines(n) {
  const files = frpsLogFiles();
  if (!files.length) return [];
  let lines = [];
  for (let i = files.length - 1; i >= 0; i--) {
    const text = readTail(files[i], 256 * 1024);
    if (!text) continue;
    const arr = text.split(/\r?\n/).filter(Boolean);
    lines = arr.concat(lines);
    if (lines.length >= n) break;
  }
  return lines.slice(-n);
}

function readNewLogText() {
  const files = frpsLogFiles();
  const seen = {};
  let text = "";
  for (const f of files) {
    let st;
    try { st = fs.statSync(f); } catch (e) { continue; }
    if (!st.isFile()) continue;
    seen[f] = true;
    let off = logOffsets[f] || 0;
    if (off > st.size) off = 0;
    if (off === st.size) continue;
    const start = Math.max(off, st.size - 4 * 1024 * 1024);
    const len = st.size - start;
    try {
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(f, "r");
      fs.readSync(fd, buf, 0, len, start);
      fs.closeSync(fd);
      logOffsets[f] = st.size;
      text += buf.toString("utf8") + "\n";
    } catch (e) {}
  }
  for (const f of Object.keys(logOffsets)) if (!seen[f]) delete logOffsets[f];
  return text;
}

function refreshClientMap() {
  const text = readNewLogText();
  if (!text) return;
  let changed = false;
  for (const raw of text.split(/\r?\n/)) {
    const e = parseLogLine(raw);
    if (!e || !e.runID || e.internal) continue;
    let r = clientMap[e.runID];
    if (!r) { r = { id: e.runID, proxyNames: [] }; clientMap[e.runID] = r; changed = true; }
    const login = e.message.match(/client login info: ip \[([^\]]+)\] version \[([^\]]*)\] hostname \[([^\]]*)\] os \[([^\]]*)\] arch \[([^\]]*)\]/);
    if (login) {
      r.ipPort = login[1];
      r.addr = login[1].replace(/:\d+$/, "");
      r.version = login[2];
      r.hostname = login[3];
      r.os = login[4];
      r.arch = login[5];
      r.loginTs = e.ts;
      changed = true;
      continue;
    }
    const pm = e.message.match(/new proxy \[([^\]]+)\] type \[([^\]]+)\] success/);
    if (pm && r.proxyNames.indexOf(pm[1]) < 0) { r.proxyNames.push(pm[1]); changed = true; }
  }
  const cutoff = Date.now() - 8 * 86400000;
  for (const id of Object.keys(clientMap)) {
    const t = Date.parse(String(clientMap[id].loginTs || "").replace(" ", "T"));
    if (!isNaN(t) && t < cutoff) { delete clientMap[id]; changed = true; }
  }
  if (changed) saveJson(path.join(STORE_DIR, "clients.json"), clientMap);
}

const LEVEL_MAP = { I: "info", W: "warn", E: "error", D: "debug" };

function parseLogLine(raw) {
  if (!raw) return null;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \[([IWED])\] (.*)$/);
  if (!m) {
    const j = raw.match(/^\S+ \S+ \S+ frps\[\d+\]: (.*)$/);
    if (j) {
      const inner = parseLogLine(j[1]);
      return inner || { ts: "", level: "info", line: j[1], message: j[1], runID: null, internal: false };
    }
    return null;
  }
  const ts = m[1];
  const level = LEVEL_MAP[m[2]] || "info";
  let rest = m[3];
  rest = rest.replace(/^\[[^\]]+\]\s*/, "");
  let runID = null;
  const rm = rest.match(/^\[([0-9a-f]{16})\]\s*(.*)$/);
  if (rm) { runID = rm[1]; rest = rm[2]; }
  const internal = rest.indexOf("dashboard_api.go") >= 0 || /^Http (request|response)/.test(rest);
  return { ts, level, line: rest, message: rest, runID, internal };
}

function relTime(ts) {
  const t = Date.parse(ts.replace(" ", "T"));
  if (isNaN(t)) return ts || "—";
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (sec < 60) return "刚刚";
  if (sec < 3600) return Math.floor(sec / 60) + " 分钟前";
  if (sec < 86400) return Math.floor(sec / 3600) + " 小时前";
  if (sec < 86400 * 7) return Math.floor(sec / 86400) + " 天前";
  return ts.slice(5, 16);
}

function deriveClients(entries, proxies, server) {
  const runs = new Map();
  const proxyOwner = new Map();
  for (const id of Object.keys(clientMap)) {
    const c = clientMap[id];
    const r = {
      id,
      ipPort: c.ipPort,
      addr: c.addr,
      version: c.version,
      hostname: c.hostname,
      os: c.os,
      arch: c.arch,
      loginTs: c.loginTs,
      proxyNames: new Set(c.proxyNames || []),
    };
    runs.set(id, r);
    for (const n of r.proxyNames) proxyOwner.set(n, id);
  }
  for (const e of entries) {
    if (!e || !e.runID) continue;
    let r = runs.get(e.runID);
    const login = e.message.match(/client login info: ip \[([^\]]+)\] version \[([^\]]*)\] hostname \[([^\]]*)\] os \[([^\]]*)\] arch \[([^\]]*)\]/);
    if (login) {
      if (!r) { r = { id: e.runID, proxyNames: new Set() }; runs.set(e.runID, r); }
      r.ipPort = login[1];
      r.addr = login[1].replace(/:\d+$/, "");
      r.version = login[2];
      r.hostname = login[3];
      r.os = login[4];
      r.arch = login[5];
      r.loginTs = e.ts;
      continue;
    }
    const pm = e.message.match(/new proxy \[([^\]]+)\] type \[([^\]]+)\] success/);
    if (pm) {
      if (!r) { r = { id: e.runID, proxyNames: new Set() }; runs.set(e.runID, r); }
      r.proxyNames.add(pm[1]);
      proxyOwner.set(pm[1], e.runID);
    }
  }
  const byName = new Map(proxies.map((p) => [p.name, p]));
  const clients = [];
  for (const r of runs.values()) {
    const names = [...r.proxyNames].filter((n) => byName.has(n) && proxyOwner.get(n) === r.id);
    if (!names.length) continue;
    const ps = names.map((n) => byName.get(n));
    const status = ps.some((p) => p.status === "error") ? "warn" : ps.some((p) => p.status === "warn") ? "warn" : "online";
    clients.push({
      id: r.id,
      name: r.hostname || r.addr || r.id,
      addr: r.addr || "—",
      ver: r.version || "—",
      proxies: names.length,
      conns: ps.reduce((a, p) => a + (p.curConns || 0), 0),
      hb: r.loginTs ? relTime(r.loginTs) : "—",
      status,
      os: r.os || "",
      arch: r.arch || "",
    });
  }
  if (!clients.length && proxies.length) {
    const versions = [...new Set(proxies.map((p) => p.clientVersion).filter(Boolean))];
    clients.push({
      id: "unidentified", name: "未识别客户端", addr: "—", ver: versions.join(" / ") || "—",
      proxies: proxies.length, conns: proxies.reduce((a, p) => a + (p.curConns || 0), 0),
      hb: "—", status: "online", os: "", arch: "",
    });
  }
  for (const p of proxies) {
    const rid = proxyOwner.get(p.name);
    const r = rid ? runs.get(rid) : null;
    p.client = r ? (r.hostname || r.addr || r.id) : (p.clientVersion || "—");
  }
  const identified = clients.filter((c) => c.id !== "unidentified").length;
  return { clients, clientCount: server.clientCounts || 0, clientUnidentified: Math.max(0, (server.clientCounts || 0) - identified) };
}

function deriveEvents(entries) {
  const out = [];
  for (let i = entries.length - 1; i >= 0 && out.length < 6; i--) {
    const e = entries[i];
    if (!e || e.internal) continue;
    const t = relTime(e.ts);
    let ev = null;
    const login = e.message.match(/client login info: ip \[([^\]]+)\] version \[([^\]]*)\] hostname \[([^\]]*)\] os \[([^\]]*)\] arch \[([^\]]*)\]/);
    if (login) {
      const who = login[3] || login[1].replace(/:\d+$/, "");
      ev = { ic: "acc", who, what: "客户端已登录", target: login[2] || "", m: "，" + (login[4] || "linux") + "/" + (login[5] || ""), t };
    } else if (/new proxy \[([^\]]+)\] type \[([^\]]+)\] success/.test(e.message)) {
      const m = e.message.match(/new proxy \[([^\]]+)\] type \[([^\]]+)\] success/);
      ev = { ic: "ok", who: m[1], what: "代理已注册", target: m[2], m: "", t };
    } else if (/authentication failed|login to server failed/i.test(e.message)) {
      ev = { ic: "err", who: "客户端", what: "认证失败", target: "", m: "，" + e.message.slice(0, 80), t };
    } else if (/heartbeat timeout|connection closed/i.test(e.message)) {
      ev = { ic: "warn", who: "连接", what: "心跳超时或断开", target: "", m: "，" + e.message.slice(0, 80), t };
    } else if (/proxy .* error|start proxy error/i.test(e.message)) {
      ev = { ic: "err", who: "代理", what: "异常", target: "", m: "，" + e.message.slice(0, 80), t };
    } else if (/frps started successfully/.test(e.message)) {
      ev = { ic: "acc", who: "frps", what: "服务已启动", target: "", m: "", t };
    }
    if (ev) out.push(ev);
  }
  return out;
}

/* ------------------------------- metrics ------------------------------ */
function loadMetrics() {
  const data = loadJson(path.join(STORE_DIR, "metrics.json"), null);
  if (data && Array.isArray(data.samples)) metricsStore = data;
}
function saveMetrics() {
  saveJson(path.join(STORE_DIR, "metrics.json"), metricsStore);
}
async function sampleMetrics() {
  try {
    const d = await collectDashboard(true);
    const s = {
      t: Date.now(),
      out: d.server.totalTrafficOut || 0,
      in: d.server.totalTrafficIn || 0,
      conns: d.server.curConns || 0,
      clients: d.server.clientCounts || 0,
      proxies: {},
    };
    for (const p of d.proxies) s.proxies[p.name] = { in: p.todayTrafficIn, out: p.todayTrafficOut, conns: p.curConns };
    const samples = metricsStore.samples;
    const last = samples[samples.length - 1];
    if (last && s.t - last.t < METRICS_BUCKET_MS) Object.assign(last, s);
    else samples.push(s);
    const cutoff = Date.now() - METRICS_KEEP_MS;
    while (samples.length > 2 && samples[0].t < cutoff) samples.shift();
    saveMetrics();
  } catch (e) {
    log("[agent] metrics sample failed: " + e.message);
  }
}

function metricsRange(range) {
  const now = Date.now();
  const span = range === "7d" ? 7 * 86400000 : range === "30d" ? 30 * 86400000 : 86400000;
  const buckets = range === "7d" ? 7 : range === "30d" ? 30 : 24;
  const bucketMs = span / buckets;
  const start = now - span;
  const out = new Array(buckets).fill(0);
  const inn = new Array(buckets).fill(0);
  const samples = metricsStore.samples.filter((s) => s.t >= start);
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor((b.t - start) / bucketMs)));
    out[idx] += Math.max(0, (b.out || 0) - (a.out || 0));
    inn[idx] += Math.max(0, (b.in || 0) - (a.in || 0));
  }
  return {
    range,
    unit: range === "24h" ? "B/h" : "B/day",
    out,
    in: inn,
    sampling: samples.length < 2,
    since: samples.length ? samples[0].t : null,
  };
}

/* ------------------------------- domains ------------------------------ */
function loadDomains() {
  const data = loadJson(path.join(STORE_DIR, "domains.json"), null);
  if (data && Array.isArray(data.domains)) domainsStore = data;
}
function saveDomains() {
  saveJson(path.join(STORE_DIR, "domains.json"), domainsStore);
}
function mergeDomains(proxies) {
  let changed = false;
  for (const p of proxies) {
    if ((p.type === "http" || p.type === "https") && p.customDomains.length) {
      for (const domain of p.customDomains) {
        let d = domainsStore.domains.find((x) => x.domain === domain);
        if (!d) {
          d = {
            domain, proxy: p.name, proxyName: p.name, client: p.client || "", proto: p.type,
            certMode: "external", certState: "external", createdAt: Date.now(), lastCheck: null,
          };
          domainsStore.domains.push(d);
          changed = true;
        } else {
          let dirty = false;
          if (d.proxy !== p.name) { d.proxy = p.name; dirty = true; }
          if (!d.proxyName) { d.proxyName = p.name; dirty = true; }
          if (p.client && d.client !== p.client) { d.client = p.client; dirty = true; }
          if (!d.owner && !d.certState) { d.certState = "external"; d.certMode = "external"; dirty = true; }
          if (dirty) changed = true;
        }
      }
    }
  }
  if (changed) saveDomains();
  return domainsStore.domains;
}

function tlsProbe(host, port) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: 5000 }, () => {
      const cert = s.getPeerCertificate();
      s.end();
      resolve(cert || {});
    });
    s.on("timeout", () => s.destroy(new Error("TLS timeout")));
    s.on("error", reject);
  });
}

function certNameOk(names, cn, domain) {
  if (names.indexOf(domain) >= 0 || cn === domain) return true;
  const parts = String(domain).split(".");
  if (parts.length > 2) {
    const wildcard = "*." + parts.slice(1).join(".");
    if (names.indexOf(wildcard) >= 0) return true;
  }
  return false;
}

async function checkDomain(entry) {
  const result = { ts: Date.now(), dnsState: "pending", addresses: [], certState: entry.proto === "https" ? "pending" : "na", certExpires: "", error: "" };
  try {
    let addresses = [];
    try { addresses = await dns.resolve4(entry.domain); } catch (e) {}
    if (!addresses.length) {
      try { addresses = await dns.resolveCname(entry.domain); } catch (e) {}
    }
    result.addresses = addresses;
    if (addresses.length) {
      if (PUBLIC_IP && addresses.indexOf(PUBLIC_IP) < 0) { result.dnsState = "warn"; result.error = "解析地址与公网 IP 不一致"; }
      else result.dnsState = "ok";
    }
  } catch (e) { result.error = e.message; }
  if (entry.proto === "https" && entry.certMode !== "none") {
    try {
      const cert = await tlsProbe(entry.domain, 443);
      const validTo = new Date(cert.valid_to).getTime();
      const names = String(cert.subjectaltname || "").split(/,\s*/).map((s) => s.replace(/^DNS:/, ""));
      const cn = cert.subject && cert.subject.CN;
      const nameOk = certNameOk(names, cn, entry.domain);
      result.certExpires = cert.valid_to || "";
      if (!nameOk || !validTo) result.certState = "error";
      else if (validTo < Date.now()) result.certState = "error";
      else if (validTo - Date.now() < 7 * 86400000) result.certState = "pending";
      else result.certState = "ok";
    } catch (e) {
      result.certState = "error";
      result.error = result.error || e.message;
    }
  }
  entry.lastCheck = result;
  saveDomains();
  return entry;
}

function domainView(entry) {
  const c = entry.lastCheck || {};
  const rt = siteRuntime.get(entry.domain) || {};
  const dns = c.dnsState === "ok" ? "已解析" : c.dnsState === "warn" ? "解析异常" : "待解析";
  const cert = entry.certMode || (entry.proto === "https" ? "auto" : "none");
  let certState = entry.certState || c.certState || (entry.proto === "https" ? "pending" : "na");
  if (entry.certState === "external" && c.certState && c.certState !== "pending") certState = c.certState;
  let status = "pending";
  if (entry.owner) {
    if (entry.certState === "provisioning") status = "provisioning";
    else if (entry.certState === "error") status = "error";
    else if (entry.certState === "ok" || entry.certState === "external") status = rt.proxyActive ? "active" : "pending";
  } else {
    if (c.dnsState === "ok" && (certState === "ok" || certState === "na" || certState === "external")) status = "active";
    else if (c.dnsState === "warn" || certState === "error") status = "error";
  }
  return {
    id: entry.domain,
    domain: entry.domain,
    prefix: entry.prefix || "",
    base: entry.base || "",
    owner: entry.owner || "",
    proxy: entry.proxy || "—",
    proxyName: entry.proxyName || entry.proxy || "",
    client: rt.client || entry.client || "—",
    proto: entry.proto || "http",
    frpcType: entry.frpcType || "http",
    localIP: entry.localIP || "127.0.0.1",
    localPort: entry.localPort || 0,
    cert,
    certState,
    certExpires: entry.certExpires || c.certExpires || "",
    dns,
    addresses: c.addresses || [],
    status,
    checkedAt: c.ts || entry.certIssuedAt || entry.createdAt || 0,
    error: entry.error || c.error || "",
    config: entry.owner ? siteFrpcConfig(entry) : "",
    provisioning: entry.certState === "provisioning",
    proxyActive: !!rt.proxyActive,
    trafficIn: rt.trafficIn || 0,
    trafficOut: rt.trafficOut || 0,
    curConns: rt.curConns || 0,
  };
}

/* ------------------------------ sites/tls ------------------------------ */
function decorateEntries(entries, proxies) {
  siteRuntime.clear();
  for (const e of entries) {
    const p = proxies.find((x) => x.name === e.proxyName || (x.customDomains || []).indexOf(e.domain) >= 0);
    const client = p ? (p.client && p.client !== p.clientVersion ? p.client : (p.clientVersion ? "frpc " + p.clientVersion : "")) : "";
    siteRuntime.set(e.domain, p ? {
      proxyActive: true, client, trafficIn: p.todayTrafficIn || 0,
      trafficOut: p.todayTrafficOut || 0, curConns: p.curConns || 0, status: p.status,
    } : { proxyActive: false, client: "", trafficIn: 0, trafficOut: 0, curConns: 0, status: "" });
  }
}

function siteFrpcConfig(entry) {
  if (ensureEntryAccess(entry)) saveDomains();
  const text = readConfigText();
  const token = parseTomlValue(text, "auth.token") || "";
  const port = parseTomlValue(text, "bindPort") || "7000";
  const host = PUBLIC_HOST || "nexgate.yunti.uno";
  return "# " + entry.domain + "\n" +
    "serverAddr = " + JSON.stringify(host) + "\n" +
    "serverPort = " + port + "\n" +
    "auth.method = \"token\"\n" +
    "auth.token = " + JSON.stringify(token) + "\n" +
    "transport.heartbeatInterval = 10\n" +
    "transport.heartbeatTimeout = 30\n" +
    "metadatas.tunnelToken = " + JSON.stringify(entry.accessToken) + "\n\n" +
    "[[proxies]]\n" +
    "name = " + JSON.stringify(entry.proxyName) + "\n" +
    "type = \"http\"\n" +
    "localIP = " + JSON.stringify(entry.localIP || "127.0.0.1") + "\n" +
    "localPort = " + (entry.localPort || 0) + "\n" +
    "customDomains = [" + JSON.stringify(entry.domain) + "]\n";
}

function runCmdAsync(cmd, args, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeout || 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code || 1) : 0, out: (String(stdout || "") + String(stderr || "")).trim() });
    });
  });
}

/* --------------------------- client tunnels --------------------------- */
function proxyNameTaken(name, exceptId) {
  if (domainsStore.domains.some((d) => d.proxyName === name)) return true;
  return tunnelsStore.tunnels.some((t) => t.proxyName === name && t.id !== exceptId);
}

async function allocateRemotePort(preferred) {
  const used = new Set(
    tunnelsStore.tunnels.filter((t) => t.kind !== "http" && t.remotePort).map((t) => Number(t.remotePort))
  );
  try {
    const d = await collectDashboard(false);
    for (const p of d.proxies) if (p.remotePort) used.add(Number(p.remotePort));
  } catch (e) {}
  const p = parseInt(preferred, 10);
  if (p) {
    if (p < TCP_PORT_MIN || p > TCP_PORT_MAX || used.has(p)) return null;
    return p;
  }
  for (let port = TCP_PORT_MIN; port <= TCP_PORT_MAX; port++) if (!used.has(port)) return port;
  return null;
}

function frpcConfigForTunnels(tunnels, rawClientToken) {
  const text = readConfigText();
  const token = parseTomlValue(text, "auth.token") || "";
  const port = parseTomlValue(text, "bindPort") || "7000";
  const host = PUBLIC_HOST || "nexgate.yunti.uno";
  let out = "serverAddr = " + JSON.stringify(host) + "\n" +
    "serverPort = " + port + "\n" +
    "auth.method = \"token\"\n" +
    "auth.token = " + JSON.stringify(token) + "\n" +
    "transport.heartbeatInterval = 10\n" +
    "transport.heartbeatTimeout = 30\n";
  if (rawClientToken) out += "metadatas.clientToken = " + JSON.stringify(rawClientToken) + "\n";
  let changed = false;
  for (const t of tunnels) {
    if (!t.enabled) continue;
    if (t.kind === "http") {
      const site = domainsStore.domains.find((d) => d.domain === t.domain);
      if (site) {
        if (ensureEntryAccess(site)) changed = true;
        if (t.accessHash !== site.accessHash) {
          t.accessToken = site.accessToken;
          t.accessHash = site.accessHash;
          changed = true;
        }
      }
    }
    if (ensureEntryAccess(t)) changed = true;
    out += "\n# " + (t.displayName || t.proxyName) + "\n[[proxies]]\n" +
      "name = " + JSON.stringify(t.proxyName) + "\n" +
      "type = " + JSON.stringify(t.kind) + "\n" +
      "localIP = " + JSON.stringify(t.localIP || "127.0.0.1") + "\n" +
      "localPort = " + (t.localPort || 0) + "\n" +
      "metadatas.tunnelToken = " + JSON.stringify(t.accessToken) + "\n";
    if (t.kind === "http") out += "customDomains = [" + JSON.stringify(t.domain) + "]\n";
    else if (t.kind === "stcp" || t.kind === "xtcp") out += "secretKey = " + JSON.stringify(t.secretKey || "") + "\n";
    else out += "remotePort = " + (t.remotePort || 0) + "\n";
  }
  if (changed) { saveTunnels(); saveDomains(); }
  return out;
}

function nginxReload() {
  try {
    execFileSync(NGINX_BIN, ["-t"], { encoding: "utf8", timeout: 8000 });
  } catch (e) {
    return { ok: false, error: "nginx -t 失败: " + String(e.stderr || e.stdout || e.message).trim() };
  }
  try {
    execFileSync("systemctl", ["reload", "nginx"], { encoding: "utf8", timeout: 8000 });
    return { ok: true };
  } catch (e) {
    try {
      execFileSync(NGINX_BIN, ["-s", "reload"], { encoding: "utf8", timeout: 8000 });
      return { ok: true };
    } catch (e2) { return { ok: false, error: "nginx reload 失败: " + e2.message }; }
  }
}

function ensureWildcardHttp() {
  if (PLAT !== "linux" || !SITE_BASES.length) return false;
  const bases = SITE_BASES.map((b) => b.replace(/\./g, "\\.")).join("|");
  const conf = "server {\n" +
    "    listen 80;\n" +
    "    server_name ~^.+\\.(" + bases + ")$;\n\n" +
    "    location /.well-known/acme-challenge/ {\n" +
    "        root " + ACME_WEBROOT + ";\n" +
    "    }\n" +
    "    location / {\n" +
    "        proxy_pass http://127.0.0.1:8080;\n" +
    "        proxy_set_header Host $host;\n" +
    "        proxy_set_header X-Real-IP $remote_addr;\n" +
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n" +
    "        proxy_set_header X-Forwarded-Proto $scheme;\n" +
    "        proxy_http_version 1.1;\n" +
    "        proxy_set_header Upgrade $http_upgrade;\n" +
    "        proxy_set_header Connection \"upgrade\";\n" +
    "        proxy_read_timeout 3600s;\n" +
    "    }\n" +
    "}\n";
  try {
    const file = path.join(CUSTOM_NGINX_DIR, "zz-frp-wildcard-http.conf");
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (current === conf) return false;
    fs.mkdirSync(CUSTOM_NGINX_DIR, { recursive: true });
    fs.writeFileSync(file, conf);
    return true;
  } catch (e) {
    log("[agent] wildcard http conf failed: " + e.message);
    return false;
  }
}

function siteNginxPath(domain) {
  return path.join(CUSTOM_NGINX_DIR, "zz-frp-site-" + domain + ".conf");
}

function siteCertPaths(entry) {
  const wcFull = path.join(WILDCARD_CERT_DIR, "fullchain.pem");
  const wcKey = path.join(WILDCARD_CERT_DIR, "privkey.pem");
  if (entry.base === "n.yunti.uno" && fs.existsSync(wcFull) && fs.existsSync(wcKey)) {
    return { full: wcFull, key: wcKey, wildcard: true };
  }
  const certDir = path.join(CUSTOM_CERT_DIR, entry.domain);
  return { full: path.join(certDir, "fullchain.pem"), key: path.join(certDir, "privkey.pem"), wildcard: false };
}
function writeSiteNginx(entry) {
  const cert = siteCertPaths(entry);
  const full = cert.full;
  const key = cert.key;
  const allow = Array.isArray(entry.allowIps) ? entry.allowIps : [];
  let allowConf = "";
  for (const ip of allow) allowConf += "        allow " + ip + ";\n";
  if (allow.length) allowConf += "        deny all;\n";
  const conf = "server {\n" +
    "    listen 443 ssl http2;\n" +
    "    server_name " + entry.domain + ";\n" +
    "    ssl_certificate " + full + ";\n" +
    "    ssl_certificate_key " + key + ";\n" +
    "    ssl_protocols TLSv1.2 TLSv1.3;\n" +
    "    location / {\n" +
    allowConf +
    "        proxy_pass http://127.0.0.1:8080;\n" +
    "        proxy_set_header Host $host;\n" +
    "        proxy_set_header X-Real-IP $remote_addr;\n" +
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n" +
    "        proxy_set_header X-Forwarded-Proto $scheme;\n" +
    "        proxy_http_version 1.1;\n" +
    "        proxy_set_header Upgrade $http_upgrade;\n" +
    "        proxy_set_header Connection \"upgrade\";\n" +
    "        proxy_read_timeout 3600s;\n" +
    "    }\n" +
    "}\n";
  const file = siteNginxPath(entry.domain);
  fs.mkdirSync(CUSTOM_NGINX_DIR, { recursive: true });
  fs.writeFileSync(file, conf);
  entry.nginx = { conf: file, cert: full, key };
  return file;
}

async function removeSiteFiles(entry) {
  try { fs.unlinkSync(siteNginxPath(entry.domain)); } catch (e) {}
  try { fs.rmSync(path.join(CUSTOM_CERT_DIR, entry.domain), { recursive: true, force: true }); } catch (e) {}
  await runCmdAsync(ACME_BIN, ["--remove", "-d", entry.domain, "--ecc"], 20000);
  return nginxReload();
}

async function provisionSite(entry, force) {
  if (PLAT !== "linux") {
    entry.certState = "error"; entry.error = "证书自动签发仅支持 Linux"; entry.status = "error"; saveDomains(); return;
  }
  const wildcard = siteCertPaths(entry);
  if (wildcard.wildcard) {
    entry.certMode = "wildcard";
    entry.certState = "ok";
    entry.status = "ok";
    entry.error = "";
    try {
      const cert = new crypto.X509Certificate(fs.readFileSync(wildcard.full));
      entry.certIssuedAt = Date.now();
      entry.certExpires = cert.validTo;
    } catch (e) {}
    saveDomains();
    writeSiteNginx(entry);
    const r = nginxReload();
    if (!r.ok) { entry.status = "error"; entry.error = r.error; saveDomains(); return; }
    await checkDomain(entry);
    return;
  }
  entry.certState = "provisioning"; entry.status = "provisioning"; entry.error = ""; saveDomains();
  try {
    if (ensureWildcardHttp()) {
      const r = nginxReload();
      if (!r.ok) throw new Error(r.error);
    }
    if (!fs.existsSync(ACME_BIN)) throw new Error("acme.sh 未安装（" + ACME_BIN + "）");
    const certDir = path.join(CUSTOM_CERT_DIR, entry.domain);
    fs.mkdirSync(certDir, { recursive: true });
    const full = path.join(certDir, "fullchain.pem");
    const key = path.join(certDir, "privkey.pem");
    let needIssue = !!force || !fs.existsSync(full) || !fs.existsSync(key);
    if (!needIssue) {
      try {
        const cert = new crypto.X509Certificate(fs.readFileSync(full));
        needIssue = new Date(cert.validTo).getTime() - Date.now() < 7 * 86400000;
      } catch (e) { needIssue = true; }
    }
    if (needIssue) {
      const issueArgs = ["--issue", "-d", entry.domain, "-w", ACME_WEBROOT, "--keylength", "ec-256", "--server", "letsencrypt"];
      if (force) issueArgs.push("--force");
      const issue = await runCmdAsync(ACME_BIN, issueArgs, 180000);
      if (!issue.ok && !/skip|not due|Domains not changed/i.test(issue.out)) {
        throw new Error("证书签发失败: " + (issue.out.slice(-600) || ("exit " + issue.code)));
      }
      const inst = await runCmdAsync(ACME_BIN, ["--install-cert", "-d", entry.domain, "--ecc",
        "--key-file", key, "--fullchain-file", full, "--reloadcmd", "systemctl reload nginx"], 60000);
      if (!inst.ok) throw new Error("证书安装失败: " + (inst.out.slice(-400) || ("exit " + inst.code)));
    }
    if (!fs.existsSync(full) || !fs.existsSync(key)) throw new Error("证书文件不存在");
    if (!domainsStore.domains.includes(entry)) { log("[agent] site removed during provision " + entry.domain); return; }
    const conf = writeSiteNginx(entry);
    try {
      execFileSync(NGINX_BIN, ["-t"], { encoding: "utf8", timeout: 8000 });
    } catch (e) {
      try { fs.unlinkSync(conf); } catch (e2) {}
      throw new Error("Nginx 站点配置校验失败: " + String(e.stderr || e.message).trim());
    }
    const reload = nginxReload();
    if (!reload.ok) throw new Error(reload.error);
    const cert = new crypto.X509Certificate(fs.readFileSync(full));
    entry.certExpires = cert.validTo;
    entry.certIssuedAt = Date.now();
    entry.certState = "ok";
    entry.status = "pending";
    entry.error = "";
    entry.nginx = { conf, cert: full, key };
    saveDomains();
    log("[agent] site provisioned " + entry.domain);
    setTimeout(() => { checkDomain(entry).catch((e) => log("[agent] site check " + entry.domain + ": " + e.message)); }, 1200);
  } catch (e) {
    try { fs.unlinkSync(siteNginxPath(entry.domain)); } catch (e2) {}
    entry.certState = "error";
    entry.status = "error";
    entry.error = e.message;
    saveDomains();
    log("[agent] site provision failed " + entry.domain + ": " + e.message);
  }
}

function createSite(body, user) {
  const isAdmin = user.role === "admin";
  const prefix = String(body.prefix || "").trim().toLowerCase();
  const base = String(body.base || "").trim().toLowerCase();
  const localPort = parseInt(body.localPort, 10);
  const localIP = String(body.localIP || "127.0.0.1").trim();
  const ownerRequested = String(body.owner || "").trim().toLowerCase();
  if (!isAdmin && ownerRequested && ownerRequested !== user.username) return { ok: false, error: "只能为自己创建站点" };
  const owner = isAdmin ? (ownerRequested || user.username) : user.username;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(prefix)) {
    return { ok: false, error: "域名前缀需为 1-30 位小写字母、数字或短横线，且首尾不能是短横线" };
  }
  if (SITE_BASES.indexOf(base) < 0) return { ok: false, error: "请选择允许的域名后缀" };
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) return { ok: false, error: "本地端口需在 1-65535 之间" };
  if (!/^[a-zA-Z0-9.:_-]{1,64}$/.test(localIP)) return { ok: false, error: "本地地址格式不正确" };
  const ownerUser = findUser(owner);
  if (!ownerUser || !ownerUser.enabled) return { ok: false, error: "归属用户不存在或已禁用" };
  if (!isAdmin && owner !== user.username) return { ok: false, error: "只能为自己创建站点" };
  const ownedCount = domainsStore.domains.filter((d) => d.owner === ownerUser.username).length;
  if (!isAdmin && ownedCount >= 20) return { ok: false, error: "单个账号最多创建 20 个站点" };
  const domain = prefix + "." + base;
  if (domainsStore.domains.some((x) => x.domain === domain)) return { ok: false, error: "该域名已被使用" };
  const proxyName = String(body.proxyName || prefix + "-web").trim();
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(proxyName)) return { ok: false, error: "代理名称格式不正确" };
  if (domainsStore.domains.some((x) => x.proxyName === proxyName)) return { ok: false, error: "该代理名称已被使用" };
  const allowParsed = normalizeAllowIps(body.allowIps);
  if (!allowParsed.ok) return { ok: false, error: allowParsed.error };
  const entry = {
    domain, prefix, base, owner: ownerUser.username, proxy: proxyName, proxyName,
    localIP, localPort, proto: "https", frpcType: "http", certMode: "acme", certState: "provisioning",
    status: "provisioning", createdAt: Date.now(), certIssuedAt: 0, certExpires: "", error: "", lastCheck: null, nginx: {},
    allowIps: allowParsed.list,
  };
  ensureEntryAccess(entry);
  domainsStore.domains.unshift(entry);
  saveDomains();
  audit({ type: "site_create", userId: ownerUser.id, username: ownerUser.username, domain, proxy: proxyName, localPort, allowed: true });
  setTimeout(() => provisionSite(entry), 80);
  return { ok: true, site: domainView(entry), config: siteFrpcConfig(entry) };
}

async function domainAction(body, user) {
  if (!user) return { ok: false, error: "login required" };
  const isAdmin = user.role === "admin";
  const action = String(body.action || "");
  const domain = String(body.domain || "").trim().toLowerCase();
  if (action === "add") {
    if (body.prefix || body.base) return createSite(body, user);
    if (!isAdmin) return { ok: false, error: "普通用户请通过自定义三级域名创建站点" };
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return { ok: false, error: "域名格式不正确" };
    let e = domainsStore.domains.find((x) => x.domain === domain);
    if (e) return { ok: false, error: "该域名已存在" };
    e = {
      domain, proxy: body.proxy || "", proxyName: body.proxy || "", client: body.client || "",
      proto: body.proto || "http", certMode: body.cert || (body.proto === "https" ? "auto" : "none"),
      owner: user.username, createdAt: Date.now(), lastCheck: null,
    };
    ensureEntryAccess(e);
    domainsStore.domains.unshift(e);
    saveDomains();
    await checkDomain(e);
    return { ok: true, domain: domainView(e) };
  }
  const e = domainsStore.domains.find((x) => x.domain === domain);
  if (!e) return { ok: false, error: "域名不存在" };
  if (!isAdmin && e.owner !== user.username) return { ok: false, error: "无权操作该站点" };
  if (action === "delete") {
    let warning = "";
    if (e.owner) {
      const r = await removeSiteFiles(e);
      if (!r.ok) warning = r.error;
    }
    domainsStore.domains = domainsStore.domains.filter((x) => x.domain !== domain);
    saveDomains();
    return { ok: true, warning };
  }
  if (action === "verify") {
    await checkDomain(e);
    if (e.owner && e.lastCheck) {
      if (e.lastCheck.certState === "ok") { e.certState = "ok"; e.certExpires = e.lastCheck.certExpires; }
      else if (e.lastCheck.certState === "error") { e.certState = "error"; e.error = e.lastCheck.error || "证书校验失败"; }
      saveDomains();
    }
    try {
      const d = await collectDashboard(false);
      decorateEntries([e], d.proxies);
    } catch (err) {}
    return { ok: true, domain: domainView(e) };
  }
  if (action === "reprovision") {
    if (!isAdmin) return { ok: false, error: "需要管理员权限" };
    if (!e.owner) return { ok: false, error: "仅自定义站点支持自动签发" };
    provisionSite(e, true);
    return { ok: true, msg: "已开始重新签发证书" };
  }
  if (action === "update") {
    if (body.localPort !== undefined) {
      const port = parseInt(body.localPort, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "本地端口需在 1-65535 之间" };
      e.localPort = port;
    }
    if (body.localIP) {
      const ip = String(body.localIP).trim();
      if (!/^[a-zA-Z0-9.:_-]{1,64}$/.test(ip)) return { ok: false, error: "本地地址格式不正确" };
      e.localIP = ip;
    }
    if (isAdmin && body.owner) {
      const ownerUser = findUser(body.owner);
      if (!ownerUser || !ownerUser.enabled) return { ok: false, error: "归属用户不存在或已禁用" };
      e.owner = ownerUser.username;
    }
    if (body.proxy) e.proxy = body.proxy;
    if (body.client) e.client = body.client;
    if (body.proto && !e.owner) e.proto = body.proto;
    if (body.cert && !e.owner) e.certMode = body.cert;
    saveDomains();
    if (!e.owner) await checkDomain(e);
    return { ok: true, domain: domainView(e) };
  }
  return { ok: false, error: "unknown action" };
}

/* ------------------------------- config ------------------------------- */
function verifyConfig(content) {
  const tmp = path.join(os.tmpdir(), "frps.verify." + process.pid + "." + Date.now() + ".toml");
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try {
      const out = execFileSync(FRPS_BIN, ["verify", "-c", tmp], { encoding: "utf8", timeout: 5000 });
      return { ok: true, out: out.trim() };
    } catch (e) {
      const out = String(e.stdout || "") + String(e.stderr || "");
      return { ok: false, out: out.trim() || e.message };
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) {}
  }
}

function saveConfig(content, restart) {
  const verified = verifyConfig(content);
  if (!verified.ok) return { ok: false, error: "配置校验失败", verify: verified.out };
  const ts = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
  const backup = FRPS_CONFIG + ".bak-" + ts;
  let mode = 0o600;
  try { mode = fs.statSync(FRPS_CONFIG).mode & 0o777; } catch (e) {}
  try { fs.copyFileSync(FRPS_CONFIG, backup); } catch (e) { return { ok: false, error: "备份失败: " + e.message }; }
  try {
    fs.writeFileSync(FRPS_CONFIG, content, { mode });
  } catch (e) { return { ok: false, error: "写入失败: " + e.message }; }
  let restarted = false;
  if (restart) {
    if (PLAT === "linux" && systemdInstalled()) { tryExec("systemctl", ["restart", FRPS_SERVICE]); restarted = true; }
    else { stop(); setTimeout(start, 1200); restarted = true; }
  }
  return { ok: true, backup, verify: verified.out, restarted };
}

/* -------------------------------- utils ------------------------------- */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (d) => {
      size += d.length;
      if (size > limit) { reject(new Error("body too large")); req.destroy(); return; }
      body += d;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,X-Agent-Token",
    "Cache-Control": "no-store",
  };
  const cookie = res.getHeader("Set-Cookie");
  if (cookie) headers["Set-Cookie"] = cookie;
  res.writeHead(code, headers);
  res.end(body);
}

function authorized(req, url) {
  if (!TOKEN) return true;
  return req.headers["x-agent-token"] === TOKEN || url.searchParams.get("token") === TOKEN;
}

function scopedProxySet(user) {
  const sites = domainsStore.domains.filter((d) => d.owner === user.username);
  const names = new Set(sites.map((d) => d.proxyName).filter(Boolean));
  const domains = new Set(sites.map((d) => d.domain));
  return { sites, names, domains };
}

function filterProxies(proxies, user) {
  if (user.role === "admin") return proxies;
  const scope = scopedProxySet(user);
  return proxies.filter((p) => scope.names.has(p.name) || (p.customDomains || []).some((d) => scope.domains.has(d)));
}

async function buildOverview(user) {
  const d = await collectDashboard(false);
  const entries = readFrpsLogLines(600).map(parseLogLine).filter(Boolean);
  const isAdmin = user && user.role === "admin";
  const proxies = user ? filterProxies(d.proxies, user) : d.proxies;
  const derived = deriveClients(entries, proxies, d.server);
  const allDomains = mergeDomains(d.proxies);
  decorateEntries(allDomains, d.proxies);
  const domains = (isAdmin ? allDomains : allDomains.filter((x) => x.owner === user.username)).map(domainView);
  let events = deriveEvents(entries);
  if (!isAdmin) {
    const names = new Set(proxies.map((p) => p.name));
    const doms = new Set(domains.map((x) => x.domain));
    events = events.filter((e) => names.has(e.who) || doms.has(e.who));
    derived.clientCount = derived.clients.length;
    derived.clientUnidentified = 0;
  }
  const todayOut = proxies.reduce((a, p) => a + (p.todayTrafficOut || 0), 0);
  const todayIn = proxies.reduce((a, p) => a + (p.todayTrafficIn || 0), 0);
  const typeCount = {};
  for (const p of proxies) typeCount[p.type] = (typeCount[p.type] || 0) + 1;
  const conns = proxies.reduce((a, p) => a + (p.curConns || 0), 0);
  const metrics = isAdmin ? metricsRange("24h") : { range: "24h", points: [], sampling: false };
  return {
    ok: true,
    ts: Date.now(),
    server: {
      version: d.server.version,
      bindPort: d.server.bindPort,
      vhostHTTPPort: d.server.vhostHTTPPort,
      vhostHTTPSPort: d.server.vhostHTTPSPort,
      allowPortsStr: isAdmin ? d.server.allowPortsStr : "",
      totalTrafficIn: isAdmin ? d.server.totalTrafficIn : todayIn,
      totalTrafficOut: isAdmin ? d.server.totalTrafficOut : todayOut,
      curConns: isAdmin ? d.server.curConns : conns,
      clientCounts: isAdmin ? d.server.clientCounts : derived.clients.length,
      proxyTypeCount: isAdmin ? (d.server.proxyTypeCount || {}) : typeCount,
      todayTrafficIn: todayIn,
      todayTrafficOut: todayOut,
    },
    proxies,
    clients: derived.clients,
    clientCount: derived.clientCount,
    clientUnidentified: derived.clientUnidentified,
    domains,
    events,
    metrics24: metrics,
    publicHost: PUBLIC_HOST,
    publicIp: PUBLIC_IP,
    logPath: isAdmin ? frpsLogPath() : "",
    role: user ? user.role : "anonymous",
    user: user ? publicUser(user) : null,
  };
}

/* -------------------------------- server ------------------------------ */
async function handleUsers(req, current) {
  if (req.method === "GET") {
    return { code: 200, data: { ok: true, users: usersStore.users.map(publicUser), activeAdminCount: activeAdminCount() } };
  }
  if (req.method !== "POST") return { code: 405, data: { ok: false, error: "method not allowed" } };
  const raw = await readBody(req, 256 * 1024);
  let data;
  try { data = JSON.parse(raw || "{}"); } catch (e) { return { code: 400, data: { ok: false, error: "invalid JSON" } }; }
  const action = String(data.action || "create");
  if (action === "create") {
    const username = String(data.username || "").trim();
    const password = String(data.password || "");
    const role = data.role === "admin" ? "admin" : "user";
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) return { code: 400, data: { ok: false, error: "用户名需为 3-32 位字母、数字、下划线、点或短横线" } };
    if (password.length < 8) return { code: 400, data: { ok: false, error: "密码至少 8 位" } };
    if (findUser(username)) return { code: 400, data: { ok: false, error: "用户名已存在" } };
    const h = hashPassword(password);
    const user = {
      id: "u_" + crypto.randomBytes(6).toString("hex"), username,
      displayName: String(data.displayName || username).trim().slice(0, 40), role,
      salt: h.salt, hash: h.hash, enabled: data.enabled !== false, createdAt: Date.now(), lastLoginAt: 0,
      mustChangePassword: data.mustChangePassword !== false,
    };
    usersStore.users.push(user);
    saveUsers();
    return { code: 200, data: { ok: true, user: publicUser(user) } };
  }
  const target = data.id ? userById(String(data.id)) : findUser(String(data.username || ""));
  if (!target) return { code: 404, data: { ok: false, error: "用户不存在" } };
  if (action === "update") {
    const nextRole = data.role === "admin" ? "admin" : data.role === "user" ? "user" : target.role;
    const nextEnabled = data.enabled === undefined ? target.enabled : !!data.enabled;
    const wasActiveAdmin = target.role === "admin" && target.enabled;
    const willActiveAdmin = nextRole === "admin" && nextEnabled;
    if (wasActiveAdmin && !willActiveAdmin && activeAdminCount() <= 1) {
      return { code: 400, data: { ok: false, error: "至少需要保留一个启用状态的管理员" } };
    }
    if (target.id === current.user.id && !nextEnabled) return { code: 400, data: { ok: false, error: "不能禁用当前登录账号" } };
    if (data.displayName !== undefined) target.displayName = String(data.displayName).trim().slice(0, 40) || target.username;
    if (data.role !== undefined) target.role = nextRole;
    if (data.enabled !== undefined) target.enabled = nextEnabled;
    saveUsers();
    return { code: 200, data: { ok: true, user: publicUser(target) } };
  }
  if (action === "reset") {
    const password = String(data.password || "");
    if (password.length < 8) return { code: 400, data: { ok: false, error: "密码至少 8 位" } };
    const h = hashPassword(password);
    target.salt = h.salt; target.hash = h.hash; target.mustChangePassword = true;
    saveUsers();
    for (const [sid, s] of sessions) if (s.userId === target.id) sessions.delete(sid);
    return { code: 200, data: { ok: true, user: publicUser(target) } };
  }
  if (action === "reset2fa") {
    delete target.totpSecret;
    delete target.totpPendingSecret;
    delete target.recoveryCodes;
    delete target.lastTotpStep;
    target.totpEnabled = false;
    saveUsers();
    audit({ type: "2fa_reset", userId: target.id, username: target.username, admin: current.user.username, allowed: true });
    return { code: 200, data: { ok: true, user: publicUser(target) } };
  }
  if (action === "delete") {
    if (target.id === current.user.id) return { code: 400, data: { ok: false, error: "不能删除当前登录账号" } };
    if (target.role === "admin" && target.enabled && activeAdminCount() <= 1) {
      return { code: 400, data: { ok: false, error: "至少需要保留一个启用状态的管理员" } };
    }
    usersStore.users = usersStore.users.filter((u) => u.id !== target.id);
    saveUsers();
    for (const [sid, s] of sessions) if (s.userId === target.id) sessions.delete(sid);
    return { code: 200, data: { ok: true } };
  }
  return { code: 400, data: { ok: false, error: "unknown action" } };
}

/* ---------------------------- client api ------------------------------ */
function syncUserHttpTunnels(user) {
  let changed = false;
  for (const d of domainsStore.domains) {
    if (d.owner !== user.username) continue;
    if (ensureEntryAccess(d)) changed = true;
    const existing = tunnelsStore.tunnels.find((t) => t.userId === user.id && t.kind === "http" && t.domain === d.domain);
    if (existing) {
      if (existing.accessHash !== d.accessHash) {
        existing.accessToken = d.accessToken;
        existing.accessHash = d.accessHash;
        changed = true;
      }
      if (JSON.stringify(existing.allowIps || []) !== JSON.stringify(d.allowIps || [])) {
        existing.allowIps = d.allowIps || [];
        changed = true;
      }
      continue;
    }
    tunnelsStore.tunnels.push({
      id: "t_" + crypto.randomBytes(6).toString("hex"),
      owner: user.username, userId: user.id, deviceId: "",
      kind: "http", proxyName: d.proxyName || d.proxy || ("web-" + crypto.randomBytes(3).toString("hex")),
      localIP: d.localIP || "127.0.0.1", localPort: d.localPort || 0,
      domain: d.domain, base: d.base || "", prefix: d.prefix || "",
      displayName: d.prefix || d.domain, preset: "web",
      createdAt: d.createdAt || Date.now(), enabled: true,
      accessToken: d.accessToken, accessHash: d.accessHash,
    });
    changed = true;
  }
  if (changed) { saveTunnels(); saveDomains(); }
}

function clientTunnelView(t, proxies) {
  const base = {
    id: t.id, kind: t.kind, proxyName: t.proxyName, localIP: t.localIP || "127.0.0.1",
    localPort: t.localPort || 0, displayName: t.displayName || t.proxyName,
    preset: t.preset || "", enabled: !!t.enabled, createdAt: t.createdAt || 0,
    remotePort: t.remotePort || null, domain: t.domain || "",
    allowIps: Array.isArray(t.allowIps) ? t.allowIps : [],
  };
  if (t.kind === "http") {
    const site = domainsStore.domains.find((d) => d.domain === t.domain);
    if (!site) {
      return Object.assign(base, {
        status: "error", publicAddress: "https://" + t.domain, publicHost: t.domain,
        publicPort: 443, certState: "error", certExpires: "", dns: "待解析",
        client: "", proxyActive: false, error: "站点记录不存在，请删除后重建", trafficIn: 0, trafficOut: 0,
      });
    }
    decorateEntries([site], proxies || []);
    const v = domainView(site);
    return Object.assign(base, {
      status: !t.enabled ? "disabled" : v.status,
      publicAddress: "https://" + t.domain, publicHost: t.domain, publicPort: 443,
      certState: v.certState, certExpires: v.certExpires || "", dns: v.dns,
      client: v.client, proxyActive: !!v.proxyActive, error: v.error || "",
      trafficIn: v.trafficIn || 0, trafficOut: v.trafficOut || 0,
    });
  }
  const p = (proxies || []).find((x) => x.name === t.proxyName);
  let status = "pending";
  if (!t.enabled) status = "disabled";
  else if (p) status = p.status === "active" ? "active" : p.status === "disabled" ? "error" : "pending";
  if (t.kind === "stcp" || t.kind === "xtcp") {
    return Object.assign(base, {
      status, publicAddress: "私有隧道 · 需访问端配置", publicHost: "", publicPort: 0,
      certState: "", certExpires: "", dns: "", client: p ? (p.client || p.clientVersion || "") : "",
      proxyActive: !!p, error: "", trafficIn: p ? (p.todayTrafficIn || 0) : 0,
      trafficOut: p ? (p.todayTrafficOut || 0) : 0,
    });
  }
  return Object.assign(base, {
    status, publicAddress: (PUBLIC_HOST || "nexgate.yunti.uno") + ":" + t.remotePort,
    publicHost: PUBLIC_HOST || "nexgate.yunti.uno", publicPort: t.remotePort || 0,
    certState: "", certExpires: "", dns: "", client: p ? (p.client || p.clientVersion || "") : "",
    proxyActive: !!p, error: "", trafficIn: p ? (p.todayTrafficIn || 0) : 0,
    trafficOut: p ? (p.todayTrafficOut || 0) : 0,
  });
}

async function handleClientApi(req, res, url, p) {
  const prefix = "/api/client/v1";
  const method = req.method;
  if (p === prefix + "/login") {
    if (method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
    const ip = clientIp(req);
    const wait = loginBlocked(ip);
    if (wait) return send(res, 429, { ok: false, error: "尝试次数过多，请 " + wait + " 秒后再试" });
    let data;
    try { data = JSON.parse((await readBody(req, 64 * 1024)) || "{}"); }
    catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
    const user = findUser(String(data.username || "").trim());
    if (!user || !user.enabled || !verifyPassword(user, String(data.password || ""))) {
      loginFailed(ip);
      audit({ type: "client_login", username: String(data.username || "").slice(0, 60), ip, allowed: false, reason: "invalid credentials" });
      return send(res, 401, { ok: false, error: "用户名或密码错误" });
    }
    if (user.totpEnabled) {
      const code = String(data.code || data.totpCode || "").trim();
      if (!code) return send(res, 401, { ok: false, need2fa: true, error: "请输入两步验证码" });
      const tf = verifySecondFactor(user, code);
      if (!tf.ok) {
        loginFailed(ip);
        audit({ type: "client_2fa", userId: user.id, username: user.username, ip, allowed: false, reason: tf.reason });
        return send(res, 401, { ok: false, need2fa: true, error: tf.reason });
      }
      saveUsers();
      audit({ type: "client_2fa", userId: user.id, username: user.username, ip, allowed: true, method: tf.type });
    }
    loginSuccess(ip);
    const deviceId = /^[A-Za-z0-9_-]{8,64}$/.test(String(data.deviceId || ""))
      ? String(data.deviceId) : "d_" + crypto.randomBytes(8).toString("hex");
    const deviceName = String(data.deviceName || "Windows 客户端").slice(0, 60);
    const token = newClientToken(user, deviceId, deviceName, ip);
    user.lastLoginAt = Date.now();
    saveUsers();
    log("[client] login " + user.username + " device=" + deviceName + " ip=" + ip);
    audit({ type: "client_login", userId: user.id, username: user.username, deviceId, deviceName, ip, allowed: true });
    return send(res, 200, {
      ok: true, token: token.raw, expiresAt: token.expiresAt,
      user: publicUser(user), server: { host: PUBLIC_HOST, port: parseTomlValue(readConfigText(), "bindPort") || "7000" },
      tunnelLimit: CLIENT_TUNNEL_LIMIT,
    });
  }
  const auth = clientAuth(req);
  if (!auth) return send(res, 401, { ok: false, error: "客户端令牌无效或已过期", code: "client_auth_required" });
  const user = auth.user;
  if (p === prefix + "/logout") {
    revokeClientToken(auth.token);
    return send(res, 200, { ok: true });
  }
  if (p === prefix + "/me") {
    return send(res, 200, {
      ok: true, user: publicUser(user),
      device: { id: auth.token.deviceId, name: auth.token.deviceName, expiresAt: auth.token.expiresAt },
      server: { host: PUBLIC_HOST, port: parseTomlValue(readConfigText(), "bindPort") || "7000" },
      tunnelLimit: CLIENT_TUNNEL_LIMIT,
    });
  }
  if (p === prefix + "/config") {
    syncUserHttpTunnels(user);
    const list = tunnelsStore.tunnels.filter((t) => t.userId === user.id && t.enabled);
    return send(res, 200, {
      ok: true, content: frpcConfigForTunnels(list, auth.raw), tunnelCount: list.length,
      server: { host: PUBLIC_HOST, port: parseTomlValue(readConfigText(), "bindPort") || "7000" },
    });
  }
  if (p === prefix + "/tunnels") {
    if (method === "GET") {
      syncUserHttpTunnels(user);
      let proxies = [];
      try { const d = await collectDashboard(false); proxies = d.proxies; } catch (e) {}
      const list = tunnelsStore.tunnels.filter((t) => t.userId === user.id).map((t) => clientTunnelView(t, proxies));
      return send(res, 200, { ok: true, tunnels: list, tunnelLimit: CLIENT_TUNNEL_LIMIT });
    }
    if (method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
    syncUserHttpTunnels(user);
    if (tunnelsStore.tunnels.filter((t) => t.userId === user.id).length >= CLIENT_TUNNEL_LIMIT) {
      return send(res, 409, { ok: false, error: "已达到隧道数量上限（" + CLIENT_TUNNEL_LIMIT + "）" });
    }
    let body;
    try { body = JSON.parse((await readBody(req, 128 * 1024)) || "{}"); }
    catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
    const kind = String(body.kind || "http").toLowerCase();
    const allowParsed = normalizeAllowIps(body.allowIps);
    if (!allowParsed.ok) return send(res, 400, { ok: false, error: allowParsed.error });
    const allowIps = allowParsed.list;
    const localPort = parseInt(body.localPort, 10);
    const localIP = String(body.localIP || "127.0.0.1").trim();
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      return send(res, 400, { ok: false, error: "本地端口需在 1-65535 之间" });
    }
    if (!/^[a-zA-Z0-9.:_-]{1,64}$/.test(localIP)) return send(res, 400, { ok: false, error: "本地地址格式不正确" });
    if (kind === "http") {
      const prefixName = String(body.prefix || "").trim().toLowerCase();
      const base = String(body.base || "").trim().toLowerCase();
      const proxyName = String(body.proxyName || (prefixName + "-web")).trim();
      if (proxyNameTaken(proxyName)) return send(res, 400, { ok: false, error: "代理名称已被使用" });
      const created = createSite({
        prefix: prefixName, base, localPort, localIP, proxyName,
        displayName: body.displayName, allowIps,
      }, user);
      if (!created.ok) return send(res, 400, created);
      const site = created.site;
      const siteEntry = domainsStore.domains.find((d) => d.domain === site.domain);
      if (!siteEntry) return send(res, 500, { ok: false, error: "站点创建后未找到记录" });
      ensureEntryAccess(siteEntry);
      const t = {
        id: "t_" + crypto.randomBytes(6).toString("hex"),
        owner: user.username, userId: user.id, deviceId: auth.token.deviceId,
        kind: "http", proxyName: site.proxyName, localIP, localPort,
        domain: site.domain, base, prefix: prefixName,
        displayName: String(body.displayName || site.prefix || site.domain).slice(0, 60),
        preset: String(body.preset || "web").slice(0, 40),
        createdAt: Date.now(), enabled: true,
        accessToken: siteEntry.accessToken, accessHash: siteEntry.accessHash,
        allowIps: siteEntry.allowIps || [],
      };
      tunnelsStore.tunnels.push(t);
      saveTunnels();
      log("[client] tunnel create http " + user.username + " " + site.domain);
      audit({ type: "tunnel_create", userId: user.id, username: user.username, deviceId: auth.token.deviceId, tunnelId: t.id, proxy: t.proxyName, kind: "http", domain: t.domain, allowed: true });
      return send(res, 200, {
        ok: true, tunnel: clientTunnelView(t, []),
        config: frpcConfigForTunnels(tunnelsStore.tunnels.filter((x) => x.userId === user.id && x.enabled), auth.raw),
      });
    }
    if (kind !== "tcp" && kind !== "udp" && kind !== "stcp" && kind !== "xtcp") return send(res, 400, { ok: false, error: "不支持的隧道类型" });
    const p2p = kind === "stcp" || kind === "xtcp";
    const secretKey = p2p ? (String(body.secretKey || "").trim() || crypto.randomBytes(18).toString("base64url")) : "";
    const remotePort = p2p ? null : await allocateRemotePort(body.remotePort);
    if (!p2p && !remotePort) return send(res, 409, { ok: false, error: "远程端口已用尽或指定端口不可用" });
    const proxyName = String(body.proxyName || ("t-" + crypto.randomBytes(4).toString("hex"))).trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(proxyName)) return send(res, 400, { ok: false, error: "代理名称格式不正确" });
    if (proxyNameTaken(proxyName)) return send(res, 400, { ok: false, error: "代理名称已被使用" });
    const t = {
      id: "t_" + crypto.randomBytes(6).toString("hex"),
      owner: user.username, userId: user.id, deviceId: auth.token.deviceId,
      kind, proxyName, localIP, localPort, remotePort, secretKey,
      displayName: String(body.displayName || (kind.toUpperCase() + " " + localPort)).slice(0, 60),
      preset: String(body.preset || kind).slice(0, 40),
      createdAt: Date.now(), enabled: true,
      allowIps,
    };
    ensureEntryAccess(t);
    tunnelsStore.tunnels.push(t);
    saveTunnels();
    log("[client] tunnel create " + kind + " " + user.username + " :" + remotePort);
    audit({ type: "tunnel_create", userId: user.id, username: user.username, deviceId: auth.token.deviceId, tunnelId: t.id, proxy: t.proxyName, kind, remotePort, allowed: true });
    return send(res, 200, {
      ok: true, tunnel: clientTunnelView(t, []),
      config: frpcConfigForTunnels(tunnelsStore.tunnels.filter((x) => x.userId === user.id && x.enabled), auth.raw),
    });
  }
  const vv = new RegExp("^" + prefix + "/tunnels/([A-Za-z0-9_]+)/visitor$").exec(p);
  if (vv) {
    if (method !== "GET") return send(res, 405, { ok: false, error: "method not allowed" });
    const t = tunnelsStore.tunnels.find((x) => x.id === vv[1] && x.userId === user.id);
    if (!t) return send(res, 404, { ok: false, error: "隧道不存在" });
    if (t.kind !== "stcp" && t.kind !== "xtcp") return send(res, 400, { ok: false, error: "只有 STCP/XTCP 隧道需要访问端配置" });
    const bindPort = parseInt(url.searchParams.get("bindPort") || "0", 10);
    if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) return send(res, 400, { ok: false, error: "bindPort 不合法" });
    const text = readConfigText();
    const token = parseTomlValue(text, "auth.token") || "";
    const port = parseTomlValue(text, "bindPort") || "7000";
    const host = PUBLIC_HOST || "nexgate.yunti.uno";
    const content = "serverAddr = " + JSON.stringify(host) + "\n" +
      "serverPort = " + port + "\n" +
      "auth.method = \"token\"\n" +
      "auth.token = " + JSON.stringify(token) + "\n" +
      "metadatas.clientToken = " + JSON.stringify(auth.raw) + "\n\n" +
      "[[visitors]]\n" +
      "name = " + JSON.stringify(t.proxyName + "-visitor") + "\n" +
      "type = " + JSON.stringify(t.kind) + "\n" +
      "serverName = " + JSON.stringify(t.proxyName) + "\n" +
      "secretKey = " + JSON.stringify(t.secretKey || "") + "\n" +
      "bindAddr = \"127.0.0.1\"\n" +
      "bindPort = " + bindPort + "\n";
    return send(res, 200, { ok: true, kind: t.kind, content });
  }
  const mm = new RegExp("^" + prefix + "/tunnels/([A-Za-z0-9_]+)$").exec(p);
  if (mm) {
    const t = tunnelsStore.tunnels.find((x) => x.id === mm[1] && x.userId === user.id);
    if (!t) return send(res, 404, { ok: false, error: "隧道不存在" });
    if (method === "GET") {
      let proxies = [];
      try { const d = await collectDashboard(false); proxies = d.proxies; } catch (e) {}
      return send(res, 200, { ok: true, tunnel: clientTunnelView(t, proxies) });
    }
    if (method === "PATCH") {
      let body;
      try { body = JSON.parse((await readBody(req, 32 * 1024)) || "{}"); }
      catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
      if (body.enabled !== undefined) t.enabled = !!body.enabled;
      if (body.displayName !== undefined) t.displayName = String(body.displayName).slice(0, 60) || t.displayName;
      if (body.allowIps !== undefined) {
        const parsed = normalizeAllowIps(body.allowIps);
        if (!parsed.ok) return send(res, 400, { ok: false, error: parsed.error });
        t.allowIps = parsed.list;
        if (t.kind === "http" && t.domain) {
          const site = domainsStore.domains.find((d) => d.domain === t.domain);
          if (site) {
            site.allowIps = parsed.list;
            saveDomains();
            try { writeSiteNginx(site); const r = nginxReload(); if (!r.ok) log("[agent] nginx reload failed: " + r.error); } catch (e) {}
          }
        }
      }
      saveTunnels();
      return send(res, 200, { ok: true, tunnel: clientTunnelView(t, []) });
    }
    if (method === "DELETE") {
      let warning = "";
      if (t.kind === "http" && t.domain) {
        const removed = await domainAction({ action: "delete", domain: t.domain }, user);
        if (!removed.ok) warning = removed.error || "";
      }
      tunnelsStore.tunnels = tunnelsStore.tunnels.filter((x) => x.id !== t.id);
      saveTunnels();
      log("[client] tunnel delete " + user.username + " " + t.id);
      audit({ type: "tunnel_delete", userId: user.id, username: user.username, deviceId: auth.token.deviceId, tunnelId: t.id, proxy: t.proxyName, kind: t.kind, allowed: true });
      return send(res, 200, { ok: true, restartRequired: true, warning });
    }
    return send(res, 405, { ok: false, error: "method not allowed" });
  }
  return send(res, 404, { ok: false, error: "not found" });
}

/* ---------------------------- frps plugin ----------------------------- */
function normalizeAllowIps(input) {
  const raw = Array.isArray(input) ? input : String(input || "").split(/[\s,;]+/);
  const out = [];
  for (const item of raw) {
    const s = String(item || "").trim();
    if (!s) continue;
    if (/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(s)) {
      const test = s.split("/")[0].split(".").map(Number);
      if (test.some((n) => n > 255)) return { ok: false, error: "IP 地址不合法: " + s };
      const bits = s.includes("/") ? Number(s.split("/")[1]) : 32;
      if (bits < 0 || bits > 32) return { ok: false, error: "CIDR 前缀不合法: " + s };
      out.push(s);
    } else if (/^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(s) && s.includes(":")) {
      out.push(s);
    } else {
      return { ok: false, error: "IP 或 CIDR 不合法: " + s };
    }
  }
  return { ok: true, list: Array.from(new Set(out)).slice(0, 50) };
}
function ipv4ToInt(ip) {
  return ip.split(".").reduce((n, x) => ((n << 8) | Number(x)) >>> 0, 0) >>> 0;
}
function remoteIp(addr) {
  const s = String(addr || "");
  if (s.startsWith("[")) { const i = s.indexOf("]"); return i > 0 ? s.slice(1, i) : s; }
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) return s.split(":")[0];
  return s;
}
function ipAllowed(ip, list) {  if (!list || !list.length) return true;
  const remote = String(ip || "").replace(/^::ffff:/, "");
  for (const rule of list) {
    if (rule === remote) return true;
    if (remote.includes(":") || rule.includes(":")) {
      if (rule === remote) return true;
      continue;
    }
    const [net, bitsRaw] = rule.split("/");
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(remote)) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((ipv4ToInt(remote) & mask) === (ipv4ToInt(net) & mask)) return true;
  }
  return false;
}
function findGrantByProxy(proxyName) {
  const t = tunnelsStore.tunnels.find((x) => x.proxyName === proxyName);
  if (t) return { tunnel: t, allowIps: t.allowIps || [] };
  const s = domainsStore.domains.find((x) => x.proxyName === proxyName || x.proxy === proxyName);
  if (s) return { site: s, allowIps: s.allowIps || [] };
  return null;
}
function validateMeta(metas) {
  const ct = String((metas || {}).clientToken || "").trim();
  const tt = String((metas || {}).tunnelToken || "").trim();
  if (ct) {
    const tokenHash = hashClientToken(ct);
    const token = clientTokensStore.tokens.find((t) => t.hash === tokenHash);
    const user = token ? userById(token.userId) : null;
    const base = token ? { userId: token.userId, username: token.username, deviceId: token.deviceId || "", tokenHash } : {};
    if (!token || token.revoked || token.expiresAt <= Date.now()) {
      return Object.assign({ ok: false, reason: "设备令牌无效或已被撤销" }, base);
    }
    if (!user || !user.enabled) return Object.assign({ ok: false, reason: "账号已被禁用" }, base);
    return { ok: true, type: "client", tokenHash, user, deviceId: token.deviceId || "", accessHash: "" };
  }
  if (tt) {
    const accessHash = hashClientToken(tt);
    const grant = findAccessGrant(accessHash);
    if (!grant) return { ok: false, reason: "隧道令牌无效" };
    const user = grant.userId ? userById(grant.userId) : findUser(grant.username);
    if (!user || !user.enabled) return { ok: false, reason: "账号已被禁用" };
    if (grant.tunnel && !grant.tunnel.enabled) return { ok: false, reason: "隧道已停用" };
    return { ok: true, type: "tunnel", accessHash, user, deviceId: grant.deviceId || "", grant };
  }
  return { ok: false, reason: "客户端未携带平台授权令牌，禁止使用共享 token 直接注册代理" };
}

function frpsReply(res, allow, reason) {
  return send(res, 200, { reject: !allow, reject_reason: allow ? "" : (reason || "denied"), unchange: true });
}

async function handleFrpsPlugin(req, res, url) {
  const remote = String((req.socket && req.socket.remoteAddress) || "");
  if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
    return send(res, 403, { ok: false, error: "loopback only" });
  }
  let body;
  try { body = JSON.parse((await readBody(req, 256 * 1024)) || "{}"); }
  catch (e) { return frpsReply(res, false, "invalid plugin body"); }
  const op = String(url.searchParams.get("op") || body.op || "");
  const content = body.content || {};
  if (op === "Login") {
    const info = validateMeta(content.metas || {});
    const runId = String(content.run_id || "");
    if (!info.ok) {
      audit({ type: "frps_login", runId, userId: info.userId, username: info.username, deviceId: info.deviceId, authType: info.type, allowed: false, reason: info.reason, clientAddress: content.client_address || "" });
      return frpsReply(res, false, info.reason);
    }
    audit({ type: "frps_login", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, authType: info.type, allowed: true, clientAddress: content.client_address || "" });
    return frpsReply(res, true);
  }
  if (op === "NewProxy" || op === "NewWorkConn" || op === "Ping" || op === "CloseProxy" || op === "NewUserConn") {
    const userInfo = content.user || {};
    const runId = String(userInfo.run_id || content.run_id || "");
    const info = validateMeta(userInfo.metas || {});
    if (!info.ok) {
      audit({ type: "frps_" + op.toLowerCase(), runId, userId: info.userId, username: info.username, deviceId: info.deviceId, authType: info.type, proxy: content.proxy_name, allowed: false, reason: info.reason });
      return frpsReply(res, false, info.reason);
    }
    if (op === "NewWorkConn" || op === "Ping" || op === "CloseProxy") return frpsReply(res, true);
    if (op === "NewUserConn") {
      const grant = findGrantByProxy(String(content.proxy_name || ""));
      if (!grant) {
        audit({ type: "frps_newuserconn", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, remote: content.remote_addr, allowed: false, reason: "proxy not registered" });
        return frpsReply(res, false, "代理未在平台登记");
      }
      if (!ipAllowed(remoteIp(content.remote_addr), grant.allowIps)) {
        audit({ type: "frps_newuserconn", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, remote: content.remote_addr, allowed: false, reason: "source ip denied" });
        return frpsReply(res, false, "来源 IP 不在白名单内");
      }
      audit({ type: "frps_newuserconn", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, remote: content.remote_addr, allowed: true });
      return frpsReply(res, true);
    }
    let grant = null;
    if (info.type === "tunnel") {
      grant = info.grant || findAccessGrant(info.accessHash);
    } else {
      const proxyToken = String((content.metas || {}).tunnelToken || "").trim();
      if (!proxyToken) {
        audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "missing tunnel token" });
        return frpsReply(res, false, "代理缺少隧道令牌");
      }
      grant = findAccessGrant(hashClientToken(proxyToken));
      if (grant && grant.userId !== info.user.id) {
        audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "tunnel owner mismatch" });
        return frpsReply(res, false, "不能使用其他账号的隧道令牌");
      }
    }
    if (!grant) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "tunnel token invalid" });
      return frpsReply(res, false, "隧道令牌无效");
    }
    const owner = grant.userId ? userById(grant.userId) : findUser(grant.username);
    if (!owner || !owner.enabled) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "owner disabled" });
      return frpsReply(res, false, "账号已被禁用");
    }
    if (grant.tunnel && !grant.tunnel.enabled) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "tunnel disabled" });
      return frpsReply(res, false, "隧道已停用");
    }
    if (info.type === "client" && grant.tunnel && grant.tunnel.deviceId && info.deviceId && grant.tunnel.deviceId !== info.deviceId) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "device mismatch" });
      return frpsReply(res, false, "隧道属于其他设备，不能在本设备启动");
    }
    const expectedName = grant.tunnel ? grant.tunnel.proxyName : grant.site.proxyName;
    const expectedType = grant.tunnel ? grant.tunnel.kind : "http";
    const expectedRemote = grant.tunnel ? Number(grant.tunnel.remotePort || 0) : 0;
    const expectedDomain = grant.tunnel ? grant.tunnel.domain : grant.site.domain;
    if (String(content.proxy_name || "") !== expectedName) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, expected: expectedName, allowed: false, reason: "proxy name mismatch" });
      return frpsReply(res, false, "代理名称未在平台登记");
    }
    if (String(content.proxy_type || "") !== expectedType) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "proxy type mismatch" });
      return frpsReply(res, false, "代理类型不允许");
    }
    if (expectedType === "http") {
      const domains = Array.isArray(content.custom_domains) ? content.custom_domains : [];
      if (domains.length !== 1 || String(domains[0]).toLowerCase() !== String(expectedDomain).toLowerCase()) {
        audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "domain mismatch" });
        return frpsReply(res, false, "自定义域名未在平台登记");
      }
    } else if (expectedType === "stcp" || expectedType === "xtcp") {
      if (String(content.sk || "") !== String(grant.tunnel ? grant.tunnel.secretKey : "")) {
        audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "secret key mismatch" });
        return frpsReply(res, false, "私有隧道密钥不匹配");
      }
    } else if (Number(content.remote_port || 0) !== expectedRemote) {
      audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, proxy: content.proxy_name, allowed: false, reason: "remote port mismatch" });
      return frpsReply(res, false, "远程端口未在平台登记");
    }
    const userTunnelCount = tunnelsStore.tunnels.filter((t) => t.userId === owner.id && t.enabled).length;
    if (userTunnelCount > CLIENT_TUNNEL_LIMIT) return frpsReply(res, false, "隧道数量超出配额");
    audit({ type: "frps_newproxy", runId, userId: info.user.id, username: info.user.username, deviceId: info.deviceId, tunnelId: grant.tunnel ? grant.tunnel.id : expectedDomain, proxy: expectedName, kind: expectedType, allowed: true });
    return frpsReply(res, true);
  }
  return send(res, 200, { reject: false, unchange: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "OPTIONS") return send(res, 204, {});
  const p = url.pathname.replace(/\/+$/, "") || "/";
  if (FRPS_PLUGIN_SECRET && p === "/internal/frps/plugin-" + FRPS_PLUGIN_SECRET) {
    if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
    try { return await handleFrpsPlugin(req, res, url); }
    catch (e) {
      log("[agent] frps plugin error: " + e.message);
      return send(res, 200, { reject: true, reject_reason: "agent plugin error: " + e.message, unchange: true });
    }
  }
  if (p.startsWith("/updates/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ok: false, error: "method not allowed" });
    const name = path.basename(p.slice("/updates/".length));
    if (!/^(latest\.json|[A-Za-z0-9._-]+\.(exe|sig|zip))$/.test(name)) return send(res, 404, { ok: false, error: "not found" });
    const file = path.join(UPDATES_DIR, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) return send(res, 404, { ok: false, error: "not found" });
      const type = name.endsWith(".json") ? "application/json; charset=utf-8"
        : name.endsWith(".sig") ? "text/plain; charset=utf-8" : "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": type, "Content-Length": stat.size,
        "Cache-Control": name === "latest.json" ? "no-store" : "public, max-age=3600",
        "Accept-Ranges": "bytes",
      });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(file).pipe(res);
    } catch (e) {
      return send(res, 404, { ok: false, error: "not found" });
    }
  }
  if (p !== "/api/health" && p.startsWith("/api") && !authorized(req, url)) {
    return send(res, 401, { ok: false, msg: "unauthorized" });
  }
  if (p.startsWith("/api/client/")) {
    try { return await handleClientApi(req, res, url, p); }
    catch (e) {
      log("[agent] client api error: " + e.message);
      if (!res.headersSent) return send(res, 500, { ok: false, error: e.message });
      return;
    }
  }
  const current = sessionFromReq(req);
  const publicApi = p === "/api/health" || p === "/api/auth/login" || p === "/api/auth/check" ||
    p === "/api/auth/me" || p === "/api/auth/logout";
  if (p.startsWith("/api") && !publicApi && !current) {
    return send(res, 401, { ok: false, error: "请先登录", code: "login_required" });
  }
  const isAdmin = !!(current && current.user.role === "admin");
  try {
    switch (p) {
      case "/":
        return send(res, 200, {
          name: "nexgate-agent", version: "1.1.0", platform: PLAT,
          endpoints: [
            "GET /api/health", "POST /api/auth/login", "GET /api/auth/check", "GET /api/auth/me",
            "POST /api/auth/logout", "POST /api/auth/password",
            "GET /api/status", "GET /api/version",
            "GET /api/overview", "GET /api/proxies", "GET /api/clients",
            "GET /api/metrics?range=24h|7d|30d", "GET /api/logs?lines=200",
            "GET /api/domains", "POST /api/domains", "GET /api/users", "POST /api/users",
            "GET /api/config", "POST /api/config",
            "POST /api/start", "POST /api/stop", "POST /api/restart",
            "POST /api/service/enable", "POST /api/service/disable",
          ],
        });
      case "/api/health":
        return send(res, 200, { ok: true, platform: PLAT, time: new Date().toISOString() });
      case "/api/auth/login": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        const ip = clientIp(req);
        const wait = loginBlocked(ip);
        if (wait) return send(res, 429, { ok: false, error: "尝试次数过多，请 " + wait + " 秒后再试" });
        let data;
        try { data = JSON.parse((await readBody(req, 64 * 1024)) || "{}"); }
        catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
        const username = String(data.username || "").trim();
        const password = String(data.password || "");
        const user = findUser(username);
        if (!user || !user.enabled || !verifyPassword(user, password)) {
          loginFailed(ip);
          return send(res, 401, { ok: false, error: "用户名或密码错误" });
        }
        if (user.totpEnabled) {
          const code = String(data.code || data.totpCode || "").trim();
          if (!code) return send(res, 401, { ok: false, need2fa: true, error: "请输入两步验证码" });
          const tf = verifySecondFactor(user, code);
          if (!tf.ok) {
            loginFailed(ip);
            audit({ type: "auth_2fa", userId: user.id, username: user.username, ip, allowed: false, reason: tf.reason });
            return send(res, 401, { ok: false, need2fa: true, error: tf.reason });
          }
          saveUsers();
          audit({ type: "auth_2fa", userId: user.id, username: user.username, ip, allowed: true, method: tf.type });
        }
        loginSuccess(ip);
        user.lastLoginAt = Date.now();
        saveUsers();
        const { sid, ttl } = newSession(user, !!data.remember);
        const sess = sessions.get(sid);
        if (sess) { sess.ip = ip; sess.ua = String(req.headers["user-agent"] || "").slice(0, 240); }
        setSessionCookie(req, res, sid, ttl);
        return send(res, 200, { ok: true, user: publicUser(user), expiresIn: Math.floor(ttl / 1000) });
      }
      case "/api/auth/check":
        return current ? send(res, 200, { ok: true, user: publicUser(current.user) })
          : send(res, 401, { ok: false, error: "login required" });
      case "/api/auth/me":
        return current ? send(res, 200, { ok: true, user: publicUser(current.user) })
          : send(res, 401, { ok: false, error: "login required" });
      case "/api/auth/logout": {
        if (current) sessions.delete(current.sid);
        clearSessionCookie(req, res);
        return send(res, 200, { ok: true });
      }
      case "/api/auth/password": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        let data;
        try { data = JSON.parse((await readBody(req, 64 * 1024)) || "{}"); }
        catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
        const oldPassword = String(data.oldPassword || "");
        const newPassword = String(data.newPassword || "");
        if (!verifyPassword(current.user, oldPassword)) return send(res, 400, { ok: false, error: "原密码不正确" });
        if (newPassword.length < 8) return send(res, 400, { ok: false, error: "新密码至少 8 位" });
        const h = hashPassword(newPassword);
        current.user.salt = h.salt;
        current.user.hash = h.hash;
        current.user.mustChangePassword = false;
        saveUsers();
        for (const [sid, s] of sessions) if (s.userId === current.user.id && sid !== current.sid) sessions.delete(sid);
        return send(res, 200, { ok: true });
      }
      case "/api/2fa/status":
        return send(res, 200, {
          ok: true, enabled: !!current.user.totpEnabled,
          recoveryCodesLeft: Array.isArray(current.user.recoveryCodes) ? current.user.recoveryCodes.length : 0,
          pending: !!current.user.totpPendingSecret,
        });
      case "/api/2fa/setup": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        if (current.user.totpEnabled) return send(res, 400, { ok: false, error: "两步验证已启用" });
        const secret = newTotpSecret();
        current.user.totpPendingSecret = secret;
        saveUsers();
        return send(res, 200, { ok: true, secret, uri: totpUri(current.user, secret) });
      }
      case "/api/2fa/enable": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        let data = {};
        try { data = JSON.parse((await readBody(req, 16 * 1024)) || "{}"); } catch (e) {}
        const secret = current.user.totpPendingSecret;
        if (!secret) return send(res, 400, { ok: false, error: "请先开始绑定" });
        if (!totpStepFor(secret, String(data.code || ""))) return send(res, 400, { ok: false, error: "验证码不正确" });
        const rec = newRecoveryCodes();
        current.user.totpSecret = secret;
        current.user.totpEnabled = true;
        delete current.user.totpPendingSecret;
        current.user.recoveryCodes = rec.hashes;
        current.user.lastTotpStep = Math.floor(Date.now() / 30000);
        saveUsers();
        audit({ type: "2fa_enable", userId: current.user.id, username: current.user.username, allowed: true });
        return send(res, 200, { ok: true, recoveryCodes: rec.plain });
      }
      case "/api/2fa/disable": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        let data = {};
        try { data = JSON.parse((await readBody(req, 16 * 1024)) || "{}"); } catch (e) {}
        if (!current.user.totpEnabled) return send(res, 400, { ok: false, error: "两步验证未启用" });
        if (!verifyPassword(current.user, String(data.password || ""))) return send(res, 400, { ok: false, error: "密码不正确" });
        const tf = verifySecondFactor(current.user, String(data.code || ""));
        if (!tf.ok) return send(res, 400, { ok: false, error: tf.reason });
        delete current.user.totpSecret;
        delete current.user.totpPendingSecret;
        delete current.user.recoveryCodes;
        delete current.user.lastTotpStep;
        current.user.totpEnabled = false;
        saveUsers();
        audit({ type: "2fa_disable", userId: current.user.id, username: current.user.username, allowed: true, method: tf.type });
        return send(res, 200, { ok: true });
      }
      case "/api/2fa/recovery": {
        if (req.method !== "POST") return send(res, 405, { ok: false, error: "method not allowed" });
        let data = {};
        try { data = JSON.parse((await readBody(req, 16 * 1024)) || "{}"); } catch (e) {}
        if (!current.user.totpEnabled) return send(res, 400, { ok: false, error: "两步验证未启用" });
        if (!verifyPassword(current.user, String(data.password || ""))) return send(res, 400, { ok: false, error: "密码不正确" });
        const tf = verifySecondFactor(current.user, String(data.code || ""));
        if (!tf.ok) return send(res, 400, { ok: false, error: tf.reason });
        const rec = newRecoveryCodes();
        current.user.recoveryCodes = rec.hashes;
        saveUsers();
        return send(res, 200, { ok: true, recoveryCodes: rec.plain });
      }
      case "/api/status":
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        return send(res, 200, status());
      case "/api/version":
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        return send(res, 200, { ok: true, version: await currentVersion() });
      case "/api/overview":
        try { return send(res, 200, await buildOverview(current.user)); }
        catch (e) { return send(res, 502, { ok: false, error: "无法读取 frps 面板: " + e.message }); }
      case "/api/proxies": {
        try {
          const d = await collectDashboard(false);
          return send(res, 200, { ok: true, proxies: filterProxies(d.proxies, current.user) });
        } catch (e) { return send(res, 502, { ok: false, error: e.message }); }
      }
      case "/api/clients": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        try {
          const d = await collectDashboard(false);
          const entries = readFrpsLogLines(600).map(parseLogLine).filter(Boolean);
          const derived = deriveClients(entries, d.proxies, d.server);
          return send(res, 200, { ok: true, clients: derived.clients, clientCount: derived.clientCount, clientUnidentified: derived.clientUnidentified });
        } catch (e) { return send(res, 502, { ok: false, error: e.message }); }
      }
      case "/api/metrics": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const range = url.searchParams.get("range") || "24h";
        return send(res, 200, metricsRange(range));
      }
      case "/api/logs": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const n = Math.min(parseInt(url.searchParams.get("lines") || "200", 10) || 200, 2000);
        const raw = url.searchParams.get("raw") === "1";
        const lines = readFrpsLogLines(n).map(parseLogLine).filter(Boolean).filter((e) => raw || !e.internal);
        if (lines.length) return send(res, 200, { ok: true, source: "file", lines });
        return send(res, 200, { ok: true, source: "agent", lines: LOGS.slice(-n) });
      }
      case "/api/users": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const r = await handleUsers(req, current);
        return send(res, r.code, r.data);
      }
      case "/api/devices": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        if (req.method === "GET") {
          const list = clientTokensStore.tokens.map((t) => {
            const u = userById(t.userId);
            return {
              id: t.id, deviceId: t.deviceId, deviceName: t.deviceName, ip: t.ip || "",
              username: t.username, displayName: u ? u.displayName : "", role: u ? u.role : "",
              createdAt: t.createdAt || 0, lastSeenAt: t.lastSeenAt || 0, expiresAt: t.expiresAt || 0,
              revoked: !!t.revoked, revokedAt: t.revokedAt || 0,
            };
          }).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
          return send(res, 200, { ok: true, devices: list });
        }
        if (req.method === "POST") {
          let data;
          try { data = JSON.parse((await readBody(req, 64 * 1024)) || "{}"); }
          catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
          if (String(data.action) !== "revoke") return send(res, 400, { ok: false, error: "unknown action" });
          const token = clientTokensStore.tokens.find((t) => t.id === String(data.id || ""));
          if (!token) return send(res, 404, { ok: false, error: "设备令牌不存在" });
          token.revoked = true;
          token.revokedAt = Date.now();
          saveClientTokens();
          audit({ type: "device_revoke", admin: current.user.username, userId: token.userId, username: token.username, deviceId: token.deviceId, deviceName: token.deviceName, allowed: true });
          for (const [runId, sess] of frpsSessions) {
            if (sess.type === "client" && sess.tokenHash === token.hash) frpsSessions.delete(runId);
          }
          return send(res, 200, { ok: true });
        }
        return send(res, 405, { ok: false, msg: "method not allowed" });
      }
      case "/api/audit": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const n = Math.min(parseInt(url.searchParams.get("lines") || "200", 10) || 200, 1000);
        return send(res, 200, { ok: true, lines: readAudit(n) });
      }
      case "/api/domains": {
        if (req.method === "GET") {
          let d = { proxies: [] };
          try { d = await collectDashboard(false); } catch (e) {}
          try {
            const entries = readFrpsLogLines(600).map(parseLogLine).filter(Boolean);
            deriveClients(entries, d.proxies, d.server || {});
          } catch (e) {}
          const all = mergeDomains(d.proxies);
          decorateEntries(all, d.proxies);
          const list = isAdmin ? all : all.filter((x) => x.owner === current.user.username);
          return send(res, 200, {
            ok: true, domains: list.map(domainView), publicHost: PUBLIC_HOST, publicIp: PUBLIC_IP,
            bases: SITE_BASES, role: current.user.role,
          });
        }
        if (req.method === "POST") {
          const body = await readBody(req, 1024 * 1024);
          let data;
          try { data = JSON.parse(body || "{}"); } catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
          try { const r = await domainAction(data, current.user); return send(res, r.ok ? 200 : 400, r); }
          catch (e) { return send(res, 500, { ok: false, error: e.message }); }
        }
        return send(res, 405, { ok: false, msg: "method not allowed" });
      }
      case "/api/config": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        if (req.method === "GET") {
          let st = {};
          try { st = fs.statSync(FRPS_CONFIG); } catch (e) {}
          const content = readConfigText();
          return send(res, 200, {
            ok: true, path: FRPS_CONFIG, content,
            mtime: st.mtimeMs || 0, size: st.size || 0,
            params: configParams(content),
          });
        }
        if (req.method === "POST") {
          const body = await readBody(req, 2 * 1024 * 1024);
          let data;
          try { data = JSON.parse(body || "{}"); } catch (e) { return send(res, 400, { ok: false, error: "invalid JSON" }); }
          if (typeof data.content !== "string" || !data.content.trim()) return send(res, 400, { ok: false, error: "content required" });
          const r = saveConfig(data.content, !!data.restart);
          return send(res, r.ok ? 200 : 400, r);
        }
        return send(res, 405, { ok: false, msg: "method not allowed" });
      }
      case "/api/start":
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        return send(res, 200, start());
      case "/api/stop":
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        return send(res, 200, stop());
      case "/api/restart": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        if (PLAT === "linux" && systemdInstalled()) {
          const out = tryExec("systemctl", ["restart", FRPS_SERVICE]);
          log("[agent] systemctl restart " + FRPS_SERVICE + (out ? " -> " + out : ""));
          return send(res, 200, { ok: true, msg: "systemctl restart " + FRPS_SERVICE, out });
        }
        stop();
        setTimeout(() => send(res, 200, start()), 1200);
        return;
      }
      case "/api/service/enable": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const out = tryExec("systemctl", ["enable", "--now", FRPS_SERVICE]);
        return send(res, 200, { ok: true, cmd: "systemctl enable --now " + FRPS_SERVICE, out, systemd: systemdInfo() });
      }
      case "/api/service/disable": {
        if (!isAdmin) return send(res, 403, { ok: false, error: "需要管理员权限" });
        const out = tryExec("systemctl", ["disable", "--now", FRPS_SERVICE]);
        return send(res, 200, { ok: true, cmd: "systemctl disable --now " + FRPS_SERVICE, out, systemd: systemdInfo() });
      }
      default:
        return send(res, 404, { ok: false, msg: "not found" });
    }
  } catch (e) {
    log("[agent] request error: " + e.message);
    if (!res.headersSent) return send(res, 500, { ok: false, error: e.message });
    try { res.end(); } catch (e2) {}
  }
});

ensureStoreDir();
loadMetrics();
loadDomains();
loadUsers();
loadClientTokens();
loadTunnels();
ensureAllAccessTokens();
ensureAdminUsers();
setInterval(cleanupSessions, 10 * 60000);
try {
  if (ensureWildcardHttp()) {
    const r = nginxReload();
    if (!r.ok) log("[agent] wildcard http reload failed: " + r.error);
  }
} catch (e) { log("[agent] wildcard http init failed: " + e.message); }
clientMap = loadJson(path.join(STORE_DIR, "clients.json"), {});
if (!clientMap || typeof clientMap !== "object" || Array.isArray(clientMap)) clientMap = {};
refreshClientMap();
setInterval(refreshClientMap, 5 * 60000);
setTimeout(sampleMetrics, 1500);
setInterval(sampleMetrics, METRICS_INTERVAL_MS);

server.listen(PORT, "127.0.0.1", () => {
  console.log("Nexgate Agent listening on http://127.0.0.1:" + PORT);
  console.log("platform=" + PLAT + " bin=" + FRPS_BIN + " config=" + FRPS_CONFIG + " service=" + FRPS_SERVICE);
  console.log("仅监听本机回环地址；请勿将端口暴露到公网。");
});
