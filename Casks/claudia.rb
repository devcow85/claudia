cask "claudia" do
  version "0.9.3"
  sha256 "d9d336a45bfb3c05c3defc862fdd909f5ea45676f3737f2d799533754e7bcb96"

  url "https://github.com/devcow85/claudia/releases/download/v#{version}/Claudia-#{version}-mac.zip"
  name "Claudia"
  desc "Lightweight SSH editor with terminal, Git and a Claude Code chat panel"
  homepage "https://github.com/devcow85/claudia"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :big_sur"

  app "Claudia.app"

  zap trash: [
    "~/Library/Application Support/Skyfold",
    "~/Library/Caches/app.skyfold.editor",
    "~/Library/HTTPStorages/app.skyfold.editor",
    "~/Library/Preferences/app.skyfold.editor.plist",
    "~/Library/Saved Application State/app.skyfold.editor.savedState",
    "~/Library/WebKit/app.skyfold.editor",
  ]

  caveats <<~EOS
    Claudia is not notarized by Apple yet. The first time you open it, macOS will block it:
      System Settings > Privacy & Security > "Open Anyway"
  EOS
end
