# Nexgate 客户端更新发布

客户端通过 GitHub 读取更新清单：

- `https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/latest.json`
- `https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/Nexgate_1.1.0-x64-setup-yunti.exe`
- `https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/Nexgate_1.1.0-x64-setup-yunti.exe.sig`

## 1. 构建签名安装包

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "C:/secure/nexgate-updater.key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "<key-password>"
# 生产 Authenticode（可选，但正式发布必须）：
$env:TINGXIN_SIGN_PFX = "C:/secure/nexgate-code-sign.pfx"
$env:TINGXIN_SIGN_PASSWORD = "<pfx-password>"
npx tauri build --bundles nsis --config tauri.signing.conf.json
```

版本号需同时更新 `desktop/package.json`、`desktop/src-tauri/Cargo.toml`、
`desktop/src-tauri/tauri.conf.json`。

## 2. 生成 latest.json

```json
{
  "version": "1.1.0",
  "notes": "本次更新说明",
  "pub_date": "2026-12-04T07:10:00.000Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<contents of .sig>",
      "url": "https://raw.githubusercontent.com/thinkbugs/Nexgate/main/updates/Nexgate_1.1.0-x64-setup-yunti.exe"
    }
  }
}
```

## 3. 提交到 GitHub

只保留当前版本三件套：安装包、`.sig`、`latest.json`。提交前核对 sha256：

```bash
sha256sum latest.json Nexgate_1.1.0-x64-setup-yunti.exe Nexgate_1.1.0-x64-setup-yunti.exe.sig
```

## 4. 验收

- 旧版本客户端「设置 → 检查更新」出现新版本横幅；
- 下载完成后自动安装并重新启动到新版本；
- 更新后自动恢复登录并重连已启用服务；
- 客户端日志中无签名校验错误。

## 安全

- 私钥只放本机/CI Secret，不要提交；
- 丢失私钥或密码将无法再发布可被现有客户端接受的更新；
- 正式发布必须使用 CA 代码签名证书；`WINDOWS_CERT_PFX` 未配置时 CI 只产出未签名的
  Authenticode 安装包，不应对外分发。
