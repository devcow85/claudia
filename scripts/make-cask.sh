#!/bin/bash
# Writes the Homebrew cask for a release:  ./scripts/make-cask.sh <version> <sha256> > Casks/claudia.rb
set -euo pipefail
VER="${1:?version}"; SHA="${2:?sha256}"
cat <<CASK
cask "claudia" do
  version "$VER"
  sha256 "$SHA"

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
CASK
