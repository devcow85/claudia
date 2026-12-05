package main

// Git (source control) operations, run on the server with the user's own git.

import (
	"bytes"
	"errors"
	"io"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

type gitResult struct {
	Out  string
	Err  string
	Code int
}

// runGit runs `git args...` in dir on the server, never prompting for credentials.
func runGit(c *Conn, dir string, timeout time.Duration, maxOut int, args ...string) (*gitResult, error) {
	s, err := c.client.NewSession()
	if err != nil {
		return nil, err
	}
	defer s.Close()
	cmd := "sh -c " + shq(`cd "$1" || exit 97; shift; GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C exec git -c color.ui=false -c core.quotepath=false "$@"`) + " sh " + shq(dir)
	for _, a := range args {
		cmd += " " + shq(a)
	}
	var out, errb bytes.Buffer
	s.Stdout = &limitWriter{w: &out, n: maxOut}
	s.Stderr = &limitWriter{w: &errb, n: 64 << 10}
	done := make(chan error, 1)
	go func() { done <- s.Run(cmd) }()
	var runErr error
	select {
	case runErr = <-done:
	case <-time.After(timeout):
		s.Signal(ssh.SIGKILL)
		return nil, &apiError{Code: "timeout", Message: "git took too long and was stopped"}
	}
	res := &gitResult{Out: out.String(), Err: strings.TrimSpace(errb.String())}
	var ee *ssh.ExitError
	if errors.As(runErr, &ee) {
		res.Code = ee.ExitStatus()
	} else if runErr != nil {
		return nil, runErr
	}
	if res.Code == 97 {
		return nil, &apiError{Code: "no_dir", Message: "Folder not found: " + dir}
	}
	if res.Code == 127 {
		return nil, &apiError{Code: "no_git", Message: "git is not installed on this server"}
	}
	return res, nil
}

type limitWriter struct {
	w io.Writer
	n int
}

func (l *limitWriter) Write(p []byte) (int, error) {
	if l.n <= 0 {
		return len(p), nil
	}
	k := len(p)
	if k > l.n {
		k = l.n
	}
	l.n -= k
	l.w.Write(p[:k])
	return len(p), nil
}

func gitFail(r *gitResult, what string) error {
	msg := r.Err
	if msg == "" {
		msg = strings.TrimSpace(r.Out)
	}
	if strings.Contains(msg, "could not read Username") || strings.Contains(msg, "terminal prompts disabled") || strings.Contains(msg, "Permission denied (publickey)") {
		msg += "\n\nThe remote needs credentials. Run the command once in the terminal (or set up an SSH key / credential helper on the server)."
	}
	return &apiError{Code: "git", Message: what + " failed:\n" + msg}
}

type gitFile struct {
	Path  string `json:"path"`
	Orig  string `json:"orig,omitempty"`
	Index string `json:"x"` // staged status
	Work  string `json:"y"` // working-tree status
}

func opGitStatus(c *Conn, root string) (any, error) {
	top, err := runGit(c, root, 15*time.Second, 64<<10, "rev-parse", "--show-toplevel")
	if err != nil {
		return nil, err
	}
	if top.Code != 0 {
		return map[string]any{"repo": false}, nil
	}
	topDir := strings.TrimSpace(top.Out)
	r, err := runGit(c, topDir, 30*time.Second, 8<<20, "status", "--porcelain=v1", "-b", "-z", "--untracked-files=all")
	if err != nil {
		return nil, err
	}
	if r.Code != 0 {
		return nil, gitFail(r, "git status")
	}
	res := map[string]any{"repo": true, "top": topDir}
	files := []gitFile{}
	parts := strings.Split(r.Out, "\x00")
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		if len(p) < 3 {
			continue
		}
		if strings.HasPrefix(p, "## ") {
			parseBranch(p[3:], res)
			continue
		}
		f := gitFile{Index: p[0:1], Work: p[1:2], Path: p[3:]}
		if f.Index == "R" || f.Index == "C" {
			if i+1 < len(parts) {
				f.Orig = parts[i+1]
				i++
			}
		}
		files = append(files, f)
		if len(files) >= 5000 {
			res["truncated"] = true
			break
		}
	}
	res["files"] = files
	return res, nil
}

