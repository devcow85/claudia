# Claudia

**English** · [한국어](README.ko.md)

A very light, VS Code-like editor for macOS, made for working on servers over SSH —
file explorer, editor, terminal, Git, port forwarding and a Claude Code chat panel in one small app.
Nothing is installed on the server.

> Claudia is an independent, unofficial project. It is not made by, affiliated with or endorsed by Anthropic.
> "Claude" and "Claude Code" are trademarks of Anthropic.

## Features

- **SSH first** — reads `~/.ssh/config` (Include, ProxyJump, LocalForward, IdentityAgent …), keys, agent, passwords
  and jump-host passwords, known_hosts checks, keep-alive and auto reconnect.
- **Explorer & editor** — remote files over SFTP, CodeMirror 6 editor with search and quick open,
  image and PDF preview, optional file/folder sizes, a disk / memory / load summary of the server.
- **Claude Code chat panel** — a graphical panel like the VS Code extension, running the server's own `claude`:
  - streaming answers with Markdown, collapsible tool calls, inline diffs of edits;
  - permission cards (*Yes* / *Yes, edit automatically* / *No, tell Claude what to do instead*),
    questions from Claude and plan approval;
  - modes: *Ask before edits*, *Edit automatically*, *Plan mode*, *Bypass permissions* (⇧Tab to switch);
  - `@` file mentions (or drag a file from the explorer), `/` commands, pasted images, model picker, Esc to stop;
  - resume any earlier conversation with its history.
  
  Prefer the CLI? Switch a server to *Terminal (Claude Code CLI)* in its settings, or use the split menu.
- **Terminal** — xterm.js terminals split in any direction (drag panes around), Claude Code on connect
  (new / continue / resume a conversation) and Remote Control.
- **Git** — changes, side-by-side diffs, stage / unstage / discard, commit, pull / push / fetch, branches.
- **Ports** — VS Code-style Ports view: forwarded ports, detected server ports, labels, auto-start.

Apple Silicon, macOS 11 or later. The chat panel needs [Claude Code](https://code.claude.com) installed and
signed in **on the server**.

## Install

```bash
brew trust --cask devcow85/tap/claudia
brew install --cask devcow85/tap/claudia
```

Update with `brew upgrade --cask claudia`.

> Claudia is not notarized by Apple yet, so macOS blocks the first launch.
> Open **System Settings → Privacy & Security** and click **Open Anyway** once.

Or download the zip from [Releases](https://github.com/devcow85/claudia/releases), unzip it and move
`Claudia.app` to Applications.

## How the chat panel works

Claudia runs `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`
on the server through SSH (in the conversation's folder) and draws the messages it streams.
Permission requests come back as control messages and are answered from the cards in the panel.
Your login, settings, `CLAUDE.md`, MCP servers and hooks on the server are used as they are.

## Build from source

Needs macOS on Apple Silicon, Go 1.25+ and Node 20+.

```bash
./scripts/build-mac.sh 0.9.3      # -> dist/Claudia-0.9.3-mac.zip
```

| Folder | Contents |
|---|---|
| `backend/` | Go: SSH, SFTP, PTY, Git, chat relay, local web server, native window via purego |
| `frontend/` | Vite + CodeMirror 6 + xterm.js (built into `backend/dist` and embedded in the binary) |
| `macos/` | app bundle files |
| `tests/` | Playwright end-to-end tests (`reset.sh` prepares a local SSH test server) |

## Releasing

Put the new version in `VERSION` and push to main. GitHub Actions builds the app on an Apple Silicon runner,
publishes the release and updates `Casks/claudia.rb` (and the tap, when the `TAP_TOKEN` secret is set).

## License

[MIT](LICENSE) © 2026 devcow85

Third-party: Codicons © Microsoft (CC BY 4.0) · CodeMirror (MIT) · xterm.js (MIT) · marked (MIT) ·
DOMPurify (Apache-2.0 / MPL-2.0) · golang.org/x/crypto, pkg/sftp, gorilla/websocket (BSD) · purego (Apache-2.0)
