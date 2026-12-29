#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TARGET="${TARGET:-}"
TARGET_ARGS=()
if [[ -n "$TARGET" ]]; then
  TARGET_ARGS=(--target "$TARGET")
  RELEASE_DIR="$ROOT_DIR/target/$TARGET/release"
  case "$TARGET" in
    aarch64-apple-darwin) ARCH_LABEL="arm64" ;;
    x86_64-apple-darwin) ARCH_LABEL="x64" ;;
    *) ARCH_LABEL="$TARGET" ;;
  esac
else
  RELEASE_DIR="$ROOT_DIR/target/release"
  HOST_ARCH="$(uname -m)"
  case "$HOST_ARCH" in
    arm64) ARCH_LABEL="arm64" ;;
    x86_64) ARCH_LABEL="x64" ;;
    *) ARCH_LABEL="$HOST_ARCH" ;;
  esac
fi

echo "==> Building release bare-server and bare CLI (${ARCH_LABEL})..."
cargo build --release -p bare-server -p bare-cli "${TARGET_ARGS[@]}"

echo "==> Building Bare.app via Tauri (${ARCH_LABEL})..."
pnpm exec tauri build --bundles app "${TARGET_ARGS[@]}"

APP_PARENT="$RELEASE_DIR/bundle/macos"
APP_DIR="$APP_PARENT/Bare.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"

echo "==> Embedding bare-server and bare CLI into Bare.app..."
cp "$RELEASE_DIR/bare-server" "$MACOS_DIR/bare-server"
cp "$RELEASE_DIR/bare" "$MACOS_DIR/bare"
chmod +x "$MACOS_DIR/bare-server" "$MACOS_DIR/bare"

echo "==> Re-signing Bare.app ad-hoc and validating..."
codesign --force --deep --sign - "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR"
plutil -lint "$APP_DIR/Contents/Info.plist"
test -x "$MACOS_DIR/bare-desktop"
test -x "$MACOS_DIR/bare-server"
test -x "$MACOS_DIR/bare"
test -f "$APP_DIR/Contents/Resources/icon.icns"

DIST_DIR="$ROOT_DIR/target/dist"
mkdir -p "$DIST_DIR"

TAR_PATH="$DIST_DIR/Bare-macos-${ARCH_LABEL}.tar.gz"
DMG_PATH="$DIST_DIR/Bare-macos-${ARCH_LABEL}.dmg"

echo "==> Packaging ${TAR_PATH}..."
rm -f "$TAR_PATH"
tar -czf "$TAR_PATH" -C "$APP_PARENT" Bare.app

echo "==> Packaging ${DMG_PATH}..."
DMG_STAGE="$(mktemp -d)"
trap 'rm -rf "$DMG_STAGE"' EXIT
cp -R "$APP_DIR" "$DMG_STAGE/Bare.app"
ln -s /Applications "$DMG_STAGE/Applications"
rm -f "$DMG_PATH"
hdiutil create -volname "Bare" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_PATH" >/dev/null

echo "==> Artifacts ready:"
ls -lh "$TAR_PATH" "$DMG_PATH"
