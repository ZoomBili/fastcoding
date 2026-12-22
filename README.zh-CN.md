# FastCoding（OpenCovibe 二次开发版）

FastCoding 是基于 [AnyiWang/OpenCovibe](https://github.com/AnyiWang/OpenCovibe "OpenCovibe") 的二次开发项目，吸收了二次开发项目 [ZoomBili/OpenCovibe-web](https://github.com/ZoomBili/OpenCovibe-web "OpenCovibe-web") 在 Web 服务端、移动端适配、浏览器通知、通知推送、定时任务、供应商模型自动获取等方面的优点与改造，并继续增强。目标是服务器端（Linux、飞牛及其它 NAS）的纯 Web coding：只运行一个原生 Linux Web 服务，不包含桌面客户端、Tauri、WebView、Docker，也不会安装或更新任何 Agent CLI。

本项目 github 开源地址：[ZoomBili/fastcoding](https://github.com/ZoomBili/fastcoding "fastcoding")

[English](README.md)

## 261222更新：FastCoding v0.4.1（同步 OpenCovibe-web v0.3.13–v0.3.16 优化）

- **会话统计行**：输入框下方新增一行统计，展示 `x 轮 x 步 · x tok/s · xM tok · 缓存命中 x% · 上下文 x%`，样式对齐 DeepSeek Harness；数据来自事件日志折叠（step_start/step_end、usage、工具耗时），主会话与子代理分开统计。
- **点击查看详情**：活动、用量、上下文均为可点击的 pill/圆环；点击后分别在弹层中查看模型耗时、工具耗时、首 token 延迟、生成速度，以及精确 token 明细（缓存命中、输入、缓存读取/写入、输出）和上下文已用/窗口进度。空会话不显示，缺项自动省略。
- **自动上下文压缩**：采用 dsh 的阈值策略（`min(W×0.8, W−O−65536)`，`W` 为模型上下文窗口、`O` 为输出预留），在下次普通对话派发前检查上下文压力；超过阈值时自动触发压缩（Claude 使用 `/compact`，Codex 使用 `thread/compact/start`），隐藏执行并在压缩完成后自动继续发送原消息。同一压力样本只尝试一次，保留 CLI 原生自动压缩作为回合内溢出兜底，并带 10 分钟超时保护。
- **Codex 上下文感知与模型选择显示修复**：解析 `thread/tokenUsage/updated` 的最近一次请求输入与 `modelContextWindow`，使 Codex 也能显示上下文占比并参与自动压缩判定；新建或切换 Codex 对话模型时同步更新会话模型显示，避免选择器回退到旧模型。
- 保留 FastCoding v0.4.0 全部增强（提示音、PWA、通知模板、登录与安全加固、断线重连提示、macOS 桌面版等）。

## 261221更新：FastCoding v0.4.0（二次开发增强）

在 OpenCovibe / OpenCovibe-web 既有能力（纯 Web 服务端、移动端适配、浏览器桌面通知、企微/自定义 HTTP 推送、定时 Skill 自动化、供应商模型自动获取与思考深度等）之上，本次二次开发新增：

### 1. 对话结束提示音（补全原计划清单）
「设置 → 通知」新增**提示音**卡片，与桌面通知互补，不依赖 HTTPS / 通知权限，手机和内网 HTTP 均可使用：
- 内置 4 种由 Web Audio 实时合成的音色：清脆上行、柔和铃音、双响脉冲、三连提醒，无需任何音频文件。
- 支持试听、音量滑块，以及"仅在页面处于后台时响铃"；复用通知总开关与「完成 / 失败 / 等待审批」事件开关，同一会话同类事件 10 秒内去重。
- 首次点击/按键后自动解锁浏览器音频权限；iPhone 静音开关会静音网页声音。配置仅保存在当前浏览器（`localStorage`）。

### 2. PWA 安装与离线外壳
- 新增 `manifest.webmanifest`、4 个尺寸图标（脚本 `scripts/generate-pwa-icons.mjs` 程序化生成：192 / 512 / maskable / apple-touch）和 Service Worker（`sw.js`）。
- **可安装**：Android / 桌面 Chrome、Edge 在「设置 → 通用 → 安装为应用」提供原生安装按钮；iOS Safari 显示"分享 → 添加到主屏幕"引导；安装后以独立窗口运行。
- **离线外壳**：导航请求网络优先并缓存最新 SPA 外壳，`/_app/` 哈希资源与图标使用 stale-while-revalidate；离线时仍能打开外壳并提示重试，不缓存认证、API 或 WebSocket 请求。
- 服务端将 `/manifest.webmanifest`、`/sw.js`、`/icons/*` 与 `/favicon.ico` 作为公开资源提供（带 `Service-Worker-Allowed: /` 与 no-cache），登录页同样可安装。

### 3. 推送渠道快速模板
「设置 → 通知 → 自定义 HTTP」新增一键模板，自动填入请求方式、URL 与正文模板，并高亮当前匹配的模板、给出配置提示：
- **Bark（iOS）**、**ntfy**、**飞书 / Lark**、**钉钉**、**Slack**、**Discord**、**PushPlus（微信）**。
- 后端通知发送器同步增强：**请求头也支持 `{title}` 等占位符**（此前只有 URL 与正文支持），URL / 请求头 / 正文均可模板化；JSON 正文发送前仍会本地校验。

### 4. 登录与会话安全加固
- **登录限流**：同一客户端 5 分钟内连续失败 5 次即锁定 5 分钟并返回 `429 + Retry-After`，成功后清零；直连客户端无法通过伪造 `X-Forwarded-For` 绕过，同机反向代理（loopback）则按真实客户端 IP 分别计数。
- **记住此设备 30 天**：登录页新增勾选框，勾选后会话 Cookie 持久化 30 天，未勾选为 24 小时浏览器会话；`/login?token=xxx` 链接默认记住（可加 `&remember=0` 关闭）。
- **退出登录**：设置 → 通用新增「浏览器会话 → 退出登录」，服务端立即吊销当前会话并清除 Cookie（`POST /auth/logout`），不影响其他设备。
- 令牌使用常量时间比较；HTTPS 反向代理（`X-Forwarded-Proto: https`）下自动为 Cookie 追加 `Secure`；自动清理过期会话并限制会话表上限；全局响应增加 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Permissions-Policy` 安全头。

### 5. 断线重连状态提示
- WebSocket 断开重连期间，页面顶部显示「连接已断开，正在重连…」胶囊提示，附带「立即重试」按钮（跳过退避立即重连）；浏览器 `online` 事件恢复时自动重连。
- 重连失败次数与退避延迟由传输层统一维护，重连成功后自动重新订阅会话并回放遗漏事件。

### 兼容性说明
- 沿用 `OPENCOVIBE_*` 环境变量、`~/.opencovibe` 数据目录、`opencovibe` systemd 服务名和 `opencovibe-server` 二进制名，现有部署与数据可直接升级。
- 前端 1493 项测试、Rust 724 项测试全部通过；新增提示音、通知模板、PWA 与登录限流的专项测试。


## macOS 桌面版（Intel）DMG 应用

仓库内置原生桌面应用（Tauri v2 + WKWebView）打包脚本：将服务端与前端嵌入 `FastCoding.app` 并打包为 DMG，启动后直接显示原生桌面窗口，不再打开浏览器标签页。

```bash
bash scripts/build-macos-dmg.sh
# 产物：dist-release/macos/FastCoding_0.4.1_macos_x86_64.dmg 及 .sha256
```

- 原生桌面窗口，内置服务仅监听 `127.0.0.1`，默认端口 9476（占用时自动顺延 9477–9495）。
- 系统菜单（应用 / 编辑 / 视图 / 窗口）与系统托盘（显示窗口、退出）；视图菜单支持刷新和在浏览器中打开。
- 数据、会话与配置保存在 `~/.opencovibe`（与 OpenCovibe / Web 版共用）；桌面访问令牌在 `~/.opencovibe/desktop-token`（0600，首次启动自动生成）。
- 关闭主窗口或 Cmd+Q 会退出应用并停止本地服务。
- 构建使用本机架构：Intel macOS 生成 `x86_64`，Apple Silicon 生成 `arm64`；需要 Rust 工具链、Node.js 20+ 与 Xcode Command Line Tools。
- App 采用本地 ad-hoc 签名（未做 Apple 公证）。首次打开若提示无法验证开发者，请右键点击 `FastCoding.app` → 打开，或执行 `xattr -dr com.apple.quarantine /Applications/FastCoding.app`。
- 需要本机已安装并登录 Claude Code 或 Codex CLI。

## 一键安装

要求：

- 使用 systemd 的 Linux，支持 `amd64` 和 `arm64`
- 已安装并登录 Claude Code 或 Codex，至少一个可用
- 系统具有 `curl`、`tar`、`sha256sum` 和 `sudo`

从 GitHub Release 安装最新版本：

```bash
REPO="ZoomBili/fastcoding"
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- \
      --workspace /vol1/1000/aicoding（替换为你的工作空间）
```

安装器会完成以下操作：

- 下载并校验对应架构的 OpenCovibe 单二进制
- 查找当前 Linux 用户已有的 `claude` 和 `codex`
- 生成访问令牌和 `/etc/opencovibe.env`
- 以拥有 CLI 登录信息的用户创建并启动 systemd 服务
- 等待 `GET /health` 检查通过后输出访问地址和令牌

安装器不会下载、登录、升级或删除 Claude Code/Codex，也不会修改 `~/.claude` 和 `~/.codex`。

> 说明：一键安装脚本会从本仓库的 GitHub Release 下载 `opencovibe-server_v<版本>_linux_<架构>.tar.gz`。若仓库 Actions 不可用或尚未发布对应版本，请先使用下方「不使用 GitHub Actions 发布」或「手动构建」生成二进制并上传 Release；安装器本身不会安装或修改 Claude Code / Codex。

默认访问地址为 `http://服务器IP:9476`。服务默认使用执行 `sudo` 前的用户，并把上面配置的workspace作为工作目录。

## 安装过程示例（注意其中的Token，后面登录需要用到）
```
root@zh:/# curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- \
      --workspace /vol1/1000/aicoding
[OpenCovibe] Using existing Claude Code: /vol1/1000/nodejs24/npm-global/bin/claude
[OpenCovibe] Using existing Codex: /vol1/1000/nodejs24/npm-global/bin/codex
[OpenCovibe] Downloading OpenCovibe v0.2.6 for linux/amd64
  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current
                                 Dload  Upload   Total   Spent    Left  Speed
  0     0    0     0    0     0      0      0 --:--:--  0:00:01 --:--:--     0
100 4967k  100 4967k    0     0   995k      0  0:00:04  0:00:04 --:--:-- 1456k
  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current
                                 Dload  Upload   Total   Spent    Left  Speed
  0     0    0     0    0     0      0      0 --:--:--  0:00:01 --:--:--     0
100   110  100   110    0     0     22      0  0:00:05  0:00:04  0:00:01    32
opencovibe-server_v0.2.6_linux_amd64.tar.gz: OK
[OpenCovibe] Waiting for http://127.0.0.1:9476/health
[OpenCovibe] Installed OpenCovibe v0.2.6
[OpenCovibe] URL: http://192.168.31.2:9476
[OpenCovibe] Token: e17d0abcc1eb3769c0e12c813184b8f90013227ee058a753
[OpenCovibe] Service user: root
[OpenCovibe] Workspace: /vol1/1000/aicoding
[OpenCovibe] No Claude Code or Codex files were installed or modified.
```
1、内网访问http://192.168.31.2:9476或公网访问反代后的地址
<img width="2564" height="1458" alt="image" src="https://github.com/user-attachments/assets/81b1f0ba-1f9a-41f9-8ec2-496af774bf05" />

2、找到上面安装脚本完成后的持久化Token，输入Token后访问（首次）。
<img width="2666" height="1353" alt="image" src="https://github.com/user-attachments/assets/c65f4498-526d-4d68-93bb-15b2dcfebead" />

3、选择使用claudecode还是codex，自动检测后进入coding界面
<img width="2666" height="1353" alt="image" src="https://github.com/user-attachments/assets/6bd2d82c-0d24-48ef-b78f-784d61ff3d3c" />

4、服务重启命令
systemctl restart opencovibe

## 下面的为说明补充，可看可不看
## 安装选项

指定版本、运行用户和工作目录：

```bash
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- \
      --user alice \
      --workspace /home/alice/projects
```

当 CLI 由 NVM 等工具安装且无法自动发现时，显式指定绝对路径：

```bash
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- \
      --claude-path /home/alice/.nvm/versions/node/v22.0.0/bin/claude \
      --codex-path /home/alice/.nvm/versions/node/v22.0.0/bin/codex
```

常用选项：

| 参数                | 默认值                  | 说明                              |
| ------------------- | ----------------------- | --------------------------------- |
| `--version`         | `latest`                | GitHub Release 标签               |
| `--user`            | 当前用户或 `$SUDO_USER` | 运行服务并持有 CLI 登录信息的用户 |
| `--workspace`       | 用户主目录              | 默认工作目录                      |
| `--bind`            | `0.0.0.0`               | 监听地址                          |
| `--port`            | `9476`                  | Web 端口                          |
| `--token`           | 首次安装自动生成        | 浏览器登录令牌                    |
| `--allowed-origins` | 空                      | 反向代理 Origin 白名单，逗号分隔  |
| `--no-start`        | 关闭                    | 只安装文件，不启动服务            |

完整参数使用 `bash scripts/install-server.sh --help` 查看。

## 运维

查看服务状态和实时日志：

```bash
sudo systemctl status opencovibe
sudo journalctl -u opencovibe -f
```

查看配置和登录令牌：

```bash
sudo cat /etc/opencovibe.env
```

升级时重新执行一键安装命令。安装器会下载最新 Release、替换二进制并重启服务；未显式传入 `--token` 时保留现有令牌。

卸载服务和二进制，保留 OpenCovibe 配置与数据：

```bash
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- --uninstall
```

同时删除 `/etc/opencovibe.env` 和运行用户的 `~/.opencovibe`：

```bash
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/scripts/install-server.sh" \
  | sudo env OPENCOVIBE_REPO="$REPO" bash -s -- --uninstall --purge
```

`--purge` 也不会删除 `~/.claude` 或 `~/.codex`。

## 不使用 GitHub Actions 发布

如果仓库无法使用 GitHub Actions，可在 Windows 开发机安装 Rust、Node.js 和 Zig 0.14+，登录 Git Credential Manager 后直接发布：

```powershell
git credential-manager github login --browser
.\scripts\publish-release.ps1
```

脚本会在本机交叉构建 Linux `amd64`、`arm64`，生成 SHA256，并创建或更新与 `package.json` 版本对应的 GitHub Release。令牌从 Git Credential Manager 读取，不会写入项目文件或日志。

## HTTPS 反向代理

公网部署建议让 Nginx、Caddy 或 Traefik 终止 HTTPS，只把 `9476` 暴露给本机或可信网络。代理必须转发 WebSocket 的 `Upgrade` 和 `Connection` 请求头。

使用 `https://code.example.com` 访问时可重新运行安装器并添加：

```bash
--bind 127.0.0.1 --allowed-origins https://code.example.com
```

## 手动构建

要求 Node.js 20+、Rust stable，以及已有的 Claude Code 或 Codex：

```bash
npm ci --ignore-scripts
npm run build
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
sudo install -m 0755 src-tauri/target/release/opencovibe-server /usr/local/bin/
```

服务环境变量：

| 变量                         | 默认值                        | 说明                                  |
| ---------------------------- | ----------------------------- | ------------------------------------- |
| `OPENCOVIBE_BIND`            | `0.0.0.0`                     | `127.0.0.1`、`0.0.0.0`、`::1` 或 `::` |
| `OPENCOVIBE_PORT`            | `9476`                        | 端口，必须在 1024 到 65535 之间       |
| `OPENCOVIBE_TOKEN`           | 临时生成                      | 浏览器访问令牌，生产环境应固定配置    |
| `OPENCOVIBE_ALLOWED_ORIGINS` | 空                            | 反向代理 Origin 白名单                |
| `OPENCOVIBE_CLAUDE_PATH`     | 自动查找                      | Claude Code 绝对路径                  |
| `OPENCOVIBE_CODEX_PATH`      | 自动查找                      | Codex 绝对路径                        |
| `RUST_LOG`                   | `opencovibe_server=info,warn` | 日志过滤器                            |

手动 systemd 配置参考 `deploy/opencovibe.service` 和 `deploy/opencovibe.env.example`。一键安装脚本会按实际用户动态生成这两个文件。

## 开发验证

```bash
npm run lint
npm run format:check
npm run check
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --locked --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo test --locked --manifest-path src-tauri/Cargo.toml
```
