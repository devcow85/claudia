package main

import (
	"crypto/subtle"
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

//go:embed all:dist
var distFS embed.FS

const preferredPort = 47821

// set at build time: -ldflags "-X main.appVersion=1.6.5"
var appVersion = "dev"

var (
	nativeMode bool         // running inside our own NSWindow (macOS)
	dirtyCount atomic.Int64 // unsaved files reported by the UI
	token      string
	listenPort int
	lifeCount  int64
	lastLife   atomic.Int64
)

func originOK(r *http.Request) bool {
	o := r.Header.Get("Origin")
	return o == "" || o == "http://127.0.0.1:"+strconv.Itoa(listenPort)
}

func cookieName() string { return "skyfold_" + strconv.Itoa(listenPort) }

func authed(r *http.Request) bool {
	c, err := r.Cookie(cookieName())
	return err == nil && subtle.ConstantTimeCompare([]byte(c.Value), []byte(token)) == 1
}

func guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// DNS-rebinding protection: only accept our exact host.
		if r.Host != "127.0.0.1:"+strconv.Itoa(listenPort) {
			http.Error(w, "forbidden", 403)
			return
		}
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.URL.Path == "/" && r.URL.Query().Get("t") != "" {
			if subtle.ConstantTimeCompare([]byte(r.URL.Query().Get("t")), []byte(token)) == 1 {
				http.SetCookie(w, &http.Cookie{Name: cookieName(), Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			}
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		isAPI := len(r.URL.Path) >= 4 && (r.URL.Path[:4] == "/api" || r.URL.Path[:3] == "/ws")
		if isAPI {
			if !authed(r) || !originOK(r) {
				http.Error(w, "unauthorized", 401)
				return
			}
		}
		if r.URL.Path == "/" && !authed(r) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(401)
			fmt.Fprint(w, `<meta charset=utf-8><body style="font-family:-apple-system;background:#1e1f22;color:#ccc;padding:40px">Session expired. Please restart Claudia.</body>`)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func handleLife(w http.ResponseWriter, r *http.Request) {
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	atomic.AddInt64(&lifeCount, 1)
	defer func() {
		atomic.AddInt64(&lifeCount, -1)
		lastLife.Store(time.Now().Unix())
		ws.Close()
	}()
	for {
		_, msg, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if m := string(msg); strings.HasPrefix(m, "drag:") {
			setDragRegion(m[5:])
		} else if strings.HasPrefix(m, "title:") {
			setNativeTitle(m[6:])
		} else if strings.HasPrefix(m, "dirty:") {
			if n, err := strconv.Atoi(m[6:]); err == nil {
				dirtyCount.Store(int64(n))
			}
		}
	}
}

func appDataDir() string {
	d, err := os.UserConfigDir()
	if err != nil {
		d = filepath.Join(homeDir(), ".config")
	}
	d = filepath.Join(d, "Skyfold")
	os.MkdirAll(d, 0700)
	return d
}

func main() {
	noBrowser := flag.Bool("no-browser", false, "don't open a window; just print the URL")
	stay := flag.Bool("stay", false, "keep running when no window is open")
	port := flag.Int("port", 0, "port to listen on (default: 47821 or random)")
	flag.Parse()

	if lf, err := os.OpenFile(filepath.Join(appDataDir(), "skyfold.log"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600); err == nil {
		log.SetOutput(lf)
		redirectStderr(lf) // so a crash message ends up in the log too
	}

	token = randID(24)
	var ln net.Listener
	var err error
	if *port != 0 {
		ln, err = net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(*port))
	} else {
		ln, err = net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(preferredPort))
		if err != nil {
			ln, err = net.Listen("tcp", "127.0.0.1:0")
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "listen failed:", err)
		os.Exit(1)
	}
	listenPort = ln.Addr().(*net.TCPAddr).Port

	sub, _ := fs.Sub(distFS, "dist")
	mux := http.NewServeMux()
	mux.HandleFunc("/api/", handleAPI)
	mux.HandleFunc("/ws/term", handleTerm)
	mux.HandleFunc("/ws/chat", handleChat)
	mux.HandleFunc("/ws/life", handleLife)
	static := http.FileServer(http.FS(sub))
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			w.Header().Set("Cache-Control", "no-store")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		static.ServeHTTP(w, r)
	}))
	srv := &http.Server{Handler: guard(mux), ReadHeaderTimeout: 10 * time.Second}
	go srv.Serve(ln)

	url := fmt.Sprintf("http://127.0.0.1:%d/?t=%s", listenPort, token)
	fmt.Println(url)
	log.Printf("listening on %d", listenPort)

	go watchLife(*stay)
	if !*noBrowser {
		// macOS: our own native window (blocks until the app quits)
		if runNativeWindow(url) {
			closeAll()
			return
		}
		openDefaultBrowser(url)
	}
	select {}
}

// watchLife exits the process when the UI goes away (browser fallback / dev mode only).
func watchLife(stay bool) {
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	start := time.Now()
	tick := time.NewTicker(2 * time.Second)
	for {
		select {
		case <-sig:
			closeAll()
			os.Exit(0)
		case <-tick.C:
			if stay || nativeMode || atomic.LoadInt64(&lifeCount) > 0 {
				continue
			}
			ll := lastLife.Load()
			if ll == 0 && time.Since(start) > 90*time.Second {
				log.Printf("no window connected; exiting")
				closeAll()
				os.Exit(0)
			}
			if ll != 0 && time.Since(time.Unix(ll, 0)) > 12*time.Second {
				log.Printf("window closed; exiting")
				closeAll()
				os.Exit(0)
			}
		}
	}
}

func openDefaultBrowser(url string) {
	for _, c := range []string{"open", "xdg-open"} {
		if p, err := exec.LookPath(c); err == nil {
			exec.Command(p, url).Start()
			return
		}
	}
}
