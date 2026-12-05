package main

// GET /api/raw?id=<conn>&path=<file>: stream a remote file as-is, for image and PDF previews.

import (
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
)

const maxRawSize = 300 << 20

var rawTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
	".bmp": "image/bmp", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".avif": "image/avif", ".tif": "image/tiff", ".tiff": "image/tiff",
	".heic": "image/heic", ".pdf": "application/pdf",
}

func handleRaw(w http.ResponseWriter, r *http.Request) {
	c, err := getConn(r.URL.Query().Get("id"))
	if err != nil {
		http.Error(w, "not connected", 404)
		return
	}
	p := cleanRemote(r.URL.Query().Get("path"))
	ct, ok := rawTypes[strings.ToLower(path.Ext(p))]
	if !ok {
		http.Error(w, "unsupported file type", 415)
		return
	}
	st, err := c.sftp.Stat(p)
	if err != nil {
		http.Error(w, friendlyFsErr(err), 404)
		return
	}
	if st.IsDir() || st.Size() > maxRawSize {
		http.Error(w, "file too large to preview", 413)
		return
	}
	f, err := c.sftp.Open(p)
	if err != nil {
		http.Error(w, friendlyFsErr(err), 403)
		return
	}
	defer f.Close()
	h := w.Header()
	h.Set("Content-Type", ct)
	h.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "SAMEORIGIN") // the PDF is shown in an iframe of our own page
	if ct != "application/pdf" {
		// an SVG opened directly must not run scripts
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox")
	}
	io.Copy(w, f)
}
