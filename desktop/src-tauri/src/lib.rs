use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct User {
    id: String,
    username: String,
    display_name: String,
    role: String,
    enabled: bool,
    must_change_password: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Settings {
    server_url: String,
    auto_start: bool,
    auto_connect: bool,
    minimize_to_tray: bool,
    device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    server_url: String,
    token: String,
    user: User,
    device: Device,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginResult {
    user: User,
    device: Device,
    server_url: String,
    settings: Settings,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RestoreResult {
    logged_in: bool,
    user: Option<User>,
    device: Option<Device>,
    server_url: Option<String>,
    settings: Settings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tunnel {
    id: String,
    kind: String,
    proxy_name: String,
    #[serde(rename = "localIP")]
    local_ip: String,
    local_port: u16,
    display_name: String,
    preset: String,
    enabled: bool,
    created_at: u64,
    remote_port: Option<u16>,
    domain: String,
    status: String,
    public_address: String,
    public_host: String,
    public_port: u16,
    cert_state: String,
    cert_expires: String,
    dns: String,
    client: String,
    proxy_active: bool,
    error: String,
    traffic_in: u64,
    traffic_out: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TunnelList {
    tunnels: Vec<Tunnel>,
    tunnel_limit: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTunnelResult {
    tunnel: Tunnel,
    config: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigResult {
    content: String,
    tunnel_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FrpcStatus {
    running: bool,
    pid: Option<u32>,
    started_at: Option<u64>,
    last_error: String,
    logs: Vec<String>,
}

struct FrpcState {
    child: Option<Child>,
    pid: Option<u32>,
    started_at: Option<u64>,
    last_error: String,
    logs: VecDeque<String>,
    pid_path: PathBuf,
    cfg_path: Option<PathBuf>,
    bin_path: Option<PathBuf>,
    auto_restart: bool,
    restart_attempts: u32,
    generation: u64,
}

impl FrpcState {
    fn new(app_dir: &std::path::Path) -> Self {
        Self {
            child: None, pid: None, started_at: None, last_error: String::new(), logs: VecDeque::new(),
            pid_path: app_dir.join("frpc.pid"), cfg_path: None, bin_path: None,
            auto_restart: false, restart_attempts: 0, generation: 0,
        }
    }
    fn snapshot(&self) -> FrpcStatus {
        FrpcStatus {
            running: self.child.is_some(),
            pid: self.pid,
            started_at: self.started_at,
            last_error: self.last_error.clone(),
            logs: self.logs.iter().cloned().collect(),
        }
    }
    fn push_log(&mut self, line: String) {
        self.logs.push_back(line);
        while self.logs.len() > 500 {
            self.logs.pop_front();
        }
    }
}

impl Drop for FrpcState {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_file(&self.pid_path);
    }
}

struct AppState {
    http: reqwest::Client,
    session: Mutex<Option<Session>>,
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    app_dir: PathBuf,
    frpc: Arc<Mutex<FrpcState>>,
    frpc_start_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginPayload {
    server_url: String,
    username: String,
    password: String,
    #[serde(default)]
    totp_code: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginApi {
    token: String,
    #[serde(default)]
    expires_at: u64,
    user: User,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct MeApi {
    user: User,
    device: Device,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateTunnelPayload {
    kind: String,
    preset: String,
    display_name: String,
    #[serde(rename = "localIP")]
    local_ip: String,
    local_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remote_port: Option<u16>,
    #[serde(default, rename = "allowIps", skip_serializing_if = "Vec::is_empty")]
    allow_ips: Vec<String>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn normalize_server_url(input: &str) -> Result<String, String> {
    let raw = input.trim().trim_end_matches('/');
    if raw.is_empty() {
        return Err("服务器地址不能为空".into());
    }
    let with_scheme = if raw.starts_with("http://") || raw.starts_with("https://") {
        raw.to_string()
    } else {
        format!("https://{}", raw)
    };
    let url = reqwest::Url::parse(&with_scheme).map_err(|e| format!("服务器地址无效: {}", e))?;
    let host = url.host_str().unwrap_or("");
    if url.scheme() == "http" && host != "127.0.0.1" && host != "localhost" {
        return Err("生产环境必须使用 HTTPS".into());
    }
    Ok(with_scheme)
}

fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new("nexgate-client", "session").map_err(|e| format!("无法访问系统凭据存储: {}", e))
}

fn save_session(session: &Session) -> Result<(), String> {
    let raw = serde_json::to_string(session).map_err(|e| e.to_string())?;
    keyring_entry()?.set_password(&raw).map_err(|e| format!("无法保存登录状态: {}", e))
}

fn load_session() -> Option<Session> {
    let entry = keyring_entry().ok()?;
    let raw = entry.get_password().ok()?;
    serde_json::from_str(&raw).ok()
}

fn clear_session() {
    if let Ok(entry) = keyring_entry() {
        let _ = entry.delete_password();
    }
}

fn default_device_name() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows 客户端".into())
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("scutil").args(["--get", "ComputerName"]).output() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
        let host = std::env::var("HOSTNAME").unwrap_or_default();
        let host = host.trim().trim_end_matches(".local").to_string();
        if host.is_empty() { "Mac 客户端".into() } else { host }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        std::env::var("HOSTNAME").unwrap_or_else(|_| "桌面客户端".into())
    }
}

fn cleanup_stale_frpc(app_dir: &std::path::Path) {
    let pid_path = app_dir.join("frpc.pid");
    let pid = std::fs::read_to_string(&pid_path).ok()
        .and_then(|s| s.trim().parse::<u32>().ok());
    if let Some(pid) = pid {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let is_frpc = Command::new("tasklist")
                .args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"])
                .creation_flags(0x08000000)
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("frpc.exe"))
                .unwrap_or(false);
            if is_frpc {
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/F"])
                    .creation_flags(0x08000000)
                    .output();
            }
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).output();
        }
    }
    let _ = std::fs::remove_file(pid_path);
}

impl AppState {
    fn new(app: &AppHandle) -> Result<Self, String> {
        let app_dir = app.path().app_data_dir().map_err(|e| format!("无法定位应用数据目录: {}", e))?;
        std::fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;
        cleanup_stale_frpc(&app_dir);
        let settings_path = app_dir.join("settings.json");
        let mut settings: Settings = std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Settings {
                server_url: "https://nexgate.yunti.uno".into(),
                auto_start: false,
                auto_connect: true,
                minimize_to_tray: true,
                device_id: String::new(),
            });
        if settings.server_url.trim_end_matches('/') == "https://frp.tingxin.love" {
            settings.server_url = "https://nexgate.yunti.uno".into();
        }
        if settings.device_id.is_empty() {
            settings.device_id = uuid::Uuid::new_v4().to_string();
        }
        let _ = std::fs::write(&settings_path, serde_json::to_string_pretty(&settings).unwrap_or_default());
        let platform_label = if cfg!(windows) { "Windows" } else if cfg!(target_os = "macos") { "macOS" } else { "Desktop" };
        let http = reqwest::Client::builder()
            .user_agent(format!("Nexgate-{}/1.1", platform_label))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        let frpc = Arc::new(Mutex::new(FrpcState::new(&app_dir)));
        Ok(Self {
            http,
            session: Mutex::new(load_session()),
            settings: Mutex::new(settings),
            settings_path,
            app_dir,
            frpc,
            frpc_start_lock: tokio::sync::Mutex::new(()),
        })
    }
}

async fn api_json<T: for<'de> Deserialize<'de>>(
    state: &AppState,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    with_auth: bool,
) -> Result<T, String> {
    let (base, token) = {
        let session = state.session.lock().unwrap();
        match session.as_ref() {
            Some(s) => (s.server_url.clone(), Some(s.token.clone())),
            None => {
                let settings = state.settings.lock().unwrap();
                (settings.server_url.clone(), None)
            }
        }
    };
    let mut req = state.http.request(method, format!("{}{}", base.trim_end_matches('/'), path));
    if with_auth {
        let token = token.ok_or_else(|| "未登录".to_string())?;
        req = req.bearer_auth(token);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(|e| format!("网络请求失败: {}", e))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let msg: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let err = msg.get("error").and_then(|v| v.as_str()).unwrap_or_else(|| text.as_str());
        return Err(format!("{} {}", status.as_u16(), err));
    }
    serde_json::from_str(&text).map_err(|e| format!("服务器响应无效: {}", e))
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    frpc: Arc<Mutex<FrpcState>>,
    app: AppHandle,
) {
    std::thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines().flatten() {
            let text = line.trim_end().to_string();
            {
                if let Ok(mut st) = frpc.lock() {
                    st.push_log(text.clone());
                }
            }
            let _ = app.emit("frpc-log", text);
        }
    });
}

fn stop_frpc_inner(frpc: &Arc<Mutex<FrpcState>>) {
    if let Ok(mut st) = frpc.lock() {
        st.auto_restart = false;
        st.generation = st.generation.wrapping_add(1);
        if let Some(mut child) = st.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        st.pid = None;
        st.started_at = None;
        st.push_log("[client] frpc 已停止".into());
        let _ = std::fs::remove_file(&st.pid_path);
    }
}

fn emit_status(app: &AppHandle, frpc: &Arc<Mutex<FrpcState>>) {
    if let Ok(st) = frpc.lock() {
        let _ = app.emit("frpc-status", st.snapshot());
    }
}

#[tauri::command]
async fn login(state: State<'_, AppState>, payload: LoginPayload) -> Result<LoginResult, String> {
    let server_url = normalize_server_url(&payload.server_url)?;
    let body = serde_json::json!({
        "username": payload.username,
        "password": payload.password,
        "code": payload.totp_code.unwrap_or_default(),
        "deviceId": state.settings.lock().unwrap().device_id,
        "deviceName": default_device_name(),
    });
    let base_state = AppState {
        http: state.http.clone(),
        session: Mutex::new(None),
        settings: Mutex::new(Settings { server_url: server_url.clone(), ..state.settings.lock().unwrap().clone() }),
        settings_path: state.settings_path.clone(),
        app_dir: state.app_dir.clone(),
        frpc: state.frpc.clone(),
        frpc_start_lock: tokio::sync::Mutex::new(()),
    };
    let data: LoginApi = api_json(&base_state, reqwest::Method::POST, "/api/client/v1/login", Some(body), false).await?;
    let device = Device {
        id: state.settings.lock().unwrap().device_id.clone(),
        name: default_device_name(),
        expires_at: data.expires_at,
    };
    let session = Session { server_url: server_url.clone(), token: data.token, user: data.user.clone(), device: device.clone() };
    save_session(&session)?;
    *state.session.lock().unwrap() = Some(session);
    {
        let mut settings = state.settings.lock().unwrap();
        settings.server_url = server_url.clone();
        let _ = std::fs::write(&state.settings_path, serde_json::to_string_pretty(&*settings).unwrap_or_default());
    }
    Ok(LoginResult { user: data.user, device, server_url, settings: state.settings.lock().unwrap().clone() })
}

#[tauri::command]
async fn restore_session(state: State<'_, AppState>) -> Result<RestoreResult, String> {
    let settings = state.settings.lock().unwrap().clone();
    let session = state.session.lock().unwrap().clone();
    let Some(session) = session else {
        return Ok(RestoreResult { logged_in: false, user: None, device: None, server_url: None, settings });
    };
    match api_json::<MeApi>(&state, reqwest::Method::GET, "/api/client/v1/me", None, true).await {
        Ok(me) => {
            let mut s = session.clone();
            s.user = me.user.clone();
            s.device = me.device.clone();
            *state.session.lock().unwrap() = Some(s.clone());
            let _ = save_session(&s);
            Ok(RestoreResult {
                logged_in: true, user: Some(me.user), device: Some(me.device),
                server_url: Some(s.server_url), settings,
            })
        }
        Err(e) if e.starts_with("401") => {
            clear_session();
            *state.session.lock().unwrap() = None;
            Ok(RestoreResult { logged_in: false, user: None, device: None, server_url: None, settings })
        }
        Err(_) => Ok(RestoreResult {
            logged_in: true, user: Some(session.user), device: Some(session.device),
            server_url: Some(session.server_url), settings,
        }),
    }
}

#[tauri::command]
async fn logout(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if state.session.lock().unwrap().is_some() {
        let _ = api_json::<Value>(&state, reqwest::Method::POST, "/api/client/v1/logout", None, true).await;
    }
    stop_frpc_inner(&state.frpc);
    clear_session();
    *state.session.lock().unwrap() = None;
    emit_status(&app, &state.frpc);
    Ok(())
}

#[tauri::command]
async fn list_tunnels(state: State<'_, AppState>) -> Result<TunnelList, String> {
    api_json(&state, reqwest::Method::GET, "/api/client/v1/tunnels", None, true).await
}

#[tauri::command]
async fn create_tunnel(state: State<'_, AppState>, payload: CreateTunnelPayload) -> Result<CreateTunnelResult, String> {
    let body = serde_json::to_value(payload).map_err(|e| e.to_string())?;
    api_json(&state, reqwest::Method::POST, "/api/client/v1/tunnels", Some(body), true).await
}

#[tauri::command]
async fn set_tunnel_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> Result<Tunnel, String> {
    let data: Value = api_json(
        &state, reqwest::Method::PATCH, &format!("/api/client/v1/tunnels/{}", id),
        Some(serde_json::json!({ "enabled": enabled })), true,
    ).await?;
    serde_json::from_value(data.get("tunnel").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_tunnel(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    stop_frpc_inner(&state.frpc);
    emit_status(&app, &state.frpc);
    api_json::<Value>(&state, reqwest::Method::DELETE, &format!("/api/client/v1/tunnels/{}", id), None, true).await?;
    Ok(())
}

#[tauri::command]
async fn test_local_port(port: u16) -> Result<bool, String> {
    let addr = format!("127.0.0.1:{}", port);
    let ok = std::net::TcpStream::connect_timeout(
        &addr.parse().map_err(|e| format!("端口无效: {}", e))?,
        Duration::from_millis(800),
    ).is_ok();
    Ok(ok)
}

fn frpc_bin_name() -> &'static str {
    if cfg!(windows) { "frpc.exe" } else { "frpc" }
}

fn frpc_path(app: &AppHandle) -> Result<PathBuf, String> {
    let name = frpc_bin_name();
    for candidate in [format!("resources/{name}"), name.to_string()] {
        if let Ok(p) = app.path().resolve(candidate.as_str(), tauri::path::BaseDirectory::Resource) {
            if p.exists() { return Ok(p); }
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join(name);
    if dev.exists() { return Ok(dev); }
    Err(format!("找不到随包 frpc（{}）", name))
}

fn launch_frpc_process(
    app: &AppHandle,
    frpc: &Arc<Mutex<FrpcState>>,
    cfg_path: &std::path::Path,
    bin_path: &std::path::Path,
    automatic: bool,
) -> Result<u32, String> {
    let mut cmd = Command::new(bin_path);
    cmd.arg("-c").arg(cfg_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动 frpc 失败: {}", e))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let pid = child.id();
    {
        let mut st = frpc.lock().unwrap();
        st.child = Some(child);
        st.pid = Some(pid);
        st.started_at = Some(now_ms());
        st.last_error.clear();
        st.cfg_path = Some(cfg_path.to_path_buf());
        st.bin_path = Some(bin_path.to_path_buf());
        st.auto_restart = true;
        if !automatic {
            st.restart_attempts = 0;
            st.logs.clear();
        }
        st.push_log(format!("[client] {} frpc pid={}", if automatic { "自动重启" } else { "启动" }, pid));
        let _ = std::fs::write(&st.pid_path, pid.to_string());
    }
    if let Some(out) = stdout { spawn_log_reader(out, frpc.clone(), app.clone()); }
    if let Some(err) = stderr { spawn_log_reader(err, frpc.clone(), app.clone()); }
    Ok(pid)
}

fn spawn_frpc_monitor(app: &AppHandle, frpc: &Arc<Mutex<FrpcState>>) {
    let app2 = app.clone();
    let monitor = frpc.clone();
    let generation = frpc.lock().map(|st| st.generation).unwrap_or(0);
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let (exited, restart, cfg, bin) = {
            let mut st = match monitor.lock() { Ok(v) => v, Err(_) => break };
            if st.generation != generation { break; }
            let exited = match st.child.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        st.child = None;
                        st.pid = None;
                        st.started_at = None;
                        st.last_error = format!("frpc 已退出: {}", status);
                        st.push_log("[client] frpc 已退出".into());
                        true
                    }
                    Ok(None) => false,
                    Err(e) => {
                        st.child = None;
                        st.pid = None;
                        st.started_at = None;
                        st.last_error = format!("frpc 状态错误: {}", e);
                        true
                    }
                },
                None => true,
            };
            let restart = st.auto_restart && st.restart_attempts < 5;
            (exited, restart, st.cfg_path.clone(), st.bin_path.clone())
        };
        if !exited { continue; }
        emit_status(&app2, &monitor);
        if !restart { break; }
        std::thread::sleep(Duration::from_secs(2));
        {
            let st = match monitor.lock() { Ok(v) => v, Err(_) => break };
            if st.generation != generation || !st.auto_restart { break; }
        }
        let (cfg, bin) = match (cfg, bin) {
            (Some(c), Some(b)) => (c, b),
            _ => break,
        };
        match launch_frpc_process(&app2, &monitor, &cfg, &bin, true) {
            Ok(_) => {
                if let Ok(mut st) = monitor.lock() { st.restart_attempts += 1; }
                emit_status(&app2, &monitor);
            }
            Err(e) => {
                if let Ok(mut st) = monitor.lock() {
                    st.restart_attempts += 1;
                    st.last_error = e.clone();
                    st.push_log(format!("[client] 自动重启失败: {}", e));
                }
                emit_status(&app2, &monitor);
            }
        }
        std::thread::sleep(Duration::from_secs(3));
    });
}

#[tauri::command]
async fn start_frpc(app: AppHandle, state: State<'_, AppState>) -> Result<FrpcStatus, String> {
    let _start_guard = state.frpc_start_lock.lock().await;
    let cfg: ConfigResult = api_json(&state, reqwest::Method::GET, "/api/client/v1/config", None, true).await?;
    if cfg.tunnel_count == 0 {
        return Err("没有已启用的隧道".into());
    }
    stop_frpc_inner(&state.frpc);
    let cfg_path = state.app_dir.join("frpc.toml");
    std::fs::write(&cfg_path, cfg.content).map_err(|e| format!("写入配置失败: {}", e))?;
    let frpc = frpc_path(&app)?;
    launch_frpc_process(&app, &state.frpc, &cfg_path, &frpc, false)?;
    spawn_frpc_monitor(&app, &state.frpc);
    let status = state.frpc.lock().unwrap().snapshot();
    let _ = app.emit("frpc-status", status.clone());
    Ok(status)
}

#[tauri::command]
fn stop_frpc(app: AppHandle, state: State<'_, AppState>) -> FrpcStatus {
    stop_frpc_inner(&state.frpc);
    let status = state.frpc.lock().unwrap().snapshot();
    let _ = app.emit("frpc-status", status.clone());
    status
}

#[tauri::command]
fn frpc_status(state: State<'_, AppState>) -> FrpcStatus {
    state.frpc.lock().unwrap().snapshot()
}

#[tauri::command]
fn clear_logs(state: State<'_, AppState>) {
    if let Ok(mut st) = state.frpc.lock() {
        st.logs.clear();
    }
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn save_settings(app: AppHandle, state: State<'_, AppState>, settings: Settings) -> Result<Settings, String> {
    {
        let mut current = state.settings.lock().unwrap();
        let device_id = if settings.device_id.is_empty() { current.device_id.clone() } else { settings.device_id };
        *current = Settings {
            server_url: normalize_server_url(&settings.server_url).unwrap_or(current.server_url.clone()),
            auto_start: settings.auto_start,
            auto_connect: settings.auto_connect,
            minimize_to_tray: settings.minimize_to_tray,
            device_id,
        };
        std::fs::write(&state.settings_path, serde_json::to_string_pretty(&*current).unwrap_or_default())
            .map_err(|e| e.to_string())?;
        let _ = if current.auto_start { app.autolaunch().enable() } else { app.autolaunch().disable() };
        Ok(current.clone())
    }
}

#[tauri::command]
fn window_action(app: AppHandle, state: State<'_, AppState>, action: String) {
    if let Some(window) = app.get_webview_window("main") {
        match action.as_str() {
            "minimize" => { let _ = window.minimize(); }
            "maximize" => {
                if window.is_maximized().unwrap_or(false) { let _ = window.unmaximize(); }
                else { let _ = window.maximize(); }
            }
            "hide" => { let _ = window.hide(); }
            "close" => {
                let minimize = state.settings.lock().map(|s| s.minimize_to_tray).unwrap_or(true);
                if minimize { let _ = window.hide(); } else { app.exit(0); }
            }
            "quit" => app.exit(0),
            _ => {}
        }
    }
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn arm_update_relaunch(state: State<'_, AppState>, version: String) -> Result<(), String> {
    #[cfg(not(windows))]
    {
        let _ = (state, version);
        Ok(())
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let script_path = state.app_dir.join("relaunch-update.ps1");
        let script = r#"param([string]$Exe, [string]$Version)
for ($i = 0; $i -lt 180; $i++) {
  try {
    if ((Get-Item $Exe -ErrorAction Stop).VersionInfo.FileVersion -eq $Version) {
      Start-Process -FilePath $Exe
      return
    }
  } catch {}
  Start-Sleep -Seconds 2
}
Start-Process -FilePath $Exe
"#;
        std::fs::write(&script_path, script).map_err(|e| format!("写入重启脚本失败: {}", e))?;
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File"])
            .arg(&script_path)
            .arg(&exe)
            .arg(&version)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000 | 0x00000008);
        }
        cmd.spawn().map_err(|e| format!("启动更新重启助手失败: {}", e))?;
        Ok(())
    }
}

#[tauri::command]
fn app_dir_path(state: State<'_, AppState>) -> String {
    state.app_dir.to_string_lossy().to_string()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let minimize = window.app_handle().try_state::<AppState>()
                    .map(|s| s.settings.lock().map(|v| v.minimize_to_tray).unwrap_or(true))
                    .unwrap_or(true);
                if minimize {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let state = AppState::new(&handle).map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            app.manage(state);
            let show = MenuItemBuilder::with_id("show", "打开主界面").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "退出").build(app)?;
            let menu = MenuBuilder::new(app).items(&[&show, &quit]).build()?;
            let mut tray = TrayIconBuilder::with_id("main")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            let tray = tray.build(app)?;
            app.manage(tray);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            login, restore_session, logout, list_tunnels, create_tunnel, set_tunnel_enabled,
            delete_tunnel, test_local_port, start_frpc, stop_frpc, frpc_status, clear_logs,
            get_settings, save_settings, window_action, app_version, app_dir_path, arm_update_relaunch
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                stop_frpc_inner(&state.frpc);
            }
        }
    });
}