// "main...origin/main [ahead 1, behind 2]" | "No commits yet on main" | "HEAD (no branch)"
func parseBranch(s string, res map[string]any) {
	if strings.HasPrefix(s, "No commits yet on ") {
		res["branch"] = strings.TrimPrefix(s, "No commits yet on ")
		res["noCommits"] = true
		return
	}
	info := ""
	if i := strings.Index(s, " ["); i >= 0 {
		info = strings.Trim(s[i+2:], "]")
		s = s[:i]
	}
	if i := strings.Index(s, "..."); i >= 0 {
		res["upstream"] = s[i+3:]
		s = s[:i]
	}
	if s == "HEAD (no branch)" {
		s = "(detached)"
	}
	res["branch"] = s
	for _, part := range strings.Split(info, ", ") {
		if strings.HasPrefix(part, "ahead ") {
			res["ahead"], _ = strconv.Atoi(strings.TrimPrefix(part, "ahead "))
		} else if strings.HasPrefix(part, "behind ") {
			res["behind"], _ = strconv.Atoi(strings.TrimPrefix(part, "behind "))
		}
	}
}

type gitReq struct {
	Top     string   `json:"top"`
	Paths   []string `json:"paths"`
	Message string   `json:"message"`
	Branch  string   `json:"branch"`
	Path    string   `json:"path"`
	Ref     string   `json:"ref"`
}

func opGit(c *Conn, op string, q gitReq) (any, error) {
	if q.Top == "" {
		return nil, &apiError{Code: "bad_request", Message: "no repository"}
	}
	run := func(what string, timeout time.Duration, args ...string) (any, error) {
		r, err := runGit(c, q.Top, timeout, 1<<20, args...)
		if err != nil {
			return nil, err
		}
		if r.Code != 0 {
			return nil, gitFail(r, what)
		}
		return map[string]any{"ok": true, "out": strings.TrimSpace(r.Out + "\n" + r.Err)}, nil
	}
	withPaths := func(args ...string) []string {
		return append(append(args, "--"), q.Paths...)
	}
	switch op {
	case "git_stage":
		return run("Stage", 30*time.Second, withPaths("add", "-A")...)
	case "git_unstage":
		// works with and without a first commit
		r, err := runGit(c, q.Top, 30*time.Second, 1<<20, withPaths("restore", "--staged")...)
		if err == nil && r.Code != 0 {
			r, err = runGit(c, q.Top, 30*time.Second, 1<<20, withPaths("rm", "--cached", "-r", "-q")...)
		}
		if err != nil {
			return nil, err
		}
		if r.Code != 0 {
			return nil, gitFail(r, "Unstage")
		}
		return map[string]any{"ok": true}, nil
	case "git_discard":
		return run("Discard", 30*time.Second, withPaths("checkout", "HEAD")...)
	case "git_clean": // delete untracked files
		return run("Delete", 30*time.Second, withPaths("clean", "-f", "-q")...)
	case "git_commit":
		if strings.TrimSpace(q.Message) == "" {
			return nil, &apiError{Code: "bad_request", Message: "Please enter a commit message"}
		}
		return run("Commit", 60*time.Second, "commit", "-q", "-m", q.Message)
	case "git_pull":
		return run("Pull", 120*time.Second, "pull", "--ff-only")
	case "git_push":
		return run("Push", 120*time.Second, "push")
	case "git_fetch":
		return run("Fetch", 120*time.Second, "fetch", "--prune")
	case "git_branches":
		r, err := runGit(c, q.Top, 15*time.Second, 1<<20, "branch", "--format=%(refname:short)")
		if err != nil {
			return nil, err
		}
		out := []string{}
		for _, l := range strings.Split(strings.TrimSpace(r.Out), "\n") {
			if l = strings.TrimSpace(l); l != "" {
				out = append(out, l)
			}
		}
		return map[string]any{"branches": out}, nil
	case "git_checkout":
		if q.Branch == "" || strings.HasPrefix(q.Branch, "-") {
			return nil, &apiError{Code: "bad_request", Message: "invalid branch"}
		}
		return run("Checkout", 60*time.Second, "checkout", q.Branch)
	case "git_show": // file content at HEAD (or the index with ref ":")
		ref := "HEAD"
		if q.Ref == "index" {
			ref = ""
		}
		r, err := runGit(c, q.Top, 30*time.Second, maxEditSize+1, "show", ref+":"+q.Path)
		if err != nil {
			return nil, err
		}
		if r.Code != 0 {
			return map[string]any{"content": "", "missing": true}, nil
		}
		return map[string]any{"content": r.Out}, nil
	}
	return nil, &apiError{Code: "unknown_op", Message: "unknown git op " + op}
}
