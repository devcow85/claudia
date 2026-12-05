package main

// Lists Claude Code conversations stored on the server in ~/.claude/projects/*/*.jsonl

import (
	"bytes"
	"encoding/json"
	"io"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

type claudeSession struct {
	ID          string `json:"id"`
	Cwd         string `json:"cwd"`
	Title       string `json:"title"`
	FirstPrompt string `json:"firstPrompt"`
	Mtime       int64  `json:"mtime"`
	Size        int64  `json:"size"`
	Branch      string `json:"branch,omitempty"`
}

type jsonlLine struct {
	Type        string          `json:"type"`
	Cwd         string          `json:"cwd"`
	IsMeta      bool            `json:"isMeta"`
	IsSidechain bool            `json:"isSidechain"`
	GitBranch   string          `json:"gitBranch"`
	Summary     string          `json:"summary"`
	CustomTitle string          `json:"customTitle"`
	Message     json.RawMessage `json:"message"`
}

func promptText(raw json.RawMessage) string {
	var m struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &m) != nil || len(m.Content) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(m.Content, &s) != nil {
		var parts []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if json.Unmarshal(m.Content, &parts) != nil {
			return ""
		}
		for _, p := range parts {
			if p.Type == "text" && p.Text != "" {
				s = p.Text
				break
			}
		}
	}
	s = strings.TrimSpace(s)
	if s == "" || strings.HasPrefix(s, "<") || strings.HasPrefix(s, "Caveat:") || strings.HasPrefix(s, "[Request interrupted") {
		return ""
	}
	if r := []rune(s); len(r) > 200 {
		s = string(r[:200]) + "…"
	}
	return strings.Join(strings.Fields(s), " ")
}

func scanLines(data []byte, sess *claudeSession, firstOnly bool) {
	for _, ln := range bytes.Split(data, []byte("\n")) {
		ln = bytes.TrimSpace(ln)
		if len(ln) == 0 || ln[0] != '{' {
			continue
		}
		var l jsonlLine
		if json.Unmarshal(ln, &l) != nil {
			continue // partial line at a chunk edge
		}
		switch l.Type {
		case "custom-title":
			if l.CustomTitle != "" {
				sess.Title = l.CustomTitle
			}
		case "summary":
			if l.Summary != "" && (sess.Title == "" || !firstOnly) {
				sess.Title = l.Summary
			}
		case "user":
			if sess.Cwd == "" && l.Cwd != "" {
				sess.Cwd = l.Cwd
			}
			if l.GitBranch != "" {
				sess.Branch = l.GitBranch
			}
			if firstOnly && sess.FirstPrompt == "" && !l.IsMeta && !l.IsSidechain {
				sess.FirstPrompt = promptText(l.Message)
			}
		}
	}
}

func opClaudeSessions(c *Conn) (any, error) {
	base := path.Join(c.Home, ".claude", "projects")
	dirs, err := c.sftp.ReadDir(base)
	if err != nil {
		return map[string]any{"sessions": []claudeSession{}, "missing": true}, nil
	}
	type cand struct {
		p     string
		mtime time.Time
		size  int64
	}
	var cands []cand
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		files, err := c.sftp.ReadDir(path.Join(base, d.Name()))
		if err != nil {
			continue
		}
		for _, f := range files {
			n := f.Name()
			if f.IsDir() || !strings.HasSuffix(n, ".jsonl") || strings.HasPrefix(n, "agent-") || f.Size() == 0 {
				continue
			}
			cands = append(cands, cand{path.Join(base, d.Name(), n), f.ModTime(), f.Size()})
		}
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].mtime.After(cands[j].mtime) })
	if len(cands) > 80 {
		cands = cands[:80]
	}
	out := make([]claudeSession, len(cands))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i, cd := range cands {
		wg.Add(1)
		go func(i int, cd cand) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			s := claudeSession{ID: strings.TrimSuffix(path.Base(cd.p), ".jsonl"), Mtime: cd.mtime.Unix(), Size: cd.size}
			f, err := c.sftp.Open(cd.p)
			if err == nil {
				head := make([]byte, 256*1024)
				n, _ := io.ReadFull(f, head)
				scanLines(head[:n], &s, true)
				if cd.size > int64(n) {
					tailLen := int64(128 * 1024)
					off := cd.size - tailLen
					if off < int64(n) {
						off = int64(n)
					}
					tail := make([]byte, cd.size-off)
					if m, _ := f.ReadAt(tail, off); m > 0 {
						scanLines(tail[:m], &s, false)
					}
				}
				f.Close()
			}
			out[i] = s
		}(i, cd)
	}
	wg.Wait()
	res := make([]claudeSession, 0, len(out))
	for _, s := range out {
		if s.Cwd != "" && (s.FirstPrompt != "" || s.Title != "") {
			res = append(res, s)
		}
	}
	return map[string]any{"sessions": res}, nil
}

