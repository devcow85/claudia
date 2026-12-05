package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

type Conn struct {
	ID     string
	Label  string
	Home   string
	client *ssh.Client
	jumps  []*ssh.Client
	sftp   *sftp.Client
	closed chan struct{}
	once   sync.Once
	reason string

	CfgForwards []fwdSpec
	fwdMu       sync.Mutex
	fwds        map[string]*forward
}

func (c *Conn) Close(reason string) {
	c.once.Do(func() {
		c.reason = reason
		close(c.closed)
		c.closeForwards()
		if c.sftp != nil {
			c.sftp.Close()
		}
		c.client.Close()
		for i := len(c.jumps) - 1; i >= 0; i-- {
			c.jumps[i].Close()
		}
	})
}

func (c *Conn) Alive() bool {
	select {
	case <-c.closed:
		return false
	default:
		return true
	}
}

var (
	connsMu sync.Mutex
	conns   = map[string]*Conn{}
)

func getConn(id string) (*Conn, error) {
	connsMu.Lock()
	c := conns[id]
	connsMu.Unlock()
	if c == nil {
		return nil, &apiError{Code: "no_conn", Message: "Not connected. Please connect again."}
	}
	if !c.Alive() {
		return nil, &apiError{Code: "disconnected", Message: "Disconnected from the server: " + c.reason}
	}
	return c, nil
}

func randID(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

type ConnectReq struct {
	Host              string `json:"host"`
	User              string `json:"user"`
	Port              int    `json:"port"`
	Password          string `json:"password"`
	Passphrase        string `json:"passphrase"`
	KeyPath           string `json:"keyPath"`
	AcceptFingerprint string `json:"acceptFingerprint"`
	Jump              string `json:"jump"`
	JumpPassword      string `json:"jumpPassword"`
}

type apiError struct {
	Code          string   `json:"code"`
	Message       string   `json:"error"`
	Host          string   `json:"host,omitempty"`
	Fingerprint   string   `json:"fingerprint,omitempty"`
	KeyType       string   `json:"keyType,omitempty"`
	EncryptedKeys []string `json:"encryptedKeys,omitempty"`
	Jump          bool     `json:"jump,omitempty"`
}

func (e *apiError) Error() string { return e.Message }

// ---------- host keys ----------

func knownHostsFiles() []string {
	var out []string
	for _, n := range []string{"known_hosts", "known_hosts2"} {
		p := filepath.Join(homeDir(), ".ssh", n)
		if _, err := os.Stat(p); err == nil {
			out = append(out, p)
		}
	}
	return out
}

var knownHostsMu sync.Mutex

func appendKnownHost(addr string, key ssh.PublicKey) error {
	knownHostsMu.Lock()
	defer knownHostsMu.Unlock()
	dir := filepath.Join(homeDir(), ".ssh")
	os.MkdirAll(dir, 0700)
	p := filepath.Join(dir, "known_hosts")
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	// make sure we start on a fresh line
	if st, err := f.Stat(); err == nil && st.Size() > 0 {
		if r, err := os.Open(p); err == nil {
			buf := make([]byte, 1)
			r.ReadAt(buf, st.Size()-1)
			r.Close()
			if buf[0] != '\n' {
				f.WriteString("\n")
			}
		}
	}
	_, err = f.WriteString(knownhosts.Line([]string{knownhosts.Normalize(addr)}, key) + "\n")
	return err
}

func keyAlgos(t string) []string {
	switch t {
	case ssh.KeyAlgoRSA:
		return []string{ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256, ssh.KeyAlgoRSA}
	default:
		return []string{t}
	}
}

// hostKeySetup returns a callback and the preferred host key algorithms
// (so we negotiate the key type we already know, avoiding false mismatches).
func hostKeySetup(addr string, accept string) (ssh.HostKeyCallback, []string, error) {
	files := knownHostsFiles()
	var kh ssh.HostKeyCallback
	if len(files) > 0 {
		cb, err := knownhosts.New(files...)
		if err != nil {
			return nil, nil, &apiError{Code: "known_hosts", Message: "Can't read known_hosts: " + err.Error()}
		}
		kh = cb
	}
	var algos []string
	if kh != nil {
		pub, _, _ := ed25519.GenerateKey(rand.Reader)
		dummy, _ := ssh.NewPublicKey(pub)
		fake := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 22}
		var ke *knownhosts.KeyError
		if err := kh(addr, fake, dummy); errors.As(err, &ke) {
			seen := map[string]bool{}
			for _, w := range ke.Want {
				for _, a := range keyAlgos(w.Key.Type()) {
					if !seen[a] {
						seen[a] = true
						algos = append(algos, a)
					}
				}
			}
		}
	}
	cb := func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		fp := ssh.FingerprintSHA256(key)
		if kh != nil {
			err := kh(hostname, remote, key)
			if err == nil {
				return nil
			}
			var ke *knownhosts.KeyError
			if !errors.As(err, &ke) {
				return err
			}
			if len(ke.Want) > 0 {
				return &apiError{Code: "host_key_mismatch", Host: hostname, Fingerprint: fp, KeyType: key.Type(),
					Message: fmt.Sprintf("⚠️ The host key of %s does not match the one saved in known_hosts (%s:%d). The connection was blocked because this could be a man-in-the-middle attack. If you are sure the server was reinstalled, run `ssh-keygen -R %s` in a terminal and try again.",
						hostname, ke.Want[0].Filename, ke.Want[0].Line, knownhosts.Normalize(hostname))}
			}
		}
		if accept != "" && accept == fp {
			if err := appendKnownHost(hostname, key); err != nil {
				log.Printf("known_hosts write failed: %v", err)
			}
			return nil
		}
		return &apiError{Code: "unknown_host", Host: hostname, Fingerprint: fp, KeyType: key.Type(),
			Message: "First connection to this server. Please check its fingerprint."}
	}
	return cb, algos, nil
}

