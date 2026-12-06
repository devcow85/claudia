package main

// Claude chat: runs the server's `claude` in stream-json mode over SSH and relays its
// newline-delimited JSON messages to the page over a websocket (both directions).

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var safeArg = regexp.MustCompile(`^[A-Za-z0-9._:/@=+-]+$`)

func handleChat(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	c, err := getConn(q.Get("id"))
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	var wmu sync.Mutex
	send := func(b []byte) error {
		wmu.Lock()
		defer wmu.Unlock()
		ws.SetWriteDeadline(time.Now().Add(30 * time.Second))
		return ws.WriteMessage(websocket.TextMessage, b)
	}
	note := func(typ string, kv ...any) {
		m := map[string]any{"type": typ}
		for i := 0; i+1 < len(kv); i += 2 {
			m[kv[i].(string)] = kv[i+1]
		}
		b, _ := json.Marshal(m)
		send(b)
	}

	// claude command: the user's configured command (may contain spaces/args) + our flags
	base := strings.TrimSpace(q.Get("cmd"))
	if base == "" {
		base = "claude"
	}
	args := []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--include-partial-messages", "--permission-prompt-tool", "stdio"}
	addFlag := func(flag, v string) {
		if v != "" && safeArg.MatchString(v) {
			args = append(args, flag, v)
		}
	}
	addFlag("--permission-mode", q.Get("mode"))
	addFlag("--model", q.Get("model"))
	if id := q.Get("resume"); id != "" {
		addFlag("--resume", id)
	} else if q.Get("continue") == "1" {
		args = append(args, "--continue")
	}
	cwd := q.Get("cwd")
	if cwd == "" {
		cwd = c.Home
	}
	// login shell so ~/.profile PATH additions apply; common install dirs added as a fallback
	script := `cd "$1" 2>/dev/null || cd ~; shift
export PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
export NO_COLOR=1 CLAUDE_CODE_ENTRYPOINT=sdk-claudia
eval "exec $CLAUDE_BASE \"\$@\""`
	cmd := "CLAUDE_BASE=" + shq(base) + " exec \"${SHELL:-/bin/sh}\" -lc " + shq(script) + " claudia " + shq(cwd)
	for _, a := range args {
		cmd += " " + shq(a)
	}

	sess, err := c.client.NewSession()
	if err != nil {
		note("_exit", "code", -1, "message", "Could not open a session: "+err.Error())
		return
	}
	defer sess.Close()
	stdin, _ := sess.StdinPipe()
	stdout, _ := sess.StdoutPipe()
	stderr, _ := sess.StderrPipe()
	if err := sess.Start(cmd); err != nil {
		note("_exit", "code", -1, "message", "Could not start Claude: "+err.Error())
		return
	}
	note("_started", "cwd", cwd, "args", strings.Join(args, " "))

	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { // stdout: one JSON message per line
		defer wg.Done()
		rd := bufio.NewReaderSize(stdout, 256*1024)
		for {
			line, err := rd.ReadBytes('\n')
			line = bytes.TrimRight(line, "\r\n")
			if len(line) > 0 {
				if line[0] == '{' && json.Valid(line) {
					send(line)
				} else {
					note("_raw", "text", string(line))
				}
			}
			if err != nil {
				return
			}
		}
	}()
	go func() { // stderr: pass along for error display (last part only)
		defer wg.Done()
		buf := make([]byte, 8192)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				note("_stderr", "text", string(buf[:n]))
			}
			if err != nil {
				return
			}
		}
	}()
	go func() { // page -> claude stdin
		defer close(done)
		for {
			_, msg, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if bytes.HasPrefix(msg, []byte(`{"type":"_close"`)) {
				stdin.Close()
				continue
			}
			msg = append(bytes.TrimRight(msg, "\r\n"), '\n')
			if _, err := stdin.Write(msg); err != nil {
				return
			}
		}
	}()
	exited := make(chan error, 1)
	go func() { wg.Wait(); exited <- sess.Wait() }()
	select {
	case err := <-exited:
		code := 0
		if err != nil {
			code = 1
			if ee, ok := err.(interface{ ExitStatus() int }); ok {
				code = ee.ExitStatus()
			}
		}
		note("_exit", "code", code)
	case <-done: // page went away: stop claude
		stdin.Close()
		select {
		case <-exited:
		case <-time.After(3 * time.Second):
			sess.Signal("TERM")
		}
	}
}

// opClaudeTranscript returns the messages of a saved conversation so the chat can show its history.
func opClaudeTranscript(c *Conn, id string) (any, error) {
	if id == "" || strings.ContainsAny(id, "/\\") {
		return nil, &apiError{Code: "bad_request", Message: "bad session id"}
	}
	base := path.Join(c.Home, ".claude", "projects")
	dirs, err := c.sftp.ReadDir(base)
	if err != nil {
		return nil, &apiError{Code: "not_found", Message: "No Claude conversations on this server"}
	}
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		p := path.Join(base, d.Name(), id+".jsonl")
		f, err := c.sftp.Open(p)
		if err != nil {
			continue
		}
		defer f.Close()
		data, err := io.ReadAll(io.LimitReader(f, 64<<20))
		if err != nil {
			return nil, &apiError{Code: "error", Message: friendlyFsErr(err)}
		}
		var out []json.RawMessage
		for _, ln := range bytes.Split(data, []byte("\n")) {
			if len(ln) == 0 || ln[0] != '{' {
				continue
			}
			var probe struct {
				Type        string `json:"type"`
				IsSidechain bool   `json:"isSidechain"`
				IsMeta      bool   `json:"isMeta"`
			}
			if json.Unmarshal(ln, &probe) != nil || probe.IsSidechain || probe.IsMeta {
				continue
			}
			if probe.Type == "user" || probe.Type == "assistant" {
				out = append(out, json.RawMessage(ln))
			}
		}
		// keep the most recent part of very long conversations
		if len(out) > 1500 {
			out = out[len(out)-1500:]
		}
		return map[string]any{"messages": out, "count": len(out), "file": p}, nil
	}
	return nil, &apiError{Code: "not_found", Message: "Conversation " + strconv.Quote(id) + " not found"}
}
