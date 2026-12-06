package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

const maxEditSize = 10 << 20 // 10 MB

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, err error) {
	var ae *apiError
	if errors.As(err, &ae) {
		code := http.StatusBadRequest
		if ae.Code == "conflict" {
			code = http.StatusConflict
		}
		writeJSON(w, code, ae)
		return
	}
	writeJSON(w, http.StatusBadRequest, &apiError{Code: "error", Message: friendlyFsErr(err)})
}

func friendlyFsErr(err error) string {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return "No such file or folder"
	case errors.Is(err, os.ErrPermission):
		return "Permission denied"
	case errors.Is(err, os.ErrExist):
		return "Something with that name already exists"
	}
	var se *sftp.StatusError
	if errors.As(err, &se) {
		switch se.FxCode() {
		case sftp.ErrSSHFxNoSuchFile:
			return "No such file or folder"
		case sftp.ErrSSHFxPermissionDenied:
			return "Permission denied"
		}
	}
	return err.Error()
}

type baseReq struct {
	ID      string  `json:"id"`
	Path    string  `json:"path"`
	To      string  `json:"to"`
	Content string  `json:"content"`
	Mtime   int64   `json:"mtime"`
	Force   bool    `json:"force"`
	Query   string  `json:"query"`
	Case    bool    `json:"case"`
	Fwd     fwdSpec `json:"fwd"`
	FwdID   string  `json:"fwdId"`
}

