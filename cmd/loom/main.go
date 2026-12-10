package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/crueber/loom/internal/api"
	"github.com/crueber/loom/internal/model"
	"github.com/crueber/loom/internal/store"
)

// Single binary: JSON API + static web shell with server bootstrap.
// Instant-load strategy (hybrid A+B):
//   - service worker caches the app shell (see web/sw.js)
//   - first paint renders cache-first from localStorage
//   - __BOOTSTRAP_DATA__ inlines the current board tree as fallback/
//     revalidation seed, so a cold tab still paints without a spinner.
//
// moduleNames lists the ES modules in web/js (flat directory, one level).
// index.html gets its import map and modulepreloads from this list, so a
// new module needs no shell edit — only the file and its imports.
func moduleNames(webDir string) []string {
	entries, err := os.ReadDir(filepath.Join(webDir, "js"))
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".js") {
			continue
		}
		names = append(names, strings.TrimSuffix(e.Name(), ".js"))
	}
	sort.Strings(names)
	return names
}

// assetVersion stamps shell asset URLs so deploys self-invalidate every
// cache (service worker + HTTP): the hash changes exactly when the bytes
// do, so a fresh deploy can never keep serving stale JS/CSS. The entry,
// every module in web/js, and the stylesheet are all hashed. Missing
// entry/CSS yields "" (serve unversioned) so the server always starts.
func assetVersion(webDir string) string {
	h := sha256.New()
	files := []string{filepath.Join(webDir, "app.js"), filepath.Join(webDir, "styles.css")}
	for _, name := range moduleNames(webDir) {
		files = append(files, filepath.Join(webDir, "js", name+".js"))
	}
	for _, p := range files {
		b, err := os.ReadFile(p)
		if err != nil {
			return ""
		}
		if _, err := h.Write(b); err != nil {
			return ""
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:12]
}

// versionedShell injects the module import map + preloads and rewrites the
// entry/stylesheet refs with the deploy hash. ver == "" (assets missing)
// still injects an unversioned map so the shell stays usable.
func versionedShell(tmpl, ver string, mods []string) string {
	suffix := ""
	if ver != "" {
		suffix = "?v=" + ver
	}
	imports := make(map[string]string, len(mods))
	preload := make([]string, 0, len(mods))
	for _, name := range mods {
		u := "/js/" + name + ".js" + suffix
		imports["loom/"+name] = u
		preload = append(preload, `<link rel="modulepreload" href="`+u+`">`)
	}
	imap, _ := json.Marshal(map[string]any{"imports": imports})
	t := strings.Replace(tmpl, `/*__IMPORTMAP__*/`, string(imap), 1)
	t = strings.Replace(t, `<!--__MODULEPRELOAD__-->`, strings.Join(preload, "\n"), 1)
	if ver == "" {
		return t
	}
	t = strings.Replace(t, `src="/app.js"`, `src="/app.js?v=`+ver+`"`, 1)
	return strings.Replace(t, `href="/styles.css"`, `href="/styles.css?v=`+ver+`"`, 1)
}

func main() {
	addr := flag.String("addr", ":8080", "listen address")
	data := flag.String("data", "loom-data.json", "data file path (.db/.sqlite/.sqlite3 = SQLite, else JSON file, empty = in-memory)")
	webDir := flag.String("web", "web", "web assets directory")
	flag.Parse()

	// Store selection: SQLite for *.db/*.sqlite/*.sqlite3 (plan default, single
	// binary via cgo), JSON file backend otherwise.
	var st store.Store
	var closer func() error
	if strings.HasSuffix(*data, ".db") || strings.HasSuffix(*data, ".sqlite") || strings.HasSuffix(*data, ".sqlite3") {
		sq, err := store.OpenSQLite(*data)
		if err != nil {
			log.Fatalf("open sqlite: %v", err)
		}
		closer = sq.Close
		st = sq
	} else {
		fs, err := store.OpenFile(*data)
		if err != nil {
			log.Fatalf("open store: %v", err)
		}
		st, closer = fs, func() error { return nil }
	}
	defer closer()

	// An env-provided public base URL makes a fresh container usable before
	// the first admin sign-in, since login refuses to start without one.
	seedPublicURL(st)

	// Seed a starter board on first run so a new tab is never empty.
	boards, err := st.ListBoards()
	if err != nil {
		log.Fatalf("list boards: %v", err)
	}
	if len(boards) == 0 {
		b, _ := st.CreateBoard("Home")
		col, _ := st.CreateColumn(b.ID, "Start here", "#4c8dff")
		_, _ = st.CreateCard(col.ID, []model.Block{
			model.NewNoteBlock("Welcome to Loom. **Cards** hold links, notes and images. Edit inline — click any text."),
			model.NewLinkBlock("https://columns.app/", "Columns.app — design reference"),
		})
		boards, _ = st.ListBoards()
	}

	// Orphan uploads: stores that support it prune images no board
	// references (24h grace so a just-uploaded image survives a
	// restart). Never block startup on cleanup.
	if n, err := api.PruneOrphanImages(st); err != nil {
		log.Printf("loom: orphan image prune skipped: %v", err)
	} else if n > 0 {
		log.Printf("loom: pruned %d orphan image(s)", n)
	}

	h := &api.Handler{Store: st}
	mux := http.NewServeMux()
	h.Register(mux)

	indexTmpl, err := os.ReadFile(filepath.Join(*webDir, "index.html"))
	if err != nil {
		log.Fatalf("read index.html: %v", err)
	}
	// Deploy-pinned shell: versioned asset URLs change with the bytes,
	// so browsers/SW caches can never stick on stale JS/CSS.
	indexBase := versionedShell(string(indexTmpl), assetVersion(*webDir), moduleNames(*webDir))

	// App shell with bootstrap: inline the first board tree visible to
	// the requester (nil for anonymous users when nothing is public,
	// so private boards never leak into the app shell).
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			// Static assets, contained in webDir (no ../ escapes).
			p := filepath.Join(*webDir, filepath.Clean(strings.TrimPrefix(r.URL.Path, "/")))
			if rel, err := filepath.Rel(*webDir, p); err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				http.NotFound(w, r)
				return
			}
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				// Deploy-pinned URLs are immutable; unversioned refs
				// must revalidate so a refresh always finds the deploy.
				if r.URL.Query().Get("v") != "" {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else {
					w.Header().Set("Cache-Control", "no-cache")
				}
				http.ServeFile(w, r, p)
				return
			}
			http.NotFound(w, r)
			return
		}
		tree := map[string]any{"board": nil}
		if t := h.BootstrapBoard(r); t != nil {
			tree["board"] = *t
		}
		boot, _ := json.Marshal(tree["board"])
		page := strings.Replace(indexBase, "/*__BOOTSTRAP_DATA__*/null", string(boot), 1)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(page))
	})

	log.Printf("loom listening on %s (web=%s data=%s)", *addr, *webDir, *data)
	log.Fatal(newServer(*addr, mux).ListenAndServe())
}

// seedPublicURL fills an empty OIDC public_url from LOOM_PUBLIC_URL. It
// only seeds: a value already saved through the Settings UI wins, and an
// invalid env value is logged and ignored rather than failing startup.
func seedPublicURL(st store.Store) {
	raw := strings.TrimSpace(os.Getenv("LOOM_PUBLIC_URL"))
	if raw == "" {
		return
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		log.Printf("loom: ignoring invalid LOOM_PUBLIC_URL %q", raw)
		return
	}
	s, err := st.GetAuthSettings()
	if err != nil {
		log.Printf("loom: read auth settings: %v", err)
		return
	}
	if strings.TrimSpace(s.PublicURL) != "" {
		return
	}
	s.PublicURL = strings.TrimRight(raw, "/")
	if _, err := st.UpdateAuthSettings(s); err != nil {
		log.Printf("loom: seed public_url: %v", err)
	}
}

// newServer builds the HTTP server: the mux wrapped in api.SecurityHeaders
// (CSP for the shell and baseline headers for every route) plus timeouts
// that bound slow clients (Slowloris) and stuck responses.
func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           api.SecurityHeaders(handler),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}
