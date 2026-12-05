# Claudia

A very light, VS Code-like editor for macOS, made for working on servers over SSH — with a file explorer,
editor, terminal, Git, port forwarding and Claude Code built in.

- **SSH first**: reads `~/.ssh/config` (ProxyJump, LocalForward, IdentityAgent …), passwords and jump-host passwords, known_hosts checks
- **Explorer & editor**: remote files over SFTP, CodeMirror 6 editor, image and PDF preview, folder sizes and a disk/memory summary
- **Terminal & Claude Code**: split panes in any direction, start Claude on connect (new / continue / resume a conversation), Remote Control
- **Git**: changes, side-by-side diffs, stage / commit / pull / push, branches
- **Ports**: VS Code-style Ports view with detected server ports

Apple Silicon, macOS 11 or later.

## Install

```bash
brew trust --cask devcow85/tap/claudia
brew install --cask devcow85/tap/claudia
```

Update with `brew upgrade --cask claudia`.

> Claudia is not notarized by Apple yet, so macOS blocks the first launch.
> Open **System Settings → Privacy & Security** and click **Open Anyway** once.

Or download the zip from [Releases](https://github.com/devcow85/claudia/releases), unzip it and move `Claudia.app` to Applications.

## Build from source

Needs macOS on Apple Silicon, Go 1.25+ and Node 20+.

```bash
./scripts/build-mac.sh 0.9.2      # -> dist/Claudia-0.9.2-mac.zip
```

Layout: `backend/` Go (SSH, SFTP, PTY, local web server, native window via purego) · `frontend/` Vite + CodeMirror 6 + xterm.js
(built into `backend/dist` and embedded in the binary) · `macos/` app bundle files · `tests/` Playwright end-to-end tests.

## Releasing

Put the new version in `VERSION` (e.g. `0.9.3`) and push to main — or push a tag `v0.9.3`. GitHub Actions builds the app, publishes the release and updates
`Casks/claudia.rb` (and the tap, when the `TAP_TOKEN` secret is set).

## Credits

Codicons © Microsoft (CC BY 4.0) · CodeMirror (MIT) · xterm.js (MIT) · golang.org/x/crypto, pkg/sftp (BSD) · purego (Apache-2.0) · gorilla/websocket (BSD)
