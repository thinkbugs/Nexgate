<script lang="ts">
  import { onMount, tick } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { openPath, openUrl } from "@tauri-apps/plugin-opener";
  import { check, type Update } from "@tauri-apps/plugin-updater";
  import { relaunch } from "@tauri-apps/plugin-process";
  import Icon from "./lib/Icon.svelte";
  import { PRESETS, PRESET_BY_ID, CATEGORIES, RISK_LABEL } from "./lib/presets";
  import type {
    Settings, User, Tunnel, FrpcStatus, RestoreResult, LoginResult, TunnelList,
    CreateTunnelResult, CreateTunnelPayload, Preset,
  } from "./lib/types";

  const DEFAULT_SETTINGS: Settings = {
    serverUrl: "https://nexgate.yunti.uno",
    autoStart: false,
    autoConnect: true,
    minimizeToTray: true,
    deviceId: "",
  };
  const EMPTY_FRPC: FrpcStatus = { running: false, pid: null, startedAt: null, lastError: "", logs: [] };
  const BASES = ["n.yunti.uno"];
  const CATS = ["全部", ...CATEGORIES];
  const isMac = /Mac/i.test(navigator.userAgent) || /Mac/i.test(navigator.platform);
  const clientLabel = isMac ? "macOS" : "Windows";

  let booting = true;
  let user: User | null = null;
  let mustChange = false;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let settingsDraft: Settings = { ...DEFAULT_SETTINGS };
  let appVersion = "";
  let appDir = "";
  let updateState: "idle" | "checking" | "available" | "downloading" | "ready" | "error" = "idle";
  let updateVersion = "";
  let updateNotes = "";
  let updateProgress = 0;
  let updateError = "";
  let pendingUpdate: Update | null = null;
  let view: "services" | "logs" | "settings" = "services";
  let tunnels: Tunnel[] = [];
  let tunnelLimit = 20;
  let frpc: FrpcStatus = { ...EMPTY_FRPC };
  let serverOnline = true;
  let refreshing = false;
  let lastServerError = "";

  let loginServer = DEFAULT_SETTINGS.serverUrl;
  let loginUser = "";
  let loginPass = "";
  let loginCode = "";
  let need2fa = false;
  let loginBusy = false;
  let loginError = "";
  let showPass = false;
  let advancedServer = false;

  let addOpen = false;
  let addStep = 1;
  let presetFilter = "全部";
  let presetQuery = "";
  let selectedPreset: Preset | null = null;
  let localIP = "127.0.0.1";
  let localPort = 3000;
  let displayName = "";
  let prefix = "";
  let base = BASES[0];
  let riskAccepted = false;
  let allowIpsText = "";
  let creating = false;
  let createError = "";
  let portState: "idle" | "testing" | "ok" | "fail" = "idle";

  let deleteTarget: Tunnel | null = null;
  let deleting = false;
  let toastText = "";
  let toastKind: "ok" | "err" = "ok";
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubs: UnlistenFn[] = [];
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  $: filteredPresets = PRESETS.filter((p) => {
    if (presetFilter !== "全部" && p.category !== presetFilter) return false;
    if (!presetQuery.trim()) return true;
    const q = presetQuery.toLowerCase();
    return (p.name + " " + p.desc).toLowerCase().includes(q);
  });
  $: onlineCount = tunnels.filter((t) => t.status === "active").length;
  $: enabledCount = tunnels.filter((t) => t.enabled).length;
  $: selectedRisk = selectedPreset?.risk ?? "green";
  $: prefixPreview = `${prefix || "your-service"}.${base}`;
  $: canCreate = !creating && (selectedRisk === "green" || riskAccepted);
  $: frpcLabel = frpc.running ? "连接已开启" : "连接未开启";
  $: serverLabel = serverOnline ? "服务端已连接" : "服务端不可达";
  $: frpcPid = frpc.pid ? `PID ${frpc.pid}` : "";

  function toast(text: string, kind: "ok" | "err" = "ok") {
    toastText = text;
    toastKind = kind;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastText = ""), 2600);
  }

  async function copy(text: string, label = "已复制") {
    try {
      await navigator.clipboard.writeText(text);
      toast(label);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast(label);
    }
  }

  async function openExternal(url: string) {
    try { await openUrl(url); } catch { toast("无法打开链接", "err"); }
  }

  async function openFolder() {
    try { if (appDir) await openPath(appDir); } catch { toast("无法打开目录", "err"); }
  }

  function stripAnsi(s: string) {
    return s.replace(/\u001b\[[0-9;]*m/g, "");
  }

  async function refreshFrpc() {
    try {
      const st = await invoke<FrpcStatus>("frpc_status");
      st.logs = (st.logs || []).map(stripAnsi);
      frpc = st;
    } catch {
      /* ignored */
    }
  }

  async function refreshTunnels(silent = false) {
    if (!user) return;
    refreshing = true;
    try {
      const list = await invoke<TunnelList>("list_tunnels");
      tunnels = list.tunnels;
      tunnelLimit = list.tunnelLimit;
      serverOnline = true;
      lastServerError = "";
    } catch (e) {
      const msg = String(e);
      if (msg.startsWith("401")) {
        await sessionExpired();
      } else {
        serverOnline = false;
        lastServerError = msg;
        if (!silent) toast("刷新失败: " + msg, "err");
      }
    } finally {
      refreshing = false;
      await refreshFrpc();
    }
  }

  async function checkUpdates(manual = false) {
    if (updateState === "checking" || updateState === "downloading") return;
    updateState = "checking";
    updateError = "";
    try {
      const upd = await check();
      if (!upd) {
        pendingUpdate = null;
        updateState = "idle";
        if (manual) toast("已是最新版本");
        return;
      }
      pendingUpdate = upd;
      updateVersion = upd.version;
      updateNotes = upd.body || "";
      updateState = "available";
      if (manual) toast(`发现新版本 v${upd.version}`);
    } catch (e) {
      updateState = "error";
      updateError = String(e).replace(/^Error:\s*/, "");
      if (manual) toast("检查更新失败: " + updateError, "err");
    }
  }

  async function installUpdate() {
    if (!pendingUpdate || updateState === "downloading") return;
    updateState = "downloading";
    updateProgress = 0;
    updateError = "";
    try {
      let total = 0;
      let downloaded = 0;
      try { await invoke("arm_update_relaunch", { version: pendingUpdate.version }); } catch { /* helper optional */ }
      await pendingUpdate.downloadAndInstall((event) => {
        if (event.event === "Started") total = Number(event.data.contentLength || 0);
        else if (event.event === "Progress") {
          downloaded += Number(event.data.chunkLength || 0);
          updateProgress = total ? Math.min(99, Math.round((downloaded / total) * 100)) : 0;
        } else if (event.event === "Finished") updateProgress = 100;
      });
      updateState = "ready";
      toast("更新已安装，正在重启");
      await relaunch();
    } catch (e) {
      updateState = "error";
      updateError = String(e).replace(/^Error:\s*/, "");
      toast("更新失败: " + updateError, "err");
    }
  }

  async function sessionExpired() {
    try { await invoke("logout"); } catch { /* ignored */ }
    user = null;
    mustChange = false;
    tunnels = [];
    frpc = { ...EMPTY_FRPC };
    loginPass = "";
    loginCode = "";
    need2fa = false;
    loginError = "登录已过期，请重新登录";
    view = "services";
  }

  async function loadAll(autoStart = false) {
    await refreshTunnels(true);
    if (autoStart && settings.autoConnect && tunnels.some((t) => t.enabled)) {
      await startFrpc(true);
    }
  }

  async function login() {
    if (loginBusy) return;
    loginError = "";
    if (!loginUser.trim()) { loginError = "请输入用户名"; return; }
    if (!loginPass) { loginError = "请输入密码"; return; }
    if (need2fa && !loginCode.trim()) { loginError = "请输入两步验证码"; return; }
    loginBusy = true;
    try {
      const res = await invoke<LoginResult>("login", {
        payload: { serverUrl: loginServer, username: loginUser.trim(), password: loginPass, totpCode: loginCode.trim() },
      });
      user = res.user;
      mustChange = !!res.user.mustChangePassword;
      settings = res.settings;
      settingsDraft = { ...res.settings };
      loginServer = res.serverUrl;
      loginPass = "";
      loginCode = "";
      need2fa = false;
      booting = false;
      await loadAll(true);
    } catch (e) {
      const msg = String(e).replace(/^401\s*/, "");
      loginError = msg;
      if (msg.includes("两步验证码")) need2fa = true;
    } finally {
      loginBusy = false;
    }
  }

  async function logout() {
    try { await invoke("logout"); } catch { /* ignored */ }
    user = null;
    mustChange = false;
    tunnels = [];
    frpc = { ...EMPTY_FRPC };
    loginPass = "";
    loginCode = "";
    need2fa = false;
    loginError = "";
    view = "services";
    addOpen = false;
    settings = { ...settings };
    loginServer = settings.serverUrl;
  }

  async function startFrpc(silent = false) {
    if (!tunnels.some((t) => t.enabled)) {
      toast("请先启用至少一个服务", "err");
      return;
    }
    try {
      const st = await invoke<FrpcStatus>("start_frpc");
      st.logs = (st.logs || []).map(stripAnsi);
      frpc = st;
      if (!silent) toast("已启动连接");
      setTimeout(() => refreshTunnels(true), 1200);
    } catch (e) {
      toast(String(e), "err");
      await refreshFrpc();
    }
  }

  async function stopFrpc() {
    try {
      const st = await invoke<FrpcStatus>("stop_frpc");
      st.logs = (st.logs || []).map(stripAnsi);
      frpc = st;
      toast("已停止连接");
    } catch (e) {
      toast(String(e), "err");
    }
  }

  async function restartFrpc() {
    if (frpc.running) await startFrpc(true);
    else await startFrpc(true);
  }

  async function toggleTunnel(t: Tunnel) {
    const wasRunning = frpc.running;
    try {
      await invoke("set_tunnel_enabled", { id: t.id, enabled: !t.enabled });
      await refreshTunnels(true);
      if (!t.enabled && !frpc.running) await startFrpc(true);
      else if (wasRunning && tunnels.some((x) => x.enabled)) await startFrpc(true);
      else if (wasRunning && !tunnels.some((x) => x.enabled)) await stopFrpc();
    } catch (e) {
      toast(String(e), "err");
    }
  }

  async function deleteTunnel() {
    if (!deleteTarget) return;
    deleting = true;
    const wasRunning = frpc.running;
    try {
      await invoke("delete_tunnel", { id: deleteTarget.id });
      deleteTarget = null;
      await refreshTunnels(true);
      if (wasRunning && tunnels.some((x) => x.enabled)) await startFrpc(true);
      toast("服务已删除");
    } catch (e) {
      toast(String(e), "err");
    } finally {
      deleting = false;
    }
  }

  function presetFor(t: Tunnel): Preset | undefined {
    return PRESET_BY_ID[t.preset] || PRESETS.find((p) => p.kind === t.kind && p.id === "web");
  }

  function statusMeta(t: Tunnel): { label: string; cls: string } {
    if (!t.enabled) return { label: "已停用", cls: "idle" };
    if (t.status === "error" || t.certState === "error") return { label: "异常", cls: "error" };
    if (t.status === "provisioning" || t.certState === "provisioning") return { label: "签发中", cls: "warn" };
    if (t.status === "active") return { label: "在线", cls: "on" };
    if (frpc.running) return { label: "连接中", cls: "warn" };
    return { label: "未连接", cls: "idle" };
  }

  function kindLabel(t: Tunnel) {
    if (t.kind === "http") return "HTTPS";
    return t.kind.toUpperCase();
  }

  function riskFor(t: Tunnel) {
    return presetFor(t)?.risk || "amber";
  }

  function riskText(risk: string) {
    return RISK_LABEL[risk] || "";
  }

  function fmtTime(ms: number) {
    if (!ms) return "—";
    try { return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }); }
    catch { return "—"; }
  }

  function fmtBytes(n: number) {
    if (!n) return "0 B";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${u[i]}`;
  }

  function slugify(s: string) {
    const out = s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").replace(/-+/g, "-").slice(0, 30);
    return out || "my-service";
  }

  function openAdd(preset?: Preset) {
    addStep = 1;
    selectedPreset = null;
    presetFilter = "全部";
    presetQuery = "";
    createError = "";
    riskAccepted = false;
    allowIpsText = "";
    portState = "idle";
    localIP = "127.0.0.1";
    addOpen = true;
    if (preset) {
      choosePreset(preset);
    } else {
      displayName = "";
      prefix = "";
      localPort = 3000;
      base = BASES[0];
    }
  }

  function closeAdd() {
    if (creating) return;
    addOpen = false;
  }

  function choosePreset(p: Preset) {
    selectedPreset = p;
    displayName = p.name;
    localPort = p.port;
    prefix = slugify(p.name);
    riskAccepted = false;
    portState = "idle";
    addStep = 2;
    testPort();
  }

  async function testPort() {
    if (portState === "testing") return;
    portState = "testing";
    try {
      const ok = await invoke<boolean>("test_local_port", { port: localPort });
      portState = ok ? "ok" : "fail";
    } catch {
      portState = "fail";
    }
  }

  async function nextStep() {
    if (addStep === 2) {
      if (!selectedPreset) return;
      if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
        createError = "本地端口需在 1-65535 之间";
        return;
      }
      if (!prefix) prefix = slugify(displayName || selectedPreset.name);
      createError = "";
      addStep = 3;
      await tick();
      return;
    }
    if (addStep === 3) await createService();
  }

  async function createService() {
    if (!selectedPreset || !user) return;
    if (!canCreate) return;
    if (selectedPreset.kind === "http" && !/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(prefix)) {
      createError = "域名前缀需为 1-30 位小写字母、数字或短横线";
      return;
    }
    creating = true;
    createError = "";
    const payload: CreateTunnelPayload = {
      kind: selectedPreset.kind,
      preset: selectedPreset.id,
      displayName: displayName.trim() || selectedPreset.name,
      localIP: localIP.trim() || "127.0.0.1",
      localPort,
      allowIps: allowIpsText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean),
    };
    if (selectedPreset.kind === "http") {
      payload.prefix = prefix;
      payload.base = base;
    }
    try {
      const res = await invoke<CreateTunnelResult>("create_tunnel", { payload });
      addOpen = false;
      toast("服务已创建" + (selectedPreset.kind === "http" ? "，正在签发证书" : ""));
      view = "services";
      await refreshTunnels(true);
      await startFrpc(true);
      if (res.tunnel.kind === "http") {
        setTimeout(() => refreshTunnels(true), 9000);
        setTimeout(() => refreshTunnels(true), 20000);
      }
    } catch (e) {
      createError = String(e);
    } finally {
      creating = false;
    }
  }

  function openSettings() {
    settingsDraft = { ...settings };
    view = "settings";
  }

  async function saveSettings() {
    try {
      settings = await invoke<Settings>("save_settings", { settings: { ...settingsDraft, serverUrl: settings.serverUrl } });
      settingsDraft = { ...settings };
      toast("设置已保存");
    } catch (e) {
      toast(String(e), "err");
    }
  }

  async function openConsole() {
    await openExternal(settings.serverUrl.replace(/\/+$/, "") + "/login.html");
  }

  function publicAction(t: Tunnel) {
    if (t.kind === "http") {
      if (t.status === "active") openExternal(t.publicAddress);
      else copy(t.publicAddress, "已复制访问地址");
    } else {
      let text = t.publicAddress;
      if (t.kind === "tcp" && t.localPort === 3389) text = `mstsc /v:${t.publicAddress}`;
      if (t.kind === "tcp" && t.localPort === 22) text = `ssh -p ${t.publicPort} <user>@${t.publicHost}`;
      copy(text, "已复制公网地址");
    }
  }

  function windowAction(action: string) {
    invoke("window_action", { action }).catch(() => {});
  }

  function onBackdrop(e: MouseEvent) {
    if (e.target === e.currentTarget) closeAdd();
  }

  onMount(() => {
    let mounted = true;
    const setup = async () => {
      try {
        appVersion = await invoke<string>("app_version");
        appDir = await invoke<string>("app_dir_path");
      } catch { /* ignored */ }
      unsubs.push(await listen<string>("frpc-log", (e) => {
        const line = stripAnsi(e.payload);
        frpc = { ...frpc, logs: [...(frpc.logs || []), line].slice(-450) };
      }));
      unsubs.push(await listen<FrpcStatus>("frpc-status", (e) => {
        const st = e.payload;
        st.logs = (st.logs || []).map(stripAnsi);
        frpc = st;
      }));
      try {
        const restored = await invoke<RestoreResult>("restore_session");
        settings = restored.settings;
        settingsDraft = { ...restored.settings };
        loginServer = restored.settings.serverUrl;
        if (restored.loggedIn && restored.user) {
          user = restored.user;
          mustChange = !!restored.user.mustChangePassword;
          await loadAll(true);
        }
      } catch (e) {
        loginError = String(e);
      } finally {
        if (mounted) booting = false;
      }
      pollTimer = setInterval(async () => {
        if (user) {
          await refreshTunnels(true);
        }
      }, 5000);
      setTimeout(() => { if (mounted && user) checkUpdates(false); }, 4000);
    };
    setup();
    return () => {
      mounted = false;
      unsubs.forEach((fn) => fn());
      if (pollTimer) clearInterval(pollTimer);
    };
  });

  const DEFAULT_TITLE = "Nexgate · 枢纽之门";
</script>

<svelte:head><title>{DEFAULT_TITLE}</title></svelte:head>

<div class="app">
  <header class="titlebar" data-tauri-drag-region>
    <div class="tb-brand" data-tauri-drag-region>
      <div class="tb-logo">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 21V10a8 8 0 0 1 16 0v11"/><path d="M8 21V12a4 4 0 0 1 8 0v9"/><path d="M12 21v-7"/>
        </svg>
      </div>
      <div class="tb-name">NEXGATE <b>枢纽之门</b></div>
      <span class="tb-beta">NEXUS + GATE</span>
    </div>
    <div class="tb-drag" data-tauri-drag-region></div>
    <div class="tb-controls">
      <button class="tb-btn" title="最小化" onclick={() => windowAction("minimize")}><Icon name="minus" size={14} /></button>
      <button class="tb-btn" title="最大化" onclick={() => windowAction("maximize")}><Icon name="maximize" size={12} /></button>
      <button class="tb-btn close" title="关闭" onclick={() => windowAction("close")}><Icon name="close" size={14} /></button>
    </div>
  </header>

  {#if booting}
    <div class="boot">
      <div class="boot-logo"><span class="pulse"></span></div>
      <div class="boot-text">正在恢复工作区…</div>
    </div>
  {:else if !user}
    <div class="login-shell">
      <aside class="login-brand">
        <div class="lb-top">
          <div class="lb-mark"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V10a8 8 0 0 1 16 0v11"/><path d="M8 21V12a4 4 0 0 1 8 0v9"/><path d="M12 21v-7"/></svg></div>
          <div>
            <div class="lb-name">Nexgate</div>
            <div class="lb-sub">{clientLabel} Connector</div>
          </div>
        </div>
        <div class="lb-copy">
          <div class="lb-kicker"><span class="dot-live"></span>PRIVATE TUNNEL ACCESS</div>
          <h1>把本机服务，<br />安全地带到<em>公网</em>。</h1>
          <p>为常见服务配置一条稳定的外网访问路径：{clientLabel} 客户端负责本机连接，平台负责域名、证书与访问控制。</p>
          <div class="lb-points">
            <div><Icon name="shield" size={16} /><span>只出站，不开放本机入站端口</span></div>
            <div><Icon name="lock" size={16} /><span>HTTPS 自动证书，站点级隔离</span></div>
            <div><Icon name="activity" size={16} /><span>RDP、SSH、Web 与游戏统一管理</span></div>
          </div>
        </div>
        <div class="lb-foot"><span class="dot-live"></span>连接器已就绪 · 仅限授权用户</div>
      </aside>
      <main class="login-main">
        <div class="login-card">
          <div class="login-kicker">ACCOUNT ACCESS</div>
          <h2>登录连接器</h2>
          <p class="login-sub">使用 Nexgate · 枢纽之门平台账号继续。</p>
          {#if loginError}
            <div class="alert error"><Icon name="alert" size={16} /><span>{loginError}</span></div>
          {/if}
          <label class="fld"><span>用户名</span><input bind:value={loginUser} placeholder="你的用户名" autocomplete="username" onkeydown={(e) => e.key === "Enter" && login()} /></label>
          <label class="fld"><span>密码</span>
            <div class="pass-wrap">
              <input bind:value={loginPass} type={showPass ? "text" : "password"} placeholder="输入密码" autocomplete="current-password" onkeydown={(e) => e.key === "Enter" && login()} />
              <button type="button" class="eye" onclick={() => (showPass = !showPass)} title={showPass ? "隐藏密码" : "显示密码"}><Icon name={showPass ? "lock" : "key"} size={15} /></button>
            </div>
          </label>
          {#if need2fa}
            <label class="fld"><span>两步验证码</span><input bind:value={loginCode} inputmode="numeric" autocomplete="one-time-code" placeholder="6 位验证码或恢复码" onkeydown={(e) => e.key === "Enter" && login()} /></label>
          {/if}
          <div class="login-row">
            <button class="link-btn" onclick={() => (advancedServer = !advancedServer)} type="button">
              <Icon name="server" size={13} />{advancedServer ? "收起服务器设置" : "服务器设置"}
            </button>
            <a href={settings.serverUrl + "/login.html"} onclick={(e) => { e.preventDefault(); openConsole(); }} class="muted-link">网页控制台</a>
          </div>
          {#if advancedServer}
            <label class="fld"><span>服务端地址</span><input bind:value={loginServer} placeholder="https://nexgate.yunti.uno" autocomplete="url" /></label>
          {/if}
          <button class="btn primary login-btn" onclick={login} disabled={loginBusy}>
            {#if loginBusy}<span class="spinner"></span>正在登录{:else}进入连接器 <Icon name="chevron" size={15} />{/if}
          </button>
          <div class="login-note">账号由管理员在网页控制台创建；首次登录后请修改初始密码。</div>
        </div>
        <div class="login-foot">© 2026 tingxin.love · TLS 1.2+ · 设备会单独授权</div>
      </main>
    </div>
  {:else}
    <div class="shell">
      <aside class="sidebar">
        <div class="side-nav">
          <div class="nav-label">工作台</div>
          <button class="nav-item" class:active={view === "services"} onclick={() => (view = "services")}>
            <Icon name="list" size={17} /><span>我的服务</span>{#if tunnels.length}<b class="nav-badge">{tunnels.length}</b>{/if}
          </button>
          <button class="nav-item" class:active={view === "logs"} onclick={() => (view = "logs")}>
            <Icon name="terminal" size={17} /><span>运行日志</span>
          </button>
          <button class="nav-item" class:active={view === "settings"} onclick={openSettings}>
            <Icon name="settings" size={17} /><span>设置</span>
          </button>
        </div>
        <div class="side-bottom">
          <div class="conn-card">
            <div class="conn-top"><span class="status-dot" class:on={frpc.running} class:bad={!frpc.running}></span><b>{frpc.running ? "连接已开启" : "连接未开启"}</b></div>
            <div class="conn-sub">{frpc.running ? (frpcPid || "frpc 运行中") : "点击右上角启动连接"}</div>
            <button class="btn mini" class:ghost={frpc.running} onclick={() => (frpc.running ? stopFrpc() : startFrpc())}>
              {frpc.running ? "停止" : "启动"}
            </button>
          </div>
          <button class="user-card" onclick={openSettings}>
            <span class="avatar">{user.displayName.slice(0, 1)}</span>
            <span class="user-txt"><b>{user.displayName}</b><small>@{user.username}</small></span>
            <Icon name="settings" size={14} />
          </button>
        </div>
      </aside>

      <main class="workspace">
        <header class="topbar">
          <div class="crumbs"><span>工作台</span><i>/</i><b>{view === "services" ? "我的服务" : view === "logs" ? "运行日志" : "设置"}</b></div>
          <div class="top-spacer"></div>
          <div class="server-pill" class:off={!serverOnline}><span class="status-dot" class:on={serverOnline} class:bad={!serverOnline}></span>{serverLabel}</div>
          {#if view === "services"}
            <button class="btn ghost sm" class:spin={refreshing} onclick={() => refreshTunnels(false)} title="刷新" disabled={refreshing}><Icon name="refresh" size={14} /></button>
            <button class="btn primary sm" onclick={() => openAdd()}><Icon name="plus" size={14} />添加服务</button>
          {/if}
        </header>

        {#if mustChange}
          <div class="banner-change">
            <Icon name="alert" size={16} /><span>当前账号仍在使用初始密码，请前往网页控制台修改。</span>
            <button class="link-btn" onclick={openConsole}>去修改 <Icon name="external" size={12} /></button>
          </div>
        {/if}

        {#if updateState === "available"}
          <div class="banner-update">
            <Icon name="version" size={16} />
            <span>发现新版本 <b>v{updateVersion}</b>{updateNotes ? ` · ${updateNotes}` : ""}</span>
            <button class="btn primary sm" onclick={installUpdate}>立即升级</button>
            <button class="link-btn" onclick={() => (updateState = "idle")}>稍后</button>
          </div>
        {:else if updateState === "downloading"}
          <div class="banner-update">
            <Icon name="version" size={16} />
            <span>正在下载 v{updateVersion} · {updateProgress}%</span>
            <div class="update-bar"><i style={`width:${updateProgress}%`}></i></div>
          </div>
        {:else if updateState === "error" && updateError}
          <div class="banner-update error">
            <Icon name="alert" size={16} />
            <span>更新失败：{updateError}</span>
            <button class="link-btn" onclick={() => checkUpdates(true)}>重试</button>
          </div>
        {/if}

        <div class="content" class:logs-view={view === "logs"}>
          {#if view === "services"}
            <section class="page-head">
              <div>
                <h1>我的服务</h1>
                <p>把一个本机服务变成可访问的公网入口。连接只从这台电脑向外建立。</p>
              </div>
              <div class="summary">
                <div class="sum-item"><span>服务</span><b>{tunnels.length}</b><small>共 {tunnelLimit} 个额度</small></div>
                <div class="sum-item"><span>在线</span><b class="good">{onlineCount}</b><small>{enabledCount} 个已启用</small></div>
                <div class="sum-item"><span>今日流量</span><b>{fmtBytes(tunnels.reduce((a, t) => a + t.trafficIn + t.trafficOut, 0))}</b><small>入站 + 出站</small></div>
              </div>
            </section>

            {#if tunnels.length === 0}
              <div class="empty-card">
                <div class="empty-visual">
                  <div class="ev-ring"></div><div class="ev-ring two"></div>
                  <div class="ev-core"><Icon name="plug" size={28} /></div>
                  <div class="ev-node n1"></div><div class="ev-node n2"></div><div class="ev-node n3"></div>
                </div>
                <h2>还没有服务</h2>
                <p>为 Web、远程桌面、SSH 或游戏服务添加第一个公网入口。</p>
                <div class="quick-row">
                  <button class="quick" onclick={() => openAdd(PRESET_BY_ID["web"])}><Icon name="globe" size={16} /><span>Web 应用</span></button>
                  <button class="quick" onclick={() => openAdd(PRESET_BY_ID["rdp"])}><Icon name="desktop" size={16} /><span>远程桌面</span></button>
                  <button class="quick" onclick={() => openAdd(PRESET_BY_ID["ssh"])}><Icon name="terminal" size={16} /><span>SSH</span></button>
                </div>
              </div>
            {:else}
              <div class="service-grid">
                {#each tunnels as t (t.id)}
                  {@const preset = presetFor(t)}
                  {@const st = statusMeta(t)}
                  <article class="service-card" class:off={!t.enabled} class:err={st.cls === "error"}>
                    <div class="sc-head">
                      <div class="sc-icon"><Icon name={preset?.icon || "plug"} size={21} /></div>
                      <div class="sc-title">
                        <div class="sc-name-line"><h3>{t.displayName}</h3><span class="kind-tag">{kindLabel(t)}</span></div>
                        <p>{t.kind === "http" ? "通过 HTTPS 域名访问" : `通过公网 ${t.kind.toUpperCase()} 端口访问`}</p>
                      </div>
                      <button class="switch" class:on={t.enabled} onclick={() => toggleTunnel(t)} title={t.enabled ? "停用" : "启用"} aria-label={t.enabled ? "停用" : "启用"}></button>
                    </div>
                    <div class="sc-body">
                      <div class="endpoint-block">
                        <div class="ep-label"><span>{t.kind === "http" ? "访问地址" : "公网地址"}</span><span class="status-pill {st.cls}"><i></i>{st.label}</span></div>
                        <div class="ep-value">
                          <code>{t.publicAddress}</code>
                          <button class="ico-btn" onclick={() => publicAction(t)} title={t.kind === "http" ? "打开" : "复制"}><Icon name={t.kind === "http" ? "external" : "copy"} size={14} /></button>
                        </div>
                        {#if t.kind === "http"}
                          <div class="sub-line"><Icon name="lock" size={11} />证书 {t.certState === "ok" ? "已签发" : t.certState === "error" ? "异常" : "签发中"}{t.certExpires ? " · " + t.certExpires : ""}</div>
                        {:else}
                          <div class="sub-line"><Icon name="network" size={11} />远程端口 {t.remotePort} · 本机 {t.localPort}</div>
                        {/if}
                      </div>
                      <div class="local-block">
                        <span>本机服务</span>
                        <code>{t.localIP}:{t.localPort}</code>
                        <span class="risk {riskFor(t)}">{riskText(riskFor(t))}</span>
                      </div>
                      {#if t.error}
                        <div class="sc-error"><Icon name="alert" size={13} /><span>{t.error}</span></div>
                      {/if}
                      {#if t.status === "provisioning" || t.certState === "provisioning"}
                        <div class="sc-progress"><span class="bar"></span>正在向 Let's Encrypt 申请站点证书…</div>
                      {/if}
                    </div>
                    <div class="sc-foot">
                      <span class="sc-meta"><Icon name="activity" size={12} />{fmtBytes(t.trafficIn + t.trafficOut)} · {t.client || "未连接"}</span>
                      <div class="sc-actions">
                        <button class="ico-btn" title="复制地址" onclick={() => copy(t.publicAddress, "已复制地址")}><Icon name="copy" size={14} /></button>
                        <button class="ico-btn danger" title="删除服务" onclick={() => (deleteTarget = t)}><Icon name="trash" size={14} /></button>
                      </div>
                    </div>
                  </article>
                {/each}
              </div>
              {#if tunnels.length < tunnelLimit}
                <button class="add-more" onclick={() => openAdd()}>
                  <span class="add-plus"><Icon name="plus" size={16} /></span>
                  <span><b>添加服务</b><small>再暴露一个本机应用</small></span>
                  <Icon name="chevron" size={15} />
                </button>
              {/if}
            {/if}
          {:else if view === "logs"}
            <section class="page-head compact">
              <div><h1>运行日志</h1><p>frpc 的实时连接与代理日志；不会输出访问密钥。</p></div>
              <div class="head-actions">
                <button class="btn ghost sm" onclick={() => copy((frpc.logs || []).join("\n"), "已复制日志")}><Icon name="copy" size={14} />复制</button>
                <button class="btn ghost sm" onclick={() => invoke("clear_logs").then(() => (frpc = { ...frpc, logs: [] }))}><Icon name="trash" size={14} />清空</button>
                <button class="btn primary sm" onclick={() => (frpc.running ? restartFrpc() : startFrpc())}>{frpc.running ? "重启连接" : "启动连接"}</button>
              </div>
            </section>
            <div class="terminal-card">
              <div class="term-head"><span class="term-dot red"></span><span class="term-dot yellow"></span><span class="term-dot green"></span><span class="term-title">frpc · {frpc.running ? "running" : "stopped"}</span><span class="term-pid">{frpcPid}</span></div>
              <div class="term-body">
                {#if (frpc.logs || []).length === 0}
                  <div class="term-empty">暂无日志。启动连接后，frpc 的日志会显示在这里。</div>
                {:else}
                  {#each frpc.logs as line}<div class="term-line" class:err={/error|failed|timeout/i.test(line)}>{line}</div>{/each}
                {/if}
              </div>
            </div>
          {:else}
            <section class="page-head compact">
              <div><h1>设置</h1><p>账号、启动行为与本地运行信息。</p></div>
            </section>
            <div class="settings-grid">
              <section class="settings-card">
                <div class="set-head"><span class="set-icon"><Icon name="key" size={17} /></span><div><h3>账号与服务器</h3><p>当前连接的平台与设备</p></div></div>
                <div class="kv"><span>账号</span><b>{user.displayName} <small>@{user.username}</small></b></div>
                <div class="kv"><span>角色</span><b>{user.role === "admin" ? "管理员" : "普通用户"}</b></div>
                <div class="kv"><span>服务端</span><b class="mono">{settings.serverUrl}</b></div>
                <div class="kv"><span>设备 ID</span><b class="mono small">{settings.deviceId.slice(0, 18)}…</b></div>
                <div class="set-actions"><button class="btn ghost sm" onclick={openConsole}><Icon name="external" size={14} />网页控制台</button><button class="btn ghost sm danger-text" onclick={logout}><Icon name="logout" size={14} />退出登录</button></div>
              </section>
              <section class="settings-card">
                <div class="set-head"><span class="set-icon"><Icon name="settings" size={17} /></span><div><h3>启动与运行</h3><p>让连接在合适的时候自动就绪</p></div></div>
                <label class="toggle-row"><span><b>开机自动启动</b><small>登录系统后启动连接器</small></span><button class="switch" class:on={settingsDraft.autoStart} onclick={() => (settingsDraft = { ...settingsDraft, autoStart: !settingsDraft.autoStart })} aria-label="开机自动启动"></button></label>
                <label class="toggle-row"><span><b>启动后自动连接</b><small>有已启用的服务时自动启动 frpc</small></span><button class="switch" class:on={settingsDraft.autoConnect} onclick={() => (settingsDraft = { ...settingsDraft, autoConnect: !settingsDraft.autoConnect })} aria-label="启动后自动连接"></button></label>
                <label class="toggle-row"><span><b>关闭到托盘</b><small>关闭窗口时继续在后台运行</small></span><button class="switch" class:on={settingsDraft.minimizeToTray} onclick={() => (settingsDraft = { ...settingsDraft, minimizeToTray: !settingsDraft.minimizeToTray })} aria-label="关闭到托盘"></button></label>
                <div class="set-actions"><button class="btn primary sm" onclick={saveSettings}>保存设置</button></div>
              </section>
              <section class="settings-card">
                <div class="set-head"><span class="set-icon"><Icon name="version" size={17} /></span><div><h3>关于</h3><p>Nexgate · 枢纽之门 {clientLabel} Connector</p></div></div>
                <div class="kv"><span>客户端版本</span><b class="mono">v{appVersion || "0.2.0"}</b></div>
                <div class="kv"><span>连接方式</span><b>frpc 出站隧道</b></div>
                <div class="kv"><span>自动更新</span><b>{updateState === "checking" ? "检查中…" : updateState === "available" ? `可升级 v${updateVersion}` : updateState === "downloading" ? `下载 ${updateProgress}%` : updateState === "ready" ? "重启生效" : updateState === "error" ? "检查失败" : "已启用"}</b></div>
                {#if updateState === "available"}
                  <div class="set-actions"><button class="btn primary sm" onclick={installUpdate}>升级到 v{updateVersion}</button></div>
                {:else if updateState === "downloading"}
                  <div class="update-bar wide"><i style={`width:${updateProgress}%`}></i></div>
                {:else}
                  <div class="set-actions"><button class="btn ghost sm" onclick={() => checkUpdates(true)} disabled={updateState === "checking"}><Icon name="refresh" size={14} />检查更新</button><button class="btn ghost sm" onclick={openFolder}><Icon name="folder" size={14} />打开数据目录</button><button class="btn ghost sm danger-text" onclick={() => windowAction("quit")}><Icon name="close" size={14} />退出应用</button></div>
                {/if}
              </section>
            </div>
          {/if}
        </div>
      </main>
    </div>
  {/if}

  {#if addOpen}
    <div class="overlay" role="presentation" onclick={onBackdrop}>
      <div class="modal add-modal" role="dialog" aria-modal="true" aria-label="添加服务" tabindex="-1">
        <div class="modal-head">
          <div><div class="modal-kicker">NEW SERVICE</div><h3>添加服务</h3></div>
          <button class="modal-close" onclick={closeAdd} aria-label="关闭"><Icon name="close" size={16} /></button>
        </div>
        <div class="steps">
          <div class="step" class:on={addStep >= 1}><i>1</i><span>选择服务</span></div>
          <div class="step-line" class:on={addStep >= 2}></div>
          <div class="step" class:on={addStep >= 2}><i>2</i><span>本机端口</span></div>
          <div class="step-line" class:on={addStep >= 3}></div>
          <div class="step" class:on={addStep >= 3}><i>3</i><span>公网入口</span></div>
        </div>

        {#if addStep === 1}
          <div class="preset-toolbar">
            <div class="cat-tabs">
              {#each CATS as c}<button class="cat" class:on={presetFilter === c} onclick={() => (presetFilter = c)}>{c}</button>{/each}
            </div>
            <input class="search" bind:value={presetQuery} placeholder="搜索服务…" aria-label="搜索服务" />
          </div>
          <div class="preset-grid">
            {#each filteredPresets as p (p.id)}
              <button class="preset" class:selected={selectedPreset?.id === p.id} onclick={() => choosePreset(p)}>
                <span class={`preset-icon ${p.risk}`}><Icon name={p.icon} size={19} /></span>
                <span class="preset-txt"><b>{p.name}</b><small>{p.desc}</small></span>
                {#if p.risk !== "green"}<span class="risk-dot {p.risk}" title={riskText(p.risk)}></span>{/if}
              </button>
            {/each}
          </div>
        {:else if addStep === 2 && selectedPreset}
          <div class="step-body">
            <div class="chosen">
              <span class={`preset-icon ${selectedPreset.risk}`}><Icon name={selectedPreset.icon} size={22} /></span>
              <div><b>{selectedPreset.name}</b><small>{selectedPreset.desc}</small></div>
              <button class="link-btn" onclick={() => (addStep = 1)}>更换</button>
            </div>
            <div class="form-row">
              <label class="fld"><span>本机地址</span><input bind:value={localIP} placeholder="127.0.0.1" /></label>
              <label class="fld"><span>本机端口 <em>*</em></span><input bind:value={localPort} type="number" min="1" max="65535" /></label>
            </div>
            <label class="fld"><span>显示名称</span><input bind:value={displayName} placeholder={selectedPreset.name} maxlength="60" /></label>
            <div class="port-test">
              <button class="btn ghost sm" onclick={testPort} disabled={portState === "testing"}><Icon name="activity" size={14} />{portState === "testing" ? "检测中…" : "测试本机服务"}</button>
              {#if portState === "ok"}<span class="test-ok"><Icon name="check" size={13} />端口可连接</span>{:else if portState === "fail"}<span class="test-fail"><Icon name="alert" size={13} />端口未监听，可稍后启动本机服务</span>{/if}
            </div>
            <div class="hint-box"><Icon name="info" size={14} /><span>连接由 frpc 从本机主动建立；本机无需开放入站端口。服务监听 <code>127.0.0.1</code> 即可。</span></div>
            {#if createError}<div class="alert error"><Icon name="alert" size={15} /><span>{createError}</span></div>{/if}
          </div>
        {:else if addStep === 3 && selectedPreset}
          <div class="step-body">
            {#if selectedPreset.kind === "http"}
              <div class="public-title"><span>这个服务将通过 HTTPS 域名访问</span><span class="kind-tag">自动证书</span></div>
              <div class="domain-row">
                <label class="fld grow"><span>域名前缀</span><input bind:value={prefix} placeholder="my-service" maxlength="30" /></label>
                <label class="fld"><span>域名后缀</span><select bind:value={base}>{#each BASES as b}<option value={b}>{b}</option>{/each}</select></label>
              </div>
              <div class="preview-line"><Icon name="lock" size={14} /><code>https://{prefixPreview}</code></div>
              <div class="hint-box"><Icon name="info" size={14} /><span>创建后平台会自动申请证书、写入 Nginx 并生成 frpc 配置，通常 10–30 秒完成。</span></div>
            {:else}
              <div class="public-title"><span>这个服务将通过公网 {selectedPreset.kind.toUpperCase()} 端口访问</span><span class="kind-tag">{selectedPreset.kind.toUpperCase()}</span></div>
              <div class="remote-preview"><span>公网端点</span><b>{settings.serverUrl.replace(/^https?:\/\//, "").split("/")[0]}:<em>自动分配</em></b><small>端口由平台从 20000–20100 中分配</small></div>
              <div class="hint-box"><Icon name="network" size={14} /><span>frpc 会从本机主动连接到 frps；外部访问时直接连接分配到的公网端口。</span></div>
            {/if}
            <label class="fld"><span>来源 IP 白名单 <small>可选，留空表示允许所有来源</small></span><input bind:value={allowIpsText} placeholder="例如 1.2.3.4, 10.0.0.0/8" spellcheck="false" /></label>
            {#if selectedRisk !== "green"}
              <div class="risk-box {selectedRisk}">
                <div class="risk-title"><Icon name="shield" size={16} /><b>{riskText(selectedRisk)}服务</b></div>
                <p>{selectedPreset.note || "该服务直接暴露到公网，请确保使用强密码，并尽量限制访问来源。"}</p>
                <label class="risk-check"><input type="checkbox" bind:checked={riskAccepted} /><span>我已了解风险，确认继续</span></label>
              </div>
            {/if}
            {#if createError}<div class="alert error"><Icon name="alert" size={15} /><span>{createError}</span></div>{/if}
          </div>
        {/if}

        <div class="modal-foot">
          {#if addStep === 1}
            <button class="btn ghost" onclick={closeAdd}>取消</button>
          {:else}
            <button class="btn ghost" onclick={() => (addStep -= 1)} disabled={creating}>上一步</button>
          {/if}
          <div class="foot-spacer"></div>
          {#if addStep < 3}
            <button class="btn primary" onclick={nextStep} disabled={!selectedPreset || addStep === 2 && !displayName.trim()}>下一步 <Icon name="chevron" size={14} /></button>
          {:else}
            <button class="btn primary" onclick={createService} disabled={!canCreate}>
              {#if creating}<span class="spinner"></span>正在创建…{:else}<Icon name="plus" size={14} />创建并连接{/if}
            </button>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if deleteTarget}
    <div class="overlay" role="presentation" onclick={(e) => e.target === e.currentTarget && !deleting && (deleteTarget = null)}>
      <div class="modal confirm-modal" role="dialog" aria-modal="true">
        <div class="confirm-icon"><Icon name="trash" size={22} /></div>
        <h3>删除 {deleteTarget.displayName}？</h3>
        <p>公网入口会被立即移除；如果本机 frpc 正在运行，连接会先停止以释放远程端口。</p>
        <div class="confirm-actions">
          <button class="btn ghost" onclick={() => (deleteTarget = null)} disabled={deleting}>取消</button>
          <button class="btn danger" onclick={deleteTunnel} disabled={deleting}>{deleting ? "正在删除…" : "删除服务"}</button>
        </div>
      </div>
    </div>
  {/if}

  {#if toastText}
    <div class="toast" class:err={toastKind === "err"}><Icon name={toastKind === "err" ? "alert" : "check"} size={15} /><span>{toastText}</span></div>
  {/if}
</div>
