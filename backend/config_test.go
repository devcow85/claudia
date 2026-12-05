package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSSHConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	os.MkdirAll(filepath.Join(home, ".ssh", "conf.d"), 0700)
	os.WriteFile(filepath.Join(home, ".ssh", "config"), []byte(`
# global
Include conf.d/*
Host web prod-*
  HostName 10.0.0.5
  User = deploy
  Port 2200
  IdentityFile ~/.ssh/web_key
Host *.internal !bastion.internal
  ProxyJump bastion.internal
  User ops
Host "quoted name"
  HostName q.example.com
  IdentityAgent "~/Library/Group Containers/agent.sock"
Match host foo
  User nobody
Host *
  User fallback
  IdentityFile ~/.ssh/id_default
`), 0600)
	os.WriteFile(filepath.Join(home, ".ssh", "conf.d", "orb"), []byte("Host orb\n  HostName 127.0.0.1\n  Port 32222\n"), 0600)

	b := loadSSHConfig()
	w := resolveHost(b, "web")
	if w.HostName != "10.0.0.5" || w.User != "deploy" || w.Port != 2200 {
		t.Fatalf("web: %+v", w)
	}
	if len(w.IdentityFiles) != 2 || w.IdentityFiles[0] != filepath.Join(home, ".ssh/web_key") {
		t.Fatalf("web identity files: %v", w.IdentityFiles)
	}
	if p := resolveHost(b, "prod-db"); p.Port != 2200 {
		t.Fatalf("wildcard: %+v", p)
	}
	if d := resolveHost(b, "db.internal"); d.ProxyJump != "bastion.internal" || d.User != "ops" {
		t.Fatalf("proxyjump: %+v", d)
	}
	if bs := resolveHost(b, "bastion.internal"); bs.ProxyJump != "" || bs.User != "fallback" {
		t.Fatalf("negation: %+v", bs)
	}
	if o := resolveHost(b, "orb"); o.Port != 32222 || o.HostName != "127.0.0.1" {
		t.Fatalf("include: %+v", o)
	}
	if q := resolveHost(b, "quoted name"); q.IdentityAgent != "~/Library/Group Containers/agent.sock" {
		t.Fatalf("quoted: %+v", q)
	}
	if f := resolveHost(b, "foo"); f.User != "fallback" {
		t.Fatalf("match must be ignored: %+v", f)
	}
	hosts := map[string]bool{}
	for _, h := range listHosts(b) {
		hosts[h.Alias] = true
	}
	for _, want := range []string{"web", "orb", "quoted name"} {
		if !hosts[want] {
			t.Fatalf("listHosts missing %q: %v", want, hosts)
		}
	}
	if hosts["prod-*"] || hosts["*"] {
		t.Fatalf("wildcards listed: %v", hosts)
	}
}

func TestParseHostSpec(t *testing.T) {
	cases := []struct {
		in, u, h string
		p        int
	}{
		{"ubuntu@1.2.3.4:2222", "ubuntu", "1.2.3.4", 2222},
		{"myalias", "", "myalias", 0},
		{"root@[::1]:22", "root", "::1", 22},
		{"a@b@host", "a@b", "host", 0},
	}
	for _, c := range cases {
		u, h, p := parseHostSpec(c.in)
		if u != c.u || h != c.h || p != c.p {
			t.Errorf("%s -> %q %q %d", c.in, u, h, p)
		}
	}
}
