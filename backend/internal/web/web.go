package web

import (
	"embed"
	"net/http"
)

//go:embed static
var static embed.FS

// CSP is the content security policy of the web page. The handler sets it on every response,
// overriding the API default.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

// page is one served static file.
type page struct {
	body  []byte
	ctype string
}

// Handler serves the web page: /backup/, /backup/app.js, /backup/theme.js and
// /backup/style.css. Any other path answers 404, so no file outside the four can be
// read. The router registers the handler for GET only.
func Handler() http.Handler {
	files := map[string]page{}
	for path, f := range map[string]struct{ name, ctype string }{
		"/backup/":          {"static/index.html", "text/html; charset=utf-8"},
		"/backup/app.js":    {"static/app.js", "text/javascript; charset=utf-8"},
		"/backup/theme.js":  {"static/theme.js", "text/javascript; charset=utf-8"},
		"/backup/style.css": {"static/style.css", "text/css; charset=utf-8"},
	} {
		b, err := static.ReadFile(f.name)
		if err != nil {
			panic("web: embedded file missing: " + f.name)
		}
		files[path] = page{body: b, ctype: f.ctype}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := files[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		h := w.Header()
		h.Set("Content-Type", p.ctype)
		h.Set("Cache-Control", "no-cache")
		h.Set("Content-Security-Policy", CSP)
		_, _ = w.Write(p.body)
	})
}