// ---------- auth ----------

var agentSockOnce sync.Once

func agentSock() string {
	s := os.Getenv("SSH_AUTH_SOCK")
	if s == "" && runtime.GOOS == "darwin" {
		agentSockOnce.Do(func() {
			if out, err := exec.Command("launchctl", "getenv", "SSH_AUTH_SOCK").Output(); err == nil {
				os.Setenv("SSH_AUTH_SOCK", strings.TrimSpace(string(out)))
			}
		})
		s = os.Getenv("SSH_AUTH_SOCK")
	}
	return s
}

type authResult struct {
	methods   []ssh.AuthMethod
	encrypted []string
	agentConn net.Conn
}

func buildAuth(h hostCfg, req ConnectReq, password string) authResult {
	var res authResult
	var signers []ssh.Signer
	seen := map[string]bool{}
	add := func(s ssh.Signer) {
		k := string(s.PublicKey().Marshal())
		if !seen[k] {
			seen[k] = true
			signers = append(signers, s)
		}
	}
	files := []string{}
	if req.KeyPath != "" {
		files = append(files, expandTilde(req.KeyPath))
	}
	files = append(files, h.IdentityFiles...)
	if len(h.IdentityFiles) == 0 {
		for _, n := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
			files = append(files, filepath.Join(homeDir(), ".ssh", n))
		}
	}
	var filePubs [][]byte
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			// maybe only the .pub exists (key lives in agent / keychain)
			if pd, err := os.ReadFile(f + ".pub"); err == nil {
				if pk, _, _, _, err := ssh.ParseAuthorizedKey(pd); err == nil {
					filePubs = append(filePubs, pk.Marshal())
				}
			}
			continue
		}
		s, err := ssh.ParsePrivateKey(data)
		var pm *ssh.PassphraseMissingError
		if errors.As(err, &pm) {
			if pm.PublicKey != nil {
				filePubs = append(filePubs, pm.PublicKey.Marshal())
			}
			if req.Passphrase != "" {
				s, err = ssh.ParsePrivateKeyWithPassphrase(data, []byte(req.Passphrase))
			}
			if err != nil {
				res.encrypted = append(res.encrypted, f)
				continue
			}
		} else if err != nil {
			continue
		}
		filePubs = append(filePubs, s.PublicKey().Marshal())
		add(s)
	}
	sock := agentSock()
	switch ia := h.IdentityAgent; {
	case strings.EqualFold(ia, "none"):
		sock = ""
	case ia == "" || ia == "SSH_AUTH_SOCK":
	case strings.HasPrefix(ia, "$"):
		sock = os.Getenv(strings.Trim(ia, "${}"))
	default:
		sock = expandTilde(ia)
	}
	if sock != "" {
		if c, err := net.DialTimeout("unix", sock, 3*time.Second); err == nil {
			res.agentConn = c
			if as, err := agent.NewClient(c).Signers(); err == nil {
				for _, s := range as {
					if h.IdentitiesOnly {
						m := s.PublicKey().Marshal()
						ok := false
						for _, p := range filePubs {
							if bytes.Equal(p, m) {
								ok = true
							}
						}
						if !ok {
							continue
						}
					}
					add(s)
				}
			}
		}
	}
	if len(signers) > 0 {
		res.methods = append(res.methods, ssh.PublicKeys(signers...))
	}
	if password != "" {
		pw := password
		res.methods = append(res.methods, ssh.Password(pw))
		res.methods = append(res.methods, ssh.KeyboardInteractive(func(name, instr string, qs []string, echos []bool) ([]string, error) {
			ans := make([]string, len(qs))
			for i := range qs {
				ans[i] = pw
			}
			return ans, nil
		}))
	}
	return res
}

