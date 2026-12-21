#!/usr/bin/env bash
#
# Build the FastCoding native macOS desktop app (Tauri v2) and package it as a DMG.
#
# The app bundles the FastCoding server in-process and opens the UI in a native
# WKWebView window (plus a menu bar / system tray), not in the default browser.
#
# Usage:
#   bash scripts/build-macos-dmg.sh
#
# Output:
#   dist-release/macos/FastCoding_<version>_macos_<arch>.dmg
#   dist-release/macos/FastCoding_<version>_macos_<arch>.dmg.sha256

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

APP_NAME="FastCoding"
VERSION="$(node -p "require('./package.json').version")"
HOST_ARCH="$(uname -m)"

case "$HOST_ARCH" in
  x86_64)
    RUST_TARGET="x86_64-apple-darwin"
    MAC_ARCH="x86_64"
    ;;
  arm64)
    RUST_TARGET="aarch64-apple-darwin"
    MAC_ARCH="arm64"
    ;;
  *)
    echo "Unsupported macOS architecture: $HOST_ARCH" >&2
    exit 1
    ;;
esac

for tool in npm node cargo hdiutil iconutil sips codesign; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing required tool: $tool" >&2
    exit 1
  fi
done

OUT_DIR="$ROOT/dist-release/macos"
STAGING="$OUT_DIR/staging"
APP="$STAGING/${APP_NAME}.app"
DMG_NAME="${APP_NAME}_${VERSION}_macos_${MAC_ARCH}.dmg"
DMG_PATH="$OUT_DIR/$DMG_NAME"

rm -rf "$STAGING" "$DMG_PATH" "$DMG_PATH.sha256"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$OUT_DIR"

echo "[1/5] Building frontend + icons..."
node scripts/generate-pwa-icons.mjs >/dev/null
# Keep Tauri compile-time icons (window/tray/app bundle) in sync with the
# rounded icon-512 artwork.
TAURI_ICONS="$ROOT/src-tauri/icons"
SRC_ICON="$ROOT/static/icons/icon-1024.png"
sips -z 32 32 "$SRC_ICON" --out "$TAURI_ICONS/32x32.png" >/dev/null
sips -z 64 64 "$SRC_ICON" --out "$TAURI_ICONS/64x64.png" >/dev/null
sips -z 128 128 "$SRC_ICON" --out "$TAURI_ICONS/128x128.png" >/dev/null
sips -z 256 256 "$SRC_ICON" --out "$TAURI_ICONS/128x128@2x.png" >/dev/null
cp "$ROOT/static/icons/icon-512.png" "$TAURI_ICONS/icon.png"
cp "$ROOT/static/icons/tray-template.png" "$TAURI_ICONS/tray-icon.png"
ICONSET="$OUT_DIR/AppIcon.iconset"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
sips -z 16 16 "$SRC_ICON" --out "$ICONSET/icon_16x16.png" >/dev/null
sips -z 32 32 "$SRC_ICON" --out "$ICONSET/icon_16x16@2x.png" >/dev/null
sips -z 32 32 "$SRC_ICON" --out "$ICONSET/icon_32x32.png" >/dev/null
sips -z 64 64 "$SRC_ICON" --out "$ICONSET/icon_32x32@2x.png" >/dev/null
sips -z 128 128 "$SRC_ICON" --out "$ICONSET/icon_128x128.png" >/dev/null
sips -z 256 256 "$SRC_ICON" --out "$ICONSET/icon_128x128@2x.png" >/dev/null
sips -z 256 256 "$SRC_ICON" --out "$ICONSET/icon_256x256.png" >/dev/null
sips -z 512 512 "$SRC_ICON" --out "$ICONSET/icon_256x256@2x.png" >/dev/null
sips -z 512 512 "$SRC_ICON" --out "$ICONSET/icon_512x512.png" >/dev/null
cp "$SRC_ICON" "$ICONSET/icon_512x512@2x.png"
iconutil -c icns "$ICONSET" -o "$TAURI_ICONS/icon.icns"
rm -rf "$ICONSET"
npm run build >/dev/null

echo "[2/5] Building Tauri desktop app (release, $RUST_TARGET)..."
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --bin "$APP_NAME" --target "$RUST_TARGET"
APP_BIN="$ROOT/src-tauri/target/$RUST_TARGET/release/$APP_NAME"
if [[ ! -x "$APP_BIN" ]]; then
  echo "Desktop binary not found at $APP_BIN" >&2
  exit 1
fi
install -m 0755 "$APP_BIN" "$APP/Contents/MacOS/$APP_NAME"

echo "[3/5] Writing Info.plist + resources..."
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.zoombili.fastcoding</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSMultipleInstancesProhibited</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoadsInWebContent</key>
    <true/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>FastCoding ${VERSION} · based on OpenCovibe (Apache-2.0)</string>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
PLIST
cp "$ROOT/src-tauri/icons/icon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$APP/Contents/Resources/"
printf 'APPL????' > "$APP/Contents/PkgInfo"

echo "[4/5] Signing (ad-hoc)..."
codesign --force --deep --sign - --timestamp=none "$APP" >/dev/null
codesign --verify --deep --strict "$APP"

echo "[5/5] Creating DMG..."
ln -sfn /Applications "$STAGING/Applications"
cat > "$STAGING/使用说明.txt" <<'TXT'
FastCoding (OpenCovibe 二次开发版) — macOS 桌面版使用说明
==========================================================

安装
1. 将 FastCoding.app 拖入右侧 Applications 文件夹。
2. 首次打开若提示“无法验证开发者”（本构建为本地 ad-hoc 签名，未经过 Apple 公证）：
   - 在“应用程序”中右键点击 FastCoding → 选择“打开” → 再次点击“打开”；或执行：
     xattr -dr com.apple.quarantine /Applications/FastCoding.app

桌面版特性
- 原生桌面窗口（Tauri / WKWebView），不依赖浏览器标签页；窗口内直接使用完整功能。
- 菜单栏应用菜单 / 编辑 / 视图 / 窗口菜单；视图菜单支持刷新和在浏览器中打开。
- 菜单栏右上角终端图标（系统托盘）：显示窗口、退出 FastCoding。
- 内置服务仅监听 127.0.0.1；默认端口 9476，被占用时自动顺延到 9477–9495。
- 关闭主窗口或按 Cmd+Q 会退出应用并停止本地服务。

数据与配置
- 数据、会话与配置保存在 ~/.opencovibe（与 OpenCovibe / Web 版共用）。
- 桌面访问令牌：~/.opencovibe/desktop-token（权限 600，首次启动自动生成）。
- 需要本机已安装并登录 Claude Code 或 Codex CLI（应用会从登录 Shell 的 PATH 中自动查找）。

说明
- 本应用基于 AnyiWang/OpenCovibe 与 ZoomBili/OpenCovibe-web 二次开发，遵循 Apache-2.0 许可证。
- 源码与更新：https://github.com/ZoomBili/fastcoding
TXT

hdiutil create -volname "$APP_NAME" -srcfolder "$STAGING" -ov -format UDZO "$DMG_PATH" >/dev/null
(
  cd "$OUT_DIR"
  shasum -a 256 "$DMG_NAME" > "$DMG_NAME.sha256"
)

echo
echo "Built: $DMG_PATH"
echo "SHA256: $(cat "$DMG_PATH.sha256")"
