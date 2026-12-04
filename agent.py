#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Nexgate Agent — 服务端本地控制代理（零依赖，Python 3.7+）
---------------------------------------------------------------
浏览器无法直接管理本机 frps 进程 / systemd 服务。本代理在本机监听一个
回环端口，暴露 REST API，供 frps 管理端页面调用，从而启动 / 停止 /
重启 frps，并启用 / 停用其开机自启服务。

启动：
    python3 agent.py
环境变量：
    AGENT_PORT    监听端口（默认 7789）
    FRPS_BIN      frps 可执行文件路径（默认 /usr/local/bin/frps）
    FRPS_CONFIG   frps.toml 路径（默认 /etc/frp/frps.toml）
    FRPS_WORKDIR  frps 工作目录
    FRPS_SERVICE  systemd 服务名（默认 frps）
    AGENT_TOKEN   可选，设置后 /api 需带 ?token= 或 X-Agent-Token 头

注意：仅监听回环地址，请勿将端口暴露到公网。
"""
import os
import sys
import json
import time
import socket
import platform
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

PLAT = "windows" if sys.platform.startswith("win") else ("darwin" if sys.platform == "darwin" else "linux")
FRPS_BIN = os.environ.get("FRPS_BIN", "/usr/local/bin/frps")
FRPS_CONFIG = os.environ.get("FRPS_CONFIG", "/etc/frp/frps.toml")
FRPS_WORKDIR = os.environ.get("FRPS_WORKDIR", os.path.dirname(FRPS_BIN) or ".")
FRPS_SERVICE = os.environ.get("FRPS_SERVICE", "frps")
PORT = int(os.environ.get("AGENT_PORT", "7789"))
TOKEN = os.environ.get("AGENT_TOKEN", "")

_lock = threading.Lock()
_proc = None
_started_at = None
_exit_code = None
_logs = []
LOG_LIMIT = 800


def log(line):
    _logs.append({"t": time.strftime("%Y-%m-%dT%H:%M:%S"), "line": str(line).rstrip()})
    if len(_logs) > LOG_LIMIT:
        del _logs[0:len(_logs) - LOG_LIMIT]


def try_exec(cmd, args):
    try:
        out = subprocess.run([cmd] + args, capture_output=True, text=True, timeout=3)
        return (out.stdout or "").strip()
    except Exception:
        return ""


def systemd_installed():
    if PLAT != "linux":
        return False
    return any(os.path.exists(p) for p in (
        "/etc/systemd/system/%s.service" % FRPS_SERVICE,
        "/lib/systemd/system/%s.service" % FRPS_SERVICE,
        "/usr/lib/systemd/system/%s.service" % FRPS_SERVICE,
    ))


def systemd_info():
    if PLAT != "linux":
        return {"installed": False, "enabled": "", "active": ""}
    installed = systemd_installed()
    return {
        "installed": installed,
        "enabled": try_exec("systemctl", ["is-enabled", FRPS_SERVICE]) or "unknown",
        "active": try_exec("systemctl", ["is-active", FRPS_SERVICE]) or "unknown",
    }


def _pump(stream):
    try:
        for line in iter(stream.readline, ""):
            log(line)
    except Exception:
        pass
    finally:
        try:
            stream.close()
        except Exception:
            pass


def start():
    global _proc, _started_at, _exit_code
    if PLAT == "linux" and systemd_installed():
        out = try_exec("systemctl", ["start", FRPS_SERVICE])
        log("[agent] systemctl start " + FRPS_SERVICE + (" -> " + out if out else ""))
        return {"ok": True, "msg": "systemctl start " + FRPS_SERVICE, "out": out}
    if _proc is not None and _proc.poll() is None:
        return {"ok": False, "msg": "already running", "pid": _proc.pid}
    if not os.path.exists(FRPS_BIN):
        return {"ok": False, "msg": "binary not found: " + FRPS_BIN}
    args = [FRPS_BIN] + (["-c", FRPS_CONFIG] if FRPS_CONFIG else [])
    _proc = subprocess.Popen(args, cwd=FRPS_WORKDIR, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, universal_newlines=True, bufsize=1)
    _started_at = time.time()
    _exit_code = None
    log("[agent] spawn " + " ".join(args))
    threading.Thread(target=_pump, args=(_proc.stdout,), daemon=True).start()
    return {"ok": True, "pid": _proc.pid}


def stop():
    global _proc
    if PLAT == "linux" and systemd_installed() and try_exec("systemctl", ["is-active", FRPS_SERVICE]) == "active":
        out = try_exec("systemctl", ["stop", FRPS_SERVICE])
        log("[agent] systemctl stop " + FRPS_SERVICE + (" -> " + out if out else ""))
        return {"ok": True, "msg": "systemctl stop " + FRPS_SERVICE, "out": out}
    if _proc is None or _proc.poll() is not None:
        return {"ok": False, "msg": "not running"}
    pid = _proc.pid
    proc = _proc
    try:
        proc.terminate()
    except Exception:
        pass
    def _kill():
        time.sleep(3)
        if proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
    threading.Thread(target=_kill, daemon=True).start()
    return {"ok": True, "pid": pid}


def status():
    child_running = _proc is not None and _proc.poll() is None
    sd = systemd_info()
    service_running = sd.get("active") == "active"
    running = child_running or service_running
    pid = _proc.pid if child_running else None
    if pid is None and service_running:
        main_pid = try_exec("systemctl", ["show", "-p", "MainPID", "--value", FRPS_SERVICE])
        try:
            n = int(main_pid)
            if n > 0:
                pid = n
        except Exception:
            pass
    uptime = int(time.time() - _started_at) if (child_running and _started_at) else 0
    if not child_running and service_running:
        ts = try_exec("systemctl", ["show", "-p", "ActiveEnterTimestamp", "--value", FRPS_SERVICE])
        epoch = try_exec("date", ["-d", ts, "+%s"]) if ts else ""
        try:
            uptime = max(0, int(time.time()) - int(epoch))
        except Exception:
            uptime = 0
    return {
        "platform": PLAT,
        "running": running,
        "pid": pid,
        "uptimeSec": uptime,
        "exitCode": _proc.poll() if _proc is not None else None,
        "bin": FRPS_BIN,
        "config": FRPS_CONFIG,
        "service": FRPS_SERVICE,
        "binExists": os.path.exists(FRPS_BIN),
        "host": socket.gethostname(),
        "arch": platform.machine(),
        "systemd": sd,
    }


def current_version():
    try:
        out = subprocess.run([FRPS_BIN, "-v"], capture_output=True, text=True, timeout=3)
        text = (out.stdout or "") + (out.stderr or "")
        import re
        m = re.search(r"v?\d+\.\d+\.\d+", text)
        return m.group(0) if m else (text.strip() or None)
    except Exception:
        return None


class Handler(BaseHTTPRequestHandler):
    server_version = "nexgate-agent/1.1.0"

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type,X-Agent-Token")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self, qs):
        if not TOKEN:
            return True
        return self.headers.get("X-Agent-Token") == TOKEN or qs.get("token", [""])[0] == TOKEN

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        u = urlparse(self.path)
        p = u.path.rstrip("/") or "/"
        qs = parse_qs(u.query)
        if p.startswith("/api") and p != "/api/health" and not self._authorized(qs):
            return self._send(401, {"ok": False, "msg": "unauthorized"})
        if p == "/":
            return self._send(200, {
                "name": "nexgate-agent", "version": "1.1.0", "platform": PLAT,
                "endpoints": ["GET /api/health", "GET /api/status", "GET /api/version",
                              "GET /api/logs?lines=200", "POST /api/start", "POST /api/stop",
                              "POST /api/restart", "POST /api/service/enable", "POST /api/service/disable"],
            })
        if p == "/api/health":
            return self._send(200, {"ok": True, "platform": PLAT, "time": time.strftime("%Y-%m-%dT%H:%M:%S")})
        if p == "/api/status":
            return self._send(200, status())
        if p == "/api/version":
            return self._send(200, {"ok": True, "version": current_version()})
        if p == "/api/logs":
            n = min(int(qs.get("lines", ["200"])[0] or 200), LOG_LIMIT)
            return self._send(200, {"ok": True, "lines": _logs[-n:]})
        return self._send(404, {"ok": False, "msg": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        p = u.path.rstrip("/") or "/"
        qs = parse_qs(u.query)
        if p.startswith("/api") and not self._authorized(qs):
            return self._send(401, {"ok": False, "msg": "unauthorized"})
        if p == "/api/start":
            return self._send(200, start())
        if p == "/api/stop":
            return self._send(200, stop())
        if p == "/api/restart":
            if PLAT == "linux" and systemd_installed():
                out = try_exec("systemctl", ["restart", FRPS_SERVICE])
                log("[agent] systemctl restart " + FRPS_SERVICE + (" -> " + out if out else ""))
                return self._send(200, {"ok": True, "msg": "systemctl restart " + FRPS_SERVICE, "out": out})
            stop()
            time.sleep(1.2)
            return self._send(200, start())
        if p == "/api/service/enable":
            out = try_exec("systemctl", ["enable", "--now", FRPS_SERVICE])
            return self._send(200, {"ok": True, "cmd": "systemctl enable --now " + FRPS_SERVICE, "out": out, "systemd": systemd_info()})
        if p == "/api/service/disable":
            out = try_exec("systemctl", ["disable", "--now", FRPS_SERVICE])
            return self._send(200, {"ok": True, "cmd": "systemctl disable --now " + FRPS_SERVICE, "out": out, "systemd": systemd_info()})
        return self._send(404, {"ok": False, "msg": "not found"})


def main():
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("Nexgate Agent listening on http://127.0.0.1:%d" % PORT)
    print("platform=%s bin=%s config=%s service=%s" % (PLAT, FRPS_BIN, FRPS_CONFIG, FRPS_SERVICE))
    print("仅监听本机回环地址；请勿将端口暴露到公网。")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
