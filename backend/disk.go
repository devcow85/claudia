package main

// Disk usage: per-folder sizes (du) for the file tree and a system summary (df + memory).

import (
	"bytes"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// runShell runs `sh -c script sh args...` on the server. On timeout it returns what was
// printed so far with timedOut=true instead of failing.
func runShell(c *Conn, script string, timeout time.Duration, maxOut int, args ...string) (out string, timedOut bool, err error) {
	s, err := c.client.NewSession()
	if err != nil {
		return "", false, err
	}
	defer s.Close()
	cmd := "sh -c " + shq(script) + " sh"
	for _, a := range args {
		cmd += " " + shq(a)
	}
	var mu sync.Mutex
	var buf bytes.Buffer
	s.Stdout = &lockedWriter{mu: &mu, w: &limitWriter{w: &buf, n: maxOut}}
	done := make(chan error, 1)
	go func() { done <- s.Run(cmd) }()
	select {
	case <-done:
	case <-time.After(timeout):
		s.Signal(ssh.SIGKILL)
		timedOut = true
	}
	mu.Lock()
	defer mu.Unlock()
	return buf.String(), timedOut, nil
}

type lockedWriter struct {
	mu *sync.Mutex
	w  *limitWriter
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// opDirSizes returns the total size (bytes) of each direct subfolder of dir, plus dir itself.
// du prints each subfolder as soon as it is measured, so a timeout still gives partial results.
func opDirSizes(c *Conn, dir string) (any, error) {
	script := `cd "$1" 2>/dev/null || exit 97
if du -k -d 0 /dev/null >/dev/null 2>&1; then exec du -k -d 1 . 2>/dev/null; else exec du -k --max-depth=1 . 2>/dev/null; fi`
	out, timedOut, err := runShell(c, script, 20*time.Second, 4<<20, dir)
	if err != nil {
		return nil, err
	}
	sizes := map[string]int64{}
	var total int64 = -1
	for _, ln := range strings.Split(out, "\n") {
		tab := strings.IndexByte(ln, '\t')
		if tab < 0 {
			continue
		}
		k, err := strconv.ParseInt(strings.TrimSpace(ln[:tab]), 10, 64)
		if err != nil {
			continue
		}
		name := ln[tab+1:]
		if name == "." {
			total = k * 1024
			continue
		}
		name = strings.TrimPrefix(name, "./")
		if name == "" || strings.Contains(name, "/") {
			continue
		}
		sizes[name] = k * 1024
	}
	return map[string]any{"path": dir, "sizes": sizes, "total": total, "partial": timedOut}, nil
}

type diskFS struct {
	FS    string `json:"fs"`
	Mount string `json:"mount"`
	Size  int64  `json:"size"`
	Used  int64  `json:"used"`
	Avail int64  `json:"avail"`
	Here  bool   `json:"here,omitempty"` // holds the current folder
}

// opSysInfo summarises disks (df), memory and load on the server.
func opSysInfo(c *Conn, root string) (any, error) {
	script := `echo '@df'; df -kP 2>/dev/null
echo '@here'; df -kP "$1" 2>/dev/null | tail -n 1
echo '@mem'; cat /proc/meminfo 2>/dev/null | grep -E '^(MemTotal|MemAvailable):'
echo '@load'; cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null
echo '@ncpu'; getconf _NPROCESSORS_ONLN 2>/dev/null
echo '@host'; uname -sr 2>/dev/null`
	out, _, err := runShell(c, script, 10*time.Second, 1<<20, root)
	if err != nil {
		return nil, err
	}
	sec := map[string][]string{}
	cur := ""
	for _, ln := range strings.Split(out, "\n") {
		if strings.HasPrefix(ln, "@") {
			cur = ln[1:]
			continue
		}
		if strings.TrimSpace(ln) != "" {
			sec[cur] = append(sec[cur], ln)
		}
	}
	hereMount := ""
	if l := sec["here"]; len(l) > 0 {
		if f := parseDf(l[0]); f != nil {
			hereMount = f.Mount
		}
	}
	disks := []diskFS{}
	seen := map[string]bool{}
	for i, ln := range sec["df"] {
		if i == 0 {
			continue // header
		}
		f := parseDf(ln)
		if f == nil || f.Size <= 0 || seen[f.Mount] {
			continue
		}
		if skipFS(f) && f.Mount != hereMount {
			continue
		}
		seen[f.Mount] = true
		f.Here = f.Mount == hereMount
		disks = append(disks, *f)
	}
	res := map[string]any{"disks": disks}
	var memTotal, memAvail int64
	for _, ln := range sec["mem"] {
		fs := strings.Fields(ln)
		if len(fs) >= 2 {
			v, _ := strconv.ParseInt(fs[1], 10, 64)
			if fs[0] == "MemTotal:" {
				memTotal = v * 1024
			} else {
				memAvail = v * 1024
			}
		}
	}
	if memTotal > 0 {
		res["mem"] = map[string]int64{"total": memTotal, "used": memTotal - memAvail}
	}
	if l := sec["load"]; len(l) > 0 {
		fs := strings.Fields(strings.Trim(l[0], "{} "))
		if len(fs) >= 3 {
			res["load"] = fs[:3]
		}
	}
	if l := sec["ncpu"]; len(l) > 0 {
		n, _ := strconv.Atoi(strings.TrimSpace(l[0]))
		res["ncpu"] = n
	}
	if l := sec["host"]; len(l) > 0 {
		res["os"] = strings.TrimSpace(l[0])
	}
	return res, nil
}

// df -P line: fs blocks used avail capacity mount (mount may contain spaces)
func parseDf(ln string) *diskFS {
	fs := strings.Fields(ln)
	if len(fs) < 6 {
		return nil
	}
	size, e1 := strconv.ParseInt(fs[1], 10, 64)
	used, e2 := strconv.ParseInt(fs[2], 10, 64)
	avail, e3 := strconv.ParseInt(fs[3], 10, 64)
	if e1 != nil || e2 != nil || e3 != nil {
		return nil
	}
	return &diskFS{FS: fs[0], Mount: strings.Join(fs[5:], " "), Size: size * 1024, Used: used * 1024, Avail: avail * 1024}
}

func skipFS(f *diskFS) bool {
	for _, p := range []string{"tmpfs", "devtmpfs", "udev", "overlay", "shm", "none", "devfs", "map ", "efivarfs", "cgroup"} {
		if strings.HasPrefix(f.FS, p) {
			return true
		}
	}
	if strings.HasPrefix(f.FS, "/dev/loop") || strings.HasPrefix(f.Mount, "/snap/") || strings.HasPrefix(f.Mount, "/boot/efi") ||
		strings.HasPrefix(f.Mount, "/run") || strings.HasPrefix(f.Mount, "/sys") || strings.HasPrefix(f.Mount, "/proc") ||
		strings.HasPrefix(f.Mount, "/System/Volumes/") || strings.HasPrefix(f.Mount, "/private/var/vm") {
		return true
	}
	return false
}
