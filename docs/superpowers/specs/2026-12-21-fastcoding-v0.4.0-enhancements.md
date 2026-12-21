# FastCoding v0.4.0 增强设计（OpenCovibe 二次开发）

日期：2026-12-21
基线：OpenCovibe（AnyiWang/OpenCovibe）+ OpenCovibe-web v0.3.12 的 Web 服务端改造

## 背景

OpenCovibe 原生是 Tauri 桌面应用；OpenCovibe-web 将其改造为仅运行单个 Rust 二进制的
Web 服务，并补充了移动端适配、浏览器桌面通知、企业微信 / 自定义 HTTP 推送、定时 Skill
自动化和第三方供应商模型自动获取。本次二次开发在该基线上补齐以下能力，并保持环境变量、
数据目录与二进制命名兼容：

1. 对话结束提示音（OpenCovibe-web 计划清单中的未完成项）
2. PWA 安装与离线外壳
3. 通知渠道快速模板（含请求头占位符支持）
4. 登录限流、记住设备、退出登录与安全响应头
5. WebSocket 断线重连状态提示

## 1. 提示音提醒

- 模块：`src/lib/utils/notification-sound.ts`
- 触发：`EventMiddleware._handleBusEvent` 在调用 `notifyBusEvent` 后调用
  `notifyAlertSound(ev)`；提示音独立于桌面通知权限，在 HTTP 内网与移动端浏览器均可用。
- 音色：Web Audio API 实时合成（`SOUND_PROFILES`: chime / bell / pulse / alert），不引入
  音频资源文件。每个音符由 Oscillator + Gain 包络组成，音量映射到峰值增益。
- 门控：纯函数 `shouldPlayAlert` 复用服务端的通知总开关与三类事件开关
  （`getCachedNotificationSettings` + `eventAllowed`），并复用 `classifyBusEvent`。
  设备本地设置保存在 `localStorage["ocv:alert-sound"]`：开关、音色、音量、仅后台响铃。
  同一会话同类事件 10 秒内去重（`DEDUP_MS`），与桌面通知一致。
- 自动播放策略：`initAlertSoundUnlock` 在布局首次 `pointerdown`/`keydown` 时创建并恢复
  `AudioContext`；设置页「试听」位于用户手势中，同样可解锁。
- 设置 UI：`NotificationSettingsPanel.svelte` 顶部新增提示音卡片；当服务端总开关关闭时
  显示主开关提示。测试覆盖归一化、门控、音色数据与 Web Audio 调度（使用伪 AudioContext）。

## 2. PWA 安装与离线外壳

- 静态资源：`static/manifest.webmanifest`、`static/sw.js`、`static/icons/*`。
  图标由 `scripts/generate-pwa-icons.mjs` 程序化生成（3x 超采样 + 纯 Node PNG 编码）：
  192 any、512 any、512 maskable、180 apple-touch。
- 服务端：`web_server/router.rs` 将 `/manifest.webmanifest`、`/sw.js`、`/icons/:file`、
  `/favicon.ico` 作为公开路由（无需登录即可读取），`sw.js` 附带
  `Service-Worker-Allowed: /` 与 `Cache-Control: no-cache`。dev 构建下回退代理到 Vite。
- Service Worker 策略：
  - 导航请求：网络优先，将成功的 HTML 外壳缓存在 `"/"` 键下；离线时返回外壳或内置离线页。
  - 静态资源（`/_app/*`、`/icons/*`、manifest、logo）：stale-while-revalidate。
  - `/auth`、`/login`、`/ws`、`/health` 与非 GET 请求直接绕过；不缓存接口数据。
  - `activate` 清理旧版本缓存并 `clients.claim()`；版本号与 `package.json` 对齐。
- 客户端：`src/lib/utils/pwa.svelte.ts` 捕获 `beforeinstallprompt` / `appinstalled`，
  识别 iOS/iPadOS（含桌面模式 UA + 触摸点）；`registerServiceWorker` 仅在生产且安全上下文
  中注册，并在已有 controller 被替换时刷新一次页面。
- 设置 UI：设置 → 通用 → 「安装为应用」卡片，可安装时显示原生安装按钮，iOS 显示
  「分享 → 添加到主屏幕」指引，已安装时显示运行状态。

## 3. 通知渠道快速模板与请求头占位符

- 前端：`src/lib/utils/notification-presets.ts` 定义 Bark、ntfy、飞书/Lark、钉钉、Slack、
  Discord、PushPlus 七个预设（URL、方法、请求头、JSON 正文模板与提示文案）。
  `detectHttpPreset` 通过归一化后的方法/URL/正文自动识别当前匹配的模板；
  `NotificationSettingsPanel.svelte` 在自定义 HTTP 卡片顶部渲染模板胶囊并显示对应提示。
- 后端：`notifications.rs::send_http` 对请求头值同样调用 `render_template`（非 JSON
  转义模式），因此 `{title}` 等占位符可用于请求头；`Content-Type` 判定也使用渲染后的值。
  非法头值仍会跳过，保持原有行为。

## 4. 登录与会话安全

- `web_server/auth.rs`：
  - `AuthRateLimiter`：按客户端 Key 记录失败次数，5 分钟内 5 次失败后锁定 5 分钟，
    返回 `429`、`Retry-After` 与 JSON `{error, retry_after}`；成功后清除记录；
    过期条目在写入时惰性清理。
  - 客户端 Key：`client_key(addr, headers)` 对直连客户端只使用 TCP peer IP；仅当 peer 为
    loopback（同机反向代理）时才信任 `X-Forwarded-For` 首项或 `X-Real-IP`。
  - 会话：`remember=true` 签发 30 天持久 Cookie（`Max-Age`），否则 24 小时浏览器会话
    Cookie（服务端仍校验过期时间）。Token 使用常量时间比较；`X-Forwarded-Proto: https`
    时追加 `Secure`；`prune_sessions` 清理过期 / 令牌版本不匹配的会话，并在超过 256 条时
    淘汰最早过期的会话。
  - `POST /auth/logout`：删除服务端会话并返回清除 Cookie；设置 → 通用提供退出按钮。
  - 服务通过 `into_make_service_with_connect_info::<SocketAddr>()` 启动，为限流提供真实
    对端地址。
- `router.rs`：全局中间件添加 `X-Content-Type-Options: nosniff`、
  `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`。
- 登录页：新增「Remember this device for 30 days」勾选框（默认勾选）、429/错误提示、
  PWA 图标与 manifest 链接。

## 5. 断线重连状态

- `src/lib/utils/connection.svelte.ts` 保存 `connecting / online / reconnecting` 状态。
- `WsTransport` 在 `onclose` 调度重连时更新状态与重试延迟，在 `onopen` 恢复 `online`；
  新增 `forceReconnect()` 清除退避计时器并立即重试。
- `ConnectionBanner.svelte` 在断线时于页面顶部显示胶囊提示与「立即重试」按钮，并监听
  浏览器 `online` 事件自动触发重连。

## 验证

- 前端：`npm run lint`、`format:check`、`i18n:check`、`check`、`test`（1493 项）、`build`
- Rust：`cargo fmt --check`、`cargo clippy --locked --all-targets -- -D warnings`、
  `cargo test --locked`（724 项）
- 手工端到端：构建后以隔离 HOME 启动服务，验证公开资源、登录页、限流、记住设备 Cookie、
  安全头、退出登录吊销会话、HTTPS 代理 Secure Cookie 与图标路径穿越防护。
