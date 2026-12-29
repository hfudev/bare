#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Building release bare-server and bare CLI..."
cargo build --release -p bare-server -p bare-cli

echo "==> Building Bare.app via Tauri..."
pnpm exec tauri build --bundles app

APP_DIR="$ROOT_DIR/target/release/bundle/macos/Bare.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"

echo "==> Embedding bare-server and bare CLI into Bare.app..."
cp "$ROOT_DIR/target/release/bare-server" "$MACOS_DIR/bare-server"
cp "$ROOT_DIR/target/release/bare" "$MACOS_DIR/bare"
chmod +x "$MACOS_DIR/bare-server" "$MACOS_DIR/bare"

echo "==> Validating bundle metadata..."
plutil -lint "$APP_DIR/Contents/Info.plist"
test -x "$MACOS_DIR/bare-desktop"
test -x "$MACOS_DIR/bare-server"
test -x "$MACOS_DIR/bare"
test -f "$APP_DIR/Contents/Resources/icon.icns"

echo "==> Bundle ready: $APP_DIR"
