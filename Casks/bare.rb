cask "bare" do
  arch arm: "arm64", intel: "x64"

  version "0.1.0"
  sha256 :no_check

  url "https://github.com/hfudev/bare/releases/download/v#{version}/Bare-macos-#{arch}.dmg"
  name "Bare"
  desc "Minimalist, macOS-first code editor with persistent daemon terminals"
  homepage "https://github.com/hfudev/bare"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: :ventura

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