type claudeFile struct {
	Path   string `json:"path"`
	Label  string `json:"label"`
	Scope  string `json:"scope"` // project | user
	Kind   string `json:"kind"`  // memory | settings | mcp | command | agent | skill
	Exists bool   `json:"exists"`
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime,omitempty"`
	Auto   bool   `json:"auto,omitempty"` // Claude's own auto-memory
}

// opClaudeFiles lists Claude Code memory/settings files that apply to `root`.
func opClaudeFiles(c *Conn, root string) (any, error) {
	var out []claudeFile
	add := func(p, label, scope, kind string, always bool) {
		st, err := c.sftp.Stat(p)
		if err == nil && !st.IsDir() {
			out = append(out, claudeFile{Path: p, Label: label, Scope: scope, Kind: kind, Exists: true, Size: st.Size(), Mtime: st.ModTime().Unix()})
		} else if always {
			out = append(out, claudeFile{Path: p, Label: label, Scope: scope, Kind: kind})
		}
	}
	var listDir func(dir, scope, kind, prefix string, depth int)
	listDir = func(dir, scope, kind, prefix string, depth int) {
		items, err := c.sftp.ReadDir(dir)
		if err != nil {
			return
		}
		for _, it := range items {
			n := it.Name()
			if kind == "skill" {
				if it.IsDir() {
					add(path.Join(dir, n, "SKILL.md"), prefix+n, scope, kind, false)
				}
				continue
			}
			if it.IsDir() && depth > 0 && !strings.HasPrefix(n, ".") {
				listDir(path.Join(dir, n), scope, kind, prefix+n+"/", depth-1)
				continue
			}
			if !it.IsDir() && strings.HasSuffix(n, ".md") {
				out = append(out, claudeFile{Path: path.Join(dir, n), Label: prefix + strings.TrimSuffix(n, ".md"), Scope: scope, Kind: kind,
					Exists: true, Size: it.Size(), Mtime: it.ModTime().Unix(), Auto: strings.Contains(dir, "/memory")})
			}
		}
	}
	// project: CLAUDE.md in root and its parents (Claude Code reads them all), local memory, settings, mcp
	add(path.Join(root, "CLAUDE.md"), "CLAUDE.md", "project", "memory", true)
	if path.Clean(root) != path.Clean(c.Home) {
		add(path.Join(root, ".claude", "CLAUDE.md"), ".claude/CLAUDE.md", "project", "memory", false)
	}
	add(path.Join(root, "CLAUDE.local.md"), "CLAUDE.local.md", "project", "memory", false)
	for p := path.Dir(root); p != "/" && p != "." && strings.HasPrefix(root, p); p = path.Dir(p) {
		if p == c.Home {
			break
		}
		add(path.Join(p, "CLAUDE.md"), strings.TrimPrefix(path.Join(p, "CLAUDE.md"), c.Home+"/"), "project", "memory", false)
	}
	add(path.Join(root, ".mcp.json"), ".mcp.json", "project", "mcp", false)
	if path.Clean(root) != path.Clean(c.Home) { // in the home folder .claude/ *is* the user config
		add(path.Join(root, ".claude", "settings.json"), ".claude/settings.json", "project", "settings", true)
		add(path.Join(root, ".claude", "settings.local.json"), ".claude/settings.local.json", "project", "settings", false)
		listDir(path.Join(root, ".claude", "commands"), "project", "command", "/", 1)
		listDir(path.Join(root, ".claude", "agents"), "project", "agent", "", 0)
		listDir(path.Join(root, ".claude", "skills"), "project", "skill", "", 0)
	}
	// user (~/.claude)
	uh := path.Join(c.Home, ".claude")
	add(path.Join(uh, "CLAUDE.md"), "~/.claude/CLAUDE.md", "user", "memory", true)
	add(path.Join(uh, "settings.json"), "~/.claude/settings.json", "user", "settings", true)
	listDir(path.Join(uh, "commands"), "user", "command", "/", 1)
	listDir(path.Join(uh, "agents"), "user", "agent", "", 0)
	listDir(path.Join(uh, "skills"), "user", "skill", "", 0)
	add(path.Join(c.Home, ".claude.json"), "~/.claude.json", "user", "settings", false)
	// auto memory Claude keeps for this project (~/.claude/projects/<path>/memory/*.md)
	enc := strings.NewReplacer("/", "-", ".", "-").Replace(path.Clean(root))
	listDir(path.Join(uh, "projects", enc, "memory"), "project", "memory", "", 2)
	// server-wide managed policy (set by an administrator)
	add("/etc/claude-code/managed-settings.json", "/etc/claude-code/managed-settings.json", "system", "settings", false)
	add("/etc/claude-code/CLAUDE.md", "/etc/claude-code/CLAUDE.md", "system", "memory", false)
	add("/etc/claude-code/managed-mcp.json", "/etc/claude-code/managed-mcp.json", "system", "mcp", false)
	if out == nil {
		out = []claudeFile{}
	}
	return map[string]any{"files": out}, nil
}
