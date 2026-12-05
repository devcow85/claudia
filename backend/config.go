package main

// Minimal OpenSSH client config (~/.ssh/config) reader.
// Supports: Host (wildcards, negation), Include (globs), HostName, User, Port,
// IdentityFile, IdentitiesOnly, ProxyJump. Match blocks are ignored.

import (
	"bufio"
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

type cfgBlock struct {
	patterns []string
	isMatch  bool
	opts     [][2]string
}

type hostCfg struct {
	Alias          string   `json:"alias"`
	HostName       string   `json:"hostname"`
	User           string   `json:"user"`
	Port           int      `json:"port"`
	IdentityFiles  []string `json:"-"`
	IdentitiesOnly bool     `json:"-"`
	ProxyJump      string   `json:"proxyJump,omitempty"`
	IdentityAgent  string   `json:"-"`
	LocalForwards  []string `json:"localForwards,omitempty"`
}

func homeDir() string {
	if h, err := os.UserHomeDir(); err == nil {
		return h
	}
	return "/"
}

func localUser() string {
	if u, err := user.Current(); err == nil {
		return u.Username
	}
	return os.Getenv("USER")
}

func expandTilde(p string) string {
	if p == "~" {
		return homeDir()
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(homeDir(), p[2:])
	}
	return p
}

func splitKV(line string) (string, string) {
	line = strings.TrimSpace(line)
	i := strings.IndexAny(line, " \t=")
	if i < 0 {
		return strings.ToLower(line), ""
	}
	key := strings.ToLower(line[:i])
	rest := strings.TrimLeft(line[i:], " \t")
	rest = strings.TrimPrefix(rest, "=")
	rest = strings.TrimSpace(rest)
	return key, rest
}

func splitArgs(s string) []string {
	var out []string
	var cur strings.Builder
	inQ := false
	has := false
	for _, r := range s {
		switch {
		case r == '"':
			inQ = !inQ
			has = true
		case (r == ' ' || r == '\t') && !inQ:
			if has {
				out = append(out, cur.String())
				cur.Reset()
				has = false
			}
		default:
			cur.WriteRune(r)
			has = true
		}
	}
	if has {
		out = append(out, cur.String())
	}
	return out
}

func unquote(s string) string {
	a := splitArgs(s)
	if len(a) == 0 {
		return ""
	}
	return strings.Join(a, " ")
}

func parseConfigFile(path string, inherit []string, depth int, blocks *[]cfgBlock) {
	if depth > 8 {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	cur := &cfgBlock{patterns: inherit}
	*blocks = append(*blocks, *cur)
	idx := len(*blocks) - 1
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v := splitKV(line)
		switch k {
		case "host":
			*blocks = append(*blocks, cfgBlock{patterns: splitArgs(v)})
			idx = len(*blocks) - 1
		case "match":
			*blocks = append(*blocks, cfgBlock{isMatch: true})
			idx = len(*blocks) - 1
		case "include":
			pats := (*blocks)[idx].patterns
			if (*blocks)[idx].isMatch {
				continue
			}
			for _, inc := range splitArgs(v) {
				inc = expandTilde(inc)
				if !filepath.IsAbs(inc) {
					inc = filepath.Join(homeDir(), ".ssh", inc)
				}
				files, _ := filepath.Glob(inc)
				sort.Strings(files)
				for _, fp := range files {
					parseConfigFile(fp, pats, depth+1, blocks)
				}
			}
			// continue the current block after include
			*blocks = append(*blocks, cfgBlock{patterns: pats})
			idx = len(*blocks) - 1
		default:
			(*blocks)[idx].opts = append((*blocks)[idx].opts, [2]string{k, v})
		}
	}
}

func loadSSHConfig() []cfgBlock {
	var blocks []cfgBlock
	parseConfigFile(filepath.Join(homeDir(), ".ssh", "config"), []string{"*"}, 0, &blocks)
	return blocks
}

func globMatch(pat, s string) bool {
	if pat == "" {
		return s == ""
	}
	switch pat[0] {
	case '*':
		for i := 0; i <= len(s); i++ {
			if globMatch(pat[1:], s[i:]) {
				return true
			}
		}
		return false
	case '?':
		return s != "" && globMatch(pat[1:], s[1:])
	default:
		return s != "" && pat[0] == s[0] && globMatch(pat[1:], s[1:])
	}
}

func blockMatches(b cfgBlock, host string) bool {
	if b.isMatch {
		return false
	}
	host = strings.ToLower(host)
	ok := false
	for _, p := range b.patterns {
		for _, pp := range strings.Split(p, ",") {
			pp = strings.ToLower(strings.TrimSpace(pp))
			if pp == "" {
				continue
			}
			if strings.HasPrefix(pp, "!") {
				if globMatch(pp[1:], host) {
					return false
				}
			} else if globMatch(pp, host) {
				ok = true
			}
		}
	}
	return ok
}

// resolveHost applies ssh_config semantics (first value wins) for alias.
func resolveHost(blocks []cfgBlock, alias string) hostCfg {
	h := hostCfg{Alias: alias}
	set := map[string]bool{}
	for _, b := range blocks {
		if !blockMatches(b, alias) {
			continue
		}
		for _, o := range b.opts {
			k, v := o[0], unquote(o[1])
			if k == "localforward" {
				h.LocalForwards = append(h.LocalForwards, v)
				continue
			}
			if k == "identityfile" {
				h.IdentityFiles = append(h.IdentityFiles, v)
				continue
			}
			if set[k] {
				continue
			}
			set[k] = true
			switch k {
			case "hostname":
				h.HostName = v
			case "user":
				h.User = v
			case "port":
				h.Port, _ = strconv.Atoi(v)
			case "identitiesonly":
				h.IdentitiesOnly = strings.EqualFold(v, "yes")
			case "identityagent":
				h.IdentityAgent = v
			case "proxyjump":
				if !strings.EqualFold(v, "none") {
					h.ProxyJump = v
				}
			}
		}
	}
	if h.HostName == "" {
		h.HostName = alias
	} else {
		h.HostName = strings.ReplaceAll(h.HostName, "%h", alias)
	}
	if h.Port == 0 {
		h.Port = 22
	}
	if h.User == "" {
		h.User = localUser()
	}
	for i, f := range h.IdentityFiles {
		f = strings.ReplaceAll(f, "%d", homeDir())
		f = strings.ReplaceAll(f, "%u", localUser())
		f = strings.ReplaceAll(f, "%h", h.HostName)
		f = strings.ReplaceAll(f, "%r", h.User)
		f = strings.ReplaceAll(f, "%%", "%")
		f = expandTilde(f)
		if !filepath.IsAbs(f) {
			f = filepath.Join(homeDir(), f)
		}
		h.IdentityFiles[i] = f
	}
	return h
}

// listHosts returns concrete (non-wildcard) Host aliases from the config.
func listHosts(blocks []cfgBlock) []hostCfg {
	seen := map[string]bool{}
	var out []hostCfg
	for _, b := range blocks {
		if b.isMatch {
			continue
		}
		for _, p := range b.patterns {
			if strings.ContainsAny(p, "*?!,") || seen[p] {
				continue
			}
			seen[p] = true
			out = append(out, resolveHost(blocks, p))
		}
	}
	return out
}

// parseHostSpec splits "user@host:port" (any part optional except host).
func parseHostSpec(s string) (userPart, host string, port int) {
	if i := strings.LastIndex(s, "@"); i >= 0 {
		userPart, s = s[:i], s[i+1:]
	}
	host = s
	if strings.HasPrefix(s, "[") {
		if j := strings.Index(s, "]"); j > 0 {
			host = s[1:j]
			if strings.HasPrefix(s[j+1:], ":") {
				port, _ = strconv.Atoi(s[j+2:])
			}
		}
	} else if strings.Count(s, ":") == 1 {
		i := strings.Index(s, ":")
		host = s[:i]
		port, _ = strconv.Atoi(s[i+1:])
	}
	return
}
