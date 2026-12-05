package main

// Ports listening on the server, for VS Code-style port detection.

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type srvPort struct {
	Port    int    `json:"port"`
	Host    string `json:"host"`
	Process string `json:"process,omitempty"`
	PID     int    `json:"pid,omitempty"`
}

var ssProc = regexp.MustCompile(`\(\("([^"]+)",pid=(\d+)`)

func opListening(c *Conn) (any, error) {
	script := `if command -v ss >/dev/null 2>&1; then echo @ss; ss -ltnpH 2>/dev/null || ss -ltnp 2>/dev/null
elif command -v lsof >/dev/null 2>&1; then echo @lsof; lsof -nP -iTCP -sTCP:LISTEN -Fcpn 2>/dev/null
elif command -v netstat >/dev/null 2>&1; then echo @netstat; netstat -ltnp 2>/dev/null || netstat -an -p tcp 2>/dev/null; fi`
	out, _, err := runShell(c, script, 8*time.Second, 1<<20)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(out, "\n")
	mode := ""
	if len(lines) > 0 {
		mode = strings.TrimSpace(lines[0])
	}
	seen := map[int]*srvPort{}
	add := func(addr, proc string, pid int) {
		i := strings.LastIndex(addr, ":")
		if i < 0 {
			i = strings.LastIndex(addr, ".") // BSD netstat: 127.0.0.1.8080
		}
		if i < 0 {
			return
		}
		port, err := strconv.Atoi(addr[i+1:])
		if err != nil || port <= 0 {
			return
		}
		host := strings.Trim(addr[:i], "[]")
		if p, ok := seen[port]; ok {
			if p.Process == "" && proc != "" {
				p.Process, p.PID = proc, pid
			}
			return
		}
		seen[port] = &srvPort{Port: port, Host: host, Process: proc, PID: pid}
	}
	switch mode {
	case "@ss":
		for _, ln := range lines[1:] {
			f := strings.Fields(ln)
			if len(f) < 4 || f[0] == "State" {
				continue
			}
			proc, pid := "", 0
			if m := ssProc.FindStringSubmatch(ln); m != nil {
				proc = m[1]
				pid, _ = strconv.Atoi(m[2])
			}
			add(f[3], proc, pid)
		}
	case "@lsof":
		proc, pid := "", 0
		for _, ln := range lines[1:] {
			if ln == "" {
				continue
			}
			switch ln[0] {
			case 'p':
				pid, _ = strconv.Atoi(ln[1:])
			case 'c':
				proc = ln[1:]
			case 'n':
				add(ln[1:], proc, pid)
			}
		}
	case "@netstat":
		for _, ln := range lines[1:] {
			f := strings.Fields(ln)
			if len(f) < 4 || !strings.HasPrefix(f[0], "tcp") || !strings.Contains(ln, "LISTEN") {
				continue
			}
			proc, pid := "", 0
			if last := f[len(f)-1]; strings.Contains(last, "/") {
				pp := strings.SplitN(last, "/", 2)
				pid, _ = strconv.Atoi(pp[0])
				proc = pp[1]
			}
			add(f[3], proc, pid)
		}
	}
	ports := make([]srvPort, 0, len(seen))
	for _, p := range seen {
		if p.Port == 22 { // the SSH server itself
			continue
		}
		ports = append(ports, *p)
	}
	sort.Slice(ports, func(i, j int) bool { return ports[i].Port < ports[j].Port })
	return map[string]any{"ports": ports, "tool": strings.TrimPrefix(mode, "@")}, nil
}
