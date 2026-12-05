package main

// Local port forwarding (like `ssh -L`): 127.0.0.1:LocalPort -> (via SSH) RemoteHost:RemotePort

import (
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
)

type fwdSpec struct {
	LocalPort  int    `json:"localPort"`
	RemoteHost string `json:"remoteHost"`
	RemotePort int    `json:"remotePort"`
}

type forward struct {
	ID string `json:"id"`
	fwdSpec
	Active int64 `json:"active"`
	Total  int64 `json:"total"`
	ln     net.Listener
	conns  sync.Map
}

// parseForwards reads ssh_config LocalForward values: "[bind:]port host:hostport".
func parseForwards(vals []string) []fwdSpec {
	var out []fwdSpec
	for _, v := range vals {
		f := strings.Fields(v)
		if len(f) != 2 {
			continue
		}
		lp := f[0]
		if i := strings.LastIndex(lp, ":"); i >= 0 {
			lp = lp[i+1:]
		}
		l, err := strconv.Atoi(lp)
		if err != nil {
			continue
		}
		rh, rp, err := net.SplitHostPort(f[1])
		if err != nil {
			continue
		}
		r, err := strconv.Atoi(rp)
		if err != nil {
			continue
		}
		out = append(out, fwdSpec{LocalPort: l, RemoteHost: rh, RemotePort: r})
	}
	return out
}

func (c *Conn) addForward(s fwdSpec) (*forward, error) {
	if s.RemoteHost == "" {
		s.RemoteHost = "localhost"
	}
	if s.RemotePort <= 0 || s.RemotePort > 65535 || s.LocalPort < 0 || s.LocalPort > 65535 {
		return nil, &apiError{Code: "bad_port", Message: "Invalid port number"}
	}
	c.fwdMu.Lock()
	for _, f := range c.fwds {
		if s.LocalPort != 0 && f.LocalPort == s.LocalPort {
			c.fwdMu.Unlock()
			return f, nil // already forwarding this port
		}
	}
	c.fwdMu.Unlock()
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(s.LocalPort))
	if err != nil {
		if errors.Is(err, syscall.EADDRINUSE) {
			return nil, &apiError{Code: "port_in_use", Message: fmt.Sprintf("Port %d on this Mac is already in use by another program", s.LocalPort)}
		}
		return nil, &apiError{Code: "listen", Message: "Can't open the port: " + err.Error()}
	}
	s.LocalPort = ln.Addr().(*net.TCPAddr).Port
	f := &forward{ID: randID(6), fwdSpec: s, ln: ln}
	c.fwdMu.Lock()
	c.fwds[f.ID] = f
	c.fwdMu.Unlock()
	target := net.JoinHostPort(s.RemoteHost, strconv.Itoa(s.RemotePort))
	go func() {
		for {
			lc, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				rc, err := c.client.Dial("tcp", target)
				if err != nil {
					log.Printf("forward %d -> %s: %v", s.LocalPort, target, err)
					lc.Close()
					return
				}
				atomic.AddInt64(&f.Active, 1)
				atomic.AddInt64(&f.Total, 1)
				f.conns.Store(lc, rc)
				var wg sync.WaitGroup
				wg.Add(2)
				go func() { io.Copy(rc, lc); rc.Close(); wg.Done() }()
				go func() { io.Copy(lc, rc); lc.Close(); wg.Done() }()
				wg.Wait()
				f.conns.Delete(lc)
				atomic.AddInt64(&f.Active, -1)
			}()
		}
	}()
	log.Printf("forward started 127.0.0.1:%d -> %s", s.LocalPort, target)
	return f, nil
}

func (f *forward) stop() {
	f.ln.Close()
	f.conns.Range(func(k, v any) bool {
		k.(net.Conn).Close()
		v.(net.Conn).Close()
		return true
	})
}

func (c *Conn) removeForward(id string) {
	c.fwdMu.Lock()
	f := c.fwds[id]
	delete(c.fwds, id)
	c.fwdMu.Unlock()
	if f != nil {
		f.stop()
	}
}

func (c *Conn) closeForwards() {
	c.fwdMu.Lock()
	fs := c.fwds
	c.fwds = map[string]*forward{}
	c.fwdMu.Unlock()
	for _, f := range fs {
		f.stop()
	}
}

type fwdView struct {
	ID string `json:"id"`
	fwdSpec
	Active int64 `json:"active"`
	Total  int64 `json:"total"`
}

func (f *forward) view() fwdView {
	return fwdView{ID: f.ID, fwdSpec: f.fwdSpec, Active: atomic.LoadInt64(&f.Active), Total: atomic.LoadInt64(&f.Total)}
}

func (c *Conn) listForwards() []fwdView {
	c.fwdMu.Lock()
	defer c.fwdMu.Unlock()
	out := []fwdView{}
	for _, f := range c.fwds {
		out = append(out, f.view())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].LocalPort < out[j].LocalPort })
	return out
}