// ---------- dialing ----------

func dialHop(h hostCfg, req ConnectReq, via *ssh.Client, isTarget bool) (*ssh.Client, error) {
	addr := net.JoinHostPort(h.HostName, strconv.Itoa(h.Port))
	cb, algos, err := hostKeySetup(addr, req.AcceptFingerprint)
	if err != nil {
		return nil, err
	}
	pw := req.Password
	if !isTarget {
		pw = req.JumpPassword
	}
	auth := buildAuth(h, req, pw)
	if auth.agentConn != nil {
		defer auth.agentConn.Close()
	}
	if len(auth.methods) == 0 {
		return nil, &apiError{Code: "auth_failed", Host: h.HostName, EncryptedKeys: auth.encrypted, Jump: !isTarget,
			Message: fmt.Sprintf("%s@%s: no usable key found. Please enter a password.", h.User, h.HostName)}
	}
	cfg := &ssh.ClientConfig{
		User:              h.User,
		Auth:              auth.methods,
		HostKeyCallback:   cb,
		HostKeyAlgorithms: algos,
		Timeout:           15 * time.Second,
		ClientVersion:     "SSH-2.0-Claudia",
	}
	var nc net.Conn
	if via == nil {
		nc, err = net.DialTimeout("tcp", addr, 12*time.Second)
	} else {
		type r struct {
			c net.Conn
			e error
		}
		ch := make(chan r, 1)
		go func() { c, e := via.Dial("tcp", addr); ch <- r{c, e} }()
		select {
		case x := <-ch:
			nc, err = x.c, x.e
		case <-time.After(15 * time.Second):
			err = errors.New("timeout")
		}
	}
	if err != nil {
		return nil, &apiError{Code: "network", Host: h.HostName, Message: fmt.Sprintf("Can't reach %s: %v", addr, err)}
	}
	if via == nil {
		nc.SetDeadline(time.Now().Add(25 * time.Second))
	}
	sc, chans, reqs, err := ssh.NewClientConn(nc, addr, cfg)
	if err != nil {
		nc.Close()
		var ae *apiError
		if errors.As(err, &ae) {
			return nil, ae
		}
		msg := err.Error()
		if strings.Contains(msg, "unable to authenticate") {
			m := fmt.Sprintf("Authentication failed for %s@%s.", h.User, h.HostName)
			if !isTarget {
				m = "Jump host: " + m
			}
			return nil, &apiError{Code: "auth_failed", Host: h.HostName, EncryptedKeys: auth.encrypted, Jump: !isTarget, Message: m}
		}
		return nil, &apiError{Code: "handshake", Host: h.HostName, Message: "SSH connection failed: " + msg}
	}
	if via == nil {
		nc.SetDeadline(time.Time{})
	}
	return ssh.NewClient(sc, chans, reqs), nil
}