type entry struct {
	Name  string `json:"name"`
	Dir   bool   `json:"dir"`
	Link  bool   `json:"link,omitempty"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
}

func cleanRemote(p string) string {
	if p == "" {
		return "/"
	}
	return path.Clean(p)
}

func handleAPI(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/raw" && r.Method == http.MethodGet {
		handleRaw(w, r)
		return
	}
	if r.Method != http.MethodPost && !(r.Method == http.MethodGet && (r.URL.Path == "/api/hosts" || r.URL.Path == "/api/info")) {
		writeJSON(w, 405, &apiError{Code: "method", Message: "method not allowed"})
		return
	}
	op := strings.TrimPrefix(r.URL.Path, "/api/")
	if op == "info" {
		writeJSON(w, 200, map[string]any{"native": nativeMode, "version": appVersion})
		return
	}
	if op == "hosts" {
		hosts := listHosts(loadSSHConfig())
		if hosts == nil {
			hosts = []hostCfg{}
		}
		writeJSON(w, 200, map[string]any{"hosts": hosts, "localUser": localUser()})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		writeErr(w, err)
		return
	}
	if op == "connect" {
		var cr ConnectReq
		if err := json.Unmarshal(body, &cr); err != nil {
			writeErr(w, err)
			return
		}
		c, err := doConnect(cr)
		if err != nil {
			writeErr(w, err)
			return
		}
		cf := c.CfgForwards
		if cf == nil {
			cf = []fwdSpec{}
		}
		writeJSON(w, 200, map[string]any{"id": c.ID, "label": c.Label, "home": c.Home, "configForwards": cf})
		return
	}
	var req baseReq
	if err := json.Unmarshal(body, &req); err != nil {
		writeErr(w, err)
		return
	}
	if op == "disconnect" {
		disconnect(req.ID)
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	c, err := getConn(req.ID)
	if err != nil {
		writeErr(w, err)
		return
	}
	p := cleanRemote(req.Path)
	var res any
	if strings.HasPrefix(op, "git_") && op != "git_status" {
		var q gitReq
		json.Unmarshal(body, &q)
		res, err = opGit(c, op, q)
		if err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, res)
		return
	}
	switch op {
	case "git_status":
		res, err = opGitStatus(c, p)
	case "status":
		res = map[string]any{"alive": true}
	case "ls":
		res, err = opList(c, p)
	case "stat":
		res, err = opStat(c, p)
	case "dir_sizes":
		res, err = opDirSizes(c, p)
	case "sysinfo":
		res, err = opSysInfo(c, p)
	case "read":
		res, err = opRead(c, p)
	case "write":
		res, err = opWrite(c, p, []byte(req.Content), req.Mtime, req.Force)
	case "create":
		var f *sftp.File
		f, err = c.sftp.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err == nil {
			f.Close()
			res, err = opStat(c, p)
		}
	case "mkdir":
		err = c.sftp.Mkdir(p)
		res = map[string]any{"ok": true}
	case "rename":
		to := cleanRemote(req.To)
		if _, e := c.sftp.Lstat(to); e == nil {
			err = &apiError{Code: "exists", Message: "Something with that name already exists: " + path.Base(to)}
		} else {
			err = c.sftp.Rename(p, to)
		}
		res = map[string]any{"ok": true}
	case "delete":
		if p == "/" || p == c.Home {
			err = &apiError{Code: "refused", Message: "This folder can't be deleted"}
		} else {
			err = removeAll(c.sftp, p)
		}
		res = map[string]any{"ok": true}
	case "files":
		res, err = opFiles(c, p)
	case "fwd_add":
		var f *forward
		f, err = c.addForward(req.Fwd)
		if err == nil {
			res = f.view()
		}
	case "fwd_del":
		c.removeForward(req.FwdID)
		res = map[string]any{"ok": true}
	case "claude_transcript":
		var q struct{ SessionID string `json:"sessionId"` }
		json.Unmarshal(body, &q)
		res, err = opClaudeTranscript(c, q.SessionID)
	case "ports_listening":
		res, err = opListening(c)
	case "fwd_list":
		res = map[string]any{"forwards": c.listForwards()}
	case "claude_files":
		res, err = opClaudeFiles(c, p)
	case "claude_sessions":
		res, err = opClaudeSessions(c)
	case "search":
		res, err = opSearch(c, p, req.Query, req.Case)
	default:
		err = &apiError{Code: "unknown_op", Message: "unknown op " + op}
	}
	if err != nil {
		writeErr(w, err)
		return
	}
	writeJSON(w, 200, res)
}

func opList(c *Conn, p string) (any, error) {
	infos, err := c.sftp.ReadDir(p)
	if err != nil {
		return nil, err
	}
	out := make([]entry, 0, len(infos))
	for _, fi := range infos {
		e := entry{Name: fi.Name(), Dir: fi.IsDir(), Size: fi.Size(), Mtime: fi.ModTime().Unix()}
		if fi.Mode()&os.ModeSymlink != 0 {
			e.Link = true
			if st, err := c.sftp.Stat(path.Join(p, fi.Name())); err == nil {
				e.Dir = st.IsDir()
				e.Size = st.Size()
			}
		}
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Dir != out[j].Dir {
			return out[i].Dir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return map[string]any{"path": p, "entries": out}, nil
}

func opStat(c *Conn, p string) (any, error) {
	st, err := c.sftp.Stat(p)
	if err != nil {
		return nil, err
	}
	return map[string]any{"path": p, "dir": st.IsDir(), "size": st.Size(), "mtime": st.ModTime().Unix()}, nil
}

func opRead(c *Conn, p string) (any, error) {
	st, err := c.sftp.Stat(p)
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, &apiError{Code: "is_dir", Message: "That is a folder"}
	}
	res := map[string]any{"path": p, "size": st.Size(), "mtime": st.ModTime().Unix()}
	if st.Size() > maxEditSize {
		res["tooLarge"] = true
		return res, nil
	}
	f, err := c.sftp.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var buf bytes.Buffer
	if _, err := f.WriteTo(&buf); err != nil {
		return nil, err
	}
	data := buf.Bytes()
	head := data
	if len(head) > 8000 {
		head = head[:8000]
	}
	if bytes.IndexByte(head, 0) >= 0 || !utf8.Valid(data) {
		res["binary"] = true
		return res, nil
	}
	res["content"] = string(data)
	return res, nil
}

func uidOf(fi os.FileInfo) (uint32, bool) {
	if fs, ok := fi.Sys().(*sftp.FileStat); ok {
		return fs.UID, true
	}
	return 0, false
}

// opWrite saves a file. It prefers an atomic temp-file+rename, but falls back to
// an in-place write when that would change the file's owner, replace a symlink,
// or when the directory isn't writable.
func opWrite(c *Conn, p string, data []byte, expectMtime int64, force bool) (any, error) {
	lst, lerr := c.sftp.Lstat(p)
	exists := lerr == nil
	if exists && lst.IsDir() {
		return nil, &apiError{Code: "is_dir", Message: "Can't save onto a folder"}
	}
	if exists && expectMtime != 0 && !force {
		if st, err := c.sftp.Stat(p); err == nil && st.ModTime().Unix() != expectMtime {
			return nil, &apiError{Code: "conflict", Message: "The file was changed elsewhere. Overwrite it?"}
		}
	}
	atomic := exists && lst.Mode().IsRegular()
	if atomic {
		dir, base := path.Split(p)
		tmp := path.Join(dir, fmt.Sprintf(".%s.skyfold-%s", base, randID(4)))
		ok := false
		func() {
			f, err := c.sftp.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
			if err != nil {
				return
			}
			defer func() {
				if !ok {
					c.sftp.Remove(tmp)
				}
			}()
			tst, err := f.Stat()
			if err != nil {
				f.Close()
				return
			}
			ou, ok1 := uidOf(lst)
			tu, ok2 := uidOf(tst)
			if !ok1 || !ok2 || ou != tu {
				f.Close()
				return // different owner: write in place to keep ownership
			}
			if _, err := f.Write(data); err != nil {
				f.Close()
				return
			}
			if err := f.Close(); err != nil {
				return
			}
			c.sftp.Chmod(tmp, lst.Mode().Perm())
			if err := c.sftp.PosixRename(tmp, p); err != nil {
				if err2 := c.sftp.Rename(tmp, p); err2 != nil {
					return
				}
			}
			ok = true
		}()
		if ok {
			return opStat(c, p)
		}
	}
	f, err := c.sftp.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return nil, err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return opStat(c, p)
}

func removeAll(sc *sftp.Client, p string) error {
	fi, err := sc.Lstat(p)
	if err != nil {
		return err
	}
	if fi.IsDir() {
		items, err := sc.ReadDir(p)
		if err != nil {
			return err
		}
		for _, it := range items {
			if err := removeAll(sc, path.Join(p, it.Name())); err != nil {
				return err
			}
		}
		return sc.RemoveDirectory(p)
	}
	return sc.Remove(p)
}

func shq(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

// runRemote runs a POSIX sh script with args on the server and returns stdout.
func runRemote(c *Conn, script string, timeout time.Duration, maxOut int, args ...string) ([]byte, error) {
	s, err := c.client.NewSession()
	if err != nil {
		return nil, err
	}
	defer s.Close()
	cmd := "sh -c " + shq(script) + " sh"
	for _, a := range args {
		cmd += " " + shq(a)
	}
	out, _ := s.StdoutPipe()
	if err := s.Start(cmd); err != nil {
		return nil, err
	}
	type r struct {
		b []byte
		e error
	}
	ch := make(chan r, 1)
	go func() {
		b, e := io.ReadAll(io.LimitReader(out, int64(maxOut)))
		ch <- r{b, e}
	}()
	select {
	case x := <-ch:
		return x.b, nil
	case <-time.After(timeout):
		s.Signal("KILL")
		return nil, &apiError{Code: "timeout", Message: "Stopped: it was taking too long"}
	}
}

func opFiles(c *Conn, root string) (any, error) {
	script := `cd "$1" 2>/dev/null || exit 1
{ git ls-files -co --exclude-standard 2>/dev/null || find . -type f \
   -not -path '*/.git/*' -not -path '*/node_modules/*' -not -path '*/.venv/*' -not -path '*/__pycache__/*' 2>/dev/null; } | head -n 50000`
	out, err := runRemote(c, script, 20*time.Second, 16<<20, root)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	files := make([]string, 0, len(lines))
	for _, l := range lines {
		l = strings.TrimPrefix(l, "./")
		if l != "" {
			files = append(files, l)
		}
	}
	return map[string]any{"root": root, "files": files}, nil
}

type hit struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

func opSearch(c *Conn, root, q string, caseSens bool) (any, error) {
	if strings.TrimSpace(q) == "" {
		return map[string]any{"hits": []hit{}}, nil
	}
	flag := "-i"
	if caseSens {
		flag = ""
	}
	script := `cd "$1" 2>/dev/null || exit 1
if command -v rg >/dev/null 2>&1; then
  rg --no-heading --line-number --color never -F --max-count 50 --max-columns 300 $2 -e "$3" . 2>/dev/null
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git grep -n -I -F $2 -e "$3" 2>/dev/null
else
  grep -rnIF $2 --exclude-dir=.git --exclude-dir=node_modules -e "$3" . 2>/dev/null
fi | head -n 1000`
	out, err := runRemote(c, script, 30*time.Second, 8<<20, root, flag, q)
	if err != nil {
		return nil, err
	}
	hits := []hit{}
	for _, l := range strings.Split(string(out), "\n") {
		parts := strings.SplitN(l, ":", 3)
		if len(parts) < 3 {
			continue
		}
		n := 0
		fmt.Sscanf(parts[1], "%d", &n)
		if n == 0 {
			continue
		}
		t := parts[2]
		if len(t) > 300 {
			t = t[:300]
		}
		if !utf8.ValidString(t) {
			t = strings.ToValidUTF8(t, "?")
		}
		hits = append(hits, hit{File: strings.TrimPrefix(parts[0], "./"), Line: n, Text: t})
	}
	return map[string]any{"hits": hits}, nil
}
