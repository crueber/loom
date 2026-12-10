package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/crueber/loom/internal/auth"
	"github.com/crueber/loom/internal/model"
	"github.com/crueber/loom/internal/store"
)

// doFrom issues a request with an explicit RemoteAddr, for origin tests.
func doFrom(t *testing.T, mux *http.ServeMux, method, path string, body any, remote string) *httptest.ResponseRecorder {
	t.Helper()
	var r *bytes.Reader
	if body == nil {
		r = bytes.NewReader(nil)
	} else {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	req.RemoteAddr = remote
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

// 01a24393e13500000071e1aebf59ae: settings/test endpoints are admin-only.
func TestAuthSettingsRequiresAdmin(t *testing.T) {
	_, mux, tk := authFixture(t)
	cases := []struct {
		name, method, path string
		body               any
	}{
		{"get", "GET", "/api/auth/settings", nil},
		{"put", "PUT", "/api/auth/settings", map[string]any{"require_auth": true}},
	}
	for _, c := range cases {
		if rec := doAuth(t, mux, c.method, c.path, c.body, tk[""]); rec.Code != 401 {
			t.Fatalf("%s anon: want 401, got %d %s", c.name, rec.Code, rec.Body.String())
		}
		if rec := doAuth(t, mux, c.method, c.path, c.body, tk["editor"]); rec.Code != 403 {
			t.Fatalf("%s non-admin: want 403, got %d %s", c.name, rec.Code, rec.Body.String())
		}
		if rec := doAuth(t, mux, c.method, c.path, c.body, tk["owner"]); rec.Code != 200 {
			t.Fatalf("%s admin: want 200, got %d %s", c.name, rec.Code, rec.Body.String())
		}
	}
	// The connection-test endpoint uses the same gate.
	if rec := doAuth(t, mux, "POST", "/api/auth/test", map[string]string{"issuer": "https://issuer.test", "client_id": "cid"}, tk[""]); rec.Code != 401 {
		t.Fatalf("test anon: want 401, got %d", rec.Code)
	}
	if rec := doAuth(t, mux, "POST", "/api/auth/test", map[string]string{"issuer": "https://issuer.test", "client_id": "cid"}, tk["editor"]); rec.Code != 403 {
		t.Fatalf("test non-admin: want 403, got %d", rec.Code)
	}
}

// 01a24393e13500000071e1aebf59ae: bootstrap is loopback-only while auth
// is disabled and no admin exists.
func TestAuthSettingsBootstrapLoopbackOnly(t *testing.T) {
	enable := map[string]any{
		"issuer": "https://issuer.test", "client_id": "cid",
		"client_secret": "shh", "enabled": true,
	}

	_, mux := newTestServer(t)
	if rec := doFrom(t, mux, "PUT", "/api/auth/settings", enable, "192.0.2.10:1234"); rec.Code != 401 {
		t.Fatalf("non-loopback bootstrap: want 401, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doFrom(t, mux, "PUT", "/api/auth/settings", enable, "127.0.0.1:1234"); rec.Code != 200 {
		t.Fatalf("loopback bootstrap: want 200, got %d %s", rec.Code, rec.Body.String())
	}
	// Enabled: even loopback now needs an admin session.
	if rec := doFrom(t, mux, "PUT", "/api/auth/settings", enable, "127.0.0.1:1234"); rec.Code != 401 {
		t.Fatalf("enabled bootstrap: want 401, got %d %s", rec.Code, rec.Body.String())
	}

	// Container deployments set LOOM_SETUP_TOKEN and bootstrap remotely.
	t.Setenv("LOOM_SETUP_TOKEN", "s3cret-setup")
	_, mux2 := newTestServer(t)
	if rec := doFrom(t, mux2, "PUT", "/api/auth/settings", enable, "192.0.2.10:1234"); rec.Code != 401 {
		t.Fatalf("remote without token: want 401, got %d", rec.Code)
	}
	req := httptest.NewRequest("PUT", "/api/auth/settings", bytes.NewReader(mustJSON(t, enable)))
	req.RemoteAddr = "192.0.2.10:1234"
	req.Header.Set("X-Loom-Setup-Token", "wrong")
	rec := httptest.NewRecorder()
	mux2.ServeHTTP(rec, req)
	if rec.Code != 401 {
		t.Fatalf("wrong setup token: want 401, got %d", rec.Code)
	}
	req = httptest.NewRequest("PUT", "/api/auth/settings", bytes.NewReader(mustJSON(t, enable)))
	req.RemoteAddr = "192.0.2.10:1234"
	req.Header.Set("X-Loom-Setup-Token", "s3cret-setup")
	rec = httptest.NewRecorder()
	mux2.ServeHTTP(rec, req)
	if rec.Code != 200 {
		t.Fatalf("setup token bootstrap: want 200, got %d %s", rec.Code, rec.Body.String())
	}
}

// 01a24393e13500000071e1aebf59ae: authSettings fails closed (503), it
// never degrades to zero-value Enabled:false.
type failAuthStore struct{ store.Store }

func (failAuthStore) GetAuthSettings() (model.AuthSettings, error) {
	return model.AuthSettings{}, errors.New("store down")
}

func TestAuthSettingsFailClosed(t *testing.T) {
	st, err := store.OpenFile("")
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{Store: failAuthStore{st}}
	mux := http.NewServeMux()
	h.Register(mux)
	for _, path := range []string{"/api/auth/status", "/api/auth/settings", "/api/auth/login"} {
		rec := doFrom(t, mux, "GET", path, nil, "127.0.0.1:1234")
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s: want 503, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
	if rec := doFrom(t, mux, "POST", "/api/boards", map[string]string{"title": "X"}, "127.0.0.1:1234"); rec.Code != 503 {
		t.Fatalf("create board with broken settings: want 503, got %d", rec.Code)
	}
}

// 01a24393e13500000071e1aebf59ae: unowned legacy boards are admin-only
// for visibility/delete/members.
func TestUnownedBoardAdminOnly(t *testing.T) {
	_, mux, tk := authFixture(t)
	if rec := doAuth(t, mux, "PATCH", "/api/boards/"+tk["pub"], map[string]string{"visibility": "private"}, tk["editor"]); rec.Code != 403 {
		t.Fatalf("non-admin visibility on unowned: want 403, got %d", rec.Code)
	}
	if rec := doAuth(t, mux, "POST", "/api/boards/"+tk["pub"]+"/members", map[string]string{"email": "editor@test", "role": "viewer"}, tk["editor"]); rec.Code != 403 {
		t.Fatalf("non-admin members on unowned: want 403, got %d", rec.Code)
	}
	if rec := doAuth(t, mux, "DELETE", "/api/boards/"+tk["pub"], nil, tk["editor"]); rec.Code != 403 {
		t.Fatalf("non-admin delete unowned: want 403, got %d", rec.Code)
	}
	if rec := doAuth(t, mux, "PATCH", "/api/boards/"+tk["pub"], map[string]string{"visibility": "private"}, tk["owner"]); rec.Code != 200 {
		t.Fatalf("admin visibility on unowned: want 200, got %d %s", rec.Code, rec.Body.String())
	}
}

// 01a24393e1ac000000d1e64fcaefd8: MoveCard must not write into a column
// on a board the caller cannot write.
func TestMoveCardCrossBoardIDOR(t *testing.T) {
	h, mux, tk := authFixture(t)
	outsider, err := h.Store.GetUserByEmail("outsider@test")
	if err != nil {
		t.Fatal(err)
	}
	other, err := h.Store.CreateBoardWithOwner("Other", outsider.ID, model.VisibilityPrivate)
	if err != nil {
		t.Fatal(err)
	}
	otherCol, err := h.Store.CreateColumn(other.ID, "Target", "#4c8dff")
	if err != nil {
		t.Fatal(err)
	}

	// Editor can write the private board: create a column + card there.
	rec := doAuth(t, mux, "POST", "/api/boards/"+tk["priv"]+"/columns", map[string]string{"title": "Src", "color": "#4c8dff"}, tk["editor"])
	if rec.Code != 201 {
		t.Fatalf("create column: %d %s", rec.Code, rec.Body.String())
	}
	var src model.Column
	if err := json.Unmarshal(rec.Body.Bytes(), &src); err != nil {
		t.Fatal(err)
	}
	rec = doAuth(t, mux, "POST", "/api/columns/"+src.ID+"/cards", map[string]any{"blocks": []any{}}, tk["editor"])
	if rec.Code != 201 {
		t.Fatalf("create card: %d %s", rec.Code, rec.Body.String())
	}
	var card model.Card
	if err := json.Unmarshal(rec.Body.Bytes(), &card); err != nil {
		t.Fatal(err)
	}

	rec = doAuth(t, mux, "POST", "/api/cards/"+card.ID+"/move", map[string]any{"column_id": otherCol.ID, "position": 0}, tk["editor"])
	if rec.Code != 403 {
		t.Fatalf("cross-board move: want 403, got %d %s", rec.Code, rec.Body.String())
	}
	// The card must still be in its original column.
	rec = doAuth(t, mux, "GET", "/api/boards/"+tk["priv"], nil, tk["owner"])
	var tree model.BoardTree
	if err := json.Unmarshal(rec.Body.Bytes(), &tree); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, c := range tree.Cards[src.ID] {
		if c.ID == card.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("card moved despite 403: %+v", tree.Cards[src.ID])
	}
	// Unknown destination column is a 404, not a silent move.
	if rec := doAuth(t, mux, "POST", "/api/cards/"+card.ID+"/move", map[string]any{"column_id": "nope", "position": 0}, tk["editor"]); rec.Code != 404 {
		t.Fatalf("unknown destination: want 404, got %d", rec.Code)
	}
}

// 01a24393e1f50000000261635bfe05: oversized CRUD/import bodies are 413.
func TestOversizeBodyRejected(t *testing.T) {
	_, mux := newTestServer(t)
	huge := map[string]string{"title": strings.Repeat("a", 2<<20)}
	req := httptest.NewRequest("POST", "/api/boards", bytes.NewReader(mustJSON(t, huge)))
	req.RemoteAddr = "127.0.0.1:1234"
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize CRUD: want 413, got %d", rec.Code)
	}

	req = httptest.NewRequest("POST", "/api/import/v1", bytes.NewReader(make([]byte, 17<<20)))
	req.RemoteAddr = "127.0.0.1:1234"
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize import: want 413, got %d", rec.Code)
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// 01a24393e1500000003dec5c752bd2: URL scheme allowlist on card writes
// plus color/background validation.
func TestURLSchemeAllowlist(t *testing.T) {
	_, mux := newTestServer(t)
	rec := do(t, mux, "POST", "/api/boards", map[string]string{"title": "B"})
	var board model.Board
	if err := json.Unmarshal(rec.Body.Bytes(), &board); err != nil {
		t.Fatal(err)
	}
	rec = do(t, mux, "POST", "/api/boards/"+board.ID+"/columns", map[string]string{"title": "C", "color": "#4c8dff"})
	var col model.Column
	if err := json.Unmarshal(rec.Body.Bytes(), &col); err != nil {
		t.Fatal(err)
	}

	bad := []model.Block{
		model.NewLinkBlock("javascript:alert(1)", "x"),
		model.NewLinkBlock("JavaScript:alert(1)", "x"),
		model.NewImageBlock("data:image/png;base64,AAAA", "x"),
		model.NewImageBlock("https://ok.test/a.png", "x"),
	}
	bad[3].ThumbURL = "data:image/png;base64,AAAA"
	for i, b := range bad {
		if rec := do(t, mux, "POST", "/api/columns/"+col.ID+"/cards", map[string]any{"blocks": []model.Block{b}}); rec.Code != 400 {
			t.Fatalf("block %d: want 400, got %d %s", i, rec.Code, rec.Body.String())
		}
	}

	// Allowed: http(s), mailto, tel, and site-relative /images/.
	good := []model.Block{
		model.NewLinkBlock("https://example.com/x", "ok"),
		model.NewLinkBlock("mailto:a@example.com", "mail"),
		model.NewLinkBlock("tel:+15551234", "call"),
		model.NewImageBlock("/images/0123456789abcdef0123456789abcdef", ""),
	}
	rec = do(t, mux, "POST", "/api/columns/"+col.ID+"/cards", map[string]any{"blocks": good})
	if rec.Code != 201 {
		t.Fatalf("allowed blocks: want 201, got %d %s", rec.Code, rec.Body.String())
	}
	var card model.Card
	if err := json.Unmarshal(rec.Body.Bytes(), &card); err != nil {
		t.Fatal(err)
	}
	// PATCH is validated too.
	card.Blocks = append(card.Blocks, model.NewLinkBlock("data:text/html,<script>", "bad"))
	if rec := do(t, mux, "PATCH", "/api/cards/"+card.ID, card); rec.Code != 400 {
		t.Fatalf("patch with data: link: want 400, got %d", rec.Code)
	}

	// Board background and column color validation.
	if rec := do(t, mux, "PATCH", "/api/boards/"+board.ID, map[string]string{"background": "neon"}); rec.Code != 400 {
		t.Fatalf("bad background: want 400, got %d", rec.Code)
	}
	if rec := do(t, mux, "PATCH", "/api/boards/"+board.ID, map[string]string{"background": "sage"}); rec.Code != 200 {
		t.Fatalf("good background: want 200, got %d", rec.Code)
	}
	// "paper" is a real swatch id (normalizes to the render default).
	if rec := do(t, mux, "PATCH", "/api/boards/"+board.ID, map[string]string{"background": "paper"}); rec.Code != 200 {
		t.Fatalf("paper background: want 200, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := do(t, mux, "POST", "/api/boards/"+board.ID+"/columns", map[string]string{"title": "X", "color": "red;background:url(evil)"}); rec.Code != 400 {
		t.Fatalf("bad color: want 400, got %d", rec.Code)
	}
	if rec := do(t, mux, "PATCH", "/api/columns/"+col.ID, map[string]any{"title": "C", "color": "blue;background:url(evil)"}); rec.Code != 400 {
		t.Fatalf("bad patch color: want 400, got %d", rec.Code)
	}
	if rec := do(t, mux, "PATCH", "/api/columns/"+col.ID, map[string]any{"title": "C", "color": "blue"}); rec.Code != 200 {
		t.Fatalf("legacy named color: want 200, got %d %s", rec.Code, rec.Body.String())
	}
}

// 01a243942a3000000084a5fba7df8b: security headers, including a CSP
// with hashes that still allows the app's inline scripts.
func TestSecurityHeaders(t *testing.T) {
	body := `<html><head><script type="importmap">{"imports":{}}</script></head>` +
		`<body><script>window.x=1</script><script src="/app.js"></script></body></html>`
	h := SecurityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, body)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	if rec.Body.String() != body {
		t.Fatalf("body changed: %q", rec.Body.String())
	}
	for k, want := range map[string]string{
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "DENY",
		"Referrer-Policy":        "strict-origin-when-cross-origin",
	} {
		if got := rec.Header().Get(k); got != want {
			t.Fatalf("%s = %q, want %q", k, got, want)
		}
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-ancestors 'none'") || !strings.Contains(csp, "img-src 'self' data: https:") {
		t.Fatalf("CSP missing directives: %q", csp)
	}
	if !strings.Contains(csp, "'sha256-") {
		t.Fatalf("CSP missing inline-script hashes: %q", csp)
	}
	if strings.Contains(csp, "'unsafe-inline'") && strings.Contains(csp, "script-src 'self' 'unsafe-inline'") {
		t.Fatalf("script-src must not allow unsafe-inline: %q", csp)
	}

	// API responses carry the baseline headers.
	_, mux := newTestServer(t)
	rec = do(t, mux, "GET", "/api/boards", nil)
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("API response missing nosniff")
	}
}

// The service worker's own policy governs the fetches it makes. A deny-all
// policy left it unable to fetch anything, so every navigation fell back to
// the offline page while the server was healthy (measured 2026-12-05).
func TestServiceWorkerPolicyAllowsItsOwnFetches(t *testing.T) {
	inner := http.NewServeMux()
	inner.HandleFunc("/sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		_, _ = w.Write([]byte("self.addEventListener('fetch', function () {});"))
	})
	inner.HandleFunc("/api/auth/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"authenticated":false}`))
	})
	wrapped := SecurityHeaders(inner)

	rec := httptest.NewRecorder()
	wrapped.ServeHTTP(rec, httptest.NewRequest("GET", "/sw.js", nil))
	csp := rec.Header().Get("Content-Security-Policy")
	if strings.Contains(csp, "default-src 'none'") {
		t.Fatalf("sw.js must not be served with a deny-all policy: %q", csp)
	}
	if !strings.Contains(csp, "default-src 'self'") {
		t.Fatalf("sw.js policy must let the worker fetch its own origin: %q", csp)
	}
	if !strings.Contains(csp, "frame-ancestors 'none'") {
		t.Fatalf("sw.js policy lost frame-ancestors: %q", csp)
	}
	// Every other non-HTML response keeps the deny-all baseline.
	rec = httptest.NewRecorder()
	wrapped.ServeHTTP(rec, httptest.NewRequest("GET", "/api/auth/status", nil))
	if got := rec.Header().Get("Content-Security-Policy"); !strings.Contains(got, "default-src 'none'") {
		t.Fatalf("API policy must stay deny-all, got %q", got)
	}
}

// 01a24393e1cc000000ad198ec84428: login requires an explicit public
// URL, binds state to a cookie, and marks cookies Secure over https.
func TestLoginStateCookieAndPublicURL(t *testing.T) {
	old := auth.AllowInsecureHTTP
	auth.AllowInsecureHTTP = true
	t.Cleanup(func() { auth.AllowInsecureHTTP = old })

	var prov *httptest.Server
	prov = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":"%s/auth","token_endpoint":"%s/token","jwks_uri":"%s/jwks"}`,
			prov.URL, prov.URL, prov.URL, prov.URL)
	}))
	defer prov.Close()

	h, mux := newTestServer(t)
	// An admin session so settings stay editable after auth is enabled.
	admin, err := h.Store.UpsertUserBySubject("https://issuer.test", "admin", "a@test", "A")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.Store.SetUserAdmin(admin.ID, true); err != nil {
		t.Fatal(err)
	}
	adminRaw, adminHash, err := auth.MintToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.Store.CreateSession(admin.ID, adminHash, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if rec := doAuth(t, mux, "PUT", "/api/auth/settings", map[string]any{
		"issuer": prov.URL, "client_id": "cid", "client_secret": "shh", "enabled": true,
	}, adminRaw); rec.Code != 200 {
		t.Fatalf("enable without public_url: %d %s", rec.Code, rec.Body.String())
	}
	if rec := do(t, mux, "GET", "/api/auth/login", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("login without public_url: want 400, got %d", rec.Code)
	}
	if rec := doAuth(t, mux, "PUT", "/api/auth/settings", map[string]any{"public_url": "https://loom.example.com"}, adminRaw); rec.Code != 200 {
		t.Fatalf("set public_url: %d %s", rec.Code, rec.Body.String())
	}
	rec := do(t, mux, "GET", "/api/auth/login", nil)
	if rec.Code != http.StatusFound {
		t.Fatalf("login: want 302, got %d %s", rec.Code, rec.Body.String())
	}
	var stateCookie *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == auth.StateCookie {
			stateCookie = c
		}
	}
	if stateCookie == nil || !stateCookie.HttpOnly || stateCookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("state cookie missing/httpOnly/sameSite: %+v", stateCookie)
	}
	if !stateCookie.Secure {
		t.Fatal("state cookie must be Secure for an https public_url")
	}
	// Callback without the browser's state cookie is rejected.
	if rec := do(t, mux, "GET", "/api/auth/callback?state=x&code=y", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("callback without state cookie: want 400, got %d", rec.Code)
	}
}

