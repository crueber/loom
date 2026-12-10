package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/crueber/loom/internal/model"
	"github.com/crueber/loom/internal/store"
)

func TestNewServerConfig(t *testing.T) {
	srv := newServer(":0", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	if srv.ReadHeaderTimeout != 10*time.Second ||
		srv.ReadTimeout != 30*time.Second ||
		srv.WriteTimeout != 60*time.Second ||
		srv.IdleTimeout != 120*time.Second {
		t.Fatalf("unexpected timeouts: %+v", srv)
	}
	// The handler chain must add security headers (shell CSP wiring).
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, httptest.NewRequest("GET", "/api/status", nil))
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("missing nosniff header, got %q", got)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got == "" {
		t.Fatal("missing CSP header")
	}
}

func TestVersionedShell(t *testing.T) {
	tmpl := `<link rel="stylesheet" href="/styles.css">` +
		`<script type="importmap">/*__IMPORTMAP__*/</script>` +
		`<!--__MODULEPRELOAD__-->` +
		`<script type="module" src="/app.js"></script>`
	mods := []string{"data", "state"}
	got := versionedShell(tmpl, "abc123def456", mods)
	for _, want := range []string{
		`src="/app.js?v=abc123def456"`,
		`href="/styles.css?v=abc123def456"`,
		`"loom/data":"/js/data.js?v=abc123def456"`,
		`"loom/state":"/js/state.js?v=abc123def456"`,
		`<link rel="modulepreload" href="/js/state.js?v=abc123def456">`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "__IMPORTMAP__") || strings.Contains(got, "__MODULEPRELOAD__") {
		t.Fatalf("placeholders not replaced:\n%s", got)
	}

	// No hash (assets missing) must still inject an unversioned, usable map.
	plain := versionedShell(tmpl, "", mods)
	if !strings.Contains(plain, `"loom/state":"/js/state.js"`) {
		t.Fatalf("unversioned map missing:\n%s", plain)
	}
	if strings.Contains(plain, "?v=") {
		t.Fatalf("unexpected version with empty hash:\n%s", plain)
	}
}

func TestModuleNames(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "js"), 0755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"state.js":     "export const x = 1;",
		"render.js":    "export function r() {}",
		"package.json": `{"type":"module"}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, "js", name), []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
	}
	got := moduleNames(dir)
	want := []string{"render", "state"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("moduleNames = %v, want %v", got, want)
	}
}

func TestAssetVersionTracksBytes(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("app.js", "v1")
	write("styles.css", "s")
	write("js/state.js", "export const s = 1;")
	v1 := assetVersion(dir)
	if len(v1) != 12 {
		t.Fatalf("want 12-hex-char version, got %q", v1)
	}
	write("app.js", "v2")
	if v2 := assetVersion(dir); v2 == v1 {
		t.Fatalf("version must change when the entry changes")
	}
	v2 := assetVersion(dir)
	write("js/state.js", "export const s = 2;")
	if v3 := assetVersion(dir); v3 == v2 {
		t.Fatalf("version must change when a module changes")
	}
	if err := os.Remove(filepath.Join(dir, "styles.css")); err != nil {
		t.Fatal(err)
	}
	if v := assetVersion(dir); v != "" {
		t.Fatalf("missing asset must yield empty version, got %q", v)
	}
}

func TestSeedPublicURL(t *testing.T) {
	st, err := store.OpenFile(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("LOOM_PUBLIC_URL", "https://loom.example.com/")
	seedPublicURL(st)
	s, err := st.GetAuthSettings()
	if err != nil {
		t.Fatal(err)
	}
	if s.PublicURL != "https://loom.example.com" {
		t.Fatalf("LOOM_PUBLIC_URL not seeded: %q", s.PublicURL)
	}

	// A value saved through the Settings UI is never overwritten.
	if _, err := st.UpdateAuthSettings(model.AuthSettings{PublicURL: "https://kept.example"}); err != nil {
		t.Fatal(err)
	}
	seedPublicURL(st)
	if s, _ = st.GetAuthSettings(); s.PublicURL != "https://kept.example" {
		t.Fatalf("seeded over stored public_url: %q", s.PublicURL)
	}

	// Invalid env values are ignored, not fatal.
	st2, err := store.OpenFile(filepath.Join(t.TempDir(), "data.json"))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("LOOM_PUBLIC_URL", "ftp://nope")
	seedPublicURL(st2)
	if s, _ = st2.GetAuthSettings(); s.PublicURL != "" {
		t.Fatalf("invalid LOOM_PUBLIC_URL was stored: %q", s.PublicURL)
	}
}
