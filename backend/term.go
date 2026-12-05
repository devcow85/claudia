package main

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  32 * 1024,
	WriteBufferSize: 32 * 1024,
	CheckOrigin:     func(r *http.Request) bool { return originOK(r) },
}

type ctrlMsg struct {
	Type string `json:"type"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

func handleTerm(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	c, err := getConn(q.Get("id"))
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	cols, _ := strconv.Atoi(q.Get("cols"))
	rows, _ := strconv.Atoi(q.Get("rows"))
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	var wmu sync.Mutex
	send := func(mt int, b []byte) error {
		wmu.Lock()
		defer wmu.Unlock()
		ws.SetWriteDeadline(time.Now().Add(20 * time.Second))
		return ws.WriteMessage(mt, b)
	}
	fail := func(msg string) {
		send(websocket.TextMessage, []byte(`{"type":"exit","message":`+strconv.Quote(msg)+`}`))
	}

	sess, err := c.client.NewSession()
	if err != nil {
		fail("Can't open a terminal: " + err.Error())
		return
	}
	defer sess.Close()
	modes := ssh.TerminalModes{ssh.ECHO: 1, ssh.TTY_OP_ISPEED: 115200, ssh.TTY_OP_OSPEED: 115200, ssh.IUTF8: 1}
	if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		fail("PTY request failed: " + err.Error())
		return
	}
	sess.Setenv("LANG", "en_US.UTF-8") // usually rejected by AcceptEnv; harmless
	stdin, _ := sess.StdinPipe()
	stdout, _ := sess.StdoutPipe()
	sess.Stderr = nil
	cwd := q.Get("cwd")
	if cwd != "" {
		err = sess.Start("sh -c " + shq(`cd "$1" 2>/dev/null; exec "${SHELL:-/bin/sh}" -l`) + " sh " + shq(cwd))
	} else {
		err = sess.Shell()
	}
	if err != nil {
		fail("Failed to start the shell: " + err.Error())
		return
	}

	done := make(chan struct{})
	// remote -> browser
	go func() {
		defer close(done)
		buf := make([]byte, 32*1024)
		for {
			n, err := stdout.Read(buf)
			if n > 0 {
				if send(websocket.BinaryMessage, buf[:n]) != nil {
					return
				}
			}
			if err != nil {
				if err != io.EOF {
					log.Printf("term read: %v", err)
				}
				return
			}
		}
	}()
	// browser -> remote
	go func() {
		for {
			mt, data, err := ws.ReadMessage()
			if err != nil {
				sess.Close()
				return
			}
			if mt == websocket.BinaryMessage {
				if _, err := stdin.Write(data); err != nil {
					return
				}
				continue
			}
			var m ctrlMsg
			if json.Unmarshal(data, &m) == nil && m.Type == "resize" && m.Cols > 0 && m.Rows > 0 {
				sess.WindowChange(m.Rows, m.Cols)
			}
		}
	}()
	select {
	case <-done:
		sess.Wait()
		fail("Shell exited")
	case <-c.closed:
		fail("Disconnected from the server")
	}
	wmu.Lock()
	ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
	wmu.Unlock()
}