func doConnect(req ConnectReq) (*Conn, error) {
	blocks := loadSSHConfig()
	uPart, hostPart, portPart := parseHostSpec(strings.TrimSpace(req.Host))
	if hostPart == "" {
		return nil, &apiError{Code: "bad_request", Message: "Please enter a host."}
	}
	h := resolveHost(blocks, hostPart)
	if uPart != "" {
		h.User = uPart
	}
	if req.User != "" {
		h.User = req.User
	}
	if portPart != 0 {
		h.Port = portPart
	}
	if req.Port != 0 {
		h.Port = req.Port
	}
	if j := strings.TrimSpace(req.Jump); j != "" {
		h.ProxyJump = j
		if strings.EqualFold(j, "none") {
			h.ProxyJump = ""
		}
	}

	var jumps []*ssh.Client
	cleanup := func() {
		for i := len(jumps) - 1; i >= 0; i-- {
			jumps[i].Close()
		}
	}
	var via *ssh.Client
	if h.ProxyJump != "" {
		for _, hop := range strings.Split(h.ProxyJump, ",") {
			ju, jh, jp := parseHostSpec(strings.TrimSpace(hop))
			hc := resolveHost(blocks, jh)
			if ju != "" {
				hc.User = ju
			}
			if jp != 0 {
				hc.Port = jp
			}
			c, err := dialHop(hc, req, via, false)
			if err != nil {
				cleanup()
				return nil, err
			}
			jumps = append(jumps, c)
			via = c
		}
	}
	client, err := dialHop(h, req, via, true)
	if err != nil {
		cleanup()
		return nil, err
	}
	sc, err := sftp.NewClient(client, sftp.MaxPacketUnchecked(256*1024), sftp.UseConcurrentReads(true))
	if err != nil {
		// some servers reject larger packets; retry with defaults
		sc, err = sftp.NewClient(client)
	}
	if err != nil {
		client.Close()
		cleanup()
		return nil, &apiError{Code: "sftp", Message: "Can't start SFTP (sftp-server may be disabled on the server): " + err.Error()}
	}
	home, _ := sc.Getwd()
	if home == "" {
		home = "/"
	}
	label := h.User + "@" + hostPart
	c := &Conn{ID: randID(12), Label: label, Home: home, client: client, jumps: jumps, sftp: sc, closed: make(chan struct{}),
		fwds: map[string]*forward{}, CfgForwards: parseForwards(h.LocalForwards)}
	connsMu.Lock()
	conns[c.ID] = c
	connsMu.Unlock()
	go keepalive(c)
	go func() {
		client.Wait()
		c.Close("the server closed the connection")
	}()
	log.Printf("connected %s (%s)", label, c.ID)
	return c, nil
}

func keepalive(c *Conn) {
	t := time.NewTicker(15 * time.Second)
	defer t.Stop()
	misses := 0
	for {
		select {
		case <-c.closed:
			return
		case <-t.C:
			done := make(chan error, 1)
			go func() {
				_, _, err := c.client.SendRequest("keepalive@openssh.com", true, nil)
				done <- err
			}()
			select {
			case err := <-done:
				if err != nil {
					c.Close("connection lost")
					return
				}
				misses = 0
			case <-time.After(15 * time.Second):
				misses++
				if misses >= 3 {
					c.Close("server not responding (timeout)")
					return
				}
			}
		}
	}
}

func disconnect(id string) {
	connsMu.Lock()
	c := conns[id]
	delete(conns, id)
	connsMu.Unlock()
	if c != nil {
		c.Close("disconnected by user")
	}
}

func closeAll() {
	connsMu.Lock()
	defer connsMu.Unlock()
	for id, c := range conns {
		c.Close("app quit")
		delete(conns, id)
	}
}
