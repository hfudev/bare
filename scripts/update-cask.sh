#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CASK_PATH="$ROOT_DIR/Casks/bare.rb"

usage() {
  echo "Usage:" >&2
  echo "  $0 <version> <arm64_sha256>" >&2
  echo "  $0 <version> no_check" >&2
  exit 1
}

if [[ $# -ne 2 ]]; then
  usage
fi

VERSION="${1#v}"
if [[ -z "$VERSION" ]]; then
  usage
fi

if [[ "$2" == "no_check" ]]; then
  SHA_LINE="  sha256 :no_check"
else
  SHA_LINE="  sha256 \"$2\""
fi

mkdir -p "$(dirname "$CASK_PATH")"
cat > "$CASK_PATH" <<EOF
cask "bare" do
  version "${VERSION}"
${SHA_LINE}

  url "https://github.com/hfudev/bare/releases/download/v#{version}/Bare-macos-arm64.dmg"
  name "Bare"
  desc "Minimalist, macOS-first code editor with persistent daemon terminals"
  homepage "https://github.com/hfudev/bare"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: :ventura
  depends_on arch: :arm64

  app "Bare.app"
  binary "#{appdir}/Bare.app/Contents/MacOS/bare"

  postflight_steps do
    run "/usr/bin/xattr",
        args:         ["-dr", "com.apple.quarantine", "{{appdir}}/Bare.app"],
        must_succeed: false
  end

  zap trash: [
    "~/Library/Application Support/dev.bare.editor",
    "~/Library/Caches/dev.bare.editor",
    "~/Library/Preferences/dev.bare.editor.plist",
    "~/Library/Saved Application State/dev.bare.editor.savedState",
    "~/Library/WebKit/dev.bare.editor",
  ]
end
EOF

if command -v ruby >/dev/null 2>&1; then
  ruby -c "$CASK_PATH" >/dev/null
fi

echo "Updated ${CASK_PATH} for v${VERSION}"
