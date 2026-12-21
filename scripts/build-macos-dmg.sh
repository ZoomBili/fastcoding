#!/usr/bin/env bash
#
# Build a self-contained macOS .app + DMG for FastCoding.
#
# The app bundles the release opencovibe-server binary and a native Swift
# menu-bar launcher. Works on Intel x86_64 (requested target); on Apple Silicon
# it builds the matching arm64 bundle instead.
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
    SWIFT_TARGET="x86_64-apple-macos12.0"
    ;;
  arm64)
    RUST_TARGET="aarch64-apple-darwin"
    MAC_ARCH="arm64"
    SWIFT_TARGET="arm64-apple-macos12.0"
    ;;
  *)
    echo "Unsupported macOS architecture: $HOST_ARCH" >&2
    exit 1
    ;;
esac

for tool in npm node cargo swiftc hdiutil iconutil sips codesign; do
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

echo "[1/7] Building frontend + icons..."
node scripts/generate-pwa-icons.mjs >/dev/null
npm run build >/dev/null

echo "[2/7] Building Rust server (release, $RUST_TARGET)..."
cargo build --release --locked --manifest-path src-tauri/Cargo.toml --target "$RUST_TARGET"
SERVER_BIN="$ROOT/src-tauri/target/$RUST_TARGET/release/opencovibe-server"
if [[ ! -x "$SERVER_BIN" ]]; then
  echo "Server binary not found at $SERVER_BIN" >&2
  exit 1
fi
install -m 0755 "$SERVER_BIN" "$APP/Contents/MacOS/opencovibe-server"

echo "[3/7] Compiling menu-bar launcher..."
swiftc -O -swift-version 5 -target "$SWIFT_TARGET" \
  -framework AppKit -framework Security \
  -o "$APP/Contents/MacOS/$APP_NAME" "$ROOT/scripts/macos/FastCoding.swift"
chmod +x "$APP/Contents/MacOS/$APP_NAME"

echo "[4/7] Writing Info.plist..."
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
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>FastCoding ${VERSION} · based on OpenCovibe (Apache-2.0)</string>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
PLIST

echo "[5/7] Building app icon..."
ICONSET="$OUT_DIR/AppIcon.iconset"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
SRC_ICON="$ROOT/static/icons/icon-1024.png"
resize_icon() {
  sips -z "$1" "$1" "$SRC_ICON" --out "$ICONSET/$2" >/dev/null
}
resize_icon 16 icon_16x16.png
resize_icon 32 icon_16x16@2x.png
resize_icon 32 icon_32x32.png
resize_icon 64 icon_32x32@2x.png
resize_icon 128 icon_128x128.png
resize_icon 256 icon_128x128@2x.png
resize_icon 256 icon_256x256.png
resize_icon 512 icon_256x256@2x.png
resize_icon 512 icon_512x512.png
cp "$SRC_ICON" "$ICONSET/icon_512x512@2x.png"
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$ICONSET"
cp "$ROOT/LICENSE" "$ROOT/NOTICE" "$APP/Contents/Resources/"

echo "[6/7] Signing (ad-hoc)..."
codesign --force --deep --sign - --timestamp=none "$APP" >/dev/null
codesign --verify --deep --strict "$APP"

echo "[7/7] Creating DMG..."
ln -sfn /Applications "$STAGING/Applications"
cat > "$STAGING/使用说明.txt" <<'TXT'
FastCoding (OpenCovibe 二次开发版) — macOS 使用说明
====================================================

安装
1. 将 FastCoding.app 拖入右侧 Applications 文件夹。
2. 首次打开若提示“无法验证开发者”（本构建为本地 ad-hoc 签名，未经过 Apple 公证）：
   - 在“应用程序”中右键点击 FastCoding → 选择“打开” → 再次点击“打开”；或执行：
     xattr -dr com.apple.quarantine /Applications/FastCoding.app

使用
- 启动后应用驻留在菜单栏（终端图标），并自动在默认浏览器打开已登录页面。
- 点击菜单栏图标可：重新打开浏览器、复制登录链接、打开数据目录 / 运行日志、退出应用。
- 本地服务仅监听 127.0.0.1；默认端口 9476，被占用时自动顺延到 9477–9495。
- 数据、会话与配置保存在 ~/.opencovibe；访问令牌保存在 ~/.opencovibe/macos-gui-token（权限 600）。
- 运行日志：~/.opencovibe/macos-gui.log
- 需要本机已安装并登录 Claude Code 或 Codex CLI（应用会从登录 Shell 的 PATH 中自动查找）。
- 退出应用会自动停止本地服务；直接关闭浏览器标签页不会停止服务。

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
