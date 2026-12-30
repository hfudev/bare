cask "bare" do
  version "0.4.0"
  sha256 "b28b926396a82d14a5cf5136a8feb08c514ec2db30c4df2a22507f91c46e55d7"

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