// 01a24393e1cc000000ad198ec84428: plain-http issuers are rejected
// unless the explicit dev/loopback flag is on.
func TestAuthTestRejectsInsecureIssuer(t *testing.T) {
	old := auth.AllowInsecureHTTP
	auth.AllowInsecureHTTP = false
	t.Cleanup(func() { auth.AllowInsecureHTTP = old })

	prov := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"issuer":"http://other.test","authorization_endpoint":"http://other.test/a","token_endpoint":"http://other.test/t","jwks_uri":"http://other.test/j"}`)
	}))
	defer prov.Close()

	_, mux := newTestServer(t)
	rec := do(t, mux, "POST", "/api/auth/test", map[string]string{"issuer": prov.URL, "client_id": "cid"})
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("http issuer without flag: want 502, got %d %s", rec.Code, rec.Body.String())
	}
}

// 01a243942a3000000084a5fba7df8b: optional ImageAccess ACL on /images.
type imageACLStore struct {
	*store.SQLiteStore
	boards map[string]string
}

func (s *imageACLStore) SetImageBoard(imageID, boardID string) error {
	s.boards[imageID] = boardID
	return nil
}

func (s *imageACLStore) ImageBoard(imageID string) (string, error) {
	return s.boards[imageID], nil
}

func (s *imageACLStore) DeleteImage(imageID string) error {
	delete(s.boards, imageID)
	return nil
}

func TestImageAccessACL(t *testing.T) {
	sq, err := store.OpenSQLite(filepath.Join(t.TempDir(), "acl.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sq.Close() })
	st := &imageACLStore{SQLiteStore: sq, boards: map[string]string{}}

	owner, err := st.UpsertUserBySubject("https://issuer.test", "owner", "o@test", "O")
	if err != nil {
		t.Fatal(err)
	}
	raw, hash, err := auth.MintToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateSession(owner.ID, hash, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateAuthSettings(model.AuthSettings{
		Issuer: "https://issuer.test", ClientID: "cid", ClientSecret: "shh", Enabled: true,
	}); err != nil {
		t.Fatal(err)
	}
	board, err := st.CreateBoardWithOwner("Private", owner.ID, model.VisibilityPrivate)
	if err != nil {
		t.Fatal(err)
	}
	img, err := st.SaveImage("image/png", 1, 1, 1, 1, []byte("blob"), []byte("thumb"))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.SetImageBoard(img.ID, board.ID); err != nil {
		t.Fatal(err)
	}

	h := &Handler{Store: st}
	mux := http.NewServeMux()
	h.Register(mux)
	if got := doAuth(t, mux, "GET", "/images/"+img.ID, nil, ""); got.Code != 404 {
		t.Fatalf("anon image: want 404, got %d", got.Code)
	}
	if got := doAuth(t, mux, "GET", "/images/"+img.ID, nil, raw); got.Code != 200 {
		t.Fatalf("owner image: want 200, got %d %s", got.Code, got.Body.String())
	}
}
